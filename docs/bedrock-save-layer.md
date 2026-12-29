# Bedrock 存档层（纯 TypeScript）

本阶段把原本依赖 Rust `tools/blockwright-world` sidecar 的 Bedrock 存档能力迁入工作区库，默认构建、测试和运行都不再需要 Cargo、Rust 工具链或平台二进制。实现范围只覆盖当前 BEWright 命令和测试实际使用的读写路径。

- `@bewright/leveldb`（`packages/leveldb`）：无工作区依赖的纯 TypeScript LevelDB 快照读取、扫描与受检离线批量写入；WAL 打开时按块流式扫描并只记录键序列、删除标记和值片段位置，读取值时按需访问日志文件。
- `@bewright/world/bedrock`（`packages/world/src/bedrock`）：Bedrock 区块/子区块/群系高度图编解码、世界写入与回读、区域元数据检查、副本局部编辑、存档保留诊断和新建世界；BEWright `Structure` 写入按目标区块列流式合并与提交。
- `src/targets/bedrock/*`：保留原有命令和库的导出入口；除 `deployment.ts`、`region.ts` 外大多是 `@bewright/world/bedrock` 的薄转导。`region.ts` 继续组合 `@bewright/preview` 的 SVG 渲染；`deployment.ts` 保存布局、目标绑定和部署策略。

## 能力范围

### `@bewright/leveldb`

已实现且被当前命令使用的能力：

- 离线只读打开：`CURRENT`、原生 `MANIFEST-*`（版本编辑逐条重放，包括增删表、log/next-file/last-sequence），以及旧 `BWLDBMAN1` 自定义清单的读取；损坏/缺失/不支持分别返回 `corrupt`、`not-found`、`unsupported` 错误类别。
- 表文件：原生 LevelDB `.ldb`/`.sst` 的 48 字节 footer、block handle、数据/index block 前缀压缩解码；压缩类型 0（无）、1（Snappy 原始块解码）、2（zlib）、4（Bedrock 原始 deflate）；校验 masked CRC32C。
- WAL：32 KiB 物理块、7 字节记录头、分片/重组的 LevelDB 日志记录、CRC32C 校验、`WriteBatch` 编解码；读取清单 `logNumber` 及以上的 `.log` 文件并把所有记录叠加在表之上。打开时用流式块扫描校验全部日志分片并建立紧凑索引（每键最新 sequence、删除标记、逻辑记录及物理片段位置），不一次性读入整个 WAL，也不把值复制到内存 overlay；点查或扫描命中时按片段偏移从文件读取对应值，单个大 `WriteBatch` 或跨 32 KiB 块的值也能正确重组。
- 可见性：点查 `get`/`getMany` 和范围/前缀扫描 `scanRange`/`scanPrefix` 使用同一合并逻辑，按内部键中的 sequence 取最高可见版本；删除标记（tombstone）会遮蔽旧版本；支持同一键跨多张表/多层及多个 WAL 文件存在。扫描按范围读取需要的块和 WAL 值，不会在只需要小区域时载入整库；WAL/overlay 键列表按需排序并缓存，供多次前缀扫描复用。
- 有界缓存：默认 32 MiB 解压块 LRU 缓存（`cacheSize` 可配），表文件按需打开。
- 写入：`commit` 只把 `WriteBatch` 追加到当前 WAL、把更新后的 `last_sequence` 作为版本编辑追加到当前 MANIFEST。已有表文件和原有字节保持不变，真实 LevelDB 读取器可正常重放。默认 `verify: true` 会重新打开数据库逐项校验逻辑可见值（同样走按需 WAL 读取，不复制整个 WAL）；也可用 `verify: false` 配合上层回读。`trackOverlay` 默认保留句柄内新提交值，批量写入路径可显式关闭。支持 put/delete。
- 新建数据库 `create` 写出标准 `MANIFEST-000001`、`CURRENT` 与空 `000001.log`。

明确省略（当前不使用）：

