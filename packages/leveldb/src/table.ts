import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { Cursor, crc32c, decompressSnappy, maskedCrc32c } from './coding.js';
import { LevelDbError, asLevelDbError } from './errors.js';

const LEVELDB_TABLE_MAGIC = 0xdb4775248b80fb57n;
const LEVELDB_FOOTER_LEN = 48;
const LEVELDB_BLOCK_TRAILER_LEN = 5;
const CUSTOM_TABLE_MAGIC = Buffer.from('BWLDBTBL1');
const CUSTOM_TABLE_VERSION = 1;
const COMPRESSION_NONE = 0;
const COMPRESSION_SNAPPY = 1;
const COMPRESSION_ZLIB = 2;
const COMPRESSION_BEDROCK_ZLIB = 4;
const MAX_SEQUENCE_TAG = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

export type BlockCacheOptions = { capacityBytes?: number };

class BlockCache {
  private readonly capacity: number;
  private bytes = 0;
  private readonly entries = new Map<string, Buffer>();

  constructor(options: BlockCacheOptions = {}) {
    this.capacity = Math.max(0, options.capacityBytes ?? 32 * 1024 * 1024);
  }

  get(key: string): Buffer | undefined {
    const value = this.entries.get(key);
    if (!value) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: Buffer): void {
    if (this.capacity === 0 || value.length > this.capacity) return;
    const existing = this.entries.get(key);
    if (existing) {
      this.bytes -= existing.length;
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    this.bytes += value.length;
    while (this.bytes > this.capacity) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = this.entries.get(oldest)!;
      this.entries.delete(oldest);
      this.bytes -= evicted.length;
    }
  }
}

export type TableEntry = {
  sequence: bigint;
  type: number;
  value: Buffer;
};

export type TableFileInfo = {
  fileNumber: number;
  path: string;
  size: number;
  smallestUserKey?: Buffer;
  largestUserKey?: Buffer;
};

export class TableReader {
  private fd: number | undefined;
  private indexEntries_: IndexEntry[] | undefined;
  private customEntries: { key: Buffer; value: Buffer }[] | undefined;
  private customLoaded = false;

  constructor(
    private readonly info: TableFileInfo,
    private readonly verifyChecksums: boolean,
    private readonly cache: BlockCache,
  ) {}

  get number() {
    return this.info.fileNumber;
  }

  private openFile(): number {
    if (this.fd === undefined) {
      try {
        this.fd = openSync(this.info.path, 'r');
      } catch (error) {
        throw asLevelDbError(error, 'open table', this.info.path);
      }
    }
    return this.fd;
  }

  close(): void {
    if (this.fd !== undefined) {
      closeSync(this.fd);
      this.fd = undefined;
    }
  }

  private ensureCustom(): boolean {
    if (!this.customLoaded) {
      this.customLoaded = true;
      let header: Buffer;
      try {
        const fd = this.openFile();
        const buffer = Buffer.allocUnsafe(CUSTOM_TABLE_MAGIC.length);
        const count = readSync(fd, buffer, 0, buffer.length, 0);
        header = count === buffer.length ? buffer : buffer.subarray(0, count);
      } catch (error) {
        throw asLevelDbError(error, 'read table header', this.info.path);
      }
      if (header.length === CUSTOM_TABLE_MAGIC.length && header.equals(CUSTOM_TABLE_MAGIC)) {
        const bytes = readFileSync(this.info.path);
        const cursor = new Cursor(bytes, CUSTOM_TABLE_MAGIC.length);
        const version = cursor.take(4, 'custom table version').readUInt32LE();
        if (version !== CUSTOM_TABLE_VERSION)
          throw new LevelDbError(`unsupported table version ${version}`, 'unsupported', { path: this.info.path });
        const compression = cursor.u8();
        const expectedCrc = cursor.take(4, 'custom table crc').readUInt32LE();
        const payload = bytes.subarray(cursor.offset);
        if (this.verifyChecksums && crc32c(payload) !== expectedCrc)
          throw new LevelDbError(`table ${this.info.path} checksum mismatch`, 'corrupt', { path: this.info.path });
        const decoded = decompress(compression, payload, this.info.path);
        const body = new Cursor(decoded);
        const count = body.varint32();
        const entries: { key: Buffer; value: Buffer }[] = [];
        let previous: Buffer | undefined;
        for (let index = 0; index < count; index++) {
          const key = Buffer.from(body.lengthPrefixed('custom table key'));
          const value = Buffer.from(body.lengthPrefixed('custom table value'));
          if (previous && Buffer.compare(previous, key) > 0)
            throw new LevelDbError('corrupt table: custom table keys are not sorted', 'corrupt', {
              path: this.info.path,
            });
          previous = key;
          entries.push({ key, value });
        }
        if (body.remaining !== 0)
          throw new LevelDbError('corrupt table: custom table contains trailing bytes', 'corrupt', {
            path: this.info.path,
          });
        this.customEntries = entries;
      }
    }
    return this.customEntries !== undefined;
  }

