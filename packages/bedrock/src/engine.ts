import type { BlockPermutation, Dimension, Vector3 } from '@minecraft/server';
import { CHUNK, generateBuildingSteps } from '@bewright/runtime';
import type { Box, BuildingDefinition, GeneratedBuilding, State, Vec3 } from '@bewright/runtime';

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

export type BuildOptions = Readonly<{
  dimension: Dimension;
  origin: Vector3;
  allowedBounds: Box;
  params?: Readonly<Record<string, string | number | boolean>>;
  limits?: BuildLimits;
}>;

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
  fill: (dimension: Dimension, min: Vector3, maxInclusive: Vector3, block: BlockPermutation) => void;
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

type MutableStats = {
  blocksWritten: number;
  fillCalls: number;
  retries: number;
  ticks: number;
};

type NormalizedLimits = Readonly<{
  blocksPerTick: number;
  callsPerTick: number;
  stepsPerTick: number;
  maxSteps: number;
  maxChunkRetries: number;
  maxBlocks: number;
}>;

type RowCell = { x: number; id: number };
type Row = { y: number; z: number; cells: RowCell[] };
type Fill = Readonly<{ minX: number; maxX: number; y: number; z: number; id: number }>;

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function invalidSync(reason: string): never {
  throw new BuildError('INVALID', reason, { blocksWritten: 0, fillCalls: 0, retries: 0, ticks: 0 }, { phase: 'validating' });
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
  if (
    options.params !== undefined &&
    (options.params === null || typeof options.params !== 'object' || Array.isArray(options.params))
  )
    invalidSync('params must be an object when provided');
  // Snapshot primitive parameter values now: the definition is not generated
  // until a later tick, and callers must not be able to retarget the build by
  // mutating the original object in between.
  const params = Object.freeze({ ...(options.params ?? {}) });
  const dimension = options.dimension;

  const stats: MutableStats = { blocksWritten: 0, fillCalls: 0, retries: 0, ticks: 0 };
  const progressState = {
    phase: 'validating' as BuildPhase,
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };

  let settled = false;
  let cancelled = false;
  let stage: 'generating' | 'writing' | 'terminal' = 'generating';
  let generator: Generator<void, GeneratedBuilding, void> | null = null;
  let generated: GeneratedBuilding | null = null;
  let plannedBounds: Box | null = null;
  let plannedAnchors: Readonly<Record<string, Vector3>> = Object.freeze({});
  let fills: Fill[] = [];
  let permutations = new Map<number, BlockPermutation>();
  let fillIndex = 0;
  let fillOffset = 0;
  let pendingRetries = 0;

  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function snapshotStats(): BuildStats {
    return Object.freeze({ ...stats });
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
    fills = [];
    permutations = new Map();
    fillIndex = 0;
    fillOffset = 0;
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
        generator = generateBuildingSteps(definition, params);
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

  function plan(): boolean {
    const value = generated;
    if (!value)
      throw new BuildError('INVALID', 'Building generation returned no model', snapshotStats(), {
        phase: progressState.phase,
      });
    const { world, anchors: rawAnchors } = value;
    generated = null;

    const rows = new Map<string, Row>();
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
      const rowKey = `${wy},${wz}`;
      let row = rows.get(rowKey);
      if (!row) rows.set(rowKey, (row = { y: wy, z: wz, cells: [] }));
      row.cells.push({ x: wx, id });

      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    });

    progressState.totalBlocks = count;
    progressState.phase = 'validating';
    plannedAnchors = validateAnchors(rawAnchors ?? {});
    if (count === 0) {
      plannedBounds = null;
      succeed();
      return false;
    }
    plannedBounds = {
      min: [minX, minY, minZ],
      max: [maxX + 1, maxY + 1, maxZ + 1],
    };

    // Resolve every used block state before any world write so an invalid
    // state cannot leave a partially written structure.
    const resolved = new Map<number, BlockPermutation>();
    for (const id of [...firstLocations.keys()].sort((a, b) => a - b)) {
      if (settled || cancelled) return false;
      const state = world.palette[id];
      if (!state)
        throw new BuildError('INVALID', `Model palette has no state for id ${id}`, snapshotStats(), {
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
            location: firstLocations.get(id),
            cause: error,
          },
        );
      }
      if (permutation === undefined || permutation === null)
        throw new BuildError('INVALID', `Block state ${state.name} resolved to no permutation`, snapshotStats(), {
          phase: progressState.phase,
          location: firstLocations.get(id),
        });
      resolved.set(id, permutation);
    }
    if (settled || cancelled) return false;

    const sortedRows = [...rows.values()].sort((a, b) => a.y - b.y || a.z - b.z);
    const nextFills: Fill[] = [];
    for (const row of sortedRows) {
      row.cells.sort((a, b) => a.x - b.x);
      let start = row.cells[0]!;
      let endX = start.x;
      let currentId = start.id;
      for (let i = 1; i < row.cells.length; i++) {
        const cell = row.cells[i]!;
        if (
          cell.id === currentId &&
          cell.x === endX + 1 &&
          Math.floor(cell.x / CHUNK) === Math.floor(endX / CHUNK)
        ) {
          endX = cell.x;
        } else {
          nextFills.push({ minX: start.x, maxX: endX, y: row.y, z: row.z, id: currentId });
          start = cell;
          endX = cell.x;
          currentId = cell.id;
        }
      }
      nextFills.push({ minX: start.x, maxX: endX, y: row.y, z: row.z, id: currentId });
    }

    fills = nextFills;
    permutations = resolved;
    fillIndex = 0;
    fillOffset = 0;
    pendingRetries = 0;
    stage = 'writing';
    progressState.phase = 'writing';
    return true;
  }

  function writeTick() {
    if (settled || cancelled) return;
    progressState.phase = 'writing';
    let callsThisTick = 0;
    let blocksThisTick = 0;

    while (fillIndex < fills.length) {
      if (settled || cancelled) return;
      if (callsThisTick >= limits.callsPerTick || blocksThisTick >= limits.blocksPerTick) {
        schedule();
        return;
      }

      const fill = fills[fillIndex]!;
      const startX = fill.minX + fillOffset;
      const remaining = fill.maxX - startX + 1;
      const segmentBlocks = Math.min(remaining, limits.blocksPerTick - blocksThisTick);
      const endX = startX + segmentBlocks - 1;
      const permutation = permutations.get(fill.id);
      if (!permutation)
        throw new BuildError('INVALID', `Missing resolved block state for palette id ${fill.id}`, snapshotStats(), {
          phase: progressState.phase,
          location: worldLocation(startX, fill.y, fill.z),
        });

      stats.fillCalls++;
      callsThisTick++;
      const min = worldLocation(startX, fill.y, fill.z);
      const maxInclusive = worldLocation(endX, fill.y, fill.z);
      try {
        host.fill(dimension, min, maxInclusive, permutation);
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
              `Chunk remained unloaded after ${limits.maxChunkRetries} retries at ${startX},${fill.y},${fill.z}: ${errorMessage(error)}`,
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
          `Block fill failed at ${startX},${fill.y},${fill.z}: ${errorMessage(error)}`,
          snapshotStats(),
          {
            phase: progressState.phase,
            location: min,
            cause: error,
          },
        );
      }
      if (settled || cancelled) return;

      pendingRetries = 0;
      blocksThisTick += segmentBlocks;
      stats.blocksWritten += segmentBlocks;
      progressState.blocksWritten = stats.blocksWritten;
      fillOffset += segmentBlocks;
      if (fillOffset >= fill.maxX - fill.minX + 1) {
        fillIndex++;
        fillOffset = 0;
      }
    }

    if (fillIndex >= fills.length) succeed();
    else schedule();
  }

  function onTick() {
    if (settled || cancelled) return;
    stats.ticks++;
    try {
      if (stage === 'generating') {
        const generationDone = generationTick();
        if (!generationDone) {
          if (!settled && !cancelled) schedule();
          return;
        }
        if (settled || cancelled) return;
        const ready = plan();
        if (!ready || settled) return;
      }
      if (stage === 'writing') writeTick();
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
