import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { AIR, Structure, type Box } from '../../src/core/structure.js';
import { minecraftBlock as b } from '../../src/blocks/registry.js';
import { createBedrockWorld } from '../../src/targets/bedrock/create.js';
import { applyLocalEdit, type LocalEditSpec } from '../../src/targets/bedrock/local-edit.js';
import { exportMcstructure } from '../../src/targets/bedrock/mcstructure.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';
import { directStructureStream, placeStructureInWorld, writeStructureToWorld } from '../../src/targets/bedrock/world.js';

async function fixture(t: test.TestContext, name: string) {
  await mkdir('cache', { recursive: true });
  const root = await mkdtemp(join('cache', `${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const created = await createBedrockWorld({
    parentDir: root,
    name,
    folderName: 'world',
    spawn: [0, -60, 0],
    seed: 3,
  });
  return { root, world: created.world };
}

async function hashTree(directory: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (current: string, prefix: string) => {
    for (const name of (await readdir(current)).sort()) {
      const path = join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = await import('node:fs/promises').then((fs) => fs.lstat(path));
      if (info.isDirectory()) await walk(path, rel);
      else hash.update(rel).update(await readFile(path));
    }
  };
  await walk(directory, '');
  return hash.digest('hex');
}

test('world writes handle negative coordinates, cross-chunk boxes, explicit air, VOID and missing chunks', async (t) => {
  const { world } = await fixture(t, 'negative-cross-chunk');
  const baseBox: Box = { min: [-16, 60, -16], max: [1, 62, 1] };
  const base = new Structure(false);
  base.set(-16, 60, -16, b('stone'));
  base.set(-1, 60, -1, b('gold_block'));
  base.set(0, 60, 0, b('diamond_block'));
  base.set(0, 61, 0, b('oak_planks'));
  await writeStructureToWorld(base, baseBox, {
    world,
    position: baseBox.min,
    backup: false,
    skipEmptyChunks: true,
  });
  const before = await readWorldBlocks(world, [baseBox]);
  assert.equal(before.get(-16, 60, -16)?.name, 'minecraft:stone');
  assert.equal(before.get(-1, 60, -1)?.name, 'minecraft:gold_block');
  assert.equal(before.get(0, 61, 0)?.name, 'minecraft:oak_planks');

  const patchBox: Box = { min: [-16, 60, -16], max: [1, 61, 1] };
  const patch = new Structure(false);
  patch.set(-1, 60, -1, AIR);
  patch.set(0, 60, 0, b('emerald_block'));
  // (-16,60,-16) and (0,61,0) are outside this box or left unset (VOID).
  await writeStructureToWorld(patch, patchBox, {
    world,
    position: patchBox.min,
    backup: false,
    skipEmptyChunks: true,
    verify: true,
  });
  const after = await readWorldBlocks(world, [baseBox]);
  assert.equal(after.get(-1, 60, -1), null, 'explicit air clears existing blocks');
  assert.equal(after.get(-16, 60, -16)?.name, 'minecraft:stone', 'VOID keeps existing blocks');
  assert.equal(after.get(0, 61, 0)?.name, 'minecraft:oak_planks', 'untouched cells stay intact');
  assert.equal(after.get(0, 60, 0)?.name, 'minecraft:emerald_block');

  const missing = await readWorldBlocks(world, [{ min: [256, -64, 256], max: [272, -55, 272] }]);
  assert.equal(missing.inspect().occupied, 0, 'missing chunks read as air without creating records');
});

test('aligned raw mcstructure placement preserves VOID, clears explicit air and keeps source bytes', async (t) => {
  const { root, world } = await fixture(t, 'aligned-raw-v1');
  const backgroundBox: Box = { min: [-16, 10, -16], max: [0, 12, 0] };
  const background = new Structure(false);
  background.fill(backgroundBox, b('dirt'));
  await writeStructureToWorld(background, backgroundBox, {
    world,
    position: backgroundBox.min,
    backup: false,
    skipEmptyChunks: true,
  });
  const rawBox: Box = { min: [0, 0, 0], max: [4, 2, 4] };
  const rawModel = new Structure(false);
  rawModel.set(0, 0, 0, b('stone'));
  rawModel.set(1, 0, 0, AIR);
  rawModel.set(0, 1, 0, b('gold_block'));
  const rawFile = join(root, 'raw.mcstructure');
  await writeFile(rawFile, exportMcstructure(rawModel, rawBox));
  const rawHash = createHash('sha256').update(await readFile(rawFile)).digest('hex');
  await placeStructureInWorld({ world, structure: rawFile, position: [-16, 10, -16], backup: false });
  assert.equal(createHash('sha256').update(await readFile(rawFile)).digest('hex'), rawHash);
  const readBox: Box = { min: [-16, 10, -16], max: [-12, 12, -12] };
  const blocks = await readWorldBlocks(world, [readBox]);
  assert.equal(blocks.get(-16, 10, -16)?.name, 'minecraft:stone');
  assert.equal(blocks.get(-15, 10, -16), null, 'explicit air clears background');
  assert.equal(blocks.get(-14, 10, -16)?.name, 'minecraft:dirt', 'VOID keeps background');
  assert.equal(blocks.get(-16, 11, -16)?.name, 'minecraft:gold_block');
});

test('stale expected plan is rejected before backup and leaves the world untouched', async (t) => {
  const { root, world } = await fixture(t, 'stale-expected');
  const cell = [32, -55, 32] as const;
  const box: Box = { min: [...cell], max: [cell[0] + 1, cell[1] + 1, cell[2] + 1] };
  const original = new Structure(false);
  original.set(...cell, b('stone'));
  await writeStructureToWorld(original, box, { world, position: box.min, backup: false, skipEmptyChunks: true });
  const expectedFile = join(root, 'expected.blk');
  const expected = new Structure(false);
  expected.set(...cell, b('stone'));
  await writeFile(expectedFile, Buffer.concat([...directStructureStream(expected, box, { worldSnapshot: true }).chunks]));

  const live = new Structure(false);
  live.set(...cell, b('gold_block'));
  await writeStructureToWorld(live, box, { world, position: box.min, backup: false, skipEmptyChunks: true });
  const before = await hashTree(world);
  const patch = new Structure(false);
  patch.set(...cell, b('diamond_block'));
  const backupDestination = join(root, 'should-not-be-created');
  await assert.rejects(
    () =>
      writeStructureToWorld(patch, box, {
        world,
        position: box.min,
        backup: false,
        backupDestination,
        skipEmptyChunks: true,
        expectedFile,
        verify: true,
      }),
    /world changed after deployment planning/,
  );
  assert.equal(existsSync(backupDestination), false, 'expected-check failure must happen before backup');
  assert.equal(await hashTree(world), before);
  assert.equal((await readWorldBlocks(world, [box])).get(...cell)?.name, 'minecraft:gold_block');
});

test('local edit writes only a verified new copy and leaves every source file unchanged', async (t) => {
  const { root, world } = await fixture(t, 'source-immutable');
  const cell = [32, -55, 32] as const;
  const box: Box = { min: [...cell], max: [cell[0] + 1, cell[1] + 1, cell[2] + 1] };
  const base = new Structure(false);
  base.set(...cell, b('stone'));
  await writeStructureToWorld(base, box, { world, position: box.min, backup: false, skipEmptyChunks: true });
  const sourceBefore = await hashTree(world);
  const spec: LocalEditSpec = {
    version: 1,
    edit: box,
    changes: [
      {
        position: [...cell],
        expect: { name: 'minecraft:stone', states: {} },
        set: { name: 'minecraft:emerald_block', states: {} },
      },
    ],
  };
  const output = join(root, 'copy');
  const report = await applyLocalEdit(world, output, spec);
  assert.equal(report.applied, 1);
  assert.equal(report.verification.sourceUnchanged, true);
  assert.equal(await hashTree(world), sourceBefore, 'source LevelDB files stay byte-identical');
  assert.equal((await readWorldBlocks(output, [box])).get(...cell)?.name, 'minecraft:emerald_block');
  const outputHash = await hashTree(output);
  const noop = await applyLocalEdit(output, join(root, 'copy-noop'), spec);
  assert.equal(noop.applied, 0);
  assert.equal(noop.writer, null);
  assert.equal(await hashTree(output), outputHash);
});
