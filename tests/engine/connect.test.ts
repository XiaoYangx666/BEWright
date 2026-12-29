import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startConnectServer } from '../../src/connect/index.js';
import { startLivePreview } from '../../src/cli/render/live.js';
import { previewCommand } from '../../src/cli/commands/preview.js';
import type { SnapshotRequest } from '../../src/cli/render/prepare.js';
import { cliSourceArgs } from './helpers/cli-runner.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const AUTH = { Authorization: `Bearer ${TOKEN}` };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, read: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
}

type BdsConnection = Readonly<{
  ws: WebSocket;
  messages: unknown[];
  next(predicate: (message: any) => boolean, timeoutMs?: number): Promise<any>;
  send(message: unknown): void;
  reply(request: { id: string }, result: unknown): void;
  replyError(request: { id: string }, code: string, message: string): void;
  close(): Promise<void>;
}>;

async function openBds(port: number, session = 'session-1', headers: Record<string, string> = {}): Promise<BdsConnection> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/mc/ws`, {
    headers: { ...AUTH, ...headers },
  });
  const messages: unknown[] = [];
  const seen = new Set<number>();
  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()));
    } catch {
      messages.push({ invalid: true });
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const client: BdsConnection = {
    ws,
    messages,
    async next(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        for (let i = 0; i < messages.length; i++) {
          if (seen.has(i)) continue;
          const message = messages[i] as any;
          if (predicate(message)) {
            seen.add(i);
            return message;
          }
        }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for WebSocket message');
        await sleep(5);
      }
    },
    send(message) {
      ws.send(JSON.stringify(message));
    },
    reply(request, result) {
      ws.send(JSON.stringify({ type: 'response', id: request.id, ok: true, result }));
    },
    replyError(request, code, message) {
      ws.send(JSON.stringify({ type: 'response', id: request.id, ok: false, error: { code, message } }));
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
  client.send({ type: 'hello', version: 1, session });
  const ready = await client.next((message) => message?.type === 'ready');
  assert.deepEqual(ready, { type: 'ready', version: 1 });
  return client;
}

async function rejectedUpgradeStatus(
  port: number,
  options: { token?: string; origin?: string; path?: string } = {},
): Promise<number> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.origin !== undefined) headers.Origin = options.origin;
  return await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? '/mc/ws'}`, { headers });
    ws.once('unexpected-response', (_request, response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      ws.terminate();
      resolve(status);
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error('WebSocket unexpectedly opened'));
    });
    ws.once('error', () => {
      // unexpected-response carries the status; other errors reject timeout below
    });
    setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for upgrade rejection'));
    }, 3000).unref?.();
  });
}

async function errorBody(response: Response) {
  return (await response.json()) as { error: { code: string; message: string } };
}

type SegmentedPost = Readonly<{
  req: ClientRequest;
  response: Promise<{ status: number; text: string; json: any }>;
  finish(): void;
}>;

function startSegmentedPost(port: number, path: string, body: string): SegmentedPost {
  const payload = Buffer.from(body, 'utf8');
  const cut = Math.max(1, Math.floor(payload.length / 2));
  let req!: ClientRequest;
  const response = new Promise<{ status: number; text: string; json: any }>((resolve, reject) => {
    req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          ...AUTH,
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
  });
  req.write(payload.subarray(0, cut));
  return {
    req,
    response,
    finish() {
      req.end(payload.subarray(cut));
    },
  };
}

