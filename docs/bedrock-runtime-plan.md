# BEWright 程序化建筑 SDK 开发路线图

状态：M1-M5 已于 2026-12-29 本地交付并验收通过，基线 `cca7915`。现有实现见[架构](architecture.md)，最短本地上手见[开始创作](authoring-guide.md)、[CLI 参考](cli.md)与[Agent 连接桥实操](connect.md)。M5 交付为本地实现，**未发布、未线上部署、未验客户端或远端 WSS**；网络只在外部 Addon 与 CLI 层，SDK 包不依赖网络。证据集中在本文与[隔离 BDS smoke 验证](bedrock-smoke.md)。

- **M1**：`@bewright/runtime` 根入口转导出 core 建模与 authoring 定义/参数 API，`generateBuilding(definition, params = {})` 同步复用参数解析与 `Structure`/`Components` 合成，返回 `{ world, bounds, args }`；仓库示例 `examples/demo-arch/building.ts` 已从该公开入口导入。全量 358 项测试通过，编译 CLI 从仓库外加载 demo 通过，`bun run verify:runtime` 的真实本地 tarball 空项目测试和依赖检查通过，隔离 BDS 内存模型逐格一致。
- **M2（历史记录）**：`@bewright/bedrock` 包根提供 `startBuild(definition, options)`，按 tick 预算经 `@minecraft/server` 写入并支持取消、状态预校验与未加载有限重试。`bun run verify:packages` 通过；隔离 BDS `1.26.70.3` 的真实 `height=4`/`7` 写入回读（74/80 格）、显式空气、取消重开与 `INVALID` 零写入通过。M2 当时 `UNLOADED` 仅由引擎单测覆盖，真实未加载写入失败在 M4 补测；隔离 BDS 原生 `fillBlocks` 实测写入高度为半开区间 `[min, max)`：主世界 `{min:-64,max:320}` 中 `-64`/`319` 可写、`320` 可读但写失败、`-65`/`321` 不可写，空范围被拒绝。
- **M3**：`defineSteppedBuilding` / `generateBuildingSteps` 与迷你可信示例 `examples/procedural-maze/building.ts` 已通过本地与隔离 BDS `1.26.70.3` 验证：`11×13` 572 格与 `15×15` 1125 格本地对照、BFS、锚点平移、生成中取消零写入、写入取消与双任务轮转。详见下方 M3 与[隔离 BDS smoke 验证](bedrock-smoke.md)。
- **M4（实测）**：受限 JSON 程序与动态注入已通过隔离 BDS `1.26.70.3` 验收（含两段现场生成与真实未加载写入失败/首格保留），全量 418 项测试与 `bun run verify:packages` 通过；M4 当时未接 `server-net`，M5 已在外部 Addon/CLI 层完成集成，详见下方 M4/M5 与[隔离 BDS smoke 验证](bedrock-smoke.md)。

M1-M5 已本地交付，尚未发布。M2/M3 实际用法见[M2/M3 Bedrock 写入适配器](bedrock-sdk.md)，M4 程序契约与错误映射见[受限建筑程序 ProgramV1](building-program.md)，M5 外部 Addon/CLI 流程见[Agent 连接桥实操](connect.md)与[CLI 参考](cli.md)，隔离验证证据集中在[隔离 BDS smoke 验证](bedrock-smoke.md)。

## 产品边界

BEWright 对外提供可独立组合的 TypeScript SDK。建筑作者写一次生成逻辑，就能在本地预览、写入离线世界，或在 Minecraft 内按当前参数计算并放置。已有 CLI 继续维护，作为公共 SDK 的消费者。大型固定建筑优先离线导入。

**首要交付目标：** 外部开发者只安装所需的包，用一个最小行为包就能生成建筑。换成网页编辑器、在线建筑库或游戏框架时，SDK 无需识别调用方。任何具体游戏的迁移都不阻塞 SDK 发布。

| 属于 SDK | 由外部应用决定 |
|---|---|
| 建模、参数校验、程序解析、几何计算、锚点与诊断 | 建筑内容、种子、生成策略和触发时机 |
| 资源上限、范围校验、任务进度、取消和失败报告 | 用户身份、权限、场地分配、并发占用和失败恢复 |
| Bedrock 方块解析、跨 tick 调度、区块拆分与有限重试 | 维度与落点、预加载、清场、玩家提示和玩法生命周期 |
| 接受调用方传入的程序文本或数据 | `server-net`、HTTP、鉴权、AI 服务、在线目录、命令和表单 |

仓库可以保留最小示例和兼容性测试。可直接运营的 Addon、后端和业务协议由外部项目维护。

## 包边界与依赖方向

