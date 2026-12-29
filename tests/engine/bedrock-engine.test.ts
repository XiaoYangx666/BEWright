import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import { AIR, Structure, block, defineBuilding, type State } from '@bewright/runtime';
import { BuildError, createBuild, type BuildHost, type BuildJob, type BuildOptions } from '../../packages/bedrock/src/engine.js';
import demoArch from '../../examples/demo-arch/building.js';

type FillCall = {
  min: Vector3;
  maxInclusive: Vector3;
  stateName: string;
  tick: number;
  blocks: number;
  ok: boolean;
};

function createFakeHost(heightRange = { min: -64, max: 320 }) {
  const dimension = { heightRange: { ...heightRange } } as unknown as Dimension;
  const queue: Array<() => void> = [];
  const calls: FillCall[] = [];
  const written = new Map<string, string>();
  const resolved: string[] = [];
  let tick = 0;
  let failure:
    | ((callIndex: number, tick: number, min: Vector3, maxInclusive: Vector3) => unknown)
    | undefined;
  let resolveFailure: ((state: State) => unknown) | undefined;

  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve(state) {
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
        min: { x: min.x, y: min.y, z: min.z },
        maxInclusive: { x: maxInclusive.x, y: maxInclusive.y, z: maxInclusive.z },
        stateName,
        tick,
        blocks,
        ok: false,
      };
      const index = calls.length;
      calls.push(call);
      if (failure) {
        const error = failure(index, tick, min, maxInclusive);
        if (error !== undefined) throw error;
      }
      call.ok = true;
      for (let x = min.x; x <= maxInclusive.x; x++)
        for (let y = min.y; y <= maxInclusive.y; y++)
          for (let z = min.z; z <= maxInclusive.z; z++) written.set(`${x},${y},${z}`, stateName);
      if (verification === 'none') return { checkedCells: 0, failedCells: 0 };
      return {
        checkedCells: verification === 'sample' ? Math.min(1, blocks) : blocks,
        failedCells: 0,
      };
    },
    isUnloaded(error) {
      return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'UNLOADED_CHUNK';
    },
  };

  return {
    dimension,
    host,
    calls,
    written,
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
  };
}

function drain(host: ReturnType<typeof createFakeHost>, maxTicks = 1000): number {
  let ticks = 0;
  while (host.pendingTicks() > 0) {
    if (ticks++ >= maxTicks) throw new Error(`Too many ticks (${maxTicks})`);
    host.runTick();
  }
  return ticks;
}

async function expectSuccess(host: ReturnType<typeof createFakeHost>, job: BuildJob) {
  const settled = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  drain(host);
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}

async function expectFailure(host: ReturnType<typeof createFakeHost>, job: BuildJob): Promise<BuildError> {
  const settled = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  drain(host);
  const result = await settled;
  if (result.ok) throw new Error('Expected build to reject');
  assert.ok(result.error instanceof BuildError);
  return result.error;
}

function fullStats(
  blocksWritten: number,
  fillCalls: number,
  retries: number,
  ticks: number,
  mergedBoxes: number,
  checkedCells = blocksWritten,
) {
  return {
    blocksWritten,
    fillCalls,
    retries,
    ticks,
    mergedBoxes,
    verification: { requested: 'full', applied: 'full', checkedCells, failedCells: 0 },
  };
}

function expectSyncInvalid(fn: () => unknown, pattern: RegExp) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BuildError);
    assert.equal(error.code, 'INVALID');
    assert.match(error.reason, pattern);
    assert.deepEqual(error.stats, fullStats(0, 0, 0, 0, 0, 0));
    return;
  }
  assert.fail('Expected a synchronous BuildError');
}

const unloadedError = () => Object.assign(new Error('chunk is not loaded'), { code: 'UNLOADED_CHUNK' });

