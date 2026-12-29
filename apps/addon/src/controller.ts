import type { Dimension, Vector3 } from '@minecraft/server';
import type { SecretString } from '@minecraft/server-admin';
import type { HttpHeader } from '@minecraft/server-net';
import type { BuildJob, BuildOptions, BuildResult, BuildStats } from '@bewright/bedrock';
import {
  parseProgram,
  resolveBuildingArgs,
  type BuildingArgs,
  type BuildingDefinition,
  type ProgramV1,
} from '@bewright/runtime';

export const ERROR_CODES = ['INVALID', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'BUSY', 'UNLOADED'] as const;
export type AddonErrorCode = (typeof ERROR_CODES)[number];

export const BLOCK_WHITELIST = Object.freeze([
  'minecraft:stone',
  'minecraft:stone_bricks',
  'minecraft:air',
  'minecraft:dirt',
  'minecraft:cobblestone',
  'minecraft:oak_planks',
  'minecraft:glass',
  'minecraft:oak_log',
] as const);
const ALLOWED_BLOCKS: ReadonlySet<string> = new Set(BLOCK_WHITELIST);

export const ADDON_DEFAULTS = Object.freeze({
  reconnectBaseTicks: 100,
  reconnectMaxTicks: 1200,
  handshakeTimeoutTicks: 100,
  maxConnectFailures: 8,
  maxActiveJobs: 2,
  maxHistoryJobs: 32,
  dedupTicks: 6000,
  maxInspectBlocks: 512,
  maxMessageChars: 262_144,
  maxProgramChars: 65_536,
  maxParams: 32,
  maxIdLength: 64,
});

export const ADDON_BUILD_LIMITS = Object.freeze({
  blocksPerTick: 512,
  callsPerTick: 16,
  stepsPerTick: 8,
  maxChunkRetries: 2,
  maxBlocks: 32_768,
  maxSteps: 100_000,
});

export type AddonBox = Readonly<{
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}>;

export type AddonRawConfig = Readonly<{
  url?: unknown;
  bounds?: unknown;
  token?: unknown;
}>;

export type AddonConfig = Readonly<{
  url: string;
  bounds: AddonBox;
  token: string | SecretString;
}>;

export interface AddonSocket {
  readonly isOpen: boolean;
  send(payload: string): void;
  close(): void;
  onMessage(callback: (message: string) => void): void;
  onClose(callback: () => void): void;
}

export type AddonInspectBlock = Readonly<{
  x: number;
  y: number;
  z: number;
  name: string;
  states: Readonly<Record<string, boolean | number | string>>;
}>;

export interface AddonHost {
  readConfig(): AddonRawConfig;
  createHeader(key: string, value: string | SecretString): HttpHeader;
  connect(url: string, headers: HttpHeader[]): Promise<AddonSocket>;
  schedule(callback: () => void): void;
  scheduleTimeout(callback: () => void, ticks: number): number;
  clearTimeout(timeoutId: number): void;
  currentTick(): number;
  getWorldId(): string;
  getOverworld(): Dimension;
  getPlayers(): Array<{ name: string; dimension: string; location: Vector3 }>;
  inspectBlocks(box: AddonBox): AddonInspectBlock[];
  startBuild(definition: BuildingDefinition, options: BuildOptions): BuildJob;
  log?(level: 'info' | 'warn' | 'error', message: string): void;
}

export type AddonOptions = Partial<{
  reconnectBaseTicks: number;
  reconnectMaxTicks: number;
  handshakeTimeoutTicks: number;
  maxConnectFailures: number;
  maxActiveJobs: number;
  maxHistoryJobs: number;
  dedupTicks: number;
  maxInspectBlocks: number;
  maxMessageChars: number;
  maxProgramChars: number;
  maxParams: number;
  maxIdLength: number;
}>;

export interface AddonController {
  start(): void;
  stop(): void;
  readonly connected: boolean;
  readonly suspended: boolean;
  readonly session: string | undefined;
}

type NormalizedOptions = Readonly<{ [Key in keyof typeof ADDON_DEFAULTS]: number }>;

type Connection = {
  socket: AddonSocket;
  session: string;
  ready: boolean;
  closed: boolean;
  handshakeTimer?: number;
};