  private readBlockAt(handle: BlockHandle, label: string): Buffer {
    const cacheKey = `${this.info.fileNumber}:${handle.offset}:${handle.size}:${this.verifyChecksums ? 1 : 0}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const fd = this.openFile();
    const total = handle.size + LEVELDB_BLOCK_TRAILER_LEN;
    const buffer = Buffer.allocUnsafe(total);
    readExact(fd, buffer, handle.offset, this.info.path);
    const payload = buffer.subarray(0, handle.size);
    const compression = buffer[handle.size]!;
    if (this.verifyChecksums) {
      const expected = buffer.readUInt32LE(handle.size + 1);
      const actual = maskedCrc32c([payload, Buffer.from([compression])]);
      if (actual !== expected)
        throw new LevelDbError(
          `table ${this.info.path} block checksum mismatch at offset ${handle.offset} (${label})`,
          'corrupt',
          { path: this.info.path },
        );
    }
    const decoded = compression === COMPRESSION_NONE ? payload : decompress(compression, payload, this.info.path);
    this.cache.set(cacheKey, decoded);
    return decoded;
  }

  private readBlockByRef(handle: BlockHandle, label: string): Buffer {
    // Keep separate key prevents compressed/uncompressed handle collisions if
    // an offset/size pair somehow referenced both; currently one block per range.
    return this.readBlockAt(handle, label);
  }

  private ensureIndex(): IndexEntry[] {
    if (this.indexEntries_) return this.indexEntries_;
    const fd = this.openFile();
    const fileSize = statSync(this.info.path).size;
    if (fileSize < LEVELDB_FOOTER_LEN)
      throw new LevelDbError(`corrupt table: ${this.info.path} is truncated`, 'corrupt', { path: this.info.path });
    const footer = Buffer.allocUnsafe(LEVELDB_FOOTER_LEN);
    readExact(fd, footer, fileSize - LEVELDB_FOOTER_LEN, this.info.path);
    const magic = footer.readBigUInt64LE(LEVELDB_FOOTER_LEN - 8);
    if (magic !== LEVELDB_TABLE_MAGIC)
      throw new LevelDbError(`table ${this.info.path} has unsupported magic`, 'corrupt', { path: this.info.path });
    const cursor = new Cursor(footer.subarray(0, LEVELDB_FOOTER_LEN - 8));
    parseBlockHandle(cursor); // meta index (unused)
    const indexHandle = parseBlockHandle(cursor);
    const indexBlock = this.readBlockAt(indexHandle, 'index');
    const entries = parseBlockEntries(indexBlock);
    this.indexEntries_ = entries.map(({ internalKey, value }) => {
      const handleCursor = new Cursor(value);
      return { key: internalKey, handle: parseBlockHandle(handleCursor) };
    });
    return this.indexEntries_;
  }

  getLatest(key: Buffer): TableEntry | undefined {
    if (this.ensureCustom()) {
      const entries = this.customEntries!;
      const position = lowerBound(entries, key);
      const entry = entries[position];
      if (!entry || Buffer.compare(entry.key, key) !== 0) return undefined;
      return { sequence: 0n, type: 1, value: entry.value };
    }
    const target = Buffer.concat([key, MAX_SEQUENCE_TAG]);
    const index = this.ensureIndex();
    const blockIndex = firstIndexAtLeast(index, target);
    if (blockIndex >= index.length) return undefined;
    const block = this.readBlockAt(index[blockIndex]!.handle, 'data');
    const entries = parseBlockEntries(block);
    const position = firstEntryAtLeast(entries, target);
    const entry = entries[position];
    if (!entry) return undefined;
    if (entry.internalKey.length < 8) return undefined;
    const userLength = entry.internalKey.length - 8;
    if (userLength !== key.length || Buffer.compare(entry.internalKey.subarray(0, userLength), key) !== 0)
      return undefined;
    return parseTableEntry(entry.internalKey, entry.value);
  }

  createScanner(start?: Buffer, end?: Buffer): TableScanner {
    if (this.ensureCustom()) return new CustomTableScanner(this.customEntries!, start, end);
    return new NativeTableScanner(this, this.verifyChecksums ? this.cache : this.cache, start, end);
  }

  /** Used by NativeTableScanner. */
  readBlock(handle: BlockHandle): Buffer {
    return this.readBlockByRef(handle, 'data');
  }

  /** Used by NativeTableScanner. */
  getIndex(): IndexEntry[] {
    return this.ensureIndex();
  }

  maxSequence(): bigint {
    if (this.ensureCustom()) return 0n;
    const scanner = this.createScanner();
    let max = 0n;
    for (;;) {
      const entry = scanner.next();
      if (!entry) break;
      if (entry.sequence > max) max = entry.sequence;
    }
    return max;
  }

}

type BlockHandle = { offset: number; size: number };
type IndexEntry = { key: Buffer; handle: BlockHandle };
type ParsedEntry = { internalKey: Buffer; value: Buffer };

function parseBlockHandle(cursor: Cursor): BlockHandle {
  const offsetBig = cursor.varint64();
  const sizeBig = cursor.varint64();
  if (offsetBig > BigInt(Number.MAX_SAFE_INTEGER) || sizeBig > BigInt(Number.MAX_SAFE_INTEGER))
    throw new LevelDbError('corrupt table: block handle overflows', 'corrupt');
  return { offset: Number(offsetBig), size: Number(sizeBig) };
}

function readExact(fd: number, buffer: Buffer, position: number, path: string): void {
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (count <= 0) throw new LevelDbError(`corrupt table: truncated read from ${path}`, 'corrupt', { path });
    offset += count;
  }
}

function decompress(tag: number, payload: Buffer, path: string): Buffer {
  try {
    if (tag === COMPRESSION_NONE) return payload;
    if (tag === COMPRESSION_SNAPPY) return decompressSnappy(payload);
    if (tag === COMPRESSION_ZLIB) return inflateSync(payload);
    if (tag === COMPRESSION_BEDROCK_ZLIB) return inflateRawSync(payload);
  } catch (error) {
    if (error instanceof LevelDbError) throw error;
    throw new LevelDbError(
      `compression error in table ${path}: ${error instanceof Error ? error.message : String(error)}`,
      'compression',
      { path, cause: error },
    );
  }
  throw new LevelDbError(`unsupported table compression tag ${tag}`, 'unsupported', { path });
}

function parseBlockEntries(block: Buffer): ParsedEntry[] {
  if (block.length < 4) throw new LevelDbError('corrupt table: block is missing restart count', 'corrupt');
  const restartCount = block.readUInt32LE(block.length - 4);
  const restartBytes = restartCount * 4;
  if (restartBytes + 4 > block.length)
    throw new LevelDbError('corrupt table: block restart array is truncated', 'corrupt');
  const end = block.length - 4 - restartBytes;
  let offset = 0;
  let previous = Buffer.alloc(0);
  const entries: ParsedEntry[] = [];
  while (offset < end) {
    const cursor = new Cursor(block.subarray(0, end), offset);
    const shared = cursor.varint32();
    const nonShared = cursor.varint32();
    const valueLength = cursor.varint32();
    if (shared > previous.length)
      throw new LevelDbError('corrupt table: shared prefix exceeds previous key', 'corrupt');
    if (cursor.remaining < nonShared + valueLength)
      throw new LevelDbError('corrupt table: block entry is truncated', 'corrupt');
    const nonSharedBytes = cursor.take(nonShared, 'key delta');
    const value = cursor.take(valueLength, 'value');
    const internalKey = Buffer.allocUnsafe(shared + nonShared);
    previous.copy(internalKey, 0, 0, shared);
    nonSharedBytes.copy(internalKey, shared);
    offset = cursor.offset;
    previous = internalKey;
    entries.push({ internalKey, value });
  }
  return entries;
}

export function compareInternalKeys(left: Buffer, right: Buffer): number {
  const leftUser = left.length - 8;
  const rightUser = right.length - 8;
  if (leftUser < 0 || rightUser < 0)
    throw new LevelDbError('corrupt table: internal key is shorter than 8 bytes', 'corrupt');
  const min = Math.min(leftUser, rightUser);
  for (let index = 0; index < min; index++) {
    const diff = left[index]! - right[index]!;
    if (diff !== 0) return diff;
  }
  if (leftUser !== rightUser) return leftUser - rightUser;
  // Tag comparison is descending: a larger tag sorts before a smaller tag.
  const leftHigh = left.readUInt32LE(left.length - 4);
  const rightHigh = right.readUInt32LE(right.length - 4);
  if (leftHigh !== rightHigh) return leftHigh > rightHigh ? -1 : 1;
  const leftLow = left.readUInt32LE(left.length - 8);
  const rightLow = right.readUInt32LE(right.length - 8);
  if (leftLow !== rightLow) return leftLow > rightLow ? -1 : 1;
  return 0;
}

function parseTableEntry(internalKey: Buffer, value: Buffer): TableEntry {
  const low = internalKey.readUInt32LE(internalKey.length - 8);
  const high = internalKey.readUInt32LE(internalKey.length - 4);
  const type = low & 0xff;
  const sequence = (BigInt(high) << 24n) | BigInt(low >>> 8);
  return { sequence, type, value };
}

function firstIndexAtLeast(entries: readonly IndexEntry[], target: Buffer): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareInternalKeys(entries[mid]!.key, target) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function firstEntryAtLeast(entries: readonly ParsedEntry[], target: Buffer): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareInternalKeys(entries[mid]!.internalKey, target) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function lowerBound(entries: readonly { key: Buffer }[], key: Buffer): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (Buffer.compare(entries[mid]!.key, key) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

export type TableScanEntry = TableEntry & { key: Buffer };

export interface TableScanner {
  next(): TableScanEntry | undefined;
}

class NativeTableScanner implements TableScanner {
  private readonly index: IndexEntry[];
  private readonly startInternal: Buffer | undefined;
  private blockIndex = 0;
  private entries: ParsedEntry[] = [];
  private entryIndex = 0;
  private previousUserKey: Buffer | undefined;
  private done = false;

  constructor(
    private readonly table: TableReader,
    _cache: BlockCache,
    start: Buffer | undefined,
    private readonly end: Buffer | undefined,
  ) {
    this.index = table.getIndex();
    if (start) {
      const target = Buffer.concat([start, MAX_SEQUENCE_TAG]);
      this.startInternal = target;
      this.blockIndex = firstIndexAtLeast(this.index, target);
    }
  }

  private loadNextBlock(): boolean {
    while (this.blockIndex < this.index.length && this.entries.length === 0) {
      const block = this.table.readBlock(this.index[this.blockIndex]!.handle);
      this.entries = parseBlockEntries(block);
      this.entryIndex = 0;
      this.blockIndex++;
      if (this.entries.length === 0) continue;
      break;
    }
    return this.entries.length > 0;
  }

  next(): TableScanEntry | undefined {
    if (this.done) return undefined;
    if (this.entries.length === 0 && !this.loadNextBlock()) {
      this.done = true;
      return undefined;
    }
    while (this.entries.length > 0) {
      if (this.entryIndex >= this.entries.length) {
        this.entries = [];
        if (!this.loadNextBlock()) {
          this.done = true;
          return undefined;
        }
        continue;
      }
      const entry = this.entries[this.entryIndex++]!;
      const internalKey = entry.internalKey;
      if (internalKey.length < 8)
        throw new LevelDbError('corrupt table: internal key is truncated', 'corrupt');
      if (this.startInternal && compareInternalKeys(internalKey, this.startInternal) < 0) continue;
      const userLength = internalKey.length - 8;
      const userKey = internalKey.subarray(0, userLength);
      if (this.end && Buffer.compare(userKey, this.end) >= 0) {
        this.done = true;
        return undefined;
      }
      if (this.previousUserKey && Buffer.compare(this.previousUserKey, userKey) === 0) continue;
      this.previousUserKey = Buffer.from(userKey);
      const parsed = parseTableEntry(internalKey, entry.value);
      return { key: Buffer.from(userKey), ...parsed };
    }
    this.done = true;
    return undefined;
  }
}

class CustomTableScanner implements TableScanner {
  private index: number;
  constructor(
    private readonly entries: readonly { key: Buffer; value: Buffer }[],
    start: Buffer | undefined,
    private readonly end: Buffer | undefined,
  ) {
    this.index = start ? lowerBound(entries, start) : 0;
  }

  next(): TableScanEntry | undefined {
    const entry = this.entries[this.index];
    if (!entry) return undefined;
    if (this.end && Buffer.compare(entry.key, this.end) >= 0) return undefined;
    this.index++;
    return { key: entry.key, sequence: 0n, type: 1, value: entry.value };
  }
}

export function createTableCache(options: BlockCacheOptions = {}): BlockCache {
  return new BlockCache(options);
}

export type TableCache = BlockCache;
