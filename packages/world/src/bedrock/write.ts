import { join } from 'node:path';
import { LevelDb, LevelDbError, type LevelDbOperation } from '@bewright/leveldb';
import type { Box, Structure } from '@bewright/core';
import type { NbtTag } from '@bewright/structure/nbt';
import {
  BLOCKS_PER_SUBCHUNK,
  ChunkTag,
  DEFAULT_BLOCK_VERSION,
  DEFAULT_CHUNK_VERSION,
  FINALIZED_STATE,
  canonicalPaletteStateNbt,
  chunkKeyBytes,
  isAirState,
  paletteStateToDirectState,
  paletteStatesMatch,
  type BedrockPaletteState,
  type ChunkPosKey,
} from './common.js';
import {
  chunkHasLegacyTerrain,
  chunkVersion,
  readChunkRecords,
  type ChunkRecords,
  type RawChunkRecord,
} from './chunk.js';
import {
  encodePaletteLayer,
  parseSubchunk,
  type ParsedBlockStorage,
} from './subchunk.js';
import { parseBiome, encodeBiome, emptyBiome } from './biome.js';
import { mergeBlockEntityRecord, parseConsecutiveNbtRoots } from './block-entities.js';

export type DirectAnalysisSample = {
  x: number;
  y: number;
  z: number;
  expected: string;
  current: string | null;
};

export type DirectAnalysis = {
  cells: number;
  matched: number;
  different: number;
  empty: number;
  byBlock: Record<string, number>;
  samples: DirectAnalysisSample[];
};

class AnalysisAccumulator {
  cells = 0;
  matched = 0;
  different = 0;
  empty = 0;
  readonly byBlock = new Map<string, number>();
  readonly samples: DirectAnalysisSample[] = [];

  add(
    probe: { kind: 'matched' } | { kind: 'different'; current: string } | { kind: 'empty' },
    x: number,
    y: number,
    z: number,
    expected: string,
  ) {
    this.cells++;
    if (probe.kind === 'matched') {
      this.matched++;
      return;
    }
    if (probe.kind === 'different') {
      this.different++;
      this.byBlock.set(probe.current, (this.byBlock.get(probe.current) ?? 0) + 1);
      if (this.samples.length < 16)
        this.samples.push({ x, y, z, expected, current: probe.current });
      return;
    }
    this.empty++;
    if (this.samples.length < 16) this.samples.push({ x, y, z, expected, current: null });
  }

  finish(): DirectAnalysis {
    const byBlock: Record<string, number> = {};
    for (const key of [...this.byBlock.keys()].sort()) byBlock[key] = this.byBlock.get(key)!;
    return {
      cells: this.cells,
      matched: this.matched,
      different: this.different,
      empty: this.empty,
      byBlock,
      samples: this.samples,
    };
  }
}

function classify(
  actual: BedrockPaletteState | undefined,
  expected: BedrockPaletteState,
  exact: boolean,
):
  | { kind: 'matched' }
  | { kind: 'different'; current: string }
  | { kind: 'empty' } {
  if (actual) {
    if (actual.name === expected.name) {
      if (exact && !paletteStatesMatch(actual, expected))
        return { kind: 'different', current: actual.name };
      return { kind: 'matched' };
    }
    if (actual.name === 'minecraft:air') return expected.name === 'minecraft:air' ? { kind: 'matched' } : { kind: 'empty' };
    return expected.name === 'minecraft:air' ? { kind: 'matched' } : { kind: 'different', current: actual.name };
  }
  if (expected.name === 'minecraft:air') return { kind: 'matched' };
  return { kind: 'empty' };
}

function actualState(
  records: ChunkRecords | undefined,
  storages: ParsedBlockStorage[] | undefined,
  storageIndex: number,
): BedrockPaletteState | undefined {
  if (!records) return undefined;
  if (!storages || storages.length === 0) {
    return undefined;
  }
  const storage = storages[0]!;
  const paletteIndex = storage.indices[storageIndex];
  if (paletteIndex === undefined) return undefined;
  const state = storage.palette[paletteIndex];
  if (!state)
    throw new LevelDbError(
      `corrupt world: block palette index ${paletteIndex} is out of range at chunk ${records.pos.x},${records.pos.z}`,
      'corrupt',
    );
  return state;
}

function parseExistingSubchunkStorages(
  record: RawChunkRecord | undefined,
  pos: ChunkPosKey,
  subY: number,
  keepRawNbt = true,
): ParsedBlockStorage[] | undefined {
  if (!record) return undefined;
  const parsed = parseSubchunk(record.value, keepRawNbt ? undefined : { keepRawNbt: false });
  if (parsed.kind !== 'paletted')
    throw new LevelDbError(
      `unsupported subchunk format ${parsed.kind} at chunk ${pos.x},${pos.z} subchunk ${subY}`,
      'unsupported',
    );
  if (parsed.storages.length === 0)
    throw new LevelDbError(`corrupt subchunk has no storage at chunk ${pos.x},${pos.z}`, 'corrupt');
  if (parsed.storages.length > 2)
    throw new LevelDbError(
      `cannot merge a subchunk with more than two layers at chunk ${pos.x},${pos.z} subchunk ${subY}`,
      'unsupported',
    );
  return parsed.storages;
}

type AccLayer = {
  primary: Int16Array;
  secondary: Int16Array;
};

type AccChunk = {
  pos: ChunkPosKey;
  layers: Map<number, AccLayer>;
  touched: Uint8Array;
  lastSubY?: number;
  lastLayer?: AccLayer;
};

export type WriteCellInput = {
  x: number;
  y: number;
  z: number;
  paletteIndex: number;
  /** Raw structure secondary palette index; 0 or undefined means explicit air. */
  secondaryPaletteIndex?: number;
};

