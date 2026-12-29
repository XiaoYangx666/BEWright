import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { previewCommand } from '../../src/cli/commands/preview.js';
import { cpuFallbackReasons, renderScenes, type RenderScene } from '../../src/cli/render/render.js';

async function fixture(name: string, overrides = '') {
  const root = await mkdtemp(join('cache', 'raster-cli-'));
  await writeFile(
    join(root, 'blockwright.building.json'),
    JSON.stringify({ schemaVersion: 1, id: name, name: 'Raster Fixture', entry: './building.mjs' }),
  );
  await writeFile(
    join(root, 'building.mjs'),
    `import { block, defineBuilding, Structure } from 'bewright';
export default defineBuilding({
  id: '${name}', name: 'Raster Fixture',
  bounds: { min: [0, 0, 0], max: [4, 4, 4] },
  views: [{ name: 'front', view: 'front' }${overrides}],
  build() { const s = new Structure(); s.set(1, 0, 1, block('stone')); s.set(2, 0, 1, block('gold_block')); return s; },
});
`,
  );
  return root;
}

function pngSize(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

test('preview --renderer cpu writes a PNG and honors --ssaa', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await fixture('raster-cpu-fixture');
  const out = await mkdtemp(join('cache', 'raster-cli-out-'));
  const log = t.mock.method(console, 'log', () => {});
  try {
    for (const ssaa of ['1', '2']) {
      const name = `cpu-${ssaa}`;
      await previewCommand([
        'raster-cpu-fixture',
        '--content',
        root,
        '--renderer',
        'cpu',
        '--ssaa',
        ssaa,
        '--width',
        '96',
        '--height',
        '72',
        '--name',
        name,
        '--out',
        out,
        '--report',
        '--json',
      ]);
      const result = JSON.parse(log.mock.calls.at(-1)!.arguments.map(String).join(' '));
      assert.equal(resolve(result.image), join(resolve(out), `${name}-iso.png`));
      assert.deepEqual(pngSize(await readFile(resolve(result.image))), [96, 72]);
      const { timings } = JSON.parse(await readFile(join(out, `${name}.json`), 'utf8'));
      assert.equal(timings.meshReused, false);
      for (const key of ['generateMs', 'prepareMs', 'lightMs', 'meshMs']) assert.ok(timings[key] >= 0);
      assert.ok(JSON.parse(await readFile(join(out, `${name}.render.json`), 'utf8')).peakRssMiB > 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test('cpu renders non-ASCII titles without writing files for invalid backgrounds', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await fixture('raster-cpu-text-fixture', `, { name: 'title', view: 'iso', title: '标题' }`);
  const out = await mkdtemp(join('cache', 'raster-cli-out-'));
  t.mock.method(console, 'log', () => {});
  try {
    await previewCommand([
      'raster-cpu-text-fixture',
      '--content',
      root,
      '--view-name',
      'title',
      '--renderer',
      'cpu',
      '--width',
      '128',
      '--height',
      '96',
      '--out',
      out,
    ]);
    const rendered = await readdir(out);
    assert.equal(rendered.length, 1);
    assert.deepEqual(pngSize(await readFile(join(out, rendered[0]!))), [128, 96]);
    const invalidOut = await mkdtemp(join('cache', 'raster-cli-invalid-'));
    try {
      await assert.rejects(
        () =>
          previewCommand([
            'raster-cpu-text-fixture',
            '--content',
            root,
            '--renderer',
            'cpu',
            '--background',
            'not-a-color',
            '--width',
            '64',
            '--height',
            '48',
            '--out',
            invalidOut,
          ]),
        /background/,
      );
      assert.deepEqual(await readdir(invalidOut), []);
    } finally {
      await rm(invalidOut, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test('static preview renders resource-pack textures entirely on the CPU', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await fixture('raster-texture-fixture');
  const pack = join(root, 'rp');
  await mkdir(join(pack, 'textures', 'blocks'), { recursive: true });
  await writeFile(join(pack, 'blocks.json'), JSON.stringify({ stone: { textures: 'stone' } }));
  await writeFile(
    join(pack, 'textures', 'terrain_texture.json'),
    JSON.stringify({ texture_data: { stone: { textures: 'textures/blocks/stone' } } }),
  );
  const { encode } = await import('fast-png');
  await writeFile(
    join(pack, 'textures', 'blocks', 'stone.png'),
    encode({
      width: 2,
      height: 2,
      channels: 4,
      depth: 8,
      data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]),
    }),
  );
  const out = await mkdtemp(join('cache', 'raster-cli-out-'));
  const log = t.mock.method(console, 'log', () => {});
  try {
    await previewCommand([
      'raster-texture-fixture',
      '--content',
      root,
      '--renderer',
      'cpu',
      '--resource-pack',
      pack,
      '--width',
      '128',
      '--height',
      '96',
      '--out',
      out,
      '--report',
      '--json',
    ]);
    const result = JSON.parse(log.mock.calls.at(-1)!.arguments.map(String).join(' '));
    assert.equal(result.quads, 10);
    const png = await readFile(resolve(result.image));
    assert.deepEqual(pngSize(png), [128, 96]);
    const render = JSON.parse(await readFile(join(out, 'preview.render.json'), 'utf8'));
    assert.match(render.results[0].device, /CPU software rasterizer/);
    assert.equal(JSON.parse(await readFile(join(out, 'preview.json'), 'utf8')).summary.materials['minecraft:stone'], 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test('CPU handles textures, non-ASCII text and CSS backgrounds without fallback', () => {
  const base: RenderScene = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, chunkFiles: [], title: 'Stone Hall' };
  assert.deepEqual(cpuFallbackReasons(base, '#eaf0f4'), []);
  const texture = { ...base, textures: [{ material: { id: 'stone' }, positions: new Float32Array() } as never] };
  assert.deepEqual(cpuFallbackReasons(texture, '#eaf0f4'), []);
  assert.deepEqual(cpuFallbackReasons({ ...base, title: '石厅' }, '#eaf0f4'), []);
  assert.deepEqual(cpuFallbackReasons({ ...base, legend: [{ name: '石材', color: '#888' }] }, '#eaf0f4'), []);
  assert.deepEqual(cpuFallbackReasons(base, 'rgb(10, 20, 30)'), []);
  assert.deepEqual(cpuFallbackReasons(base, '#abc'), []);
});

test('watch/agent reject renderer flags and CLI validates values', async () => {
  await assert.rejects(() => previewCommand(['anything', '--watch', '--renderer', 'auto']), /static preview/);
  await assert.rejects(() => previewCommand(['anything', '--agent', '--ssaa', '2']), /static preview/);
  await assert.rejects(() => previewCommand(['anything', '--renderer', 'gpu']), /--renderer/);
  await assert.rejects(() => previewCommand(['anything', '--ssaa', '4']), /--ssaa/);
});

test('cpu output paths cannot escape the preview directory', async () => {
  await mkdir('cache', { recursive: true });
  const out = await mkdtemp(join('cache', 'raster-cli-escape-'));
  try {
    await assert.rejects(
      () =>
        renderScenes({
          scenes: { '../escape': { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, chunkFiles: [] } },
          outDir: out,
          width: 32,
          height: 32,
          renderer: 'cpu',
        }),
      /Unsafe preview output path/,
    );
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
