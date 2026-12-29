import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ADDON_HEADER_UUID,
  ADDON_MANIFEST_DEPENDENCIES,
  ADDON_MODULE_UUID,
} from '../../apps/addon/src/constants.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const buildScript = join(repoRoot, 'apps', 'addon', 'build.ts');

test('apps/addon/build.ts emits a complete BDS behavior pack into a new directory', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'bewright-addon-build-'));
  try {
    const outDir = join(temp, 'pack');
    const result = spawnSync(process.execPath, [buildScript, '--out', outDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /Built BEWright addon/);

    const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8')) as {
      format_version: number;
      header: { uuid: string; version: number[]; min_engine_version: number[] };
      modules: Array<{ type: string; uuid: string; entry: string; version: number[] }>;
      dependencies: Array<{ module_name: string; version: string }>;
    };
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.header.uuid, ADDON_HEADER_UUID);
    assert.equal(manifest.modules.length, 1);
    assert.equal(manifest.modules[0]!.type, 'script');
    assert.equal(manifest.modules[0]!.uuid, ADDON_MODULE_UUID);
    assert.equal(manifest.modules[0]!.entry, 'scripts/main.js');
    assert.deepEqual(manifest.dependencies, ADDON_MANIFEST_DEPENDENCIES.map((dep) => ({ ...dep })));
    const adminDependency = manifest.dependencies.find((dep) => dep.module_name === '@minecraft/server-admin');
    assert.equal(adminDependency?.version, '1.0.0-beta');

    const mainSource = await readFile(join(repoRoot, 'apps', 'addon', 'src', 'main.ts'), 'utf8');
    assert.equal(mainSource.includes('world.seed'), false, 'worldId must not derive from world.seed');

    const script = await readFile(join(outDir, 'scripts', 'main.js'), 'utf8');
    for (const specifier of ['@minecraft/server', '@minecraft/server-net', '@minecraft/server-admin']) {
      assert.ok(script.includes(specifier), `script must keep ${specifier} external`);
    }
    assert.equal(script.includes('node:'), false);
    assert.equal(script.includes('bun:'), false);
    assert.equal(/\brequire\s*\(/.test(script), false);
    assert.equal(script.includes('Bearer '), false, 'bundle must not embed a token value');
    assert.equal(script.includes('secret-token'), false);

    // Refuses to overwrite an existing non-empty directory.
    const second = spawnSync(process.execPath, [buildScript, '--out', outDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /new or empty directory/);

    // --out is required.
    const missing = spawnSync(process.execPath, [buildScript], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /--out/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
