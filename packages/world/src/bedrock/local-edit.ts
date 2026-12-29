import { constants, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { validateBlockState } from '@bewright/blocks/registry';
import { AIR, assertBox, block, contains, Structure, type Box, type State, type Vec3 } from '@bewright/core';
import { tmpdir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import { equalLocalEditState, forEachModelDifference, localEditStateKey } from './model-diff.js';
import { readWorldBlocks } from './readback.js';
import { inspectWorldRegionMetadata, type RegionInspection as RegionSidecarInspection } from './region.js';
import { directStructureStream, validateDirectStructure, validateWorldDirectory, writeStructureToWorld } from './world.js';

export { localEditStateKey as stateKey };

export type LocalEditState = {
  name: string;
  states: Record<string, string | number | boolean>;
};

export type LocalEditChangeSpec = {
  position: Vec3;
  expect: LocalEditState;
  set: LocalEditState;
};

export type LocalEditSpec = {
  version?: 1;
  edit: Box;
  protect?: Box | Box[];
  changes: LocalEditChangeSpec[];
};

export type NormalizedLocalEditState = Readonly<{
  name: string;
  states: Readonly<Record<string, string | number | boolean>>;
}>;

type NormalizedChange = {
  position: Vec3;
  expect: NormalizedLocalEditState;
  set: NormalizedLocalEditState;
};

export type NormalizedLocalEditSpec = {
  version: 1;
  edit: Box;
  protect: Box[];
  changes: NormalizedChange[];
};

type SpecialMarkers = {
  entities: RegionSidecarInspection['entities'];
  blockEntities: RegionSidecarInspection['blockEntities'];
  pendingTicks: RegionSidecarInspection['pendingTicks'];
  hardcodedSpawnAreas: RegionSidecarInspection['hardcodedSpawnAreas'];
  secondaryLayers: RegionSidecarInspection['secondaryLayers'];
  unsupported: RegionSidecarInspection['unsupported'];
};

export type LocalEditPlan = {
  version: 1;
  kind: 'bewright-local-edit';
  dryRun: boolean;
  source: string;
  output: string | null;
  outputTarget: string | null;
  edit: Box;
  protect: Box[];
  counts: { total: number; toChange: number; alreadyApplied: number };
  changes: {
    position: Vec3;
    action: 'change' | 'already-applied';
    expect: NormalizedLocalEditState;
    set: NormalizedLocalEditState;
    before: NormalizedLocalEditState;
  }[];
  specialData: { edit: SpecialMarkers; protect: SpecialMarkers[] };
  checks: {
    expectedBlocksMatched: boolean;
    editSpecialDataClear: boolean;
    outputNew: boolean | null;
  };
};

export type LocalEditReport = LocalEditPlan & {
  dryRun: boolean;
  applied: number;
  writer: {
    touchedChunks: number;
    placedBlocks: number;
    checkedBlocks: number;
  } | null;
  verification: {
    changes: number;
    neighborsChecked: number;
    protectCellsChecked: number;
    specialMarkersPreserved: boolean;
    sourceUnchanged: boolean;
  };
};

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function within(root: string, candidate: string) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..' + '/') && !rel.startsWith('..' + '\\') && rel !== '..' && !isAbsolute(rel));
}

function normalizeState(state: State, label: string): NormalizedLocalEditState {
  const entries = Object.entries(state.states).sort(([a], [b]) => compareText(a, b));
  for (const [key, value] of entries) {
    if (!['string', 'number', 'boolean'].includes(typeof value))
      throw new Error(`${label}: state ${key} must be a string, integer, or boolean`);
    if (typeof value === 'number' && !Number.isSafeInteger(value))
      throw new Error(`${label}: state ${key} must be an integer`);
  }
  return Object.freeze({ name: state.name, states: Object.freeze(Object.fromEntries(entries)) });
}

function parseState(value: unknown, label: string, validateSet: boolean): NormalizedLocalEditState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).find((key) => key !== 'name' && key !== 'states');
  if (unknown !== undefined) throw new Error(`${label}: unknown field ${JSON.stringify(unknown)}`);
  if (typeof record.name !== 'string' || !record.name.trim()) throw new Error(`${label}.name must be a nonempty string`);
  const statesInput = record.states ?? {};
  if (!statesInput || typeof statesInput !== 'object' || Array.isArray(statesInput))
    throw new Error(`${label}.states must be an object`);
  const entries = Object.entries(statesInput as Record<string, unknown>);
  for (const [key, stateValue] of entries) {
    if (typeof stateValue !== 'string' && typeof stateValue !== 'boolean' &&
      !(typeof stateValue === 'number' && Number.isSafeInteger(stateValue)))
      throw new Error(`${label}.states.${key} must be a string, integer, or boolean`);
  }
  const state = normalizeState(
    block(record.name, Object.fromEntries(entries) as Record<string, string | number | boolean>),
    label,
  );
  if (validateSet) validateBlockState(state);
  return state;
}

