import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { composeLayout, inverseTransformPosition, orderLayoutLayers, transform } from '@bewright/core';
import type { ContentOptions } from '../../content/discover.js';
import { prepareModel } from '../../content/model.js';
import { loadLayoutLayers, readWorldLayout } from '../../content/world-layout.js';
import { AIR, CHUNK, contains, Structure, type Box, type State, type Vec3 } from '../../core/structure.js';
import type {
  DeploymentBase,
  DeploymentLayer,
  DeploymentLayout,
  DeploymentTarget,
} from '../../project/deployment-target.js';
import { CACHE_ROOT, PROJECT_ROOT, WORLD_ROOT, within } from '../../project/paths.js';
import { minecraftRunning } from './create.js';
import { equalDeploymentState, forEachModelDifference } from './model-diff.js';
import { readWorldBlocks } from './readback.js';
import { directStructureStream, nextWorldBackupPath, validateDirectStructure, writeStructureToWorld } from './world.js';

type Layout = Awaited<ReturnType<typeof readWorldLayout>>;
type ConflictPolicy = 'stop' | 'keep-world' | 'use-source';

export function selectInstances(layout: Layout, ids: readonly string[]) {
  const all = layout.placements.map(({ id }) => id);
  for (const id of ids) if (!all.includes(id)) throw new Error(`Unknown placement id: ${id}`);
  return ids.length ? all.filter((id) => ids.includes(id)) : all;
}

export async function generateDeploymentLayers(
  layout: Layout,
  content: ContentOptions,
  selected: readonly string[],
  base?: DeploymentBase,
  acceptLegacyOrder = false,
): Promise<DeploymentLayout> {
  const partial = selected.length < layout.placements.length;
  if (acceptLegacyOrder && (base?.version !== 1 || partial))
    throw new Error('--accept-legacy-order requires a full deployment with a version 1 baseline');
  if (base && partial) {
    const expected = base.layers.map(({ id, priority }) => [id, priority]);
    const requested = layout.placements.map(({ id, priority }) => [id, priority]);
    if (JSON.stringify(expected) !== JSON.stringify(requested) || base.conflict !== layout.conflict)
      throw new Error('The placement list, priority, or overlap policy changed. Deploy the full layout.');
  }
  if (base?.version === 1 && !acceptLegacyOrder) verifyLegacyOrder(base, layout);

  const prepared = selected.length
    ? await loadLayoutLayers(layout, { edition: 'bedrock', content, only: selected, skipAir: false })
    : [];
  const byId = new Map(prepared.map((layer) => [layer.id, layer]));
  const layers: DeploymentLayer[] = [];
  for (const placement of layout.placements) {
    const layer = byId.get(placement.id);
    if (!layer) {
      if (base) layers.push(base.layers.find(({ id }) => id === placement.id)!);
      continue;
    }
    const world = new Structure(false);
    layer.forEachCell((x, y, z, state) => world.set(x, y, z, state));
    layers.push({
      id: placement.id,
      world,
      bounds: layer.bounds,
      offset: layer.offset,
      rotation: placement.rotation,
      priority: placement.priority,
    });
  }
  return { conflict: layout.conflict, layers };
}

export function composeDeploymentLayout({ layers, conflict }: DeploymentLayout) {
  const { world, bounds } = composeLayout(
    layers.map(({ id, priority, world }) => ({
      id,
      priority,
      forEachCell: (visit) => world.forEach((x, y, z, state) => visit(x, y, z, world.palette[state]!)),
    })),
    { conflict, meshVersions: false, trackOwnership: false },
  );
  if (bounds) prepareModel(world, bounds, { connections: 'bedrock' });
  const ordered = orderLayoutLayers(layers, conflict);
  if (conflict !== 'keep') ordered.reverse();
  return {
    world,
    ownerAt: (position: Vec3) => ordered.find((layer) => layer.world.getId(...position) !== 0),
  };
}

