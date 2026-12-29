#!/usr/bin/env bun
/**
 * M1 isolated BDS smoke verification.
 *
 * Safety boundary:
 * - Never touches /srv instances, services, worlds, deployments, credentials or
 *   secrets. The BDS source directory is read-only input copied into a brand
 *   new /tmp/opencode work directory.
 * - Creates an independent brand new world and behavior pack inside that work
 *   directory only.
 * - Starts BDS only after proving a private network namespace with only `lo`
 *   and no routes, and runs BDS as the invoking non-root uid/gid.
 * - Stops BDS with its normal `stop` console command and never hard-kills it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { modelMetaLine, normalizeGenerated, type NormalizedModel } from './normalize.js';
import {
  PLACEMENT_SITES,
  PLACEMENT_TICKING_AREAS,
  SENTINEL_BLOCK,
  WRITE_MAX_REGRESSION_COLUMN,
  type PlacementSite,
  type PlacementSize,
  type PlacementVec3,
} from './placement-layout.js';
import {
  MAZE_MARKER,
  MAZE_MODULE_UUID,
  MAZE_PACK_FOLDER,
  MAZE_PACK_UUID,
  MAZE_SERVER_NAME,
  MAZE_WORLD_FOLDER,
  MAZE_WORLD_NAME,
} from './maze-layout.js';
import {
  createMazeLocalData,
  evaluateMaze,
  mazeSummaryLines,
  parseMazeMarkers,
  type MazeLocalData,
  type MazeReport,
} from './maze-eval.js';
import {
  PROGRAM_MARKER,
  PROGRAM_MODULE_UUID,
  PROGRAM_PACK_FOLDER,
  PROGRAM_PACK_UUID,
  PROGRAM_SERVER_NAME,
  PROGRAM_WORLD_FOLDER,
  PROGRAM_WORLD_NAME,
  type ProgramPlan,
} from './program-shared.js';
import { createProgramPlan, encodeProgramPlanCommands } from './program-plan.js';
import {
  createProgramLocalData,
  evaluateProgram,
  parseProgramMarkers,
  programSummaryLines,
  type ParseProgramLike,
  type ProgramLocalData,
  type ProgramReport,
} from './program-eval.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..', '..');
const BUILDING_PATH = join(REPO_ROOT, 'examples', 'demo-arch', 'building.ts');
const GAME_ENTRY_PATH = join(SCRIPT_PATH, '..', 'game-entry.ts');
const PLACEMENT_ENTRY_PATH = join(SCRIPT_PATH, '..', 'placement-entry.ts');
const PLACEMENT_CASES_PATH = join(SCRIPT_PATH, '..', 'placement-cases.ts');
const MAZE_ENTRY_PATH = join(SCRIPT_PATH, '..', 'maze-entry.ts');
const MAZE_EXAMPLE_PATH = join(REPO_ROOT, 'examples', 'procedural-maze', 'building.ts');
const PROGRAM_ENTRY_PATH = join(SCRIPT_PATH, '..', 'program-entry.ts');
const DEFAULT_BDS_SOURCE = '/srv/game/server2';
const TEMP_ROOT = '/tmp/opencode';
const HEIGHTS = [4, 7] as const;
const MARKER = 'BEWRIGHT_M1';
const M2_MARKER = 'BEWRIGHT_M2';
const PACK_UUID = '8f10ecd4-1066-4ab2-a246-4f313159311e';
const MODULE_UUID = 'a12e82bd-678a-487a-890f-62b3303d520b';
const PACK_UUID_M2 = '458ddbd9-b675-4d0b-9645-c0fffb8e77d6';
const MODULE_UUID_M2 = '2501712f-33c1-44b5-a857-d5444184ffe4';
const WORLD_FOLDER = 'bewright-m1-smoke';
const RESERVED_PORTS = new Set([
  19132, 19133, 19134, 19135, 19136, 19137, 19138, 19139, 19140, 31000, 31003,
]);
const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
  'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode',
  'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events',
  'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

interface Options {
  bdsSource: string;
  port?: number;
  sudoNetns: boolean;
  startupTimeoutMs: number;
  scriptTimeoutMs: number;
  stopTimeoutMs: number;
  keep: boolean;
  json: boolean;
  bundleOnly: boolean;
  placement: boolean;
  maze: boolean;
  program: boolean;
}

interface BdsIsolation {
  ok: boolean;
  mechanism: string;
  detail: string;
  privileged?: boolean;
  uid?: number;
  gid?: number;
}

interface PackInfo {
  packDir?: string;
  files: Array<{ path: string; bytes: number }>;
  scriptBytes: number;
  manifestBytes: number;
  totalBytes: number;
  externalImports: string[];
  requireCalls: number;
  graph: Array<{ path: string; bytes: number; imports: string[] }>;
  forbidden: string[];
}

interface HeightComparison {
  localCells: number;
  bdsCells: number;
  metaPresent: boolean;
  argsMatch: boolean;
  boundsMatch: boolean;
  countMatch: boolean;
  cellsMatch: boolean;
  localSha256: string;
  bdsSha256: string;
  differences: string[];
}

interface BdsResult {
  ran: boolean;
  ok: boolean;
  status: 'passed' | 'failed' | 'blocked';
  reason?: string;
  workDir?: string;
  logFile?: string;
  port?: number;
  udpPort?: number;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  logEvidence?: {
    version?: string;
    levelName?: string;
    openingLevel?: string;
    serverStarted?: string;
    quitCorrectly: boolean;
  };
  successMarker?: string;
  gameDone: boolean;
  scriptErrors: string[];
  unexpectedErrors: string[];
  offlineNetworkErrors: string[];
  heightMarkers: Record<string, { ok: boolean; count?: number; error?: string }>;
  comparison: Record<string, HeightComparison>;
  placement?: PlacementReport;
  maze?: MazeReport;
  program?: ProgramReport;
  logTail?: string[];
  cleanup: 'removed' | 'kept' | 'not-created';
}

interface MetaImport {
  path?: string;
  original?: string;
  kind?: string;
  external?: boolean;
}

interface Metafile {
  inputs?: Record<string, { bytes?: number; imports?: MetaImport[] }>;
  outputs?: Record<string, { bytes?: number; imports?: MetaImport[] }>;
}

interface BuildOutput {
  path?: string;
  size?: number;
  text(): Promise<string>;
}

interface BuildResult {
  success: boolean;
  logs: Array<{ message?: string }>;
  outputs: BuildOutput[];
  metafile?: Metafile;
}

const usage = `用法：bun --conditions=bewright-src tools/bedrock-smoke/run.ts [选项]

默认（M1）隔离 BDS 行为包 smoke：
  直接打包 examples/demo-arch/building.ts（仅 external @minecraft/server），
  在独立新世界通过 worldLoad 调用 @bewright/runtime 的 generateBuilding，
  以 height 4 和 7 生成内存模型并输出规范化逐格数据，宿主与本地结果比对。

--placement（M2）隔离 BDS 放置 smoke：
  打包 @bewright/bedrock 的 startBuild，在新建世界临时 tickingarea 中跨区块
  负坐标放置 height 4/7，逐格回读真实方块并验证留空、显式空气、越界/无效状态
  零写入、取消停止与重开，同时记录 dimension.heightRange 原始值与边界探测。

--maze（M3）隔离 BDS 程序化迷宫 smoke：
  加载 examples/procedural-maze/building.ts，在不同种子/尺寸跨区块负坐标与平移
  站点实测 startBuild 写入，紧凑分行逐格回读，验证 BFS 路径与锚点、计算阶段/
  写入阶段取消和并发每 tick 单 job 轮转共享预算。

--program（M4）隔离 BDS 动态程序 smoke：
  行为包只含通用 scriptevent 接收器；worldLoad ready 后宿主经 BDS stdin 控制台
  scriptevent bewright:program 分块传入两段未打包程序 JSON 与测试场景，脚本现场
  parseProgram + startBuild，逐格/锚点对照 Bun，验证非法版本/指令、执行超限零写入
  与计算取消。

选项：
  --placement               切换到 M2 放置验证模式（默认仍为 M1 内存模型验证）
  --maze                    切换到 M3 迷宫验证模式（默认仍为 M1）
  --program                 切换到 M4 动态程序验证模式（默认仍为 M1）
  --bds-source DIR          只读复制 BDS 与官方依赖的源目录（默认 ${DEFAULT_BDS_SOURCE}）
  --sudo-netns              显式允许仅用 sudo -n 建立私有 network namespace；
                            默认不提权，BDS 始终以当前普通用户 uid/gid 运行
  --port N                  指定隔离 BDS 端口（默认自动选择独立空 UDP 端口）
  --startup-timeout-ms N    等待 Server started 的超时，默认 90000
  --script-timeout-ms N     等待高度 4/7 成功标记的超时，默认 30000
  --stop-timeout-ms N       发送 stop 后等待正常退出的时间，默认 60000
  --bundle-only             只做本地模型、Bun 打包、依赖检查，不启动 BDS（不构成 BDS 验收）
  --keep                    保留 /tmp/opencode 下本次新建的临时目录
  --json                    输出机器可读 JSON
  --help                    显示本帮助

安全边界：只在 unshare -n 可验证的独立 network namespace 中启动 BDS；不可用时
报告 blocked 且绝不启动 BDS。不触碰 /srv 下的线上进程、端口、世界或部署，不复制
permissions/allowlist/server.properties 等含本机记录的文件，不使用强杀。`;

function requireValue(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`${flag} 需要参数值`);
  return value;
}

function positiveInt(value: string | undefined, flag: string): number {
  const parsed = Number(requireValue(value, flag));
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${flag} 必须是正整数：${value}`);
  return parsed;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    bdsSource: DEFAULT_BDS_SOURCE,
    sudoNetns: false,
    startupTimeoutMs: 90_000,
    scriptTimeoutMs: 30_000,
    stopTimeoutMs: 60_000,
    keep: false,
    json: false,
    bundleOnly: false,
    placement: false,
    maze: false,
    program: false,
  };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift()!;
    if (arg === '--help' || arg === '-h') {
      console.log(usage);
      process.exit(0);
    } else if (arg === '--sudo-netns') opts.sudoNetns = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--bundle-only') opts.bundleOnly = true;
    else if (arg === '--placement') opts.placement = true;
    else if (arg === '--maze') opts.maze = true;
    else if (arg === '--program') opts.program = true;
    else if (arg === '--bds-source') opts.bdsSource = resolve(requireValue(args.shift(), arg));
    else if (arg === '--port') {
      const port = Number(requireValue(args.shift(), arg));
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED_PORTS.has(port))
        throw new Error(`--port 必须是 1024..65535 且不使用保留端口：${port}`);
      opts.port = port;
    } else if (arg === '--startup-timeout-ms') opts.startupTimeoutMs = positiveInt(args.shift(), arg);
    else if (arg === '--script-timeout-ms') opts.scriptTimeoutMs = positiveInt(args.shift(), arg);
    else if (arg === '--stop-timeout-ms') opts.stopTimeoutMs = positiveInt(args.shift(), arg);
    else throw new Error(`未知参数：${arg}\n${usage}`);
  }
  return opts;
}

const NETNS_PROBE = `
set -e
test "$(id -u)" = "$1"
test "$(id -g)" = "$2"
awk 'NR>2 { sub(/:.*/, "", $1); gsub(/ /, "", $1); n++; if ($1 != "lo") bad=1 } END { exit bad || n != 1 }' /proc/net/dev
if grep -Eq '^[^I]' /proc/net/route; then exit 1; fi
if awk 'NF && $NF != "lo" { exit 1 }' /proc/net/ipv6_route; then :; else exit 1; fi
`;

function checkBdsIsolation(options: Options): BdsIsolation {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined)
    return { ok: false, mechanism: 'unknown', detail: '无法读取当前 uid/gid' };
  if (uid === 0)
    return { ok: false, mechanism: 'refused', detail: '拒绝以 root 运行 BDS/脚本；请用普通用户执行' };
  const baseArgs = [
    '--net',
    '--setgid',
    String(gid),
    '--setuid',
    String(uid),
    '--',
    '/bin/sh',
    '-c',
    NETNS_PROBE,
    'netns-probe',
    String(uid),
    String(gid),
  ];
  const command = options.sudoNetns ? 'sudo' : 'unshare';
  const args = options.sudoNetns
    ? ['-n', '/usr/bin/unshare', ...baseArgs]
    : ['-n', ...baseArgs];
  const probe = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
  const mechanism = options.sudoNetns
    ? `sudo -n /usr/bin/unshare --net --setgid ${gid} --setuid ${uid}`
    : 'unshare -n';
  if (probe.error) {
    return { ok: false, mechanism, detail: `无法执行 ${command}：${probe.error.message}` };
  }
  if (probe.status !== 0) {
    const reason = (probe.stderr || probe.stdout || '').trim();
    return {
      ok: false,
      mechanism,
      detail: `无法建立隔离 network namespace（exit ${probe.status}${reason ? `: ${reason}` : ''}）`,
    };
  }
  return {
    ok: true,
    mechanism,
    detail: `私有 network namespace 仅含 lo、无外部路由；BDS 以普通用户 uid=${uid} gid=${gid} 运行`,
    privileged: options.sudoNetns,
    uid,
    gid,
  };
}

function bindUdpPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const address = socket.address();
      const port = typeof address === 'object' ? address.port : 0;
      socket.close(() => resolvePort(port));
    });
  });
}

async function choosePorts(requested?: number): Promise<{ port: number; udpPort: number }> {
  if (requested !== undefined) {
    const udpPort = requested + 1;
    if (udpPort > 65535 || RESERVED_PORTS.has(udpPort))
      throw new Error(`--port ${requested} 无法分配相邻的独立 UDP 端口`);
    return { port: requested, udpPort };
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = await bindUdpPort();
    const second = await bindUdpPort();
    if (
      first !== second &&
      !RESERVED_PORTS.has(first) &&
      !RESERVED_PORTS.has(second) &&
      Math.abs(first - second) === 1
    )
      return { port: Math.min(first, second), udpPort: Math.max(first, second) };
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = await bindUdpPort();
    const second = await bindUdpPort();
    if (first !== second && !RESERVED_PORTS.has(first) && !RESERVED_PORTS.has(second))
      return { port: first, udpPort: second };
  }
  throw new Error('无法找到两个互不冲突的独立 UDP 端口');
}

interface BdsPackConfig {
  worldFolder: string;
  worldName: string;
  packUuid: string;
  packFolder: string;
  serverName: string;
}

const M1_BDS_CONFIG: BdsPackConfig = {
  worldFolder: WORLD_FOLDER,
  worldName: 'BEWright M1 Smoke',
  packUuid: PACK_UUID,
  packFolder: 'bewright_m1_smoke',
  serverName: 'BEWrightM1Smoke',
};

const M2_BDS_CONFIG: BdsPackConfig = {
  worldFolder: 'bewright-m2-smoke',
  worldName: 'BEWright M2 Placement Smoke',
  packUuid: PACK_UUID_M2,
  packFolder: 'bewright_m2_smoke',
  serverName: 'BEWrightM2Smoke',
};

const M3_BDS_CONFIG: BdsPackConfig = {
  worldFolder: MAZE_WORLD_FOLDER,
  worldName: MAZE_WORLD_NAME,
  packUuid: MAZE_PACK_UUID,
  packFolder: MAZE_PACK_FOLDER,
  serverName: MAZE_SERVER_NAME,
};

const M4_BDS_CONFIG: BdsPackConfig = {
  worldFolder: PROGRAM_WORLD_FOLDER,
  worldName: PROGRAM_WORLD_NAME,
  packUuid: PROGRAM_PACK_UUID,
  packFolder: PROGRAM_PACK_FOLDER,
  serverName: PROGRAM_SERVER_NAME,
};

function serverProperties(port: number, udpPort: number, config: BdsPackConfig): string {
  return [
    `server-name=${config.serverName}`,
    'gamemode=adventure',
    'force-gamemode=false',
    'difficulty=peaceful',
    'allow-cheats=true',
    'max-players=1',
    'online-mode=false',
    'allow-list=false',
    `server-port=${port}`,
    `server-udp-ports=${udpPort}`,
    'transport=nethernet',
    'enable-lan-visibility=false',
    'emit-server-telemetry=false',
    `level-name=${config.worldFolder}`,
    'level-seed=',
    'default-player-permission-level=member',
    'view-distance=4',
    'tick-distance=4',
    'player-idle-timeout=30',
    'content-log-file-enabled=false',
    'content-log-console-output-enabled=true',
    'content-log-level=info',
    'compression-threshold=1',
    'compression-algorithm=zlib',
    'allow-outbound-script-debugging=false',
    'allow-inbound-script-debugging=false',
    'script-debugger-auto-attach=disabled',
    'texturepack-required=false',
    'disable-player-interaction=false',
    '',
  ].join('\n');
}

interface LocalIntegration {
  runtime: {
    generateBuilding(
      definition: unknown,
      params?: Record<string, number | string | boolean>,
    ): { world: unknown; bounds: unknown; args: Record<string, unknown> };
  };
  arch: unknown;
  createBedrockWorld(options: {
    parentDir: string;
    folderName?: string;
    name: string;
    spawn?: readonly [number, number, number];
    seed?: number;
  }): Promise<{ world: string; folderName: string; name: string }>;
}

async function loadIntegration(): Promise<LocalIntegration> {
  try {
    const runtime = await import('@bewright/runtime');
    const buildingModule = (await import(pathToFileURL(BUILDING_PATH).href)) as { default?: unknown };
    const worldModule = await import('@bewright/world/bedrock');
    if (!buildingModule.default) throw new Error(`${BUILDING_PATH} 没有 default 建筑定义`);
    if (typeof runtime.generateBuilding !== 'function')
      throw new Error('@bewright/runtime 缺少 generateBuilding');
    if (typeof worldModule.createBedrockWorld !== 'function')
      throw new Error('@bewright/world/bedrock 缺少 createBedrockWorld');
    return {
      runtime: runtime as LocalIntegration['runtime'],
      arch: buildingModule.default,
      createBedrockWorld: worldModule.createBedrockWorld as LocalIntegration['createBedrockWorld'],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `无法加载 @bewright/runtime / 建筑定义 / @bewright/world/bedrock：${reason}\n` +
        '先完成工作区依赖与构建，再重新运行：\n' +
        '  bun install && bun run build\n' +
        '或直接使用源码条件运行（runtime 无需 dist）：\n' +
        '  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --sudo-netns',
    );
  }
}

function createLocalModels(integration: LocalIntegration): Record<string, NormalizedModel> {
  const models: Record<string, NormalizedModel> = {};
  for (const height of HEIGHTS) {
    const generated = integration.runtime.generateBuilding(integration.arch, { height });
    models[String(height)] = normalizeGenerated(
      generated as Parameters<typeof normalizeGenerated>[0],
    );
  }
  return models;
}

function normalizeInputPath(inputPath: string): { abs: string; display: string } {
  const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(process.cwd(), inputPath);
  const rel = relative(REPO_ROOT, abs);
  return { abs, display: rel && !rel.startsWith('..') ? rel : abs };
}

function extractImportSpecifiers(bundleText: string): string[] {
  const specifiers = new Set<string>();
  for (const match of bundleText.matchAll(
    /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
  ))
    specifiers.add(match[1]);
  for (const match of bundleText.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g))
    specifiers.add(match[1]);
  return [...specifiers].sort();
}

function analyzeBuild(meta: Metafile | undefined, bundleText: string): Omit<PackInfo, 'packDir' | 'files' | 'scriptBytes' | 'manifestBytes' | 'totalBytes'> {
  const graph: PackInfo['graph'] = [];
  const inputSpecifiers = new Set<string>();
  const externalImports = new Set(extractImportSpecifiers(bundleText));
  for (const output of Object.values(meta?.outputs ?? {})) {
    for (const imp of output.imports ?? []) {
      if (imp.path && !imp.path.startsWith('.') && !imp.path.startsWith('/'))
        externalImports.add(imp.original ?? imp.path);
    }
  }
  for (const [key, info] of Object.entries(meta?.inputs ?? {})) {
    const { display } = normalizeInputPath(key);
    const imports = (info.imports ?? []).map((imp) => imp.original ?? imp.path ?? '').filter(Boolean);
    for (const specifier of imports) inputSpecifiers.add(specifier);
    graph.push({ path: display, bytes: info.bytes ?? 0, imports: imports.sort() });
  }
  graph.sort((a, b) => a.path.localeCompare(b.path));

  const forbidden: string[] = [];
  for (const specifier of new Set([...inputSpecifiers, ...externalImports])) {
    if (specifier.startsWith('node:') || specifier.startsWith('bun:'))
      forbidden.push(`禁止的 Node/Bun 内置模块引用：${specifier}`);
    const bare = specifier.replace(/^node:/, '').replace(/^bun:/, '');
    if (NODE_BUILTINS.has(bare))
      forbidden.push(`禁止的 Node/Bun 内置模块引用：${specifier}`);
    if (
      /@begame\b/.test(specifier) ||
      /@minecraft\/server-net\b/.test(specifier) ||
      /@minecraft\/server-ui\b/.test(specifier) ||
      /^three(\/|$)/.test(specifier) ||
      specifier.startsWith('@bewright/preview') ||
      specifier.startsWith('@bewright/leveldb') ||
      specifier.startsWith('@bewright/world')
    )
      forbidden.push(`禁止的打包依赖：${specifier}`);
  }
  for (const entry of graph) {
    const path = entry.path;
    if (
      path.includes('/packages/preview/') ||
      path.includes('/packages/leveldb/') ||
      path.includes('/packages/world/') ||
      path.includes('/src/preview/') ||
      path.includes('/src/targets/') ||
      path.includes('/src/mesh/') ||
      path.includes('/src/project/') ||
      path.includes('/src/cli/') ||
      path.includes('/node_modules/three/') ||
      path.includes('/@begame/') ||
      path.includes('/@minecraft/server-net/') ||
      path.includes('/@minecraft/server-ui/')
    )
      forbidden.push(`依赖图包含禁止模块：${path}`);
    const nodeModules = path.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/);
    if (nodeModules) {
      const packageName = nodeModules[1];
      if (
        packageName === 'three' ||
        packageName.startsWith('@begame/') ||
        packageName === '@minecraft/server-net' ||
        packageName === '@minecraft/server-ui' ||
        packageName === '@bewright/preview' ||
        packageName === '@bewright/leveldb' ||
        packageName === '@bewright/world'
      )
        forbidden.push(`依赖图包含禁止 npm 包：${packageName}`);
      else if (NODE_BUILTINS.has(packageName))
        forbidden.push(`依赖图包含 Node/Bun 内置模块：${packageName}`);
    }
  }
  const externalList = [...externalImports].sort();
  if (externalList.length !== 1 || externalList[0] !== '@minecraft/server')
    forbidden.push(`external 必须且只能是 @minecraft/server，实际：${JSON.stringify(externalList)}`);
  const requireCalls = (bundleText.match(/\brequire\s*\(/g) ?? []).length;
  if (requireCalls) forbidden.push(`打包产物仍包含 ${requireCalls} 处 require()`);

  return {
    externalImports: externalList,
    requireCalls,
    graph,
    forbidden: [...new Set(forbidden)],
  };
}

async function buildBehaviorPack(
  workDir: string,
  mode: 'm1' | 'm2' | 'm3' | 'm4' = 'm1',
): Promise<{ packInfo: PackInfo; packDir: string }> {
  const bunRuntime = (
    globalThis as unknown as {
      Bun?: {
        build(options: Record<string, unknown>): Promise<BuildResult>;
      };
    }
  ).Bun;
  if (!bunRuntime) throw new Error('当前进程不在 Bun 中，无法调用 Bun.build');
  const entryPath =
    mode === 'm4'
      ? PROGRAM_ENTRY_PATH
      : mode === 'm3'
        ? MAZE_ENTRY_PATH
        : mode === 'm2'
          ? PLACEMENT_ENTRY_PATH
          : GAME_ENTRY_PATH;
  const result = await bunRuntime.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'esm',
    conditions: ['bewright-src'],
    external: ['@minecraft/server'],
    minify: false,
    sourcemap: 'none',
    metafile: true,
    write: false,
  });
  if (!result.success) {
    const logs = result.logs.map((log) => log.message ?? JSON.stringify(log)).join('\n');
    if (
      mode !== 'm1' &&
      (logs.includes('@bewright/bedrock') ||
        logs.includes('packages/bedrock') ||
        logs.includes('procedural-maze') ||
        logs.includes('parseProgram'))
    ) {
      const modeName = mode === 'm4' ? 'M4' : mode === 'm3' ? 'M3' : 'M2';
      const extra = mode === 'm4' ? '/parseProgram' : mode === 'm3' ? '/examples/procedural-maze' : '';
      const flag = mode === 'm4' ? '--program' : mode === 'm3' ? '--maze' : '--placement';
      throw new Error(
        `${modeName} 依赖 @bewright/bedrock${extra} 尚不可用或不完整：\n${logs}\n` +
          '先完成集成后重跑：\n' +
          '  bun install && bun run build\n' +
          `  bun --conditions=bewright-src tools/bedrock-smoke/run.ts ${flag} --sudo-netns`,
      );
    }
    throw new Error(`Bun 打包行为包脚本失败：\n${logs}`);
  }
  const jsOutput = result.outputs.find((output) => output.path?.endsWith('.js')) ?? result.outputs[0];
  if (!jsOutput) throw new Error('Bun 打包没有产出脚本');
  const scriptText = await jsOutput.text();
  const analysis = analyzeBuild(result.metafile, scriptText);
  if (analysis.forbidden.length)
    throw new Error(`行为包依赖检查失败：\n- ${analysis.forbidden.join('\n- ')}`);
  if (mode === 'm4') {
    const forbiddenLiterals = [
      'm4-layer-windows',
      'm4-random-grid',
      'm4-invalid-version',
      'm4-invalid-instruction',
      'unknown_instruction',
    ].filter((literal) => scriptText.includes(literal));
    if (forbiddenLiterals.length)
      throw new Error(
        `M4 行为包静态包含程序文本标记：${forbiddenLiterals.join(', ')}；程序只能由 scriptevent 运行时传入`,
      );
  }

  const packDir = join(workDir, 'bedrock-smoke-pack');
  const scriptsDir = join(packDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const manifest = {
    format_version: 2,
    header: {
      name:
        mode === 'm4'
          ? 'BEWright M4 Program Smoke'
          : mode === 'm3'
            ? 'BEWright M3 Maze Smoke'
            : mode === 'm2'
              ? 'BEWright M2 Placement Smoke'
              : 'BEWright M1 Smoke',
      description:
        mode === 'm4'
          ? 'Isolated BDS live-program runner: parses two unbundled host scriptevent programs and runs startBuild.'
          : mode === 'm3'
            ? 'Isolated BDS procedural-maze verification: layouts, anchors, BFS, cancellation and concurrency.'
            : mode === 'm2'
              ? 'Isolated BDS placement verification for startBuild, readback, cancellation and invalid inputs.'
              : 'Isolated BDS in-memory verification of demo-arch heights 4 and 7.',
      uuid:
        mode === 'm4'
          ? PROGRAM_PACK_UUID
          : mode === 'm3'
            ? MAZE_PACK_UUID
            : mode === 'm2'
              ? PACK_UUID_M2
              : PACK_UUID,
      version: [1, 0, 0],
      min_engine_version: [1, 21, 0],
    },
    modules: [
      {
        type: 'script',
        language: 'javascript',
        uuid:
          mode === 'm4'
            ? PROGRAM_MODULE_UUID
            : mode === 'm3'
              ? MAZE_MODULE_UUID
              : mode === 'm2'
                ? MODULE_UUID_M2
                : MODULE_UUID,
        version: [1, 0, 0],
        entry: 'scripts/main.js',
      },
    ],
    dependencies: [{ module_name: '@minecraft/server', version: '2.10.0' }],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = join(packDir, 'manifest.json');
  const scriptPath = join(scriptsDir, 'main.js');
  await writeFile(manifestPath, manifestText);
  await writeFile(scriptPath, scriptText);
  const manifestBytes = Buffer.byteLength(manifestText);
  const scriptBytes = Buffer.byteLength(scriptText);
  const files = [
    { path: 'manifest.json', bytes: manifestBytes },
    { path: 'scripts/main.js', bytes: scriptBytes },
  ];
  return {
    packDir,
    packInfo: {
      packDir,
      files,
      scriptBytes,
      manifestBytes,
      totalBytes: manifestBytes + scriptBytes,
      ...analysis,
    },
  };
}

type CreateBedrockWorld = LocalIntegration['createBedrockWorld'];

interface PreparedBds {
  bdsDir: string;
  binary: string;
  worldDir: string;
}

async function copyIfExists(source: string, destination: string): Promise<void> {
  if (!existsSync(source)) return;
  await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
}

async function prepareIsolatedBds(
  sourceDir: string,
  workDir: string,
  packDir: string,
  port: number,
  udpPort: number,
  createBedrockWorld: CreateBedrockWorld,
  config: BdsPackConfig,
): Promise<PreparedBds> {
  const sourceBinary = join(sourceDir, 'bedrock_server');
  if (!existsSync(sourceBinary))
    throw new Error(`BDS 源目录缺少 bedrock_server：${sourceDir}`);
  const bdsDir = join(workDir, 'bds');
  await mkdir(join(bdsDir, 'worlds'), { recursive: true });
  const binary = join(bdsDir, 'bedrock_server');
  await copyFile(sourceBinary, binary);
  await chmod(binary, 0o755);
  for (const dir of [
    'definitions',
    'behavior_packs',
    'resource_packs',
    'treatments',
    'world_templates',
  ])
    await copyIfExists(join(sourceDir, dir), join(bdsDir, dir));
  for (const file of [
    'data/bootstrap.json',
    'packetlimitconfig.json',
    'profanity_filter.wlist',
    'bedrock_server_how_to.html',
  ]) {
    const source = join(sourceDir, file);
    if (!existsSync(source)) continue;
    await mkdir(dirname(join(bdsDir, file)), { recursive: true });
    await copyFile(source, join(bdsDir, file));
  }
  // Write fresh local permission/allowlist/config files instead of copying any
  // live server records (permissions.json, allowlist.json, server.properties).
  await writeFile(join(bdsDir, 'permissions.json'), '[]\n');
  await writeFile(join(bdsDir, 'allowlist.json'), '[]\n');
  await mkdir(join(bdsDir, 'config', 'default'), { recursive: true });
  await writeFile(
    join(bdsDir, 'config', 'default', 'permissions.json'),
    `${JSON.stringify({ allowed_modules: ['@minecraft/server'] }, null, 2)}\n`,
  );
  await writeFile(join(bdsDir, 'server.properties'), serverProperties(port, udpPort, config));

  const created = await createBedrockWorld({
    parentDir: join(bdsDir, 'worlds'),
    folderName: config.worldFolder,
    name: config.worldName,
    spawn: [0, -59, 0],
    seed: 0,
  });
  const worldDir = created.world;
  await mkdir(join(worldDir, 'behavior_packs'), { recursive: true });
  await cp(packDir, join(worldDir, 'behavior_packs', config.packFolder), {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  await writeFile(
    join(worldDir, 'world_behavior_packs.json'),
    `${JSON.stringify([{ pack_id: config.packUuid, version: [1, 0, 0] }], null, 2)}\n`,
  );
  await writeFile(join(worldDir, 'world_resource_packs.json'), '[]\n');
  return { bdsDir, binary, worldDir };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function stripColor(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, '').replace(/§[0-9a-fk-or]/gi, '').trim();
}

function errorLinesFromLog(log: string): {
  scriptErrors: string[];
  unexpectedErrors: string[];
  offlineNetworkErrors: string[];
} {
  const lines = log.split(/\r?\n/).filter(Boolean);
  const errorLines = lines.filter((line) => /\[.*?\bERROR\]/i.test(line));
  const scriptErrors = errorLines.filter(
    (line) =>
      /\[Scripting\]/i.test(line) ||
      /Content Error/i.test(line) ||
      /\b(TypeError|ReferenceError|SyntaxError|RangeError|Exception)\b/i.test(line),
  );
  const isNetworkLine = (line: string) =>
    /signaling|telemetry|playfab|xbox|network|socket|dns|http|internet|connect|sign.?in|auth/i.test(
      line,
    );
  const offlineNetworkErrors = errorLines.filter(
    (line) => isNetworkLine(line) && !scriptErrors.includes(line),
  );
  const unexpectedErrors = errorLines.filter(
    (line) => !scriptErrors.includes(line) && !offlineNetworkErrors.includes(line),
  );
  return { scriptErrors, unexpectedErrors, offlineNetworkErrors };
}

function pickLine(log: string, pattern: RegExp): string | undefined {
  return log.split(/\r?\n/).find((line) => pattern.test(line))?.trim();
}

function markdownTail(log: string, count: number): string[] {
  return log.split(/\r?\n/).filter(Boolean).slice(-count);
}

function parseGameMarkers(log: string): {
  meta: Map<string, { args?: unknown; bounds?: unknown; cellCount?: number; error?: string }>;
  cells: Map<string, string[]>;
  heightMarkers: BdsResult['heightMarkers'];
  successMarker?: string;
  gameDone: boolean;
  parseErrors: string[];
} {
  const metaByHeight = new Map<string, { args?: unknown; bounds?: unknown; cellCount?: number; error?: string }>();
  const cells = new Map<string, string[]>();
  const heightMarkers: BdsResult['heightMarkers'] = {};
  const parseErrors: string[] = [];
  let successMarker: string | undefined;
  let gameDone = false;
  for (const height of HEIGHTS) {
    metaByHeight.set(String(height), {});
    cells.set(String(height), []);
    heightMarkers[String(height)] = { ok: false };
  }
  for (const rawLine of log.split(/\r?\n/)) {
    const clean = stripColor(rawLine);
    const index = clean.indexOf(`${MARKER}|`);
    if (index < 0) continue;
    const line = clean.slice(index);
    const parts = line.split('|');
    const kind = parts[1];
    const height = parts[2];
    if (kind === 'meta') {
      try {
        const parsed = JSON.parse(parts.slice(3).join('|')) as {
          args?: unknown;
          bounds?: unknown;
          cellCount?: number;
        };
        metaByHeight.set(height, parsed);
      } catch (error) {
        parseErrors.push(`无法解析 ${height} 元数据：${String(error)}`);
      }
    } else if (kind === 'cell') {
      if (!cells.has(height)) cells.set(height, []);
      cells.get(height)!.push(parts.slice(3).join('|'));
    } else if (kind === 'height') {
      if (parts[3] === 'ok') {
        const count = Number(parts[4]);
        heightMarkers[height] = { ok: true, count };
      } else {
        heightMarkers[height] = {
          ok: false,
          error: parts.slice(4).join('|'),
        };
      }
    } else if (kind === 'done') {
      gameDone = true;
      if (parts[2] === 'ok') successMarker = line;
    }
  }
  return { meta: metaByHeight, cells, heightMarkers, successMarker, gameDone, parseErrors };
}

function sha256Lines(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function compareHeights(
  localModels: Record<string, NormalizedModel>,
  parsed: ReturnType<typeof parseGameMarkers>,
): Record<string, HeightComparison> {
  const comparison: Record<string, HeightComparison> = {};
  for (const height of HEIGHTS) {
    const key = String(height);
    const local = localModels[key];
    const localCells = [...local.cells].sort();
    const bdsCellsRaw = parsed.cells.get(key) ?? [];
    const bdsCells = [...bdsCellsRaw].sort();
    const meta = parsed.meta.get(key) ?? {};
    const metaPresent = Object.keys(meta).length > 0 && meta.args !== undefined;
    const localMeta = JSON.parse(modelMetaLine(local)) as {
      args: unknown;
      bounds: unknown;
      cellCount: number;
    };
    const argsMatch = metaPresent && JSON.stringify(meta.args) === JSON.stringify(localMeta.args);
    const boundsMatch = metaPresent && JSON.stringify(meta.bounds) === JSON.stringify(localMeta.bounds);
    const countMatch =
      metaPresent &&
      local.cellCount === bdsCellsRaw.length &&
      meta.cellCount === local.cellCount;
    const cellsMatch =
      localCells.length === bdsCells.length &&
      localCells.every((cell, index) => cell === bdsCells[index]);
    const differences: string[] = [];
    if (!metaPresent) differences.push('缺少高度元数据标记');
    else {
      if (!argsMatch)
        differences.push(`args 不一致：local=${JSON.stringify(localMeta.args)} bds=${JSON.stringify(meta.args)}`);
      if (!boundsMatch)
        differences.push(`bounds 不一致：local=${JSON.stringify(localMeta.bounds)} bds=${JSON.stringify(meta.bounds)}`);
      if (!countMatch)
        differences.push(
          `格数不一致：local=${local.cellCount} bds=${bdsCellsRaw.length} meta=${String(meta.cellCount)}`,
        );
    }
    if (!cellsMatch) {
      const localSet = new Set(localCells);
      const bdsSet = new Set(bdsCells);
      const missing = localCells.filter((cell) => !bdsSet.has(cell)).slice(0, 5);
      const extra = bdsCells.filter((cell) => !localSet.has(cell)).slice(0, 5);
      differences.push(
        `逐格不一致：local=${localCells.length} bds=${bdsCells.length}` +
          (missing.length ? `；BDS 缺少 ${JSON.stringify(missing)}` : '') +
          (extra.length ? `；BDS 多出 ${JSON.stringify(extra)}` : ''),
      );
      const firstDiff = localCells.findIndex((cell, index) => cell !== bdsCells[index]);
      if (firstDiff >= 0)
        differences.push(
          `首个差异 index=${firstDiff}: local=${localCells[firstDiff]} bds=${bdsCells[firstDiff]}`,
        );
    }
    comparison[key] = {
      localCells: local.cellCount,
      bdsCells: bdsCellsRaw.length,
      metaPresent,
      argsMatch,
      boundsMatch,
      countMatch,
      cellsMatch,
      localSha256: sha256Lines(localCells),
      bdsSha256: sha256Lines(bdsCells),
      differences,
    };
  }
  return comparison;
}

interface PlacementBlockRecord {
  x: number;
  y: number;
  z: number;
  typeId: string;
  states: Record<string, unknown>;
}

interface PlacementScanRecord {
  label: string;
  origin: PlacementVec3;
  size: PlacementSize;
  total: number;
  nonSentinel: number;
}

interface PlacementProgressRecord {
  label: string;
  tag: string;
  phase?: string;
  blocksWritten?: number;
  totalBlocks?: number;
  tick?: number;
}

interface PlacementParsed {
  world: Record<string, unknown> | null;
  height: Record<string, unknown> | null;
  areas: Array<Record<string, unknown>>;
  chunks: Array<Record<string, unknown>>;
  fills: Array<Record<string, unknown>>;
  starts: Array<Record<string, unknown>>;
  progress: Record<string, PlacementProgressRecord[]>;
  dones: Record<string, Array<Record<string, unknown>>>;
  errors: Record<string, Array<Record<string, unknown>>>;
  heightWrites: Array<Record<string, unknown>>;
  heightWriteMax: Record<string, unknown> | null;
  scans: Record<string, PlacementScanRecord>;
  blocks: Record<string, Map<string, string>>;
  duplicateBlocks: string[];
  complete?: string;
  parseErrors: string[];
}

interface PlacementSuccessCheck {
  label: string;
  ok: boolean;
  expectedBlocks: number;
  blocksWritten?: number;
  fillCalls?: number;
  retries?: number;
  ticks?: number;
  bounds?: unknown;
  scanOk: boolean;
  actualSha256?: string;
  expectedSha256?: string;
  differences: string[];
}

interface PlacementFailureCheck {
  label: string;
  expectedCode: string;
  ok: boolean;
  actualCode?: string;
  sync?: boolean;
  differences: string[];
}

interface PlacementScanCheck {
  label: string;
  ok: boolean;
  total?: number;
  nonSentinel?: number;
  expectedNonSentinel?: number;
  expectedSha256?: string;
  actualSha256?: string;
  differences: string[];
}

interface PlacementCancelCheck {
  ok: boolean;
  errorCode?: string;
  changedBefore: number;
  changedAfter: number;
  progressStable: boolean;
  partial: boolean;
  progressAfterDone?: unknown;
  progressAfterWait?: unknown;
  differences: string[];
}

interface HeightWriteProbeSummary {
  label: string;
  y: number | null;
  readBefore: string;
  targetBlock: string;
  fillOk: boolean;
  fillResult: string;
  fillError?: string;
  readAfterCall: string;
  readAfterTick: string;
  effectiveWrite: boolean;
  raw: Record<string, unknown>;
}

interface HeightWriteBoundaryReport {
  probes: Record<string, HeightWriteProbeSummary>;
  effectiveUpper: string;
  summary: string;
}

interface WriteMaxRegressionReport {
  ok: boolean;
  code?: string;
  fillCalls?: number;
  blocksWritten?: number;
  statsZero: boolean;
  maxMinus1Before: string;
  maxMinus1After: string;
  maxMinus1Unchanged: boolean;
  maxUnchanged: boolean;
  raw: Record<string, unknown> | null;
  differences: string[];
}

interface PlacementReport {
  ok: boolean;
  heightRange: Record<string, unknown> | null;
  heightBoundary: Record<string, unknown> | null;
  heightBoundarySemantics: string;
  heightWriteBoundary: HeightWriteBoundaryReport;
  writeMaxRegression: WriteMaxRegressionReport;
  worldLoad: Record<string, unknown> | null;
  tickingAreas: Array<Record<string, unknown>>;
  chunkReadiness: Array<Record<string, unknown>>;
  fills: Array<Record<string, unknown>>;
  successes: Record<string, PlacementSuccessCheck>;
  expectedFailures: Record<string, PlacementFailureCheck>;
  scans: Record<string, PlacementScanCheck>;
  cancel: PlacementCancelCheck;
  progress: Record<string, PlacementProgressRecord[]>;
  errors: Record<string, Array<Record<string, unknown>>>;
  dones: Record<string, Array<Record<string, unknown>>>;
  unloaded: { covered: false; reason: string };
  completeMarker?: string;
  parseErrors: string[];
  failures: string[];
}

interface RunResult {
  ok: boolean;
  status: 'passed' | 'failed' | 'blocked' | 'bundle-only';
  verification: 'bds-isolated' | 'bundle-only' | 'blocked' | 'failed';
  options: Options;
  localModels: Record<string, NormalizedModel>;
  pack: PackInfo;
  isolation: BdsIsolation | null;
  bds: BdsResult | null;
  placement?: PlacementReport;
  maze?: MazeReport;
  program?: ProgramReport;
  cleanup: 'removed' | 'kept';
  error?: string;
}

function canonicalHostStates(states: Record<string, unknown> | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(states ?? {}).sort()) result[key] = states![key];
  return result;
}

function expectedWorldMap(model: NormalizedModel, origin: PlacementVec3): Map<string, string> {
  const map = new Map<string, string>();
  for (const cell of model.cells) {
    const [lx, ly, lz, typeId, states] = JSON.parse(cell) as [
      number,
      number,
      number,
      string,
      Record<string, unknown>,
    ];
    const x = origin.x + lx;
    const y = origin.y + ly;
    const z = origin.z + lz;
    map.set(`${x},${y},${z}`, JSON.stringify([typeId, canonicalHostStates(states)]));
  }
  return map;
}

function expectedWorldBounds(
  model: NormalizedModel,
  origin: PlacementVec3,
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

function sameBox(actual: unknown, expected: { min: number[]; max: number[] }): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const box = actual as { min?: unknown; max?: unknown };
  if (!Array.isArray(box.min) || !Array.isArray(box.max)) return false;
  if (box.min.length !== 3 || box.max.length !== 3) return false;
  return (
    box.min.every((value, index) => value === expected.min[index]) &&
    box.max.every((value, index) => value === expected.max[index])
  );
}

function sortedMapLines(map: Map<string, string>): string[] {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}|${v}`);
}

