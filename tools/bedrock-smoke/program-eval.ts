/** Host-side M4 program plan helpers, local checks and BDS log evaluation. */
import { createHash } from 'node:crypto';
import { generateBuilding } from '@bewright/runtime';
import { normalizeGenerated, type NormalizedModel } from './normalize.js';
import {
  PROGRAM_MARKER,
  programCharForBlock,
  type ProgramPlan,
  type ProgramScenario,
  type ProgramSize,
  type ProgramVec3,
} from './program-shared.js';

export type ParseProgramLike = (
  text: string,
  limits?: Readonly<Record<string, number>>,
) => unknown;

export interface ProgramLocalModel {
  label: string;
  action: ProgramScenario['action'];
  programName: string;
  params: Readonly<Record<string, number | string | boolean>>;
  model: NormalizedModel;
  anchors: Record<string, number[]>;
  expectedCharMap: Map<string, string>;
  validation: string[];
  parseMs: number;
  generationMs: number;
}

export interface ProgramLocalData {
  models: Record<string, ProgramLocalModel>;
  normalized: Record<string, NormalizedModel>;
  checks: Record<string, { ok: boolean; error?: string }>;
  failures: string[];
  environment: string;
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

function normalizeAnchorsRecord(value: unknown): Record<string, number[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, number[]> = {};
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw).sort()) {
    const anchor = parseAnchorLocal(raw[key]);
    if (anchor) result[key] = anchor;
  }
  return result;
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function buildExpectedCharMap(
  scenario: ProgramScenario,
  model: NormalizedModel,
): { map: Map<string, string>; differences: string[] } {
  const differences: string[] = [];
  const map = new Map<string, string>();
  const [sx, sy, sz] = scenario.size;
  for (let y = 0; y < sy; y++)
    for (let z = 0; z < sz; z++)
      for (let x = 0; x < sx; x++) map.set(cellKey(x, y, z), 'g');
  const unknown: string[] = [];
  for (const cell of model.cells) {
    const [x, y, z, typeId] = JSON.parse(cell) as [number, number, number, string, unknown];
    if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz) {
      differences.push(`模型格越出场景 bounds：${x},${y},${z}`);
      continue;
    }
    const ch = programCharForBlock(typeId);
    if (ch === '?') unknown.push(`${x},${y},${z}=${typeId}`);
    map.set(cellKey(x, y, z), ch);
  }
  if (unknown.length) differences.push(`出现未映射方块：${JSON.stringify(unknown.slice(0, 5))}`);
  return { map, differences };
}

function buildExpectedScanMap(
  model: NormalizedModel,
  origin: ProgramVec3,
  scanOrigin: ProgramVec3,
  scanSize: ProgramSize,
  strict: boolean,
): { map: Map<string, string>; differences: string[] } {
  const differences: string[] = [];
  const map = new Map<string, string>();
  const [sx, sy, sz] = scanSize;
  for (let y = 0; y < sy; y++)
    for (let z = 0; z < sz; z++)
      for (let x = 0; x < sx; x++) map.set(cellKey(x, y, z), 'g');
  const unknown: string[] = [];
  for (const cell of model.cells) {
    const [lx, ly, lz, typeId] = JSON.parse(cell) as [number, number, number, string, unknown];
    const wx = origin.x + lx;
    const wy = origin.y + ly;
    const wz = origin.z + lz;
    const rx = wx - scanOrigin.x;
    const ry = wy - scanOrigin.y;
    const rz = wz - scanOrigin.z;
    const insideScan = rx >= 0 && rx < sx && ry >= 0 && ry < sy && rz >= 0 && rz < sz;
    if (!insideScan) {
      if (strict) differences.push(`模型格越出场景扫描盒：${wx},${wy},${wz}`);
      continue;
    }
    const ch = programCharForBlock(typeId);
    if (ch === '?') unknown.push(`${wx},${wy},${wz}=${typeId}`);
    map.set(cellKey(rx, ry, rz), ch);
  }
  if (unknown.length) differences.push(`出现未映射方块：${JSON.stringify(unknown.slice(0, 5))}`);
  return { map, differences };
}

function inBounds(
  point: readonly [number, number, number],
  box: { min: readonly [number, number, number]; max: readonly [number, number, number] },
): boolean {
  return (
    point[0] >= box.min[0] &&
    point[0] < box.max[0] &&
    point[1] >= box.min[1] &&
    point[1] < box.max[1] &&
    point[2] >= box.min[2] &&
    point[2] < box.max[2]
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error && typeof error === 'object' && 'message' in error)
    return `${String((error as { name?: unknown }).name ?? 'Error')}: ${String((error as { message?: unknown }).message)}`;
  return String(error);
}

