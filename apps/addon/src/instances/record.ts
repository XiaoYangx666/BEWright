import {
  type AppliedVerificationMode,
  type BlockState,
  type Box,
  type JsonValue,
  type Vec3,
  type VerificationMode,
  type WriteOutcome,
  boxFromArray,
  boxVolume,
  canonicalState,
  instanceError,
  intersectBoxes,
  isPlainObject,
  isSafeInteger,
  sameState,
  stateKey,
} from './types.js';
import type { InstanceStatus } from './types.js';
import { groupCellsIntoBoxes, subtractBox, type PositionedCell } from './plan.js';

export type PaletteEntry = {
  /** Block type id. */
  n: string;
  /** Primitive block states; omitted when empty. */
  s?: Record<string, string | number | boolean>;
};

export type PersistedWriteEntry = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  0 | 1 | 2,
];

export type PersistedSnapshotEntry = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export type PersistedPlannedBatch = {
  i: number;
  d: string;
  c?: number;
};

export type PersistedBatch = {
  i: number;
  d: string;
  /** Total recorded cells. */
  c: number;
  /** Confirmed cells. */
  k: number;
  /** Unverified cells. */
  u: number;
  /** Unknown cells. */
  x: number;
  o: WriteOutcome | 'mixed';
  /** Applied verification for this batch, when reported. */
  a?: AppliedVerificationMode;
  vc?: number;
  vf?: number;
};

export type SkipReason =
  | 'modified'
  | 'ownership-unverified'
  | 'ownership-unknown'
  | 'preexisting-same'
  | 'preexisting-unknown'
  | 'protected'
  | 'already';

export type OperationKind = 'snapshot' | 'baseline' | 'demolish' | 'restore' | 'clear' | 'force-clear';

export type PersistedSameBox = [number, number, number, number, number, number];

export type PersistedBaseline = {
  state: 'none' | 'capturing' | 'complete' | 'incomplete';
  same: PersistedSameBox[];
  reason?: string;
};

export type OperationSummary = {
  kind: OperationKind;
  outcome: 'done' | 'cancelled' | 'failed';
  startedTick: number;
  endedTick: number;
  processedCells: number;
  writtenCells: number;
  skippedCells: number;
  remainingCells?: number;
  skipped?: Partial<Record<SkipReason, number>>;
  code?: string;
  reason?: string;
};

/** Incremental persistence patch. Applied in order after the base record. */
export type PersistedFieldsPatch = {
  t: 'fields';
  updated?: number;
  status?: InstanceStatus;
  vmode?: VerificationMode;
  vapplied?: AppliedVerificationMode | null;
  vchecked?: number | null;
  vfailed?: number | null;
  finished?: number | null;
  resume?: InstanceStatus | null;
  stop?: { code: string; reason: string } | null;
  lastOp?: OperationSummary | null;
  stats?: JsonValue | null;
};

export type PersistedDelta =
  | { t: 'palette'; p: PaletteEntry[] }
  | { t: 'writes'; e: PersistedWriteEntry[] }
  | { t: 'batch'; b: PersistedBatch }
  | PersistedFieldsPatch
  | { t: 'cuts'; b: PersistedSameBox[] }
  | {
      t: 'snapshot-set';
      requested: boolean;
      state: 'none' | 'capturing' | 'complete' | 'incomplete';
      unsupportedCells?: number;
      reason?: string;
    }
  | { t: 'snapshot-entries'; e: PersistedSnapshotEntry[] }
  | {
      t: 'baseline-set';
      state: 'none' | 'capturing' | 'complete' | 'incomplete';
      reason?: string;
    }
  | { t: 'baseline-same'; b: PersistedSameBox[] };

export type PersistedInstance = {
  v: 1;
  id: string;
  taskId: string;
  digest: string;
  dimension: string;
  origin: Vec3;
  size: Vec3;
  bounds: Box | null;
  /** Number of cells in the submitted placement plan fills. */
  cells: number;
  /** Number of fills in the submitted placement plan. */
  fills: number;
  palette: PaletteEntry[];
  entries: PersistedWriteEntry[];
  snapshot: {
    requested: boolean;
    state: 'none' | 'capturing' | 'complete' | 'incomplete';
    entries: PersistedSnapshotEntry[];
    unsupportedCells?: number;
    reason?: string;
  };
  /** Compact pre-write ownership baseline (cells whose prior state already equaled the plan). */
  baseline?: PersistedBaseline;
  status: InstanceStatus;
  vmode: VerificationMode;
  vapplied?: AppliedVerificationMode;
  vchecked?: number;
  vfailed?: number;
  created: number;
  updated: number;
  createdMs?: number;
  finished?: number;
  meta?: JsonValue;
  source?: JsonValue;
  planned?: PersistedPlannedBatch[];
  batches?: PersistedBatch[];
  stop?: { code: string; reason: string };
  /** Build status to restore after an interrupted demolish/restore. */
  resume?: InstanceStatus;
  lastOp?: OperationSummary;
  stats?: JsonValue;
};

