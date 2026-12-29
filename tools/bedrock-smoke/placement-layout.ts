/** Pure placement smoke layout shared by the Bun host and the BDS script. */
export type PlacementVec3 = Readonly<{ x: number; y: number; z: number }>;
export type PlacementSize = readonly [number, number, number];

export interface PlacementSite {
  readonly label: string;
  readonly origin: PlacementVec3;
  readonly size: PlacementSize;
  readonly params: Readonly<Record<string, number | string | boolean>>;
}

export interface PlacementTickingArea {
  readonly name: string;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  /** Sample positions used to wait until the chunks are actually readable. */
  readonly probes: readonly PlacementVec3[];
}

export const SENTINEL_BLOCK = 'minecraft:gold_block';
/** Loaded temporary chunk column used by the write-range [min,max) regression probe. */
export const WRITE_MAX_REGRESSION_COLUMN = { x: 14, z: 13 } as const;
export const WRITE_MAX_REGRESSION_SIZE = [1, 2, 1] as const;

export const PLACEMENT_LIMITS = {
  blocksPerTick: 16,
  callsPerTick: 4,
  maxChunkRetries: 10,
  maxBlocks: 1000,
} as const;

export const PLACEMENT_CANCEL_LIMITS = {
  blocksPerTick: 1,
  callsPerTick: 1,
  maxChunkRetries: 10,
  maxBlocks: 1000,
} as const;

/**
 * Two safe-height sites cross chunk boundaries with negative coordinates:
 * height4 at x/z -4 crosses chunks at 0; height7 at -36 crosses chunks at -32.
 */
export const PLACEMENT_SITES = {
  height4: {
    label: 'height4',
    origin: { x: -4, y: 0, z: -4 },
    size: [9, 8, 7],
    params: { height: 4 },
  },
  height7: {
    label: 'height7',
    origin: { x: -36, y: 0, z: -36 },
    size: [9, 8, 7],
    params: { height: 7 },
  },
  restart: {
    label: 'restart',
    origin: { x: 4, y: 8, z: -4 },
    size: [9, 8, 7],
    params: { height: 4 },
  },
  airProbe: {
    label: 'airprobe',
    origin: { x: -12, y: 8, z: -12 },
    size: [3, 1, 3],
    params: {},
  },
  cancel: {
    label: 'cancel',
    origin: { x: -20, y: 0, z: -4 },
    size: [9, 8, 7],
    params: { height: 4 },
  },
  invalid: {
    label: 'invalid',
    origin: { x: -20, y: 8, z: -4 },
    size: [9, 8, 7],
    params: { height: 4 },
  },
} as const satisfies Record<string, PlacementSite>;

export const PLACEMENT_TICKING_AREAS: readonly PlacementTickingArea[] = [
  {
    name: 'bw_m2_a',
    from: [-16, -16, -16],
    to: [16, 24, 16],
    probes: [
      { x: -4, y: 0, z: -4 },
      { x: 4, y: 8, z: -4 },
      { x: -12, y: 8, z: -12 },
    ],
  },
  {
    name: 'bw_m2_b',
    from: [-40, -16, -40],
    to: [-24, 24, -24],
    probes: [
      { x: -36, y: 0, z: -36 },
      { x: -28, y: 0, z: -30 },
    ],
  },
  {
    name: 'bw_m2_c',
    from: [-24, -16, -8],
    to: [-8, 24, 8],
    probes: [
      { x: -20, y: 0, z: -4 },
      { x: -12, y: 8, z: 2 },
    ],
  },
];