function parseBox(value: unknown, label: string): Box {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).find((key) => key !== 'min' && key !== 'max');
  if (unknown !== undefined) throw new Error(`${label}: unknown field ${JSON.stringify(unknown)}`);
  const point = (input: unknown, field: string): Vec3 => {
    if (!Array.isArray(input) || input.length !== 3 || input.some((item) => !Number.isInteger(item)))
      throw new Error(`${label}.${field} must be three integers`);
    const result = input.map(Number) as Vec3;
    if (result.some((item) => item < -2147483648 || item > 2147483647))
      throw new Error(`${label}.${field} must fit 32-bit integer world coordinates`);
    return result;
  };
  const box = { min: point(record.min, 'min'), max: point(record.max, 'max') };
  assertBox(box);
  if (box.min[1] < -64 || box.max[1] > 320)
    throw new Error(`${label} must fit the Overworld Y range -64..319`);
  const volume = (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]);
  if (!Number.isSafeInteger(volume) || volume > 2_000_000)
    throw new Error(`${label} volume (${volume}) exceeds the 2,000,000-cell budget`);
  return box;
}

export function parseLocalEditSpec(input: unknown): NormalizedLocalEditSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Edit spec must be an object');
  const record = input as Record<string, unknown>;
  const unknown = Object.keys(record).find(
    (key) => !['version', 'edit', 'protect', 'changes'].includes(key),
  );
  if (unknown !== undefined) throw new Error(`Edit spec: unknown field ${JSON.stringify(unknown)}`);
  if (record.version !== undefined && record.version !== 1) throw new Error('Edit spec version must be 1');
  if (record.edit === undefined) throw new Error('Edit spec requires edit bounds');
  const edit = parseBox(record.edit, 'edit');
  const protectInput = record.protect === undefined ? [] : Array.isArray(record.protect) ? record.protect : [record.protect];
  const protect = protectInput.map((box, index) => parseBox(box, `protect[${index}]`));
  if (!Array.isArray(record.changes) || record.changes.length === 0)
    throw new Error('Edit spec requires at least one change');
  const seen = new Set<string>();
  const changes = record.changes.map((raw, index): NormalizedChange => {
    const label = `changes[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} must be an object`);
    const change = raw as Record<string, unknown>;
    const unknownField = Object.keys(change).find((key) => !['position', 'expect', 'set'].includes(key));
    if (unknownField !== undefined) throw new Error(`${label}: unknown field ${JSON.stringify(unknownField)}`);
    if (!Array.isArray(change.position) || change.position.length !== 3 || change.position.some((v) => !Number.isInteger(v)))
      throw new Error(`${label}.position must be three integers`);
    const position = change.position.map(Number) as Vec3;
    if (position.some((v) => v < -2147483648 || v > 2147483647))
      throw new Error(`${label}.position must fit 32-bit integer world coordinates`);
    if (!contains(edit, ...position))
      throw new Error(`${label}.position ${position.join(',')} is outside the edit region`);
    if (protect.some((box) => contains(box, ...position)))
      throw new Error(`${label}.position ${position.join(',')} is inside a protect region`);
    const key = position.join(',');
    if (seen.has(key)) throw new Error(`Duplicate change position: ${key}`);
    seen.add(key);
    return {
      position,
      expect: parseState(change.expect, `${label}.expect`, false),
      set: parseState(change.set, `${label}.set`, true),
    };
  });
  return { version: 1, edit, protect, changes };
}

export async function readLocalEditSpec(path: string): Promise<NormalizedLocalEditSpec> {
  const raw: unknown = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  return parseLocalEditSpec(raw);
}

function stateFromBlocks(blocks: Structure, position: Vec3): State {
  return blocks.get(...position) ?? AIR;
}

