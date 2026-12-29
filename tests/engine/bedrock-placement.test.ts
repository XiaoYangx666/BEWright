import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import { AIR, Structure, block, compilePlacementPlan, type PlacementPlan, type State } from '@bewright/core';
import {
  BuildError,
  createPlacementBuild,
  type BuildHost,
  type BuildJob,
  type BuildWriteRecord,
  type FillVerificationResult,
  type PlacementOptions,
} from '../../packages/bedrock/src/engine.js';

type FillCall = {
  kind: 'box' | 'list';
  min: [number, number, number];
  maxInclusive: [number, number, number];
  /** Exact world locations for a sparse list fill; absent for box fills. */
  locations?: Array<[number, number, number]>;
  stateName: string;
  tick: number;
  blocks: number;
  verification: string;
  ok: boolean;
};

function createFakeHost(
  heightRange = { min: -64, max: 320 },
  options: { fillList?: boolean } = {},
) {
  const dimension = { heightRange: { ...heightRange } } as unknown as Dimension;
  const queue: Array<() => void> = [];
  const calls: FillCall[] = [];
  const written = new Map<string, string>();
  const writtenCounts = new Map<string, number>();
  const resolved: string[] = [];
  let tick = 0;
  let failure:
    | ((callIndex: number, tick: number, min: Vector3, maxInclusive: Vector3) => unknown)
    | undefined;
  let resolveFailure: ((state: State) => unknown) | undefined;
  let verificationResult:
    | ((callIndex: number, blocks: number, mode: string) => FillVerificationResult | void)
    | undefined;

  function writeCell(key: string, stateName: string): void {
    written.set(key, stateName);
    writtenCounts.set(key, (writtenCounts.get(key) ?? 0) + 1);
  }

  function finishCall(
    call: FillCall,
    stateName: string,
    min: Vector3,
    maxInclusive: Vector3,
    verification: string,
  ): FillVerificationResult | void {
    const callIndex = calls.length - 1;
    if (failure) {
      const error = failure(callIndex, tick, min, maxInclusive);
      if (error !== undefined) throw error;
    }
    call.ok = true;
    if (call.kind === 'box') {
      for (let x = call.min[0]; x <= call.maxInclusive[0]; x++)
        for (let y = call.min[1]; y <= call.maxInclusive[1]; y++)
          for (let z = call.min[2]; z <= call.maxInclusive[2]; z++)
            writeCell(`${x},${y},${z}`, stateName);
    } else {
      for (const [x, y, z] of call.locations ?? []) writeCell(`${x},${y},${z}`, stateName);
    }
    if (verificationResult) {
      const result = verificationResult(callIndex, call.blocks, verification);
      if (result) return result;
    }
    if (verification === 'none') return { checkedCells: 0, failedCells: 0 };
    return {
      checkedCells: verification === 'sample' ? Math.min(32, call.blocks) : call.blocks,
      failedCells: 0,
    };
  }

  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve(state: State) {
      if (resolveFailure) {
        const error = resolveFailure(state);
        if (error !== undefined) throw error;
      }
      resolved.push(state.name);
      return { stateName: state.name, states: state.states } as unknown as BlockPermutation;
    },
    fill(_dimension, min, maxInclusive, permutation, verification = 'full') {
      const stateName = (permutation as unknown as { stateName: string }).stateName;
      const blocks =
        (maxInclusive.x - min.x + 1) * (maxInclusive.y - min.y + 1) * (maxInclusive.z - min.z + 1);
      const call: FillCall = {
        kind: 'box',
        min: [min.x, min.y, min.z],
        maxInclusive: [maxInclusive.x, maxInclusive.y, maxInclusive.z],
        stateName,
        tick,
        blocks,
        verification,
        ok: false,
      };
      calls.push(call);
      return finishCall(call, stateName, min, maxInclusive, verification);
    },
    ...(options.fillList === false
      ? {}
      : {
          fillList(_dimension, locations, permutation, verification = 'full') {
            const stateName = (permutation as unknown as { stateName: string }).stateName;
            const tuples: Array<[number, number, number]> = locations.map((location) => [
              location.x,
              location.y,
              location.z,
            ]);
            let minX = Infinity;
            let minY = Infinity;
            let minZ = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            let maxZ = -Infinity;
            for (const [x, y, z] of tuples) {
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (z < minZ) minZ = z;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
              if (z > maxZ) maxZ = z;
            }
            const call: FillCall = {
              kind: 'list',
              min: [minX, minY, minZ],
              maxInclusive: [maxX, maxY, maxZ],
              locations: tuples,
              stateName,
              tick,
              blocks: tuples.length,
              verification,
              ok: false,
            };
            calls.push(call);
            return finishCall(
              call,
              stateName,
              { x: minX, y: minY, z: minZ },
              { x: maxX, y: maxY, z: maxZ },
              verification,
            );
          },
        }),
    isUnloaded(error) {
      return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'UNLOADED_CHUNK';
    },
  };

  return {
    dimension,
    host,
    calls,
    written,
    writtenCounts,
    resolved,
    get tick() {
      return tick;
    },
    pendingTicks() {
      return queue.length;
    },
    runTick() {
      const fn = queue.shift();
      if (!fn) throw new Error('No scheduled tick');
      tick++;
      fn();
    },
    setFailure(fn: typeof failure) {
      failure = fn;
    },
    setResolveFailure(fn: typeof resolveFailure) {
      resolveFailure = fn;
    },
    setVerificationResult(fn: typeof verificationResult) {
      verificationResult = fn;
    },
  };
}

type FakeHost = ReturnType<typeof createFakeHost>;

function drain(host: FakeHost, maxTicks = 1000): number {
  let ticks = 0;
  while (host.pendingTicks() > 0) {
    if (ticks++ >= maxTicks) throw new Error(`Too many ticks (${maxTicks})`);
    host.runTick();
  }
  return ticks;
}

async function settle(
  host: FakeHost,
  job: BuildJob,
  maxTicks = 1000,
): Promise<{ ok: true; value: Awaited<BuildJob['done']> } | { ok: false; error: BuildError }> {
  const outcome = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => {
      assert.ok(error instanceof BuildError);
      return { ok: false as const, error };
    },
  );
  drain(host, maxTicks);
  return outcome;
}

function start(
  host: FakeHost,
  plan: unknown,
  options: Partial<PlacementOptions> = {},
): BuildJob {
  return createPlacementBuild(
    plan,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [-100, -64, -100], max: [100, 320, 100] },
      ...options,
    },
    host.host,
  );
}

