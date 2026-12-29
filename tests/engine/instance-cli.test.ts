import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startConnectServer } from '../../src/connect/index.js';
import { cliSourceArgs } from './helpers/cli-runner.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const sleep = (ms: number) => new Promise((resolveValue) => setTimeout(resolveValue, ms));

async function openBds(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/mc/ws`, { headers: AUTH });
  const messages: any[] = [];
  const seen = new Set<number>();
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolveValue, reject) => {
    ws.once('open', resolveValue);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', version: 1, session: 'instance-cli-session' }));
  const deadline = Date.now() + 2000;
  while (!messages.some((message) => message?.type === 'ready')) {
    if (Date.now() > deadline) throw new Error('ready timeout');
    await sleep(5);
  }
  return {
    ws,
    messages,
    async nextRequest(timeoutMs = 100) {
      const deadlineAt = Date.now() + timeoutMs;
      for (;;) {
        for (let i = 0; i < messages.length; i++) {
          if (seen.has(i)) continue;
          if (messages[i]?.type === 'request') {
            seen.add(i);
            return messages[i] as { id: string; method: string; params: any };
          }
        }
        if (Date.now() > deadlineAt) throw new Error('request timeout');
        await sleep(5);
      }
    },
    reply(id: string, result: unknown) {
      ws.send(JSON.stringify({ type: 'response', id, ok: true, result }));
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolveValue) => {
        ws.once('close', () => resolveValue());
        ws.close();
      });
    },
  };
}

test('CLI query/demolish/restore/clear use authenticated bridge operations', async () => {
  // Use free port discovered by binding a temporary server? CLI needs concrete port; start server first.
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 3000 });
  const port = handle.port;
  handle.close();
  // A tiny helper that fixes the port: startConnectServer on a specific free port.
  async function run(args: string[], handler: (request: { method: string; params: any }, count: number) => unknown) {
    const server = await startConnectServer({ token: TOKEN, port, rpcTimeoutMs: 3000 });
    const bds = await openBds(server.port);
    const cli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
    const child = spawn(process.execPath, cliSourceArgs(cli, args), {
      cwd: REPO_ROOT,
      env: { ...process.env, BEWRIGHT_TOKEN: TOKEN },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    let exited = false;
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveDone) => {
      child.once('close', (code) => {
        exited = true;
        resolveDone({ code, stdout, stderr });
      });
    });
    const requests: Array<{ method: string; params: any }> = [];
    for (;;) {
      try {
        const request = await bds.nextRequest(80);
        requests.push({ method: request.method, params: request.params });
        bds.reply(request.id, handler(request, requests.length));
      } catch {
        if (exited) break;
      }
    }
    const result = await done;
    await bds.close();
    server.close();
    return { ...result, requests };
  }

  const instances = await run(['instances', '--port', String(port), '--json'], () => ({
    instances: [{ id: 'inst-1', status: 'complete', recorded: { cells: 2 }, snapshot: { state: 'complete' } }],
  }));
  assert.equal(instances.code, 0, instances.stderr);
  assert.deepEqual(instances.requests.map((r) => r.method), ['instances']);
  assert.equal(JSON.parse(instances.stdout).instances[0].id, 'inst-1');

  const one = await run(['instance', 'inst-1', '--port', String(port), '--json'], () => ({
    instance: {
      id: 'inst-1',
      status: 'complete',
      planDigest: 'digest',
      recorded: { cells: 2, confirmedCells: 2, unverifiedCells: 0, unknownCells: 0 },
      snapshot: { state: 'complete', cells: 2 },
    },
  }));
  assert.equal(one.code, 0, one.stderr);
  assert.deepEqual(one.requests[0], {
    method: 'instance',
    params: { id: 'inst-1' },
  });
  assert.equal(JSON.parse(one.stdout).instance.status, 'complete');

  const demolish = await run(
    [
      'demolish',
      'inst-1',
      '--port',
      String(port),
      '--replacement',
      '{"name":"minecraft:dirt","states":{}}',
      '--wait-ms',
      '1000',
      '--poll-ms',
      '10',
      '--json',
    ],
    (request) => {
      if (request.method === 'demolish') {
        assert.equal(request.params.id, 'inst-1');
        assert.deepEqual(request.params.replacement, { name: 'minecraft:dirt', states: {} });
        return { id: 'op-demo', kind: 'demolish', phase: 'writing' };
      }
      if (request.method === 'operation') {
        return {
          id: 'op-demo',
          kind: 'demolish',
          phase: 'done',
          result: { writtenCells: 2, skippedByReason: { modified: 0 } },
        };
      }
      throw new Error(`unexpected ${request.method}`);
    },
  );
  assert.equal(demolish.code, 0, demolish.stderr);
  assert.deepEqual(demolish.requests.map((r) => r.method), ['demolish', 'operation']);
  assert.equal(JSON.parse(demolish.stdout).operation.phase, 'done');

  const forceClear = await run(
    [
      'demolish',
      'inst-1',
      '--force-clear',
      '--confirm',
      '--port',
      String(port),
      '--wait-ms',
      '1000',
      '--poll-ms',
      '10',
      '--json',
    ],
    (request) => {
      if (request.method === 'demolish') {
        assert.equal(request.params.id, 'inst-1');
        assert.equal(request.params.forceClear, true);
        assert.equal(request.params.confirm, true);
        return { id: 'op-force', kind: 'force-clear', phase: 'done', result: { mode: 'force-clear' } };
      }
      throw new Error(`unexpected ${request.method}`);
    },
  );
  assert.equal(forceClear.code, 0, forceClear.stderr);
  assert.deepEqual(forceClear.requests.map((r) => r.method), ['demolish']);
  assert.match(forceClear.stderr, /额外内容/);
  assert.match(forceClear.stderr, /clear 权限/);
  assert.equal(JSON.parse(forceClear.stdout).operation.kind, 'force-clear');

  for (const badArgs of [
    ['demolish', 'inst-1', '--force-clear', '--port', String(port)],
    ['demolish', 'inst-1', '--force-clear', '--confirm', '--replacement', '{"name":"minecraft:air"}', '--port', String(port)],
    ['demolish', 'inst-1', '--confirm', '--port', String(port)],
  ]) {
    const bad = await run(badArgs, () => {
      throw new Error('invalid force-clear flags must be rejected before any bridge request');
    });
    assert.notEqual(bad.code, 0);
    assert.equal(bad.requests.length, 0, JSON.stringify(bad.requests));
  }

  const restore = await run(
    ['restore', 'inst-1', '--port', String(port), '--wait-ms', '1000', '--poll-ms', '10', '--json'],
    (request) => {
      if (request.method === 'restore') return { id: 'op-restore', kind: 'restore', phase: 'done' };
      throw new Error(`unexpected ${request.method}`);
    },
  );
  assert.equal(restore.code, 0, restore.stderr);
  assert.equal(JSON.parse(restore.stdout).operation.phase, 'done');

  const clear = await run(
    [
      'clear',
      '--min',
      '0,0,0',
      '--max',
      '3,1,2',
      '--confirm',
      '--port',
      String(port),
      '--wait-ms',
      '1000',
      '--poll-ms',
      '10',
      '--json',
    ],
    (request) => {
      if (request.method === 'clear') {
        assert.deepEqual(request.params, {
          box: { min: [0, 0, 0], max: [3, 1, 2] },
          confirm: true,
        });
        return { id: 'op-clear', kind: 'clear', phase: 'done', result: { writtenCells: 6 } };
      }
      throw new Error(`unexpected ${request.method}`);
    },
  );
  assert.equal(clear.code, 0, clear.stderr);
  assert.deepEqual(clear.requests.map((r) => r.method), ['clear']);
  assert.equal(JSON.parse(clear.stdout).operation.result.writtenCells, 6);

  const missingConfirm = await run(
    ['clear', '--min', '0,0,0', '--max', '3,1,2', '--port', String(port)],
    () => {
      throw new Error('CLI must reject clear without --confirm locally');
    },
  );
  assert.notEqual(missingConfirm.code, 0);
  assert.match(missingConfirm.stderr, /--confirm/);
});