test('merges cuboids bottom-up, splits on chunk boundaries, and preserves negative coordinates and explicit air', async () => {
  const world = new Structure();
  world.fill({ min: [-18, 0, 0], max: [19, 1, 1] }, block('stone'));
  world.set(-1, 0, 0, AIR);
  world.set(5, 1, 0, block('dirt'));
  const definition = defineBuilding({
    id: 'engine-rows',
    name: 'Engine Rows',
    bounds: { min: [-18, 0, 0], max: [19, 2, 1] },
    build: () => world,
  });
  const host = createFakeHost({ min: 0, max: 2 });
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [-18, 0, 0], max: [19, 2, 1] },
      limits: { blocksPerTick: 100, callsPerTick: 100, maxBlocks: 100, maxChunkRetries: 0 },
    },
    host.host,
  );
  assert.equal(job.progress.phase, 'validating');
  const result = await expectSuccess(host, job);

  assert.deepEqual(
    host.calls.map(({ min, maxInclusive, stateName }) => ({
      min: [min.x, min.y, min.z],
      max: [maxInclusive.x, maxInclusive.y, maxInclusive.z],
      stateName,
    })),
    [
      { min: [-18, 0, 0], max: [-17, 0, 0], stateName: 'minecraft:stone' },
      { min: [-16, 0, 0], max: [-2, 0, 0], stateName: 'minecraft:stone' },
      { min: [-1, 0, 0], max: [-1, 0, 0], stateName: 'minecraft:air' },
      { min: [0, 0, 0], max: [15, 0, 0], stateName: 'minecraft:stone' },
      { min: [16, 0, 0], max: [18, 0, 0], stateName: 'minecraft:stone' },
      { min: [5, 1, 0], max: [5, 1, 0], stateName: 'minecraft:dirt' },
    ],
  );
  assert.equal(host.written.get('-1,0,0'), 'minecraft:air');
  assert.equal(host.written.get('-18,0,0'), 'minecraft:stone');
  assert.equal(host.written.get('5,1,0'), 'minecraft:dirt');
  assert.deepEqual(result, {
    bounds: { min: [-18, 0, 0], max: [19, 2, 1] },
    anchors: {},
    stats: fullStats(38, 6, 0, 1, 6),
  });
  assert.deepEqual(job.progress, { phase: 'done', blocksWritten: 38, totalBlocks: 38, generationSteps: 1 });
});

test('honors blocksPerTick and callsPerTick across real nextTick boundaries', async () => {
  const row = new Structure();
  row.fill({ min: [0, 0, 0], max: [5, 1, 1] }, block('stone'));
  const rowDef = defineBuilding({
    id: 'engine-budget-blocks',
    name: 'Budget Blocks',
    bounds: { min: [0, 0, 0], max: [5, 1, 1] },
    build: () => row,
  });
  const host = createFakeHost();
  const job = createBuild(
    rowDef,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [5, 1, 1] },
      limits: { blocksPerTick: 2, callsPerTick: 1, maxBlocks: 10 },
    },
    host.host,
  );

  host.runTick();
  assert.equal(host.calls.length, 1);
  assert.deepEqual([host.calls[0]!.min.x, host.calls[0]!.maxInclusive.x, host.calls[0]!.blocks], [0, 1, 2]);
  assert.equal(job.progress.blocksWritten, 2);
  assert.equal(job.progress.totalBlocks, 5);
  assert.equal(job.progress.phase, 'writing');
  assert.equal(host.pendingTicks(), 1);

  host.runTick();
  assert.deepEqual([host.calls[1]!.min.x, host.calls[1]!.maxInclusive.x, host.calls[1]!.blocks], [2, 3, 2]);
  assert.equal(job.progress.blocksWritten, 4);
  assert.equal(host.pendingTicks(), 1);

  host.runTick();
  assert.deepEqual([host.calls[2]!.min.x, host.calls[2]!.maxInclusive.x, host.calls[2]!.blocks], [4, 4, 1]);
  assert.equal(host.pendingTicks(), 0);
  const result = await job.done;
  assert.deepEqual(result.stats, fullStats(5, 3, 0, 3, 1));
  assert.deepEqual(result.bounds, { min: [0, 0, 0], max: [5, 1, 1] });
  assert.deepEqual(host.calls.map((call) => call.tick), [1, 2, 3]);

  const twoRows = new Structure();
  twoRows.set(0, 0, 0, block('stone'));
  twoRows.set(0, 0, 1, block('dirt'));
  const rowDef2 = defineBuilding({
    id: 'engine-budget-calls',
    name: 'Budget Calls',
    bounds: { min: [0, 0, 0], max: [1, 1, 2] },
    build: () => twoRows,
  });
  const host2 = createFakeHost();
  const job2 = createBuild(
    rowDef2,
    {
      dimension: host2.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 1, 2] },
      limits: { blocksPerTick: 100, callsPerTick: 1 },
    },
    host2.host,
  );
  host2.runTick();
  assert.equal(host2.calls.length, 1);
  assert.equal(host2.pendingTicks(), 1);
  host2.runTick();
  assert.equal(host2.calls.length, 2);
  const result2 = await job2.done;
  assert.deepEqual(result2.stats, fullStats(2, 2, 0, 2, 2));
  assert.deepEqual(host2.calls.map((call) => call.tick), [1, 2]);
});

