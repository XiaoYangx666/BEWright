/**
 * M2 placement smoke behavior-pack script.
 * Bundled by tools/bedrock-smoke/run.ts with only `@minecraft/server` external.
 */
import { BlockPermutation, BlockVolume, system, world, type Dimension } from '@minecraft/server';
import { startBuild, type BuildJob, type BuildResult } from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
import arch from '../../examples/demo-arch/building.js';
import {
  AIR_PROBE,
  INVALID_BOUNDS_SIZE,
  INVALID_STATE_PROBE,
  WRITE_MAX_BOUNDARY_PROBE,
} from './placement-cases.js';
import {
  PLACEMENT_CANCEL_LIMITS,
  PLACEMENT_LIMITS,
  PLACEMENT_SITES,
  PLACEMENT_TICKING_AREAS,
  SENTINEL_BLOCK,
  WRITE_MAX_REGRESSION_COLUMN,
  WRITE_MAX_REGRESSION_SIZE,
  type PlacementSite,
  type PlacementSize,
  type PlacementVec3,
} from './placement-layout.js';

const MARKER = 'BEWRIGHT_M2';

function log(kind: string, payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  console.log(`${MARKER}|${kind}|${text}`);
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

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  const name = errorName(error);
  return name && /^[A-Z][A-Z_]*$/.test(name) ? name : undefined;
}

function errorPayload(error: unknown): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    code: errorCode(error),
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

function canonicalStates(states: Record<string, unknown> | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(states ?? {}).sort()) result[key] = states![key];
  return result;
}

function readProgress(job: BuildJob): {
  phase: string;
  blocksWritten: number;
  totalBlocks: number;
} {
  const progress = job.progress;
  return {
    phase: progress.phase,
    blocksWritten: progress.blocksWritten,
    totalBlocks: progress.totalBlocks,
  };
}

function pointText(point: { x: number; y: number; z: number }): string {
  return `${point.x} ${point.y} ${point.z}`;
}

function safeGet(
  dimension: Dimension,
  location: PlacementVec3,
): Record<string, unknown> {
  try {
    const block = dimension.getBlock(location);
    if (!block) return { ok: true, blockNull: true };
    return { ok: true, typeId: block.typeId };
  } catch (error) {
    return { ok: false, ...errorPayload(error) };
  }
}

function readBlockDetail(
  dimension: Dimension,
  location: PlacementVec3,
): Record<string, unknown> {
  try {
    const block = dimension.getBlock(location);
    if (!block) return { ok: true, blockNull: true };
    return {
      ok: true,
      typeId: block.typeId,
      states: canonicalStates(block.permutation.getAllStates()),
    };
  } catch (error) {
    return { ok: false, ...errorPayload(error) };
  }
}

async function runHeightWriteProbe(
  dimension: Dimension,
  label: string,
  location: PlacementVec3,
): Promise<void> {
  const readBefore = readBlockDetail(dimension, location);
  const beforeType = typeof readBefore.typeId === 'string' ? readBefore.typeId : undefined;
  const targetBlock = beforeType === 'minecraft:gold_block' ? 'minecraft:stone' : 'minecraft:gold_block';
  let fill: Record<string, unknown>;
  try {
    const volume = new BlockVolume(location, location);
    const permutation = BlockPermutation.resolve(targetBlock);
    const placed = dimension.fillBlocks(volume, permutation);
    const capacity =
      placed && typeof (placed as { getCapacity?: () => number }).getCapacity === 'function'
        ? (placed as { getCapacity: () => number }).getCapacity()
        : null;
    fill = { ok: true, targetBlock, capacity };
  } catch (error) {
    fill = { ok: false, targetBlock, ...errorPayload(error) };
  }
  const readAfterCall = readBlockDetail(dimension, location);
  await system.waitTicks(1);
  const readAfterTick = readBlockDetail(dimension, location);
  const effectiveWrite =
    fill.ok === true &&
    readAfterTick.ok === true &&
    readAfterTick.typeId === targetBlock;
  log('height-write', {
    label,
    y: location.y,
    location,
    readBefore,
    targetBlock,
    fill,
    readAfterCall,
    readAfterTick,
    effectiveWrite,
  });
}

