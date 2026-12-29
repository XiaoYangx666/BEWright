/**
 * M3 procedural-maze isolated BDS smoke.
 * Bundled by tools/bedrock-smoke/run.ts with only `@minecraft/server` external.
 */
import { system, world, type Dimension } from '@minecraft/server';
import { startBuild } from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
// @ts-ignore examples/procedural-maze/building.ts is supplied by the M3 integration.
import mazeBuilding from '../../examples/procedural-maze/building.js';
import {
  MAZE_CANCEL_GEN_LIMITS,
  MAZE_CANCEL_WRITE_LIMITS,
  MAZE_CONCURRENT_LIMITS,
  MAZE_LIMITS,
  MAZE_MARKER,
  MAZE_PARAM_SETS,
  MAZE_SITES,
  MAZE_TICKING_AREAS,
  SENTINEL_BLOCK,
  mazeCharForBlock,
  mazeSize,
  mazeSiteBounds,
  type MazeParams,
  type MazeSite,
  type MazeVec3,
} from './maze-layout.js';

interface MazeProgressLive {
  readonly phase: string;
  readonly blocksWritten: number;
  readonly totalBlocks: number;
  readonly generationSteps?: number;
}

interface MazeResult {
  readonly bounds: unknown;
  readonly stats: unknown;
  readonly anchors?: unknown;
}

interface MazeJob {
  readonly progress: MazeProgressLive;
  readonly done: Promise<MazeResult>;
  cancel(): void;
}

interface MazeLimits {
  stepsPerTick?: number;
  maxSteps?: number;
  blocksPerTick?: number;
  callsPerTick?: number;
  maxChunkRetries?: number;
  maxBlocks?: number;
}

interface MazeBuildOptions {
  dimension: Dimension;
  origin: { x: number; y: number; z: number };
  allowedBounds: { min: [number, number, number]; max: [number, number, number] };
  params: Readonly<Record<string, number | string | boolean>>;
  limits: MazeLimits;
}

const startMazeBuild = startBuild as unknown as (
  definition: BuildingDefinition,
  options: MazeBuildOptions,
) => MazeJob;

function log(kind: string, payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  console.log(`${MAZE_MARKER}|${kind}|${text}`);
}

function errorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  if (error && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

function errorPayload(error: unknown): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    code:
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined,
    name: errorName(error),
    message: errorMessage(error),
  };
  if (error && typeof error === 'object') {
    const candidate = error as { stats?: unknown; phase?: unknown; location?: unknown };
    if (candidate.stats !== undefined) payload.stats = candidate.stats;
    if (candidate.phase !== undefined) payload.phase = candidate.phase;
    if (candidate.location !== undefined) payload.location = candidate.location;
  }
  return payload;
}

function progressSnapshot(job: MazeJob): {
  phase: string;
  blocksWritten: number;
  totalBlocks: number;
  generationSteps: number | null;
} {
  const progress = job.progress;
  return {
    phase: progress.phase,
    blocksWritten: progress.blocksWritten,
    totalBlocks: progress.totalBlocks,
    generationSteps:
      typeof progress.generationSteps === 'number' ? progress.generationSteps : null,
  };
}

function progressDelta(
  previous: ReturnType<typeof progressSnapshot>,
  current: ReturnType<typeof progressSnapshot>,
): { blocksDelta: number; generationDelta: number; phaseChanged: boolean } {
  const beforeGen = previous.generationSteps ?? 0;
  const afterGen = current.generationSteps ?? 0;
  return {
    blocksDelta: Math.max(0, current.blocksWritten - previous.blocksWritten),
    generationDelta: Math.max(0, afterGen - beforeGen),
    phaseChanged: previous.phase !== current.phase,
  };
}

function makeBuildOptions(
  dimension: Dimension,
  site: MazeSite,
  params: MazeParams,
  limits: MazeLimits,
): MazeBuildOptions {
  const bounds = mazeSiteBounds(site);
  return {
    dimension,
    origin: { x: site.origin.x, y: site.origin.y, z: site.origin.z },
    allowedBounds: { min: bounds.min, max: bounds.max },
    params: { ...params },
    limits: { ...limits },
  };
}

type JobOutcome = { ok: true; value: MazeResult } | { ok: false; error: unknown };

function observeOutcome(job: MazeJob): {
  promise: Promise<JobOutcome>;
  state: { outcome: JobOutcome | null };
} {
  const state: { outcome: JobOutcome | null } = { outcome: null };
  const promise = job.done.then(
    (value): JobOutcome => ({ ok: true, value }),
    (error): JobOutcome => ({ ok: false, error }),
  );
  void promise.then((outcome) => {
    state.outcome = outcome;
  });
  return { promise, state };
}

