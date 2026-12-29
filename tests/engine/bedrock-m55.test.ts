import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockPermutation, Dimension } from '@minecraft/server';
import { AIR, Structure, block, defineBuilding, type State } from '@bewright/runtime';
import {
  BuildError,
  createBuild,
  type BuildHost,
  type BuildJob,
  type BuildOptions,
  type FillVerificationResult,
} from '../../packages/bedrock/src/engine.js';

type FillCall = {
  min: [number, number, number];
  maxInclusive: [number, number, number];
  stateName: string;
  tick: number;
  blocks: number;
  verification: string;
  ok: boolean;
};

function createFakeHost() {
  const dimension = { heightRange: { min: -64, max: 320 } } as unknown as Dimension;
  const queue: Array<() => void> = [];
  const calls: FillCall[] = [];
  const written = new Map<string, string>();
  let tick = 0;
  let failure: ((callIndex: number) => unknown) | undefined;
  let verificationResult:
    | ((callIndex: number, blocks: number, mode: string) => FillVerificationResult | void)
    | undefined;

  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve(state: State) {
      return { stateName: state.name, states: state.states } as unknown as BlockPermutation;
    },
    fill(_dimension, min, maxInclusive, permutation, verification = 'full') {
      const stateName = (permutation as unknown as { stateName: string }).stateName;
      const blocks =
        (maxInclusive.x - min.x + 1) * (maxInclusive.y - min.y + 1) * (maxInclusive.z - min.z + 1);
      const call: FillCall = {
        min: [min.x, min.y, min.z],
        maxInclusive: [maxInclusive.x, maxInclusive.y, maxInclusive.z],
        stateName,
        tick,
        blocks,
        verification,
        ok: false,
      };
      const index = calls.length;
      calls.push(call);
      if (failure) {
        const error = failure(index);
        if (error !== undefined) throw error;
      }
      call.ok = true;
      for (let x = min.x; x <= maxInclusive.x; x++)
        for (let y = min.y; y <= maxInclusive.y; y++)
          for (let z = min.z; z <= maxInclusive.z; z++) written.set(`${x},${y},${z}`, stateName);
      if (verificationResult) {
        const result = verificationResult(index, blocks, verification);
        if (result) return result;
      }
      if (verification === 'none') return { checkedCells: 0, failedCells: 0 };
      return {
        checkedCells: verification === 'sample' ? Math.min(32, blocks) : blocks,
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
): Promise<{ ok: true; value: Awaited<BuildJob['done']> } | { ok: false; error: BuildError }> {
  const outcome = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => {
      assert.ok(error instanceof BuildError);
      return { ok: false as const, error };
    },
  );
  drain(host);
  return outcome;
}

function build(world: Structure, bounds: { min: [number, number, number]; max: [number, number, number] }, id = 'm55') {
  return defineBuilding({
    id,
    name: id,
    bounds,
    build: () => world,
  });
}

function start(
  host: FakeHost,
  definition: ReturnType<typeof defineBuilding>,
  options: Partial<BuildOptions> = {},
) {
  return createBuild(
    definition,
    {
      dimension: host.dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: definition.bounds,
      ...options,
    },
    host.host,
  );
}

function expectCoversEachCellOnce(calls: FillCall[], cells: Array<[number, number, number]>) {
  const coverage = new Map<string, number>();
  for (const call of calls) {
    if (!call.ok) continue;
    for (let x = call.min[0]; x <= call.maxInclusive[0]; x++)
      for (let y = call.min[1]; y <= call.maxInclusive[1]; y++)
        for (let z = call.min[2]; z <= call.maxInclusive[2]; z++) {
          const key = `${x},${y},${z}`;
          coverage.set(key, (coverage.get(key) ?? 0) + 1);
        }
  }
  assert.equal(coverage.size, cells.length);
  for (const [x, y, z] of cells) {
    const key = `${x},${y},${z}`;
    assert.equal(coverage.get(key), 1, `cell ${key} should be written exactly once`);
  }
}

test('merges dense cuboids in 3D and measures far fewer fill calls than sparse cells', async () => {
  const dense = new Structure();
  dense.fill({ min: [0, 0, 0], max: [8, 8, 8] }, block('stone'));
  const denseHost = createFakeHost();
  const denseResult = await settle(
    denseHost,
    start(denseHost, build(dense, { min: [0, 0, 0], max: [8, 8, 8] }, 'm55-dense')),
  );
  assert.ok(denseResult.ok);
  assert.equal(denseHost.calls.length, 1);
  assert.deepEqual(denseHost.calls[0]!.min, [0, 0, 0]);
  assert.deepEqual(denseHost.calls[0]!.maxInclusive, [7, 7, 7]);
  assert.equal(denseResult.value.stats.mergedBoxes, 1);
  assert.equal(denseResult.value.stats.fillCalls, 1);
  assert.equal(denseResult.value.stats.blocksWritten, 512);
  assert.equal(denseResult.value.stats.verification?.checkedCells, 512);

  const sparse = new Structure();
  const sparseCells: Array<[number, number, number]> = [];
  for (let x = 0; x < 8; x += 2)
    for (let y = 0; y < 8; y += 2)
      for (let z = 0; z < 8; z += 2) {
        sparse.set(x, y, z, block('stone'));
        sparseCells.push([x, y, z]);
      }
  const sparseHost = createFakeHost();
  const sparseResult = await settle(
    sparseHost,
    start(sparseHost, build(sparse, { min: [0, 0, 0], max: [8, 8, 8] }, 'm55-sparse')),
  );
  assert.ok(sparseResult.ok);
  assert.equal(sparseCells.length, 64);
  assert.equal(sparseHost.calls.length, 64);
  assert.equal(sparseResult.value.stats.mergedBoxes, 64);
  assert.equal(sparseResult.value.stats.fillCalls, 64);
  assert.equal(sparseResult.value.stats.verification?.checkedCells, 64);
  assert.ok(denseHost.calls.length < sparseHost.calls.length);
});

test('merges explicit air dense clears across vertical and horizontal axes inside a chunk', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 6, 4] }, AIR);
  const host = createFakeHost();
  const result = await settle(
    host,
    start(
      host,
      build(world, { min: [0, 0, 0], max: [4, 6, 4] }, 'm55-air-clear'),
      { limits: { blocksPerTick: 1000, callsPerTick: 10 } },
    ),
  );
  assert.ok(result.ok);
  assert.equal(host.calls.length, 1);
  assert.deepEqual(host.calls[0]!.min, [0, 0, 0]);
  assert.deepEqual(host.calls[0]!.maxInclusive, [3, 5, 3]);
  assert.equal(host.calls[0]!.stateName, 'minecraft:air');
  assert.equal(result.value.stats.blocksWritten, 96);
  assert.equal(result.value.stats.mergedBoxes, 1);
  assert.equal(host.written.size, 96);
  assert.equal(host.written.get('0,0,0'), 'minecraft:air');
});