test('synchronous caller option errors throw BuildError and never schedule ticks', () => {
  const empty = new Structure();
  const definition = defineBuilding({
    id: 'engine-options',
    name: 'Options',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build: () => empty,
  });
  const host = createFakeHost();
  const base: BuildOptions = {
    dimension: host.dimension,
    origin: { x: 0, y: 0, z: 0 },
    allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
  };

  expectSyncInvalid(() => createBuild(definition, { ...base, origin: { x: 0.5, y: 0, z: 0 } }, host.host), /safe integers/);
  expectSyncInvalid(
    () => createBuild(definition, { ...base, allowedBounds: { min: [0, 0, 0], max: [0, 1, 1] } }, host.host),
    /nonempty/,
  );
  const badHeightHost = createFakeHost({ min: 2, max: 1 });
  expectSyncInvalid(
    () => createBuild(definition, { ...base, dimension: badHeightHost.dimension }, badHeightHost.host),
    /heightRange/,
  );
  const emptyHeightHost = createFakeHost({ min: 1, max: 1 });
  expectSyncInvalid(
    () => createBuild(definition, { ...base, dimension: emptyHeightHost.dimension }, emptyHeightHost.host),
    /heightRange/,
  );
  expectSyncInvalid(
    () => createBuild(definition, { ...base, limits: { blocksPerTick: 0 } }, host.host),
    /blocksPerTick/,
  );
  expectSyncInvalid(
    () => createBuild(definition, { ...base, limits: { callsPerTick: 1.5 } }, host.host),
    /callsPerTick/,
  );
  expectSyncInvalid(
    () => createBuild(definition, { ...base, limits: { maxChunkRetries: -1 } }, host.host),
    /maxChunkRetries/,
  );
  expectSyncInvalid(
    () => createBuild(definition, { ...base, limits: { maxBlocks: 0 } }, host.host),
    /maxBlocks/,
  );
  assert.equal(host.pendingTicks(), 0);
  assert.equal(badHeightHost.pendingTicks(), 0);
  assert.equal(emptyHeightHost.pendingTicks(), 0);
});

