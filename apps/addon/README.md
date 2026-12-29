# BEWright 官方薄 Addon（BDS）

这是 BEWright SDK 的最小 BDS 行为包：通过 `@minecraft/server-admin` 读取配置，通过 `@minecraft/server-net` 的 WebSocket 连接外部控制器，在游戏内用 `parseProgram` + `startBuild` 兼容 ProgramV1，用合并后的 `PlacementPlan` 直接调用 `startPlacement` 写入在线计划，并通过实例存储支持查询、安全拆除、可选完整快照恢复与独立授权清场（**overworld**）。Addon 不内置任何令牌、不访问 BEGame、不执行任意命令或 JS。

## 构建

在仓库根执行：

```sh
bun apps/addon/build.ts --out <新目录>
```

`<新目录>` 必须不存在或为空；脚本直接生成可直接被 BDS 激活的行为包：

```text
<out>/
├── manifest.json
└── scripts/main.js
```

构建外部化 `@minecraft/server`、`@minecraft/server-net`、`@minecraft/server-admin`，其余（`@bewright/runtime`、`@bewright/bedrock` 及可移植依赖）打入 `scripts/main.js`。脚本不会把任何配置、令牌或程序文本写入产物。

## 固定标识与 BDS 配置

Manifest 中脚本模块的固定 UUID：

```text
modules[0].uuid = 9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20
```

因此配置目录固定为 `config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/`。在 BDS 根目录创建以下两个文件：

`config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/variables.json`：

```json
{
  "bewrightUrl": "ws://127.0.0.1:4100/mc/ws",
  "bewrightVerification": "full",
  "bewrightBlockPolicy": "{\"preset\":\"default\"}",
  "bewrightBounds": "{\"min\":[-64,0,-64],\"max\":[64,100,64]}",
  "bewrightInstancePermissions": "{\"build\":true,\"overwrite\":false,\"demolish\":true,\"restore\":true,\"clear\":false}",
  "bewrightProtectedAreas": "[{\"min\":[10,0,10],\"max\":[20,20,20]}]"
}
```

`config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/secrets.json`：

```json
{
  "bewrightToken": "Bearer <token>"
}
```

