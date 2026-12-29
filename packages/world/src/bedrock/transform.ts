import type { NbtTag } from '@bewright/structure/nbt';
import type { BedrockPaletteState } from './common.js';

export type StructureRotation = 0 | 90 | 180 | 270;

export type PlacementTransform = {
  rotation: StructureRotation;
  mirrorX: boolean;
  mirrorZ: boolean;
};

type Horizontal = 'north' | 'south' | 'east' | 'west';
const HORIZONTALS: readonly Horizontal[] = ['north', 'south', 'east', 'west'];
const VECTORS: Record<Horizontal, [number, number]> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

function horizontalFromVector(x: number, z: number): Horizontal | undefined {
  if (x === 0 && z === -1) return 'north';
  if (x === 0 && z === 1) return 'south';
  if (x === 1 && z === 0) return 'east';
  if (x === -1 && z === 0) return 'west';
  return undefined;
}

function transformHorizontal(direction: Horizontal, placement: PlacementTransform): Horizontal {
  let [x, z] = VECTORS[direction];
  if (placement.mirrorX) x = -x;
  if (placement.mirrorZ) z = -z;
  if (placement.rotation === 90) [x, z] = [-z, x];
  else if (placement.rotation === 180) [x, z] = [-x, -z];
  else if (placement.rotation === 270) [x, z] = [z, -x];
  return horizontalFromVector(x, z) ?? direction;
}

function numericValue(tag: NbtTag | undefined): number | undefined {
  if (!tag) return undefined;
  if (tag.type === 'byte' || tag.type === 'short' || tag.type === 'int') return tag.value;
  if (tag.type === 'long') return Number(tag.value);
  return undefined;
}

function setNumericLike(previous: NbtTag | undefined, value: number): NbtTag {
  if (previous?.type === 'byte' && value >= -128 && value <= 127) return { type: 'byte', value };
  if (previous?.type === 'short' && value >= -32768 && value <= 32767) return { type: 'short', value };
  if (previous?.type === 'long') return { type: 'long', value: BigInt(value) };
  return { type: 'int', value };
}

function setStringLike(previous: NbtTag | undefined, value: string): NbtTag {
  return previous?.type === 'string' ? { type: 'string', value } : { type: 'string', value };
}

const FACING: Record<number, Horizontal> = { 2: 'north', 3: 'south', 4: 'west', 5: 'east' };
function facingFrom(direction: Horizontal): number {
  return direction === 'north' ? 2 : direction === 'south' ? 3 : direction === 'west' ? 4 : 5;
}

const CARDINAL: Record<number, Horizontal> = { 0: 'south', 1: 'west', 2: 'north', 3: 'east' };
function cardinalFrom(direction: Horizontal): number {
  return direction === 'south' ? 0 : direction === 'west' ? 1 : direction === 'north' ? 2 : 3;
}

const TRAPDOOR: Record<number, Horizontal> = { 0: 'west', 1: 'east', 2: 'north', 3: 'south' };
function trapdoorFrom(direction: Horizontal): number {
  return direction === 'west' ? 0 : direction === 'east' ? 1 : direction === 'north' ? 2 : 3;
}

