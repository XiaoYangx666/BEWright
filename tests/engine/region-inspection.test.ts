import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { inspectCommand } from '../../src/cli/commands/inspect.js';
import { block, Structure } from '../../src/core/structure.js';
import { minecraftBlock } from '../../src/blocks/registry.js';
import { sidecarBinary } from '../../src/project/sidecar.js';
import { createBedrockWorld } from '../../src/targets/bedrock/create.js';
import { inspectWorldRegion, renderRegionTopSvg } from '../../src/targets/bedrock/region.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';
import { writeStructureToWorld } from '../../src/targets/bedrock/world.js';

test('top-down preview picks the highest block, states bounds and marks special data', () => {
  const world = new Structure();
  world.set(0, 0, 0, block('stone'));
  world.set(0, 2, 0, block('gold_block'));
  world.set(1, 0, 0, block('oak_slab', { 'minecraft:vertical_half': 'top' }));
  const region = { min: [-1, -1, -1] as [number, number, number], max: [2, 4, 2] as [number, number, number] };
  const svg = renderRegionTopSvg(world, region, {
    entities: [{ identifier: 'minecraft:pig', position: [0.5, 1, 0.5], uniqueId: 1 }],
    blockEntities: [{ id: 'Chest', position: [1, 1, 0], customName: null }],
    secondaryLayers: [
      { chunk: [0, 0], subchunkY: 0, layer: 1, count: 1, positions: [[0, 0, 0]], truncated: false },
    ],
    unsupported: [{ kind: 'unparsed-record', chunk: [0, 0], tag: 'RandomTicks', bytes: 4 }],
    pendingTicks: [{ chunk: [0, 0], count: 1 }],
  });
  assert.match(svg, /X -1\.\.2 · Z -1\.\.2 · Y -1\.\.4/);
  assert.match(svg, /data-block="minecraft:gold_block"/);
  assert.doesNotMatch(svg, /data-block="minecraft:stone"/);
  assert.match(svg, /data-block="minecraft:oak_slab"/);
  assert.match(svg, /data-kind="entity"/);
  assert.match(svg, /data-kind="block-entity"/);
  assert.match(svg, /data-kind="secondary-layer"/);
  assert.match(svg, /data-kind="unsupported"/);
  assert.match(svg, /data-kind="pending-ticks"/);
  assert.match(svg, /not a lossless write-back source/i);
});

test('region inspection rejects invalid dimensions and oversized requests', async () => {
  await assert.rejects(
    () => inspectWorldRegion('/nonexistent-world', { min: [0, 0, 0], max: [1, 1, 1] }, { dimension: 3 }),
    /dimension must be/,
  );
  await assert.rejects(
    () => readWorldBlocks('/nonexistent-world', [{ min: [0, 0, 0], max: [1, 1, 1] }], 3),
    /dimension must be/,
  );
  await assert.rejects(
    () => inspectWorldRegion('/nonexistent-world', { min: [0, 0, 0], max: [126, 126, 126] }),
    /2,000,000|smaller regions/,
  );
});

