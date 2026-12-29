import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AIR,
  Structure,
  block,
  defineBuilding,
  defineSteppedBuilding,
  generateBuilding,
  generateBuildingSteps,
  type Box,
  type BuildingDefinition,
  type GeneratedBuilding,
  type SteppedBuildingInput,
  type Vec3,
} from '@bewright/runtime';
import maze from '../../examples/procedural-maze/building.js';
import { cliSourceArgs } from './helpers/cli-runner.js';

const SOURCE_CLI = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function tinyWorld() {
  const world = new Structure();
  world.set(0, 0, 0, block('stone'));
  return world;
}

function steppedBounds(): Box {
  return { min: [0, 0, 0], max: [2, 2, 2] };
}

function driveToEnd(
  generator: Generator<void, GeneratedBuilding, void>,
): { result: GeneratedBuilding; calls: number } {
  let calls = 0;
  for (;;) {
    const step = generator.next();
    calls++;
    if (step.done) return { result: step.value, calls };
  }
}

test('defineSteppedBuilding synthesizes a synchronous build and retains buildSteps', () => {
  let runs = 0;
  const definition = defineSteppedBuilding({
    id: 'stepped-build',
    name: 'Stepped Build',
    bounds: steppedBounds(),
    *buildSteps() {
      runs++;
      yield;
      runs++;
      yield;
      runs++;
      return { model: tinyWorld() };
    },
  });
  assert.equal(typeof definition.build, 'function');
  assert.equal(typeof definition.buildSteps, 'function');
  const model = definition.build({});
  assert.equal(runs, 3);
  assert.ok(model instanceof Structure);
  assert.equal(model.get(0, 0, 0)?.name, 'minecraft:stone');

  assert.throws(
    () =>
      defineSteppedBuilding({
        id: 'Bad_ID',
        name: 'Invalid',
        bounds: steppedBounds(),
        *buildSteps() {
          return { model: tinyWorld() };
        },
      }),
    /lowercase slug/,
  );
});

test('defineSteppedBuilding captures buildSteps implementation and receiver against later mutation', () => {
  const contexts: unknown[] = [];
  const input: SteppedBuildingInput = {
    id: 'stepped-captured',
    name: 'Captured',
    bounds: steppedBounds(),
    *buildSteps() {
      contexts.push(this);
      yield;
      return { model: tinyWorld(), anchors: { original: [0, 0, 0] } };
    },
  };
  const definition = defineSteppedBuilding(input);
  const replacement = function* (): Generator<void, { model: Structure; anchors: Record<string, Vec3> }, void> {
    yield;
    return { model: new Structure(), anchors: { mutated: [0, 0, 0] } };
  };
  (input as unknown as { buildSteps: typeof replacement }).buildSteps = replacement;
  (definition as unknown as { buildSteps: typeof replacement }).buildSteps = replacement;

  const syncModel = definition.build({});
  assert.ok(syncModel instanceof Structure);
  assert.equal(syncModel.get(0, 0, 0)?.name, 'minecraft:stone');
  const stepped = driveToEnd(generateBuildingSteps(definition));
  assert.equal(stepped.result.world.get(0, 0, 0)?.name, 'minecraft:stone');
  assert.deepEqual(stepped.result.anchors, { original: [0, 0, 0] });
  assert.equal(contexts.length, 2);
  assert.strictEqual(contexts[0], definition);
  assert.strictEqual(contexts[1], definition);
});

test('generateBuildingSteps yields each step, shares validation, and never generates twice', () => {
  let runs = 0;
  const stepped = defineSteppedBuilding({
    id: 'stepped-steps',
    name: 'Stepped Steps',
    bounds: steppedBounds(),
    *buildSteps() {
      runs++;
      yield;
      runs++;
      yield;
      runs++;
      return { model: tinyWorld(), anchors: { origin: [0, 0, 0] } };
    },
  });
  const iterator = generateBuildingSteps(stepped);
  assert.equal(runs, 0);
  assert.equal(iterator.next().done, false);
  assert.equal(runs, 1);
  assert.equal(iterator.next().done, false);
  assert.equal(runs, 2);
  const last = iterator.next();
  assert.equal(last.done, true);
  assert.equal(runs, 3);
  assert.equal(last.value.anchors.origin?.[0], 0);
  assert.equal(last.value.bounds.min[0], 0);

  runs = 0;
  const generated = generateBuilding(stepped);
  assert.equal(runs, 3);
  assert.deepEqual(generated.anchors, { origin: [0, 0, 0] });
  assert.equal(generated.world.get(0, 0, 0)?.name, 'minecraft:stone');

  let ordinaryCalls = 0;
  const ordinary: BuildingDefinition = defineBuilding({
    id: 'stepped-ordinary',
    name: 'Ordinary',
    bounds: steppedBounds(),
    build() {
      ordinaryCalls++;
      return tinyWorld();
    },
  });
  const ordinaryIterator = generateBuildingSteps(ordinary);
  const ordinaryStep = ordinaryIterator.next();
  assert.equal(ordinaryStep.done, true);
  assert.equal(ordinaryCalls, 1);
  assert.deepEqual(ordinaryStep.value.anchors, {});
  const ordinaryGenerated = generateBuilding(ordinary);
  assert.deepEqual(ordinaryGenerated.anchors, {});
  assert.equal(ordinaryCalls, 2);
});

