import nbt from 'prismarine-nbt';
import { block, Structure, type Box, type State, type Vec3 } from '../../core/structure.js';
import { blockIndexLayers } from './mcstructure.js';

type Tag = { type: string; value: unknown };
type Compound = Record<string, Tag>;

type ListValue = { type: string; value: unknown };

function fail(message: string): never {
  throw new Error(message);
}

function tag(value: unknown, label: string): Tag {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an NBT tag`);
  const result = value as Partial<Tag>;
  if (typeof result.type !== 'string' || !('value' in result)) fail(`${label} must be an NBT tag`);
  return result as Tag;
}

function compound(value: unknown, label: string): Compound {
  const node = tag(value, label);
  if (node.type !== 'compound' || !node.value || typeof node.value !== 'object' || Array.isArray(node.value))
    fail(`${label} must be a compound tag`);
  return node.value as Compound;
}

/** List entries from prismarine-nbt are raw values/content maps, not tagged wrappers. */
function compoundEntry(value: unknown, label: string): Compound {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.type === 'string' && 'value' in record) return compound(value, label);
    return record as Compound;
  }
  return fail(`${label} must be a compound entry`);
}

function child(value: Compound, key: string, label: string): Tag {
  const found = value[key];
  if (!found) fail(`${label}.${key} is missing`);
  return tag(found, `${label}.${key}`);
}

function optionalChild(value: Compound, key: string): Tag | undefined {
  const found = value[key];
  return found ? tag(found, key) : undefined;
}

function intValue(node: Tag, label: string): number {
  if (node.type !== 'int' || typeof node.value !== 'number' || !Number.isSafeInteger(node.value))
    fail(`${label} must be an int tag`);
  return node.value;
}

function stringValue(node: Tag, label: string): string {
  if (node.type !== 'string' || typeof node.value !== 'string') fail(`${label} must be a string tag`);
  return node.value;
}

function listItems(node: Tag, label: string): unknown[] {
  if (node.type !== 'list') fail(`${label} must be a list tag`);
  if (Array.isArray(node.value)) return node.value;
  if (node.value && typeof node.value === 'object') {
    const inner = node.value as Partial<ListValue>;
    if (Array.isArray(inner.value)) return inner.value;
  }
  return fail(`${label} has an unsupported list payload`);
}

function intList(node: Tag, label: string): number[] {
  return listItems(node, label).map((value, index) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value))
      fail(`${label}[${index}] must be an integer`);
    return value;
  });
}

function stateValue(node: Tag, label: string): string | number | boolean {
  switch (node.type) {
    case 'string':
      if (typeof node.value === 'string') return node.value;
      break;
    case 'int':
      if (typeof node.value === 'number' && Number.isSafeInteger(node.value)) return node.value;
      break;
    case 'byte':
      if (node.value === 0 || node.value === 1) return node.value === 1;
      if (typeof node.value === 'boolean') return node.value;
      break;
  }
  return fail(`${label} has unsupported block state tag type ${node.type}`);
}

function checkI32(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647)
    fail(`${label} exceeds 32-bit integer world coordinates`);
  return value;
}

/**
 * Parse an unaligned, unrotated, unmirrored ordinary v1 structure into an
 * in-memory model padded to chunk-aligned X/Z. Padding cells are never inserted
 * into the Structure, so the direct writer leaves them as VOID; explicit air in
 * the source palette stays explicit air.
 */
export function preparePlainV1Structure(bytes: Buffer, position: readonly [number, number, number]) {
  let parsed: unknown;
  try {
    parsed = nbt.parseUncompressed(bytes, 'little');
  } catch (error) {
    fail(`Invalid mcstructure NBT: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rootTag = tag(parsed, 'structure root');
  if (rootTag.type !== 'compound') fail('Invalid mcstructure: root must be a compound tag');
  const root = compound(rootTag, 'structure root');
  const formatVersion = intValue(child(root, 'format_version', 'structure'), 'format_version');
  if (formatVersion !== 1)
    fail(`Unaligned placement only supports ordinary format_version 1 structures; got ${formatVersion}`);

  const sizeValues = intList(child(root, 'size', 'structure'), 'size');
  if (sizeValues.length !== 3 || sizeValues.some((value) => value <= 0))
    fail('Invalid mcstructure size: expected three positive integers');
  const [sizeX, sizeY, sizeZ] = sizeValues as [number, number, number];
  const [positionX, positionY, positionZ] = position;
  if (![positionX, positionY, positionZ].every((value) => Number.isSafeInteger(value)))
    fail('Placement position must be integer world coordinates');
  checkI32(positionX, 'placement x');
  checkI32(positionY, 'placement y');
  checkI32(positionZ, 'placement z');
  checkI32(positionX + sizeX - 1, 'placement max x');
  checkI32(positionY + sizeY - 1, 'placement max y');
  checkI32(positionZ + sizeZ - 1, 'placement max z');

  const structureTag = compound(child(root, 'structure', 'structure'), 'structure');
  const entitiesTag = optionalChild(structureTag, 'entities');
  if (entitiesTag && listItems(entitiesTag, 'structure.entities').length > 0)
    fail('Unaligned placement cannot preserve structure entities; refusing lossy placement');

  const paletteLayers = compound(child(structureTag, 'palette', 'structure'), 'structure.palette');
  const paletteLayersKeys = Object.keys(paletteLayers);
  if (paletteLayersKeys.length !== 1 || paletteLayersKeys[0] !== 'default')
    fail('Unaligned placement cannot preserve extra palette layers or multi-layer structures');
  const defaultPalette = compound(child(paletteLayers, 'default', 'structure.palette'), 'structure.palette.default');
  const blockPositionData = optionalChild(defaultPalette, 'block_position_data');
  if (blockPositionData) {
    const data = compound(blockPositionData, 'block_position_data');
    if (Object.keys(data).length > 0)
      fail('Unaligned placement cannot preserve block_position_data / block entities; refusing lossy placement');
  }

  const paletteEntries = listItems(
    child(defaultPalette, 'block_palette', 'structure.palette.default'),
    'block_palette',
  );
  const palette: State[] = paletteEntries.map((entry, index) => {
    const label = `block_palette[${index}]`;
    const entryCompound = compoundEntry(entry, label);
    const name = stringValue(child(entryCompound, 'name', label), `${label}.name`);
    const statesCompound = compound(child(entryCompound, 'states', label), `${label}.states`);
    const states: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(statesCompound)) {
      states[key] = stateValue(tag(value, `${label}.states.${key}`), `${label}.states.${key}`);
    }
    return block(name, states);
  });

  const layers = blockIndexLayers(child(structureTag, 'block_indices', 'structure'));
  if (layers.length !== 2)
    fail(`Unaligned placement only supports v1 two-layer block_indices; got ${layers.length} layer(s)`);
  const [primary, secondary] = layers as [number[], number[]];
  const volume = sizeX * sizeY * sizeZ;
  if (!Number.isSafeInteger(volume) || primary.length !== volume || secondary.length !== volume)
    fail('Invalid mcstructure block_indices length');
  if (secondary.some((index) => index !== -1))
    fail('Unaligned placement cannot preserve secondary/multi-layer block content; refusing lossy placement');

  const minX = Math.floor(positionX / 16) * 16;
  const minZ = Math.floor(positionZ / 16) * 16;
  const maxX = Math.ceil((positionX + sizeX) / 16) * 16;
  const maxZ = Math.ceil((positionZ + sizeZ) / 16) * 16;
  checkI32(minX, 'aligned min x');
  checkI32(minZ, 'aligned min z');
  const width = maxX - minX;
  const depth = maxZ - minZ;
  if (!Number.isSafeInteger(width) || width <= 0 || width > 2147483647 || depth <= 0 || depth > 2147483647)
    fail('Aligned placement box size overflows 32-bit limits');

  const model = new Structure(false);
  let blocks = 0;
  let index = 0;
  for (let x = 0; x < sizeX; x++) {
    for (let y = 0; y < sizeY; y++) {
      for (let z = 0; z < sizeZ; z++, index++) {
        const paletteIndex = primary[index]!;
        if (!Number.isInteger(paletteIndex) || paletteIndex < -1 || paletteIndex >= palette.length)
          fail(`Invalid primary block palette index ${paletteIndex} at ${x},${y},${z}`);
        if (paletteIndex === -1) continue;
        model.set(positionX + x, positionY + y, positionZ + z, palette[paletteIndex]!);
        blocks++;
      }
    }
  }
  if (blocks === 0) fail('Structure contains no blocks to place');

  return {
    structure: model,
    size: [sizeX, sizeY, sizeZ] as Vec3,
    region: {
      min: [minX, positionY, minZ] as Vec3,
      max: [maxX, positionY + sizeY, maxZ] as Vec3,
    } satisfies Box,
    writerOrigin: [minX, positionY, minZ] as Vec3,
    blocks,
  };
}

/** Read a plain v1 template in local coordinates, preserving VOID and explicit air. */
export function readPlainV1(bytes: Buffer) {
  const { structure, size } = preparePlainV1Structure(bytes, [0, 0, 0]);
  return { structure, size };
}
