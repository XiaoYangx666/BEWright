# 开始创作（`createScene` 速查）

推荐从 `createScene` 开始：它把几何生成、地表查询、保护区和自动构件检查统一到同一个 `Structure`。
常量材料直接传方块名或完整状态，需要变化时才写回调。详细底层 API 见 [公共创作能力](authoring.md)，清单与视图字段见 [建筑内容契约](buildings.md)。

## 1. 最短工作闭环

```powershell
# 1) 批量核对拟用方块支持（registry / preview / collision / bedrock / java）
node dist/cli/index.js blocks --names stone_bricks,calcite,spruce_log,glass,lantern --compact

# 2) 创建初始建筑（默认生成 buildings/<id>/building.mts 与清单）
node dist/cli/index.js init my-pavilion

# 3) 生成并执行构件 + 建筑检查
node dist/cli/index.js build my-pavilion

# 4) 渲染全部声明视角（未装 Chrome 时自动回退到 Playwright Chromium）
node dist/cli/index.js preview my-pavilion --all-views
```

## 2. 最小完整示例

```ts
import { createScene, defineBuilding, minecraftBlock, type Box } from 'bewright';

const bounds: Box = { min: [0, 0, 0], max: [20, 16, 20] };

export default defineBuilding({
  id: 'my-pavilion',
  name: '我的亭子',
  bounds,
  spawn: [10, 3, 17],
  params: { rise: { type: 'int', default: 4, min: 1, max: 6 } },
  views: [
    { name: 'exterior', view: 'iso' },
    { name: 'section', region: { min: [0, 0, 0], max: [20, 16, 10] }, view: 'iso' },
  ],
  editions: ['bedrock', 'java'],
  build: ({ rise }) => {
    const scene = createScene({ bounds, seed: 12 });
    scene.terrain('ground', { base: 2 }, {
      materials: { rock: 'stone', soil: 'dirt', surface: 'grass_block' },
    });
    scene.draw('frame', (kit) => {
      kit.fill({ min: [4, 3, 4], max: [16, 4, 16] }, 'spruce_planks');
      for (const x of [4, 15])
        for (const z of [4, 15])
          kit.fill({ min: [x, 4, z], max: [x + 1, 8, z + 1] }, minecraftBlock('spruce_log', { pillar_axis: 'y' }));
    });
    scene.gableRoof(
      'roof',
      {
        x0: 3, x1: 16, z0: 3, z1: 16, eaveY: 8, ridgeAxis: 'x', thickness: 2,
        profile: (distance, span) => Math.round((distance * Number(rise)) / span),
      },
      { tile: 'deepslate_tiles', stairs: 'deepslate_tile_stairs', slab: 'deepslate_tile_slab' },
      { overlap: 'replace' },
    );
    scene.treePreset('pine', {
      kind: 'pine', origin: [17, 3, 17], height: 6, trunk: 'spruce_log', leaf: 'spruce_leaves', seed: 7,
    });
    return scene.world;
  },
});
```

直接返回 `scene.world` 即可，`bewright build`、`check`、`preview --check` 会自动执行场景注册的构件检查与 `scene.verify` 断言（复制或合并体素不会转移检查记录）。

## 3. 场景入口速查

| 需求 | 入口 | 自动复查内容 |
| --- | --- | --- |
| 房间/墙窗与自定义主体 | `scene.room(id, spec)` · `scene.draw(id, kit => …)` | 已解析方块状态、范围、覆盖与保护区 |
| 屋面（双坡/四坡/浅坡） | `scene.gableRoof` · `scene.hipRoof` · `scene.alternatingGable` · `scene.roof` | 屋面格邻接支撑 |
| 树木 | `scene.tree` · `scene.treePreset(id, { kind, origin, height, trunk, leaf, seed })` | 树冠连通与最终枝叶完整性 |
| 栏杆 / 花草 | `scene.railing` · `scene.plants` | 施工状态、土壤与净空 |
| 地形 / 接地 | `scene.terrain` · `scene.grounding` | 地坪、基础、预算与架空净空 |
| 道路 / 完整桥与步道 | `scene.road` · `scene.walkway` | 路面通行、坡度、柱脚与桥下净空 |
| 水系 / 水渠 / 溪谷跌水 | `scene.water` · `scene.canal` · `scene.valleyStream` | 容水边界、水段连接与桥下净空 |
| 植物群落 | `scene.vegetation` · `scene.woodland` | 占格、根部支撑与连通性 |
| 旋转放置预制件 | `scene.place` | 方向状态变换、保护区与范围 |
| 额外断言 / 保护区 | `scene.verify(id, world => diagnostics)` · `scene.protect(zone)` | 随 `build` / `check` 自动执行 |

## 4. 坐标、状态与常见坑

| 项目 | 约定 / 注意事项 |
| --- | --- |
| `Box` / `bounds` / `kit.fill(box)` | **半开区间** `[min, max)`，`max` 不包含 |
| `RectXZ`（屋顶 `x0/x1/z0/z1`、六参数 `fill`） | **闭区间** `[x0, x1]`，两端都包含 |
| `where(x, z)` | 统一返回 `true` 才允许生成 |
| `overlap` | 默认可替换自然地形；覆盖其他人工构件需传 `{ overlap: 'replace' }` 或谓词函数 |
| `weirdo_direction`（楼梯高侧） | `0 = +X`，`1 = -X`，`2 = +Z`，`3 = -Z` |
| `pillar_axis`（原木轴向） | `'x' \| 'y' \| 'z'` |
| 上半砖 | `minecraftBlock('deepslate_tile_slab', { 'minecraft:vertical_half': 'top' })` |
| `lantern` 支撑检查 | `hanging: true` 需正上方有实方块，`hanging: false` 需正下方有支撑 |
| `alternatingGable` 坡度 | 专为 `0.5` 半格缓坡设计（`profile: d => d * 0.5`）；更陡坡度请用 `scene.gableRoof(..., { thickness: 2 })` |
| 基岩 1.21.60 常见差异 | 橡木门为 `wooden_door`（非 `oak_door`）；`glass_pane`、`*_stained_glass_pane`、`*_door` 与 `*_trapdoor` 均已支持预览与碰撞 |
| 避免自覆盖告警 | 同一 `scene.draw` 内留门窗洞直接跳过写入，少用“先填满再 `carve`” |

## 5. 组合与自定义要点

- **共享计划**：`bridge = scene.walkway(...)` 的 `bridge.road` 可直接传给 `scene.canal` 的 `crossings` 或 `scene.woodland` 的 `roads`；`scene.surfaces` 始终查询当前真实模型。
- **自定义几何**：`scene.walkway` 的 `builders`（`deck/beams/support/railing/details`）、屋顶的 `heightAt/surface/decorate`、树的 `branches/contains` 均支持局部替换。
- **原子性**：材料与造型回调只在规划阶段同步执行；非法状态、越界或保护区冲突会抛 `DiagnosticError`，目标 `Structure` 不留半成品。
