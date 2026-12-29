/**
 * M4 live-program isolated BDS glue.
 *
 * The pack contains only this generic runner. Program JSON texts are supplied
 * at runtime by the host through `scriptevent bewright:program` chunk messages
 * after worldLoad ready; no program text is bundled here.
 */
import { system, world, type Dimension } from '@minecraft/server';
import * as runtime from '@bewright/runtime';
import { startBuild } from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
import {
  PROGRAM_MARKER,
  PROGRAM_SENTINEL_BLOCK,
  programCharForBlock,
  type ProgramPlan,
  type ProgramScenario,
  type ProgramVec3,
} from './program-shared.js';

type ParseProgramFn = (
  text: string,
  limits?: Readonly<Record<string, number>>,
) => BuildingDefinition;
const parseProgram = (runtime as unknown as { parseProgram?: ParseProgramFn }).parseProgram;

interface JobProgress {
  readonly phase: string;
  readonly blocksWritten: number;
  readonly totalBlocks: number;
  readonly generationSteps?: number;
}

interface JobResult {
  readonly bounds: unknown;
  readonly anchors?: unknown;
  readonly stats: unknown;
}

interface Job {
  readonly progress: JobProgress;
  readonly done: Promise<JobResult>;
  cancel(): void;
}

function log(kind: string, payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  console.log(`${PROGRAM_MARKER}|${kind}|${text}`);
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

function progressSnapshot(job: Job): {
  phase: string;
  blocksWritten: number;
  totalBlocks: number;
  generationSteps: number | null;
} {
  const p = job.progress;
  return {
    phase: p.phase,
    blocksWritten: p.blocksWritten,
    totalBlocks: p.totalBlocks,
    generationSteps: typeof p.generationSteps === 'number' ? p.generationSteps : null,
  };
}

function progressDelta(
  previous: ReturnType<typeof progressSnapshot>,
  current: ReturnType<typeof progressSnapshot>,
): { blocksDelta: number; generationDelta: number; phaseChanged: boolean } {
  return {
    blocksDelta: Math.max(0, current.blocksWritten - previous.blocksWritten),
    generationDelta: Math.max(
      0,
      (current.generationSteps ?? 0) - (previous.generationSteps ?? 0),
    ),
    phaseChanged: previous.phase !== current.phase,
  };
}

function scanOriginOf(scenario: ProgramScenario): ProgramVec3 {
  return scenario.scanOrigin ?? scenario.origin;
}

function scanSizeOf(scenario: ProgramScenario): readonly [number, number, number] {
  return scenario.scanSize ?? scenario.size;
}

function allowedBoundsOf(scenario: ProgramScenario): {
  min: [number, number, number];
  max: [number, number, number];
} {
  if (scenario.allowedBounds) {
    return {
      min: [...scenario.allowedBounds.min] as [number, number, number],
      max: [...scenario.allowedBounds.max] as [number, number, number],
    };
  }
  const size = scenario.size;
  return {
    min: [scenario.origin.x, scenario.origin.y, scenario.origin.z],
    max: [
      scenario.origin.x + size[0],
      scenario.origin.y + size[1],
      scenario.origin.z + size[2],
    ],
  };
}

type Outcome = { ok: true; value: JobResult } | { ok: false; error: unknown };

function observeOutcome(job: Job): {
  promise: Promise<Outcome>;
  state: { outcome: Outcome | null };
} {
  const state: { outcome: Outcome | null } = { outcome: null };
  const promise = job.done.then(
    (value): Outcome => ({ ok: true, value }),
    (error): Outcome => ({ ok: false, error }),
  );
  void promise.then((outcome) => {
    state.outcome = outcome;
  });
  return { promise, state };
}

function addTickingArea(dimension: Dimension, area: ProgramPlan['tickingAreas'][number]): void {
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
  area: ProgramPlan['tickingAreas'][number],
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
  origin: ProgramVec3,
  size: readonly [number, number, number],
): void {
  const x2 = origin.x + size[0] - 1;
  const y2 = origin.y + size[1] - 1;
  const z2 = origin.z + size[2] - 1;
  const command = `fill ${origin.x} ${origin.y} ${origin.z} ${x2} ${y2} ${z2} ${PROGRAM_SENTINEL_BLOCK}`;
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
  origin: ProgramVec3,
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
        if (!block)
          throw new Error(`unloaded block during scan ${label} at ${origin.x + x},${origin.y + y},${origin.z + z}`);
        const ch = programCharForBlock(block.typeId);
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

async function runSuccessScenario(
  dimension: Dimension,
  scenario: ProgramScenario,
  job: Job,
): Promise<boolean> {
  const label = scenario.label;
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
    return false;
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
  scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), true);
  return true;
}

