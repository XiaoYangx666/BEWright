# 通用区域三视图（等距 / 去顶内部 / 立面切片）

`src/targets/bedrock/views.ts` 提供一个不依赖浏览器的只读预览入口，输入任意 `Structure` 与半开世界坐标范围，输出三张可直接保存的 PNG。它不绑定具体游戏或地图，可用于任何新建模型、区域快照或世界读回结果；`bewright inspect region --views` 也使用同一实现（见[区域只读检查](region-inspection.md)）。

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

## 实现说明

- 只读：不写世界、不调用 sidecar 写入、不依赖 Playwright 浏览器或大型图形框架。
- 取景使用 `src/preview/camera.ts` 的 `planPreviewCamera`，体素网格使用 `src/mesh/mesher.ts` 的 `mesh`，切片与去顶通过复制区域内可见单元到临时 `Structure` 完成，不修改输入 `blocks`。
- 图片编码使用 Node 内置 `zlib`，无额外依赖；`encodePng` 也由本模块导出，便于复用同一 PNG 写出逻辑。

## 测试

`tests/engine/region-views.test.ts` 覆盖：PNG 头/尺寸与解码后非空且含多种可读颜色、去顶与预先删除屋顶结果一致、立面切片仅等于目标 Z 平面、默认参数与非法参数报错、世界坐标平移不变性、半透明方块渲染。

```sh
bun test tests/engine/region-views.test.ts
```
