import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { MESH_CACHE_VERSION, packMeshData } from '@bewright/preview/mesh-buffers';
import { CHUNK, type Box, type State, type Structure } from '../core/structure.js';
import { customBlockFingerprint } from '../blocks/bedrock-pack.js';
import { atomicWrite } from '../project/paths.js';
import type { MeshData, MeshDiagnostic } from './mesher.js';

export * from '@bewright/preview/mesh-buffers';

type Origin = readonly number[];

export type MeshArtifact = {
  /** File-name prefix shared by every chunk of this mesh, relative to the mesh output directory. */
  prefix: string;
  chunks: string[];
  quads: number;
  bytes: number;
  diagnostics: MeshDiagnostic[];
  parts?: Record<string, { prefix: string; quads: number; diagnostics: MeshDiagnostic[]; bounds?: Box }>;
};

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

function visualState(state: State | null) {
  const fingerprint = state && customBlockFingerprint(state.name);
  return fingerprint ? [state, fingerprint] : state;
}

/** Writes `<baseName>.bin`; the caller composes the base name and reuses it as
 *  the prefix it records in `chunkFiles`, so writer and reader cannot drift. */
async function writePackedMesh(meshDir: string, baseName: string, data: MeshData, origin: Origin) {
  const buffer = packMeshData(data, origin);
  await atomicWrite(join(meshDir, `${baseName}.bin`), buffer);
  return buffer.length;
}

/**
 * Writing is a cold build's largest single cost, and the filesystem prefers a
 * queue over one awaited file at a time. Kept bounded so a huge model cannot
 * hold thousands of packed buffers at once.
 */
const WRITE_CONCURRENCY = 16;

export async function writePackedMeshes(
  meshDir: string,
  items: readonly { baseName: string; data: MeshData; origin: Origin }[],
  concurrency = WRITE_CONCURRENCY,
) {
  let bytes = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      bytes += await writePackedMesh(meshDir, item.baseName, item.data, item.origin);
    }
  });
  await Promise.all(workers);
  return bytes;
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

/** Scene-relative prefix for a packed chunk, e.g. `output/meshes/view-0.<key>`. */
export function meshChunkPrefix(projectRoot: string, meshDir: string, prefix: string, key: string) {
  return relative(projectRoot, join(meshDir, `${prefix}.${key}`)).replaceAll('\\', '/');
}

/** Chunk key (`cx,cy,cz`) to its world-space origin, for the position codec. */
export function chunkOrigin(key: string): number[] {
  const [cx, cy, cz] = key.split(',').map(Number);
  return [cx * CHUNK, cy * CHUNK, cz * CHUNK];
}