function addTickingArea(dimension: Dimension, area: (typeof PLACEMENT_TICKING_AREAS)[number]): void {
  const from = area.from.join(' ');
  const to = area.to.join(' ');
  const command = `tickingarea add ${from} ${to} ${area.name}`;
  try {
    const result = dimension.runCommand(command);
    log('area', {
      name: area.name,
      command,
      ok: true,
      successCount: result.successCount,
      from: area.from,
      to: area.to,
    });
  } catch (error) {
    log('area', { name: area.name, command, ok: false, ...errorPayload(error) });
    throw error;
  }
}

async function waitChunksReady(
  dimension: Dimension,
  area: (typeof PLACEMENT_TICKING_AREAS)[number],
  maxTicks = 200,
): Promise<void> {
  let lastError: unknown;
  for (let tick = 1; tick <= maxTicks; tick++) {
    await system.waitTicks(1);
    let allReady = true;
    for (const probe of area.probes) {
      try {
        if (dimension.getBlock(probe) === undefined) {
          allReady = false;
          break;
        }
      } catch (error) {
        lastError = error;
        allReady = false;
        break;
      }
    }
    if (allReady) {
      log('chunk', { name: area.name, ok: true, ticksWaited: tick, probes: area.probes });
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
  site: Pick<PlacementSite, 'origin' | 'size'>,
): void {
  const { origin, size } = site;
  const x1 = origin.x;
  const y1 = origin.y;
  const z1 = origin.z;
  const x2 = origin.x + size[0] - 1;
  const y2 = origin.y + size[1] - 1;
  const z2 = origin.z + size[2] - 1;
  const command = `fill ${x1} ${y1} ${z1} ${x2} ${y2} ${z2} ${SENTINEL_BLOCK}`;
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

function scanNonSentinel(
  dimension: Dimension,
  label: string,
  site: Pick<PlacementSite, 'origin' | 'size'>,
): number {
  const { origin, size } = site;
  let total = 0;
  let nonSentinel = 0;
  for (let y = 0; y < size[1]; y++) {
    for (let x = 0; x < size[0]; x++) {
      for (let z = 0; z < size[2]; z++) {
        const location = { x: origin.x + x, y: origin.y + y, z: origin.z + z };
        const block = dimension.getBlock(location);
        if (!block) throw new Error(`unloaded block during scan ${label} at ${pointText(location)}`);
        total++;
        if (block.typeId === SENTINEL_BLOCK) continue;
        nonSentinel++;
        log('block', {
          label,
          x: location.x,
          y: location.y,
          z: location.z,
          typeId: block.typeId,
          states: canonicalStates(block.permutation.getAllStates()),
        });
      }
    }
  }
  log('scan', { label, origin, size, total, nonSentinel });
  return nonSentinel;
}

function makeBuildOptions(
  dimension: Dimension,
  site: Pick<PlacementSite, 'origin'>,
  allowedSize: PlacementSize,
  params: Readonly<Record<string, number | string | boolean>>,
  limits: typeof PLACEMENT_LIMITS | typeof PLACEMENT_CANCEL_LIMITS,
) {
  const { origin } = site;
  return {
    dimension,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    allowedBounds: {
      min: [origin.x, origin.y, origin.z] as [number, number, number],
      max: [
        origin.x + allowedSize[0],
        origin.y + allowedSize[1],
        origin.z + allowedSize[2],
      ] as [number, number, number],
    },
    params,
    limits: { ...limits },
  };
}

type JobOutcome = { ok: true; value: BuildResult } | { ok: false; error: unknown };

async function awaitCompletion(label: string, job: BuildJob, maxTicks = 400): Promise<JobOutcome> {
  const state: { outcome: JobOutcome | null } = { outcome: null };
  const finished = job.done.then(
    (value): JobOutcome => ({ ok: true, value }),
    (error): JobOutcome => ({ ok: false, error }),
  );
  void finished.then((outcome) => {
    state.outcome = outcome;
  });
  log('progress', { label, tag: 'initial', ...readProgress(job) });
  let lastKey = JSON.stringify(readProgress(job));
  for (let tick = 0; tick < maxTicks && state.outcome === null; tick++) {
    await system.waitTicks(1);
    const snapshot = readProgress(job);
    const key = JSON.stringify(snapshot);
    if (key !== lastKey) {
      log('progress', { label, tag: 'tick', tick, ...snapshot });
      lastKey = key;
    }
  }
  const outcome = state.outcome ?? (await finished);
  log('progress', { label, tag: 'final', ...readProgress(job) });
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value?.bounds ?? null,
      stats: outcome.value?.stats ?? null,
      progress: readProgress(job),
    });
  } else {
    log('error', {
      label,
      ...errorPayload(outcome.error),
      progress: readProgress(job),
    });
  }
  return outcome;
}