function rawUpgrade(port: number, request: string, destroyAfterWrite = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () => {
      socket.write(request, () => {
        if (destroyAfterWrite) socket.destroy();
      });
    });
    let data = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Timed out waiting for raw upgrade response'));
    }, 3000);
    timer.unref?.();
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(data);
    });
    socket.on('error', (error) => {
      if (destroyAfterWrite && data.length === 0) {
        clearTimeout(timer);
        resolve(data);
      } else {
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

test('connect bridge enforces auth/origin, proxies routes, handles reconnect and reports local status', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 2000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;

  let response = await fetch(`${base}/mc/status`);
  assert.equal(response.status, 401);
  assert.equal((await errorBody(response)).error.code, 'UNAUTHORIZED');

  response = await fetch(`${base}/mc/status`, { headers: { Authorization: 'Bearer wrong-token-wrong-token-wrong' } });
  assert.equal(response.status, 401);

  response = await fetch(`${base}/mc/status`, { headers: AUTH });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connected: false, session: null });

  response = await fetch(`${base}/mc/status`, {
    headers: { ...AUTH, Origin: 'https://evil.example' },
  });
  assert.equal(response.status, 403);
  assert.equal((await errorBody(response)).error.code, 'FORBIDDEN');

  response = await fetch(`${base}/mc/status`, {
    headers: { ...AUTH, Origin: `http://127.0.0.1:${handle.port}` },
  });
  assert.equal(response.status, 200);

  response = await fetch(`${base}/mc/players`, { headers: AUTH });
  assert.equal(response.status, 503);
  assert.equal((await errorBody(response)).error.code, 'UNLOADED');

  assert.equal(await rejectedUpgradeStatus(handle.port, { path: '/mc/ws' }), 401);
  assert.equal(await rejectedUpgradeStatus(handle.port, { token: 'x'.repeat(32) }), 401);
  assert.equal(
    await rejectedUpgradeStatus(handle.port, { token: TOKEN, origin: 'https://evil.example' }),
    403,
  );

  const bds = await openBds(handle.port);
  assert.deepEqual((await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json())) as unknown, {
    connected: true,
    session: 'session-1',
  });
  assert.equal(await rejectedUpgradeStatus(handle.port, { token: TOKEN }), 409);

  // players
  const playersPromise = fetch(`${base}/mc/players`, { headers: AUTH });
  const playersRequest = await bds.next((message) => message?.type === 'request');
  assert.equal(typeof playersRequest.id, 'string');
  assert.equal(playersRequest.method, 'players');
  assert.deepEqual(playersRequest.params, {});
  bds.reply(playersRequest, { players: ['Alex'] });
  response = await playersPromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { players: ['Alex'] });

  // inspect
  const inspectParams = { dimension: 'overworld', min: [1, 2, 3], max: [4, 5, 6] };
  const inspectPromise = fetch(`${base}/mc/inspect`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(inspectParams),
  });
  const inspectRequest = await bds.next((message) => message?.type === 'request');
  assert.equal(inspectRequest.method, 'inspect');
  assert.deepEqual(inspectRequest.params, inspectParams);
  bds.replyError(inspectRequest, 'UNLOADED', 'chunk not loaded');
  response = await inspectPromise;
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'UNLOADED', message: 'chunk not loaded' } });

  // build
  const buildParams = {
    id: 'build-1',
    program: '{"version":1}',
    origin: { x: 10, y: 20, z: -30 },
    dimension: 'overworld',
    params: { seed: 7 },
  };
  const buildPromise = fetch(`${base}/mc/build`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildParams),
  });
  const buildRequest = await bds.next((message) => message?.type === 'request');
  assert.equal(buildRequest.method, 'build');
  assert.deepEqual(buildRequest.params, buildParams);
  bds.reply(buildRequest, { jobId: 'build-1', status: 'queued' });
  response = await buildPromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jobId: 'build-1', status: 'queued' });

  // job + cancel
  const jobPromise = fetch(`${base}/mc/jobs/build-1`, { headers: AUTH });
  const jobRequest = await bds.next((message) => message?.type === 'request');
  assert.equal(jobRequest.method, 'job');
  assert.deepEqual(jobRequest.params, { id: 'build-1' });
  bds.reply(jobRequest, { id: 'build-1', status: 'running' });
  response = await jobPromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'build-1', status: 'running' });

  const cancelPromise = fetch(`${base}/mc/jobs/build-1`, { method: 'DELETE', headers: AUTH });
  const cancelRequest = await bds.next((message) => message?.type === 'request');
  assert.equal(cancelRequest.method, 'cancel');
  assert.deepEqual(cancelRequest.params, { id: 'build-1' });
  bds.reply(cancelRequest, { id: 'build-1', cancelled: true });
  response = await cancelPromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'build-1', cancelled: true });

  // local validation and unknown routes do not reach BDS
  response = await fetch(`${base}/mc/inspect`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dimension: 'nether', min: [0, 0, 0], max: [1, 1, 1] }),
  });
  assert.equal(response.status, 400);
  assert.equal((await errorBody(response)).error.code, 'INVALID');
  response = await fetch(`${base}/mc/inspect`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(response.status, 400);
  response = await fetch(`${base}/mc/build`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...buildParams, origin: { x: 0.5, y: 0, z: 0 } }),
  });
  assert.equal(response.status, 400);
  response = await fetch(`${base}/mc/unknown`, { headers: AUTH });
  assert.equal(response.status, 404);
  assert.equal((await errorBody(response)).error.code, 'NOT_FOUND');
  response = await fetch(`${base}/mc/players`, { method: 'POST', headers: AUTH });
  assert.equal(response.status, 405);

  const oversized = await fetch(`${base}/mc/inspect`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dimension: 'overworld', min: [0, 0, 0], max: [1, 1, 1], pad: 'x'.repeat(128 * 1024) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await errorBody(oversized)).error.code, 'INVALID');

  // disconnect clears state and pending requests, then reconnect works
  const hanging = fetch(`${base}/mc/players`, { headers: AUTH });
  await bds.next((message) => message?.type === 'request');
  await bds.close();
  assert.equal((await hanging).status, 503);
  const deadline = Date.now() + 2000;
  let afterClose: any;
  do {
    afterClose = await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json());
    if (afterClose.connected === false) break;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.deepEqual(afterClose, { connected: false, session: null });

  const reconnected = await openBds(handle.port, 'session-2');
  assert.deepEqual((await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json())) as unknown, {
    connected: true,
    session: 'session-2',
  });
  await reconnected.close();
});


