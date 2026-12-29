import { CHUNK } from '@bewright/core';
import type { MeshData } from './mesher.js';

/**
 * On-disk mesh cache: one packed file per chunk, written once and reused across
 * builds. Packing matters because the naive form both dominated the build's write
 * time and bloated the cache — it wrote nine files per chunk, each opened with a
 * full mkdir/write/unlink/rename, and stored the mesh as 32 bytes per vertex:
 *
 *   - every quad became six independent vertices, repeating one rectangle's
 *     colour six times;
 *   - block and sky light are integers 0..15 yet took two float32 each;
 *   - a quad's colour is one of a handful of values per chunk yet took 12 bytes.
 *
 * So colours and alphas become small per-chunk tables with one index per vertex,
 * light and sky share a byte, and positions are stored relative to their chunk as
 * scaled int16 whenever that is exact. Every step is verified while packing and
 * falls back to raw float32, so decoding reproduces the mesher's buffers exactly.
 *
 * Layout (little-endian uint32 header, then blocks in this order):
 *   magic | version | positionScale | flags | colorCount | alphaCount |
 *   opaqueVerts | translucentVerts | byteLength
 *   colour table | alpha table |
 *   opaque positions | opaque colour index | opaque light+sky |
 *   translucent positions | translucent colour index | translucent light+sky |
 *   translucent alpha index
 */

/** Buffer order is part of `MeshData` and of what a decoder returns; append only. */
export const MESH_BUFFERS = [
  'positions',
  'colors',
  'lights',
  'skies',
  'translucentPositions',
  'translucentColors',
  'translucentLights',
  'translucentSkies',
  'translucentAlphas',
] as const;

type MeshBufferName = (typeof MESH_BUFFERS)[number];
type MeshBuffers = Record<MeshBufferName, Float32Array>;

const MAGIC = 0xb1_0d_1e56;
const HEADER_U32 = 9;
const HEADER_BYTES = HEADER_U32 * 4;
const FLAG_RAW_POSITIONS = 1;
const FLAG_RAW_LIGHT = 2;
const FLAG_RAW_COLORS = 4;
const FLAG_RAW_ALPHAS = 8;

/**
 * Bumped whenever the mesher's output for identical input can change (algorithm,
 * packed layout, material table). A mismatch invalidates every cached entry.
 */
export const MESH_CACHE_VERSION = 7;

/** Positions are chunk-local, so both packing and decoding need the chunk origin. */
type Origin = readonly number[];

const NEEDS_ORIGIN = 'Mesh positions are chunk-local, so the chunk origin is required';

/** Chunk-local coordinates at one shared scale, or null when that is not exact. */
function scalePositions(buffers: readonly Float32Array[], origin: Origin, scale: number) {
  const scaled: Buffer[] = [];
  for (const source of buffers) {
    const out = new Int16Array(source.length);
    for (let i = 0; i < source.length; i++) {
      const value = (source[i] - origin[i % 3]) * scale;
      const rounded = Math.round(value);
      if (rounded !== value || rounded < -32768 || rounded > 32767) return null;
      out[i] = rounded;
    }
    scaled.push(Buffer.from(out.buffer, out.byteOffset, out.byteLength));
  }
  return scaled;
}

const asBytes = (array: Float32Array) => Buffer.from(array.buffer, array.byteOffset, array.byteLength);

/**
 * Fixed-point when the chunk allows it, raw float32 otherwise.
 *
 * Representability is monotone in the scale: a coordinate that is exact at some
 * power of two stays exact at every larger one, because `(p - origin) * 2S` is
 * just twice the integer `(p - origin) * S`. So the largest scale that still fits
 * int16 is the only candidate worth trying, and one failed check proves that no
 * scale works. Glass insets are a plain 0.04, which has no exact binary
 * fraction, so decorative chunks fall back while cube-heavy ones stay compact.
 */
function encodePositions(buffers: readonly Float32Array[], origin: Origin) {
  let widest = 0;
  for (const source of buffers)
    for (let i = 0; i < source.length; i++) {
      const local = Math.abs(source[i] - origin[i % 3]);
      if (!(local > widest)) continue;
      widest = local;
    }
  const scale = widest === 0 ? 1 : 2 ** Math.min(30, Math.floor(Math.log2(32767 / widest)));
  if (scale < 1) return { buffers: buffers.map(asBytes), scale: 1, raw: true };
  const scaled = scalePositions(buffers, origin, scale);
  if (scaled) return { buffers: scaled, scale, raw: false };
  return { buffers: buffers.map(asBytes), scale: 1, raw: true };
}

