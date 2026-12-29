import type { InstanceManagerHost } from './host.js';
import {
  AIR_STATE,
  type BlockState,
  type Box,
  type InstanceErrorCode,
  InstanceError,
  type Vec3,
  boxToArray,
  boxVolume,
  cloneBox,
  errorMessage,
  instanceError,
  isPlainObject,
  normalizeHostError,
  pointInBox,
  sameState,
  stateKey,
} from './types.js';
import {
  applyEntryDrops,
  applyPersistedDelta,
  appendBaselineSameBox,
  appendSnapshotBox,
  cloneInstance,
  codeToOutcome,
  compactTerminalRecord,
  countRecordedCells,
  ensurePaletteIndex,
  replaceRecordContents,
  stateFromPalette,
  type OperationKind,
  type OperationSummary,
  type PersistedDelta,
  type PersistedInstance,
  type PersistedSameBox,
  type PersistedSnapshotEntry,
  type SkipReason,
  type WriteEntryView,
  writeEntryBox,
} from './record.js';
import {
  groupCellsIntoBoxes,
  splitBoxForVolume,
  type PositionedCell,
} from './plan.js';

export type OperationPhase = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

export type OperationProgress = Readonly<{
  kind: OperationKind;
  phase: OperationPhase;
  processedCells: number;
  totalCells: number;
  writtenCells: number;
  skippedCells: number;
  ticks: number;
}>;

export type SkippedSample = Readonly<{ x: number; y: number; z: number; reason: SkipReason }>;

export type SnapshotOperationResult = Readonly<{
  kind: 'snapshot';
  complete: boolean;
  cellsRead: number;
  totalCells: number;
  unsupportedCells: number;
  ticks: number;
  reason?: string;
}>;

export type BaselineOperationResult = Readonly<{
  kind: 'baseline';
  complete: boolean;
  cellsRead: number;
  totalCells: number;
  sameCells: number;
  ticks: number;
  reason?: string;
}>;

export const FAST_CLEAR_CHUNK_SIZE = 16;
/** Conservative native BlockVolume fill cap (also the Minecraft fill-command bound). */
export const FAST_CLEAR_MAX_BOX_VOLUME = 32_768;
export const FAST_CLEAR_DEFAULT_CELLS_PER_TICK = 32_768;
export const FORCE_CLEAR_WARNING =
  'force-clear removes every block inside the instance bounding box, including extra blocks not owned by the instance; this cannot be undone';

export type ClearOperationResult = Readonly<{
  kind: 'clear';
  mode: 'fast-chunked';
  box: Box;
  totalCells: number;
  writtenCells: number;
  fillCalls: number;
  ticks: number;
  readCells: 0;
  verifiedCells: 0;
}>;

export type ForceClearResult = Readonly<{
  kind: 'force-clear';
  mode: 'force-clear';
  box: Box;
  totalCells: number;
  writtenCells: number;
  fillCalls: number;
  ticks: number;
  status: string;
  remainingCells: number;
  readCells: 0;
  verifiedCells: 0;
  warning: string;
}>;

export type ModifyOperationResult = Readonly<{
  kind: 'demolish' | 'restore';
  totalCells: number;
  processedCells: number;
  writtenCells: number;
  alreadyCells: number;
  skippedCells: number;
  skippedByReason: Readonly<Record<SkipReason, number>>;
  skippedSamples: readonly SkippedSample[];
  remainingCells: number;
  ticks: number;
  status: string;
}>;

export type InstanceOperationResult =
  | SnapshotOperationResult
  | BaselineOperationResult
  | ClearOperationResult
  | ForceClearResult
  | ModifyOperationResult;

export interface InstanceOperation<T extends InstanceOperationResult = InstanceOperationResult> {
  readonly kind: OperationKind;
  readonly progress: OperationProgress;
  cancel(): void;
  readonly done: Promise<T>;
}

export type OperationLimits = Readonly<{
  maxReadsPerTick: number;
  maxWritesPerTick: number;
  maxWriteCallsPerTick: number;
  /** Fast chunked clear/force-clear per-tick native fill volume budget (default 32,768). */
  maxClearCellsPerTick?: number;
}>;

export type OperationRuntime = Readonly<{
  host: InstanceManagerHost;
  limits: OperationLimits;
  allowedBounds: Box;
  heightRange?: Readonly<{ min: number; max: number }>;
  protectedAreas: readonly Box[];
  checkpointEveryCells: number;
  allowUnverifiedOwnership: boolean;
  allowUnknownOwnership: boolean;
  requirePriorBaseline: boolean;
  saveRecord(record: PersistedInstance): void;
  cloneRecord(record: PersistedInstance): PersistedInstance;
  /** Persist incremental deltas and apply them to the live record; optional for backward compatibility. */
  appendRecordDelta?(record: PersistedInstance, deltas: readonly PersistedDelta[], updated?: number): void;
  /** Persist incremental deltas without mutating the in-memory record (operation checkpoints). */
  appendStoredDelta?(record: PersistedInstance, deltas: readonly PersistedDelta[], updated?: number): void;
}>;

function commitRecordDeltas(
  runtime: OperationRuntime,
  record: PersistedInstance,
  deltas: readonly PersistedDelta[],
  updated?: number,
): void {
  if (runtime.appendRecordDelta) {
    runtime.appendRecordDelta(record, deltas, updated);
    return;
  }
  const copy = cloneInstance(record);
  for (const delta of deltas) applyPersistedDelta(copy, delta);
  runtime.saveRecord(copy);
  replaceRecordContents(record, copy);
}


