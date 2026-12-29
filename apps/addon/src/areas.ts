import type { Dimension, System, TickingAreaManager } from '@minecraft/server';
import type { BuildJob, BuildProgress, BuildResult } from '@bewright/bedrock';
import type { AddonBox } from './controller.js';

type Manager = Pick<TickingAreaManager, 'hasCapacity' | 'createTickingArea' | 'removeTickingArea' | 'hasTickingArea'>;
type Entry = { id: string; refs: number; ready: Promise<void>; pending: boolean };
export type AreaLease = {
  readonly id: string;
  readonly ready: Promise<void>;
  release(): void;
  cancel(error?: unknown): void;
};

// Overworld only. Cap declared footprints independently of the program's sparse voxel limit.
const MAX_CHUNKS = 64;
const LOAD_TIMEOUT = 200;

function unavailable(reason: string) {
  return Object.assign(new Error(reason), { code: 'UNLOADED', reason });
}

function cancelledError(reason = 'Cancelled while loading chunks') {
  return Object.assign(new Error(reason), { code: 'CANCELLED', reason });
}

export function createAreaPool(
  manager: () => Manager,
  timer: Pick<System, 'runTimeout' | 'clearRun'>,
  warn: (message: string) => void,
) {
  const entries = new Map<string, Entry>();
  let sequence = 0;

  function remove(id: string, attempt = 0) {
    try {
      const api = manager();
      if (api.hasTickingArea(id)) api.removeTickingArea(id);
    } catch {
      if (attempt < 2) {
        try {
          timer.runTimeout(() => remove(id, attempt + 1), 1);
          return;
        } catch {
          // Scheduling can be unavailable during shutdown.
        }
      }
      warn(`BEWright: failed to release ticking area ${id}`);
    }
  }

  function reserve(dimension: Dimension, box: AddonBox): { key: string; entry: Entry } {
    const [x, y, z] = box.min;
    const [endX, endY, endZ] = box.max;
    const range = dimension.heightRange;
    if (y < range.min || endY > range.max)
      throw Object.assign(new Error('Build outside dimension height range'), { code: 'INVALID' });
    const x0 = Math.floor(x / 16), x1 = Math.floor((endX - 1) / 16);
    const z0 = Math.floor(z / 16), z1 = Math.floor((endZ - 1) / 16);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > MAX_CHUNKS)
      throw unavailable(`Build footprint exceeds ${MAX_CHUNKS} chunks`);
    const key = `${x0},${z0},${x1},${z1}`;
    let entry = entries.get(key);
    if (!entry) {
      const options = { dimension, from: { x, y, z }, to: { x: endX - 1, y, z: endZ - 1 } };
      const id = `bewright_${++sequence}`;
      let ready: Promise<void>;
      try {
        const api = manager();
        if (api.hasTickingArea(id) || !api.hasCapacity(options)) throw unavailable('No capacity');
        ready = api.createTickingArea(id, options);
      } catch {
        throw unavailable('Cannot reserve ticking area for this build');
      }
      entry = { id, refs: 0, ready, pending: true };
      entries.set(key, entry);
      void ready.then(
        () => {
          if (entries.get(key) === entry) entry!.pending = false;
        },
        () => {
          if (entries.get(key) === entry) entry!.pending = false;
        },
      );
    }
    entry.refs++;
    return { key, entry };
  }

  function releaseEntry(key: string, entry: Entry): void {
    if (--entry.refs > 0) return;
    if (entries.get(key) === entry) entries.delete(key);
    // A cancelled create can finish after the job has already settled.
    remove(entry.id);
    if (entry.pending) void entry.ready.then(() => remove(entry.id), () => {});
  }

  function lease(dimension: Dimension, box: AddonBox, timeoutTicks = LOAD_TIMEOUT): AreaLease {
    const { key, entry } = reserve(dimension, box);
    let released = false;
    let readySettled = false;
    let timeout: number | undefined;
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const clearTimer = () => {
      if (timeout === undefined) return;
      const handle = timeout;
      timeout = undefined;
      try {
        timer.clearRun(handle);
      } catch {
        warn(`BEWRIGHT: could not clear loading timer for ${entry.id}`);
      }
    };
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const settleReadyError = (error: unknown) => {
      if (readySettled) return;
      readySettled = true;
      clearTimer();
      rejectReady(error);
    };
    const settleReadyOk = () => {
      if (readySettled || released) return;
      readySettled = true;
      clearTimer();
      resolveReady();
    };
    const cancel = (error?: unknown) => {
      if (released) return;
      released = true;
      clearTimer();
      settleReadyError(error ?? cancelledError());
      releaseEntry(key, entry);
    };
    const release = () => {
      if (released) return;
      released = true;
      clearTimer();
      releaseEntry(key, entry);
    };
    entry.ready.then(
      () => {
        if (!released) settleReadyOk();
      },
      () => {
        if (released) return;
        const error = unavailable('Failed to load build chunks');
        settleReadyError(error);
        release();
      },
    );
    try {
      timeout = timer.runTimeout(() => {
        if (readySettled || released) return;
        const error = unavailable('Chunk loading timed out');
        settleReadyError(error);
        release();
      }, timeoutTicks);
    } catch (error) {
      cancel(error);
    }
    return {
      id: entry.id,
      ready,
      release,
      cancel,
    };
  }

  function build(dimension: Dimension, box: AddonBox, start: () => BuildJob): BuildJob {
    const { key, entry } = reserve(dimension, box);
    let inner: BuildJob | undefined;
    let phase: BuildProgress['phase'] = 'validating';
    let timeout: number | undefined;
    let fail!: (error: unknown) => void;
    let released = false;
    function clearTimer() {
      if (timeout === undefined) return;
      const handle = timeout;
      timeout = undefined;
      try {
        timer.clearRun(handle);
      } catch {
        warn(`BEWright: could not clear loading timer for ${entry.id}`);
      }
    }
    function release() {
      if (released) return;
      released = true;
      clearTimer();
      releaseEntry(key, entry);
    }
    const done = new Promise<BuildResult>((resolve, reject) => {
      fail = (error) => {
        if (released) return;
        if (phase !== 'cancelled') phase = 'failed';
        release();
        reject(error);
      };
      entry.ready.then(
        () => {
          if (released) return;
          try {
            clearTimer();
            inner = start();
            inner.done.then(
              (result) => {
                release();
                resolve(result);
              },
              fail,
            );
          } catch (error) {
            fail(error);
          }
        },
        () => {
          fail(unavailable('Failed to load build chunks'));
        },
      );
      try {
        timeout = timer.runTimeout(() => {
          if (!inner) fail(unavailable('Chunk loading timed out'));
        }, LOAD_TIMEOUT);
      } catch (error) {
        fail(error);
      }
    });
    return {
      done,
      get progress() {
        return inner?.progress ?? { phase, blocksWritten: 0, totalBlocks: 0, generationSteps: 0 };
      },
      cancel() {
        if (released) return;
        if (inner) return inner.cancel();
        phase = 'cancelled';
        fail(cancelledError('Cancelled while loading chunks'));
      },
    };
  }
  return { build, lease };
}
