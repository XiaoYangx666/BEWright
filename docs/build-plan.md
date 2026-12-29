# BuildPlan 与在线施工计划（M5.5-B）

`BuildPlan` 是 CLI/Agent、Addon 与后续实例记录共用的版本化施工计划契约。Agent 在本地用 Bun 执行 TypeScript 建筑源码并确认模型后，由 `compileBuildPlan` 把同一模型编译为放置计划批次；连接桥只传输计划清单与数据批次，不传输 TS/JS 源码，Addon 也不执行 Agent 的代码。

契约与纯数据实现位于 `@bewright/core`（`build-plan.ts`、`block-policy.ts`、`sha256.ts`），CLI 命令为 `bewright plan`，本机桥接接口为 `/mc/plans*`。

## 编译与批次

```ts
import { Structure, block, compileBuildPlan } from '@bewright/core';

const world = new Structure();
world.fill({ min: [0, 0, 0], max: [4, 1, 4] }, block('stone'));
const { plan, batches } = compileBuildPlan(world, {
  taskId: 'task-1',
  source: { id: 'my-building', digest: '<optional sha256>' },
  declaredBounds: { min: [0, 0, 0], max: [4, 1, 4] },
  origin: [10, 64, 20],
  params: { height: 1 },
  seed: 0,
  verification: 'full',
  blockPolicy: { preset: 'default' },
});
```

- 每个批次内部的 `plan` 是 [放置计划](placement-plan.md) v1：`palette` 只包含该区域出现的状态，`fills` 是不重叠的半开长方体（相对 `region.min`），显式空气保留，VOID 不产生填充。
- `declaredBounds` 是模型局部坐标（`origin` 对应局部 `[0,0,0]`，允许负坐标）；`worldBounds = origin + declaredBounds`。
- `compilePlacementPlan` 单次区域体积上限 2,000,000 格。`compileBuildPlan` 在超限时先按最长轴递归拆分区域再编译；批次 canonical JSON 超过 `maxBatchBytes`（默认 90,000 字节，给 HTTP 包装留余量）时继续拆分区域，直到每批都能放入连接桥 128 KiB 请求体。
- `plan.planDigest` 是除 `planDigest` 外整份清单（含 `taskId`、source、params、seed、范围、策略、验证级别和批次摘要清单）的 canonical JSON SHA-256。
- 批次 `digest`/`bytes` 按 `canonicalJson(batch)`（对象键排序、数组顺序保留）的 SHA-256 与 UTF-8 字节数计算；同一模型与参数得到确定性的清单和批次。

### 清单字段

| 字段 | 含义 |
|---|---|
| `version` | 固定 `1` |
| `taskId` | 1..64 字符，`[A-Za-z0-9._:-]`，一个计划一个任务 ID |
| `source` | `{ id, digest? }` 源建筑标识与可选版本/源码摘要；不含源码内容 |
| `params` | 建筑参数（最多 32 项，原始字符串/布尔/有限数字） |
| `seed` | 记录的计划种子（安全整数） |
| `dimension` | 固定 `'overworld'` |
| `origin` | `[x,y,z]` 世界落点 |
| `declaredBounds` | 模型局部半开声明范围 |
| `worldBounds` | `origin + declaredBounds` 世界半开范围 |
| `blockPolicy` | 声明式方块策略描述；服务端实际策略以 Addon 配置为准 |
| `verification` | `full` / `sample` / `auto` / `none`；可请求比服务端配置更严格，不能降级 |
| `batches` | `{ index, region, digest, bytes, fills, blocks }[]`；`region` 为局部坐标，批次覆盖 `declaredBounds` 且互不重叠 |
| `anchors?` | 可选局部坐标命名锚点 |
| `planDigest` | 上述清单的 SHA-256 |

### 批次

```json
{
  "version": 1,
  "taskId": "task-1",
  "index": 0,
  "region": { "min": [0, 0, 0], "max": [4, 1, 4] },
  "plan": { "version": 1, "size": [4, 1, 4], "palette": [], "fills": [] }
}
```