/** Distinct-value table for a channel whose values repeat in long runs. */
function encodeTable(values: Float32Array, stride: number, limit: number) {
  // The index width follows the limit, and the reader must agree on it.
  const keys = limit <= 255 ? new Uint8Array(values.length / stride) : new Uint16Array(values.length / stride);
  const table: number[] = [];
  const distinct = () => table.length / stride;
  const matches = (entry: number, base: number) => {
    for (let channel = 0; channel < stride; channel++)
      if (table[entry * stride + channel] !== values[base + channel]) return false;
    return true;
  };
  // The six vertices of a merged rectangle share one colour, so most lookups are
  // answered by the previous entry; the table itself stays tiny, which makes a
  // scan cheaper than hashing a string key per run.
  let previous = -1;
  for (let i = 0; i < keys.length; i++) {
    const base = i * stride;
    if (previous >= 0 && matches(previous, base)) {
      keys[i] = previous;
      continue;
    }
    let found = -1;
    for (let entry = 0; entry < distinct(); entry++)
      if (matches(entry, base)) {
        found = entry;
        break;
      }
    if (found < 0) {
      if (distinct() >= limit) return null;
      found = distinct();
      for (let channel = 0; channel < stride; channel++) table.push(values[base + channel]);
    }
    previous = found;
    keys[i] = found;
  }
  return { table: Float32Array.from(table), keys };
}

/** float32 of k/15, so a level can be recognised without re-rounding per vertex. */
const LEVELS = Float32Array.from({ length: 16 }, (_, k) => Math.fround(k / 15));

/** Light and sky are always k/15; packing them into one byte must never round. */
function packLightSky(lights: Float32Array, skies: Float32Array) {
  const packed = new Uint8Array(lights.length);
  for (let i = 0; i < lights.length; i++) {
    const level = Math.round(lights[i] * 15);
    const sky = Math.round(skies[i] * 15);
    if (level < 0 || level > 15 || sky < 0 || sky > 15) return null;
    if (lights[i] !== LEVELS[level] || skies[i] !== LEVELS[sky]) return null;
    packed[i] = level * 16 + sky;
  }
  return packed;
}

export function packMeshData(data: MeshData, origin: Origin): Buffer {
  if (origin.length !== 3) throw new Error(NEEDS_ORIGIN);
  const opaqueVerts = data.positions.length / 3;
  const translucentVerts = data.translucentPositions.length / 3;

  // One flag per channel covers both passes, so a channel is either compact or
  // raw as a whole.
  const opaqueColors = encodeTable(data.colors, 3, 65535);
  const translucentColors = encodeTable(data.translucentColors, 3, 65535);
  const colorTable =
    opaqueColors && translucentColors ? { opaque: opaqueColors, translucent: translucentColors } : null;
  const alphas = encodeTable(data.translucentAlphas, 1, 255);
  const opaqueLight = packLightSky(data.lights, data.skies);
  const translucentLight = packLightSky(data.translucentLights, data.translucentSkies);
  const positions = encodePositions([data.positions, data.translucentPositions], origin);
  let flags = 0;
  if (positions.raw) flags |= FLAG_RAW_POSITIONS;
  if (!opaqueLight || !translucentLight) flags |= FLAG_RAW_LIGHT;
  if (!colorTable) flags |= FLAG_RAW_COLORS;
  if (!alphas) flags |= FLAG_RAW_ALPHAS;

  // One colour table serves both passes: opaque and translucent share a palette.
  const colors =
    colorTable === null
      ? null
      : {
          table: Float32Array.from([...colorTable.opaque.table, ...colorTable.translucent.table]),
          opaqueIndex: colorTable.opaque.keys,
          translucentIndex: Uint16Array.from(
            colorTable.translucent.keys,
            (value) => value + colorTable.opaque.table.length / 3,
          ),
        };
  const lightBytes = (packed: Uint8Array | null, levels: Float32Array, skies: Float32Array) =>
    packed
      ? Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength)
      : Buffer.concat([asBytes(levels), asBytes(skies)]);
  const blocks = [
    colors ? Buffer.from(colors.table.buffer, colors.table.byteOffset, colors.table.byteLength) : Buffer.alloc(0),
    alphas ? asBytes(alphas.table) : Buffer.alloc(0),
    positions.buffers[0]!,
    colors
      ? Buffer.from(colors.opaqueIndex.buffer, colors.opaqueIndex.byteOffset, colors.opaqueIndex.byteLength)
      : asBytes(data.colors),
    lightBytes(opaqueLight, data.lights, data.skies),
    positions.buffers[1]!,
    colors
      ? Buffer.from(
          colors.translucentIndex.buffer,
          colors.translucentIndex.byteOffset,
          colors.translucentIndex.byteLength,
        )
      : asBytes(data.translucentColors),
    lightBytes(translucentLight, data.translucentLights, data.translucentSkies),
    alphas
      ? Buffer.from(alphas.keys.buffer, alphas.keys.byteOffset, alphas.keys.byteLength)
      : asBytes(data.translucentAlphas),
  ];
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(MAGIC, 0);
  header.writeUInt32LE(MESH_CACHE_VERSION, 4);
  header.writeUInt32LE(positions.scale, 8);
  header.writeUInt32LE(flags, 12);
  header.writeUInt32LE(colors ? colors.table.length / 3 : 0, 16);
  header.writeUInt32LE(alphas ? alphas.table.length : 0, 20);
  header.writeUInt32LE(opaqueVerts, 24);
  header.writeUInt32LE(translucentVerts, 28);
  header.writeUInt32LE(HEADER_BYTES + blocks.reduce((total, block) => total + block.length, 0), 32);
  return Buffer.concat([header, ...blocks]);
}

