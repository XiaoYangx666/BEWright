# Agent 连接桥实操（`/mc/`）

面向本机 Agent 的最小无 MCP 流程：先用连接桥做只读检查，人工确认目标场地可写后，再单独执行一次写入并回读。启动方式、鉴权、完整协议和错误码见 [CLI 参考](cli.md)；Addon 配置、`bewrightBounds`、方块策略与任务生命周期见 [官方薄 Addon（BDS）与协议](addon.md)。本地 TypeScript 建筑也可编译为 `BuildPlan` 分批上传（见[BuildPlan 与在线施工计划](build-plan.md)）。

前提：已启动 `BEWRIGHT_TOKEN=<至少32字符> bun dist/cli/index.js connect --port 4100`（或 `preview ... --watch/--agent --connect --port 4100`），且游戏内 Addon 已连接并收到 `ready`。令牌只从环境变量读取，不写入脚本、日志或命令输出。

## 只读阶段

先保存为 `read.ts`，用 `bun read.ts` 运行。它只发只读请求，不包含写入逻辑：

```ts
const base = 'http://127.0.0.1:4100/mc';
const token = process.env.BEWRIGHT_TOKEN;
if (!token || token.length < 32) throw new Error('set BEWRIGHT_TOKEN (>=32 chars)');
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

async function call(path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = body?.error;
    throw new Error(`${path}: HTTP ${response.status} ${error?.code ?? 'ERROR'} ${error?.message ?? ''}`);
  }
  return body;
}

const origin = { x: 10, y: 64, z: 20 }; // 在默认示例 bewrightBounds [-64,64)×[0,100)×[-64,64) 内；换成人工确认过的目标点
const box = {
  dimension: 'overworld',
  min: [origin.x, origin.y, origin.z],
  max: [origin.x + 1, origin.y + 1, origin.z + 1],
};

console.log(await call('/status')); // { connected, session }
console.log(await call('/players'));
console.log(await call('/inspect', { method: 'POST', body: JSON.stringify(box) }));
```

先检查 `status.connected === true` 和 `session`；若 Addon 刚重连或换了世界，`session` 会变化，应重新确认目标世界与场地。根据 `players`、`inspect` 的返回和当前世界授权人工确认：范围可写、无保护/建筑冲突、目标格未被占用。只读阶段不执行写入。

## 写入阶段（人工确认后）

确认场地后才创建独立脚本 `write.ts`；复用上面的 `call`、`origin`、`box`。每次写入必须显式生成**新的任务 ID**，不要复用旧 ID 重试：

```ts
const jobId = crypto.randomUUID();
console.log('jobId', jobId); // 在 POST /build 前打印：即使 fetch 超时，也只用这个 ID 查询原任务

const program = {
  version: 1,
  id: 'agent-stone-block',
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  params: { height: { type: 'int', default: 1, min: 1, max: 1 } },
  body: [
    { op: 'let', name: 'h', value: 'height' },
    { op: 'fill', min: [0, 0, 0], max: [1, 'h', 1], block: 'minecraft:stone' },
  ],
};

const build = await call('/build', {
  method: 'POST',
  body: JSON.stringify({
    id: jobId,
    program: JSON.stringify(program),
    origin,
    dimension: 'overworld',
    params: { height: 1 },
  }),
});
console.log('started', build.phase);

let current = build;
const deadline = Date.now() + 30_000; // 有界等待：例如 30 秒
while (!['done', 'failed', 'cancelled'].includes(current.phase)) {
  if (Date.now() >= deadline) {
    console.error(`等待超时：只查询原任务 GET /mc/jobs/${jobId}，不要重发 build`);
    break;
  }
  await Bun.sleep(500);
  current = await call(`/jobs/${encodeURIComponent(jobId)}`);
  console.log(current.phase, current.progress);
}

if (current.phase === 'writing' || current.phase === 'generating' || current.phase === 'validating') {
  // 需要中止时：
  // current = await call(`/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

// 需要额外核对且目标仍已加载时，可针对关键位置回读：
// console.log(await call('/inspect', { method: 'POST', body: JSON.stringify(box) }));
```

## 本地 TS 生成与 BuildPlan 上传

Agent 先在本机用 Bun 生成并确认模型（`build` / `preview` 或自己的脚本），再用 `plan` 编译并上传同一模型；桥只转发 `BuildPlan` 清单和放置计划批次，不传输 TS/JS 源码：

```sh
bun dist/cli/index.js preview my-building --param height=4
bun dist/cli/index.js plan my-building --origin 10,64,20 --param height=4 --task-id my-task-1 --port 4100
```

脚本 API 也可用 `@bewright/core` 的 `compileBuildPlan(world, options)` 生成 `{ plan, batches }`，再经 `src/connect` 导出的 `submitBuildPlan` / `waitForBuildPlanJob` 上传与查询。协议为 `POST /mc/plans`、`POST /mc/plans/:id/batches/:index`；任务进度、取消和查询仍用 `/mc/jobs/:id`。批次未齐不会开始写入；上传超时/断线后只查询原任务，不要换新 ID 重发。清单字段、预算、策略与校验规则见 [BuildPlan 与在线施工计划](build-plan.md)；实例记录、拆除/恢复/清场规则与协议见 [Addon 实例管理核心](addon-instances.md)。

## 实例查询、拆除、恢复与清场

在线计划成功写入后会按任务 ID 保存实例记录；普通默认 `full` 验证写入的格为 `confirmed`，可安全拆除，未记录或玩家修改的格不会被误删。可通过已鉴权 HTTP、Addon 协议或 CLI 操作：

```sh
# 查询
bun dist/cli/index.js instances --port 4100 --json
bun dist/cli/index.js instance <taskId> --port 4100 --json

