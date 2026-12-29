# 架构

## 分层

```
apps/addon/                   官方薄 BDS 行为包示例（外部网络/Addon 层，SDK 包不依赖）
packages/                     工作区包（core / blocks / authoring / runtime / bedrock / structure / preview / raster / leveldb / world）
├── core/src/                 体素 IR 与布局合成
│   ├── structure.ts          16³ Chunk、Uint16 索引、全局 Palette、fill/set/get/paste/inspect
│   ├── components.ts         有序图层与 replace() 局部替换
│   ├── placement-plan.ts     compilePlacementPlan：按状态合并的 v1 长方体放置计划
│   ├── build-plan.ts         BuildPlan 契约、编译/批次/摘要校验与批次还原
│   ├── block-policy.ts       可配置方块策略（默认/旧白名单/扩展与状态限制）
│   ├── sha256.ts             可移植 SHA-256 / UTF-8 / canonical JSON
│   ├── layout.ts             composeLayout：实例叠放、优先级、归属与显式空气
│   └── transform.ts          纯几何变换与坐标映射
├── blocks/src/               固定版本方块数据
│   ├── target.ts             目标版本常量（Bedrock 1.21.60 / blockVersion 18168865）
│   ├── registry.ts           注册表校验与 minecraftBlock(name, overrides)
│   ├── materials.ts          代表色、几何类别、预览配色
│   ├── shapes.ts             形状几何（台阶、楼梯、栅栏、玻璃、水、植物……）
│   ├── connections.ts        Bedrock 墙连接推导
│   ├── bedrock-pack.ts       行为包自定义方块加载
│   ├── pack-files.ts         行为包文件读取
│   ├── support-types.ts      支持情况类型
│   ├── placement.ts          placeStructure：模型定位、旋转与逐格归属
│   ├── transform.ts          方向状态随水平旋转/镜像变换
│   └── generated/            由 minecraft-data 派生的注册表 JSON（含来源 README）
├── authoring/src/            建筑编写辅助（通用机制层）
│   ├── definition.ts         defineBuilding、参数/视图类型与 tiles 计划解析
│   ├── scene.ts              createScene 组合入口，共享模型、地表、保护与原子构件
│   ├── model-checks.ts       挂在 Structure 上的构件记录与最终检查
│   ├── kit.ts / traversal.ts / diagnostic-core.ts
│   ├── surface.ts / protection.ts / rules.ts
│   ├── placement.ts          候选投影与整体提交；placement/operations.ts、policy.ts
│   ├── site.ts / roads.ts / road-profile.ts / walkway.ts / canal.ts / grounding.ts
│   ├── water/                分开契约、几何规划、最终模型检查与施工
│   ├── terrain/              分开纯地形场、配方与施工
│   └── vegetation.ts / woodland.ts / operators.ts / recipes.ts / railing.ts / plants.ts / tree.ts
├── runtime/src/              宿主无关运行时（core 建模与 authoring/definition 的公开转导）
│   ├── index.ts              转导 stepped 与 program
│   ├── stepped.ts            generateBuilding / generateBuildingSteps / defineSteppedBuilding：参数解析、分步驱动、模型与锚点校验
│   ├── program-schema.ts     受限 JSON ProgramV1 类型、默认限额与 ProgramError
│   ├── program.ts            parseProgram：严格 JSON 预检、静态校验与分步定义包装
│   └── program-execute.ts    executeProgram：白名单解释执行、资源计数、分步让出与锚点输出
├── bedrock/src/              Bedrock 脚本写入适配器（M2-M4 本地实现，未发布；无网络依赖）
│   ├── engine.ts             宿主无关构建任务：分步/按 tick 预算、取消、范围与状态校验、写入、锚点与有限重试
│   └── index.ts              @bewright/bedrock 根入口：startBuild 与 @minecraft/server 宿主适配
├── structure/src/            .mcstructure 检查、原样复制与普通模型编解码
│   └── nbt.ts                独立的 big-endian 与 Bedrock little-endian NBT 读写适配（供世界格式复用）
├── preview/src/              相机、选区、网格、光照、区块封包、SVG 和三视图 PNG
├── raster/src/               静态 RGB 帧：相机投影、光栅化、深度与透明混合、标注
├── leveldb/src/              纯 TypeScript LevelDB 快照、WAL/清单/SSTable 读取与受检离线写入（无工作区依赖）
└── world/src/                世界格式适配
    ├── bedrock/              Bedrock 存档读写、子区块/高度图、区域检查、局部编辑与新世界创建
    └── java/                 纯 TypeScript Anvil 新世界导出与 Bedrock→Java 状态转换

src/                          工具本体与兼容入口（可独立发布）
├── index.ts                  公共聚合入口，另有 core/blocks/authoring 等公开子路径
├── connect/                  本机 /mc/ HTTP/WebSocket 连接桥与 BuildPlan 客户端（仅外部 CLI/Addon 层）
├── core/                     转导 @bewright/core（旧 bewright/core 子路径继续可用）
├── blocks/                   转导 @bewright/blocks（旧 bewright/blocks 子路径继续可用）
├── structure/                转导 @bewright/structure（bewright/structure 公共子路径）
├── mesh/                     磁盘缓存及 @bewright/preview 网格入口的转导
├── preview/                  诊断标记及 @bewright/preview 入口的转导
├── targets/                  世界导出与写入目标
│   ├── bedrock/              world.ts（直接写入）、create.ts（新建世界）
│   │                         deployment.ts（差量部署）、readback.ts（区域回读）、preserve.ts（存档保留对比）
│   │                         region.ts（只读区域检查/预览）、local-edit.ts（源只读、新副本受检局部修改）
│   └── java/                 转导 @bewright/world/java（Anvil 导出与状态转换）
├── authoring/                转导 @bewright/authoring（旧内部路径保留）
│   └── ...                   与 packages/authoring/src 同构的薄中转文件
│   ├── scene.ts              createScene 组合入口，共享模型、地表、保护与原子构件
│   ├── model-checks.ts       挂在 Structure 上的构件记录与最终检查，供内容流水线自动执行
│   ├── kit.ts                放方块动作集
│   ├── traversal.ts          静态可达性/碰撞校验
│   ├── diagnostic-core.ts    统一诊断类型、汇总与校验上下文
│   ├── surface.ts            实际表面查询：地形/水面/可站立面/地面，按 revision 失效
│   ├── protection.ts         保护区与净空契约（有限高度净空、开放天空、允许清单）
│   ├── rules.ts              保护区规则：方块属性 + 归属 + 权限，不止看材料
│   ├── transform.ts          水平 90° 旋转与镜像，方向状态同步变换
│   ├── placement.ts          候选投影与整体提交；placement/operations.ts 展开操作，policy.ts 统一权限审计
│   ├── site.ts               轻量 site/lot/anchor 与入口连接
│   ├── roads.ts              道路：路线规划与铺装分离；cell.y 是路面方块标高 + 通行复核
│   ├── road-profile.ts       有限标高纵断面求解、跨水桥与桥台、实际踏步和桥下净空检查
│   ├── walkway.ts            道路计划到完整步道，构件生成回调；walkway-components.ts 记录几何与检查实际连接
│   ├── canal.ts              水系计划到床岸与压顶，统一潭渠水柱及最终贯通检查
│   ├── grounding.ts          台基/顺坡/架空接地及入口锚点连接，复用统一施工计划
│   ├── water/                分开契约、几何规划、最终模型检查与施工
│   ├── terrain/              分开纯地形场、配方与施工
│   ├── vegetation.ts         分层植被群落：生境权重/斑块/间距/冠幅
│   └── operators.ts          公共检查算子（保护区与支撑）
├── project/                  环境与进程
│   ├── context.ts            显式项目输出范围；CLI 保持当前工作目录默认值
│   ├── config.ts             blockwright.config.json
│   ├── paths.ts              项目根、artifacts/cache/worlds、原子写、manifest
│   ├── deployment-target.ts  部署目标、基线、锁与备份目录
├── content/                  外部建筑内容子系统
│   ├── model.ts              共享生成与目标准备；命令内按生成函数复用，视图状态推导与源模型隔离
│   ├── tiles.ts              可选分片构筑执行器（tileRegions / forEachBuiltTile / buildShardedMeshes）
│   ├── definition.ts         转导 @bewright/authoring/definition（兼容入口）
│   ├── discover.ts           内容根解析 + 清单扫描
│   ├── load.ts               动态 import + 定义校验
│   ├── world-layout.ts       解析地图清单，定位并合成建筑与模板
│   ├── source-bundle.ts      收集建筑、本地模块与模板，生成可移植源码 ZIP
│   ├── check.ts              generateModel / runModelCheck：共享模型阶段与建筑检查的组合
│   ├── generation-cache.ts   独立 Structure 施工阶段的源码指纹与快照缓存
│   └── pipeline.ts           通用 build→mesh→（可选 export）→report 流水线
└── cli/                      命令行
    ├── index.ts              分发与帮助
    ├── args.ts               共享参数解析
    ├── render/render.ts      静态渲染调度与 CPU PNG
    ├── render/prepare.ts     模型选区、场景缓冲与实时快照准备；worker 直接接收解析后的请求
    ├── fixtures/             引擎自带样例（方块画廊）
    └── commands/             init/list/check/build/preview/export/import/deployment(target, deploy, diff)/pack/blocks/registry/clean
```

