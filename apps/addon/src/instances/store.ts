import {
  applyPersistedDelta,
  deserializeInstance,
  serializeInstance,
  type PersistedDelta,
  type PersistedInstance,
} from './record.js';
import {
  hashText,
  instanceError,
  isPlainObject,
  isSafeInteger,
  utf8ByteLength,
} from './types.js';

export interface InstancePropertyStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  remove(key: string): void;
  listKeys(prefix: string): readonly string[];
  /** Optional host total dynamic-property byte count (including unrelated properties). */
  totalBytes?(): number;
  byteLength?(value: string): number;
}

export type InstanceStoreOptions = Readonly<{
  prefix?: string;
  shardChars?: number;
  maxTotalBytes?: number;
  maxShardsPerInstance?: number;
  maxInstances?: number;
}>;

/** One atomic store change: a compact base save or an incremental delta append. */
export type InstanceStoreChange =
  | { id: string; record: PersistedInstance }
  | { id: string; deltas: readonly PersistedDelta[]; updated?: number };

type StoredRootV1 = {
  v: 1;
  g: number;
  n: number;
  l: number;
  h: string;
  u: number;
};

type StoredRootV2 = {
  v: 2;
  g: number;
  n: number;
  l: number;
  h: string;
  /** Number of committed delta op keys (sequence 1..d). */
  d: number;
  u: number;
};

type StoredRoot = StoredRootV1 | StoredRootV2;

const DEFAULT_PREFIX = 'bewright.inst.v1.';
const DEFAULT_SHARD_CHARS = 30_000;
const DEFAULT_MAX_TOTAL_BYTES = 1_000_000;
const DEFAULT_MAX_SHARDS = 128;
const DEFAULT_MAX_INSTANCES = 256;
/** `<8 hex hash>\n<json payload...>`. */
const DELTA_ENVELOPE_CHARS = 9;

function normalizeStoreOptions(options: InstanceStoreOptions = {}) {
  const positiveInt = (value: number | undefined, fallback: number, label: string): number => {
    if (value === undefined) return fallback;
    if (!isSafeInteger(value) || value < 1) throw instanceError('INVALID', `${label} must be a positive safe integer`);
    return value;
  };
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  if (typeof prefix !== 'string' || prefix.length === 0)
    throw instanceError('INVALID', 'Instance store prefix must be non-empty');
  return Object.freeze({
    prefix,
    shardChars: positiveInt(options.shardChars, DEFAULT_SHARD_CHARS, 'shardChars'),
    maxTotalBytes: positiveInt(options.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES, 'maxTotalBytes'),
    maxShardsPerInstance: positiveInt(options.maxShardsPerInstance, DEFAULT_MAX_SHARDS, 'maxShardsPerInstance'),
    maxInstances: positiveInt(options.maxInstances, DEFAULT_MAX_INSTANCES, 'maxInstances'),
  });
}

export type NormalizedStoreOptions = ReturnType<typeof normalizeStoreOptions>;

type PreparedChange = {
  id: string;
  oldRootText: string | undefined;
  removedKeys: Set<string>;
  newValues: Map<string, string>;
  activeBytes: number;
  oldBytesReplacedOrRemoved: number;
};

export class InstanceStore {
  readonly options: NormalizedStoreOptions;
  private readonly sizeCache = new Map<string, number>();

  constructor(
    readonly kv: InstancePropertyStore,
    options: InstanceStoreOptions = {},
  ) {
    this.options = normalizeStoreOptions(options);
  }

  get prefix(): string {
    return this.options.prefix;
  }

  rootKey(id: string): string {
    return `${this.prefix}${id}.r`;
  }

  shardPrefix(id: string): string {
    return `${this.prefix}${id}.s.`;
  }

  shardKey(id: string, generation: number, index: number): string {
    return `${this.shardPrefix(id)}${generation}.${index}`;
  }

  deltaPrefix(id: string): string {
    return `${this.prefix}${id}.d.`;
  }

  deltaKey(id: string, generation: number, sequence: number): string {
    return `${this.deltaPrefix(id)}${generation}.${sequence}`;
  }

  private get transactionKey(): string {
    return `${this.prefix}!txn`;
  }

  private byteLength(value: string): number {
    return this.kv.byteLength ? this.kv.byteLength(value) : utf8ByteLength(value);
  }

