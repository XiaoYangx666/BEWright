/** Host-side M3 marker parser, local model validation and BDS comparison. */
import { createHash } from 'node:crypto';
import { generateBuildingSteps } from '@bewright/runtime';
import { normalizeGenerated, type NormalizedModel } from './normalize.js';
import {
  MAZE_MARKER,
  MAZE_PARAM_SETS,
  MAZE_SITES,
  MAZE_TICKING_AREAS,
  mazeCharForBlock,
  mazeSize,
  mazeSiteBounds,
  type MazeParams,
  type MazeSite,
  type MazeVec3,
} from './maze-layout.js';

export interface MazeLocalMetrics {
  params: MazeParams;
  cells: number;
  bfsPathLength: number | null;
  syncGenerationMs: number;
  stepCount: number;
  maxStepMs: number;
  stepTotalMs: number;
  steppedMatchesSync: boolean;
  allocatedChunks: number;
  cellsByteLength: number;
  allocationNote: string;
  environment: string;
}

export interface MazeLocalModel {
  key: string;
  params: MazeParams;
  model: NormalizedModel;
  anchors: { entrance: number[]; exit: number[] } | null;
  charMap: Map<string, string>;
  bfsPathLength: number | null;
  validation: string[];
  generationMs: number;
  syncGenerationMs: number;
  stepCount: number;
  maxStepMs: number;
  stepTotalMs: number;
  steppedMatchesSync: boolean;
  allocatedChunks: number;
  cellsByteLength: number;
  allocationNote: string;
  localMetrics: MazeLocalMetrics;
}

export type MazeNormalizedModel = NormalizedModel & {
  stepCount: number;
  maxStepMs: number;
  stepTotalMs: number;
  syncGenerationMs: number;
  steppedMatchesSync: boolean;
  allocatedChunks: number;
  cellsByteLength: number;
  allocationNote: string;
  localMetrics: MazeLocalMetrics;
};

export interface MazeLocalData {
  models: Record<string, MazeLocalModel>;
  normalized: Record<string, MazeNormalizedModel>;
  seedDiffers: boolean;
  failures: string[];
  environment: string;
}

export type GenerateBuildingFn = (
  definition: unknown,
  params?: Record<string, number | string | boolean>,
) => {
  world: unknown;
  bounds: unknown;
  args: Record<string, unknown>;
  anchors?: unknown;
};

interface MazeStartRecord {
  label: string;
  origin: MazeVec3;
  allowedBounds: { min: number[]; max: number[] };
  params: Record<string, unknown>;
  limits: Record<string, number>;
}

interface MazeDoneRecord {
  label: string;
  bounds: unknown;
  anchors: unknown;
  stats: Record<string, unknown> | undefined;
  progress: Record<string, unknown> | undefined;
  startTick?: number;
  endTick?: number;
}

interface MazeErrorRecord {
  label: string;
  code?: string;
  name?: string;
  message?: string;
  stats?: Record<string, unknown>;
  phase?: string;
  progress?: Record<string, unknown>;
  sync?: boolean;
  tick?: number;
}

interface MazeTimingRecord {
  label: string;
  startTick?: number;
  endTick?: number;
  elapsedTicks?: number;
  samples?: number;
  maxBlocksPerTick?: number;
  maxGenerationStepsPerTick?: number;
}

interface MazeScanRecord {
  label: string;
  origin: { x: number; y: number; z: number };
  size: [number, number, number];
  total: number;
  nonSentinel: number;
  rows: number;
  rowsLogged: boolean;
}

interface MazeCancelRecord {
  label: string;
  tag: string;
  tick?: number;
  phase?: string;
  blocksWritten?: number;
  totalBlocks?: number;
  generationSteps?: number | null;
}

interface MazeConcStep {
  tick: number;
  changed: string[];
  blocksDelta: number;
  generationDelta: number;
  jobs: Array<Record<string, unknown>>;
}

interface MazeConcSummary {
  startTick: number;
  endTick: number;
  elapsedTicks: number;
  observedTicks: number;
  maxBlocksPerTickTotal: number;
  maxGenerationStepsPerTickTotal: number;
}

interface MazeParsed {
  world: Record<string, unknown> | null;
  areas: Array<Record<string, unknown>>;
  chunks: Array<Record<string, unknown>>;
  fills: Array<Record<string, unknown>>;
  starts: Record<string, MazeStartRecord>;
  dones: Record<string, MazeDoneRecord[]>;
  errors: Record<string, MazeErrorRecord[]>;
  progress: Record<string, Array<Record<string, unknown>>>;
  timings: Record<string, MazeTimingRecord>;
  scans: Record<string, MazeScanRecord>;
  rows: Record<string, Map<string, string>>;
  cancels: Record<string, MazeCancelRecord[]>;
  concSteps: MazeConcStep[];
  concSummary: MazeConcSummary | null;
  complete?: string;
  parseErrors: string[];
}

export interface MazeSiteReport {
  label: string;
  paramsKey: string;
  params: MazeParams;
  origin: MazeVec3;
  modelCells: number;
  localGenerationMs: number;
  syncGenerationMs: number;
  maxStepMs: number;
  stepCount: number;
  stepTotalMs: number;
  steppedMatchesSync: boolean;
  allocatedChunks: number;
  cellsByteLength: number;
  allocationNote: string;
  localBfsPathLength: number | null;
  actualBfsPathLength: number | null;
  expectedAnchors: { entrance: number[]; exit: number[] };
  bdsAnchors: { entrance: number[] | null; exit: number[] | null };
  bounds: unknown;
  stats: Record<string, unknown> | undefined;
  progress: Record<string, unknown> | undefined;
  timing: MazeTimingRecord | null;
  maxBlocksPerTick: number | null;
  maxGenerationStepsPerTick: number | null;
  elapsedTicks: number | null;
  totalTicks: number | null;
  actualSha256: string;
  expectedSha256: string;
  ok: boolean;
  differences: string[];
}

export interface MazeTranslationReport {
  ok: boolean;
  sameLayout: boolean;
  anchorDeltaOk: boolean;
  differences: string[];
}

export interface MazeCancelGenReport {
  ok: boolean;
  code?: string;
  prePhase?: string;
  generationSteps?: number | null;
  fillCalls?: number;
  blocksWritten?: number;
  scanTotal?: number;
  scanNonSentinel?: number;
  progressStable: boolean;
  differences: string[];
}

export interface MazeCancelWriteReport {
  ok: boolean;
  code?: string;
  prePhase?: string;
  preBlocksWritten?: number | null;
  changedCells: number;
  scanBeforeAfterEqual: boolean;
  progressStable: boolean;
  differences: string[];
}

export interface MazeConcurrencyReport {
  ok: boolean;
  singleJobPerTick: boolean;
  rotationObserved: boolean;
  changedSequence: string[];
  observedTicks: number;
  maxBlocksPerTickTotal: number;
  maxGenerationStepsPerTickTotal: number;
  allowedBlocksPerTick: number | null;
  allowedGenerationStepsPerTick: number | null;
  differences: string[];
}

