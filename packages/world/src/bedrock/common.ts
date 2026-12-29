import { TARGET } from '@bewright/blocks/target';
import { block, type State } from '@bewright/core';
import { decodeNbtLittle, encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import { LevelDbError } from '@bewright/leveldb';

export const DEFAULT_BLOCK_VERSION = 18_002_711;
export const SUBCHUNK_FORMAT_VERSION = 8;
export const FINALIZED_STATE = 2;
export const DEFAULT_CHUNK_VERSION = 42;
export const BLOCKS_PER_SUBCHUNK = 4096;

export const ChunkTag = {
  Data3D: 0x2b,
  Version: 0x2c,
  Data2D: 0x2d,
  Data2DLegacy: 0x2e,
  SubChunkPrefix: 0x2f,
  LegacyTerrain: 0x30,
  BlockEntity: 0x31,
  Entity: 0x32,
  PendingTicks: 0x33,
  BlockExtraData: 0x34,
  BiomeState: 0x35,
  FinalizedState: 0x36,
  ConversionData: 0x37,
  BorderBlocks: 0x38,
  HardcodedSpawners: 0x39,
  RandomTicks: 0x3a,
  Checksums: 0x3b,
  GenerationSeed: 0x3c,
  GeneratedPreCavesAndCliffsBlending: 0x3d,
  BlendingBiomeHeight: 0x3e,
  MetaDataHash: 0x3f,
  BlendingData: 0x40,
  ActorDigestVersion: 0x41,
  VersionOld: 0x76,
  LegacyVersion: 0x77,
} as const;

const TAG_NAMES: Record<number, string> = {
  0x2b: 'Data3D',
  0x2c: 'Version',
  0x2d: 'Data2D',
  0x2e: 'Data2DLegacy',
  0x2f: 'SubChunkPrefix',
  0x30: 'LegacyTerrain',
  0x31: 'BlockEntity',
  0x32: 'Entity',
  0x33: 'PendingTicks',
  0x34: 'BlockExtraData',
  0x35: 'BiomeState',
  0x36: 'FinalizedState',
  0x37: 'ConversionData',
  0x38: 'BorderBlocks',
  0x39: 'HardcodedSpawners',
  0x3a: 'RandomTicks',
  0x3b: 'Checksums',
  0x3c: 'GenerationSeed',
  0x3d: 'GeneratedPreCavesAndCliffsBlending',
  0x3e: 'BlendingBiomeHeight',
  0x3f: 'MetaDataHash',
  0x40: 'BlendingData',
  0x41: 'ActorDigestVersion',
  0x76: 'VersionOld',
  0x77: 'LegacyVersion',
};

export function chunkTagName(tag: number): string {
  return TAG_NAMES[tag] ?? `Unknown(${tag})`;
}

export type ChunkPosKey = { x: number; z: number; dimension: number };

export function chunkKeyBytes(
  pos: ChunkPosKey,
  tag: number,
  subchunkY?: number,
): Buffer {
  const length = 8 + (pos.dimension !== 0 ? 4 : 0) + 1 + (subchunkY === undefined ? 0 : 1);
  const bytes = Buffer.allocUnsafe(length);
  bytes.writeInt32LE(pos.x, 0);
  bytes.writeInt32LE(pos.z, 4);
  let offset = 8;
  if (pos.dimension !== 0) {
    bytes.writeInt32LE(pos.dimension, offset);
    offset += 4;
  }
  bytes[offset++] = tag;
  if (subchunkY !== undefined) bytes.writeInt8(subchunkY, offset);
  return bytes;
}

export function chunkKeyPrefix(pos: ChunkPosKey): Buffer {
  const bytes = Buffer.allocUnsafe(8 + (pos.dimension !== 0 ? 4 : 0));
  bytes.writeInt32LE(pos.x, 0);
  bytes.writeInt32LE(pos.z, 4);
  if (pos.dimension !== 0) bytes.writeInt32LE(pos.dimension, 8);
  return bytes;
}

export type DecodedChunkKey = ChunkPosKey & { tag: number; subchunkY?: number };

export function decodeChunkKey(key: Buffer): DecodedChunkKey | undefined {
  if (key.length !== 9 && key.length !== 10 && key.length !== 13 && key.length !== 14) return undefined;
  const x = key.readInt32LE(0);
  const z = key.readInt32LE(4);
  const nonOverworld = key.length >= 13;
  const dimension = nonOverworld ? key.readInt32LE(8) : 0;
  const tagIndex = nonOverworld ? 12 : 8;
  const tag = key[tagIndex]!;
  const subchunkY = key.length === 10 || key.length === 14 ? key.readInt8(tagIndex + 1) : undefined;
  return { x, z, dimension, tag, subchunkY };
}

export function blockStorageIndex(localX: number, localY: number, localZ: number): number {
  return localX * 256 + localZ * 16 + localY;
}

export function stateEquals(left: State | undefined | null, right: State | undefined | null): boolean {
  if (!left || !right) return !left && !right;
  if (left.name !== right.name) return false;
  const leftKeys = Object.keys(left.states).sort();
  const rightKeys = Object.keys(right.states).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]!;
    if (key !== rightKeys[index]) return false;
    const a = left.states[key];
    const b = right.states[key];
    if (typeof a === 'boolean' || typeof b === 'boolean') {
      if (Number(a) !== Number(b)) return false;
    } else if (a !== b) return false;
  }
  return true;
}

