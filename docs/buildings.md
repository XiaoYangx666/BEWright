# 建筑内容契约

BEWright 把建筑当作**外部内容**：工具本体 `src/` 不包含任何具体建筑，也不静态 import 建筑代码。每个建筑是一个独立文件夹，通过清单被发现，通过 `defineBuilding()` 声明自己的一切。最短本地上手见[开始创作](authoring-guide.md)与[CLI 参考](cli.md)；在 Minecraft 内使用或接入本机 Agent 见[受限建筑程序 ProgramV1](building-program.md)、[Agent 连接桥实操](connect.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)。

## 目录结构

```
buildings/pavilion/
├── blockwright.building.json   # 发现用清单（必需）
├── building.ts                 # 入口模块，export default defineBuilding({...})
├── check.ts                    # 可选：该建筑自己的校验函数
├── README.md                   # 可选：建筑说明
└── output/                     # 按命令生成
    ├── previews/               # PNG
    ├── bedrock/                # .mcstructure，超限时为分片与 assembly.json
    ├── bedrock-worlds/         # 本地基岩存档
    └── java-worlds/            # 本地 Java 存档
```

建筑可作为内容根的直接子目录，也可将含 manifest 的建筑目录本身指定为内容根。
源码仓库用根配置注册 `examples/` 下的示例。独立工作区默认扫描自己的 `buildings/`。

要分享源码和现有结果，可以复制或压缩整个建筑目录。收到后用 `bewright import ./pavilion --local` 从源码生成独立世界，也可直接复制 `output/` 内的存档到游戏目录。单个基岩结构文件可用结构方块或 `bewright import --file` 放置。超大建筑的分片由 `assembly.json` 记录摆放信息；这类建筑不建议用结构方块逐片导入，应直接用 `bewright import` 写入世界。为方便复现，建筑 README 可记录使用的参数、目标版本和出生点。