function addTickingArea(dimension: Dimension, area: (typeof MAZE_TICKING_AREAS)[number]): void {
  const command = `tickingarea add ${area.from.join(' ')} ${area.to.join(' ')} ${area.name}`;
  try {
    const result = dimension.runCommand(command);
    log('area', { name: area.name, command, ok: true, successCount: result.successCount });
  } catch (error) {
    log('area', { name: area.name, command, ok: false, ...errorPayload(error) });
    throw error;
  }
}

async function waitChunksReady(
  dimension: Dimension,
  area: (typeof MAZE_TICKING_AREAS)[number],
  maxTicks = 200,
): Promise<void> {
  let lastError: unknown;
  for (let tick = 1; tick <= maxTicks; tick++) {
    await system.waitTicks(1);
    let ready = true;
    for (const probe of area.probes) {
      try {
        if (dimension.getBlock(probe) === undefined) {
          ready = false;
          break;
        }
      } catch (error) {
        lastError = error;
        ready = false;
        break;
      }
    }
    if (ready) {
      log('chunk', { name: area.name, ok: true, ticksWaited: tick });
      return;
    }
  }
  const payload = {
    name: area.name,
    ok: false,
    maxTicks,
    error: lastError ? errorPayload(lastError) : 'probe remained unloaded',
  };
  log('chunk', payload);
  throw new Error(`chunk readiness timeout for ${area.name}: ${JSON.stringify(payload)}`);
}

function fillSentinel(
  dimension: Dimension,
  label: string,
  origin: MazeVec3,
  size: readonly [number, number, number],
): void {
  const x2 = origin.x + size[0] - 1;
  const y2 = origin.y + size[1] - 1;
  const z2 = origin.z + size[2] - 1;
  const command = `fill ${origin.x} ${origin.y} ${origin.z} ${x2} ${y2} ${z2} ${SENTINEL_BLOCK}`;
  try {
    const result = dimension.runCommand(command);
    log('fill', {
      label,
      command,
      ok: true,
      successCount: result.successCount,
      volume: size[0] * size[1] * size[2],
    });
  } catch (error) {
    log('fill', { label, command, ok: false, ...errorPayload(error) });
    throw error;
  }
}

function scanRows(
  dimension: Dimension,
  label: string,
  origin: MazeVec3,
  size: readonly [number, number, number],
  logRows: boolean,
): void {
  let total = 0;
  let nonSentinel = 0;
  let rows = 0;
  for (let y = 0; y < size[1]; y++) {
    for (let z = 0; z < size[2]; z++) {
      let chars = '';
      for (let x = 0; x < size[0]; x++) {
        const block = dimension.getBlock({
          x: origin.x + x,
          y: origin.y + y,
          z: origin.z + z,
        });
        if (!block) throw new Error(`unloaded block during scan ${label} at ${origin.x + x},${origin.y + y},${origin.z + z}`);
        const ch = mazeCharForBlock(block.typeId);
        chars += ch;
        total++;
        if (ch !== 'g') nonSentinel++;
      }
      rows++;
      if (logRows) log('row', { label, y, z, chars });
    }
  }
  log('scan', { label, origin, size, total, nonSentinel, rows, rowsLogged: logRows });
}

async function runSuccessJob(
  dimension: Dimension,
  site: MazeSite,
  params: MazeParams,
  limits: MazeLimits,
): Promise<void> {
  const label = site.label;
  const options = makeBuildOptions(dimension, site, params, limits);
  const size = mazeSize(params);
  log('start', {
    label,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params,
    limits,
  });
  let job: MazeJob;
  try {
    job = startMazeBuild(mazeBuilding, options);
  } catch (error) {
    log('error', { label, sync: true, ...errorPayload(error) });
    throw error;
  }
  const { promise, state } = observeOutcome(job);
  const startTick = system.currentTick;
  let previous = progressSnapshot(job);
  log('progress', { label, tag: 'initial', tick: startTick, ...previous });
  let samples = 0;
  let maxBlocksPerTick = 0;
  let maxGenerationStepsPerTick = 0;
  while (state.outcome === null && samples < 3000) {
    await system.waitTicks(1);
    const current = progressSnapshot(job);
    const delta = progressDelta(previous, current);
    if (delta.blocksDelta > maxBlocksPerTick) maxBlocksPerTick = delta.blocksDelta;
    if (delta.generationDelta > maxGenerationStepsPerTick)
      maxGenerationStepsPerTick = delta.generationDelta;
    previous = current;
    samples++;
  }
  const outcome = state.outcome ?? (await promise);
  const endTick = system.currentTick;
  log('timing', {
    label,
    startTick,
    endTick,
    elapsedTicks: endTick - startTick,
    samples,
    maxBlocksPerTick,
    maxGenerationStepsPerTick,
  });
  if (!outcome.ok) {
    log('error', { label, ...errorPayload(outcome.error), progress: previous });
    throw new Error(`${label} failed: ${String(errorPayload(outcome.error).code)}`);
  }
  log('done', {
    label,
    bounds: outcome.value.bounds,
    anchors: outcome.value.anchors ?? null,
    stats: outcome.value.stats,
    progress: progressSnapshot(job),
    startTick,
    endTick,
  });
  scanRows(dimension, label, site.origin, size, true);
}

