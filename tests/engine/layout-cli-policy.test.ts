import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { WORLD_ROOT, within } from '../../src/project/paths.js';
import { sidecarBinary } from '../../src/project/sidecar.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';

const binaries = ['blockwright-world', 'blockwright-world-init', 'blockwright-world-export'];
const hasSidecars = binaries.every((name) => existsSync(sidecarBinary(name)));
const cliPath = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
const ORIGIN = [32, -55, 32] as const;
const OVERLAP = ORIGIN.join(',');

async function fixture(
  t: TestContext,
  conflict: 'overwrite' | 'error',
  materials = { high: 'stone', low: 'gold_block' },
) {
  await mkdir(WORLD_ROOT, { recursive: true });
  const root = await mkdtemp(join(WORLD_ROOT, 'layout-cli-policy-'));
  t.after(async () => {
    assert.ok(root !== WORLD_ROOT && within(WORLD_ROOT, root));
    await rm(root, { recursive: true, force: true });
  });
  const building = join(root, 'sample');
  await mkdir(building);
  await writeFile(
    join(building, 'blockwright.building.json'),
    JSON.stringify({ schemaVersion: 1, id: 'sample', name: 'Sample', entry: './building.mjs' }),
  );
  await writeFile(
    join(building, 'building.mjs'),
    `
      import { Structure, defineBuilding, minecraftBlock as block } from 'bewright';
      export default defineBuilding({
        id: 'sample',
        name: 'Sample',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        params: { material: { type: 'string', default: 'stone' } },
        build({ material }) {
          const model = new Structure(false);
          model.set(0, 0, 0, block(material));
          return model;
        },
      });
    `,
  );
  const layout = join(root, 'layout.json');
  const writeLayout = (nextConflict: 'overwrite' | 'error', nextMaterials = materials) =>
    writeFile(
      layout,
      JSON.stringify({
        name: 'Policy Tour',
        spawn: [...ORIGIN],
        seed: 1,
        conflict: nextConflict,
        placements: [
          {
            id: 'high',
            building: './sample',
            origin: [...ORIGIN],
            priority: 10,
            params: { material: nextMaterials.high },
          },
          {
            id: 'low',
            building: './sample',
            origin: [...ORIGIN],
            priority: 0,
            params: { material: nextMaterials.low },
          },
        ],
      }),
    );
  await writeLayout(conflict);
  const run = (args: string[], status = 0) => {
    const result = spawnSync(
      process.execPath,
      ['--conditions=bewright-src', '--import', import.meta.resolve('tsx'), cliPath, ...args],
      {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, BLOCKWRIGHT_BIN_DIR: dirname(sidecarBinary('blockwright-world')) },
      },
    );
    assert.equal(result.status, status, result.error?.message ?? result.stderr ?? result.stdout);
    return result;
  };
  return { root, layout, writeLayout, run };
}

test('import --layout --local --dry-run rejects layout.conflict="error" on overlapping occupied cells with different priorities', async (t) => {
  const { root, layout, run } = await fixture(t, 'error');
  const result = run(['import', '--layout', layout, '--local', '--dry-run', '--json'], 1);
  assert.match(result.stderr, /conflict|overlap/i);
  assert.ok(result.stderr.includes(OVERLAP), `expected overlap coordinate ${OVERLAP} in: ${result.stderr}`);
  assert.equal(existsSync(join(root, 'worlds')), false, 'failed dry-run must not create a world');
});

test(
  'deploy --adopt and diff reject layout.conflict="error" overlap and a rejected adopt writes no baseline',
  { skip: !hasSidecars },
  async (t) => {
    const { root, layout, writeLayout, run } = await fixture(t, 'overwrite');
    run(['import', '--layout', layout, '--local', '--folder', 'policy-world', '--json']);
    const world = join(root, 'worlds', 'bedrock', 'policy-world');
    run(['target', 'add', 'dev', '--layout', layout, '--world', world]);
    const baseline = join(root, '.bewright', 'targets', 'dev', 'base.bin.gz');
    assert.equal(existsSync(baseline), false);

    await writeLayout('error');
    const adopt = run(['deploy', '--adopt'], 1);
    assert.match(adopt.stderr, /conflict|overlap/i);
    assert.ok(adopt.stderr.includes(OVERLAP), `expected overlap coordinate ${OVERLAP} in: ${adopt.stderr}`);
    assert.equal(existsSync(baseline), false, 'rejected adopt must not create a baseline');

    const diff = run(['diff', '--json'], 1);
    assert.match(diff.stderr, /conflict|overlap/i);
    assert.ok(diff.stderr.includes(OVERLAP), `expected overlap coordinate ${OVERLAP} in: ${diff.stderr}`);
    assert.equal(existsSync(baseline), false, 'rejected diff must not create a baseline');
  },
);

test('adoption and partial deploy honor priority over array order', { skip: !hasSidecars }, async (t) => {
  const { root, layout, writeLayout, run } = await fixture(t, 'overwrite');
  const imported = JSON.parse(
    run(['import', '--layout', layout, '--local', '--folder', 'priority-world', '--json']).stdout,
  );
  const world = join(root, 'worlds', 'bedrock', 'priority-world');
  assert.equal(imported.placements.find(({ id }: { id: string }) => id === 'high').overlaps, 1);
  const region = { min: [...ORIGIN], max: [ORIGIN[0] + 1, ORIGIN[1] + 1, ORIGIN[2] + 1] } as {
    min: [number, number, number];
    max: [number, number, number];
  };
  assert.equal((await readWorldBlocks(world, [region])).get(...ORIGIN)?.name, 'minecraft:stone');

  run(['target', 'add', 'dev', '--layout', layout, '--world', world]);
  run(['deploy', '--adopt']);

  const unchanged = JSON.parse(run(['diff', '--json']).stdout);
  assert.deepEqual(unchanged.counts, { same: 1, changed: 0, missing: 0, filled: 0, unowned: 0 });

  await writeLayout('overwrite', { high: 'emerald_block', low: 'gold_block' });
  const planned = JSON.parse(run(['deploy', '--only', 'high', '--dry-run', '--json']).stdout);
  assert.equal(planned.counts.write, 1);
  assert.equal(planned.counts.conflicts, 0);
  assert.equal(planned.blocked, false);
});