test('stepped generation forwards return/throw cancellation into inner finally blocks', () => {
  let returnedFinally = 0;
  const returned = defineSteppedBuilding({
    id: 'stepped-cancel-return',
    name: 'Cancel Return',
    bounds: steppedBounds(),
    *buildSteps() {
      try {
        yield;
        yield;
        return { model: tinyWorld() };
      } finally {
        returnedFinally++;
      }
    },
  });
  const returnedIterator = generateBuildingSteps(returned);
  assert.equal(returnedIterator.next().done, false);
  const early = returnedIterator.return(undefined as never);
  assert.equal(early.done, true);
  assert.equal(returnedFinally, 1);
  assert.equal(returnedIterator.next().done, true);

  let thrownFinally = 0;
  const thrown = defineSteppedBuilding({
    id: 'stepped-cancel-throw',
    name: 'Cancel Throw',
    bounds: steppedBounds(),
    *buildSteps() {
      try {
        yield;
        return { model: tinyWorld() };
      } finally {
        thrownFinally++;
      }
    },
  });
  const thrownIterator = generateBuildingSteps(thrown);
  assert.equal(thrownIterator.next().done, false);
  assert.throws(() => thrownIterator.throw(new Error('stop')), /stop/);
  assert.equal(thrownFinally, 1);

  const mazeIterator = generateBuildingSteps(maze, { seed: 1 });
  assert.equal(mazeIterator.next().done, false);
  assert.equal(mazeIterator.return(undefined as never).done, true);
});

test('anchor validation covers names, integers, half-open bounds, negatives, and defaults', () => {
  const bounds: Box = { min: [-2, 0, -2], max: [2, 2, 2] };
  const withAnchors = (anchors: Readonly<Record<string, Vec3>>) =>
    defineSteppedBuilding({
      id: 'stepped-anchors',
      name: 'Anchors',
      bounds,
      *buildSteps() {
        return { model: new Structure(), anchors };
      },
    });

  const valid = generateBuilding(withAnchors({ entrance: [-2, 0, -2], exit: [1, 1, 1] }));
  assert.deepEqual(valid.anchors, { entrance: [-2, 0, -2], exit: [1, 1, 1] });
  assert.ok(Object.isFrozen(valid.anchors));
  assert.ok(Object.isFrozen(valid.anchors.entrance));

  assert.throws(() => generateBuilding(withAnchors({ 'bad name': [0, 0, 0] })), /anchor name/);
  assert.throws(() => generateBuilding(withAnchors({ '': [0, 0, 0] })), /anchor name/);
  assert.throws(() => generateBuilding(withAnchors({ bad: [0.5, 0, 0] as Vec3 })), /integer Vec3/);
  assert.throws(
    () => generateBuilding(withAnchors({ bad: [0, 0] as unknown as Vec3 })),
    /integer Vec3/,
  );
  assert.throws(
    () => generateBuilding(withAnchors({ edge: [2, 0, 0] })),
    /outside declared bounds/,
  );
  assert.throws(
    () => generateBuilding(withAnchors({ edge: [-3, 0, 0] })),
    /outside declared bounds/,
  );
  assert.throws(
    () => generateBuilding(withAnchors({ edge: [0, 2, 0] })),
    /outside declared bounds/,
  );

  const iterator = generateBuildingSteps(withAnchors({ bad: [2, 0, 0] }));
  assert.throws(() => iterator.next(), /outside declared bounds/);
});