test('invalid parameters and out-of-bounds or over-budget models reject through done with no writes', async () => {
  const paramDef = defineBuilding({
    id: 'engine-invalid-params',
    name: 'Invalid Params',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    params: { height: { type: 'int', default: 5, min: 4, max: 7 } },
    build: () => new Structure(),
  });
  const paramHost = createFakeHost();
  const paramJob = createBuild(
    paramDef,
    {
      dimension: paramHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
      params: { height: 8 },
    },
    paramHost.host,
  );
  const paramError = await expectFailure(paramHost, paramJob);
  assert.equal(paramError.code, 'INVALID');
  assert.match(paramError.reason, /Parameter height must be <= 7/);
  assert.deepEqual(paramError.stats, fullStats(0, 0, 0, 1, 0, 0));
  assert.equal(paramHost.resolved.length, 0);
  assert.equal(paramHost.calls.length, 0);
  assert.equal(paramJob.progress.phase, 'failed');

  const outsideDef = defineBuilding({
    id: 'engine-outside',
    name: 'Outside',
    bounds: { min: [0, 0, 0], max: [3, 3, 3] },
    build() {
      const world = new Structure();
      world.set(2, 0, 0, block('stone'));
      return world;
    },
  });
  const outsideHost = createFakeHost();
  const outsideJob = createBuild(
    outsideDef,
    {
      dimension: outsideHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [2, 2, 2] },
    },
    outsideHost.host,
  );
  const outsideError = await expectFailure(outsideHost, outsideJob);
  assert.equal(outsideError.code, 'INVALID');
  assert.match(outsideError.reason, /outside allowedBounds/);
  assert.deepEqual(outsideError.location, { x: 2, y: 0, z: 0 });
  assert.equal(outsideHost.calls.length, 0);

  const oneCell = defineBuilding({
    id: 'engine-height',
    name: 'Height',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build() {
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      return world;
    },
  });
  const minHost = createFakeHost({ min: 0, max: 1 });
  const minJob = createBuild(
    oneCell,
    {
      dimension: minHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
    },
    minHost.host,
  );
  const minResult = await expectSuccess(minHost, minJob);
  assert.deepEqual(minResult.bounds, { min: [0, 0, 0], max: [1, 1, 1] });
  assert.equal(minHost.written.get('0,0,0'), 'minecraft:stone');

  const maxMinusOneHost = createFakeHost({ min: -64, max: 320 });
  const maxMinusOneJob = createBuild(
    oneCell,
    {
      dimension: maxMinusOneHost.dimension,
      origin: { x: 0, y: 319, z: 0 },
      allowedBounds: { min: [0, 319, 0], max: [1, 320, 1] },
    },
    maxMinusOneHost.host,
  );
  const maxMinusOneResult = await expectSuccess(maxMinusOneHost, maxMinusOneJob);
  assert.deepEqual(maxMinusOneResult.bounds, { min: [0, 319, 0], max: [1, 320, 1] });
  assert.equal(maxMinusOneHost.written.get('0,319,0'), 'minecraft:stone');

  for (const [outY, label] of [
    [320, 'max'],
    [321, 'above max'],
    [-65, 'below min'],
  ] as const) {
    const rejectHost = createFakeHost({ min: -64, max: 320 });
    const rejectJob = createBuild(
      oneCell,
      {
        dimension: rejectHost.dimension,
        origin: { x: 0, y: outY, z: 0 },
        allowedBounds: { min: [0, Math.min(outY, -64), 0], max: [1, Math.max(outY, -64) + 1, 1] },
      },
      rejectHost.host,
    );
    const rejectError = await expectFailure(rejectHost, rejectJob);
    assert.equal(rejectError.code, 'INVALID', label);
    assert.match(rejectError.reason, /write heightRange \[-64, 320\)/, label);
    assert.deepEqual(rejectError.location, { x: 0, y: outY, z: 0 }, label);
    assert.equal(rejectHost.resolved.length, 0, label);
    assert.equal(rejectHost.calls.length, 0, label);
  }

  const minAndMaxMinusOneWorld = new Structure();
  minAndMaxMinusOneWorld.set(0, 0, 0, block('stone'));
  minAndMaxMinusOneWorld.set(1, 383, 0, block('stone'));
  const minAndMaxMinusOneDef = defineBuilding({
    id: 'engine-height-edges-valid',
    name: 'Height Edges Valid',
    bounds: { min: [0, 0, 0], max: [2, 384, 1] },
    build: () => minAndMaxMinusOneWorld,
  });
  const edgesHost = createFakeHost({ min: -64, max: 320 });
  const edgesJob = createBuild(
    minAndMaxMinusOneDef,
    {
      dimension: edgesHost.dimension,
      origin: { x: 0, y: -64, z: 0 },
      allowedBounds: { min: [0, -64, 0], max: [2, 320, 1] },
    },
    edgesHost.host,
  );
  const edgesResult = await expectSuccess(edgesHost, edgesJob);
  assert.deepEqual(edgesResult.bounds, { min: [0, -64, 0], max: [2, 320, 1] });
  assert.equal(edgesResult.stats.blocksWritten, 2);
  assert.equal(edgesHost.written.get('0,-64,0'), 'minecraft:stone');
  assert.equal(edgesHost.written.get('1,319,0'), 'minecraft:stone');

  const mixedWorld = new Structure();
  mixedWorld.set(0, 0, 0, block('stone'));
  mixedWorld.set(1, 384, 0, block('stone'));
  const mixedDef = defineBuilding({
    id: 'engine-height-mixed-invalid',
    name: 'Height Mixed Invalid',
    bounds: { min: [0, 0, 0], max: [2, 385, 1] },
    build: () => mixedWorld,
  });
  const mixedHost = createFakeHost({ min: -64, max: 320 });
  const mixedJob = createBuild(
    mixedDef,
    {
      dimension: mixedHost.dimension,
      origin: { x: 0, y: -64, z: 0 },
      allowedBounds: { min: [0, -64, 0], max: [2, 321, 1] },
    },
    mixedHost.host,
  );
  const mixedError = await expectFailure(mixedHost, mixedJob);
  assert.equal(mixedError.code, 'INVALID');
  assert.match(mixedError.reason, /write heightRange \[-64, 320\)/);
  assert.deepEqual(mixedError.location, { x: 1, y: 320, z: 0 });
  assert.equal(mixedHost.resolved.length, 0);
  assert.equal(mixedHost.calls.length, 0);
  assert.equal(mixedHost.written.size, 0);

  const threeCells = defineBuilding({
    id: 'engine-max-blocks',
    name: 'Max Blocks',
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    build() {
      const world = new Structure();
      for (let x = 0; x < 3; x++) world.set(x, 0, 0, block('stone'));
      return world;
    },
  });
  const budgetHost = createFakeHost();
  const budgetJob = createBuild(
    threeCells,
    {
      dimension: budgetHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 1, 1] },
      limits: { maxBlocks: 2 },
    },
    budgetHost.host,
  );
  const budgetError = await expectFailure(budgetHost, budgetJob);
  assert.equal(budgetError.code, 'INVALID');
  assert.match(budgetError.reason, /maxBlocks \(2\)/);
  assert.deepEqual(budgetError.location, { x: 2, y: 0, z: 0 });
  assert.equal(budgetHost.resolved.length, 0);
  assert.equal(budgetHost.calls.length, 0);

  const localOutsideDef = defineBuilding({
    id: 'engine-local-outside',
    name: 'Local Outside',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build() {
      const world = new Structure();
      world.set(1, 0, 0, block('stone'));
      return world;
    },
  });
  const localOutsideHost = createFakeHost();
  const localOutsideJob = createBuild(
    localOutsideDef,
    {
      dimension: localOutsideHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
    },
    localOutsideHost.host,
  );
  const localOutsideError = await expectFailure(localOutsideHost, localOutsideJob);
  assert.equal(localOutsideError.code, 'INVALID');
  assert.match(localOutsideError.reason, /wrote outside its declared bounds/);
  assert.equal(localOutsideHost.calls.length, 0);
});

