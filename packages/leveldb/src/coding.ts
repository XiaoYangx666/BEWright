import { LevelDbError } from './errors.js';

export const VALUE_TYPE_DELETION = 0;
export const VALUE_TYPE_VALUE = 1;

export class Cursor {
  offset: number;
  constructor(
    readonly buffer: Buffer,
    offset = 0,
  ) {
    this.offset = offset;
  }

  get remaining() {
    return this.buffer.length - this.offset;
  }

  take(length: number, label = 'data'): Buffer {
    const end = this.offset + length;
    if (length < 0 || end > this.buffer.length)
      throw new LevelDbError(`corrupt database: truncated ${label}`, 'corrupt');
    const slice = this.buffer.subarray(this.offset, end);
    this.offset = end;
    return slice;
  }

  u8(): number {
    if (this.offset >= this.buffer.length)
      throw new LevelDbError('corrupt database: truncated byte', 'corrupt');
    return this.buffer[this.offset++]!;
  }

  varint32(): number {
    let result = 0;
    for (let index = 0; index < 5; index++) {
      if (this.offset >= this.buffer.length)
        throw new LevelDbError('corrupt database: truncated varint32', 'corrupt');
      const byte = this.buffer[this.offset++]!;
      if (index === 4 && byte > 0x0f)
        throw new LevelDbError('corrupt database: varint32 overflows u32', 'corrupt');
      result |= (byte & 0x7f) << (index * 7);
      if ((byte & 0x80) === 0) return result >>> 0;
    }
    throw new LevelDbError('corrupt database: varint32 is too long', 'corrupt');
  }

  varint64(): bigint {
    let result = 0n;
    for (let index = 0; index < 10; index++) {
      if (this.offset >= this.buffer.length)
        throw new LevelDbError('corrupt database: truncated varint64', 'corrupt');
      const byte = this.buffer[this.offset++]!;
      if (index === 9 && byte > 0x01)
        throw new LevelDbError('corrupt database: varint64 overflows u64', 'corrupt');
      result |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if ((byte & 0x80) === 0) return result;
    }
    throw new LevelDbError('corrupt database: varint64 is too long', 'corrupt');
  }

  lengthPrefixed(label = 'slice'): Buffer {
    const length = this.varint32();
    return this.take(length, label);
  }
}

export function putVarint32(value: number, out: number[] | BufferWriter): void {
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    emit(out, (remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  emit(out, remaining);
}

export function putVarint64(value: bigint, out: number[] | BufferWriter): void {
  let remaining = value;
  while (remaining >= 0x80n) {
    emit(out, Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  emit(out, Number(remaining));
}

export function putLengthPrefixed(value: Buffer, out: number[] | BufferWriter): void {
  if (Array.isArray(out)) {
    putVarint32(value.length, out);
    for (const byte of value) out.push(byte);
    return;
  }
  out.varint32(value.length);
  out.buffer(value);
}

function emit(out: number[] | BufferWriter, byte: number) {
  if (Array.isArray(out)) out.push(byte);
  else out.byte(byte);
}

export class BufferWriter {
  private readonly chunks: Buffer[] = [];
  private byteBuffer = Buffer.allocUnsafe(1);

  byte(value: number) {
    this.byteBuffer[0] = value & 0xff;
    this.chunks.push(Buffer.from(this.byteBuffer));
  }

  varint32(value: number) {
    putVarint32(value, this);
  }

  varint64(value: bigint) {
    putVarint64(value, this);
  }

  lengthPrefixed(value: Buffer) {
    this.varint32(value.length);
    this.push(value);
  }

  buffer(value: Buffer) {
    this.push(value);
  }

  u32(value: number) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeUInt32LE(value >>> 0);
    this.push(buffer);
  }

  u64(value: bigint) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigUInt64LE(BigInt.asUintN(64, value));
    this.push(buffer);
  }

  private push(value: Buffer) {
    if (value.length) this.chunks.push(value);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

const CRC32C_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  CRC32C_TABLE[index] = crc >>> 0;
}

export function crc32cUpdate(initial: number, bytes: Buffer): number {
  let crc = initial;
  for (let index = 0; index < bytes.length; index++) crc = CRC32C_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  return crc >>> 0;
}

export function crc32c(bytes: Buffer): number {
  return (crc32cUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

export function maskedCrc32c(parts: readonly Buffer[]): number {
  let crc = 0xffffffff;
  for (const part of parts) crc = crc32cUpdate(crc, part);
  crc = (crc ^ 0xffffffff) >>> 0;
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

export function unmaskCrc32c(masked: number): number {
  const rotated = ((masked - 0xa282ead8) >>> 0) >>> 0;
  return ((rotated << 15) | (rotated >>> 17)) >>> 0;
}

/** Raw Snappy block decoder (LevelDB table compression type 1). */
export function decompressSnappy(input: Buffer): Buffer {
  const cursor = new Cursor(input);
  let uncompressedLength = 0;
  let shift = 0;
  for (let index = 0; index < 5; index++) {
    if (cursor.remaining <= 0) throw new LevelDbError('compression error in snappy: truncated length', 'compression');
    const byte = cursor.u8();
    uncompressedLength |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (index === 4) throw new LevelDbError('compression error in snappy: length overflow', 'compression');
  }
  if (uncompressedLength > 512 * 1024 * 1024)
    throw new LevelDbError('compression error in snappy: payload too large', 'compression');
  const output = Buffer.allocUnsafe(uncompressedLength);
  let written = 0;
  while (cursor.remaining > 0) {
    const tag = cursor.u8();
    const kind = tag & 3;
    if (kind === 0) {
      let length = tag >>> 2;
      if (length < 60) length += 1;
      else {
        const bytes = length - 59;
        if (bytes > 4 || cursor.remaining < bytes)
          throw new LevelDbError('compression error in snappy: invalid literal length', 'compression');
        length = 0;
        for (let i = 0; i < bytes; i++) length |= cursor.u8() << (8 * i);
        length += 1;
      }
      if (written + length > output.length)
        throw new LevelDbError('compression error in snappy: literal overruns output', 'compression');
      cursor.take(length, 'snappy literal').copy(output, written);
      written += length;
      continue;
    }
    let length: number;
    let offset: number;
    if (kind === 1) {
      length = 4 + ((tag >>> 2) & 7);
      if (cursor.remaining < 1) throw new LevelDbError('compression error in snappy: truncated copy', 'compression');
      offset = ((tag >>> 5) << 8) | cursor.u8();
    } else if (kind === 2) {
      length = 1 + (tag >>> 2);
      if (cursor.remaining < 2) throw new LevelDbError('compression error in snappy: truncated copy', 'compression');
      offset = cursor.u8() | (cursor.u8() << 8);
    } else {
      length = 1 + (tag >>> 2);
      if (cursor.remaining < 4) throw new LevelDbError('compression error in snappy: truncated copy', 'compression');
      offset = (cursor.u8() | (cursor.u8() << 8) | (cursor.u8() << 16) | (cursor.u8() << 24)) >>> 0;
    }
    if (offset <= 0 || offset > written || written + length > output.length)
      throw new LevelDbError('compression error in snappy: invalid copy range', 'compression');
    for (let i = 0; i < length; i++) output[written + i] = output[written - offset + i]!;
    written += length;
  }
  if (written !== uncompressedLength)
    throw new LevelDbError(
      `compression error in snappy: expected ${uncompressedLength} bytes, got ${written}`,
      'compression',
    );
  return output;
}