function parseBlockValue(value: string): [string, Record<string, unknown>] {
  return JSON.parse(value) as [string, Record<string, unknown>];
}

function blockMatches(expected: string, actual: string): boolean {
  const [expectedType, expectedStates] = parseBlockValue(expected);
  const [actualType, actualStates] = parseBlockValue(actual);
  if (expectedType !== actualType) return false;
  return Object.keys(expectedStates).every((key) => actualStates[key] === expectedStates[key]);
}

function projectBlockValue(actual: string, expected: string): string {
  const [actualType, actualStates] = parseBlockValue(actual);
  const [, expectedStates] = parseBlockValue(expected);
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(expectedStates).sort()) projected[key] = actualStates[key];
  return JSON.stringify([actualType, projected]);
}

function parsePlacementMarkers(log: string): PlacementParsed {
  const parsed: PlacementParsed = {
    world: null,
    height: null,
    areas: [],
    chunks: [],
    fills: [],
    starts: [],
    progress: {},
    dones: {},
    errors: {},
    heightWrites: [],
    heightWriteMax: null,
    scans: {},
    blocks: {},
    duplicateBlocks: [],
    parseErrors: [],
  };
  const prefix = `${M2_MARKER}|`;
  for (const rawLine of log.split(/\r?\n/)) {
    const clean = stripColor(rawLine);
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
    else if (kind === 'height') parsed.height = payload;
    else if (kind === 'area') parsed.areas.push(payload);
    else if (kind === 'chunk') parsed.chunks.push(payload);
    else if (kind === 'fill') parsed.fills.push(payload);
    else if (kind === 'start') parsed.starts.push(payload);
    else if (kind === 'height-write') parsed.heightWrites.push(payload);
    else if (kind === 'height-write-max') parsed.heightWriteMax = payload;
    else if (kind === 'progress') {
      const label = String(payload.label);
      (parsed.progress[label] ??= []).push(payload as unknown as PlacementProgressRecord);
    } else if (kind === 'done') {
      const label = String(payload.label);
      (parsed.dones[label] ??= []).push(payload);
    } else if (kind === 'error') {
      const label = String(payload.label);
      (parsed.errors[label] ??= []).push(payload);
    } else if (kind === 'scan') {
      const label = String(payload.label);
      parsed.scans[label] = payload as unknown as PlacementScanRecord;
    } else if (kind === 'block') {
      const block = payload as unknown as PlacementBlockRecord;
      const label = String(payload.label);
      const coord = `${block.x},${block.y},${block.z}`;
      const value = JSON.stringify([block.typeId, canonicalHostStates(block.states)]);
      const map = parsed.blocks[label] ?? (parsed.blocks[label] = new Map());
      if (map.has(coord)) parsed.duplicateBlocks.push(`${label}:${coord}`);
      else map.set(coord, value);
    }
  }
  return parsed;
}