test('resolves and validates every block state before any fill call', async () => {
  const definition = defineBuilding({
    id: 'engine-state-validation',
    name: 'State Validation',
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    build() {
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      world.set(1, 0, 0, block('dirt'));
      world.set(2, 0, 0, block('stone'));
      return world;
    },
  });
  const host = createFakeHost();
  host.setResolveFailure((state) => (state.name === 'minecraft:dirt' ? new Error('unsupported state') : undefined));
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 1, 1] },
    },
    host.host,
  );
  const error = await expectFailure(host, job);
  assert.equal(error.code, 'INVALID');
  assert.match(error.reason, /Failed to resolve block state minecraft:dirt: unsupported state/);
  assert.deepEqual(error.location, { x: 1, y: 0, z: 0 });
  assert.deepEqual(host.resolved, ['minecraft:stone']);
  assert.equal(host.calls.length, 0);
  assert.equal(host.written.size, 0);
});

test('write failures reject WRITE_FAILED with partial stats and position', async () => {
  const row = new Structure();
  row.fill({ min: [0, 0, 0], max: [5, 1, 1] }, block('stone'));
  const definition = defineBuilding({
    id: 'engine-write-failed',
    name: 'Write Failed',
    bounds: { min: [0, 0, 0], max: [5, 1, 1] },
    build: () => row,
  });
  const host = createFakeHost();
  host.setFailure((callIndex) => (callIndex === 1 ? Object.assign(new Error('boom'), { code: 'BOOM' }) : undefined));
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [5, 1, 1] },
      limits: { blocksPerTick: 2, callsPerTick: 1 },
    },
    host.host,
  );
  const error = await expectFailure(host, job);
  assert.equal(error.code, 'WRITE_FAILED');
  assert.match(error.reason, /boom/);
  assert.deepEqual(error.location, { x: 2, y: 0, z: 0 });
  assert.deepEqual(error.stats, fullStats(2, 2, 0, 2, 1, 2));
  assert.equal(host.calls.length, 2);
  assert.equal(host.calls[0]!.ok, true);
  assert.equal(host.calls[1]!.ok, false);
  assert.equal(host.written.size, 2);
  assert.deepEqual(job.progress, { phase: 'failed', blocksWritten: 2, totalBlocks: 5, generationSteps: 1 });
});

