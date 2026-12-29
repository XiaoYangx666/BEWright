import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BufferWriter, Cursor, maskedCrc32c } from './coding.js';
import { LevelDbError, asLevelDbError } from './errors.js';
import { readLogFile } from './wal.js';

const MANIFEST_MAGIC = Buffer.from('BWLDBMAN1');
const DEFAULT_COMPARATOR = Buffer.from('leveldb.BytewiseComparator', 'utf8');

export type ManifestTable = {
  number: number;
  size: number;
  smallestUserKey?: Buffer;
  largestUserKey?: Buffer;
  smallestInternalKey?: Buffer;
  largestInternalKey?: Buffer;
  level: number;
};

export type ManifestState = {
  root: string;
  manifestName: string;
  manifestPath: string;
  nextFileNumber: number;
  logNumber: number;
  prevLogNumber: number;
  lastSequence: bigint | undefined;
  tables: Map<number, ManifestTable>;
  custom: boolean;
};

export function tableFileName(number: number): string {
  return `${String(number).padStart(6, '0')}.ldb`;
}

export function logFileName(number: number): string {
  return `${String(number).padStart(6, '0')}.log`;
}

export function manifestFileName(number: number): string {
  return `MANIFEST-${String(number).padStart(6, '0')}`;
}

export function loadManifest(root: string): ManifestState {
  const currentPath = join(root, 'CURRENT');
  let manifestName: string;
  try {
    manifestName = readFileSync(currentPath, 'utf8').trim();
  } catch (error) {
    throw asLevelDbError(error, 'read CURRENT', currentPath);
  }
  if (!manifestName)
    throw new LevelDbError(`corrupt database: empty CURRENT file ${currentPath}`, 'corrupt', { path: currentPath });
  const manifestPath = join(root, manifestName);
  let bytes: Buffer;
  try {
    bytes = readFileSync(manifestPath);
  } catch (error) {
    throw asLevelDbError(error, 'read manifest', manifestPath);
  }
  if (bytes.length >= MANIFEST_MAGIC.length && bytes.subarray(0, 9).equals(MANIFEST_MAGIC))
    return parseCustomManifest(root, manifestName, manifestPath, bytes);
  return parseNativeManifest(root, manifestName, manifestPath);
}

function parseCustomManifest(
  root: string,
  manifestName: string,
  manifestPath: string,
  bytes: Buffer,
): ManifestState {
  const cursor = new Cursor(bytes, MANIFEST_MAGIC.length);
  if (cursor.remaining < 24)
    throw new LevelDbError(`corrupt database: manifest ${manifestPath} is truncated`, 'corrupt', { path: manifestPath });
  const nextFileNumber = Number(cursor.take(8).readBigUInt64LE());
  const logNumber = Number(cursor.take(8).readBigUInt64LE());
  const count = Number(cursor.take(8).readBigUInt64LE());
  if (!Number.isSafeInteger(count) || count < 0 || cursor.remaining < count * 8)
    throw new LevelDbError(`corrupt database: manifest ${manifestPath} table list is invalid`, 'corrupt', {
      path: manifestPath,
    });
  const tables = new Map<number, ManifestTable>();
  for (let index = 0; index < count; index++) {
    const number = Number(cursor.take(8).readBigUInt64LE());
    tables.set(number, { number, size: 0, level: 0 });
  }
  return {
    root,
    manifestName,
    manifestPath,
    nextFileNumber,
    logNumber,
    prevLogNumber: 0,
    lastSequence: undefined,
    tables,
    custom: true,
  };
}