function markerSummary(metadata: RegionSidecarInspection): SpecialMarkers {
  return {
    entities: metadata.entities,
    blockEntities: metadata.blockEntities,
    pendingTicks: metadata.pendingTicks,
    hardcodedSpawnAreas: metadata.hardcodedSpawnAreas,
    secondaryLayers: metadata.secondaryLayers,
    unsupported: metadata.unsupported,
  };
}

function specialDataDescription(markers: SpecialMarkers) {
  const parts: string[] = [];
  if (markers.entities.length) parts.push(`${markers.entities.length} entity marker(s)`);
  if (markers.blockEntities.length) parts.push(`${markers.blockEntities.length} block entity marker(s)`);
  if (markers.pendingTicks.length) parts.push(`${markers.pendingTicks.length} pending tick marker(s)`);
  if (markers.hardcodedSpawnAreas.length) parts.push(`${markers.hardcodedSpawnAreas.length} hardcoded spawn area marker(s)`);
  if (markers.secondaryLayers.length) parts.push(`${markers.secondaryLayers.length} secondary layer marker(s)`);
  if (markers.unsupported.length) parts.push(`${markers.unsupported.length} unsupported record marker(s)`);
  return parts.join(', ');
}

function isSpecialClear(markers: SpecialMarkers) {
  return (
    markers.entities.length === 0 &&
    markers.blockEntities.length === 0 &&
    markers.pendingTicks.length === 0 &&
    markers.hardcodedSpawnAreas.length === 0 &&
    markers.secondaryLayers.length === 0 &&
    markers.unsupported.length === 0
  );
}

