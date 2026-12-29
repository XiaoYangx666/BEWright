import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startConnectServer, CONNECT_DEFAULT_BASE_URL } from '../../src/connect/index.js';
import { cliSourceArgs } from './helpers/cli-runner.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
  const child = spawn(process.execPath, cliSourceArgs(cli, args), {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveDone) => {
    child.once('close', (code) => resolveDone({ code, stdout, stderr }));
  });
  return { child, done };
}

async function createFixture(root: string) {
  const dir = join(root, 'plan-fixture');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'blockwright.building.json'),
    JSON.stringify({ schemaVersion: 1, id: 'plan-fixture', name: 'Plan Fixture', entry: './building.mjs' }),
  );
  await writeFile(
    join(dir, 'building.mjs'),
    `import { defineBuilding, Structure, block } from 'bewright';
export default defineBuilding({
  id: 'plan-fixture', name: 'Plan Fixture',
  params: { width: { type: 'int', default: 2, min: 1, max: 4 } },
  bounds: { min: [0, 0, 0], max: [4, 2, 4] },
  build({ width }) {
    const world = new Structure();
    for (let x = 0; x < width; x++)
      for (let y = 0; y < 2; y++)
        for (let z = 0; z < 4; z++)
          world.set(x, y, z, block((x + y + z) % 2 === 0 ? 'stone' : 'dirt'));
    world.set(0, 0, 0, block('air'));
    return world;
  },
});
`,
  );
}

test('compiled/source CLI exposes per-command --help and plan help', async () => {
  const result = await runCli(['plan', '--help']).done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /bewright plan <building>/);
  assert.match(result.stdout, /--dry-run/);
});

test('CLI plan dry-run compiles a model without uploading and can write plan files', async (t) => {
  const base = await mkdtemp(join(REPO_ROOT, 'cache', 'plan-cli-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(base, { recursive: true });
  await createFixture(base);
  const outDir = join(base, 'out');
  const result = await runCli([
    'plan',
    'plan-fixture',
    '--content',
    base,
    '--origin',
    '10,20,30',
    '--since',
    'ignored',
  ]).done;
  // Unknown option must be rejected (strict CLI parsing).
  assert.notEqual(result.code, 0);

  const dry = await runCli([
    'plan',
    'plan-fixture',
    '--content',
    base,
    '--origin',
    '10,20,30',
    '--param',
    'width=2',
    '--seed',
    '9',
    '--task-id',
    'cli-plan-1',
    '--output',
    outDir,
    '--dry-run',
    '--json',
  ]).done;
  assert.equal(dry.code, 0, dry.stderr);
  const parsed = JSON.parse(dry.stdout) as {
    plan: { taskId: string; planDigest: string; worldBounds: unknown; seed: number };
    batches: unknown[];
    totalBlocks: number;
    outputFiles: string[];
  };
  assert.equal(parsed.plan.taskId, 'cli-plan-1');
  assert.match(parsed.plan.planDigest, /^[0-9a-f]{64}$/);
  assert.equal(parsed.plan.seed, 9);
  assert.ok(parsed.batches.length >= 1);
  assert.ok(parsed.totalBlocks > 0);
  assert.deepEqual(parsed.plan.worldBounds, { min: [10, 20, 30], max: [14, 22, 34] });
  const planFile = JSON.parse(await readFile(join(outDir, 'plan.json'), 'utf8'));
  assert.equal(planFile.planDigest, parsed.plan.planDigest);
  const batchFile = JSON.parse(await readFile(join(outDir, 'batch-0000.json'), 'utf8'));
  assert.equal(batchFile.taskId, 'cli-plan-1');
});

test('CLI plan uploads manifest and batches to the bridge and prints the task id before upload', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 3000 });
  t.after(() => handle.close());
  const base = await mkdtemp(join(REPO_ROOT, 'cache', 'plan-upload-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(base, { recursive: true });
  await createFixture(base);

  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/mc/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const messages: any[] = [];
  const seen = new Set<number>();
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', version: 1, session: 'cli-plan-session' }));
  const waitFor = async (predicate: (message: any) => boolean): Promise<any> => {
    const deadline = Date.now() + 3000;
    for (;;) {
      for (let i = 0; i < messages.length; i++) {
        if (seen.has(i)) continue;
        if (predicate(messages[i])) {
          seen.add(i);
          return messages[i];
        }
      }
      if (Date.now() > deadline) throw new Error('message timeout');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  await waitFor((message) => message?.type === 'ready');
  t.after(async () => {
    if (ws.readyState !== WebSocket.CLOSED) await new Promise<void>((resolve) => ws.once('close', () => resolve())).catch(() => undefined), ws.terminate();
  });

  const run = runCli(
    [
      'plan',
      'plan-fixture',
      '--content',
      base,
      '--origin',
      '0,0,0',
      '--task-id',
      'cli-upload-1',
      '--snapshot',
      '--overwrite',
      '--url',
      `${CONNECT_DEFAULT_BASE_URL.replace(/4100/, String(handle.port))}`,
      '--wait-ms',
      '0',
      '--json',
    ],
    { BEWRIGHT_TOKEN: TOKEN },
  );
  // Drive the fake Bedrock side until the CLI exits.
  const methods: string[] = [];
  let batches = 0;
  let planParams: any = undefined;
  for (;;) {
    const message = await waitFor((entry) => entry?.type === 'request').catch(() => undefined);
    if (!message) break;
    methods.push(message.method);
    if (message.method === 'plan') {
      planParams = message.params;
      batches = message.params.plan.batches.length;
      ws.send(
        JSON.stringify({
          type: 'response',
          id: message.id,
          ok: true,
          result: { id: message.params.plan.taskId, phase: 'validating' },
        }),
      );
    } else if (message.method === 'planBatch') {
      ws.send(
        JSON.stringify({
          type: 'response',
          id: message.id,
          ok: true,
          result: { id: message.params.id, phase: 'validating' },
        }),
      );
    }
  }
  const result = await run.done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /taskId cli-upload-1/);
  const output = JSON.parse(result.stdout) as { taskId: string; submitted: boolean; batches: unknown[] };
  assert.equal(output.taskId, 'cli-upload-1');
  assert.equal(output.submitted, true);
  assert.equal(methods[0], 'plan');
  assert.equal(batches > 1 ? methods.length : methods.length, 1 + batches);
  assert.ok(methods.slice(1).every((method) => method === 'planBatch'));
  assert.equal(planParams.snapshot, true);
  assert.equal(planParams.confirmOverwrite, true);
  assert.equal(result.stdout.includes(TOKEN), false);
  assert.equal(result.stderr.includes(TOKEN), false);
});