const VALID_OUTCOMES: ReadonlySet<string> = new Set(['confirmed', 'unverified', 'unknown']);
const VALID_STATUSES: ReadonlySet<string> = new Set([
  'building',
  'complete',
  'partial',
  'demolishing',
  'demolished',
  'restoring',
  'restored',
]);
const VALID_VERIFICATION: ReadonlySet<string> = new Set(['full', 'sample', 'auto', 'none']);

export function outcomeToCode(outcome: WriteOutcome): 0 | 1 | 2 {
  if (outcome === 'confirmed') return 0;
  if (outcome === 'unverified') return 1;
  if (outcome === 'unknown') return 2;
  throw instanceError('INVALID', `Unknown write outcome: ${String(outcome)}`);
}

export function codeToOutcome(code: 0 | 1 | 2): WriteOutcome {
  return code === 0 ? 'confirmed' : code === 1 ? 'unverified' : 'unknown';
}

export function stateFromPalette(record: Pick<PersistedInstance, 'palette'>, index: number): BlockState {
  const entry = record.palette[index];
  if (!entry) throw instanceError('INVALID', `Record palette index ${index} is missing`);
  return canonicalState({ name: entry.n, states: entry.s ?? {} });
}

export function paletteIndexOf(
  record: Pick<PersistedInstance, 'palette'>,
  state: BlockState,
): number {
  const canonical = canonicalState(state);
  for (let index = 0; index < record.palette.length; index++) {
    const entry = record.palette[index]!;
    if (sameState(canonical, { name: entry.n, states: entry.s ?? {} })) return index;
  }
  return -1;
}

export function ensurePaletteIndex(
  record: Pick<PersistedInstance, 'palette'>,
  state: BlockState,
): number {
  const canonical = canonicalState(state);
  const existing = paletteIndexOf(record, canonical);
  if (existing >= 0) return existing;
  const entry: PaletteEntry = { n: canonical.name };
  const keys = Object.keys(canonical.states ?? {});
  if (keys.length > 0) entry.s = { ...canonical.states };
  record.palette.push(entry);
  return record.palette.length - 1;
}

export function writeEntryBox(entry: PersistedWriteEntry): Box {
  return boxFromArray(entry);
}

export function snapshotEntryBox(entry: PersistedSnapshotEntry): Box {
  return boxFromArray(entry);
}

export function appendWriteEntry(
  record: PersistedInstance,
  box: Box,
  state: BlockState,
  outcome: WriteOutcome,
): PersistedWriteEntry {
  const paletteIndex = ensurePaletteIndex(record, state);
  const entry: PersistedWriteEntry = [
    box.min[0],
    box.min[1],
    box.min[2],
    box.max[0],
    box.max[1],
    box.max[2],
    paletteIndex,
    outcomeToCode(outcome),
  ];
  record.entries.push(entry);
  return entry;
}

/** Append a snapshot cuboid, merging adjacent Z runs with the same state. */
export function appendSnapshotBox(
  record: Pick<PersistedInstance, 'palette'>,
  entries: PersistedSnapshotEntry[],
  box: Box,
  state: BlockState,
): PersistedSnapshotEntry {
  const paletteIndex = ensurePaletteIndex(record, state);
  const last = entries[entries.length - 1];
  if (
    last &&
    last[6] === paletteIndex &&
    last[0] === box.min[0] &&
    last[1] === box.min[1] &&
    last[3] === box.max[0] &&
    last[4] === box.max[1] &&
    last[5] === box.min[2]
  ) {
    last[5] = box.max[2];
    return last;
  }
  const entry: PersistedSnapshotEntry = [
    box.min[0],
    box.min[1],
    box.min[2],
    box.max[0],
    box.max[1],
    box.max[2],
    paletteIndex,
  ];
  entries.push(entry);
  return entry;
}

/** Append a baseline same-state cuboid, merging adjacent Z runs. */
export function appendBaselineSameBox(
  entries: PersistedSameBox[],
  box: Box,
): PersistedSameBox {
  const last = entries[entries.length - 1];
  if (
    last &&
    last[0] === box.min[0] &&
    last[1] === box.min[1] &&
    last[3] === box.max[0] &&
    last[4] === box.max[1] &&
    last[5] === box.min[2]
  ) {
    last[5] = box.max[2];
    return last;
  }
  const entry: PersistedSameBox = [
    box.min[0],
    box.min[1],
    box.min[2],
    box.max[0],
    box.max[1],
    box.max[2],
  ];
  entries.push(entry);
  return entry;
}

export type WriteEntryView = Readonly<{
  index: number;
  box: Box;
  outcome: WriteOutcome;
  state: BlockState;
}>;

