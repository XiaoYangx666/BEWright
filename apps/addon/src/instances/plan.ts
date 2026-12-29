import type { PlacementPlan as CorePlacementPlan } from '@bewright/core';
import {
  type BlockState,
  type Box,
  type Vec3,
  boxVolume,
  canonicalState,
  digestValue,
  instanceError,
  intersectBoxes,
  isPlainObject,
  isSafeInteger,
  stateKey,
  translateBox,
  unionBox,
} from './types.js';

export type BlockPlacementPlan = CorePlacementPlan;

export type PreparedPlanFill = Readonly<{
  /** World-space half-open box. */
  box: Box;
  state: BlockState;
  stateKey: string;
  paletteIndex: number;
}>;

export type PreparedPlan = Readonly<{
  plan: BlockPlacementPlan;
  origin: Vec3;
  size: Vec3;
  /** World-space region box `[origin, origin + size)`. */
  regionBox: Box;
  fills: readonly PreparedPlanFill[];
  /** Union of written fills, or null for an empty plan. */
  bounds: Box | null;
  cells: number;
  palette: readonly BlockState[];
  paletteKeys: readonly string[];
  digest: string;
}>;

const MAX_PLAN_VOLUME = 4_000_000;

function validateVec3(value: unknown, label: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(isSafeInteger))
    throw instanceError('INVALID', `${label} must be three safe integers`);
  return [value[0] as number, value[1] as number, value[2] as number];
}

export function validateOrigin(value: unknown): Vec3 {
  return validateVec3(value, 'origin');
}

export type PreparePlanOptions = Readonly<{
  /** Skip canonical plan digest when the caller supplies its own verified digest. */
  computeDigest?: boolean;
}>;

