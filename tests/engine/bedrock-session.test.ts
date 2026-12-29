import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cliSourceArgs } from './helpers/cli-runner.js';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { minecraftBlock as b } from '@bewright/blocks/registry';
import { AIR, Structure, type Box } from '@bewright/core';
import { openMcstructure } from '@bewright/structure';
import {
  captureSourceIdentity,
  createBedrockWorld,
  exclusive,
  openBedrock,
  overlay,
  readWorldBlocks,
  sameSourceIdentity,
  saveTemplate,
  writeStructureToWorld,
} from '@bewright/world/bedrock';

async function hashTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(dir: string, prefix: string) {
    const entries = (await readdir(dir)).sort();
    for (const name of entries) {
      const full = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = await stat(full);
      if (info.isDirectory()) await walk(full, rel);
      else if (info.isFile()) {
        const hash = createHash('sha256').update(await readFile(full)).digest('hex');
        result[rel] = hash;
      }
    }
  }
  await walk(root, '');
  return result;
}

async function makeWorld(root: string, name = 'source') {
  const created = await createBedrockWorld({
    parentDir: root,
    folderName: name,
    name,
  });
  const seed = new Structure(false);
  seed.set(0, 64, 0, b('stone'));
  seed.set(1, 64, 0, b('oak_planks'));
  seed.set(2, 64, 0, b('glass'));
  await writeStructureToWorld(
    seed,
    { min: [0, 64, 0], max: [16, 80, 16] },
    { world: created.world, position: [0, 64, 0], backup: false, verify: true },
  );
  return created.world;
}

