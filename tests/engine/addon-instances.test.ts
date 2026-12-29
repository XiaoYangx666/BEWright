import assert from 'node:assert/strict';
import test from 'node:test';
import { AIR, Structure, block, compilePlacementPlan, type Box, type State, type Vec3 } from '@bewright/core';
import {
  FAST_CLEAR_MAX_BOX_VOLUME,
  InstanceError,
  InstanceStore,
  boxVolume,
  combinePlacementPlans,
  createInstanceManager,
  digestValue,
  planFastClearBoxes,
  serializeInstance,
  type BatchWrite,
  type BlockPlacementPlan,
  type InstanceManager,
  type InstanceManagerHost,
  type InstanceManagerOptions,
  type InstancePropertyStore,
  type WriteOutcome,
} from '../../apps/addon/src/instances.js';

class FakeKV implements InstancePropertyStore {
  readonly map = new Map<string, string>();
  get(key: string): string | undefined {
    return this.map.get(key);
  }
  set(key: string, value: string): void {
    this.map.set(key, value);
  }
  remove(key: string): void {
    this.map.delete(key);
  }
  listKeys(prefix: string): string[] {
    return [...this.map.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
  totalBytes(): number {
    let total = 0;
    for (const [key, value] of this.map) total += key.length + value.length;
    return total;
  }
}

const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
const chunkKey = (x: number, z: number) => `${Math.floor(x / 16)},${Math.floor(z / 16)}`;

class FakeWorld {
  readonly state = new Map<string, State>();
  readonly unsupported = new Map<string, string>();
  readonly unloadedChunks = new Set<string>();
  readonly readsByTick = new Map<number, number>();
  readonly writeCallsByTick = new Map<number, number>();
  readonly writesByTick = new Map<number, number>();
  readonly operations: Array<{ tick: number; kind: 'read' | 'write'; box?: Box; state?: State; at: Vec3 }> = [];
  failWrites = false;

  get(x: number, y: number, z: number): State {
    return this.state.get(cellKey(x, y, z)) ?? AIR;
  }

  set(x: number, y: number, z: number, state: State): void {
    this.state.set(cellKey(x, y, z), state);
  }

  readBlock(location: Vec3) {
    const [x, y, z] = location;
    if (this.unloadedChunks.has(chunkKey(x, z)))
      throw Object.assign(new Error('chunk not loaded'), { code: 'UNLOADED_CHUNK' });
    const read = (this.readsByTick.get(currentTick!) ?? 0) + 1;
    this.readsByTick.set(currentTick!, read);
    this.operations.push({ tick: currentTick!, kind: 'read', at: [x, y, z] });
    const unsupportedRestore = this.unsupported.get(cellKey(x, y, z));
    return {
      state: this.get(x, y, z),
      ...(unsupportedRestore ? { unsupportedRestore } : {}),
    };
  }

  writeBox(box: Box, state: State): void {
    if (currentTick === undefined) throw new Error('fake world not attached');
    for (let x = box.min[0]; x < box.max[0]; x++)
      for (let z = box.min[2]; z < box.max[2]; z++) {
        if (this.unloadedChunks.has(chunkKey(x, z)))
          throw Object.assign(new Error('chunk not loaded'), { code: 'UNLOADED_CHUNK' });
      }
    const calls = (this.writeCallsByTick.get(currentTick) ?? 0) + 1;
    this.writeCallsByTick.set(currentTick, calls);
    const volume =
      (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
    this.writesByTick.set(currentTick, (this.writesByTick.get(currentTick) ?? 0) + volume);
    this.operations.push({
      tick: currentTick,
      kind: 'write',
      box,
      state,
      at: [box.min[0], box.min[1], box.min[2]],
    });
    if (this.failWrites) throw new Error('synthetic write failure');
    for (let x = box.min[0]; x < box.max[0]; x++)
      for (let y = box.min[1]; y < box.max[1]; y++)
        for (let z = box.min[2]; z < box.max[2]; z++)
          this.state.set(cellKey(x, y, z), state);
  }
}

let currentTick: number | undefined;

function createFakeHost() {
  const kv = new FakeKV();
  const world = new FakeWorld();
  const logs: string[] = [];
  let tick = 1;
  currentTick = tick;
  let queue: Array<() => void> = [];
  const host: InstanceManagerHost = {
    kv,
    world,
    schedule(callback) {
      queue.push(callback);
    },
    currentTick() {
      return tick;
    },
    now() {
      return 1_700_000_000_000 + tick * 50;
    },
    log(level, message) {
      logs.push(`${level}:${message}`);
    },
  };
  function step(): void {
    const callbacks = queue;
    queue = [];
    tick++;
    currentTick = tick;
    for (const callback of callbacks) callback();
  }
  function drain(limit = 2000): void {
    let steps = 0;
    while (queue.length > 0) {
      if (steps++ > limit) throw new Error(`too many ticks (${limit})`);
      step();
    }
  }
  return {
    kv,
    world,
    host,
    logs,
    step,
    drain,
    get tick() {
      return tick;
    },
    pending() {
      return queue.length;
    },
  };
}

const DEFAULT_BOUNDS: Box = { min: [-32, -64, -32], max: [32, 128, 32] };

function managerOptions(overrides: Partial<InstanceManagerOptions> = {}): InstanceManagerOptions {
  return {
    allowedBounds: DEFAULT_BOUNDS,
    heightRange: { min: -64, max: 128 },
    ...overrides,
  };
}

function createManager(host: InstanceManagerHost, overrides: Partial<InstanceManagerOptions> = {}): InstanceManager {
  return createInstanceManager(host, managerOptions(overrides));
}

function planFromWorld(
  region: Box,
  populate: (world: Structure) => void,
): { plan: BlockPlacementPlan; origin: Vec3 } {
  const structure = new Structure();
  populate(structure);
  return { plan: compilePlacementPlan(structure, region), origin: [...region.min] as Vec3 };
}

function planWrites(plan: BlockPlacementPlan, origin: Vec3): BatchWrite[] {
  return plan.fills.map((fill) => {
    const palette = plan.palette[fill[6]]!;
    return {
      box: {
        min: [origin[0] + fill[0], origin[1] + fill[1], origin[2] + fill[2]],
        max: [origin[0] + fill[3], origin[1] + fill[4], origin[2] + fill[5]],
      },
      state: { name: palette.name, states: palette.states ?? {} },
      outcome: 'confirmed' as WriteOutcome,
    };
  });
}

function splitAxis(box: Box, axis: 0 | 1 | 2, at: number): [Box, Box] {
  const a: Box = { min: [...box.min], max: [...box.max] };
  const b: Box = { min: [...box.min], max: [...box.max] };
  a.max[axis] = at;
  b.min[axis] = at;
  return [a, b];
}

test('placement plans account committed batches, persist shards, and reload across manager instances', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 2, 3] };
  const { plan, origin } = planFromWorld(region, (world) => {
    world.fill(region, block('stone'));
    world.set(0, 0, 0, AIR);
  });
  const writes = planWrites(plan, origin);
  assert.ok(writes.length >= 2);
  const first = writes.find((write) => write.box.max[0] - write.box.min[0] >= 2)!;
  assert.ok(first);
  const otherWrites = writes.filter((write) => write !== first);
  const splitX = splitAxis(first.box, 0, first.box.min[0] + 1);
  const manager = createManager(t.host, { store: { shardChars: 64 } });
  const session = manager.beginBuild({
    id: 'inst-1',
    plan,
    origin,
    verification: 'full',
    plannedBatches: [{ index: 0 }, { index: 1 }],
    metadata: { building: 'arch', height: 2 },
    source: { kind: 'agent', digest: 'plan-source' },
  });
  assert.equal(session.summary.status, 'building');
  assert.equal(session.summary.recorded.cells, 0);
  const b0 = session.recordBatch({
    index: 0,
    writes: [
      { ...first, box: splitX[0], outcome: 'confirmed' },
      ...otherWrites,
    ],
    verification: { applied: 'full', checkedCells: 10, failedCells: 0 },
  });
  assert.equal(b0.recorded, true);
  assert.equal(b0.planned, true);
  const b1 = session.recordBatch({
    index: 1,
    writes: [{ ...first, box: splitX[1], outcome: 'confirmed' }],
    verification: { applied: 'full', checkedCells: 2, failedCells: 0 },
  });
  assert.equal(
    b1.cells,
    (splitX[1].max[0] - splitX[1].min[0]) *
      (splitX[1].max[1] - splitX[1].min[1]) *
      (splitX[1].max[2] - splitX[1].min[2]),
  );
  // Idempotent replay of the same batch content.
  const replay = session.recordBatch({ index: 1, writes: [{ ...first, box: splitX[1], outcome: 'confirmed' }] });
  assert.equal(replay.digest, b1.digest);
  assert.throws(
    () => session.recordBatch({ index: 1, writes: [{ ...first, box: splitX[1], outcome: 'unverified' }] }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.equal(session.summary.batches.length, 2);
  const summary = session.complete({
    verification: { requested: 'full', applied: 'full', checkedCells: 24, failedCells: 0 },
    stats: { blocksWritten: 24 },
  });
  assert.equal(summary.status, 'complete');
  assert.equal(summary.recorded.cells, 24);
  assert.equal(summary.recorded.confirmedCells, 24);
  assert.equal(summary.snapshot.state, 'none');
  // Completion compacts plan/batch history while retaining ownership entries.
  assert.equal(summary.batches.length, 0);
  assert.deepEqual(summary.metadata, { building: 'arch', height: 2 });
  assert.ok([...t.kv.map.keys()].filter((key) => key.includes('.s.')).length > 5);
  assert.ok([...t.kv.map.values()].every((value) => value.length <= 64 + 512));

  const reloaded = createManager(t.host, { store: { shardChars: 64 } });
  const loaded = reloaded.getInstance('inst-1');
  assert.ok(loaded);
  assert.equal(loaded.status, 'complete');
  assert.equal(loaded.recorded.cells, 24);
  assert.equal(loaded.batches.length, 0);
  assert.equal(loaded.verification.applied, 'full');
  assert.equal(loaded.verification.checkedCells, 24);
  assert.equal(reloaded.loadDiagnostics().length, 0);
});

test('record persistence exposes checksums, capacity rejection, reload recovery and forget', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 2, 3] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const small = createManager(t.host, { store: { maxTotalBytes: 256 } });
  assert.throws(
    () => small.beginBuild({ id: 'too-big', plan, origin }),
    (error: unknown) => error instanceof InstanceError && error.code === 'BUSY',
  );
  assert.equal(t.kv.map.size, 0);

  const manager = createManager(t.host, { store: { shardChars: 48 } });
  const s1 = manager.beginBuild({ id: 'recover-me', plan, origin });
  s1.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  // Not completed before "world reload": recovered as partial.
  const manager2 = createManager(t.host, { store: { shardChars: 48 } });
  const recovered = manager2.getInstance('recover-me');
  assert.equal(recovered?.status, 'partial');
  assert.equal(recovered?.stopReason?.code, 'INTERRUPTED');
  assert.equal(recovered?.recorded.cells, 24);
  // The old session must not silently mutate the reloaded manager state.
  manager2.forgetInstance('recover-me');
  assert.equal(manager2.getInstance('recover-me'), undefined);
  assert.equal(t.kv.map.size, 0);

  // Corrupt shard detection fails closed and surfaces diagnostics.
  const s2 = manager2.beginBuild({ id: 'corrupt-me', plan, origin });
  s2.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  s2.complete();
  const shardKey = [...t.kv.map.keys()].find((key) => key.includes('corrupt-me.s.'))!;
  const original = t.kv.map.get(shardKey)!;
  t.kv.map.set(shardKey, `${original.slice(0, -1)}!`);
  const manager3 = createManager(t.host, { store: { shardChars: 48 } });
  assert.equal(manager3.loadDiagnostics().length, 1);
  assert.equal(manager3.getInstance('corrupt-me'), undefined);
  assert.throws(
    () => manager3.beginBuild({ id: 'blocked-by-corruption', plan, origin }),
    (error: unknown) => error instanceof InstanceError && error.code === 'BUSY',
  );
  assert.ok(t.logs.some((line) => line.includes('unreadable instance record')));
});