export function preparePlan(
  plan: unknown,
  rawOrigin: unknown,
  options: PreparePlanOptions = {},
): PreparedPlan {
  const origin = validateOrigin(rawOrigin);
  if (!isPlainObject(plan)) throw instanceError('INVALID', 'plan must be a placement plan object');
  if (plan.version !== 1) throw instanceError('INVALID', 'plan.version must be 1');
  const size = validateVec3(plan.size, 'plan.size');
  if (size.some((length) => length <= 0))
    throw instanceError('INVALID', 'plan.size must be positive on every axis');
  const regionVolume = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(regionVolume) || regionVolume <= 0)
    throw instanceError('INVALID', 'plan.size volume exceeds safe integer range');
  if (regionVolume > MAX_PLAN_VOLUME)
    throw instanceError('INVALID', `plan.size volume exceeds ${MAX_PLAN_VOLUME} cells`);
  if (!Array.isArray(plan.palette)) throw instanceError('INVALID', 'plan.palette must be an array');
  const palette: BlockState[] = [];
  const paletteKeys: string[] = [];
  for (let index = 0; index < plan.palette.length; index++) {
    const entry = plan.palette[index];
    if (!isPlainObject(entry)) throw instanceError('INVALID', `plan.palette[${index}] must be an object`);
    if (typeof entry.name !== 'string' || entry.name.length === 0)
      throw instanceError('INVALID', `plan.palette[${index}].name must be a non-empty string`);
    const states = entry.states === undefined ? {} : entry.states;
    if (!isPlainObject(states))
      throw instanceError('INVALID', `plan.palette[${index}].states must be an object`);
    const state = canonicalState({ name: entry.name, states: states as Record<string, string | number | boolean> });
    palette.push(state);
    paletteKeys.push(stateKey(state));
  }
  if (!Array.isArray(plan.fills)) throw instanceError('INVALID', 'plan.fills must be an array');
  if (plan.fills.length > regionVolume * 2)
    throw instanceError('INVALID', 'plan.fills contains too many entries');
  const fills: PreparedPlanFill[] = [];
  let cells = 0;
  let bounds: Box | null = null;
  const regionBox = translateBox({ min: [0, 0, 0], max: size }, origin);
  if (!regionBox)
    throw instanceError('INVALID', 'origin + plan.size exceeds safe integer coordinates');

  for (let index = 0; index < plan.fills.length; index++) {
    const raw = plan.fills[index];
    if (!Array.isArray(raw) || raw.length !== 7 || !raw.every(isSafeInteger))
      throw instanceError('INVALID', `plan.fills[${index}] must be a 7-integer fill tuple`);
    const min: Vec3 = [raw[0] as number, raw[1] as number, raw[2] as number];
    const max: Vec3 = [raw[3] as number, raw[4] as number, raw[5] as number];
    const paletteIndex = raw[6] as number;
    if (paletteIndex < 0 || paletteIndex >= palette.length)
      throw instanceError('INVALID', `plan.fills[${index}] has an out-of-range palette index`);
    for (let axis = 0; axis < 3; axis++) {
      if (min[axis]! < 0 || min[axis]! >= max[axis]! || max[axis]! > size[axis]!)
        throw instanceError('INVALID', `plan.fills[${index}] is outside plan.size`);
    }
    const localBox: Box = { min, max };
    const worldBox = translateBox(localBox, origin);
    if (!worldBox)
      throw instanceError('INVALID', `plan.fills[${index}] exceeds safe integer world coordinates`);
    const volume = boxVolume(worldBox);
    cells += volume;
    if (!Number.isSafeInteger(cells) || cells > regionVolume)
      throw instanceError('INVALID', 'plan.fills overlap or exceed the plan region volume');
    const state = palette[paletteIndex]!;
    fills.push({
      box: worldBox,
      state,
      stateKey: paletteKeys[paletteIndex]!,
      paletteIndex,
    });
    bounds = unionBox(bounds, worldBox);
  }

  // Reject overlapping fills with a 16-cell spatial hash. A sorted X sweep
  // with an active list degrades toward quadratic for wide fills/plans.
  const overlapBuckets = new Map<string, number[]>();
  for (let index = 0; index < fills.length; index++) {
    const fill = fills[index]!;
    forEachIndexCell(fill.box, (key) => {
      const bucket = overlapBuckets.get(key);
      if (!bucket) return;
      for (const otherIndex of bucket) {
        const other = fills[otherIndex]!;
        if (overlapVolume(other.box, fill.box) > 0)
          throw instanceError('INVALID', 'plan.fills must not overlap');
      }
    });
    forEachIndexCell(fill.box, (key) => {
      let bucket = overlapBuckets.get(key);
      if (!bucket) overlapBuckets.set(key, (bucket = []));
      bucket.push(index);
    });
  }

  const digest =
    options.computeDigest === false
      ? ''
      : digestValue({
          version: plan.version,
          size,
          palette: palette.map((state) => ({ name: state.name, states: state.states ?? {} })),
          fills: plan.fills,
        });

  return {
    plan: plan as unknown as BlockPlacementPlan,
    origin,
    size,
    regionBox,
    fills,
    bounds,
    cells,
    palette,
    paletteKeys,
    digest,
  };
}

export function planContainsBoxWithState(
  prepared: PreparedPlan,
  box: Box,
  expectedStateKey: string,
): boolean {
  const targetVolume = boxVolume(box);
  let covered = 0;
  for (const fill of prepared.fills) {
    if (fill.stateKey !== expectedStateKey) continue;
    const overlap = intersectBoxes(fill.box, box);
    if (!overlap) continue;
    covered += boxVolume(overlap);
    if (covered > targetVolume) return false;
  }
  return covered === targetVolume;
}

const PLAN_INDEX_CELL = 16;

function forEachIndexCell(
  box: Box,
  callback: (key: string) => void,
): void {
  const x0 = Math.floor(box.min[0] / PLAN_INDEX_CELL);
  const x1 = Math.floor((box.max[0] - 1) / PLAN_INDEX_CELL);
  const y0 = Math.floor(box.min[1] / PLAN_INDEX_CELL);
  const y1 = Math.floor((box.max[1] - 1) / PLAN_INDEX_CELL);
  const z0 = Math.floor(box.min[2] / PLAN_INDEX_CELL);
  const z1 = Math.floor((box.max[2] - 1) / PLAN_INDEX_CELL);
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++) callback(`${x},${y},${z}`);
}