export type PackedPositions =
  | { kind: 'raw'; values: Float32Array }
  | { kind: 'local'; values: Int16Array; scale: number; origin: readonly number[] };
export type PackedColors =
  | { kind: 'raw'; values: Float32Array }
  | { kind: 'table'; table: Float32Array; indices: Uint16Array };
export type PackedLight =
  | { kind: 'raw'; levels: Float32Array; skies: Float32Array }
  | { kind: 'packed'; values: Uint8Array };
export type PackedAlphas =
  | { kind: 'raw'; values: Float32Array }
  | { kind: 'table'; table: Float32Array; indices: Uint8Array };

/**
 * Parsed view over one packed chunk. Large channels reference the original
 * buffer (no copies) whenever their offsets satisfy typed-array alignment, so
 * streaming rasterization can consume resident packed chunks one at a time.
 */
export type PackedMeshChunk = {
  opaqueVerts: number;
  translucentVerts: number;
  opaquePositions: PackedPositions;
  opaqueColors: PackedColors;
  opaqueLight: PackedLight;
  translucentPositions: PackedPositions;
  translucentColors: PackedColors;
  translucentLight: PackedLight;
  translucentAlphas: PackedAlphas;
};

const align = (bytes: Uint8Array, offset: number, size: number) => ((bytes.byteOffset + offset) % size === 0 ? 1 : 0);

/** Typed-array view when aligned; otherwise an aligned copy of just this block. */
function block<T>(
  bytes: Uint8Array,
  offset: number,
  byteLength: number,
  Ctor:
    | Float32ArrayConstructor
    | Uint16ArrayConstructor
    | Int16ArrayConstructor
    | Uint8ArrayConstructor,
): T {
  const size = Ctor.BYTES_PER_ELEMENT;
  if (align(bytes, offset, size))
    return new Ctor(bytes.buffer as ArrayBuffer, bytes.byteOffset + offset, byteLength / size) as unknown as T;
  const copy = bytes.slice(offset, offset + byteLength);
  return new Ctor(copy.buffer as ArrayBuffer, copy.byteOffset, byteLength / size) as unknown as T;
}

