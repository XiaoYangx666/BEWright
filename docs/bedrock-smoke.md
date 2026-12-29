# 隔离 BDS smoke 验证（M1 内存模型 / M2 放置 / M3 程序化迷宫 / M4 动态程序 / M5 真实连接）

本工具对应[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)的隔离 BDS 验收，共用同一套安全隔离与临时世界框架：

- **默认（M1）**：同一份 `examples/demo-arch/building.ts` 在 Bun 与隔离 BDS 中以 `height=4`、`height=7` 生成一致的内存模型，并记录行为包大小与依赖图，确认未带入 Node/Bun 内置模块、预览器、LevelDB、BEGame 或 `server-net`。
- **`--placement`（M2）**：真实调用 `@bewright/bedrock` 的 `startBuild`，在隔离新世界中跨区块负坐标放置 height 4/7，逐格回读真实方块，验证留空不动、显式空气清除、越界/无效状态零写入、取消后停止与重开、写入上界 `[min,max)` 预检回归，并记录 `dimension.heightRange` 原始值、`getBlock` 读取边界与原生 `dimension.fillBlocks` 写入边界探针。
- **`--maze`（M3）**：真实调用 `examples/procedural-maze/building.ts`（`defineSteppedBuilding`）与 `@bewright/bedrock` 的 `startBuild`，在不同种子/尺寸跨区块负坐标及平移站点回读逐格紧凑编码，验证 BFS/锚点、计算中取消零写入、写入取消、并发单 job 轮转与共享预算，并记录 tick、每 tick 最大写入量、模型格数及 Bun 本地生成耗时（明确非游戏内计时）。
- **`--program`（M4）**：行为包只含通用 scriptevent 接收器；`worldLoad` ready 后宿主经 BDS stdin 控制台 `scriptevent bewright:program` 分块传入两段未打包程序 JSON 与测试场景，脚本现场 `parseProgram` + `startBuild`，逐格/锚点对照 Bun，验证非法版本/指令、执行超限零写入与计算取消。
- **M5（独立工具 `m5.ts`）**：在私有 network namespace 内以普通用户启动 BDS、官方 Addon 构建产物、CLI `connect` 桥和本机 Agent HTTP 客户端；验证 Beta APIs、`@minecraft/server-net`/`@minecraft/server-admin` 加载、`SecretString` Authorization、真实 WebSocket/HTTP 鉴权，以及 `/mc/*` 全部接口、逐格回读、取消、越界、重复 ID/幂等重放与断线重连。

它不替代[游戏验收](game-acceptance.md)中的客户端加载与外观/通行观察。

## 文件

| 文件 | 职责 |
|---|---|
| `tools/bedrock-smoke/run.ts` | 宿主脚本：本地模型、Bun 打包、依赖图检查、隔离检查、临时世界启动/正常停止 BDS、日志解析与逐格/行为比对 |
| `tools/bedrock-smoke/game-entry.ts` | M1 行为包入口：`worldLoad` 后调用 `@bewright/runtime` 的 `generateBuilding`，输出规范化逐格日志 |
| `tools/bedrock-smoke/placement-entry.ts` | M2 行为包入口：调用 `startBuild`，管理临时 tickingarea、哨兵填充、成功/失败/取消作业并回读真实方块 |
| `tools/bedrock-smoke/placement-layout.ts` | M1/M2 共用的纯布局：两处跨区块负坐标站点、tickingarea、限制与哨兵方块 |
| `tools/bedrock-smoke/placement-cases.ts` | M2 额外可信建筑：显式空气探针与无效方块状态探针 |
| `tools/bedrock-smoke/normalize.ts` | 宿主与游戏共用的纯函数规范化：排序参数/状态、把每个非 VOID 格（含显式空气）编码为稳定 JSON 元组 |
| `tools/bedrock-smoke/program-shared.ts` | M4 共享纯常量/类型：scriptevent 协议前缀、包配置、字符编码、plan 结构（不含任何程序文本） |
| `tools/bedrock-smoke/program-plan.ts` | 仅宿主的 M4 程序文本与测试计划：两段动态程序 JSON、非法/超限/取消场景、tickingarea 与 base64url 分块编码 |
| `tools/bedrock-smoke/program-entry.ts` | M4 通用行为包脚本：订阅 `scriptEventReceive` 重组 plan，按场景现场 `parseProgram` + `startBuild`、回读与取消 |
| `tools/bedrock-smoke/program-eval.ts` | M4 宿主解析/本地校验/评估：本地同步模型与锚点、BDS 逐格/锚点对比、错误与零写入断言 |
| `tools/bedrock-smoke/maze-layout.ts` | M3 共享纯布局：迷宫参数集、跨区块/平移站点、tickingarea、限制与单字符方块编码 |
| `tools/bedrock-smoke/maze-entry.ts` | M3 行为包入口：分步生成、tickingarea、哨兵预填、紧凑行扫描、取消与并发调度实测 |
| `tools/bedrock-smoke/maze-eval.ts` | M3 宿主解析/评估：本地迷宫整盒/BFS/锚点校验、`generateBuildingSteps` 逐步计时与同步结果比对、chunk/byteLength 占用统计、BDS 回读对比、取消与并发断言 |
| `tools/bedrock-smoke/m5.ts` | M5 独立工具：宿主创建临时环境，经私有 netns + `lo` 启用 + 普通用户运行；`--mode probe` 最小 Beta 模块/WS/HTTP 探针，`--mode integration` 正式 Addon/CLI/HTTP 全链路验收 |
| `tools/bedrock-smoke/m5-probe-entry.ts` | M5 最小探针行为包脚本：验证 `variables`/`secrets`、`SecretString` HTTP/WS 认证头、`worldLoad` 与 tickingarea/生成点回读 |

## 用法

在仓库根执行：

```sh
# M1 默认：内存模型逐格一致（保持原路径）
bun --conditions=bewright-src tools/bedrock-smoke/run.ts --sudo-netns

# M2：真实放置、回读、零写入与取消/重开
bun --conditions=bewright-src tools/bedrock-smoke/run.ts --placement --sudo-netns

# M3：程序化迷宫分步生成、回读、取消与并发
bun --conditions=bewright-src tools/bedrock-smoke/run.ts --maze --sudo-netns

# M4：同会话动态传入两段新程序并现场 parseProgram + startBuild
bun --conditions=bewright-src tools/bedrock-smoke/run.ts --program --sudo-netns

# M5 探针：最小 Beta 模块 / server-net WS+HTTP / SecretString 认证头 / 新世界
bun --conditions=bewright-src tools/bedrock-smoke/m5.ts --mode probe --sudo-netns

# M5 正式联调（需要 workspace 已有 apps/addon/build.ts 与 dist/cli/index.js connect）
bun --conditions=bewright-src tools/bedrock-smoke/m5.ts --mode integration --sudo-netns --json
```

- 本机直接 `unshare -n` 返回 `Operation not permitted`，因此需要 `--sudo-netns`：脚本只用 `sudo -n /usr/bin/unshare` 创建私有 network namespace，并在执行 BDS 前用 `--setgid/--setuid` 切回当前普通用户的 uid/gid。
- 若当前环境允许非特权 `unshare -n`，去掉 `--sudo-netns` 即可。
- 若缺少工作区依赖或构建产物（如 `@bewright/runtime`、`@bewright/bedrock`），先执行：

  ```sh
  bun install && bun run build
  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --placement --sudo-netns
  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --maze --sudo-netns
  bun --conditions=bewright-src tools/bedrock-smoke/run.ts --program --sudo-netns
  ```

  缺少依赖时脚本在启动 BDS 前失败，不会退回未隔离启动。M1 入口要求 `generateBuilding(definition, params)` 返回 `{ world, bounds, args }`；M2 入口需要 `@bewright/bedrock` 导出 `startBuild`；M3 还需要 `examples/procedural-maze/building.ts` 默认导出与 `anchors`/分步生成/调度接口；M4 需要 `@bewright/runtime` 导出 `parseProgram(text, limits)`，缺失时在启动 BDS 前报告并退出。

