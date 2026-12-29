import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LevelDbError, asLevelDbError } from './errors.js';
import {
  appendLogRecords,
  decodeWriteBatchIndex,
  encodeWriteBatch,
  scanLogFile,
  type LogFileFragment,
  type WriteBatchOp,
} from './wal.js';
import {
  createNativeDatabaseDirectory,
  encodeVersionEditLastSequence,
  loadManifest,
  logFileName,
  tableFileName,
  type ManifestState,
  type ManifestTable,
} from './manifest.js';
import { createTableCache, TableReader, type TableCache, type TableEntry } from './table.js';

export type LevelDbOpenOptions = {
  /** Open without write access (default true). */
  readOnly?: boolean;
  /** Create a fresh native database when CURRENT is missing (default false). */
  createIfMissing?: boolean;
  verifyChecksums?: boolean;
  cacheSize?: number;
};

export type LevelDbCreateOptions = {
  errorIfExists?: boolean;
  verifyChecksums?: boolean;
  cacheSize?: number;
};

export type LevelDbOperation =
  | { type: 'put'; key: Uint8Array | string; value: Uint8Array | string }
  | { type: 'delete'; key: Uint8Array | string };

export type LevelDbCommitOptions = {
  sync?: boolean;
  /** Reopen the database and check every operation's visible value (default true). */
  verify?: boolean;
  /** Keep committed values visible through this handle without reopening (default true). */
  trackOverlay?: boolean;
};

export type LevelDbCommitResult = {
  sequence: bigint;
  operations: number;
};

export type LevelDbVisitor = (key: Buffer, value: Buffer) => boolean | void;

type OverlayEntry = {
  sequence: bigint;
  deleted: boolean;
  value?: Buffer;
};

type NormalizedOperation =
  | { type: 'put'; key: Buffer; value: Buffer }
  | { type: 'delete'; key: Buffer };

type WalFile = { path: string; fd?: number };

type WalRecordMeta = {
  fileIndex: number;
  fragments: readonly LogFileFragment[];
};

type WalEntryMeta =
  | { sequence: bigint; deleted: true }
  | {
      sequence: bigint;
      deleted: false;
      recordIndex: number;
      valueOffset: number;
      valueLength: number;
    };

