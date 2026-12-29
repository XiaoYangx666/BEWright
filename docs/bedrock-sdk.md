# 程序化建筑 SDK：Bedrock 写入适配器

本文描述 `@bewright/bedrock` 当前本地 M2/M3/M4 实现的实际用法和边界。实现仍在仓库工作区内，**尚未发布、未线上部署**；M5 外部 Addon + CLI `connect` 已本地交付并通过隔离 BDS 真实 HTTP/WS 联调，未验客户端或远端 WSS，SDK 包本身不依赖网络。最短本地上手见[开始创作](authoring-guide.md)、[CLI 参考](cli.md)与[Agent 连接桥实操](connect.md)；M2-M5 验收与写入失败/未加载实测证据集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)和[隔离 BDS smoke 验证](bedrock-smoke.md)，本文只保留接口、限制与错误契约。

## 最小用法

在支持 `@minecraft/server` 2.10.0 的行为包脚本中，使用包根导出的 `startBuild(definition, options)`：

```ts
import { BuildError, startBuild, type BuildJob, type BuildOptions } from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
import arch from './buildings/arch';

async function placeArchitecture(definition: BuildingDefinition, options: BuildOptions) {
  let job: BuildJob;
  try {
    job = startBuild(definition, options);
  } catch (error) {
    // startBuild 同步参数错误：必须记录并显式处理，不要静默吞掉。
    if (error instanceof BuildError) {
      console.error('build start failed', error.code, error.reason, error.stats, error.location);
      return;
    }
    throw error;
  }

  try {
    const { bounds, anchors, stats } = await job.done;
    // bounds 是实际写入的世界坐标半开 Box；空模型为 null
    // anchors 是生成器命名锚点的世界坐标；旧同步建筑为空对象
    // stats 是写入统计，不代表原子事务
    console.log('build completed', bounds, anchors, stats);
  } catch (error) {
    // 生成、写入、取消或重试失败：通过 done 拒绝。
    if (error instanceof BuildError) {
      console.error('build failed', error.code, error.reason, error.stats, error.location);
      return;
    }
    throw error;
  }
}

await placeArchitecture(arch, {
  dimension,
  origin: { x: 100, y: 64, z: -20 },
  allowedBounds: { min: [100, 64, -20], max: [109, 72, -13] },
  params: { height: 4 },
  verification: 'full', // 默认；可选 sample / auto / none
  limits: {
    blocksPerTick: 256,
    callsPerTick: 8,
    stepsPerTick: 16,
    maxSteps: 50_000,
    maxChunkRetries: 3,
    maxBlocks: 10_000,
  },
});
```

消费者只使用包根 `@bewright/bedrock` 的 `startBuild`、`startPlacement` 与导出类型。`packages/bedrock/src/engine.ts` 中的 `createBuild` / `createPlacementBuild` 是内部宿主注入实现与测试用衔接点，不是公开消费入口，不要深层引用。`startBuild` 使用 Minecraft 宿主调用内部引擎，生成通过 `@bewright/runtime` 的 `generateBuildingSteps`；`startPlacement` 直接消费 `compilePlacementPlan` 返回的 `PlacementPlan`（根入口类型别名 `BlockPlacementPlan`），不重建 `Structure`、不逐格展开。两者共用同一个执行器、分区块/预算/验证/重试/取消/状态预校验/hook 逻辑和模块级 FIFO 调度器；跨 tick 调度基于 `system.run`，写入基于 `Dimension.fillBlocks`（`startPlacement` 可选 `batchMode: 'hybrid'` 以 `ListBlockVolume` 合并小长方体）。`BuildOptions.hooks.onBoxWritten`（类型 `BuildWriteRecord`）可选地在每次填充成功并按策略验证后回调，提供世界半开范围、状态、本片/累计格数和验证统计；列表批写按实际非重叠小长方体逐条回调，回调抛错会使当前任务以 `WRITE_FAILED` 结束（已写方块不回滚）。外部 Addon 的 `beforeWrite`/`onTerminal` 与实例记录接入点见 [BuildPlan 与在线施工计划](build-plan.md)。

### 直接执行放置计划：`startPlacement(plan, options)`

