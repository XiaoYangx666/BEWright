import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PROGRAM_LIMITS,
  PROGRAM_COORDINATE_LIMIT,
  ProgramError,
  Structure,
  generateBuilding,
  parseProgram,
  type Expr,
  type Instruction,
  type Point,
  type ProgramLimits,
  type ProgramV1,
} from '@bewright/runtime';

function expectProgramError(
  fn: () => unknown,
  code: ProgramError['code'],
  path?: RegExp | string,
): ProgramError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected ProgramError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0);
    if (path instanceof RegExp) assert.match(error.path, path);
    else if (typeof path === 'string') assert.equal(error.path, path);
    return error;
  }
  assert.fail('Expected ProgramError');
}

function validProgram(): ProgramV1 {
  return {
    version: 1,
    id: 'program-wall',
    bounds: { min: [-2, 0, -2], max: [2, 6, 2] },
    params: {
      height: { type: 'int', default: 3, min: 1, max: 5 },
      seed: { type: 'int', default: 1, min: 1, max: 2147483647 },
    },
    body: [
      { op: 'fill', min: [-2, 0, -2], max: [2, 1, 2], block: 'minecraft:stone' },
      { op: 'let', name: 'h', value: 'height' },
      {
        op: 'repeat',
        index: 'i',
        count: 'h',
        body: [
          { op: 'let', name: 'row', value: ['+', 'i', 1] },
          {
            op: 'if',
            test: ['<', 'i', 2],
            then: [
              {
                op: 'fill',
                min: [-2, 'row', 0],
                max: [2, ['+', 'row', 1], 1],
                block: 'minecraft:stone_bricks',
              },
            ],
            else: [{ op: 'set', at: [0, 'row', 0], block: 'minecraft:glass' }],
          },
        ],
      },
      { op: 'anchor', name: 'entrance', at: [0, 1, -2] },
    ],
  };
}

function parse(program: unknown, limits?: Partial<ProgramLimits>) {
  return parseProgram(JSON.stringify(program), limits);
}

test('parseProgram publicly exports schema types and returns a stepped definition', () => {
  const text = JSON.stringify(validProgram());
  const definition = parseProgram(text);
  assert.equal(definition.id, 'program-wall');
  assert.equal(definition.name, 'program-wall');
  assert.deepEqual(definition.bounds, { min: [-2, 0, -2], max: [2, 6, 2] });
  assert.equal(typeof definition.build, 'function');
  assert.equal(typeof definition.buildSteps, 'function');
  assert.deepEqual(definition.params?.height, { type: 'int', default: 3, min: 1, max: 5 });
  assert.deepEqual(definition.params?.seed, { type: 'int', default: 1, min: 1, max: 2147483647 });
  assert.equal(DEFAULT_PROGRAM_LIMITS.maxBytes, 65536);
  assert.equal(PROGRAM_COORDINATE_LIMIT, 1_000_000);

  const program: ProgramV1 = validProgram();
  const expr: Expr = ['+', 1, 2];
  const point: Point = [expr, 0, 0];
  const instruction: Instruction = { op: 'anchor', name: 'spawn', at: point };
  const limits: Partial<ProgramLimits> = { maxBytes: DEFAULT_PROGRAM_LIMITS.maxBytes };
  assert.ok(program.version === 1 && instruction.op === 'anchor' && limits.maxBytes);
});

test('parsed programs run through the stepped runtime with anchors and optional seed', () => {
  const wall = parse(validProgram());
  const generated = generateBuilding(wall, { height: 2 });
  assert.deepEqual(generated.args, { height: 2, seed: 1 });
  assert.deepEqual(generated.anchors, { entrance: [0, 1, -2] });
  assert.equal(generated.world.get(-2, 0, -2)?.name, 'minecraft:stone');
  assert.equal(generated.world.get(0, 1, 0)?.name, 'minecraft:stone_bricks');
  const direct = wall.build({ height: 2, seed: 1 });
  assert.ok(direct instanceof Structure);
  assert.deepEqual(direct.snapshot(), generated.world.snapshot());

  const program: ProgramV1 = {
    version: 1,
    id: 'program-floor',
    bounds: { min: [0, 0, 0], max: [6, 1, 6] },
    body: [
      { op: 'let', name: 'x', value: ['rand', 0, 6] },
      { op: 'let', name: 'z', value: ['rand', 0, 6] },
      { op: 'set', at: ['x', 0, 'z'], block: 'minecraft:gold_block' },
      { op: 'anchor', name: 'spawn', at: [0, 0, 0] },
    ],
  };
  const floor = parse(program);
  const a = generateBuilding(floor);
  const b = generateBuilding(floor);
  assert.deepEqual(a.args, { seed: 1 });
  assert.deepEqual(a.anchors, { spawn: [0, 0, 0] });
  assert.deepEqual(a.world.snapshot(), b.world.snapshot());
  const seeded = generateBuilding(floor, { seed: 7 });
  assert.deepEqual(seeded.args, { seed: 7 });
  assert.equal(seeded.world.inspect().occupied, 1);
});

