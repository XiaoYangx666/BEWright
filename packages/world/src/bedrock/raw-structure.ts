import { decodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import { LevelDbError } from '@bewright/leveldb';
import type { BedrockPaletteState } from './common.js';

export type RawStructure = {
  size: [number, number, number];
  formatVersion: number;
  palette: BedrockPaletteState[];
  primary: number[];
  secondary: number[];
  blockPositionData: Record<string, NbtTag>;
};

function fail(message: string): never {
  throw new LevelDbError(`Invalid mcstructure: ${message}`, 'corrupt');
}

function intList(tag: NbtTag | undefined, label: string): number[] {
  if (!tag) fail(`${label} is missing`);
  if (tag.type === 'intArray') return Array.from(tag.value, Number);
  if (tag.type !== 'list') fail(`${label} must be a list of integers`);
  return tag.value.map((item) => {
    if (item.type !== 'int' && item.type !== 'short' && item.type !== 'byte')
      fail(`${label} must contain integers`);
    return item.value;
  });
}

function intValue(tag: NbtTag | undefined, label: string): number {
  if (!tag) fail(`${label} is missing`);
  if (tag.type === 'int' || tag.type === 'short' || tag.type === 'byte') return tag.value;
  if (tag.type === 'long') return Number(tag.value);
  fail(`${label} must be an integer`);
}

function compoundTag(tag: NbtTag | undefined, label: string): Record<string, NbtTag> {
  if (!tag || tag.type !== 'compound') fail(`${label} must be a compound`);
  return tag.value as Record<string, NbtTag>;
}

function tagToNumberArray(tag: NbtTag, label: string): number[] {
  if (tag.type === 'intArray') return Array.from(tag.value, Number);
  if (tag.type === 'list') {
    // Some writers wrap a layer as {type:'intArray', value:[layer]} or list tags.
    if (tag.value.length === 1 && tag.value[0]!.type === 'intArray')
      return Array.from(tag.value[0]!.value as ArrayLike<number>, Number);
    if (tag.value.every((item) => item.type === 'int')) return tag.value.map((item) => (item as { value: number }).value);
  }
  if (tag.type === 'int') return [tag.value];
  fail(`${label} must be an integer array`);
}

export function parseRawMcstructure(bytes: Buffer, options: { allowV2?: boolean } = {}): RawStructure {
  const decoded = decodeNbtLittle(bytes);
  if (decoded.tag.type !== 'compound') fail('root must be a compound tag');
  const root = decoded.tag.value;
  const formatVersion = intValue(root.format_version, 'format_version');
  if (formatVersion !== 1 && !(options.allowV2 && formatVersion === 2))
    fail(`Unsupported format_version ${formatVersion}; only format_version 1 is supported`);
  const sizeValues = intList(root.size, 'size');
  if (sizeValues.length !== 3 || sizeValues.some((value) => value <= 0))
    fail('size must contain three positive integers');
  const size: [number, number, number] = [sizeValues[0]!, sizeValues[1]!, sizeValues[2]!];
  const volume = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(volume) || volume > 134_217_728) fail('structure contains too many blocks');
  const structure = compoundTag(root.structure, 'structure');
  const blockIndicesTag = structure.block_indices;
  if (!blockIndicesTag || blockIndicesTag.type !== 'list')
    fail('block_indices must be a list of layers');
  const layers = blockIndicesTag.value.map((layer, index) => tagToNumberArray(layer, `block_indices[${index}]`));
  if (layers.length !== 2) fail(`block_indices must contain 2 layers, got ${layers.length}`);
  if (layers[0]!.length !== volume || layers[1]!.length !== volume)
    fail('block_indices length must match size product');
  const paletteCompound = compoundTag(structure.palette, 'palette');
  const defaultPalette = compoundTag(paletteCompound.default, 'palette.default');
  const blockPaletteTag = defaultPalette.block_palette;
  if (!blockPaletteTag || blockPaletteTag.type !== 'list')
    fail('palette.default.block_palette must be a list');
  const palette: BedrockPaletteState[] = blockPaletteTag.value.map((entry, index) => {
    const record = compoundTag(entry, `block_palette[${index}]`);
    const nameTag = record.name;
    if (!nameTag || nameTag.type !== 'string')
      fail(`block_palette[${index}].name must be a string`);
    const statesTag = record.states;
    if (!statesTag || statesTag.type !== 'compound')
      fail(`block_palette[${index}].states must be a compound`);
    let version: number | undefined;
    const versionTag = record.version;
    if (versionTag?.type === 'int') version = versionTag.value;
    else if (versionTag?.type === 'short') version = versionTag.value;
    else if (versionTag?.type === 'byte') version = versionTag.value;
    return { name: nameTag.value, states: statesTag.value, version };
  });
  for (const layer of layers)
    for (const value of layer)
      if (!Number.isInteger(value) || value < -1 || value >= palette.length)
        fail(`Invalid block palette index ${value}`);
  const blockPositionDataTag = defaultPalette.block_position_data;
  let blockPositionData: Record<string, NbtTag> = {};
  if (blockPositionDataTag) {
    if (blockPositionDataTag.type !== 'compound') fail('block_position_data must be a compound');
    blockPositionData = blockPositionDataTag.value as Record<string, NbtTag>;
  }
  return {
    size,
    formatVersion,
    palette,
    primary: layers[0]!,
    secondary: layers[1]!,
    blockPositionData,
  };
}

export function countMcstructureCellValues(bytes: Buffer): number {
  const decoded = decodeNbtLittle(bytes);
  if (decoded.tag.type !== 'compound') fail('root must be a compound tag');
  const structure = compoundTag(decoded.tag.value.structure, 'structure');
  const blockIndicesTag = structure.block_indices;
  if (!blockIndicesTag || blockIndicesTag.type !== 'list' || blockIndicesTag.value.length === 0)
    fail('block_indices must be a nonempty list of layers');
  const primary = tagToNumberArray(blockIndicesTag.value[0]!, 'block_indices[0]');
  let count = 0;
  for (const value of primary) if (value >= 0) count++;
  return count;
}