test('openBedrock read, edit, plan, and writeCopy leave source untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-session-'));
  try {
    const source = await makeWorld(root);
    const beforeHash = await hashTree(source);

    const world = await openBedrock(source);
    const box: Box = { min: [0, 64, 0], max: [4, 66, 4] };
    const area = await world.read({ dimension: 0, box });

    assert.equal(area.dimension, 0);
    assert.deepEqual(area.size, [4, 2, 4]);
    assert.equal(area.chunkCoverage.total, 1);
    assert.equal(area.chunkCoverage.present, 1);
    assert.equal(area.chunkCoverage.missing.length, 0);
    assert.equal(area.get([0, 0, 0]).name, 'minecraft:stone');
    assert.equal(area.get([1, 0, 0]).name, 'minecraft:oak_planks');
    assert.equal(area.get([3, 0, 0]).name, AIR.name);

    // Edit must not mutate the read-only snapshot.
    const patch = area.edit();
    patch.set([1, 0, 0], b('gold_block'));
    patch.clear([2, 0, 0]);
    patch.set([3, 0, 0], b('iron_block'));
    patch.remove([3, 0, 0]);
    assert.equal(patch.size, 2);
    assert.equal(area.get([1, 0, 0]).name, 'minecraft:oak_planks');

    const plan = await world.plan(patch);
    assert.equal(plan.ready, true);
    assert.equal(plan.kind, 'patch');
    assert.equal(plan.stats.checkedCells, 2);
    assert.equal(plan.stats.writeCells, 2);
    assert.equal(plan.stats.airClears, 1);
    assert.equal(plan.blockers.length, 0);

    const out = join(root, 'copy-1');
    const result = await plan.writeCopy(out);
    assert.equal(result.verified, true);
    assert.equal(result.placedBlocks, 2);

    const afterHash = await hashTree(source);
    assert.deepEqual(afterHash, beforeHash);

    const readBack = await readWorldBlocks(out, [box], 0);
    assert.equal(readBack.get(0, 64, 0)?.name, 'minecraft:stone');
    assert.equal(readBack.get(1, 64, 0)?.name, 'minecraft:gold_block');
    assert.equal(readBack.get(2, 64, 0), null);
    assert.equal(readBack.get(3, 64, 0), null);

    // Zero-diff plan against copy-1 is ready and still delivers a copy.
    const copyWorld = await openBedrock(out);
    const copyArea = await copyWorld.read({ dimension: 0, box });
    const zeroPlan = await copyWorld.plan(copyArea.edit());
    assert.equal(zeroPlan.ready, true);
    assert.equal(zeroPlan.stats.writeCells, 0);
    const zeroOut = join(root, 'copy-zero');
    await zeroPlan.writeCopy(zeroOut);
    assert.equal((await readWorldBlocks(zeroOut, [box], 0)).get(1, 64, 0)?.name, 'minecraft:gold_block');

    // writeCopy refuses existing output and output inside source.
    await assert.rejects(() => zeroPlan.writeCopy(zeroOut), /already exists/i);
    await assert.rejects(() => zeroPlan.writeCopy(join(out, 'nested')), /outside the source/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('plan detects stale source worlds and refuses blocked writeCopy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-session-stale-'));
  try {
    const source = await makeWorld(root);
    const world = await openBedrock(source);
    const area = await world.read({ dimension: 0, box: { min: [0, 64, 0], max: [4, 65, 4] } });
    const patch = area.edit();
    patch.set([0, 0, 0], b('diamond_block'));
    const plan = await world.plan(patch);
    assert.equal(plan.ready, true);

    // Mutate source after planning.
    const mut = new Structure(false);
    mut.set(0, 64, 0, b('emerald_block'));
    await writeStructureToWorld(
      mut,
      { min: [0, 64, 0], max: [16, 80, 16] },
      { world: source, position: [0, 64, 0], backup: false, verify: true },
    );

    await assert.rejects(() => plan.writeCopy(join(root, 'should-fail')), /stale plan|changed/i);

    // Re-planning with old patch reports expected-mismatch blocker.
    const stalePlan = await world.plan(patch);
    assert.equal(stalePlan.ready, false);
    assert.ok(stalePlan.blockers.some((bl) => bl.code === 'stale-source' || bl.code === 'expected-mismatch'));
    await assert.rejects(() => stalePlan.writeCopy(join(root, 'blocked')), /blocker/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('extract distinguishes air: include vs skip and round-trips through saveTemplate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-session-extract-'));
  try {
    const source = await makeWorld(root);
    const world = await openBedrock(source);
    const area = await world.read({ dimension: 0, box: { min: [0, 64, 0], max: [4, 66, 2] } });

    const ornament = area.extract({ air: 'skip' });
    assert.equal(ornament.air, 'skip');
    assert.equal(ornament.structure.get(0, 0, 0)?.name, 'minecraft:stone');
    assert.equal(ornament.structure.get(3, 0, 0), null); // VOID

    const reset = area.extract({ air: 'include' });
    assert.equal(reset.air, 'include');
    assert.equal(reset.structure.get(0, 0, 0)?.name, 'minecraft:stone');
    assert.equal(reset.structure.get(3, 0, 0)?.name, AIR.name); // explicit air

    const file = join(root, 'templates', 'reset.mcstructure');
    await saveTemplate(reset, file);
    const loaded = openMcstructure(await readFile(file)).toModel();
    assert.deepEqual(loaded.size, [4, 2, 2]);
    assert.equal(loaded.structure.get(0, 0, 0)?.name, 'minecraft:stone');
    assert.equal(loaded.structure.get(3, 0, 0)?.name, AIR.name);

    // Overlay placement detects overwrite conflict by default.
    const conflictPlaced = ornament.place({ at: [0, 64, 0] });
    const samePlan = await world.plan(overlay(conflictPlaced));
    assert.equal(samePlan.ready, true); // identical cells are unchanged, not conflicts
    assert.equal(samePlan.stats.writeCells, 0);

    const movedPlaced = ornament.place({ at: [1, 64, 0] });
    const conflictPlan = await world.plan(overlay(movedPlaced));
    assert.equal(conflictPlan.ready, false);
    assert.ok(conflictPlan.blockers.some((bl) => bl.code === 'overwrite-conflict'));

    // With allowOverwrite: 'any', overlay writes cleanly to a new copy.
    const allowedPlan = await world.plan(overlay(movedPlaced, { allowOverwrite: 'any' }));
    assert.equal(allowedPlan.ready, true);
    const out = join(root, 'overlay-out');
    await allowedPlan.writeCopy(out);
    const readBack = await readWorldBlocks(out, [{ min: [0, 64, 0], max: [8, 66, 2] }], 0);
    assert.equal(readBack.get(1, 64, 0)?.name, 'minecraft:stone');
    assert.equal(readBack.get(2, 64, 0)?.name, 'minecraft:oak_planks');
    assert.equal(readBack.get(3, 64, 0)?.name, 'minecraft:glass');

    // Missing chunk coverage is tracked explicitly.
    const wideArea = await world.read({ dimension: 0, box: { min: [0, 64, 0], max: [20, 65, 2] } });
    assert.equal(wideArea.chunkCoverage.total, 2);
    assert.equal(wideArea.chunkCoverage.present, 1);
    assert.equal(wideArea.chunkCoverage.missing.length, 1);
    assert.throws(
      () => wideArea.extract({ air: 'include', missingChunks: 'error' }),
      /missing chunk/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('exclusive enforces whole-box previous state and empty clearance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-session-excl-'));
  try {
    const source = await makeWorld(root);
    const world = await openBedrock(source);

    const prev = new Structure(false);
    prev.set(0, 0, 0, b('stone'));
    prev.set(1, 0, 0, b('oak_planks'));

    const next = new Structure(false);
    next.set(0, 0, 0, b('stone'));
    next.set(2, 0, 0, b('gold_block')); // (1,0,0) removed -> cleared to AIR

    const edit: Box = { min: [0, 64, 0], max: [4, 65, 2] };
    const protect: Box = { min: [0, 65, 0], max: [4, 66, 2] };

    // Glass at (2,64,0) violates previous state -> blocked!
    const blocked = await world.plan(exclusive({ model: next, previous: prev, edit, protect }));
    assert.equal(blocked.ready, false);
    assert.ok(blocked.blockers.some((bl) => bl.code === 'expected-mismatch'));

    // Matching previous state succeeds and clears removed blocks.
    prev.set(2, 0, 0, b('glass'));
    const okPlan = await world.plan(exclusive({ model: next, previous: prev, edit, protect }));
    assert.equal(okPlan.ready, true);
    assert.equal(okPlan.stats.writeCells, 2); // (1,64,0)->air, (2,64,0)->gold_block
    assert.equal(okPlan.stats.airClears, 1);

    const out = join(root, 'excl-out');
    await okPlan.writeCopy(out);
    const readBack = await readWorldBlocks(out, [edit], 0);
    assert.equal(readBack.get(0, 64, 0)?.name, 'minecraft:stone');
    assert.equal(readBack.get(1, 64, 0), null);
    assert.equal(readBack.get(2, 64, 0)?.name, 'minecraft:gold_block');

    // Occupied clearance box blocks install/update.
    const dirty = new Structure(false);
    dirty.set(0, 65, 0, b('dirt'));
    await writeStructureToWorld(
      dirty,
      { min: [0, 64, 0], max: [16, 80, 16] },
      { world: out, position: [0, 64, 0], backup: false, verify: true },
    );
    const outWorld = await openBedrock(out);
    const clearanceBlocked = await outWorld.plan(
      exclusive({ model: next, previous: next, edit, protect }),
    );
    assert.equal(clearanceBlocked.ready, false);
    assert.ok(clearanceBlocked.blockers.some((bl) => bl.code === 'clearance-occupied'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unified world CLI commands create, inspect, extract, place, and edit', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-world-cli-'));
  const cli = join(process.cwd(), 'src', 'cli', 'index.ts');
  const execFileAsync = promisify(execFile);
  const run = async (args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, cliSourceArgs(cli, args));
      return { code: 0, stdout, stderr };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  };

  try {
    const createdDir = join(root, 'new-world');
    const c = await run(['world', 'create', '--output', createdDir, '--name', 'CLI Test', '--json']);
    assert.equal(c.code, 0, c.stderr);
    const created = JSON.parse(c.stdout);
    assert.equal(created.name, 'CLI Test');

    // Seed a block into the created world.
    const seed = new Structure(false);
    seed.set(0, 64, 0, b('stone'));
    await writeStructureToWorld(
      seed,
      { min: [0, 64, 0], max: [16, 80, 16] },
      { world: createdDir, position: [0, 64, 0], backup: false, verify: true },
    );

    const ins = await run([
      'world',
      'inspect',
      '--source',
      createdDir,
      '--min',
      '0,64,0',
      '--max',
      '4,66,4',
      '--json',
    ]);
    assert.equal(ins.code, 0, ins.stderr);
    const inspected = JSON.parse(ins.stdout);
    assert.equal(inspected.chunkCoverage.present, 1);

    const tpl = join(root, 'part.mcstructure');
    const ext = await run([
      'world',
      'extract',
      '--source',
      createdDir,
      '--min',
      '0,64,0',
      '--max',
      '2,65,2',
      '--air',
      'skip',
      '--output',
      tpl,
      '--json',
    ]);
    assert.equal(ext.code, 0, ext.stderr);
    assert.equal(JSON.parse(ext.stdout).air, 'skip');

    // Place dry-run at free location -> ready=true
    const dryPlace = await run([
      'world',
      'place',
      '--source',
      createdDir,
      '--template',
      tpl,
      '--at',
      '4,64,0',
      '--json',
    ]);
    assert.equal(dryPlace.code, 0, dryPlace.stderr);
    assert.equal(JSON.parse(dryPlace.stdout).ready, true);

    const placedDir = join(root, 'placed-world');
    const applyPlace = await run([
      'world',
      'place',
      '--source',
      createdDir,
      '--template',
      tpl,
      '--at',
      '4,64,0',
      '--apply',
      '--output',
      placedDir,
      '--json',
    ]);
    assert.equal(applyPlace.code, 0, applyPlace.stderr);
    assert.equal((await readWorldBlocks(placedDir, [{ min: [4, 64, 0], max: [6, 65, 2] }], 0)).get(4, 64, 0)?.name, 'minecraft:stone');

    // Edit dry-run + apply
    const specFile = join(root, 'spec.json');
    await writeFile(
      specFile,
      JSON.stringify({
        edit: { min: [0, 64, 0], max: [4, 66, 4] },
        changes: [
          {
            position: [0, 64, 0],
            expect: { name: 'minecraft:stone', states: {} },
            set: { name: 'minecraft:gold_block', states: {} },
          },
        ],
      }),
    );
    const editDry = await run(['world', 'edit', '--source', createdDir, '--spec', specFile, '--json']);
    assert.equal(editDry.code, 0, editDry.stderr);
    assert.equal(JSON.parse(editDry.stdout).counts.toChange, 1);

    const editedDir = join(root, 'edited-world');
    const editApply = await run([
      'world',
      'edit',
      '--source',
      createdDir,
      '--spec',
      specFile,
      '--apply',
      '--output',
      editedDir,
      '--json',
    ]);
    assert.equal(editApply.code, 0, editApply.stderr);
    assert.equal((await readWorldBlocks(editedDir, [{ min: [0, 64, 0], max: [2, 65, 2] }], 0)).get(0, 64, 0)?.name, 'minecraft:gold_block');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('source identity detects same-size in-place db edits even with restored timestamps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bewright-session-tamper-'));
  try {
    const worldPath = await makeWorld(root);
    const dbDir = join(worldPath, 'db');
    const sideFile = join(dbDir, '000099.ldb');
    await writeFile(sideFile, Buffer.from('0123456789abcdef'));

    const beforeStat = await stat(sideFile);
    const beforeBytes = await readFile(sideFile);

    const world = await openBedrock(worldPath);
    const area = await world.read({ dimension: 0, box: { min: [0, 64, 0], max: [4, 66, 4] } });
    const beforeIdentity = await captureSourceIdentity(worldPath);
    const beforeFile = beforeIdentity.dbFiles.find((f) => f.name === '000099.ldb');
    assert.equal(beforeFile?.digestMode, 'full');
    assert.ok(beforeFile?.sha256);

    const patch = area.edit();
    patch.set([0, 0, 0], b('gold_block'));
    const plan = await world.plan(patch);
    assert.equal(plan.ready, true);

    // Flip a single byte in-place (same file size) and restore atime/mtime.
    const tampered = Buffer.from(beforeBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    await writeFile(sideFile, tampered);
    await utimes(sideFile, beforeStat.atime, beforeStat.mtime);

    const afterIdentity = await captureSourceIdentity(worldPath);
    assert.equal(sameSourceIdentity(beforeIdentity, afterIdentity), false);

    const outDir = join(root, 'tampered-copy');
    await assert.rejects(() => plan.writeCopy(outDir), /stale plan|changed since planning/i);

    const entries = await readdir(root);
    assert.equal(
      entries.some((name) => name.startsWith('.bewright-copy-')),
      false,
      'rejected writeCopy must not leave staging directories behind',
    );
    assert.equal(entries.includes('tampered-copy'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
