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

消费者只使用包根 `@bewright/bedrock` 的 `startBuild` 与导出类型。`packages/bedrock/src/engine.ts` 中的 `createBuild` 是内部宿主注入实现与测试用衔接点，不是公开消费入口，不要深层引用。`startBuild` 使用 Minecraft 宿主调用内部引擎，生成通过 `@bewright/runtime` 的 `generateBuildingSteps`，跨 tick 调度基于 `system.run`，写入基于 `Dimension.fillBlocks`。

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
| `blocksPerTick` | `4096` | 每个预算片允许成功写入的方块格数；显式空气按 1 格计数。较长的行会按剩余预算切片到后续片。 |
| `callsPerTick` | `64` | 每个预算片发起 `host.fill` / 原生 `fillBlocks` 调用的最大次数；失败尝试也计数。该预算只限制填充调用，不包含每段填充后的逐格回读，也不包含状态解析（`resolve`）调用。 |
| `stepsPerTick` | `32` | 每个预算片允许对分步生成器调用 `iterator.next()` 的最大次数。每次 `next()` 计一步，包括最终返回建筑的完成调用。 |
| `maxSteps` | `100000` | 整个任务允许的生成器 `next()` 总次数上限（含完成调用）。超出时调用 `iterator.return()` 清理生成器并拒绝 `INVALID`，不进入写入。 |
| `maxChunkRetries` | `3` | 某个填充段遇到未加载区块错误后，允许在后续预算片重试的最大次数；`0` 表示不重试。写入重试复用已生成的模型和计划，不重新生成。 |
| `maxBlocks` | `1_000_000` | 整个模型允许写入的总格数上限（含显式空气），在状态解析与写入前检查。 |

所有限制必须是正安全整数；仅 `maxChunkRetries` 可为 `0`。`params` 在启动时浅复制原始值对象，调用者在首个 tick 前修改原对象不会改变本次生成使用的参数。

**真实 Minecraft 适配器共享预算与上限：** 所有通过 `startBuild` 启动的任务共用一个模块级 FIFO 轮转调度器。任意时刻只保留一个 `system.run` 泵回调；每个真实 tick 最多执行一个活跃任务的一个预算片，片内分别最多执行 `4096` 格写入、`64` 次填充和 `32` 个生成步骤。调用者可以调低这三项（及其他限制），但 `startBuild` 会把高于上限的 `blocksPerTick` / `callsPerTick` / `stepsPerTick` 截到上限；非法值仍由引擎同步拒绝。任务完成后若仍有排队的取消空回调，调度器会在同一 tick 跳过它们，不消耗活跃任务的时间片；任务按 FIFO 排队，预算耗尽或未加载重试会把该任务放回队列尾部。`4096` / `64` / `32` 是当前默认上限，不是经基准证明的最优值；M3 隔离 BDS 实测使用较小预算配置（成功作业 `blocksPerTick:16`、`callsPerTick:4`；并发与取消站点更低），因此“每 tick 最多 4/4 格、4/4 生成步”是测试配置下的观测值，不代表默认预算行为。`packages/bedrock/src/engine.ts` 的 `createBuild` 接受可注入的 fake `BuildHost`，不受这个全局调度器和硬上限约束，便于确定性单测。

`BuildStats` 字段：

- `blocksWritten`：已成功写入的格数（包括显式空气）。
- `fillCalls`：实际发起的填充调用次数（包括失败或被重试的尝试）；不包含每段后的逐格回读与状态解析调用。
- `retries`：因未加载区块而安排的跨 tick 重试次数。
- `ticks`：实际执行的调度 tick 回调次数（包含生成、规划/写入和重试 tick）。

`BuildProgress` 提供 `phase`（`validating` / `generating` / `writing` / `done` / `cancelled` / `failed`）、`blocksWritten`、`totalBlocks` 和 `generationSteps`。`generationSteps` 累计已执行的 `iterator.next()` 次数（含完成调用）；总格数只有在模型扫描完成后才可知；终态后 progress 仍可读取，内部生成器、计划和状态映射会被释放。`BuildResult` 包含 `bounds`、`anchors` 与 `stats`。

写入时模型按实际 touched 格稀疏遍历，按 `y`、`z` 自底向上排序，在同一行内按 `x` 合并相同状态的连续格，并在 16 格区块边界拆开。显式空气作为普通状态写入；未设置的格不写入。