async function runSuccessJob(
  dimension: Dimension,
  label: string,
  definition: BuildingDefinition,
  site: PlacementSite,
  limits: typeof PLACEMENT_LIMITS | typeof PLACEMENT_CANCEL_LIMITS,
): Promise<void> {
  const options = makeBuildOptions(dimension, site, site.size, site.params, limits);
  log('start', {
    label,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params: options.params,
    limits: options.limits,
  });
  let job: BuildJob;
  try {
    job = startBuild(definition, options);
  } catch (error) {
    log('error', { label, sync: true, ...errorPayload(error) });
    throw error;
  }
  const outcome = await awaitCompletion(label, job);
  if (!outcome.ok) throw new Error(`${label} failed with ${errorCode(outcome.error) ?? errorName(outcome.error)}`);
}

async function runExpectedFailure(
  dimension: Dimension,
  label: string,
  definition: BuildingDefinition,
  site: Pick<PlacementSite, 'origin'>,
  allowedSize: PlacementSize,
  params: Readonly<Record<string, number | string | boolean>>,
  expectedCode: string,
): Promise<Record<string, unknown>> {
  const options = makeBuildOptions(dimension, site, allowedSize, params, PLACEMENT_LIMITS);
  log('start', {
    label,
    expectedCode,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params: options.params,
    limits: options.limits,
  });
  let job: BuildJob;
  try {
    job = startBuild(definition, options);
  } catch (error) {
    const payload = errorPayload(error);
    log('error', { label, expectedCode, sync: true, ...payload });
    if (payload.code !== expectedCode)
      throw new Error(`${label} expected ${expectedCode}, got ${String(payload.code)}`);
    return payload;
  }
  log('progress', { label, tag: 'initial', ...readProgress(job) });
  const outcome = await job.done.then(
    (value): JobOutcome => ({ ok: true, value }),
    (error): JobOutcome => ({ ok: false, error }),
  );
  log('progress', { label, tag: 'final', ...readProgress(job) });
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value.bounds,
      stats: outcome.value.stats,
      progress: readProgress(job),
    });
    throw new Error(`${label} unexpectedly succeeded`);
  }
  const payload = errorPayload(outcome.error);
  log('error', { label, expectedCode, sync: false, ...payload, progress: readProgress(job) });
  if (payload.code !== expectedCode)
    throw new Error(`${label} expected ${expectedCode}, got ${String(payload.code)}`);
  return payload;
}

async function runWriteMaxBoundaryCase(
  dimension: Dimension,
  heightRange: { min: number; max: number },
): Promise<void> {
  const label = 'write-max-boundary';
  const origin = {
    x: WRITE_MAX_REGRESSION_COLUMN.x,
    y: heightRange.max - 1,
    z: WRITE_MAX_REGRESSION_COLUMN.z,
  };
  const minCell = { x: origin.x, y: origin.y, z: origin.z };
  const maxCell = { x: origin.x, y: origin.y + 1, z: origin.z };
  try {
    dimension.setBlockType(minCell, SENTINEL_BLOCK);
  } catch (error) {
    log('height-write-max', {
      label,
      stage: 'setup',
      origin,
      ...errorPayload(error),
    });
    throw error;
  }
  const beforeMinus1 = readBlockDetail(dimension, minCell);
  const beforeMax = readBlockDetail(dimension, maxCell);
  const payload = await runExpectedFailure(
    dimension,
    label,
    WRITE_MAX_BOUNDARY_PROBE,
    { origin },
    WRITE_MAX_REGRESSION_SIZE,
    {},
    'INVALID',
  );
  await system.waitTicks(1);
  const afterMinus1 = readBlockDetail(dimension, minCell);
  const afterMax = readBlockDetail(dimension, maxCell);
  const errorStats = payload.stats as Record<string, unknown> | undefined;
  const marker = {
    label,
    origin,
    maxCell,
    expectedCode: 'INVALID',
    allowedBounds: {
      min: [origin.x, origin.y, origin.z],
      max: [
        origin.x + WRITE_MAX_REGRESSION_SIZE[0],
        origin.y + WRITE_MAX_REGRESSION_SIZE[1],
        origin.z + WRITE_MAX_REGRESSION_SIZE[2],
      ],
    },
    error: { code: payload.code, stats: payload.stats },
    beforeMinus1,
    beforeMax,
    afterMinus1,
    afterMax,
  };
  log('height-write-max', marker);
  if (
    errorStats?.fillCalls !== 0 ||
    errorStats?.blocksWritten !== 0
  )
    throw new Error(
      `${label} expected fillCalls=0 and blocksWritten=0, got ${JSON.stringify(payload.stats)}`,
    );
  if (JSON.stringify(beforeMinus1) !== JSON.stringify(afterMinus1))
    throw new Error(`${label} changed the max-1 cell: ${JSON.stringify(beforeMinus1)} -> ${JSON.stringify(afterMinus1)}`);
}

