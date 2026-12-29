/** Pure shared layout and constants for the M3 procedural-maze isolated smoke. */

export type MazeVec3 = Readonly<{ x: number; y: number; z: number }>;
export type MazeSize = readonly [number, number, number];

export interface MazeParams {
  readonly seed: number;
  readonly width: number;
  readonly depth: number;
  readonly wallHeight: number;
}

export interface MazeSite {
  readonly label: string;
  readonly paramsKey: keyof typeof MAZE_PARAM_SETS;
  readonly origin: MazeVec3;
}

export interface MazeTickingArea {
  readonly name: string;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly probes: readonly MazeVec3[];
}

export const MAZE_MARKER = 'BEWRIGHT_M3';
export const MAZE_PACK_UUID = '1641ff8c-8788-4026-9803-235404bf5424';
export const MAZE_MODULE_UUID = '3b317880-43a6-4e84-8b9d-b98fd26ca008';
export const MAZE_WORLD_FOLDER = 'bewright-m3-smoke';
export const MAZE_WORLD_NAME = 'BEWright M3 Maze Smoke';
export const MAZE_PACK_FOLDER = 'bewright_m3_smoke';
export const MAZE_SERVER_NAME = 'BEWrightM3Smoke';

export const SENTINEL_BLOCK = 'minecraft:gold_block';
export const MAZE_BLOCK_CHARS: Readonly<Record<string, string>> = {
  'minecraft:stone': 's',
  'minecraft:stone_bricks': 'b',
  'minecraft:air': 'a',
  'minecraft:gold_block': 'g',
};

export function mazeCharForBlock(name: string): string {
  return MAZE_BLOCK_CHARS[name] ?? '?';
}

export function mazeSize(params: MazeParams): MazeSize {
  return [params.width, params.wallHeight + 1, params.depth];
}

export const MAZE_PARAM_SETS = {
  mazeA: { seed: 101, width: 11, depth: 13, wallHeight: 3 },
  mazeB: { seed: 202, width: 15, depth: 15, wallHeight: 4 },
  seedDiff: { seed: 102, width: 11, depth: 13, wallHeight: 3 },
  cancelGen: { seed: 303, width: 21, depth: 21, wallHeight: 2 },
  conc1: { seed: 301, width: 9, depth: 11, wallHeight: 2 },
  conc2: { seed: 302, width: 11, depth: 9, wallHeight: 2 },
} as const satisfies Record<string, MazeParams>;

export const MAZE_SITES = {
  mazeA: { label: 'mazeA', paramsKey: 'mazeA', origin: { x: -8, y: 0, z: -8 } },
  mazeB: { label: 'mazeB', paramsKey: 'mazeB', origin: { x: -40, y: 0, z: -40 } },
  mazeTranslate: {
    label: 'mazeTranslate',
    paramsKey: 'mazeA',
    origin: { x: 20, y: 8, z: -8 },
  },
  cancelWrite: { label: 'cancelWrite', paramsKey: 'mazeA', origin: { x: 34, y: 0, z: -8 } },
  cancelGen: { label: 'cancelGen', paramsKey: 'cancelGen', origin: { x: -58, y: 0, z: -8 } },
  conc1: { label: 'conc1', paramsKey: 'conc1', origin: { x: 52, y: 0, z: -8 } },
  conc2: { label: 'conc2', paramsKey: 'conc2', origin: { x: 66, y: 0, z: -4 } },
} as const satisfies Record<string, MazeSite>;

export const MAZE_TICKING_AREAS: readonly MazeTickingArea[] = [
  {
    name: 'bw_m3_a',
    from: [-16, -16, -16],
    to: [15, 24, 15],
    probes: [
      { x: -8, y: 0, z: -8 },
      { x: 2, y: 3, z: 4 },
    ],
  },
  {
    name: 'bw_m3_b',
    from: [-48, -16, -48],
    to: [-17, 24, -17],
    probes: [
      { x: -40, y: 0, z: -40 },
      { x: -26, y: 4, z: -26 },
    ],
  },
  {
    name: 'bw_m3_c',
    from: [16, -16, -16],
    to: [47, 24, 15],
    probes: [
      { x: 20, y: 8, z: -8 },
      { x: 44, y: 3, z: 4 },
    ],
  },
  {
    name: 'bw_m3_d',
    from: [-64, -16, -16],
    to: [-33, 24, 15],
    probes: [
      { x: -58, y: 0, z: -8 },
      { x: -38, y: 2, z: 12 },
    ],
  },
  {
    name: 'bw_m3_e',
    from: [48, -16, -16],
    to: [79, 24, 15],
    probes: [
      { x: 52, y: 0, z: -8 },
      { x: 76, y: 0, z: 4 },
    ],
  },
];

export const MAZE_LIMITS = {
  stepsPerTick: 32,
  maxSteps: 200000,
  blocksPerTick: 16,
  callsPerTick: 4,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

export const MAZE_CANCEL_GEN_LIMITS = {
  stepsPerTick: 1,
  maxSteps: 200000,
  blocksPerTick: 16,
  callsPerTick: 4,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

export const MAZE_CANCEL_WRITE_LIMITS = {
  stepsPerTick: 32,
  maxSteps: 200000,
  blocksPerTick: 1,
  callsPerTick: 1,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

export const MAZE_CONCURRENT_LIMITS = {
  stepsPerTick: 4,
  maxSteps: 200000,
  blocksPerTick: 4,
  callsPerTick: 2,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

export function mazeSiteBounds(site: MazeSite): {
  min: [number, number, number];
  max: [number, number, number];
} {
  const params = MAZE_PARAM_SETS[site.paramsKey];
  const size = mazeSize(params);
  return {
    min: [site.origin.x, site.origin.y, site.origin.z],
    max: [
      site.origin.x + size[0],
      site.origin.y + size[1],
      site.origin.z + size[2],
    ],
  };
}
