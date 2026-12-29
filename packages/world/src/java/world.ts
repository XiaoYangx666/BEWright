import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { deflateSync, gzipSync } from 'node:zlib';
import { assertBox, type Box, type Structure, type Vec3 } from '@bewright/core';
import { encodeNbt, type NbtTag } from '@bewright/structure/nbt';
import { applyConnectionState, isConnectionBlock, toJavaBlockState, type JavaBlockState } from './blocks.js';

export const JAVA_TARGET = Object.freeze({ gameVersion: '26.1.2', dataVersion: 4790, minY: -64, maxY: 320 });

export type JavaWorldOptions = {
  output?: string;
  worldsDir?: string;
  folderName?: string;
  name: string;
  spawn?: Vec3;
  seed?: number;
};

type JavaWorldMeta = {
  name: string;
  gameVersion: string;
  dataVersion: number;
  seed: number;
  spawn: Vec3;
};

type JavaWorldPayload = JavaWorldMeta & {
  version: 1;
  palette: JavaBlockState[];
  blocks: Array<[number, number, number, number]>;
};

export type JavaWorldReport = {
  ok: true;
  world: string;
  chunks: number;
  regions: number;
  blocks: number;
  dataVersion: number;
};

function validateWorldFolderName(name: string) {
  if (
    !name ||
    /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
    /[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
    throw new Error(`Invalid world folder name: ${name}`);
  return name;
}

function validateJavaMeta(
  region: Box,
  options: Pick<JavaWorldOptions, 'name' | 'spawn' | 'seed'>,
): JavaWorldMeta {
  assertBox(region);
  if (region.min[1] < JAVA_TARGET.minY || region.max[1] > JAVA_TARGET.maxY)
    throw new Error(`Java ${JAVA_TARGET.gameVersion} export Y range is ${JAVA_TARGET.minY}..${JAVA_TARGET.maxY - 1}`);
  const spawn = options.spawn ?? [region.min[0], Math.max(0, region.min[1]), region.min[2]];
  if (![...spawn, options.seed ?? 0].every(Number.isSafeInteger))
    throw new Error('Java world spawn and seed must be safe integers');
  if (!options.name.trim()) throw new Error('Java world name must not be empty');
  return {
    name: options.name,
    gameVersion: JAVA_TARGET.gameVersion,
    dataVersion: JAVA_TARGET.dataVersion,
    seed: options.seed ?? 0,
    spawn,
  };
}

function createJavaPaletteResolver(structure: Structure) {
  // Connection-typed blocks (fences, walls, bars/panes) get a distinct palette
  // entry per unique neighbour-derived connection state, so the palette index
  // alone must not be the key. Otherwise a fence's missing north/east/south/west
  // defaults to false and every fence appears as an isolated post.
  const palette: JavaBlockState[] = [];
  const keyIndex = new Map<string, number>();
  const baseById = new Map<number, JavaBlockState>();
  const plainIndexById = new Map<number, number>();
  const connectionById = new Map<number, boolean>();
  const resolve = (id: number, x: number, y: number, z: number): number => {
    const isConn = connectionById.get(id);
    if (isConn === false) return plainIndexById.get(id)!;
    const state = structure.palette[id];
    if (!state) throw new Error(`Missing palette state ${id}`);
    if (isConn === undefined) {
      const conn = isConnectionBlock(state.name);
      connectionById.set(id, conn);
      if (!conn) {
        const entry = toJavaBlockState(state);
        const index = palette.length;
        palette.push(entry);
        plainIndexById.set(id, index);
        return index;
      }
      baseById.set(id, toJavaBlockState(state));
    }
    const base = baseById.get(id)!;
    const props = { ...base.properties };
    applyConnectionState(structure, state.name, x, y, z, props);
    const key = `${id}|${JSON.stringify(props)}`;
    let index = keyIndex.get(key);
    if (index === undefined) {
      index = palette.length;
      keyIndex.set(key, index);
      palette.push(Object.freeze({ name: base.name, properties: Object.freeze(props) }));
    }
    return index;
  };
  return { palette, resolve };
}

function buildJavaWorldPayload(
  structure: Structure,
  region: Box,
  options: Pick<JavaWorldOptions, 'name' | 'spawn' | 'seed'>,
): JavaWorldPayload {
  const meta = validateJavaMeta(region, options);
  const { palette, resolve } = createJavaPaletteResolver(structure);
  const blocks: Array<[number, number, number, number]> = [];
  structure.forEach((x, y, z, id) => {
    blocks.push([x, y, z, resolve(id, x, y, z)]);
  }, region);
  return {
    version: 1,
    ...meta,
    palette,
    blocks,
  };
}

export function encodeJavaWorld(
  structure: Structure,
  region: Box,
  options: Pick<JavaWorldOptions, 'name' | 'spawn' | 'seed'>,
): Buffer {
  return Buffer.from(JSON.stringify(buildJavaWorldPayload(structure, region, options)));
}

const byte = (value: number): NbtTag => ({ type: 'byte', value });
const int = (value: number): NbtTag => ({ type: 'int', value });
const long = (value: bigint): NbtTag => ({ type: 'long', value: BigInt.asIntN(64, value) });
const float = (value: number): NbtTag => ({ type: 'float', value });
const string = (value: string): NbtTag => ({ type: 'string', value });
const intArray = (value: readonly number[]): NbtTag => ({ type: 'intArray', value });
const compound = (value: Record<string, NbtTag>): NbtTag => ({ type: 'compound', value });
const list = (elementType: NbtTag['type'], value: readonly NbtTag[]): NbtTag => ({
  type: 'list',
  elementType,
  value,
});

function stateTag(state: JavaBlockState): NbtTag {
  const entries: Record<string, NbtTag> = { Name: string(state.name) };
  const keys = Object.keys(state.properties).sort();
  if (keys.length) {
    const properties: Record<string, NbtTag> = {};
    for (const key of keys) properties[key] = string(state.properties[key]!);
    entries.Properties = compound(properties);
  }
  return compound(entries);
}

function packedBlockStates(values: Int32Array, paletteLength: number): bigint[] {
  if (paletteLength <= 1) return [];
  let bits = 4;
  while (1 << bits < paletteLength) bits++;
  const perLong = Math.floor(64 / bits);
  const packed = new Array<bigint>(Math.ceil(values.length / perLong)).fill(0n);
  for (let index = 0; index < values.length; index++) {
    const shift = BigInt((index % perLong) * bits);
    packed[Math.floor(index / perLong)]! |= BigInt(values[index]!) << shift;
  }
  return packed.map((value) => BigInt.asIntN(64, value));
}

function sectionTag(sectionY: number, values: Int32Array, globalPalette: readonly JavaBlockState[]): NbtTag {
  const localPalette: JavaBlockState[] = [{ name: 'minecraft:air', properties: Object.freeze({}) }];
  const localIds = new Map<number, number>();
  const localValues = new Int32Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const globalId = values[index]!;
    let localId: number;
    if (globalId < 0 || globalPalette[globalId]?.name === 'minecraft:air') {
      localId = 0;
    } else {
      const existing = localIds.get(globalId);
      if (existing !== undefined) localId = existing;
      else {
        localId = localPalette.length;
        localPalette.push(globalPalette[globalId]!);
        localIds.set(globalId, localId);
      }
    }
    localValues[index] = localId;
  }
  const blockStates: Record<string, NbtTag> = {
    palette: list('compound', localPalette.map(stateTag)),
  };
  const packed = packedBlockStates(localValues, localPalette.length);
  if (packed.length) blockStates.data = { type: 'longArray', value: packed };
  return compound({
    Y: byte(sectionY),
    block_states: compound(blockStates),
    biomes: compound({ palette: list('string', [string('minecraft:plains')]) }),
  });
}

function chunkTag(
  cx: number,
  cz: number,
  sections: ReadonlyMap<number, Int32Array>,
  palette: readonly JavaBlockState[],
  dataVersion: number,
): NbtTag {
  const sectionTags = [...sections.entries()]
    .sort(([a], [b]) => a - b)
    .map(([y, values]) => sectionTag(y, values, palette));
  return compound({
    DataVersion: int(dataVersion),
    xPos: int(cx),
    yPos: int(-4),
    zPos: int(cz),
    Status: string('minecraft:full'),
    LastUpdate: long(0n),
    InhabitedTime: long(0n),
    isLightOn: byte(0),
    sections: list('compound', sectionTags),
    block_entities: list('end', []),
    block_ticks: list('end', []),
    fluid_ticks: list('end', []),
    PostProcessing: list('end', []),
    Heightmaps: compound({}),
    structures: compound({ starts: compound({}), References: compound({}) }),
  });
}

function levelDataTag(payload: JavaWorldMeta, lastPlayed: bigint): NbtTag {
  return compound({
    Data: compound({
      DataVersion: int(payload.dataVersion),
      Version: compound({
        Id: int(payload.dataVersion),
        Name: string(payload.gameVersion),
        Series: string('main'),
        Snapshot: byte(0),
      }),
      LevelName: string(payload.name),
      spawn: compound({
        pos: intArray(payload.spawn),
        pitch: float(0),
        yaw: float(0),
        dimension: string('minecraft:overworld'),
      }),
      difficulty_settings: compound({
        hardcore: byte(0),
        locked: byte(0),
        difficulty: string('normal'),
      }),
      GameType: int(1),
      allowCommands: byte(1),
      initialized: byte(1),
      version: int(19133),
      Time: long(0n),
      LastPlayed: long(lastPlayed),
      DataPacks: compound({
        Enabled: list('string', [string('vanilla')]),
        Disabled: list('end', []),
      }),
    }),
  });
}

function dimension(generator: NbtTag, kind: string): NbtTag {
  return compound({ type: string(kind), generator });
}

function noiseGenerator(settings: string, biomeSource: NbtTag): NbtTag {
  return compound({
    type: string('minecraft:noise'),
    biome_source: biomeSource,
    settings: string(settings),
  });
}

function worldGenSettingsData(payload: JavaWorldMeta): NbtTag {
  const overworld = dimension(
    compound({
      type: string('minecraft:flat'),
      settings: compound({
        layers: list('compound', [
          compound({ block: string('minecraft:bedrock'), height: int(1) }),
          compound({ block: string('minecraft:dirt'), height: int(2) }),
          compound({ block: string('minecraft:grass_block'), height: int(1) }),
        ]),
        features: byte(0),
        lakes: byte(0),
        structure_overrides: list('end', []),
        biome: string('minecraft:plains'),
      }),
    }),
    'minecraft:overworld',
  );
  const nether = dimension(
    noiseGenerator(
      'minecraft:nether',
      compound({ type: string('minecraft:multi_noise'), preset: string('minecraft:nether') }),
    ),
    'minecraft:the_nether',
  );
  const end = dimension(
    noiseGenerator('minecraft:end', compound({ type: string('minecraft:the_end') })),
    'minecraft:the_end',
  );
  return compound({
    DataVersion: int(payload.dataVersion),
    data: compound({
      generate_structures: byte(1),
      seed: long(BigInt(payload.seed)),
      dimensions: compound({
        'minecraft:the_nether': nether,
        'minecraft:overworld': overworld,
        'minecraft:the_end': end,
      }),
      bonus_chest: byte(0),
    }),
  });
}

const positiveMod = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;
const floorDiv = (value: number, divisor: number) => Math.floor(value / divisor);

function writeRegionFile(chunks: readonly { cx: number; cz: number; tag: NbtTag }[], rx: number, rz: number): Buffer {
  const header = Buffer.alloc(8 * 1024);
  const sectorBuffers: Buffer[] = [];
  let nextSector = 2;
  for (const { cx, cz, tag } of chunks) {
    const compressed = deflateSync(encodeNbt(tag));
    const record = Buffer.allocUnsafe(5 + compressed.length);
    record.writeUInt32BE(1 + compressed.length, 0);
    record.writeUInt8(2, 4);
    compressed.copy(record, 5);
    const sectors = Math.ceil(record.length / 4096);
    if (sectors > 255) throw new Error(`Java chunk ${cx},${cz} is too large for an Anvil region file`);
    if (nextSector > 0xffffff) throw new Error(`Java region r.${rx}.${rz} exceeds the Anvil sector limit`);
    const index = positiveMod(cx - rx * 32, 32) + positiveMod(cz - rz * 32, 32) * 32;
    header.writeUInt32BE(nextSector * 256 + sectors, index * 4);
    const sector = Buffer.alloc(sectors * 4096);
    record.copy(sector);
    sectorBuffers.push(sector);
    nextSector += sectors;
  }
  return Buffer.concat([header, ...sectorBuffers]);
}

async function writeWorldFromStructure(
  root: string,
  structure: Structure,
  region: Box,
  meta: JavaWorldMeta,
): Promise<{ chunks: number; regions: number; blocks: number }> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'session.lock'), Buffer.from([0xe2, 0x98, 0x83]));
  const levelBytes = gzipSync(encodeNbt(levelDataTag(meta, BigInt(Date.now()))));
  await writeFile(join(root, 'level.dat'), levelBytes);
  await writeFile(join(root, 'level.dat_old'), levelBytes);
  const dataDir = join(root, 'data', 'minecraft');
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'world_gen_settings.dat'), gzipSync(encodeNbt(worldGenSettingsData(meta))));
  const regionDir = join(root, 'dimensions', 'minecraft', 'overworld', 'region');
  await mkdir(regionDir, { recursive: true });

  type Chunk = { cx: number; cz: number; sections: Map<number, Int32Array> };
  const { palette, resolve: resolvePalette } = createJavaPaletteResolver(structure);
  const chunks = new Map<string, Chunk>();
  let blockCount = 0;
  structure.forEach((x, y, z, id) => {
    if (!Number.isInteger(x) || !Number.isInteger(z) || !Number.isInteger(y))
      throw new Error('Java block coordinates must be integers');
    if (y < JAVA_TARGET.minY || y >= JAVA_TARGET.maxY)
      throw new Error(`Block Y ${y} is outside ${JAVA_TARGET.minY}..${JAVA_TARGET.maxY - 1}`);
    const paletteId = resolvePalette(id, x, y, z);
    const cx = floorDiv(x, 16);
    const cz = floorDiv(z, 16);
    const key = `${cx},${cz}`;
    let chunk = chunks.get(key);
    if (!chunk) {
      chunk = { cx, cz, sections: new Map() };
      chunks.set(key, chunk);
    }
    const sy = floorDiv(y, 16);
    let section = chunk.sections.get(sy);
    if (!section) {
      section = new Int32Array(4096).fill(-1);
      chunk.sections.set(sy, section);
    }
    const index = positiveMod(y, 16) * 256 + positiveMod(z, 16) * 16 + positiveMod(x, 16);
    section[index] = paletteId;
    blockCount++;
  }, region);

  const regions = new Map<string, { rx: number; rz: number; chunks: Chunk[] }>();
  for (const chunk of [...chunks.values()].sort((a, b) => a.cx - b.cx || a.cz - b.cz)) {
    const rx = floorDiv(chunk.cx, 32);
    const rz = floorDiv(chunk.cz, 32);
    const key = `${rx},${rz}`;
    let regionEntry = regions.get(key);
    if (!regionEntry) {
      regionEntry = { rx, rz, chunks: [] };
      regions.set(key, regionEntry);
    }
    regionEntry.chunks.push(chunk);
  }
  const regionCount = regions.size;
  const chunkCount = chunks.size;
  chunks.clear();
  for (const regionEntry of [...regions.values()].sort((a, b) => a.rx - b.rx || a.rz - b.rz)) {
    const tags = regionEntry.chunks.map((chunk) => ({
      cx: chunk.cx,
      cz: chunk.cz,
      tag: chunkTag(chunk.cx, chunk.cz, chunk.sections, palette, meta.dataVersion),
    }));
    await writeFile(
      join(regionDir, `r.${regionEntry.rx}.${regionEntry.rz}.mca`),
      writeRegionFile(tags, regionEntry.rx, regionEntry.rz),
    );
    regionEntry.chunks.length = 0;
  }
  return { chunks: chunkCount, regions: regionCount, blocks: blockCount };
}