type TickJobSpec<T extends InstanceOperationResult> = Readonly<{
  kind: OperationKind;
  host: InstanceManagerHost;
  totalCells: number;
  readProgress: () => { processedCells: number; writtenCells: number; skippedCells: number };
  runSlice: () => boolean;
  finish: () => T;
  cancelJob: () => T | undefined;
  failJob: (error: InstanceError) => void;
}>;

function createTickJob<T extends InstanceOperationResult>(spec: TickJobSpec<T>): InstanceOperation<T> {
  let phase: OperationPhase = 'pending';
  let ticks = 0;
  let settled = false;
  let cancelled = false;
  let resolveDone!: (result: T) => void;
  let rejectDone!: (error: InstanceError) => void;
  const done = new Promise<T>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function withTicks(result: T): T {
    if (result && typeof result === 'object' && 'ticks' in result)
      (result as { ticks: number }).ticks = ticks;
    return result;
  }

  function settleSuccess(result: T): void {
    if (settled) return;
    settled = true;
    phase = 'done';
    resolveDone(withTicks(result));
  }

  function settleFailure(error: InstanceError, partial?: unknown, cancelledJob = false): void {
    if (settled) return;
    settled = true;
    phase = cancelledJob ? 'cancelled' : 'failed';
    if (partial !== undefined) error.partial = withTicks(partial as T);
    rejectDone(error);
  }

  function scheduleNext(): void {
    if (settled) return;
    try {
      spec.host.schedule(() => tick());
    } catch (error) {
      const failure = normalizeHostError(error, 'WRITE_FAILED');
      let partial: T | undefined;
      try {
        partial = spec.failJob(failure) ?? undefined;
      } catch {
        // Preserve the scheduling error.
      }
      settleFailure(failure, partial);
    }
  }

  function tick(): void {
    if (settled || cancelled) return;
    phase = 'running';
    ticks++;
    try {
      const more = spec.runSlice();
      if (settled) return;
      if (more) {
        scheduleNext();
        return;
      }
      const result = spec.finish();
      settleSuccess(result);
    } catch (error) {
      const failure = normalizeHostError(error, 'WRITE_FAILED');
      let partial: T | undefined;
      try {
        partial = spec.failJob(failure) ?? undefined;
      } catch {
        // Keep the original failure.
      }
      settleFailure(failure, partial);
    }
  }

  const operation: InstanceOperation<T> = {
    kind: spec.kind,
    get progress() {
      const counts = spec.readProgress();
      return Object.freeze({
        kind: spec.kind,
        phase,
        processedCells: counts.processedCells,
        totalCells: spec.totalCells,
        writtenCells: counts.writtenCells,
        skippedCells: counts.skippedCells,
        ticks,
      });
    },
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      let partial: T | undefined;
      try {
        partial = spec.cancelJob();
      } catch (error) {
        spec.host.log?.('warn', `[BEWright] instance operation cleanup failed: ${errorMessage(error)}`);
      }
      settleFailure(new InstanceError('CANCELLED', 'Instance operation cancelled'), partial, true);
    },
    done,
  };
  scheduleNext();
  return operation;
}

export type SnapshotCellSource = Readonly<{
  totalCells: number;
  nextCell(): { x: number; y: number; z: number } | null;
}>;

export function createSnapshotCellSource(
  prepared: Readonly<{
    fills: readonly Readonly<{ box: Box }>[];
  }>,
): SnapshotCellSource {
  let fillIndex = 0;
  let offset = 0;
  return {
    totalCells: prepared.fills.reduce((sum, fill) => sum + boxVolume(fill.box), 0),
    nextCell() {
      while (fillIndex < prepared.fills.length) {
        const box = prepared.fills[fillIndex]!.box;
        const dx = box.max[0] - box.min[0];
        const dy = box.max[1] - box.min[1];
        const dz = box.max[2] - box.min[2];
        const volume = dx * dy * dz;
        if (offset >= volume) {
          fillIndex++;
          offset = 0;
          continue;
        }
        const lx = Math.floor(offset / (dy * dz));
        const rest = offset % (dy * dz);
        const ly = Math.floor(rest / dz);
        const lz = rest % dz;
        offset++;
        return {
          x: box.min[0] + lx,
          y: box.min[1] + ly,
          z: box.min[2] + lz,
        };
      }
      return null;
    },
  };
}