test('clips merged cuboids to world X/Z chunk columns with negative coordinates', async () => {
  const world = new Structure();
  const region = { min: [-18, 0, -18] as [number, number, number], max: [-10, 2, -10] as [number, number, number] };
  world.fill(region, block('stone'));
  const host = createFakeHost();
  const result = await settle(host, start(host, build(world, region, 'm55-cross-chunk')));
  assert.ok(result.ok);
  // 8x2x8 uniform volume crosses both x=-16 and z=-16 boundaries.
  assert.equal(host.calls.length, 4);
  assert.equal(result.value.stats.mergedBoxes, 4);
  assert.equal(result.value.stats.fillCalls, 4);
  assert.equal(result.value.stats.blocksWritten, 128);
  for (const call of host.calls) {
    for (const axis of [0, 2] as const) {
      assert.equal(
        Math.floor(call.min[axis] / 16),
        Math.floor(call.maxInclusive[axis] / 16),
        `call crosses chunk boundary on axis ${axis}: ${JSON.stringify(call)}`,
      );
    }
  }
  const cells: Array<[number, number, number]> = [];
  for (let x = region.min[0]; x < region.max[0]; x++)
    for (let y = region.min[1]; y < region.max[1]; y++)
      for (let z = region.min[2]; z < region.max[2]; z++) cells.push([x, y, z]);
  expectCoversEachCellOnce(host.calls, cells);
});

test('splits 3D cuboids by remaining tick budget while respecting callsPerTick and chunk bounds', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 4, 4] }, block('stone'));
  const host = createFakeHost();
  const job = start(host, build(world, { min: [0, 0, 0], max: [4, 4, 4] }, 'm55-budget'), {
    limits: { blocksPerTick: 10, callsPerTick: 2 },
  });
  const result = await settle(host, job);
  assert.ok(result.ok);
  assert.equal(result.value.stats.mergedBoxes, 1);
  assert.equal(result.value.stats.blocksWritten, 64);
  assert.equal(result.value.stats.fillCalls, host.calls.length);
  assert.equal(result.value.stats.verification?.checkedCells, 64);
  assert.ok(result.value.stats.ticks > 1);
  assert.ok(host.calls.some((call) => {
    const dx = call.maxInclusive[0] - call.min[0] + 1;
    const dy = call.maxInclusive[1] - call.min[1] + 1;
    const dz = call.maxInclusive[2] - call.min[2] + 1;
    return [dx, dy, dz].filter((length) => length > 1).length >= 2;
  }), 'expected at least one multi-axis 3D slice');

  const byTick = new Map<number, FillCall[]>();
  for (const call of host.calls) {
    const tickCalls = byTick.get(call.tick) ?? [];
    tickCalls.push(call);
    byTick.set(call.tick, tickCalls);
  }
  for (const [tick, tickCalls] of byTick) {
    assert.ok(tickCalls.length <= 2, `tick ${tick} exceeded callsPerTick`);
    assert.ok(
      tickCalls.reduce((sum, call) => sum + call.blocks, 0) <= 10,
      `tick ${tick} exceeded blocksPerTick`,
    );
  }
  const cells: Array<[number, number, number]> = [];
  for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) cells.push([x, y, z]);
  expectCoversEachCellOnce(host.calls, cells);
  assert.equal(host.written.size, 64);
});

