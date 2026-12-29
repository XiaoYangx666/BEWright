import type { Box } from '@bewright/core';
import { defineSteppedBuilding, type SteppedBuildingDefinition } from './stepped.js';
import { executeProgram } from './program-execute.js';
import {
  DEFAULT_PROGRAM_LIMITS,
  PROGRAM_COORDINATE_LIMIT,
  ProgramError,
  type Expr,
  type ExprOperator,
  type Instruction,
  type Point,
  type ProgramLimits,
  type ProgramParam,
  type ProgramV1,
} from './program-schema.js';

export * from './program-schema.js';

const PROGRAM_ID = /^[a-z0-9][a-z0-9-]*$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ANCHOR_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const NAMESPACED_BLOCK = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const EXPR_OPS = new Set(['+', '-', '*', '%', '<', '==', 'rand']);
const LIMIT_KEYS: readonly (keyof ProgramLimits)[] = [
  'maxBytes',
  'maxDepth',
  'maxNodes',
  'maxOperations',
  'maxIterations',
  'maxBlocks',
  'maxChunks',
  'maxAnchors',
  'opsPerStep',
];

function fail(code: ProgramError['code'], path: string, message: string): never {
  throw new ProgramError(code, path, message);
}

/** Short, never-throwing description for untrusted JSON values. */
function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    const clipped = value.length > 48 ? `${value.slice(0, 45)}...` : value;
    return JSON.stringify(clipped);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null)
    return String(value);
  if (Array.isArray(value)) return `[array(${value.length})]`;
  return typeof value === 'object' ? '[object]' : `<${typeof value}>`;
}

function joinPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function indexPath(path: string, index: number): string {
  return `${path}[${index}]`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isForbiddenName(name: string): boolean {
  return name === '__proto__' || name === 'prototype' || name in Object.prototype;
}

function assertAllowedKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(object)) {
    if (!allowedSet.has(key)) fail('INVALID', joinPath(path, key), `Unknown field: ${key}`);
  }
}

function resolveLimits(overrides: Partial<ProgramLimits> | undefined): ProgramLimits {
  if (overrides === undefined) return Object.freeze({ ...DEFAULT_PROGRAM_LIMITS });
  if (!isPlainObject(overrides))
    fail('INVALID', 'limits', 'Program limits must be an object when provided');
  for (const key of Object.keys(overrides)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key))
      fail('INVALID', `limits.${key}`, `Unknown program limit: ${key}`);
  }
  const resolved = { ...DEFAULT_PROGRAM_LIMITS };
  for (const key of LIMIT_KEYS) {
    const value = overrides[key];
    if (value === undefined) continue;
    const minimum = key === 'opsPerStep' ? 1 : 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
      fail(
        'INVALID',
        `limits.${key}`,
        `Limit ${key} must be a ${minimum === 1 ? 'positive' : 'non-negative'} safe integer`,
      );
    if (value > DEFAULT_PROGRAM_LIMITS[key])
      fail('INVALID', `limits.${key}`, `Limit ${key} cannot exceed default ${DEFAULT_PROGRAM_LIMITS[key]}`);
    resolved[key] = value;
  }
  return Object.freeze(resolved);
}

/** Count UTF-8 bytes without TextEncoder (unavailable in the Bedrock script host). */
function utf8ByteLength(text: string, maxBytes: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > maxBytes) break;
  }
  return bytes;
}

/** Pre-scan container nesting so JSON.parse never sees text beyond maxDepth. */
function assertDepth(text: string, maxDepth: number): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth > maxDepth) fail('LIMIT', '$', `Program nesting depth exceeds maxDepth (${maxDepth})`);
    } else if ((ch === '}' || ch === ']') && depth > 0) {
      depth--;
    }
  }
}

function countNodes(value: unknown, path: string, counter: { count: number }, maxNodes: number): void {
  counter.count++;
  if (counter.count > maxNodes) fail('LIMIT', path, `Program exceeds maxNodes (${maxNodes})`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) countNodes(value[i], indexPath(path, i), counter, maxNodes);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>))
      countNodes(child, joinPath(path, key), counter, maxNodes);
  }
}

type Scope = {
  parent?: Scope;
  names: Set<string>;
};

function childScope(parent: Scope): Scope {
  return { parent, names: new Set() };
}

function hasVariable(scope: Scope, name: string): boolean {
  for (let current: Scope | undefined = scope; current; current = current.parent)
    if (current.names.has(name)) return true;
  return false;
}