export function createSnapshotOperation(
  record: PersistedInstance,
  source: SnapshotCellSource,
  runtime: OperationRuntime,
): InstanceOperation<SnapshotOperationResult> {
  const totalCells = source.totalCells;
  let cellsRead = 0;
  let unsupportedCells = 0;
  let stoppedIncomplete = false;
  let incompleteReason: string | undefined;
  const entries: PersistedSnapshotEntry[] = [];
  // Keep palette additions local until the snapshot completes, so the live
  // record is only mutated by the committed incremental delta.
  const snapshotPalette: { palette: PersistedInstance['palette'] } = {
    palette: [...record.palette],
  };

  function result(complete: boolean, reason?: string): SnapshotOperationResult {
    return {
      kind: 'snapshot',
      complete,
      cellsRead,
      totalCells,
      unsupportedCells,
      ticks: 0,
      ...(reason ? { reason } : {}),
    };
  }

  function finalizeIncomplete(reason: string): void {
    const tick = runtime.host.currentTick();
    commitRecordDeltas(
      runtime,
      record,
      [
        {
          t: 'snapshot-set',
          requested: true,
          state: 'incomplete',
          ...(unsupportedCells > 0 ? { unsupportedCells } : {}),
          reason,
        },
        { t: 'fields', updated: tick },
      ],
      tick,
    );
  }

  return createTickJob<SnapshotOperationResult>({
    kind: 'snapshot',
    host: runtime.host,
    totalCells,
    readProgress() {
      return { processedCells: cellsRead, writtenCells: 0, skippedCells: 0 };
    },
    runSlice() {
      let reads = 0;
      while (reads < runtime.limits.maxReadsPerTick) {
        const cell = source.nextCell();
        if (!cell) return false;
        const location: Vec3 = [cell.x, cell.y, cell.z];
        let read;
        try {
          read = runtime.host.world.readBlock(location);
        } catch (error) {
          throw normalizeHostError(error, 'WRITE_FAILED');
        }
        reads++;
        cellsRead++;
        if (read.unsupportedRestore) {
          unsupportedCells++;
          stoppedIncomplete = true;
          incompleteReason = `Cannot restore special block data at ${cell.x},${cell.y},${cell.z}: ${read.unsupportedRestore}`;
          return false;
        }
        appendSnapshotBox(snapshotPalette, entries, { min: [cell.x, cell.y, cell.z], max: [cell.x + 1, cell.y + 1, cell.z + 1] }, read.state);
      }
      return true;
    },
    finish() {
      if (stoppedIncomplete) {
        finalizeIncomplete(incompleteReason ?? 'Snapshot contains unsupported data');
        const out = result(false, incompleteReason);
        return out;
      }
      const tick = runtime.host.currentTick();
      const deltas: PersistedDelta[] = [];
      const paletteAdditions = snapshotPalette.palette.slice(record.palette.length);
      if (paletteAdditions.length > 0) deltas.push({ t: 'palette', p: paletteAdditions });
      deltas.push({ t: 'snapshot-set', requested: true, state: 'complete' });
      if (entries.length > 0) deltas.push({ t: 'snapshot-entries', e: entries });
      deltas.push({ t: 'fields', updated: tick });
      commitRecordDeltas(runtime, record, deltas, tick);
      return result(true);
    },
    cancelJob() {
      const partial = result(false, 'cancelled');
      try {
        finalizeIncomplete('cancelled');
      } catch (error) {
        runtime.host.log?.('warn', `[BEWright] snapshot cancel cleanup failed: ${errorMessage(error)}`);
      }
      return partial as SnapshotOperationResult;
    },
    failJob(error) {
      if (!stoppedIncomplete) finalizeIncomplete(error.reason);
      return result(false, error.reason);
    },
  });
}

function snapshotComplete(record: PersistedInstance): boolean {
  return record.snapshot.requested && record.snapshot.state === 'complete';
}

export type BaselineCellSource = Readonly<{
  totalCells: number;
  nextCell(): { x: number; y: number; z: number; state: BlockState } | null;
}>;

export function createBaselineCellSource(
  prepared: Readonly<{
    fills: readonly Readonly<{ box: Box; state: BlockState }>[];
  }>,
): BaselineCellSource {
  let fillIndex = 0;
  let offset = 0;
  return {
    totalCells: prepared.fills.reduce((sum, fill) => sum + boxVolume(fill.box), 0),
    nextCell() {
      while (fillIndex < prepared.fills.length) {
        const fill = prepared.fills[fillIndex]!;
        const box = fill.box;
        const dx = box.max[0] - box.min[0];
        const dy = box.max[1] - box.min[1];
        const dz = box.max[2] - box.min[2];
        const volume = dx * dy * dz;
        if (offset >= volume) {
          fillIndex++;
          offset = 0;
          continue;
        }
        const lx = Math.floor(offset / (dy * dz));
        const rest = offset % (dy * dz);
        const ly = Math.floor(rest / dz);
        const lz = rest % dz;
        offset++;
        return {
          x: box.min[0] + lx,
          y: box.min[1] + ly,
          z: box.min[2] + lz,
          state: fill.state,
        };
      }
      return null;
    },
  };
}

