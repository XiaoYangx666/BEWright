import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import {
  cancelOperation,
  clearArea,
  demolishInstance,
  getInstance,
  getOperation,
  listInstances,
  restoreInstance,
  startConnectServer,
  submitBuildPlan,
  waitForOperation,
} from '../../src/connect/index.js';
import { AIR, Structure, block, compileBuildPlan, type BuildPlan, type BuildPlanBatch } from '../../src/core/index.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openBds(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/mc/ws`, { headers: AUTH });
  const messages: any[] = [];
  const seen = new Set<number>();
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', version: 1, session: 'instance-session' }));
  const deadline = Date.now() + 2000;
  while (!messages.some((message) => message?.type === 'ready')) {
    if (Date.now() > deadline) throw new Error('ready timeout');
    await sleep(5);
  }
  return {
    ws,
    messages,
    async nextRequest(timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        for (let i = 0; i < messages.length; i++) {
          if (seen.has(i)) continue;
          if (messages[i]?.type === 'request') {
            seen.add(i);
            return messages[i];
          }
        }
        if (Date.now() > deadline) throw new Error('request timeout');
        await sleep(5);
      }
    },
    reply(id: string, result: unknown) {
      ws.send(JSON.stringify({ type: 'response', id, ok: true, result }));
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

function makePlan(taskId: string) {
  const world = new Structure();
  world.set(0, 0, 0, block('stone'));
  world.set(1, 0, 0, AIR);
  const compiled = compileBuildPlan(world, {
    taskId,
    source: { id: 'bridge-instance-fixture' },
    declaredBounds: { min: [0, 0, 0], max: [2, 1, 1] },
    origin: [4, 5, 6],
    maxBatchBytes: 100000,
  });
  return { plan: compiled.plan as BuildPlan, batches: [...compiled.batches] as BuildPlanBatch[] };
}

test('connect bridge exposes authenticated instance query/demolish/restore/clear/operation routes', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 2000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}/mc`;
  const bds = await openBds(handle.port);
  t.after(() => bds.close());

  const listing = listInstances({ baseUrl: base, token: TOKEN });
  const listRequest = await bds.nextRequest();
  assert.equal(listRequest.method, 'instances');
  assert.deepEqual(listRequest.params, {});
  bds.reply(listRequest.id, {
    instances: [{ id: 'inst-1', status: 'complete', recorded: { cells: 2 }, snapshot: { state: 'complete' } }],
  });
  const listed = await listing;
  assert.equal(listed.instances.length, 1);

  const instancePromise = getInstance({ baseUrl: base, token: TOKEN, id: 'inst-1' });
  const instanceRequest = await bds.nextRequest();
  assert.equal(instanceRequest.method, 'instance');
  assert.deepEqual(instanceRequest.params, { id: 'inst-1' });
  bds.reply(instanceRequest.id, { instance: { id: 'inst-1', status: 'complete' } });
  assert.equal(((await instancePromise).instance as any).id, 'inst-1');

  const demolishPromise = demolishInstance({
    baseUrl: base,
    token: TOKEN,
    id: 'inst-1',
    replacement: { name: 'minecraft:dirt', states: {} },
    operationId: 'op-demo',
  });
  const demolishRequest = await bds.nextRequest();
  assert.equal(demolishRequest.method, 'demolish');
  assert.deepEqual(demolishRequest.params, {
    id: 'inst-1',
    replacement: { name: 'minecraft:dirt', states: {} },
    operationId: 'op-demo',
  });
  bds.reply(demolishRequest.id, { id: 'op-demo', kind: 'demolish', phase: 'writing' });

  const forceClearPromise = demolishInstance({
    baseUrl: base,
    token: TOKEN,
    id: 'inst-1',
    forceClear: true,
    confirm: true,
    operationId: 'op-force',
  });
  const forceClearRequest = await bds.nextRequest();
  assert.equal(forceClearRequest.method, 'demolish');
  assert.deepEqual(forceClearRequest.params, {
    id: 'inst-1',
    forceClear: true,
    confirm: true,
    operationId: 'op-force',
  });
  bds.reply(forceClearRequest.id, { id: 'op-force', kind: 'force-clear', phase: 'done' });
  assert.equal((await forceClearPromise).kind, 'force-clear');
  const demolish = await demolishPromise;
  assert.equal(demolish.id, 'op-demo');

  const waitPromise = waitForOperation({
    baseUrl: base,
    token: TOKEN,
    operationId: 'op-demo',
    waitMs: 2000,
    pollMs: 10,
  });
  const poll1 = await bds.nextRequest();
  assert.equal(poll1.method, 'operation');
  assert.deepEqual(poll1.params, { id: 'op-demo' });
  bds.reply(poll1.id, { id: 'op-demo', kind: 'demolish', phase: 'writing', progress: { writtenCells: 1 } });
  const poll2 = await bds.nextRequest();
  assert.equal(poll2.method, 'operation');
  bds.reply(poll2.id, {
    id: 'op-demo',
    kind: 'demolish',
    phase: 'done',
    result: { writtenCells: 2, skippedByReason: {} },
  });
  const waited = await waitPromise;
  assert.equal(waited.terminal, true);
  assert.equal(waited.operation.phase, 'done');

  const cancelPromise = cancelOperation({ baseUrl: base, token: TOKEN, operationId: 'op-demo' });
  const cancelRequest = await bds.nextRequest();
  assert.equal(cancelRequest.method, 'cancelOperation');
  assert.deepEqual(cancelRequest.params, { id: 'op-demo' });
  bds.reply(cancelRequest.id, { id: 'op-demo', kind: 'demolish', phase: 'cancelled' });
  assert.equal((await cancelPromise).phase, 'cancelled');

  const restorePromise = restoreInstance({ baseUrl: base, token: TOKEN, id: 'inst-1' });
  const restoreRequest = await bds.nextRequest();
  assert.equal(restoreRequest.method, 'restore');
  assert.deepEqual(restoreRequest.params, { id: 'inst-1' });
  bds.reply(restoreRequest.id, { id: 'op-restore', kind: 'restore', phase: 'done' });
  assert.equal((await restorePromise).phase, 'done');

  const clearPromise = clearArea({
    baseUrl: base,
    token: TOKEN,
    box: { min: [0, 0, 0], max: [2, 1, 2] },
    confirm: true,
  });
  const clearRequest = await bds.nextRequest();
  assert.equal(clearRequest.method, 'clear');
  assert.deepEqual(clearRequest.params, { box: { min: [0, 0, 0], max: [2, 1, 2] }, confirm: true });
  bds.reply(clearRequest.id, { id: 'op-clear', kind: 'clear', phase: 'done', result: { writtenCells: 4 } });
  assert.equal((await clearPromise).kind, 'clear');

  const directOperation = getOperation({ baseUrl: base, token: TOKEN, operationId: 'op-clear' });
  const opRequest = await bds.nextRequest();
  assert.equal(opRequest.method, 'operation');
  bds.reply(opRequest.id, { id: 'op-clear', kind: 'clear', phase: 'done' });
  assert.equal((await directOperation).kind, 'clear');
});

test('connect bridge forwards plan snapshot/overwrite options and validates instance routes locally', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 2000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}/mc`;
  const bds = await openBds(handle.port);
  t.after(() => bds.close());
  const { plan, batches } = makePlan('bridge-plan-snapshot');

  const submitPromise = submitBuildPlan({
    baseUrl: base,
    token: TOKEN,
    plan,
    batches,
    snapshot: true,
    confirmOverwrite: true,
  });
  const planRequest = await bds.nextRequest();
  assert.equal(planRequest.method, 'plan');
  assert.deepEqual(planRequest.params, { plan, snapshot: true, confirmOverwrite: true });
  bds.reply(planRequest.id, { id: plan.taskId, phase: 'validating' });
  for (let count = 0; count < batches.length; count++) {
    const batchRequest = await bds.nextRequest();
    assert.equal(batchRequest.method, 'planBatch');
    bds.reply(batchRequest.id, { id: plan.taskId, phase: 'validating' });
  }
  await submitPromise;

  const before = bds.messages.filter((message) => message?.type === 'request').length;
  const raw = async (path: string, init: RequestInit) => {
    const response = await fetch(`${base.replace(/\/mc$/, '')}${path}`, init);
    return { status: response.status, body: (await response.json()) as any };
  };
  let result = await raw('/mc/clear', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ box: { min: [0, 0, 0], max: [0, 1, 1] }, confirm: true }),
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'INVALID');
  result = await raw('/mc/clear', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ box: { min: [0, 0, 0], max: [1, 1, 1] }, confirm: 'yes' }),
  });
  assert.equal(result.status, 400);
  result = await raw('/mc/instances/bad%20id/demolish', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(result.status, 400);
  result = await raw('/mc/instances/inst-1/demolish', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ unknown: true }),
  });
  assert.equal(result.status, 400);
  result = await raw('/mc/instances/inst-1/demolish', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceClear: 'yes', confirm: true }),
  });
  assert.equal(result.status, 400);
  result = await raw('/mc/instances/inst-1/demolish', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceClear: true, confirm: 'yes' }),
  });
  assert.equal(result.status, 400);
  result = await raw('/mc/instances', { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(result.status, 401);
  result = await raw('/mc/implementations', { headers: AUTH });
  assert.equal(result.status, 404);
  const after = bds.messages.filter((message) => message?.type === 'request').length;
  assert.equal(after, before, 'invalid instance requests must not be forwarded to Bedrock');
});
