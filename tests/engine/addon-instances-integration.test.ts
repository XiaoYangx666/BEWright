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
  BuildVerificationStats,
  BuildWriteRecord,
} from '@bewright/bedrock';
import {
  AIR,
  Structure,
  block,
  compileBuildPlan,
  type BuildPlan,
  type BuildPlanBatch,
} from '@bewright/core';
import {
  ADDON_PLAN_BATCH_MODE,
  ADDON_PLAN_BUDGET,
  ADDON_PLAN_BUDGET_CONSERVATIVE,
  ADDON_PLAN_ORDER,
  createAddonController,
  type AddonBox,
  type AddonHost,
  type AddonRawConfig,
  type AddonSocket,
} from '../../apps/addon/src/controller.js';
import type {
  InstancePropertyStore,
  InstanceWorldHost,
} from '../../apps/addon/src/instances.js';

const TOKEN = 'Bearer integration-token';

class FakeSocket implements AddonSocket {
  isOpen = true;
  readonly sent: string[] = [];
  private readonly messageHandlers: Array<(message: string) => void> = [];
  private readonly closeHandlers: Array<() => void> = [];
  send(payload: string): void {
    if (!this.isOpen) throw new Error('closed');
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
  messages(): Array<Record<string, any>> {
    return this.sent.map((payload) => JSON.parse(payload) as Record<string, any>);
  }
}

const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type FakePlacementJob = {
  job: BuildJob;
  hooks?: BuildOptions['hooks'];
  emitWrite(box: AddonBox, state: { name: string; states: Record<string, string | number | boolean> }, verification?: Partial<BuildVerificationStats>): void;
  complete(result?: BuildResult): void;
  fail(error?: { code?: string; reason?: string; stats?: BuildStats; phase?: string }): void;
  readonly cancelCount: number;
  readonly writes: number;
};

function createFakePlacementJob(options: Omit<BuildOptions, 'params'>): FakePlacementJob {
  const progress: { -readonly [K in keyof BuildProgress]: BuildProgress[K] } = {
    phase: 'validating',
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };
  const requested = options.verification ?? 'full';
  const applied = requested === 'auto' ? 'full' : requested;
  let settled = false;
  let cancels = 0;
  let fills = 0;
  let writes = 0;
  let checked = 0;
  let failed = 0;
  let min: [number, number, number] | undefined;
  let max: [number, number, number] | undefined;
  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const verificationNow = (extra?: Partial<BuildVerificationStats>): BuildVerificationStats => ({
    requested,
    applied,
    checkedCells: checked,
    failedCells: failed,
    ...extra,
  });
  const statsNow = (): BuildStats => ({
    blocksWritten: progress.blocksWritten,
    fillCalls: fills,
    retries: 0,
    ticks: 1,
    mergedBoxes: fills,
    verification: verificationNow(),
  });
  const job: BuildJob = {
    progress,
    done,
    cancel() {
      cancels++;
      if (settled) return;
      settled = true;
      progress.phase = 'cancelled';
      rejectDone({
        name: 'BuildError',
        code: 'CANCELLED',
        reason: 'Build cancelled',
        stats: statsNow(),
        phase: 'cancelled',
      });
    },
  };
  return {
    job,
    hooks: options.hooks,
    get cancelCount() {
      return cancels;
    },
    get writes() {
      return writes;
    },
    emitWrite(box, state, verification) {
      if (settled) return;
      const volume =
        (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
      progress.phase = 'writing';
      progress.blocksWritten += volume;
      progress.totalBlocks = Math.max(progress.totalBlocks, progress.blocksWritten);
      writes++;
      fills++;
      checked += verification?.checkedCells ?? (applied === 'full' ? volume : Math.min(32, volume));
      failed += verification?.failedCells ?? 0;
      progress.totalBlocks = Math.max(progress.totalBlocks, progress.blocksWritten);
      if (!min || !max) {
        min = [box.min[0], box.min[1], box.min[2]];
        max = [box.max[0], box.max[1], box.max[2]];
      } else {
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis]!, box.min[axis]!);
          max[axis] = Math.max(max[axis]!, box.max[axis]!);
        }
      }
      const record: BuildWriteRecord = {
        bounds: {
          min: [box.min[0], box.min[1], box.min[2]],
          max: [box.max[0], box.max[1], box.max[2]],
        },
        state: { name: state.name, states: { ...state.states } },
        blocks: volume,
        blocksWritten: progress.blocksWritten,
        fillCalls: fills,
        verification: verificationNow(verification),
      };
      options.hooks?.onBoxWritten?.(record);
    },
    complete(result) {
      if (settled) return;
      settled = true;
      progress.phase = 'done';
      resolveDone(
        result ?? {
          bounds: min && max ? { min, max } : null,
          anchors: {},
          stats: statsNow(),
        },
      );
    },
    fail(error) {
      if (settled) return;
      settled = true;
      progress.phase = 'failed';
      rejectDone(
        error ?? {
          name: 'BuildError',
          code: 'WRITE_FAILED',
          reason: 'boom',
          stats: statsNow(),
          phase: 'failed',
        },
      );
    },
  };
}

type FakeLease = {
  readonly box: AddonBox;
  readonly ready: Promise<void>;
  released: boolean;
  cancelled: boolean;
  release(): void;
  cancel(error?: unknown): void;
  resolveReady(): void;
  rejectReady(error: unknown): void;
};

