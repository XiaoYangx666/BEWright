import { LevelDbError } from '@bewright/leveldb';
import { ChunkTag } from './common.js';

type BiomeStorage =
  | { sentinel: true }
  | { bits: number; palette: number[]; indices: Uint16Array };

export type ParsedBiome =
  | { kind: 'data3d'; heightMap: Int16Array; storages: BiomeStorage[] }
  | { kind: 'data2d'; tag: number; heightMap: Int16Array; biomes: Buffer };

const MAX_BIOME_PALETTE = 256;
const VALID_BIOME_BITS_MASK = (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 8) | (1 << 16);
const BIOME_SENTINEL = Buffer.from([0xff]);

export function parseHeightMap(bytes: Buffer, offset = 0): Int16Array {
  if (offset + 512 > bytes.length)
    throw new LevelDbError('corrupt world: height map is truncated', 'corrupt');
  const result = new Int16Array(256);
  for (let index = 0; index < 256; index++) result[index] = bytes.readInt16LE(offset + index * 2);
  return result;
}

export function parseBiome(tag: number, value: Buffer): ParsedBiome {
  if (tag === ChunkTag.Data3D) return parseData3d(value);
  if (tag === ChunkTag.Data2D || tag === ChunkTag.Data2DLegacy) return parseData2d(tag, value);
  throw new LevelDbError(`Record tag ${tag} is not a biome record`, 'invalid-argument');
}

function parseData2d(tag: number, value: Buffer): ParsedBiome {
  if (value.length < 768)
    throw new LevelDbError(`corrupt world: Data2D is too short (${value.length} bytes)`, 'corrupt');
  return {
    kind: 'data2d',
    tag,
    heightMap: parseHeightMap(value),
    biomes: Buffer.from(value.subarray(512, 768)),
  };
}

function parseData3d(value: Buffer): ParsedBiome {
  if (value.length < 512)
    throw new LevelDbError(`corrupt world: Data3D is too short (${value.length} bytes)`, 'corrupt');
  const heightMap = parseHeightMap(value);
  const storages: BiomeStorage[] = [];
  let offset = 512;
  while (offset < value.length) {
    const header = value[offset++]!;
    if (header === 0xff) {
      storages.push({ sentinel: true });
      continue;
    }
    const bits = header >> 1;
    let indices: Uint16Array;
    if (bits === 0) {
      indices = new Uint16Array(4096);
    } else {
      if (bits > 16 || ((1 << bits) & VALID_BIOME_BITS_MASK) === 0)
        throw new LevelDbError(`corrupt world: unsupported biome bits-per-value ${bits}`, 'corrupt');
      const valuesPerWord = Math.trunc(32 / bits);
      const wordCount = Math.ceil(4096 / valuesPerWord);
      const wordsLength = wordCount * 4;
      if (offset + wordsLength > value.length)
        throw new LevelDbError('corrupt world: biome palette words are truncated', 'corrupt');
      const mask = (1 << bits) - 1;
      indices = new Uint16Array(4096);
      let count = 0;
      for (let wordOffset = offset; wordOffset < offset + wordsLength && count < 4096; wordOffset += 4) {
        const word = value.readUInt32LE(wordOffset);
        for (let item = 0; item < valuesPerWord && count < 4096; item++)
          indices[count++] = (word >>> (item * bits)) & mask;
      }
      offset += wordsLength;
    }
    let paletteLength: number;
    if (bits === 0) paletteLength = 1;
    else {
      if (offset + 4 > value.length)
        throw new LevelDbError('corrupt world: biome palette length is truncated', 'corrupt');
      paletteLength = value.readInt32LE(offset);
      offset += 4;
      if (paletteLength < 0 || paletteLength > MAX_BIOME_PALETTE)
        throw new LevelDbError(`corrupt world: invalid biome palette length ${paletteLength}`, 'corrupt');
    }
    if (offset + paletteLength * 4 > value.length)
      throw new LevelDbError('corrupt world: biome palette is truncated', 'corrupt');
    const palette: number[] = [];
    for (let index = 0; index < paletteLength; index++) {
      palette.push(value.readInt32LE(offset));
      offset += 4;
    }
    for (const index of indices)
      if (paletteLength > 0 && index >= paletteLength)
        throw new LevelDbError('corrupt world: biome palette index is out of range', 'corrupt');
    storages.push({ bits, palette, indices });
  }
  return { kind: 'data3d', heightMap, storages };
}