function planWorld() {
  const size: [number, number, number] = [37, 2, 5];
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: size }, block('stone'));
  world.set(0, 0, 0, AIR);
  world.set(1, 1, 1, AIR);
  world.set(2, 0, 1, null);
  world.set(20, 1, 3, block('dirt'));
  const plan = compilePlacementPlan(world, { min: [0, 0, 0], max: size });
  return { plan, world };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function expectCoversCellsOnce(calls: FillCall[], expected: Map<string, string>) {
  const seen = new Map<string, number>();
  const add = (key: string) => seen.set(key, (seen.get(key) ?? 0) + 1);
  for (const call of calls) {
    if (!call.ok) continue;
    if (call.kind === 'list') {
      for (const [x, y, z] of call.locations ?? []) add(`${x},${y},${z}`);
      continue;
    }
    for (let x = call.min[0]; x <= call.maxInclusive[0]; x++)
      for (let y = call.min[1]; y <= call.maxInclusive[1]; y++)
        for (let z = call.min[2]; z <= call.maxInclusive[2]; z++) add(`${x},${y},${z}`);
  }
  assert.equal(seen.size, expected.size);
  for (const key of expected.keys()) {
    assert.equal(seen.get(key), 1, `cell ${key} should be written once`);
  }
}

test('startPlacement writes a PlacementPlan directly with VOID, explicit air, negative coords and chunk clipping', async () => {
  const { plan, world } = planWorld();
  const host = createFakeHost();
  const origin = { x: -18, y: 10, z: -2 };
  const allowedBounds = { min: [-18, 0, -2] as [number, number, number], max: [19, 320, 3] as [number, number, number] };
  const frozen = deepFreeze(plan);
  const before = JSON.stringify(frozen);
  const job = start(host, frozen, { origin, allowedBounds, limits: { blocksPerTick: 1000, callsPerTick: 1000 } });
  assert.equal(job.progress.phase, 'validating');
  const result = await settle(host, job);
  assert.ok(result.ok);
  assert.equal(JSON.stringify(plan), before);
  assert.deepEqual(result.value.anchors, {});
  assert.deepEqual(result.value.bounds, { min: [-18, 10, -2], max: [19, 12, 3] });

  const expected = new Map<string, string>();
  world.forEach((x, y, z, id) => {
    const state = world.palette[id]!;
    expected.set(`${origin.x + x},${origin.y + y},${origin.z + z}`, state.name);
  });
  assert.equal(result.value.stats.blocksWritten, expected.size);
  assert.equal(host.written.size, expected.size);
  for (const [key, name] of expected) assert.equal(host.written.get(key), name, key);
  assert.equal(host.written.get('-18,10,-2'), 'minecraft:air');
  assert.equal(host.written.has('-16,10,-1'), false, 'VOID cells must not be written');
  assert.equal(host.written.get('2,11,1'), 'minecraft:dirt');
  expectCoversCellsOnce(host.calls, expected);

  for (const call of host.calls) {
    for (const axis of [0, 2] as const) {
      assert.equal(
        Math.floor(call.min[axis] / 16),
        Math.floor(call.maxInclusive[axis] / 16),
        `fill crosses chunk boundary: ${JSON.stringify(call)}`,
      );
    }
  }
  assert.ok(host.calls.length > 1);
  assert.equal(result.value.stats.mergedBoxes, host.calls.length);
  assert.equal(result.value.stats.fillCalls, host.calls.length);
  assert.deepEqual(result.value.stats.verification, {
    requested: 'full',
    applied: 'full',
    checkedCells: expected.size,
    failedCells: 0,
  });
  assert.deepEqual(job.progress, {
    phase: 'done',
    blocksWritten: expected.size,
    totalBlocks: expected.size,
    generationSteps: 0,
  });
});

test('reusing a plan is lossless and snapshots input before the first tick', async () => {
  const { plan, world } = planWorld();
  const allowedBounds = { min: [-100, -64, -100] as [number, number, number], max: [100, 320, 100] as [number, number, number] };
  const firstHost = createFakeHost();
  const secondHost = createFakeHost();
  const first = await settle(
    firstHost,
    start(firstHost, plan, { origin: { x: -18, y: 10, z: -2 }, allowedBounds }),
  );
  const second = await settle(
    secondHost,
    start(secondHost, plan, { origin: { x: 42, y: -5, z: 30 }, allowedBounds }),
  );
  assert.ok(first.ok && second.ok);
  assert.equal(firstHost.written.size, secondHost.written.size);
  assert.equal(firstHost.written.get('-18,10,-2'), 'minecraft:air');
  assert.equal(secondHost.written.get('42,-5,30'), 'minecraft:air');

  const thirdHost = createFakeHost();
  const job = start(thirdHost, plan, { origin: { x: 0, y: 0, z: 0 }, allowedBounds });
  // Mutate the original plan after start; the job must already hold its snapshot.
  (plan.fills[0] as number[])[3] = 0;
  (plan.palette[0] as { name: string }).name = 'mutated:block';
  plan.fills.push([0, 0, 0, 1, 1, 1, 0]);
  const third = await settle(thirdHost, job);
  assert.ok(third.ok);
  const expected = new Map<string, string>();
  world.forEach((x, y, z, id) => expected.set(`${x},${y},${z}`, world.palette[id]!.name));
  assert.equal(thirdHost.calls.every((call) => !call.stateName.startsWith('mutated:')), true);
  expectCoversCellsOnce(thirdHost.calls, expected);
});

test('combined placement bounding boxes up to 4,000,000 cells are accepted without per-cell expansion', async () => {
  const combined: PlacementPlan = {
    version: 1,
    size: [126, 126, 126], // 2,000,376 cells: above one compile tile, within BuildPlan 4m
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:air', states: {} },
    ],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [125, 125, 125, 126, 126, 126, 1],
    ],
  };
  const host = createFakeHost();
  const result = await settle(
    host,
    start(host, deepFreeze(combined), {
      origin: { x: -4, y: 0, z: -4 },
      allowedBounds: { min: [-64, -64, -64], max: [256, 256, 256] },
    }),
  );
  assert.ok(result.ok);
  assert.equal(result.value.stats.blocksWritten, 2);
  assert.equal(host.calls.length, 2);
  assert.equal(host.written.get('-4,0,-4'), 'minecraft:stone');
  assert.equal(host.written.get('121,125,121'), 'minecraft:air');

  const exact: PlacementPlan = {
    version: 1,
    size: [200, 200, 100], // exactly 4,000,000
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [[0, 0, 0, 1, 1, 1, 0]],
  };
  const exactHost = createFakeHost();
  const exactResult = await settle(exactHost, start(exactHost, exact, { allowedBounds: { min: [0, 0, 0], max: [256, 256, 256] } }));
  assert.ok(exactResult.ok);
  assert.equal(exactResult.value.stats.blocksWritten, 1);
});