常用选项：

| 选项 | 说明 |
|---|---|
| `--placement` | 切换到 M2 放置验证；默认仍为 M1 内存模型验证 |
| `--maze` | 切换到 M3 程序化迷宫验证；与 `--placement`/`--program` 互斥 |
| `--program` | 切换到 M4 动态程序验证；与 `--placement`/`--maze` 互斥 |
| `--bundle-only` | 只做本地模型、Bun 打包、依赖检查与包大小记录，不启动 BDS；**不构成 BDS 验收** |
| `--json` | 输出机器可读结果（含依赖图、包大小、BDS 证据、逐格比对、M2 各检查项与 SHA-256） |
| `--keep` | 保留本次新建的 `/tmp/opencode/bewright-m{1,2}-smoke-*` 目录与 `bds.log` 供排查 |
| `--bds-source DIR` | 只读复制的 BDS 源目录，默认 `/srv/game/server2` |
| `--port N` | 指定隔离 BDS 端口（仍需空闲且避开保留端口） |
| `--startup-timeout-ms N` | 等待 `Server started` 超时，默认 `90000` |
| `--script-timeout-ms N` | 等待完成标记（M1 `BEWRIGHT_M1|done|` / M2 `BEWRIGHT_M2|complete|` / M3 `BEWRIGHT_M3|complete|` / M4 `BEWRIGHT_M4|complete|`）超时；默认 `30000`，M3/M4 未显式指定时自动用 `120000` |

M3 脚本阶段在本机实测约 26 秒（约 520 tick @20tps），默认 `120000ms` 约有 4.5 倍余量；更慢的机器可显式传 `--script-timeout-ms 240000`。
| `--stop-timeout-ms N` | 发送 `stop` 后等待正常退出超时，默认 `60000` |

退出码：`0` 通过（或 `--bundle-only` 构建通过）、`1` 失败、`2` 隔离检查阻断（未启动 BDS）。

M5 独立工具常用选项：

| 选项 | 说明 |
|---|---|
| `--mode probe\|integration` | 默认 `probe`；`integration` 要求仓库已有 `apps/addon/build.ts` 与 `dist/cli/index.js`，缺失时在启动 BDS 前直接报缺失路径与后续命令 |
| `--sudo-netns` | 显式允许 `sudo -n /usr/bin/unshare --net` 创建私有 netns；只有在该私有 netns 内才启用 `lo`，随后用 `setpriv` 切回当前普通 uid/gid 运行 BDS/CLI/HTTP/Agent |
| `--port N` | 隔离 netns 内 CLI/HTTP/WebSocket 端口，默认 `4100`；BDS 游戏端口自动另选（`20100..20250` 中避开 API 端口与保留端口） |
| `--bds-source DIR` | 只读复制 BDS 静态文件的源目录，默认 `/srv/game/server2` |
| `--startup-timeout-ms` / `--script-timeout-ms` / `--stop-timeout-ms` / `--http-timeout-ms` | 启动、探针/联调、正常 stop、单次 HTTP 超时 |
| `--keep` / `--json` | 保留临时目录（仍会先删除含令牌的 `secrets.json`，日志已脱敏）/ 输出机器可读 JSON |

M5 只用 `sudo -n unshare --net` 取得私有网络命名空间，绝不在宿主 netns 启用 `lo` 或改宿主机网络；BDS/CLI/HTTP 都在同一私有 netns 内以普通用户运行。临时 token 用 `crypto.randomBytes(32).toString('base64url')` 生成（43 字符），只经 stdin 传入私有子进程环境 `BEWRIGHT_TOKEN` 与临时 `secrets.json`（`0600`），不写入日志、不进入 argv、不落到报告，即使 `--keep` 也会清理 `secrets.json`。

## 行为包打包与依赖检查

- 唯一 external 为 `@minecraft/server`；`Bun.build` 使用 `target: "browser"`、`format: "esm"`、`conditions: ["bewright-src"]`、`metafile: true`，不写入仓库文件。
- M1 入口直接 import 同一份 `examples/demo-arch/building.ts`（以仓库约定的 `.js` 说明符解析到该 `.ts` 源文件，metafile 中可见真实输入路径）和 `@bewright/runtime`。
- M2 入口同样直接 import `examples/demo-arch/building.ts`，并 import `@bewright/bedrock` 的 `startBuild`。
- M3 入口直接 import `examples/procedural-maze/building.ts`（`.js` 说明符解析到同一 `.ts`）与 `@bewright/bedrock` 的 `startBuild`。
- M4 入口只 import `@bewright/runtime` 命名空间（现场取 `parseProgram`）与 `@bewright/bedrock` 的 `startBuild`；程序文本与场景只在宿主 `program-plan.ts`，不进入行为包。构建时额外检查 bundle 文本不含 `m4-layer-windows`/`m4-random-grid`/`m4-invalid-*`/`unknown_instruction` 等程序标记，违者失败。
- 产物写到临时目录的行为包：`manifest.json` + `scripts/main.js`，通过独立新世界的 `world_behavior_packs.json` 与该世界的 `behavior_packs/` 激活。
- 宿主从 metafile 记录输入模块图，并检查：
  - 打包产物保留的导入说明符必须且只能是 `@minecraft/server`；
  - 禁止 Node/Bun 内置模块、`require()`、`@bewright/preview`、`@bewright/leveldb`、`@bewright/world`、`three`、`@begame/*`、`@minecraft/server-net`、`@minecraft/server-ui` 等依赖；
  - 结果记录 manifest/脚本字节数与总大小（`pack.totalBytes`、`pack.scriptBytes`、`pack.manifestBytes`）。

## M1：内存模型流程与比对

`game-entry.ts` 订阅 `world.afterEvents.worldLoad`，只执行一次：

1. 对高度 4、7 调用 `generateBuilding(arch, { height })`，由共用 `normalizeGenerated()` 规范化 `{ args, bounds, cells }`。
2. `forEach` 遍历所有已写格（包含显式空气，忽略 VOID），每格输出稳定 JSON 元组 `[x,y,z,blockName,statesSortedByKey]`，并按坐标排序。
3. 日志标记：
   - `BEWRIGHT_M1|meta|<height>|{"args":...,"bounds":...,"cellCount":...}`
   - `BEWRIGHT_M1|cell|<height>|[x,y,z,"minecraft:...",{...}]`
   - `BEWRIGHT_M1|height|<height>|ok|<count>`（出错为 `...|error|<JSON 错误>`）
   - `BEWRIGHT_M1|done|ok|2`（成功标记）

宿主用 Bun 进程内同一 `@bewright/runtime` 计算本地模型，与 BDS 日志按高度逐一比较 `args`、`bounds`、格数，并对排序后的逐格数据做精确数组比较与记录 SHA-256。通过要求两个高度全部一致、出现 `BEWRIGHT_M1|done|ok|2`、无脚本/内容错误。

## M2：真实放置流程与比对

`placement-entry.ts` 在 `worldLoad` 后顺序执行，全部在本次新建世界的独立临时目录中：