十个工作区包各自提供公共入口，旧 `bewright/*` 入口继续可用。独立安装 `@bewright/preview` 可计算相机、构建和压缩网格、生成 SVG 及三视图 PNG，只依赖 core 和 blocks。`@bewright/authoring` 保留 `defineBuilding`、`createScene`、施工、地形与检查，不查目录、不写产物；`@bewright/runtime` 转导 core 建模与 `defineBuilding`/参数类型，提供同步 `generateBuilding`、分步 `generateBuildingSteps`、`defineSteppedBuilding`、锚点校验与受限 JSON `parseProgram`，不引入诊断、文件系统或 CLI（M1/M3/M4 本地实现；当前经工作区/本地 tarball 与隔离 BDS 验证，尚未发布）；`@bewright/bedrock` 在包根提供 `startBuild`，调用 runtime 并适配 `@minecraft/server`，按 tick 预算分步生成并写入模型，输出世界坐标锚点、支持取消与有限未加载重试，接受 `parseProgram` 定义并在 `done` 中以 `BuildError('INVALID')` 包装执行期 `ProgramError`（`cause` 保留原错）（M2/M3/M4 本地实现，尚未发布；对消费者只暴露包根入口，内部 `engine.ts` / `createBuild` 不是公共消费入口）；`@bewright/world/java` 只写新 Java 世界，`@bewright/world/bedrock` 用 `@bewright/leveldb` 完成 Bedrock 存档读写，均不调用 sidecar。对外的网络与 Addon 集成在外部 `apps/addon` 与 CLI `connect`/`preview --connect` 层，SDK 包不依赖网络。M5 已于 2026-12-29 在本地交付并通过隔离 BDS `1.26.70.3` 的 `server-net` WebSocket/HTTP 联调（未发布、未线上部署、未验客户端或远端 WSS），证据集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)。最短本地上手见[开始创作](authoring-guide.md)、[CLI 参考](cli.md)与[Agent 连接桥实操](connect.md)。示例见[分步迷宫](../examples/procedural-maze/README.md)。磁盘缓存、Three.js 交互页面和 CPU 截图编排仍由 CLI 管理。详见 [Bedrock 存档层](bedrock-save-layer.md)、[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)、[M2/M3 Bedrock 写入适配器](bedrock-sdk.md)与 [受限建筑程序 ProgramV1](building-program.md)。