已经生成的模型可以用 `@bewright/core` 的 `compilePlacementPlan(world, region)` 编译为版本化 `PlacementPlan`，再经包根 `startPlacement` 直接写入，不重新建模或逐格展开：

```ts
import { compilePlacementPlan } from '@bewright/core';
import { startPlacement, type PlacementOptions } from '@bewright/bedrock';

const plan = compilePlacementPlan(world, { min: [0, 0, 0], max: [16, 8, 16] });
const options: PlacementOptions = {
  dimension,
  origin: { x: 100, y: 64, z: -20 }, // 计划局部 [0,0,0] 的世界坐标
  allowedBounds: { min: [100, 64, -20], max: [116, 72, -4] },
  verification: 'full',
  limits: { blocksPerTick: 512, callsPerTick: 16, maxChunkRetries: 2, maxBlocks: 10_000 },
  hooks: { onBoxWritten: (record) => recordShard(record) },
};
const job = startPlacement(plan, options);
const { bounds, anchors, stats } = await job.done;
```

- `PlacementOptions` 沿用 `BuildOptions` 但去掉 `params`：保留 `dimension`、`origin`、`allowedBounds`、`verification`、`limits`、`hooks`；另提供 `order?: 'layer' | 'chunk'` 与 `batchMode?: 'boxes' | 'hybrid'`（同步非法值抛 `BuildError('INVALID')`）。
  - 默认 `layer` 保留旧兼容顺序：按世界坐标 `y`、`z`、`x` 自下而上全局逐层扫描。
  - `chunk` 按世界水平区块列 `(chunkX, chunkZ)` 分组，同一区块列内按 `y`、`z`、`x` 自下而上排序，优先让局部片区快速成形（默认 `boxes` 严格按该顺序逐长方体写入；`hybrid` 的稀疏批写按批次最早基础位置排序，见下）；与 `layer` 使用同一批裁剪后长方体、预算/验证/重试/取消/hook/最大预算语义，覆盖与验证格数不变（不同顺序可能改变预算边界处的少量切分次数，`fillCalls`/`ticks` 以实际统计为准）。
  - `batchMode` 默认 `'boxes'`，只有显式传入 `'hybrid'` 才启用稀疏批写；`startBuild` 始终使用逐长方体写入。`hybrid` 将同一区块列、同一方块状态的小长方体合并为有界的原生 `ListBlockVolume` + `fillBlocks` 调用：当前小长方体上限为 32 格/个，单次列表批写最多 1024 个目标格、128 个小长方体；更大的长方体继续使用 `BlockVolume`。`order: 'chunk'` 是主要优化路径，在同一区块列内按状态分组、按批次最早基础位置排序；`order: 'layer'` 只合并连续且同层/同区块列/同状态的小长方体。批写只包含原始目标格，不会把稀疏列表当作实心包围盒；`ListBlockVolume` 或宿主 `fillList` 不可用时自动退回逐长方体写入，`fillCalls` 始终记录实际原生调用次数。
  - `hybrid` 的 `onBoxWritten` 仍按实际写入的非重叠原始小长方体逐条回调（`bounds` 是半开世界小长方体而非列表包围盒）；同一列表批次的记录共享该次原生调用的 `fillCalls`，累计 `blocksWritten` 按记录格数递增。列表批写后若某个 hook 抛错或取消，批次内其余小长方体仍会完成回调且整批计入 `blocksWritten` / `verification` 统计，随后以首个错误失败或按取消结束，不会把已写入格从统计中静默遗漏。`mergedBoxes` 仍表示批处理前裁剪到区块列的长方体数。
