import type { Box, State, Vec3 } from '@bewright/core';

export type { Box, State, Vec3 };

/** A canonical block state: `name` plus sorted primitive states. */
export type BlockState = State;

export type VerificationMode = 'full' | 'sample' | 'auto' | 'none';
export type AppliedVerificationMode = Exclude<VerificationMode, 'auto'>;

/** How confident the instance is that a recorded region was actually written. */
export type WriteOutcome = 'confirmed' | 'unverified' | 'unknown';

export type InstanceStatus =
  | 'building'
  | 'complete'
  | 'partial'
  | 'demolishing'
  | 'demolished'
  | 'restoring'
  | 'restored';

export type InstancePermission = 'build' | 'overwrite' | 'demolish' | 'restore' | 'clear';

export type InstanceErrorCode =
  | 'INVALID'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BUSY'
  | 'UNLOADED'
  | 'CANCELLED'
  | 'WRITE_FAILED';

export class InstanceError extends Error {
  readonly code: InstanceErrorCode;
  readonly reason: string;
  readonly details?: unknown;
  /** Partial operation result when a job is cancelled or fails midway. */
  partial?: unknown;

  constructor(code: InstanceErrorCode, reason: string, details?: unknown) {
    super(reason);
    this.name = 'InstanceError';
    this.code = code;
    this.reason = reason;
    if (details !== undefined) this.details = details;
  }
}

export function instanceError(code: InstanceErrorCode, reason: string, details?: unknown): InstanceError {
  return new InstanceError(code, reason, details);
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return isSafeInteger(value) && value >= 0;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function cloneBox(box: Box): Box {
  return {
    min: [box.min[0], box.min[1], box.min[2]],
    max: [box.max[0], box.max[1], box.max[2]],
  };
}

export function boxToArray(box: Box): [number, number, number, number, number, number] {
  return [box.min[0], box.min[1], box.min[2], box.max[0], box.max[1], box.max[2]];
}

export function boxFromArray(values: readonly number[]): Box {
  return {
    min: [values[0]!, values[1]!, values[2]!],
    max: [values[3]!, values[4]!, values[5]!],
  };
}

export function validateBoxShape(value: unknown, label: string): Box {
  if (!isPlainObject(value)) throw instanceError('INVALID', `${label} must be a half-open box`);
  const min = value.min;
  const max = value.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3)
    throw instanceError('INVALID', `${label} must have three-component min/max coordinates`);
  if (![...min, ...max].every(isSafeInteger))
    throw instanceError('INVALID', `${label} must contain safe integers`);
  const box: Box = {
    min: [min[0] as number, min[1] as number, min[2] as number],
    max: [max[0] as number, max[1] as number, max[2] as number],
  };
  for (let axis = 0; axis < 3; axis++) {
    if (box.min[axis]! >= box.max[axis]!)
      throw instanceError('INVALID', `${label} must be non-empty on every axis`);
  }
  return box;
}

export function boxVolume(box: Box): number {
  const volume =
    (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
  if (!Number.isSafeInteger(volume) || volume <= 0)
    throw instanceError('INVALID', 'Box volume must be a positive safe integer');
  return volume;
}

export function boxInside(inner: Box, outer: Box): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (inner.min[axis]! < outer.min[axis]! || inner.max[axis]! > outer.max[axis]!) return false;
  }
  return true;
}

export function boxesIntersect(a: Box, b: Box): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (a.max[axis]! <= b.min[axis]! || b.max[axis]! <= a.min[axis]!) return false;
  }
  return true;
}

export function intersectBoxes(a: Box, b: Box): Box | undefined {
  if (!boxesIntersect(a, b)) return undefined;
  return {
    min: [
      Math.max(a.min[0], b.min[0]),
      Math.max(a.min[1], b.min[1]),
      Math.max(a.min[2], b.min[2]),
    ],
    max: [
      Math.min(a.max[0], b.max[0]),
      Math.min(a.max[1], b.max[1]),
      Math.min(a.max[2], b.max[2]),
    ],
  };
}

export function pointInBox(box: Box, x: number, y: number, z: number): boolean {
  return (
    x >= box.min[0] &&
    x < box.max[0] &&
    y >= box.min[1] &&
    y < box.max[1] &&
    z >= box.min[2] &&
    z < box.max[2]
  );
}

export function unionBox(a: Box | null, b: Box): Box {
  if (!a) return cloneBox(b);
  return {
    min: [
      Math.min(a.min[0], b.min[0]),
      Math.min(a.min[1], b.min[1]),
      Math.min(a.min[2], b.min[2]),
    ],
    max: [
      Math.max(a.max[0], b.max[0]),
      Math.max(a.max[1], b.max[1]),
      Math.max(a.max[2], b.max[2]),
    ],
  };
}

export function translateBox(box: Box, offset: readonly [number, number, number]): Box | undefined {
  const min: [number, number, number] = [
    box.min[0] + offset[0],
    box.min[1] + offset[1],
    box.min[2] + offset[2],
  ];
  const max: [number, number, number] = [
    box.max[0] + offset[0],
    box.max[1] + offset[1],
    box.max[2] + offset[2],
  ];
  if (![...min, ...max].every(isSafeInteger)) return undefined;
  return { min, max };
}