export type BedrockStateTags = Readonly<Record<string, NbtTag>>;

export type BedrockPaletteState = {
  name: string;
  states: BedrockStateTags;
  version?: number;
  /** Original palette entry bytes when read from an existing subchunk. */
  rawNbt?: Buffer;
};

export function nbtStateValue(tag: NbtTag): string | number {
  switch (tag.type) {
    case 'byte':
      return tag.value;
    case 'short':
      return tag.value;
    case 'int':
      return tag.value;
    case 'long': {
      const value = Number(tag.value);
      if (!Number.isSafeInteger(value)) throw new Error('Block state long value exceeds safe integer range');
      return value;
    }
    case 'string':
      return tag.value;
    default:
      throw new Error(`Unsupported block state NBT tag type: ${tag.type}`);
  }
}

export function stateFromPaletteState(entry: BedrockPaletteState): State {
  const states: Record<string, string | number | boolean> = {};
  for (const [key, tag] of Object.entries(entry.states)) states[key] = nbtStateValue(tag);
  return block(entry.name, states);
}


export function canonicalPaletteStateNbt(entry: BedrockPaletteState): Buffer {
  if (entry.rawNbt) return entry.rawNbt;
  const states: Record<string, NbtTag> = {};
  for (const key of Object.keys(entry.states).sort()) states[key] = entry.states[key]!;
  const root: NbtTag = {
    type: 'compound',
    value: {
      name: { type: 'string', value: entry.name },
      states: { type: 'compound', value: states },
      version: { type: 'int', value: entry.version ?? DEFAULT_BLOCK_VERSION },
    },
  };
  return encodeNbtLittle(root);
}

export function paletteStateKey(entry: BedrockPaletteState): string {
  const states = Object.keys(entry.states)
    .sort()
    .map((key) => {
      const tag = entry.states[key]!;
      return [key, tagValueKey(tag)];
    });
  return JSON.stringify([entry.name, states, entry.version ?? null]);
}

function tagValueKey(tag: NbtTag): string {
  switch (tag.type) {
    case 'byte':
      return `b:${tag.value}`;
    case 'short':
      return `i:${tag.value}`;
    case 'int':
      return `i:${tag.value}`;
    case 'long':
      return `i:${tag.value.toString()}`;
    case 'string':
      return `s:${tag.value}`;
    case 'float':
      return `f:${tag.value}`;
    case 'double':
      return `d:${tag.value}`;
    case 'byteArray':
      return `B:${Array.from(tag.value).join(',')}`;
    case 'intArray':
      return `I:${Array.from(tag.value).join(',')}`;
    case 'longArray':
      return `L:${Array.from(tag.value).join(',')}`;
    case 'shortArray':
      return `S:${Array.from(tag.value).join(',')}`;
    case 'list':
      return `[${tag.value.map(tagValueKey).join(',')}]`;
    case 'compound':
      return `{${Object.keys(tag.value)
        .sort()
        .map((key) => `${key}:${tagValueKey(tag.value[key]!)}`)
        .join(',')}}`;
    case 'end':
      return 'end';
  }
}