test('order defaults to legacy layer, while chunk groups chunk columns bottom-up with identical semantic stats', async () => {
  const plan: PlacementPlan = {
    version: 1,
    size: [32, 3, 2],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:dirt', states: {} },
    ],
    fills: [
      [0, 2, 0, 1, 3, 1, 0],
      [2, 0, 1, 3, 1, 2, 1],
      [16, 2, 0, 17, 3, 1, 0],
      [18, 0, 1, 19, 1, 2, 1],
    ],
  };
  const runOrder = async (order?: 'layer' | 'chunk') => {
    const host = createFakeHost();
    const hooks: BuildWriteRecord[] = [];
    const result = await settle(
      host,
      start(host, deepFreeze(plan), {
        origin: { x: 0, y: 4, z: 0 },
        allowedBounds: { min: [-16, 0, -16], max: [64, 16, 16] },
        limits: { blocksPerTick: 100, callsPerTick: 10 },
        ...(order === undefined ? {} : { order }),
        hooks: { onBoxWritten: (record) => hooks.push(record) },
      }),
    );
    assert.ok(result.ok);
    return {
      calls: host.calls.map((call) => ({ min: call.min, state: call.stateName })),
      hooks: hooks.map((record) => ({ min: record.bounds.min, blocks: record.blocks, blocksWritten: record.blocksWritten })),
      stats: result.value.stats,
      bounds: result.value.bounds,
    };
  };
  const defaultRun = await runOrder();
  const layerRun = await runOrder('layer');
  const chunkRun = await runOrder('chunk');
  assert.deepEqual(defaultRun.calls, layerRun.calls);
  assert.deepEqual(defaultRun.hooks, layerRun.hooks);
  assert.deepEqual(defaultRun.stats, layerRun.stats);
  assert.deepEqual(defaultRun.calls, [
    { min: [2, 4, 1], state: 'minecraft:dirt' },
    { min: [18, 4, 1], state: 'minecraft:dirt' },
    { min: [0, 6, 0], state: 'minecraft:stone' },
    { min: [16, 6, 0], state: 'minecraft:stone' },
  ]);
  assert.deepEqual(chunkRun.calls, [
    { min: [2, 4, 1], state: 'minecraft:dirt' },
    { min: [0, 6, 0], state: 'minecraft:stone' },
    { min: [18, 4, 1], state: 'minecraft:dirt' },
    { min: [16, 6, 0], state: 'minecraft:stone' },
  ]);
  assert.equal(chunkRun.stats.blocksWritten, layerRun.stats.blocksWritten);
  assert.equal(chunkRun.stats.mergedBoxes, layerRun.stats.mergedBoxes);
  assert.deepEqual(chunkRun.stats.verification, layerRun.stats.verification);
  assert.deepEqual(chunkRun.bounds, layerRun.bounds);
  assert.deepEqual(chunkRun.stats, layerRun.stats);
});

test('sparse plan precheck uses geometric overlap detection without false positives or writes on error', async () => {
  const buildFills = (count: number, overlapping: boolean): number[][] => {
    const fills: number[][] = [];
    for (let index = 0; index < count; index++) {
      const y = Math.floor(index / 100) % 200;
      const z = index % 100;
      fills.push([0, y, z, 1, y + 1, z + 1, 0]);
    }
    if (overlapping) fills[fills.length - 1] = [0, 0, 0, 1, 1, 1, 0];
    return fills;
  };
  const sparsePlan = (fills: number[][]): PlacementPlan => ({
    version: 1,
    size: [200, 200, 100],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: fills as PlacementPlan['fills'],
  });

  const overlapHost = createFakeHost();
  const overlap = await settle(
    overlapHost,
    start(overlapHost, sparsePlan(buildFills(12000, true))),
  );
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error.code, 'INVALID');
  assert.match(overlap.error.reason, /overlap/);
  assert.equal(overlapHost.calls.length, 0);
  assert.deepEqual(overlapHost.resolved, []);

  const budgetHost = createFakeHost();
  const budget = await settle(
    budgetHost,
    start(budgetHost, sparsePlan(buildFills(12000, false)), {
      allowedBounds: { min: [0, 0, 0], max: [200, 200, 100] },
      limits: { maxBlocks: 11999 },
    }),
  );
  assert.equal(budget.ok, false);
  assert.equal(budget.error.code, 'INVALID');
  assert.match(budget.error.reason, /maxBlocks \(11999\)/);
  assert.equal(budgetHost.calls.length, 0);
  assert.deepEqual(budgetHost.resolved, []);
});

test('empty plans succeed with null bounds and no resolution or fill calls', async () => {
  const host = createFakeHost();
  const emptyPlan: PlacementPlan = { version: 1, size: [4, 3, 2], palette: [], fills: [] };
  const result = await settle(host, start(host, deepFreeze(emptyPlan), { origin: { x: 5, y: 6, z: 7 } }));
  assert.ok(result.ok);
  assert.deepEqual(result.value, {
    bounds: null,
    anchors: {},
    stats: {
      blocksWritten: 0,
      fillCalls: 0,
      retries: 0,
      ticks: 1,
      mergedBoxes: 0,
      verification: { requested: 'full', applied: 'full', checkedCells: 0, failedCells: 0 },
    },
  });
  assert.deepEqual(host.resolved, []);
  assert.equal(host.calls.length, 0);
  assert.deepEqual(host.calls, []);

  const airWorld = new Structure();
  airWorld.set(2, 3, 4, AIR);
  const airPlan = compilePlacementPlan(airWorld, { min: [0, 0, 0], max: [5, 5, 6] });
  const airHost = createFakeHost();
  const air = await settle(airHost, start(airHost, airPlan, { origin: { x: 10, y: -2, z: 4 } }));
  assert.ok(air.ok);
  assert.deepEqual(air.value.bounds, { min: [12, 1, 8], max: [13, 2, 9] });
  assert.equal(airHost.calls.length, 1);
  assert.equal(airHost.calls[0]!.stateName, 'minecraft:air');
  assert.equal(airHost.written.get('12,1,8'), 'minecraft:air');
});

