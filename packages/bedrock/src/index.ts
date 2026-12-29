import {
  BlockPermutation,
  BlockVolume,
  LocationInUnloadedChunkError,
  UnloadedChunksError,
  system,
  type BlockVolumeBase,
  type Dimension,
  type Vector3,
} from '@minecraft/server';
import * as MinecraftServer from '@minecraft/server';
import type { PlacementPlan, State } from '@bewright/core';
import type { BuildingDefinition } from '@bewright/runtime';
import {
  createBuild,
  createPlacementBuild,
  type AppliedVerificationMode,
  type BuildHost,
  type BuildJob,
  type BuildLimits,
  type BuildOptions,
  type FillVerificationResult,
  type PlacementOptions,
} from './engine.js';

export { BuildError } from './engine.js';
export type { PlacementPlan } from '@bewright/core';
export type {
  AppliedVerificationMode,
  BuildErrorCode,
  BuildHooks,
  BuildLimits,
  BuildJob,
  BuildOptions,
  BuildPlacementOptions,
  BuildWriteRecord,
  BuildPhase,
  BuildProgress,
  BuildResult,
  BuildStats,
  BuildVerificationMode,
  BuildVerificationStats,
  PlacementBatchMode,
  PlacementOptions,
  PlacementWriteOrder,
} from './engine.js';

function validateState(state: State): void {
  if (!state || typeof state !== 'object' || typeof state.name !== 'string' || !state.name)
    throw new Error('Block state needs a non-empty name');
  const states = state.states ?? {};
  if (typeof states !== 'object' || states === null || Array.isArray(states))
    throw new Error(`Block state ${state.name} has invalid states`);
  for (const [key, value] of Object.entries(states)) {
    if (!key) throw new Error(`Block state ${state.name} has an empty state name`);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
      throw new Error(`Block state ${state.name}.${key} must be a string, number or boolean`);
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error(`Block state ${state.name}.${key} must be a finite number`);
  }
}

function resolvePermutation(state: State): BlockPermutation {
  validateState(state);
  const states = state.states ?? {};
  const permutation = BlockPermutation.resolve(state.name as never, { ...states } as never);
  if (!permutation) throw new Error(`Block state ${state.name} resolved to no BlockPermutation`);
  const resolvedStates = permutation.getAllStates();
  for (const [key, expectedValue] of Object.entries(states)) {
    if (!Object.hasOwn(resolvedStates, key))
      throw new Error(`Block state ${state.name} was resolved without requested state ${key}`);
    const actualValue = resolvedStates[key];
    if (actualValue !== expectedValue)
      throw new Error(
        `Block state ${state.name} resolved ${key}=${String(actualValue)}, expected ${String(expectedValue)}`,
      );
  }
  return permutation;
}

function validateFillRange(min: Vector3, maxInclusive: Vector3): void {
  for (const [label, point] of [
    ['min', min],
    ['max', maxInclusive],
  ] as const) {
    if (
      !point ||
      !Number.isSafeInteger(point.x) ||
      !Number.isSafeInteger(point.y) ||
      !Number.isSafeInteger(point.z)
    )
      throw new Error(`Bedrock fill ${label} must contain safe integer coordinates`);
  }
  if (min.x > maxInclusive.x || min.y > maxInclusive.y || min.z > maxInclusive.z)
    throw new Error(
      `Bedrock fill has an inverted range ${min.x},${min.y},${min.z}..${maxInclusive.x},${maxInclusive.y},${maxInclusive.z}`,
    );
}

function samePermutation(actual: BlockPermutation, expected: BlockPermutation): boolean {
  if (!actual || actual.type?.id !== expected.type?.id) return false;
  const actualStates = actual.getAllStates();
  const expectedStates = expected.getAllStates();
  const keys = Object.keys(expectedStates);
  if (Object.keys(actualStates).length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(actualStates, key) && actualStates[key] === expectedStates[key]);
}

function verificationRangeText(min: Vector3, maxInclusive: Vector3): string {
  return `${min.x},${min.y},${min.z}..${maxInclusive.x},${maxInclusive.y},${maxInclusive.z}`;
}

/**
 * Deterministic sample points for `sample` verification: unique corners,
 * center, and a bounded deterministic scatter (at most 32 cells per fill).
 */
