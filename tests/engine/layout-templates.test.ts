import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import nbt from 'prismarine-nbt';
import { AIR, Structure, block, type Box } from '@bewright/core';
import { exportMcstructure } from '@bewright/structure';
import { composeWorldLayout, readWorldLayout } from '../../src/content/world-layout.js';
import { WORLD_ROOT, within } from '../../src/project/paths.js';

const cliPath = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));

function specialTemplate(plain: Buffer): Buffer {
  const tree = nbt.parseUncompressed(plain, 'little');
  const structure = tree.value.structure;
  assert.ok(structure?.type === 'compound');
  structure.value.entities = {
    type: 'list',
    value: { type: 'compound', value: [{ identifier: nbt.string('minecraft:pig') }] },
  };
  return nbt.writeUncompressed(tree, 'little');
}

async function fixture(t: TestContext) {
  await mkdir(WORLD_ROOT, { recursive: true });
  const root = await mkdtemp(join(WORLD_ROOT, 'layout-templates-'));
  t.after(async () => {
    assert.ok(root !== WORLD_ROOT && within(WORLD_ROOT, root));
    await rm(root, { recursive: true, force: true });
  });

  const sample = join(root, 'sample');
  await mkdir(sample, { recursive: true });
  await writeFile(
    join(sample, 'blockwright.building.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'sample',
      name: 'Sample',
      entry: './building.mjs',
      editions: ['bedrock', 'java'],
    }),
  );
  await writeFile(
    join(sample, 'building.mjs'),
    `
      import { Structure, defineBuilding, minecraftBlock as block } from 'bewright';
      export default defineBuilding({
        id: 'sample',
        name: 'Sample',
        editions: ['bedrock', 'java'],
        bounds: { min: [0, 0, 0], max: [2, 1, 3] },
        params: { material: { type: 'string', default: 'stone' } },
        build({ material }) {
          const model = new Structure();
          model.fill({ min: [0, 0, 0], max: [2, 1, 3] }, block(material));
          return model;
        },
      });
    `,
  );

  const maps = join(root, 'maps');
  const templates = join(maps, 'templates');
  await mkdir(templates, { recursive: true });

  const normal = new Structure();
  normal.set(0, 0, 0, block('stone'));
  normal.set(1, 0, 0, block('oak_stairs', { weirdo_direction: 0, upside_down_bit: false }));
  normal.set(0, 0, 1, AIR);
  normal.set(1, 0, 2, block('gold_block'));
  const normalBytes = exportMcstructure(normal, { min: [0, 0, 0], max: [2, 1, 3] });
  await writeFile(join(templates, 'gate.mcstructure'), normalBytes);
  await writeFile(join(templates, 'special.mcstructure'), specialTemplate(normalBytes));

  const writeLayout = async (name: string, placements: unknown[], extra: Record<string, unknown> = {}) => {
    const path = join(maps, `${name}.json`);
    await writeFile(
      path,
      JSON.stringify({
        name: 'Template Tour',
        spawn: [12, 22, 30],
        seed: 3,
        placements,
        ...extra,
      }),
    );
    return path;
  };

  const run = (args: string[], status = 0) => {
    const result = spawnSync(
      process.execPath,
      ['--conditions=bewright-src', '--import', import.meta.resolve('tsx'), cliPath, ...args],
      { cwd: root, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(result.status, status, result.error?.message ?? result.stderr ?? result.stdout);
    return result;
  };

  return { root, writeLayout, run };
}

test('layout rejects template placements that set both fields, omit both, or use params', async (t) => {
  const { writeLayout } = await fixture(t);

  const bothFile = await writeLayout('both', [
    {
      id: 'both',
      building: '../sample',
      template: 'templates/gate.mcstructure',
      origin: [0, 0, 0],
    },
  ]);
  await assert.rejects(readWorldLayout(bothFile), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /building/i);
    assert.match(error.message, /template/i);
    assert.match(error.message, /both|exclusive|exactly one|one of|only one|either/i);
    return true;
  });

  const neitherFile = await writeLayout('neither', [{ id: 'neither', origin: [0, 0, 0] }]);
  await assert.rejects(readWorldLayout(neitherFile), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /building/i);
    assert.match(error.message, /template/i);
    assert.match(error.message, /both|exclusive|exactly one|one of|only one|either/i);
    return true;
  });

  const paramsFile = await writeLayout('params', [
    {
      id: 'params',
      template: 'templates/gate.mcstructure',
      origin: [0, 0, 0],
      params: { material: 'stone' },
    },
  ]);
  await assert.rejects(readWorldLayout(paramsFile), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /params/i);
    return true;
  });
});

