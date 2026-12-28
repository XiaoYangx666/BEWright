import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkCommand } from '../../src/cli/commands/check.js';
import { buildCommand } from '../../src/cli/commands/build.js';
import { exportCommand } from '../../src/cli/commands/export.js';
import { EXIT } from '../../src/cli/errors.js';

/** Fixtures and outputs live inside the project so CLI output guards accept them. */
const scratch = (prefix: string) => mkdtemp(join('cache', prefix));

async function writeFixture(root: string, id: string, failingCheck: boolean) {
  const cacheDir = join(root, 'mesh-cache');
  await writeFile(
    join(root, 'blockwright.building.json'),
    JSON.stringify({ schemaVersion: 1, id, name: 'Phase 1 pipeline fixture', entry: './building.mjs' }),
  );
  await writeFile(
    join(root, 'building.mjs'),
    `
import { block, defineBuilding, Structure } from 'bewright';
export default defineBuilding({
  id: ${JSON.stringify(id)},
  name: 'Phase 1 pipeline fixture',
  bounds: { min: [0, 0, 0], max: [2, 1, 2] },
  cache: ${JSON.stringify(cacheDir)},
  build() {
    const world = new Structure();
    world.set(0, 0, 0, block('stone'));
    return world;
  },
  check() {
    ${failingCheck ? "throw new Error('intentional check failure');" : ''}
  },
});
`,
  );
  return { building: './' + root, cacheDir };
}

test('a failing check fails CLI check, build --export and export without replacing an existing structure', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await scratch('phase1-failing-');
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  const { building } = await writeFixture(root, 'phase1-failing', true);
  const sentinel = Buffer.from('existing .mcstructure output must survive a failed check');
  const outputDir = join(root, 'output', 'bedrock');
  const defaultOutput = join(outputDir, 'phase1-failing.mcstructure');
  const report = join(outputDir, 'report.json');
  await mkdir(outputDir, { recursive: true });
  await writeFile(report, '{}');

  assert.equal(await checkCommand([building]), EXIT.failed);

  await writeFile(defaultOutput, sentinel);
  assert.equal(await buildCommand([building, '--export', '--report']), EXIT.failed);
  assert.deepEqual(await readFile(defaultOutput), sentinel);
  assert.equal(await readFile(report, 'utf8'), '{}');

  await writeFile(defaultOutput, sentinel);
  assert.equal(await exportCommand([building, '--edition', 'bedrock', '--report']), EXIT.failed);
  assert.deepEqual(await readFile(defaultOutput), sentinel);
  assert.equal(await readFile(report, 'utf8'), '{}');

  const explicitOutput = join(root, 'explicit.mcstructure');
  await writeFile(explicitOutput, sentinel);
  assert.equal(await exportCommand([building, '--edition', 'bedrock', '--output', explicitOutput]), EXIT.failed);
  assert.deepEqual(await readFile(explicitOutput), sentinel);
});

test('plain CLI export succeeds without creating a mesh cache', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await scratch('phase1-export-');
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});

  const { building, cacheDir } = await writeFixture(root, 'phase1-export', false);
  assert.equal(await exportCommand([building, '--edition', 'bedrock', '--report']), EXIT.ok);

  const structure = await readFile(join(root, 'output', 'bedrock', 'phase1-export.mcstructure'));
  assert.ok(structure.length > 0, 'export must write the requested structure file');
  await assert.rejects(() => readdir(cacheDir), { code: 'ENOENT' });
  const report = JSON.parse(await readFile(join(root, 'output', 'bedrock', 'report.json'), 'utf8'));
  assert.deepEqual(report.views, []);
  assert.equal(report.meshMs, 0);
});
