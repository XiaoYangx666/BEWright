import type { Dimension, Vector3 } from '@minecraft/server';
import type { SecretString } from '@minecraft/server-admin';
import type { HttpHeader } from '@minecraft/server-net';
import type {
  BuildJob,
  BuildOptions,
  BuildProgress,
  BuildResult,
  BuildStats,
  BuildVerificationMode,
  BuildVerificationStats,
  BuildWriteRecord,
  PlacementOptions,
} from '@bewright/bedrock';
import {
  BUILD_PLAN_DEFAULTS,
  LEGACY_BLOCK_WHITELIST,
  buildPlanBatchBytes,
  buildPlanBatchDigest,
  createBlockPolicy,
  materializeBuildPlanBatches,
  parseBuildPlanBatch,
  parseBuildPlanManifest,
  placementPlanBlockCount,
  type BlockPolicy,
  type BuildPlan,
  type BuildPlanBatch,
  type PlacementPlan as BlockPlacementPlan,
} from '@bewright/core';
import {
  defineSteppedBuilding,
  parseProgram,
  resolveBuildingArgs,
  type BuildingArgs,
  type BuildingDefinition,
  type ProgramV1,
} from '@bewright/runtime';
import {
  combinePlacementPlans,
  createInstanceManager,
  instanceError,
  type BaselineOperationResult,
  type BatchWrite,
  type BuildSession,
  type ClearOperationResult,
  type ForceClearResult,
  type InstanceManager,
  type InstanceManagerHost,
  type InstanceOperation,
  type InstancePermission,
  type InstancePropertyStore,
  type InstanceStoreOptions,
  type InstanceSummary,
  type InstanceWorldHost,
  type ModifyOperationResult,
  type OperationLimits,
  type SnapshotOperationResult,
} from './instances.js';

export const ERROR_CODES = ['INVALID', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'BUSY', 'UNLOADED'] as const;
export type AddonErrorCode = (typeof ERROR_CODES)[number];

/** Legacy 8-block whitelist, kept as the `preset: "legacy"` narrowing. */
export const BLOCK_WHITELIST = LEGACY_BLOCK_WHITELIST;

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
  maxPlanBatches: BUILD_PLAN_DEFAULTS.maxBatches,
  maxPlanBlocks: BUILD_PLAN_DEFAULTS.maxPlanBlocks,
  maxPlanVolume: BUILD_PLAN_DEFAULTS.maxPlanVolume,
  maxPlanBytes: BUILD_PLAN_DEFAULTS.maxPlanBytes,
  maxPlanBatchBytes: BUILD_PLAN_DEFAULTS.maxBatchBytes,
  planUploadTicks: 6000,
});

export const ADDON_BUILD_LIMITS = Object.freeze({
  blocksPerTick: 512,
  callsPerTick: 16,
  stepsPerTick: 8,
  maxChunkRetries: 2,
  maxBlocks: 32_768,
  maxSteps: 100_000,
});

export type AddonPlanBudget = Readonly<{
  blocksPerTick: number;
  callsPerTick: number;
  stepsPerTick: number;
}>;

/** Conservative pre-tuning online-plan budget; keeps the old 512/16/8 load. */
export const ADDON_PLAN_BUDGET_CONSERVATIVE: AddonPlanBudget = Object.freeze({
  blocksPerTick: 512,
  callsPerTick: 16,
  stepsPerTick: 8,
});

/** Platform SDK caps for online plan writes. */
export const ADDON_PLAN_BUDGET_CAPS = Object.freeze({
  blocksPerTick: 4096,
  callsPerTick: 64,
  stepsPerTick: 32,
});

/** Tuned default online-plan budget (wired into startPlacement via order:'chunk'). */
export const ADDON_PLAN_BUDGET: AddonPlanBudget = Object.freeze({
  blocksPerTick: 4096,
  callsPerTick: 64,
  stepsPerTick: 8,
});

export const ADDON_PLAN_LIMITS = Object.freeze({
  ...ADDON_PLAN_BUDGET,
  maxChunkRetries: 2,
  maxBlocks: BUILD_PLAN_DEFAULTS.maxPlanBlocks,
  maxSteps: 100_000,
});

/** Buffered write-record flush bounds (bounded recovery loss vs persistence churn). */
export const ADDON_PLAN_FLUSH = Object.freeze({
  maxCells: 2048,
  maxTicks: 16,
});

export type AddonPlanOrder = 'layer' | 'chunk';
export type AddonPlanBatchMode = 'boxes' | 'hybrid';
/** Stable-block placement fast path: chunk-column shaping + sparse ListBlockVolume batches. */
export const ADDON_PLAN_ORDER: AddonPlanOrder = 'chunk';
export const ADDON_PLAN_BATCH_MODE: AddonPlanBatchMode = 'hybrid';

export const ADDON_INSTANCE_LIMITS_CONSERVATIVE: OperationLimits = Object.freeze({
  maxReadsPerTick: 512,
  maxWritesPerTick: 512,
  maxWriteCallsPerTick: 32,
  maxClearCellsPerTick: 32_768,
});

export const ADDON_INSTANCE_LIMITS: OperationLimits = Object.freeze({
  maxReadsPerTick: 2048,
  maxWritesPerTick: 512,
  maxWriteCallsPerTick: 32,
  maxClearCellsPerTick: 32_768,
});

export const ADDON_INSTANCE_LIMIT_CAPS = Object.freeze({
  maxReadsPerTick: 4096,
  maxWritesPerTick: 4096,
  maxWriteCallsPerTick: 64,
  maxClearCellsPerTick: 131_072,
});

export type AddonBox = Readonly<{
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}>;

export const ADDON_INSTANCE_PERMISSION_DEFAULTS = Object.freeze({
  build: true,
  overwrite: false,
  demolish: true,
  restore: true,
  clear: false,
} as const) satisfies Readonly<Record<InstancePermission, boolean>>;

export type AddonInstancePermissions = Readonly<Record<InstancePermission, boolean>>;

export type AddonRawConfig = Readonly<{
  verification?: unknown;
  blockPolicy?: unknown;
  instancePermissions?: unknown;
  protectedAreas?: unknown;
  planLimits?: unknown;
  planOrder?: unknown;
  planBatchMode?: unknown;
  instanceLimits?: unknown;
  url?: unknown;
  bounds?: unknown;
  token?: unknown;
}>;

export type AddonConfig = Readonly<{
  verification: BuildVerificationMode;
  blockPolicy: BlockPolicy;
  instancePermissions: AddonInstancePermissions;
  protectedAreas: readonly AddonBox[];
  planLimits?: AddonPlanBudget;
  planOrder?: AddonPlanOrder;
  planBatchMode?: AddonPlanBatchMode;
  instanceLimits?: OperationLimits;
  url: string;
  bounds: AddonBox;
  token: string | SecretString;
}>;

export type AddonBlockState = Readonly<{
  name: string;
  states: Readonly<Record<string, string | number | boolean>>;
}>;

/** Context passed to lifecycle hooks before any world write starts. */
export type AddonWriteContext = Readonly<{
  taskId: string;
  kind: 'program' | 'plan';
  dimension: 'overworld';
  origin: Vector3;
  declaredBounds: AddonBox;
  worldBounds: AddonBox;
  verification: BuildVerificationMode;
  blockPolicy: BlockPolicy;
  plan?: BuildPlan;
  planDigest?: string;
  source?: { id: string; digest?: string };
  params?: Readonly<Record<string, string | number | boolean>>;
  states: readonly AddonBlockState[];
  totalBlocks?: number;
}>;

export type AddonBoxWrittenRecord = Readonly<{
  taskId: string;
  kind: 'program' | 'plan';
  bounds: AddonBox;
  state: AddonBlockState;
  blocks: number;
  blocksWritten: number;
  fillCalls: number;
  verification: BuildVerificationStats;
}>;

export type AddonTerminalRecord = Readonly<{
  taskId: string;
  kind: 'program' | 'plan';
  outcome: 'done' | 'failed' | 'cancelled';
  result?: BuildResult;
  error?: JobFailure;
  context?: AddonWriteContext;
}>;

/**
 * Optional integration points for the instance store (conflicts, per-shard
 * records, terminal bookkeeping). Hooks are synchronous inside the scheduled
 * tick; throwing from `beforeWrite` aborts before any world write.
 */
export interface AddonLifecycleHooks {
  beforeWrite?(context: AddonWriteContext): void;
  onBoxWritten?(record: AddonBoxWrittenRecord): void;
  onTerminal?(record: AddonTerminalRecord): void;
}

export type AddonAreaLease = Readonly<{
  readonly id?: string;
  readonly ready: Promise<void>;
  release(): void;
  cancel?(error?: unknown): void;
}>;

export type AddonInstanceHost = Readonly<{
  kv: InstancePropertyStore;
  world: InstanceWorldHost;
  now?: () => number;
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
  startBuild(definition: BuildingDefinition, options: BuildOptions, worldBounds: AddonBox): BuildJob;
  /** Direct placement-plan writer; avoids reconstructing a Structure in the Addon. */
  startPlacement?(
    plan: BlockPlacementPlan,
    options: PlacementOptions,
    worldBounds: AddonBox,
  ): BuildJob;
  /** Persistent instance storage and world adapter for M5.5-C. */
  instanceHost?: AddonInstanceHost;
  /** Temporary chunk load lease shared by snapshots, writes, demolish/restore/clear. */
  acquireAreaLease?(dimension: Dimension, box: AddonBox): AddonAreaLease;
  /** Resolve/normalize a block state through the game before plan writes. */
  resolveBlockState?(state: AddonBlockState): AddonBlockState;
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
  maxPlanBatches: number;
  maxPlanBlocks: number;
  maxPlanVolume: number;
  maxPlanBytes: number;
  maxPlanBatchBytes: number;
  planUploadTicks: number;
  planLimits?: Partial<AddonPlanBudget>;
  planOrder?: AddonPlanOrder;
  planBatchMode?: AddonPlanBatchMode;
  instanceStore?: InstanceStoreOptions;
  instanceLimits?: Partial<OperationLimits>;
  maxSnapshotCells?: number;
  maxClearCells?: number;
  hooks?: AddonLifecycleHooks;
}>;

export interface AddonController {
  start(): void;
  stop(): void;
  readonly connected: boolean;
  readonly suspended: boolean;
  readonly session: string | undefined;
}

type NormalizedOptions = Readonly<
  { [Key in keyof typeof ADDON_DEFAULTS]: number } & {
    planLimits: AddonPlanBudget;
    planOrder: AddonPlanOrder;
    planBatchMode: AddonPlanBatchMode;
    instanceStore?: InstanceStoreOptions;
    instanceLimits: OperationLimits;
    maxSnapshotCells?: number;
    maxClearCells?: number;
  }
>;

type Connection = {
  socket: AddonSocket;
  session: string;
  ready: boolean;
  closed: boolean;
  handshakeTimer?: number;
};

export type JobFailure = Readonly<{
  code: string;
  reason: string;
  stats?: BuildStats;
  phase?: string;
  location?: Vector3;
}>;

const VERIFICATION_RANK: Readonly<Record<BuildVerificationMode, number>> = Object.freeze({
  none: 0,
  auto: 1,
  sample: 2,
  full: 3,
});

/** A plan may ask for stricter verification than the server default, never looser. */
function effectiveVerification(
  plan: BuildPlan['verification'],
  configured: BuildVerificationMode,
): BuildVerificationMode {
  return VERIFICATION_RANK[plan] >= VERIFICATION_RANK[configured] ? plan : configured;
}

type PlanRequestOptions = {
  snapshot: boolean;
  confirmOverwrite: boolean;
};

export type AddonFlushTiming = Readonly<{
  index: number;
  kind: 'periodic' | 'final' | 'complete';
  ms: number;
  cells: number;
  boxes: number;
  propertySets: number;
  propertyRemoves: number;
  propertySetBytes: number;
  propertyRemoveBytes: number;
  ok: boolean;
}>;

