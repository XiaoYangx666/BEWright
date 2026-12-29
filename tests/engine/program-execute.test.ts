import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import {
  ProgramError,
  Structure,
  defineSteppedBuilding,
  generateBuilding,
  parseProgram,
  type Box,
  type Instruction,
  type ProgramLimits,
  type ProgramV1,
} from '@bewright/runtime';
import { executeProgram } from '../../packages/runtime/src/program-execute.js';
import { createBuild, type BuildHost, type BuildJob } from '../../packages/bedrock/src/engine.js';

function limits(overrides: Partial<ProgramLimits> = {}): ProgramLimits {
  return {
    maxBytes: 65_536,
    maxDepth: 32,
    maxNodes: 4096,
    maxOperations: 100_000,
    maxIterations: 4096,
    maxBlocks: 32_768,
    maxChunks: 64,
    maxAnchors: 128,
    opsPerStep: 128,
    ...overrides,
  };
}

function runProgram(
  program: ProgramV1,
  args: Readonly<Record<string, number | string | boolean>> = {},
  limitOverrides: Partial<ProgramLimits> = {},
) {
  const iterator = executeProgram(program, args, limits(limitOverrides));
  let yields = 0;
  for (;;) {
    const next = iterator.next();
    if (next.done) return { result: next.value, yields };
    yields++;
  }
}

function expectProgramError(
  fn: () => unknown,
  code: ProgramError['code'],
  path?: string | RegExp,
): ProgramError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected ProgramError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    if (typeof path === 'string') assert.equal(error.path, path);
    else if (path instanceof RegExp) assert.match(error.path, path);
    return error;
  }
  assert.fail('Expected ProgramError');
}

