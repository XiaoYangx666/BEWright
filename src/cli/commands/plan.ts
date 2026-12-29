import { parseArgs } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  BUILD_PLAN_DEFAULT_BATCH_BYTES,
  compileBuildPlan,
  type BlockPolicyConfig,
  type BuildPlanVerification,
  type BuildPlanBatch,
} from '@bewright/core';
import { findBuilding } from '../../content/discover.js';
import { loadBuilding } from '../../content/load.js';
import { generateModel } from '../../content/check.js';
import { buildingArgs, CONTENT_OPTION, PARAM_OPTION, contentOptions, parseTriple } from '../args.js';
import { EXIT, UsageError } from '../errors.js';
import { CONNECT_DEFAULT_BASE_URL, submitBuildPlan, waitForBuildPlanJob } from '../../connect/plan-client.js';

export const PLAN_HELP = `bewright plan <building> [options]

Generates the building locally with Bun, compiles the same model into a
versioned BuildPlan with placement-plan batches, and uploads it to the local
/mc/ connect bridge (the bridge only forwards plans/batches, never TS/JS source).

  --origin x,y,z          world origin for model-local [0,0,0] (required)
  --param k=v             building parameter override (repeatable)
  --task-id ID            fixed task id (default: random UUID; printed before upload)
  --seed N                recorded plan seed (default 0)
  --verification MODE     full|sample|auto|none recorded in the plan (default full)
  --block-policy JSON     declarative block policy metadata (default preset default)
  --url URL               bridge base URL (default http://127.0.0.1:4100/mc)
  --port N                local bridge port when --url is omitted (default 4100)
  --batch-bytes N         canonical batch byte budget (default ${BUILD_PLAN_DEFAULT_BATCH_BYTES})
  --snapshot              capture a complete pre-write snapshot for optional restore
  --overwrite             explicitly confirm overwriting conflicting instances (server permission required)
  --wait-ms N             wait for the original task id after upload (default 30000; 0 = no poll)
  --output DIR            also write plan.json and batch-NNNN.json files
  --dry-run               compile locally only; do not contact the bridge
  --json                  print the machine-readable result
  --content DIR           extra building discovery root (repeatable)

Upload requires BEWRIGHT_TOKEN (same token as the bridge). On disconnect or
timeout, query the printed task id with GET /mc/jobs/:id; never resend under a
new id automatically.`;

