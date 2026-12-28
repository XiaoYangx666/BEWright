import { assertBox, type Box, type Vec3 } from './structure.js';

/** Clockwise quarter turns seen from above. Rotation is applied before reflection. */
export type Rotation = 0 | 90 | 180 | 270;
export type Mirror = 'none' | 'x' | 'z';
export type BlockTransform = Readonly<{ rotation: Rotation; mirror: Mirror }>;

export const IDENTITY_TRANSFORM: BlockTransform = Object.freeze({ rotation: 0, mirror: 'none' });

export function transform(rotation: Rotation = 0, mirror: Mirror = 'none'): BlockTransform {
  if (![0, 90, 180, 270].includes(rotation)) throw new Error(`Rotation must be 0/90/180/270, got ${rotation}`);
  if (mirror !== 'none' && mirror !== 'x' && mirror !== 'z') throw new Error(`Invalid mirror axis: ${mirror}`);
  return Object.freeze({ rotation, mirror });
}

/** Reflecting X negates X (the YZ mirror plane); reflecting Z negates Z. */
export function transformOffset([x, y, z]: Vec3, spec: BlockTransform): Vec3 {
  const turns = (((spec.rotation / 90) % 4) + 4) % 4;
  for (let turn = 0; turn < turns; turn++) [x, z] = [-z, x];
  return [spec.mirror === 'x' ? -x : x, y, spec.mirror === 'z' ? -z : z];
}

export function transformPosition(
  position: Vec3,
  spec: BlockTransform,
  anchor: Vec3 = [0, 0, 0],
  offset: Vec3 = [0, 0, 0],
): Vec3 {
  const moved = transformOffset([position[0] - anchor[0], position[1] - anchor[1], position[2] - anchor[2]], spec);
  return [moved[0] + anchor[0] + offset[0], moved[1] + anchor[1] + offset[1], moved[2] + anchor[2] + offset[2]];
}

/** Transform inclusive corner cells, then restore the half-open upper edges. */
export function transformBox(box: Box, spec: BlockTransform, anchor: Vec3 = [0, 0, 0], offset: Vec3 = [0, 0, 0]): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [box.min[0], box.max[0] - 1])
    for (const y of [box.min[1], box.max[1] - 1])
      for (const z of [box.min[2], box.max[2] - 1]) {
        const corner = transformPosition([x, y, z], spec, anchor, offset);
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], corner[axis]);
          max[axis] = Math.max(max[axis], corner[axis] + 1);
        }
      }
  return { min, max };
}

export function inverseTransform(spec: BlockTransform): BlockTransform {
  // Inversion reverses the order. Moving a reflection past an odd quarter
  // turn swaps the mirror axis, restoring the rotation-then-reflection form.
  const swap = spec.rotation === 90 || spec.rotation === 270;
  const mirror = spec.mirror === 'none' || !swap ? spec.mirror : spec.mirror === 'x' ? 'z' : 'x';
  return transform(((360 - spec.rotation) % 360) as Rotation, mirror);
}

export function inverseTransformPosition(
  position: Vec3,
  spec: BlockTransform,
  anchor: Vec3 = [0, 0, 0],
  offset: Vec3 = [0, 0, 0],
): Vec3 {
  const moved = transformOffset(
    [position[0] - anchor[0] - offset[0], position[1] - anchor[1] - offset[1], position[2] - anchor[2] - offset[2]],
    inverseTransform(spec),
  );
  return [moved[0] + anchor[0], moved[1] + anchor[1], moved[2] + anchor[2]];
}

export function describeTransform(spec: BlockTransform): string {
  const mirror = spec.mirror === 'none' ? '' : ` mirror:${spec.mirror}`;
  return `rotate:${spec.rotation}${mirror}`;
}

export type PlacementPosition = Readonly<{
  at: Vec3;
  rotation?: Rotation;
  mirror?: Mirror;
  /** Coordinates in the source model; defaults to the transformed box's minimum. */
  anchor?: Vec3;
}>;

/** Build bidirectional mappings for points and half-open boxes in source coordinates. */
export function locateBox(region: Box, { at, rotation, mirror, anchor }: PlacementPosition) {
  assertBox(region);
  if (![...at, ...(anchor ?? [])].every(Number.isSafeInteger))
    throw new Error('Placement positions and anchors must use integer block coordinates');
  const spec = transform(rotation, mirror);
  const zero: Vec3 = [0, 0, 0];
  const rotated = transformBox(region, spec);
  const anchorPoint = anchor ? transformOffset(anchor, spec) : rotated.min;
  const offset = at.map((value, axis) => value - anchorPoint[axis]) as Vec3;
  if (!offset.every(Number.isSafeInteger)) throw new Error('Placement offset exceeds safe integer coordinates');
  const bounds = transformBox(region, spec, zero, offset);
  assertBox(bounds);
  const inverse = inverseTransform(spec);
  const inverseOffset = transformOffset([-offset[0], -offset[1], -offset[2]], inverse);
  return {
    spec,
    get offset(): Vec3 {
      return [...offset];
    },
    bounds,
    localToWorld: (position: Vec3) => transformPosition(position, spec, zero, offset),
    worldToLocal: (position: Vec3) => transformPosition(position, inverse, zero, inverseOffset),
    localBoxToWorld: (box: Box) => transformBox(box, spec, zero, offset),
    worldBoxToLocal: (box: Box) => transformBox(box, inverse, zero, inverseOffset),
  };
}