## 数据流

```
building.ts (defineBuilding)
      │  build(args) → Structure | Components
      ▼
   Structure ──► sceneMesher ──► build 的磁盘缓存 / preview 的内存网格 ──► raster 或 Three.js
      │
      ├──► exportMcstructure（仅 --export）──► .mcstructure / tile-*.mcstructure + assembly.json
      ├──► @bewright/world/bedrock（writeStructureToWorld / placeStructureInWorld）──► Bedrock 世界
      └──► encodeJavaWorld / exportJavaWorld（@bewright/world/java）──► Anvil 存档
      │
      ▼
   report.json / manifest.json / scenes.json
```

静态预览将无纹理的轴对齐四边形直接交给 `@bewright/raster`。每个面用 13 个 Float32 记录两对角点、带方向的轴、线性 RGB、方块光、天空光和不透明度。只在绘制时计算四个角并拆成两个三角形，避免为每个面常驻六个顶点的重复属性。资源包纹理通过 `fast-png` 解码后在 CPU 上采样；交互预览使用 Three.js，常驻服务 `/screenshot` 同样由进程内 CPU 渲染。单次 `build` 不自动执行世界写入或截图。

```ts
import { rasterize } from '@bewright/raster';
import { encodePng, mesh } from '@bewright/preview';

// world: Structure，bounds: Box。复用已有网格时直接传入 MeshData 数组。
const frame = rasterize([mesh(world, bounds)], {
  bounds, width: 1280, height: 960, view: 'iso', fit: 'geometry', supersample: 2,
});
const png = encodePng(1280, 960, frame.rgb);
```

`rasterize` 接受 `MeshData`、`unpackMeshData` 返回的数组通道或 `QuadWriter.finishMesh()` 生成的 `QuadMesh`，输出从上至下排列的 sRGB 字节。提供 `eye` 和 `target` 时使用垂直视场角 65° 的透视相机，先裁剪近远平面，再按倒数深度插值。正交相机支持按几何或边界取景。半透明三角形在所有区块间按平均深度从远到近混合（使用紧凑 `Float32Array` 缓冲，112 B/三角形），相交面可能出现次序误差。ASCII 文字使用内置点阵字形，其他字符通过 `fontkit` 读取系统字体绘制；找不到字体时显示方框，可用 `BEWRIGHT_FONT` 指定字体文件。支持 `TextureBatch` 纹理（`opaque` / `cutout` / `blend`）。

对于超大型场景，推荐使用 `createRasterSession(options)`（`push(mesh)` / `finish()`）逐区块流式送入并立即释放网格；`fit: 'bounds'` 与透视 `eye` 相机均可直接流式渲染（`fit: 'geometry'` 无 `eye` 时需预先确定相机，会显式报错）。`renderCpuScenes` 对单场景且满足流式条件的静态渲染默认走此路径。