- `plan` 必须是 `version: 1` 的 `PlacementPlan`：`size: [x,y,z]` 为正安全整数且组合包围盒体积不超过 4,000,000（与 BuildPlan 的默认 `maxPlanVolume` 及实例计划上限一致；单次 `compilePlacementPlan` 分片编译仍限 2,000,000 格）；`palette: [{ name, states }]`；`fills` 为 `[x0,y0,z0,x1,y1,z1,paletteIndex]` 的半开、非空且互不重叠长方体。显式空气作为普通 palette/fill 写入；未出现在 `fills` 中的 VOID 格不写入；`compilePlacementPlan` 的 `region` 原点不影响计划坐标，`options.origin` 始终是计划局部 `[0,0,0]` 的世界落点。
- 计划校验、填充重叠检测、`origin` 平移/溢出、`allowedBounds`、`dimension.heightRange`、`maxBlocks`、palette 状态解析都在写入前完成；非法计划通过 `done` 以 `BuildError('INVALID')` 拒绝且零写入（`fillCalls=0`、`blocksWritten=0`、不调用宿主 `resolve`/`fill`）。非法选项（`origin`、`allowedBounds`、`heightRange`、`limits`、`verification`、`hooks`、`order`、`batchMode`）同步抛出 `BuildError('INVALID')`，不调度 tick。
- 计划中的长方体直接按世界 X/Z 区块列裁剪为仍是三维的子长方体，再与 `startBuild` 共用预算切片（`blocksPerTick` / `callsPerTick`）、`full`/`sample`/`auto`/`none` 验证、未加载区块有限重试、取消、逐格状态预校验和 `onBoxWritten` hook；不会重建完整 `Structure` 或展开计划单元格。`hybrid` 批写同样受 `blocksPerTick` / `callsPerTick` 约束：一次列表调用按 1 次填充调用和批内实际目标格数计预算；超出剩余预算时在后续 tick 按小长方体边界拆分，单个小长方体过大时继续按三维子长方体拆分。`stats.mergedBoxes` 为裁剪到区块列后的长方体数（预算切片前）；`result.anchors` 为空对象；`progress.generationSteps` 为 0，`progress.totalBlocks` 等于计划非 VOID 格数（含显式空气）；空计划 `bounds` 为 `null`。
- 计划输入在启动时复制快照，可冻结后重复使用、并发使用或在不同 `origin` 下复用；执行器不会修改调用方的计划对象。
- 选项 `stepsPerTick` / `maxSteps` 仍按通用 `limits` 校验，但放置计划没有生成阶段，不消耗生成步数。

### 分步建筑与锚点

需要暂停计算、按预算跨 tick 推进的建筑使用 `@bewright/runtime` 的 `defineSteppedBuilding`：

```ts
import { Structure, block, defineSteppedBuilding } from '@bewright/runtime';

export default defineSteppedBuilding({
  id: 'seeded-wall',
  name: 'Seeded Wall',
  bounds: { min: [0, 0, 0], max: [16, 4, 1] },
  params: { seed: { type: 'int', default: 1 } },
  *buildSteps({ seed }) {
    yield; // 一次 yield 对应一次可跨 tick 的协作步骤
    let state = Number(seed) >>> 0;
    const model = new Structure();
    for (let x = 0; x < 16; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      model.set(x, state & 1, 0, block('stone'));
      yield;
    }
    return { model, anchors: { exit: [15, 0, 0] } };
  },
});
```

- `buildSteps(args)` 每次 `yield` 是一个协作步骤，最终 `return { model, anchors? }`。`model` 可以是 `Structure` 或 `Components`。
- `anchors` 使用局部坐标 `[x, y, z]`，名称由运行时校验，必须位于声明 `bounds` 内；引擎写入前把它们加上 `origin` 转成世界坐标，并再次校验安全整数、`allowedBounds` 半开范围与 `dimension.heightRange` 半开写入范围。任一锚点非法都会以 `INVALID` 结束且不写入。
- 旧的 `defineBuilding({ ..., build(args) })` 完全兼容：`generateBuildingSteps` 对同步定义一次 `next()` 完成，`generationSteps` 为 `1`，`anchors` 为 `{}`。`defineSteppedBuilding` 同时生成兼容的同步 `build(args)`，供现有 CLI/预览消费者使用。

### 受限 JSON 程序与错误映射

`@bewright/runtime` 的 `parseProgram(text, limits?)` 返回兼容的 `SteppedBuildingDefinition`，可直接传给 `startBuild(definition, options)`（格式与限制见[受限建筑程序 ProgramV1](building-program.md)）：