type JobFailure = Readonly<{
  code: string;
  reason: string;
  stats?: BuildStats;
  phase?: string;
  location?: Vector3;
}>;

type JobRecord = {
  id: string;
  signature: string;
  createdAtTick: number;
  job: BuildJob;
  terminal?:
    | { kind: 'success'; result: BuildResult }
    | { kind: 'failure'; error: JobFailure };
  terminalTick?: number;
};

class RequestError extends Error {
  readonly code: AddonErrorCode;

  constructor(code: AddonErrorCode, message: string) {
    super(message);
    this.name = 'AddonRequestError';
    this.code = code;
  }
}

function fail(code: AddonErrorCode, message: string): never {
  throw new RequestError(code, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function safeErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isPlainObject(error) && typeof error.message === 'string') return error.message;
  return String(error);
}

function isValidWebSocketUrl(url: string): boolean {
  const match = /^(wss?):\/\/([^/?#@\s]+)(\/[^?#\s]*)$/i.exec(url);
  if (!match) return false;
  const scheme = match[1]!.toLowerCase();
  const authority = match[2]!;
  const pathname = match[3]!;
  if (pathname !== '/mc/ws') return false;
  if (authority.startsWith('[')) return false;
  let host = authority;
  const colon = authority.lastIndexOf(':');
  if (colon !== -1) {
    if (authority.indexOf(':') !== colon) return false;
    host = authority.slice(0, colon);
    const portText = authority.slice(colon + 1);
    if (!/^\d+$/.test(portText)) return false;
    const port = Number(portText);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  }
  if (!host || !/^[a-z0-9.-]+$/i.test(host)) return false;
  const lowerHost = host.toLowerCase();
  if (scheme === 'ws' && lowerHost !== '127.0.0.1' && lowerHost !== 'localhost') return false;
  return true;
}

function parseBox(value: unknown): AddonBox | undefined {
  if (!isPlainObject(value)) return undefined;
  const min = value.min;
  const max = value.max;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3) return undefined;
  if (!min.every(isSafeInteger) || !max.every(isSafeInteger)) return undefined;
  for (let axis = 0; axis < 3; axis++) {
    const low = min[axis] as number;
    const high = max[axis] as number;
    if (low >= high || !Number.isSafeInteger(high - low)) return undefined;
  }
  return Object.freeze({
    min: Object.freeze([min[0] as number, min[1] as number, min[2] as number] as const),
    max: Object.freeze([max[0] as number, max[1] as number, max[2] as number] as const),
  });
}

function boxVolume(box: AddonBox): number | undefined {
  const dx = box.max[0] - box.min[0];
  const dy = box.max[1] - box.min[1];
  const dz = box.max[2] - box.min[2];
  const volume = dx * dy * dz;
  return Number.isSafeInteger(volume) && volume > 0 ? volume : undefined;
}

function boxInside(inner: AddonBox, outer: AddonBox): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (inner.min[axis]! < outer.min[axis]! || inner.max[axis]! > outer.max[axis]!) return false;
  }
  return true;
}

function resolveConfig(raw: AddonRawConfig | undefined): { ok: true; config: AddonConfig } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'server-admin variables/secrets are unavailable' };
  const url = raw.url;
  if (typeof url !== 'string' || !isValidWebSocketUrl(url))
    return { ok: false, reason: 'missing or invalid bewrightUrl variable' };
  const boundsText = raw.bounds;
  if (typeof boundsText !== 'string' || boundsText.trim().length === 0)
    return { ok: false, reason: 'missing bewrightBounds variable' };
  let parsedBounds: unknown;
  try {
    parsedBounds = JSON.parse(boundsText) as unknown;
  } catch {
    return { ok: false, reason: 'bewrightBounds must be a JSON string' };
  }
  const bounds = parseBox(parsedBounds);
  if (!bounds)
    return {
      ok: false,
      reason: 'bewrightBounds must be a half-open box with safe integer min/max',
    };
  const token = raw.token;
  if (token === undefined || token === null) return { ok: false, reason: 'missing bewrightToken secret' };
  if (typeof token === 'string') {
    if (token.trim().length === 0) return { ok: false, reason: 'missing bewrightToken secret' };
  } else if (typeof token !== 'object') {
    return { ok: false, reason: 'invalid bewrightToken secret' };
  }
  return { ok: true, config: Object.freeze({ url, bounds, token: token as string | SecretString }) };
}

