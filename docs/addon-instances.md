# Addon 实例管理核心（M5.5-C）

本文说明 `apps/addon/src/instances.ts` 与 `apps/addon/src/instances/` 下的实例管理核心：生命周期、世界动态属性分片持久化、按施工计划与实际批次记账、部分失败/取消、覆盖冲突与授权、精准拆除、可选完整快照恢复、独立授权清场、可注入宿主接口与 Bedrock 真实适配器。

实现位于外部 Addon 层，不进入 SDK 包，不修改 SDK 公共 API。M5.5-B/C 已端到端接入：`apps/addon` 在线计划合并批次后直接调用 `@bewright/bedrock` 的 `startPlacement`，`main.ts` 注入 Bedrock 动态属性/世界适配器和统一临时区块租约，控制器暴露已鉴权 HTTP/Addon 协议，CLI 提供实例查询、拆除、恢复与清场命令。本地测试与隔离 BDS `1.26.70.3` 临时新世界联调通过（见[隔离 BDS smoke 验证](bedrock-smoke.md)）；**尚未实测真实动态属性容量上限、特殊方块组件覆盖范围或四塔城堡/客户端验收**，未修改任何现有服务器或世界。

## 文件与导入边界

| 文件 | 内容 |
|---|---|
| `apps/addon/src/instances.ts` | 宿主无关核心的公共桶导出（类型、计划、记录、分片存储、操作、管理器）。不导入 `@minecraft/server` 运行时，可在 Bun 测试中直接导入。 |
| `apps/addon/src/instances/bedrock.ts` | Bedrock 真实适配器：动态属性存储、`Dimension` 读写、`system.run` 调度。只在行为包/集成代码导入；测试通过 mock `@minecraft/server` 在子进程验证。 |
| `apps/addon/src/instances/plan.ts` | 复用 `BlockPlacementPlan` / `compilePlacementPlan`，校验计划结构、palette、fill 范围与不重叠，提供拟计划覆盖校验、盒切分与稀疏细胞合并。 |
| `apps/addon/src/instances/record.ts` | 持久化记录格式、增量 delta 定义与校验/重放、紧凑完成/终态压缩、palette、写入条目 outcome、快照/基线条目、覆盖裁剪、摘要计数与反序列化校验。 |
| `apps/addon/src/instances/store.ts` | 世界动态属性 v2 存储：base generation 分片 + 追加式 delta 日志、有界根、多记录提交日志与回滚、旧 v1 读取、孤儿 shard 清理、长度/校验和、容量与实例数量限制、损坏诊断与字节缓存。 |
| `apps/addon/src/instances/operations.ts` | 按 tick 有界执行快照捕获、拆除、恢复、清场；检查点写入增量 cuts/fields delta，快照/基线增量提交，终态紧凑回收，支持取消、失败与部分结果。 |
| `apps/addon/src/instances/manager.ts` | `createInstanceManager`、`beginBuild` / `BuildSession`、授权与覆盖冲突、冲突转移、操作入口、重载恢复。 |
| `apps/addon/src/instances/types.ts` / `host.ts` | 状态、盒运算、哈希、错误类型与可注入宿主接口。 |

`BlockPlacementPlan` 与 `bewright/core` 的 `PlacementPlan` 及根入口 `BlockPlacementPlan` 是同一结构。`compilePlacementPlan(world, region)` 的结果可直接传入；`origin` 是计划局部 `[0,0,0]` 对应的世界坐标，通常填 `region.min`。

```ts
const plan = compilePlacementPlan(structure, region);
const { origin } = { origin: region.min }; // 世界坐标偏移
```

## 最小接入示例（供 B 代理衔接）

`apps/addon/src/main.ts` 集成时：

```ts
import {
  createInstanceManager,
  type InstanceManager,
} from './instances.js';
import { createBedrockInstanceHost } from './instances/bedrock.js';

const instances = createInstanceManager(createBedrockInstanceHost(), {
  allowedBounds,                       // 必须：服务端 bewrightBounds 等授权范围（半开）
  heightRange: { min: -64, max: 320 }, // 可选：维度高度范围
  protectedAreas: [/* 半开保护盒 */],
  permissions: {
    build: true,
    overwrite: false, // 覆盖另需显式 overwrite.confirmed 与授权
    demolish: true,
    restore: true,
    clear: false,     // 清场独立授权，默认关闭
  },
  authorize: ({ permission, bounds, instanceId, overwriteIds, authorizationContext }) => {
    // B 层根据会话/角色/白名单决定；返回 true 或 { ok, reason }
    return true;
  },
  store: {
    prefix: 'bewright.inst.v1.',
    shardChars: 30_000,       // 默认值；真实 BDS 容量确认后可调
    maxTotalBytes: 1_000_000, // 默认值；启用世界动态属性总字节上限
  },
  limits: {
    maxReadsPerTick: 256,
    maxWritesPerTick: 256,
    maxWriteCallsPerTick: 32,
  },
  maxSnapshotCells: 100_000,
  maxClearCells: 2_000_000,
});
```

> 注意：核心默认权限中 `overwrite` 与 `clear` 为 `false`。授权回调与静态 `permissions` 是“与”关系：两者都必须允许。清场不能被当作拆除权限复用。

### 施工计划生命周期（B 的写入器衔接）

B 代理在完成服务端 `BuildPlan`/批次校验后，**写入第一格之前**调用 `beginBuild`；需要可恢复原状时先 `captureSnapshot` 并等待其 `done`；随后写入器逐批写入世界，并按实际结果调用 `session.recordBatch`；结束调用 `complete` / `fail` / `cancel`。