`parseBuildPlanManifest`、`parseBuildPlanBatch`、`validateBuildPlanBatchAgainstManifest` 与 `materializeBuildPlanBatches` 均从 `@bewright/core` 公开导出。`materializeBuildPlanBatches` 可把已校验批次还原成局部坐标 `Structure` 供本地消费者使用；**Addon 写入不再重建 Structure**，而是把各批次的 `PlacementPlan` 合并后直接调用 `@bewright/bedrock` 的 `startPlacement(plan, options)`。

## 方块策略

`createBlockPolicy(config)` 提供默认、旧白名单收窄和自定义策略：

```json
{
  "preset": "default",
  "allow": ["mod:custom_block"],
  "deny": ["minecraft:stone"],
  "allowOnly": ["minecraft:stone", "minecraft:air"],
  "states": {
    "minecraft:oak_stairs": {
      "allow": { "upside_down_bit": [false], "weirdo_direction": [0, 1, 2, 3] },
      "deny": { "weirdo_direction": [3] }
    }
  }
}
```

- 默认 `preset: "default"` 允许普通稳定方块与显式空气；默认拒绝流体（水/熔岩/气泡柱等）、掉落/受重力方块（沙/砾石/混凝土粉末/铁砧等）、危险或特殊动态方块（TNT、火、命令/结构方块、传送门、重生锚等）、未显式允许的其他命名空间以及常见方块实体/容器（箱子、熔炉、漏斗、告示牌等）。
- `deny` 始终优先；`allow` 可以显式放开默认分类（仍受实际游戏解析限制）；`allowOnly` 存在时只允许列表内方块；`preset: "legacy"` 收窄为旧 8 种白名单（`stone`、`stone_bricks`、`air`、`dirt`、`cobblestone`、`oak_planks`、`glass`、`oak_log`）。
- `states` 可限制具体状态值；`allow` 中列出的状态键必须出现且值在列表内，`deny` 中的值被拒绝。
- 策略同时用于 `ProgramV1` 的方块名、`BuildPlan` 调色板与状态、以及后续拆除/恢复写入（通过生命周期上下文中的 `blockPolicy`）。Addon 在写入前还会用游戏内 `BlockPermutation.resolve` 复验每个调色板状态，状态解析失败不会开始写入。

## Addon 协议与校验

配置变量 `bewrightBlockPolicy` 为可选 JSON 字符串（省略时为默认策略）。`bewrightVerification` 作为服务端下限；计划请求更严格级别时取更严格者。

新增方法：

- `plan`：`params: { plan: BuildPlan, snapshot?: boolean, confirmOverwrite?: boolean }`（也兼容直接传清单）。校验版本、任务 ID、清单摘要、范围、`bewrightBounds`、维度高度范围、批次清单覆盖无重叠与总量预算；通过后创建任务等待批次，重复提交同一任务 ID + 同一清单与选项幂等返回，不同清单或选项返回 `CONFLICT`。`snapshot: true` 要求在写入前完成完整施工前快照；`confirmOverwrite: true` 仅在服务端开启 `overwrite` 权限时覆盖已有实例冲突。
- `planBatch`：`params: { id, index, batch }`。校验批次语法、`region`/`size`、调色板与状态、填充不重叠且在边界内、批次摘要/字节/格数/填充数与清单一致、方块策略与实际状态解析。同一任务 ID + 批次序号 + 相同内容幂等；同一序号不同内容返回 `CONFLICT` 且不破坏已缓存原批次；其他校验失败或超预算会使任务失败并释放缓存。

批次未齐不开始写入。全部批次到达后，Addon 先做范围/策略/实例冲突与容量检查（`beforeWrite` 钩子仍在此阶段同步触发，失败阻止开工），需要时按要求先异步捕获完整快照并等待完成；未请求完整快照时先异步捕获紧凑归属基线（只记录施工前已等于目标状态的格，不启用恢复），然后合并批次放置计划并直接调用 `startPlacement`；不再重建 `Structure`。写入与快照共用临时区块租约，每次成功填充通过 `onBoxWritten`（SDK 钩子与控制器实例记账共用同一实际写入事件）记录到实例，终态按成功/失败/取消更新实例记录并触发 `onTerminal`。任务终态、取消或上传超时后不再接收新批次并释放缓存；已写方块不回滚，实例保留已完成子集与中断原因。