| 模块 | 现状与计划 |
|---|---|
| `@bewright/core` | 复用 `Structure`、`Components`、分块存储与坐标变换。保持无宿主依赖。 |
| `@bewright/authoring` | 复用 `defineBuilding`、参数声明和校验。为可移植部分提供轻量入口。 |
| `@bewright/blocks` | 分清可移植的方块逻辑、完整注册表和本地资源文件读取。按需加载。 |
| `@bewright/runtime`（本地已有 M1/M3/M4 实现，未发布） | 提供 `defineBuilding` / `defineSteppedBuilding`、同步 `generateBuilding`、分步 `generateBuildingSteps` 与受限 JSON `parseProgram` / `ProgramV1` 解析执行，输出合成模型、声明范围、解析参数与局部锚点。独立发布、诊断及后续扩展仍属后续计划。 |
| `@bewright/bedrock`（本地已有 M2/M3/M4 实现，未发布） | 包根提供 `startBuild(definition, options)`：接受普通、分步或 `parseProgram` 定义，通过 runtime 分步生成（`stepsPerTick` / `maxSteps` / `progress.generationSteps`），返回世界坐标 `anchors`，适配 `@minecraft/server` 按 tick 预算写入，支持取消、共享 FIFO 调度与未加载有限重试。M4 已通过验收并覆盖真实未加载写入失败与首格保留；SDK 包不依赖网络；发布仍属后续计划。消费者只使用包根入口，不深层引用内部 `createBuild` / `engine.ts`。 |
| 外部 `apps/addon` + CLI `connect`（M5 本地交付，未发布） | 官方薄行为包与 `/mc/` 本机连接桥只在外部示例/CLI 层使用 `server-net` / `server-admin` 暴露游戏能力；不属于 SDK 包依赖，仅本地交付，未发布、未线上部署。 |
| `@bewright/preview`、`@bewright/world` 等 | 继续承担本地预览和离线交付。沿用现有 `structure`、`raster`、`leveldb` 等分工。 |

依赖方向为 `bedrock → runtime → 可移植建模模块`。`@minecraft/server` 由游戏提供，只在适配器引用。runtime 不引用 Minecraft、BEGame、网络、文件系统或预览器。Bedrock 存档读写仍属于 `world`。保留 `bewright` 现有公共入口；先验证独立包安装，再决定是否增加便捷转导出，避免维护两套实现。

## 两种输入，共用一条执行路径

### A. 随包提供的可信建筑函数

行为包只转译和打包源码及依赖。调用时在游戏内执行 `build(args)`，保留现有 `Structure` 和 `Components` 返回值。数字、布尔值和字符串沿用[建筑内容契约](buildings.md)。函数策略通过建筑工厂注入，例如 `createTerrain({ heightAt })`。本地预览和游戏使用同一个工厂，复现时记录策略版本、种子与参数。

当前本地实现：`@bewright/runtime` 提供同步 `generateBuilding(definition, params = {})`、分步 `generateBuildingSteps` / `defineSteppedBuilding` 与受限 JSON `parseProgram`，返回模型、解析参数与局部锚点；它不执行离线 `check()`，单步仍是不可抢占的同步代码。`@bewright/bedrock` 的 `startBuild(definition, options)` 通过该分步入口按预算生成并写入，支持取消、共享 FIFO 调度与有限重试；`parseProgram` 执行中的 `ProgramError` 经 `done` 包装为 `BuildError('INVALID')`，原始错误在 `cause`。详见[建筑内容契约](buildings.md)、[受限建筑程序 ProgramV1](building-program.md)与[M2/M3 Bedrock 写入适配器](bedrock-sdk.md)。

### B. 运行时传入的新建筑程序

当前 M4 已实现版本化的受限 JSON `ProgramV1` 与 `parseProgram`（解析时同步校验、`program-execute.ts` 分步执行），支持整数参数、局部变量、算术/比较/确定性 `rand`、`if`/`repeat`、`fill`/`set` 与命名锚点；不解释任意 JS/TS，不访问宿主对象、网络、命令或文件系统，限制只可调低。完整格式、限制与错误见[受限建筑程序 ProgramV1](building-program.md)。

M4 已验收：同一隔离 BDS `1.26.70.3` 在 `worldLoad` ready 后通过 `scriptevent` 传入两段未打包程序 JSON 得到 270/155 格并与本地一致；另以第三段两格程序验证写入失败/未加载部分结果保留。M5 已在外部 Addon/CLI 层接入 `server-net` 并通过真实 HTTP/WS 集成，详见 M4/M5 与[隔离 BDS smoke 验证](bedrock-smoke.md)。

两种输入都经过参数解析、模型生成、范围与方块检查、目标输出。预览器和离线写入器可消费同一模型。方块合并和内部批次格式由 SDK 维护，宿主无需生成或解析[放置计划](placement-plan.md)。

## 外部调用体验（M4 本地接口；M5 外部 Addon/CLI 集成）

`parseProgram(text, limits?)` 与 `startBuild(definition, options)` 均已本地实现；`parseProgram` 的静态/解析错误直接抛 `ProgramError`，经 `startBuild` 执行时的程序错误在 `done` 中以 `BuildError('INVALID')` 拒绝并保留 `cause`。下面示例中的 `onSessionEnd`、`report` 等由调用方提供；`server-net` 只存在于外部 Addon/CLI 连接层，SDK 包保持无网络依赖。M5 外部联调已本地完成，尚未发布。