```ts
const session = instances.beginBuild({
  id: taskId,
  taskId,
  plan,                        // BlockPlacementPlan（compilePlacementPlan 输出）
  origin: region.min,          // 世界坐标中的计划局部原点
  planDigest,                  // 可选；不提供则由核心按计划内容计算
  source: { buildingId, version }, // JSON 元数据，限长
  verification: 'full',        // full | sample | auto | none（记录请求值）
  snapshot: true,              // 可选：要求在写入前完成完整快照
  plannedBatches: [{ index: 0, digest: batch0Digest, cells: 100 }, /* ... */],
  overwrite: conflicts.length > 0
    ? { confirmed: true, instanceIds: conflicts.map(c => c.id) }
    : undefined,
  authorizationContext: { actor, requestId },
});

if (session.summary.snapshot.requested) {
  const snapshot = instances.captureSnapshot(session.id);
  const result = await snapshot.done; // result.complete 为 true 才能承诺可恢复
  if (!result.complete) {
    // 例如快照含有无法还原的特殊方块数据：按部署策略拒绝开工
    session.fail({ code: 'INVALID', reason: result.reason ?? 'snapshot incomplete' });
    return;
  }
}

// 写入器每完成一个计划批次（或每个已提交 fill/切片）后：
session.recordBatch({
  index: 0,
  digest: batch0Digest,        // 有 plannedBatches.digest 时需一致；重复同序号同内容幂等
  writes: [
    {
      box: { min: [x0, y0, z0], max: [x1, y1, z1] }, // 世界坐标半开盒，必须被计划同状态覆盖
      state: stoneState,
      outcome: 'confirmed',    // full 逐格回读成功；sample/none 成功为 'unverified'
    },
    {
      box: unknownBox,
      state: stoneState,
      outcome: 'unknown',      // 已尝试但结果未知的格
    },
  ],
  verification: { applied: 'full', checkedCells: 128, failedCells: 0 },
});

session.complete({
  verification: { requested: 'full', applied: 'full', checkedCells: 15009, failedCells: 0 },
  stats: { blocksWritten: 15009 },
});
// 或部分失败/取消：
session.fail({ code: 'UNLOADED', reason: 'chunk not loaded', stats });
session.cancel('session ended');
```

`outcome` 语义：

- `confirmed`：该盒所有格已完成全量回读确认。
- `unverified`：写入成功但只做了 `sample`/`auto` 抽样或 `none` 未回读；不得冒称全量确认。
- `unknown`：该盒属于已尝试但结果未知/被中断的区域；仍记录预期状态与占用，但默认不参与拆除/恢复。
- 未写入格不要记录，或只作为计划中未记账的剩余部分；`complete()` 拒绝仍存在 `unknown` 或缺少 `plannedBatches` 的实例。

控制器集成（`apps/addon/src/controller.ts`）在全部批次到达后：

1. 合并各批次计划（`combinePlacementPlans`，世界原点 = `manifest.origin + batch.region.min`）。
2. 同步调用 `beginBuild` 做范围/策略/权限/冲突/容量检查与预留；无确认覆盖时冲突在最后一个 `planBatch` 请求内返回 `CONFLICT`，不开始写入。计划 `params` 可选 `snapshot:true` 与 `confirmOverwrite:true`。
3. 通过宿主 `acquireAreaLease` 获取覆盖 `manifest.worldBounds` 的临时区块租约；`snapshot:true` 时先异步运行 `captureSnapshot` 并等待完成（不完整/特殊数据在写入前拒绝）；默认无快照施工先异步运行 `captureBaseline`，读取所有计划写入格并记录“施工前已与目标状态相同”的格作为归属基线（不保存完整原状态，不启用恢复），基线不完整或容量不足时同样在写入前拒绝。
4. 直接调用 `host.startPlacement(combinedPlan, options)`（`@bewright/bedrock` 的 `startPlacement`，`origin` 为合并计划局部零点世界坐标，无 `params`）；默认 `order:'chunk'` + `batchMode:'hybrid'`、`blocksPerTick:4096` / `callsPerTick:64`（SDK 上限内，`bewrightPlanLimits` 可配置保守 `512/16`，`bewrightPlanOrder`/`bewrightPlanBatchMode` 可回退 `layer`/`boxes`）。hybrid 下 SDK 逐条回调实际写入的原始小长方体（同次 `fillCalls` 共享），控制器在内存中按最多 2048 格或 16 tick 检查点缓冲后调用 `session.recordBatch`；`full` 验证成功记为 `confirmed`，抽样/未回读记为 `unverified`；写入过程中出错/取消/未加载都保留已提交子集，终态同步刷新缓冲、更新 `complete`/`partial` 并释放租约。
5. 拆除默认按完整快照（若存在）或归属基线逐格判定：基线标记为 `preexisting-same` 的施工前同种方块跳过并报告，不会删除；基线之外且当前状态匹配的格才移除；缺失基线的旧记录在控制器配置 `requirePriorBaseline: true` 下跳过并报告 `preexisting-unknown`，不会全量冒险删除。实例摘要返回 `baseline: { state, sameCells }` 与 `storage: { recordBytes, totalBytes, maxTotalBytes }` 便于容量/性能计量。
6. 拆除/恢复/清场请求经控制器预检后创建 `InstanceOperation` 包装的有界操作（独立 `operationId`，可经 `operation` 查询与 `cancelOperation` 取消），同样先获取对应盒的临时区块租约，终止时释放。

`recordBatch` 会校验：

- `box` 为安全整数非空半开范围，且被 `plan.fills` 中**同状态**的长方体恰好覆盖（可跨多个同状态相邻 fill，不会放宽到计划外）；使用 16 格空间哈希索引候选 fill，避免每次写入全扫计划。
- 同批次内写入盒互不重叠，且不与本实例已记录格重叠（同为 16 格空间哈希分桶）；重复批次序号相同内容幂等返回，不同内容返回 `CONFLICT`。
- 若计划清单给出批次摘要，实际批次摘要必须一致（控制器对固定结构写盒构造等价 canonical JSON，减少重复递归序列化）。
- 块状态解析按规范化状态键缓存，计划 palette 与重复写入不反复调用 `BlockPlacement.resolve`/`getAllStates`。每批只把**本批新增的 palette / 写入条目 / 批次摘要 / 字段更新**编码为追加式 delta 分片（通常 1 个 delta + 1 个有界根切换），不复制、校验、序列化或整份重写历史盒与旧分片；活跃构建的 delta 历史接近 `maxShardsPerInstance` 时才做一次保留当前活跃元数据的 base 压缩（默认约每 64 个 delta 或接近 shard 上限前），避免长施工导致分片或重载成本无界增长。
- 覆盖旧实例的格会按实际写入盒精确计算裁剪盒（`cuts` delta）：不同材质或玩家改动后被实际重写的格由新实例接管；同材质 no-op 格保留旧实例所有权，新实例基线记 `preexisting-same` 且拆除跳过；旧实例残留格仍可单独拆除/恢复。裁剪以增量 `cuts` 写入旧实例并在重载时重放，不重写旧实例历史。若旧实例全部被覆盖，其记录立刻压缩为无归属的终态摘要（`status='partial'`、`stopReason.code='OVERWRITTEN'`），目标批次与旧实例裁剪在同一提交事务中切换根。
- `complete` / `fail` / `cancel` 会做一次紧凑 base 写入：丢弃 `planned` 与逐批 `batches` 细节、未引用 palette、`resume` 等施工期数据，保留仍需用于精准拆除/恢复的归属 `entries`、完整快照或归属基线，以及有界元数据/验证摘要/停止原因。完成后的实例摘要保持公共字段形状，`batches` 为空数组；仍处于活动构建或从旧格式刚读取（迁移前）的记录才保留逐批查询。