export function* writeEntries(record: PersistedInstance): Generator<WriteEntryView> {
  for (let index = 0; index < record.entries.length; index++) {
    const entry = record.entries[index]!;
    yield {
      index,
      box: writeEntryBox(entry),
      outcome: codeToOutcome(entry[7]),
      state: stateFromPalette(record, entry[6]),
    };
  }
}

export type RecordedCellCounts = Readonly<{
  boxes: number;
  cells: number;
  confirmedCells: number;
  unverifiedCells: number;
  unknownCells: number;
}>;

export function countRecordedCells(record: PersistedInstance): RecordedCellCounts {
  let boxes = 0;
  let cells = 0;
  let confirmedCells = 0;
  let unverifiedCells = 0;
  let unknownCells = 0;
  for (const entry of record.entries) {
    const volume = boxVolume(writeEntryBox(entry));
    boxes++;
    cells += volume;
    if (entry[7] === 0) confirmedCells += volume;
    else if (entry[7] === 1) unverifiedCells += volume;
    else unknownCells += volume;
  }
  return { boxes, cells, confirmedCells, unverifiedCells, unknownCells };
}

export function recordedBounds(record: PersistedInstance): Box | null {
  let bounds: Box | null = null;
  for (const entry of record.entries) {
    const box = writeEntryBox(entry);
    if (!bounds) bounds = { min: [...box.min] as Vec3, max: [...box.max] as Vec3 };
    else {
      for (let axis = 0; axis < 3; axis++) {
        bounds.min[axis] = Math.min(bounds.min[axis]!, box.min[axis]!);
        bounds.max[axis] = Math.max(bounds.max[axis]!, box.max[axis]!);
      }
    }
  }
  return bounds;
}

export type BoxOverlap = Readonly<{
  /** Intersection boxes found against owned write entries. */
  boxes: Box[];
  cells: number;
}>;

export function overlapWithRecord(record: PersistedInstance, target: Box): BoxOverlap {
  const boxes: Box[] = [];
  let cells = 0;
  for (const entry of record.entries) {
    const overlap = intersectBoxes(writeEntryBox(entry), target);
    if (!overlap) continue;
    boxes.push(overlap);
    cells += boxVolume(overlap);
  }
  return { boxes, cells };
}

/**
 * Transfer ownership out of `record`: subtract `box` from every owned write
 * entry. Returns true when any entry changed.
 */
export function subtractBoxFromRecord(record: PersistedInstance, box: Box): boolean {
  let changed = false;
  const next: PersistedWriteEntry[] = [];
  for (const entry of record.entries) {
    const entryBox = writeEntryBox(entry);
    if (!intersectBoxes(entryBox, box)) {
      next.push(entry);
      continue;
    }
    changed = true;
    for (const remainder of subtractBox(entryBox, box)) {
      next.push([
        remainder.min[0],
        remainder.min[1],
        remainder.min[2],
        remainder.max[0],
        remainder.max[1],
        remainder.max[2],
        entry[6],
        entry[7],
      ]);
    }
  }
  if (changed) record.entries = next;
  return changed;
}

/**
 * Account for a new instance write against an older record. Cells whose old
 * expected state differs from the new state lose old ownership; same-state
 * cells are preserved when `cellUnchanged` reports that the new write was a
 * no-op there (for example the new record's pre-write baseline already saw
 * the target state), so same-material overwrite cannot drop real ownership or
 * claim pre-existing blocks.
 */
export function subtractWriteFromRecord(
  record: PersistedInstance,
  box: Box,
  state: BlockState,
  cellUnchanged?: (x: number, y: number, z: number) => boolean,
): boolean {
  let changed = false;
  const next: PersistedWriteEntry[] = [];
  for (const entry of record.entries) {
    const entryBox = writeEntryBox(entry);
    const overlap = intersectBoxes(entryBox, box);
    if (!overlap) {
      next.push(entry);
      continue;
    }
    const sameStateEntry = sameState(stateFromPalette(record, entry[6]), state);
    if (!sameStateEntry || !cellUnchanged) {
      changed = true;
      for (const remainder of subtractBox(entryBox, box)) {
        next.push([
          remainder.min[0],
          remainder.min[1],
          remainder.min[2],
          remainder.max[0],
          remainder.max[1],
          remainder.max[2],
          entry[6],
          entry[7],
        ]);
      }
      continue;
    }
    const changedCells: PositionedCell[] = [];
    for (let x = overlap.min[0]; x < overlap.max[0]; x++) {
      for (let y = overlap.min[1]; y < overlap.max[1]; y++) {
        for (let z = overlap.min[2]; z < overlap.max[2]; z++) {
          if (!cellUnchanged(x, y, z)) changedCells.push({ x, y, z, value: 0 });
        }
      }
    }
    if (changedCells.length === 0) {
      next.push(entry);
      continue;
    }
    changed = true;
    let boxes: Box[] = [entryBox];
    for (const grouped of groupCellsIntoBoxes(changedCells)) {
      const nextBoxes: Box[] = [];
      for (const current of boxes) {
        for (const remainder of subtractBox(current, grouped.box)) nextBoxes.push(remainder);
      }
      boxes = nextBoxes;
    }
    for (const remainder of boxes) {
      next.push([
        remainder.min[0],
        remainder.min[1],
        remainder.min[2],
        remainder.max[0],
        remainder.max[1],
        remainder.max[2],
        entry[6],
        entry[7],
      ]);
    }
  }
  if (changed) record.entries = next;
  return changed;
}

