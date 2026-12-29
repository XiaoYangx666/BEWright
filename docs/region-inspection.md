# 已有世界区域只读检查

`bewright world inspect` 只读打开已有 Bedrock 存档（LevelDB），提取一个区域的主层方块，加 `--output DIR` 可生成俯视预览和特殊数据标记。它复用纯 TypeScript 的 `@bewright/leveldb` 与 `@bewright/world/bedrock` 只读路径，不修改世界，也不代替 `.mcstructure` 无损导出。

```sh
bewright world inspect --source /path/to/world --min 436,-4,436 --max 452,20,452 --output artifacts/spawn
# 可选：--dimension 0|1|2（默认 0 主世界），--views [--cut-y Y --section-z Z]，--json 打印报告
```

- `--min X,Y,Z` 与 `--max X,Y,Z` 是**世界坐标半开区间** `[min, max)`；报告中的 `bounds.size` 为三轴长度。主世界 Y 范围为 `-64..319`，下界 `0..127`，末地 `0..255`。
- 单次区域体积上限 `2,000,000` 格；更大范围请分区检查。
- `--output DIR` 必须位于世界目录之外，且不能已存在。命令写入：
  - `report.json`：边界、主层方块调色板与数量、每区块记录统计，以及 `markers` 特殊/不支持数据。
  - `top.svg`：每个 X/Z 列最高非空气方块的俯视预览。青色菱形为方块实体，琥珀色圆为实体，紫色框为副层方块，红色虚线框为待定/不支持的记录或未解析数据。
  - 指定 `--views` 时额外写入 `iso.png`（等距）、`cut.png`（移除 `Y > --cut-y` 后的内部等距）和 `section.png`（`Z = --section-z` 的立面切片）。`--cut-y` 与 `--section-z` 必须与 `--views` 同用；未指定时 `cut-y` 默认不裁剪、`section-z` 默认区域中部 Z 平面。三张图使用世界坐标与 BEWright 材质色，详见[通用区域三视图](region-views.md)。
- `markers` 包含 `entities`、`blockEntities`、`pendingTicks`、`hardcodedSpawnAreas`、`secondaryLayers`、`unsupported`；实体与方块实体按所在坐标过滤到区域内，副层列出样本坐标与总数。
- 预览只表示**主层方块**；空气/未写入格在读回预览中不区分，副层、实体、方块实体、待定刻和未知记录只作标记。报告固定标记 `lossless: false`、`writeBack: "unsupported"`，**不可当作无损写回来源**，也不能用预览结果覆盖原存档。

库入口：`inspectWorldRegion(world, region, { dimension })` 返回 `{ report, svg, blocks }`（`blocks` 为内存中的世界坐标 `Structure`，不写入报告），`renderRegionTopSvg(blocks, region, markers)` 与 `renderRegionViews(blocks, region, options)` 可单独渲染，均由 `bewright` / `bewright/targets` 公开导出。
