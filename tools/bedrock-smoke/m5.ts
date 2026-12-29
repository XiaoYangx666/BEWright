#!/usr/bin/env bun
/**
 * M5 isolated real-connection validation (probe + integration).
 *
 * Safety boundary:
 * - host creates a fresh /tmp/opencode work directory and brand-new world;
 * - only inside `sudo -n /usr/bin/unshare --net` (after confirming the netns
 *   differs from the host and contains only lo/no routes) is loopback brought
 *   up; BDS, CLI and HTTP checks all run in that single private namespace as
 *   the invoking non-root uid/gid;
 * - no host network configuration is changed; no online/server files/worlds
 *   are touched; BDS is stopped normally with `stop`, never hard-killed.
 * - a temporary >=32-char BEWRIGHT_TOKEN is generated at runtime; plaintext is
 *   never printed/logged, and token-bearing temp config is removed on cleanup.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readlinkSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeNbtLittle, encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import { createBedrockWorld } from '@bewright/world/bedrock';
import {
  Structure,
  block,
  buildPlanBatchBytes,
  buildPlanBatchDigest,
  buildPlanDigest,
  compileBuildPlan,
} from '@bewright/core';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..', '..');
const DEFAULT_BDS_SOURCE = '/srv/game/server2';
const TEMP_ROOT = '/tmp/opencode';
const DEFAULT_PORT = 4100;
const RESERVED_PORTS = new Set([
  19132, 19133, 19134, 19135, 19136, 19137, 19138, 19139, 19140, 31000, 31003,
]);
/** Mirrors controller default maxHistoryJobs (passed through to instance manager maxTerminalRecords). */
const DEFAULT_TERMINAL_RETENTION_LIMIT = 32;
const PROBE_PACK_UUID = 'a0bd6117-e933-4fbe-a5a8-1150756af567';
const PROBE_MODULE_UUID = '40284bf5-6b38-44a0-90f0-b8f30d0fc8dc';
const WORLD_FOLDER = 'bewright-m5-smoke';
const PACK_FOLDER = 'bewright_m5_pack';

type Mode = 'probe' | 'integration';

interface Options {
  autoVerification?: boolean;
  large?: boolean;
  citadel?: boolean;
  citadelCycles?: number;
  planLimits?: string;
  planOrder?: string;
  planBatchMode?: string;
  instanceLimits?: string;
  mode: Mode;
  sudoNetns: boolean;
  bdsSource: string;
  port: number;
  startupTimeoutMs: number;
  scriptTimeoutMs: number;
  stopTimeoutMs: number;
  httpTimeoutMs: number;
  keep: boolean;
  json: boolean;
  insideDir?: string;
}

interface InsideConfig {
  autoVerification?: boolean;
  large?: boolean;
  citadel?: boolean;
  citadelCycles?: number;
  mode: Mode;
  port: number;
  bdsPort: number;
  workDir: string;
  bdsDir: string;
  repoRoot: string;
  startupTimeoutMs: number;
  scriptTimeoutMs: number;
  stopTimeoutMs: number;
  httpTimeoutMs: number;
  keep: boolean;
  implementation?: {
    gitHead?: string | null;
    packScriptSha256: string;
    addonSources: Record<string, string>;
  };
  pack: {
    kind: 'probe' | 'integration';
    packUuid: string;
    moduleUuid: string;
    packFolder: string;
    manifestBytes: number;
    scriptBytes: number;
    files: number;
  };
}

interface BdsProcess {
  child: ReturnType<typeof spawn>;
  getLog(): string;
  exited(): boolean;
  waitStarted(timeoutMs: number): Promise<boolean>;
  stopGracefully(timeoutMs: number): Promise<boolean>;
  tail(count?: number): string[];
  stillRunning: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const USAGE = `用法：bun --conditions=bewright-src tools/bedrock-smoke/m5.ts [选项]

M5 真实连接验收（独立隔离工具，保持 M1-M4 run.ts 不变）：
  --mode probe|integration   默认 probe：最小 beta 模块/WS/HTTP/认证头/新世界探针；
                             integration：同事 addon/CLI connect 就绪后的正式联调
  --sudo-netns               显式允许仅用 sudo -n unshare --net 建立私有 netns，
                             验证后才在私有 netns 内启用 lo，并切回普通用户运行 BDS/CLI/HTTP
  --port N                   隔离 netns 内 HTTP/WS 端口（默认 ${DEFAULT_PORT}）
  --bds-source DIR           只读复制 BDS 源目录（默认 ${DEFAULT_BDS_SOURCE}）
  --startup-timeout-ms N     等待 Server started 超时，默认 90000
  --script-timeout-ms N      等待探针/联调完成超时，默认 90000
  --stop-timeout-ms N        发送 stop 后等待正常退出超时，默认 60000
  --http-timeout-ms N        HTTP 请求超时，默认 15000
  --auto-verification        integration：显式配置 auto，验证远处大任务的抽检统计
  --large                    integration：追加合成 57×57×42/15,009 格多材质有空隙城堡规模大任务、
                             15,009 拆除、155,952 格独立清场与 BDS 重启重载验收（明确为合成负载）
  --citadel                  integration：追加现成 buildings/vermilion-citadel 原模型
                             32,-60,-100（37,881 格）端到端构建、全量世界回读与
                             --force-clear 整盒强拆/边界哨兵/回读计时验收，并追加
                             至少三轮施工→拆除→再建循环性能/增长验收
  --citadel-cycles N         citadel 循环轮数（默认 3，必须 >= 3；需与 --citadel 同用）
  --plan-limits JSON         integration：设置 bewrightPlanLimits（如保守模式
                             '{\"blocksPerTick\":512,\"callsPerTick\":16,\"stepsPerTick\":8}'）
  --instance-limits JSON     integration：设置 bewrightInstanceLimits（如保守模式
                             '{\"maxReadsPerTick\":512,\"maxWritesPerTick\":512,\"maxWriteCallsPerTick\":32}'）
  --plan-order ORDER         integration：设置 bewrightPlanOrder（chunk 默认 | layer 兼容）
  --plan-batch-mode MODE     integration：设置 bewrightPlanBatchMode（hybrid 默认 | boxes 兼容）
  --keep                     保留临时目录（会移除 secrets.json；日志已脱敏）
  --json                     输出机器可读 JSON
  --help                     显示帮助

安全：拒绝 root；不更改宿主网络；netns 必须与宿主 inode 不同且仅含 lo/无路由；
lo 只在该私有 netns 内启用；不使用 SIGKILL；不触碰 /srv 线上进程/世界/凭据；
token 仅在临时目录 secrets.json 与进程 env BEWRIGHT_TOKEN 中使用，不记录明文。`;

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
    mode: 'probe',
    sudoNetns: false,
    bdsSource: DEFAULT_BDS_SOURCE,
    port: DEFAULT_PORT,
    startupTimeoutMs: 90_000,
    scriptTimeoutMs: 90_000,
    stopTimeoutMs: 60_000,
    httpTimeoutMs: 15_000,
    keep: false,
    json: false,
  };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift()!;
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === '--inside') {
      opts.insideDir = resolve(requireValue(args.shift(), arg));
    } else if (arg === '--sudo-netns') opts.sudoNetns = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--auto-verification') opts.autoVerification = true;
    else if (arg === '--large') opts.large = true;
    else if (arg === '--citadel') opts.citadel = true;
    else if (arg === '--citadel-cycles') {
      const rounds = positiveInt(args.shift(), arg);
      if (rounds < 3) throw new Error('--citadel-cycles 至少为 3');
      opts.citadelCycles = rounds;
    }
    else if (arg === '--plan-limits') {
      const raw = requireValue(args.shift(), arg);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new Error(`${arg} 必须是 JSON 对象`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(`${arg} 必须是 JSON 对象`);
      opts.planLimits = raw;
    }
    else if (arg === '--plan-order') {
      const value = requireValue(args.shift(), arg);
      if (value !== 'layer' && value !== 'chunk') throw new Error(`${arg} 必须是 layer 或 chunk`);
      opts.planOrder = value;
    }
    else if (arg === '--plan-batch-mode') {
      const value = requireValue(args.shift(), arg);
      if (value !== 'boxes' && value !== 'hybrid') throw new Error(`${arg} 必须是 boxes 或 hybrid`);
      opts.planBatchMode = value;
    }
    else if (arg === '--instance-limits') {
      const raw = requireValue(args.shift(), arg);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new Error(`${arg} 必须是 JSON 对象`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(`${arg} 必须是 JSON 对象`);
      opts.instanceLimits = raw;
    }
    else if (arg === '--json') opts.json = true;
    else if (arg === '--mode') {
      const mode = requireValue(args.shift(), arg);
      if (mode !== 'probe' && mode !== 'integration')
        throw new Error('--mode 必须是 probe 或 integration');
      opts.mode = mode as Mode;
    } else if (arg === '--bds-source') opts.bdsSource = resolve(requireValue(args.shift(), arg));
    else if (arg === '--port') {
      const port = Number(requireValue(args.shift(), arg));
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED_PORTS.has(port))
        throw new Error(`--port 必须是 1024..65535 且不使用保留端口：${port}`);
      opts.port = port;
    } else if (arg === '--startup-timeout-ms') opts.startupTimeoutMs = positiveInt(args.shift(), arg);
    else if (arg === '--script-timeout-ms') opts.scriptTimeoutMs = positiveInt(args.shift(), arg);
    else if (arg === '--stop-timeout-ms') opts.stopTimeoutMs = positiveInt(args.shift(), arg);
    else if (arg === '--http-timeout-ms') opts.httpTimeoutMs = positiveInt(args.shift(), arg);
    else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  return opts;
}