- 通用在线并发写/跨进程锁/多进程事务、在线修复、自动压实和表写入器（当前写入只追加 WAL+清单）。
- 旧 `BWLDBTBL1` 自定义表只能读用于兼容，不能新建自定义数据库。
- 与 Minecraft 无关的通用 KV API 或额外查询接口。

### Bedrock 世界适配（`@bewright/world/bedrock`）

- 区块键：Overworld（8+1/2 字节）与 Nether/End（12+1/2 字节）键编码/解码，支持负坐标、跨区块盒和缺少区块/子区块（读作空气）。
- 子区块：读取 paletted v8/v9/v1，写出 v8；保留原调色板条目字节（未改动的调色板条目原样保留），对写入格按 Bedrock 存储顺序 `x*256+z*16+y` 打包位宽；旧版子区块/legacy terrain 或无法解析格式按 `unsupported` 报错，不按空气处理。
- 写入语义：`Structure` 的显式空气清除目标方块，VOID 不发出记录因而保留原方块/地形；未触及的副层在合并时保留，写入的格清除该格副层。写入更新受影响子区块、`Data3D`/`Data2D` 内的 256 列高度图、`FinalizedState=2`，对缺少 `Version` 的受影响区块补一个当前/默认（42）版本字节。保留原 biome 存储内容，只替换高度图列。
- BEWright 流式写入：`writeStructureToWorld` 先按区域收集 palette/ID 并校验方块状态，再把源 `Structure` 的 16³ 区块按目标世界区块列（含旋转/镜像的 chunk 锚定映射）分组；逐列现场构造唯一的 `AccChunk`、合并现有区块记录、编码子区块和高度图，按小批次追加提交。任一时刻只保留一个区块列的累加器和少量待提交操作，不把整栋建筑复制成 `WriteCellList`，也不同时建立所有区块列的累加器；内存与建筑格数基本脱钩（以区块列/批次为界）。`verify` 同样按列流式重建比较，不保留整栋建筑的第二个累加器集合。大模型的 palette NBT 编码结果复用一次缓存。所有语义（显式空气、VOID、副层、高度图、版本、方块实体、旋转/镜像、报告、备份、expected 复验与失败处理）与通用写入共用同一列处理逻辑。
- 通用路径保留：`writeCellsToWorld` 仍接受数组或 `WriteCellList` 的任意 `CellSource`，用于对齐原始 `.mcstructure` 放置、未对齐普通 v1 转换放置、`analyzeDirectStructureInWorld` 的旧接口以及需要显式列/格列表的调用方；其语义、逐格坐标校验与参数与流式路径一致。流式特殊路径只由 BEWright 模型写入/校验使用，不改变通用 API 或 `.mcstructure` 原始放置行为。
- 叠加/替换：支持直接模型写入（`writeStructureToWorld`）、对齐/非对齐原始 `.mcstructure` 放置（对齐只接受 v1，非对齐只接受普通单层 v1 且会补齐区块对齐的 VOID 边界）、旋转/镜像的坐标和方块状态变换、`--skip-air` 由上层布局处理；原始结构中的 `block_position_data` 方块实体记录会在目标区块合并（同坐标替换），实体列表与原 sidecar 一样不放置。
- 检查与报告：`reportOverwrites` 按写入格统计匹配/不同/空气并给出最多 16 个样本；`expect`（通过 `expectedFile` 临时载荷）在备份/写入前只读复验旧值，拒绝替换方块实体、副层方块、legacy terrain 或非 paletted 子区块，并拒绝过期计划；expected 文件按批读取并在有限区块缓存（8 个区块）内复验，避免解析成整份对象数组或缓存整张地图的区块。`verify` 在写入后重新打开数据库逐格回读并精确比较状态。
- 回读/检查：`readWorldBlocks` 返回坐标稀疏 `Structure`（世界空气省略，但读取错误会抛出）；`readbackTiles` 64³ 分片；`exportWorldTiles` 写回 v1 `.mcstructure` 分片；`inspectWorldRegionMetadata` 输出区块记录统计、实体/方块实体标记、待定刻、hardcoded spawn area、副层样本与不支持记录，保留旧 sidecar 的 JSON 形状。
- 副本局部修改：`planLocalEdit`/`applyLocalEdit`/`applyModelCopy` 保留原有预期值、保护区、新副本独占创建、失败清理、源目录不变、回读和幂等语义；`preservationInfo` 直接读取 `level.dat` 摘要与 `~local_player`/`player_*` 键。
- 新世界：`createBedrockWorld` 生成与旧实现相同的 `level.dat`（相同字段/超平坦层）、`levelname.txt`、可选 `blockwright-world.json`，并创建原生 LevelDB 目录。

