import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from 'node:fs';
import {
  Cursor,
  BufferWriter,
  VALUE_TYPE_DELETION,
  VALUE_TYPE_VALUE,
  crc32cUpdate,
} from './coding.js';
import { LevelDbError } from './errors.js';

const BLOCK_SIZE = 32 * 1024;
const HEADER_SIZE = 7;
const ZERO_TYPE = 0;
const FULL_TYPE = 1;
const FIRST_TYPE = 2;
const MIDDLE_TYPE = 3;
const LAST_TYPE = 4;

export type WriteBatch = {
  sequence: bigint;
  ops: WriteBatchOp[];
};

export type WriteBatchOp =
  | { type: 'put'; key: Buffer; value: Buffer }
  | { type: 'delete'; key: Buffer };

const TYPE_BYTE_SCRATCH = Buffer.allocUnsafe(1);

function physicalCrc(type: number, payload: Buffer): number {
  TYPE_BYTE_SCRATCH[0] = type;
  let crc = crc32cUpdate(0xffffffff, TYPE_BYTE_SCRATCH);
  crc = crc32cUpdate(crc, payload);
  crc = (crc ^ 0xffffffff) >>> 0;
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

function varint32Size(value: number): number {
  let n = value >>> 0;
  if (n < 0x80) return 1;
  if (n < 0x4000) return 2;
  if (n < 0x200000) return 3;
  if (n < 0x10000000) return 4;
  return 5;
}

export function encodeWriteBatch(sequence: bigint, ops: readonly WriteBatchOp[]): Buffer {
  let capacity = 12;
  for (const op of ops) {
    capacity += 1 + varint32Size(op.key.length) + op.key.length;
    if (op.type === 'put') capacity += varint32Size(op.value.length) + op.value.length;
  }
  const writer = new BufferWriter(capacity);
  writer.u64(sequence);
  writer.u32(ops.length);
  for (const op of ops) {
    if (op.type === 'put') {
      writer.byte(VALUE_TYPE_VALUE);
      writer.lengthPrefixed(op.key);
      writer.lengthPrefixed(op.value);
    } else {
      writer.byte(VALUE_TYPE_DELETION);
      writer.lengthPrefixed(op.key);
    }
  }
  return writer.finish();
}

export function decodeWriteBatch(record: Buffer, path?: string): WriteBatch {
  const cursor = new Cursor(record);
  if (cursor.remaining < 12)
    throw new LevelDbError('corrupt database: write batch header is truncated', 'corrupt', { path });
  const sequence = cursor.take(8, 'write batch sequence').readBigUInt64LE();
  const count = cursor.take(4, 'write batch count').readUInt32LE();
  const ops: WriteBatchOp[] = [];
  while (cursor.remaining > 0) {
    if (ops.length >= count)
      throw new LevelDbError('corrupt database: write batch has extra records', 'corrupt', { path });
    const tag = cursor.u8();
    if (tag === VALUE_TYPE_VALUE) {
      const key = Buffer.from(cursor.lengthPrefixed('write batch key'));
      const value = Buffer.from(cursor.lengthPrefixed('write batch value'));
      ops.push({ type: 'put', key, value });
    } else if (tag === VALUE_TYPE_DELETION) {
      const key = Buffer.from(cursor.lengthPrefixed('write batch key'));
      ops.push({ type: 'delete', key });
    } else {
      throw new LevelDbError(`corrupt database: unknown write batch record tag ${tag}`, 'corrupt', { path });
    }
  }
  if (ops.length !== count)
    throw new LevelDbError(
      `corrupt database: write batch record count mismatch: expected ${count}, got ${ops.length}`,
      'corrupt',
      { path },
    );
  return { sequence, ops };
}

/**
 * Write-batch decoder that keeps value payloads as offsets into the decoded
 * record instead of copying them. Used by the WAL scanner so opening a database
 * can index logs without retaining their contents.
 */
export type IndexedWriteBatchOp =
  | { type: 'put'; key: Buffer; valueOffset: number; valueLength: number }
  | { type: 'delete'; key: Buffer };

export function decodeWriteBatchIndex(
  record: Buffer,
  path?: string,
): { sequence: bigint; ops: IndexedWriteBatchOp[] } {
  const cursor = new Cursor(record);
  if (cursor.remaining < 12)
    throw new LevelDbError('corrupt database: write batch header is truncated', 'corrupt', { path });
  const sequence = cursor.take(8, 'write batch sequence').readBigUInt64LE();
  const count = cursor.take(4, 'write batch count').readUInt32LE();
  const ops: IndexedWriteBatchOp[] = [];
  while (cursor.remaining > 0) {
    if (ops.length >= count)
      throw new LevelDbError('corrupt database: write batch has extra records', 'corrupt', { path });
    const tag = cursor.u8();
    if (tag === VALUE_TYPE_VALUE) {
      const key = Buffer.from(cursor.lengthPrefixed('write batch key'));
      const valueLength = cursor.varint32();
      const valueOffset = cursor.offset;
      cursor.take(valueLength, 'write batch value');
      ops.push({ type: 'put', key, valueOffset, valueLength });
    } else if (tag === VALUE_TYPE_DELETION) {
      const key = Buffer.from(cursor.lengthPrefixed('write batch key'));
      ops.push({ type: 'delete', key });
    } else {
      throw new LevelDbError(`corrupt database: unknown write batch record tag ${tag}`, 'corrupt', { path });
    }
  }
  if (ops.length !== count)
    throw new LevelDbError(
      `corrupt database: write batch record count mismatch: expected ${count}, got ${ops.length}`,
      'corrupt',
      { path },
    );
  return { sequence, ops };
}

export type LogFileFragment = {
  /** Offset of this fragment inside the logical log record. */
  logicalStart: number;
  /** Absolute byte offset of the fragment payload in the log file. */
  fileOffset: number;
  length: number;
};

/**
 * Stream a LevelDB log file block by block. Each complete logical record is
 * passed to `onRecord` together with the file offsets of its physical
 * fragments; only one logical record is buffered at a time.
 */
export function scanLogFile(
  path: string,
  options: { verifyChecksums?: boolean } = {},
  onRecord: (record: Buffer, fragments: readonly LogFileFragment[]) => void,
): void {
  const verify = options.verifyChecksums ?? true;
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return;
    const block = Buffer.allocUnsafe(BLOCK_SIZE);
    const typeByte = Buffer.allocUnsafe(1);
    let scratch: Buffer[] | undefined;
    let fragments: LogFileFragment[] = [];
    let logicalLength = 0;
    for (let blockStart = 0; blockStart < size; blockStart += BLOCK_SIZE) {
      const blockLength = Math.min(BLOCK_SIZE, size - blockStart);
      readExactAt(fd, block, 0, blockLength, blockStart, path);
      let pos = 0;
      while (pos < blockLength) {
        const leftover = BLOCK_SIZE - pos;
        if (leftover < HEADER_SIZE) break;
        if (pos + HEADER_SIZE > blockLength) {
          const tail = block.subarray(pos, blockLength);
          if (tail.every((byte) => byte === 0)) break;
          throw new LevelDbError('corrupt database: log header is truncated', 'corrupt', { path });
        }
        const checksum = block.readUInt32LE(pos);
        const length = block.readUInt16LE(pos + 4);
        const type = block[pos + 6]!;
        pos += HEADER_SIZE;
        if (type === ZERO_TYPE && length === 0) {
          // Zero-filled padding at the end of a block.
          break;
        }
        if (pos + length > blockLength)
          throw new LevelDbError('corrupt database: log record payload is truncated', 'corrupt', { path });
        const payload = block.subarray(pos, pos + length);
        const payloadFileOffset = blockStart + pos;
        pos += length;
        if (verify) {
          typeByte[0] = type;
          let crc = crc32cUpdate(0xffffffff, typeByte);
          crc = crc32cUpdate(crc, payload);
          crc = (crc ^ 0xffffffff) >>> 0;
          const actual = (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
          if (actual !== checksum)
            throw new LevelDbError('corrupt database: log record checksum mismatch', 'corrupt', { path });
        }
        if (type === FULL_TYPE) {
          if (scratch)
            throw new LevelDbError(
              'corrupt database: log record started in the middle of a fragmented record',
              'corrupt',
              { path },
            );
          onRecord(payload, [{ logicalStart: 0, fileOffset: payloadFileOffset, length }]);
        } else if (type === FIRST_TYPE) {
          if (scratch)
            throw new LevelDbError(
              'corrupt database: log record started in the middle of a fragmented record',
              'corrupt',
              { path },
            );
          fragments = [{ logicalStart: 0, fileOffset: payloadFileOffset, length }];
          logicalLength = length;
          scratch = [Buffer.from(payload)];
        } else if (type === MIDDLE_TYPE) {
          if (!scratch)
            throw new LevelDbError('corrupt database: log middle fragment without first', 'corrupt', { path });
          fragments.push({ logicalStart: logicalLength, fileOffset: payloadFileOffset, length });
          logicalLength += length;
          scratch.push(Buffer.from(payload));
        } else if (type === LAST_TYPE) {
          if (!scratch)
            throw new LevelDbError('corrupt database: log last fragment without first', 'corrupt', { path });
          fragments.push({ logicalStart: logicalLength, fileOffset: payloadFileOffset, length });
          logicalLength += length;
          scratch.push(Buffer.from(payload));
          const record = Buffer.concat(scratch, logicalLength);
          const recordFragments = fragments;
          scratch = undefined;
          fragments = [];
          logicalLength = 0;
          onRecord(record, recordFragments);
        } else {
          throw new LevelDbError(`corrupt database: unknown log record type ${type}`, 'corrupt', { path });
        }
      }
    }
    if (scratch)
      throw new LevelDbError('corrupt database: log file ended inside a fragmented record', 'corrupt', { path });
  } finally {
    closeSync(fd);
  }
}

function readExactAt(
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  path: string,
): void {
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, offset + read, length - read, position + read);
    if (count <= 0) throw new LevelDbError(`corrupt database: truncated read from ${path}`, 'corrupt', { path });
    read += count;
  }
}