function declareVariable(scope: Scope, name: string, path: string, kind: 'variable' | 'loop index'): void {
  if (typeof name !== 'string' || !VARIABLE_NAME.test(name))
    fail('INVALID', path, `Invalid ${kind} name: ${describeValue(name)}`);
  if (isForbiddenName(name))
    fail('INVALID', path, `${kind} name cannot be a prototype property: ${name}`);
  if (scope.names.has(name)) fail('INVALID', path, `Duplicate ${kind} declaration: ${name}`);
  scope.names.add(name);
}

function validatePoint(value: unknown, path: string, scope: Scope): Point {
  if (!Array.isArray(value) || value.length !== 3)
    fail('INVALID', path, 'Point must be an array of exactly three coordinate expressions');
  return value.map((item, index) =>
    validateExpr(item, indexPath(path, index), scope, true),
  ) as Point;
}

function validateExpr(value: unknown, path: string, scope: Scope, coordinate: boolean): Expr {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value))
      fail('INVALID', path, 'Expression number must be a safe integer');
    if (coordinate && Math.abs(value) > PROGRAM_COORDINATE_LIMIT)
      fail(
        'INVALID',
        path,
        `Coordinate literal must be within ±${PROGRAM_COORDINATE_LIMIT}: ${value}`,
      );
    return value;
  }
  if (typeof value === 'string') {
    if (!VARIABLE_NAME.test(value))
      fail('INVALID', path, `Invalid variable reference: ${value}`);
    if (isForbiddenName(value))
      fail('INVALID', path, `Variable reference cannot be a prototype property: ${value}`);
    if (!hasVariable(scope, value))
      fail('INVALID', path, `Variable used before declaration or unknown: ${value}`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length !== 3)
      fail('INVALID', path, 'Expression tuple must be [operator, left, right]');
    const op = value[0];
    if (typeof op !== 'string' || !EXPR_OPS.has(op))
      fail('INVALID', indexPath(path, 0), `Unsupported expression operator: ${describeValue(op)}`);
    const left = validateExpr(value[1], indexPath(path, 1), scope, coordinate);
    const right = validateExpr(value[2], indexPath(path, 2), scope, coordinate);
    const expression: [ExprOperator, Expr, Expr] = [op as ExprOperator, left, right];
    return expression;
  }
  fail('INVALID', path, 'Expression must be an integer, variable name, or operator tuple');
}

function validateParam(
  name: string,
  value: unknown,
  path: string,
): ProgramParam {
  if (!PARAM_NAME.test(name))
    fail('INVALID', path, `Invalid parameter name: ${name}`);
  if (isForbiddenName(name))
    fail('INVALID', path, `Parameter name cannot be a prototype property: ${name}`);
  if (!isPlainObject(value)) fail('INVALID', path, 'Parameter declaration must be an object');
  assertAllowedKeys(value, ['type', 'default', 'min', 'max'], path);
  if (value.type !== 'int') fail('INVALID', joinPath(path, 'type'), 'Parameter type must be "int"');
  for (const key of ['default', 'min', 'max'] as const) {
    const number = value[key];
    if (typeof number !== 'number' || !Number.isSafeInteger(number))
      fail('INVALID', joinPath(path, key), `Parameter ${key} must be a safe integer`);
  }
  const min = value.min as number;
  const max = value.max as number;
  const defaultValue = value.default as number;
  if (min > max) fail('INVALID', path, `Parameter ${name} has min > max`);
  if (defaultValue < min || defaultValue > max)
    fail('INVALID', joinPath(path, 'default'), `Parameter ${name} default must be within min..max`);
  return { type: 'int', default: defaultValue, min, max };
}

function validateBounds(value: unknown, path: string): Box {
  if (!isPlainObject(value)) fail('INVALID', path, 'bounds must be an object with min and max');
  assertAllowedKeys(value, ['min', 'max'], path);
  const readPoint = (raw: unknown, pointPath: string): [number, number, number] => {
    if (!Array.isArray(raw) || raw.length !== 3)
      fail('INVALID', pointPath, 'bounds point must contain three integers');
    return raw.map((item, index) => {
      if (typeof item !== 'number' || !Number.isSafeInteger(item))
        fail('INVALID', indexPath(pointPath, index), 'bounds coordinate must be a safe integer');
      if (Math.abs(item) > PROGRAM_COORDINATE_LIMIT)
        fail(
          'INVALID',
          indexPath(pointPath, index),
          `bounds coordinate must be within ±${PROGRAM_COORDINATE_LIMIT}`,
        );
      return item;
    }) as [number, number, number];
  };
  const min = readPoint(value.min, joinPath(path, 'min'));
  const max = readPoint(value.max, joinPath(path, 'max'));
  for (let axis = 0; axis < 3; axis++) {
    if (min[axis]! >= max[axis]!)
      fail('INVALID', path, `bounds must be nonempty on every axis (min < max)`);
  }
  return { min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]] };
}