/** Iterable with a known length: both plain arrays and compact cell lists satisfy it. */
export type CellSource = Iterable<WriteCellInput> & { readonly length: number };

/** Compact cell storage for large placements: avoids one JS object per written cell. */
export class WriteCellList implements CellSource {
  private xs: Int32Array;
  private ys: Int32Array;
  private zs: Int32Array;
  private palettes: Int32Array;
  private secondaries: Int32Array;
  private count = 0;

  constructor(capacity = 1024) {
    const size = Math.max(1, Math.ceil(capacity));
    this.xs = new Int32Array(size);
    this.ys = new Int32Array(size);
    this.zs = new Int32Array(size);
    this.palettes = new Int32Array(size);
    this.secondaries = new Int32Array(size);
  }

  get length() {
    return this.count;
  }

  private ensure(next: number) {
    if (next <= this.xs.length) return;
    let capacity = this.xs.length;
    while (capacity < next) capacity *= 2;
    const grow = (source: Int32Array) => {
      const target = new Int32Array(capacity);
      target.set(source);
      return target;
    };
    this.xs = grow(this.xs);
    this.ys = grow(this.ys);
    this.zs = grow(this.zs);
    this.palettes = grow(this.palettes);
    this.secondaries = grow(this.secondaries);
  }

  push(cell: WriteCellInput) {
    this.ensure(this.count + 1);
    const index = this.count++;
    this.xs[index] = cell.x;
    this.ys[index] = cell.y;
    this.zs[index] = cell.z;
    this.palettes[index] = cell.paletteIndex;
    this.secondaries[index] = cell.secondaryPaletteIndex ?? 0;
  }

  visit(visit: (x: number, y: number, z: number, paletteIndex: number, secondaryPaletteIndex: number) => void) {
    for (let index = 0; index < this.count; index++) {
      visit(
        this.xs[index]!,
        this.ys[index]!,
        this.zs[index]!,
        this.palettes[index]!,
        this.secondaries[index]!,
      );
    }
  }

  *[Symbol.iterator](): IterableIterator<WriteCellInput> {
    for (let index = 0; index < this.count; index++) {
      yield {
        x: this.xs[index]!,
        y: this.ys[index]!,
        z: this.zs[index]!,
        paletteIndex: this.palettes[index]!,
        secondaryPaletteIndex: this.secondaries[index]!,
      };
    }
  }
}

export function visitCells(
  cells: CellSource,
  visit: (x: number, y: number, z: number, paletteIndex: number, secondaryPaletteIndex: number) => void,
) {
  if (cells instanceof WriteCellList) {
    cells.visit(visit);
    return;
  }
  for (const cell of cells) {
    visit(cell.x, cell.y, cell.z, cell.paletteIndex, cell.secondaryPaletteIndex ?? 0);
  }
}

export type BlockEntityAddition = {
  position: [number, number, number];
  tag: NbtTag;
};

export type WriteCellsOptions = {
  world: string;
  dimension?: number;
  palette: BedrockPaletteState[];
  cells: CellSource;
  /** World-space box used for layer initialization and empty chunk columns. */
  box: Box;
  skipEmptyChunks?: boolean;
  patchExisting?: boolean;
  reportOverwrites?: boolean;
  verify?: boolean;
  blockEntities?: Map<string, BlockEntityAddition[]>;
};

export type WriteCellsResult = {
  touchedChunks: number;
  initializedChunks: number;
  chunkVersion: number;
  overwrites?: DirectAnalysis;
  verification?: DirectAnalysis;
};

function chunkKeyString(x: number, z: number) {
  return `${x},${z}`;
}

function createAccumulator(x: number, z: number, dimension: number): AccChunk {
  return {
    pos: { x, z, dimension },
    layers: new Map(),
    touched: new Uint8Array(256),
  };
}

function layerFor(accumulator: AccChunk, subY: number): AccLayer {
  const cached = accumulator.lastLayer;
  if (cached !== undefined && accumulator.lastSubY === subY) return cached;
  let layer = accumulator.layers.get(subY);
  if (!layer) {
    layer = {
      primary: new Int16Array(BLOCKS_PER_SUBCHUNK).fill(-1),
      secondary: new Int16Array(BLOCKS_PER_SUBCHUNK).fill(-1),
    };
    accumulator.layers.set(subY, layer);
  }
  accumulator.lastSubY = subY;
  accumulator.lastLayer = layer;
  return layer;
}

function addCell(
  accumulator: AccChunk,
  x: number,
  y: number,
  z: number,
  paletteIndex: number,
  secondaryPaletteIndex = 0,
) {
  const subY = Math.floor(y / 16);
  const localX = ((x % 16) + 16) % 16;
  const localY = ((y % 16) + 16) % 16;
  const localZ = ((z % 16) + 16) % 16;
  const layer = layerFor(accumulator, subY);
  const storageIndex = localX * 256 + localZ * 16 + localY;
  layer.primary[storageIndex] = paletteIndex;
  layer.secondary[storageIndex] = secondaryPaletteIndex;
  accumulator.touched[localZ * 16 + localX] = 1;
}

function yRange(dimension: number, version: 'new' | 'old'): [number, number] {
  if (dimension === 1) return [0, 127];
  if (dimension === 2) return [0, 255];
  return version === 'new' ? [-64, 319] : [0, 255];
}