```ts
import { parseProgram } from '@bewright/runtime';
import { startBuild } from '@bewright/bedrock';
import arch from './buildings/arch';

// 外部调用方已完成鉴权、选址和内容获取。两种输入任选其一。
const source = text === undefined ? arch : parseProgram(text, parseLimits);
const job = startBuild(source, {
  dimension, origin, params, allowedBounds, limits,
});
const unsubscribe = onSessionEnd(() => job.cancel());
try {
  const { bounds, anchors, stats } = await job.done;
  report({ bounds, anchors, stats });
} finally {
  unsubscribe();
}
```

`onSessionEnd`、`report` 和所有传入变量由调用方提供。普通本地建筑无需导入解析器。无 MC 的消费者应能单独执行生成并取得模型，不需要模拟 `Dimension`。

- **坐标：** `origin` 对应局部 `[0,0,0]`，允许负坐标。范围沿用半开区间。区分声明上限、实际生成范围和宿主授权的世界范围。适配器返回世界坐标锚点，生成器只定义局部坐标。显式空气清除方块，未设置位置保留原世界。
- **结果：** 允许生成器附带命名锚点，不强迫已有建筑改变返回类型。迷宫出口等结果随本次计算返回，避免再次运行随机算法。
- **任务：** 区分校验、生成、写入和终态；进度可报告已完成工作量，未知总量时不伪造百分比。`done` 仅在全部写入成功后兑现；取消和失败以可区分的错误拒绝，附阶段、位置或程序节点及已写入统计。取消幂等，终止后不再写入。已完成的写入不自动回滚。
- **资源：** 调用方设定上限，程序不能自行放宽。解析前限制输入大小，解析时限制深度和节点数，执行时累计指令、循环、模型占用、触及区块和写入体积。单条巨大填充也要先计费再分配。受限程序只能访问白名单操作，不能调用宿主 JS、命令、网络或世界对象。
- **可信代码的限制：** 普通同步 `build()` 无法被外部强制暂停。同步入口只承诺适合已验证的小型可信建筑；较大算法需要协作式分步生成。不要对任意 JS 宣称可抢占、可沙箱化或具有硬性时间上限。

## 开发顺序与验收

### M1 · 提取可移植入口，验证独立安装

**当前状态：已于 2026-12-29 验收通过。**

- 全量 358 项测试通过。
- 编译 CLI 从仓库外内容目录加载 `examples/demo-arch` 通过。
- `bun run verify:runtime` 使用真实本地 tarball 在空项目完成消费测试与依赖检查并通过；browser 示例 bundle 为 21896 字节。
- 隔离 BDS `1.26.70.3` 中实际行为包为 23665 字节；`height=4`、`height=7` 分别生成 74、80 格，与 Bun 逐格一致，BDS 正常退出。
- 未发布、未写入世界；完整证据见 [M1 隔离 BDS smoke 验证](bedrock-smoke.md)。

- 从 `packages/core/src`、`packages/authoring/src/definition.ts` 和现有参数逻辑开始。根入口还聚合预览、项目和导出模块，需检查实际打包依赖图。必要时统一调整建筑的公开导入路径，保留一份建筑文件。
- 验证工作区构建、包导出、类型声明和发布包内依赖。用仓库外的空项目安装打包产物，避免本地 `file:`、路径别名或重复的核心类型掩盖问题。
- **通过条件：** 同一份 `examples/demo-arch/building.ts` 在 Bun 和隔离 BDS 中以高度 4、7 生成一致的内存模型。记录行为包大小与依赖图，确认未带入 Node/Bun 内置模块、预览器、LevelDB、BEGame 或 `server-net`。

### M2 · 完成最小 Bedrock 写入闭环

**当前状态：已于 2026-12-29 验收通过。**

- `bun run verify:packages`：本地 tarball 空项目消费、类型/依赖与行为包打包检查通过。
- 隔离 BDS `1.26.70.3` 实际写入并逐格回读：`height=4` 74/74 格、`height=7` 80/80 格一致；显式空气清除成功且未写位置保持原方块；越界/非法参数/无效状态均以 `INVALID` 拒绝且零写入；取消后停止写入并可重开成功。
- `UNLOADED` 真实区块超时在 M2 时未在 BDS 中强制触发，仅由引擎单测覆盖（该场景在 M4 实测中补充覆盖）。
- 隔离 BDS `1.26.70.3` 原生 `fillBlocks` 实测写入高度为半开区间 `[min, max)`：主世界 `heightRange={min:-64,max:320}` 中 `-64` 与 `319` 可写，`320` 可读但写失败，`-65`/`321` 不可写；引擎拒绝空范围并覆盖混合模型 `INVALID` 零写入。
- 完整证据见 [隔离 BDS smoke 验证](bedrock-smoke.md) 与 [M2/M3 Bedrock 写入适配器](bedrock-sdk.md)。

