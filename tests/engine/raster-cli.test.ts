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

test('explicit cpu rejects non-ASCII titles and unsupported backgrounds without writing files', async (t) => {
  await mkdir('cache', { recursive: true });
  const root = await fixture('raster-cpu-text-fixture', `, { name: 'title', view: 'iso', title: '标题' }`);
  const out = await mkdtemp(join('cache', 'raster-cli-out-'));
  t.mock.method(console, 'log', () => {});
  try {
    await assert.rejects(
      () =>
        previewCommand([
          'raster-cpu-text-fixture',
          '--content',
          root,
          '--view-name',
          'title',
          '--renderer',
          'cpu',
          '--width',
          '64',
          '--height',
          '48',
          '--out',
          out,
        ]),
      /non-ASCII/,
    );
    await assert.rejects(
      () =>
        previewCommand([
          'raster-cpu-text-fixture',
          '--content',
          root,
          '--renderer',
          'cpu',
          '--background',
          'red',
          '--width',
          '64',
          '--height',
          '48',
          '--out',
          out,
        ]),
      /background/,
    );
    assert.deepEqual(await readdir(out), []);
    await previewCommand([
      'raster-cpu-text-fixture',
      '--content',
      root,
      '--view-name',
      'title',
      '--renderer',
      'cpu',
      '--no-title',
      '--out',
      out,
    ]);
    assert.equal((await readdir(out)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test('auto fallback reasons cover textures, non-ASCII text and backgrounds', () => {
  const base: RenderScene = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, chunkFiles: [], title: 'Stone Hall' };
  assert.deepEqual(cpuFallbackReasons(base, '#eaf0f4'), []);
  const texture = { ...base, textures: [{ material: { id: 'stone' }, positions: new Float32Array() } as never] };
  assert.match(cpuFallbackReasons(texture, '#eaf0f4').join('; '), /texture/);
  assert.match(cpuFallbackReasons({ ...base, title: '石厅' }, '#eaf0f4').join('; '), /non-ASCII/);
  assert.match(
    cpuFallbackReasons({ ...base, legend: [{ name: '石材', color: '#888' }] }, '#eaf0f4').join('; '),
    /non-ASCII/,
  );
  assert.match(cpuFallbackReasons(base, 'rgb(10, 20, 30)').join('; '), /background/);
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