function applyBoxColumns(
  columns: Map<string, AccChunk>,
  box: Box,
  dimension: number,
) {
  const minChunkX = Math.floor(box.min[0] / 16);
  const maxChunkX = Math.floor((box.max[0] - 1) / 16);
  const minChunkZ = Math.floor(box.min[2] / 16);
  const maxChunkZ = Math.floor((box.max[2] - 1) / 16);
  for (let cx = minChunkX; cx <= maxChunkX; cx++)
    for (let cz = minChunkZ; cz <= maxChunkZ; cz++) {
      const key = chunkKeyString(cx, cz);
      if (!columns.has(key)) columns.set(key, createAccumulator(cx, cz, dimension));
    }
}

function storageNonAir(storage: ParsedBlockStorage | undefined, storageIndex: number): boolean {
  if (!storage) return false;
  const index = storage.indices[storageIndex];
  if (index === undefined) return false;
  const state = storage.palette[index];
  return state !== undefined && !isAirState(state);
}

type BuiltSubchunk = {
  bytes: Buffer;
  primaryNonAir: Uint8Array;
  secondaryNonAir: Uint8Array | undefined;
};

const AIR_PALETTE_STATE: BedrockPaletteState = (() => {
  const entry: BedrockPaletteState = { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION };
  entry.rawNbt = canonicalPaletteStateNbt(entry);
  return entry;
})();

const EMPTY_LAYER: AccLayer = {
  primary: new Int16Array(BLOCKS_PER_SUBCHUNK).fill(-1),
  secondary: new Int16Array(BLOCKS_PER_SUBCHUNK).fill(-1),
};

const EMPTY_NON_AIR = new Uint8Array(BLOCKS_PER_SUBCHUNK);

const EMPTY_SUBCHUNK_V8: BuiltSubchunk = (() => {
  const layerBytes = encodePaletteLayer([AIR_PALETTE_STATE], new Uint16Array(BLOCKS_PER_SUBCHUNK));
  const bytes = Buffer.allocUnsafe(2 + layerBytes.length);
  bytes[0] = 8;
  bytes[1] = 1;
  layerBytes.copy(bytes, 2);
  return { bytes, primaryNonAir: EMPTY_NON_AIR, secondaryNonAir: undefined };
})();

const SCRATCH_PRIMARY_INDICES = new Uint16Array(BLOCKS_PER_SUBCHUNK);
const SCRATCH_SECONDARY_INDICES = new Uint16Array(BLOCKS_PER_SUBCHUNK);
let payloadStamp = 0;
let payloadStampTable = new Int32Array(256);
let payloadLocalTable = new Uint16Array(256);

function ensurePayloadLookup(size: number) {
  if (size <= payloadStampTable.length) return;
  let next = payloadStampTable.length;
  while (next < size) next *= 2;
  payloadStampTable = new Int32Array(next);
  payloadLocalTable = new Uint16Array(next);
  payloadStamp = 0;
}

function nextPayloadStamp(): number {
  payloadStamp++;
  if (payloadStamp >= 0x7fffffff) {
    payloadStampTable.fill(0);
    payloadStamp = 1;
  }
  return payloadStamp;
}