test('partial builds preserve confirmed, unverified and unknown cells and reject premature completion', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host);
  const session = manager.beginBuild({
    id: 'partial-build',
    plan,
    origin,
    plannedBatches: [{ index: 0 }, { index: 1 }],
  });
  session.recordBatch({
    index: 0,
    writes: [
      { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
      { box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'unverified' },
    ],
  });
  assert.throws(
    () => session.complete(),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  session.recordBatch({
    index: 1,
    writes: [{ box: { min: [2, 0, 0], max: [3, 1, 1] }, state: block('stone'), outcome: 'unknown' }],
  });
  assert.throws(
    () => session.complete(),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  const failed = session.fail({ code: 'UNLOADED', reason: 'chunk not loaded', stats: { written: 3 } });
  assert.equal(failed.status, 'partial');
  assert.equal(failed.stopReason?.code, 'UNLOADED');
  assert.equal(failed.recorded.cells, 3);
  assert.equal(failed.recorded.confirmedCells, 1);
  assert.equal(failed.recorded.unverifiedCells, 1);
  assert.equal(failed.recorded.unknownCells, 1);
  assert.throws(
    () => session.recordBatch({ index: 2, writes: [] }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );

  const manager2 = createManager(t.host);
  const loaded = manager2.getInstance('partial-build');
  assert.equal(loaded?.status, 'partial');
  assert.equal(loaded?.recorded.unknownCells, 1);

  // Cancel semantics on another instance (separate non-overlapping region).
  const cancelRegion: Box = { min: [10, 0, 0], max: [13, 1, 1] };
  const cancelPlan = planFromWorld(cancelRegion, (world) => world.fill(cancelRegion, block('stone')));
  const s2 = manager2.beginBuild({ id: 'cancelled-build', ...cancelPlan });
  s2.recordBatch({
    index: 0,
    writes: [{ box: { min: [10, 0, 0], max: [11, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
  });
  const cancelled = s2.cancel('user cancelled');
  assert.equal(cancelled.status, 'partial');
  assert.equal(cancelled.stopReason?.code, 'CANCELLED');
  assert.equal(cancelled.recorded.cells, 1);
});

test('overwrite requires permission plus explicit confirmation and transfers ownership precisely', () => {
  const t = createFakeHost();
  const regionA: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const planA = planFromWorld(regionA, (world) => world.fill(regionA, block('stone')));
  const manager = createManager(t.host);
  const a = manager.beginBuild({ id: 'a', ...planA });
  a.recordBatch({ index: 0, writes: planWrites(planA.plan, planA.origin) });
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));
  a.complete();
  assert.deepEqual([0, 1, 2].map((x) => t.world.get(x, 0, 0).name), [
    'minecraft:stone',
    'minecraft:stone',
    'minecraft:stone',
  ]);

  const regionB: Box = { min: [1, 0, 0], max: [4, 1, 1] };
  const planB = planFromWorld(regionB, (world) => world.fill(regionB, block('dirt')));
  assert.throws(
    () => manager.beginBuild({ id: 'b', ...planB }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.throws(
    () => manager.beginBuild({ id: 'b', ...planB, overwrite: { confirmed: true } }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const strict = createManager(t.host, { permissions: { overwrite: true }, authorize: () => false });
  assert.throws(
    () => strict.beginBuild({ id: 'b', ...planB, overwrite: { confirmed: true } }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );

  const allowed = createManager(t.host, {
    permissions: { overwrite: true },
    authorize: ({ permission }) => permission !== 'overwrite' || true,
  });
  assert.throws(
    () => allowed.beginBuild({ id: 'b', ...planB, overwrite: { confirmed: true, instanceIds: ['someone-else'] } }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  const b = allowed.beginBuild({
    id: 'b',
    ...planB,
    overwrite: { confirmed: true, instanceIds: ['a'] },
  });
  b.recordBatch({ index: 0, writes: planWrites(planB.plan, planB.origin) });
  for (let x = 1; x < 4; x++) t.world.set(x, 0, 0, block('dirt'));
  b.complete();
  const aAfter = allowed.getInstance('a');
  assert.ok(aAfter);
  assert.equal(aAfter.recorded.cells, 1);
  assert.equal(aAfter.status, 'complete');
  assert.equal(aAfter.recorded.cells, 1);
  // Only A's non-overlapped cell at x=0 remains owned by A.
  const demolishA = allowed.demolish('a');
  t.drain();
  return demolishA.done.then((result) => {
    assert.equal(result.writtenCells, 1);
    assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
    assert.equal(t.world.get(1, 0, 0).name, 'minecraft:dirt');
    assert.equal(t.world.get(2, 0, 0).name, 'minecraft:dirt');
    assert.equal(t.world.get(3, 0, 0).name, 'minecraft:dirt');
  });
});

test('authorization, protected areas and bounds reject writes before any world mutation', () => {
  const t = createFakeHost();
  const outsideRegion: Box = { min: [40, 0, 0], max: [42, 1, 1] };
  const outsidePlan = planFromWorld(outsideRegion, (world) => world.fill(outsideRegion, block('stone')));
  const protectedRegion: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const protectedPlan = planFromWorld(protectedRegion, (world) => world.fill(protectedRegion, block('stone')));
  const manager = createManager(t.host, { protectedAreas: [{ min: [1, 0, 0], max: [2, 1, 1] }] });
  assert.throws(
    () => manager.beginBuild({ id: 'outside', ...outsidePlan }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  assert.throws(
    () => manager.beginBuild({ id: 'protected', ...protectedPlan }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const local = planFromWorld({ min: [0, 0, 0], max: [2, 1, 1] }, (world) =>
    world.fill({ min: [0, 0, 0], max: [2, 1, 1] }, block('stone')),
  );
  const denied = createManager(t.host, {
    authorize: ({ permission, bounds }) => ({
      ok: permission !== 'build' || bounds.min[0] !== 0,
      reason: 'actor is not authorized to build here',
    }),
  });
  assert.throws(
    () => denied.beginBuild({ id: 'denied', ...local }),
    (error: unknown) =>
      error instanceof InstanceError && error.code === 'FORBIDDEN' && error.reason.includes('not authorized'),
  );
  const badPlan = {
    version: 1 as const,
    size: [2, 1, 1] as [number, number, number],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [
      [0, 0, 0, 2, 1, 1, 0],
      [0, 0, 0, 2, 1, 1, 0],
    ] as BlockPlacementPlan['fills'],
  };
  assert.throws(
    () => manager.beginBuild({ id: 'overlap-plan', plan: badPlan, origin: [0, 0, 0] }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  const recorder = createManager(t.host);
  const session = recorder.beginBuild({ id: 'bad-write', ...local });
  assert.throws(
    () =>
      session.recordBatch({
        index: 0,
        writes: [
          { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('dirt'), outcome: 'confirmed' },
        ],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  assert.throws(
    () => recorder.beginBuild({ id: 'bad-write', ...local }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.equal(t.world.operations.length, 0);
});

test('precise demolition skips modified, unverified, unknown and protected cells and reports conflicts', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host);
  const session = manager.beginBuild({ id: 'demo', ...plan });
  session.recordBatch({
    index: 0,
    writes: [
      { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
      { box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
      { box: { min: [2, 0, 0], max: [3, 1, 1] }, state: block('stone'), outcome: 'unverified' },
      { box: { min: [3, 0, 0], max: [4, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
    ],
  });
  session.complete();
  // Apply the recorded world state, then simulate an external modification and a protected cell.
  for (let x = 0; x < 4; x++) t.world.set(x, 0, 0, block('stone'));
  t.world.set(1, 0, 0, block('dirt'));

  const protectedManager = createManager(t.host, {
    protectedAreas: [{ min: [3, 0, 0], max: [4, 1, 1] }],
  });
  const op = protectedManager.demolish('demo');
  t.drain();
  const result = await op.done;
  assert.equal(result.writtenCells, 1);
  assert.equal(result.skippedByReason.modified, 1);
  assert.equal(result.skippedByReason['ownership-unverified'], 1);
  assert.equal(result.skippedByReason.protected, 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:dirt');
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:stone');
  assert.equal(t.world.get(3, 0, 0).name, 'minecraft:stone');
  const after = protectedManager.getInstance('demo');
  assert.equal(after?.recorded.cells, 2); // unverified + protected remain unresolved
  assert.equal(after?.status, 'complete');

  const permissive = createManager(t.host, { allowUnverifiedOwnership: true });
  const op2 = permissive.demolish('demo');
  t.drain();
  const result2 = await op2.done;
  assert.equal(result2.writtenCells, 2);
  assert.equal(result2.skippedCells, 0);
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(3, 0, 0).name, 'minecraft:air');
  assert.equal(permissive.getInstance('demo')?.status, 'demolished');
  assert.equal(permissive.getInstance('demo')?.recorded.cells, 0);
});

test('unknown ownership cells are skipped by default and removable when explicitly confirmed', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host);
  const session = manager.beginBuild({ id: 'unknown', ...plan });
  session.recordBatch({
    index: 0,
    writes: [
      { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
      { box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'unknown' },
    ],
  });
  session.fail({ code: 'UNLOADED', reason: 'partially unknown' });
  t.world.set(0, 0, 0, block('stone'));
  t.world.set(1, 0, 0, block('stone'));
  const op = manager.demolish('unknown');
  t.drain();
  const result = await op.done;
  assert.equal(result.skippedByReason['ownership-unknown'], 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:stone');
  const permissive = createManager(t.host, { allowUnknownOwnership: true });
  const op2 = permissive.demolish('unknown');
  t.drain();
  const result2 = await op2.done;
  assert.equal(result2.writtenCells, 1);
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:air');
});

test('full snapshots capture every plan cell, restore originals, and refuse incomplete or missing snapshots', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  t.world.set(0, 0, 0, block('dirt'));
  t.world.set(1, 0, 0, block('grass_block'));
  t.world.set(2, 0, 0, block('cobblestone'));
  const manager = createManager(t.host, {
    limits: { maxReadsPerTick: 1, maxWritesPerTick: 2, maxWriteCallsPerTick: 1 },
  });
  const noSnapshot = manager.beginBuild({ id: 'no-snap', ...plan });
  noSnapshot.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  noSnapshot.complete();
  const completedNoSnapshot = manager.getInstance('no-snap');
  assert.equal(completedNoSnapshot?.snapshot.state, 'none');
  assert.throws(
    () => manager.restore('no-snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  assert.throws(
    () => manager.captureSnapshot('no-snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  manager.forgetInstance('no-snap');

  const session = manager.beginBuild({ id: 'snap', ...plan, snapshot: true });
  const snapOp = manager.captureSnapshot('snap');
  assert.equal(snapOp.kind, 'snapshot');
  t.drain();
  const snapResult = await snapOp.done;
  assert.equal(snapResult.complete, true);
  assert.equal(snapResult.cellsRead, 3);
  assert.ok(snapResult.ticks >= 3); // one read per tick
  const afterSnap = manager.getInstance('snap');
  assert.equal(afterSnap?.snapshot.state, 'complete');
  assert.equal(afterSnap?.snapshot.cells, 3);
  assert.equal((t.world.readsByTick.get(2) ?? 0) <= 1, true);
  session.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));
  session.complete();
  assert.throws(
    () => manager.captureSnapshot('snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  t.world.set(1, 0, 0, block('glass'));
  const restoreOp = manager.restore('snap');
  t.drain();
  const restoreResult = await restoreOp.done;
  assert.equal(restoreResult.writtenCells, 2);
  assert.equal(restoreResult.skippedByReason.modified, 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:dirt');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:glass');
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:cobblestone');
  assert.equal(manager.getInstance('snap')?.status, 'partial');

  // Unsupported special data marks the snapshot incomplete and blocks restore.
  t.world.set(0, 0, 0, block('stone'));
  t.world.set(1, 0, 0, block('stone'));
  t.world.set(2, 0, 0, block('stone'));
  t.world.unsupported.set('1,0,0', 'block has special component minecraft:inventory');
  const bad = manager.beginBuild({ id: 'bad-snap', ...plan, snapshot: true });
  const badSnap = manager.captureSnapshot('bad-snap');
  t.drain();
  const badResult = await badSnap.done;
  assert.equal(badResult.complete, false);
  assert.equal(badResult.unsupportedCells, 1);
  assert.equal(manager.getInstance('bad-snap')?.snapshot.state, 'incomplete');
  bad.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  bad.complete();
  assert.throws(
    () => manager.restore('bad-snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
});

test('snapshot reads and remodel operations are bounded per tick and cancellation preserves partial state', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, {
    limits: { maxReadsPerTick: 2, maxWritesPerTick: 2, maxWriteCallsPerTick: 1 },
    checkpointEveryCells: 1,
  });
  const session = manager.beginBuild({ id: 'bounded', ...plan });
  session.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  for (let x = 0; x < 4; x++) t.world.set(x, 0, 0, block('stone'));
  session.complete();

  const op = manager.demolish('bounded');
  t.step();
  // One write call per tick, so at most one cell is cleared per slice.
  assert.ok([...t.world.writeCallsByTick.values()].every((count) => count <= 1));
  assert.ok([...t.world.writesByTick.values()].every((count) => count <= 2));
  assert.ok([...t.world.readsByTick.values()].every((count) => count <= 2));
  assert.equal(op.progress.phase, 'running');
  assert.ok(op.progress.writtenCells >= 1);
  const cancelError = op.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  op.cancel();
  const error = await cancelError;
  assert.ok(error instanceof InstanceError);
  assert.equal(error.code, 'CANCELLED');
  assert.ok(error.partial);
  const clearedBeforeCancel = t.world.operations.filter(
    (entry) => entry.kind === 'write' && entry.state?.name === 'minecraft:air',
  ).length;
  const pendingBefore = t.pending();
  t.drain();
  const clearedAfter = t.world.operations.filter(
    (entry) => entry.kind === 'write' && entry.state?.name === 'minecraft:air',
  ).length;
  assert.equal(clearedAfter, clearedBeforeCancel);
  assert.ok(pendingBefore >= 0);
  const remaining = manager.getInstance('bounded');
  assert.ok(remaining);
  assert.ok(remaining.recorded.cells < 4 && remaining.recorded.cells > 0);
  assert.equal(remaining.status, 'complete');
  // Reload shows the partial demolition persisted cleanly.
  const reloaded = createManager(t.host, {
    limits: { maxReadsPerTick: 2, maxWritesPerTick: 2, maxWriteCallsPerTick: 1 },
  });
  assert.equal(reloaded.getInstance('bounded')?.recorded.cells, remaining.recorded.cells);
  t.drain();
  const rest = reloaded.demolish('bounded');
  t.drain();
  const restResult = await rest.done;
  assert.ok(restResult.writtenCells > 0);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(3, 0, 0).name, 'minecraft:air');
});

test('clear is independently authorized and rejects out-of-bounds or protected boxes', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 2, 1] };
  const manager = createManager(t.host);
  assert.throws(
    () => manager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const authorized = createManager(t.host, {
    permissions: { clear: true },
    authorize: ({ permission }) => permission !== 'clear' || true,
  });
  assert.throws(
    () => authorized.clear({ box: { min: [30, 0, 0], max: [33, 1, 1] } }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const protectedManager = createManager(t.host, {
    permissions: { clear: true },
    protectedAreas: [{ min: [1, 0, 0], max: [2, 1, 1] }],
  });
  assert.throws(
    () => protectedManager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const denied = createManager(t.host, {
    permissions: { clear: true },
    authorize: () => ({ ok: false, reason: 'clear requires operator approval' }),
  });
  assert.throws(
    () => denied.clear({ box: region }),
    (error: unknown) =>
      error instanceof InstanceError &&
      error.code === 'FORBIDDEN' &&
      error.reason.includes('operator approval'),
  );
  // A failed authorization check starts no operation.
  assert.equal(t.pending(), 0);
});

test('fast clear writes chunked native boxes without reads, respects budgets, conflicts and cancellation', async () => {
  const t = createFakeHost();
  const clearBox: Box = { min: [0, 0, 0], max: [20, 2, 16] };
  for (let x = clearBox.min[0]; x < clearBox.max[0]; x++)
    for (let y = clearBox.min[1]; y < clearBox.max[1]; y++)
      for (let z = clearBox.min[2]; z < clearBox.max[2]; z++)
        t.world.set(x, y, z, block('stone'));

  // A separate instance and snapshot must remain untouched by clear.
  const ownedRegion: Box = { min: [-10, 0, 0], max: [-7, 2, 1] };
  const ownedPlan = planFromWorld(ownedRegion, (world) => world.fill(ownedRegion, block('stone')));
  const manager = createManager(t.host, {
    permissions: { clear: true },
    authorize: ({ permission }) => permission !== 'clear' || true,
    limits: { maxClearCellsPerTick: 32_768, maxWriteCallsPerTick: 1 },
  });
  const owned = manager.beginBuild({ id: 'owned', ...ownedPlan, snapshot: true });
  const snapOp = manager.captureSnapshot('owned');
  t.drain();
  await snapOp.done;
  owned.recordBatch({ index: 0, writes: planWrites(ownedPlan.plan, ownedPlan.origin) });
  owned.complete();
  const before = manager.getInstance('owned');
  const readsBefore = t.world.operations.filter((entry) => entry.kind === 'read').length;

  const clearOp = manager.clear({ box: clearBox });
  // The operation is bounded to one write call per tick and does no reads.
  t.step();
  assert.equal(t.world.operations.filter((entry) => entry.kind === 'read').length, readsBefore);
  assert.ok([...t.world.writeCallsByTick.values()].every((count) => count <= 1));
  t.drain();
  const result = await clearOp.done;
  assert.equal(result.mode, 'fast-chunked');
  assert.deepEqual(result.box, clearBox);
  assert.equal(result.totalCells, 640);
  assert.equal(result.writtenCells, 640);
  assert.equal(result.readCells, 0);
  assert.equal(result.verifiedCells, 0);
  // 20x2x16 crosses two X chunk columns => two native fill calls, one per tick.
  assert.equal(result.fillCalls, 2);
  assert.equal(result.ticks, 2);
  const writes = t.world.operations.filter((entry) => entry.kind === 'write' && entry.state?.name === 'minecraft:air');
  assert.equal(writes.length, 2);
  assert.ok(
    writes.every((entry) => {
      const box = entry.box!;
      const volume = (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
      return volume <= 32_768 && box.max[0] - box.min[0] <= 16 && box.max[2] - box.min[2] <= 16;
    }),
  );
  assert.equal(t.world.operations.filter((entry) => entry.kind === 'read').length, readsBefore);
  for (let x = clearBox.min[0]; x < clearBox.max[0]; x++)
    for (let y = clearBox.min[1]; y < clearBox.max[1]; y++)
      for (let z = clearBox.min[2]; z < clearBox.max[2]; z++)
        assert.equal(t.world.get(x, y, z).name, 'minecraft:air');
  const after = manager.getInstance('owned');
  assert.equal(after?.recorded.cells, before?.recorded.cells);
  assert.equal(after?.snapshot.state, 'complete');
  assert.equal(manager.listInstances().length, 1);

  // Repeating clear on the same box is idempotent (air -> air) and creates no instance.
  const repeat = manager.clear({ box: clearBox });
  t.drain();
  const repeatResult = await repeat.done;
  assert.equal(repeatResult.writtenCells, 640);
  assert.equal(repeatResult.fillCalls, 2);
  assert.equal(manager.listInstances().length, 1);

  // Existing instance ownership conflicts are rejected before writing.
  const conflictBeforeWrites = t.world.operations.filter((entry) => entry.kind === 'write').length;
  assert.throws(
    () => manager.clear({ box: ownedRegion }),
    (error: unknown) =>
      error instanceof InstanceError &&
      error.code === 'CONFLICT' &&
      error.reason.includes('owned'),
  );
  assert.equal(t.world.operations.filter((entry) => entry.kind === 'write').length, conflictBeforeWrites);

  // Active build overlap is rejected.
  const activeHost = createFakeHost();
  const activeManager = createManager(activeHost.host, {
    permissions: { clear: true },
    authorize: ({ permission }) => permission !== 'clear' || true,
  });
  const active = activeManager.beginBuild({
    id: 'active-build',
    ...planFromWorld(clearBox, (world) => world.fill(clearBox, block('stone'))),
  });
  assert.throws(
    () => activeManager.clear({ box: clearBox }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  active.cancel();

  // Cancellation stops further chunk writes and returns partial progress.
  const cancelOp = manager.clear({ box: clearBox });
  t.step();
  const writesAtTick = t.world.operations.filter((entry) => entry.kind === 'write').length;
  const rejection = cancelOp.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  cancelOp.cancel();
  const error = await rejection;
  assert.ok(error instanceof InstanceError);
  assert.equal(error.code, 'CANCELLED');
  const partial = error.partial as { writtenCells: number; fillCalls: number } | undefined;
  assert.equal(partial?.writtenCells, 512);
  assert.equal(partial?.fillCalls, 1);
  t.drain();
  assert.equal(t.world.operations.filter((entry) => entry.kind === 'write').length, writesAtTick);

  // A failed native fill reports partial progress and does not validate/read cells.
  const failHost = createFakeHost();
  const failManager = createManager(failHost.host, {
    permissions: { clear: true },
    authorize: () => true,
    limits: { maxWriteCallsPerTick: 1 },
  });
  failHost.world.failWrites = true;
  const failOp = failManager.clear({ box: { min: [0, 0, 0], max: [2, 1, 1] } });
  failHost.drain();
  const failError = await failOp.done.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(failError instanceof InstanceError);
  assert.equal(failError.code, 'WRITE_FAILED');
  assert.equal((failError.partial as { writtenCells: number } | undefined)?.writtenCells, 0);
  assert.equal(failHost.world.operations.filter((entry) => entry.kind === 'read').length, 0);
});

test('fast clear rejects out-of-bounds, protected, unauthorized and oversized ranges', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [4, 2, 1] };
  const manager = createManager(t.host);
  assert.throws(
    () => manager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const authorized = createManager(t.host, {
    permissions: { clear: true },
    authorize: ({ permission }) => permission !== 'clear' || true,
  });
  assert.throws(
    () => authorized.clear({ box: { min: [30, 0, 0], max: [33, 1, 1] } }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const protectedManager = createManager(t.host, {
    permissions: { clear: true },
    protectedAreas: [{ min: [1, 0, 0], max: [2, 1, 1] }],
  });
  assert.throws(
    () => protectedManager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );
  const smallManager = createManager(t.host, { permissions: { clear: true }, maxClearCells: 3 });
  assert.throws(
    () => smallManager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  const denied = createManager(t.host, {
    permissions: { clear: true },
    authorize: () => ({ ok: false, reason: 'clear requires operator approval' }),
  });
  assert.throws(
    () => denied.clear({ box: region }),
    (error: unknown) =>
      error instanceof InstanceError &&
      error.code === 'FORBIDDEN' &&
      error.reason.includes('operator approval'),
  );
  assert.equal(t.pending(), 0);
});

test('planFastClearBoxes clips to chunk columns, splits tall columns and preserves exact volume', () => {
  const box: Box = { min: [-20, -64, -20], max: [20, 64, 20] };
  const boxes = planFastClearBoxes(box);
  assert.ok(boxes.length > 0);
  let volume = 0;
  for (const part of boxes) {
    const partVolume = boxVolume(part);
    assert.ok(partVolume <= FAST_CLEAR_MAX_BOX_VOLUME);
    assert.ok(part.max[0] - part.min[0] <= 16);
    assert.ok(part.max[2] - part.min[2] <= 16);
    volume += partVolume;
  }
  assert.equal(volume, boxVolume(box));
  const small = planFastClearBoxes(box, 1000);
  assert.ok(small.every((part) => boxVolume(part) <= 1000));
  assert.equal(small.reduce((sum, part) => sum + boxVolume(part), 0), boxVolume(box));
});

test('batch manifest digests and plan coverage are validated; snapshots and operations require active lifecycle', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 2] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const writes = planWrites(plan, origin);
  assert.equal(writes.length, 1);
  const digest = digestValue('batch-0');
  const manager = createManager(t.host);
  const session = manager.beginBuild({
    id: 'manifest',
    plan,
    origin,
    plannedBatches: [{ index: 0, digest, cells: 4 }],
  });
  assert.throws(
    () => session.recordBatch({ index: 0, digest: 'wrong', writes }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.throws(
    () => session.recordBatch({ index: 0, digest, writes: [{ ...writes[0]!, box: { min: [0, 0, 0], max: [3, 1, 2] } }] }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  session.recordBatch({ index: 0, digest, writes });
  assert.equal(session.summary.batches[0]?.digest, digest);
  assert.throws(() => manager.captureSnapshot('manifest'), (error: unknown) =>
    error instanceof InstanceError && error.code === 'CONFLICT');
  assert.throws(() => manager.demolish('manifest'), (error: unknown) =>
    error instanceof InstanceError && error.code === 'CONFLICT');
  assert.throws(() => manager.restore('manifest'), (error: unknown) =>
    error instanceof InstanceError && error.code === 'CONFLICT');
  const summary = session.complete();
  assert.equal(summary.batches.length, 0);
  assert.throws(
    () => manager.captureSnapshot('manifest'),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.throws(
    () => manager.demolish('missing'),
    (error: unknown) => error instanceof InstanceError && error.code === 'NOT_FOUND',
  );
});

test('snapshot cancellation and unloaded reads leave the snapshot incomplete and block restore', async () => {
  const unloaded = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  unloaded.world.unloadedChunks.add(chunkKey(0, 0));
  const managerA = createManager(unloaded.host);
  const sessionA = managerA.beginBuild({ id: 'unloaded-snap', ...plan, snapshot: true });
  const opA = managerA.captureSnapshot('unloaded-snap');
  unloaded.drain();
  const errorA = await opA.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(errorA instanceof InstanceError);
  assert.equal(errorA.code, 'UNLOADED');
  assert.ok(errorA.partial);
  const summaryA = managerA.getInstance('unloaded-snap');
  assert.equal(summaryA?.snapshot.state, 'incomplete');
  assert.match(summaryA?.snapshot.reason ?? '', /unloaded|not loaded/i);
  sessionA.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  sessionA.complete();
  assert.throws(
    () => managerA.restore('unloaded-snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );

  const cancelled = createFakeHost();
  const managerB = createManager(cancelled.host, { limits: { maxReadsPerTick: 1 } });
  const sessionB = managerB.beginBuild({ id: 'cancelled-snap', ...plan, snapshot: true });
  const opB = managerB.captureSnapshot('cancelled-snap');
  cancelled.step();
  const rejectionB = opB.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  opB.cancel();
  const errorB = await rejectionB;
  assert.ok(errorB instanceof InstanceError);
  assert.equal(errorB.code, 'CANCELLED');
  assert.ok(errorB.partial);
  cancelled.drain();
  const summaryB = managerB.getInstance('cancelled-snap');
  assert.equal(summaryB?.snapshot.state, 'incomplete');
  assert.equal(summaryB?.snapshot.reason, 'cancelled');
  sessionB.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  sessionB.complete();
  assert.throws(
    () => managerB.restore('cancelled-snap'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
});

test('snapshot ownership protects pre-existing identical blocks and restores original air', async () => {
  const preexisting = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  for (let x = 0; x < 3; x++) preexisting.world.set(x, 0, 0, block('stone'));
  const managerA = createManager(preexisting.host);
  const sessionA = managerA.beginBuild({ id: 'preexisting', ...plan, snapshot: true });
  const snapA = managerA.captureSnapshot('preexisting');
  preexisting.drain();
  await snapA.done;
  sessionA.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  sessionA.complete();
  const opA = managerA.demolish('preexisting');
  preexisting.drain();
  const resultA = await opA.done;
  assert.equal(resultA.writtenCells, 0);
  assert.equal(resultA.skippedByReason['preexisting-same'], 3);
  for (let x = 0; x < 3; x++) assert.equal(preexisting.world.get(x, 0, 0).name, 'minecraft:stone');
  assert.equal(preexisting.world.operations.filter((entry) => entry.kind === 'write').length, 0);

  const airOriginal = createFakeHost();
  const managerB = createManager(airOriginal.host);
  const sessionB = managerB.beginBuild({ id: 'air-original', ...plan, snapshot: true });
  const snapB = managerB.captureSnapshot('air-original');
  airOriginal.drain();
  await snapB.done;
  sessionB.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  for (let x = 0; x < 3; x++) airOriginal.world.set(x, 0, 0, block('stone'));
  sessionB.complete();
  const opB = managerB.restore('air-original');
  airOriginal.drain();
  const resultB = await opB.done;
  assert.equal(resultB.writtenCells, 3);
  assert.equal(managerB.getInstance('air-original')?.status, 'restored');
  for (let x = 0; x < 3; x++) assert.equal(airOriginal.world.get(x, 0, 0).name, 'minecraft:air');
});

test('failed demolish preserves already-cleared cells and reports an UNLOADED partial result', async () => {
  const t = createFakeHost();
  const region: Box = { min: [15, 0, 0], max: [17, 1, 1] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, {
    limits: { maxReadsPerTick: 1, maxWritesPerTick: 1, maxWriteCallsPerTick: 1 },
  });
  const session = manager.beginBuild({ id: 'unload-demo', ...plan });
  session.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  t.world.set(15, 0, 0, block('stone'));
  t.world.set(16, 0, 0, block('stone'));
  session.complete();
  t.world.unloadedChunks.add(chunkKey(16, 0));
  const op = manager.demolish('unload-demo');
  t.drain();
  const error = await op.done.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof InstanceError);
  assert.equal(error.code, 'UNLOADED');
  const partial = error.partial as { writtenCells: number; remainingCells: number } | undefined;
  assert.ok(partial);
  assert.equal(partial.writtenCells, 1);
  assert.equal(partial.remainingCells, 1);
  assert.equal(t.world.get(15, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(16, 0, 0).name, 'minecraft:stone');
  const summary = manager.getInstance('unload-demo');
  assert.equal(summary?.recorded.cells, 1);
  assert.equal(summary?.status, 'complete');
  assert.equal(summary?.lastOperation?.outcome, 'failed');
  assert.equal(summary?.lastOperation?.code, 'UNLOADED');
});

test('combinePlacementPlans maps per-batch BuildPlan placement plans into one instance plan', () => {
  const t = createFakeHost();
  const first = planFromWorld({ min: [0, 0, 0], max: [1, 1, 1] }, (world) =>
    world.fill({ min: [0, 0, 0], max: [1, 1, 1] }, block('stone')),
  );
  const second = planFromWorld({ min: [0, 0, 0], max: [1, 1, 1] }, (world) =>
    world.fill({ min: [0, 0, 0], max: [1, 1, 1] }, block('dirt')),
  );
  const combined = combinePlacementPlans([
    { plan: first.plan, origin: [10, 64, 20] },
    { plan: second.plan, origin: [11, 64, 20] },
  ]);
  assert.deepEqual(combined.origin, [10, 64, 20]);
  assert.deepEqual(combined.plan.size, [2, 1, 1]);
  assert.equal(combined.plan.palette.length, 2);
  assert.equal(combined.plan.fills.length, 2);
  const manager = createManager(t.host);
  const session = manager.beginBuild({
    id: 'combined',
    plan: combined.plan,
    origin: combined.origin,
    planDigest: 'outer-build-plan-digest',
  });
  session.recordBatch({
    index: 0,
    writes: combined.plan.fills.map((fill) => ({
      box: {
        min: [combined.origin[0] + fill[0], combined.origin[1] + fill[1], combined.origin[2] + fill[2]],
        max: [combined.origin[0] + fill[3], combined.origin[1] + fill[4], combined.origin[2] + fill[5]],
      },
      state: combined.plan.palette[fill[6]]!,
      outcome: 'confirmed' as const,
    })),
  });
  const summary = session.complete();
  assert.equal(summary.planDigest, 'outer-build-plan-digest');
  assert.equal(summary.recorded.cells, 2);
});

test('pre-write baseline protects pre-existing same blocks without a full snapshot and survives reload', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  // Cell 0 already had stone before construction; cells 1 and 2 were air.
  t.world.set(0, 0, 0, block('stone'));
  const manager = createManager(t.host, { requirePriorBaseline: true });
  const session = manager.beginBuild({ id: 'baseline-safe', plan, origin });
  const baseline = manager.captureBaseline('baseline-safe');
  t.drain();
  const baselineResult = await baseline.done;
  assert.equal(baselineResult.complete, true);
  assert.equal(baselineResult.cellsRead, 3);
  assert.equal(baselineResult.sameCells, 1);
  const afterBaseline = manager.getInstance('baseline-safe');
  assert.equal(afterBaseline?.baseline.state, 'complete');
  assert.equal(afterBaseline?.baseline.sameCells, 1);
  assert.equal(afterBaseline?.snapshot.state, 'none');
  assert.ok((afterBaseline?.storage?.recordBytes ?? 0) > 0);
  session.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  session.complete();
  assert.throws(
    () => manager.restore('baseline-safe'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  // Simulate actual world after build: all three stone, then a player changes cell 2 to gold.
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));
  t.world.set(2, 0, 0, block('gold_block'));

  const reloaded = createManager(t.host, { requirePriorBaseline: true });
  const summary = reloaded.getInstance('baseline-safe');
  assert.equal(summary?.baseline.state, 'complete');
  assert.equal(summary?.baseline.sameCells, 1);
  const op = reloaded.demolish('baseline-safe');
  t.drain();
  const result = await op.done;
  assert.equal(result.writtenCells, 1);
  assert.equal(result.skippedByReason['preexisting-same'], 1);
  assert.equal(result.skippedByReason.modified, 1);
  assert.equal(result.skippedByReason['preexisting-unknown'], 0);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:stone');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:gold_block');
  assert.equal(reloaded.getInstance('baseline-safe')?.status, 'partial');

  // Requiring a baseline fails closed for legacy records that never captured one.
  const legacySession = reloaded.beginBuild({ id: 'legacy-no-baseline', plan, origin });
  legacySession.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  legacySession.complete();
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));
  const legacyOp = reloaded.demolish('legacy-no-baseline');
  t.drain();
  const legacyResult = await legacyOp.done;
  assert.equal(legacyResult.writtenCells, 0);
  assert.equal(legacyResult.skippedByReason['preexisting-unknown'], 3);
  assert.equal(legacyResult.remainingCells, 3);
  for (let x = 0; x < 3; x++) assert.equal(t.world.get(x, 0, 0).name, 'minecraft:stone');
});

test('same-material overwrite keeps original ownership, preserves pre-existing same blocks and files player changes as conflicts', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  t.world.set(0, 0, 0, block('stone'));
  const manager = createManager(t.host, { requirePriorBaseline: true, permissions: { overwrite: true } });
  const sessionA = manager.beginBuild({ id: 'same-a', plan, origin });
  const baselineA = manager.captureBaseline('same-a');
  t.drain();
  const baselineAResult = await baselineA.done;
  assert.equal(baselineAResult.sameCells, 1);
  sessionA.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  sessionA.complete();
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));

  // Same-material confirmed overwrite: B's pre-write baseline sees all three
  // cells already stone, so B does not claim them and must not trim A's ownership.
  const sessionB = manager.beginBuild({
    id: 'same-b',
    plan,
    origin,
    overwrite: { confirmed: true },
  });
  const baselineB = manager.captureBaseline('same-b');
  t.drain();
  const baselineBResult = await baselineB.done;
  assert.equal(baselineBResult.sameCells, 3);
  sessionB.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  sessionB.complete();
  const afterOverwrite = manager.getInstance('same-a');
  assert.equal(afterOverwrite?.recorded.cells, 3);
  assert.equal(manager.getInstance('same-b')?.baseline.sameCells, 3);

  // B demolition is a safe no-op for the same-material cells B did not create.
  const demoB = manager.demolish('same-b');
  t.drain();
  const demoBResult = await demoB.done;
  assert.equal(demoBResult.writtenCells, 0);
  assert.equal(demoBResult.skippedByReason['preexisting-same'], 3);
  for (let x = 0; x < 3; x++) assert.equal(t.world.get(x, 0, 0).name, 'minecraft:stone');

  // A still owns its cells: pre-existing cell 0 is skipped, added cell 1 is
  // removed, and a player change at cell 2 is reported and preserved.
  t.world.set(2, 0, 0, block('gold_block'));
  const demoA = manager.demolish('same-a');
  t.drain();
  const demoAResult = await demoA.done;
  assert.equal(demoAResult.writtenCells, 1);
  assert.equal(demoAResult.skippedByReason['preexisting-same'], 1);
  assert.equal(demoAResult.skippedByReason.modified, 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:stone');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:gold_block');
});

test('same-material overwrite only trims ownership at cells the new write actually changed', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, { requirePriorBaseline: true, permissions: { overwrite: true } });
  const sessionA = manager.beginBuild({ id: 'split-a', plan, origin });
  const baselineA = manager.captureBaseline('split-a');
  t.drain();
  await baselineA.done;
  sessionA.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  sessionA.complete();
  t.world.set(0, 0, 0, block('stone'));
  t.world.set(1, 0, 0, block('dirt')); // player change before B's same-material overwrite

  const sessionB = manager.beginBuild({
    id: 'split-b',
    plan,
    origin,
    overwrite: { confirmed: true },
  });
  const baselineB = manager.captureBaseline('split-b');
  t.drain();
  const baselineBResult = await baselineB.done;
  assert.equal(baselineBResult.sameCells, 1); // cell 0 only
  sessionB.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  sessionB.complete();
  // Cell 0 remained owned by A; cell 1 was actually rewritten by B.
  assert.equal(manager.getInstance('split-a')?.recorded.cells, 1);
  assert.equal(manager.getInstance('split-b')?.recorded.cells, 2);
  // Simulate B's actual write of stone back over the player-changed cell.
  t.world.set(1, 0, 0, block('stone'));

  const demoB = manager.demolish('split-b');
  t.drain();
  const resultB = await demoB.done;
  assert.equal(resultB.writtenCells, 1);
  assert.equal(resultB.skippedByReason['preexisting-same'], 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:stone');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:air');
  const demoA = manager.demolish('split-a');
  t.drain();
  const resultA = await demoA.done;
  assert.equal(resultA.writtenCells, 1);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
});

test('recordBatch caches resolved block states across buffered batches', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const resolvedNames: string[] = [];
  const originalWorld = t.host.world;
  const host: InstanceManagerHost = {
    ...t.host,
    world: {
      readBlock: (location, options) => originalWorld.readBlock(location, options),
      writeBox: (box, state) => originalWorld.writeBox(box, state),
      resolveState(state) {
        resolvedNames.push(state.name);
        return { name: state.name, states: { ...(state.states ?? {}) } };
      },
    },
  };
  const manager = createManager(host);
  const session = manager.beginBuild({ id: 'cached-resolve', plan, origin });
  assert.equal(resolvedNames.length, 1, 'plan palette resolved once at admission');
  session.recordBatch({
    index: 0,
    writes: [
      {
        box: { min: [0, 0, 0], max: [1, 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      },
    ],
  });
  session.recordBatch({
    index: 1,
    writes: [
      {
        box: { min: [1, 0, 0], max: [2, 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      },
      {
        box: { min: [2, 0, 0], max: [3, 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      },
    ],
  });
  assert.equal(resolvedNames.length, 1, 'repeated write states reuse the cached resolution');
  const summary = session.complete();
  assert.equal(summary.recorded.cells, 3);
});

test('spatial plan coverage index accepts adjacent multi-fill boxes and rejects gaps or wrong states', () => {
  const t = createFakeHost();
  const plan: BlockPlacementPlan = {
    version: 1,
    size: [2, 1, 1],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [1, 0, 0, 2, 1, 1, 0],
    ],
  };
  const manager = createManager(t.host);
  const session = manager.beginBuild({ id: 'indexed-coverage', plan, origin: [-17, 0, -17] });
  session.recordBatch({
    index: 0,
    writes: [
      {
        box: { min: [-17, 0, -17], max: [-15, 1, -16] },
        state: block('stone'),
        outcome: 'confirmed',
      },
    ],
  });
  assert.throws(
    () =>
      session.recordBatch({
        index: 1,
        writes: [
          {
            box: { min: [-17, 0, -17], max: [-14, 1, -16] },
            state: block('stone'),
            outcome: 'confirmed',
          },
        ],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  assert.throws(
    () =>
      session.recordBatch({
        index: 2,
        writes: [
          {
            box: { min: [-17, 0, -17], max: [-16, 1, -16] },
            state: block('dirt'),
            outcome: 'confirmed',
          },
        ],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );
  session.complete();
  assert.equal(manager.getInstance('indexed-coverage')?.recorded.cells, 2);
});

test('failed recordBatch persistence rolls back in-memory ownership and keeps the previous record intact', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  let failWrites = false;
  const baseKv = t.host.kv;
  const kv: InstancePropertyStore = {
    get: (key) => baseKv.get(key),
    set(key, value) {
      if (failWrites) throw new Error('disk full');
      baseKv.set(key, value);
    },
    remove: (key) => baseKv.remove(key),
    listKeys: (prefix) => baseKv.listKeys(prefix),
    totalBytes: () => baseKv.totalBytes!(),
  };
  const manager = createManager({ ...t.host, kv });
  const session = manager.beginBuild({ id: 'rollback', plan, origin });
  session.recordBatch({
    index: 0,
    writes: [
      {
        box: { min: [0, 0, 0], max: [1, 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      },
    ],
  });
  failWrites = true;
  assert.throws(
    () =>
      session.recordBatch({
        index: 1,
        writes: [
          {
            box: { min: [1, 0, 0], max: [2, 1, 1] },
            state: block('stone'),
            outcome: 'confirmed',
          },
        ],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'WRITE_FAILED',
  );
  failWrites = false;
  assert.equal(manager.getInstance('rollback')?.recorded.cells, 1);
  assert.equal(manager.getInstance('rollback')?.batches.length, 1);
  // The failed batch is not partially committed; retrying it succeeds.
  session.recordBatch({
    index: 1,
    writes: [
      {
        box: { min: [1, 0, 0], max: [2, 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      },
    ],
  });
  const summary = session.complete();
  assert.equal(summary.recorded.cells, 2);
  const reloaded = createManager({ ...t.host, kv });
  assert.equal(reloaded.getInstance('rollback')?.recorded.cells, 2);
});

test('baseline and demolish reads skip special-component inspection while snapshots keep it', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const readOptions: Array<{ checkRestore?: boolean } | undefined> = [];
  const originalWorld = t.host.world;
  const host: InstanceManagerHost = {
    ...t.host,
    world: {
      readBlock: (location, options) => {
        readOptions.push(options);
        return originalWorld.readBlock(location, options);
      },
      writeBox: (box, state) => originalWorld.writeBox(box, state),
    },
  };
  const baselineManager = createManager(host, { requirePriorBaseline: true });
  const baselineSession = baselineManager.beginBuild({ id: 'read-baseline', plan, origin });
  const baselineOp = baselineManager.captureBaseline('read-baseline');
  t.drain();
  await baselineOp.done;
  assert.deepEqual(readOptions, [{ checkRestore: false }, { checkRestore: false }]);
  baselineSession.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  baselineSession.complete();
  for (let x = 0; x < 2; x++) t.world.set(x, 0, 0, block('stone'));
  readOptions.length = 0;
  const demolishOp = baselineManager.demolish('read-baseline');
  t.drain();
  await demolishOp.done;
  assert.deepEqual(readOptions, [{ checkRestore: false }, { checkRestore: false }]);

  const snapshotManager = createManager(host);
  readOptions.length = 0;
  const snapshotSession = snapshotManager.beginBuild({ id: 'read-snapshot', plan, origin, snapshot: true });
  const snapshotOp = snapshotManager.captureSnapshot('read-snapshot');
  t.drain();
  await snapshotOp.done;
  assert.equal(readOptions.length, 2);
  assert.equal(readOptions[0], undefined);
  assert.equal(readOptions[1], undefined);
  snapshotSession.cancel();
});

function hollowPlan(
  region: Box,
  material = 'stone',
): { plan: BlockPlacementPlan; origin: Vec3 } {
  const structure = new Structure();
  for (let x = region.min[0]; x < region.max[0]; x++) {
    for (let z = region.min[2]; z < region.max[2]; z++) {
      const border =
        x === region.min[0] ||
        x === region.max[0] - 1 ||
        z === region.min[2] ||
        z === region.max[2] - 1;
      if (border) structure.set(x, region.min[1], z, block(material));
    }
  }
  return { plan: compilePlacementPlan(structure, region), origin: [...region.min] as Vec3 };
}

test('force-clear requires clear permission, rejects protected/oversized/conflicting bounds and never deletes other instances', () => {
  const region: Box = { min: [0, 0, 0], max: [5, 1, 5] };
  const target = hollowPlan(region);

  const deniedHost = createFakeHost();
  const denied = createManager(deniedHost.host, { permissions: { clear: false, demolish: true } });
  const deniedSession = denied.beginBuild({ id: 'denied', ...target });
  deniedSession.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  deniedSession.complete();
  assert.throws(
    () => denied.forceClear('denied'),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );

  const protectedHost = createFakeHost();
  const protectedManager = createManager(protectedHost.host, {
    permissions: { clear: true },
    protectedAreas: [{ min: [2, 0, 2], max: [3, 1, 3] }],
  });
  const protectedSession = protectedManager.beginBuild({ id: 'protected-box', ...target });
  protectedSession.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  protectedSession.complete();
  assert.throws(
    () => protectedManager.forceClear('protected-box'),
    (error: unknown) => error instanceof InstanceError && error.code === 'FORBIDDEN',
  );

  const tooSmallHost = createFakeHost();
  const tooSmall = createManager(tooSmallHost.host, {
    permissions: { clear: true },
    maxClearCells: 10,
  });
  const tooSmallSession = tooSmall.beginBuild({ id: 'too-large', ...target });
  tooSmallSession.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  tooSmallSession.complete();
  assert.throws(
    () => tooSmall.forceClear('too-large'),
    (error: unknown) => error instanceof InstanceError && error.code === 'INVALID',
  );

  // A hollow target's bounding box contains another instance's owned cell.
  const t = createFakeHost();
  const manager = createManager(t.host, {
    permissions: { clear: true, demolish: false },
    limits: { maxWriteCallsPerTick: 1 },
  });
  const targetSession = manager.beginBuild({ id: 'hollow-target', ...target, snapshot: true });
  const snap = manager.captureSnapshot('hollow-target');
  t.drain();
  void snap.done;
  targetSession.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  targetSession.complete();
  const center = planFromWorld({ min: [2, 0, 2], max: [3, 1, 3] }, (world) =>
    world.fill({ min: [2, 0, 2], max: [3, 1, 3] }, block('dirt')),
  );
  const centerSession = manager.beginBuild({ id: 'center-owner', ...center });
  centerSession.recordBatch({ index: 0, writes: planWrites(center.plan, center.origin) });
  centerSession.complete();
  t.world.set(2, 0, 2, block('dirt'));
  assert.throws(
    () => manager.forceClear('hollow-target'),
    (error: unknown) =>
      error instanceof InstanceError &&
      error.code === 'CONFLICT' &&
      error.reason.includes('center-owner'),
  );
  assert.throws(
    () =>
      manager.clear({
        box: { min: [0, 0, 0], max: [1, 1, 1] },
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.equal(manager.getInstance('hollow-target')?.status, 'complete');
  assert.equal(manager.getInstance('center-owner')?.recorded.cells, 1);

  // An active build overlapping the bounding box also blocks force-clear.
  const activeHost = createFakeHost();
  const activeManager = createManager(activeHost.host, {
    permissions: { clear: true },
    limits: { maxWriteCallsPerTick: 1 },
  });
  const activeTarget = activeManager.beginBuild({ id: 'active-target', ...target });
  activeTarget.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  activeTarget.complete();
  const activeOverlap = activeManager.beginBuild({ id: 'active-center', ...center });
  assert.throws(
    () => activeManager.forceClear('active-target'),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  activeOverlap.cancel();
});

test('force-clear clears the whole actual bounding box including extra blocks, leaves outside sentinels, and consumes instance state idempotently', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [5, 1, 5] };
  const target = hollowPlan(region);
  const manager = createManager(t.host, {
    permissions: { clear: true, demolish: false },
    limits: { maxWriteCallsPerTick: 1 },
  });
  const session = manager.beginBuild({ id: 'hollow-force', ...target, snapshot: true });
  const snap = manager.captureSnapshot('hollow-force');
  t.drain();
  await snap.done;
  session.recordBatch({ index: 0, writes: planWrites(target.plan, target.origin) });
  session.complete();
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      if (x === 0 || x === 4 || z === 0 || z === 4)
        t.world.set(x, 0, z, block('stone'));
    }
  }
  // Extra content inside the bounding box (not owned by target) and outside sentinels.
  t.world.set(2, 0, 2, block('gold_block'));
  t.world.set(-1, 0, 0, block('gold_block'));
  t.world.set(5, 0, 2, block('gold_block'));
  const readsBefore = t.world.operations.filter((entry) => entry.kind === 'read').length;

  const op = manager.forceClear('hollow-force');
  const opPromise = op.done;
  t.drain();
  const result = await opPromise;
  const done = manager.getInstance('hollow-force');
  assert.equal(done?.status, 'demolished');
  assert.equal(done?.recorded.cells, 0);
  assert.equal(done?.recorded.boxes, 0);
  assert.equal(done?.snapshot.state, 'none');
  assert.equal(done?.lastOperation?.kind, 'force-clear');
  assert.equal(done?.lastOperation?.outcome, 'done');
  assert.equal(t.world.operations.filter((entry) => entry.kind === 'read').length, readsBefore);
  for (let x = 0; x < 5; x++)
    for (let z = 0; z < 5; z++) assert.equal(t.world.get(x, 0, z).name, 'minecraft:air');
  assert.equal(t.world.get(-1, 0, 0).name, 'minecraft:gold_block');
  assert.equal(t.world.get(5, 0, 2).name, 'minecraft:gold_block');
  assert.equal(result.kind, 'force-clear');
  assert.equal(result.mode, 'force-clear');
  assert.deepEqual(result.box, { min: [0, 0, 0], max: [5, 1, 5] });
  assert.equal(result.totalCells, 25);
  assert.equal(result.writtenCells, 25);
  assert.equal(result.fillCalls, 1);
  assert.equal(result.status, 'demolished');
  assert.equal(result.remainingCells, 0);
  assert.equal(result.readCells, 0);
  assert.equal(result.verifiedCells, 0);
  assert.match(result.warning, /extra blocks/i);

  const repeat = manager.forceClear('hollow-force');
  const repeatPromise = repeat.done;
  t.drain();
  const repeatResult = await repeatPromise;
  assert.equal(repeatResult.kind, 'force-clear');
  assert.equal(repeatResult.status, 'demolished');
  assert.equal(repeatResult.writtenCells, 25);
});

test('force-clear cancellation and failure preserve ownership, restore status, and a retry succeeds', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [20, 1, 16] };
  const plan = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, {
    permissions: { clear: true },
    limits: { maxWriteCallsPerTick: 1 },
    authorize: () => true,
  });
  const session = manager.beginBuild({ id: 'force-cancel', ...plan });
  session.recordBatch({ index: 0, writes: planWrites(plan.plan, plan.origin) });
  session.complete();
  for (let x = 0; x < 20; x++) for (let z = 0; z < 16; z++) t.world.set(x, 0, z, block('stone'));

  const op = manager.forceClear('force-cancel');
  t.step();
  assert.throws(
    () => manager.clear({ box: region }),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  assert.throws(
    () => manager.forceClear('force-cancel'),
    (error: unknown) => error instanceof InstanceError && error.code === 'BUSY',
  );
  const rejection = op.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  op.cancel();
  const cancelError = await rejection;
  assert.ok(cancelError instanceof InstanceError);
  assert.equal(cancelError.code, 'CANCELLED');
  assert.equal((cancelError.partial as { writtenCells: number }).writtenCells, 256);
  t.drain();
  const afterCancel = manager.getInstance('force-cancel');
  assert.equal(afterCancel?.status, 'complete');
  assert.equal(afterCancel?.recorded.cells, 320);
  assert.equal(afterCancel?.lastOperation?.kind, 'force-clear');
  assert.equal(afterCancel?.lastOperation?.outcome, 'cancelled');
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(19, 0, 15).name, 'minecraft:stone');

  // Failure after one chunk also restores the prior status and keeps ownership.
  const failOp = manager.forceClear('force-cancel');
  t.step();
  t.world.failWrites = true;
  t.step();
  const failError = await failOp.done.then(
    () => undefined,
    (error: unknown) => error,
  );
  t.world.failWrites = false;
  assert.ok(failError instanceof InstanceError);
  assert.equal(failError.code, 'WRITE_FAILED');
  assert.equal((failError.partial as { writtenCells: number }).writtenCells, 256);
  t.drain();
  const afterFail = manager.getInstance('force-cancel');
  assert.equal(afterFail?.status, 'complete');
  assert.equal(afterFail?.recorded.cells, 320);
  assert.equal(afterFail?.lastOperation?.outcome, 'failed');

  // Retry clears both chunk columns and marks the instance demolished.
  const retry = manager.forceClear('force-cancel');
  t.drain();
  const retryResult = await retry.done;
  assert.equal(retryResult.writtenCells, 320);
  assert.equal(retryResult.fillCalls, 2);
  assert.equal(retryResult.status, 'demolished');
  const afterRetry = manager.getInstance('force-cancel');
  assert.equal(afterRetry?.status, 'demolished');
  assert.equal(afterRetry?.recorded.cells, 0);
  assert.equal(afterRetry?.lastOperation?.outcome, 'done');
});

test('incremental batch persistence writes only bounded delta shards and compacts completed history', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [8, 4, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const baseKv = t.host.kv;
  const writes: Array<{ key: string; chars: number }> = [];
  const removals: string[] = [];
  const kv: InstancePropertyStore = {
    get: (key) => baseKv.get(key),
    set(key, value) {
      writes.push({ key, chars: key.length + value.length });
      baseKv.set(key, value);
    },
    remove(key) {
      removals.push(key);
      baseKv.remove(key);
    },
    listKeys: (prefix) => baseKv.listKeys(prefix),
    totalBytes: () => baseKv.totalBytes!(),
  };
  const manager = createManager({ ...t.host, kv });
  const session = manager.beginBuild({
    id: 'amp',
    plan,
    origin,
    plannedBatches: Array.from({ length: 16 }, (_, index) => ({ index })),
  });
  const baseShardKeys = [...t.kv.map.keys()].filter((key) => key.includes('.s.'));
  assert.ok(baseShardKeys.length > 0);
  const baseShardSnapshot = new Map(baseShardKeys.map((key) => [key, t.kv.map.get(key)!]));
  writes.length = 0;
  removals.length = 0;

  const cellWrites: BatchWrite[] = [];
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 4; y++)
      cellWrites.push({
        box: { min: [x, y, 0], max: [x + 1, y + 1, 1] },
        state: block('stone'),
        outcome: 'confirmed',
      });
  let batchWriteChars = 0;
  for (let index = 0; index < 16; index++) {
    writes.length = 0;
    session.recordBatch({
      index,
      writes: cellWrites.slice(index * 2, index * 2 + 2),
    });
    // Each ordinary batch appends one delta op and switches the bounded root;
    // historical base/plan shards are never rewritten.
    assert.equal(writes.length, 2, `batch ${index} writes ${writes.map((w) => w.key).join(',')}`);
    assert.ok(writes.some((write) => write.key.endsWith('.r')));
    assert.ok(writes.some((write) => write.key.includes('.d.')));
    assert.ok(writes.every((write) => !write.key.includes('.s.')));
    assert.ok(writes.every((write) => write.chars < 4096));
    batchWriteChars += writes.reduce((sum, write) => sum + write.chars, 0);
  }
  assert.equal(removals.length, 0, 'incremental batch commits do not rewrite or remove old shards');
  for (const [key, value] of baseShardSnapshot) assert.equal(t.kv.map.get(key), value);
  const infoDuring = manager.store.rootInfo('amp');
  assert.equal(infoDuring?.version, 2);
  assert.equal(infoDuring?.deltas, 16);
  const deltaKeysDuring = [...t.kv.map.keys()].filter((key) => key.includes('.d.'));
  assert.equal(deltaKeysDuring.length, 16);
  assert.equal(session.summary.batches.length, 16);
  assert.equal(session.summary.recorded.cells, 32);

  writes.length = 0;
  removals.length = 0;
  const completed = session.complete({ stats: { blocksWritten: 32 } });
  assert.equal(completed.status, 'complete');
  assert.equal(completed.recorded.cells, 32);
  assert.equal(completed.batches.length, 0);
  assert.equal(manager.store.rootInfo('amp')?.deltas, 0);
  assert.equal([...t.kv.map.keys()].filter((key) => key.includes('.d.')).length, 0);
  assert.ok(removals.some((key) => key.includes('.d.')));
  const storedText = [...t.kv.map.values()].join('\n');
  assert.equal(storedText.includes('"planned"'), false);
  assert.equal(storedText.includes('"batches"'), false);
  const finalBytes = completed.storage!.recordBytes;
  assert.ok(finalBytes > 0 && finalBytes < 12_000);
  assert.ok(
    batchWriteChars / Math.max(1, session.summary.storage!.recordBytes) < 6,
    'incremental build write amplification stays bounded',
  );
  assert.ok(finalBytes < batchWriteChars, 'completed compact record is smaller than cumulative build writes');

  const reloaded = createManager({ ...t.host, kv });
  const loaded = reloaded.getInstance('amp');
  assert.equal(loaded?.status, 'complete');
  assert.equal(loaded?.recorded.cells, 32);
  assert.equal(loaded?.batches.length, 0);
  assert.equal(reloaded.loadDiagnostics().length, 0);
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 4; y++) t.world.set(x, y, 0, block('stone'));
  const demolish = reloaded.demolish('amp');
  t.drain();
  const result = await demolish.done;
  assert.equal(result.writtenCells, 32);
  assert.equal(reloaded.getInstance('amp')?.status, 'demolished');
});

test('terminal restore, force-clear and precise demolish reclaim snapshot/baseline/write data while retaining valid partial records', async () => {
  // Restore terminal: reclaim snapshot/entries/palette.
  const restoreHost = createFakeHost();
  const restoreRegion: Box = { min: [0, 0, 0], max: [4, 1, 4] };
  const restorePlan = planFromWorld(restoreRegion, (world) => world.fill(restoreRegion, block('stone')));
  for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++)
    restoreHost.world.set(x, 0, z, block((x + z) % 2 === 0 ? 'dirt' : 'cobblestone'));
  const restoreManager = createManager(restoreHost.host);
  const restoreSession = restoreManager.beginBuild({ id: 'restore-reclaim', ...restorePlan, snapshot: true });
  const snapshot = restoreManager.captureSnapshot('restore-reclaim');
  restoreHost.drain();
  await snapshot.done;
  restoreSession.recordBatch({ index: 0, writes: planWrites(restorePlan.plan, restorePlan.origin) });
  restoreSession.complete();
  for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++) restoreHost.world.set(x, 0, z, block('stone'));
  const restoreReloadBeforeOp = createManager(restoreHost.host);
  const beforeRestoreSummary = restoreReloadBeforeOp.getInstance('restore-reclaim');
  const beforeRestoreBytes = beforeRestoreSummary?.storage?.recordBytes ?? 0;
  assert.ok(beforeRestoreBytes > 0);
  assert.equal(beforeRestoreSummary?.snapshot.state, 'complete');
  assert.equal(beforeRestoreSummary?.snapshot.cells, 16);
  assert.equal(restoreReloadBeforeOp.loadDiagnostics().length, 0);
  const restoreOp = restoreReloadBeforeOp.restore('restore-reclaim');
  restoreHost.drain();
  await restoreOp.done;
  const restored = restoreReloadBeforeOp.getInstance('restore-reclaim');
  assert.equal(restored?.status, 'restored');
  assert.equal(restored?.recorded.cells, 0);
  assert.equal(restored?.snapshot.state, 'none');
  assert.equal(restored?.snapshot.cells, 0);
  assert.equal(restored?.baseline.state, 'none');
  assert.ok((restored?.storage?.recordBytes ?? Infinity) < beforeRestoreBytes);
  assert.ok((restored?.storage?.recordBytes ?? Infinity) < 1500);
  assert.equal([...restoreHost.kv.map.keys()].filter((key) => key.includes('.d.')).length, 0);
  assert.equal(restoreManager.store.rootInfo('restore-reclaim')?.deltas, 0);
  assert.throws(
    () => restoreReloadBeforeOp.restore('restore-reclaim'),
    (error: unknown) => error instanceof InstanceError && error.code === 'CONFLICT',
  );
  const restoreReloaded = createManager(restoreHost.host);
  assert.equal(restoreReloaded.getInstance('restore-reclaim')?.status, 'restored');
  assert.equal(restoreReloaded.getInstance('restore-reclaim')?.recorded.cells, 0);

  // Force-clear terminal: reclaim snapshot/baseline and keep bounds for retry.
  const clearHost = createFakeHost();
  const clearRegion: Box = { min: [0, 0, 0], max: [5, 1, 5] };
  const clearPlan = planFromWorld(clearRegion, (world) => world.fill(clearRegion, block('stone')));
  const clearManager = createManager(clearHost.host, {
    permissions: { clear: true },
    limits: { maxWriteCallsPerTick: 1 },
  });
  const clearSession = clearManager.beginBuild({ id: 'clear-reclaim', ...clearPlan, snapshot: true });
  const clearSnap = clearManager.captureSnapshot('clear-reclaim');
  clearHost.drain();
  await clearSnap.done;
  clearSession.recordBatch({ index: 0, writes: planWrites(clearPlan.plan, clearPlan.origin) });
  clearSession.complete();
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) clearHost.world.set(x, 0, z, block('stone'));
  clearHost.world.set(2, 0, 2, block('gold_block'));
  const beforeClearBytes = clearManager.getInstance('clear-reclaim')?.storage?.recordBytes ?? 0;
  assert.ok(beforeClearBytes > 0);
  const clearOp = clearManager.forceClear('clear-reclaim');
  clearHost.drain();
  await clearOp.done;
  const cleared = clearManager.getInstance('clear-reclaim');
  assert.equal(cleared?.status, 'demolished');
  assert.equal(cleared?.recorded.cells, 0);
  assert.equal(cleared?.snapshot.state, 'none');
  assert.equal(cleared?.baseline.state, 'none');
  assert.deepEqual(cleared?.bounds, clearRegion);
  assert.ok((cleared?.storage?.recordBytes ?? Infinity) < 1500);
  assert.ok(beforeClearBytes > 0);
  assert.equal(
    [...clearHost.kv.map.values()].every((value) => !value.includes('minecraft:stone')),
    true,
    'terminal compaction removes palette/entry/snapshot block data',
  );
  assert.equal([...clearHost.kv.map.keys()].filter((key) => key.includes('.d.')).length, 0);
  const clearReloaded = createManager(clearHost.host, { permissions: { clear: true } });
  const retry = clearReloaded.forceClear('clear-reclaim');
  clearHost.drain();
  const retryResult = await retry.done;
  assert.equal(retryResult.status, 'demolished');
  assert.equal(retryResult.writtenCells, 25);

  // Partial precise demolish keeps unresolved ownership/snapshot and survives reload.
  const partialHost = createFakeHost();
  const partialRegion: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const partialPlan = planFromWorld(partialRegion, (world) => world.fill(partialRegion, block('stone')));
  const buildManager = createManager(partialHost.host);
  const partialSession = buildManager.beginBuild({ id: 'partial-reclaim', ...partialPlan, snapshot: true });
  const partialSnap = buildManager.captureSnapshot('partial-reclaim');
  partialHost.drain();
  await partialSnap.done;
  partialSession.recordBatch({
    index: 0,
    writes: [
      { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
      { box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'unverified' },
      { box: { min: [2, 0, 0], max: [3, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
    ],
  });
  partialSession.complete();
  for (let x = 0; x < 3; x++) partialHost.world.set(x, 0, 0, block('stone'));
  const partialManager = createManager(partialHost.host, {
    protectedAreas: [{ min: [2, 0, 0], max: [3, 1, 1] }],
  });
  const partialOp = partialManager.demolish('partial-reclaim');
  partialHost.drain();
  const partialResult = await partialOp.done;
  assert.equal(partialResult.writtenCells, 1);
  assert.equal(partialResult.remainingCells, 2);
  const partialSummary = partialManager.getInstance('partial-reclaim');
  assert.equal(partialSummary?.status, 'complete');
  assert.equal(partialSummary?.recorded.cells, 2);
  assert.equal(partialSummary?.snapshot.state, 'complete');
  assert.equal(partialSummary?.snapshot.cells, 3);
  assert.ok((partialSummary?.storage?.recordBytes ?? 0) > 500);
  const partialReloaded = createManager(partialHost.host);
  const partialReloadedSummary = partialReloaded.getInstance('partial-reclaim');
  assert.equal(partialReloadedSummary?.recorded.cells, 2);
  assert.equal(partialReloadedSummary?.snapshot.state, 'complete');
  assert.equal(partialReloadedSummary?.lastOperation?.outcome, 'done');
  assert.equal(partialReloaded.loadDiagnostics().length, 0);
});

test('continuous build and demolish cycles keep terminal storage bounded and leave no orphan shards', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 2] };
  const compiled = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host);
  for (let cycle = 0; cycle < 8; cycle++) {
    const id = `cycle-${cycle}`;
    const session = manager.beginBuild({ id, ...compiled });
    session.recordBatch({
      index: 0,
      writes: [
        { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
        { box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
        { box: { min: [0, 0, 1], max: [1, 1, 2] }, state: block('stone'), outcome: 'confirmed' },
        { box: { min: [1, 0, 1], max: [2, 1, 2] }, state: block('stone'), outcome: 'confirmed' },
      ],
    });
    session.complete();
    for (let x = 0; x < 2; x++) for (let z = 0; z < 2; z++) t.world.set(x, 0, z, block('stone'));
    const op = manager.demolish(id);
    t.drain();
    const result = await op.done;
    assert.equal(result.writtenCells, 4);
    const summary = manager.getInstance(id);
    assert.equal(summary?.status, 'demolished');
    assert.equal(summary?.recorded.cells, 0);
    assert.ok((summary?.storage?.recordBytes ?? Infinity) < 1500);
    const keys = [...t.kv.map.keys()].filter((key) => key.includes(`.v1.${id}.`));
    assert.equal(keys.filter((key) => key.includes('.d.')).length, 0);
    assert.equal(keys.filter((key) => key.includes('.s.')).length, 1);
    assert.equal(keys.filter((key) => key.endsWith('.r')).length, 1);
  }
  const reloaded = createManager(t.host);
  assert.equal(reloaded.listInstances().length, 8);
  assert.equal(reloaded.loadDiagnostics().length, 0);
  assert.ok(t.kv.totalBytes() < 8 * 1000 + 512);
  for (let cycle = 0; cycle < 8; cycle++) reloaded.forgetInstance(`cycle-${cycle}`);
  assert.equal(t.kv.map.size, 0);
});

test('capacity shortage, root write failure and orphan delta shards fail safely and recover', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const baseKv = t.host.kv;
  let failRoot = false;
  const kv: InstancePropertyStore = {
    get: (key) => baseKv.get(key),
    set(key, value) {
      if (failRoot && key.endsWith('.r')) throw new Error('root write failed');
      baseKv.set(key, value);
    },
    remove: (key) => baseKv.remove(key),
    listKeys: (prefix) => baseKv.listKeys(prefix),
    totalBytes: () => baseKv.totalBytes!(),
  };
  const manager = createManager({ ...t.host, kv }, { store: { maxTotalBytes: 10_000 } });
  const session = manager.beginBuild({ id: 'safe-writes', plan, origin });
  session.recordBatch({
    index: 0,
    writes: [{ box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
  });
  const beforeRootFailureKeys = new Set(t.kv.map.keys());
  const beforeRootFailureRoot = t.kv.map.get('bewright.inst.v1.safe-writes.r');
  failRoot = true;
  assert.throws(
    () =>
      session.recordBatch({
        index: 1,
        writes: [{ box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'WRITE_FAILED',
  );
  failRoot = false;
  assert.equal(t.kv.map.get('bewright.inst.v1.safe-writes.r'), beforeRootFailureRoot);
  assert.deepEqual([...t.kv.map.keys()].sort(), [...beforeRootFailureKeys].sort());
  assert.equal(manager.getInstance('safe-writes')?.recorded.cells, 1);
  assert.equal(manager.getInstance('safe-writes')?.batches.length, 1);

  // Fill remaining capacity with an unrelated property; the next increment is
  // rejected before writing any shard and can be retried after freeing space.
  const unrelatedKey = 'other.capacity-filler';
  const usedBeforeFiller = t.kv.totalBytes();
  const fillerLength = Math.max(1, 9_999 - usedBeforeFiller - unrelatedKey.length);
  t.kv.set(unrelatedKey, 'x'.repeat(fillerLength));
  const keysBeforeCapacityFailure = new Set(t.kv.map.keys());
  assert.throws(
    () =>
      session.recordBatch({
        index: 1,
        writes: [{ box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
      }),
    (error: unknown) => error instanceof InstanceError && error.code === 'BUSY',
  );
  assert.deepEqual([...t.kv.map.keys()].sort(), [...keysBeforeCapacityFailure].sort());
  assert.equal(manager.getInstance('safe-writes')?.recorded.cells, 1);
  t.kv.remove(unrelatedKey);
  session.recordBatch({
    index: 1,
    writes: [{ box: { min: [1, 0, 0], max: [2, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
  });
  assert.equal(manager.getInstance('safe-writes')?.recorded.cells, 2);
  session.complete();
  const rootInfo = manager.store.rootInfo('safe-writes');
  assert.equal(rootInfo?.deltas, 0);

  // Orphan delta/base shards from an interrupted old commit are ignored on
  // load and pruned by the next compact save.
  const rootBefore = t.kv.map.get('bewright.inst.v1.safe-writes.r')!;
  const generation = (JSON.parse(rootBefore) as { g: number }).g;
  const orphanDelta = `bewright.inst.v1.safe-writes.d.${generation}.999`;
  const orphanBase = `bewright.inst.v1.safe-writes.s.999.0`;
  t.kv.map.set(orphanDelta, 'orphan-delta');
  t.kv.map.set(orphanBase, 'orphan-base');
  const reloaded = createManager(t.host);
  assert.equal(reloaded.loadDiagnostics().length, 0);
  assert.equal(reloaded.getInstance('safe-writes')?.recorded.cells, 2);
  reloaded.forgetInstance('safe-writes');
  assert.equal(t.kv.map.has(orphanDelta), false);
  assert.equal(t.kv.map.has(orphanBase), false);

  // Corrupted committed delta fails closed with a diagnostic.
  const corruptHost = createFakeHost();
  const corruptManager = createManager(corruptHost.host);
  const corruptSession = corruptManager.beginBuild({ id: 'corrupt-delta', plan, origin });
  corruptSession.recordBatch({
    index: 0,
    writes: [{ box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' }],
  });
  const deltaKey = [...corruptHost.kv.map.keys()].find((key) => key.includes('.d.'))!;
  const originalDelta = corruptHost.kv.map.get(deltaKey)!;
  corruptHost.kv.map.set(deltaKey, `${originalDelta.slice(0, -1)}!`);
  const broken = createManager(corruptHost.host);
  assert.equal(broken.loadDiagnostics().length, 1);
  assert.equal(broken.getInstance('corrupt-delta'), undefined);
  assert.throws(
    () => broken.beginBuild({ id: 'blocked', plan, origin }),
    (error: unknown) => error instanceof InstanceError && error.code === 'BUSY',
  );
});

test('incremental overwrite cuts replay after reload and preserve same-material ownership', async () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, { permissions: { overwrite: true } });
  const owner = manager.beginBuild({ id: 'cut-owner', plan, origin });
  owner.recordBatch({ index: 0, writes: planWrites(plan, origin) });
  owner.complete();
  for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));

  const dirtRegion: Box = { min: [1, 0, 0], max: [2, 1, 1] };
  const dirtPlan = planFromWorld(dirtRegion, (world) => world.fill(dirtRegion, block('dirt')));
  const overwriter = manager.beginBuild({
    id: 'cut-new',
    ...dirtPlan,
    overwrite: { confirmed: true },
  });
  overwriter.recordBatch({ index: 0, writes: planWrites(dirtPlan.plan, dirtPlan.origin) });
  assert.equal(manager.getInstance('cut-owner')?.recorded.cells, 2);
  assert.equal(manager.getInstance('cut-new')?.recorded.cells, 1);

  // Reload before the new build completes: replaying the cut delta must leave
  // the old owner's remaining cells intact and the new owner intact.
  const reloaded = createManager(t.host, { permissions: { overwrite: true } });
  assert.equal(reloaded.getInstance('cut-owner')?.recorded.cells, 2);
  assert.equal(reloaded.getInstance('cut-new')?.recorded.cells, 1);
  assert.equal(reloaded.loadDiagnostics().length, 0);
  reloaded.forgetInstance('cut-new');
  const demolish = reloaded.demolish('cut-owner');
  t.drain();
  const result = await demolish.done;
  assert.equal(result.writtenCells, 2);
  assert.equal(t.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(t.world.get(1, 0, 0).name, 'minecraft:stone');
  assert.equal(t.world.get(2, 0, 0).name, 'minecraft:air');

  // Same-material overwrite: only cells actually changed by the new write are
  // cut from the old owner; the unchanged pre-existing cell stays with A.
  const sameHost = createFakeHost();
  const sameRegion: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const samePlan = planFromWorld(sameRegion, (world) => world.fill(sameRegion, block('stone')));
  const sameManager = createManager(sameHost.host, {
    permissions: { overwrite: true },
    requirePriorBaseline: true,
  });
  const a = sameManager.beginBuild({ id: 'same-owner', ...samePlan });
  const baseA = sameManager.captureBaseline('same-owner');
  sameHost.drain();
  await baseA.done;
  a.recordBatch({ index: 0, writes: planWrites(samePlan.plan, samePlan.origin) });
  a.complete();
  sameHost.world.set(0, 0, 0, block('stone'));
  sameHost.world.set(1, 0, 0, block('dirt'));
  const b = sameManager.beginBuild({
    id: 'same-new',
    ...samePlan,
    overwrite: { confirmed: true },
  });
  const baseB = sameManager.captureBaseline('same-new');
  sameHost.drain();
  await baseB.done;
  b.recordBatch({ index: 0, writes: planWrites(samePlan.plan, samePlan.origin) });
  assert.equal(sameManager.getInstance('same-owner')?.recorded.cells, 1);
  assert.equal(sameManager.getInstance('same-new')?.recorded.cells, 2);
  const sameReloaded = createManager(sameHost.host, {
    permissions: { overwrite: true },
    requirePriorBaseline: true,
  });
  assert.equal(sameReloaded.getInstance('same-owner')?.recorded.cells, 1);
  assert.equal(sameReloaded.getInstance('same-new')?.recorded.cells, 2);
  assert.equal(sameReloaded.getInstance('same-new')?.baseline.sameCells, 1);
  sameReloaded.forgetInstance('same-new');
  const demoA = sameReloaded.demolish('same-owner');
  sameHost.drain();
  const demoAResult = await demoA.done;
  assert.equal(demoAResult.writtenCells, 1);
  // A still owns cell 0 (B's same-material baseline did not claim it), while
  // cell 1 was cut from A and belongs to B.
  assert.equal(sameHost.world.get(0, 0, 0).name, 'minecraft:air');
  assert.equal(sameHost.world.get(1, 0, 0).name, 'minecraft:dirt');
});

function writeLegacyV1Record(
  kv: FakeKV,
  record: Record<string, unknown>,
  generation = 7,
): void {
  const id = record.id as string;
  const payload = serializeInstance(record as never);
  const shardChars = 53;
  const shardCount = Math.max(1, Math.ceil(payload.length / shardChars));
  for (let index = 0; index < shardCount; index++) {
    kv.set(
      `bewright.inst.v1.${id}.s.${generation}.${index}`,
      payload.slice(index * shardChars, (index + 1) * shardChars),
    );
  }
  const root = {
    v: 1,
    g: generation,
    n: shardCount,
    l: payload.length,
    h: hashTextForTest(payload),
    u: record.updated,
  };
  kv.set(`bewright.inst.v1.${id}.r`, JSON.stringify(root));
}

function hashTextForTest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

test('legacy v1 records load unchanged and migrate to compact v2 storage without losing ownership', async () => {
  const t = createFakeHost();
  const legacy: Record<string, unknown> = {
    v: 1,
    id: 'legacy-old',
    taskId: 'legacy-task',
    digest: 'legacy-digest',
    dimension: 'overworld',
    origin: [0, 0, 0],
    size: [2, 1, 1],
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    cells: 2,
    fills: 1,
    palette: [
      { n: 'minecraft:stone' },
      { n: 'minecraft:dirt' },
    ],
    entries: [
      [0, 0, 0, 1, 1, 1, 0, 0],
      [1, 0, 0, 2, 1, 1, 0, 0],
    ],
    snapshot: {
      requested: true,
      state: 'complete',
      entries: [
        [0, 0, 0, 1, 1, 1, 1],
        [1, 0, 0, 2, 1, 1, 1],
      ],
    },
    baseline: { state: 'complete', same: [] },
    status: 'complete',
    vmode: 'full',
    created: 1,
    updated: 1,
    finished: 1,
    planned: [
      { i: 0, d: 'plan-a', c: 1 },
      { i: 1, d: 'plan-b', c: 1 },
    ],
    batches: [
      { i: 0, d: 'plan-a', c: 1, k: 1, u: 0, x: 0, o: 'confirmed' },
      { i: 1, d: 'plan-b', c: 1, k: 1, u: 0, x: 0, o: 'confirmed' },
    ],
    meta: { legacy: true },
  };
  writeLegacyV1Record(t.kv, legacy);
  const rawStore = new InstanceStore(t.kv);
  const raw = rawStore.load('legacy-old');
  assert.equal(raw?.planned?.length, 2);
  assert.equal(raw?.batches?.length, 2);
  assert.equal(raw?.entries.length, 2);
  const legacyBytes = [...t.kv.map.values()].reduce((sum, value) => sum + value.length, 0);

  const manager = createManager(t.host);
  const summary = manager.getInstance('legacy-old');
  assert.equal(summary?.status, 'complete');
  assert.equal(summary?.recorded.cells, 2);
  assert.equal(summary?.snapshot.state, 'complete');
  assert.equal(summary?.snapshot.cells, 2);
  assert.equal(summary?.baseline.state, 'complete');
  assert.equal(summary?.batches.length, 0);
  assert.deepEqual(summary?.metadata, { legacy: true });
  assert.equal(manager.store.rootInfo('legacy-old')?.version, 2);
  assert.equal(manager.store.rootInfo('legacy-old')?.deltas, 0);
  assert.equal([...t.kv.map.keys()].filter((key) => key.includes('.s.7.')).length, 0);
  const migratedText = [...t.kv.map.values()].join('\n');
  assert.equal(migratedText.includes('"planned"'), false);
  assert.equal(migratedText.includes('"batches"'), false);
  assert.ok((summary?.storage?.recordBytes ?? Infinity) < legacyBytes);
  assert.equal(manager.loadDiagnostics().length, 0);

  for (let x = 0; x < 2; x++) t.world.set(x, 0, 0, block('stone'));
  const op = manager.demolish('legacy-old');
  t.drain();
  const result = await op.done;
  assert.equal(result.writtenCells, 2);
  assert.equal(result.skippedByReason['preexisting-same'], 0);
  assert.equal(manager.getInstance('legacy-old')?.status, 'demolished');

  // Old terminal records with stale snapshot/baseline/plan history are
  // reduced to bounded summaries on load.
  const terminalHost = createFakeHost();
  const oldTerminal: Record<string, unknown> = {
    ...legacy,
    id: 'legacy-terminal',
    entries: [],
    snapshot: {
      requested: true,
      state: 'none',
      entries: [],
    },
    baseline: { state: 'none', same: [] },
    planned: legacy.planned,
    batches: legacy.batches,
    status: 'demolished',
  };
  writeLegacyV1Record(terminalHost.kv, oldTerminal);
  const terminalManager = createManager(terminalHost.host);
  const terminalSummary = terminalManager.getInstance('legacy-terminal');
  assert.equal(terminalSummary?.status, 'demolished');
  assert.equal(terminalSummary?.recorded.cells, 0);
  assert.equal(terminalSummary?.batches.length, 0);
  assert.ok((terminalSummary?.storage?.recordBytes ?? Infinity) < 1500);
  assert.equal(terminalManager.store.rootInfo('legacy-terminal')?.version, 2);
});

test('reloading during demolish checkpoint or running force-clear restores status and keeps ownership safe for retry', async () => {
  const demoTarget = createFakeHost();
  const demoRegion: Box = { min: [0, 0, 0], max: [4, 1, 1] };
  const demoPlan = planFromWorld(demoRegion, (world) => world.fill(demoRegion, block('stone')));
  const demoManager = createManager(demoTarget.host, {
    limits: { maxReadsPerTick: 1, maxWritesPerTick: 1, maxWriteCallsPerTick: 1 },
    checkpointEveryCells: 1,
  });
  const demoSession = demoManager.beginBuild({ id: 'interrupted-demo', ...demoPlan });
  demoSession.recordBatch({ index: 0, writes: planWrites(demoPlan.plan, demoPlan.origin) });
  demoSession.complete();
  for (let x = 0; x < 4; x++) demoTarget.world.set(x, 0, 0, block('stone'));
  const demoOp = demoManager.demolish('interrupted-demo');
  demoTarget.step();
  // A checkpoint delta has already trimmed one resolved cell on disk while the
  // instance is still marked demolishing.
  const interruptedDemoHost = createFakeHost();
  for (const [key, value] of demoTarget.kv.map) interruptedDemoHost.kv.map.set(key, value);
  const demoReloaded = createManager(interruptedDemoHost.host, {
    limits: { maxReadsPerTick: 1, maxWritesPerTick: 1, maxWriteCallsPerTick: 1 },
    checkpointEveryCells: 1,
  });
  void demoOp.done.catch(() => undefined);
  const recoveredDemo = demoReloaded.getInstance('interrupted-demo');
  assert.equal(recoveredDemo?.status, 'complete');
  assert.equal(recoveredDemo?.recorded.cells, 3);
  assert.equal(demoReloaded.loadDiagnostics().length, 0);
  for (let x = 0; x < 4; x++) interruptedDemoHost.world.set(x, 0, 0, block('stone'));
  const retryDemo = demoReloaded.demolish('interrupted-demo');
  interruptedDemoHost.drain();
  const retryDemoResult = await retryDemo.done;
  assert.equal(retryDemoResult.writtenCells, 3);
  assert.equal(demoReloaded.getInstance('interrupted-demo')?.status, 'demolished');

  const clearTarget = createFakeHost();
  const clearRegion: Box = { min: [0, 0, 0], max: [20, 1, 1] };
  const clearPlan = planFromWorld(clearRegion, (world) => world.fill(clearRegion, block('stone')));
  const clearManager = createManager(clearTarget.host, {
    permissions: { clear: true },
    limits: { maxWriteCallsPerTick: 1 },
  });
  const clearSession = clearManager.beginBuild({ id: 'interrupted-clear', ...clearPlan, snapshot: true });
  const clearSnap = clearManager.captureSnapshot('interrupted-clear');
  clearTarget.drain();
  await clearSnap.done;
  clearSession.recordBatch({ index: 0, writes: planWrites(clearPlan.plan, clearPlan.origin) });
  clearSession.complete();
  for (let x = 0; x < 20; x++) clearTarget.world.set(x, 0, 0, block('stone'));
  const clearOp = clearManager.forceClear('interrupted-clear');
  clearTarget.step();
  const interruptedClearHost = createFakeHost();
  for (const [key, value] of clearTarget.kv.map) interruptedClearHost.kv.map.set(key, value);
  const clearReloaded = createManager(interruptedClearHost.host, {
    permissions: { clear: true },
    limits: { maxWriteCallsPerTick: 1 },
  });
  void clearOp.done.catch(() => undefined);
  const recoveredClear = clearReloaded.getInstance('interrupted-clear');
  assert.equal(recoveredClear?.status, 'complete');
  assert.equal(recoveredClear?.recorded.cells, 20);
  assert.equal(recoveredClear?.snapshot.state, 'complete');
  assert.equal(clearReloaded.getInstance('interrupted-clear')?.lastOperation?.outcome, 'failed');
  const retryClear = clearReloaded.forceClear('interrupted-clear');
  interruptedClearHost.drain();
  const retryClearResult = await retryClear.done;
  assert.equal(retryClearResult.writtenCells, 20);
  assert.equal(clearReloaded.getInstance('interrupted-clear')?.status, 'demolished');
});

test('multi-record overwrite commit rolls back roots and recovers a leftover journal after storage failure', () => {
  function runFailure(mode: 'once' | 'persistent-rollback') {
    const t = createFakeHost();
    const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
    const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
    const baseKv = t.host.kv;
    let fail = false;
    let rollbackFailure = false;
    let failedOnce = false;
    const kv: InstancePropertyStore = {
      get: (key) => baseKv.get(key),
      set(key, value) {
        if (fail && key.endsWith('.r')) {
          if (mode === 'once' && key.includes('tx-z.r') && !failedOnce) {
            failedOnce = true;
            throw new Error('target root failed');
          }
          if (mode === 'persistent-rollback' && (key.includes('tx-z.r') || rollbackFailure)) {
            rollbackFailure = true;
            throw new Error('root rollback failed');
          }
        }
        baseKv.set(key, value);
      },
      remove: (key) => baseKv.remove(key),
      listKeys: (prefix) => baseKv.listKeys(prefix),
      totalBytes: () => baseKv.totalBytes!(),
    };
    const manager = createManager({ ...t.host, kv }, { permissions: { overwrite: true } });
    const owner = manager.beginBuild({ id: 'tx-a', plan, origin });
    owner.recordBatch({ index: 0, writes: planWrites(plan, origin) });
    owner.complete();
    for (let x = 0; x < 3; x++) t.world.set(x, 0, 0, block('stone'));
    const dirt = planFromWorld({ min: [1, 0, 0], max: [2, 1, 1] }, (world) =>
      world.fill({ min: [1, 0, 0], max: [2, 1, 1] }, block('dirt')),
    );
    const target = manager.beginBuild({
      id: 'tx-z',
      ...dirt,
      overwrite: { confirmed: true },
    });
    fail = true;
    assert.throws(
      () =>
        target.recordBatch({
          index: 0,
          writes: planWrites(dirt.plan, dirt.origin),
        }),
      (error: unknown) => error instanceof InstanceError && error.code === 'WRITE_FAILED',
    );
    fail = false;
    assert.equal(manager.getInstance('tx-z')?.recorded.cells, 0);
    assert.equal(manager.getInstance('tx-a')?.recorded.cells, 3);
    if (mode === 'once') {
      assert.equal(t.kv.map.has('bewright.inst.v1.!txn'), false);
      const reloaded = createManager(t.host, { permissions: { overwrite: true } });
      assert.equal(reloaded.getInstance('tx-z')?.recorded.cells, 0);
      assert.equal(reloaded.getInstance('tx-a')?.recorded.cells, 3);
      assert.equal(reloaded.loadDiagnostics().length, 0);
      // Retry on the still-active session succeeds after the transient failure.
      target.recordBatch({ index: 0, writes: planWrites(dirt.plan, dirt.origin) });
      assert.equal(manager.getInstance('tx-a')?.recorded.cells, 2);
      assert.equal(manager.getInstance('tx-z')?.recorded.cells, 1);
    } else {
      // A root rollback failure leaves the journal; reload restores both old
      // roots and prunes the uncommitted delta/orphan shards.
      assert.equal(t.kv.map.has('bewright.inst.v1.!txn'), true);
      const recovered = createManager(t.host, { permissions: { overwrite: true } });
      assert.equal(recovered.loadDiagnostics().length, 0);
      assert.equal(recovered.getInstance('tx-z')?.recorded.cells, 0);
      assert.equal(recovered.getInstance('tx-z')?.status, 'partial');
      assert.equal(recovered.getInstance('tx-a')?.recorded.cells, 3);
      assert.equal(t.kv.map.has('bewright.inst.v1.!txn'), false);
      assert.equal(
        [...t.kv.map.keys()].filter((key) => key.includes('tx-z.d.')).length,
        0,
      );
    }
  }
  runFailure('once');
  runFailure('persistent-rollback');
});

test('long active builds bound delta history by periodically compacting and preserve reload ownership', () => {
  const t = createFakeHost();
  const region: Box = { min: [0, 0, 0], max: [20, 1, 1] };
  const { plan, origin } = planFromWorld(region, (world) => world.fill(region, block('stone')));
  const manager = createManager(t.host, { store: { maxShardsPerInstance: 8 } });
  const session = manager.beginBuild({
    id: 'long-active',
    plan,
    origin,
    plannedBatches: Array.from({ length: 20 }, (_, index) => ({ index })),
  });
  const initialGeneration = (
    JSON.parse(t.kv.map.get('bewright.inst.v1.long-active.r')!) as { g: number }
  ).g;
  let maxDeltas = 0;
  for (let index = 0; index < 20; index++) {
    session.recordBatch({
      index,
      writes: [
        {
          box: { min: [index, 0, 0], max: [index + 1, 1, 1] },
          state: block('stone'),
          outcome: 'confirmed',
        },
      ],
    });
    const info = manager.store.rootInfo('long-active');
    assert.ok(info);
    assert.ok(info.deltas < 8, `delta history stays bounded (got ${info.deltas})`);
    assert.ok(info.shards + info.deltas <= 8);
    maxDeltas = Math.max(maxDeltas, info.deltas);
  }
  assert.ok(maxDeltas < 8);
  const finalGeneration = (
    JSON.parse(t.kv.map.get('bewright.inst.v1.long-active.r')!) as { g: number }
  ).g;
  assert.ok(finalGeneration > initialGeneration, 'active compaction rewrote a bounded base generation');
  assert.equal(session.summary.recorded.cells, 20);
  assert.equal(session.summary.batches.length, 20);
  const reloaded = createManager(t.host, { store: { maxShardsPerInstance: 8 } });
  const recovered = reloaded.getInstance('long-active');
  assert.equal(recovered?.status, 'partial');
  assert.equal(recovered?.recorded.cells, 20);
  assert.equal(recovered?.batches.length, 0);
  assert.equal(reloaded.loadDiagnostics().length, 0);
  for (let x = 0; x < 20; x++) t.world.set(x, 0, 0, block('stone'));
  const op = reloaded.demolish('long-active');
  t.drain();
  return op.done.then((result) => {
    assert.equal(result.writtenCells, 20);
    assert.equal(reloaded.getInstance('long-active')?.status, 'demolished');
  });
});

test('terminal summaries are bounded by count and age while protecting active, complete and partial ownership', async () => {
  async function buildAndDemolish(
    manager: InstanceManager,
    host: ReturnType<typeof createFakeHost>,
    id: string,
    region: Box = { min: [0, 0, 0], max: [2, 1, 2] },
  ): Promise<void> {
    const compiled = planFromWorld(region, (world) => world.fill(region, block('stone')));
    const session = manager.beginBuild({ id, ...compiled });
    session.recordBatch({ index: 0, writes: planWrites(compiled.plan, compiled.origin) });
    const completed = session.complete();
    assert.equal(completed.batches.length, 0);
    for (let x = region.min[0]; x < region.max[0]; x++)
      for (let y = region.min[1]; y < region.max[1]; y++)
        for (let z = region.min[2]; z < region.max[2]; z++)
          host.world.set(x, y, z, block('stone'));
    const op = manager.demolish(id);
    host.drain();
    await op.done;
  }

  // Count bound: oldest zero-cell terminal summaries are evicted, including
  // their roots/base/delta keys, while the newest maxTerminalRecords stay.
  const countHost = createFakeHost();
  const countManager = createManager(countHost.host, {
    maxTerminalRecords: 2,
    terminalRetentionTicks: 0,
  });
  for (let cycle = 0; cycle < 5; cycle++) await buildAndDemolish(countManager, countHost, `ret-${cycle}`);
  const countList = countManager.listInstances();
  assert.deepEqual(
    countList.map((entry) => entry.id),
    ['ret-3', 'ret-4'],
  );
  assert.equal(countManager.getInstance('ret-0'), undefined);
  assert.equal(countManager.getInstance('ret-1'), undefined);
  for (const evicted of ['ret-0', 'ret-1']) {
    assert.equal(
      [...countHost.kv.map.keys()].some((key) => key.includes(`.${evicted}.`)),
      false,
      `evicted terminal ${evicted} must not leave root/base/delta/orphan keys`,
    );
  }
  for (const kept of ['ret-3', 'ret-4']) {
    assert.equal(countManager.getInstance(kept)?.status, 'demolished');
    assert.equal(countManager.getInstance(kept)?.batches.length, 0);
  }
  const boundedBytes = countHost.kv.totalBytes();
  assert.ok(boundedBytes < 2000, `bounded terminal storage stayed small (${boundedBytes})`);

  // Reload applies the same count bound and keeps the newest terminal records.
  const reloadedCount = createManager(countHost.host, {
    maxTerminalRecords: 1,
    terminalRetentionTicks: 0,
  });
  assert.deepEqual(reloadedCount.listInstances().map((entry) => entry.id), ['ret-4']);
  assert.equal(reloadedCount.loadDiagnostics().length, 0);
  assert.equal(
    [...countHost.kv.map.keys()].some((key) => key.includes('.ret-3.')),
    false,
  );

  // Age bound: terminal summaries expire after terminalRetentionTicks even
  // below the count cap; an unfinished build is never treated as terminal.
  const ageHost = createFakeHost();
  const ageManager = createManager(ageHost.host, {
    maxTerminalRecords: 8,
    terminalRetentionTicks: 5,
  });
  await buildAndDemolish(ageManager, ageHost, 'age-old');
  assert.equal(ageManager.getInstance('age-old')?.status, 'demolished');
  for (let step = 0; step < 5; step++) ageHost.step();
  assert.equal(ageManager.getInstance('age-old'), undefined);
  assert.equal(
    [...ageHost.kv.map.keys()].some((key) => key.includes('.age-old.')),
    false,
  );

  // Active sessions, complete ownership and partial ownership are excluded
  // from terminal eviction even when the terminal cap is already exceeded.
  const protectHost = createFakeHost();
  const protectManager = createManager(protectHost.host, {
    maxTerminalRecords: 1,
    terminalRetentionTicks: 1,
  });
  const activeRegion: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const completeRegion: Box = { min: [4, 0, 0], max: [6, 1, 1] };
  const partialRegion: Box = { min: [8, 0, 0], max: [10, 1, 1] };
  const activeCompiled = planFromWorld(activeRegion, (world) =>
    world.fill(activeRegion, block('stone')),
  );
  const completeCompiled = planFromWorld(completeRegion, (world) =>
    world.fill(completeRegion, block('stone')),
  );
  const partialCompiled = planFromWorld(partialRegion, (world) =>
    world.fill(partialRegion, block('stone')),
  );
  const active = protectManager.beginBuild({ id: 'active-empty', ...activeCompiled });
  const completed = protectManager.beginBuild({ id: 'complete-owned', ...completeCompiled });
  completed.recordBatch({ index: 0, writes: planWrites(completeCompiled.plan, completeCompiled.origin) });
  completed.complete();
  const partial = protectManager.beginBuild({ id: 'partial-owned', ...partialCompiled });
  partial.recordBatch({
    index: 0,
    writes: [
      { box: { min: [8, 0, 0], max: [9, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
    ],
  });
  partial.fail({ code: 'UNLOADED', reason: 'chunk unloaded' });
  for (let step = 0; step < 10; step++) protectHost.step();
  protectManager.listInstances();
  assert.equal(protectManager.getInstance('active-empty')?.status, 'building');
  assert.equal(protectManager.getInstance('complete-owned')?.status, 'complete');
  assert.equal(protectManager.getInstance('partial-owned')?.status, 'partial');
  assert.equal(protectManager.getInstance('complete-owned')?.recorded.cells, 2);
  assert.equal(protectManager.getInstance('partial-owned')?.recorded.cells, 1);
  await buildAndDemolish(protectManager, protectHost, 'terminal-a', {
    min: [12, 0, 0],
    max: [14, 1, 1],
  });
  await buildAndDemolish(protectManager, protectHost, 'terminal-b', {
    min: [16, 0, 0],
    max: [18, 1, 1],
  });
  // Only one zero-cell terminal summary survives the count bound.
  const terminalIds = protectManager
    .listInstances()
    .filter((entry) => entry.id.startsWith('terminal-'))
    .map((entry) => entry.id);
  assert.deepEqual(terminalIds, ['terminal-b']);
  // The active session remains usable/completable after unrelated pruning
  // and becomes ownership-bearing, which is never evicted as a terminal summary.
  active.recordBatch({
    index: 0,
    writes: [
      { box: { min: [0, 0, 0], max: [1, 1, 1] }, state: block('stone'), outcome: 'confirmed' },
    ],
  });
  active.complete();
  assert.equal(protectManager.getInstance('active-empty')?.status, 'complete');
  assert.equal(protectManager.getInstance('active-empty')?.recorded.cells, 1);
});
