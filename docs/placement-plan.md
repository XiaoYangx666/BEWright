# 放置计划导出

`compilePlacementPlan(world, region)` 从 `bewright/core` 和根入口 `bewright` 公开导出，把 `Structure` 在 `region` 内的最终体素编译器无语义损失地导出为带版本的 JSON 放置计划。计划类型在 `bewright/core` 中名为 `PlacementPlan`，根入口为了保留原有 authoring `PlacementPlan`，以 `BlockPlacementPlan` 导出同一个类型。

```ts
import { block, compilePlacementPlan, Structure } from 'bewright/core';

const world = new Structure();
world.fill({ min: [0, 0, 0], max: [2, 1, 2] }, block('stone'));
const plan = compilePlacementPlan(world, { min: [0, 0, 0], max: [2, 1, 2] });
// { version: 1, size: [2, 1, 2], palette: [{ name: 'minecraft:stone', states: {} }], fills: [[0, 0, 0, 2, 1, 2, 0]] }
```

契约固定为 `version: 1`：

- `size`: `[x, y, z]`，即 `region` 的尺寸。
- `palette`: `{ name, states }[]`，只包含区域内实际出现的状态；按方块名和状态排序。
- `fills`: `[x0, y0, z0, x1, y1, z1, paletteIndex][]`，坐标相对 `region.min`，从 0 开始，长方体为半开区间且互不重叠，按状态合并为尽可能大的长方体。
- 未写入位置（`VOID`，即 `Structure` 中 `null`）不产生填充；显式 `minecraft:air` 保留为普通调色板项和填充，用于清除已有方块。
- `region` 必须是非空整数半开范围，规则与 `Structure.fill()` 一致。与 `.mcstructure` 导出一样，单次计划体积上限为 2,000,000 格；超出时抛出错误，调用方应把区域拆成多个分片分别编译。计划只读，不修改 `world`。

`region` 的世界坐标由调用方结合 `region.min` 与游戏内落点换算；计划本身不包含原点、维度或实体数据。

在线传输的版本化 `BuildPlan` 直接复用本放置计划作为每个批次的数据载荷（额外带任务 ID、批次区域、摘要与验证/策略元数据），见 [BuildPlan 与在线施工计划](build-plan.md)。