1. **worldLoad 与 heightRange 读取边界**：记录 `dimension.id`、`worldLoad` 事件与 `dimension.heightRange` 原始 `{min,max}`；在已加载区块实际读取 min/min-1 与 max/max+1，区分 `block`、`null` 与越界异常，只推导**读取**边界（`readMaxInclusive`）。
2. **临时 tickingarea 与区块就绪**：添加 3 个临时 tickingarea（覆盖负数与跨界站点），逐 tick 探测 `getBlock` 直到站点/探针区块真实可读，并记录 `ticksWaited`；超时则以错误标记结束，不会在未加载区域静默写入。
3. **原生 `dimension.fillBlocks` 写入上下界探针**：在已加载临时区块内选未与其他站点重叠的列 `x=14,z=14`，对 `max-1`、`max`、`max+1`、`min`、`min-1` 各格先读取原方块，再用原生 `new BlockVolume(loc, loc)` 单格 `dimension.fillBlocks` 填入一个与原值不同的普通方块（`gold_block`/`stone`），捕获返回值与异常，立即读回并等待 1 tick 再读回，记录 `readBefore`、`fill`（成功/异常与 capacity）、`readAfterCall`、`readAfterTick` 与 `effectiveWrite`。宿主据此汇总 `heightWriteBoundary.effectiveUpper`，不依赖 SDK 推断原生结果。
4. **SDK 写入上界 `[min,max)` 回归**：在已加载临时区块 `x=14,z=13` 先把 `max-1` 格（y=319）置为哨兵 `minecraft:gold_block`，`max` 格（y=320）保持原值，记录两格初始方块；用两格建筑 `WRITE_MAX_BOUNDARY_PROBE`（local y=0、1）放在 `origin={x:14,y:max-1,z:13}`，`allowedBounds` 向上覆盖到 y=320（`max y = origin.y + 2`），调用真实 `startBuild`。断言：必须返回 `INVALID`、`fillCalls=0`、`blocksWritten=0`、且 `max-1` 原哨兵与 `max` 格在等待 1 tick 后均未变化。宿主同时校验 start 记录中的 `allowedBounds` 确实包含两格。
5. **哨兵预填**：以 `fill` 命令把每个测试盒完整填成 `minecraft:gold_block`，后续扫描只输出非哨兵格并给出 `scan` 总数，用于同时验证“写入格正确”与“未写格（留空）保持哨兵不动”。
6. **两处跨区块负坐标成功放置**（`limits: {blocksPerTick:16,callsPerTick:4,maxChunkRetries:10,maxBlocks:1000}`）：
   - `height4`：`origin {-4,0,-4}`，`allowedBounds [-4,0,-4]..[5,8,3]`，在 x/z 两轴跨 0 区块边界且含负坐标；
   - `height7`：`origin {-36,0,-36}`，`allowedBounds [-36,0,-36]..[-27,8,-29]`，跨 -32 区块边界；
   - 作业完成后记录 `job.done` 的 `{bounds, stats:{blocksWritten,fillCalls,retries,ticks}}`，并扫描整个测试盒逐格回读真实方块；
   - 宿主校验 `bounds` 等于源模型占用格的世界包围盒（半开）、`stats.blocksWritten` 与 `progress.blocksWritten/totalBlocks` 等于源模型格子数、`stats.retries=0`、回读格类型及源模型显式指定的状态值一致、留空格仍为哨兵。真实 `getAllStates()` 会包含默认状态（如 `stone_type=stone`、`stone_brick_type=default`），宿主逐格校验 typeId 与源模型指定的状态键值（未指定状态允许默认值），并记录原始真实状态与哈希。
7. **显式空气与留空探针**：3×1×3 探针写入 `stone`、`stone_bricks` 与一个显式 `minecraft:air`，其余 6 格为未写位置；预填全部 `gold_block` 后校验空气格确实被清除为空气、写入格正确、其余 6 格仍为哨兵。
8. **越界/无效状态零写入**：在同一块 504 格哨兵区域依次尝试：
   - `invalid-bounds`：`arch` height 4，但 `allowedBounds` 仅 4×4×4，小于模型；
   - `invalid-params`：合法范围但 `params.height=99`；
   - `invalid-state`：探针块名 `bewright_smoke:not_a_real_block`。

   三者都必须以 `INVALID` 拒绝（同步抛出或 `job.done` 拒绝均可），结束后整块 504 格仍全部是 `gold_block`（`nonSentinel=0`）。
9. **取消后停止与重开**：哨兵盒上以 `blocksPerTick=1,callsPerTick=1` 启动作业，等到 `job.progress.blocksWritten > 0` 后调用 `job.cancel()`：
   - 要求 `job.done` 以 `CANCELLED` 拒绝，日志记录 `progress` 的 `phase/blocksWritten/totalBlocks`；
   - 记录取消后的非哨兵真实方块，等待 10 tick 再扫描一次：两次方块集合必须完全一致、`progress.blocksWritten`/`phase` 不变，且部分写入格均属于源模型预期格、数量小于全部格子；
   - 随后 `restart` 在另一站点重新启动作业并成功逐格回读，验证取消不会阻塞重开。
10. **UNLOADED**：未在真实 BDS 中强制制造未加载超时；该项按路线图交由引擎单测覆盖（报告中标记 `unloaded.covered=false`）。

M2 日志以 `BEWRIGHT_M2|<kind>|<JSON>` 输出，成功标记为 `BEWRIGHT_M2|complete|ok`。宿主除解析上述标记外，还要求 BDS 正常 `stop`、`Quit correctly`、退出码 0、无脚本/内容错误。

## M3：程序化迷宫流程与比对

`maze-entry.ts` 在 M3 独立隔离新世界中运行，全部站点位于临时 tickingarea 覆盖的区块（`bw_m3_a`…`e`）内：

- 加载 `examples/procedural-maze/building.ts`（`defineSteppedBuilding`，参数 `seed`、奇数 `width`/`depth` 5..63、`wallHeight` 2..6）。本地校验 `generateBuilding` 结果：声明 bounds 覆盖参数整盒、实际格数/坐标覆盖 `width × (wallHeight+1) × depth` 整盒；`y=0` 全 stone，`y>=1` 每列全为显式 air 路径或 stone_bricks 墙；`anchors.entrance/exit` 为局部 `[x,1,z]`，落在路径空气上且 y=1。对每个本地模型执行 `y=1` 4 邻域 BFS。
- **本地逐步耗时与占用口径**（仅 Bun 宿主，不是 BDS/游戏内计时）：对同一参数并行驱动 `generateBuildingSteps`，对每次 `iterator.next()` 单独用 `performance.now()` 计时（包含返回 `done` 的完成步骤），记录 `stepCount`、`maxStepMs`、`stepTotalMs`、`syncGenerationMs`；将逐步结果与同步 `generateBuilding` 的 `cells/bounds/args/anchors` 逐项比较（不一致或步数<2判失败）。对每个本地模型记录 `allocatedChunks = Structure.chunks.size` 与 `cellsByteLength = sum(chunk.cells.byteLength)`（16³ `Uint16Array`），并注明**不含 JS 对象/Map/调色板等开销**；`--maze --json` 在 `localModels.<key>`（含 `localMetrics`）、`maze.local.<key>` 与成功站点报告中均可见这些字段。
- 站点与参数（除专门取消/并发站点外均含负坐标并跨区块）：
  - `mazeA`：seed 101，11×13，wallHeight 3，origin `{-8,0,-8}`（大小 11×4×13，跨 x/z=0 区块边界）；
  - `mazeB`：seed 202，15×15，wallHeight 4，origin `{-40,0,-40}`（15×5×15，跨 -32 区块边界）；
  - `mazeTranslate`：同 `mazeA` 参数，origin `{20,8,-8}`（平移复现）；
  - `cancelGen`：seed 303，21×21，wallHeight 2，origin `{-58,0,-8}`；
  - `cancelWrite`：同 `mazeA` 参数，origin `{34,0,-8}`；
  - `conc1`：seed 301，9×11，wallHeight 2，origin `{52,0,-8}`；`conc2`：seed 302，11×9，wallHeight 2，origin `{66,0,-4}`；
  - 本地额外生成同尺寸不同种子 `seedDiff`（seed 102，11×13）校验不同种子模型不同。