export function createProgramLocalData(
  parseProgram: ParseProgramLike,
  plan: ProgramPlan,
): ProgramLocalData {
  const models: Record<string, ProgramLocalModel> = {};
  const normalized: Record<string, NormalizedModel> = {};
  const checks: Record<string, { ok: boolean; error?: string }> = {};
  const failures: string[] = [];
  const environment =
    'Bun host parseProgram/generateBuilding timing with performance.now(); not BDS/in-game timing';

  for (const scenario of plan.scenarios) {
    const source = plan.programs[scenario.programName];
    if (typeof source !== 'string') {
      failures.push(`${scenario.label}: 缺少程序文本 ${scenario.programName}`);
      continue;
    }
    if (scenario.action === 'expect-parse-error') {
      try {
        parseProgram(source, scenario.parseLimits);
        checks[scenario.label] = { ok: false };
        failures.push(`${scenario.label}: 本地 parseProgram 未拒绝非法程序`);
      } catch (error) {
        checks[scenario.label] = { ok: true, error: errorMessage(error) };
      }
      continue;
    }
    let definition: unknown;
    const parseStarted = performance.now();
    try {
      definition = parseProgram(source, scenario.parseLimits);
    } catch (error) {
      checks[scenario.label] = { ok: false, error: errorMessage(error) };
      failures.push(`${scenario.label}: 本地 parseProgram 失败：${errorMessage(error)}`);
      continue;
    }
    const parseMs = performance.now() - parseStarted;
    if (scenario.action === 'expect-generation-error') {
      try {
        const generated = generateBuilding(
          definition as Parameters<typeof generateBuilding>[0],
          { ...(scenario.params ?? {}) },
        );
        checks[scenario.label] = { ok: false };
        failures.push(
          `${scenario.label}: 本地 generateBuilding 未超出限制（模型 ${generated.world.inspect?.().occupied ?? '?'} 格）`,
        );
      } catch (error) {
        checks[scenario.label] = { ok: true, error: errorMessage(error) };
      }
      continue;
    }
    if (scenario.action === 'cancel-generation') {
      checks[scenario.label] = { ok: true };
      continue;
    }
    if (scenario.action === 'expect-unloaded') {
      let generated;
      const generationStarted = performance.now();
      try {
        generated = generateBuilding(
          definition as Parameters<typeof generateBuilding>[0],
          { ...(scenario.params ?? {}) },
        );
      } catch (error) {
        checks[scenario.label] = { ok: false, error: errorMessage(error) };
        failures.push(`${scenario.label}: 本地 generateBuilding 失败：${errorMessage(error)}`);
        continue;
      }
      const generationMs = performance.now() - generationStarted;
      const model = normalizeGenerated(generated as Parameters<typeof normalizeGenerated>[0]);
      const validation: string[] = [];
      if (model.cellCount !== 2)
        validation.push(`未加载场景程序应为两格模型，实际 ${model.cellCount} 格`);
      const scanOrigin = scenario.scanOrigin ?? scenario.origin;
      const scanSize = scenario.scanSize ?? scenario.size;
      const allowed = scenario.allowedBounds ?? {
        min: [scenario.origin.x, scenario.origin.y, scenario.origin.z] as [number, number, number],
        max: [
          scenario.origin.x + scenario.size[0],
          scenario.origin.y + scenario.size[1],
          scenario.origin.z + scenario.size[2],
        ] as [number, number, number],
      };
      const worldCells: Array<{ local: [number, number, number]; world: [number, number, number]; typeId: string }> = [];
      for (const cell of model.cells) {
        const [lx, ly, lz, typeId] = JSON.parse(cell) as [number, number, number, string, unknown];
        const world: [number, number, number] = [
          scenario.origin.x + lx,
          scenario.origin.y + ly,
          scenario.origin.z + lz,
        ];
        worldCells.push({ local: [lx, ly, lz], world, typeId });
        if (!inBounds(world, allowed))
          validation.push(`模型格超出 allowedBounds：${JSON.stringify(world)}`);
      }
      const insideScan = worldCells.filter((cell) => {
        const rx = cell.world[0] - scanOrigin.x;
        const ry = cell.world[1] - scanOrigin.y;
        const rz = cell.world[2] - scanOrigin.z;
        return rx >= 0 && rx < scanSize[0] && ry >= 0 && ry < scanSize[1] && rz >= 0 && rz < scanSize[2];
      });
      if (insideScan.length !== 1)
        validation.push(`扫描哨兵区内应恰有 1 个已写格，实际 ${insideScan.length}`);
      if (worldCells.length === 2 && worldCells[0]!.world[0] >= worldCells[1]!.world[0])
        validation.push('两格程序第一格应位于较小的世界 x，保证先写已加载格');
      if (worldCells.length === 2 && worldCells[1]!.world[0] < 100000)
        validation.push(`两格程序第二格 x=${worldCells[1]!.world[0]} 不够远，可能被主动加载`);
      const expected = buildExpectedScanMap(model, scenario.origin, scanOrigin, scanSize, false);
      validation.push(...expected.differences);
      const local: ProgramLocalModel = {
        label: scenario.label,
        action: scenario.action,
        programName: scenario.programName,
        params: scenario.params ?? {},
        model,
        anchors: {},
        expectedCharMap: expected.map,
        validation,
        parseMs,
        generationMs,
      };
      models[scenario.label] = local;
      normalized[scenario.label] = model;
      checks[scenario.label] = { ok: validation.length === 0 };
      for (const diff of validation) failures.push(`${scenario.label}: ${diff}`);
      continue;
    }

    let generated;
    const generationStarted = performance.now();
    try {
      generated = generateBuilding(
        definition as Parameters<typeof generateBuilding>[0],
        { ...(scenario.params ?? {}) },
      );
    } catch (error) {
      checks[scenario.label] = { ok: false, error: errorMessage(error) };
      failures.push(`${scenario.label}: 本地 generateBuilding 失败：${errorMessage(error)}`);
      continue;
    }
    const generationMs = performance.now() - generationStarted;
    const model = normalizeGenerated(generated as Parameters<typeof normalizeGenerated>[0]);
    const anchors = normalizeAnchorsRecord((generated as { anchors?: unknown }).anchors);
    const validation: string[] = [];
    const expectedBounds = {
      min: [0, 0, 0],
      max: [scenario.size[0], scenario.size[1], scenario.size[2]],
    };
    if (JSON.stringify(model.bounds) !== JSON.stringify(expectedBounds))
      validation.push(
        `program bounds ${JSON.stringify(model.bounds)} != 场景 bounds ${JSON.stringify(expectedBounds)}`,
      );
    if (Object.keys(anchors).length === 0) validation.push('程序未生成任何锚点');
    for (const [name, anchor] of Object.entries(anchors)) {
      const [x, y, z] = anchor;
      if (x < 0 || x >= scenario.size[0] || y < 0 || y >= scenario.size[1] || z < 0 || z >= scenario.size[2])
        validation.push(`锚点 ${name} 超出 bounds：${JSON.stringify(anchor)}`);
    }
    const expected = buildExpectedCharMap(scenario, model);
    validation.push(...expected.differences);
    const local: ProgramLocalModel = {
      label: scenario.label,
      action: scenario.action,
      programName: scenario.programName,
      params: scenario.params ?? {},
      model,
      anchors,
      expectedCharMap: expected.map,
      validation,
      parseMs,
      generationMs,
    };
    models[scenario.label] = local;
    normalized[scenario.label] = model;
    checks[scenario.label] = { ok: validation.length === 0 };
    for (const diff of validation) failures.push(`${scenario.label}: ${diff}`);
  }
  return { models, normalized, checks, failures, environment };
}

