import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { TARGET } from '@bewright/blocks/target';
import { LevelDb } from '@bewright/leveldb';
import { encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';

export type NewWorldOptions = {
  parentDir: string;
  name: string;
  folderName?: string;
  spawn?: readonly [number, number, number];
  seed?: number;
  timeOfDay?: number;
  marker?: Record<string, unknown>;
};

export type CreatedWorld = {
  world: string;
  folderName: string;
  name: string;
  spawn: [number, number, number];
  seed: number;
};

const FLAT_LAYERS = {
  biome_id: 1,
  block_layers: [
    { block_name: 'minecraft:bedrock', count: 1 },
    { block_name: 'minecraft:dirt', count: 2 },
    { block_name: 'minecraft:grass_block', count: 1 },
  ],
  encoding_version: 6,
  structure_options: null,
  world_version: 'version.post_1_18',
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

function stamp() {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${two(now.getUTCMonth() + 1)}${two(now.getUTCDate())}-${two(now.getUTCHours())}${two(now.getUTCMinutes())}${two(now.getUTCSeconds())}`;
}

const string = (value: string): NbtTag => ({ type: 'string', value });
const int = (value: number): NbtTag => ({ type: 'int', value });
const byte = (value: number): NbtTag => ({ type: 'byte', value });
const long = (value: number | bigint): NbtTag => ({ type: 'long', value: BigInt(Math.trunc(Number(value))) });

export async function createBedrockWorld(options: NewWorldOptions): Promise<CreatedWorld> {
  const name = options.name?.trim();
  if (!name) throw new Error('World name is required');
  const folderName = validateWorldFolderName(options.folderName ?? `BEWright-${stamp()}-${randomUUID().slice(0, 8)}`);
  const parent = resolve(options.parentDir);
  await mkdir(parent, { recursive: true });
  const world = join(parent, folderName);
  if (await stat(world).catch(() => undefined)) throw new Error(`Target world directory already exists: ${world}`);
  const spawnPoint: [number, number, number] = [...(options.spawn ?? [0, -60, 0])];
  const seed = options.seed ?? 0;
  const version = [...TARGET.gameVersion.split('.').map(Number), 0, 0];
  const nowSeconds = Math.floor(Date.now() / 1000);
  const metadata: Record<string, NbtTag> = {
    LevelName: string(name),
    StorageVersion: int(10),
    Generator: int(2),
    GameType: int(1),
    Difficulty: int(0),
    SpawnX: int(spawnPoint[0]),
    SpawnY: int(spawnPoint[1]),
    SpawnZ: int(spawnPoint[2]),
    spawnradius: int(0),
    RandomSeed: long(seed),
    Time: long(options.timeOfDay ?? 6000),
    LastPlayed: long(nowSeconds),
    commandsEnabled: byte(1),
    cheatsEnabled: byte(1),
    hasBeenLoadedInCreative: byte(1),
    doMobSpawning: byte(0),
    dodaylightcycle: byte(0),
    doweathercycle: byte(0),
    spawnMobs: byte(0),
    isMultiplayerGame: byte(0),
    LANBroadcast: byte(0),
    isFromWorldTemplate: byte(0),
    isFromLockedTemplate: byte(0),
    ForceGameType: byte(1),
    immutableWorld: byte(0),
    lastOpenedWithVersion: {
      type: 'list',
      elementType: 'int',
      value: version.map((value) => int(value)),
    },
    MinimumCompatibleClientVersion: {
      type: 'list',
      elementType: 'int',
      value: version.map((value) => int(value)),
    },
    FlatWorldLayers: string(JSON.stringify(FLAT_LAYERS)),
  };
  const payload = encodeNbtLittle({ type: 'compound', value: metadata }, '');
  const header = Buffer.alloc(8);
  header.writeInt32LE(10, 0);
  header.writeInt32LE(payload.length, 4);
  await mkdir(world, { recursive: false });
  try {
    await writeFile(join(world, 'level.dat'), Buffer.concat([header, payload]));
    await writeFile(join(world, 'levelname.txt'), name);
    if (options.marker)
      await writeFile(
        join(world, 'blockwright-world.json'),
        JSON.stringify({ createdBy: 'blockwright', createdAt: new Date().toISOString(), ...options.marker }, null, 2),
      );
    const db = LevelDb.create(join(world, 'db'), { errorIfExists: true });
    db.close();
  } catch (error) {
    await rm(world, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { world, folderName, name, spawn: spawnPoint, seed };
}