test('placement jobs share tick budgets, 3D slicing, hooks and verification policies', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [20, 3, 20] }, block('stone'));
  const plan = deepFreeze(compilePlacementPlan(world, { min: [0, 0, 0], max: [20, 3, 20] }));
  const host = createFakeHost();
  const records: BuildWriteRecord[] = [];
  const options: Partial<PlacementOptions> = {
    origin: { x: -1, y: 0, z: -1 },
    allowedBounds: { min: [-16, 0, -16], max: [32, 8, 32] },
    limits: { blocksPerTick: 70, callsPerTick: 2 },
    hooks: {
      onBoxWritten(record) {
        records.push(record);
      },
    },
  };
  const job = start(host, plan, options);
  const result = await settle(host, job, 5000);
  assert.ok(result.ok);
  assert.equal(result.value.stats.blocksWritten, 20 * 3 * 20);
  assert.equal(result.value.stats.fillCalls, host.calls.length);
  assert.equal(result.value.stats.mergedBoxes, 9);
  assert.equal(records.length, host.calls.length);
  assert.equal(records.reduce((sum, record) => sum + record.blocks, 0), 1200);
  assert.equal(records.at(-1)!.blocksWritten, 1200);
  assert.equal(records.every((record) => record.state.name === 'minecraft:stone'), true);
  for (const record of records) {
    assert.equal(record.blocks, (record.bounds.max[0] - record.bounds.min[0]) * (record.bounds.max[1] - record.bounds.min[1]) * (record.bounds.max[2] - record.bounds.min[2]));
  }
  const byTick = new Map<number, FillCall[]>();
  for (const call of host.calls) {
    const list = byTick.get(call.tick) ?? [];
    list.push(call);
    byTick.set(call.tick, list);
  }
  for (const [tick, tickCalls] of byTick) {
    assert.ok(tickCalls.length <= 2, `tick ${tick} exceeded callsPerTick`);
    assert.ok(tickCalls.reduce((sum, call) => sum + call.blocks, 0) <= 70, `tick ${tick} exceeded blocksPerTick`);
  }
  const expected = new Map<string, string>();
  for (let x = -1; x < 19; x++)
    for (let y = 0; y < 3; y++)
      for (let z = -1; z < 19; z++) expected.set(`${x},${y},${z}`, 'minecraft:stone');
  expectCoversCellsOnce(host.calls, expected);

  const verify = async (mode: 'full' | 'sample' | 'auto' | 'none', size: [number, number, number]) => {
    const w = new Structure();
    w.fill({ min: [0, 0, 0], max: size }, block('stone'));
    const p = compilePlacementPlan(w, { min: [0, 0, 0], max: size });
    const h = createFakeHost();
    const outcome = await settle(
      h,
      start(h, p, {
        allowedBounds: { min: [0, 0, 0], max: [size[0], size[1], size[2]] },
        verification: mode,
      }),
    );
    assert.ok(outcome.ok);
    return { outcome: outcome.value, host: h };
  };
  const full = await verify('full', [4, 2, 4]);
  assert.deepEqual(full.outcome.stats.verification, {
    requested: 'full',
    applied: 'full',
    checkedCells: 32,
    failedCells: 0,
  });
  const sample = await verify('sample', [4, 2, 4]);
  assert.deepEqual(sample.outcome.stats.verification, {
    requested: 'sample',
    applied: 'sample',
    checkedCells: 32,
    failedCells: 0,
  });
  const none = await verify('none', [4, 2, 4]);
  assert.deepEqual(none.outcome.stats.verification, {
    requested: 'none',
    applied: 'none',
    checkedCells: 0,
    failedCells: 0,
  });
  const autoSmall = await verify('auto', [4, 2, 4]);
  assert.equal(autoSmall.outcome.stats.verification?.applied, 'full');
  const autoLarge = await verify('auto', [17, 16, 16]);
  assert.equal(autoLarge.outcome.stats.blocksWritten, 4352);
  assert.equal(autoLarge.outcome.stats.verification?.applied, 'sample');
  assert.ok((autoLarge.outcome.stats.verification?.checkedCells ?? 0) < 4352);
});

test('placement retries, cancellation, verification failures and hook failures preserve statistics', async () => {
  const plan: PlacementPlan = {
    version: 1,
    size: [2, 1, 1],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:dirt', states: {} },
    ],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [1, 0, 0, 2, 1, 1, 1],
    ],
  };

  const retryHost = createFakeHost();
  retryHost.setFailure((callIndex) =>
    callIndex === 0 ? Object.assign(new Error('chunk unloaded'), { code: 'UNLOADED_CHUNK' }) : undefined,
  );
  const retried = await settle(retryHost, start(retryHost, plan, { limits: { maxChunkRetries: 2 } }));
  assert.ok(retried.ok);
  assert.equal(retried.value.stats.retries, 1);
  assert.equal(retried.value.stats.blocksWritten, 2);
  assert.equal(retryHost.written.size, 2);
  assert.deepEqual(retryHost.calls[0]!.min, retryHost.calls[1]!.min);

  const exhaustedHost = createFakeHost();
  exhaustedHost.setFailure(() => Object.assign(new Error('still unloaded'), { code: 'UNLOADED_CHUNK' }));
  const exhausted = await settle(exhaustedHost, start(exhaustedHost, plan, { limits: { maxChunkRetries: 1 } }));
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.error.code, 'UNLOADED');
  assert.equal(exhausted.error.stats.blocksWritten, 0);
  assert.equal(exhausted.error.stats.retries, 1);
  assert.equal(exhausted.error.stats.fillCalls, 2);
  assert.equal(exhaustedHost.written.size, 0);

  const cancelHost = createFakeHost();
  const cancelJob = start(cancelHost, plan, { limits: { blocksPerTick: 1, callsPerTick: 1 } });
  cancelHost.runTick();
  assert.equal(cancelHost.calls.length, 1);
  assert.equal(cancelHost.written.size, 1);
  const cancelled = cancelJob.done.then(
    () => null,
    (error: unknown) => error,
  );
  cancelJob.cancel();
  const cancelError = await cancelled;
  assert.ok(cancelError instanceof BuildError);
  assert.equal(cancelError.code, 'CANCELLED');
  assert.equal(cancelError.stats.blocksWritten, 1);
  assert.equal(cancelError.stats.fillCalls, 1);
  assert.equal(cancelJob.progress.phase, 'cancelled');
  drain(cancelHost);
  assert.equal(cancelHost.calls.length, 1);

  const beforeHost = createFakeHost();
  const beforeJob = start(beforeHost, plan);
  const beforeSettled = beforeJob.done.then(
    () => null,
    (error: unknown) => error,
  );
  beforeJob.cancel();
  const beforeError = await beforeSettled;
  assert.ok(beforeError instanceof BuildError);
  assert.equal(beforeError.code, 'CANCELLED');
  assert.equal(beforeError.stats.ticks, 0);
  assert.equal(beforeHost.calls.length, 0);
  drain(beforeHost);

  const mismatchHost = createFakeHost();
  mismatchHost.setVerificationResult((callIndex) =>
    callIndex === 1
      ? { checkedCells: 2, failedCells: 1, failure: 'synthetic placement verification mismatch' }
      : undefined,
  );
  const mismatch = await settle(mismatchHost, start(mismatchHost, plan));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'WRITE_FAILED');
  assert.match(mismatch.error.reason, /synthetic placement verification mismatch/);
  assert.equal(mismatch.error.stats.blocksWritten, 1);
  assert.equal(mismatch.error.stats.fillCalls, 2);
  assert.equal(mismatch.error.stats.verification?.checkedCells, 3);
  assert.equal(mismatch.error.stats.verification?.failedCells, 1);
  assert.deepEqual(mismatch.error.location, { x: 1, y: 0, z: 0 });

  const hookHost = createFakeHost();
  const hookFail = await settle(
    hookHost,
    start(hookHost, plan, {
      hooks: {
        onBoxWritten() {
          throw new Error('record store full');
        },
      },
    }),
  );
  assert.equal(hookFail.ok, false);
  assert.equal(hookFail.error.code, 'WRITE_FAILED');
  assert.match(hookFail.error.reason, /Write record hook failed.*record store full/);
  assert.equal(hookFail.error.stats.blocksWritten, 1);
  assert.equal(hookFail.error.stats.fillCalls, 1);
});

