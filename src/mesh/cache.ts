import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { MESH_CACHE_VERSION, packMeshData } from '@bewright/preview/mesh-buffers';
import { CHUNK, type Box, type State, type Structure } from '../core/structure.js';
import { customBlockFingerprint } from '../blocks/bedrock-pack.js';
import { atomicWrite } from '../project/paths.js';
import type { MeshData, MeshDiagnostic } from './mesher.js';
import type { LightCacheRef } from './light-cache.js';

export * from '@bewright/preview/mesh-buffers';

type Origin = readonly number[];

export type CachedView = {
  /** File-name prefix shared by every chunk of this mesh, relative to the cache directory. */
  prefix: string;
  chunks: string[];
  quads: number;
  bytes: number;
  diagnostics: MeshDiagnostic[];
  config?: string;
  parts?: Record<string, { prefix: string; quads: number; diagnostics: MeshDiagnostic[]; bounds?: Box }>;
};

export type MeshCacheIndex = {
  version: number;
  views: Record<string, CachedView>;
  world?: { palette: string; chunks: Record<string, string> };
  light?: LightCacheRef;
};

export const MESH_INDEX_FILE = 'index.json';

function emptyMeshCacheIndex(): MeshCacheIndex {
  return { version: MESH_CACHE_VERSION, views: {} };
}

/**
 * Content fingerprint of everything a view's meshes are derived from. Two views
 * with the same fingerprint produce byte-identical meshes, so they share one
 * packed prefix on disk and only one of them is ever meshed.
 *
 * Lighting samples the whole structure, not just the meshed region, so the world
 * hash always covers every chunk. That makes the fingerprint conservative — an
 * edit outside a view still re-meshes it — but never wrong.
 */
export function meshFingerprint(world: Structure, region: Box, style: Readonly<Record<string, string>>, lit: boolean) {
  const hash = createHash('sha256');
  hash.update(`v${MESH_CACHE_VERSION}|r${region.min.join(',')}:${region.max.join(',')}|l${lit ? 1 : 0}|s`);
  for (const name of Object.keys(style).sort()) hash.update(`${name}=${style[name]};`);
  hash.update(JSON.stringify(world.palette.map(visualState)));
  // Chunk keys sort lexicographically, which is stable regardless of insertion order.
  for (const key of [...world.chunks.keys()].sort()) {
    hash.update(key);
    hash.update(
      Buffer.from(world.chunks.get(key)!.cells.buffer, world.chunks.get(key)!.cells.byteOffset, CHUNK ** 3 * 2),
    );
  }
  return hash.digest('hex').slice(0, 16);
}

export function meshConfigFingerprint(region: Box, style: Readonly<Record<string, string>>, lit: boolean) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([region, Object.entries(style).sort(([a], [b]) => a.localeCompare(b)), lit]));
  return hash.digest('hex').slice(0, 16);
}

export function meshWorldSignature(world: Structure) {
  const states = world.palette.map(visualState);
  const palette = createHash('sha256').update(JSON.stringify(states)).digest('hex');
  const codes = states.map((state) => createHash('sha256').update(JSON.stringify(state)).digest());
  const chunks: Record<string, string> = {};
  for (const [key, chunk] of world.chunks) {
    const semantic = Buffer.allocUnsafe(chunk.cells.length * 8);
    for (let i = 0; i < chunk.cells.length; i++) codes[chunk.cells[i]].copy(semantic, i * 8, 0, 8);
    chunks[key] = createHash('sha256').update(semantic).digest('hex').slice(0, 16);
  }
  return { palette, chunks };
}

function visualState(state: State | null) {
  const fingerprint = state && customBlockFingerprint(state.name);
  return fingerprint ? [state, fingerprint] : state;
}