test('mixed template and building placements rotate correctly and reports keep template paths', async (t) => {
  const { root, writeLayout, run } = await fixture(t);
  const file = await writeLayout('mixed', [
    {
      id: 'gate',
      template: 'templates/gate.mcstructure',
      origin: [10, 20, 30],
      rotation: 90,
      priority: 3,
    },
    { id: 'sample', building: '../sample', origin: [100, 64, 100] },
  ]);

  const layout = await readWorldLayout(file);
  const model = await composeWorldLayout(layout, {
    edition: 'bedrock',
    content: {},
    only: [],
    skipAir: false,
  });

  assert.equal(model.world.get(12, 20, 30)?.name, 'minecraft:stone');
  const stairs = model.world.get(12, 20, 31);
  assert.equal(stairs?.name, 'minecraft:oak_stairs');
  assert.equal(stairs?.states.weirdo_direction, 2);
  assert.deepEqual(model.world.get(11, 20, 30), AIR);
  assert.equal(model.world.get(10, 20, 31)?.name, 'minecraft:gold_block');
  assert.equal(model.world.get(11, 20, 31), null, 'VOID cell must remain unset after rotation');
  assert.equal(model.world.get(10, 20, 30), null, 'second VOID cell must remain unset after rotation');
  assert.equal(model.world.get(100, 64, 100)?.name, 'minecraft:stone');
  assert.equal(model.world.get(101, 64, 102)?.name, 'minecraft:stone');
  assert.deepEqual(model.bounds, { min: [10, 20, 30], max: [102, 65, 103] });
  assert.equal(model.cells, 10);
  assert.equal(model.explicitAir, 1);

  type ReportPlacement = {
    id: string;
    template?: unknown;
    building?: unknown;
    bounds?: Box;
    cells?: number;
    overlaps?: number;
  };
  const modelPlacements = model.placements as unknown as ReportPlacement[];
  const gate = modelPlacements.find(({ id }) => id === 'gate');
  assert.ok(gate, 'template placement must be reported');
  assert.equal(typeof gate.template, 'string');
  const gateTemplate = String(gate.template).replaceAll('\\', '/');
  assert.equal(gateTemplate, 'templates/gate.mcstructure', 'core report must retain the template path');
  assert.deepEqual(gate.bounds, { min: [10, 20, 30], max: [13, 21, 32] });
  assert.equal(gate.cells, 4);
  assert.equal(gate.overlaps, 0);

  const sample = modelPlacements.find(({ id }) => id === 'sample');
  assert.ok(sample, 'building placement must be reported');
  assert.equal(sample.building, 'sample');
  assert.equal(sample.cells, 6);

  const worldsDir = join(root, 'worlds');
  const output = run(['import', '--layout', file, '--worlds-dir', worldsDir, '--folder', 'dry', '--dry-run', '--json']);
  const report = JSON.parse(output.stdout) as {
    dryRun: boolean;
    cells: number;
    explicitAir: number;
    placements: ReportPlacement[];
  };
  assert.equal(report.dryRun, true);
  assert.equal(report.cells, 10);
  assert.equal(report.explicitAir, 1);

  const reportedGate = report.placements.find(({ id }) => id === 'gate');
  assert.ok(reportedGate, 'CLI report must retain the template placement');
  assert.equal(typeof reportedGate.template, 'string');
  const reportedTemplate = String(reportedGate.template).replaceAll('\\', '/');
  assert.equal(reportedTemplate, 'templates/gate.mcstructure', 'CLI report must retain the template path');
  assert.deepEqual(reportedGate.bounds, { min: [10, 20, 30], max: [13, 21, 32] });
  assert.equal(reportedGate.cells, 4);

  const reportedSample = report.placements.find(({ id }) => id === 'sample');
  assert.ok(reportedSample, 'CLI report must retain the building placement');
  assert.equal(reportedSample.building, 'sample');
  assert.equal(reportedSample.cells, 6);
  assert.equal(existsSync(worldsDir), false, 'dry run must not create a world');
});