async function runGenerationErrorScenario(
  dimension: Dimension,
  scenario: ProgramScenario,
  job: Job,
): Promise<boolean> {
  const label = scenario.label;
  const { promise, state } = observeOutcome(job);
  log('progress', { label, tag: 'initial', tick: system.currentTick, ...progressSnapshot(job) });
  const outcome = state.outcome ?? (await promise);
  log('progress', { label, tag: 'final', tick: system.currentTick, ...progressSnapshot(job) });
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value.bounds,
      anchors: outcome.value.anchors ?? null,
      stats: outcome.value.stats,
      progress: progressSnapshot(job),
    });
    scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), false);
    return false;
  }
  log('error', {
    label,
    ...errorPayload(outcome.error),
    progress: progressSnapshot(job),
    tick: system.currentTick,
  });
  await system.waitTicks(1);
  scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), false);
  return true;
}

async function runCancelGenerationScenario(
  dimension: Dimension,
  scenario: ProgramScenario,
  job: Job,
): Promise<boolean> {
  const label = scenario.label;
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
    if (outcome.ok)
      log('done', {
        label,
        bounds: outcome.value.bounds,
        anchors: outcome.value.anchors ?? null,
        stats: outcome.value.stats,
        progress: progressSnapshot(job),
      });
    else log('error', { label, ...errorPayload(outcome.error), progress: previous });
    return false;
  }
  log('cancel', { label, tag: 'before', tick: system.currentTick, ...beforeCancel });
  job.cancel();
  log('cancel', { label, tag: 'after-call', tick: system.currentTick, ...progressSnapshot(job) });
  const outcome = await promise;
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value.bounds,
      anchors: outcome.value.anchors ?? null,
      stats: outcome.value.stats,
      progress: progressSnapshot(job),
    });
    return false;
  }
  const error = errorPayload(outcome.error);
  log('error', { label, ...error, progress: progressSnapshot(job), tick: system.currentTick });
  if (error.code !== 'CANCELLED') return false;
  const afterReject = progressSnapshot(job);
  log('cancel', { label, tag: 'after-reject', tick: system.currentTick, ...afterReject });
  await system.waitTicks(10);
  const afterWait = progressSnapshot(job);
  log('cancel', { label, tag: 'after-wait', tick: system.currentTick, ...afterWait });
  scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), false);
  return JSON.stringify(afterReject) === JSON.stringify(afterWait);
}

async function runUnloadedWriteScenario(
  dimension: Dimension,
  scenario: ProgramScenario,
  job: Job,
): Promise<boolean> {
  const label = scenario.label;
  const { promise, state } = observeOutcome(job);
  const outcome = state.outcome ?? (await promise);
  log('progress', { label, tag: 'final', tick: system.currentTick, ...progressSnapshot(job) });
  if (outcome.ok) {
    log('done', {
      label,
      bounds: outcome.value.bounds,
      anchors: outcome.value.anchors ?? null,
      stats: outcome.value.stats,
      progress: progressSnapshot(job),
    });
    scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), true);
    return false;
  }
  const error = errorPayload(outcome.error);
  log('error', {
    label,
    ...error,
    progress: progressSnapshot(job),
    tick: system.currentTick,
  });
  scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), true);
  await system.waitTicks(10);
  const afterWait = progressSnapshot(job);
  log('progress', { label, tag: 'after-wait', tick: system.currentTick, ...afterWait });
  scanRows(dimension, `${label}-after`, scanOriginOf(scenario), scanSizeOf(scenario), true);
  return error.code === 'UNLOADED';
}