function buildSubchunk(
  layer: AccLayer,
  palette: readonly BedrockPaletteState[],
  existingStorages: ParsedBlockStorage[] | undefined,
): BuiltSubchunk {
  if (layer === EMPTY_LAYER && !existingStorages) return EMPTY_SUBCHUNK_V8;
  ensurePayloadLookup(palette.length);
  const stamp = nextPayloadStamp();
  const primaryExisting = existingStorages?.[0];
  const secondaryExisting = existingStorages?.[1];
  const primaryPalette: BedrockPaletteState[] = [AIR_PALETTE_STATE];
  const primaryMap: number[] = [];
  if (primaryExisting) {
    for (const state of primaryExisting.palette) {
      if (isAirState(state)) primaryMap.push(0);
      else {
        primaryMap.push(primaryPalette.length);
        primaryPalette.push(state);
      }
    }
  }
  const primaryIndices = SCRATCH_PRIMARY_INDICES;
  const primaryNonAir = new Uint8Array(BLOCKS_PER_SUBCHUNK);
  const primaryLayer = layer.primary;
  const existingPrimaryIndices = primaryExisting?.indices;
  for (let cell = 0; cell < BLOCKS_PER_SUBCHUNK; cell++) {
    const payloadIndex = primaryLayer[cell]!;
    if (payloadIndex > 0) {
      const entry = palette[payloadIndex];
      if (!entry)
        throw new LevelDbError(`invalid payload palette index ${payloadIndex}`, 'invalid-argument');
      if (isAirState(entry)) {
        primaryIndices[cell] = 0;
      } else {
        let local: number;
        if (payloadStampTable[payloadIndex] === stamp) {
          local = payloadLocalTable[payloadIndex]!;
        } else {
          local = primaryPalette.length;
          primaryPalette.push(entry);
          payloadStampTable[payloadIndex] = stamp;
          payloadLocalTable[payloadIndex] = local;
        }
        primaryIndices[cell] = local;
        primaryNonAir[cell] = 1;
      }
    } else if (existingPrimaryIndices !== undefined) {
      const mapped = primaryMap[existingPrimaryIndices[cell]!] ?? 0;
      primaryIndices[cell] = mapped;
      if (mapped !== 0) primaryNonAir[cell] = 1;
    } else {
      primaryIndices[cell] = 0;
    }
  }

  const existingSecondaryUsed =
    secondaryExisting !== undefined && secondaryExisting.palette.some((state) => !isAirState(state));
  let payloadSecondaryNonAir = false;
  if (!existingSecondaryUsed && layer !== EMPTY_LAYER) {
    const secondaryLayer = layer.secondary;
    for (let cell = 0; cell < BLOCKS_PER_SUBCHUNK; cell++) {
      const payloadIndex = secondaryLayer[cell]!;
      if (payloadIndex > 0) {
        const entry = palette[payloadIndex];
        if (entry && !isAirState(entry)) {
          payloadSecondaryNonAir = true;
          break;
        }
      }
    }
  }
  const useSecondary = existingSecondaryUsed || payloadSecondaryNonAir;
  let secondaryBytes: Buffer | undefined;
  let secondaryNonAir: Uint8Array | undefined;
  if (useSecondary) {
    const secStamp = nextPayloadStamp();
    const secondaryPalette: BedrockPaletteState[] = [AIR_PALETTE_STATE];
    const secondaryMap: number[] = [];
    if (secondaryExisting) {
      for (const state of secondaryExisting.palette) {
        if (isAirState(state)) secondaryMap.push(0);
        else {
          secondaryMap.push(secondaryPalette.length);
          secondaryPalette.push(state);
        }
      }
    }
    const secondaryIndices = SCRATCH_SECONDARY_INDICES;
    secondaryNonAir = new Uint8Array(BLOCKS_PER_SUBCHUNK);
    const secondaryLayer = layer.secondary;
    const existingSecondaryIndices = secondaryExisting?.indices;
    for (let cell = 0; cell < BLOCKS_PER_SUBCHUNK; cell++) {
      const payloadIndex = secondaryLayer[cell]!;
      if (payloadIndex === 0) {
        secondaryIndices[cell] = 0;
      } else if (payloadIndex > 0) {
        const entry = palette[payloadIndex];
        if (!entry) throw new LevelDbError(`invalid secondary palette index ${payloadIndex}`, 'invalid-argument');
        if (isAirState(entry)) secondaryIndices[cell] = 0;
        else {
          let local: number;
          if (payloadStampTable[payloadIndex] === secStamp) {
            local = payloadLocalTable[payloadIndex]!;
          } else {
            local = secondaryPalette.length;
            secondaryPalette.push(entry);
            payloadStampTable[payloadIndex] = secStamp;
            payloadLocalTable[payloadIndex] = local;
          }
          secondaryIndices[cell] = local;
          secondaryNonAir[cell] = 1;
        }
      } else if (existingSecondaryIndices !== undefined) {
        const mapped = secondaryMap[existingSecondaryIndices[cell]!] ?? 0;
        secondaryIndices[cell] = mapped;
        if (mapped !== 0) secondaryNonAir[cell] = 1;
      } else {
        secondaryIndices[cell] = 0;
      }
    }
    secondaryBytes = encodePaletteLayer(secondaryPalette, secondaryIndices);
  }
  const primaryBytes = encodePaletteLayer(primaryPalette, primaryIndices);
  const bytes = Buffer.allocUnsafe(2 + primaryBytes.length + (secondaryBytes?.length ?? 0));
  bytes[0] = 8;
  bytes[1] = useSecondary ? 2 : 1;
  primaryBytes.copy(bytes, 2);
  if (secondaryBytes) secondaryBytes.copy(bytes, 2 + primaryBytes.length);
  return { bytes, primaryNonAir, secondaryNonAir };
}

function compareAccumulatorAgainst(
  records: ChunkRecords,
  accumulator: AccChunk,
  palette: readonly BedrockPaletteState[],
  stats: AnalysisAccumulator,
  exact: boolean,
  existingCache: Map<number, ParsedBlockStorage[] | undefined>,
  keepRawNbt = true,
) {
  for (const subY of [...accumulator.layers.keys()].sort((a, b) => a - b)) {
    const layer = accumulator.layers.get(subY)!;
    const existing = getExistingStorages(records, existingCache, subY, keepRawNbt);
    for (let cell = 0; cell < BLOCKS_PER_SUBCHUNK; cell++) {
      const payloadIndex = layer.primary[cell]!;
      if (payloadIndex < 0) continue;
      const expected = palette[payloadIndex];
      if (!expected) throw new LevelDbError(`invalid palette index ${payloadIndex}`, 'invalid-argument');
      const current = actualState(records, existing, cell);
      const probe = classify(current, expected, exact);
      const localX = Math.floor(cell / 256);
      const localZ = Math.floor((cell % 256) / 16);
      const localY = cell % 16;
      stats.add(
        probe,
        records.pos.x * 16 + localX,
        subY * 16 + localY,
        records.pos.z * 16 + localZ,
        expected.name,
      );
    }
  }
}

function getExistingStorages(
  records: ChunkRecords,
  cache: Map<number, ParsedBlockStorage[] | undefined>,
  subY: number,
  keepRawNbt = true,
): ParsedBlockStorage[] | undefined {
  if (cache.has(subY)) return cache.get(subY);
  const record = records.subchunks.get(subY);
  const parsed = parseExistingSubchunkStorages(record, records.pos, subY, keepRawNbt);
  if (!parsed && chunkHasLegacyTerrain(records))
    throw new LevelDbError(
      `unsupported legacy terrain chunk ${records.pos.x},${records.pos.z} at subchunk ${subY}`,
      'unsupported',
    );
  cache.set(subY, parsed);
  return parsed;
}

function existingCellNonAir(
  records: ChunkRecords,
  cache: Map<number, ParsedBlockStorage[] | undefined>,
  subY: number,
  cell: number,
): boolean {
  const storages = getExistingStorages(records, cache, subY);
  if (!storages || storages.length === 0) return false;
  if (storageNonAir(storages[0], cell)) return true;
  return storages.length > 1 && storageNonAir(storages[1], cell);
}

const COLUMN_BATCH_SIZE = 64;

export type StreamingCellEmitter = (
  x: number,
  y: number,
  z: number,
  paletteIndex: number,
  secondaryPaletteIndex?: number,
) => void;

