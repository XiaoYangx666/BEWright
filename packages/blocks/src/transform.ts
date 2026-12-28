import { transformOffset, type BlockTransform, type State } from '@bewright/core';

/** Direction indices: 0=+X 1=-X 2=+Z 3=-Z. */
export type FacingIndex = 0 | 1 | 2 | 3;

/** Direction index -> unit horizontal offset, matching the repo convention. */
export function directionVector(direction: number): [number, number] | null {
  switch (direction) {
    case 0:
      return [1, 0];
    case 1:
      return [-1, 0];
    case 2:
      return [0, 1];
    case 3:
      return [0, -1];
    default:
      return null;
  }
}

function vectorDirection(vector: readonly [number, number]): FacingIndex | null {
  if (vector[0] === 1 && vector[1] === 0) return 0;
  if (vector[0] === -1 && vector[1] === 0) return 1;
  if (vector[0] === 0 && vector[1] === 1) return 2;
  if (vector[0] === 0 && vector[1] === -1) return 3;
  return null;
}

/** Remap a horizontal direction index through the transform. */
export function transformDirection(direction: number, spec: BlockTransform): number | null {
  const vector = directionVector(direction);
  if (!vector) return null;
  const [x, , z] = transformOffset([vector[0], 0, vector[1]], spec);
  return vectorDirection([x, z]);
}

/** Rotation can swap X and Z; a reflection reverses direction on an axis without swapping axes. */
export function transformAxis(axis: string, spec: BlockTransform): string | null {
  const swapped = spec.rotation === 90 || spec.rotation === 270;
  if (axis === 'y' || axis === 'Y') return axis;
  const lower = axis.toLowerCase();
  if (lower !== 'x' && lower !== 'z') return null;
  const mapped = swapped ? (lower === 'x' ? 'z' : 'x') : lower;
  return axis === axis.toUpperCase() ? mapped.toUpperCase() : mapped;
}

export type DirectionalStateResult = Readonly<{
  /** State with every supported directional key remapped. */
  states: Readonly<Record<string, string | number | boolean>>;
  /** Keys that look directional but could not be transformed. */
  untransformed: readonly string[];
  /** True when at least one directional key was remapped. */
  remapped: boolean;
}>;

/**
 * Keys whose values carry orientation. Anything here is remapped or reported;
 * a key in this list that we cannot map becomes `untransformed` and blocks the
 * placement instead of silently keeping the old facing.
 */
const DIRECTION_KEYS = new Map<
  string,
  (value: string | number | boolean, spec: BlockTransform) => string | number | boolean | null
>([
  ['weirdo_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  [
    'facing_direction',
    (value, spec) => {
      if (typeof value !== 'number') return null;
      // Bedrock `facing_direction`: 0=down 1=up, horizontals 2..5 as ±Z/±X.
      if (value === 0 || value === 1) return value;
      const vector =
        value === 2
          ? ([0, -1] as const)
          : value === 3
            ? ([0, 1] as const)
            : value === 4
              ? ([-1, 0] as const)
              : value === 5
                ? ([1, 0] as const)
                : null;
      if (!vector) return null;
      const [x, , z] = transformOffset([vector[0], 0, vector[1]], spec);
      if (x === 0 && z === -1) return 2;
      if (x === 0 && z === 1) return 3;
      if (x === -1 && z === 0) return 4;
      if (x === 1 && z === 0) return 5;
      return null;
    },
  ],
  [
    'minecraft:cardinal_direction',
    (value, spec) => {
      if (typeof value !== 'string') return null;
      const index = { north: 3, east: 0, south: 2, west: 1 }[value];
      if (index === undefined) return null;
      const mapped = transformDirection(index, spec);
      return mapped === null ? null : ['east', 'west', 'south', 'north'][mapped];
    },
  ],
  ['direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['orientation', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['torch_facing_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['lever_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['coral_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['coral_fan_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  ['pillar_axis', (value, spec) => (typeof value === 'string' ? transformAxis(value, spec) : null)],
  ['portal_axis', (value, spec) => (typeof value === 'string' ? transformAxis(value, spec) : null)],
  ['rail_direction', (value, spec) => (typeof value === 'number' ? transformDirection(value, spec) : null)],
  [
    'ground_sign_direction',
    (value, spec) => {
      if (typeof value !== 'number' || value < 0 || value > 15) return null;
      // 16 steps, 22.5° each, increasing clockwise from south.
      const turned = (value + spec.rotation / 22.5) % 16;
      return spec.mirror === 'none' ? turned : spec.mirror === 'x' ? (16 - turned) % 16 : (24 - turned) % 16;
    },
  ],
  ['rotation', (value, spec) => (typeof value === 'number' ? (value + spec.rotation) % 360 : null)],
]);

export function transformState(state: State, spec: BlockTransform): DirectionalStateResult {
  if (spec.rotation === 0 && spec.mirror === 'none')
    return { states: { ...state.states }, untransformed: [], remapped: false };
  const states: Record<string, string | number | boolean> = { ...state.states };
  const untransformed: string[] = [];
  let remapped = false;
  for (const [key, value] of Object.entries(state.states)) {
    const mapper = DIRECTION_KEYS.get(key);
    if (!mapper) continue;
    const mapped = mapper(value, spec);
    if (mapped === null) {
      untransformed.push(key);
      continue;
    }
    if (mapped !== value) remapped = true;
    states[key] = mapped;
  }
  return { states, untransformed, remapped };
}
