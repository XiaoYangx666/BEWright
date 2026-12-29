import { normalizeBlockPolicy, normalizeBlockState, type BlockPolicyConfig } from './block-policy.js';
import type { PlacementPlan } from './placement-plan.js';
import { assertBox, Structure, type Box, type Vec3 } from './structure.js';
import { canonicalJson, sha256Hex, utf8ByteLength } from './sha256.js';
import { compilePlacementPlan } from './placement-plan.js';

/** Single compilePlacementPlan region budget (also mirrored in docs). */
export const BUILD_PLAN_MAX_COMPILE_VOLUME = 2_000_000;
export const BUILD_PLAN_PLAN_VERSION = 1 as const;
export const BUILD_PLAN_BATCH_VERSION = 1 as const;
/** Compact batch budget used by the CLI so HTTP wrapping stays below 128 KiB. */
export const BUILD_PLAN_DEFAULT_BATCH_BYTES = 90_000;

export const BUILD_PLAN_DEFAULTS = Object.freeze({
  maxBatches: 64,
  maxBatchBytes: 96 * 1024,
  maxPlanBytes: 4 * 1024 * 1024,
  maxPlanBlocks: 262_144,
  maxPlanVolume: 4_000_000,
});

export type BuildPlanVerification = 'full' | 'sample' | 'auto' | 'none';

export type BuildPlanSource = Readonly<{
  id: string;
  digest?: string;
}>;

export type BuildPlanBatchManifest = Readonly<{
  index: number;
  /** Local model-space half-open region covered by this batch. */
  region: Box;
  /** Lowercase SHA-256 of canonicalJson(batch). */
  digest: string;
  bytes: number;
  fills: number;
  blocks: number;
}>;

/**
 * Version 1 construction plan transferred from an Agent/CLI to the Addon.
 * Coordinates are building/model-local; world = origin + local.
 */
export type BuildPlan = Readonly<{
  version: typeof BUILD_PLAN_PLAN_VERSION;
  taskId: string;
  source: BuildPlanSource;
  params: Readonly<Record<string, string | number | boolean>>;
  seed: number;
  dimension: 'overworld';
  origin: Vec3;
  /** Declared building bounds in model-local coordinates. */
  declaredBounds: Box;
  /** origin + declaredBounds, the target world half-open range. */
  worldBounds: Box;
  blockPolicy: BlockPolicyConfig;
  verification: BuildPlanVerification;
  batches: readonly BuildPlanBatchManifest[];
  /** Optional named anchors in model-local coordinates. */
  anchors?: Readonly<Record<string, Vec3>>;
  planDigest: string;
}>;

export type BuildPlanBatch = Readonly<{
  version: typeof BUILD_PLAN_BATCH_VERSION;
  taskId: string;
  index: number;
  /** Local model-space region; `plan` coordinates are relative to region.min. */
  region: Box;
  plan: PlacementPlan;
}>;

export type BuildPlanLimits = Readonly<{
  maxBatches: number;
  maxBatchBytes: number;
  maxPlanBytes: number;
  maxPlanBlocks: number;
  maxPlanVolume: number;
}>;

export type BuildPlanOrigin = Vec3 | Readonly<{ x: number; y: number; z: number }>;

export type CompileBuildPlanOptions = Readonly<{
  taskId: string;
  source: BuildPlanSource;
  declaredBounds?: Box;
  /** Alias for declaredBounds. */
  bounds?: Box;
  origin: BuildPlanOrigin;
  params?: Readonly<Record<string, string | number | boolean>>;
  seed?: number;
  dimension?: 'overworld';
  blockPolicy?: unknown;
  verification?: BuildPlanVerification;
  anchors?: Readonly<Record<string, Vec3>>;
  /** Canonical byte budget per batch (default BUILD_PLAN_DEFAULT_BATCH_BYTES). */
  maxBatchBytes?: number;
}>;

export type CompiledBuildPlan = Readonly<{
  plan: BuildPlan;
  batches: readonly BuildPlanBatch[];
}>;

export class BuildPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildPlanError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function fail(message: string): never {
  throw new BuildPlanError(message);
}

function checkObjectKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) fail(`${label} has unknown field: ${key}`);
  }
}