/**
 * One destination chunk column for the streaming BEWright write path. `fill`
 * is called while the column accumulator is live and may be called again for
 * verification; it must be deterministic for the same source data.
 */
export type StreamingColumn = {
  x: number;
  z: number;
  fill: (add: StreamingCellEmitter) => void;
};

export type WriteColumnStreamOptions = Omit<WriteCellsOptions, 'cells'> & {
  columns: readonly StreamingColumn[];
};

type ColumnWriteState = {
  db: LevelDb;
  dimension: number;
  palette: readonly BedrockPaletteState[];
  layerMin: number;
  layerMax: number;
  patchExisting: boolean;
  blockEntities?: Map<string, BlockEntityAddition[]>;
  overwrites?: AnalysisAccumulator;
  chunkVersionValue?: number;
  missingVersionChunks: ChunkPosKey[];
  pendingOps: LevelDbOperation[];
  pendingChunks: number;
  touchedChunks: number;
};

function createColumnWriteState(
  db: LevelDb,
  options: Pick<
    WriteCellsOptions,
    'palette' | 'box' | 'patchExisting' | 'reportOverwrites' | 'blockEntities'
  >,
  dimension: number,
): ColumnWriteState {
  const layerMin = Math.floor(options.box.min[1] / 16);
  const layerMax = Math.floor((options.box.max[1] - 1) / 16);
  if (![layerMin, layerMax].every((value) => value >= -128 && value <= 127))
    throw new Error('Placement Y range cannot be represented as Bedrock subchunk indices');
  return {
    db,
    dimension,
    palette: options.palette,
    layerMin,
    layerMax,
    patchExisting: options.patchExisting ?? false,
    blockEntities: options.blockEntities,
    overwrites: options.reportOverwrites ? new AnalysisAccumulator() : undefined,
    missingVersionChunks: [],
    pendingOps: [],
    pendingChunks: 0,
    touchedChunks: 0,
  };
}

function flushPendingColumnOps(state: ColumnWriteState) {
  if (state.pendingOps.length === 0) return;
  // Chunk columns are processed exactly once; keep large write buffers out of the handle overlay.
  state.db.commit(state.pendingOps, { verify: false, trackOverlay: false });
  state.pendingOps.length = 0;
  state.pendingChunks = 0;
}

function processChunkColumn(state: ColumnWriteState, accumulator: AccChunk) {
  const {
    db,
    dimension,
    palette,
    layerMin,
    layerMax,
    patchExisting,
    blockEntities,
    overwrites,
    missingVersionChunks,
    pendingOps,
  } = state;
  const records = readChunkRecords(db, accumulator.pos);
  const existingVersion = chunkVersion(records);
  if (state.chunkVersionValue === undefined && existingVersion !== undefined)
    state.chunkVersionValue = existingVersion;
  if (existingVersion === undefined) missingVersionChunks.push(accumulator.pos);

  const existingCache = new Map<number, ParsedBlockStorage[] | undefined>();
  if (overwrites)
    compareAccumulatorAgainst(records, accumulator, palette, overwrites, false, existingCache);

  const layerKeys = patchExisting
    ? [...accumulator.layers.keys()].sort((a, b) => a - b)
    : Array.from({ length: layerMax - layerMin + 1 }, (_, index) => layerMin + index);
  const built = new Map<number, BuiltSubchunk>();
  for (const subY of layerKeys) {
    const layer = accumulator.layers.get(subY) ?? EMPTY_LAYER;
    const existing = getExistingStorages(records, existingCache, subY);
    const builtSubchunk = buildSubchunk(layer, palette, existing);
    built.set(subY, builtSubchunk);
    pendingOps.push({
      type: 'put',
      key: chunkKeyBytes(accumulator.pos, ChunkTag.SubChunkPrefix, subY),
      value: builtSubchunk.bytes,
    });
  }

  // Height map update uses the biome record's version and preserves biome storages.
  const data3d = records.byTag.get(ChunkTag.Data3D);
  const data2d = records.byTag.get(ChunkTag.Data2D) ?? records.byTag.get(ChunkTag.Data2DLegacy);
  const biomeRecord = data3d ?? data2d;
  const biomeTag = data3d ? ChunkTag.Data3D : data2d ? data2d.tag : ChunkTag.Data3D;
  const versionKind: 'new' | 'old' = data2d && !data3d ? 'old' : 'new';
  let biomeParsed = biomeRecord ? parseBiome(biomeTag, biomeRecord.value) : undefined;
  const heightMap = biomeParsed?.heightMap ?? new Int16Array(256);
  const [minY, maxY] = yRange(dimension, versionKind);
  const minSub = Math.floor(minY / 16);
  const maxSub = Math.floor(maxY / 16);
  const hasRecordedSubchunks = records.subchunks.size > 0;
  const legacyTerrain = chunkHasLegacyTerrain(records);
  for (let localZ = 0; localZ < 16; localZ++)
    for (let localX = 0; localX < 16; localX++) {
      const column = localZ * 16 + localX;
      if (!accumulator.touched[column]) continue;
      const baseXZ = localX * 256 + localZ * 16;
      let found: number | undefined;
      for (let subY = maxSub; subY >= minSub && found === undefined; subY--) {
        const builtSubchunk = built.get(subY);
        if (builtSubchunk) {
          if (builtSubchunk.primaryNonAir === EMPTY_NON_AIR && !builtSubchunk.secondaryNonAir) continue;
          const pNonAir = builtSubchunk.primaryNonAir;
          const sNonAir = builtSubchunk.secondaryNonAir;
          for (let localY = 15; localY >= 0; localY--) {
            const cell = baseXZ + localY;
            if (pNonAir[cell] === 1 || sNonAir?.[cell] === 1) {
              found = subY * 16 + localY;
              break;
            }
          }
          continue;
        }
        if (!hasRecordedSubchunks && !legacyTerrain) continue;
        if (!records.subchunks.has(subY) && !legacyTerrain) continue;
        for (let localY = 15; localY >= 0; localY--) {
          if (existingCellNonAir(records, existingCache, subY, baseXZ + localY)) {
            found = subY * 16 + localY;
            break;
          }
        }
      }
      heightMap[column] = found === undefined ? 0 : found - minY;
    }
  if (biomeParsed) biomeParsed.heightMap = heightMap;
  else biomeParsed = parseBiome(biomeTag, emptyBiome(biomeTag, heightMap).value);
  pendingOps.push({
    type: 'put',
    key: chunkKeyBytes(accumulator.pos, biomeTag),
    value: encodeBiome(biomeParsed),
  });
  pendingOps.push({
    type: 'put',
    key: chunkKeyBytes(accumulator.pos, ChunkTag.FinalizedState),
    value: (() => {
      const bytes = Buffer.allocUnsafe(4);
      bytes.writeInt32LE(FINALIZED_STATE, 0);
      return bytes;
    })(),
  });

  const entityKey = chunkKeyString(accumulator.pos.x, accumulator.pos.z);
  const additions = blockEntities?.get(entityKey);
  if (additions?.length) {
    const existingRecord = records.byTag.get(ChunkTag.BlockEntity)?.value;
    pendingOps.push({
      type: 'put',
      key: chunkKeyBytes(accumulator.pos, ChunkTag.BlockEntity),
      value: mergeBlockEntityRecord(existingRecord, additions),
    });
  }
  state.touchedChunks++;
  state.pendingChunks++;
  if (state.pendingChunks >= COLUMN_BATCH_SIZE) flushPendingColumnOps(state);
}