async function runCancelGeneration(dimension: Dimension): Promise<void> {
  const site = MAZE_SITES.cancelGen;
  const params = MAZE_PARAM_SETS[site.paramsKey];
  const size = mazeSize(params);
  const label = 'cancelGen';
  const options = makeBuildOptions(dimension, site, params, MAZE_CANCEL_GEN_LIMITS);
  log('start', {
    label,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params,
    limits: MAZE_CANCEL_GEN_LIMITS,
  });
  const job = startMazeBuild(mazeBuilding, options);
  const { promise, state } = observeOutcome(job);
  let previous = progressSnapshot(job);
  log('progress', { label, tag: 'initial', tick: system.currentTick, ...previous });
  let caught = false;
  let beforeCancel = previous;
  for (let tick = 0; tick < 500 && state.outcome === null; tick++) {
    await system.waitTicks(1);
    const current = progressSnapshot(job);
    const delta = progressDelta(previous, current);
    if (delta.blocksDelta > 0 || delta.generationDelta > 0 || delta.phaseChanged)
      log('progress', { label, tag: 'tick', tick: system.currentTick, ...current });
    previous = current;
    if (
      state.outcome === null &&
      current.phase === 'generating' &&
      typeof current.generationSteps === 'number' &&
      current.generationSteps > 0
    ) {
      caught = true;
      beforeCancel = current;
      break;
    }
  }
  if (!caught) {
    const outcome = state.outcome ?? (await promise);
    if (outcome.ok) log('done', { label, bounds: outcome.value.bounds, anchors: outcome.value.anchors ?? null, stats: outcome.value.stats, progress: progressSnapshot(job) });
    else log('error', { label, ...errorPayload(outcome.error), progress: previous });
    throw new Error('cancelGen did not reach a generating snapshot before finishing');
  }
  log('cancel', { label, tag: 'before', tick: system.currentTick, ...beforeCancel });
  job.cancel();
  log('cancel', { label, tag: 'after-call', tick: system.currentTick, ...progressSnapshot(job) });
  const outcome = await promise;
  if (outcome.ok) {
    log('done', { label, bounds: outcome.value.bounds, anchors: outcome.value.anchors ?? null, stats: outcome.value.stats, progress: progressSnapshot(job) });
    throw new Error('cancelGen unexpectedly resolved after cancel');
  }
  const error = errorPayload(outcome.error);
  log('error', { label, ...error, progress: progressSnapshot(job), tick: system.currentTick });
  if (error.code !== 'CANCELLED')
    throw new Error(`cancelGen expected CANCELLED, got ${String(error.code)}`);
  const afterReject = progressSnapshot(job);
  log('cancel', { label, tag: 'after-reject', tick: system.currentTick, ...afterReject });
  await system.waitTicks(10);
  const afterWait = progressSnapshot(job);
  log('cancel', { label, tag: 'after-wait', tick: system.currentTick, ...afterWait });
  if (JSON.stringify(afterReject) !== JSON.stringify(afterWait))
    throw new Error(`cancelGen progress changed after cancel: ${JSON.stringify(afterReject)} -> ${JSON.stringify(afterWait)}`);
  scanRows(dimension, label, site.origin, size, false);
}