- `bewrightUrl`：WebSocket 地址，路径必须是 `/mc/ws`。明文 `ws://` 只允许回环主机 `127.0.0.1` 或 `localhost`（可带端口，如 `ws://127.0.0.1:4100/mc/ws`）；`wss://` 可连接远端主机但仍要求 `/mc/ws` 路径。禁止在 URL 中携带 userinfo、查询串或片段。
- `bewrightBounds`：**JSON 字符串**，解析为半开区间 `{ "min": [x,y,z], "max": [x,y,z] }`，所有坐标必须是安全整数且每轴 `min < max`。`inspect` 只能读取该范围内，`build` 的声明范围加 `origin` 后必须完整落在该范围内。
- `bewrightVerification`：可选 `full`（默认）/`sample`/`auto`/`none`；`ProgramV1` 固定使用服务端策略，`BuildPlan` 可请求更严格级别但不能降级。
- `bewrightBlockPolicy`：可选 JSON 字符串，默认允许普通稳定方块与显式空气，拒绝流体、受重力、危险、动态、常见方块实体与未知/自定义方块；支持 `allow`/`deny`/`allowOnly`、`states` 状态限制与 `preset:"legacy"` 旧 8 种白名单。完整字段见 `docs/build-plan.md`。
- `bewrightInstancePermissions`：可选 JSON 对象，配置 `build`/`overwrite`/`demolish`/`restore`/`clear` 权限（默认 `overwrite=false`、`clear=false`）；客户端请求只能收紧不能放宽服务端策略，覆盖、清场与实例整盒强拆还需要显式确认。默认精准拆除只需 `demolish`；`demolish --force-clear` 与 `clear` 由独立 `clear` 权限控制。
- `bewrightProtectedAreas`：可选 JSON 半开盒数组（最多 64 个），构建、清场及拆除/恢复逐格检查均拒绝/跳过保护区域。
- `bewrightPlanLimits`：可选 JSON 字符串 `{"blocksPerTick":...,"callsPerTick":...,"stepsPerTick":...}`，覆盖在线计划每 tick 预算（默认 `4096/64/8`，上限即 SDK `4096/64/32`；解析超出上限会被截到上限）。保守模式可设为 `{"blocksPerTick":512,"callsPerTick":16,"stepsPerTick":8}`。
- `bewrightPlanOrder`：可选 `chunk`（默认，按水平区块列先成形，配合 sparse hybrid 批写）或 `layer`（旧全局自下而上顺序）。
- `bewrightPlanBatchMode`：可选 `hybrid`（默认，稳定方块在线计划将同一区块列同状态、≤32 格的小长方体合并为有界 `ListBlockVolume`；缺失该 API/宿主支持时 SDK 自动退回逐盒；`full` 验证使用原生 `containsBlock` 全量检查，必要时逐格回退）或 `boxes`（兼容逐长方体写入）。ProgramV1 始终走原有 `startBuild` 逐盒路径。
- `bewrightInstanceLimits`：可选 JSON 字符串 `{"maxReadsPerTick":...,"maxWritesPerTick":...,"maxWriteCallsPerTick":...,"maxClearCellsPerTick":...}`，默认 `2048/512/32/32768`（保守模式 `512/512/32/32768`，`maxClearCellsPerTick` 上限 131072），分别控制快照/基线/精准拆除/恢复与快速分块清场的每 tick 负载。
- `bewrightToken`：完整 `Bearer <token>` 字符串（`secrets.get('bewrightToken')` 返回不可读的 `SecretString` 占位值，会直接作为 `Authorization` header 的值交给 `websocket.connect`）。**不要把令牌写进 `variables.json`、README、源码或任何日志。** 连接/握手失败日志只记录错误类型，不回显原生错误的 message，也不输出 header 或配置对象。
- 任一配置缺失或无效时 Addon 会拒绝连接（不调用 `websocket.connect`），只记录不含凭据的配置项名称/原因。配置项只在世界加载后读取一次，修改后需重载世界。
- **模块级权限**：只需创建 `config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/permissions.json`，按本脚本模块 UUID 授权：

  ```json
  {
    "allowed_modules": [
      "@minecraft/server",
      "@minecraft/server-net",
      "@minecraft/server-admin"
    ]
  }
  ```

  不要为其他包打开网络，也不要覆盖已有的 `config/default/permissions.json`。示例测试世界的 `config/default/permissions.json` 保持仅允许 `@minecraft/server`：

  ```json
  {
    "allowed_modules": ["@minecraft/server"]
  }
  ```

- **启用 Beta APIs**：`@minecraft/server-net`、`@minecraft/server-admin` 是 beta 模块。创建世界时开启 Beta APIs；已有 BDS 世界需在 `level.dat` 的 `experiments` compound 中设置 `gametest: byte(1)`（保留其他字段），然后重启 BDS 使模块生效。

## 运行时行为

- 在 `world.afterEvents.worldLoad` 后启动，连接时发送 `{ "type": "hello", "version": 1, "session": "<worldId>:<tick>:<counter>:<nonce>" }`；收到 `{ "type": "ready", "version": 1 }` 后才处理请求，握手有 100 tick 超时。
  - `worldId` 是不含世界 seed 的随机不透明标识，持久化在世界的动态属性 `bewright.addon.worldId.v1` 中（不可写时在本次运行内保持同一内存随机值），重连保持同一世界标识；每次连接生成新的 `session`。
