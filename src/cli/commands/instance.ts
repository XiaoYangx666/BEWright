import { parseArgs } from 'node:util';
import { parseTriple } from '../args.js';
import { EXIT, UsageError } from '../errors.js';
import {
  clearArea,
  demolishInstance,
  getInstance,
  listInstances,
  restoreInstance,
  waitForOperation,
  type InstanceOperationView,
} from '../../connect/instance-client.js';

const COMMON_HELP = `  --url URL               bridge base URL (default http://127.0.0.1:4100/mc)
  --port N                local bridge port when --url is omitted (default 4100)
  --json                  print the machine-readable result`;

export const INSTANCES_HELP = `bewright instances [options]

Lists persistent construction instances from the local /mc/ bridge.

${COMMON_HELP}

Requires BEWRIGHT_TOKEN (same token as the bridge).`;

export const INSTANCE_HELP = `bewright instance <id> [options]

Shows one persistent construction instance, its recorded cells, snapshot state
and last operation.

${COMMON_HELP}

Requires BEWRIGHT_TOKEN (same token as the bridge).`;

export const DEMOLISH_HELP = `bewright demolish <id> [options]

Precisely demolishes cells owned by an instance (writes air by default; cells
modified by players or with uncertain ownership are skipped and reported).
Waits for the operation to reach a terminal phase unless --wait-ms 0.

  --replacement JSON      optional replacement block state, e.g. '{"name":"minecraft:air"}'
  --force-clear           opt-in whole-box fast clear of the instance's actual written
                          half-open bounds using chunked native fills; deletes ALL blocks
                          inside the bounding box, including extra blocks not owned by the
                          instance; requires --confirm and server clear permission
  --confirm               required explicit confirmation for --force-clear
  --operation-id ID       optional fixed operation id (same id + same request is idempotent)
  --wait-ms N             wait timeout in ms (default 30000; 0 = do not poll)
  --poll-ms N             polling interval in ms (default 250)
${COMMON_HELP}

Requires BEWRIGHT_TOKEN (same token as the bridge).`;

export const RESTORE_HELP = `bewright restore <id> [options]

Restores cells owned by an instance to the complete pre-write full snapshot.
Refused when the instance has no complete snapshot; modified/uncertain cells
are skipped and reported. Waits for terminal operation unless --wait-ms 0.

  --operation-id ID       optional fixed operation id
  --wait-ms N             wait timeout in ms (default 30000; 0 = do not poll)
  --poll-ms N             polling interval in ms (default 250)
${COMMON_HELP}

Requires BEWRIGHT_TOKEN (same token as the bridge).`;

export const CLEAR_HELP = `bewright clear --min x,y,z --max x,y,z --confirm [options]

Independently authorized fast clear: writes explicit air across the half-open
box using chunk-sized native fills (no per-cell reads or verification). It does
not depend on instances or snapshots, rejects overlaps with instances/active jobs,
and does not restore original terrain. The Addon must separately enable the clear
permission (default off). Repeating the same box/operation id is idempotent.

  --min x,y,z             half-open minimum corner (inclusive)
  --max x,y,z             half-open maximum corner (exclusive)
  --confirm               required explicit confirmation for clear
  --operation-id ID       optional fixed operation id (same id + same request is idempotent)
  --wait-ms N             wait timeout in ms (default 30000; 0 = do not poll)
  --poll-ms N             polling interval in ms (default 250)
${COMMON_HELP}

Requires BEWRIGHT_TOKEN (same token as the bridge).`;

function parseNonNegativeInt(raw: string | undefined, label: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new UsageError(`${label} must be a non-negative integer`);
  return value;
}

function parsePositiveInt(raw: string | undefined, label: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new UsageError(`${label} must be a positive integer`);
  return value;
}

function bridgeTarget(values: { url?: string; port?: string }): string {
  const port = parsePositiveInt(values.port, '--port', 4100);
  if (port > 65535) throw new UsageError('--port must be an integer from 0 to 65535');
  return values.url ?? `http://127.0.0.1:${port}/mc`;
}

function requireToken(): string {
  const token = process.env.BEWRIGHT_TOKEN;
  if (!token) throw new UsageError('BEWRIGHT_TOKEN is required');
  return token;
}