async function runCancelWrite(dimension: Dimension): Promise<void> {
  const site = MAZE_SITES.cancelWrite;
  const params = MAZE_PARAM_SETS[site.paramsKey];
  const size = mazeSize(params);
  const label = 'cancelWrite';
  const options = makeBuildOptions(dimension, site, params, MAZE_CANCEL_WRITE_LIMITS);
  log('start', {
    label,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params,
    limits: MAZE_CANCEL_WRITE_LIMITS,
  });
  const job = startMazeBuild(mazeBuilding, options);
  const { promise, state } = observeOutcome(job);
  let previous = progressSnapshot(job);
  log('progress', { label, tag: 'initial', tick: system.currentTick, ...previous });
  let caught = false;
  let beforeCancel = previous;
  for (let tick = 0; tick < 500 && state.outcome === null; tick++) {
    await system.waitTicks(1);
    const current = progressSnapshot(job);
    const delta = progressDelta(previous, current);
    if (delta.blocksDelta > 0 || delta.generationDelta > 0 || delta.phaseChanged)
      log('progress', { label, tag: 'tick', tick: system.currentTick, ...current });
    previous = current;
    if (state.outcome === null && current.phase === 'writing' && current.blocksWritten > 0) {
      caught = true;
      beforeCancel = current;
      break;
    }
  }
  if (!caught) {
    const outcome = state.outcome ?? (await promise);
    if (outcome.ok) log('done', { label, bounds: outcome.value.bounds, anchors: outcome.value.anchors ?? null, stats: outcome.value.stats, progress: progressSnapshot(job) });
    else log('error', { label, ...errorPayload(outcome.error), progress: previous });
    throw new Error('cancelWrite did not reach a partial writing snapshot before finishing');
  }
  log('cancel', { label, tag: 'before', tick: system.currentTick, ...beforeCancel });
  job.cancel();
  log('cancel', { label, tag: 'after-call', tick: system.currentTick, ...progressSnapshot(job) });
  const outcome = await promise;
  if (outcome.ok) {
    log('done', { label, bounds: outcome.value.bounds, anchors: outcome.value.anchors ?? null, stats: outcome.value.stats, progress: progressSnapshot(job) });
    throw new Error('cancelWrite unexpectedly resolved after cancel');
  }
  const error = errorPayload(outcome.error);
  log('error', { label, ...error, progress: progressSnapshot(job), tick: system.currentTick });
  if (error.code !== 'CANCELLED')
    throw new Error(`cancelWrite expected CANCELLED, got ${String(error.code)}`);
  const afterReject = progressSnapshot(job);
  log('cancel', { label, tag: 'after-reject', tick: system.currentTick, ...afterReject });
  scanRows(dimension, 'cancelWrite-before', site.origin, size, true);
  await system.waitTicks(10);
  scanRows(dimension, 'cancelWrite-after', site.origin, size, true);
  const afterWait = progressSnapshot(job);
  log('cancel', { label, tag: 'after-wait', tick: system.currentTick, ...afterWait });
  if (JSON.stringify(afterReject) !== JSON.stringify(afterWait))
    throw new Error(`cancelWrite progress changed after cancel: ${JSON.stringify(afterReject)} -> ${JSON.stringify(afterWait)}`);
}