function createFixture(input: {
  config?: Partial<AddonRawConfig>;
  addonOptions?: Record<string, unknown>;
  deferredLease?: boolean;
} = {}) {
  let tick = 1;
  let scheduled: Array<() => void> = [];
  const timeouts = new Map<number, { at: number; callback: () => void }>();
  let nextTimeout = 0;
  const sockets: FakeSocket[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const dimensionState = { heightRange: { min: -64, max: 320 } };
  const overworld = {
    id: 'overworld',
    get heightRange() {
      return dimensionState.heightRange;
    },
  } as unknown as Dimension;
  const rawConfig: AddonRawConfig = {
    url: 'ws://127.0.0.1:4100/mc/ws',
    bounds: JSON.stringify({ min: [-32, 0, -32], max: [32, 32, 32] }),
    token: TOKEN,
    verification: 'full',
    instancePermissions: JSON.stringify({
      build: true,
      overwrite: true,
      demolish: true,
      restore: true,
      clear: true,
    }),
    ...(input.config ?? {}),
  };

  const kvMap = new Map<string, string>();
  const kv: InstancePropertyStore = {
    get: (key) => kvMap.get(key),
    set: (key, value) => kvMap.set(key, value),
    remove: (key) => kvMap.delete(key),
    listKeys: (prefix) => [...kvMap.keys()].filter((key) => key.startsWith(prefix)).sort(),
    totalBytes: () => {
      let total = 0;
      for (const [key, value] of kvMap) total += key.length + value.length;
      return total;
    },
  };
  const state = new Map<string, { name: string; states: Record<string, string | number | boolean> }>();
  const unsupported = new Map<string, string>();
  const reads: Array<{ tick: number; at: [number, number, number] }> = [];
  const worldWrites: Array<{ tick: number; box: AddonBox; name: string }> = [];
  const world: InstanceWorldHost = {
    readBlock(location) {
      const [x, y, z] = location;
      reads.push({ tick, at: [x, y, z] });
      const current = state.get(keyOf(x, y, z)) ?? { name: 'minecraft:air', states: {} };
      const reason = unsupported.get(keyOf(x, y, z));
      return {
        state: { name: current.name, states: { ...current.states } },
        ...(reason ? { unsupportedRestore: reason } : {}),
      };
    },
    writeBox(box, stateValue) {
      worldWrites.push({
        tick,
        box: { min: [...box.min] as [number, number, number], max: [...box.max] as [number, number, number] },
        name: stateValue.name,
      });
      for (let x = box.min[0]; x < box.max[0]; x++)
        for (let y = box.min[1]; y < box.max[1]; y++)
          for (let z = box.min[2]; z < box.max[2]; z++)
            state.set(keyOf(x, y, z), { name: stateValue.name, states: { ...(stateValue.states ?? {}) } });
    },
  };
  const leases: FakeLease[] = [];
  const startedPlacements: Array<{ plan: unknown; options: Omit<BuildOptions, 'params'>; fake: FakePlacementJob }> = [];
  let legacyStartBuildCalls = 0;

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
    getWorldId: () => 'integration-world',
    getOverworld: () => overworld,
    getPlayers: () => [],
    inspectBlocks: () => [],
    resolveBlockState(s) {
      return { name: s.name, states: { ...s.states } };
    },
    startBuild() {
      legacyStartBuildCalls++;
      throw new Error('legacy startBuild must not be used by integrated placement plans');
    },
    startPlacement(plan, options) {
      const fake = createFakePlacementJob(options);
      startedPlacements.push({ plan, options, fake });
      return fake.job;
    },
    instanceHost: { kv, world },
    acquireAreaLease(_dimension, box) {
      const deferred = input.deferredLease === true && leases.length === 0;
      const ready = deferred ? createDeferred<void>() : undefined;
      const lease: FakeLease = {
        box,
        ready: ready?.promise ?? Promise.resolve(),
        released: false,
        cancelled: false,
        resolveReady: () => ready?.resolve(),
        rejectReady: (error: unknown) => ready?.reject(error),
        release() {
          lease.released = true;
        },
        cancel() {
          lease.cancelled = true;
        },
      };
      leases.push(lease);
      return lease;
    },
    log(level, message) {
      logs.push({ level, message });
    },
  };
  const controller = createAddonController(host, input.addonOptions as never);
  controller.start();

  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  async function runTick(): Promise<void> {
    const callbacks = scheduled;
    scheduled = [];
    tick++;
    for (const callback of callbacks) callback();
    await flush();
  }

  async function drain(maxTicks = 500): Promise<void> {
    let rounds = 0;
    await flush();
    while (scheduled.length > 0) {
      if (rounds++ > maxTicks) throw new Error('drain limit');
      await runTick();
      await flush();
    }
  }

  async function ready(): Promise<FakeSocket> {
    await new Promise((resolve) => setImmediate(resolve));
    const socket = sockets.at(-1);
    assert.ok(socket);
    socket.receive({ type: 'ready', version: 1 });
    return socket;
  }

  let requestCounter = 0;
  async function call(
    socket: FakeSocket,
    method: string,
    params: unknown,
  ): Promise<Record<string, any>> {
    const id = `req-${++requestCounter}`;
    socket.receive({ type: 'request', id, method, params });
    await runTick();
    const reply = socket.messages().find((message) => message.type === 'response' && message.id === id);
    assert.ok(reply, `missing response for ${method}`);
    return reply;
  }

  return {
    controller,
    host,
    kv,
    state,
    unsupported,
    reads,
    worldWrites,
    leases,
    startedPlacements,
    logs,
    sockets,
    get tick() {
      return tick;
    },
    legacyStartBuildCalls: () => legacyStartBuildCalls,
    flush,
    runTick,
    drain,
    ready,
    call,
  };
}

function compilePlan(
  taskId: string,
  options: {
    origin?: [number, number, number];
    bounds?: { min: [number, number, number]; max: [number, number, number] };
    anchors?: Record<string, [number, number, number]>;
    uniform?: string;
  } = {},
) {
  const bounds = options.bounds ?? {
    min: [0, 0, 0] as [number, number, number],
    max: [3, 1, 3] as [number, number, number],
  };
  const world = new Structure();
  for (let x = bounds.min[0]; x < bounds.max[0]; x++)
    for (let z = bounds.min[2]; z < bounds.max[2]; z++)
      world.set(
        x,
        bounds.min[1],
        z,
        block(options.uniform ?? ((x + z) % 2 === 0 ? 'stone' : 'dirt')),
      );
  if (!options.uniform) world.set(bounds.min[0], bounds.min[1], bounds.min[2], AIR);
  const compiled = compileBuildPlan(world, {
    taskId,
    source: { id: 'integration-fixture' },
    declaredBounds: bounds,
    origin: options.origin ?? [0, 0, 0],
    maxBatchBytes: 300,
    anchors: options.anchors,
  });
  return { plan: compiled.plan as BuildPlan, batches: [...compiled.batches] as BuildPlanBatch[], world };
}

function writeFromPlan(
  plan: BuildPlan,
  batches: readonly BuildPlanBatch[],
  fake: FakePlacementJob,
  verify: 'full' | 'sample' | 'none' = 'full',
) {
  for (const batch of batches) {
    for (const fill of batch.plan.fills) {
      const palette = batch.plan.palette[fill[6]]!;
      const origin = [
        plan.origin[0] + batch.region.min[0],
        plan.origin[1] + batch.region.min[1],
        plan.origin[2] + batch.region.min[2],
      ] as const;
      fake.emitWrite(
        {
          min: [origin[0] + fill[0], origin[1] + fill[1], origin[2] + fill[2]],
          max: [origin[0] + fill[3], origin[1] + fill[4], origin[2] + fill[5]],
        },
        { name: palette.name, states: palette.states ?? {} },
        verify === 'full' ? { checkedCells: (fill[3] - fill[0]) * (fill[4] - fill[1]) * (fill[5] - fill[2]) } : undefined,
      );
    }
  }
}

