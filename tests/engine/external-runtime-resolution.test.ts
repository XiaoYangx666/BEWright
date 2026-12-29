import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BEWRIGHT_LIBRARIES, toolPackageImport } from '../../src/content/package-name.js';
import { cliSourceArgs } from './helpers/cli-runner.js';

const srcCli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));

test('runtime is a tool library and package name matching respects boundaries', () => {
  assert.ok(BEWRIGHT_LIBRARIES.includes('@bewright/runtime'));
  assert.equal(toolPackageImport('@bewright/runtime'), '@bewright/runtime');
  assert.equal(toolPackageImport('@bewright/runtime/definition'), '@bewright/runtime/definition');

  assert.equal(toolPackageImport('@bewright/runtime-extra'), undefined);
  assert.equal(toolPackageImport('@bewright/runtimeextra'), undefined);
  assert.equal(toolPackageImport('@bewright/runtime2'), undefined);
  assert.equal(toolPackageImport('@bewright/unrelated'), undefined);
  assert.equal(toolPackageImport('bewright-extra'), undefined);
});

test(
  'CLI loads external content importing @bewright/runtime without local node_modules',
  { timeout: 30_000 },
  async (t) => {
    const externalDir = await mkdtemp(join(tmpdir(), 'bewright-external-runtime-'));
    t.after(() => rm(externalDir, { recursive: true, force: true }));

    await writeFile(
      join(externalDir, 'blockwright.building.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'external-runtime-smoke',
        name: 'External Runtime Smoke',
        entry: './building.ts',
      }),
    );
    await writeFile(
      join(externalDir, 'building.ts'),
      `import { block, Components, defineBuilding, Structure } from '@bewright/runtime';

export default defineBuilding({
  id: 'external-runtime-smoke',
  name: 'External Runtime Smoke',
  bounds: { min: [0, 0, 0], max: [2, 2, 2] },
  build() {
    const model = new Components();
    const base = new Structure();
    base.set(0, 0, 0, block('stone'));
    model.replace('base', base);
    return model;
  },
  check() {
    return [];
  },
});
`,
    );

    const result = spawnSync(process.execPath, cliSourceArgs(srcCli, ['check', externalDir]), {
      cwd: externalDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? result.stdout);
    assert.match(result.stdout, /external-runtime-smoke/);
    assert.match(result.stdout, /passed/);
  },
);
