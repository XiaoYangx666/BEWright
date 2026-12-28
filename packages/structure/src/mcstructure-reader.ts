import { createHash } from 'node:crypto';
import nbt from 'prismarine-nbt';
import { block, Structure, type State, type Vec3 } from '@bewright/core';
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
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`${label}[${index}] must be an integer`);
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

function parseRoot(bytes: Buffer): Compound {
  let parsed: unknown;
  try {
    parsed = nbt.parseUncompressed(bytes, 'little');
  } catch (error) {
    fail(`Invalid mcstructure NBT: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rootTag = tag(parsed, 'structure root');
  if (rootTag.type !== 'compound') fail('Invalid mcstructure: root must be a compound tag');
  return compound(rootTag, 'structure root');
}

function triple(node: Tag, label: string): Vec3 {
  const values = intList(node, label);
  if (values.length !== 3) fail(`Invalid mcstructure ${label}: expected three integers`);
  return [values[0]!, values[1]!, values[2]!];
}

function readSize(root: Compound): Vec3 {
  const size = triple(child(root, 'size', 'structure'), 'size');
  if (size.some((value) => value <= 0)) fail('Invalid mcstructure size: expected three positive integers');
  return size;
}

function plainV1Data(root: Compound) {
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

  const palette = decodePalette(readPaletteEntries(defaultPalette));
  const layers = blockIndexLayers(child(structureTag, 'block_indices', 'structure'));
  if (layers.length !== 2)
    fail(`Unaligned placement only supports v1 two-layer block_indices; got ${layers.length} layer(s)`);
  return { palette, layers };
}

function readPaletteEntries(palette: Compound): Compound[] {
  return listItems(child(palette, 'block_palette', 'palette'), 'block_palette').map((entry, index) =>
    compoundEntry(entry, `block_palette[${index}]`),
  );
}

function decodePalette(entries: readonly Compound[]): State[] {
  return entries.map((entry, index) => {
    const label = `block_palette[${index}]`;
    const name = stringValue(child(entry, 'name', label), `${label}.name`);
    const statesCompound = compound(child(entry, 'states', label), `${label}.states`);
    const states = Object.fromEntries(
      Object.entries(statesCompound).map(([key, value]) => [
        key,
        stateValue(tag(value, `${label}.states.${key}`), `${label}.states.${key}`),
      ]),
    );
    return block(name, states);
  });
}

function validateLayerLengths(layers: readonly number[][], size: Vec3) {
  const volume = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(volume) || layers.some((layer) => layer.length !== volume))
    fail('Invalid mcstructure block_indices length');
}

function decodeModel(
  size: Vec3,
  primary: readonly number[],
  palette: readonly State[],
  position: readonly [number, number, number],
) {
  const [sizeX, sizeY, sizeZ] = size;
  const [positionX, positionY, positionZ] = position;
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
  return { structure: model, blocks };
}

/** Internal compatibility decoder for the legacy unaligned Bedrock placement adapter. */
export function plainV1Reader(bytes: Buffer) {
  const root = parseRoot(bytes);
  const formatVersion = intValue(child(root, 'format_version', 'structure'), 'format_version');
  if (formatVersion !== 1)
    fail(`Unaligned placement only supports ordinary format_version 1 structures; got ${formatVersion}`);
  const size = readSize(root);
  const { palette, layers } = plainV1Data(root);
  validateLayerLengths(layers, size);
  if (layers[1]!.some((index) => index !== -1))
    fail('Unaligned placement cannot preserve secondary/multi-layer block content; refusing lossy placement');
  return {
    size,
    decode(position: readonly [number, number, number]) {
      const decoded = decodeModel(size, layers[0]!, palette, position);
      if (decoded.blocks === 0) fail('Structure contains no blocks to place');
      return decoded;
    },
  };
}

/** Read a plain v1 template in local coordinates, preserving VOID and explicit air. */
export function readPlainV1(bytes: Buffer) {
  const reader = plainV1Reader(bytes);
  const { structure } = reader.decode([0, 0, 0]);
  const { size } = reader;
  return { structure, size };
}

export type McstructureMetadata = Readonly<{
  formatVersion: number;
  size: Readonly<Vec3>;
  worldOrigin: Readonly<Vec3> | null;
  sha256: string;
  entityCount: number;
  layers: readonly Readonly<{ cells: number; used: number }>[];
  palettes: readonly Readonly<{ name: string; blocks: number; positionRecords: number }>[];
  unknownFields: readonly string[];
}>;

/** Inspect a native template and retain its original bytes independently of editable conversion. */
export function openMcstructure(bytes: Uint8Array) {
  const original = Buffer.from(bytes);
  const root = parseRoot(original);
  const formatVersion = intValue(child(root, 'format_version', 'structure'), 'format_version');
  const size = readSize(root);
  const origin = optionalChild(root, 'structure_world_origin');
  const structure = compound(child(root, 'structure', 'structure'), 'structure');
  const entities = optionalChild(structure, 'entities');
  const entityCount = entities ? listItems(entities, 'structure.entities').length : 0;
  const layers = blockIndexLayers(child(structure, 'block_indices', 'structure'));
  validateLayerLengths(layers, size);

  const unknownFields = new Set<string>();
  const noteUnknown = (compound: Compound, path: string, known: readonly string[]) => {
    for (const key of Object.keys(compound)) if (!known.includes(key)) unknownFields.add(`${path}.${key}`);
  };
  noteUnknown(root, 'root', ['format_version', 'size', 'structure_world_origin', 'structure']);
  noteUnknown(structure, 'structure', ['entities', 'block_indices', 'palette']);
  const paletteTags = compound(child(structure, 'palette', 'structure'), 'structure.palette');
  const palettes = Object.entries(paletteTags).map(([name, node]) => {
    const path = `structure.palette.${name}`;
    const palette = compound(node, path);
    const entries = readPaletteEntries(palette);
    const positions = optionalChild(palette, 'block_position_data');
    const positionRecords = positions ? Object.keys(compound(positions, `${path}.block_position_data`)).length : 0;
    noteUnknown(palette, path, ['block_palette', 'block_position_data']);
    for (const entry of entries) noteUnknown(entry, `${path}.block_palette[]`, ['name', 'states', 'version']);
    return { name, entries, positionRecords };
  });

  const layerInfo = layers.map((layer) => ({
    cells: layer.length,
    used: layer.reduce((used, index) => used + Number(index !== -1), 0),
  }));
  const metadata: McstructureMetadata = {
    formatVersion,
    size: [...size],
    worldOrigin: origin ? triple(origin, 'structure_world_origin') : null,
    sha256: createHash('sha256').update(original).digest('hex'),
    entityCount,
    layers: layerInfo,
    palettes: palettes.map(({ name, entries, positionRecords }) => ({ name, blocks: entries.length, positionRecords })),
    unknownFields: [...unknownFields],
  };

  return {
    metadata,
    copyBytes: () => Buffer.from(original),
    toModel() {
      if (formatVersion !== 1 && formatVersion !== 2) fail(`Unsupported mcstructure format version: ${formatVersion}`);
      if (layers.length !== 2 && !(formatVersion === 2 && layers.length === 1))
        fail('Cannot convert mcstructure with unsupported block layers');
      if (entityCount > 0) fail('Cannot convert mcstructure with structure entities');
      const palette = palettes[0];
      if (palettes.length !== 1 || palette?.name !== 'default')
        fail('Cannot convert mcstructure with extra or missing palettes');
      if (palette.positionRecords > 0) fail('Cannot convert mcstructure with block_position_data');
      if (layers[1]?.some((index) => index !== -1)) fail('Cannot convert mcstructure with secondary block content');
      if (unknownFields.size > 0)
        fail(`Cannot convert mcstructure with unknown fields: ${[...unknownFields].join(', ')}`);
      const { structure } = decodeModel(size, layers[0]!, decodePalette(palette.entries), [0, 0, 0]);
      return { structure, size: [...size] as Vec3 };
    },
  };
}
