import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineBuilding } from '../../src/content/definition.js';
import type { LoadedBuilding } from '../../src/content/load.js';
import { runBuild } from '../../src/content/pipeline.js';
import { block, Structure } from '../../src/core/structure.js';
import { buildCommand } from '../../src/cli/commands/build.js';
import { exportCommand } from '../../src/cli/commands/export.js';
import { previewCommand } from '../../src/cli/commands/preview.js';

/** Artifact overrides must stay inside the project, so use a scratch directory under cache/. */
const scratch = (suffix: string) => join('cache', `test-build-export-${suffix}`);
const definition = defineBuilding({
  id: 'export-fixture',
  name: 'Export fixture',
  bounds: { min: [0, 0, 0], max: [2, 2, 2] },
  build() {
    const world = new Structure();
    world.set(0, 0, 0, block('stone'));
    return world;
  },
});
const loaded: LoadedBuilding = {
  definition,
  discovered: {
    id: definition.id,
    name: definition.name,
    root: import.meta.dirname,
    entry: import.meta.filename,
    manifestPath: '',
    editions: ['bedrock'],
    status: 'stable',
    source: 'test',
  },
};

test('build writes no Bedrock structure files unless export is requested', async () => {
  const dir = scratch('plain');
  try {
    const result = await runBuild(loaded, { artifactDir: dir, check: false });
    assert.equal(result.exported, false);
    assert.equal(result.report.exported, false);
    assert.equal(result.structureFile, null);
    const files = await readdir(result.artifactDir);
    assert.equal(files.some((file) => file.endsWith('.mcstructure')), false);
    assert.equal(files.includes('assembly.json'), false);
    assert.ok(files.includes('report.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('export: true writes the single-file structure back', async () => {
  const dir = scratch('exported');
  try {
    const result = await runBuild(loaded, { artifactDir: dir, export: true, check: false });
    assert.equal(result.exported, true);
    assert.equal(result.report.exported, true);
    assert.ok(result.structureFile);
    const files = await readdir(result.artifactDir);
    assert.ok(files.includes('export-fixture.mcstructure'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('oversized tiled export warns that structure-block tile import is error-prone', async () => {
  const dir = scratch('oversized');
  // 200 x 60 x 200 = 2,400,000 cells, above the 2,000,000 single-file budget.
  const large = defineBuilding({
    id: 'oversized-export-fixture',
    name: 'Oversized export fixture',
    bounds: { min: [0, 0, 0], max: [200, 60, 200] },
    tiles: { export: { shard: 64, region: { min: [0, 0, 0], max: [200, 60, 200] } } },
    build() {
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      return world;
    },
  });
  const source: LoadedBuilding = { ...loaded, definition: large };
  try {
    const result = await runBuild(source, { artifactDir: dir, export: true, check: false });
    assert.equal(result.structureFile, null);
    assert.equal(result.report.exported, true);
    assert.ok(result.exportNotice);
    assert.match(result.exportNotice!, /bewright import oversized-export-fixture/);
    assert.match(result.exportNotice!, /error-prone/);
    assert.equal(result.report.exportNotice, result.exportNotice);
    const files = await readdir(result.artifactDir);
    assert.ok(files.includes('assembly.json'));
    assert.ok(files.some((file) => file.startsWith('tile-')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('plain CLI build skips preview meshes and cache; --mesh reports valid chunks only', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await mkdtemp(join('cache', 'cli-build-default-'));
  const id = 'cli-build-default-fixture';
  const building = './' + root;
  t.mock.method(console, 'log', () => {});
  try {
    await writeFile(
      join(root, 'blockwright.building.json'),
      JSON.stringify({ schemaVersion: 1, id, name: 'Build default fixture', entry: './building.mjs' }),
    );
    const defaultCache = join(root, 'mesh-default');
    await writeFile(
      join(root, 'building.mjs'),
      `
import { block, defineBuilding, Structure } from 'bewright';
export default defineBuilding({
  id: '${id}', name: 'Build default fixture',
  bounds: { min: [0, 0, 0], max: [2, 2, 2] },
  views: [{ name: 'main', view: 'iso' }],
  build() { const world = new Structure(); world.set(0, 0, 0, block('stone')); return world; },
  check() {},
});
`,
    );

    const plainOut = join(root, 'plain-report');
    assert.equal(await buildCommand([building, '--report', '--out', plainOut]), 0);
    await assert.rejects(() => readdir(defaultCache), { code: 'ENOENT' });
    const plainReport = JSON.parse(await readFile(join(plainOut, 'report.json'), 'utf8'));
    assert.deepEqual(plainReport.views, []);
    assert.equal(plainReport.meshMs, 0);
    assert.equal(plainReport.lightMs, 0);
    assert.equal(plainReport.lightSource, 'unused');
    assert.equal(plainReport.check.status, 'passed');
    assert.deepEqual(JSON.parse(await readFile(join(plainOut, 'scenes.json'), 'utf8')), {});
    assert.equal(JSON.parse(await readFile(join(plainOut, 'manifest.json'), 'utf8')).validation.check, 'passed');

    const noReport = join(root, 'mesh-only');
    assert.equal(await buildCommand([building, '--mesh', '--out', noReport]), 0);
    await assert.rejects(() => readdir(noReport), { code: 'ENOENT' });
    await assert.rejects(() => buildCommand([building, '--cache', defaultCache]), /cache/);
    const meshOut = join(root, 'mesh-report');
    assert.equal(await buildCommand([building, '--mesh', '--report', '--out', meshOut]), 0);
    const meshReport = JSON.parse(await readFile(join(meshOut, 'report.json'), 'utf8'));
    assert.equal(meshReport.views.length, 1);
    assert.ok(meshReport.views[0].chunks > 0);
    assert.ok(meshReport.views[0].quads > 0);
    const meshScenes = JSON.parse(await readFile(join(meshOut, 'scenes.json'), 'utf8'));
    assert.deepEqual(Object.keys(meshScenes), ['main']);
    assert.ok(meshScenes.main.chunkFiles.length > 0);
    for (const prefix of meshScenes.main.chunkFiles) {
      assert.ok((await stat(`${prefix}.bin`)).isFile(), `${prefix}.bin must exist`);
    }

    const manifest = JSON.parse(await readFile(join(meshOut, 'manifest.json'), 'utf8'));
    for (const prefix of meshScenes.main.chunkFiles) {
      assert.ok(prefix.startsWith(meshOut + '/meshes/'));
      assert.ok(manifest.files.some((file: { path: string }) => file.path === prefix + '.bin'));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI delivers a structure beside the building without default metadata', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await mkdtemp(join('cache', 'minimal-delivery-'));
  const id = 'minimal-delivery-fixture';
  const building = './' + root;
  const log = t.mock.method(console, 'log', () => {});
  try {
    await writeFile(join(root, 'blockwright.building.json'), JSON.stringify({
      schemaVersion: 1, id, name: 'Delivery fixture', entry: './building.mjs',
    }));
    await writeFile(join(root, 'building.mjs'), `
import { block, defineBuilding, Structure } from 'bewright';
export default defineBuilding({
  id: '${id}', name: 'Delivery fixture',
  bounds: { min: [0, 0, 0], max: [2, 2, 2] },
  build() { const world = new Structure(); world.set(0, 0, 0, block('stone')); return world; },
});
`);
    const out = join(root, 'output');
    assert.equal(await buildCommand([building]), 0);
    await previewCommand([building, '--no-render']);
    await assert.rejects(() => readdir(out), { code: 'ENOENT' });
    await exportCommand([building, '--edition', 'bedrock']);
    assert.deepEqual(await readdir(join(out, 'bedrock')), [`${id}.mcstructure`]);
    assert.equal(log.mock.calls.length, 3);
    assert.equal(await buildCommand([building, '--report']), 0);
    assert.deepEqual((await readdir(join(out, 'diagnostics'))).sort(), ['manifest.json', 'report.json', 'scenes.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