test('placement state resolution and invalid plans reject through done with zero writes', async () => {
  const host = createFakeHost();
  host.setResolveFailure((state) => (state.name === 'minecraft:dirt' ? new Error('bad state') : undefined));
  const plan: PlacementPlan = {
    version: 1,
    size: [2, 1, 1],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:dirt', states: {} },
    ],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [1, 0, 0, 2, 1, 1, 1],
    ],
  };
  const result = await settle(host, start(host, plan));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID');
  assert.match(result.error.reason, /Failed to resolve block state minecraft:dirt: bad state/);
  assert.deepEqual(result.error.location, { x: 1, y: 0, z: 0 });
  assert.deepEqual(host.resolved, ['minecraft:stone']);
  assert.equal(host.calls.length, 0);
  assert.equal(host.written.size, 0);

  const invalidCases: Array<{ label: string; plan: unknown; options?: Partial<PlacementOptions>; pattern: RegExp }> = [
    { label: 'null', plan: null, pattern: /must be an object/ },
    { label: 'array', plan: [], pattern: /must be an object/ },
    { label: 'version', plan: { version: 2, size: [1, 1, 1], palette: [], fills: [] }, pattern: /version/ },
    { label: 'size', plan: { version: 1, size: [0, 1, 1], palette: [], fills: [] }, pattern: /size/ },
    { label: 'volume', plan: { version: 1, size: [200, 200, 101], palette: [], fills: [] }, pattern: /4,000,000/ },
    { label: 'palette', plan: { version: 1, size: [1, 1, 1], palette: {}, fills: [] }, pattern: /palette/ },
    {
      label: 'palette state',
      plan: { version: 1, size: [1, 1, 1], palette: [{ name: 'minecraft:stone', states: { axis: () => 1 } }], fills: [] },
      pattern: /palette\[0\]/,
    },
    {
      label: 'duplicate palette',
      plan: {
        version: 1,
        size: [1, 1, 1],
        palette: [
          { name: 'minecraft:stone', states: {} },
          { name: 'minecraft:stone', states: {} },
        ],
        fills: [],
      },
      pattern: /duplicate state/,
    },
    {
      label: 'fill length',
      plan: { version: 1, size: [1, 1, 1], palette: [{ name: 'minecraft:stone', states: {} }], fills: [[0, 0, 0, 1, 1]] },
      pattern: /7 safe integers/,
    },
    {
      label: 'fill empty',
      plan: { version: 1, size: [1, 1, 1], palette: [{ name: 'minecraft:stone', states: {} }], fills: [[0, 0, 0, 0, 1, 1, 0]] },
      pattern: /nonempty/,
    },
    {
      label: 'fill bounds',
      plan: { version: 1, size: [1, 1, 1], palette: [{ name: 'minecraft:stone', states: {} }], fills: [[0, 0, 0, 2, 1, 1, 0]] },
      pattern: /outside its size/,
    },
    {
      label: 'palette index',
      plan: { version: 1, size: [1, 1, 1], palette: [{ name: 'minecraft:stone', states: {} }], fills: [[0, 0, 0, 1, 1, 1, 2]] },
      pattern: /palette index/,
    },
    {
      label: 'overlap',
      plan: {
        version: 1,
        size: [3, 1, 1],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [
          [0, 0, 0, 2, 1, 1, 0],
          [1, 0, 0, 3, 1, 1, 0],
        ],
      },
      pattern: /overlap/,
    },
    {
      label: 'allowedBounds',
      plan: {
        version: 1,
        size: [1, 1, 1],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [[0, 0, 0, 1, 1, 1, 0]],
      },
      options: { origin: { x: 10, y: 0, z: 0 }, allowedBounds: { min: [0, 0, 0], max: [5, 5, 5] } },
      pattern: /outside allowedBounds/,
    },
    {
      label: 'heightRange',
      plan: {
        version: 1,
        size: [1, 1, 1],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [[0, 0, 0, 1, 1, 1, 0]],
      },
      options: { origin: { x: 0, y: 1, z: 0 } },
      pattern: /write heightRange \[-64, 1\)/,
    },
    {
      label: 'maxBlocks',
      plan: {
        version: 1,
        size: [2, 1, 1],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [[0, 0, 0, 2, 1, 1, 0]],
      },
      options: { limits: { maxBlocks: 1 } },
      pattern: /maxBlocks \(1\)/,
    },
    {
      label: 'overflow',
      plan: {
        version: 1,
        size: [2, 1, 1],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [[0, 0, 0, 2, 1, 1, 0]],
      },
      options: { origin: { x: Number.MAX_SAFE_INTEGER, y: 0, z: 0 } },
      pattern: /overflow/,
    },
  ];
  for (const item of invalidCases) {
    const h = createFakeHost({ min: -64, max: item.label === 'heightRange' ? 1 : 320 });
    if (item.label === 'heightRange')
      item.options = { ...item.options, allowedBounds: { min: [0, -64, 0], max: [2, 10, 2] } };
    const outcome = await settle(h, start(h, item.plan, item.options));
    assert.equal(outcome.ok, false, item.label);
    assert.equal(outcome.error.code, 'INVALID', item.label);
    assert.match(outcome.error.reason, item.pattern, item.label);
    assert.equal(outcome.error.stats.fillCalls, 0, item.label);
    assert.equal(outcome.error.stats.blocksWritten, 0, item.label);
    assert.deepEqual(h.resolved, [], item.label);
    assert.equal(h.calls.length, 0, item.label);
    assert.equal(h.written.size, 0, item.label);
  }
});