function sampleVerificationLocations(min: Vector3, maxInclusive: Vector3): Vector3[] {
  const dx = maxInclusive.x - min.x + 1;
  const dy = maxInclusive.y - min.y + 1;
  const dz = maxInclusive.z - min.z + 1;
  const volume = dx * dy * dz;
  const locations: Vector3[] = [];
  const seen = new Set<number>();
  const add = (lx: number, ly: number, lz: number): void => {
    const index = (lx * dy + ly) * dz + lz;
    if (seen.has(index)) return;
    seen.add(index);
    locations.push({ x: min.x + lx, y: min.y + ly, z: min.z + lz });
  };
  const xs = dx === 1 ? [0] : [0, dx - 1];
  const ys = dy === 1 ? [0] : [0, dy - 1];
  const zs = dz === 1 ? [0] : [0, dz - 1];
  for (const lx of xs) for (const ly of ys) for (const lz of zs) add(lx, ly, lz);
  add(Math.floor((dx - 1) / 2), Math.floor((dy - 1) / 2), Math.floor((dz - 1) / 2));
  const target = Math.min(volume, Math.max(locations.length, Math.ceil(volume / 4), 1), 32);
  let seed =
    (Math.imul(dx, 73856093) ^ Math.imul(dy, 19349663) ^ Math.imul(dz, 83492791)) >>> 0;
  let attempts = 0;
  while (locations.length < target && attempts < target * 16) {
    attempts++;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const index = Math.floor((seed / 4294967296) * volume);
    const lz = index % dz;
    const rest = Math.floor(index / dz);
    const ly = rest % dy;
    const lx = Math.floor(rest / dy);
    add(lx, ly, lz);
  }
  if (locations.length < target) {
    for (let lx = 0; lx < dx && locations.length < target; lx++)
      for (let ly = 0; ly < dy && locations.length < target; ly++)
        for (let lz = 0; lz < dz && locations.length < target; lz++) add(lx, ly, lz);
  }
  return locations;
}

function verifyFill(
  dimension: Dimension,
  min: Vector3,
  maxInclusive: Vector3,
  expectedCount: number,
  block: BlockPermutation,
  verification: AppliedVerificationMode,
): FillVerificationResult {
  const count =
    (maxInclusive.x - min.x + 1) * (maxInclusive.y - min.y + 1) * (maxInclusive.z - min.z + 1);
  if (count !== expectedCount)
    throw new Error(`Bedrock fill volume expected ${count} blocks, got ${expectedCount}`);
  if (verification === 'none') return { checkedCells: 0, failedCells: 0 };

  let checked = 0;
  let missing = 0;
  let firstMissing: Vector3 | undefined;
  if (verification === 'full') {
    for (let x = min.x; x <= maxInclusive.x; x++) {
      for (let y = min.y; y <= maxInclusive.y; y++) {
        for (let z = min.z; z <= maxInclusive.z; z++) {
          checked++;
          const location = { x, y, z };
          const actual = dimension.getBlock(location);
          if (!actual || !samePermutation(actual.permutation, block)) {
            missing++;
            firstMissing ??= location;
          }
        }
      }
    }
  } else {
    for (const location of sampleVerificationLocations(min, maxInclusive)) {
      checked++;
      const actual = dimension.getBlock(location);
      if (!actual || !samePermutation(actual.permutation, block)) {
        missing++;
        firstMissing ??= location;
      }
    }
  }
  if (missing > 0) {
    const first = firstMissing
      ? ` (first mismatch at ${firstMissing.x},${firstMissing.y},${firstMissing.z})`
      : '';
    const failure =
      verification === 'full'
        ? `Bedrock fill left ${missing} of ${count} blocks unwritten at ${verificationRangeText(min, maxInclusive)}${first}`
        : `Bedrock fill sample verification found ${missing} of ${checked} sampled blocks mismatched at ${verificationRangeText(min, maxInclusive)}${first}`;
    return { checkedCells: checked, failedCells: missing, failure };
  }
  return { checkedCells: checked, failedCells: 0 };
}