# 精准拆除（modified/未确认归属格跳过并报告；不加 --replacement 写空气）
BEWRIGHT_TOKEN="$BEWRIGHT_TOKEN" bun dist/cli/index.js demolish <taskId> --port 4100 --wait-ms 30000

# 显式整盒强拆（opt-in；使用实例实际写入半开 bounds，删除盒内全部额外内容；需 clear 权限 + 确认）
BEWRIGHT_TOKEN="$BEWRIGHT_TOKEN" bun dist/cli/index.js demolish <taskId> --force-clear --confirm --port 4100 --wait-ms 60000

# 可选恢复：仅当提交计划时带 snapshot:true 且快照完整才允许
bun dist/cli/index.js plan my-building --origin 10,64,20 --task-id <id> --snapshot
BEWRIGHT_TOKEN="$BEWRIGHT_TOKEN" bun dist/cli/index.js restore <id> --port 4100 --wait-ms 30000

# 独立授权快速分块清场：服务端必须开启 clear 权限，且必须 --confirm；不依赖实例/快照
BEWRIGHT_TOKEN="$BEWRIGHT_TOKEN" bun dist/cli/index.js clear --min 10,64,20 --max 14,65,24 --confirm --port 4100
```

对应 HTTP：`GET /mc/instances`、`GET /mc/instances/:id`、`POST /mc/instances/:id/demolish`（精准默认；整盒强拆 body `{forceClear:true, confirm:true, operationId?}`）、`POST /mc/instances/:id/restore`、`POST /mc/clear`（`{box, confirm:true, operationId?}` 快速分块）、`GET /mc/operations/:id`、`DELETE /mc/operations/:id`；`POST /mc/plans` 请求体可为裸清单或 `{plan, snapshot?, confirmOverwrite?}`。拆除/恢复/清场/强拆返回操作描述，含 `id/kind/phase/progress/box?`，可通过 `/mc/operations/:id` 有界轮询或取消；终态 `result` 对精准拆除给出 `writtenCells/skippedByReason/remainingCells`，对快速清场/强拆给出 `mode/box/fillCalls/ticks/readCells:0/verifiedCells:0`（强拆还含 `status/remainingCells/warning`）。Addon 服务端权限由 `bewrightInstancePermissions` 控制（`overwrite`/`clear` 默认关闭），客户端不能放宽；精准拆除用 `demolish`，`clear` 与 `demolish --force-clear` 必须独立 `clear` 权限且显式确认，拒绝越界/保护区/活动任务与其他实例冲突；区块由 Addon 临时租约自动加载并在操作结束后释放。

## 超时、重连与边界

- **区块加载**：官方 Addon 在 `build` 前临时加载声明范围（最多 64 个水平区块），任务结束后释放。`inspect` 不加载区块，返回 `UNLOADED` 仅说明当时无法读取，不能据此重发任务或推断场地为空。施工前无法核实场地时，先通过现场确认等方式核实授权与覆盖风险。

- **超时先查原 ID**：查询超时或有界等待耗尽时，只继续 `GET /mc/jobs/<原ID>`（以及 `GET /mc/status`），不要自动重新 `POST /mc/build`。若返回 `NOT_FOUND`，按任务未知处理，不擅自换 ID 重放。
- **重连换世界不重试**：`status.session` 变化或在 Addon 重载/换世界后，不要重发旧写入；重新 `inspect`、重新人工确认，再用新的任务 ID。桥不保存任务、不自动重放；断线会清理在途 HTTP/WS 请求。
- **授权与取消**：`build`、`plan` 与 `planBatch` 只允许 `overworld`，目标必须落在 Addon 配置的 `bewrightBounds` / `dimension.heightRange` 与 `bewrightBlockPolicy` 内；越界、被禁方块或无法解析的批次由宿主在写入前拒绝。`DELETE /mc/jobs/:id` 取消活跃任务，但**取消、失败或超时都不回滚已写入方块**；最终以 `inspect` 回读和人工记录为准。完整参数、限制与错误码见 [Addon 协议](addon.md)、[BuildPlan](build-plan.md) 与 [CLI 参考](cli.md)。
