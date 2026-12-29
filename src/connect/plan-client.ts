import {
  parseBuildPlanManifest,
  validateBuildPlanBatchAgainstManifest,
  type BuildPlan,
  type BuildPlanBatch,
} from '@bewright/core';
import { ConnectError, CONNECT_DEFAULT_PORT } from './protocol.js';

export const CONNECT_DEFAULT_BASE_URL = `http://127.0.0.1:${CONNECT_DEFAULT_PORT}/mc`;

export type PlanClientOptions = Readonly<{
  baseUrl?: string;
  token: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}>;

export type SubmitBuildPlanRequest = PlanClientOptions &
  Readonly<{
    plan: BuildPlan;
    batches: readonly BuildPlanBatch[];
    snapshot?: boolean;
    confirmOverwrite?: boolean;
  }>;

export type SubmitBuildPlanResult = Readonly<{
  taskId: string;
  planDigest: string;
  manifestResult: unknown;
  batchResults: readonly unknown[];
}>;

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const value = (baseUrl ?? CONNECT_DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(value)) throw new ConnectError('INVALID', 'Bridge base URL must be http(s)', 400);
  return value;
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  taskId?: string,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    const suffix = taskId ? ` (taskId: ${taskId}; query the original task, do not resend under a new id)` : '';
    throw new ConnectError(
      'UNLOADED',
      `Connect bridge request failed: ${error instanceof Error ? error.message : String(error)}${suffix}`,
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
    throw new ConnectError(code, taskId ? `${message} (taskId: ${taskId})` : message, response.status);
  }
  return body;
}

/**
 * Submit a BuildPlan manifest and its batches over the local /mc/ bridge.
 * The task id is fixed by the caller; failures never generate a new id.
 */
export async function submitBuildPlan(input: SubmitBuildPlanRequest): Promise<SubmitBuildPlanResult> {
  if (!input.token) throw new ConnectError('UNAUTHORIZED', 'BEWRIGHT_TOKEN is required', 401);
  let plan: BuildPlan;
  try {
    plan = parseBuildPlanManifest(input.plan, {
      maxBatches: Math.max(1024, input.batches.length),
      maxBatchBytes: 128 * 1024,
      maxPlanBytes: 16 * 1024 * 1024,
      maxPlanBlocks: 1_000_000,
      maxPlanVolume: 16_000_000,
    });
  } catch (error) {
    throw new ConnectError('INVALID', error instanceof Error ? error.message : String(error), 400);
  }
  if (input.batches.length !== plan.batches.length)
    throw new ConnectError('INVALID', 'Batch count does not match the plan manifest', 400);
  const byIndex = new Map<number, BuildPlanBatch>();
  for (const batch of input.batches) {
    if (byIndex.has(batch.index))
      throw new ConnectError('INVALID', `Duplicate batch index ${batch.index}`, 400);
    try {
      validateBuildPlanBatchAgainstManifest(batch, plan);
    } catch (error) {
      throw new ConnectError('INVALID', error instanceof Error ? error.message : String(error), 400);
    }
    byIndex.set(batch.index, batch);
  }
  if (byIndex.size !== plan.batches.length)
    throw new ConnectError('INVALID', 'Batch indices do not cover the manifest', 400);

  const fetchImpl = input.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ConnectError('INTERNAL', 'fetch is unavailable', 500);
  const base = normalizeBaseUrl(input.baseUrl);
  const timeoutMs = input.requestTimeoutMs ?? 30_000;
  const headers = {
    Authorization: `Bearer ${input.token}`,
    'Content-Type': 'application/json',
  };
  const planBody =
    input.snapshot === true || input.confirmOverwrite === true
      ? {
          plan,
          ...(input.snapshot === true ? { snapshot: true } : {}),
          ...(input.confirmOverwrite === true ? { confirmOverwrite: true } : {}),
        }
      : plan;
  const manifestResult = await requestJson(
    fetchImpl,
    `${base}/plans`,
    { method: 'POST', headers, body: JSON.stringify(planBody) },
    timeoutMs,
    plan.taskId,
  );
  const batchResults: unknown[] = [];
  for (let index = 0; index < plan.batches.length; index++) {
    const batch = byIndex.get(index)!;
    const result = await requestJson(
      fetchImpl,
      `${base}/plans/${encodeURIComponent(plan.taskId)}/batches/${index}`,
      { method: 'POST', headers, body: JSON.stringify(batch) },
      timeoutMs,
      plan.taskId,
    );
    batchResults.push(result);
  }
  return Object.freeze({
    taskId: plan.taskId,
    planDigest: plan.planDigest,
    manifestResult,
    batchResults: Object.freeze(batchResults),
  });
}

export type WaitBuildPlanOptions = PlanClientOptions &
  Readonly<{
    taskId: string;
    waitMs?: number;
    pollMs?: number;
  }>;

export type WaitBuildPlanResult = Readonly<{
  taskId: string;
  terminal: boolean;
  timedOut: boolean;
  job: unknown;
}>;

function isTerminalJob(job: unknown): boolean {
  if (!job || typeof job !== 'object') return false;
  const phase = (job as { phase?: unknown }).phase;
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

/** Poll GET /mc/jobs/:id only; never resubmits or creates a new task id. */
export async function waitForBuildPlanJob(input: WaitBuildPlanOptions): Promise<WaitBuildPlanResult> {
  if (!input.token) throw new ConnectError('UNAUTHORIZED', 'BEWRIGHT_TOKEN is required', 401);
  const fetchImpl = input.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ConnectError('INTERNAL', 'fetch is unavailable', 500);
  const base = normalizeBaseUrl(input.baseUrl);
  const timeoutMs = input.requestTimeoutMs ?? 30_000;
  const waitMs = input.waitMs ?? 30_000;
  const pollMs = input.pollMs ?? 250;
  const deadline = Date.now() + waitMs;
  const url = `${base}/jobs/${encodeURIComponent(input.taskId)}`;
  const headers = { Authorization: `Bearer ${input.token}` };
  let job: unknown = undefined;
  for (;;) {
    job = await requestJson(fetchImpl, url, { method: 'GET', headers }, timeoutMs, input.taskId);
    if (isTerminalJob(job)) return { taskId: input.taskId, terminal: true, timedOut: false, job };
    if (Date.now() >= deadline) return { taskId: input.taskId, terminal: false, timedOut: true, job };
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}
