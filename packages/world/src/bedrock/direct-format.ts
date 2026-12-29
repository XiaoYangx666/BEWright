import { open, type FileHandle } from 'node:fs/promises';
import { TARGET } from '@bewright/blocks/target';
import { validateBlockState } from '@bewright/blocks/registry';
import { assertBox, contains, type Box, type State, type Structure } from '@bewright/core';
import { LevelDbError } from '@bewright/leveldb';
import type { NbtTag } from '@bewright/structure/nbt';
import { DEFAULT_BLOCK_VERSION, type BedrockPaletteState } from './common.js';

export const DIRECT_STRUCTURE_MAGIC = 'BLKWRDIR';
export const DIRECT_STRUCTURE_VERSION = 1;
export const DIRECT_STRUCTURE_RECORDS = 65536;
export const DIRECT_STRUCTURE_RECORD_BYTES = 16;

function u32(value: number) {
  const result = Buffer.allocUnsafe(4);
  result.writeUInt32LE(value);
  return result;
}
function i32(value: number) {
  const result = Buffer.allocUnsafe(4);
  result.writeInt32LE(value);
  return result;
}
function text(value: string) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
}

function paletteEntry(state: State): Buffer {
  const parts: Buffer[] = [text(state.name)];
  const entries = Object.entries(state.states).sort(([a], [b]) => a.localeCompare(b));
  parts.push(u32(entries.length));
  for (const [key, value] of entries) {
    parts.push(text(key));
    if (typeof value === 'string') parts.push(Buffer.from([0]), text(value));
    else if (typeof value === 'number') parts.push(Buffer.from([1]), i32(value));
    else parts.push(Buffer.from([2, value ? 1 : 0]));
  }
  return Buffer.concat(parts);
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

type DirectStructurePlan = {
  header: Buffer;
  blocks: number;
  remap: Map<number, number>;
};

function directStructurePlan(structure: Structure, region: Box, validate = true): DirectStructurePlan {
  const ids = new Set<number>();
  let blocks = 0;
  structure.forEach((_x, _y, _z, id) => {
    ids.add(id);
    blocks++;
  }, region);
  const orderedIds = [...ids].sort((a, b) => a - b);
  const palette = orderedIds.map((id) => {
    const state = structure.palette[id];
    if (!state) throw new Error(`Missing palette state ${id}`);
    if (validate) validateBlockState(state);
    return paletteEntry(state);
  });
  const size = region.max.map((value, axis) => value - region.min[axis]) as [number, number, number];
  const header = Buffer.concat([
    Buffer.from(DIRECT_STRUCTURE_MAGIC),
    u32(DIRECT_STRUCTURE_VERSION),
    ...size.map(i32),
    i32(TARGET.blockVersion),
    u32(palette.length),
    ...palette,
  ]);
  return { header, blocks, remap: new Map(orderedIds.map((id, index) => [id, index + 1])) };
}

function* directStructureRecords(
  structure: Structure,
  region: Box,
  remap: Map<number, number>,
  recordsPerChunk: number,
): Generator<Buffer> {
  const chunkBytes = recordsPerChunk * DIRECT_STRUCTURE_RECORD_BYTES;
  const [minX, minY, minZ] = region.min;
  let scratch = Buffer.allocUnsafe(chunkBytes);
  let offset = 0,
    written = 0;
  for (const {
    origin: [ox, oy, oz],
    cells,
  } of [...structure.chunksIn(region)].sort(
    (a, b) => a.origin[0] - b.origin[0] || a.origin[2] - b.origin[2] || a.origin[1] - b.origin[1],
  )) {
    for (let i = 0; i < cells.length; i++) {
      const id = cells[i];
      if (!id) continue;
      const x = ox + Math.floor(i / 256),
        y = oy + (Math.floor(i / 16) % 16),
        z = oz + (i % 16);
      if (!contains(region, x, y, z)) continue;
      offset = scratch.writeUInt32LE(x - minX, offset);
      offset = scratch.writeUInt32LE(y - minY, offset);
      offset = scratch.writeUInt32LE(z - minZ, offset);
      offset = scratch.writeUInt32LE(remap.get(id)!, offset);
      if (++written === recordsPerChunk) {
        yield scratch;
        scratch = Buffer.allocUnsafe(chunkBytes);
        offset = 0;
        written = 0;
      }
    }
  }
  if (offset > 0) yield scratch.subarray(0, offset);
}

export type DirectStructureStream = Readonly<{
  blocks: number;
  chunks: Iterable<Buffer>;
}>;

export function directStructureStream(
  structure: Structure,
  region: Box,
  options: { recordsPerChunk?: number; worldSnapshot?: boolean } = {},
): DirectStructureStream {
  assertBox(region);
  const recordsPerChunk = options.recordsPerChunk ?? DIRECT_STRUCTURE_RECORDS;
  if (!Number.isSafeInteger(recordsPerChunk) || recordsPerChunk < 1)
    throw new Error(`recordsPerChunk must be a positive integer: ${recordsPerChunk}`);
  const plan = directStructurePlan(structure, region, !options.worldSnapshot);
  return {
    blocks: plan.blocks,
    chunks: (function* () {
      yield plan.header;
      yield u32(plan.blocks);
      yield* directStructureRecords(structure, region, plan.remap, recordsPerChunk);
    })(),
  };
}

export function encodeDirectStructure(structure: Structure, region: Box): Buffer {
  assertBox(region);
  const plan = directStructurePlan(structure, region);
  const out = Buffer.allocUnsafe(plan.header.length + 4 + plan.blocks * DIRECT_STRUCTURE_RECORD_BYTES);
  plan.header.copy(out, 0);
  let offset = out.writeUInt32LE(plan.blocks, plan.header.length);
  for (const chunk of directStructureRecords(structure, region, plan.remap, DIRECT_STRUCTURE_RECORDS)) {
    chunk.copy(out, offset);
    offset += chunk.length;
  }
  if (offset !== out.length) throw new Error(`Direct payload length mismatch: ${offset} of ${out.length}`);
  return out;
}

export type ParsedDirectPayload = {
  size: [number, number, number];
  blockVersion: number;
  palette: BedrockPaletteState[];
  blocks: { x: number; y: number; z: number; paletteIndex: number }[];
};

export function parseDirectStructurePayload(bytes: Buffer): ParsedDirectPayload {
  let offset = 0;
  const need = (count: number, label: string) => {
    if (offset + count > bytes.length)
      throw new LevelDbError(`corrupt direct structure payload: truncated ${label}`, 'corrupt');
    const start = offset;
    offset += count;
    return bytes.subarray(start, offset);
  };
  const u8 = () => need(1, 'byte')[0]!;
  const readU32 = () => need(4, 'u32').readUInt32LE(0);
  const readI32 = () => need(4, 'i32').readInt32LE(0);
  const readString = () => {
    const length = readU32();
    const value = need(length, 'string').toString('utf8');
    if (!Buffer.from(value, 'utf8').equals(bytes.subarray(offset - length, offset)))
      throw new LevelDbError('corrupt direct structure payload: invalid UTF-8', 'corrupt');
    return value;
  };
  const magic = need(8, 'magic').toString('ascii');
  if (magic !== DIRECT_STRUCTURE_MAGIC)
    throw new LevelDbError('invalid direct structure magic', 'corrupt');
  if (readU32() !== DIRECT_STRUCTURE_VERSION)
    throw new LevelDbError('unsupported direct structure version', 'unsupported');
  const size: [number, number, number] = [readI32(), readI32(), readI32()];
  if (size.some((value) => value <= 0))
    throw new LevelDbError('invalid direct structure size', 'corrupt');
  const blockVersion = readI32();
  const paletteCount = readU32();
  const palette: BedrockPaletteState[] = [
    { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION },
  ];
  for (let index = 0; index < paletteCount; index++) {
    const name = readString();
    const stateCount = readU32();
    const states: Record<string, NbtTag> = {};
    for (let stateIndex = 0; stateIndex < stateCount; stateIndex++) {
      const key = readString();
      const kind = u8();
      if (kind === 0) states[key] = { type: 'string', value: readString() };
      else if (kind === 1) states[key] = { type: 'int', value: readI32() };
      else if (kind === 2) states[key] = { type: 'byte', value: u8() === 0 ? 0 : 1 };
      else throw new LevelDbError('corrupt direct structure payload: invalid state value type', 'corrupt');
    }
    palette.push({ name, states, version: blockVersion });
  }
  const blockCount = readU32();
  const blocks: ParsedDirectPayload['blocks'] = [];
  for (let index = 0; index < blockCount; index++) {
    const x = readU32();
    const y = readU32();
    const z = readU32();
    const paletteIndex = readU32();
    if (paletteIndex === 0 || paletteIndex >= palette.length)
      throw new LevelDbError('corrupt direct structure payload: palette index is out of range', 'corrupt');
    if (x >= size[0] || y >= size[1] || z >= size[2])
      throw new LevelDbError('corrupt direct structure payload: block coordinate is out of bounds', 'corrupt');
    blocks.push({ x, y, z, paletteIndex });
  }
  if (offset !== bytes.length)
    throw new LevelDbError('corrupt direct structure payload: trailing bytes', 'corrupt');
  return { size, blockVersion, palette, blocks };
}

export type DirectStructureHeader = {
  size: [number, number, number];
  blockVersion: number;
  palette: BedrockPaletteState[];
  blocks: number;
};

class DirectFileReader {
  private readonly buffer = Buffer.allocUnsafe(64 * 1024);
  private bufferStart = 0;
  private bufferEnd = 0;
  private fileOffset = 0;
  private consumedBytes = 0;

  constructor(
    private readonly handle: FileHandle,
    readonly size: number,
    private readonly path: string,
  ) {}

  get consumed() {
    return this.consumedBytes;
  }

  private async ensure(length: number) {
    if (this.bufferEnd - this.bufferStart >= length) return;
    const remaining = this.bufferEnd - this.bufferStart;
    if (remaining > 0 && this.bufferStart > 0) {
      this.buffer.copy(this.buffer, 0, this.bufferStart, this.bufferEnd);
    }
    this.bufferStart = 0;
    this.bufferEnd = remaining;
    while (this.bufferEnd < length) {
      const space = this.buffer.length - this.bufferEnd;
      if (space <= 0) break;
      const { bytesRead } = await this.handle.read(
        this.buffer,
        this.bufferEnd,
        space,
        this.fileOffset,
      );
      if (bytesRead === 0) break;
      this.fileOffset += bytesRead;
      this.bufferEnd += bytesRead;
    }
  }

  async readBytes(length: number): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0);
    if (length <= this.buffer.length) {
      await this.ensure(length);
      if (this.bufferEnd - this.bufferStart < length)
        throw new LevelDbError('corrupt direct structure payload: truncated data', 'corrupt', { path: this.path });
      const slice = this.buffer.subarray(this.bufferStart, this.bufferStart + length);
      this.bufferStart += length;
      this.consumedBytes += length;
      return slice;
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    const buffered = Math.min(this.bufferEnd - this.bufferStart, length);
    if (buffered > 0) {
      this.buffer.copy(out, 0, this.bufferStart, this.bufferStart + buffered);
      this.bufferStart += buffered;
      this.consumedBytes += buffered;
      written = buffered;
    }
    while (written < length) {
      const { bytesRead } = await this.handle.read(out, written, length - written, this.fileOffset);
      if (bytesRead === 0)
        throw new LevelDbError('corrupt direct structure payload: truncated data', 'corrupt', { path: this.path });
      this.fileOffset += bytesRead;
      written += bytesRead;
      this.consumedBytes += bytesRead;
    }
    return out;
  }

  async readU32(): Promise<number> {
    return (await this.readBytes(4)).readUInt32LE(0);
  }

  async readI32(): Promise<number> {
    return (await this.readBytes(4)).readInt32LE(0);
  }

  async readString(): Promise<string> {
    const length = await this.readU32();
    const bytes = await this.readBytes(length);
    const value = bytes.toString('utf8');
    if (!Buffer.from(value, 'utf8').equals(bytes))
      throw new LevelDbError('corrupt direct structure payload: invalid UTF-8', 'corrupt', { path: this.path });
    return value;
  }
}