type PlanTimings = {
  startedAtMs: number;
  batchValidateMs: number;
  admissionMs: number;
  chunksMs?: number;
  baselineMs?: number;
  baselineTicks?: number;
  snapshotMs?: number;
  snapshotTicks?: number;
  writeMs?: number;
  flushMs: number;
  periodicFlushMs: number;
  finalFlushMs: number;
  flushCount: number;
  /** Per-flush duration and actual instance-property write deltas, in order. */
  flushRecords: AddonFlushTiming[];
  completeMs?: number;
  maxBufferedCells: number;
  hookMs: number;
  hookCalls: number;
  maxBlocksPerHookTick: number;
  maxCallsPerHookTick: number;
  totalMs?: number;
};

type InstanceStoreCounters = {
  getCalls: number;
  setCalls: number;
  removeCalls: number;
  listCalls: number;
  totalBytesCalls: number;
  setBytes: number;
  removeBytes: number;
};

function createStoreCounters(): InstanceStoreCounters {
  return {
    getCalls: 0,
    setCalls: 0,
    removeCalls: 0,
    listCalls: 0,
    totalBytesCalls: 0,
    setBytes: 0,
    removeBytes: 0,
  };
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

type PlanUploadState = {
  manifest: BuildPlan;
  batches: Map<number, { batch: BuildPlanBatch; digest: string; bytes: number }>;
  seenDigests: Map<number, string>;
  received: number;
  cachedBytes: number;
  timer?: number;
  inner?: BuildJob;
  settled: boolean;
  progress: {
    phase: BuildProgress['phase'];
    blocksWritten: number;
    totalBlocks: number;
    generationSteps: number;
  };
  context?: AddonWriteContext;
  options: PlanRequestOptions;
  integrated: boolean;
  stage?: 'uploading' | 'waiting-chunks' | 'baseline' | 'snapshot' | 'writing' | 'done' | 'failed';
  instanceSession?: BuildSession;
  combined?: { plan: BlockPlacementPlan; origin: [number, number, number] };
  lease?: AddonAreaLease;
  snapshotOperation?: InstanceOperation<SnapshotOperationResult>;
  baselineOperation?: InstanceOperation<BaselineOperationResult>;
  writeIndex?: number;
  pendingWrites?: BatchWrite[];
  pendingCells?: number;
  pendingStartTick?: number;
  pendingApplied?: 'full' | 'sample' | 'none';
  flushScheduled?: boolean;
  hookError?: unknown;
  runCancelled?: boolean;
  timings?: PlanTimings;
  writeStartedAtMs?: number;
  hookTick?: number;
  hookTickBlocks?: number;
  hookTickCalls?: number;
  lastFillCalls?: number;
};

type AddonOperationKind = 'demolish' | 'restore' | 'clear' | 'force-clear';

type AddonOperationTerminal =
  | { kind: 'success'; result: unknown }
  | { kind: 'failure'; code: string; reason: string; partial?: unknown };

type AddonOperationProgress = {
  kind: AddonOperationKind;
  phase: string;
  processedCells: number;
  totalCells: number;
  writtenCells: number;
  skippedCells: number;
  ticks: number;
};

type OperationRecord = {
  id: string;
  kind: AddonOperationKind;
  instanceId?: string;
  box?: AddonBox;
  signature?: string;
  createdAtTick: number;
  terminalTick?: number;
  settled: boolean;
  cancelled: boolean;
  phase: 'validating' | 'writing' | 'done' | 'failed' | 'cancelled';
  progress: AddonOperationProgress;
  inner?: InstanceOperation<ModifyOperationResult | ClearOperationResult | ForceClearResult>;
  lease?: AddonAreaLease;
  terminal?: AddonOperationTerminal;
  done: Promise<void>;
  resolveDone: () => void;
};

type PlanJobHandle = BuildJob & {
  upload: PlanUploadState;
  addBatch(index: number, raw: unknown): void;
  fail(code: string, reason: string): void;
};

type JobRecord = {
  id: string;
  kind: 'program' | 'plan';
  signature: string;
  createdAtTick: number;
  job: BuildJob;
  planJob?: PlanJobHandle;
  lifecycleContext?: AddonWriteContext;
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

function resolveInstancePermissions(
  value: unknown,
): { ok: true; permissions: AddonInstancePermissions } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, permissions: Object.freeze({ ...ADDON_INSTANCE_PERMISSION_DEFAULTS }) };
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return { ok: false, reason: 'bewrightInstancePermissions must be a JSON object' };
    }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'bewrightInstancePermissions must be an object' };
  const permissions: Record<InstancePermission, boolean> = { ...ADDON_INSTANCE_PERMISSION_DEFAULTS };
  const allowed = new Set<InstancePermission>(['build', 'overwrite', 'demolish', 'restore', 'clear']);
  for (const [key, raw] of Object.entries(parsed)) {
    if (!allowed.has(key as InstancePermission))
      return { ok: false, reason: `bewrightInstancePermissions has unknown key: ${key}` };
    if (typeof raw !== 'boolean')
      return { ok: false, reason: `bewrightInstancePermissions.${key} must be a boolean` };
    permissions[key as InstancePermission] = raw;
  }
  return { ok: true, permissions: Object.freeze(permissions) };
}

function resolveProtectedAreas(value: unknown): { ok: true; areas: AddonBox[] } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, areas: [] };
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return { ok: false, reason: 'bewrightProtectedAreas must be a JSON array of boxes' };
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: 'bewrightProtectedAreas must be an array of boxes' };
  if (parsed.length > 64) return { ok: false, reason: 'bewrightProtectedAreas exceeds 64 boxes' };
  const areas: AddonBox[] = [];
  for (let index = 0; index < parsed.length; index++) {
    const box = parseBox(parsed[index]);
    if (!box) return { ok: false, reason: `bewrightProtectedAreas[${index}] must be a nonempty half-open box` };
    areas.push(box);
  }
  return { ok: true, areas };
}

const PLAN_BUDGET_KEYS = new Set(['blocksPerTick', 'callsPerTick', 'stepsPerTick']);

function normalizePlanBudget(
  value: unknown,
  fallback: AddonPlanBudget,
  label: string,
): AddonPlanBudget {
  if (value === undefined) return fallback;
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      throw new Error(`${label} must be a JSON object`);
    }
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} must be an object`);
  const result: { blocksPerTick: number; callsPerTick: number; stepsPerTick: number } = {
    blocksPerTick: fallback.blocksPerTick,
    callsPerTick: fallback.callsPerTick,
    stepsPerTick: fallback.stepsPerTick,
  };
  for (const [key, raw] of Object.entries(parsed)) {
    if (!PLAN_BUDGET_KEYS.has(key)) throw new Error(`${label} has unknown key: ${key}`);
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
      throw new Error(`${label}.${key} must be a positive safe integer`);
    const cap = ADDON_PLAN_BUDGET_CAPS[key as keyof typeof ADDON_PLAN_BUDGET_CAPS];
    result[key as keyof typeof result] = Math.min(raw, cap);
  }
  return Object.freeze(result);
}

const INSTANCE_LIMIT_KEYS = new Set([
  'maxReadsPerTick',
  'maxWritesPerTick',
  'maxWriteCallsPerTick',
  'maxClearCellsPerTick',
]);

function normalizeInstanceLimits(
  value: unknown,
  fallback: OperationLimits,
  label: string,
): OperationLimits {
  if (value === undefined) return fallback;
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      throw new Error(`${label} must be a JSON object`);
    }
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} must be an object`);
  const result: {
    maxReadsPerTick: number;
    maxWritesPerTick: number;
    maxWriteCallsPerTick: number;
    maxClearCellsPerTick: number;
  } = {
    maxReadsPerTick: fallback.maxReadsPerTick,
    maxWritesPerTick: fallback.maxWritesPerTick,
    maxWriteCallsPerTick: fallback.maxWriteCallsPerTick,
    maxClearCellsPerTick: fallback.maxClearCellsPerTick ?? 32_768,
  };
  for (const [key, raw] of Object.entries(parsed)) {
    if (!INSTANCE_LIMIT_KEYS.has(key)) throw new Error(`${label} has unknown key: ${key}`);
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
      throw new Error(`${label}.${key} must be a positive safe integer`);
    const cap = ADDON_INSTANCE_LIMIT_CAPS[key as keyof typeof ADDON_INSTANCE_LIMIT_CAPS];
    result[key as keyof typeof result] = Math.min(raw, cap);
  }
  return Object.freeze(result);
}