export function transformBedrockPaletteState(
  entry: BedrockPaletteState,
  placement: PlacementTransform,
): BedrockPaletteState {
  if (
    placement.rotation === 0 &&
    !placement.mirrorX &&
    !placement.mirrorZ
  )
    return entry;
  if (Object.keys(entry.states).length === 0) return entry;
  const states: Record<string, NbtTag> = { ...entry.states };
  const isTrapdoor = entry.name.replace(/^minecraft:/, '').endsWith('trapdoor');

  const transformStringKey = (key: string) => {
    const tag = states[key];
    if (tag?.type !== 'string') return;
    const horizontal = HORIZONTALS.find((value) => value === tag.value);
    if (!horizontal) return;
    states[key] = setStringLike(tag, transformHorizontal(horizontal, placement));
  };
  for (const key of [
    'minecraft:cardinal_direction',
    'cardinal_direction',
    'facing',
    'facing_direction',
    'minecraft:block_face',
    'block_face',
    'torch_facing_direction',
    'vine_direction',
  ])
    transformStringKey(key);

  const transformNumericKey = (
    key: string,
    mapping: Record<number, Horizontal>,
    reverse: (direction: Horizontal) => number,
  ) => {
    const tag = states[key];
    const raw = numericValue(tag);
    if (raw === undefined) return;
    const direction = mapping[raw];
    if (!direction) return;
    states[key] = setNumericLike(tag, reverse(transformHorizontal(direction, placement)));
  };
  for (const key of ['facing_direction', 'minecraft:facing_direction'])
    transformNumericKey(key, FACING, facingFrom);
  for (const key of ['direction', 'minecraft:direction'])
    transformNumericKey(key, isTrapdoor ? TRAPDOOR : CARDINAL, isTrapdoor ? trapdoorFrom : cardinalFrom);
  for (const key of ['weirdo_direction', 'minecraft:weirdo_direction'])
    transformNumericKey(key, CARDINAL, cardinalFrom);

  for (const key of ['ground_sign_direction', 'minecraft:ground_sign_direction']) {
    const tag = states[key];
    const raw = numericValue(tag);
    if (raw === undefined) continue;
    let step = ((raw % 16) + 16) % 16;
    if (placement.mirrorX) step = (16 - step) % 16;
    if (placement.mirrorZ) step = (8 - step) % 16;
    step = (step + placement.rotation / 22.5) % 16;
    states[key] = setNumericLike(tag, step);
  }

  const keyPrefixes: ((direction: Horizontal) => string)[] = [
    (direction) => direction,
    (direction) => `minecraft:${direction}`,
    (direction) => `${direction}_bit`,
    (direction) => `connected_${direction}`,
    (direction) => `${direction}_connection_bit`,
    (direction) => `${direction}_wall_bit`,
    (direction) => `${direction}_connection_type`,
    (direction) => `wall_connection_type_${direction}`,
    (direction) => `minecraft:${direction}_bit`,
    (direction) => `minecraft:connected_${direction}`,
    (direction) => `minecraft:wall_connection_type_${direction}`,
  ];
  for (const keyFor of keyPrefixes) {
    const moved: { direction: Horizontal; value: NbtTag }[] = [];
    for (const direction of HORIZONTALS) {
      const key = keyFor(direction);
      if (Object.hasOwn(states, key)) {
        moved.push({ direction, value: states[key]! });
        delete states[key];
      }
    }
    if (moved.length === 0) continue;
    for (const { direction, value } of moved)
      states[keyFor(transformHorizontal(direction, placement))] = value;
  }

  if (placement.rotation === 90 || placement.rotation === 270) {
    for (const key of [
      'axis',
      'minecraft:axis',
      'pillar_axis',
      'minecraft:pillar_axis',
      'portal_axis',
      'minecraft:portal_axis',
    ]) {
      const tag = states[key];
      if (tag?.type !== 'string') continue;
      if (tag.value === 'x') states[key] = setStringLike(tag, 'z');
      else if (tag.value === 'z') states[key] = setStringLike(tag, 'x');
    }
  }

  if (placement.mirrorX !== placement.mirrorZ) {
    for (const key of ['shape', 'minecraft:shape']) {
      const tag = states[key];
      if (tag?.type !== 'string') continue;
      const map: Record<string, string> = {
        inner_left: 'inner_right',
        inner_right: 'inner_left',
        outer_left: 'outer_right',
        outer_right: 'outer_left',
      };
      states[key] = setStringLike(tag, map[tag.value] ?? tag.value);
    }
  }
  return { name: entry.name, states, version: entry.version };
}

export function rotateChunkDelta(rotation: StructureRotation, x: number, z: number): [number, number] {
  if (rotation === 90) return [-z, x];
  if (rotation === 180) return [-x, -z];
  if (rotation === 270) return [z, -x];
  return [x, z];
}

export function rotateLocalXZ(rotation: StructureRotation, x: number, z: number): [number, number] {
  if (rotation === 90) return [15 - z, x];
  if (rotation === 180) return [15 - x, 15 - z];
  if (rotation === 270) return [z, 15 - x];
  return [x, z];
}

export type RelativePlacement = {
  origin: readonly [number, number, number];
  size: readonly [number, number, number];
  transform: PlacementTransform;
};

/**
 * Place a source structure offset into world coordinates, matching the legacy
 * chunk-anchored rotation semantics.
 */
export function placeStructureOffset(
  offsetX: number,
  offsetY: number,
  offsetZ: number,
  placement: RelativePlacement,
): [number, number, number] {
  const { origin, size, transform } = placement;
  const mirroredX = transform.mirrorX ? size[0] - 1 - offsetX : offsetX;
  const mirroredZ = transform.mirrorZ ? size[2] - 1 - offsetZ : offsetZ;
  const sourceChunkX = Math.floor(mirroredX / 16);
  const sourceChunkZ = Math.floor(mirroredZ / 16);
  const localX = ((mirroredX % 16) + 16) % 16;
  const localZ = ((mirroredZ % 16) + 16) % 16;
  const [deltaX, deltaZ] = rotateChunkDelta(transform.rotation, sourceChunkX, sourceChunkZ);
  const targetChunkX = Math.floor(origin[0] / 16) + deltaX;
  const targetChunkZ = Math.floor(origin[2] / 16) + deltaZ;
  const [rotatedLocalX, rotatedLocalZ] = rotateLocalXZ(transform.rotation, localX, localZ);
  return [
    targetChunkX * 16 + rotatedLocalX,
    origin[1] + offsetY,
    targetChunkZ * 16 + rotatedLocalZ,
  ];
}

export function placedWorldBox(placement: RelativePlacement): {
  min: [number, number, number];
  max: [number, number, number];
} {
  const { origin, size, transform } = placement;
  const points: [number, number][] = [];
  const xs = [0, size[0] - 1];
  const zs = [0, size[2] - 1];
  for (const x of xs)
    for (const z of zs) {
      const world = placeStructureOffset(x, 0, z, placement);
      points.push([world[0], world[2]]);
    }
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (const [x, z] of points) {
    if (x < minX) minX = x;
    if (x + 1 > maxX) maxX = x + 1;
    if (z < minZ) minZ = z;
    if (z + 1 > maxZ) maxZ = z + 1;
  }
  if (!transform.mirrorX && !transform.mirrorZ && transform.rotation === 0) {
    minX = origin[0];
    maxX = origin[0] + size[0];
    minZ = origin[2];
    maxZ = origin[2] + size[2];
  }
  return {
    min: [minX, origin[1], minZ],
    max: [maxX, origin[1] + size[1], maxZ],
  };
}