async function runCancelCase(dimension: Dimension): Promise<void> {
  const label = 'cancel';
  const site = PLACEMENT_SITES.cancel;
  const options = makeBuildOptions(dimension, site, site.size, site.params, PLACEMENT_CANCEL_LIMITS);
  log('start', {
    label,
    origin: options.origin,
    allowedBounds: options.allowedBounds,
    params: options.params,
    limits: options.limits,
  });
  let job: BuildJob;
  try {
    job = startBuild(arch, options);
  } catch (error) {
    log('error', { label, sync: true, ...errorPayload(error) });
    throw error;
  }
  log('progress', { label, tag: 'initial', ...readProgress(job) });
  type Outcome = { ok: true; value: BuildResult } | { ok: false; error: unknown };
  const state: { outcome: Outcome | null } = { outcome: null };
  const finished = job.done.then(
    (value): Outcome => ({ ok: true, value }),
    (error): Outcome => ({ ok: false, error }),
  );
  void finished.then((outcome) => {
    state.outcome = outcome;
  });
  let lastKey = JSON.stringify(readProgress(job));
  for (let tick = 0; tick < 200 && state.outcome === null; tick++) {
    await system.waitTicks(1);
    const snapshot = readProgress(job);
    const key = JSON.stringify(snapshot);
    if (key !== lastKey) {
      log('progress', { label, tag: 'tick', tick, ...snapshot });
      lastKey = key;
    }
    if (state.outcome === null && snapshot.blocksWritten > 0) break;
  }
  if (state.outcome !== null) {
    const outcome = state.outcome;
    if (outcome.ok) {
      log('done', {
        label,
        bounds: outcome.value.bounds,
        stats: outcome.value.stats,
        progress: readProgress(job),
      });
    } else {
      log('error', { label, ...errorPayload(outcome.error), progress: readProgress(job) });
    }
    throw new Error('cancel job completed before cancel could be called');
  }
  log('progress', { label, tag: 'before-cancel', ...readProgress(job) });
  try {
    job.cancel();
    log('cancel', { label, called: true });
  } catch (error) {
    log('cancel', { label, called: false, ...errorPayload(error) });
    throw error;
  }
  log('progress', { label, tag: 'after-cancel-call', ...readProgress(job) });

  const outcome = await finished;
  log('progress', { label, tag: 'final', ...readProgress(job) });
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value.bounds,
      stats: outcome.value.stats,
      progress: readProgress(job),
    });
    throw new Error('cancel job resolved after cancel instead of rejecting');
  }
  const error = errorPayload(outcome.error);
  log('error', { label, ...error, progress: readProgress(job) });
  if (error.code !== 'CANCELLED')
    throw new Error(`cancel expected CANCELLED, got ${String(error.code)}`);

  const afterDone = readProgress(job);
  log('progress', { label, tag: 'after-done-reject', ...afterDone });
  const beforeCount = scanNonSentinel(dimension, 'cancel-before', site);
  await system.waitTicks(10);
  const afterCount = scanNonSentinel(dimension, 'cancel-after', site);
  const afterWait = readProgress(job);
  log('progress', { label, tag: 'after-wait', ...afterWait });
  if (beforeCount !== afterCount)
    throw new Error(`world changed after cancel: ${beforeCount} -> ${afterCount}`);
  if (
    afterDone.phase !== afterWait.phase ||
    afterDone.blocksWritten !== afterWait.blocksWritten ||
    afterDone.totalBlocks !== afterWait.totalBlocks
  )
    throw new Error(
      `progress changed after cancel: ${JSON.stringify(afterDone)} -> ${JSON.stringify(afterWait)}`,
    );
}

