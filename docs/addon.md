# 官方薄 Addon（BDS）与协议

本文说明 `apps/addon/` 下的官方薄行为包：把一个可独立激活的 BDS 行为包作为 `@bewright/runtime` 与 `@bewright/bedrock` 的示例消费者，通过 `@minecraft/server-net` 接收外部控制器请求，并在游戏内调用公开的 `parseProgram` + `startBuild`。配置字段与目录约定见 [apps/addon/README.md](../apps/addon/README.md)。

当前实现已通过本地单测、Bun 构建，以及隔离 BDS `1.26.70.3` 中正式 Addon 六接口验收；**尚未发布，尚未完成客户端实测**。不要把本地 mock 结果当作客户端验收。

## 产物与构建

```sh
bun apps/addon/build.ts --out <新目录>
```

- 要求 `<新目录>` 不存在或为空，避免覆盖已有内容。
- 直接生成 `manifest.json` 与 `scripts/main.js`，可作为 BDS 行为包激活。
- 只外置游戏提供的三个模块：`@minecraft/server`（`2.10.0`）、`@minecraft/server-net`（`1.0.0-beta`）、`@minecraft/server-admin`（`1.0.0-beta`，BDS 模块版本，不是 npm 旧构建号）；`@bewright/runtime`、`@bewright/bedrock` 及其可移植依赖打入脚本。构建脚本会检查依赖图：禁止 Node/Bun 内置模块、`require()`、未知 external 或绝对工作区路径。
- Addon 源码不包含任何令牌、配置值或示例程序；`scripts/main.js` 中的 `bewrightUrl` / `bewrightBounds` / `bewrightToken` 只是读取配置时使用的键名。

固定标识：

| 项 | 值 |
|---|---|
| Header UUID | `2f6b1b9e-3a0f-4d2f-9c7e-8b5a4c3d2e10` |
| Script module UUID | `9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20` |
| 配置目录 | `config/9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20/` |
| Engine 最低版本 | `1.26.50` |

## BDS 配置与安全边界

BDS 的 `config/<moduleUUID>/variables.json` 提供：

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

`config/<moduleUUID>/secrets.json` 提供：

```json
{
  "bewrightToken": "Bearer <token>"
}
```