function bitsForPalette(paletteLength: number): number {
  const maxIndex = Math.max(0, paletteLength - 1);
  for (const bits of [1, 2, 3, 4, 5, 6, 8, 16]) if (maxIndex < 1 << bits) return bits;
  throw new LevelDbError(`biome palette length ${paletteLength} exceeds encodable range`, 'unsupported');
}

function encodeHeightMap(heightMap: Int16Array): Buffer {
  if (heightMap.length !== 256)
    throw new LevelDbError(`height map must contain 256 values, got ${heightMap.length}`, 'invalid-argument');
  const bytes = Buffer.allocUnsafe(512);
  for (let index = 0; index < 256; index++) bytes.writeInt16LE(heightMap[index]!, index * 2);
  return bytes;
}

function encodeBiomeStorage(storage: BiomeStorage): Buffer {
  if ('sentinel' in storage) return BIOME_SENTINEL;
  const { palette, indices } = storage;
  if (palette.length === 0)
    throw new LevelDbError('biome storage palette cannot be empty', 'corrupt');
  if (palette.length === 1 && indices.every((index) => index === 0)) {
    const bytes = Buffer.allocUnsafe(5);
    bytes[0] = 0;
    bytes.writeInt32LE(palette[0]!, 1);
    return bytes;
  }
  const bits = bitsForPalette(palette.length);
  const valuesPerWord = Math.trunc(32 / bits);
  const wordCount = Math.ceil(4096 / valuesPerWord);
  const bytes = Buffer.allocUnsafe(1 + wordCount * 4 + 4 + palette.length * 4);
  let offset = 0;
  bytes[offset++] = bits << 1;
  const mask = (1 << bits) - 1;
  for (let wordIndex = 0; wordIndex < wordCount; wordIndex++) {
    let word = 0;
    for (let item = 0; item < valuesPerWord; item++) {
      const index = wordIndex * valuesPerWord + item;
      if (index >= 4096) break;
      const value = indices[index]!;
      if (value > mask) throw new LevelDbError('biome palette index exceeds bit width', 'corrupt');
      word |= value << (item * bits);
    }
    bytes.writeUInt32LE(word >>> 0, offset);
    offset += 4;
  }
  bytes.writeInt32LE(palette.length, offset);
  offset += 4;
  for (const id of palette) {
    bytes.writeInt32LE(id, offset);
    offset += 4;
  }
  return bytes;
}

export function encodeBiome(biome: ParsedBiome): Buffer {
  if (biome.kind === 'data2d') {
    const height = encodeHeightMap(biome.heightMap);
    if (biome.biomes.length !== 256)
      throw new LevelDbError(`2D biome map must contain 256 values, got ${biome.biomes.length}`, 'corrupt');
    return Buffer.concat([height, biome.biomes]);
  }
  const chunks: Buffer[] = [encodeHeightMap(biome.heightMap)];
  for (const storage of biome.storages) chunks.push(encodeBiomeStorage(storage));
  return Buffer.concat(chunks);
}

export function emptyBiome(tag: number, heightMap: Int16Array): { tag: number; value: Buffer } {
  if (tag === ChunkTag.Data2D || tag === ChunkTag.Data2DLegacy) {
    // A new old-format chunk has no stored biomes; default ids keep the record valid.
    const biomes = Buffer.alloc(256);
    return { tag, value: Buffer.concat([encodeHeightMap(heightMap), biomes]) };
  }
  return {
    tag: ChunkTag.Data3D,
    value: Buffer.concat([encodeHeightMap(heightMap)]),
  };
}