function resolveConfig(raw: AddonRawConfig | undefined): { ok: true; config: AddonConfig } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'server-admin variables/secrets are unavailable' };
  let blockPolicy: BlockPolicy;
  try {
    let policyInput = raw.blockPolicy;
    if (typeof policyInput === 'string') policyInput = JSON.parse(policyInput) as unknown;
    blockPolicy = createBlockPolicy(policyInput);
  } catch {
    return { ok: false, reason: 'invalid bewrightBlockPolicy variable' };
  }
  const instancePermissionsResult = resolveInstancePermissions(raw.instancePermissions);
  if (!instancePermissionsResult.ok) return { ok: false, reason: instancePermissionsResult.reason };
  const protectedAreasResult = resolveProtectedAreas(raw.protectedAreas);
  if (!protectedAreasResult.ok) return { ok: false, reason: protectedAreasResult.reason };
  let planLimits: AddonPlanBudget | undefined;
  if (raw.planLimits !== undefined) {
    try {
      planLimits = normalizePlanBudget(raw.planLimits, ADDON_PLAN_BUDGET, 'bewrightPlanLimits');
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  let planOrder: AddonPlanOrder | undefined;
  if (raw.planOrder !== undefined) {
    if (raw.planOrder !== 'layer' && raw.planOrder !== 'chunk')
      return { ok: false, reason: 'bewrightPlanOrder must be "layer" or "chunk"' };
    planOrder = raw.planOrder;
  }
  let planBatchMode: AddonPlanBatchMode | undefined;
  if (raw.planBatchMode !== undefined) {
    if (raw.planBatchMode !== 'boxes' && raw.planBatchMode !== 'hybrid')
      return { ok: false, reason: 'bewrightPlanBatchMode must be "boxes" or "hybrid"' };
    planBatchMode = raw.planBatchMode;
  }
  let instanceLimits: OperationLimits | undefined;
  if (raw.instanceLimits !== undefined) {
    try {
      instanceLimits = normalizeInstanceLimits(
        raw.instanceLimits,
        ADDON_INSTANCE_LIMITS,
        'bewrightInstanceLimits',
      );
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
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
  const verification = raw.verification === undefined ? 'full' : raw.verification;
  if (verification !== 'full' && verification !== 'auto' && verification !== 'sample' && verification !== 'none')
    return { ok: false, reason: 'invalid bewrightVerification variable' };
  return {
    ok: true,
    config: Object.freeze({
      url,
      bounds,
      verification,
      blockPolicy,
      instancePermissions: instancePermissionsResult.permissions,
      protectedAreas: protectedAreasResult.areas,
      ...(planLimits ? { planLimits } : {}),
      ...(planOrder ? { planOrder } : {}),
      ...(planBatchMode ? { planBatchMode } : {}),
      ...(instanceLimits ? { instanceLimits } : {}),
      token: token as string | SecretString,
    }),
  };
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
    maxPlanBatches: positive(options.maxPlanBatches, ADDON_DEFAULTS.maxPlanBatches),
    maxPlanBlocks: positive(options.maxPlanBlocks, ADDON_DEFAULTS.maxPlanBlocks),
    maxPlanVolume: positive(options.maxPlanVolume, ADDON_DEFAULTS.maxPlanVolume),
    maxPlanBytes: positive(options.maxPlanBytes, ADDON_DEFAULTS.maxPlanBytes),
    maxPlanBatchBytes: positive(options.maxPlanBatchBytes, ADDON_DEFAULTS.maxPlanBatchBytes),
    planUploadTicks: positive(options.planUploadTicks, ADDON_DEFAULTS.planUploadTicks),
    planLimits: normalizePlanBudget(options.planLimits, ADDON_PLAN_BUDGET, 'planLimits'),
    planOrder:
      options.planOrder === undefined
        ? ADDON_PLAN_ORDER
        : options.planOrder === 'layer' || options.planOrder === 'chunk'
          ? options.planOrder
          : (() => {
              throw new Error('planOrder must be "layer" or "chunk"');
            })(),
    planBatchMode:
      options.planBatchMode === undefined
        ? ADDON_PLAN_BATCH_MODE
        : options.planBatchMode === 'boxes' || options.planBatchMode === 'hybrid'
          ? options.planBatchMode
          : (() => {
              throw new Error('planBatchMode must be "boxes" or "hybrid"');
            })(),
    ...(options.instanceStore ? { instanceStore: options.instanceStore } : {}),
    instanceLimits: normalizeInstanceLimits(
      options.instanceLimits,
      ADDON_INSTANCE_LIMITS,
      'instanceLimits',
    ),
    ...(options.maxSnapshotCells !== undefined
      ? { maxSnapshotCells: positive(options.maxSnapshotCells, 100_000) }
      : {}),
    ...(options.maxClearCells !== undefined
      ? { maxClearCells: positive(options.maxClearCells, 2_000_000) }
      : {}),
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
  const hooks = options.hooks;
  if (hooks !== undefined && (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)))
    throw new Error('hooks must be an object when provided');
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
  let instanceManager: InstanceManager | undefined;
  const operations = new Map<string, OperationRecord>();
  let operationCounter = 0;
  // Cache the expensive manager summaries (which serialize records for
  // storage/recordBytes) between controller mutations. Polls for jobs and
  // operations can repeat many times without any instance change.
  const instanceSummaryCache = new Map<string, InstanceSummary | undefined>();
  let instanceListCache: readonly InstanceSummary[] | undefined;
  let storeCounters: InstanceStoreCounters = createStoreCounters();
  let storeByteLength: ((value: string) => number) | undefined;

  function invalidateInstanceSummaryCache(): void {
    instanceSummaryCache.clear();
    instanceListCache = undefined;
  }

  function getInstanceSummary(id: string): InstanceSummary | undefined {
    if (instanceSummaryCache.has(id)) return instanceSummaryCache.get(id);
    if (!instanceManager) return undefined;
    // A cache miss may prune expired terminal summaries inside the manager;
    // drop cached peers first so no evicted summary survives in this layer.
    instanceSummaryCache.clear();
    instanceListCache = undefined;
    const summary = instanceManager.getInstance(id);
    instanceSummaryCache.set(id, summary);
    return summary;
  }

  function listInstanceSummaries(): readonly InstanceSummary[] {
    if (instanceListCache !== undefined) return instanceListCache;
    if (!instanceManager) return [];
    instanceSummaryCache.clear();
    const list = instanceManager.listInstances();
    instanceListCache = list;
    for (const summary of list) instanceSummaryCache.set(summary.id, summary);
    return list;
  }

  function snapshotStoreCounters(): InstanceStoreCounters {
    return { ...storeCounters };
  }

  function storeCounterDelta(
    before: InstanceStoreCounters,
  ): Pick<InstanceStoreCounters, 'setCalls' | 'removeCalls' | 'setBytes' | 'removeBytes'> {
    return {
      setCalls: storeCounters.setCalls - before.setCalls,
      removeCalls: storeCounters.removeCalls - before.removeCalls,
      setBytes: storeCounters.setBytes - before.setBytes,
      removeBytes: storeCounters.removeBytes - before.removeBytes,
    };
  }

  function wrapInstancePropertyStore(base: InstancePropertyStore): InstancePropertyStore {
    const byteLength = (value: string): number => {
      if (storeByteLength) return storeByteLength(value);
      return utf8ByteLength(value);
    };
    storeByteLength = base.byteLength ? (value) => base.byteLength!(value) : undefined;
    return {
      get(key) {
        storeCounters.getCalls++;
        return base.get(key);
      },
      set(key, value) {
        storeCounters.setCalls++;
        storeCounters.setBytes += byteLength(key) + byteLength(value);
        base.set(key, value);
      },
      remove(key) {
        storeCounters.removeCalls++;
        storeCounters.removeBytes += byteLength(key);
        base.remove(key);
      },
      listKeys(prefix) {
        storeCounters.listCalls++;
        return base.listKeys(prefix);
      },
      ...(base.totalBytes
        ? {
            totalBytes: () => {
              storeCounters.totalBytesCalls++;
              return base.totalBytes!();
            },
          }
        : {}),
      ...(base.byteLength
        ? {
            byteLength: (value: string) => base.byteLength!(value),
          }
        : {}),
    };
  }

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

  function boxesOverlap(a: AddonBox, b: AddonBox): boolean {
    for (let axis = 0; axis < 3; axis++) {
      if (a.max[axis]! <= b.min[axis]! || b.max[axis]! <= a.min[axis]!) return false;
    }
    return true;
  }

  function summaryToBox(summary: InstanceSummary): AddonBox {
    const source = summary.bounds as { min: number[]; max: number[] } | null;
    if (source) {
      return {
        min: [source.min[0]!, source.min[1]!, source.min[2]!],
        max: [source.max[0]!, source.max[1]!, source.max[2]!],
      };
    }
    return {
      min: [summary.origin[0], summary.origin[1], summary.origin[2]],
      max: [
        summary.origin[0] + summary.size[0],
        summary.origin[1] + summary.size[1],
        summary.origin[2] + summary.size[2],
      ],
    };
  }

  function wrapInstanceWorld(base: InstanceWorldHost, currentConfig: AddonConfig): InstanceWorldHost {
    return {
      readBlock(location, options) {
        return base.readBlock(location, options);
      },
      writeBox(box, state) {
        base.writeBox(box, state);
      },
      validateState(state) {
        const decision = currentConfig.blockPolicy.check(state.name, state.states ?? {});
        if (!decision.ok) throw instanceError('FORBIDDEN', decision.reason);
        base.validateState?.(state);
      },
      ...(base.resolveState
        ? { resolveState: (state: AddonBlockState) => base.resolveState!(state) }
        : {}),
    };
  }

  function initializeInstanceManager(currentConfig: AddonConfig): InstanceManager | undefined {
    invalidateInstanceSummaryCache();
    if (!host.instanceHost) return undefined;
    const base = host.instanceHost;
    storeCounters = createStoreCounters();
    const wrappedKv = wrapInstancePropertyStore(base.kv);
    const heightRange = host.getOverworld().heightRange;
    const managerHost: InstanceManagerHost = {
      kv: wrappedKv,
      world: wrapInstanceWorld(base.world, currentConfig),
      schedule: host.schedule,
      currentTick: host.currentTick,
      ...(base.now ? { now: base.now } : {}),
      ...(host.log ? { log: (level: 'info' | 'warn' | 'error', message: string) => host.log!(level, message) } : {}),
    };
    return createInstanceManager(managerHost, {
      allowedBounds: {
        min: [currentConfig.bounds.min[0], currentConfig.bounds.min[1], currentConfig.bounds.min[2]],
        max: [currentConfig.bounds.max[0], currentConfig.bounds.max[1], currentConfig.bounds.max[2]],
      },
      dimension: 'overworld',
      heightRange: { min: heightRange.min, max: heightRange.max },
      protectedAreas: currentConfig.protectedAreas.map((box) => ({
        min: [box.min[0], box.min[1], box.min[2]] as [number, number, number],
        max: [box.max[0], box.max[1], box.max[2]] as [number, number, number],
      })),
      permissions: currentConfig.instancePermissions,
      ...(opts.instanceStore ? { store: opts.instanceStore } : {}),
      limits: currentConfig.instanceLimits ?? opts.instanceLimits,
      ...(opts.maxSnapshotCells !== undefined ? { maxSnapshotCells: opts.maxSnapshotCells } : {}),
      ...(opts.maxClearCells !== undefined ? { maxClearCells: opts.maxClearCells } : {}),
      requirePriorBaseline: true,
      maxMetadataBytes: 16384,
      maxTerminalRecords: opts.maxHistoryJobs,
      terminalRetentionTicks: opts.dedupTicks,
    });
  }

  function requireInstanceManager(): InstanceManager {
    if (!instanceManager) fail('FORBIDDEN', 'Instance store is not configured on this Addon host');
    return instanceManager;
  }

  function acquireLeaseForBox(box: AddonBox): AddonAreaLease {
    if (!host.acquireAreaLease) {
      return { ready: Promise.resolve(), release() {} };
    }
    return host.acquireAreaLease(host.getOverworld(), box);
  }

  function pruneOperations(): void {
    const now = host.currentTick();
    for (const [id, op] of operations) {
      if (!op.settled || op.terminalTick === undefined) continue;
      if (now - op.terminalTick >= opts.dedupTicks) operations.delete(id);
    }
    const terminal = [...operations.values()]
      .filter((op) => op.settled && op.terminalTick !== undefined)
      .sort((a, b) => a.terminalTick! - b.terminalTick! || a.createdAtTick - b.createdAtTick);
    while (terminal.length > opts.maxHistoryJobs) {
      const oldest = terminal.shift()!;
      operations.delete(oldest.id);
    }
  }

  function operationPhase(op: OperationRecord): string {
    if (op.settled) return op.phase;
    if (op.inner) {
      const phase = op.inner.progress.phase;
      if (phase === 'pending') return 'validating';
      if (phase === 'running') return 'writing';
      if (phase === 'done' || phase === 'failed' || phase === 'cancelled') return phase;
    }
    return 'validating';
  }

  function describeOperation(op: OperationRecord): Record<string, unknown> {
    const innerProgress = op.inner?.progress;
    const phase = operationPhase(op);
    const progress: AddonOperationProgress = {
      kind: op.kind,
      phase,
      processedCells: innerProgress?.processedCells ?? op.progress.processedCells,
      totalCells: innerProgress?.totalCells ?? op.progress.totalCells,
      writtenCells: innerProgress?.writtenCells ?? op.progress.writtenCells,
      skippedCells: innerProgress?.skippedCells ?? op.progress.skippedCells,
      ticks: innerProgress?.ticks ?? op.progress.ticks,
    };
    const base: Record<string, unknown> = {
      id: op.id,
      kind: op.kind,
      ...(op.instanceId !== undefined ? { instanceId: op.instanceId } : {}),
      ...(op.box !== undefined ? { box: op.box } : {}),
      phase,
      progress,
    };
    if (op.terminal?.kind === 'success') {
      base.result = op.terminal.result;
      if (op.instanceId && instanceManager) {
        const summary = getInstanceSummary(op.instanceId);
        if (summary) base.instance = summary;
      }
    } else if (op.terminal?.kind === 'failure') {
      base.reason = op.terminal.reason;
      base.error = {
        code: op.terminal.code,
        message: op.terminal.reason,
        ...(op.terminal.partial !== undefined ? { partial: op.terminal.partial } : {}),
      };
      if (op.instanceId && instanceManager) {
        const summary = getInstanceSummary(op.instanceId);
        if (summary) base.instance = summary;
      }
    } else if (op.instanceId && instanceManager) {
      const summary = getInstanceSummary(op.instanceId);
      if (summary) base.instance = summary;
    }
    return base;
  }

  function settleOperation(op: OperationRecord, terminal: AddonOperationTerminal, cancelled = false): void {
    if (op.settled) return;
    op.settled = true;
    op.terminalTick = host.currentTick();
    op.terminal = terminal;
    invalidateInstanceSummaryCache();
    if (terminal.kind === 'success') op.phase = 'done';
    else if (cancelled || terminal.code === 'CANCELLED') op.phase = 'cancelled';
    else op.phase = 'failed';
    if (op.inner) {
      const p = op.inner.progress;
      op.progress = {
        ...op.progress,
        phase: op.phase,
        processedCells: p.processedCells,
        totalCells: p.totalCells,
        writtenCells: p.writtenCells,
        skippedCells: p.skippedCells,
        ticks: p.ticks,
      };
    } else {
      op.progress = { ...op.progress, phase: op.phase };
    }
    const lease = op.lease;
    op.lease = undefined;
    if (lease) {
      try {
        lease.release();
      } catch {
        // Best-effort release.
      }
    }
    op.resolveDone();
    pruneOperations();
  }

  function cancelOperationRecord(op: OperationRecord): void {
    if (op.settled) return;
    op.cancelled = true;
    if (op.inner) {
      try {
        op.inner.cancel();
      } catch (error) {
        settleOperation(
          op,
          { kind: 'failure', code: 'CANCELLED', reason: 'Operation cancelled' },
          true,
        );
      }
      return;
    }
    const lease = op.lease;
    op.lease = undefined;
    if (lease) {
      try {
        lease.cancel?.({ code: 'CANCELLED', reason: 'Operation cancelled' });
      } catch {
        // ignore
      }
      try {
        lease.release();
      } catch {
        // ignore
      }
    }
    settleOperation(
      op,
      { kind: 'failure', code: 'CANCELLED', reason: 'Operation cancelled' },
      true,
    );
  }

  function replayRequestedOperation(
    requestedId: unknown,
    kind: AddonOperationKind,
    instanceId: string | undefined,
    signature: string,
  ): OperationRecord | undefined {
    if (requestedId === undefined) return undefined;
    const id = validateId(requestedId, opts.maxIdLength);
    const existing = operations.get(id);
    if (!existing) return undefined;
    if (
      existing.kind === kind &&
      existing.instanceId === instanceId &&
      existing.signature === signature
    )
      return existing;
    fail('CONFLICT', `Operation id already exists with a different request: ${id}`);
  }

  function createOperationRecord(
    kind: AddonOperationKind,
    instanceId: string | undefined,
    totalCells: number,
    requestedId: unknown,
    extra: Readonly<{ box?: AddonBox; signature?: string }> = {},
  ): OperationRecord {
    let id: string;
    if (requestedId !== undefined) {
      id = validateId(requestedId, opts.maxIdLength);
      if (operations.has(id)) fail('CONFLICT', `Operation id already exists: ${id}`);
    } else {
      do {
        id = `op-${++operationCounter}`;
      } while (operations.has(id));
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const record: OperationRecord = {
      id,
      kind,
      ...(instanceId !== undefined ? { instanceId } : {}),
      ...(extra.box !== undefined ? { box: extra.box } : {}),
      ...(extra.signature !== undefined ? { signature: extra.signature } : {}),
      createdAtTick: host.currentTick(),
      settled: false,
      cancelled: false,
      phase: 'validating',
      progress: {
        kind,
        phase: 'validating',
        processedCells: 0,
        totalCells,
        writtenCells: 0,
        skippedCells: 0,
        ticks: 0,
      },
      done,
      resolveDone,
    };
    operations.set(id, record);
    return record;
  }

  function startOperationWithLease(
    op: OperationRecord,
    lease: AddonAreaLease,
    start: () => InstanceOperation<ModifyOperationResult | ClearOperationResult | ForceClearResult>,
  ): void {
    op.lease = lease;
    void (async () => {
      try {
        await lease.ready;
        if (op.settled || op.cancelled) return;
        const inner = start();
        invalidateInstanceSummaryCache();
        op.inner = inner;
        if (op.cancelled) {
          try {
            inner.cancel();
          } catch {
            // ignore
          }
          return;
        }
        void inner.done.then(
          (result) => {
            settleOperation(op, { kind: 'success', result });
          },
          (error: unknown) => {
            const failure = normalizeJobError(error);
            const partial = (error as { partial?: unknown } | undefined)?.partial;
            settleOperation(
              op,
              {
                kind: 'failure',
                code: failure.code,
                reason: failure.reason,
                ...(partial !== undefined ? { partial } : {}),
              },
              failure.code === 'CANCELLED',
            );
          },
        );
      } catch (error) {
        invalidateInstanceSummaryCache();
        const failure = normalizeJobError(error);
        const partial = (error as { partial?: unknown } | undefined)?.partial;
        settleOperation(
          op,
          {
            kind: 'failure',
            code: failure.code,
            reason: failure.reason,
            ...(partial !== undefined ? { partial } : {}),
          },
          failure.code === 'CANCELLED' || op.cancelled,
        );
      }
    })();
  }

  function hasActiveOperationForInstance(id: string): boolean {
    for (const op of operations.values()) {
      if (!op.settled && op.instanceId === id) return true;
    }
    return false;
  }

  function activeJobOverlapsBox(box: AddonBox): boolean {
    for (const record of jobs.values()) {
      if (!isActive(record)) continue;
      const context = recordContext(record);
      if (context && boxesOverlap(context.worldBounds, box)) return true;
    }
    return false;
  }

  function activeOperationOverlapsBox(box: AddonBox): boolean {
    for (const op of operations.values()) {
      if (op.settled || !op.box) continue;
      if (boxesOverlap(op.box, box)) return true;
    }
    return false;
  }

  function cloneAddonBox(box: AddonBox): AddonBox {
    return {
      min: [box.min[0], box.min[1], box.min[2]],
      max: [box.max[0], box.max[1], box.max[2]],
    };
  }

  function mutableBox(box: AddonBox): {
    min: [number, number, number];
    max: [number, number, number];
  } {
    return {
      min: [box.min[0], box.min[1], box.min[2]],
      max: [box.max[0], box.max[1], box.max[2]],
    };
  }

  function boxSignature(box: AddonBox): string {
    return `${box.min[0]},${box.min[1]},${box.min[2]}..${box.max[0]},${box.max[1]},${box.max[2]}`;
  }

  function stateSignature(state: AddonBlockState): string {
    const entries = Object.keys(state.states)
      .sort()
      .map((key) => `${key}=${String(state.states[key])}`);
    return `${state.name}|${entries.join(',')}`;
  }

  function parseBlockStateInput(value: unknown, label: string): AddonBlockState {
    if (!isPlainObject(value)) fail('INVALID', `${label} must be a block state object`);
    for (const key of Object.keys(value)) {
      if (key !== 'name' && key !== 'states') fail('INVALID', `Unknown ${label} field: ${key}`);
    }
    if (typeof value.name !== 'string' || value.name.length === 0)
      fail('INVALID', `${label}.name must be a non-empty string`);
    const rawStates = value.states === undefined ? {} : value.states;
    if (!isPlainObject(rawStates)) fail('INVALID', `${label}.states must be an object`);
    const states: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(rawStates).sort()) {
      const stateValue = rawStates[key];
      if (
        typeof stateValue !== 'string' &&
        typeof stateValue !== 'boolean' &&
        (typeof stateValue !== 'number' || !Number.isFinite(stateValue))
      )
        fail('INVALID', `${label}.states.${key} must be a string, number or boolean`);
      states[key] = stateValue as string | number | boolean;
    }
    return { name: value.name, states };
  }

  function resolveCheckedWriteState(
    state: AddonBlockState,
    currentConfig: AddonConfig,
    label: string,
  ): AddonBlockState {
    const decision = currentConfig.blockPolicy.check(state.name, state.states);
    if (!decision.ok) fail('FORBIDDEN', `${label} is not allowed: ${decision.reason}`);
    if (host.resolveBlockState) {
      try {
        const resolved = host.resolveBlockState(state);
        if (!resolved || resolved.name !== state.name)
          throw new Error(`Block state ${state.name} resolved to a different block`);
        return resolved;
      } catch (error) {
        fail('INVALID', `Failed to resolve ${label} ${state.name}: ${safeErrorText(error)}`);
      }
    }
    return state;
  }

  function handleInstances(params: unknown): unknown {
    if (!isPlainObject(params) || Object.keys(params).length !== 0)
      fail('INVALID', 'instances params must be {}');
    requireInstanceManager();
    return { instances: listInstanceSummaries() };
  }

  function handleInstance(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'instance params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'id') fail('INVALID', `Unknown instance parameter: ${key}`);
    }
    const id = validateId(params.id, opts.maxIdLength);
    requireInstanceManager();
    const summary = getInstanceSummary(id);
    if (!summary) fail('NOT_FOUND', `Unknown instance id: ${id}`);
    return { instance: summary };
  }

  function handleDemolish(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'demolish params must be an object');
    for (const key of Object.keys(params)) {
      if (
        key !== 'id' &&
        key !== 'replacement' &&
        key !== 'operationId' &&
        key !== 'forceClear' &&
        key !== 'confirm'
      )
        fail('INVALID', `Unknown demolish parameter: ${key}`);
    }
    if (params.forceClear !== undefined && typeof params.forceClear !== 'boolean')
      fail('INVALID', 'demolish.forceClear must be a boolean');
    if (params.confirm !== undefined && typeof params.confirm !== 'boolean')
      fail('INVALID', 'demolish.confirm must be a boolean');
    const forceClear = params.forceClear === true;
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');
    if (forceClear) {
      if (!currentConfig.instancePermissions.clear)
        fail('FORBIDDEN', 'Permission denied: clear');
    } else if (!currentConfig.instancePermissions.demolish) {
      fail('FORBIDDEN', 'Permission denied: demolish');
    }
    const manager = requireInstanceManager();
    const id = validateId(params.id, opts.maxIdLength);
    if (forceClear) {
      if (params.replacement !== undefined)
        fail('INVALID', 'force-clear cannot be combined with replacement');
      if (params.confirm !== true)
        fail('INVALID', 'force-clear requires explicit confirm: true');
      const signature = `force-clear:${id}`;
      const replay = replayRequestedOperation(params.operationId, 'force-clear', id, signature);
      if (replay) return describeOperation(replay);
      const summary = getInstanceSummary(id);
      if (!summary) fail('NOT_FOUND', `Unknown instance id: ${id}`);
      if (summary.status === 'building') fail('CONFLICT', `Instance build is still active: ${id}`);
      if (summary.recorded.cells === 0 && summary.status !== 'demolished')
        fail('CONFLICT', `Instance has no recorded cells to force-clear: ${id}`);
      if (hasActiveOperationForInstance(id))
        fail('BUSY', `Instance already has an active operation: ${id}`);
      const leaseBox = summaryToBox(summary);
      if (!boxInside(leaseBox, currentConfig.bounds))
        fail('FORBIDDEN', 'force-clear range is outside configured bewrightBounds');
      const heightRange = host.getOverworld().heightRange;
      if (leaseBox.min[1] < heightRange.min || leaseBox.max[1] > heightRange.max)
        fail('FORBIDDEN', 'force-clear range is outside dimension heightRange');
      for (const area of currentConfig.protectedAreas) {
        if (boxesOverlap(leaseBox, area))
          fail('FORBIDDEN', 'force-clear range intersects a protected area');
      }
      const volume = boxVolume(leaseBox);
      if (volume === undefined) fail('INVALID', 'force-clear.box volume overflows safe integers');
      const maxClearCells = opts.maxClearCells ?? 2_000_000;
      if (volume > maxClearCells)
        fail('INVALID', `Force-clear range exceeds maxClearCells (${maxClearCells})`);
      if (activeJobOverlapsBox(leaseBox))
        fail('CONFLICT', 'force-clear range overlaps an active build job');
      if (activeOperationOverlapsBox(leaseBox))
        fail('CONFLICT', 'force-clear range overlaps an active instance operation');
      const box = mutableBox(leaseBox);
      const conflicts = manager.findOverlappingInstanceIds(box, id);
      if (conflicts.length > 0)
        fail('CONFLICT', `Force-clear range overlaps other instance(s): ${conflicts.join(', ')}`);
      let lease: AddonAreaLease;
      try {
        lease = acquireLeaseForBox(box);
      } catch (error) {
        throw toRequestError(error);
      }
      const op = createOperationRecord('force-clear', id, volume, params.operationId, {
        box,
        signature,
      });
      startOperationWithLease(op, lease, () =>
        manager.forceClear(id, {
          authorizationContext: { source: 'addon-http', forceClear: true },
        }),
      );
      return describeOperation(op);
    }
    if (params.confirm !== undefined)
      fail('INVALID', 'confirm is only valid with forceClear: true');
    const replacement = resolveCheckedWriteState(
      params.replacement === undefined
        ? { name: 'minecraft:air', states: {} }
        : parseBlockStateInput(params.replacement, 'demolish.replacement'),
      currentConfig,
      'demolish replacement',
    );
    const signature = `demolish:${id}:${stateSignature(replacement)}`;
    const replay = replayRequestedOperation(params.operationId, 'demolish', id, signature);
    if (replay) return describeOperation(replay);
    const summary = getInstanceSummary(id);
    if (!summary) fail('NOT_FOUND', `Unknown instance id: ${id}`);
    if (summary.status === 'building') fail('CONFLICT', `Instance build is still active: ${id}`);
    if (summary.recorded.cells === 0)
      fail('CONFLICT', `Instance has no recorded cells to demolish: ${id}`);
    if (hasActiveOperationForInstance(id))
      fail('BUSY', `Instance already has an active operation: ${id}`);
    const leaseBox = summaryToBox(summary);
    let lease: AddonAreaLease;
    try {
      lease = acquireLeaseForBox(leaseBox);
    } catch (error) {
      throw toRequestError(error);
    }
    const box = cloneAddonBox(leaseBox);
    const op = createOperationRecord('demolish', id, summary.recorded.cells, params.operationId, {
      box,
      signature,
    });
    startOperationWithLease(op, lease, () =>
      manager.demolish(id, {
        replacement,
        authorizationContext: { source: 'addon-http' },
      }),
    );
    return describeOperation(op);
  }

  function handleRestore(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'restore params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'id' && key !== 'operationId')
        fail('INVALID', `Unknown restore parameter: ${key}`);
    }
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');
    if (!currentConfig.instancePermissions.restore)
      fail('FORBIDDEN', 'Permission denied: restore');
    const manager = requireInstanceManager();
    const id = validateId(params.id, opts.maxIdLength);
    const signature = `restore:${id}`;
    const replay = replayRequestedOperation(params.operationId, 'restore', id, signature);
    if (replay) return describeOperation(replay);
    const summary = getInstanceSummary(id);
    if (!summary) fail('NOT_FOUND', `Unknown instance id: ${id}`);
    if (summary.status === 'building') fail('CONFLICT', `Instance build is still active: ${id}`);
    if (summary.recorded.cells === 0)
      fail('CONFLICT', `Instance has no recorded cells to restore: ${id}`);
    if (!summary.snapshot.requested || summary.snapshot.state !== 'complete')
      fail(
        'INVALID',
        `Instance has no complete full snapshot; restore refused: ${id}` +
          (summary.snapshot.reason ? ` (${summary.snapshot.reason})` : ''),
      );
    if ((summary.snapshot.unsupportedCells ?? 0) > 0)
      fail('INVALID', `Snapshot contains unsupported cells; restore refused: ${id}`);
    if (hasActiveOperationForInstance(id))
      fail('BUSY', `Instance already has an active operation: ${id}`);
    const leaseBox = summaryToBox(summary);
    let lease: AddonAreaLease;
    try {
      lease = acquireLeaseForBox(leaseBox);
    } catch (error) {
      throw toRequestError(error);
    }
    const box = cloneAddonBox(leaseBox);
    const op = createOperationRecord('restore', id, summary.recorded.cells, params.operationId, {
      box,
      signature,
    });
    startOperationWithLease(op, lease, () =>
      manager.restore(id, { authorizationContext: { source: 'addon-http' } }),
    );
    return describeOperation(op);
  }

  function handleClear(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'clear params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'box' && key !== 'confirm' && key !== 'operationId')
        fail('INVALID', `Unknown clear parameter: ${key}`);
    }
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');
    if (!currentConfig.instancePermissions.clear)
      fail('FORBIDDEN', 'Permission denied: clear');
    if (params.confirm !== true) fail('INVALID', 'clear requires explicit confirm: true');
    const manager = requireInstanceManager();
    if (!isPlainObject(params.box)) fail('INVALID', 'clear.box must be an object {min,max}');
    for (const key of Object.keys(params.box)) {
      if (key !== 'min' && key !== 'max') fail('INVALID', `Unknown clear.box field: ${key}`);
    }
    const box = parseBox(params.box);
    if (!box) fail('INVALID', 'clear.box must be a nonempty half-open box of safe integers');
    const signature = `clear:${boxSignature(box)}`;
    const replay = replayRequestedOperation(params.operationId, 'clear', undefined, signature);
    if (replay) return describeOperation(replay);
    if (!boxInside(box, currentConfig.bounds))
      fail('FORBIDDEN', 'clear range is outside configured bewrightBounds');
    const heightRange = host.getOverworld().heightRange;
    if (box.min[1] < heightRange.min || box.max[1] > heightRange.max)
      fail('FORBIDDEN', 'clear range is outside dimension heightRange');
    for (const area of currentConfig.protectedAreas) {
      if (boxesOverlap(box, area)) fail('FORBIDDEN', 'clear range intersects a protected area');
    }
    resolveCheckedWriteState({ name: 'minecraft:air', states: {} }, currentConfig, 'clear target state');
    if (activeJobOverlapsBox(box))
      fail('CONFLICT', 'clear range overlaps an active build job');
    if (activeOperationOverlapsBox(box))
      fail('CONFLICT', 'clear range overlaps an active instance operation');
    const conflicts = manager.findOverlappingInstanceIds(mutableBox(box));
    if (conflicts.length > 0)
      fail('CONFLICT', `clear range overlaps existing instance(s): ${conflicts.join(', ')}`);
    const volume = boxVolume(box);
    if (volume === undefined) fail('INVALID', 'clear.box volume overflows safe integers');
    const maxClearCells = opts.maxClearCells ?? 2_000_000;
    if (volume > maxClearCells)
      fail('INVALID', `Clear range exceeds maxClearCells (${maxClearCells})`);
    const clonedBox = cloneAddonBox(box);
    let lease: AddonAreaLease;
    try {
      lease = acquireLeaseForBox(clonedBox);
    } catch (error) {
      throw toRequestError(error);
    }
    const op = createOperationRecord('clear', undefined, volume, params.operationId, {
      box: clonedBox,
      signature,
    });
    startOperationWithLease(op, lease, () =>
      manager.clear({
        box: {
          min: [clonedBox.min[0], clonedBox.min[1], clonedBox.min[2]],
          max: [clonedBox.max[0], clonedBox.max[1], clonedBox.max[2]],
        },
        authorizationContext: { source: 'addon-http' },
      }),
    );
    return describeOperation(op);
  }

  function validateOperationParams(params: unknown, method: 'operation' | 'cancelOperation'): string {
    if (!isPlainObject(params)) fail('INVALID', `${method} params must be an object`);
    for (const key of Object.keys(params)) {
      if (key !== 'id') fail('INVALID', `Unknown ${method} parameter: ${key}`);
    }
    return validateId(params.id, opts.maxIdLength);
  }

  function handleOperation(params: unknown): unknown {
    const id = validateOperationParams(params, 'operation');
    pruneOperations();
    const op = operations.get(id);
    if (!op) fail('NOT_FOUND', `Unknown operation id: ${id}`);
    return describeOperation(op);
  }

  function handleCancelOperation(params: unknown): unknown | Promise<unknown> {
    const id = validateOperationParams(params, 'cancelOperation');
    pruneOperations();
    const op = operations.get(id);
    if (!op) fail('NOT_FOUND', `Unknown operation id: ${id}`);
    if (!op.settled) cancelOperationRecord(op);
    return op.done.then(() => describeOperation(op));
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
    if (record.kind === 'plan') {
      const upload = record.planJob?.upload;
      if (upload) {
        base.planDigest = upload.manifest.planDigest;
        base.upload = {
          totalBatches: upload.manifest.batches.length,
          receivedBatches: upload.received,
          cachedBytes: upload.cachedBytes,
        };
        if (upload.stage) base.stage = upload.stage;
        base.snapshotRequested = upload.options.snapshot;
        if (upload.timings) base.timings = { ...upload.timings };
        if (upload.instanceSession && instanceManager) {
          try {
            const summary = getInstanceSummary(record.id);
            if (summary) base.instance = summary;
          } catch {
            // Ignore summary lookup failures while describing a job.
          }
        }
      }
    }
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

  function recordContext(record: JobRecord): AddonWriteContext | undefined {
    return record.lifecycleContext ?? record.planJob?.upload.context;
  }

  function reportHookError(stage: string, error: unknown): void {
    report('warn', `${stage} hook failed: ${safeLogError(error)}`);
  }

  function attachJobObserver(record: JobRecord): void {
    const observe = (callback: () => void): void => {
      try {
        callback();
      } catch (error) {
        report('warn', `Job completion handling failed: ${safeLogError(error)}`);
      }
    };
    const notifyTerminal = (
      outcome: AddonTerminalRecord['outcome'],
      details: { result?: BuildResult; error?: JobFailure },
    ): void => {
      if (!hooks?.onTerminal) return;
      try {
        hooks.onTerminal({
          taskId: record.id,
          kind: record.kind,
          outcome,
          ...(details.result ? { result: details.result } : {}),
          ...(details.error ? { error: details.error } : {}),
          ...(recordContext(record) ? { context: recordContext(record) } : {}),
        });
      } catch (error) {
        reportHookError('Terminal', error);
      }
    };
    void record.job.done.then(
      (result) => {
        observe(() => {
          if (record.terminal) return;
          record.terminal = { kind: 'success', result };
          record.terminalTick = host.currentTick();
          pruneHistory();
          notifyTerminal('done', { result });
        });
      },
      (error: unknown) => {
        observe(() => {
          if (record.terminal) return;
          const failure = normalizeJobError(error);
          record.terminal = { kind: 'failure', error: failure };
          record.terminalTick = host.currentTick();
          pruneHistory();
          notifyTerminal(failure.code === 'CANCELLED' ? 'cancelled' : 'failed', { error: failure });
        });
      },
    );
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
      const decision = currentConfig.blockPolicy.checkName(block);
      if (!decision.ok) fail('FORBIDDEN', `Block is not allowed: ${block} (${decision.reason})`);
      if (host.resolveBlockState) {
        try {
          host.resolveBlockState({ name: block, states: {} });
        } catch (error) {
          fail('FORBIDDEN', `Block cannot be resolved: ${block} (${safeErrorText(error)})`);
        }
      }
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
    for (const area of currentConfig.protectedAreas) {
      if (boxesOverlap(worldBounds, area))
        fail('FORBIDDEN', 'build origin + program bounds intersects a protected area');
    }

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

    const context: AddonWriteContext = {
      taskId: id,
      kind: 'program',
      dimension: 'overworld',
      origin: { x: origin[0], y: origin[1], z: origin[2] },
      declaredBounds: {
        min: [definition.bounds.min[0], definition.bounds.min[1], definition.bounds.min[2]],
        max: [definition.bounds.max[0], definition.bounds.max[1], definition.bounds.max[2]],
      },
      worldBounds,
      verification: currentConfig.verification,
      blockPolicy: currentConfig.blockPolicy,
      source: { id: definition.id },
      params: sortedParams,
      states: [...usedBlocks].sort().map((name) => ({ name, states: {} })),
    };
    if (hooks?.beforeWrite) {
      try {
        hooks.beforeWrite(context);
      } catch (error) {
        throw failureAsRequestError(normalizeJobError(error));
      }
    }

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
        verification: currentConfig.verification,
        limits: { ...ADDON_BUILD_LIMITS },
        ...(hooks?.onBoxWritten
          ? {
              hooks: {
                onBoxWritten: (record: BuildWriteRecord) => {
                  hooks.onBoxWritten!({
                    taskId: id,
                    kind: 'program',
                    bounds: {
                      min: [record.bounds.min[0], record.bounds.min[1], record.bounds.min[2]],
                      max: [record.bounds.max[0], record.bounds.max[1], record.bounds.max[2]],
                    },
                    state: record.state,
                    blocks: record.blocks,
                    blocksWritten: record.blocksWritten,
                    fillCalls: record.fillCalls,
                    verification: record.verification,
                  });
                },
              },
            }
          : {}),
      }, worldBounds);
    } catch (error) {
      throw failureAsRequestError(normalizeJobError(error));
    }

    const record: JobRecord = {
      id,
      kind: 'program',
      signature,
      createdAtTick: host.currentTick(),
      job,
      lifecycleContext: context,
    };
    jobs.set(id, record);
    attachJobObserver(record);
    pruneHistory();
    return describeJob(record);
  }

  function validatePlanParams(params: unknown): { id: string; index: number; batch: unknown } {
    if (!isPlainObject(params)) fail('INVALID', 'planBatch params must be an object');
    for (const key of Object.keys(params)) {
      if (key !== 'id' && key !== 'index' && key !== 'batch')
        fail('INVALID', `Unknown planBatch parameter: ${key}`);
    }
    const id = validateId(params.id, opts.maxIdLength);
    if (!isSafeInteger(params.index) || params.index < 0)
      fail('INVALID', 'planBatch index must be a non-negative safe integer');
    if (!isPlainObject(params.batch)) fail('INVALID', 'planBatch batch must be an object');
    return { id, index: params.index, batch: params.batch };
  }

  function createPlanJob(
    id: string,
    manifest: BuildPlan,
    currentConfig: AddonConfig,
    requestOptions: PlanRequestOptions,
  ): PlanJobHandle {
    let resolveDone!: (value: BuildResult) => void;
    let rejectDone!: (reason: unknown) => void;
    const done = new Promise<BuildResult>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const totalBlocks = manifest.batches.reduce((sum, batch) => sum + batch.blocks, 0);
    const integrated = typeof host.startPlacement === 'function' && instanceManager !== undefined;
    const upload: PlanUploadState = {
      manifest,
      batches: new Map(),
      seenDigests: new Map(),
      received: 0,
      cachedBytes: 0,
      settled: false,
      progress: {
        phase: 'validating',
        blocksWritten: 0,
        totalBlocks,
        generationSteps: 0,
      },
      options: requestOptions,
      integrated,
      stage: 'uploading',
      timings: {
        startedAtMs: Date.now(),
        batchValidateMs: 0,
        admissionMs: 0,
        flushMs: 0,
        periodicFlushMs: 0,
        finalFlushMs: 0,
        flushCount: 0,
        flushRecords: [],
        maxBufferedCells: 0,
        hookMs: 0,
        hookCalls: 0,
        maxBlocksPerHookTick: 0,
        maxCallsPerHookTick: 0,
      },
    };
    const clearUploadTimer = (): void => {
      if (upload.timer === undefined) return;
      const timer = upload.timer;
      upload.timer = undefined;
      try {
        host.clearTimeout(timer);
      } catch {
        // Ignore timer cleanup failures during teardown.
      }
    };
    const clearBatches = (): void => {
      upload.batches.clear();
      upload.cachedBytes = 0;
    };
    const releasePlanLease = (cancelled = false): void => {
      const lease = upload.lease;
      upload.lease = undefined;
      if (!lease) return;
      if (cancelled) {
        try {
          lease.cancel?.({ code: 'CANCELLED', reason: 'Build cancelled while waiting for chunks' });
        } catch {
          // ignore
        }
      }
      try {
        lease.release();
      } catch {
        // Best-effort release.
      }
    };
    const settleReject = (error: unknown): void => {
      if (upload.settled) return;
      upload.settled = true;
      if (upload.timings) upload.timings.totalMs = Date.now() - upload.timings.startedAtMs;
      const code = isPlainObject(error) && typeof error.code === 'string' ? error.code : 'WRITE_FAILED';
      const phase = code === 'CANCELLED' ? 'cancelled' : 'failed';
      upload.progress = {
        ...(upload.inner?.progress ?? upload.progress),
        phase,
      };
      clearUploadTimer();
      clearBatches();
      rejectDone(error);
    };
    const settleResolve = (result: BuildResult): void => {
      if (upload.settled) return;
      upload.settled = true;
      if (upload.timings) upload.timings.totalMs = Date.now() - upload.timings.startedAtMs;
      upload.progress = {
        ...(upload.inner?.progress ?? upload.progress),
        phase: 'done',
      };
      clearUploadTimer();
      clearBatches();
      resolveDone(result);
    };
    const failUpload = (code: string, reason: string): void => {
      settleReject({ code, reason, phase: code === 'CANCELLED' ? 'cancelled' : 'failed' });
    };

    const buildContext = (): AddonWriteContext => {
      const states = new Map<string, AddonBlockState>();
      for (const entry of upload.batches.values()) {
        for (const palette of entry.batch.plan.palette) {
          const key = JSON.stringify([palette.name, Object.entries(palette.states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
          if (!states.has(key)) states.set(key, { name: palette.name, states: palette.states });
        }
      }
      const ordered = [...states.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return {
        taskId: id,
        kind: 'plan',
        dimension: 'overworld',
        origin: { x: manifest.origin[0], y: manifest.origin[1], z: manifest.origin[2] },
        declaredBounds: {
          min: [manifest.declaredBounds.min[0], manifest.declaredBounds.min[1], manifest.declaredBounds.min[2]],
          max: [manifest.declaredBounds.max[0], manifest.declaredBounds.max[1], manifest.declaredBounds.max[2]],
        },
        worldBounds: {
          min: [manifest.worldBounds.min[0], manifest.worldBounds.min[1], manifest.worldBounds.min[2]],
          max: [manifest.worldBounds.max[0], manifest.worldBounds.max[1], manifest.worldBounds.max[2]],
        },
        verification: effectiveVerification(manifest.verification, currentConfig.verification),
        blockPolicy: currentConfig.blockPolicy,
        plan: manifest,
        planDigest: manifest.planDigest,
        source: manifest.source,
        params: manifest.params,
        states: ordered,
        totalBlocks,
      };
    };

    upload.context = buildContext();

    const flushPendingWrites = (final = false): void => {
      const writes = upload.pendingWrites;
      if (!writes || writes.length === 0) return;
      const session = upload.instanceSession;
      if (!session || session.closed) {
        upload.pendingWrites = [];
        upload.pendingCells = 0;
        upload.pendingStartTick = undefined;
        return;
      }
      const index = upload.writeIndex ?? 0;
      const applied = upload.pendingApplied;
      const flushCells = upload.pendingCells ?? 0;
      const flushBoxes = writes.length;
      const flushStoreBefore = snapshotStoreCounters();
      const flushStartedAt = Date.now();
      let flushOk = true;
      try {
        session.recordBatch({
          index,
          writes,
          ...(applied ? { verification: { applied } } : {}),
        });
      } catch (error) {
        flushOk = false;
        throw error;
      } finally {
        invalidateInstanceSummaryCache();
        if (upload.timings) {
          const elapsed = Date.now() - flushStartedAt;
          const delta = storeCounterDelta(flushStoreBefore);
          upload.timings.flushMs += elapsed;
          if (final) upload.timings.finalFlushMs += elapsed;
          else upload.timings.periodicFlushMs += elapsed;
          upload.timings.flushCount++;
          upload.timings.flushRecords.push({
            index: upload.timings.flushRecords.length,
            kind: final ? 'final' : 'periodic',
            ms: elapsed,
            cells: flushCells,
            boxes: flushBoxes,
            propertySets: delta.setCalls,
            propertyRemoves: delta.removeCalls,
            propertySetBytes: delta.setBytes,
            propertyRemoveBytes: delta.removeBytes,
            ok: flushOk,
          });
        }
      }
      upload.writeIndex = index + 1;
      upload.pendingWrites = [];
      upload.pendingCells = 0;
      upload.pendingStartTick = undefined;
    };

    const schedulePendingFlush = (): void => {
      if (upload.flushScheduled || upload.settled) return;
      upload.flushScheduled = true;
      const scheduleNext = (): void => {
        try {
          host.schedule(() => {
            upload.flushScheduled = false;
            if (upload.settled) return;
            if (!upload.pendingWrites || upload.pendingWrites.length === 0) return;
            const now = host.currentTick();
            const cells = upload.pendingCells ?? 0;
            const started = upload.pendingStartTick ?? now;
            if (cells >= ADDON_PLAN_FLUSH.maxCells || now - started >= ADDON_PLAN_FLUSH.maxTicks) {
              try {
                flushPendingWrites();
              } catch (error) {
                upload.hookError = error;
                try {
                  upload.inner?.cancel();
                } catch {
                  // ignore
                }
                failIntegratedPlan(error);
              }
              return;
            }
            upload.flushScheduled = true;
            scheduleNext();
          });
        } catch (error) {
          upload.flushScheduled = false;
          upload.hookError = error;
          try {
            upload.inner?.cancel();
          } catch {
            // ignore
          }
          failIntegratedPlan(error);
        }
      };
      scheduleNext();
    };

    const failIntegratedPlan = (error: unknown, cancelled = false): void => {
      if (upload.settled) return;
      if (upload.timings && upload.writeStartedAtMs !== undefined)
        upload.timings.writeMs ??= Date.now() - upload.writeStartedAtMs;
      let failure = normalizeJobError(error);
      if (upload.hookError && failure.code === 'WRITE_FAILED') {
        const hookFailure = normalizeJobError(upload.hookError);
        failure = {
          ...hookFailure,
          ...(failure.stats ? { stats: failure.stats } : {}),
          ...(failure.phase ? { phase: failure.phase } : {}),
        };
      }
      if (cancelled || failure.code === 'CANCELLED') {
        failure = {
          ...failure,
          code: 'CANCELLED',
          reason: failure.reason || 'Build cancelled',
          phase: 'cancelled',
        };
      }
      try {
        flushPendingWrites(true);
      } catch (flushError) {
        report('warn', `Instance pending write flush failed: ${safeLogError(flushError)}`);
      }
      const session = upload.instanceSession;
      if (session && !session.closed) {
        try {
          if (failure.code === 'CANCELLED') {
            session.cancel(failure.reason);
          } else {
            const verification = failure.stats?.verification;
            session.fail({
              code: failure.code,
              reason: failure.reason,
              ...(failure.stats ? { stats: failure.stats } : {}),
              ...(verification
                ? {
                    verification: {
                      requested: verification.requested,
                      applied: verification.applied,
                      checkedCells: verification.checkedCells,
                      failedCells: verification.failedCells,
                    },
                  }
                : {}),
            });
          }
        } catch (bookkeepingError) {
          report('warn', `Instance failure bookkeeping failed: ${safeLogError(bookkeepingError)}`);
        }
      }
      invalidateInstanceSummaryCache();
      releasePlanLease(failure.code === 'CANCELLED');
      upload.snapshotOperation = undefined;
      upload.baselineOperation = undefined;
      upload.stage = 'failed';
      upload.progress = {
        ...(upload.inner?.progress ?? upload.progress),
        phase: failure.code === 'CANCELLED' ? 'cancelled' : 'failed',
      };
      settleReject({
        name: 'BuildError',
        code: failure.code,
        reason: failure.reason,
        ...(failure.stats ? { stats: failure.stats } : {}),
        phase: failure.code === 'CANCELLED' ? 'cancelled' : 'failed',
      });
    };

    const finalizeIntegratedSuccess = (result: BuildResult): void => {
      if (upload.settled) return;
      if (upload.timings && upload.writeStartedAtMs !== undefined)
        upload.timings.writeMs ??= Date.now() - upload.writeStartedAtMs;
      try {
        flushPendingWrites(true);
      } catch (error) {
        failIntegratedPlan(error);
        return;
      }
      const session = upload.instanceSession;
      if (session && !session.closed) {
        const completeStartedAt = Date.now();
        const completeStoreBefore = snapshotStoreCounters();
        let completeOk = true;
        try {
          const verification = result.stats.verification;
          session.complete({
            stats: result.stats,
            ...(verification
              ? {
                  verification: {
                    requested: verification.requested,
                    applied: verification.applied,
                    checkedCells: verification.checkedCells,
                    failedCells: verification.failedCells,
                  },
                }
              : {}),
          });
        } catch (error) {
          completeOk = false;
          failIntegratedPlan(error);
          return;
        } finally {
          invalidateInstanceSummaryCache();
          if (upload.timings) {
            const completeElapsed = Date.now() - completeStartedAt;
            upload.timings.completeMs = completeElapsed;
            const delta = storeCounterDelta(completeStoreBefore);
            upload.timings.flushRecords.push({
              index: upload.timings.flushRecords.length,
              kind: 'complete',
              ms: completeElapsed,
              cells: 0,
              boxes: 0,
              propertySets: delta.setCalls,
              propertyRemoves: delta.removeCalls,
              propertySetBytes: delta.setBytes,
              propertyRemoveBytes: delta.removeBytes,
              ok: completeOk,
            });
          }
        }
      }
      const anchors: Record<string, Vector3> = {};
      for (const [name, local] of Object.entries(manifest.anchors ?? {})) {
        anchors[name] = {
          x: manifest.origin[0] + local[0],
          y: manifest.origin[1] + local[1],
          z: manifest.origin[2] + local[2],
        };
      }
      const finalResult: BuildResult = { ...result, anchors };
      releasePlanLease();
      upload.stage = 'done';
      upload.progress = {
        ...(upload.inner?.progress ?? upload.progress),
        phase: 'done',
      };
      settleResolve(finalResult);
    };

    const runIntegratedPlan = async (): Promise<void> => {
      try {
        const chunksStartedAt = Date.now();
        const lease = acquireLeaseForBox(manifest.worldBounds as AddonBox);
        upload.lease = lease;
        await lease.ready;
        if (upload.timings) upload.timings.chunksMs = Date.now() - chunksStartedAt;
        if (upload.settled || upload.runCancelled) {
          releasePlanLease();
          return;
        }
        if (requestOptions.snapshot) {
          upload.stage = 'snapshot';
          const snapshotStartedAt = Date.now();
          const snapshot = instanceManager!.captureSnapshot(id);
          invalidateInstanceSummaryCache();
          upload.snapshotOperation = snapshot;
          const snapshotResult = await snapshot.done;
          invalidateInstanceSummaryCache();
          if (upload.timings) {
            upload.timings.snapshotMs = Date.now() - snapshotStartedAt;
            upload.timings.snapshotTicks = snapshotResult.ticks;
          }
          if (upload.snapshotOperation === snapshot) upload.snapshotOperation = undefined;
          if (upload.settled) return;
          if (!snapshotResult.complete) {
            failIntegratedPlan({
              code: 'INVALID',
              reason: snapshotResult.reason ?? 'Snapshot is incomplete; build refused before writing',
            });
            return;
          }
        }
        if (requestOptions.snapshot === false) {
          upload.stage = 'baseline';
          const baselineStartedAt = Date.now();
          const baseline = instanceManager!.captureBaseline(id);
          invalidateInstanceSummaryCache();
          upload.baselineOperation = baseline;
          const baselineResult = await baseline.done;
          invalidateInstanceSummaryCache();
          if (upload.timings) {
            upload.timings.baselineMs = Date.now() - baselineStartedAt;
            upload.timings.baselineTicks = baselineResult.ticks;
          }
          if (upload.baselineOperation === baseline) upload.baselineOperation = undefined;
          if (upload.settled) return;
          if (!baselineResult.complete) {
            failIntegratedPlan({
              code: 'INVALID',
              reason: baselineResult.reason ?? 'Pre-write ownership baseline is incomplete; build refused before writing',
            });
            return;
          }
        }
        if (upload.settled || upload.runCancelled) return;
        upload.stage = 'writing';
        upload.writeIndex = 0;
        upload.writeStartedAtMs = Date.now();
        upload.hookTick = undefined;
        upload.hookTickBlocks = 0;
        upload.hookTickCalls = 0;
        upload.lastFillCalls = 0;
        const combined = upload.combined!;
        let placement: BuildJob;
        try {
          const planBudget = currentConfig.planLimits ?? opts.planLimits;
          placement = host.startPlacement!(
            combined.plan,
            {
              dimension: host.getOverworld(),
              origin: { x: combined.origin[0], y: combined.origin[1], z: combined.origin[2] },
              allowedBounds: {
                min: [currentConfig.bounds.min[0], currentConfig.bounds.min[1], currentConfig.bounds.min[2]],
                max: [currentConfig.bounds.max[0], currentConfig.bounds.max[1], currentConfig.bounds.max[2]],
              },
              verification: effectiveVerification(manifest.verification, currentConfig.verification),
              order: currentConfig.planOrder ?? opts.planOrder,
              batchMode: currentConfig.planBatchMode ?? opts.planBatchMode,
              limits: { ...ADDON_PLAN_LIMITS, ...planBudget, maxBlocks: opts.maxPlanBlocks },
              hooks: {
                onBoxWritten: (record) => {
                  const hookStartedAt = Date.now();
                  try {
                    const currentTick = host.currentTick();
                    if (upload.hookTick !== currentTick) {
                      upload.hookTick = currentTick;
                      upload.hookTickBlocks = 0;
                      upload.hookTickCalls = 0;
                    }
                    upload.hookTickBlocks = (upload.hookTickBlocks ?? 0) + record.blocks;
                    const fillDelta = Math.max(
                      0,
                      record.fillCalls - (upload.lastFillCalls ?? record.fillCalls),
                    );
                    upload.hookTickCalls = (upload.hookTickCalls ?? 0) + fillDelta;
                    upload.lastFillCalls = record.fillCalls;
                    if (upload.timings) {
                      upload.timings.hookCalls++;
                      upload.timings.maxBlocksPerHookTick = Math.max(
                        upload.timings.maxBlocksPerHookTick,
                        upload.hookTickBlocks,
                      );
                      upload.timings.maxCallsPerHookTick = Math.max(
                        upload.timings.maxCallsPerHookTick,
                        upload.hookTickCalls,
                      );
                    }
                    if (hooks?.onBoxWritten) {
                      hooks.onBoxWritten({
                        taskId: id,
                        kind: 'plan',
                        bounds: {
                          min: [record.bounds.min[0], record.bounds.min[1], record.bounds.min[2]],
                          max: [record.bounds.max[0], record.bounds.max[1], record.bounds.max[2]],
                        },
                        state: record.state,
                        blocks: record.blocks,
                        blocksWritten: record.blocksWritten,
                        fillCalls: record.fillCalls,
                        verification: record.verification,
                      });
                    }
                    const state: AddonBlockState = {
                      name: record.state.name,
                      states: { ...(record.state.states ?? {}) },
                    };
                    upload.pendingWrites ??= [];
                    upload.pendingWrites.push({
                      box: {
                        min: [record.bounds.min[0], record.bounds.min[1], record.bounds.min[2]],
                        max: [record.bounds.max[0], record.bounds.max[1], record.bounds.max[2]],
                      },
                      state,
                      outcome: record.verification.applied === 'full' ? 'confirmed' : 'unverified',
                    });
                    upload.pendingCells = (upload.pendingCells ?? 0) + record.blocks;
                    if (upload.timings) {
                      upload.timings.maxBufferedCells = Math.max(
                        upload.timings.maxBufferedCells,
                        upload.pendingCells,
                      );
                    }
                    if (upload.pendingStartTick === undefined) upload.pendingStartTick = host.currentTick();
                    upload.pendingApplied = record.verification.applied;
                    schedulePendingFlush();
                  } catch (error) {
                    upload.hookError = error;
                    throw error;
                  } finally {
                    if (upload.timings) upload.timings.hookMs += Date.now() - hookStartedAt;
                  }
                },
              },
            },
            manifest.worldBounds as AddonBox,
          );
        } catch (error) {
          failIntegratedPlan(error);
          return;
        }
        upload.inner = placement;
        if (upload.settled || upload.runCancelled) {
          try {
            placement.cancel();
          } catch {
            // ignore
          }
          return;
        }
        void placement.done.then(
          (result) => finalizeIntegratedSuccess(result),
          (error: unknown) =>
            failIntegratedPlan(
              error,
              upload.runCancelled === true ||
                (isPlainObject(error) && (error as { code?: unknown }).code === 'CANCELLED'),
            ),
        );
      } catch (error) {
        failIntegratedPlan(error, upload.runCancelled === true);
      }
    };

    const startPlan = (): void => {
      const context = buildContext();
      upload.context = context;
      if (hooks?.beforeWrite) {
        try {
          hooks.beforeWrite(context);
        } catch (error) {
          const failure = normalizeJobError(error);
          failUpload(failure.code, failure.reason);
          throw failureAsRequestError(failure);
        }
      }
      if (integrated) {
        const admissionStartedAt = Date.now();
        let combined: { plan: BlockPlacementPlan; origin: [number, number, number] };
        try {
          const parts = manifest.batches.map((entry) => {
            const stored = upload.batches.get(entry.index);
            if (!stored) fail('INVALID', `Missing plan batch ${entry.index}`);
            return {
              plan: stored!.batch.plan,
              origin: [
                manifest.origin[0] + entry.region.min[0],
                manifest.origin[1] + entry.region.min[1],
                manifest.origin[2] + entry.region.min[2],
              ] as [number, number, number],
            };
          });
          combined = combinePlacementPlans(parts);
        } catch (error) {
          const reason = `Failed to combine plan batches: ${safeErrorText(error)}`;
          failUpload('INVALID', reason);
          throw new RequestError('INVALID', reason);
        }
        let session: BuildSession;
        try {
          session = instanceManager!.beginBuild({
            id,
            taskId: id,
            plan: combined.plan,
            origin: combined.origin,
            planDigest: manifest.planDigest,
            source: manifest.source,
            metadata: { params: manifest.params, seed: manifest.seed },
            verification: effectiveVerification(manifest.verification, currentConfig.verification),
            snapshot: requestOptions.snapshot,
            ...(requestOptions.confirmOverwrite ? { overwrite: { confirmed: true } } : {}),
            authorizationContext: { source: 'addon-plan', taskId: id },
          });
        } catch (error) {
          const failure = normalizeJobError(error);
          failUpload(failure.code, failure.reason);
          throw failureAsRequestError(failure);
        }
        invalidateInstanceSummaryCache();
        upload.instanceSession = session;
        upload.combined = combined;
        if (upload.timings) upload.timings.admissionMs += Date.now() - admissionStartedAt;
        upload.stage = 'waiting-chunks';
        clearUploadTimer();
        clearBatches();
        void runIntegratedPlan();
        return;
      }
      let world: ReturnType<typeof materializeBuildPlanBatches>;
      try {
        const ordered: BuildPlanBatch[] = [];
        for (let index = 0; index < manifest.batches.length; index++) {
          const stored = upload.batches.get(index);
          if (!stored) fail('INVALID', `Missing plan batch ${index}`);
          ordered.push(stored!.batch);
        }
        world = materializeBuildPlanBatches(manifest, ordered);
      } catch (error) {
        const reason = `Failed to reconstruct plan model: ${safeErrorText(error)}`;
        failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      const anchors = manifest.anchors ?? {};
      const definition = defineSteppedBuilding({
        id: `plan-${id}`,
        name: `Plan ${id}`,
        bounds: {
          min: [manifest.declaredBounds.min[0], manifest.declaredBounds.min[1], manifest.declaredBounds.min[2]],
          max: [manifest.declaredBounds.max[0], manifest.declaredBounds.max[1], manifest.declaredBounds.max[2]],
        },
        buildSteps: function* () {
          return { model: world, anchors };
        },
      });
      clearUploadTimer();
      let inner: BuildJob;
      try {
        inner = host.startBuild(
          definition,
          {
            dimension: host.getOverworld(),
            origin: { x: manifest.origin[0], y: manifest.origin[1], z: manifest.origin[2] },
            allowedBounds: {
              min: [currentConfig.bounds.min[0], currentConfig.bounds.min[1], currentConfig.bounds.min[2]],
              max: [currentConfig.bounds.max[0], currentConfig.bounds.max[1], currentConfig.bounds.max[2]],
            },
            params: {},
            verification: effectiveVerification(manifest.verification, currentConfig.verification),
            limits: { ...ADDON_PLAN_LIMITS, ...opts.planLimits, maxBlocks: opts.maxPlanBlocks },
            ...(hooks?.onBoxWritten
              ? {
                  hooks: {
                    onBoxWritten: (record) => {
                      hooks.onBoxWritten!({
                        taskId: id,
                        kind: 'plan',
                        bounds: {
                          min: [record.bounds.min[0], record.bounds.min[1], record.bounds.min[2]],
                          max: [record.bounds.max[0], record.bounds.max[1], record.bounds.max[2]],
                        },
                        state: record.state,
                        blocks: record.blocks,
                        blocksWritten: record.blocksWritten,
                        fillCalls: record.fillCalls,
                        verification: record.verification,
                      });
                    },
                  },
                }
              : {}),
          },
          manifest.worldBounds as AddonBox,
        );
      } catch (error) {
        const failure = normalizeJobError(error);
        failUpload(failure.code, failure.reason);
        throw failureAsRequestError(failure);
      }
      upload.inner = inner;
      clearBatches();
      void inner.done.then(
        (result) => settleResolve(result),
        (error) => settleReject(error),
      );
    };

    const addBatch = (index: number, raw: unknown): void => {
      const batchStartedAt = Date.now();
      let batch: BuildPlanBatch;
      try {
        batch = parseBuildPlanBatch(raw);
      } catch (error) {
        const reason = safeErrorText(error);
        if (!upload.settled && !upload.inner) failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      if (batch.index !== index) {
        const reason = `planBatch index ${index} does not match batch.index ${batch.index}`;
        if (!upload.settled && !upload.inner) failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      if (batch.taskId !== id) {
        const reason = `planBatch taskId does not match task id ${id}`;
        if (!upload.settled && !upload.inner) failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      if (index >= manifest.batches.length) {
        const reason = `planBatch index ${index} is outside manifest batch count ${manifest.batches.length}`;
        if (!upload.settled && !upload.inner) failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      const digest = buildPlanBatchDigest(batch);
      const seen = upload.seenDigests.get(index);
      if (seen !== undefined) {
        if (seen === digest) return;
        throw new RequestError('CONFLICT', `Plan batch ${index} already used with different content`);
      }
      if (upload.settled || upload.inner) {
        throw new RequestError('CONFLICT', 'Plan task is no longer accepting batches');
      }
      let entry: { digest: string; bytes: number };
      try {
        // Reuse the digest computed above instead of canonicalizing the batch a
        // third time inside validateBuildPlanBatchAgainstManifest.
        const manifestEntry = manifest.batches[batch.index];
        if (!manifestEntry) throw new Error(`plan batch index ${batch.index} is outside the manifest`);
        if (batch.taskId !== manifest.taskId)
          throw new Error('plan batch taskId does not match the manifest');
        const regionMatches =
          batch.region.min[0] === manifestEntry.region.min[0] &&
          batch.region.min[1] === manifestEntry.region.min[1] &&
          batch.region.min[2] === manifestEntry.region.min[2] &&
          batch.region.max[0] === manifestEntry.region.max[0] &&
          batch.region.max[1] === manifestEntry.region.max[1] &&
          batch.region.max[2] === manifestEntry.region.max[2];
        if (!regionMatches)
          throw new Error(`plan batch ${batch.index} region does not match the manifest`);
        if (digest !== manifestEntry.digest)
          throw new Error(`plan batch ${batch.index} digest does not match the manifest`);
        const bytes = buildPlanBatchBytes(batch);
        if (bytes !== manifestEntry.bytes)
          throw new Error(`plan batch ${batch.index} bytes do not match the manifest`);
        const blocks = placementPlanBlockCount(batch.plan);
        if (blocks !== manifestEntry.blocks)
          throw new Error(`plan batch ${batch.index} block count does not match the manifest`);
        if (batch.plan.fills.length !== manifestEntry.fills)
          throw new Error(`plan batch ${batch.index} fill count does not match the manifest`);
        entry = { digest, bytes };
      } catch (error) {
        const reason = safeErrorText(error);
        failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      for (const palette of batch.plan.palette) {
        const decision = currentConfig.blockPolicy.check(palette.name, palette.states);
        if (!decision.ok) {
          failUpload('FORBIDDEN', decision.reason);
          throw new RequestError('FORBIDDEN', decision.reason);
        }
        if (host.resolveBlockState) {
          try {
            const resolved = host.resolveBlockState({ name: palette.name, states: palette.states });
            if (!resolved || resolved.name !== palette.name) {
              throw new Error(`Block state ${palette.name} resolved to a different block`);
            }
          } catch (error) {
            const reason = `Failed to resolve block state ${palette.name}: ${safeErrorText(error)}`;
            failUpload('INVALID', reason);
            throw new RequestError('INVALID', reason);
          }
        }
      }
      if (upload.cachedBytes + entry.bytes > opts.maxPlanBytes) {
        const reason = `Plan cached bytes exceed ${opts.maxPlanBytes}`;
        failUpload('INVALID', reason);
        throw new RequestError('INVALID', reason);
      }
      upload.batches.set(index, { batch, digest: entry.digest, bytes: entry.bytes });
      upload.seenDigests.set(index, entry.digest);
      upload.received = upload.batches.size;
      upload.cachedBytes += entry.bytes;
      if (upload.timings) upload.timings.batchValidateMs += Date.now() - batchStartedAt;
      if (upload.batches.size === manifest.batches.length) startPlan();
    };

    try {
      upload.timer = host.scheduleTimeout(() => {
        if (upload.settled || upload.inner) return;
        failUpload('INVALID', 'Plan upload expired before all batches were received');
      }, opts.planUploadTicks);
    } catch (error) {
      failUpload('WRITE_FAILED', `Failed to schedule plan upload timeout: ${safeLogError(error)}`);
    }

    const job: PlanJobHandle = {
      done,
      get progress() {
        if (upload.settled) return upload.progress;
        return upload.inner?.progress ?? upload.progress;
      },
      cancel() {
        if (upload.settled) return;
        if (upload.integrated) {
          upload.runCancelled = true;
          if (upload.snapshotOperation) {
            try {
              upload.snapshotOperation.cancel();
            } catch {
              // ignore
            }
          }
          if (upload.baselineOperation) {
            try {
              upload.baselineOperation.cancel();
            } catch {
              // ignore
            }
          }
          if (upload.inner) {
            try {
              upload.inner.cancel();
            } catch {
              // ignore
            }
          }
          failIntegratedPlan({ code: 'CANCELLED', reason: 'Build cancelled' }, true);
          return;
        }
        if (upload.inner) {
          upload.inner.cancel();
          return;
        }
        settleReject({ code: 'CANCELLED', reason: 'Build cancelled', phase: 'cancelled' });
      },
      upload,
      addBatch,
      fail: failUpload,
    };
    return job;
  }

  function handlePlan(params: unknown): unknown {
    if (!isPlainObject(params)) fail('INVALID', 'plan params must be an object');
    let raw: unknown = params;
    let snapshot = false;
    let confirmOverwrite = false;
    if (Object.hasOwn(params, 'plan')) {
      for (const key of Object.keys(params)) {
        if (key !== 'plan' && key !== 'snapshot' && key !== 'confirmOverwrite')
          fail('INVALID', `Unknown plan parameter: ${key}`);
      }
      raw = params.plan;
      if (params.snapshot !== undefined) {
        if (typeof params.snapshot !== 'boolean') fail('INVALID', 'plan.snapshot must be a boolean');
        snapshot = params.snapshot;
      }
      if (params.confirmOverwrite !== undefined) {
        if (typeof params.confirmOverwrite !== 'boolean')
          fail('INVALID', 'plan.confirmOverwrite must be a boolean');
        confirmOverwrite = params.confirmOverwrite;
      }
    }
    if (!isPlainObject(raw)) fail('INVALID', 'plan must be an object');
    if (raw.dimension !== undefined && typeof raw.dimension !== 'string')
      fail('INVALID', 'plan.dimension must be a string');
    if (typeof raw.dimension === 'string' && raw.dimension !== 'overworld')
      fail('FORBIDDEN', 'Only the overworld dimension is allowed');
    const currentConfig = config;
    if (!currentConfig) fail('FORBIDDEN', 'addon is not configured');
    let manifest: BuildPlan;
    try {
      manifest = parseBuildPlanManifest(raw, {
        maxBatches: opts.maxPlanBatches,
        maxBatchBytes: opts.maxPlanBatchBytes,
        maxPlanBytes: opts.maxPlanBytes,
        maxPlanBlocks: opts.maxPlanBlocks,
        maxPlanVolume: opts.maxPlanVolume,
      });
    } catch (error) {
      fail('INVALID', safeErrorText(error));
    }
    const id = validateId(manifest.taskId, opts.maxIdLength);
    if (!boxInside(manifest.worldBounds, currentConfig.bounds))
      fail('FORBIDDEN', 'plan worldBounds is outside configured bewrightBounds');
    const heightRange = host.getOverworld().heightRange;
    if (manifest.worldBounds.min[1] < heightRange.min || manifest.worldBounds.max[1] > heightRange.max)
      fail(
        'INVALID',
        `plan worldBounds is outside dimension heightRange [${heightRange.min}, ${heightRange.max})`,
      );

    pruneHistory();
    const signature = `plan:${manifest.planDigest}:${snapshot ? '1' : '0'}:${confirmOverwrite ? '1' : '0'}`;
    const existing = jobs.get(id);
    if (existing) {
      if (existing.kind === 'plan' && existing.signature === signature) return describeJob(existing);
      fail('CONFLICT', `Task id already used for a different build request: ${id}`);
    }
    let activeCount = 0;
    for (const record of jobs.values()) if (isActive(record)) activeCount++;
    if (activeCount >= opts.maxActiveJobs)
      fail('BUSY', `Too many active build jobs (max ${opts.maxActiveJobs})`);

    const planJob = createPlanJob(id, manifest, currentConfig, { snapshot, confirmOverwrite });
    const record: JobRecord = {
      id,
      kind: 'plan',
      signature,
      createdAtTick: host.currentTick(),
      job: planJob,
      planJob,
    };
    jobs.set(id, record);
    attachJobObserver(record);
    pruneHistory();
    return describeJob(record);
  }

  function handlePlanBatch(params: unknown): unknown {
    const { id, index, batch } = validatePlanParams(params);
    pruneHistory();
    const record = jobs.get(id);
    if (!record) fail('NOT_FOUND', `Unknown task id: ${id}`);
    if (record.kind !== 'plan' || !record.planJob)
      fail('CONFLICT', `Task id is not a plan task: ${id}`);
    record.planJob.addBatch(index, batch);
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
      case 'plan':
        return handlePlan(params);
      case 'planBatch':
        return handlePlanBatch(params);
      case 'job':
        return handleJob(params);
      case 'cancel':
        return handleCancel(params);
      case 'instances':
        return handleInstances(params);
      case 'instance':
        return handleInstance(params);
      case 'demolish':
        return handleDemolish(params);
      case 'restore':
        return handleRestore(params);
      case 'clear':
        return handleClear(params);
      case 'operation':
        return handleOperation(params);
      case 'cancelOperation':
        return handleCancelOperation(params);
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
      try {
        instanceManager = initializeInstanceManager(resolved.config);
      } catch (error) {
        instanceManager = undefined;
        report('warn', `Instance storage unavailable: ${safeLogError(error)}`);
      }
      stopped = false;
      suspended = false;
      consecutiveFailures = 0;
      failureReported = false;
      void connect();
    },
    stop() {
      stopped = true;
      for (const record of jobs.values()) {
        if (!isActive(record)) continue;
        try {
          record.job.cancel();
        } catch (error) {
          report('warn', `Failed to cancel build on stop: ${safeLogError(error)}`);
        }
      }
      for (const op of operations.values()) {
        if (op.settled) continue;
        try {
          cancelOperationRecord(op);
        } catch (error) {
          report('warn', `Failed to cancel instance operation on stop: ${safeLogError(error)}`);
        }
      }
      try {
        instanceManager?.cancelActiveOperations();
      } catch (error) {
        report('warn', `Failed to cancel instance operations on stop: ${safeLogError(error)}`);
      }
      invalidateInstanceSummaryCache();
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
