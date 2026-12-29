/**
 * Minimal big-endian Named Binary Tag (NBT) codec used by world formats.
 *
 * The template codec consumes Bedrock `.mcstructure` trees through
 * prismarine-nbt; this adapter is deliberately separate so world readers and
 * writers can share one typed representation without depending on template or
 * Minecraft block logic.
 */

export type NbtTagType =
  | 'end'
  | 'byte'
  | 'short'
  | 'int'
  | 'long'
  | 'float'
  | 'double'
  | 'byteArray'
  | 'string'
  | 'list'
  | 'compound'
  | 'intArray'
  | 'longArray'
  | 'shortArray';

export type NbtTag =
  | { type: 'end' }
  | { type: 'byte'; value: number }
  | { type: 'short'; value: number }
  | { type: 'int'; value: number }
  | { type: 'long'; value: bigint }
  | { type: 'float'; value: number }
  | { type: 'double'; value: number }
  | { type: 'byteArray'; value: Int8Array | readonly number[] }
  | { type: 'string'; value: string }
  | { type: 'list'; elementType?: NbtTagType; value: readonly NbtTag[] }
  | { type: 'compound'; value: Readonly<Record<string, NbtTag>> }
  | { type: 'intArray'; value: Int32Array | readonly number[] }
  | { type: 'longArray'; value: BigInt64Array | readonly bigint[] }
  | { type: 'shortArray'; value: Int16Array | readonly number[] };

export type NamedNbtTag = Readonly<{ name: string; tag: NbtTag }>;

const TAG_IDS: Record<NbtTagType, number> = {
  end: 0,
  byte: 1,
  short: 2,
  int: 3,
  long: 4,
  float: 5,
  double: 6,
  byteArray: 7,
  string: 8,
  list: 9,
  compound: 10,
  intArray: 11,
  longArray: 12,
  shortArray: 100,
};

const TAG_TYPES = Object.fromEntries(Object.entries(TAG_IDS).map(([name, id]) => [id, name])) as Record<
  number,
  NbtTagType
>;

/** Java NBT strings use Modified UTF-8 (UTF-16 code units, NUL as C0 80). */
function encodeModifiedUtf8(value: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 1 && code <= 0x7f) bytes.push(code);
    else if (code === 0 || code <= 0x7ff) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Buffer.from(bytes);
}

function decodeModifiedUtf8(bytes: Buffer): string {
  let result = '';
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index]!;
    if (first < 0x80) {
      result += String.fromCharCode(first);
      index++;
    } else if ((first & 0xe0) === 0xc0) {
      if (index + 1 >= bytes.length) throw new Error('Truncated modified UTF-8 string');
      result += String.fromCharCode(((first & 0x1f) << 6) | (bytes[index + 1]! & 0x3f));
      index += 2;
    } else if ((first & 0xf0) === 0xe0) {
      if (index + 2 >= bytes.length) throw new Error('Truncated modified UTF-8 string');
      result += String.fromCharCode(
        ((first & 0x0f) << 12) | ((bytes[index + 1]! & 0x3f) << 6) | (bytes[index + 2]! & 0x3f),
      );
      index += 3;
    } else throw new Error(`Invalid modified UTF-8 leading byte 0x${first.toString(16)}`);
  }
  return result;
}

class NbtWriter {
  private readonly chunks: Buffer[] = [];

  private push(buffer: Buffer) {
    this.chunks.push(buffer);
  }

  private u8(value: number) {
    const buffer = Buffer.allocUnsafe(1);
    buffer.writeUInt8(value & 0xff);
    this.push(buffer);
  }

  private i8(value: number) {
    const buffer = Buffer.allocUnsafe(1);
    buffer.writeInt8(value);
    this.push(buffer);
  }

  private i16(value: number) {
    const buffer = Buffer.allocUnsafe(2);
    buffer.writeInt16BE(value);
    this.push(buffer);
  }

