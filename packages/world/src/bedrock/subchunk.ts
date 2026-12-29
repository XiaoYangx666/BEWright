import { LevelDbError } from '@bewright/leveldb';
import {
  BLOCKS_PER_SUBCHUNK,
  SUBCHUNK_FORMAT_VERSION,
  canonicalPaletteStateNbt,
  parsePaletteStateNbt,
  type BedrockPaletteState,
} from './common.js';

export type ParsedBlockStorage = {
  bits: number;
  palette: BedrockPaletteState[];
  indices: Uint16Array;
};

export type ParsedSubchunk =
  | { kind: 'paletted'; version: number; storages: ParsedBlockStorage[] }
  | { kind: 'legacy-subchunk'; version: number }
  | { kind: 'raw'; version: number | undefined };

const LEGACY_SUBCHUNK_MIN = 1 + 4096 + 2048;
const LEGACY_SUBCHUNK_MAX = LEGACY_SUBCHUNK_MIN + 4096;
const MAX_SUBCHUNK_PALETTE = 4096;

export function parseSubchunk(value: Buffer): ParsedSubchunk {
  if (value.length === 0) return { kind: 'raw', version: undefined };
  const version = value[0]!;
  if (version === 0 || (version >= 2 && version <= 7)) {
    if (value.length === LEGACY_SUBCHUNK_MIN || value.length === LEGACY_SUBCHUNK_MAX)
      return { kind: 'legacy-subchunk', version };
    return { kind: 'raw', version };
  }
  if (version === 1) {
    const storages = tryParseStorages(value, 1, 1);
    if (storages) return { kind: 'paletted', version, storages };
    return { kind: 'raw', version };
  }
  if (version >= 8) {
    const storageCount = value[1];
    if (storageCount === undefined) return { kind: 'raw', version };
    const offsets = version === 9 ? [3, 2] : [2];
    for (const offset of offsets) {
      const storages = tryParseStorages(value, offset, storageCount);
      if (storages) return { kind: 'paletted', version, storages };
    }
    return { kind: 'raw', version };
  }
  return { kind: 'raw', version };
}

function tryParseStorages(
  bytes: Buffer,
  startOffset: number,
  storageCount: number,
): ParsedBlockStorage[] | undefined {
  try {
    let offset = startOffset;
    const storages: ParsedBlockStorage[] = [];
    for (let storageIndex = 0; storageIndex < storageCount; storageIndex++) {
      if (offset >= bytes.length) return undefined;
      const header = bytes[offset++]!;
      const bits = header >> 1;
      if (![0, 1, 2, 3, 4, 5, 6, 8, 16].includes(bits)) return undefined;
      const wordsByteLength = bits === 0 ? 0 : packedWordCount(bits) * 4;
      if (offset + wordsByteLength > bytes.length) return undefined;
      const wordsBytes = bytes.subarray(offset, offset + wordsByteLength);
      offset += wordsByteLength;
      let paletteLength: number;
      if (bits === 0) paletteLength = 1;
      else {
        if (offset + 4 > bytes.length) return undefined;
        paletteLength = bytes.readInt32LE(offset);
        offset += 4;
        if (paletteLength < 0 || paletteLength > MAX_SUBCHUNK_PALETTE) return undefined;
      }
      const palette: BedrockPaletteState[] = [];
      for (let index = 0; index < paletteLength; index++) {
        if (offset >= bytes.length) return undefined;
        const parsed = parsePaletteStateNbt(bytes, offset);
        palette.push(parsed.entry);
        offset += parsed.consumed;
      }
      let indices: Uint16Array;
      if (bits === 0) {
        indices = new Uint16Array(BLOCKS_PER_SUBCHUNK);
      } else {
        const unpacked = unpackPaletteIndices(wordsBytes, bits, palette.length);
        if (!unpacked) return undefined;
        indices = unpacked;
      }
      storages.push({ bits, palette, indices });
    }
    if (offset !== bytes.length) return undefined;
    return storages;
  } catch {
    return undefined;
  }
}