test('procedural-maze defaults, parameters, determinism, different seeds, fill and BFS', () => {
  const generated = generateBuilding(maze);
  assert.deepEqual(generated.args, { seed: 1, width: 15, depth: 15, wallHeight: 3 });
  assert.deepEqual(generated.bounds, { min: [0, 0, 0], max: [63, 7, 63] });
  assert.deepEqual(generated.anchors, { entrance: [1, 1, 0], exit: [13, 1, 14] });
  assert.deepEqual(generated.world.inspect().bounds, { min: [0, 0, 0], max: [15, 4, 15] });

  const repeat = generateBuilding(maze);
  assert.deepEqual(repeat.world.snapshot(), generated.world.snapshot());
  assert.deepEqual(repeat.anchors, generated.anchors);
  const normalized = generateBuilding(maze, { seed: 1 + 2 ** 32 });
  assert.deepEqual(normalized.world.snapshot(), generated.world.snapshot());

  const otherSeed = generateBuilding(maze, { seed: 2 });
  assert.notDeepEqual(otherSeed.world.snapshot(), generated.world.snapshot());
  assert.deepEqual(otherSeed.anchors, generated.anchors);

  const width = 15;
  const depth = 15;
  const wallHeight = 3;
  const entrance = generated.anchors.entrance!;
  const exit = generated.anchors.exit!;
  assert.equal(entrance[2], 0);
  assert.equal(exit[2], depth - 1);
  assert.equal(generated.world.get(entrance[0], 0, entrance[2])?.name, 'minecraft:stone');
  assert.equal(generated.world.get(exit[0], 0, exit[2])?.name, 'minecraft:stone');
  assert.ok(generated.world.get(0, 1, 0)?.name === 'minecraft:stone_bricks');

  let airCells = 0;
  for (let x = 0; x < width; x++) {
    for (let z = 0; z < depth; z++) {
      assert.equal(generated.world.get(x, 0, z)?.name, 'minecraft:stone');
      for (let y = 1; y <= wallHeight; y++) {
        const state = generated.world.get(x, y, z);
        assert.ok(state, `missing cell ${x},${y},${z}`);
        assert.ok(
          state.name === 'minecraft:air' || state.name === 'minecraft:stone_bricks',
          `unexpected state ${state.name} at ${x},${y},${z}`,
        );
        if (y === 1 && state.name === AIR.name) airCells++;
      }
    }
  }
  assert.equal(generated.world.inspect().explicitAir, airCells * wallHeight);

  const queue: Vec3[] = [[entrance[0], 1, entrance[2]]];
  const seen = new Set<string>([`${entrance[0]},${entrance[2]}`]);
  for (let i = 0; i < queue.length; i++) {
    const [x, , z] = queue[i]!;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const nz = z + dz;
      if (nx < 0 || nx >= width || nz < 0 || nz >= depth) continue;
      const key = `${nx},${nz}`;
      if (seen.has(key) || generated.world.get(nx, 1, nz)?.name !== AIR.name) continue;
      seen.add(key);
      queue.push([nx, 1, nz]);
    }
  }
  assert.equal(seen.size, airCells, 'every explicit-air passage cell should be connected');
  assert.ok(seen.has(`${exit[0]},${exit[2]}`), 'exit must be reachable from entrance');

  assert.throws(() => generateBuilding(maze, { width: 6 }), /odd integer/);
  assert.throws(() => generateBuilding(maze, { depth: 8 }), /odd integer/);
  assert.throws(() => generateBuilding(maze, { width: 4 }), /Parameter width must be >= 5/);
  assert.throws(() => generateBuilding(maze, { wallHeight: 7 }), /Parameter wallHeight must be <= 6/);
  assert.throws(() => generateBuilding(maze, { seed: 1.5 }), /Parameter seed must be an integer/);
});

test('procedural-maze completes at representative sizes through both runtime paths', () => {
  for (const [width, depth, wallHeight, expectedSteps] of [
    [5, 5, 2, 6],
    [7, 9, 4, 12],
    [15, 15, 3, 28],
    [63, 63, 6, 304],
  ] as const) {
    const parameters = { seed: 7, width, depth, wallHeight };
    const { result, calls } = driveToEnd(generateBuildingSteps(maze, parameters));
    assert.equal(calls, expectedSteps, `steps for ${width}x${depth}x${wallHeight}`);
    assert.deepEqual(result.args, parameters);
    assert.deepEqual(result.anchors, {
      entrance: [1, 1, 0],
      exit: [width - 2, 1, depth - 1],
    });
    assert.deepEqual(result.world.inspect().bounds, {
      min: [0, 0, 0],
      max: [width, wallHeight + 1, depth],
    });
    const synchronous = generateBuilding(maze, parameters);
    assert.deepEqual(synchronous.world.snapshot(), result.world.snapshot());
  }
});

test('procedural-maze passes the source CLI check path with its manifest and definition', () => {
  const result = spawnSync(
    process.execPath,
    cliSourceArgs(SOURCE_CLI, ['check', './examples/procedural-maze', '--json']),
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? result.stdout);
  const report = JSON.parse(result.stdout) as { id: string; outcome: string; checkExecuted: boolean };
  assert.equal(report.id, 'procedural-maze');
  assert.equal(report.outcome, 'passed');
  assert.equal(report.checkExecuted, true);
});