function describeHeightBoundary(height: Record<string, unknown> | null): string {
  if (!height) return 'missing';
  const raw = height.raw as { min?: number; max?: number } | undefined;
  const probes = height.probes as Record<string, Record<string, unknown>> | undefined;
  if (!raw || !probes) return 'missing raw/probes';
  const describeProbe = (probe: Record<string, unknown> | undefined): string => {
    if (!probe) return 'missing';
    if (probe.ok === false)
      return `error(${String(probe.code ?? probe.name ?? probe.message ?? 'unknown')})`;
    if (probe.blockNull === true) return 'null';
    return `block(${String(probe.typeId ?? 'unknown')})`;
  };
  let maxInclusive: boolean | undefined;
  if (
    probes.max?.ok === true &&
    probes.max.blockNull !== true &&
    probes.maxPlus1 &&
    (probes.maxPlus1.ok === false || probes.maxPlus1.blockNull === true)
  )
    maxInclusive = true;
  else if (probes.max?.ok === false) maxInclusive = false;
  return (
    `raw min=${String(raw.min)} max=${String(raw.max)}; ` +
    `atMax=${describeProbe(probes.max)}; maxPlus1=${describeProbe(probes.maxPlus1)}; ` +
    `atMin=${describeProbe(probes.min)}; minMinus1=${describeProbe(probes.minMinus1)}; ` +
    `readMaxInclusive=${String(maxInclusive)}`
  );
}

