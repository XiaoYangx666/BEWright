import { mkdir } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { applyBedrockWallConnections } from '../blocks/connections.js';
import { assertBox, CHUNK, type Box, type Structure } from '../core/structure.js';
import {
  buildingModelWorld,
  type BuildingArgs,
  type BuildingDefinition,
  type BuildingTileContext,
} from './definition.js';
import {
  MESH_CACHE_VERSION,
  chunkMeshBounds,
  chunkOrigin,
  writePackedMeshes,
  type MeshArtifact,
} from '../mesh/artifacts.js';
import type { MeshData, MeshDiagnostic } from '../mesh/mesher.js';

export const DEFAULT_TILE_SHARD = 64;
const MESH_WRITE_BATCH = 16;

/**
 * Partition `bounds` into non-overlapping half-open X-Z column tiles, each
 * paired with a horizontally padded region covering `halo` neighbor blocks.
 * Unlit builds only need `halo = 1` (neighbor culling & wall connections);
 * lit builds need `halo = 16` (block-light and horizontal sky-flood reach).
 */
export function tileRegions(bounds: Box, shard = DEFAULT_TILE_SHARD, halo = 1): BuildingTileContext[] {
  assertBox(bounds);
  if (!Number.isSafeInteger(shard) || shard < CHUNK || shard % CHUNK !== 0)
    throw new Error(`Tile shard must be a positive multiple of ${CHUNK}: ${shard}`);
  if (!Number.isSafeInteger(halo) || halo < 0)
    throw new Error(`Tile halo must be a non-negative integer: ${halo}`);

  const tiles: BuildingTileContext[] = [];
  for (let x = bounds.min[0]; x < bounds.max[0]; x += shard) {
    const maxX = Math.min(x + shard, bounds.max[0]);
    for (let z = bounds.min[2]; z < bounds.max[2]; z += shard) {
      const maxZ = Math.min(z + shard, bounds.max[2]);
      const region: Box = { min: [x, bounds.min[1], z], max: [maxX, bounds.max[1], maxZ] };
      const paddedRegion: Box = {
        min: [x - halo, bounds.min[1], z - halo],
        max: [maxX + halo, bounds.max[1], maxZ + halo],
      };
      tiles.push({ region, paddedRegion, shard, halo });
    }
  }
  return tiles;
}

export type ShardedTileOptions = Readonly<{
  shard?: number;
  /** Derive Bedrock wall states inside each tile's core region in place (no clone). */
  connections?: 'bedrock' | 'preserve';
  /** Horizontal halo width; defaults to 1 (unlit) or 16 when caller requests lighting. */
  halo?: number;
}>;

/**
 * Iterate over horizontal column tiles produced by `definition.buildTile`,
 * deriving wall connections in-place without ever cloning or retaining the
 * whole building in memory.
 */
export async function forEachBuiltTile(
  definition: BuildingDefinition,
  args: BuildingArgs,
  options: ShardedTileOptions,
  visit: (tile: BuildingTileContext, world: Structure) => void | Promise<void>,
) {
  if (!definition.buildTile) throw new Error(`Building "${definition.id}" does not define buildTile`);
  const shard = options.shard ?? definition.tileShard ?? DEFAULT_TILE_SHARD;
  const halo = options.halo ?? 1;
  const connections = options.connections ?? 'bedrock';
  const tiles = tileRegions(definition.bounds, shard, halo);
  for (const tile of tiles) {
    const model = definition.buildTile(args, tile);
    const { world } = buildingModelWorld(model);
    if (connections === 'bedrock') applyBedrockWallConnections(world, tile.region);
    await visit(tile, world);
  }
  return tiles.length;
}

export type ShardedMeshOptions = Readonly<{
  meshDir: string;
  prefix: string;
  shard?: number;
  style?: Readonly<Record<string, string>>;
  /** Off by default so large unlit builds never allocate LightField grids. */
  lit?: boolean;
  connections?: 'bedrock' | 'preserve';
}>;

