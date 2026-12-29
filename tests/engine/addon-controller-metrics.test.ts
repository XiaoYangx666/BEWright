import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dimension } from '@minecraft/server';
import type { SecretString } from '@minecraft/server-admin';
import type { HttpHeader } from '@minecraft/server-net';
import type { BuildJob, BuildOptions, BuildProgress, BuildResult } from '@bewright/bedrock';
import { Structure, block, compileBuildPlan, type PlacementPlan } from '@bewright/core';
import {
  createAddonController,
  type AddonHost,
  type AddonRawConfig,
  type AddonSocket,
} from '../../apps/addon/src/controller.js';
import type {
  InstancePropertyStore,
  InstanceWorldHost,
} from '../../apps/addon/src/instances.js';

const TOKEN = 'Bearer controller-metrics-secret';
const config: AddonRawConfig = {
  url: 'ws://127.0.0.1:4100/mc/ws',
  bounds: JSON.stringify({ min: [-16, 0, -16], max: [32, 32, 32] }),
  token: TOKEN,
  verification: 'full',
  instancePermissions: JSON.stringify({
    build: true,
    overwrite: true,
    demolish: true,
    restore: true,
    clear: true,
  }),
};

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

type FakePlacement = {
  job: BuildJob;
  options: Partial<BuildOptions>;
  emitWrite(bounds: { min: [number, number, number]; max: [number, number, number] }): void;
  complete(): void;
};