export function createBaselineOperation(
  record: PersistedInstance,
  source: BaselineCellSource,
  runtime: OperationRuntime,
): InstanceOperation<BaselineOperationResult> {
  const totalCells = source.totalCells;
  let cellsRead = 0;
  let sameCells = 0;
  const entries: PersistedSameBox[] = [];

  function result(complete: boolean, reason?: string): BaselineOperationResult {
    return {
      kind: 'baseline',
      complete,
      cellsRead,
      totalCells,
      sameCells,
      ticks: 0,
      ...(reason ? { reason } : {}),
    };
  }

  function finalizeIncomplete(reason: string): void {
    const tick = runtime.host.currentTick();
    commitRecordDeltas(
      runtime,
      record,
      [
        { t: 'baseline-set', state: 'incomplete', reason },
        { t: 'fields', updated: tick },
      ],
      tick,
    );
  }

  return createTickJob<BaselineOperationResult>({
    kind: 'baseline',
    host: runtime.host,
    totalCells,
    readProgress() {
      return { processedCells: cellsRead, writtenCells: 0, skippedCells: 0 };
    },
    runSlice() {
      let reads = 0;
      while (reads < runtime.limits.maxReadsPerTick) {
        const cell = source.nextCell();
        if (!cell) return false;
        let read;
        try {
          read = runtime.host.world.readBlock([cell.x, cell.y, cell.z], { checkRestore: false });
        } catch (error) {
          throw normalizeHostError(error, 'WRITE_FAILED');
        }
        reads++;
        cellsRead++;
        if (sameState(read.state, cell.state)) {
          sameCells++;
          appendBaselineSameBox(entries, {
            min: [cell.x, cell.y, cell.z],
            max: [cell.x + 1, cell.y + 1, cell.z + 1],
          });
        }
      }
      return true;
    },
    finish() {
      const tick = runtime.host.currentTick();
      const deltas: PersistedDelta[] = [{ t: 'baseline-set', state: 'complete' }];
      if (entries.length > 0) deltas.push({ t: 'baseline-same', b: entries });
      deltas.push({ t: 'fields', updated: tick });
      commitRecordDeltas(runtime, record, deltas, tick);
      return result(true);
    },
    cancelJob() {
      const partial = result(false, 'cancelled');
      try {
        finalizeIncomplete('cancelled');
      } catch (error) {
        runtime.host.log?.('warn', `[BEWright] baseline cancel cleanup failed: ${errorMessage(error)}`);
      }
      return partial;
    },
    failJob(error) {
      finalizeIncomplete(error.reason);
      return result(false, error.reason);
    },
  });
}

export type BaselineLookup = Readonly<{
  has(x: number, y: number, z: number): boolean;
}>;

export function buildBaselineLookup(record: PersistedInstance): BaselineLookup {
  const buckets = new Map<string, Box[]>();
  for (const entry of record.baseline?.same ?? []) {
    const box: Box = {
      min: [entry[0], entry[1], entry[2]],
      max: [entry[3], entry[4], entry[5]],
    };
    const cx0 = Math.floor(box.min[0] / 16);
    const cx1 = Math.floor((box.max[0] - 1) / 16);
    const cz0 = Math.floor(box.min[2] / 16);
    const cz1 = Math.floor((box.max[2] - 1) / 16);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx},${cz}`;
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, (bucket = []));
        bucket.push(box);
      }
    }
  }
  return {
    has(x, y, z) {
      const bucket = buckets.get(`${Math.floor(x / 16)},${Math.floor(z / 16)}`);
      if (!bucket) return false;
      for (const box of bucket) {
        if (pointInBox(box, x, y, z)) return true;
      }
      return false;
    },
  };
}

export type SnapshotLookup = Readonly<{
  get(x: number, y: number, z: number): { state: BlockState; paletteIndex: number } | undefined;
}>;

export function buildSnapshotLookup(record: PersistedInstance): SnapshotLookup {
  const buckets = new Map<string, Array<{ box: Box; paletteIndex: number }>>();
  for (const entry of record.snapshot.entries) {
    const box: Box = {
      min: [entry[0], entry[1], entry[2]],
      max: [entry[3], entry[4], entry[5]],
    };
    const cx0 = Math.floor(box.min[0] / 16);
    const cx1 = Math.floor((box.max[0] - 1) / 16);
    const cz0 = Math.floor(box.min[2] / 16);
    const cz1 = Math.floor((box.max[2] - 1) / 16);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx},${cz}`;
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, (bucket = []));
        bucket.push({ box, paletteIndex: entry[6] });
      }
    }
  }
  return {
    get(x, y, z) {
      const bucket = buckets.get(`${Math.floor(x / 16)},${Math.floor(z / 16)}`);
      if (!bucket) return undefined;
      for (const item of bucket) {
        if (!pointInBox(item.box, x, y, z)) continue;
        return {
          state: stateFromPalette(record, item.paletteIndex),
          paletteIndex: item.paletteIndex,
        };
      }
      return undefined;
    },
  };
}

type EntryCellCursor = {
  next(): (WriteEntryView & { x: number; y: number; z: number }) | null;
  totalCells: number;
};

function createEntryCellCursor(record: PersistedInstance): EntryCellCursor {
  let entryIndex = 0;
  let offset = 0;
  const totalCells = countRecordedCells(record).cells;
  return {
    totalCells,
    next() {
      while (entryIndex < record.entries.length) {
        const entry = record.entries[entryIndex]!;
        const box = writeEntryBox(entry);
        const dx = box.max[0] - box.min[0];
        const dy = box.max[1] - box.min[1];
        const dz = box.max[2] - box.min[2];
        const volume = dx * dy * dz;
        if (offset >= volume) {
          entryIndex++;
          offset = 0;
          continue;
        }
        const lx = Math.floor(offset / (dy * dz));
        const rest = offset % (dy * dz);
        const ly = Math.floor(rest / dz);
        const lz = rest % dz;
        offset++;
        const index = entryIndex;
        return {
          index,
          box,
          state: stateFromPalette(record, entry[6]),
          outcome: codeToOutcome(entry[7]),
          x: box.min[0] + lx,
          y: box.min[1] + ly,
          z: box.min[2] + lz,
        };
      }
      return null;
    },
  };
}

function isProtectedCell(
  runtime: OperationRuntime,
  x: number,
  y: number,
  z: number,
): boolean {
  if (x < runtime.allowedBounds.min[0] || x >= runtime.allowedBounds.max[0]) return true;
  if (y < runtime.allowedBounds.min[1] || y >= runtime.allowedBounds.max[1]) return true;
  if (z < runtime.allowedBounds.min[2] || z >= runtime.allowedBounds.max[2]) return true;
  if (runtime.heightRange && (y < runtime.heightRange.min || y >= runtime.heightRange.max)) return true;
  for (const area of runtime.protectedAreas) {
    if (pointInBox(area, x, y, z)) return true;
  }
  return false;
}

