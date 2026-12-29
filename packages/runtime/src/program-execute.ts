import { CHUNK, Structure, block, type Box, type Vec3 } from '@bewright/core';
import {
  ProgramError,
  type Expr,
  type Instruction,
  type Point,
  type ProgramLimits,
  type ProgramV1,
} from './program-schema.js';
import type { BuildingArgs, BuildingSteps } from './stepped.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ANCHOR_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const NAMESPACED_BLOCK = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

type MutableScope = Map<string, number>;
type Anchors = Record<string, Vec3>;

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function formatCoordinate(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

function isForbiddenName(name: string): boolean {
  return name === '__proto__' || name === 'prototype' || name in Object.prototype;
}

function assertIdentifier(value: unknown, path: string, label: string): asserts value is string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value))
    throw new ProgramError('INVALID', path, `${label} must be an identifier`);
  if (isForbiddenName(value))
    throw new ProgramError('INVALID', path, `${label} cannot be a prototype property: ${value}`);
}

function assertBlockName(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string' || !NAMESPACED_BLOCK.test(value))
    throw new ProgramError('INVALID', path, 'Block must be a namespaced block identifier');
}

function validateLimits(limits: ProgramLimits): void {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits))
    throw new ProgramError('INVALID', 'limits', 'Program limits are required');
  const names: Array<keyof ProgramLimits> = [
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
  for (const name of names) {
    const value = limits[name];
    if (!isSafeInteger(value) || value < 0)
      throw new ProgramError('INVALID', `limits.${name}`, `limits.${name} must be a non-negative safe integer`);
  }
  if (limits.opsPerStep < 1)
    throw new ProgramError('INVALID', 'limits.opsPerStep', 'limits.opsPerStep must be a positive safe integer');
}

function validateBox(box: unknown): asserts box is Box {
  if (!box || typeof box !== 'object')
    throw new ProgramError('INVALID', '$.bounds', 'Program bounds must be a half-open box');
  const candidate = box as Partial<Box>;
  if (
    !Array.isArray(candidate.min) ||
    !Array.isArray(candidate.max) ||
    candidate.min.length !== 3 ||
    candidate.max.length !== 3
  )
    throw new ProgramError('INVALID', '$.bounds', 'Program bounds must have 3-component min/max');
  for (const value of [...candidate.min, ...candidate.max]) {
    if (!isSafeInteger(value))
      throw new ProgramError('INVALID', '$.bounds', 'Program bounds must contain safe integers');
  }
  for (let axis = 0; axis < 3; axis++) {
    if (candidate.min[axis]! >= candidate.max[axis]!)
      throw new ProgramError('INVALID', `$.bounds.min[${axis}]`, 'Program bounds must be nonempty on every axis');
  }
}

function containsPoint(bounds: Box, point: Vec3): boolean {
  return (
    point[0] >= bounds.min[0] &&
    point[0] < bounds.max[0] &&
    point[1] >= bounds.min[1] &&
    point[1] < bounds.max[1] &&
    point[2] >= bounds.min[2] &&
    point[2] < bounds.max[2]
  );
}

function checkProduct(a: number, b: number, path: string, label: string): number {
  const result = a * b;
  if (!Number.isSafeInteger(result))
    throw new ProgramError('LIMIT', path, `${label} exceeds safe integer range`);
  return result;
}

function checkDifference(a: number, b: number, path: string, label: string): number {
  const result = a - b;
  if (!Number.isSafeInteger(result))
    throw new ProgramError('LIMIT', path, `${label} exceeds safe integer range`);
  return result;
}

function chunkKey(cx: number, cy: number, cz: number): string {
  return `${cx},${cy},${cz}`;
}

/**
 * Execute a validated ProgramV1 as a cooperative generator.
 *
 * Every instruction and expression node is charged to maxOperations, every
 * loop iteration (including empty loops) to maxIterations, geometry to
 * maxBlocks/maxChunks before allocation, and anchors to maxAnchors. Work is
 * sliced into yields after at most opsPerStep operations/cells so Bedrock
 * adapters can drive it across ticks.
 */