test('connect bridge rejects invalid hello, binary frames and oversized frames', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, handshakeTimeoutMs: 80 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;

  const badHello = new WebSocket(`ws://127.0.0.1:${handle.port}/mc/ws`, { headers: AUTH });
  await new Promise<void>((resolve, reject) => {
    badHello.once('open', resolve);
    badHello.once('error', reject);
  });
  const badClosed = new Promise<number>((resolve) => badHello.once('close', (code) => resolve(code)));
  badHello.send(JSON.stringify({ type: 'hello', version: 2, session: 'bad' }));
  assert.equal(await badClosed, 1008);

  const silent = new WebSocket(`ws://127.0.0.1:${handle.port}/mc/ws`, { headers: AUTH });
  await new Promise<void>((resolve, reject) => {
    silent.once('open', resolve);
    silent.once('error', reject);
  });
  const silentClosed = new Promise<number>((resolve) => silent.once('close', (code) => resolve(code)));
  assert.equal(await silentClosed, 1008);
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: false,
    session: null,
  });

  const bds = await openBds(handle.port);
  const binaryClosed = new Promise<number>((resolve) => bds.ws.once('close', (code) => resolve(code)));
  bds.ws.send(Buffer.from([1, 2, 3]), { binary: true });
  assert.equal(await binaryClosed, 1003);
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: false,
    session: null,
  });

  const oversized = await openBds(handle.port);
  const oversizeClosed = new Promise<number>((resolve) => oversized.ws.once('close', (code) => resolve(code)));
  oversized.ws.send('x'.repeat(1024 * 1024 + 100));
  assert.equal(await oversizeClosed, 1009);
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: false,
    session: null,
  });
});