- 实现 `startBuild`、结果和取消。参考已有跨区块填充与重试测试，调度独立于游戏框架。按实际 tick 控制写入格数和原生调用次数；一次 `yield` 不保证跨 tick。
- `compilePlacementPlan()` 当前按整个包围盒分配数组并同步扫描。小模型可用于对照，运行时优先增量遍历已触及区块。写入前校验范围、维度高度和方块状态，保持支撑顺序。只对未加载区块做有上限的重试。
- **通过条件：** 隔离 BDS 实际生成两种高度的拱门并逐格回读。覆盖负坐标跨区块、空气与留空、越界拒绝、错误状态、区块超时、取消及重开。首版限定已验证的普通方块，明确实体、容器 NBT、第二层等限制。

### M3 · 验证动态算法与分步生成

**当前状态：已于 2026-12-29 通过隔离 BDS 验收。**

- `examples/procedural-maze/building.ts` 使用 `defineSteppedBuilding` / `generateBuildingSteps` 与局部锚点；本地与隔离 BDS `1.26.70.3` 通过 `11×13`（572 格）与 `15×15`（1125 格）本地对照、BFS、锚点平移、生成中取消零写入、写入取消及双任务轮转。
- 双任务测试配置下每 tick 总最多 4/4 格与 4/4 生成步；这是小预算实测结果，默认 `blocksPerTick=4096` / `callsPerTick=64` / `stepsPerTick=32` 不代表最优。Bun 侧 `generateBuilding` 计时是宿主进程计时，不是 BDS 游戏内计时。
- 同步规划限制：单步 JS 不可抢占；生成完成后的模型稀疏扫描、锚点/范围/高度校验与唯一方块状态解析在一个预算片内同步完成，不按生成步切片；`maxBlocks` 在模型生成后检查。详见 [M2/M3 Bedrock 写入适配器](bedrock-sdk.md)。
- 完整记录见 [隔离 BDS smoke 验证](bedrock-smoke.md)。

### M4 · 支持运行时新程序

**当前状态：已于 2026-12-29 验收通过。**

- `@bewright/runtime` 导出 `parseProgram`、`ProgramV1`、`ProgramLimits` 与 `ProgramError`；`program-schema.ts`、`program.ts`、`program-execute.ts` 分别负责严格类型/契约、JSON 预检与静态校验、分步白名单执行。`parseProgram` 返回与 M3 兼容的 `SteppedBuildingDefinition`，可交给 `generateBuilding` / `generateBuildingSteps` 或 `@bewright/bedrock` 的 `startBuild`。
- 全量 418 项测试与 `bun run verify:packages` 通过。
- 隔离 BDS `1.26.70.3` 同一会话 ready 后经 `scriptevent` 传入两段此前未打包的程序 JSON，现场 `parseProgram` + `startBuild` 分别成功生成 270/155 格，逐格与锚点均与本地一致；非法指令、错误版本、执行超限与计算取消均零写入通过。
- 写入失败实测：第三段两格程序首格写入成功，第二格遇未加载区块重试 1 次后以 `UNLOADED` 拒绝；`blocksWritten=1`、`fillCalls=3`、`ticks=2`，等待 10 tick 后结果稳定，首格保留、不回滚。
- 错误与边界：`parseProgram` 静态/解析错误直接抛 `ProgramError`；经 `startBuild` 执行期间的错误以 `job.done` 的 `BuildError('INVALID')` 拒绝，`cause` 保留原始 `ProgramError`。程序只定义局部几何与锚点，限额不替代宿主 `allowedBounds` / `dimension.heightRange` / 方块业务授权；失败或取消不回滚已写入方块。SDK 不依赖网络；完整证据见[隔离 BDS smoke 验证](bedrock-smoke.md)与[受限建筑程序 ProgramV1](building-program.md)。

### M5 · 用外部消费者验收 SDK

**当前状态：已于 2026-12-29 本地交付并验收通过；未发布、未线上部署、未验客户端或远端 WSS。**

- 正式 Addon + CLI `connect` 已在隔离 BDS `1.26.70.3` 通过 `@minecraft/server-net` WebSocket 与真实 HTTP 集成：11 格写入 / 18 格逐格回读、重连、取消、鉴权拒绝、幂等/冲突与越界拒绝；预览 `--connect` 同端口复用已有模拟测试。完整证据与未覆盖项见[隔离 BDS smoke 验证](bedrock-smoke.md)。
- 网络仍只位于外部 `apps/addon` 与 CLI `connect` / `preview --connect` 层，SDK 包不依赖 `server-net`。调用方只处理输入、授权、生命周期与结果，无需深层导入、复制方块算法、手动驱动 tick、引入 BEGame 或安装完整 CLI。
- 本地上手见 [CLI 参考](cli.md)、[Agent 连接桥实操](connect.md)与[官方薄 Addon](addon.md)。发布前仍需准备安装步骤、兼容版本、错误/取消说明、资源限制和可运行样例，并完成发布渠道交付。