`LightField.computeWindow(world, region, halo = CHUNK)` 提供只读窗口化光照基线，仅对 `region` 水平外扩 `halo`（默认 16 格）内的区块分配 `cost` / `block` / `sky` 网格并跳过 `cellSignatures`；`recomputeSky` 仍对齐全局垂直范围，使核心区内光照与全量 `LightField.compute(world)` 一致。

`BuildingDefinition` 另支持可选的 `buildTile(args, tile)` 与 `tileShard`（16 的正整数倍，默认 64）。通过 [src/content/tiles.ts](../src/content/tiles.ts) 的 `forEachBuiltTile()` 与 `buildShardedMeshes()`，可按水平列分片逐片构筑、原地推导墙连接（无 `world.clone()`）、按需开启窗口光照或保持无光照（此时 `halo = 1`）、分批写盘并立即释放该分片。CLI 的 `build` / `import` 目前仍默认调用 `build`，尚未自动分派 `buildTile`。

`content/model.ts` 负责共享模型阶段：`buildModel` 生成并取出 Structure/Components；`prepareModel` 显式选择 Bedrock 墙状态推导或保留源状态（Java 编码器独立推导目标连接）。它不执行建筑检查、渲染、导出或 I/O。`modelSession` 只在一次命令、固定参数内复用生成函数；预览准备结果按源模型和选区复用，不修改源模型，也不跨热更新缓存建筑函数。

`@bewright/runtime` 提供无宿主的生成路径：`generateBuilding(definition, params = {})` 同步消耗 `generateBuildingSteps`，按现有参数解析执行普通 `build()` 或分步 `buildSteps`，从 `Structure` 或 `Components` 取得合成后的 `Structure`，校验声明 `bounds` 与命名锚点，返回 `{ world, bounds, args, anchors }`（`bounds` 为声明的半开范围，不是实际占用范围；`anchors` 为局部坐标，默认 `{}`）。`defineSteppedBuilding` 合成兼容的同步 `build` 并保留 `buildSteps`；`generateBuildingSteps` 逐步驱动并透传取消 `finally`，普通定义一次完成。`parseProgram(text, limits?)` 严格解析受限 JSON ProgramV1，静态错误直接抛出 `ProgramError`，执行器 `executeProgram` 以白名单指令和资源限制逐步生成定义兼容的模型/锚点；程序限额只约束解析/执行，不代替宿主范围与业务授权。生成完成后的稀疏模型扫描、锚点/范围/高度校验与唯一状态解析仍在单个预算片内同步完成，不按生成步切片。它不执行 `check()`，也不带入文件系统、CLI 或诊断阶段；直接执行可信 JS 或受限程序，均不能抢占或沙箱化。`examples/demo-arch/building.ts` 与分步迷宫 `examples/procedural-maze/building.ts` 均从该公开入口导入，同一份源码供 CLI 和运行时/MC 使用。

`@bewright/bedrock` 的 M2/M3/M4 本地实现面向已验证的小型可信模型：`startBuild(definition, options)` 通过 runtime 的 `generateBuildingSteps` 分步生成（`limits.stepsPerTick` / `progress.generationSteps`），接受 `parseProgram` 产出的程序定义，再将模型写入授权范围并返回世界坐标 `anchors`；程序执行期间抛出的 `ProgramError` 经 `done` 包装为 `BuildError('INVALID')`，原始错误保存在 `cause`；支持取消、写入前状态校验和未加载区块的跨 tick 有限重试。默认预算（4096 格 / 64 调用 / 32 生成步）不代表最优；Bun 侧本地生成计时非 BDS 游戏内计时。M2-M5 验收与写入失败/未加载实测记录见[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)；网络只在外部 Addon 与 CLI 层，SDK 不依赖网络，M5 本地交付尚未发布、线上部署、客户端或远端 WSS 验收。消费者只使用包根 `startBuild`，不要深层引用引擎文件。

模型基准：从仓库根执行 `bun --conditions=bewright-src tools/bench-model.ts examples/demo-arch`，最后一个参数可替换为可信建筑目录。每次单独启动进程，使用默认建筑参数，记录构筑、统计、预览准备的耗时和截至各阶段的进程 RSS 高水位（MiB），以及调色板和区块内容的 SHA-256。高水位包含运行时，不能当作阶段净分配量。基准不生成网格、不写世界。`Components` 追加时直接覆盖，替换时遍历旧层及新层独有的非 VOID 格，避免维护逐格坐标表。装配仍会保留完整模型；`import --layout` 的合成结果也仍是完整 `Structure`。