B 的批处理/验证实现若要获得更细的格子，可按实际提交的 `fill` 或切片传入；实例记录以盒存储，推荐传入合并后的实际写入盒。

与 B 的 `BuildPlan` 衔接时，每个 `BuildPlanBatch.plan` 的坐标相对 `batch.region.min`，世界原点为 `plan.origin + batch.region.min`。可用 `combinePlacementPlans` 把已通过 B 校验的批次计划合并成一个实例计划：

```ts
import { combinePlacementPlans } from './instances.js';

const combined = combinePlacementPlans(
  batches.map((batch) => ({
    plan: batch.plan,
    origin: [
      buildPlan.origin[0] + batch.region.min[0],
      buildPlan.origin[1] + batch.region.min[1],
      buildPlan.origin[2] + batch.region.min[2],
    ],
  })),
);
const session = instances.beginBuild({
  id: buildPlan.taskId,
  taskId: buildPlan.taskId,
  plan: combined.plan,
  origin: combined.origin,
  planDigest: buildPlan.planDigest,
  source: buildPlan.source,
  metadata: { params: buildPlan.params, seed: buildPlan.seed },
  verification: buildPlan.verification,
  plannedBatches: buildPlan.batches.map((batch) => ({
    index: batch.index,
    digest: batch.digest,
    cells: batch.blocks,
  })),
  snapshot: false,
});
```

`beforeWrite` 对应 `beginBuild`（以及需要时 `captureSnapshot` 并等待完成）；B 的 `onBoxWritten` 记录每次成功填充的 `{ bounds, state, verification }`，可映射为某批 `recordBatch({ index, writes: [{ box: bounds, state, outcome: verification.applied === 'full' ? 'confirmed' : 'unverified' }] })`（若按批次聚合则沿用清单 `index`，否则不带 `plannedBatches` 使用自增序号）；B 的实现可在一个批次结束时合并同批 fill 后再提交。`onTerminal` 成功映射 `complete`，失败/取消映射 `fail`/`cancel`。B 的 `blockPolicy` 检查通过 `InstanceWorldHost.validateState`（或管理器的 `authorize` + 适配器状态解析）接入，拆除/恢复/清场写入也要经过同一策略。

### 查询与拆除 / 恢复 / 清场

```ts
const summary = instances.getInstance(taskId);      // 状态、记录计数、批次、快照、上次操作
const all = instances.listInstances();

const demolish = instances.demolish(taskId, {
  replacement: { name: 'minecraft:air', states: {} }, // 默认就是空气
  authorizationContext: { actor },
});
const result = await demolish.done;                // 冲突在 result.skippedByReason 中

const restore = instances.restore(taskId, { authorizationContext: { actor } });
await restore.done;                                // 无完整快照时同步抛 INVALID

const clear = instances.clear({
  box: { min: [0, 0, 0], max: [57, 42, 57] },
  authorizationContext: { actor, approval: 'clear-2026-...' },
});
await clear.done;

const forceClear = instances.forceClear(taskId, {
  authorizationContext: { actor, approval: 'clear-2026-...' },
});
await forceClear.done; // 清空该实例实际写入半开 bounds，包括额外内容
```

`demolish` / `forceClear` / `restore` / `clear` 都返回 `InstanceOperation`（`progress`、`done`、`cancel()`），通过 `host.schedule` 每个回调只执行一个有界切片。调用时应处于可写 tick（由 Addon 现有 `system.run` 调度保证）。默认精准拆除/恢复前逐格读取并与实例记录的预期状态比对；只有实际记账且当前匹配的格才会写入。`clear` 与 `forceClear` 使用快速分块原生填充，见下。

### 重载与清理

`createInstanceManager` 创建时同步读取动态属性：

- `building` → `partial`，`stopReason.code='INTERRUPTED'`，保留已记录子集与全部 delta 重放出的归属数据；重启后不存在可继续的 `BuildSession`，因此记录压缩掉施工期 `planned`/`batches` 细节。
- `demolishing` / `restoring` → 还原为操作前状态（`resume`）；若已有 `lastOperation` 则保留其 kind/统计，否则补最小摘要，并统一标记 `outcome='failed'`、`code='INTERRUPTED'`、`remainingCells` 为当前剩余归属格。检查点追加的 `cuts` 已在磁盘上生效，再次执行操作时剩余格安全续作/跳过，不会重复写入或恢复已丢失的归属。
- `capturing` 快照/基线 → `incomplete`（原因包含 `World reloaded...`），拒绝恢复；未完成快照不保留半截条目。
- 损坏的记录（根/长度/校验和不符、缺失已提交 delta、delta 校验/结构失败）进入 `loadDiagnostics()` 并记录警告；在修复前 `beginBuild` / `demolish` / `restore` / `forceClear` 以 `BUSY` 拒绝，避免在未知归属下覆盖或删除；`clear` 仍按独立授权规则执行。`forgetInstance(id)` 可移除无活跃会话/操作的终态记录并清理 root/base/delta/孤儿分片。
- 每次成功载入/恢复后，会把旧 v1 根、带有未压缩 delta 的终态记录或含历史字段的记录写回紧凑 v2 base；已紧凑且无 delta 的记录不会在每次重启时重复写入。多记录覆盖提交带有 `<prefix>!txn` 恢复日志：若根切换或回滚被存储故障打断，下次载入/提交按日志恢复旧根（或确认全部新根已提交）并清理未引用分片。
- `forceClear` 运行中状态为 `demolishing`；成功后将实例状态置为 `demolished`、清空 `entries`（记录计数归零）、消费快照/基线/写入数据并压缩为有界终态摘要（`snapshot.state='none'`、`baseline.state='none'`、`palette=[]`，仅保留 `bounds` 供幂等重试及元数据/lastOperation），旧 base/delta 分片在同一次紧凑保存后清理。取消/失败/重载中断时恢复原状态并保留原记录与归属（取消/失败只追加字段 delta），`lastOperation.kind='force-clear'` 记录终态；任何情况下租约由上层控制器在终态释放。
- 精准拆除/恢复的检查点与终态：每达到 `checkpointEveryCells` 只追加已解析格的 `cuts` + `fields` delta；操作完成/失败/取消时若还有归属格则追加剩余 `cuts` + 终态字段，若归属格清空则立即做终态紧凑保存（回收快照、基线、palette、entries、planned/batches），仅保留有界终态摘要和必要的 `stop`/`lastOperation`。仍有 `protected`/`ownership-*` 未解决格的实例不会被回收，保持可重试与重载恢复。
- 旧版 v1 根记录在 `createInstanceManager` 启动时同步读取校验后迁移为 v2 紧凑 base：保留仍有效的归属/快照/基线，清理过期 `planned`/`batches`/同 id 旧 generation/孤儿 `.d.`/`.s.`；空归属旧记录直接压缩为有界终态摘要。迁移写失败只告警并保留内存状态，后续可重试/由终态保存完成迁移。

