import { cp, mkdir, readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { TARGET } from '@bewright/blocks/target';
import { validateBlockState } from '@bewright/blocks/registry';
import { assertBox, type Box, Structure, type Vec3 } from '@bewright/core';
import type { NbtTag } from '@bewright/structure/nbt';
import { DEFAULT_BLOCK_VERSION, canonicalPaletteStateNbt, type BedrockPaletteState } from './common.js';
import {
  countMcstructureCellValues,
  parseRawMcstructure,
  type RawStructure,
} from './raw-structure.js';
import {
  directStructureStream,
  encodeDirectStructure,
  paletteStateToDirectState,
  type DirectStructureStream,
} from './direct-format.js';
import {
  analyzeColumnStreamInWorld,
  checkExpectedFileInWorld,
  verifyColumnStreamInWorld,
  verifyWrittenCells,
  writeCellsToWorld,
  writeColumnStreamToWorld,
  WriteCellList,
  type BlockEntityAddition,
  type DirectAnalysis,
  type DirectAnalysisSample,
  type StreamingColumn,
} from './write.js';
import {
  placedWorldBox,
  placeStructureOffset,
  rotateChunkDelta,
  transformBedrockPaletteState,
  type PlacementTransform,
  type StructureRotation,
} from './transform.js';
import { preparePlainV1Structure } from './plain-structure.js';

export { directStructureStream, encodeDirectStructure };
export type { DirectStructureStream };
export type { DirectAnalysis, DirectAnalysisSample };
export { readPlainV1, preparePlainV1Structure } from './plain-structure.js';

export type WorldPlacement = {
  world: string;
  structure: string;
  position: readonly [number, number, number];
  dimension?: number;
  rotation?: StructureRotation;
  mirrorX?: boolean;
  mirrorZ?: boolean;
  backup?: boolean;
  /** Where the pre-write copy goes; defaults to the world's parent directory. */
  backupDir?: string;
  /** Retained for API compatibility; writes are always in-process now. */
  binary?: string;
};

export type DirectWorldPlacement = Omit<WorldPlacement, 'structure'> & {
  skipEmptyChunks?: boolean;
  reportOverwrites?: boolean;
  verify?: boolean;
  expectedFile?: string;
  backupDestination?: string;
};

export type WorldPlacementResult = {
  backupPath?: string;
  touchedChunks: number;
  placedBlocks: number;
  regionCells: number;
  initializedChunks: number;
  chunkVersion: number;
  overwrites?: DirectAnalysis;
  verification?: DirectAnalysis;
};

export function defaultWorldWriterBinary() {
  return 'in-process';
}

async function requireFile(path: string, label: string) {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${label} not found: ${path}`);
}

export async function validateWorldDirectory(path: string) {
  const world = resolve(path);
  const info = await stat(world).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error(`World directory not found: ${world}`);
  await requireFile(join(world, 'level.dat'), 'level.dat');
  await requireFile(join(world, 'db', 'CURRENT'), 'Bedrock LevelDB db/CURRENT');
  return world;
}

function timestamp() {
  return new Date()
    .toISOString()
    .replaceAll(':', '-')
    .replace(/\.\d{3}Z$/, 'Z');
}

export async function nextWorldBackupPath(world: string, directory?: string) {
  const parent = directory ? resolve(directory) : dirname(world);
  await mkdir(parent, { recursive: true });
  return join(parent, `${basename(world)}.blockwright-backup-${timestamp()}-${randomUUID().slice(0, 8)}`);
}

export async function backupWorld(world: string, directory?: string) {
  const target = await nextWorldBackupPath(world, directory);
  await cp(world, target, { recursive: true, force: false, errorOnExist: true });
  return target;
}

function withinPath(root: string, candidate: string) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${'/'}`) && !rel.startsWith(`..${'\\'}`));
}

async function copyWorldBackup(world: string, destination: string) {
  const target = resolve(destination);
  const source = resolve(world);
  if (withinPath(source, target))
    throw new Error(`creating backup ${destination} failed: backup directory is inside the world`);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, force: false, errorOnExist: true });
  return target;
}