export function subtractBoxesFromRecord(record: PersistedInstance, boxes: readonly Box[]): boolean {
  let changed = false;
  for (const box of boxes) {
    if (subtractBoxFromRecord(record, box)) changed = true;
  }
  return changed;
}

function parseCellKey(key: string): [number, number, number] {
  const parts = key.split(',');
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

/**
 * Drop cells recorded as resolved from owned entries. Cells not present in
 * `dropCellsByEntry` remain untouched, preserving unresolved conflicts.
 */
export function applyEntryDrops(
  record: PersistedInstance,
  dropCellsByEntry: ReadonlyMap<number, ReadonlySet<string>>,
): void {
  if (dropCellsByEntry.size === 0) return;
  const next: PersistedWriteEntry[] = [];
  for (let index = 0; index < record.entries.length; index++) {
    const entry = record.entries[index]!;
    const dropSet = dropCellsByEntry.get(index);
    if (!dropSet || dropSet.size === 0) {
      next.push(entry);
      continue;
    }
    const entryBox = writeEntryBox(entry);
    const volume = boxVolume(entryBox);
    if (dropSet.size >= volume) continue;
    const cells: PositionedCell[] = [];
    for (const key of dropSet) {
      const [x, y, z] = parseCellKey(key);
      cells.push({ x, y, z, value: 0 });
    }
    let boxes: Box[] = [entryBox];
    for (const grouped of groupCellsIntoBoxes(cells)) {
      const nextBoxes: Box[] = [];
      for (const current of boxes) {
        for (const remainder of subtractBox(current, grouped.box)) nextBoxes.push(remainder);
      }
      boxes = nextBoxes;
    }
    for (const remainder of boxes) {
      next.push([
        remainder.min[0],
        remainder.min[1],
        remainder.min[2],
        remainder.max[0],
        remainder.max[1],
        remainder.max[2],
        entry[6],
        entry[7],
      ]);
    }
  }
  record.entries = next;
}

function validatePaletteDeltaEntry(raw: unknown): PaletteEntry {
  if (!isPlainObject(raw) || typeof raw.n !== 'string' || raw.n.length === 0)
    throw new Error('Instance delta palette entry is invalid');
  if (raw.s !== undefined && !isPlainObject(raw.s))
    throw new Error('Instance delta palette states are invalid');
  const entry: PaletteEntry = { n: raw.n };
  if (raw.s !== undefined) {
    const states: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(raw.s)) {
      const value = raw.s[key];
      if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number')
        throw new Error('Instance delta palette state value is invalid');
      states[key] = value;
    }
    entry.s = states;
  }
  return entry;
}

function validateDeltaWriteEntry(raw: unknown, paletteLength: number): PersistedWriteEntry {
  if (!isNumberArray(raw, 8)) throw new Error('Instance delta write entry is invalid');
  if (raw[6]! < 0 || raw[6]! >= paletteLength)
    throw new Error('Instance delta palette index is out of range');
  if (raw[7] !== 0 && raw[7] !== 1 && raw[7] !== 2)
    throw new Error('Instance delta outcome code is invalid');
  for (let axis = 0; axis < 3; axis++) {
    if (raw[axis]! >= raw[axis + 3]!) throw new Error('Instance delta write box is empty');
  }
  return raw as PersistedWriteEntry;
}

function validateDeltaSnapshotEntry(raw: unknown, paletteLength: number): PersistedSnapshotEntry {
  if (!isNumberArray(raw, 7)) throw new Error('Instance delta snapshot entry is invalid');
  if (raw[6]! < 0 || raw[6]! >= paletteLength)
    throw new Error('Instance delta snapshot palette index is out of range');
  for (let axis = 0; axis < 3; axis++) {
    if (raw[axis]! >= raw[axis + 3]!) throw new Error('Instance delta snapshot box is empty');
  }
  return raw as PersistedSnapshotEntry;
}

function validateDeltaSameBox(raw: unknown): PersistedSameBox {
  if (!isNumberArray(raw, 6)) throw new Error('Instance delta box is invalid');
  for (let axis = 0; axis < 3; axis++) {
    if (raw[axis]! >= raw[axis + 3]!) throw new Error('Instance delta box is empty');
  }
  return raw as PersistedSameBox;
}