function roomProgram(): ProgramV1 {
  return {
    version: 1,
    id: 'm4-room',
    bounds: { min: [0, 0, 0], max: [8, 4, 8] },
    params: {
      width: { type: 'int', default: 4, min: 2, max: 6 },
      seed: { type: 'int', default: 7, min: 0, max: 100_000 },
    },
    body: [
      { op: 'let', name: 'base', value: ['+', 1, 1] },
      {
        op: 'repeat',
        index: 'x',
        count: 'width',
        body: [
          {
            op: 'repeat',
            index: 'y',
            count: 'base',
            body: [
              {
                op: 'repeat',
                index: 'z',
                count: 'width',
                body: [
                  {
                    op: 'if',
                    test: ['==', ['%', ['rand', 0, 4], 2], 0],
                    then: [{ op: 'set', at: ['x', 'y', 'z'], block: 'minecraft:stone' }],
                    else: [{ op: 'set', at: ['x', 'y', 'z'], block: 'minecraft:glass' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { op: 'fill', min: [0, 0, 0], max: [2, 2, 2], block: 'minecraft:stone_bricks' },
      { op: 'anchor', name: 'exit', at: [['-', 'width', 1], 0, ['-', 'width', 1]] },
    ],
  };
}

function structureOf(model: unknown): Structure {
  assert.ok(model instanceof Structure, 'executeProgram must return a Structure model');
  return model;
}

function cellsOf(model: unknown) {
  const world = structureOf(model);
  const cells: string[] = [];
  world.forEach((x, y, z, id) => {
    const state = world.palette[id] as { name: string };
    cells.push(`${x},${y},${z}=${state.name}`);
  });
  return cells.sort();
}

test('executes loops, branches, rand, overlapping fills, and anchors deterministically', () => {
  const first = runProgram(roomProgram(), {}, { maxBlocks: 40 });
  const repeat = runProgram(roomProgram(), {}, { maxBlocks: 40 });
  const otherSeed = runProgram(roomProgram(), { seed: 8 }, { maxBlocks: 40 });
  const narrower = runProgram(roomProgram(), { width: 3 }, { maxBlocks: 32 });

  assert.deepEqual(first.result.anchors, { exit: [3, 0, 3] });
  assert.ok(Object.isFrozen(first.result.anchors));
  assert.ok(Object.isFrozen(first.result.anchors.exit));
  assert.equal(cellsOf(first.result.model).length, 32);
  assert.ok(cellsOf(first.result.model).includes('1,1,1=minecraft:stone_bricks'));
  assert.deepEqual(cellsOf(repeat.result.model), cellsOf(first.result.model));
  assert.deepEqual(repeat.result.anchors, first.result.anchors);
  assert.notDeepEqual(cellsOf(otherSeed.result.model), cellsOf(first.result.model));
  assert.deepEqual(narrower.result.anchors, { exit: [2, 0, 2] });
  assert.equal(cellsOf(narrower.result.model).length, 18);
  assert.ok(first.yields > 0, 'execution should be sliced into cooperative yields');
});

test('lexical scopes isolate branch and loop declarations and let is immutable', () => {
  const bounds: Box = { min: [0, 0, 0], max: [8, 2, 2] };
  const base = (body: Instruction[]): ProgramV1 => ({
    version: 1,
    id: 'm4-scope',
    bounds,
    params: { seed: { type: 'int', default: 1, min: 0, max: 100 } },
    body,
  });

  const loopProgram = base([
    { op: 'let', name: 'x', value: 1 },
    {
      op: 'repeat',
      index: 'i',
      count: 2,
      body: [
        { op: 'let', name: 'value', value: ['+', 'i', 'x'] },
        { op: 'set', at: ['value', 0, 0], block: 'minecraft:stone' },
      ],
    },
  ]);
  const loopResult = runProgram(loopProgram);
  assert.deepEqual(cellsOf(loopResult.result.model), [
    '1,0,0=minecraft:stone',
    '2,0,0=minecraft:stone',
  ]);

  const branchProgram = base([
    {
      op: 'if',
      test: 1,
      then: [
        { op: 'let', name: 'local', value: 2 },
        { op: 'set', at: ['local', 0, 0], block: 'minecraft:stone' },
      ],
      else: [{ op: 'set', at: [7, 0, 0], block: 'minecraft:glass' }],
    },
    { op: 'set', at: ['local', 0, 1], block: 'minecraft:stone' },
  ]);
  expectProgramError(() => runProgram(branchProgram), 'RUNTIME', '$.body[1].at[0]');

  const duplicateLet = base([
    { op: 'let', name: 'x', value: 1 },
    { op: 'let', name: 'x', value: 2 },
  ]);
  expectProgramError(() => runProgram(duplicateLet), 'RUNTIME', '$.body[1]');

  const loopDuplicate = base([
    {
      op: 'repeat',
      index: 'i',
      count: 2,
      body: [{ op: 'let', name: 'i', value: 1 }],
    },
  ]);
  expectProgramError(() => runProgram(loopDuplicate), 'RUNTIME', '$.body[0].body[0]');

  const scopeLeak = base([
    {
      op: 'repeat',
      index: 'i',
      count: 2,
      body: [{ op: 'let', name: 'value', value: 'i' }],
    },
    { op: 'set', at: ['value', 0, 0], block: 'minecraft:stone' },
  ]);
  expectProgramError(() => runProgram(scopeLeak), 'RUNTIME', '$.body[1].at[0]');
});

test('expression operators follow safe integer, comparison, remainder and rand contracts', () => {
  const program: ProgramV1 = {
    version: 1,
    id: 'm4-expr',
    bounds: { min: [-100, 0, -10], max: [100, 10, 10] },
    params: { seed: { type: 'int', default: 11, min: 0, max: 1000 } },
    body: [
      { op: 'anchor', name: 'add', at: [['+', 2, 3], 0, 0] },
      { op: 'anchor', name: 'sub', at: [['-', 2, 5], 0, 0] },
      { op: 'anchor', name: 'mul', at: [['*', 4, 5], 0, 0] },
      { op: 'anchor', name: 'rem', at: [['%', -7, 3], 0, 0] },
      { op: 'anchor', name: 'ltTrue', at: [['<', 2, 3], 0, 0] },
      { op: 'anchor', name: 'ltFalse', at: [['<', 3, 2], 0, 0] },
      { op: 'anchor', name: 'eqTrue', at: [['==', 4, 4], 0, 0] },
      { op: 'anchor', name: 'eqFalse', at: [['==', 4, 5], 0, 0] },
      { op: 'anchor', name: 'random', at: [['rand', 2, 6], 0, 0] },
    ],
  };
  const first = runProgram(program);
  const again = runProgram(program);
  const firstAnchors = first.result.anchors ?? {};
  const againAnchors = again.result.anchors ?? {};
  assert.deepEqual(firstAnchors, {
    add: [5, 0, 0],
    sub: [-3, 0, 0],
    mul: [20, 0, 0],
    rem: [-1, 0, 0],
    ltTrue: [1, 0, 0],
    ltFalse: [0, 0, 0],
    eqTrue: [1, 0, 0],
    eqFalse: [0, 0, 0],
    random: firstAnchors.random,
  });
  const random = firstAnchors.random![0];
  assert.ok(Number.isSafeInteger(random) && random >= 2 && random < 6);
  assert.deepEqual(firstAnchors.random, againAnchors.random);

  // Default seed equals explicit seed 1.
  const noSeed: ProgramV1 = {
    version: 1,
    id: 'm4-seed-default',
    bounds: { min: [0, 0, 0], max: [8, 1, 8] },
    body: [
      { op: 'let', name: 'x', value: ['rand', 0, 8] },
      { op: 'let', name: 'z', value: ['rand', 0, 8] },
      { op: 'set', at: ['x', 0, 'z'], block: 'minecraft:stone' },
    ],
  };
  const defaultSeed = runProgram(noSeed);
  const explicitOne = runProgram(noSeed, { seed: 1 });
  assert.deepEqual(cellsOf(defaultSeed.result.model), cellsOf(explicitOne.result.model));

  const expectExprError = (expr: unknown, code: ProgramError['code'], path: string) => {
    const expressionProgram: ProgramV1 = {
      version: 1,
      id: 'm4-expr-error',
      bounds: { min: [-100, 0, 0], max: [100, 1, 1] },
      body: [{ op: 'anchor', name: 'a', at: [expr as never, 0, 0] }],
    };
    expectProgramError(() => runProgram(expressionProgram), code, path);
  };
  expectExprError(['+', Number.MAX_SAFE_INTEGER, 1], 'RUNTIME', '$.body[0].at[0]');
  expectExprError(['*', 3_037_000_500, 3_037_000_500], 'RUNTIME', '$.body[0].at[0]');
  expectExprError(['%', 1, 0], 'RUNTIME', '$.body[0].at[0]');
  expectExprError(['rand', 5, 5], 'RUNTIME', '$.body[0].at[0]');
  expectExprError(1.5, 'INVALID', '$.body[0].at[0]');
  expectExprError('missing', 'RUNTIME', '$.body[0].at[0]');
  expectExprError(['^', 2, 3], 'INVALID', '$.body[0].at[0][0]');
});

test('error localization covers version, instructions, blocks, bounds and duplicate anchors', () => {
  const base = (body: Instruction[]): ProgramV1 => ({
    version: 1,
    id: 'm4-errors',
    bounds: { min: [0, 0, 0], max: [4, 4, 4] },
    body,
  });
  expectProgramError(
    () => runProgram({ ...base([]), version: 2 as 1 }),
    'INVALID',
    '$.version',
  );
  expectProgramError(
    () => runProgram(base([{ op: 'nope' } as unknown as Instruction])),
    'INVALID',
    '$.body[0].op',
  );
  expectProgramError(
    () => runProgram(base([{ op: 'set', at: [0, 0, 0], block: 'stone' }])),
    'INVALID',
    '$.body[0].block',
  );
  expectProgramError(
    () => runProgram(base([{ op: 'fill', min: [0, 0, 0], max: [5, 1, 1], block: 'minecraft:stone' }])),
    'RUNTIME',
    '$.body[0]',
  );
  expectProgramError(
    () => runProgram(base([{ op: 'set', at: [4, 0, 0], block: 'minecraft:stone' }])),
    'RUNTIME',
    '$.body[0]',
  );
  expectProgramError(
    () =>
      runProgram(
        base([
          { op: 'anchor', name: 'exit', at: [1, 1, 1] },
          { op: 'anchor', name: 'exit', at: [2, 2, 2] },
        ]),
      ),
    'RUNTIME',
    '$.body[1]',
  );
  expectProgramError(() => runProgram(base([{ op: 'let', name: 'x', value: 1.5 }])), 'INVALID', '$.body[0].value');
  expectProgramError(
    () => runProgram(base([{ op: 'repeat', index: 'i', count: -1, body: [] }])),
    'RUNTIME',
    '$.body[0].count',
  );
});

test('operation, iteration, block, chunk and anchor limits are enforced before allocation', () => {
  const bounds: Box = { min: [0, 0, 0], max: [16, 16, 16] };
  const oneSet: ProgramV1 = {
    version: 1,
    id: 'm4-ops',
    bounds,
    body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone' }],
  };
  expectProgramError(() => runProgram(oneSet, {}, { maxOperations: 3 }), 'LIMIT', '$.body[0].at[2]');
  assert.equal(structureOf(runProgram(oneSet, {}, { maxOperations: 4 }).result.model).inspect().occupied, 1);

  const emptyLoop: ProgramV1 = {
    version: 1,
    id: 'm4-iterations',
    bounds,
    body: [{ op: 'repeat', index: 'i', count: 5, body: [] }],
  };
  expectProgramError(() => runProgram(emptyLoop, {}, { maxIterations: 4 }), 'LIMIT', '$.body[0].count');
  assert.equal(structureOf(runProgram(emptyLoop, {}, { maxIterations: 5 }).result.model).inspect().occupied, 0);

  const zeroLoop: ProgramV1 = {
    version: 1,
    id: 'm4-zero-loop',
    bounds,
    body: [{ op: 'repeat', index: 'i', count: 0, body: [] }],
  };
  assert.equal(structureOf(runProgram(zeroLoop, {}, { maxIterations: 0 }).result.model).inspect().occupied, 0);

  // Overlapping writes still charge the full written volume.
  expectProgramError(
    () => runProgram(roomProgram(), {}, { maxBlocks: 39 }),
    'LIMIT',
    '$.body[2]',
  );

  const hugeFill: ProgramV1 = {
    version: 1,
    id: 'm4-huge-fill',
    bounds: { min: [0, 0, 0], max: [1000, 1000, 1000] },
    body: [{ op: 'fill', min: [0, 0, 0], max: [1000, 1000, 1000], block: 'minecraft:stone' }],
  };
  expectProgramError(
    () => runProgram(hugeFill, {}, { maxBlocks: 100, maxChunks: 100 }),
    'LIMIT',
    '$.body[0]',
  );

  const chunkFill: ProgramV1 = {
    version: 1,
    id: 'm4-chunks',
    bounds: { min: [0, 0, 0], max: [32, 16, 16] },
    body: [{ op: 'fill', min: [0, 0, 0], max: [32, 1, 1], block: 'minecraft:stone' }],
  };
  expectProgramError(
    () => runProgram(chunkFill, {}, { maxChunks: 1, maxBlocks: 10_000 }),
    'LIMIT',
    '$.body[0]',
  );
  assert.equal(
    structureOf(runProgram(chunkFill, {}, { maxChunks: 2, maxBlocks: 10_000 }).result.model).inspect().occupied,
    32,
  );

  const chunkReuse: ProgramV1 = {
    version: 1,
    id: 'm4-chunk-reuse',
    bounds: { min: [0, 0, 0], max: [32, 16, 16] },
    body: [
      { op: 'set', at: [0, 0, 0], block: 'minecraft:stone' },
      { op: 'set', at: [15, 15, 15], block: 'minecraft:stone' },
      { op: 'set', at: [16, 0, 0], block: 'minecraft:stone' },
    ],
  };
  expectProgramError(
    () => runProgram(chunkReuse, {}, { maxChunks: 1, maxBlocks: 10 }),
    'LIMIT',
    '$.body[2]',
  );
  assert.equal(
    structureOf(runProgram(chunkReuse, {}, { maxChunks: 2, maxBlocks: 10 }).result.model).inspect().occupied,
    3,
  );

  const anchors: ProgramV1 = {
    version: 1,
    id: 'm4-anchors',
    bounds,
    body: [
      { op: 'anchor', name: 'a', at: [1, 1, 1] },
      { op: 'anchor', name: 'b', at: [2, 2, 2] },
    ],
  };
  expectProgramError(() => runProgram(anchors, {}, { maxAnchors: 1 }), 'LIMIT', '$.body[1]');
  expectProgramError(() => runProgram(anchors, {}, { maxAnchors: 0 }), 'LIMIT', '$.body[0]');
  assert.deepEqual(runProgram(anchors, {}, { maxAnchors: 2 }).result.anchors, {
    a: [1, 1, 1],
    b: [2, 2, 2],
  });
});

test('repeat reserves nested iteration budget before entering the body via parseProgram and generateBuilding', () => {
  const program: ProgramV1 = {
    version: 1,
    id: 'm4-nested-iterations',
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    body: [
      {
        op: 'repeat',
        index: 'i',
        count: 2,
        body: [
          {
            op: 'if',
            test: ['==', 'i', 0],
            then: [{ op: 'repeat', index: 'j', count: 2, body: [] }],
            else: [],
          },
        ],
      },
    ],
  };
  const failing = parseProgram(JSON.stringify(program), { maxIterations: 3 });
  expectProgramError(
    () => generateBuilding(failing),
    'LIMIT',
    '$.body[0].body[0].then[0].count',
  );

  const allowed = parseProgram(JSON.stringify(program), { maxIterations: 4 });
  const generated = generateBuilding(allowed);
  assert.equal(generated.world.inspect().occupied, 0);
});

test('opsPerStep slices geometry and empty computation, and generator cancellation stops work', () => {
  const fillProgram: ProgramV1 = {
    version: 1,
    id: 'm4-slice',
    bounds: { min: [0, 0, 0], max: [6, 1, 1] },
    body: [{ op: 'fill', min: [0, 0, 0], max: [6, 1, 1], block: 'minecraft:stone' }],
  };
  const sliced = runProgram(fillProgram, {}, { opsPerStep: 2 });
  assert.equal(cellsOf(sliced.result.model).length, 6);
  assert.ok(sliced.yields >= 5, `expected sliced yields, got ${sliced.yields}`);

  const emptyComputation: ProgramV1 = {
    version: 1,
    id: 'm4-empty-slice',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    body: [{ op: 'repeat', index: 'i', count: 10, body: [] }],
  };
  const emptySliced = runProgram(emptyComputation, {}, { opsPerStep: 3 });
  assert.ok(emptySliced.yields >= 3, `expected loop yields, got ${emptySliced.yields}`);

  const iterator = executeProgram(fillProgram, {}, limits({ opsPerStep: 1 }));
  for (let i = 0; i < 4; i++) {
    const next = iterator.next();
    assert.equal(next.done, false);
  }
  const stopped = iterator.return(undefined as never);
  assert.equal(stopped.done, true);
  assert.equal(iterator.next().done, true);
});

test('program execution errors and cancellation reject before startBuild performs any world write', async () => {
  const dimension = { heightRange: { min: -64, max: 320 } } as unknown as Dimension;
  const queue: Array<() => void> = [];
  const fills: Vector3[] = [];
  let resolved = 0;
  const host: BuildHost = {
    nextTick(fn) {
      queue.push(fn);
    },
    resolve() {
      resolved++;
      return { stateName: 'minecraft:stone' } as unknown as BlockPermutation;
    },
    fill(_dimension, min, maxInclusive) {
      fills.push({ x: min.x, y: min.y, z: min.z }, { x: maxInclusive.x, y: maxInclusive.y, z: maxInclusive.z });
    },
    isUnloaded() {
      return false;
    },
  };

  async function settle(job: BuildJob) {
    let settled = false;
    const outcome = job.done.then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settled = true;
        return { ok: false as const, error };
      },
    );
    for (let i = 0; i < 2000 && !settled; i++) {
      const callback = queue.shift();
      if (callback) callback();
      else await new Promise((resolveTick) => setImmediate(resolveTick));
      await Promise.resolve();
    }
    return outcome;
  }

  const failingProgram: ProgramV1 = {
    version: 1,
    id: 'm4-fail-before-write',
    bounds: { min: [0, 0, 0], max: [2, 2, 2] },
    body: [
      { op: 'fill', min: [0, 0, 0], max: [2, 2, 2], block: 'minecraft:stone' },
      { op: 'set', at: [9, 0, 0], block: 'minecraft:stone' },
    ],
  };
  const failingDefinition = defineSteppedBuilding({
    id: failingProgram.id,
    name: failingProgram.id,
    bounds: failingProgram.bounds,
    buildSteps: (args) => executeProgram(failingProgram, args, limits({ opsPerStep: 1 })),
  });
  const failingJob = createBuild(
    failingDefinition,
    {
      dimension,
      origin: { x: 0, y: 0, z: 0 },
      allowedBounds: { min: [0, 0, 0], max: [4, 4, 4] },
      limits: { stepsPerTick: 1 },
    },
    host,
  );
  const failed = await settle(failingJob);
  assert.equal(failed.ok, false);
  assert.ok(!failed.ok && failed.error instanceof Error);
  assert.match(!failed.ok ? (failed.error as Error).message : '', /outside program bounds/);
  assert.equal(fills.length, 0);
  assert.equal(resolved, 0);
  assert.equal(failingJob.progress.phase, 'failed');
  assert.ok(failingJob.progress.generationSteps > 0);

  const slowProgram: ProgramV1 = {
    version: 1,
    id: 'm4-cancel-before-write',
    bounds: { min: [0, 0, 0], max: [20, 1, 1] },
    body: [{ op: 'fill', min: [0, 0, 0], max: [20, 1, 1], block: 'minecraft:stone' }],
  };
  const slowDefinition = defineSteppedBuilding({
    id: slowProgram.id,
    name: slowProgram.id,
    bounds: slowProgram.bounds,
    buildSteps: (args) => executeProgram(slowProgram, args, limits({ opsPerStep: 1 })),
  });
  const slowJob = createBuild(
    slowDefinition,
    {
      dimension,
      origin: { x: 10, y: 2, z: 3 },
      allowedBounds: { min: [10, 2, 3], max: [30, 3, 4] },
      limits: { stepsPerTick: 1 },
    },
    host,
  );
  queue.shift()!();
  const stepBeforeCancel = slowJob.progress.generationSteps;
  assert.ok(stepBeforeCancel > 0);
  const canceledOutcome = slowJob.done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  slowJob.cancel();
  const canceled = await canceledOutcome;
  assert.equal(canceled.ok, false);
  assert.equal(!canceled.ok && (canceled.error as { code?: string }).code, 'CANCELLED');
  while (queue.length) queue.shift()!();
  await Promise.resolve();
  assert.equal(fills.length, 0);
  assert.equal(resolved, 0);
  assert.equal(slowJob.progress.phase, 'cancelled');
});
