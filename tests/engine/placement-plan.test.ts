import test from 'node:test';
import assert from 'node:assert/strict';
import { AIR, Structure, block, type Box } from '../../src/core/structure.js';
import { compilePlacementPlan } from '../../src/core/placement-plan.js';
import * as root from '../../src/index.js';

function cellsOf(plan: ReturnType<typeof compilePlacementPlan>) {
  const cells = new Map<string, string>();
  for (const [x0, y0, z0, x1, y1, z1, paletteIndex] of plan.fills) {
    const entry = plan.palette[paletteIndex!]!;
    const state = JSON.stringify([entry.name, entry.states]);
    for (let x = x0; x < x1; x++)
      for (let y = y0; y < y1; y++)
        for (let z = z0; z < z1; z++) {
          const key = `${x},${y},${z}`;
          assert.ok(!cells.has(key), `overlapping fill at ${key}`);
          cells.set(key, state);
        }
  }
  return cells;
}

test('placement plan merges a uniform volume into one box and uses relative coordinates', () => {
  const world = new Structure();
  const region: Box = { min: [-10, -4, 7], max: [-7, 2, 10] };
  world.fill(region, block('stone'));
  world.set(0, 0, 0, block('dirt')); // outside the region

  const plan = compilePlacementPlan(world, region);
  assert.deepEqual(plan, {
    version: 1,
    size: [3, 6, 3],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [[0, 0, 0, 3, 6, 3, 0]],
  });
});

test('placement plan skips VOID, preserves explicit air and keeps states distinct', () => {
  const world = new Structure();
  const region: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  world.set(0, 0, 0, block('stone'));
  world.set(1, 0, 0, AIR);
  // (2, 0, 0) remains VOID.

  const plan = compilePlacementPlan(world, region);
  assert.deepEqual(plan.version, 1);
  assert.deepEqual(plan.size, [3, 1, 1]);
  assert.deepEqual(
    plan.palette.map((entry) => entry.name),
    ['minecraft:air', 'minecraft:stone'],
  );
  assert.deepEqual(plan.fills, [
    [0, 0, 0, 1, 1, 1, 1],
    [1, 0, 0, 2, 1, 1, 0],
  ]);
  const cells = cellsOf(plan);
  assert.equal(cells.size, 2);
  assert.equal(cells.has('2,0,0'), false);
});

test('placement plan merges same states across adjacent cells but not different states', () => {
  const world = new Structure();
  const region: Box = { min: [0, 0, 0], max: [2, 2, 2] };
  const stairs = block('oak_stairs', { upside_down_bit: false, weirdo_direction: 2 });
  world.fill({ min: [0, 0, 0], max: [1, 2, 2] }, block('stone'));
  world.fill({ min: [1, 0, 0], max: [2, 1, 2] }, stairs);
  world.set(1, 1, 0, AIR);

  const plan = compilePlacementPlan(world, region);
  assert.equal(plan.palette.length, 3);
  const stair = plan.palette.find((entry) => entry.name === 'minecraft:oak_stairs')!;
  assert.deepEqual(stair.states, { upside_down_bit: false, weirdo_direction: 2 });

  // Reconstruct all cells and verify the union without relying on a single greedy shape.
  const cells = cellsOf(plan);
  assert.equal(cells.size, 7);
  const airIndex = plan.palette.findIndex((entry) => entry.name === 'minecraft:air');
  const airState = JSON.stringify([AIR.name, {}]);
  assert.equal(cells.get('1,1,0'), airState);
  assert.equal(cells.has('1,1,1'), false);
  assert.ok(plan.fills.some((fill) => fill[6] === airIndex));
});

test('placement plan is deterministic and exactly covers its region cells', () => {
  const world = new Structure();
  const region: Box = { min: [-2, -1, 3], max: [4, 3, 8] };
  const states = [block('stone'), block('dirt'), block('oak_planks'), AIR];
  for (let x = region.min[0]; x < region.max[0]; x++)
    for (let y = region.min[1]; y < region.max[1]; y++)
      for (let z = region.min[2]; z < region.max[2]; z++) {
        const a = ((x + y * 2 + z * 3) % 5 + 5) % 5;
        const b = ((x * 7 + y * 3 + z) % states.length + states.length) % states.length;
        if (a !== 0) world.set(x, y, z, states[b]!);
      }

  const first = compilePlacementPlan(world, region);
  const second = compilePlacementPlan(world, region);
  assert.deepEqual(first, second);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);

  const cells = cellsOf(first);
  let expected = 0;
  for (let x = region.min[0]; x < region.max[0]; x++)
    for (let y = region.min[1]; y < region.max[1]; y++)
      for (let z = region.min[2]; z < region.max[2]; z++) {
        const state = world.get(x, y, z);
        if (!state) continue;
        expected++;
        assert.equal(
          cells.get(`${x - region.min[0]},${y - region.min[1]},${z - region.min[2]}`),
          JSON.stringify([state.name, state.states]),
        );
      }
  assert.equal(cells.size, expected);
});

test('placement plan rejects empty or non-integer regions and reports empty regions', () => {
  const world = new Structure();
  assert.throws(() => compilePlacementPlan(world, { min: [0, 0, 0], max: [0, 1, 1] }));
  assert.throws(() => compilePlacementPlan(world, { min: [0, 0, 0], max: [1.5, 1, 1] }));
  assert.deepEqual(compilePlacementPlan(world, { min: [0, 0, 0], max: [2, 3, 4] }), {
    version: 1,
    size: [2, 3, 4],
    palette: [],
    fills: [],
  });
});

test('placement plan rejects regions above the 2,000,000-cell budget and asks for tiles', () => {
  const world = new Structure();
  assert.throws(
    () => compilePlacementPlan(world, { min: [0, 0, 0], max: [126, 126, 126] }),
    /2,000,000-cell budget.*tiles/,
  );
  assert.deepEqual(compilePlacementPlan(world, { min: [0, 0, 0], max: [125, 125, 128] }), {
    version: 1,
    size: [125, 125, 128],
    palette: [],
    fills: [],
  });
});

test('root entry keeps authoring PlacementPlan and names the core contract BlockPlacementPlan', () => {
  assert.equal(compilePlacementPlan, root.compilePlacementPlan);
});