test('placement synchronous option errors are BuildError INVALID and schedule no ticks', () => {
  const host = createFakeHost();
  const plan: PlacementPlan = {
    version: 1,
    size: [1, 1, 1],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [[0, 0, 0, 1, 1, 1, 0]],
  };
  const base: PlacementOptions = {
    dimension: host.dimension,
    origin: { x: 0, y: 0, z: 0 },
    allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
  };
  const syncInvalid = (fn: () => unknown, pattern: RegExp) => {
    assert.throws(
      fn,
      (error: unknown) => {
        assert.ok(error instanceof BuildError);
        assert.equal(error.code, 'INVALID');
        assert.match(error.reason, pattern);
        assert.equal(error.stats.ticks, 0);
        return true;
      },
    );
  };
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, origin: { x: 0.5, y: 0, z: 0 } }, host.host),
    /safe integers/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, allowedBounds: { min: [0, 0, 0], max: [0, 1, 1] } }, host.host),
    /nonempty/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, limits: { blocksPerTick: 0 } }, host.host),
    /blocksPerTick/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, verification: 'bad' as never }, host.host),
    /verification/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, order: 'row' as never }, host.host),
    /order/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, batchMode: 'hybridish' as never }, host.host),
    /batchMode/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, batchMode: null as never }, host.host),
    /batchMode/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, hooks: [] as never }, host.host),
    /hooks/,
  );
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, hooks: { onBoxWritten: 'nope' as never } }, host.host),
    /onBoxWritten/,
  );
  const emptyHeight = createFakeHost({ min: 1, max: 1 });
  syncInvalid(
    () => createPlacementBuild(plan, { ...base, dimension: emptyHeight.dimension }, emptyHeight.host),
    /heightRange/,
  );
  assert.equal(host.pendingTicks(), 0);
  assert.equal(emptyHeight.pendingTicks(), 0);
});

test('batchMode defaults to boxes and hybrid batches only same-chunk same-state sparse small boxes', async () => {
  const plan: PlacementPlan = {
    version: 1,
    size: [32, 8, 8],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:dirt', states: {} },
    ],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [2, 0, 0, 3, 1, 1, 0],
      [0, 2, 0, 1, 4, 1, 0],
      [4, 0, 0, 5, 1, 1, 1],
      [0, 0, 4, 4, 4, 8, 0], // 64 cells: must remain one BlockVolume box
      [16, 0, 0, 17, 1, 1, 1],
      [18, 0, 0, 19, 1, 1, 0],
    ],
  };
  const frozen = deepFreeze(structuredClone(plan));
  const expectedCells = new Map<string, string>();
  for (const [x0, y0, z0, x1, y1, z1, id] of plan.fills) {
    const name = plan.palette[id]!.name;
    for (let x = x0; x < x1; x++)
      for (let y = y0; y < y1; y++)
        for (let z = z0; z < z1; z++) expectedCells.set(`${x},${y},${z}`, name);
  }
  const run = async (
    options: Partial<PlacementOptions>,
    hostOptions: { fillList?: boolean } = {},
  ) => {
    const host = createFakeHost(undefined, hostOptions);
    const hooks: BuildWriteRecord[] = [];
    const result = await settle(
      host,
      start(host, frozen, {
        order: 'chunk',
        hooks: { onBoxWritten: (record) => hooks.push(record) },
        ...options,
      }),
    );
    assert.ok(result.ok);
    assert.deepEqual(plan, frozen);
    return { host, hooks, result: result.value };
  };

  const boxDefault = await run({});
  const boxExplicit = await run({ batchMode: 'boxes' });
  assert.deepEqual(
    boxDefault.host.calls.map((call) => ({ kind: call.kind, min: call.min, state: call.stateName })),
    boxExplicit.host.calls.map((call) => ({ kind: call.kind, min: call.min, state: call.stateName })),
  );
  assert.equal(boxDefault.host.calls.length, 7);
  assert.equal(boxDefault.host.calls.every((call) => call.kind === 'box'), true);
  assert.equal(boxDefault.result.stats.fillCalls, 7);
  assert.equal(boxDefault.result.stats.mergedBoxes, 7);
  assert.equal(boxDefault.result.stats.blocksWritten, 71);
  assert.equal(boxDefault.result.stats.verification?.checkedCells, 71);
  assert.deepEqual(
    boxDefault.hooks.map((record) => ({ bounds: record.bounds, state: record.state.name })),
    boxExplicit.hooks.map((record) => ({ bounds: record.bounds, state: record.state.name })),
  );
  expectCoversCellsOnce(boxDefault.host.calls, expectedCells);

  const hybrid = await run({ batchMode: 'hybrid' });
  expectCoversCellsOnce(hybrid.host.calls, expectedCells);
  assert.equal(hybrid.host.written.size, 71);
  for (const [key, name] of expectedCells) assert.equal(hybrid.host.written.get(key), name);
  assert.equal(hybrid.result.stats.mergedBoxes, 7);
  assert.equal(hybrid.result.stats.blocksWritten, 71);
  assert.equal(hybrid.result.stats.fillCalls, hybrid.host.calls.length);
  assert.equal(hybrid.result.stats.fillCalls, 5);
  assert.equal(hybrid.host.calls.filter((call) => call.kind === 'list').length, 1);
  assert.equal(hybrid.host.calls.filter((call) => call.kind === 'box').length, 4);
  assert.deepEqual(hybrid.result.stats.verification, {
    requested: 'full',
    applied: 'full',
    checkedCells: 71,
    failedCells: 0,
  });

  const listCall = hybrid.host.calls.find((call) => call.kind === 'list')!;
  assert.equal(listCall.stateName, 'minecraft:stone');
  assert.equal(listCall.blocks, 4);
  assert.deepEqual(
    listCall.locations!.map((location) => location.join(',')).sort(),
    ['0,0,0', '0,2,0', '0,3,0', '2,0,0'],
  );
  // Sparse list locations are exact small boxes, never their solid bounding box.
  assert.equal(listCall.locations!.some(([x, y, z]) => x === 1 || y === 1 || z !== 0), false);
  const largeCall = hybrid.host.calls.find(
    (call) => call.kind === 'box' && call.blocks === 64,
  );
  assert.ok(largeCall, 'large cuboid must stay a BlockVolume fill');

  assert.equal(hybrid.hooks.length, 7);
  assert.equal(hybrid.hooks.reduce((sum, record) => sum + record.blocks, 0), 71);
  assert.equal(hybrid.hooks.at(-1)!.blocksWritten, 71);
  const expectedBounds = new Set(
    plan.fills.map(([x0, y0, z0, x1, y1, z1]) => `${x0},${y0},${z0}..${x1},${y1},${z1}`),
  );
  for (const record of hybrid.hooks) {
    const key = `${record.bounds.min.join(',')}..${record.bounds.max.join(',')}`;
    assert.equal(expectedBounds.has(key), true, `hook must report an original small box: ${key}`);
    assert.equal(
      record.blocks,
      (record.bounds.max[0] - record.bounds.min[0]) *
        (record.bounds.max[1] - record.bounds.min[1]) *
        (record.bounds.max[2] - record.bounds.min[2]),
    );
  }
  const batchedHooks = hybrid.hooks.filter(
    (record) =>
      record.state.name === 'minecraft:stone' &&
      record.bounds.min[0] < 16 &&
      record.blocks <= 2,
  );
  assert.equal(batchedHooks.length, 3, 'three small stone boxes in chunk 0 are batched');
  assert.equal(new Set(batchedHooks.map((record) => record.fillCalls)).size, 1);
  assert.equal(batchedHooks.every((record) => record.fillCalls === 1), true);
});