function compareMapToExpected(
  label: string,
  site: Pick<PlacementSite, 'origin' | 'size'>,
  expectedMap: Map<string, string>,
  parsed: PlacementParsed,
): PlacementScanCheck {
  const scan = parsed.scans[label];
  const actualMap = parsed.blocks[label] ?? new Map<string, string>();
  const differences: string[] = [];
  const volume = site.size[0] * site.size[1] * site.size[2];
  if (!scan) differences.push(`缺少 scan 标记 ${label}`);
  else {
    if (scan.total !== volume) differences.push(`扫描格数 ${String(scan.total)} != ${volume}`);
    if (scan.nonSentinel !== actualMap.size)
      differences.push(`nonSentinel ${String(scan.nonSentinel)} != block 行数 ${actualMap.size}`);
    if (
      scan.origin?.x !== site.origin.x ||
      scan.origin?.y !== site.origin.y ||
      scan.origin?.z !== site.origin.z
    )
      differences.push(`scan origin 不一致：${JSON.stringify(scan.origin)}`);
    if (
      scan.size?.[0] !== site.size[0] ||
      scan.size?.[1] !== site.size[1] ||
      scan.size?.[2] !== site.size[2]
    )
      differences.push(`scan size 不一致：${JSON.stringify(scan.size)}`);
  }
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const [coord, expected] of expectedMap) {
    const actual = actualMap.get(coord);
    if (actual === undefined) missing.push(`${coord} expected=${expected}`);
    else if (!blockMatches(expected, actual))
      mismatched.push(`${coord} expected=${expected} actual=${actual}`);
  }
  const extra: string[] = [];
  for (const [coord, actual] of actualMap) {
    if (!expectedMap.has(coord)) extra.push(`${coord} actual=${actual}`);
  }
  if (missing.length) differences.push(`缺少 ${missing.length} 格，示例 ${JSON.stringify(missing.slice(0, 5))}`);
  if (mismatched.length)
    differences.push(`状态不一致 ${mismatched.length} 格，示例 ${JSON.stringify(mismatched.slice(0, 5))}`);
  if (extra.length) differences.push(`多出 ${extra.length} 格，示例 ${JSON.stringify(extra.slice(0, 5))}`);
  const projectedMap = new Map<string, string>();
  for (const [coord, actual] of actualMap) {
    const expected = expectedMap.get(coord);
    projectedMap.set(
      coord,
      expected !== undefined && blockMatches(expected, actual)
        ? projectBlockValue(actual, expected)
        : actual,
    );
  }
  const expectedSha256 = sha256Lines(sortedMapLines(expectedMap));
  const actualSha256 = sha256Lines(sortedMapLines(projectedMap));
  return {
    label,
    ok: differences.length === 0,
    total: scan?.total,
    nonSentinel: scan?.nonSentinel,
    expectedNonSentinel: expectedMap.size,
    expectedSha256,
    actualSha256,
    differences,
  };
}

function validateResultBounds(bounds: unknown): string[] {
  if (!bounds || typeof bounds !== 'object') return ['bounds 为空或不是 Box'];
  const box = bounds as { min?: unknown; max?: unknown };
  const differences: string[] = [];
  for (const key of ['min', 'max'] as const) {
    const value = box[key];
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !value.every((n) => typeof n === 'number' && Number.isFinite(n))
    )
      differences.push(`bounds.${key} 不是 3 个有限数字`);
  }
  if (differences.length === 0) {
    const min = box.min as number[];
    const max = box.max as number[];
    if (min.some((value, index) => value > max[index]))
      differences.push(`bounds min > max：${JSON.stringify({ min, max })}`);
  }
  return differences;
}

function describeReadProbe(result: unknown): string {
  if (!result || typeof result !== 'object') return 'missing';
  const probe = result as Record<string, unknown>;
  if (probe.ok === false)
    return `error(${String(probe.code ?? probe.name ?? probe.message ?? 'unknown')})`;
  if (probe.blockNull === true) return 'null';
  return `block(${String(probe.typeId ?? 'unknown')})`;
}

function describeFillProbe(fill: unknown): string {
  if (!fill || typeof fill !== 'object') return 'missing';
  const result = fill as Record<string, unknown>;
  if (result.ok === false)
    return `error(${String(result.code ?? result.name ?? result.message ?? 'unknown')})`;
  return `ok(capacity=${String(result.capacity ?? 'n/a')})`;
}