function verifyLegacyOrder(base: DeploymentBase, layout: Layout) {
  const priorities = new Map(layout.placements.map(({ id, priority }) => [id, priority]));
  const layers = base.layers.map((layer) => ({ ...layer, priority: priorities.get(layer.id) ?? 0 }));
  if (layout.conflict === 'overwrite' && layers.every(({ priority }) => priority === 0)) return;
  const legacy = composeDeploymentLayout(base);
  const nextAction =
    'Review a full deploy with --accept-legacy-order --dry-run to use the saved ordering as the baseline.';
  let candidate;
  try {
    candidate = composeDeploymentLayout({ conflict: layout.conflict, layers });
  } catch (error) {
    throw new Error(`Cannot migrate the version 1 baseline: ${(error as Error).message}. ${nextAction}`, {
      cause: error,
    });
  }
  let difference: Vec3 | undefined;
  forEachModelDifference(legacy.world, candidate.world, {
    equal: equalDeploymentState,
    onDifference(x, y, z) {
      difference ??= [x, y, z];
    },
  });
  legacy.world.forEach((x, y, z) => {
    if (difference) return;
    const position: Vec3 = [x, y, z];
    if (legacy.ownerAt(position)?.id !== candidate.ownerAt(position)?.id) difference = position;
  });
  if (difference) {
    const from = legacy.ownerAt(difference)?.id ?? 'VOID';
    const to = candidate.ownerAt(difference)?.id ?? 'VOID';
    throw new Error(
      `Cannot migrate the version 1 baseline: the current overlap policy changes the result at ${difference.join(',')} (${from} → ${to}). ${nextAction}`,
    );
  }
}

function enclosingBox(boxes: readonly Box[]): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const box of boxes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], box.min[i]);
      max[i] = Math.max(max[i], box.max[i]);
    }
  }
  return { min, max };
}

function location(layers: readonly DeploymentLayer[], position: Vec3, owner?: DeploymentLayer) {
  const layer = owner ?? layers.findLast(({ bounds }) => contains(bounds, ...position));
  return layer
    ? {
        position,
        instance: layer.id,
        local: inverseTransformPosition(position, transform(layer.rotation), [0, 0, 0], layer.offset),
      }
    : { position, instance: null, local: null };
}

export async function diffDeployment(
  target: DeploymentTarget,
  layout: DeploymentLayout,
  selected: readonly string[],
  limit: number,
) {
  const { layers } = layout;
  const scope = layers.filter(({ id }) => selected.includes(id));
  const regions = scope.map(({ bounds }) => bounds);
  const { world: source, ownerAt } = composeDeploymentLayout(layout);
  const live = await readWorldBlocks(target.world, regions);
  const counts = { same: 0, changed: 0, missing: 0, filled: 0, unowned: 0 };
  type Kind = Exclude<keyof typeof counts, 'same'>;
  type Sample = ReturnType<typeof location> & { source: State | null; world: State };
  const samples: Record<Kind, Sample[]> = { changed: [], missing: [], filled: [], unowned: [] };
  const groups = new Map<string, { kind: Kind; source: string | null; world: string; cells: number }>();
  const track = (kind: Kind, position: Vec3, expected: State | null, actual: State) => {
    counts[kind]++;
    const key = JSON.stringify([kind, expected?.name, actual.name]);
    const group = groups.get(key);
    if (group) group.cells++;
    else groups.set(key, { kind, source: expected?.name ?? null, world: actual.name, cells: 1 });
    if (samples[kind].length < limit) {
      const where = expected ? location(layers, position, ownerAt(position)) : location(scope, position);
      samples[kind].push({ ...where, source: expected, world: actual });
    }
  };
  source.forEach((x, y, z, id) => {
    if (!regions.some((region) => contains(region, x, y, z))) return;
    const expected = source.palette[id]!;
    const actual = live.get(x, y, z) ?? AIR;
    if (equalDeploymentState(expected, actual)) counts.same++;
    else
      track(
        actual.name === AIR.name ? 'missing' : expected.name === AIR.name ? 'filled' : 'changed',
        [x, y, z],
        expected,
        actual,
      );
  });
  live.forEach((x, y, z, id) => {
    if (source.getId(x, y, z) === 0) track('unowned', [x, y, z], null, live.palette[id]!);
  });
  return {
    target: target.name,
    world: target.world,
    instances: selected,
    counts,
    groups: [...groups.values()].sort((a, b) => b.cells - a.cells),
    samples,
  };
}