function parseNativeManifest(
  root: string,
  manifestName: string,
  manifestPath: string,
): ManifestState {
  const records = readLogFile(manifestPath, true);
  let nextFileNumber = 2;
  let logNumber = 1;
  let prevLogNumber = 0;
  let lastSequence: bigint | undefined;
  const tables = new Map<number, ManifestTable>();
  for (const record of records) {
    const cursor = new Cursor(record);
    while (cursor.remaining > 0) {
      const tag = cursor.varint32();
      switch (tag) {
        case 1:
          cursor.lengthPrefixed('comparator');
          break;
        case 2:
          logNumber = toSafeNumber(cursor.varint64(), 'log number');
          break;
        case 3:
          nextFileNumber = toSafeNumber(cursor.varint64(), 'next file number');
          break;
        case 4:
          lastSequence = cursor.varint64();
          break;
        case 5:
          cursor.varint32();
          cursor.lengthPrefixed('compact pointer key');
          break;
        case 6: {
          cursor.varint32();
          const number = toSafeNumber(cursor.varint64(), 'deleted table number');
          tables.delete(number);
          break;
        }
        case 7: {
          const level = cursor.varint32();
          const number = toSafeNumber(cursor.varint64(), 'table number');
          const size = toSafeNumber(cursor.varint64(), 'table size');
          const smallest = Buffer.from(cursor.lengthPrefixed('smallest internal key'));
          const largest = Buffer.from(cursor.lengthPrefixed('largest internal key'));
          tables.set(number, {
            number,
            size,
            level,
            smallestInternalKey: smallest,
            largestInternalKey: largest,
            smallestUserKey: smallest.length >= 8 ? smallest.subarray(0, smallest.length - 8) : undefined,
            largestUserKey: largest.length >= 8 ? largest.subarray(0, largest.length - 8) : undefined,
          });
          break;
        }
        case 9:
          prevLogNumber = toSafeNumber(cursor.varint64(), 'previous log number');
          break;
        default:
          throw new LevelDbError(
            `corrupt database: unknown manifest version edit tag ${tag}`,
            'corrupt',
            { path: manifestPath },
          );
      }
    }
  }
  if (logNumber === 0) logNumber = Math.max(1, nextFileNumber - 1);
  return {
    root,
    manifestName,
    manifestPath,
    nextFileNumber,
    logNumber,
    prevLogNumber,
    lastSequence,
    tables,
    custom: false,
  };
}

function toSafeNumber(value: bigint, label: string): number {
  if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= 0n) return Number(value);
  throw new LevelDbError(`unsupported database: ${label} ${value} is too large`, 'unsupported');
}

export function encodeVersionEditLastSequence(sequence: bigint): Buffer {
  const writer = new BufferWriter();
  writer.varint32(4);
  writer.varint64(sequence);
  return writer.finish();
}

export function encodeNativeManifestInitial(logNumber = 1, nextFileNumber = 2, lastSequence = 0n): Buffer {
  const edit = new BufferWriter();
  edit.varint32(1);
  edit.lengthPrefixed(DEFAULT_COMPARATOR);
  edit.varint32(2);
  edit.varint64(BigInt(logNumber));
  edit.varint32(3);
  edit.varint64(BigInt(nextFileNumber));
  edit.varint32(4);
  edit.varint64(lastSequence);
  edit.varint32(9);
  edit.varint64(0n);
  // Reuse the log physical record framing for the manifest version edit.
  const payload = edit.finish();
  const header = Buffer.allocUnsafe(7);
  header.writeUInt32LE(maskedCrc32c([Buffer.from([1]), payload]), 0);
  header.writeUInt16LE(payload.length, 4);
  header[6] = 1;
  return Buffer.concat([header, payload]);
}

export function createNativeDatabaseDirectory(root: string, _errorIfExists = true): void {
  const exists = existsSync(root);
  if (exists) {
    const entries = readdirSync(root).filter((name) => name !== 'LOCK');
    if (entries.length > 0)
      throw new LevelDbError(`database already exists: ${root}`, 'already-exists', { path: root });
  } else {
    mkdirSync(root, { recursive: true });
  }
  writeFileSync(join(root, 'MANIFEST-000001'), encodeNativeManifestInitial());
  writeFileSync(join(root, 'CURRENT'), 'MANIFEST-000001\n');
  writeFileSync(join(root, '000001.log'), Buffer.alloc(0));
}