function overlapVolume(a: Box, b: Box): number {
  const dx = Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]);
  if (dx <= 0) return 0;
  const dy = Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]);
  if (dy <= 0) return 0;
  const dz = Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]);
  if (dz <= 0) return 0;
  return dx * dy * dz;
}

export type PlanFillIndex = Readonly<{
  containsBoxWithState(box: Box, expectedStateKey: string): boolean;
}>;

/**
 * Spatial index over a prepared plan's non-overlapping fills. `recordBatch`
 * validates thousands of SDK write boxes against plans with thousands of
 * fills; checking every fill per write is quadratic and dominated planning
 * time. Buckets are keyed by 16-cell cells and only candidates are measured.
 */
export function buildPlanFillIndex(prepared: PreparedPlan): PlanFillIndex {
  const buckets = new Map<string, number[]>();
  for (let index = 0; index < prepared.fills.length; index++) {
    const fill = prepared.fills[index]!;
    forEachIndexCell(fill.box, (key) => {
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = []));
      bucket.push(index);
    });
  }
  const seen = new Int32Array(prepared.fills.length).fill(-1);
  let stamp = 0;
  return {
    containsBoxWithState(box, expectedStateKey) {
      const targetVolume = boxVolume(box);
      stamp++;
      if (stamp >= 2_147_483_647) {
        seen.fill(-1);
        stamp = 1;
      }
      const currentStamp = stamp;
      let covered = 0;
      let invalid = false;
      forEachIndexCell(box, (key) => {
        if (invalid) return;
        const bucket = buckets.get(key);
        if (!bucket) return;
        for (const index of bucket) {
          if (seen[index] === currentStamp) continue;
          seen[index] = currentStamp;
          const fill = prepared.fills[index]!;
          if (fill.stateKey !== expectedStateKey) continue;
          covered += overlapVolume(fill.box, box);
          if (covered > targetVolume) {
            invalid = true;
            return;
          }
        }
      });
      return !invalid && covered === targetVolume;
    },
  };
}

/** Split a half-open box by a plane on `axis`, returning the head and optional tail. */
export function sliceBox(
  box: Box,
  axis: 0 | 1 | 2,
  length: number,
): [Box, Box | null] {
  const headMin = [box.min[0], box.min[1], box.min[2]] as [number, number, number];
  const headMax = [box.max[0], box.max[1], box.max[2]] as [number, number, number];
  headMax[axis] = box.min[axis]! + length;
  const head: Box = { min: headMin, max: headMax };
  if (headMax[axis]! >= box.max[axis]!) return [head, null];
  const tailMin = [box.min[0], box.min[1], box.min[2]] as [number, number, number];
  const tailMax = [box.max[0], box.max[1], box.max[2]] as [number, number, number];
  tailMin[axis] = headMax[axis]!;
  return [head, { min: tailMin, max: tailMax }];
}

/**
 * Deterministically split a box into a prefix that fits `maxVolume` and an
 * optional remainder, preferring full slabs along X, Y, then Z. When no slab
 * fits, the longest axis is halved and callers repeat.
 */
export function splitBoxForVolume(box: Box, maxVolume: number): [Box, Box | null] {
  const dims: [number, number, number] = [
    box.max[0] - box.min[0],
    box.max[1] - box.min[1],
    box.max[2] - box.min[2],
  ];
  const crossSection: [number, number, number] = [
    dims[1] * dims[2],
    dims[0] * dims[2],
    dims[0] * dims[1],
  ];
  for (const axis of [0, 1, 2] as const) {
    if (dims[axis] > 1 && crossSection[axis] <= maxVolume) {
      const thickness = Math.min(dims[axis] - 1, Math.floor(maxVolume / crossSection[axis]));
      if (thickness >= 1) return sliceBox(box, axis, thickness);
    }
  }
  let longest: 0 | 1 | 2 = 0;
  if (dims[1] > dims[longest]) longest = 1;
  if (dims[2] > dims[longest]) longest = 2;
  const half = Math.max(1, Math.ceil(dims[longest] / 2));
  return sliceBox(box, longest, Math.min(dims[longest] - 1, half));
}

