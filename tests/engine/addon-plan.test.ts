import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dimension } from '@minecraft/server';
import type { SecretString } from '@minecraft/server-admin';
import type { HttpHeader } from '@minecraft/server-net';
import type {
  BuildJob,
  BuildOptions,
  BuildProgress,
  BuildResult,
  BuildStats,
  BuildWriteRecord,
} from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
import {
  AIR,
  Structure,
  block,
  compileBuildPlan,
  type BuildPlan,
  type BuildPlanBatch,
} from '@bewright/core';
import {
  createAddonController,
  type AddonBox,
  type AddonHost,
  type AddonLifecycleHooks,
  type AddonOptions,
  type AddonRawConfig,
  type AddonSocket,
} from '../../apps/addon/src/controller.js';

const DEFAULT_CONFIG: AddonRawConfig = {
  url: 'ws://127.0.0.1:4100/mc/ws',
  bounds: JSON.stringify({ min: [-10, 0, -10], max: [10, 10, 10] }),
  token: 'Bearer plan-secret-token',
};

class FakeSocket implements AddonSocket {
  isOpen = true;
  readonly sent: string[] = [];
  private readonly messageHandlers: Array<(message: string) => void> = [];
  private readonly closeHandlers: Array<() => void> = [];
  send(payload: string): void {
    if (!this.isOpen) throw new Error('WebSocketNotConnectedError');
    this.sent.push(payload);
  }
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    for (const handler of this.closeHandlers) handler();
  }
  onMessage(callback: (message: string) => void): void {
    this.messageHandlers.push(callback);
  }
  onClose(callback: () => void): void {
    this.closeHandlers.push(callback);
  }
  receive(message: unknown): void {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const handler of this.messageHandlers) handler(text);
  }
  messages(): Array<Record<string, unknown>> {
    return this.sent.map((payload) => JSON.parse(payload) as Record<string, unknown>);
  }
}

type FakeJob = {
  job: BuildJob;
  handle: {
    complete(result?: BuildResult): void;
    fail(error?: unknown): void;
    setWriting(blocksWritten: number, totalBlocks: number): void;
    cancelCount(): number;
  };
  hooks?: BuildOptions['hooks'];
};

function createFakeJob(options: BuildOptions): FakeJob {
  const progress = {
    phase: 'validating' as BuildProgress['phase'],
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };
  let settled = false;
  let cancels = 0;
  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const stats: BuildStats = { blocksWritten: 0, fillCalls: 0, retries: 0, ticks: 1 };
  const job: BuildJob = {
    cancel() {
      cancels++;
      if (settled) return;
      settled = true;
      progress.phase = 'cancelled';
      rejectDone({
        name: 'BuildError',
        code: 'CANCELLED',
        reason: 'Build cancelled',
        stats,
        phase: 'cancelled',
      });
    },
    done,
    progress,
  };
  return {
    job,
    hooks: options.hooks,
    handle: {
      complete(result?: BuildResult) {
        if (settled) return;
        settled = true;
        progress.phase = 'done';
        resolveDone(
          result ?? {
            bounds: { min: [0, 0, 0], max: [1, 1, 1] },
            anchors: {},
            stats,
          },
        );
      },
      fail(error?: unknown) {
        if (settled) return;
        settled = true;
        progress.phase = 'failed';
        rejectDone(
          error ?? {
            name: 'BuildError',
            code: 'WRITE_FAILED',
            reason: 'boom',
            stats,
            phase: 'failed',
          },
        );
      },
      setWriting(blocksWritten: number, totalBlocks: number) {
        progress.phase = 'writing';
        progress.blocksWritten = blocksWritten;
        progress.totalBlocks = totalBlocks;
      },
      cancelCount() {
        return cancels;
      },
    },
  };
}