type PendingWrite = {
  entryIndex: number;
  x: number;
  y: number;
  z: number;
  targetIndex: number;
};

export type ModifyOperationOptions = Readonly<{
  kind: 'demolish' | 'restore';
  replacement?: BlockState;
}>;

export function createModifyOperation(
  record: PersistedInstance,
  options: ModifyOperationOptions,
  runtime: OperationRuntime,
): InstanceOperation<ModifyOperationResult> {
  const kind = options.kind;
  const startedTick = runtime.host.currentTick();
  const replacement = options.replacement ?? AIR_STATE;
  const replacementIndex =
    kind === 'demolish' ? ensurePaletteIndex(record, replacement) : -1;
  const snapshotLookup =
    kind === 'restore' || snapshotComplete(record)
      ? buildSnapshotLookup(record)
      : undefined;
  const baselineComplete = record.baseline?.state === 'complete';
  const baselineLookup =
    kind === 'demolish' && !snapshotComplete(record) && baselineComplete
      ? buildBaselineLookup(record)
      : undefined;
  const cursor = createEntryCellCursor(record);
  const totalCells = cursor.totalCells;
  const dropCellsByEntry = new Map<number, Set<string>>();
  const skippedByReason: Record<SkipReason, number> = {
    modified: 0,
    'ownership-unverified': 0,
    'ownership-unknown': 0,
    'preexisting-same': 0,
    'preexisting-unknown': 0,
    protected: 0,
    already: 0,
  };
  const skippedSamples: SkippedSample[] = [];
  let processedCells = 0;
  let writtenCells = 0;
  let alreadyCells = 0;
  let skippedCells = 0;
  let lastCheckpointProcessed = 0;
  let pending: PendingWrite[] = [];
  const incrementalDrops = typeof runtime.appendStoredDelta === 'function';
  const pendingDropCells: PositionedCell[] = [];

  function markDrop(entryIndex: number, x: number, y: number, z: number): void {
    let set = dropCellsByEntry.get(entryIndex);
    if (!set) dropCellsByEntry.set(entryIndex, (set = new Set<string>()));
    const key = `${x},${y},${z}`;
    if (set.has(key)) return;
    set.add(key);
    if (incrementalDrops) pendingDropCells.push({ x, y, z, value: 0 });
  }

  function skip(
    reason: SkipReason,
    entryIndex: number,
    x: number,
    y: number,
    z: number,
    drop: boolean,
  ): void {
    skippedByReason[reason]++;
    skippedCells++;
    if (skippedSamples.length < 16) skippedSamples.push({ x, y, z, reason });
    if (drop) markDrop(entryIndex, x, y, z);
  }

  function buildPartialResult(): ModifyOperationResult {
    const remainingCells = countRecordedCells(record).cells;
    return {
      kind,
      totalCells,
      processedCells,
      writtenCells,
      alreadyCells,
      skippedCells,
      skippedByReason: { ...skippedByReason },
      skippedSamples: [...skippedSamples],
      remainingCells,
      ticks: 0,
      status: record.status,
    };
  }

  function buildOutcomeRecord(
    outcome: OperationSummary['outcome'],
    tick: number,
    code?: string,
    reason?: string,
  ): PersistedInstance {
    const next: PersistedInstance = { ...record, entries: record.entries };
    applyEntryDrops(next, dropCellsByEntry);
    if (next.entries.length === 0 && skippedCells === 0) {
      next.status = kind === 'demolish' ? 'demolished' : 'restored';
    } else if (next.entries.length === 0) {
      next.status = 'partial';
    } else {
      next.status = record.resume ?? 'partial';
    }
    delete next.resume;
    next.updated = tick;
    const summary: OperationSummary = {
      kind,
      outcome,
      startedTick,
      endedTick: tick,
      processedCells,
      writtenCells,
      skippedCells,
      remainingCells: countRecordedCells(next).cells,
      skipped: { ...skippedByReason },
    };
    if (code) summary.code = code;
    if (reason) summary.reason = reason;
    next.lastOp = summary;
    if (next.entries.length === 0) return compactTerminalRecord(next);
    return next;
  }

  function persistOutcome(
    outcome: OperationSummary['outcome'],
    tick: number,
    code?: string,
    reason?: string,
  ): void {
    const next = buildOutcomeRecord(outcome, tick, code, reason);
    if (next.entries.length === 0) {
      // Terminal compact save rewrites one small base and removes all old
      // delta/base history, reclaiming snapshot/baseline/write data.
      runtime.saveRecord(next);
      replaceRecordContents(record, next);
      pendingDropCells.length = 0;
      return;
    }
    if (runtime.appendStoredDelta) {
      const deltas: PersistedDelta[] = [];
      if (pendingDropCells.length > 0) {
        const grouped = groupCellsIntoBoxes(pendingDropCells);
        deltas.push({ t: 'cuts', b: grouped.map((group) => boxToArray(group.box)) });
      }
      deltas.push({
        t: 'fields',
        status: next.status,
        resume: null,
        lastOp: next.lastOp ?? null,
        updated: tick,
      });
      runtime.appendStoredDelta(record, deltas, tick);
      replaceRecordContents(record, next);
      pendingDropCells.length = 0;
      return;
    }
    runtime.saveRecord(next);
    replaceRecordContents(record, next);
    pendingDropCells.length = 0;
  }

  function persistProjectedCheckpoint(): void {
    if (runtime.checkpointEveryCells <= 0) return;
    if (processedCells - lastCheckpointProcessed < runtime.checkpointEveryCells) return;
    lastCheckpointProcessed = processedCells;
    const tick = runtime.host.currentTick();
    if (runtime.appendStoredDelta) {
      const deltas: PersistedDelta[] = [];
      if (pendingDropCells.length > 0) {
        const grouped = groupCellsIntoBoxes(pendingDropCells);
        deltas.push({ t: 'cuts', b: grouped.map((group) => boxToArray(group.box)) });
      }
      deltas.push({ t: 'fields', updated: tick });
      runtime.appendStoredDelta(record, deltas, tick);
      pendingDropCells.length = 0;
      return;
    }
    const copy = cloneInstance(record);
    applyEntryDrops(copy, dropCellsByEntry);
    copy.updated = tick;
    copy.resume = record.resume;
    copy.status = kind === 'demolish' ? 'demolishing' : 'restoring';
    runtime.saveRecord(copy);
  }

  function flushPending(writeBudget: { cells: number; calls: number }): boolean {
    if (pending.length === 0) return true;
    const entryIndexOfKey = new Map<string, number>();
    const positioned: PositionedCell[] = pending.map((cell) => {
      entryIndexOfKey.set(`${cell.x},${cell.y},${cell.z}`, cell.entryIndex);
      return { x: cell.x, y: cell.y, z: cell.z, value: cell.targetIndex };
    });
    const groups = groupCellsIntoBoxes(positioned);
    let consumedCells = 0;
    let stopped = false;
    for (const group of groups) {
      const volume = boxVolume(group.box);
      if (stopped || writeBudget.calls <= 0 || volume > writeBudget.cells) {
        stopped = true;
        continue;
      }
      const state = stateFromPalette(record, group.value);
      try {
        runtime.host.world.writeBox(group.box, state);
      } catch (error) {
        throw normalizeHostError(error, 'WRITE_FAILED');
      }
      writeBudget.calls--;
      writeBudget.cells -= volume;
      writtenCells += volume;
      consumedCells += volume;
      for (const cell of group.cells) {
        const key = `${cell.x},${cell.y},${cell.z}`;
        const entryIndex = entryIndexOfKey.get(key)!;
        markDrop(entryIndex, cell.x, cell.y, cell.z);
      }
    }
    if (consumedCells > 0) {
      const keep: PendingWrite[] = [];
      for (const cell of pending) {
        const key = `${cell.x},${cell.y},${cell.z}`;
        if (entryIndexOfKey.has(key)) {
          const dropSet = dropCellsByEntry.get(cell.entryIndex);
          if (dropSet?.has(key)) continue;
        }
        keep.push(cell);
      }
      pending = keep;
    }
    return pending.length === 0;
  }

  return createTickJob<ModifyOperationResult>({
    kind,
    host: runtime.host,
    totalCells,
    readProgress() {
      return { processedCells, writtenCells, skippedCells };
    },
    runSlice() {
      const writeBudget = {
        cells: runtime.limits.maxWritesPerTick,
        calls: runtime.limits.maxWriteCallsPerTick,
      };
      if (!flushPending(writeBudget)) return true;

      let reads = 0;
      let exhausted = false;
      while (
        reads < runtime.limits.maxReadsPerTick &&
        pending.length < runtime.limits.maxWritesPerTick
      ) {
        const cell = cursor.next();
        if (!cell) {
          exhausted = true;
          break;
        }
        reads++;
        processedCells++;

        if (isProtectedCell(runtime, cell.x, cell.y, cell.z)) {
          skip('protected', cell.index, cell.x, cell.y, cell.z, false);
          continue;
        }
        if (cell.outcome === 'unknown' && !runtime.allowUnknownOwnership) {
          skip('ownership-unknown', cell.index, cell.x, cell.y, cell.z, false);
          continue;
        }
        if (cell.outcome === 'unverified' && !runtime.allowUnverifiedOwnership) {
          skip('ownership-unverified', cell.index, cell.x, cell.y, cell.z, false);
          continue;
        }

        const prev =
          kind === 'restore' || snapshotComplete(record)
            ? snapshotLookup?.get(cell.x, cell.y, cell.z)
            : undefined;
        if (kind === 'restore' && !prev) {
          throw instanceError(
            'INVALID',
            `Snapshot is missing original state at ${cell.x},${cell.y},${cell.z}`,
          );
        }
        if (kind === 'demolish') {
          if (snapshotComplete(record)) {
            if (prev && sameState(prev.state, cell.state)) {
              skip('preexisting-same', cell.index, cell.x, cell.y, cell.z, true);
              continue;
            }
          } else if (baselineComplete) {
            if (baselineLookup?.has(cell.x, cell.y, cell.z)) {
              skip('preexisting-same', cell.index, cell.x, cell.y, cell.z, true);
              continue;
            }
          } else if (runtime.requirePriorBaseline) {
            skip('preexisting-unknown', cell.index, cell.x, cell.y, cell.z, false);
            continue;
          }
        }

        let current: BlockState;
        try {
          current = runtime.host.world.readBlock([cell.x, cell.y, cell.z], { checkRestore: false }).state;
        } catch (error) {
          throw normalizeHostError(error, 'WRITE_FAILED');
        }

        if (kind === 'demolish') {
          if (sameState(current, cell.state)) {
            if (sameState(cell.state, replacement)) {
              alreadyCells++;
              markDrop(cell.index, cell.x, cell.y, cell.z);
              continue;
            }
            pending.push({
              entryIndex: cell.index,
              x: cell.x,
              y: cell.y,
              z: cell.z,
              targetIndex: replacementIndex,
            });
            continue;
          }
          if (sameState(current, replacement)) {
            alreadyCells++;
            markDrop(cell.index, cell.x, cell.y, cell.z);
            continue;
          }
          skip('modified', cell.index, cell.x, cell.y, cell.z, true);
          continue;
        }

        // restore
        const original = prev!;
        if (sameState(current, cell.state)) {
          if (sameState(current, original.state)) {
            alreadyCells++;
            markDrop(cell.index, cell.x, cell.y, cell.z);
            continue;
          }
          pending.push({
            entryIndex: cell.index,
            x: cell.x,
            y: cell.y,
            z: cell.z,
            targetIndex: original.paletteIndex,
          });
          continue;
        }
        if (sameState(current, original.state)) {
          alreadyCells++;
          markDrop(cell.index, cell.x, cell.y, cell.z);
          continue;
        }
        skip('modified', cell.index, cell.x, cell.y, cell.z, true);
      }

      if (pending.length > 0) {
        flushPending(writeBudget);
      }
      if (pending.length > 0) return true;
      if (!exhausted) {
        persistProjectedCheckpoint();
        return true;
      }
      return false;
    },
    finish() {
      const tick = runtime.host.currentTick();
      persistOutcome('done', tick);
      return buildPartialResult();
    },
    cancelJob() {
      const tick = runtime.host.currentTick();
      persistOutcome('cancelled', tick, 'CANCELLED', 'Instance operation cancelled');
      return buildPartialResult();
    },
    failJob(error) {
      const tick = runtime.host.currentTick();
      persistOutcome('failed', tick, error.code, error.reason);
      return buildPartialResult();
    },
  });
}

