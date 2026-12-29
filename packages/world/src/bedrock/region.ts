import { join } from 'node:path';
import { LevelDb } from '@bewright/leveldb';
import { assertBox, type Box, type Vec3 } from '@bewright/core';
import {
  ChunkTag,
  chunkTagName,
  type ChunkPosKey,
} from './common.js';
import { readChunkRecords } from './chunk.js';
import { parseSubchunk } from './subchunk.js';
import {
  blockEntityRootSummary,
  entityRootSummary,
  parseConsecutiveNbtRoots,
} from './block-entities.js';
import { validateWorldDirectory } from './world.js';

export type RegionEntityMarker = {
  identifier: string | null;
  position: [number, number, number];
  uniqueId: number | null;
};

export type RegionBlockEntityMarker = {
  id: string | null;
  position: [number, number, number];
  customName: string | null;
};

export type RegionSecondaryLayerMarker = {
  chunk: [number, number];
  subchunkY: number;
  layer: number;
  count: number;
  positions: [number, number, number][];
  truncated: boolean;
};

export type RegionUnsupportedMarker =
  | { kind: 'unsupported-subchunk-format'; chunk: [number, number]; subchunkY: number; format: string }
  | { kind: 'legacy-terrain'; chunk: [number, number] }
  | { kind: 'entity-without-position'; chunk: [number, number]; identifier: string | null }
  | { kind: 'block-entity-without-position'; chunk: [number, number]; id: string | null }
  | { kind: 'unparsed-record'; chunk: [number, number]; tag: string; bytes: number };

export type RegionChunkSummary = {
  x: number;
  z: number;
  present: boolean;
  records: Record<string, number>;
};

export type RegionInspection = {
  ok: true;
  dimension: number;
  min: Vec3;
  max: Vec3;
  size: Vec3;
  chunks: RegionChunkSummary[];
  recordCounts: Record<string, number>;
  entities: RegionEntityMarker[];
  blockEntities: RegionBlockEntityMarker[];
  pendingTicks: { chunk: [number, number]; count: number }[];
  hardcodedSpawnAreas: { chunk: [number, number]; count: number }[];
  secondaryLayers: RegionSecondaryLayerMarker[];
  unsupported: RegionUnsupportedMarker[];
};

const ROUTINE_RAW_TAGS = new Set<number>([
  ChunkTag.Version,
  ChunkTag.VersionOld,
  ChunkTag.LegacyVersion,
  ChunkTag.FinalizedState,
  ChunkTag.Data3D,
  ChunkTag.Data2D,
  ChunkTag.Data2DLegacy,
  ChunkTag.BiomeState,
  ChunkTag.ConversionData,
  ChunkTag.Checksums,
  ChunkTag.GenerationSeed,
  ChunkTag.MetaDataHash,
  ChunkTag.ActorDigestVersion,
  ChunkTag.GeneratedPreCavesAndCliffsBlending,
  ChunkTag.BlendingBiomeHeight,
  ChunkTag.BlendingData,
]);

function sortedRecord(counts: Map<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of [...counts.keys()].sort()) result[key] = counts.get(key)!;
  return result;
}

function inRegionI64(position: readonly number[], min: readonly number[], max: readonly number[]) {
  return position.every((value, axis) => value >= min[axis]! && value < max[axis]!);
}

function inRegionF64(position: readonly number[], min: readonly number[], max: readonly number[]) {
  return position.every((value, axis) => value >= min[axis]! && value < max[axis]!);
}

function parseHardcodedSpawnAreas(value: Buffer): number | undefined {
  if (value.length < 4) return undefined;
  const count = value.readInt32LE(0);
  if (count < 0 || value.length !== 4 + count * 25) return undefined;
  return count;
}

function parsePendingTicks(value: Buffer): number | undefined {
  try {
    return parseConsecutiveNbtRoots(value, 'PendingTicks record').length;
  } catch {
    return undefined;
  }
}