export interface MazeReport {
  ok: boolean;
  worldLoad: Record<string, unknown> | null;
  localGenerationEnvironment: string;
  allocationAccounting: string;
  local: Record<
    string,
    {
      params: MazeParams;
      cells: number;
      bfsPathLength: number | null;
      generationMs: number;
      syncGenerationMs: number;
      stepCount: number;
      maxStepMs: number;
      stepTotalMs: number;
      steppedMatchesSync: boolean;
      allocatedChunks: number;
      cellsByteLength: number;
      allocationNote: string;
      validation: string[];
    }
  >;
  seedDiffers: boolean;
  successes: Record<string, MazeSiteReport>;
  translation: MazeTranslationReport;
  cancelGeneration: MazeCancelGenReport;
  cancelWrite: MazeCancelWriteReport;
  concurrency: MazeConcurrencyReport;
  timingEnvironment: string;
  completeMarker?: string;
  parseErrors: string[];
  failures: string[];
}

function parseAnchorLocal(value: unknown): number[] | null {
  if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((v) => typeof v === 'number'))
    return value.slice(0, 3) as number[];
  if (value && typeof value === 'object') {
    const point = value as { x?: unknown; y?: unknown; z?: unknown };
    if (
      typeof point.x === 'number' &&
      typeof point.y === 'number' &&
      typeof point.z === 'number'
    )
      return [point.x, point.y, point.z];
  }
  return null;
}

function parseWorldAnchor(value: unknown): [number, number, number] | null {
  const parsed = parseAnchorLocal(value);
  if (!parsed) return null;
  return [parsed[0], parsed[1], parsed[2]];
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function buildCharMap(model: NormalizedModel): {
  map: Map<string, string>;
  unknown: string[];
} {
  const map = new Map<string, string>();
  const unknown: string[] = [];
  for (const cell of model.cells) {
    const [x, y, z, typeId] = JSON.parse(cell) as [number, number, number, string, unknown];
    const ch = mazeCharForBlock(typeId);
    if (ch === '?') unknown.push(`${x},${y},${z}=${typeId}`);
    map.set(cellKey(x, y, z), ch);
  }
  return { map, unknown };
}

function bfsPath(
  chars: Map<string, string>,
  width: number,
  depth: number,
  entrance: number[],
  exit: number[],
): number | null {
  if (entrance[1] !== 1 || exit[1] !== 1) return null;
  const start = `${entrance[0]},1,${entrance[2]}`;
  const goal = `${exit[0]},1,${exit[2]}`;
  if (chars.get(start) !== 'a' || chars.get(goal) !== 'a') return null;
  const visited = new Set<string>([start]);
  const queue: Array<{ x: number; z: number; d: number }> = [
    { x: entrance[0]!, z: entrance[2]!, d: 0 },
  ];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    if (`${current.x},1,${current.z}` === goal) return current.d;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = current.x + dx;
      const nz = current.z + dz;
      if (nx < 0 || nx >= width || nz < 0 || nz >= depth) continue;
      const key = `${nx},1,${nz}`;
      if (visited.has(key) || chars.get(key) !== 'a') continue;
      visited.add(key);
      queue.push({ x: nx, z: nz, d: current.d + 1 });
    }
  }
  return null;
}

function validateLocalMaze(
  params: MazeParams,
  model: NormalizedModel,
  charMap: Map<string, string>,
  unknownBlocks: string[],
  anchors: { entrance: number[]; exit: number[] } | null,
): { differences: string[]; bfsPathLength: number | null } {
  const differences: string[] = [];
  const size = mazeSize(params);
  const volume = size[0] * size[1] * size[2];
  const coversBox =
    model.bounds.min.length === 3 &&
    model.bounds.max.length === 3 &&
    model.bounds.min.every((value) => value === 0) &&
    model.bounds.max.every((value, index) => value >= size[index]!);
  if (!coversBox)
    differences.push(`声明 bounds 未覆盖参数整盒 ${JSON.stringify({ min: [0, 0, 0], max: [...size] })}：${JSON.stringify(model.bounds)}`);
  if (model.cellCount !== volume)
    differences.push(`格数 ${model.cellCount} != 整盒体积 ${volume}`);
  if (charMap.size !== volume)
    differences.push(`坐标覆盖 ${charMap.size} != 整盒体积 ${volume}`);
  if (unknownBlocks.length)
    differences.push(`出现未知方块：${JSON.stringify(unknownBlocks.slice(0, 5))}`);

  let badFloor = 0;
  let badHeight = 0;
  let mixedColumns = 0;
  for (let x = 0; x < size[0]; x++) {
    for (let z = 0; z < size[2]; z++) {
      const floor = charMap.get(cellKey(x, 0, z));
      if (floor !== 's') badFloor++;
      let columnChar: string | undefined;
      for (let y = 1; y < size[1]; y++) {
        const ch = charMap.get(cellKey(x, y, z));
        if (ch !== 'a' && ch !== 'b') badHeight++;
        if (columnChar === undefined) columnChar = ch;
        else if (ch !== columnChar) mixedColumns++;
      }
    }
  }
  if (badFloor) differences.push(`y=0 地面非 stone 的列数：${badFloor}`);
  if (badHeight) differences.push(`y>=1 非 air/stone_bricks 的格数：${badHeight}`);
  if (mixedColumns) differences.push(`同一列 y>=1 路径/墙不一致的数量：${mixedColumns}`);

  let pathLength: number | null = null;
  if (!anchors) differences.push('generateBuilding 结果缺少 anchors.entrance/exit');
  else {
    for (const [name, anchor] of [
      ['entrance', anchors.entrance],
      ['exit', anchors.exit],
    ] as const) {
      if (anchor.length < 3 || anchor.some((n) => !Number.isInteger(n)))
        differences.push(`${name} 锚点不是整数坐标：${JSON.stringify(anchor)}`);
      if (anchor[1] !== 1)
        differences.push(`${name} 锚点 y 应为 1：${JSON.stringify(anchor)}`);
      if (
        anchor[0] < 0 ||
        anchor[0] >= size[0] ||
        anchor[2] < 0 ||
        anchor[2] >= size[2]
      )
        differences.push(`${name} 锚点超出水平范围：${JSON.stringify(anchor)}`);
      if (charMap.get(cellKey(anchor[0], 1, anchor[2])) !== 'a')
        differences.push(`${name} 锚点不是路径显式 air：${JSON.stringify(anchor)}`);
    }
    pathLength = bfsPath(charMap, params.width, params.depth, anchors.entrance, anchors.exit);
    if (pathLength === null) differences.push('entrance 到 exit 无 y=1 空气路径连通');
  }
  return { differences, bfsPathLength: pathLength };
}

const ALLOCATION_NOTE =
  'allocatedChunks = Structure.chunks.size; cellsByteLength = sum of chunk.cells(16^3 Uint16Array).byteLength; excludes JS object/Map/palette overhead';

