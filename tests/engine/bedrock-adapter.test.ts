import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilePlacementPlan, type PlacementPlan } from '@bewright/core';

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

  class MockListBlockVolume {
    constructor(readonly locations: Array<{ x: number; y: number; z: number }>) {}

    getCapacity(): number {
      return this.locations.length;
    }
  }

  type MockVolume = MockBlockVolume | MockListBlockVolume;

  function volumeLocations(volume: MockVolume): Array<{ x: number; y: number; z: number }> {
    if (volume instanceof MockListBlockVolume) return volume.locations;
    const locations: Array<{ x: number; y: number; z: number }> = [];
    for (
      let x = Math.min(volume.from.x, volume.to.x);
      x <= Math.max(volume.from.x, volume.to.x);
      x++
    )
      for (
        let y = Math.min(volume.from.y, volume.to.y);
        y <= Math.max(volume.from.y, volume.to.y);
        y++
      )
        for (
          let z = Math.min(volume.from.z, volume.to.z);
          z <= Math.max(volume.from.z, volume.to.z);
          z++
        )
          locations.push({ x, y, z });
    return locations;
  }

  function sameMockPermutation(actual: MockPermutation, expected: MockPermutation): boolean {
    if (actual.type.id !== expected.type.id) return false;
    const actualStates = actual.getAllStates();
    const expectedStates = expected.getAllStates();
    const keys = Object.keys(expectedStates);
    return (
      Object.keys(actualStates).length === keys.length &&
      keys.every((key) => Object.hasOwn(actualStates, key) && actualStates[key] === expectedStates[key])
    );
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

  const includeListBlockVolume =
    process.env.BEWRIGHT_ADAPTER_CHILD_CASE !== 'placement-hybrid-no-list';
  mock.module('@minecraft/server', () => ({
    BlockPermutation: {
      resolve(name: string, states: Record<string, unknown> = {}) {
        resolveCalls.push({ name, states: { ...states } });
        return resolveImpl(name, states);
      },
    },
    BlockVolume: MockBlockVolume,
    ...(includeListBlockVolume ? { ListBlockVolume: MockListBlockVolume } : {}),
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

  function makeWritableDimension(options: { containsBlock?: boolean } = {}) {
    const blocks = new Map<string, MockPermutation>();
    const reads: string[] = [];
    const containsFilters: unknown[] = [];
    let fillCalls = 0;
    let listBlockVolumeCalls = 0;
    let listBlockVolumeCells = 0;
    const dimension = {
      heightRange: { min: -64, max: 320 },
      fillBlocks(volume: MockVolume, permutation: MockPermutation) {
        fillCalls++;
        if (volume instanceof MockListBlockVolume) {
          listBlockVolumeCalls++;
          listBlockVolumeCells += volume.locations.length;
        }
        for (const location of volumeLocations(volume)) {
          blocks.set(
            coordinateKey(location),
            new MockPermutation(permutation.type.id, permutation.getAllStates()),
          );
        }
        return { getCapacity: () => volume.getCapacity() };
      },
      getBlock(location: { x: number; y: number; z: number }) {
        reads.push(coordinateKey(location));
        const permutation = blocks.get(coordinateKey(location));
        return permutation ? { permutation } : undefined;
      },
      ...(options.containsBlock === false
        ? {}
        : {
            containsBlock(
              volume: MockVolume,
              filter?: { excludePermutations?: MockPermutation[] },
            ) {
              containsFilters.push(filter);
              const exclude = filter?.excludePermutations ?? [];
              for (const location of volumeLocations(volume)) {
                const actual = blocks.get(coordinateKey(location));
                if (!actual) return true;
                if (!exclude.some((expected) => sameMockPermutation(actual, expected))) return true;
              }
              return false;
            },
          }),
    };
    return {
      dimension,
      blocks,
      reads,
      containsFilters,
      get fillCalls() {
        return fillCalls;
      },
      get listBlockVolumeCalls() {
        return listBlockVolumeCalls;
      },
      get listBlockVolumeCells() {
        return listBlockVolumeCells;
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
    const expectedStats = {
      blocksWritten: 2,
      fillCalls: 2,
      retries: 0,
      ticks: 4,
      mergedBoxes: 1,
      verification: { requested: 'full', applied: 'full', checkedCells: 2, failedCells: 0 },
    };
    assert.deepEqual(resultA.value.stats, expectedStats);
    assert.deepEqual(resultB.value.stats, expectedStats);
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
    for (let z = 0; z < 100; z++)
      world.set(0, 0, z, runtime.block(z % 2 === 0 ? 'stone' : 'dirt'));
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
      assert.deepEqual(result.value.stats, {
        blocksWritten: 100,
        fillCalls: 100,
        retries: 0,
        ticks: 2,
        mergedBoxes: 100,
        verification: { requested: 'full', applied: 'full', checkedCells: 100, failedCells: 0 },
      });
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
  } else if (scenario === 'verification-modes') {
    const makeDefinition = (id: string, size: [number, number, number]) => {
      const world = new runtime.Structure();
      world.fill({ min: [0, 0, 0], max: size }, runtime.block('stone'));
      return runtime.defineBuilding({
        id,
        name: id,
        bounds: { min: [0, 0, 0], max: size },
        build: () => world,
      });
    };
    const run = async (
      id: string,
      size: [number, number, number],
      options: { verification?: 'full' | 'sample' | 'auto' | 'none'; dimension?: unknown } = {},
    ) => {
      const writable = makeWritableDimension();
      const dimension = options.dimension ?? writable.dimension;
      const job = adapter.startBuild(makeDefinition(id, size), {
        dimension: dimension as never,
        origin: { x: 0, y: 0, z: 0 },
        allowedBounds: { min: [0, 0, 0], max: size },
        ...(options.verification === undefined ? {} : { verification: options.verification }),
      });
      const outcome = await settle(job);
      return {
        ...outcome,
        fillCalls: writable.fillCalls,
        reads: writable.reads,
        containsCalls: writable.containsFilters.length,
      };
    };

    const small: [number, number, number] = [8, 8, 8];
    const defaultRun = await run('verify-default', small);
    assert.equal(defaultRun.error, undefined);
    assert.ok(defaultRun.result);
    assert.equal(defaultRun.fillCalls, 1);
    assert.equal(defaultRun.containsCalls, 1, 'full verification should prefer native containsBlock');
    assert.equal(defaultRun.reads.length, 0, 'native containsBlock success needs no per-cell reads');
    assert.equal(defaultRun.result.stats.blocksWritten, 512);
    assert.deepEqual(defaultRun.result.stats.verification, {
      requested: 'full',
      applied: 'full',
      checkedCells: 512,
      failedCells: 0,
    });

    const noNativeWritable = makeWritableDimension({ containsBlock: false });
    const noNativeJob = adapter.startBuild(makeDefinition('verify-no-native', small), {
      dimension: noNativeWritable.dimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: small },
      verification: 'full',
    });
    const noNative = await settle(noNativeJob);
    assert.equal(noNative.error, undefined);
    assert.ok(noNative.result);
    assert.equal(noNativeWritable.containsFilters.length, 0);
    assert.equal(noNativeWritable.reads.length, 512, 'missing containsBlock falls back per cell');
    assert.equal(noNative.result.stats.verification?.checkedCells, 512);
    assert.equal(noNative.result.stats.verification?.failedCells, 0);

    const sampleRun = await run('verify-sample', small, { verification: 'sample' });
    assert.equal(sampleRun.error, undefined);
    assert.ok(sampleRun.result);
    assert.equal(sampleRun.fillCalls, 1);
    assert.equal(sampleRun.containsCalls, 0, 'sample verification stays per-cell sampling');
    assert.ok(sampleRun.reads.length > 0 && sampleRun.reads.length < 512);
    assert.equal(sampleRun.result.stats.verification?.checkedCells, sampleRun.reads.length);
    assert.deepEqual(sampleRun.result.stats.verification, {
      requested: 'sample',
      applied: 'sample',
      checkedCells: sampleRun.reads.length,
      failedCells: 0,
    });
    assert.ok(sampleRun.reads.includes('0,0,0'));
    assert.ok(sampleRun.reads.includes('7,7,7'));
    assert.ok(sampleRun.reads.includes('3,3,3'));
    const sampleRepeat = await run('verify-sample', small, { verification: 'sample' });
    assert.deepEqual(sampleRepeat.reads, sampleRun.reads, 'sample points must be deterministic');

    const noneRun = await run('verify-none', small, { verification: 'none' });
    assert.equal(noneRun.error, undefined);
    assert.ok(noneRun.result);
    assert.equal(noneRun.fillCalls, 1);
    assert.equal(noneRun.reads.length, 0);
    assert.equal(noneRun.containsCalls, 0);
    assert.deepEqual(noneRun.result.stats.verification, {
      requested: 'none',
      applied: 'none',
      checkedCells: 0,
      failedCells: 0,
    });

    const autoSmall = await run('verify-auto-small', small, { verification: 'auto' });
    assert.equal(autoSmall.error, undefined);
    assert.ok(autoSmall.result);
    assert.equal(autoSmall.containsCalls, 1);
    assert.equal(autoSmall.reads.length, 0);
    assert.deepEqual(autoSmall.result.stats.verification, {
      requested: 'auto',
      applied: 'full',
      checkedCells: 512,
      failedCells: 0,
    });

    const large: [number, number, number] = [17, 16, 16];
    const autoLarge = await run('verify-auto-large', large, { verification: 'auto' });
    assert.equal(autoLarge.error, undefined);
    assert.ok(autoLarge.result);
    assert.equal(autoLarge.result.stats.blocksWritten, 4352);
    assert.equal(autoLarge.fillCalls, 2);
    assert.equal(autoLarge.containsCalls, 0);
    assert.equal(autoLarge.result.stats.mergedBoxes, 2);
    assert.equal(autoLarge.result.stats.verification?.requested, 'auto');
    assert.equal(autoLarge.result.stats.verification?.applied, 'sample');
    assert.ok(autoLarge.reads.length > 0 && autoLarge.reads.length < 4352);
    assert.equal(autoLarge.result.stats.verification?.checkedCells, autoLarge.reads.length);

    const fullMismatchBase = makeWritableDimension();
    const fullMismatchDimension = {
      heightRange: fullMismatchBase.dimension.heightRange,
      fillBlocks(volume: MockVolume, permutation: MockPermutation) {
        const placed = fullMismatchBase.dimension.fillBlocks(volume, permutation);
        fullMismatchBase.blocks.delete('0,0,0');
        return placed;
      },
      getBlock(location: { x: number; y: number; z: number }) {
        return fullMismatchBase.dimension.getBlock(location);
      },
      containsBlock(volume: MockVolume, filter: unknown) {
        return fullMismatchBase.dimension.containsBlock!(volume, filter as never);
      },
    };
    const fullMismatchJob = adapter.startBuild(makeDefinition('verify-full-mismatch', small), {
      dimension: fullMismatchDimension as never,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: small },
      verification: 'full',
    });
    const fullMismatch = await settle(fullMismatchJob);
    assert.equal(fullMismatch.result, undefined);
    assert.ok(fullMismatch.error instanceof adapter.BuildError);
    assert.equal(fullMismatch.error.code, 'WRITE_FAILED');
    assert.match(fullMismatch.error.reason, /left 1 of 512 blocks unwritten/);
    assert.match(fullMismatch.error.reason, /first mismatch at 0,0,0/);
    assert.equal(fullMismatchBase.containsFilters.length, 1);
    assert.equal(fullMismatchBase.reads.length, 512, 'native mismatch localizes by reading all cells');
    assert.equal(fullMismatchBase.fillCalls, 1);
    assert.equal(fullMismatch.error.stats.fillCalls, 1);
    assert.equal(fullMismatch.error.stats.blocksWritten, 0);
    assert.equal(fullMismatch.error.stats.verification?.checkedCells, 512);
    assert.equal(fullMismatch.error.stats.verification?.failedCells, 1);

    const mismatchBase = makeWritableDimension();
    const mismatchDimension = {
      heightRange: mismatchBase.dimension.heightRange,
      fillBlocks(volume: MockBlockVolume, permutation: MockPermutation) {
        const placed = mismatchBase.dimension.fillBlocks(volume, permutation);
        mismatchBase.blocks.delete('0,0,0');
        return placed;
      },
      getBlock(location: { x: number; y: number; z: number }) {
        return mismatchBase.dimension.getBlock(location);
      },
    };
    const mismatch = await run('verify-sample-mismatch', small, {
      verification: 'sample',
      dimension: mismatchDimension,
    });
    assert.equal(mismatch.result, undefined);
    assert.ok(mismatch.error instanceof adapter.BuildError);
    assert.equal(mismatch.error.code, 'WRITE_FAILED');
    assert.match(mismatch.error.reason, /sample verification found 1 of \d+ sampled blocks mismatched/);
    assert.match(mismatch.error.reason, /first mismatch at 0,0,0/);
    assert.equal(mismatch.error.stats.blocksWritten, 0);
    assert.equal(mismatch.error.stats.fillCalls, 1);
    assert.equal(mismatch.error.stats.verification?.requested, 'sample');
    assert.equal(mismatch.error.stats.verification?.applied, 'sample');
    assert.equal(mismatch.error.stats.verification?.failedCells, 1);
    assert.equal(mismatch.error.stats.verification?.checkedCells, mismatchBase.reads.length);
    assert.ok((mismatch.error.stats.verification?.checkedCells ?? 0) > 0);
  } else if (scenario === 'placement-plan') {
    const writable = makeWritableDimension();
    const world = new runtime.Structure();
    world.fill({ min: [0, 0, 0], max: [4, 2, 4] }, runtime.block('stone'));
    world.set(0, 0, 0, runtime.block('air'));
    world.set(1, 0, 0, null);
    const plan = compilePlacementPlan(world, { min: [0, 0, 0], max: [4, 2, 4] });
    const before = JSON.stringify(plan);
    const hooks: Array<{ bounds: unknown; stateName: string; blocksWritten: number }> = [];
    const job = adapter.startPlacement(plan, {
      dimension: writable.dimension as never,
      origin: { x: -2, y: 5, z: -1 },
      allowedBounds: { min: [-16, 0, -16], max: [16, 16, 16] },
      limits: { blocksPerTick: 8, callsPerTick: 2 },
      hooks: {
        onBoxWritten(record) {
          hooks.push({
            bounds: record.bounds,
            stateName: record.state.name,
            blocksWritten: record.blocksWritten,
          });
        },
      },
    });
    const { result, error } = await settle(job);
    assert.equal(error, undefined);
    assert.ok(result);
    assert.equal(JSON.stringify(plan), before);
    assert.equal(result.stats.blocksWritten, 31);
    assert.equal(result.stats.verification?.checkedCells, 31);
    assert.deepEqual(result.anchors, {});
    assert.deepEqual(result.bounds, { min: [-2, 5, -1], max: [2, 7, 3] });
    assert.equal(writable.blocks.get('-2,5,-1')?.type.id, 'minecraft:air');
    assert.equal(writable.blocks.has('-1,5,-1'), false, 'VOID must preserve the original cell');
    assert.equal(writable.blocks.get('-1,5,0')?.type.id, 'minecraft:stone');
    assert.ok(hooks.length > 0);
    assert.equal(hooks.at(-1)!.blocksWritten, 31);

    // Reuse the same plan at another origin without mutating it.
    const writable2 = makeWritableDimension();
    const secondJob = adapter.startPlacement(plan, {
      dimension: writable2.dimension as never,
      origin: { x: 10, y: -3, z: 20 },
      allowedBounds: { min: [0, -16, 0], max: [32, 16, 32] },
    });
    const second = await settle(secondJob);
    assert.equal(second.error, undefined);
    assert.ok(second.result);
    assert.equal(second.result.stats.blocksWritten, 31);
    assert.equal(writable2.blocks.get('10,-3,20')?.type.id, 'minecraft:air');
    assert.equal(writable2.blocks.has('11,-3,20'), false);
    assert.equal(JSON.stringify(plan), before);
  } else if (scenario === 'placement-hybrid' || scenario === 'placement-hybrid-no-list') {
    const plan: PlacementPlan = {
      version: 1,
      size: [32, 4, 8],
      palette: [
        { name: 'minecraft:stone', states: {} },
        { name: 'minecraft:air', states: {} },
        { name: 'minecraft:dirt', states: {} },
      ],
      fills: [
        [0, 0, 0, 1, 1, 1, 0],
        [2, 0, 0, 3, 1, 1, 0],
        [4, 0, 0, 5, 1, 1, 1],
        [6, 0, 0, 7, 1, 1, 0],
        [8, 0, 0, 12, 4, 4, 2],
        [16, 0, 0, 17, 1, 1, 0],
      ],
    };
    const expectedBounds = new Set(
      plan.fills.map(([x0, y0, z0, x1, y1, z1]) => `${x0},${y0},${z0}..${x1},${y1},${z1}`),
    );
    const runHybrid = async (options: { containsBlock?: boolean } = {}) => {
      const writable = makeWritableDimension(options);
      for (const gap of ['1,0,0', '0,0,1', '4,0,1'])
        writable.blocks.set(gap, new MockPermutation('minecraft:emerald_block', {}));
      const hooks: Array<{
        bounds: { min: [number, number, number]; max: [number, number, number] };
        stateName: string;
        blocks: number;
        blocksWritten: number;
        fillCalls: number;
      }> = [];
      const job = adapter.startPlacement(plan, {
        dimension: writable.dimension as never,
        origin: { x: 0, y: 0, z: 0 },
        allowedBounds: { min: [0, 0, 0], max: [32, 4, 8] },
        order: 'chunk',
        batchMode: 'hybrid',
        verification: 'full',
        hooks: {
          onBoxWritten(record) {
            hooks.push({
              bounds: record.bounds,
              stateName: record.state.name,
              blocks: record.blocks,
              blocksWritten: record.blocksWritten,
              fillCalls: record.fillCalls,
            });
          },
        },
      });
      const outcome = await settle(job);
      return { ...outcome, writable, hooks };
    };

    const primary = await runHybrid();
    assert.equal(primary.error, undefined);
    assert.ok(primary.result);
    const expectList = includeListBlockVolume;
    const expectedFillCalls = expectList ? 4 : 6;
    assert.equal(primary.writable.fillCalls, expectedFillCalls);
    assert.equal(primary.writable.listBlockVolumeCalls, expectList ? 1 : 0);
    assert.equal(primary.writable.listBlockVolumeCells, expectList ? 3 : 0);
    assert.equal(primary.result.stats.fillCalls, expectedFillCalls);
    assert.equal(primary.result.stats.mergedBoxes, 6);
    assert.equal(primary.result.stats.blocksWritten, 69);
    assert.equal(primary.result.stats.verification?.checkedCells, 69);
    assert.equal(primary.result.stats.verification?.failedCells, 0);
    assert.equal(primary.writable.containsFilters.length, expectedFillCalls);
    assert.equal(primary.writable.reads.length, 0);
    for (const filter of primary.writable.containsFilters) {
      const record = filter as { excludePermutations?: Array<{ type: { id: string } }> } | undefined;
      assert.equal(record?.excludePermutations?.length, 1);
      assert.equal(typeof record?.excludePermutations?.[0]?.type.id, 'string');
    }
    assert.equal(primary.writable.blocks.get('0,0,0')?.type.id, 'minecraft:stone');
    assert.equal(primary.writable.blocks.get('2,0,0')?.type.id, 'minecraft:stone');
    assert.equal(primary.writable.blocks.get('6,0,0')?.type.id, 'minecraft:stone');
    assert.equal(primary.writable.blocks.get('16,0,0')?.type.id, 'minecraft:stone');
    assert.equal(primary.writable.blocks.get('4,0,0')?.type.id, 'minecraft:air');
    assert.equal(primary.writable.blocks.get('8,3,3')?.type.id, 'minecraft:dirt');
    for (const gap of ['1,0,0', '0,0,1', '4,0,1'])
      assert.equal(
        primary.writable.blocks.get(gap)?.type.id,
        'minecraft:emerald_block',
        `VOID/gap cell ${gap} must remain untouched`,
      );

    assert.equal(primary.hooks.length, 6);
    assert.equal(primary.hooks.reduce((sum, record) => sum + record.blocks, 0), 69);
    assert.equal(primary.hooks.at(-1)!.blocksWritten, 69);
    for (const record of primary.hooks) {
      const key = `${record.bounds.min.join(',')}..${record.bounds.max.join(',')}`;
      assert.equal(expectedBounds.has(key), true, `hook must report original box ${key}`);
      assert.equal(
        record.blocks,
        (record.bounds.max[0] - record.bounds.min[0]) *
          (record.bounds.max[1] - record.bounds.min[1]) *
          (record.bounds.max[2] - record.bounds.min[2]),
      );
    }
    const batchedStone = primary.hooks.filter(
      (record) => record.stateName === 'minecraft:stone' && record.bounds.min[0] < 16,
    );
    assert.equal(batchedStone.length, 3);
    if (expectList) {
      assert.equal(new Set(batchedStone.map((record) => record.fillCalls)).size, 1);
      assert.equal(batchedStone.every((record) => record.fillCalls === 1), true);
    } else {
      assert.equal(new Set(batchedStone.map((record) => record.fillCalls)).size, 3);
    }

    const noNative = await runHybrid({ containsBlock: false });
    assert.equal(noNative.error, undefined);
    assert.ok(noNative.result);
    assert.equal(noNative.writable.containsFilters.length, 0);
    assert.equal(noNative.writable.reads.length, 69, 'missing containsBlock falls back per cell');
    assert.equal(noNative.result.stats.fillCalls, expectedFillCalls);
    assert.equal(noNative.result.stats.blocksWritten, 69);
    assert.equal(noNative.result.stats.verification?.checkedCells, 69);
    assert.equal(noNative.result.stats.verification?.failedCells, 0);
    assert.equal(noNative.writable.listBlockVolumeCalls, expectList ? 1 : 0);

    if (includeListBlockVolume) {
      const mismatchBase = makeWritableDimension();
      let dropped = false;
      const mismatchDimension = {
        heightRange: mismatchBase.dimension.heightRange,
        fillBlocks(volume: MockVolume, permutation: MockPermutation) {
          const placed = mismatchBase.dimension.fillBlocks(volume, permutation);
          if (!dropped) {
            dropped = true;
            mismatchBase.blocks.delete('0,0,0');
          }
          return placed;
        },
        getBlock(location: { x: number; y: number; z: number }) {
          return mismatchBase.dimension.getBlock(location);
        },
        containsBlock(volume: MockVolume, filter: unknown) {
          return mismatchBase.dimension.containsBlock!(volume, filter as never);
        },
      };
      const mismatchHooks: unknown[] = [];
      const mismatchJob = adapter.startPlacement(plan, {
        dimension: mismatchDimension as never,
        origin: { x: 0, y: 0, z: 0 },
        allowedBounds: { min: [0, 0, 0], max: [32, 4, 8] },
        order: 'chunk',
        batchMode: 'hybrid',
        verification: 'full',
        hooks: {
          onBoxWritten(record) {
            mismatchHooks.push(record);
          },
        },
      });
      const mismatch = await settle(mismatchJob);
      assert.equal(mismatch.result, undefined);
      assert.ok(mismatch.error instanceof adapter.BuildError);
      assert.equal(mismatch.error.code, 'WRITE_FAILED');
      assert.match(mismatch.error.reason, /list fill left 1 of 3 blocks unwritten/);
      assert.match(mismatch.error.reason, /first mismatch at 0,0,0/);
      assert.equal(mismatchBase.containsFilters.length, 1);
      assert.equal(mismatchBase.reads.length, 3, 'mismatch localizes by reading only listed cells');
      assert.equal(mismatchBase.fillCalls, 1);
      assert.equal(mismatchHooks.length, 0, 'failed list verification emits no write hook');
      assert.equal(mismatch.error.stats.fillCalls, 1);
      assert.equal(mismatch.error.stats.blocksWritten, 0);
      assert.equal(mismatch.error.stats.verification?.checkedCells, 3);
      assert.equal(mismatch.error.stats.verification?.failedCells, 1);
    }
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

  test('bedrock adapter reports verification policy, deterministic samples, auto resolution, none and mismatch stats', () => {
    runScenario('verification-modes');
  });

  test('real adapter startPlacement writes a frozen PlacementPlan directly and reuses it', () => {
    runScenario('placement-plan');
  });

  test('real adapter hybrid placement uses bounded list fills and native full verification with safe fallback', () => {
    runScenario('placement-hybrid');
  });

  test('real adapter hybrid placement falls back to box fills when ListBlockVolume is unavailable', () => {
    runScenario('placement-hybrid-no-list');
  });
}