### M5.5 · 实机试建后的基础施工能力（A/B/C 已本地实现并端到端集成；合成大任务已隔离 BDS 验收，原四塔输入/客户端待验收）

2026-12-29 在 server4 超平坦测试服完成首次真实试建与拆除。以下为 **M5 代码的实测基线**，不代表 M5.5 结果：

- 凉亭 7×7×8 写入 105 格成功；拆除靠重新下发清空程序，没有通用移除功能。四塔城堡 57×57×42、跨 20 个区块、写入 15,009 格，由 Agent 手动拆成 6 个 `ProgramV1` 任务，并临时加/移常加载区域；清空 155,952 格又拆成 6 个任务，其中一个区块未加载失败后补清。过程慢，主要耗时在行式 `fillBlocks` 调用过多、逐格写入校验和 Agent 侧反复检查。
- 官方 Addon 目前只接受 `ProgramV1` 且白名单只有 8 种方块，无法使用完整 BEWright TypeScript 建模能力；大型建筑需手动拆分，区块加载依赖外部控制台，施工前后缺少统一流程。

M5 基线沿 X 按行合并并逐格回读。M5.5-A 已在本地实现区块内三维合并、按剩余写入预算切分、分级验证与 Addon 临时区块管理；M5.5-B 已本地实现 BuildPlan 编译/分批上传、客户端与服务端校验、可配置方块策略与生命周期接入点（见 [BuildPlan](build-plan.md)）；M5.5-C 已在本地实现实例分片持久化、冲突/授权/准确归属、部分失败/取消、精准拆除、可选完整快照恢复与独立授权清场，并端到端接入在线计划、HTTP/Addon 协议与 CLI（见 [Addon 实例管理核心](addon-instances.md)）。Addon 在线计划合并批次后直接调用 `@bewright/bedrock` 的 `startPlacement(plan, options)`，不再重建 `Structure`。默认无快照施工先捕获紧凑归属基线，`prewrite` 已有同种方块不会被误删；施工期间写入记录按预算缓冲批量持久化。现有 `ProgramV1` 单任务仍限 32,768 格、并发 2、消息上限 262,144 字符，并保持原写入链路兼容（不写入实例记录）；ProgramV1 声明范围与保护盒相交时已修正为写入前 `FORBIDDEN`。下文列出各阶段目标，按[游戏验收清单](game-acceptance.md)分别记录目标、实测与未验证项。

**M5.5 大任务隔离 BDS 验收（2026-12-29，合成负载，非原四塔城堡）**：仓库未找到四塔城堡真实可复现输入，`tools/bedrock-smoke/m5.ts --large` 使用明确标注为合成的 57×57×42、跨 20 个水平区块、15,009 格、5 种材质、带 VOID 空隙与 3 个预置同种方块的城堡规模计划。隔离 BDS `1.26.70.3` 临时新世界 53 项检查全部通过：8 批次单任务上传、全量回读 15,009/15,009、默认无快照写入（`order:'chunk'` + `batchMode:'hybrid'`、4096/64 预算下提交到 `done` 1.59 s，`fillCalls=153`,`mergedBoxes=955`,`ticks=4`，记录 36,444 字节）、BDS 重启后持久化实例仍完整、拆除写 15,005 格并跳过 3 个施工前同种方块与 1 个玩家修改（2.19 s/36 ticks）、全部写入格真实移除且预置/修改/空隙哨兵保留、15,009 格完整快照恢复（记录 272,964 字节，构建 3.06 s/恢复 5.34 s）、独立授权 155,952 格快速清场（20 fillCalls/6 ticks/493 ms，`readCells=0`,`verifiedCells=0`，边界哨兵保留）并全部回读为空气；ProgramV1 与清场保护盒越权均 `403 FORBIDDEN`。**绯云城原模型端到端对照**：仓库现成 `buildings/vermilion-citadel` 32,-60,-100（37,881 格、两批、7,099 原始盒、full、无快照）在隔离 BDS 中从优化前 64.71 s / 7,148 fillCalls / 450 ticks / 113 次落盘（`flushMs=36.22 s`）降到默认 hybrid 后 6.80 s（含本地生成 7.31 s）/ 692 fillCalls / 11 ticks / 11 次落盘，`hookCalls=instance.recorded.boxes=7100` 逐盒记账、`recorded.cells=37881/confirmedCells=37881`；终态实例可精准拆除（178 ticks）。**快速强制清场**：`clear --confirm` 与 `demolish --force-clear --confirm` 使用 16×16 区块列、单盒 ≤32,768 格、air permutation 缓存、每 tick ≤32,768 格的分块原生 `fillBlocks`，不逐格读取/验证，需独立 `clear` 权限/显式确认/保护盒与冲突检查。隔离 BDS 中 155,952 格 `--large` 清场 493 ms（20 calls/6 ticks/0 reads/0 verified）；绯云城实际写入 bounds `[33,-60,-99)..[126,-4,-5)`=489,552 格的 CLI 整盒强拆 1.56 s（42 calls/18 ticks/0 reads/0 verified，含额外 VOID 方块删除在盒内、5 个边界外哨兵保留），终态实例 `demolished` 并释放租约；删除后独立全量回读 489,552 格全 air/0 不匹配；缺 confirm/换 replacement/其他实例冲突/clear 冲突均按 400/400/409/409 拒绝；`--citadel` 50 项检查全过。Addon 侧剩余主因是持久化落盘（周期 1.96 s + 终态 0.43 s）、基线读取 1.62 s 与准入 1.01 s；详细重叠口径见[隔离 BDS smoke 验证](bedrock-smoke.md)。原四塔城堡真实输入/preview 一致性、特殊 NBT 与客户端仍未验证。

