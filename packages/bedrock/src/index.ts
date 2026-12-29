import {
  BlockPermutation,
  BlockVolume,
  LocationInUnloadedChunkError,
  UnloadedChunksError,
  system,
  type Dimension,
  type Vector3,
} from '@minecraft/server';
import type { State } from '@bewright/core';
import type { BuildingDefinition } from '@bewright/runtime';
import { createBuild, type BuildHost, type BuildJob, type BuildLimits, type BuildOptions } from './engine.js';

export { BuildError } from './engine.js';
export type {
  BuildErrorCode,
  BuildLimits,
  BuildJob,
  BuildOptions,
  BuildPhase,
  BuildProgress,
  BuildResult,
  BuildStats,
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

function verifyFill(
  dimension: Dimension,
  min: Vector3,
  maxInclusive: Vector3,
  expectedCount: number,
  block: BlockPermutation,
): void {
  const count =
    (maxInclusive.x - min.x + 1) * (maxInclusive.y - min.y + 1) * (maxInclusive.z - min.z + 1);
  if (count !== expectedCount)
    throw new Error(`Bedrock fill volume expected ${count} blocks, got ${expectedCount}`);
  let missing = 0;
  let firstMissing: Vector3 | undefined;
  for (let x = min.x; x <= maxInclusive.x; x++) {
    for (let y = min.y; y <= maxInclusive.y; y++) {
      for (let z = min.z; z <= maxInclusive.z; z++) {
        const location = { x, y, z };
        const actual = dimension.getBlock(location);
        if (!actual || !samePermutation(actual.permutation, block)) {
          missing++;
          firstMissing ??= location;
        }
      }
    }
  }
  if (missing > 0) {
    throw new Error(
      `Bedrock fill left ${missing} of ${count} blocks unwritten at ${min.x},${min.y},${min.z}..${maxInclusive.x},${maxInclusive.y},${maxInclusive.z}` +
        (firstMissing ? ` (first mismatch at ${firstMissing.x},${firstMissing.y},${firstMissing.z})` : ''),
    );
  }
}

function fillRange(
  dimension: Dimension,
  min: Vector3,
  maxInclusive: Vector3,
  block: BlockPermutation,
): void {
  validateFillRange(min, maxInclusive);
  const volume = new BlockVolume(min, maxInclusive);
  const expected = volume.getCapacity();
  const placed = dimension.fillBlocks(volume, block);
  if (!placed || typeof placed.getCapacity !== 'function')
    throw new Error('Bedrock fillBlocks did not return a ListBlockVolume');
  // The returned volume is not proof that every cell landed (and may omit
  // unchanged cells), so always verify the real world contents.
  verifyFill(dimension, min, maxInclusive, expected, block);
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

function capBuildOptions(options: BuildOptions): BuildOptions {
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
  return { ...options, limits: capped };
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
  const token: JobToken = { cancelled: false };
  const job = createBuild(definition, capBuildOptions(options), createMinecraftHost(tickScheduler, token));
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