test('unloaded chunks retry on later ticks, then succeed or reject after maxChunkRetries', async () => {
  const row = new Structure();
  row.fill({ min: [0, 0, 0], max: [3, 1, 1] }, block('stone'));
  const definition = defineBuilding({
    id: 'engine-unloaded-retry',
    name: 'Unloaded Retry',
    bounds: { min: [0, 0, 0], max: [3, 1, 1] },
    build: () => row,
  });

  const retryHost = createFakeHost();
  retryHost.setFailure((callIndex) => (callIndex < 2 ? unloadedError() : undefined));
  const retryJob = createBuild(
    definition,
    {
      dimension: retryHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 1, 1] },
      limits: { blocksPerTick: 10, callsPerTick: 10, maxChunkRetries: 2 },
    },
    retryHost.host,
  );
  retryHost.runTick();
  assert.equal(retryHost.calls.length, 1);
  assert.equal(retryHost.calls[0]!.ok, false);
  assert.equal(retryHost.pendingTicks(), 1);
  retryHost.runTick();
  assert.equal(retryHost.calls.length, 2);
  assert.equal(retryHost.calls[1]!.ok, false);
  assert.equal(retryHost.pendingTicks(), 1);
  retryHost.runTick();
  assert.equal(retryHost.calls.length, 3);
  assert.equal(retryHost.calls[2]!.ok, true);
  assert.equal(retryHost.pendingTicks(), 0);
  const retryResult = await retryJob.done;
  assert.deepEqual(retryResult.stats, fullStats(3, 3, 2, 3, 1));
  assert.deepEqual(retryHost.calls.map((call) => [call.min, call.maxInclusive]), [
    [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
    [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
    [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
  ]);
  assert.deepEqual(retryHost.calls.map((call) => call.tick), [1, 2, 3]);
  assert.equal(retryHost.written.size, 3);

  const exhaustedHost = createFakeHost();
  exhaustedHost.setFailure(() => unloadedError());
  const exhaustedJob = createBuild(
    definition,
    {
      dimension: exhaustedHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 1, 1] },
      limits: { blocksPerTick: 10, callsPerTick: 10, maxChunkRetries: 2 },
    },
    exhaustedHost.host,
  );
  const exhaustedError = await expectFailure(exhaustedHost, exhaustedJob);
  assert.equal(exhaustedError.code, 'UNLOADED');
  assert.match(exhaustedError.reason, /after 2 retries/);
  assert.deepEqual(exhaustedError.location, { x: 0, y: 0, z: 0 });
  assert.deepEqual(exhaustedError.stats, fullStats(0, 3, 2, 3, 1, 0));
  assert.equal(exhaustedHost.written.size, 0);
  assert.deepEqual(exhaustedHost.calls.map((call) => call.tick), [1, 2, 3]);

  const zeroHost = createFakeHost();
  zeroHost.setFailure(() => unloadedError());
  const zeroJob = createBuild(
    definition,
    {
      dimension: zeroHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 1, 1] },
      limits: { maxChunkRetries: 0 },
    },
    zeroHost.host,
  );
  const zeroError = await expectFailure(zeroHost, zeroJob);
  assert.equal(zeroError.code, 'UNLOADED');
  assert.deepEqual(zeroError.stats, fullStats(0, 1, 0, 1, 1, 0));
  assert.equal(zeroHost.pendingTicks(), 0);
});