function measureAllocatedChunks(generatedWorld: unknown): {
  allocatedChunks: number;
  cellsByteLength: number;
} {
  const chunks = (generatedWorld as { chunks?: unknown } | null)?.chunks;
  if (!(chunks instanceof Map))
    throw new Error('generated world does not expose a chunks Map for allocation accounting');
  let allocatedChunks = 0;
  let cellsByteLength = 0;
  for (const chunk of chunks.values()) {
    allocatedChunks++;
    const cells = (chunk as { cells?: { byteLength?: unknown } } | null)?.cells;
    if (!cells || typeof cells.byteLength !== 'number')
      throw new Error('allocated chunk is missing Uint16Array cells.byteLength');
    cellsByteLength += cells.byteLength;
  }
  return { allocatedChunks, cellsByteLength };
}

function measureSteppedGeneration(
  definition: unknown,
  params: MazeParams,
): {
  result: unknown;
  stepCount: number;
  maxStepMs: number;
  totalStepMs: number;
} {
  const iterator = generateBuildingSteps(
    definition as Parameters<typeof generateBuildingSteps>[0],
    { ...params },
  );
  let stepCount = 0;
  let maxStepMs = 0;
  let totalStepMs = 0;
  let result: unknown;
  for (;;) {
    const started = performance.now();
    const next = iterator.next();
    const stepMs = performance.now() - started;
    stepCount++;
    totalStepMs += stepMs;
    if (stepMs > maxStepMs) maxStepMs = stepMs;
    if (next.done) {
      result = next.value;
      break;
    }
  }
  return { result, stepCount, maxStepMs, totalStepMs };
}

function normalizeAnchorRecord(value: unknown): Record<string, number[] | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const result: Record<string, number[] | null> = {};
  for (const key of Object.keys(source).sort()) result[key] = parseAnchorLocal(source[key]);
  return result;
}

function compareSteppedWithSync(
  syncGenerated: unknown,
  syncModel: NormalizedModel,
  syncAnchors: { entrance: number[]; exit: number[] } | null,
  steppedResult: unknown,
  stepCount: number,
): string[] {
  const differences: string[] = [];
  const steppedModel = normalizeGenerated(steppedResult as Parameters<typeof normalizeGenerated>[0]);
  if (stepCount < 2)
    differences.push(`generateBuildingSteps 仅 ${stepCount} 步，未形成协作分步`);
  if (JSON.stringify(steppedModel.cells) !== JSON.stringify(syncModel.cells))
    differences.push('generateBuildingSteps 结果与同步 generateBuilding 逐格不一致');
  if (JSON.stringify(steppedModel.bounds) !== JSON.stringify(syncModel.bounds))
    differences.push(
      `generateBuildingSteps bounds 与同步不一致：${JSON.stringify(steppedModel.bounds)} vs ${JSON.stringify(syncModel.bounds)}`,
    );
  if (JSON.stringify(steppedModel.args) !== JSON.stringify(syncModel.args))
    differences.push('generateBuildingSteps args 与同步不一致');
  const steppedAnchorsRaw = (steppedResult as { anchors?: unknown } | null)?.anchors;
  const steppedAnchors = normalizeAnchorRecord(steppedAnchorsRaw);
  const syncAnchorRecord = normalizeAnchorRecord(syncGenerated && typeof syncGenerated === 'object'
    ? (syncGenerated as { anchors?: unknown }).anchors
    : undefined);
  if (JSON.stringify(steppedAnchors) !== JSON.stringify(syncAnchorRecord))
    differences.push('generateBuildingSteps anchors 与同步 generateBuilding 不一致');
  if (
    syncAnchors &&
    (JSON.stringify(steppedAnchors.entrance ?? null) !== JSON.stringify(syncAnchors.entrance) ||
      JSON.stringify(steppedAnchors.exit ?? null) !== JSON.stringify(syncAnchors.exit))
  )
    differences.push('generateBuildingSteps entrance/exit 锚点与同步结果不一致');
  return differences;
}