- `bewrightUrl` 路径必须恰为 `/mc/ws`。明文 `ws://` 只允许主机 `127.0.0.1` 或 `localhost`（可带端口）；`wss://` 可连接远端主机。不能包含 userinfo、查询串或片段，防止令牌被发往意外地址。
- `bewrightBounds` 必须是 JSON 字符串，解析后为半开 `Box`：`min <= x < max`，三个轴都必须是安全整数且 `min < max`。`inspect` 与 `build` 只允许在该范围内读写 overworld。
- `bewrightVerification` 可选，默认 `full` 逐格回读。`sample` 每次填充最多抽检 32 格，`auto` 在模型超过 4096 格时抽检、其余逐格回读，`none` 关闭回读。`ProgramV1` 只使用服务端配置；`BuildPlan` 可以在清单中请求不低于配置的验证级别（`full > sample > auto > none`），不能降级。`stats.verification` 报告实际策略、检查格数与失败格数；抽检或跳过回读时，`done` 不保证每一格都与模型一致。
- `bewrightInstancePermissions` 可选 JSON 字符串，按 `build`/`overwrite`/`demolish`/`restore`/`clear` 配置服务端实例权限，默认 `build=true, overwrite=false, demolish=true, restore=true, clear=false`。客户端请求的方块策略或确认不能放宽这些权限；`clear` 与 `overwrite` 默认关闭，必须由服务端显式开启。
- `bewrightProtectedAreas` 可选 JSON 数组（最多 64 个半开盒），清场/构建写入与拆除/恢复逐格保护检查均生效。
- `bewrightBlockPolicy` 可选 JSON 字符串，默认 `{"preset":"default"}`：允许普通稳定方块与显式空气，拒绝流体、受重力/危险/动态/常见方块实体及未显式允许的其他命名空间；`allow`/`deny`/`allowOnly` 与 `states` 可扩展或收紧，`preset:"legacy"` 收窄到旧 8 种白名单（`stone`、`stone_bricks`、`air`、`dirt`、`cobblestone`、`oak_planks`、`glass`、`oak_log`）。策略同时用于 `ProgramV1`、`BuildPlan` 批次与后续拆除/恢复写入；`BuildPlan` 调色板在写入前还会通过游戏内 `BlockPermutation.resolve` 复验状态。完整字段见 [BuildPlan 与在线施工计划](build-plan.md#方块策略)。
- `bewrightToken` 的值是完整 `Bearer <token>`，通过 `@minecraft/server-admin` 的 `secrets.get('bewrightToken')` 得到不可读的 `SecretString` 占位值，直接作为 `new HttpHeader('Authorization', token)` 的值传给 `websocket.connect`。Addon 不拼接、不打印、不序列化令牌；连接/握手失败日志只记录错误名称/类型，不回显原生握手错误 message，避免 SecretString 的值被带出。
- 配置缺失或无效时，Addon 记录不含凭据的原因并拒绝连接：不会调用 `websocket.connect`，也不会安排重连定时器。配置只在世界加载后读取一次，修改后需要重载世界。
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

- **启用 Beta APIs**：`@minecraft/server-net`、`@minecraft/server-admin` 是 beta 模块。创建世界时开启 Beta APIs；已有 BDS 世界需在 `level.dat` 的 `experiments` compound 中设置 `gametest: byte(1)`（保留其他字段），重启 BDS 后模块生效。

## 连接、会话与重连

Addon 在 `world.afterEvents.worldLoad` 后启动，只启动一次。

1. 读取并校验配置，构造 `Authorization` header 后调用 `websocket.connect(url, [header])`。
2. 连接成功后立即发送：

   ```json
   { "type": "hello", "version": 1, "session": "<worldId>:<tick>:<counter>:<nonce>" }
   ```

   - `worldId` 是不含世界 seed 的随机不透明标识，持久化在世界的动态属性 `bewright.addon.worldId.v1` 中；动态属性不可用时在本次运行内复用同一内存随机值。重连沿用同一世界标识。
   - 每次连接生成新的 `session`，重连或重载不会复用旧 `session`。
3. 在收到 `{ "type": "ready", "version": 1 }` 之前不处理 `request`；版本不匹配的 `ready` 被忽略。握手默认超时 `100` tick。只有收到合法 `ready` 才清零连续失败计数。
4. 请求只会在 `system.run` 排到的可写 tick 上执行（世界读取和 `startBuild` 启动均不在 WebSocket 回调里直接做）；实际方块写入由 `@bewright/bedrock` 的 `startBuild` 按 tick 调度。
5. 连接失败、hello/ready 握手超时、或在 ready 前提前 close 都计入失败次数并清理对应握手定时器；只有收到合法 `ready` 才清零失败计数，旧定时器即使残留也会因连接状态/会话不匹配而无效。失败后按有界指数退避自动重连：初始 `100` tick，每次翻倍，封顶 `1200` tick；连续失败 `8` 次后暂停重连（避免反复失败的 BDS beta WebSocket 连接导致服务器异常），可通过重新加载世界重新开始。首次失败只报告一次，日志不回显原生错误 message。
6. 断线时已启动的 `build` 任务继续运行；重连后的新会话只发送新的 `hello`，不重放旧请求，也不补发旧响应。旧 socket 的迟到消息与此前已排队但尚未执行的回调会因会话不再匹配而被丢弃。任务结果通过新会话的 `job` 查询取得。

## 协议

所有消息均为 JSON 文本。

### 请求与响应

外部发送：

```json
{ "type": "request", "id": "request-id", "method": "players", "params": {} }
```

Addon 回复：

```json
{ "type": "response", "id": "request-id", "ok": true, "result": {} }
```

或：

```json
{
  "type": "response",
  "id": "request-id",
  "ok": false,
  "error": { "code": "INVALID", "message": "..." }
}
```

响应级错误码固定为：`INVALID`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`BUSY`、`UNLOADED`。

- `INVALID`：消息/方法/参数结构、整数范围、大小限制、程序语法/静态校验或参数解析失败。
- `FORBIDDEN`：非 overworld、超出 `bewrightBounds`、方块被 `bewrightBlockPolicy` 拒绝或宿主无法解析等权限问题。
- `NOT_FOUND`：任务 ID 不存在或已过期/被历史淘汰。
- `CONFLICT`：相同任务 ID 在去重窗口内用于不同的 build 请求。
- `BUSY`：活跃任务数达到并发上限（默认 2）。
- `UNLOADED`：读取方块或写入时目标区块未加载，或未加载重试耗尽。

无效 JSON、超过消息字符上限（默认 262144）、缺少合法 `id` 或非 `request` 消息会被忽略；`id` 必须是 1..128 字符字符串。

### 方法

#### `players`

请求 `params: {}`，结果：

```json
{ "players": [{ "name": "Alex", "dimension": "overworld", "location": { "x": 0, "y": 64, "z": 0 } }] }
```

所有玩家均被列出，但写入/读取操作本身仍限制在 overworld。

#### `inspect`

请求：

```json
{
  "dimension": "overworld",
  "min": [0, 0, 0],
  "max": [4, 1, 4]
}
```

- `dimension` 必须是 `overworld`；`min`/`max` 是半开范围 `[min, max)`，坐标必须是安全整数且每轴 `min < max`。
- 体积最多 512 格；范围必须完全落在 `bewrightBounds` 内。
- 在可写 tick 读取每个格子的 `block.type.id` 与 `block.permutation.getAllStates()`，结果：

```json
{
  "blocks": [
    { "x": 0, "y": 0, "z": 0, "name": "minecraft:stone", "states": { "axis": "y" } }
  ]
}
```

区块未加载时返回 `UNLOADED`。

#### `build`

请求：

```json
{
  "id": "task-id",
  "program": "{...ProgramV1 JSON text...}",
  "origin": { "x": 0, "y": 0, "z": 0 },
  "dimension": "overworld",
  "params": { "seed": 1 }
}
```

- `id`：1..64 字符，字符集 `[A-Za-z0-9._:-]`。
- `dimension` 必须是 `overworld`。
- `origin` 必须恰好包含安全整数 `x/y/z`。
- `params` 可省略；若提供，只接受安全整数键值，最多 32 项，再经 `parseProgram` 返回定义的参数声明校验。
- `program` 必须是 JSON 字符串且字符数不超过 65536；实际调用公开的 `parseProgram(program)`，沿用其默认 `ProgramLimits`（字节、深度、节点、操作、迭代、写入格、块 chunk、锚点等）。
- 程序内容会被扫描全部 `fill` / `set` 的 `block` 字段，按配置的 `bewrightBlockPolicy` 检查（默认拒绝流体、`sand`/`gravel` 等受重力方块、TNT/命令方块等危险/动态方块、其他 namespace 与未知方块；旧 8 种白名单可用 `"preset":"legacy"` 保留）。违反策略或宿主无法解析的方块返回 `FORBIDDEN`。
- 程序声明的 `bounds` 加上 `origin` 后必须完整落在配置的 `bewrightBounds` 内，否则返回 `FORBIDDEN`，不会创建任务。
- 通过校验后，Addon 用 `world.tickingAreaManager` 临时加载声明范围覆盖的主世界区块，按世界坐标半开范围计算，单任务最多 64 个水平区块。相同区块矩形的并发任务共享加载，部分重叠的矩形分别计入宿主容量。超过上限、宿主容量不足、加载失败或等待超过 200 tick 时返回 `UNLOADED`，不启动 SDK 写入。只读 `inspect` 不触发加载。
- 等待加载时任务处于 `validating`，仍可按原 ID 查询或取消。加载成功后调用 `startBuild(definition, { dimension: overworld, origin, allowedBounds: bewrightBounds, params: 已解析参数, limits: ADDON_BUILD_LIMITS })`。`ADDON_BUILD_LIMITS` 为 `blocksPerTick: 512`、`callsPerTick: 16`、`stepsPerTick: 8`、`maxChunkRetries: 2`、`maxBlocks: 32768`、`maxSteps: 100000`。SDK 的 `ticks` 不含加载等待时间。
- 完成、失败、取消时，最后一个使用者释放临时加载区，释放失败最多重试两次并记录警告。断线不取消任务；控制器停用时取消活跃任务。关服时受宿主执行权限与调度限制，清理只能尽力执行。释放后区块可能仍被玩家或其他加载区保留。
- 只使用 `parseProgram` 解析出的受限程序，不执行任意 JS、不调用命令。

#### `plan` / `planBatch`

`plan` 接收 `params: { plan: BuildPlan }`；`planBatch` 接收 `params: { id, index, batch }`。两者只传输施工计划与数据批次，不接收 TS/JS 源码。

- `plan` 校验版本、任务 ID、清单摘要、`declaredBounds`/`worldBounds`、`bewrightBounds`、维度高度范围、批次清单覆盖且无重叠、批次摘要/大小/格数清单与总量预算（默认 64 批、单批 96 KiB、累计 4 MiB、262,144 格、范围体积 4,000,000）。同一任务 ID + 同一清单幂等返回当前任务；不同清单返回 `CONFLICT`；达到并发上限返回 `BUSY`。
- 等待批次期间任务处于 `validating`，任务描述带 `planDigest` 与 `upload: { totalBatches, receivedBatches, cachedBytes }`。`planBatch` 校验批次语法、区域/尺寸、填充不重叠与边界、调色板语法与策略、状态解析、批次摘要/字节/数量与清单一致；同一序号+相同内容幂等返回，不同内容返回 `CONFLICT` 且保留原批次；其他校验失败按 `INVALID`/`FORBIDDEN` 拒绝并使任务失败、释放已缓存批次。未收到全部批次不开始写入。
- 任务还受上传期限（默认 6,000 tick）限制；取消、失败、过期或开始写入后释放已缓存批次内容，后续未收到的批次被拒绝。已写方块不回滚。
- 全部批次通过后 Addon 合并各批次的 `PlacementPlan`，进行实例冲突/容量/策略检查，按需异步捕获完整快照，然后直接调用 `@bewright/bedrock` 的 `startPlacement(plan, options)` 写入（不再重建 `Structure`），默认使用 `order: 'chunk'` + `batchMode: 'hybrid'` 与 `ADDON_PLAN_LIMITS`（`4096/64/8`），并共用统一临时区块租约；每次 `onBoxWritten` 回调（hybrid 按实际写入的每个原始小长方体逐条回调，同次列表 `fillCalls` 共享）经缓冲批量记账到实例。`full` 验证仍覆盖每个目标格（SDK 在 `containsBlock` 可用时做原生全量检查，否则逐格回读）。完整字段、序列化摘要与策略规则见 [BuildPlan 与在线施工计划](build-plan.md)。

#### `instances` / `instance` / `demolish` / `restore` / `clear` / `operation` / `cancelOperation`

实例查询、拆除、恢复与清场是 M5.5-C 的实例管理协议；除 `instances`/`instance`/`operation` 只读外，写操作均需通过服务端配置权限与显式确认（覆盖/清场）：

- `instances`：`params: {}` → `{ instances: InstanceSummary[] }`。
- `instance`：`params: { id }` → `{ instance: InstanceSummary }`；摘要含 `status`、`planDigest`、`bounds`、`verification`、`snapshot`、`recorded`（`cells/confirmedCells/unverifiedCells/unknownCells`）、`batches`、`stopReason` 与 `lastOperation`。`complete`/`fail`/`cancel` 后记录紧凑化，`batches` 保持为 `[]`；仅活动构建或未迁移旧记录保留逐批摘要。终态零归属摘要按管理器 `maxTerminalRecords`/`terminalRetentionTicks` 界限自动回收，Addon 控制器将其对齐到 `maxHistoryJobs`（32）与 `dedupTicks`（6000 tick），不回收活动、仍有归属的 complete/partial 记录。
- `demolish`：`params: { id, replacement?, operationId? }`（默认精准模式），返回操作描述。仅处理实例实际记录且当前状态匹配的格；玩家修改（`modified`）、未确认归属（`ownership-unverified`/`ownership-unknown`）、快照证明施工前已有同种方块（`preexisting-same`）与保护区/越界格跳过并在 `result.skippedByReason` 报告，绝不触碰未记录方块。
- `demolish`（显式 opt-in 整盒强拆）：`params: { id, forceClear: true, confirm: true, operationId? }`。使用实例实际写入的半开 `bounds`（如绯云城 `[33,-60,-99)..[126,-4,-5)`，489,552 格），**会删除包围盒内所有方块，包括不属于该实例的额外内容**；不能与 `replacement` 同用。要求服务端 `clear` 权限（默认关闭，不是复用 `demolish` 权限）、显式 `confirm: true`、保护盒/授权范围/高度范围检查、`maxClearCells` 体积上限，并拒绝活动构建/活动操作/其他实例记录重叠。操作宿主 kind 为 `force-clear`，结果 `{kind:'force-clear', mode:'force-clear', box, totalCells, writtenCells, fillCalls, ticks, status, remainingCells, readCells:0, verifiedCells:0, warning}`；成功后将实例置为 `demolished`、清空 owning 条目并消费快照，取消/失败时恢复操作前状态并保留原归属并写入 `lastOperation` 失败/取消记录。取消/失败仍释放区块租约；相同 `operationId` + 相同请求幂等返回已有操作。
- `restore`：`params: { id, operationId? }`；要求该实例有完整 `snapshot.state === 'complete'` 且无无法还原的特殊数据，否则在操作创建前返回 `INVALID`。逐格比对当前状态后写回快照原状态，同样跳过冲突并报告。
- `clear`：`params: { box: { min:[x,y,z], max:[x,y,z] }, confirm: true, operationId? }`；独立权限 `clear` 默认关闭，缺少 `confirm: true` 返回 `INVALID`，越界/保护区/活跃工作/其他实例重叠分别返回 `FORBIDDEN`/`CONFLICT`，体积超过 `maxClearCells` 返回 `INVALID`。默认使用快速分块路径：16×16 水平区块列切片、单盒 ≤32,768 格、缓存 air permutation，原生 `fillBlocks` 整盒写空气，不逐格读取/验证，结果 `mode:'fast-chunked'`、`readCells:0`、`verifiedCells:0`、`fillCalls` 为实际原生调用数；不依赖实例或快照、不恢复原状、不创建实例记录。相同 box + 相同 `operationId` 幂等返回已有操作，重复清场空气幂等。
- `operation`：`params: { id }` → 操作描述；`cancelOperation`：`params: { id }` 取消并等待终态。操作描述含 `id/kind/instanceId?/box?/phase/progress`，成功终态带原始 `result`（拆除/恢复含 `writtenCells/skippedByReason/remainingCells/status`，快速清场/强拆含 `mode/box/fillCalls/ticks/readCells/verifiedCells`）与更新后的 `instance` 摘要；失败/取消终态带 `error:{code,message,partial?}` 并（若为实例操作）附带当前 `instance` 摘要。`phase` 为 `validating`/`writing`/`done`/`failed`/`cancelled`。

计划提交的 `params` 仍兼容 `{ plan }` 或直接传清单，另接受可选 `snapshot`、`confirmOverwrite`。实例操作按 tick 有界执行（Addon 控制器默认每 tick 读取 2048 格/写入 512 格/32 次写入调用，快速清场默认每 tick `maxClearCellsPerTick=32,768` 格且受 `maxWriteCallsPerTick` 限制；`bewrightInstanceLimits` 可配置，保守模式 `512/512/32/32768`）；快照捕获使用独立异步操作，先完成再开始写入。实例持久化使用动态属性分片前缀 `bewright.inst.v1.`，损坏记录 fail-closed；详见[Addon 实例管理核心](addon-instances.md)。

#### `job` / `cancel`

请求 `params: { "id": "task-id" }`。

`build`、`plan`、`planBatch`、`job`、`cancel` 的 `result` 共享同一任务描述结构：

```json
{
  "id": "task-id",
  "phase": "writing",
  "progress": {
    "phase": "writing",
    "blocksWritten": 16,
    "totalBlocks": 64,
    "generationSteps": 12
  }
}
```

- `phase` 直接来自 SDK 的 `BuildProgress.phase`：运行中为 `validating` / `generating` / `writing`，终态为 `done` / `failed` / `cancelled`。
- 成功终态额外包含 `stats`、`bounds`、`anchors`，以及 `result: { bounds, anchors, stats }`；`bounds` 是世界坐标半开范围（空模型为 `null`），`anchors` 是世界坐标命名锚点对象。
- 失败终态包含 `reason` 与 `error: { code, message, stats? }`；`code` 为 `BuildError.code`（如 `INVALID` / `UNLOADED` / `WRITE_FAILED` / `CANCELLED`），`message` 为原因。取消时 `phase` 为 `cancelled`。
- 运行中不伪造 `stats` 或最终 `result`；`stats` 仅在终态可用。
- 计划任务还包含 `planDigest` 与 `upload: { totalBatches, receivedBatches, cachedBytes }`；开始写入后 `cachedBytes` 归零表示已释放批次缓存。集成计划另含 `timings`：`batchValidateMs`（Addon 侧批次解析/摘要/校验累计，处于相应 HTTP 批次请求内）、`admissionMs`（合并计划与 `beginBuild` 准入，处于最后一批请求内，与 `batchValidateMs` 分开计时）、`chunksMs`（区块租约获取/等待）、`baselineMs`/`baselineTicks`（施工前基线，含每 tick 调度等待）、`writeMs`（从调用 `startPlacement` 到 placement 任务结算的墙钟，包含其中的 `hookMs` 与 `periodicFlushMs`）、`hookMs`、`hookCalls`、`maxBlocksPerHookTick`/`maxCallsPerHookTick`、`periodicFlushMs`（写窗口内 `recordBatch` 同步落盘累计，与 `writeMs` 重叠）、`finalFlushMs`、`completeMs`（写窗口后的终态刷新与 `complete` 落盘）、`flushMs`/`flushCount`（全部 `recordBatch` 同步落盘累计与次数，含终态刷新）、`maxBufferedCells`、`totalMs`（Addon 从创建计划任务到结算的总墙钟，含等待批次 HTTP/准入与上述阶段；不包含计划本地编译、客户端轮询间隔和响应传输）。除标明为子集/重叠外，各阶段按先后顺序相加；`baselineMs` 与 `writeMs` 均包含游戏 tick 等待，不能当作纯 CPU 时间。
- `cancel` 对活跃任务调用 `job.cancel()` 并等待其 `done` 结算后返回；对已终态任务幂等返回当前状态。取消不回滚已经写入的方块。
- 未知或已过期任务 ID 返回 `NOT_FOUND`。
- 预期请求校验（权限、非法参数、非法程序、越界、非法状态等）在 `system.run` 调度回调内部直接同步 `try/catch` 形成 `ok:false` 错误响应，不通过 async 函数抛出 reject；运行时异步 `job.done` 的成功/失败均被显式观察、记录并对外报告，不会丢失真实错误或产生未处理拒绝。

## 任务并发、幂等、去重窗口与历史

- **并发上限**：默认最多 `2` 个活跃（非终态）任务；新 ID 达到上限返回 `BUSY`。同一 ID 的幂等重复请求直接返回已有任务，不占新槽位。
- **任务 ID 幂等**：对相同 ID 与相同请求指纹（`program`、`origin`、`dimension`、已解析规范化 `params`）重复 `build` 时，不重新启动任务，直接返回该任务当前状态或终态结果。相同 ID 但请求指纹不同返回 `CONFLICT`。
- **计划任务幂等**：相同任务 ID + 相同 `planDigest` 重复 `plan` 返回已有任务；相同 ID 不同清单、或同 ID 已有 `ProgramV1` 任务返回 `CONFLICT`。批次按 `(任务 ID, 批次序号)` 去重，相同内容重复提交返回当前任务；同序号不同内容返回 `CONFLICT`；已取消、失败、过期或已开始写入后的新批次被拒绝且缓存已释放。
- **去重窗口**：终态任务完成后保留 `6000` tick（20 TPS 下约 5 分钟）用于幂等查询/取消与结果查询；超过窗口或超出历史数量后移除，相同 ID 可重新使用。
- **历史数量**：非活跃终态任务最多保留最近 `32` 条（先按完成 tick 淘汰最旧），活跃任务不计入历史淘汰。被淘汰的任务 `job`/`cancel` 返回 `NOT_FOUND`。

## 本地测试覆盖

`tests/engine/addon.test.ts` 使用注入的 fake host/socket/job 覆盖：无配置/无效配置拒绝连接且日志不含令牌、`Authorization` header 与 `hello`/`ready` 握手、会话/世界标识轮换、`players`/`inspect`/`build`/`job`/`cancel` 协议与错误码、overworld/配置范围/512 格/方块白名单/整数参数/大小限制、可写 tick 延迟、预期校验错误在调度 tick 内同步形成错误响应、异步 `job.done` 失败被观察报告、取消不回滚语义、并发 `BUSY`、任务幂等与 `CONFLICT`、历史淘汰与去重窗口过期、有界退避与失败上限、断线后任务继续且不重放旧请求/旧响应、旧会话消息丢弃。

`tests/engine/addon-plan.test.ts` 覆盖计划清单提交、批次去重/冲突、未齐不写入、范围/高度/摘要/策略/状态解析/预算拒绝、上传期限、取消释放缓存、并发/ID 冲突、有效验证级别与生命周期钩子；`tests/engine/build-plan.test.ts` 覆盖编译/拆分/校验与方块策略。

`tests/engine/addon-build.test.ts` 调用真实 `bun apps/addon/build.ts --out` 生成临时行为包，检查 `manifest.json`（含 `@minecraft/server-admin` 的 BDS 模块版本 `1.0.0-beta`）、固定 UUID/依赖、外置模块、脚本无 Node/Bun 内部依赖与无内嵌令牌，以及拒绝覆盖非空目录和缺失 `--out`。

`tests/engine/addon-instances-integration.test.ts` 覆盖集成路径（直接 `startPlacement`、`order:'chunk'`/`batchMode:'hybrid'` 默认与保守 `layer`/`boxes` 配置、每 tick 预算、快照先于写入、实例查询/覆盖冲突/权限/拆除/恢复/快速分块清场与整盒强拆/取消与区域租约、缓冲刷新时间/格数上界与 `timings` 统计、操作幂等 replay）；`tests/engine/addon-instances.test.ts` 覆盖空间索引计划覆盖校验、状态解析缓存、落盘失败回滚、基线/拆除跳过特殊组件读取与同材质覆盖冲突、快速清场分块体积/无读取/每 tick 预算/冲突/取消失败、强拆权限/保护区/体积/其他实例冲突/成功状态/失败恢复/重试；`tests/engine/addon-instances-bedrock.test.ts` 验证 Bedrock 适配器跳过/保留特殊组件检查及 air permutation 缓存与分块无读取；`tests/engine/connect-instances.test.ts` 与 `tests/engine/instance-cli.test.ts` 覆盖 HTTP 路由、客户端与 CLI 参数（含 `--force-clear --confirm`）。隔离 BDS `1.26.70.3` M5.5 联调在临时新世界验证了在线计划快照/实例记录、CLI 查询/拆除/恢复/清场、冲突跳过、覆盖转移、同材质覆盖、远端自动区块租约、原始绯云城计划性能与 489,552 格整盒强拆/155,952 格快速清场（`--large` 53 项、`--citadel` 50 项检查通过，见[隔离 BDS smoke 验证](bedrock-smoke.md)）；尚未发布，也未完成客户端外观/交互实测。