export function parsePaletteStateNbt(
  bytes: Buffer,
  offset: number,
  keepRawNbt = true,
): { entry: BedrockPaletteState; consumed: number } {
  const decoded = decodeNbtLittle(bytes, offset);
  if (decoded.tag.type !== 'compound')
    throw new LevelDbError('corrupt world: block palette entry must be a compound', 'corrupt');
  const value = decoded.tag.value;
  const nameTag = value.name;
  if (!nameTag || nameTag.type !== 'string')
    throw new LevelDbError('corrupt world: block palette entry is missing name', 'corrupt');
  const statesTag = value.states;
  if (!statesTag || statesTag.type !== 'compound')
    throw new LevelDbError('corrupt world: block palette entry is missing states', 'corrupt');
  let version: number | undefined;
  const versionTag = value.version;
  if (versionTag?.type === 'int') version = versionTag.value;
  else if (versionTag?.type === 'short') version = versionTag.value;
  else if (versionTag?.type === 'byte') version = versionTag.value;
  const rawNbt = keepRawNbt
    ? Buffer.from(bytes.subarray(offset, offset + decoded.bytesConsumed))
    : undefined;
  return {
    entry: {
      name: nameTag.value,
      states: statesTag.value,
      version,
      ...(rawNbt ? { rawNbt } : {}),
    },
    consumed: decoded.bytesConsumed,
  };
}

export function paletteStatesMatch(actual: BedrockPaletteState, expected: BedrockPaletteState): boolean {
  const actualKeys = Object.keys(actual.states);
  const expectedKeys = Object.keys(expected.states);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of actualKeys) {
    const expectedTag = expected.states[key];
    if (!expectedTag) return false;
    const actualTag = actual.states[key]!;
    const left = normalizedTagValue(actualTag);
    const right = normalizedTagValue(expectedTag);
    if (left !== right) return false;
  }
  return true;
}

function normalizedTagValue(tag: NbtTag): string | number {
  switch (tag.type) {
    case 'byte':
      return tag.value;
    case 'short':
      return tag.value;
    case 'int':
      return tag.value;
    case 'long':
      return Number(tag.value);
    case 'string':
      return tag.value;
    default:
      return `${tag.type}:${JSON.stringify(tag)}`;
  }
}

export function isAirState(state: BedrockPaletteState): boolean {
  return state.name === 'minecraft:air';
}

/** Bedrock NBT compound helpers. */
export function nbtInt(value: number): NbtTag {
  return { type: 'int', value };
}
export function nbtString(value: string): NbtTag {
  return { type: 'string', value };
}
export function nbtByte(value: number): NbtTag {
  return { type: 'byte', value };
}

export function compoundField(compound: NbtTag | undefined, key: string): NbtTag | undefined {
  return compound?.type === 'compound' ? compound.value[key] : undefined;
}

export function intField(compound: NbtTag | undefined, key: string): number | undefined {
  const field = compoundField(compound, key);
  if (!field) return undefined;
  if (field.type === 'int' || field.type === 'short' || field.type === 'byte') return field.value;
  if (field.type === 'long') return Number(field.value);
  return undefined;
}

export function stringField(compound: NbtTag | undefined, key: string): string | undefined {
  const field = compoundField(compound, key);
  return field?.type === 'string' ? field.value : undefined;
}

export function floatListField(compound: NbtTag | undefined, key: string, count: number): number[] | undefined {
  const field = compoundField(compound, key);
  if (!field || field.type !== 'list' || field.value.length < count) return undefined;
  const result: number[] = [];
  for (let index = 0; index < count; index++) {
    const item = field.value[index]!;
    if (item.type === 'float' || item.type === 'double') result.push(item.value);
    else if (item.type === 'int' || item.type === 'short' || item.type === 'byte') result.push(item.value);
    else return undefined;
  }
  return result;
}

export function paletteStateToDirectState(state: State, version = TARGET.blockVersion): BedrockPaletteState {
  const tags: Record<string, NbtTag> = {};
  for (const [key, value] of Object.entries(state.states)) {
    if (typeof value === 'string') tags[key] = { type: 'string', value };
    else if (typeof value === 'number') tags[key] = { type: 'int', value };
    else tags[key] = { type: 'byte', value: value ? 1 : 0 };
  }
  return { name: state.name, states: tags, version };
}