test('template authored explicit air, VOID, and skipAir preserve the intended lower-layer behavior', async (t) => {
  const { writeLayout } = await fixture(t);
  const file = await writeLayout('air', [
    { id: 'base', building: '../sample', origin: [10, 20, 30], priority: 0 },
    { id: 'overlay', template: 'templates/gate.mcstructure', origin: [10, 20, 30], priority: 5 },
  ]);
  const layout = await readWorldLayout(file);

  const composed = await composeWorldLayout(layout, {
    edition: 'bedrock',
    content: {},
    only: [],
    skipAir: false,
  });
  const airCell: [number, number, number] = [10, 20, 31];
  const voidCells: [number, number, number][] = [
    [11, 20, 31],
    [10, 20, 32],
  ];

  assert.deepEqual(composed.world.get(...airCell), AIR, 'explicit air must clear the lower layer');
  for (const cell of voidCells)
    assert.equal(composed.world.get(...cell)?.name, 'minecraft:stone', 'VOID must leave the lower layer visible');
  assert.equal(composed.world.get(11, 20, 30)?.name, 'minecraft:oak_stairs');
  assert.equal(composed.world.get(11, 20, 32)?.name, 'minecraft:gold_block');
  assert.equal(composed.cells, 6);
  assert.equal(composed.explicitAir, 1);
  const overlay = composed.placements.find(({ id }) => id === 'overlay');
  assert.ok(overlay);
  assert.equal(overlay.cells, 4);
  assert.equal(overlay.overlaps, 4);

  const preserved = await composeWorldLayout(layout, {
    edition: 'bedrock',
    content: {},
    only: [],
    skipAir: true,
  });
  assert.equal(preserved.world.get(...airCell)?.name, 'minecraft:stone', 'skipAir must preserve the lower layer');
  for (const cell of voidCells)
    assert.equal(preserved.world.get(...cell)?.name, 'minecraft:stone', 'VOID still leaves the lower layer visible');
  assert.equal(preserved.explicitAir, 0);
  assert.equal(preserved.cells, 6);
  const preservedOverlay = preserved.placements.find(({ id }) => id === 'overlay');
  assert.ok(preservedOverlay);
  assert.equal(preservedOverlay.cells, 3);
});

test('only and except filtering do not load unselected missing templates', async (t) => {
  const { writeLayout } = await fixture(t);
  const file = await writeLayout('filter', [
    { id: 'kept', template: 'templates/gate.mcstructure', origin: [10, 20, 30] },
    { id: 'missing-a', template: 'templates/missing-a.mcstructure', origin: [20, 20, 30] },
    { id: 'missing-b', template: 'templates/missing-b.mcstructure', origin: [30, 20, 30] },
  ]);
  const layout = await readWorldLayout(file);
  const options = { edition: 'bedrock' as const, content: {}, skipAir: false };

  const selected = await composeWorldLayout(layout, { ...options, only: ['kept'] });
  assert.deepEqual(
    selected.placements.map(({ id }) => id),
    ['kept'],
  );
  assert.equal(selected.world.get(10, 20, 30)?.name, 'minecraft:stone');

  const excluded = await composeWorldLayout(layout, {
    ...options,
    only: [],
    except: ['missing-a', 'missing-b'],
  });
  assert.deepEqual(
    excluded.placements.map(({ id }) => id),
    ['kept'],
  );
  assert.equal(excluded.world.get(10, 20, 30)?.name, 'minecraft:stone');

  await assert.rejects(
    composeWorldLayout(layout, { ...options, only: ['missing-a'] }),
    /ENOENT|no such file|does not exist|not found|missing-a/i,
  );
});

test('selected special template fails clearly instead of dropping special data', async (t) => {
  const { writeLayout } = await fixture(t);
  const file = await writeLayout('special', [
    { id: 'normal', template: 'templates/gate.mcstructure', origin: [10, 20, 30] },
    { id: 'special', template: 'templates/special.mcstructure', origin: [20, 20, 30] },
  ]);
  const layout = await readWorldLayout(file);
  const options = { edition: 'bedrock' as const, content: {}, skipAir: false };

  const unselected = await composeWorldLayout(layout, { ...options, only: ['normal'] });
  assert.deepEqual(
    unselected.placements.map(({ id }) => id),
    ['normal'],
  );

  await assert.rejects(composeWorldLayout(layout, { ...options, only: ['special'] }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /entit/i);
    return true;
  });
});