## 授权与冲突规则

- **授权**：所有入口先校验 `dimension`、`allowedBounds`、`heightRange`、`protectedAreas` 与权限。`beginBuild` 检查所有计划 fill 盒；`clear` 检查整个盒子；`demolish` / `restore` 对实例记录中的格里逐格检查，越界或落在保护区的格跳过并计数 `protected`，不写入且保留记录。
- **覆盖**：与任何仍持有所属记录的实例（或活跃构建的预留计划）重叠时，默认 `CONFLICT`。只有 `overwrite.confirmed === true` 且 `permissions.overwrite`/`authorize` 允许，并且若提供 `overwrite.instanceIds` 则覆盖全部冲突实例时才允许。活跃构建的重叠始终拒绝（避免并发覆盖未记账区）；旧实例的裁剪发生在实际 `recordBatch` 时，只转移实际写入的格。
- **覆盖权限与显式确认缺一不可**；不能仅凭“回读匹配”覆盖或拆除。未在实例记录中的方块永远不会被拆除/恢复触碰。
- **同材质覆盖的归属**：确认覆盖时按“实际是否改动”处理归属。若新实例写入前基线/快照显示目标格已经是同状态（同材质写入是 no-op），不裁剪原实例记录，原实例对新加格的归属保持不变；新实例基线把这些格标为 `preexisting-same`，其拆除不会删除它们。不同材质覆盖，或玩家已改动导致新写入确实改变了状态时，才从旧记录裁剪对应格并把归属交给实际写入的新实例；施工前就存在的同材质块不会归属新实例，玩家修改格被跳过并报告。缺少基线/快照的旧记录在无法保证归属时仍保持原实例所有权不变。

## 拆除 / 恢复 / 清场的精确语义

### 拆除（`demolish`）

只处理实例实际记录的写入格：

1. 当前格不在允许范围/保护区 → 跳过 `protected`，保留记录。
2. outcome 为 `unknown` 且未显式设置 `allowUnknownOwnership: true` → 跳过 `ownership-unknown`，保留记录。
3. outcome 为 `unverified` 且未显式设置 `allowUnverifiedOwnership: true` → 跳过 `ownership-unverified`，保留记录。
4. 有完整快照且快照原状态与实例写入状态相同 → 这是施工前已有的同种方块，无法证明归属，跳过 `preexisting-same` 并从本实例记录移除，避免误删原始方块。
5. 当前状态等于实例预期状态 → 写入 replacement（默认显式空气）；成功后从记录移除。
6. 当前状态已等于 replacement → 计入 `alreadyCells` 并从记录移除。
7. 当前状态既不等于预期状态也不等于 replacement → 玩家/其他来源已修改，跳过 `modified` 并从本实例记录移除（旧归属已失效）。
8. 已完成但仍有因 `protected`/`ownership-*` 保留的记录时，实例恢复原状态；若有格被修改且最终无残留记录，状态标为 `partial` 并保留冲突报告。

结果包含 `processedCells`、`writtenCells`、`alreadyCells`、`skippedCells`、`skippedByReason`、最多 16 个 `skippedSamples` 与 `remainingCells`。

### 恢复（`restore`）

- 要求 `snapshot.requested === true`、`snapshot.state === 'complete'`、`unsupportedCells` 为空且所有快照状态通过宿主 `validateState`；否则在写入前抛 `INVALID`。
- 快照只来自完整逐格读取，抽样结果不能充当快照；任何特殊方块数据（Bedrock 适配器默认检测 inventory/sign/record_player/fluid_container/dynamic_properties/piston 等脚本组件，可用 `isRestorableBlock` 覆盖）会使快照标记 `incomplete`，恢复拒绝。
- 逐格：当前等于实例预期状态且与原始不同 → 写回快照原状态；当前已等于原状态 → `already` 移除；当前被修改 → `modified` 跳过并移除记录；保护区/未确认归属规则同拆除。恢复不包含实体/容器 NBT，无法还原时拒绝而不是静默丢数据。

### 清场（`clear`）与整盒强拆（`forceClear`）