- `parseProgram` 自身的 JSON 语法、结构/白名单、静态校验或解析限额错误直接同步抛出 `ProgramError`（`SYNTAX` / `INVALID` / `LIMIT`），不会创建 job 或写入。
- 程序定义进入 `startBuild` 后，执行器抛出的 `ProgramError`（如 `RUNTIME`、运行时 `LIMIT`）由 `job.done` 拒绝为 `BuildError`，`code` 为 `INVALID`，原始错误保存在 `BuildError.cause`（`reason` 为生成失败信息，`stats` / `phase` 为失败快照）。
- `ProgramLimits` 仅约束程序解析与解释执行；`origin` / `allowedBounds` / `dimension.heightRange`、方块状态解析与真实放置权限仍由宿主和调用方的业务规则负责，程序本身不能扩大授权。程序只生成局部几何与锚点，不连接网络/命令；`server-net` 只在外部 Addon/CLI 连接层出现，SDK 不依赖它。
- 程序执行失败或取消不回滚已写入的方块，遵循下面的非原子性边界。

## 坐标与授权范围

- `origin` 对应模型局部坐标 `[0, 0, 0]`；世界坐标 = 局部坐标 + `origin`。坐标必须是安全整数，允许负坐标，但实际写入位置必须落在调用者授权的范围内。
- `allowedBounds` 是调用者授权的**半开区间** `Box`（`min` 含、`max` 不含）。只有实际模型写入的格（包括显式空气）需要落在 `allowedBounds` 内；未设置的 VOID 格不会被写入。
- 实际写入格还必须落在传入 `dimension.heightRange` 的**半开写入范围** `[min, max)` 内：`y >= min` 且 `y < max`。传入空范围（`min >= max`）会在启动时作为同步参数错误拒绝。隔离 BDS `1.26.70.3` 主世界实测 `{min:-64,max:320}`：`-64` 和 `319` 可写，`320` 可读但写失败，`-65` / `321` 不可写。
- `done` 成功返回的 `bounds` 是实际世界写入范围的半开 `Box`，包含显式空气位置；空模型返回 `bounds: null`。
- 引擎不选择场地、不预加载区块、不授权越界写入，也不清理或恢复授权范围之外的方块。场地、权限、区块加载与失败后的善后由调用者负责。

## 限制选项、单位与统计

| 选项 | 默认值 | 单位与含义 |
|---|---|---|
| `blocksPerTick` | `4096` | 每个预算片允许成功写入的方块格数；显式空气按 1 格计数。长方体超过剩余预算时切分为三维子长方体并在后续片继续，子长方体不跨世界区块边界。 |
| `callsPerTick` | `64` | 每个预算片发起 `host.fill` / `host.fillList` / 原生 `fillBlocks` 调用的最大次数；一次列表批写计 1 次，失败尝试也计数。该预算只限制填充调用，不包含按验证策略的校验，也不包含状态解析（`resolve`）调用。 |
| `stepsPerTick` | `32` | 每个预算片允许对分步生成器调用 `iterator.next()` 的最大次数。每次 `next()` 计一步，包括最终返回建筑的完成调用。 |
| `maxSteps` | `100000` | 整个任务允许的生成器 `next()` 总次数上限（含完成调用）。超出时调用 `iterator.return()` 清理生成器并拒绝 `INVALID`，不进入写入。 |
| `maxChunkRetries` | `3` | 某个填充段遇到未加载区块错误后，允许在后续预算片重试的最大次数；`0` 表示不重试。写入重试复用已生成的模型和计划，不重新生成。 |
| `maxBlocks` | `1_000_000` | 整个模型允许写入的总格数上限（含显式空气），在状态解析与写入前检查。 |

所有限制必须是正安全整数；仅 `maxChunkRetries` 可为 `0`。`params` 在启动时浅复制原始值对象，调用者在首个 tick 前修改原对象不会改变本次生成使用的参数。

`verification` 是同步校验的验证策略选项（省略时为 `full`，非法值同步抛 `BuildError('INVALID')`）：