function validBox(box: Box): boolean {
  return (
    box.min[0] < box.max[0] &&
    box.min[1] < box.max[1] &&
    box.min[2] < box.max[2]
  );
}

/** Return the parts of `a` that lie outside `b` (up to 6 non-overlapping boxes). */
export function subtractBox(a: Box, b: Box): Box[] {
  const overlap = intersectBoxes(a, b);
  if (!overlap) return [a];
  const result: Box[] = [];
  const push = (min: Vec3, max: Vec3) => {
    const box: Box = { min, max };
    if (validBox(box)) result.push(box);
  };
  // Split along X outside the overlap.
  push([a.min[0], a.min[1], a.min[2]], [overlap.min[0], a.max[1], a.max[2]]);
  push([overlap.max[0], a.min[1], a.min[2]], [a.max[0], a.max[1], a.max[2]]);
  // Within [overlap.min.x, overlap.max.x], split along Y outside the overlap.
  push(
    [overlap.min[0], a.min[1], a.min[2]],
    [overlap.max[0], overlap.min[1], a.max[2]],
  );
  push(
    [overlap.min[0], overlap.max[1], a.min[2]],
    [overlap.max[0], a.max[1], a.max[2]],
  );
  // Within the overlap's X/Y range, split along Z outside the overlap.
  push(
    [overlap.min[0], overlap.min[1], a.min[2]],
    [overlap.max[0], overlap.max[1], overlap.min[2]],
  );
  push(
    [overlap.min[0], overlap.min[1], overlap.max[2]],
    [overlap.max[0], overlap.max[1], a.max[2]],
  );
  return result;
}

export type PositionedCell = Readonly<{ x: number; y: number; z: number; value: number }>;

export type GroupedCellCuboid = Readonly<{
  box: Box;
  value: number;
  cells: readonly PositionedCell[];
}>;

/**
 * Deterministically merge sparse cells with equal `value` into cuboids. This
 * mirrors `mergeGridCuboids` ordering on sparse input without allocating a
 * dense grid.
 */
export function groupCellsIntoBoxes(cells: readonly PositionedCell[]): GroupedCellCuboid[] {
  const map = new Map<string, PositionedCell>();
  const ordered: PositionedCell[] = [];
  for (const cell of cells) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (map.has(key))
      throw instanceError('INVALID', `Duplicate cell ${key} while grouping writes`);
    map.set(key, cell);
    ordered.push(cell);
  }
  ordered.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  const visited = new Set<string>();
  const groups: GroupedCellCuboid[] = [];
  const has = (x: number, y: number, z: number, value: number): PositionedCell | undefined => {
    const key = `${x},${y},${z}`;
    if (visited.has(key)) return undefined;
    const cell = map.get(key);
    return cell && cell.value === value ? cell : undefined;
  };
  for (const start of ordered) {
    const startKey = `${start.x},${start.y},${start.z}`;
    if (visited.has(startKey)) continue;
    const value = start.value;
    let x1 = start.x + 1;
    while (has(x1, start.y, start.z, value)) x1++;
    let y1 = start.y + 1;
    extendY: while (true) {
      for (let ix = start.x; ix < x1; ix++) {
        if (!has(ix, y1, start.z, value)) break extendY;
      }
      y1++;
    }
    let z1 = start.z + 1;
    extendZ: while (true) {
      for (let ix = start.x; ix < x1; ix++) {
        for (let iy = start.y; iy < y1; iy++) {
          if (!has(ix, iy, z1, value)) break extendZ;
        }
      }
      z1++;
    }
    const grouped: PositionedCell[] = [];
    for (let ix = start.x; ix < x1; ix++) {
      for (let iy = start.y; iy < y1; iy++) {
        for (let iz = start.z; iz < z1; iz++) {
          const key = `${ix},${iy},${iz}`;
          visited.add(key);
          grouped.push(map.get(key)!);
        }
      }
    }
    groups.push({
      box: {
        min: [start.x, start.y, start.z],
        max: [x1, y1, z1],
      },
      value,
      cells: grouped,
    });
  }
  return groups;
}