function summarizeHeightWriteBoundary(
  parsed: PlacementParsed,
  failures: string[],
): HeightWriteBoundaryReport {
  const probes: Record<string, HeightWriteProbeSummary> = {};
  for (const raw of parsed.heightWrites) {
    const label = String(raw.label);
    const readBefore = describeReadProbe(raw.readBefore);
    const fillResult = describeFillProbe(raw.fill);
    const fill = raw.fill as Record<string, unknown> | undefined;
    const readAfterCall = describeReadProbe(raw.readAfterCall);
    const readAfterTick = describeReadProbe(raw.readAfterTick);
    const effectiveWrite = raw.effectiveWrite === true;
    probes[label] = {
      label,
      y: typeof raw.y === 'number' ? raw.y : null,
      readBefore,
      targetBlock: String(raw.targetBlock ?? ''),
      fillOk: fill?.ok === true,
      fillResult,
      fillError:
        fill?.ok === false
          ? `${String(fill.name ?? fill.code ?? 'error')}: ${String(fill.message ?? '')}`.trim()
          : undefined,
      readAfterCall,
      readAfterTick,
      effectiveWrite,
      raw,
    };
  }
  for (const label of ['min', 'max-1', 'max', 'max+1'] as const) {
    if (!probes[label]) failures.push(`缺少原生高度写入探针 ${label}`);
  }
  const effective = (label: string): boolean => probes[label]?.effectiveWrite === true;
  const accepted = (label: string): boolean => probes[label]?.fillOk === true;
  let effectiveUpper = 'unknown';
  if (probes['max+1']?.effectiveWrite) effectiveUpper = 'max+1-or-higher';
  else if (probes['max']?.effectiveWrite) effectiveUpper = 'max';
  else if (probes['max-1']?.effectiveWrite) effectiveUpper = 'max-1';
  else if (probes['min']?.effectiveWrite)
    effectiveUpper = 'below-max-1 (only min probe effective)';
  const parts = ['min', 'min-1', 'max-1', 'max', 'max+1']
    .filter((label) => probes[label])
    .map((label) => {
      const probe = probes[label]!;
      return `${label}(y=${String(probe.y)}):fill=${probe.fillResult},afterTick=${probe.readAfterTick},effective=${String(probe.effectiveWrite)}`;
    });
  const summary =
    parts.join('; ') +
    `; accepted=[min:${String(accepted('min'))},max-1:${String(accepted('max-1'))},max:${String(accepted('max'))},max+1:${String(accepted('max+1'))}]; ` +
    `effective=[min:${String(effective('min'))},max-1:${String(effective('max-1'))},max:${String(effective('max'))},max+1:${String(effective('max+1'))}]`;
  return { probes, effectiveUpper, summary };
}

function blockDetailKey(value: unknown): string {
  if (!value || typeof value !== 'object') return 'missing';
  const detail = value as Record<string, unknown>;
  if (detail.ok === false)
    return `error(${String(detail.code ?? detail.name ?? detail.message ?? 'unknown')})`;
  if (detail.blockNull === true) return 'null';
  return JSON.stringify([
    detail.typeId ?? 'missing',
    canonicalHostStates(detail.states as Record<string, unknown> | undefined),
  ]);
}

function summarizeWriteMaxRegression(
  parsed: PlacementParsed,
  failures: string[],
): WriteMaxRegressionReport {
  const raw = parsed.heightWriteMax;
  const differences: string[] = [];
  const beforeKey = blockDetailKey(raw?.beforeMinus1);
  const afterKey = blockDetailKey(raw?.afterMinus1);
  const maxBeforeKey = blockDetailKey(raw?.beforeMax);
  const maxAfterKey = blockDetailKey(raw?.afterMax);
  const errorPayload = raw?.error as { code?: unknown; stats?: unknown } | undefined;
  const parsedError = parsed.errors['write-max-boundary']?.[0];
  const parsedErrorStats = parsedError?.stats as Record<string, unknown> | undefined;
  const markerStats =
    errorPayload?.stats && typeof errorPayload.stats === 'object'
      ? (errorPayload.stats as Record<string, unknown>)
      : undefined;
  const stats = markerStats ?? parsedErrorStats;
  const code =
    typeof errorPayload?.code === 'string'
      ? errorPayload.code
      : typeof parsedError?.code === 'string'
        ? parsedError.code
        : undefined;
  const fillCalls = typeof stats?.fillCalls === 'number' ? stats.fillCalls : undefined;
  const blocksWritten =
    typeof stats?.blocksWritten === 'number' ? stats.blocksWritten : undefined;
  const statsZero = fillCalls === 0 && blocksWritten === 0;
  const maxMinus1Unchanged = beforeKey === afterKey;
  const maxUnchanged = maxBeforeKey === maxAfterKey;
  const rawMax = (parsed.height?.raw as { max?: unknown } | undefined)?.max;
  const origin = raw?.origin as { x?: unknown; y?: unknown; z?: unknown } | undefined;
  const allowed = raw?.allowedBounds as
    | { min?: unknown; max?: unknown }
    | undefined;

  if (!raw) differences.push('缺少 height-write-max 标记');
  if (code !== 'INVALID') differences.push(`期望 INVALID，实际 ${String(code)}`);
  if (fillCalls !== 0) differences.push(`fillCalls 应为 0，实际 ${String(fillCalls)}`);
  if (blocksWritten !== 0) differences.push(`blocksWritten 应为 0，实际 ${String(blocksWritten)}`);
  if (!maxMinus1Unchanged)
    differences.push(`max-1 原值被修改：${beforeKey} -> ${afterKey}`);
  if (beforeKey !== JSON.stringify([SENTINEL_BLOCK, {}]))
    differences.push(`max-1 预置哨兵不符：${beforeKey}`);
  if (!maxUnchanged) differences.push(`max 格发生变化：${maxBeforeKey} -> ${maxAfterKey}`);
  if (!origin || !rawMax || typeof rawMax !== 'number') {
    differences.push('缺少 origin/heightRange.max 信息');
  } else {
    if (
      origin.x !== WRITE_MAX_REGRESSION_COLUMN.x ||
      origin.z !== WRITE_MAX_REGRESSION_COLUMN.z ||
      origin.y !== rawMax - 1
    )
      differences.push(`探针 origin 不符：${JSON.stringify(origin)} max=${rawMax}`);
  }
  if (!allowed || !Array.isArray(allowed.min) || !Array.isArray(allowed.max)) {
    differences.push('缺少 allowedBounds 记录');
  } else if (typeof rawMax === 'number') {
    const minY = rawMax - 1;
    const maxY = rawMax;
    if (
      allowed.min[0] > WRITE_MAX_REGRESSION_COLUMN.x ||
      allowed.min[1] > minY ||
      allowed.min[2] > WRITE_MAX_REGRESSION_COLUMN.z ||
      allowed.max[0] <= WRITE_MAX_REGRESSION_COLUMN.x ||
      allowed.max[1] <= maxY ||
      allowed.max[2] <= WRITE_MAX_REGRESSION_COLUMN.z
    )
      differences.push(
        `allowedBounds 未包含 max-1..max 两格：${JSON.stringify(raw?.allowedBounds)}`,
      );
  }
  const report: WriteMaxRegressionReport = {
    ok: differences.length === 0,
    code,
    fillCalls,
    blocksWritten,
    statsZero,
    maxMinus1Before: beforeKey,
    maxMinus1After: afterKey,
    maxMinus1Unchanged,
    maxUnchanged,
    raw,
    differences,
  };
  if (!report.ok)
    failures.push(`写范围 [min,max) 回归 write-max-boundary 失败：${differences.join('; ')}`);
  return report;
}