- **快速分块原生填充**：`clear` 与 `forceClear` 默认不再按 512 格小片逐层清，也不逐格读取或验证。`planFastClearBoxes` 按 16×16 水平区块列切分，每块最多 `FAST_CLEAR_MAX_BOX_VOLUME=32,768` 格（高柱沿 Y 再切 slab），原生 `writeBox` → `fillBlocks` 整盒写显式空气；Bedrock 适配器按规范化状态缓存 `BlockPermutation`（air 只解析一次），清场过程零 `getBlock/readBlock`、零逐格验证（结果 `readCells:0`, `verifiedCells:0`, `mode:'fast-chunked'`/`'force-clear'`）。每 tick 受 `maxClearCellsPerTick`（默认 32,768 格）与 `maxWriteCallsPerTick` 限制；单个块若超过本 tick 剩余预算整块推迟到下一 tick，不拆成小片；默认 `32,768` 单块上限/每 tick 预算下，489,552 格为 42 个原生调用，155,952 格为 20 个调用。调用被取消/失败时保留已写入子集、不回滚，结果 `partial` 汇报已写格数/调用数。
- **权限与安全**：`clear` 必须通过服务端独立 `permissions.clear` 与 `authorize({ permission:'clear', ... })`（默认关闭，客户端不能放宽）；`forceClear` 同样由独立 `clear` 权限及授权回调控制（不是 demolish 权限的替代）。两者都要显式确认（HTTP `confirm:true` / CLI `--confirm`）、盒完整落在 `allowedBounds`/`heightRange` 内、不得触碰保护区，体积不得超过 `maxClearCells`；与活跃构建预留区、活跃实例操作或任何已有实例记录重叠均返回 `CONFLICT`，不会误删其他实例。`clear` 不依赖实例/快照、不创建或修改实例记录、不恢复原状；`forceClear` 使用目标实例实际写入的半开 bounds（`coverageBounds(record)`，如绯云城 `[33,-60,-99)..[126,-4,-5)`=489,552 格），会删除包围盒内所有额外内容/玩家修改/施工前方块并在结果中带 `warning`；成功后实例 `status='demolished'`、记录清空、快照消费，取消/失败时恢复原状态并保留归属。
- **幂等**：`clear` 重复同一 box 空气写入结果一致；控制器对相同 `operationId` + 相同请求返回已有操作（含终态），不同请求 `CONFLICT`；`forceClear` 成功后以新 `operationId` 重试仍可按原 `bounds` 清场并保持 `demolished`。
- `forceClear` 成功后保留原 `bounds`，因此相同实例可安全重试；若过程中有其他实例在目标 bounds 内新增记录则再次操作会因冲突被拒绝。

## tick 有界与取消

操作限制由宿主传入；实例核心默认 `maxReadsPerTick: 256`、`maxWritesPerTick: 256`、`maxWriteCallsPerTick: 32`，Addon 控制器集成默认 `maxReadsPerTick: 2048`、`maxWritesPerTick: 512`、`maxWriteCallsPerTick: 32`、`maxClearCellsPerTick: 32_768`（`bewrightInstanceLimits`/`instanceLimits` 可配置；保守 `512/512/32/32768`；上限分别截到 `4096/4096/64/131072`）。每次 `readBlock` 读 1 格；`maxWritesPerTick` 计精准拆除/恢复成功写入格数；`maxWriteCallsPerTick` 计 `writeBox` 调用次数（精准拆除合并相邻同状态格；快速清场每区块块一次调用）；`maxClearCellsPerTick` 是快速清场每 tick 的原生填充体积预算。每个切片结束时调用一次 `host.schedule` 排下一次；快照每 tick 最多 `maxReadsPerTick` 格，精准拆除/恢复读取与写入分别受限，快速清场只受体积/调用预算限制且不读取。`checkpointEveryCells` 默认 `1024`：拆除/恢复每处理达到该格数后，将新解析格的裁剪 `cuts` 与 tick 作为增量 delta 追加（状态保持操作中），不深拷贝/重写整份记录，用于重载后安全续作。基线/拆除/恢复只需要方块状态时向宿主传 `readBlock(location,{checkRestore:false})`，跳过床/箱子/告示牌等特殊组件枚举；快照仍传默认参数执行特殊组件检查。

取消立即以 `InstanceError('CANCELLED')` 拒绝并附带 `error.partial`（已处理统计）；拆除/恢复会保存已处理子集并还原状态，快照标记 `incomplete`，清场只停止后续写入。失败（如 `UNLOADED`、`WRITE_FAILED`）同样保存已处理子集并以带 `partial` 的错误拒绝；已写入方块不回滚。取消幂等，终止后不再执行后续切片。

## 持久化格式与容量

使用世界动态属性，默认前缀 `bewright.inst.v1.`（键名前缀沿用 v1 以兼容旧世界；根版本区分 v1/v2）：

### v2 增量存储（默认新写入）