- 高层会话 API（`@bewright/world/bedrock` 的 `session.ts`）：`openBedrock` → `world.read({ dimension, box })` → `area.edit()` / `area.extract({ air: 'include' | 'skip' })` → `world.plan(patch | overlay | exclusive)` → `plan.writeCopy(output)`，以及 `saveTemplate`、`captureSourceIdentity`；统一 CLI 入口为 `bewright world inspect|extract|place|edit|create`。旧 `defaultWorldWriterBinary` 已移除。

明确省略（当前不使用）：

- 在线写服、并发写入协调、自动修复/压实、旧 legacy terrain/legacy subchunk 的解码与写入、任意世界记录编辑。
- 从世界选区无损重建带实体模板、世界级实体移动、地图/村庄/玩家 NBT 编辑。
- 旋转/镜像的原始 `.mcstructure` 只保证当前写入路径用到的坐标/朝向状态规则，不扩展到未注册或未知方向状态；未对齐放置按原行为拒绝实体、`block_position_data`、副层、v2 和旋转/镜像。
- 纯 Node 不提供 `fcntl` 文件锁；写入前依赖 Minecraft/BDS 已关闭检查、工作区锁和显式备份，不声称支持与正在运行的游戏并发写入。

## 架构与依赖

```
packages/leveldb/src
├── coding.ts     varint、CRC32C、masked CRC、Snappy 原始块解码、BufferWriter
├── wal.ts        LevelDB 日志块流式扫描、记录读写、WriteBatch 编码/索引解码
├── manifest.ts   CURRENT/MANIFEST 解析与初始清单
├── table.ts      原生/自定义表索引、数据块、块缓存、范围扫描游标
├── db.ts         LevelDb 打开/叠加可见性/合并扫描/追加提交/回读校验
└── errors.ts     分类错误

packages/world/src/bedrock
├── nbt helpers   @bewright/structure/nbt 新增 Bedrock little-endian NBT 编解码
├── common.ts     区块键、调色板状态与标签转换、Bedrock 常量
├── subchunk.ts   子区块 paletted v8/v9/v1 解码与 v8 写出
├── biome.ts      Data3D/Data2D 高度图与 biome storage 保留重编码
├── chunk.ts      区块记录读取、子区块访问
├── block-entities.ts 连续 NBT root 解析/合并
├── transform.ts  区块锚定旋转/镜像坐标与状态变换
├── direct-format.ts BLKWRIGHTDIR 流式格式、流式文件读取与解析（保留兼容 API）
├── raw-structure.ts `.mcstructure` v1 解析与方块计数
├── write.ts      子区块合并写入（通用列源与流式列源）、高度图更新、覆盖统计、expect 校验、回读验证
├── world.ts      世界目录校验、备份、写入编排、放置/分析入口
├── readback.ts   区域读取与 `.mcstructure` 分片导出
├── region.ts     只读区域元数据与特殊记录标记
├── preserve.ts   `level.dat`/玩家键保留对比
├── create.ts     新世界创建
├── model-diff.ts / local-edit.ts 副本编辑与模型拷贝
└── index.ts      公共导出
```