function compileHollowPlan(
  taskId: string,
  origin: [number, number, number],
  size: [number, number],
) {
  const bounds = {
    min: [0, 0, 0] as [number, number, number],
    max: [size[0], 1, size[1]] as [number, number, number],
  };
  const world = new Structure();
  for (let x = 0; x < size[0]; x++)
    for (let z = 0; z < size[1]; z++)
      if (x === 0 || x === size[0] - 1 || z === 0 || z === size[1] - 1)
        world.set(x, 0, z, block('stone'));
  const compiled = compileBuildPlan(world, {
    taskId,
    source: { id: 'integration-hollow-fixture' },
    declaredBounds: bounds,
    origin,
    maxBatchBytes: 100000,
  });
  return { plan: compiled.plan as BuildPlan, batches: [...compiled.batches] as BuildPlanBatch[], world };
}

async function submitPlan(
  fixture: ReturnType<typeof createFixture>,
  socket: FakeSocket,
  compiled: ReturnType<typeof compilePlan>,
  planOptions?: Record<string, unknown>,
) {
  const planParams =
    planOptions === undefined
      ? { plan: compiled.plan }
      : { plan: compiled.plan, ...planOptions };
  const submit = await fixture.call(socket, 'plan', planParams);
  assert.equal(submit.ok, true, JSON.stringify(submit.error));
  let last = submit;
  for (const batch of compiled.batches) {
    last = await fixture.call(socket, 'planBatch', {
      id: compiled.plan.taskId,
      index: batch.index,
      batch,
    });
    if (!last.ok) break;
  }
  return { submit, last };
}

test('integrated plan calls startPlacement directly, captures snapshot, records writes and leases areas', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const compiled = compilePlan('integrated-plan', {
    origin: [2, 10, 2],
    anchors: { exit: [1, 0, 1] },
  });
  const { last } = await submitPlan(fixture, socket, compiled, { snapshot: true });
  assert.equal(last.ok, true, JSON.stringify(last.error));
  assert.equal(fixture.legacyStartBuildCalls(), 0);
  // Snapshot operation runs across scheduled ticks before placement starts.
  await fixture.drain();
  assert.equal(fixture.startedPlacements.length, 1);
  const placement = fixture.startedPlacements[0]!;
  assert.equal((placement.options as { order?: unknown }).order, 'chunk');
  assert.equal(fixture.leases.length, 1);
  assert.equal(fixture.leases[0]!.released, false);
  const summaryDuring = await fixture.call(socket, 'instance', { id: 'integrated-plan' });
  assert.equal(summaryDuring.ok, true);
  assert.equal(summaryDuring.result.instance.snapshot.state, 'complete');
  assert.equal(summaryDuring.result.instance.snapshot.cells, 9);

  writeFromPlan(compiled.plan, compiled.batches, placement.fake);
  placement.fake.complete();
  await fixture.flush();
  const job = await fixture.call(socket, 'job', { id: 'integrated-plan' });
  assert.equal(job.result.phase, 'done');
  assert.deepEqual(job.result.result.anchors, { exit: { x: 3, y: 10, z: 3 } });
  assert.equal(fixture.leases[0]!.released, true);
  const after = await fixture.call(socket, 'instance', { id: 'integrated-plan' });
  assert.equal(after.ok, true);
  assert.equal(after.result.instance.status, 'complete');
  assert.equal(after.result.instance.recorded.cells, 9);
  assert.equal(after.result.instance.recorded.confirmedCells, 9);
  assert.equal(after.result.instance.snapshot.state, 'complete');
  const list = await fixture.call(socket, 'instances', {});
  assert.equal(list.result.instances.length, 1);
});

test('integrated plan failure and cancellation preserve partial instance records', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const compiled = compilePlan('partial-plan', {
    bounds: { min: [0, 0, 0], max: [4, 1, 1] },
    uniform: 'stone',
  });
  const { last } = await submitPlan(fixture, socket, compiled);
  assert.equal(last.ok, true, JSON.stringify(last.error));
  await fixture.drain();
  const placement = fixture.startedPlacements[0]!;
  // One confirmed cell, then UNLOADED failure.
  placement.fake.emitWrite(
    { min: [0, 0, 0], max: [1, 1, 1] },
    { name: 'minecraft:stone', states: {} },
  );
  placement.fake.fail({
    code: 'UNLOADED',
    reason: 'chunk not loaded',
    stats: {
      blocksWritten: 1,
      fillCalls: 1,
      retries: 0,
      ticks: 1,
      verification: { requested: 'full', applied: 'full', checkedCells: 1, failedCells: 0 },
    },
  });
  await fixture.flush();
  const job = await fixture.call(socket, 'job', { id: 'partial-plan' });
  assert.equal(job.result.phase, 'failed');
  assert.equal(job.result.error.code, 'UNLOADED');
  const summary = await fixture.call(socket, 'instance', { id: 'partial-plan' });
  assert.equal(summary.result.instance.status, 'partial');
  assert.equal(summary.result.instance.recorded.cells, 1);
  assert.equal(summary.result.instance.stopReason.code, 'UNLOADED');
  assert.equal(fixture.leases[0]!.released, true);

  // Cancellation during snapshot waiting cancels before placement and releases the lease.
  const cancelFixture = createFixture({ deferredLease: true });
  t.after(() => cancelFixture.controller.stop());
  const cancelSocket = await cancelFixture.ready();
  const cancelCompiled = compilePlan('cancel-plan', { origin: [10, 0, 0] });
  const { last: cancelLast } = await submitPlan(cancelFixture, cancelSocket, cancelCompiled, {
    snapshot: true,
  });
  assert.equal(cancelLast.ok, true, JSON.stringify(cancelLast.error));
  await cancelFixture.flush();
  // Still waiting for the deferred chunk lease; no placement started yet.
  assert.equal(cancelFixture.startedPlacements.length, 0);
  const cancelReply = await cancelFixture.call(cancelSocket, 'cancel', { id: 'cancel-plan' });
  assert.equal(cancelReply.ok, true);
  await cancelFixture.drain();
  assert.equal(cancelFixture.leases[0]!.released, true);
  assert.equal(cancelFixture.startedPlacements.length, 0);
  const cancelledJob = await cancelFixture.call(cancelSocket, 'job', { id: 'cancel-plan' });
  assert.equal(cancelledJob.result.phase, 'cancelled');
  const cancelledSummary = await cancelFixture.call(cancelSocket, 'instance', { id: 'cancel-plan' });
  assert.equal(cancelledSummary.result.instance.status, 'partial');
  assert.equal(cancelledSummary.result.instance.stopReason.code, 'CANCELLED');
});