test('unloaded retries reuse the same split 3D box and cancel stops queued boxes without rollback', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 4, 4] }, block('stone'));
  const retryHost = createFakeHost();
  retryHost.setFailure((callIndex) =>
    callIndex === 0 ? Object.assign(new Error('chunk not loaded'), { code: 'UNLOADED_CHUNK' }) : undefined,
  );
  const retryResult = await settle(
    retryHost,
    start(retryHost, build(world, { min: [0, 0, 0], max: [4, 4, 4] }, 'm55-retry'), {
      limits: { blocksPerTick: 10, callsPerTick: 1, maxChunkRetries: 2 },
    }),
  );
  assert.ok(retryResult.ok);
  assert.equal(retryResult.value.stats.retries, 1);
  assert.equal(retryResult.value.stats.blocksWritten, 64);
  assert.deepEqual(retryHost.calls[0]!.min, retryHost.calls[1]!.min);
  assert.deepEqual(retryHost.calls[0]!.maxInclusive, retryHost.calls[1]!.maxInclusive);
  assert.equal(retryHost.written.size, 64);

  const cancelWorld = new Structure();
  cancelWorld.fill({ min: [0, 0, 0], max: [8, 8, 8] }, block('stone'));
  const cancelHost = createFakeHost();
  const cancelJob = start(cancelHost, build(cancelWorld, { min: [0, 0, 0], max: [8, 8, 8] }, 'm55-cancel'), {
    limits: { blocksPerTick: 16, callsPerTick: 1 },
  });
  cancelHost.runTick();
  assert.equal(cancelHost.calls.length, 1);
  assert.equal(cancelHost.written.size, 16);
  const rejected = cancelJob.done.then(
    () => null,
    (error: unknown) => error,
  );
  cancelJob.cancel();
  const error = await rejected;
  assert.ok(error instanceof BuildError);
  assert.equal(error.code, 'CANCELLED');
  assert.equal(error.stats.blocksWritten, 16);
  assert.equal(error.stats.fillCalls, 1);
  assert.equal(error.stats.ticks, 1);
  assert.equal(error.stats.mergedBoxes, 1);
  assert.equal(error.stats.verification?.checkedCells, 16);
  drain(cancelHost);
  assert.equal(cancelHost.calls.length, 1);
  assert.equal(cancelHost.written.size, 16);
});

test('verification policies report actual mode and checked counts, and auto resolves by model size', async () => {
  const smallWorld = new Structure();
  smallWorld.fill({ min: [0, 0, 0], max: [4, 4, 4] }, block('stone'));
  const smallDef = build(smallWorld, { min: [0, 0, 0], max: [4, 4, 4] }, 'm55-verify');

  const defaultHost = createFakeHost();
  const defaultResult = await settle(defaultHost, start(defaultHost, smallDef));
  assert.ok(defaultResult.ok);
  assert.equal(defaultHost.calls[0]!.verification, 'full');
  assert.deepEqual(defaultResult.value.stats.verification, {
    requested: 'full',
    applied: 'full',
    checkedCells: 64,
    failedCells: 0,
  });

  const noneHost = createFakeHost();
  const noneResult = await settle(noneHost, start(noneHost, smallDef, { verification: 'none' }));
  assert.ok(noneResult.ok);
  assert.equal(noneHost.calls[0]!.verification, 'none');
  assert.deepEqual(noneResult.value.stats.verification, {
    requested: 'none',
    applied: 'none',
    checkedCells: 0,
    failedCells: 0,
  });

  const sampleHost = createFakeHost();
  const sampleResult = await settle(sampleHost, start(sampleHost, smallDef, { verification: 'sample' }));
  assert.ok(sampleResult.ok);
  assert.equal(sampleHost.calls[0]!.verification, 'sample');
  assert.deepEqual(sampleResult.value.stats.verification, {
    requested: 'sample',
    applied: 'sample',
    checkedCells: 32,
    failedCells: 0,
  });

  const autoSmallHost = createFakeHost();
  const autoSmall = await settle(autoSmallHost, start(autoSmallHost, smallDef, { verification: 'auto' }));
  assert.ok(autoSmall.ok);
  assert.equal(autoSmallHost.calls[0]!.verification, 'full');
  assert.deepEqual(autoSmall.value.stats.verification, {
    requested: 'auto',
    applied: 'full',
    checkedCells: 64,
    failedCells: 0,
  });

  const largeWorld = new Structure();
  largeWorld.fill({ min: [0, 0, 0], max: [17, 16, 16] }, block('stone'));
  const largeHost = createFakeHost();
  const largeResult = await settle(
    largeHost,
    start(largeHost, build(largeWorld, { min: [0, 0, 0], max: [17, 16, 16] }, 'm55-auto-large'), {
      verification: 'auto',
    }),
  );
  assert.ok(largeResult.ok);
  assert.equal(largeResult.value.stats.blocksWritten, 4352);
  assert.ok(largeHost.calls.every((call) => call.verification === 'sample'));
  assert.equal(largeResult.value.stats.verification?.requested, 'auto');
  assert.equal(largeResult.value.stats.verification?.applied, 'sample');
  assert.ok((largeResult.value.stats.verification?.checkedCells ?? 0) < 4352);
});