- **紧凑日志**：每个站点先用 `fill` 将整盒填为哨兵 `minecraft:gold_block`；回读按 `(y,z)` 行输出单字符编码（`s`=stone、`b`=stone_bricks、`a`=air、`g`=哨兵、其他=`?`），每行宽度=`width`，并输出 `scan` 总格数/非哨兵计数，避免逐格长日志。宿主逐格对比本地与 BDS 整盒字符图，任何未写/残留哨兵/状态错误均失败。
- **成功作业**：`mazeA`、`mazeB`、`mazeTranslate`、`conc1`、`conc2` 使用 `limits={stepsPerTick:32,maxSteps:200000,blocksPerTick:16,callsPerTick:4,maxChunkRetries:10,maxBlocks:20000}`（并发站点改用 `stepsPerTick:4,blocksPerTick:4,callsPerTick:2`）。宿主校验 `job.done` 的 `bounds=origin+参数整盒`、`stats.blocksWritten` 与 `progress.blocksWritten/totalBlocks` 等于模型整盒格数、`retries=0`、`progress.generationSteps` 已记录、`job.done.anchors.entrance/exit` 等于本地锚点平移后的世界 Vector3、实际回读全格与本地一致，并在 BDS 实际回读图上重新做 BFS 验证连通。`mazeTranslate` 还要求与 `mazeA` 本地布局完全一致且世界锚点差值等于 origin 差值。
- **取消计算中**：`cancelGen` 用 `stepsPerTick=1` 启动，等待 `progress.phase === 'generating'` 且 `generationSteps > 0` 时调用 `job.cancel()`；要求 `job.done` 以 `CANCELLED` 拒绝、错误 stats `fillCalls=0`/`blocksWritten=0`，等待 10 tick 后 progress 不变，整盒 1323 格扫描 `nonSentinel=0`（零写入）。
- **写入取消**：`cancelWrite` 用 `stepsPerTick=32,blocksPerTick=1,callsPerTick=1` 启动，等待 `phase === 'writing'` 且 `blocksWritten > 0` 时取消；要求 `CANCELLED`、等待 10 tick 前后两次整盒回读完全一致、已写部分格均为源模型预期方块且数量 `<` 模型总格数、`progress` 在取消后稳定、`progress.blocksWritten` 等于实际变化格数。
- **并发共享预算**：同时启动 `conc1`/`conc2`（各自 `limits={stepsPerTick:4,blocksPerTick:4,callsPerTick:2,...}`），每 tick 采样两个 job 的 `phase/generationSteps/blocksWritten`；宿主断言同一 tick 至多一个 job 推进（`singleJobPerTick`）、两 job 均推进且有轮转切换（`rotationObserved`）、每 tick 总写入/总生成步不超过 4、两 job 最终均成功并逐格回读一致。
- **计时口径**：游戏内只记录 tick 与采样到的每 tick 最大写入量/最大生成步（`stats.ticks`、`elapsedTicks`、`maxBlocksPerTick`、`maxGenerationStepsPerTick`）；本地 `generateBuilding` 毫秒耗时在 Bun 宿主进程测量，报告明确标注 `Bun host generateBuilding() timing (not in-game timing)`，不冒充游戏内耗时。`maxSteps` 作为上限传入，未单独构造超限失败用例。

M3 日志以 `BEWRIGHT_M3|<kind>|<JSON>` 输出，成功标记为 `BEWRIGHT_M3|complete|ok`。宿主同时要求正常 `stop`、`Quit correctly`、退出码 0、无脚本/内容错误。

## M4：动态程序流程与比对

`run.ts --program` 在同一个隔离 BDS 会话内完成全部 M4 场景，行为包只是通用测试胶水：

- **运行时注入而非静态打包**：两段主程序 JSON 与场景定义只在宿主 `program-plan.ts`；宿主把整个 plan 用 base64url 编码并按 128 字符分块，经 BDS stdin 控制台逐条发送 `scriptevent bewright:program m4:<index>:<total>:<chunk>`。行为包 `program-entry.ts` 只订阅 `system.afterEvents.scriptEventReceive` 重组 JSON，绝不静态引用程序文本；构建检查确认 bundle 不含程序 id/非法指令标记。纯 SDK 的 `parseProgram`/`startBuild` 不接触网络或命令；只有测试胶水使用 tickingarea、`fill` 与回读。
- **worldLoad ready 后发送**：行为包在 `world.afterEvents.worldLoad` 后输出 `BEWRIGHT_M4|ready|...`；宿主等到 ready 才写 stdin scriptevent 分块，收到完整 plan 后行为包记录 `plan-received`，再按场景顺序添加临时 tickingarea、等待区块就绪、哨兵预填和运行。
- **程序 1（`m4-layer-windows`）**：bounds `[0,0,0]..[9,6,5]`；stone 地面与外壳、内部显式 air；`let floors=4`、`repeat layer` 内 `let wy`、按 `layer % 2` 分支用 `if` 在东西墙交替填 `minecraft:glass` 窗；锚点 `entrance=[4,1,0]`、`window=[8,2,2]`；本地模型 270 格。
- **程序 2（`m4-random-grid`）**：bounds `[0,0,0]..[11,4,11]`，参数 `seed`（默认 7，0..100）；stone 地面，`repeat row/col` 二维网格内 `let px/pz/pick=rand(0,3)`，按分支填 stone_bricks 柱、glass 柱或显式 air；锚点 `entrance=[1,1,1]`、`exit=[9,1,9]`；seed=7 时本地模型 155 格。随机数由程序 seed 确定性驱动，Bun 与 BDS 同参数逐格一致。
- **程序 3（`m4-unloaded-two-cell`，写入阶段失败/部分结果）**：bounds `[0,0,0]..[499961,1,1]`，仅两条 `set`：local `[0,0,0]`→`minecraft:stone`、local `[499960,0,0]`→`minecraft:stone_bricks`；放在 `origin={40,0,8}` 时第一格落到已加载哨兵区 `(40,0,8)`，第二格落到远处未加载 `(500000,0,8)`；`allowedBounds=[40,0,8]..[500001,1,9]` 覆盖两格；`maxChunkRetries=1`。哨兵填充/回读只覆盖 `[39,0,7]` 的 `[3,2,3]` 小区域，tickingarea 与测试胶水都不触碰远处，避免主动加载远处区块。
- **场景与站点**（全部在临时 tickingarea `bw_m4_a/b/c` 内，`program1` 与 `program2` 使用负坐标并跨区块边界）：
  - `program1` 站点 origin `{-4,0,-4}`，size `[9,6,5]`；
  - `program2` 站点 origin `{-24,0,-24}`，size `[11,4,11]`；
  - `invalidVersion` / `invalidInstruction`：各 4×4×4 哨兵区，`version:2` 与未知指令 `unknown_instruction`；
  - `overlimit`：`program1` 用 `parseLimits={maxIterations:2,opsPerStep:128}` 触发执行超限；
  - `cancelGen`：`program1` 用 `parseLimits={maxIterations:4096,opsPerStep:1}`、`buildLimits={stepsPerTick:1,...}`，在 `phase=generating` 且 `generationSteps>0` 时取消。
  - `unloadedWrite`：`m4-unloaded-two-cell`，第一格已加载哨兵区、第二格 x=500000 未加载，`maxChunkRetries=1`，验证 `UNLOADED` 与部分结果。
- **断言**：
  - 成功程序：现场 `parseProgram` + `startBuild` 后，`bounds` 等于本地模型实际占用格的世界半开包围盒；`stats.blocksWritten`/`progress` 等于本地模型格数、`retries=0`；紧凑行回读（字符 `s/b/a/w/g`）与 Bun `generateBuilding` 整盒逐格一致并比对 SHA-256；`done.anchors` 的世界 Vector3 名称/值与本地锚点平移结果完全一致；两段程序最终模型/锚点确实不同（`distinctPrograms=true`）。
  - 非法版本/非法指令：`parseProgram` 抛出 `ProgramError`（code `INVALID`），不启动写入，哨兵区 `scan.nonSentinel=0`。
  - 执行超限：作业以 `INVALID` 拒绝，stats `fillCalls=0`/`blocksWritten=0`，哨兵区零写入。
  - 计算取消：`job.cancel()` 后以 `CANCELLED` 拒绝，取消前处于 `generating` 且 `generationSteps>0`，stats 零写入，等待 10 tick progress 稳定，哨兵区零写入。
  - 写入阶段失败（`unloadedWrite`）：先写已加载第一格，再写 x=500000 未加载格，`maxChunkRetries=1`；期望真实 `UNLOADED`、`error.phase=writing`、`error.location` 精确等于远处目标世界坐标 `(500000,0,8)`、`stats.blocksWritten=1`/`fillCalls=3`/`retries=1`、`progress.blocksWritten=1`/`totalBlocks=2` 且等待 10 tick 后进度与哨兵区不变；第一格为已写入的 `minecraft:stone` 且不回滚，其余哨兵格保持 `minecraft:gold_block`，无后续写入。若原生异常分类错误（返回其他 code），断言会携带实际 code/message/phase/stats/location 与两次扫描对比作为证据。
  - **不做回滚**：计算取消世界零写入；写入失败/取消已提交的前缀保留（上述 UNLOADED 实测第一格保留，M3 写入取消同样保留部分写入）。