function cloneBox(box: Box): Box {
  return { min: [...box.min] as Vec3, max: [...box.max] as Vec3 };
}

function parseVec3(value: unknown, label: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(isSafeInteger))
    fail(`${label} must be [x,y,z] safe integers`);
  return [value[0] as number, value[1] as number, value[2] as number];
}

function parseBox(value: unknown, label: string): Box {
  if (!isPlainObject(value)) fail(`${label} must be a half-open box`);
  checkObjectKeys(value, ['min', 'max'], label);
  const min = parseVec3(value.min, `${label}.min`);
  const max = parseVec3(value.max, `${label}.max`);
  for (let axis = 0; axis < 3; axis++) {
    if (min[axis]! >= max[axis]!) fail(`${label} must be nonempty on every axis`);
  }
  return { min, max };
}

function boxVolume(box: Box): number {
  const volume =
    (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
  if (!Number.isSafeInteger(volume) || volume <= 0) fail('Plan box volume overflows safe integers');
  return volume;
}

function boxInside(inner: Box, outer: Box): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (inner.min[axis]! < outer.min[axis]! || inner.max[axis]! > outer.max[axis]!) return false;
  }
  return true;
}

function addVec3(origin: Vec3, point: Vec3): Vec3 {
  const result: Vec3 = [origin[0] + point[0], origin[1] + point[1], origin[2] + point[2]];
  if (!result.every(Number.isSafeInteger)) fail('origin + bounds exceeds safe integer coordinates');
  return result;
}

function sameVec3(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function sameBox(a: Box, b: Box): boolean {
  return sameVec3(a.min, b.min) && sameVec3(a.max, b.max);
}

function disjointBoxes(a: Box, b: Box): boolean {
  for (let axis = 0; axis < 3; axis++) {
    if (a.max[axis]! <= b.min[axis]! || b.max[axis]! <= a.min[axis]!) return true;
  }
  return false;
}

function validTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && /^[A-Za-z0-9._:-]+$/.test(value);
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseParams(value: unknown): Record<string, string | number | boolean> {
  if (!isPlainObject(value)) fail('plan.params must be an object');
  const entries = Object.entries(value);
  if (entries.length > 32) fail('plan.params exceeds 32 entries');
  const params: Record<string, string | number | boolean> = {};
  for (const [key, raw] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`Invalid plan parameter name: ${key}`);
    if (typeof raw === 'boolean' || (typeof raw === 'string' && raw.length <= 256)) params[key] = raw;
    else if (typeof raw === 'number' && Number.isFinite(raw)) params[key] = raw;
    else fail(`Invalid value for plan parameter ${key}`);
  }
  return params;
}

function parseAnchors(value: unknown, declaredBounds: Box): Record<string, Vec3> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail('plan.anchors must be an object of named local anchors');
  const entries = Object.entries(value);
  if (entries.length > 128) fail('plan.anchors exceeds 128 entries');
  const anchors: Record<string, Vec3> = {};
  for (const [name, raw] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) fail(`Invalid plan anchor name: ${name}`);
    const point = parseVec3(raw, `plan.anchors.${name}`);
    if (
      point[0] < declaredBounds.min[0] ||
      point[0] >= declaredBounds.max[0] ||
      point[1] < declaredBounds.min[1] ||
      point[1] >= declaredBounds.max[1] ||
      point[2] < declaredBounds.min[2] ||
      point[2] >= declaredBounds.max[2]
    )
      fail(`plan.anchors.${name} is outside declaredBounds`);
    anchors[name] = point;
  }
  return anchors;
}

export function canonicalBuildPlanBatch(batch: unknown): string {
  return canonicalJson(batch);
}

export function buildPlanBatchDigest(batch: unknown): string {
  return sha256Hex(canonicalBuildPlanBatch(batch));
}

export function buildPlanBatchBytes(batch: unknown): number {
  return utf8ByteLength(canonicalBuildPlanBatch(batch));
}

export function buildPlanDigest(plan: Record<string, unknown>): string {
  const { planDigest: _ignored, ...rest } = plan;
  return sha256Hex(canonicalJson(rest));
}

