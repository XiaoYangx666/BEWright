# 建筑公共创作能力（`authoring` API 参考）

`src/authoring/` 提供通用几何、地形、水系、道路、植被与校验原语；日常创作优先使用 [`createScene`](authoring-guide.md)。
原则：**通用机制进框架，调色板与风格留在建筑里**。内部模块依赖边界见 [架构](architecture.md#authoring-内部边界)。

## 入口速查

| 领域 | 常用导出 |
| --- | --- |
| 场景与放方块 | `createScene` · `StructureKit`（`put/air/fill/ring/carve/line/slab/stair/log/leaf/lantern/finishWalls`） |
| 屋面 | `gableRoof` · `profileHipRoof` · `alternatingGable` · `roofSurface` · `ridgeLines` · `eaveLines` · `hipRoof` · `hexRoof` · `eaveSoffit` · `finial` |
| 栏杆 / 树 / 植物 | `railing` · `rectanglePath` · `planRailing` · `treePreset` · `tree` · `branch` · `leafCluster` · `scatterPlants` |
| 地形与植被群落 | `terrainSkeleton` · `terrainRecipe` · `gradeTerrain` · `buildTerrain` · `fbmNoise` · `fbmNoise3D` · `weightedPick` · `selectSurfaceMaterial` · `growVegetation` · `growWoodland` · `plantGenerator` |
| 道路、步道与接地 | `planRoad` · `paveRoad` · `roadPassability` · `planRoadProfile` · `buildRoadProfile` · `checkRoadProfile` · `planWalkway` · `buildWalkway` · `checkWalkway` · `planGrounding` · `buildGrounding` · `checkGrounding` |
| 水系与组合配方 | `planWaterSystem` · `buildWaterSystem` · `checkWaterSystem` · `planFinishedCanal` · `buildFinishedCanal` · `checkFinishedCanal` · `planValleyStream` · `buildValleyStream` · `checkValleyStream` |
| 空间、变换与施工 | `SurfaceQuery` · `ProtectionRegistry` · `planPlacement` · `placeObject` · `planConstruction` · `commitConstruction` · `transform` · `transformState` · `site` |
| 校验与诊断 | `DiagnosticSink` · `DiagnosticError` · `formatDiagnostic` · `checkTraversal` · `walkableCells` · `standardIssues` · `checkSupport` · `checkRoute` · `auditProtection` · `checkWater` · `floatingRoofTiles` |
| 工具与缓存 | `resolveMaterial` · `coordinateRandom` · `voxelPath` · `distanceToPolyline` · `cachedStructureStage` |

## 诊断、表面与保护区

- **统一诊断（`diagnostics.ts`）**：每条诊断包含规则编号、严重度（`error | warning | unknown | info`）、对象归属、坐标/区域和原因。`unknown` 表示无法判定，视为阻断；旧 `check()` 的 `throw` 或返回数组均自动归一，附带结构化诊断可抛 `DiagnosticError`。
- **表面查询（`surface.ts`）**：`SurfaceQuery` 直接读取 `Structure`（按 `revision` 自动失效）：
  - `terrain(x, z)`：自然地面（排除水、植被与人工构筑）
  - `water(x, z)`：最高水面格
  - `standable(x, z)`：可站立碰撞顶面（含桥面、楼梯、半砖）
  - `groundY(x, z)`：`terrain` 与 `water` 较高者；`standableBelow(x, z, ceiling)` 用于桥下寻地。
- **保护区（`protection.ts`、`rules.ts`）**：`ProtectionRegistry` 声明净空（`clearance`）、开放天空（`openSky`）与空白区（`addVoid`）。提交前 `check()` 与最终 `audit()` 共用同一判定逻辑；`rules.ts` 提供 `blockPattern`、`notPattern`、`names`、`suffix`、`isConstructedName`。

## 地形感知放置与统一施工

- **放置（`placement.ts`）**：`planPlacement` 为纯函数校验（支持 `maxSlope`、`maxFoundation`、`maxCut`、保护区与 `overlapAllowed`），`commitPlacement` 只应用已校验增量并校验 `targetIdentity` 与 `baseRevision`；`placeObject` 一步完成规划与提交。
- **统一施工（`construction.ts`）**：`planConstruction(world, { id, object, protection, excavationAuthorized, build })` 在规划阶段执行全部材料与造型回调，失败时目标模型零修改；`commitConstruction` 仅提交已解析写入与挖除（挖除写入显式 `AIR`）。
  - 合并规则：同格同态幂等；层替换计 `replaced`；先填后挖挖除优先；先挖后填写入优先；水体覆盖河床报 `construction.bed-flooded`（error）；岸线写在水格上水优先。

## 变换与场地

- **变换（`transform.ts`）**：`transform(rotation, mirror)` 支持水平 90°/180°/270° 与 `'x' | 'z'` 镜像；`transformState` 同步映射 `weirdo_direction`、`facing_direction`、`pillar_axis`、`minecraft:cardinal_direction` 等方向状态，无法安全变换的状态会进入 `untransformed` 并拒绝放置。`inverseTransform` 为精确逆。
- **场地（`site.ts`）**：`site({ id, bounds, origin, lots })` 管理地块局部↔世界坐标转换（`localToWorld`、`worldToLocal`、`boundsToWorld`）及入口锚点（区分声明朝向 `facing` 与变换后 `worldFacing`）。

## 屋面、栏杆、树与地表植物

- **屋面（`roof-surface.ts`、`roof.ts`）**：
  - `gableRoof` / `profileHipRoof` / `roofSurface` 接收闭区间 `RectXZ`、`eaveY`、`profile`、`thickness`（默认 1，密闭屋顶建议 `2`）与可选 `offsetAt` / `decorate`。
  - `halfGrid: true` 启用半格步进，`alternatingGable` 组合了浅坡屋面与瓦阶交替配方（适配 `d => d * 0.5`）。
  - `ridgeLines(plan)` / `eaveLines(plan)` 输出有序脊线与檐口闭环；`hipRoof`、`hexRoof`、`eaveSoffit`、`finial` 提供中式屋顶预制件。
- **栏杆（`railing.ts`）**：`railing(kit, { path, closed, postEvery, gaps }, style)` 沿 XZ 轴向折线布置立柱与栏板，支持 `omit(cell)` 与 `style.place`。
- **树（`tree.ts`）**：`tree(kit, { origin, branches, crowns, collision })` 独立生成并按 `skip | error | replace` 合并，返回 `conflicts` 与 `floating`；常用形态可用 `treePreset(kit, { kind: 'pine' | 'broadleaf', origin, height, trunk, leaf, seed })`。
- **地表散布（`plants.ts`）**：`scatterPlants(kit, { x0, x1, z0, z1, surfaceY, coverage, seed, minSpacing, where, plants })` 按确定性随机与间距放置单格/多格植物，返回 `{ placed, skipped: { noSoil, noHeadroom } }`。

## 道路、完整步道与建筑接地

- **基础道路（`roads.ts`）**：`planRoad` + `paveRoad` + `roadPassability`。`RoadCell.y` 为**路面方块自身标高**；无解（`feasible: false`）时拒绝铺装。
- **自动纵断面与跨水桥（`road-profile.ts`）**：`planRoadProfile` 仅固定首尾 Y，动态规划求解平滑纵断面、端点平台、转角等高与跨水桥（`bridge: { maxSpan, waterClearance }`）；`checkRoadProfile` 复核实际踏步（≤0.6）、支撑与桥下净空。
- **完整步道（`walkway.ts`）**：`planWalkway` / `buildWalkway` / `checkWalkway` 从同一条道路推导路面、边梁、支柱、栏杆与灯具；`builders` 支持逐项替换 `deck / beams / support / railing / details`，自定义 `support` 可返回 `{ footings: Vec3[] }` 指定偏移柱脚。
- **建筑接地（`grounding.ts`）**：`planGrounding` / `buildGrounding` / `checkGrounding` 支持 `plinth`（实心台基）、`terrace`（顺坡整平）与 `stilts`（支点架空）；`groundingFromLot` 与 `entranceApproach` 对接场地地块。

## 地形场、水系与植被群落

- **地形场与山体（`fields.ts`、`terrain/`）**：`fbmNoise` / `fbmNoise3D`（三维杂色用于崖壁，避免竖直条纹）、`weightedPick`、`terrainSkeleton`、`terrainRecipe`（平顶→肩部→陡壁→坡脚，支持 `PlateauSpec.cliff` 断崖）、`gradeTerrain` 与 `buildTerrain`。框架不内置生物群系或固定色板。
- **水系与护岸（`waters.ts`、`water/`、`canal.ts`、`recipes.ts`）**：
  - `planWaterSystem` 用 `reach / drop / pool / wall-sheet` 建模，`buildWaterSystem` 先开挖与建床岸再放源水方块（`liquid_depth: 0`）；`checkWaterSystem` 复核床底、四壁封闭（非完整方块不视作阻水）、水位与跌水落点。
  - `planFinishedCanal` 补齐护岸、压顶、`crossings`（桥下净空）与 `requiredConnections`。
  - `planValleyStream` / `buildValleyStream` / `checkValleyStream` 提供山脊—溪流—跌水—深潭的原子组合配方。
- **植被群落（`vegetation.ts`、`woodland.ts`）**：`growVegetation` 按乔木/灌木/地被分层生成并按生境权重与树冠遮阴筛选；低代码入口 `growWoodland(world, { id, bounds, seed, baseY, density, roads, clearings })` 自动避让道路、水体与建筑净空，`checkVegetation` 复查根部与枝叶完整性。

## 通行、检查算子与阶段缓存

- **双跑楼梯（`staircase.ts`）**：`buildSwitchbackStair(spec)` 返回 `{ structure, contract }`，净空交由通行检查验收。
- **通行与碰撞（`traversal.ts`、`reachability.ts`）**：`collisionBoxes` 对未确认方块返回 `unknown`（绝不默认实心）；`checkTraversal` 按宽 0.6、高 1.8、跳 1 格验证路线可达；`standardIssues` 汇总越界、占位几何、灯笼支撑与体量下限；`floatingRoofTiles` 检查悬空屋面格。
- **公共检查算子（`operators.ts`）**：`checkSupport`（`ground | anchored | self-connected | declared-floating`）、`checkRoute`、`auditProtection`、`checkWater`。
- **阶段缓存（`content/generation-cache.ts`）**：`cachedStructureStage({ key, sources, inputs, build })` 可缓存独立确定性施工阶段（如基础地形），源码或参数变化时自动失效。
- **结构与调用示例**：见 `tests/engine/authoring-components.test.ts`、`tests/engine/authoring-scene.test.ts` 与 `tests/engine/walkway-customization.test.ts`。