async function resolveNewOutputTarget(sourceReal: string, output: string) {
  const resolvedOutput = resolve(output);
  try {
    await lstat(resolvedOutput);
    throw new Error(`Output copy already exists: ${resolvedOutput}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const missing: string[] = [];
  let current = dirname(resolvedOutput);
  for (;;) {
    let exists = true;
    try {
      await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) break;
    const parent = dirname(current);
    if (parent === current) throw new Error(`Cannot resolve output parent: ${current}`);
    missing.unshift(basename(current));
    current = parent;
  }
  let realParent: string;
  try {
    realParent = await realpath(current);
  } catch (error) {
    throw new Error(
      `Cannot resolve output parent ${current}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const outputTarget = resolve(realParent, ...missing, basename(resolvedOutput));
  if (within(sourceReal, outputTarget) || outputTarget === sourceReal)
    throw new Error('Output copy must be outside the read-only source world');
  return { output: resolvedOutput, outputTarget };
}

type SourceEntry = { rel: string; type: 'dir' | 'file' };

/**
 * A source world may only contain regular files and directories. Rejecting
 * symlinks/devices/FIFOs up front prevents copy operations from following a
 * link back into the source or into another location.
 */
async function scanSourceTree(root: string): Promise<SourceEntry[]> {
  const entries: SourceEntry[] = [];
  const walk = async (directory: string, relative: string) => {
    const names = (await readdir(directory)).sort(compareText);
    for (const name of names) {
      const childRelative = relative ? join(relative, name) : name;
      const child = join(directory, name);
      const info = await lstat(child);
      if (info.isSymbolicLink())
        throw new Error(`Refusing source world with symbolic link inside: ${childRelative}`);
      if (info.isDirectory()) {
        entries.push({ rel: childRelative, type: 'dir' });
        await walk(child, childRelative);
      } else if (info.isFile()) {
        entries.push({ rel: childRelative, type: 'file' });
      } else {
        throw new Error(`Refusing source world with non-regular entry: ${childRelative}`);
      }
    }
  };
  await walk(root, '');
  return entries;
}

type PreparedLocalEdit = {
  plan: LocalEditPlan;
  sourceReal: string;
  output?: { output: string; outputTarget: string };
  spec: NormalizedLocalEditSpec;
  sourceEntries: SourceEntry[];
  beforeBlocks: Structure;
  changes: (NormalizedChange & { action: 'change' | 'already-applied'; before: State })[];
  editSpecial: SpecialMarkers;
  protectSpecial: SpecialMarkers[];
};

async function prepareLocalEdit(
  source: string,
  input: unknown,
  options: { output?: string } = {},
): Promise<PreparedLocalEdit> {
  const spec = parseLocalEditSpec(input);
  const sourcePath = await validateWorldDirectory(source);
  const sourceReal = await realpath(sourcePath);
  const sourceEntries = await scanSourceTree(sourceReal);
  const output = options.output ? await resolveNewOutputTarget(sourceReal, options.output) : undefined;
  const [editMetadata, protectMetadata] = await Promise.all([
    inspectWorldRegionMetadata(sourcePath, spec.edit, 0),
    Promise.all(spec.protect.map((box) => inspectWorldRegionMetadata(sourcePath, box, 0))),
  ]);
  const editSpecial = markerSummary(editMetadata);
  if (!isSpecialClear(editSpecial))
    throw new Error(
      `Refusing edit: edit region contains special or unsupported data (${specialDataDescription(editSpecial)})`,
    );
  const boxes = [spec.edit, ...spec.protect];
  const beforeBlocks = await readWorldBlocks(sourcePath, boxes);
  const preparedChanges: PreparedLocalEdit['changes'] = [];
  const mismatches: string[] = [];
  let toChange = 0;
  let alreadyApplied = 0;
  for (const change of spec.changes) {
    const before = stateFromBlocks(beforeBlocks, change.position);
    if (equalLocalEditState(before, change.set)) {
      alreadyApplied++;
      preparedChanges.push({ ...change, action: 'already-applied', before });
    } else if (equalLocalEditState(before, change.expect)) {
      toChange++;
      preparedChanges.push({ ...change, action: 'change', before });
    } else {
      mismatches.push(
        `${change.position.join(',')} expected ${localEditStateKey(change.expect)} but found ${localEditStateKey(before)}`,
      );
    }
  }
  if (mismatches.length)
    throw new Error(`Expected block mismatch: ${mismatches.slice(0, 5).join('; ')}${mismatches.length > 5 ? ` (+${mismatches.length - 5} more)` : ''}`);
  const protectSpecial = protectMetadata.map(markerSummary);
  const plan: LocalEditPlan = {
    version: 1,
    kind: 'bewright-local-edit',
    dryRun: true,
    source: sourceReal,
    output: output?.output ?? null,
    outputTarget: output?.outputTarget ?? null,
    edit: { min: [...spec.edit.min] as Vec3, max: [...spec.edit.max] as Vec3 },
    protect: spec.protect.map((box) => ({ min: [...box.min] as Vec3, max: [...box.max] as Vec3 })),
    counts: { total: spec.changes.length, toChange, alreadyApplied },
    changes: preparedChanges.map((change) => ({
      position: [...change.position] as Vec3,
      action: change.action,
      expect: change.expect,
      set: change.set,
      before: normalizeState(change.before, 'before'),
    })),
    specialData: { edit: editSpecial, protect: protectSpecial },
    checks: {
      expectedBlocksMatched: true,
      editSpecialDataClear: true,
      outputNew: output ? true : null,
    },
  };
  return {
    plan,
    sourceReal,
    output,
    spec,
    sourceEntries,
    beforeBlocks,
    changes: preparedChanges,
    editSpecial,
    protectSpecial,
  };
}

/** Read-only planning/diff pass; never copies or writes a world. */
export async function planLocalEdit(
  source: string,
  spec: unknown,
  options: { output?: string } = {},
): Promise<LocalEditPlan> {
  return (await prepareLocalEdit(source, spec, options)).plan;
}

function enclosingBox(boxes: readonly Box[]): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const box of boxes)
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
    }
  return { min, max };
}

function compareUnchangedBox(
  before: Structure,
  after: Structure,
  box: Box,
  skip: ReadonlySet<string>,
) {
  let checked = 0;
  const differences: string[] = [];
  for (let x = box.min[0]; x < box.max[0]; x++)
    for (let y = box.min[1]; y < box.max[1]; y++)
      for (let z = box.min[2]; z < box.max[2]; z++) {
        const key = `${x},${y},${z}`;
        if (skip.has(key)) continue;
        checked++;
        const left = stateFromBlocks(before, [x, y, z]);
        const right = stateFromBlocks(after, [x, y, z]);
        if (!equalLocalEditState(left, right))
          differences.push(`${key}: ${localEditStateKey(left)} -> ${localEditStateKey(right)}`);
      }
  if (differences.length)
    throw new Error(
      `Protected/neighbor area changed: ${differences.slice(0, 5).join('; ')}${differences.length > 5 ? ` (+${differences.length - 5} more)` : ''}`,
    );
  return checked;
}