#### 预算与期限（默认值）

| 限制 | 默认 | 位置 |
|---|---|---|
| 单批 canonical 字节 | 96 KiB（编译默认 90,000） | 清单校验与批次接收 |
| 任务累计缓存字节 | 4 MiB | 清单与逐批缓存 |
| 总格数 | 262,144 | 清单校验 |
| 声明范围总体积 | 4,000,000 | 清单校验 |
| 批次数量 | 64 | 清单校验 |
| 上传期限 | 6,000 tick | `scheduleTimeout`，超时任务失败并释放缓存 |

Addon 控制器选项（`maxPlanBatches` / `maxPlanBlocks` / `maxPlanVolume` / `maxPlanBytes` / `maxPlanBatchBytes` / `planUploadTicks` / `planLimits` / `planOrder` / `planBatchMode` / `instanceLimits`）可进一步调低或切换兼容模式。`ProgramV1` 沿用 `ADDON_BUILD_LIMITS`（`maxBlocks: 32768`）；计划施工默认 `ADDON_PLAN_LIMITS = { blocksPerTick: 4096, callsPerTick: 64, stepsPerTick: 8, maxChunkRetries: 2, maxSteps: 100000, maxBlocks: 计划预算 }`，`ADDON_PLAN_BUDGET_CONSERVATIVE` 保留旧 `512/16/8` 负载；`bewrightPlanLimits` 可覆盖并截到 SDK 上限 `4096/64/32`。默认 `bewrightPlanOrder='chunk'` + `bewrightPlanBatchMode='hybrid'`（稳定方块在线计划快速路径：按水平区块列先成形，稀疏小长方体合并为有界 `ListBlockVolume`；SDK 无 `ListBlockVolume`/`fillList` 时自动退回逐盒；`full` 验证通过原生 `containsBlock` 或逐格回退保持全量检查）；兼容/保守模式可设 `bewrightPlanOrder='layer'` 与 `bewrightPlanBatchMode='boxes'`。绑定控制器集成默认 `bewrightInstanceLimits={maxReadsPerTick:2048,maxWritesPerTick:512,maxWriteCallsPerTick:32}`（保守 `512/512/32`）。写入记录缓冲默认 `ADDON_PLAN_FLUSH={maxCells:2048,maxTicks:16}`：每个调度检查点（每 tick 至多一次）若累计达到 2048 格或距首次待写已 16 tick 则调用 `recordBatch`；单 tick 写入量可高于 2048 格，下一 tick 立即刷新，因此重载丢失上界约为“一个写入 tick 的块数 + 缓冲阈值”。两者都走 Addon 的临时区块加载/释放。`bewrightInstancePermissions` 控制实例 build/overwrite/demolish/restore/clear 权限（默认 overwrite/clear 关闭），`bewrightProtectedAreas` 提供保护盒；服务端策略与权限不会被客户端请求放宽。

## 连接桥 API

所有 `/mc/*` 请求仍要求 `Authorization: Bearer <BEWRIGHT_TOKEN>`，请求体上限 128 KiB；桥只转发，不保存任务：

| HTTP 接口 | 转发 method | 请求体 |
|---|---|---|
| `POST /mc/plans` | `plan` | `BuildPlan` 清单 JSON |
| `POST /mc/plans/:id/batches/:index` | `planBatch` | 批次 JSON（`taskId`/`index` 必须匹配 URL） |
| `GET /mc/plans/:id` | `job` | 无（等价于 `GET /mc/jobs/:id`） |
| `GET /mc/jobs/:id` | `job` | 无 |
| `DELETE /mc/jobs/:id` | `cancel` | 无 |

桥在转发前会做清单/批次的本地结构与摘要校验；Addon 仍会执行完整授权、策略、解析与预算校验。

## CLI 与脚本用法

```sh
# 本地生成、预览并确认最终模型
bun dist/cli/index.js build my-building --param height=4
bun dist/cli/index.js preview my-building --param height=4

# 只编译计划（可同时写出 plan.json / batch-NNNN.json）
bun dist/cli/index.js plan my-building --origin 10,64,20 --param height=4 --output out/plan --dry-run

# 上传到本机 /mc/ 桥；任务 ID 在上传前打印
BEWRIGHT_TOKEN='<token>' bun dist/cli/index.js plan my-building --origin 10,64,20 --param height=4 --task-id my-task-1 --port 4100 --wait-ms 30000
```