function packedWordCount(bits: number): number {
  const valuesPerWord = Math.trunc(32 / bits);
  return Math.ceil(BLOCKS_PER_SUBCHUNK / valuesPerWord);
}

function unpackPaletteIndices(
  wordsBytes: Buffer,
  bits: number,
  paletteLength: number,
): Uint16Array | undefined {
  const valuesPerWord = Math.trunc(32 / bits);
  const mask = (1 << bits) - 1;
  const indices = new Uint16Array(BLOCKS_PER_SUBCHUNK);
  let count = 0;
  for (let offset = 0; offset + 4 <= wordsBytes.length && count < BLOCKS_PER_SUBCHUNK; offset += 4) {
    const word = wordsBytes.readUInt32LE(offset);
    for (let item = 0; item < valuesPerWord && count < BLOCKS_PER_SUBCHUNK; item++) {
      const value = (word >>> (item * bits)) & mask;
      if (paletteLength > 0 && value >= paletteLength) return undefined;
      indices[count++] = value;
    }
  }
  if (count !== BLOCKS_PER_SUBCHUNK) return undefined;
  return indices;
}

export function bitsPerPaletteIndex(paletteLength: number): number {
  if (paletteLength <= 1) return 0;
  if (paletteLength === 2) return 1;
  if (paletteLength <= 4) return 2;
  if (paletteLength <= 8) return 3;
  if (paletteLength <= 16) return 4;
  if (paletteLength <= 32) return 5;
  if (paletteLength <= 64) return 6;
  if (paletteLength <= 256) return 8;
  if (paletteLength <= 4096) return 16;
  throw new LevelDbError(`subchunk palette length exceeds 4096: ${paletteLength}`, 'unsupported');
}

export function encodePaletteLayer(
  palette: readonly BedrockPaletteState[],
  indices: Uint16Array,
): Buffer {
  const bits = bitsPerPaletteIndex(palette.length);
  const chunks: Buffer[] = [];
  chunks.push(Buffer.from([bits << 1]));
  if (bits > 0) {
    const valuesPerWord = Math.trunc(32 / bits);
    const mask = (1 << bits) - 1;
    const wordCount = packedWordCount(bits);
    const words = Buffer.allocUnsafe(wordCount * 4);
    const values = new Uint32Array(wordCount);
    for (let index = 0; index < BLOCKS_PER_SUBCHUNK; index++) {
      const value = indices[index]!;
      if (value > mask)
        throw new LevelDbError(`palette index ${value} does not fit ${bits} bits`, 'invalid-argument');
      values[Math.floor(index / valuesPerWord)]! |= value << ((index % valuesPerWord) * bits);
    }
    for (let index = 0; index < wordCount; index++) words.writeUInt32LE(values[index]! >>> 0, index * 4);
    chunks.push(words);
    const paletteLength = Buffer.allocUnsafe(4);
    paletteLength.writeInt32LE(palette.length);
    chunks.push(paletteLength);
  }
  for (const state of palette) chunks.push(canonicalPaletteStateNbt(state));
  return Buffer.concat(chunks);
}

export function encodeSubchunkV8(storages: readonly { palette: BedrockPaletteState[]; indices: Uint16Array }[]): Buffer {
  if (storages.length < 1 || storages.length > 2)
    throw new LevelDbError(`unsupported subchunk storage count ${storages.length}`, 'unsupported');
  const chunks: Buffer[] = [Buffer.from([SUBCHUNK_FORMAT_VERSION, storages.length])];
  for (const storage of storages) chunks.push(encodePaletteLayer(storage.palette, storage.indices));
  return Buffer.concat(chunks);
}

export function decodedSubchunkIndices(storage: ParsedBlockStorage, x: number, y: number, z: number): number {
  return storage.indices[x * 256 + z * 16 + y] ?? 0;
}

export function subchunkBlockAt(storage: ParsedBlockStorage | undefined, x: number, y: number, z: number): BedrockPaletteState | undefined {
  if (!storage) return undefined;
  const index = storage.indices[x * 256 + z * 16 + y];
  if (index === undefined) return undefined;
  return storage.palette[index];
}