export function forEachCellInBox(
  box: Box,
  callback: (x: number, y: number, z: number) => void,
): void {
  for (let x = box.min[0]; x < box.max[0]; x++)
    for (let y = box.min[1]; y < box.max[1]; y++)
      for (let z = box.min[2]; z < box.max[2]; z++) callback(x, y, z);
}

export function boxFromCell(x: number, y: number, z: number): Box {
  return { min: [x, y, z], max: [x + 1, y + 1, z + 1] };
}


export type PlacementPlanPart = Readonly<{
  plan: BlockPlacementPlan;
  /** World coordinate of the part's local (0,0,0). */
  origin: Vec3;
}>;

/**
 * Combine per-region placement plans (for example BuildPlan batch plans, whose
 * coordinates are relative to `batch.region.min`) into one world-offset plan
 * for instance admission and batch accounting. Each part is validated first;
 * fills remain non-overlapping and palette states are deduplicated.
 */
export function combinePlacementPlans(
  parts: readonly PlacementPlanPart[],
): { plan: BlockPlacementPlan; origin: Vec3 } {
  if (!Array.isArray(parts) || parts.length === 0)
    throw instanceError('INVALID', 'combinePlacementPlans requires at least one placement plan part');
  const preparedParts = parts.map((part, index) => {
    if (!isPlainObject(part)) throw instanceError('INVALID', `placement plan part[${index}] must be an object`);
    return preparePlan(part.plan, part.origin, { computeDigest: false });
  });
  const palette: Array<{ name: string; states: Record<string, string | number | boolean> }> = [];
  const paletteIndexByKey = new Map<string, number>();
  const partPaletteMaps: number[][] = [];
  let min: Vec3 | null = null;
  let max: Vec3 | null = null;
  for (const prepared of preparedParts) {
    const partMap: number[] = [];
    for (let index = 0; index < prepared.palette.length; index++) {
      const state = prepared.palette[index]!;
      const key = prepared.paletteKeys[index]!;
      let combinedIndex = paletteIndexByKey.get(key);
      if (combinedIndex === undefined) {
        combinedIndex = palette.length;
        paletteIndexByKey.set(key, combinedIndex);
        palette.push({ name: state.name, states: { ...(state.states ?? {}) } });
      }
      partMap.push(combinedIndex);
    }
    partPaletteMaps.push(partMap);
    for (const fill of prepared.fills) {
      if (!min || !max) {
        min = [...fill.box.min] as Vec3;
        max = [...fill.box.max] as Vec3;
      } else {
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis]!, fill.box.min[axis]!);
          max[axis] = Math.max(max[axis]!, fill.box.max[axis]!);
        }
      }
    }
  }
  const origin: Vec3 = min ? ([...min] as Vec3) : ([...preparedParts[0]!.origin] as Vec3);
  const end: Vec3 = max
    ? ([...max] as Vec3)
    : ([
        origin[0] + 1,
        origin[1] + 1,
        origin[2] + 1,
      ] as Vec3);
  const size: Vec3 = [end[0] - origin[0], end[1] - origin[1], end[2] - origin[2]];
  if (size.some((length) => !Number.isSafeInteger(length) || length <= 0))
    throw instanceError('INVALID', 'Combined plan bounds exceed safe integer coordinates');
  const fills: BlockPlacementPlan['fills'] = [];
  for (let partIndex = 0; partIndex < preparedParts.length; partIndex++) {
    const prepared = preparedParts[partIndex]!;
    const partMap = partPaletteMaps[partIndex]!;
    for (const fill of prepared.fills) {
      const paletteIndex = partMap[fill.paletteIndex];
      if (paletteIndex === undefined) throw new Error('Internal palette mismatch while combining plans');
      fills.push([
        fill.box.min[0] - origin[0],
        fill.box.min[1] - origin[1],
        fill.box.min[2] - origin[2],
        fill.box.max[0] - origin[0],
        fill.box.max[1] - origin[1],
        fill.box.max[2] - origin[2],
        paletteIndex,
      ]);
    }
  }
  return {
    plan: {
      version: 1,
      size,
      palette,
      fills,
    },
    origin,
  };
}
