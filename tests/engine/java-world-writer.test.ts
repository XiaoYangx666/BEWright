import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import { block, Structure } from '../../src/core/structure.js';
import { decodeNbt } from '@bewright/structure/nbt';
import { exportJavaWorld } from '../../src/targets/java/world.js';

async function readRegionChunk(path: string, cx: number, cz: number) {
  const region = await readFile(path);
  const rx = Math.floor(cx / 32);
  const rz = Math.floor(cz / 32);
  const index = (((cx % 32) + 32) % 32) + (((cz % 32) + 32) % 32) * 32;
  const location = region.readUInt32BE(index * 4);
  const offset = location >>> 8;
  assert.ok(offset >= 2, `chunk ${cx},${cz} must have a sector for region ${rx},${rz}`);
  const length = region.readUInt32BE(offset * 4096);
  assert.equal(region[offset * 4096 + 4], 2, 'chunk must use zlib compression');
  const compressed = region.subarray(offset * 4096 + 5, offset * 4096 + 5 + length - 1);
  return decodeNbt(inflateSync(compressed)).tag;
}

test('Java exporter writes multiple chunks per region and negative region coordinates', async () => {
  const root = join(tmpdir(), `bewright-java-writer-${process.pid}-${Date.now()}`);
  const output = join(root, 'world');
  const previousBin = process.env.BLOCKWRIGHT_BIN_DIR;
  process.env.BLOCKWRIGHT_BIN_DIR = join(root, 'no-sidecar-here');
  try {
    const world = new Structure();
    world.set(0, 0, 0, block('stone'));
    world.set(15, 0, 15, block('gold_block'));
    world.set(1, 0, 0, block('oak_fence'));
    world.set(2, 0, 0, block('oak_fence'));
    world.set(-1, -64, 16, block('oak_stairs', { weirdo_direction: 1, upside_down_bit: false }));
    const report = await exportJavaWorld(
      world,
      { min: [-16, -64, 0], max: [16, 1, 32] },
      {
        output,
        name: 'Writer test',
        spawn: [0, 1, 0],
        seed: -5,
      },
    );
    assert.deepEqual(
      { chunks: report.chunks, regions: report.regions, blocks: report.blocks },
      {
        chunks: 2,
        regions: 2,
        blocks: 5,
      },
    );
    assert.equal(report.world, output);

    const regionDir = join(output, 'dimensions', 'minecraft', 'overworld', 'region');
    assert.deepEqual((await readdir(regionDir)).sort(), ['r.-1.0.mca', 'r.0.0.mca']);
    const positive = await readRegionChunk(join(regionDir, 'r.0.0.mca'), 0, 0);
    assert.equal(positive.type, 'compound');
    if (positive.type !== 'compound') return;
    assert.deepEqual(positive.value.xPos, { type: 'int', value: 0 });
    assert.deepEqual(positive.value.zPos, { type: 'int', value: 0 });
    assert.deepEqual(positive.value.yPos, { type: 'int', value: -4 });
    assert.deepEqual(positive.value.DataVersion, { type: 'int', value: 4790 });
    const negative = await readRegionChunk(join(regionDir, 'r.-1.0.mca'), -1, 1);
    assert.equal(negative.type, 'compound');
    if (negative.type !== 'compound') return;
    assert.deepEqual(negative.value.xPos, { type: 'int', value: -1 });
    assert.deepEqual(negative.value.zPos, { type: 'int', value: 1 });
    const sections = negative.value.sections;
    assert.equal(sections?.type, 'list');
    if (sections?.type !== 'list') return;
    assert.equal(sections.value.length, 1);
    const section = sections.value[0];
    assert.equal(section.type, 'compound');
    if (section.type !== 'compound') return;
    assert.deepEqual(section.value.Y, { type: 'byte', value: -4 });

    const level = decodeNbt(gunzipSync(await readFile(join(output, 'level.dat'))));
    assert.equal(level.tag.type, 'compound');
    if (level.tag.type !== 'compound') return;
    const data = level.tag.value.Data;
    assert.equal(data?.type, 'compound');
    if (data?.type !== 'compound') return;
    assert.deepEqual(data.value.spawn, {
      type: 'compound',
      value: {
        pos: { type: 'intArray', value: new Int32Array([0, 1, 0]) },
        pitch: { type: 'float', value: 0 },
        yaw: { type: 'float', value: 0 },
        dimension: { type: 'string', value: 'minecraft:overworld' },
      },
    });
    const worldGen = decodeNbt(gunzipSync(await readFile(join(output, 'data', 'minecraft', 'world_gen_settings.dat'))));
    assert.equal(worldGen.tag.type, 'compound');
    if (worldGen.tag.type !== 'compound') return;
    const genData = worldGen.tag.value.data;
    assert.equal(genData?.type, 'compound');
    if (genData?.type !== 'compound') return;
    assert.deepEqual(genData.value.seed, { type: 'long', value: -5n });

    await assert.rejects(
      () =>
        exportJavaWorld(
          world,
          { min: [-16, -64, 0], max: [16, 1, 32] },
          {
            output,
            name: 'Writer test',
          },
        ),
      /Refusing to overwrite/,
    );
    assert.ok(!(await readdir(root)).some((name) => name.includes('.blockwright-tmp-')), 'no temp directory remains');
  } finally {
    if (previousBin === undefined) delete process.env.BLOCKWRIGHT_BIN_DIR;
    else process.env.BLOCKWRIGHT_BIN_DIR = previousBin;
    await rm(root, { recursive: true, force: true });
  }
});

test('Java export rejects invalid Y before creating the output world', async () => {
  const root = join(tmpdir(), `bewright-java-invalid-${process.pid}-${Date.now()}`);
  try {
    const world = new Structure();
    world.set(0, 320, 0, block('stone'));
    const output = join(root, 'world');
    await assert.rejects(
      () =>
        exportJavaWorld(
          world,
          { min: [0, 0, 0], max: [1, 321, 1] },
          {
            output,
            name: 'Invalid',
          },
        ),
      /Y range/,
    );
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(root), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