export function parsePackedMesh(buffer: Buffer | Uint8Array, origin: Origin): PackedMeshChunk {
  if (origin.length !== 3) throw new Error(NEEDS_ORIGIN);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER_BYTES || view.getUint32(0, true) !== MAGIC)
    throw new Error('Not a blockwright mesh chunk');
  if (view.getUint32(4, true) !== MESH_CACHE_VERSION)
    throw new Error(`Mesh cache version mismatch: found ${view.getUint32(4, true)}, expected ${MESH_CACHE_VERSION}`);
  if (view.getUint32(32, true) !== bytes.byteLength) throw new Error('Truncated mesh chunk');
  const scale = view.getUint32(8, true);
  const flags = view.getUint32(12, true);
  const colorCount = view.getUint32(16, true);
  const alphaCount = view.getUint32(20, true);
  const opaqueVerts = view.getUint32(24, true);
  const translucentVerts = view.getUint32(28, true);
  const rawPositions = (flags & FLAG_RAW_POSITIONS) !== 0;
  const rawLight = (flags & FLAG_RAW_LIGHT) !== 0;
  const rawColors = (flags & FLAG_RAW_COLORS) !== 0;
  const rawAlphas = (flags & FLAG_RAW_ALPHAS) !== 0;

  let offset = HEADER_BYTES;
  const ensure = (byteLength: number) => {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || offset + byteLength > bytes.byteLength)
      throw new Error('Truncated mesh chunk');
  };
  const slice = (byteLength: number) => {
    ensure(byteLength);
    const start = offset;
    offset += byteLength;
    return start;
  };
  const colorTable = block<Float32Array>(bytes, slice(colorCount * 12), colorCount * 12, Float32Array);
  const alphaTable = block<Float32Array>(bytes, slice(alphaCount * 4), alphaCount * 4, Float32Array);
  const readPositions = (count: number): PackedPositions => {
    if (rawPositions) {
      const start = slice(count * 12);
      return { kind: 'raw', values: block<Float32Array>(bytes, start, count * 12, Float32Array) };
    }
    const start = slice(count * 6);
    return {
      kind: 'local',
      values: block<Int16Array>(bytes, start, count * 6, Int16Array),
      scale,
      origin,
    };
  };
  const readColors = (count: number): PackedColors => {
    if (rawColors) {
      const start = slice(count * 12);
      return { kind: 'raw', values: block<Float32Array>(bytes, start, count * 12, Float32Array) };
    }
    const start = slice(count * 2);
    return {
      kind: 'table',
      table: colorTable,
      indices: block<Uint16Array>(bytes, start, count * 2, Uint16Array),
    };
  };
  const readLight = (count: number): PackedLight => {
    if (rawLight) {
      const levelsStart = slice(count * 4);
      const skiesStart = slice(count * 4);
      return {
        kind: 'raw',
        levels: block<Float32Array>(bytes, levelsStart, count * 4, Float32Array),
        skies: block<Float32Array>(bytes, skiesStart, count * 4, Float32Array),
      };
    }
    const start = slice(count);
    return { kind: 'packed', values: block<Uint8Array>(bytes, start, count, Uint8Array) };
  };

  const result: PackedMeshChunk = {
    opaqueVerts,
    translucentVerts,
    opaquePositions: readPositions(opaqueVerts),
    opaqueColors: readColors(opaqueVerts),
    opaqueLight: readLight(opaqueVerts),
    translucentPositions: readPositions(translucentVerts),
    translucentColors: readColors(translucentVerts),
    translucentLight: readLight(translucentVerts),
    translucentAlphas: { kind: 'raw', values: new Float32Array() },
  };
  if (rawAlphas) {
    const start = slice(translucentVerts * 4);
    result.translucentAlphas = {
      kind: 'raw',
      values: block<Float32Array>(bytes, start, translucentVerts * 4, Float32Array),
    };
  } else {
    const start = slice(translucentVerts);
    result.translucentAlphas = {
      kind: 'table',
      table: alphaTable,
      indices: block<Uint8Array>(bytes, start, translucentVerts, Uint8Array),
    };
  }
  return result;
}

/** Inverse of `packMeshData`, in TypeScript. Kept in step with the browser reader
 *  by a test that decodes the same chunk through both. */
export function unpackMeshData(buffer: Buffer | Uint8Array, origin: Origin): MeshBuffers {
  const packed = parsePackedMesh(buffer, origin);
  const decodePositions = (source: PackedPositions, count: number) => {
    if (source.kind === 'raw') return new Float32Array(source.values);
    const out = new Float32Array(count * 3);
    for (let i = 0; i < out.length; i++) out[i] = source.origin[i % 3] + source.values[i] / source.scale;
    return out;
  };
  const decodeColors = (source: PackedColors, count: number) => {
    if (source.kind === 'raw') return new Float32Array(source.values);
    const out = new Float32Array(count * 3);
    for (let i = 0; i < count; i++)
      for (let channel = 0; channel < 3; channel++)
        out[i * 3 + channel] = source.table[source.indices[i] * 3 + channel];
    return out;
  };
  const decodeLight = (source: PackedLight, count: number) => {
    if (source.kind === 'raw') return { levels: new Float32Array(source.levels), skies: new Float32Array(source.skies) };
    const levels = new Float32Array(count);
    const skies = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      levels[i] = Math.fround((source.values[i] >> 4) / 15);
      skies[i] = Math.fround((source.values[i] & 15) / 15);
    }
    return { levels, skies };
  };
  const opaqueLight = decodeLight(packed.opaqueLight, packed.opaqueVerts);
  const translucentLight = decodeLight(packed.translucentLight, packed.translucentVerts);
  let translucentAlphas: Float32Array;
  if (packed.translucentAlphas.kind === 'raw') translucentAlphas = new Float32Array(packed.translucentAlphas.values);
  else {
    const { table, indices } = packed.translucentAlphas;
    translucentAlphas = new Float32Array(packed.translucentVerts);
    for (let i = 0; i < translucentAlphas.length; i++) translucentAlphas[i] = table[indices[i]];
  }
  return {
    positions: decodePositions(packed.opaquePositions, packed.opaqueVerts),
    colors: decodeColors(packed.opaqueColors, packed.opaqueVerts),
    lights: opaqueLight.levels,
    skies: opaqueLight.skies,
    translucentPositions: decodePositions(packed.translucentPositions, packed.translucentVerts),
    translucentColors: decodeColors(packed.translucentColors, packed.translucentVerts),
    translucentLights: translucentLight.levels,
    translucentSkies: translucentLight.skies,
    translucentAlphas,
  };
}