function fillRange(
  dimension: Dimension,
  min: Vector3,
  maxInclusive: Vector3,
  block: BlockPermutation,
  verification: AppliedVerificationMode = 'full',
): FillVerificationResult {
  validateFillRange(min, maxInclusive);
  const volume = new BlockVolume(min, maxInclusive);
  const expected = volume.getCapacity();
  const placed = dimension.fillBlocks(volume, block);
  if (!placed || typeof placed.getCapacity !== 'function')
    throw new Error('Bedrock fillBlocks did not return a ListBlockVolume');
  if (verification === 'full') {
    const contains = (dimension as unknown as { containsBlock?: unknown }).containsBlock;
    if (typeof contains === 'function') {
      try {
        const mismatch = (contains as (volume: unknown, filter: unknown) => boolean).call(
          dimension,
          volume,
          { excludePermutations: [block] },
        );
        if (mismatch === false) return { checkedCells: expected, failedCells: 0 };
      } catch {
        // Fall back to per-cell readback below.
      }
    }
  }
  // The returned volume is not proof that every cell landed (and may omit
  // unchanged cells), so verify the real world contents according to policy.
  return verifyFill(dimension, min, maxInclusive, expected, block, verification);
}

function sampleListVerificationLocations(locations: readonly Vector3[]): Vector3[] {
  if (locations.length <= 32) return locations.map((location) => ({ ...location }));
  const result: Vector3[] = [];
  const seen = new Set<number>();
  const addIndex = (index: number) => {
    if (result.length >= 32 || seen.has(index) || index < 0 || index >= locations.length) return;
    seen.add(index);
    const location = locations[index]!;
    result.push({ x: location.x, y: location.y, z: location.z });
  };
  addIndex(0);
  addIndex(locations.length - 1);
  addIndex(Math.floor((locations.length - 1) / 2));
  let seed = Math.imul(locations.length, 2654435761) >>> 0;
  let attempts = 0;
  while (result.length < 32 && attempts < 256) {
    attempts++;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    addIndex(Math.floor((seed / 4294967296) * locations.length));
  }
  for (let index = 0; index < locations.length && result.length < 32; index++) addIndex(index);
  return result;
}

function verifyListCells(
  dimension: Dimension,
  locations: readonly Vector3[],
  block: BlockPermutation,
): FillVerificationResult {
  let checked = 0;
  let missing = 0;
  let firstMissing: Vector3 | undefined;
  for (const location of locations) {
    checked++;
    const actual = dimension.getBlock(location);
    if (!actual || !samePermutation(actual.permutation, block)) {
      missing++;
      firstMissing ??= { x: location.x, y: location.y, z: location.z };
    }
  }
  if (missing > 0) {
    const first = firstMissing
      ? ` (first mismatch at ${firstMissing.x},${firstMissing.y},${firstMissing.z})`
      : '';
    return {
      checkedCells: checked,
      failedCells: missing,
      failure: `Bedrock list fill left ${missing} of ${locations.length} blocks unwritten${first}`,
    };
  }
  return { checkedCells: checked, failedCells: 0 };
}

type ListBlockVolumeConstructor = new (locations: Vector3[]) => BlockVolumeBase;

function getListBlockVolumeConstructor(): ListBlockVolumeConstructor | undefined {
  // Read the optional API through the module namespace so an older runtime
  // that lacks ListBlockVolume does not fail module evaluation; hybrid mode
  // then simply falls back to box fills.
  const candidate = (MinecraftServer as unknown as { ListBlockVolume?: unknown }).ListBlockVolume;
  return typeof candidate === 'function' ? (candidate as ListBlockVolumeConstructor) : undefined;
}