依赖边界：`@bewright/leveldb` 不依赖任何工作区包；`@bewright/world` 声明依赖 `@bewright/core`、`@bewright/blocks`、`@bewright/structure`、`@bewright/leveldb`。NBT little-endian 解码放在 `@bewright/structure/nbt` 供世界格式复用。`@bewright/world` 不依赖根包 `bewright`，也不依赖预览/浏览器/CLI；区域 SVG 组合留在 `src/targets/bedrock/region.ts`。

本次删除了 `src/project/sidecar.ts`、`src/cli/commands/sidecar.ts`、`tools/blockwright-world` Rust 源码/Cargo 文件、`cache/sidecar/` 运行时依赖、`BLOCKWRIGHT_BIN_DIR` 环境变量、`clean --sidecar`，以及旧的 Java sidecar 二进制源码。根 `package.json`、`tools/build.mjs`、`tools/pack-packages.ts`、`package-lock.json` 已加入第七个工作区包和 `@bewright/world/bedrock` 入口。

## 验证与测试

已运行（均为当前工作树，未提交）：

```sh
bun run typecheck
bun run build
bun --conditions=bewright-src test \
  tests/engine/leveldb.test.ts \
  tests/engine/bedrock-save-layer.test.ts \
  tests/engine/bedrock-stream-write.test.ts \
  tests/engine/world-writer.test.ts \
  tests/engine/world-unaligned.test.ts \
  tests/engine/local-edit.test.ts \
  tests/engine/region-inspection.test.ts \
  tests/engine/world-layout.test.ts \
  tests/engine/layout-cli-policy.test.ts \
  tests/engine/deployment.test.ts \
  tests/engine/world-import-report.test.ts
```

测试覆盖摘要：

- `tests/engine/leveldb.test.ts`：独立构造的原生表/清单/WAL 夹具，覆盖非空 WAL、同键跨两张表与多序列、删除标记遮蔽旧值、多 WAL 文件同键/删除/新序列合并、跨 32 KiB 块的分片大 WAL 值按需点查与范围扫描、四种压缩类型、破损校验和/未知压缩/缺失文件/缺失表/缺失数据库的区分、追加提交保持原表字节不变并重新打开校验、删除与扫描点查一致性。
- `tests/engine/bedrock-save-layer.test.ts`：负坐标跨区块盒、显式空气清空与 VOID 保留、缺失区块不产生记录、对齐原始 `.mcstructure` 放置、过期 `expect` 计划在备份前拒绝且世界不变、局部修改新副本成功而源目录逐文件哈希不变、零差异幂等。
- `tests/engine/bedrock-stream-write.test.ts`：流式 `Structure` 写入与通用 `writeCellsToWorld` 在显式空气/VOID/多 palette、非对齐区域、负坐标、旋转/镜像和 `skipEmptyChunks` 开/关下逐字节逻辑记录一致；未触及副层保留而写入格清副层；流式验证检测重新打开后的状态错误；大网格（48×12×48）、空盒列初始化与 expected 验证。
- 原 `world-unaligned`、`local-edit`、`region-inspection`、`world-layout`、`layout-cli-policy`、`deployment` 等测试已移除 sidecar skip、`sidecarBinary` 和 `BLOCKWRIGHT_BIN_DIR` 设置并全部通过；上述相关测试（含新增流式写入 4 项与 LevelDB 2 项，加 `--timeout 60000`）合计 42 项全部通过。
- 全量 `tests/engine/*.test.ts` 在 Bun 下为 294 pass / 3 skip / 6 fail + 1 error；失败项均来自本容器缺少 `node:module.registerHooks`（live preview / source bundle）及并行运行的 `scene-preparation` 临时夹具争用（单独运行通过），不影响本次存档层改动。
- 用迁移前缓存中的旧 Rust sidecar 二进制做了临时独立核对（核对后已从工作树移除）：读取本实现写入的 PartyGames 副本与新世界（`--blocks-stdin`、`--inspect`、`--players`）成功；单元探测改动目标方块为 `gold_block` 后，旧 sidecar 回读调色板只含空气和 `gold_block`，相邻 1928 格无差异；本实现读取 PartyGames 区域时旧/新元数据在忽略 JSON 对象键顺序后一致（4 个区块、记录计数、39 个方块实体标记等）。

