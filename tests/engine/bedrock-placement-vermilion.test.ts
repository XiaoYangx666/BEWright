import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { BlockPermutation, Dimension } from '@minecraft/server';
import { compilePlacementPlan, type PlacementPlan, type State } from '@bewright/core';
import {
  createPlacementBuild,
  type BuildHost,
  type BuildJob,
  type BuildWriteRecord,
  type PlacementOptions,
} from '../../packages/bedrock/src/engine.js';

type BuildingLike = {
  id: string;
  bounds: { min: [number, number, number]; max: [number, number, number] };
  build(args: Record<string, never>): import('@bewright/core').Structure;
};

async function loadCitadel() {
  const module = (await import(
    pathToFileURL(new URL('../../buildings/vermilion-citadel/building.mts', import.meta.url).pathname).href
  )) as { default?: BuildingLike };
  assert.ok(module.default, 'expected default vermilion-citadel building');
  return module.default;
}

type Call = {
  kind: 'box' | 'list';
  min: [number, number, number];
  maxInclusive: [number, number, number];
  blocks: number;
  state: string;
  tick: number;
};

type RunOptions = {
  order?: 'layer' | 'chunk';
  batchMode?: 'boxes' | 'hybrid';
  hostFillList?: boolean;
  limits?: { blocksPerTick?: number; callsPerTick?: number; maxBlocks?: number };
};

async function runPlan(plan: PlacementPlan, options: RunOptions = {}) {
  const queue: Array<() => void> = [];
  const calls: Call[] = [];
  const records: BuildWriteRecord[] = [];
  const written = new Map<string, string>();
  const writtenCounts = new Map<string, number>();
  let tick = 0;
  const dimension = { heightRange: { min: -64, max: 320 } } as unknown as Dimension;
  const stateNameOf = (permutation: BlockPermutation) =>
    (permutation as unknown as { stateName: string }).stateName;
  const writeCell = (x: number, y: number, z: number, stateName: string) => {
    const key = `${x},${y},${z}`;
    written.set(key, stateName);
    writtenCounts.set(key, (writtenCounts.get(key) ?? 0) + 1);
  };
  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve(state: State) {
      return { stateName: state.name, states: state.states } as unknown as BlockPermutation;
    },
    fill(_dimension, min, maxInclusive, permutation, verification = 'full') {
      const stateName = stateNameOf(permutation);
      const blocks =
        (maxInclusive.x - min.x + 1) * (maxInclusive.y - min.y + 1) * (maxInclusive.z - min.z + 1);
      calls.push({
        kind: 'box',
        min: [min.x, min.y, min.z],
        maxInclusive: [maxInclusive.x, maxInclusive.y, maxInclusive.z],
        blocks,
        state: stateName,
        tick,
      });
      for (let x = min.x; x <= maxInclusive.x; x++)
        for (let y = min.y; y <= maxInclusive.y; y++)
          for (let z = min.z; z <= maxInclusive.z; z++) writeCell(x, y, z, stateName);
      return verification === 'none'
        ? { checkedCells: 0, failedCells: 0 }
        : { checkedCells: verification === 'sample' ? Math.min(32, blocks) : blocks, failedCells: 0 };
    },
    ...(options.hostFillList === false
      ? {}
      : {
          fillList(_dimension, locations, permutation, verification = 'full') {
            const stateName = stateNameOf(permutation);
            let minX = Infinity;
            let minY = Infinity;
            let minZ = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            let maxZ = -Infinity;
            for (const location of locations) {
              if (location.x < minX) minX = location.x;
              if (location.y < minY) minY = location.y;
              if (location.z < minZ) minZ = location.z;
              if (location.x > maxX) maxX = location.x;
              if (location.y > maxY) maxY = location.y;
              if (location.z > maxZ) maxZ = location.z;
              writeCell(location.x, location.y, location.z, stateName);
            }
            const blocks = locations.length;
            calls.push({
              kind: 'list',
              min: [minX, minY, minZ],
              maxInclusive: [maxX, maxY, maxZ],
              blocks,
              state: stateName,
              tick,
            });
            return verification === 'none'
              ? { checkedCells: 0, failedCells: 0 }
              : { checkedCells: verification === 'sample' ? Math.min(32, blocks) : blocks, failedCells: 0 };
          },
        }),
    isUnloaded() {
      return false;
    },
  };
  const before = JSON.stringify(plan);
  const placementOptions: PlacementOptions = {
    dimension,
    origin: { x: 32, y: -60, z: -100 },
    allowedBounds: { min: [-128, -128, -256], max: [256, 320, 256] },
    limits: { blocksPerTick: 4096, callsPerTick: 64, maxBlocks: 1_000_000, ...options.limits },
    verification: 'full',
    ...(options.order === undefined ? {} : { order: options.order }),
    ...(options.batchMode === undefined ? {} : { batchMode: options.batchMode }),
    hooks: {
      onBoxWritten(record) {
        records.push(record);
      },
    },
  };
  const job: BuildJob = createPlacementBuild(plan, placementOptions, host);
  const settled = job.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  while (queue.length) {
    tick++;
    queue.shift()!();
  }
  const outcome = await settled;
  assert.equal(outcome.ok, true);
  assert.equal(JSON.stringify(plan), before, 'plan must not be mutated by execution');
  return { calls, records, stats: outcome.value.stats, bounds: outcome.value.bounds, written, writtenCounts };
}

