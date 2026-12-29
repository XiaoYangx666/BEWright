import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startConnectServer, submitBuildPlan, waitForBuildPlanJob } from '../../src/connect/index.js';
import { compileBuildPlan, AIR, Structure, block } from '../../src/core/index.js';
import type { BuildPlan, BuildPlanBatch } from '../../src/core/index.js';

const TOKEN = '0123456789abcdef0123456789abcdef';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makePlan(taskId = 'bridge-plan-1') {
  const world = new Structure();
  for (let x = 0; x < 4; x++)
    for (let z = 0; z < 4; z++) world.set(x, 0, z, block((x + z) % 2 === 0 ? 'stone' : 'dirt'));
  world.set(0, 0, 0, AIR);
  const compiled = compileBuildPlan(world, {
    taskId,
    source: { id: 'bridge-fixture' },
    declaredBounds: { min: [0, 0, 0], max: [4, 1, 4] },
    origin: [1, 2, 3],
    maxBatchBytes: 300,
  });
  return { plan: compiled.plan as BuildPlan, batches: [...compiled.batches] as BuildPlanBatch[] };
}

async function openBds(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/mc/ws`, { headers: AUTH });
  const messages: any[] = [];
  const seen = new Set<number>();
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', version: 1, session: 'plan-session' }));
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
    replyError(id: string, code: string, message: string) {
      ws.send(JSON.stringify({ type: 'response', id, ok: false, error: { code, message } }));
    },
    requestCount() {
      return messages.filter((message) => message?.type === 'request').length;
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

test('connect bridge forwards plan manifest/batch routes and validates locally', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 2000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}/mc`;
  const bds = await openBds(handle.port);
  t.after(() => bds.close());
  const { plan, batches } = makePlan('route-plan');
  assert.ok(batches.length > 1);

  const manifestPromise = fetch(`${base}/plans`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(plan),
  });
  const manifestRequest = await bds.nextRequest();
  assert.equal(manifestRequest.method, 'plan');
  assert.deepEqual(manifestRequest.params, { plan });
  bds.reply(manifestRequest.id, { id: plan.taskId, phase: 'validating', upload: { totalBatches: batches.length, receivedBatches: 0, cachedBytes: 0 } });
  const manifestResponse = await manifestPromise;
  assert.equal(manifestResponse.status, 200);
  assert.equal(((await manifestResponse.json()) as any).id, 'route-plan');

  const batchPromise = fetch(`${base}/plans/${encodeURIComponent(plan.taskId)}/batches/0`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(batches[0]),
  });
  const batchRequest = await bds.nextRequest();
  assert.equal(batchRequest.method, 'planBatch');
  assert.deepEqual(batchRequest.params, { id: plan.taskId, index: 0, batch: batches[0] });
  bds.reply(batchRequest.id, { id: plan.taskId, phase: 'validating' });
  assert.equal((await batchPromise).status, 200);

  const queryPromise = fetch(`${base}/plans/${encodeURIComponent(plan.taskId)}`, { headers: AUTH });
  const queryRequest = await bds.nextRequest();
  assert.equal(queryRequest.method, 'job');
  assert.deepEqual(queryRequest.params, { id: plan.taskId });
  bds.reply(queryRequest.id, { id: plan.taskId, phase: 'done' });
  assert.equal((await queryPromise).status, 200);

  // Local validation rejects malformed manifest/batch without forwarding.
  const before = bds.requestCount();
  const tamperedPlan = { ...plan, planDigest: '0'.repeat(64) };
  let response = await fetch(`${base}/plans`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(tamperedPlan),
  });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as any).error.code, 'INVALID');

  const badBatch = { ...batches[0], index: 999 };
  response = await fetch(`${base}/plans/${encodeURIComponent(plan.taskId)}/batches/0`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(badBatch),
  });
  assert.equal(response.status, 400);
  response = await fetch(`${base}/plans/${encodeURIComponent(plan.taskId)}/batches/not-a-number`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(batches[0]),
  });
  assert.equal(response.status, 400);
  assert.equal(bds.requestCount(), before);

  // Auth and oversized body remain enforced on the new routes.
  response = await fetch(`${base}/plans`, { method: 'POST', body: JSON.stringify(plan) });
  assert.equal(response.status, 401);
  response = await fetch(`${base}/plans/route-plan/batches/0`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: 'x'.repeat(128 * 1024 + 1),
  });
  assert.equal(response.status, 413);
  assert.equal(bds.requestCount(), before);
});

test('plan client submits batches in order, polls the original id and never silently resends', async (t) => {
  const handle = await startConnectServer({ token: TOKEN, port: 0, rpcTimeoutMs: 2000 });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}/mc`;
  const bds = await openBds(handle.port);
  t.after(() => bds.close());
  const { plan, batches } = makePlan('client-plan');
  assert.ok(batches.length > 1);

  let jobPhase = 'validating';
  const submitPromise = submitBuildPlan({ baseUrl: base, token: TOKEN, plan, batches });
  for (let step = 0; step <= batches.length; step++) {
    const request = await bds.nextRequest();
    if (step === 0) {
      assert.equal(request.method, 'plan');
      bds.reply(request.id, { id: plan.taskId, phase: 'validating' });
    } else {
      assert.equal(request.method, 'planBatch');
      assert.equal(request.params.index, step - 1);
      if (step === batches.length) jobPhase = 'writing';
      bds.reply(request.id, { id: plan.taskId, phase: jobPhase });
    }
  }
  const submitted = await submitPromise;
  assert.equal(submitted.taskId, 'client-plan');
  assert.equal(submitted.batchResults.length, batches.length);

  const waitPromise = waitForBuildPlanJob({ baseUrl: base, token: TOKEN, taskId: plan.taskId, waitMs: 2000, pollMs: 10 });
  const poll = await bds.nextRequest();
  assert.equal(poll.method, 'job');
  bds.reply(poll.id, { id: plan.taskId, phase: 'writing' });
  const poll2 = await bds.nextRequest();
  assert.equal(poll2.method, 'job');
  bds.reply(poll2.id, { id: plan.taskId, phase: 'done', stats: { blocksWritten: 16 } });
  const waited = await waitPromise;
  assert.equal(waited.terminal, true);
  assert.equal((waited.job as any).phase, 'done');

  // Timeout only queries; it never POSTs a new plan or batch.
  const timeoutPromise = waitForBuildPlanJob({
    baseUrl: base,
    token: TOKEN,
    taskId: plan.taskId,
    waitMs: 0,
    pollMs: 10,
  });
  const t1 = await bds.nextRequest();
  assert.equal(t1.method, 'job');
  bds.reply(t1.id, { id: plan.taskId, phase: 'writing' });
  const timeoutResult = await timeoutPromise;
  assert.equal(timeoutResult.timedOut, true);
  assert.equal(timeoutResult.terminal, false);
  assert.equal(bds.messages.filter((message) => message?.type === 'request' && message.method !== 'job').length, batches.length + 1);

  // Local tampering is rejected before any network request.
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    throw new Error('should not fetch');
  }) as unknown as typeof fetch;
  await assert.rejects(
    () =>
      submitBuildPlan({
        baseUrl: base,
        token: TOKEN,
        plan,
        batches: [{ ...batches[0]!, plan: { ...batches[0]!.plan, fills: [] } }, ...batches.slice(1)],
        fetch: fakeFetch,
      }),
    /(block count|fills|digest)/,
  );
  assert.equal(calls, 0);
});
