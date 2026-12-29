import {
  AIR_STATE,
  type AppliedVerificationMode,
  type BlockState,
  type Box,
  type InstancePermission,
  InstanceError,
  type JsonValue,
  type Vec3,
  type VerificationMode,
  type WriteOutcome,
  boxInside,
  boxVolume,
  boxToArray,
  boxesIntersect,
  canonicalState,
  cloneBox,
  digestValue,
  errorMessage,
  instanceError,
  intersectBoxes,
  isPlainObject,
  isSafeInteger,
  sanitizeJson,
  sameState,
  stateKey,
  validateBoxShape,
} from './types.js';
import type { InstanceManagerHost } from './host.js';
import { InstanceStore, type InstanceStoreOptions } from './store.js';
import {
  type BlockPlacementPlan,
  type PlanFillIndex,
  type PreparedPlan,
  buildPlanFillIndex,
  preparePlan,
} from './plan.js';
import {
  type OperationSummary,
  type PersistedBatch,
  type PersistedDelta,
  type PersistedInstance,
  type PersistedPlannedBatch,
  type RecordedCellCounts,
  applyPersistedDelta,
  cloneInstance,
  compactCompletedRecord,
  compactTerminalRecord,
  countRecordedCells,
  ensurePaletteIndex,
  outcomeToCode,
  overlapWithRecord,
  paletteIndexOf,
  planSubtractWriteFromRecord,
  recordedBounds,
  replaceRecordContents,
  subtractBoxesFromRecord,
} from './record.js';
import {
  type BaselineOperationResult,
  type ForceClearResult,
  type InstanceOperation,
  type InstanceOperationResult,
  type ModifyOperationResult,
  type OperationLimits,
  type OperationRuntime,
  type ClearOperationResult,
  type SnapshotOperationResult,
  buildBaselineLookup,
  buildSnapshotLookup,
  createBaselineCellSource,
  createBaselineOperation,
  createClearOperation,
  createForceClearOperation,
  createModifyOperation,
  createSnapshotCellSource,
  createSnapshotOperation,
} from './operations.js';

export type InstanceAuthorizationContext = Readonly<{
  permission: InstancePermission;
  dimension: string;
  bounds: Box;
  instanceId?: string;
  overwriteIds?: readonly string[];
  authorizationContext?: unknown;
}>;

export type InstanceAuthorizerDecision =
  | boolean
  | { ok: boolean; reason?: string };

export type InstanceAuthorizer = (context: InstanceAuthorizationContext) => InstanceAuthorizerDecision;

export type InstanceManagerOptions = Readonly<{
  allowedBounds: Box;
  dimension?: string;
  heightRange?: Readonly<{ min: number; max: number }>;
  protectedAreas?: readonly Box[];
  permissions?: Partial<Record<InstancePermission, boolean>>;
  authorize?: InstanceAuthorizer;
  store?: InstanceStoreOptions;
  limits?: Partial<OperationLimits>;
  maxSnapshotCells?: number;
  maxClearCells?: number;
  maxIdLength?: number;
  maxMetadataBytes?: number;
  maxStatsBytes?: number;
  maxBatchesPerInstance?: number;
  checkpointEveryCells?: number;
  /** Maximum retained zero-cell terminal summaries (oldest evicted first). */
  maxTerminalRecords?: number;
  /** Terminal summary expiry age in host ticks (applied on mutation/load/read). */
  terminalRetentionTicks?: number;
  allowUnverifiedOwnership?: boolean;
  allowUnknownOwnership?: boolean;
  requirePriorBaseline?: boolean;
  recoverInterrupted?: boolean;
}>;

export type BatchWrite = Readonly<{
  /** World-space half-open box; must be covered by the plan with the same state. */
  box: Box;
  state: BlockState;
  outcome: WriteOutcome;
}>;

export type BatchVerificationPatch = Readonly<{
  requested?: VerificationMode;
  applied?: AppliedVerificationMode;
  checkedCells?: number;
  failedCells?: number;
}>;

export type RecordBatchRequest = Readonly<{
  index: number;
  digest?: string;
  writes: readonly BatchWrite[];
  verification?: BatchVerificationPatch;
}>;

export type InstanceBuildRequest = Readonly<{
  id: string;
  taskId?: string;
  plan: BlockPlacementPlan;
  /** World coordinate corresponding to plan local (0,0,0), normally region.min. */
  origin: Vec3;
  dimension?: string;
  planDigest?: string;
  source?: unknown;
  metadata?: unknown;
  verification?: VerificationMode;
  snapshot?: boolean;
  plannedBatches?: readonly Readonly<{ index: number; digest?: string; cells?: number }>[];
  overwrite?: Readonly<{ confirmed: boolean; instanceIds?: readonly string[] }>;
  authorizationContext?: unknown;
}>;

export type CompleteBuildOptions = Readonly<{
  verification?: BatchVerificationPatch;
  stats?: unknown;
}>;

export type FailBuildOptions = Readonly<{
  code?: string;
  reason: string;
  stats?: unknown;
  verification?: BatchVerificationPatch;
}>;

export type InstanceBatchSummary = Readonly<{
  index: number;
  digest: string;
  planned: boolean;
  recorded: boolean;
  outcome?: WriteOutcome | 'mixed';
  cells: number;
  confirmedCells: number;
  unverifiedCells: number;
  unknownCells: number;
  verification?: Readonly<{
    applied?: AppliedVerificationMode;
    checkedCells?: number;
    failedCells?: number;
  }>;
}>;

export type InstanceSnapshotSummary = Readonly<{
  requested: boolean;
  state: 'none' | 'capturing' | 'complete' | 'incomplete';
  cells: number;
  unsupportedCells?: number;
  reason?: string;
}>;

export type InstanceSummary = Readonly<{
  id: string;
  taskId: string;
  status: PersistedInstance['status'];
  planDigest: string;
  dimension: string;
  origin: Vec3;
  size: Vec3;
  bounds: Box | null;
  verification: Readonly<{
    requested: VerificationMode;
    applied?: AppliedVerificationMode;
    checkedCells?: number;
    failedCells?: number;
  }>;
  createdAtTick: number;
  updatedAtTick: number;
  completedAtTick?: number;
  createdAtMs?: number;
  snapshot: InstanceSnapshotSummary;
  baseline: Readonly<{ state: 'none' | 'capturing' | 'complete' | 'incomplete'; sameCells: number; reason?: string }>;
  storage?: Readonly<{ recordBytes: number; totalBytes: number; maxTotalBytes: number }>;
  recorded: RecordedCellCounts;
  batches: readonly InstanceBatchSummary[];
  stopReason?: Readonly<{ code: string; reason: string }>;
  lastOperation?: OperationSummary;
  metadata?: JsonValue;
  source?: JsonValue;
  stats?: JsonValue;
}>;

export interface BuildSession {
  readonly id: string;
  readonly closed: boolean;
  readonly summary: InstanceSummary;
  recordBatch(request: RecordBatchRequest): InstanceBatchSummary;
  complete(options?: CompleteBuildOptions): InstanceSummary;
  fail(options: FailBuildOptions): InstanceSummary;
  cancel(reason?: string): InstanceSummary;
}

export type DemolishOptions = Readonly<{
  replacement?: BlockState;
  authorizationContext?: unknown;
}>;

export type RestoreOptions = Readonly<{
  authorizationContext?: unknown;
}>;

export type ClearOptions = Readonly<{
  box: Box;
  authorizationContext?: unknown;
}>;

export type ForceClearOptions = Readonly<{
  authorizationContext?: unknown;
}>;

export type InstanceLoadDiagnostic = Readonly<{
  key: string;
  id?: string;
  reason: string;
}>;

export interface InstanceManager {
  readonly dimension: string;
  readonly store: InstanceStore;
  loadDiagnostics(): readonly InstanceLoadDiagnostic[];
  getInstance(id: string): InstanceSummary | undefined;
  listInstances(): readonly InstanceSummary[];
  beginBuild(request: InstanceBuildRequest): BuildSession;
  captureSnapshot(id: string): InstanceOperation<SnapshotOperationResult>;
  captureBaseline(id: string): InstanceOperation<BaselineOperationResult>;
  demolish(id: string, options?: DemolishOptions): InstanceOperation<ModifyOperationResult>;
  restore(id: string, options?: RestoreOptions): InstanceOperation<ModifyOperationResult>;
  clear(options: ClearOptions): InstanceOperation<ClearOperationResult>;
  forceClear(id: string, options?: ForceClearOptions): InstanceOperation<ForceClearResult>;
  findOverlappingInstanceIds(box: Box, excludeId?: string): readonly string[];
  forgetInstance(id: string): void;
  cancelActiveOperations(): void;
}

type SessionState = {
  id: string;
  prepared: PreparedPlan;
  record: PersistedInstance;
  closed: boolean;
  reservedBytes: number;
  encodedBytes: number;
  snapshotReserved: boolean;
  overwriteIds: readonly string[];
  planIndex?: PlanFillIndex;
  entryBuckets: Map<string, number[]>;
};

const RECORD_INDEX_CELL = 16;

function forEachRecordBucket(box: Box, visit: (key: string) => void): void {
  const x0 = Math.floor(box.min[0] / RECORD_INDEX_CELL);
  const x1 = Math.floor((box.max[0] - 1) / RECORD_INDEX_CELL);
  const y0 = Math.floor(box.min[1] / RECORD_INDEX_CELL);
  const y1 = Math.floor((box.max[1] - 1) / RECORD_INDEX_CELL);
  const z0 = Math.floor(box.min[2] / RECORD_INDEX_CELL);
  const z1 = Math.floor((box.max[2] - 1) / RECORD_INDEX_CELL);
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++) visit(`${x},${y},${z}`);
}

function entryBox(entry: PersistedInstance['entries'][number]): Box {
  return {
    min: [entry[0], entry[1], entry[2]],
    max: [entry[3], entry[4], entry[5]],
  };
}

