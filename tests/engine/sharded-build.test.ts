import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Structure, type Box } from '@bewright/core';
import { minecraftBlock } from '@bewright/blocks';
import { applyBedrockWallConnections } from '@bewright/blocks/connections';
import { defineBuilding } from '@bewright/authoring/definition';
import { sceneMesher, unpackMeshData } from '@bewright/preview';
import { chunkOrigin } from '../../src/mesh/artifacts.js';
import { buildShardedMeshes, forEachBuiltTile, tileRegions } from '../../src/content/tiles.js';

const stone = minecraftBlock('stone');
const wall = minecraftBlock('cobblestone_wall');

function populateRegion(world: Structure, region: Box, fullBounds: Box) {
  const minX = Math.max(region.min[0], fullBounds.min[0]);
  const maxX = Math.min(region.max[0], fullBounds.max[0]);
  const minZ = Math.max(region.min[2], fullBounds.min[2]);
  const maxZ = Math.min(region.max[2], fullBounds.max[2]);
  if (minX >= maxX || minZ >= maxZ) return;

  // Floor slab covering the whole footprint
  world.fill({ min: [minX, 0, minZ], max: [maxX, 1, maxZ] }, stone);

  // Continuous wall crossing tile boundary x = 0 and z = 0
  if (minZ <= 0 && maxZ > 0) {
    for (let x = minX; x < maxX; x++) world.set(x, 1, 0, wall);
  }
  if (minX <= 0 && maxX > 0) {
    for (let z = minZ; z < maxZ; z++) world.set(0, 1, z, wall);
  }
}

test('tileRegions partitions bounds without gaps or overlaps, including negative coordinates', () => {
  const bounds: Box = { min: [-32, -4, -16], max: [50, 12, 64] };
  const tiles = tileRegions(bounds, 32, 1);
  assert.equal(tiles.length, 3 * 3);
  for (const tile of tiles) {
    assert.equal(tile.halo, 1);
    assert.equal(tile.paddedRegion.min[0], tile.region.min[0] - 1);
    assert.equal(tile.paddedRegion.max[0], tile.region.max[0] + 1);
    assert.equal(tile.paddedRegion.min[1], bounds.min[1]);
    assert.equal(tile.paddedRegion.max[1], bounds.max[1]);
  }
  // Check exact coverage of every integer column
  let coveredArea = 0;
  for (const t of tiles) {
    coveredArea += (t.region.max[0] - t.region.min[0]) * (t.region.max[2] - t.region.min[2]);
  }
  assert.equal(coveredArea, (bounds.max[0] - bounds.min[0]) * (bounds.max[2] - bounds.min[2]));
  assert.throws(() => tileRegions(bounds, 10, 1), /multiple of 16/);
  assert.throws(() => tileRegions(bounds, 16, -1), /non-negative/);
});

test('sharded unlit build matches full build wall connections and packed chunk geometry', async () => {
  const bounds: Box = { min: [-32, 0, -32], max: [32, 8, 32] };
  const definition = defineBuilding({
    id: 'sharded-wall-test',
    name: 'Sharded Wall Test',
    bounds,
    tileShard: 32,
    build() {
      const world = new Structure(false);
      populateRegion(world, bounds, bounds);
      return world;
    },
    buildTile(_args, tile) {
      const world = new Structure(false);
      populateRegion(world, tile.paddedRegion, bounds);
      return world;
    },
  });

  // Reference full build
  const fullWorld = definition.build({}) as Structure;
  applyBedrockWallConnections(fullWorld, bounds);

  // Check cell-by-cell state parity across tile boundaries (including walls at x=0, z=0)
  const tileCount = await forEachBuiltTile(definition, {}, { connections: 'bedrock', halo: 1 }, (tile, world) => {
    for (let x = tile.region.min[0]; x < tile.region.max[0]; x++) {
      for (let z = tile.region.min[2]; z < tile.region.max[2]; z++) {
        for (let y = 0; y < 3; y++) {
          assert.deepEqual(
            world.get(x, y, z),
            fullWorld.get(x, y, z),
            `state mismatch at (${x},${y},${z}) in tile ${JSON.stringify(tile.region)}`,
          );
        }
      }
    }
  });
  assert.equal(tileCount, 4);

  // Compare sharded packed mesh output against full mesher output
  const meshDir = await mkdtemp(join(tmpdir(), 'bewright-sharded-'));
  try {
    const sharded = await buildShardedMeshes(definition, {}, {
      meshDir,
      prefix: 'm0000000000000001',
      lit: false,
    });
    assert.equal(sharded.tiles, 4);
    assert.equal(sharded.lightMs, 0);

    const fullMesher = sceneMesher(fullWorld, bounds, {}, null);
    let fullQuads = 0;
    for (const key of sharded.entry.chunks) {
      const expected = fullMesher.chunk(key)!;
      fullQuads += expected.quads;
      const part = sharded.entry.parts![key]!;
      assert.ok(part.bounds, `chunk ${key} should record geometry AABB`);
      const bytes = await readFile(join(meshDir, `${part.prefix}.${key}.bin`));
      const actual = unpackMeshData(bytes, chunkOrigin(key));
      assert.deepEqual(actual.positions, expected.positions, `positions mismatch for ${key}`);
      assert.deepEqual(actual.colors, expected.colors, `colors mismatch for ${key}`);
    }
    assert.equal(sharded.entry.quads, fullQuads);
  } finally {
    await rm(meshDir, { recursive: true, force: true });
  }
});
