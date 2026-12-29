import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LevelDb, LevelDbError } from '@bewright/leveldb';
import { assertBox, Structure, type Box, type Vec3 } from '@bewright/core';
import { encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import {
  DEFAULT_BLOCK_VERSION,
  stateFromPaletteState,
  type BedrockPaletteState,
  type ChunkPosKey,
} from './common.js';
import { chunkHasLegacyTerrain, readChunkRecords } from './chunk.js';
import { parseSubchunk, type ParsedBlockStorage } from './subchunk.js';
import { validateWorldDirectory } from './world.js';

/** Keep allocations bounded even for full-height regions. */
export function readbackTiles(regions: readonly Box[]): Box[] {
  const tiles = new Map<string, Box>();
  const width = 64;
  for (const region of regions) {
    assertBox(region);
    const { min, max } = region;
    for (let x = min[0]; x < max[0]; x += width)
      for (let y = min[1]; y < max[1]; y += width)
        for (let z = min[2]; z < max[2]; z += width) {
          const tile: Box = {
            min: [x, y, z],
            max: [Math.min(max[0], x + width), Math.min(max[1], y + width), Math.min(max[2], z + width)],
          };
          tiles.set([...tile.min, ...tile.max].join(','), tile);
        }
  }
  return [...tiles.values()];
}

function chunkRange(region: Box, dimension: number): ChunkPosKey[] {
  const result: ChunkPosKey[] = [];
  const minCx = Math.floor(region.min[0] / 16);
  const maxCx = Math.floor((region.max[0] - 1) / 16);
  const minCz = Math.floor(region.min[2] / 16);
  const maxCz = Math.floor((region.max[2] - 1) / 16);
  for (let cx = minCx; cx <= maxCx; cx++)
    for (let cz = minCz; cz <= maxCz; cz++) result.push({ x: cx, z: cz, dimension });
  return result;
}

function subchunkRange(region: Box): [number, number] {
  return [Math.floor(region.min[1] / 16), Math.floor((region.max[1] - 1) / 16)];
}

function palettedStorageOrThrow(
  recordValue: Buffer | undefined,
  pos: ChunkPosKey,
  subY: number,
  recordsHasLegacy: boolean,
): ParsedBlockStorage | undefined {
  if (!recordValue) {
    if (recordsHasLegacy) {
      // A legacy terrain column may still hold blocks below y=128 even without
      // a modern subchunk record; refuse instead of silently returning air.
      if (subY >= 0 && subY <= 7)
        throw new LevelDbError(
          `unsupported legacy terrain chunk ${pos.x},${pos.z} at subchunk ${subY}`,
          'unsupported',
        );
    }
    return undefined;
  }
  const parsed = parseSubchunk(recordValue, { keepRawNbt: false });
  if (parsed.kind !== 'paletted')
    throw new LevelDbError(
      `unsupported subchunk format ${parsed.kind} at chunk ${pos.x},${pos.z} subchunk ${subY}`,
      'unsupported',
    );
  if (parsed.storages.length === 0) return undefined;
  return parsed.storages[0];
}

function readRegionIntoStructure(
  db: LevelDb,
  structure: Structure,
  region: Box,
  dimension: number,
) {
  const [minSub, maxSub] = subchunkRange(region);
  for (const pos of chunkRange(region, dimension)) {
    const records = readChunkRecords(db, pos);
    const legacy = chunkHasLegacyTerrain(records);
    const chunkMinX = pos.x * 16;
    const chunkMinZ = pos.z * 16;
    const xStart = Math.max(region.min[0], chunkMinX);
    const xEnd = Math.min(region.max[0], chunkMinX + 16);
    const zStart = Math.max(region.min[2], chunkMinZ);
    const zEnd = Math.min(region.max[2], chunkMinZ + 16);
    for (let subY = minSub; subY <= maxSub; subY++) {
      const record = records.subchunks.get(subY);
      const storage = palettedStorageOrThrow(record?.value, pos, subY, legacy);
      if (!storage) continue;
      const yStart = Math.max(region.min[1], subY * 16);
      const yEnd = Math.min(region.max[1], subY * 16 + 16);
      const stateIds: (number | undefined)[] = storage.palette.map((entry) => {
        if (entry.name === 'minecraft:air') return 0;
        return structure.intern(stateFromPaletteState(entry));
      });
      if (storage.bits === 0 && stateIds[0] === 0) continue;
      for (let x = xStart; x < xEnd; x++) {
        const localX = x - chunkMinX;
        const baseX = localX * 256;
        for (let z = zStart; z < zEnd; z++) {
          const baseXZ = baseX + (z - chunkMinZ) * 16;
          for (let y = yStart; y < yEnd; y++) {
            const paletteIndex = storage.indices[baseXZ + (y - subY * 16)];
            if (paletteIndex === undefined) continue;
            const id = stateIds[paletteIndex];
            if (id === undefined)
              throw new LevelDbError(
                `corrupt world: palette index ${paletteIndex} out of range at chunk ${pos.x},${pos.z}`,
                'corrupt',
              );
            if (id) structure.setId(x, y, z, id);
          }
        }
      }
    }
  }
}

/** Read primary blocks from a Bedrock world. World air stays implicit. */
export async function readWorldBlocks(world: string, regions: readonly Box[], dimension = 0) {
  if (!Number.isInteger(dimension) || ![0, 1, 2].includes(dimension))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  const blocks = new Structure(false);
  if (regions.length === 0) return blocks;
  const path = await validateWorldDirectory(world);
  const db = LevelDb.open(join(path, 'db'), { readOnly: true });
  try {
    for (const region of regions) {
      assertBox(region);
      readRegionIntoStructure(db, blocks, region, dimension);
    }
  } finally {
    db.close();
  }
  return blocks;
}

type RawRegionData = {
  min: Vec3;
  size: Vec3;
  palette: BedrockPaletteState[];
  primary: Int32Array;
};

function readRegionRaw(db: LevelDb, region: Box, dimension: number): RawRegionData {
  const size: Vec3 = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const volume = size[0] * size[1] * size[2];
  if (size.some((edge) => edge <= 0) || volume > 2_000_000)
    throw new Error('readback tile exceeds two million cells');
  const palette: BedrockPaletteState[] = [
    { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION },
  ];
  const paletteMap = new Map<string, number>([
    [JSON.stringify(['minecraft:air', []]), 0],
  ]);
  const primary = new Int32Array(volume);
  const [minSub, maxSub] = subchunkRange(region);
  for (const pos of chunkRange(region, dimension)) {
    const records = readChunkRecords(db, pos);
    const legacy = chunkHasLegacyTerrain(records);
    const chunkMinX = pos.x * 16;
    const chunkMinZ = pos.z * 16;
    const xStart = Math.max(region.min[0], chunkMinX);
    const xEnd = Math.min(region.max[0], chunkMinX + 16);
    const zStart = Math.max(region.min[2], chunkMinZ);
    const zEnd = Math.min(region.max[2], chunkMinZ + 16);
    for (let subY = minSub; subY <= maxSub; subY++) {
      const record = records.subchunks.get(subY);
      const storage = palettedStorageOrThrow(record?.value, pos, subY, legacy);
      if (!storage) continue;
      const yStart = Math.max(region.min[1], subY * 16);
      const yEnd = Math.min(region.max[1], subY * 16 + 16);
      const mapped = storage.palette.map((entry) => {
        if (entry.name === 'minecraft:air') return 0;
        const key = JSON.stringify([
          entry.name,
          Object.keys(entry.states)
            .sort()
            .map((name) => [name, entry.states[name]!.type, JSON.stringify(entry.states[name])]),
          entry.version ?? null,
        ]);
        let id = paletteMap.get(key);
        if (id === undefined) {
          id = palette.length;
          palette.push(entry);
          paletteMap.set(key, id);
        }
        return id;
      });
      if (storage.bits === 0 && mapped[0] === 0) continue;
      for (let x = xStart; x < xEnd; x++) {
        const localX = x - chunkMinX;
        const outX = x - region.min[0];
        for (let z = zStart; z < zEnd; z++) {
          const localZ = z - chunkMinZ;
          const outZ = z - region.min[2];
          for (let y = yStart; y < yEnd; y++) {
            const localY = y - subY * 16;
            const paletteIndex = storage.indices[localX * 256 + localZ * 16 + localY];
            if (paletteIndex === undefined) continue;
            const paletteId = mapped[paletteIndex];
            if (paletteId === undefined)
              throw new LevelDbError(
                `corrupt world: palette index ${paletteIndex} out of range at chunk ${pos.x},${pos.z}`,
                'corrupt',
              );
            if (paletteId !== 0)
              primary[(outX * size[1] + (y - region.min[1])) * size[2] + outZ] = paletteId;
          }
        }
      }
    }
  }
  return { min: [...region.min] as Vec3, size, palette, primary };
}

function encodeRawStructure(data: RawRegionData): Buffer {
  const paletteTags: NbtTag[] = data.palette.map((entry) => {
    const states: Record<string, NbtTag> = {};
    for (const key of Object.keys(entry.states).sort()) states[key] = entry.states[key]!;
    return {
      type: 'compound',
      value: {
        name: { type: 'string', value: entry.name },
        states: { type: 'compound', value: states },
        version: { type: 'int', value: entry.version ?? DEFAULT_BLOCK_VERSION },
      },
    };
  });
  const secondary = new Int32Array(data.primary.length).fill(-1);
  const root: NbtTag = {
    type: 'compound',
    value: {
      format_version: { type: 'int', value: 1 },
      size: {
        type: 'list',
        elementType: 'int',
        value: data.size.map((value) => ({ type: 'int', value })),
      },
      structure_world_origin: {
        type: 'list',
        elementType: 'int',
        value: data.min.map((value) => ({ type: 'int', value })),
      },
      structure: {
        type: 'compound',
        value: {
          block_indices: {
            type: 'list',
            elementType: 'intArray',
            value: [
              { type: 'intArray', value: data.primary },
              { type: 'intArray', value: secondary },
            ],
          },
          entities: { type: 'list', elementType: 'end', value: [] },
          palette: {
            type: 'compound',
            value: {
              default: {
                type: 'compound',
                value: {
                  block_palette: { type: 'list', elementType: 'compound', value: paletteTags },
                  block_position_data: { type: 'compound', value: {} },
                },
              },
            },
          },
        },
      },
    },
  };
  return encodeNbtLittle(root);
}

export async function exportWorldTiles(world: string, output: string, tiles: readonly Box[]) {
  const path = await validateWorldDirectory(world);
  const db = LevelDb.open(join(path, 'db'), { readOnly: true });
  try {
    await mkdir(output, { recursive: true });
    for (let index = 0; index < tiles.length; index++) {
      const tile = tiles[index]!;
      assertBox(tile);
      const size: Vec3 = [
        tile.max[0] - tile.min[0],
        tile.max[1] - tile.min[1],
        tile.max[2] - tile.min[2],
      ];
      if (size.some((edge) => edge < 1 || edge > 512))
        throw new Error('readback tile edge must be 1–512');
      if (size[0] * size[1] * size[2] > 2_000_000)
        throw new Error('readback tile exceeds two million cells');
      const data = readRegionRaw(db, tile, 0);
      await writeFile(join(output, `${index}.mcstructure`), encodeRawStructure(data));
    }
  } finally {
    db.close();
  }
  return tiles.map((bounds, index) => ({ bounds, file: `${index}.mcstructure` }));
}