test('cancel is idempotent, stops pending writes, and does not change completed jobs', async () => {
  const row = new Structure();
  row.fill({ min: [0, 0, 0], max: [5, 1, 1] }, block('stone'));
  const definition = defineBuilding({
    id: 'engine-cancel',
    name: 'Cancel',
    bounds: { min: [0, 0, 0], max: [5, 1, 1] },
    build: () => row,
  });

  const beforeHost = createFakeHost();
  const beforeJob = createBuild(
    definition,
    {
      dimension: beforeHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [5, 1, 1] },
    },
    beforeHost.host,
  );
  const beforeSettled = beforeJob.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  beforeJob.cancel();
  beforeJob.cancel();
  const beforeResult = await beforeSettled;
  assert.equal(beforeResult.ok, false);
  assert.ok(beforeResult.error instanceof BuildError);
  assert.equal(beforeResult.error.code, 'CANCELLED');
  assert.deepEqual(beforeResult.error.stats, fullStats(0, 0, 0, 0, 0, 0));
  assert.equal(beforeJob.progress.phase, 'cancelled');
  beforeHost.runTick();
  assert.equal(beforeHost.calls.length, 0);
  assert.equal(beforeHost.pendingTicks(), 0);

  const midHost = createFakeHost();
  const midJob = createBuild(
    definition,
    {
      dimension: midHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [5, 1, 1] },
      limits: { blocksPerTick: 2, callsPerTick: 1 },
    },
    midHost.host,
  );
  midHost.runTick();
  assert.equal(midHost.calls.length, 1);
  assert.deepEqual(midJob.progress, { phase: 'writing', blocksWritten: 2, totalBlocks: 5, generationSteps: 1 });
  const midSettled = midJob.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  midJob.cancel();
  midJob.cancel();
  const midResult = await midSettled;
  assert.equal(midResult.ok, false);
  assert.ok(midResult.error instanceof BuildError);
  assert.equal(midResult.error.code, 'CANCELLED');
  assert.deepEqual(midResult.error.stats, fullStats(2, 1, 0, 1, 1, 2));
  assert.equal(midJob.progress.phase, 'cancelled');
  assert.equal(midHost.pendingTicks(), 1);
  midHost.runTick();
  assert.equal(midHost.calls.length, 1);
  assert.equal(midHost.pendingTicks(), 0);

  const doneHost = createFakeHost();
  const doneJob = createBuild(
    definition,
    {
      dimension: doneHost.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [5, 1, 1] },
    },
    doneHost.host,
  );
  const doneResult = await expectSuccess(doneHost, doneJob);
  doneJob.cancel();
  assert.equal(doneJob.progress.phase, 'done');
  assert.deepEqual(await doneJob.done, doneResult);
});

test('empty models succeed with null bounds and no host calls', async () => {
  const definition = defineBuilding({
    id: 'engine-empty',
    name: 'Empty',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build: () => new Structure(),
  });
  const host = createFakeHost();
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 5, y: 6, z: 7 },
      allowedBounds: { min: [5, 6, 7], max: [6, 7, 8] },
    },
    host.host,
  );
  const result = await expectSuccess(host, job);
  assert.deepEqual(result, {
    bounds: null,
    anchors: {},
    stats: fullStats(0, 0, 0, 1, 0, 0),
  });
  assert.equal(host.resolved.length, 0);
  assert.equal(host.calls.length, 0);
  assert.deepEqual(job.progress, { phase: 'done', blocksWritten: 0, totalBlocks: 0, generationSteps: 1 });
});

