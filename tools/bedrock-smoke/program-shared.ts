/** Pure shared types/constants for the M4 live-program isolated smoke. */
export type ProgramVec3 = Readonly<{ x: number; y: number; z: number }>;
export type ProgramSize = readonly [number, number, number];

export interface ProgramTickingArea {
  readonly name: string;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly probes: readonly ProgramVec3[];
}

export interface ProgramScenario {
  readonly label: string;
  readonly action:
    | 'run'
    | 'expect-parse-error'
    | 'expect-generation-error'
    | 'expect-unloaded'
    | 'cancel-generation';
  readonly programName: string;
  readonly origin: ProgramVec3;
  readonly size: ProgramSize;
  readonly params?: Readonly<Record<string, number | string | boolean>>;
  readonly parseLimits?: Readonly<Record<string, number>>;
  readonly buildLimits?: Readonly<Record<string, number>>;
  /** Optional overrides for scenarios whose sentinel box differs from allowedBounds. */
  readonly scanOrigin?: ProgramVec3;
  readonly scanSize?: ProgramSize;
  readonly allowedBounds?: Readonly<{
    min: readonly [number, number, number];
    max: readonly [number, number, number];
  }>;
}

export interface ProgramPlan {
  readonly programs: Readonly<Record<string, string>>;
  readonly scenarios: readonly ProgramScenario[];
  readonly tickingAreas: readonly ProgramTickingArea[];
}

export const PROGRAM_MARKER = 'BEWRIGHT_M4';
export const PROGRAM_PACK_UUID = '022f51ee-9ffd-4f62-9745-ab5b8b50dadf';
export const PROGRAM_MODULE_UUID = '152d71c5-846e-4b3f-b8d2-c56d5c2f3116';
export const PROGRAM_WORLD_FOLDER = 'bewright-m4-smoke';
export const PROGRAM_WORLD_NAME = 'BEWright M4 Program Smoke';
export const PROGRAM_PACK_FOLDER = 'bewright_m4_smoke';
export const PROGRAM_SERVER_NAME = 'BEWrightM4Smoke';
export const PROGRAM_SENTINEL_BLOCK = 'minecraft:gold_block';

export const PROGRAM_BLOCK_CHARS: Readonly<Record<string, string>> = {
  'minecraft:stone': 's',
  'minecraft:stone_bricks': 'b',
  'minecraft:air': 'a',
  'minecraft:glass': 'w',
  'minecraft:gold_block': 'g',
};

export function programCharForBlock(name: string): string {
  return PROGRAM_BLOCK_CHARS[name] ?? '?';
}
