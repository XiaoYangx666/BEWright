import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { placeStructure } from '@bewright/blocks';
import { validateBlockState } from '@bewright/blocks/registry';
import {
  AIR,
  assertBox,
  Structure,
  type Box,
  type Mirror,
  type Rotation,
  type State,
  type Vec3,
} from '@bewright/core';
import { LevelDb, LevelDbError } from '@bewright/leveldb';
import { exportMcstructure, type McstructureFormatVersion } from '@bewright/structure';
import { chunkHasLegacyTerrain, readChunkRecords } from './chunk.js';
import { stateFromPaletteState, type ChunkPosKey } from './common.js';
import { equalLocalEditState, localEditStateKey } from './model-diff.js';
import { preservationInfo } from './preserve.js';
import { inspectWorldRegionMetadata, type RegionInspection } from './region.js';
import { parseSubchunk, type ParsedBlockStorage } from './subchunk.js';
import { validateWorldDirectory, writeStructureToWorld } from './world.js';

export type SourceIdentity = Readonly<{
  path: string;
  levelDatSha256: string | null;
  playerKeyCount: number;
  current: string | null;
  dbFiles: readonly Readonly<{ name: string; size: number }>[];
}>;

export type ChunkCoverage = Readonly<{
  total: number;
  present: number;
  missing: readonly [number, number][];
  legacy: readonly [number, number][];
}>;

export type BedrockBlockerCode =
  | 'stale-source'
  | 'expected-mismatch'
  | 'overwrite-conflict'
  | 'clearance-occupied'
  | 'special-data'
  | 'unsupported-format'
  | 'missing-chunk'
  | 'out-of-bounds';

export type BedrockBlocker = Readonly<{
  code: BedrockBlockerCode;
  message: string;
  position?: Vec3;
  box?: Box;
}>;

export type BedrockChangeSample = Readonly<{
  position: Vec3;
  before: State;
  after: State;
}>;

export type BedrockPlanStats = Readonly<{
  checkedCells: number;
  writeCells: number;
  airClears: number;
  unchangedCells: number;
  touchedChunks: number;
}>;

export type BedrockWriteCopyResult = Readonly<{
  kind: 'patch' | 'overlay' | 'exclusive';
  source: string;
  output: string;
  dimension: number;
  stats: BedrockPlanStats;
  touchedChunks: number;
  placedBlocks: number;
  verified: boolean;
}>;

export type BedrockPlan = Readonly<{
  kind: 'patch' | 'overlay' | 'exclusive';
  ready: boolean;
  source: SourceIdentity;
  dimension: number;
  blockers: readonly BedrockBlocker[];
  stats: BedrockPlanStats;
  samples: readonly BedrockChangeSample[];
  unverified: readonly string[];
  writeCopy(output: string): Promise<BedrockWriteCopyResult>;
}>;

export type ExtractOptions = {
  /** Must be explicit: include covered air cells as AIR, or skip them (VOID). */
  air: 'include' | 'skip';
  /** Allow extracting primary blocks when entities/block entities/secondary layers exist. */
  allowLossy?: boolean;
  /** Policy when a chunk in the box is missing from the offline snapshot. */
  missingChunks?: 'void' | 'air' | 'error';
};

export type PlaceAssetOptions = {
  at: Vec3;
  dimension?: number;
  rotation?: Rotation;
  mirror?: Mirror;
  anchor?: Vec3;
  id?: string;
  priority?: number;
};

export type SaveTemplateOptions = {
  formatVersion?: McstructureFormatVersion;
};

export type PlacedAsset = Readonly<{
  id: string;
  dimension: number;
  bounds: Box;
  asset: ExtractedAsset;
  forEachCell(visit: (x: number, y: number, z: number, state: State) => void): void;
  localToWorld(pos: Vec3): Vec3;
  worldToLocal(pos: Vec3): Vec3;
}>;

export type OverlayOperation = Readonly<{
  kind: 'overlay';
  placed: PlacedAsset;
  allowOverwrite: 'none' | 'same-or-air' | 'any';
  allowMissingChunks: boolean;
}>;

export type ExclusiveOptions = {
  /** New model to install or update (in local coordinates of `modelBounds` or `[0, size)`). */
  model: Structure;
  /** Previous model when updating an existing installation. Omit for fresh install. */
  previous?: Structure;
  /** World half-open box that must match `previous` (or air on fresh install). */
  edit: Box;
  /** Additional world half-open clearance boxes that must remain air. */
  protect?: Box | readonly Box[];
  dimension?: number;
  /** World origin corresponding to model local `[0,0,0]`. Defaults to `edit.min`. */
  at?: Vec3;
  /** Model-space bounds to read from `model` / `previous`. Defaults to `{ min: [0,0,0], max: size }`. */
  modelBounds?: Box;
  rotation?: Rotation;
  mirror?: Mirror;
  allowMissingChunks?: boolean;
};

export type ExclusiveOperation = Readonly<{
  kind: 'exclusive';
  options: ExclusiveOptions;
}>;

export type BedrockOperation = BedrockPatch | OverlayOperation | ExclusiveOperation;

const SAMPLE_LIMIT = 16;

function normalizeDimension(dimension: number | undefined): number {
  const dim = dimension ?? 0;
  if (!Number.isInteger(dim) || ![0, 1, 2].includes(dim))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  return dim;
}

function posKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function chunkKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