/**
 * Split a clear box into horizontal chunk-column (16x16 X/Z) native fill boxes,
 * further split when a single column exceeds maxBoxVolume (normally tall slabs).
 */
export function planFastClearBoxes(
  box: Box,
  maxBoxVolume: number = FAST_CLEAR_MAX_BOX_VOLUME,
): Box[] {
  if (!Number.isSafeInteger(maxBoxVolume) || maxBoxVolume < 1)
    throw instanceError('INVALID', 'maxBoxVolume must be a positive safe integer');
  const boxes: Box[] = [];
  const cx0 = Math.floor(box.min[0] / FAST_CLEAR_CHUNK_SIZE);
  const cx1 = Math.floor((box.max[0] - 1) / FAST_CLEAR_CHUNK_SIZE);
  const cz0 = Math.floor(box.min[2] / FAST_CLEAR_CHUNK_SIZE);
  const cz1 = Math.floor((box.max[2] - 1) / FAST_CLEAR_CHUNK_SIZE);
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cz = cz0; cz <= cz1; cz++) {
      const clipped: Box = {
        min: [
          Math.max(box.min[0], cx * FAST_CLEAR_CHUNK_SIZE),
          box.min[1],
          Math.max(box.min[2], cz * FAST_CLEAR_CHUNK_SIZE),
        ],
        max: [
          Math.min(box.max[0], (cx + 1) * FAST_CLEAR_CHUNK_SIZE),
          box.max[1],
          Math.min(box.max[2], (cz + 1) * FAST_CLEAR_CHUNK_SIZE),
        ],
      };
      if (boxVolume(clipped) <= maxBoxVolume) {
        boxes.push(clipped);
        continue;
      }
      const stack: Box[] = [clipped];
      while (stack.length > 0) {
        const candidate = stack.pop()!;
        if (boxVolume(candidate) <= maxBoxVolume) {
          boxes.push(candidate);
          continue;
        }
        const [head, tail] = splitBoxForVolume(candidate, maxBoxVolume);
        if (tail) stack.push(tail);
        stack.push(head);
      }
    }
  }
  return boxes;
}