/**
 * Apply a checked local edit to a brand-new copy of the read-only source world,
 * then verify the changes, neighboring/protect regions, special markers and
 * that the source stayed unchanged.
 */
export async function applyLocalEdit(source: string, output: string, input: unknown): Promise<LocalEditReport> {
  const prepared = await prepareLocalEdit(source, input, { output });
  return applyPrepared(prepared);
}

/**
 * Install a zero-based model in an empty volume or replace its exact previous
 * revision. The entire box is reserved: missing cells must be air. A block
 * removed from the previous model is cleared; foreign changes abort the copy.
 * Only differing cells enter the local-edit journal.
 */
export async function applyModelCopy(source: string, output: string, options: {
  model: Structure; previous?: Structure; edit: Box; protect?: Box[];
}) {
  const { model, previous, protect = [] } = options;
  const edit = parseBox(options.edit, 'edit');
  const [ox, oy, oz] = edit.min;
  const bounds: Box = { min: [0, 0, 0], max: [edit.max[0] - ox, edit.max[1] - oy, edit.max[2] - oz] };
  const changes: LocalEditChangeSpec[] = [];
  let cells = 0, solidCells = 0;
  const check = (x: number, y: number, z: number) => {
    if (!contains(bounds, x, y, z)) throw new Error(`Model cell ${x},${y},${z} is outside bounds`);
  };
  forEachModelDifference(previous, model, {
    equal: equalLocalEditState,
    visitAfter(x, y, z, set) {
      check(x, y, z);
      validateBlockState(set);
      cells++;
      if (set.name !== AIR.name) solidCells++;
    },
    visitBefore(x, y, z) {
      // An empty model must fail before inspecting the previous revision.
      if (!cells) throw new Error('Model has no cells within bounds');
      check(x, y, z);
    },
    onDifference(x, y, z, expect, set) {
      // Removals clear only non-air previous cells.
      if (!set && expect?.name === AIR.name) return;
      changes.push({
        position: [x + ox, y + oy, z + oz],
        expect: expect ?? AIR,
        set: set ?? AIR,
      });
    },
  });
  if (!cells) throw new Error('Model has no cells within bounds');
  // Use an unchanged witness for an idempotent re-deployment. The public
  // local-edit API deliberately rejects empty change lists.
  if (!changes.length) {
    const set = model.get(0, 0, 0) ?? AIR;
    changes.push({ position: edit.min, expect: set, set });
  }
  const prepared = await prepareLocalEdit(source, { edit, protect, changes }, { output });
  for (const markers of prepared.protectSpecial)
    if (!isSpecialClear(markers)) throw new Error('Reserved clearance contains special data');
  // Compare against the very same snapshot used by the writer, including VOID
  // and cells that already match the new revision but not the old one.
  for (const box of [edit, ...protect])
    for (let x = box.min[0]; x < box.max[0]; x++)
      for (let y = box.min[1]; y < box.max[1]; y++)
        for (let z = box.min[2]; z < box.max[2]; z++) {
          const expected = box === edit ? previous?.get(x - ox, y - oy, z - oz) : null;
          if (localEditStateKey(prepared.beforeBlocks.get(x, y, z)) !== localEditStateKey(expected))
            throw new Error(`Source differs from expected model at ${x},${y},${z}`);
        }
  const report = await applyPrepared(prepared);
  const volume = bounds.max[0] * bounds.max[1] * bounds.max[2];
  return { report, counters: { cells, solidCells, explicitAirCells: cells - solidCells, voidCells: volume - cells } };
}

