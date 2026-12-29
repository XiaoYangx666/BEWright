# BEWright 官方薄 Addon（BDS）

这是 BEWright SDK 的最小 BDS 行为包：通过 `@minecraft/server-admin` 读取配置，通过 `@minecraft/server-net` 的 WebSocket 连接外部控制器，在游戏内调用公开的 `parseProgram` + `startBuild` 读写 **overworld**。Addon 不内置任何令牌、不访问 BEGame、不执行任意命令或 JS。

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
  "bewrightBounds": "{\"min\":[-64,0,-64],\"max\":[64,100,64]}"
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
- 所有世界读取（`players` / `inspect`）与 `build` 启动都通过 `system.run` 排到可写的游戏 tick；实际写入由 `startBuild` 按 tick 预算执行。取消不会回滚已写入方块。
- 方块的合法集合仅限 `minecraft:` 命名空间白名单：`stone`、`stone_bricks`、`air`、`dirt`、`cobblestone`、`oak_planks`、`glass`、`oak_log`；不含会掉落的 sand/gravel 及危险/未知方块、其他 namespace。
- 并发/历史限制：最多 2 个活跃任务；最多保留最近 32 条终态任务；终态任务在完成后 6000 tick（约 5 分钟）内保留用于幂等查询/取消，过期或超出历史数量后被移除。相同任务 ID + 相同请求在去重窗口内幂等返回已有任务状态（不重复启动）；相同 ID 但请求不同返回 `CONFLICT`。
- `inspect` 每次最多 512 格（半开区域体积）；`params` 只接受整数（安全整数），大小和键受程序参数校验约束；`program` 默认限额由 `parseProgram` 强制（最大 65536 字节等）。

协议方法：`players`、`inspect`、`build`、`job`、`cancel`（详见 `docs/addon.md`）。错误码：`INVALID`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`BUSY`、`UNLOADED`。