function insertEntryIntoBuckets(
  buckets: Map<string, number[]>,
  index: number,
  box: Box,
): void {
  forEachRecordBucket(box, (key) => {
    let list = buckets.get(key);
    if (!list) buckets.set(key, (list = []));
    list.push(index);
  });
}

function entryBucketsOverlap(
  buckets: Map<string, number[]>,
  entries: readonly PersistedInstance['entries'][number][],
  box: Box,
): boolean {
  let overlapped = false;
  forEachRecordBucket(box, (key) => {
    if (overlapped) return;
    const list = buckets.get(key);
    if (!list) return;
    for (const index of list) {
      const candidate = entries[index]!;
      if (boxesIntersect(entryBox(candidate), box)) {
        overlapped = true;
        return;
      }
    }
  });
  return overlapped;
}

const DEFAULT_VERIFICATION: VerificationMode = 'full';
const DEFAULT_LIMITS: OperationLimits = Object.freeze({
  maxReadsPerTick: 256,
  maxWritesPerTick: 256,
  maxWriteCallsPerTick: 32,
});
const DEFAULT_PERMISSIONS: Readonly<Record<InstancePermission, boolean>> = Object.freeze({
  build: true,
  overwrite: false,
  demolish: true,
  restore: true,
  clear: false,
});
const MAX_PLAN_CELLS = 2_000_000;
const DEFAULT_MAX_TERMINAL_RECORDS = 32;
const DEFAULT_TERMINAL_RETENTION_TICKS = 6000;

function canonicalWritesDigest(
  writes: readonly {
    box: readonly [number, number, number, number, number, number];
    stateKey: string;
    outcome: WriteOutcome;
  }[],
): string {
  const parts: string[] = [];
  for (const write of writes) {
    const box = write.box;
    parts.push(
      `{"box":[${box[0]},${box[1]},${box[2]},${box[3]},${box[4]},${box[5]}],"outcome":${JSON.stringify(write.outcome)},"state":${JSON.stringify(write.stateKey)}}`,
    );
  }
  return digestValue(`[${parts.join(',')}]`);
}

function validateId(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength)
    throw instanceError('INVALID', `Instance id must be a non-empty string of at most ${maxLength} characters`);
  if (!/^[A-Za-z0-9._:-]+$/.test(value))
    throw instanceError('INVALID', 'Instance id contains invalid characters');
  return value;
}

function validateVerificationMode(value: unknown, label: string): VerificationMode {
  if (value === 'full' || value === 'sample' || value === 'auto' || value === 'none') return value;
  throw instanceError('INVALID', `${label} must be one of full, sample, auto or none`);
}

function validateAppliedMode(value: unknown, label: string): AppliedVerificationMode {
  if (value === 'full' || value === 'sample' || value === 'none') return value;
  throw instanceError('INVALID', `${label} must be one of full, sample or none`);
}

function validateNonNegativeInt(value: unknown, label: string): number {
  if (!isSafeInteger(value) || value < 0)
    throw instanceError('INVALID', `${label} must be a non-negative safe integer`);
  return value;
}

function validateDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128)
    throw instanceError('INVALID', `${label} must be a non-empty string of at most 128 characters`);
  return value;
}

function recordSummary(
  record: PersistedInstance,
  storage?: Readonly<{ recordBytes: number; totalBytes: number; maxTotalBytes: number }>,
): InstanceSummary {
  const recorded = countRecordedCells(record);
  const planned = new Map<number, PersistedPlannedBatch>();
  for (const entry of record.planned ?? []) planned.set(entry.i, entry);
  const actual = new Map<number, PersistedBatch>();
  for (const entry of record.batches ?? []) actual.set(entry.i, entry);
  const indices = [...new Set([...planned.keys(), ...actual.keys()])].sort((a, b) => a - b);
  const batches: InstanceBatchSummary[] = indices.map((index) => {
    const plannedEntry = planned.get(index);
    const actualEntry = actual.get(index);
    const base: InstanceBatchSummary = {
      index,
      digest: actualEntry?.d ?? plannedEntry?.d ?? '',
      planned: plannedEntry !== undefined,
      recorded: actualEntry !== undefined,
      cells: actualEntry?.c ?? 0,
      confirmedCells: actualEntry?.k ?? 0,
      unverifiedCells: actualEntry?.u ?? 0,
      unknownCells: actualEntry?.x ?? 0,
      ...(actualEntry?.o ? { outcome: actualEntry.o } : {}),
    };
    if (actualEntry && (actualEntry.a || actualEntry.vc !== undefined || actualEntry.vf !== undefined)) {
      return {
        ...base,
        verification: {
          ...(actualEntry.a ? { applied: actualEntry.a } : {}),
          ...(actualEntry.vc !== undefined ? { checkedCells: actualEntry.vc } : {}),
          ...(actualEntry.vf !== undefined ? { failedCells: actualEntry.vf } : {}),
        },
      };
    }
    return base;
  });
  let snapshotCells = 0;
  for (const entry of record.snapshot.entries) {
    const box: Box = {
      min: [entry[0], entry[1], entry[2]],
      max: [entry[3], entry[4], entry[5]],
    };
    snapshotCells += boxVolume(box);
  }
  let baselineSameCells = 0;
  for (const entry of record.baseline?.same ?? []) {
    const box: Box = {
      min: [entry[0], entry[1], entry[2]],
      max: [entry[3], entry[4], entry[5]],
    };
    baselineSameCells += boxVolume(box);
  }
  return {
    id: record.id,
    taskId: record.taskId,
    status: record.status,
    planDigest: record.digest,
    dimension: record.dimension,
    origin: [record.origin[0], record.origin[1], record.origin[2]],
    size: [record.size[0], record.size[1], record.size[2]],
    bounds: record.bounds ? cloneBox(record.bounds) : null,
    verification: {
      requested: record.vmode,
      ...(record.vapplied ? { applied: record.vapplied } : {}),
      ...(record.vchecked !== undefined ? { checkedCells: record.vchecked } : {}),
      ...(record.vfailed !== undefined ? { failedCells: record.vfailed } : {}),
    },
    createdAtTick: record.created,
    updatedAtTick: record.updated,
    ...(record.finished !== undefined ? { completedAtTick: record.finished } : {}),
    ...(record.createdMs !== undefined ? { createdAtMs: record.createdMs } : {}),
    snapshot: {
      requested: record.snapshot.requested,
      state: record.snapshot.state,
      cells: snapshotCells,
      ...(record.snapshot.unsupportedCells !== undefined
        ? { unsupportedCells: record.snapshot.unsupportedCells }
        : {}),
      ...(record.snapshot.reason ? { reason: record.snapshot.reason } : {}),
    },
    baseline: {
      state: record.baseline?.state ?? 'none',
      sameCells: baselineSameCells,
      ...(record.baseline?.reason ? { reason: record.baseline.reason } : {}),
    },
    ...(storage ? { storage } : {}),
    recorded,
    batches,
    ...(record.stop ? { stopReason: { ...record.stop } } : {}),
    ...(record.lastOp ? { lastOperation: { ...record.lastOp } } : {}),
    ...(record.meta !== undefined ? { metadata: record.meta } : {}),
    ...(record.source !== undefined ? { source: record.source } : {}),
    ...(record.stats !== undefined ? { stats: record.stats } : {}),
  };
}

function maxCoordinateChars(prepared: PreparedPlan): { digits: number; paletteDigits: number } {
  const values = [
    prepared.origin[0],
    prepared.origin[1],
    prepared.origin[2],
    prepared.origin[0] + prepared.size[0],
    prepared.origin[1] + prepared.size[1],
    prepared.origin[2] + prepared.size[2],
  ];
  let digits = 1;
  for (const value of values) digits = Math.max(digits, String(Math.abs(value) + 1).length + (value < 0 ? 1 : 0));
  const paletteDigits = Math.max(1, String(prepared.palette.length + 32).length);
  return { digits, paletteDigits };
}

function estimateExtraReservation(
  prepared: PreparedPlan,
  plannedBatches: readonly PersistedPlannedBatch[],
  snapshot: boolean,
): number {
  const { digits, paletteDigits } = maxCoordinateChars(prepared);
  const writeBoxes =
    prepared.cells === 0
      ? 0
      : Math.max(
          prepared.fills.length,
          Math.min(prepared.cells, prepared.fills.length + Math.ceil(prepared.cells / 64) + plannedBatches.length),
        );
  const writeEntryChars = 10 + 6 * (digits + 2) + paletteDigits;
  let estimate = writeBoxes * (writeEntryChars + 1);
  if (prepared.cells > 0) {
    if (snapshot) {
      const snapshotBoxes = Math.max(
        1,
        Math.min(prepared.cells, Math.ceil(prepared.cells / 16) + Math.ceil(prepared.cells / 64) + 16),
      );
      const snapshotEntryChars = 9 + 6 * (digits + 2) + paletteDigits;
      estimate += snapshotBoxes * (snapshotEntryChars + 1) + 24_000;
    } else {
      const baselineBoxes = Math.max(
        1,
        Math.min(prepared.cells, Math.ceil(prepared.cells / 16) + 16),
      );
      const baselineEntryChars = 8 + 6 * (digits + 2);
      estimate += baselineBoxes * (baselineEntryChars + 1) + 512;
    }
  }
  const batchEntries = Math.max(plannedBatches.length, plannedBatches.length + 64);
  estimate += batchEntries * 96 + 512;
  return estimate;
}