function fillListRange(
  dimension: Dimension,
  locations: readonly Vector3[],
  block: BlockPermutation,
  verification: AppliedVerificationMode = 'full',
): FillVerificationResult {
  for (const location of locations) {
    if (
      !location ||
      !Number.isSafeInteger(location.x) ||
      !Number.isSafeInteger(location.y) ||
      !Number.isSafeInteger(location.z)
    )
      throw new Error('Bedrock list fill locations must contain safe integer coordinates');
  }
  if (locations.length === 0) return { checkedCells: 0, failedCells: 0 };
  const ListBlockVolume = getListBlockVolumeConstructor();
  if (!ListBlockVolume) throw new Error('ListBlockVolume is unavailable');
  const volume = new ListBlockVolume(locations.map((location) => ({ ...location })));
  const placed = dimension.fillBlocks(volume, block);
  if (!placed || typeof placed.getCapacity !== 'function')
    throw new Error('Bedrock list fillBlocks did not return a ListBlockVolume');
  if (verification === 'none') return { checkedCells: 0, failedCells: 0 };
  if (verification === 'full') {
    const contains = (dimension as unknown as { containsBlock?: unknown }).containsBlock;
    if (typeof contains === 'function') {
      try {
        const mismatch = (contains as (volume: unknown, filter: unknown) => boolean).call(
          dimension,
          volume,
          { excludePermutations: [block] },
        );
        if (mismatch === false) {
          return { checkedCells: locations.length, failedCells: 0 };
        }
      } catch {
        // Fall back to per-cell readback below.
      }
    }
    return verifyListCells(dimension, locations, block);
  }
  const sample = sampleListVerificationLocations(locations);
  let checked = 0;
  let missing = 0;
  let firstMissing: Vector3 | undefined;
  for (const location of sample) {
    checked++;
    const actual = dimension.getBlock(location);
    if (!actual || !samePermutation(actual.permutation, block)) {
      missing++;
      firstMissing ??= { x: location.x, y: location.y, z: location.z };
    }
  }
  if (missing > 0) {
    const first = firstMissing
      ? ` (first mismatch at ${firstMissing.x},${firstMissing.y},${firstMissing.z})`
      : '';
    return {
      checkedCells: checked,
      failedCells: missing,
      failure: `Bedrock list fill sample verification found ${missing} of ${checked} sampled blocks mismatched${first}`,
    };
  }
  return { checkedCells: checked, failedCells: 0 };
}

const UNLOADED_MESSAGE = /unloaded chunk|chunk(?: is| was)? not loaded|location.*unloaded|unloaded.*chunk/i;

function isUnloadedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof UnloadedChunksError || error instanceof LocationInUnloadedChunkError) return true;
  const candidate = error as { name?: unknown; message?: unknown; constructor?: { name?: unknown } };
  const name =
    typeof candidate.name === 'string'
      ? candidate.name
      : typeof candidate.constructor?.name === 'string'
        ? candidate.constructor.name
        : '';
  if (
    name === 'UnloadedChunksError' ||
    name === 'LocationInUnloadedChunkError' ||
    name === 'PositionInUnloadedChunkError' ||
    name.includes('UnloadedChunk')
  )
    return true;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return UNLOADED_MESSAGE.test(message);
}

const REAL_TICK_CAPS = Object.freeze({
  blocksPerTick: 4096,
  callsPerTick: 64,
  stepsPerTick: 32,
});

type JobToken = {
  cancelled: boolean;
  fail?: (error: unknown) => void;
};
type ScheduledEntry = { run: () => void; token: JobToken };

/**
 * A single FIFO round-robin scheduler for all real `startBuild` jobs.
 *
 * Only one `system.run` pump is kept pending at a time, and each real tick
 * executes at most one live job slice. Each slice caps generation steps, fill
 * calls and written blocks so concurrent jobs cannot multiply the per-tick
 * budget. Canceled tokens are skipped without consuming a tick. If scheduling
 * the next pump fails, every queued job is rejected with WRITE_FAILED and its
 * resources are released; the queue is cleared so later jobs can continue.
 */
class MinecraftTickScheduler {
  private queue: ScheduledEntry[] = [];
  private scheduled = false;
  private lastPumpTick: number | undefined;

  enqueue(token: JobToken, run: () => void): void {
    if (token.cancelled) return;
    this.queue.push({ token, run });
    this.ensurePump();
  }

  private failQueued(error: unknown): void {
    const entries = this.queue;
    this.queue = [];
    const seen = new Set<JobToken>();
    for (const entry of entries) {
      if (entry.token.cancelled || seen.has(entry.token)) continue;
      seen.add(entry.token);
      entry.token.cancelled = true;
      try {
        entry.token.fail?.(error);
      } catch {
        // Keep notifying the remaining queued jobs.
      }
    }
  }