/** Live prefixes and file names in a mesh cache directory, for index validation. */
export async function readMeshCacheDir(cacheDir: string): Promise<{ index: MeshCacheIndex; files: Set<string> }> {
  const files = new Set<string>(await readdir(cacheDir).catch(() => [] as string[]));
  if (!files.has(MESH_INDEX_FILE)) return { index: emptyMeshCacheIndex(), files };
  try {
    const index = JSON.parse(await readFile(join(cacheDir, MESH_INDEX_FILE), 'utf8')) as MeshCacheIndex;
    if (index.version !== MESH_CACHE_VERSION) return { index: emptyMeshCacheIndex(), files };
    return { index, files };
  } catch {
    // A corrupt index is a cache miss, never a build failure.
    return { index: emptyMeshCacheIndex(), files };
  }
}

export function cachedViewUsable(view: CachedView | undefined, files: ReadonlySet<string>): view is CachedView {
  if (!view) return false;
  return view.chunks.every((key) => files.has(`${view.parts?.[key]?.prefix ?? view.prefix}.${key}.bin`));
}

/** Writes `<baseName>.bin`; the caller composes the base name and reuses it as
 *  the prefix it records in `chunkFiles`, so writer and reader cannot drift. */
async function writePackedMesh(cacheDir: string, baseName: string, data: MeshData, origin: Origin) {
  const buffer = packMeshData(data, origin);
  await atomicWrite(join(cacheDir, `${baseName}.bin`), buffer);
  return buffer.length;
}

/**
 * Writing is a cold build's largest single cost, and the filesystem prefers a
 * queue over one awaited file at a time. Kept bounded so a huge model cannot
 * hold thousands of packed buffers at once.
 */
const WRITE_CONCURRENCY = 16;

export async function writePackedMeshes(
  cacheDir: string,
  items: readonly { baseName: string; data: MeshData; origin: Origin }[],
  concurrency = WRITE_CONCURRENCY,
) {
  let bytes = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      bytes += await writePackedMesh(cacheDir, item.baseName, item.data, item.origin);
    }
  });
  await Promise.all(workers);
  return bytes;
}

export async function writeMeshCacheIndex(cacheDir: string, index: MeshCacheIndex) {
  await atomicWrite(join(cacheDir, MESH_INDEX_FILE), JSON.stringify(index, null, 2));
}

/** Packed chunk names are `m<16 hex>.<chunk key>.bin`. */
const PACKED_NAME = /^m[0-9a-f]{16}\..*\.bin$/;
/** Pre-packed layout wrote one file per buffer; recognised so it is reclaimed. */
/**
 * Drop packed chunks that the current index no
 * longer references, so the cache tracks its content instead of growing.
 * Only files matching this cache's own naming are touched, so a directory shared
 * with other content is never collateral damage.
 */
export async function pruneMeshCache(cacheDir: string, files: ReadonlySet<string>, index: MeshCacheIndex) {
  const live = new Set([MESH_INDEX_FILE]);
  for (const view of Object.values(index.views))
    for (const key of view.chunks) live.add(`${view.parts?.[key]?.prefix ?? view.prefix}.${key}.bin`);
  await Promise.all(
    [...files]
      .filter((file) => !live.has(file) && PACKED_NAME.test(file))
      .map((file) => rm(join(cacheDir, file), { force: true })),
  );
}

/** Axis-aligned geometry bounds of a chunk mesh, or null when empty. */
export function chunkMeshBounds(data: MeshData): Box | null {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const positions of [data.positions, data.translucentPositions]) {
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i],
        y = positions[i + 1],
        z = positions[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }
  return minX <= maxX ? { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] } : null;
}

/** Scene-relative prefix for a packed chunk, e.g. `cache/meshes/<id>/m1a2b.<key>`. */
export function meshChunkPrefix(projectRoot: string, cacheDir: string, prefix: string, key: string) {
  return relative(projectRoot, join(cacheDir, `${prefix}.${key}`)).replaceAll('\\', '/');
}

/** Chunk key (`cx,cy,cz`) to its world-space origin, for the position codec. */
export function chunkOrigin(key: string): number[] {
  const [cx, cy, cz] = key.split(',').map(Number);
  return [cx * CHUNK, cy * CHUNK, cz * CHUNK];
}