`plan` 选项：`--origin x,y,z`（必填）、`--param k=v`、`--task-id ID`、`--seed N`、`--verification full|sample|auto|none`、`--block-policy JSON`、`--url`/`--port`、`--batch-bytes N`、`--wait-ms N`、`--output DIR`、`--dry-run`、`--json`、`--content DIR`。脚本 API 为 `submitBuildPlan({ baseUrl, token, plan, batches })` 与 `waitForBuildPlanJob({ baseUrl, token, taskId, waitMs })`（`src/connect/index.ts` 导出）；本地编译 API 为 `compileBuildPlan`。

断线或等待 `--wait-ms` 超时只查询原任务（`GET /mc/jobs/:id`），不推断施工已停止，不自动换新 ID 重发；需要确认时查询原 ID 或 `status.session`。

## 供实例记录/拆除恢复接入的生命周期点

`createAddonController(host, { hooks })` 接受同步钩子（也从 Addon 模块导出类型）：

```ts
type AddonWriteContext = {
  taskId: string; kind: 'program' | 'plan';
  origin; declaredBounds; worldBounds;
  verification: BuildVerificationMode;
  blockPolicy: BlockPolicy;
  plan?: BuildPlan; planDigest?: string; source?; params?;
  states: readonly { name: string; states: Readonly<Record<string, string | number | boolean>> }[];
  totalBlocks?: number;
};

interface AddonLifecycleHooks {
  beforeWrite?(context: AddonWriteContext): void; // 校验/批次完成后、任何写入前；抛错阻止开工（保留 code，如 CONFLICT/FORBIDDEN）
  onBoxWritten?(record: {
    taskId: string; kind: 'program' | 'plan';
    bounds: AddonBox; state: { name; states };
    blocks: number; blocksWritten: number; fillCalls: number;
    verification: BuildVerificationStats;
  }): void; // 每次成功填充且验证通过后
  onTerminal?(record: {
    taskId: string; kind: 'program' | 'plan';
    outcome: 'done' | 'failed' | 'cancelled';
    result?: BuildResult; error?: JobFailure; context?: AddonWriteContext;
  }): void; // 成功、失败、取消（含上传失败/取消）终态一次
}
```

内置实例管理核心（M5.5-C）已接入上述生命周期：`beforeWrite` 前后完成实例冲突/容量/快照检查，`onBoxWritten` 同步写入实例分片记录，`onTerminal` 固化 `complete`/`partial` 状态；外部注入的 `hooks` 仍可同时观察。`hook` 抛错会被记录并阻止或失败对应任务。`BuildOptions.hooks.onBoxWritten` 也作为 SDK 层通用回调公开导出；`startPlacement` 沿用同一 `PlacementOptions`（`origin` 为计划局部零点世界坐标），不再接受 `params`。

## 验证范围

本地测试覆盖：`tests/engine/build-plan.test.ts`（编译、2m 拆区、字节拆分、摘要/覆盖/重叠/边界校验、策略规则与旧白名单）、`tests/engine/addon-plan.test.ts`（批次上传、幂等/冲突、服务端范围/高度/策略/解析/预算校验、上传期限、取消释放缓存、生命周期钩子、有效验证级别、Policy 对 ProgramV1 与计划共同生效）、`tests/engine/addon-instances-integration.test.ts`（直接 `startPlacement`、合并批次、异步快照、实例记账、冲突/覆盖、拆除/恢复/清场、区域租约与取消）、`tests/engine/addon-instances*.test.ts`（实例核心与 Bedrock 适配器）、`tests/engine/connect-plan.test.ts` / `connect-instances.test.ts`（桥新路由、本地拒绝、客户端上传顺序/轮询/超时不重发、实例接口）、`tests/engine/plan-cli.test.ts` / `instance-cli.test.ts`（CLI 编译/上传/实例命令）。

隔离 BDS 验收（如果有新增记录）见[隔离 BDS smoke 验证](bedrock-smoke.md)；本地单测不等于客户端实机验收。