  private ensurePump(): void {
    if (this.scheduled) return;
    if (!this.queue.some((entry) => !entry.token.cancelled)) return;
    this.scheduled = true;
    try {
      system.run(() => this.pump());
    } catch (error) {
      this.scheduled = false;
      this.failQueued(error);
    }
  }

  private pump(): void {
    this.scheduled = false;
    const tick = system.currentTick;
    if (typeof tick === 'number' && this.lastPumpTick === tick) {
      // A callback fired again within the same world tick (for example a job
      // started at the end of the tick after the previous pump). Defer without
      // running a second slice in this tick; system.run from this callback
      // runs on the next tick.
      this.ensurePump();
      return;
    }
    if (typeof tick === 'number') this.lastPumpTick = tick;
    try {
      while (this.queue.length) {
        const entry = this.queue.shift()!;
        if (entry.token.cancelled) continue;
        entry.run();
        break;
      }
    } finally {
      this.queue = this.queue.filter((entry) => !entry.token.cancelled);
      if (this.queue.length) this.ensurePump();
    }
  }
}

const tickScheduler = new MinecraftTickScheduler();

function createMinecraftHost(scheduler: MinecraftTickScheduler, token: JobToken): BuildHost {
  return {
    nextTick(fn) {
      scheduler.enqueue(token, () => fn());
    },
    resolve: resolvePermutation,
    fill: fillRange,
    ...(getListBlockVolumeConstructor() ? { fillList: fillListRange } : {}),
    isUnloaded: isUnloadedError,
    registerFailure(fail) {
      token.fail = fail;
    },
  };
}

function capLimit(value: number | undefined, cap: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return value;
  return Math.min(value, cap);
}

function capOptions<T extends BuildOptions>(options: T): T {
  if (!options || typeof options !== 'object') return options;
  const limits = options.limits;
  if (limits === undefined || limits === null || typeof limits !== 'object') return options;
  const capped: BuildLimits = {
    ...limits,
    blocksPerTick: capLimit(limits.blocksPerTick, REAL_TICK_CAPS.blocksPerTick),
    callsPerTick: capLimit(limits.callsPerTick, REAL_TICK_CAPS.callsPerTick),
    stepsPerTick: capLimit(limits.stepsPerTick, REAL_TICK_CAPS.stepsPerTick),
  };
  // Leave omitted properties undefined so the engine applies the same
  // defaults (4096 / 64 / 32) and reports clear synchronous limit errors for
  // non-numeric or non-positive values.
  for (const name of ['blocksPerTick', 'callsPerTick', 'stepsPerTick'] as const) {
    if (capped[name] === undefined) delete capped[name];
  }
  return { ...options, limits: capped } as T;
}

function startTrackedJob(create: (host: BuildHost) => BuildJob): BuildJob {
  const token: JobToken = { cancelled: false };
  const job = create(createMinecraftHost(tickScheduler, token));
  void job.done.then(
    () => {
      token.cancelled = true;
    },
    () => {
      token.cancelled = true;
    },
  );
  return {
    cancel() {
      token.cancelled = true;
      job.cancel();
    },
    done: job.done,
    progress: job.progress,
  };
}

/**
 * Start writing a building into a Minecraft Bedrock dimension.
 *
 * The returned job performs generation, block-state validation and native
 * writes across game ticks. Await `job.done` for the written world-space bounds,
 * anchors and cumulative stats, or call `job.cancel()` to reject with
 * `BuildError`. Real adapter jobs share a FIFO tick scheduler and are capped to
 * 4096 blocks, 64 fills and 32 generation steps per slice; callers may lower
 * those limits.
 */
export function startBuild(definition: BuildingDefinition, options: BuildOptions): BuildJob {
  return startTrackedJob((host) => createBuild(definition, capOptions(options), host));
}

/**
 * Start writing a `compilePlacementPlan` result directly (no Structure rebuild
 * and no per-cell expansion). `options.origin` is the world coordinate of the
 * plan's local `[0,0,0]`; the job shares the same chunk clipping, tick budgets,
 * verification, retries, cancellation, state prevalidation and write hooks as
 * `startBuild`.
 */
export function startPlacement(plan: PlacementPlan, options: PlacementOptions): BuildJob {
  return startTrackedJob((host) => createPlacementBuild(plan, capOptions(options), host));
}