function callKey(call: Call): string {
  return `${call.kind}:${call.min.join(',')}..${call.maxInclusive.join(',')}:${call.state}:${call.blocks}`;
}

function hookKey(record: BuildWriteRecord): string {
  return `${record.bounds.min.join(',')}..${record.bounds.max.join(',')}:${record.state.name}:${record.blocks}`;
}

function expectedCells(plan: PlacementPlan): Map<string, string> {
  const cells = new Map<string, string>();
  const origin = { x: 32, y: -60, z: -100 };
  for (const fill of plan.fills) {
    const [x0, y0, z0, x1, y1, z1, paletteIndex] = fill;
    const name = plan.palette[paletteIndex]!.name;
    for (let x = origin.x + x0; x < origin.x + x1; x++)
      for (let y = origin.y + y0; y < origin.y + y1; y++)
        for (let z = origin.z + z0; z < origin.z + z1; z++) cells.set(`${x},${y},${z}`, name);
  }
  return cells;
}

test('real vermilion-citadel plan: chunk order groups local chunk columns bottom-up with identical semantics', async () => {
  const building = await loadCitadel();
  const world = building.build({});
  const plan = compilePlacementPlan(world, building.bounds);
  const totalBlocks = plan.fills.reduce(
    (sum, fill) => sum + (fill[3] - fill[0]) * (fill[4] - fill[1]) * (fill[5] - fill[2]),
    0,
  );
  assert.equal(totalBlocks, 37881);
  const frozen = structuredClone(plan);
  Object.freeze(plan.size);
  Object.freeze(plan.palette);
  Object.freeze(plan.fills);

  const defaultRun = await runPlan(plan);
  const layerRun = await runPlan(plan, { order: 'layer' });
  const chunkRun = await runPlan(plan, { order: 'chunk' });
  assert.deepEqual(defaultRun.calls, layerRun.calls);
  assert.deepEqual(defaultRun.records, layerRun.records);
  assert.deepEqual(defaultRun.stats, layerRun.stats);
  assert.equal(defaultRun.calls.length, defaultRun.records.length);
  assert.equal(defaultRun.stats.blocksWritten, 37881);
  assert.equal(defaultRun.stats.verification?.checkedCells, 37881);
  assert.equal(defaultRun.stats.verification?.failedCells, 0);
  assert.equal(chunkRun.stats.blocksWritten, 37881);
  assert.equal(chunkRun.stats.mergedBoxes, defaultRun.stats.mergedBoxes);
  assert.equal(chunkRun.stats.verification?.checkedCells, 37881);
  assert.equal(chunkRun.stats.verification?.failedCells, 0);
  assert.deepEqual(chunkRun.bounds, defaultRun.bounds);
  assert.equal(chunkRun.calls.length, defaultRun.calls.length);
  assert.equal(chunkRun.records.length, defaultRun.records.length);
  assert.notDeepEqual(
    chunkRun.calls.map((call) => call.min),
    defaultRun.calls.map((call) => call.min),
    'chunk order must differ from the legacy global layer scan',
  );

  // Same multiset of boxes, exact coverage, and deterministic chunk grouping.
  assert.deepEqual(chunkRun.calls.map(callKey).sort(), defaultRun.calls.map(callKey).sort());
  const chunks = chunkRun.calls.map((call) => [
    Math.floor(call.min[0] / 16),
    Math.floor(call.min[2] / 16),
  ] as const);
  for (let index = 1; index < chunks.length; index++) {
    const previous = chunks[index - 1]!;
    const current = chunks[index]!;
    assert.ok(
      current[0] > previous[0] || (current[0] === previous[0] && current[1] >= previous[1]),
      `chunk columns must be grouped in order at call ${index}`,
    );
    if (current[0] === previous[0] && current[1] === previous[1]) {
      assert.ok(
        chunkRun.calls[index]!.min[1] >= chunkRun.calls[index - 1]!.min[1],
        `within-chunk writes must be bottom-up at call ${index}`,
      );
    }
  }
  assert.equal(JSON.stringify(plan), JSON.stringify(frozen));
});