async function applyPrepared(prepared: PreparedLocalEdit): Promise<LocalEditReport> {
  const target = prepared.output!;
  const toChange = prepared.changes.filter((change) => change.action === 'change');
  const changedKeys = new Set(prepared.changes.map((change) => change.position.join(',')));
  // Operate through the resolved target path, not the user-provided path through
  // a potentially symlinked parent, then re-check after copying.
  const writeRoot = target.outputTarget;
  const writeParent = dirname(writeRoot);
  await mkdir(writeParent, { recursive: true });
  if ((await realpath(writeParent)) !== writeParent)
    throw new Error('Output parent changed after path validation');
  try {
    await mkdir(writeRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`Output copy already exists: ${target.output}`);
    throw error;
  }
  const createdOutput = true;
  try {
    const createdReal = await realpath(writeRoot);
    if (createdReal !== writeRoot || within(prepared.sourceReal, createdReal) || createdReal === prepared.sourceReal)
      throw new Error('Output copy resolved to an unsafe location after creation');
    for (const entry of prepared.sourceEntries) {
      const destination = join(writeRoot, entry.rel);
      if (entry.type === 'dir') await mkdir(destination);
      else await copyFile(join(prepared.sourceReal, entry.rel), destination, constants.COPYFILE_EXCL);
    }
    const copiedReal = await realpath(writeRoot);
    if (copiedReal !== writeRoot || within(prepared.sourceReal, copiedReal) || copiedReal === prepared.sourceReal)
      throw new Error('Output copy write location changed after copy');
    let writer: LocalEditReport['writer'] = null;
    if (toChange.length) {
      const patch = new Structure(false);
      const expected = new Structure(false);
      for (const change of toChange) {
        patch.set(...change.position, change.set);
        expected.set(...change.position, change.before);
      }
      const writeRegions = [...patch.chunks.values()].map(({ origin }) => ({
        min: [...origin] as Vec3,
        max: origin.map((value) => value + 16) as Vec3,
      }));
      const writeBox = enclosingBox(writeRegions);
      validateDirectStructure(patch, writeBox);
      const temp = await mkdtemp(join(tmpdir(), 'bewright-local-edit-'));
      try {
        const expectedFile = join(temp, 'expected');
        const expectedPayload = directStructureStream(expected, writeBox, { worldSnapshot: true });
        await pipeline(Readable.from(expectedPayload.chunks), createWriteStream(expectedFile, { flags: 'wx' }));
        const result = await writeStructureToWorld(patch, writeBox, {
          world: writeRoot,
          position: writeBox.min,
          backup: false,
          skipEmptyChunks: true,
          expectedFile,
          verify: true,
        });
        if (
          !result.verification ||
          result.verification.cells !== toChange.length ||
          result.verification.matched !== toChange.length
        )
          throw new Error(
            `Written block states did not verify (${result.verification?.matched ?? 0}/${toChange.length})`,
          );
        writer = {
          touchedChunks: result.touchedChunks,
          placedBlocks: result.placedBlocks,
          checkedBlocks: result.verification.matched,
        };
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }

    const boxes = [prepared.spec.edit, ...prepared.spec.protect];
    const [afterBlocks, afterSourceBlocks, afterEditMetadata, afterProtectMetadata] = await Promise.all([
      readWorldBlocks(writeRoot, boxes),
      readWorldBlocks(prepared.sourceReal, boxes),
      inspectWorldRegionMetadata(writeRoot, prepared.spec.edit, 0),
      Promise.all(prepared.spec.protect.map((box) => inspectWorldRegionMetadata(writeRoot, box, 0))),
    ]);

    for (const change of prepared.changes) {
      const actual = stateFromBlocks(afterBlocks, change.position);
      if (!equalLocalEditState(actual, change.set))
        throw new Error(
          `Readback mismatch at ${change.position.join(',')}: expected ${localEditStateKey(change.set)}, found ${localEditStateKey(actual)}`,
        );
    }
    const neighborsChecked = compareUnchangedBox(prepared.beforeBlocks, afterBlocks, prepared.spec.edit, changedKeys);
    let protectCellsChecked = 0;
    for (const box of prepared.spec.protect)
      protectCellsChecked += compareUnchangedBox(prepared.beforeBlocks, afterBlocks, box, new Set());

    if (!isDeepStrictEqual(markerSummary(afterEditMetadata), prepared.editSpecial))
      throw new Error('Edit region special data markers changed after apply');
    for (let index = 0; index < prepared.spec.protect.length; index++) {
      if (!isDeepStrictEqual(markerSummary(afterProtectMetadata[index]!), prepared.protectSpecial[index]!))
        throw new Error(`Protect region ${index} special data markers changed after apply`);
    }
    // Prove the read-only source still matches the pre-edit snapshot.
    for (const box of boxes) compareUnchangedBox(prepared.beforeBlocks, afterSourceBlocks, box, new Set());

    return {
      ...prepared.plan,
      dryRun: false,
      applied: toChange.length,
      writer,
      verification: {
        changes: prepared.changes.length,
        neighborsChecked,
        protectCellsChecked,
        specialMarkersPreserved: true,
        sourceUnchanged: true,
      },
    };
  } catch (error) {
    if (createdOutput) await rm(writeRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