补充隔离加载验证：使用本机已有 BDS 1.26.70.3（复制到临时目录，独立端口 19199）加载新实现创建并写入 64 格方块（含 `stone`、`oak_planks`、`oak_stairs`、`cobblestone_wall`、`glass`）的 `testworld`。日志确认 `Opening level 'worlds/testworld/db'`、`Server started.`，随后 `Server stop requested.` / `Stopping server...` / `Quit correctly`，加载阶段没有 LevelDB 或区块解析错误。

仍未验证项：没有 Minecraft 客户端/玩家交互验收，不能替代客户端画面、方块外观和玩家通行检查；按 [游戏验收](game-acceptance.md) 客户端层仍标记“游戏内未验证”。另未在 Windows 环境验证路径/新版原生 LevelDB 写入；所有自动测试使用 Bun 的 `node:test` 兼容运行。

## 性能对比

环境：`xfj-premium`（GCP `asia-east1-c`，2 vCPU，7.7 GiB，Linux），Bun 1.5.0；样本为 `/projects/mcdev/partygames/build/PartyGames-clean-20261227.mcworld` 解压后的 11 MiB 目录（LevelDB `db/` 4.45 MiB，3 个 `.ldb` 表、334 个压缩数据块、60,382 条可见键、值总字节 62.7 MB）。旧基线使用迁移前 `cache/sidecar/` 二进制临时复制到 `/tmp/opencode/sidecar-old/`，通过 `spawnSync` 调用（包含进程启动/JSON 解析）；新实现为同进程 Bun 函数调用，每次操作重新打开数据库（不跨调用复用缓存）。每组取 5 次中位数（大区域读为 3 次），单位毫秒。

基准使用临时 Bun 脚本（基准结束后删除）：对旧 sidecar 执行 `blockwright-world-export --world COPY --inspect ...`、`... --blocks-stdin ...`、`blockwright-world place --world COPY --direct-stdin ...`、`blockwright-world-init DIR`；对新实现调用 `LevelDb.open`、`inspectWorldRegionMetadata`、`readWorldBlocks`、`writeStructureToWorld`、`createBedrockWorld`、`applyLocalEdit`，写入基准在复制快照副本上进行（复制耗时单独排除，`applyLocalEdit` 除外）；内存用 `/usr/bin/time -f %M` 与 `process.memoryUsage()` 采样。

| 操作 | 旧 sidecar | 新 TypeScript | 说明 |
|---|---:|---:|---|
| 只读打开（`LevelDb.open`） | — | 0.33 ms（10 次，冷 5.2 ms） | sidecar 无单独 open 命令；最小 `--inspect` 调用中位数 3.73 ms |
| 元数据检查 32×128×32 | 8.70 ms | 7.84 ms | sidecar 含进程启动；输出记录统计、特殊标记 |
| 读方块 `readWorldBlocks` 16×64×16 | 4.80 ms | 1.79 ms | 8,192 个非空气格 |
| 读方块 `readWorldBlocks` 32×64×32 | 11.80 ms | 4.08 ms | 更大块读取，仍按块按需解压 |
| 直接写入 16×2×16（1024 格） | 14.78 ms | 4.94 ms | 写入已有 PartyGames 副本，含 WAL 追加 |
| 直接写入 + 回读验证 | 11.58 ms | 4.91 ms | sidecar `--verify` / 新实现 `verify: true` |
| 预期值复验 + 写入 + 回读（1 格） | 18.76 ms | 6.74 ms | 对应部署/局部编辑写入路径 |
| 新建世界 `createBedrockWorld` | 1.29 ms（仅 `world-init` 进程） | 0.89 ms | 旧值不含 level.dat 生成，仅创建空 LevelDB 进程；新值含 level.dat/清单/空 WAL |
| 局部编辑 `applyLocalEdit`（1 格 + 整档复制验证） | — | 138.97 ms | 包含 11 MiB 世界复制、预检、写入、回读、源存档不变校验；旧流程基于多次 sidecar 启动，未单独计时 |

