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
## 后续可选验证

PartyGames 可先用末地之柱验证参数、出生点和实际场地同步，再用 2D 矿工验证双维度与大批量随机方块。大厅容量、清场和游戏切换由该项目自行设计。这些迁移独立排期，SDK 的接口与发布验收以通用示例为准。

每阶段分别记录类型检查、单元测试、独立打包、隔离 BDS 实测与未验证项。以[游戏验收清单](game-acceptance.md)区分模型一致、世界回读和实际游戏观察。