function finishColumnWriteState(state: ColumnWriteState): WriteCellsResult {
  flushPendingColumnOps(state);
  const chunkVersionFinal = state.chunkVersionValue ?? DEFAULT_CHUNK_VERSION;
  if (state.missingVersionChunks.length) {
    const versionOps: LevelDbOperation[] = state.missingVersionChunks.map((pos) => ({
      type: 'put',
      key: chunkKeyBytes(pos, ChunkTag.Version),
      value: Buffer.from([chunkVersionFinal]),
    }));
    state.db.commit(versionOps, { verify: false, trackOverlay: false });
  }
  const result: WriteCellsResult = {
    touchedChunks: state.touchedChunks,
    initializedChunks: state.missingVersionChunks.length,
    chunkVersion: chunkVersionFinal,
  };
  if (state.overwrites) result.overwrites = state.overwrites.finish();
  return result;
}

export async function writeCellsToWorld(options: WriteCellsOptions): Promise<WriteCellsResult> {
  const { world, palette, cells, box } = options;
  if (palette.length > 0x7fff)
    throw new LevelDbError(
      `subchunk payload palette length ${palette.length} exceeds the supported index range`,
      'unsupported',
    );
  const dimension = options.dimension ?? 0;
  const dbPath = join(world, 'db');
  const db = LevelDb.open(dbPath, { readOnly: false });
  try {
    const accumulatedColumns = new Map<string, AccChunk>();
    visitCells(cells, (x, y, z, paletteIndex, secondaryPaletteIndex) => {
      if (![x, y, z].every(Number.isSafeInteger))
        throw new Error('Placement coordinates must be integers');
      const cx = Math.floor(x / 16);
      const cz = Math.floor(z / 16);
      const key = chunkKeyString(cx, cz);
      let accumulator = accumulatedColumns.get(key);
      if (!accumulator) {
        accumulator = createAccumulator(cx, cz, dimension);
        accumulatedColumns.set(key, accumulator);
      }
      addCell(accumulator, x, y, z, paletteIndex, secondaryPaletteIndex);
    });
    if (options.blockEntities) {
      for (const key of options.blockEntities.keys()) {
        if (accumulatedColumns.has(key)) continue;
        const [cx, cz] = key.split(',').map(Number);
        accumulatedColumns.set(key, createAccumulator(cx!, cz!, dimension));
      }
    }
    if (!options.skipEmptyChunks) applyBoxColumns(accumulatedColumns, box, dimension);

    const columns = [...accumulatedColumns.values()].sort(
      (left, right) => left.pos.x - right.pos.x || left.pos.z - right.pos.z,
    );
    const state = createColumnWriteState(db, options, dimension);
    for (const accumulator of columns) processChunkColumn(state, accumulator);
    return finishColumnWriteState(state);
  } finally {
    db.close();
  }
}

/**
 * BEWright model streaming write: only one chunk column accumulator and one
 * small commit batch are live at a time, independent of model cell count.
 */
