import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

type MockPermutationLike = {
  readonly type: { id: string };
  readonly states: Record<string, unknown>;
  getAllStates(): Record<string, unknown>;
  matches(name: string, states?: Record<string, unknown>): boolean;
};

async function runChild(scenario: string): Promise<void> {
  // Keep the Bun-only module mock out of the workspace type graph (types are
  // supplied by the Bun runtime rather than @types/bun).
  const bunTest = (await import('bun:' + 'test')) as {
    mock: { module(specifier: string, factory: () => Record<string, unknown>): void };
  };
  const { mock } = bunTest;

  class MockPermutation implements MockPermutationLike {
    readonly type: { id: string };
    readonly states: Record<string, unknown>;

    constructor(name: string, states: Record<string, unknown>) {
      this.type = { id: name };
      this.states = { ...states };
    }

    getAllStates(): Record<string, unknown> {
      return { ...this.states };
    }

    matches(name: string, states?: Record<string, unknown>): boolean {
      if (name !== this.type.id) return false;
      if (!states) return true;
      const keys = Object.keys(states);
      return (
        keys.length === Object.keys(this.states).length &&
        keys.every((key) => this.states[key] === states[key])
      );
    }
  }

  class MockBlockVolume {
    constructor(
      readonly from: { x: number; y: number; z: number },
      readonly to: { x: number; y: number; z: number },
    ) {}

    getCapacity(): number {
      return (
        (Math.abs(this.to.x - this.from.x) + 1) *
        (Math.abs(this.to.y - this.from.y) + 1) *
        (Math.abs(this.to.z - this.from.z) + 1)
      );
    }
  }

  class MockUnloadedChunksError extends Error {
    constructor(message = 'unloaded chunks') {
      super(message);
      this.name = 'UnloadedChunksError';
    }
  }

  class MockLocationInUnloadedChunkError extends Error {
    constructor(message = 'location in unloaded chunk') {
      super(message);
      this.name = 'LocationInUnloadedChunkError';
    }
  }

  const resolveCalls: Array<{ name: string; states: Record<string, unknown> }> = [];
  let resolveImpl = (name: string, states: Record<string, unknown>) => new MockPermutation(name, states);
  const ticks: Array<() => void> = [];
  let currentTick = 0;
  let runCallCount = 0;
  let runFailure: ((callIndex: number) => unknown) | undefined;

  mock.module('@minecraft/server', () => ({
    BlockPermutation: {
      resolve(name: string, states: Record<string, unknown> = {}) {
        resolveCalls.push({ name, states: { ...states } });
        return resolveImpl(name, states);
      },
    },
    BlockVolume: MockBlockVolume,
    LocationInUnloadedChunkError: MockLocationInUnloadedChunkError,
    UnloadedChunksError: MockUnloadedChunksError,
    system: {
      get currentTick() {
        return currentTick;
      },
      run(callback: () => void) {
        runCallCount++;
        if (runFailure) {
          const error = runFailure(runCallCount);
          if (error !== undefined) throw error;
        }
        ticks.push(callback);
        return runCallCount;
      },
    },
  }));

  type AdapterModule = typeof import('../../packages/bedrock/src/index.js');
  const adapter = (await import(
    new URL('../../packages/bedrock/src/index.ts', import.meta.url).href
  )) as AdapterModule;
  const runtime = (await import('@bewright/runtime')) as typeof import('@bewright/runtime');

  const coordinateKey = (point: { x: number; y: number; z: number }) => `${point.x},${point.y},${point.z}`;

  function runRealTick(): number {
    const callbacks = ticks.splice(0);
    assert.ok(
      callbacks.length <= 1,
      `expected at most one shared system.run pump per real tick, got ${callbacks.length}`,
    );
    currentTick++;
    for (const callback of callbacks) callback();
    return callbacks.length;
  }

  function runQueuedCallbacksSameTick(): number {
    const callbacks = ticks.splice(0);
    for (const callback of callbacks) callback();
    return callbacks.length;
  }

  function makeWritableDimension() {
    const blocks = new Map<string, MockPermutation>();
    let fillCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks(volume: MockBlockVolume, permutation: MockPermutation) {
        fillCalls++;
        for (let x = volume.from.x; x <= volume.to.x; x++) {
          for (let y = volume.from.y; y <= volume.to.y; y++) {
            for (let z = volume.from.z; z <= volume.to.z; z++) {
              blocks.set(
                coordinateKey({ x, y, z }),
                new MockPermutation(permutation.type.id, permutation.getAllStates()),
              );
            }
          }
        }
        return { getCapacity: () => volume.getCapacity() };
      },
      getBlock(location: { x: number; y: number; z: number }) {
        const permutation = blocks.get(coordinateKey(location));
        return permutation ? { permutation } : undefined;
      },
    };
    return {
      dimension,
      blocks,
      get fillCalls() {
        return fillCalls;
      },
    };
  }

  async function settle(job: ReturnType<typeof adapter.startBuild>) {
    let settled = false;
    let result: Awaited<typeof job.done> | undefined;
    let error: unknown;
    const done = job.done.then(
      (value) => {
        settled = true;
        result = value;
      },
      (reason: unknown) => {
        settled = true;
        error = reason;
      },
    );
    for (let tick = 0; tick < 500 && !settled; tick++) {
      const callback = ticks.shift();
      if (callback) {
        currentTick++;
        callback();
      } else await new Promise((resolveTick) => setImmediate(resolveTick));
      await Promise.resolve();
    }
    await done;
    if (!settled) throw new Error(`Job did not settle in scenario ${scenario}`);
    return { result, error };
  }

  function twoCellDefinition() {
    return runtime.defineBuilding({
      id: `adapter-${scenario}`,
      name: `Adapter ${scenario}`,
      bounds: { min: [0, 0, 0], max: [2, 1, 1] },
      build() {
        const world = new runtime.Structure();
        world.fill({ min: [0, 0, 0], max: [2, 1, 1] }, runtime.block('stone'));
        return world;
      },
    });
  }

  if (scenario === 'missing-write') {
    const blocks = new Map<string, MockPermutation>();
    let fillCalls = 0;
    let readCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks(volume: MockBlockVolume, permutation: MockPermutation) {
        fillCalls++;
        for (let x = volume.from.x; x <= volume.to.x; x++) {
          for (let y = volume.from.y; y <= volume.to.y; y++) {
            for (let z = volume.from.z; z <= volume.to.z; z++) {
              // Silently drop x=1 while still claiming the full volume was placed.
              if (x === 1) continue;
              blocks.set(
                coordinateKey({ x, y, z }),
                new MockPermutation(permutation.type.id, permutation.getAllStates()),
              );
            }
          }
        }
        return { getCapacity: () => volume.getCapacity() };
      },
      getBlock(location: { x: number; y: number; z: number }) {
        readCalls++;
        const permutation = blocks.get(coordinateKey(location));
        return permutation ? { permutation } : undefined;
      },
    };
    const job = adapter.startBuild(twoCellDefinition(), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
      limits: { blocksPerTick: 16, callsPerTick: 4 },
    });
    const { result, error } = await settle(job);
    assert.equal(result, undefined);
    assert.ok(error instanceof adapter.BuildError);
    assert.equal(error.code, 'WRITE_FAILED');
    assert.match(error.reason, /left 1 of 2 blocks unwritten/);
    assert.match(error.reason, /first mismatch at 1,0,0/);
    assert.equal(fillCalls, 1);
    assert.ok(readCalls >= 2, 'adapter should read every filled cell back');
  } else if (scenario === 'unloaded-retry') {
    const blocks = new Map<string, MockPermutation>();
    let attempts = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks(volume: MockBlockVolume, permutation: MockPermutation) {
        attempts++;
        if (attempts <= 2) throw new MockUnloadedChunksError('test unloaded chunks');
        for (let x = volume.from.x; x <= volume.to.x; x++) {
          for (let y = volume.from.y; y <= volume.to.y; y++) {
            for (let z = volume.from.z; z <= volume.to.z; z++) {
              blocks.set(
                coordinateKey({ x, y, z }),
                new MockPermutation(permutation.type.id, permutation.getAllStates()),
              );
            }
          }
        }
        return { getCapacity: () => volume.getCapacity() };
      },
      getBlock(location: { x: number; y: number; z: number }) {
        const permutation = blocks.get(coordinateKey(location));
        return permutation ? { permutation } : undefined;
      },
    };
    const job = adapter.startBuild(twoCellDefinition(), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
      limits: { blocksPerTick: 16, callsPerTick: 4, maxChunkRetries: 2 },
    });
    const { result, error } = await settle(job);
    assert.equal(error, undefined);
    assert.ok(result);
    assert.equal(result.stats.retries, 2);
    assert.equal(result.stats.fillCalls, 3);
    assert.equal(result.stats.blocksWritten, 2);
    assert.equal(attempts, 3);
    assert.equal(blocks.size, 2);
  } else if (scenario === 'unloaded-exhausted') {
    let attempts = 0;
    let fillCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks() {
        attempts++;
        throw new MockLocationInUnloadedChunkError('test location unloaded');
      },
      getBlock() {
        fillCalls++;
        return undefined;
      },
    };
    const job = adapter.startBuild(twoCellDefinition(), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
      limits: { blocksPerTick: 16, callsPerTick: 4, maxChunkRetries: 1 },
    });
    const { result, error } = await settle(job);
    assert.equal(result, undefined);
    assert.ok(error instanceof adapter.BuildError);
    assert.equal(error.code, 'UNLOADED');
    assert.match(error.reason, /remained unloaded after 1 retries/);
    assert.equal(error.stats.retries, 1);
    assert.equal(error.stats.blocksWritten, 0);
    assert.equal(attempts, 2);
    assert.equal(fillCalls, 0, 'unloaded fill should never reach readback');
  } else if (scenario === 'invalid-state-dropped-key') {
    resolveImpl = (name) => new MockPermutation(name, {});
    let fillCalls = 0;
    let readCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks() {
        fillCalls++;
        return { getCapacity: () => 1 };
      },
      getBlock() {
        readCalls++;
        return undefined;
      },
    };
    const definition = runtime.defineBuilding({
      id: 'adapter-invalid-state-dropped-key',
      name: 'Adapter dropped key',
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      build() {
        const world = new runtime.Structure();
        world.set(0, 0, 0, runtime.block('stone', { definitely_invalid_state: true }));
        return world;
      },
    });
    const job = adapter.startBuild(definition, {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
    });
    const { result, error } = await settle(job);
    assert.equal(result, undefined);
    assert.ok(error instanceof adapter.BuildError);
    assert.equal(error.code, 'INVALID');
    assert.match(error.reason, /without requested state definitely_invalid_state/);
    assert.equal(error.stats.blocksWritten, 0);
    assert.equal(error.stats.fillCalls, 0);
    assert.equal(fillCalls, 0);
    assert.equal(readCalls, 0);
    assert.equal(resolveCalls.length, 1);
  } else if (scenario === 'invalid-state-mismatch') {
    resolveImpl = (name) => new MockPermutation(name, { facing_direction: 'north' });
    let fillCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks() {
        fillCalls++;
        return { getCapacity: () => 1 };
      },
      getBlock() {
        return undefined;
      },
    };
    const definition = runtime.defineBuilding({
      id: 'adapter-invalid-state-mismatch',
      name: 'Adapter mismatched value',
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      build() {
        const world = new runtime.Structure();
        world.set(0, 0, 0, runtime.block('stone', { facing_direction: 'south' }));
        return world;
      },
    });
    const job = adapter.startBuild(definition, {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
    });
    const { result, error } = await settle(job);
    assert.equal(result, undefined);
    assert.ok(error instanceof adapter.BuildError);
    assert.equal(error.code, 'INVALID');
    assert.match(error.reason, /resolved facing_direction=north, expected south/);
    assert.equal(error.stats.blocksWritten, 0);
    assert.equal(fillCalls, 0);
    assert.equal(resolveCalls.length, 1);
    assert.deepEqual(resolveCalls[0]?.states, { facing_direction: 'south' });
  } else if (scenario === 'non-finite-state') {
    let fillCalls = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks() {
        fillCalls++;
        return { getCapacity: () => 1 };
      },
      getBlock() {
        return undefined;
      },
    };
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const definition = runtime.defineBuilding({
        id: 'adapter-non-finite-state',
        name: 'Adapter non-finite state',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        build() {
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          (world.palette as unknown as unknown[])[1] = {
            name: 'minecraft:stone',
            states: { level: value },
          };
          return world;
        },
      });
      const job = adapter.startBuild(definition, {
        dimension: dimension as never,
        origin: { x: 0, y: 0, z: 0 },
        allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
      });
      const { result, error } = await settle(job);
      assert.equal(result, undefined);
      assert.ok(error instanceof adapter.BuildError);
      assert.equal(error.code, 'INVALID');
      assert.match(error.reason, /must be a finite number/);
      assert.equal(error.stats.blocksWritten, 0);
    }
    assert.equal(resolveCalls.length, 0, 'non-finite states must be rejected before resolve');
    assert.equal(fillCalls, 0);
  } else if (scenario === 'scheduler-fairness') {
    const { dimension, blocks } = makeWritableDimension();
    const stepped = (id: string) =>
      runtime.defineSteppedBuilding({
        id,
        name: id,
        bounds: { min: [0, 0, 0], max: [2, 2, 1] },
        *buildSteps() {
          yield;
          yield;
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          world.set(1, 0, 0, runtime.block('stone'));
          return { model: world, anchors: { exit: [0, 1, 0] } };
        },
      });
    const limits = { stepsPerTick: 1, blocksPerTick: 1, callsPerTick: 1 };
    const jobA = adapter.startBuild(stepped('scheduler-fair-a'), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [3, 2, 2] },
      limits,
    });
    const jobB = adapter.startBuild(stepped('scheduler-fair-b'), {
      dimension: dimension as never,
      origin: { x: 4, y: 0, z: 0 },
      allowedBounds: { min: [4, 0, 0], max: [7, 2, 2] },
      limits,
    });
    assert.equal(ticks.length, 1, 'both jobs must share one scheduled pump');

    let settledA = false;
    let settledB = false;
    const outcomeA = jobA.done.then(
      (value) => {
        settledA = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settledA = true;
        return { ok: false as const, error };
      },
    );
    const outcomeB = jobB.done.then(
      (value) => {
        settledB = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settledB = true;
        return { ok: false as const, error };
      },
    );

    const sequence: string[] = [];
    for (let tick = 0; tick < 50 && !(settledA && settledB); tick++) {
      const beforeA = { ...jobA.progress };
      const beforeB = { ...jobB.progress };
      runRealTick();
      await Promise.resolve();
      const changedA =
        beforeA.phase !== jobA.progress.phase ||
        beforeA.blocksWritten !== jobA.progress.blocksWritten ||
        beforeA.generationSteps !== jobA.progress.generationSteps ||
        beforeA.totalBlocks !== jobA.progress.totalBlocks;
      const changedB =
        beforeB.phase !== jobB.progress.phase ||
        beforeB.blocksWritten !== jobB.progress.blocksWritten ||
        beforeB.generationSteps !== jobB.progress.generationSteps ||
        beforeB.totalBlocks !== jobB.progress.totalBlocks;
      assert.ok(!(changedA && changedB), 'one real tick must run at most one active job slice');
      const generationDelta =
        jobA.progress.generationSteps - beforeA.generationSteps + (jobB.progress.generationSteps - beforeB.generationSteps);
      const blocksDelta =
        jobA.progress.blocksWritten - beforeA.blocksWritten + (jobB.progress.blocksWritten - beforeB.blocksWritten);
      assert.ok(generationDelta <= 1, `shared generation budget exceeded: ${generationDelta}`);
      assert.ok(blocksDelta <= 1, `shared blocks budget exceeded: ${blocksDelta}`);
      if (changedA) sequence.push('A');
      if (changedB) sequence.push('B');
    }
    assert.equal(settledA && settledB, true, 'both jobs should finish');
    const resultA = await outcomeA;
    const resultB = await outcomeB;
    assert.ok(resultA.ok && resultB.ok);
    assert.deepEqual(sequence, ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']);
    assert.deepEqual(resultA.value.anchors, { exit: { x: 0, y: 1, z: 0 } });
    assert.deepEqual(resultB.value.anchors, { exit: { x: 4, y: 1, z: 0 } });
    assert.deepEqual(resultA.value.stats, { blocksWritten: 2, fillCalls: 2, retries: 0, ticks: 4 });
    assert.deepEqual(resultB.value.stats, { blocksWritten: 2, fillCalls: 2, retries: 0, ticks: 4 });
    assert.equal(blocks.size, 4);
  } else if (scenario === 'scheduler-cancel-skip') {
    const { dimension } = makeWritableDimension();
    let bEntered = 0;
    const stepped = (id: string, onEnter?: () => void) =>
      runtime.defineSteppedBuilding({
        id,
        name: id,
        bounds: { min: [0, 0, 0], max: [2, 2, 1] },
        *buildSteps() {
          onEnter?.();
          for (let i = 0; i < 4; i++) yield;
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          return { model: world, anchors: {} };
        },
      });
    const limits = { stepsPerTick: 1 };
    const jobA = adapter.startBuild(stepped('scheduler-skip-a'), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [2, 2, 2] },
      limits,
    });
    const jobB = adapter.startBuild(
      stepped('scheduler-skip-b', () => {
        bEntered++;
      }),
      {
        dimension: dimension as never,
        origin: { x: 4, y: 0, z: 0 },
        allowedBounds: { min: [4, 0, 0], max: [6, 2, 2] },
        limits,
      },
    );
    const jobC = adapter.startBuild(stepped('scheduler-skip-c'), {
      dimension: dimension as never,
      origin: { x: 8, y: 0, z: 0 },
      allowedBounds: { min: [8, 0, 0], max: [10, 2, 2] },
      limits,
    });
    const outcomeB = jobB.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    jobB.cancel();
    const canceledB = await outcomeB;
    assert.equal(canceledB.ok, false);
    assert.ok(!canceledB.ok && canceledB.error instanceof adapter.BuildError);
    assert.equal(!canceledB.ok && canceledB.error.code, 'CANCELLED');
    assert.equal(ticks.length, 1);

    let settledA = false;
    let settledC = false;
    const outcomeA = jobA.done.then(
      (value) => {
        settledA = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settledA = true;
        return { ok: false as const, error };
      },
    );
    const outcomeC = jobC.done.then(
      (value) => {
        settledC = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settledC = true;
        return { ok: false as const, error };
      },
    );
    runRealTick();
    assert.equal(jobA.progress.generationSteps, 1);
    assert.equal(jobB.progress.generationSteps, 0);
    assert.equal(jobC.progress.generationSteps, 0);
    runRealTick();
    assert.equal(jobA.progress.generationSteps, 1);
    assert.equal(jobC.progress.generationSteps, 1, 'canceled B entry must be skipped in the same tick');
    assert.equal(bEntered, 0);
    for (let tick = 0; tick < 50 && !(settledA && settledC); tick++) {
      runRealTick();
      await Promise.resolve();
    }
    assert.equal(settledA && settledC, true);
    assert.ok((await outcomeA).ok);
    assert.ok((await outcomeC).ok);
  } else if (scenario === 'shared-step-cap') {
    const { dimension } = makeWritableDimension();
    const definition = runtime.defineSteppedBuilding({
      id: 'shared-step-cap',
      name: 'Shared Step Cap',
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      *buildSteps() {
        for (let i = 0; i < 40; i++) yield;
        return { model: new runtime.Structure(), anchors: {} };
      },
    });
    const job = adapter.startBuild(definition, {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [2, 2, 2] },
      limits: { stepsPerTick: 1000, callsPerTick: 1000, blocksPerTick: 100000, maxSteps: 100000 },
    });
    assert.equal(ticks.length, 1);
    const outcome = job.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    runRealTick();
    assert.equal(job.progress.generationSteps, 32, 'real adapter caps stepsPerTick at 32');
    assert.equal(job.progress.phase, 'generating');
    assert.equal(ticks.length, 1);
    job.cancel();
    const canceled = await outcome;
    assert.equal(canceled.ok, false);
    assert.ok(!canceled.ok && canceled.error instanceof adapter.BuildError);
    assert.equal(!canceled.ok && canceled.error.code, 'CANCELLED');
    while (ticks.length) runRealTick();
  } else if (scenario === 'shared-call-cap') {
    const { dimension } = makeWritableDimension();
    const world = new runtime.Structure();
    for (let z = 0; z < 100; z++) world.set(0, 0, z, runtime.block('stone'));
    const definition = runtime.defineBuilding({
      id: 'shared-call-cap',
      name: 'Shared Call Cap',
      bounds: { min: [0, 0, 0], max: [1, 1, 100] },
      build: () => world,
    });
    const job = adapter.startBuild(definition, {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 1, 100] },
      limits: { callsPerTick: 1000, blocksPerTick: 100000, stepsPerTick: 1000 },
    });
    const outcome = job.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    runRealTick();
    assert.equal(job.progress.phase, 'writing');
    assert.equal(job.progress.blocksWritten, 64, 'real adapter caps callsPerTick at 64');
    assert.equal(job.progress.generationSteps, 1);
    assert.equal(ticks.length, 1);
    runRealTick();
    const result = await outcome;
    assert.ok(result.ok, 'job should finish after second slice');
    if (result.ok) {
      assert.deepEqual(result.value.stats, { blocksWritten: 100, fillCalls: 100, retries: 0, ticks: 2 });
    }
    assert.equal(ticks.length, 0);
  } else if (scenario === 'scheduler-run-failure') {
    const { dimension, blocks } = makeWritableDimension();
    let bFinalized = 0;
    const jobA = adapter.startBuild(
      runtime.defineSteppedBuilding({
        id: 'scheduler-fail-a',
        name: 'Scheduler Fail A',
        bounds: { min: [0, 0, 0], max: [2, 2, 1] },
        *buildSteps() {
          yield;
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          return { model: world, anchors: {} };
        },
      }),
      {
        dimension: dimension as never,
        origin: { x: 0, y: 0, z: 0 },
        allowedBounds: { min: [0, 0, 0], max: [2, 2, 2] },
        limits: { stepsPerTick: 1 },
      },
    );
    const jobB = adapter.startBuild(
      runtime.defineSteppedBuilding({
        id: 'scheduler-fail-b',
        name: 'Scheduler Fail B',
        bounds: { min: [0, 0, 0], max: [2, 2, 1] },
        *buildSteps() {
          try {
            yield;
            yield;
            const world = new runtime.Structure();
            world.set(0, 0, 0, runtime.block('stone'));
            return { model: world, anchors: {} };
          } finally {
            bFinalized++;
          }
        },
      }),
      {
        dimension: dimension as never,
        origin: { x: 4, y: 0, z: 0 },
        allowedBounds: { min: [4, 0, 0], max: [6, 2, 2] },
        limits: { stepsPerTick: 1 },
      },
    );
    const outcomeA = jobA.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const outcomeB = jobB.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const scheduleError = new Error('schedule boom');
    runFailure = (callIndex) => (callIndex === 4 ? scheduleError : undefined);
    assert.equal(ticks.length, 1);

    // tick 1: A starts and yields; tick 2: B starts and yields;
    // tick 3: A completes, then scheduling B's next slice fails.
    runRealTick();
    assert.equal(jobA.progress.generationSteps, 1);
    assert.equal(jobB.progress.generationSteps, 0);
    runRealTick();
    assert.equal(jobA.progress.generationSteps, 1);
    assert.equal(jobB.progress.generationSteps, 1);
    runRealTick();

    const resultA = await outcomeA;
    const resultB = await outcomeB;
    assert.ok(resultA.ok);
    assert.equal(resultB.ok, false);
    assert.ok(!resultB.ok && resultB.error instanceof adapter.BuildError);
    if (!resultB.ok && resultB.error instanceof adapter.BuildError) {
      assert.equal(resultB.error.code, 'WRITE_FAILED');
      assert.match(resultB.error.reason, /Scheduling next tick failed: schedule boom/);
      assert.equal(resultB.error.cause, scheduleError);
      assert.equal(resultB.error.phase, 'generating');
    }
    assert.equal(resultB.ok, false);
    assert.equal(jobB.progress.phase, 'failed');
    assert.equal(jobB.progress.blocksWritten, 0);
    assert.equal(jobB.progress.generationSteps, 1);
    assert.equal(bFinalized, 1, 'queued job generator must be cleaned up on schedule failure');
    assert.equal(ticks.length, 0, 'failed scheduling must not leave a stale pump queued');
    assert.equal(blocks.has('4,0,0'), false, 'failed queued job must not write');
    assert.equal(blocks.has('0,0,0'), true, 'first job should have completed');

    // Later jobs can schedule and complete after the failure.
    runFailure = undefined;
    const jobC = adapter.startBuild(
      runtime.defineBuilding({
        id: 'scheduler-fail-c',
        name: 'Scheduler Fail C',
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        build() {
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          return world;
        },
      }),
      {
        dimension: dimension as never,
        origin: { x: 8, y: 0, z: 0 },
        allowedBounds: { min: [8, 0, 0], max: [9, 2, 2] },
        limits: { stepsPerTick: 1 },
      },
    );
    const outcomeC = jobC.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    assert.equal(ticks.length, 1);
    runRealTick();
    const resultC = await outcomeC;
    assert.ok(resultC.ok);
    assert.equal(blocks.has('8,0,0'), true);
    assert.equal(ticks.length, 0);
  } else if (scenario === 'same-tick-guard') {
    const { dimension, blocks } = makeWritableDimension();
    const makeSync = (id: string) =>
      runtime.defineBuilding({
        id,
        name: id,
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        build() {
          const world = new runtime.Structure();
          world.set(0, 0, 0, runtime.block('stone'));
          return world;
        },
      });
    const jobA = adapter.startBuild(makeSync('same-tick-a'), {
      dimension: dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [1, 2, 2] },
      limits: { stepsPerTick: 1 },
    });
    const outcomeA = jobA.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    runRealTick();
    const resultA = await outcomeA;
    assert.ok(resultA.ok);
    assert.equal(blocks.has('0,0,0'), true);
    assert.equal(currentTick, 1);

    // Start a new job later in the same world tick after the previous pump ran.
    const jobB = adapter.startBuild(makeSync('same-tick-b'), {
      dimension: dimension as never,
      origin: { x: 4, y: 0, z: 0 },
      allowedBounds: { min: [4, 0, 0], max: [5, 2, 2] },
      limits: { stepsPerTick: 1 },
    });
    const outcomeB = jobB.done.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    assert.equal(ticks.length, 1);
    // If BDS dispatches that system.run callback in the same currentTick, the
    // guard must defer it instead of running a second slice in this tick.
    assert.equal(runQueuedCallbacksSameTick(), 1);
    assert.equal(currentTick, 1);
    assert.equal(jobB.progress.generationSteps, 0);
    assert.equal(jobB.progress.phase, 'validating');
    assert.equal(blocks.has('4,0,0'), false);
    assert.equal(ticks.length, 1, 'same-tick pump must re-queue for the next tick');

    runRealTick();
    const resultB = await outcomeB;
    assert.ok(resultB.ok);
    assert.equal(blocks.has('4,0,0'), true);
    assert.equal(currentTick, 2);
    assert.equal(ticks.length, 0);
  } else {
    throw new Error(`Unknown adapter scenario: ${scenario}`);
  }

  console.log(`adapter-child-ok:${scenario}`);
}