export function readLogRecords(
  buffer: Buffer,
  options: { verifyChecksums?: boolean; path?: string } = {},
): Buffer[] {
  const verify = options.verifyChecksums ?? true;
  const path = options.path;
  const records: Buffer[] = [];
  let scratch: Buffer[] | undefined;
  let pos = 0;
  while (pos < buffer.length) {
    const blockOffset = pos % BLOCK_SIZE;
    const leftover = BLOCK_SIZE - blockOffset;
    if (leftover < HEADER_SIZE) {
      pos += leftover;
      continue;
    }
    if (pos + HEADER_SIZE > buffer.length) {
      const tail = buffer.subarray(pos);
      if (tail.every((byte) => byte === 0)) break;
      throw new LevelDbError('corrupt database: log header is truncated', 'corrupt', { path });
    }
    const checksum = buffer.readUInt32LE(pos);
    const length = buffer.readUInt16LE(pos + 4);
    const type = buffer[pos + 6]!;
    pos += HEADER_SIZE;
    if (type === ZERO_TYPE && length === 0) {
      // Zero-filled padding at the end of a block. Skip the rest of the block.
      pos = Math.min(buffer.length, Math.ceil(pos / BLOCK_SIZE) * BLOCK_SIZE);
      continue;
    }
    if (pos + length > buffer.length)
      throw new LevelDbError('corrupt database: log record payload is truncated', 'corrupt', { path });
    const payload = buffer.subarray(pos, pos + length);
    pos += length;
    if (verify && physicalCrc(type, payload) !== checksum)
      throw new LevelDbError('corrupt database: log record checksum mismatch', 'corrupt', { path });
    if (type === FULL_TYPE) {
      if (scratch)
        throw new LevelDbError('corrupt database: log record started in the middle of a fragmented record', 'corrupt', { path });
      records.push(Buffer.from(payload));
    } else if (type === FIRST_TYPE) {
      if (scratch)
        throw new LevelDbError('corrupt database: fragmented log record did not finish', 'corrupt', { path });
      scratch = [Buffer.from(payload)];
    } else if (type === MIDDLE_TYPE) {
      if (!scratch)
        throw new LevelDbError('corrupt database: log middle fragment without first', 'corrupt', { path });
      scratch.push(Buffer.from(payload));
    } else if (type === LAST_TYPE) {
      if (!scratch)
        throw new LevelDbError('corrupt database: log last fragment without first', 'corrupt', { path });
      scratch.push(Buffer.from(payload));
      records.push(Buffer.concat(scratch));
      scratch = undefined;
    } else {
      throw new LevelDbError(`corrupt database: unknown log record type ${type}`, 'corrupt', { path });
    }
  }
  if (scratch)
    throw new LevelDbError('corrupt database: log file ended inside a fragmented record', 'corrupt', { path });
  return records;
}