补充：`readWorldBlocks` 与 `inspectWorldRegionMetadata` 新实现合并执行（32×128×32 区域）中位数 8.68 ms；LevelDB 全库扫描 60,382 键/62.7 MB 值约 189 ms。

说明：sidecar 基线包含明显的子进程启动开销，且旧二进制是外部 Rust 进程；本报告的“更快”主要来自省去进程启动和跨进程序列化，以及按需块读取/缓存。结果受 OS 文件缓存与机器负载影响，只作为同机同数据集的代表性对比，不代表任意世界或冷磁盘下的绝对耗时。

## 内存测量

测量方法：每个用例启动一个全新 Bun 进程（Bun 1.5.0），在模块加载/建筑生成等准备完成后记录基线 `VmRSS`、`heapUsed`，操作完成后读取 `/proc/self/status` 的 `VmRSS`/`VmHWM`（进程峰值 RSS）及 `process.memoryUsage()`，每组 3 次取中位数；单位为 MiB。Bun 运行时和方块注册表本身约占 64 MiB，表中“增量”指操作前后的 RSS 差值，峰值 RSS 是整进程高水位。测试仍使用上述 PartyGames 11 MiB 快照，写入均在副本上进行，写入使用 `verify: true` + `reportOverwrites: true`。

| 操作 | 基线 RSS | 操作后 RSS | RSS 增量 | `heapUsed` 增量 | 峰值 RSS |
|---|---:|---:|---:|---:|---:|
| 只读打开 `LevelDb.open` | 24.9 | 26.1 | +1.2 | +0.1 | 26.1 |
| 全库扫描 60,382 键 / 62.7 MB 值 | 28.2 | 109.8 | +81.6 | +31.8 | 109.8 |
| `readWorldBlocks` 16×64×16 | 64.9 | 67.2 | +2.3 | 0 | 67.2 |
| `readWorldBlocks` 32×64×32 | 64.2 | 67.6 | +3.4 | 0 | 67.6 |
| 区域元数据检查 32×128×32 | 66.5 | 68.8 | +2.3 | 0 | 68.8 |
| 直接写入 1,024 格（含回读） | 64.9 | 72.2 | +7.3 | 0 | 72.2 |
| 新建世界 `createBedrockWorld` | 64.6 | 65.4 | +0.8 | 0 | 65.4 |

说明：全库扫描的峰值主要来自 32 MiB 解压块缓存与扫描期间的值缓冲区（`arrayBuffers` 约 41 MiB）；小区域读写和单次小写入的额外驻留内存只有几 MiB。大型 WAL 场景的写入/回读内存见下方 server3 表；WAL 打开开销现在只与键索引和校验扫描有关，不再与 WAL 值总量同比例驻留。

## server3 建筑源码实测（流式写入优化）

测试源码取自 `/projects/mcdev/BEWright-Workshop/src/buildings`（server3 布局实际引用的 11 个建筑中的代表项），在临时工作区用 BEWright 生成模型后写入 PartyGames 快照副本。原布局坐标按直接写入 API 要求向下对齐到 16 的倍数；每项写入实际非 VOID 格数（含显式空气），3 次中位数。优化前/后均为 fresh Bun 进程、同机同数据集、同一基准脚本，写入均带 `reportOverwrites` 与 `verify`，随后用 `readWorldBlocks` 回读。`基线 RSS` 是建筑生成完成后的进程内存；“写入峰值”是写入 + 验证后的进程峰值；“读峰值”是随后 `readWorldBlocks` 的进程峰值。单位为 MiB / ms。