const childScenario = process.env.BEWRIGHT_ADAPTER_CHILD_CASE;

if (childScenario) {
  await runChild(childScenario);
} else {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const testFile = fileURLToPath(import.meta.url);

  function runScenario(scenario: string): void {
    const result = spawnSync(process.execPath, ['--conditions=bewright-src', testFile], {
      cwd: repoRoot,
      env: { ...process.env, BEWRIGHT_ADAPTER_CHILD_CASE: scenario },
      encoding: 'utf8',
    });
    assert.equal(
      result.status,
      0,
      `adapter child scenario "${scenario}" failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
    assert.match(result.stdout, new RegExp(`adapter-child-ok:${scenario}`));
  }

  test('bedrock adapter rejects silently missed fill cells', () => {
    runScenario('missing-write');
  });

  test('bedrock adapter retries unloaded chunk errors and succeeds', () => {
    runScenario('unloaded-retry');
  });

  test('bedrock adapter reports UNLOADED after exhausting chunk retries', () => {
    runScenario('unloaded-exhausted');
  });

  test('bedrock adapter rejects state keys silently dropped by native resolution with zero writes', () => {
    runScenario('invalid-state-dropped-key');
  });

  test('bedrock adapter rejects mismatched resolved state values with zero writes', () => {
    runScenario('invalid-state-mismatch');
  });

  test('bedrock adapter rejects non-finite numeric states with zero writes', () => {
    runScenario('non-finite-state');
  });

  test('real adapter runs one FIFO job slice per tick with shared budgets', () => {
    runScenario('scheduler-fairness');
  });

  test('real adapter skips canceled scheduler entries without blocking other jobs', () => {
    runScenario('scheduler-cancel-skip');
  });

  test('real adapter caps high step and call limits per slice while preserving lower limits', () => {
    runScenario('shared-step-cap');
    runScenario('shared-call-cap');
  });

  test('real adapter rejects queued jobs with WRITE_FAILED when next scheduling fails and allows new jobs', () => {
    runScenario('scheduler-run-failure');
  });

  test('real adapter does not run a second slice in the same world tick', () => {
    runScenario('same-tick-guard');
  });
}