async function loadWorldDirectoryConfig(configPath: string): Promise<{ exists: boolean; java?: string | null }> {
  let source: string | null = null;
  try {
    source = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (source === null) return { exists: false };
  const config = JSON.parse(source.replace(/^\uFEFF/, '')) as {
    worldDirectories?: { java?: string | null } | null;
  };
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error(`Expected a configuration object in ${configPath}`);
  if (
    config.worldDirectories !== undefined &&
    (config.worldDirectories === null ||
      typeof config.worldDirectories !== 'object' ||
      Array.isArray(config.worldDirectories))
  )
    throw new Error(`worldDirectories must be an object in ${configPath}`);
  const value = config.worldDirectories?.java;
  if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim()))
    throw new Error(`worldDirectories.java must be a nonempty path or null in ${configPath}`);
  return {
    exists: true,
    ...(value === undefined ? {} : { java: value === null ? null : resolve(dirname(configPath), value) }),
  };
}

async function defaultJavaWorldsDir(): Promise<string> {
  const environment = process.env.BLOCKWRIGHT_JAVA_WORLDS_DIR;
  if (environment !== undefined) {
    if (!environment)
      throw new Error('No Java saves directory configured; set worldDirectories.java or BLOCKWRIGHT_JAVA_WORLDS_DIR');
    return resolve(environment);
  }
  const configuredPath = process.env.BLOCKWRIGHT_CONFIG;
  let configured: string | null | undefined;
  if (configuredPath !== undefined) {
    configured = (await loadWorldDirectoryConfig(resolve(configuredPath))).java;
  } else {
    const base = await loadWorldDirectoryConfig(resolve('blockwright.config.json'));
    const local = await loadWorldDirectoryConfig(resolve('blockwright.local.json'));
    configured = local.java !== undefined ? local.java : base.java;
  }
  if (!configured)
    throw new Error('No Java saves directory configured; set worldDirectories.java or BLOCKWRIGHT_JAVA_WORLDS_DIR');
  return configured;
}

export async function exportJavaWorld(
  structure: Structure,
  region: Box,
  options: JavaWorldOptions,
): Promise<JavaWorldReport> {
  const output = options.output
    ? resolve(options.output)
    : join(
        resolve(options.worldsDir ?? (await defaultJavaWorldsDir())),
        validateWorldFolderName(options.folderName ?? options.name.trim()),
      );
  if (existsSync(output)) throw new Error(`Refusing to overwrite Java world: ${output}`);
  const meta = validateJavaMeta(region, options);
  const parent = dirname(output);
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, `.${basename(output)}.blockwright-tmp-`));
  try {
    const { chunks, regions, blocks } = await writeWorldFromStructure(temporary, structure, region, meta);
    if (existsSync(output)) throw new Error(`Refusing to overwrite Java world: ${output}`);
    await rename(temporary, output);
    return {
      ok: true,
      world: output,
      chunks,
      regions,
      blocks,
      dataVersion: meta.dataVersion,
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