function parsePositiveInt(raw: string | undefined, label: string, fallback: number, allowZero = false): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1))
    throw new UsageError(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} integer`);
  return value;
}

function parseVerification(raw: string | undefined): BuildPlanVerification {
  const value = raw ?? 'full';
  if (value !== 'full' && value !== 'sample' && value !== 'auto' && value !== 'none')
    throw new UsageError('--verification must be one of full, sample, auto or none');
  return value;
}

function parseBlockPolicy(raw: string | undefined): BlockPolicyConfig {
  if (raw === undefined) return { preset: 'default' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new UsageError('--block-policy must be a JSON object');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new UsageError('--block-policy must be a JSON object');
  return parsed as BlockPolicyConfig;
}

function isTerminal(phase: unknown): boolean {
  return phase === 'done' || phase === 'failed' || phase === 'cancelled';
}

export async function planCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      content: CONTENT_OPTION,
      param: PARAM_OPTION,
      origin: { type: 'string' },
      'task-id': { type: 'string' },
      seed: { type: 'string' },
      verification: { type: 'string' },
      'block-policy': { type: 'string' },
      url: { type: 'string' },
      port: { type: 'string' },
      'batch-bytes': { type: 'string' },
      snapshot: { type: 'boolean' },
      overwrite: { type: 'boolean' },
      'wait-ms': { type: 'string' },
      output: { type: 'string' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const id = positionals[0];
  if (!id) throw new UsageError('Usage: bewright plan <building> --origin x,y,z [options]');
  if (values.origin === undefined) throw new UsageError('--origin x,y,z is required');
  let origin: [number, number, number];
  try {
    origin = parseTriple(values.origin, '--origin');
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const seedValue = values.seed === undefined ? 0 : Number(values.seed);
  if (!Number.isSafeInteger(seedValue)) throw new UsageError('--seed must be a safe integer');
  const verification = parseVerification(values.verification);
  const blockPolicy = parseBlockPolicy(values['block-policy']);
  const batchBytes = parsePositiveInt(values['batch-bytes'], '--batch-bytes', BUILD_PLAN_DEFAULT_BATCH_BYTES);
  const waitMs = parsePositiveInt(values['wait-ms'], '--wait-ms', 30_000, true);
  const port = parsePositiveInt(values.port, '--port', 4100);
  if (port > 65535) throw new UsageError('--port must be an integer from 0 to 65535');
  const baseUrl = values.url ?? `http://127.0.0.1:${port}/mc`;
  const taskId = values['task-id'] ?? randomUUID();

  let loaded;
  let args;
  try {
    loaded = await loadBuilding(await findBuilding(id, contentOptions(values)));
    args = buildingArgs(loaded, values);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const generated = generateModel(loaded.definition, { args });
  let sourceDigest: string | undefined;
  try {
    sourceDigest = createHash('sha256').update(await readFile(loaded.discovered.entry)).digest('hex');
  } catch {
    sourceDigest = undefined;
  }

  let compiled;
  try {
    compiled = compileBuildPlan(generated.world, {
      taskId,
      source: { id: loaded.definition.id, ...(sourceDigest ? { digest: sourceDigest } : {}) },
      declaredBounds: generated.bounds,
      origin,
      params: args,
      seed: seedValue,
      verification,
      blockPolicy,
      maxBatchBytes: batchBytes,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { plan, batches } = compiled;
  const outputFiles: string[] = [];
  if (values.output) {
    const outDir = resolve(values.output);
    await mkdir(outDir, { recursive: true });
    const planPath = join(outDir, 'plan.json');
    await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
    outputFiles.push(planPath);
    for (const batch of batches) {
      const batchPath = join(outDir, `batch-${String(batch.index).padStart(4, '0')}.json`);
      await writeFile(batchPath, `${JSON.stringify(batch)}\n`);
      outputFiles.push(batchPath);
    }
  }

  const summary = {
    taskId: plan.taskId,
    planDigest: plan.planDigest,
    source: plan.source,
    origin: plan.origin,
    declaredBounds: plan.declaredBounds,
    worldBounds: plan.worldBounds,
    verification: plan.verification,
    totalBlocks: batches.reduce((sum, batch) => sum + batch.plan.fills.reduce((n, f) => n + (f[3] - f[0]) * (f[4] - f[1]) * (f[5] - f[2]), 0), 0),
    batches: plan.batches.map((entry) => ({
      index: entry.index,
      region: entry.region,
      bytes: entry.bytes,
      fills: entry.fills,
      blocks: entry.blocks,
      digest: entry.digest,
    })),
    ...(outputFiles.length ? { outputFiles } : {}),
  };

  if (values['dry-run']) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ ...summary, plan, batches })}\n`);
    } else {
      console.log(
        `${plan.source.id} plan ${plan.taskId}: ${summary.totalBlocks} blocks in ${plan.batches.length} batch(es), ${plan.planDigest.slice(0, 12)}`,
      );
      for (const path of outputFiles) console.log(path);
    }
    return EXIT.ok;
  }

  const token = process.env.BEWRIGHT_TOKEN;
  if (!token) throw new UsageError('BEWRIGHT_TOKEN is required to upload a plan');
  if (!values.json) console.log(`taskId ${plan.taskId}`);
  console.error(`taskId ${plan.taskId}`);
  try {
    const submitted = await submitBuildPlan({
      baseUrl,
      token,
      plan,
      batches,
      ...(values.snapshot === true ? { snapshot: true } : {}),
      ...(values.overwrite === true ? { confirmOverwrite: true } : {}),
    });
    const waited =
      waitMs > 0
        ? await waitForBuildPlanJob({ baseUrl, token, taskId: plan.taskId, waitMs })
        : { taskId: plan.taskId, terminal: false, timedOut: false, job: submitted.batchResults.at(-1) };
    const job = waited.job as { phase?: unknown } | undefined;
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ ...summary, submitted: true, wait: waited })}\n`);
    } else if (waited.terminal) {
      console.log(`${plan.taskId}: ${String(job?.phase)}`);
    } else if (waited.timedOut) {
      console.error(
        `等待超时：任务 ${plan.taskId} 仍未终态；只查询 GET /mc/jobs/${plan.taskId}，不要换新 ID 重发`,
      );
    } else {
      console.log(`${plan.taskId}: uploaded; query GET /mc/jobs/${plan.taskId}`);
    }
    if (waited.timedOut) return EXIT.failed;
    if (waited.terminal && !isTerminal(job?.phase)) return EXIT.failed;
    return job?.phase === 'done' ? EXIT.ok : waited.terminal ? EXIT.failed : EXIT.ok;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message} (taskId: ${plan.taskId})`);
  }
}

export { CONNECT_DEFAULT_BASE_URL };
export type { BuildPlanBatch };