function printOperation(op: InstanceOperationView, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(op)}\n`);
    return;
  }
  console.log(`${op.id} ${op.kind}: ${op.phase}`);
  if (op.progress) {
    console.log(
      `processed=${op.progress.processedCells ?? 0} written=${op.progress.writtenCells ?? 0} skipped=${op.progress.skippedCells ?? 0} total=${op.progress.totalCells ?? 0}`,
    );
  }
  if (op.error) console.log(`error ${String(op.error.code ?? 'ERROR')}: ${String(op.error.message ?? '')}`);
  if (op.result && typeof op.result === 'object') {
    const result = op.result as Record<string, unknown>;
    if (result.skippedByReason) console.log(`skipped: ${JSON.stringify(result.skippedByReason)}`);
    if (typeof result.remainingCells === 'number') console.log(`remaining cells: ${result.remainingCells}`);
    if (typeof result.status === 'string') console.log(`instance status: ${result.status}`);
    if (typeof result.fillCalls === 'number') console.log(`fill calls: ${result.fillCalls}`);
    if (typeof result.mode === 'string') console.log(`mode: ${result.mode}`);
  }
}

async function finishOperation(
  initial: InstanceOperationView,
  options: {
    baseUrl: string;
    token: string;
    waitMs: number;
    pollMs: number;
    json: boolean;
  },
): Promise<number> {
  const initialTerminal =
    initial.phase === 'done' || initial.phase === 'failed' || initial.phase === 'cancelled';
  if (options.waitMs <= 0 || initialTerminal) {
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({
          operationId: initial.id,
          terminal: initialTerminal,
          timedOut: false,
          ...(options.waitMs <= 0 ? { submitted: true } : {}),
          operation: initial,
        })}\n`,
      );
    } else {
      printOperation(initial, false);
    }
    return initial.phase === 'done' || initial.phase === 'cancelled' ? EXIT.ok : EXIT.failed;
  }
  const waited = await waitForOperation({
    baseUrl: options.baseUrl,
    token: options.token,
    operationId: initial.id,
    waitMs: options.waitMs,
    pollMs: options.pollMs,
  });
  if (waited.timedOut) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ...waited, submitted: true })}\n`);
    } else {
      console.error(
        `等待超时：操作 ${initial.id} 仍未终态；只查询 GET /mc/operations/${initial.id}，不要重复提交`,
      );
    }
    return EXIT.failed;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ operationId: waited.operationId, terminal: waited.terminal, operation: waited.operation })}\n`);
  } else {
    printOperation(waited.operation, false);
  }
  return waited.operation.phase === 'done' ? EXIT.ok : EXIT.failed;
}

export async function instancesCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const baseUrl = bridgeTarget(values);
  const token = requireToken();
  const result = await listInstances({ baseUrl, token });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (result.instances.length === 0) {
    console.log('no instances');
  } else {
    for (const raw of result.instances) {
      const instance = raw as {
        id?: unknown;
        status?: unknown;
        recorded?: { cells?: unknown };
        snapshot?: { state?: unknown };
      };
      console.log(
        `${String(instance.id)} ${String(instance.status)} cells=${String(instance.recorded?.cells ?? 0)} snapshot=${String(instance.snapshot?.state ?? 'none')}`,
      );
    }
  }
  return EXIT.ok;
}

export async function instanceCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const id = positionals[0];
  if (!id) throw new UsageError('Usage: bewright instance <id> [options]');
  const baseUrl = bridgeTarget(values);
  const token = requireToken();
  const result = await getInstance({ baseUrl, token, id });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    const instance = result.instance as {
      id?: unknown;
      status?: unknown;
      planDigest?: unknown;
      recorded?: { cells?: unknown; confirmedCells?: unknown; unverifiedCells?: unknown; unknownCells?: unknown };
      snapshot?: { state?: unknown; cells?: unknown };
      stopReason?: { code?: unknown; reason?: unknown };
      lastOperation?: unknown;
    };
    console.log(`${String(instance.id)} ${String(instance.status)} digest=${String(instance.planDigest ?? '')}`);
    console.log(
      `recorded cells=${String(instance.recorded?.cells ?? 0)} confirmed=${String(instance.recorded?.confirmedCells ?? 0)} unverified=${String(instance.recorded?.unverifiedCells ?? 0)} unknown=${String(instance.recorded?.unknownCells ?? 0)}`,
    );
    console.log(`snapshot=${String(instance.snapshot?.state ?? 'none')} cells=${String(instance.snapshot?.cells ?? 0)}`);
    if (instance.stopReason) console.log(`stop=${String(instance.stopReason.code)}: ${String(instance.stopReason.reason)}`);
  }
  return EXIT.ok;
}