test('hybrid falls back to box fills when ListBlockVolume host support is absent and preserves policy stats', async () => {
  const plan: PlacementPlan = {
    version: 1,
    size: [16, 2, 1],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [2, 0, 0, 3, 1, 1, 0],
      [4, 0, 0, 5, 1, 1, 0],
    ],
  };
  const expected = new Map([
    ['0,0,0', 'minecraft:stone'],
    ['2,0,0', 'minecraft:stone'],
    ['4,0,0', 'minecraft:stone'],
  ]);

  const fallbackHost = createFakeHost(undefined, { fillList: false });
  const fallback = await settle(
    fallbackHost,
    start(fallbackHost, plan, { order: 'chunk', batchMode: 'hybrid' }),
  );
  assert.ok(fallback.ok);
  assert.equal(fallbackHost.calls.every((call) => call.kind === 'box'), true);
  assert.equal(fallback.value.stats.fillCalls, 3);
  assert.equal(fallback.value.stats.blocksWritten, 3);
  assert.equal(fallback.value.stats.verification?.checkedCells, 3);
  expectCoversCellsOnce(fallbackHost.calls, expected);

  for (const mode of ['sample', 'none'] as const) {
    const host = createFakeHost();
    const outcome = await settle(
      host,
      start(host, plan, { order: 'chunk', batchMode: 'hybrid', verification: mode }),
    );
    assert.ok(outcome.ok);
    assert.equal(host.calls.length, 1);
    assert.equal(host.calls[0]!.kind, 'list');
    assert.equal(host.calls[0]!.verification, mode);
    assert.equal(outcome.value.stats.fillCalls, 1);
    assert.equal(outcome.value.stats.blocksWritten, 3);
    assert.equal(outcome.value.stats.verification?.applied, mode);
    if (mode === 'none') {
      assert.equal(outcome.value.stats.verification?.checkedCells, 0);
    } else {
      assert.equal(outcome.value.stats.verification?.checkedCells, 3);
    }
  }
});