- 根：`<prefix><id>.r`，JSON `{ v:2, g:<baseGeneration>, n:<baseShards>, l:<baseChars>, h:<fnv1a32>, d:<deltaCount>, u:<tick> }`；根大小有界，不随历史盒增长。
- base 分片：`<prefix><id>.s.<g>.<index>`，保存完整记录 JSON 的连续片段（每段不超过 `shardChars`，默认 30,000 字符）。
- delta 分片：`<prefix><id>.d.<g>.<sequence>`，从 1 连续编号到根 `d`；每个值形如 `<8位fnv1a32>\n<JSON delta 数组>`，校验失败/缺失/越界都 fail-closed。delta 类型包括 `palette`（新增状态）、`writes`（新写入盒/outcome）、`batch`（活动批次摘要）、`fields`（状态/验证/时间/lastOp/resume 等标量更新）、`cuts`（从旧实例裁剪的归属盒）、`snapshot-set`/`snapshot-entries`、`baseline-set`/`baseline-same`。大数组按 `shardChars` 自动切块，小标量元数据允许有界 480 字符溢出（仅用于极小 `shardChars` 配置下不可拆的 batch/fields），读取按序校验重放。
- 单批 `recordBatch` 只写本批新增 delta 分片并切换根；不读写/序列化历史 base 或历史 delta。覆盖旧实例的 `cuts` 作为另一个实例的 delta 追加，同一个提交先写全部新分片/必要日志、再按 id 切换根；失败时恢复已写键/旧根并清理新分片。多个实例变更时先写 `<prefix>!txn` 恢复日志，若回滚也被存储故障打断，下次载入/提交恢复旧根或确认已提交并清理孤儿。
- 读路径校验 base 长度/校验和并逐条重放已提交 delta；`rootInfo`/内部 `sizeCache` 提供有界的 shard/delta 计数与 active 字节数，容量核算与 `storage.recordBytes` 不再每次序列化整份记录或读取历史分片。追加提交只对根和新增 delta 键做容量投影，容量不足在任何写入前抛 `BUSY`；旧孤儿 `.s.`/`.d.` 按根引用的键名清理，不读取历史值。
- 活跃构建的 delta 数量有界：当 delta 数达到约 `min(64, maxShardsPerInstance/2)` 或总 shard 数接近 `maxShardsPerInstance` 时，将当前活跃记录（仍保留 `planned`/`batches` 与全部归属）重写为一次新 base generation 并重置 `d=0`；普通批次仍只追加新 delta。`maxShardsPerInstance` 是活跃 base+delta 的硬上限，超限前会压缩，不会静默丢历史；容量仍受 `maxTotalBytes` 硬限制。
- 紧凑完成：`complete`/`fail`/`cancel` 丢弃 `planned`、逐批 `batches`、`resume` 和未引用 palette，保留归属 `entries`、完整快照条目/归属基线（若仍需恢复/安全拆除）和限长元数据；`fail`/部分失败保留已确认/未验证/未知归属条目及 `unknown` 语义，不把未确认格当作已拥有。
- 终态回收：精准拆除/恢复清空全部归属格或 `forceClear` 成功后，记录压缩为无 `entries`、`palette=[]`、`snapshot.state='none'`、`baseline.state='none'` 的小摘要，仅保留 id/计划摘要/边界/状态/时间/限长元数据/`stopReason`/`lastOperation` 等有界字段（`forceClear` 保留原 `bounds` 供重试），同时删除旧 generation/delta 分片。仍有未解决格的记录不做终态回收。
- 终态摘要数量/过期界限：`InstanceManagerOptions` 新增 `maxTerminalRecords`（默认 `32`）与 `terminalRetentionTicks`（默认 `6000` tick）；Addon 控制器分别对齐传入 `maxHistoryJobs` / `dedupTicks`，使终态实例记录与控制器任务幂等窗口一致。管理者在终态保存、操作完成、新构建准入、读写查询和载入恢复时仅对**零归属格且非活动**的终态摘要执行回收：按最后活动 tick/创建顺序淘汰超出数量上限的最旧记录，并移除超过过期时间（`now - terminalTick >= terminalRetentionTicks`，`0` 表示关闭时间维度）的记录；被淘汰记录的 root/base/delta shard 一并删除。活动 session/操作、仍有 `entries` 的 `complete`/`partial` 记录、带有效快照/基线或保护/冲突未解决格的记录不会被淘汰，保证重试、精准拆除/恢复和活动/幂等窗口安全；新实例成功创建前通过删除旧终态摘要释放容量和实例数。

### 旧版 v1 兼容与迁移

- 旧根 `{ v:1, g, n, l, h, u }` 及 `.s.<g>.<i>` 仍可直接 `load`/`loadAll`；校验长度/校验和后返回原记录形状（含 `planned`/`batches`/旧快照/基线）。
- `createInstanceManager` 启动时对旧 v1 根自动迁移：恢复中断状态后按上述规则压缩为 v2 base（终态空归属记录直接压缩摘要），旧 generation/旧 `.s.` 与孤儿 `.d.` 在切换根后清理。迁移保留仍有效的实例、部分失败归属与快照/基线语义；若迁移保存失败只告警并保留内存中的恢复结果，后续操作会尝试紧凑保存或走兼容回退。
- 公共 `serializeInstance`/`deserializeInstance`/`InstanceStore.load/save` 签名保持不变；`save` 写 v2 紧凑 base，`load` 同时支持 v1/v2。新增 `InstanceStore.appendDelta`/`commitChanges` 为向后兼容扩展。

### 容量、限制与实测指标

- 容量：`beginBuild` 在保存前按计划计算预留（元数据 + 计划写入条目上界 + 快照/基线预留），叠加其他活跃构建的剩余预留；超出 `maxTotalBytes` 直接 `BUSY`，不创建记录也不允许开工。每次持久化仍有硬检查（实际 base+delta shard 数、总字节、实例数）；增量提交使用 `usedBytes - 旧根/被替换键 + 新根/新 delta` 的投影，不扫描历史分片值。`captureSnapshot` 若开工时未预留快照空间，会在读取前再次检查容量并补预留。
- 默认 `shardChars=30_000`、`maxTotalBytes=1_000_000`、`maxShardsPerInstance=128`、`maxInstances=256`、`maxTerminalRecords=32`、`terminalRetentionTicks=6000`，全部可配置。Bedrock 适配器通过 `world.getDynamicPropertyTotalByteCount()` 提供宿主总字节数；`save`/`appendDelta`/`commitChanges` 返回实际 active 字节供预留和 `storage` 摘要直接更新。`storage.recordBytes` 是当前 active root+base+delta 字节，不含已删除旧 generation 或未引用孤儿（`totalBytes` 仍为宿主总计）。隔离 BDS `1.26.70.3` 最终复测（v2 + 终态界限）：绯云城 37,881 格每轮 11 次 `recordBatch` 写 22 次 set/0 remove、周期写入 209,838 字节（旧版 1,295,584）、落盘 1.71–1.77 s（旧版 2.44–2.52 s），36 个独立建拆 id 将 zero-cell 终态摘要稳定限制在 32 且 totalBytes 饱和后不再增长；`--large` 53/53、`--citadel` 67/67 检查通过，细节见[隔离 BDS smoke 验证](bedrock-smoke.md)。
- 本地 fake 宿主 64 批 × 64 个单格写入（4,096 格）对比（同一负载、默认 `shardChars=30000`）：

| 指标 | 旧实现（每批全量记录重写） | 新实现（增量 delta + 紧凑回收） |
|---|---:|---:|
| 施工期 set 调用 / 写入字符 | 198 / 3,000,716 | 130（每批 1 delta + 1 根）/ 101,249（约 1/30） |
| 施工期 remove 调用 | 129 | 0 |
| 完成累计 set 字符 | 3,093,642 | 189,404（约 1/16） |
| 完成记录 active 字节 / 键数 | 93,056 / 5 | 88,255 / 4（root + 3 base，无 delta；去除 planned/batches） |
| 强拆后终态 active 字节 / 键数 | 5,454 / 2 | 696 / 2（仅 root + 1 base；entries/palette/snapshot/baseline 全回收） |
| 施工期 get 调用 | 259 | 326（不读取历史分片内容，仅根/prune 键名/新键；按批有界） |

  旧实现的实际热点的确是全量 JSON 序列化/校验与新 generation 整份重写（施工期写入字符约 3.0M、随记录增长；并非逐格读写）；新实现把每批持久化降为每个新条目/批次摘要一次量级的增量写入，同时把完成/终态体积收拢到归属所需或小型摘要，并由上述数量/过期上限回收旧终态摘要。隔离 BDS `1.26.70.3` 最终实测与旧基线对照见[隔离 BDS smoke 验证](bedrock-smoke.md)。