M4 日志以 `BEWRIGHT_M4|<kind>|<JSON>` 输出，成功标记为 `BEWRIGHT_M4|complete|ok`。宿主同时要求正常 `stop`、`Quit correctly`、退出码 0、无脚本/内容错误；本地 Bun 也先校验 plan 中合法/非法/超限程序的预期行为。

## M5：真实连接（server-net / server-admin）

`tools/bedrock-smoke/m5.ts` 是独立于 M1–M4 `run.ts` 的 M5 工具，两条路径：

- **`--mode probe`（最小探针）**：临时生成最小行为包（`m5-probe-entry.ts` 经 Bun 打包，external 三个 BDS 模块），在新建临时世界开启 Beta APIs 后启动 BDS；同一私有 netns 内的普通用户 Bun 进程先起一个最小回环 HTTP+WS 服务，验证 `@minecraft/server-admin` 的 `variables.get`/`secrets.get`（返回 `SecretString`）、`@minecraft/server-net` 的 `http.request`（`Authorization` 头）与 `websocket.connect(url, [new HttpHeader('Authorization', secret)])` 握手/消息往返都携带有效 Bearer；同时验证 `worldLoad` 后 tick 推进、tickingarea 生效与 `overworld` 生成点方块可读。
- **`--mode integration`（正式联调）**：要求仓库已有 `apps/addon/build.ts` 与 `dist/cli/index.js`；宿主调用 `bun apps/addon/build.ts --out <临时新目录>` 得到正式 `manifest.json`/`scripts/main.js`，复制进新世界并写入 `config/<moduleUUID>/variables.json`（`bewrightUrl=ws://127.0.0.1:<port>/mc/ws`、`bewrightBounds` 为 JSON 字符串）、`secrets.json`（`bewrightToken='Bearer <token>'`）、最小权限的 `config/default/permissions.json` 与模块级 `config/<moduleUUID>/permissions.json`。私有 netns 内以普通用户启动 BDS 与 `bun dist/cli/index.js connect --port <port>`（带临时 `BEWRIGHT_TOKEN`），Agent 端用本机 HTTP 客户端带同一 Bearer 测试全部 `/mc/*` 接口。

**BDS 1.26.70.3 实测兼容性结论**：

- **Beta APIs**：临时世界 `level.dat` 的 `experiments` compound 写入 `gametest: byte(1)`（由 `@bewright/structure/nbt` 编解码修改，保留原字段），BDS 启动日志出现 `Experiment(s) active: gtst`，三个 beta/脚本模块可加载。
- **最小模块权限**：`config/default/permissions.json` 只允许 `@minecraft/server`；`@minecraft/server-net` 与 `@minecraft/server-admin` 只在本次运行的具体脚本模块 UUID 的 `config/<moduleUUID>/permissions.json` 中开放（连同 `@minecraft/server`，不含未使用的 `@minecraft/server-ui`），不对默认或其他包授权。在 BDS 1.26.70.3 上该最小权限方案同时通过 `--mode probe`（模块 UUID `40284bf5-6b38-44a0-90f0-b8f30d0fc8dc`）与 `--mode integration`（模块 UUID `9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20`，21 项检查全过），因此保留该方案。对照：只写 `config/default/permissions.json`（即使列全模块）而不写模块级权限时，探针全部检查失败；写入实际模块 UUID 的 `permissions.json` 后才通过。
- **依赖版本**：正式 manifest 的 `@minecraft/server-net` 与 `@minecraft/server-admin` 使用 `version: "1.0.0-beta"` 可加载；BDS 拒绝不匹配的 beta 子版本（曾实测 `1.0.0-beta.11940b24` 报 `requested invalid version`/`version conflict`）。
- **端口隔离**：BDS 与 CLI 在同一 netns 时不能共用 `4100`（BDS 会占用游戏端口导致 CLI `EADDRINUSE`）；工具将 BDS `server-port`/`server-udp-ports` 自动分配到独立端口段，CLI/HTTP/WS 仍用 `--port`（默认 `4100`）。
- **SecretString**：`secrets.get('bewrightToken')` 返回 `SecretString`，直接传给 `HttpHeader('Authorization', secret)` 与 `HttpRequest.addHeader('Authorization', secret)`，回环服务收到完整 `Authorization: Bearer <token>`；脚本与日志不出现明文。

**正式联调断言**：CLI 报告 BDS 已连接；缺/错认证均 `401 UNAUTHORIZED`；`GET /mc/status` 返回 `connected:true` 与 `session`；`GET /mc/players` 返回数组；`POST /mc/inspect` 返回半开区域逐格 `{x,y,z,name,states}` 且超过 512 格返回 `400 INVALID`；`POST /mc/build` 注入仅含 `minecraft:stone`/`minecraft:stone_bricks`/`minecraft:air` 的 ProgramV1 JSON 文本，等待终态 `done` 后回读整盒逐格比对（含实测写入 11 格、边界与覆盖）；同一 ID 同请求重放返回同一任务（活跃与终态均幂等、不重复启动）；同一 ID 不同请求返回 `409 CONFLICT`；越界 build 返回 `403 FORBIDDEN` 且不产生作业；`DELETE /mc/jobs/:id` 将大任务取消到终态 `cancelled`（生成阶段取消、`blocksWritten=0`）；停止并重启 CLI 后 Addon 自动重连，重连后 HTTP 与新的 build 仍可完成。

## 隔离与安全边界

- **不触碰线上资源**：只从 `--bds-source` 只读复制 `bedrock_server`、`definitions`、`behavior_packs`、`resource_packs`、`treatments`、`world_templates` 等官方静态文件到本次 `mkdtemp` 目录；不读取/复制 `/srv` 的 `worlds`、`development_*` 包、`server.properties`、`permissions.json`、`allowlist.json`、`.env` 或任何密钥。
- **独立配置与新世界**：在临时目录写入全新的 `server.properties`、空 `permissions.json`/`allowlist.json`、最小 `config/default/permissions.json`，并用 `@bewright/world/bedrock` 的 `createBedrockWorld` 新建独立世界（新 `level.dat` 与空 LevelDB）；M2 所有放置/预填/回读只发生在这个临时世界。
- **网络隔离**：启动前以 `unshare --net` 运行探针，确认网络设备只有 `lo` 且无 IPv4/IPv6 路由；探针失败则报告 `blocked`，**绝不启动 BDS**。端口自动选择两个独立空闲 UDP 端口并避开 `19132`–`19140`、`31000`、`31003`。
- **非 root**：脚本自身以 root 运行或 `getuid` 不可用时拒绝启动 BDS；BDS 在 netns 内以调用者的普通用户 uid/gid 运行。
- **正常停止**：等待 `Server started` 后等待完成/超时，通过标准输入发送 `stop`，等待进程自行退出并检查 `Quit correctly` 与退出码 0。任何路径都不发送 `SIGKILL`；若发 `stop` 后仍未退出，则保留临时目录并报告，不清理运行中进程的工作目录。
- **M5 独立 netns 流程**：宿主不启用 `lo`；`sudo -n /usr/bin/unshare --net` 进入新 netns 后，wrapper 先证明 `/proc/self/ns/net` 与宿主 inode 不同、设备仅有 `lo` 且无 IPv4/IPv6 路由，再执行 `ip link set lo up` 并复查仅剩 `lo`/无外部路由，随后 `setpriv --reuid --regid --clear-groups` 切回调用者普通用户；BDS、CLI、探针服务与 HTTP Agent 全在该私有 netns 内运行。临时 token 只经 stdin 传入、仅在私有子进程 env 和 `0600` 的 `secrets.json` 中存在，不打印不写报告，清理时必定删除 `secrets.json`。
- 结果包含隔离详情、BDS 版本/关卡/`Quit correctly` 证据、脚本错误分类、包大小与逐格/行为检查；非网络类意外错误或任何脚本错误均判失败。