test('hybrid list batches are bounded by cell and box budgets and split across tick budgets', async () => {
  const fills: number[][] = [];
  // 40 stone boxes of 32 cells each = 1280 cells: splits into 1024 + 256.
  for (let index = 0; index < 40; index++) {
    const x = (index % 8) * 2;
    const z = Math.floor(index / 8) * 2;
    fills.push([x, 0, z, x + 2, 8, z + 2, 0]);
  }
  // 140 dirt cubes at y=8: splits by the 128-box cap into 128 + 12.
  for (let index = 0; index < 140; index++) {
    const x = index % 16;
    const z = Math.floor(index / 16);
    fills.push([x, 8, z, x + 1, 9, z + 1, 1]);
  }
  const plan: PlacementPlan = {
    version: 1,
    size: [16, 16, 16],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:dirt', states: {} },
    ],
    fills: fills as PlacementPlan['fills'],
  };
  const host = createFakeHost();
  const hooks: BuildWriteRecord[] = [];
  const outcome = await settle(
    host,
    start(host, deepFreeze(plan), {
      order: 'chunk',
      batchMode: 'hybrid',
      limits: { blocksPerTick: 4096, callsPerTick: 64 },
      hooks: { onBoxWritten: (record) => hooks.push(record) },
    }),
    500,
  );
  assert.ok(outcome.ok);
  assert.equal(host.calls.length, 4);
  assert.equal(host.calls.every((call) => call.kind === 'list'), true);
  assert.equal(outcome.value.stats.fillCalls, 4);
  assert.equal(outcome.value.stats.blocksWritten, 1420);
  assert.equal(outcome.value.stats.verification?.checkedCells, 1420);
  assert.equal(hooks.length, 180);
  assert.equal(hooks.reduce((sum, record) => sum + record.blocks, 0), 1420);
  assert.equal(
    hooks.filter((record) => record.state.name === 'minecraft:stone').length,
    40,
  );
  assert.equal(hooks.filter((record) => record.state.name === 'minecraft:dirt').length, 140);
  for (const call of host.calls) {
    assert.ok(call.blocks <= 1024, `list call exceeded cell cap: ${call.blocks}`);
    assert.equal(call.locations!.length, call.blocks);
  }
  const stoneCalls = host.calls.filter((call) => call.stateName === 'minecraft:stone');
  const dirtCalls = host.calls.filter((call) => call.stateName === 'minecraft:dirt');
  assert.deepEqual(stoneCalls.map((call) => call.blocks), [1024, 256]);
  assert.deepEqual(dirtCalls.map((call) => call.blocks), [128, 12]);
  assert.equal(
    host.writtenCounts.size,
    1420,
    'all bounded list cells are distinct',
  );
  assert.equal([...host.writtenCounts.values()].every((count) => count === 1), true);

  const budgetPlan: PlacementPlan = {
    version: 1,
    size: [8, 1, 1],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [
      [0, 0, 0, 2, 1, 1, 0],
      [2, 0, 0, 4, 1, 1, 0],
      [4, 0, 0, 6, 1, 1, 0],
      [6, 0, 0, 8, 1, 1, 0],
    ],
  };
  const budgetHost = createFakeHost();
  const budgetHooks: BuildWriteRecord[] = [];
  const budgetOutcome = await settle(
    budgetHost,
    start(budgetHost, budgetPlan, {
      order: 'chunk',
      batchMode: 'hybrid',
      limits: { blocksPerTick: 5, callsPerTick: 1 },
      hooks: { onBoxWritten: (record) => budgetHooks.push(record) },
    }),
  );
  assert.ok(budgetOutcome.ok);
  assert.equal(budgetHost.calls.length, 2);
  assert.equal(budgetHost.calls.every((call) => call.kind === 'list' && call.blocks === 4), true);
  assert.equal(budgetOutcome.value.stats.blocksWritten, 8);
  assert.equal(budgetOutcome.value.stats.fillCalls, 2);
  assert.equal(budgetOutcome.value.stats.verification?.checkedCells, 8);
  assert.equal(budgetHooks.length, 4);
  assert.equal(budgetHooks.at(-1)!.blocksWritten, 8);
  assert.equal(budgetHooks.reduce((sum, record) => sum + record.blocks, 0), 8);
  assert.notEqual(budgetHost.calls[0]!.tick, budgetHost.calls[1]!.tick);
  for (const call of budgetHost.calls) assert.ok(call.blocks <= 5);

  const tinyHost = createFakeHost();
  const tiny = await settle(
    tinyHost,
    start(
      tinyHost,
      {
        version: 1,
        size: [2, 2, 2],
        palette: [{ name: 'minecraft:stone', states: {} }],
        fills: [[0, 0, 0, 2, 2, 2, 0]],
      },
      { order: 'chunk', batchMode: 'hybrid', limits: { blocksPerTick: 1, callsPerTick: 1 } },
    ),
  );
  assert.ok(tiny.ok);
  assert.equal(tiny.value.stats.blocksWritten, 8);
  assert.equal(tiny.value.stats.fillCalls, 8);
  assert.equal(tinyHost.calls.every((call) => call.kind === 'box' && call.blocks === 1), true);
  assert.equal(tiny.value.stats.verification?.checkedCells, 8);
});

test('hybrid hook errors and cancellation after a list write keep every cell in hooks and stats', async () => {
  const plan: PlacementPlan = {
    version: 1,
    size: [6, 1, 1],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [
      [0, 0, 0, 2, 1, 1, 0],
      [2, 0, 0, 4, 1, 1, 0],
      [4, 0, 0, 6, 1, 1, 0],
    ],
  };

  const errorHost = createFakeHost();
  const errorRecords: BuildWriteRecord[] = [];
  const errorOutcome = await settle(
    errorHost,
    start(errorHost, plan, {
      order: 'chunk',
      batchMode: 'hybrid',
      hooks: {
        onBoxWritten(record) {
          errorRecords.push(record);
          if (errorRecords.length === 1) throw new Error('record store full');
        },
      },
    }),
  );
  assert.equal(errorOutcome.ok, false);
  assert.equal(errorOutcome.error.code, 'WRITE_FAILED');
  assert.match(errorOutcome.error.reason, /Write record hook failed.*record store full/);
  assert.equal(errorHost.calls.length, 1);
  assert.equal(errorHost.calls[0]!.kind, 'list');
  assert.equal(errorHost.calls[0]!.ok, true);
  assert.equal(errorHost.written.size, 6);
  assert.equal(errorOutcome.error.stats.blocksWritten, 6);
  assert.equal(errorOutcome.error.stats.fillCalls, 1);
  assert.equal(errorOutcome.error.stats.verification?.checkedCells, 6);
  assert.equal(errorRecords.length, 3);
  assert.equal(errorRecords.reduce((sum, record) => sum + record.blocks, 0), 6);
  assert.equal(errorRecords.at(-1)!.blocksWritten, 6);
  assert.equal(errorRecords.every((record) => record.fillCalls === 1), true);

  const cancelHost = createFakeHost();
  const cancelRecords: BuildWriteRecord[] = [];
  let cancelJob: BuildJob | undefined;
  const cancelOutcome = await settle(
    cancelHost,
    (cancelJob = start(cancelHost, plan, {
      order: 'chunk',
      batchMode: 'hybrid',
      hooks: {
        onBoxWritten(record) {
          cancelRecords.push(record);
          if (cancelRecords.length === 1) cancelJob!.cancel();
        },
      },
    })),
  );
  assert.equal(cancelOutcome.ok, false);
  assert.equal(cancelOutcome.error.code, 'CANCELLED');
  assert.equal(cancelHost.calls.length, 1);
  assert.equal(cancelHost.calls[0]!.kind, 'list');
  assert.equal(cancelHost.written.size, 6);
  assert.equal(cancelOutcome.error.stats.blocksWritten, 6);
  assert.equal(cancelOutcome.error.stats.fillCalls, 1);
  assert.equal(cancelOutcome.error.stats.verification?.checkedCells, 6);
  assert.equal(cancelRecords.length, 3);
  assert.equal(cancelRecords.reduce((sum, record) => sum + record.blocks, 0), 6);
  assert.equal(cancelRecords.at(-1)!.blocksWritten, 6);
  assert.equal(cancelRecords.every((record) => record.fillCalls === 1), true);
  assert.equal(cancelJob!.progress.phase, 'cancelled');
});
