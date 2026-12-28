import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import nbt from 'prismarine-nbt';
import { minecraftBlock } from '../../src/blocks/registry.js';
import { editCommand } from '../../src/cli/commands/edit.js';
import { Structure } from '../../src/core/structure.js';
import { sidecarBinary } from '../../src/project/sidecar.js';
import { createBedrockWorld } from '../../src/targets/bedrock/create.js';
import {
  applyLocalEdit,
  applyModelCopy,
  parseLocalEditSpec,
  planLocalEdit,
  type LocalEditSpec,
} from '../../src/targets/bedrock/local-edit.js';
import { exportMcstructure } from '../../src/targets/bedrock/mcstructure.js';
import { inspectWorldRegionMetadata } from '../../src/targets/bedrock/region.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';
import { placeStructureInWorld, writeStructureToWorld } from '../../src/targets/bedrock/world.js';

const binaries = ['blockwright-world', 'blockwright-world-init', 'blockwright-world-export'];
const hasSidecars = binaries.every((name) => existsSync(sidecarBinary(name)));

async function sha256(path: string) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function fixtureRoot(t: test.TestContext, name: string) {
  await mkdir(resolve('cache'), { recursive: true });
  const root = await mkdtemp(join(resolve('cache'), `${name}-`));
  const previous = process.env.BLOCKWRIGHT_BIN_DIR;
  process.env.BLOCKWRIGHT_BIN_DIR = dirname(sidecarBinary('blockwright-world'));
  t.after(async () => {
    if (previous === undefined) delete process.env.BLOCKWRIGHT_BIN_DIR;
    else process.env.BLOCKWRIGHT_BIN_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('model copies: non-aligned install, sparse replace, drift rejection and replay', { skip: !hasSidecars }, async t => {
  const root = await fixtureRoot(t, 'model-copy');
  const { world } = await createBedrockWorld({
    parentDir: root, name: 'Model', folderName: 'source', spawn: [0, -60, 0], seed: 1,
  });
  const edit: LocalEditSpec['edit'] = { min: [-3, 80, 5], max: [1, 82, 7] };
  const first = join(root, 'first'), second = join(root, 'second'), third = join(root, 'third');
  const previous = new Structure(false), model = new Structure(false);
  previous.set(0, 0, 0, minecraftBlock('stone'));
  model.set(3, 0, 0, minecraftBlock('gold_block'));
  await applyModelCopy(world, first, { model: previous, edit });
  const update = await applyModelCopy(first, second, { model, previous, edit });
  assert.equal(update.report.applied, 2);
  const blocks = await readWorldBlocks(second, [edit]);
  assert.equal(blocks.get(-3, 80, 5), null);
  assert.equal(blocks.get(0, 80, 5)?.name, 'minecraft:gold_block');
  await assert.rejects(applyModelCopy(second, third, { previous, model, edit }), /Source differs/);
  assert.equal(existsSync(third), false);
  assert.equal((await applyModelCopy(second, third, { previous: model, model, edit })).report.applied, 0);
});

test(
  'local edit: dry-run diff, fresh-copy apply, readback/protect check and idempotent repeat',
  { skip: !hasSidecars },
  async (t) => {
    const root = await fixtureRoot(t, 'local-edit-flow');
    const created = await createBedrockWorld({
      parentDir: root,
      name: 'Local edit flow',
      folderName: 'source',
      spawn: [0, -60, 0],
      seed: 1,
    });
    const region = { min: [32, -55, 32] as [number, number, number], max: [34, -54, 33] as [number, number, number] };
    const model = new Structure(false);
    model.set(32, -55, 32, minecraftBlock('stone'));
    model.set(33, -55, 32, minecraftBlock('stone'));
    await writeStructureToWorld(model, region, {
      world: created.world,
      position: region.min,
      backup: false,
      skipEmptyChunks: true,
    });
    const spec: LocalEditSpec = {
      version: 1,
      edit: { min: [32, -55, 32], max: [33, -54, 33] },
      protect: [{ min: [33, -55, 32], max: [34, -54, 33] }],
      changes: [
        {
          position: [32, -55, 32],
          expect: { name: 'minecraft:stone', states: {} },
          set: { name: 'minecraft:gold_block', states: {} },
        },
      ],
    };
    const sourceLevelDat = await sha256(join(created.world, 'level.dat'));
    const output1 = join(root, 'edited-1');

    const dry = await planLocalEdit(created.world, spec, { output: output1 });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.counts, { total: 1, toChange: 1, alreadyApplied: 0 });
    assert.equal(dry.changes[0]?.action, 'change');
    assert.equal(dry.changes[0]?.before.name, 'minecraft:stone');
    assert.equal(dry.changes[0]?.set.name, 'minecraft:gold_block');
    assert.equal(existsSync(output1), false, 'dry-run must not create output copy');
    assert.equal((await readWorldBlocks(created.world, [region])).get(32, -55, 32)?.name, 'minecraft:stone');

    const applied = await applyLocalEdit(created.world, output1, spec);
    assert.equal(applied.dryRun, false);
    assert.equal(applied.applied, 1);
    assert.equal(applied.writer?.checkedBlocks, 1);
    assert.equal(applied.verification.changes, 1);
    assert.equal(applied.verification.sourceUnchanged, true);
    assert.ok(applied.verification.neighborsChecked >= 0);
    assert.equal(applied.verification.protectCellsChecked, 1);
    const editedBlocks = await readWorldBlocks(output1, [region]);
    assert.equal(editedBlocks.get(32, -55, 32)?.name, 'minecraft:gold_block');
    assert.equal(editedBlocks.get(33, -55, 32)?.name, 'minecraft:stone');
    assert.equal((await readWorldBlocks(created.world, [region])).get(32, -55, 32)?.name, 'minecraft:stone');
    assert.equal(await sha256(join(created.world, 'level.dat')), sourceLevelDat);
    assert.equal(await sha256(join(output1, 'level.dat')), sourceLevelDat);

    const output2 = join(root, 'edited-2');
    const repeated = await applyLocalEdit(output1, output2, spec);
    assert.deepEqual(repeated.counts, { total: 1, toChange: 0, alreadyApplied: 1 });
    assert.equal(repeated.applied, 0);
    assert.equal(repeated.writer, null);
    assert.equal(repeated.verification.sourceUnchanged, true);
    const repeatedBlocks = await readWorldBlocks(output2, [region]);
    assert.equal(repeatedBlocks.get(32, -55, 32)?.name, 'minecraft:gold_block');
    assert.equal(repeatedBlocks.get(33, -55, 32)?.name, 'minecraft:stone');
    assert.equal(await sha256(join(output2, 'level.dat')), sourceLevelDat);

    const repeatedDry = await planLocalEdit(output1, spec, { output: join(root, 'unused') });
    assert.deepEqual(repeatedDry.counts, { total: 1, toChange: 0, alreadyApplied: 1 });
    assert.equal(repeatedDry.changes[0]?.action, 'already-applied');

    await assert.rejects(() => applyLocalEdit(created.world, output1, spec), /already exists/);
    if (process.platform !== 'win32') {
      const escape = join(root, 'escape-parent');
      await symlink(created.world, escape, 'dir');
      await assert.rejects(
        () => planLocalEdit(created.world, spec, { output: join(escape, 'nested') }),
        /outside the read-only source world/,
      );
      assert.equal(existsSync(join(created.world, 'nested')), false);
    }
    const mismatch: LocalEditSpec = {
      ...spec,
      changes: [
        {
          position: [32, -55, 32],
          expect: { name: 'minecraft:dirt', states: {} },
          set: { name: 'minecraft:gold_block', states: {} },
        },
      ],
    };
    const mismatchOut = join(root, 'mismatch');
    await assert.rejects(() => planLocalEdit(created.world, mismatch, { output: mismatchOut }), /Expected block mismatch/);
    assert.equal(existsSync(mismatchOut), false);
    assert.throws(
      () =>
        parseLocalEditSpec({
          ...spec,
          protect: [{ min: [32, -55, 32], max: [33, -54, 33] }],
        }),
      /inside a protect region/,
    );
  },
);

test('local edit refuses edit-region special data while preserving protected special data', { skip: !hasSidecars }, async (t) => {
  const root = await fixtureRoot(t, 'local-edit-special');
  const created = await createBedrockWorld({
    parentDir: root,
    name: 'Local edit special',
    folderName: 'source',
    spawn: [0, -60, 0],
    seed: 2,
  });
  const chestWorld = new Structure(false);
  chestWorld.set(0, 0, 0, minecraftBlock('chest'));
  const raw = exportMcstructure(chestWorld, { min: [0, 0, 0], max: [1, 1, 1] });
  const tree: any = nbt.parseUncompressed(raw, 'little');
  tree.value.structure.value.palette.value.default.value.block_position_data.value = {
    '0': {
      type: 'compound',
      value: {
        block_entity_data: {
          type: 'compound',
          value: { id: { type: 'string', value: 'Chest' } },
        },
      },
    },
  };
  const structureFile = join(root, 'chest.mcstructure');
  await writeFile(structureFile, nbt.writeUncompressed(tree, 'little'));
  await placeStructureInWorld({ world: created.world, structure: structureFile, position: [32, -55, 32] });

  const fill = new Structure(false);
  fill.set(34, -55, 32, minecraftBlock('dirt'));
  await writeStructureToWorld(fill, { min: [32, -55, 32], max: [35, -54, 33] }, {
    world: created.world,
    position: [32, -55, 32],
    backup: false,
    skipEmptyChunks: true,
  });
  const chestBox = { min: [32, -55, 32] as [number, number, number], max: [33, -54, 33] as [number, number, number] };
  const chestMeta = await inspectWorldRegionMetadata(created.world, chestBox, 0);
  assert.equal(chestMeta.blockEntities.length, 1);
  assert.equal(chestMeta.blockEntities[0]?.id, 'Chest');

  const touchingChest: LocalEditSpec = {
    version: 1,
    edit: chestBox,
    changes: [
      {
        position: [32, -55, 32],
        expect: { name: 'minecraft:chest', states: { 'minecraft:cardinal_direction': 'north', 'minecraft:chest_type': 'single' } },
        set: { name: 'minecraft:gold_block', states: {} },
      },
    ],
  };
  // The exact chest state may omit connector states; inspect the block if needed.
  const currentChest = (await readWorldBlocks(created.world, [chestBox])).get(32, -55, 32);
  assert.equal(currentChest?.name, 'minecraft:chest');
  touchingChest.changes[0]!.expect = { name: currentChest!.name, states: { ...currentChest!.states } };
  await assert.rejects(
    () => planLocalEdit(created.world, touchingChest),
    /special or unsupported data/,
  );

  const safeSpec: LocalEditSpec = {
    version: 1,
    edit: { min: [34, -55, 32], max: [35, -54, 33] },
    protect: [chestBox],
    changes: [
      {
        position: [34, -55, 32],
        expect: { name: 'minecraft:dirt', states: {} },
        set: { name: 'minecraft:gold_block', states: {} },
      },
    ],
  };
  const out = join(root, 'edited');
  const report = await applyLocalEdit(created.world, out, safeSpec);
  assert.equal(report.applied, 1);
  assert.equal(report.specialData.protect[0]?.blockEntities.length, 1);
  const afterChest = await inspectWorldRegionMetadata(out, chestBox, 0);
  assert.equal(afterChest.blockEntities.length, 1);
  assert.equal(afterChest.blockEntities[0]?.id, 'Chest');
  const blocks = await readWorldBlocks(out, [{ min: [32, -55, 32], max: [35, -54, 33] }]);
  assert.equal(blocks.get(34, -55, 32)?.name, 'minecraft:gold_block');
  assert.equal(blocks.get(32, -55, 32)?.name, 'minecraft:chest');
});

test('local edit rejects source symlinks/non-regular files and never cleans pre-existing output', { skip: !hasSidecars }, async (t) => {
  const root = await fixtureRoot(t, 'local-edit-unsafe');
  const created = await createBedrockWorld({
    parentDir: root,
    name: 'Local edit unsafe source',
    folderName: 'source',
    spawn: [0, -60, 0],
    seed: 4,
  });
  const spec: LocalEditSpec = {
    version: 1,
    edit: { min: [32, -55, 32], max: [33, -54, 33] },
    changes: [
      {
        position: [32, -55, 32],
        expect: { name: 'minecraft:stone', states: {} },
        set: { name: 'minecraft:gold_block', states: {} },
      },
    ],
  };
  const output = join(root, 'should-not-exist');
  if (process.platform !== 'win32') {
    const outside = join(root, 'outside');
    await mkdir(outside);
    const link = join(created.world, 'db', 'linked-outside');
    await symlink(outside, link, 'dir');
    await assert.rejects(() => applyLocalEdit(created.world, output, spec), /symbolic link inside/);
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(link), true);
    await rm(link);

    const fifo = join(created.world, 'unexpected.fifo');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      // mkfifo is optional on non-POSIX test machines.
    }
    if (existsSync(fifo)) {
      await assert.rejects(() => applyLocalEdit(created.world, output, spec), /non-regular entry/);
      assert.equal(existsSync(output), false);
      await rm(fifo);
    }
  }

  const existing = join(root, 'existing-output');
  const sentinel = join(existing, 'keep.txt');
  await mkdir(existing);
  await writeFile(sentinel, 'do not remove');
  await assert.rejects(() => applyLocalEdit(created.world, existing, spec), /already exists/);
  assert.equal(await readFile(sentinel, 'utf8'), 'do not remove');
});