function normalizeOptions(options: AddonOptions): NormalizedOptions {
  const positive = (value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new Error('Addon options must be positive safe integers');
    return value;
  };
  const nonNegative = (value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error('Addon options must be non-negative safe integers');
    return value;
  };
  const reconnectBaseTicks = positive(options.reconnectBaseTicks, ADDON_DEFAULTS.reconnectBaseTicks);
  const reconnectMaxTicks = Math.max(
    reconnectBaseTicks,
    positive(options.reconnectMaxTicks, ADDON_DEFAULTS.reconnectMaxTicks),
  );
  return Object.freeze({
    reconnectBaseTicks,
    reconnectMaxTicks,
    handshakeTimeoutTicks: positive(options.handshakeTimeoutTicks, ADDON_DEFAULTS.handshakeTimeoutTicks),
    maxConnectFailures: positive(options.maxConnectFailures, ADDON_DEFAULTS.maxConnectFailures),
    maxActiveJobs: positive(options.maxActiveJobs, ADDON_DEFAULTS.maxActiveJobs),
    maxHistoryJobs: positive(options.maxHistoryJobs, ADDON_DEFAULTS.maxHistoryJobs),
    dedupTicks: nonNegative(options.dedupTicks, ADDON_DEFAULTS.dedupTicks),
    maxInspectBlocks: positive(options.maxInspectBlocks, ADDON_DEFAULTS.maxInspectBlocks),
    maxMessageChars: positive(options.maxMessageChars, ADDON_DEFAULTS.maxMessageChars),
    maxProgramChars: positive(options.maxProgramChars, ADDON_DEFAULTS.maxProgramChars),
    maxParams: positive(options.maxParams, ADDON_DEFAULTS.maxParams),
    maxIdLength: positive(options.maxIdLength, ADDON_DEFAULTS.maxIdLength),
  });
}

function collectBlocks(instructions: unknown, blocks: Set<string>): void {
  if (!Array.isArray(instructions)) return;
  for (const instruction of instructions) {
    if (!isPlainObject(instruction)) continue;
    if (
      (instruction.op === 'fill' || instruction.op === 'set') &&
      typeof instruction.block === 'string'
    ) {
      blocks.add(instruction.block);
    } else if (instruction.op === 'repeat') {
      collectBlocks(instruction.body, blocks);
    } else if (instruction.op === 'if') {
      collectBlocks(instruction.then, blocks);
      collectBlocks(instruction.else, blocks);
    }
  }
}

function validateId(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength)
    fail('INVALID', `Task id must be a non-empty string of at most ${maxLength} characters`);
  if (!/^[A-Za-z0-9._:-]+$/.test(value)) fail('INVALID', 'Task id contains invalid characters');
  return value;
}

function validateOrigin(value: unknown): [number, number, number] {
  if (!isPlainObject(value)) fail('INVALID', 'origin must be an object {x,y,z}');
  const keys = Object.keys(value);
  if (keys.length !== 3 || !('x' in value) || !('y' in value) || !('z' in value))
    fail('INVALID', 'origin must contain only x, y and z');
  if (!isSafeInteger(value.x) || !isSafeInteger(value.y) || !isSafeInteger(value.z))
    fail('INVALID', 'origin must contain safe integers');
  return [value.x, value.y, value.z];
}

function validateInspectBox(min: unknown, max: unknown): AddonBox {
  const box = parseBox({ min, max });
  if (!box) fail('INVALID', 'inspect min/max must be a nonempty half-open box of safe integers');
  return box;
}

function validateParams(value: unknown, options: NormalizedOptions): Record<string, number> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) fail('INVALID', 'params must be an object of integer values');
  const entries = Object.entries(value);
  if (entries.length > options.maxParams) fail('INVALID', `params exceeds maximum of ${options.maxParams} entries`);
  const result: Record<string, number> = {};
  for (const [key, raw] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail('INVALID', `Invalid parameter name: ${key}`);
    if (!isSafeInteger(raw)) fail('INVALID', `Parameter ${key} must be a safe integer`);
    result[key] = raw;
  }
  return result;
}

