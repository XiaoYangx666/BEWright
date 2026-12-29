import { CONNECT_DEFAULT_PORT, ConnectError } from './protocol.js';

export const INSTANCE_DEFAULT_BASE_URL = `http://127.0.0.1:${CONNECT_DEFAULT_PORT}/mc`;

export type InstanceClientOptions = Readonly<{
  baseUrl?: string;
  token: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}>;

export type InstanceBox = Readonly<{
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}>;

export type InstanceOperationView = Readonly<{
  id: string;
  kind: string;
  phase: string;
  instanceId?: string;
  progress?: {
    processedCells?: number;
    totalCells?: number;
    writtenCells?: number;
    skippedCells?: number;
    ticks?: number;
  };
  result?: unknown;
  error?: { code?: string; message?: string; partial?: unknown };
  instance?: unknown;
  [key: string]: unknown;
}>;

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const value = (baseUrl ?? INSTANCE_DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(value)) throw new ConnectError('INVALID', 'Bridge base URL must be http(s)', 400);
  return value;
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label?: string,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    throw new ConnectError(
      'UNLOADED',
      `Connect bridge request failed: ${error instanceof Error ? error.message : String(error)}${label ? ` (${label})` : ''}`,
      503,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    const code = typeof error?.code === 'string' ? error.code : 'INTERNAL';
    const message = typeof error?.message === 'string' ? error.message : `HTTP ${response.status}`;
    throw new ConnectError(code, label ? `${message} (${label})` : message, response.status);
  }
  return body;
}

function requireClient(input: InstanceClientOptions): {
  fetchImpl: typeof fetch;
  base: string;
  headers: Record<string, string>;
  timeoutMs: number;
} {
  if (!input.token) throw new ConnectError('UNAUTHORIZED', 'BEWRIGHT_TOKEN is required', 401);
  const fetchImpl = input.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ConnectError('INTERNAL', 'fetch is unavailable', 500);
  return {
    fetchImpl,
    base: normalizeBaseUrl(input.baseUrl),
    headers: {
      Authorization: `Bearer ${input.token}`,
      'Content-Type': 'application/json',
    },
    timeoutMs: input.requestTimeoutMs ?? 30_000,
  };
}

function isTerminalOperation(operation: unknown): boolean {
  if (!operation || typeof operation !== 'object') return false;
  const phase = (operation as { phase?: unknown }).phase;
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

export async function listInstances(
  input: InstanceClientOptions,
): Promise<{ instances: readonly unknown[] }> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/instances`,
    { method: 'GET', headers: { Authorization: client.headers.Authorization! } },
    client.timeoutMs,
  );
  const instances = (body as { instances?: unknown } | undefined)?.instances;
  if (!Array.isArray(instances)) throw new ConnectError('INTERNAL', 'Invalid instances response', 500);
  return { instances };
}

export async function getInstance(
  input: InstanceClientOptions & { id: string },
): Promise<{ instance: unknown }> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/instances/${encodeURIComponent(input.id)}`,
    { method: 'GET', headers: { Authorization: client.headers.Authorization! } },
    client.timeoutMs,
    `instanceId: ${input.id}`,
  );
  const instance = (body as { instance?: unknown } | undefined)?.instance;
  if (!instance) throw new ConnectError('INTERNAL', 'Invalid instance response', 500);
  return { instance };
}

export async function demolishInstance(
  input: InstanceClientOptions & {
    id: string;
    replacement?: { name: string; states?: Record<string, string | number | boolean> };
    forceClear?: boolean;
    confirm?: boolean;
    operationId?: string;
  },
): Promise<InstanceOperationView> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/instances/${encodeURIComponent(input.id)}/demolish`,
    {
      method: 'POST',
      headers: client.headers,
      body: JSON.stringify({
        ...(input.replacement === undefined ? {} : { replacement: input.replacement }),
        ...(input.forceClear === undefined ? {} : { forceClear: input.forceClear }),
        ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      }),
    },
    client.timeoutMs,
    `instanceId: ${input.id}`,
  );
  return body as InstanceOperationView;
}

export async function restoreInstance(
  input: InstanceClientOptions & { id: string; operationId?: string },
): Promise<InstanceOperationView> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/instances/${encodeURIComponent(input.id)}/restore`,
    {
      method: 'POST',
      headers: client.headers,
      body: JSON.stringify({
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      }),
    },
    client.timeoutMs,
    `instanceId: ${input.id}`,
  );
  return body as InstanceOperationView;
}

export async function clearArea(
  input: InstanceClientOptions & { box: InstanceBox; confirm: boolean; operationId?: string },
): Promise<InstanceOperationView> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/clear`,
    {
      method: 'POST',
      headers: client.headers,
      body: JSON.stringify({
        box: { min: [...input.box.min], max: [...input.box.max] },
        confirm: input.confirm,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      }),
    },
    client.timeoutMs,
  );
  return body as InstanceOperationView;
}

export async function getOperation(
  input: InstanceClientOptions & { operationId: string },
): Promise<InstanceOperationView> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/operations/${encodeURIComponent(input.operationId)}`,
    { method: 'GET', headers: { Authorization: client.headers.Authorization! } },
    client.timeoutMs,
    `operationId: ${input.operationId}`,
  );
  return body as InstanceOperationView;
}

export async function cancelOperation(
  input: InstanceClientOptions & { operationId: string },
): Promise<InstanceOperationView> {
  const client = requireClient(input);
  const body = await requestJson(
    client.fetchImpl,
    `${client.base}/operations/${encodeURIComponent(input.operationId)}`,
    { method: 'DELETE', headers: { Authorization: client.headers.Authorization! } },
    client.timeoutMs,
    `operationId: ${input.operationId}`,
  );
  return body as InstanceOperationView;
}

export type WaitOperationOptions = InstanceClientOptions &
  Readonly<{
    operationId: string;
    waitMs?: number;
    pollMs?: number;
  }>;

export type WaitOperationResult = Readonly<{
  operationId: string;
  terminal: boolean;
  timedOut: boolean;
  operation: InstanceOperationView;
}>;

export async function waitForOperation(input: WaitOperationOptions): Promise<WaitOperationResult> {
  const client = requireClient(input);
  const timeoutMs = client.timeoutMs;
  const waitMs = input.waitMs ?? 30_000;
  const pollMs = input.pollMs ?? 250;
  const deadline = Date.now() + waitMs;
  let operation: InstanceOperationView | undefined;
  for (;;) {
    operation = await getOperation({
      baseUrl: input.baseUrl,
      token: input.token,
      fetch: input.fetch,
      requestTimeoutMs: timeoutMs,
      operationId: input.operationId,
    });
    if (isTerminalOperation(operation)) {
      return { operationId: input.operationId, terminal: true, timedOut: false, operation };
    }
    if (Date.now() >= deadline) {
      return { operationId: input.operationId, terminal: false, timedOut: true, operation };
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))),
    );
  }
}