interface ProgramParsed {
  ready: Record<string, unknown> | null;
  world: Record<string, unknown> | null;
  planReceived: Record<string, unknown> | null;
  areas: Array<Record<string, unknown>>;
  chunks: Array<Record<string, unknown>>;
  fills: Array<Record<string, unknown>>;
  starts: Record<string, Record<string, unknown>>;
  progress: Record<string, Array<Record<string, unknown>>>;
  timings: Record<string, Record<string, unknown>>;
  dones: Record<string, Array<Record<string, unknown>>>;
  errors: Record<string, Array<Record<string, unknown>>>;
  parseErrors: Record<string, Array<Record<string, unknown>>>;
  cancels: Record<string, Array<Record<string, unknown>>>;
  scans: Record<string, Record<string, unknown>>;
  rows: Record<string, Map<string, string>>;
  scenarioErrors: Record<string, Array<Record<string, unknown>>>;
  complete?: string;
  markerParseErrors: string[];
}

function parseProgramMarkers(log: string): ProgramParsed {
  const parsed: ProgramParsed = {
    ready: null,
    world: null,
    planReceived: null,
    areas: [],
    chunks: [],
    fills: [],
    starts: {},
    progress: {},
    timings: {},
    dones: {},
    errors: {},
    parseErrors: {},
    cancels: {},
    scans: {},
    rows: {},
    scenarioErrors: {},
    markerParseErrors: [],
  };
  const prefix = `${PROGRAM_MARKER}|`;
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
      parsed.markerParseErrors.push(`无法解析 ${kind} 标记：${String(error)}`);
      continue;
    }
    if (kind === 'ready') parsed.ready = payload;
    else if (kind === 'world') parsed.world = payload;
    else if (kind === 'plan-received') parsed.planReceived = payload;
    else if (kind === 'area') parsed.areas.push(payload);
    else if (kind === 'chunk') parsed.chunks.push(payload);
    else if (kind === 'fill') parsed.fills.push(payload);
    else if (kind === 'scenario-start') parsed.starts[String(payload.label)] = payload;
    else if (kind === 'progress') {
      const label = String(payload.label);
      (parsed.progress[label] ??= []).push(payload);
    } else if (kind === 'timing') parsed.timings[String(payload.label)] = payload;
    else if (kind === 'done') {
      const label = String(payload.label);
      (parsed.dones[label] ??= []).push(payload);
    } else if (kind === 'error') {
      const label = String(payload.label);
      (parsed.errors[label] ??= []).push(payload);
    } else if (kind === 'parse-error') {
      const label = String(payload.label);
      (parsed.parseErrors[label] ??= []).push(payload);
    } else if (kind === 'cancel') {
      const label = String(payload.label);
      (parsed.cancels[label] ??= []).push(payload);
    } else if (kind === 'scan') parsed.scans[String(payload.label)] = payload;
    else if (kind === 'row') {
      const label = String(payload.label);
      const rows = parsed.rows[label] ?? (parsed.rows[label] = new Map());
      rows.set(`${String(payload.y)},${String(payload.z)}`, String(payload.chars ?? ''));
    } else if (kind === 'scenario-error') {
      const label = String(payload.label);
      (parsed.scenarioErrors[label] ??= []).push(payload);
    }
  }
  return parsed;
}