export async function demolishCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      replacement: { type: 'string' },
      'force-clear': { type: 'boolean' },
      confirm: { type: 'boolean' },
      'operation-id': { type: 'string' },
      'wait-ms': { type: 'string' },
      'poll-ms': { type: 'string' },
    },
    strict: true,
  });
  const id = positionals[0];
  if (!id) throw new UsageError('Usage: bewright demolish <id> [options]');
  const baseUrl = bridgeTarget(values);
  const token = requireToken();
  const forceClear = values['force-clear'] === true;
  let replacement: { name: string; states?: Record<string, string | number | boolean> } | undefined;
  if (values.replacement !== undefined) {
    try {
      const parsed = JSON.parse(values.replacement) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('must be a JSON object');
      replacement = parsed as { name: string; states?: Record<string, string | number | boolean> };
    } catch (error) {
      throw new UsageError(`--replacement must be a valid block state JSON object: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (forceClear) {
    if (values.confirm !== true) throw new UsageError('--force-clear requires --confirm');
    if (replacement !== undefined) throw new UsageError('--force-clear cannot be combined with --replacement');
    console.error(
      '警告：--force-clear 将使用分块原生填充清空该实例实际写入的整个半开包围盒，' +
        '会同时删除包围盒内不属于该实例的额外内容，且不可恢复；需要服务端开启独立 clear 权限。',
    );
  } else if (values.confirm === true) {
    throw new UsageError('--confirm is only valid with --force-clear');
  }
  const op = await demolishInstance({
    baseUrl,
    token,
    id,
    ...(replacement === undefined ? {} : { replacement }),
    ...(forceClear ? { forceClear: true, confirm: true } : {}),
    ...(values['operation-id'] === undefined ? {} : { operationId: values['operation-id'] }),
  });
  return finishOperation(op, {
    baseUrl,
    token,
    waitMs: parseNonNegativeInt(values['wait-ms'], '--wait-ms', 30_000),
    pollMs: parsePositiveInt(values['poll-ms'], '--poll-ms', 250),
    json: values.json === true,
  });
}

export async function restoreCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      'operation-id': { type: 'string' },
      'wait-ms': { type: 'string' },
      'poll-ms': { type: 'string' },
    },
    strict: true,
  });
  const id = positionals[0];
  if (!id) throw new UsageError('Usage: bewright restore <id> [options]');
  const baseUrl = bridgeTarget(values);
  const token = requireToken();
  const op = await restoreInstance({
    baseUrl,
    token,
    id,
    ...(values['operation-id'] === undefined ? {} : { operationId: values['operation-id'] }),
  });
  return finishOperation(op, {
    baseUrl,
    token,
    waitMs: parseNonNegativeInt(values['wait-ms'], '--wait-ms', 30_000),
    pollMs: parsePositiveInt(values['poll-ms'], '--poll-ms', 250),
    json: values.json === true,
  });
}

export async function clearCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      min: { type: 'string' },
      max: { type: 'string' },
      confirm: { type: 'boolean' },
      'operation-id': { type: 'string' },
      'wait-ms': { type: 'string' },
      'poll-ms': { type: 'string' },
    },
    strict: true,
  });
  if (values.min === undefined || values.max === undefined)
    throw new UsageError('--min x,y,z and --max x,y,z are required');
  if (values.confirm !== true) throw new UsageError('clear requires --confirm');
  let min: [number, number, number];
  let max: [number, number, number];
  try {
    min = parseTriple(values.min, '--min');
    max = parseTriple(values.max, '--max');
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (min.some((value, axis) => value >= max[axis]!))
    throw new UsageError('--min must be strictly less than --max on every axis');
  const baseUrl = bridgeTarget(values);
  const token = requireToken();
  const op = await clearArea({
    baseUrl,
    token,
    box: { min, max },
    confirm: true,
    ...(values['operation-id'] === undefined ? {} : { operationId: values['operation-id'] }),
  });
  return finishOperation(op, {
    baseUrl,
    token,
    waitMs: parseNonNegativeInt(values['wait-ms'], '--wait-ms', 30_000),
    pollMs: parsePositiveInt(values['poll-ms'], '--poll-ms', 250),
    json: values.json === true,
  });
}