- `full`：默认；每次 `fillBlocks` 后先尝试原生 `dimension.containsBlock(volume, { excludePermutations: [block] })` 检查该段目标格（`BlockVolume` 为整段；`ListBlockVolume` 只检查列出的目标格，不检查间隙或包围盒）。返回 `false` 表示目标格全部等于期望类型与完整状态置换，直接计为已校验目标格数，不做逐格读回。返回 `true`、调用抛错或运行时缺少 `containsBlock` 时，退回到逐目标格 `getBlock` + 完整状态比较以统计并定位首个不一致；`ListBlockVolume` 的回退只读列出的目标格。原生检查和回退不会重复累计 `checkedCells`。
- `sample`：每次填充按确定性规则抽检，必含填充的各个角、中心与首末位置，最多 32 格；同一填充的抽检位置可复现，未命中的格不保证被检查。列表批写对批内目标格集合抽检，不读间隙格。
- `auto`：模型总写入格数（含显式空气）不超过 `4096` 时实际采用 `full`，超过时采用 `sample`；实际策略记录在统计中。
- `none`：只依赖 `fillBlocks` 返回与后续写入结果，不做额外校验或读回；不能视为已验证每格最终状态。

`full` 的 `checkedCells` 是经原生整段校验或逐格回读确认的目标格数（不是原生调用次数，也不包含列表间隙）；`sample` 下如实记录实际抽检格数；`none` 为 0。结果与失败统计不把 `sample` 或 `none` 表述为全量验证。

**真实 Minecraft 适配器共享预算与上限：** 所有通过 `startBuild` 或 `startPlacement` 启动的任务共用一个模块级 FIFO 轮转调度器。任意时刻只保留一个 `system.run` 泵回调；每个真实 tick 最多执行一个活跃任务的一个预算片，片内分别最多执行 `4096` 格写入、`64` 次填充和 `32` 个生成步骤（放置计划没有生成步骤）。调用者可以调低这三项（及其他限制），但适配器会把高于上限的 `blocksPerTick` / `callsPerTick` / `stepsPerTick` 截到上限；非法值仍由引擎同步拒绝。任务完成后若仍有排队的取消空回调，调度器会在同一 tick 跳过它们，不消耗活跃任务的时间片；任务按 FIFO 排队，预算耗尽或未加载重试会把该任务放回队列尾部。`4096` / `64` / `32` 是当前默认上限，不是经基准证明的最优值；M3 隔离 BDS 实测使用较小预算配置（成功作业 `blocksPerTick:16`、`callsPerTick:4`；并发与取消站点更低），因此“每 tick 最多 4/4 格、4/4 生成步”是测试配置下的观测值，不代表默认预算行为。`packages/bedrock/src/engine.ts` 的 `createBuild` / `createPlacementBuild` 接受可注入的 fake `BuildHost`，不受这个全局调度器和硬上限约束，便于确定性单测。

`BuildStats` 字段：

- `blocksWritten`：已成功写入的格数（包括显式空气）；验证失败的填充不计入。
- `fillCalls`：实际发起的填充调用次数（包括失败或被重试的尝试）；不包含读回校验与状态解析调用。
- `retries`：因未加载区块而安排的跨 tick 重试次数。
- `ticks`：实际执行的调度 tick 回调次数（包含生成、规划/写入和重试 tick）。
- `mergedBoxes`：按世界区块列裁剪后的三维合并长方体数（预算切片前）；`startBuild` 来自模型逐区块合并，`startPlacement` 来自计划填充按区块列裁剪。
- `verification`：实际验证统计 `{ requested, applied, checkedCells, failedCells }`；`requested` 为调用方策略，`applied` 为实际采用的策略（`auto` 会解析为 `full` 或 `sample`），`checkedCells` 为实际校验的目标格数（原生 `containsBlock` 成功时按整段目标格计数，不一致回退或缺少 API 时按逐格回读目标格计数），`failedCells` 为不一致目标格数。兼容旧消费者时该对象与新字段可视为可选读取。

`BuildProgress` 提供 `phase`（`validating` / `generating` / `writing` / `done` / `cancelled` / `failed`）、`blocksWritten`、`totalBlocks` 和 `generationSteps`。`generationSteps` 累计已执行的 `iterator.next()` 次数（含完成调用），`startPlacement` 恒为 0；总格数只有在模型扫描或计划校验完成后才可知；终态后 progress 仍可读取，内部生成器、计划快照和状态映射会被释放。`BuildResult` 包含 `bounds`、`anchors` 与 `stats`；`startPlacement` 的 `anchors` 恒为 `{}`。