export interface ProgramScenarioReport {
  label: string;
  action: ProgramScenario['action'];
  programName: string;
  ok: boolean;
  modelCells?: number;
  localGenerationMs?: number;
  expectedSha256?: string;
  actualSha256?: string;
  actualBfsPathLength?: never;
  errorCode?: string;
  errorMessage?: string;
  errorPhase?: string;
  errorLocation?: unknown;
  parseErrorMessage?: string;
  stats?: Record<string, unknown>;
  progress?: Record<string, unknown>;
  timing?: Record<string, unknown>;
  anchorsExpected?: Record<string, number[]>;
  anchorsActual?: Record<string, number[]>;
  scanTotal?: number;
  scanNonSentinel?: number;
  differences: string[];
}

export interface ProgramReport {
  ok: boolean;
  ready: Record<string, unknown> | null;
  planReceived: Record<string, unknown> | null;
  localEnvironment: string;
  scenarios: Record<string, ProgramScenarioReport>;
  distinctPrograms: boolean;
  completeMarker?: string;
  markerParseErrors: string[];
  failures: string[];
}

function sha256Map(map: Map<string, string>): string {
  const lines = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}|${v}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function decodeRowsForScenario(
  label: string,
  scenario: ProgramScenario,
  parsed: ProgramParsed,
): { map: Map<string, string>; differences: string[] } {
  const map = new Map<string, string>();
  const differences: string[] = [];
  const scan = parsed.scans[label] as
    | {
        origin?: { x?: number; y?: number; z?: number };
        size?: unknown[];
        total?: number;
        nonSentinel?: number;
      }
    | undefined;
  if (!scan) return { map, differences: [`缺少 scan 标记 ${label}`] };
  const expectedScanOrigin = scenario.scanOrigin ?? scenario.origin;
  const expectedScanSize = scenario.scanSize ?? scenario.size;
  const [sx, sy, sz] = expectedScanSize;
  if (
    scan.origin?.x !== expectedScanOrigin.x ||
    scan.origin?.y !== expectedScanOrigin.y ||
    scan.origin?.z !== expectedScanOrigin.z ||
    scan.size?.[0] !== expectedScanSize[0] ||
    scan.size?.[1] !== expectedScanSize[1] ||
    scan.size?.[2] !== expectedScanSize[2]
  )
    differences.push(`scan origin/size 与场景不符 ${JSON.stringify(scan)}`);
  const rows = parsed.rows[label] ?? new Map<string, string>();
  let total = 0;
  let nonSentinel = 0;
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      const chars = rows.get(`${y},${z}`);
      if (chars === undefined) {
        differences.push(`缺少 row ${label} y=${y} z=${z}`);
        continue;
      }
      if (chars.length !== sx) {
        differences.push(`row 长度不符 ${label} y=${y} z=${z}: ${chars.length} != ${sx}`);
        continue;
      }
      for (let x = 0; x < sx; x++) {
        const ch = chars[x]!;
        map.set(`${x},${y},${z}`, ch);
        total++;
        if (ch !== 'g') nonSentinel++;
      }
    }
  }
  if (total !== scan.total) differences.push(`scan total ${String(scan.total)} != 解码 ${total}`);
  if (nonSentinel !== scan.nonSentinel)
    differences.push(`scan nonSentinel ${String(scan.nonSentinel)} != 解码 ${nonSentinel}`);
  if (scan.total !== sx * sy * sz)
    differences.push(`scan total ${String(scan.total)} != 体积 ${sx * sy * sz}`);
  return { map, differences };
}

function expectedAnchorNameCheck(
  expected: Record<string, number[]>,
  actualRaw: unknown,
  origin: ProgramVec3,
): { differences: string[]; actual: Record<string, number[]> } {
  const differences: string[] = [];
  const actual = normalizeAnchorsRecord(actualRaw);
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys))
    differences.push(`锚点名称不一致：expected=${JSON.stringify(expectedKeys)} actual=${JSON.stringify(actualKeys)}`);
  for (const [name, local] of Object.entries(expected)) {
    const expectedWorld = [origin.x + local[0], origin.y + local[1], origin.z + local[2]];
    const got = actual[name];
    if (!got) {
      differences.push(`缺少世界锚点 ${name}`);
      continue;
    }
    if (got.some((value, index) => value !== expectedWorld[index]))
      differences.push(`锚点 ${name} 不符：expected=${JSON.stringify(expectedWorld)} actual=${JSON.stringify(got)}`);
  }
  return { differences, actual };
}

function expectedWorldBoundsFromModel(
  model: NormalizedModel,
  origin: ProgramVec3,
): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const cell of model.cells) {
    const [lx, ly, lz] = JSON.parse(cell) as [number, number, number];
    const point = [origin.x + lx, origin.y + ly, origin.z + lz];
    for (let axis = 0; axis < 3; axis++) {
      if (point[axis] < min[axis]) min[axis] = point[axis];
      if (point[axis] > max[axis]) max[axis] = point[axis];
    }
  }
  return { min, max: [max[0] + 1, max[1] + 1, max[2] + 1] };
}

function compareExpectedMap(
  expected: Map<string, string>,
  actual: Map<string, string>,
): string[] {
  const differences: string[] = [];
  const missing: string[] = [];
  const wrong: string[] = [];
  const extra: string[] = [];
  for (const [key, value] of expected) {
    const got = actual.get(key);
    if (got === undefined) missing.push(key);
    else if (got !== value) wrong.push(`${key}:${value}->${got}`);
  }
  for (const key of actual.keys()) if (!expected.has(key)) extra.push(key);
  if (missing.length) differences.push(`缺少格示例 ${JSON.stringify(missing.slice(0, 8))}`);
  if (wrong.length) differences.push(`格值不一致示例 ${JSON.stringify(wrong.slice(0, 8))}`);
  if (extra.length) differences.push(`多出格示例 ${JSON.stringify(extra.slice(0, 8))}`);
  return differences;
}

