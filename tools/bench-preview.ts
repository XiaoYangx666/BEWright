// bun tools/bench-preview.ts <building-directory> [runs] [--light]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { light: { type: 'boolean' } },
});
const [building, count = '3'] = positionals;
const runs = Number(count);
if (!building || positionals.length > 2 || !Number.isSafeInteger(runs) || runs < 1)
  throw Error('Usage: bun tools/bench-preview.ts <building-directory> [runs] [--light]');

// Each timed CLI process has its own heap and high-water mark. Keep the
// dimension, camera, renderer and labels fixed for byte-for-byte comparisons.
const out = await mkdtemp(join(tmpdir(), 'bewright-preview-bench-'));
let digest: string | undefined;
const samples = new Map<string, number[]>();
try {
  for (let run = 1; run <= runs; run++) {
    const dir = join(out, String(run));
    const read = (name: string) => readFile(join(dir, name));
    const args = [
      'dist/cli/index.js',
      'preview',
      building,
      '--out',
      dir,
      '--renderer',
      'cpu',
      '--width',
      '800',
      '--height',
      '600',
      '--no-title',
      '--no-legend',
      '--report',
      '--json',
    ];
    if (values.light) args.push('--light');
    const start = performance.now();
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    const totalMs = Math.round(performance.now() - start);
    if (result.status !== 0) throw result.error ?? Error(result.stderr || `CLI exited with ${result.status}`);
    const summary = JSON.parse(result.stdout);
    const { timings } = JSON.parse((await read('preview.json')).toString());
    const {
      results: [render],
      peakRssMiB,
    } = JSON.parse((await read('preview.render.json')).toString());
    const sha256 = createHash('sha256')
      .update(await read('preview-iso.png'))
      .digest('hex');
    if (digest && digest !== sha256) throw Error(`Non-deterministic PNG on run ${run}: ${digest} vs ${sha256}`);
    digest = sha256;
    const metrics = {
      totalMs,
      peakRssMiB,
      ...timings,
      renderMs: render.fetchUploadRenderMs,
      pngAndWriteMs: render.includingScreenshotMs - render.fetchUploadRenderMs,
    };
    for (const [key, value] of Object.entries(metrics)) {
      if (typeof value !== 'number') continue;
      let list = samples.get(key);
      if (!list) samples.set(key, (list = []));
      list.push(value);
    }
    console.log(JSON.stringify({ run, quads: summary.quads, ...metrics, sha256 }));
  }
  const median: Record<string, number> = {};
  for (const [key, list] of samples) {
    list.sort((a, b) => a - b);
    median[key] = (list[Math.floor((runs - 1) / 2)] + list[Math.floor(runs / 2)]) / 2;
  }
  console.log(JSON.stringify({ building, light: !!values.light, runs, median }));
} finally {
  await rm(out, { recursive: true, force: true });
}