async function runPlacementSuite(): Promise<void> {
  const dimension = world.getDimension('overworld');
  const heightRange = { min: dimension.heightRange.min, max: dimension.heightRange.max };
  log('world', {
    dimensionId: dimension.id,
    event: 'worldLoad',
    currentTick: system.currentTick,
    heightRange,
  });

  for (const area of PLACEMENT_TICKING_AREAS) addTickingArea(dimension, area);
  await system.waitTicks(1);
  for (const area of PLACEMENT_TICKING_AREAS) await waitChunksReady(dimension, area);

  log('height', {
    dimensionId: dimension.id,
    raw: heightRange,
    probes: {
      min: safeGet(dimension, { x: 0, y: heightRange.min, z: 0 }),
      minMinus1: safeGet(dimension, { x: 0, y: heightRange.min - 1, z: 0 }),
      max: safeGet(dimension, { x: 0, y: heightRange.max, z: 0 }),
      maxPlus1: safeGet(dimension, { x: 0, y: heightRange.max + 1, z: 0 }),
    },
  });

  const heightProbeColumn = { x: 14, z: 14 };
  for (const [label, y] of [
    ['min', heightRange.min],
    ['min-1', heightRange.min - 1],
    ['max-1', heightRange.max - 1],
    ['max', heightRange.max],
    ['max+1', heightRange.max + 1],
  ] as const) {
    await runHeightWriteProbe(dimension, label, { x: heightProbeColumn.x, y, z: heightProbeColumn.z });
  }

  await runWriteMaxBoundaryCase(dimension, heightRange);

  const prefills = [
    PLACEMENT_SITES.height4,
    PLACEMENT_SITES.height7,
    PLACEMENT_SITES.restart,
    PLACEMENT_SITES.airProbe,
    PLACEMENT_SITES.cancel,
    PLACEMENT_SITES.invalid,
  ];
  for (const site of prefills) fillSentinel(dimension, site.label, site);
  await system.waitTicks(1);

  await runSuccessJob(dimension, 'height4', arch, PLACEMENT_SITES.height4, PLACEMENT_LIMITS);
  scanNonSentinel(dimension, 'height4', PLACEMENT_SITES.height4);
  await system.waitTicks(1);

  await runSuccessJob(dimension, 'height7', arch, PLACEMENT_SITES.height7, PLACEMENT_LIMITS);
  scanNonSentinel(dimension, 'height7', PLACEMENT_SITES.height7);
  await system.waitTicks(1);

  await runSuccessJob(dimension, 'airprobe', AIR_PROBE, PLACEMENT_SITES.airProbe, PLACEMENT_LIMITS);
  scanNonSentinel(dimension, 'airprobe', PLACEMENT_SITES.airProbe);
  await system.waitTicks(1);

  const invalidSite = PLACEMENT_SITES.invalid;
  await runExpectedFailure(
    dimension,
    'invalid-bounds',
    arch,
    invalidSite,
    INVALID_BOUNDS_SIZE,
    { height: 4 },
    'INVALID',
  );
  await runExpectedFailure(
    dimension,
    'invalid-params',
    arch,
    invalidSite,
    invalidSite.size,
    { height: 99 },
    'INVALID',
  );
  await runExpectedFailure(
    dimension,
    'invalid-state',
    INVALID_STATE_PROBE,
    invalidSite,
    PLACEMENT_SITES.airProbe.size,
    {},
    'INVALID',
  );
  await system.waitTicks(1);
  scanNonSentinel(dimension, 'invalid', invalidSite);
  await system.waitTicks(1);

  await runCancelCase(dimension);
  await system.waitTicks(1);

  await runSuccessJob(dimension, 'restart', arch, PLACEMENT_SITES.restart, PLACEMENT_LIMITS);
  scanNonSentinel(dimension, 'restart', PLACEMENT_SITES.restart);
  await system.waitTicks(1);

  log('complete', 'ok');
}

let ran = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (ran) return;
  ran = true;
  void runPlacementSuite().catch((error) => {
    log('error', { label: 'suite', ...errorPayload(error) });
    log('complete', 'failed');
  });
});