/**
 * Read a direct structure payload file in bounded memory. The header callback
 * runs before records are delivered; records are parsed from fixed-size batches
 * and never materialized as an array of objects.
 */
export async function readDirectStructureFile(
  path: string,
  visitors: {
    onHeader?: (header: DirectStructureHeader) => void;
    onBlock?: (x: number, y: number, z: number, paletteIndex: number) => void;
    batchRecords?: number;
  } = {},
): Promise<DirectStructureHeader> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    throw new LevelDbError(
      `cannot open direct structure payload ${path}: ${error instanceof Error ? error.message : String(error)}`,
      'not-found',
      { path, cause: error },
    );
  }
  try {
    const info = await handle.stat();
    const reader = new DirectFileReader(handle, info.size, path);
    const need = async (length: number, label: string) => {
      if (length < 0 || reader.consumed + length > info.size)
        throw new LevelDbError(`corrupt direct structure payload: truncated ${label}`, 'corrupt', { path });
    };
    await need(8 + 4, 'header');
    const magic = (await reader.readBytes(8)).toString('ascii');
    if (magic !== DIRECT_STRUCTURE_MAGIC)
      throw new LevelDbError('invalid direct structure magic', 'corrupt', { path });
    if ((await reader.readU32()) !== DIRECT_STRUCTURE_VERSION)
      throw new LevelDbError('unsupported direct structure version', 'unsupported', { path });
    await need(12, 'size');
    const size: [number, number, number] = [await reader.readI32(), await reader.readI32(), await reader.readI32()];
    if (size.some((value) => value <= 0))
      throw new LevelDbError('invalid direct structure size', 'corrupt', { path });
    await need(4, 'block version');
    const blockVersion = await reader.readI32();
    await need(4, 'palette count');
    const paletteCount = await reader.readU32();
    const palette: BedrockPaletteState[] = [
      { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION },
    ];
    for (let index = 0; index < paletteCount; index++) {
      const name = await reader.readString();
      await need(4, 'palette state count');
      const stateCount = await reader.readU32();
      const states: Record<string, NbtTag> = {};
      for (let stateIndex = 0; stateIndex < stateCount; stateIndex++) {
        const key = await reader.readString();
        await need(1, 'state value kind');
        const kind = (await reader.readBytes(1))[0]!;
        if (kind === 0) states[key] = { type: 'string', value: await reader.readString() };
        else if (kind === 1) states[key] = { type: 'int', value: await reader.readI32() };
        else if (kind === 2) {
          await need(1, 'byte state');
          states[key] = { type: 'byte', value: (await reader.readBytes(1))[0]! === 0 ? 0 : 1 };
        } else throw new LevelDbError('corrupt direct structure payload: invalid state value type', 'corrupt', { path });
      }
      palette.push({ name, states, version: blockVersion });
    }
    await need(4, 'block count');
    const blocks = await reader.readU32();
    const header: DirectStructureHeader = { size, blockVersion, palette, blocks };
    visitors.onHeader?.(header);
    const batchRecords = visitors.batchRecords ?? 2048;
    if (!Number.isSafeInteger(batchRecords) || batchRecords < 1)
      throw new LevelDbError('invalid direct structure batch size', 'invalid-argument', { path });
    let readBlocks = 0;
    while (readBlocks < blocks) {
      const count = Math.min(batchRecords, blocks - readBlocks);
      await need(count * DIRECT_STRUCTURE_RECORD_BYTES, 'block records');
      const bytes = await reader.readBytes(count * DIRECT_STRUCTURE_RECORD_BYTES);
      for (let index = 0; index < count; index++) {
        const offset = index * DIRECT_STRUCTURE_RECORD_BYTES;
        const x = bytes.readUInt32LE(offset);
        const y = bytes.readUInt32LE(offset + 4);
        const z = bytes.readUInt32LE(offset + 8);
        const paletteIndex = bytes.readUInt32LE(offset + 12);
        if (paletteIndex === 0 || paletteIndex >= palette.length)
          throw new LevelDbError('corrupt direct structure payload: palette index is out of range', 'corrupt', {
            path,
          });
        if (x >= size[0] || y >= size[1] || z >= size[2])
          throw new LevelDbError('corrupt direct structure payload: block coordinate is out of bounds', 'corrupt', {
            path,
          });
        visitors.onBlock?.(x, y, z, paletteIndex);
      }
      readBlocks += count;
    }
    if (reader.consumed !== info.size)
      throw new LevelDbError('corrupt direct structure payload: trailing bytes', 'corrupt', { path });
    return header;
  } finally {
    await handle.close();
  }
}