const ZERO_PADDING = Buffer.alloc(HEADER_SIZE);

/** Append logical records to a LevelDB log file using the physical 32 KiB block format. */
export function appendLogRecords(path: string, records: readonly Buffer[], sync = false): void {
  const fd = existsSync(path) ? openSync(path, 'a') : openSync(path, 'w');
  try {
    let size = Number(fstatSync(fd).size);
    const outParts: Buffer[] = [];
    let outBytes = 0;
    const flushChunk = () => {
      if (outParts.length === 0) return;
      if (outParts.length === 1) {
        writeAll(fd, outParts[0]!, 0, outParts[0]!.length);
      } else {
        const merged = Buffer.concat(outParts, outBytes);
        writeAll(fd, merged, 0, merged.length);
      }
      outParts.length = 0;
      outBytes = 0;
    };
    const FLUSH_THRESHOLD = 256 * 1024;
    for (const record of records) {
      let offset = 0;
      let begin = true;
      do {
        const blockOffset = size % BLOCK_SIZE;
        const leftover = BLOCK_SIZE - blockOffset;
        if (leftover < HEADER_SIZE) {
          const padding = ZERO_PADDING.subarray(0, leftover);
          outParts.push(padding);
          outBytes += padding.length;
          size += padding.length;
        }
        const blockRemaining = BLOCK_SIZE - (size % BLOCK_SIZE);
        const available = blockRemaining - HEADER_SIZE;
        const fragmentLength = Math.min(available, record.length - offset);
        const end = offset + fragmentLength === record.length;
        const type = begin ? (end ? FULL_TYPE : FIRST_TYPE) : end ? LAST_TYPE : MIDDLE_TYPE;
        const payload = record.subarray(offset, offset + fragmentLength);
        const header = Buffer.allocUnsafe(HEADER_SIZE);
        header.writeUInt32LE(physicalCrc(type, payload), 0);
        header.writeUInt16LE(fragmentLength, 4);
        header[6] = type;
        outParts.push(header);
        outBytes += HEADER_SIZE;
        if (payload.length) {
          outParts.push(payload);
          outBytes += payload.length;
        }
        size += HEADER_SIZE + payload.length;
        offset += fragmentLength;
        begin = false;
        if (outBytes >= FLUSH_THRESHOLD) flushChunk();
      } while (offset < record.length || begin);
    }
    flushChunk();
    if (sync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, buffer: Buffer, offset: number, length: number) {
  let written = 0;
  while (written < length) {
    const count = writeSync(fd, buffer, offset + written, length - written);
    if (count <= 0) throw new LevelDbError('I/O error while writing LevelDB log', 'io');
    written += count;
  }
}

export function readLogFile(path: string, verifyChecksums = true): Buffer[] {
  return readLogRecords(readFileSync(path), { verifyChecksums, path });
}