export function canonicalState(state: State): BlockState {
  if (!state || typeof state !== 'object' || typeof state.name !== 'string' || state.name.length === 0)
    throw instanceError('INVALID', 'Block state needs a non-empty name');
  const rawStates = state.states ?? {};
  if (!isPlainObject(rawStates))
    throw instanceError('INVALID', `Block state ${state.name} has invalid states`);
  const states: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(rawStates).sort()) {
    if (key.length === 0)
      throw instanceError('INVALID', `Block state ${state.name} has an empty state name`);
    const value = rawStates[key];
    if (typeof value !== 'string' && typeof value !== 'boolean') {
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw instanceError('INVALID', `Block state ${state.name}.${key} must be a string, number or boolean`);
      states[key] = value;
    } else {
      states[key] = value;
    }
  }
  return { name: state.name, states };
}

export function stateKey(state: BlockState): string {
  const canonical = canonicalState(state);
  const entries = Object.entries(canonical.states ?? {}).map(([key, value]) => [key, value] as const);
  return `${canonical.name}|${JSON.stringify(entries)}`;
}

export function sameState(a: BlockState, b: BlockState): boolean {
  if (a.name !== b.name) return false;
  const aStates = a.states ?? {};
  const bStates = b.states ?? {};
  const aKeys = Object.keys(aStates);
  const bKeys = Object.keys(bStates);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bStates, key) || aStates[key] !== bStates[key]) return false;
  }
  return true;
}

export const AIR_STATE: BlockState = Object.freeze({
  name: 'minecraft:air',
  states: Object.freeze({}),
});

export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') {
    if (!Number.isFinite(value as number)) throw new Error('Cannot serialize non-finite number');
    return JSON.stringify(value);
  }
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Cannot serialize value of type ${type}`);
}

/** Deterministic 32-bit FNV-1a hash rendered as 8 lowercase hex digits. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Stable digest for plans/batches (two independent FNV passes, 16 hex chars). */
export function digestValue(value: unknown): string {
  const text = typeof value === 'string' ? value : stableStringify(value);
  const first = hashText(`a:${text}`);
  const second = hashText(`b:${text}`);
  return `${first}${second}`;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

const UNLOADED_PATTERN = /unloaded chunk|chunk(?: is| was)? not loaded|location.*unloaded|unloaded.*chunk/i;

export function isUnloadedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown; reason?: unknown };
  if (candidate.code === 'UNLOADED' || candidate.code === 'UNLOADED_CHUNK') return true;
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (
    name === 'UnloadedChunksError' ||
    name === 'LocationInUnloadedChunkError' ||
    name === 'PositionInUnloadedChunkError' ||
    name.includes('UnloadedChunk')
  )
    return true;
  const message = typeof candidate.message === 'string' ? candidate.message : typeof candidate.reason === 'string' ? candidate.reason : '';
  return UNLOADED_PATTERN.test(message);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (isPlainObject(error) && typeof error.message === 'string') return error.message;
  if (isPlainObject(error) && typeof error.reason === 'string') return error.reason;
  return String(error);
}

export function normalizeHostError(error: unknown, fallbackCode: InstanceErrorCode): InstanceError {
  if (error instanceof InstanceError) return error;
  if (isUnloadedError(error)) return new InstanceError('UNLOADED', errorMessage(error));
  return new InstanceError(fallbackCode, errorMessage(error));
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Clone/validate bounded JSON metadata so stored records cannot grow unboundedly. */
export function sanitizeJson(value: unknown, label: string, maxBytes: number): JsonValue | undefined {
  if (value === undefined) return undefined;
  let bytes = 0;
  const visit = (current: unknown, depth: number): JsonValue => {
    if (depth > 8) throw instanceError('INVALID', `${label} is nested too deeply`);
    if (current === null) {
      bytes += 4;
      return null;
    }
    const type = typeof current;
    if (type === 'boolean') {
      bytes += 5;
      return current as boolean;
    }
    if (type === 'number') {
      if (!Number.isFinite(current as number)) throw instanceError('INVALID', `${label} contains a non-finite number`);
      bytes += String(current).length + 1;
      if (bytes > maxBytes) throw instanceError('INVALID', `${label} exceeds ${maxBytes} bytes`);
      return current as number;
    }
    if (type === 'string') {
      bytes += utf8ByteLength(current as string) + 2;
      if (bytes > maxBytes) throw instanceError('INVALID', `${label} exceeds ${maxBytes} bytes`);
      return current as string;
    }
    if (Array.isArray(current)) {
      if (current.length > 256) throw instanceError('INVALID', `${label} has too many array entries`);
      bytes += 2;
      if (bytes > maxBytes) throw instanceError('INVALID', `${label} exceeds ${maxBytes} bytes`);
      return current.map((item) => visit(item, depth + 1));
    }
    if (isPlainObject(current)) {
      const keys = Object.keys(current);
      if (keys.length > 64) throw instanceError('INVALID', `${label} has too many keys`);
      const result: { [key: string]: JsonValue } = {};
      bytes += 2;
      for (const key of keys) {
        const item = current[key];
        if (item === undefined) continue;
        bytes += utf8ByteLength(key) + 3;
        if (bytes > maxBytes) throw instanceError('INVALID', `${label} exceeds ${maxBytes} bytes`);
        result[key] = visit(item, depth + 1);
      }
      return result;
    }
    throw instanceError('INVALID', `${label} must contain JSON-compatible values`);
  };
  return visit(value, 0);
}