function validateBlock(value: unknown, path: string): string {
  if (typeof value !== 'string' || !NAMESPACED_BLOCK.test(value))
    fail('INVALID', path, `Block must be a namespaced identifier: ${describeValue(value)}`);
  return value;
}

function validateAnchorName(value: unknown, path: string): string {
  if (typeof value !== 'string' || !ANCHOR_NAME.test(value))
    fail('INVALID', path, `Invalid anchor name: ${describeValue(value)}`);
  if (isForbiddenName(value))
    fail('INVALID', path, `Anchor name cannot be a prototype property: ${value}`);
  return value;
}

function validateInstruction(value: unknown, path: string, scope: Scope): Instruction {
  if (!isPlainObject(value)) fail('INVALID', path, 'Instruction must be an object');
  const op = value.op;
  if (typeof op !== 'string') fail('INVALID', joinPath(path, 'op'), 'Instruction needs a string op');
  switch (op) {
    case 'let': {
      assertAllowedKeys(value, ['op', 'name', 'value'], path);
      if (typeof value.name !== 'string')
        fail('INVALID', joinPath(path, 'name'), 'let name must be a string');
      const expr = validateExpr(value.value, joinPath(path, 'value'), scope, false);
      declareVariable(scope, value.name, joinPath(path, 'name'), 'variable');
      return { op: 'let', name: value.name, value: expr };
    }
    case 'repeat': {
      assertAllowedKeys(value, ['op', 'index', 'count', 'body'], path);
      if (typeof value.index !== 'string')
        fail('INVALID', joinPath(path, 'index'), 'repeat index must be a string');
      const count = validateExpr(value.count, joinPath(path, 'count'), scope, false);
      if (!VARIABLE_NAME.test(value.index))
        fail('INVALID', joinPath(path, 'index'), `Invalid loop index name: ${value.index}`);
      if (isForbiddenName(value.index))
        fail('INVALID', joinPath(path, 'index'), `Loop index name cannot be a prototype property: ${value.index}`);
      if (!Array.isArray(value.body))
        fail('INVALID', joinPath(path, 'body'), 'repeat body must be an array of instructions');
      const loopScope = childScope(scope);
      declareVariable(loopScope, value.index, joinPath(path, 'index'), 'loop index');
      const body: Instruction[] = [];
      for (let i = 0; i < value.body.length; i++)
        body.push(validateInstruction(value.body[i], indexPath(joinPath(path, 'body'), i), loopScope));
      return { op: 'repeat', index: value.index, count, body };
    }
    case 'if': {
      assertAllowedKeys(value, ['op', 'test', 'then', 'else'], path);
      const test = validateExpr(value.test, joinPath(path, 'test'), scope, false);
      if (!Array.isArray(value.then))
        fail('INVALID', joinPath(path, 'then'), 'if then must be an array of instructions');
      const thenScope = childScope(scope);
      const thenBody: Instruction[] = [];
      for (let i = 0; i < value.then.length; i++)
        thenBody.push(validateInstruction(value.then[i], indexPath(joinPath(path, 'then'), i), thenScope));
      let elseBody: Instruction[] | undefined;
      if (value.else !== undefined) {
        if (!Array.isArray(value.else))
          fail('INVALID', joinPath(path, 'else'), 'if else must be an array of instructions');
        const elseScope = childScope(scope);
        elseBody = [];
        for (let i = 0; i < value.else.length; i++)
          elseBody.push(validateInstruction(value.else[i], indexPath(joinPath(path, 'else'), i), elseScope));
      }
      return elseBody === undefined
        ? { op: 'if', test, then: thenBody }
        : { op: 'if', test, then: thenBody, else: elseBody };
    }
    case 'fill': {
      assertAllowedKeys(value, ['op', 'min', 'max', 'block'], path);
      const min = validatePoint(value.min, joinPath(path, 'min'), scope);
      const max = validatePoint(value.max, joinPath(path, 'max'), scope);
      const block = validateBlock(value.block, joinPath(path, 'block'));
      return { op: 'fill', min, max, block };
    }
    case 'set': {
      assertAllowedKeys(value, ['op', 'at', 'block'], path);
      const at = validatePoint(value.at, joinPath(path, 'at'), scope);
      const block = validateBlock(value.block, joinPath(path, 'block'));
      return { op: 'set', at, block };
    }
    case 'anchor': {
      assertAllowedKeys(value, ['op', 'name', 'at'], path);
      const name = validateAnchorName(value.name, joinPath(path, 'name'));
      const at = validatePoint(value.at, joinPath(path, 'at'), scope);
      return { op: 'anchor', name, at };
    }
    default:
      fail('INVALID', joinPath(path, 'op'), `Unsupported instruction op: ${op}`);
  }
}

