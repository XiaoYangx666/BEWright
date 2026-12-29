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
import { randomBytes } from 'node:crypto';
import { existsSync, readlinkSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeNbtLittle, encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import { createBedrockWorld } from '@bewright/world/bedrock';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..', '..');
const DEFAULT_BDS_SOURCE = '/srv/game/server2';
const TEMP_ROOT = '/tmp/opencode';
const DEFAULT_PORT = 4100;
const RESERVED_PORTS = new Set([
  19132, 19133, 19134, 19135, 19136, 19137, 19138, 19139, 19140, 31000, 31003,
]);
const PROBE_PACK_UUID = 'a0bd6117-e933-4fbe-a5a8-1150756af567';
const PROBE_MODULE_UUID = '40284bf5-6b38-44a0-90f0-b8f30d0fc8dc';
const WORLD_FOLDER = 'bewright-m5-smoke';
const PACK_FOLDER = 'bewright_m5_pack';

type Mode = 'probe' | 'integration';

interface Options {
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
        bewrightBounds: '{"min":[-64,0,-64],"max":[64,100,64]}',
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
  const bds = spawnBds(config);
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
    await send('fill 4 10 4 6 11 6 minecraft:gold_block');
    await sleep(1000);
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
    const inspect = await post('/mc/inspect', {
      dimension: 'overworld',
      min: [4, 10, 4],
      max: [7, 12, 7],
    });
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
            typeof (block as { name?: unknown }).name === 'string' &&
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
    const quitCorrectly = /Quit correctly/i.test(bds.getLog());
    result.bds = {
      started: true,
      quitCorrectly,
      stillRunning: bds.stillRunning,
      logTail: bds.tail(30),
      promiseRejections: extractPromiseRejections(bds.getLog(), token),
    };
    result.checks = checks;
    const allChecksOk = Object.values(checks).every((check) => check.ok);
    result.ok = allChecksOk && quitCorrectly && !bds.stillRunning;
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