#### A. 施工引擎：三维合并、预算、验证与区块管理

**阶段证据**：同一隔离 BDS 测试用例中，57×4×57 石材平台跨 20 区块，单任务写入 12,996 格。保持全量验证时，行式与三维合并两次运行分别调用 `fillBlocks` 1,140 / 45 次，SDK 用时 84 / 38 tick，HTTP 端观察约 4.45 / 2.10 秒。首次读取与施工结束重连后读取均为 `UNLOADED`，施工期间自动加载。单次对照仅用于该平台，未验证四塔城堡、客户端或线上部署。复测见[隔离 BDS 流程](bedrock-smoke.md)。

**剩余工作**：当前按区块列分配规划网格，规划和状态解析仍同步执行；统一跨 tick 预算、各阶段独立耗时、超出加载容量的滚动分片和关服清理实测尚待完成。当前 Addon 最多为单任务预加载 64 个水平区块，超额直接拒绝。

- **三维合并**：把引擎的 X 行合并升级为与 `compilePlacementPlan` 同语义的确定性三维长方体合并（同状态、半开、不重叠、保留显式空气/留空语义），按触及区块与调用预算切分为仍是三维的子长方体，不退回 X 行，也不让单次 `fillBlocks` 跨未加载区块或超过剩余预算；采用增量/分片规划，避免照搬 `compilePlacementPlan` 的整包围盒数组。合并算法统一并补充与放置计划的对照测试。
- **预算与性能计量**：生成、规划、合并、状态解析、写入、验证和未加载重试全部计入统一 tick 预算；每次 `fillBlocks` 不超过本 tick 剩余 `blocksPerTick`，`callsPerTick` 计入失败与重试，保留现有 `4096/64/32` 上限且调用方只能调低。`stats` 增加合并矩形数、实际验证模式、检查/失败格数、重试与分阶段耗时（游戏内以 tick 为准，可得的墙钟单独记录）；大任务在单任务内分片推进并报告进度，不靠 Agent 手动拆任务。
- **验证分级（SDK 严格默认）**：`startBuild` 增加显式验证选项，至少 `full` / `sample` / `auto` / `none`；SDK 默认 `full`，保持现有每次 `fillBlocks` 后逐格回读，调用方不得隐式降级。`sample` 使用确定性抽检并覆盖每个填充的首末格与边界；`auto` 按体积阈值选择并记录实际策略；`none` 只写不读。结果和错误必须报告实际策略与检查统计，抽样/none 不得表述为全量验证；Addon 可配置默认策略，Agent 不再默认叠加全量 `inspect`，需要全量核对时显式执行。
- **Addon 自动加载/释放区块**：Addon 对施工涉及区块自动建立临时加载（先在当前 BDS `1.26.70.3` 验证可用 API/命令、权限与并发限制，不预设实现），按任务/实例引用计数；完成、取消、失败、停用或卸载时释放，释放失败有界重试并记录。同时加载的区块数受预算约束，不再依赖人工控制台 `tickingarea`；区块仍不可用时以 `UNLOADED` 失败，不掩盖。

#### B. Agent 在线建筑：本地生成与预览，分批传输施工计划

**当前状态：本地端到端实现、单测/构建与隔离 BDS `1.26.70.3` 计划上传联调已完成（2026-12-29，工作区未提交）；绯云城原模型隔离 BDS 性能验收通过（`--citadel` 50 项检查），真实四塔城堡输入与客户端外观仍待验收。** 隔离 BDS 中 4×1×4/5 批次计划经真实 HTTP `/mc/plans*` 写入 15 格、`full` 验证、显式空气/VOID 回读、同清单幂等与 `minecraft:sand` 策略拒绝均通过；在线计划默认 `order:'chunk'` + `batchMode:'hybrid'`（`ListBlockVolume` 小盒合并 + `containsBlock` 全量验证，缺失支持自动退回逐盒；`layer`/`boxes` 可配置保留），详见[隔离 BDS smoke 验证](bedrock-smoke.md)。 `@bewright/core` 导出 `BuildPlan` 契约、`compileBuildPlan`、`parseBuildPlanManifest`、`parseBuildPlanBatch`、`validateBuildPlanBatchAgainstManifest`、`materializeBuildPlanBatches` 与可配置 `BlockPolicy`；CLI 新增 `bewright plan`，连接桥新增 `/mc/plans` 与批次路由，Addon 新增 `plan`/`planBatch`、累计缓存/上传期限/总预算、策略与 `BlockPermutation` 状态解析校验；控制器暴露 `beforeWrite`/`onBoxWritten`/`onTerminal` 生命周期钩子供 C 实例记录接入。详见 [BuildPlan 与在线施工计划](build-plan.md)。