test('unsafe object-to-string payloads raise ProgramError instead of native TypeError', () => {
  const base = () => JSON.parse(JSON.stringify(validProgram())) as Record<string, any>;
  const badValue = { toString: null };

  expectProgramError(() => parse({ ...base(), version: badValue }), 'INVALID', '$.version');
  expectProgramError(
    () => parse({ ...base(), body: [{ op: 'set', at: [0, 0, 0], block: badValue }] }),
    'INVALID',
    '$.body[0].block',
  );
  expectProgramError(
    () => parse({ ...base(), body: [{ op: 'let', name: 'x', value: [badValue, 1, 2] }] }),
    'INVALID',
    '$.body[0].value[0]',
  );
  expectProgramError(
    () => parse({ ...base(), body: [{ op: 'anchor', name: badValue, at: [0, 0, 0] }] }),
    'INVALID',
    '$.body[0].name',
  );
  expectProgramError(
    () => parse({ ...base(), body: [{ op: badValue }] }),
    'INVALID',
    '$.body[0].op',
  );
  // The thrown error must always be a ProgramError, never an accidental TypeError.
  try {
    parse({ ...base(), body: [{ op: 'let', name: 'x', value: [badValue, 1, 2] }] });
    assert.fail('expected ProgramError');
  } catch (error) {
    assert.ok(error instanceof ProgramError);
    assert.equal(error.code, 'INVALID');
  }
});

test('default program limits are immutable and limit overrides never mutate them', () => {
  assert.ok(Object.isFrozen(DEFAULT_PROGRAM_LIMITS));
  const snapshot = { ...DEFAULT_PROGRAM_LIMITS };
  assert.throws(() => {
    (DEFAULT_PROGRAM_LIMITS as { maxBytes: number }).maxBytes = 1;
  }, TypeError);
  assert.deepEqual(DEFAULT_PROGRAM_LIMITS, snapshot);

  parse(validProgram(), { maxNodes: 2000, maxBytes: 60000 });
  assert.deepEqual(DEFAULT_PROGRAM_LIMITS, snapshot);
  assert.ok(Object.isFrozen(DEFAULT_PROGRAM_LIMITS));
});

test('seed is an optional parameter defaulting to 1 when not declared', () => {
  const base = validProgram();
  delete base.params;
  base.body = [];
  const definition = parse(base);
  assert.deepEqual(definition.params?.seed, { type: 'int', default: 1 });

  const program: ProgramV1 = {
    version: 1,
    id: 'program-floor',
    bounds: { min: [0, 0, 0], max: [6, 1, 6] },
    body: [
      { op: 'let', name: 'x', value: ['rand', 0, 6] },
      { op: 'let', name: 'z', value: ['rand', 0, 6] },
      { op: 'set', at: ['x', 0, 'z'], block: 'minecraft:gold_block' },
      { op: 'anchor', name: 'spawn', at: [0, 0, 0] },
    ],
  };
  const parsed = parseProgram(JSON.stringify(program));
  assert.deepEqual(parsed.params?.seed, { type: 'int', default: 1 });

  const withParams: ProgramV1 = { ...program, params: { seed: { type: 'int', default: 7, min: 1, max: 99 } } };
  assert.deepEqual(parseProgram(JSON.stringify(withParams)).params?.seed, {
    type: 'int',
    default: 7,
    min: 1,
    max: 99,
  });
});