test('connect bridge enforces RPC timeout and finite in-flight requests', async (t) => {
  const handle = await startConnectServer({
    token: TOKEN,
    port: 0,
    rpcTimeoutMs: 120,
    maxInFlight: 1,
    handshakeTimeoutMs: 500,
  });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;
  const bds = await openBds(handle.port);

  const first = fetch(`${base}/mc/players`, { headers: AUTH });
  const request = await bds.next((message) => message?.type === 'request');
  const second = await fetch(`${base}/mc/players`, { headers: AUTH });
  assert.equal(second.status, 503);
  assert.equal((await errorBody(second)).error.code, 'BUSY');

  const firstResponse = await first;
  assert.equal(firstResponse.status, 504);
  assert.equal((await errorBody(firstResponse)).error.code, 'TIMEOUT');

  const retry = fetch(`${base}/mc/players`, { headers: AUTH });
  const retryRequest = await bds.next((message) => message?.type === 'request' && message.id !== request.id);
  bds.reply(retryRequest, { players: [] });
  const retryResponse = await retry;
  assert.equal(retryResponse.status, 200);
  assert.deepEqual(await retryResponse.json(), { players: [] });
  await bds.close();
});

test('connect CLI starts on 127.0.0.1 with env token and exits cleanly on SIGTERM', { timeout: 15_000 }, async (t) => {
  const cli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
  const child = spawn(process.execPath, cliSourceArgs(cli, ['connect', '--port', '0']), {
    env: { ...process.env, BEWRIGHT_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });
  const port = await waitFor(
    'connect CLI port',
    () => {
      const match = /Connect bridge: http:\/\/127\.0\.0\.1:(\d+)\/mc\//.exec(stdout);
      return match ? Number(match[1]) : undefined;
    },
    8000,
  );
  const response = await fetch(`http://127.0.0.1:${port}/mc/status`, { headers: AUTH });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connected: false, session: null });
  assert.ok(!stdout.includes(TOKEN));
  assert.ok(!stderr.includes(TOKEN));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/mc/status`, { headers: AUTH }));
});

test('failed WebSocket upgrades release reservations and abrupt disconnects clean up for reconnect', async (t) => {
  const handle = await startConnectServer({
    token: TOKEN,
    port: 0,
    handshakeTimeoutMs: 500,
    rpcTimeoutMs: 500,
    upgradeTimeoutMs: 80,
  });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;

  const malformed =
    `GET /mc/ws HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\n` +
    `Authorization: Bearer ${TOKEN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
  const malformedResponse = await rawUpgrade(handle.port, malformed);
  assert.match(malformedResponse, /HTTP\/1\.1 400/);

  // The failed upgrade must not leave the connection reservation occupied.
  const first = await openBds(handle.port, 'after-malformed');
  const hanging = fetch(`${base}/mc/players`, { headers: AUTH });
  await first.next((message) => message?.type === 'request');
  first.ws.terminate();
  const hangingResponse = await hanging;
  assert.equal(hangingResponse.status, 503);
  assert.equal((await errorBody(hangingResponse)).error.code, 'UNLOADED');

  const deadline = Date.now() + 2000;
  let current: any;
  do {
    current = await fetch(`${base}/mc/status`, { headers: AUTH }).then((response) => response.json());
    if (current.connected === false) break;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.deepEqual(current, { connected: false, session: null });

  // An aborted raw socket during upgrade also releases its reservation.
  const aborted = await rawUpgrade(handle.port, malformed, true);
  assert.ok(typeof aborted === 'string');
  await sleep(30);

  const second = await openBds(handle.port, 'after-abort');
  const players = fetch(`${base}/mc/players`, { headers: AUTH });
  const request = await second.next((message) => message?.type === 'request');
  second.reply(request, { players: ['new-session'] });
  assert.deepEqual(await (await players).json(), { players: ['new-session'] });
  await second.close();
});

test('closing the controller reports disconnected immediately and rejects pending work and upgrades', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 1000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;
  const bds = await openBds(handle.port, 'closing-session');
  const pending = fetch(`${base}/mc/players`, { headers: AUTH });
  await bds.next((message) => message?.type === 'request');
  handle.controller.close();
  assert.deepEqual(handle.controller.status(), { connected: false, session: null });
  const pendingResponse = await pending;
  assert.equal(pendingResponse.status, 503);
  assert.equal((await errorBody(pendingResponse)).error.code, 'UNLOADED');
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: false,
    session: null,
  });
  assert.equal(await rejectedUpgradeStatus(handle.port, { token: TOKEN }), 503);
  handle.close();
});