test('explicit-air-only models write air and report its world bounds', async () => {
  const definition = defineBuilding({
    id: 'engine-air-only',
    name: 'Air Only',
    bounds: { min: [0, 0, 0], max: [4, 5, 6] },
    build() {
      const world = new Structure();
      world.set(3, 4, 5, AIR);
      return world;
    },
  });
  const host = createFakeHost();
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 5, 6] },
    },
    host.host,
  );
  const result = await expectSuccess(host, job);
  assert.deepEqual(result.bounds, { min: [3, 4, 5], max: [4, 5, 6] });
  assert.deepEqual(result.stats, fullStats(1, 1, 0, 1, 1));
  assert.equal(host.calls[0]!.stateName, 'minecraft:air');
  assert.equal(host.written.get('3,4,5'), 'minecraft:air');
});

test('engine traverses models through the public Structure.forEach API', async () => {
  let calls = 0;
  class TrackedStructure extends Structure {
    override forEach(
      fn: (x: number, y: number, z: number, id: number) => void,
      region?: Parameters<Structure['forEach']>[1],
    ) {
      calls++;
      super.forEach(fn, region);
    }
  }
  const world = new TrackedStructure();
  world.set(0, 0, 0, block('stone'));
  world.set(-17, 2, 0, AIR);
  const definition = defineBuilding({
    id: 'engine-for-each',
    name: 'For Each',
    bounds: { min: [-17, 0, 0], max: [1, 3, 1] },
    build: () => world,
  });
  const host = createFakeHost();
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [-17, 0, 0], max: [1, 3, 1] },
    },
    host.host,
  );
  const result = await expectSuccess(host, job);
  // Once in runtime bounds validation and once in engine planning; copying
  // chunks directly from engine would leave only the runtime call.
  assert.equal(calls, 2);
  assert.deepEqual(result.bounds, { min: [-17, 0, 0], max: [1, 3, 1] });
  assert.equal(result.stats.blocksWritten, 2);
  assert.equal(host.written.get('0,0,0'), 'minecraft:stone');
  assert.equal(host.written.get('-17,2,0'), 'minecraft:air');
});

test('engine snapshots params before the first tick so caller mutation cannot affect the build', async () => {
  const definition = defineBuilding({
    id: 'engine-params-snapshot',
    name: 'Params Snapshot',
    bounds: { min: [0, 0, 0], max: [1, 2, 1] },
    params: { height: { type: 'int', default: 1, min: 1, max: 2 } },
    build({ height }) {
      const world = new Structure();
      world.set(0, Number(height) - 1, 0, block('stone'));
      return world;
    },
  });
  const params = { height: 1 };
  const host = createFakeHost();
  const job = createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 2, 1] },
      params,
    },
    host.host,
  );
  params.height = 2;
  const result = await expectSuccess(host, job);
  assert.deepEqual(result.bounds, { min: [0, 0, 0], max: [1, 1, 1] });
  assert.equal(host.written.get('0,0,0'), 'minecraft:stone');
  assert.equal(host.written.get('0,1,0'), undefined);
});

test('demo-arch heights 4 and 7 write the same cell counts and translated world bounds', async () => {
  for (const [height, cells, maxWorldY] of [
    [4, 74, 3],
    [7, 80, 6],
  ] as const) {
    const host = createFakeHost();
    const job = createBuild(
      demoArch,
      {
        dimension: host.dimension,
        origin: { x: 10, y: -2, z: 20 },
        allowedBounds: { min: [10, -2, 20], max: [19, 6, 27] },
        params: { height },
      },
      host.host,
    );
    const result = await expectSuccess(host, job);
    assert.deepEqual(result.bounds, { min: [10, -2, 20], max: [19, maxWorldY, 27] });
    assert.equal(result.stats.blocksWritten, cells);
    assert.equal(host.written.size, cells);
    assert.equal(host.written.get('10,-2,20'), 'minecraft:stone');
    assert.equal(host.written.get('14,-1,23'), undefined);
    assert.equal(host.written.get(`14,${height - 2},23`), 'minecraft:stone_bricks');
  }
});