/** Parse and validate one PlacementPlan (including palette syntax and non-overlap). */
export function parsePlacementPlan(value: unknown, expectedSize?: readonly [number, number, number]): PlacementPlan {
  if (!isPlainObject(value)) fail('placement plan must be an object');
  checkObjectKeys(value, ['version', 'size', 'palette', 'fills'], 'placement plan');
  if (value.version !== 1) fail('placement plan version must be 1');
  if (!Array.isArray(value.size) || value.size.length !== 3 || !value.size.every(isSafeInteger))
    fail('placement plan size must be [x,y,z] positive safe integers');
  const size = value.size as number[];
  if (size.some((entry) => entry <= 0)) fail('placement plan size must be positive on every axis');
  if (expectedSize && (size[0] !== expectedSize[0] || size[1] !== expectedSize[1] || size[2] !== expectedSize[2]))
    fail('placement plan size does not match its batch region');
  const volume = size[0]! * size[1]! * size[2]!;
  if (!Number.isSafeInteger(volume) || volume > BUILD_PLAN_MAX_COMPILE_VOLUME)
    fail(`placement plan volume exceeds ${BUILD_PLAN_MAX_COMPILE_VOLUME} cells`);
  if (!Array.isArray(value.palette)) fail('placement plan palette must be an array');
  if (value.palette.length > 4096) fail('placement plan palette exceeds 4096 entries');
  const palette = value.palette.map((entry, index) => {
    if (!isPlainObject(entry)) fail(`placement plan palette[${index}] must be an object`);
    checkObjectKeys(entry, ['name', 'states'], `placement plan palette[${index}]`);
    const normalized = normalizeBlockState(entry);
    return { name: normalized.name, states: normalized.states };
  });
  const paletteKeys = new Set<string>();
  for (const entry of palette) {
    const key = canonicalJson(entry);
    if (paletteKeys.has(key)) fail(`placement plan palette has duplicate state: ${entry.name}`);
    paletteKeys.add(key);
  }
  if (!Array.isArray(value.fills)) fail('placement plan fills must be an array');
  if (value.fills.length > 500_000) fail('placement plan has too many fills');
  const occupied = new Uint8Array(volume);
  const fills: PlacementPlan['fills'] = [];
  let blocks = 0;
  for (let index = 0; index < value.fills.length; index++) {
    const raw = value.fills[index];
    if (!Array.isArray(raw) || raw.length !== 7 || !raw.every(isSafeInteger))
      fail(`placement plan fills[${index}] must be 7 integers`);
    const [x0, y0, z0, x1, y1, z1, paletteIndex] = raw as number[];
    if (x0! < 0 || y0! < 0 || z0! < 0 || x1! > size[0]! || y1! > size[1]! || z1! > size[2]!)
      fail(`placement plan fills[${index}] is outside its size`);
    if (x0! >= x1! || y0! >= y1! || z0! >= z1!)
      fail(`placement plan fills[${index}] must be a nonempty half-open cuboid`);
    if (paletteIndex! < 0 || paletteIndex! >= palette.length)
      fail(`placement plan fills[${index}] has an invalid palette index`);
    const fillVolume = (x1! - x0!) * (y1! - y0!) * (z1! - z0!);
    if (!Number.isSafeInteger(fillVolume) || fillVolume <= 0) fail(`placement plan fills[${index}] volume overflow`);
    blocks += fillVolume;
    if (!Number.isSafeInteger(blocks)) fail('placement plan block count overflow');
    for (let x = x0!; x < x1!; x++)
      for (let y = y0!; y < y1!; y++)
        for (let z = z0!; z < z1!; z++) {
          const cell = (x * size[1]! + y) * size[2]! + z;
          if (occupied[cell]) fail(`placement plan fills overlap at ${x},${y},${z}`);
          occupied[cell] = 1;
        }
    fills.push([x0!, y0!, z0!, x1!, y1!, z1!, paletteIndex!]);
  }
  return { version: 1, size: [size[0]!, size[1]!, size[2]!], palette, fills };
}

/** Count non-VOID cells represented by a placement plan. */
export function placementPlanBlockCount(plan: PlacementPlan): number {
  let total = 0;
  for (const fill of plan.fills) {
    total += (fill[3] - fill[0]) * (fill[4] - fill[1]) * (fill[5] - fill[2]);
  }
  return total;
}