test(
  'local edit removes only its own partially copied output on mid-copy failure',
  { skip: !hasSidecars },
  async (t) => {
    if (process.getuid?.() === 0) return;
    const root = await fixtureRoot(t, 'local-edit-copy-failure');
    const created = await createBedrockWorld({
      parentDir: root,
      name: 'Local edit copy failure',
      folderName: 'source',
      spawn: [0, -60, 0],
      seed: 5,
    });
    const model = new Structure(false);
    model.set(32, -55, 32, minecraftBlock('stone'));
    await writeStructureToWorld(model, { min: [32, -55, 32], max: [33, -54, 33] }, {
      world: created.world,
      position: [32, -55, 32],
      backup: false,
      skipEmptyChunks: true,
    });
    const unreadable = join(created.world, 'zz-unreadable');
    await writeFile(unreadable, 'cannot copy');
    await chmod(unreadable, 0o000);
    const output = join(root, 'partial-output');
    const spec: LocalEditSpec = {
      version: 1,
      edit: { min: [32, -55, 32], max: [33, -54, 33] },
      changes: [
        {
          position: [32, -55, 32],
          expect: { name: 'minecraft:stone', states: {} },
          set: { name: 'minecraft:gold_block', states: {} },
        },
      ],
    };
    try {
      await assert.rejects(() => applyLocalEdit(created.world, output, spec), /EACCES|permission/i);
      assert.equal(existsSync(output), false);
    } finally {
      await chmod(unreadable, 0o644);
    }
  },
);