function createFastClearCore(box: Box, runtime: OperationRuntime) {
  const totalCells = boxVolume(box);
  const cellsPerTick = Math.max(
    1,
    runtime.limits.maxClearCellsPerTick ?? FAST_CLEAR_DEFAULT_CELLS_PER_TICK,
  );
  const maxBoxVolume = Math.min(FAST_CLEAR_MAX_BOX_VOLUME, cellsPerTick);
  const boxes = planFastClearBoxes(box, maxBoxVolume);
  const volumes = boxes.map((entry) => boxVolume(entry));
  let nextIndex = 0;
  let writtenCells = 0;
  let fillCalls = 0;
  return {
    totalCells,
    get writtenCells() {
      return writtenCells;
    },
    get fillCalls() {
      return fillCalls;
    },
    runSlice(): boolean {
      let cellsThisTick = 0;
      let callsThisTick = 0;
      while (
        nextIndex < boxes.length &&
        callsThisTick < runtime.limits.maxWriteCallsPerTick
      ) {
        const volume = volumes[nextIndex]!;
        if (cellsThisTick > 0 && cellsThisTick + volume > cellsPerTick) break;
        try {
          runtime.host.world.writeBox(boxes[nextIndex]!, AIR_STATE);
        } catch (error) {
          throw normalizeHostError(error, 'WRITE_FAILED');
        }
        nextIndex++;
        writtenCells += volume;
        cellsThisTick += volume;
        callsThisTick++;
        fillCalls++;
      }
      return nextIndex < boxes.length;
    },
  };
}