async function runScenario(
  dimension: Dimension,
  scenario: ProgramScenario,
 planPrograms: Readonly<Record<string, string>>,
): Promise<boolean> {
  const label = scenario.label;
  const source = planPrograms[scenario.programName];
  log('scenario-start', {
    label,
    action: scenario.action,
    programName: scenario.programName,
    origin: scenario.origin,
    size: scenario.size,
    params: scenario.params ?? {},
    parseLimits: scenario.parseLimits ?? null,
    buildLimits: scenario.buildLimits ?? null,
    sourceLength: typeof source === 'string' ? source.length : -1,
  });
  if (typeof source !== 'string') {
    log('scenario-error', { label, message: `missing program ${scenario.programName}` });
    return false;
  }
  if (typeof parseProgram !== 'function') {
    log('scenario-error', { label, message: 'parseProgram is not exported by @bewright/runtime' });
    return false;
  }
  if (scenario.action === 'expect-parse-error') {
    try {
      parseProgram(source, scenario.parseLimits);
      log('scenario-error', { label, message: 'parseProgram accepted invalid program' });
      return false;
    } catch (error) {
      log('parse-error', { label, ...errorPayload(error) });
      scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), false);
      return true;
    }
  }
  let definition: BuildingDefinition;
  try {
    definition = parseProgram(source, scenario.parseLimits);
  } catch (error) {
    log('parse-error', { label, ...errorPayload(error) });
    return false;
  }
  const options = {
    dimension,
    origin: {
      x: scenario.origin.x,
      y: scenario.origin.y,
      z: scenario.origin.z,
    },
    allowedBounds: allowedBoundsOf(scenario),
    params: scenario.params ?? {},
    limits: { ...(scenario.buildLimits ?? {}) },
  };
  let job: Job;
  try {
    job = startBuild(definition, options);
  } catch (error) {
    log('error', { label, sync: true, ...errorPayload(error) });
    if (scenario.action === 'expect-generation-error') {
      scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), false);
      return errorPayload(error).code === 'INVALID';
    }
    if (scenario.action === 'expect-unloaded') {
      scanRows(dimension, label, scanOriginOf(scenario), scanSizeOf(scenario), true);
      return errorPayload(error).code === 'UNLOADED';
    }
    return false;
  }
  log('progress', { label, tag: 'initial', tick: system.currentTick, ...progressSnapshot(job) });
  if (scenario.action === 'run')
    return runSuccessScenario(dimension, scenario, job);
  if (scenario.action === 'expect-generation-error')
    return runGenerationErrorScenario(dimension, scenario, job);
  if (scenario.action === 'expect-unloaded')
    return runUnloadedWriteScenario(dimension, scenario, job);
  if (scenario.action === 'cancel-generation')
    return runCancelGenerationScenario(dimension, scenario, job);
  log('scenario-error', { label, message: `unknown action ${String(scenario.action)}` });
  job.cancel();
  return false;
}

async function runSuite(plan: ProgramPlan): Promise<void> {
  let suiteOk = true;
  const dimension = world.getDimension('overworld');
  log('world', {
    dimensionId: dimension.id,
    event: 'worldLoad',
    currentTick: system.currentTick,
    heightRange: { min: dimension.heightRange.min, max: dimension.heightRange.max },
  });
  try {
    for (const area of plan.tickingAreas) addTickingArea(dimension, area);
    await system.waitTicks(1);
    for (const area of plan.tickingAreas) await waitChunksReady(dimension, area);
    for (const scenario of plan.scenarios) {
      fillSentinel(dimension, scenario.label, scanOriginOf(scenario), scanSizeOf(scenario));
    }
    await system.waitTicks(1);
    for (const scenario of plan.scenarios) {
      let ok = false;
      try {
        ok = await runScenario(dimension, scenario, plan.programs);
      } catch (error) {
        log('scenario-error', {
          label: scenario.label,
          ...errorPayload(error),
        });
        ok = false;
      }
      if (!ok) suiteOk = false;
      await system.waitTicks(1);
    }
  } catch (error) {
    log('scenario-error', { label: 'suite', ...errorPayload(error) });
    suiteOk = false;
  }
  log('complete', suiteOk ? 'ok' : 'failed');
}

let readyLogged = false;
world.afterEvents.worldLoad.subscribe(() => {
  if (readyLogged) return;
  readyLogged = true;
  const dimension = world.getDimension('overworld');
  log('ready', {
    dimensionId: dimension.id,
    event: 'worldLoad',
    currentTick: system.currentTick,
    heightRange: { min: dimension.heightRange.min, max: dimension.heightRange.max },
  });
});

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function decodeBase64Url(input: string): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const ch of input) {
    const index = B64URL.indexOf(ch);
    if (index < 0) continue;
    value = (value << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output += String.fromCharCode((value >> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return output;
}

let started = false;
let expectedTotal = 0;
const chunks: Array<string | undefined> = [];

system.afterEvents.scriptEventReceive.subscribe((event) => {
  if (event.id !== 'bewright:program') return;
  const parts = event.message.split(':');
  if (parts[0] !== 'm4') return;
  const index = Number(parts[1]);
  const total = Number(parts[2]);
  const payload = parts.slice(3).join(':');
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1) return;
  if (index < 0 || index >= total) return;
  if (total !== expectedTotal) {
    expectedTotal = total;
    chunks.length = 0;
  }
  chunks[index] = payload;
  if (started) return;
  let received = 0;
  for (const chunk of chunks) if (typeof chunk === 'string') received++;
  if (received !== total) return;
  started = true;
  try {
    const text = chunks.map((chunk) => decodeBase64Url(chunk ?? '')).join('');
    const plan = JSON.parse(text) as ProgramPlan;
    log('plan-received', {
      programs: Object.keys(plan.programs ?? {}),
      scenarios: (plan.scenarios ?? []).map((scenario) => scenario.label),
      chunks: total,
      planBytes: text.length,
    });
    void runSuite(plan).catch((error) => {
      log('scenario-error', { label: 'suite', ...errorPayload(error) });
      log('complete', 'failed');
    });
  } catch (error) {
    log('scenario-error', { label: 'plan', ...errorPayload(error) });
    log('complete', 'failed');
  }
});