  private keyValueBytes(key: string, value: string): number {
    return this.byteLength(key) + this.byteLength(value);
  }

  private ownPrefixBytes(): number {
    let total = 0;
    for (const key of this.kv.listKeys(this.prefix)) {
      const value = this.kv.get(key);
      total += this.byteLength(key) + (value === undefined ? 0 : this.byteLength(value));
    }
    return total;
  }

  usedBytes(): number {
    const hostTotal = this.kv.totalBytes?.();
    if (typeof hostTotal === 'number' && Number.isFinite(hostTotal) && hostTotal >= 0)
      return hostTotal;
    return this.ownPrefixBytes();
  }

  maxTotalBytes(): number {
    return this.options.maxTotalBytes;
  }

  /** Cached active storage bytes for a loaded/saved record (excludes orphan shards). */
  recordBytes(id: string): number | undefined {
    return this.sizeCache.get(id);
  }

  rootInfo(id: string): { version: 1 | 2; deltas: number; shards: number } | undefined {
    const text = this.kv.get(this.rootKey(id));
    if (text === undefined) return undefined;
    const root = this.parseRoot(text);
    return {
      version: root.v,
      deltas: root.v === 2 ? root.d : 0,
      shards: root.n,
    };
  }

  /**
   * Recover a multi-record commit journal left behind by a process/storage
   * failure. If all roots already carry the new values the transaction is
   * treated as committed; otherwise old roots are restored.
   */
  private recoverPendingTransaction(): void {
    const key = this.transactionKey;
    const text = this.kv.get(key);
    if (text === undefined) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      throw new Error('Instance transaction journal is not valid JSON');
    }
    if (!isPlainObject(raw) || !Array.isArray(raw.e)) {
      throw new Error('Instance transaction journal is invalid');
    }
    const entries: Array<{ rootKey: string; oldRoot: string | null; newRoot: string | null }> = [];
    for (const entry of raw.e) {
      if (
        !isPlainObject(entry) ||
        typeof entry.rootKey !== 'string' ||
        !(entry.oldRoot === null || typeof entry.oldRoot === 'string') ||
        !(entry.newRoot === null || typeof entry.newRoot === 'string')
      )
        throw new Error('Instance transaction journal entry is invalid');
      entries.push({
        rootKey: entry.rootKey,
        oldRoot: entry.oldRoot,
        newRoot: entry.newRoot,
      });
    }
    const committed = entries.every((entry) => {
      const current = this.kv.get(entry.rootKey) ?? null;
      return current === entry.newRoot;
    });
    if (!committed) {
      for (const entry of entries) {
        if (entry.oldRoot === null) this.kv.remove(entry.rootKey);
        else this.kv.set(entry.rootKey, entry.oldRoot);
      }
    }
    this.kv.remove(key);
    for (const entry of entries) {
      if (!entry.rootKey.startsWith(this.prefix) || !entry.rootKey.endsWith('.r')) continue;
      const id = entry.rootKey.slice(this.prefix.length, -2);
      if (id.length > 0) this.pruneOrphans(id);
    }
    this.sizeCache.clear();
  }

  /** Remove base/delta shards not referenced by the current committed root. */
  private pruneOrphans(id: string): void {
    const rootText = this.kv.get(this.rootKey(id));
    const keep = new Set<string>();
    if (rootText !== undefined) {
      try {
        const root = this.parseRoot(rootText);
        keep.add(this.rootKey(id));
        for (let index = 0; index < root.n; index++) keep.add(this.shardKey(id, root.g, index));
        if (root.v === 2) {
          for (let sequence = 1; sequence <= root.d; sequence++)
            keep.add(this.deltaKey(id, root.g, sequence));
        }
      } catch {
        // Corrupt roots are left untouched for diagnostics; only prune when
        // the committed root can be parsed safely.
        return;
      }
    }
    const keys = new Set<string>();
    for (const key of this.kv.listKeys(this.shardPrefix(id))) keys.add(key);
    for (const key of this.kv.listKeys(this.deltaPrefix(id))) keys.add(key);
    for (const key of keys) {
      if (keep.has(key)) continue;
      try {
        this.kv.remove(key);
      } catch {
        // Best-effort orphan cleanup.
      }
    }
  }

  private parseRoot(text: string): StoredRoot {
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      throw new Error('Instance root is not valid JSON');
    }
    if (!isPlainObject(raw)) throw new Error('Instance root must be an object');
    if (raw.v !== 1 && raw.v !== 2) throw new Error('Instance root version is unsupported');
    if (!isSafeInteger(raw.g) || raw.g < 1) throw new Error('Instance root generation is invalid');
    if (!isSafeInteger(raw.n) || raw.n < 1) throw new Error('Instance root shard count is invalid');
    if (!isSafeInteger(raw.l) || raw.l < 0) throw new Error('Instance root length is invalid');
    if (typeof raw.h !== 'string' || !/^[0-9a-f]{8}$/.test(raw.h))
      throw new Error('Instance root hash is invalid');
    if (!isSafeInteger(raw.u)) throw new Error('Instance root update tick is invalid');
    if (raw.v === 2) {
      if (!isSafeInteger(raw.d) || raw.d < 0) throw new Error('Instance root delta count is invalid');
      return raw as StoredRootV2;
    }
    return raw as StoredRootV1;
  }

  private parseDeltaValue(text: string): unknown[] {
    const newline = text.indexOf('\n');
    if (newline !== 8) throw new Error('Instance delta envelope is invalid');
    const expectedHash = text.slice(0, 8);
    const payload = text.slice(DELTA_ENVELOPE_CHARS);
    if (!/^[0-9a-f]{8}$/.test(expectedHash) || hashText(payload) !== expectedHash)
      throw new Error('Instance delta checksum mismatch');
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload) as unknown;
    } catch {
      throw new Error('Instance delta is not valid JSON');
    }
    if (!Array.isArray(parsed)) throw new Error('Instance delta payload must be an array');
    return parsed;
  }

  load(id: string): PersistedInstance | undefined {
    if (typeof id !== 'string' || id.length === 0) throw new Error('Instance id is invalid');
    this.recoverPendingTransaction();
    const rootKey = this.rootKey(id);
    const rootText = this.kv.get(rootKey);
    if (rootText === undefined) {
      this.sizeCache.delete(id);
      return undefined;
    }
    const root = this.parseRoot(rootText);
    if (root.n > this.options.maxShardsPerInstance)
      throw new Error('Instance root exceeds configured shard limit');
    if (root.v === 2 && root.n + root.d > this.options.maxShardsPerInstance)
      throw new Error('Instance root exceeds configured shard limit');
    let activeBytes = this.keyValueBytes(rootKey, rootText);
    const parts: string[] = [];
    for (let index = 0; index < root.n; index++) {
      const key = this.shardKey(id, root.g, index);
      const shard = this.kv.get(key);
      if (shard === undefined) throw new Error(`Instance shard ${index} is missing`);
      activeBytes += this.keyValueBytes(key, shard);
      parts.push(shard);
    }
    const payload = parts.join('');
    if (payload.length !== root.l) throw new Error('Instance payload length mismatch');
    if (hashText(payload) !== root.h) throw new Error('Instance payload checksum mismatch');
    const record = deserializeInstance(payload);
    if (record.id !== id) throw new Error('Instance record id does not match its key');
    if (root.v === 2) {
      for (let sequence = 1; sequence <= root.d; sequence++) {
        const key = this.deltaKey(id, root.g, sequence);
        const text = this.kv.get(key);
        if (text === undefined) throw new Error(`Instance delta shard ${sequence} is missing`);
        activeBytes += this.keyValueBytes(key, text);
        let deltas: unknown[];
        try {
          deltas = this.parseDeltaValue(text);
        } catch (error) {
          throw new Error(
            `Instance delta shard ${sequence} is invalid: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        for (const delta of deltas) {
          try {
            applyPersistedDelta(record, delta);
          } catch (error) {
            throw new Error(
              `Instance delta shard ${sequence} could not be applied: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    }
    this.sizeCache.set(id, activeBytes);
    return record;
  }

  loadAll(): { records: Map<string, PersistedInstance>; errors: Array<{ key: string; id?: string; reason: string }> } {
    const errors: Array<{ key: string; id?: string; reason: string }> = [];
    try {
      this.recoverPendingTransaction();
    } catch (error) {
      errors.push({
        key: this.transactionKey,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    const keys = this.kv.listKeys(this.prefix);
    const rootKeys = keys.filter((key) => key.endsWith('.r'));
    const records = new Map<string, PersistedInstance>();
    for (const key of rootKeys) {
      const id = key.slice(this.prefix.length, -2);
      if (id.length === 0) {
        errors.push({ key, reason: 'Empty instance id in root key' });
        continue;
      }
      try {
        const record = this.load(id);
        if (record) records.set(id, record);
      } catch (error) {
        this.sizeCache.delete(id);
        errors.push({
          key,
          id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { records, errors };
  }

  private existingRecordKeys(id: string): string[] {
    const keys = new Set<string>();
    keys.add(this.rootKey(id));
    for (const key of this.kv.listKeys(this.shardPrefix(id))) keys.add(key);
    for (const key of this.kv.listKeys(this.deltaPrefix(id))) keys.add(key);
    return [...keys];
  }

  private countRootsExcluding(id: string): number {
    let count = 0;
    for (const key of this.kv.listKeys(this.prefix)) {
      if (!key.endsWith('.r')) continue;
      if (key === this.rootKey(id)) continue;
      count++;
    }
    return count;
  }

  estimateRecordStorage(id: string, record: PersistedInstance): number {
    const payload = serializeInstance(record);
    const shardCount = Math.max(1, Math.ceil(payload.length / this.options.shardChars));
    const rootValue = JSON.stringify({
      v: 2,
      g: 999_999_999,
      n: shardCount,
      l: payload.length,
      h: hashText(payload),
      d: 0,
      u: record.updated,
    } satisfies StoredRootV2);
    let total = this.keyValueBytes(this.rootKey(id), rootValue);
    for (let index = 0; index < shardCount; index++) {
      const start = index * this.options.shardChars;
      const shard = payload.slice(start, start + this.options.shardChars);
      total += this.keyValueBytes(this.shardKey(id, 999_999_999, index), shard);
    }
    return total;
  }

  private splitDeltaToFit(delta: PersistedDelta, maxChars: number): PersistedDelta[] {
    const text = JSON.stringify(delta);
    if (text.length <= maxChars) return [delta];
    // Small scalar metadata (for example one batch summary) cannot be split
    // further; allow a bounded overhead instead of rejecting tiny test shard
    // configurations. Large arrays below are still split to shardChars.
    const scalarLimit = maxChars + 480;
    const arrayField =
      delta.t === 'palette'
        ? 'p'
        : delta.t === 'writes' || delta.t === 'snapshot-entries'
          ? 'e'
          : delta.t === 'cuts' || delta.t === 'baseline-same'
            ? 'b'
            : undefined;
    if (!arrayField) {
      if (text.length <= scalarLimit) return [delta];
      throw instanceError('BUSY', `Instance delta ${delta.t} exceeds shardChars (${this.options.shardChars})`);
    }
    const values = (delta as unknown as Record<string, unknown>)[arrayField] as unknown[];
    if (!Array.isArray(values) || values.length <= 1) {
      if (text.length <= scalarLimit) return [delta];
      throw instanceError('BUSY', `Instance delta ${delta.t} entry exceeds shardChars (${this.options.shardChars})`);
    }
    const mid = Math.floor(values.length / 2);
    const left = { ...delta, [arrayField]: values.slice(0, mid) } as PersistedDelta;
    const right = { ...delta, [arrayField]: values.slice(mid) } as PersistedDelta;
    return [...this.splitDeltaToFit(left, maxChars), ...this.splitDeltaToFit(right, maxChars)];
  }

  /** Pack logical deltas into bounded JSON arrays, preserving application order. */
  private packDeltas(deltas: readonly PersistedDelta[]): string[] {
    const maxPayload = this.options.shardChars;
    const singleBudget = Math.max(1, maxPayload - 2);
    const pieces: PersistedDelta[] = [];
    for (const delta of deltas) {
      if (!isPlainObject(delta) || typeof delta.t !== 'string')
        throw instanceError('INVALID', 'Instance delta must be an object with a type');
      for (const piece of this.splitDeltaToFit(delta, singleBudget)) pieces.push(piece);
    }
    const payloads: string[] = [];
    let group: PersistedDelta[] = [];
    for (const piece of pieces) {
      const pieceText = JSON.stringify([piece]);
      if (pieceText.length > maxPayload) {
        if (group.length > 0) {
          payloads.push(JSON.stringify(group));
          group = [];
        }
        payloads.push(pieceText);
        continue;
      }
      const candidate = [...group, piece];
      const text = JSON.stringify(candidate);
      if (text.length <= maxPayload) {
        group = candidate;
        continue;
      }
      if (group.length > 0) payloads.push(JSON.stringify(group));
      group = [piece];
    }
    if (group.length > 0) payloads.push(JSON.stringify(group));
    return payloads;
  }

  private prepareChange(change: InstanceStoreChange): PreparedChange {
    if (!isPlainObject(change) || typeof change.id !== 'string' || change.id.length === 0)
      throw instanceError('INVALID', 'Instance store change id is invalid');
    const id = change.id;
    const rootKey = this.rootKey(id);
    const oldRootText = this.kv.get(rootKey);
    const newValues = new Map<string, string>();

    if ('record' in change) {
      const record = change.record;
      if (!isPlainObject(record) || record.id !== id)
        throw instanceError('INVALID', 'Instance store record id does not match its change id');
      const payload = serializeInstance(record);
      const shardCount = Math.max(1, Math.ceil(payload.length / this.options.shardChars));
      if (shardCount > this.options.maxShardsPerInstance)
        throw instanceError(
          'BUSY',
          `Instance record needs ${shardCount} shards, exceeding maxShardsPerInstance (${this.options.maxShardsPerInstance})`,
        );
      let generation = 1;
      if (oldRootText !== undefined) {
        try {
          generation = this.parseRoot(oldRootText).g + 1;
        } catch {
          generation = 1;
        }
        if (!Number.isSafeInteger(generation)) generation = 1;
      }
      if (oldRootText === undefined && this.countRootsExcluding(id) >= this.options.maxInstances)
        throw instanceError('BUSY', `Instance storage reached maxInstances (${this.options.maxInstances})`);
      let activeBytes = 0;
      for (let index = 0; index < shardCount; index++) {
        const key = this.shardKey(id, generation, index);
        const value = payload.slice(
          index * this.options.shardChars,
          (index + 1) * this.options.shardChars,
        );
        newValues.set(key, value);
        activeBytes += this.keyValueBytes(key, value);
      }
      const root: StoredRootV2 = {
        v: 2,
        g: generation,
        n: shardCount,
        l: payload.length,
        h: hashText(payload),
        d: 0,
        u: record.updated,
      };
      const rootValue = JSON.stringify(root);
      newValues.set(rootKey, rootValue);
      activeBytes += this.keyValueBytes(rootKey, rootValue);

      // Full compaction rewrites the record base; count and remove every old
      // generation/delta/orphan key for this instance.
      const removedKeys = new Set<string>();
      let oldBytesReplacedOrRemoved = 0;
      for (const key of this.existingRecordKeys(id)) {
        const value = this.kv.get(key);
        if (value === undefined) continue;
        oldBytesReplacedOrRemoved += this.keyValueBytes(key, value);
        if (!newValues.has(key)) removedKeys.add(key);
      }
      return {
        id,
        oldRootText,
        removedKeys,
        newValues,
        activeBytes,
        oldBytesReplacedOrRemoved,
      };
    }

    if (!Array.isArray(change.deltas) || change.deltas.length === 0)
      throw instanceError('INVALID', 'Instance delta change needs at least one delta');
    if (oldRootText === undefined) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    const oldRoot = this.parseRoot(oldRootText);
    if (oldRoot.v !== 2)
      throw instanceError('BUSY', 'Instance record uses legacy storage and requires compaction before incremental update');

    // Prune orphan base/delta shards by key shape without reading historical
    // committed shards. Active bytes then come from the bounded size cache;
    // only a cold store without cache falls back to reading active shards.
    this.pruneOrphans(id);
    let oldActiveBytes = this.sizeCache.get(id);
    if (oldActiveBytes === undefined) {
      oldActiveBytes = this.keyValueBytes(rootKey, oldRootText);
      for (let index = 0; index < oldRoot.n; index++) {
        const key = this.shardKey(id, oldRoot.g, index);
        const value = this.kv.get(key);
        if (value === undefined) throw instanceError('BUSY', `Instance shard ${index} is missing`);
        oldActiveBytes += this.keyValueBytes(key, value);
      }
      for (let sequence = 1; sequence <= oldRoot.d; sequence++) {
        const key = this.deltaKey(id, oldRoot.g, sequence);
        const value = this.kv.get(key);
        if (value === undefined) throw instanceError('BUSY', `Instance delta shard ${sequence} is missing`);
        oldActiveBytes += this.keyValueBytes(key, value);
      }
    }
    const payloads = this.packDeltas(change.deltas);
    const newDeltaCount = oldRoot.d + payloads.length;
    if (oldRoot.n + newDeltaCount > this.options.maxShardsPerInstance)
      throw instanceError(
        'BUSY',
        `Instance incremental history needs ${oldRoot.n + newDeltaCount} shards, exceeding maxShardsPerInstance (${this.options.maxShardsPerInstance})`,
      );
    let newBytes = 0;
    for (let index = 0; index < payloads.length; index++) {
      const sequence = oldRoot.d + index + 1;
      const key = this.deltaKey(id, oldRoot.g, sequence);
      const payload = payloads[index]!;
      const value = `${hashText(payload)}\n${payload}`;
      newValues.set(key, value);
      newBytes += this.keyValueBytes(key, value);
    }
    const root: StoredRootV2 = {
      v: 2,
      g: oldRoot.g,
      n: oldRoot.n,
      l: oldRoot.l,
      h: oldRoot.h,
      d: newDeltaCount,
      u: change.updated ?? oldRoot.u,
    };
    const rootValue = JSON.stringify(root);
    newValues.set(rootKey, rootValue);
    newBytes += this.keyValueBytes(rootKey, rootValue);
    const oldRootBytes = this.keyValueBytes(rootKey, oldRootText);
    return {
      id,
      oldRootText,
      removedKeys: new Set<string>(),
      newValues,
      activeBytes: oldActiveBytes - oldRootBytes + newBytes,
      oldBytesReplacedOrRemoved: oldRootBytes,
    };
  }

  /**
   * Commit one or more records atomically from the caller's perspective:
   * all shard values are written before roots, roots are switched last, and a
   * failure restores previous root/shard values when the property store still
   * accepts writes. Unreferenced shards are pruned best-effort after commit.
   */
  commitChanges(changes: readonly InstanceStoreChange[]): Map<string, number> {
    if (!Array.isArray(changes) || changes.length === 0)
      throw instanceError('INVALID', 'Instance store commit requires at least one change');
    this.recoverPendingTransaction();
    const prepared: PreparedChange[] = [];
    const seen = new Set<string>();
    for (const change of changes) {
      if (seen.has(change.id)) throw instanceError('INVALID', `Duplicate instance store change: ${change.id}`);
      seen.add(change.id);
      prepared.push(this.prepareChange(change));
    }

    // Compute final byte projection across all affected records from the
    // prepared key deltas without re-reading historical shards.
    const removedKeys = new Set<string>();
    const newValues = new Map<string, string>();
    let oldBytesReplacedOrRemoved = 0;
    for (const entry of prepared) {
      for (const key of entry.removedKeys) removedKeys.add(key);
      for (const [key, value] of entry.newValues) newValues.set(key, value);
      oldBytesReplacedOrRemoved += entry.oldBytesReplacedOrRemoved;
    }
    let newBytesToWrite = 0;
    for (const [key, value] of newValues) newBytesToWrite += this.keyValueBytes(key, value);
    const projected = this.usedBytes() - oldBytesReplacedOrRemoved + newBytesToWrite;
    if (projected > this.options.maxTotalBytes)
      throw instanceError(
        'BUSY',
        `Instance storage capacity exceeded: projected ${projected} bytes exceeds ${this.options.maxTotalBytes}`,
      );

    const rootKeys = new Set(prepared.map((entry) => this.rootKey(entry.id)));
    const nonRootKeys = [...newValues.keys()]
      .filter((key) => !rootKeys.has(key))
      .sort();
    const orderedRootKeys = [...rootKeys].sort();
    const journalEntries =
      prepared.length > 1
        ? prepared.map((entry) => {
            const rootKey = this.rootKey(entry.id);
            return {
              rootKey,
              oldRoot: entry.oldRootText ?? null,
              newRoot: newValues.get(rootKey) ?? null,
            };
          })
        : undefined;
    const journalValue = journalEntries ? JSON.stringify({ e: journalEntries }) : undefined;
    const written: Array<{ key: string; oldValue: string | undefined }> = [];
    let journalWritten = false;
    let transactionError: unknown;
    try {
      for (const key of nonRootKeys) {
        const oldValue = this.kv.get(key);
        written.push({ key, oldValue });
        this.kv.set(key, newValues.get(key)!);
      }
      if (journalValue !== undefined) {
        const oldValue = this.kv.get(this.transactionKey);
        written.push({ key: this.transactionKey, oldValue });
        this.kv.set(this.transactionKey, journalValue);
        journalWritten = true;
      }
      for (const key of orderedRootKeys) {
        const oldValue = this.kv.get(key);
        written.push({ key, oldValue });
        this.kv.set(key, newValues.get(key)!);
      }
    } catch (error) {
      transactionError = error;
    }
    if (transactionError !== undefined) {
      let rollbackOk = true;
      for (let index = written.length - 1; index >= 0; index--) {
        const { key, oldValue } = written[index]!;
        if (key === this.transactionKey && journalWritten) continue;
        try {
          if (oldValue === undefined) this.kv.remove(key);
          else this.kv.set(key, oldValue);
        } catch {
          rollbackOk = false;
          // Best-effort rollback. The journal below lets loadAll restore roots.
        }
      }
      if (journalWritten && rollbackOk) {
        try {
          this.kv.remove(this.transactionKey);
        } catch {
          // Journal remains; loadAll sees old roots and removes it safely.
        }
      }
      if (
        transactionError &&
        typeof transactionError === 'object' &&
        (transactionError as { code?: unknown }).code === 'BUSY'
      )
        throw transactionError;
      throw instanceError(
        'WRITE_FAILED',
        `Failed to persist instance ${[...seen].join(', ')}: ${String(transactionError)}`,
      );
    }
    if (journalWritten) {
      try {
        const currentRoots = orderedRootKeys.map((key) => this.kv.get(key) ?? null);
        const expectedRoots = orderedRootKeys.map((key) => newValues.get(key) ?? null);
        if (currentRoots.every((value, index) => value === expectedRoots[index])) {
          const committed = JSON.stringify({
            c: 1,
            e: journalEntries,
          });
          try {
            this.kv.set(this.transactionKey, committed);
          } catch {
            // Recovery also recognizes matching new roots without the marker.
          }
        }
      } finally {
        try {
          this.kv.remove(this.transactionKey);
        } catch {
          // A leftover journal is safe: matching new roots are treated as committed.
        }
      }
    }

    for (const key of removedKeys) {
      if (newValues.has(key)) continue;
      try {
        this.kv.remove(key);
      } catch {
        // Orphan shards do not affect the committed root and are pruned on a later save.
      }
    }
    const result = new Map<string, number>();
    for (const entry of prepared) {
      this.sizeCache.set(entry.id, entry.activeBytes);
      result.set(entry.id, entry.activeBytes);
    }
    return result;
  }

  appendDelta(id: string, deltas: readonly PersistedDelta[], updated?: number): number {
    return this.commitChanges([{ id, deltas, ...(updated !== undefined ? { updated } : {}) }]).get(id)!;
  }

  save(record: PersistedInstance): number {
    return this.commitChanges([{ id: record.id, record }]).get(record.id)!;
  }

  remove(id: string): void {
    this.recoverPendingTransaction();
    const rootKey = this.rootKey(id);
    try {
      if (this.kv.get(rootKey) !== undefined) this.kv.remove(rootKey);
    } catch (error) {
      throw instanceError('WRITE_FAILED', `Failed to remove instance root ${id}: ${String(error)}`);
    }
    const keys = new Set<string>();
    for (const key of this.kv.listKeys(this.shardPrefix(id))) keys.add(key);
    for (const key of this.kv.listKeys(this.deltaPrefix(id))) keys.add(key);
    for (const key of keys) {
      try {
        this.kv.remove(key);
      } catch {
        // Orphan shard cleanup is best-effort.
      }
    }
    this.sizeCache.delete(id);
  }
}