export function createInstanceManager(
  host: InstanceManagerHost,
  options: InstanceManagerOptions,
): InstanceManager {
  if (!host || typeof host !== 'object') throw instanceError('INVALID', 'Instance host is required');
  if (!host.kv || typeof host.kv.get !== 'function') throw instanceError('INVALID', 'Instance host.kv is required');
  if (!host.world || typeof host.world.readBlock !== 'function' || typeof host.world.writeBox !== 'function')
    throw instanceError('INVALID', 'Instance host.world is required');
  if (typeof host.schedule !== 'function' || typeof host.currentTick !== 'function')
    throw instanceError('INVALID', 'Instance host scheduling is required');
  if (!options || typeof options !== 'object') throw instanceError('INVALID', 'Instance manager options are required');
  const allowedBounds = validateBoxShape(options.allowedBounds, 'allowedBounds');
  const dimension = options.dimension ?? 'overworld';
  if (typeof dimension !== 'string' || dimension.length === 0)
    throw instanceError('INVALID', 'dimension must be a non-empty string');
  let height: Readonly<{ min: number; max: number }> | undefined;
  if (options.heightRange) {
    if (!isPlainObject(options.heightRange) || !isSafeInteger(options.heightRange.min) || !isSafeInteger(options.heightRange.max) || options.heightRange.min >= options.heightRange.max)
      throw instanceError('INVALID', 'heightRange must be a non-empty integer range');
    height = Object.freeze({ min: options.heightRange.min, max: options.heightRange.max });
  }
  const protectedAreas = (options.protectedAreas ?? []).map((area, index) =>
    validateBoxShape(area, `protectedAreas[${index}]`),
  );
  const limits: OperationLimits = Object.freeze({
    maxReadsPerTick: validatePositive(options.limits?.maxReadsPerTick, DEFAULT_LIMITS.maxReadsPerTick, 'limits.maxReadsPerTick'),
    maxWritesPerTick: validatePositive(options.limits?.maxWritesPerTick, DEFAULT_LIMITS.maxWritesPerTick, 'limits.maxWritesPerTick'),
    maxWriteCallsPerTick: validatePositive(
      options.limits?.maxWriteCallsPerTick,
      DEFAULT_LIMITS.maxWriteCallsPerTick,
      'limits.maxWriteCallsPerTick',
    ),
    ...(options.limits?.maxClearCellsPerTick !== undefined
      ? {
          maxClearCellsPerTick: validatePositive(
            options.limits.maxClearCellsPerTick,
            DEFAULT_LIMITS.maxClearCellsPerTick ?? 32_768,
            'limits.maxClearCellsPerTick',
          ),
        }
      : {}),
  });
  const maxSnapshotCells = validatePositive(options.maxSnapshotCells, 100_000, 'maxSnapshotCells');
  const maxClearCells = validatePositive(options.maxClearCells, MAX_PLAN_CELLS, 'maxClearCells');
  const maxIdLength = validatePositive(options.maxIdLength, 64, 'maxIdLength');
  const maxMetadataBytes = validatePositive(options.maxMetadataBytes, 2048, 'maxMetadataBytes');
  const maxStatsBytes = validatePositive(options.maxStatsBytes, 8192, 'maxStatsBytes');
  const maxBatchesPerInstance = validatePositive(options.maxBatchesPerInstance, 2048, 'maxBatchesPerInstance');
  const checkpointEveryCells = validateNonNegativeInt(
    options.checkpointEveryCells ?? 1024,
    'checkpointEveryCells',
  );
  const maxTerminalRecords = validatePositive(
    options.maxTerminalRecords,
    DEFAULT_MAX_TERMINAL_RECORDS,
    'maxTerminalRecords',
  );
  const terminalRetentionTicks = validateNonNegativeInt(
    options.terminalRetentionTicks ?? DEFAULT_TERMINAL_RETENTION_TICKS,
    'terminalRetentionTicks',
  );
  const allowUnverifiedOwnership = options.allowUnverifiedOwnership === true;
  const allowUnknownOwnership = options.allowUnknownOwnership === true;
  const requirePriorBaseline = options.requirePriorBaseline === true;
  const permissions: Record<InstancePermission, boolean> = {
    ...DEFAULT_PERMISSIONS,
    ...(options.permissions ?? {}),
  };
  const authorizer = options.authorize;

  const store = new InstanceStore(host.kv, options.store);
  const records = new Map<string, PersistedInstance>();
  const activeSessions = new Map<string, SessionState>();
  const activeInstanceOps = new Map<string, InstanceOperation>();
  const activeOperationBounds = new Map<InstanceOperation, Box>();
  const allOperations = new Set<InstanceOperation>();
  const diagnostics: InstanceLoadDiagnostic[] = [];
  const resolvedStateCache = new Map<string, BlockState>();
  const stateKeyCache = new WeakMap<BlockState, string>();
  const baselineLookupCache = new WeakMap<object, ReturnType<typeof buildBaselineLookup>>();
  const snapshotLookupCache = new WeakMap<object, ReturnType<typeof buildSnapshotLookup>>();

  function resolvedStateKey(state: BlockState): string {
    let key = stateKeyCache.get(state);
    if (key === undefined) {
      key = stateKey(state);
      stateKeyCache.set(state, key);
    }
    return key;
  }

  function logWarning(message: string): void {
    host.log?.('warn', `[BEWright] ${message}`);
  }

  function commitLiveDelta(
    record: PersistedInstance,
    deltas: readonly PersistedDelta[],
    updated?: number,
  ): void {
    let savedBytes: number;
    try {
      savedBytes = store.appendDelta(record.id, deltas, updated ?? record.updated);
      for (const delta of deltas) applyPersistedDelta(record, delta);
    } catch (error) {
      if (
        error instanceof InstanceError &&
        error.code === 'BUSY' &&
        error.reason.includes('legacy storage')
      ) {
        // A failed legacy migration on load can leave a v1 root. Fall back to
        // one compact v2 save without mutating the live record before commit.
        const next = cloneInstance(record);
        for (const delta of deltas) applyPersistedDelta(next, delta);
        const compact = compactCompletedRecord(next);
        savedBytes = store.save(compact);
        replaceRecordContents(record, compact);
      } else {
        throw error;
      }
    }
    const session = activeSessions.get(record.id);
    if (session) session.encodedBytes = savedBytes;
  }

  function cloneRuntime(): OperationRuntime {
    return {
      host,
      limits,
      allowedBounds,
      ...(height ? { heightRange: height } : {}),
      protectedAreas,
      checkpointEveryCells,
      allowUnverifiedOwnership,
      allowUnknownOwnership,
      requirePriorBaseline,
      saveRecord(record) {
        const savedBytes = store.save(record);
        const session = activeSessions.get(record.id);
        if (session) session.encodedBytes = savedBytes;
      },
      appendRecordDelta(record, deltas, updated) {
        commitLiveDelta(record, deltas, updated);
      },
      appendStoredDelta(record, deltas, updated) {
        const savedBytes = store.appendDelta(record.id, deltas, updated ?? record.updated);
        const session = activeSessions.get(record.id);
        if (session) session.encodedBytes = savedBytes;
      },
      cloneRecord: cloneInstance,
    };
  }

  function checkPermission(
    permission: InstancePermission,
    details: {
      bounds: Box;
      instanceId?: string;
      overwriteIds?: readonly string[];
      authorizationContext?: unknown;
    },
  ): void {
    if (!permissions[permission]) throw instanceError('FORBIDDEN', `Permission denied: ${permission}`);
    if (!authorizer) return;
    const context: InstanceAuthorizationContext = {
      permission,
      dimension,
      bounds: cloneBox(details.bounds),
      ...(details.instanceId !== undefined ? { instanceId: details.instanceId } : {}),
      ...(details.overwriteIds !== undefined ? { overwriteIds: details.overwriteIds } : {}),
      ...(details.authorizationContext !== undefined
        ? { authorizationContext: details.authorizationContext }
        : {}),
    };
    let decision: InstanceAuthorizerDecision;
    try {
      decision = authorizer(context);
    } catch (error) {
      if (error instanceof InstanceError) throw error;
      throw instanceError('FORBIDDEN', `Authorization failed: ${errorMessage(error)}`);
    }
    if (decision === true) return;
    if (isPlainObject(decision) && decision.ok === true) return;
    const reason =
      typeof decision === 'object' && decision && typeof (decision as { reason?: unknown }).reason === 'string'
        ? (decision as { reason: string }).reason
        : typeof decision === 'string'
          ? decision
          : `Permission denied: ${permission}`;
    throw instanceError('FORBIDDEN', reason);
  }

  function summarizeRecord(record: PersistedInstance): InstanceSummary {
    return recordSummary(record, {
      recordBytes: store.recordBytes(record.id) ?? store.estimateRecordStorage(record.id, record),
      totalBytes: store.usedBytes(),
      maxTotalBytes: store.maxTotalBytes(),
    });
  }

  function ensureHealthy(): void {
    if (diagnostics.length === 0) return;
    throw instanceError(
      'BUSY',
      `Instance storage contains ${diagnostics.length} corrupted record(s); refusing mutating operations`,
    );
  }

  function validateStateForWrite(state: BlockState, label: string): BlockState {
    const canonical = canonicalState(state);
    if (host.world.validateState) {
      try {
        host.world.validateState(canonical);
      } catch (error) {
        if (error instanceof InstanceError) throw error;
        throw instanceError('INVALID', `${label} rejected: ${errorMessage(error)}`);
      }
    }
    return canonical;
  }

  function resolveWriteState(state: BlockState, label: string): BlockState {
    const canonical = canonicalState(state);
    if (!host.world.resolveState) return canonical;
    const key = stateKey(canonical);
    const cached = resolvedStateCache.get(key);
    if (cached) return cached;
    try {
      const resolved = canonicalState(host.world.resolveState(canonical));
      resolvedStateCache.set(key, resolved);
      return resolved;
    } catch (error) {
      if (error instanceof InstanceError) throw error;
      throw instanceError('INVALID', `${label} could not be resolved: ${errorMessage(error)}`);
    }
  }

  function normalizePreparedPlan(prepared: PreparedPlan): PreparedPlan {
    if (!host.world.resolveState) return prepared;
    const palette: BlockState[] = [];
    const paletteKeys: string[] = [];
    for (let index = 0; index < prepared.palette.length; index++) {
      const resolved = resolveWriteState(prepared.palette[index]!, `plan palette[${index}]`);
      palette.push(resolved);
      paletteKeys.push(stateKey(resolved));
    }
    return {
      ...prepared,
      palette,
      paletteKeys,
      fills: prepared.fills.map((fill) => ({
        ...fill,
        state: palette[fill.paletteIndex]!,
        stateKey: paletteKeys[fill.paletteIndex]!,
      })),
    };
  }

  function boxWithinAllowed(box: Box): boolean {
    if (!boxInside(box, allowedBounds)) return false;
    if (height && (box.min[1] < height.min || box.max[1] > height.max)) return false;
    return true;
  }

  function boxHitsProtected(box: Box): boolean {
    return protectedAreas.some((area) => boxesIntersect(area, box));
  }

  function totalActiveReservedExtra(): number {
    let total = 0;
    for (const session of activeSessions.values()) {
      total += Math.max(0, session.reservedBytes - session.encodedBytes);
    }
    return total;
  }

  function operationIsLive(operation: InstanceOperation): boolean {
    const phase = operation.progress.phase;
    return phase === 'pending' || phase === 'running';
  }

  function trackOperation<T extends InstanceOperationResult>(
    operation: InstanceOperation<T>,
    instanceId?: string,
    bounds?: Box,
  ): void {
    allOperations.add(operation);
    if (instanceId) activeInstanceOps.set(instanceId, operation);
    if (bounds) activeOperationBounds.set(operation, cloneBox(bounds));
    const cleanup = () => {
      allOperations.delete(operation);
      activeOperationBounds.delete(operation);
      if (instanceId && activeInstanceOps.get(instanceId) === operation) activeInstanceOps.delete(instanceId);
      pruneTerminalRecords();
    };
    void operation.done.then(cleanup, cleanup);
  }

  function hasLiveOperation(id: string): boolean {
    const operation = activeInstanceOps.get(id);
    if (!operation) return false;
    return operationIsLive(operation);
  }

  function terminalActivityTick(record: PersistedInstance): number {
    const candidates = [
      record.updated,
      ...(record.finished !== undefined ? [record.finished] : []),
      ...(record.lastOp?.endedTick !== undefined ? [record.lastOp.endedTick] : []),
    ].filter((value) => Number.isSafeInteger(value));
    return candidates.length > 0 ? Math.max(...candidates) : 0;
  }

  function isReclaimableTerminalRecord(id: string, record: PersistedInstance): boolean {
    if (record.entries.length !== 0) return false;
    if (record.status === 'building' || record.status === 'demolishing' || record.status === 'restoring')
      return false;
    if (activeSessions.has(id)) return false;
    if (activeInstanceOps.has(id)) return false;
    return true;
  }

  /**
   * Enforce count/age bounds on zero-cell terminal summaries only. Active
   * sessions/operations, partial records with owned cells, snapshots and
   * complete records with ownership are never candidates, preserving retry,
   * precise demolish/restore and idempotent-window safety.
   */
  function pruneTerminalRecords(): string[] {
    if (records.size === 0) return [];
    const now = host.currentTick();
    const candidates: Array<{ id: string; record: PersistedInstance; tick: number; created: number }> = [];
    for (const [id, record] of records) {
      if (!isReclaimableTerminalRecord(id, record)) continue;
      candidates.push({ id, record, tick: terminalActivityTick(record), created: record.created });
    }
    if (candidates.length === 0) return [];
    candidates.sort(
      (a, b) =>
        a.tick - b.tick ||
        a.created - b.created ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const removeIds = new Set<string>();
    if (terminalRetentionTicks > 0) {
      for (const candidate of candidates) {
        if (
          candidate.tick <= now &&
          now - candidate.tick >= terminalRetentionTicks
        )
          removeIds.add(candidate.id);
      }
    }
    const survivors = candidates.filter((candidate) => !removeIds.has(candidate.id));
    while (survivors.length > maxTerminalRecords) {
      const oldest = survivors.shift();
      if (!oldest) break;
      removeIds.add(oldest.id);
    }
    const removed: string[] = [];
    for (const id of [...removeIds]) {
      try {
        store.remove(id);
        records.delete(id);
        removed.push(id);
      } catch (error) {
        logWarning(`Failed to prune terminal instance ${id}: ${errorMessage(error)}`);
      }
    }
    return removed;
  }

  function findOverlappingInstanceIds(box: Box, excludeId?: string): string[] {
    const boxShape = validateBoxShape(box, 'box');
    const ids: string[] = [];
    for (const [id, record] of records) {
      if (id === excludeId || record.entries.length === 0) continue;
      if (overlapWithRecord(record, boxShape).boxes.length > 0) ids.push(id);
    }
    return ids.sort();
  }

  function findActiveOperationConflict(box: Box): boolean {
    for (const [operation, bounds] of activeOperationBounds) {
      if (!operationIsLive(operation)) continue;
      if (boxesIntersect(bounds, box)) return true;
    }
    return false;
  }

  function validateBatchVerification(patch: unknown, label: string): BatchVerificationPatch | undefined {
    if (patch === undefined) return undefined;
    if (!isPlainObject(patch)) throw instanceError('INVALID', `${label} must be an object`);
    const allowed = new Set(['requested', 'applied', 'checkedCells', 'failedCells']);
    for (const key of Object.keys(patch))
      if (!allowed.has(key)) throw instanceError('INVALID', `Unknown ${label} field: ${key}`);
    const result: {
      requested?: VerificationMode;
      applied?: AppliedVerificationMode;
      checkedCells?: number;
      failedCells?: number;
    } = {};
    if (patch.requested !== undefined) result.requested = validateVerificationMode(patch.requested, `${label}.requested`);
    if (patch.applied !== undefined) result.applied = validateAppliedMode(patch.applied, `${label}.applied`);
    if (patch.checkedCells !== undefined)
      result.checkedCells = validateNonNegativeInt(patch.checkedCells, `${label}.checkedCells`);
    if (patch.failedCells !== undefined)
      result.failedCells = validateNonNegativeInt(patch.failedCells, `${label}.failedCells`);
    return result;
  }

  function applyVerificationPatch(record: PersistedInstance, patch: BatchVerificationPatch | undefined): void {
    if (!patch) return;
    if (patch.requested !== undefined) record.vmode = patch.requested;
    if (patch.applied !== undefined) record.vapplied = patch.applied;
    if (patch.checkedCells !== undefined) record.vchecked = patch.checkedCells;
    if (patch.failedCells !== undefined) record.vfailed = patch.failedCells;
  }

  function findOverwriteConflicts(
    targetBoxes: readonly Box[],
    excludeId: string,
  ): {
    instanceIds: string[];
    activeIds: string[];
    sampleOverlaps: Array<{ instanceId: string; box: Box }>;
  } {
    const conflictIds = new Set<string>();
    const activeIds = new Set<string>();
    const samples: Array<{ instanceId: string; box: Box }> = [];
    let targetBounds: Box | undefined;
    for (const target of targetBoxes) {
      if (!targetBounds) {
        targetBounds = { min: [...target.min], max: [...target.max] };
      } else {
        for (let axis = 0; axis < 3; axis++) {
          if (target.min[axis]! < targetBounds.min[axis]!) targetBounds.min[axis] = target.min[axis]!;
          if (target.max[axis]! > targetBounds.max[axis]!) targetBounds.max[axis] = target.max[axis]!;
        }
      }
    }
    for (const [id, record] of records) {
      if (id === excludeId) continue;
      if (!targetBounds) continue;
      const bounds = recordedBounds(record);
      if (!bounds || !boxesIntersect(bounds, targetBounds)) continue;
      let overlapped = false;
      for (const entry of record.entries) {
        const entryBox: Box = {
          min: [entry[0], entry[1], entry[2]],
          max: [entry[3], entry[4], entry[5]],
        };
        for (const target of targetBoxes) {
          if (!boxesIntersect(entryBox, target)) continue;
          overlapped = true;
          if (samples.length < 8) {
            const overlap = intersectBoxes(entryBox, target);
            if (overlap) samples.push({ instanceId: id, box: overlap });
          }
          break;
        }
        if (overlapped) break;
      }
      if (overlapped) conflictIds.add(id);
    }
    for (const session of activeSessions.values()) {
      if (session.id === excludeId || session.closed) continue;
      if (!targetBounds) continue;
      if (!session.prepared.bounds || !boxesIntersect(session.prepared.bounds, targetBounds)) continue;
      let overlapped = false;
      for (const fill of session.prepared.fills) {
        for (const target of targetBoxes) {
          if (boxesIntersect(fill.box, target)) {
            overlapped = true;
            break;
          }
        }
        if (overlapped) break;
      }
      if (overlapped) {
        conflictIds.add(session.id);
        activeIds.add(session.id);
      }
    }
    return { instanceIds: [...conflictIds].sort(), activeIds: [...activeIds].sort(), sampleOverlaps: samples };
  }

  function beginBuild(request: InstanceBuildRequest): BuildSession {
    ensureHealthy();
    pruneTerminalRecords();
    if (!isPlainObject(request)) throw instanceError('INVALID', 'beginBuild request must be an object');
    const id = validateId(request.id, maxIdLength);
    const requestDimension = request.dimension ?? dimension;
    if (requestDimension !== dimension)
      throw instanceError('FORBIDDEN', `Only the ${dimension} dimension is allowed`);
    const taskId = request.taskId === undefined ? id : request.taskId;
    if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 128)
      throw instanceError('INVALID', 'taskId must be a non-empty string of at most 128 characters');
    if (records.has(id) || activeSessions.has(id))
      throw instanceError('CONFLICT', `Instance id already exists: ${id}`);
    let prepared = preparePlan(request.plan, request.origin, {
      computeDigest: request.planDigest === undefined,
    });
    for (let index = 0; index < prepared.palette.length; index++) {
      validateStateForWrite(prepared.palette[index]!, `plan palette[${index}]`);
    }
    prepared = normalizePreparedPlan(prepared);
    if (prepared.bounds) {
      for (const fill of prepared.fills) {
        if (!boxWithinAllowed(fill.box))
          throw instanceError('FORBIDDEN', 'Plan writes are outside allowedBounds or heightRange');
        if (boxHitsProtected(fill.box))
          throw instanceError('FORBIDDEN', 'Plan writes intersect a protected area');
      }
    }
    const verification =
      request.verification === undefined
        ? DEFAULT_VERIFICATION
        : validateVerificationMode(request.verification, 'verification');
    const source = sanitizeJson(request.source, 'source', maxMetadataBytes);
    const metadata = sanitizeJson(request.metadata, 'metadata', maxMetadataBytes);
    const planDigest =
      request.planDigest === undefined ? prepared.digest : validateDigest(request.planDigest, 'planDigest');
    let plannedBatches: PersistedPlannedBatch[] | undefined;
    if (request.plannedBatches !== undefined) {
      if (!Array.isArray(request.plannedBatches))
        throw instanceError('INVALID', 'plannedBatches must be an array');
      if (request.plannedBatches.length > maxBatchesPerInstance)
        throw instanceError('INVALID', `plannedBatches exceeds ${maxBatchesPerInstance} entries`);
      const seen = new Set<number>();
      plannedBatches = [];
      for (let index = 0; index < request.plannedBatches.length; index++) {
        const raw = request.plannedBatches[index]!;
        if (!isPlainObject(raw)) throw instanceError('INVALID', `plannedBatches[${index}] must be an object`);
        const batchIndex = validateNonNegativeInt(raw.index, `plannedBatches[${index}].index`);
        if (seen.has(batchIndex))
          throw instanceError('INVALID', `Duplicate planned batch index: ${batchIndex}`);
        seen.add(batchIndex);
        const digest = raw.digest === undefined ? '' : validateDigest(raw.digest, `plannedBatches[${index}].digest`);
        const entry: PersistedPlannedBatch = { i: batchIndex, d: digest };
        if (raw.cells !== undefined) {
          const cells = validateNonNegativeInt(raw.cells, `plannedBatches[${index}].cells`);
          if (cells > prepared.cells)
            throw instanceError('INVALID', `plannedBatches[${index}].cells exceeds plan cells`);
          entry.c = cells;
        }
        plannedBatches.push(entry);
      }
    }
    const snapshotRequested = request.snapshot === true;
    if (snapshotRequested && prepared.cells > maxSnapshotCells)
      throw instanceError('INVALID', `Snapshot plan exceeds maxSnapshotCells (${maxSnapshotCells})`);

    const targetBoxes = prepared.fills.map((fill) => fill.box);
    const conflicts = findOverwriteConflicts(targetBoxes, id);
    let overwriteIds: string[] = [];
    if (conflicts.instanceIds.length > 0) {
      if (conflicts.activeIds.length > 0)
        throw instanceError(
          'CONFLICT',
          `Plan overlaps active build instance(s): ${conflicts.activeIds.join(', ')}`,
          { conflicts },
        );
      if (!request.overwrite || request.overwrite.confirmed !== true)
        throw instanceError('CONFLICT', `Plan overlaps existing instance(s): ${conflicts.instanceIds.join(', ')}`, {
          conflicts,
        });
      if (
        request.overwrite.instanceIds !== undefined &&
        conflicts.instanceIds.some((conflictId) => !request.overwrite!.instanceIds!.includes(conflictId))
      )
        throw instanceError('CONFLICT', 'Overwrite confirmation does not cover all conflicting instances', {
          conflicts,
        });
      checkPermission('overwrite', {
        bounds: prepared.bounds ?? prepared.regionBox,
        instanceId: id,
        overwriteIds: conflicts.instanceIds,
        authorizationContext: request.authorizationContext,
      });
      overwriteIds = conflicts.instanceIds;
    }
    checkPermission('build', {
      bounds: prepared.bounds ?? prepared.regionBox,
      instanceId: id,
      authorizationContext: request.authorizationContext,
    });

    const tick = host.currentTick();
    const now = host.now?.();
    const record: PersistedInstance = {
      v: 1,
      id,
      taskId,
      digest: planDigest,
      dimension,
      origin: [prepared.origin[0], prepared.origin[1], prepared.origin[2]],
      size: [prepared.size[0], prepared.size[1], prepared.size[2]],
      bounds: prepared.bounds ? cloneBox(prepared.bounds) : null,
      cells: prepared.cells,
      fills: prepared.fills.length,
      palette: prepared.palette.map((state) => {
        const entry: { n: string; s?: Record<string, string | number | boolean> } = { n: state.name };
        if (Object.keys(state.states ?? {}).length > 0) entry.s = { ...state.states };
        return entry;
      }),
      entries: [],
      snapshot: { requested: snapshotRequested, state: 'none', entries: [] },
      baseline: { state: 'none', same: [] },
      status: 'building',
      vmode: verification,
      created: tick,
      updated: tick,
      ...(typeof now === 'number' && Number.isFinite(now) ? { createdMs: Math.floor(now) } : {}),
      ...(metadata !== undefined ? { meta: metadata } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(plannedBatches !== undefined ? { planned: plannedBatches } : {}),
      resume: undefined,
    };
    const skeletonBytes = store.estimateRecordStorage(id, record);
    const reservation = skeletonBytes + estimateExtraReservation(prepared, plannedBatches ?? [], snapshotRequested);
    const projected = store.usedBytes() + totalActiveReservedExtra() + reservation;
    if (projected > store.maxTotalBytes())
      throw instanceError(
        'BUSY',
        `Instance storage capacity insufficient: projected ${projected} bytes exceeds ${store.maxTotalBytes()}`,
      );
    const encodedBytes = store.save(record);
    record.updated = tick;

    const sessionState: SessionState = {
      id,
      prepared,
      record,
      closed: false,
      reservedBytes: reservation,
      encodedBytes,
      snapshotReserved: snapshotRequested,
      overwriteIds,
      entryBuckets: new Map(),
    };
    activeSessions.set(id, sessionState);
    records.set(id, record);

    const session: BuildSession = {
      id,
      get closed() {
        return sessionState.closed;
      },
      get summary() {
        return summarizeRecord(sessionState.record);
      },
      recordBatch(batchRequest: RecordBatchRequest): InstanceBatchSummary {
        if (sessionState.closed)
          throw instanceError('CONFLICT', `Build session is closed: ${id}`);
        if (hasLiveOperation(id))
          throw instanceError('BUSY', `Instance has an active operation: ${id}`);
        if (!isPlainObject(batchRequest))
          throw instanceError('INVALID', 'recordBatch request must be an object');
        const batchIndex = validateNonNegativeInt(batchRequest.index, 'batch.index');
        if (!Array.isArray(batchRequest.writes))
          throw instanceError('INVALID', 'batch.writes must be an array');
        if (batchRequest.writes.length > 65_536)
          throw instanceError('INVALID', 'batch.writes is too large');
        const writes: Array<{ box: Box; state: BlockState; outcome: WriteOutcome; stateKey: string }> = [];
        const writeBuckets = new Map<string, number[]>();
        const planIndex = (sessionState.planIndex ??= buildPlanFillIndex(prepared));
        let batchCells = 0;
        for (let index = 0; index < batchRequest.writes.length; index++) {
          const raw = batchRequest.writes[index]!;
          if (!isPlainObject(raw)) throw instanceError('INVALID', `batch.writes[${index}] must be an object`);
          const box = validateBoxShape(raw.box, `batch.writes[${index}].box`);
          const state = resolveWriteState(raw.state as BlockState, `batch.writes[${index}].state`);
          if (raw.outcome !== 'confirmed' && raw.outcome !== 'unverified' && raw.outcome !== 'unknown')
            throw instanceError('INVALID', `batch.writes[${index}].outcome is invalid`);
          const key = resolvedStateKey(state);
          if (!planIndex.containsBoxWithState(box, key))
            throw instanceError(
              'INVALID',
              `batch.writes[${index}] is not covered by the plan with the expected block state`,
            );
          forEachRecordBucket(box, (bucketKey) => {
            const list = writeBuckets.get(bucketKey);
            if (!list) return;
            for (const prior of list) {
              if (boxesIntersect(writes[prior]!.box, box))
                throw instanceError('INVALID', 'batch.writes must not overlap each other');
            }
          });
          const writeIndex = writes.length;
          insertEntryIntoBuckets(writeBuckets, writeIndex, box);
          const volume = boxVolume(box);
          batchCells += volume;
          if (batchCells > prepared.cells)
            throw instanceError('INVALID', 'batch.writes exceeds plan cell count');
          writes.push({ box, state, outcome: raw.outcome, stateKey: key });
        }
        const verificationPatch = validateBatchVerification(batchRequest.verification, 'batch.verification');
        const canonicalWrites = writes
          .map((write) => ({
            box: [write.box.min[0], write.box.min[1], write.box.min[2], write.box.max[0], write.box.max[1], write.box.max[2]] as [
              number,
              number,
              number,
              number,
              number,
              number,
            ],
            stateKey: write.stateKey,
            outcome: write.outcome,
          }))
          .sort(
            (a, b) =>
              a.box[0]! - b.box[0]! ||
              a.box[1]! - b.box[1]! ||
              a.box[2]! - b.box[2]! ||
              a.box[3]! - b.box[3]! ||
              a.box[4]! - b.box[4]! ||
              a.box[5]! - b.box[5]! ||
              (a.stateKey < b.stateKey ? -1 : a.stateKey > b.stateKey ? 1 : 0) ||
              (a.outcome < b.outcome ? -1 : a.outcome > b.outcome ? 1 : 0),
          );
        const digest =
          batchRequest.digest === undefined
            ? canonicalWritesDigest(canonicalWrites)
            : validateDigest(batchRequest.digest, 'batch.digest');
        const record = sessionState.record;
        const existingBatch = record.batches?.find((batch) => batch.i === batchIndex);
        if (existingBatch) {
          if (existingBatch.d === digest) {
            const summary = summarizeRecord(record).batches.find((batch) => batch.index === batchIndex);
            if (summary) return summary;
          }
          throw instanceError('CONFLICT', `Batch index ${batchIndex} was already recorded with different content`);
        }
        const plannedBatch = record.planned?.find((batch) => batch.i === batchIndex);
        if (plannedBatch && plannedBatch.d && plannedBatch.d !== digest)
          throw instanceError('CONFLICT', `Batch ${batchIndex} digest does not match the planned manifest`);
        if ((record.batches?.length ?? 0) >= maxBatchesPerInstance)
          throw instanceError('INVALID', `Instance exceeds maxBatchesPerInstance (${maxBatchesPerInstance})`);
        for (const write of writes) {
          if (entryBucketsOverlap(sessionState.entryBuckets, record.entries, write.box))
            throw instanceError('CONFLICT', 'Recorded writes overlap previously recorded cells of this instance');
        }

        let confirmedCells = 0;
        let unverifiedCells = 0;
        let unknownCells = 0;
        for (const write of writes) {
          const volume = boxVolume(write.box);
          if (write.outcome === 'confirmed') confirmedCells += volume;
          else if (write.outcome === 'unverified') unverifiedCells += volume;
          else unknownCells += volume;
        }
        const outcome: WriteOutcome | 'mixed' =
          writes.length === 0
            ? 'confirmed'
            : confirmedCells > 0 && unverifiedCells === 0 && unknownCells === 0
              ? 'confirmed'
              : unknownCells > 0 && confirmedCells === 0 && unverifiedCells === 0
                ? 'unknown'
                : unverifiedCells > 0 && confirmedCells === 0 && unknownCells === 0
                  ? 'unverified'
                  : 'mixed';
        const batchEntry: PersistedBatch = {
          i: batchIndex,
          d: digest,
          c: batchCells,
          k: confirmedCells,
          u: unverifiedCells,
          x: unknownCells,
          o: outcome,
          ...(verificationPatch?.applied !== undefined ? { a: verificationPatch.applied } : {}),
          ...(verificationPatch?.checkedCells !== undefined ? { vc: verificationPatch.checkedCells } : {}),
          ...(verificationPatch?.failedCells !== undefined ? { vf: verificationPatch.failedCells } : {}),
        };

        const tick = host.currentTick();
        pruneTerminalRecords();
        const previousEntryCount = record.entries.length;
        // Plan palette additions and write entries without copying or
        // mutating historical boxes; only these new entries are serialized
        // into an incremental delta shard.
        const nextPalette = [...record.palette];
        const paletteRef = { palette: nextPalette };
        const newEntries: PersistedInstance['entries'] = [];
        for (const write of writes) {
          const paletteIndex = ensurePaletteIndex(paletteRef, write.state);
          newEntries.push([
            write.box.min[0],
            write.box.min[1],
            write.box.min[2],
            write.box.max[0],
            write.box.max[1],
            write.box.max[2],
            paletteIndex,
            outcomeToCode(write.outcome),
          ]);
        }
        const addedPalette = nextPalette.slice(record.palette.length);
        const deltas: PersistedDelta[] = [];
        if (addedPalette.length > 0) deltas.push({ t: 'palette', p: addedPalette });
        if (newEntries.length > 0) deltas.push({ t: 'writes', e: newEntries });
        deltas.push({ t: 'batch', b: batchEntry });
        deltas.push({
          t: 'fields',
          updated: tick,
          ...(verificationPatch?.requested !== undefined ? { vmode: verificationPatch.requested } : {}),
          ...(verificationPatch?.applied !== undefined ? { vapplied: verificationPatch.applied } : {}),
          ...(verificationPatch?.checkedCells !== undefined ? { vchecked: verificationPatch.checkedCells } : {}),
          ...(verificationPatch?.failedCells !== undefined ? { vfailed: verificationPatch.failedCells } : {}),
        });

        let newSnapshotLookup: ReturnType<typeof buildSnapshotLookup> | undefined;
        if (record.snapshot.requested && record.snapshot.state === 'complete') {
          const cached = snapshotLookupCache.get(record.snapshot);
          if (cached) newSnapshotLookup = cached;
          else {
            newSnapshotLookup = buildSnapshotLookup(record);
            snapshotLookupCache.set(record.snapshot, newSnapshotLookup);
          }
        }
        let newBaselineLookup: ReturnType<typeof buildBaselineLookup> | undefined;
        if (!newSnapshotLookup && record.baseline?.state === 'complete') {
          const cached = baselineLookupCache.get(record.baseline);
          if (cached) newBaselineLookup = cached;
          else {
            newBaselineLookup = buildBaselineLookup(record);
            baselineLookupCache.set(record.baseline, newBaselineLookup);
          }
        }

        type OtherChange =
          | {
              id: string;
              mode: 'save';
              next: PersistedInstance;
              encodedBytes?: number;
            }
          | { id: string; mode: 'delta'; cuts: Box[]; deltas: PersistedDelta[] };
        const modifiedOthers: OtherChange[] = [];
        for (const [otherId, otherRecord] of records) {
          if (otherId === id || otherRecord.entries.length === 0) continue;
          const cuts: Box[] = [];
          for (const write of writes) {
            const cellUnchanged = newSnapshotLookup
              ? (x: number, y: number, z: number) => {
                  const previous = newSnapshotLookup.get(x, y, z);
                  return !!previous && sameState(previous.state, write.state);
                }
              : newBaselineLookup
                ? (x: number, y: number, z: number) => newBaselineLookup.has(x, y, z)
                : undefined;
            const plan = planSubtractWriteFromRecord(otherRecord, write.box, write.state, cellUnchanged);
            if (plan.changed) cuts.push(...plan.boxes);
          }
          if (cuts.length === 0) continue;
          if (activeSessions.has(otherId))
            throw instanceError('CONFLICT', `Write overlaps active build instance: ${otherId}`);
          const preview: PersistedInstance = { ...otherRecord, entries: [...otherRecord.entries] };
          subtractBoxesFromRecord(preview, cuts);
          if (preview.entries.length === 0) {
            preview.status = 'partial';
            preview.stop = {
              code: 'OVERWRITTEN',
              reason: `Cells overwritten by instance ${id}`,
            };
            preview.updated = tick;
            modifiedOthers.push({
              id: otherId,
              mode: 'save',
              next: compactTerminalRecord(preview),
            });
          } else {
            modifiedOthers.push({
              id: otherId,
              mode: 'delta',
              cuts,
              deltas: [
                { t: 'cuts', b: cuts.map(boxToArray) },
                { t: 'fields', updated: tick },
              ],
            });
          }
        }

        // Keep active-build delta history bounded: only when the delta log or
        // total shard count approaches the configured limit, rewrite one base
        // snapshot of the current active record (preserving planned/batches)
        // and then continue appending small batch deltas. Normal batches never
        // rewrite historical shards.
        const rootInfo = store.rootInfo(id);
        if (rootInfo?.version === 2) {
          const shardLimit = store.options.maxShardsPerInstance;
          const softDeltaLimit = Math.max(4, Math.min(64, Math.floor(shardLimit / 2)));
          const softShardLimit = Math.max(
            rootInfo.shards,
            shardLimit - Math.max(2, Math.floor(shardLimit / 4)),
          );
          if (
            rootInfo.deltas >= softDeltaLimit ||
            rootInfo.shards + rootInfo.deltas >= softShardLimit
          ) {
            const compactedBytes = store.save(record);
            sessionState.encodedBytes = compactedBytes;
          }
        }

        // Commit the target batch and any ownership cuts to other instances as
        // one store transaction. New shards are bounded; historical shards are
        // not rewritten. Memory is only mutated after the store commit succeeds.
        const changes = [
          { id, deltas, updated: tick },
          ...modifiedOthers.map((other) =>
            other.mode === 'save'
              ? { id: other.id, record: other.next }
              : { id: other.id, deltas: other.deltas, updated: tick },
          ),
        ];
        const committed = store.commitChanges(changes);
        for (const delta of deltas) applyPersistedDelta(record, delta);
        sessionState.encodedBytes = committed.get(id) ?? sessionState.encodedBytes;
        for (let entryIndex = previousEntryCount; entryIndex < record.entries.length; entryIndex++) {
          insertEntryIntoBuckets(
            sessionState.entryBuckets,
            entryIndex,
            entryBox(record.entries[entryIndex]!),
          );
        }
        for (const other of modifiedOthers) {
          if (other.mode === 'save') {
            records.set(other.id, other.next);
          } else {
            const otherRecord = records.get(other.id)!;
            subtractBoxesFromRecord(otherRecord, other.cuts);
            otherRecord.updated = tick;
          }
        }
        return {
          index: batchIndex,
          digest,
          planned: plannedBatch !== undefined,
          recorded: true,
          outcome,
          cells: batchCells,
          confirmedCells,
          unverifiedCells,
          unknownCells,
          ...(verificationPatch
            ? {
                verification: {
                  ...(verificationPatch.applied !== undefined ? { applied: verificationPatch.applied } : {}),
                  ...(verificationPatch.checkedCells !== undefined
                    ? { checkedCells: verificationPatch.checkedCells }
                    : {}),
                  ...(verificationPatch.failedCells !== undefined
                    ? { failedCells: verificationPatch.failedCells }
                    : {}),
                },
              }
            : {}),
        };
      },
      complete(completeOptions?: CompleteBuildOptions): InstanceSummary {
        if (sessionState.closed)
          throw instanceError('CONFLICT', `Build session is closed: ${id}`);
        if (hasLiveOperation(id))
          throw instanceError('BUSY', `Instance has an active operation: ${id}`);
        if (completeOptions !== undefined && !isPlainObject(completeOptions))
          throw instanceError('INVALID', 'complete options must be an object');
        const verificationPatch = validateBatchVerification(completeOptions?.verification, 'verification');
        const stats = sanitizeJson(completeOptions?.stats, 'stats', maxStatsBytes);
        const record = sessionState.record;
        const counts = countRecordedCells(record);
        if (counts.unknownCells > 0)
          throw instanceError('CONFLICT', 'Cannot complete instance with unknown write results');
        if (record.planned && record.planned.length > 0) {
          const recorded = new Set((record.batches ?? []).map((batch) => batch.i));
          const missing = record.planned.filter((batch) => !recorded.has(batch.i)).map((batch) => batch.i);
          if (missing.length > 0)
            throw instanceError('CONFLICT', `Cannot complete instance: missing planned batches ${missing.join(', ')}`);
        }
        const tick = host.currentTick();
        const next: PersistedInstance = {
          ...record,
          snapshot:
            record.snapshot.state === 'capturing'
              ? {
                  requested: true,
                  state: 'incomplete',
                  entries: [],
                  reason: 'Build completed before snapshot finished',
                }
              : record.snapshot,
        };
        applyVerificationPatch(next, verificationPatch);
        if (stats !== undefined) next.stats = stats;
        next.status = 'complete';
        next.finished = tick;
        next.updated = tick;
        // Completion compactly drops plan manifests and per-batch detail while
        // retaining ownership entries plus snapshot/baseline data needed by
        // precise demolish/restore. Save first, then publish in memory.
        const compact = compactCompletedRecord(next);
        const savedBytes = store.save(compact);
        sessionState.record = compact;
        sessionState.encodedBytes = savedBytes;
        records.set(id, compact);
        sessionState.closed = true;
        activeSessions.delete(id);
        const summary = summarizeRecord(compact);
        pruneTerminalRecords();
        return summary;
      },
      fail(failOptions: FailBuildOptions): InstanceSummary {
        if (sessionState.closed)
          throw instanceError('CONFLICT', `Build session is closed: ${id}`);
        if (hasLiveOperation(id))
          throw instanceError('BUSY', `Instance has an active operation: ${id}`);
        if (!isPlainObject(failOptions)) throw instanceError('INVALID', 'fail options must be an object');
        if (typeof failOptions.reason !== 'string' || failOptions.reason.length === 0)
          throw instanceError('INVALID', 'fail reason must be a non-empty string');
        if (failOptions.reason.length > 1024)
          throw instanceError('INVALID', 'fail reason exceeds 1024 characters');
        const code = failOptions.code === undefined ? 'FAILED' : String(failOptions.code).slice(0, 64);
        const verificationPatch = validateBatchVerification(failOptions.verification, 'verification');
        const stats = sanitizeJson(failOptions.stats, 'stats', maxStatsBytes);
        const tick = host.currentTick();
        const record = sessionState.record;
        const next: PersistedInstance = {
          ...record,
          snapshot:
            record.snapshot.state === 'capturing'
              ? {
                  requested: true,
                  state: 'incomplete',
                  entries: [],
                  reason: 'Build failed before snapshot finished',
                }
              : record.snapshot,
        };
        applyVerificationPatch(next, verificationPatch);
        if (stats !== undefined) next.stats = stats;
        next.status = 'partial';
        next.stop = { code, reason: failOptions.reason };
        next.finished = tick;
        next.updated = tick;
        const compact = compactCompletedRecord(next);
        const savedBytes = store.save(compact);
        sessionState.record = compact;
        sessionState.encodedBytes = savedBytes;
        records.set(id, compact);
        sessionState.closed = true;
        activeSessions.delete(id);
        const summary = summarizeRecord(compact);
        pruneTerminalRecords();
        return summary;
      },
      cancel(reason?: string): InstanceSummary {
        return session.fail({ code: 'CANCELLED', reason: reason ?? 'Build cancelled' });
      },
    };
    return session;
  }

  function ensureOperationCapacity(extraExtra = 0): void {
    const projected = store.usedBytes() + totalActiveReservedExtra() + extraExtra;
    if (projected > store.maxTotalBytes())
      throw instanceError('BUSY', 'Instance storage capacity insufficient for this operation');
  }

  function captureSnapshot(id: string): InstanceOperation<SnapshotOperationResult> {
    ensureHealthy();
    const session = activeSessions.get(id);
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    if (!session || session.closed) throw instanceError('CONFLICT', `Instance build is not active: ${id}`);
    if (hasLiveOperation(id)) throw instanceError('BUSY', `Instance already has an active operation: ${id}`);
    if (record.entries.length > 0 || (record.batches && record.batches.length > 0))
      throw instanceError('CONFLICT', 'A snapshot must be captured before any writes are recorded');
    if (!session.prepared.fills.length && record.snapshot.state === 'complete')
      throw instanceError('CONFLICT', 'Snapshot has already been captured');
    if (record.snapshot.state === 'complete')
      throw instanceError('CONFLICT', 'Snapshot has already been captured');
    if (session.prepared.cells > maxSnapshotCells)
      throw instanceError('INVALID', `Snapshot plan exceeds maxSnapshotCells (${maxSnapshotCells})`);
    if (!session.snapshotReserved) {
      const extra = estimateExtraReservation(session.prepared, record.planned ?? [], true);
      const delta = Math.max(0, extra - estimateExtraReservation(session.prepared, record.planned ?? [], false));
      ensureOperationCapacity(delta);
      session.reservedBytes += delta;
      session.snapshotReserved = true;
    }
    const tick = host.currentTick();
    commitLiveDelta(
      record,
      [
        { t: 'snapshot-set', requested: true, state: 'capturing' },
        { t: 'fields', updated: tick },
      ],
      tick,
    );
    const source = createSnapshotCellSource(session.prepared);
    const operation = createSnapshotOperation(record, source, cloneRuntime());
    trackOperation(operation, id, coverageBounds(record));
    return operation;
  }

  function captureBaseline(id: string): InstanceOperation<BaselineOperationResult> {
    ensureHealthy();
    const session = activeSessions.get(id);
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    if (!session || session.closed) throw instanceError('CONFLICT', `Instance build is not active: ${id}`);
    if (hasLiveOperation(id)) throw instanceError('BUSY', `Instance already has an active operation: ${id}`);
    if (record.entries.length > 0 || (record.batches && record.batches.length > 0))
      throw instanceError('CONFLICT', 'A baseline must be captured before any writes are recorded');
    if (record.snapshot.state === 'complete')
      throw instanceError('CONFLICT', 'A full snapshot already covers pre-write ownership');
    const state = record.baseline?.state;
    if (state === 'complete')
      throw instanceError('CONFLICT', 'Baseline has already been captured');
    const tick = host.currentTick();
    commitLiveDelta(
      record,
      [
        { t: 'baseline-set', state: 'capturing' },
        { t: 'fields', updated: tick },
      ],
      tick,
    );
    const source = createBaselineCellSource(session.prepared);
    const operation = createBaselineOperation(record, source, cloneRuntime());
    trackOperation(operation, id, coverageBounds(record));
    return operation;
  }

  function ensureNoActiveOps(id: string): void {
    if (hasLiveOperation(id)) throw instanceError('BUSY', `Instance already has an active operation: ${id}`);
    if (activeSessions.has(id)) throw instanceError('CONFLICT', `Instance build is still active: ${id}`);
  }

  function demolish(id: string, demolishOptions: DemolishOptions = {}): InstanceOperation<ModifyOperationResult> {
    ensureHealthy();
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    ensureNoActiveOps(id);
    if (record.entries.length === 0)
      throw instanceError('CONFLICT', `Instance has no recorded cells to demolish: ${id}`);
    if (demolishOptions !== undefined && !isPlainObject(demolishOptions))
      throw instanceError('INVALID', 'demolish options must be an object');
    const replacement =
      demolishOptions.replacement === undefined
        ? AIR_STATE
        : validateStateForWrite(demolishOptions.replacement, 'replacement');
    const bounds = coverageBounds(record);
    checkPermission('demolish', {
      bounds,
      instanceId: id,
      authorizationContext: demolishOptions.authorizationContext,
    });
    const previousStatus = record.status;
    const tick = host.currentTick();
    const deltas: PersistedDelta[] = [];
    if (paletteIndexOf(record, replacement) < 0) {
      const states = replacement.states ?? {};
      deltas.push({
        t: 'palette',
        p: [
          {
            n: replacement.name,
            ...(Object.keys(states).length > 0 ? { s: { ...states } } : {}),
          },
        ],
      });
    }
    deltas.push({ t: 'fields', status: 'demolishing', resume: previousStatus, updated: tick });
    commitLiveDelta(record, deltas, tick);
    let operation: InstanceOperation<ModifyOperationResult>;
    try {
      operation = createModifyOperation(record, { kind: 'demolish', replacement }, cloneRuntime());
    } catch (error) {
      try {
        commitLiveDelta(
          record,
          [{ t: 'fields', status: previousStatus, resume: null, updated: tick }],
          tick,
        );
      } catch {
        // Best-effort rollback.
      }
      throw error;
    }
    trackOperation(operation, id, bounds);
    return operation;
  }

  function restore(id: string, restoreOptions: RestoreOptions = {}): InstanceOperation<ModifyOperationResult> {
    ensureHealthy();
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    ensureNoActiveOps(id);
    if (record.entries.length === 0)
      throw instanceError('CONFLICT', `Instance has no recorded cells to restore: ${id}`);
    if (restoreOptions !== undefined && !isPlainObject(restoreOptions))
      throw instanceError('INVALID', 'restore options must be an object');
    if (!record.snapshot.requested || record.snapshot.state !== 'complete')
      throw instanceError(
        'INVALID',
        `Instance has no complete full snapshot; restore refused: ${id}` +
          (record.snapshot.reason ? ` (${record.snapshot.reason})` : ''),
      );
    if (record.snapshot.unsupportedCells && record.snapshot.unsupportedCells > 0)
      throw instanceError('INVALID', `Snapshot contains ${record.snapshot.unsupportedCells} unsupported cell(s); restore refused`);
    const indices = new Set<number>();
    for (const entry of record.snapshot.entries) indices.add(entry[6]);
    for (const index of indices) {
      const paletteEntry = record.palette[index];
      if (!paletteEntry) throw instanceError('INVALID', 'Snapshot palette index is missing');
      const state = validateStateForWrite(
        { name: paletteEntry.n, states: paletteEntry.s ?? {} },
        `snapshot palette[${index}]`,
      );
      void state;
    }
    const bounds = coverageBounds(record);
    checkPermission('restore', {
      bounds,
      instanceId: id,
      authorizationContext: restoreOptions.authorizationContext,
    });
    const previousStatus = record.status;
    const tick = host.currentTick();
    commitLiveDelta(
      record,
      [{ t: 'fields', status: 'restoring', resume: previousStatus, updated: tick }],
      tick,
    );
    let operation: InstanceOperation<ModifyOperationResult>;
    try {
      operation = createModifyOperation(record, { kind: 'restore' }, cloneRuntime());
    } catch (error) {
      try {
        commitLiveDelta(
          record,
          [{ t: 'fields', status: previousStatus, resume: null, updated: tick }],
          tick,
        );
      } catch {
        // Best-effort rollback.
      }
      throw error;
    }
    trackOperation(operation, id, bounds);
    return operation;
  }

  function clear(clearOptions: ClearOptions): InstanceOperation<ClearOperationResult> {
    if (!isPlainObject(clearOptions)) throw instanceError('INVALID', 'clear options must be an object');
    const box = validateBoxShape(clearOptions.box, 'clear.box');
    const cells = boxVolume(box);
    if (cells > maxClearCells)
      throw instanceError('INVALID', `Clear range exceeds maxClearCells (${maxClearCells})`);
    if (!boxWithinAllowed(box))
      throw instanceError('FORBIDDEN', 'Clear range is outside allowedBounds or heightRange');
    if (boxHitsProtected(box))
      throw instanceError('FORBIDDEN', 'Clear range intersects a protected area');
    validateStateForWrite(AIR_STATE, 'clear target state');
    for (const session of activeSessions.values()) {
      if (session.closed) continue;
      if (session.prepared.fills.some((fill) => boxesIntersect(fill.box, box)))
        throw instanceError('CONFLICT', `Clear range overlaps active build instance: ${session.id}`);
    }
    const overlappingInstances = findOverlappingInstanceIds(box);
    if (overlappingInstances.length > 0)
      throw instanceError(
        'CONFLICT',
        `Clear range overlaps existing instance(s): ${overlappingInstances.join(', ')}`,
        { conflicts: { instanceIds: overlappingInstances } },
      );
    if (findActiveOperationConflict(box))
      throw instanceError('CONFLICT', 'Clear range overlaps an active instance operation');
    checkPermission('clear', {
      bounds: box,
      authorizationContext: clearOptions.authorizationContext,
    });
    const operation = createClearOperation(box, cloneRuntime());
    trackOperation(operation, undefined, box);
    return operation;
  }

  function forceClear(
    id: string,
    forceOptions: ForceClearOptions = {},
  ): InstanceOperation<ForceClearResult> {
    ensureHealthy();
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    ensureNoActiveOps(id);
    if (!isPlainObject(forceOptions))
      throw instanceError('INVALID', 'forceClear options must be an object');
    if (record.entries.length === 0 && record.status !== 'demolished')
      throw instanceError('CONFLICT', `Instance has no recorded cells to force-clear: ${id}`);
    const box = coverageBounds(record);
    const cells = boxVolume(box);
    if (cells > maxClearCells)
      throw instanceError('INVALID', `Force-clear range exceeds maxClearCells (${maxClearCells})`);
    if (!boxWithinAllowed(box))
      throw instanceError('FORBIDDEN', 'Force-clear range is outside allowedBounds or heightRange');
    if (boxHitsProtected(box))
      throw instanceError('FORBIDDEN', 'Force-clear range intersects a protected area');
    validateStateForWrite(AIR_STATE, 'clear target state');
    for (const session of activeSessions.values()) {
      if (session.closed || session.id === id) continue;
      if (session.prepared.fills.some((fill) => boxesIntersect(fill.box, box)))
        throw instanceError('CONFLICT', `Force-clear range overlaps active build instance: ${session.id}`);
    }
    const overlappingInstances = findOverlappingInstanceIds(box, id);
    if (overlappingInstances.length > 0)
      throw instanceError(
        'CONFLICT',
        `Force-clear range overlaps other instance(s): ${overlappingInstances.join(', ')}`,
        { conflicts: { instanceIds: overlappingInstances } },
      );
    if (findActiveOperationConflict(box))
      throw instanceError('CONFLICT', 'Force-clear range overlaps an active instance operation');
    checkPermission('clear', {
      bounds: box,
      instanceId: id,
      authorizationContext: forceOptions.authorizationContext,
    });
    const previousStatus = record.status;
    const tick = host.currentTick();
    commitLiveDelta(
      record,
      [{ t: 'fields', status: 'demolishing', resume: previousStatus, updated: tick }],
      tick,
    );
    let operation: InstanceOperation<ForceClearResult>;
    try {
      operation = createForceClearOperation(record, box, cloneRuntime(), previousStatus, tick);
    } catch (error) {
      try {
        commitLiveDelta(
          record,
          [{ t: 'fields', status: previousStatus, resume: null, updated: tick }],
          tick,
        );
      } catch {
        // Best-effort rollback.
      }
      throw error;
    }
    trackOperation(operation, id, box);
    return operation;
  }

  function forgetInstance(id: string): void {
    const record = records.get(id);
    if (!record) throw instanceError('NOT_FOUND', `Unknown instance id: ${id}`);
    if (activeSessions.has(id) || hasLiveOperation(id))
      throw instanceError('CONFLICT', `Instance still has an active build or operation: ${id}`);
    store.remove(id);
    records.delete(id);
  }

  function cancelActiveOperations(): void {
    for (const operation of [...allOperations]) {
      try {
        operation.cancel();
      } catch (error) {
        logWarning(`Failed to cancel instance operation: ${errorMessage(error)}`);
      }
    }
  }

  // Load persisted records synchronously (dynamic properties are synchronous).
  const loaded = store.loadAll();
  for (const error of loaded.errors) {
    diagnostics.push(error);
    logWarning(`Ignoring unreadable instance record ${error.key}: ${error.reason}`);
  }
  const recoverInterrupted = options.recoverInterrupted !== false;
  for (const [id, record] of loaded.records) {
    let changed = false;
    if (recoverInterrupted) {
      if (record.status === 'building') {
        record.status = 'partial';
        record.stop ??= { code: 'INTERRUPTED', reason: 'World reloaded before build completed' };
        changed = true;
      } else if (record.status === 'demolishing' || record.status === 'restoring') {
        const interruptedKind = record.status;
        record.status = record.resume ?? 'partial';
        delete record.resume;
        const recoveryTick = host.currentTick();
        const remainingCells = countRecordedCells(record).cells;
        record.lastOp = {
          ...(record.lastOp ?? {
            kind: interruptedKind === 'demolishing' ? 'demolish' : 'restore',
            outcome: 'failed',
            startedTick: record.updated,
            endedTick: recoveryTick,
            processedCells: 0,
            writtenCells: 0,
            skippedCells: 0,
            remainingCells,
          }),
          outcome: 'failed',
          endedTick: recoveryTick,
          remainingCells,
          code: 'INTERRUPTED',
          reason: 'World reloaded before operation completed',
        };
        changed = true;
      }
      if (record.snapshot.state === 'capturing') {
        record.snapshot = {
          requested: true,
          state: 'incomplete',
          entries: [],
          reason: 'World reloaded before snapshot completed',
        };
        changed = true;
      }
      if (record.baseline?.state === 'capturing') {
        record.baseline = {
          state: 'incomplete',
          same: [],
          reason: 'World reloaded before baseline completed',
        };
        changed = true;
      }
    }
    if (changed) record.updated = host.currentTick();
    // Compact obsolete history and migrate legacy v1 roots. Terminal records
    // with no cells are reduced to bounded summaries; partial/complete records
    // keep only ownership entries and still-needed snapshot/baseline data.
    const compact = compactCompletedRecord(record);
    const hasObsoleteHistory =
      record.planned !== undefined ||
      record.batches !== undefined ||
      record.resume !== undefined ||
      (record.entries.length === 0 &&
        (record.palette.length > 0 ||
          record.snapshot.entries.length > 0 ||
          record.snapshot.state !== 'none' ||
          (record.baseline?.state ?? 'none') !== 'none' ||
          (record.baseline?.same.length ?? 0) > 0));
    let needsRewrite = changed || hasObsoleteHistory;
    if (!needsRewrite) {
      try {
        const info = store.rootInfo(id);
        if (!info || info.version !== 2 || info.deltas > 0) needsRewrite = true;
      } catch {
        needsRewrite = true;
      }
    }
    if (needsRewrite) {
      try {
        const savedBytes = store.save(compact);
        const session = activeSessions.get(id);
        if (session) session.encodedBytes = savedBytes;
        records.set(id, compact);
      } catch (error) {
        logWarning(`Failed to persist recovered instance ${id}: ${errorMessage(error)}`);
        records.set(id, record);
      }
    } else {
      records.set(id, record);
    }
  }
  pruneTerminalRecords();

  return {
    dimension,
    store,
    loadDiagnostics() {
      return diagnostics.map((item) => ({ ...item }));
    },
    getInstance(id: string) {
      pruneTerminalRecords();
      const record = records.get(id);
      return record ? summarizeRecord(record) : undefined;
    },
    listInstances() {
      pruneTerminalRecords();
      return [...records.values()]
        .map((record) => summarizeRecord(record))
        .sort((a, b) => a.createdAtTick - b.createdAtTick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    beginBuild,
    captureSnapshot,
    captureBaseline,
    demolish,
    restore,
    clear,
    forceClear,
    findOverlappingInstanceIds(box: Box, excludeId?: string) {
      return findOverlappingInstanceIds(box, excludeId);
    },
    forgetInstance,
    cancelActiveOperations,
  };
}

function coverageBounds(record: PersistedInstance): Box {
  const recorded = recordedBounds(record);
  if (recorded) return recorded;
  if (record.bounds) return record.bounds;
  return {
    min: [record.origin[0], record.origin[1], record.origin[2]],
    max: [
      record.origin[0] + record.size[0],
      record.origin[1] + record.size[1],
      record.origin[2] + record.size[2],
    ],
  };
}

function validatePositive(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!isSafeInteger(value) || value < 1)
    throw instanceError('INVALID', `${label} must be a positive safe integer`);
  return value;
}