- 施工期间控制器对 `onBoxWritten` 做内存缓冲，每个调度检查点（每 tick 至多一次）累计 ≥2048 格或距首次待写 ≥16 tick（先到者）时批量调用 `recordBatch` 持久化；完成、失败、取消、取消操作时同步刷新待写缓冲。单 tick 写入量可能高于 2048 格，下一 tick 立即刷新，因此重载丢失上界约为一个写入 tick 的块数 + 缓冲阈值。隔离 BDS 绯云城 37,881 格/7,099 原始盒实测记录写入从施工期间每次 `onBoxWritten` 立即保存的旧实现降为 11 次批量落盘；新存储每次批量落盘只追加 delta，不再整份重写历史（`periodicFlushMs` 与 `finalFlushMs`/`completeMs` 独立计时见 `timings`）。
- 默认 `createBedrockInstanceHost` 的 `log` 只输出到控制台；不会输出令牌或任何动态属性内容。

## 错误码

`InstanceError.code`：`INVALID`（计划/批次/参数/验证/无完整快照等）、`FORBIDDEN`（维度/边界/保护区/授权/覆写权限）、`NOT_FOUND`、`CONFLICT`（id/批次/覆盖冲突、活跃构建、未完成计划批次、完成时存在未知格）、`BUSY`（活跃操作、容量、损坏存储 fail-closed）、`UNLOADED`（区块未加载）、`CANCELLED`（取消）、`WRITE_FAILED`（宿主写入/读写失败）。Addon 协议层可将 `CANCELLED`/`WRITE_FAILED` 按现有响应码映射（例如 `CANCELLED` 任务态返回、写入失败映射 `INVALID`/`UNLOADED`），不改动本核心内部语义。

## 公开 API 摘要

- `createInstanceManager(host, options): InstanceManager`
- `manager.beginBuild(request): BuildSession`（`recordBatch` / `complete` / `fail` / `cancel` / `summary`）
- `manager.captureSnapshot(id): InstanceOperation<SnapshotOperationResult>`
- `manager.demolish(id, options?): InstanceOperation<ModifyOperationResult>`（默认精准；不改变安全跳过语义）
- `manager.forceClear(id, options?): InstanceOperation<ForceClearResult>`（显式整盒强拆，要求 `permissions.clear` 与上层 `confirm`）
- `manager.restore(id, options?): InstanceOperation<ModifyOperationResult>`
- `manager.clear(options): InstanceOperation<ClearOperationResult>`（快速分块；返回 `mode/box/readCells/verifiedCells/fillCalls/ticks`）
- `manager.getInstance(id)` / `listInstances()` / `loadDiagnostics()` / `forgetInstance(id)` / `cancelActiveOperations()`
- `InstanceStore`：`load` / `loadAll` / `save`（紧凑 v2 base）/ `appendDelta` / `commitChanges` / `remove` / `estimateRecordStorage` / `usedBytes` / `recordBytes` / `rootInfo`（`instances/store.ts`）
- 记录与增量辅助导出：`serializeInstance` / `deserializeInstance` / `applyPersistedDelta` / `compactCompletedRecord` / `compactTerminalRecord` / `planSubtractWriteFromRecord` 等（`instances/record.ts`）
- `createBedrockPropertyStore()` / `createBedrockWorldHost(options?)` / `createBedrockInstanceHost(options?)`（`instances/bedrock.ts`）
- 宿主接口：`InstanceManagerHost`（`kv`、`world`、`schedule`、`currentTick`、`now?`、`log?`）、`InstanceWorldHost`（`readBlock`、`writeBox`、`validateState?`、`resolveState?`；Bedrock 适配器返回完整默认状态，避免 `stone` 等默认 state 导致拆除误判 modified）、`InstancePropertyStore`（`get`/`set`/`remove`/`listKeys`/`totalBytes?`/`byteLength?`）。

## 控制器协议与 CLI

已鉴权 `/mc/` HTTP 路由与 Addon 方法（参数与结果详见 [Addon 协议](addon.md) 与 [CLI 参考](cli.md)）：

| HTTP | Addon method | 说明 |
|---|---|---|
| `GET /mc/instances` | `instances` | 列出实例摘要 |
| `GET /mc/instances/:id` | `instance` | 查询实例（含 `recorded`、`snapshot`、`batches`、`lastOperation`） |
| `POST /mc/instances/:id/demolish` | `demolish` | 精准拆除记录格（`replacement`/`operationId`）或整盒强拆（`forceClear:true, confirm:true`） |
| `POST /mc/instances/:id/restore` | `restore` | 完整快照恢复，缺失/不完整直接 `INVALID` |
| `POST /mc/clear` | `clear` | 独立授权清场，需 `confirm:true` 且服务端 `clear=true` |
| `GET /mc/operations/:id` | `operation` | 查询拆除/恢复/清场操作终态与结果 |
| `DELETE /mc/operations/:id` | `cancelOperation` | 取消有界操作并等待终态 |

CLI 命令：`bewright instances`、`bewright instance <id>`、`bewright demolish <id>`（默认精准；`--force-clear --confirm` 整盒强拆并在 stderr 明确警告删除包围盒内额外内容）、`bewright restore <id>`、`bewright clear --min x,y,z --max x,y,z --confirm`（快速分块清场）（均支持 `--url/--port/--json`；操作支持 `--wait-ms/--poll-ms`）。`bewright plan --snapshot --overwrite` 可请求完整快照与显式覆盖确认。脚本 API 在 `src/connect/instance-client.ts` 与 `plan-client.ts`，由 `src/connect/index.ts` 导出。