- **Agent 在线建筑（规划）**：Agent 在本地用 Bun 执行 TypeScript 建筑源码，预览并确认最终模型。`compilePlacementPlan` 将同一模型编译为[放置计划](placement-plan.md)，合并同状态方块为互不重叠的长方体，保留显式空气。连接桥只向 Addon 发送施工计划及其数据批次，不传输 TS 或 JS 源码。单次编译区域体积上限为 2,000,000 格，超限时先拆区域再编译。
- **游戏内生成（已有）**：游戏开发者将可信建筑函数随行为包打包，运行时传入参数和种子，由 `@bewright/runtime` 与 `@bewright/bedrock` 在游戏内生成和写入。现有受限 JSON `ProgramV1` 接口继续保留。
- **单任务与批次**：一个 `BuildPlan` 对应一个任务 ID，按任务 ID 和批次序号去重，同一序号内容不同报 `CONFLICT`。服务端限制每个任务的累计缓存大小与上传期限，批次未齐或校验失败不开始写入。客户端断线或等待超时只查询原任务，不推断施工已停止，不自动换 ID 重发。服务端确认取消、失败或任务过期后停止后续批次并释放缓存，已写方块不回滚。
- **BuildPlan 前移**：把 M6 的 `BuildPlan` 契约前移到 M5.5，作为 CLI/Agent、Addon 与实例记录共用输入：源建筑 id/版本摘要或计划摘要、参数、种子、维度、origin、声明范围、目标世界范围、方块策略、验证级别、批次清单与内容摘要、任务 ID；M6 只在其上增加选区、旋转与玩家确认交互。
- **服务端校验**：Addon 对每个批次校验计划版本、尺寸/消息上限、批次完整且覆盖无重叠、调色板状态可解析、世界坐标落在 `bewrightBounds` 与 `dimension.heightRange`、方块策略及总量预算；全部通过后才开始写入，失败在写入前以 `INVALID` / `FORBIDDEN` 拒绝。不信任 Agent 本地生成的模型、坐标或方块列表。
- **方块策略**：以按世界/Addon 配置的策略替换固定 8 种白名单；默认允许普通稳定方块与显式空气，拒绝流体、掉落/受重力方块、危险、未知/不可解析及动态方块，可按部署扩展允许/拒绝列表与状态限制。策略同时覆盖计划批次、`ProgramV1` 及拆除/恢复写入，实际写入前由游戏内 `BlockPermutation` 解析复验；保留收窄到旧白名单的配置方式。

#### C. 实例记录、冲突与部分失败

**当前状态：本地实现、端到端集成、单测/构建与隔离 BDS `1.26.70.3` 联调已完成（2026-12-29，工作区未提交）；动态属性容量边界、特殊方块/容器 NBT 与真实四塔城堡输入仍未完成。** 隔离 BDS 临时新世界 `--large` 53 项与 `--citadel` 50 项检查全部通过：在线计划快照/实例记录、`/mc/instances` 与 CLI 查询、无快照恢复拒绝、覆盖冲突 `CONFLICT` 与显式 `confirmOverwrite` 归属转移（含同材质 no-op 保留原所有权）、CLI 拆除、外部修改跳过不改写、独立确认清场、远端计划自动临时区块租约与终态释放，以及绯云城原模型端到端性能/逐盒记账、489,552 格整盒强拆/155,952 格快速清场与拒绝路径；详见[隔离 BDS smoke 验证](bedrock-smoke.md)。`@bewright/bedrock` 新增 `startPlacement(plan, options)` 固定入口（`PlacementOptions = Omit<BuildOptions,'params'>` 加 `order`/`batchMode`），Addon 在线计划直接使用。实现与协议见 [Addon 实例管理核心](addon-instances.md)。

- **实际写入记录**：Addon 按实例分片持久化任务 ID、计划摘要、时间、验证级别与施工状态。逐批记录已提交的区域和预期方块状态，区分回读确认、未验证和结果未知的格。取消或失败时保留已完成子集与中断位置。实测世界动态属性容量，写入前预留记录空间，容量不足时拒绝开工。
- **冲突**：服务端授权和保护范围始终生效。与现有实例重叠时报告 `CONFLICT`，只有具备覆盖权限且显式确认后才能覆盖。拆除或恢复前逐格比对当前状态；玩家改动、归属不明或无法确认施工前是否已有同种方块时，默认跳过并报告。回读匹配只能证明当前状态，不能单独证明归属。
- **拆除 / 恢复 / 清场**：
  - **拆除**：按实例实际写入记录清除或替换该实例的方块（通常写空气），只处理属于该实例且当前状态匹配或经确认的格，冲突可见。
  - **恢复**：施工前完整保存待覆盖各格的原始状态，读取和存储计入预算。快照缺失、不完整或无法还原特殊数据时拒绝恢复；抽样结果不能充当快照。
  - **清场**：对指定矩形范围批量写入显式空气，不依赖实例或快照，也不恢复原状，用于施工前清理或彻底清除；必须单独授权并计入范围与预算，不能当作实例拆除。