export function validateDirectStructure(structure: Structure, region: Box): void {
  assertBox(region);
  const ids = new Set<number>();
  structure.forEach((_x, _y, _z, id) => ids.add(id), region);
  for (const id of ids) {
    const state = structure.palette[id];
    if (!state) throw new Error(`Missing palette state ${id}`);
    validateBlockState(state);
  }
}

function assertAligned(options: Omit<WorldPlacement, 'structure'>) {
  const [x, , z] = options.position;
  if (x % 16 !== 0 || z % 16 !== 0)
    throw new Error('The current bedrock-world placement API requires x and z to be multiples of 16');
}

function placementTransform(options: Pick<DirectWorldPlacement, 'rotation' | 'mirrorX' | 'mirrorZ'>): PlacementTransform {
  return {
    rotation: options.rotation ?? 0,
    mirrorX: Boolean(options.mirrorX),
    mirrorZ: Boolean(options.mirrorZ),
  };
}

function transformActive(transform: PlacementTransform) {
  return transform.rotation !== 0 || transform.mirrorX || transform.mirrorZ;
}

type BuiltPayload = {
  palette: BedrockPaletteState[];
  box: Box;
  volume: number;
  placedBlocks: number;
  cells?: WriteCellList;
  columns?: readonly StreamingColumn[];
};

type SourceChunk = { origin: Vec3; cells: Uint16Array };

function sourceChunkTargetColumns(
  origin: Vec3,
  region: Box,
  size: readonly [number, number, number],
  position: readonly [number, number, number],
  transform: PlacementTransform,
): { x: number; z: number }[] {
  const x0 = Math.max(origin[0], region.min[0]);
  const x1 = Math.min(origin[0] + 16, region.max[0]);
  const z0 = Math.max(origin[2], region.min[2]);
  const z1 = Math.min(origin[2] + 16, region.max[2]);
  if (x0 >= x1 || z0 >= z1) return [];
  const ox0 = x0 - region.min[0];
  const ox1 = x1 - 1 - region.min[0];
  const oz0 = z0 - region.min[2];
  const oz1 = z1 - 1 - region.min[2];
  const mx0 = transform.mirrorX ? size[0] - 1 - ox0 : ox0;
  const mx1 = transform.mirrorX ? size[0] - 1 - ox1 : ox1;
  const mz0 = transform.mirrorZ ? size[2] - 1 - oz0 : oz0;
  const mz1 = transform.mirrorZ ? size[2] - 1 - oz1 : oz1;
  const scx0 = Math.floor(Math.min(mx0, mx1) / 16);
  const scx1 = Math.floor(Math.max(mx0, mx1) / 16);
  const scz0 = Math.floor(Math.min(mz0, mz1) / 16);
  const scz1 = Math.floor(Math.max(mz0, mz1) / 16);
  const originChunkX = Math.floor(position[0] / 16);
  const originChunkZ = Math.floor(position[2] / 16);
  const result: { x: number; z: number }[] = [];
  for (let scx = scx0; scx <= scx1; scx++)
    for (let scz = scz0; scz <= scz1; scz++) {
      const [dx, dz] = rotateChunkDelta(transform.rotation, scx, scz);
      result.push({ x: originChunkX + dx, z: originChunkZ + dz });
    }
  return result;
}