async function waitConnectState(base: string, connected: boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = (await fetch(`${base}/mc/status`, { headers: AUTH }).then((response) => response.json())) as {
      connected: boolean;
    };
    if (status.connected === connected) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for connected=${connected}`);
    await sleep(10);
  }
}

test('segmented uploads never forward after the handshaked socket changes or was not ready', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 1000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;
  const cases = [
    {
      path: '/mc/inspect',
      body: JSON.stringify({ dimension: 'overworld', min: [0, 0, 0], max: [2, 2, 2] }),
    },
    {
      path: '/mc/build',
      body: JSON.stringify({
        id: 'build-switch',
        program: '{"version":1}',
        origin: { x: 1, y: 2, z: 3 },
        dimension: 'overworld',
      }),
    },
  ];

  for (const [index, item] of cases.entries()) {
    const old = await openBds(handle.port, `old-${index}`);
    const upload = startSegmentedPost(handle.port, item.path, item.body);
    await sleep(50);
    old.ws.terminate();
    await waitConnectState(base, false);
    const next = await openBds(handle.port, `new-${index}`);
    upload.finish();
    const result = await upload.response;
    assert.equal(result.status, 503, `${item.path} status`);
    assert.equal(result.json?.error?.code, 'UNLOADED', `${item.path} error code`);
    await sleep(40);
    assert.equal(
      next.messages.some((message: any) => message?.type === 'request'),
      false,
      `${item.path} must not forward to the replacement connection`,
    );
    await next.close();
    await waitConnectState(base, false);
  }

  // Invalid JSON still returns 400 even if the connection changes mid-upload.
  const old = await openBds(handle.port, 'invalid-old');
  const invalidUpload = startSegmentedPost(handle.port, '/mc/inspect', '{"broken":');
  await sleep(50);
  old.ws.terminate();
  await waitConnectState(base, false);
  const replacement = await openBds(handle.port, 'invalid-new');
  invalidUpload.finish();
  const invalidResult = await invalidUpload.response;
  assert.equal(invalidResult.status, 400);
  assert.equal(invalidResult.json?.error?.code, 'INVALID');
  await sleep(30);
  assert.equal(
    replacement.messages.some((message: any) => message?.type === 'request'),
    false,
  );
  await replacement.close();
  await waitConnectState(base, false);

  // A request that started before handshake cannot start forwarding after a later connection.
  const notReadyUpload = startSegmentedPost(
    handle.port,
    '/mc/inspect',
    JSON.stringify({ dimension: 'overworld', min: [0, 0, 0], max: [1, 1, 1] }),
  );
  await sleep(50);
  const late = await openBds(handle.port, 'late-connection');
  notReadyUpload.finish();
  const notReadyResult = await notReadyUpload.response;
  assert.equal(notReadyResult.status, 503);
  assert.equal(notReadyResult.json?.error?.code, 'UNLOADED');
  await sleep(30);
  assert.equal(
    late.messages.some((message: any) => message?.type === 'request'),
    false,
  );
  await late.close();
});

test('invalid request URLs are rejected with 400 without an unhandled rejection', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0 });
  t.after(() => handle.close());
  const fakeResponse = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status: 0,
    body: '',
    writeHead(status: number) {
      this.status = status;
      this.headersSent = true;
      return this;
    },
    end(body?: string) {
      this.body = body ?? '';
      this.writableEnded = true;
    },
  };
  const handled = await handle.controller.handleRequest(
    { url: 'http://[', headers: {}, method: 'GET', socket: {} } as any,
    fakeResponse as any,
  );
  assert.equal(handled, true);
  assert.equal(fakeResponse.status, 400);
  assert.equal(JSON.parse(fakeResponse.body).error.code, 'INVALID');

  const raw = await rawUpgrade(
    handle.port,
    `GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(raw, /HTTP\/1\.1 400/);
});