## 当前验证记录

2026-12-29 在本机以 `bun --conditions=bewright-src tools/bedrock-smoke/run.ts ... --sudo-netns --json` 实际运行（独立 netns、uid 1001 / gid 1002、独立新世界、正常 `stop`）。

### M1（默认路径，修改后回归）

- BDS：`Version: 1.26.70.3`，`Quit correctly`，退出 `code=0, signal=null`。
- 行为包：`pack.totalBytes=25757`（`manifest.json=669`，`scripts/main.js=25088`）；外部导入仅 `["@minecraft/server"]`；输入模块 11 个；无禁止依赖。M1 默认入口与运行时数据流保持不变（字节数随当前工作区源码版本变化）。
- 逐格比对：
  - `height=4`：本地 74 格 / BDS 74 格，一致；`sha256=800df9174ec912ccdb6ae3554d82007674ecbc883c71bc1cac738f2085c1903d`
  - `height=7`：本地 80 格 / BDS 80 格，一致；`sha256=e06ddda97fc194e659823c7b1bbab95abe908e2f90bf7d4225155fbe0a0fd723`
- 成功标记：`BEWRIGHT_M1|done|ok|2`；`status=passed`。

### M2（`--placement`）

- BDS：`Version: 1.26.70.3`，`Level Name: bewright-m2-smoke`，`Quit correctly`，退出 `code=0, signal=null`；`status=passed`。
- 行为包：`pack.totalBytes=71116`（`manifest.json=708`，`scripts/main.js=70408`）；外部导入仅 `["@minecraft/server"]`；输入模块 14 个（含 `packages/bedrock/src/index.ts`、`engine.ts`、`runtime`/`core`/`authoring`、`placement-*`、`building.ts`）；无禁止依赖。
- `dimension.heightRange` 原始值：`{min:-64,max:320}`。
- **读取**（`dimension.getBlock`）：`atMin(-64)=block(minecraft:bedrock)`、`minMinus1(-65)=LocationOutOfWorldBoundariesError`、`atMax(320)=block(minecraft:air)`、`maxPlus1(321)=LocationOutOfWorldBoundariesError`，即读取范围 `[-64, 320]` 为闭区间，`readMaxInclusive=true`。
- **写入**（已加载临时区块 `x=14,z=14`，原生 `dimension.fillBlocks` 单格，读取/填充前后各等 1 tick 复核）：
  - `min` y=-64：原 `minecraft:bedrock`；`fillBlocks` 成功 `capacity=1`；调用后与 1 tick 后均为 `minecraft:gold_block`，有效写入；
  - `min-1` y=-65：读取 `LocationOutOfWorldBoundariesError`；`fillBlocks` 抛 `Error: Dimension.fillBlocks: Requested fill volume height [-65, -65] was outside the world height bounds [-64, 320].`，无效；
  - `max-1` y=319：原 `minecraft:air`；`fillBlocks` 成功 `capacity=1`；调用后与 1 tick 后均为 `minecraft:gold_block`，有效写入；
  - `max` y=320：读取为 `minecraft:air`；但 `fillBlocks` 抛 `Error: Dimension.fillBlocks: Requested fill volume height [320, 320] was outside the world height bounds [-64, 320].`；调用后与 1 tick 后仍为 `minecraft:air`，**不可写入**；
  - `max+1` y=321：读取 `LocationOutOfWorldBoundariesError`；`fillBlocks` 抛同型 `height [321, 321] ... outside ... [-64, 320]`，无效。
- **写入范围约定与回归**：原生读取上界为 `heightRange.max=320`（含），但原生可写上界为 `heightRange.max-1=319`（含），写入范围是 `[-64, 319]`；`heightRange.max` 只是可读的哨兵高度。SDK 维度写范围约定为半开区间 `[min, max)`：在构造阶段预检并拒绝 `y=max`，在发起 `fillBlocks` 前以 `INVALID` 返回，`stats.fillCalls=0`、`blocksWritten=0`，不修改世界；原生 `fillBlocks` 仍会在 `y=max` 抛世界高度边界错误。
- 临时 tickingarea 3 个（`bw_m2_a/b/c`）全部添加成功，区块就绪等待分别 4/1/1 tick。
- 成功放置与回读：
  - `height4`：74/74 格，`fillCalls=24, retries=0, ticks=6`，`bounds={min:[-4,0,-4],max:[5,5,3]}`，`sha256=427203166ca5e634feef97ec7ba8e4dc2fa0f73f82bf57a81560612e9f8fac39`；
  - `height7`：80/80 格，`fillCalls=30, retries=0, ticks=8`，`bounds={min:[-36,0,-36],max:[-27,8,-29]}`，`sha256=72820f437c884653dc0b08591f02b6e46fb04de60e0c5dae0aceba028425b610`；
  - `airprobe`：3/3 格，`fillCalls=3, retries=0, ticks=1`，`bounds={min:[-12,8,-12],max:[-9,9,-9]}`，`sha256=ea7ae1a562b57ea7a65fdd0441ef63503b9ae70b1d25879404e7b90804c4dfa6`（显式空气清除，其余 6 格留空仍为哨兵）；
  - `restart`（取消后重开）：74/74 格，`fillCalls=17, retries=0, ticks=6`，`bounds={min:[4,8,-4],max:[13,13,3]}`，`sha256=2baf45e1e1f92dc399c3e24db2155d6292a239fef00d9e11f7f25dced1c92a93`。
- 无效/越界零写入：`invalid-bounds`、`invalid-params`、`invalid-state` 均返回 `INVALID`；504 格扫描 `nonSentinel=0`，全部保留哨兵。
- 写入上界回归 `write-max-boundary`（两格建筑 y=319..320，`allowedBounds=[14,319,13]..[15,321,14]` 含两格）：真实 `startBuild` 返回 `INVALID`，`stats={blocksWritten:0, fillCalls:0, retries:0, ticks:1}`，y=319 原哨兵 `minecraft:gold_block` 前后一致、y=320 `minecraft:air` 前后一致；`heightWriteBoundary.effectiveUpper=max-1`。
- 取消：`CANCELLED`；取消前后非哨兵写入 1→1（等待 10 tick 不变），`partial=true`，`progress` 稳定在 `phase=cancelled, blocksWritten=1, totalBlocks=74`。
- 成功标记：`BEWRIGHT_M2|complete|ok`。
- 高度边界探针汇总：`heightWriteBoundary.effectiveUpper=max-1`；SDK 已按写范围 `[min,max)` 预检，`max` 格在写入前以 `INVALID` 拒绝（零写入），不再存在“通过校验后到 `fillBlocks` 才失败”的遗留风险。
- 未实测项：`UNLOADED` 真实超时未在 BDS 中强制触发，标记 `unloaded.covered=false`，由引擎单测覆盖；客户端外观/实际玩家操作仍按[游戏验收](game-acceptance.md)单独记录。

### M3（`--maze`）

2026-12-29 以 `bun --conditions=bewright-src tools/bedrock-smoke/run.ts --maze --sudo-netns --json` 实测（独立 netns、uid 1001 / gid 1002、独立新世界、正常 `stop`）：