function scrub(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('<REDACTED_TOKEN>');
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function copyIfExists(source: string, destination: string): Promise<void> {
  if (!existsSync(source)) return;
  await cp(source, destination, { recursive: true, force: false, errorOnExist: true });
}

function betaApiWorldBytes(raw: Buffer): Buffer {
  const decoded = decodeNbtLittle(raw, 8);
  if (decoded.tag.type !== 'compound') throw new Error('level.dat root is not a compound');
  const metadata: Record<string, NbtTag> = { ...decoded.tag.value };
  const existing = metadata.experiments;
  const experiments: Record<string, NbtTag> =
    existing && existing.type === 'compound' ? { ...existing.value } : {};
  // Bedrock Wiki: Beta APIs toggles the `gametest` byte in level.dat experiments.
  experiments.gametest = { type: 'byte', value: 1 };
  metadata.experiments = { type: 'compound', value: experiments };
  const payload = encodeNbtLittle({ type: 'compound', value: metadata }, decoded.name || '');
  const header = Buffer.alloc(8);
  header.writeInt32LE(10, 0);
  header.writeInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function enableBetaApis(worldDir: string): Promise<void> {
  const levelDat = join(worldDir, 'level.dat');
  const raw = await readFile(levelDat);
  const patched = betaApiWorldBytes(raw);
  await writeFile(levelDat, patched);
}

function chooseBdsPorts(apiPort: number): { port: number; udpPort: number } {
  for (let base = 20100; base <= 20250; base += 2) {
    if (RESERVED_PORTS.has(base) || RESERVED_PORTS.has(base + 1)) continue;
    if (base === apiPort || base + 1 === apiPort) continue;
    return { port: base, udpPort: base + 1 };
  }
  throw new Error('无法为隔离 BDS 选择独立的游戏端口');
}

function serverProperties(port: number, udpPort: number): string {
  return [
    'server-name=BEWrightM5Smoke',
    'gamemode=adventure',
    'force-gamemode=false',
    'difficulty=peaceful',
    'allow-cheats=true',
    'max-players=3',
    'online-mode=false',
    'allow-list=false',
    `server-port=${port}`,
    `server-udp-ports=${udpPort}`,
    'transport=nethernet',
    'enable-lan-visibility=false',
    'emit-server-telemetry=false',
    `level-name=${WORLD_FOLDER}`,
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

interface BuildResultLike {
  success: boolean;
  logs: Array<{ message?: string }>;
  outputs: Array<{ path?: string; text(): Promise<string> }>;
}

function bunBuild(options: Record<string, unknown>): Promise<BuildResultLike> {
  const runtime = (globalThis as unknown as {
    Bun?: { build(options: Record<string, unknown>): Promise<BuildResultLike> };
  }).Bun;
  if (!runtime) throw new Error('当前进程不在 Bun 中，无法执行 Bun.build');
  return runtime.build(options);
}

async function buildProbePack(workDir: string): Promise<{
  packDir: string;
  manifestBytes: number;
  scriptBytes: number;
  files: number;
}> {
  const result = await bunBuild({
    entrypoints: [join(SCRIPT_PATH, '..', 'm5-probe-entry.ts')],
    target: 'browser',
    format: 'esm',
    external: ['@minecraft/server', '@minecraft/server-net', '@minecraft/server-admin'],
    minify: false,
    sourcemap: 'none',
    write: false,
  });
  if (!result.success) {
    throw new Error(
      `Bun 打包 M5 探针行为包失败：\n${result.logs.map((log) => log.message ?? JSON.stringify(log)).join('\n')}`,
    );
  }
  const output = result.outputs.find((entry) => entry.path?.endsWith('.js')) ?? result.outputs[0];
  if (!output) throw new Error('Bun 打包 M5 探针未产出脚本');
  const script = await output.text();
  const packDir = join(workDir, 'pack');
  await mkdir(join(packDir, 'scripts'), { recursive: true });
  const manifest = {
    format_version: 2,
    header: {
      name: 'BEWright M5 Probe',
      description: 'Isolated beta module and server-net probe.',
      uuid: PROBE_PACK_UUID,
      version: [1, 0, 0],
      min_engine_version: [1, 26, 50],
    },
    modules: [
      {
        type: 'script',
        language: 'javascript',
        uuid: PROBE_MODULE_UUID,
        version: [1, 0, 0],
        entry: 'scripts/main.js',
      },
    ],
    dependencies: [
      { module_name: '@minecraft/server', version: '2.10.0' },
      { module_name: '@minecraft/server-net', version: 'beta' },
      { module_name: '@minecraft/server-admin', version: 'beta' },
    ],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(packDir, 'manifest.json'), manifestText);
  await writeFile(join(packDir, 'scripts', 'main.js'), script);
  return {
    packDir,
    manifestBytes: Buffer.byteLength(manifestText),
    scriptBytes: Buffer.byteLength(script),
    files: 2,
  };
}

async function buildIntegrationPack(workDir: string, repoRoot: string): Promise<{
  packDir: string;
  packUuid: string;
  moduleUuid: string;
  manifestBytes: number;
  scriptBytes: number;
  files: number;
}> {
  const buildScript = join(repoRoot, 'apps', 'addon', 'build.ts');
  const cli = join(repoRoot, 'dist', 'cli', 'index.js');
  if (!existsSync(buildScript) || !existsSync(cli)) {
    throw new Error(
      `M5 正式联调依赖尚未就绪：需要 ${buildScript} 与 ${cli}（CLI connect 子命令）。\n` +
        '等待同事完成 apps/addon/build.ts 与 `bun dist/cli/index.js connect --port 4100` 后，执行：\n' +
        '  bun --conditions=bewright-src tools/bedrock-smoke/m5.ts --mode integration --sudo-netns',
    );
  }
  const outDir = join(workDir, 'addon');
  const built = spawnSync('bun', [buildScript, '--out', outDir], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (built.status !== 0) {
    throw new Error(
      `apps/addon/build.ts 失败（exit ${built.status}）：\n${scrub(`${built.stdout ?? ''}${built.stderr ?? ''}`, process.env.BEWRIGHT_TOKEN ?? '')}`,
    );
  }
  const manifestPath = join(outDir, 'manifest.json');
  const scriptPath = join(outDir, 'scripts', 'main.js');
  if (!existsSync(manifestPath) || !existsSync(scriptPath)) {
    throw new Error(`build.ts --out 未产出 manifest.json scripts/main.js：${outDir}`);
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    header?: { uuid?: string; version?: number[] };
    modules?: Array<{ type?: string; uuid?: string }>;
  };
  const packUuid = manifest.header?.uuid;
  const moduleUuid = manifest.modules?.find((module) => module.type === 'script')?.uuid;
  if (!packUuid || !moduleUuid)
    throw new Error('addon manifest 缺少 header.uuid 或 script module uuid');
  const manifestBytes = (await stat(manifestPath)).size;
  const scriptBytes = (await stat(scriptPath)).size;
  return { packDir: outDir, packUuid, moduleUuid, manifestBytes, scriptBytes, files: 2 };
}

async function fingerprintIntegrationImplementation(packDir: string): Promise<{
  gitHead?: string | null;
  packScriptSha256: string;
  addonSources: Record<string, string>;
}> {
  const packScript = join(packDir, 'scripts', 'main.js');
  const packScriptSha256 = createHash('sha256')
    .update(await readFile(packScript))
    .digest('hex');
  const addonSources: Record<string, string> = {};
  const relativePaths = [
    'apps/addon/src/controller.ts',
    'apps/addon/src/main.ts',
    'apps/addon/src/areas.ts',
    'apps/addon/src/constants.ts',
    'apps/addon/src/instances.ts',
  ];
  try {
    const entries = await readdir(join(REPO_ROOT, 'apps', 'addon', 'src', 'instances'));
    for (const entry of entries.sort()) {
      if (entry.endsWith('.ts')) relativePaths.push(`apps/addon/src/instances/${entry}`);
    }
  } catch {
    // Directory may be absent in older worktrees; fingerprint what exists.
  }
  for (const relative of relativePaths) {
    try {
      addonSources[relative] = createHash('sha256')
        .update(await readFile(join(REPO_ROOT, relative)))
        .digest('hex');
    } catch {
      // Ignore missing optional source files.
    }
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 5000,
  });
  return {
    gitHead: head.status === 0 ? head.stdout.trim() : null,
    packScriptSha256,
    addonSources,
  };
}

async function prepareWorkspace(
  options: Options,
  token: string,
): Promise<{
  workDir: string;
  bdsDir: string;
  config: InsideConfig;
}> {
  await mkdir(TEMP_ROOT, { recursive: true });
  const workDir = await mkdtemp(join(TEMP_ROOT, `bewright-m5-${options.mode}-`));
  await chmod(workDir, 0o700);
  const built =
    options.mode === 'probe'
      ? {
          ...(await buildProbePack(workDir)),
          packUuid: PROBE_PACK_UUID,
          moduleUuid: PROBE_MODULE_UUID,
        }
      : await buildIntegrationPack(workDir, REPO_ROOT);
  const implementation =
    options.mode === 'integration'
      ? await fingerprintIntegrationImplementation(built.packDir)
      : undefined;

  const bdsDir = join(workDir, 'bds');
  await mkdir(join(bdsDir, 'worlds'), { recursive: true });
  const binary = join(bdsDir, 'bedrock_server');
  const sourceBinary = join(options.bdsSource, 'bedrock_server');
  if (!existsSync(sourceBinary)) throw new Error(`BDS 源目录缺少 bedrock_server：${options.bdsSource}`);
  await copyFile(sourceBinary, binary);
  await chmod(binary, 0o755);
  for (const dir of ['definitions', 'behavior_packs', 'resource_packs', 'treatments', 'world_templates'])
    await copyIfExists(join(options.bdsSource, dir), join(bdsDir, dir));
  for (const file of [
    'data/bootstrap.json',
    'packetlimitconfig.json',
    'profanity_filter.wlist',
    'bedrock_server_how_to.html',
  ]) {
    const source = join(options.bdsSource, file);
    if (!existsSync(source)) continue;
    await mkdir(dirname(join(bdsDir, file)), { recursive: true });
    await copyFile(source, join(bdsDir, file));
  }
  await writeFile(join(bdsDir, 'permissions.json'), '[]\n');
  await writeFile(join(bdsDir, 'allowlist.json'), '[]\n');
  // Least privilege: the global default allows only @minecraft/server. The
  // beta server-net/server-admin modules are granted solely to this run's
  // script module UUID, not to other behavior packs.
  await mkdir(join(bdsDir, 'config', 'default'), { recursive: true });
  await writeFile(
    join(bdsDir, 'config', 'default', 'permissions.json'),
    `${JSON.stringify({ allowed_modules: ['@minecraft/server'] }, null, 2)}\n`,
  );
  const moduleConfigDir = join(bdsDir, 'config', built.moduleUuid);
  await mkdir(moduleConfigDir, { recursive: true });
  await writeFile(
    join(moduleConfigDir, 'permissions.json'),
    `${JSON.stringify(
      {
        allowed_modules: [
          '@minecraft/server',
          '@minecraft/server-net',
          '@minecraft/server-admin',
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(moduleConfigDir, 'variables.json'),
    `${JSON.stringify(
      {
        bewrightUrl: `ws://127.0.0.1:${options.port}/mc/ws`,
        bewrightBounds: options.mode === 'integration'
          ? options.citadel
            ? '{"min":[-2048,-64,-2048],"max":[160,100,64]}'
            : '{"min":[-2048,0,-2048],"max":[64,100,64]}'
          : '{"min":[-64,0,-64],"max":[64,100,64]}',
        bewrightVerification: options.autoVerification ? 'auto' : undefined,
        ...(options.planLimits === undefined ? {} : { bewrightPlanLimits: options.planLimits }),
        ...(options.planOrder === undefined ? {} : { bewrightPlanOrder: options.planOrder }),
        ...(options.planBatchMode === undefined ? {} : { bewrightPlanBatchMode: options.planBatchMode }),
        ...(options.instanceLimits === undefined ? {} : { bewrightInstanceLimits: options.instanceLimits }),
        ...(options.mode === 'integration'
          ? {
              bewrightInstancePermissions: JSON.stringify({
                build: true,
                overwrite: true,
                demolish: true,
                restore: true,
                clear: true,
              }),
              bewrightProtectedAreas: JSON.stringify([
                { min: [-8, 10, -8], max: [-6, 12, -6] },
              ]),
            }
          : {}),
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(moduleConfigDir, 'secrets.json'),
    `${JSON.stringify({ bewrightToken: `Bearer ${token}` }, null, 2)}\n`,
    { mode: 0o600 },
  );
  // unused udp port selection could be random but BDS port only nethernet; keep adjacent safe port.
  const gamePorts = chooseBdsPorts(options.port);
  await writeFile(
    join(bdsDir, 'server.properties'),
    serverProperties(gamePorts.port, gamePorts.udpPort),
  );

  const created = await createBedrockWorld({
    parentDir: join(bdsDir, 'worlds'),
    folderName: WORLD_FOLDER,
    name: 'BEWright M5 Smoke',
    spawn: [0, -59, 0],
    seed: 0,
  });
  await enableBetaApis(created.world);
  await mkdir(join(created.world, 'behavior_packs'), { recursive: true });
  await cp(built.packDir, join(created.world, 'behavior_packs', PACK_FOLDER), {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  const manifest = JSON.parse(
    await readFile(join(built.packDir, 'manifest.json'), 'utf8'),
  ) as { header?: { version?: number[] } };
  await writeFile(
    join(created.world, 'world_behavior_packs.json'),
    `${JSON.stringify(
      [{ pack_id: built.packUuid, version: manifest.header?.version ?? [1, 0, 0] }],
      null,
      2,
    )}\n`,
  );
  await writeFile(join(created.world, 'world_resource_packs.json'), '[]\n');

  const config: InsideConfig = {
    mode: options.mode,
    port: options.port,
    bdsPort: gamePorts.port,
    workDir,
    bdsDir,
    repoRoot: REPO_ROOT,
    startupTimeoutMs: options.startupTimeoutMs,
    scriptTimeoutMs: options.scriptTimeoutMs,
    stopTimeoutMs: options.stopTimeoutMs,
    httpTimeoutMs: options.httpTimeoutMs,
    keep: options.keep,
    ...(implementation ? { implementation } : {}),
    autoVerification: options.autoVerification,
    large: options.large,
    citadel: options.citadel,
    citadelCycles: options.citadel ? options.citadelCycles ?? 3 : options.citadelCycles,
    pack: {
      kind: options.mode === 'probe' ? 'probe' : 'integration',
      packUuid: built.packUuid,
      moduleUuid: built.moduleUuid,
      packFolder: PACK_FOLDER,
      manifestBytes: built.manifestBytes,
      scriptBytes: built.scriptBytes,
      files: built.files,
    },
  };
  await writeFile(join(workDir, 'm5-config.json'), `${JSON.stringify(config, null, 2)}\n`);
  return { workDir, bdsDir, config };
}

const NETNS_WRAPPER = String.raw`
set -eu
HOST_NET="$1"
UID_ARG="$2"
GID_ARG="$3"
WORKDIR="$4"
SCRIPT="$5"
REPO="$6"
IFS= read -r TOKEN
if [ -z "$TOKEN" ]; then echo "m5: missing token on stdin" >&2; exit 97; fi
CUR_NET=$(readlink /proc/self/ns/net)
if [ "$CUR_NET" = "$HOST_NET" ]; then
  echo "m5: refusing to touch host network namespace" >&2
  exit 96
fi
# Before enabling loopback, the new netns must contain only lo and no routes.
if awk 'NR>2 { sub(/:.*/, "", $1); gsub(/ /, "", $1); n++; if ($1 != "lo") bad=1 } END { exit bad || n != 1 }' /proc/net/dev; then :; else
  echo "m5: isolated netns expected only lo before enabling" >&2; exit 95
fi
if grep -Eq '^[^I]' /proc/net/route; then echo "m5: unexpected IPv4 route before lo up" >&2; exit 94; fi
if awk 'NF && $NF != "lo" { exit 1 }' /proc/net/ipv6_route; then :; else
  echo "m5: unexpected IPv6 route before lo up" >&2; exit 93
fi
ip link set dev lo up
if ! ip link show dev lo | grep -q "UP"; then echo "m5: failed to enable lo" >&2; exit 92; fi
# Re-check: only lo and no external route after bringing loopback up.
awk 'NR>2 { sub(/:.*/, "", $1); gsub(/ /, "", $1); n++; if ($1 != "lo") bad=1 } END { exit bad || n != 1 }' /proc/net/dev
if grep -Eq '^[^I]' /proc/net/route; then echo "m5: unexpected IPv4 route after lo up" >&2; exit 91; fi
if awk 'NF && $NF != "lo" { exit 1 }' /proc/net/ipv6_route; then :; else
  echo "m5: unexpected IPv6 route after lo up" >&2; exit 90
fi
cd "$REPO"
exec setpriv --reuid="$UID_ARG" --regid="$GID_ARG" --clear-groups \
  env -i PATH="/usr/local/bin:/usr/bin:/bin" HOME="$WORKDIR" LANG="C.UTF-8" \
  BEWRIGHT_TOKEN="$TOKEN" \
  bun --conditions=bewright-src "$SCRIPT" --inside "$WORKDIR"
`;

interface SpawnedBds extends BdsProcess {
  versionLine?: string;
}

function spawnBds(config: InsideConfig): SpawnedBds {
  let log = '';
  let exited = false;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  const bds = spawn(join(config.bdsDir, 'bedrock_server'), [], {
    cwd: config.bdsDir,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: config.bdsDir,
      LANG: 'C.UTF-8',
      LD_LIBRARY_PATH: '.',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const onData = (chunk: Buffer | string) => {
    log += chunk.toString();
  };
  bds.stdout?.on('data', onData);
  bds.stderr?.on('data', onData);
  bds.once('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
  });
  const handle: SpawnedBds = {
    child: bds,
    stillRunning: false,
    getLog: () => log,
    exited: () => exited,
    tail(count = 20) {
      return scrub(log, process.env.BEWRIGHT_TOKEN ?? '')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-count);
    },
    async waitStarted(timeoutMs: number): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (!exited && !/Server started\.?/i.test(log) && Date.now() < deadline) await sleep(100);
      return /Server started\.?/i.test(log);
    },
    async stopGracefully(timeoutMs: number): Promise<boolean> {
      if (exited) return true;
      try {
        bds.stdin?.write('stop\n');
      } catch {
        // ignore
      }
      const deadline = Date.now() + timeoutMs;
      while (!exited && Date.now() < deadline) await sleep(100);
      if (!exited) {
        handle.stillRunning = true;
        bds.unref();
        bds.stdin?.destroy();
        bds.stdout?.destroy();
        bds.stderr?.destroy();
        return false;
      }
      return true;
    },
    get exitInfo() {
      return exitInfo;
    },
  } as SpawnedBds & { exitInfo: typeof exitInfo };
  return handle;
}

interface ProbeServerState {
  wsAuthOk: boolean;
  httpAuthOk: boolean;
  wsPathSeen: string | null;
  wsMessageCount: number;
  httpCount: number;
  upgradeCount: number;
}

interface ProbeServeHandle {
  port: number;
  stop(): void;
}

interface ProbeSocket {
  data?: { authOk: boolean };
  send(payload: string): void;
  close(): void;
}

function startProbeServer(port: number, token: string): {
  server: ProbeServeHandle;
  state: ProbeServerState;
} {
  const state: ProbeServerState = {
    wsAuthOk: false,
    httpAuthOk: false,
    wsPathSeen: null,
    wsMessageCount: 0,
    httpCount: 0,
    upgradeCount: 0,
  };
  const bun = (globalThis as unknown as {
    Bun?: {
      serve(options: {
        hostname: string;
        port: number;
        fetch(
          request: Request,
          server: { upgrade(request: Request, options?: { data?: unknown }): boolean },
        ): Response | Promise<Response> | undefined;
        websocket: {
          open?(socket: ProbeSocket): void;
          message?(socket: ProbeSocket, message: string): void;
          close?(socket: ProbeSocket): void;
        };
      }): { port?: number; stop?(closeActive?: boolean): void };
    };
  }).Bun;
  if (!bun) throw new Error('当前进程不在 Bun 中，无法启动探针 WS/HTTP 服务');
  const expected = `Bearer ${token}`;
  const running = bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(request, server) {
      const url = new URL(request.url);
      const authOk = request.headers.get('authorization') === expected;
      if (url.pathname === '/mc/ws') {
        state.upgradeCount++;
        state.wsPathSeen = url.pathname;
        if (server.upgrade(request, { data: { authOk } })) return undefined;
        return new Response(JSON.stringify({ error: { code: 'UPGRADE_FAILED', message: 'upgrade failed' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/probe/http') {
        state.httpCount++;
        state.httpAuthOk = state.httpAuthOk || authOk;
        return new Response(JSON.stringify({ ok: authOk }), {
          status: authOk ? 200 : 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    },
    websocket: {
      open(socket) {
        const authOk = socket.data?.authOk === true;
        state.wsAuthOk = state.wsAuthOk || authOk;
        socket.send(JSON.stringify({ type: 'hello', authOk }));
      },
      message(socket, message) {
        state.wsMessageCount++;
        socket.send(JSON.stringify({ type: 'pong', echo: message, authOk: socket.data?.authOk === true }));
      },
      close() {
        // no-op
      },
    },
  });
  return {
    server: {
      port: running.port ?? port,
      stop() {
        try {
          running.stop?.(true);
        } catch {
          // ignore
        }
      },
    },
    state,
  };
}

interface ProbeMarkerLine {
  kind: string;
  payload: unknown;
  raw: string;
}

function extractPromiseRejections(log: string, token: string): string[] {
  const lines = scrub(log, token).split(/\r?\n/);
  const excerpts: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = line.search(/(?:Unhandled|Handled) promise rejection:/i);
    if (marker < 0) continue;
    const snippet = [line.slice(marker).trim()];
    for (let nextIndex = index + 1; nextIndex < lines.length && nextIndex <= index + 8; nextIndex++) {
      const frame = lines[nextIndex]!.trim();
      if (!frame.startsWith('at ')) break;
      snippet.push(frame);
    }
    excerpts.push(snippet.join('\n'));
    if (excerpts.length >= 10) break;
  }
  return excerpts;
}

function parseProbeMarkers(log: string): ProbeMarkerLine[] {
  const markers: ProbeMarkerLine[] = [];
  for (const rawLine of log.split(/\r?\n/)) {
    const clean = rawLine
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/§[0-9a-fk-or]/gi, '')
      .trim();
    const index = clean.indexOf('BEWRIGHT_M5|');
    if (index < 0) continue;
    const line = clean.slice(index);
    const parts = line.split('|');
    const kind = parts[1] ?? '';
    const text = parts.slice(2).join('|');
    if (kind === 'complete') {
      markers.push({ kind, payload: text, raw: line });
      continue;
    }
    try {
      markers.push({ kind, payload: JSON.parse(text), raw: line });
    } catch {
      markers.push({ kind, payload: text, raw: line });
    }
  }
  return markers;
}

function probeEvaluation(
  markers: ProbeMarkerLine[],
  serverState: ProbeServerState | undefined,
): Record<string, unknown> {
  const byKind = (kind: string) => markers.filter((marker) => marker.kind === kind);
  const config = byKind('config')[0]?.payload as Record<string, unknown> | undefined;
  const secret = byKind('secret')[0]?.payload as Record<string, unknown> | undefined;
  const spawn = byKind('spawn')[0]?.payload as Record<string, unknown> | undefined;
  const http = byKind('http')[0]?.payload as Record<string, unknown> | undefined;
  const ws = byKind('ws')[0]?.payload as Record<string, unknown> | undefined;
  const probe = byKind('probe')[0]?.payload as Record<string, unknown> | undefined;
  const complete = byKind('complete').at(-1)?.payload;
  const errors = [...byKind('probe-error'), ...byKind('secret-error')].map((m) => m.payload);
  let parsedHttpBody: unknown = null;
  if (typeof http?.body === 'string') {
    try {
      parsedHttpBody = JSON.parse(http.body);
    } catch {
      parsedHttpBody = null;
    }
  }
  let wsMessages: unknown = ws?.messages;
  if (Array.isArray(ws?.messages)) {
    wsMessages = ws.messages.map((message) => {
      if (typeof message !== 'string') return message;
      try {
        return JSON.parse(message);
      } catch {
        return message;
      }
    });
  }
  const wsMessagesArray = Array.isArray(wsMessages) ? wsMessages : [];
  const wsHelloAuthOk =
    wsMessagesArray.some(
      (message) =>
        message && typeof message === 'object' && (message as { authOk?: unknown }).authOk === true,
    );
  const checks = {
    configUrl:
      typeof config?.url === 'string' && /^ws:\/\/127\.0\.0\.1:\d+\/mc\/ws$/.test(config.url),
    boundsParseOk: config?.boundsParseOk === true,
    secretPresent: secret?.present === true,
    httpStatusOk: http?.status === 200,
    httpBodyOk:
      Boolean(parsedHttpBody) &&
      typeof parsedHttpBody === 'object' &&
      (parsedHttpBody as { ok?: unknown }).ok === true,
    httpServerAuthOk: serverState?.httpAuthOk === true,
    wsOk: ws?.ok === true,
    wsServerAuthOk: serverState?.wsAuthOk === true,
    wsHelloAuthOk,
    spawnTicked: typeof spawn?.tickDelta === 'number' && spawn.tickDelta > 0,
    spawnBlockPresent: typeof spawn?.spawnBlock === 'string' && spawn.spawnBlock.length > 0,
    probeComplete: complete === 'ok' && probe?.ok === true,
  };
  const ok = Object.values(checks).every(Boolean) && errors.length === 0;
  return {
    ok,
    checks,
    config,
    secret,
    http: { ...(http ?? {}), bodyParsed: parsedHttpBody },
    ws: { ...(ws ?? {}), messagesParsed: wsMessages },
    spawn,
    serverState: serverState ?? null,
    errors,
    complete,
  };
}

async function insideProbe(config: InsideConfig, token: string): Promise<Record<string, unknown>> {
  const { server, state } = startProbeServer(config.port, token);
  const bds = spawnBds(config);
  const result: Record<string, unknown> = {
    ok: false,
    mode: 'probe',
    workDir: config.workDir,
    bdsDir: config.bdsDir,
    port: config.port,
    pack: config.pack,
    bds: null,
    probeServer: null,
    probe: null,
    cleanup: 'removed',
    tokenExported: false,
  };
  try {
    const started = await bds.waitStarted(config.startupTimeoutMs);
    if (!started) {
      await bds.stopGracefully(config.stopTimeoutMs);
      result.bds = {
        started: false,
        reason: bds.exited() ? 'BDS exited before Server started' : 'Server started timeout',
        logTail: bds.tail(30),
      };
      return result;
    }
    try {
      bds.child.stdin?.write('tickingarea add -16 0 -16 16 32 16 m5probe\n');
    } catch {
      // ignore
    }
    const deadline = Date.now() + config.scriptTimeoutMs;
    while (
      !bds.exited() &&
      !bds.getLog().includes('BEWRIGHT_M5|complete|') &&
      Date.now() < deadline
    )
      await sleep(100);
    await bds.stopGracefully(config.stopTimeoutMs);
    const log = bds.getLog();
    const markers = parseProbeMarkers(log);
    const attempt = probeEvaluation(markers, state);
    const quitCorrectly = /Quit correctly/i.test(log);
    result.bds = {
      started: true,
      version: log.split(/\r?\n/).find((line) => /Version:/i.test(line))?.trim() ?? null,
      levelName: log.split(/\r?\n/).find((line) => /Level Name:/i.test(line))?.trim() ?? null,
      quitCorrectly,
      exit: bds.exited() ? (bds as unknown as { exitInfo?: unknown }).exitInfo ?? null : null,
      stillRunning: bds.stillRunning,
      logTail: bds.tail(30),
      promiseRejections: extractPromiseRejections(log, token),
    };
    result.probeServer = state;
    result.probe = attempt;
    result.ok = attempt.ok === true && quitCorrectly && !bds.stillRunning;
    if (!result.ok && !result.reason) {
      const failedChecks = Object.entries((attempt.checks as Record<string, boolean>) ?? {})
        .filter(([, value]) => !value)
        .map(([key]) => key);
      result.reason = `probe checks failed: ${failedChecks.join(', ')}`;
    }
    await writeFile(join(config.workDir, 'bds.log'), scrub(log, token)).catch(() => undefined);
    return result;
  } catch (error) {
    await bds.stopGracefully(config.stopTimeoutMs).catch(() => false);
    result.reason = safeMessage(error);
    result.bds = {
      started: false,
      stillRunning: bds.stillRunning,
      logTail: bds.tail(30),
    };
    await writeFile(join(config.workDir, 'bds.log'), scrub(bds.getLog(), token)).catch(() => undefined);
    return result;
  } finally {
    server.stop();
    if (bds.stillRunning) {
      result.cleanup = 'kept';
    } else if (!config.keep) {
      // host removes workdir after reading result
      result.cleanup = 'removed';
    } else {
      result.cleanup = 'kept';
    }
  }
}

interface HttpCheckResult {
  name: string;
  ok: boolean;
  status?: number;
  body?: unknown;
  error?: string;
  headersUsed?: string[];
  notes?: string;
}

async function httpJson(
  url: string,
  options: { method?: string; token?: string | null; body?: unknown; timeoutMs: number },
): Promise<{ status: number; body: unknown; raw: string; elapsedMs: number }> {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (options.token !== null && options.token !== undefined)
      headers.Authorization = options.token;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const raw = await response.text();
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    return { status: response.status, body, raw, elapsedMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function errorShape(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const error = (body as { error?: unknown }).error;
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}

function jobTerminal(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const phase = (body as { phase?: unknown }).phase;
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

function buildTestProgramJSON(): string {
  return JSON.stringify({
    version: 1,
    id: 'm5-http-build',
    bounds: { min: [0, 0, 0], max: [3, 2, 3] },
    params: {},
    body: [
      { op: 'fill', min: [0, 0, 0], max: [3, 1, 3], block: 'minecraft:stone' },
      { op: 'set', at: [1, 1, 1], block: 'minecraft:stone_bricks' },
      { op: 'set', at: [2, 1, 2], block: 'minecraft:air' },
    ],
  });
}

function buildCancelProgramJSON(): string {
  return JSON.stringify({
    version: 1,
    id: 'm5-cancel-build',
    bounds: { min: [0, 0, 0], max: [32, 16, 32] },
    params: {},
    body: [{ op: 'fill', min: [0, 0, 0], max: [32, 16, 32], block: 'minecraft:stone' }],
  });
}

interface SyntheticCastleLoad {
  readonly synthetic: true;
  readonly description: string;
  readonly taskId: string;
  readonly origin: [number, number, number];
  readonly bounds: { min: [number, number, number]; max: [number, number, number] };
  readonly plan: ReturnType<typeof compileBuildPlan>['plan'];
  readonly batches: ReturnType<typeof compileBuildPlan>['batches'];
  readonly cells: ReadonlyArray<{ x: number; y: number; z: number; material: string }>;
  readonly preexistingSame: ReadonlyArray<{ x: number; y: number; z: number; material: string }>;
  readonly modifiedCell: { x: number; y: number; z: number; material: string };
  readonly voidSentinels: ReadonlyArray<{ x: number; y: number; z: number }>;
}

/** CSS: explicit synthetic castle-scale load, not the original four-tower castle. */
function createSyntheticCastleLoad(taskId: string): SyntheticCastleLoad {
  const W = 57;
  const H = 42;
  const D = 57;
  const origin: [number, number, number] = [-1904, 10, -1906];
  const target = 15009;
  const perLayerBase = Math.floor(target / H);
  const remainder = target - perLayerBase * H;
  const towerRects = [
    { x0: 0, x1: 7, z0: 0, z1: 7, mat: 'minecraft:stone_bricks' },
    { x0: W - 8, x1: W - 1, z0: 0, z1: 7, mat: 'minecraft:cobblestone' },
    { x0: 0, x1: 7, z0: D - 8, z1: D - 1, mat: 'minecraft:cobblestone' },
    { x0: W - 8, x1: W - 1, z0: D - 8, z1: D - 1, mat: 'minecraft:stone_bricks' },
  ];
  const materialAt = (x: number, y: number, z: number): string => {
    for (const tower of towerRects) {
      if (x >= tower.x0 && x <= tower.x1 && z >= tower.z0 && z <= tower.z1)
        return y >= 36
          ? 'minecraft:stone_bricks'
          : y <= 3
            ? 'minecraft:cobblestone'
            : tower.mat;
    }
    if (y === 0) return 'minecraft:stone';
    if (y <= 3) return 'minecraft:cobblestone';
    if (y >= 38) return 'minecraft:stone_bricks';
    if (y === 14 || y === 28) return 'minecraft:oak_planks';
    const window =
      ((y >= 10 && y <= 16) || (y >= 24 && y <= 30)) &&
      ((x === 0 || x === W - 1)
        ? z % 6 === 2 || z % 6 === 3
        : (z === 0 || z === D - 1)
          ? x % 6 === 2 || x % 6 === 3
          : false);
    if (window) return 'minecraft:glass';
    return 'minecraft:stone';
  };
  const cells: Array<{ x: number; y: number; z: number; material: string }> = [];
  for (let y = 0; y < H; y++) {
    const quota = perLayerBase + (y < remainder ? 1 : 0);
    const layer: Array<{ x: number; z: number }> = [];
    const seen = new Set<string>();
    const add = (x: number, z: number) => {
      const key = `${x},${z}`;
      if (seen.has(key)) return;
      seen.add(key);
      layer.push({ x, z });
    };
    for (let x = 0; x < W; x++) {
      for (let z = 0; z < D; z++) {
        const edge = Math.min(x, W - 1 - x, z, D - 1 - z);
        if (edge !== 0) continue;
        const gate =
          y <= 6 &&
          ((x >= 24 && x <= 32 && (z === 0 || z === D - 1)) ||
            (z >= 24 && z <= 32 && (x === 0 || x === W - 1)));
        const hole = ((x * 7 + z * 13 + y * 5) % 23 === 0) && y > 3 && y < 38;
        if (gate || hole) continue;
        add(x, z);
      }
    }
    for (const tower of towerRects) {
      for (let x = tower.x0; x <= tower.x1; x++)
        for (let z = tower.z0; z <= tower.z1; z++) add(x, z);
    }
    layer.sort((a, b) => {
      const ea = Math.min(a.x, W - 1 - a.x, a.z, D - 1 - a.z);
      const eb = Math.min(b.x, W - 1 - b.x, b.z, D - 1 - b.z);
      if (ea !== eb) return ea - eb;
      return a.x - b.x || a.z - b.z;
    });
    if (layer.length < quota) throw new Error(`synthetic castle layer ${y}: ${layer.length} < ${quota}`);
    for (const cell of layer.slice(0, quota))
      cells.push({ x: cell.x, y, z: cell.z, material: materialAt(cell.x, y, cell.z) });
  }
  // Ensure all 20 horizontal chunk columns are touched (replace trailing non-extreme cells).
  const selected = new Set(cells.map((cell) => `${cell.x},${cell.y},${cell.z}`));
  const touched = new Set<string>();
  for (const cell of cells)
    touched.add(`${Math.floor((origin[0] + cell.x) / 16)},${Math.floor((origin[2] + cell.z) / 16)}`);
  const mandatory: Array<{ x: number; y: number; z: number; material: string }> = [];
  for (let cx = Math.floor(origin[0] / 16); cx <= Math.floor((origin[0] + W - 1) / 16); cx++) {
    for (let cz = Math.floor(origin[2] / 16); cz <= Math.floor((origin[2] + D - 1) / 16); cz++) {
      if (touched.has(`${cx},${cz}`)) continue;
      const x = Math.min(W - 1, Math.max(0, cx * 16 + 8 - origin[0]));
      const z = Math.min(D - 1, Math.max(0, cz * 16 + 8 - origin[2]));
      const key = `${x},20,${z}`;
      if (selected.has(key)) continue;
      selected.add(key);
      mandatory.push({ x, y: 20, z, material: 'minecraft:stone' });
    }
  }
  let replaceCount = mandatory.length;
  for (let index = cells.length - 1; index >= 0 && replaceCount > 0; index--) {
    const cell = cells[index]!;
    const extreme =
      cell.y === 0 ||
      cell.y === H - 1 ||
      ((cell.x === 0 || cell.x === W - 1) && (cell.z === 0 || cell.z === D - 1));
    if (extreme) continue;
    cells.splice(index, 1);
    replaceCount--;
  }
  cells.push(...mandatory);
  const world = new Structure();
  for (const cell of cells) world.set(cell.x, cell.y, cell.z, block(cell.material));
  const compiled = compileBuildPlan(world, {
    taskId,
    source: { id: 'synthetic-castle-load-m55' },
    declaredBounds: { min: [0, 0, 0], max: [W, H, D] },
    origin,
    maxBatchBytes: 3500,
  });
  const stoneCells = cells.filter((cell) => cell.material === 'minecraft:stone');
  const preexistingSame = [stoneCells[0]!, stoneCells[Math.floor(stoneCells.length / 2)]!, stoneCells[stoneCells.length - 1]!];
  const preexistingKeys = new Set(preexistingSame.map((cell) => `${cell.x},${cell.y},${cell.z}`));
  const modifiedCell =
    stoneCells.find((cell) => !preexistingKeys.has(`${cell.x},${cell.y},${cell.z}`))!;
  const selectedAll = new Set(cells.map((cell) => `${cell.x},${cell.y},${cell.z}`));
  const voidSentinels: Array<{ x: number; y: number; z: number }> = [];
  for (let y = 20; y < 25 && voidSentinels.length < 2; y++) {
    for (let x = 8; x < W - 8 && voidSentinels.length < 2; x++) {
      for (let z = 8; z < D - 8 && voidSentinels.length < 2; z++) {
        if (!selectedAll.has(`${x},${y},${z}`)) voidSentinels.push({ x, y, z });
      }
    }
  }
  return {
    synthetic: true,
    description:
      'Explicit synthetic castle-scale load (no reproducible original four-tower-castle input found in repository): 57x57x42, 20 horizontal chunk columns, 15,009 cells, 5 materials, VOID gaps and exact target count; not the original four-tower castle.',
    taskId,
    origin,
    bounds: { min: [0, 0, 0], max: [W, H, D] },
    plan: compiled.plan,
    batches: [...compiled.batches],
    cells,
    preexistingSame,
    modifiedCell,
    voidSentinels,
  };
}

function expectedInspectBlocks(
  origin: { x: number; y: number; z: number },
): Map<string, string> {
  const expected = new Map<string, string>();
  const set = (x: number, y: number, z: number, name: string) =>
    expected.set(`${origin.x + x},${origin.y + y},${origin.z + z}`, name);
  for (let z = 0; z < 3; z++)
    for (let x = 0; x < 3; x++) {
      set(x, 0, z, 'minecraft:stone');
      set(x, 1, z, 'minecraft:gold_block');
    }
  set(1, 1, 1, 'minecraft:stone_bricks');
  set(2, 1, 2, 'minecraft:air');
  return expected;
}

function normalizeBlockName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.startsWith('minecraft:') ? name : `minecraft:${name}`;
}

interface CliProcess {
  child: ReturnType<typeof spawn>;
  log(): string;
  stop(timeoutMs: number): Promise<boolean>;
}

function startCli(config: InsideConfig, token: string): CliProcess {
  let log = '';
  let exited = false;
  const cliPath = join(config.repoRoot, 'dist', 'cli', 'index.js');
  const child = spawn('bun', [cliPath, 'connect', '--port', String(config.port)], {
    cwd: config.repoRoot,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: config.workDir,
      LANG: 'C.UTF-8',
      BEWRIGHT_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (chunk: Buffer | string) => {
    log += chunk.toString();
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.once('exit', () => {
    exited = true;
  });
  return {
    child,
    log: () => log,
    async stop(timeoutMs: number): Promise<boolean> {
      if (exited) return true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const deadline = Date.now() + timeoutMs;
      while (!exited && Date.now() < deadline) await sleep(100);
      if (!exited) {
        child.unref();
        return false;
      }
      return true;
    },
  };
}

async function insideIntegration(
  config: InsideConfig,
  token: string,
): Promise<Record<string, unknown>> {
  const auth = `Bearer ${token}`;
  let bds = spawnBds(config);
  const bdsLogs: string[] = [];
  let cli: CliProcess | undefined;
  const result: Record<string, unknown> = {
    ok: false,
    mode: 'integration',
    workDir: config.workDir,
    bdsDir: config.bdsDir,
    port: config.port,
    pack: config.pack,
    checks: {} as Record<string, HttpCheckResult>,
    bds: null,
    cli: null,
    cleanup: 'removed',
    tokenExported: false,
  };
  const checks: Record<string, HttpCheckResult> = {};
  const addCheck = (name: string, data: Omit<HttpCheckResult, 'name'>) => {
    const check: HttpCheckResult = { name, ...data };
    checks[name] = check;
    if (!check.ok && !result.reason) result.reason = `${name}: ${check.error ?? 'failed'}`;
  };
  const waitForCliReady = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await httpJson(`http://127.0.0.1:${config.port}/mc/status`, {
          token: auth,
          timeoutMs: Math.min(config.httpTimeoutMs, 3000),
        });
        if (response.status === 200 && response.body && typeof response.body === 'object') {
          const connected = (response.body as { connected?: unknown }).connected === true;
          if (connected) return true;
        }
      } catch {
        // not ready yet
      }
      await sleep(300);
    }
    return false;
  };
  try {
    const started = await bds.waitStarted(config.startupTimeoutMs);
    if (!started) {
      await bds.stopGracefully(config.stopTimeoutMs);
      result.reason = 'BDS Server started timeout';
      result.bds = { started: false, logTail: bds.tail(30) };
      return result;
    }
    const send = async (command: string) => {
      try {
        bds.child.stdin?.write(`${command}\n`);
      } catch {
        // ignore
      }
      await sleep(300);
    };
    await send('tickingarea add -32 -16 -32 32 100 32 m5test');
    const tickDeadline = Date.now() + 10_000;
    while (
      !bds.exited() &&
      !/Added ticking area/i.test(bds.getLog()) &&
      Date.now() < tickDeadline
    )
      await sleep(100);
    cli = startCli(config, token);
    const ready = await waitForCliReady(Math.min(config.scriptTimeoutMs, 60_000));
    addCheck('cli-bds-connected', {
      ok: ready,
      error: ready ? undefined : 'CLI /mc/status never reported connected=true',
    });
    if (!ready) {
      result.cli = { logTail: scrub(cli.log(), token).split(/\r?\n/).slice(-20) };
      return result;
    }
    const get = (path: string, withToken = true) =>
      httpJson(`http://127.0.0.1:${config.port}${path}`, {
        token: withToken ? auth : undefined,
        timeoutMs: config.httpTimeoutMs,
      });
    const post = (path: string, body: unknown, withToken = true) =>
      httpJson(`http://127.0.0.1:${config.port}${path}`, {
        method: 'POST',
        token: withToken ? auth : undefined,
        body,
        timeoutMs: config.httpTimeoutMs,
      });
    const del = (path: string) =>
      httpJson(`http://127.0.0.1:${config.port}${path}`, {
        method: 'DELETE',
        token: auth,
        timeoutMs: config.httpTimeoutMs,
      });

    const waitJob = async (id: string): Promise<unknown> => {
      let body: unknown = undefined;
      const deadlineAt = Date.now() + config.scriptTimeoutMs;
      while (Date.now() < deadlineAt) {
        const jobRes = await get(`/mc/jobs/${encodeURIComponent(id)}`);
        if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
          body = jobRes.body;
          break;
        }
        await sleep(150);
      }
      return body;
    };
    const waitOperation = async (id: string): Promise<unknown> => {
      let body: unknown = undefined;
      const deadlineAt = Date.now() + config.scriptTimeoutMs;
      while (Date.now() < deadlineAt) {
        const res = await get(`/mc/operations/${encodeURIComponent(id)}`);
        if (res.status === 200 && jobTerminal(res.body)) {
          body = res.body;
          break;
        }
        await sleep(150);
      }
      return body;
    };
    const runCliJson = (args: string[]): { code: number | null; json?: any; stderr: string } => {
      const cliEntry = join(config.repoRoot, 'dist', 'cli', 'index.js');
      const result = spawnSync('bun', [cliEntry, ...args, '--port', String(config.port), '--json'], {
        cwd: config.repoRoot,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: config.workDir,
          LANG: 'C.UTF-8',
          BEWRIGHT_TOKEN: token,
        },
        encoding: 'utf8',
        timeout: config.scriptTimeoutMs,
      });
      let json: any = undefined;
      try {
        json = result.stdout?.trim() ? JSON.parse(result.stdout) : undefined;
      } catch {
        json = undefined;
      }
      return {
        code: result.status,
        ...(json === undefined ? {} : { json }),
        stderr: scrub(result.stderr ?? '', token),
      };
    };
    const inspectBoxName = async (min: [number, number, number], max: [number, number, number]) => {
      const res = await post('/mc/inspect', { dimension: 'overworld', min, max });
      const blocks = (res.body as { blocks?: { x: number; y: number; z: number; name: string }[] } | null)?.blocks;
      const map = new Map<string, string>();
      if (Array.isArray(blocks)) {
        for (const entry of blocks) map.set(`${entry.x},${entry.y},${entry.z}`, normalizeBlockName(entry.name));
      }
      return { status: res.status, body: res.body, map };
    };
    const waitForBoxNames = async (
      min: [number, number, number],
      max: [number, number, number],
      expected: Map<string, string>,
      seedCommand?: string,
    ) => {
      const deadlineAt = Date.now() + Math.min(10_000, config.scriptTimeoutMs);
      if (seedCommand) await send(seedCommand);
      let last = await inspectBoxName(min, max);
      while (Date.now() < deadlineAt) {
        last = await inspectBoxName(min, max);
        if (
          last.status === 200 &&
          [...expected].every(([key, name]) => last.map.get(key) === name)
        )
          return last;
        await sleep(150);
      }
      return last;
    };

    const unauth = await get('/mc/status', false);
    addCheck('auth-missing', {
      ok: unauth.status !== 200 && errorShape(unauth.body),
      status: unauth.status,
      body: unauth.body,
      error: unauth.status !== 200 && errorShape(unauth.body) ? undefined : 'missing auth did not return error shape',
    });
    const wrongAuth = await httpJson(`http://127.0.0.1:${config.port}/mc/status`, {
      token: 'Bearer wrong-token-not-real',
      timeoutMs: config.httpTimeoutMs,
    });
    addCheck('auth-wrong', {
      ok: wrongAuth.status !== 200 && errorShape(wrongAuth.body),
      status: wrongAuth.status,
      body: wrongAuth.body,
      error:
        wrongAuth.status !== 200 && errorShape(wrongAuth.body)
          ? undefined
          : 'wrong auth did not return error shape',
    });
    const status = await get('/mc/status');
    const statusBody = status.body as { connected?: unknown; session?: unknown } | null;
    addCheck('status', {
      ok: status.status === 200 && statusBody?.connected === true && 'session' in (statusBody ?? {}),
      status: status.status,
      body: status.body,
      error: status.status === 200 ? undefined : 'GET /mc/status failed',
    });
    const players = await get('/mc/players');
    addCheck('players', {
      ok:
        players.status === 200 &&
        Boolean(players.body) &&
        Array.isArray((players.body as { players?: unknown }).players),
      status: players.status,
      body: players.body,
      error: players.status === 200 ? undefined : 'GET /mc/players failed',
    });
    // The console acknowledges tickingarea before the fixture chunks finish loading.
    // Confirm the gold sentinel before testing whether VOID preserved it.
    const inspectFixture = () => post('/mc/inspect', {
      dimension: 'overworld',
      min: [4, 10, 4],
      max: [7, 12, 7],
    });
    const seedFixture = async () => {
      await send('fill 4 10 4 6 11 6 minecraft:gold_block');
      return inspectFixture();
    };
    const fixtureDeadline = Date.now() + 10_000;
    let inspect = await seedFixture();
    while (Date.now() < fixtureDeadline) {
      const cells = (inspect.body as { blocks?: { name: string }[] } | null)?.blocks;
      if (cells?.length === 18 && cells.every(cell => cell.name === 'minecraft:gold_block')) break;
      inspect = await seedFixture();
    }
    const blocks = (inspect.body as { blocks?: unknown } | null)?.blocks;
    addCheck('inspect-initial', {
      ok:
        inspect.status === 200 &&
        Array.isArray(blocks) &&
        blocks.length === 18 &&
        blocks.every(
          (block) =>
            block &&
            typeof block === 'object' &&
            Number.isInteger((block as { x?: unknown }).x) &&
            Number.isInteger((block as { y?: unknown }).y) &&
            Number.isInteger((block as { z?: unknown }).z) &&
            (block as { name?: unknown }).name === 'minecraft:gold_block' &&
            (block as { states?: unknown }).states !== undefined,
        ),
      status: inspect.status,
      body: inspect.body,
      error: inspect.status === 200 ? undefined : 'POST /mc/inspect failed',
    });
    const oversized = await post('/mc/inspect', {
      dimension: 'overworld',
      min: [0, 0, 0],
      max: [9, 9, 9],
    });
    addCheck('inspect-oversized', {
      ok: oversized.status !== 200 && errorShape(oversized.body),
      status: oversized.status,
      body: oversized.body,
      error:
        oversized.status !== 200 && errorShape(oversized.body)
          ? undefined
          : 'inspect >512 cells did not return error shape',
    });

    const buildId = `m5-build-${Date.now()}`;
    const buildBody = {
      id: buildId,
      program: buildTestProgramJSON(),
      origin: { x: 4, y: 10, z: 4 },
      dimension: 'overworld',
      params: {},
    };
    const build = await post('/mc/build', buildBody);
    const buildJob = build.body as { id?: unknown; phase?: unknown } | null;
    addCheck('build-submit', {
      ok:
        build.status === 200 &&
        buildJob?.id === buildId &&
        typeof buildJob?.phase === 'string',
      status: build.status,
      body: build.body,
      error: build.status === 200 ? undefined : 'POST /mc/build failed',
    });
    let terminalJob: unknown = build.body;
    if (build.status === 200) {
      const deadline = Date.now() + config.scriptTimeoutMs;
      while (Date.now() < deadline) {
        const jobRes = await get(`/mc/jobs/${encodeURIComponent(buildId)}`);
        if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
          terminalJob = jobRes.body;
          break;
        }
        await sleep(250);
      }
    }
    addCheck('build-done', {
      ok:
        Boolean(terminalJob) &&
        typeof terminalJob === 'object' &&
        (terminalJob as { id?: unknown }).id === buildId &&
        (terminalJob as { phase?: unknown }).phase === 'done',
      status: 200,
      body: terminalJob,
      error:
        Boolean(terminalJob) &&
        typeof terminalJob === 'object' &&
        (terminalJob as { id?: unknown }).id === buildId &&
        (terminalJob as { phase?: unknown }).phase === 'done'
          ? undefined
          : 'build did not reach terminal phase done',
    });
    const replaySame = await post('/mc/build', buildBody);
    const replaySameBody = replaySame.body as { id?: unknown; phase?: unknown } | null;
    addCheck('replay-same-id', {
      ok:
        replaySame.status === 200 &&
        replaySameBody?.id === buildId &&
        replaySameBody?.phase === 'done',
      status: replaySame.status,
      body: replaySame.body,
      error:
        replaySame.status === 200 &&
        replaySameBody?.id === buildId &&
        replaySameBody?.phase === 'done'
          ? undefined
          : 'same build request replay was not idempotent',
    });
    const duplicateConflict = await post('/mc/build', {
      ...buildBody,
      origin: { x: 5, y: 10, z: 4 },
    });
    addCheck('duplicate-id-conflict', {
      ok:
        duplicateConflict.status === 409 &&
        errorShape(duplicateConflict.body) &&
        (duplicateConflict.body as { error?: { code?: unknown } }).error?.code === 'CONFLICT',
      status: duplicateConflict.status,
      body: duplicateConflict.body,
      error:
        duplicateConflict.status === 409 &&
        errorShape(duplicateConflict.body) &&
        (duplicateConflict.body as { error?: { code?: unknown } }).error?.code === 'CONFLICT'
          ? undefined
          : 'duplicate id with different request did not return CONFLICT',
    });
    const outOfBounds = await post('/mc/build', {
      id: `m5-oob-${Date.now()}`,
      program: buildTestProgramJSON(),
      origin: { x: 100, y: 10, z: 100 },
      dimension: 'overworld',
      params: {},
    });
    addCheck('out-of-bounds', {
      ok: outOfBounds.status !== 200 && errorShape(outOfBounds.body),
      status: outOfBounds.status,
      body: outOfBounds.body,
      error:
        outOfBounds.status !== 200 && errorShape(outOfBounds.body)
          ? undefined
          : 'out-of-bounds build did not return error shape',
    });
    const protectedProgram = await post('/mc/build', {
      id: `m5-protected-program-${Date.now()}`,
      program: JSON.stringify({
        version: 1,
        id: 'm5-protected-program',
        bounds: { min: [0, 0, 0], max: [2, 1, 2] },
        body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:stone' }],
      }),
      origin: { x: -8, y: 10, z: -8 },
      dimension: 'overworld',
      params: {},
    });
    addCheck('program-protected-area-rejected', {
      ok:
        protectedProgram.status === 403 &&
        (protectedProgram.body as { error?: { code?: string; message?: string } } | null)?.error?.code ===
          'FORBIDDEN' &&
        /protected area/i.test(
          (protectedProgram.body as { error?: { message?: string } } | null)?.error?.message ?? '',
        ),
      status: protectedProgram.status,
      body: protectedProgram.body,
    });
    const protectedClear = await post('/mc/clear', {
      box: { min: [-8, 10, -8], max: [-6, 11, -6] },
      confirm: true,
    });
    addCheck('clear-protected-area-rejected', {
      ok:
        protectedClear.status === 403 &&
        (protectedClear.body as { error?: { code?: string } } | null)?.error?.code === 'FORBIDDEN',
      status: protectedClear.status,
      body: protectedClear.body,
    });
    const inspectAfter = await post('/mc/inspect', {
      dimension: 'overworld',
      min: [4, 10, 4],
      max: [7, 12, 7],
    });
    const expected = expectedInspectBlocks({ x: 4, y: 10, z: 4 });
    const actualMap = new Map<string, string>();
    const actualBlocks = (inspectAfter.body as { blocks?: unknown } | null)?.blocks;
    if (Array.isArray(actualBlocks)) {
      for (const block of actualBlocks) {
        if (!block || typeof block !== 'object') continue;
        const record = block as { x?: unknown; y?: unknown; z?: unknown; name?: unknown };
        if (
          typeof record.x === 'number' &&
          typeof record.y === 'number' &&
          typeof record.z === 'number'
        )
          actualMap.set(
            `${record.x},${record.y},${record.z}`,
            normalizeBlockName(record.name),
          );
      }
    }
    const mismatches: string[] = [];
    for (const [key, expectedName] of expected) {
      const actualName = actualMap.get(key);
      if (actualName !== expectedName)
        mismatches.push(`${key} expected=${expectedName} actual=${String(actualName)}`);
    }
    addCheck('inspect-readback', {
      ok:
        inspectAfter.status === 200 &&
        actualMap.size === expected.size &&
        mismatches.length === 0,
      status: inspectAfter.status,
      body: inspectAfter.body,
      error:
        mismatches.length === 0
          ? inspectAfter.status === 200
            ? undefined
            : 'inspect after build failed'
          : `block mismatches: ${JSON.stringify(mismatches.slice(0, 8))}`,
    });
    // M5.5-B: local TS model -> BuildPlan batches -> HTTP /mc/plans -> Addon write.
    const planOrigin = { x: 12, y: 10, z: 10 };
    await send('fill 12 10 10 13 10 10 minecraft:gold_block');
    const inspectPlanFixture = () =>
      post('/mc/inspect', {
        dimension: 'overworld',
        min: [12, 10, 10],
        max: [14, 11, 11],
      });
    {
      const seedDeadline = Date.now() + 10_000;
      let seeded = await inspectPlanFixture();
      while (Date.now() < seedDeadline) {
        const cells = (seeded.body as { blocks?: { name?: string }[] } | null)?.blocks;
        if (cells?.length === 2 && cells.every((cell) => cell.name === 'minecraft:gold_block')) break;
        await send('fill 12 10 10 13 10 10 minecraft:gold_block');
        seeded = await inspectPlanFixture();
      }
    }
    const planWorld = new Structure();
    for (let x = 0; x < 4; x++)
      for (let z = 0; z < 4; z++) {
        if (x === 1 && z === 0) continue; // VOID: gold sentinel must survive
        planWorld.set(x, 0, z, block(x === 0 && z === 0 ? 'air' : (x + z) % 2 === 0 ? 'stone' : 'dirt'));
      }
    const planTaskId = `m55b-plan-${Date.now()}`;
    const compiledPlan = compileBuildPlan(planWorld, {
      taskId: planTaskId,
      source: { id: 'm5-plan-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [4, 1, 4] },
      origin: [planOrigin.x, planOrigin.y, planOrigin.z],
      maxBatchBytes: 300,
    });
    const planSubmit = await post('/mc/plans', { plan: compiledPlan.plan, snapshot: true });
    addCheck('plan-submit', {
      ok:
        planSubmit.status === 200 &&
        (planSubmit.body as { id?: unknown } | null)?.id === planTaskId &&
        (planSubmit.body as { phase?: unknown } | null)?.phase === 'validating',
      status: planSubmit.status,
      body: planSubmit.body,
    });
    let firstBatchOk = true;
    let firstBatchStartedWriting = false;
    let planUploadError: unknown;
    for (const batch of compiledPlan.batches) {
      const result = await post(
        `/mc/plans/${encodeURIComponent(planTaskId)}/batches/${batch.index}`,
        batch,
      );
      if (result.status !== 200) {
        firstBatchOk = false;
        planUploadError = result.body;
        break;
      }
      if (batch.index === 0 && compiledPlan.batches.length > 1) {
        const phase = (result.body as { phase?: string } | null)?.phase;
        if (phase === 'writing' || phase === 'done') firstBatchStartedWriting = true;
        const replay = await post(
          `/mc/plans/${encodeURIComponent(planTaskId)}/batches/0`,
          batch,
        );
        if (replay.status !== 200) {
          firstBatchOk = false;
          planUploadError = replay.body;
          break;
        }
      }
    }
    let planJobBody: unknown = planSubmit.body;
    if (firstBatchOk) {
      const deadline = Date.now() + config.scriptTimeoutMs;
      while (Date.now() < deadline) {
        const jobRes = await get(`/mc/jobs/${encodeURIComponent(planTaskId)}`);
        if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
          planJobBody = jobRes.body;
          break;
        }
        await sleep(200);
      }
    }
    const planJob = planJobBody as {
      phase?: string;
      stats?: {
        blocksWritten?: number;
        fillCalls?: number;
        mergedBoxes?: number;
        verification?: { requested?: string; applied?: string; checkedCells?: number; failedCells?: number };
      };
      error?: { code?: string; message?: string };
    } | null;
    addCheck('plan-batches-done', {
      ok:
        firstBatchOk &&
        !firstBatchStartedWriting &&
        planJob?.phase === 'done' &&
        planJob.stats?.blocksWritten === 15 &&
        (planJob.stats?.fillCalls ?? 0) >= 1 &&
        planJob.stats?.verification?.applied === 'full' &&
        planJob.stats?.verification?.checkedCells === 15 &&
        planJob.stats?.verification?.failedCells === 0,
      status: 200,
      body: { batches: compiledPlan.batches.length, job: planJob, uploadError: planUploadError },
    });
    const planInspect = await post('/mc/inspect', {
      dimension: 'overworld',
      min: [12, 10, 10],
      max: [16, 11, 14],
    });
    const planExpected = new Map<string, string>();
    for (let x = 0; x < 4; x++)
      for (let z = 0; z < 4; z++) {
        const name =
          x === 1 && z === 0
            ? 'minecraft:gold_block'
            : x === 0 && z === 0
              ? 'minecraft:air'
              : (x + z) % 2 === 0
                ? 'minecraft:stone'
                : 'minecraft:dirt';
        planExpected.set(`${planOrigin.x + x},${planOrigin.y},${planOrigin.z + z}`, name);
      }
    const planActual = new Map<string, string>();
    const planBlocks = (planInspect.body as { blocks?: { x: number; y: number; z: number; name: string }[] } | null)?.blocks;
    if (Array.isArray(planBlocks))
      for (const entry of planBlocks) planActual.set(`${entry.x},${entry.y},${entry.z}`, entry.name);
    const planMismatches: string[] = [];
    for (const [key, expectedName] of planExpected) {
      if (planActual.get(key) !== expectedName)
        planMismatches.push(`${key} expected=${expectedName} actual=${String(planActual.get(key))}`);
    }
    addCheck('plan-inspect-readback', {
      ok: planInspect.status === 200 && planActual.size === 16 && planMismatches.length === 0,
      status: planInspect.status,
      body: { blocks: planBlocks, mismatches: planMismatches.slice(0, 8) },
    });
    const planInstance = await get(`/mc/instances/${encodeURIComponent(planTaskId)}`);
    addCheck('instance-query', {
      ok:
        planInstance.status === 200 &&
        (planInstance.body as any)?.instance?.status === 'complete' &&
        (planInstance.body as any)?.instance?.recorded?.cells === 15 &&
        (planInstance.body as any)?.instance?.recorded?.confirmedCells === 15 &&
        (planInstance.body as any)?.instance?.snapshot?.state === 'complete' &&
        (planInstance.body as any)?.instance?.snapshot?.cells === 15,
      status: planInstance.status,
      body: planInstance.body,
    });
    const instanceList = await get('/mc/instances');
    addCheck('instance-list', {
      ok:
        instanceList.status === 200 &&
        Array.isArray((instanceList.body as any)?.instances) &&
        (instanceList.body as any).instances.some((entry: any) => entry.id === planTaskId),
      status: instanceList.status,
      body: instanceList.body,
    });
    const cliInstances = runCliJson(['instances']);
    addCheck('cli-instances', {
      ok:
        cliInstances.code === 0 &&
        Array.isArray(cliInstances.json?.instances) &&
        cliInstances.json.instances.some((entry: any) => entry.id === planTaskId),
      body: cliInstances.json ?? { stderr: cliInstances.stderr },
    });
    const cliInstance = runCliJson(['instance', planTaskId]);
    addCheck('cli-instance', {
      ok:
        cliInstance.code === 0 &&
        cliInstance.json?.instance?.id === planTaskId &&
        cliInstance.json?.instance?.status === 'complete',
      body: cliInstance.json ?? { stderr: cliInstance.stderr },
    });

    // M5.5-C: optional full snapshot + restore via CLI.
    const restoreOrigin = { x: 12, y: 12, z: 12 };
    const restoreExpected = new Map<string, string>([
      ['12,12,12', 'minecraft:gold_block'],
      ['13,12,12', 'minecraft:gold_block'],
      ['12,12,13', 'minecraft:gold_block'],
      ['13,12,13', 'minecraft:gold_block'],
    ]);
    await waitForBoxNames(
      [12, 12, 12],
      [14, 13, 14],
      restoreExpected,
      'fill 12 12 12 13 12 13 minecraft:gold_block',
    );
    const restoreWorld = new Structure();
    for (let x = 0; x < 2; x++)
      for (let z = 0; z < 2; z++) restoreWorld.set(x, 0, z, block('stone'));
    const restoreTaskId = `m55c-restore-${Date.now()}`;
    const restoreCompiled = compileBuildPlan(restoreWorld, {
      taskId: restoreTaskId,
      source: { id: 'm55c-restore-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [restoreOrigin.x, restoreOrigin.y, restoreOrigin.z],
      maxBatchBytes: 100000,
    });
    const restoreSubmit = await post('/mc/plans', { plan: restoreCompiled.plan, snapshot: true });
    let restoreUploadOk = restoreSubmit.status === 200;
    for (const batch of restoreCompiled.batches) {
      const r = await post(
        `/mc/plans/${encodeURIComponent(restoreTaskId)}/batches/${batch.index}`,
        batch,
      );
      if (r.status !== 200) restoreUploadOk = false;
    }
    const restoreJob = await waitJob(restoreTaskId);
    const restoreStoneExpected = new Map<string, string>([
      ['12,12,12', 'minecraft:stone'],
      ['13,12,12', 'minecraft:stone'],
      ['12,12,13', 'minecraft:stone'],
      ['13,12,13', 'minecraft:stone'],
    ]);
    const restoreStone = await waitForBoxNames([12, 12, 12], [14, 13, 14], restoreStoneExpected);
    const cliRestore = runCliJson(['restore', restoreTaskId]);
    const restoreOriginal = await waitForBoxNames([12, 12, 12], [14, 13, 14], restoreExpected);
    const restoredInstance = await get(`/mc/instances/${encodeURIComponent(restoreTaskId)}`);
    addCheck('instance-snapshot-restore', {
      ok:
        restoreUploadOk &&
        (restoreJob as any)?.phase === 'done' &&
        restoreStone.status === 200 &&
        [...restoreStoneExpected].every(([key, name]) => restoreStone.map.get(key) === name) &&
        cliRestore.code === 0 &&
        cliRestore.json?.operation?.phase === 'done' &&
        cliRestore.json?.operation?.result?.writtenCells === 4 &&
        restoreOriginal.status === 200 &&
        [...restoreExpected].every(([key, name]) => restoreOriginal.map.get(key) === name) &&
        (restoredInstance.body as any)?.instance?.status === 'restored',
      body: {
        job: restoreJob,
        cli: cliRestore.json ?? { stderr: cliRestore.stderr },
        instance: restoredInstance.body,
      },
    });

    // M5.5-C: default no-snapshot build, safe conflict rejection, explicit overwrite, CLI demolish.
    const safeOrigin = { x: 12, y: 14, z: 12 };
    const safeCells = [
      { key: '12,14,12', local: [0, 0, 0] as [number, number, number] },
      { key: '13,14,12', local: [1, 0, 0] as [number, number, number] },
      { key: '12,14,13', local: [0, 0, 1] as [number, number, number] },
    ];
    const sentinelKey = '13,14,13';
    const makeSafeWorld = (material = 'stone') => {
      const w = new Structure();
      for (const cell of safeCells) w.set(cell.local[0], 0, cell.local[2], block(material));
      return w;
    };
    await waitForBoxNames(
      [12, 14, 12],
      [14, 15, 14],
      new Map([[sentinelKey, 'minecraft:gold_block']]),
      'fill 13 14 13 13 14 13 minecraft:gold_block',
    );
    const safeTaskId = `m55c-safe-${Date.now()}`;
    const safeCompiled = compileBuildPlan(makeSafeWorld(), {
      taskId: safeTaskId,
      source: { id: 'm55c-safe-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [safeOrigin.x, safeOrigin.y, safeOrigin.z],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', safeCompiled.plan);
    let safeUploadOk = true;
    for (const batch of safeCompiled.batches) {
      const r = await post(`/mc/plans/${encodeURIComponent(safeTaskId)}/batches/${batch.index}`, batch);
      if (r.status !== 200) safeUploadOk = false;
    }
    const safeJob = await waitJob(safeTaskId);
    const noSnapshotRestore = await post(`/mc/instances/${encodeURIComponent(safeTaskId)}/restore`, {});
    addCheck('instance-no-snapshot-restore-refused', {
      ok:
        safeUploadOk &&
        (safeJob as any)?.phase === 'done' &&
        noSnapshotRestore.status === 400 &&
        (noSnapshotRestore.body as any)?.error?.code === 'INVALID',
      status: noSnapshotRestore.status,
      body: { job: safeJob, restore: noSnapshotRestore.body },
    });
    // Overlapping plan without confirmOverwrite is rejected before writing.
    const conflictTaskId = `m55c-conflict-${Date.now()}`;
    const conflictCompiled = compileBuildPlan(makeSafeWorld(), {
      taskId: conflictTaskId,
      source: { id: 'm55c-conflict-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [safeOrigin.x, safeOrigin.y, safeOrigin.z],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', conflictCompiled.plan);
    let conflictBatch: Awaited<ReturnType<typeof post>> | undefined;
    for (const batch of conflictCompiled.batches) {
      conflictBatch = await post(
        `/mc/plans/${encodeURIComponent(conflictTaskId)}/batches/${batch.index}`,
        batch,
      );
      if (conflictBatch.status !== 200) break;
    }
    const conflictJob = await waitJob(conflictTaskId);
    addCheck('instance-conflict-rejected', {
      ok:
        conflictBatch?.status === 409 &&
        (conflictBatch.body as any)?.error?.code === 'CONFLICT' &&
        (conflictJob as any)?.phase === 'failed' &&
        (conflictJob as any)?.error?.code === 'CONFLICT' &&
        (await get(`/mc/instances/${encodeURIComponent(safeTaskId)}`)).status === 200,
      status: conflictBatch?.status,
      body: { batch: conflictBatch?.body, job: conflictJob },
    });
    // Explicit confirmOverwrite + server overwrite permission replaces ownership.
    const overwriteTaskId = `m55c-overwrite-${Date.now()}`;
    const overwriteCompiled = compileBuildPlan(makeSafeWorld('dirt'), {
      taskId: overwriteTaskId,
      source: { id: 'm55c-overwrite-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [safeOrigin.x, safeOrigin.y, safeOrigin.z],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', { plan: overwriteCompiled.plan, confirmOverwrite: true });
    let overwriteUploadOk = true;
    for (const batch of overwriteCompiled.batches) {
      const r = await post(
        `/mc/plans/${encodeURIComponent(overwriteTaskId)}/batches/${batch.index}`,
        batch,
      );
      if (r.status !== 200) overwriteUploadOk = false;
    }
    const overwriteJob = await waitJob(overwriteTaskId);
    const oldSafeInstance = await get(`/mc/instances/${encodeURIComponent(safeTaskId)}`);
    addCheck('instance-overwrite-transfer', {
      ok:
        overwriteUploadOk &&
        (overwriteJob as any)?.phase === 'done' &&
        (oldSafeInstance.body as any)?.instance?.recorded?.cells === 0 &&
        (oldSafeInstance.body as any)?.instance?.stopReason?.code === 'OVERWRITTEN',
      body: { job: overwriteJob, old: oldSafeInstance.body },
    });
    const cliDemolish = runCliJson(['demolish', overwriteTaskId]);
    const overwriteAfter = await inspectBoxName([12, 14, 12], [14, 15, 14]);
    addCheck('instance-demolish-cli', {
      ok:
        cliDemolish.code === 0 &&
        cliDemolish.json?.operation?.phase === 'done' &&
        cliDemolish.json?.operation?.result?.writtenCells === 3 &&
        overwriteAfter.status === 200 &&
        safeCells.every((cell) => overwriteAfter.map.get(cell.key) === 'minecraft:air') &&
        overwriteAfter.map.get(sentinelKey) === 'minecraft:gold_block',
      body: { cli: cliDemolish.json ?? { stderr: cliDemolish.stderr }, blocks: overwriteAfter.body },
    });

    // Modified-cell conflict on HTTP demolish must skip and report, never erase the player change.
    const modifyOrigin = { x: 12, y: 16, z: 12 };
    const modifyTaskId = `m55c-modify-${Date.now()}`;
    const modifyCompiled = compileBuildPlan(makeSafeWorld(), {
      taskId: modifyTaskId,
      source: { id: 'm55c-modify-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [modifyOrigin.x, modifyOrigin.y, modifyOrigin.z],
      maxBatchBytes: 100000,
    });
    await waitForBoxNames(
      [12, 16, 12],
      [14, 17, 14],
      new Map([['13,16,13', 'minecraft:gold_block']]),
      'fill 13 16 13 13 16 13 minecraft:gold_block',
    );
    await post('/mc/plans', modifyCompiled.plan);
    let modifyUploadOk = true;
    for (const batch of modifyCompiled.batches) {
      const r = await post(`/mc/plans/${encodeURIComponent(modifyTaskId)}/batches/${batch.index}`, batch);
      if (r.status !== 200) modifyUploadOk = false;
    }
    const modifyJob = await waitJob(modifyTaskId);
    await send('setblock 12 16 12 minecraft:gold_block');
    await sleep(400);
    const modifyDemolish = await post(`/mc/instances/${encodeURIComponent(modifyTaskId)}/demolish`, {});
    const modifyOp = modifyDemolish.status === 200
      ? await waitOperation((modifyDemolish.body as any).id as string)
      : undefined;
    const modifyAfter = await inspectBoxName([12, 16, 12], [14, 17, 14]);
    addCheck('instance-demolish-conflict-skip', {
      ok:
        modifyUploadOk &&
        (modifyJob as any)?.phase === 'done' &&
        modifyDemolish.status === 200 &&
        (modifyOp as any)?.phase === 'done' &&
        (modifyOp as any)?.result?.skippedByReason?.modified === 1 &&
        (modifyOp as any)?.result?.writtenCells === 2 &&
        modifyAfter.status === 200 &&
        modifyAfter.map.get('12,16,12') === 'minecraft:gold_block' &&
        modifyAfter.map.get('13,16,12') === 'minecraft:air' &&
        modifyAfter.map.get('12,16,13') === 'minecraft:air' &&
        modifyAfter.map.get('13,16,13') === 'minecraft:gold_block',
      body: {
        job: modifyJob,
        demolish: modifyDemolish.body,
        operation: modifyOp,
        blocks: modifyAfter.body,
      },
    });

    // Same-material confirmOverwrite regression (separate from the different-material case above):
    // A owns 3 stone cells (1 pre-existing same + 2 newly added); B confirms overwrite with the
    // same stone. B must not steal/delete pre-existing cells, A must keep ownership of its added
    // cells, and player changes must be reported and preserved.
    const sameOrigin = { x: 12, y: 18, z: 12 };
    const sameSentinelKey = '13,18,13';
    await waitForBoxNames(
      [13, 18, 13],
      [14, 19, 14],
      new Map([[sameSentinelKey, 'minecraft:gold_block']]),
      'setblock 13 18 13 minecraft:gold_block',
    );
    await waitForBoxNames(
      [12, 18, 12],
      [13, 19, 13],
      new Map([['12,18,12', 'minecraft:stone']]),
      'setblock 12 18 12 minecraft:stone',
    );
    const makeSameWorld = () => {
      const w = new Structure();
      for (const cell of safeCells) w.set(cell.local[0], 0, cell.local[2], block('stone'));
      return w;
    };
    const sameTaskA = `m55c-same-a-${Date.now()}`;
    const sameCompiledA = compileBuildPlan(makeSameWorld(), {
      taskId: sameTaskA,
      source: { id: 'm55c-same-material-a' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [sameOrigin.x, sameOrigin.y, sameOrigin.z],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', sameCompiledA.plan);
    let sameUploadA = true;
    for (const batch of sameCompiledA.batches) {
      const r = await post(`/mc/plans/${encodeURIComponent(sameTaskA)}/batches/${batch.index}`, batch);
      if (r.status !== 200) sameUploadA = false;
    }
    const sameJobA = await waitJob(sameTaskA);
    const sameInstanceA = await get(`/mc/instances/${encodeURIComponent(sameTaskA)}`);
    const sameTaskB = `m55c-same-b-${Date.now()}`;
    const sameCompiledB = compileBuildPlan(makeSameWorld(), {
      taskId: sameTaskB,
      source: { id: 'm55c-same-material-b' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [sameOrigin.x, sameOrigin.y, sameOrigin.z],
      maxBatchBytes: 100000,
    });
    const sameSubmitB = await post('/mc/plans', {
      plan: sameCompiledB.plan,
      confirmOverwrite: true,
    });
    let sameUploadB = sameSubmitB.status === 200;
    for (const batch of sameCompiledB.batches) {
      const r = await post(`/mc/plans/${encodeURIComponent(sameTaskB)}/batches/${batch.index}`, batch);
      if (r.status !== 200) sameUploadB = false;
    }
    const sameJobB = await waitJob(sameTaskB);
    const sameInstanceAAfter = await get(`/mc/instances/${encodeURIComponent(sameTaskA)}`);
    const sameInstanceB = await get(`/mc/instances/${encodeURIComponent(sameTaskB)}`);
    const sameDemoBReply = await post(`/mc/instances/${encodeURIComponent(sameTaskB)}/demolish`, {});
    const sameDemoBOp =
      sameDemoBReply.status === 200
        ? await waitOperation((sameDemoBReply.body as any).id as string)
        : undefined;
    const sameAfterDemoB = await inspectBoxName([12, 18, 12], [14, 19, 14]);
    await waitForBoxNames(
      [12, 18, 13],
      [13, 19, 14],
      new Map([['12,18,13', 'minecraft:gold_block']]),
      'setblock 12 18 13 minecraft:gold_block',
    );
    const sameDemoAReply = await post(`/mc/instances/${encodeURIComponent(sameTaskA)}/demolish`, {});
    const sameDemoAOp =
      sameDemoAReply.status === 200
        ? await waitOperation((sameDemoAReply.body as any).id as string)
        : undefined;
    const sameAfterDemoA = await inspectBoxName([12, 18, 12], [14, 19, 14]);
    addCheck('instance-overwrite-same-material', {
      ok:
        sameUploadA &&
        (sameJobA as any)?.phase === 'done' &&
        (sameInstanceA.body as any)?.instance?.baseline?.sameCells === 1 &&
        (sameInstanceA.body as any)?.instance?.recorded?.cells === 3 &&
        sameUploadB &&
        (sameJobB as any)?.phase === 'done' &&
        (sameInstanceAAfter.body as any)?.instance?.recorded?.cells === 3 &&
        (sameInstanceB.body as any)?.instance?.baseline?.sameCells === 3 &&
        sameDemoBReply.status === 200 &&
        (sameDemoBOp as any)?.phase === 'done' &&
        (sameDemoBOp as any)?.result?.writtenCells === 0 &&
        (sameDemoBOp as any)?.result?.skippedByReason?.['preexisting-same'] === 3 &&
        sameAfterDemoB.status === 200 &&
        safeCells.every((cell) => {
          const worldX = sameOrigin.x + cell.local[0];
          const worldY = sameOrigin.y;
          const worldZ = sameOrigin.z + cell.local[2];
          return sameAfterDemoB.map.get(`${worldX},${worldY},${worldZ}`) === 'minecraft:stone';
        }) &&
        sameAfterDemoB.map.get(sameSentinelKey) === 'minecraft:gold_block' &&
        sameDemoAReply.status === 200 &&
        (sameDemoAOp as any)?.phase === 'done' &&
        (sameDemoAOp as any)?.result?.writtenCells === 1 &&
        (sameDemoAOp as any)?.result?.skippedByReason?.['preexisting-same'] === 1 &&
        (sameDemoAOp as any)?.result?.skippedByReason?.modified === 1 &&
        sameAfterDemoA.map.get('12,18,12') === 'minecraft:stone' &&
        sameAfterDemoA.map.get('13,18,12') === 'minecraft:air' &&
        sameAfterDemoA.map.get('12,18,13') === 'minecraft:gold_block' &&
        sameAfterDemoA.map.get(sameSentinelKey) === 'minecraft:gold_block',
      body: {
        jobA: sameJobA,
        instanceA: sameInstanceA.body,
        jobB: sameJobB,
        instanceAAfter: sameInstanceAAfter.body,
        instanceB: sameInstanceB.body,
        demoB: sameDemoBOp,
        blocksAfterDemoB: sameAfterDemoB.body,
        demoA: sameDemoAOp,
        blocksAfterDemoA: sameAfterDemoA.body,
      },
    });

    // Independent authorized clear: refused without confirm, CLI clears to air without touching instances.
    const clearBox = { min: [4, 10, 4] as [number, number, number], max: [7, 12, 7] as [number, number, number] };
    const clearWithoutConfirm = await post('/mc/clear', { box: clearBox });
    addCheck('instance-clear-refused-without-confirm', {
      ok:
        clearWithoutConfirm.status === 400 &&
        (clearWithoutConfirm.body as any)?.error?.code === 'INVALID',
      status: clearWithoutConfirm.status,
      body: clearWithoutConfirm.body,
    });
    const instancesBeforeClear = await get('/mc/instances');
    const cliClear = runCliJson([
      'clear',
      '--min',
      '4,10,4',
      '--max',
      '7,12,7',
      '--confirm',
    ]);
    const clearAfter = await inspectBoxName([4, 10, 4], [7, 12, 7]);
    const instancesAfterClear = await get('/mc/instances');
    addCheck('instance-clear-cli', {
      ok:
        cliClear.code === 0 &&
        cliClear.json?.operation?.phase === 'done' &&
        cliClear.json?.operation?.result?.writtenCells === 18 &&
        cliClear.json?.operation?.result?.mode === 'fast-chunked' &&
        cliClear.json?.operation?.result?.readCells === 0 &&
        cliClear.json?.operation?.result?.verifiedCells === 0 &&
        clearAfter.status === 200 &&
        clearAfter.map.size === 18 &&
        [...clearAfter.map.values()].every((name) => name === 'minecraft:air') &&
        JSON.stringify(instancesBeforeClear.body) === JSON.stringify(instancesAfterClear.body),
      body: {
        cli: cliClear.json ?? { stderr: cliClear.stderr },
        blocks: clearAfter.body,
      },
    });

    // Force-clear opt-in rejection paths + other-instance conflict protection.
    const hollowOrigin = [24, 20, 24] as const;
    const hollowWorld = new Structure();
    for (let x = 0; x < 5; x++)
      for (let z = 0; z < 5; z++)
        if (x === 0 || x === 4 || z === 0 || z === 4)
          hollowWorld.set(x, 0, z, block('stone'));
    const hollowTaskId = `m55c-force-hollow-${Date.now()}`;
    const hollowCompiled = compileBuildPlan(hollowWorld, {
      taskId: hollowTaskId,
      source: { id: 'm55c-force-hollow' },
      declaredBounds: { min: [0, 0, 0], max: [5, 1, 5] },
      origin: [hollowOrigin[0], hollowOrigin[1], hollowOrigin[2]],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', { plan: hollowCompiled.plan });
    for (const batch of hollowCompiled.batches)
      await post(`/mc/plans/${encodeURIComponent(hollowTaskId)}/batches/${batch.index}`, batch);
    const hollowJob = await waitJob(hollowTaskId);
    const centerTaskId = `m55c-force-center-${Date.now()}`;
    const centerWorld = new Structure();
    centerWorld.set(0, 0, 0, block('dirt'));
    const centerCompiled = compileBuildPlan(centerWorld, {
      taskId: centerTaskId,
      source: { id: 'm55c-force-center' },
      declaredBounds: { min: [0, 0, 0], max: [1, 1, 1] },
      origin: [hollowOrigin[0] + 2, hollowOrigin[1], hollowOrigin[2] + 2],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', { plan: centerCompiled.plan });
    for (const batch of centerCompiled.batches)
      await post(`/mc/plans/${encodeURIComponent(centerTaskId)}/batches/${batch.index}`, batch);
    const centerJob = await waitJob(centerTaskId);
    await waitForBoxNames(
      [hollowOrigin[0] + 2, hollowOrigin[1], hollowOrigin[2] + 2],
      [hollowOrigin[0] + 3, hollowOrigin[1] + 1, hollowOrigin[2] + 3],
      new Map([[`${hollowOrigin[0] + 2},${hollowOrigin[1]},${hollowOrigin[2] + 2}`, 'minecraft:dirt']]),
    );
    const forceMissingConfirm = await post(`/mc/instances/${encodeURIComponent(hollowTaskId)}/demolish`, {
      forceClear: true,
    });
    const forceWithReplacement = await post(`/mc/instances/${encodeURIComponent(hollowTaskId)}/demolish`, {
      forceClear: true,
      confirm: true,
      replacement: { name: 'minecraft:air', states: {} },
    });
    const forceConflict = await post(`/mc/instances/${encodeURIComponent(hollowTaskId)}/demolish`, {
      forceClear: true,
      confirm: true,
    });
    const clearConflict = await post('/mc/clear', {
      box: {
        min: [hollowOrigin[0], hollowOrigin[1], hollowOrigin[2]],
        max: [hollowOrigin[0] + 5, hollowOrigin[1] + 1, hollowOrigin[2] + 5],
      },
      confirm: true,
    });
    const hollowAfterReject = await get(`/mc/instances/${encodeURIComponent(hollowTaskId)}`);
    const centerAfterReject = await inspectBoxName(
      [hollowOrigin[0] + 2, hollowOrigin[1], hollowOrigin[2] + 2],
      [hollowOrigin[0] + 3, hollowOrigin[1] + 1, hollowOrigin[2] + 3],
    );
    addCheck('instance-force-clear-rejections', {
      ok:
        (hollowJob as any)?.phase === 'done' &&
        (centerJob as any)?.phase === 'done' &&
        forceMissingConfirm.status === 400 &&
        (forceMissingConfirm.body as any)?.error?.code === 'INVALID' &&
        forceWithReplacement.status === 400 &&
        (forceWithReplacement.body as any)?.error?.code === 'INVALID' &&
        forceConflict.status === 409 &&
        (forceConflict.body as any)?.error?.code === 'CONFLICT' &&
        clearConflict.status === 409 &&
        (clearConflict.body as any)?.error?.code === 'CONFLICT' &&
        (hollowAfterReject.body as any)?.instance?.status === 'complete' &&
        centerAfterReject.map.get(`${hollowOrigin[0] + 2},${hollowOrigin[1]},${hollowOrigin[2] + 2}`) ===
          'minecraft:dirt',
      status: forceConflict.status,
      body: {
        forceMissingConfirm: { status: forceMissingConfirm.status, body: forceMissingConfirm.body },
        forceWithReplacement: { status: forceWithReplacement.status, body: forceWithReplacement.body },
        forceConflict: { status: forceConflict.status, body: forceConflict.body },
        clearConflict: { status: clearConflict.status, body: clearConflict.body },
        hollowInstance: hollowAfterReject.body,
        centerBlock: centerAfterReject.body,
      },
    });
    const planReplay = await post('/mc/plans', { plan: compiledPlan.plan, snapshot: true });
    addCheck('plan-replay-idempotent', {
      ok:
        planReplay.status === 200 &&
        (planReplay.body as { phase?: unknown } | null)?.phase === 'done',
      status: planReplay.status,
      body: planReplay.body,
    });
    // Real policy rejection in the game host: sand palette is rejected before writing.
    const sandTaskId = `m55b-policy-${Date.now()}`;
    const sandWorld = new Structure();
    sandWorld.set(0, 0, 0, block('sand'));
    const sandPlan = compileBuildPlan(sandWorld, {
      taskId: sandTaskId,
      source: { id: 'm5-policy-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [1, 1, 1] },
      origin: [24, 10, 24],
    });
    const sandSubmit = await post('/mc/plans', sandPlan.plan);
    const sandBatch = await post(
      `/mc/plans/${encodeURIComponent(sandTaskId)}/batches/0`,
      sandPlan.batches[0],
    );
    let sandJobBody: unknown = undefined;
    {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const jobRes = await get(`/mc/jobs/${encodeURIComponent(sandTaskId)}`);
        if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
          sandJobBody = jobRes.body;
          break;
        }
        await sleep(100);
      }
    }
    const sandJob = sandJobBody as { phase?: string; error?: { code?: string } } | null;
    addCheck('plan-policy-rejected', {
      ok:
        sandSubmit.status === 200 &&
        sandBatch.status === 403 &&
        (sandBatch.body as { error?: { code?: string } } | null)?.error?.code === 'FORBIDDEN' &&
        sandJob?.phase === 'failed' &&
        sandJob.error?.code === 'FORBIDDEN',
      status: sandBatch.status,
      body: { submit: sandSubmit.body, batch: sandBatch.body, job: sandJob },
    });

    // Remote plan with snapshot and no console ticking area: proves Addon chunk lease
    // covers async snapshot + startPlacement and is released after terminal.
    const remotePlanBox = { min: [-2036, 30, -2036] as [number, number, number], max: [-2034, 31, -2034] as [number, number, number] };
    const inspectRemotePlan = () =>
      post('/mc/inspect', { dimension: 'overworld', min: remotePlanBox.min, max: remotePlanBox.max });
    const remotePlanCold = await inspectRemotePlan();
    const remotePlanTaskId = `m55c-remote-plan-${Date.now()}`;
    const remotePlanWorld = new Structure();
    for (let x = 0; x < 2; x++)
      for (let z = 0; z < 2; z++) remotePlanWorld.set(x, 0, z, block((x + z) % 2 === 0 ? 'stone' : 'dirt'));
    const remotePlanCompiled = compileBuildPlan(remotePlanWorld, {
      taskId: remotePlanTaskId,
      source: { id: 'm55c-remote-plan-fixture' },
      declaredBounds: { min: [0, 0, 0], max: [2, 1, 2] },
      origin: [remotePlanBox.min[0], remotePlanBox.min[1], remotePlanBox.min[2]],
      maxBatchBytes: 100000,
    });
    await post('/mc/plans', { plan: remotePlanCompiled.plan, snapshot: true });
    let remotePlanUploadOk = true;
    for (const batch of remotePlanCompiled.batches) {
      const r = await post(
        `/mc/plans/${encodeURIComponent(remotePlanTaskId)}/batches/${batch.index}`,
        batch,
      );
      if (r.status !== 200) remotePlanUploadOk = false;
    }
    const remotePlanJob = await waitJob(remotePlanTaskId);
    const remotePlanInstance = await get(`/mc/instances/${encodeURIComponent(remotePlanTaskId)}`);
    let remotePlanReleased = false;
    const releaseDeadline = Date.now() + 8_000;
    while (Date.now() < releaseDeadline) {
      const probe = await inspectRemotePlan();
      if ((probe.body as any)?.error?.code === 'UNLOADED') {
        remotePlanReleased = true;
        break;
      }
      await sleep(200);
    }
    addCheck('remote-plan-auto-load-snapshot', {
      ok:
        (remotePlanCold.body as any)?.error?.code === 'UNLOADED' &&
        remotePlanUploadOk &&
        (remotePlanJob as any)?.phase === 'done' &&
        (remotePlanJob as any)?.stats?.blocksWritten === 4 &&
        (remotePlanInstance.body as any)?.instance?.status === 'complete' &&
        (remotePlanInstance.body as any)?.instance?.recorded?.confirmedCells === 4 &&
        (remotePlanInstance.body as any)?.instance?.snapshot?.state === 'complete' &&
        remotePlanReleased,
      status: 200,
      body: {
        cold: remotePlanCold.body,
        job: remotePlanJob,
        instance: remotePlanInstance.body,
        released: remotePlanReleased,
      },
    });

    // Separate from the console-loaded fixture. Offset X by eight blocks: 5 × 4 chunks.
    const inspectRemote = () => post('/mc/inspect', {
      dimension: 'overworld', min: [-2040, 10, -2048], max: [-2039, 11, -2047],
    });
    const cold = await inspectRemote();
    addCheck('remote-initially-unloaded', {
      ok: (cold.body as { error?: { code?: string } })?.error?.code === 'UNLOADED',
      status: cold.status, body: cold.body,
    });
    const remoteId = `m5-remote-${Date.now()}`;
    const footprint = { min: [0, 0, 0], max: [57, 4, 57] };
    const remoteStart = Date.now();
    let remote = await post('/mc/build', {
      id: remoteId, dimension: 'overworld', origin: { x: -2040, y: 10, z: -2048 },
      program: JSON.stringify({
        version: 1, id: 'm5-remote', bounds: footprint,
        body: [{ op: 'fill', ...footprint, block: 'minecraft:stone' }],
      }),
    });
    while (remote.status === 200 && !jobTerminal(remote.body) && Date.now() - remoteStart < config.scriptTimeoutMs) {
      await sleep(250);
      remote = await get(`/mc/jobs/${remoteId}`);
    }
    const placed = remote.body as { phase?: string; stats?: {
      blocksWritten: number; mergedBoxes: number; fillCalls: number;
      verification?: { applied: string; checkedCells: number; failedCells: number };
    } } | null;
    const verification = placed?.stats?.verification;
    const volume = 57 * 4 * 57;
    addCheck('remote-auto-load', {
      ok: remote.status === 200 && placed?.phase === 'done' && placed.stats?.blocksWritten === volume &&
        placed.stats.mergedBoxes === 20 && placed.stats.fillCalls < 1140 &&
        verification?.failedCells === 0 && (config.autoVerification
          ? verification.applied === 'sample' && verification.checkedCells > 0 && verification.checkedCells < volume
          : verification.applied === 'full' && verification.checkedCells === volume),
      status: remote.status, body: { job: placed, elapsedMs: Date.now() - remoteStart },
    });

    const cancelId = `m5-cancel-${Date.now()}`;
    const cancelRequestBody = {
      id: cancelId,
      program: buildCancelProgramJSON(),
      origin: { x: -24, y: 20, z: -24 },
      dimension: 'overworld',
      params: {},
    };
    const cancelSubmit = await post('/mc/build', cancelRequestBody);
    addCheck('cancel-submit', {
      ok:
        cancelSubmit.status === 200 &&
        (cancelSubmit.body as { id?: unknown } | null)?.id === cancelId,
      status: cancelSubmit.status,
      body: cancelSubmit.body,
      error:
        cancelSubmit.status === 200 &&
        (cancelSubmit.body as { id?: unknown } | null)?.id === cancelId
          ? undefined
          : 'cancel job submit failed',
    });
    const cancelReplay = await post('/mc/build', cancelRequestBody);
    addCheck('cancel-replay-same-id', {
      ok:
        cancelReplay.status === 200 &&
        (cancelReplay.body as { id?: unknown } | null)?.id === cancelId,
      status: cancelReplay.status,
      body: cancelReplay.body,
      error:
        cancelReplay.status === 200 &&
        (cancelReplay.body as { id?: unknown } | null)?.id === cancelId
          ? undefined
          : 'active build replay was not idempotent',
    });
    const cancelRes = await del(`/mc/jobs/${encodeURIComponent(cancelId)}`);
    let cancelBody: unknown = cancelRes.body;
    if (cancelRes.status === 200) {
      const deadline = Date.now() + config.scriptTimeoutMs;
      while (Date.now() < deadline) {
        const jobRes = await get(`/mc/jobs/${encodeURIComponent(cancelId)}`);
        if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
          cancelBody = jobRes.body;
          break;
        }
        await sleep(100);
      }
    }
    addCheck('cancel-terminal', {
      ok:
        cancelRes.status === 200 &&
        Boolean(cancelBody) &&
        typeof cancelBody === 'object' &&
        (cancelBody as { id?: unknown }).id === cancelId &&
        (cancelBody as { phase?: unknown }).phase === 'cancelled',
      status: cancelRes.status,
      body: cancelBody,
      error:
        cancelRes.status === 200 &&
        Boolean(cancelBody) &&
        typeof cancelBody === 'object' &&
        (cancelBody as { id?: unknown }).id === cancelId &&
        (cancelBody as { phase?: unknown }).phase === 'cancelled'
          ? undefined
          : 'DELETE /mc/jobs/:id did not reach cancelled terminal state',
    });
    // Reconnect: stop the CLI, start a fresh CLI process on the same port, and
    // wait for the BDS addon to reconnect to it.
    const stoppedCli = await cli.stop(15_000);
    addCheck('cli-stop-for-reconnect', {
      ok: stoppedCli,
      error: stoppedCli ? undefined : 'CLI did not exit on SIGTERM',
    });
    await sleep(700);
    cli = startCli(config, token);
    const reconnected = await waitForCliReady(Math.min(config.scriptTimeoutMs, 60_000));
    addCheck('reconnect', {
      ok: reconnected,
      error: reconnected ? undefined : 'BDS addon did not reconnect to restarted CLI',
    });
    if (reconnected) {
      const released = await inspectRemote();
      addCheck('remote-unloaded-after-build', {
        ok: (released.body as { error?: { code?: string } })?.error?.code === 'UNLOADED',
        status: released.status, body: released.body,
      });
      const afterReconnect = await get('/mc/players');
      addCheck('after-reconnect-http', {
        ok: afterReconnect.status === 200,
        status: afterReconnect.status,
        body: afterReconnect.body,
        error: afterReconnect.status === 200 ? undefined : 'HTTP after reconnect failed',
      });
      const postReconnectId = `m5-post-reconnect-${Date.now()}`;
      const postReconnectBuild = await post('/mc/build', {
        id: postReconnectId,
        program: buildTestProgramJSON(),
        origin: { x: 8, y: 10, z: 4 },
        dimension: 'overworld',
        params: {},
      });
      addCheck('after-reconnect-build', {
        ok:
          postReconnectBuild.status === 200 &&
          (postReconnectBuild.body as { id?: unknown } | null)?.id === postReconnectId,
        status: postReconnectBuild.status,
        body: postReconnectBuild.body,
        error:
          postReconnectBuild.status === 200 &&
          (postReconnectBuild.body as { id?: unknown } | null)?.id === postReconnectId
            ? undefined
            : 'build after reconnect failed',
      });
      let reconnectTerminal: unknown = postReconnectBuild.body;
      if (postReconnectBuild.status === 200) {
        const deadline = Date.now() + config.scriptTimeoutMs;
        while (Date.now() < deadline) {
          const jobRes = await get(`/mc/jobs/${encodeURIComponent(postReconnectId)}`);
          if (jobRes.status === 200 && jobTerminal(jobRes.body)) {
            reconnectTerminal = jobRes.body;
            break;
          }
          await sleep(200);
        }
      }
      addCheck('after-reconnect-build-done', {
        ok:
          Boolean(reconnectTerminal) &&
          typeof reconnectTerminal === 'object' &&
          (reconnectTerminal as { id?: unknown }).id === postReconnectId &&
          (reconnectTerminal as { phase?: unknown }).phase === 'done',
        status: 200,
        body: reconnectTerminal,
        error:
          Boolean(reconnectTerminal) &&
          typeof reconnectTerminal === 'object' &&
          (reconnectTerminal as { id?: unknown }).id === postReconnectId &&
          (reconnectTerminal as { phase?: unknown }).phase === 'done'
            ? undefined
            : 'build after reconnect did not reach done',
      });
    }
    const inspectSingle = (x: number, y: number, z: number) =>
      post('/mc/inspect', {
        dimension: 'overworld',
        min: [x, y, z],
        max: [x + 1, y + 1, z + 1],
      });
    const waitForName = async (
      x: number,
      y: number,
      z: number,
      name: string,
      seedCommand?: string,
      timeoutMs = 6000,
    ): Promise<boolean> => {
      const deadlineAt = Date.now() + timeoutMs;
      if (seedCommand) await send(seedCommand);
      while (Date.now() < deadlineAt) {
        const res = await inspectSingle(x, y, z);
        const block = (res.body as { blocks?: { name?: string }[] } | null)?.blocks?.[0];
        if (res.status === 200 && normalizeBlockName(block?.name) === name) return true;
        await sleep(150);
      }
      return false;
    };
    const addAreaForBox = async (
      name: string,
      box: { min: [number, number, number]; max: [number, number, number] },
    ): Promise<boolean> => {
      await send(
        `tickingarea add ${box.min[0]} ${box.min[1]} ${box.min[2]} ${box.max[0] - 1} ${box.max[1] - 1} ${box.max[2] - 1} ${name}`,
      );
      const cx = Math.floor((box.min[0] + box.max[0]) / 2);
      const cy = Math.max(box.min[1], Math.floor((box.min[1] + box.max[1]) / 2));
      const cz = Math.floor((box.min[2] + box.max[2]) / 2);
      const deadlineAt = Date.now() + 10_000;
      while (Date.now() < deadlineAt) {
        const res = await inspectSingle(cx, cy, cz);
        if (res.status === 200) return true;
        await sleep(150);
      }
      return false;
    };
    const removeAreaAndWaitUnloaded = async (
      name: string,
      x: number,
      y: number,
      z: number,
      timeoutMs = 8_000,
    ): Promise<boolean> => {
      await send(`tickingarea remove ${name}`);
      const deadlineAt = Date.now() + timeoutMs;
      while (Date.now() < deadlineAt) {
        const res = await inspectSingle(x, y, z);
        if ((res.body as { error?: { code?: string } } | null)?.error?.code === 'UNLOADED')
          return true;
        await sleep(200);
      }
      return false;
    };
    const inspectRegion = async (
      min: [number, number, number],
      max: [number, number, number],
      visit: (block: { x: number; y: number; z: number; name: string }) => void,
      concurrency = 8,
    ): Promise<{ requests: number; cells: number; elapsedMs: number }> => {
      const startedAt = performance.now();
      const boxes: Array<{ min: [number, number, number]; max: [number, number, number] }> = [];
      const spanX = max[0] - min[0];
      const spanZ = max[2] - min[2];
      const xStep = Math.min(32, Math.max(1, spanX));
      const zStep = Math.max(1, Math.min(16, Math.floor(512 / xStep)));
      for (let y = min[1]; y < max[1]; y++) {
        for (let x = min[0]; x < max[0]; x += xStep) {
          for (let z = min[2]; z < max[2]; z += zStep) {
            boxes.push({
              min: [x, y, z],
              max: [Math.min(max[0], x + xStep), y + 1, Math.min(max[2], z + zStep)],
            });
          }
        }
      }
      void spanZ;
      let nextIndex = 0;
      let requests = 0;
      let cells = 0;
      const workers = Array.from({ length: Math.min(concurrency, boxes.length) }, async () => {
        for (;;) {
          const index = nextIndex++;
          if (index >= boxes.length) return;
          const box = boxes[index]!;
          let res = await post('/mc/inspect', {
            dimension: 'overworld',
            min: box.min,
            max: box.max,
          });
          for (
            let attempt = 0;
            attempt < 40 &&
            res.status === 503 &&
            (res.body as { error?: { code?: string } } | null)?.error?.code === 'UNLOADED';
            attempt++
          ) {
            await sleep(150);
            res = await post('/mc/inspect', {
              dimension: 'overworld',
              min: box.min,
              max: box.max,
            });
          }
          if (res.status !== 200)
            throw new Error(
              `batch inspect failed at ${box.min.join(',')}..${box.max.join(',')}: ${res.status} ${JSON.stringify(res.body)}`,
            );
          const blocks = (res.body as { blocks?: unknown } | null)?.blocks;
          if (!Array.isArray(blocks)) throw new Error('batch inspect returned no blocks');
          requests++;
          cells += blocks.length;
          for (const raw of blocks) {
            if (!raw || typeof raw !== 'object') continue;
            const b = raw as { x?: unknown; y?: unknown; z?: unknown; name?: unknown };
            if (
              typeof b.x === 'number' &&
              typeof b.y === 'number' &&
              typeof b.z === 'number' &&
              typeof b.name === 'string'
            ) {
              visit({ x: b.x, y: b.y, z: b.z, name: normalizeBlockName(b.name) });
            }
          }
        }
      });
      await Promise.all(workers);
      return { requests, cells, elapsedMs: performance.now() - startedAt };
    };

    if (config.large === true) {
      const largeTaskId = `m55c-castle-load-syn-${Date.now()}`;
      const castle = createSyntheticCastleLoad(largeTaskId);
      const compileMs = performance.now();
      const castleBox = {
        min: [castle.origin[0], castle.origin[1], castle.origin[2]] as [number, number, number],
        max: [
          castle.origin[0] + castle.bounds.max[0],
          castle.origin[1] + castle.bounds.max[1],
          castle.origin[2] + castle.bounds.max[2],
        ] as [number, number, number],
      };
      const centerPoint: [number, number, number] = [
        Math.floor((castleBox.min[0] + castleBox.max[0]) / 2),
        Math.floor((castleBox.min[1] + castleBox.max[1]) / 2),
        Math.floor((castleBox.min[2] + castleBox.max[2]) / 2),
      ];
      const planExpected = new Map<string, string>();
      for (const cell of castle.cells)
        planExpected.set(
          `${castle.origin[0] + cell.x},${castle.origin[1] + cell.y},${castle.origin[2] + cell.z}`,
          cell.material,
        );
      const preexistingKeys = new Set(
        castle.preexistingSame.map(
          (cell) => `${castle.origin[0] + cell.x},${castle.origin[1] + cell.y},${castle.origin[2] + cell.z}`,
        ),
      );
      const modifiedWorld = {
        x: castle.origin[0] + castle.modifiedCell.x,
        y: castle.origin[1] + castle.modifiedCell.y,
        z: castle.origin[2] + castle.modifiedCell.z,
      };
      const modifiedKey = `${modifiedWorld.x},${modifiedWorld.y},${modifiedWorld.z}`;
      const voidSentinelKeys = new Set(
        castle.voidSentinels.map(
          (cell) => `${castle.origin[0] + cell.x},${castle.origin[1] + cell.y},${castle.origin[2] + cell.z}`,
        ),
      );
      const compileElapsedMs = performance.now() - compileMs;
      // Seed pre-existing same-state blocks and VOID sentinels while chunks are manually loaded,
      // then remove that temporary area so construction must auto-load chunks itself.
      const seededReady = await addAreaForBox('m55seed', castleBox);
      let seededOk = seededReady;
      if (seededOk) {
        for (const cell of castle.preexistingSame) {
          const wx = castle.origin[0] + cell.x;
          const wy = castle.origin[1] + cell.y;
          const wz = castle.origin[2] + cell.z;
          seededOk =
            (await waitForName(
              wx,
              wy,
              wz,
              'minecraft:stone',
              `setblock ${wx} ${wy} ${wz} minecraft:stone`,
            )) && seededOk;
        }
        for (const cell of castle.voidSentinels) {
          const wx = castle.origin[0] + cell.x;
          const wy = castle.origin[1] + cell.y;
          const wz = castle.origin[2] + cell.z;
          seededOk =
            (await waitForName(wx, wy, wz, 'minecraft:gold_block', `setblock ${wx} ${wy} ${wz} minecraft:gold_block`)) &&
            seededOk;
        }
      }
      const unloadedBeforeBuild = await removeAreaAndWaitUnloaded(
        'm55seed',
        centerPoint[0],
        centerPoint[1],
        centerPoint[2],
      );
      const largeStartAt = performance.now();
      const largeSubmit = await post('/mc/plans', { plan: castle.plan });
      let largeUploadOk = largeSubmit.status === 200;
      let largeBatchCount = 0;
      for (const batch of castle.batches) {
        const res = await post(
          `/mc/plans/${encodeURIComponent(largeTaskId)}/batches/${batch.index}`,
          batch,
        );
        largeBatchCount++;
        if (res.status !== 200) largeUploadOk = false;
      }
      const uploadElapsedMs = performance.now() - largeStartAt;
      const largeJob = await waitJob(largeTaskId);
      const jobElapsedMs = performance.now() - largeStartAt;
      const largeInstanceRes = await get(`/mc/instances/${encodeURIComponent(largeTaskId)}`);
      const largeInstance = (largeInstanceRes.body as { instance?: any } | null)?.instance;
      const releasedAfterBuild = await (async () => {
        const deadlineAt = Date.now() + 8_000;
        while (Date.now() < deadlineAt) {
          const probe = await inspectSingle(centerPoint[0], centerPoint[1], centerPoint[2]);
          if ((probe.body as { error?: { code?: string } } | null)?.error?.code === 'UNLOADED')
            return true;
          await sleep(200);
        }
        return false;
      })();
      addCheck('large-castle-build', {
        ok:
          seededOk &&
          unloadedBeforeBuild &&
          largeUploadOk &&
          largeBatchCount === castle.batches.length &&
          castle.batches.length > 1 &&
          (largeJob as any)?.phase === 'done' &&
          (largeJob as any)?.stats?.blocksWritten === 15009 &&
          (largeJob as any)?.stats?.verification?.requested === 'full' &&
          (largeJob as any)?.stats?.verification?.applied === 'full' &&
          (largeJob as any)?.stats?.verification?.checkedCells === 15009 &&
          (largeJob as any)?.stats?.verification?.failedCells === 0 &&
          largeInstance?.status === 'complete' &&
          largeInstance?.recorded?.cells === 15009 &&
          largeInstance?.recorded?.confirmedCells === 15009 &&
          Array.isArray(largeInstance?.batches) &&
          largeInstance.batches.length === 0 &&
          largeInstance?.baseline?.state === 'complete' &&
          largeInstance?.baseline?.sameCells === castle.preexistingSame.length &&
          largeInstance?.snapshot?.state === 'none' &&
          releasedAfterBuild &&
          (largeInstance?.storage?.totalBytes ?? Number.POSITIVE_INFINITY) <= 1_000_000,
        status: largeInstanceRes.status,
        body: {
          synthetic: castle.synthetic,
          description: castle.description,
          batches: castle.batches.length,
          uploadElapsedMs,
          compileElapsedMs,
          jobElapsedMs,
          job: largeJob,
          instance: largeInstance,
          seededOk,
          unloadedBeforeBuild,
          releasedAfterBuild,
        },
      });

      const readbackReady = await addAreaForBox('m55large', castleBox);
      let buildMatched = 0;
      let buildMismatched = 0;
      let sentinelMatchedBuild = 0;
      const buildMismatchSamples: string[] = [];
      let buildInspectStats: Awaited<ReturnType<typeof inspectRegion>> | undefined;
      if (readbackReady) {
        buildInspectStats = await inspectRegion(castleBox.min, castleBox.max, (blk) => {
          const key = `${blk.x},${blk.y},${blk.z}`;
          const expectedName = planExpected.get(key);
          if (expectedName !== undefined) {
            if (blk.name === expectedName) buildMatched++;
            else {
              buildMismatched++;
              if (buildMismatchSamples.length < 8)
                buildMismatchSamples.push(`${key} expected=${expectedName} actual=${blk.name}`);
            }
          }
          if (voidSentinelKeys.has(key)) {
            if (blk.name === 'minecraft:gold_block') sentinelMatchedBuild++;
            else {
              buildMismatched++;
              if (buildMismatchSamples.length < 8)
                buildMismatchSamples.push(`${key} sentinel expected=gold_block actual=${blk.name}`);
            }
          }
        });
      }
      addCheck('large-castle-build-readback', {
        ok:
          readbackReady &&
          buildMatched === 15009 &&
          buildMismatched === 0 &&
          sentinelMatchedBuild === castle.voidSentinels.length,
        body: {
          synthetic: castle.synthetic,
          matched: buildMatched,
          mismatched: buildMismatched,
          mismatchSamples: buildMismatchSamples,
          sentinelMatched: sentinelMatchedBuild,
          inspect: buildInspectStats,
        },
      });
      // Simulate a player modification before reload.
      const modifiedOk = await waitForName(
        modifiedWorld.x,
        modifiedWorld.y,
        modifiedWorld.z,
        'minecraft:gold_block',
        `setblock ${modifiedWorld.x} ${modifiedWorld.y} ${modifiedWorld.z} minecraft:gold_block`,
      );
      const releasedBeforeReload = await removeAreaAndWaitUnloaded(
        'm55large',
        centerPoint[0],
        centerPoint[1],
        centerPoint[2],
      );
      // Reload BDS on the same temporary world and verify persisted instance state.
      const reloadStartAt = performance.now();
      const oldBds = bds;
      const oldBdsStopped = await oldBds.stopGracefully(config.stopTimeoutMs);
      bdsLogs.push(oldBds.getLog());
      bds = spawnBds(config);
      const restarted = await bds.waitStarted(config.startupTimeoutMs);
      const reconnectedAfterReload = restarted
        ? await waitForCliReady(Math.min(config.scriptTimeoutMs, 60_000))
        : false;
      const reloadElapsedMs = performance.now() - reloadStartAt;
      let reloadInstance: any = undefined;
      let reloadInstanceStatus = 0;
      if (reconnectedAfterReload) {
        const res = await get(`/mc/instances/${encodeURIComponent(largeTaskId)}`);
        reloadInstanceStatus = res.status;
        reloadInstance = (res.body as { instance?: any } | null)?.instance;
      }
      const restoreNoSnapshotAfterReload = reconnectedAfterReload
        ? await post(`/mc/instances/${encodeURIComponent(largeTaskId)}/restore`, {})
        : undefined;
      const demolishStartAt = performance.now();
      const demolishRes = reconnectedAfterReload
        ? await post(`/mc/instances/${encodeURIComponent(largeTaskId)}/demolish`, {})
        : undefined;
      const demolishOp =
        demolishRes?.status === 200
          ? await waitOperation((demolishRes.body as any).id as string)
          : undefined;
      const demolishElapsedMs = performance.now() - demolishStartAt;
      const expectedCleared = 15009 - castle.preexistingSame.length - 1;
      addCheck('large-castle-reload-demolish', {
        ok:
          modifiedOk &&
          releasedBeforeReload &&
          oldBdsStopped &&
          restarted &&
          reconnectedAfterReload &&
          reloadInstanceStatus === 200 &&
          reloadInstance?.status === 'complete' &&
          reloadInstance?.recorded?.cells === 15009 &&
          reloadInstance?.recorded?.confirmedCells === 15009 &&
          Array.isArray(reloadInstance?.batches) &&
          reloadInstance.batches.length === 0 &&
          reloadInstance?.baseline?.state === 'complete' &&
          reloadInstance?.baseline?.sameCells === castle.preexistingSame.length &&
          restoreNoSnapshotAfterReload?.status === 400 &&
          (restoreNoSnapshotAfterReload?.body as any)?.error?.code === 'INVALID' &&
          demolishRes?.status === 200 &&
          (demolishOp as any)?.phase === 'done' &&
          (demolishOp as any)?.result?.writtenCells === expectedCleared &&
          (demolishOp as any)?.result?.skippedByReason?.['preexisting-same'] ===
            castle.preexistingSame.length &&
          (demolishOp as any)?.result?.skippedByReason?.modified === 1 &&
          (demolishOp as any)?.result?.remainingCells === 0,
        status: demolishRes?.status,
        body: {
          synthetic: castle.synthetic,
          reloadElapsedMs,
          modifiedOk,
          releasedBeforeReload,
          oldBdsStopped,
          restarted,
          reconnectedAfterReload,
          reloadInstance,
          restoreRefused: restoreNoSnapshotAfterReload?.body,
          demolishElapsedMs,
          demolishOperation: demolishOp,
          expectedCleared,
        },
      });
      const verifyReady = await addAreaForBox('m55verify', castleBox);
      let demolishedMatched = 0;
      let demolishedMismatched = 0;
      let sentinelMatchedDemolish = 0;
      const demolishMismatchSamples: string[] = [];
      let demolishInspectStats: Awaited<ReturnType<typeof inspectRegion>> | undefined;
      if (verifyReady) {
        demolishInspectStats = await inspectRegion(castleBox.min, castleBox.max, (blk) => {
          const key = `${blk.x},${blk.y},${blk.z}`;
          const original = planExpected.get(key);
          let expectedAfter: string | undefined;
          if (original !== undefined) {
            expectedAfter = preexistingKeys.has(key)
              ? original
              : key === modifiedKey
                ? 'minecraft:gold_block'
                : 'minecraft:air';
          } else if (voidSentinelKeys.has(key)) {
            expectedAfter = 'minecraft:gold_block';
          }
          if (expectedAfter === undefined) return;
          if (blk.name === expectedAfter) {
            if (voidSentinelKeys.has(key)) sentinelMatchedDemolish++;
            else demolishedMatched++;
          } else {
            demolishedMismatched++;
            if (demolishMismatchSamples.length < 8)
              demolishMismatchSamples.push(`${key} expected=${expectedAfter} actual=${blk.name}`);
          }
        });
      }
      const releasedAfterDemolish = await removeAreaAndWaitUnloaded(
        'm55verify',
        centerPoint[0],
        centerPoint[1],
        centerPoint[2],
      );
      addCheck('large-castle-demolish-readback', {
        ok:
          verifyReady &&
          demolishedMatched === 15009 &&
          demolishedMismatched === 0 &&
          sentinelMatchedDemolish === castle.voidSentinels.length &&
          releasedAfterDemolish,
        body: {
          synthetic: castle.synthetic,
          matched: demolishedMatched,
          mismatched: demolishedMismatched,
          mismatchSamples: demolishMismatchSamples,
          sentinelMatched: sentinelMatchedDemolish,
          releasedAfterDemolish,
          inspect: demolishInspectStats,
        },
      });

      // Independent authorized 57x57x48 = 155,952 cell clear (separate far region).
      const clearBox = {
        min: [-1016, 10, -1024] as [number, number, number],
        max: [-959, 58, -967] as [number, number, number],
      };
      const clearVolume =
        (clearBox.max[0] - clearBox.min[0]) *
        (clearBox.max[1] - clearBox.min[1]) *
        (clearBox.max[2] - clearBox.min[2]);
      const clearCenter: [number, number, number] = [
        Math.floor((clearBox.min[0] + clearBox.max[0]) / 2),
        Math.floor((clearBox.min[1] + clearBox.max[1]) / 2),
        Math.floor((clearBox.min[2] + clearBox.max[2]) / 2),
      ];
      const clearSentinels: Array<[number, number, number]> = [
        [clearBox.min[0] - 1, clearBox.min[1], clearBox.min[2]],
        [clearBox.max[0], clearBox.min[1], clearBox.max[2]],
      ];
      const clearSentinelArea = {
        min: [clearBox.min[0] - 1, clearBox.min[1], clearBox.min[2] - 1] as [number, number, number],
        max: [clearBox.max[0] + 1, clearBox.max[1], clearBox.max[2]] as [number, number, number],
      };
      const clearSentinelReady = await addAreaForBox('m55clearsent', clearSentinelArea);
      let clearSentinelsSeeded = clearSentinelReady;
      if (clearSentinelReady) {
        for (const point of clearSentinels) {
          clearSentinelsSeeded =
            (await waitForName(
              point[0],
              point[1],
              point[2],
              'minecraft:gold_block',
              `setblock ${point[0]} ${point[1]} ${point[2]} minecraft:gold_block`,
            )) && clearSentinelsSeeded;
        }
      }
      await removeAreaAndWaitUnloaded('m55clearsent', clearCenter[0], clearCenter[1], clearCenter[2]);
      const clearCold = await inspectSingle(clearCenter[0], clearCenter[1], clearCenter[2]);
      const instancesBeforeClear = await get('/mc/instances');
      const idsBeforeClear = ((instancesBeforeClear.body as { instances?: any[] } | null)?.instances ?? [])
        .map((entry) => entry.id)
        .sort();
      const clearStartAt = performance.now();
      const clearOperationId = 'm55c-clear-155952-fast';
      const clearReply = await post('/mc/clear', {
        box: clearBox,
        confirm: true,
        operationId: clearOperationId,
      });
      const clearOp =
        clearReply.status === 200 ? await waitOperation((clearReply.body as any).id as string) : undefined;
      const clearElapsedMs = performance.now() - clearStartAt;
      const clearReplayReply = await post('/mc/clear', {
        box: clearBox,
        confirm: true,
        operationId: clearOperationId,
      });
      const clearIdempotent =
        clearReplayReply.status === 200 &&
        (clearReplayReply.body as any)?.id === clearOperationId &&
        (clearReplayReply.body as any)?.phase === 'done' &&
        JSON.stringify((clearReplayReply.body as any)?.result) === JSON.stringify((clearOp as any)?.result);
      const instancesAfterClear = await get('/mc/instances');
      const idsAfterClear = ((instancesAfterClear.body as { instances?: any[] } | null)?.instances ?? [])
        .map((entry) => entry.id)
        .sort();
      addCheck('large-clear-155952', {
        ok:
          clearVolume === 155_952 &&
          (clearCold.body as any)?.error?.code === 'UNLOADED' &&
          clearReply.status === 200 &&
          (clearOp as any)?.phase === 'done' &&
          (clearOp as any)?.result?.mode === 'fast-chunked' &&
          (clearOp as any)?.result?.totalCells === 155_952 &&
          (clearOp as any)?.result?.writtenCells === 155_952 &&
          (clearOp as any)?.result?.fillCalls === 20 &&
          (clearOp as any)?.result?.readCells === 0 &&
          (clearOp as any)?.result?.verifiedCells === 0 &&
          clearSentinelsSeeded &&
          clearIdempotent &&
          JSON.stringify(idsBeforeClear) === JSON.stringify(idsAfterClear),
        status: clearReply.status,
        body: {
          clearVolume,
          synthetic: true,
          elapsedMs: clearElapsedMs,
          cold: clearCold.body,
          operation: clearOp,
          fillCalls: (clearOp as any)?.result?.fillCalls,
          ticks: (clearOp as any)?.result?.ticks,
          readCells: (clearOp as any)?.result?.readCells,
          verifiedCells: (clearOp as any)?.result?.verifiedCells,
          sentinelsSeeded: clearSentinelsSeeded,
          idempotentReplay: clearIdempotent,
          replay: clearReplayReply.body,
          instanceIdsUnchanged: JSON.stringify(idsBeforeClear) === JSON.stringify(idsAfterClear),
        },
      });
      const clearVerifyReady = await addAreaForBox('m55clear', clearBox);
      let clearAirCells = 0;
      let clearNonAir = 0;
      const clearNonAirSamples: string[] = [];
      let clearInspectMs = 0;
      if (clearVerifyReady) {
        const stats = await inspectRegion(clearBox.min, clearBox.max, (blk) => {
          if (blk.name === 'minecraft:air') clearAirCells++;
          else {
            clearNonAir++;
            if (clearNonAirSamples.length < 8)
              clearNonAirSamples.push(`${blk.x},${blk.y},${blk.z} actual=${blk.name}`);
          }
        });
        clearInspectMs = stats.elapsedMs;
      }
      let clearSentinelsPreserved = clearSentinelsSeeded;
      if (clearVerifyReady && clearSentinelsSeeded) {
        for (const point of clearSentinels) {
          const probe = await inspectSingle(point[0], point[1], point[2]);
          const block = (probe.body as { blocks?: { name?: string }[] } | null)?.blocks?.[0];
          if (probe.status !== 200 || normalizeBlockName(block?.name) !== 'minecraft:gold_block')
            clearSentinelsPreserved = false;
        }
      }
      await removeAreaAndWaitUnloaded('m55clear', clearCenter[0], clearCenter[1], clearCenter[2]);
      addCheck('large-clear-155952-readback', {
        ok:
          clearVerifyReady &&
          clearAirCells === 155_952 &&
          clearNonAir === 0 &&
          clearSentinelsPreserved,
        body: {
          synthetic: true,
          airCells: clearAirCells,
          nonAir: clearNonAir,
          samples: clearNonAirSamples,
          inspectElapsedMs: clearInspectMs,
          sentinelsPreserved: clearSentinelsPreserved,
        },
      });
      // Feasible large snapshot round-trip: build over the known post-demolition state
      // (air + 3 pre-existing stone + modified gold), then restore all original cells.
      const snapTaskId = `m55c-castle-snap-${Date.now()}`;
      const snapCastle = createSyntheticCastleLoad(snapTaskId);
      const snapStartAt = performance.now();
      const snapSubmit = await post('/mc/plans', { plan: snapCastle.plan, snapshot: true });
      let snapUploadOk = snapSubmit.status === 200;
      for (const batch of snapCastle.batches) {
        const res = await post(
          `/mc/plans/${encodeURIComponent(snapTaskId)}/batches/${batch.index}`,
          batch,
        );
        if (res.status !== 200) snapUploadOk = false;
      }
      const snapJob = await waitJob(snapTaskId);
      const snapJobElapsedMs = performance.now() - snapStartAt;
      const snapInstanceBeforeRestore = await get(`/mc/instances/${encodeURIComponent(snapTaskId)}`);
      const snapTestCase = (snapInstanceBeforeRestore.body as { instance?: any } | null)?.instance;
      const snapRestoreStartAt = performance.now();
      const snapRestoreReply = await post(`/mc/instances/${encodeURIComponent(snapTaskId)}/restore`, {});
      const snapRestoreOp =
        snapRestoreReply.status === 200
          ? await waitOperation((snapRestoreReply.body as any).id as string)
          : undefined;
      const snapRestoreElapsedMs = performance.now() - snapRestoreStartAt;
      const snapVerifyReady = await addAreaForBox('m55snapverify', castleBox);
      let snapRestoredMatched = 0;
      let snapRestoredMismatched = 0;
      const snapRestoreMismatchSamples: string[] = [];
      let snapVerifyMs = 0;
      if (snapVerifyReady) {
        const stats = await inspectRegion(castleBox.min, castleBox.max, (blk) => {
          const key = `${blk.x},${blk.y},${blk.z}`;
          const original = planExpected.get(key);
          let expectedAfter: string | undefined;
          if (original !== undefined) {
            expectedAfter = preexistingKeys.has(key)
              ? original
              : key === modifiedKey
                ? 'minecraft:gold_block'
                : 'minecraft:air';
          } else if (voidSentinelKeys.has(key)) {
            expectedAfter = 'minecraft:gold_block';
          }
          if (expectedAfter === undefined) return;
          if (blk.name === expectedAfter) snapRestoredMatched++;
          else {
            snapRestoredMismatched++;
            if (snapRestoreMismatchSamples.length < 8)
              snapRestoreMismatchSamples.push(`${key} expected=${expectedAfter} actual=${blk.name}`);
          }
        });
        snapVerifyMs = stats.elapsedMs;
      }
      await removeAreaAndWaitUnloaded(
        'm55snapverify',
        centerPoint[0],
        centerPoint[1],
        centerPoint[2],
      );
      addCheck('large-castle-snapshot-restore', {
        ok:
          snapUploadOk &&
          (snapJob as any)?.phase === 'done' &&
          (snapJob as any)?.stats?.blocksWritten === 15009 &&
          snapTestCase?.status === 'complete' &&
          snapTestCase?.snapshot?.state === 'complete' &&
          snapTestCase?.snapshot?.cells === 15009 &&
          snapTestCase?.baseline?.state === 'none' &&
          snapRestoreReply.status === 200 &&
          (snapRestoreOp as any)?.phase === 'done' &&
          (snapRestoreOp as any)?.result?.writtenCells === 15006 &&
          (snapRestoreOp as any)?.result?.alreadyCells === 3 &&
          snapVerifyReady &&
          snapRestoredMatched === 15009 + castle.voidSentinels.length &&
          snapRestoredMismatched === 0,
        status: snapRestoreReply.status,
        body: {
          synthetic: snapCastle.synthetic,
          buildElapsedMs: snapJobElapsedMs,
          restoreElapsedMs: snapRestoreElapsedMs,
          verifyElapsedMs: snapVerifyMs,
          job: snapJob,
          instanceBeforeRestore: snapTestCase,
          restoreOperation: snapRestoreOp,
          matched: snapRestoredMatched,
          mismatched: snapRestoredMismatched,
          mismatchSamples: snapRestoreMismatchSamples,
        },
      });

      result.large = {
        synthetic: true,
        description: castle.description,
        taskId: largeTaskId,
        documented: {
          expectedCleared,
          preexistingSame: castle.preexistingSame.length,
          modified: 1,
          voidSentinels: castle.voidSentinels.length,
        },
      };
    }
    if (config.citadel === true) {
      const planDir = join(config.workDir, 'citadel-plan');
      const planGenStart = performance.now();
      const planGen = spawnSync(
        'bun',
        [
          '--conditions=bewright-src',
          join(config.repoRoot, 'src', 'cli', 'index.ts'),
          'plan',
          'vermilion-citadel',
          '--origin',
          '32,-60,-100',
          '--dry-run',
          '--output',
          planDir,
          '--json',
        ],
        {
          cwd: config.repoRoot,
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: config.workDir,
            LANG: 'C.UTF-8',
          },
          encoding: 'utf8',
          timeout: config.scriptTimeoutMs,
        },
      );
      const planCompileMs = performance.now() - planGenStart;
      if (planGen.status !== 0) {
        addCheck('citadel-plan-compile', {
          ok: false,
          error: `source CLI plan failed (exit ${planGen.status}): ${scrub(`${planGen.stdout ?? ''}${planGen.stderr ?? ''}`, token).slice(-1200)}`,
        });
      } else {
        const manifest = JSON.parse(await readFile(join(planDir, 'plan.json'), 'utf8')) as {
          taskId: string;
          origin: [number, number, number];
          worldBounds: { min: [number, number, number]; max: [number, number, number] };
          verification: string;
          batches: Array<{ index: number; region: { min: [number, number, number]; max: [number, number, number] }; blocks: number; fills: number }>;
          planDigest: string;
        };
        const citadelBatches: any[] = [];
        const expected = new Map<string, string>();
        let planBlocks = 0;
        for (const entry of manifest.batches) {
          const batch = JSON.parse(
            await readFile(join(planDir, `batch-${String(entry.index).padStart(4, '0')}.json`), 'utf8'),
          ) as any;
          citadelBatches.push(batch);
          planBlocks += entry.blocks;
          const ox = manifest.origin[0] + batch.region.min[0];
          const oy = manifest.origin[1] + batch.region.min[1];
          const oz = manifest.origin[2] + batch.region.min[2];
          for (const fill of batch.plan.fills as number[][]) {
            const palette = batch.plan.palette[fill[6]!] as { name: string };
            const name = normalizeBlockName(palette.name);
            for (let x = fill[0]!; x < fill[3]!; x++)
              for (let y = fill[1]!; y < fill[4]!; y++)
                for (let z = fill[2]!; z < fill[5]!; z++)
                  expected.set(`${ox + x},${oy + y},${oz + z}`, name);
          }
        }
        const worldBounds = {
          min: manifest.worldBounds.min,
          max: manifest.worldBounds.max,
        } as { min: [number, number, number]; max: [number, number, number] };
        const chunkColumns =
          (Math.floor((worldBounds.max[0] - 1) / 16) - Math.floor(worldBounds.min[0] / 16) + 1) *
          (Math.floor((worldBounds.max[2] - 1) / 16) - Math.floor(worldBounds.min[2] / 16) + 1);
        const taskId = manifest.taskId;
        const submitStart = performance.now();
        const submit = await post('/mc/plans', { plan: manifest });
        const manifestUploadMs = performance.now() - submitStart;
        let uploadOk = submit.status === 200;
        let uploadError: unknown = uploadOk ? undefined : submit.body;
        const batchUploadMs: number[] = [];
        for (const batch of citadelBatches) {
          const batchStart = performance.now();
          const reply = await post(
            `/mc/plans/${encodeURIComponent(taskId)}/batches/${batch.index}`,
            batch,
          );
          batchUploadMs.push(performance.now() - batchStart);
          if (reply.status !== 200) {
            uploadOk = false;
            uploadError = reply.body;
            break;
          }
        }
        const uploadElapsedMs = performance.now() - submitStart;
        const jobStart = performance.now();
        const job = uploadOk ? await waitJob(taskId) : undefined;
        const afterUploadJobMs = performance.now() - jobStart;
        const jobElapsedMs = performance.now() - submitStart;
        const instanceRes = await get(`/mc/instances/${encodeURIComponent(taskId)}`);
        const instance = (instanceRes.body as { instance?: any } | null)?.instance;
        addCheck('citadel-build', {
          ok:
            planBlocks === 37881 &&
            expected.size === 37881 &&
            manifest.verification === 'full' &&
            uploadOk &&
            (job as any)?.phase === 'done' &&
            (job as any)?.stats?.blocksWritten === 37881 &&
            (job as any)?.stats?.verification?.requested === 'full' &&
            (job as any)?.stats?.verification?.applied === 'full' &&
            (job as any)?.stats?.verification?.checkedCells === 37881 &&
            (job as any)?.stats?.verification?.failedCells === 0 &&
            instance?.status === 'complete' &&
            instance?.recorded?.cells === 37881 &&
            instance?.recorded?.confirmedCells === 37881 &&
            Array.isArray(instance?.batches) &&
            instance.batches.length === 0 &&
            (job as any)?.stats?.fillCalls < (job as any)?.stats?.mergedBoxes &&
            instance?.recorded?.boxes >= (job as any)?.stats?.mergedBoxes &&
            instance?.recorded?.boxes === (job as any)?.timings?.hookCalls &&
            instance?.baseline?.state === 'complete' &&
            instance?.snapshot?.state === 'none' &&
            (instance?.storage?.recordBytes ?? Number.POSITIVE_INFINITY) <= 1_000_000,
          status: instanceRes.status,
          body: {
            source: 'buildings/vermilion-citadel',
            origin: manifest.origin,
            planCompileMs,
            uploadElapsedMs,
            manifestUploadMs,
            batchUploadMs,
            jobElapsedMs,
            endToEndMs: planCompileMs + jobElapsedMs,
            afterUploadJobMs,
            chunkColumns,
            planDigest: manifest.planDigest,
            batches: citadelBatches.length,
            planBlocks,
            uploadOk,
            uploadError,
            job,
            instance,
          },
        });

        const readbackStart = performance.now();
        const readbackReady = await addAreaForBox('m55citadel', worldBounds);
        let readbackMatched = 0;
        let readbackMismatched = 0;
        const readbackSamples: string[] = [];
        let inspectStats: Awaited<ReturnType<typeof inspectRegion>> | undefined;
        if (readbackReady) {
          inspectStats = await inspectRegion(worldBounds.min, worldBounds.max, (blk) => {
            const key = `${blk.x},${blk.y},${blk.z}`;
            const want = expected.get(key);
            if (want === undefined) return;
            if (blk.name === want) readbackMatched++;
            else {
              readbackMismatched++;
              if (readbackSamples.length < 8)
                readbackSamples.push(`${key} expected=${want} actual=${blk.name}`);
            }
          });
        }
        const readbackElapsedMs = performance.now() - readbackStart;
        addCheck('citadel-readback', {
          ok: readbackReady && readbackMatched === 37881 && readbackMismatched === 0,
          body: {
            readbackReady,
            readbackMatched,
            readbackMismatched,
            readbackSamples,
            readbackElapsedMs,
            inspect: inspectStats,
          },
        });
        const instanceBox = {
          min: (instance?.bounds?.min ?? [33, -60, -99]) as [number, number, number],
          max: (instance?.bounds?.max ?? [126, -4, -5]) as [number, number, number],
        };
        const instanceVolume =
          (instanceBox.max[0] - instanceBox.min[0]) *
          (instanceBox.max[1] - instanceBox.min[1]) *
          (instanceBox.max[2] - instanceBox.min[2]);
        const instanceChunkColumns =
          (Math.floor((instanceBox.max[0] - 1) / 16) - Math.floor(instanceBox.min[0] / 16) + 1) *
          (Math.floor((instanceBox.max[2] - 1) / 16) - Math.floor(instanceBox.min[2] / 16) + 1);
        const baselineSame = Number(instance?.baseline?.sameCells ?? 0);
        const sentinels: Array<[number, number, number]> = [
          [instanceBox.min[0] - 1, instanceBox.min[1], instanceBox.min[2]],
          [instanceBox.min[0], instanceBox.min[1], instanceBox.min[2] - 1],
          [instanceBox.max[0], instanceBox.min[1], instanceBox.min[2]],
          [instanceBox.min[0], instanceBox.max[1], instanceBox.min[2]],
          [instanceBox.min[0], instanceBox.min[1], instanceBox.max[2]],
        ];
        const sentinelKeySet = new Set(sentinels.map((point) => `${point[0]},${point[1]},${point[2]}`));
        let extraCell: [number, number, number] | undefined;
        for (let y = instanceBox.min[1]; y < instanceBox.max[1] && !extraCell; y++) {
          for (let x = instanceBox.min[0]; x < instanceBox.max[0] && !extraCell; x++) {
            for (let z = instanceBox.min[2]; z < instanceBox.max[2]; z++) {
              const key = `${x},${y},${z}`;
              if (!expected.has(key)) {
                extraCell = [x, y, z];
                break;
              }
            }
          }
        }
        let forcePrepOk = Boolean(extraCell);
        if (extraCell) {
          const prepExtra = await waitForBoxNames(
            [extraCell[0], extraCell[1], extraCell[2]],
            [extraCell[0] + 1, extraCell[1] + 1, extraCell[2] + 1],
            new Map([[`${extraCell[0]},${extraCell[1]},${extraCell[2]}`, 'minecraft:gold_block']]),
            `setblock ${extraCell[0]} ${extraCell[1]} ${extraCell[2]} minecraft:gold_block`,
          );
          forcePrepOk = forcePrepOk && prepExtra.status === 200;
        }
        for (const point of sentinels) {
          const prepSentinel = await waitForBoxNames(
            [point[0], point[1], point[2]],
            [point[0] + 1, point[1] + 1, point[2] + 1],
            new Map([[`${point[0]},${point[1]},${point[2]}`, 'minecraft:gold_block']]),
            `setblock ${point[0]} ${point[1]} ${point[2]} minecraft:gold_block`,
          );
          forcePrepOk = forcePrepOk && prepSentinel.status === 200;
        }
        await removeAreaAndWaitUnloaded(
          'm55citadel',
          Math.floor((worldBounds.min[0] + worldBounds.max[0]) / 2),
          Math.floor((worldBounds.min[1] + worldBounds.max[1]) / 2),
          Math.floor((worldBounds.min[2] + worldBounds.max[2]) / 2),
        );

        const forceClearStart = performance.now();
        const citadelForceClearOpId = 'm55c-force-citadel-fast';
        const cliForceArgs = [
          'demolish',
          taskId,
          '--force-clear',
          '--confirm',
          '--operation-id',
          citadelForceClearOpId,
          '--wait-ms',
          '60000',
          '--poll-ms',
          '100',
        ];
        const cliForceClear = runCliJson(cliForceArgs);
        const forceClearElapsedMs = performance.now() - forceClearStart;
        const cliForceClearReplay = runCliJson(cliForceArgs);
        const forceClearIdempotent =
          cliForceClearReplay.code === 0 &&
          cliForceClearReplay.json?.operation?.id === citadelForceClearOpId &&
          cliForceClearReplay.json?.operation?.phase === 'done' &&
          JSON.stringify(cliForceClearReplay.json?.operation?.result) ===
            JSON.stringify(cliForceClear.json?.operation?.result);
        const forceClearOp = cliForceClear.json?.operation;
        const forceClearInstanceRes = await get(`/mc/instances/${encodeURIComponent(taskId)}`);
        const forceClearInstance = (forceClearInstanceRes.body as { instance?: any } | null)?.instance;
        const citadelCenter: [number, number, number] = [
          Math.floor((worldBounds.min[0] + worldBounds.max[0]) / 2),
          Math.floor((worldBounds.min[1] + worldBounds.max[1]) / 2),
          Math.floor((worldBounds.min[2] + worldBounds.max[2]) / 2),
        ];
        const releasedAfterForceClear = await (async () => {
          const deadlineAt = Date.now() + 8_000;
          while (Date.now() < deadlineAt) {
            const probe = await inspectSingle(citadelCenter[0], citadelCenter[1], citadelCenter[2]);
            if ((probe.body as { error?: { code?: string } } | null)?.error?.code === 'UNLOADED')
              return true;
            await sleep(200);
          }
          return false;
        })();
        addCheck('citadel-demolish', {
          ok:
            baselineSame === 0 &&
            forcePrepOk &&
            cliForceClear.code === 0 &&
            /额外内容/.test(cliForceClear.stderr) &&
            /clear 权限/.test(cliForceClear.stderr) &&
            forceClearOp?.phase === 'done' &&
            forceClearOp?.kind === 'force-clear' &&
            forceClearOp?.result?.mode === 'force-clear' &&
            forceClearOp?.result?.totalCells === instanceVolume &&
            forceClearOp?.result?.writtenCells === instanceVolume &&
            forceClearOp?.result?.fillCalls === instanceChunkColumns &&
            forceClearOp?.result?.readCells === 0 &&
            forceClearOp?.result?.verifiedCells === 0 &&
            forceClearOp?.result?.remainingCells === 0 &&
            forceClearOp?.result?.status === 'demolished' &&
            forceClearOp?.result?.box?.min?.join(',') === instanceBox.min.join(',') &&
            forceClearOp?.result?.box?.max?.join(',') === instanceBox.max.join(',') &&
            forceClearInstance?.status === 'demolished' &&
            forceClearInstance?.recorded?.cells === 0 &&
            forceClearInstance?.lastOperation?.kind === 'force-clear' &&
            forceClearInstance?.lastOperation?.outcome === 'done' &&
            forceClearIdempotent &&
            releasedAfterForceClear,
          body: {
            baselineSame,
            instanceBox,
            instanceVolume,
            instanceChunkColumns,
            forcePrepOk,
            extraCell,
            sentinels,
            forceClearElapsedMs,
            cli: cliForceClear,
            cliReplay: cliForceClearReplay,
            idempotentReplay: forceClearIdempotent,
            operation: forceClearOp,
            instance: forceClearInstanceRes.body,
            releasedAfterForceClear,
          },
        });
        const expandedBox = {
          min: [instanceBox.min[0] - 1, instanceBox.min[1], instanceBox.min[2] - 1] as [
            number,
            number,
            number,
          ],
          max: [instanceBox.max[0] + 1, instanceBox.max[1] + 1, instanceBox.max[2] + 1] as [
            number,
            number,
            number,
          ],
        };
        const demolishReadbackStart = performance.now();
        const demolishAreaReady = await addAreaForBox('m55citadeldemo', expandedBox);
        let demolishInsideTotal = 0;
        let demolishReadbackMatched = 0;
        let demolishReadbackMismatched = 0;
        let sentinelsMatched = 0;
        const demolishReadbackSamples: string[] = [];
        let demolishInspectStats: Awaited<ReturnType<typeof inspectRegion>> | undefined;
        if (demolishAreaReady) {
          demolishInspectStats = await inspectRegion(expandedBox.min, expandedBox.max, (blk) => {
            const key = `${blk.x},${blk.y},${blk.z}`;
            const inside =
              blk.x >= instanceBox.min[0] &&
              blk.x < instanceBox.max[0] &&
              blk.y >= instanceBox.min[1] &&
              blk.y < instanceBox.max[1] &&
              blk.z >= instanceBox.min[2] &&
              blk.z < instanceBox.max[2];
            if (inside) {
              demolishInsideTotal++;
              if (blk.name === 'minecraft:air') demolishReadbackMatched++;
              else {
                demolishReadbackMismatched++;
                if (demolishReadbackSamples.length < 8)
                  demolishReadbackSamples.push(`${key} actual=${blk.name}`);
              }
            } else if (sentinelKeySet.has(key)) {
              if (blk.name === 'minecraft:gold_block') sentinelsMatched++;
              else {
                demolishReadbackMismatched++;
                if (demolishReadbackSamples.length < 8)
                  demolishReadbackSamples.push(`${key} sentinel actual=${blk.name}`);
              }
            }
          });
        }
        const demolishReadbackElapsedMs = performance.now() - demolishReadbackStart;
        await removeAreaAndWaitUnloaded(
          'm55citadeldemo',
          citadelCenter[0],
          citadelCenter[1],
          citadelCenter[2],
        );
        addCheck('citadel-demolish-readback', {
          ok:
            demolishAreaReady &&
            demolishInsideTotal === instanceVolume &&
            demolishReadbackMatched === instanceVolume &&
            demolishReadbackMismatched === 0 &&
            sentinelsMatched === sentinels.length,
          body: {
            instanceBox,
            expandedBox,
            instanceVolume,
            demolishInsideTotal,
            matchedAir: demolishReadbackMatched,
            mismatched: demolishReadbackMismatched,
            sentinelsMatched,
            sentinels: sentinels.length,
            extraCell,
            samples: demolishReadbackSamples,
            demolishReadbackElapsedMs,
            inspect: demolishInspectStats,
          },
        });
        result.citadel = {
          source: 'buildings/vermilion-citadel',
          origin: manifest.origin,
          planDigest: manifest.planDigest,
          planCompileMs,
          uploadElapsedMs,
          manifestUploadMs,
          batchUploadMs,
          jobElapsedMs,
          endToEndMs: planCompileMs + jobElapsedMs,
          afterUploadJobMs,
          chunkColumns,
          readbackElapsedMs,
          forceClearElapsedMs,
          demolishReadbackElapsedMs,
          forceClearFillCalls: (forceClearOp as any)?.result?.fillCalls,
          forceClearTicks: forceClearOp?.progress?.ticks ?? (forceClearOp as any)?.result?.ticks,
          forceClearReadCells: (forceClearOp as any)?.result?.readCells,
          forceClearVerifiedCells: (forceClearOp as any)?.result?.verifiedCells,
          extraCellCleared: extraCell !== undefined,
          boundarySentinelsPreserved: sentinelsMatched,
          hybridUsed: (job as any)?.stats?.fillCalls < (job as any)?.stats?.mergedBoxes,
          fillCalls: (job as any)?.stats?.fillCalls,
          mergedBoxes: (job as any)?.stats?.mergedBoxes,
          recordedBoxes: instance?.recorded?.boxes,
          hookCalls: (job as any)?.timings?.hookCalls,
          stats: (job as any)?.stats,
          timings: (job as any)?.timings,
        };

        // Repeatable isolated BDS citadel cycle benchmark: build -> exact demolish
        // -> rebuild, with restart/state-retention checks and per-flush metrics.
        const cycleRounds = config.citadelCycles ?? 3;
        const cyclePrefix = 'm55cyc';
        const areaBaseBox = expandedBox;
        const cycleSentinels = sentinels;
        const cycleSentinelKeys = sentinelKeySet;
        const cycleExtraKey = extraCell ? `${extraCell[0]},${extraCell[1]},${extraCell[2]}` : undefined;
        const retagCitadelPlan = (taskId: string) => {
          const taggedBatches = (citadelBatches as any[]).map((batch) => {
            const nextBatch = { ...batch, taskId };
            const digest = buildPlanBatchDigest(nextBatch);
            const bytes = buildPlanBatchBytes(nextBatch);
            return { batch: nextBatch, digest, bytes };
          });
          const manifestWithoutDigest: any = {
            ...manifest,
            taskId,
            batches: (manifest.batches as any[]).map((entry, index) => ({
              ...entry,
              digest: taggedBatches[index]!.digest,
              bytes: taggedBatches[index]!.bytes,
            })),
          };
          delete manifestWithoutDigest.planDigest;
          return {
            plan: { ...manifestWithoutDigest, planDigest: buildPlanDigest(manifestWithoutDigest) },
            batches: taggedBatches.map((entry) => entry.batch),
          };
        };

        let stateProbe:
          | {
              x: number;
              y: number;
              z: number;
              name: string;
              states: Record<string, string | number | boolean>;
            }
          | undefined;
        for (const batch of citadelBatches as any[]) {
          const ox = manifest.origin[0] + batch.region.min[0];
          const oy = manifest.origin[1] + batch.region.min[1];
          const oz = manifest.origin[2] + batch.region.min[2];
          for (const fill of batch.plan.fills as number[][]) {
            const palette = batch.plan.palette[fill[6]!] as any;
            const states = palette?.states ?? {};
            if (Object.keys(states).length === 0) continue;
            stateProbe = {
              x: ox + fill[0]!,
              y: oy + fill[1]!,
              z: oz + fill[2]!,
              name: normalizeBlockName(palette.name),
              states: { ...states },
            };
            break;
          }
          if (stateProbe) break;
        }
        let modifiedCell: { x: number; y: number; z: number; expected: string } | undefined;
        for (const [cellKey, name] of expected) {
          if (name === 'minecraft:air' || name === 'minecraft:gold_block') continue;
          const [x, y, z] = cellKey.split(',').map(Number) as [number, number, number];
          if (stateProbe && stateProbe.x === x && stateProbe.y === y && stateProbe.z === z) continue;
          if (
            x < instanceBox.min[0] ||
            x >= instanceBox.max[0] ||
            y < instanceBox.min[1] ||
            y >= instanceBox.max[1] ||
            z < instanceBox.min[2] ||
            z >= instanceBox.max[2]
          )
            continue;
          modifiedCell = { x, y, z, expected: name };
          break;
        }
        const modifiedKey = modifiedCell
          ? `${modifiedCell.x},${modifiedCell.y},${modifiedCell.z}`
          : undefined;

        const inspectRawBlock = async (x: number, y: number, z: number) => {
          const res = await post('/mc/inspect', {
            dimension: 'overworld',
            min: [x, y, z],
            max: [x + 1, y + 1, z + 1],
          });
          const block = (res.body as { blocks?: any[] } | null)?.blocks?.[0];
          return {
            status: res.status,
            name: normalizeBlockName(block?.name),
            states: block?.states as Record<string, unknown> | undefined,
            raw: res.body,
          };
        };
        const checkStateProbe = async () => {
          if (!stateProbe) return { ok: false, reason: 'no stateful palette block in citadel plan' };
          const observed = await inspectRawBlock(stateProbe.x, stateProbe.y, stateProbe.z);
          const statesOk =
            observed.states !== undefined &&
            Object.entries(stateProbe.states).every(
              ([key, value]) => observed.states![key] === value,
            );
          return {
            ok:
              observed.status === 200 &&
              observed.name === stateProbe.name &&
              statesOk,
            expected: { name: stateProbe.name, states: stateProbe.states, x: stateProbe.x, y: stateProbe.y, z: stateProbe.z },
            observed,
          };
        };
        const snapshotCycleStorage = async (phase: string, focusId?: string) => {
          const res = await get('/mc/instances');
          const list = Array.isArray((res.body as { instances?: any[] } | null)?.instances)
            ? ((res.body as { instances: any[] }).instances)
            : [];
          const cycleEntries = list.filter(
            (entry) => typeof entry?.id === 'string' && entry.id.startsWith(cyclePrefix),
          );
          const focus = focusId ? list.find((entry) => entry?.id === focusId) : undefined;
          const sum = (compute: (entry: any) => number) =>
            cycleEntries.reduce((total, entry) => total + compute(entry), 0);
          const focusSummary = focus
            ? {
                id: focus.id,
                status: focus.status,
                recorded: focus.recorded,
                batches: focus.batches,
                baseline: focus.baseline,
                snapshot: focus.snapshot,
                storage: focus.storage,
                verification: focus.verification,
                lastOperation: focus.lastOperation,
              }
            : null;
          return {
            phase,
            status: res.status,
            httpMs: res.elapsedMs,
            instanceCount: list.length,
            cycleInstanceCount: cycleEntries.length,
            cycleInactiveCount: cycleEntries.filter(
              (entry) => Number(entry?.recorded?.cells ?? 0) === 0,
            ).length,
            cycleRecordBytes: sum((entry) => Number(entry?.storage?.recordBytes ?? 0)),
            cycleInactiveRecordBytes: sum((entry) =>
              Number(entry?.recorded?.cells ?? 0) === 0
                ? Number(entry?.storage?.recordBytes ?? 0)
                : 0,
            ),
            cycleCompleteRecordBytes: sum((entry) =>
              entry?.status === 'complete' ? Number(entry?.storage?.recordBytes ?? 0) : 0,
            ),
            globalTotalBytes:
              focus?.storage?.totalBytes ?? list[0]?.storage?.totalBytes ?? null,
            maxTotalBytes:
              focus?.storage?.maxTotalBytes ?? list[0]?.storage?.maxTotalBytes ?? null,
            focus: focusSummary,
          };
        };
        const summarizeFlushRecords = (jobValue: any) => {
          const timings = jobValue?.timings;
          const records = Array.isArray(timings?.flushRecords)
            ? (timings.flushRecords as any[])
            : [];
          const batchRecords = records.filter(
            (record) => record?.kind === 'periodic' || record?.kind === 'final',
          );
          const completeRecords = records.filter((record) => record?.kind === 'complete');
          const sum = (list: any[], field: string) =>
            list.reduce((total, entry) => total + Number(entry?.[field] ?? 0), 0);
          const series = batchRecords.map((record) => ({
            index: record.index,
            kind: record.kind,
            ms: Number(record.ms ?? 0),
            cells: Number(record.cells ?? 0),
            boxes: Number(record.boxes ?? 0),
            propertySets: Number(record.propertySets ?? 0),
            propertyRemoves: Number(record.propertyRemoves ?? 0),
            propertySetBytes: Number(record.propertySetBytes ?? 0),
            propertyRemoveBytes: Number(record.propertyRemoveBytes ?? 0),
            ok: record.ok === true,
          }));
          const complete = completeRecords.map((record) => ({
            index: record.index,
            ms: Number(record.ms ?? 0),
            propertySets: Number(record.propertySets ?? 0),
            propertyRemoves: Number(record.propertyRemoves ?? 0),
            propertySetBytes: Number(record.propertySetBytes ?? 0),
            propertyRemoveBytes: Number(record.propertyRemoveBytes ?? 0),
            ok: record.ok === true,
          }));
          const nonEmpty = series.filter((record) => record.cells > 0);
          return {
            available: records.length > 0,
            totalRecords: records.length,
            reportedFlushCount: Number(timings?.flushCount ?? 0),
            batchFlushCount: batchRecords.length,
            completeFlushCount: completeRecords.length,
            batchFlushCells: sum(batchRecords, 'cells'),
            batchFlushBoxes: sum(batchRecords, 'boxes'),
            batchMs: sum(batchRecords, 'ms'),
            completeMs: sum(completeRecords, 'ms'),
            propertySets: sum(records, 'propertySets'),
            propertyRemoves: sum(records, 'propertyRemoves'),
            propertySetBytes: sum(records, 'propertySetBytes'),
            propertyRemoveBytes: sum(records, 'propertyRemoveBytes'),
            batchPropertySets: sum(batchRecords, 'propertySets'),
            batchPropertySetBytes: sum(batchRecords, 'propertySetBytes'),
            completePropertySets: sum(completeRecords, 'propertySets'),
            completePropertySetBytes: sum(completeRecords, 'propertySetBytes'),
            firstBatchPropertySetBytes: nonEmpty[0]?.propertySetBytes ?? null,
            lastBatchPropertySetBytes: nonEmpty.at(-1)?.propertySetBytes ?? null,
            maxBatchPropertySetBytes:
              nonEmpty.length > 0
                ? Math.max(...nonEmpty.map((record) => record.propertySetBytes))
                : null,
            series,
            complete,
          };
        };
        const validateCycleBuild = (buildResult: any) => {
          const jobValue = buildResult.job as any;
          const focus = buildResult.afterBuild?.focus;
          const flush = buildResult.flush;
          const baselineSame = Number(focus?.baseline?.sameCells ?? -1);
          const ok =
            buildResult.uploadOk === true &&
            jobValue?.phase === 'done' &&
            jobValue?.stats?.blocksWritten === 37881 &&
            jobValue?.stats?.verification?.requested === 'full' &&
            jobValue?.stats?.verification?.applied === 'full' &&
            jobValue?.stats?.verification?.checkedCells === 37881 &&
            jobValue?.stats?.verification?.failedCells === 0 &&
            (jobValue?.stats?.fillCalls ?? Infinity) < (jobValue?.stats?.mergedBoxes ?? -1) &&
            focus?.status === 'complete' &&
            focus?.recorded?.cells === 37881 &&
            focus?.recorded?.confirmedCells === 37881 &&
            Array.isArray(focus?.batches) &&
            focus.batches.length === 0 &&
            focus?.baseline?.state === 'complete' &&
            baselineSame >= 0 &&
            focus?.snapshot?.state === 'none' &&
            Number(focus?.storage?.recordBytes ?? Infinity) <= 1_000_000 &&
            flush.available === true &&
            flush.batchFlushCount >= 1 &&
            flush.reportedFlushCount === flush.batchFlushCount &&
            flush.batchFlushCells === 37881 &&
            flush.batchFlushBoxes >= 7099 &&
            flush.series.every((record: any) => record.ok && record.propertySets > 0 && record.propertySetBytes > 0) &&
            flush.completeFlushCount >= 1 &&
            flush.complete.every((record: any) => record.ok && record.propertySets > 0 && record.propertySetBytes > 0);
          return { ok, baselineSame, flush };
        };
        const executeCycleBuild = async (taskId: string) => {
          const tagged = retagCitadelPlan(taskId);
          const uploadStart = performance.now();
          const manifestRes = await post('/mc/plans', { plan: tagged.plan });
          const manifestUploadMs = manifestRes.elapsedMs;
          let uploadOk = manifestRes.status === 200;
          let uploadError: unknown = uploadOk ? undefined : manifestRes.body;
          const batchUploadMs: number[] = [];
          for (const batch of tagged.batches) {
            const started = performance.now();
            const reply = await post(
              `/mc/plans/${encodeURIComponent(taskId)}/batches/${batch.index}`,
              batch,
            );
            batchUploadMs.push(performance.now() - started);
            if (reply.status !== 200) {
              uploadOk = false;
              uploadError = reply.body;
              break;
            }
          }
          const uploadElapsedMs = performance.now() - uploadStart;
          const afterUploadWaitStart = performance.now();
          const jobValue = uploadOk ? await waitJob(taskId) : undefined;
          const afterUploadJobMs = performance.now() - afterUploadWaitStart;
          const buildTotalMs = performance.now() - uploadStart;
          const afterBuild = await snapshotCycleStorage('after-build', taskId);
          const flush = summarizeFlushRecords(jobValue);
          return {
            taskId,
            uploadOk,
            uploadError,
            manifestUploadMs,
            batchUploadMs,
            uploadElapsedMs,
            afterUploadJobMs,
            buildTotalMs,
            job: jobValue,
            afterBuild,
            flush,
          };
        };
        const verifyBuildReadback = async (label: string) => {
          const ready = await addAreaForBox(label, areaBaseBox);
          let matched = 0;
          let mismatched = 0;
          const samples: string[] = [];
          let inspect: Awaited<ReturnType<typeof inspectRegion>> | undefined;
          if (ready) {
            inspect = await inspectRegion(areaBaseBox.min, areaBaseBox.max, (blk) => {
              const key = `${blk.x},${blk.y},${blk.z}`;
              const want = expected.get(key);
              if (want === undefined) return;
              if (blk.name === want) matched++;
              else {
                mismatched++;
                if (samples.length < 8) samples.push(`${key} expected=${want} actual=${blk.name}`);
              }
            });
          }
          return {
            ready,
            matched,
            mismatched,
            samples,
            inspect,
            ok: ready && matched === 37881 && mismatched === 0,
          };
        };
        const verifyDemolishReadback = async (label: string, areaAlreadyReady = false) => {
          const ready = areaAlreadyReady ? true : await addAreaForBox(label, areaBaseBox);
          let ownedChecked = 0;
          let ownedMatched = 0;
          let sentinelsChecked = 0;
          let sentinelsMatchedCount = 0;
          let extraChecked = 0;
          let extraMatched = 0;
          let mismatched = 0;
          const samples: string[] = [];
          let inspect: Awaited<ReturnType<typeof inspectRegion>> | undefined;
          if (ready) {
            inspect = await inspectRegion(areaBaseBox.min, areaBaseBox.max, (blk) => {
              const key = `${blk.x},${blk.y},${blk.z}`;
              if (expected.has(key)) {
                ownedChecked++;
                const want = key === modifiedKey ? 'minecraft:gold_block' : 'minecraft:air';
                if (blk.name === want) ownedMatched++;
                else {
                  mismatched++;
                  if (samples.length < 8) samples.push(`${key} expected=${want} actual=${blk.name}`);
                }
                return;
              }
              if (cycleSentinelKeys.has(key)) {
                sentinelsChecked++;
                if (blk.name === 'minecraft:gold_block') sentinelsMatchedCount++;
                else {
                  mismatched++;
                  if (samples.length < 8) samples.push(`${key} sentinel actual=${blk.name}`);
                }
                return;
              }
              if (cycleExtraKey === key) {
                extraChecked++;
                if (blk.name === 'minecraft:air') extraMatched++;
                else {
                  mismatched++;
                  if (samples.length < 8) samples.push(`${key} extra expected=air actual=${blk.name}`);
                }
              }
            });
          }
          const released = await removeAreaAndWaitUnloaded(label, citadelCenter[0], citadelCenter[1], citadelCenter[2]);
          return {
            ready,
            released,
            ownedChecked,
            ownedMatched,
            sentinelsChecked,
            sentinelsMatched: sentinelsMatchedCount,
            extraChecked,
            extraMatched,
            mismatched,
            samples,
            inspect,
            ok:
              ready &&
              released &&
              ownedChecked === 37881 &&
              ownedMatched === 37881 &&
              sentinelsChecked === cycleSentinels.length &&
              sentinelsMatchedCount === cycleSentinels.length &&
              mismatched === 0 &&
              (!cycleExtraKey || (extraChecked === 1 && extraMatched === 1)),
          };
        };

        const cycleResults: any[] = [];
        const cycleRunStart = performance.now();
        for (let round = 1; round <= cycleRounds; round++) {
          const roundStartedAt = performance.now();
          const buildId = `${cyclePrefix}-r${round}-b-${Date.now()}`;
          const storageBeforeBuild = await snapshotCycleStorage('before-build');
          const buildResult = await executeCycleBuild(buildId);
          const buildCheck = validateCycleBuild(buildResult);
          const storageAfterBuild = buildResult.afterBuild;
          const buildReadback = buildResult.uploadOk
            ? await verifyBuildReadback(`m55cycr${round}a`)
            : { ready: false, matched: 0, mismatched: 0, samples: ['build upload failed'], inspect: undefined, ok: false };

          let modifiedOk = false;
          if (modifiedCell && buildResult.uploadOk) {
            modifiedOk = await waitForName(
              modifiedCell.x,
              modifiedCell.y,
              modifiedCell.z,
              'minecraft:gold_block',
              `setblock ${modifiedCell.x} ${modifiedCell.y} ${modifiedCell.z} minecraft:gold_block`,
            );
          }
          const stateProbeBeforeRestart = await checkStateProbe();
          const releasedBeforeRestart = await removeAreaAndWaitUnloaded(
            `m55cycr${round}a`,
            citadelCenter[0],
            citadelCenter[1],
            citadelCenter[2],
          );

          const restartStartedAt = performance.now();
          const oldBds = bds;
          const oldBdsStopped = await oldBds.stopGracefully(config.stopTimeoutMs);
          bdsLogs.push(oldBds.getLog());
          let restarted = false;
          let reconnectedAfterRestart = false;
          if (oldBdsStopped) {
            bds = spawnBds(config);
            restarted = await bds.waitStarted(config.startupTimeoutMs);
            if (restarted) {
              reconnectedAfterRestart = await waitForCliReady(
                Math.min(config.scriptTimeoutMs, 60_000),
              );
            }
          }
          const restartElapsedMs = performance.now() - restartStartedAt;
          if (!reconnectedAfterRestart) {
            addCheck(`citadel-cycle-${round}-restart-demolish`, {
              ok: false,
              error: `BDS restart/reconnect failed on cycle ${round}`,
              body: { oldBdsStopped, restarted, reconnectedAfterRestart, restartElapsedMs },
            });
            break;
          }
          const postRestartAreaReady = await addAreaForBox(
            `m55cycr${round}b`,
            areaBaseBox,
          );
          const storageAfterRestart = await snapshotCycleStorage('after-restart', buildId);
          const persistedFocus = storageAfterRestart.focus;
          const modifiedPreserved = modifiedCell
            ? await waitForName(
                modifiedCell.x,
                modifiedCell.y,
                modifiedCell.z,
                'minecraft:gold_block',
              )
            : false;
          let restartSentinelsPreserved = 0;
          for (const point of cycleSentinels) {
            const probe = await inspectRawBlock(point[0], point[1], point[2]);
            if (probe.status === 200 && probe.name === 'minecraft:gold_block')
              restartSentinelsPreserved++;
          }
          const stateProbeAfterRestart = await checkStateProbe();
          const persistedOk =
            releasedBeforeRestart &&
            postRestartAreaReady &&
            persistedFocus?.status === 'complete' &&
            persistedFocus?.recorded?.cells === 37881 &&
            persistedFocus?.recorded?.confirmedCells === 37881 &&
            persistedFocus?.baseline?.state === 'complete' &&
            Number(persistedFocus?.baseline?.sameCells ?? -1) === buildCheck.baselineSame &&
            persistedFocus?.snapshot?.state === 'none' &&
            modifiedPreserved &&
            restartSentinelsPreserved === cycleSentinels.length &&
            stateProbeAfterRestart.ok;

          const demolishStartedAt = performance.now();
          const demolishReply = await post(
            `/mc/instances/${encodeURIComponent(buildId)}/demolish`,
            { operationId: `${buildId}-exact-demolish` },
          );
          const demolishOp =
            demolishReply.status === 200
              ? await waitOperation((demolishReply.body as any).id as string)
              : undefined;
          const demolishElapsedMs = performance.now() - demolishStartedAt;
          const expectedDemolishWritten =
            37881 - buildCheck.baselineSame - (modifiedCell ? 1 : 0);
          const demolishResult = (demolishOp as any)?.result;
          const demolishOk =
            demolishReply.status === 200 &&
            (demolishOp as any)?.phase === 'done' &&
            (demolishOp as any)?.kind === 'demolish' &&
            demolishResult?.kind === 'demolish' &&
            demolishResult?.writtenCells === expectedDemolishWritten &&
            demolishResult?.skippedByReason?.modified === 1 &&
            demolishResult?.skippedByReason?.['preexisting-same'] ===
              buildCheck.baselineSame &&
            demolishResult?.remainingCells === 0;
          const demolishReadback = await verifyDemolishReadback(
            `m55cycr${round}b`,
            postRestartAreaReady,
          );
          const storageAfterDemolish = await snapshotCycleStorage(
            'after-demolish',
            buildId,
          );
          const roundElapsedMs = performance.now() - roundStartedAt;

          const buildCheckOk =
            buildCheck.ok &&
            buildReadback.ok &&
            modifiedOk &&
            stateProbeBeforeRestart.ok;
          addCheck(`citadel-cycle-${round}-build`, {
            ok: buildCheckOk,
            body: {
              round,
              taskId: buildId,
              build: {
                uploadOk: buildResult.uploadOk,
                uploadError: buildResult.uploadError,
                manifestUploadMs: buildResult.manifestUploadMs,
                batchUploadMs: buildResult.batchUploadMs,
                uploadElapsedMs: buildResult.uploadElapsedMs,
                afterUploadJobMs: buildResult.afterUploadJobMs,
                buildTotalMs: buildResult.buildTotalMs,
                stats: (buildResult.job as any)?.stats,
                timings: (buildResult.job as any)?.timings,
                baselineSame: buildCheck.baselineSame,
                storage: storageAfterBuild.focus?.storage,
              },
              flush: buildResult.flush,
              readback: buildReadback,
              modifiedCell: modifiedCell ? { ...modifiedCell, key: modifiedKey, modifiedOk } : null,
              stateProbeBeforeRestart,
            },
          });
          addCheck(`citadel-cycle-${round}-restart-demolish`, {
            ok: persistedOk && demolishOk,
            body: {
              round,
              taskId: buildId,
              oldBdsStopped,
              restarted,
              reconnectedAfterRestart,
              restartElapsedMs,
              postRestartAreaReady,
              releasedBeforeRestart,
              persistedFocus,
              modifiedPreserved,
              restartSentinelsPreserved,
              stateProbeAfterRestart,
              demolishReplyStatus: demolishReply.status,
              demolishElapsedMs,
              demolishOperation: demolishOp,
              expectedDemolishWritten,
              demolishOk,
              storageAfterRestart: {
                phase: storageAfterRestart.phase,
                cycleInactiveCount: storageAfterRestart.cycleInactiveCount,
                cycleRecordBytes: storageAfterRestart.cycleRecordBytes,
                cycleInactiveRecordBytes: storageAfterRestart.cycleInactiveRecordBytes,
                globalTotalBytes: storageAfterRestart.globalTotalBytes,
              },
              storageAfterDemolish,
            },
          });
          addCheck(`citadel-cycle-${round}-readback`, {
            ok: buildReadback.ok && demolishReadback.ok,
            body: {
              round,
              taskId: buildId,
              buildReadback,
              demolishReadback,
            },
          });
          addCheck(`citadel-cycle-${round}-metrics`, {
            ok: buildResult.flush.available &&
              buildResult.flush.batchFlushCount >= 1 &&
              buildResult.flush.batchFlushCells === 37881 &&
              buildResult.flush.reportedFlushCount === buildResult.flush.batchFlushCount &&
              buildResult.flush.propertySets > 0 &&
              buildResult.flush.propertySetBytes > 0 &&
              buildResult.flush.completeFlushCount >= 1 &&
              buildResult.flush.completePropertySets > 0 &&
              buildResult.flush.completePropertySetBytes > 0,
            body: {
              round,
              taskId: buildId,
              flush: buildResult.flush,
              storageBeforeBuild,
              storageAfterBuild,
              storageAfterRestart: {
                phase: storageAfterRestart.phase,
                cycleInactiveRecordBytes: storageAfterRestart.cycleInactiveRecordBytes,
                cycleRecordBytes: storageAfterRestart.cycleRecordBytes,
                globalTotalBytes: storageAfterRestart.globalTotalBytes,
              },
              storageAfterDemolish,
              roundElapsedMs,
              buildReadbackMs: buildReadback.inspect?.elapsedMs ?? null,
              demolishReadbackMs: demolishReadback.inspect?.elapsedMs ?? null,
            },
          });

          cycleResults.push({
            round,
            taskId: buildId,
            buildOk: buildCheckOk,
            persistedOk,
            demolishOk,
            readbackOk: buildReadback.ok && demolishReadback.ok,
            uploadOk: buildResult.uploadOk,
            uploadElapsedMs: buildResult.uploadElapsedMs,
            manifestUploadMs: buildResult.manifestUploadMs,
            batchUploadMs: buildResult.batchUploadMs,
            afterUploadJobMs: buildResult.afterUploadJobMs,
            buildTotalMs: buildResult.buildTotalMs,
            restartMs: restartElapsedMs,
            demolishElapsedMs,
            buildAndDemolishMs: buildResult.buildTotalMs + restartElapsedMs + demolishElapsedMs,
            roundElapsedMs,
            stats: (buildResult.job as any)?.stats,
            timings: (buildResult.job as any)?.timings,
            flush: buildResult.flush,
            baselineSame: buildCheck.baselineSame,
            expectedDemolishWritten,
            demolishProgressTicks:
              (demolishOp as any)?.progress?.ticks ?? demolishResult?.ticks ?? null,
            buildReadbackMs: buildReadback.inspect?.elapsedMs ?? null,
            buildReadbackOk: buildReadback.ok,
            demolishReadbackMs: demolishReadback.inspect?.elapsedMs ?? null,
            demolishReadbackOk: demolishReadback.ok,
            storageBeforeBuild,
            storageAfterBuild,
            storageAfterRestart: {
              phase: storageAfterRestart.phase,
              instanceCount: storageAfterRestart.instanceCount,
              cycleInstanceCount: storageAfterRestart.cycleInstanceCount,
              cycleInactiveCount: storageAfterRestart.cycleInactiveCount,
              cycleRecordBytes: storageAfterRestart.cycleRecordBytes,
              cycleInactiveRecordBytes: storageAfterRestart.cycleInactiveRecordBytes,
              globalTotalBytes: storageAfterRestart.globalTotalBytes,
              focus: storageAfterRestart.focus,
            },
            storageAfterDemolish,
          });
        }

        // Final rebuild after the last exact demolition, proving the loop ends
        // in a fully rebuilt, readable instance instead of only deleting.
        const finalRebuildId = `${cyclePrefix}-final-rebuild-${Date.now()}`;
        const finalRebuildStartedAt = performance.now();
        const storageBeforeFinalRebuild = await snapshotCycleStorage('before-final-rebuild');
        const finalRebuildBuild = await executeCycleBuild(finalRebuildId);
        const finalRebuildValidation = validateCycleBuild(finalRebuildBuild);
        const finalRebuildReadback = finalRebuildBuild.uploadOk
          ? await verifyBuildReadback('m55cycfinal')
          : { ready: false, matched: 0, mismatched: 0, samples: ['final rebuild upload failed'], inspect: undefined, ok: false };
        const finalStateProbe = await checkStateProbe();
        const finalRebuildAreaReleased = finalRebuildReadback.ready
          ? await removeAreaAndWaitUnloaded(
              'm55cycfinal',
              citadelCenter[0],
              citadelCenter[1],
              citadelCenter[2],
            )
          : false;
        const storageAfterFinalRebuild = await snapshotCycleStorage('after-final-rebuild', finalRebuildId);
        const finalRebuildElapsedMs = performance.now() - finalRebuildStartedAt;
        addCheck('citadel-cycle-final-rebuild', {
          ok:
            finalRebuildValidation.ok &&
            finalRebuildReadback.ok &&
            finalRebuildAreaReleased &&
            finalStateProbe.ok,
          body: {
            taskId: finalRebuildId,
            build: {
              uploadOk: finalRebuildBuild.uploadOk,
              uploadError: finalRebuildBuild.uploadError,
              manifestUploadMs: finalRebuildBuild.manifestUploadMs,
              batchUploadMs: finalRebuildBuild.batchUploadMs,
              uploadElapsedMs: finalRebuildBuild.uploadElapsedMs,
              afterUploadJobMs: finalRebuildBuild.afterUploadJobMs,
              buildTotalMs: finalRebuildBuild.buildTotalMs,
              stats: (finalRebuildBuild.job as any)?.stats,
              timings: (finalRebuildBuild.job as any)?.timings,
              baselineSame: finalRebuildValidation.baselineSame,
              storage: storageAfterFinalRebuild.focus?.storage,
            },
            flush: finalRebuildBuild.flush,
            readback: finalRebuildReadback,
            areaReleased: finalRebuildAreaReleased,
            stateProbe: finalStateProbe,
            storageBeforeFinalRebuild,
            storageAfterFinalRebuild,
            finalRebuildElapsedMs,
          },
        });

        // Bounded terminal-summary retention stress: complete+demolish more
        // distinct instance ids than the default retention count and verify
        // eviction/plateau (3 citadel rounds stay below the 32-record bound).
        const retentionLimit = DEFAULT_TERMINAL_RETENTION_LIMIT;
        const retentionRounds = retentionLimit + 4;
        const retentionPrefix = `m5ret-${Date.now().toString(36)}-`;
        const retentionOrigin: [number, number, number] = [48, 20, 40];
        const retentionWorld = new Structure();
        retentionWorld.set(0, 0, 0, block('stone'));
        const retentionSeries: Array<{
          index: number;
          taskId: string;
          totalBytes: number | null;
          zeroCellCount: number;
          stressListed: number;
          buildOk: boolean;
          demolishOk: boolean;
          batchesEmpty: boolean;
        }> = [];
        let retentionAllOk = true;
        let retentionError: string | undefined;
        const retentionStartedAt = performance.now();
        for (let index = 0; index < retentionRounds; index++) {
          const taskId = `${retentionPrefix}${String(index).padStart(2, '0')}`;
          const compiled = compileBuildPlan(retentionWorld, {
            taskId,
            source: { id: 'm5-terminal-retention-fixture' },
            declaredBounds: { min: [0, 0, 0], max: [1, 1, 1] },
            origin: retentionOrigin,
            maxBatchBytes: 10_000,
          });
          const planRes = await post('/mc/plans', { plan: compiled.plan });
          if (planRes.status !== 200) {
            retentionAllOk = false;
            retentionError = `retention cycle ${index} manifest failed: ${JSON.stringify(planRes.body)}`;
            break;
          }
          const batchRes = await post(
            `/mc/plans/${encodeURIComponent(taskId)}/batches/0`,
            compiled.batches[0],
          );
          if (batchRes.status !== 200) {
            retentionAllOk = false;
            retentionError = `retention cycle ${index} batch failed: ${JSON.stringify(batchRes.body)}`;
            break;
          }
          const job = (await waitJob(taskId)) as any;
          const batchesEmpty =
            Array.isArray(job?.instance?.batches) && job.instance.batches.length === 0;
          const buildOk =
            job?.phase === 'done' &&
            job?.stats?.blocksWritten === 1 &&
            job?.stats?.verification?.requested === 'full' &&
            job?.stats?.verification?.applied === 'full' &&
            job?.stats?.verification?.checkedCells === 1 &&
            job?.stats?.verification?.failedCells === 0 &&
            batchesEmpty;
          const demolishRes = await post(
            `/mc/instances/${encodeURIComponent(taskId)}/demolish`,
            {},
          );
          const demolishOp =
            demolishRes.status === 200
              ? await waitOperation((demolishRes.body as any).id as string)
              : undefined;
          const demolishOk =
            demolishRes.status === 200 &&
            (demolishOp as any)?.phase === 'done' &&
            (demolishOp as any)?.result?.writtenCells === 1 &&
            (demolishOp as any)?.result?.remainingCells === 0;
          const listRes = await get('/mc/instances');
          const list = Array.isArray((listRes.body as { instances?: any[] } | null)?.instances)
            ? ((listRes.body as { instances: any[] }).instances)
            : [];
          const zeroCellCount = list.filter(
            (entry) => Number(entry?.recorded?.cells ?? 0) === 0,
          ).length;
          const stressListed = list.filter((entry) =>
            typeof entry?.id === 'string' && entry.id.startsWith(retentionPrefix),
          ).length;
          const totalBytes =
            typeof list[0]?.storage?.totalBytes === 'number'
              ? (list[0].storage.totalBytes as number)
              : null;
          retentionSeries.push({
            index,
            taskId,
            totalBytes,
            zeroCellCount,
            stressListed,
            buildOk,
            demolishOk,
            batchesEmpty,
          });
          if (!buildOk || !demolishOk || listRes.status !== 200) {
            retentionAllOk = false;
            retentionError = `retention cycle ${index} failed build=${buildOk} demolish=${demolishOk} list=${listRes.status}`;
            break;
          }
        }
        const retentionFinalListRes = await get('/mc/instances');
        const retentionFinalList = Array.isArray(
          (retentionFinalListRes.body as { instances?: any[] } | null)?.instances,
        )
          ? ((retentionFinalListRes.body as { instances: any[] }).instances)
          : [];
        const retentionFinalZero = retentionFinalList.filter(
          (entry) => Number(entry?.recorded?.cells ?? 0) === 0,
        );
        const retentionFinalStress = retentionFinalList.filter(
          (entry) => typeof entry?.id === 'string' && entry.id.startsWith(retentionPrefix),
        );
        const firstRetentionId = `${retentionPrefix}00`;
        const lastRetentionId = `${retentionPrefix}${String(retentionRounds - 1).padStart(2, '0')}`;
        const firstRetentionRes = await get(
          `/mc/instances/${encodeURIComponent(firstRetentionId)}`,
        );
        const lastRetentionRes = await get(
          `/mc/instances/${encodeURIComponent(lastRetentionId)}`,
        );
        const firstRetentionEvicted =
          firstRetentionRes.status === 404 ||
          (firstRetentionRes.body as { error?: { code?: string } } | null)?.error?.code ===
            'NOT_FOUND';
        const lastRetentionInstance = (lastRetentionRes.body as { instance?: any } | null)?.instance;
        const lastRetentionPresent =
          lastRetentionRes.status === 200 &&
          lastRetentionInstance?.status === 'demolished' &&
          Array.isArray(lastRetentionInstance?.batches) &&
          lastRetentionInstance.batches.length === 0;
        const retentionTotalBytesSeries = retentionSeries.map((entry) => entry.totalBytes);
        const retentionTail = retentionTotalBytesSeries
          .slice(-5)
          .filter((value): value is number => typeof value === 'number');
        const retentionPlateauSpread =
          retentionTail.length >= 2
            ? Math.max(...retentionTail) - Math.min(...retentionTail)
            : Number.POSITIVE_INFINITY;
        const retentionBoundedCounts =
          retentionFinalZero.length <= retentionLimit &&
          retentionFinalStress.length <= retentionLimit;
        const retentionOk =
          retentionAllOk &&
          retentionSeries.length === retentionRounds &&
          retentionFinalListRes.status === 200 &&
          retentionBoundedCounts &&
          firstRetentionEvicted &&
          lastRetentionPresent &&
          retentionPlateauSpread <= 256;
        const retentionElapsedMs = performance.now() - retentionStartedAt;
        addCheck('citadel-terminal-retention', {
          ok: retentionOk,
          body: {
            limit: retentionLimit,
            rounds: retentionRounds,
            allCyclesOk: retentionAllOk,
            error: retentionError,
            elapsedMs: retentionElapsedMs,
            finalZeroCellCount: retentionFinalZero.length,
            finalStressListedCount: retentionFinalStress.length,
            boundedCounts: retentionBoundedCounts,
            firstEvicted: firstRetentionEvicted,
            lastPresent: lastRetentionPresent,
            plateauSpread: retentionPlateauSpread,
            series: retentionSeries,
            firstGet: {
              status: firstRetentionRes.status,
              body: firstRetentionRes.body,
            },
            lastGet: {
              status: lastRetentionRes.status,
              body: lastRetentionRes.body,
            },
          },
        });

        const storageAfterDemolishes = cycleResults.map((entry) => entry.storageAfterDemolish);
        const inactiveSeries = storageAfterDemolishes.map(
          (snapshot) => Number(snapshot.cycleInactiveRecordBytes ?? 0),
        );
        const cycleTotalSeries = storageAfterDemolishes.map(
          (snapshot) => Number(snapshot.cycleRecordBytes ?? 0),
        );
        const globalSeries = storageAfterDemolishes.map((snapshot) =>
          typeof snapshot.globalTotalBytes === 'number' ? snapshot.globalTotalBytes : null,
        );
        const nonDecreasingNumbers = (values: Array<number | null>) =>
          values.length >= 2 &&
          values.every((value): value is number => typeof value === 'number') &&
          values.every((value, index) => index === 0 || value >= values[index - 1]!);
        const sustainedInactiveGrowth =
          nonDecreasingNumbers(inactiveSeries) &&
          inactiveSeries.length >= 2 &&
          inactiveSeries.at(-1)! > inactiveSeries[0]!;
        const sustainedCycleRecordGrowth =
          nonDecreasingNumbers(cycleTotalSeries) &&
          cycleTotalSeries.length >= 2 &&
          cycleTotalSeries.at(-1)! > cycleTotalSeries[0]!;
        const sustainedGlobalGrowth =
          nonDecreasingNumbers(globalSeries) &&
          globalSeries.length >= 2 &&
          globalSeries.at(-1)! > globalSeries[0]!;
        const flushBuilds = [
          ...cycleResults.map((entry) => ({
            label: `cycle-${entry.round}`,
            flush: entry.flush,
          })),
          { label: 'final-rebuild', flush: finalRebuildBuild.flush },
        ];
        const flushTrends = flushBuilds.map((entry) => {
          const nonEmpty = entry.flush.series.filter((record: any) => record.cells > 0);
          const bytes = nonEmpty.map((record: any) => record.propertySetBytes);
          const bytesPerCell = nonEmpty.map((record: any) =>
            record.cells > 0 ? record.propertySetBytes / record.cells : 0,
          );
          const monotonicBytes =
            bytes.length >= 2 &&
            bytes.every((value: number, index: number) => index === 0 || value >= bytes[index - 1]!);
          const monotonicBytesPerCell =
            bytesPerCell.length >= 2 &&
            bytesPerCell.every(
              (value: number, index: number) => index === 0 || value >= bytesPerCell[index - 1]!,
            );
          const firstBytes = bytes[0] ?? 0;
          const lastBytes = bytes.at(-1) ?? 0;
          const firstBytesPerCell = bytesPerCell[0] ?? 0;
          const lastBytesPerCell = bytesPerCell.at(-1) ?? 0;
          return {
            label: entry.label,
            flushCount: entry.flush.batchFlushCount,
            cellsPerFlush: nonEmpty.map((record: any) => record.cells),
            msPerFlush: nonEmpty.map((record: any) => record.ms),
            propertySetBytesPerFlush: bytes,
            propertySetBytesPerCell: bytesPerCell.map((value: number) =>
              Number(value.toFixed(3)),
            ),
            propertySetsPerFlush: nonEmpty.map((record: any) => record.propertySets),
            totalPropertySets: entry.flush.propertySets,
            totalPropertySetBytes: entry.flush.propertySetBytes,
            completePropertySetBytes: entry.flush.completePropertySetBytes,
            firstPropertySetBytes: firstBytes,
            lastPropertySetBytes: lastBytes,
            firstPropertySetBytesPerCell: Number(firstBytesPerCell.toFixed(3)),
            lastPropertySetBytesPerCell: Number(lastBytesPerCell.toFixed(3)),
            monotonicBytes,
            monotonicBytesPerCell,
          };
        });
        // Full-record rewrites persist roughly the entire growing record on
        // every flush. Accept incremental strategies whose per-flush bytes do
        // not simultaneously grow monotonically and explode per cell.
        const sustainedFlushGrowth = flushTrends.some(
          (trend) =>
            trend.monotonicBytes &&
            trend.lastPropertySetBytes > trend.firstPropertySetBytes * 2 &&
            trend.lastPropertySetBytesPerCell > trend.firstPropertySetBytesPerCell * 2,
        );
        const withinRetentionBound = storageAfterDemolishes.every(
          (snapshot) => Number(snapshot.cycleInactiveCount ?? 0) <= retentionLimit,
        );
        const boundedTerminalRetentionOk = retentionOk && withinRetentionBound;
        const growth = {
          sequence: [...cycleResults.map((entry) => `cycle-${entry.round}`), 'final-rebuild'],
          storageAfterDemolish: storageAfterDemolishes.map((snapshot) => ({
            phase: snapshot.phase,
            cycleInstanceCount: snapshot.cycleInstanceCount,
            cycleInactiveCount: snapshot.cycleInactiveCount,
            cycleRecordBytes: snapshot.cycleRecordBytes,
            cycleInactiveRecordBytes: snapshot.cycleInactiveRecordBytes,
            cycleCompleteRecordBytes: snapshot.cycleCompleteRecordBytes,
            globalTotalBytes: snapshot.globalTotalBytes,
          })),
          inactiveRecordBytesSeries: inactiveSeries,
          cycleRecordBytesSeries: cycleTotalSeries,
          globalTotalBytesSeries: globalSeries,
          sustainedInactiveGrowth,
          sustainedCycleRecordGrowth,
          sustainedGlobalGrowth,
          retentionLimit,
          withinRetentionLimit: withinRetentionBound,
          retentionStress: {
            ok: retentionOk,
            rounds: retentionRounds,
            finalZeroCellCount: retentionFinalZero.length,
            finalStressListedCount: retentionFinalStress.length,
            firstEvicted: firstRetentionEvicted,
            lastPresent: lastRetentionPresent,
            plateauSpread: retentionPlateauSpread,
            elapsedMs: retentionElapsedMs,
            totalBytesSeries: retentionTotalBytesSeries,
            zeroCellCountSeries: retentionSeries.map((entry) => entry.zeroCellCount),
            stressListedSeries: retentionSeries.map((entry) => entry.stressListed),
          },
          flushTrends,
          sustainedFlushGrowth,
          totalCycleBuildMs: cycleResults.reduce(
            (total, entry) => total + entry.buildTotalMs,
            0,
          ),
          totalCycleDemolishMs: cycleResults.reduce(
            (total, entry) => total + entry.demolishElapsedMs,
            0,
          ),
          totalCycleRestartMs: cycleResults.reduce(
            (total, entry) => total + entry.restartMs,
            0,
          ),
          totalFinalRebuildMs: finalRebuildElapsedMs,
          totalBenchmarkMs: performance.now() - cycleRunStart,
        };
        addCheck('citadel-cycle-growth', {
          ok: boundedTerminalRetentionOk && !sustainedFlushGrowth,
          body: growth,
        });
        addCheck('citadel-cycle-storage-growth', {
          ok: boundedTerminalRetentionOk,
          body: {
            suffix:
              'three citadel rounds grow within bounded retention window; count eviction is proven by the 36-id retention stress',
            sustainedInactiveGrowth,
            sustainedCycleRecordGrowth,
            sustainedGlobalGrowth,
            withinRetentionLimit: withinRetentionBound,
            retentionLimit,
            retentionStressOk: retentionOk,
            retentionStress: growth.retentionStress,
            inactiveRecordBytesSeries: inactiveSeries,
            cycleRecordBytesSeries: cycleTotalSeries,
            globalTotalBytesSeries: globalSeries,
            seriesNotes:
              'Fresh instance ids retain terminal summaries until maxTerminalRecords/terminalRetentionTicks evict them; 3 rounds < default cap 32, so eviction is checked by saturation stress.',
          },
        });
        addCheck('citadel-cycle-flush-growth', {
          ok: !sustainedFlushGrowth,
          body: {
            sustainedFlushGrowth,
            flushTrends,
          },
        });
        (result.citadel as any).cycles = {
          rounds: cycleRounds,
          permissionsExplicit: {
            build: true,
            overwrite: true,
            demolish: true,
            restore: true,
            clear: true,
          },
          isolatedNewWorld: true,
          source: 'buildings/vermilion-citadel',
          origin: manifest.origin,
          stateProbe,
          modifiedCell,
          results: cycleResults,
          finalRebuild: {
            taskId: finalRebuildId,
            buildOk:
              finalRebuildValidation.ok &&
              finalRebuildReadback.ok &&
              finalRebuildAreaReleased &&
              finalStateProbe.ok,
            uploadElapsedMs: finalRebuildBuild.uploadElapsedMs,
            afterUploadJobMs: finalRebuildBuild.afterUploadJobMs,
            buildTotalMs: finalRebuildBuild.buildTotalMs,
            finalRebuildElapsedMs,
            stats: (finalRebuildBuild.job as any)?.stats,
            timings: (finalRebuildBuild.job as any)?.timings,
            flush: finalRebuildBuild.flush,
            readback: finalRebuildReadback,
            stateProbe: finalStateProbe,
            storageAfter: storageAfterFinalRebuild,
          },
          growth,
          retention: {
            limit: retentionLimit,
            rounds: retentionRounds,
            ok: retentionOk,
            elapsedMs: retentionElapsedMs,
            finalZeroCellCount: retentionFinalZero.length,
            finalStressListedCount: retentionFinalStress.length,
            firstEvicted: firstRetentionEvicted,
            lastPresent: lastRetentionPresent,
            plateauSpread: retentionPlateauSpread,
            totalBytesSeries: retentionTotalBytesSeries,
            zeroCellCountSeries: retentionSeries.map((entry) => entry.zeroCellCount),
            stressListedSeries: retentionSeries.map((entry) => entry.stressListed),
          },
        };
      }
    }
    result.checks = checks;
    await writeFile(join(config.workDir, 'cli.log'), scrub(cli.log(), token)).catch(() => undefined);
  } catch (error) {
    result.reason = result.reason ?? safeMessage(error);
  } finally {
    if (cli) await cli.stop(config.stopTimeoutMs).catch(() => false);
    await bds.stopGracefully(config.stopTimeoutMs).catch(() => false);
    if (cli) {
      result.cli = { logTail: scrub(cli.log(), token).split(/\r?\n/).slice(-20) };
    }
    const quitCorrectly = /Quit correctly/i.test(bds.getLog()) && bdsLogs.every((log) => /Quit correctly/i.test(log));
    result.bds = {
      started: true,
      quitCorrectly,
      stillRunning: bds.stillRunning,
      logTail: bds.tail(30),
      promiseRejections: extractPromiseRejections([...bdsLogs, bds.getLog()].join('\n'), token),
    };
    result.checks = checks;
    const allChecksOk = Object.values(checks).every((check) => check.ok);
    result.ok = allChecksOk && !result.reason && quitCorrectly && !bds.stillRunning;
    if (!result.ok && !result.reason) {
      if (!allChecksOk) {
        const failed = Object.entries(checks)
          .filter(([, check]) => !check.ok)
          .map(([name]) => name);
        result.reason = `failed checks: ${failed.join(', ')}`;
      } else if (!quitCorrectly) result.reason = 'BDS did not stop with Quit correctly';
      else result.reason = 'BDS did not exit after normal stop';
    }
    await writeFile(join(config.workDir, 'bds.log'), scrub(bds.getLog(), token)).catch(() => undefined);
    result.cleanup = bds.stillRunning || config.keep ? 'kept' : 'removed';
  }
  return result;
}

async function runInside(workDir: string): Promise<number> {
  const configPath = join(workDir, 'm5-config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as InsideConfig;
  const token = process.env.BEWRIGHT_TOKEN ?? '';
  if (token.length < 32) {
    const failure = {
      ok: false,
      mode: config.mode,
      reason: 'BEWRIGHT_TOKEN missing or shorter than 32 characters',
      cleanup: 'removed',
      tokenExported: false,
    };
    await writeFile(join(workDir, 'result.json'), `${JSON.stringify(failure, null, 2)}\n`);
    return 1;
  }
  let result: Record<string, unknown>;
  try {
    result =
      config.mode === 'probe'
        ? await insideProbe(config, token)
        : await insideIntegration(config, token);
  } catch (error) {
    result = {
      ok: false,
      mode: config.mode,
      reason: safeMessage(error),
      cleanup: 'removed',
      tokenExported: false,
    };
  }
  result.workDir = config.workDir;
  result.bdsDir = config.bdsDir;
  result.port = config.port;
  result.pack = config.pack;
  result.cleanup = result.cleanup ?? (config.keep ? 'kept' : 'removed');
  const serialized = scrub(`${JSON.stringify(result, null, 2)}\n`, token);
  await writeFile(join(workDir, 'result.json'), serialized);
  // Host removes result file; inside stdout is minimal and token-free.
  return result.ok === true ? 0 : 1;
}

async function removeTokenFiles(workDir: string): Promise<void> {
  const configPath = join(workDir, 'm5-config.json');
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8')) as InsideConfig;
    await rm(join(config.bdsDir, 'config', config.pack.moduleUuid, 'secrets.json'), {
      force: true,
    });
  } catch {
    // ignore
  }
}

async function hostMain(options: Options): Promise<number> {
  if (process.getuid?.() === 0) {
    throw new Error('拒绝以 root 运行 M5 脚本；请用普通用户执行（仅 sudo -n unshare 在隔离 netns 内使用）');
  }
  if (!options.sudoNetns) {
    // The host tool always needs a private netns; direct unshare is not available here.
    const probe = spawnSync('unshare', ['--net', 'true'], { encoding: 'utf8', timeout: 5000 });
    if (probe.status !== 0) {
      throw new Error(
        '无法以非特权创建私有 network namespace（unshare -n 失败）；请显式使用 --sudo-netns，脚本只在 sudo -n unshare --net 内启用 lo 并切回普通用户。',
      );
    }
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('无法读取当前 uid/gid');
  const token = randomBytes(32).toString('base64url');
  if (token.length < 32) throw new Error('生成的 BEWRIGHT_TOKEN 长度不足 32');
  if (options.mode === 'integration') {
    const buildScript = join(REPO_ROOT, 'apps', 'addon', 'build.ts');
    const cli = join(REPO_ROOT, 'dist', 'cli', 'index.js');
    if (!existsSync(buildScript) || !existsSync(cli)) {
      throw new Error(
        `M5 正式联调依赖尚未就绪：需要 ${buildScript} 与 ${cli}（CLI connect 子命令）。\n` +
          '等待同事完成 apps/addon/build.ts 与 `bun dist/cli/index.js connect --port 4100` 后，执行：\n' +
          '  bun --conditions=bewright-src tools/bedrock-smoke/m5.ts --mode integration --sudo-netns',
      );
    }
  }
  const hostNetns = readlinkSync('/proc/self/ns/net');
  let prepared: Awaited<ReturnType<typeof prepareWorkspace>> | undefined;
  try {
    prepared = await prepareWorkspace(options, token);
    const launch = options.sudoNetns
      ? {
          command: 'sudo',
          args: [
            '-n',
            '/usr/bin/unshare',
            '--net',
            '/bin/sh',
            '-c',
            NETNS_WRAPPER,
            'm5-wrapper',
            hostNetns,
            String(uid),
            String(gid),
            prepared.workDir,
            SCRIPT_PATH,
            REPO_ROOT,
          ],
        }
      : {
          command: 'unshare',
          args: [
            '--net',
            '/bin/sh',
            '-c',
            NETNS_WRAPPER,
            'm5-wrapper',
            hostNetns,
            String(uid),
            String(gid),
            prepared.workDir,
            SCRIPT_PATH,
            REPO_ROOT,
          ],
        };
    if (!options.sudoNetns) {
      // Non-privileged unshare cannot ip link set lo up; fail early rather than
      // attempting to modify anything.
      throw new Error('普通用户无法在 private netns 内启用 lo；需要 --sudo-netns（sudo -n unshare --net，随后 setpriv 回落到普通用户）。');
    }
    let stdout = '';
    let stderr = '';
    const code = await new Promise<number>((resolveExit) => {
      const child = spawn(launch.command, launch.args, {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.once('error', (error) => {
        stderr += `${safeMessage(error)}\n`;
        resolveExit(1);
      });
      child.once('close', (exitCode) => resolveExit(exitCode ?? 1));
      child.stdin.write(`${token}\n`);
      child.stdin.end();
    });
    let result: Record<string, unknown>;
    const resultPath = join(prepared.workDir, 'result.json');
    if (existsSync(resultPath)) {
      result = JSON.parse(await readFile(resultPath, 'utf8')) as Record<string, unknown>;
    } else {
      result = {
        ok: false,
        mode: options.mode,
        reason: `inside M5 supervisor exited ${code} without result.json`,
        cleanup: options.keep ? 'kept' : 'removed',
        tokenExported: false,
      };
    }
    result.host = {
      wrapperExit: code,
      stdoutTail: scrub(stdout, token).split(/\r?\n/).filter(Boolean).slice(-10),
      stderrTail: scrub(stderr, token).split(/\r?\n/).filter(Boolean).slice(-10),
    };
    result.isolation = {
      hostNetns,
      mechanism: 'sudo -n /usr/bin/unshare --net -> verify netns differs/only lo/no routes -> ip link set lo up -> setpriv uid/gid -> same netns BDS+CLI+HTTP',
      uid,
      gid,
      loopbackEnabledInsidePrivateNetns: true,
    };
    result.tokenEnv = { name: 'BEWRIGHT_TOKEN', length: token.length, recorded: false };
    result.pack = { ...(result.pack as Record<string, unknown> | undefined), ...(prepared.config.pack as unknown as Record<string, unknown>) };
    if (prepared.config.implementation) result.implementation = prepared.config.implementation;
    // Never retain token-bearing secrets file, even with --keep.
    await removeTokenFiles(prepared.workDir).catch(() => undefined);
    const stillRunning = Boolean(
      (result.bds as { stillRunning?: unknown } | undefined)?.stillRunning,
    );
    const workDirKept = result.cleanup === 'kept' || stillRunning || options.keep;
    if (!workDirKept) {
      await rm(prepared.workDir, { recursive: true, force: true }).catch(() => undefined);
      result.workDir = null;
      result.bdsDir = null;
      result.cleanup = 'removed';
    } else {
      result.workDir = prepared.workDir;
      result.bdsDir = prepared.bdsDir;
      result.cleanup = 'kept';
    }
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printHumanM5(result);
    }
    return result.ok === true ? 0 : 1;
  } catch (error) {
    if (prepared) {
      await removeTokenFiles(prepared.workDir).catch(() => undefined);
      if (!options.keep) await rm(prepared.workDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    // token only exists in local variables and inside the private child env
  }
}

function printHumanM5(result: Record<string, unknown>): void {
  console.log(`M5 ${String(result.mode)} ${result.ok === true ? '通过' : '失败'}`);
  if (result.reason) console.log(`原因: ${String(result.reason)}`);
  if (result.port) console.log(`端口: ${String(result.port)}`);
  if (result.pack) console.log(`行为包: ${JSON.stringify(result.pack)}`);
  if (result.probe) console.log(`探针: ${JSON.stringify(result.probe)}`);
  if (result.checks) {
    for (const [name, value] of Object.entries(result.checks as Record<string, { ok?: boolean }>)) {
      console.log(`  ${name}: ${value.ok ? 'ok' : 'FAILED'}`);
    }
  }
  if (result.bds) console.log(`BDS: ${JSON.stringify(result.bds)}`);
  if (result.cleanup) console.log(`清理: ${String(result.cleanup)}`);
  if (result.workDir) console.log(`临时目录: ${String(result.workDir)}`);
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if (options.insideDir) return runInside(options.insideDir);
  return hostMain(options);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