function directPlacementColumns(
  region: Box,
  position: readonly [number, number, number],
  transform: PlacementTransform,
  size: readonly [number, number, number],
  sourceChunks: readonly SourceChunk[],
  idToPalette: ReadonlyMap<number, number>,
): StreamingColumn[] {
  const placement = { origin: position, size, transform };
  const originChunkX = Math.floor(position[0] / 16);
  const originChunkZ = Math.floor(position[2] / 16);
  const identity = !transformActive(transform);
  const groups = new Map<string, { x: number; z: number; chunks: SourceChunk[] }>();
  for (const chunk of sourceChunks) {
    for (const column of sourceChunkTargetColumns(chunk.origin, region, size, position, transform)) {
      const key = `${column.x},${column.z}`;
      let group = groups.get(key);
      if (!group) {
        group = { x: column.x, z: column.z, chunks: [] };
        groups.set(key, group);
      }
      group.chunks.push(chunk);
    }
  }
  return [...groups.values()]
    .sort((left, right) => left.x - right.x || left.z - right.z)
    .map((group) => ({
      x: group.x,
      z: group.z,
      fill: (add) => {
        for (const chunk of group.chunks) {
          const [ox, oy, oz] = chunk.origin;
          const cells = chunk.cells;
          const x0 = Math.max(ox, region.min[0]);
          const x1 = Math.min(ox + 16, region.max[0]);
          const y0 = Math.max(oy, region.min[1]);
          const y1 = Math.min(oy + 16, region.max[1]);
          const z0 = Math.max(oz, region.min[2]);
          const z1 = Math.min(oz + 16, region.max[2]);
          if (x0 >= x1 || y0 >= y1 || z0 >= z1) continue;
          for (let x = x0; x < x1; x++) {
            const lx = x - ox;
            const offsetX = x - region.min[0];
            for (let y = y0; y < y1; y++) {
              const ly = y - oy;
              const offsetY = y - region.min[1];
              const base = (lx * 16 + ly) * 16;
              for (let z = z0; z < z1; z++) {
                const id = cells[base + (z - oz)]!;
                if (!id) continue;
                const offsetZ = z - region.min[2];
                let worldX: number;
                let worldY: number;
                let worldZ: number;
                if (identity) {
                  worldX = originChunkX * 16 + offsetX;
                  worldY = position[1] + offsetY;
                  worldZ = originChunkZ * 16 + offsetZ;
                } else {
                  [worldX, worldY, worldZ] = placeStructureOffset(offsetX, offsetY, offsetZ, placement);
                }
                if (Math.floor(worldX / 16) !== group.x || Math.floor(worldZ / 16) !== group.z) continue;
                add(worldX, worldY, worldZ, idToPalette.get(id)!);
              }
            }
          }
        }
      },
    }));
}

function directPlacementStreamPayload(
  structure: Structure,
  region: Box,
  position: readonly [number, number, number],
  transform: PlacementTransform,
  validate = true,
): BuiltPayload {
  assertBox(region);
  if (![...position].every(Number.isSafeInteger))
    throw new Error('Placement coordinates must be integers');
  const size: [number, number, number] = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  if (size.some((edge) => !Number.isSafeInteger(edge) || edge <= 0))
    throw new Error('Placement region size is invalid');
  const sourceChunks = [...structure.chunksIn(region)] as SourceChunk[];
  const ids = new Set<number>();
  let cellCount = 0;
  for (const chunk of sourceChunks) {
    const [ox, oy, oz] = chunk.origin;
    const cells = chunk.cells;
    const x0 = Math.max(ox, region.min[0]);
    const x1 = Math.min(ox + 16, region.max[0]);
    const y0 = Math.max(oy, region.min[1]);
    const y1 = Math.min(oy + 16, region.max[1]);
    const z0 = Math.max(oz, region.min[2]);
    const z1 = Math.min(oz + 16, region.max[2]);
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) continue;
    for (let x = x0; x < x1; x++) {
      const lx = x - ox;
      for (let y = y0; y < y1; y++) {
        const ly = y - oy;
        const base = (lx * 16 + ly) * 16;
        for (let z = z0; z < z1; z++) {
          const id = cells[base + (z - oz)]!;
          if (!id) continue;
          cellCount++;
          if (!ids.has(id)) {
            ids.add(id);
            const state = structure.palette[id];
            if (!state) throw new Error(`Missing palette state ${id}`);
            if (validate) validateBlockState(state);
          }
        }
      }
    }
  }
  const orderedIds = [...ids].sort((a, b) => a - b);
  const palette: BedrockPaletteState[] = [
    { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION },
  ];
  const idToPalette = new Map<number, number>();
  const transformRequired = transformActive(transform);
  for (const id of orderedIds) {
    const state = structure.palette[id];
    if (!state) throw new Error(`Missing palette state ${id}`);
    const base = paletteStateToDirectState(state, TARGET.blockVersion);
    const entry = transformRequired ? transformBedrockPaletteState(base, transform) : base;
    if (!entry.rawNbt) entry.rawNbt = canonicalPaletteStateNbt(entry);
    palette.push(entry);
    idToPalette.set(id, palette.length - 1);
  }
  const placement = { origin: position, size, transform };
  const box = placedWorldBox(placement);
  if (![...box.min, ...box.max].every(Number.isSafeInteger))
    throw new Error('Placement coordinates must be integers');
  return {
    palette,
    box,
    volume: size[0] * size[1] * size[2],
    placedBlocks: cellCount,
    columns: directPlacementColumns(region, position, transform, size, sourceChunks, idToPalette),
  };
}