export function evaluateProgram(
  parsed: ProgramParsed,
  localData: ProgramLocalData | undefined,
  plan: ProgramPlan,
): { report: ProgramReport; failures: string[]; gameDone: boolean; successMarker?: string } {
  const failures: string[] = [];
  if (parsed.markerParseErrors.length)
    failures.push(`M4 标记解析失败：${parsed.markerParseErrors.join('; ')}`);
  if (!localData) {
    failures.push('缺少本地 program 数据');
    throw new Error(failures.join('; '));
  }
  failures.push(...localData.failures);
  if (!parsed.ready) failures.push('缺少 worldLoad ready 标记');
  if (!parsed.planReceived) failures.push('缺少 plan-received 标记');
  for (const area of plan.tickingAreas) {
    if (!parsed.areas.find((entry) => entry.name === area.name && entry.ok === true))
      failures.push(`tickingarea ${area.name} 未添加成功`);
    if (!parsed.chunks.find((entry) => entry.name === area.name && entry.ok === true))
      failures.push(`tickingarea ${area.name} 区块未就绪`);
  }
  for (const scenario of plan.scenarios) {
    if (!parsed.fills.find((entry) => entry.label === scenario.label && entry.ok === true))
      failures.push(`哨兵填充未成功：${scenario.label}`);
  }

  const scenarios: Record<string, ProgramScenarioReport> = {};
  for (const scenario of plan.scenarios) {
    const label = scenario.label;
    const diffs: string[] = [];
    const local = localData.models[label];
    const localCheck = localData.checks[label];
    const scenarioErrors = parsed.scenarioErrors[label] ?? [];
    if (scenarioErrors.length)
      diffs.push(
        `出现 scenario-error：${JSON.stringify(scenarioErrors.map((e) => e.message ?? e.code))}`,
      );
    if (scenario.action === 'run') {
      if (!local) diffs.push('缺少本地模型');
      const parseErrs = parsed.parseErrors[label] ?? [];
      const errors = parsed.errors[label] ?? [];
      const dones = parsed.dones[label] ?? [];
      if (parseErrs.length) diffs.push(`出现 parse-error：${JSON.stringify(parseErrs)}`);
      if (errors.length) diffs.push(`出现 error：${JSON.stringify(errors.map((e) => e.code ?? e.message))}`);
      if (dones.length !== 1) diffs.push(`done 数量 ${dones.length}`);
      const done = dones[0];
      let anchorsExpected: Record<string, number[]> | undefined;
      let anchorsActual: Record<string, number[]> | undefined;
      if (done && local) {
        const expectedBounds = expectedWorldBoundsFromModel(local.model, scenario.origin);
        if (JSON.stringify(done.bounds) !== JSON.stringify(expectedBounds))
          diffs.push(
            `done.bounds 不符：expected=${JSON.stringify(expectedBounds)} actual=${JSON.stringify(done.bounds)}`,
          );
        const stats = done.stats as Record<string, unknown> | undefined;
        if (!stats) diffs.push('done 缺少 stats');
        else {
          if (stats.blocksWritten !== local.model.cellCount)
            diffs.push(`stats.blocksWritten=${String(stats.blocksWritten)} != ${local.model.cellCount}`);
          if (typeof stats.fillCalls !== 'number' || stats.fillCalls < 1)
            diffs.push(`stats.fillCalls 非法：${String(stats.fillCalls)}`);
          if (stats.retries !== 0) diffs.push(`stats.retries 应为 0：${String(stats.retries)}`);
          if (typeof stats.ticks !== 'number' || stats.ticks < 1)
            diffs.push(`stats.ticks 非法：${String(stats.ticks)}`);
        }
        const progress = done.progress as Record<string, unknown> | undefined;
        if (!progress) diffs.push('done 缺少 progress');
        else {
          if (progress.phase !== 'done') diffs.push(`progress.phase=${String(progress.phase)}`);
          if (progress.blocksWritten !== local.model.cellCount)
            diffs.push(`progress.blocksWritten=${String(progress.blocksWritten)} != ${local.model.cellCount}`);
          if (progress.totalBlocks !== local.model.cellCount)
            diffs.push(`progress.totalBlocks=${String(progress.totalBlocks)} != ${local.model.cellCount}`);
          if (typeof progress.generationSteps !== 'number' || progress.generationSteps < 0)
            diffs.push(`progress.generationSteps 非法：${String(progress.generationSteps)}`);
        }
        const anchorCheck = expectedAnchorNameCheck(
          local.anchors,
          done.anchors,
          scenario.origin,
        );
        anchorsExpected = Object.fromEntries(
          Object.entries(local.anchors).map(([name, value]) => [
            name,
            [scenario.origin.x + value[0], scenario.origin.y + value[1], scenario.origin.z + value[2]],
          ]),
        );
        anchorsActual = anchorCheck.actual;
        diffs.push(...anchorCheck.differences);
      }
      const decoded = decodeRowsForScenario(label, scenario, parsed);
      diffs.push(...decoded.differences);
      if (local) diffs.push(...compareExpectedMap(local.expectedCharMap, decoded.map));
      const expectedSha256 = local ? sha256Map(local.expectedCharMap) : undefined;
      const actualSha256 = sha256Map(decoded.map);
      const scan = parsed.scans[label];
      const report: ProgramScenarioReport = {
        label,
        action: scenario.action,
        programName: scenario.programName,
        ok: diffs.length === 0,
        modelCells: local?.model.cellCount,
        localGenerationMs: local?.generationMs,
        expectedSha256,
        actualSha256,
        stats: done?.stats as Record<string, unknown> | undefined,
        progress: done?.progress as Record<string, unknown> | undefined,
        timing: parsed.timings[label],
        anchorsExpected,
        anchorsActual,
        scanTotal: typeof scan?.total === 'number' ? scan.total : undefined,
        scanNonSentinel: typeof scan?.nonSentinel === 'number' ? scan.nonSentinel : undefined,
        differences: diffs,
      };
      scenarios[label] = report;
    } else if (scenario.action === 'expect-parse-error') {
      const parseErrs = parsed.parseErrors[label] ?? [];
      const dones = parsed.dones[label] ?? [];
      if (!localCheck?.ok) diffs.push(`本地未确认非法程序：${localCheck?.error ?? 'unknown'}`);
      if (parseErrs.length !== 1) diffs.push(`parse-error 数量 ${parseErrs.length}`);
      if (dones.length) diffs.push('非法程序意外返回 done');
      const scan = parsed.scans[label];
      if (!scan) diffs.push('缺少 scan');
      else {
        if (scan.total !== scenario.size[0] * scenario.size[1] * scenario.size[2])
          diffs.push(`scan.total ${String(scan.total)} != 体积`);
        if (scan.nonSentinel !== 0) diffs.push(`非法程序出现非哨兵写入 ${String(scan.nonSentinel)}`);
      }
      const report: ProgramScenarioReport = {
        label,
        action: scenario.action,
        programName: scenario.programName,
        ok: diffs.length === 0,
        parseErrorMessage: parseErrs[0]?.message as string | undefined,
        errorCode: parseErrs[0]?.code as string | undefined,
        scanTotal: typeof scan?.total === 'number' ? scan.total : undefined,
        scanNonSentinel: typeof scan?.nonSentinel === 'number' ? scan.nonSentinel : undefined,
        differences: diffs,
      };
      scenarios[label] = report;
    } else if (scenario.action === 'expect-generation-error') {
      const parseErrs = parsed.parseErrors[label] ?? [];
      const errors = parsed.errors[label] ?? [];
      const dones = parsed.dones[label] ?? [];
      if (!localCheck?.ok)
        diffs.push(`本地未确认执行超限：${localCheck?.error ?? 'unknown'}`);
      if (parseErrs.length) diffs.push(`解析阶段意外失败：${JSON.stringify(parseErrs)}`);
      if (dones.length) diffs.push('超限作业意外成功');
      if (errors.length !== 1) diffs.push(`error 数量 ${errors.length}`);
      const err = errors[0];
      if (err && err.code !== 'INVALID')
        diffs.push(`超限错误码 expected=INVALID actual=${String(err.code)}`);
      const stats = err?.stats as Record<string, unknown> | undefined;
      if (!stats || stats.fillCalls !== 0 || stats.blocksWritten !== 0)
        diffs.push(`超限统计应为零写入：${JSON.stringify(stats)}`);
      const scan = parsed.scans[label];
      if (!scan) diffs.push('缺少 scan');
      else {
        if (scan.total !== scenario.size[0] * scenario.size[1] * scenario.size[2])
          diffs.push(`scan.total ${String(scan.total)} != 体积`);
        if (scan.nonSentinel !== 0) diffs.push(`超限出现非哨兵写入 ${String(scan.nonSentinel)}`);
      }
      const report: ProgramScenarioReport = {
        label,
        action: scenario.action,
        programName: scenario.programName,
        ok: diffs.length === 0,
        errorCode: typeof err?.code === 'string' ? err.code : undefined,
        stats,
        scanTotal: typeof scan?.total === 'number' ? scan.total : undefined,
        scanNonSentinel: typeof scan?.nonSentinel === 'number' ? scan.nonSentinel : undefined,
        differences: diffs,
      };
      scenarios[label] = report;
    } else if (scenario.action === 'expect-unloaded') {
      const parseErrs = parsed.parseErrors[label] ?? [];
      const errors = parsed.errors[label] ?? [];
      const dones = parsed.dones[label] ?? [];
      if (!local) diffs.push('缺少本地模型');
      if (parseErrs.length) diffs.push(`解析阶段意外失败：${JSON.stringify(parseErrs)}`);
      if (dones.length) diffs.push('两格未加载作业意外成功');
      if (errors.length !== 1) diffs.push(`error 数量 ${errors.length}`);
      const err = errors[0];
      const errStats = err?.stats as Record<string, unknown> | undefined;
      const errLocation = err?.location;
      const actualCode = typeof err?.code === 'string' ? err.code : undefined;
      const errMessage = typeof err?.message === 'string' ? err.message : undefined;
      const errPhase = typeof err?.phase === 'string' ? err.phase : undefined;
      if (err && actualCode !== 'UNLOADED')
        diffs.push(
          `期望 UNLOADED，实际 code=${String(actualCode)} phase=${String(errPhase)} ` +
            `message=${String(errMessage)} stats=${JSON.stringify(errStats)} location=${JSON.stringify(errLocation)}`,
        );
      if (errPhase !== 'writing') diffs.push(`错误 phase 应为 writing，实际 ${String(errPhase)}`);
      if (!errStats) diffs.push('缺少 error.stats');
      else {
        if (errStats.blocksWritten !== 1)
          diffs.push(`stats.blocksWritten 应为 1，实际 ${String(errStats.blocksWritten)}`);
        if (errStats.fillCalls !== 3)
          diffs.push(`stats.fillCalls 应为 3，实际 ${String(errStats.fillCalls)}`);
        if (errStats.retries !== 1)
          diffs.push(`stats.retries 应为 1，实际 ${String(errStats.retries)}`);
        if (typeof errStats.ticks !== 'number' || errStats.ticks < 1)
          diffs.push(`stats.ticks 非法：${String(errStats.ticks)}`);
      }
      const scanSize = scenario.scanSize ?? scenario.size;
      let expectedFar: [number, number, number] | null = null;
      if (local) {
        const worldCells = local.model.cells.map((cell) => {
          const [lx, ly, lz] = JSON.parse(cell) as [number, number, number];
          return [
            scenario.origin.x + lx,
            scenario.origin.y + ly,
            scenario.origin.z + lz,
          ] as [number, number, number];
        });
        worldCells.sort((a, b) => a[0] - b[0]);
        expectedFar = worldCells[worldCells.length - 1] ?? null;
      }
      const locArr = parseAnchorLocal(errLocation);
      if (!locArr) diffs.push(`error.location 缺失或格式错误：${JSON.stringify(errLocation)}`);
      else if (
        !expectedFar ||
        locArr[0] !== expectedFar[0] ||
        locArr[1] !== expectedFar[1] ||
        locArr[2] !== expectedFar[2]
      )
        diffs.push(
          `error.location 不符：expected=${JSON.stringify(expectedFar)} actual=${JSON.stringify(locArr)}`,
        );
      const beforeDecoded = decodeRowsForScenario(label, scenario, parsed);
      const afterDecoded = decodeRowsForScenario(`${label}-after`, scenario, parsed);
      diffs.push(...beforeDecoded.differences, ...afterDecoded.differences);
      if (local) {
        diffs.push(...compareExpectedMap(local.expectedCharMap, beforeDecoded.map));
        diffs.push(...compareExpectedMap(local.expectedCharMap, afterDecoded.map));
      }
      const beforeAfterDiff = compareExpectedMap(beforeDecoded.map, afterDecoded.map);
      if (beforeAfterDiff.length) diffs.push(`等待 10 tick 后哨兵区发生变化：${beforeAfterDiff.join('; ')}`);
      const beforeScan = parsed.scans[label];
      if (!beforeScan) diffs.push('缺少第一次 scan');
      else if (beforeScan.total !== scanSize[0] * scanSize[1] * scanSize[2])
        diffs.push(`第一次 scan.total ${String(beforeScan.total)} != 体积`);
      const afterScan = parsed.scans[`${label}-after`];
      if (!afterScan) diffs.push('缺少 after-wait scan');
      else if (afterScan.total !== scanSize[0] * scanSize[1] * scanSize[2])
        diffs.push(`after-wait scan.total ${String(afterScan.total)} != 体积`);
      // stability: progress final vs after-wait
      const progressList = parsed.progress[label] ?? [];
      const finalProgress = progressList.find((entry) => entry.tag === 'final');
      const afterWaitProgress = progressList.find((entry) => entry.tag === 'after-wait');
      if (!finalProgress || !afterWaitProgress)
        diffs.push('缺少 final/after-wait progress');
      else {
        const fields = ['phase', 'blocksWritten', 'totalBlocks', 'generationSteps'];
        if (fields.some((field) => finalProgress[field] !== afterWaitProgress[field]))
          diffs.push('UNLOADED 后 progress 不稳定');
        if (finalProgress.blocksWritten !== 1)
          diffs.push(`progress.blocksWritten 应为 1，实际 ${String(finalProgress.blocksWritten)}`);
        if (finalProgress.totalBlocks !== 2)
          diffs.push(`progress.totalBlocks 应为 2，实际 ${String(finalProgress.totalBlocks)}`);
      }
      const scan = parsed.scans[label];
      const report: ProgramScenarioReport = {
        label,
        action: scenario.action,
        programName: scenario.programName,
        ok: diffs.length === 0,
        modelCells: local?.model.cellCount,
        errorCode: actualCode,
        errorMessage: errMessage,
        errorPhase: errPhase,
        errorLocation: errLocation,
        stats: errStats,
        progress: finalProgress,
        scanTotal: typeof scan?.total === 'number' ? scan.total : undefined,
        scanNonSentinel: typeof scan?.nonSentinel === 'number' ? scan.nonSentinel : undefined,
        differences: diffs,
      };
      scenarios[label] = report;
    } else if (scenario.action === 'cancel-generation') {
      const parseErrs = parsed.parseErrors[label] ?? [];
      const errors = parsed.errors[label] ?? [];
      const dones = parsed.dones[label] ?? [];
      if (!localCheck?.ok) diffs.push(`本地程序解析失败：${localCheck?.error ?? 'unknown'}`);
      if (parseErrs.length) diffs.push(`解析阶段意外失败：${JSON.stringify(parseErrs)}`);
      if (dones.length) diffs.push('取消计算作业意外成功');
      if (errors.length !== 1) diffs.push(`error 数量 ${errors.length}`);
      const err = errors[0];
      if (err && err.code !== 'CANCELLED')
        diffs.push(`取消错误码 expected=CANCELLED actual=${String(err.code)}`);
      const stats = err?.stats as Record<string, unknown> | undefined;
      if (!stats || stats.fillCalls !== 0 || stats.blocksWritten !== 0)
        diffs.push(`取消计算统计应为零写入：${JSON.stringify(stats)}`);
      const before = parsed.cancels[label]?.find((entry) => entry.tag === 'before');
      if (!before || before.phase !== 'generating' || !(Number(before.generationSteps) > 0))
        diffs.push(`取消前不在 generating/generationSteps>0：${JSON.stringify(before)}`);
      const afterReject = parsed.cancels[label]?.find((entry) => entry.tag === 'after-reject');
      const afterWait = parsed.cancels[label]?.find((entry) => entry.tag === 'after-wait');
      const stable =
        Boolean(afterReject && afterWait) &&
        afterReject?.phase === afterWait?.phase &&
        afterReject?.blocksWritten === afterWait?.blocksWritten &&
        afterReject?.generationSteps === afterWait?.generationSteps;
      if (!stable) diffs.push('取消后 progress 不稳定');
      const scan = parsed.scans[label];
      if (!scan) diffs.push('缺少 scan');
      else {
        if (scan.total !== scenario.size[0] * scenario.size[1] * scenario.size[2])
          diffs.push(`scan.total ${String(scan.total)} != 体积`);
        if (scan.nonSentinel !== 0) diffs.push(`取消计算出现非哨兵写入 ${String(scan.nonSentinel)}`);
      }
      const report: ProgramScenarioReport = {
        label,
        action: scenario.action,
        programName: scenario.programName,
        ok: diffs.length === 0,
        errorCode: typeof err?.code === 'string' ? err.code : undefined,
        stats,
        scanTotal: typeof scan?.total === 'number' ? scan.total : undefined,
        scanNonSentinel: typeof scan?.nonSentinel === 'number' ? scan.nonSentinel : undefined,
        differences: diffs,
      };
      scenarios[label] = report;
    }
    if (!scenarios[label]?.ok)
      failures.push(`场景 ${label} 失败：${scenarios[label]?.differences.join('; ') ?? '未知'}`);
  }

  const p1 = scenarios.program1;
  const p2 = scenarios.program2;
  const distinctPrograms = Boolean(
    p1?.ok &&
      p2?.ok &&
      p1.actualSha256 &&
      p2.actualSha256 &&
      p1.actualSha256 !== p2.actualSha256 &&
      (p1.modelCells !== p2.modelCells ||
        JSON.stringify(p1.anchorsActual) !== JSON.stringify(p2.anchorsActual)),
  );
  if (!distinctPrograms) failures.push('两段动态程序未产生不同模型/锚点');

  let completeMarker: string | undefined;
  if (parsed.complete === 'ok') completeMarker = `${PROGRAM_MARKER}|complete|ok`;
  else failures.push(`缺少成功标记 ${PROGRAM_MARKER}|complete|ok（实际 ${String(parsed.complete ?? '无')}）`);

  const report: ProgramReport = {
    ok: failures.length === 0,
    ready: parsed.ready,
    planReceived: parsed.planReceived,
    localEnvironment: localData.environment,
    scenarios,
    distinctPrograms,
    completeMarker,
    markerParseErrors: parsed.markerParseErrors,
    failures,
  };
  return {
    report,
    failures,
    gameDone: parsed.complete !== undefined,
    successMarker: completeMarker,
  };
}

