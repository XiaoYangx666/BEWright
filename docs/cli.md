# CLI 参考

先把工具编译成 `dist/`，之后用纯 `node` 运行（不依赖 `tsx`/esbuild）：

```powershell
bun run build
bun dist/cli/index.js <command> [options]  # 仓库内推荐，不需要全局安装
# 可选 npm link 后使用 bewright
```

`bewright` 直接执行 `dist/cli/index.js`。在源码仓库使用前先执行 `bun run build`。
`npm link` 是指向本仓库的全局符号链接，无需反复 link；修改工具 `src/` 或 `packages/*/src/` 后仍需重新构建，常驻预览需重启。建筑 TS 在运行时加载。

构建会同时生成 CLI 与 `@bewright/core`、`@bewright/blocks`、`@bewright/authoring`、`@bewright/structure`、`@bewright/preview`、`@bewright/raster`、`@bewright/leveldb`、`@bewright/world` 的编译产物，原有 `bewright/*` 入口继续可用。见[工作区构建与打包](architecture.md#运行方式为什么先编译)。

`bewright` 是安装后的命令，安装包同时提供等价的 `bw` 简写。`bewright help` / `--help` 打印命令总览，`--version` / `-v` 打印版本。源码示例使用编译入口。源码仓库自带的 `demo-arch` 支持 `height` 参数、`front` 机位及 `arch` 和 `base` 组件。

安装包用户从自己的工作区运行 `node ./node_modules/bewright/dist/cli/index.js <command>`。工作区是执行命令的目录。接受 `<building>` 的命令可传 id、目录路径（例如 `./my-building`）或清单路径。

## `bewright init [id]`

在工作区的源码根下建立 `<id>/`，包含最小清单和 `building.mts`。源码根默认是 `buildings/`，可通过 `sourceRoot` 指定。默认 id 为 `starter`，可用 `--name` 指定显示名称。首次运行时，如果没有 `.gitignore`，会创建一份用于排除本地配置和生成目录。建筑目录已存在时退出，保留已有文件。

## `bewright list`

列出所有内容根里发现的建筑。

```powershell
bun dist/cli/index.js list                # id / name / editions / 来源 / 路径
bun dist/cli/index.js list --detailed         # 额外加载入口，显示 views 与 params
bun dist/cli/index.js list --json
bun dist/cli/index.js list --content D:\mc-buildings
```

## `bewright check <building>`

只做**生成 + 检查**：不网格化、不截图、不导出、不回读、不写世界。这是最快的静态闸门，`bewright build` 内部走的是同一条检查链路，所以两者检查的永远是"那一次生成的模型"。

```powershell
bun dist/cli/index.js check demo-arch
bun dist/cli/index.js check demo-arch --json --report cache/reports/arch-check.json
bun dist/cli/index.js check demo-arch --outline            # 逐条打印规则
bun dist/cli/index.js check demo-arch --strict             # 警告也算失败
bun dist/cli/index.js check demo-arch --no-check           # 跳过构件与建筑检查，标准模型规则照跑
```

| 选项 | 说明 |
|---|---|
| `--param k=v` | 覆盖建筑参数（可重复） |
| `--no-check` | 跳过场景注册的构件检查与建筑自己的 `check()`；标准模型诊断仍然执行 |
| `--strict` | 把警告（例如未确认的预览几何）也算作失败 |
| `--json` | 输出机器可读报告 |
| `--report FILE` | 额外把 JSON 报告写到项目内路径 |
| `--outline` | 逐行打印每条诊断，而不是摘要 |

**退出码**：`0` 通过 · `1` 检查失败或报出错 · `2` 用法/配置错误（建筑不存在、参数非法）。「检查未执行」永远不会是 `0`。

报告里 `stages` 明确写出这次真正执行了什么（`generate` / `model` / `buildingCheck` / `mesh` / `screenshot` / `export` / `readback` / `world`），没跑的阶段是 `false`，不会被当成通过。

## `bewright build <building>`

默认只**生成模型、执行标准模型诊断与建筑检查**并打印一行摘要。`--mesh` 额外计算网格、光照及几何诊断，全程在内存中完成。`--export` 把 Bedrock 结构文件放在建筑的 `output/bedrock/`，超出单文件上限时按声明的分片方案输出；此时会警告不建议用结构方块逐片导入存档，应改用 `bewright import <id>` 直接写入世界。

正常流程**不做任何回读验证**；标准模型诊断、场景构件检查与建筑 `check()` 构成静态检查阶段。`createScene` 的构件会自动注册检查，无需另写建筑 `check()`。检查与 `bewright check` 共用同一执行机制，**不会重复生成模型**。普通导出（`bewright export` 与 `build --export`）同样不需要预览网格。

```powershell
bun dist/cli/index.js build demo-arch
bun dist/cli/index.js build demo-arch --param height=6
bun dist/cli/index.js build demo-arch --report --out artifacts/arch-build --param height=6
bun dist/cli/index.js build demo-arch --mesh                       # 内存中计算网格及光照
bun dist/cli/index.js build demo-arch --mesh --report --out artifacts/demo-arch
bun dist/cli/index.js build demo-arch --export            # 需要结构文件时才加
```

| 选项 | 说明 |
|---|---|
| `--param k=v` | 覆盖建筑参数（可重复） |
| `--out DIR` | 产物目录覆盖 |
| `--mesh` | 启用预览网格、光照和几何诊断；与 `--report` 一起使用时输出网格文件 |
| `--export` | 额外导出 Bedrock 结构文件：未超出单文件上限时写单个 `<id>.mcstructure`；超出上限且声明了 `tiles` 时写分片与 `assembly.json`，并提示改用 `bewright import` |
| `--structure-version 1\|2` | `.mcstructure` 布局版本，默认 `1`；`2` 用 IntArrayTag 存 `block_indices` 并省略空的第二层，实际大小随模型变化，需要 Bedrock 26.50（1.26.50）及以上才能加载 |
| `--no-check` | 跳过场景注册的构件检查与建筑自己的 `check()` |
| `--strict` | 把检查警告也算作失败 |
| `--json` | 输出完整报告 |
| `--report` | 写入 `scenes.json`、`report.json` 和 `manifest.json`，默认放在 `output/diagnostics/`，与 `--export` 同用时放在结构目录；未启用网格时 `views` 为空、`scenes.json` 为 `{}`，不会留下指向未生成 chunk 文件的路径 |

退出码：0 构建完成且无阻断诊断 / 1 检查失败 / 2 用法错误。建筑未声明检查或传入 `--no-check` 时仍可返回 0，检查状态以终端摘要或 `--json` 中的 `check` 字段为准。

原 `build --cache DIR` 和建筑定义的 `cache` 字段已移除。需要保存场景时改用 `--mesh --report --out DIR`：`scenes.json` 的 `chunkFiles` 是相对项目根的路径前缀，追加 `.bin` 即可读取 `DIR/meshes/` 中的文件。后续构建不会读取这些文件。程序 API `runBuild()` 默认仍准备预览网格，可传 `mesh: false` 跳过，或传 `writeMetadata: false` 仅在内存中计算；`runStructureExport()` 始终不网格化。

报告里的诊断分为模型、建筑检查和预览：`modelDiagnostics`（模型不变量）、`buildingDiagnostics`（建筑检查，含对象与坐标）、`previewDiagnostics`（洋红占位几何等预览问题）、`diagnosticsUnified`（三者合并）；`check.diagnostics` 保存检查的完整结论。`diagnostics` 字段保留旧的预览网格诊断形状以兼容既有读者。

## `bewright preview <building>`

渲染无头 PNG 到建筑的 `output/previews/`，每个视图输出一条路径。`--no-render` 只生成内存网格。

静态预览全部由纯 TypeScript 的 CPU 光栅化器完成，不启动浏览器或 Playwright。支持资源包纹理、中英文标题和常用 CSS 背景色。中文字符通过系统字体渲染（自动查找文泉驿、Noto CJK、微软雅黑、苹方等，也可用 `BEWRIGHT_FONT` 指定字体文件）；找不到字体时以方框代替。只想检查几何时可以用 `--no-title --no-legend` 隐藏文字，诊断标记仍保留。`--report` 输出的 `.render.json` 中 `device` 为 CPU 渲染器标识。

`--report` 的视图 `.json` 中，`timings` 记录本视图生成模型、准备选区与统计、光照和网格准备耗时（毫秒），`meshReused` 表示是否复用了本次命令中已有的网格。`.render.json` 的 `peakRssMiB` 为所有视图渲染结束时 CLI 进程的内存高水位。

从仓库根执行 `bun run build` 后，用 `bun tools/bench-preview.ts examples/demo-arch 3` 启动三次独立的 800×600 CPU 等轴预览，输出各阶段数据、PNG 哈希和端到端耗时中位数。可替换建筑目录或追加 `--light`。基准隐藏标题和图例，自动清理临时产物。

```powershell
bun dist/cli/index.js preview demo-arch --name demo-arch
bun dist/cli/index.js preview demo-arch --ssaa 2 --report
bun dist/cli/index.js preview demo-arch --list                  # 列出建筑声明的视图
bun dist/cli/index.js preview demo-arch --view-name front       # 用声明视图的机位与配色
bun dist/cli/index.js preview demo-arch --all-views           # 一次渲染所有声明视图
bun dist/cli/index.js preview demo-arch --focus arch --cut y:5 --name arch-cut
bun dist/cli/index.js preview demo-arch --isolate arch --name arch-only
bun dist/cli/index.js preview demo-arch --hide arch --name arch-base
bun dist/cli/index.js preview demo-arch --view top --name arch-top
bun dist/cli/index.js preview demo-arch --param height=6 --name tall-arch
```

| 选项 | 说明 |
|---|---|
| `--list` | 列出建筑声明的视图（名称/视角/机位/配色键）后退出 |
| `--out DIR` | 覆盖 PNG 输出目录 |
| `--report` | 保存静态预览诊断和渲染数据 |
| `--view-name <name>` | 使用声明视图：其 region、相机（view/direction/eye/target/fit）与 style |
| `--all-views` | 渲染全部声明视图，每个声明的视图名作为产物前缀。同一个模型只生成一次、只差机位的视图只网格化一次 |
| `--focus <id>` | 按组件取景，保留附近上下文 |
| `--isolate a,b` | 只显示指定组件 |
| `--hide a,b` | 隐藏指定组件 |
| `--padding N` | focus 上下文宽度，默认 3 |
| `--cut axis:max` | 保留 `axis < max` |
| `--slice axis:min:max` | 保留 `min <= axis < max` |
| `--view iso\|top\|front\|side` | 未用声明视图时的临时相机 |
| `--style natural\|contrast` | 预览配色；声明视图的 style 会叠在其上 |
| `--vanilla-data DIR` | 静态预览读取本机基岩版 `Content/data` 内的原版资源包，包括版本分层和 `__brarchive` |
| `--resource-pack DIR` | 静态预览追加资源包目录，可重复，后面的资源包优先。加载地形贴图和 `models/` 下的模型 |
| `--name <slug>` | 产物名前缀，默认 `preview`；PNG 实际文件名为 `<产物名>-<机位>.png`，例如 `preview-iso.png` |
| `--background <color>` | 静态预览背景色，默认 `#eaf0f4`；接受 `#RGB` / `#RRGGBB`、`rgb(...)` / `rgba(...)` 和常见颜色名 |
| `--width/--height N` | 视口尺寸，默认 1280×960 |
| `--no-render` | 只生成网格，不渲染 PNG |
| `--ssaa 1\|2` | CPU 超采样，默认 1。2 表示宽高各加倍后取四个样本的均值，对整批视图生效；含超采样的单张画布最多 33,554,432 个样本 |
| `--no-title` | 隐藏静态预览标题 |
| `--no-legend` | 静态预览不绘制底部材料图例 |
| `--check` | 静态预览执行当前主模型检查，红框标错误、黄框标未知/警告，选区外不显示；不支持 watch/agent 或其他生成函数的视图 |
| `--light` | 启用方块光与天空光传播；**默认关闭**，开关会改变光照通道与着色 |
| `--ambient N` | 光照环境亮度下限，默认 0.18（范围 0–0.9） |
| `--exposure N` | 光照整体亮度倍率，默认 1（范围 0.4–2.5） |
| `--curve N` | 光照衰减曲线指数，默认 1.45（范围 0.6–3） |
| `--day N` | 天空光白天系数，默认 1（0=夜晚，1=正午；范围 0–1） |
| `--agent` | 常驻 agent 模式：等同 `--watch`，但页面无人用面板，且服务端机位与截图可脚本化 |
| `--watch` | 常驻交互预览；打印本机 URL，监听源码并局部更新网格 |
| `--connect` | 在预览的同一 HTTP 端口挂载 `/mc/` 连接桥（需要 `--watch` 或 `--agent`） |
| `--port N` | 常驻预览端口；默认 0 自动选择空闲端口 |
| `--watch-path <目录>` | 额外监听共享源码目录，可重复；需要 `--watch` |
| `--json` | 输出机器可读的渲染结果或指标 |

组件参数（`--focus/--isolate/--hide`）只对返回 `Components` 的建筑有效。`--agent` 和 `--watch` 用于交互式 Three.js 预览，不接受 `--ssaa` 或资源包纹理参数。

常驻模式示例：`bun dist/cli/index.js preview demo-arch --watch --port 4100 --view-name front`。
页面的机位下拉框可直接切换同一模型的声明机位和四个全景方向，不重新生成或下载网格。
需要不同 `build` 或裁切区域的声明视图会禁用并提示单独加载，避免把另一模型的机位误用于当前画面。
“开始巡览”会在可用机位之间平滑切换并停留；鼠标操作、Esc、窗口失焦会停止巡览。
WASD 前后左右移动，Q/E 升降，Shift 加速；速度滑块控制移动速度。这是观察移动，不做碰撞限制。
可命名保存最多 50 个机位、删除自存机位，并保存当前画面的 PNG；机位存放在当前浏览器本地。
“方块支持情况”展示当前区域实际出现的状态、数量和各环节结果，悬停查看具体原因，点击坐标定位示例方块。
打开输出的 `http://127.0.0.1:4100/`，拖动旋转、右键平移、滚轮缩放。热更新保留当前机位，
同一浏览器和端口刷新页面也会恢复机位；“重置机位”回到声明视图。按 Ctrl+C 停止服务。
常驻页面使用浏览器的 WebGL 后端；服务端 `/screenshot` 直接在进程内用 CPU 光栅化器生成 PNG，不启动浏览器。

默认递归监听该建筑目录内的 JS/TS/JSON。目录外的辅助代码需要 `--watch-path ./shared`。
每次重新启动短生命周期的生成进程，确保辅助模块不会因 ESM 缓存而过期；**模型仍全量生成**，
网格和浏览器几何体按区块增量更新。比较方块语义而非临时材质编号，修改影响的区块及相邻区块
才重新网格化；区域或配色变化会重新生成网格。区块数据直接从内存提供，每区块一个二进制请求，
没有逐区块磁盘文件。生成或网格失败时保留上次成功画面，修复源码后自动恢复。

`--watch` 选择一个视图，不支持组合 `--all-views`、`--list`、`--no-render`。静态 PNG 预览是另一条路径
（见上一节）：网格只在内存里交给渲染器，不落盘，也不需要常驻服务；同一命令内按内容与参数在进程内复用网格。
常驻预览同样不写磁盘网格缓存，全部材质与网格缓冲只在进程内复用。日志的 `meshMs` 包含区块比较、
网格与打包，`lightMs` 为本次光照修复，`totalMs` 还包含生成进程及模型传输；这些都不是游戏帧率或
浏览器显示耗时。

### agent 模式与脚本接口

`bun dist/cli/index.js preview <building> --agent --port 4100` 启动常驻服务，页面隐藏人工面板，
机位与光照完全由接口驱动。以下接口在 `--watch` 与 `--agent` 下都可用：

```powershell
# 状态：revision、status、error、views、support、metrics、lighting（含 day）、light、agent、pose、chunks 版本
Invoke-RestMethod http://127.0.0.1:4100/state

# 光照参数（实时生效，不重建）；light 字段切换光照传播（触发一次重建）
Invoke-RestMethod http://127.0.0.1:4100/lighting -Method Post `
  -Body '{"ambient":0.05,"curve":2}' -ContentType 'application/json'
Invoke-RestMethod http://127.0.0.1:4100/lighting -Method Post `
  -Body '{"light":true}' -ContentType 'application/json'

# 服务端机位：所有页面（含截图）跟随此视角
Invoke-RestMethod http://127.0.0.1:4100/camera -Method Post `
  -Body '{"eye":[113,178,78],"target":[98,70,110]}' -ContentType 'application/json'

# 截图：返回 PNG；可选 eye/target/ambient/exposure/curve/day/width/height，
# eye 缺省用当前机位；构建未就绪返回 409。直接由服务端 CPU 渲染，不启动浏览器。
Invoke-WebRequest "http://127.0.0.1:4100/screenshot?eye=113,178,78&target=98,70,110&day=0.15&width=1280&height=960" -OutFile shot.png
```

agent 的完整闭环：改建筑源码 → 服务自动增量重建（耗时取决于模型与环境）→
`POST /lighting` 调氛围（零重建）→ `POST /camera` 取景 → `GET /screenshot` 自查 → 再改。
`/screenshot` 与服务端渲染不依赖 Playwright、Chrome 或图形环境；构建未就绪返回 409。
截图直接逐区块消费常驻内存里的打包网格缓冲并流式送入光栅化器，不展开整场景网格副本，也不写磁盘缓存；
重复请求同一机位输出一致，源码修改后由增量重建更新对应区块，失败时保留上次成功画面。

### 预览光照

预览**默认不做光照**（平色、最快）。加 `--light` 或 `POST /lighting {"light":true}` 启用后，
计算两通道逐格光：**方块光**由萤石、灯笼等光源按注册表 `emitLight` 向外传播（空气每格衰减 1，
实心方块挡光，透光材质按 `filterLight` 衰减；营火熄灭、蜡烛未点燃、海泡菜死亡等状态例外不发光）；
**天空光**按高度图从上向下灌满露天格子（穿水与树叶按过滤值衰减），再从露天与阴影的交界向
屋檐、门洞、室内横向衰减。着色器取 `max(方块光, 天空光 × 白天系数)`，"白天"滑块在 0（夜晚）
到 1（正午）之间实时切换。方块光按变化增量修复；不透明度改变时重算受影响区块列及两圈邻列的天空光，区块拓扑改变时回退到完整计算。这是简化模型：没有材质纹理与体积光，用于判断明暗分布、屋檐阴影和
补灯位置，不等同游戏内画面。"环境亮度"不是天空光，它是预览专用的最低可见度下限
（类似游戏里的亮度/γ 设置）：遮光建筑（如封顶深井）的天空光本来就该是 0，井内亮度
只由光源加这个下限决定，想要深渊感就把环境亮度压到 0–0.05。

启用后可调（均不触发网格重建）：

- 常驻页面滑块：环境亮度、曝光、衰减、白天，实时生效；
- URL 参数携带初始值：`http://127.0.0.1:4100/?ambient=0.05&exposure=1.2&day=0.3`；
- 供 agent 与脚本使用的 HTTP 接口，改动即时同步到所有打开的页面：

```powershell
Invoke-RestMethod http://127.0.0.1:4100/lighting
Invoke-RestMethod http://127.0.0.1:4100/lighting -Method Post `
  -Body '{"ambient":0.05,"exposure":1.1,"day":0.3}' -ContentType 'application/json'
```

- 静态 PNG 用 `--light --ambient/--exposure/--curve/--day` 定格参数（不带 `--light` 即关闭）。

光照关闭时跳过光场计算；启用后首次构建计算完整光场。调亮度参数不重建网格，开关光照传播会触发重建。耗时随模型和运行环境变化；调整模型后可查看实时预览的 `/state`，其中记录光照和网格耗时。

## `bewright connect [--port N]`

启动本地 `/mc/` HTTP 与 WebSocket 连接桥，供基岩版 Addon 把游戏内能力暴露给本机脚本。只绑定 `127.0.0.1`，默认端口 `4100`；独立启动不加载预览器、网格器或 Three.js。

```sh
BEWRIGHT_TOKEN='<至少32字符的随机字符串>' bun dist/cli/index.js connect --port 4100
# 或复用预览服务同一端口：
BEWRIGHT_TOKEN='...' bun dist/cli/index.js preview demo-arch --watch --connect --port 4100
BEWRIGHT_TOKEN='...' bun dist/cli/index.js preview demo-arch --agent --connect --port 4100
```

- 必须设置环境变量 `BEWRIGHT_TOKEN`（至少 32 字符）；所有 `/mc/*` HTTP 请求和 `/mc/ws` WebSocket upgrade 都要带 `Authorization: Bearer <token>`。拒绝缺/错认证（401 `UNAUTHORIZED`）、跨源请求（403 `FORBIDDEN`）和同一时刻的重复 BDS 连接（409 `CONFLICT`）；服务不记录令牌。
- `preview --watch/--agent --connect` 复用同一 `node:http` server 和 `--port`；原有 `/state`、`/lighting`、`/camera`、`/screenshot` 等预览接口保持不变。未传 `--connect` 时不注册 `/mc/` 或 upgrade 处理，不加载连接桥。 `--connect` 仅用于可信本地建筑：预览仍会执行建筑源码，连接桥只负责鉴权与本机回环传输，不是沙箱或不可信代码隔离层。
- 任务只转发给当前 BDS 连接，不保存、不自动重放；断线会清理在途请求并以 `UNLOADED` 拒绝。WebSocket 帧上限 1 MiB，拒绝二进制帧（关闭 1003）；握手与 RPC 有超时，在途请求数有限（默认 8，超出返回 `BUSY`）。HTTP 请求体上限 128 KiB。

### 协议与接口

1. Addon 主动连接 `ws://127.0.0.1:<port>/mc/ws`（带 Bearer token），发送 `{type:'hello',version:1,session:string}`；服务端回复 `{type:'ready',version:1}`。
2. 服务端向 BDS 发送请求 `{type:'request',id:string,method,params}`（`id` 为独立关联 ID），BDS 返回 `{type:'response',id,ok:true,result}` 或 `{type:'response',id,ok:false,error:{code:string,message:string}}`。
3. HTTP 成功直接返回 `result` JSON（200）；失败返回 `{error:{code,message}}`（`INVALID` 400、`UNAUTHORIZED` 401、`FORBIDDEN` 403、`NOT_FOUND` 404、`CONFLICT` 409、请求体过大 `INVALID` 413、`BUSY`/`UNLOADED` 503、`TIMEOUT` 504）。请求/响应参数校验失败不会转发给 BDS。

| HTTP 接口 | 转发 method | params | 请求体 |
|---|---|---|---|
| `GET /mc/status` | 本地应答 | — | 无；返回 `{connected:boolean,session:string\|null}` |
| `GET /mc/players` | `players` | `{}` | 无 |
| `POST /mc/inspect` | `inspect` | 请求体 JSON | `{dimension:'overworld',min:[x,y,z],max:[x,y,z]}` |
| `POST /mc/build` | `build` | 请求体 JSON | `{id:string,program:string,origin:{x,y,z},dimension:'overworld',params?:Record<string,number>}` |
| `POST /mc/plans` | `plan` | 请求体 JSON | `BuildPlan` 清单或 `{plan, snapshot?, confirmOverwrite?}`（见 [BuildPlan](build-plan.md)） |
| `POST /mc/plans/:id/batches/:index` | `planBatch` | 请求体 JSON | 批次 JSON（`taskId`/`index` 匹配 URL） |
| `GET /mc/plans/:id` | `job` | `{id}` | 无 |
| `GET /mc/jobs/:id` | `job` | `{id}` | 无 |
| `DELETE /mc/jobs/:id` | `cancel` | `{id}` | 无 |
| `GET /mc/instances` | `instances` | `{}` | 无 |
| `GET /mc/instances/:id` | `instance` | `{id}` | 无 |
| `POST /mc/instances/:id/demolish` | `demolish` | `{id,replacement?,forceClear?,confirm?,operationId?}` | JSON `{replacement?, forceClear?, confirm?, operationId?}` |
| `POST /mc/instances/:id/restore` | `restore` | `{id,operationId?}` | JSON `{operationId?}` |
| `POST /mc/clear` | `clear` | `{box,confirm,operationId?}` | `{box:{min,max},confirm:true,operationId?}` |
| `GET /mc/operations/:id` | `operation` | `{id}` | 无 |
| `DELETE /mc/operations/:id` | `cancelOperation` | `{id}` | 无 |

`/mc/*` 之外不接管任何预览路径；连接桥本身不连接 `server-net`，网络访问只存在于本机回环端口。

## `bewright plan <building>`

在本地用 Bun 执行建筑源码生成模型，经 `compileBuildPlan` 编译为版本化 `BuildPlan` 与放置计划批次；`--dry-run` 只编译，否则通过本机 `/mc/` 连接桥上传（只传清单与批次，不传 TS/JS 源码）。完整契约、策略与校验见[BuildPlan 与在线施工计划](build-plan.md)。

```sh
bun dist/cli/index.js plan my-building --origin 10,64,20 --param height=4 --output out/plan --dry-run
BEWRIGHT_TOKEN='...' bun dist/cli/index.js plan my-building --origin 10,64,20 --task-id my-task-1 --port 4100
```

| 选项 | 说明 |
|---|---|
| `--origin x,y,z` | 模型局部 `[0,0,0]` 的世界落点（必填） |
| `--param k=v` | 建筑参数（可重复） |
| `--task-id ID` | 固定任务 ID；缺省随机 UUID，上传前打印 |
| `--seed N` | 记录的计划种子，默认 0 |
| `--verification MODE` | `full`（默认）/`sample`/`auto`/`none`；服务端可要求更严格，不低于服务端配置 |
| `--block-policy JSON` | 声明式方块策略元数据，默认 `{"preset":"default"}`；实际写入按 Addon 配置策略 |
| `--url URL` / `--port N` | 连接桥地址，默认 `http://127.0.0.1:4100/mc` |
| `--batch-bytes N` | 单批 canonical JSON 字节预算，默认 90000；超限自动拆区域 |
| `--snapshot` | 请求写入前捕获完整施工前快照，供之后 `restore` 使用 |
| `--overwrite` | 显式确认覆盖冲突实例；仍需服务端 `overwrite` 权限，默认关闭 |
| `--wait-ms N` | 上传后按原任务 ID 轮询上限，默认 30000；`0` 不轮询 |
| `--output DIR` | 同时写出 `plan.json` 与 `batch-NNNN.json` |
| `--dry-run` | 只本地编译和写出，不访问连接桥 |
| `--json` | 输出机器可读结果 |
| `--content DIR` | 额外建筑发现根（可重复） |

上传需要 `BEWRIGHT_TOKEN`。超时/断线只查询原任务 `GET /mc/jobs/:id`，不会自动换 ID 重发。退出码：完成 `done` 为 0，失败/取消/等待超时为 1，用法或配置错误为 2。

## `bewright instances` / `instance` / `demolish` / `restore` / `clear`

实例管理命令通过已鉴权 `/mc/` 连接桥操作在线计划写入后保存的实例记录；完整语义与安全规则见[Addon 实例管理核心](addon-instances.md)。

```sh
bun dist/cli/index.js instances --port 4100 --json
bun dist/cli/index.js instance <taskId> --port 4100 --json
BEWRIGHT_TOKEN='...' bun dist/cli/index.js demolish <taskId> --port 4100 --wait-ms 30000
BEWRIGHT_TOKEN='...' bun dist/cli/index.js demolish <taskId> --force-clear --confirm --port 4100 --wait-ms 60000
BEWRIGHT_TOKEN='...' bun dist/cli/index.js restore <taskId> --port 4100 --wait-ms 30000
BEWRIGHT_TOKEN='...' bun dist/cli/index.js clear --min 0,0,0 --max 16,8,16 --confirm --port 4100
```

- `instances` 列出实例摘要；`instance <id>` 显示记录格数、快照状态与停止原因。
- `demolish <id>` 默认仅移除该实例实际记录且当前状态匹配的格；玩家修改、归属未确认/未知、快照证明施工前已有同种方块及保护区格会跳过并在结果 `skippedByReason` 报告。`--replacement JSON` 可替换为其他方块状态（默认显式空气），`--operation-id ID` 固定操作 ID（同 id+同请求幂等）。
- `demolish <id> --force-clear --confirm` 是显式 opt-in 整盒强拆：使用实例实际写入的半开 `bounds`，按 16×16 区块列分块（单块 ≤32,768 格、缓存 air permutation）调用原生 `fillBlocks`，不逐格读取/验证；**会删除包围盒内全部方块，包括不属于该实例的额外内容，且不可恢复**，CLI 会先在 stderr 输出警告。需要服务端独立 `clear` 权限（不是 demolish 权限的替代）、`--confirm`，不能与 `--replacement` 同用；服务端拒绝越界/保护区/体积超限/活动任务/其他实例冲突。成功终态 `result={kind:'force-clear',mode:'force-clear',box,totalCells,writtenCells,fillCalls,ticks,status:'demolished',remainingCells:0,readCells:0,verifiedCells:0,warning}`，实例状态变为 `demolished`、记录清空；取消/失败恢复原状态并保留归属，仍释放租约。
- `restore <id>` 要求实例存在完整 `snapshot.state='complete'` 且不含无法还原的特殊数据；无快照或不完整在创建操作前拒绝。恢复逐格比对当前状态，跳过冲突并报告。
- `clear` 是独立授权快速清场：不依赖实例或快照、不恢复原状，按 16×16 区块列/单块 ≤32,768 格分块原生写显式空气（不逐格读取/验证，默认每 tick 最多 32,768 格）；必须在 Addon 服务端单独开启 `clear` 权限，并在命令行传 `--confirm`（请求体 `confirm: true`）。`--min`/`--max` 为半开范围且必须在 `bewrightBounds`/`heightRange` 内、不触碰保护盒、不与任何实例/活动任务重叠；体积受 `maxClearCells` 限制；相同 `operationId`+相同请求幂等，重复清同一 box 空气幂等。
- 操作默认等待终态（`--wait-ms N`，默认 30000；`0` 只提交不轮询），`--poll-ms N` 控制轮询间隔；超时只查询原操作 `GET /mc/operations/<id>`，不会重复提交。退出码：`done` 为 0，`failed`/`cancelled`/等待超时为 1，用法或配置错误为 2；失败终态在结果中给出 `error.code/message` 与 `partial` 信息。

## `bewright export <building> --edition bedrock|java`

```powershell
bun dist/cli/index.js export demo-arch --edition bedrock --output out/demo-arch.mcstructure
bun dist/cli/index.js export demo-arch  --edition java --name "拱门" --seed 71329
```

- `bedrock`：默认写到建筑的 `output/bedrock/`，`--output` 可直接指定单文件路径。默认执行建筑 `check()`，用 `--no-check` 跳过。`--structure-version 1|2` 选结构布局版本，默认 `1`。`2` 使用 IntArrayTag，可省略空第二层，要求 Bedrock 26.50（1.26.50）及以上。
- `java`：默认在建筑的 `output/java-worlds/<id>/` 生成 Anvil 存档。`--output` 指定世界目录，或用 `--worlds-dir` 指定 saves 目录。用 `--folder` 可另存一个版本。

导出默认只打印结果路径。Bedrock 建筑导出只生成、检查和编码，不构建预览网格。`export` 和 `build --export` 遇到阻断诊断时退出 1，不覆盖已有模板。`--json` 输出机器可读结果，Bedrock 的 `--report` 可保存构建元数据。

库调用可用 `bewright/structure` 的 `openMcstructure(bytes)` 检查尺寸、原点、摘要、图层、实体及方块位置记录。`copyBytes()` 返回一份原样副本；普通模板可用 `toModel()` 转成局部坐标模型，保留显式空气与 VOID。含特殊记录或未知字段的模板可以检查和原样交付，不能直接转换成普通可编辑模型。重新编码仍使用目标版本方块注册表。

只有 Java `export` 不执行 `check()`；Java 也没有 `--dry-run`。Java 计划请用 `import --edition java --dry-run`，验收直接在客户端加载。

## `bewright import <building> --edition bedrock|java`

写入 Bedrock 世界（新建或追加），或导出 Java 存档。

```powershell
bun dist/cli/index.js import demo-arch --new-world "验收世界"
bun dist/cli/index.js import demo-arch --world worlds/test/existing --origin "0,64,0" --dry-run
bun dist/cli/index.js import --file examples/demo-arch/output/bedrock/demo-arch.mcstructure --world worlds/test/existing
bun dist/cli/index.js import demo-arch --edition java --new-world "拱门验收"
node ./node_modules/bewright/dist/cli/index.js import ../my-arch --local --dry-run
node ./node_modules/bewright/dist/cli/index.js import ../my-arch --local
```

> PowerShell 会把裸写的 `0,64,0` 拆成三个参数，坐标一律加引号：`--origin "0,64,0" --spawn "0,-59,0"`。
> 值以负号开头时（例如 `--origin "-256,0,-256"`）解析器会把它当成下一个选项，改用等号形式：`--origin="-256,0,-256"`。

| 选项 | 说明 |
|---|---|
| `--world DIR` | Bedrock：追加已有世界并备份；Java：指定新世界输出目录，必须不存在 |
| `--local` | 单建筑使用其 `output/bedrock-worlds/` 或 `output/java-worlds/`。清单模式使用工作区的 `worlds/bedrock/` 或 `worlds/java/`。仅提供 `--file` 时使用工作区的 `worlds/bedrock/` |
| `--worlds-dir DIR` | 新世界所在的根目录：Bedrock 为 `minecraftWorlds`，Java 为 `saves` |
| `--new-world NAME` | 新世界显示名 |
| `--folder NAME` | 新世界文件夹名 |
| `--origin x,y,z` | Bedrock 放置原点。默认 `0,64,0`，使用 `--local` 时默认 `0,-60,0`。未旋转的普通单层 v1 `--file` 支持非区块对齐的整数原点；含实体、方块位置数据或额外层的文件，以及旋转或直接建模导入，仍须 x/z 按 16 对齐 |
| `--seed N` | 新世界种子；单建筑 Bedrock/Java 新建世界使用，清单模式缺省取清单的 `seed` |
| `--spawn x,y,z` | 新世界出生点。Java 默认取建筑声明。Bedrock `--local` 在未旋转且有可用的建筑出生点时换算坐标，否则在平地上从原点向西两格出生。Bedrock 其他模式默认 `0,-60,0` |
| `--rotation 0\|90\|180\|270` / `--dimension 0\|1\|2` | Bedrock 放置旋转与目标维度；镜像仅公共写入 API 支持，CLI 无 `--mirror` |
| `--file FILE` | 直接放置已有 `.mcstructure`；只接受布局版本 1（v2 文件请用 `--structure-version 1` 重新导出，或改用不带 `--file` 的直接写入） |
| `--only ID[,ID...]` | 清单模式：只写入选中的放置项，可重复或逗号分隔 |
| `--except ID[,ID...]` | 清单模式：排除放置项，可与 `--only` 组合 |
| `--backup-dir DIR` | 写入已有世界前把整档备份到 DIR，默认放在世界同级的父目录 |
| `--skip-verify` | 写入已有 Bedrock 世界时跳过逐格回读；覆盖统计仍执行，清单模式仍生成存档保留报告。新建世界与 `--file` 不回读 |
| `--dry-run` | 预演并打印 JSON。单建筑 Bedrock 只解析放置计划，清单模式会生成并校验组合模型 |
| `--json` | 输出完整写入结果，默认只打印世界路径 |
| `--report FILE` | 保存写入记录到指定文件 |
| `--force` | Minecraft 正在运行时仍继续 |

单建筑 Bedrock 正式导入会在创建新世界前生成模型、推导墙状态并校验写入方块和锚点。初始化或写入阶段失败可能留下部分存档。`--file` 提前检查文件和锚点。单建筑 Java 的 `--dry-run` 会生成模型，正式写入时才编码。

单建筑 Bedrock 导入按 `tiles.placement.batchSize` 的 X/Z 边长分批写入。Bedrock 的 JSON 结果用 `placedBlocks` 统计实际写入格数，含显式空气。`regionCells` 是写入器放置包围盒的体积，含未设置格。 [分片契约](buildings.md#分片-tiles)

单建筑 Java 导入保留模型坐标。需要执行建筑 `check()` 时，先对所用建筑运行 `build`。

> 单建筑 Bedrock **只在追加已有世界（`--world`）时默认逐格回读**；`--skip-verify` 跳过它。新建世界、`--local` 和 `--file` 不回读，写入完成后直接进游戏验收。世界表现异常（方块缺失、围栏/墙连接不对等）需要逐格定位时，用 `bewright world inspect` 查看区域，或用 `bewright export region` / `readWorldBlocks` 回读后自行比对。
>
> 清单模式写入**已有 Bedrock 世界**时默认对比：`worldOverwrites` 列出目标格当前方块与模型不一致的情况（按方块名统计，`matched` 为已经一致的格数，空气不计入覆盖），`verification` 给出写入后的逐格回读，`preservation` 对比 `level.dat` 哈希与玩家记录键。写入时这两份报告来自同一次写入：覆盖统计在写入器读取待合并区块时顺手完成，校验在每批提交后回读该批区块。`--dry-run` 只做分析、不写入；`--skip-verify` 只跳过回读，覆盖统计与保留报告仍生成。对比全程不导出 `.mcstructure`，写入前世界必须处于关闭状态。

### 用清单导入多个建筑和模板

把建筑、模板及其落点写到仓库根目录的 `tour.json`：

```json
{
  "name": "双拱门游览",
  "spawn": [14, -59, 3],
  "seed": 7,
  "placements": [
    { "id": "west", "building": "demo-arch", "origin": [10, -60, 2] },
    { "id": "east", "building": "demo-arch", "origin": [96, -60, 7], "rotation": 90 }
  ]
}
```

- `name` 和 `spawn` 必填，`seed` 默认是 0。新世界可以用 `--new-world`、`--spawn` 和 `--seed` 覆盖这些值。
- `id` 是清单中唯一的放置名称，可用重复的 `--only ID` 或逗号列表 `--only a,b` 选中多项，仍按清单顺序执行；`--except a,b` 排除放置项。每项必须且只能指定 `building` 或 `template` 之一。`building` 可填建筑 ID、相对于清单的建筑目录或 manifest 路径。`params` 可选，格式为 `{"参数名": 值}`，仅用于 `building`；`template` 指向相对于清单所在目录的普通 `.mcstructure` 文件，不能设置 `params`。
- `origin` 是旋转后放置边界的最小坐标，模板内嵌的 `structure_world_origin` 被忽略。x/z 使用 32 位整数，一格为单位。`rotation` 为 0、90、180 或 270，俯视顺时针，默认 0。清单写入主世界，Y 范围为 -64 到 319。Bedrock 使用建筑声明的放置区域或模板尺寸，Java 使用建筑的 `bounds` 或模板尺寸。
- 模板必须不是含特殊数据或多层的结构：含实体、`block_position_data`、第二层方块内容或未知字段时拒绝进入可编辑布局；未选中（例如被 `--only`/`--except` 排除）的模板不会被读取。模板显式空气会清除对应格，VOID（未设置）保留原方块或下层；加 `--skip-air` 可忽略所有显式空气。Java 导入模板时经现有方块转换，无法表示的状态会报错。建筑未设置的位置保留原方块，显式空气会清除方块。重新导入会应用当前源码和模板写出的方块，缩小建筑或模板后若要清理旧方块，需在来源中为旧位置明确写入空气。
- 叠放由 `conflict` 和每项 `priority` 决定，默认 `overwrite`。`conflict: "error"` 拒绝任何有效格重叠（包括显式空气，优先级不同也一样）；`conflict: "keep"` 和 `"overwrite"` 都先由高优先级获胜，优先级相同时分别由先列和后列的实例获胜。

```powershell
bun dist/cli/index.js import --layout tour.json --local --folder tour-test --dry-run
bun dist/cli/index.js import --layout tour.json --local --folder tour-test
bun dist/cli/index.js import --layout tour.json --world worlds/bedrock/tour-test --only east
bun dist/cli/index.js import --layout tour.json --world /path/to/existing --only cafe,promenade,poolrooms --backup-dir /data/backups --dry-run
bun dist/cli/index.js import --layout tour.json --local --folder tour-rebuilt
bun dist/cli/index.js import --layout tour.json --edition java --local --folder tour-java
```

清单的 `--dry-run` 会生成组合模型。每项的 `overlaps` 统计覆盖前列实例的格数，顶层的 `explicitAir` 统计最终模型里的显式空气。已有 Bedrock 存档在写入前整档备份一次，写入失败时错误会给出备份路径。Java 需要新存档目录。Bedrock 写入由纯 TypeScript 存档层完成，无需额外构建步骤。

## 持续开发已有 Bedrock 地图

用一个具名目标绑定当前工作区中的布局和具体存档。初次接入已有地图时，先确认清单落点与存档对应，再用作为生成参照的源码建立基线。对已有地图，`--adopt` 保留所有现场改动，只记录当前源码各实例的生成结果。

```powershell
bewright target add dev --layout layouts/tour/layout.json --world worlds/bedrock/tour
bewright diff dev --only east
bewright deploy dev --adopt

# 修改建筑源码后
bewright deploy dev --only east --dry-run
bewright deploy dev --only east
bewright deploy dev
```

只有一个已注册目标时，`deploy` 和 `diff` 可以省略目标名。`bewright target list` 列出已注册目标。`--only` 接收清单中的实例 ID，支持逗号和重复参数。只选部分实例时，未选实例沿用上次部署的内容和优先级。修改实例列表、顺序、优先级或叠放策略时需要整图规划。

`import --layout`、`deploy` 和 `diff` 采用同一套叠放规则。`conflict: "error"` 会拒绝任何有效格重叠，优先级不同也一样。`conflict: "keep"` 和 `"overwrite"` 都先比优先级；同级时分别由先列和后列的实例获胜。

旧版基线按保存顺序解释。若按当前优先级和叠放规则计算会改变旧基线的方块或归属，自动迁移会停止并报告位置。可用 `bewright deploy dev --accept-legacy-order --dry-run` 按历史顺序作基准预演整图迁移；预演不会更新基线。

部署比较上次源码结果、本次源码结果和存档当前方块。只写源码变更的位置，已有存档独有的改动默认保留。如果同一位置的新源码与存档改动不同，默认在写入前停止。可以重新修改源码，或者用 `--on-conflict keep-world` 保留所有冲突位置、部署其余变更，或用 `--on-conflict use-source` 在冲突位置采用源码。两种选择均推进源码基线。`--dry-run` 不写地图或基线，冲突阻断返回退出码 1。

源码显式写空气会清理原方块。源码改为不写某格时，若有下层实例，部署会重新露出下层。否则默认解除管理并保留原值，显式使用 `--clear-removed` 才会计划清理，并仍检查冲突。被解除管理的旧建筑不会在下一次部署时被自动清理。

部署前要关闭 Minecraft 或 BDS 中的目标世界。实际有方块写入时会先整档备份，默认在 `.bewright/backups/<目标名>/`，也可用 `--backup-dir` 指定位置。写入器会在持有世界写句柄时重新校验待写格，遇到方块实体或副层方块时中止。成功回读验证后才替换源码基线。存档或设备故障导致写入中断时，可在关闭世界后检查备份，或用原来的源码变更重新预演。目标配置和基线位于本地 `.bewright/targets/`，请将 `.bewright/` 排除在 Git 之外。

```powershell
bewright diff dev --only east --report east-diff.json
```

`diff` 将存档主层方块与当前源码比较，按改名或改状态、缺块、显式空气被占用、源码未管理等类别统计。报告样本附带世界坐标、归属实例及反向变换到建筑源码的局部坐标。`--limit N` 控制每类样本数，`--json` 输出 JSON，`--report FILE` 将结果保存到文件。差异比较和部署规划通过管道读取方块调色板和索引，部署写入器在持锁期间校验写入的方块及状态。当前工作流支持主世界的主层方块。游戏加载和游玩仍需实机验收。

### 按需将存档区域导出为结构文件

需要单独交付一个结构文件或用外部工具检查时，使用 `export region`。它导出主层方块及状态，产物为分片 `.mcstructure` 和记录半开世界坐标的 `manifest.json`。只有一个已注册目标时可以省略目标名。

```powershell
bewright export region dev --only east --output artifacts/east-structure
bewright export region dev --min '100,-60,200' --max '120,-40,220' --output artifacts/detail
```

### 只读检查任意已有世界区域

不需要注册部署目标时，用 `world inspect` 直接读取已有 Bedrock 存档中的一个小区域，加 `--output DIR` 可输出 `report.json` 和俯视 `top.svg`。参数使用半开世界坐标 `--min X,Y,Z --max X,Y,Z`，`--dimension` 支持 `0|1|2`，`--output DIR` 不能位于世界目录内或已存在。报告会标记实体、方块实体、待定刻、副层与无法解析的记录，并明确声明结果不是无损写回来源。加 `--views` 会额外写出等距、去顶内部和立面切片三张 PNG，可用 `--cut-y Y` 与 `--section-z Z` 选择切面坐标。详见[区域只读检查](region-inspection.md)与[通用区域三视图](region-views.md)。

```powershell
bewright world inspect --source /path/to/world --min 436,-4,436 --max 452,20,452 --output artifacts/spawn
bewright world inspect --source /path/to/world --min 436,-4,436 --max 452,20,452 --output artifacts/spawn-views --views --cut-y 8 --section-z 444
```

### 对已有世界副本执行局部修改

`world edit` 从只读源存档生成一个明确的新副本，并在写入前检查预期方块与特殊数据。默认 dry-run 只打印差异，不复制也不写入；`--apply --output` 后才复制到新目录、写入并回读验证改动、邻近/保护区和源存档不变；已应用的格重放为无操作。规格和完整示例见[已有世界局部修改](local-edit.md)。

```powershell
bewright world edit --source /path/to/source --spec edit.json --json
bewright world edit --source /path/to/source --output /path/to/new-copy --spec edit.json --apply --json
```

## `bewright pack --layout FILE`

从地图清单生成可编辑的源码 ZIP。包内的 `layout.json` 保留位置、旋转、参数、出生点和种子，以及 `conflict` 叠放策略，并使用相对于包根的建筑和模板路径。`source/` 保留建筑目录、目录内的资源、入口递归引用的本地 ESM 模块路径，以及清单引用的模板文件。模板必须位于 `--root` 指定的包根内，按原字节逐字节复制，`template` 路径改写为相对包根的新位置。`README.md` 给出重建命令。

```powershell
bun dist/cli/index.js pack --layout tour.json
bun dist/cli/index.js pack --layout tour.json --output artifacts/tour.zip --include ./shared/data
```

| 选项 | 说明 |
|---|---|
| `--output FILE` | ZIP 路径，默认 `artifacts/<清单名>-source.zip`；配置了 `outputRoot` 时为 `<outputRoot>/packages/<清单名>-source.zip`。清单名为 `layout.json` 时取所在目录名 |
| `--root DIR` | 包中源码路径的基准目录，默认当前工作区。建筑、模板和本地引用须位于这个目录内 |
| `--include PATH` | 额外文件或目录，可重复。用于代码运行时读取的外部资源、计算得到的模块路径等 |
| `--content DIR` | 额外的建筑发现根，可重复 |
| `--json` | 打印路径、实例数、建筑数、模板数、包体积和识别到的外部模块引用 |

建筑的 `output/`、`node_modules/`、本机配置和环境文件不会进入 ZIP。包会保留 Node 的模块类型。如果源码依赖自定义包导入别名或额外的 npm 依赖，可以用 `--include` 补充所需的包配置和文件，接收方在构建前安装所需依赖。

解压后，修改 `source/` 里的建筑源码，或在包根的 `layout.json` 调整摆放位置。接收方从包根运行以下命令。使用本地安装时，可以把 `bewright` 换成 `node <BEWright 安装目录>/dist/cli/index.js`。

```powershell
bewright import --layout ./layout.json --local --dry-run
bewright import --layout ./layout.json --local --folder tour-rebuilt
```

写入存档由纯 TypeScript 的 `@bewright/leveldb` / `@bewright/world/bedrock` 完成，不需要 Rust/Cargo 或额外写入器构建。

## `bewright blocks`

```powershell
bun dist/cli/index.js blocks --search log --limit 10
bun dist/cli/index.js blocks --report  # 写 artifacts/block-coverage.json
bun dist/cli/index.js blocks --name oak_stairs --states '{"weirdo_direction":2,"upside_down_bit":true}'
bun dist/cli/index.js blocks --names stone_bricks,glass_pane,wooden_door,lantern --compact
bun dist/cli/index.js blocks --building demo-arch --compact --report
```

`--name` 使用固定注册表默认值补全省略的状态；非法状态也会列出失败原因。`--names a,b,c` 批量检查多个逗号分隔方块；`--compact` 以一行一方块的紧凑表格输出，便于快速浏览。
`--building` 检查建筑实际放置的完整状态，不包括没有使用的调色板条目，附带数量与示例坐标；
支持 `--content` 和 `--param`。`--behavior-pack DIR` 可重复，先注册行为包中的自定义方块，再检查名称或建筑。`--report` 将结果保存到 `artifacts/block-coverage.json`。
普通 `blocks --search` 查询也会在每个默认方块中附上 `support`。

结果分别列出注册表校验、`material()` 简便选材、预览几何、通行碰撞、基岩状态编码和 Java 状态转换。
各列直接调用当前实现，不维护额外的支持白名单。简便选材失败不会被当作预览失败；
Java 的 `mapped` 仅表示转换器接受该状态，不表示客户端兼容性已经验收。
基岩编码支持也不包含方块实体数据、世界写入或游戏内验证。

## `bewright registry generate|verify`

```powershell
bun dist/cli/index.js registry generate           # 从 minecraft-data 重建 packages/blocks/src/generated/bedrock-registry.json
bun dist/cli/index.js registry verify             # 导出 gallery + 全部默认状态（v1/v2 各一份）并独立回读
```

## `bewright clean`

默认 dry-run。`--apply` 会实际删除；仅在清理属于当前任务范围、已核对目标路径时使用，尤其是包含游戏存档的 `--game`。

```powershell
bun dist/cli/index.js clean               # 统计可重建缓存和 artifacts/ 内超过 24 小时的临时文件
bun dist/cli/index.js clean --apply       # 清理上述范围
bun dist/cli/index.js clean --artifacts --apply
bun dist/cli/index.js clean --worlds      # 另外列出本地世界和备份
bun dist/cli/index.js clean --game --keep 1
bun dist/cli/index.js clean --game --keep 1 --force
bun dist/cli/index.js clean --no-cache --no-tmp
```

`--game` 只识别带有效 BEWright 创建标记的世界。`--no-cache` / `--no-tmp` 缩小默认扫描范围；`--force` 允许在 Minecraft 运行时执行 `--game --apply`，只在前述路径已核对时使用。

## 工作区配置

`blockwright.config.json` 可以提交并共享。机器专用的存档路径可记在同目录的 `blockwright.local.json`，由工作区的 Git 忽略规则排除。本地配置按版本覆盖 `worldDirectories`，并可覆盖 `contentRoots`。`BLOCKWRIGHT_CONFIG` 可直接指定一份配置。配置内的相对路径从该文件所在目录解析。

可以复制 [建筑项目范本](../examples/building-project/README.md)，也可以在自己的项目里用下面的配置把源码与生成产物分开。

```json
{
  "sourceRoot": "src/buildings",
  "outputRoot": "dist"
}
```

`sourceRoot` 同时供建筑发现与 `init` 使用，缺省时为 `buildings`。`outputRoot` 把预览、结构、诊断和单建筑导出的存档按类型及建筑 ID 写到统一目录，例如 `dist/previews/demo-arch/`。源码包放在 `dist/packages/`。显式指定的输出位置优先。已有地图的位置由部署目标指定，缓存使用工作区的 `cache/`。

## 环境变量

| 变量 | 作用 |
|---|---|
| `BLOCKWRIGHT_CONTENT_PATH` | 额外内容根，系统路径分隔符分隔 |
| `BLOCKWRIGHT_CONFIG` | 配置文件路径，默认 `blockwright.config.json` |
| `BLOCKWRIGHT_WORLDS_DIR` | Bedrock 存档根的兼容变量；专用变量优先 |
| `BLOCKWRIGHT_JAVA_WORLDS_DIR` | Java `saves` 目录 |
| `BLOCKWRIGHT_BEDROCK_WORLDS_DIR` | Bedrock `minecraftWorlds` 专用存档根 |
| `BEWRIGHT_FONT` | 非 ASCII 标注使用的字体文件路径；省略时自动查找系统中文字体 |
| `BLOCKWRIGHT_DEBUG` | 打印错误堆栈 |

Windows PowerShell 下推荐直接用 `bun dist/cli/index.js ...`（或 Node.js 23.6+ 下的 `node dist/cli/index.js ...`）；需要调用全局启动器时可使用 `bewright`。