export function createMazeLocalData(
  generateBuilding: GenerateBuildingFn,
  definition: unknown,
): MazeLocalData {
  const models: Record<string, MazeLocalModel> = {};
  const failures: string[] = [];
  const environment =
    'Bun host performance.now(): sync generateBuilding ms + generateBuildingSteps per-next ms/maxStepMs/stepCount; not BDS/in-game timing';
  for (const [key, params] of Object.entries(MAZE_PARAM_SETS)) {
    const started = performance.now();
    const generated = generateBuilding(definition, { ...params });
    const generationMs = performance.now() - started;
    const model = normalizeGenerated(generated as Parameters<typeof normalizeGenerated>[0]);
    const anchorsRaw = generated.anchors as
      | { entrance?: unknown; exit?: unknown }
      | undefined;
    const entranceRaw = anchorsRaw?.entrance;
    const exitRaw = anchorsRaw?.exit;
    const entrance = parseAnchorLocal(entranceRaw);
    const exit = parseAnchorLocal(exitRaw);
    const anchors = entrance && exit ? { entrance, exit } : null;
    const { map, unknown } = buildCharMap(model);
    const validation = validateLocalMaze(params, model, map, unknown, anchors);
    const extraDifferences: string[] = [];

    const stepped = measureSteppedGeneration(definition, params);
    const stepDifferences = compareSteppedWithSync(
      generated,
      model,
      anchors,
      stepped.result,
      stepped.stepCount,
    );
    extraDifferences.push(...stepDifferences);

    let allocatedChunks = 0;
    let cellsByteLength = 0;
    try {
      const allocation = measureAllocatedChunks(generated.world);
      allocatedChunks = allocation.allocatedChunks;
      cellsByteLength = allocation.cellsByteLength;
      if (allocatedChunks < 1) extraDifferences.push('模型未分配任何 chunk');
      if (cellsByteLength !== allocatedChunks * 16 * 16 * 16 * 2)
        extraDifferences.push(
          `cells.byteLength 总和 ${cellsByteLength} != chunks*8192 (${allocatedChunks * 8192})`,
        );
    } catch (error) {
      extraDifferences.push(
        `模型占用统计失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const allDifferences = [...validation.differences, ...extraDifferences];
    failures.push(...allDifferences.map((d) => `${key}: ${d}`));
    const steppedMatchesSync = stepDifferences.length === 0;
    const localMetrics: MazeLocalMetrics = {
      params,
      cells: model.cellCount,
      bfsPathLength: validation.bfsPathLength,
      syncGenerationMs: generationMs,
      stepCount: stepped.stepCount,
      maxStepMs: stepped.maxStepMs,
      stepTotalMs: stepped.totalStepMs,
      steppedMatchesSync,
      allocatedChunks,
      cellsByteLength,
      allocationNote: ALLOCATION_NOTE,
      environment,
    };
    models[key] = {
      key,
      params,
      model,
      anchors,
      charMap: map,
      bfsPathLength: validation.bfsPathLength,
      validation: allDifferences,
      generationMs,
      syncGenerationMs: generationMs,
      stepCount: stepped.stepCount,
      maxStepMs: stepped.maxStepMs,
      stepTotalMs: stepped.totalStepMs,
      steppedMatchesSync,
      allocatedChunks,
      cellsByteLength,
      allocationNote: ALLOCATION_NOTE,
      localMetrics,
    };
  }
  const seedDiffers =
    JSON.stringify(models.mazeA!.model.cells) !== JSON.stringify(models.seedDiff!.model.cells);
  if (!seedDiffers) failures.push('不同种子 seedDiff 生成了完全相同模型');
  const normalized: Record<string, MazeNormalizedModel> = {};
  for (const [key, value] of Object.entries(models)) {
    normalized[key] = {
      ...value.model,
      stepCount: value.stepCount,
      maxStepMs: value.maxStepMs,
      stepTotalMs: value.stepTotalMs,
      syncGenerationMs: value.syncGenerationMs,
      steppedMatchesSync: value.steppedMatchesSync,
      allocatedChunks: value.allocatedChunks,
      cellsByteLength: value.cellsByteLength,
      allocationNote: value.allocationNote,
      localMetrics: value.localMetrics,
    };
  }
  return {
    models,
    normalized,
    seedDiffers,
    failures,
    environment,
  };
}

function parseMazeMarkers(log: string): MazeParsed {
  const parsed: MazeParsed = {
    world: null,
    areas: [],
    chunks: [],
    fills: [],
    starts: {},
    dones: {},
    errors: {},
    progress: {},
    timings: {},
    scans: {},
    rows: {},
    cancels: {},
    concSteps: [],
    concSummary: null,
    parseErrors: [],
  };
  const prefix = `${MAZE_MARKER}|`;
  for (const rawLine of log.split(/\r?\n/)) {
    const clean = rawLine
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/§[0-9a-fk-or]/gi, '')
      .trim();
    const index = clean.indexOf(prefix);
    if (index < 0) continue;
    const rest = clean.slice(index + prefix.length);
    const separator = rest.indexOf('|');
    const kind = separator < 0 ? rest : rest.slice(0, separator);
    const payloadText = separator < 0 ? '' : rest.slice(separator + 1);
    if (kind === 'complete') {
      parsed.complete = payloadText.trim();
      continue;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(payloadText) as Record<string, unknown>;
    } catch (error) {
      parsed.parseErrors.push(`无法解析 ${kind} 标记：${String(error)}`);
      continue;
    }
    if (kind === 'world') parsed.world = payload;
    else if (kind === 'area') parsed.areas.push(payload);
    else if (kind === 'chunk') parsed.chunks.push(payload);
    else if (kind === 'fill') parsed.fills.push(payload);
    else if (kind === 'start') parsed.starts[String(payload.label)] = payload as unknown as MazeStartRecord;
    else if (kind === 'done') {
      const label = String(payload.label);
      (parsed.dones[label] ??= []).push(payload as unknown as MazeDoneRecord);
    } else if (kind === 'error') {
      const label = String(payload.label);
      (parsed.errors[label] ??= []).push(payload as unknown as MazeErrorRecord);
    } else if (kind === 'progress') {
      const label = String(payload.label);
      (parsed.progress[label] ??= []).push(payload);
    } else if (kind === 'timing') {
      parsed.timings[String(payload.label)] = payload as unknown as MazeTimingRecord;
    } else if (kind === 'scan') {
      parsed.scans[String(payload.label)] = payload as unknown as MazeScanRecord;
    } else if (kind === 'row') {
      const label = String(payload.label);
      const map = parsed.rows[label] ?? (parsed.rows[label] = new Map());
      map.set(`${String(payload.y)},${String(payload.z)}`, String(payload.chars ?? ''));
    } else if (kind === 'cancel') {
      const label = String(payload.label);
      (parsed.cancels[label] ??= []).push(payload as unknown as MazeCancelRecord);
    } else if (kind === 'conc-step') parsed.concSteps.push(payload as unknown as MazeConcStep);
    else if (kind === 'conc-summary') parsed.concSummary = payload as unknown as MazeConcSummary;
  }
  return parsed;
}

export { parseMazeMarkers };

function sha256Chars(map: Map<string, string>): string {
  const lines = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}|${v}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function decodeRows(
  label: string,
  parsed: MazeParsed,
  site: Pick<MazeSite, 'origin'>,
): { map: Map<string, string>; differences: string[] } {
  const differences: string[] = [];
  const map = new Map<string, string>();
  const scan = parsed.scans[label];
  if (!scan) return { map, differences: [`缺少 scan 标记 ${label}`] };
  const params = MAZE_PARAM_SETS[siteParamsKey(site as MazeSite)];
  const size = mazeSize(params);
  if (
    scan.origin?.x !== site.origin.x ||
    scan.origin?.y !== site.origin.y ||
    scan.origin?.z !== site.origin.z ||
    scan.size?.[0] !== size[0] ||
    scan.size?.[1] !== size[1] ||
    scan.size?.[2] !== size[2]
  )
    differences.push(`scan origin/size 与站点不符 ${JSON.stringify(scan)}`);
  const rows = parsed.rows[label] ?? new Map<string, string>();
  let total = 0;
  let nonSentinel = 0;
  for (let y = 0; y < size[1]; y++) {
    for (let z = 0; z < size[2]; z++) {
      const chars = rows.get(`${y},${z}`);
      if (chars === undefined) {
        differences.push(`缺少 row ${label} y=${y} z=${z}`);
        continue;
      }
      if (chars.length !== size[0]) {
        differences.push(`row 长度不符 ${label} y=${y} z=${z}: ${chars.length} != ${size[0]}`);
        continue;
      }
      for (let x = 0; x < size[0]; x++) {
        const ch = chars[x]!;
        map.set(cellKey(x, y, z), ch);
        total++;
        if (ch !== 'g') nonSentinel++;
      }
    }
  }
  if (total !== scan.total) differences.push(`scan total ${scan.total} != 解码 ${total}`);
  if (nonSentinel !== scan.nonSentinel)
    differences.push(`scan nonSentinel ${scan.nonSentinel} != 解码 ${nonSentinel}`);
  if (scan.total !== size[0] * size[1] * size[2])
    differences.push(`scan total ${scan.total} != 体积 ${size[0] * size[1] * size[2]}`);
  return { map, differences };
}

function siteParamsKey(site: MazeSite): keyof typeof MAZE_PARAM_SETS {
  return site.paramsKey;
}

function compareCharMaps(
  expected: Map<string, string>,
  actual: Map<string, string>,
): { differences: string[]; mismatches: number } {
  const differences: string[] = [];
  let mismatches = 0;
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const [key, expectedValue] of expected) {
    const actualValue = actual.get(key);
    if (actualValue === undefined) {
      mismatches++;
      if (missing.length < 8) missing.push(key);
    } else if (actualValue !== expectedValue) {
      mismatches++;
      if (wrong.length < 8) wrong.push(`${key}:${expectedValue}->${actualValue}`);
    }
  }
  const extra: string[] = [];
  for (const key of actual.keys()) {
    if (!expected.has(key)) {
      mismatches++;
      if (extra.length < 8) extra.push(key);
    }
  }
  if (missing.length) differences.push(`缺少格示例 ${JSON.stringify(missing)}`);
  if (wrong.length) differences.push(`格值不一致示例 ${JSON.stringify(wrong)}`);
  if (extra.length) differences.push(`多出格示例 ${JSON.stringify(extra)}`);
  return { differences, mismatches };
}

function expectedWorldAnchor(local: number[], origin: MazeVec3): number[] {
  return [origin.x + local[0], origin.y + local[1], origin.z + local[2]];
}

function anchorsEqual(actual: unknown, expected: number[]): boolean {
  const parsed = parseWorldAnchor(actual);
  return Boolean(parsed && parsed.every((value, index) => value === expected[index]));
}

function evaluateSuccessSite(
  parsed: MazeParsed,
  localData: MazeLocalData,
  site: MazeSite,
): MazeSiteReport {
  const label = site.label;
  const params = MAZE_PARAM_SETS[site.paramsKey];
  const local = localData.models[site.paramsKey]!;
  const differences: string[] = [];
  const start = parsed.starts[label];
  if (!start) differences.push('缺少 start 标记');
  else {
    const expectedBounds = mazeSiteBounds(site);
    if (JSON.stringify(start.allowedBounds) !== JSON.stringify(expectedBounds))
      differences.push(`allowedBounds 不符：${JSON.stringify(start.allowedBounds)}`);
  }
  const errors = parsed.errors[label] ?? [];
  const dones = parsed.dones[label] ?? [];
  if (errors.length) differences.push(`出现 error：${JSON.stringify(errors.map((e) => e.code ?? e.message))}`);
  if (dones.length !== 1) differences.push(`done 数量 ${dones.length}`);
  const done = dones[0];
  const expectedBounds = mazeSiteBounds(site);
  if (done) {
    if (JSON.stringify(done.bounds) !== JSON.stringify(expectedBounds))
      differences.push(`done.bounds 不符：${JSON.stringify(done.bounds)}`);
    const stats = done.stats as Record<string, unknown> | undefined;
    if (!stats) differences.push('done 缺少 stats');
    else {
      if (stats.blocksWritten !== local.model.cellCount)
        differences.push(`stats.blocksWritten=${String(stats.blocksWritten)} != ${local.model.cellCount}`);
      if (typeof stats.fillCalls !== 'number' || stats.fillCalls < 1)
        differences.push(`stats.fillCalls 非法：${String(stats.fillCalls)}`);
      if (stats.retries !== 0) differences.push(`stats.retries 应为 0：${String(stats.retries)}`);
      if (typeof stats.ticks !== 'number' || stats.ticks < 1)
        differences.push(`stats.ticks 非法：${String(stats.ticks)}`);
    }
    const progress = done.progress as Record<string, unknown> | undefined;
    if (!progress) differences.push('done 缺少 progress');
    else {
      if (progress.phase !== 'done') differences.push(`progress.phase=${String(progress.phase)}`);
      if (progress.blocksWritten !== local.model.cellCount)
        differences.push(`progress.blocksWritten=${String(progress.blocksWritten)} != ${local.model.cellCount}`);
      if (progress.totalBlocks !== local.model.cellCount)
        differences.push(`progress.totalBlocks=${String(progress.totalBlocks)} != ${local.model.cellCount}`);
      if (typeof progress.generationSteps !== 'number' || progress.generationSteps < 0)
        differences.push(`progress.generationSteps 非法：${String(progress.generationSteps)}`);
    }
  }
  const localAnchors = local.anchors;
  let bdsAnchors: { entrance: number[] | null; exit: number[] | null } = { entrance: null, exit: null };
  if (done && localAnchors) {
    const rawAnchors = done.anchors as { entrance?: unknown; exit?: unknown } | null | undefined;
    const expectedEntrance = expectedWorldAnchor(localAnchors.entrance, site.origin);
    const expectedExit = expectedWorldAnchor(localAnchors.exit, site.origin);
    if (!anchorsEqual(rawAnchors?.entrance, expectedEntrance))
      differences.push(`entrance 世界锚点不符：expected=${JSON.stringify(expectedEntrance)} actual=${JSON.stringify(rawAnchors?.entrance)}`);
    if (!anchorsEqual(rawAnchors?.exit, expectedExit))
      differences.push(`exit 世界锚点不符：expected=${JSON.stringify(expectedExit)} actual=${JSON.stringify(rawAnchors?.exit)}`);
    bdsAnchors = {
      entrance: parseWorldAnchor(rawAnchors?.entrance),
      exit: parseWorldAnchor(rawAnchors?.exit),
    };
  }
  const decoded = decodeRows(label, parsed, site);
  differences.push(...decoded.differences);
  const compared = compareCharMaps(local.charMap, decoded.map);
  differences.push(...compared.differences);
  let actualBfs: number | null = null;
  if (localAnchors) {
    actualBfs = bfsPath(
      decoded.map,
      params.width,
      params.depth,
      localAnchors.entrance,
      localAnchors.exit,
    );
    if (actualBfs === null) differences.push('BDS 实际回读中 entrance 到 exit 无空气路径');
  }
  const timing = parsed.timings[label] ?? null;
  const startLimits = start?.limits as Record<string, number> | undefined;
  if (!timing) differences.push('缺少 timing 标记');
  else {
    if (
      timing.maxBlocksPerTick !== undefined &&
      startLimits?.blocksPerTick !== undefined &&
      timing.maxBlocksPerTick > startLimits.blocksPerTick
    )
      differences.push(
        `maxBlocksPerTick=${timing.maxBlocksPerTick} > limits.blocksPerTick=${startLimits.blocksPerTick}`,
      );
    if (
      timing.maxGenerationStepsPerTick !== undefined &&
      startLimits?.stepsPerTick !== undefined &&
      timing.maxGenerationStepsPerTick > startLimits.stepsPerTick
    )
      differences.push(
        `maxGenerationStepsPerTick=${timing.maxGenerationStepsPerTick} > limits.stepsPerTick=${startLimits.stepsPerTick}`,
      );
  }
  const stats = done?.stats as Record<string, unknown> | undefined;
  const totalTicks = typeof stats?.ticks === 'number' ? stats.ticks : null;
  return {
    label,
    paramsKey: site.paramsKey,
    params,
    origin: site.origin,
    modelCells: local.model.cellCount,
    localGenerationMs: local.generationMs,
    syncGenerationMs: local.syncGenerationMs,
    maxStepMs: local.maxStepMs,
    stepCount: local.stepCount,
    stepTotalMs: local.stepTotalMs,
    steppedMatchesSync: local.steppedMatchesSync,
    allocatedChunks: local.allocatedChunks,
    cellsByteLength: local.cellsByteLength,
    allocationNote: local.allocationNote,
    localBfsPathLength: local.bfsPathLength,
    actualBfsPathLength: actualBfs,
    expectedAnchors: localAnchors ?? { entrance: [], exit: [] },
    bdsAnchors,
    bounds: done?.bounds,
    stats,
    progress: done?.progress,
    timing,
    maxBlocksPerTick: timing?.maxBlocksPerTick ?? null,
    maxGenerationStepsPerTick: timing?.maxGenerationStepsPerTick ?? null,
    elapsedTicks: timing?.elapsedTicks ?? null,
    totalTicks,
    actualSha256: sha256Chars(decoded.map),
    expectedSha256: sha256Chars(local.charMap),
    ok: differences.length === 0,
    differences,
  };
}

export function evaluateMaze(
  parsed: MazeParsed,
  localData: MazeLocalData | undefined,
): { report: MazeReport; failures: string[]; gameDone: boolean; successMarker?: string } {
  const failures: string[] = [];
  if (parsed.parseErrors.length) failures.push(`M3 标记解析失败：${parsed.parseErrors.join('; ')}`);
  if (!localData) {
    failures.push('缺少本地 maze 模型数据');
    throw new Error(failures.join('; '));
  }
  failures.push(...localData.failures);
  if (!parsed.world) failures.push('缺少 worldLoad 标记');
  for (const area of MAZE_TICKING_AREAS) {
    if (!parsed.areas.find((entry) => entry.name === area.name && entry.ok === true))
      failures.push(`tickingarea ${area.name} 未添加成功`);
    if (!parsed.chunks.find((entry) => entry.name === area.name && entry.ok === true))
      failures.push(`tickingarea ${area.name} 区块未就绪`);
  }
  for (const site of Object.values(MAZE_SITES)) {
    if (!parsed.fills.find((entry) => entry.label === site.label && entry.ok === true))
      failures.push(`哨兵填充未成功：${site.label}`);
  }

  const successes: Record<string, MazeSiteReport> = {};
  for (const site of [
    MAZE_SITES.mazeA,
    MAZE_SITES.mazeB,
    MAZE_SITES.mazeTranslate,
    MAZE_SITES.conc1,
    MAZE_SITES.conc2,
  ] as MazeSite[]) {
    const report = evaluateSuccessSite(parsed, localData, site);
    successes[site.label] = report;
    if (!report.ok)
      failures.push(`站点 ${site.label} 失败：${report.differences.join('; ')}`);
  }

  // Translation reproduction: same local layout and origin-shifted anchors.
  const translationDiffs: string[] = [];
  const siteA = MAZE_SITES.mazeA;
  const siteT = MAZE_SITES.mazeTranslate;
  const rowsA = parsed.rows.mazeA;
  const rowsT = parsed.rows.mazeTranslate;
  let sameLayout = false;
  if (!rowsA || !rowsT) translationDiffs.push('缺少 mazeA/mazeTranslate 回读行');
  else {
    const mapA = decodeRows('mazeA', parsed, siteA).map;
    const mapT = decodeRows('mazeTranslate', parsed, siteT).map;
    const diff = compareCharMaps(mapA, mapT);
    sameLayout = diff.mismatches === 0;
    if (!sameLayout) translationDiffs.push(`平移布局不一致：${diff.differences.join('; ')}`);
  }
  let anchorDeltaOk = false;
  const repA = successes.mazeA;
  const repT = successes.mazeTranslate;
  if (
    repA?.bdsAnchors.entrance &&
    repA.bdsAnchors.exit &&
    repT?.bdsAnchors.entrance &&
    repT.bdsAnchors.exit
  ) {
    const dx = siteT.origin.x - siteA.origin.x;
    const dy = siteT.origin.y - siteA.origin.y;
    const dz = siteT.origin.z - siteA.origin.z;
    const entranceOk =
      repT.bdsAnchors.entrance[0] - repA.bdsAnchors.entrance[0] === dx &&
      repT.bdsAnchors.entrance[1] - repA.bdsAnchors.entrance[1] === dy &&
      repT.bdsAnchors.entrance[2] - repA.bdsAnchors.entrance[2] === dz;
    const exitOk =
      repT.bdsAnchors.exit[0] - repA.bdsAnchors.exit[0] === dx &&
      repT.bdsAnchors.exit[1] - repA.bdsAnchors.exit[1] === dy &&
      repT.bdsAnchors.exit[2] - repA.bdsAnchors.exit[2] === dz;
    anchorDeltaOk = entranceOk && exitOk;
    if (!anchorDeltaOk) translationDiffs.push('平移后世界锚点差值不等于 origin 差值');
  } else translationDiffs.push('缺少平移前后锚点');
  const translation: MazeTranslationReport = {
    ok: sameLayout && anchorDeltaOk && repA.ok && repT.ok,
    sameLayout,
    anchorDeltaOk,
    differences: translationDiffs,
  };
  if (!translation.ok) failures.push(`平移复现失败：${translation.differences.join('; ')}`);

  // Cancel during generation: zero writes (all sentinel) and CANCELLED.
  const cancelGenDiffs: string[] = [];
  const cgBefore = parsed.cancels.cancelGen?.find((entry) => entry.tag === 'before');
  const cgAfterReject = parsed.cancels.cancelGen?.find((entry) => entry.tag === 'after-reject');
  const cgAfterWait = parsed.cancels.cancelGen?.find((entry) => entry.tag === 'after-wait');
  const cgErrors = parsed.errors.cancelGen ?? [];
  const cgDones = parsed.dones.cancelGen ?? [];
  const cgScan = parsed.scans.cancelGen;
  const cgParams = MAZE_PARAM_SETS.cancelGen;
  const cgSize = mazeSize(cgParams);
  const cgVolume = cgSize[0] * cgSize[1] * cgSize[2];
  if (cgDones.length) cancelGenDiffs.push('取消计算作业意外成功');
  if (cgErrors.length !== 1) cancelGenDiffs.push(`cancelGen error 数量 ${cgErrors.length}`);
  const cgError = cgErrors[0];
  if (cgError && cgError.code !== 'CANCELLED')
    cancelGenDiffs.push(`cancelGen 期望 CANCELLED 实际 ${String(cgError.code)}`);
  if (!cgBefore || cgBefore.phase !== 'generating' || !(Number(cgBefore.generationSteps) > 0))
    cancelGenDiffs.push(`取消前不在 generating/generationSteps>0：${JSON.stringify(cgBefore)}`);
  const cgStats = cgError?.stats as Record<string, unknown> | undefined;
  if (!cgStats || cgStats.fillCalls !== 0 || cgStats.blocksWritten !== 0)
    cancelGenDiffs.push(`取消计算 stats 应为零写入：${JSON.stringify(cgStats)}`);
  if (!cgScan) cancelGenDiffs.push('缺少 cancelGen scan');
  else {
    if (cgScan.total !== cgVolume) cancelGenDiffs.push(`cancelGen scan.total ${cgScan.total} != ${cgVolume}`);
    if (cgScan.nonSentinel !== 0)
      cancelGenDiffs.push(`取消计算出现非哨兵写入：${cgScan.nonSentinel}`);
  }
  const cgStable =
    Boolean(cgAfterReject && cgAfterWait) &&
    cgAfterReject?.phase === cgAfterWait?.phase &&
    cgAfterReject?.blocksWritten === cgAfterWait?.blocksWritten &&
    cgAfterReject?.generationSteps === cgAfterWait?.generationSteps;
  if (!cgStable) cancelGenDiffs.push('cancelGen 取消后 progress 不稳定');
  const cancelGeneration: MazeCancelGenReport = {
    ok: cancelGenDiffs.length === 0,
    code: cgError?.code,
    prePhase: cgBefore?.phase,
    generationSteps: cgBefore?.generationSteps ?? null,
    fillCalls: typeof cgStats?.fillCalls === 'number' ? cgStats.fillCalls : undefined,
    blocksWritten: typeof cgStats?.blocksWritten === 'number' ? cgStats.blocksWritten : undefined,
    scanTotal: cgScan?.total,
    scanNonSentinel: cgScan?.nonSentinel,
    progressStable: cgStable,
    differences: cancelGenDiffs,
  };
  if (!cancelGeneration.ok)
    failures.push(`取消计算失败：${cancelGenDiffs.join('; ')}`);

  // Cancel during writing: partial expected cells, then no further changes.
  const cancelWriteDiffs: string[] = [];
  const cwBefore = parsed.cancels.cancelWrite?.find((entry) => entry.tag === 'before');
  const cwAfterReject = parsed.cancels.cancelWrite?.find((entry) => entry.tag === 'after-reject');
  const cwAfterWait = parsed.cancels.cancelWrite?.find((entry) => entry.tag === 'after-wait');
  const cwErrors = parsed.errors.cancelWrite ?? [];
  const cwDones = parsed.dones.cancelWrite ?? [];
  if (cwDones.length) cancelWriteDiffs.push('取消写入作业意外成功');
  if (cwErrors.length !== 1) cancelWriteDiffs.push(`cancelWrite error 数量 ${cwErrors.length}`);
  const cwError = cwErrors[0];
  if (cwError && cwError.code !== 'CANCELLED')
    cancelWriteDiffs.push(`cancelWrite 期望 CANCELLED 实际 ${String(cwError.code)}`);
  if (
    !cwBefore ||
    cwBefore.phase !== 'writing' ||
    !(Number(cwBefore.blocksWritten) > 0)
  )
    cancelWriteDiffs.push(`取消前不在 writing/blocksWritten>0：${JSON.stringify(cwBefore)}`);
  const decodeBefore = decodeRows('cancelWrite-before', parsed, MAZE_SITES.cancelWrite);
  const decodeAfter = decodeRows('cancelWrite-after', parsed, MAZE_SITES.cancelWrite);
  cancelWriteDiffs.push(...decodeBefore.differences, ...decodeAfter.differences);
  const beforeAfterCompare = compareCharMaps(decodeBefore.map, decodeAfter.map);
  const scanBeforeAfterEqual = beforeAfterCompare.mismatches === 0;
  if (!scanBeforeAfterEqual)
    cancelWriteDiffs.push(`取消后世界方块发生变化：${beforeAfterCompare.differences.join('; ')}`);
  const localA = localData.models.mazeA!;
  const changedCells: Array<{ key: string; ch: string }> = [];
  for (const [key, ch] of decodeBefore.map) if (ch !== 'g') changedCells.push({ key, ch });
  if (changedCells.length <= 0) cancelWriteDiffs.push('取消写入前未产生部分写入');
  if (changedCells.length >= localA.model.cellCount)
    cancelWriteDiffs.push(`取消前已写入全部 ${changedCells.length} 格，未形成中途取消`);
  for (const changed of changedCells) {
    const expected = localA.charMap.get(changed.key);
    if (expected === undefined) cancelWriteDiffs.push(`取消写入越界格 ${changed.key}`);
    else if (expected !== changed.ch)
      cancelWriteDiffs.push(`取消写入格 ${changed.key} expected=${expected} actual=${changed.ch}`);
  }
  const cwStable =
    Boolean(cwAfterReject && cwAfterWait) &&
    cwAfterReject?.phase === cwAfterWait?.phase &&
    cwAfterReject?.blocksWritten === cwAfterWait?.blocksWritten &&
    cwAfterReject?.generationSteps === cwAfterWait?.generationSteps &&
    cwAfterReject?.totalBlocks === cwAfterWait?.totalBlocks;
  if (!cwStable) cancelWriteDiffs.push('cancelWrite 取消后 progress 不稳定');
  if (
    cwAfterReject &&
    typeof cwAfterReject.blocksWritten === 'number' &&
    cwAfterReject.blocksWritten !== changedCells.length
  )
    cancelWriteDiffs.push(
      `取消后 progress.blocksWritten=${cwAfterReject.blocksWritten} != 实际写入格 ${changedCells.length}`,
    );
  const cancelWrite: MazeCancelWriteReport = {
    ok: cancelWriteDiffs.length === 0,
    code: cwError?.code,
    prePhase: cwBefore?.phase,
    preBlocksWritten:
      typeof cwBefore?.blocksWritten === 'number' ? cwBefore.blocksWritten : null,
    changedCells: changedCells.length,
    scanBeforeAfterEqual,
    progressStable: cwStable,
    differences: cancelWriteDiffs,
  };
  if (!cancelWrite.ok)
    failures.push(`写入取消失败：${cancelWriteDiffs.join('; ')}`);

  // Concurrency: one active job per tick, rotating, with shared per-tick limits.
  const concurrencyDiffs: string[] = [];
  const concSuccess = [successes.conc1, successes.conc2];
  if (concSuccess.some((entry) => !entry?.ok))
    concurrencyDiffs.push('并发站点自身失败');
  const steps = parsed.concSteps;
  const changedLabels: string[] = [];
  let singleJobPerTick = true;
  for (const step of steps) {
    if (!Array.isArray(step.changed) || step.changed.length > 1) singleJobPerTick = false;
    if (step.changed.length === 1) changedLabels.push(step.changed[0]!);
  }
  const labelsSeen = new Set(changedLabels);
  let switches = 0;
  for (let index = 1; index < changedLabels.length; index++)
    if (changedLabels[index] !== changedLabels[index - 1]) switches++;
  const rotationObserved =
    labelsSeen.has('conc1') && labelsSeen.has('conc2') && switches > 0;
  const maxBlocksTotal =
    parsed.concSummary?.maxBlocksPerTickTotal ??
    Math.max(0, ...steps.map((step) => step.blocksDelta ?? 0));
  const maxGenTotal =
    parsed.concSummary?.maxGenerationStepsPerTickTotal ??
    Math.max(0, ...steps.map((step) => step.generationDelta ?? 0));
  const limitsA = parsed.starts.conc1?.limits as Record<string, number> | undefined;
  const limitsB = parsed.starts.conc2?.limits as Record<string, number> | undefined;
  const allowedBlocksPerTick =
    limitsA?.blocksPerTick !== undefined || limitsB?.blocksPerTick !== undefined
      ? Math.max(limitsA?.blocksPerTick ?? 0, limitsB?.blocksPerTick ?? 0)
      : null;
  const allowedStepsPerTick =
    limitsA?.stepsPerTick !== undefined || limitsB?.stepsPerTick !== undefined
      ? Math.max(limitsA?.stepsPerTick ?? 0, limitsB?.stepsPerTick ?? 0)
      : null;
  if (!singleJobPerTick)
    concurrencyDiffs.push(
      `同一 tick 有多个 job 推进：${JSON.stringify(
        steps.filter((step) => (step.changed?.length ?? 0) > 1).slice(0, 3),
      )}`,
    );
  if (!rotationObserved)
    concurrencyDiffs.push(
      `并发未观察到单一 job 轮转：sequence=${JSON.stringify(changedLabels.slice(0, 30))}`,
    );
  if (
    allowedBlocksPerTick !== null &&
    maxBlocksTotal > allowedBlocksPerTick
  )
    concurrencyDiffs.push(
      `并发每 tick 总写入 ${maxBlocksTotal} > blocksPerTick ${allowedBlocksPerTick}`,
    );
  if (
    allowedStepsPerTick !== null &&
    maxGenTotal > allowedStepsPerTick
  )
    concurrencyDiffs.push(
      `并发每 tick 总计算步 ${maxGenTotal} > stepsPerTick ${allowedStepsPerTick}`,
    );
  if (!parsed.concSummary) concurrencyDiffs.push('缺少 conc-summary');
  const concurrency: MazeConcurrencyReport = {
    ok: concurrencyDiffs.length === 0,
    singleJobPerTick,
    rotationObserved,
    changedSequence: changedLabels,
    observedTicks: parsed.concSummary?.observedTicks ?? 0,
    maxBlocksPerTickTotal: maxBlocksTotal,
    maxGenerationStepsPerTickTotal: maxGenTotal,
    allowedBlocksPerTick,
    allowedGenerationStepsPerTick: allowedStepsPerTick,
    differences: concurrencyDiffs,
  };
  if (!concurrency.ok)
    failures.push(`并发共享预算失败：${concurrencyDiffs.join('; ')}`);

  const localSummary: MazeReport['local'] = {};
  for (const [key, model] of Object.entries(localData.models)) {
    localSummary[key] = {
      params: model.params,
      cells: model.model.cellCount,
      bfsPathLength: model.bfsPathLength,
      generationMs: model.generationMs,
      syncGenerationMs: model.syncGenerationMs,
      stepCount: model.stepCount,
      maxStepMs: model.maxStepMs,
      stepTotalMs: model.stepTotalMs,
      steppedMatchesSync: model.steppedMatchesSync,
      allocatedChunks: model.allocatedChunks,
      cellsByteLength: model.cellsByteLength,
      allocationNote: model.allocationNote,
      validation: model.validation,
    };
  }
  let completeMarker: string | undefined;
  if (parsed.complete === 'ok') completeMarker = `${MAZE_MARKER}|complete|ok`;
  else failures.push(`缺少成功标记 ${MAZE_MARKER}|complete|ok（实际 ${String(parsed.complete ?? '无')}）`);

  const report: MazeReport = {
    ok: failures.length === 0,
    worldLoad: parsed.world,
    localGenerationEnvironment: localData.environment,
    allocationAccounting: ALLOCATION_NOTE,
    local: localSummary,
    seedDiffers: localData.seedDiffers,
    successes,
    translation,
    cancelGeneration,
    cancelWrite,
    concurrency,
    timingEnvironment: 'in-game ticks/maxBlocksPerTick from BDS only; syncGenerationMs/maxStepMs/stepCount measured by Bun host performance.now(), not BDS timing',
    completeMarker,
    parseErrors: parsed.parseErrors,
    failures,
  };
  return {
    report,
    failures,
    gameDone: parsed.complete !== undefined,
    successMarker: completeMarker,
  };
}

export function mazeSummaryLines(report: MazeReport): string[] {
  const lines: string[] = [];
  lines.push(`本地生成耗时（${report.localGenerationEnvironment}）：`);
  for (const [key, value] of Object.entries(report.local)) {
    lines.push(
      `  ${key}: cells=${value.cells}, bfs=${String(value.bfsPathLength)}, syncMs=${value.syncGenerationMs.toFixed(2)}, ` +
        `steps=${value.stepCount}, maxStepMs=${value.maxStepMs.toFixed(3)}, stepTotalMs=${value.stepTotalMs.toFixed(2)}, ` +
        `chunks=${value.allocatedChunks}, cellsBytes=${value.cellsByteLength}, steppedMatch=${value.steppedMatchesSync}, ` +
        `validation=${value.validation.length === 0 ? 'ok' : value.validation.join('; ')}`,
    );
  }
  lines.push(`模型占用口径：${report.allocationAccounting}`);
  lines.push(`不同种子模型不同：${report.seedDiffers}`);
  for (const label of ['mazeA', 'mazeB', 'mazeTranslate', 'conc1', 'conc2']) {
    const site = report.successes[label];
    if (!site) continue;
    lines.push(
      `  站点 ${label}: ok=${site.ok}, cells=${site.modelCells}, BFS_local/actual=${String(site.localBfsPathLength)}/${String(site.actualBfsPathLength)}, ` +
        `ticks=${String(site.totalTicks)}, elapsed=${String(site.elapsedTicks)}, maxBlocksPerTick=${String(site.maxBlocksPerTick)}, ` +
        `maxGenStepsPerTick=${String(site.maxGenerationStepsPerTick)}, anchors=${JSON.stringify(site.bdsAnchors)}, sha=${site.actualSha256}`,
    );
  }
  lines.push(`平移复现：ok=${report.translation.ok}, sameLayout=${report.translation.sameLayout}, anchorDelta=${report.translation.anchorDeltaOk}`);
  lines.push(
    `取消计算中：ok=${report.cancelGeneration.ok}, code=${String(report.cancelGeneration.code)}, phase=${String(report.cancelGeneration.prePhase)}, ` +
      `generationSteps=${String(report.cancelGeneration.generationSteps)}, fillCalls=${String(report.cancelGeneration.fillCalls)}, blocksWritten=${String(report.cancelGeneration.blocksWritten)}, nonSentinel=${String(report.cancelGeneration.scanNonSentinel)}`,
  );
  lines.push(
    `写入取消：ok=${report.cancelWrite.ok}, code=${String(report.cancelWrite.code)}, phase=${String(report.cancelWrite.prePhase)}, changed=${report.cancelWrite.changedCells}, stable=${report.cancelWrite.progressStable}`,
  );
  lines.push(
    `并发：ok=${report.concurrency.ok}, singleJobPerTick=${report.concurrency.singleJobPerTick}, rotation=${report.concurrency.rotationObserved}, ` +
      `maxBlocksPerTickTotal=${report.concurrency.maxBlocksPerTickTotal}/${String(report.concurrency.allowedBlocksPerTick)}, ` +
      `maxGenStepsPerTickTotal=${report.concurrency.maxGenerationStepsPerTickTotal}/${String(report.concurrency.allowedGenerationStepsPerTick)}, ` +
      `sequence=${JSON.stringify(report.concurrency.changedSequence.slice(0, 24))}`,
  );
  return lines;
}