test('real vermilion-citadel plan: hybrid batches sparse small boxes with exact hooks and full coverage', async () => {
  const building = await loadCitadel();
  const plan = compilePlacementPlan(building.build({}), building.bounds);
  const expected = expectedCells(plan);
  assert.equal(expected.size, 37881);

  const chunkBoxes = await runPlan(plan, { order: 'chunk', batchMode: 'boxes' });
  const fallback = await runPlan(plan, {
    order: 'chunk',
    batchMode: 'hybrid',
    hostFillList: false,
  });
  assert.deepEqual(
    fallback.calls.map(callKey),
    chunkBoxes.calls.map(callKey),
    'missing list host support must safely fall back to identical box fills',
  );
  assert.equal(fallback.calls.every((call) => call.kind === 'box'), true);

  const hybrid = await runPlan(plan, { order: 'chunk', batchMode: 'hybrid' });
  assert.equal(hybrid.calls.length, hybrid.stats.fillCalls);
  assert.ok(hybrid.calls.length < chunkBoxes.calls.length / 2, 'hybrid must clearly reduce native calls');
  const listCalls = hybrid.calls.filter((call) => call.kind === 'list');
  const largeBoxCalls = hybrid.calls.filter((call) => call.kind === 'box');
  assert.ok(listCalls.length > 0);
  assert.ok(largeBoxCalls.length > 0);
  assert.equal(hybrid.calls.reduce((sum, call) => sum + call.blocks, 0), 37881);
  for (const call of listCalls) {
    assert.ok(call.blocks <= 1024, `list capacity must stay bounded, got ${call.blocks}`);
  }
  assert.equal(
    largeBoxCalls.some((call) => call.blocks > 32),
    true,
    'large cuboids must remain BlockVolume fills',
  );
  assert.equal(hybrid.stats.blocksWritten, 37881);
  assert.equal(hybrid.stats.mergedBoxes, chunkBoxes.stats.mergedBoxes);
  assert.equal(hybrid.stats.verification?.checkedCells, 37881);
  assert.equal(hybrid.stats.verification?.failedCells, 0);
  assert.deepEqual(hybrid.bounds, chunkBoxes.bounds);
  assert.equal(hybrid.written.size, expected.size);
  assert.equal(hybrid.writtenCounts.size, expected.size);
  assert.equal([...hybrid.writtenCounts.values()].every((count) => count === 1), true);
  for (const [key, name] of expected) assert.equal(hybrid.written.get(key), name, key);

  // Hooks must account for every original world box, not sparse list bounding boxes.
  assert.equal(hybrid.records.length, chunkBoxes.records.length);
  assert.equal(hybrid.records.length, 6933);
  assert.equal(hybrid.records.reduce((sum, record) => sum + record.blocks, 0), 37881);
  assert.equal(hybrid.records.at(-1)!.blocksWritten, 37881);
  assert.deepEqual(
    hybrid.records.map(hookKey).sort(),
    chunkBoxes.records.map(hookKey).sort(),
  );
  assert.equal(hybrid.records.some((record) => record.blocks > 32), true);
  const listHooks = hybrid.records.filter((record) => record.blocks <= 32);
  assert.equal(listHooks.some((record) => record.fillCalls < chunkBoxes.stats.fillCalls), true);
});