function rawPlacementPayload(
  raw: RawStructure,
  position: readonly [number, number, number],
  transform: PlacementTransform,
): BuiltPayload & { blockEntities: Map<string, BlockEntityAddition[]> } {
  const size = raw.size;
  const placement = { origin: position, size, transform };
  const palette: BedrockPaletteState[] = [
    { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION },
  ];
  let airIndex: number | undefined;
  const rawToPalette = new Map<number, number>();
  for (let index = 0; index < raw.palette.length; index++) {
    const entry = raw.palette[index]!;
    const transformed = transformActive(transform) ? transformBedrockPaletteState(entry, transform) : entry;
    if (!transformed.rawNbt) transformed.rawNbt = canonicalPaletteStateNbt(transformed);
    palette.push(transformed);
    const paletteIndex = palette.length - 1;
    rawToPalette.set(index, paletteIndex);
    if (transformed.name === 'minecraft:air' && airIndex === undefined) airIndex = paletteIndex;
  }
  const ensureAir = () => {
    if (airIndex === undefined) {
      airIndex = palette.length;
      palette.push({ name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION });
    }
    return airIndex;
  };
  const cells = new WriteCellList();
  const [sizeX, sizeY, sizeZ] = size;
  for (let x = 0; x < sizeX; x++)
    for (let y = 0; y < sizeY; y++)
      for (let z = 0; z < sizeZ; z++) {
        const index = (x * sizeY + y) * sizeZ + z;
        const primary = raw.primary[index]!;
        const secondary = raw.secondary[index]!;
        if (primary < 0 && secondary < 0) continue;
        const [worldX, worldY, worldZ] = placeStructureOffset(x, y, z, placement);
        cells.push({
          x: worldX,
          y: worldY,
          z: worldZ,
          paletteIndex: primary >= 0 ? rawToPalette.get(primary)! : ensureAir(),
          secondaryPaletteIndex: secondary >= 0 ? rawToPalette.get(secondary)! : 0,
        });
      }
  const blockEntities = new Map<string, BlockEntityAddition[]>();
  for (const [key, value] of Object.entries(raw.blockPositionData)) {
    if (!/^\d+$/.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= sizeX * sizeY * sizeZ) continue;
    if (value.type !== 'compound') continue;
    const blockEntityData = value.value.block_entity_data;
    if (!blockEntityData || blockEntityData.type !== 'compound') continue;
    const x = Math.floor(index / (sizeY * sizeZ));
    const y = Math.floor(index / sizeZ) % sizeY;
    const z = index % sizeZ;
    const [worldX, worldY, worldZ] = placeStructureOffset(x, y, z, placement);
    const entityKey = `${Math.floor(worldX / 16)},${Math.floor(worldZ / 16)}`;
    const additions = blockEntities.get(entityKey) ?? [];
    additions.push({ position: [worldX, worldY, worldZ], tag: blockEntityData as NbtTag });
    blockEntities.set(entityKey, additions);
  }
  return {
    palette,
    cells,
    box: placedWorldBox(placement),
    volume: sizeX * sizeY * sizeZ,
    placedBlocks: cells.length,
    blockEntities,
  };
}

async function prepareBackup(
  world: string,
  options: Pick<DirectWorldPlacement, 'backup' | 'backupDir' | 'backupDestination'>,
): Promise<string | undefined> {
  if (options.backupDestination) return await copyWorldBackup(world, options.backupDestination);
  if (options.backup === false) return undefined;
  return await backupWorld(world, options.backupDir);
}