export function programSummaryLines(report: ProgramReport): string[] {
  const lines: string[] = [];
  lines.push(`本地计时环境：${report.localEnvironment}`);
  for (const [label, scenario] of Object.entries(report.scenarios)) {
    if (scenario.action === 'run') {
      lines.push(
        `  场景 ${label} (${scenario.programName}): ok=${scenario.ok}, cells=${String(scenario.modelCells)}, ` +
          `localMs=${scenario.localGenerationMs?.toFixed(2) ?? 'n/a'}, stats=${JSON.stringify(scenario.stats)}, ` +
          `anchors=${JSON.stringify(scenario.anchorsActual)}, sha=${scenario.actualSha256 ?? 'n/a'}`,
      );
    } else {
      lines.push(
        `  场景 ${label} [${scenario.action}]: ok=${scenario.ok}, code=${String(scenario.errorCode)}, ` +
          `phase=${String(scenario.errorPhase)}, location=${JSON.stringify(scenario.errorLocation)}, ` +
          `stats=${JSON.stringify(scenario.stats)}, scan=${String(scenario.scanNonSentinel)}/${String(scenario.scanTotal)}` +
          (scenario.errorMessage ? `, message=${scenario.errorMessage}` : '') +
          (scenario.parseErrorMessage ? `, 本地/解析错误=${scenario.parseErrorMessage}` : ''),
      );
    }
    for (const diff of scenario.differences.slice(0, 4)) lines.push(`    ! ${diff}`);
  }
  lines.push(`两段动态程序模型/锚点不同：${report.distinctPrograms}`);
  return lines;
}

export { parseProgramMarkers };