`content/pipeline.ts` 负责建筑构建与 Bedrock 结构导出。两者各生成一次，经统一模型检查后才发布结构文件；纯结构导出不准备预览视图。预览、导入与 Java 导出分别组合模型阶段，保持各自的检查默认值：普通预览、导入和 Java 导出仍不执行建筑 `check()`。

`packages/preview/src/scene.ts` 是批量构建、静态预览与实时增量预览共同使用的逐区块场景计算入口，统一选区过滤和预览样式解析；光照计算、磁盘缓存、实时失效范围及发布时机仍由各调用方管理。`ChunkMeshes` 保留为现有公共 API。`cli/render/prepare.ts` 负责预览准备，CLI 解析参数并输出结果；实时 worker 接收数据型 `SnapshotRequest` 后直接准备快照，不再重新调用 CLI。

### 在内存中拼装建筑与模板

`@bewright/blocks` 的 `placeStructure` 接受任意 `Structure`，包含建筑生成的模型和 `openMcstructure(bytes).toModel()` 解码的普通模板。`at` 默认对齐旋转后边界的最小角；传 `anchor` 时，模型坐标中的这个点落在 `at`。实例提供点、半开盒的正反映射，方块朝向和坐标一起变换。

```ts
import { readFile } from 'node:fs/promises';
import { placeStructure } from '@bewright/blocks';
import { composeLayout } from '@bewright/core';
import { openMcstructure } from '@bewright/structure';

const template = openMcstructure(await readFile('gate.mcstructure')).toModel();
const part = placeStructure(
  template.structure,
  { min: [0, 0, 0], max: template.size },
  { id: 'gate', at: [120, 65, -30], rotation: 90 },
);
const { world, bounds, ownerAt } = composeLayout([part], { conflict: 'error' });
```

`composeLayout` 跳过 VOID，保留显式空气，返回合成结果和可见方块的实例归属。Bedrock 导入与部署在合成之后推导墙连接。JSON 清单由 `content/world-layout.ts` 解析 `building` 或 `template` 引用；一次合成中重复引用同一模板路径时，只读取和解码一次。

## 生成、检查与诊断

`content/check.ts` 将共享模型阶段与建筑检查组合起来，`bewright check` 与 `bewright build` 都走它：

```
definition.build(args)
      ▼
generateModel()  ── applyBedrockWallConnections → inspect → SurfaceQuery → 标准模型诊断
      ▼
runModelCheck()  ── 场景注册的构件检查 + 建筑 check()（兼容 throw / 返回诊断）
      ▼
ModelCheckSummary { status, executed, severity, counts, diagnostics }
```

- `status` 有四种：`passed` / `failed` / `none`（没有场景注册检查或建筑 check）/ `not-run`（显式跳过）。**`not-run` 与 `none` 都不算通过**，`bewright check` 会明确打印，退出码不把"未执行"当成 0。
- 构建报告里 `meshMs` 是整个视图阶段；诊断保留三个来源：`modelDiagnostics`（模型不变量）、`buildingDiagnostics`（建筑检查）、`previewDiagnostics`（洋红占位几何等预览问题）、`diagnosticsUnified`（统一格式的合并结果）。**预览网格诊断不能替代模型诊断，反之亦然。**
- 统一诊断的强制字段是规则编号 + 严重度 + 对象归属 + 坐标或区域 + 原因；判不了的检查保留 `severity: 'unknown'` 与 `conclusive: false`，它表示无法判定，不能作为通过；CLI 按诊断计数阻止检查通过。
- 兼容：`check({ world, diagnostics, ... })` 的旧签名继续可用，`diagnostics` 仍是旧的预览网格诊断形状（由统一诊断映射而来）；新增的 `bounds` / `surfaces` / `protection` / `collect` 都是可选的。

## 模型指纹与重构验证

模型指纹有两种口径，用途不同：

| 口径 | 包含 | 用途 |
|---|---|---|
| 内容 | 每个占用格排序后的 `x,y,z=方块\|状态` | 最终方块名称与状态是否相同；需区分显式空气和 VOID |
| 原始字节 | 调色板序列（含状态字段顺序）+ 排序后的区块键 + 格字节 | 逐字节一致；调色板分配或状态字段顺序改变时可能不同 |

纯重构可能改变调色板分配顺序。逐格比较方块名称、状态、显式空气和 VOID，可以判断最终模型是否一致。

`cache/meshes/<id>/` 是**读写缓存**，不是单向输出：网格按「世界内容 + 区域 + 配色 + 是否光照 + 缓存版本」的内容指纹寻址，指纹相同就直接复用磁盘上的打包文件，既不重新网格化也不重写。因此只差机位的多个视图（全模型共用同一批缓冲）只网格化一次，模型未变的后续 `bewright build` 可复用网格，但仍会生成模型并验证缓存。冷构建时每满 16 个区块即分批调用 `writePackedMeshes()` 落盘并清空缓冲，同时在索引 `parts[key].bounds` 中记录逐区块几何 AABB。报告里 `meshMs` 是整个视图阶段，`meshOnlyMs` 与 `cacheMs` 才是网格与缓存 I/O 的分项——排查构建变慢时看后两项。

