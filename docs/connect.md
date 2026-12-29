# Agent 连接桥实操（`/mc/`）

面向本机 Agent 的最小无 MCP 流程：先用连接桥做只读检查，人工确认目标场地可写后，再单独执行一次写入并回读。启动方式、鉴权、完整协议和错误码见 [CLI 参考](cli.md)；Addon 配置、`bewrightBounds`、方块白名单与任务生命周期见 [官方薄 Addon（BDS）与协议](addon.md)。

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

// 无论成功、失败还是取消，都用 inspect 回读；不要把回读缺失误判为未执行。
console.log(await call('/inspect', { method: 'POST', body: JSON.stringify(box) }));
```

## 超时、重连与边界

- **超时先查原 ID**：查询超时或有界等待耗尽时，只继续 `GET /mc/jobs/<原ID>`（以及 `GET /mc/status`），不要自动重新 `POST /mc/build`。若返回 `NOT_FOUND`，按任务未知处理，不擅自换 ID 重放。
- **重连换世界不重试**：`status.session` 变化或在 Addon 重载/换世界后，不要重发旧写入；重新 `inspect`、重新人工确认，再用新的任务 ID。桥不保存任务、不自动重放；断线会清理在途 HTTP/WS 请求。
- **授权与取消**：`build` 只允许 `overworld` 且必须落在 Addon 配置的 `bewrightBounds` / 方块白名单内；越界或违规由宿主拒绝。`DELETE /mc/jobs/:id` 取消活跃任务，但**取消、失败或超时都不回滚已写入方块**；最终以 `inspect` 回读和人工记录为准。完整参数、限制与错误码见 [Addon 协议](addon.md) 与 [CLI 参考](cli.md)。