export async function writeColumnStreamToWorld(
  options: WriteColumnStreamOptions,
): Promise<WriteCellsResult> {
  const { world, palette, box } = options;
  if (palette.length > 0x7fff)
    throw new LevelDbError(
      `subchunk payload palette length ${palette.length} exceeds the supported index range`,
      'unsupported',
    );
  const dimension = options.dimension ?? 0;
  const dbPath = join(world, 'db');
  const db = LevelDb.open(dbPath, { readOnly: false });
  try {
    const columnMap = new Map<string, { x: number; z: number; fill?: StreamingColumn['fill'] }>();
    for (const column of options.columns) {
      columnMap.set(chunkKeyString(column.x, column.z), {
        x: column.x,
        z: column.z,
        fill: column.fill,
      });
    }
    if (options.blockEntities) {
      for (const key of options.blockEntities.keys()) {
        if (columnMap.has(key)) continue;
        const [cx, cz] = key.split(',').map(Number);
        columnMap.set(key, { x: cx!, z: cz! });
      }
    }
    if (!options.skipEmptyChunks) {
      const minChunkX = Math.floor(box.min[0] / 16);
      const maxChunkX = Math.floor((box.max[0] - 1) / 16);
      const minChunkZ = Math.floor(box.min[2] / 16);
      const maxChunkZ = Math.floor((box.max[2] - 1) / 16);
      for (let cx = minChunkX; cx <= maxChunkX; cx++)
        for (let cz = minChunkZ; cz <= maxChunkZ; cz++) {
          const key = chunkKeyString(cx, cz);
          if (!columnMap.has(key)) columnMap.set(key, { x: cx, z: cz });
        }
    }
    const descriptors = [...columnMap.values()].sort((left, right) => left.x - right.x || left.z - right.z);
    const state = createColumnWriteState(db, options, dimension);
    for (const descriptor of descriptors) {
      const accumulator = createAccumulator(descriptor.x, descriptor.z, dimension);
      if (descriptor.fill) {
        descriptor.fill((x, y, z, paletteIndex, secondaryPaletteIndex = 0) => {
          addCell(accumulator, x, y, z, paletteIndex, secondaryPaletteIndex);
        });
      }
      const key = chunkKeyString(descriptor.x, descriptor.z);
      const hasBlockEntities = options.blockEntities?.has(key) ?? false;
      if (options.skipEmptyChunks && accumulator.layers.size === 0 && !hasBlockEntities) continue;
      processChunkColumn(state, accumulator);
    }
    return finishColumnWriteState(state);
  } finally {
    db.close();
  }
}

export async function verifyWrittenCells(options: {
  world: string;
  dimension?: number;
  palette: readonly BedrockPaletteState[];
  cells: CellSource;
}): Promise<DirectAnalysis> {
  const dimension = options.dimension ?? 0;
  const db = LevelDb.open(join(options.world, 'db'), { readOnly: true });
  try {
    const accumulators = new Map<string, AccChunk>();
    visitCells(options.cells, (x, y, z, paletteIndex, secondaryPaletteIndex) => {
      const cx = Math.floor(x / 16);
      const cz = Math.floor(z / 16);
      const key = chunkKeyString(cx, cz);
      let acc = accumulators.get(key);
      if (!acc) {
        acc = createAccumulator(cx, cz, dimension);
        accumulators.set(key, acc);
      }
      addCell(acc, x, y, z, paletteIndex, secondaryPaletteIndex);
    });
    const stats = new AnalysisAccumulator();
    const columns = [...accumulators.values()].sort(
      (left, right) => left.pos.x - right.pos.x || left.pos.z - right.pos.z,
    );
    for (const accumulator of columns) {
      const records = readChunkRecords(db, accumulator.pos);
      const cache = new Map<number, ParsedBlockStorage[] | undefined>();
      compareAccumulatorAgainst(records, accumulator, options.palette, stats, true, cache, false);
    }
    return stats.finish();
  } finally {
    db.close();
  }
}

export async function verifyColumnStreamInWorld(options: {
  world: string;
  dimension?: number;
  palette: readonly BedrockPaletteState[];
  columns: readonly StreamingColumn[];
}): Promise<DirectAnalysis> {
  const dimension = options.dimension ?? 0;
  const db = LevelDb.open(join(options.world, 'db'), { readOnly: true });
  try {
    const stats = new AnalysisAccumulator();
    const columns = [...options.columns].sort((left, right) => left.x - right.x || left.z - right.z);
    for (const column of columns) {
      const accumulator = createAccumulator(column.x, column.z, dimension);
      column.fill((x, y, z, paletteIndex, secondaryPaletteIndex = 0) => {
        addCell(accumulator, x, y, z, paletteIndex, secondaryPaletteIndex);
      });
      if (accumulator.layers.size === 0) continue;
      const records = readChunkRecords(db, accumulator.pos);
      const cache = new Map<number, ParsedBlockStorage[] | undefined>();
      compareAccumulatorAgainst(records, accumulator, options.palette, stats, true, cache, false);
    }
    return stats.finish();
  } finally {
    db.close();
  }
}

export async function analyzeColumnStreamInWorld(options: {
  world: string;
  dimension?: number;
  palette: readonly BedrockPaletteState[];
  columns: readonly StreamingColumn[];
}): Promise<DirectAnalysis> {
  const dimension = options.dimension ?? 0;
  const db = LevelDb.open(join(options.world, 'db'), { readOnly: true });
  try {
    const stats = new AnalysisAccumulator();
    const columns = [...options.columns].sort((left, right) => left.x - right.x || left.z - right.z);
    for (const column of columns) {
      const accumulator = createAccumulator(column.x, column.z, dimension);
      column.fill((x, y, z, paletteIndex, secondaryPaletteIndex = 0) => {
        addCell(accumulator, x, y, z, paletteIndex, secondaryPaletteIndex);
      });
      if (accumulator.layers.size === 0) continue;
      const records = readChunkRecords(db, accumulator.pos);
      const cache = new Map<number, ParsedBlockStorage[] | undefined>();
      compareAccumulatorAgainst(records, accumulator, options.palette, stats, false, cache, false);
    }
    return stats.finish();
  } finally {
    db.close();
  }
}