局部修改时，索引还保存上次模型的逐区块语义指纹和每个网格文件的来源。构建比较变化区块，复用未受几何及光照影响的旧文件。`light.bin` 保存方块光、天空光和逐格光照签名，使用模型指纹及校验和验证；命中后 `LightField.applyWorld()` 修复变化区块的方块光，不透明度变化时只重算相邻两圈区块列的天空光。区块拓扑变化、缓存损坏或版本不兼容时回退到完整光照计算。报告中的 `lightSource` 区分 `computed`、`restored` 和 `unused`，`lightCacheMs` 记录光照快照写入耗时。

冷构建时，网格器直接访问目标区块，并在同一模型的区块间共享调色板颜色、透明度与不依赖邻居的几何；楼梯和栅栏仍按邻居逐格生成。天空光直射列在同一区块内直接读取光照成本数组，减少逐格区块定位。两处都只改变计算路径，打包网格与光照结果应和完整旧路径一致。

区块文件是**压缩打包**的（`packages/preview/src/mesh-buffers.ts`）：颜色与透明度存成每区块的小表加逐顶点索引，方块光与天空光各 4 bit 合成一个字节，顶点坐标按区块原点存成定标 int16。每一步在打包时都校验可精确还原，不能精确的通道自动退回原始 float32（例如玻璃的 0.04 内缩不是二进制小数），所以解码永远与网格器输出逐位一致。读取端只有两处实现：`unpackMeshData`（Node）与 `meshChunkDecoderSource()`（注入两个预览页面），并由测试逐值比对两者。

日常流程只做生成、网格化、构件与建筑检查及报告产物，**不产出结构文件、不做任何回读验证**；结构文件用 `--export` 显式索取。世界写入的校验只在导入已有 Bedrock 存档时默认执行，其余写入后直接进游戏验收（见 [CLI 参考](cli.md) 的 import 一节）。

## 建筑与工具的边界

- 工具**不静态 import** 任何建筑；`buildings/` 只作为默认内容路径或说明文字出现。
- 建筑通过 `bewright` 包的公开导出调用 API。CLI 也能加载未单独安装工具包的外部建筑。
- 内容根可指向工作区外的目录，CLI 也可直接接收建筑目录或 manifest。发现、加载和校验均在运行时完成。
- 仓库配置只额外注册 `examples/`，便于从仓库根运行文档命令。引擎测试使用仓库示例与独立夹具。

详见[建筑内容契约](buildings.md)。

## authoring 内部边界

建筑继续从 `bewright` / `bewright/authoring` 使用公共 API。实现位于 `@bewright/authoring`（`packages/authoring/src/`），`src/authoring/` 只保留同构的转导文件；`defineBuilding` 等定义契约也与建筑创作同包。旧的 `fields.ts`、`waters.ts`、`diagnostics.ts`、`reachability.ts`、`roof.ts`、`staircase.ts` 兼容文件与 `blockwright` 旧包名别名已删除，公共符号从各自阶段模块导出。内部按阶段定位实现：

推荐通过 `createScene` 组织新内容。`scene.ts` 只组合下表中的既有规划、施工与检查能力，不依赖内容发现、CLI、网格或世界写入。任意造型通过同一个 `BlockKit` 写入施工记录；`StructureKit` 用相同动作直接生成独立构件。材料回调只在规划时执行，提交应用已验证操作。构件返回的计划供后续几何引用，最终检查读取实际 `Structure`。

`model-checks.ts` 保存对象归属、解析后的状态和语义检查。后续显式场景操作接管被修改的格，仍保留道路通行、水体连续等语义检查；绕过场景直接修改造成的差异报告对象和坐标。返回原来的 `scene.world` 才保留这些检查，复制或合并体素不会自动转移检查记录。

| 职责 | 实现 | 依赖约束 |
|---|---|---|
| 带种子采样、场组合、权重选择和统计 | `terrain/fields.ts` | 纯计算，不加载施工、放置或碰撞检查 |
| 地形骨架、山体横断面与整地配方 | `terrain/recipe.ts` | 只依赖纯地形场，输出高度与统计接口 |
| 地形材料解析、挖填记录与提交 | `terrain/build.ts` | 复用 `construction.ts`，材料回调仍只在规划阶段执行 |
| 水段、列、端口与规则声明 | `water/contracts.ts` | 公共数据契约，供各阶段共享 |
| 水体几何与端口连接规划 | `water/plan.ts` | 不加载施工；表面查询仅为调用方提供的输入 |
| 容水边界、连续性与出入口复查 | `water/check.ts` | 读取最终模型与碰撞几何，不加载施工 |
| 河床、岸线、水体记录与提交 | `water/build.ts` | 复用施工计划，保持先床岸、后水体的写入顺序 |
| 对象归属、覆盖权限与保护区审计 | `placement/policy.ts` | `construction.ts` 与放置规划共用；不依赖地表投影或变换 |
| 候选变换与显式空气展开 | `placement/operations.ts` | 输出写入与挖除计划，由 `placement.ts` 做地形投影与提交 |