  private i32(value: number) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32BE(value);
    this.push(buffer);
  }

  private i64(value: bigint) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigInt64BE(value);
    this.push(buffer);
  }

  private f32(value: number) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeFloatBE(value);
    this.push(buffer);
  }

  private f64(value: number) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeDoubleBE(value);
    this.push(buffer);
  }

  private string(value: string) {
    const bytes = encodeModifiedUtf8(value);
    if (bytes.length > 0xffff) throw new Error('NBT string exceeds 65535 modified UTF-8 bytes');
    const length = Buffer.allocUnsafe(2);
    length.writeUInt16BE(bytes.length);
    this.push(length);
    this.push(bytes);
  }

  private payload(tag: NbtTag) {
    switch (tag.type) {
      case 'end':
        return;
      case 'byte':
        this.i8(tag.value);
        return;
      case 'short':
        this.i16(tag.value);
        return;
      case 'int':
        this.i32(tag.value);
        return;
      case 'long':
        this.i64(tag.value);
        return;
      case 'float':
        this.f32(tag.value);
        return;
      case 'double':
        this.f64(tag.value);
        return;
      case 'byteArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i8(value);
        return;
      case 'string':
        this.string(tag.value);
        return;
      case 'list': {
        const elementType = tag.elementType ?? tag.value[0]?.type ?? 'end';
        this.u8(TAG_IDS[elementType]);
        this.i32(tag.value.length);
        for (const item of tag.value) {
          if (item.type !== elementType)
            throw new Error(`NBT list element ${item.type} does not match declared type ${elementType}`);
          this.payload(item);
        }
        return;
      }
      case 'compound': {
        for (const key of Object.keys(tag.value).sort()) {
          const child = tag.value[key]!;
          this.u8(TAG_IDS[child.type]);
          this.string(key);
          this.payload(child);
        }
        this.u8(TAG_IDS.end);
        return;
      }
      case 'intArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i32(value);
        return;
      case 'longArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i64(value);
        return;
      case 'shortArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i16(value);
        return;
    }
  }

  named(name: string, tag: NbtTag): Buffer {
    this.u8(TAG_IDS[tag.type]);
    this.string(name);
    this.payload(tag);
    return Buffer.concat(this.chunks);
  }
}

/** Encode a named root tag. NBT files normally use an empty root name. */
export function encodeNbt(tag: NbtTag, name = ''): Buffer {
  return new NbtWriter().named(name, tag);
}

class NbtReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  private need(bytes: number) {
    if (this.offset + bytes > this.buffer.length) throw new Error('Truncated NBT data');
  }

  private u8() {
    this.need(1);
    return this.buffer.readUInt8(this.offset++);
  }

  private i8() {
    this.need(1);
    return this.buffer.readInt8(this.offset++);
  }

  private i16() {
    this.need(2);
    const value = this.buffer.readInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  private i32() {
    this.need(4);
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  private i64() {
    this.need(8);
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  private f32() {
    this.need(4);
    const value = this.buffer.readFloatBE(this.offset);
    this.offset += 4;
    return value;
  }

  private f64() {
    this.need(8);
    const value = this.buffer.readDoubleBE(this.offset);
    this.offset += 8;
    return value;
  }

  private string() {
    this.need(2);
    const bytes = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    this.need(bytes);
    const value = decodeModifiedUtf8(this.buffer.subarray(this.offset, this.offset + bytes));
    this.offset += bytes;
    return value;
  }

  private payload(type: NbtTagType): NbtTag {
    switch (type) {
      case 'end':
        return { type: 'end' };
      case 'byte':
        return { type: 'byte', value: this.i8() };
      case 'short':
        return { type: 'short', value: this.i16() };
      case 'int':
        return { type: 'int', value: this.i32() };
      case 'long':
        return { type: 'long', value: this.i64() };
      case 'float':
        return { type: 'float', value: this.f32() };
      case 'double':
        return { type: 'double', value: this.f64() };
      case 'byteArray': {
        const length = this.i32();
        const value = new Int8Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i8();
        return { type: 'byteArray', value };
      }
      case 'string':
        return { type: 'string', value: this.string() };
      case 'list': {
        const elementId = this.u8();
        const elementType = TAG_TYPES[elementId];
        if (!elementType) throw new Error(`Unknown NBT list element type ${elementId}`);
        const length = this.i32();
        const value: NbtTag[] = [];
        for (let i = 0; i < length; i++) value.push(this.payload(elementType));
        return { type: 'list', elementType, value };
      }
      case 'compound': {
        const value: Record<string, NbtTag> = {};
        for (;;) {
          const id = this.u8();
          if (id === 0) break;
          const childType = TAG_TYPES[id];
          if (!childType) throw new Error(`Unknown NBT tag type ${id}`);
          const key = this.string();
          value[key] = this.payload(childType);
        }
        return { type: 'compound', value };
      }
      case 'intArray': {
        const length = this.i32();
        const value = new Int32Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i32();
        return { type: 'intArray', value };
      }
      case 'longArray': {
        const length = this.i32();
        const value = new BigInt64Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i64();
        return { type: 'longArray', value };
      }
      case 'shortArray': {
        const length = this.i32();
        const value = new Int16Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i16();
        return { type: 'shortArray', value };
      }
    }
  }

  named(): NamedNbtTag {
    const id = this.u8();
    const type = TAG_TYPES[id];
    if (!type || type === 'end') throw new Error(`Invalid NBT root tag type ${id}`);
    const name = this.string();
    const tag = this.payload(type);
    if (this.offset !== this.buffer.length) throw new Error('Trailing bytes after NBT root tag');
    return { name, tag };
  }
}

/** Decode one uncompressed big-endian named root tag. */
export function decodeNbt(bytes: Uint8Array): NamedNbtTag {
  return new NbtReader(Buffer.from(bytes)).named();
}

/**
 * Bedrock little-endian NBT codec. Numeric fields are little-endian and
 * strings use an unsigned 16-bit little-endian byte length with UTF-8 bytes.
 * A Bedrock LevelDB value may contain consecutive root compounds.
 */
class LittleNbtReader {
  offset: number;

  constructor(
    private readonly buffer: Buffer,
    offset = 0,
    private readonly limit = buffer.length,
  ) {
    this.offset = offset;
  }

  private need(bytes: number) {
    if (bytes < 0 || this.offset + bytes > this.limit) throw new Error('Truncated Bedrock NBT data');
  }

  private u8() {
    this.need(1);
    return this.buffer.readUInt8(this.offset++);
  }

  private i16() {
    this.need(2);
    const value = this.buffer.readInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  private i32() {
    this.need(4);
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  private i64() {
    this.need(8);
    const value = this.buffer.readBigInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  private f32() {
    this.need(4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  private f64() {
    this.need(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  private string() {
    this.need(2);
    const length = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    this.need(length);
    const value = this.buffer.toString('utf8', this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  private length32(label: string) {
    const length = this.i32();
    if (length < 0 || length > 134_217_728) throw new Error(`Invalid Bedrock NBT ${label} length: ${length}`);
    return length;
  }

  private payload(type: NbtTagType): NbtTag {
    switch (type) {
      case 'end':
        return { type: 'end' };
      case 'byte':
        this.need(1);
        return { type: 'byte', value: this.buffer.readInt8(this.offset++) };
      case 'short':
        return { type: 'short', value: this.i16() };
      case 'int':
        return { type: 'int', value: this.i32() };
      case 'long':
        return { type: 'long', value: this.i64() };
      case 'float':
        return { type: 'float', value: this.f32() };
      case 'double':
        return { type: 'double', value: this.f64() };
      case 'byteArray': {
        const length = this.length32('byteArray');
        this.need(length);
        const value = Int8Array.from(this.buffer.subarray(this.offset, this.offset + length), (byte) =>
          byte > 127 ? byte - 256 : byte,
        );
        this.offset += length;
        return { type: 'byteArray', value };
      }
      case 'string':
        return { type: 'string', value: this.string() };
      case 'list': {
        const elementId = this.u8();
        const elementType = TAG_TYPES[elementId];
        if (!elementType) throw new Error(`Unknown Bedrock NBT list element type ${elementId}`);
        const length = this.length32('list');
        const value: NbtTag[] = [];
        for (let i = 0; i < length; i++) value.push(this.payload(elementType));
        return { type: 'list', elementType, value };
      }
      case 'compound': {
        const value: Record<string, NbtTag> = {};
        for (;;) {
          const id = this.u8();
          if (id === 0) break;
          const childType = TAG_TYPES[id];
          if (!childType) throw new Error(`Unknown Bedrock NBT tag type ${id}`);
          const key = this.string();
          value[key] = this.payload(childType);
        }
        return { type: 'compound', value };
      }
      case 'intArray': {
        const length = this.length32('intArray');
        const value = new Int32Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i32();
        return { type: 'intArray', value };
      }
      case 'longArray': {
        const length = this.length32('longArray');
        const value = new BigInt64Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i64();
        return { type: 'longArray', value };
      }
      case 'shortArray': {
        const length = this.length32('shortArray');
        const value = new Int16Array(length);
        for (let i = 0; i < length; i++) value[i] = this.i16();
        return { type: 'shortArray', value };
      }
    }
  }

  named(): NamedNbtTag {
    const id = this.u8();
    const type = TAG_TYPES[id];
    if (!type || type === 'end') throw new Error(`Invalid Bedrock NBT root tag type ${id}`);
    const name = this.string();
    const tag = this.payload(type);
    return { name, tag };
  }
}

export type DecodedBedrockNbt = NamedNbtTag & { bytesConsumed: number };

export function decodeNbtLittle(bytes: Uint8Array, offset = 0): DecodedBedrockNbt {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const reader = new LittleNbtReader(buffer, offset);
  const result = reader.named();
  return { ...result, bytesConsumed: reader.offset - offset };
}

export function decodeNbtLittleAll(bytes: Uint8Array): DecodedBedrockNbt[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result: DecodedBedrockNbt[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const reader = new LittleNbtReader(buffer, offset);
    const named = reader.named();
    result.push({ ...named, bytesConsumed: reader.offset - offset });
    offset = reader.offset;
  }
  return result;
}

class LittleNbtWriter {
  private readonly chunks: Buffer[] = [];

  private push(buffer: Buffer) {
    this.chunks.push(buffer);
  }

  private u8(value: number) {
    const buffer = Buffer.allocUnsafe(1);
    buffer.writeUInt8(value & 0xff);
    this.push(buffer);
  }

  private i8(value: number) {
    const buffer = Buffer.allocUnsafe(1);
    buffer.writeInt8(value);
    this.push(buffer);
  }

  private i16(value: number) {
    const buffer = Buffer.allocUnsafe(2);
    buffer.writeInt16LE(value);
    this.push(buffer);
  }

  private i32(value: number) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32LE(value);
    this.push(buffer);
  }

  private i64(value: bigint) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeBigInt64LE(value);
    this.push(buffer);
  }

  private f32(value: number) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeFloatLE(value);
    this.push(buffer);
  }

  private f64(value: number) {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeDoubleLE(value);
    this.push(buffer);
  }

  private string(value: string) {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > 0xffff) throw new Error('Bedrock NBT string exceeds 65535 UTF-8 bytes');
    const length = Buffer.allocUnsafe(2);
    length.writeUInt16LE(bytes.length);
    this.push(length);
    this.push(bytes);
  }

  private payload(tag: NbtTag) {
    switch (tag.type) {
      case 'end':
        return;
      case 'byte':
        this.i8(tag.value);
        return;
      case 'short':
        this.i16(tag.value);
        return;
      case 'int':
        this.i32(tag.value);
        return;
      case 'long':
        this.i64(tag.value);
        return;
      case 'float':
        this.f32(tag.value);
        return;
      case 'double':
        this.f64(tag.value);
        return;
      case 'byteArray': {
        this.i32(tag.value.length);
        for (const value of tag.value) this.i8(value);
        return;
      }
      case 'string':
        this.string(tag.value);
        return;
      case 'list': {
        const elementType = tag.elementType ?? tag.value[0]?.type ?? 'end';
        this.u8(TAG_IDS[elementType]);
        this.i32(tag.value.length);
        for (const item of tag.value) {
          if (item.type !== elementType)
            throw new Error(`Bedrock NBT list element ${item.type} does not match declared type ${elementType}`);
          this.payload(item);
        }
        return;
      }
      case 'compound': {
        for (const key of Object.keys(tag.value)) {
          const child = tag.value[key]!;
          this.u8(TAG_IDS[child.type]);
          this.string(key);
          this.payload(child);
        }
        this.u8(TAG_IDS.end);
        return;
      }
      case 'intArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i32(value);
        return;
      case 'longArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i64(value);
        return;
      case 'shortArray':
        this.i32(tag.value.length);
        for (const value of tag.value) this.i16(value);
        return;
    }
  }

  named(name: string, tag: NbtTag): Buffer {
    this.u8(TAG_IDS[tag.type]);
    this.string(name);
    this.payload(tag);
    return Buffer.concat(this.chunks);
  }
}

export function encodeNbtLittle(tag: NbtTag, name = ''): Buffer {
  return new LittleNbtWriter().named(name, tag);
}