function boxSize(box: Box): Vec3 {
  return [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}

function cloneBox(box: Box): Box {
  return { min: [...box.min] as Vec3, max: [...box.max] as Vec3 };
}

function normalizeBoxes(input: Box | readonly Box[] | undefined): Box[] {
  if (!input) return [];
  const list = 'min' in input && 'max' in input ? [input] : [...input];
  for (const box of list) assertBox(box);
  return list.map(cloneBox);
}

function inBox(x: number, y: number, z: number, box: Box): boolean {
  return (
    x >= box.min[0] &&
    x < box.max[0] &&
    y >= box.min[1] &&
    y < box.max[1] &&
    z >= box.min[2] &&
    z < box.max[2]
  );
}

function chunkCoordsForBox(box: Box, dimension: number): ChunkPosKey[] {
  const result: ChunkPosKey[] = [];
  const minCx = Math.floor(box.min[0] / 16);
  const maxCx = Math.floor((box.max[0] - 1) / 16);
  const minCz = Math.floor(box.min[2] / 16);
  const maxCz = Math.floor((box.max[2] - 1) / 16);
  for (let cx = minCx; cx <= maxCx; cx++)
    for (let cz = minCz; cz <= maxCz; cz++) result.push({ x: cx, z: cz, dimension });
  return result;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('../') && !rel.startsWith('..\\') && rel !== '..' && !isAbsolute(rel));
}

async function resolveGuardPath(target: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(target);
  for (;;) {
    let exists = true;
    try {
      await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) {
      const real = await realpath(current);
      return resolve(real, ...missing);
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`Cannot resolve path: ${target}`);
    missing.unshift(basename(current));
    current = parent;
  }
}