function validateDeltaBatch(raw: unknown): PersistedBatch {
  if (!isPlainObject(raw) || !isSafeInteger(raw.i) || raw.i < 0 || typeof raw.d !== 'string')
    throw new Error('Instance delta batch entry is invalid');
  if (typeof raw.o !== 'string' || !(VALID_OUTCOMES.has(raw.o) || raw.o === 'mixed'))
    throw new Error('Instance delta batch outcome is invalid');
  if (
    !isSafeInteger(raw.c) ||
    raw.c < 0 ||
    !isSafeInteger(raw.k) ||
    raw.k < 0 ||
    !isSafeInteger(raw.u) ||
    raw.u < 0 ||
    !isSafeInteger(raw.x) ||
    raw.x < 0
  )
    throw new Error('Instance delta batch counts are invalid');
  return raw as PersistedBatch;
}

function validSnapshotState(value: unknown): value is 'none' | 'capturing' | 'complete' | 'incomplete' {
  return value === 'none' || value === 'capturing' || value === 'complete' || value === 'incomplete';
}

function validStatus(value: unknown): value is InstanceStatus {
  return typeof value === 'string' && VALID_STATUSES.has(value);
}

/**
 * Apply one validated incremental delta to a record in memory. The store
 * verifies checksums before calling this; this function still validates shape
 * so corrupted or forged deltas fail closed.
 */