test('JSON syntax, byte length, depth pre-scan, node count, and limits reject before execution', () => {
  expectProgramError(() => parseProgram('{'), 'SYNTAX', '$');
  expectProgramError(() => parseProgram('{"version":1,}'), 'SYNTAX', '$');
  expectProgramError(() => parseProgram(JSON.stringify(validProgram()) + ' trailing'), 'SYNTAX', '$');

  const text = JSON.stringify(validProgram());
  expectProgramError(() => parseProgram(text, { maxBytes: 16 }), 'LIMIT', '$');
  expectProgramError(() => parseProgram(JSON.stringify({ x: '😀😀' }), { maxBytes: 9 }), 'LIMIT', '$');
  // Brackets inside JSON strings do not count toward nesting depth.
  const quoted = JSON.stringify({
    version: 1,
    id: 'ok',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    body: [],
    note: '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[',
  });
  expectProgramError(() => parseProgram(quoted, { maxDepth: 5 }), 'INVALID', /note/);
  let deep = '0';
  for (let i = 0; i < 8; i++) deep = `[${deep}]`;
  expectProgramError(() => parseProgram(deep, { maxDepth: 5 }), 'LIMIT', '$');

  expectProgramError(() => parse(validProgram(), { maxNodes: 20 }), 'LIMIT');

  expectProgramError(() => parse(validProgram(), { maxBytes: DEFAULT_PROGRAM_LIMITS.maxBytes + 1 }), 'INVALID', 'limits.maxBytes');
  expectProgramError(() => parse(validProgram(), { maxDepth: -1 }), 'INVALID', 'limits.maxDepth');
  expectProgramError(() => parse(validProgram(), { maxDepth: 0 }), 'LIMIT', '$');
  expectProgramError(() => parse(validProgram(), { maxBytes: 0 }), 'LIMIT', '$');
  expectProgramError(() => parse(validProgram(), { opsPerStep: 0 }), 'INVALID', 'limits.opsPerStep');
  expectProgramError(() => parse(validProgram(), { maxNodes: 1.5 }), 'INVALID', 'limits.maxNodes');
  expectProgramError(() => parse(validProgram(), { unknown: 1 } as unknown as Partial<ProgramLimits>), 'INVALID', 'limits.unknown');
  expectProgramError(() => parseProgram(42 as unknown as string), 'INVALID', '$');
  // Lowering a limit to a still-sufficient value is allowed.
  assert.equal(parse(validProgram(), { maxNodes: 2000 }).id, 'program-wall');
});

test('strict root, bounds, params, and identifier validation rejects unknown keys and malformed values', () => {
  const base = () => JSON.parse(JSON.stringify(validProgram())) as Record<string, any>;
  expectProgramError(() => parse({ ...base(), extra: 1 }), 'INVALID', '$.extra');
  expectProgramError(() => parse({ ...base(), version: 2 }), 'INVALID', '$.version');
  expectProgramError(() => parse({ ...base(), id: 'Bad_ID' }), 'INVALID', '$.id');
  expectProgramError(() => parse({ ...base(), bounds: { min: [0, 0, 0], max: [1, 1, 1], extra: true } }), 'INVALID', '$.bounds.extra');
  expectProgramError(() => parse({ ...base(), bounds: { min: [0, 0, 0], max: [0, 1, 1] } }), 'INVALID', '$.bounds');
  expectProgramError(() => parse({ ...base(), bounds: { min: [0.5, 0, 0], max: [1, 1, 1] } }), 'INVALID', '$.bounds.min[0]');
  expectProgramError(() => parse({ ...base(), bounds: { min: [-1000001, 0, 0], max: [1, 1, 1] } }), 'INVALID', '$.bounds.min[0]');
  expectProgramError(
    () => parse({ ...base(), bounds: { min: [0, 0, 0], max: [PROGRAM_COORDINATE_LIMIT + 1, 1, 1] } }),
    'INVALID',
    '$.bounds.max[0]',
  );
  expectProgramError(() => parse({ ...base(), body: {} }), 'INVALID', '$.body');
  expectProgramError(() => parse({ ...base(), params: [] }), 'INVALID', '$.params');
  expectProgramError(
    () => parse({ ...base(), params: { 'bad name': { type: 'int', default: 1, min: 0, max: 2 } } }),
    'INVALID',
    /params/,
  );
  expectProgramError(
    () => parse({ ...base(), params: { constructor: { type: 'int', default: 1, min: 0, max: 2 } } }),
    'INVALID',
    /params\.constructor/,
  );
  expectProgramError(
    () => parse({ ...base(), params: { x: { type: 'number', default: 1, min: 0, max: 2 } } }),
    'INVALID',
    '$.params.x.type',
  );
  expectProgramError(
    () => parse({ ...base(), params: { x: { type: 'int', default: 1, min: 0, max: 2, extra: 1 } } }),
    'INVALID',
    '$.params.x.extra',
  );
  expectProgramError(
    () => parse({ ...base(), params: { x: { type: 'int', default: 1, min: 3, max: 2 } } }),
    'INVALID',
    '$.params.x',
  );
  expectProgramError(
    () => parse({ ...base(), params: { x: { type: 'int', default: 5, min: 0, max: 2 } } }),
    'INVALID',
    '$.params.x.default',
  );
});

