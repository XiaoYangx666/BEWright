import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import { mergeGridCuboids } from '@bewright/core';
import { CHUNK, generateBuildingSteps } from '@bewright/runtime';
import type { Box, BuildingDefinition, GeneratedBuilding, State, Vec3 } from '@bewright/runtime';

/** Requested verification policy for writes (`auto` resolves by model size). */
export type BuildVerificationMode = 'full' | 'sample' | 'auto' | 'none';
/** Verification policy actually applied to fill calls. */
export type AppliedVerificationMode = Exclude<BuildVerificationMode, 'auto'>;

export type BuildVerificationStats = Readonly<{
  requested: BuildVerificationMode;
  applied: AppliedVerificationMode;
  checkedCells: number;
  failedCells: number;
}>;

export type FillVerificationResult = Readonly<{
  checkedCells: number;
  failedCells: number;
  failure?: string;
}>;

/** Machine-readable failure categories of a write job. */
export type BuildErrorCode = 'CANCELLED' | 'INVALID' | 'UNLOADED' | 'WRITE_FAILED';

/** Lifecycle phases reported through `BuildJob.progress`. */
export type BuildPhase = 'validating' | 'generating' | 'writing' | 'done' | 'cancelled' | 'failed';

/** Cumulative counters reported by a completed or failed job. */
export type BuildStats = Readonly<{
  blocksWritten: number;
  fillCalls: number;
  retries: number;
  ticks: number;
  /** Number of merged world-chunk-clipped cuboids before budget splitting. */
  mergedBoxes?: number;
  verification?: BuildVerificationStats;
}>;

/** Live progress view; the same object is updated as the job advances. */
export type BuildProgress = Readonly<{
  phase: BuildPhase;
  blocksWritten: number;
  totalBlocks: number;
  generationSteps: number;
}>;

export type BuildLimits = Readonly<{
  blocksPerTick?: number;
  callsPerTick?: number;
  stepsPerTick?: number;
  maxSteps?: number;
  maxChunkRetries?: number;
  maxBlocks?: number;
}>;

/**
 * One successful world-space box after verification (or with `none`). For
 * hybrid PlacementPlan list fills, each member small box gets its own record
 * while sharing the batch's cumulative `fillCalls`.
 */
export type BuildWriteRecord = Readonly<{
  /** Half-open world-space cuboid actually filled. */
  bounds: Box;
  state: State;
  blocks: number;
  /** Cumulative blocks written after this fill. */
  blocksWritten: number;
  /** Cumulative fill calls including this fill. */
  fillCalls: number;
  verification: BuildVerificationStats;
}>;

/**
 * Optional additive host hooks for callers that persist per-shard write records
 * (for example the instance store). Hooks run synchronously inside the build
 * tick; a throwing hook fails the job after the write has already happened.
 * After a hybrid list fill, every member box in that already-written batch is
 * still reported (and counted in stats) before the first hook error fails the
 * job or a cancellation settles it.
 */
export type BuildHooks = Readonly<{
  onBoxWritten?: (record: BuildWriteRecord) => void;
}>;

export type BuildOptions = Readonly<{
  dimension: Dimension;
  origin: Vector3;
  allowedBounds: Box;
  params?: Readonly<Record<string, string | number | boolean>>;
  limits?: BuildLimits;
  /** Read-back verification after each fill; defaults to `full`. */
  verification?: BuildVerificationMode;
  /** Optional per-shard write observer used by host persistence layers. */
  hooks?: BuildHooks;
}>;

/** Write order for placement plans. `layer` preserves the legacy global layer order. */
export type PlacementWriteOrder = 'layer' | 'chunk';
/** Native write batching strategy for placement plans. */
export type PlacementBatchMode = 'boxes' | 'hybrid';

/** Options for `startPlacement`: BuildOptions without runtime parameter generation. */
export type PlacementOptions = Omit<BuildOptions, 'params'> &
  Readonly<{
    /**
     * `layer` (default) writes globally bottom-up (legacy compatible).
     * `chunk` groups by horizontal chunk column and writes each column bottom-up.
     */
    order?: PlacementWriteOrder;
    /**
     * `boxes` (default) writes one native BlockVolume fill per box.
     * `hybrid` groups bounded sparse small boxes (same chunk/permutation, or
     * consecutive same-layer runs for `order: 'layer'`) into ListBlockVolume
     * fills while keeping large boxes as BlockVolume fills.
     */
    batchMode?: PlacementBatchMode;
  }>;
/** Alias kept for callers that prefer an explicit build-placement name. */
export type BuildPlacementOptions = PlacementOptions;

export type BuildResult = Readonly<{
  /** Half-open range of world cells actually written; `null` for an empty model. */
  bounds: Box | null;
  /** Named generator anchors translated into world coordinates. */
  anchors: Readonly<Record<string, Vector3>>;
  stats: BuildStats;
}>;

export type BuildHost = Readonly<{
  nextTick: (fn: () => void) => void;
  resolve: (state: State) => BlockPermutation;
  fill: (
    dimension: Dimension,
    min: Vector3,
    maxInclusive: Vector3,
    block: BlockPermutation,
    verification?: AppliedVerificationMode,
  ) => FillVerificationResult | void;
  /**
   * Optional sparse list fill used by `batchMode: 'hybrid'`. When absent,
   * hybrid mode safely falls back to box fills.
   */
  fillList?: (
    dimension: Dimension,
    locations: readonly Vector3[],
    block: BlockPermutation,
    verification?: AppliedVerificationMode,
  ) => FillVerificationResult | void;
  isUnloaded: (error: unknown) => boolean;
  /** Optional host hook used to settle a job when shared scheduling fails. */
  registerFailure?: (fail: (error: unknown) => void) => void;
}>;

export type BuildJob = Readonly<{
  cancel(): void;
  readonly done: Promise<BuildResult>;
  readonly progress: BuildProgress;
}>;

export type BuildErrorDetails = Readonly<{
  location?: Vector3;
  phase?: BuildPhase;
  cause?: unknown;
}>;

/** Error rejected through `BuildJob.done` (or thrown for synchronous option errors). */
export class BuildError extends Error {
  readonly code: BuildErrorCode;
  readonly stats: BuildStats;
  readonly location?: Vector3;
  readonly reason: string;
  readonly phase?: BuildPhase;