export function applyPersistedDelta(record: PersistedInstance, rawDelta: unknown): void {
  if (!isPlainObject(rawDelta) || typeof rawDelta.t !== 'string')
    throw new Error('Instance delta must be an object with a type');
  switch (rawDelta.t) {
    case 'palette': {
      if (!Array.isArray(rawDelta.p) || rawDelta.p.length > 65_536)
        throw new Error('Instance delta palette is invalid');
      for (const rawEntry of rawDelta.p) record.palette.push(validatePaletteDeltaEntry(rawEntry));
      return;
    }
    case 'writes': {
      if (!Array.isArray(rawDelta.e)) throw new Error('Instance delta writes are invalid');
      for (const rawEntry of rawDelta.e)
        record.entries.push(validateDeltaWriteEntry(rawEntry, record.palette.length));
      return;
    }
    case 'batch': {
      const batch = validateDeltaBatch(rawDelta.b);
      if ((record.batches?.length ?? 0) >= 65_536) throw new Error('Instance delta batches are too large');
      (record.batches ??= []).push(batch);
      return;
    }
    case 'fields': {
      const allowed = new Set([
        't',
        'updated',
        'status',
        'vmode',
        'vapplied',
        'vchecked',
        'vfailed',
        'finished',
        'resume',
        'stop',
        'lastOp',
        'stats',
      ]);
      for (const key of Object.keys(rawDelta))
        if (!allowed.has(key)) throw new Error(`Unknown instance delta field: ${key}`);
      if (rawDelta.updated !== undefined) {
        if (!isSafeInteger(rawDelta.updated)) throw new Error('Instance delta updated tick is invalid');
        record.updated = rawDelta.updated;
      }
      if (rawDelta.status !== undefined) {
        if (!validStatus(rawDelta.status)) throw new Error('Instance delta status is invalid');
        record.status = rawDelta.status;
      }
      if (rawDelta.vmode !== undefined) {
        if (typeof rawDelta.vmode !== 'string' || !VALID_VERIFICATION.has(rawDelta.vmode))
          throw new Error('Instance delta verification mode is invalid');
        record.vmode = rawDelta.vmode as VerificationMode;
      }
      if (rawDelta.vapplied !== undefined) {
        if (rawDelta.vapplied === null) delete record.vapplied;
        else {
          if (
            typeof rawDelta.vapplied !== 'string' ||
            !VALID_VERIFICATION.has(rawDelta.vapplied) ||
            rawDelta.vapplied === 'auto'
          )
            throw new Error('Instance delta applied verification mode is invalid');
          record.vapplied = rawDelta.vapplied as AppliedVerificationMode;
        }
      }
      if (rawDelta.vchecked !== undefined) {
        if (rawDelta.vchecked === null) delete record.vchecked;
        else {
          if (!isSafeInteger(rawDelta.vchecked) || rawDelta.vchecked < 0)
            throw new Error('Instance delta checked cells is invalid');
          record.vchecked = rawDelta.vchecked;
        }
      }
      if (rawDelta.vfailed !== undefined) {
        if (rawDelta.vfailed === null) delete record.vfailed;
        else {
          if (!isSafeInteger(rawDelta.vfailed) || rawDelta.vfailed < 0)
            throw new Error('Instance delta failed cells is invalid');
          record.vfailed = rawDelta.vfailed;
        }
      }
      if (rawDelta.finished !== undefined) {
        if (rawDelta.finished === null) delete record.finished;
        else {
          if (!isSafeInteger(rawDelta.finished)) throw new Error('Instance delta finished tick is invalid');
          record.finished = rawDelta.finished;
        }
      }
      if (rawDelta.resume !== undefined) {
        if (rawDelta.resume === null) delete record.resume;
        else {
          if (!validStatus(rawDelta.resume)) throw new Error('Instance delta resume status is invalid');
          record.resume = rawDelta.resume;
        }
      }
      if (rawDelta.stop !== undefined) {
        if (rawDelta.stop === null) delete record.stop;
        else {
          const stop = rawDelta.stop;
          if (!isPlainObject(stop) || typeof stop.code !== 'string' || typeof stop.reason !== 'string')
            throw new Error('Instance delta stop reason is invalid');
          record.stop = { code: stop.code, reason: stop.reason };
        }
      }
      if (rawDelta.lastOp !== undefined) {
        if (rawDelta.lastOp === null) delete record.lastOp;
        else {
          if (!isPlainObject(rawDelta.lastOp) || typeof rawDelta.lastOp.kind !== 'string')
            throw new Error('Instance delta last operation is invalid');
          record.lastOp = rawDelta.lastOp as OperationSummary;
        }
      }
      if (rawDelta.stats !== undefined) {
        if (rawDelta.stats === null) delete record.stats;
        else record.stats = rawDelta.stats as JsonValue;
      }
      return;
    }
    case 'cuts': {
      if (!Array.isArray(rawDelta.b)) throw new Error('Instance delta cuts are invalid');
      const boxes = rawDelta.b.map((rawBox) => boxFromArray(validateDeltaSameBox(rawBox)));
      subtractBoxesFromRecord(record, boxes);
      return;
    }
    case 'snapshot-set': {
      if (typeof rawDelta.requested !== 'boolean' || !validSnapshotState(rawDelta.state))
        throw new Error('Instance delta snapshot state is invalid');
      if (rawDelta.unsupportedCells !== undefined) {
        if (!isSafeInteger(rawDelta.unsupportedCells) || rawDelta.unsupportedCells < 0)
          throw new Error('Instance delta snapshot unsupported cells is invalid');
      }
      if (rawDelta.reason !== undefined && typeof rawDelta.reason !== 'string')
        throw new Error('Instance delta snapshot reason is invalid');
      record.snapshot = {
        requested: rawDelta.requested,
        state: rawDelta.state,
        entries: [],
        ...(rawDelta.unsupportedCells !== undefined ? { unsupportedCells: rawDelta.unsupportedCells } : {}),
        ...(rawDelta.reason !== undefined ? { reason: rawDelta.reason } : {}),
      };
      return;
    }
    case 'snapshot-entries': {
      if (!Array.isArray(rawDelta.e)) throw new Error('Instance delta snapshot entries are invalid');
      for (const rawEntry of rawDelta.e)
        record.snapshot.entries.push(validateDeltaSnapshotEntry(rawEntry, record.palette.length));
      return;
    }
    case 'baseline-set': {
      if (!validSnapshotState(rawDelta.state)) throw new Error('Instance delta baseline state is invalid');
      if (rawDelta.reason !== undefined && typeof rawDelta.reason !== 'string')
        throw new Error('Instance delta baseline reason is invalid');
      record.baseline = {
        state: rawDelta.state,
        same: [],
        ...(rawDelta.reason !== undefined ? { reason: rawDelta.reason } : {}),
      };
      return;
    }
    case 'baseline-same': {
      if (!Array.isArray(rawDelta.b)) throw new Error('Instance delta baseline boxes are invalid');
      record.baseline ??= { state: 'none', same: [] };
      record.baseline.same ??= [];
      for (const rawBox of rawDelta.b) record.baseline.same.push(validateDeltaSameBox(rawBox));
      return;
    }
    default:
      throw new Error(`Unknown instance delta type: ${rawDelta.t}`);
  }
}

/** Plan the exact boxes to subtract from a record for one instance write. */
export function planSubtractWriteFromRecord(
  record: PersistedInstance,
  box: Box,
  state: BlockState,
  cellUnchanged?: (x: number, y: number, z: number) => boolean,
): { changed: boolean; boxes: Box[] } {
  const boxes: Box[] = [];
  for (const entry of record.entries) {
    const entryBox = writeEntryBox(entry);
    const overlap = intersectBoxes(entryBox, box);
    if (!overlap) continue;
    const sameStateEntry = sameState(stateFromPalette(record, entry[6]), state);
    if (!sameStateEntry || !cellUnchanged) {
      boxes.push(overlap);
      continue;
    }
    const changedCells: PositionedCell[] = [];
    for (let x = overlap.min[0]; x < overlap.max[0]; x++) {
      for (let y = overlap.min[1]; y < overlap.max[1]; y++) {
        for (let z = overlap.min[2]; z < overlap.max[2]; z++) {
          if (!cellUnchanged(x, y, z)) changedCells.push({ x, y, z, value: 0 });
        }
      }
    }
    for (const grouped of groupCellsIntoBoxes(changedCells)) boxes.push(grouped.box);
  }
  return { changed: boxes.length > 0, boxes };
}