export function createClearOperation(
  box: Box,
  runtime: OperationRuntime,
): InstanceOperation<ClearOperationResult> {
  const core = createFastClearCore(box, runtime);
  const resultBox = cloneBox(box);
  function result(): ClearOperationResult {
    return {
      kind: 'clear',
      mode: 'fast-chunked',
      box: resultBox,
      totalCells: core.totalCells,
      writtenCells: core.writtenCells,
      fillCalls: core.fillCalls,
      ticks: 0,
      readCells: 0,
      verifiedCells: 0,
    };
  }
  return createTickJob<ClearOperationResult>({
    kind: 'clear',
    host: runtime.host,
    totalCells: core.totalCells,
    readProgress() {
      return { processedCells: core.writtenCells, writtenCells: core.writtenCells, skippedCells: 0 };
    },
    runSlice() {
      return core.runSlice();
    },
    finish() {
      return result();
    },
    cancelJob() {
      return result();
    },
    failJob() {
      // Clear operations are independent and have no persisted record.
      return result();
    },
  });
}

export function createForceClearOperation(
  record: PersistedInstance,
  box: Box,
  runtime: OperationRuntime,
  previousStatus: PersistedInstance['status'],
  startedTick: number,
): InstanceOperation<ForceClearResult> {
  const core = createFastClearCore(box, runtime);
  const resultBox = cloneBox(box);
  function result(status: string): ForceClearResult {
    const remainingCells = Math.max(0, core.totalCells - core.writtenCells);
    return {
      kind: 'force-clear',
      mode: 'force-clear',
      box: resultBox,
      totalCells: core.totalCells,
      writtenCells: core.writtenCells,
      fillCalls: core.fillCalls,
      ticks: 0,
      status,
      remainingCells,
      readCells: 0,
      verifiedCells: 0,
      warning: FORCE_CLEAR_WARNING,
    };
  }
  function applyOutcome(outcome: 'done' | 'cancelled' | 'failed', code?: string, reason?: string): void {
    const tick = runtime.host.currentTick();
    if (outcome === 'done') {
      const summary: OperationSummary = {
        kind: 'force-clear',
        outcome,
        startedTick,
        endedTick: tick,
        processedCells: core.writtenCells,
        writtenCells: core.writtenCells,
        skippedCells: 0,
        remainingCells: 0,
        ...(code ? { code } : {}),
        ...(reason ? { reason } : {}),
      };
      const nextBase: PersistedInstance = {
        ...record,
        entries: [],
        palette: [],
        snapshot: { requested: record.snapshot.requested, state: 'none', entries: [] },
        baseline: { state: 'none', same: [] },
        status: 'demolished',
        updated: tick,
        lastOp: summary,
      };
      delete nextBase.resume;
      delete nextBase.planned;
      delete nextBase.batches;
      const next = compactTerminalRecord(nextBase);
      runtime.saveRecord(next);
      replaceRecordContents(record, next);
      return;
    }
    const nextStatus = record.resume ?? previousStatus;
    const summary: OperationSummary = {
      kind: 'force-clear',
      outcome,
      startedTick,
      endedTick: tick,
      processedCells: core.writtenCells,
      writtenCells: core.writtenCells,
      skippedCells: 0,
      remainingCells: countRecordedCells(record).cells,
      ...(code ? { code } : {}),
      ...(reason ? { reason } : {}),
    };
    commitRecordDeltas(
      runtime,
      record,
      [
        {
          t: 'fields',
          status: nextStatus,
          resume: null,
          lastOp: summary,
          updated: tick,
        },
      ],
      tick,
    );
  }
  return createTickJob<ForceClearResult>({
    kind: 'force-clear',
    host: runtime.host,
    totalCells: core.totalCells,
    readProgress() {
      return { processedCells: core.writtenCells, writtenCells: core.writtenCells, skippedCells: 0 };
    },
    runSlice() {
      return core.runSlice();
    },
    finish() {
      applyOutcome('done');
      return result('demolished');
    },
    cancelJob() {
      applyOutcome('cancelled', 'CANCELLED', 'Instance force-clear operation cancelled');
      return result(record.status);
    },
    failJob(error) {
      applyOutcome('failed', error.code, error.reason);
      return result(record.status);
    },
  });
}

export function normalizeOperationError(error: unknown, fallback: InstanceErrorCode): InstanceError {
  if (error instanceof InstanceError) return error;
  if (isPlainObject(error) && typeof error.code === 'string' && typeof error.reason === 'string') {
    const code = error.code;
    if (
      code === 'INVALID' ||
      code === 'FORBIDDEN' ||
      code === 'NOT_FOUND' ||
      code === 'CONFLICT' ||
      code === 'BUSY' ||
      code === 'UNLOADED' ||
      code === 'CANCELLED' ||
      code === 'WRITE_FAILED'
    )
      return new InstanceError(code, error.reason);
  }
  return normalizeHostError(error, fallback);
}

export function stateKeyOf(state: BlockState): string {
  return stateKey(state);
}