- 连接失败、hello/ready 握手超时或在 ready 前提前 close 都计入失败上限；只有收到合法 `ready` 才清零失败计数。失败后有界指数退避自动重连（初始 100 tick、每次翻倍、上限 1200 tick，连续失败 8 次后暂停到重载），握手超时/关闭时会清理对应定时器，旧定时器不会影响后续连接。断开期间已启动的 `build` 任务继续运行，不在新连接上重放旧请求或旧响应，旧连接的迟到消息/已排队回调会被丢弃。
- 所有世界读取（`players` / `inspect`）与 `build`/`plan` 启动都通过 `system.run` 排到可写的游戏 tick；ProgramV1 使用 `startBuild`，在线计划把批次 `PlacementPlan` 合并后直接调用 `startPlacement`（避免重建 `Structure`），默认接入 `order:'chunk'`、`batchMode:'hybrid'` 与每 tick `4096 blocks / 64 calls` 预算（可经上面的配置收紧/回退）。临时区块租约覆盖快照、写入与实例操作，终态释放。
- 在线计划可请求 `snapshot: true`，先异步逐格保存完整施工前快照再写入；不完整或含无法还原的特殊数据会拒绝开工。实际每次成功填充记账为实例条目（`confirmed`/`unverified`/`unknown`），终态保存 `complete`/`partial`；默认 `full` 验证的格可安全拆除，`sample`/`none` 的未确认格默认跳过。与现有实例重叠默认 `CONFLICT`；只有服务端开启 `overwrite` 且显式 `confirmOverwrite: true` 才覆盖并在实际写入时转移归属。
- 方块按 `bewrightBlockPolicy` 校验；默认允许普通稳定方块与显式空气，拒绝水/熔岩、sand/gravel 等受重力方块、TNT/命令方块等危险或动态方块、常见容器/告示牌等方块实体与未知方块。`preset: "legacy"` 保留旧 8 种白名单。计划批次调色板还要经游戏内 `BlockPermutation.resolve` 复验。
- 快速清场/整盒强拆：`clear --confirm` 与 `demolish <id> --force-clear --confirm` 都使用按 16×16 水平区块列切分、单盒不超过 32,768 格的原生 `fillBlocks` 体积块，缓存 air `BlockPermutation`，不逐格读取/验证；每 tick 默认最多 32,768 格（`maxClearCellsPerTick`）且受 `maxWriteCallsPerTick` 限制。两者要求服务端独立 `clear` 权限（默认 false）、显式确认，拒绝越界/保护区/活跃任务/其他实例冲突；强拆使用实例实际写入半开 `bounds`，会删除包围盒内所有额外内容并在 CLI 输出警告。
- 并发/历史限制：最多 2 个活跃任务；最多保留最近 32 条终态任务；终态任务在完成后 6000 tick（约 5 分钟）内保留用于幂等查询/取消，过期或超出历史数量后被移除。相同任务 ID + 相同请求在去重窗口内幂等返回已有任务状态（不重复启动）；相同 ID 但请求不同返回 `CONFLICT`。
- `inspect` 每次最多 512 格（半开区域体积）；`params` 只接受整数（安全整数），大小和键受程序参数校验约束；`program` 默认限额由 `parseProgram` 强制（最大 65536 字节等）。

协议方法：`players`、`inspect`、`build`、`plan`、`planBatch`、`job`、`cancel`、`instances`、`instance`、`demolish`（含 `forceClear`/`confirm` 选项）、`restore`、`clear`、`operation`、`cancelOperation`（详见 `docs/addon.md`、`docs/build-plan.md` 与 `docs/addon-instances.md`）。响应错误码：`INVALID`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`BUSY`、`UNLOADED`；实例操作失败在操作描述中报告 `error.code`（可含 `CANCELLED`/`WRITE_FAILED`）。

计划上传只接收 `BuildPlan` 清单与 PlacementPlan 批次，不接收 TS/JS 源码；批次未齐不写入，任务 ID/批次序号幂等、同序号不同内容 `CONFLICT`，上传期限/累计缓存与总量预算受限，取消/失败/过期/开始写入后释放缓存。生命周期钩子（`beforeWrite` / `onBoxWritten` / `onTerminal`）仍可通过控制器 options 注入；内置实例管理由 `host.instanceHost` 提供动态属性存储与 Bedrock 世界适配，经 `host.acquireAreaLease` 获取临时区块租约。`plan` 的 `params` 另支持 `snapshot?: boolean` 与 `confirmOverwrite?: boolean`。计划任务描述额外提供 `timings`（批次校验、准入合并、区块租约等待、基线/快照、写入、周期/终态落盘、完成保存、hook 回调数与每 tick 峰值；重叠口径见 `docs/addon.md`）。