`Structure` 仍是唯一体素权威；拆分不建立新的世界容器、事务或缓存。内部实现直接从各阶段模块导入，不再经过已删除的兼容入口，也不反向导入根包。`tests/engine/authoring-boundaries.test.ts` 检查这些运行时依赖方向，并确认旧 `src/authoring/` 路径只是包导出；行为兼容还需检查最终逐格名称、状态、显式空气与写入顺序。

## 运行方式（为什么先编译）

`bun run build`（入口 `tools/build.ts`）用 TypeScript 编译工作区源码，输出到根 `dist/` 和各包 `dist/`，并复制方块注册表 JSON。日常开发与 CLI 优先用 Bun 运行，编译产物同时兼容 Node.js 23.6+：

```
bun dist/cli/index.js <command>
# 或在 Node.js 环境中：
node dist/cli/index.js <command>
```

编译入口避免 CLI 运行时依赖 `tsx` / esbuild 的子进程与管道。安装后的 `bewright` 直接使用 `dist/cli/index.js`。

仓库内使用 `file:` 依赖，其他本地项目仍可用 `file:../BEWright` 安装兼容包。`bun run pack:packages [DESTINATION]` 构建待发布的根包和十个库的 tarball，默认写入 `artifacts/packages/`。这些包用版本号声明相互依赖；发布前试装时，用测试项目的 `overrides` 将所需的 `@bewright/*` 依赖指向对应的本地 tarball。各工作区包不得反向导入根包 `bewright`。

`dist/cli/index.js` 和实时预览 worker 在 Node 下启动时注册 `resolve-hooks.ts`。相对的 `.js` / `.mjs` 解析失败后改试 `.ts` / `.mts`。外置建筑找不到 `bewright` 或其工作区库时，回退到启动当前 CLI 的安装。

`package.json` 用条件导出把类型与运行时分流：

```json
".": { "bewright-src": "./src/index.ts", "types": "./dist/index.d.ts", "import": "./dist/index.js" }
```

`bun run test` 带 `--conditions=bewright-src`，让测试与建筑都走 `src/` 及工作区包源码，避免 src/dist 双实例导致 `instanceof` 失效。`bun run typecheck` 使用 `bun check --no-script`。锁文件统一为 `bun.lock`。

## Bedrock 存档层

Bedrock 存档读写已全部迁入纯 TypeScript：`@bewright/leveldb`（LevelDB 快照、WAL/清单/SSTable、受检追加写入）和 `@bewright/world/bedrock`（子区块与群系高度图编解码、直接模型写入、原始 `.mcstructure` 对齐/非对齐放置、回读与区域检查、副本局部编辑、保留诊断、新世界创建）。旧 `tools/blockwright-world` Rust 源码、`cache/sidecar/` 二进制、`bewright sidecar` 命令和 `BLOCKWRIGHT_BIN_DIR` 依赖已移除；无需 Cargo 或平台二进制即可完成开发和 CI。细节、能力边界与性能对比见 [Bedrock 存档层](bedrock-save-layer.md)。

写入更新涉及的 subchunk、高度图（随 biome 记录）、`FinalizedState`、`Version` 以及必要的方块实体记录；显式空气清除目标格，未设置 VOID 保持原方块/副层。写入前可按 `expectedFile` 复验旧状态并拒绝覆盖方块实体/副层；写入后可重新打开数据库逐格回读验证。

单建筑 Bedrock 导入会在创建存档前完成模型生成、墙状态推导、放置锚点和区域内方块状态校验。单建筑 Bedrock dry-run 只解析目标及批次，`--file` 放置先检查文件及锚点。初始化或写入阶段失败可能留下部分存档。