function evaluatePlacement(
  parsed: PlacementParsed,
  localModels: Record<string, NormalizedModel>,
): { report: PlacementReport; failures: string[]; gameDone: boolean; successMarker?: string } {
  const failures: string[] = [];
  const report: PlacementReport = {
    ok: false,
    heightRange: null,
    heightBoundary: null,
    heightBoundarySemantics: describeHeightBoundary(parsed.height),
    heightWriteBoundary: {
      probes: {},
      effectiveUpper: 'missing',
      summary: 'missing height-write probes',
    },
    writeMaxRegression: {
      ok: false,
      statsZero: false,
      maxMinus1Before: 'missing',
      maxMinus1After: 'missing',
      maxMinus1Unchanged: false,
      maxUnchanged: false,
      raw: parsed.heightWriteMax,
      differences: [],
    },
    worldLoad: parsed.world,
    tickingAreas: parsed.areas,
    chunkReadiness: parsed.chunks,
    fills: parsed.fills,
    successes: {},
    expectedFailures: {},
    scans: {},
    cancel: {
      ok: false,
      changedBefore: 0,
      changedAfter: 0,
      progressStable: false,
      partial: false,
      differences: [],
    },
    progress: parsed.progress,
    errors: parsed.errors,
    dones: parsed.dones,
    unloaded: {
      covered: false,
      reason: 'UNLOADED 的真实超时未在放置模式中强制触发；按路线图由引擎单测覆盖',
    },
    parseErrors: parsed.parseErrors,
    failures,
  };
  if (parsed.parseErrors.length) failures.push(`M2 标记解析失败：${parsed.parseErrors.join('; ')}`);
  if (parsed.duplicateBlocks.length)
    failures.push(`M2 block 标记重复：${parsed.duplicateBlocks.slice(0, 5).join(', ')}`);
  report.heightWriteBoundary = summarizeHeightWriteBoundary(parsed, failures);
  report.writeMaxRegression = summarizeWriteMaxRegression(parsed, failures);

  if (!parsed.world) failures.push('缺少 worldLoad 记录标记');
  else if (parsed.world.event !== 'worldLoad') failures.push('world 记录不是 worldLoad 事件');
  if (parsed.height) {
    const raw = parsed.height.raw as Record<string, unknown> | undefined;
    report.heightRange = raw ?? null;
    report.heightBoundary = (parsed.height.probes as Record<string, unknown> | undefined) ?? null;
    if (!raw || typeof raw.min !== 'number' || typeof raw.max !== 'number')
      failures.push('heightRange 原始值缺失');
  } else failures.push('缺少 dimension.heightRange 记录标记');

  for (const area of PLACEMENT_TICKING_AREAS) {
    const added = parsed.areas.find((entry) => entry.name === area.name && entry.ok === true);
    if (!added) failures.push(`tickingarea ${area.name} 未成功添加`);
    const ready = parsed.chunks.find((entry) => entry.name === area.name && entry.ok === true);
    if (!ready) failures.push(`tickingarea ${area.name} 区块未就绪`);
  }
  for (const site of [
    PLACEMENT_SITES.height4,
    PLACEMENT_SITES.height7,
    PLACEMENT_SITES.restart,
    PLACEMENT_SITES.airProbe,
    PLACEMENT_SITES.cancel,
    PLACEMENT_SITES.invalid,
  ]) {
    const filled = parsed.fills.find((entry) => entry.label === site.label && entry.ok === true);
    if (!filled) failures.push(`哨兵填充未成功：${site.label}`);
  }

  const successCases: Array<{ label: string; site: PlacementSite; modelKey: string }> = [
    { label: 'height4', site: PLACEMENT_SITES.height4, modelKey: 'height4' },
    { label: 'height7', site: PLACEMENT_SITES.height7, modelKey: 'height7' },
    { label: 'airprobe', site: PLACEMENT_SITES.airProbe, modelKey: 'airProbe' },
    { label: 'restart', site: PLACEMENT_SITES.restart, modelKey: 'height4' },
  ];
  for (const { label, site, modelKey } of successCases) {
    const differences: string[] = [];
    const model = localModels[modelKey];
    if (!model) {
      failures.push(`本地缺少模型 ${modelKey}`);
      continue;
    }
    const expectedMap = expectedWorldMap(model, site.origin);
    const errors = parsed.errors[label] ?? [];
    const dones = parsed.dones[label] ?? [];
    if (errors.length)
      differences.push(`出现 error：${JSON.stringify(errors.map((entry) => entry.code ?? entry.message))}`);
    if (dones.length !== 1) differences.push(`done 标记数量 ${dones.length}`);
    const done = dones[0];
    const bounds = done?.bounds;
    if (done) differences.push(...validateResultBounds(bounds));
    const expectedBounds = expectedWorldBounds(model, site.origin);
    if (done && !sameBox(bounds, expectedBounds))
      differences.push(
        `bounds 不等于源模型世界包围盒：expected=${JSON.stringify(expectedBounds)} actual=${JSON.stringify(bounds)}`,
      );
    const stats = (done?.stats ?? undefined) as Record<string, unknown> | undefined;
    let blocksWritten: number | undefined;
    let fillCalls: number | undefined;
    let retries: number | undefined;
    let ticks: number | undefined;
    if (!stats) differences.push('done 结果缺少 stats');
    else {
      const numberField = (key: string): number | undefined =>
        typeof stats[key] === 'number' && Number.isInteger(stats[key]) ? (stats[key] as number) : undefined;
      blocksWritten = numberField('blocksWritten');
      fillCalls = numberField('fillCalls');
      retries = numberField('retries');
      ticks = numberField('ticks');
      if (blocksWritten !== expectedMap.size)
        differences.push(`stats.blocksWritten=${String(stats.blocksWritten)} != ${expectedMap.size}`);
      if (fillCalls === undefined || fillCalls < 1)
        differences.push(`stats.fillCalls 非法：${String(stats.fillCalls)}`);
      if (retries === undefined || retries !== 0)
        differences.push(`已加载区块的 stats.retries 应为 0：${String(stats.retries)}`);
      if (ticks === undefined || ticks < 1)
        differences.push(`stats.ticks 非法：${String(stats.ticks)}`);
    }
    const progress = parsed.progress[label] ?? [];
    const initial = progress.find((entry) => entry.tag === 'initial');
    const final = progress.find((entry) => entry.tag === 'final');
    if (!initial || !final) differences.push('缺少 initial/final progress');
    else {
      if (typeof final.phase !== 'string' || !final.phase)
        differences.push('progress.phase 缺失');
      if (final.totalBlocks !== expectedMap.size)
        differences.push(`progress.totalBlocks=${String(final.totalBlocks)} != ${expectedMap.size}`);
      if (final.blocksWritten !== expectedMap.size)
        differences.push(`progress.blocksWritten=${String(final.blocksWritten)} != ${expectedMap.size}`);
    }
    const scanCheck = compareMapToExpected(label, site, expectedMap, parsed);
    report.scans[label] = scanCheck;
    differences.push(...scanCheck.differences);
    const successCheck: PlacementSuccessCheck = {
      label,
      ok: differences.length === 0,
      expectedBlocks: expectedMap.size,
      blocksWritten,
      fillCalls,
      retries,
      ticks,
      bounds,
      scanOk: scanCheck.ok,
      actualSha256: scanCheck.actualSha256,
      expectedSha256: scanCheck.expectedSha256,
      differences,
    };
    report.successes[label] = successCheck;
    if (!successCheck.ok) failures.push(`成功用例 ${label} 失败：${differences.join('; ')}`);
  }

  for (const [label, expectedCode] of [
    ['invalid-bounds', 'INVALID'],
    ['invalid-params', 'INVALID'],
    ['invalid-state', 'INVALID'],
    ['write-max-boundary', 'INVALID'],
  ] as const) {
    const differences: string[] = [];
    const errors = parsed.errors[label] ?? [];
    const dones = parsed.dones[label] ?? [];
    if (dones.length) differences.push(`意外返回 done：${JSON.stringify(dones)}`);
    if (errors.length !== 1) differences.push(`error 标记数量 ${errors.length}`);
    const entry = errors[0];
    const actualCode = typeof entry?.code === 'string' ? entry.code : undefined;
    if (entry && actualCode !== expectedCode)
      differences.push(`期望 ${expectedCode} 实际 ${String(actualCode)}`);
    const check: PlacementFailureCheck = {
      label,
      expectedCode,
      ok: differences.length === 0,
      actualCode,
      sync: entry?.sync === true ? true : undefined,
      differences,
    };
    report.expectedFailures[label] = check;
    if (!check.ok) failures.push(`错误用例 ${label} 失败：${differences.join('; ')}`);
  }
  const invalidScan = compareMapToExpected(
    'invalid',
    PLACEMENT_SITES.invalid,
    new Map<string, string>(),
    parsed,
  );
  report.scans.invalid = invalidScan;
  if (!invalidScan.ok)
    failures.push(`无效状态/越界零写入校验失败：${invalidScan.differences.join('; ')}`);

  // Cancellation: partial writes happen, CANCELLED is reported, progress and
  // world cells stay unchanged for 10 further ticks.
  const cancelDiffs: string[] = [];
  const cancelProgress = parsed.progress.cancel ?? [];
  const cancelErrors = parsed.errors.cancel ?? [];
  const cancelDones = parsed.dones.cancel ?? [];
  if (cancelDones.length) cancelDiffs.push('取消用例意外返回 done');
  if (cancelErrors.length !== 1) cancelDiffs.push(`取消 error 数量 ${cancelErrors.length}`);
  const cancelCode = typeof cancelErrors[0]?.code === 'string' ? (cancelErrors[0].code as string) : undefined;
  if (cancelErrors[0] && cancelCode !== 'CANCELLED')
    cancelDiffs.push(`取消错误码 ${String(cancelCode)} != CANCELLED`);
  const cancelSite = PLACEMENT_SITES.cancel;
  const beforeMap = parsed.blocks['cancel-before'] ?? new Map<string, string>();
  const afterMap = parsed.blocks['cancel-after'] ?? new Map<string, string>();
  const beforeScan = parsed.scans['cancel-before'];
  const afterScan = parsed.scans['cancel-after'];
  for (const [name, scan, map] of [
    ['cancel-before', beforeScan, beforeMap],
    ['cancel-after', afterScan, afterMap],
  ] as const) {
    if (!scan) cancelDiffs.push(`缺少 scan ${name}`);
    else {
      if (scan.total !== cancelSite.size[0] * cancelSite.size[1] * cancelSite.size[2])
        cancelDiffs.push(`${name} 扫描格数 ${String(scan.total)} 不完整`);
      if (scan.nonSentinel !== map.size)
        cancelDiffs.push(`${name} nonSentinel ${String(scan.nonSentinel)} != block 行数 ${map.size}`);
    }
  }
  const beforeLines = sortedMapLines(beforeMap);
  const afterLines = sortedMapLines(afterMap);
  if (beforeLines.join('\n') !== afterLines.join('\n'))
    cancelDiffs.push('取消后真实方块继续发生变化');
  const cancelModel = localModels.height4;
  const expectedCancelMap = cancelModel
    ? expectedWorldMap(cancelModel, cancelSite.origin)
    : new Map<string, string>();
  for (const [coord, actual] of beforeMap) {
    const expected = expectedCancelMap.get(coord);
    if (expected === undefined) cancelDiffs.push(`取消写入越界/未预期格 ${coord} actual=${actual}`);
    else if (!blockMatches(expected, actual))
      cancelDiffs.push(`取消写入状态不符 ${coord} expected=${expected} actual=${actual}`);
  }
  const beforeProgress = cancelProgress.find((entry) => entry.tag === 'after-done-reject');
  const afterWaitProgress = cancelProgress.find((entry) => entry.tag === 'after-wait');
  const progressStable =
    Boolean(beforeProgress && afterWaitProgress) &&
    beforeProgress?.phase === afterWaitProgress?.phase &&
    beforeProgress?.blocksWritten === afterWaitProgress?.blocksWritten &&
    beforeProgress?.totalBlocks === afterWaitProgress?.totalBlocks;
  if (!progressStable)
    cancelDiffs.push(
      `取消后 progress 不稳定：${JSON.stringify(beforeProgress)} -> ${JSON.stringify(afterWaitProgress)}`,
    );
  const changedBefore = beforeMap.size;
  const changedAfter = afterMap.size;
  const partial = changedBefore > 0 && changedBefore < expectedCancelMap.size;
  if (changedBefore <= 0) cancelDiffs.push('取消前没有任何部分写入');
  if (changedBefore >= expectedCancelMap.size)
    cancelDiffs.push(`取消前已写入全部 ${changedBefore} 格，未形成中途取消`);
  if (
    beforeProgress &&
    typeof beforeProgress.blocksWritten === 'number' &&
    beforeProgress.blocksWritten !== changedBefore
  )
    cancelDiffs.push(
      `取消后 progress.blocksWritten=${beforeProgress.blocksWritten} != 实际变化格 ${changedBefore}`,
    );
  if (
    beforeProgress &&
    typeof beforeProgress.totalBlocks === 'number' &&
    beforeProgress.totalBlocks !== expectedCancelMap.size
  )
    cancelDiffs.push(
      `取消 progress.totalBlocks=${beforeProgress.totalBlocks} != ${expectedCancelMap.size}`,
    );
  report.cancel = {
    ok: cancelDiffs.length === 0,
    errorCode: cancelCode,
    changedBefore,
    changedAfter,
    progressStable,
    partial,
    progressAfterDone: beforeProgress,
    progressAfterWait: afterWaitProgress,
    differences: cancelDiffs,
  };
  if (!report.cancel.ok) failures.push(`取消用例失败：${cancelDiffs.join('; ')}`);

  if (parsed.complete === 'ok') {
    report.completeMarker = `${M2_MARKER}|complete|ok`;
  } else {
    failures.push(`缺少成功标记 ${M2_MARKER}|complete|ok（实际 ${String(parsed.complete ?? '无')}）`);
  }
  report.ok = failures.length === 0;
  return {
    report,
    failures,
    gameDone: parsed.complete !== undefined,
    successMarker: parsed.complete === 'ok' ? `${M2_MARKER}|complete|ok` : undefined,
  };
}

interface RunResult {
  ok: boolean;
  status: 'passed' | 'failed' | 'blocked' | 'bundle-only';
  verification: 'bds-isolated' | 'bundle-only' | 'blocked' | 'failed';
  options: Options;
  localModels: Record<string, NormalizedModel>;
  pack: PackInfo;
  isolation: BdsIsolation | null;
  bds: BdsResult | null;
  cleanup: 'removed' | 'kept';
  error?: string;
}