function validateProgram(value: unknown): ProgramV1 {
  if (!isPlainObject(value)) fail('INVALID', '$', 'Program must be a JSON object');
  assertAllowedKeys(value, ['version', 'id', 'bounds', 'params', 'body'], '$');
  if (value.version !== 1) fail('INVALID', '$.version', `Unsupported program version: ${describeValue(value.version)}`);
  if (typeof value.id !== 'string' || !PROGRAM_ID.test(value.id))
    fail('INVALID', '$.id', 'Program id must be a lowercase slug');
  const bounds = validateBounds(value.bounds, '$.bounds');
  let params: Record<string, ProgramParam> | undefined;
  if (value.params !== undefined) {
    if (!isPlainObject(value.params)) fail('INVALID', '$.params', 'params must be an object');
    params = {};
    for (const [name, param] of Object.entries(value.params)) {
      params[name] = validateParam(name, param, joinPath('$.params', name));
    }
  }
  if (!Array.isArray(value.body)) fail('INVALID', '$.body', 'body must be an array of instructions');
  // Declared parameters plus optional `seed` (default 1) are in the root scope.
  const rootScope: Scope = { names: new Set(['seed', ...Object.keys(params ?? {})]) };
  const body: Instruction[] = [];
  for (let i = 0; i < value.body.length; i++)
    body.push(validateInstruction(value.body[i], indexPath('$.body', i), rootScope));
  return {
    version: 1,
    id: value.id,
    bounds,
    ...(params === undefined ? {} : { params }),
    body,
  };
}

/**
 * Parse and statically validate one JSON ProgramV1 document.
 *
 * Only JSON text is accepted; UTF-8 size and container depth are checked
 * before JSON.parse. Limits can only be lowered below their defaults. The
 * returned definition exposes the program through the public stepped-building
 * API, with `executeProgram` lazily running it.
 */
export function parseProgram(
  text: string,
  limits?: Partial<ProgramLimits>,
): SteppedBuildingDefinition {
  const resolvedLimits = resolveLimits(limits);
  if (typeof text !== 'string') fail('INVALID', '$', 'Program source must be a string');
  const bytes = utf8ByteLength(text, resolvedLimits.maxBytes);
  if (bytes > resolvedLimits.maxBytes)
    fail('LIMIT', '$', `Program exceeds maxBytes (${resolvedLimits.maxBytes})`);
  assertDepth(text, resolvedLimits.maxDepth);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : describeValue(error);
    fail('SYNTAX', '$', `Invalid JSON: ${reason}`);
  }
  countNodes(parsed, '$', { count: 0 }, resolvedLimits.maxNodes);
  const program = validateProgram(parsed);
  const declaredParams = program.params ?? {};
  const hasSeed = Object.hasOwn(declaredParams, 'seed');
  const definitionParams: Record<string, { type: 'int'; default: number; min?: number; max?: number }> = {
    ...declaredParams,
  };
  if (!hasSeed) definitionParams.seed = { type: 'int', default: 1 };
  const executionProgram: ProgramV1 = {
    ...program,
    params: hasSeed
      ? declaredParams
      : {
          ...declaredParams,
          seed: {
            type: 'int',
            default: 1,
            min: Number.MIN_SAFE_INTEGER,
            max: Number.MAX_SAFE_INTEGER,
          },
        },
  };
  return defineSteppedBuilding({
    id: program.id,
    name: program.id,
    bounds: program.bounds,
    params: definitionParams,
    buildSteps: (args) => executeProgram(executionProgram, args, resolvedLimits),
  });
}