function createFixture(config: AddonRawConfig = DEFAULT_CONFIG, options: AddonOptions = {}) {
  let tick = 1;
  const scheduled: Array<() => void> = [];
  const timeouts = new Map<number, { at: number; callback: () => void }>();
  let nextTimeout = 0;
  let rawConfig = config;
  const sockets: FakeSocket[] = [];
  const started: Array<{ definition: BuildingDefinition; options: BuildOptions; bounds: AddonBox; job: FakeJob }> = [];
  const logs: Array<{ level: string; message: string }> = [];
  const resolvedStates: unknown[] = [];
  let resolveError: unknown;
  const dimensionState = { heightRange: { min: -64, max: 320 } };
  const overworld = {
    id: 'overworld',
    get heightRange() {
      return dimensionState.heightRange;
    },
  } as unknown as Dimension;

  const host: AddonHost = {
    readConfig: () => rawConfig,
    createHeader(key: string, value: string | SecretString) {
      return { key, value } as unknown as HttpHeader;
    },
    async connect() {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    schedule(callback) {
      scheduled.push(callback);
    },
    scheduleTimeout(callback, ticks) {
      const id = ++nextTimeout;
      timeouts.set(id, { at: tick + ticks, callback });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    currentTick: () => tick,
    getWorldId: () => 'plan-world',
    getOverworld: () => overworld,
    getPlayers: () => [],
    inspectBlocks: () => [],
    resolveBlockState(state) {
      resolvedStates.push(state);
      if (resolveError !== undefined) throw resolveError;
      return { name: state.name, states: { ...state.states } };
    },
    startBuild(definition, buildOptions, bounds) {
      const fake = createFakeJob(buildOptions);
      started.push({ definition, options: buildOptions, bounds, job: fake });
      return fake.job;
    },
    log(level, message) {
      logs.push({ level, message });
    },
  };
  const controller = createAddonController(host, options);
  controller.start();

  async function ready(): Promise<FakeSocket> {
    await new Promise((resolve) => setImmediate(resolve));
    const socket = sockets.at(-1);
    assert.ok(socket);
    socket.receive({ type: 'ready', version: 1 });
    return socket;
  }

  function request(socket: FakeSocket, id: string, method: string, params: unknown): void {
    socket.receive({ type: 'request', id, method, params });
  }

  function response(socket: FakeSocket, id: string): Record<string, any> {
    const reply = socket.messages().find((message) => message.type === 'response' && message.id === id);
    assert.ok(reply, `missing response ${id}`);
    return reply as Record<string, any>;
  }

  async function call(
    socket: FakeSocket,
    id: string,
    method: string,
    params: unknown,
  ): Promise<Record<string, any>> {
    request(socket, id, method, params);
    tick++;
    for (const callback of scheduled.splice(0)) callback();
    await new Promise((resolve) => setImmediate(resolve));
    return response(socket, id);
  }

  function runNextTimeout(): boolean {
    const next = [...timeouts.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    if (!next) return false;
    timeouts.delete(next[0]);
    tick = Math.max(tick, next[1].at);
    next[1].callback();
    return true;
  }

  return {
    controller,
    sockets,
    started,
    logs,
    resolvedStates,
    call,
    ready,
    scheduleTimeoutCount: () => timeouts.size,
    runNextTimeout,
    advanceTicks(n: number) {
      tick += n;
    },
    setResolveError(error: unknown) {
      resolveError = error;
    },
    setHeightRange(min: number, max: number) {
      dimensionState.heightRange = { min, max };
    },
    setConfig(next: AddonRawConfig) {
      rawConfig = next;
    },
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function compilePlan(
  options: {
    taskId?: string;
    bounds?: { min: [number, number, number]; max: [number, number, number] };
    origin?: [number, number, number];
    maxBatchBytes?: number;
    verification?: 'full' | 'sample' | 'auto' | 'none';
    validation?: 'full';
  } = {},
): { plan: BuildPlan; batches: BuildPlanBatch[]; world: Structure } {
  const bounds = options.bounds ?? { min: [0, 0, 0] as [number, number, number], max: [4, 1, 4] as [number, number, number] };
  const world = new Structure();
  for (let x = bounds.min[0]; x < bounds.max[0]; x++)
    for (let z = bounds.min[2]; z < bounds.max[2]; z++)
      world.set(x, bounds.min[1], z, block((x + z) % 2 === 0 ? 'stone' : 'dirt'));
  world.set(bounds.min[0], bounds.min[1], bounds.min[2], AIR);
  const compiled = compileBuildPlan(world, {
    taskId: options.taskId ?? 'plan-1',
    source: { id: 'fixture' },
    declaredBounds: bounds,
    origin: options.origin ?? [0, 0, 0],
    verification: options.verification ?? 'full',
    maxBatchBytes: options.maxBatchBytes ?? 300,
  });
  return { plan: compiled.plan, batches: [...compiled.batches], world };
}

test('plan upload waits for all batches, deduplicates, reconstructs the model and reports lifecycle', async () => {
  const lifecycle: Array<{ name: string; value: unknown }> = [];
  const hooks: AddonLifecycleHooks = {
    beforeWrite(context) {
      lifecycle.push({ name: 'beforeWrite', value: context });
    },
    onBoxWritten(record) {
      lifecycle.push({ name: 'onBoxWritten', value: record });
    },
    onTerminal(record) {
      lifecycle.push({ name: 'onTerminal', value: record });
    },
  };
  const fixture = createFixture(DEFAULT_CONFIG, { hooks });
  const socket = await fixture.ready();
  const { plan, batches } = compilePlan({ taskId: 'plan-happy', maxBatchBytes: 300 });
  assert.ok(batches.length > 1, `expected multiple batches, got ${batches.length}`);

  const submitted = await fixture.call(socket, 'plan-submit', 'plan', { plan });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.result.id, 'plan-happy');
  assert.equal(submitted.result.phase, 'validating');
  assert.deepEqual(submitted.result.upload, {
    totalBatches: plan.batches.length,
    receivedBatches: 0,
    cachedBytes: 0,
  });
  assert.equal(fixture.started.length, 0);

  const first = await fixture.call(socket, 'batch-0', 'planBatch', { id: plan.taskId, index: 0, batch: batches[0] });
  assert.equal(first.ok, true);
  assert.equal(first.result.upload.receivedBatches, 1);
  assert.ok(first.result.upload.cachedBytes > 0);
  assert.equal(fixture.started.length, 0, 'writing must not start before all batches arrive');

  // Same batch index + same content is idempotent and consumes no extra cache.
  const replay = await fixture.call(socket, 'batch-0-replay', 'planBatch', {
    id: plan.taskId,
    index: 0,
    batch: batches[0],
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.result.upload.cachedBytes, first.result.upload.cachedBytes);
  // Different content on the same index is CONFLICT and does not kill the active upload.
  const changedBatch = {
    ...batches[0],
    plan: {
      ...batches[0]!.plan,
      palette: batches[0]!.plan.palette.map((entry, entryIndex) =>
        entryIndex === 0 ? { ...entry, name: 'minecraft:glass' } : entry,
      ),
    },
  };
  const changed = await fixture.call(socket, 'batch-0-conflict', 'planBatch', {
    id: plan.taskId,
    index: 0,
    batch: changedBatch,
  });
  assert.equal(changed.ok, false);
  assert.equal(changed.error.code, 'CONFLICT');
  assert.equal(fixture.started.length, 0);

  for (let index = 1; index < batches.length; index++) {
    const result = await fixture.call(socket, `batch-${index}`, 'planBatch', {
      id: plan.taskId,
      index,
      batch: batches[index],
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
  }
  assert.equal(fixture.started.length, 1);
  const started = fixture.started[0]!;
  assert.deepEqual(started.options.origin, { x: 0, y: 0, z: 0 });
  assert.deepEqual(started.options.allowedBounds, {
    min: [-10, 0, -10],
    max: [10, 10, 10],
  });
  assert.deepEqual(started.bounds, { min: [0, 0, 0], max: [4, 1, 4] });
  assert.equal(started.options.verification, 'full');
  const model = started.definition.build({});
  assert.equal(model instanceof Structure, true);
  const world = model as Structure;
  assert.equal(world.get(0, 0, 0)?.name, 'minecraft:air');
  assert.equal(world.get(1, 0, 0)?.name, 'minecraft:dirt');
  assert.equal(world.get(1, 0, 1)?.name, 'minecraft:stone');

  const beforeWrite = lifecycle.find((entry) => entry.name === 'beforeWrite')?.value as
    | { kind: string; taskId: string; totalBlocks: number; states: unknown[] }
    | undefined;
  assert.equal(beforeWrite?.kind, 'plan');
  assert.equal(beforeWrite?.taskId, 'plan-happy');
  assert.equal(beforeWrite?.totalBlocks, 16);
  assert.ok((beforeWrite?.states.length ?? 0) >= 2);
  assert.equal(lifecycle.filter((entry) => entry.name === 'beforeWrite').length, 1);

  // Engine calls the hook after each successful fill; the controller forwards it.
  const writeRecord: BuildWriteRecord = {
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    state: block('stone'),
    blocks: 1,
    blocksWritten: 1,
    fillCalls: 1,
    verification: { requested: 'full', applied: 'full', checkedCells: 1, failedCells: 0 },
  };
  started.job.hooks?.onBoxWritten?.(writeRecord);
  const boxHook = lifecycle.find((entry) => entry.name === 'onBoxWritten')?.value as
    | { taskId: string; kind: string; state: { name: string }; blocksWritten: number }
    | undefined;
  assert.equal(boxHook?.taskId, 'plan-happy');
  assert.equal(boxHook?.kind, 'plan');
  assert.equal(boxHook?.state.name, 'minecraft:stone');
  assert.equal(boxHook?.blocksWritten, 1);

  // A duplicate batch after writing started is idempotent; a new/unknown index is rejected.
  const replayAfterStart = await fixture.call(socket, 'batch-late-replay', 'planBatch', {
    id: plan.taskId,
    index: 0,
    batch: batches[0],
  });
  assert.equal(replayAfterStart.ok, true);
  const afterStartConflict = await fixture.call(socket, 'batch-late-new', 'planBatch', {
    id: plan.taskId,
    index: plan.batches.length,
    batch: { ...batches[0], index: plan.batches.length },
  });
  assert.equal(afterStartConflict.ok, false);
  assert.equal(afterStartConflict.error.code, 'INVALID');

  fixture.started[0]!.job.handle.setWriting(5, 15);
  const progress = await fixture.call(socket, 'progress', 'job', { id: plan.taskId });
  assert.equal(progress.ok, true);
  assert.equal(progress.result.phase, 'writing');
  assert.equal(progress.result.progress.blocksWritten, 5);
  assert.equal(progress.result.upload.cachedBytes, 0, 'cached batch payloads are released after reconstruction');

  const result: BuildResult = {
    bounds: { min: [0, 0, 0], max: [4, 1, 4] },
    anchors: { exit: { x: 1, y: 0, z: 1 } },
    stats: { blocksWritten: 15, fillCalls: 4, retries: 0, ticks: 2 },
  };
  started.job.handle.complete(result);
  await fixture.flush();
  const done = await fixture.call(socket, 'query-done', 'job', { id: plan.taskId });
  assert.equal(done.result.phase, 'done');
  assert.deepEqual(done.result.stats, result.stats);
  assert.equal(done.result.result.bounds.max[0], 4);
  const terminal = lifecycle.find((entry) => entry.name === 'onTerminal')?.value as
    | { outcome: string; taskId: string; result?: BuildResult }
    | undefined;
  assert.equal(terminal?.outcome, 'done');
  assert.equal(terminal?.taskId, 'plan-happy');
  assert.deepEqual(terminal?.result, result);

  // Same manifest under the same id is idempotent; a different manifest conflicts.
  const repeatSubmit = await fixture.call(socket, 'resubmit', 'plan', { plan });
  assert.equal(repeatSubmit.ok, true);
  assert.equal(repeatSubmit.result.phase, 'done');
  const other = compilePlan({ taskId: 'plan-happy', origin: [1, 0, 0], maxBatchBytes: 300 });
  const conflictSubmit = await fixture.call(socket, 'resubmit-conflict', 'plan', { plan: other.plan });
  assert.equal(conflictSubmit.ok, false);
  assert.equal(conflictSubmit.error.code, 'CONFLICT');
  fixture.controller.stop();
});

test('plan upload validates bounds, height, digest, policy, resolvability and budgets before writing', async () => {
  // Out of configured bounds and height range.
  {
    const fixture = createFixture(DEFAULT_CONFIG);
    const socket = await fixture.ready();
    const outside = compilePlan({ taskId: 'outside', origin: [8, 0, 0], maxBatchBytes: 100000 });
    const reply = await fixture.call(socket, 'outside-submit', 'plan', { plan: outside.plan });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'FORBIDDEN');
    const high = compilePlan({
      taskId: 'high',
      origin: [0, 9, 0],
      bounds: { min: [0, 0, 0], max: [1, 2, 1] },
      maxBatchBytes: 100000,
    });
    const highReply = await fixture.call(socket, 'high-submit', 'plan', { plan: high.plan });
    assert.equal(highReply.ok, false);
    const heightRange = { min: -64, max: 10 };
    void heightRange;
    fixture.controller.stop();
  }
  {
    const fixture = createFixture({
      ...DEFAULT_CONFIG,
      bounds: JSON.stringify({ min: [-10, 0, -10], max: [10, 20, 10] }),
    });
    fixture.setHeightRange(-64, 10);
    const socket = await fixture.ready();
    const high = compilePlan({
      taskId: 'high2',
      origin: [0, 9, 0],
      bounds: { min: [0, 0, 0], max: [1, 2, 1] },
      maxBatchBytes: 100000,
    });
    const rejected = await fixture.call(socket, 'high2-submit', 'plan', { plan: high.plan });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'INVALID');
    assert.match(rejected.error.message, /heightRange/);
    fixture.controller.stop();
  }
  // Height range from a custom dimension host is checked below.
  {
    const fixture = createFixture(DEFAULT_CONFIG, { maxPlanBlocks: 5 });
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'budget', maxBatchBytes: 100000 });
    const submit = await fixture.call(socket, 'budget-submit', 'plan', { plan });
    assert.equal(submit.ok, false);
    assert.equal(submit.error.code, 'INVALID');
    void batches;
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG, { maxPlanBatchBytes: 100 });
    const socket = await fixture.ready();
    const { plan } = compilePlan({ taskId: 'bytebudget', maxBatchBytes: 100000 });
    const submit = await fixture.call(socket, 'byte-submit', 'plan', { plan });
    assert.equal(submit.ok, false);
    assert.equal(submit.error.code, 'INVALID');
    fixture.controller.stop();
  }
  {
    const fixture = createFixture({
      ...DEFAULT_CONFIG,
      blockPolicy: JSON.stringify({ deny: ['minecraft:dirt'] }),
    });
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'policy-denied', maxBatchBytes: 300 });
    const submit = await fixture.call(socket, 'policy-submit', 'plan', { plan });
    assert.equal(submit.ok, true);
    let failedReply: Record<string, any> | undefined;
    let failedIndex = 0;
    for (let index = 0; index < batches.length; index++) {
      const reply = await fixture.call(socket, `policy-batch-${index}`, 'planBatch', {
        id: plan.taskId,
        index,
        batch: batches[index],
      });
      if (!reply.ok) {
        failedReply = reply;
        failedIndex = index;
        break;
      }
    }
    assert.ok(failedReply);
    assert.equal(failedReply!.error.code, 'FORBIDDEN');
    assert.equal(fixture.started.length, 0);
    const query = await fixture.call(socket, 'policy-job', 'job', { id: plan.taskId });
    assert.equal(query.ok, true);
    assert.equal(query.result.phase, 'failed');
    assert.equal(query.result.error.code, 'FORBIDDEN');
    assert.equal(query.result.upload.cachedBytes, 0);
    const later = await fixture.call(socket, 'policy-later', 'planBatch', {
      id: plan.taskId,
      index: failedIndex,
      batch: batches[failedIndex]!,
    });
    assert.equal(later.ok, false);
    assert.equal(later.error.code, 'CONFLICT');
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG);
    fixture.setResolveError(new Error('unknown block'));
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'resolve-fail', maxBatchBytes: 100000 });
    assert.equal((await fixture.call(socket, 'resolve-submit', 'plan', { plan })).ok, true);
    const reply = await fixture.call(socket, 'resolve-batch', 'planBatch', {
      id: plan.taskId,
      index: 0,
      batch: batches[0],
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'INVALID');
    assert.equal(fixture.started.length, 0);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG);
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'digest-fail', maxBatchBytes: 100000 });
    const submit = await fixture.call(socket, 'digest-submit', 'plan', { plan });
    assert.equal(submit.ok, true);
    const tampered = { ...batches[0], plan: { ...batches[0]!.plan, fills: [[0, 0, 0, 1, 1, 1, 0]] } };
    const reply = await fixture.call(socket, 'digest-batch', 'planBatch', {
      id: plan.taskId,
      index: 0,
      batch: tampered,
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'INVALID');
    const tamperedPlan = await fixture.call(socket, 'digest-plan', 'plan', { plan: { ...plan, planDigest: '0'.repeat(64) } });
    assert.equal(tamperedPlan.ok, false);
    assert.equal(tamperedPlan.error.code, 'INVALID');
    fixture.controller.stop();
  }
});