function createFakePlacement(options: Partial<BuildOptions>): FakePlacement {
  const progress: { -readonly [K in keyof BuildProgress]: BuildProgress[K] } = {
    phase: 'validating',
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };
  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  let settled = false;
  const job: BuildJob = {
    cancel() {
      if (settled) return;
      settled = true;
      progress.phase = 'cancelled';
      rejectDone(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    },
    done,
    progress,
  };
  return {
    job,
    options,
    emitWrite(bounds) {
      progress.phase = 'writing';
      progress.totalBlocks = 2048;
      progress.blocksWritten += 2048;
      options.hooks?.onBoxWritten?.({
        bounds,
        state: { name: 'minecraft:stone', states: {} },
        blocks: 2048,
        blocksWritten: progress.blocksWritten,
        fillCalls: 1,
        verification: {
          requested: 'full',
          applied: 'full',
          checkedCells: 2048,
          failedCells: 0,
        },
      });
    },
    complete() {
      if (settled) return;
      settled = true;
      progress.phase = 'done';
      progress.blocksWritten = 2048;
      progress.totalBlocks = 2048;
      resolveDone({
        bounds: { min: [0, 0, 0], max: [16, 8, 16] },
        anchors: {},
        stats: {
          blocksWritten: 2048,
          fillCalls: 1,
          retries: 0,
          ticks: 1,
          mergedBoxes: 1,
          verification: {
            requested: 'full',
            applied: 'full',
            checkedCells: 2048,
            failedCells: 0,
          },
        },
      });
    },
  };
}

async function createFixture() {
  let tick = 1;
  let scheduled: Array<() => void> = [];
  const timeouts = new Map<number, { at: number; callback: () => void }>();
  let nextTimeout = 0;
  const sockets: FakeSocket[] = [];
  const placements: FakePlacement[] = [];
  const kvMap = new Map<string, string>();
  let totalBytesCalls = 0;
  let rawSetCalls = 0;
  let rawRemoveCalls = 0;
  const kv: InstancePropertyStore = {
    get: (key) => kvMap.get(key),
    set(key, value) {
      rawSetCalls++;
      kvMap.set(key, value);
    },
    remove(key) {
      rawRemoveCalls++;
      kvMap.delete(key);
    },
    listKeys(prefix) {
      return [...kvMap.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    totalBytes() {
      totalBytesCalls++;
      let total = 0;
      for (const [key, value] of kvMap) total += key.length + value.length;
      return total;
    },
  };
  const world: InstanceWorldHost = {
    readBlock(location) {
      void location;
      return { state: { name: 'minecraft:air', states: {} } };
    },
    writeBox() {
      // small controller/metrics fixture does not need world mutation
    },
  };
  const overworld = {
    id: 'overworld',
    heightRange: { min: -64, max: 320 },
  } as unknown as Dimension;
  const host: AddonHost = {
    readConfig: () => config,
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
    getWorldId: () => 'controller-metrics-world',
    getOverworld: () => overworld,
    getPlayers: () => [],
    inspectBlocks: () => [],
    resolveBlockState(state) {
      return { name: state.name, states: { ...state.states } };
    },
    startBuild() {
      throw new Error('legacy startBuild must not be used by integrated plan');
    },
    startPlacement(plan: PlacementPlan | unknown, options: Partial<BuildOptions>) {
      void plan;
      const fake = createFakePlacement(options);
      placements.push(fake);
      return fake.job;
    },
    instanceHost: { kv, world },
    acquireAreaLease() {
      return { ready: Promise.resolve(), release() {} };
    },
    log() {},
  };
  const controller = createAddonController(host, { maxPlanBytes: 4_000_000 });
  controller.start();
  await new Promise((resolve) => setImmediate(resolve));
  const socket = sockets.at(-1)!;
  socket.receive({ type: 'ready', version: 1 });

  async function flush(): Promise<void> {
    for (let index = 0; index < 4; index++) await new Promise((resolve) => setImmediate(resolve));
  }
  async function runTick(): Promise<void> {
    const callbacks = scheduled;
    scheduled = [];
    tick++;
    for (const callback of callbacks) callback();
    await flush();
  }
  async function drain(maxTicks = 300): Promise<void> {
    await flush();
    let rounds = 0;
    while (scheduled.length > 0) {
      if (rounds++ > maxTicks) throw new Error('drain limit');
      await runTick();
    }
  }
  let requestCounter = 0;
  async function call(method: string, params: unknown): Promise<Record<string, any>> {
    const id = `req-${++requestCounter}`;
    socket.receive({ type: 'request', id, method, params });
    await runTick();
    const reply = socket.messages().find(
      (message) => message.type === 'response' && message.id === id,
    );
    assert.ok(reply, `missing response for ${method}`);
    return reply;
  }
  return {
    controller,
    placements,
    kvMap,
    get totalBytesCalls() {
      return totalBytesCalls;
    },
    get rawSetCalls() {
      return rawSetCalls;
    },
    get rawRemoveCalls() {
      return rawRemoveCalls;
    },
    socket,
    flush,
    runTick,
    drain,
    call,
  };
}

test('controller caches expensive instance summaries across polls and reports per-flush write metrics', async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.controller.stop());

  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [16, 8, 16] }, block('stone'));
  const compiled = compileBuildPlan(world, {
    taskId: 'controller-metrics-plan',
    source: { id: 'controller-metrics-fixture' },
    declaredBounds: { min: [0, 0, 0], max: [16, 8, 16] },
    origin: [0, 0, 0],
    maxBatchBytes: 100_000,
  });
  const submit = await fixture.call('plan', { plan: compiled.plan });
  assert.equal(submit.ok, true, JSON.stringify(submit.error));
  for (const batch of compiled.batches) {
    const reply = await fixture.call('planBatch', {
      id: compiled.plan.taskId,
      index: batch.index,
      batch,
    });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
  }
  await fixture.drain();
  assert.equal(fixture.placements.length, 1);
  const placement = fixture.placements[0]!;

  // Repeated job/instance polls with no instance mutation should reuse the
  // cached summary instead of serializing the record for storage/byte metrics.
  const beforePolls = fixture.totalBytesCalls;
  for (let index = 0; index < 5; index++) {
    const job = await fixture.call('job', { id: compiled.plan.taskId });
    assert.equal(job.ok, true);
    assert.equal(job.result.phase, 'validating');
  }
  const afterFirstPollBatch = fixture.totalBytesCalls;
  assert.ok(
    afterFirstPollBatch - beforePolls <= 1,
    `repeated job polls should compute at most one fresh summary, got ${afterFirstPollBatch - beforePolls}`,
  );
  const beforeSecondPollBatch = fixture.totalBytesCalls;
  for (let index = 0; index < 5; index++) {
    await fixture.call('job', { id: compiled.plan.taskId });
    await fixture.call('instance', { id: compiled.plan.taskId });
  }
  assert.equal(
    fixture.totalBytesCalls,
    beforeSecondPollBatch,
    'cache hits must not recompute instance storage/summary on every poll',
  );

  // One 2048-cell hook write reaches ADDON_PLAN_FLUSH.maxCells and flushes on
  // the next scheduled tick; verify the flush record/summary invalidation.
  const rawSetsBefore = fixture.rawSetCalls;
  placement.emitWrite({ min: [0, 0, 0], max: [16, 8, 16] });
  await fixture.runTick();
  const rawSetsAfterFlush = fixture.rawSetCalls;
  const afterFlushJob = await fixture.call('job', { id: compiled.plan.taskId });
  assert.equal(afterFlushJob.result.phase, 'writing', JSON.stringify(afterFlushJob.result));
  const flushRecords = afterFlushJob.result.timings.flushRecords as any[];
  assert.equal(flushRecords.length, 1);
  assert.equal(flushRecords[0].kind, 'periodic');
  assert.equal(flushRecords[0].cells, 2048);
  assert.equal(flushRecords[0].boxes, 1);
  assert.equal(flushRecords[0].ok, true);
  assert.ok(flushRecords[0].propertySets > 0);
  assert.ok(flushRecords[0].propertySetBytes > 0);
  assert.equal(
    flushRecords[0].propertySets,
    rawSetsAfterFlush - rawSetsBefore,
    'flush propertySets should count actual property-store set calls',
  );
  assert.equal(afterFlushJob.result.timings.flushCount, 1);
  assert.equal(afterFlushJob.result.instance.recorded.cells, 2048);
  assert.equal(afterFlushJob.result.instance.recorded.confirmedCells, 2048);

  const beforePostFlushPolls = fixture.totalBytesCalls;
  for (let index = 0; index < 4; index++) {
    await fixture.call('job', { id: compiled.plan.taskId });
  }
  assert.equal(
    fixture.totalBytesCalls,
    beforePostFlushPolls,
    'post-flush polls should reuse the newly cached summary',
  );

  placement.complete();
  await fixture.flush();
  const terminal = await fixture.call('job', { id: compiled.plan.taskId });
  assert.equal(terminal.result.phase, 'done');
  const terminalFlushRecords = terminal.result.timings.flushRecords as any[];
  assert.equal(terminalFlushRecords.length, 2);
  assert.equal(terminalFlushRecords[1].kind, 'complete');
  assert.equal(terminalFlushRecords[1].ok, true);
  assert.ok(terminalFlushRecords[1].propertySets > 0);
  assert.ok(terminalFlushRecords[1].propertySetBytes > 0);
  assert.equal(terminal.result.instance.status, 'complete');
  assert.equal(terminal.result.instance.recorded.cells, 2048);
  assert.equal(terminal.result.instance.recorded.confirmedCells, 2048);

  const beforeTerminalPolls = fixture.totalBytesCalls;
  for (let index = 0; index < 4; index++) {
    const job = await fixture.call('job', { id: compiled.plan.taskId });
    assert.equal(job.result.instance.status, 'complete');
  }
  assert.equal(
    fixture.totalBytesCalls,
    beforeTerminalPolls,
    'terminal job polls should reuse cached summary',
  );
  const firstList = await fixture.call('instances', {});
  assert.equal(firstList.result.instances.length, 1);
  const afterFirstList = fixture.totalBytesCalls;
  for (let index = 0; index < 3; index++) {
    const list = await fixture.call('instances', {});
    assert.equal(list.result.instances.length, 1);
  }
  assert.equal(fixture.totalBytesCalls, afterFirstList, 'repeated instance list polls should be cached');
});