export async function analyzeCellsInWorld(options: {
  world: string;
  dimension?: number;
  palette: readonly BedrockPaletteState[];
  cells: Iterable<{ x: number; y: number; z: number; paletteIndex: number }>;
}): Promise<DirectAnalysis> {
  const dimension = options.dimension ?? 0;
  const db = LevelDb.open(join(options.world, 'db'), { readOnly: true });
  try {
    const stats = new AnalysisAccumulator();
    const chunks = new Map<string, { records: ChunkRecords; cache: Map<number, ParsedBlockStorage[] | undefined> }>();
    for (const cell of options.cells) {
      const cx = Math.floor(cell.x / 16);
      const cz = Math.floor(cell.z / 16);
      const key = chunkKeyString(cx, cz);
      let entry = chunks.get(key);
      if (!entry) {
        const records = readChunkRecords(db, { x: cx, z: cz, dimension });
        entry = { records, cache: new Map() };
        chunks.set(key, entry);
      }
      const expected = options.palette[cell.paletteIndex];
      if (!expected) throw new LevelDbError(`invalid palette index ${cell.paletteIndex}`, 'invalid-argument');
      const subY = Math.floor(cell.y / 16);
      const localX = ((cell.x % 16) + 16) % 16;
      const localY = ((cell.y % 16) + 16) % 16;
      const localZ = ((cell.z % 16) + 16) % 16;
      const storages = getExistingStorages(entry.records, entry.cache, subY);
      const storageIndex = localX * 256 + localZ * 16 + localY;
      const current = actualState(entry.records, storages, storageIndex);
      stats.add(classify(current, expected, false), cell.x, cell.y, cell.z, expected.name);
    }
    return stats.finish();
  } finally {
    db.close();
  }
}

export async function checkExpectedInWorld(
  world: string,
  dimension: number,
  expectedStructure: Structure,
  region: Box,
): Promise<void> {
  type ChunkCheck = {
    records: ChunkRecords;
    subchunks: Map<number, ParsedBlockStorage[] | undefined>;
    entities?: Set<string>;
  };
  const chunkCache = new Map<string, ChunkCheck>();
  const MAX_CACHED_CHUNKS = 8;
  const db = LevelDb.open(join(world, 'db'), { readOnly: true });
  const load = (cx: number, cz: number): ChunkCheck => {
    const key = chunkKeyString(cx, cz);
    const cached = chunkCache.get(key);
    if (cached) {
      chunkCache.delete(key);
      chunkCache.set(key, cached);
      return cached;
    }
    const records = readChunkRecords(db, { x: cx, z: cz, dimension });
    if (records.byTag.has(ChunkTag.LegacyTerrain))
      throw new Error('deployment requires modern paletted chunks');
    const entities = new Set<string>();
    const blockEntityRecord = records.byTag.get(ChunkTag.BlockEntity);
    if (blockEntityRecord) {
      for (const root of parseConsecutiveNbtRoots(blockEntityRecord.value, 'BlockEntity record')) {
        if (root.tag.type !== 'compound') throw new Error('block entity has no position');
        const xTag = root.tag.value.x;
        const yTag = root.tag.value.y;
        const zTag = root.tag.value.z;
        if (xTag?.type !== 'int' || yTag?.type !== 'int' || zTag?.type !== 'int')
          throw new Error('block entity has no position');
        entities.add(`${xTag.value},${yTag.value},${zTag.value}`);
      }
    }
    const entry: ChunkCheck = { records, subchunks: new Map(), entities };
    chunkCache.set(key, entry);
    if (chunkCache.size > MAX_CACHED_CHUNKS) {
      const oldest = chunkCache.keys().next().value as string | undefined;
      if (oldest !== undefined) chunkCache.delete(oldest);
    }
    return entry;
  };
  try {
    const converted = new Map<number, BedrockPaletteState>();
    expectedStructure.forEach((worldX, worldY, worldZ, id) => {
      let expected = converted.get(id);
      if (!expected) {
        expected = paletteStateToDirectState(expectedStructure.palette[id]!);
        converted.set(id, expected);
      }
      const cx = Math.floor(worldX / 16);
      const cz = Math.floor(worldZ / 16);
      const entry = load(cx, cz);
      if (entry.entities?.has(`${worldX},${worldY},${worldZ}`))
        throw new Error(`deployment would replace a block entity at ${worldX},${worldY},${worldZ}`);
      const subY = Math.floor(worldY / 16);
      let parsed: ParsedBlockStorage[] | undefined;
      if (entry.subchunks.has(subY)) parsed = entry.subchunks.get(subY);
      else {
        const record = entry.records.subchunks.get(subY);
        if (record) {
          const sub = parseSubchunk(record.value, { keepRawNbt: false });
          if (sub.kind !== 'paletted')
            throw new Error('deployment requires modern paletted subchunks');
          if (sub.storages.length > 2)
            throw new Error('cannot merge a subchunk with more than two layers');
          parsed = sub.storages;
        }
        entry.subchunks.set(subY, parsed);
      }
      const localX = ((worldX % 16) + 16) % 16;
      const localY = ((worldY % 16) + 16) % 16;
      const localZ = ((worldZ % 16) + 16) % 16;
      const storageIndex = localX * 256 + localZ * 16 + localY;
      if (parsed && parsed.length > 1) {
        for (const secondary of parsed.slice(1)) {
          const secondaryIndex = secondary.indices[storageIndex];
          const state = secondaryIndex === undefined ? undefined : secondary.palette[secondaryIndex];
          if (state && state.name !== 'minecraft:air')
            throw new Error(
              `deployment would replace a secondary block at ${worldX},${worldY},${worldZ}`,
            );
        }
      }
      const actual = parsed && parsed.length > 0 ? actualState(entry.records, parsed, storageIndex) : undefined;
      const matches = actual
        ? actual.name === expected.name && paletteStatesMatch(actual, expected)
        : expected.name === 'minecraft:air';
      if (!matches)
        throw new Error(`world changed after deployment planning at ${worldX},${worldY},${worldZ}`);
    }, region);
  } finally {
    db.close();
  }
}