/**
 * Reclaim ownership/snapshot/baseline/plan history for a terminal record with
 * no remaining cells. The returned record is a new object; the input is not
 * mutated.
 */
export function compactTerminalRecord(record: PersistedInstance): PersistedInstance {
  const next: PersistedInstance = {
    ...record,
    entries: [],
    palette: [],
    snapshot: { requested: record.snapshot.requested, state: 'none', entries: [] },
    baseline: { state: 'none', same: [] },
  };
  delete next.planned;
  delete next.batches;
  delete next.resume;
  return next;
}

/**
 * Compact a completed/failed/partial build record while retaining ownership
 * entries and the snapshot/baseline data still needed by future operations.
 */
export function compactCompletedRecord(record: PersistedInstance): PersistedInstance {
  if (record.entries.length === 0) return compactTerminalRecord(record);
  const next: PersistedInstance = { ...record };
  delete next.planned;
  delete next.batches;
  delete next.resume;
  if (next.snapshot.state === 'none') next.snapshot = { requested: next.snapshot.requested, state: 'none', entries: [] };
  if (next.baseline && next.baseline.state === 'none' && next.baseline.same.length === 0)
    delete next.baseline;

  // Drop palette entries no longer referenced by ownership or snapshot data.
  const used = new Set<number>();
  for (const entry of next.entries) used.add(entry[6]);
  if (next.snapshot.state === 'complete') for (const entry of next.snapshot.entries) used.add(entry[6]);
  if (used.size > 0 && used.size < next.palette.length) {
    const remap = new Map<number, number>();
    const palette: PaletteEntry[] = [];
    for (let oldIndex = 0; oldIndex < next.palette.length; oldIndex++) {
      if (!used.has(oldIndex)) continue;
      remap.set(oldIndex, palette.length);
      palette.push(next.palette[oldIndex]!);
    }
    next.palette = palette;
    next.entries = next.entries.map((entry) => {
      const mapped = remap.get(entry[6]);
      if (mapped === undefined) throw new Error('Instance write entry references a missing palette state');
      if (mapped === entry[6]) return entry;
      return [
        entry[0],
        entry[1],
        entry[2],
        entry[3],
        entry[4],
        entry[5],
        mapped,
        entry[7],
      ];
    });
    if (next.snapshot.state === 'complete') {
      next.snapshot = {
        ...next.snapshot,
        entries: next.snapshot.entries.map((entry) => {
          const mapped = remap.get(entry[6]);
          if (mapped === undefined) throw new Error('Instance snapshot entry references a missing palette state');
          if (mapped === entry[6]) return entry;
          return [entry[0], entry[1], entry[2], entry[3], entry[4], entry[5], mapped];
        }),
      };
    }
  }
  return next;
}

/** Replace a live record object in place after a successful compact save. */
export function replaceRecordContents(target: PersistedInstance, source: PersistedInstance): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete (target as unknown as Record<string, unknown>)[key];
  }
  for (const key of Object.keys(source))
    (target as unknown as Record<string, unknown>)[key] = (source as unknown as Record<string, unknown>)[key];
}

export function serializeInstance(record: PersistedInstance): string {
  return JSON.stringify(record);
}

function isNumberArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(isSafeInteger);
}