export async function inspectWorldRegionMetadata(
  world: string,
  region: Box,
  dimension = 0,
): Promise<RegionInspection> {
  assertBox(region);
  if (!Number.isInteger(dimension) || ![0, 1, 2].includes(dimension))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  const size: Vec3 = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  if (size.some((edge) => edge <= 0))
    throw new Error('inspection size must be positive');
  const volume = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(volume) || volume > 2_000_000)
    throw new Error('inspection region exceeds two million cells');
  const path = await validateWorldDirectory(world);
  const min64 = [region.min[0], region.min[1], region.min[2]] as [number, number, number];
  const max64: [number, number, number] = [region.max[0], region.max[1], region.max[2]];
  if (max64.some((value) => value < -2147483648 || value > 2147483647))
    throw new Error('inspection max exceeds 32-bit world coordinates');
  const minCx = Math.floor(min64[0] / 16);
  const maxCx = Math.floor((max64[0] - 1) / 16);
  const minCz = Math.floor(min64[2] / 16);
  const maxCz = Math.floor((max64[2] - 1) / 16);
  const db = LevelDb.open(join(path, 'db'), { readOnly: true });
  const chunks: RegionChunkSummary[] = [];
  const recordCounts = new Map<string, number>();
  const entities: RegionEntityMarker[] = [];
  const blockEntities: RegionBlockEntityMarker[] = [];
  const pendingTicks: { chunk: [number, number]; count: number }[] = [];
  const hardcodedSpawnAreas: { chunk: [number, number]; count: number }[] = [];
  const secondaryLayers: RegionSecondaryLayerMarker[] = [];
  const unsupported: RegionUnsupportedMarker[] = [];
  try {
    for (let cx = minCx; cx <= maxCx; cx++)
      for (let cz = minCz; cz <= maxCz; cz++) {
        const pos: ChunkPosKey = { x: cx, z: cz, dimension };
        const records = readChunkRecords(db, pos);
        const present = records.records.length > 0;
        const chunkCounts = new Map<string, number>();
        for (const record of records.records) {
          const tagName = chunkTagName(record.tag);
          chunkCounts.set(tagName, (chunkCounts.get(tagName) ?? 0) + 1);
          recordCounts.set(tagName, (recordCounts.get(tagName) ?? 0) + 1);
          if (record.tag === ChunkTag.SubChunkPrefix && record.subchunkY !== undefined) {
            const parsed = parseSubchunk(record.value);
            if (parsed.kind !== 'paletted') {
              unsupported.push({
                kind: 'unsupported-subchunk-format',
                chunk: [cx, cz],
                subchunkY: record.subchunkY,
                format: parsed.kind === 'legacy-subchunk' ? 'legacy-subchunk' : 'raw',
              });
              continue;
            }
            const yBase = record.subchunkY * 16;
            const yStart = Math.max(yBase, min64[1]);
            const yEnd = Math.min(yBase + 16, max64[1]);
            if (yStart >= yEnd) continue;
            const xStart = Math.max(cx * 16, min64[0]);
            const xEnd = Math.min(cx * 16 + 16, max64[0]);
            const zStart = Math.max(cz * 16, min64[2]);
            const zEnd = Math.min(cz * 16 + 16, max64[2]);
            for (let layerIndex = 1; layerIndex < parsed.storages.length; layerIndex++) {
              const storage = parsed.storages[layerIndex]!;
              if (storage.palette.every((state) => state.name === 'minecraft:air')) continue;
              let count = 0;
              const positions: [number, number, number][] = [];
              let truncated = false;
              for (let x = xStart; x < xEnd; x++)
                for (let y = yStart; y < yEnd; y++)
                  for (let z = zStart; z < zEnd; z++) {
                    const lx = ((x % 16) + 16) % 16;
                    const ly = ((y % 16) + 16) % 16;
                    const lz = ((z % 16) + 16) % 16;
                    const paletteIndex = storage.indices[lx * 256 + lz * 16 + ly];
                    const state = paletteIndex === undefined ? undefined : storage.palette[paletteIndex];
                    if (!state || state.name === 'minecraft:air') continue;
                    count++;
                    if (positions.length < 128) positions.push([x, y, z]);
                    else truncated = true;
                  }
              if (count > 0)
                secondaryLayers.push({
                  chunk: [cx, cz],
                  subchunkY: record.subchunkY,
                  layer: layerIndex,
                  count,
                  positions,
                  truncated,
                });
            }
          } else if (record.tag === ChunkTag.LegacyTerrain) {
            if (record.value.length === 83_200) unsupported.push({ kind: 'legacy-terrain', chunk: [cx, cz] });
            else
              unsupported.push({
                kind: 'unparsed-record',
                chunk: [cx, cz],
                tag: 'LegacyTerrain',
                bytes: record.value.length,
              });
          } else if (record.tag === ChunkTag.Entity) {
            let roots;
            try {
              roots = parseConsecutiveNbtRoots(record.value, 'Entity record');
            } catch {
              unsupported.push({
                kind: 'unparsed-record',
                chunk: [cx, cz],
                tag: 'Entity',
                bytes: record.value.length,
              });
              continue;
            }
            for (const root of roots) {
              const summary = entityRootSummary(root.tag);
              if (summary.position) {
                if (inRegionF64(summary.position, min64, max64))
                  entities.push({
                    identifier: summary.identifier,
                    position: summary.position,
                    uniqueId: summary.uniqueId === null ? null : Number(summary.uniqueId),
                  });
              } else {
                unsupported.push({
                  kind: 'entity-without-position',
                  chunk: [cx, cz],
                  identifier: summary.identifier,
                });
              }
            }
          } else if (record.tag === ChunkTag.BlockEntity) {
            let roots;
            try {
              roots = parseConsecutiveNbtRoots(record.value, 'BlockEntity record');
            } catch {
              unsupported.push({
                kind: 'unparsed-record',
                chunk: [cx, cz],
                tag: 'BlockEntity',
                bytes: record.value.length,
              });
              continue;
            }
            for (const root of roots) {
              const summary = blockEntityRootSummary(root.tag);
              if (summary.position) {
                if (inRegionI64(summary.position, min64, max64))
                  blockEntities.push({
                    id: summary.id,
                    position: summary.position,
                    customName: summary.customName,
                  });
              } else {
                unsupported.push({
                  kind: 'block-entity-without-position',
                  chunk: [cx, cz],
                  id: summary.id,
                });
              }
            }
          } else if (record.tag === ChunkTag.PendingTicks) {
            const count = parsePendingTicks(record.value);
            if (count === undefined)
              unsupported.push({
                kind: 'unparsed-record',
                chunk: [cx, cz],
                tag: 'PendingTicks',
                bytes: record.value.length,
              });
            else if (count > 0) pendingTicks.push({ chunk: [cx, cz], count });
          } else if (record.tag === ChunkTag.HardcodedSpawners) {
            const count = parseHardcodedSpawnAreas(record.value);
            if (count === undefined)
              unsupported.push({
                kind: 'unparsed-record',
                chunk: [cx, cz],
                tag: 'HardcodedSpawners',
                bytes: record.value.length,
              });
            else if (count > 0) hardcodedSpawnAreas.push({ chunk: [cx, cz], count });
          } else if (!ROUTINE_RAW_TAGS.has(record.tag)) {
            unsupported.push({
              kind: 'unparsed-record',
              chunk: [cx, cz],
              tag: tagName,
              bytes: record.value.length,
            });
          }
        }
        chunks.push({
          x: cx,
          z: cz,
          present,
          records: sortedRecord(chunkCounts),
        });
      }
  } finally {
    db.close();
  }
  return {
    ok: true,
    dimension,
    min: min64,
    max: max64,
    size,
    chunks,
    recordCounts: sortedRecord(recordCounts),
    entities,
    blockEntities,
    pendingTicks,
    hardcodedSpawnAreas,
    secondaryLayers,
    unsupported,
  };
}