test('plan overwrite conflicts require confirmation and permission and transfer ownership before demolition', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const first = compilePlan('owner-a', { origin: [2, 0, 0], bounds: { min: [0, 0, 0], max: [3, 1, 1] } });
  const { last: firstLast } = await submitPlan(fixture, socket, first);
  assert.equal(firstLast.ok, true, JSON.stringify(firstLast.error));
  await fixture.drain();
  const firstPlacement = fixture.startedPlacements[0]!;
  writeFromPlan(first.plan, first.batches, firstPlacement.fake);
  firstPlacement.fake.complete();
  await fixture.flush();

  const overlapping = compilePlan('owner-b', {
    origin: [3, 0, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
  });
  const denied = await fixture.call(socket, 'plan', { plan: overlapping.plan });
  assert.equal(denied.ok, true);
  let deniedBatch: Record<string, any> | undefined;
  for (const batch of overlapping.batches) {
    deniedBatch = await fixture.call(socket, 'planBatch', {
      id: overlapping.plan.taskId,
      index: batch.index,
      batch,
    });
    if (!deniedBatch.ok) break;
  }
  assert.ok(deniedBatch);
  assert.equal(deniedBatch!.ok, false);
  assert.equal(deniedBatch!.error.code, 'CONFLICT');
  assert.equal(fixture.startedPlacements.length, 1, 'overlap without confirmation must not start writing');
  const deniedJob = await fixture.call(socket, 'job', { id: 'owner-b' });
  assert.equal(deniedJob.result.phase, 'failed');
  assert.equal(deniedJob.result.error.code, 'CONFLICT');

  const ownerC = compilePlan('owner-c', {
    origin: [3, 0, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
  });
  const { last: confirmedLast } = await submitPlan(fixture, socket, ownerC, {
    confirmOverwrite: true,
  });
  assert.equal(confirmedLast.ok, true, JSON.stringify(confirmedLast.error));
  await fixture.drain();
  const placementC = fixture.startedPlacements.at(-1)!;
  writeFromPlan(ownerC.plan, ownerC.batches, placementC.fake);
  placementC.fake.complete();
  await fixture.flush();
  const ownerA = await fixture.call(socket, 'instance', { id: 'owner-a' });
  assert.equal(ownerA.result.instance.recorded.cells, 1);
  const ownerB = await fixture.call(socket, 'instance', { id: 'owner-b' });
  assert.equal(ownerB.ok, false);

  // Ownership was trimmed: demolishing owner-a must not remove owner-c's cells.
  fixture.state.set(keyOf(2, 0, 0), { name: 'minecraft:air', states: {} });
  fixture.state.set(keyOf(3, 0, 0), { name: 'minecraft:air', states: {} });
  fixture.state.set(keyOf(4, 0, 0), { name: 'minecraft:dirt', states: {} });
  fixture.state.set(keyOf(5, 0, 0), { name: 'minecraft:stone', states: {} });
  const demolishOwnerA = await fixture.call(socket, 'demolish', { id: 'owner-a' });
  assert.equal(demolishOwnerA.ok, true, JSON.stringify(demolishOwnerA.error));
  await fixture.drain();
  const demoResult = await fixture.call(socket, 'operation', { id: demolishOwnerA.result.id });
  assert.equal(demoResult.result.phase, 'done');
  assert.equal(demoResult.result.result.writtenCells, 0);
  assert.equal(fixture.state.get(keyOf(3, 0, 0))?.name, 'minecraft:air');
  assert.equal(fixture.state.get(keyOf(4, 0, 0))?.name, 'minecraft:dirt');
  assert.equal(fixture.state.get(keyOf(5, 0, 0))?.name, 'minecraft:stone');
  const ownerCAfter = await fixture.call(socket, 'instance', { id: 'owner-c' });
  assert.equal(ownerCAfter.result.instance.recorded.cells, 3);
});

test('authenticated instance demolish/restore/clear operations are precise, safe and bounded', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  // Recorded cells for demolish with one externally modified cell.
  const demolished = compilePlan('demolish-me', {
    origin: [0, 5, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  const { last: demoLast } = await submitPlan(fixture, socket, demolished);
  assert.equal(demoLast.ok, true, JSON.stringify(demoLast.error));
  await fixture.drain();
  fixture.startedPlacements[0]!.fake.emitWrite(
    { min: [0, 5, 0], max: [3, 6, 1] },
    { name: 'minecraft:stone', states: {} },
  );
  fixture.startedPlacements[0]!.fake.complete();
  await fixture.flush();
  // Simulate actual world writes, then externally modify one cell: it must be skipped and reported.
  for (let x = 0; x < 3; x++) fixture.state.set(keyOf(x, 5, 0), { name: 'minecraft:stone', states: {} });
  fixture.state.set(keyOf(1, 5, 0), { name: 'minecraft:gold_block', states: {} });
  const demolishReply = await fixture.call(socket, 'demolish', { id: 'demolish-me' });
  assert.equal(demolishReply.ok, true, JSON.stringify(demolishReply.error));
  const demolishId = demolishReply.result.id as string;
  assert.equal(demolishReply.result.kind, 'demolish');
  await fixture.drain();
  const demolishOp = await fixture.call(socket, 'operation', { id: demolishId });
  assert.equal(demolishOp.result.phase, 'done');
  assert.equal(demolishOp.result.result.skippedByReason.modified, 1);
  assert.equal(demolishOp.result.result.writtenCells, 2);
  assert.equal(fixture.state.get(keyOf(0, 5, 0))?.name, 'minecraft:air');
  assert.equal(fixture.state.get(keyOf(1, 5, 0))?.name, 'minecraft:gold_block');
  assert.equal(fixture.state.get(keyOf(2, 5, 0))?.name, 'minecraft:air');
  assert.equal(fixture.leases.at(-1)!.released, true);

  // Restore requires a complete snapshot; original air is restored for unmodified cells.
  const restorePlan = compilePlan('restore-me', {
    origin: [0, 7, 0],
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    uniform: 'stone',
  });
  const { last: restoreLast } = await submitPlan(fixture, socket, restorePlan, { snapshot: true });
  assert.equal(restoreLast.ok, true, JSON.stringify(restoreLast.error));
  await fixture.drain();
  fixture.startedPlacements[1]!.fake.emitWrite(
    { min: [0, 7, 0], max: [2, 8, 1] },
    { name: 'minecraft:stone', states: {} },
  );
  fixture.startedPlacements[1]!.fake.complete();
  await fixture.flush();
  fixture.state.set(keyOf(0, 7, 0), { name: 'minecraft:stone', states: {} });
  fixture.state.set(keyOf(1, 7, 0), { name: 'minecraft:stone', states: {} });
  fixture.state.set(keyOf(1, 7, 0), { name: 'minecraft:glass', states: {} });
  const restoreReply = await fixture.call(socket, 'restore', { id: 'restore-me' });
  assert.equal(restoreReply.ok, true, JSON.stringify(restoreReply.error));
  const restoreId = restoreReply.result.id as string;
  await fixture.drain();
  const restoreOp = await fixture.call(socket, 'operation', { id: restoreId });
  assert.equal(restoreOp.result.phase, 'done');
  assert.equal(restoreOp.result.result.skippedByReason.modified, 1);
  assert.equal(fixture.state.get(keyOf(0, 7, 0))?.name, 'minecraft:air');
  assert.equal(fixture.state.get(keyOf(1, 7, 0))?.name, 'minecraft:glass');

  // A plan without a snapshot refuses restore synchronously.
  const noSnapshotPlan = compilePlan('no-snapshot-restore', {
    origin: [0, 9, 0],
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    uniform: 'stone',
  });
  await submitPlan(fixture, socket, noSnapshotPlan);
  await fixture.drain();
  fixture.startedPlacements[2]!.fake.emitWrite(
    { min: [0, 9, 0], max: [1, 10, 1] },
    { name: 'minecraft:stone', states: {} },
  );
  fixture.startedPlacements[2]!.fake.complete();
  await fixture.flush();
  const refusedRestore = await fixture.call(socket, 'restore', { id: 'no-snapshot-restore' });
  assert.equal(refusedRestore.ok, false);
  assert.equal(refusedRestore.error.code, 'INVALID');

  // Clear needs explicit confirm, is bounded per tick and independent from instances.
  const noConfirm = await fixture.call(socket, 'clear', {
    box: { min: [0, 0, 20], max: [3, 1, 21] },
  });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.error.code, 'INVALID');
  for (let x = 0; x < 3; x++) fixture.state.set(keyOf(x, 0, 20), { name: 'minecraft:stone', states: {} });
  const beforeInstances = (await fixture.call(socket, 'instances', {})).result.instances.length;
  const readsBeforeClear = fixture.reads.length;
  const clearReply = await fixture.call(socket, 'clear', {
    box: { min: [0, 0, 20], max: [3, 1, 21] },
    confirm: true,
    operationId: 'op-fast-clear',
  });
  assert.equal(clearReply.ok, true, JSON.stringify(clearReply.error));
  const clearId = clearReply.result.id as string;
  assert.equal(clearId, 'op-fast-clear');
  await fixture.drain();
  const clearOp = await fixture.call(socket, 'operation', { id: clearId });
  assert.equal(clearOp.result.phase, 'done');
  assert.equal(clearOp.result.result.mode, 'fast-chunked');
  assert.equal(clearOp.result.result.writtenCells, 3);
  assert.equal(clearOp.result.result.fillCalls, 1);
  assert.equal(clearOp.result.result.readCells, 0);
  assert.equal(clearOp.result.result.verifiedCells, 0);
  assert.equal(fixture.reads.length, readsBeforeClear, 'fast clear must not read cells');
  for (let x = 0; x < 3; x++)
    assert.equal(fixture.state.get(keyOf(x, 0, 20))?.name, 'minecraft:air');
  // Replaying the same operation id and box is idempotent and reuses the operation.
  const leasesAfterClear = fixture.leases.length;
  const replayClear = await fixture.call(socket, 'clear', {
    box: { min: [0, 0, 20], max: [3, 1, 21] },
    confirm: true,
    operationId: 'op-fast-clear',
  });
  assert.equal(replayClear.ok, true, JSON.stringify(replayClear.error));
  assert.equal(replayClear.result.id, clearId);
  assert.equal(replayClear.result.phase, 'done');
  assert.equal(fixture.leases.length, leasesAfterClear);
  const conflictingClear = await fixture.call(socket, 'clear', {
    box: { min: [0, 0, 21], max: [3, 1, 22] },
    confirm: true,
    operationId: 'op-fast-clear',
  });
  assert.equal(conflictingClear.ok, false);
  assert.equal(conflictingClear.error.code, 'CONFLICT');
  const afterInstances = await fixture.call(socket, 'instances', {});
  assert.equal(afterInstances.result.instances.length, beforeInstances);
});

test('default permissions reject clear, protected ranges reject clear, and active operation cancel is bounded', async (t) => {
  const denied = createFixture({
    config: {
      instancePermissions: JSON.stringify({
        build: true,
        overwrite: false,
        demolish: true,
        restore: true,
        clear: false,
      }),
    },
  });
  t.after(() => denied.controller.stop());
  const deniedSocket = await denied.ready();
  const clearDenied = await denied.call(deniedSocket, 'clear', {
    box: { min: [0, 0, 0], max: [1, 1, 1] },
    confirm: true,
  });
  assert.equal(clearDenied.ok, false);
  assert.equal(clearDenied.error.code, 'FORBIDDEN');

  const protectedFixture = createFixture({
    config: {
      protectedAreas: JSON.stringify([{ min: [1, 0, 0], max: [2, 1, 1] }]),
    },
  });
  t.after(() => protectedFixture.controller.stop());
  const protectedSocket = await protectedFixture.ready();
  const protectedClear = await protectedFixture.call(protectedSocket, 'clear', {
    box: { min: [0, 0, 0], max: [3, 1, 1] },
    confirm: true,
  });
  assert.equal(protectedClear.ok, false);
  assert.equal(protectedClear.error.code, 'FORBIDDEN');

  // Bounded demolition can be cancelled after one tick without further writes.
  const bounded = createFixture({
    addonOptions: {
      instanceLimits: { maxReadsPerTick: 1, maxWritesPerTick: 1, maxWriteCallsPerTick: 1 },
    },
  });
  t.after(() => bounded.controller.stop());
  const boundedSocket = await bounded.ready();
  const plan = compilePlan('bounded-demolish', {
    origin: [0, 0, 0],
    bounds: { min: [0, 0, 0], max: [4, 1, 1] },
    uniform: 'stone',
  });
  await submitPlan(bounded, boundedSocket, plan);
  await bounded.drain();
  bounded.startedPlacements[0]!.fake.emitWrite(
    { min: [0, 0, 0], max: [4, 1, 1] },
    { name: 'minecraft:stone', states: {} },
  );
  bounded.startedPlacements[0]!.fake.complete();
  await bounded.flush();
  for (let x = 0; x < 4; x++) bounded.state.set(keyOf(x, 0, 0), { name: 'minecraft:stone', states: {} });
  const opReply = await bounded.call(boundedSocket, 'demolish', { id: 'bounded-demolish' });
  assert.equal(opReply.ok, true, JSON.stringify(opReply.error));
  const opId = opReply.result.id as string;
  // The call above already advanced one tick; run one more slice then cancel.
  await bounded.runTick();
  const cancelReply = await bounded.call(boundedSocket, 'cancelOperation', { id: opId });
  assert.equal(cancelReply.ok, true, JSON.stringify(cancelReply.error));
  assert.equal(cancelReply.result.phase, 'cancelled');
  const writesAtCancel = bounded.worldWrites.length;
  await bounded.drain();
  assert.equal(bounded.worldWrites.length, writesAtCancel, 'cancelled operation must not write further');
  const instance = await bounded.call(boundedSocket, 'instance', { id: 'bounded-demolish' });
  assert.ok(instance.result.instance.recorded.cells > 0);
  assert.ok(instance.result.instance.recorded.cells < 4);
});

test('ProgramV1 respects protected areas and no-snapshot baseline demolition preserves pre-existing same blocks', async (t) => {
  const protectedFixture = createFixture({
    config: { protectedAreas: JSON.stringify([{ min: [1, 0, 0], max: [2, 1, 1] }]) },
  });
  t.after(() => protectedFixture.controller.stop());
  const protectedSocket = await protectedFixture.ready();
  const rejected = await protectedFixture.call(protectedSocket, 'build', {
    id: 'protected-program',
    program: JSON.stringify({
      version: 1,
      id: 'protected-program',
      bounds: { min: [0, 0, 0], max: [2, 1, 2] },
      body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone' }],
    }),
    origin: { x: 0, y: 0, z: 0 },
    dimension: 'overworld',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'FORBIDDEN');
  assert.match(rejected.error.message, /protected area/);
  assert.equal(protectedFixture.legacyStartBuildCalls(), 0);

  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const plan = compilePlan('no-snapshot-safe', {
    origin: [0, 5, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  // One cell already had the target stone before construction.
  fixture.state.set(keyOf(0, 5, 0), { name: 'minecraft:stone', states: {} });
  const { last } = await submitPlan(fixture, socket, plan);
  assert.equal(last.ok, true, JSON.stringify(last.error));
  await fixture.drain();
  const placement = fixture.startedPlacements[0]!;
  writeFromPlan(plan.plan, plan.batches, placement.fake);
  placement.fake.complete();
  await fixture.flush();
  for (let x = 0; x < 3; x++)
    fixture.state.set(keyOf(x, 5, 0), { name: 'minecraft:stone', states: {} });
  fixture.state.set(keyOf(2, 5, 0), { name: 'minecraft:gold_block', states: {} });
  const summaryBefore = await fixture.call(socket, 'instance', { id: 'no-snapshot-safe' });
  assert.equal(summaryBefore.result.instance.baseline.state, 'complete');
  assert.equal(summaryBefore.result.instance.baseline.sameCells, 1);
  assert.equal(summaryBefore.result.instance.snapshot.state, 'none');
  const demolishReply = await fixture.call(socket, 'demolish', { id: 'no-snapshot-safe' });
  assert.equal(demolishReply.ok, true, JSON.stringify(demolishReply.error));
  await fixture.drain();
  const op = await fixture.call(socket, 'operation', { id: demolishReply.result.id });
  assert.equal(op.result.phase, 'done');
  assert.equal(op.result.result.writtenCells, 1);
  assert.equal(op.result.result.skippedByReason['preexisting-same'], 1);
  assert.equal(op.result.result.skippedByReason.modified, 1);
  assert.equal(fixture.state.get(keyOf(0, 5, 0))?.name, 'minecraft:stone');
  assert.equal(fixture.state.get(keyOf(1, 5, 0))?.name, 'minecraft:air');
  assert.equal(fixture.state.get(keyOf(2, 5, 0))?.name, 'minecraft:gold_block');
});

test('confirmed same-material overwrite preserves original instance ownership and avoids deleting pre-existing blocks', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const plan = compilePlan('same-material-a', {
    origin: [0, 7, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  fixture.state.set(keyOf(0, 7, 0), { name: 'minecraft:stone', states: {} });
  const { last: lastA } = await submitPlan(fixture, socket, plan);
  assert.equal(lastA.ok, true, JSON.stringify(lastA.error));
  await fixture.drain();
  const placementA = fixture.startedPlacements.at(-1)!;
  writeFromPlan(plan.plan, plan.batches, placementA.fake);
  placementA.fake.complete();
  await fixture.flush();
  for (let x = 0; x < 3; x++)
    fixture.state.set(keyOf(x, 7, 0), { name: 'minecraft:stone', states: {} });

  const planB = compilePlan('same-material-b', {
    origin: [0, 7, 0],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  const { last: lastB } = await submitPlan(fixture, socket, planB, { confirmOverwrite: true });
  assert.equal(lastB.ok, true, JSON.stringify(lastB.error));
  await fixture.drain();
  const placementB = fixture.startedPlacements.at(-1)!;
  writeFromPlan(planB.plan, planB.batches, placementB.fake);
  placementB.fake.complete();
  await fixture.flush();
  const summaryA = await fixture.call(socket, 'instance', { id: 'same-material-a' });
  assert.equal(summaryA.result.instance.recorded.cells, 3);
  const summaryB = await fixture.call(socket, 'instance', { id: 'same-material-b' });
  assert.equal(summaryB.result.instance.baseline.sameCells, 3);

  const demoB = await fixture.call(socket, 'demolish', { id: 'same-material-b' });
  assert.equal(demoB.ok, true, JSON.stringify(demoB.error));
  await fixture.drain();
  const demoBOp = await fixture.call(socket, 'operation', { id: demoB.result.id });
  assert.equal(demoBOp.result.phase, 'done');
  assert.equal(demoBOp.result.result.writtenCells, 0);
  assert.equal(demoBOp.result.result.skippedByReason['preexisting-same'], 3);
  for (let x = 0; x < 3; x++)
    assert.equal(fixture.state.get(keyOf(x, 7, 0))?.name, 'minecraft:stone');

  fixture.state.set(keyOf(2, 7, 0), { name: 'minecraft:gold_block', states: {} });
  const demoA = await fixture.call(socket, 'demolish', { id: 'same-material-a' });
  assert.equal(demoA.ok, true, JSON.stringify(demoA.error));
  await fixture.drain();
  const demoAOp = await fixture.call(socket, 'operation', { id: demoA.result.id });
  assert.equal(demoAOp.result.phase, 'done');
  assert.equal(demoAOp.result.result.writtenCells, 1);
  assert.equal(demoAOp.result.result.skippedByReason['preexisting-same'], 1);
  assert.equal(demoAOp.result.result.skippedByReason.modified, 1);
  assert.equal(fixture.state.get(keyOf(0, 7, 0))?.name, 'minecraft:stone');
  assert.equal(fixture.state.get(keyOf(1, 7, 0))?.name, 'minecraft:air');
  assert.equal(fixture.state.get(keyOf(2, 7, 0))?.name, 'minecraft:gold_block');
});


test('integrated plans use chunk order and tuned limits, with configurable conservative budget and instance reads', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const compiled = compilePlan('tuned-plan', {
    origin: [1, 1, 1],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  const { last } = await submitPlan(fixture, socket, compiled);
  assert.equal(last.ok, true, JSON.stringify(last.error));
  await fixture.drain();
  const placement = fixture.startedPlacements[0]!;
  const options = placement.options as {
    order?: unknown;
    batchMode?: unknown;
    limits?: Record<string, number>;
  };
  assert.equal(options.order, ADDON_PLAN_ORDER);
  assert.equal(options.batchMode, ADDON_PLAN_BATCH_MODE);
  assert.equal(options.order, 'chunk');
  assert.equal(options.batchMode, 'hybrid');
  assert.equal(options.limits?.blocksPerTick, ADDON_PLAN_BUDGET.blocksPerTick);
  assert.equal(options.limits?.callsPerTick, ADDON_PLAN_BUDGET.callsPerTick);
  assert.equal(options.limits?.stepsPerTick, ADDON_PLAN_BUDGET.stepsPerTick);
  placement.fake.complete();
  await fixture.flush();

  const conservative = createFixture({
    config: {
      planLimits: JSON.stringify(ADDON_PLAN_BUDGET_CONSERVATIVE),
      planOrder: 'layer',
      planBatchMode: 'boxes',
      instanceLimits: JSON.stringify({
        maxReadsPerTick: 1,
        maxWritesPerTick: 2,
        maxWriteCallsPerTick: 1,
      }),
    },
  });
  t.after(() => conservative.controller.stop());
  const conservativeSocket = await conservative.ready();
  const conservativePlan = compilePlan('conservative-plan', {
    origin: [2, 2, 2],
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    uniform: 'stone',
  });
  const { last: conservativeLast } = await submitPlan(conservative, conservativeSocket, conservativePlan);
  assert.equal(conservativeLast.ok, true, JSON.stringify(conservativeLast.error));
  await conservative.drain();
  const conservativePlacement = conservative.startedPlacements[0]!;
  const conservativeOptions = conservativePlacement.options as {
    order?: unknown;
    batchMode?: unknown;
    limits?: Record<string, number>;
  };
  assert.equal(conservativeOptions.order, 'layer');
  assert.equal(conservativeOptions.batchMode, 'boxes');
  assert.equal(conservativeOptions.limits?.blocksPerTick, 512);
  assert.equal(conservativeOptions.limits?.callsPerTick, 16);
  assert.equal(conservativeOptions.limits?.stepsPerTick, 8);
  const baselineReadTicks = new Set(conservative.reads.map((entry) => entry.tick));
  assert.ok(baselineReadTicks.size >= 3, 'maxReadsPerTick:1 spreads baseline reads over ticks');
  conservativePlacement.fake.complete();
  await conservative.flush();
});

test('buffered plan writes flush on the configured tick or cell bound and stay recoverable', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const compiled = compilePlan('flush-time-bound', {
    origin: [1, 1, 1],
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    uniform: 'stone',
  });
  const { last } = await submitPlan(fixture, socket, compiled);
  assert.equal(last.ok, true, JSON.stringify(last.error));
  await fixture.drain();
  const placement = fixture.startedPlacements[0]!;
  placement.fake.emitWrite(
    { min: [1, 1, 1], max: [2, 2, 2] },
    { name: 'minecraft:stone', states: {} },
  );
  for (let index = 0; index < 14; index++) await fixture.runTick();
  // The call itself advances one tick (total 15 < 16), so no flush yet.
  const beforeFlush = await fixture.call(socket, 'instance', { id: 'flush-time-bound' });
  assert.equal(beforeFlush.result.instance.recorded.cells, 0);
  await fixture.runTick();
  const afterFlush = await fixture.call(socket, 'instance', { id: 'flush-time-bound' });
  assert.equal(afterFlush.result.instance.recorded.cells, 1);
  placement.fake.complete();
  await fixture.flush();
  const job = await fixture.call(socket, 'job', { id: 'flush-time-bound' });
  assert.equal(job.result.phase, 'done');
  assert.ok((job.result.timings?.flushCount ?? 0) >= 1);

  const cellFixture = createFixture({
    config: {
      bounds: JSON.stringify({ min: [-32, 0, -32], max: [64, 32, 64] }),
    },
  });
  t.after(() => cellFixture.controller.stop());
  const cellSocket = await cellFixture.ready();
  const cellPlan = compilePlan('flush-cell-bound', {
    origin: [0, 0, 0],
    bounds: { min: [0, 0, 0], max: [64, 1, 32] },
    uniform: 'stone',
  });
  const { last: cellLast } = await submitPlan(cellFixture, cellSocket, cellPlan);
  assert.equal(cellLast.ok, true, JSON.stringify(cellLast.error));
  await cellFixture.drain();
  const cellPlacement = cellFixture.startedPlacements[0]!;
  cellPlacement.fake.emitWrite(
    { min: [0, 0, 0], max: [64, 1, 32] },
    { name: 'minecraft:stone', states: {} },
  );
  await cellFixture.runTick();
  const cellAfter = await cellFixture.call(cellSocket, 'instance', { id: 'flush-cell-bound' });
  assert.equal(cellAfter.result.instance.recorded.cells, 2048);
  cellPlacement.fake.complete();
  await cellFixture.flush();
});


test('force-clear HTTP path requires clear permission/confirm, rejects conflicts/protected boxes, and clears the actual bounding box', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const socket = await fixture.ready();
  const origin: [number, number, number] = [0, 5, 0];
  const target = compileHollowPlan('force-hollow', origin, [5, 5]);
  await submitPlan(fixture, socket, target);
  await fixture.drain();
  const placement = fixture.startedPlacements.at(-1)!;
  writeFromPlan(target.plan, target.batches, placement.fake);
  placement.fake.complete();
  await fixture.flush();
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) {
      if (x === 0 || x === 4 || z === 0 || z === 4)
        fixture.state.set(keyOf(x, 5, z), { name: 'minecraft:stone', states: {} });
    }
  fixture.state.set(keyOf(2, 5, 2), { name: 'minecraft:gold_block', states: {} });
  fixture.state.set(keyOf(-1, 5, 0), { name: 'minecraft:gold_block', states: {} });
  fixture.state.set(keyOf(5, 5, 2), { name: 'minecraft:gold_block', states: {} });

  const missingConfirm = await fixture.call(socket, 'demolish', {
    id: 'force-hollow',
    forceClear: true,
  });
  assert.equal(missingConfirm.ok, false);
  assert.equal(missingConfirm.error.code, 'INVALID');
  const withReplacement = await fixture.call(socket, 'demolish', {
    id: 'force-hollow',
    forceClear: true,
    confirm: true,
    replacement: { name: 'minecraft:dirt' },
  });
  assert.equal(withReplacement.ok, false);
  assert.equal(withReplacement.error.code, 'INVALID');

  const center = compilePlan('center-owner', {
    origin: [2, 5, 2],
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    uniform: 'dirt',
  });
  await submitPlan(fixture, socket, center);
  await fixture.drain();
  const centerPlacement = fixture.startedPlacements.at(-1)!;
  writeFromPlan(center.plan, center.batches, centerPlacement.fake);
  centerPlacement.fake.complete();
  await fixture.flush();
  fixture.state.set(keyOf(2, 5, 2), { name: 'minecraft:dirt', states: {} });
  const conflict = await fixture.call(socket, 'demolish', {
    id: 'force-hollow',
    forceClear: true,
    confirm: true,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'CONFLICT');
  assert.equal(fixture.state.get(keyOf(2, 5, 2))?.name, 'minecraft:dirt');
  assert.equal(fixture.state.get(keyOf(-1, 5, 0))?.name, 'minecraft:gold_block');

  // Separate fixture without another instance: verify success, no reads, lease release and idempotency.
  const success = createFixture();
  t.after(() => success.controller.stop());
  const successSocket = await success.ready();
  const target2 = compileHollowPlan('force-success', origin, [5, 5]);
  await submitPlan(success, successSocket, target2);
  await success.drain();
  const placement2 = success.startedPlacements.at(-1)!;
  writeFromPlan(target2.plan, target2.batches, placement2.fake);
  placement2.fake.complete();
  await success.flush();
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) {
      if (x === 0 || x === 4 || z === 0 || z === 4)
        success.state.set(keyOf(x, 5, z), { name: 'minecraft:stone', states: {} });
    }
  success.state.set(keyOf(2, 5, 2), { name: 'minecraft:gold_block', states: {} });
  success.state.set(keyOf(-1, 5, 0), { name: 'minecraft:gold_block', states: {} });
  const readsBefore = success.reads.length;
  const reply = await success.call(successSocket, 'demolish', {
    id: 'force-success',
    forceClear: true,
    confirm: true,
    operationId: 'op-force-success',
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(reply.result.kind, 'force-clear');
  assert.deepEqual(reply.result.box, { min: [0, 5, 0], max: [5, 6, 5] });
  await success.drain();
  const op = await success.call(successSocket, 'operation', { id: 'op-force-success' });
  assert.equal(op.result.phase, 'done');
  assert.equal(op.result.result.kind, 'force-clear');
  assert.equal(op.result.result.mode, 'force-clear');
  assert.equal(op.result.result.totalCells, 25);
  assert.equal(op.result.result.writtenCells, 25);
  assert.equal(op.result.result.fillCalls, 1);
  assert.equal(op.result.result.readCells, 0);
  assert.equal(op.result.result.verifiedCells, 0);
  assert.equal(op.result.result.status, 'demolished');
  assert.match(op.result.result.warning, /extra blocks/i);
  assert.equal(success.reads.length, readsBefore, 'fast force-clear must not read cells');
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++)
      assert.equal(success.state.get(keyOf(x, 5, z))?.name, 'minecraft:air');
  assert.equal(success.state.get(keyOf(-1, 5, 0))?.name, 'minecraft:gold_block');
  assert.equal(success.leases.at(-1)!.released, true);
  const instance = await success.call(successSocket, 'instance', { id: 'force-success' });
  assert.equal(instance.result.instance.status, 'demolished');
  assert.equal(instance.result.instance.recorded.cells, 0);
  assert.equal(instance.result.instance.lastOperation.kind, 'force-clear');
  const leasesAfter = success.leases.length;
  const replay = await success.call(successSocket, 'demolish', {
    id: 'force-success',
    forceClear: true,
    confirm: true,
    operationId: 'op-force-success',
  });
  assert.equal(replay.ok, true, JSON.stringify(replay.error));
  assert.equal(replay.result.id, 'op-force-success');
  assert.equal(success.leases.length, leasesAfter);
});

test('force-clear and fast clear rejection paths honor permissions, protected areas, active work, and lease cleanup on cancel', async (t) => {
  const denied = createFixture({
    config: {
      instancePermissions: JSON.stringify({
        build: true,
        overwrite: false,
        demolish: true,
        restore: true,
        clear: false,
      }),
    },
  });
  t.after(() => denied.controller.stop());
  const deniedSocket = await denied.ready();
  const deniedReply = await denied.call(deniedSocket, 'demolish', {
    id: 'any-instance',
    forceClear: true,
    confirm: true,
  });
  assert.equal(deniedReply.ok, false);
  assert.equal(deniedReply.error.code, 'FORBIDDEN');

  const protectedFixture = createFixture({
    config: { protectedAreas: JSON.stringify([{ min: [2, 5, 2], max: [3, 6, 3] }]) },
  });
  t.after(() => protectedFixture.controller.stop());
  const protectedSocket = await protectedFixture.ready();
  const target = compileHollowPlan('force-protected', [0, 5, 0], [5, 5]);
  await submitPlan(protectedFixture, protectedSocket, target);
  await protectedFixture.drain();
  const placement = protectedFixture.startedPlacements.at(-1)!;
  writeFromPlan(target.plan, target.batches, placement.fake);
  placement.fake.complete();
  await protectedFixture.flush();
  const protectedReply = await protectedFixture.call(protectedSocket, 'demolish', {
    id: 'force-protected',
    forceClear: true,
    confirm: true,
  });
  assert.equal(protectedReply.ok, false);
  assert.equal(protectedReply.error.code, 'FORBIDDEN');

  // Cancel a multi-chunk force-clear: lease is released, no further writes, status restored.
  const cancelFixture = createFixture({
    addonOptions: { instanceLimits: { maxWriteCallsPerTick: 1 } },
  });
  t.after(() => cancelFixture.controller.stop());
  const cancelSocket = await cancelFixture.ready();
  const wide = compilePlan('force-cancel-http', {
    origin: [0, 5, 0],
    bounds: { min: [0, 0, 0], max: [18, 1, 2] },
    uniform: 'stone',
  });
  await submitPlan(cancelFixture, cancelSocket, wide);
  await cancelFixture.drain();
  const widePlacement = cancelFixture.startedPlacements.at(-1)!;
  writeFromPlan(wide.plan, wide.batches, widePlacement.fake);
  widePlacement.fake.complete();
  await cancelFixture.flush();
  const reply = await cancelFixture.call(cancelSocket, 'demolish', {
    id: 'force-cancel-http',
    forceClear: true,
    confirm: true,
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const opId = reply.result.id as string;
  // Cancel after the first slice; no writes may happen after cancellation settles.
  const cancel = await cancelFixture.call(cancelSocket, 'cancelOperation', { id: opId });
  assert.equal(cancel.ok, true, JSON.stringify(cancel.error));
  assert.equal(cancel.result.phase, 'cancelled');
  const writesAtCancel = cancelFixture.worldWrites.length;
  assert.ok(writesAtCancel >= 1);
  await cancelFixture.drain();
  assert.equal(cancelFixture.worldWrites.length, writesAtCancel);
  assert.equal(cancelFixture.leases.at(-1)!.released, true);
  const instance = await cancelFixture.call(cancelSocket, 'instance', { id: 'force-cancel-http' });
  assert.equal(instance.result.instance.status, 'complete');
  assert.ok(instance.result.instance.recorded.cells > 0);
});