| 建筑（server3） | 写入格数 | 优化前写入 ms | 优化后写入 ms | 优化前→后读取 ms | 优化前基线/峰值 RSS | 优化后基线/写入峰值/读峰值 RSS | 优化后写入峰值增量 | 旧 Rust sidecar ms（子进程峰值 RSS） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `skylight-poolrooms` 天井回水廊 | 64,275 | 291.6 | 174.4 | 39.2 → 26.6 | 75.0 / 103.8 | 75.6 / 91.5 / 94.7 | +15.9 | 170.0（6.2） |
| `amber-recital-hall` 琥珀音乐厅 | 55,582 | 286.2 | 194.5 | 39.1 → 42.9 | 74.2 / 100.6 | 73.9 / 90.7 / 92.6 | +16.8 | 150.0（6.5） |
| `gilded-opera` 金穹歌剧院 | 113,654 | 468.4 | 278.2 | 74.6 → 63.4 | 76.9 / 116.8 | 76.2 / 95.2 / 99.8 | +19.0 | 230.0（7.8） |
| `aero-atrium` 虹光水庭 | 149,964 | 536.9 | 281.3 | 75.2 → 72.5 | 78.1 / 129.8 | 78.9 / 95.7 / 105.8 | +16.8 | 250.0（7.8） |
| `aero-lagoon` 晴水公园 | 286,229 | 798.2 | 460.9 | 162.0 → 118.4 | 79.6 / 159.8 | 79.8 / 105.7 / 118.1 | +25.9 | 450.0（10.0） |
| `banqiao-stadium` 板桥运动场 | 1,583,435 | 2491.1 | 1049.8 | 1782.2 → 476.1 | 486.7 / 897.2 | 495.0 / 579.1 / 643.8 | +84.1 | 2940.0（29.5） |
| `itomori-lake` 糸守湖 | 2,345,126 | 2407.8 | 1103.5 | 308.8 → 225.0 | 88.2 / 371.9 | 88.6 / 129.6 / 146.5 | +41.0 | 1720.0（17.0） |

补充：优化前 `itomori-lake` 的记录为写入峰值约 344 MiB、回读峰值约 372 MiB（表中取总体 371.9）。流式写入后，常规建筑写入耗时下降约 32%–48%，`banqiao-stadium`/`itomori-lake` 百万格样本下降约 54%–58%；`itomori-lake` 写入峰值从约 344 MiB 降到 129.6 MiB（写入增量约 +41 MiB），`banqiao-stadium` 写入峰值从约 897 MiB 降到 579.1 MiB（写入增量约 +84 MiB）。回读峰值下降更明显（`itomori-lake` 约 372 → 146.5 MiB，`banqiao-stadium` 约 897 → 643.8 MiB），因为回读打开含新写入 WAL 的数据库时不再把整个 WAL 复制到 overlay，而是只建立紧凑键/片段索引并按需读值。相对旧 Rust sidecar，新 TS 在 5 个几十万格以内建筑上慢约 1.0–1.3 倍（含同进程调用但没有子进程启动优势），在两个百万格样本上快约 2.8 倍（`banqiao-stadium`）和 1.56 倍（`itomori-lake`）；RSS 一列为独立 sidecar 子进程，不含父 CLI 与建筑模型生成。

仍存在的内存来源：1）建筑模型生成本身：`banqiao-stadium` 生成后基线已约 495 MiB RSS（`heapUsed` 约 216 MiB），远大于写入阶段增量，属于上层建筑/模型内存而非存档层；`itomori-lake` 生成后基线约 88.6 MiB。2）写入阶段的新增峰值主要是当前列/小批次的编码临时缓冲与 Bun GC 尚未回收的短暂垃圾（`AccLayer` 数组、编码子区块 Buffer、WAL 批次），写入完成后常驻增量很小（`Bun.gc(true)` 后 `itomori-lake` 约 +4 MiB）。3）回读阶段的额外内存主要是返回的 `Structure`（百万格样本的方块网格）以及解压块缓存，不再来自 WAL 全量副本。4）原始 `.mcstructure` 对齐放置仍走保留的通用 `WriteCellList` 路径，其内存随原始结构格数增长，不作为 BEWright 模型主路径。


