import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import { Structure, block, defineBuilding, defineSteppedBuilding, type State } from '@bewright/runtime';
import {
  BuildError,
  createBuild,
  type BuildHost,
  type BuildJob,
  type BuildOptions,
} from '../../packages/bedrock/src/engine.js';

type FillCall = {
  min: Vector3;
  maxInclusive: Vector3;
  stateName: string;
  tick: number;
  blocks: number;
};

function createFakeHost(heightRange = { min: -64, max: 320 }) {
  const dimension = { heightRange: { ...heightRange } } as unknown as Dimension;
  const queue: Array<() => void> = [];
  const calls: FillCall[] = [];
  const written = new Map<string, string>();
  const resolved: string[] = [];
  let tick = 0;
  let failure: ((callIndex: number, tick: number) => unknown) | undefined;

  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve(state: State) {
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
      };
      const index = calls.length;
      calls.push(call);
      if (failure) {
        const error = failure(index, tick);
        if (error !== undefined) throw error;
      }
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

async function expectSuccess(host: FakeHost, job: BuildJob) {
  const settled = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  drain(host);
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}

async function expectFailure(host: FakeHost, job: BuildJob): Promise<BuildError> {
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

function baseOptions(host: FakeHost, overrides: Partial<BuildOptions> = {}): BuildOptions {
  return {
    dimension: host.dimension,
    origin: { x: 0, y: 0, z: 0 },
    allowedBounds: { min: [-2, 0, 0], max: [6, 8, 6] },
    ...overrides,
  };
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

function assertSyncInvalid(fn: () => unknown, pattern: RegExp) {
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

test('stepped generation spends stepsPerTick, counts completion, translates anchors, and writes after validation', async () => {
  const world = new Structure();
  world.set(-1, 0, 1, block('stone'));
  world.set(1, 2, 0, block('stone_bricks'));
  let resumed = 0;
  const definition = defineSteppedBuilding({
    id: 'm3-steps',
    name: 'M3 Steps',
    bounds: { min: [-1, 0, 0], max: [2, 3, 2] },
    *buildSteps() {
      for (let i = 0; i < 3; i++) {
        resumed++;
        yield;
      }
      return { model: world, anchors: { top: [1, 2, 0], door: [-1, 0, 1] } };
    },
  });
  const host = createFakeHost();
  const job = createBuild(
    definition,
    baseOptions(host, {
      origin: { x: 10, y: 20, z: 30 },
      allowedBounds: { min: [9, 20, 30], max: [15, 28, 36] },
      limits: { stepsPerTick: 2 },
    }),
    host.host,
  );

  host.runTick();
  assert.equal(resumed, 2);
  assert.equal(job.progress.generationSteps, 2);
  assert.equal(job.progress.phase, 'generating');
  assert.equal(host.calls.length, 0);
  assert.equal(host.pendingTicks(), 1);

  host.runTick();
  assert.equal(resumed, 3);
  assert.equal(host.calls.length, 2);
  assert.equal(host.pendingTicks(), 0);
  const result = await job.done;
  // Three yields plus the final next() that returns the building.
  assert.equal(job.progress.generationSteps, 4);
  assert.deepEqual(result.anchors, {
    top: { x: 11, y: 22, z: 30 },
    door: { x: 9, y: 20, z: 31 },
  });
  assert.ok(Object.isFrozen(result.anchors));
  assert.ok(Object.isFrozen(result.anchors.top));
  assert.deepEqual(result.bounds, { min: [9, 20, 30], max: [12, 23, 32] });
  assert.deepEqual(result.stats, fullStats(2, 2, 0, 2, 2));
  assert.deepEqual(job.progress, { phase: 'done', blocksWritten: 2, totalBlocks: 2, generationSteps: 4 });
});

test('seeded stepped generation is reproducible per seed and varies with seed and parameters', async () => {
  const makeDefinition = (id: string) =>
    defineSteppedBuilding({
      id,
      name: id,
      bounds: { min: [0, 0, 0], max: [8, 2, 1] },
      params: {
        seed: { type: 'int', default: 1, min: 0, max: 1_000_000 },
        width: { type: 'int', default: 6, min: 1, max: 8 },
      },
      *buildSteps({ seed, width }) {
        let state = Number(seed) >>> 0;
        const world = new Structure();
        const count = Number(width);
        for (let x = 0; x < count; x++) {
          yield;
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          world.set(x, state & 1, 0, block('stone'));
        }
        return { model: world, anchors: { exit: [count - 1, 0, 0] } };
      },
    });

  const run = async (seed: number, width: number, originX: number) => {
    const host = createFakeHost();
    const job = createBuild(
      makeDefinition('m3-seeded'),
      baseOptions(host, {
        origin: { x: originX, y: 0, z: 0 },
        allowedBounds: { min: [-20, 0, 0], max: [20, 8, 4] },
        params: { seed, width },
        limits: { stepsPerTick: 2 },
      }),
      host.host,
    );
    const result = await expectSuccess(host, job);
    return {
      cells: [...host.written.entries()].sort(),
      anchors: result.anchors,
      bounds: result.bounds,
    };
  };

  const first = await run(42, 6, 0);
  const repeat = await run(42, 6, 0);
  const otherSeed = await run(43, 6, 0);
  const otherWidth = await run(42, 4, 0);
  const translated = await run(42, 6, 10);

  assert.deepEqual(repeat, first);
  assert.notDeepEqual(otherSeed.cells, first.cells);
  assert.equal(otherWidth.cells.length, 4);
  assert.deepEqual(otherWidth.anchors, { exit: { x: 3, y: 0, z: 0 } });
  assert.deepEqual(translated.anchors, { exit: { x: 15, y: 0, z: 0 } });
  assert.deepEqual(translated.bounds?.min, [10, 0, 0]);
  assert.equal(translated.cells.length, first.cells.length);
});

test('cancel during computation calls iterator.return/finally, rejects CANCELLED, and never writes', async () => {
  let finalized = 0;
  let entered = 0;
  const definition = defineSteppedBuilding({
    id: 'm3-cancel-generating',
    name: 'Cancel Generating',
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    *buildSteps() {
      try {
        for (let i = 0; i < 5; i++) {
          entered++;
          yield;
        }
        const world = new Structure();
        world.set(0, 0, 0, block('stone'));
        return { model: world, anchors: {} };
      } finally {
        finalized++;
      }
    },
  });
  const host = createFakeHost();
  const job = createBuild(definition, baseOptions(host, { limits: { stepsPerTick: 1 } }), host.host);
  host.runTick();
  assert.equal(entered, 1);
  assert.equal(job.progress.generationSteps, 1);
  assert.equal(finalized, 0);

  const settled = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  job.cancel();
  job.cancel();
  assert.equal(finalized, 1);
  const outcome = await settled;
  assert.equal(outcome.ok, false);
  assert.ok(outcome.error instanceof BuildError);
  assert.equal(outcome.error.code, 'CANCELLED');
  assert.equal(job.progress.phase, 'cancelled');
  assert.equal(job.progress.generationSteps, 1);
  assert.equal(host.pendingTicks(), 1);
  host.runTick();
  assert.equal(entered, 1);
  assert.equal(finalized, 1);
  assert.equal(host.calls.length, 0);
  assert.equal(host.written.size, 0);
  assert.equal(host.pendingTicks(), 0);
});

test('generation errors unwind the iterator, settle through done, and perform zero writes', async () => {
  let finalized = 0;
  const definition = defineSteppedBuilding({
    id: 'm3-generator-error',
    name: 'Generator Error',
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    *buildSteps() {
      try {
        yield;
        throw new Error('step boom');
      } finally {
        finalized++;
      }
    },
  });
  const host = createFakeHost();
  const job = createBuild(definition, baseOptions(host, { limits: { stepsPerTick: 1 } }), host.host);
  const error = await expectFailure(host, job);
  assert.equal(error.code, 'INVALID');
  assert.match(error.reason, /Building generation failed: step boom/);
  assert.equal(error.phase, 'generating');
  assert.equal(finalized, 1);
  assert.equal(host.calls.length, 0);
  assert.equal(host.written.size, 0);
  assert.equal(job.progress.phase, 'failed');
  assert.equal(job.progress.generationSteps, 2);
  assert.equal(host.pendingTicks(), 0);
});

test('maxSteps stops the generator, calls iterator.return/finally, and prevents writes', async () => {
  let finalized = 0;
  let resumed = 0;
  const definition = defineSteppedBuilding({
    id: 'm3-max-steps',
    name: 'Max Steps',
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    *buildSteps() {
      try {
        while (true) {
          resumed++;
          yield;
        }
      } finally {
        finalized++;
      }
    },
  });
  const host = createFakeHost();
  const job = createBuild(
    definition,
    baseOptions(host, { limits: { stepsPerTick: 2, maxSteps: 3 } }),
    host.host,
  );

  host.runTick();
  assert.equal(job.progress.generationSteps, 2);
  assert.equal(resumed, 2);
  assert.equal(finalized, 0);
  assert.equal(host.pendingTicks(), 1);

  const outcome = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  host.runTick();
  assert.equal(job.progress.generationSteps, 3);
  assert.equal(resumed, 3);
  assert.equal(finalized, 1);
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.ok(result.error instanceof BuildError);
  assert.equal(result.error.code, 'INVALID');
  assert.match(result.error.reason, /exceeded maxSteps \(3\)/);
  assert.equal(result.error.phase, 'generating');
  assert.equal(job.progress.phase, 'failed');
  assert.equal(host.pendingTicks(), 0);
  assert.equal(host.calls.length, 0);
  assert.equal(host.written.size, 0);
});

test('anchors are validated for safe integers, authorization bounds and write height before any write', async () => {
  const makeDefinition = (id: string, anchors: Record<string, [number, number, number]>) =>
    defineSteppedBuilding({
      id,
      name: id,
      bounds: { min: [0, 0, 0], max: [2, 2, 2] },
      *buildSteps() {
        yield;
        const world = new Structure();
        world.set(0, 0, 0, block('stone'));
        return { model: world, anchors };
      },
    });

  const allowedHost = createFakeHost();
  const allowedJob = createBuild(
    makeDefinition('m3-anchor-bounds', { exit: [1, 1, 0] }),
    baseOptions(allowedHost, {
      allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
    }),
    allowedHost.host,
  );
  const allowedError = await expectFailure(allowedHost, allowedJob);
  assert.equal(allowedError.code, 'INVALID');
  assert.match(allowedError.reason, /Anchor exit at 1,1,0 is outside allowedBounds/);
  assert.deepEqual(allowedError.location, { x: 1, y: 1, z: 0 });
  assert.equal(allowedHost.calls.length, 0);
  assert.equal(allowedHost.written.size, 0);

  const heightHost = createFakeHost({ min: -64, max: 320 });
  const heightJob = createBuild(
    makeDefinition('m3-anchor-height', { top: [0, 1, 0] }),
    baseOptions(heightHost, {
      origin: { x: 0, y: 319, z: 0 },
      allowedBounds: { min: [0, 319, 0], max: [2, 322, 2] },
    }),
    heightHost.host,
  );
  const heightError = await expectFailure(heightHost, heightJob);
  assert.equal(heightError.code, 'INVALID');
  assert.match(heightError.reason, /Anchor top at 0,320,0 is outside dimension write heightRange/);
  assert.equal(heightHost.calls.length, 0);
  assert.equal(heightHost.written.size, 0);

  const emptyWorld = new Structure();
  const emptyHeightHost = createFakeHost({ min: -64, max: 320 });
  const emptyHeightJob = createBuild(
    defineSteppedBuilding({
      id: 'm3-anchor-empty-height',
      name: 'Empty Anchor Height',
      bounds: { min: [0, 0, 0], max: [1, 2, 1] },
      *buildSteps() {
        yield;
        return { model: emptyWorld, anchors: { top: [0, 1, 0] } };
      },
    }),
    baseOptions(emptyHeightHost, {
      origin: { x: 0, y: 319, z: 0 },
      allowedBounds: { min: [0, 319, 0], max: [1, 321, 1] },
    }),
    emptyHeightHost.host,
  );
  const emptyHeightError = await expectFailure(emptyHeightHost, emptyHeightJob);
  assert.equal(emptyHeightError.code, 'INVALID');
  assert.match(emptyHeightError.reason, /outside dimension write heightRange/);
  assert.equal(emptyHeightHost.calls.length, 0);
});

test('unloaded retries reuse the generated plan without stepping the generator again', async () => {
  let buildRuns = 0;
  let yields = 0;
  const definition = defineSteppedBuilding({
    id: 'm3-retry-no-regenerate',
    name: 'Retry No Regenerate',
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    *buildSteps() {
      buildRuns++;
      yield;
      yields++;
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      world.set(1, 0, 0, block('stone'));
      return { model: world, anchors: { exit: [1, 0, 0] } };
    },
  });
  const host = createFakeHost();
  host.setFailure((callIndex) => (callIndex === 0 ? Object.assign(new Error('not loaded'), { code: 'UNLOADED_CHUNK' }) : undefined));
  const job = createBuild(
    definition,
    baseOptions(host, {
      origin: { x: 5, y: 1, z: 2 },
      allowedBounds: { min: [5, 1, 2], max: [9, 4, 4] },
      limits: { stepsPerTick: 1, maxChunkRetries: 2 },
    }),
    host.host,
  );

  host.runTick();
  assert.equal(buildRuns, 1);
  assert.equal(yields, 0);
  assert.equal(job.progress.generationSteps, 1);
  assert.equal(host.calls.length, 0);

  host.runTick();
  assert.equal(yields, 1);
  assert.equal(job.progress.generationSteps, 2);
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0]!.tick, 2);
  assert.equal(host.pendingTicks(), 1);

  host.runTick();
  assert.equal(buildRuns, 1);
  assert.equal(yields, 1);
  assert.equal(job.progress.generationSteps, 2);
  const result = await job.done;
  assert.deepEqual(result.anchors, { exit: { x: 6, y: 1, z: 2 } });
  assert.deepEqual(result.stats, fullStats(2, 2, 1, 3, 1));
  assert.equal(host.written.size, 2);
  assert.equal(host.calls.length, 2);
});

test('rejects invalid stepsPerTick and maxSteps synchronously', () => {
  const empty = new Structure();
  const definition = defineBuilding({
    id: 'm3-limit-validation',
    name: 'Limit Validation',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build: () => empty,
  });
  const host = createFakeHost();
  const base = baseOptions(host);
  assertSyncInvalid(() => createBuild(definition, { ...base, limits: { stepsPerTick: 0 } }, host.host), /stepsPerTick/);
  assertSyncInvalid(
    () => createBuild(definition, { ...base, limits: { stepsPerTick: 1.5 } }, host.host),
    /stepsPerTick/,
  );
  assertSyncInvalid(() => createBuild(definition, { ...base, limits: { maxSteps: 0 } }, host.host), /maxSteps/);
  assertSyncInvalid(
    () => createBuild(definition, { ...base, limits: { maxSteps: Number.NaN } }, host.host),
    /maxSteps/,
  );
  assert.equal(host.pendingTicks(), 0);
});

test('old synchronous definitions still generate in one step with empty anchors', async () => {
  const definition = defineBuilding({
    id: 'm3-old-sync',
    name: 'Old Sync',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build() {
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      return world;
    },
  });
  const host = createFakeHost();
  const job = createBuild(definition, baseOptions(host, { limits: { stepsPerTick: 1, maxSteps: 1 } }), host.host);
  const result = await expectSuccess(host, job);
  assert.deepEqual(result.anchors, {});
  assert.equal(job.progress.generationSteps, 1);
  assert.deepEqual(result.stats, fullStats(1, 1, 0, 1, 1));
});