  constructor(code: BuildErrorCode, reason: string, stats: BuildStats, details: BuildErrorDetails = {}) {
    super(reason, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'BuildError';
    this.code = code;
    this.stats = Object.freeze({ ...stats });
    this.reason = reason;
    this.phase = details.phase;
    if (details.location) {
      const { x, y, z } = details.location;
      this.location = Object.freeze({ x, y, z });
    }
  }
}

const DEFAULT_BLOCKS_PER_TICK = 4096;
const DEFAULT_CALLS_PER_TICK = 64;
const DEFAULT_STEPS_PER_TICK = 32;
const DEFAULT_MAX_STEPS = 100_000;
const DEFAULT_MAX_CHUNK_RETRIES = 3;
const DEFAULT_MAX_BLOCKS = 1_000_000;
/** `auto` uses `full` at or below this model size and `sample` above it. */
const AUTO_FULL_BLOCK_LIMIT = 4096;
/** Bound temporary per-chunk-column dense grids for pathological Y spans. */
const MAX_CHUNK_MERGE_SPAN_Y = 4096;

type MutableVerificationStats = {
  requested: BuildVerificationMode;
  applied: AppliedVerificationMode;
  checkedCells: number;
  failedCells: number;
};

type MutableStats = {
  blocksWritten: number;
  fillCalls: number;
  retries: number;
  ticks: number;
  mergedBoxes: number;
  verification: MutableVerificationStats;
};

type NormalizedLimits = Readonly<{
  blocksPerTick: number;
  callsPerTick: number;
  stepsPerTick: number;
  maxSteps: number;
  maxChunkRetries: number;
  maxBlocks: number;
}>;

type PlanBox = Readonly<{
  /** Half-open world coordinates. */
  min: [number, number, number];
  max: [number, number, number];
  id: number;
  /** World chunk column coordinates, populated for placement write ordering. */
  chunkX?: number;
  chunkZ?: number;
}>;

type ChunkCell = { x: number; y: number; z: number; id: number };

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function zeroStats(verification: BuildVerificationMode = 'full'): BuildStats {
  const applied: AppliedVerificationMode = verification === 'auto' ? 'full' : verification;
  return {
    blocksWritten: 0,
    fillCalls: 0,
    retries: 0,
    ticks: 0,
    mergedBoxes: 0,
    verification: Object.freeze({ requested: verification, applied, checkedCells: 0, failedCells: 0 }),
  };
}

function invalidSync(reason: string): never {
  throw new BuildError('INVALID', reason, zeroStats(), { phase: 'validating' });
}

function validateVerification(value: unknown): BuildVerificationMode {
  if (value === undefined) return 'full';
  if (value === 'full' || value === 'sample' || value === 'auto' || value === 'none') return value;
  invalidSync('verification must be one of full, sample, auto or none');
}

function cuboidVolume(box: PlanBox): number {
  return (
    (box.max[0] - box.min[0]) *
    (box.max[1] - box.min[1]) *
    (box.max[2] - box.min[2])
  );
}

function slicePlanBox(box: PlanBox, axis: 0 | 1 | 2, length: number): [PlanBox, PlanBox | null] {
  const headMin = [...box.min] as [number, number, number];
  const headMax = [...box.max] as [number, number, number];
  headMax[axis] = box.min[axis] + length;
  const head: PlanBox = { min: headMin, max: headMax, id: box.id };
  if (headMax[axis] >= box.max[axis]) return [head, null];
  const tailMin = [...box.min] as [number, number, number];
  const tailMax = [...box.max] as [number, number, number];
  tailMin[axis] = headMax[axis];
  return [head, { min: tailMin, max: tailMax, id: box.id }];
}

/**
 * Split a cuboid into a prefix and optional remainder so the prefix fits
 * `maxVolume`. The prefix prefers a slab on X, then Y, then Z; if no single
 * slab fits, the longest axis is halved and the caller repeats until it fits.
 */
function splitPlanBox(box: PlanBox, maxVolume: number): [PlanBox, PlanBox | null] {
  const dims: [number, number, number] = [
    box.max[0] - box.min[0],
    box.max[1] - box.min[1],
    box.max[2] - box.min[2],
  ];
  const crossSection: [number, number, number] = [
    dims[1] * dims[2],
    dims[0] * dims[2],
    dims[0] * dims[1],
  ];
  for (const axis of [0, 1, 2] as const) {
    if (dims[axis] > 1 && crossSection[axis] <= maxVolume) {
      const thickness = Math.min(dims[axis] - 1, Math.floor(maxVolume / crossSection[axis]));
      if (thickness >= 1) return slicePlanBox(box, axis, thickness);
    }
  }
  let longest: 0 | 1 | 2 = 0;
  if (dims[1] > dims[longest]) longest = 1;
  if (dims[2] > dims[longest]) longest = 2;
  const half = Math.max(1, Math.ceil(dims[longest] / 2));
  return slicePlanBox(box, longest, Math.min(dims[longest] - 1, half));
}

function validateVector3(value: unknown, label: string): asserts value is Vector3 {
  if (!value || typeof value !== 'object') invalidSync(`${label} must be a Vector3`);
  const { x, y, z } = value as Partial<Vector3>;
  if (!isSafeInteger(x) || !isSafeInteger(y) || !isSafeInteger(z))
    invalidSync(`${label} must contain safe integers`);
}

function validateBox(value: unknown, label: string): asserts value is Box {
  if (!value || typeof value !== 'object') invalidSync(`${label} must be a half-open box`);
  const box = value as Partial<Box>;
  if (!Array.isArray(box.min) || !Array.isArray(box.max) || box.min.length !== 3 || box.max.length !== 3)
    invalidSync(`${label} must have 3-component min/max coordinates`);
  for (const value of [...box.min, ...box.max]) {
    if (!isSafeInteger(value)) invalidSync(`${label} must contain safe integers`);
  }
  for (let axis = 0; axis < 3; axis++) {
    if (box.min[axis]! >= box.max[axis]!) invalidSync(`${label} must be nonempty on every axis`);
  }
}

function validateLimits(limits: BuildOptions['limits']): NormalizedLimits {
  if (limits !== undefined && (limits === null || typeof limits !== 'object'))
    invalidSync('limits must be an object when provided');
  const read = (name: keyof BuildLimits, fallback: number, allowZero: boolean): number => {
    const value = limits?.[name];
    if (value === undefined) return fallback;
    if (!isSafeInteger(value) || value < (allowZero ? 0 : 1))
      invalidSync(`limits.${name} must be ${allowZero ? 'a non-negative' : 'a positive'} safe integer`);
    return value;
  };
  return Object.freeze({
    blocksPerTick: read('blocksPerTick', DEFAULT_BLOCKS_PER_TICK, false),
    callsPerTick: read('callsPerTick', DEFAULT_CALLS_PER_TICK, false),
    stepsPerTick: read('stepsPerTick', DEFAULT_STEPS_PER_TICK, false),
    maxSteps: read('maxSteps', DEFAULT_MAX_STEPS, false),
    maxChunkRetries: read('maxChunkRetries', DEFAULT_MAX_CHUNK_RETRIES, true),
    maxBlocks: read('maxBlocks', DEFAULT_MAX_BLOCKS, false),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function worldLocation(x: number, y: number, z: number): Vector3 {
  return { x, y, z };
}

function cloneBox(box: Box): Box {
  return {
    min: [...box.min] as Vec3,
    max: [...box.max] as Vec3,
  };
}

/**
 * Start writing a generated building into a Bedrock dimension.
 *
 * Caller-supplied option errors (invalid bounds, origin or limits) throw
 * synchronously. Everything after scheduling — parameter/model validation,
 * stepped generation, block-state resolution and world writes — settles
 * through `done`.
 */
export function createBuild(definition: BuildingDefinition, options: BuildOptions, host: BuildHost): BuildJob {
  return createExecution({ kind: 'build', definition }, options, host, true);
}

/**
 * Start writing a PlacementPlan (`compilePlacementPlan` output) without
 * rebuilding a Structure or expanding its cells. Shares the exact executor
 * (chunk clipping, tick budgets, verification, retries, cancellation, state
 * prevalidation and write hooks) with `createBuild`/`startBuild`.
 */
export function createPlacementBuild(plan: unknown, options: PlacementOptions, host: BuildHost): BuildJob {
  return createExecution({ kind: 'placement', snapshot: snapshotPlacementPlan(plan) }, options, host, false);
}

type PlacementSnapshot = Readonly<{
  version: unknown;
  size: unknown;
  palette: unknown;
  fills: unknown;
  invalid?: string;
}>;

type ResolveEntry = Readonly<{
  id: number;
  state: State | undefined;
  location?: Vector3;
}>;

type PreparedWrite = Readonly<{
  /** World-coordinate half-open cuboids in pop order (first write last). */
  boxes: PlanBox[];
  mergedBoxes: number;
  totalBlocks: number;
  bounds: Box | null;
  anchors: unknown;
  resolveEntries: readonly ResolveEntry[];
}>;

type BoxWriteUnit = Readonly<{ kind: 'box'; box: PlanBox }>;
type ListWriteUnit = Readonly<{
  kind: 'list';
  boxes: readonly PlanBox[];
  totalBlocks: number;
  id: number;
}>;
type WriteUnit = BoxWriteUnit | ListWriteUnit;

function workUnitVolume(unit: WriteUnit): number {
  if (unit.kind === 'box') return cuboidVolume(unit.box);
  return unit.totalBlocks;
}

function makeWriteUnit(boxes: readonly PlanBox[], id: number): WriteUnit {
  if (boxes.length === 1) return { kind: 'box', box: boxes[0]! };
  let totalBlocks = 0;
  for (const box of boxes) totalBlocks += cuboidVolume(box);
  return { kind: 'list', boxes: boxes.slice(), totalBlocks, id };
}

function splitWorkUnit(unit: WriteUnit, maxBlocks: number): [WriteUnit, WriteUnit | null] {
  if (unit.kind === 'box') {
    if (cuboidVolume(unit.box) <= maxBlocks) return [unit, null];
    const [head, tail] = splitPlanBox(unit.box, maxBlocks);
    return [{ kind: 'box', box: head }, tail ? { kind: 'box', box: tail } : null];
  }
  if (unit.totalBlocks <= maxBlocks) return [unit, null];
  const headBoxes: PlanBox[] = [];
  const tailBoxes: PlanBox[] = [];
  let headCells = 0;
  for (let index = 0; index < unit.boxes.length; index++) {
    const box = unit.boxes[index]!;
    const volume = cuboidVolume(box);
    if (tailBoxes.length === 0) {
      if (headCells + volume <= maxBlocks) {
        headBoxes.push(box);
        headCells += volume;
        continue;
      }
      if (headBoxes.length === 0) {
        const [head, tail] = splitPlanBox(box, maxBlocks);
        headBoxes.push(head);
        headCells += cuboidVolume(head);
        if (tail) tailBoxes.push(tail);
        for (let rest = index + 1; rest < unit.boxes.length; rest++) tailBoxes.push(unit.boxes[rest]!);
        break;
      }
      tailBoxes.push(box);
    } else {
      tailBoxes.push(box);
    }
  }
  const tail = tailBoxes.length === 0 ? null : makeWriteUnit(tailBoxes, unit.id);
  return [makeWriteUnit(headBoxes, unit.id), tail];
}

/**
 * Build hybrid write units in write order (ascending, before stack reversal).
 * `layer` preserves the legacy global layer sequence and only groups
 * consecutive same-layer same-chunk boxes. `chunk` groups all bounded sparse
 * small boxes sharing a chunk column and palette id, while large boxes remain
 * individual BlockVolume fills.
 */
function buildHybridUnits(writeOrder: readonly PlanBox[], order: PlacementWriteOrder): WriteUnit[] {
  const units: WriteUnit[] = [];
  if (order === 'layer') {
    let run: PlanBox[] = [];
    let runKey = '';
    let runCells = 0;
    const flush = () => {
      if (run.length === 0) return;
      units.push(makeWriteUnit(run, run[0]!.id));
      run = [];
      runKey = '';
      runCells = 0;
    };
    for (const box of writeOrder) {
      const volume = cuboidVolume(box);
      const eligible =
        volume <= HYBRID_SMALL_BOX_MAX_VOLUME &&
        box.chunkX !== undefined &&
        box.chunkZ !== undefined;
      const key = eligible ? `${box.chunkX},${box.chunkZ},${box.id},${box.min[1]}` : '';
      if (
        eligible &&
        run.length > 0 &&
        key === runKey &&
        runCells + volume <= HYBRID_LIST_MAX_CELLS &&
        run.length < HYBRID_LIST_MAX_BOXES
      ) {
        run.push(box);
        runCells += volume;
      } else {
        flush();
        if (eligible) {
          run.push(box);
          runKey = key;
          runCells = volume;
        } else {
          units.push({ kind: 'box', box });
        }
      }
    }
    flush();
    return units;
  }

  let index = 0;
  while (index < writeOrder.length) {
    const chunkX = writeOrder[index]!.chunkX!;
    const chunkZ = writeOrder[index]!.chunkZ!;
    let end = index + 1;
    while (
      end < writeOrder.length &&
      writeOrder[end]!.chunkX === chunkX &&
      writeOrder[end]!.chunkZ === chunkZ
    )
      end++;
    const unitEntries: Array<{ order: number; unit: WriteUnit }> = [];
    const smallById = new Map<number, Array<{ position: number; box: PlanBox }>>();
    for (let cursor = index; cursor < end; cursor++) {
      const box = writeOrder[cursor]!;
      if (cuboidVolume(box) > HYBRID_SMALL_BOX_MAX_VOLUME) {
        unitEntries.push({ order: cursor - index, unit: { kind: 'box', box } });
        continue;
      }
      let entries = smallById.get(box.id);
      if (!entries) smallById.set(box.id, (entries = []));
      entries.push({ position: cursor - index, box });
    }
    for (const [id, entries] of smallById) {
      let batch: PlanBox[] = [];
      let batchCells = 0;
      let batchOrder = entries[0]!.position;
      const flush = () => {
        if (batch.length === 0) return;
        unitEntries.push({ order: batchOrder, unit: makeWriteUnit(batch, id) });
        batch = [];
        batchCells = 0;
      };
      for (const entry of entries) {
        const volume = cuboidVolume(entry.box);
        if (
          batch.length > 0 &&
          (batchCells + volume > HYBRID_LIST_MAX_CELLS || batch.length >= HYBRID_LIST_MAX_BOXES)
        ) {
          flush();
          batchOrder = entry.position;
        }
        if (batch.length === 0) batchOrder = entry.position;
        batch.push(entry.box);
        batchCells += volume;
      }
      flush();
    }
    unitEntries.sort((a, b) => a.order - b.order);
    for (const entry of unitEntries) units.push(entry.unit);
    index = end;
  }
  return units;
}

type ExecutionSource =
  | Readonly<{ kind: 'build'; definition: BuildingDefinition }>
  | Readonly<{ kind: 'placement'; snapshot: PlacementSnapshot }>;

/**
 * Combined PlacementPlan bounding-box budget. A single compilePlacementPlan
 * tile is limited to 2,000,000 cells, but BuildPlan/instance admission allows a
 * combined bounding box up to 4,000,000 cells; keep startPlacement aligned.
 */
const MAX_PLACEMENT_VOLUME = 4_000_000;
const MAX_PLACEMENT_PALETTE = 65_536;
/** Hybrid list batching bounds: keep native ListBlockVolume calls small and bounded. */
const HYBRID_SMALL_BOX_MAX_VOLUME = 32;
const HYBRID_LIST_MAX_CELLS = 1024;
const HYBRID_LIST_MAX_BOXES = 128;

function snapshotPlacementPlan(plan: unknown): PlacementSnapshot {
  try {
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      return {
        version: undefined,
        size: undefined,
        palette: undefined,
        fills: undefined,
        invalid: 'Placement plan must be an object',
      };
    }
    const value = plan as Record<string, unknown>;
    const size = Array.isArray(value.size) ? [...value.size] : value.size;
    let palette: unknown = value.palette;
    if (Array.isArray(value.palette)) {
      palette = value.palette.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const record = entry as Record<string, unknown>;
        let states: unknown = record.states;
        if (states === undefined) states = {};
        else if (states && typeof states === 'object' && !Array.isArray(states))
          states = { ...(states as Record<string, unknown>) };
        return { name: record.name, states };
      });
    }
    let fills: unknown = value.fills;
    if (Array.isArray(value.fills))
      fills = value.fills.map((entry) => (Array.isArray(entry) ? [...entry] : entry));
    return { version: value.version, size, palette, fills };
  } catch (error) {
    return {
      version: undefined,
      size: undefined,
      palette: undefined,
      fills: undefined,
      invalid: `Invalid placement plan: ${errorMessage(error)}`,
    };
  }
}

function createExecution(
  source: ExecutionSource,
  options: BuildOptions | PlacementOptions,
  host: BuildHost,
  allowParams: boolean,
): BuildJob {
  if (!options || typeof options !== 'object') invalidSync('Build options are required');
  if (!options.dimension || typeof options.dimension !== 'object') invalidSync('dimension is required');
  const rawHeightRange = options.dimension.heightRange;
  if (
    !rawHeightRange ||
    typeof rawHeightRange !== 'object' ||
    !isSafeInteger(rawHeightRange.min) ||
    !isSafeInteger(rawHeightRange.max) ||
    rawHeightRange.min >= rawHeightRange.max
  )
    invalidSync('dimension.heightRange must be a nonempty integer write range [min, max)');
  const heightRange = Object.freeze({ min: rawHeightRange.min, max: rawHeightRange.max });
  const origin = options.origin;
  validateVector3(origin, 'origin');
  const originSnapshot = Object.freeze({ x: origin.x, y: origin.y, z: origin.z });
  const allowedBounds = options.allowedBounds;
  validateBox(allowedBounds, 'allowedBounds');
  const allowed = Object.freeze({ min: [...allowedBounds.min] as Vec3, max: [...allowedBounds.max] as Vec3 });
  const limits = validateLimits(options.limits);
  const rawParams = allowParams ? (options as BuildOptions).params : undefined;
  if (
    allowParams &&
    rawParams !== undefined &&
    (rawParams === null || typeof rawParams !== 'object' || Array.isArray(rawParams))
  )
    invalidSync('params must be an object when provided');
  const requestedVerification = validateVerification(options.verification);
  let placementOrder: PlacementWriteOrder = 'layer';
  let placementBatchMode: PlacementBatchMode = 'boxes';
  if (source.kind === 'placement') {
    const rawOrder = (options as PlacementOptions).order;
    if (rawOrder !== undefined && rawOrder !== 'layer' && rawOrder !== 'chunk')
      invalidSync('order must be "layer" or "chunk"');
    if (rawOrder === 'chunk') placementOrder = 'chunk';
    const rawBatchMode = (options as PlacementOptions).batchMode;
    if (rawBatchMode !== undefined && rawBatchMode !== 'boxes' && rawBatchMode !== 'hybrid')
      invalidSync('batchMode must be "boxes" or "hybrid"');
    if (rawBatchMode === 'hybrid') placementBatchMode = 'hybrid';
  }
  if (
    options.hooks !== undefined &&
    (options.hooks === null || typeof options.hooks !== 'object' || Array.isArray(options.hooks))
  )
    invalidSync('hooks must be an object when provided');
  if (options.hooks?.onBoxWritten !== undefined && typeof options.hooks.onBoxWritten !== 'function')
    invalidSync('hooks.onBoxWritten must be a function when provided');
  const hooks = options.hooks;
  // Snapshot primitive parameter values now: the definition is not generated
  // until a later tick, and callers must not be able to retarget the build by
  // mutating the original object in between. Placement plans are snapshotted
  // by snapshotPlacementPlan before scheduling.
  const params = allowParams
    ? Object.freeze({ ...(rawParams ?? {}) })
    : (Object.freeze({}) as Readonly<Record<string, string | number | boolean>>);
  const dimension = options.dimension;

  const stats: MutableStats = {
    blocksWritten: 0,
    fillCalls: 0,
    retries: 0,
    ticks: 0,
    mergedBoxes: 0,
    verification: {
      requested: requestedVerification,
      applied: requestedVerification === 'auto' ? 'full' : requestedVerification,
      checkedCells: 0,
      failedCells: 0,
    },
  };
  const progressState = {
    phase: 'validating' as BuildPhase,
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };

  let settled = false;
  let cancelled = false;
  let stage: 'preparing' | 'writing' | 'terminal' = 'preparing';
  let placementSnapshot: PlacementSnapshot | undefined =
    source.kind === 'placement' ? source.snapshot : undefined;
  let generator: Generator<void, GeneratedBuilding, void> | null = null;
  let generated: GeneratedBuilding | null = null;
  let plannedBounds: Box | null = null;
  let plannedAnchors: Readonly<Record<string, Vector3>> = Object.freeze({});
  let queuedBoxes: PlanBox[] = [];
  let currentBox: PlanBox | null = null;
  let queuedUnits: WriteUnit[] = [];
  let currentUnit: WriteUnit | null = null;
  let hybridQueueActive = false;
  let permutations = new Map<number, BlockPermutation>();
  let resolvedStates = new Map<number, State>();
  let pendingRetries = 0;

  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function snapshotStats(): BuildStats {
    return Object.freeze({
      ...stats,
      verification: Object.freeze({ ...stats.verification }),
    });
  }

  function closeGenerator() {
    const iterator = generator;
    generator = null;
    if (!iterator) return;
    try {
      iterator.return?.(undefined as never);
    } catch {
      // Cleanup must not prevent the job from settling.
    }
  }

  function releasePlanData() {
    closeGenerator();
    generated = null;
    placementSnapshot = undefined;
    queuedBoxes = [];
    currentBox = null;
    queuedUnits = [];
    currentUnit = null;
    hybridQueueActive = false;
    permutations = new Map();
    resolvedStates = new Map();
    pendingRetries = 0;
  }

  function rejectWith(error: BuildError) {
    if (settled) return;
    settled = true;
    stage = 'terminal';
    progressState.phase = error.code === 'CANCELLED' ? 'cancelled' : 'failed';
    releasePlanData();
    rejectDone(error);
  }

  function reject(code: BuildErrorCode, reason: string, details: BuildErrorDetails = {}) {
    rejectWith(new BuildError(code, reason, snapshotStats(), { phase: progressState.phase, ...details }));
  }

  function succeed() {
    if (settled) return;
    settled = true;
    stage = 'terminal';
    progressState.phase = 'done';
    const result: BuildResult = {
      bounds: plannedBounds ? cloneBox(plannedBounds) : null,
      anchors: plannedAnchors,
      stats: snapshotStats(),
    };
    releasePlanData();
    resolveDone(result);
  }

  function cancel() {
    if (settled) return;
    cancelled = true;
    closeGenerator();
    rejectWith(
      new BuildError('CANCELLED', 'Build cancelled', snapshotStats(), { phase: progressState.phase }),
    );
  }

  function schedule() {
    if (settled || cancelled) return;
    try {
      host.nextTick(onTick);
    } catch (error) {
      reject('WRITE_FAILED', `Scheduling next tick failed: ${errorMessage(error)}`, { cause: error });
    }
  }

  function maxStepsError(): BuildError {
    return new BuildError(
      'INVALID',
      `Building generation exceeded maxSteps (${limits.maxSteps})`,
      snapshotStats(),
      { phase: progressState.phase },
    );
  }

  /** Advance the generator within this tick's step budget. */
  function generationTick(): boolean {
    progressState.phase = 'generating';
    if (!generator) {
      try {
        generator = generateBuildingSteps(
          (source as Extract<ExecutionSource, { kind: 'build' }>).definition,
          params,
        );
      } catch (error) {
        throw new BuildError(
          'INVALID',
          `Building generation failed: ${errorMessage(error)}`,
          snapshotStats(),
          { phase: progressState.phase, cause: error },
        );
      }
    }

    for (let step = 0; step < limits.stepsPerTick; step++) {
      if (settled || cancelled) return false;
      if (progressState.generationSteps >= limits.maxSteps) {
        closeGenerator();
        throw maxStepsError();
      }
      // Every iterator.next() counts as one generation step, including the
      // final call that returns the generated building.
      progressState.generationSteps++;
      let next: IteratorResult<void, GeneratedBuilding>;
      try {
        next = generator.next();
      } catch (error) {
        closeGenerator();
        throw new BuildError(
          'INVALID',
          `Building generation failed: ${errorMessage(error)}`,
          snapshotStats(),
          { phase: progressState.phase, cause: error },
        );
      }
      if (settled || cancelled) return false;
      if (next.done) {
        const value = next.value;
        generator = null;
        if (!value || typeof value !== 'object' || !value.world || typeof value.world.forEach !== 'function')
          throw new BuildError('INVALID', 'Building generation returned no model', snapshotStats(), {
            phase: progressState.phase,
          });
        generated = value;
        return true;
      }
    }

    if (progressState.generationSteps >= limits.maxSteps) {
      closeGenerator();
      throw maxStepsError();
    }
    return false;
  }

  function validateAnchors(rawAnchors: unknown): Readonly<Record<string, Vector3>> {
    if (!rawAnchors || typeof rawAnchors !== 'object' || Array.isArray(rawAnchors))
      throw new BuildError('INVALID', 'Generated anchors must be an object', snapshotStats(), {
        phase: progressState.phase,
      });
    const worldAnchors: Record<string, Vector3> = {};
    for (const [name, local] of Object.entries(rawAnchors as Record<string, unknown>)) {
      if (!Array.isArray(local) || local.length !== 3 || !local.every(isSafeInteger))
        throw new BuildError(
          'INVALID',
          `Anchor ${name} must have three safe integer local coordinates`,
          snapshotStats(),
          { phase: progressState.phase },
        );
      const wx = local[0] + originSnapshot.x;
      const wy = local[1] + originSnapshot.y;
      const wz = local[2] + originSnapshot.z;
      if (!Number.isSafeInteger(wx) || !Number.isSafeInteger(wy) || !Number.isSafeInteger(wz))
        throw new BuildError(
          'INVALID',
          `Anchor ${name} world coordinate overflow at local ${local[0]},${local[1]},${local[2]}`,
          snapshotStats(),
          { phase: progressState.phase },
        );
      if (
        wx < allowed.min[0] ||
        wx >= allowed.max[0] ||
        wy < allowed.min[1] ||
        wy >= allowed.max[1] ||
        wz < allowed.min[2] ||
        wz >= allowed.max[2]
      )
        throw new BuildError(
          'INVALID',
          `Anchor ${name} at ${wx},${wy},${wz} is outside allowedBounds`,
          snapshotStats(),
          { phase: progressState.phase, location: worldLocation(wx, wy, wz) },
        );
      if (wy < heightRange.min || wy >= heightRange.max)
        throw new BuildError(
          'INVALID',
          `Anchor ${name} at ${wx},${wy},${wz} is outside dimension write heightRange [${heightRange.min}, ${heightRange.max})`,
          snapshotStats(),
          { phase: progressState.phase, location: worldLocation(wx, wy, wz) },
        );
      worldAnchors[name] = Object.freeze(worldLocation(wx, wy, wz));
    }
    return Object.freeze(worldAnchors);
  }

  function resolveEntries(entries: readonly ResolveEntry[]): {
    permutations: Map<number, BlockPermutation>;
    statesById: Map<number, State>;
  } | null {
    const resolved = new Map<number, BlockPermutation>();
    const statesById = new Map<number, State>();
    for (const entry of entries) {
      if (settled || cancelled) return null;
      const state = entry.state;
      if (!state)
        throw new BuildError('INVALID', `Model palette has no state for id ${entry.id}`, snapshotStats(), {
          phase: progressState.phase,
        });
      let permutation: BlockPermutation;
      try {
        permutation = host.resolve(state);
      } catch (error) {
        throw new BuildError(
          'INVALID',
          `Failed to resolve block state ${state.name}: ${errorMessage(error)}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            ...(entry.location ? { location: entry.location } : {}),
            cause: error,
          },
        );
      }
      if (permutation === undefined || permutation === null)
        throw new BuildError('INVALID', `Block state ${state.name} resolved to no permutation`, snapshotStats(), {
          phase: progressState.phase,
          ...(entry.location ? { location: entry.location } : {}),
        });
      resolved.set(entry.id, permutation);
      statesById.set(
        entry.id,
        Object.freeze({ name: state.name, states: Object.freeze({ ...state.states }) }),
      );
    }
    return { permutations: resolved, statesById };
  }

  function beginPreparedWrite(prepared: PreparedWrite): boolean {
    progressState.totalBlocks = prepared.totalBlocks;
    progressState.phase = 'validating';
    plannedAnchors = validateAnchors(prepared.anchors ?? {});
    plannedBounds = prepared.totalBlocks === 0 ? null : prepared.bounds;
    if (requestedVerification === 'auto') {
      stats.verification.applied = prepared.totalBlocks <= AUTO_FULL_BLOCK_LIMIT ? 'full' : 'sample';
    }
    const resolved = resolveEntries(prepared.resolveEntries);
    if (settled || cancelled) return false;
    if (prepared.totalBlocks === 0) {
      succeed();
      return false;
    }
    if (!resolved) return false;
    stats.mergedBoxes = prepared.mergedBoxes;
    permutations = resolved.permutations;
    resolvedStates = resolved.statesById;
    if (
      source.kind === 'placement' &&
      placementBatchMode === 'hybrid' &&
      typeof host.fillList === 'function' &&
      prepared.boxes.length > 0
    ) {
      const writeOrder = prepared.boxes.slice().reverse();
      queuedUnits = buildHybridUnits(writeOrder, placementOrder).reverse();
      currentUnit = null;
      queuedBoxes = [];
      currentBox = null;
      hybridQueueActive = true;
    } else {
      queuedBoxes = prepared.boxes;
      currentBox = null;
      queuedUnits = [];
      currentUnit = null;
      hybridQueueActive = false;
    }
    pendingRetries = 0;
    stage = 'writing';
    progressState.phase = 'writing';
    return true;
  }

  function prepareBuildWrite(): PreparedWrite {
    const value = generated;
    if (!value)
      throw new BuildError('INVALID', 'Building generation returned no model', snapshotStats(), {
        phase: progressState.phase,
      });
    const { world, anchors: rawAnchors } = value;
    generated = null;

    const columns = new Map<string, { cx: number; cz: number; cells: ChunkCell[] }>();
    const firstLocations = new Map<number, Vector3>();
    let count = 0;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    world.forEach((localX, localY, localZ, id) => {
      const wx = localX + originSnapshot.x;
      const wy = localY + originSnapshot.y;
      const wz = localZ + originSnapshot.z;
      if (
        !Number.isSafeInteger(localX) ||
        !Number.isSafeInteger(localY) ||
        !Number.isSafeInteger(localZ) ||
        !Number.isSafeInteger(wx) ||
        !Number.isSafeInteger(wy) ||
        !Number.isSafeInteger(wz)
      )
        throw new BuildError(
          'INVALID',
          `World coordinate overflow at local ${localX},${localY},${localZ}`,
          snapshotStats(),
          { phase: progressState.phase },
        );

      count++;
      if (count > limits.maxBlocks)
        throw new BuildError(
          'INVALID',
          `Model exceeds maxBlocks (${limits.maxBlocks}) at ${wx},${wy},${wz}`,
          snapshotStats(),
          { phase: progressState.phase, location: worldLocation(wx, wy, wz) },
        );

      if (
        wx < allowed.min[0] ||
        wx >= allowed.max[0] ||
        wy < allowed.min[1] ||
        wy >= allowed.max[1] ||
        wz < allowed.min[2] ||
        wz >= allowed.max[2]
      )
        throw new BuildError(
          'INVALID',
          `Block at ${wx},${wy},${wz} is outside allowedBounds`,
          snapshotStats(),
          { phase: progressState.phase, location: worldLocation(wx, wy, wz) },
        );
      if (wy < heightRange.min || wy >= heightRange.max)
        throw new BuildError(
          'INVALID',
          `Block at ${wx},${wy},${wz} is outside dimension write heightRange [${heightRange.min}, ${heightRange.max})`,
          snapshotStats(),
          { phase: progressState.phase, location: worldLocation(wx, wy, wz) },
        );

      if (!firstLocations.has(id)) firstLocations.set(id, worldLocation(wx, wy, wz));
      const cx = Math.floor(wx / CHUNK);
      const cz = Math.floor(wz / CHUNK);
      const columnKey = `${cx},${cz}`;
      let column = columns.get(columnKey);
      if (!column) columns.set(columnKey, (column = { cx, cz, cells: [] }));
      column.cells.push({ x: wx, y: wy, z: wz, id });

      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    });

    progressState.totalBlocks = count;
    progressState.phase = 'validating';
    const bounds: Box | null =
      count === 0 ? null : { min: [minX, minY, minZ], max: [maxX + 1, maxY + 1, maxZ + 1] };

    const mergeChunkCells = (cx: number, cz: number, cells: ChunkCell[]): PlanBox[] => {
      let cellMinY = Infinity;
      let cellMaxY = -Infinity;
      for (const cell of cells) {
        if (cell.y < cellMinY) cellMinY = cell.y;
        if (cell.y > cellMaxY) cellMaxY = cell.y;
      }
      const sizeY = cellMaxY - cellMinY + 1;
      const grid = new Int32Array(CHUNK * sizeY * CHUNK).fill(-1);
      const originX = cx * CHUNK;
      const originZ = cz * CHUNK;
      for (const cell of cells) {
        const lx = cell.x - originX;
        const ly = cell.y - cellMinY;
        const lz = cell.z - originZ;
        grid[(lx * sizeY + ly) * CHUNK + lz] = cell.id;
      }
      return mergeGridCuboids([CHUNK, sizeY, CHUNK], grid).map(({ min, max, value }) => ({
        min: [originX + min[0], cellMinY + min[1], originZ + min[2]],
        max: [originX + max[0], cellMinY + max[1], originZ + max[2]],
        id: value,
      }));
    };

    if (count === 0) {
      return {
        boxes: [],
        mergedBoxes: 0,
        totalBlocks: 0,
        bounds,
        anchors: rawAnchors ?? {},
        resolveEntries: [],
      };
    }

    const resolveList: ResolveEntry[] = [...firstLocations.keys()]
      .sort((a, b) => a - b)
      .map((id) => ({
        id,
        state: world.palette[id] ?? undefined,
        location: firstLocations.get(id),
      }));

    const merged: PlanBox[] = [];
    for (const column of columns.values()) {
      if (settled || cancelled) return { boxes: [], mergedBoxes: 0, totalBlocks: 0, bounds: null, anchors: {}, resolveEntries: [] };
      let columnMinY = Infinity;
      let columnMaxY = -Infinity;
      for (const cell of column.cells) {
        if (cell.y < columnMinY) columnMinY = cell.y;
        if (cell.y > columnMaxY) columnMaxY = cell.y;
      }
      if (columnMaxY - columnMinY + 1 <= MAX_CHUNK_MERGE_SPAN_Y) {
        merged.push(...mergeChunkCells(column.cx, column.cz, column.cells));
        continue;
      }
      const bands = new Map<number, ChunkCell[]>();
      for (const cell of column.cells) {
        const band = Math.floor((cell.y - columnMinY) / MAX_CHUNK_MERGE_SPAN_Y);
        const cells = bands.get(band);
        if (cells) cells.push(cell);
        else bands.set(band, [cell]);
      }
      for (const bandCells of bands.values())
        merged.push(...mergeChunkCells(column.cx, column.cz, bandCells));
    }

    merged.sort(
      (a, b) =>
        a.min[1] - b.min[1] ||
        a.min[2] - b.min[2] ||
        a.min[0] - b.min[0] ||
        a.max[1] - b.max[1] ||
        a.max[2] - b.max[2] ||
        a.max[0] - b.max[0],
    );
    const mergedBoxes = merged.length;
    return {
      boxes: merged.reverse(),
      mergedBoxes,
      totalBlocks: count,
      bounds,
      anchors: rawAnchors ?? {},
      resolveEntries: resolveList,
    };
  }

  function preparePlacementWrite(snapshot: PlacementSnapshot): PreparedWrite {
    const failPlacement = (reason: string, location?: Vector3): never => {
      throw new BuildError('INVALID', reason, snapshotStats(), {
        phase: progressState.phase,
        ...(location ? { location } : {}),
      });
    };
    if (snapshot.invalid) failPlacement(snapshot.invalid);
    if (snapshot.version !== 1) failPlacement('Placement plan version must be 1');

    if (
      !Array.isArray(snapshot.size) ||
      snapshot.size.length !== 3 ||
      !snapshot.size.every(isSafeInteger)
    )
      failPlacement('Placement plan size must be [x,y,z] positive safe integers');
    const size = snapshot.size as number[];
    if (size.some((value) => value <= 0))
      failPlacement('Placement plan size must be [x,y,z] positive safe integers');
    const planVolume = size[0]! * size[1]! * size[2]!;
    if (!Number.isSafeInteger(planVolume) || planVolume > MAX_PLACEMENT_VOLUME)
      failPlacement('Placement plan volume exceeds the 4,000,000-cell budget');

    const rawPalette = snapshot.palette;
    if (!Array.isArray(rawPalette))
      throw new BuildError('INVALID', 'Placement plan palette must be an array', snapshotStats(), {
        phase: progressState.phase,
      });
    const paletteInput = rawPalette as unknown[];
    if (paletteInput.length > MAX_PLACEMENT_PALETTE)
      failPlacement(`Placement plan palette exceeds ${MAX_PLACEMENT_PALETTE} entries`);
    const palette: State[] = [];
    const paletteKeys = new Set<string>();
    for (let index = 0; index < paletteInput.length; index++) {
      const entry = paletteInput[index] as unknown;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        failPlacement(`Placement plan palette[${index}] must be an object`);
      const record = entry as Record<string, unknown>;
      if (typeof record.name !== 'string' || record.name.length === 0)
        failPlacement(`Placement plan palette[${index}].name must be a non-empty string`);
      const rawStates = record.states === undefined ? {} : record.states;
      if (!rawStates || typeof rawStates !== 'object' || Array.isArray(rawStates))
        failPlacement(`Placement plan palette[${index}] has invalid states`);
      const states: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(rawStates as Record<string, unknown>)) {
        if (!key) failPlacement(`Placement plan palette[${index}] has an empty state name`);
        if (
          typeof value !== 'string' &&
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value))
        )
          failPlacement(`Placement plan palette[${index}].${key} must be a string, boolean or finite number`);
        states[key] = value as string | number | boolean;
      }
      const stateKey = JSON.stringify([
        record.name,
        Object.entries(states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ]);
      if (paletteKeys.has(stateKey))
        failPlacement(`Placement plan palette has a duplicate state at index ${index}: ${record.name}`);
      paletteKeys.add(stateKey);
      palette.push(Object.freeze({ name: record.name as string, states: Object.freeze(states) }));
    }

    const rawFills = snapshot.fills;
    if (!Array.isArray(rawFills))
      throw new BuildError('INVALID', 'Placement plan fills must be an array', snapshotStats(), {
        phase: progressState.phase,
      });
    const fillsInput = rawFills as unknown[];
    // Keep references to the already-copied plan tuples instead of allocating
    // another object/list pair for every fill.
    const localFills: number[][] = [];
    let totalBlocks = 0;
    for (let index = 0; index < fillsInput.length; index++) {
      const raw = fillsInput[index] as unknown;
      if (!Array.isArray(raw) || raw.length !== 7)
        failPlacement(`Placement plan fills[${index}] must be 7 safe integers`);
      const fields = raw as unknown[];
      for (let field = 0; field < 7; field++) {
        if (!isSafeInteger(fields[field]))
          failPlacement(`Placement plan fills[${index}] must be 7 safe integers`);
      }
      const [x0, y0, z0, x1, y1, z1, paletteIndex] = fields as number[];
      if (
        x0! < 0 ||
        y0! < 0 ||
        z0! < 0 ||
        x1! > size[0]! ||
        y1! > size[1]! ||
        z1! > size[2]!
      )
        failPlacement(`Placement plan fills[${index}] is outside its size`);
      if (x0! >= x1! || y0! >= y1! || z0! >= z1!)
        failPlacement(`Placement plan fills[${index}] must be a nonempty half-open cuboid`);
      if (paletteIndex! < 0 || paletteIndex! >= palette.length)
        failPlacement(`Placement plan fills[${index}] has an invalid palette index`);
      const fillVolume = (x1! - x0!) * (y1! - y0!) * (z1! - z0!);
      if (!Number.isSafeInteger(fillVolume) || fillVolume <= 0)
        failPlacement(`Placement plan fills[${index}] volume overflow`);
      totalBlocks += fillVolume;
      if (!Number.isSafeInteger(totalBlocks)) failPlacement('Placement plan block count overflow');
      localFills.push(raw as number[]);
    }

    // Reject overlaps geometrically with an X sweep and an adaptive Y/Z grid.
    // This avoids both per-cell expansion and the O(n^2) full active scan on
    // large sparse plans.
    const fillCount = localFills.length;
    if (fillCount > 1) {
      let gridMinY = Infinity;
      let gridMaxY = -Infinity;
      let gridMinZ = Infinity;
      let gridMaxZ = -Infinity;
      for (const fill of localFills) {
        if (fill[1]! < gridMinY) gridMinY = fill[1]!;
        if (fill[4]! > gridMaxY) gridMaxY = fill[4]!;
        if (fill[2]! < gridMinZ) gridMinZ = fill[2]!;
        if (fill[5]! > gridMaxZ) gridMaxZ = fill[5]!;
      }
      const target = Math.max(8, Math.min(48, Math.ceil(Math.sqrt(fillCount))));
      const cellY = Math.max(1, Math.ceil((gridMaxY - gridMinY) / target));
      const cellZ = Math.max(1, Math.ceil((gridMaxZ - gridMinZ) / target));
      const rows = Math.max(1, Math.ceil((gridMaxY - gridMinY) / cellY));
      const cols = Math.max(1, Math.ceil((gridMaxZ - gridMinZ) / cellZ));
      const sweepOrder = localFills
        .map((_fill, index) => index)
        .sort((a, b) => {
          const fa = localFills[a]!;
          const fb = localFills[b]!;
          return fa[0]! - fb[0]! || fa[1]! - fb[1]! || fa[2]! - fb[2]!;
        });
      const expiryOrder = localFills
        .map((_fill, index) => index)
        .sort((a, b) => localFills[a]![3]! - localFills[b]![3]!);
      const grid: Array<Set<number> | undefined> = new Array(rows * cols);
      const seen = new Int32Array(fillCount).fill(-1);
      let stamp = 0;
      let expiryPointer = 0;
      for (const currentIndex of sweepOrder) {
        const current = localFills[currentIndex]!;
        const curMinX = current[0]!;
        const curMinY = current[1]!;
        const curMinZ = current[2]!;
        const curMaxY = current[4]!;
        const curMaxZ = current[5]!;
        while (
          expiryPointer < fillCount &&
          localFills[expiryOrder[expiryPointer]!]![3]! <= curMinX
        ) {
          const expiredIndex = expiryOrder[expiryPointer++]!;
          const expired = localFills[expiredIndex]!;
          const ey0 = Math.floor((expired[1]! - gridMinY) / cellY);
          const ey1 = Math.floor((expired[4]! - 1 - gridMinY) / cellY);
          const ez0 = Math.floor((expired[2]! - gridMinZ) / cellZ);
          const ez1 = Math.floor((expired[5]! - 1 - gridMinZ) / cellZ);
          for (let ey = ey0; ey <= ey1; ey++) {
            for (let ez = ez0; ez <= ez1; ez++) {
              const key = ey * cols + ez;
              const set = grid[key];
              if (!set) continue;
              set.delete(expiredIndex);
              if (set.size === 0) grid[key] = undefined;
            }
          }
        }
        stamp++;
        const cy0 = Math.floor((curMinY - gridMinY) / cellY);
        const cy1 = Math.floor((curMaxY - 1 - gridMinY) / cellY);
        const cz0 = Math.floor((curMinZ - gridMinZ) / cellZ);
        const cz1 = Math.floor((curMaxZ - 1 - gridMinZ) / cellZ);
        for (let cy = cy0; cy <= cy1; cy++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const set = grid[cy * cols + cz];
            if (!set) continue;
            for (const otherIndex of set) {
              if (seen[otherIndex] === stamp) continue;
              seen[otherIndex] = stamp;
              const other = localFills[otherIndex]!;
              if (
                other[1]! < curMaxY &&
                curMinY < other[4]! &&
                other[2]! < curMaxZ &&
                curMinZ < other[5]!
              ) {
                const ox = Math.max(other[0]!, curMinX);
                const oy = Math.max(other[1]!, curMinY);
                const oz = Math.max(other[2]!, curMinZ);
                failPlacement(`Placement plan fills overlap at ${ox},${oy},${oz}`);
              }
            }
          }
        }
        for (let cy = cy0; cy <= cy1; cy++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const key = cy * cols + cz;
            let set = grid[key];
            if (!set) {
              set = new Set();
              grid[key] = set;
            }
            set.add(currentIndex);
          }
        }
      }
    }

    const boxes: PlanBox[] = [];
    const firstLocations = new Map<number, Vector3>();
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let cumulative = 0;

    for (let index = 0; index < localFills.length; index++) {
      const fill = localFills[index]!;
      const localX0 = fill[0]!;
      const localY0 = fill[1]!;
      const localZ0 = fill[2]!;
      const paletteIndex = fill[6]!;
      const wMinX = originSnapshot.x + localX0;
      const wMinY = originSnapshot.y + localY0;
      const wMinZ = originSnapshot.z + localZ0;
      const wMaxX = originSnapshot.x + fill[3]!;
      const wMaxY = originSnapshot.y + fill[4]!;
      const wMaxZ = originSnapshot.z + fill[5]!;
      if (
        !Number.isSafeInteger(wMinX) ||
        !Number.isSafeInteger(wMinY) ||
        !Number.isSafeInteger(wMinZ) ||
        !Number.isSafeInteger(wMaxX) ||
        !Number.isSafeInteger(wMaxY) ||
        !Number.isSafeInteger(wMaxZ)
      )
        failPlacement(`World coordinate overflow at local ${localX0},${localY0},${localZ0}`);

      let cellX = wMinX;
      let cellYWorld = wMinY;
      let cellZ = wMinZ;
      let outsideBounds = false;
      if (wMinX < allowed.min[0]) {
        cellX = wMinX;
        outsideBounds = true;
      } else if (wMaxX > allowed.max[0]) {
        cellX = wMaxX - 1;
        outsideBounds = true;
      }
      if (wMinY < allowed.min[1]) {
        cellYWorld = wMinY;
        outsideBounds = true;
      } else if (wMaxY > allowed.max[1]) {
        cellYWorld = wMaxY - 1;
        outsideBounds = true;
      }
      if (wMinZ < allowed.min[2]) {
        cellZ = wMinZ;
        outsideBounds = true;
      } else if (wMaxZ > allowed.max[2]) {
        cellZ = wMaxZ - 1;
        outsideBounds = true;
      }
      if (outsideBounds)
        failPlacement(
          `Placement plan block at ${cellX},${cellYWorld},${cellZ} is outside allowedBounds`,
          worldLocation(cellX, cellYWorld, cellZ),
        );
      let outsideHeight = false;
      let heightCellY = wMinY;
      if (wMinY < heightRange.min) {
        heightCellY = wMinY;
        outsideHeight = true;
      } else if (wMaxY > heightRange.max) {
        heightCellY = wMaxY - 1;
        outsideHeight = true;
      }
      if (outsideHeight) {
        const location = worldLocation(wMinX, heightCellY, wMinZ);
        failPlacement(
          `Placement plan block at ${wMinX},${heightCellY},${wMinZ} is outside dimension write heightRange [${heightRange.min}, ${heightRange.max})`,
          location,
        );
      }

      const previous = cumulative;
      cumulative += (wMaxX - wMinX) * (wMaxY - wMinY) * (wMaxZ - wMinZ);
      if (cumulative > limits.maxBlocks) {
        const offset = limits.maxBlocks - previous;
        const dy = wMaxY - wMinY;
        const dz = wMaxZ - wMinZ;
        const ox = wMinX + Math.floor(offset / (dy * dz));
        const rem = offset % (dy * dz);
        const oy = wMinY + Math.floor(rem / dz);
        const oz = wMinZ + (rem % dz);
        failPlacement(
          `Placement plan exceeds maxBlocks (${limits.maxBlocks}) at ${ox},${oy},${oz}`,
          worldLocation(ox, oy, oz),
        );
      }

      if (!firstLocations.has(paletteIndex))
        firstLocations.set(paletteIndex, worldLocation(wMinX, wMinY, wMinZ));
      if (wMinX < minX) minX = wMinX;
      if (wMinY < minY) minY = wMinY;
      if (wMinZ < minZ) minZ = wMinZ;
      if (wMaxX > maxX) maxX = wMaxX;
      if (wMaxY > maxY) maxY = wMaxY;
      if (wMaxZ > maxZ) maxZ = wMaxZ;

      const cx0 = Math.floor(wMinX / CHUNK);
      const cx1 = Math.floor((wMaxX - 1) / CHUNK);
      const cz0 = Math.floor(wMinZ / CHUNK);
      const cz1 = Math.floor((wMaxZ - 1) / CHUNK);
      for (let cx = cx0; cx <= cx1; cx++) {
        const x0 = Math.max(wMinX, cx * CHUNK);
        const x1 = Math.min(wMaxX, (cx + 1) * CHUNK);
        for (let cz = cz0; cz <= cz1; cz++) {
          const z0 = Math.max(wMinZ, cz * CHUNK);
          const z1 = Math.min(wMaxZ, (cz + 1) * CHUNK);
          boxes.push({
            min: [x0, wMinY, z0],
            max: [x1, wMaxY, z1],
            id: paletteIndex,
            chunkX: cx,
            chunkZ: cz,
          });
        }
      }
    }

    if (placementOrder === 'chunk') {
      boxes.sort(
        (a, b) =>
          a.chunkX! - b.chunkX! ||
          a.chunkZ! - b.chunkZ! ||
          a.min[1] - b.min[1] ||
          a.min[2] - b.min[2] ||
          a.min[0] - b.min[0] ||
          a.max[1] - b.max[1] ||
          a.max[2] - b.max[2] ||
          a.max[0] - b.max[0],
      );
    } else {
      boxes.sort(
        (a, b) =>
          a.min[1] - b.min[1] ||
          a.min[2] - b.min[2] ||
          a.min[0] - b.min[0] ||
          a.max[1] - b.max[1] ||
          a.max[2] - b.max[2] ||
          a.max[0] - b.max[0],
      );
    }
    const mergedBoxes = boxes.length;
    return {
      boxes: boxes.reverse(),
      mergedBoxes,
      totalBlocks,
      bounds:
        totalBlocks === 0
          ? null
          : { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      anchors: {},
      resolveEntries: palette.map((state, id) => ({
        id,
        state,
        ...(firstLocations.has(id) ? { location: firstLocations.get(id)! } : {}),
      })),
    };
  }

  function sourceTick(): boolean {
    if (source.kind === 'build') {
      const generationDone = generationTick();
      if (!generationDone) return false;
      if (settled || cancelled) return false;
      return beginPreparedWrite(prepareBuildWrite());
    }
    return beginPreparedWrite(preparePlacementWrite(placementSnapshot!));
  }

  function emitWrittenBoxes(boxes: readonly PlanBox[], stateId: number, startBlocks: number): void {
    if (!hooks?.onBoxWritten || boxes.length === 0) return;
    const state = resolvedStates.get(stateId);
    if (!state)
      throw new BuildError('INVALID', `Missing resolved block state for palette id ${stateId}`, snapshotStats(), {
        phase: progressState.phase,
      });
    const verification = Object.freeze({ ...stats.verification });
    const fillCalls = stats.fillCalls;
    let written = startBlocks;
    let firstError: unknown;
    let firstLocation: Vector3 | undefined;
    for (const box of boxes) {
      const volume = cuboidVolume(box);
      written += volume;
      const location = worldLocation(box.min[0], box.min[1], box.min[2]);
      try {
        hooks.onBoxWritten({
          bounds: {
            min: [box.min[0], box.min[1], box.min[2]],
            max: [box.max[0], box.max[1], box.max[2]],
          },
          state,
          blocks: volume,
          blocksWritten: written,
          fillCalls,
          verification,
        });
      } catch (error) {
        if (firstError === undefined) {
          firstError = error;
          firstLocation = location;
        }
      }
    }
    if (firstError !== undefined && !settled && !cancelled && firstLocation) {
      throw new BuildError(
        'WRITE_FAILED',
        `Write record hook failed at ${firstLocation.x},${firstLocation.y},${firstLocation.z}: ${errorMessage(firstError)}`,
        snapshotStats(),
        {
          phase: progressState.phase,
          location: firstLocation,
          cause: firstError,
        },
      );
    }
  }

  function writeTick() {
    if (settled || cancelled) return;
    progressState.phase = 'writing';
    let callsThisTick = 0;
    let blocksThisTick = 0;

    for (;;) {
      if (settled || cancelled) return;
      if (!currentBox && queuedBoxes.length === 0) break;
      if (callsThisTick >= limits.callsPerTick || blocksThisTick >= limits.blocksPerTick) {
        schedule();
        return;
      }
      if (!currentBox) currentBox = queuedBoxes.pop()!;
      const remainingBlocks = limits.blocksPerTick - blocksThisTick;
      while (currentBox && cuboidVolume(currentBox) > remainingBlocks) {
        const [head, tail] = splitPlanBox(currentBox, remainingBlocks);
        if (tail) queuedBoxes.push(tail);
        currentBox = head;
      }
      const fill = currentBox!;
      const [minX, minY, minZ] = fill.min;
      const [maxX, maxY, maxZ] = fill.max;
      const permutation = permutations.get(fill.id);
      if (!permutation)
        throw new BuildError('INVALID', `Missing resolved block state for palette id ${fill.id}`, snapshotStats(), {
          phase: progressState.phase,
          location: worldLocation(minX, minY, minZ),
        });

      stats.fillCalls++;
      callsThisTick++;
      const min = worldLocation(minX, minY, minZ);
      const maxInclusive = worldLocation(maxX - 1, maxY - 1, maxZ - 1);
      let verificationResult: FillVerificationResult | void;
      try {
        verificationResult = host.fill(dimension, min, maxInclusive, permutation, stats.verification.applied);
      } catch (error) {
        if (settled || cancelled) return;
        let unloaded = false;
        try {
          unloaded = host.isUnloaded(error);
        } catch {
          unloaded = false;
        }
        if (unloaded) {
          if (pendingRetries >= limits.maxChunkRetries) {
            throw new BuildError(
              'UNLOADED',
              `Chunk remained unloaded after ${limits.maxChunkRetries} retries at ${minX},${minY},${minZ}: ${errorMessage(error)}`,
              snapshotStats(),
              {
                phase: progressState.phase,
                location: min,
                cause: error,
              },
            );
          }
          pendingRetries++;
          stats.retries++;
          schedule();
          return;
        }
        throw new BuildError(
          'WRITE_FAILED',
          `Block fill failed at ${minX},${minY},${minZ}: ${errorMessage(error)}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            location: min,
            cause: error,
          },
        );
      }
      if (settled || cancelled) return;

      if (verificationResult) {
        stats.verification.checkedCells += verificationResult.checkedCells;
        stats.verification.failedCells += verificationResult.failedCells;
      }
      if (verificationResult && verificationResult.failedCells > 0) {
        throw new BuildError(
          'WRITE_FAILED',
          verificationResult.failure ?? `Block verification failed at ${minX},${minY},${minZ}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            location: min,
          },
        );
      }

      pendingRetries = 0;
      const volume = cuboidVolume(fill);
      blocksThisTick += volume;
      stats.blocksWritten += volume;
      progressState.blocksWritten = stats.blocksWritten;
      currentBox = null;
      emitWrittenBoxes([fill], fill.id, stats.blocksWritten - volume);
    }

    succeed();
  }

  function writeTickHybrid() {
    if (settled || cancelled) return;
    progressState.phase = 'writing';
    let callsThisTick = 0;
    let blocksThisTick = 0;

    for (;;) {
      if (settled || cancelled) return;
      if (!currentUnit && queuedUnits.length === 0) break;
      if (callsThisTick >= limits.callsPerTick || blocksThisTick >= limits.blocksPerTick) {
        schedule();
        return;
      }
      if (!currentUnit) currentUnit = queuedUnits.pop()!;
      const remainingBlocks = limits.blocksPerTick - blocksThisTick;
      while (currentUnit && workUnitVolume(currentUnit) > remainingBlocks) {
        const [head, tail] = splitWorkUnit(currentUnit, remainingBlocks);
        if (tail) queuedUnits.push(tail);
        currentUnit = head;
      }
      const unit = currentUnit!;
      const id = unit.kind === 'box' ? unit.box.id : unit.id;
      const firstBox = unit.kind === 'box' ? unit.box : unit.boxes[0]!;
      const minX = firstBox.min[0];
      const minY = firstBox.min[1];
      const minZ = firstBox.min[2];
      const min = worldLocation(minX, minY, minZ);
      const permutation = permutations.get(id);
      if (!permutation)
        throw new BuildError('INVALID', `Missing resolved block state for palette id ${id}`, snapshotStats(), {
          phase: progressState.phase,
          location: min,
        });

      stats.fillCalls++;
      callsThisTick++;
      let verificationResult: FillVerificationResult | void;
      try {
        if (unit.kind === 'box') {
          const box = unit.box;
          verificationResult = host.fill(
            dimension,
            worldLocation(box.min[0], box.min[1], box.min[2]),
            worldLocation(box.max[0] - 1, box.max[1] - 1, box.max[2] - 1),
            permutation,
            stats.verification.applied,
          );
        } else {
          const locations: Vector3[] = [];
          for (const box of unit.boxes) {
            for (let x = box.min[0]; x < box.max[0]; x++) {
              for (let y = box.min[1]; y < box.max[1]; y++) {
                for (let z = box.min[2]; z < box.max[2]; z++) {
                  locations.push(worldLocation(x, y, z));
                }
              }
            }
          }
          verificationResult = host.fillList!(
            dimension,
            locations,
            permutation,
            stats.verification.applied,
          );
        }
      } catch (error) {
        if (settled || cancelled) return;
        let unloaded = false;
        try {
          unloaded = host.isUnloaded(error);
        } catch {
          unloaded = false;
        }
        if (unloaded) {
          if (pendingRetries >= limits.maxChunkRetries) {
            throw new BuildError(
              'UNLOADED',
              `Chunk remained unloaded after ${limits.maxChunkRetries} retries at ${minX},${minY},${minZ}: ${errorMessage(error)}`,
              snapshotStats(),
              {
                phase: progressState.phase,
                location: min,
                cause: error,
              },
            );
          }
          pendingRetries++;
          stats.retries++;
          schedule();
          return;
        }
        throw new BuildError(
          'WRITE_FAILED',
          `Block fill failed at ${minX},${minY},${minZ}: ${errorMessage(error)}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            location: min,
            cause: error,
          },
        );
      }
      if (settled || cancelled) return;

      if (verificationResult) {
        stats.verification.checkedCells += verificationResult.checkedCells;
        stats.verification.failedCells += verificationResult.failedCells;
      }
      if (verificationResult && verificationResult.failedCells > 0) {
        throw new BuildError(
          'WRITE_FAILED',
          verificationResult.failure ?? `Block verification failed at ${minX},${minY},${minZ}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            location: min,
          },
        );
      }

      pendingRetries = 0;
      const volume = workUnitVolume(unit);
      blocksThisTick += volume;
      stats.blocksWritten += volume;
      progressState.blocksWritten = stats.blocksWritten;
      currentUnit = null;
      emitWrittenBoxes(
        unit.kind === 'box' ? [unit.box] : unit.boxes,
        id,
        stats.blocksWritten - volume,
      );
    }

    succeed();
  }

  function onTick() {
    if (settled || cancelled) return;
    stats.ticks++;
    try {
      if (stage === 'preparing') {
        const ready = sourceTick();
        if (!ready) {
          if (!settled && !cancelled) schedule();
          return;
        }
      }
      if (stage === 'writing') {
        if (hybridQueueActive) writeTickHybrid();
        else writeTick();
      }
    } catch (error) {
      if (settled) return;
      if (error instanceof BuildError) {
        rejectWith(error);
      } else {
        reject('WRITE_FAILED', `Build failed: ${errorMessage(error)}`, { cause: error });
      }
    }
  }

  const job: BuildJob = {
    cancel,
    done,
    progress: progressState,
  };
  host.registerFailure?.((error) => {
    if (settled) return;
    if (error instanceof BuildError) {
      rejectWith(error);
    } else {
      reject('WRITE_FAILED', `Scheduling next tick failed: ${errorMessage(error)}`, { cause: error });
    }
  });
  schedule();
  return job;
}