通过 `startBuild` 写入时，适配器在**每一段**原生 `fillBlocks` 返回后都会立即逐格读回该段，校验每格的方块类型与完整状态置换，不依赖 `fillBlocks` 返回容量的数量或内容。该回读是**即时写入校验**：发现不一致会令当前填充失败并经引擎报告 `WRITE_FAILED`；它不保证方块在后续物理更新、邻接更新、流体流动、重力或随机刻等游戏机制后的最终状态。首版仅面向普通稳定方块。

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

- `INVALID`：非法建筑参数、`generateBuildingSteps` / `buildSteps` 生成失败、生成超过 `maxSteps`、模型超出声明范围、锚点非安全整数或超出授权范围/写入高度、实际世界坐标越界、写入高度超出 `[dimension.heightRange.min, dimension.heightRange.max)`、超过 `maxBlocks`、状态解析失败、坐标溢出或输入范围错误。
- `UNLOADED`：填充遇到未加载区块，且在 `maxChunkRetries` 次后续 tick 重试后仍失败。
- `WRITE_FAILED`：非未加载类的填充失败（包括适配器在 `fillBlocks` 后逐格回读不一致），或调度下一次 tick 失败。
- `CANCELLED`：调用 `cancel()`。

调用者提供选项本身的同步错误（非法 `origin`、`allowedBounds`、非法或为空的 `dimension.heightRange`、`limits` 或非对象 `params`）会在 `startBuild` 调用中直接抛出 `BuildError('INVALID')`，不会调度 tick。其余生成、参数值校验、范围检查、状态解析与写入错误都通过 `done` 拒绝。

## 非原子性与统计边界

- `stats` 是引擎侧的调用与格数记账，不是事务日志。`done` 成功只表示所有计划的填充调用都已成功返回；取消或失败时已经写入的格保留在原世界，不会自动回滚。
- 失败的填充调用不计入 `blocksWritten`，但会计入 `fillCalls`。适配器会在每段原生 `fillBlocks` 返回后立即逐格回读校验完整置换，读回不一致会抛错并经引擎归类为 `WRITE_FAILED`；但已经写入的格不会自动回滚。如果底层原生填充在抛错前已经改变了部分方块，仍需调用者回读/清理。
- 取消或失败后的部分写入范围不通过 `done` 返回；调用者需要按自己的授权范围和备份策略处理善后。

## 分步生成与规划限制

- M3 的 `defineSteppedBuilding` / `buildSteps` 在每个 `yield` 之间可以暂停、跨 tick 推进并按 `stepsPerTick` / `maxSteps` 限制预算；取消或超限会调用 `iterator.return()`。单步计算体仍是不可抢占的同步 JS，仅面向**已验证的可信建筑定义**，不是任意不可信代码的沙箱。
- 参数解析在第一步生成器启动前同步执行；生成完成后的模型稀疏扫描、锚点/范围/高度校验和唯一方块状态解析目前仍在一个预算片内同步完成，不按 `stepsPerTick` 切片，也不能在中间取消。`maxBlocks` 在模型已经生成到内存后检查，不能限制单步计算时间或内存占用。
- 写入失败或未加载区块重试只重放已解析的填充计划，不重新调用生成器，因此不会重新抽样。
- 写入前会解析模型中所有用到的唯一方块状态；任一状态解析失败时不会开始写入。
- 首版仅面向普通稳定方块，即不会因邻接更新、流体、重力、随机刻或其他物理机制在写入后改变状态或位置的方块；不支持实体、容器/方块实体 NBT、第二层方块等特殊写入。方块状态语义由宿主的 `resolve` 实现负责。
- 适配器每段 `fillBlocks` 后的逐格回读只做即时写入校验，不保证物理更新后的最终世界状态，也不替代客户端最终验收。M2 不包含自动回滚或游戏内存档交付。

## 验证记录

`bun run verify:packages` 与隔离 BDS `1.26.70.3` 的 M2-M5 验收记录（含 M2 历史写入基础、M3 分步迷宫/共享预算、M4 动态程序注入及真实未加载写入失败/首格保留、M5 外部 Addon/CLI 真实连接）集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)。M5 已本地交付，尚未发布、线上部署或验客户端/远端 WSS；本地 fake-host/mock 与预览模拟测试不等同于客户端游戏验收。