一张地图包含多座建筑时，可用 `bewright pack --layout layout.json` 打包导入清单和它引用的建筑源码。清单记录各实例的参数、位置和朝向，以及地图出生点。[源码打包](cli.md#bewright-pack---layout-file)

仅运行 `bewright build` 时不会生成这个目录。构建报告通过 `--report` 按需写入，常规预览和导出只保存请求的结果。

## 清单 `blockwright.building.json`

```json
{
  "schemaVersion": 1,
  "id": "pavilion",
  "name": "BEWright Pavilion",
  "entry": "./building.ts",
  "editions": ["bedrock", "java"]
}
```

| 字段 | 必需 | 说明 |
|---|---|---|
| `schemaVersion` | 是 | 目前只支持 `1` |
| `id` | 是 | 小写 slug，全局唯一；重复会直接报错 |
| `name` | 是 | 人类可读名称，写入世界名与报告 |
| `entry` | 是 | 相对建筑目录的入口模块，必须留在目录内 |
| `editions` | 否 | `bedrock` / `java`，默认 `["bedrock"]` |
| `status` | 否 | `stable`（默认）或 `wip`；当前只影响 `list` 的显示标记，不改变构建或测试行为 |

清单只用于**发现**，不承载生成逻辑；真正的配置在入口模块里，因此可以用 TypeScript 表达计算出来的视图、调色板和校验。

半成品可标记 `"status": "wip"`，但这只是元数据，不会自动跳过构建、测试或导出。

## 入口模块

以下为声明片段；`pavilion()` 是建筑自己的生成函数：

```ts
import { defineBuilding, Structure } from 'bewright';

export default defineBuilding({
  id: 'pavilion',
  name: 'BEWright Pavilion',
  description: '亭子：柱、梁、栏杆与可调屋顶',
  params: { roofRise: { type: 'int', default: 6, min: 1, max: 10 } },
  build: ({ roofRise }) => pavilion(Number(roofRise)),
  bounds: { min: [0, 0, 0], max: [40, 27, 32] },
  spawn: [20, 3, 16],
  views: [
    { name: 'pavilion', view: 'iso' },
    { name: 'section', region: { min: [0, 0, 16], max: [40, 27, 32] }, view: 'iso' },
  ],
  editions: ['bedrock', 'java'],
  artifacts: 'artifacts/pavilion',
});
```

一次命令、固定参数内，相同的 `build` 函数会被复用；视图的状态准备在分离快照上执行。生成函数应创建自己的模型；检查函数只检查，不修改模型。

建筑统一从 `bewright`、其公开子路径或可移植入口 `@bewright/runtime` 导入 API。独立项目可安装工具包以获得类型声明，也可让 `bewright` 直接加载外部目录。没有 `package.json` 的建筑目录推荐用 `.mts` 或 `.mjs` 声明 ESM；`bewright init <id>` 会创建最小示例。

### `BuildingDefinition` 字段

| 字段 | 必需 | 说明 |
|---|---|---|
| `id` / `name` | 是 | 必须与清单一致 |
| `build(args)` | 是 | 返回 `Structure` 或 `Components`；固定参数应生成确定、完整的模型，不依赖调用次数 |
| `buildTile(args, tile)` | 否 | 超大型建筑的可选分片生成函数；按水平列分片接收 `{ region, paddedRegion, shard, halo }` 并返回该分片（供 `forEachBuiltTile` / `buildShardedMeshes` 调用，CLI 暂未自动分派） |
| `tileShard` | 否 | `buildTile` 的水平分片边长（16 的正整数倍，默认 64） |
| `bounds` | 是 | 半开区间 `{min,max}`；导出、分片、导入都基于它 |
| `spawn` | 否 | 模型坐标中的出生点。Java 沿用原坐标。Bedrock 的 `import --local` 在未旋转、该点落入写入区域时换算为世界坐标；其他情况可用 `--spawn` 指定 |
| `params` | 否 | 参数声明，见下 |
| `views` | 否 | 预览/网格视图；省略时用 `bounds` 生成一个以 id 命名的 iso 视图 |
| `tiles` | 否 | 分片方案；`false` 禁用分片，单文件仍须满足体积上限 |
| `editions` | 否 | 默认 `["bedrock"]` |
| `artifacts` | 否 | 库调用 `runBuild` 的产物目录配置。CLI 默认使用建筑的 `output/`，配置 `outputRoot` 时使用其下的分类目录，也可用 `--out` 显式覆盖 |
| `cache` | 否 | 网格缓存目录，默认 `cache/meshes/<id>` |
| `check(ctx)` | 否 | 建筑自有校验；可抛错或返回结构化诊断 |
| `previewPlaceholderBlocks` | 否 | 允许使用占位预览几何的方块完整名称名单（如 `minecraft:chest`）；这些方块只报警告，不影响导出数据 |

使用 [`createScene`](authoring-guide.md) 时返回 `scene.world` 即可。框架自动执行场景中注册的构件检查与额外断言，
即使建筑省略 `check()`，这部分检查仍会运行。建筑自有 `check()` 用于补充自己的场景规则。

### 可移植入口与同步生成 `generateBuilding`

`@bewright/runtime` 提供不依赖文件系统、CLI、诊断流水线或网络的公开入口（当前尚未发布、未线上部署；M1-M5 本地 tarball 独立消费验证与隔离 BDS 结果集中在[程序化建筑 SDK 开发路线图](bedrock-runtime-plan.md)与[隔离 BDS smoke 验证](bedrock-smoke.md)；M5 连接仅在外部 Addon/CLI 层）。它转导出 `@bewright/core` 的 `Structure`、`Components`、`block`、`AIR`、`Box`、`State`、`Vec3` 等建模 API，以及 `@bewright/authoring/definition` 的 `defineBuilding`、`BuildingDefinition` 和参数类型。建筑入口可以从这里导入，同一份 `building.ts` 既供 CLI 发现与构建，也供运行时调用；仓库的 `examples/demo-arch/building.ts` 即使用该公开入口：

```ts
// examples/demo-arch/building.ts（节选）
import { block, Components, defineBuilding, Structure } from '@bewright/runtime';

export default defineBuilding({
  id: 'demo-arch',
  name: 'Demo Arch',
  bounds: { min: [0, 0, 0], max: [9, 8, 7] },
  params: { height: { type: 'int', default: 5, min: 4, max: 7 } },
  build({ height }) {
    // 返回 Structure 或 Components
  },
});
```

同步调用入口为：

```ts
import { generateBuilding } from '@bewright/runtime';
import demoArch from './examples/demo-arch/building.js';

const { world, bounds, args, anchors } = generateBuilding(demoArch, { height: 4 });
```

`generateBuilding(definition, params = {})` 返回 `{ world, bounds, args, anchors }`：`world` 是 `Structure`，`bounds` 是 `Box`，`args` 是解析后的 `BuildingArgs`，`anchors` 是命名局部锚点（没有声明时默认为 `{}`，见下文）。参数沿用与 CLI 相同的默认值、类型转换、范围/枚举校验和未知参数拒绝逻辑；`build` 可以返回 `Structure` 或 `Components`，`world` 是最终合成模型，保留负坐标与显式空气。

`bounds` 返回的是定义中声明的 `definition.bounds`，不是该次生成模型的实际占用范围；实际占用范围查询 `world.inspect().bounds`（无占用方块时为 `null`，显式空气不计入占用）。模型写入的任何位置都必须落在声明的半开 `bounds` 内，越界的普通方块或显式空气都会被拒绝；声明范围本身允许负坐标。

该入口是**同步可信代码**调用：它直接执行建筑生成逻辑，无法从外部暂停或抢占，也没有资源上限或沙箱，只适合已验证的小型可信建筑。它**不执行**建筑的离线 `check()`；`bewright build` / `bewright check` 仍按各自的检查流程运行建筑检查。

### 分步生成与命名锚点 `defineSteppedBuilding`

建筑定义可以使用分步生成器，在保持 `BuildingDefinition` 兼容的同时按步骤让出控制权：

```ts
import { AIR, Structure, block, defineSteppedBuilding } from '@bewright/runtime';

export default defineSteppedBuilding({
  id: 'tower',
  name: 'Tower',
  bounds: { min: [0, 0, 0], max: [8, 16, 8] },
  *buildSteps({ height }) {
    const world = new Structure();
    world.set(0, 0, 0, block('stone'));
    yield; // 可被调用方逐步推进的一个协作步骤
    return {
      model: world,
      anchors: { entrance: [0, 0, 0] },
    };
  },
});
```

`defineSteppedBuilding(def)` 接收省略 `build` 的 `BuildingDefinition` 加上 `buildSteps(args): Generator<void, { model: BuildingModel; anchors?: Readonly<Record<string, Vec3>> }, void>`，经现有 `defineBuilding` 校验后返回兼容定义：

- 自动生成普通 `build(args)`，同步驱动 `buildSteps` 到完成并返回最终 `model`；CLI/现有内容流水线无需修改即可使用。
- 保留 `buildSteps`，供运行时分步驱动。`generateBuilding` 对分步定义优先使用 `buildSteps`，不会同时调用 `build` 与 `buildSteps` 重复生成。
- `generateBuildingSteps(definition, params = {})` 返回 `Generator<void, GeneratedBuilding, void>`，每次 `.next()` 推进一个让出的步骤，结束时产出完整的 `GeneratedBuilding`；对普通只有 `build` 的定义同步完成并返回同样结果。两者共享参数解析、模型范围校验与锚点校验。
- `GeneratedBuilding.anchors` 是必需字段，值为局部坐标下的 `Readonly<Record<string, Vec3>>`，未声明时默认为 `{}`。锚点名必须以字母开头，只含字母、数字、`_`、`-`；每个坐标必须是安全整数，且落在声明的半开 `bounds` 内（`min` 含、`max` 不含）。返回结果使用冻结副本。
- 对生成器迭代器调用 `.return()` 或 `.throw()` 会透传到 `buildSteps` 内部，使 `try/finally` 的清理逻辑运行；返回后不再推进步骤，已产生的局部模型不会回滚。每个步骤仍是同步可信 JS，没有抢占、超时或沙箱。

仓库示例 `examples/procedural-maze/building.ts` 使用该入口：参数为整数 `seed`（默认 `1`，生成时归一化为 `uint32`，即 `seed >>> 0`）、奇数 `width` / `depth`（`5..63`，默认 `15`）、`wallHeight`（`2..6`，默认 `3`）。模型填满实际 `width × wallHeight+1 × depth` 范围：`y=0` 地面为 `minecraft:stone`，`y=1..wallHeight` 墙为 `minecraft:stone_bricks`、路径为显式 `minecraft:air`；本地确定性 PRNG 驱动迭代 DFS 遍历所有单元，新增单元与回溯弹栈都计为工作量并每 8 个工作单元让出一次，入口/出口位于相对的 `z` 边界，返回局部锚点 `entrance` / `exit`。示例配有 `blockwright.building.json` 和 `README.md`，可直接经 CLI `check` / `build` / `preview` 加载；CLI 当前不输出锚点，读取锚点请使用 runtime 返回结果：

```ts
import { generateBuildingSteps } from '@bewright/runtime';
import maze from '../examples/procedural-maze/building.js';

const iterator = generateBuildingSteps(maze, { seed: 7 });
let step = iterator.next();
while (!step.done) {
  // 调用方可在这里做每个步骤之间的调度/检查
  step = iterator.next();
}
const { world, anchors } = step.value;
```

### 受限建筑程序 `parseProgram`

`@bewright/runtime` 同时提供受限 JSON 程序入口 `parseProgram(text, limits?)` 及 `ProgramV1`、`ProgramLimits`、`ProgramError` 等公开类型。解析和静态校验成功后返回与 `defineSteppedBuilding` 兼容的分步定义，可直接用于 `generateBuilding` / `generateBuildingSteps` 或 `@bewright/bedrock` 的 `startBuild`。程序只定义局部几何与命名锚点，不负责方块业务授权；宿主仍须约束 `allowedBounds`、`dimension.heightRange` 与方块状态，失败或取消不回滚已写方块。`parseProgram` 的静态错误直接抛 `ProgramError`；经 `startBuild` 执行时的程序错误在 `job.done` 中以 `BuildError('INVALID')` 拒绝并保留原始 `cause`。格式、限制、错误和两个示例见[受限建筑程序 ProgramV1](building-program.md)。

### 大型构件的平移与裁剪

已有局部模型时，可以在复制到目标图层时直接平移并裁剪，省去中间的 `Structure`：

```ts
const model = new Components();
model.replace('stage', stage, { offset: [32, 4, -16], clip: bounds });
```

`offset` 是整数平移量；`clip` 是**目标坐标系**下的半开区间，省略时不裁剪。图层保留独立快照，后续修改 `stage` 不会改变 `model`。再次替换同一 ID 保持原优先级，显式空气覆盖下层，VOID 留空。若不需要图层选择与替换，直接调用 `world.paste(stage, [32, 4, -16], bounds)` 可省去图层快照。

### 参数 `params`

```ts
params: {
  roofRise: { type: 'int',     default: 6, min: 1, max: 10 },
  massing:  { type: 'boolean', default: false },
  scheme:   { type: 'string',  values: ['arctic', 'copper', 'midnight'], default: 'arctic' },
}
```

`type` 支持 `int | number | string | boolean`。命令行用 `--param k=v` 覆盖，工具负责类型转换、范围与枚举校验，并拒绝未声明的参数。参数名允许 camelCase。

### 视图 `views`

| 字段 | 说明 |
|---|---|
| `name` | 小写 slug，用于报告中的视图键与截图名；网格缓存按内容指纹寻址 |
| `build` | 该视图单独使用另一个模型（例如剖切或参数变体） |
| `region` | 该视图的预览网格范围，默认 `bounds`；不改变结构导出或世界写入区域 |
| `view` | `iso \| top \| front \| side`，默认 `iso` |
| `direction` / `eye` / `target` | 相机控制；有 `eye` 时使用透视相机 |
| `fit` | `geometry`（按可见顶点取景，默认）或 `bounds` |
| `style` | 仅预览用的颜色覆盖，不改变方块数据 |
| `previewModels` | 静态预览用的资源包模型列表。每项指定 `geometry`、`texture`、`at`，可选 `yaw`、`hiddenBones` 和 `render`。需要 `preview --resource-pack` |

### 基岩版自定义方块与贴图

在建筑模块中注册行为包，再用 `minecraftBlock` 构造方块。路径可指向外部项目中的行为包。

```ts
import { loadBedrockBehaviorPack, minecraftBlock } from 'bewright';

loadBedrockBehaviorPack(new URL('../../bp/', import.meta.url));
const speaker = minecraftBlock('addon:speaker', { 'minecraft:cardinal_direction': 'west' });
```

BEWright 读取行为包的状态声明和常用放置 traits，校验状态后保留原始命名空间和状态类型。基岩版载入导出的结构时应启用对应行为包和资源包。Java 导出会拒绝没有 Java 映射的自定义基岩方块。`blocks --name ... --behavior-pack bp` 可单独检查一个方块。

用 `preview --vanilla-data "<Minecraft>/Content/data" --resource-pack rp` 渲染真实贴图。原版方块从资源包读取表面贴图，沿用 BEWright 现有的几何类型。自定义方块渲染采用资源包的骨骼立方体、逐面或盒式 UV、材质实例，以及能静态求值的方块状态条件。未加载贴图或无法求值时，预览使用基础轮廓或代表色。实时预览当前使用代表色。实体动画和脚本驱动的外观由游戏处理；`previewModels` 可声明实体的静态外观。

声明视图通过 CLI 使用：

```powershell
bun dist/cli/index.js preview <id> --list                 # 列出声明视图
bun dist/cli/index.js preview <id> --view-name <name>     # 用该视图的机位与配色渲染
bun dist/cli/index.js preview <id> --all-views            # 一次渲染全部
```

未显式传 `--style` 时，视图自己的 `style` 会叠加在 `natural` 之上；传了 `--style contrast` 则叠加在 `contrast` 之上。视图的 `build`（例如剖切或参数变体）同样会被使用。

### 分片 `tiles`

单个 `.mcstructure` 的体积上限是 `2_000_000` 方块。需要导出（`bewright build --export` / `bewright export`）且超过上限的建筑**必须**声明 `tiles`，否则会报错并提示；`assembly.json` 记录每片的文件名、偏移和尺寸。

超过上限而输出分片时，命令会给出警告：**不建议用结构方块逐片导入存档**（分片多、原点和坐标容易对错），应改用 `bewright import <id>` 直接把整座建筑写入世界。分片适合交付单文件或外部工具检查，不是大建筑的推荐导入方式。

`tiles` 把三件事分开表达，**导出分片大小不再隐式决定世界放置行为**：

```ts
// 旧写法（仍然支持，等价于下面导出与放置分批用同一个 size）
tiles: { size: 64, region: bounds, origin: bounds.min }

// 分开表达
tiles: {
  export:    { shard: 32, region: bounds },              // .mcstructure 分片
  placement: { region: bounds, origin: [0, 0, 0], batchSize: 64 }, // 世界放置与写入批次
}
```

| 字段 | 含义 |
|---|---|
| `export.shard` | 结构文件分片的 X/Z 边长，保留完整 Y 范围；只影响产物文件 |
| `export.region` | 导出覆盖的区域，默认 `bounds` |
| `placement.region` | 写入世界时使用的区域，默认同导出区域 |
| `placement.origin` | 公共 API 的默认放置锚点，缺省为旧 `origin` 或区域最小点；CLI 的 `--origin`（含默认值）覆盖它 |
| `placement.batchSize` | 当前按 X/Z 边长切分，保留完整 Y 范围，并非方块数量上限；显式方案缺省不分批 |

Bedrock 每个放置批次的 x/z 锚点都须按 16 对齐；采用 16 的倍数作为批次边长，并检查实际区域与放置原点。

Bedrock 单建筑导入直接写入模型，按 `placement` 的区域和批次设置执行。清单导入沿用该区域，使用清单中的 `origin` 确定落点，并将各实例组合后统一写入。旧配置的兼容映射由 `resolveTilePlan` 处理，`size` 同时指定导出分片与单建筑写入批次的 X/Z 边长。

### 校验 `check`

```ts
check: ({ world, model, args, inspect, diagnostics, surfaces, protection, bounds, collect }) => {
  verifyQinglanRoutes(world);                     // 抛错即失败（兼容旧写法）
  collect(regionDiagnostic('building.route', '…', box));  // 也可以只报诊断
  if (diagnostics.some(d => d.code === 'placeholder')) throw new Error('unsupported geometry');
}
```

`check` 由 `bewright build`、`bewright check` 等显式命令执行；`bun run test` 只运行仓库内的引擎测试，不会自动发现并检查所有外部建筑。上下文里 `world/model/args/inspect/diagnostics` 是基础字段，其余新增字段都是可选：

| 字段 | 用途 |
|---|---|
| `bounds` | 声明的模型范围 |
| `surfaces` | 实际表面查询：`terrain` / `water` / `standable` / `groundY`，按 `Structure.revision` 失效 |
| `protection` | 保护区与净空契约注册表 |
| `collect(diag)` / `report(diag)` | 在不抛错的前提下产出结构化诊断（同一函数） |

`check` 的返回值可以是 `void`（旧写法）、单条诊断、诊断数组，或 `{ diagnostics }` / `{ issues }`。

## 内容根发现顺序

1. 命令行 `--content DIR_OR_MANIFEST`（可重复）
2. 环境变量 `BLOCKWRIGHT_CONTENT_PATH`（多个路径用系统分隔符）
3. 工作区配置的 `contentRoots`
4. 当前工作区配置的 `sourceRoot`（未配置时为 `buildings/`）

这些来源合并发现，同一清单只加载一次。不同清单若声明同一个 `id`，按 id 查找会报错。传目录或清单路径可直接选择对应建筑，适合比较两个版本。配置中的相对路径从配置文件所在目录解析。

```powershell
bun dist/cli/index.js list --content D:\mc-buildings --detailed
$env:BLOCKWRIGHT_CONTENT_PATH = 'D:\mc-buildings;E:\more-buildings'
node ./node_modules/bewright/dist/cli/index.js build ../mc-buildings/my-arch
node ./node_modules/bewright/dist/cli/index.js preview ../mc-buildings/my-arch/blockwright.building.json --watch
```
