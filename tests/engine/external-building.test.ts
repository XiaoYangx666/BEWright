import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cliSourceArgs } from './helpers/cli-runner.js';

const distCli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
const srcCli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));

test(
  'CLI loads an external building outside the repo without local node_modules',
  { timeout: 30_000 },
  async (t) => {
    const externalDir = await mkdtemp(join(tmpdir(), 'bewright-external-'));
    t.after(() => rm(externalDir, { recursive: true, force: true }));

    await writeFile(
      join(externalDir, 'blockwright.building.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'external-smoke',
        name: 'External Smoke',
        entry: './building.ts',
      }),
    );
    await writeFile(
      join(externalDir, 'building.ts'),
      `import { defineBuilding, minecraftBlock } from 'bewright';
import { Structure } from '@bewright/core';

export default defineBuilding({
  id: 'external-smoke',
  name: 'External Smoke',
  bounds: { min: [0, 0, 0], max: [2, 2, 2] },
  build() {
    const world = new Structure(false);
    world.set(0, 0, 0, minecraftBlock('stone'));
    return world;
  },
  check() {
    return [];
  },
});
`,
    );

    const compiled = spawnSync(process.execPath, [distCli, 'check', externalDir], {
      cwd: externalDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stderr ?? compiled.stdout);
    assert.match(compiled.stdout, /external-smoke/);
    assert.match(compiled.stdout, /passed/);

    const source = spawnSync(process.execPath, cliSourceArgs(srcCli, ['check', externalDir]), {
      cwd: externalDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(source.status, 0, source.error?.message ?? source.stderr ?? source.stdout);
    assert.match(source.stdout, /external-smoke/);
    assert.match(source.stdout, /passed/);
  },
);