`startBuild` 写入时仅遍历模型已设置的格，按世界区块列（X/Z 各自 16 格边界）分组。每列内沿 X、Y、Z 依次扩展相同状态的长方体，再按起点 Y、Z、X 排序。`startPlacement` 直接使用计划中的合并长方体，在 X/Z 区块边界处裁剪成子长方体，不重建 `Structure` 也不逐格展开。默认 `batchMode: 'boxes'` 下两者写入队列逐长方体调用 `BlockVolume` + `fillBlocks`；仅 `startPlacement` 显式 `batchMode: 'hybrid'` 时把有界小长方体合并为 `ListBlockVolume` 批写，大长方体仍逐块调用。显式空气作为普通状态，VOID/未设置格不写入；每个长方体使用半开区间，局限于单一区块列；若体积（或列表批次总目标格数）超过本 tick 剩余 `blocksPerTick`，继续拆分为子长方体/子批次（优先沿 X/Y/Z 切整片，必要时切分最长轴）。

通过 `startBuild` 或 `startPlacement` 写入时，适配器按 `verification` 策略在**每一段**原生 `fillBlocks` 返回后校验该段：`full` 优先用 `containsBlock(excludePermutations)` 整段检查目标格，返回不一致、抛错或 API 缺失时才逐格读回类型与完整状态置换以定位并计入失败；`sample` 按确定性边界/抽样点逐格校验；`none` 不校验不读回。该检查是**即时写入校验**：发现不一致会令当前填充失败并经引擎报告 `WRITE_FAILED`，失败统计记录已校验与不一致格数；它不保证方块在后续物理更新、邻接更新、流体流动、重力或随机刻等游戏机制后的最终状态。

## 取消

- `job.cancel()` 幂等，可在任意阶段调用。取消后 `done` 以 `BuildError('CANCELLED')` 拒绝，`progress.phase` 变为 `cancelled`。
- 取消会阻止尚未执行的 tick 和后续填充调用；已经排队但尚未运行的 tick 回调会直接返回，不再写入。
- 在分步生成阶段取消会同步调用生成器的 `iterator.return()`，确保 `buildSteps` 的 `finally` 清理执行，且不会再进入规划或写入。
- `maxSteps` 超限和生成器抛错路径同样清理生成器并让 `done` 可靠 settle。
- 已完成、已失败或已取消的任务再次调用 `cancel()` 不产生副作用。
- 取消不能中断已经在同步执行的单次 `next()` 调用（即单步 `buildSteps` 计算体）、模型扫描/规划/状态解析或正在进行的单次 `host.fill` 调用；它只能阻止后续步骤。
- 取消不回滚已写入的方块。

## 错误

失败通过 `BuildJob.done` 拒绝 `BuildError`（实现 `Error`）：

| 字段 | 说明 |
|---|---|
| `code` | `CANCELLED`、`INVALID`、`UNLOADED` 或 `WRITE_FAILED` |
| `stats` | 失败或取消时的累计统计快照 |
| `location` | 已知时的出错世界坐标 `{ x, y, z }` |
| `reason` | 面向诊断的失败原因 |
| `phase` | 失败时所在的进度阶段（可选） |
| `cause` | 生成/程序执行失败时的原始错误（例如 `ProgramError`） |

错误分类：

- `INVALID`：非法建筑参数、`generateBuildingSteps` / `buildSteps` 生成失败、生成超过 `maxSteps`、模型超出声明范围、锚点非安全整数或超出授权范围/写入高度、实际世界坐标越界、写入高度超出 `[dimension.heightRange.min, dimension.heightRange.max)`、超过 `maxBlocks`、状态解析失败、坐标溢出或输入范围错误；`startPlacement` 还以 `INVALID` 拒绝非法计划版本/尺寸/调色板/填充、填充重叠、计划范围越界/高度越界、超过 4,000,000 格组合包围盒预算或超过 `maxBlocks`。
- `UNLOADED`：填充遇到未加载区块，且在 `maxChunkRetries` 次后续 tick 重试后仍失败。
- `WRITE_FAILED`：非未加载类的填充失败（包括适配器按 `full` / `sample` 验证发现不一致），或调度下一次 tick 失败。
- `CANCELLED`：调用 `cancel()`。