/**
 * Browser-side reader, injected into both preview pages so the format has a
 * second implementation only where one is unavoidable. A test evaluates this
 * source and checks it against `unpackMeshData` on real chunks.
 */
export function meshChunkDecoderSource() {
  return `const chunkOriginFor = (prefix) => {
  // Prefixes end in \`<mesh prefix>.<cx>,<cy>,<cz>\`, so the key follows the last dot.
  const base = prefix.slice(prefix.lastIndexOf('/') + 1);
  const parts = base.slice(base.lastIndexOf('.') + 1).split(',');
  return [Number(parts[0]) * ${CHUNK}, Number(parts[1]) * ${CHUNK}, Number(parts[2]) * ${CHUNK}];
};
const decodeMeshChunk = (bytes, origin) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < ${HEADER_BYTES} || view.getUint32(0, true) !== ${MAGIC}) return null;
  if (view.getUint32(4, true) !== ${MESH_CACHE_VERSION}) throw new Error('Stale mesh chunk: rebuild it');
  if (view.getUint32(32, true) !== bytes.byteLength) throw new Error('Truncated mesh chunk');
  const scale = view.getUint32(8, true), flags = view.getUint32(12, true);
  const colorCount = view.getUint32(16, true), alphaCount = view.getUint32(20, true);
  const opaqueVerts = view.getUint32(24, true), translucentVerts = view.getUint32(28, true);
  let offset = ${HEADER_BYTES};
  const take = (byteLength) => {
    const slice = bytes.slice(offset, offset + byteLength);
    offset += byteLength;
    return slice;
  };
  const colorTable = new Float32Array(take(colorCount * 12).buffer);
  const alphaTable = new Float32Array(take(alphaCount * 4).buffer);
  const readPositions = (count) => {
    if (flags & ${FLAG_RAW_POSITIONS}) return new Float32Array(take(count * 12).buffer);
    const local = new Int16Array(take(count * 6).buffer);
    const out = new Float32Array(count * 3);
    for (let i = 0; i < out.length; i++) out[i] = origin[i % 3] + local[i] / scale;
    return out;
  };
  const readColors = (count) => {
    if (flags & ${FLAG_RAW_COLORS}) return new Float32Array(take(count * 12).buffer);
    const index = new Uint16Array(take(count * 2).buffer);
    const out = new Float32Array(count * 3);
    for (let i = 0; i < count; i++)
      for (let channel = 0; channel < 3; channel++) out[i * 3 + channel] = colorTable[index[i] * 3 + channel];
    return out;
  };
  const readLight = (count) => {
    const levels = new Float32Array(count), skies = new Float32Array(count);
    if (flags & ${FLAG_RAW_LIGHT}) {
      levels.set(new Float32Array(take(count * 4).buffer, 0, count));
      skies.set(new Float32Array(take(count * 4).buffer, 0, count));
    } else {
      const packed = take(count);
      for (let i = 0; i < count; i++) {
        levels[i] = Math.fround((packed[i] >> 4) / 15);
        skies[i] = Math.fround((packed[i] & 15) / 15);
      }
    }
    return { levels, skies };
  };
  const result = {};
  result.positions = readPositions(opaqueVerts);
  result.colors = readColors(opaqueVerts);
  const opaqueLight = readLight(opaqueVerts);
  result.lights = opaqueLight.levels;
  result.skies = opaqueLight.skies;
  result.translucentPositions = readPositions(translucentVerts);
  result.translucentColors = readColors(translucentVerts);
  const translucentLight = readLight(translucentVerts);
  result.translucentLights = translucentLight.levels;
  result.translucentSkies = translucentLight.skies;
  if (flags & ${FLAG_RAW_ALPHAS}) result.translucentAlphas = new Float32Array(take(translucentVerts * 4).buffer);
  else {
    const index = take(translucentVerts);
    const out = new Float32Array(translucentVerts);
    for (let i = 0; i < out.length; i++) out[i] = alphaTable[index[i]];
    result.translucentAlphas = out;
  }
  return result;
};`;
}