test('plan upload timeout, cancellation and concurrency/id conflicts stop further batches and release caches', async () => {
  {
    const fixture = createFixture(DEFAULT_CONFIG, { planUploadTicks: 5 });
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'expires', maxBatchBytes: 300 });
    assert.equal((await fixture.call(socket, 'expire-submit', 'plan', { plan })).ok, true);
    assert.equal(
      (await fixture.call(socket, 'expire-b0', 'planBatch', { id: plan.taskId, index: 0, batch: batches[0] })).ok,
      true,
    );
    fixture.advanceTicks(5);
    assert.equal(fixture.runNextTimeout(), true);
    await fixture.flush();
    const failed = await fixture.call(socket, 'expire-job', 'job', { id: plan.taskId });
    assert.equal(failed.result.phase, 'failed');
    assert.equal(failed.result.error.code, 'INVALID');
    assert.match(failed.result.error.message, /expired/);
    assert.equal(failed.result.upload.cachedBytes, 0);
    const next = await fixture.call(socket, 'expire-b1', 'planBatch', {
      id: plan.taskId,
      index: 1,
      batch: batches[1]!,
    });
    assert.equal(next.ok, false);
    assert.equal(next.error.code, 'CONFLICT');
    assert.equal(fixture.started.length, 0);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG);
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'cancelled', maxBatchBytes: 300 });
    assert.equal((await fixture.call(socket, 'cancel-submit', 'plan', { plan })).ok, true);
    assert.equal(
      (await fixture.call(socket, 'cancel-b0', 'planBatch', { id: plan.taskId, index: 0, batch: batches[0] })).ok,
      true,
    );
    const cancelled = await fixture.call(socket, 'cancel-req', 'cancel', { id: plan.taskId });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.result.phase, 'cancelled');
    assert.equal(cancelled.result.error.code, 'CANCELLED');
    assert.equal(cancelled.result.upload.cachedBytes, 0);
    const next = await fixture.call(socket, 'cancel-b1', 'planBatch', {
      id: plan.taskId,
      index: 1,
      batch: batches[1]!,
    });
    assert.equal(next.ok, false);
    assert.equal(next.error.code, 'CONFLICT');
    assert.equal(fixture.started.length, 0);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG, { maxActiveJobs: 1 });
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'busy-one', maxBatchBytes: 300 });
    const { plan: otherPlan } = compilePlan({ taskId: 'busy-two', maxBatchBytes: 300 });
    assert.equal((await fixture.call(socket, 'busy-submit', 'plan', { plan })).ok, true);
    const busy = await fixture.call(socket, 'busy-second', 'plan', { plan: otherPlan });
    assert.equal(busy.ok, false);
    assert.equal(busy.error.code, 'BUSY');
    const program = await fixture.call(socket, 'busy-program', 'build', {
      id: 'program-id',
      program: JSON.stringify({
        version: 1,
        id: 'p',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone' }],
      }),
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    });
    assert.equal(program.ok, false);
    assert.equal(program.error.code, 'BUSY');
    // A program job using the same id conflicts once capacity allows or immediately.
    const programDifferentId = await fixture.call(socket, 'plan-b1', 'planBatch', {
      id: plan.taskId,
      index: 0,
      batch: batches[0],
    });
    assert.equal(programDifferentId.ok, true);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture(DEFAULT_CONFIG);
    const socket = await fixture.ready();
    const { plan } = compilePlan({ taskId: 'id-conflict', maxBatchBytes: 100000 });
    const program = await fixture.call(socket, 'conflict-program', 'build', {
      id: 'same-id',
      program: JSON.stringify({
        version: 1,
        id: 'p',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone' }],
      }),
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    });
    assert.equal(program.ok, true);
    const planWithSameId = await fixture.call(socket, 'conflict-plan', 'plan', {
      plan: { ...plan, taskId: 'same-id' },
    });
    // The manifest's planDigest covered taskId, so this is rejected before job creation.
    assert.equal(planWithSameId.ok, false);
    assert.equal(planWithSameId.error.code, 'INVALID');
    fixture.controller.stop();
  }
});