export async function planDeployment(
  target: DeploymentTarget,
  base: DeploymentLayout,
  next: DeploymentLayout,
  { policy, clearRemoved, limit }: { policy: ConflictPolicy; clearRemoved: boolean; limit: number },
) {
  const { world: before, ownerAt: ownerBefore } = composeDeploymentLayout(base);
  const { world: after, ownerAt: ownerAfter } = composeDeploymentLayout(next);
  const changes = new Structure(false);
  let released = 0;
  forEachModelDifference(before, after, {
    equal: equalDeploymentState,
    onDifference(x, y, z, _before, nextState) {
      if (nextState) changes.set(x, y, z, nextState);
      else if (clearRemoved) changes.set(x, y, z, AIR);
      else released++;
    },
  });
  // A small edit reads just the affected subchunks, even in a large layout.
  const regions = [...changes.chunks.values()].map(({ origin }) => ({
    min: origin,
    max: origin.map((value) => value + CHUNK) as Vec3,
  }));
  const live = await readWorldBlocks(target.world, regions);
  const patch = new Structure(false);
  const expected = new Structure(false);
  const counts = { write: 0, alreadyApplied: 0, conflicts: 0, released };
  const conflicts: (ReturnType<typeof location> & { before: State | null; source: State; world: State })[] = [];
  const apply = (x: number, y: number, z: number, from: State, to: State) => {
    patch.set(x, y, z, to);
    expected.set(x, y, z, from);
    counts.write++;
  };
  changes.forEach((x, y, z, id) => {
    const source = changes.palette[id]!;
    const old = before.get(x, y, z) ?? null;
    const actual = live.get(x, y, z) ?? AIR;
    if (equalDeploymentState(source, actual)) counts.alreadyApplied++;
    else if (equalDeploymentState(old ?? AIR, actual)) apply(x, y, z, actual, source);
    else {
      counts.conflicts++;
      if (conflicts.length < limit)
        conflicts.push({
          ...location(next.layers, [x, y, z], ownerAfter([x, y, z]) ?? ownerBefore([x, y, z])),
          before: old,
          source,
          world: actual,
        });
      if (policy === 'use-source') apply(x, y, z, actual, source);
    }
  });
  const writeRegions = [...patch.chunks.values()].map(({ origin }) => ({
    min: origin,
    max: origin.map((value) => value + CHUNK) as Vec3,
  }));
  const writeBounds = counts.write ? enclosingBox(writeRegions) : undefined;
  if (writeBounds) validateDirectStructure(patch, writeBounds);
  return {
    patch,
    expected,
    writeBounds,
    counts,
    conflicts,
    blocked: policy === 'stop' && counts.conflicts > 0,
  };
}

export async function applyDeployment(
  target: DeploymentTarget,
  plan: Awaited<ReturnType<typeof planDeployment>>,
  backupDir?: string,
) {
  if (plan.blocked) throw new Error('Resolve deployment conflicts first');
  if (!plan.writeBounds) return { placedBlocks: 0, checkedBlocks: 0 };
  const running = !within(WORLD_ROOT, target.world) && (await minecraftRunning());
  if (running) throw new Error(`${running} is running; close it before deploying to ${target.world}`);
  const backupRoot = resolve(backupDir ?? join(PROJECT_ROOT, '.bewright', 'backups', target.name));
  if (within(target.world, backupRoot)) throw new Error('The backup directory must be outside the target world');
  const backupPath = await nextWorldBackupPath(target.world, backupRoot);
  const region = plan.writeBounds;
  await mkdir(CACHE_ROOT, { recursive: true });
  const directory = await mkdtemp(join(CACHE_ROOT, 'world-deploy-'));
  try {
    const expectedFile = join(directory, 'expected');
    const expected = directStructureStream(plan.expected, region, { worldSnapshot: true });
    await pipeline(Readable.from(expected.chunks), createWriteStream(expectedFile, { flags: 'wx' }));
    const report = await writeStructureToWorld(plan.patch, region, {
      world: target.world,
      position: region.min,
      backup: false,
      skipEmptyChunks: true,
      expectedFile,
      backupDestination: backupPath,
      verify: true,
    });
    const verification = report.verification;
    if (verification?.cells !== plan.counts.write || verification.matched !== plan.counts.write) {
      const sample = verification?.samples[0];
      const at = sample ? ` at ${sample.x},${sample.y},${sample.z}` : '';
      throw new Error(`Written block states did not verify${at} (${verification?.matched ?? 0}/${plan.counts.write})`);
    }
    return { ...report, backupPath, checkedBlocks: verification.matched };
  } catch (error) {
    const backup = (await stat(backupPath).catch(() => undefined))?.isDirectory()
      ? ` Pre-deployment backup: ${backupPath}.`
      : '';
    throw new Error(`Deployment failed.${backup} ${String(error)}`, { cause: error });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