function resolveLimits(overrides?: Partial<BuildPlanLimits>): BuildPlanLimits {
  if (overrides === undefined) return BUILD_PLAN_DEFAULTS;
  if (!isPlainObject(overrides)) fail('Build plan limits must be an object');
  const result: { -readonly [K in keyof BuildPlanLimits]: number } = { ...BUILD_PLAN_DEFAULTS };
  for (const key of Object.keys(result) as (keyof BuildPlanLimits)[]) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (!isSafeInteger(value) || value <= 0) fail(`Build plan limit ${key} must be a positive safe integer`);
    result[key] = value;
  }
  return result;
}

/** Validate a full BuildPlan manifest, including digest, coverage and budgets. */
export function parseBuildPlanManifest(input: unknown, limits?: Partial<BuildPlanLimits>): BuildPlan {
  const resolvedLimits = resolveLimits(limits);
  if (!isPlainObject(input)) fail('plan must be an object');
  checkObjectKeys(
    input,
    [
      'version',
      'taskId',
      'source',
      'params',
      'seed',
      'dimension',
      'origin',
      'declaredBounds',
      'worldBounds',
      'blockPolicy',
      'verification',
      'batches',
      'anchors',
      'planDigest',
    ],
    'plan',
  );
  if (input.version !== BUILD_PLAN_PLAN_VERSION) fail('plan version must be 1');
  if (!validTaskId(input.taskId)) fail('plan.taskId must be 1..64 characters of [A-Za-z0-9._:-]');
  if (!isPlainObject(input.source)) fail('plan.source must be an object');
  checkObjectKeys(input.source, ['id', 'digest'], 'plan.source');
  if (typeof input.source.id !== 'string' || input.source.id.length === 0 || input.source.id.length > 128)
    fail('plan.source.id must be a non-empty string of at most 128 characters');
  if (input.source.digest !== undefined && !validSha256(input.source.digest))
    fail('plan.source.digest must be a lowercase SHA-256 hex digest');
  const source: BuildPlanSource = {
    id: input.source.id,
    ...(input.source.digest === undefined ? {} : { digest: input.source.digest }),
  };
  const params = parseParams(input.params);
  if (!isSafeInteger(input.seed)) fail('plan.seed must be a safe integer');
  if (input.dimension !== 'overworld') fail('plan.dimension must be "overworld"');
  const origin = parseVec3(input.origin, 'plan.origin');
  const declaredBounds = parseBox(input.declaredBounds, 'plan.declaredBounds');
  const worldBounds = parseBox(input.worldBounds, 'plan.worldBounds');
  const declaredVolume = boxVolume(declaredBounds);
  if (declaredVolume > resolvedLimits.maxPlanVolume)
    fail(`plan declared volume exceeds ${resolvedLimits.maxPlanVolume} cells`);
  const expectedMin = addVec3(origin, declaredBounds.min);
  const expectedMax = addVec3(origin, declaredBounds.max);
  if (!sameVec3(worldBounds.min, expectedMin) || !sameVec3(worldBounds.max, expectedMax))
    fail('plan.worldBounds must equal origin + declaredBounds');
  let blockPolicy: BlockPolicyConfig;
  try {
    blockPolicy = normalizeBlockPolicy(input.blockPolicy);
  } catch (error) {
    fail(`Invalid plan.blockPolicy: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rawVerification = input.verification;
  if (
    rawVerification !== 'full' &&
    rawVerification !== 'sample' &&
    rawVerification !== 'auto' &&
    rawVerification !== 'none'
  )
    fail('plan.verification must be one of full, sample, auto or none');
  const verification: BuildPlanVerification = rawVerification;
  const anchors = parseAnchors(input.anchors, declaredBounds);

  if (!Array.isArray(input.batches) || input.batches.length === 0)
    fail('plan.batches must be a nonempty array');
  if (input.batches.length > resolvedLimits.maxBatches)
    fail(`plan.batches exceeds ${resolvedLimits.maxBatches} batches`);
  const batches: BuildPlanBatchManifest[] = [];
  let totalBytes = 0;
  let totalBlocks = 0;
  let totalRegionVolume = 0;
  for (let index = 0; index < input.batches.length; index++) {
    const raw = input.batches[index];
    if (!isPlainObject(raw)) fail(`plan.batches[${index}] must be an object`);
    checkObjectKeys(raw, ['index', 'region', 'digest', 'bytes', 'fills', 'blocks'], `plan.batches[${index}]`);
    if (raw.index !== index) fail(`plan.batches[${index}].index must be ${index}`);
    const region = parseBox(raw.region, `plan.batches[${index}].region`);
    if (!boxInside(region, declaredBounds))
      fail(`plan.batches[${index}].region is outside declaredBounds`);
    if (!validSha256(raw.digest)) fail(`plan.batches[${index}].digest must be a SHA-256 hex digest`);
    if (!isSafeInteger(raw.bytes) || raw.bytes <= 0 || raw.bytes > resolvedLimits.maxBatchBytes)
      fail(`plan.batches[${index}].bytes must be between 1 and ${resolvedLimits.maxBatchBytes}`);
    if (!isSafeInteger(raw.fills) || raw.fills < 0) fail(`plan.batches[${index}].fills must be non-negative`);
    if (!isSafeInteger(raw.blocks) || raw.blocks < 0) fail(`plan.batches[${index}].blocks must be non-negative`);
    totalBytes += raw.bytes;
    if (totalBytes > resolvedLimits.maxPlanBytes)
      fail(`plan cached batch bytes exceed ${resolvedLimits.maxPlanBytes}`);
    totalBlocks += raw.blocks;
    if (totalBlocks > resolvedLimits.maxPlanBlocks)
      fail(`plan block count exceeds ${resolvedLimits.maxPlanBlocks}`);
    totalRegionVolume += boxVolume(region);
    if (!Number.isSafeInteger(totalRegionVolume)) fail('plan batch region volume overflows safe integers');
    batches.push(Object.freeze({ index, region: cloneBox(region), digest: raw.digest, bytes: raw.bytes, fills: raw.fills, blocks: raw.blocks }));
  }
  if (totalRegionVolume !== declaredVolume)
    fail('plan batches must exactly partition declaredBounds without gaps or overlaps');
  for (let i = 0; i < batches.length; i++) {
    for (let j = i + 1; j < batches.length; j++) {
      if (!disjointBoxes(batches[i]!.region, batches[j]!.region))
        fail(`plan batch regions overlap: ${i} and ${j}`);
    }
  }
  if (!validSha256(input.planDigest)) fail('plan.planDigest must be a SHA-256 hex digest');
  const planWithoutDigest = {
    version: BUILD_PLAN_PLAN_VERSION,
    taskId: input.taskId,
    source,
    params,
    seed: input.seed,
    dimension: 'overworld' as const,
    origin,
    declaredBounds,
    worldBounds,
    blockPolicy,
    verification,
    batches,
    ...(anchors === undefined ? {} : { anchors }),
  };
  if (buildPlanDigest(planWithoutDigest) !== input.planDigest)
    fail('plan.planDigest does not match the canonical manifest content');
  return Object.freeze({
    ...planWithoutDigest,
    batches: Object.freeze(batches),
    planDigest: input.planDigest,
  });
}

/** Parse and validate one BuildPlan batch payload. */
export function parseBuildPlanBatch(input: unknown): BuildPlanBatch {
  if (!isPlainObject(input)) fail('plan batch must be an object');
  checkObjectKeys(input, ['version', 'taskId', 'index', 'region', 'plan'], 'plan batch');
  if (input.version !== BUILD_PLAN_BATCH_VERSION) fail('plan batch version must be 1');
  if (!validTaskId(input.taskId)) fail('plan batch taskId is invalid');
  if (!isSafeInteger(input.index) || input.index < 0) fail('plan batch index must be a non-negative integer');
  const region = parseBox(input.region, 'plan batch region');
  const size: [number, number, number] = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const plan = parsePlacementPlan(input.plan, size);
  return Object.freeze({
    version: BUILD_PLAN_BATCH_VERSION,
    taskId: input.taskId,
    index: input.index,
    region,
    plan,
  });
}

/** Validate a batch against its manifest entry (identity, digest, bytes, counts). */
export function validateBuildPlanBatchAgainstManifest(
  batch: BuildPlanBatch,
  manifest: BuildPlan,
): BuildPlanBatchManifest {
  const entry = manifest.batches[batch.index];
  if (!entry) fail(`plan batch index ${batch.index} is outside the manifest`);
  if (batch.taskId !== manifest.taskId) fail('plan batch taskId does not match the manifest');
  if (!sameBox(batch.region, entry.region)) fail(`plan batch ${batch.index} region does not match the manifest`);
  const digest = buildPlanBatchDigest(batch);
  if (digest !== entry.digest) fail(`plan batch ${batch.index} digest does not match the manifest`);
  const bytes = buildPlanBatchBytes(batch);
  if (bytes !== entry.bytes) fail(`plan batch ${batch.index} bytes do not match the manifest`);
  const blocks = placementPlanBlockCount(batch.plan);
  if (blocks !== entry.blocks) fail(`plan batch ${batch.index} block count does not match the manifest`);
  if (batch.plan.fills.length !== entry.fills)
    fail(`plan batch ${batch.index} fill count does not match the manifest`);
  return entry;
}

function splitRegion(region: Box): [Box, Box] {
  const dims = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  let axis = 0;
  if (dims[1]! > dims[axis]!) axis = 1;
  if (dims[2]! > dims[axis]!) axis = 2;
  if (dims[axis]! < 2) fail('Cannot split a single-cell build plan region further');
  const cut = region.min[axis]! + Math.floor(dims[axis]! / 2);
  const first: Box = { min: [...region.min] as Vec3, max: [...region.max] as Vec3 };
  const second: Box = { min: [...region.min] as Vec3, max: [...region.max] as Vec3 };
  first.max[axis] = cut;
  second.min[axis] = cut;
  return [first, second];
}

/**
 * Compile a Structure into a versioned BuildPlan and its placement-plan batches.
 * Regions are compiled in <=2,000,000-cell tiles, split further until each batch
 * fits maxBatchBytes (canonical UTF-8 JSON).
 */
function parseOrigin(value: unknown, label: string): Vec3 {
  if (isPlainObject(value)) return parseVec3([value.x, value.y, value.z], label);
  return parseVec3(value, label);
}

export function compileBuildPlan(world: Structure, options: CompileBuildPlanOptions): CompiledBuildPlan {
  if (!isPlainObject(options)) fail('compileBuildPlan options are required');
  if (!validTaskId(options.taskId)) fail('taskId must be 1..64 characters of [A-Za-z0-9._:-]');
  if (!isPlainObject(options.source) || typeof options.source.id !== 'string' || !options.source.id)
    fail('source.id is required');
  const origin = parseOrigin(options.origin, 'origin');
  const declaredBoundsInput = options.declaredBounds ?? options.bounds;
  if (!declaredBoundsInput) fail('declaredBounds is required');
  assertBox(declaredBoundsInput);
  const declaredBounds = parseBox(declaredBoundsInput, 'declaredBounds');
  const params = parseParams(options.params ?? {});
  const seed = options.seed ?? 0;
  if (!isSafeInteger(seed)) fail('seed must be a safe integer');
  if (options.dimension !== undefined && options.dimension !== 'overworld') fail('dimension must be "overworld"');
  if (options.source.digest !== undefined && !validSha256(options.source.digest))
    fail('source.digest must be a lowercase SHA-256 hex digest');
  const blockPolicy = normalizeBlockPolicy(options.blockPolicy);
  const verification = options.verification ?? 'full';
  if (verification !== 'full' && verification !== 'sample' && verification !== 'auto' && verification !== 'none')
    fail('verification must be one of full, sample, auto or none');
  const anchors = parseAnchors(options.anchors, declaredBounds);
  const maxBatchBytes = options.maxBatchBytes ?? BUILD_PLAN_DEFAULT_BATCH_BYTES;
  if (!isSafeInteger(maxBatchBytes) || maxBatchBytes <= 0) fail('maxBatchBytes must be a positive safe integer');

  const worldBounds: Box = {
    min: addVec3(origin, declaredBounds.min),
    max: addVec3(origin, declaredBounds.max),
  };
  const batches: BuildPlanBatch[] = [];
  const manifests: BuildPlanBatchManifest[] = [];

  const visit = (region: Box): void => {
    const volume = boxVolume(region);
    if (volume > BUILD_PLAN_MAX_COMPILE_VOLUME) {
      const [first, second] = splitRegion(region);
      visit(first);
      visit(second);
      return;
    }
    const plan = compilePlacementPlan(world, region);
    const index = batches.length;
    const batch: BuildPlanBatch = { version: 1, taskId: options.taskId, index, region: cloneBox(region), plan };
    const canonical = canonicalJson(batch);
    const bytes = utf8ByteLength(canonical);
    if (bytes > maxBatchBytes) {
      if (volume <= 1)
        fail(`Single-cell plan batch exceeds maxBatchBytes (${bytes} > ${maxBatchBytes})`);
      const [first, second] = splitRegion(region);
      visit(first);
      visit(second);
      return;
    }
    const blocks = placementPlanBlockCount(plan);
    batches.push(batch);
    manifests.push(
      Object.freeze({
        index,
        region: cloneBox(region),
        digest: sha256Hex(canonical),
        bytes,
        fills: plan.fills.length,
        blocks,
      }),
    );
  };
  visit(declaredBounds);

  const planWithoutDigest = {
    version: BUILD_PLAN_PLAN_VERSION,
    taskId: options.taskId,
    source: {
      id: options.source.id,
      ...(options.source.digest === undefined ? {} : { digest: options.source.digest }),
    },
    params,
    seed,
    dimension: 'overworld' as const,
    origin,
    declaredBounds: cloneBox(declaredBounds),
    worldBounds,
    blockPolicy,
    verification,
    batches: manifests,
    ...(anchors === undefined ? {} : { anchors }),
  };
  const plan: BuildPlan = Object.freeze({
    ...planWithoutDigest,
    batches: Object.freeze(manifests),
    planDigest: buildPlanDigest(planWithoutDigest),
  });
  // Let manifest validation catch any accidental contract mismatch before returning.
  parseBuildPlanManifest(plan, {
    maxBatches: Math.max(BUILD_PLAN_DEFAULTS.maxBatches, manifests.length),
    maxBatchBytes: Math.max(BUILD_PLAN_DEFAULTS.maxBatchBytes, maxBatchBytes),
    maxPlanBytes: Math.max(BUILD_PLAN_DEFAULTS.maxPlanBytes, manifests.reduce((sum, item) => sum + item.bytes, 0)),
    maxPlanBlocks: Math.max(BUILD_PLAN_DEFAULTS.maxPlanBlocks, manifests.reduce((sum, item) => sum + item.blocks, 0)),
    maxPlanVolume: Math.max(BUILD_PLAN_DEFAULTS.maxPlanVolume, boxVolume(declaredBounds)),
  });
  return Object.freeze({ plan, batches: Object.freeze(batches) });
}

/** Reconstruct a Structure from validated batches (local model coordinates). */
export function materializeBuildPlanBatches(manifest: BuildPlan, batches: readonly BuildPlanBatch[]): Structure {
  const world = new Structure(false);
  const byIndex = new Map<number, BuildPlanBatch>();
  for (const batch of batches) {
    if (batch.taskId !== manifest.taskId) fail('plan batch taskId does not match the manifest');
    if (byIndex.has(batch.index)) fail(`duplicate plan batch index ${batch.index}`);
    byIndex.set(batch.index, batch);
  }
  for (let index = 0; index < manifest.batches.length; index++) {
    const batch = byIndex.get(index);
    if (!batch) fail(`missing plan batch ${index}`);
    const entry = manifest.batches[index]!;
    if (!sameBox(batch.region, entry.region)) fail(`plan batch ${index} region does not match the manifest`);
    const paletteIds = batch.plan.palette.map((state) => world.intern(state));
    const [ox, oy, oz] = batch.region.min;
    for (const [x0, y0, z0, x1, y1, z1, paletteIndex] of batch.plan.fills) {
      const id = paletteIds[paletteIndex]!;
      for (let x = x0; x < x1; x++)
        for (let y = y0; y < y1; y++)
          for (let z = z0; z < z1; z++) world.setId(ox + x, oy + y, oz + z, id);
    }
  }
  return world;
}