export function executeProgram(program: ProgramV1, args: BuildingArgs, limits: ProgramLimits): BuildingSteps {
  return runProgram(program, args, limits);
}

function* runProgram(program: ProgramV1, args: BuildingArgs, limits: ProgramLimits): BuildingSteps {
  validateLimits(limits);
  if (!program || typeof program !== 'object')
    throw new ProgramError('INVALID', '$', 'Program must be an object');
  if (program.version !== 1)
    throw new ProgramError('INVALID', '$.version', `Unsupported program version: ${String(program.version)}`);
  if (typeof program.id !== 'string' || !program.id)
    throw new ProgramError('INVALID', '$.id', 'Program id must be a non-empty string');
  validateBox(program.bounds);
  if (!Array.isArray(program.body))
    throw new ProgramError('INVALID', '$.body', 'Program body must be an instruction array');

  const bounds = program.bounds;
  const world = new Structure();
  const anchors: Anchors = {};
  const touchedChunks = new Set<string>();
  const scopeStack: MutableScope[] = [new Map<string, number>()];

  let operations = 0;
  let iterations = 0;
  let blocksWritten = 0;
  let workSinceYield = 0;

  const argObject = args && typeof args === 'object' ? args : {};
  const rawSeed = argObject.seed;
  let seed: number;
  if (rawSeed === undefined) seed = 1;
  else if (isSafeInteger(rawSeed)) seed = rawSeed;
  else throw new ProgramError('INVALID', 'args.seed', 'args.seed must be a safe integer');

  // Validate program parameters and seed the root scope. `seed` is always an
  // implicit root variable (default 1 when no parameter declares it).
  if (program.params !== undefined) {
    if (!program.params || typeof program.params !== 'object' || Array.isArray(program.params))
      throw new ProgramError('INVALID', '$.params', 'Program params must be an object');
    for (const [name, param] of Object.entries(program.params)) {
      const path = `$.params.${name}`;
      assertIdentifier(name, path, 'Parameter name');
      if (!param || typeof param !== 'object' || Array.isArray(param))
        throw new ProgramError('INVALID', path, `Parameter ${name} must be an object`);
      if (param.type !== 'int')
        throw new ProgramError('INVALID', `${path}.type`, `Parameter ${name} must have type int`);
      if (
        !isSafeInteger(param.default) ||
        !isSafeInteger(param.min) ||
        !isSafeInteger(param.max) ||
        param.min > param.default ||
        param.default > param.max
      )
        throw new ProgramError('INVALID', path, `Parameter ${name} needs min <= default <= max safe integers`);
      const override = argObject[name];
      const value = override === undefined ? param.default : override;
      if (!isSafeInteger(value) || value < param.min || value > param.max)
        throw new ProgramError(
          'INVALID',
          `args.${name}`,
          `Parameter ${name} must be an integer between ${param.min} and ${param.max}`,
        );
      scopeStack[0]!.set(name, value);
      if (name === 'seed') seed = value;
    }
  }
  scopeStack[0]!.set('seed', seed);
  let randomState = seed >>> 0;

  function random53(): number {
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    const high = randomState >>> 5;
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    const low = randomState >>> 6;
    return high * 67_108_864 + low;
  }

  function lookupVariable(name: string, path: string): number {
    for (let index = scopeStack.length - 1; index >= 0; index--) {
      const scope = scopeStack[index]!;
      if (scope.has(name)) return scope.get(name)!;
    }
    throw new ProgramError('RUNTIME', path, `Unknown variable: ${name}`);
  }

  function* spendWork(): Generator<void, void, void> {
    workSinceYield++;
    if (workSinceYield >= limits.opsPerStep) {
      workSinceYield = 0;
      yield;
    }
  }

  function* chargeOperation(path: string): Generator<void, void, void> {
    if (operations >= limits.maxOperations)
      throw new ProgramError('LIMIT', path, `Operation limit ${limits.maxOperations} exceeded`);
    operations++;
    yield* spendWork();
  }

  function* evalExpr(expr: Expr, path: string): Generator<void, number, void> {
    yield* chargeOperation(path);
    if (typeof expr === 'number') {
      if (!Number.isSafeInteger(expr))
        throw new ProgramError('INVALID', path, 'Expression numbers must be safe integers');
      return expr;
    }
    if (typeof expr === 'string') {
      if (!IDENTIFIER.test(expr))
        throw new ProgramError('INVALID', path, `Invalid variable reference: ${expr}`);
      return lookupVariable(expr, path);
    }
    if (!Array.isArray(expr) || expr.length !== 3)
      throw new ProgramError(
        'INVALID',
        path,
        'Expression must be a number, variable name, or [op, left, right]',
      );
    const [op, leftExpr, rightExpr] = expr as [unknown, Expr, Expr];
    if (op !== '+' && op !== '-' && op !== '*' && op !== '%' && op !== '<' && op !== '==' && op !== 'rand')
      throw new ProgramError('INVALID', `${path}[0]`, `Unknown expression operator: ${String(op)}`);

    const left = yield* evalExpr(leftExpr, `${path}[1]`);
    const right = yield* evalExpr(rightExpr, `${path}[2]`);

    if (op === '<') return left < right ? 1 : 0;
    if (op === '==') return left === right ? 1 : 0;

    if (op === 'rand') {
      if (left >= right)
        throw new ProgramError('RUNTIME', path, `rand requires min < max, got [${left}, ${right})`);
      const span = right - left;
      if (!Number.isSafeInteger(span) || span <= 0)
        throw new ProgramError('RUNTIME', path, `rand range exceeds safe integers: [${left}, ${right})`);
      const offset = Math.floor((random53() / 9_007_199_254_740_992) * span);
      const value = left + offset;
      if (!Number.isSafeInteger(value))
        throw new ProgramError('RUNTIME', path, 'rand result is not a safe integer');
      return value;
    }

    let result: number;
    if (op === '+') result = left + right;
    else if (op === '-') result = left - right;
    else if (op === '*') result = left * right;
    else {
      if (right === 0) throw new ProgramError('RUNTIME', path, 'Modulo by zero');
      result = left % right;
    }
    if (!Number.isSafeInteger(result))
      throw new ProgramError('RUNTIME', path, `Integer arithmetic overflow: ${left} ${op} ${right}`);
    return result;
  }

  function* evalPoint(point: Point, path: string): Generator<void, Vec3, void> {
    if (!Array.isArray(point) || point.length !== 3)
      throw new ProgramError('INVALID', path, 'Point must be [x, y, z] expressions');
    const x = yield* evalExpr(point[0]!, `${path}[0]`);
    const y = yield* evalExpr(point[1]!, `${path}[1]`);
    const z = yield* evalExpr(point[2]!, `${path}[2]`);
    return [x, y, z];
  }

  function ensureChunkBudgetForBox(min: Vec3, max: Vec3, path: string): void {
    const cxMin = Math.floor(min[0] / CHUNK);
    const cyMin = Math.floor(min[1] / CHUNK);
    const czMin = Math.floor(min[2] / CHUNK);
    const cxMax = Math.floor((max[0] - 1) / CHUNK);
    const cyMax = Math.floor((max[1] - 1) / CHUNK);
    const czMax = Math.floor((max[2] - 1) / CHUNK);
    const xCount = checkDifference(cxMax, cxMin, path, 'Chunk range') + 1;
    const yCount = checkDifference(cyMax, cyMin, path, 'Chunk range') + 1;
    const zCount = checkDifference(czMax, czMin, path, 'Chunk range') + 1;
    if (!Number.isSafeInteger(xCount) || !Number.isSafeInteger(yCount) || !Number.isSafeInteger(zCount))
      throw new ProgramError('LIMIT', path, `Chunk limit ${limits.maxChunks} exceeded`);
    const boxChunks = checkProduct(checkProduct(xCount, yCount, path, 'Chunk count'), zCount, path, 'Chunk count');
    if (boxChunks > limits.maxChunks)
      throw new ProgramError('LIMIT', path, `Chunk limit ${limits.maxChunks} exceeded`);
    let newChunks = 0;
    for (let cx = cxMin; cx <= cxMax; cx++) {
      for (let cy = cyMin; cy <= cyMax; cy++) {
        for (let cz = czMin; cz <= czMax; cz++) {
          if (touchedChunks.has(chunkKey(cx, cy, cz))) continue;
          newChunks++;
          if (touchedChunks.size + newChunks > limits.maxChunks)
            throw new ProgramError('LIMIT', path, `Chunk limit ${limits.maxChunks} exceeded`);
        }
      }
    }
  }

  function ensureChunkBudgetForPoint(point: Vec3, path: string): void {
    const key = chunkKey(
      Math.floor(point[0] / CHUNK),
      Math.floor(point[1] / CHUNK),
      Math.floor(point[2] / CHUNK),
    );
    if (!touchedChunks.has(key) && touchedChunks.size >= limits.maxChunks)
      throw new ProgramError('LIMIT', path, `Chunk limit ${limits.maxChunks} exceeded`);
  }

  function* writeFill(
    min: Vec3,
    max: Vec3,
    state: ReturnType<typeof block>,
  ): Generator<void, void, void> {
    const [minX, minY, minZ] = min;
    const [maxX, maxY, maxZ] = max;
    for (let x = minX; x < maxX; x++) {
      for (let y = minY; y < maxY; y++) {
        for (let z = minZ; z < maxZ; z++) {
          yield* spendWork();
          world.set(x, y, z, state);
          touchedChunks.add(
            chunkKey(Math.floor(x / CHUNK), Math.floor(y / CHUNK), Math.floor(z / CHUNK)),
          );
        }
      }
    }
  }

  function* execInstructions(instructions: Instruction[], basePath: string): Generator<void, void, void> {
    if (!Array.isArray(instructions))
      throw new ProgramError('INVALID', basePath, 'Instruction block must be an array');
    for (let index = 0; index < instructions.length; index++) {
      const instruction = instructions[index]!;
      const path = `${basePath}[${index}]`;
      yield* chargeOperation(path);
      if (!instruction || typeof instruction !== 'object' || Array.isArray(instruction))
        throw new ProgramError('INVALID', path, 'Instruction must be an object');

      switch (instruction.op) {
        case 'let': {
          assertIdentifier(instruction.name, `${path}.name`, 'let name');
          const value = yield* evalExpr(instruction.value, `${path}.value`);
          const scope = scopeStack[scopeStack.length - 1]!;
          if (scope.has(instruction.name))
            throw new ProgramError('RUNTIME', path, `Variable already declared: ${instruction.name}`);
          scope.set(instruction.name, value);
          break;
        }
        case 'repeat': {
          assertIdentifier(instruction.index, `${path}.index`, 'repeat index');
          if (!Array.isArray(instruction.body))
            throw new ProgramError('INVALID', `${path}.body`, 'repeat body must be an instruction array');
          const count = yield* evalExpr(instruction.count, `${path}.count`);
          if (count < 0)
            throw new ProgramError('RUNTIME', `${path}.count`, `repeat count must be non-negative, got ${count}`);
          if (count > limits.maxIterations - iterations)
            throw new ProgramError(
              'LIMIT',
              `${path}.count`,
              `Iteration limit ${limits.maxIterations} exceeded by repeat count ${count}`,
            );
          // Reserve the whole loop upfront so nested loops cannot spend the
          // same iteration budget before the outer loop accounts for it.
          iterations += count;
          for (let value = 0; value < count; value++) {
            yield* chargeOperation(path);
            const loopScope: MutableScope = new Map([[instruction.index, value]]);
            scopeStack.push(loopScope);
            try {
              yield* execInstructions(instruction.body, `${path}.body`);
            } finally {
              scopeStack.pop();
            }
          }
          break;
        }
        case 'if': {
          if (!Array.isArray(instruction.then))
            throw new ProgramError('INVALID', `${path}.then`, 'if then must be an instruction array');
          if (instruction.else !== undefined && !Array.isArray(instruction.else))
            throw new ProgramError('INVALID', `${path}.else`, 'if else must be an instruction array');
          const test = yield* evalExpr(instruction.test, `${path}.test`);
          if (test !== 0) {
            const branchScope: MutableScope = new Map();
            scopeStack.push(branchScope);
            try {
              yield* execInstructions(instruction.then, `${path}.then`);
            } finally {
              scopeStack.pop();
            }
          } else if (instruction.else) {
            const branchScope: MutableScope = new Map();
            scopeStack.push(branchScope);
            try {
              yield* execInstructions(instruction.else, `${path}.else`);
            } finally {
              scopeStack.pop();
            }
          }
          break;
        }
        case 'fill': {
          assertBlockName(instruction.block, `${path}.block`);
          const min = yield* evalPoint(instruction.min, `${path}.min`);
          const max = yield* evalPoint(instruction.max, `${path}.max`);
          for (let axis = 0; axis < 3; axis++) {
            if (min[axis]! >= max[axis]!)
              throw new ProgramError(
                'RUNTIME',
                path,
                `fill range must be nonempty half-open: ${formatCoordinate(min[axis])}..${formatCoordinate(max[axis])}`,
              );
            if (min[axis]! < bounds.min[axis]! || max[axis]! > bounds.max[axis]!)
              throw new ProgramError(
                'RUNTIME',
                path,
                `fill range ${min.map(formatCoordinate).join(',')}..${max.map(formatCoordinate).join(',')} is outside program bounds`,
              );
          }
          const dx = checkDifference(max[0], min[0], path, 'Fill width');
          const dy = checkDifference(max[1], min[1], path, 'Fill height');
          const dz = checkDifference(max[2], min[2], path, 'Fill depth');
          const volume = checkProduct(checkProduct(dx, dy, path, 'Fill volume'), dz, path, 'Fill volume');
          if (volume > limits.maxBlocks - blocksWritten)
            throw new ProgramError('LIMIT', path, `Block limit ${limits.maxBlocks} exceeded`);
          ensureChunkBudgetForBox(min, max, path);
          blocksWritten += volume;
          yield* writeFill(min, max, block(instruction.block));
          break;
        }
        case 'set': {
          assertBlockName(instruction.block, `${path}.block`);
          const at = yield* evalPoint(instruction.at, `${path}.at`);
          if (!containsPoint(bounds, at))
            throw new ProgramError(
              'RUNTIME',
              path,
              `set position ${at.map(formatCoordinate).join(',')} is outside program bounds`,
            );
          if (blocksWritten >= limits.maxBlocks)
            throw new ProgramError('LIMIT', path, `Block limit ${limits.maxBlocks} exceeded`);
          ensureChunkBudgetForPoint(at, path);
          blocksWritten++;
          yield* spendWork();
          world.set(at[0], at[1], at[2], block(instruction.block));
          touchedChunks.add(
            chunkKey(Math.floor(at[0] / CHUNK), Math.floor(at[1] / CHUNK), Math.floor(at[2] / CHUNK)),
          );
          break;
        }
        case 'anchor': {
          if (
            typeof instruction.name !== 'string' ||
            !ANCHOR_NAME.test(instruction.name) ||
            isForbiddenName(instruction.name)
          )
            throw new ProgramError('INVALID', `${path}.name`, 'Anchor name must be an identifier');
          const at = yield* evalPoint(instruction.at, `${path}.at`);
          if (!containsPoint(bounds, at))
            throw new ProgramError(
              'RUNTIME',
              path,
              `anchor ${instruction.name} at ${at.map(formatCoordinate).join(',')} is outside program bounds`,
            );
          if (Object.hasOwn(anchors, instruction.name))
            throw new ProgramError('RUNTIME', path, `Duplicate anchor: ${instruction.name}`);
          if (Object.keys(anchors).length >= limits.maxAnchors)
            throw new ProgramError('LIMIT', path, `Anchor limit ${limits.maxAnchors} exceeded`);
          anchors[instruction.name] = at;
          break;
        }
        default:
          throw new ProgramError(
            'INVALID',
            `${path}.op`,
            `Unknown instruction op: ${String((instruction as { op?: unknown }).op)}`,
          );
      }
    }
  }

  yield* execInstructions(program.body, '$.body');
  for (const position of Object.values(anchors)) Object.freeze(position);
  return { model: world, anchors: Object.freeze(anchors) };
}