async function runIsolatedBds(
  options: Options,
  workDir: string,
  packDir: string,
  createBedrockWorld: CreateBedrockWorld,
  isolation: BdsIsolation,
  localModels: Record<string, NormalizedModel>,
  mazeLocal?: MazeLocalData,
  programContext?: { local: ProgramLocalData; plan: ProgramPlan; commands: string[] },
): Promise<{ bds: BdsResult; log?: string }> {
  const bdsResult: BdsResult = {
    ran: false,
    ok: false,
    status: 'failed',
    scriptErrors: [],
    unexpectedErrors: [],
    offlineNetworkErrors: [],
    heightMarkers: {},
    comparison: {},
    gameDone: false,
    cleanup: 'not-created',
  };
  let child: ReturnType<typeof spawn> | undefined;
  let exited = false;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } = {
    code: null,
    signal: null,
  };
  let log = '';
  const programMode = options.program;
  const mazeMode = options.maze;
  const placementMode = options.placement;
  const completionToken = programMode
    ? `${PROGRAM_MARKER}|complete|`
    : mazeMode
      ? `${MAZE_MARKER}|complete|`
      : placementMode
        ? `${M2_MARKER}|complete|`
        : `${MARKER}|done|`;
  const bdsConfig = programMode
    ? M4_BDS_CONFIG
    : mazeMode
      ? M3_BDS_CONFIG
      : placementMode
        ? M2_BDS_CONFIG
        : M1_BDS_CONFIG;
  try {
    const { port, udpPort } = await choosePorts(options.port);
    bdsResult.port = port;
    bdsResult.udpPort = udpPort;
    const prepared = await prepareIsolatedBds(
      options.bdsSource,
      workDir,
      packDir,
      port,
      udpPort,
      createBedrockWorld,
      bdsConfig,
    );
    const launchArgs = [
      '--net',
      '--setgid',
      String(isolation.gid),
      '--setuid',
      String(isolation.uid),
      '--',
      prepared.binary,
    ];
    const launch = isolation.privileged
      ? { command: 'sudo', args: ['-n', '/usr/bin/unshare', ...launchArgs] }
      : { command: 'unshare', args: launchArgs };
    child = spawn(launch.command, launch.args, {
      cwd: prepared.bdsDir,
      env: {
        PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: prepared.bdsDir,
        LANG: 'C.UTF-8',
        LD_LIBRARY_PATH: '.',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    bdsResult.ran = true;
    let spawnError: Error | undefined;
    child.once('error', (error) => {
      spawnError = error;
      exited = true;
    });
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
    });
    const onData = (chunk: Buffer | string) => {
      log += chunk.toString();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const stopGracefully = async (): Promise<boolean> => {
      if (exited || !child?.stdin) return exited;
      child.stdin.write('stop\n');
      const deadline = Date.now() + options.stopTimeoutMs;
      while (!exited && Date.now() < deadline) await sleep(100);
      return exited;
    };

    const startupDeadline = Date.now() + options.startupTimeoutMs;
    while (!exited && !/Server started\.?/i.test(log) && Date.now() < startupDeadline)
      await sleep(100);
    const started = /Server started\.?/i.test(log);
    if (!started) {
      bdsResult.exit = exitInfo;
      bdsResult.reason = spawnError
        ? `BDS 启动失败：${spawnError.message}`
        : exited
          ? `BDS 在就绪前退出（code=${exitInfo.code}, signal=${exitInfo.signal}）`
          : `等待 Server started 超时（${options.startupTimeoutMs}ms）`;
      if (!exited) await stopGracefully();
      bdsResult.logTail = markdownTail(log, 30);
      if (!exited) {
        child.unref();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        bdsResult.reason += '；发送 stop 后仍未退出，未强杀，临时目录保留供排查';
        bdsResult.cleanup = 'kept';
      } else {
        bdsResult.cleanup = options.keep ? 'kept' : 'removed';
      }
      return { bds: bdsResult, log };
    }

    let readyForPlan = true;
    if (programMode) {
      const readyToken = `${PROGRAM_MARKER}|ready|`;
      const readyDeadline = Date.now() + options.scriptTimeoutMs;
      while (!exited && !log.includes(readyToken) && Date.now() < readyDeadline)
        await sleep(100);
      readyForPlan = log.includes(readyToken);
      if (!readyForPlan) {
        bdsResult.reason = `等待 ${readyToken} 标记超时（${options.scriptTimeoutMs}ms）`;
      } else if (!programContext) {
        throw new Error('M4 缺少 programContext，无法发送 scriptevent plan');
      } else if (child.stdin) {
        for (const command of programContext.commands) {
          if (exited) break;
          child.stdin.write(command);
          await sleep(2);
        }
      }
    }
    if (readyForPlan) {
      const scriptDeadline = Date.now() + options.scriptTimeoutMs;
      while (!exited && !log.includes(completionToken) && Date.now() < scriptDeadline)
        await sleep(100);
      if (!log.includes(completionToken) && !exited)
        bdsResult.reason = `等待 ${completionToken} 标记超时（${options.scriptTimeoutMs}ms）`;
    }

    const normalExit = await stopGracefully();
    if (!normalExit) {
      child.unref();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      bdsResult.exit = exitInfo;
      bdsResult.reason =
        (bdsResult.reason ? `${bdsResult.reason}；` : '') +
        `发送 stop 后 ${options.stopTimeoutMs}ms 内未退出；未强杀，临时目录保留供排查`;
      bdsResult.logTail = markdownTail(log, 30);
      bdsResult.cleanup = 'kept';
      return { bds: bdsResult, log };
    }

    await sleep(50);
    const parsedErrors = errorLinesFromLog(log);
    bdsResult.scriptErrors = parsedErrors.scriptErrors;
    bdsResult.unexpectedErrors = parsedErrors.unexpectedErrors;
    bdsResult.offlineNetworkErrors = parsedErrors.offlineNetworkErrors;
    bdsResult.exit = exitInfo;
    bdsResult.logEvidence = {
      version: pickLine(log, /\bVersion:/i),
      levelName: pickLine(log, /\bLevel Name:/i),
      openingLevel: pickLine(log, /Opening level/i),
      serverStarted: pickLine(log, /Server started\.?/i),
      quitCorrectly: Boolean(pickLine(log, /Quit correctly/i)),
    };

    const failures: string[] = [];
    if (parsedErrors.scriptErrors.length)
      failures.push(`${parsedErrors.scriptErrors.length} 条脚本/内容错误`);
    if (parsedErrors.unexpectedErrors.length)
      failures.push(`${parsedErrors.unexpectedErrors.length} 条非网络错误`);
    if (!bdsResult.logEvidence.openingLevel) failures.push('日志中缺少 Opening level');
    if (!bdsResult.logEvidence.quitCorrectly) failures.push('BDS 未经正常 Quit correctly 退出');
    if (exitInfo.code !== 0 || exitInfo.signal !== null)
      failures.push(`BDS 退出状态异常：code=${exitInfo.code}, signal=${exitInfo.signal}`);
    if (bdsResult.reason) failures.push(bdsResult.reason);
    if (programMode) {
      if (!programContext) throw new Error('M4 缺少 programContext，无法评估结果');
      const parsed = parseProgramMarkers(log);
      const evaluated = evaluateProgram(parsed, programContext.local, programContext.plan);
      bdsResult.program = evaluated.report;
      bdsResult.gameDone = evaluated.gameDone;
      bdsResult.successMarker = evaluated.successMarker;
      bdsResult.heightMarkers = {};
      bdsResult.comparison = {};
      for (const failure of evaluated.failures) failures.push(failure);
    } else if (mazeMode) {
      const parsed = parseMazeMarkers(log);
      const evaluated = evaluateMaze(parsed, mazeLocal);
      bdsResult.maze = evaluated.report;
      bdsResult.gameDone = evaluated.gameDone;
      bdsResult.successMarker = evaluated.successMarker;
      bdsResult.heightMarkers = {};
      bdsResult.comparison = {};
      for (const failure of evaluated.failures) failures.push(failure);
    } else if (placementMode) {
      const parsed = parsePlacementMarkers(log);
      const evaluated = evaluatePlacement(parsed, localModels);
      bdsResult.placement = evaluated.report;
      bdsResult.gameDone = evaluated.gameDone;
      bdsResult.successMarker = evaluated.successMarker;
      bdsResult.heightMarkers = {};
      bdsResult.comparison = {};
      for (const failure of evaluated.failures) failures.push(failure);
    } else {
      const parsed = parseGameMarkers(log);
      bdsResult.gameDone = parsed.gameDone;
      bdsResult.successMarker = parsed.successMarker;
      bdsResult.heightMarkers = parsed.heightMarkers;
      bdsResult.comparison = compareHeights(localModels, parsed);
      if (parsed.parseErrors.length)
        failures.push(`脚本标记解析失败：${parsed.parseErrors.join('; ')}`);
      if (!parsed.gameDone) failures.push(`缺少 ${MARKER}|done| 成功/结束标记`);
      if (!parsed.successMarker)
        failures.push(`缺少成功标记 ${MARKER}|done|ok|${HEIGHTS.length}`);
      for (const height of HEIGHTS) {
        const key = String(height);
        const marker = parsed.heightMarkers[key];
        if (!marker?.ok)
          failures.push(`高度 ${key} 标记失败：${marker?.error ?? '未输出 ok 标记'}`);
        const cmp = bdsResult.comparison[key];
        if (!cmp || !cmp.cellsMatch || !cmp.argsMatch || !cmp.boundsMatch || !cmp.countMatch)
          failures.push(`高度 ${key} 逐格/元数据比对失败：${cmp?.differences.join('; ') || '缺少结果'}`);
      }
    }
    bdsResult.ok = failures.length === 0;
    bdsResult.status = bdsResult.ok ? 'passed' : 'failed';
    if (failures.length) bdsResult.reason = failures.join('; ');
    if (!bdsResult.ok) bdsResult.logTail = markdownTail(log, 30);
    bdsResult.cleanup = options.keep ? 'kept' : 'removed';
    if (options.keep)
      bdsResult.logFile = join(workDir, 'bds.log');
    return { bds: bdsResult, log };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bdsResult.reason = message;
    bdsResult.ok = false;
    bdsResult.status = 'failed';
    if (child && !exited) {
      child.stdin?.write('stop\n');
      const stopDeadline = Date.now() + Math.min(options.stopTimeoutMs, 15_000);
      while (!exited && Date.now() < stopDeadline) await sleep(100);
    }
    if (child && !exited) {
      child.unref();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      bdsResult.reason += '；BDS 进程仍在运行，未强杀，临时目录保留';
      bdsResult.cleanup = 'kept';
    } else {
      bdsResult.cleanup = options.keep ? 'kept' : 'removed';
    }
    bdsResult.logTail = markdownTail(log, 30);
    return { bds: bdsResult, log };
  }
}

function printProgramHuman(result: RunResult): void {
  console.log('M4 隔离 BDS live-program smoke');
  for (const [key, local] of Object.entries(result.localModels))
    console.log(`本地模型 ${key}: ${local.cellCount} 格`);
  console.log(
    `行为包: ${result.pack.totalBytes} 字节（manifest.json ${result.pack.manifestBytes}，scripts/main.js ${result.pack.scriptBytes}）`,
  );
  console.log(
    `依赖: external=${JSON.stringify(result.pack.externalImports)}; 输入模块 ${result.pack.graph.length} 个; ` +
      `禁止依赖 ${result.pack.forbidden.length === 0 ? '无' : result.pack.forbidden.join('; ')}`,
  );
  if (result.isolation)
    console.log(
      `BDS 隔离检查: ${result.isolation.ok ? '通过' : '阻断'}（${result.isolation.mechanism}）：${result.isolation.detail}`,
    );
  if (result.status === 'bundle-only') {
    console.log('BDS 验证: 未运行（--bundle-only；这不是 BDS 验收通过）');
  } else if (result.bds) {
    const bds = result.bds;
    if (bds.status === 'blocked') {
      console.log(`BDS 隔离启动: 未运行（${bds.reason}）；未触碰线上世界或进程`);
    } else {
      console.log(
        `BDS 隔离启动: ${bds.status === 'passed' ? '通过' : '失败'}` +
          `（端口 ${String(bds.port)}/${String(bds.udpPort)}，${bds.logEvidence?.version ?? '版本未知'}，` +
          `${bds.logEvidence?.quitCorrectly ? '正常 stop' : '未确认正常 stop'}，` +
          `成功标记 ${bds.successMarker ?? '缺失'}）`,
      );
      if (bds.program) {
        for (const line of programSummaryLines(bds.program)) console.log(`  ${line}`);
        for (const failure of bds.program.failures.slice(0, 12)) console.log(`  ! ${failure}`);
      }
      if (bds.status !== 'passed') {
        if (bds.logFile) console.log(`  日志: ${bds.logFile}`);
        for (const line of [...bds.scriptErrors, ...bds.unexpectedErrors].slice(0, 6))
          console.log(`  ! ${line.trim()}`);
        if (!bds.scriptErrors.length && !bds.unexpectedErrors.length)
          for (const line of bds.logTail?.slice(-12) ?? []) console.log(`  | ${line}`);
      }
    }
  }
  if (result.error) console.log(`错误: ${result.error}`);
  console.log(`结果: ${result.status}${result.status === 'passed' ? '（隔离 BDS M4 验证通过）' : ''}`);
}

function printMazeHuman(result: RunResult): void {
  console.log('M3 隔离 BDS procedural-maze smoke');
  for (const [key, local] of Object.entries(result.localModels))
    console.log(`本地模型 ${key}: ${local.cellCount} 格`);
  console.log(
    `行为包: ${result.pack.totalBytes} 字节（manifest.json ${result.pack.manifestBytes}，scripts/main.js ${result.pack.scriptBytes}）`,
  );
  console.log(
    `依赖: external=${JSON.stringify(result.pack.externalImports)}; 输入模块 ${result.pack.graph.length} 个; ` +
      `禁止依赖 ${result.pack.forbidden.length === 0 ? '无' : result.pack.forbidden.join('; ')}`,
  );
  if (result.isolation)
    console.log(
      `BDS 隔离检查: ${result.isolation.ok ? '通过' : '阻断'}（${result.isolation.mechanism}）：${result.isolation.detail}`,
    );
  if (result.status === 'bundle-only') {
    console.log('BDS 验证: 未运行（--bundle-only；这不是 BDS 验收通过）');
  } else if (result.bds) {
    const bds = result.bds;
    if (bds.status === 'blocked') {
      console.log(`BDS 隔离启动: 未运行（${bds.reason}）；未触碰线上世界或进程`);
    } else {
      console.log(
        `BDS 隔离启动: ${bds.status === 'passed' ? '通过' : '失败'}` +
          `（端口 ${String(bds.port)}/${String(bds.udpPort)}，${bds.logEvidence?.version ?? '版本未知'}，` +
          `${bds.logEvidence?.quitCorrectly ? '正常 stop' : '未确认正常 stop'}，` +
          `成功标记 ${bds.successMarker ?? '缺失'}）`,
      );
      if (bds.maze) {
        for (const line of mazeSummaryLines(bds.maze)) console.log(`  ${line}`);
        for (const failure of bds.maze.failures.slice(0, 12)) console.log(`  ! ${failure}`);
      }
      if (bds.status !== 'passed') {
        if (bds.logFile) console.log(`  日志: ${bds.logFile}`);
        for (const line of [...bds.scriptErrors, ...bds.unexpectedErrors].slice(0, 6))
          console.log(`  ! ${line.trim()}`);
        if (!bds.scriptErrors.length && !bds.unexpectedErrors.length)
          for (const line of bds.logTail?.slice(-12) ?? []) console.log(`  | ${line}`);
      }
    }
  }
  if (result.error) console.log(`错误: ${result.error}`);
  console.log(`结果: ${result.status}${result.status === 'passed' ? '（隔离 BDS M3 验证通过）' : ''}`);
}

function printPlacementHuman(result: RunResult): void {
  console.log('M2 隔离 BDS placement smoke');
  for (const [key, label] of [
    ['height4', 'height4'],
    ['height7', 'height7'],
    ['airProbe', 'airprobe'],
  ] as const) {
    const local = result.localModels[key];
    if (local)
      console.log(`本地模型 ${label}: ${local.cellCount} 格, args=${JSON.stringify(local.args)}`);
  }
  console.log(
    `行为包: ${result.pack.totalBytes} 字节（manifest.json ${result.pack.manifestBytes}，scripts/main.js ${result.pack.scriptBytes}）`,
  );
  console.log(
    `依赖: external=${JSON.stringify(result.pack.externalImports)}; 输入模块 ${result.pack.graph.length} 个; ` +
      `禁止依赖 ${result.pack.forbidden.length === 0 ? '无' : result.pack.forbidden.join('; ')}`,
  );
  if (result.isolation)
    console.log(
      `BDS 隔离检查: ${result.isolation.ok ? '通过' : '阻断'}（${result.isolation.mechanism}）：${result.isolation.detail}`,
    );
  if (result.status === 'bundle-only') {
    console.log('BDS 验证: 未运行（--bundle-only；这不是 BDS 验收通过）');
  } else if (result.bds) {
    const bds = result.bds;
    if (bds.status === 'blocked') {
      console.log(`BDS 隔离启动: 未运行（${bds.reason}）；未触碰线上世界或进程`);
    } else {
      console.log(
        `BDS 隔离启动: ${bds.status === 'passed' ? '通过' : '失败'}` +
          `（端口 ${String(bds.port)}/${String(bds.udpPort)}，${bds.logEvidence?.version ?? '版本未知'}，` +
          `${bds.logEvidence?.quitCorrectly ? '正常 stop' : '未确认正常 stop'}，` +
          `成功标记 ${bds.successMarker ?? '缺失'}）`,
      );
      const placement = bds.placement;
      if (placement) {
        console.log(`heightRange 原始值: ${JSON.stringify(placement.heightRange)}`);
        console.log(`height 读边界语义: ${placement.heightBoundarySemantics}`);
        console.log(
          `height 原生 fillBlocks 写边界: effectiveUpper=${placement.heightWriteBoundary.effectiveUpper}`,
        );
        console.log(`  ${placement.heightWriteBoundary.summary}`);
        for (const [label, probe] of Object.entries(placement.heightWriteBoundary.probes)) {
          console.log(
            `  写探针 ${label} y=${String(probe.y)}: readBefore=${probe.readBefore}, target=${probe.targetBlock}, ` +
              `fill=${probe.fillResult}, afterCall=${probe.readAfterCall}, afterTick=${probe.readAfterTick}, ` +
              `effective=${probe.effectiveWrite}`,
          );
        }
        const regression = placement.writeMaxRegression;
        console.log(
          `  写范围 [min,max) 回归 write-max-boundary: ok=${regression.ok}, code=${String(regression.code)}, ` +
            `fillCalls=${String(regression.fillCalls)}, blocksWritten=${String(regression.blocksWritten)}, ` +
            `max-1=${regression.maxMinus1Before}->${regression.maxMinus1After}, unchanged=${regression.maxMinus1Unchanged}`,
        );
        for (const [label, check] of Object.entries(placement.successes)) {
          console.log(
            `  成功 ${label}: ok=${check.ok}, blocks=${String(check.blocksWritten)}/${check.expectedBlocks}, ` +
              `fillCalls=${String(check.fillCalls)}, retries=${String(check.retries)}, ticks=${String(check.ticks)}, ` +
              `scan=${check.scanOk}, sha=${check.actualSha256 ?? 'n/a'}`,
          );
        }
        for (const [label, check] of Object.entries(placement.expectedFailures)) {
          console.log(
            `  预期错误 ${label}: ok=${check.ok}, expected=${check.expectedCode}, actual=${String(check.actualCode)}, sync=${String(check.sync)}`,
          );
        }
        const invalidScan = placement.scans.invalid;
        console.log(
          `  零写入 invalid: ok=${String(invalidScan?.ok)}, total=${String(invalidScan?.total)}, nonSentinel=${String(invalidScan?.nonSentinel)}`,
        );
        console.log(
          `  取消: ok=${placement.cancel.ok}, code=${String(placement.cancel.errorCode)}, ` +
            `写入 ${placement.cancel.changedBefore}->${placement.cancel.changedAfter}, ` +
            `partial=${placement.cancel.partial}, progressStable=${placement.cancel.progressStable}`,
        );
        console.log(`  未加载超时: 未实测（${placement.unloaded.reason}）`);
        for (const failure of placement.failures.slice(0, 12)) console.log(`  ! ${failure}`);
      }
      if (bds.status !== 'passed') {
        if (bds.logFile) console.log(`  日志: ${bds.logFile}`);
        for (const line of [...bds.scriptErrors, ...bds.unexpectedErrors].slice(0, 6))
          console.log(`  ! ${line.trim()}`);
        if (!bds.scriptErrors.length && !bds.unexpectedErrors.length)
          for (const line of bds.logTail?.slice(-12) ?? []) console.log(`  | ${line}`);
      }
    }
  }
  if (result.error) console.log(`错误: ${result.error}`);
  console.log(`结果: ${result.status}${result.status === 'passed' ? '（隔离 BDS M2 验证通过）' : ''}`);
}

function printHuman(result: RunResult): void {
  if (result.options.program) {
    printProgramHuman(result);
    return;
  }
  if (result.options.maze) {
    printMazeHuman(result);
    return;
  }
  if (result.options.placement) {
    printPlacementHuman(result);
    return;
  }
  console.log('M1 隔离 BDS smoke');
  for (const height of HEIGHTS) {
    const key = String(height);
    const local = result.localModels[key];
    console.log(`本地模型 height=${key}: ${local.cellCount} 格, args=${JSON.stringify(local.args)}`);
  }
  console.log(
    `行为包: ${result.pack.totalBytes} 字节（manifest.json ${result.pack.manifestBytes}，scripts/main.js ${result.pack.scriptBytes}）`,
  );
  console.log(
    `依赖: external=${JSON.stringify(result.pack.externalImports)}; 输入模块 ${result.pack.graph.length} 个; ` +
      `禁止依赖 ${result.pack.forbidden.length === 0 ? '无' : result.pack.forbidden.join('; ')}`,
  );
  if (result.isolation)
    console.log(
      `BDS 隔离检查: ${result.isolation.ok ? '通过' : '阻断'}（${result.isolation.mechanism}）：${result.isolation.detail}`,
    );
  if (result.status === 'bundle-only') {
    console.log('BDS 验证: 未运行（--bundle-only；这不是 BDS 验收通过）');
  } else if (result.bds) {
    const bds = result.bds;
    if (bds.status === 'blocked') {
      console.log(`BDS 隔离启动: 未运行（${bds.reason}）；未触碰线上世界或进程`);
    } else if (bds.status === 'passed') {
      console.log(
        `BDS 隔离启动: 通过（端口 ${bds.port}/${bds.udpPort}，${bds.logEvidence?.version ?? '版本未知'}，` +
          `正常 stop，成功标记 ${bds.successMarker ?? '缺失'}）`,
      );
      for (const height of HEIGHTS) {
        const key = String(height);
        const cmp = bds.comparison[key];
        console.log(
          `  height=${key}: 本地 ${cmp.localCells} 格 / BDS ${cmp.bdsCells} 格，逐格一致=${cmp.cellsMatch}，` +
            `sha256=${cmp.bdsSha256}`,
        );
      }
    } else {
      console.log(`BDS 隔离启动: 失败（${bds.reason ?? '未知原因'}）`);
      if (bds.logFile) console.log(`  日志: ${bds.logFile}`);
      for (const line of [...bds.scriptErrors, ...bds.unexpectedErrors].slice(0, 6))
        console.log(`  ! ${line.trim()}`);
      if (!bds.scriptErrors.length && !bds.unexpectedErrors.length)
        for (const line of bds.logTail?.slice(-8) ?? []) console.log(`  | ${line}`);
    }
  }
  if (result.error) console.log(`错误: ${result.error}`);
  console.log(`结果: ${result.status}${result.status === 'passed' ? '（隔离 BDS 逐格一致）' : ''}`);
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if ([options.placement, options.maze, options.program].filter(Boolean).length > 1)
    throw new Error('--placement、--maze、--program 不能同时使用');
  if ((options.maze || options.program) && options.scriptTimeoutMs === 30_000)
    options.scriptTimeoutMs = 120_000;
  const result: RunResult = {
    ok: false,
    status: 'failed',
    verification: 'failed',
    options,
    localModels: {},
    pack: {
      files: [],
      scriptBytes: 0,
      manifestBytes: 0,
      totalBytes: 0,
      externalImports: [],
      requireCalls: 0,
      graph: [],
      forbidden: [],
    },
    isolation: null,
    bds: null,
    cleanup: 'removed',
  };
  let workDir: string | undefined;
  let mazeLocal: MazeLocalData | undefined;
  let programContext:
    | { local: ProgramLocalData; plan: ProgramPlan; commands: string[] }
    | undefined;
  try {
    const integration = await loadIntegration();
    if (options.program) {
      let runtimeModule: { parseProgram?: ParseProgramLike };
      try {
        runtimeModule = (await import('@bewright/runtime')) as { parseProgram?: ParseProgramLike };
      } catch (error) {
        throw new Error(
          `无法加载 @bewright/runtime：${error instanceof Error ? error.message : String(error)}\n` +
            '先执行 bun install && bun run build，或使用 bun --conditions=bewright-src 运行。',
        );
      }
      if (typeof runtimeModule.parseProgram !== 'function') {
        throw new Error(
          'M4 SDK 尚未就绪：@bewright/runtime 尚未导出 parseProgram(text, limits)，未启动 BDS。\n' +
            '完成 SDK 集成后运行：\n' +
            '  bun install && bun run build\n' +
            '  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --program --sudo-netns',
        );
      }
      const plan = createProgramPlan();
      const local = createProgramLocalData(runtimeModule.parseProgram, plan);
      const commands = encodeProgramPlanCommands(plan);
      programContext = { local, plan, commands };
      result.localModels = local.normalized;
    } else if (options.maze) {
      let mazeModule: { default?: unknown };
      try {
        mazeModule = (await import(pathToFileURL(MAZE_EXAMPLE_PATH).href)) as {
          default?: unknown;
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `无法加载 examples/procedural-maze/building.ts：${reason}\n` +
            '需先提供 M3 示例与对应 runtime/bedrock 接口，然后运行：\n' +
            '  bun install && bun run build\n' +
            '  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --maze --sudo-netns',
        );
      }
      if (!mazeModule.default) throw new Error('examples/procedural-maze/building.ts 缺少 default 导出');
      mazeLocal = createMazeLocalData((definition, params) => {
        return integration.runtime.generateBuilding(definition, params) as {
          world: unknown;
          bounds: unknown;
          args: Record<string, unknown>;
          anchors?: unknown;
        };
      }, mazeModule.default);
      result.localModels = mazeLocal.normalized;
    } else if (options.placement) {
      let cases: { AIR_PROBE?: unknown };
      try {
        cases = (await import(pathToFileURL(PLACEMENT_CASES_PATH).href)) as {
          AIR_PROBE?: unknown;
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `无法加载 placement-cases.ts：${reason}\n` +
            '先执行 bun install && bun run build，或使用 bun --conditions=bewright-src 运行。',
        );
      }
      if (!cases.AIR_PROBE) throw new Error('placement-cases.ts 缺少 AIR_PROBE');
      const generate = (definition: unknown, params: Record<string, number | string | boolean>) =>
        normalizeGenerated(
          integration.runtime.generateBuilding(definition, params) as Parameters<
            typeof normalizeGenerated
          >[0],
        );
      result.localModels = {
        height4: generate(integration.arch, { height: 4 }),
        height7: generate(integration.arch, { height: 7 }),
        airProbe: generate(cases.AIR_PROBE, {}),
      };
    } else {
      result.localModels = createLocalModels(integration);
    }
    await mkdir(TEMP_ROOT, { recursive: true });
    workDir = await mkdtemp(
      join(
        TEMP_ROOT,
        options.program
          ? 'bewright-m4-smoke-'
          : options.maze
            ? 'bewright-m3-smoke-'
            : options.placement
              ? 'bewright-m2-smoke-'
              : 'bewright-m1-smoke-',
      ),
    );
    const { packInfo, packDir } = await buildBehaviorPack(
      workDir,
      options.program
        ? 'm4'
        : options.maze
          ? 'm3'
          : options.placement
            ? 'm2'
            : 'm1',
    );
    result.pack = packInfo;

    if (options.bundleOnly) {
      result.ok = true;
      result.status = 'bundle-only';
      result.verification = 'bundle-only';
      result.cleanup = options.keep ? 'kept' : 'removed';
      if (!options.keep) {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        delete result.pack.packDir;
      } else result.pack.packDir = packDir;
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else printHuman(result);
      return 0;
    }

    const isolation = checkBdsIsolation(options);
    result.isolation = isolation;
    if (!isolation.ok) {
      result.status = 'blocked';
      result.verification = 'blocked';
      result.bds = {
        ran: false,
        ok: false,
        status: 'blocked',
        reason: isolation.detail,
        scriptErrors: [],
        unexpectedErrors: [],
        offlineNetworkErrors: [],
        heightMarkers: {},
        comparison: {},
        gameDone: false,
        cleanup: 'not-created',
      };
      result.cleanup = options.keep ? 'kept' : 'removed';
      if (!options.keep) {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        delete result.pack.packDir;
      }
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else printHuman(result);
      return 2;
    }

    const { bds, log } = await runIsolatedBds(
      options,
      workDir,
      packDir,
      integration.createBedrockWorld,
      isolation,
      result.localModels,
      mazeLocal,
      programContext,
    );
    result.bds = bds;
    if (bds.placement) result.placement = bds.placement;
    if (bds.maze) result.maze = bds.maze;
    if (bds.program) result.program = bds.program;
    if (log !== undefined && bds.cleanup === 'kept' && workDir) {
      await writeFile(join(workDir, 'bds.log'), log).catch(() => undefined);
      bds.logFile = join(workDir, 'bds.log');
    }
    if (bds.status === 'passed') {
      result.ok = true;
      result.status = 'passed';
      result.verification = 'bds-isolated';
    } else {
      result.ok = false;
      result.status = 'failed';
      result.verification = 'failed';
    }
    if (bds.cleanup === 'removed' && workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      delete result.pack.packDir;
      result.cleanup = 'removed';
    } else {
      result.cleanup = 'kept';
      result.pack.packDir = packDir;
      if (workDir) bds.workDir = workDir;
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printHuman(result);
    return result.ok ? 0 : 1;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.ok = false;
    result.status = 'failed';
    result.verification = 'failed';
    if (workDir && !options.keep) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      delete result.pack.packDir;
      result.cleanup = 'removed';
    } else if (workDir) {
      result.cleanup = 'kept';
      result.pack.packDir = join(workDir, 'bedrock-smoke-pack');
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      printHuman(result);
      console.error(result.error);
    }
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
