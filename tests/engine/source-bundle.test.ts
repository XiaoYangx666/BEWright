import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Structure, block } from '@bewright/core';
import { exportMcstructure } from '@bewright/structure';
import { strFromU8, unzipSync } from 'fflate';
import { registerContentResolution } from '../../src/cli/resolve-hooks.js';
import { packSourceLayout } from '../../src/content/source-bundle.js';
import { composeWorldLayout, readWorldLayout } from '../../src/content/world-layout.js';
import { WORLD_ROOT, within } from '../../src/project/paths.js';

test('a source bundle preserves layout instances, pulls in shared modules, and rebuilds after moving', async (t) => {
  await mkdir(WORLD_ROOT, { recursive: true });
  const root = await mkdtemp(join(WORLD_ROOT, 'source-bundle-test-'));
  t.after(async () => {
    assert.ok(root !== WORLD_ROOT && within(WORLD_ROOT, root));
    await rm(root, { recursive: true, force: true });
  });
  const project = join(root, 'project');
  const buildingRoot = join(project, 'buildings');
  const file = join(project, 'maps', 'tour.json');
  const output = join(root, 'tour.zip');
  const fixture = {
    'package.json': '{"name":"private-authoring-workspace","type":"module"}',
    'maps/tour.json': JSON.stringify({
      name: 'Tour',
      spawn: [4, 7, 8],
      seed: 17,
      conflict: 'keep',
      placements: [
        { id: 'north', building: 'sample', origin: [0, 7, 1], params: { gold: false } },
        { id: 'south', building: '../buildings/sample', origin: [2, 7, 1], rotation: 90, params: { gold: true } },
        { id: 'gate', template: '../templates/gate.mcstructure', origin: [8, 7, 1] },
      ],
    }),
    'buildings/sample/blockwright.building.json': JSON.stringify({
      schemaVersion: 1,
      id: 'sample',
      name: 'Sample',
      entry: './building.ts',
    }),
    'buildings/sample/building.ts': `
      import { Structure, defineBuilding } from 'bewright';
      import { color } from '../../shared/theme.js';
      export default defineBuilding({
        id: 'sample', name: 'Sample',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        params: { gold: { type: 'boolean', default: false } },
        build({ gold }) {
          const world = new Structure();
          world.set(0, 0, 0, color(Boolean(gold)));
          return world;
        },
      });
    `,
    'buildings/sample/output/preview.png': 'preview',
    'buildings/sample/.env': 'local-only',
    'shared/theme.ts': "export { color } from './colors.js';",
    'shared/colors.ts':
      "import { minecraftBlock } from 'bewright/blocks';\nexport const color = (gold: boolean) => minecraftBlock(gold ? 'gold_block' : 'stone');",
    'shared/data/extra.json': '{}',
  };
  for (const [name, value] of Object.entries(fixture)) {
    const path = join(project, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  }
  const template = new Structure();
  template.set(0, 0, 0, block('stone_bricks'));
  template.set(1, 0, 0, block('oak_planks'));
  const templateBytes = exportMcstructure(template, { min: [0, 0, 0], max: [2, 1, 1] });
  const templatePath = join(project, 'templates', 'gate.mcstructure');
  await mkdir(dirname(templatePath), { recursive: true });
  await writeFile(templatePath, templateBytes);
  const layout = await readWorldLayout(file);
  const content = { roots: [buildingRoot] };
  const report = await packSourceLayout(layout, {
    root: project,
    output,
    include: [join(project, 'shared/data')],
    content,
  });
  assert.equal(report.buildings, 1);
  assert.equal(report.placements, 3);
  assert.deepEqual(report.externalImports, []);

  const entries = unzipSync(await readFile(output));
  assert.deepEqual(Object.keys(entries).sort(), [
    'README.md',
    'layout.json',
    'source/buildings/sample/blockwright.building.json',
    'source/buildings/sample/building.ts',
    'source/package.json',
    'source/shared/colors.ts',
    'source/shared/data/extra.json',
    'source/shared/theme.ts',
    'source/templates/gate.mcstructure',
  ]);
  assert.equal(strFromU8(entries['source/buildings/sample/building.ts']!), fixture['buildings/sample/building.ts']);
  assert.deepEqual(JSON.parse(strFromU8(entries['source/package.json']!)), { type: 'module' });
  assert.deepEqual(Buffer.from(entries['source/templates/gate.mcstructure']!), templateBytes);
  const packedLayout = JSON.parse(strFromU8(entries['layout.json']!));
  assert.equal(packedLayout.conflict, 'keep');
  const packedGate = packedLayout.placements.find(({ id }: { id: string }) => id === 'gate');
  assert.ok(packedGate);
  assert.equal(packedGate.building, undefined);
  assert.match(packedGate.template, /^(?:\.\/)?source\/templates\/gate\.mcstructure$/);

  const extracted = join(root, 'extracted');
  for (const [name, bytes] of Object.entries(entries)) {
    const path = join(extracted, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  const unpacked = await readWorldLayout(join(extracted, 'layout.json'));
  assert.deepEqual(unpacked.spawn, layout.spawn);
  assert.equal(unpacked.seed, layout.seed);
  assert.equal(unpacked.conflict, 'keep');
  const instances = (placements: readonly object[]) =>
    placements.map((placement) => {
      const {
        building: _building,
        template: _template,
        ...instance
      } = placement as {
        building?: string;
        template?: string;
      } & Record<string, unknown>;
      return instance;
    });
  assert.deepEqual(instances(unpacked.placements), instances(layout.placements));
  const unpackedGate = unpacked.placements.find(({ id }) => id === 'gate') as
    ((typeof unpacked.placements)[number] & { template?: string }) | undefined;
  assert.equal(unpackedGate?.template, packedGate.template);
  registerContentResolution();
  const original = await composeWorldLayout(layout, { edition: 'bedrock', content, only: [], skipAir: false });
  const model = await composeWorldLayout(unpacked, { edition: 'bedrock', content: {}, only: [], skipAir: false });
  assert.deepEqual(model.bounds, original.bounds);
  for (const composed of [original, model]) {
    assert.equal(composed.conflict, 'keep');
    assert.equal(composed.world.get(0, 7, 1)?.name, 'minecraft:stone');
    assert.equal(composed.world.get(2, 7, 1)?.name, 'minecraft:gold_block');
    assert.equal(composed.world.get(8, 7, 1)?.name, 'minecraft:stone_bricks');
    assert.equal(composed.world.get(9, 7, 1)?.name, 'minecraft:oak_planks');
    assert.ok(composed.placements.some(({ id }) => id === 'gate'));
  }

  for (const conflict of ['keep', 'error'] as const) {
    const policyFile = join(project, 'maps', `overlap-${conflict}.json`);
    await writeFile(
      policyFile,
      JSON.stringify({
        name: `Overlap ${conflict}`,
        spawn: [0, 7, 1],
        seed: 17,
        conflict,
        placements: [
          { id: 'base', building: 'sample', origin: [0, 7, 1] },
          { id: 'gate', template: '../templates/gate.mcstructure', origin: [0, 7, 1] },
        ],
      }),
    );
    const policyLayout = await readWorldLayout(policyFile);
    const policyOutput = join(root, `overlap-${conflict}.zip`);
    await packSourceLayout(policyLayout, { root: project, output: policyOutput, include: [], content });
    const policyEntries = unzipSync(await readFile(policyOutput));
    assert.equal(JSON.parse(strFromU8(policyEntries['layout.json']!)).conflict, conflict);
    assert.deepEqual(Buffer.from(policyEntries['source/templates/gate.mcstructure']!), templateBytes);
    const policyExtracted = join(root, `overlap-${conflict}`);
    for (const [name, bytes] of Object.entries(policyEntries)) {
      const path = join(policyExtracted, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    }
    const unpackedPolicy = await readWorldLayout(join(policyExtracted, 'layout.json'));
    assert.equal(unpackedPolicy.conflict, conflict);
    if (conflict === 'error') {
      await assert.rejects(
        composeWorldLayout(unpackedPolicy, { edition: 'bedrock', content: {}, only: [], skipAir: false }),
        /conflict|overlap/i,
      );
    } else {
      const kept = await composeWorldLayout(unpackedPolicy, {
        edition: 'bedrock',
        content: {},
        only: [],
        skipAir: false,
      });
      assert.equal(kept.conflict, 'keep');
      assert.equal(kept.world.get(0, 7, 1)?.name, 'minecraft:stone');
      assert.equal(kept.world.get(1, 7, 1)?.name, 'minecraft:oak_planks');
    }
  }

  await writeFile(join(project, 'shared/theme.ts'), "export { color } from './missing.js';");
  const failed = join(root, 'failed.zip');
  await assert.rejects(
    packSourceLayout(layout, { root: project, output: failed, include: [], content }),
    /imports missing local source \.\/missing\.js/,
  );
  await assert.rejects(readFile(failed), { code: 'ENOENT' });
});