- BDS：`Version: 1.26.70.3`，`Level Name: bewright-m3-smoke`，`Quit correctly`，退出 `code=0, signal=null`；`status=passed`，成功标记 `BEWRIGHT_M3|complete|ok`。
- 行为包：`pack.totalBytes=75827`（`manifest.json=704`，`scripts/main.js=75123`）；外部导入仅 `["@minecraft/server"]`；输入模块 13 个（含 `examples/procedural-maze/building.ts`、`packages/runtime/src/index.ts`、`packages/bedrock/src/index.ts`/`engine.ts`、`maze-entry.ts`/`maze-layout.ts`）；无禁止依赖。
- 本地模型（整盒/BFS/锚点校验全通过，`seedDiffers=true`；`generateBuildingSteps` 逐步结果与同步 `generateBuilding` 逐格/边界/参数/锚点全部一致。以下耗时来自一次 Bun 宿主 `performance.now()` 实测，**不是游戏内计时**）：
  - `mazeA` 572 格，BFS 28 步，`stepCount=21`，`maxStepMs=2.78`，`syncMs=18.30`，chunks 1，`cells.byteLength=8192`；
  - `mazeB` 1125 格，BFS 58 步，`stepCount=28`，`maxStepMs=0.18`，`syncMs=8.07`，chunks 1，`cells.byteLength=8192`；
  - `seedDiff` 572 格，BFS 28 步，`stepCount=21`，`maxStepMs=3.46`，`syncMs=0.52`，chunks 1，`cells.byteLength=8192`；
  - `cancelGen` 1323 格，BFS 78 步，`stepCount=46`，`maxStepMs=6.13`，`syncMs=1.06`，chunks 4，`cells.byteLength=32768`；
  - `conc1` 297 格，BFS 28 步，`stepCount=16`，`maxStepMs=0.19`，`syncMs=0.22`，chunks 1，`cells.byteLength=8192`；
  - `conc2` 297 格，BFS 28 步，`stepCount=14`，`maxStepMs=0.06`，`syncMs=0.94`，chunks 1，`cells.byteLength=8192`；
  - 占用统计口径：`allocatedChunks = Structure.chunks.size`，`cellsByteLength = sum(chunk.cells.byteLength)`，不含 JS 对象/Map/调色板开销。
- 成功放置与回读（均逐格一致、BFS 本地/实际一致）：
  - `mazeA`：`blocksWritten=572, fillCalls=267, retries=0, ticks=68, elapsed=68, maxBlocksPerTick=16, maxGenerationStepsPerTick=21`，anchors entrance `[-7,1,-8]` / exit `[1,1,4]`，`sha256=54b6c5eaa287b7e82b3b9abccba47646df6d9fbd65f46d3584844b3f7b57973c`；
  - `mazeB`：`blocksWritten=1125, fillCalls=523, retries=0, ticks=135, elapsed=135, maxBlocksPerTick=16, maxGenerationStepsPerTick=28`，anchors `[-39,1,-40]` / `[-27,1,-26]`，`sha256=b3a778e2da22628257bc4b8f634a041b8b13d9ae5289425ee7b321ad976d9550`；
  - `mazeTranslate`：`blocksWritten=572, fillCalls=225, retries=0, ticks=60, elapsed=60, maxBlocksPerTick=16, maxGenerationStepsPerTick=21`，anchors `[21,9,-8]` / `[29,9,4]`，与 `mazeA` 布局一致且锚点平移差值正确；
  - `conc1`：`blocksWritten=297, fillCalls=163, retries=0, ticks=100, elapsed=196, maxBlocksPerTick=4, maxGenerationStepsPerTick=4`，anchors `[53,1,-8]` / `[59,1,2]`；
  - `conc2`：`blocksWritten=297, fillCalls=147, retries=0, ticks=96, elapsed=196, maxBlocksPerTick=4, maxGenerationStepsPerTick=4`，anchors `[67,1,-4]` / `[75,1,4]`。
- 取消计算中：`CANCELLED`，取消前 `phase=generating, generationSteps=1`；错误 stats `fillCalls=0, blocksWritten=0`；`scanTotal=1323, nonSentinel=0`，等待 10 tick progress 稳定。
- 写入取消：`CANCELLED`，取消前 `phase=writing, blocksWritten=1`；取消前后整盒回读一致、已写 1 格属于源模型预期、progress 稳定。
- 并发：`singleJobPerTick=true`，`rotationObserved=true`，序列 `conc1,conc2,conc1,conc2,...` 交替；`observedTicks=196`，`maxBlocksPerTickTotal=4/4`，`maxGenerationStepsPerTickTotal=4/4`；两站点均成功并逐格一致。
- 超时余量：M3 默认脚本超时为 `120000ms`；本机实测脚本阶段约 26 秒（约 520 tick），余量约 4.5 倍，较慢机器可显式 `--script-timeout-ms 240000`。
- 未单独构造项：`maxSteps` 超限失败；客户端观感与真实玩家操作仍按[游戏验收](game-acceptance.md)单独记录。

### M4（`--program`）

2026-12-29 以 `bun --conditions=bewright-src tools/bedrock-smoke/run.ts --program --sudo-netns --json` 实测（独立 netns、uid 1001 / gid 1002、独立新世界、正常 `stop`）：

- BDS：`Version 1.26.70.3`，`Level Name: bewright-m4-smoke`，`Quit correctly`，退出 `code=0, signal=null`；`status=passed`，成功标记 `BEWRIGHT_M4|complete|ok`。
- 行为包：`pack.totalBytes=103127`（`manifest.json=713`，`scripts/main.js=102414`）；外部导入仅 `["@minecraft/server"]`；输入模块 16 个（含 `runtime/program.ts`/`program-execute.ts`/`program-schema.ts`/`stepped.ts` 与 `bedrock`）；无禁止依赖；静态程序标记检查通过（程序 JSON 仅在宿主侧，经 55 个 scriptevent 分块、plan 5187 字节传入，含 `program1`/`program2`/`invalidVersion`/`invalidInstruction`/`unloadedTwoCell` 五个程序）。
- `program1`（`m4-layer-windows`，270 格，本地 Bun 生成约 27.05 ms，首次调用/JIT 有波动）：BDS 逐格与 Bun 一致，`blocksWritten=270, fillCalls=87, retries=0, ticks=12`，`progress.generationSteps=8`，`maxBlocksPerTick=24, maxGenerationStepsPerTick=8`，anchors `entrance=[0,1,-4]` / `window=[4,2,-2]`，`sha256=cdf8e4c5ac0ea43098b8408721232cf2c16d0048044096a66c2b8bc26a719a4a`。
- `program2`（`m4-random-grid`，seed=7，155 格，本地 Bun 生成约 4.30 ms）：BDS 逐格与 Bun 一致，`blocksWritten=155, fillCalls=60, retries=0, ticks=10`，`progress.generationSteps=19`，`maxBlocksPerTick=24, maxGenerationStepsPerTick=19`，`bounds=[-24,0,-24]..[-13,3,-13]`，anchors `entrance=[-23,1,-23]` / `exit=[-15,1,-15]`，`sha256=643b63a1b92412a2ed5dac3e15a2dc5262fc43569ee7a37bf8f3eeaaad6ddca5`；`distinctPrograms=true`。
- 非法版本：`ProgramError` code `INVALID`，`Unsupported program version: 2`，哨兵区 64 格 `nonSentinel=0`；非法指令：`INVALID`，`Unsupported instruction op: unknown_instruction`，64 格 `nonSentinel=0`。
- 执行超限（`program1`，`maxIterations=2, opsPerStep=128`）：`INVALID`，`Building generation failed: Iteration limit 2 exceeded by repeat count 4`，`stats={blocksWritten:0, fillCalls:0, retries:0, ticks:1}`，270 格 `nonSentinel=0`。
- 计算取消（`program1`，`opsPerStep=1`，`stepsPerTick=1`）：`CANCELLED`，取消前 `phase=generating, generationSteps=1`，stats 零写入，等待 10 tick progress 稳定，270 格 `nonSentinel=0`；不做回滚的写入阶段部分结果语义由 M3 写入取消与 M4 `unloadedWrite` 覆盖。
- 写入阶段失败 `unloadedWrite`（`m4-unloaded-two-cell`，两格，第一格 `(40,0,8)` 已加载哨兵区，第二格 `(500000,0,8)` 未加载；`allowedBounds=[40,0,8]..[500001,1,9]`，`maxChunkRetries=1`；远处无 tickingarea/读取操作）：
  - 结果：`UNLOADED`，`phase=writing`，`error.location={"x":500000,"y":0,"z":8}`，message 为 `Chunk remained unloaded after 1 retries at 500000,0,8: Block Volume contains (1) unloaded chunk(s) out of (1).`（原生异常分类正确）；
  - stats：`blocksWritten=1, fillCalls=3, retries=1, ticks=2`；progress `phase=failed, blocksWritten=1, totalBlocks=2, generationSteps=1`；
  - 小区域 `[39,0,7]` 的 `[3,2,3]` 扫描共 18 格，`nonSentinel=1`：第一格保留为已写入 `minecraft:stone`（未回滚），其余 17 格仍为哨兵；等待 10 tick 后两次扫描/progress 完全一致，无后续写入。