export function deserializeInstance(text: string): PersistedInstance {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Instance record is not valid JSON');
  }
  if (!isPlainObject(raw)) throw new Error('Instance record must be an object');
  if (raw.v !== 1) throw new Error('Instance record version is unsupported');
  if (typeof raw.id !== 'string' || raw.id.length === 0) throw new Error('Instance record id is invalid');
  if (typeof raw.taskId !== 'string') throw new Error('Instance record taskId is invalid');
  if (typeof raw.digest !== 'string') throw new Error('Instance record digest is invalid');
  if (typeof raw.dimension !== 'string') throw new Error('Instance record dimension is invalid');
  if (!Array.isArray(raw.origin) || raw.origin.length !== 3 || !raw.origin.every(isSafeInteger))
    throw new Error('Instance record origin is invalid');
  if (!Array.isArray(raw.size) || raw.size.length !== 3 || !raw.size.every(isSafeInteger))
    throw new Error('Instance record size is invalid');
  if (raw.bounds !== null) {
    if (!isPlainObject(raw.bounds)) throw new Error('Instance record bounds is invalid');
    const bounds = raw.bounds as { min?: unknown; max?: unknown };
    if (!Array.isArray(bounds.min) || !bounds.min.every(isSafeInteger))
      throw new Error('Instance record bounds.min is invalid');
    if (!Array.isArray(bounds.max) || !bounds.max.every(isSafeInteger))
      throw new Error('Instance record bounds.max is invalid');
  }
  if (!isSafeInteger(raw.cells) || !isSafeInteger(raw.fills))
    throw new Error('Instance record plan counts are invalid');
  if (!Array.isArray(raw.palette)) throw new Error('Instance record palette is invalid');
  for (const entry of raw.palette) {
    if (!isPlainObject(entry) || typeof entry.n !== 'string')
      throw new Error('Instance record palette entry is invalid');
    if (entry.s !== undefined && !isPlainObject(entry.s))
      throw new Error('Instance record palette states are invalid');
  }
  if (!Array.isArray(raw.entries)) throw new Error('Instance record entries are invalid');
  for (const entry of raw.entries) {
    if (!isNumberArray(entry, 8)) throw new Error('Instance record write entry is invalid');
    if (entry[6]! < 0 || entry[6]! >= (raw.palette as unknown[]).length)
      throw new Error('Instance record palette index is out of range');
    if (entry[7] !== 0 && entry[7] !== 1 && entry[7] !== 2)
      throw new Error('Instance record outcome code is invalid');
    for (let axis = 0; axis < 3; axis++) {
      if (entry[axis]! >= entry[axis + 3]!) throw new Error('Instance record write box is empty');
    }
  }
  if (!isPlainObject(raw.snapshot)) throw new Error('Instance record snapshot is invalid');
  if (typeof raw.snapshot.requested !== 'boolean') throw new Error('Instance snapshot flag is invalid');
  if (
    raw.snapshot.state !== 'none' &&
    raw.snapshot.state !== 'capturing' &&
    raw.snapshot.state !== 'complete' &&
    raw.snapshot.state !== 'incomplete'
  )
    throw new Error('Instance snapshot state is invalid');
  if (!Array.isArray(raw.snapshot.entries)) throw new Error('Instance snapshot entries are invalid');
  for (const entry of raw.snapshot.entries) {
    if (!isNumberArray(entry, 7)) throw new Error('Instance snapshot entry is invalid');
    if (entry[6]! < 0 || entry[6]! >= (raw.palette as unknown[]).length)
      throw new Error('Instance snapshot palette index is out of range');
  }
  if (raw.baseline !== undefined) {
    if (!isPlainObject(raw.baseline)) throw new Error('Instance baseline is invalid');
    if (
      raw.baseline.state !== 'none' &&
      raw.baseline.state !== 'capturing' &&
      raw.baseline.state !== 'complete' &&
      raw.baseline.state !== 'incomplete'
    )
      throw new Error('Instance baseline state is invalid');
    if (!Array.isArray(raw.baseline.same)) throw new Error('Instance baseline boxes are invalid');
    for (const entry of raw.baseline.same) {
      if (!isNumberArray(entry, 6)) throw new Error('Instance baseline box is invalid');
      for (let axis = 0; axis < 3; axis++) {
        if (entry[axis]! >= entry[axis + 3]!) throw new Error('Instance baseline box is empty');
      }
    }
  }
  if (typeof raw.status !== 'string' || !VALID_STATUSES.has(raw.status))
    throw new Error('Instance record status is invalid');
  if (typeof raw.vmode !== 'string' || !VALID_VERIFICATION.has(raw.vmode))
    throw new Error('Instance verification mode is invalid');
  if (raw.vapplied !== undefined && (typeof raw.vapplied !== 'string' || !VALID_VERIFICATION.has(raw.vapplied) || raw.vapplied === 'auto'))
    throw new Error('Instance applied verification mode is invalid');
  if (!isSafeInteger(raw.created) || !isSafeInteger(raw.updated))
    throw new Error('Instance record timestamps are invalid');
  if (raw.batches !== undefined) {
    if (!Array.isArray(raw.batches)) throw new Error('Instance batches are invalid');
    for (const batch of raw.batches) {
      if (!isPlainObject(batch) || !isSafeInteger(batch.i) || typeof batch.d !== 'string')
        throw new Error('Instance batch entry is invalid');
      if (typeof batch.o !== 'string' || !(VALID_OUTCOMES.has(batch.o) || batch.o === 'mixed'))
        throw new Error('Instance batch outcome is invalid');
      if (!isSafeInteger(batch.c) || !isSafeInteger(batch.k) || !isSafeInteger(batch.u) || !isSafeInteger(batch.x))
        throw new Error('Instance batch counts are invalid');
    }
  }
  return raw as PersistedInstance;
}

export function cloneInstance(record: PersistedInstance): PersistedInstance {
  return deserializeInstance(serializeInstance(record));
}

export function stateKeyForPalette(record: Pick<PersistedInstance, 'palette'>, index: number): string {
  return stateKey(stateFromPalette(record, index));
}

export function paletteStateKeyList(record: Pick<PersistedInstance, 'palette'>): string[] {
  return record.palette.map((entry) => stateKey({ name: entry.n, states: entry.s ?? {} }));
}