#### 四塔城堡验收（目标，未实测）

以下以 server4 实测基线为对照，均为 M5.5 待验收目标，不是已达成结果（隔离 BDS 已用小任务验证实例/拆除/恢复/清场链路，不代表四塔城堡或性能目标已达成）：

- **默认链路**：同一份四塔城堡 TS 本地生成并与 `preview` 外观一致；一个 `BuildPlan`/任务经 `compilePlacementPlan` 分批传输完成 57×57×42、跨 20 区块、15,009 格写入，无需 Agent 手动拆成 6 个 `ProgramV1` 任务，也无需外部控制台加常加载区；SDK 默认 `full` 验证通过，无 `UNLOADED`，结束后临时加载区块全部释放。
- **校验与策略**：越界、错误高度、非法或被禁方块、批次缺失/重叠/摘要不符均在写入前按既有错误码拒绝；显式空气与留空行为与本地模型一致；Agent 不再默认额外全量回读。
- **性能与计量**：记录并对比基线（任务数、批次/消息数、`fillCalls`、合并矩形数、`ticks`、验证格数、重试、分阶段与总耗时）；目标是减少任务数、`fillBlocks` 调用和人工步骤，具体数值以实测记录为准，未测前不写收益结论；本地 Bun 计时与 BDS 游戏内计时分开报告。实测（绯云城原模型 37,881 格两批、隔离 BDS）从优化前 64.71 s / `fillCalls=7148` / 450 ticks / 113 次落盘，降到默认 `order:'chunk'` + `batchMode:'hybrid'` + 4096/64 预算下 6.80 s（含本地生成 7.31 s）/ `fillCalls=692` / 11 ticks / 11 次落盘；`full` 验证仍检查全部 37,881 格，7,100 次逐盒回调全部记账且拆除后全量回读 0 不匹配。详见[隔离 BDS smoke 验证](bedrock-smoke.md)。
- **实例与拆除**：成功写入后实例记录覆盖实际写入的 15,009 格；默认精准拆除只移除实例方块并报告外部修改冲突；有快照时恢复原始地形，无快照明确拒绝；清空 155,952 格作为独立快速清场操作完成（单任务或受预算分批），包括区块未加载失败场景，不得混称恢复或拆除；显式 `--force-clear --confirm` 仅清空实例实际写入包围盒且需独立 clear 授权、确认、保护区/冲突检查与警告。
- **回归与边界**：凉亭 7×7×8 / 105 格及 M1-M5 现有用例通过；取消/部分失败（含模拟 `UNLOADED` 与未加载块）后实例标记为部分并保留已写方块；`sample` / `auto` / `none` 仅在显式配置下使用并在结果中如实标注。

### M6 · 选址、摆放与确认体验（规划，未实现）

在 M5.5 的默认生成、传输、实例记录与 `BuildPlan` 之上，补充玩家与 Agent 的选址和摆放交互：

1. **圈地**：Agent 指定范围，或玩家用工具点选两个对角点。官方 Addon 用线框或粒子显示选区和尺寸；选区不能超出服务端授权范围，并与建筑实际包围盒区分显示。
2. **摆放与旋转**：玩家可手动指定落点、平移、升降或按 90° 旋转。用不同颜色区分施工选区与建筑实际包围盒，标出朝向和入口锚点；旋转同步更新锚点、方向性方块状态、世界范围和实例记录，预览与最终写入使用同一 `BuildPlan` 变换。
3. **施工计划与确认**：沿用 M5.5 前移的 `BuildPlan`（源码/计划摘要、参数、种子、选区、落点、朝向、覆盖策略与验证级别）。修改后刷新预览并重新确认，确认前不写入；取消预览不写入，开工后取消不回滚已写方块。
4. **实例管理与高级预览**：基于实例实际写入记录支持移动、旋转、替换、拆除与恢复（冲突和部分失败规则同 M5.5）；评估镜像和完整建筑的半透明/幽灵预览。

SDK 负责几何变换、`BuildPlan`、写入与进度报告；官方 Addon 负责授权、区块管理、实例持久化、选区、显示和玩家交互。

## 后续可选验证

PartyGames 可先用末地之柱验证参数、出生点和实际场地同步，再用 2D 矿工验证双维度与大批量随机方块。大厅容量、清场和游戏切换由该项目自行设计。这些迁移独立排期，SDK 的接口与发布验收以通用示例为准。

每阶段分别记录类型检查、单元测试、独立打包、隔离 BDS 实测与未验证项。以[游戏验收清单](game-acceptance.md)区分模型一致、世界回读和实际游戏观察。