- 本地计时口径：`localGenerationMs` 来自 Bun 宿主 `generateBuilding`（`performance.now()`），不是 BDS/游戏内计时。

### M5（独立工具 `m5.ts`）

2026-12-29 在本机以普通用户运行，隔离 netns 由 `sudo -n /usr/bin/unshare --net` 创建、确认与宿主 `net:[4026531833]` 不同后仅在私有 netns 启用 `lo`，再以 uid 1001 / gid 1002 运行；临时新世界、正常 `stop`，结束后临时目录已删除、无残留 `/tmp/opencode/bewright-m5-*`。

**探针 `--mode probe --sudo-netns --json`**：

- BDS `Version: 1.26.70.3`，`Level Name: bewright-m5-smoke`，`Experiment(s) active: gtst`，`Quit correctly`，退出 `code=0, signal=null`，`cleanup=removed`。
- 配置：`variables.names` 含 `bewrightUrl`/`bewrightBounds`，值分别为 `ws://127.0.0.1:4100/mc/ws` 与可解析 bounds JSON；`secrets.get('bewrightToken')` 返回 `SecretString`（present=true），脚本和报告均无明文。
- 认证：`@minecraft/server-net` HTTP GET 随机令牌服务返回 `200`、body `{ok:true}`；WS 连接 `/mc/ws` 握手成功并完成 hello/pong 往返，回环服务确认 HTTP/WS 收到的 `Authorization` 均为正确 Bearer。
- 世界：`worldLoad` 后 tick 从 0 推进到 60（`tickDelta=60`），`overworld` `heightRange={min:-64,max:320}`，tickingarea 生效后生成点 `(0,-61,0)` 可读为 `minecraft:grass_block`；探针全部检查通过，退出码 0。

**正式联调 `--mode integration --sudo-netns --json`**：

- 行为包：`bun apps/addon/build.ts --out <临时目录>` 产出 `manifest.json=900` 字节、`scripts/main.js=117206` 字节（工作区并发更新后的本轮实测；脚本字节数会随 Addon 更新变化）；依赖 `@minecraft/server-net=1.0.0-beta`、`@minecraft/server-admin=1.0.0-beta`；模块 UUID `9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20`，`world_behavior_packs.json` 激活成功。
- 最小权限证据：读取临时 BDS 配置确认 `config/default/permissions.json` 的 `allowed_modules` 仅为 `["@minecraft/server"]`；`config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/permissions.json` 为 `["@minecraft/server","@minecraft/server-net","@minecraft/server-admin"]`。在此配置下 BDS 加载 Addon、WebSocket 连接、全部 21 项 HTTP/构建/取消/重连检查通过。
- BDS/CLI：BDS `Version: 1.26.70.3`、`Quit correctly`、退出 `code=0`、`cleanup=removed`；`bun dist/cli/index.js connect --port 4100` 就绪，21 项检查全部通过，退出码 0。
- 鉴权与只读：缺令牌/错令牌均 `401 UNAUTHORIZED`；`GET /mc/status=200 {connected:true,session:"world-2v-i83td1o7ljsivtwg:103:1:ximis1"}`；`GET /mc/players=200 {players:[]}`；`POST /mc/inspect` 读回临时预填 3×2×3 的 `minecraft:gold_block`；超过 512 格（`min=[0,0,0],max=[9,9,9]`）返回 `400 INVALID`。
- 构建与回读：`POST /mc/build` 注入 `ProgramV1`（`fill` 3×1×3 `stone` + `stone_bricks` + `air`，origin `{x:4,y:10,z:4}`）返回 `200`，作业到达 `done`：`stats={blocksWritten:11,fillCalls:5,retries:0,ticks:1}`，`bounds={min:[4,10,4],max:[7,12,7]}`；按半开范围逐格回读 18 格全部符合预期（9 stone、8 stone_bricks、1 air，原先 `gold_block` 被按程序覆盖/清除）。
- 幂等/冲突/越界：同 ID 同请求在终态重放返回 `200` 同任务且保持 `done`（不重启）；同 ID 改 origin 的不同请求返回 `409 CONFLICT`；越界 origin `{100,10,100}` 返回 `403 FORBIDDEN`（`build origin + program bounds is outside configured bewrightBounds`）。
- 取消：大任务（33×17×33 配置 fill）提交后同请求重放同样返回同一 ID；`DELETE /mc/jobs/:id` 返回 `200`，等待终态为 `cancelled`，`progress.generationSteps=8`、`stats.blocksWritten=0/fillCalls=0`（生成阶段取消，不回滚问题未发生）。
- 重连：向 CLI 发送 `SIGTERM` 正常退出后重新启动同端口 `connect`，BDS Addon 自动重新握手；重连后 `GET /mc/players=200`，新的 `POST /mc/build` 返回 `200` 并到达终态 `done`。

**发现与说明**：

- BDS 1.26.70.3 的 `@minecraft/server-net`/`@minecraft/server-admin` 模块依赖版本必须为 `1.0.0-beta`；正式 Addon 的早期临时版本曾生成 `1.0.0-beta.11940b24` 被 BDS 以 invalid version/version conflict 拒绝，当前 workspace 正式构建已使用匹配版本并实测连接成功。
- **Promise rejection 日志**：在 16:00 的联调运行中，正式 Addon 对预期 `CONFLICT`/越界错误在 BDS 日志留下 `Handled promise rejection` 与 `Unhandled promise rejection` 记录（HTTP 仍正确返回 `409 CONFLICT`/`403 FORBIDDEN` 错误体）。不含令牌的日志错误位置摘录（供负责 Addon 的同事参考，本工具未修改其文件）：
  - `AddonRequestError: Task id already used for a different build request: <id> at RequestError (main.js:2170:10)`；栈帧 `fail2 (main.js:2176:25)` → `handleBuild (main.js:2629:12)` → `executeRequest (main.js:2717:27)` → `<anonymous> (main.js:2731:23)`。
  - `AddonRequestError: build origin + program bounds is outside configured bewrightBounds at RequestError (main.js:2170:10)`；栈帧 `fail2 (main.js:2176:25)` → `handleBuild (main.js:2614:12)` → `executeRequest (main.js:2717:27)` → `<anonymous> (main.js:2731:23)`。
  `m5.ts` 现在从脱敏后的 BDS 日志中提取 `res.bds.promiseRejections`（只保留 rejection 头与栈帧，不输出令牌）；随后 16:01 工作区 Addon 更新后的复测中该字段为 `[]`，日志已无上述 rejection。
- 正式联调依赖仅在仓库已有 `apps/addon/build.ts` 与 `dist/cli/index.js` 时运行；缺失时 `m5.ts --mode integration` 在启动 BDS 前报缺失路径和上面的完整命令，不等待、不安装、不构建全局产物。