清单导入由 `cli/commands/import-layout.ts` 调度。各实例经坐标与方向状态变换后按清单顺序写入同一个 `Structure`。一次性导入不记录增量网格版本，并按区块复用坐标查找，避免每格构造键字符串。Bedrock 在组合结果上推导墙连接，再向 TypeScript 存档层提交方块记录，跳过没有写入格的区块；已有世界写入前备份一次，写入器在读取待合并区块时同时统计覆盖情况，并在需要时重新打开数据库回读校验，另对比 `level.dat` 哈希与玩家记录；`--dry-run` 走独立的只读分析通道，不写入。新世界在临时目录写完后发布。Java 将组合模型交给 `@bewright/world/java` 的 TypeScript Anvil 导出器，目标必须是新目录。清单 dry-run 会生成组合模型并校验目标方块。 [命令与覆盖规则](cli.md#用清单导入多个建筑)

源码打包沿用清单导入的建筑定位规则。打包器读取 manifest 和源码，递归解析入口的本地 ESM 引用，保留工作区相对目录结构，并为包根清单生成新的建筑路径。这个流程无需执行建筑入口或生成体素模型。[源码打包](cli.md#bewright-pack---layout-file)

## 项目与公共入口

`runBuild(loaded, { project: createProjectContext(root) })` 可显式选择产物与网格缓存的项目根；路径必须留在该根内，scenes/manifest 的相对路径也使用同一根。`fileRecord`、`manifest` 和 `describeBuilding` 支持对应上下文，manifest 的工具版本来自 BEWright 自身包。旧 `PROJECT_ROOT`/`ARTIFACT_ROOT`/`CACHE_ROOT`/`WORLD_ROOT` 和不传上下文的调用保持默认行为。

CLI 以当前工作目录作为工作区，用于发现内容、配置和写入产物。工具自己的运行时及浏览器依赖从工具安装目录解析。生成阶段缓存写入工作区，可读取工作区外的源文件作为指纹输入。程序化传入的 `ProjectContext` 用于指定构建输出，CLI 的其他工作区设置仍由进程当前目录决定。

## 产物与缓存边界

| 路径 | 内容 | 可重建 |
|---|---|---|
| 建筑的 `output/`（配置 `outputRoot` 时为其下的分类目录） | PNG、结构或本地世界。报告通过 `--report` 按需生成 | 截图、结构和报告可重建 |
| `artifacts/` | 历史交付和显式指定的输出 | 视文件内容而定 |
| `cache/meshes/<id>/` | 每区块一个压缩打包二进制 + `index.json` 索引 | 是 |
| `cache/generation/` | 建筑显式接入的生成阶段快照 | 是 |
| `worlds/` | 本地清单存档、隔离测试世界及备份 | 依据源码、清单及存档游玩记录判断 |
| `packages/blocks/src/generated/` | 随源码交付的注册表（构建时复制到 `packages/blocks/dist/generated/`） | `bewright registry generate` |

## 检查与目标边界

- `build` 默认执行标准模型诊断、场景注册的构件检查与建筑 `check()`；`check` 是只生成与检查的入口。命令退出码、跳过检查及结构格式选项见 [CLI](cli.md)。公共检查算子在最终 `Structure` 上检查保护区、支撑、通行与水段契约，建筑特有规则留在建筑中。
- 预览形状的盒体由 `shapes.ts` 定义；方块到模型的映射结合自动满方块判定、状态族规则与手写条目。覆盖情况用 `blocks --building <id> --report` 查询，不在文档固定数量。
- Bedrock 墙状态由 `blocks/connections.ts` 在导出或写入前按邻居推导，仅相对两向连接的直段降低柱头。Java 编码器独立推导连接；当前墙的 `up` 按连接方向数量判断，详见 [Java 语义边界](java-world-export.md#语义边界)，不能假定两版规则完全相同。
- 写入报告的 `placedBlocks` 是实际写入格数（含显式空气），`regionCells` 是包围盒体积。独立回读用于专项诊断：`registry verify` 检查编码器；已注册目标用 `diff` 比较、`export region` 导出区域，其他逐格定位可直接调用世界回读 API 或 `world inspect` / `export region`。追加已有 Bedrock 存档时按导入默认回读；其他日常交付默认不回读。
- 模型检查、截图、编码与写入均不能替代客户端加载和玩家通行；按 [游戏验收](game-acceptance.md) 保存本次世界的证据。

## 测试布局

```
tests/engine/      引擎测试（IR、注册表、网格、相机、导出、LevelDB、Bedrock 存档层、Java 转换、traversal）
tests/fixtures/  独立测试夹具
```

`bun run test` 运行引擎测试，`bun run check` 先做类型检查再运行引擎测试。

### 群落施工边界

`vegetation.ts` 在统一施工的稀疏视图上规划树木、灌木和地被。物种生成器返回局部 `Structure` 构件，整株检查根部、连通性、实际占格、保护区和生境掩码后记录；后续层可读先前计划的树冠，最终一次提交。生成失败不留下部分植被。`woodland.ts` 仅组合默认构件、最终地表、生境与斑块场，不维护第二份世界；自定义物种仍可注入生成器。

### 水体网格

水体网格按相邻几何剔除内部面，包括跨 Chunk 邻接；不同水位保留未被完全覆盖的侧面，region 剖面显露裁切面。此优化不改变方块或流体状态。网格缓存版本已更新，旧缓存自动失效。透明材质保持双面显示，不能用全局单面渲染替代内部面剔除。