async function runConcurrent(dimension: Dimension): Promise<void> {
  const sites = [MAZE_SITES.conc1, MAZE_SITES.conc2];
  const jobs = sites.map((site) => {
    const params = MAZE_PARAM_SETS[site.paramsKey];
    const options = makeBuildOptions(dimension, site, params, MAZE_CONCURRENT_LIMITS);
    log('start', {
      label: site.label,
      origin: options.origin,
      allowedBounds: options.allowedBounds,
      params,
      limits: MAZE_CONCURRENT_LIMITS,
    });
    const job = startMazeBuild(mazeBuilding, options);
    const watched = observeOutcome(job);
    log('progress', {
      label: site.label,
      tag: 'initial',
      tick: system.currentTick,
      ...progressSnapshot(job),
    });
    return {
      site,
      job,
      ...watched,
      previous: progressSnapshot(job),
      maxBlocksPerTick: 0,
      maxGenerationStepsPerTick: 0,
    };
  });
  const startTick = system.currentTick;
  let maxBlocksPerTickTotal = 0;
  let maxGenerationStepsPerTickTotal = 0;
  let observedTicks = 0;
  for (let tick = 0; tick < 3000; tick++) {
    if (jobs.every((entry) => entry.state.outcome !== null)) break;
    await system.waitTicks(1);
    observedTicks++;
    const changed: string[] = [];
    let totalBlocksDelta = 0;
    let totalGenerationDelta = 0;
    const changedJobs: Array<Record<string, unknown>> = [];
    for (const entry of jobs) {
      const current = progressSnapshot(entry.job);
      const delta = progressDelta(entry.previous, current);
      totalBlocksDelta += delta.blocksDelta;
      totalGenerationDelta += delta.generationDelta;
      if (delta.blocksDelta > entry.maxBlocksPerTick) entry.maxBlocksPerTick = delta.blocksDelta;
      if (delta.generationDelta > entry.maxGenerationStepsPerTick)
        entry.maxGenerationStepsPerTick = delta.generationDelta;
      if (delta.blocksDelta > 0 || delta.generationDelta > 0 || delta.phaseChanged) {
        changed.push(entry.site.label);
        changedJobs.push({
          label: entry.site.label,
          phase: current.phase,
          blocksWritten: current.blocksWritten,
          totalBlocks: current.totalBlocks,
          generationSteps: current.generationSteps,
          blocksDelta: delta.blocksDelta,
          generationDelta: delta.generationDelta,
          phaseChanged: delta.phaseChanged,
        });
      }
      entry.previous = current;
    }
    if (totalBlocksDelta > maxBlocksPerTickTotal) maxBlocksPerTickTotal = totalBlocksDelta;
    if (totalGenerationDelta > maxGenerationStepsPerTickTotal)
      maxGenerationStepsPerTickTotal = totalGenerationDelta;
    if (changed.length > 0)
      log('conc-step', {
        tick: system.currentTick,
        changed,
        blocksDelta: totalBlocksDelta,
        generationDelta: totalGenerationDelta,
        jobs: changedJobs,
      });
  }
  if (!jobs.every((entry) => entry.state.outcome !== null))
    throw new Error(`concurrent jobs did not settle within 3000 ticks`);
  const endTick = system.currentTick;
  log('conc-summary', {
    startTick,
    endTick,
    elapsedTicks: endTick - startTick,
    observedTicks,
    maxBlocksPerTickTotal,
    maxGenerationStepsPerTickTotal,
  });
  for (const entry of jobs) {
    log('timing', {
      label: entry.site.label,
      startTick,
      endTick,
      elapsedTicks: endTick - startTick,
      samples: observedTicks,
      maxBlocksPerTick: entry.maxBlocksPerTick,
      maxGenerationStepsPerTick: entry.maxGenerationStepsPerTick,
    });
    const outcome = entry.state.outcome ?? (await entry.promise);
    if (!outcome.ok) {
      log('error', { label: entry.site.label, ...errorPayload(outcome.error), progress: progressSnapshot(entry.job) });
      throw new Error(`${entry.site.label} failed: ${String(errorPayload(outcome.error).code)}`);
    }
    log('done', {
      label: entry.site.label,
      bounds: outcome.value.bounds,
      anchors: outcome.value.anchors ?? null,
      stats: outcome.value.stats,
      progress: progressSnapshot(entry.job),
      startTick,
      endTick,
    });
    const params = MAZE_PARAM_SETS[entry.site.paramsKey];
    scanRows(dimension, entry.site.label, entry.site.origin, mazeSize(params), true);
  }
}

async function runMazeSuite(): Promise<void> {
  const dimension = world.getDimension('overworld');
  log('world', {
    dimensionId: dimension.id,
    event: 'worldLoad',
    currentTick: system.currentTick,
    heightRange: { min: dimension.heightRange.min, max: dimension.heightRange.max },
  });
  for (const area of MAZE_TICKING_AREAS) addTickingArea(dimension, area);
  await system.waitTicks(1);
  for (const area of MAZE_TICKING_AREAS) await waitChunksReady(dimension, area);

  for (const site of Object.values(MAZE_SITES)) {
    const params = MAZE_PARAM_SETS[site.paramsKey];
    fillSentinel(dimension, site.label, site.origin, mazeSize(params));
  }
  await system.waitTicks(1);

  await runSuccessJob(dimension, MAZE_SITES.mazeA, MAZE_PARAM_SETS.mazeA, MAZE_LIMITS);
  await system.waitTicks(1);
  await runSuccessJob(dimension, MAZE_SITES.mazeB, MAZE_PARAM_SETS.mazeB, MAZE_LIMITS);
  await system.waitTicks(1);
  await runSuccessJob(
    dimension,
    MAZE_SITES.mazeTranslate,
    MAZE_PARAM_SETS.mazeA,
    MAZE_LIMITS,
  );
  await system.waitTicks(1);

  await runCancelGeneration(dimension);
  await system.waitTicks(1);
  await runCancelWrite(dimension);
  await system.waitTicks(1);
  await runConcurrent(dimension);
  await system.waitTicks(1);

  log('complete', 'ok');
}

let ran = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (ran) return;
  ran = true;
  void runMazeSuite().catch((error) => {
    log('error', { label: 'suite', ...errorPayload(error) });
    log('complete', 'failed');
  });
});