test('instruction whitelist, expressions, points, blocks, and anchors are strictly validated', () => {
  const bounds = { min: [0, 0, 0], max: [8, 8, 8] };
  const one = (instruction: unknown, extra: Record<string, unknown> = {}) =>
    parse({ version: 1, id: 'one', bounds, body: [instruction], ...extra });

  expectProgramError(() => one('fill'), 'INVALID', '$.body[0]');
  expectProgramError(() => one({ op: 'nope' }), 'INVALID', '$.body[0].op');
  expectProgramError(() => one({ op: null }), 'INVALID', '$.body[0].op');
  expectProgramError(() => one({ op: 'fill', min: [0, 0, 0], max: [1, 1, 1], block: 'minecraft:stone', extra: 1 }), 'INVALID', '$.body[0].extra');
  expectProgramError(() => one({ op: 'let', name: 'x', value: 1.5 }), 'INVALID', '$.body[0].value');
  expectProgramError(() => one({ op: 'let', name: 'x', value: true }), 'INVALID', '$.body[0].value');
  expectProgramError(() => one({ op: 'let', name: 'x', value: ['+', 1] }), 'INVALID', '$.body[0].value');
  expectProgramError(() => one({ op: 'let', name: 'x', value: ['**', 1, 2] }), 'INVALID', '$.body[0].value[0]');
  expectProgramError(() => one({ op: 'let', name: 'x', value: 'missing' }), 'INVALID', '$.body[0].value');
  expectProgramError(() => one({ op: 'let', name: 'x', value: 'constructor' }), 'INVALID', '$.body[0].value');
  expectProgramError(() => one({ op: 'set', at: [0, 0], block: 'minecraft:stone' }), 'INVALID', '$.body[0].at');
  expectProgramError(() => one({ op: 'set', at: [1000001, 0, 0], block: 'minecraft:stone' }), 'INVALID', '$.body[0].at[0]');
  expectProgramError(
    () => one({ op: 'set', at: [['+', 1000001, 0], 0, 0], block: 'minecraft:stone' }),
    'INVALID',
    '$.body[0].at[0][1]',
  );
  expectProgramError(() => one({ op: 'set', at: [0, 0, 0], block: 'stone' }), 'INVALID', '$.body[0].block');
  expectProgramError(() => one({ op: 'set', at: [0, 0, 0], block: 'Minecraft:stone' }), 'INVALID', '$.body[0].block');
  expectProgramError(() => one({ op: 'set', at: [0, 0, 0], block: 'minecraft:' }), 'INVALID', '$.body[0].block');
  expectProgramError(() => one({ op: 'anchor', name: '', at: [0, 0, 0] }), 'INVALID', '$.body[0].name');
  expectProgramError(() => one({ op: 'anchor', name: 'bad name', at: [0, 0, 0] }), 'INVALID', '$.body[0].name');
  expectProgramError(() => one({ op: 'anchor', name: 'constructor', at: [0, 0, 0] }), 'INVALID', '$.body[0].name');

  // Valid namespaced custom blocks and edge coordinates at ±1,000,000 are accepted.
  const valid = one({
    op: 'fill',
    min: [-1000000, 0, 0],
    max: [1, 1, 1],
    block: 'bewright_smoke:not_a_real_block',
  });
  assert.equal(valid.id, 'one');
});

