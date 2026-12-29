# 通用区域三视图（等距 / 去顶内部 / 立面切片）

`@bewright/preview` 的 `renderRegionViews`（经 `src/targets/bedrock/views.ts` 转导）提供一个不依赖浏览器的只读预览入口，输入任意 `Structure` 与半开世界坐标范围，输出三张可直接保存的 PNG。它不绑定具体游戏或地图，可用于任何新建模型、区域快照或世界读回结果；`bewright world inspect --output DIR --views` 也使用同一实现（见[区域只读检查](region-inspection.md)）。

```ts
import { renderRegionViews } from 'bewright';
import { readWorldBlocks } from './src/targets/bedrock/readback.js';

const region = { min: [430, -10, 430], max: [470, 30, 470] } as const; // 世界坐标，半开区间
const blocks = await readWorldBlocks('/path/to/world', [region]);

const { iso, cut, section } = renderRegionViews(blocks, region, {
  cutY: 12,
  sectionZ: 444,
});
// iso / cut / section 均为 960×720 的 RGB PNG Buffer
```

## API

```ts
renderRegionViews(
  blocks: Structure,
  region: Box,
  options?: { cutY?: number; sectionZ?: number },
): { iso: Buffer; cut: Buffer; section: Buffer };
```

- `blocks`：任意 `Structure`，`palette` 中的方块状态使用 BEWright 现有注册表；只读取 `region` 内的单元。
- `region`：世界坐标半开区间 `[min, max)`；`min`/`max` 都是安全的整数世界坐标，不能为空。渲染不要求区域从 `(0,0,0)` 开始，负坐标和任意偏移都按世界坐标处理。
- `options.cutY`：世界坐标 Y。`cut` 视图移除所有 **Y > cutY** 的方块（保留 `Y <= cutY`），相机与 `iso` 保持同一取景范围，便于对照屋顶被移走后的内部结构。默认 `region.max[1] - 1`（不裁剪）。
- `options.sectionZ`：世界坐标 Z。`section` 视图只显示 **z === sectionZ** 的单个竖直平面，相机从 +Z 方向正对切片，输出 X-Y 立面。默认 `Math.floor((region.min[2] + region.max[2] - 1) / 2)`（区域中部的 Z 平面）。必须在 `[region.min[2], region.max[2])` 内，且为整数。
- `cutY` 必须为整数；非法参数抛出错误，不会静默回退到整张图。

## 输出与可读性

- 三张图固定为 **960×720**、8-bit RGB PNG。
- `iso` 与 `cut` 使用正交等距视角（方向 `[1, 0.85, 1]`），`section` 使用正面立面视角（方向 `[0, 0, 1]`）。
- 复用现有 `mesh()` 生成几何与材质色，再把线性颜色转换回 sRGB；每个方块面使用等距轴向着色，不同方块/材质保留区分色。未知或仅支持占位几何的方块沿用 BEWright 的洋红诊断色。
- 半透明方块（玻璃、水等）在独立通道中按由远到近的顺序与不透明像素做 alpha 混合，不会遮挡后方实体。
- 视角与尺寸完全由 `region` 决定，因此同一模型在任意世界坐标平移后渲染结果一致。

## 真实存档预览兼容

部分较新 Bedrock 存档的状态比 BEWright 固定注册表宽松，`renderRegionViews` 只在**内存预览副本**上做以下兼容，原始 `Structure`、世界和 `report.json` 均不修改：

- 按注册表字段类型，把布尔字段的数字 `0`/`1` 转为 `false`/`true`（例如楼梯 `upside_down_bit`、灯笼 `hanging`、树叶 `persistent_bit`/`update_bit`）；只转换注册表声明为布尔的字段，其他数字或未知字段不猜测。
- 楼梯额外的 `minecraft:corner`（含 `inner_left`/`inner_right` 等）会从预览副本移除，缺失的转角按近似直楼梯渲染，并在 stderr 输出一次明确提示。
- 新名字 `minecraft:iron_chain` 在预览副本中映射为已注册的 `minecraft:chain` 别名，同样在提示中说明。

这些兼容不改变严格写入路径和状态校验：其他未知方块、额外状态、非法状态值仍会照常报错，不会被吞掉或替换成空气。发生兼容转换时才输出形如 `[region-views] preview-only compatibility: ...` 的 warning，汇总转角近似、别名与数值布尔归一化的格数。

## 实现说明

- 只读：不写世界、不依赖 Playwright 浏览器或大型图形框架。
- 取景使用 `src/preview/camera.ts` 的 `planPreviewCamera`，体素网格使用 `src/mesh/mesher.ts` 的 `mesh`，切片与去顶通过复制区域内可见单元到临时 `Structure` 完成，不修改输入 `blocks`。
- 图片编码使用 Node 内置 `zlib`，无额外依赖；`encodePng` 也由本模块导出，便于复用同一 PNG 写出逻辑。

## 测试

`tests/engine/region-views.test.ts` 覆盖：PNG 头/尺寸与解码后非空且含多种可读颜色、去顶与预先删除屋顶结果一致、立面切片仅等于目标 Z 平面、默认参数与非法参数报错、世界坐标平移不变性、半透明方块渲染，以及预览副本兼容与不吞掉其他不支持状态。

```sh
bun test tests/engine/region-views.test.ts
```
