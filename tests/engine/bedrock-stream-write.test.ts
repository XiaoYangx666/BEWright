import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { LevelDb } from '@bewright/leveldb';
import { AIR, Structure, type Box, type Vec3 } from '../../src/core/structure.js';
import { minecraftBlock as b } from '../../src/blocks/registry.js';
import { createBedrockWorld } from '../../src/targets/bedrock/create.js';
import { inspectWorldRegionMetadata } from '../../src/targets/bedrock/region.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';
import { writeStructureToWorld } from '../../src/targets/bedrock/world.js';
import { paletteStateToDirectState } from '@bewright/world/bedrock/direct-format';
import { placeStructureOffset, placedWorldBox, transformBedrockPaletteState, type PlacementTransform } from '@bewright/world/bedrock/transform';
import {
  verifyColumnStreamInWorld,
  verifyWrittenCells,
  writeCellsToWorld,
  writeColumnStreamToWorld,
  WriteCellList,
} from '@bewright/world/bedrock/write';

async function fixture(t: test.TestContext, name: string) {
  await mkdir('cache', { recursive: true });
  const root = await mkdtemp(join('cache', `${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function createWorld(root: string, name: string) {
  return (
    await createBedrockWorld({
      parentDir: root,
      name,
      folderName: name,
      spawn: [0, -60, 0],
      seed: 7,
    })
  ).world;
}

function worldDigest(world: string) {
  const db = LevelDb.open(join(world, 'db'), { readOnly: true });
  try {
    const hash = createHash('sha256');
    let count = 0;
    db.scanRange(undefined, undefined, (key, value) => {
      count++;
      const length = Buffer.allocUnsafe(8);
      length.writeUInt32LE(key.length, 0);
      length.writeUInt32LE(value.length, 4);
      hash.update(length).update(key).update(value);
    });
    return { count, hash: hash.digest('hex') };
  } finally {
    db.close();
  }
}

const dirt = b('dirt');
const stone = b('stone');
const gold = b('gold_block');

function seedBackground(world: string, box: Box) {
  const palette = [AIR, dirt, gold].map((state) => paletteStateToDirectState(state));
  const cells = new WriteCellList((box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]));
  for (let x = box.min[0]; x < box.max[0]; x++)
    for (let y = box.min[1]; y < box.max[1]; y++)
      for (let z = box.min[2]; z < box.max[2]; z++) {
        cells.push({
          x,
          y,
          z,
          paletteIndex: 1,
          secondaryPaletteIndex: y === 0 && (x + z) % 3 === 0 ? 2 : 0,
        });
      }
  return writeCellsToWorld({ world, dimension: 0, palette, cells, box, skipEmptyChunks: true });
}

function genericPayload(
  structure: Structure,
  region: Box,
  position: readonly [number, number, number],
  transform: PlacementTransform,
) {
  const size: [number, number, number] = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const placement = { origin: position, size, transform };
  const ids = new Set<number>();
  let count = 0;
  structure.forEach((_x, _y, _z, id) => {
    ids.add(id);
    count++;
  }, region);
  const palette = [paletteStateToDirectState(AIR)];
  const idToPalette = new Map<number, number>();
  const active = transform.rotation !== 0 || transform.mirrorX || transform.mirrorZ;
  for (const id of [...ids].sort((left, right) => left - right)) {
    const state = structure.palette[id];
    if (!state) throw new Error(`missing palette state ${id}`);
    const base = paletteStateToDirectState(state);
    palette.push(active ? transformBedrockPaletteState(base, transform) : base);
    idToPalette.set(id, palette.length - 1);
  }
  const cells = new WriteCellList(count);
  structure.forEach((x, y, z, id) => {
    const [worldX, worldY, worldZ] = placeStructureOffset(
      x - region.min[0],
      y - region.min[1],
      z - region.min[2],
      placement,
    );
    cells.push({ x: worldX, y: worldY, z: worldZ, paletteIndex: idToPalette.get(id)! });
  }, region);
  return { palette, cells, box: placedWorldBox(placement), volume: size[0] * size[1] * size[2] };
}

test('streaming structure writes match the generic cell writer across transforms and cell kinds', async (t) => {
  const root = await fixture(t, 'stream-parity');
  const region: Box = { min: [-10, -3, -10], max: [10, 3, 10] };
  const position: Vec3 = [-16, -2, -16];
  const structure = new Structure(false);
  let airLocal: Vec3 | undefined;
  let voidLocal: Vec3 | undefined;
  for (let x = region.min[0]; x < region.max[0]; x++)
    for (let y = region.min[1]; y < region.max[1]; y++)
      for (let z = region.min[2]; z < region.max[2]; z++) {
        if ((x * 3 + y * 5 + z * 7) % 11 === 0) {
          voidLocal ??= [x, y, z];
          continue;
        }
        if ((x + y * 2 + z) % 13 === 0) {
          airLocal ??= [x, y, z];
          structure.set(x, y, z, AIR);
        } else if ((x + y + z) % 5 === 0) structure.set(x, y, z, stone);
        else if (x % 4 === 0 && z % 4 === 0) structure.set(x, y, z, gold);
        else structure.set(x, y, z, dirt);
      }
  // A cell outside the placement region must stay untouched in both paths.
  structure.set(14, 0, 14, stone);
  assert.ok(airLocal && voidLocal);
  const backgroundBox: Box = { min: [-32, -4, -32], max: [16, 6, 16] };
  const transforms: (PlacementTransform & { skipEmptyChunks?: boolean })[] = [
    { rotation: 0, mirrorX: false, mirrorZ: false, skipEmptyChunks: true },
    { rotation: 0, mirrorX: false, mirrorZ: false, skipEmptyChunks: false },
    { rotation: 90, mirrorX: false, mirrorZ: false, skipEmptyChunks: false },
    { rotation: 180, mirrorX: true, mirrorZ: false, skipEmptyChunks: false },
    { rotation: 270, mirrorX: false, mirrorZ: true, skipEmptyChunks: false },
  ];
  for (const [index, config] of transforms.entries()) {
    const { rotation, mirrorX, mirrorZ, skipEmptyChunks } = config;
    const transform: PlacementTransform = { rotation, mirrorX, mirrorZ };
    const streamWorld = await createWorld(root, `stream-${index}`);
    const genericWorld = await createWorld(root, `generic-${index}`);
    await seedBackground(streamWorld, backgroundBox);
    await seedBackground(genericWorld, backgroundBox);

    const stream = await writeStructureToWorld(structure, region, {
      world: streamWorld,
      position,
      rotation,
      mirrorX,
      mirrorZ,
      backup: false,
      skipEmptyChunks,
      reportOverwrites: true,
      verify: true,
    });
    const payload = genericPayload(structure, region, position, transform);
    const generic = await writeCellsToWorld({
      world: genericWorld,
      dimension: 0,
      palette: payload.palette,
      cells: payload.cells,
      box: payload.box,
      skipEmptyChunks,
      reportOverwrites: true,
    });
    const genericVerification = await verifyWrittenCells({
      world: genericWorld,
      dimension: 0,
      palette: payload.palette,
      cells: payload.cells,
    });
    assert.equal(stream.placedBlocks, payload.cells.length);
    assert.equal(stream.regionCells, payload.volume);
    assert.equal(stream.touchedChunks, generic.touchedChunks, `touched chunks for transform ${index}`);
    assert.equal(stream.initializedChunks, generic.initializedChunks);
    assert.equal(stream.chunkVersion, generic.chunkVersion);
    assert.deepEqual(stream.overwrites, generic.overwrites);
    assert.deepEqual(stream.verification, genericVerification);
    assert.deepEqual(worldDigest(streamWorld), worldDigest(genericWorld), `logical records for transform ${index}`);
    if (index === 0) {
      const worldBox = payload.box;
      const blocks = await readWorldBlocks(streamWorld, [worldBox]);
      const toWorld = (local: Vec3): Vec3 => [
        local[0] - region.min[0] + position[0],
        local[1] - region.min[1] + position[1],
        local[2] - region.min[2] + position[2],
      ];
      const airWorld = toWorld(airLocal);
      const voidWorld = toWorld(voidLocal);
      assert.equal(blocks.get(...airWorld), null, 'explicit air clears the seeded background');
      assert.equal(blocks.get(...voidWorld)?.name, 'minecraft:dirt', 'VOID keeps the seeded background');
    }
  }
});

test('streaming writes preserve untouched secondary layers and clear written cells', async (t) => {
  const root = await fixture(t, 'stream-secondary');
  const world = await createWorld(root, 'secondary');
  const palette = [AIR, dirt, gold].map((state) => paletteStateToDirectState(state));
  const seeded = new WriteCellList();
  for (const [x, z] of [
    [0, 0],
    [1, 0],
    [0, 1],
  ] as const)
    seeded.push({ x, y: 0, z, paletteIndex: 1, secondaryPaletteIndex: 2 });
  const box: Box = { min: [0, 0, 0], max: [16, 1, 16] };
  await writeCellsToWorld({ world, palette, cells: seeded, box, skipEmptyChunks: true });
  const before = await inspectWorldRegionMetadata(world, { min: [0, 0, 0], max: [2, 1, 2] }, 0);
  assert.equal(before.secondaryLayers.length, 1);
  assert.equal(before.secondaryLayers[0]?.count, 3);

  const patch = new Structure(false);
  patch.set(0, 0, 0, stone);
  patch.set(1, 0, 0, AIR);
  // (0, 0, 1) stays VOID and must keep both primary and secondary layers.
  const result = await writeStructureToWorld(patch, { min: [0, 0, 0], max: [2, 1, 2] }, {
    world,
    position: [0, 0, 0],
    backup: false,
    skipEmptyChunks: true,
    verify: true,
  });
  assert.equal(result.verification?.matched, 2);
  const after = await inspectWorldRegionMetadata(world, { min: [0, 0, 0], max: [2, 1, 2] }, 0);
  assert.deepEqual(
    after.secondaryLayers.flatMap((layer) => layer.positions),
    [[0, 0, 1]],
  );
  const blocks = await readWorldBlocks(world, [{ min: [0, 0, 0], max: [2, 1, 2] }]);
  assert.equal(blocks.get(0, 0, 0)?.name, 'minecraft:stone');
  assert.equal(blocks.get(1, 0, 0), null);
  assert.equal(blocks.get(0, 0, 1)?.name, 'minecraft:dirt');
});

test('streaming verification reports mismatches from the reopened world', async (t) => {
  const root = await fixture(t, 'stream-verify');
  const world = await createWorld(root, 'verify');
  const palette = [AIR, stone, gold].map((state) => paletteStateToDirectState(state));
  let fillCount = 0;
  const columns = [
    {
      x: 2,
      z: -1,
      fill(add: (x: number, y: number, z: number, paletteIndex: number) => void) {
        fillCount++;
        add(2 * 16 + 1, 5, -1 * 16 + 2, fillCount === 1 ? 1 : 2);
      },
    },
  ];
  const box: Box = { min: [32, 0, -16], max: [48, 16, 0] };
  await writeColumnStreamToWorld({ world, palette, columns, box, skipEmptyChunks: true });
  const analysis = await verifyColumnStreamInWorld({ world, palette, columns });
  assert.equal(fillCount, 2);
  assert.equal(analysis.cells, 1);
  assert.equal(analysis.matched, 0);
  assert.equal(analysis.different, 1);
  assert.equal(analysis.empty, 0);
  assert.equal(analysis.samples[0]?.expected, 'minecraft:gold_block');
  assert.equal(analysis.samples[0]?.current, 'minecraft:stone');
});

test('streaming writes handle large grids, explicit air, and empty box columns', async (t) => {
  const root = await fixture(t, 'stream-large');
  const world = await createWorld(root, 'large');
  const region: Box = { min: [0, 0, 0], max: [48, 12, 48] };
  const position: Vec3 = [64, -40, 64];
  const structure = new Structure(false);
  let written = 0;
  let explicitAir = 0;
  for (let x = 0; x < 48; x++)
    for (let y = 0; y < 12; y++)
      for (let z = 0; z < 48; z++) {
        if ((x + y + z) % 17 === 0) continue;
        if ((x * 5 + z * 3 + y) % 23 === 0) {
          structure.set(x, y, z, AIR);
          explicitAir++;
        } else if ((x + y + z) % 3 === 0) structure.set(x, y, z, stone);
        else structure.set(x, y, z, gold);
        written++;
      }
  const result = await writeStructureToWorld(structure, region, {
    world,
    position,
    backup: false,
    skipEmptyChunks: true,
    reportOverwrites: true,
    verify: true,
  });
  assert.equal(result.placedBlocks, written);
  assert.equal(result.regionCells, 48 * 12 * 48);
  assert.equal(result.overwrites?.cells, written);
  assert.equal(result.overwrites?.empty, written - explicitAir);
  assert.equal(result.overwrites?.matched, explicitAir);
  assert.equal(result.verification?.cells, written);
  assert.equal(result.verification?.matched, written);
  assert.equal(result.verification?.different, 0);
  assert.equal(result.touchedChunks, 3 * 3);

  const emptyWorld = await createWorld(root, 'empty-box');
  const sparse = new Structure(false);
  sparse.set(0, 0, 0, stone);
  const sparseBox: Box = { min: [0, 0, 0], max: [32, 16, 32] };
  const withEmpty = await writeStructureToWorld(sparse, sparseBox, {
    world: emptyWorld,
    position: [48, -32, 48],
    backup: false,
    skipEmptyChunks: false,
    verify: true,
  });
  assert.equal(withEmpty.touchedChunks, 4, 'empty box columns are still initialized');
  assert.equal(withEmpty.initializedChunks, 4);
  assert.equal(withEmpty.verification?.matched, 1);
  const meta = await inspectWorldRegionMetadata(
    emptyWorld,
    { min: [48, -32, 48], max: [80, -16, 80] },
    0,
  );
  assert.equal(meta.chunks.length, 4);
  assert.ok(meta.chunks.every((chunk) => chunk.present));
});