test(
  'inspect output guard resolves symlinked worlds and parents before any mkdir',
  { skip: process.platform === 'win32' },
  async (t) => {
    await mkdir(resolve('cache'), { recursive: true });
    const root = await mkdtemp(join(resolve('cache'), 'region-symlink-guard-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});

    const realWorld = join(root, 'real-world');
    const insideWorld = join(realWorld, 'nested');
    await mkdir(insideWorld, { recursive: true });
    const worldLink = join(root, 'world-link');
    await symlink(realWorld, worldLink, 'dir');
    const outputParentLink = join(root, 'escape-parent');
    await symlink(insideWorld, outputParentLink, 'dir');
    const outputLink = join(root, 'output-link');
    await symlink(realWorld, outputLink, 'dir');

    const base = ['region', '--min', '0,-64,0', '--max', '1,-63,1'];
    const cases: { args: string[]; output: string; message: RegExp }[] = [
      {
        args: [...base, '--world', worldLink, '--output', join(worldLink, 'direct', 'child')],
        output: join(realWorld, 'direct'),
        message: /outside the read-only world directory/,
      },
      {
        args: [...base, '--world', realWorld, '--output', join(outputParentLink, 'child', 'deeper')],
        output: join(insideWorld, 'child'),
        message: /outside the read-only world directory/,
      },
      {
        args: [...base, '--world', realWorld, '--output', outputLink],
        output: join(realWorld, 'direct'),
        message: /outside the read-only world directory|EEXIST/,
      },
    ];
    for (const item of cases) {
      await assert.rejects(() => inspectCommand(item.args), item.message);
      await assert.rejects(() => lstat(item.output), { code: 'ENOENT' });
    }
  },
);

const binaries = ['blockwright-world', 'blockwright-world-init', 'blockwright-world-export'];
const hasSidecars = binaries.every((name) => existsSync(sidecarBinary(name)));

test('inspect region writes a read-only report and SVG for an isolated world', { skip: !hasSidecars }, async (t) => {
  await mkdir(resolve('cache'), { recursive: true });
  const root = await mkdtemp(join(resolve('cache'), 'region-inspect-test-'));
  const previousBin = process.env.BLOCKWRIGHT_BIN_DIR;
  process.env.BLOCKWRIGHT_BIN_DIR = dirname(sidecarBinary('blockwright-world'));
  t.after(async () => {
    if (previousBin === undefined) delete process.env.BLOCKWRIGHT_BIN_DIR;
    else process.env.BLOCKWRIGHT_BIN_DIR = previousBin;
    await rm(root, { recursive: true, force: true });
  });

  const created = await createBedrockWorld({
    parentDir: root,
    name: 'Region inspect fixture',
    folderName: 'world',
    spawn: [0, -60, 0],
    seed: 1,
  });
  const region = {
    min: [32, -55, 32] as [number, number, number],
    max: [34, -54, 33] as [number, number, number],
  };
  const model = new Structure(false);
  model.set(32, -55, 32, minecraftBlock('gold_block'));
  model.set(33, -55, 32, minecraftBlock('stone'));
  await writeStructureToWorld(model, region, {
    world: created.world,
    position: region.min,
    backup: false,
    skipEmptyChunks: true,
  });

  const output = join(root, 'inspect-output');
  t.mock.method(console, 'log', () => {});
  const code = await inspectCommand([
    'region',
    '--world',
    created.world,
    '--min',
    '32,-55,32',
    '--max',
    '34,-54,33',
    '--output',
    output,
    '--json',
  ]);
  assert.equal(code, 0);

  const report = JSON.parse(await readFile(join(output, 'report.json'), 'utf8'));
  assert.equal(report.version, 1);
  assert.equal(report.kind, 'bewright-region-inspection');
  assert.equal(report.lossless, false);
  assert.equal(report.writeBack, 'unsupported');
  assert.match(report.notice, /not a lossless write-back source/i);
  assert.deepEqual(report.bounds, {
    min: [32, -55, 32],
    max: [34, -54, 33],
    size: [2, 1, 1],
    halfOpen: true,
    coordinateSpace: 'world',
  });
  assert.equal(report.blocks.cells, 2);
  assert.deepEqual(
    report.blocks.palette.map((entry: { name: string; count: number }) => [entry.name, entry.count]),
    [
      ['minecraft:gold_block', 1],
      ['minecraft:stone', 1],
    ],
  );
  assert.ok(Array.isArray(report.markers.unsupported));
  assert.ok(Array.isArray(report.markers.blockEntities));

  const svg = await readFile(join(output, 'top.svg'), 'utf8');
  assert.match(svg, /data-block="minecraft:gold_block"/);
  assert.match(svg, /data-block="minecraft:stone"/);
  assert.match(svg, /X 32\.\.34/);
  assert.match(svg, /not a lossless write-back source/i);

  await assert.rejects(
    () =>
      inspectCommand([
        'region',
        '--world',
        created.world,
        '--min',
        '32,-55,32',
        '--max',
        '34,-54,33',
        '--output',
        join(created.world, 'nested'),
      ]),
    /outside/,
  );
});

test('region inspection reads the requested dimension and returns world-coordinate blocks', { skip: !hasSidecars }, async (t) => {
  await mkdir(resolve('cache'), { recursive: true });
  const root = await mkdtemp(join(resolve('cache'), 'region-dimension-test-'));
  const previousBin = process.env.BLOCKWRIGHT_BIN_DIR;
  process.env.BLOCKWRIGHT_BIN_DIR = dirname(sidecarBinary('blockwright-world'));
  t.after(async () => {
    if (previousBin === undefined) delete process.env.BLOCKWRIGHT_BIN_DIR;
    else process.env.BLOCKWRIGHT_BIN_DIR = previousBin;
    await rm(root, { recursive: true, force: true });
  });

  const created = await createBedrockWorld({
    parentDir: root,
    name: 'Region dimension fixture',
    folderName: 'world',
    spawn: [0, 0, 0],
    seed: 1,
  });
  const region = { min: [32, 10, 32] as [number, number, number], max: [34, 11, 33] as [number, number, number] };
  const model = (name: string) => {
    const structure = new Structure(false);
    structure.set(32, 10, 32, minecraftBlock(name));
    return structure;
  };
  const expected: [number, string][] = [
    [0, 'minecraft:gold_block'],
    [1, 'minecraft:emerald_block'],
    [2, 'minecraft:diamond_block'],
  ];
  for (const [dimension, name] of expected) {
    await writeStructureToWorld(model(name), region, {
      world: created.world,
      position: region.min,
      backup: false,
      skipEmptyChunks: true,
      dimension,
    });
  }

  for (const [dimension, name] of expected) {
    const result = await inspectWorldRegion(created.world, region, { dimension });
    assert.equal(result.report.dimension, dimension);
    assert.ok(result.blocks instanceof Structure);
    assert.equal(result.blocks.get(32, 10, 32)?.name, name);
    const other = expected.find(([id]) => id !== dimension)![1];
    assert.notEqual(result.blocks.get(32, 10, 32)?.name, other);
    assert.deepEqual(
      result.report.blocks.palette.map((entry) => entry.name),
      [name],
    );
    assert.equal('chunks' in result.report.blocks, false);
    assert.equal(JSON.parse(JSON.stringify(result.report)).dimension, dimension);
    assert.equal((await readWorldBlocks(created.world, [region], dimension)).get(32, 10, 32)?.name, name);
  }

  const unsupported = spawnSync(
    sidecarBinary('blockwright-world-export'),
    ['--world', created.world, '--blocks-stdin', '--dimension', '3'],
    { input: '[]', encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /unsupported dimension 3/);
});