调用者提供选项本身的同步错误（非法 `origin`、`allowedBounds`、非法或为空的 `dimension.heightRange`、`limits`、非法 `verification`、`hooks`，以及 `startBuild` 的非对象 `params`）会在调用中直接抛出 `BuildError('INVALID')`，不会调度 tick。其余生成、参数值校验、计划校验、范围检查、状态解析与写入错误都通过 `done` 拒绝。

## 非原子性与统计边界

- `stats` 是引擎侧的调用与格数记账，不是事务日志。`done` 成功只表示计划长方体都已填充成功并按策略完成验证（`none` 不做读回验证）；取消或失败时已经写入的格保留在原世界，不会自动回滚。
- 失败的填充调用或验证不一致不计入 `blocksWritten`，但会计入 `fillCalls`，并累计实际 `verification.checkedCells` / `failedCells`。适配器按 `full` / `sample` 读回发现不一致会返回验证失败并经引擎归类为 `WRITE_FAILED`；但已经写入的格不会自动回滚。如果底层原生填充在抛错前已经改变了部分方块，仍需调用者回读/清理。
- 取消或失败后的部分写入范围不通过 `done` 返回；调用者需要按自己的授权范围和备份策略处理善后。

## 分步生成与规划限制

- M3 的 `defineSteppedBuilding` / `buildSteps` 在每个 `yield` 之间可以暂停、跨 tick 推进并按 `stepsPerTick` / `maxSteps` 限制预算；取消或超限会调用 `iterator.return()`。单步计算体仍是不可抢占的同步 JS，仅面向**已验证的可信建筑定义**，不是任意不可信代码的沙箱。
- 参数解析在第一步生成器启动前同步执行；生成完成后的模型稀疏扫描、锚点/范围/高度校验、按区块列三维合并和唯一方块状态解析目前仍在一个预算片内同步完成，不按 `stepsPerTick` 切片，也不能在中间取消。合并按区块列使用临时网格，不分配整个模型包围盒数组；极高大稀疏模型会分带合并。`maxBlocks` 在模型已经生成到内存后检查，不能限制单步计算时间或内存占用。`startPlacement` 的计划结构/重叠/范围/预算校验、按区块列裁剪与状态解析同样在首个预算片内同步完成；重叠检查使用 X 轴扫描 + 自适应 Y/Z 空间网格的长方体几何判定，不做逐格占用数组展开，也不在稀疏计划上做全局 O(n²) 活动集扫描；不分配完整 `Structure`。规划后按 `order` 对已裁剪长方体排序（`chunk` 预计算区块列键）。
- 写入失败、验证失败后的未加载区块重试只重放已解析并切分好的当前长方体，不重新调用生成器或重新抽样；成功写入后续长方体，已切分的剩余部分保留在当前计划队列中。
- 写入前会解析模型中所有用到的唯一方块状态；任一状态解析失败时不会开始写入。
- 首版仅面向普通稳定方块，即不会因邻接更新、流体、重力、随机刻或其他物理机制在写入后改变状态或位置的方块；不支持实体、容器/方块实体 NBT、第二层方块等特殊写入。方块状态语义由宿主的 `resolve` 实现负责。
- 适配器每段 `fillBlocks` 后的按策略回读只做即时写入校验，不保证物理更新后的最终世界状态，也不替代客户端最终验收。M2 不包含自动回滚或游戏内存档交付。

## 验证记录

`bun run verify:packages` 与隔离 BDS `1.26.70.3` 的 M2-M5 验收记录（含 M2 历史写入基础、M3 分步迷宫/共享预算、M4 动态程序注入及真实未加载写入失败/首格保留、M5 外部 Addon/CLI 真实连接）集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)。M5 已本地交付，尚未发布、线上部署或验客户端/远端 WSS；本地 fake-host/mock 与预览模拟测试不等同于客户端游戏验收。