test('preview --watch/--agent reuses the same HTTP server for /mc/ and closes both', { timeout: 120_000 }, async (t) => {
  const parent = join('cache');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'connect-preview-'));
  await mkdir(join(root, 'connect-fixture'), { recursive: true });
  await writeFile(
    join(root, 'connect-fixture', 'blockwright.building.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'connect-fixture',
      name: 'Connect Fixture',
      entry: './building.mjs',
    }),
  );
  await writeFile(
    join(root, 'connect-fixture', 'building.mjs'),
    `import {defineBuilding,Structure,block} from 'bewright';
if (process.env.BEWRIGHT_TOKEN) throw new Error('BEWRIGHT_TOKEN leaked into preview worker');
if (process.env.BEWRIGHT_CONNECT_ENV_KEEP !== 'yes') throw new Error('existing preview worker env was not preserved');
export default defineBuilding({id:'connect-fixture',name:'Connect Fixture',bounds:{min:[0,0,0],max:[4,4,4]},build(){const s=new Structure();s.set(1,0,1,block('stone'));return s;}});`,
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const request: SnapshotRequest = {
    id: 'connect-fixture',
    content: { roots: [root] },
    params: {},
    name: 'preview',
    camera: 'iso',
    options: {},
    cli: {
      styleName: 'natural',
      noRender: false,
      width: 256,
      height: 192,
      light: false,
      ambient: 0.18,
      exposure: 1,
      curve: 1.45,
      day: 1,
    },
  };
  const previous = process.env.BEWRIGHT_TOKEN;
  const previousKeep = process.env.BEWRIGHT_CONNECT_ENV_KEEP;
  process.env.BEWRIGHT_TOKEN = TOKEN;
  process.env.BEWRIGHT_CONNECT_ENV_KEEP = 'yes';
  t.after(() => {
    if (previous === undefined) delete process.env.BEWRIGHT_TOKEN;
    else process.env.BEWRIGHT_TOKEN = previous;
    if (previousKeep === undefined) delete process.env.BEWRIGHT_CONNECT_ENV_KEEP;
    else process.env.BEWRIGHT_CONNECT_ENV_KEEP = previousKeep;
  });
  const { close, server } = await startLivePreview({
    request,
    root,
    port: 0,
    watchPaths: [],
    agent: true,
    connect: true,
  });
  t.after(() => close());
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  // Existing preview API remains unauthenticated and unchanged.
  let previewState: { status: string; error?: string; agent?: boolean } = { status: 'building' };
  const deadline = Date.now() + 60_000;
  do {
    const state = await fetch(`${base}/state`);
    assert.equal(state.status, 200);
    previewState = (await state.json()) as { status: string; error?: string; agent?: boolean };
    if (previewState.status === 'error') throw new Error(previewState.error ?? 'preview failed');
    if (previewState.status === 'ready') break;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.equal(previewState.status, 'ready');
  assert.equal(previewState.agent, true);

  // /mc/ is served by the same HTTP server and port.
  assert.equal((await fetch(`${base}/mc/status`)).status, 401);
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: false,
    session: null,
  });
  const bds = await openBds(port, 'preview-session');
  assert.deepEqual(await fetch(`${base}/mc/status`, { headers: AUTH }).then((r) => r.json()), {
    connected: true,
    session: 'preview-session',
  });
  const players = fetch(`${base}/mc/players`, { headers: AUTH });
  const requestFrame = await bds.next((message) => message?.type === 'request');
  bds.reply(requestFrame, { players: ['PreviewPlayer'] });
  assert.deepEqual(await (await players).json(), { players: ['PreviewPlayer'] });
  assert.equal((await fetch(`${base}/state`)).status, 200);

  const closedWs = new Promise<void>((resolve) => bds.ws.once('close', () => resolve()));
  close();
  await closedWs;
  await assert.rejects(() => fetch(`${base}/mc/status`, { headers: AUTH }));
});

test('preview --connect requires --watch or --agent', async () => {
  await assert.rejects(() => previewCommand(['demo-arch', '--connect']), /requires --watch or --agent/);
});