Addon 配置新增：`bewrightInstancePermissions`（默认 `build=true, overwrite=false, demolish=true, restore=true, clear=false`）与 `bewrightProtectedAreas`（最多 64 个半开盒）；性能/兼容配置为 `bewrightPlanLimits`（默认 `4096/64/8`，保守 `512/16/8`）、`bewrightPlanOrder`（默认 `chunk`，兼容 `layer`）、`bewrightPlanBatchMode`（默认 `hybrid`，兼容 `boxes`）与 `bewrightInstanceLimits`（默认 `2048/512/32/32768`，保守 `512/512/32/32768`）。客户端请求不能放宽服务端策略/权限；`confirmOverwrite`、`demolish.forceClear` 的 `confirm` 与 `clear.confirm` 只是显式确认，不替代服务端权限。ProgramV1 保持原 `startBuild` 链路兼容，不写入实例记录；普通在线计划施工默认记录 `confirmed` 格，默认 `full` 下可直接拆除，无需快照。

## 本地测试覆盖

`tests/engine/addon-instances.test.ts` 使用 fake 宿主覆盖：`compilePlacementPlan` 兼容记账与批次幂等/摘要/覆盖校验、空间索引多 fill 覆盖与拒绝、状态解析缓存、保存失败回滚、分片读写与损坏诊断、容量开工前拒绝、重载恢复（building/demolishing/capturing）、部分失败与取消保留子集、覆写权限+显式确认与精确归属转移、同材质覆盖与施工前同种方块/玩家修改、授权/边界/保护区拒绝、`UNLOADED` 失败 partial、基线与拆除跳过特殊组件检查而快照保留、拆除跳过 modified/unverified/unknown/preexisting-same/protected 与显式确认选项、完整快照捕获/恢复/缺快照与不支持数据拒绝、按 tick 读/写/调用预算与取消停止、快速分块清场（16×16 区块列、≤32768 盒、零读取/验证、体积/预算/冲突/幂等/取消/失败）、整盒强拆（clear 权限、保护区/体积/其他实例/活动构建冲突、额外内容/外部哨兵、成功 demolished、取消/失败恢复状态、重跑）、活跃构建与操作冲突；并新增覆盖：增量批次只写 delta+根不打旧 base 分片、完成紧凑（无 planned/batches/未用 palette）、恢复/强拆/精准拆除终态回收与部分失败保留、连续建拆无孤儿分片、容量不足与根写失败回滚、多记录覆盖提交日志恢复、损坏/孤儿 delta 诊断与清理、同材质/覆盖 `cuts` 重载重放、旧 v1 记录读取与迁移、检查点/强拆运行中重载安全续作、长活跃构建 delta 历史有界压缩；以及终态摘要数量/过期回收（超 `maxTerminalRecords` 与 `terminalRetentionTicks` 逐出最旧、重载恢复界限、删除 root/base/delta、保护活动 session/complete/partial 有归属记录与幂等窗口）。

`tests/engine/addon-instances-bedrock.test.ts` 在子进程中 mock `@minecraft/server`，验证 Bedrock 动态属性适配、`readBlock`/`writeBox`/状态解析/特殊组件检测与 `checkRestore:false` 跳过、`system.run` 调度、air permutation 缓存（清场 2 个 chunk 填充仅首次解析）以及从真实适配器进入管理器的快照、恢复与快速无读取分块清场链路。`tests/engine/addon-instances-integration.test.ts` 验证控制器集成（合并计划直接 `startPlacement`、默认 `order:'chunk'`/`batchMode:'hybrid'` 与保守 `layer`/`boxes` 配置、预算/配置覆盖、快照先于写入、实例记账、不同材质覆盖转移、同材质覆盖保留原所有权、拆除/恢复/清场、区域租约、取消与权限、2048 格/16 tick 缓冲刷新上界与 `timings`）；`tests/engine/addon-instances.test.ts` 另覆盖同材质覆盖 + 施工前同种方块 + 玩家修改混合冲突场景；`tests/engine/connect-instances.test.ts` 与 `tests/engine/instance-cli.test.ts` 覆盖 HTTP 路由/客户端/CLI；隔离 BDS 联调记录见[隔离 BDS smoke 验证](bedrock-smoke.md)。

## 剩余工作（后续验收）

1. 真实 BDS 动态属性容量/单值长度与性能实测后收紧默认 `shardChars` / `maxTotalBytes`（当前默认 30,000 / 1,000,000 可配置）；v2 增量/紧凑存储与终态数量/过期界限已在隔离 BDS `1.26.70.3` 完成最终复测（`--citadel` 67/67、`--large` 53/53，见 `docs/bedrock-smoke.md`），真实部署世界的容量上限仍按实际配置核验。
2. 多记录提交依赖 `<prefix>!txn` 恢复日志：动态属性没有真正多键原子事务，若存储持续拒绝所有写入（连恢复日志回滚/恢复也失败），Manager 会 fail-closed 并在 `loadDiagnostics()` 暴露损坏/日志错误；真实部署需确认单值长度与故障语义。
3. 快照只保存方块 name+states；Entity/BlockEntity NBT（箱子物品、告示牌文本等）未读取也无法恢复，Bedrock 适配器默认检测脚本组件并支持 `isRestorableBlock` 覆盖，仍需按实际部署方块集在游戏内验收。
4. 仓库仍没有四塔城堡的真实可复现输入；隔离 BDS 已用明确标注为合成的 57×57×42、20 水平区块、15,009 格城堡规模负载完成写入/回读/重载/精准拆除/完整快照恢复/155,952 格快速独立清场（最终 v2 `--large` 53 项检查通过），并用仓库现成 `buildings/vermilion-citadel` 原模型 37,881 格、两批在线计划完成端到端混合写入/全量回读、489,552 格整盒强拆/回读以及三轮建拆/重启状态保留/终态保留压测（最终 v2 `--citadel` 67 项检查通过），见[隔离 BDS smoke 验证](bedrock-smoke.md)；原城堡源码与 `preview` 对照、客户端验收仍未做。
5. ProgramV1 仍保持原有写入链路，不纳入实例记录（ProgramV1 已校验保护盒）；如需对 ProgramV1 也做精确拆除/恢复，可后续增加“生成后计划化/记账”适配。
6. 特殊方块/方块实体 NBT 恢复拒绝与客户端交互仍待实机覆盖。