test('verification mismatches fail with WRITE_FAILED and report checked/failed cells', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [2, 1, 1] }, block('stone'));
  const host = createFakeHost();
  host.setVerificationResult(() => ({
    checkedCells: 2,
    failedCells: 1,
    failure: 'synthetic verification mismatch',
  }));
  const result = await settle(host, start(host, build(world, { min: [0, 0, 0], max: [2, 1, 1] }, 'm55-verify-fail')));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'WRITE_FAILED');
  assert.match(result.error.reason, /synthetic verification mismatch/);
  assert.equal(result.error.stats.fillCalls, 1);
  assert.equal(result.error.stats.blocksWritten, 0);
  assert.deepEqual(result.error.stats.verification, {
    requested: 'full',
    applied: 'full',
    checkedCells: 2,
    failedCells: 1,
  });
});

test('write hooks receive each successful shard and hook failures report partial stats', async () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 4, 4] }, block('stone'));
  world.set(0, 0, 0, AIR);
  const host = createFakeHost();
  const records: Array<{ min: readonly number[]; max: readonly number[]; state: string; blocks: number; blocksWritten: number }> = [];
  const result = await settle(
    host,
    start(host, build(world, { min: [0, 0, 0], max: [4, 4, 4] }, 'hook-record'), {
      limits: { blocksPerTick: 10, callsPerTick: 2 },
      hooks: {
        onBoxWritten(record) {
          records.push({
            min: record.bounds.min,
            max: record.bounds.max,
            state: record.state.name,
            blocks: record.blocks,
            blocksWritten: record.blocksWritten,
          });
        },
      },
    }),
  );
  assert.ok(result.ok);
  assert.ok(records.length > 1);
  assert.equal(records.reduce((sum, record) => sum + record.blocks, 0), 64);
  assert.equal(records.at(-1)!.blocksWritten, 64);
  assert.ok(records.some((record) => record.state === 'minecraft:air'));

  const failingHost = createFakeHost();
  const failed = await settle(
    failingHost,
    start(failingHost, build(world, { min: [0, 0, 0], max: [4, 4, 4] }, 'hook-fail'), {
      limits: { blocksPerTick: 10, callsPerTick: 1 },
      hooks: {
        onBoxWritten() {
          throw new Error('storage full');
        },
      },
    }),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'WRITE_FAILED');
  assert.match(failed.error.reason, /Write record hook failed.*storage full/);
  assert.ok(failed.error.stats.blocksWritten > 0 && failed.error.stats.blocksWritten <= 10);
  assert.equal(failed.error.stats.fillCalls, 1);
});

test('rejects invalid verification options synchronously without scheduling', () => {
  const world = new Structure();
  world.set(0, 0, 0, block('stone'));
  const host = createFakeHost();
  assert.throws(
    () =>
      createBuild(
        build(world, { min: [0, 0, 0], max: [1, 1, 1] }, 'm55-invalid-verification'),
        {
          dimension: host.dimension,
          origin: { x: 0, y: 0, z: 0 },
          allowedBounds: { min: [0, 0, 0], max: [1, 1, 1] },
          verification: 'sometimes' as never,
        },
        host.host,
      ),
    (error: unknown) => {
      assert.ok(error instanceof BuildError);
      assert.equal(error.code, 'INVALID');
      assert.match(error.reason, /verification/);
      return true;
    },
  );
  assert.equal(host.pendingTicks(), 0);
});
