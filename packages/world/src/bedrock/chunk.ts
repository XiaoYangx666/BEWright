import { LevelDbError, type LevelDb } from '@bewright/leveldb';
import {
  ChunkTag,
  blockStorageIndex,
  chunkKeyPrefix,
  decodeChunkKey,
  paletteStatesMatch,
  stateFromPaletteState,
  type BedrockPaletteState,
  type ChunkPosKey,
} from './common.js';
import { parseSubchunk, subchunkBlockAt, type ParsedBlockStorage, type ParsedSubchunk } from './subchunk.js';
import type { State } from '@bewright/core';

export type RawChunkRecord = {
  tag: number;
  subchunkY?: number;
  key: Buffer;
  value: Buffer;
};

export type ChunkRecords = {
  pos: ChunkPosKey;
  records: RawChunkRecord[];
  byTag: Map<number, RawChunkRecord>;
  subchunks: Map<number, RawChunkRecord>;
};

export function readChunkRecords(db: LevelDb, pos: ChunkPosKey): ChunkRecords {
  const records: RawChunkRecord[] = [];
  const byTag = new Map<number, RawChunkRecord>();
  const subchunks = new Map<number, RawChunkRecord>();
  db.scanPrefix(chunkKeyPrefix(pos), (key, value) => {
    const decoded = decodeChunkKey(key);
    if (!decoded || decoded.x !== pos.x || decoded.z !== pos.z || decoded.dimension !== pos.dimension) return;
    const record: RawChunkRecord = {
      tag: decoded.tag,
      subchunkY: decoded.subchunkY,
      key: Buffer.from(key),
      value,
    };
    records.push(record);
    if (record.tag === ChunkTag.SubChunkPrefix && record.subchunkY !== undefined)
      subchunks.set(record.subchunkY, record);
    else if (!byTag.has(record.tag)) byTag.set(record.tag, record);
  });
  return { pos, records, byTag, subchunks };
}

export function chunkVersion(records: ChunkRecords): number | undefined {
  const record = records.byTag.get(ChunkTag.Version);
  return record && record.value.length > 0 ? record.value[0] : undefined;
}

export function chunkHasLegacyTerrain(records: ChunkRecords): boolean {
  return records.byTag.has(ChunkTag.LegacyTerrain);
}

export function parseChunkSubchunkRecord(record: RawChunkRecord): ParsedSubchunk {
  return parseSubchunk(record.value);
}

export function requirePalettedSubchunk(
  records: ChunkRecords,
  subchunkY: number,
  context = 'subchunk',
): ParsedBlockStorage[] | undefined {
  const record = records.subchunks.get(subchunkY);
  if (!record) return undefined;
  const parsed = parseSubchunk(record.value);
  if (parsed.kind !== 'paletted')
    throw new LevelDbError(
      `unsupported ${context} format at chunk ${records.pos.x},${records.pos.z} subchunk ${subchunkY} (${parsed.kind})`,
      'unsupported',
    );
  return parsed.storages;
}

export function visiblePrimaryState(
  records: ChunkRecords,
  localX: number,
  worldY: number,
  localZ: number,
): BedrockPaletteState | undefined {
  const subchunkY = Math.floor(worldY / 16);
  const storages = requirePalettedSubchunk(records, subchunkY, 'subchunk');
  if (!storages || storages.length === 0) {
    if (chunkHasLegacyTerrain(records) && worldY >= 0 && worldY <= 127)
      throw new LevelDbError(
        `unsupported legacy terrain chunk ${records.pos.x},${records.pos.z} at y=${worldY}`,
        'unsupported',
      );
    return undefined;
  }
  const storage = storages[0]!;
  return subchunkBlockAt(storage, localX, worldY - subchunkY * 16, localZ);
}

export function comparePaletteState(actual: BedrockPaletteState | undefined, expected: BedrockPaletteState): boolean {
  if (!actual) return expected.name === 'minecraft:air';
  return actual.name === expected.name && paletteStatesMatch(actual, expected);
}

export function stateFromBedrockPalette(entry: BedrockPaletteState): State {
  return stateFromPaletteState(entry);
}

export function blockIsAir(entry: BedrockPaletteState | undefined): boolean {
  return !entry || entry.name === 'minecraft:air';
}

export function storageIndexForLocal(localX: number, localY: number, localZ: number): number {
  return blockStorageIndex(localX, localY, localZ);
}