function toBuffer(value: Uint8Array | string): Buffer {
  return Buffer.isBuffer(value) ? value : typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

function overlayKey(key: Buffer): string {
  return key.toString('latin1');
}

function normalizeOperation(operation: LevelDbOperation): NormalizedOperation {
  const key = toBuffer(operation.key);
  if (key.length === 0) throw new LevelDbError('empty keys are not supported', 'invalid-argument');
  if (operation.type === 'put') {
    return { type: 'put', key, value: toBuffer(operation.value) };
  }
  if (operation.type === 'delete') return { type: 'delete', key };
  throw new LevelDbError(`unknown LevelDB operation ${String((operation as { type?: unknown }).type)}`, 'invalid-argument');
}

function prefixUpperBound(prefix: Buffer): Buffer | undefined {
  for (let index = prefix.length - 1; index >= 0; index--) {
    if (prefix[index] !== 0xff) {
      const bound = Buffer.from(prefix.subarray(0, index + 1));
      bound[index] = bound[index]! + 1;
      return bound;
    }
  }
  return undefined;
}

function mayContain(table: ManifestTable, key: Buffer): boolean {
  if (table.smallestUserKey && Buffer.compare(key, table.smallestUserKey) < 0) return false;
  if (table.largestUserKey && Buffer.compare(key, table.largestUserKey) > 0) return false;
  return true;
}

function tableOverlapsRange(table: ManifestTable, start?: Buffer, end?: Buffer): boolean {
  if (end && table.smallestUserKey && Buffer.compare(table.smallestUserKey, end) >= 0) return false;
  if (start && table.largestUserKey && Buffer.compare(table.largestUserKey, start) < 0) return false;
  return true;
}

function lowerBoundStrings(sorted: readonly string[], target: string | undefined): number {
  if (target === undefined) return 0;
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

function resolveTablePath(root: string, number: number): string {
  const ldb = join(root, tableFileName(number));
  if (existsSync(ldb)) return ldb;
  const sst = ldb.replace(/\.ldb$/, '.sst');
  if (existsSync(sst)) return sst;
  throw new LevelDbError(
    `missing table file for table ${number} in ${root}`,
    'not-found',
    { path: ldb },
  );
}

export class LevelDb {
  private closed = false;
  private readonly manifest: ManifestState;
  private readonly manifestPath: string;
  private readonly tables: TableReader[] = [];
  private readonly cache: TableCache;
  /** In-handle commit overlay (trackOverlay); disk WAL entries live in walEntries. */
  private readonly overlay = new Map<string, OverlayEntry>();
  private overlayKeysCache: string[] | undefined;
  private readonly walFiles: WalFile[] = [];
  private readonly walRecords: WalRecordMeta[] = [];
  private readonly walEntries = new Map<string, WalEntryMeta>();
  private walKeysCache: string[] | undefined;
  private lastSequence: bigint;
  private readonly verifyChecksums: boolean;
  private readonly readOnly: boolean;
  private readonly logPath: string;

  private constructor(
    private readonly root: string,
    manifest: ManifestState,
    options: Required<Pick<LevelDbOpenOptions, 'readOnly' | 'verifyChecksums' | 'cacheSize'>>,
  ) {
    this.manifest = manifest;
    this.manifestPath = manifest.manifestPath;
    this.readOnly = options.readOnly;
    this.verifyChecksums = options.verifyChecksums;
    this.logPath = join(root, logFileName(manifest.logNumber));
    this.cache = createTableCache({ capacityBytes: options.cacheSize });
    let maxSequence = 0n;

    const logFiles = readdirSync(root)
      .map((name) => ({ name, match: /^(\d+)\.log$/.exec(name) }))
      .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
      .map(({ name, match }) => ({ name, number: Number(match[1]) }))
      .filter(({ number }) => number >= manifest.logNumber && Number.isFinite(number))
      .sort((left, right) => left.number - right.number);
    for (const { name } of logFiles) {
      const path = join(root, name);
      const fileIndex = this.walFiles.length;
      this.walFiles.push({ path });
      try {
        // Index WAL keys and value locations without retaining WAL payloads.
        scanLogFile(path, { verifyChecksums: options.verifyChecksums }, (record, fragments) => {
          const batch = decodeWriteBatchIndex(record, path);
          const recordIndex = this.walRecords.length;
          this.walRecords.push({ fileIndex, fragments });
          for (let index = 0; index < batch.ops.length; index++) {
            const operation = batch.ops[index]!;
            const sequence = batch.sequence + BigInt(index);
            if (sequence > maxSequence) maxSequence = sequence;
            const encoded = overlayKey(operation.key);
            const existing = this.walEntries.get(encoded);
            if (existing && existing.sequence > sequence) continue;
            this.walEntries.set(
              encoded,
              operation.type === 'put'
                ? {
                    sequence,
                    deleted: false,
                    recordIndex,
                    valueOffset: operation.valueOffset,
                    valueLength: operation.valueLength,
                  }
                : { sequence, deleted: true },
            );
          }
        });
      } catch (error) {
        throw asLevelDbError(error, 'read WAL', path);
      }
    }
    this.lastSequence = maxSequence;
    if (manifest.lastSequence !== undefined && manifest.lastSequence > this.lastSequence)
      this.lastSequence = manifest.lastSequence;

    for (const table of [...manifest.tables.values()].sort((left, right) => left.number - right.number)) {
      const path = resolveTablePath(root, table.number);
      const reader = new TableReader(
        {
          fileNumber: table.number,
          path,
          size: table.size || statSync(path).size,
          smallestUserKey: table.smallestUserKey,
          largestUserKey: table.largestUserKey,
        },
        options.verifyChecksums,
        this.cache,
      );
      this.tables.push(reader);
    }
    if (!this.readOnly && manifest.lastSequence === undefined) {
      let tableMax = 0n;
      for (const table of this.tables) {
        const sequence = table.maxSequence();
        if (sequence > tableMax) tableMax = sequence;
      }
      if (tableMax > this.lastSequence) this.lastSequence = tableMax;
    }
  }

  static open(root: string, options: LevelDbOpenOptions = {}): LevelDb {
    const resolved = { ...options };
    let result: LevelDb;
    try {
      const manifest = loadManifest(root);
      result = new LevelDb(root, manifest, {
        readOnly: resolved.readOnly ?? true,
        verifyChecksums: resolved.verifyChecksums ?? true,
        cacheSize: resolved.cacheSize ?? 32 * 1024 * 1024,
      });
    } catch (error) {
      const isMissing = error instanceof LevelDbError && error.kind === 'not-found';
      if (isMissing && resolved.readOnly === false && resolved.createIfMissing) {
        createNativeDatabaseDirectory(root, false);
        return LevelDb.open(root, { ...resolved, createIfMissing: false });
      }
      throw error;
    }
    return result;
  }

  static create(root: string, options: LevelDbCreateOptions = {}): LevelDb {
    createNativeDatabaseDirectory(root, options.errorIfExists ?? true);
    return LevelDb.open(root, {
      readOnly: false,
      verifyChecksums: options.verifyChecksums ?? true,
      cacheSize: options.cacheSize ?? 32 * 1024 * 1024,
    });
  }

  get readOnlyHandle(): boolean {
    return this.readOnly;
  }

  get currentSequence(): bigint {
    return this.lastSequence;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const table of this.tables) table.close();
    for (const file of this.walFiles) {
      if (file.fd !== undefined) {
        closeSync(file.fd);
        file.fd = undefined;
      }
    }
  }

  private walFd(fileIndex: number): number {
    const file = this.walFiles[fileIndex]!;
    if (file.fd === undefined) {
      try {
        file.fd = openSync(file.path, 'r');
      } catch (error) {
        throw asLevelDbError(error, 'read WAL', file.path);
      }
    }
    return file.fd;
  }

  private readWalValue(entry: Extract<WalEntryMeta, { deleted: false }>): Buffer {
    const record = this.walRecords[entry.recordIndex];
    if (!record)
      throw new LevelDbError('corrupt database: WAL value record is missing', 'corrupt', { path: this.root });
    const file = this.walFiles[record.fileIndex];
    if (!file)
      throw new LevelDbError('corrupt database: WAL value file is missing', 'corrupt', { path: this.root });
    const output = Buffer.allocUnsafe(entry.valueLength);
    let remaining = entry.valueLength;
    let logical = entry.valueOffset;
    let outputOffset = 0;
    let fragmentIndex = 0;
    while (remaining > 0) {
      let fragment = record.fragments[fragmentIndex];
      while (fragment && fragment.logicalStart + fragment.length <= logical) {
        fragmentIndex++;
        fragment = record.fragments[fragmentIndex];
      }
      if (!fragment)
        throw new LevelDbError('corrupt database: WAL value range is out of bounds', 'corrupt', {
          path: this.root,
        });
      const within = logical - fragment.logicalStart;
      if (within < 0)
        throw new LevelDbError('corrupt database: WAL value range is out of bounds', 'corrupt', {
          path: this.root,
        });
      const take = Math.min(fragment.length - within, remaining);
      const fd = this.walFd(record.fileIndex);
      let read = 0;
      while (read < take) {
        const count = readSync(fd, output, outputOffset + read, take - read, fragment.fileOffset + within + read);
        if (count <= 0)
          throw new LevelDbError(`corrupt database: truncated read from ${file.path}`, 'corrupt', {
            path: file.path,
          });
        read += count;
      }
      logical += take;
      outputOffset += take;
      remaining -= take;
    }
    return output;
  }

  private sortedOverlayKeys(): string[] {
    if (this.overlayKeysCache === undefined) this.overlayKeysCache = [...this.overlay.keys()].sort();
    return this.overlayKeysCache;
  }

  private sortedWalKeys(): string[] {
    if (this.walKeysCache === undefined) this.walKeysCache = [...this.walEntries.keys()].sort();
    return this.walKeysCache;
  }

  get(key: Uint8Array | string): Buffer | undefined {
    this.ensureOpen();
    const target = toBuffer(key);
    if (target.length === 0) return undefined;
    const encoded = overlayKey(target);
    const overlay = this.overlay.get(encoded);
    if (overlay) return overlay.deleted ? undefined : overlay.value;
    const wal = this.walEntries.get(encoded);
    if (wal) return wal.deleted ? undefined : this.readWalValue(wal);
    let best: (TableEntry & { fileNumber: number }) | undefined;
    for (const table of this.tables) {
      const info = this.manifest.tables.get(table.number);
      if (info && !mayContain(info, target)) continue;
      const candidate = table.getLatest(target);
      if (!candidate) continue;
      if (
        !best ||
        candidate.sequence > best.sequence ||
        (candidate.sequence === best.sequence && candidate.type === 1 && best.type !== 1)
      )
        best = { ...candidate, fileNumber: table.number };
    }
    if (!best || best.type === 0) return undefined;
    return best.value;
  }

  getMany(keys: readonly (Uint8Array | string)[]): (Buffer | undefined)[] {
    return keys.map((key) => this.get(key));
  }

  scanRange(
    start: Uint8Array | string | undefined,
    end: Uint8Array | string | undefined,
    visitor: LevelDbVisitor,
  ): number {
    this.ensureOpen();
    const startKey = start === undefined ? undefined : toBuffer(start);
    const endKey = end === undefined ? undefined : toBuffer(end);
    if (startKey && endKey && Buffer.compare(startKey, endKey) >= 0) return 0;
    const startString = startKey?.toString('latin1');
    const endString = endKey?.toString('latin1');

    type ScanEntry = {
      key: Buffer;
      sequence: bigint;
      type: number;
      value?: Buffer;
      walEntry?: Extract<WalEntryMeta, { deleted: false }>;
    };
    type Cursor = () => ScanEntry | undefined;
    const cursors: Cursor[] = [];

    if (this.overlay.size > 0) {
      const overlayKeys = this.sortedOverlayKeys();
      let overlayIndex = lowerBoundStrings(overlayKeys, startString);
      cursors.push(() => {
        while (overlayIndex < overlayKeys.length) {
          const encoded = overlayKeys[overlayIndex++]!;
          if (endString !== undefined && encoded >= endString) return undefined;
          if (startString !== undefined && encoded < startString) continue;
          const entry = this.overlay.get(encoded)!;
          return {
            key: Buffer.from(encoded, 'latin1'),
            sequence: entry.sequence,
            type: entry.deleted ? 0 : 1,
            value: entry.deleted ? undefined : entry.value,
          };
        }
        return undefined;
      });
    }

    if (this.walEntries.size > 0) {
      const walKeys = this.sortedWalKeys();
      let walIndex = lowerBoundStrings(walKeys, startString);
      cursors.push(() => {
        while (walIndex < walKeys.length) {
          const encoded = walKeys[walIndex++]!;
          if (endString !== undefined && encoded >= endString) return undefined;
          if (startString !== undefined && encoded < startString) continue;
          const entry = this.walEntries.get(encoded)!;
          return {
            key: Buffer.from(encoded, 'latin1'),
            sequence: entry.sequence,
            type: entry.deleted ? 0 : 1,
            walEntry: entry.deleted ? undefined : entry,
          };
        }
        return undefined;
      });
    }

    for (const table of this.tables) {
      const info = this.manifest.tables.get(table.number);
      if (info && !tableOverlapsRange(info, startKey, endKey)) continue;
      const scanner = table.createScanner(startKey, endKey);
      cursors.push(() => {
        const entry = scanner.next();
        if (!entry) return undefined;
        return { key: entry.key, sequence: entry.sequence, type: entry.type, value: entry.value };
      });
    }

    const current: (ScanEntry | undefined)[] = cursors.map((cursor) => cursor());
    let emitted = 0;
    for (;;) {
      let minKey: Buffer | undefined;
      for (const entry of current)
        if (entry && (minKey === undefined || Buffer.compare(entry.key, minKey) < 0)) minKey = entry.key;
      if (!minKey) break;
      let best: ScanEntry | undefined;
      for (let index = 0; index < current.length; index++) {
        const entry = current[index];
        if (!entry || Buffer.compare(entry.key, minKey) !== 0) continue;
        if (
          !best ||
          entry.sequence > best.sequence ||
          (entry.sequence === best.sequence && entry.type === 1 && best.type !== 1)
        )
          best = entry;
        current[index] = cursors[index]!();
      }
      if (best && best.type === 1) {
        const value = best.value ?? (best.walEntry ? this.readWalValue(best.walEntry) : undefined);
        if (value !== undefined) {
          emitted++;
          if (visitor(minKey, value) === false) break;
        }
      }
    }
    return emitted;
  }

  scanPrefix(prefix: Uint8Array | string, visitor: LevelDbVisitor): number {
    const normalized = toBuffer(prefix);
    if (normalized.length === 0) return this.scanRange(undefined, undefined, visitor);
    return this.scanRange(normalized, prefixUpperBound(normalized), visitor);
  }

  entries(prefix?: Uint8Array | string): { key: Buffer; value: Buffer }[] {
    const result: { key: Buffer; value: Buffer }[] = [];
    const visit: LevelDbVisitor = (key, value) => {
      result.push({ key: Buffer.from(key), value: Buffer.from(value) });
    };
    if (prefix === undefined) this.scanRange(undefined, undefined, visit);
    else this.scanPrefix(prefix, visit);
    return result;
  }

  keys(prefix?: Uint8Array | string): Buffer[] {
    return this.entries(prefix).map(({ key }) => key);
  }

  commit(operations: readonly LevelDbOperation[], options: LevelDbCommitOptions = {}): LevelDbCommitResult {
    this.ensureOpen();
    if (this.readOnly) throw new LevelDbError('database is read-only', 'read-only', { path: this.root });
    if (this.manifest.custom)
      throw new LevelDbError('writing to legacy BWLDB manifests is unsupported', 'unsupported', {
        path: this.manifestPath,
      });
    const normalized = operations.map(normalizeOperation);
    if (normalized.length === 0) return { sequence: this.lastSequence, operations: 0 };
    if (!existsSync(this.logPath))
      throw new LevelDbError(`missing WAL file ${this.logPath}`, 'not-found', { path: this.logPath });
    const firstSequence = this.lastSequence + 1n;
    const batchOps: WriteBatchOp[] = normalized.map((operation) =>
      operation.type === 'put'
        ? { type: 'put', key: operation.key, value: operation.value }
        : { type: 'delete', key: operation.key },
    );
    const batch = encodeWriteBatch(firstSequence, batchOps);
    const lastSequence = firstSequence + BigInt(normalized.length) - 1n;
    appendLogRecords(this.logPath, [batch], options.sync ?? false);
    appendLogRecords(this.manifestPath, [encodeVersionEditLastSequence(lastSequence)], options.sync ?? false);
    if (options.trackOverlay !== false) {
      this.overlayKeysCache = undefined;
      for (let index = 0; index < normalized.length; index++) {
        const operation = normalized[index]!;
        const sequence = firstSequence + BigInt(index);
        this.overlay.set(
          overlayKey(operation.key),
          operation.type === 'put'
            ? { sequence, deleted: false, value: operation.value }
            : { sequence, deleted: true },
        );
      }
    }
    this.lastSequence = lastSequence;
    if (options.verify ?? true) this.verifyOperations(normalized);
    return { sequence: lastSequence, operations: normalized.length };
  }

  /** Reopen the database from disk and verify logical values for the given operations. */
  verifyOperations(operations: readonly LevelDbOperation[]): void {
    const normalized = operations.map(normalizeOperation);
    const verifier = LevelDb.open(this.root, {
      readOnly: true,
      verifyChecksums: this.verifyChecksums,
      cacheSize: 8 * 1024 * 1024,
    });
    try {
      for (const operation of normalized) {
        const actual = verifier.get(operation.key);
        if (operation.type === 'put') {
          if (!actual || !actual.equals(operation.value))
            throw new LevelDbError(
              `write verification failed for key ${JSON.stringify(operation.key.toString('latin1'))}`,
              'corrupt',
              { path: this.root },
            );
        } else if (actual !== undefined) {
          throw new LevelDbError(
            `write verification failed: deleted key ${JSON.stringify(operation.key.toString('latin1'))} is still visible`,
            'corrupt',
            { path: this.root },
          );
        }
      }
    } finally {
      verifier.close();
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new LevelDbError('database is closed', 'invalid-argument', { path: this.root });
  }
}

export function openLevelDb(root: string, options: LevelDbOpenOptions = {}): LevelDb {
  return LevelDb.open(root, options);
}

export function createLevelDb(root: string, options: LevelDbCreateOptions = {}): LevelDb {
  return LevelDb.create(root, options);
}
