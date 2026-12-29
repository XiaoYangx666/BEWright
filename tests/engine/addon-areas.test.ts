import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dimension, TickingAreaOptions } from '@minecraft/server';
import type { BuildJob, BuildResult } from '@bewright/bedrock';
import { createAreaPool } from '../../apps/addon/src/areas.js';

const dimension = { heightRange: { min: -64, max: 320 } } as Dimension;
const bounds = { min: [-16, 12, -1], max: [16, 320, 16] } as const;
const result: BuildResult = {
  stats: { blocksWritten: 1, fillCalls: 1, retries: 0, ticks: 1 },
  anchors: {},
  bounds: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  const loading = deferred<void>();
  const writes = deferred<BuildResult>();
  const requests: TickingAreaOptions[] = [];
  const ids = new Set(['foreign']);
  const timers = new Map<number, () => void>();
  let serial = 0;
  let started = 0;
  const api = {
    hasCapacity: () => true,
    hasTickingArea: (id: string) => ids.has(id),
    createTickingArea(id: string, options: TickingAreaOptions) {
      requests.push(options);
      ids.add(id);
      return loading.promise;
    },
    removeTickingArea(id: string) {
      ids.delete(id);
    },
  };
  const warnings: string[] = [];
  const pool = createAreaPool(() => api, {
    runTimeout(callback, ticks) {
      assert.ok(ticks);
      timers.set(++serial, callback);
      return serial;
    },
    clearRun(id) { timers.delete(id); },
  }, message => warnings.push(message));
  function start(): BuildJob {
    started++;
    return {
      progress: { phase: 'writing', blocksWritten: 0, totalBlocks: 1, generationSteps: 0 },
      done: writes.promise,
      cancel() { writes.reject({ code: 'CANCELLED' }); },
    };
  }
  return { pool, start, loading, writes, requests, ids, timers, api, warnings, started: () => started };
}

test('shared footprint waits for chunks and survives cancellation of one owner', async () => {
  const t = setup();
  const a = t.pool.build(dimension, bounds, t.start);
  const b = t.pool.build(dimension, { ...bounds, min: [-15, 30, -2] }, t.start);
  assert.deepEqual(t.requests, [{ dimension, from: { x: -16, y: 12, z: -1 }, to: { x: 15, y: 12, z: 15 } }]);
  assert.equal(t.started(), 0);
  a.cancel();
  await assert.rejects(a.done, { code: 'CANCELLED' });
  t.loading.resolve();
  await t.loading.promise;
  assert.equal(t.started(), 1);
  assert.equal(b.progress.phase, 'writing');
  assert.equal(t.ids.size, 2);
  t.writes.resolve(result);
  assert.equal(await b.done, result);
  assert.deepEqual([...t.ids], ['foreign']);
  assert.equal(t.timers.size, 0);
});

test('late chunk completion after timeout or cancellation cannot start writing', async () => {
  for (const code of ['CANCELLED', 'UNLOADED']) {
    const t = setup();
    const job = t.pool.build(dimension, bounds, t.start);
    if (code === 'CANCELLED') job.cancel();
    else t.timers.get(1)!();
    await assert.rejects(job.done, { code });
    assert.deepEqual([...t.ids], ['foreign']);
    // Simulate a late native completion recreating the already cancelled area.
    t.ids.add('bewright_1');
    t.loading.resolve();
    await t.loading.promise;
    assert.equal(t.started(), 0);
    assert.deepEqual([...t.ids], ['foreign']);
  }
});

test('area reservation rejects excess footprint, height and native capacity before loading', () => {
  const t = setup();
  assert.throws(() => t.pool.build(dimension, { ...bounds, max: [512, 22, 16] }, t.start), { code: 'UNLOADED' });
  assert.throws(() => t.pool.build(dimension, { ...bounds, max: [16, 321, 16] }, t.start), { code: 'INVALID' });
  t.api.hasCapacity = () => false;
  assert.throws(() => t.pool.build(dimension, bounds, t.start), { code: 'UNLOADED' });
  assert.equal(t.requests.length, 0);
});

test('load rejection, SDK startup failure, write failure and cancellation release reservations', async () => {
  for (const stage of ['load', 'startup', 'write', 'cancel']) {
    const t = setup();
    const job = t.pool.build(dimension, bounds, () => {
      if (stage === 'startup') throw new Error('startup');
      return t.start();
    });
    if (stage === 'load') t.loading.reject(new Error('load'));
    else {
      t.loading.resolve();
      await t.loading.promise;
      if (stage === 'write') t.writes.reject(new Error('write'));
      if (stage === 'cancel') job.cancel();
    }
    await assert.rejects(job.done, stage === 'load' ? { code: 'UNLOADED' } :
      stage === 'cancel' ? { code: 'CANCELLED' } : new RegExp(stage));
    assert.deepEqual([...t.ids], ['foreign']);
    assert.equal(t.timers.size, 0);
  }
});

test('cleanup retries are bounded and failures are logged', async () => {
  const t = setup();
  let calls = 0;
  t.api.removeTickingArea = () => { calls++; throw new Error('busy'); };
  const job = t.pool.build(dimension, bounds, t.start);
  t.loading.resolve();
  t.writes.resolve(result);
  await job.done;
  t.timers.get(2)!();
  t.timers.get(3)!();
  assert.equal(calls, 3);
  assert.equal(t.warnings.length, 1);
  assert.equal(t.timers.has(4), false);
});