export type ShardedMeshResult = Readonly<{
  entry: MeshArtifact;
  tiles: number;
  version: number;
  buildMs: number;
  lightMs: number;
  meshMs: number;
  meshWriteMs: number;
}>;

/**
 * Build, optionally light (windowed), mesh and pack a `buildTile`-capable
 * building one column tile at a time. Peak memory stays bounded by a single
 * tile plus at most `MESH_WRITE_BATCH` pending chunk buffers.
 */
export async function buildShardedMeshes(
  definition: BuildingDefinition,
  args: BuildingArgs,
  options: ShardedMeshOptions,
): Promise<ShardedMeshResult> {
  if (!definition.buildTile) throw new Error(`Building "${definition.id}" does not define buildTile`);
  const [{ sceneMesher }, { meshDiagnostics }, { LightField }] = await Promise.all([
    import('../mesh/scene.js'),
    import('../mesh/mesher.js'),
    import('../mesh/light.js'),
  ]);
  await mkdir(options.meshDir, { recursive: true });
  const lit = options.lit === true;
  const halo = lit ? CHUNK : 1;
  const shard = options.shard ?? definition.tileShard ?? DEFAULT_TILE_SHARD;
  const style = options.style ?? {};
  const connections = options.connections ?? 'bedrock';

  const tiles = tileRegions(definition.bounds, shard, halo);
  const chunks: string[] = [];
  const seenChunks = new Set<string>();
  const parts: NonNullable<MeshArtifact['parts']> = {};
  let quads = 0;
  let bytes = 0;
  let buildMs = 0;
  let lightMs = 0;
  let meshMs = 0;
  let meshWriteMs = 0;

  for (const tile of tiles) {
    const tBuild = performance.now();
    const { world } = buildingModelWorld(definition.buildTile(args, tile));
    if (connections === 'bedrock') applyBedrockWallConnections(world, tile.region);
    buildMs += performance.now() - tBuild;

    let light = null;
    if (lit) {
      const tLight = performance.now();
      light = LightField.computeWindow(world, tile.region, halo);
      lightMs += performance.now() - tLight;
    }

    const tMesh = performance.now();
    const tileWriteStart = meshWriteMs;
    // Pass full `definition.bounds` (not `tile.region`) so the mesher culls
    // internal tile seams against the halo blocks instead of drawing slice caps.
    const mesher = sceneMesher(world, definition.bounds, style, light);
    const pending: { baseName: string; data: MeshData; origin: number[] }[] = [];
    const flushPending = async () => {
      if (!pending.length) return;
      const tWrite = performance.now();
      bytes += await writePackedMeshes(options.meshDir, pending);
      meshWriteMs += performance.now() - tWrite;
      pending.length = 0;
    };

    for (const [key, chunk] of world.chunks) {
      if (seenChunks.has(key)) continue;
      if (chunk.origin.some((v, i) => v >= tile.region.max[i] || v + CHUNK <= tile.region.min[i])) continue;
      const data = mesher.chunk(key);
      if (!data || (!data.positions.length && !data.translucentPositions.length)) continue;
      seenChunks.add(key);
      chunks.push(key);
      quads += data.quads;
      const bounds = chunkMeshBounds(data);
      parts[key] = {
        prefix: options.prefix,
        quads: data.quads,
        diagnostics: data.diagnostics as MeshDiagnostic[],
        ...(bounds ? { bounds } : {}),
      };
      pending.push({ baseName: `${options.prefix}.${key}`, data, origin: chunkOrigin(key) });
      if (pending.length >= MESH_WRITE_BATCH) await flushPending();
    }
    await flushPending();
    meshMs += performance.now() - tMesh - (meshWriteMs - tileWriteStart);
  }

  return {
    entry: {
      prefix: options.prefix,
      chunks,
      quads,
      bytes,
      parts,
      diagnostics: meshDiagnostics(Object.values(parts)),
    },
    tiles: tiles.length,
    version: MESH_CACHE_VERSION,
    buildMs,
    lightMs,
    meshMs,
    meshWriteMs,
  };
}