function isProgramErrorLike(error: unknown): error is { code: string; path: string; message: string } {
  return (
    isPlainObject(error) &&
    typeof error.code === 'string' &&
    typeof error.path === 'string' &&
    typeof error.message === 'string'
  );
}

function normalizeJobError(error: unknown): JobFailure {
  if (isPlainObject(error)) {
    const code = typeof error.code === 'string' ? error.code : 'WRITE_FAILED';
    const reason =
      typeof error.reason === 'string'
        ? error.reason
        : typeof error.message === 'string'
          ? error.message
          : safeErrorText(error);
    const failure: { code: string; reason: string; stats?: BuildStats; phase?: string; location?: Vector3 } = {
      code,
      reason,
    };
    if (isPlainObject(error.stats)) failure.stats = error.stats as BuildStats;
    if (typeof error.phase === 'string') failure.phase = error.phase;
    if (isPlainObject(error.location)) {
      const location = error.location;
      if (isSafeInteger(location.x) && isSafeInteger(location.y) && isSafeInteger(location.z))
        failure.location = { x: location.x, y: location.y, z: location.z };
    }
    return failure;
  }
  return { code: 'WRITE_FAILED', reason: safeErrorText(error) };
}

function isTerminalPhase(phase: string): boolean {
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

function failureAsRequestError(failure: JobFailure): RequestError {
  const code = (ERROR_CODES as readonly string[]).includes(failure.code)
    ? (failure.code as AddonErrorCode)
    : failure.code === 'UNLOADED'
      ? 'UNLOADED'
      : 'INVALID';
  return new RequestError(code, failure.reason);
}

function toRequestError(error: unknown): RequestError {
  if (error instanceof RequestError) return error;
  if (isPlainObject(error) && typeof error.code === 'string') {
    if ((ERROR_CODES as readonly string[]).includes(error.code))
      return new RequestError(error.code as AddonErrorCode, safeErrorText(error));
  }
  const message = safeErrorText(error);
  if (/unloaded|not loaded/i.test(message)) return new RequestError('UNLOADED', message);
  return new RequestError('INVALID', message);
}

/**
 * Create the host-injected BEWright behavior-pack controller.
 *
 * The controller owns the server-net handshake, bounded reconnect loop,
 * request validation, per-tick world access, block whitelist, job admission
 * and bounded history/dedup windows. `apps/addon/src/main.ts` is the thin
 * Minecraft wiring; tests inject a deterministic fake host.
 */
export function createAddonController(host: AddonHost, options: AddonOptions = {}): AddonController {
  const opts = normalizeOptions(options);
  const jobs = new Map<string, JobRecord>();
  let config: AddonConfig | undefined;
  let stopped = true;
  let suspended = false;
  let connecting = false;
  let activeConnection: Connection | undefined;
  let reconnectTimer: number | undefined;
  let consecutiveFailures = 0;
  let failureReported = false;
  let connectionCounter = 0;

  function sanitize(message: string): string {
    const token = config?.token;
    if (typeof token === 'string' && token.length > 0) return message.split(token).join('[REDACTED]');
    return message;
  }

  function report(level: 'info' | 'warn' | 'error', message: string): void {
    host.log?.(level, `[BEWright] ${sanitize(message)}`);
  }

  function safeLogError(error: unknown): string {
    if (error instanceof Error && error.name) return error.name;
    if (isPlainObject(error) && typeof error.name === 'string' && error.name) return error.name;
    return 'Error';
  }

  function clearHandshakeTimer(connection: Connection): void {
    if (connection.handshakeTimer === undefined) return;
    const timer = connection.handshakeTimer;
    connection.handshakeTimer = undefined;
    try {
      host.clearTimeout(timer);
    } catch {
      // Ignore timer cleanup errors.
    }
  }

  function pruneHistory(): void {
    const now = host.currentTick();
    for (const [id, record] of jobs) {
      if (!record.terminal || record.terminalTick === undefined) continue;
      if (now - record.terminalTick >= opts.dedupTicks) jobs.delete(id);
    }
    const terminalRecords = [...jobs.values()]
      .filter((record) => record.terminal !== undefined && record.terminalTick !== undefined)
      .sort((a, b) => a.terminalTick! - b.terminalTick! || a.createdAtTick - b.createdAtTick);
    while (terminalRecords.length > opts.maxHistoryJobs) {
      const oldest = terminalRecords.shift()!;
      jobs.delete(oldest.id);
    }
  }

  function isActive(record: JobRecord): boolean {
    return record.terminal === undefined && !isTerminalPhase(record.job.progress.phase);
  }

  function describeJob(record: JobRecord): Record<string, unknown> {
    const progress = record.job.progress;
    const progressSnapshot = {
      phase: progress.phase,
      blocksWritten: progress.blocksWritten,
      totalBlocks: progress.totalBlocks,
      generationSteps: progress.generationSteps,
    };
    const base: Record<string, unknown> = {
      id: record.id,
      phase: progress.phase,
      progress: progressSnapshot,
    };
    if (record.terminal?.kind === 'success') {
      const result = record.terminal.result;
      base.stats = result.stats;
      base.bounds = result.bounds;
      base.anchors = result.anchors;
      base.result = { bounds: result.bounds, anchors: result.anchors, stats: result.stats };
    } else if (record.terminal?.kind === 'failure') {
      const failure = record.terminal.error;
      if (failure.stats) base.stats = failure.stats;
      base.error = {
        code: failure.code,
        message: failure.reason,
        ...(failure.stats ? { stats: failure.stats } : {}),
      };
      base.reason = failure.reason;
    }
    return base;
  }

  function send(connection: Connection, payload: unknown): void {
    if (activeConnection !== connection || connection.closed || !connection.socket.isOpen) return;
    try {
      connection.socket.send(JSON.stringify(payload));
    } catch (error) {
      report('warn', `WebSocket send failed: ${safeLogError(error)}`);
    }
  }

  function handlePlayers(params: unknown): unknown {
    if (!isPlainObject(params) || Object.keys(params).length !== 0)
      fail('INVALID', 'players params must be {}');
    const players = host.getPlayers().map((player) => ({
      name: player.name,
      dimension: player.dimension,
      location: { x: player.location.x, y: player.location.y, z: player.location.z },
    }));
    return { players };
  }

  function handleInspect(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'inspect params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'dimension' && key !== 'min' && key !== 'max')
        fail('INVALID', `Unknown inspect parameter: ${key}`);
    }
    if (typeof params.dimension !== 'string') fail('INVALID', 'inspect dimension must be a string');
    if (params.dimension !== 'overworld') fail('FORBIDDEN', 'Only the overworld dimension is allowed');
    const box = validateInspectBox(params.min, params.max);
    const volume = boxVolume(box);
    if (volume === undefined || volume > opts.maxInspectBlocks)
      fail('INVALID', `inspect volume must be between 1 and ${opts.maxInspectBlocks} cells`);
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');
    if (!boxInside(box, currentConfig.bounds))
      fail('FORBIDDEN', 'inspect range is outside configured bewrightBounds');
    try {
      return { blocks: host.inspectBlocks(box) };
    } catch (error) {
      throw toRequestError(error);
    }
  }

  function handleBuild(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'build params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'id' && key !== 'program' && key !== 'origin' && key !== 'dimension' && key !== 'params')
        fail('INVALID', `Unknown build parameter: ${key}`);
    }
    const id = validateId(params.id, opts.maxIdLength);
    if (typeof params.dimension !== 'string') fail('INVALID', 'build dimension must be a string');
    if (params.dimension !== 'overworld') fail('FORBIDDEN', 'Only the overworld dimension is allowed');
    const origin = validateOrigin(params.origin);
    if (typeof params.program !== 'string' || params.program.length === 0)
      fail('INVALID', 'program must be a non-empty JSON string');
    if (params.program.length > opts.maxProgramChars)
      fail('INVALID', `program exceeds ${opts.maxProgramChars} characters`);
    const rawParams = validateParams(params.params, opts);
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');

    let definition: BuildingDefinition;
    try {
      definition = parseProgram(params.program);
    } catch (error) {
      if (isProgramErrorLike(error))
        fail('INVALID', `Invalid program (${error.code} at ${error.path}): ${error.message}`);
      throw toRequestError(error);
    }

    let parsedProgram: ProgramV1;
    try {
      parsedProgram = JSON.parse(params.program) as ProgramV1;
    } catch {
      fail('INVALID', 'program must be valid JSON');
    }
    const usedBlocks = new Set<string>();
    collectBlocks(parsedProgram.body, usedBlocks);
    for (const block of usedBlocks) {
      if (!ALLOWED_BLOCKS.has(block)) fail('FORBIDDEN', `Block is not allowed: ${block}`);
    }

    let resolvedParams: BuildingArgs;
    try {
      resolvedParams = resolveBuildingArgs(definition.params, rawParams);
    } catch (error) {
      fail('INVALID', `Invalid params: ${safeErrorText(error)}`);
    }

    const bounds = definition.bounds;
    const worldBounds: AddonBox = {
      min: [
        origin[0] + bounds.min[0],
        origin[1] + bounds.min[1],
        origin[2] + bounds.min[2],
      ],
      max: [
        origin[0] + bounds.max[0],
        origin[1] + bounds.max[1],
        origin[2] + bounds.max[2],
      ],
    };
    if (!worldBounds.min.every(Number.isSafeInteger) || !worldBounds.max.every(Number.isSafeInteger))
      fail('INVALID', 'build origin + program bounds exceeds safe integer coordinates');
    if (!boxInside(worldBounds, currentConfig.bounds))
      fail('FORBIDDEN', 'build origin + program bounds is outside configured bewrightBounds');

    pruneHistory();
    const sortedParams: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(resolvedParams).sort()) sortedParams[key] = resolvedParams[key]!;
    const signature = JSON.stringify({
      program: params.program,
      origin,
      dimension: 'overworld',
      params: sortedParams,
    });
    const existing = jobs.get(id);
    if (existing) {
      if (existing.signature === signature) return describeJob(existing);
      fail('CONFLICT', `Task id already used for a different build request: ${id}`);
    }
    let activeCount = 0;
    for (const record of jobs.values()) if (isActive(record)) activeCount++;
    if (activeCount >= opts.maxActiveJobs)
      fail('BUSY', `Too many active build jobs (max ${opts.maxActiveJobs})`);

    let job: BuildJob;
    try {
      job = host.startBuild(definition, {
        dimension: host.getOverworld(),
        origin: { x: origin[0], y: origin[1], z: origin[2] },
        allowedBounds: {
          min: [currentConfig.bounds.min[0], currentConfig.bounds.min[1], currentConfig.bounds.min[2]],
          max: [currentConfig.bounds.max[0], currentConfig.bounds.max[1], currentConfig.bounds.max[2]],
        },
        params: resolvedParams,
        limits: { ...ADDON_BUILD_LIMITS },
      });
    } catch (error) {
      throw failureAsRequestError(normalizeJobError(error));
    }

    const record: JobRecord = {
      id,
      signature,
      createdAtTick: host.currentTick(),
      job,
    };
    jobs.set(id, record);
    const observe = (callback: () => void): void => {
      try {
        callback();
      } catch (error) {
        report('warn', `Job completion handling failed: ${safeLogError(error)}`);
      }
    };
    void job.done.then(
      (result) => {
        observe(() => {
          if (record.terminal) return;
          record.terminal = { kind: 'success', result };
          record.terminalTick = host.currentTick();
          pruneHistory();
        });
      },
      (error: unknown) => {
        observe(() => {
          if (record.terminal) return;
          record.terminal = { kind: 'failure', error: normalizeJobError(error) };
          record.terminalTick = host.currentTick();
          pruneHistory();
        });
      },
    );
    pruneHistory();
    return describeJob(record);
  }

  function validateJobParams(params: unknown, method: 'job' | 'cancel'): string {
    if (!isPlainObject(params)) fail('INVALID', `${method} params must be an object`);
    for (const key of Object.keys(params)) {
      if (key !== 'id') fail('INVALID', `Unknown ${method} parameter: ${key}`);
    }
    return validateId(params.id, opts.maxIdLength);
  }

  function handleJob(params: unknown): unknown {
    const id = validateJobParams(params, 'job');
    pruneHistory();
    const record = jobs.get(id);
    if (!record) fail('NOT_FOUND', `Unknown task id: ${id}`);
    return describeJob(record);
  }

  function handleCancel(params: unknown): unknown | Promise<unknown> {
    const id = validateJobParams(params, 'cancel');
    pruneHistory();
    const record = jobs.get(id);
    if (!record) fail('NOT_FOUND', `Unknown task id: ${id}`);
    if (!isActive(record)) return describeJob(record);
    try {
      record.job.cancel();
    } catch (error) {
      fail('INVALID', `Failed to cancel task: ${safeErrorText(error)}`);
    }
    return Promise.resolve().then(() => describeJob(record));
  }

  function executeRequest(method: unknown, params: unknown): unknown | Promise<unknown> {
    if (typeof method !== 'string') fail('INVALID', 'method must be a string');
    switch (method) {
      case 'players':
        return handlePlayers(params);
      case 'inspect':
        return handleInspect(params);
      case 'build':
        return handleBuild(params);
      case 'job':
        return handleJob(params);
      case 'cancel':
        return handleCancel(params);
      default:
        fail('INVALID', `Unknown method: ${method}`);
    }
  }

  function sendError(connection: Connection, id: string, error: unknown): void {
    let failure: RequestError;
    try {
      failure = toRequestError(error);
    } catch {
      failure = new RequestError('INVALID', 'Invalid request');
    }
    send(connection, {
      type: 'response',
      id,
      ok: false,
      error: { code: failure.code, message: sanitize(failure.message) },
    });
  }

  function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return !!value && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function';
  }

  function dispatchRequest(connection: Connection, id: string, method: unknown, params: unknown): void {
    try {
      host.schedule(() => {
        if (activeConnection !== connection || connection.closed || !connection.ready || !connection.socket.isOpen)
          return;
        let result: unknown;
        try {
          result = executeRequest(method, params);
        } catch (error) {
          sendError(connection, id, error);
          return;
        }
        if (isPromiseLike(result)) {
          Promise.resolve(result).then(
            (value) => {
              send(connection, { type: 'response', id, ok: true, result: value });
            },
            (error: unknown) => {
              sendError(connection, id, error);
            },
          ).catch((error: unknown) => {
            report('warn', `Async request response failed: ${safeLogError(error)}`);
          });
          return;
        }
        send(connection, { type: 'response', id, ok: true, result });
      });
    } catch (error) {
      report('warn', `Failed to schedule request handling: ${safeLogError(error)}`);
    }
  }

  function handleMessage(connection: Connection, text: string): void {
    if (typeof text !== 'string' || text.length > opts.maxMessageChars) return;
    let message: unknown;
    try {
      message = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!connection.ready) {
      if (isPlainObject(message) && message.type === 'ready' && message.version === 1) {
        connection.ready = true;
        clearHandshakeTimer(connection);
        consecutiveFailures = 0;
        failureReported = false;
      }
      return;
    }
    if (!isPlainObject(message) || message.type !== 'request') return;
    if (typeof message.id !== 'string' || message.id.length === 0 || message.id.length > 128) return;
    dispatchRequest(connection, message.id, message.method, message.params);
  }

  function reconnectDelayTicks(): number {
    const exponent = Math.min(Math.max(consecutiveFailures - 1, 0), 30);
    return Math.min(opts.reconnectBaseTicks * 2 ** exponent, opts.reconnectMaxTicks);
  }

  function scheduleReconnect(): void {
    if (stopped || suspended || reconnectTimer !== undefined || activeConnection) return;
    const delay = reconnectDelayTicks();
    try {
      reconnectTimer = host.scheduleTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, delay);
    } catch (error) {
      report('warn', `Failed to schedule reconnect: ${safeLogError(error)}`);
    }
  }

  function registerFailure(error?: unknown, explicitReason?: string): void {
    consecutiveFailures++;
    if (!failureReported) {
      failureReported = true;
      report(
        'warn',
        explicitReason ?? `Connection attempt failed: ${error === undefined ? 'Error' : safeLogError(error)}`,
      );
    }
    if (consecutiveFailures >= opts.maxConnectFailures) {
      suspended = true;
      report(
        'warn',
        `Connection paused after ${consecutiveFailures} failed attempts; reload the world to retry`,
      );
      return;
    }
    scheduleReconnect();
  }

  function attachSocket(socket: AddonSocket): void {
    connectionCounter++;
    const worldId = host.getWorldId();
    const session = `${worldId}:${host.currentTick()}:${connectionCounter}:${Math.random().toString(36).slice(2, 8)}`;
    const connection: Connection = { socket, session, ready: false, closed: false };
    activeConnection = connection;
    socket.onMessage((message) => {
      if (activeConnection !== connection || connection.closed || !socket.isOpen) return;
      handleMessage(connection, message);
    });
    socket.onClose(() => {
      if (connection.closed) return;
      const wasReady = connection.ready;
      connection.closed = true;
      clearHandshakeTimer(connection);
      if (activeConnection === connection) activeConnection = undefined;
      if (stopped) return;
      if (wasReady) scheduleReconnect();
      else registerFailure(undefined, 'Connection closed before ready');
    });
    try {
      socket.send(JSON.stringify({ type: 'hello', version: 1, session }));
    } catch (error) {
      connection.closed = true;
      clearHandshakeTimer(connection);
      if (activeConnection === connection) activeConnection = undefined;
      try {
        socket.close();
      } catch {
        // Ignore close errors on a failed handshake.
      }
      if (!stopped) registerFailure(error);
      return;
    }
    if (connection.ready) return;
    try {
      connection.handshakeTimer = host.scheduleTimeout(() => {
        connection.handshakeTimer = undefined;
        if (stopped || connection.closed || connection.ready || activeConnection !== connection) return;
        connection.closed = true;
        activeConnection = undefined;
        try {
          socket.close();
        } catch {
          // Ignore close errors on a timed-out handshake.
        }
        registerFailure(undefined, 'Connection handshake timed out before ready');
      }, opts.handshakeTimeoutTicks);
    } catch (error) {
      connection.closed = true;
      if (activeConnection === connection) activeConnection = undefined;
      try {
        socket.close();
      } catch {
        // Ignore close errors when timeout scheduling fails.
      }
      if (!stopped) registerFailure(error);
    }
  }

  async function connect(): Promise<void> {
    if (stopped || suspended || connecting || activeConnection || !config) return;
    connecting = true;
    try {
      const headers = [host.createHeader('Authorization', config.token)];
      const socket = await host.connect(config.url, headers);
      if (stopped) {
        try {
          socket.close();
        } catch {
          // Ignore close errors after stop.
        }
        return;
      }
      attachSocket(socket);
    } catch (error) {
      if (!stopped) registerFailure(error);
    } finally {
      connecting = false;
    }
  }

  return {
    start() {
      if (!stopped && !suspended) return;
      if (reconnectTimer !== undefined) {
        try {
          host.clearTimeout(reconnectTimer);
        } catch {
          // Ignore timer cleanup errors.
        }
        reconnectTimer = undefined;
      }
      let raw: AddonRawConfig;
      try {
        raw = host.readConfig();
      } catch {
        raw = {};
      }
      const resolved = resolveConfig(raw);
      if (!resolved.ok) {
        report('warn', `Addon disabled: ${resolved.reason}`);
        stopped = true;
        suspended = false;
        return;
      }
      config = resolved.config;
      stopped = false;
      suspended = false;
      consecutiveFailures = 0;
      failureReported = false;
      void connect();
    },
    stop() {
      stopped = true;
      suspended = false;
      if (reconnectTimer !== undefined) {
        try {
          host.clearTimeout(reconnectTimer);
        } catch {
          // Ignore timer cleanup errors.
        }
        reconnectTimer = undefined;
      }
      const connection = activeConnection;
      activeConnection = undefined;
      if (connection) {
        connection.closed = true;
        clearHandshakeTimer(connection);
        try {
          connection.socket.close();
        } catch {
          // Ignore close errors while stopping.
        }
      }
      consecutiveFailures = 0;
      failureReported = false;
    },
    get connected() {
      return Boolean(activeConnection && !activeConnection.closed && activeConnection.socket.isOpen);
    },
    get suspended() {
      return suspended;
    },
    get session() {
      return activeConnection?.session;
    },
  };
}