test('expressions use lexical scope, declarations before use, no same-scope duplicates, and reject prototype names', () => {
  const bounds = { min: [0, 0, 0], max: [8, 8, 8] };
  const prog = (body: unknown[]) => ({ version: 1, id: 'scope', bounds, body });

  expectProgramError(
    () => parse(prog([{ op: 'set', at: ['x', 0, 0], block: 'minecraft:stone' }, { op: 'let', name: 'x', value: 1 }])),
    'INVALID',
    '$.body[0].at[0]',
  );
  expectProgramError(
    () => parse(prog([{ op: 'let', name: 'x', value: 1 }, { op: 'let', name: 'x', value: 2 }])),
    'INVALID',
    '$.body[1].name',
  );
  expectProgramError(
    () => parse(prog([{ op: 'let', name: 'x', value: 'x' }])),
    'INVALID',
    '$.body[0].value',
  );
  expectProgramError(
    () => parse(prog([{ op: 'if', test: 1, then: [{ op: 'let', name: 'x', value: 1 }] }, { op: 'set', at: ['x', 0, 0], block: 'minecraft:stone' }])),
    'INVALID',
    '$.body[1].at[0]',
  );
  expectProgramError(
    () => parse(prog([{ op: 'repeat', index: 'i', count: 2, body: [{ op: 'let', name: 'i', value: 1 }] }])),
    'INVALID',
    '$.body[0].body[0].name',
  );
  expectProgramError(
    () => parse(prog([{ op: 'repeat', index: 'i', count: 2, body: [] }, { op: 'set', at: ['i', 0, 0], block: 'minecraft:stone' }])),
    'INVALID',
    '$.body[1].at[0]',
  );
  for (const bad of ['__proto__', 'prototype', 'constructor', 'toString', 'hasOwnProperty']) {
    expectProgramError(
      () => parse(prog([{ op: 'let', name: bad, value: 1 }])),
      'INVALID',
      '$.body[0].name',
    );
    expectProgramError(
      () => parse(prog([{ op: 'repeat', index: bad, count: 1, body: [] }])),
      'INVALID',
      '$.body[0].index',
    );
  }

  // Loop index is visible in the body and can shadow an outer name in a child scope.
  const valid = parse(
    prog([
      { op: 'let', name: 'x', value: 1 },
      {
        op: 'repeat',
        index: 'i',
        count: 2,
        body: [
          { op: 'let', name: 'y', value: ['+', 'i', 'x'] },
          { op: 'if', test: ['==', 'y', 1], then: [{ op: 'let', name: 'x', value: 9 }] },
          { op: 'set', at: ['y', 0, 'i'], block: 'minecraft:stone' },
        ],
      },
    ]),
  );
  assert.equal(valid.id, 'scope');
});

test('nested repeat/if instructions and all expression operators parse deterministically', () => {
  const program = {
    version: 1,
    id: 'nested',
    bounds: { min: [-4, 0, -4], max: [4, 4, 4] },
    params: { n: { type: 'int', default: 2, min: 0, max: 4 } },
    body: [
      { op: 'let', name: 'a', value: ['+', 1, ['*', 2, 3]] },
      { op: 'let', name: 'b', value: ['%', 'a', 5] },
      { op: 'let', name: 'c', value: ['rand', 0, 'n'] },
      {
        op: 'repeat',
        index: 'i',
        count: 'n',
        body: [
          {
            op: 'if',
            test: ['==', ['<', 'i', 'b'], 1],
            then: [{ op: 'set', at: ['i', ['-', 'c', 1], 0], block: 'minecraft:air' }],
            else: [{ op: 'fill', min: [0, 0, 0], max: [1, 1, 1], block: 'minecraft:stone' }],
          },
        ],
      },
      { op: 'anchor', name: 'exit_1', at: ['a', 'b', 'c'] },
    ],
  };
  const definition = parse(program);
  assert.equal(definition.id, 'nested');
  assert.deepEqual(definition.params?.seed, { type: 'int', default: 1 });
  assert.equal(definition.params?.n?.default, 2);
});