async function placeDirectPayload(
  payload: BuiltPayload,
  options: DirectWorldPlacement,
  blockEntities?: Map<string, BlockEntityAddition[]>,
): Promise<WorldPlacementResult> {
  const world = await validateWorldDirectory(options.world);
  const dimension = options.dimension ?? 0;
  if (!Number.isInteger(dimension)) throw new Error('dimension must be an integer');
  let backupPath: string | undefined;
  const commonOptions = {
    world,
    dimension,
    palette: payload.palette,
    box: payload.box,
    skipEmptyChunks: options.skipEmptyChunks,
    patchExisting: Boolean(options.expectedFile),
    reportOverwrites: options.reportOverwrites,
    blockEntities,
  };
  if (options.expectedFile) {
    await checkExpectedFileInWorld(world, options.position as Vec3, dimension, options.expectedFile);
    backupPath = await prepareBackup(world, options);
  } else {
    backupPath = await prepareBackup(world, options);
  }
  const result = payload.columns
    ? await writeColumnStreamToWorld({ ...commonOptions, columns: payload.columns })
    : await writeCellsToWorld({ ...commonOptions, cells: payload.cells! });
  let verification: DirectAnalysis | undefined;
  if (options.verify) {
    verification = payload.columns
      ? await verifyColumnStreamInWorld({
          world,
          dimension,
          palette: payload.palette,
          columns: payload.columns,
        })
      : await verifyWrittenCells({
          world,
          dimension,
          palette: payload.palette,
          cells: payload.cells!,
        });
  }
  return {
    ...(backupPath ? { backupPath } : {}),
    touchedChunks: result.touchedChunks,
    placedBlocks: payload.placedBlocks,
    regionCells: payload.volume,
    initializedChunks: result.initializedChunks,
    chunkVersion: result.chunkVersion,
    ...(result.overwrites ? { overwrites: result.overwrites } : {}),
    ...(verification ? { verification } : {}),
  };
}

async function placeDirectStructureInWorld(
  structure: Structure,
  region: Box,
  options: DirectWorldPlacement,
): Promise<WorldPlacementResult> {
  const world = await validateWorldDirectory(options.world);
  assertAligned(options);
  if (options.skipEmptyChunks && transformActive(placementTransform(options)))
    throw new Error('Skipping empty chunks requires an unrotated, unmirrored direct placement');
  const transform = placementTransform(options);
  const payload = directPlacementStreamPayload(structure, region, options.position, transform);
  return await placeDirectPayload(payload, { ...options, world });
}

export async function writeStructureToWorld(
  structure: Structure,
  region: Box,
  options: DirectWorldPlacement,
): Promise<WorldPlacementResult> {
  return await placeDirectStructureInWorld(structure, region, options);
}

export async function analyzeDirectStructureInWorld(
  structure: Structure,
  region: Box,
  options: DirectWorldPlacement,
): Promise<DirectAnalysis> {
  const world = await validateWorldDirectory(options.world);
  assertAligned(options);
  if (options.rotation || options.mirrorX || options.mirrorZ)
    throw new Error('Analysis requires an unrotated, unmirrored placement');
  const dimension = options.dimension ?? 0;
  if (!Number.isInteger(dimension)) throw new Error('dimension must be an integer');
  const payload = directPlacementStreamPayload(structure, region, options.position, placementTransform(options));
  return await analyzeColumnStreamInWorld({
    world,
    dimension,
    palette: payload.palette,
    columns: payload.columns!,
  });
}

export async function placeStructureInWorld(options: WorldPlacement): Promise<WorldPlacementResult> {
  const world = await validateWorldDirectory(options.world);
  const structure = resolve(options.structure);
  await requireFile(structure, 'Structure file');
  const aligned = options.position[0] % 16 === 0 && options.position[2] % 16 === 0;
  const bytes = await readFile(structure);
  if (!aligned) {
    if ((options.rotation ?? 0) !== 0 || options.mirrorX || options.mirrorZ)
      throw new Error('Unaligned x/z placement only supports unrotated, unmirrored structures');
    const prepared = preparePlainV1Structure(bytes, options.position);
    return await placeDirectStructureInWorld(prepared.structure, prepared.region, {
      ...options,
      position: prepared.writerOrigin,
    });
  }
  assertAligned(options);
  const raw = parseRawMcstructure(bytes);
  const transform = placementTransform(options);
  const payload = rawPlacementPayload(raw, options.position, transform);
  const result = await placeDirectPayload(
    payload,
    {
      world,
      position: options.position,
      dimension: options.dimension,
      backup: options.backup,
      backupDir: options.backupDir,
    },
    payload.blockEntities,
  );
  const placedBlocks = countMcstructureCellValues(bytes);
  return { ...result, placedBlocks };
}

export function countMcstructureCells(bytes: Buffer): number {
  return countMcstructureCellValues(bytes);
}