test('edit command dry-run prints JSON and does not create output', { skip: !hasSidecars }, async (t) => {
  const root = await fixtureRoot(t, 'local-edit-cli');
  const created = await createBedrockWorld({
    parentDir: root,
    name: 'Local edit CLI',
    folderName: 'source',
    spawn: [0, -60, 0],
    seed: 3,
  });
  const model = new Structure(false);
  model.set(32, -55, 32, minecraftBlock('stone'));
  await writeStructureToWorld(model, { min: [32, -55, 32], max: [33, -54, 33] }, {
    world: created.world,
    position: [32, -55, 32],
    backup: false,
    skipEmptyChunks: true,
  });
  const specFile = join(root, 'spec.json');
  await writeFile(
    specFile,
    JSON.stringify({
      version: 1,
      edit: { min: [32, -55, 32], max: [33, -54, 33] },
      changes: [
        {
          position: [32, -55, 32],
          expect: { name: 'minecraft:stone', states: {} },
          set: { name: 'minecraft:gold_block', states: {} },
        },
      ],
    }),
  );
  const output = join(root, 'out');
  const log = t.mock.method(console, 'log', () => {});
  assert.equal(
    await editCommand(['region', '--source', created.world, '--output', output, '--spec', specFile, '--json']),
    0,
  );
  const printed = JSON.parse(String(log.mock.calls.at(-1)?.arguments[0]));
  assert.equal(printed.dryRun, true);
  assert.deepEqual(printed.counts, { total: 1, toChange: 1, alreadyApplied: 0 });
  assert.equal(existsSync(output), false);
  assert.equal((await readWorldBlocks(created.world, [{ min: [32, -55, 32], max: [33, -54, 33] }])).get(32, -55, 32)?.name, 'minecraft:stone');
});