function cloneState(state: State): State {
  const entries = Object.entries(state.states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze({ name: state.name, states: Object.freeze(Object.fromEntries(entries)) });
}

function sameState(a: State, b: State): boolean {
  return equalLocalEditState(a, b);
}

function isAir(state: State): boolean {
  return state.name === AIR.name;
}

function subchunkStorage(
  recordValue: Buffer | undefined,
  pos: ChunkPosKey,
  subY: number,
  hasLegacy: boolean,
): ParsedBlockStorage | undefined {
  if (!recordValue) {
    if (hasLegacy && subY >= 0 && subY <= 7)
      throw new LevelDbError(
        `unsupported legacy terrain chunk ${pos.x},${pos.z} at subchunk ${subY}`,
        'unsupported',
      );
    return undefined;
  }
  const parsed = parseSubchunk(recordValue);
  if (parsed.kind !== 'paletted')
    throw new LevelDbError(
      `unsupported subchunk format ${parsed.kind} at chunk ${pos.x},${pos.z} subchunk ${subY}`,
      'unsupported',
    );
  return parsed.storages[0];
}

function readCellFromDb(
  db: LevelDb,
  cache: Map<string, ReturnType<typeof readChunkRecords>>,
  parsedCache: Map<string, ParsedBlockStorage | null>,
  dimension: number,
  x: number,
  y: number,
  z: number,
): { present: boolean; state: State; unsupported?: string } {
  const cx = Math.floor(x / 16);
  const cz = Math.floor(z / 16);
  const subY = Math.floor(y / 16);
  const cKey = chunkKey(cx, cz);
  let records = cache.get(cKey);
  if (!records) {
    if (cache.size >= 16) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    records = readChunkRecords(db, { x: cx, z: cz, dimension });
    cache.set(cKey, records);
  }
  const present = records.records.length > 0;
  if (!present) return { present: false, state: AIR };
  const sKey = `${cKey}:${subY}`;
  let storage = parsedCache.get(sKey);
  if (storage === undefined) {
    if (parsedCache.size >= 64) {
      const oldest = parsedCache.keys().next().value;
      if (oldest !== undefined) parsedCache.delete(oldest);
    }
    try {
      storage = subchunkStorage(
        records.subchunks.get(subY)?.value,
        { x: cx, z: cz, dimension },
        subY,
        chunkHasLegacyTerrain(records),
      ) ?? null;
    } catch (error) {
      return {
        present: true,
        state: AIR,
        unsupported: error instanceof Error ? error.message : String(error),
      };
    }
    parsedCache.set(sKey, storage);
  }
  if (!storage) return { present: true, state: AIR };
  const lx = ((x % 16) + 16) % 16;
  const ly = ((y % 16) + 16) % 16;
  const lz = ((z % 16) + 16) % 16;
  const index = storage.indices[lx * 256 + lz * 16 + ly];
  if (index === undefined) return { present: true, state: AIR };
  const entry = storage.palette[index];
  if (!entry) {
    return {
      present: true,
      state: AIR,
      unsupported: `corrupt palette index ${index} at chunk ${cx},${cz} subchunk ${subY}`,
    };
  }
  if (entry.name === AIR.name) return { present: true, state: AIR };
  return { present: true, state: cloneState(stateFromPaletteState(entry)) };
}

function collectSpecialBlockers(
  inspection: RegionInspection,
  box: Box,
  label: string,
): BedrockBlocker[] {
  const blockers: BedrockBlocker[] = [];
  for (const marker of inspection.unsupported) {
    blockers.push({
      code: 'unsupported-format',
      message: `${label}: ${marker.kind} at chunk ${marker.chunk[0]},${marker.chunk[1]}`,
      box,
    });
  }
  for (const entity of inspection.entities) {
    blockers.push({
      code: 'special-data',
      message: `${label}: entity ${entity.identifier ?? 'unknown'} at ${entity.position.join(',')}`,
      position: [Math.floor(entity.position[0]), Math.floor(entity.position[1]), Math.floor(entity.position[2])],
      box,
    });
  }
  for (const be of inspection.blockEntities) {
    blockers.push({
      code: 'special-data',
      message: `${label}: block entity ${be.id ?? 'unknown'} at ${be.position.join(',')}`,
      position: [...be.position] as Vec3,
      box,
    });
  }
  for (const layer of inspection.secondaryLayers) {
    blockers.push({
      code: 'special-data',
      message: `${label}: secondary layer (${layer.count} block(s)) in chunk ${layer.chunk[0]},${layer.chunk[1]} subchunk ${layer.subchunkY}`,
      position: layer.positions[0] ? ([...layer.positions[0]] as Vec3) : undefined,
      box,
    });
  }
  for (const tick of inspection.pendingTicks) {
    blockers.push({
      code: 'special-data',
      message: `${label}: ${tick.count} pending tick(s) in chunk ${tick.chunk[0]},${tick.chunk[1]}`,
      box,
    });
  }
  for (const spawn of inspection.hardcodedSpawnAreas) {
    blockers.push({
      code: 'special-data',
      message: `${label}: ${spawn.count} hardcoded spawn area(s) in chunk ${spawn.chunk[0]},${spawn.chunk[1]}`,
      box,
    });
  }
  return blockers;
}

function positionHasSpecialData(inspection: RegionInspection, pos: Vec3): BedrockBlocker[] {
  const blockers: BedrockBlocker[] = [];
  for (const be of inspection.blockEntities) {
    if (be.position[0] === pos[0] && be.position[1] === pos[1] && be.position[2] === pos[2]) {
      blockers.push({
        code: 'special-data',
        message: `block entity ${be.id ?? 'unknown'} occupies ${pos.join(',')}`,
        position: [...pos] as Vec3,
      });
    }
  }
  for (const layer of inspection.secondaryLayers) {
    if (layer.positions.some((p) => p[0] === pos[0] && p[1] === pos[1] && p[2] === pos[2])) {
      blockers.push({
        code: 'special-data',
        message: `secondary layer block occupies ${pos.join(',')}`,
        position: [...pos] as Vec3,
      });
    }
  }
  const cx = Math.floor(pos[0] / 16);
  const cz = Math.floor(pos[2] / 16);
  for (const marker of inspection.unsupported) {
    if (marker.chunk[0] === cx && marker.chunk[1] === cz) {
      blockers.push({
        code: 'unsupported-format',
        message: `unsupported ${marker.kind} at chunk ${cx},${cz}`,
        position: [...pos] as Vec3,
      });
    }
  }
  return blockers;
}

function unionBox(boxes: readonly Box[]): Box {
  const min: Vec3 = [boxes[0]!.min[0], boxes[0]!.min[1], boxes[0]!.min[2]];
  const max: Vec3 = [boxes[0]!.max[0], boxes[0]!.max[1], boxes[0]!.max[2]];
  for (const box of boxes.slice(1)) {
    for (let i = 0; i < 3; i++) {
      if (box.min[i]! < min[i]!) min[i] = box.min[i]!;
      if (box.max[i]! > max[i]!) max[i] = box.max[i]!;
    }
  }
  return { min, max };
}

function computeIdentitySync(worldPath: string, files: { name: string; size: number }[], current: string | null, info: { levelDatSha256: string | null; playerKeyCount: number }): SourceIdentity {
  return Object.freeze({
    path: worldPath,
    levelDatSha256: info.levelDatSha256,
    playerKeyCount: info.playerKeyCount,
    current,
    dbFiles: Object.freeze(files.map((f) => Object.freeze({ name: f.name, size: f.size }))),
  });
}

export async function captureSourceIdentity(worldPath: string): Promise<SourceIdentity> {
  const valid = await validateWorldDirectory(worldPath);
  const preserve = await preservationInfo(valid);
  const currentRaw = await readFile(join(valid, 'db', 'CURRENT'), 'utf8').catch(() => null);
  const entries = await readdir(join(valid, 'db'));
  const files: { name: string; size: number }[] = [];
  for (const name of entries.sort()) {
    const s = await stat(join(valid, 'db', name)).catch(() => undefined);
    if (s?.isFile()) files.push({ name, size: s.size });
  }
  const levelHash = preserve.levelDatSha256 ?? (await readFile(join(valid, 'level.dat')).then((b) => createHash('sha256').update(b).digest('hex')).catch(() => null));
  return computeIdentitySync(valid, files, currentRaw === null ? null : currentRaw.trim(), {
    levelDatSha256: levelHash,
    playerKeyCount: preserve.players?.length ?? 0,
  });
}

/** Snapshot of an immutable extracted region asset. */
export class ExtractedAsset {
  readonly structure: Structure;
  readonly bounds: Box;
  readonly size: Vec3;
  readonly air: 'include' | 'skip';
  readonly losses: readonly string[];
  readonly source?: Readonly<{ path: string; dimension: number; box: Box }>;

  constructor(options: {
    structure: Structure;
    bounds: Box;
    air: 'include' | 'skip';
    losses?: readonly string[];
    source?: { path: string; dimension: number; box: Box };
  }) {
    assertBox(options.bounds);
    this.structure = options.structure;
    this.bounds = cloneBox(options.bounds);
    this.size = boxSize(options.bounds);
    this.air = options.air;
    this.losses = Object.freeze([...(options.losses ?? [])]);
    this.source = options.source
      ? Object.freeze({ path: options.source.path, dimension: options.source.dimension, box: cloneBox(options.source.box) })
      : undefined;
  }

  place(options: PlaceAssetOptions): PlacedAsset {
    const dimension = normalizeDimension(options.dimension ?? this.source?.dimension);
    const id = options.id ?? 'asset';
    const layer = placeStructure(this.structure, this.bounds, {
      id,
      priority: options.priority ?? 0,
      at: options.at,
      rotation: options.rotation ?? 0,
      mirror: options.mirror ?? 'none',
      anchor: options.anchor,
    });
    return Object.freeze({
      id: layer.id,
      dimension,
      bounds: cloneBox(layer.bounds),
      asset: this,
      forEachCell: (visit: (x: number, y: number, z: number, state: State) => void) => layer.forEachCell(visit),
      localToWorld: (pos: Vec3) => layer.localToWorld(pos),
      worldToLocal: (pos: Vec3) => layer.worldToLocal(pos),
    });
  }

  async saveTemplate(filePath: string, options: SaveTemplateOptions = {}): Promise<void> {
    await saveTemplate(this, filePath, options);
  }
}

export async function saveTemplate(
  asset: ExtractedAsset,
  filePath: string,
  options: SaveTemplateOptions = {},
): Promise<void> {
  const bytes = exportMcstructure(asset.structure, asset.bounds, {
    formatVersion: options.formatVersion ?? 1,
  });
  const target = resolve(filePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

export type PatchEntry = Readonly<{
  local: Vec3;
  world: Vec3;
  expect: State;
  set: State;
}>;

/** Isolated editor anchored to a read-only BedrockArea snapshot. */
export class BedrockPatch {
  readonly area: BedrockArea;
  private readonly edits = new Map<string, PatchEntry>();

  constructor(area: BedrockArea) {
    this.area = area;
  }

  private assertLocal(local: Vec3): Vec3 {
    const size = this.area.size;
    if (
      !local.every((v) => Number.isInteger(v)) ||
      local[0] < 0 ||
      local[0] >= size[0] ||
      local[1] < 0 ||
      local[1] >= size[1] ||
      local[2] < 0 ||
      local[2] >= size[2]
    ) {
      throw new Error(`Local coordinate [${local.join(',')}] is outside area size [${size.join(',')}]`);
    }
    return [local[0], local[1], local[2]];
  }

  set(local: Vec3, state: State): this {
    const loc = this.assertLocal(local);
    validateBlockState(state);
    const key = posKey(loc[0], loc[1], loc[2]);
    const existing = this.edits.get(key);
    const expect = existing ? existing.expect : this.area.get(loc);
    const world: Vec3 = [
      this.area.box.min[0] + loc[0],
      this.area.box.min[1] + loc[1],
      this.area.box.min[2] + loc[2],
    ];
    this.edits.set(key, Object.freeze({ local: loc, world, expect: cloneState(expect), set: cloneState(state) }));
    return this;
  }

  clear(local: Vec3): this {
    return this.set(local, AIR);
  }

  remove(local: Vec3): this {
    const loc = this.assertLocal(local);
    this.edits.delete(posKey(loc[0], loc[1], loc[2]));
    return this;
  }

  get size(): number {
    return this.edits.size;
  }

  entries(): PatchEntry[] {
    return [...this.edits.values()];
  }
}

/** Read-only snapshot of a Bedrock world box. */
export class BedrockArea {
  readonly source: SourceIdentity;
  readonly dimension: number;
  readonly box: Box;
  readonly size: Vec3;
  readonly chunkCoverage: ChunkCoverage;
  readonly inspection: RegionInspection;
  readonly hasSpecialData: boolean;
  private readonly primary: Structure;
  private readonly presentChunks: ReadonlySet<string>;
  private readonly unsupportedChunks: ReadonlySet<string>;

  constructor(options: {
    source: SourceIdentity;
    dimension: number;
    box: Box;
    primary: Structure;
    presentChunks: Set<string>;
    unsupportedChunks: Set<string>;
    chunkCoverage: ChunkCoverage;
    inspection: RegionInspection;
  }) {
    this.source = options.source;
    this.dimension = options.dimension;
    this.box = cloneBox(options.box);
    this.size = boxSize(options.box);
    this.primary = options.primary;
    this.presentChunks = options.presentChunks;
    this.unsupportedChunks = options.unsupportedChunks;
    this.chunkCoverage = options.chunkCoverage;
    this.inspection = options.inspection;
    this.hasSpecialData =
      options.inspection.entities.length > 0 ||
      options.inspection.blockEntities.length > 0 ||
      options.inspection.pendingTicks.length > 0 ||
      options.inspection.hardcodedSpawnAreas.length > 0 ||
      options.inspection.secondaryLayers.length > 0 ||
      options.inspection.unsupported.length > 0;
  }

  isChunkPresent(world: Vec3): boolean {
    const cx = Math.floor(world[0] / 16);
    const cz = Math.floor(world[2] / 16);
    return this.presentChunks.has(chunkKey(cx, cz));
  }

  isChunkMissing(world: Vec3): boolean {
    return !this.isChunkPresent(world);
  }

  get(local: Vec3): State {
    if (
      local[0] < 0 ||
      local[0] >= this.size[0] ||
      local[1] < 0 ||
      local[1] >= this.size[1] ||
      local[2] < 0 ||
      local[2] >= this.size[2]
    ) {
      throw new Error(`Local coordinate [${local.join(',')}] is outside area size [${this.size.join(',')}]`);
    }
    return this.getWorld([
      this.box.min[0] + local[0],
      this.box.min[1] + local[1],
      this.box.min[2] + local[2],
    ]);
  }

  getWorld(world: Vec3): State {
    if (!inBox(world[0], world[1], world[2], this.box)) {
      throw new Error(`World coordinate [${world.join(',')}] is outside area box`);
    }
    const cx = Math.floor(world[0] / 16);
    const cz = Math.floor(world[2] / 16);
    if (this.unsupportedChunks.has(chunkKey(cx, cz))) {
      throw new LevelDbError(`chunk ${cx},${cz} contains unsupported data`, 'unsupported');
    }
    const state = this.primary.get(world[0], world[1], world[2]);
    return state ? cloneState(state) : AIR;
  }

  /** Non-air blocks in world coordinates (read-only copy). */
  toWorldStructure(): Structure {
    const out = new Structure(false);
    this.primary.forEach((x, y, z, id) => {
      const state = this.primary.palette[id]!;
      if (!isAir(state)) out.set(x, y, z, state);
    }, this.box);
    return out;
  }

  edit(): BedrockPatch {
    return new BedrockPatch(this);
  }

  extract(options: ExtractOptions): ExtractedAsset {
    if (options.air !== 'include' && options.air !== 'skip') {
      throw new Error('extract() requires explicit air: "include" or "skip"');
    }
    const missingPolicy = options.missingChunks ?? 'void';
    const losses: string[] = [];
    if (this.inspection.entities.length) losses.push(`entities:${this.inspection.entities.length}`);
    if (this.inspection.blockEntities.length) losses.push(`blockEntities:${this.inspection.blockEntities.length}`);
    if (this.inspection.secondaryLayers.length) losses.push(`secondaryLayers:${this.inspection.secondaryLayers.length}`);
    if (this.inspection.pendingTicks.length) losses.push(`pendingTicks:${this.inspection.pendingTicks.length}`);
    if (this.inspection.hardcodedSpawnAreas.length)
      losses.push(`hardcodedSpawnAreas:${this.inspection.hardcodedSpawnAreas.length}`);
    if (this.inspection.unsupported.length) losses.push(`unsupported:${this.inspection.unsupported.length}`);

    if (this.inspection.unsupported.length > 0 && !options.allowLossy) {
      throw new LevelDbError(
        `Cannot extract region with unsupported data (${losses.join(', ')}); pass allowLossy: true to skip unsupported records`,
        'unsupported',
      );
    }
    if (losses.length > 0 && !options.allowLossy) {
      throw new Error(
        `Region contains special data (${losses.join(', ')}); pass allowLossy: true to extract primary geometry only`,
      );
    }

    if (this.chunkCoverage.missing.length > 0 && missingPolicy === 'error') {
      throw new Error(
        `Region contains ${this.chunkCoverage.missing.length} missing chunk(s); handle explicitly with missingChunks: "void" | "air"`,
      );
    }

    const out = new Structure(false);
    const [sx, sy, sz] = this.size;
    if (options.air === 'include') {
      for (let lx = 0; lx < sx; lx++) {
        const wx = this.box.min[0] + lx;
        for (let lz = 0; lz < sz; lz++) {
          const wz = this.box.min[2] + lz;
          const present = this.isChunkPresent([wx, this.box.min[1], wz]);
          if (!present && missingPolicy === 'void') continue;
          for (let ly = 0; ly < sy; ly++) {
            const wy = this.box.min[1] + ly;
            const state = present ? (this.primary.get(wx, wy, wz) ?? AIR) : AIR;
            out.set(lx, ly, lz, state);
          }
        }
      }
    } else {
      this.primary.forEach((wx, wy, wz, id) => {
        const state = this.primary.palette[id]!;
        if (isAir(state)) return;
        out.set(wx - this.box.min[0], wy - this.box.min[1], wz - this.box.min[2], state);
      }, this.box);
    }

    return new ExtractedAsset({
      structure: out,
      bounds: { min: [0, 0, 0], max: [...this.size] as Vec3 },
      air: options.air,
      losses,
      source: { path: this.source.path, dimension: this.dimension, box: this.box },
    });
  }
}

export function overlay(
  placed: PlacedAsset,
  options: { allowOverwrite?: 'none' | 'same-or-air' | 'any'; allowMissingChunks?: boolean } = {},
): OverlayOperation {
  return Object.freeze({
    kind: 'overlay',
    placed,
    allowOverwrite: options.allowOverwrite ?? 'none',
    allowMissingChunks: options.allowMissingChunks ?? true,
  });
}

export function exclusive(options: ExclusiveOptions): ExclusiveOperation {
  assertBox(options.edit);
  normalizeBoxes(options.protect);
  return Object.freeze({ kind: 'exclusive', options });
}

type PlannedWrite = {
  box: Box;
  writes: Map<string, { pos: Vec3; state: State }>;
  structure: Structure;
};

function buildWriteStructure(writes: Map<string, { pos: Vec3; state: State }>): {
  structure: Structure;
  box: Box | null;
  touchedChunks: number;
} {
  const structure = new Structure(false);
  if (writes.size === 0) return { structure, box: null, touchedChunks: 0 };
  const chunks = new Set<string>();
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const { pos, state } of writes.values()) {
    const [x, y, z] = pos;
    structure.set(x, y, z, state);
    chunks.add(chunkKey(Math.floor(x / 16), Math.floor(z / 16)));
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x + 1 > maxX) maxX = x + 1;
    if (y + 1 > maxY) maxY = y + 1;
    if (z + 1 > maxZ) maxZ = z + 1;
  }
  return {
    structure,
    box: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    touchedChunks: chunks.size,
  };
}

function makePlan(options: {
  world: BedrockWorld;
  kind: 'patch' | 'overlay' | 'exclusive';
  source: SourceIdentity;
  dimension: number;
  blockers: BedrockBlocker[];
  stats: BedrockPlanStats;
  samples: BedrockChangeSample[];
  unverified: string[];
  writePlan: PlannedWrite;
}): BedrockPlan {
  const ready = options.blockers.length === 0;
  return Object.freeze({
    kind: options.kind,
    ready,
    source: options.source,
    dimension: options.dimension,
    blockers: Object.freeze([...options.blockers]),
    stats: Object.freeze({ ...options.stats }),
    samples: Object.freeze([...options.samples]),
    unverified: Object.freeze([...options.unverified]),
    async writeCopy(output: string): Promise<BedrockWriteCopyResult> {
      if (!ready) {
        throw new Error(
          `Cannot write copy: plan has ${options.blockers.length} blocker(s) (${options.blockers[0]!.code}: ${options.blockers[0]!.message})`,
        );
      }
      const sourceReal = await realpath(options.source.path);
      const outputAbs = resolve(output);
      const outputReal = await resolveGuardPath(outputAbs);
      if (isWithin(sourceReal, outputReal)) {
        throw new Error(`Output path must be outside the source world: ${outputAbs}`);
      }
      const existing = await lstat(outputAbs).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (existing) throw new Error(`Output path already exists: ${outputAbs}`);

      // Re-verify source identity before copying to reject stale plans.
      const currentIdentity = await captureSourceIdentity(options.source.path);
      if (!isDeepStrictEqual(currentIdentity, options.source)) {
        throw new Error(`Source world changed since planning (stale plan): ${options.source.path}`);
      }

      const parentDir = dirname(outputAbs);
      await mkdir(parentDir, { recursive: true });
      const staging = await mkdtemp(join(parentDir, `.bewright-copy-${randomUUID()}-`));
      let placedBlocks = 0;
      let touchedChunks = 0;
      try {
        await cp(options.source.path, staging, { recursive: true, errorOnExist: true });
        if (options.writePlan.writes.size > 0) {
          const alignedMin: Vec3 = [
            Math.floor(options.writePlan.box.min[0] / 16) * 16,
            Math.floor(options.writePlan.box.min[1] / 16) * 16,
            Math.floor(options.writePlan.box.min[2] / 16) * 16,
          ];
          const alignedRegion: Box = {
            min: alignedMin,
            max: [...options.writePlan.box.max] as Vec3,
          };
          const result = await writeStructureToWorld(
            options.writePlan.structure,
            alignedRegion,
            {
              world: staging,
              position: alignedMin,
              dimension: options.dimension,
              backup: false,
              skipEmptyChunks: true,
              reportOverwrites: true,
              verify: true,
            },
          );
          placedBlocks = result.placedBlocks;
          touchedChunks = result.touchedChunks;
        }
        // Re-check source world was untouched.
        const afterIdentity = await captureSourceIdentity(options.source.path);
        if (!isDeepStrictEqual(afterIdentity, options.source)) {
          throw new Error(`Source world changed during copy write: ${options.source.path}`);
        }
        await rename(staging, outputAbs);
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }

      return Object.freeze({
        kind: options.kind,
        source: options.source.path,
        output: outputAbs,
        dimension: options.dimension,
        stats: Object.freeze({ ...options.stats }),
        touchedChunks,
        placedBlocks,
        verified: true,
      });
    },
  });
}

/** Read-only handle to an offline Bedrock world directory. */
export class BedrockWorld {
  readonly path: string;
  private _identity: SourceIdentity;

  constructor(path: string, identity: SourceIdentity) {
    this.path = path;
    this._identity = identity;
  }

  get identity(): SourceIdentity {
    return this._identity;
  }

  async refreshIdentity(): Promise<SourceIdentity> {
    this._identity = await captureSourceIdentity(this.path);
    return this._identity;
  }

  async read(options: { dimension?: number; box: Box }): Promise<BedrockArea> {
    assertBox(options.box);
    const dimension = normalizeDimension(options.dimension);
    const box = cloneBox(options.box);
    const identity = await this.refreshIdentity();
    const inspection = await inspectWorldRegionMetadata(this.path, box, dimension);
    const presentChunks = new Set<string>();
    const missing: [number, number][] = [];
    const legacy: [number, number][] = [];
    const unsupportedChunks = new Set<string>();
    for (const chunk of inspection.chunks) {
      if (chunk.present) presentChunks.add(chunkKey(chunk.x, chunk.z));
      else missing.push([chunk.x, chunk.z]);
    }
    for (const marker of inspection.unsupported) {
      unsupportedChunks.add(chunkKey(marker.chunk[0], marker.chunk[1]));
      if (marker.kind === 'legacy-terrain') legacy.push([marker.chunk[0], marker.chunk[1]]);
    }

    const primary = new Structure(false);
    const db = LevelDb.open(join(this.path, 'db'), { readOnly: true });
    try {
      const [minSub, maxSub] = [Math.floor(box.min[1] / 16), Math.floor((box.max[1] - 1) / 16)];
      for (const pos of chunkCoordsForBox(box, dimension)) {
        const cKey = chunkKey(pos.x, pos.z);
        if (!presentChunks.has(cKey) || unsupportedChunks.has(cKey)) continue;
        const records = readChunkRecords(db, pos);
        const hasLegacy = chunkHasLegacyTerrain(records);
        const chunkMinX = pos.x * 16;
        const chunkMinZ = pos.z * 16;
        const xStart = Math.max(box.min[0], chunkMinX);
        const xEnd = Math.min(box.max[0], chunkMinX + 16);
        const zStart = Math.max(box.min[2], chunkMinZ);
        const zEnd = Math.min(box.max[2], chunkMinZ + 16);
        for (let subY = minSub; subY <= maxSub; subY++) {
          let storage: ParsedBlockStorage | undefined;
          try {
            storage = subchunkStorage(records.subchunks.get(subY)?.value, pos, subY, hasLegacy);
          } catch {
            unsupportedChunks.add(cKey);
            break;
          }
          if (!storage) continue;
          const yStart = Math.max(box.min[1], subY * 16);
          const yEnd = Math.min(box.max[1], subY * 16 + 16);
          const ids = storage.palette.map((entry) =>
            entry.name === AIR.name ? 0 : primary.intern(cloneState(stateFromPaletteState(entry))),
          );
          for (let x = xStart; x < xEnd; x++) {
            const lx = x - chunkMinX;
            for (let z = zStart; z < zEnd; z++) {
              const lz = z - chunkMinZ;
              for (let y = yStart; y < yEnd; y++) {
                const ly = y - subY * 16;
                const pIdx = storage.indices[lx * 256 + lz * 16 + ly];
                if (pIdx === undefined) continue;
                const id = ids[pIdx];
                if (id) primary.setId(x, y, z, id);
              }
            }
          }
        }
      }
    } finally {
      db.close();
    }

    const chunkCoverage: ChunkCoverage = Object.freeze({
      total: inspection.chunks.length,
      present: presentChunks.size,
      missing: Object.freeze(missing),
      legacy: Object.freeze(legacy),
    });

    return new BedrockArea({
      source: identity,
      dimension,
      box,
      primary,
      presentChunks,
      unsupportedChunks,
      chunkCoverage,
      inspection,
    });
  }

  async plan(op: BedrockOperation): Promise<BedrockPlan> {
    if (op instanceof BedrockPatch) return this.planPatch(op);
    if (op.kind === 'overlay') return this.planOverlay(op);
    return this.planExclusive(op);
  }

  private async planPatch(patch: BedrockPatch): Promise<BedrockPlan> {
    const source = await this.refreshIdentity();
    const dimension = patch.area.dimension;
    const entries = patch.entries();
    const blockers: BedrockBlocker[] = [];
    const samples: BedrockChangeSample[] = [];
    const writes = new Map<string, { pos: Vec3; state: State }>();
    const unverified: string[] = [];

    let unchangedCells = 0;
    let airClears = 0;

    if (!isDeepStrictEqual(source, patch.area.source)) {
      blockers.push({
        code: 'stale-source',
        message: 'source world changed since area was read',
      });
    }

    if (entries.length > 0) {
      const inspection = await inspectWorldRegionMetadata(this.path, patch.area.box, dimension);
      const db = LevelDb.open(join(this.path, 'db'), { readOnly: true });
      const chunkCache = new Map<string, ReturnType<typeof readChunkRecords>>();
      const subCache = new Map<string, ParsedBlockStorage | null>();
      try {
        for (const entry of entries) {
          const [x, y, z] = entry.world;
          for (const blocker of positionHasSpecialData(inspection, entry.world)) blockers.push(blocker);
          const live = readCellFromDb(db, chunkCache, subCache, dimension, x, y, z);
          if (live.unsupported) {
            blockers.push({
              code: 'unsupported-format',
              message: live.unsupported,
              position: [...entry.world] as Vec3,
            });
            continue;
          }
          if (!live.present) {
            unverified.push(`chunk missing at ${x},${y},${z}`);
          }
          const matchesExpect = sameState(live.state, entry.expect);
          const alreadyTarget = sameState(live.state, entry.set);
          if (!matchesExpect && !alreadyTarget) {
            blockers.push({
              code: 'expected-mismatch',
              message: `at ${x},${y},${z}: expected ${localEditStateKey(entry.expect)}, found ${localEditStateKey(live.state)}`,
              position: [...entry.world] as Vec3,
            });
            continue;
          }
          if (alreadyTarget) {
            unchangedCells++;
            continue;
          }
          writes.set(posKey(x, y, z), { pos: [...entry.world] as Vec3, state: entry.set });
          if (isAir(entry.set)) airClears++;
          if (samples.length < SAMPLE_LIMIT) {
            samples.push({ position: [...entry.world] as Vec3, before: live.state, after: entry.set });
          }
        }
      } finally {
        db.close();
      }
    }

    const built = buildWriteStructure(writes);
    const writeBox = built.box ?? patch.area.box;
    return makePlan({
      world: this,
      kind: 'patch',
      source,
      dimension,
      blockers,
      stats: {
        checkedCells: entries.length,
        writeCells: writes.size,
        airClears,
        unchangedCells,
        touchedChunks: built.touchedChunks,
      },
      samples,
      unverified: [...new Set(unverified)],
      writePlan: { box: writeBox, writes, structure: built.structure },
    });
  }

  private async planOverlay(op: OverlayOperation): Promise<BedrockPlan> {
    const source = await this.refreshIdentity();
    const { placed, allowOverwrite, allowMissingChunks } = op;
    const dimension = placed.dimension;
    const blockers: BedrockBlocker[] = [];
    const samples: BedrockChangeSample[] = [];
    const writes = new Map<string, { pos: Vec3; state: State }>();
    const unverified: string[] = [];

    let checkedCells = 0;
    let unchangedCells = 0;
    let airClears = 0;

    const inspection = await inspectWorldRegionMetadata(this.path, placed.bounds, dimension);
    const db = LevelDb.open(join(this.path, 'db'), { readOnly: true });
    const chunkCache = new Map<string, ReturnType<typeof readChunkRecords>>();
    const subCache = new Map<string, ParsedBlockStorage | null>();
    try {
      placed.forEachCell((x, y, z, next) => {
        checkedCells++;
        validateBlockState(next);
        for (const blocker of positionHasSpecialData(inspection, [x, y, z])) blockers.push(blocker);
        const live = readCellFromDb(db, chunkCache, subCache, dimension, x, y, z);
        if (live.unsupported) {
          blockers.push({ code: 'unsupported-format', message: live.unsupported, position: [x, y, z] });
          return;
        }
        if (!live.present) {
          if (!allowMissingChunks) {
            blockers.push({
              code: 'missing-chunk',
              message: `chunk missing at ${x},${y},${z}`,
              position: [x, y, z],
            });
            return;
          }
          unverified.push(`missing chunk at ${Math.floor(x / 16)},${Math.floor(z / 16)}`);
        }
        if (sameState(live.state, next)) {
          unchangedCells++;
          return;
        }
        if (!isAir(live.state) && allowOverwrite !== 'any') {
          blockers.push({
            code: 'overwrite-conflict',
            message: `at ${x},${y},${z}: existing ${localEditStateKey(live.state)} would be overwritten by ${localEditStateKey(next)}`,
            position: [x, y, z],
          });
          return;
        }
        writes.set(posKey(x, y, z), { pos: [x, y, z], state: cloneState(next) });
        if (isAir(next)) airClears++;
        if (samples.length < SAMPLE_LIMIT) {
          samples.push({ position: [x, y, z], before: live.state, after: cloneState(next) });
        }
      });
    } finally {
      db.close();
    }

    const built = buildWriteStructure(writes);
    return makePlan({
      world: this,
      kind: 'overlay',
      source,
      dimension,
      blockers,
      stats: {
        checkedCells,
        writeCells: writes.size,
        airClears,
        unchangedCells,
        touchedChunks: built.touchedChunks,
      },
      samples,
      unverified: [...new Set(unverified)],
      writePlan: { box: built.box ?? placed.bounds, writes, structure: built.structure },
    });
  }

  private async planExclusive(op: ExclusiveOperation): Promise<BedrockPlan> {
    const opts = op.options;
    const source = await this.refreshIdentity();
    const dimension = normalizeDimension(opts.dimension);
    const editBox = cloneBox(opts.edit);
    const protectBoxes = normalizeBoxes(opts.protect);
    const allowMissing = opts.allowMissingChunks ?? true;
    const blockers: BedrockBlocker[] = [];
    const samples: BedrockChangeSample[] = [];
    const writes = new Map<string, { pos: Vec3; state: State }>();
    const unverified: string[] = [];

    let checkedCells = 0;
    let unchangedCells = 0;
    let airClears = 0;

    const editSize = boxSize(editBox);
    const modelBounds = opts.modelBounds ? cloneBox(opts.modelBounds) : { min: [0, 0, 0] as Vec3, max: editSize };
    const at = opts.at ?? editBox.min;

    const nextPlaced = placeStructure(opts.model, modelBounds, {
      id: 'exclusive-next',
      priority: 0,
      at,
      rotation: opts.rotation ?? 0,
      mirror: opts.mirror ?? 'none',
    });
    const nextCells = new Map<string, State>();
    nextPlaced.forEachCell((x, y, z, state) => {
      validateBlockState(state);
      if (!inBox(x, y, z, editBox)) {
        blockers.push({
          code: 'out-of-bounds',
          message: `next model cell ${x},${y},${z} lies outside edit box`,
          position: [x, y, z],
          box: editBox,
        });
        return;
      }
      nextCells.set(posKey(x, y, z), cloneState(state));
    });

    const prevCells = new Map<string, State>();
    if (opts.previous) {
      const prevPlaced = placeStructure(opts.previous, modelBounds, {
        id: 'exclusive-previous',
        priority: 0,
        at,
        rotation: opts.rotation ?? 0,
        mirror: opts.mirror ?? 'none',
      });
      prevPlaced.forEachCell((x, y, z, state) => {
        if (!inBox(x, y, z, editBox)) {
          blockers.push({
            code: 'out-of-bounds',
            message: `previous model cell ${x},${y},${z} lies outside edit box`,
            position: [x, y, z],
            box: editBox,
          });
          return;
        }
        prevCells.set(posKey(x, y, z), cloneState(state));
      });
    }

    const inspectBoxes = [editBox, ...protectBoxes];
    const editInspection = await inspectWorldRegionMetadata(this.path, editBox, dimension);
    blockers.push(...collectSpecialBlockers(editInspection, editBox, 'edit'));
    for (const pBox of protectBoxes) {
      const pInspection = await inspectWorldRegionMetadata(this.path, pBox, dimension);
      blockers.push(...collectSpecialBlockers(pInspection, pBox, 'protect'));
    }

    const db = LevelDb.open(join(this.path, 'db'), { readOnly: true });
    const chunkCache = new Map<string, ReturnType<typeof readChunkRecords>>();
    const subCache = new Map<string, ParsedBlockStorage | null>();
    try {
      // Check entire edit box: must match previous (or air if fresh install).
      for (let x = editBox.min[0]; x < editBox.max[0]; x++)
        for (let y = editBox.min[1]; y < editBox.max[1]; y++)
          for (let z = editBox.min[2]; z < editBox.max[2]; z++) {
            checkedCells++;
            const key = posKey(x, y, z);
            const live = readCellFromDb(db, chunkCache, subCache, dimension, x, y, z);
            if (live.unsupported) {
              blockers.push({ code: 'unsupported-format', message: live.unsupported, position: [x, y, z] });
              continue;
            }
            if (!live.present) {
              if (!allowMissing) {
                blockers.push({ code: 'missing-chunk', message: `chunk missing at ${x},${y},${z}`, position: [x, y, z] });
                continue;
              }
              unverified.push(`missing chunk at ${Math.floor(x / 16)},${Math.floor(z / 16)}`);
            }
            const expected = prevCells.get(key) ?? AIR;
            if (!sameState(live.state, expected)) {
              blockers.push({
                code: 'expected-mismatch',
                message: `at ${x},${y},${z}: expected ${localEditStateKey(expected)}, found ${localEditStateKey(live.state)}`,
                position: [x, y, z],
                box: editBox,
              });
              continue;
            }
            const hasNext = nextCells.has(key);
            const nextState = hasNext ? nextCells.get(key)! : opts.previous ? AIR : live.state;
            if (sameState(live.state, nextState)) {
              unchangedCells++;
              continue;
            }
            writes.set(key, { pos: [x, y, z], state: nextState });
            if (isAir(nextState)) airClears++;
            if (samples.length < SAMPLE_LIMIT) {
              samples.push({ position: [x, y, z], before: live.state, after: nextState });
            }
          }

      // Check clearance boxes: must be air, never written.
      for (const pBox of protectBoxes) {
        for (let x = pBox.min[0]; x < pBox.max[0]; x++)
          for (let y = pBox.min[1]; y < pBox.max[1]; y++)
            for (let z = pBox.min[2]; z < pBox.max[2]; z++) {
              checkedCells++;
              const live = readCellFromDb(db, chunkCache, subCache, dimension, x, y, z);
              if (live.unsupported) {
                blockers.push({ code: 'unsupported-format', message: live.unsupported, position: [x, y, z], box: pBox });
                continue;
              }
              if (!live.present) {
                if (!allowMissing) {
                  blockers.push({ code: 'missing-chunk', message: `chunk missing at ${x},${y},${z}`, position: [x, y, z], box: pBox });
                  continue;
                }
                unverified.push(`missing chunk at ${Math.floor(x / 16)},${Math.floor(z / 16)}`);
              }
              if (!isAir(live.state)) {
                blockers.push({
                  code: 'clearance-occupied',
                  message: `clearance occupied at ${x},${y},${z}: ${localEditStateKey(live.state)}`,
                  position: [x, y, z],
                  box: pBox,
                });
              }
            }
      }
    } finally {
      db.close();
    }

    const built = buildWriteStructure(writes);
    const bounding = unionBox(inspectBoxes);
    return makePlan({
      world: this,
      kind: 'exclusive',
      source,
      dimension,
      blockers,
      stats: {
        checkedCells,
        writeCells: writes.size,
        airClears,
        unchangedCells,
        touchedChunks: built.touchedChunks,
      },
      samples,
      unverified: [...new Set(unverified)],
      writePlan: { box: built.box ?? bounding, writes, structure: built.structure },
    });
  }
}

export async function openBedrock(source: string): Promise<BedrockWorld> {
  const valid = await validateWorldDirectory(source);
  const identity = await captureSourceIdentity(valid);
  return new BedrockWorld(valid, identity);
}