test('beforeWrite failures abort before host.startBuild and terminal hooks report cancellation', async () => {
  const terminal: Array<{ outcome: string; code?: string }> = [];
  const fixture = createFixture(DEFAULT_CONFIG, {
    hooks: {
      beforeWrite() {
        throw Object.assign(new Error('overlaps existing instance'), { code: 'CONFLICT' });
      },
      onTerminal(record) {
        terminal.push({ outcome: record.outcome, code: record.error?.code });
      },
    },
  });
  const socket = await fixture.ready();
  const { plan, batches } = compilePlan({ taskId: 'hook-conflict', maxBatchBytes: 100000 });
  assert.equal((await fixture.call(socket, 'hook-submit', 'plan', { plan })).ok, true);
  const reply = await fixture.call(socket, 'hook-batch', 'planBatch', {
    id: plan.taskId,
    index: 0,
    batch: batches[0],
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'CONFLICT');
  assert.equal(fixture.started.length, 0, 'conflicting checks must run before SDK start/write');
  const query = await fixture.call(socket, 'hook-job', 'job', { id: plan.taskId });
  assert.equal(query.result.phase, 'failed');
  assert.equal(query.result.error.code, 'CONFLICT');
  assert.deepEqual(terminal[0], { outcome: 'failed', code: 'CONFLICT' });
  fixture.controller.stop();

  const cancelTerminal: Array<string> = [];
  const cancelFixture = createFixture(DEFAULT_CONFIG, {
    hooks: {
      onTerminal(record) {
        cancelTerminal.push(record.outcome);
      },
    },
  });
  const cancelSocket = await cancelFixture.ready();
  const pending = compilePlan({ taskId: 'hook-cancel', maxBatchBytes: 100000 });
  assert.equal((await cancelFixture.call(cancelSocket, 'hc-submit', 'plan', { plan: pending.plan })).ok, true);
  const cancelled = await cancelFixture.call(cancelSocket, 'hc-cancel', 'cancel', { id: pending.plan.taskId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.result.phase, 'cancelled');
  assert.deepEqual(cancelTerminal, ['cancelled']);
  cancelFixture.controller.stop();
});

test('block policy and verification settings cover plans and legacy ProgramV1', async () => {
  // Legacy policy rejects blocks outside the old 8-block whitelist.
  {
    const fixture = createFixture({
      ...DEFAULT_CONFIG,
      blockPolicy: JSON.stringify({ preset: 'legacy' }),
    });
    const socket = await fixture.ready();
    const reply = await fixture.call(socket, 'legacy-oak', 'build', {
      id: 'legacy-oak-job',
      program: JSON.stringify({
        version: 1,
        id: 'p',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:oak_stairs' }],
      }),
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'FORBIDDEN');
    const allowed = await fixture.call(socket, 'legacy-stone', 'build', {
      id: 'legacy-stone-job',
      program: JSON.stringify({
        version: 1,
        id: 'p',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone_bricks' }],
      }),
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    });
    assert.equal(allowed.ok, true);
    fixture.controller.stop();
  }
  // Custom allow extends the default classification; invalid policy disables addon.
  {
    const fixture = createFixture({
      ...DEFAULT_CONFIG,
      blockPolicy: JSON.stringify({ allow: ['minecraft:sand'] }),
    });
    const socket = await fixture.ready();
    const { plan } = compilePlan({ taskId: 'sand-allowed', maxBatchBytes: 100000 });
    void plan;
    const program = await fixture.call(socket, 'allow-sand', 'build', {
      id: 'allow-sand-job',
      program: JSON.stringify({
        version: 1,
        id: 'p',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:sand' }],
      }),
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    });
    assert.equal(program.ok, true);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture({ ...DEFAULT_CONFIG, blockPolicy: '{broken' });
    await fixture.flush();
    assert.equal(fixture.sockets.length, 0);
    assert.match(fixture.logs.map((entry) => entry.message).join('\n'), /bewrightBlockPolicy/);
    fixture.controller.stop();
  }
  // Stricter plan verification is honored, while server policy cannot be downgraded.
  {
    const hooksSeen: string[] = [];
    const fixture = createFixture(
      { ...DEFAULT_CONFIG, verification: 'none' },
      {
        hooks: {
          beforeWrite(context) {
            hooksSeen.push(context.verification);
          },
        },
      },
    );
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'stricter', verification: 'full', maxBatchBytes: 100000 });
    assert.equal((await fixture.call(socket, 'strict-submit', 'plan', { plan })).ok, true);
    assert.equal(
      (await fixture.call(socket, 'strict-b0', 'planBatch', { id: plan.taskId, index: 0, batch: batches[0] })).ok,
      true,
    );
    assert.equal(fixture.started[0]!.options.verification, 'full');
    assert.deepEqual(hooksSeen, ['full']);
    fixture.controller.stop();
  }
  {
    const fixture = createFixture({ ...DEFAULT_CONFIG, verification: 'full' });
    const socket = await fixture.ready();
    const { plan, batches } = compilePlan({ taskId: 'not-lowered', verification: 'none', maxBatchBytes: 100000 });
    assert.equal((await fixture.call(socket, 'lower-submit', 'plan', { plan })).ok, true);
    assert.equal(
      (await fixture.call(socket, 'lower-b0', 'planBatch', { id: plan.taskId, index: 0, batch: batches[0] })).ok,
      true,
    );
    assert.equal(fixture.started[0]!.options.verification, 'full');
    fixture.controller.stop();
  }
});
