/** Host-only M4 live program definitions and scenario plan; never bundled into the behavior pack. */
import type { ProgramPlan, ProgramScenario } from './program-shared.js';

const PROGRAM_1 = {
  version: 1,
  id: 'm4-layer-windows',
  bounds: { min: [0, 0, 0], max: [9, 6, 5] },
  params: {},
  body: [
    { op: 'fill', min: [0, 0, 0], max: [9, 1, 5], block: 'minecraft:stone' },
    { op: 'fill', min: [0, 1, 0], max: [9, 6, 5], block: 'minecraft:stone_bricks' },
    { op: 'fill', min: [1, 1, 1], max: [8, 5, 4], block: 'minecraft:air' },
    { op: 'let', name: 'floors', value: 4 },
    {
      op: 'repeat',
      index: 'layer',
      count: 'floors',
      body: [
        { op: 'let', name: 'wy', value: ['+', 'layer', 1] },
        {
          op: 'if',
          test: ['==', ['%', 'layer', 2], 0],
          then: [
            {
              op: 'fill',
              min: [0, 'wy', 1],
              max: [1, ['+', 'wy', 1], 4],
              block: 'minecraft:glass',
            },
          ],
        },
        {
          op: 'if',
          test: ['==', ['%', 'layer', 2], 1],
          then: [
            {
              op: 'fill',
              min: [8, 'wy', 1],
              max: [9, ['+', 'wy', 1], 4],
              block: 'minecraft:glass',
            },
          ],
        },
      ],
    },
    { op: 'anchor', name: 'entrance', at: [4, 1, 0] },
    { op: 'anchor', name: 'window', at: [8, 2, 2] },
  ],
};

const PROGRAM_2 = {
  version: 1,
  id: 'm4-random-grid',
  bounds: { min: [0, 0, 0], max: [11, 4, 11] },
  params: { seed: { type: 'int', default: 7, min: 0, max: 100 } },
  body: [
    { op: 'fill', min: [0, 0, 0], max: [11, 1, 11], block: 'minecraft:stone' },
    {
      op: 'repeat',
      index: 'row',
      count: 5,
      body: [
        {
          op: 'repeat',
          index: 'col',
          count: 5,
          body: [
            { op: 'let', name: 'px', value: ['+', ['*', 'col', 2], 1] },
            { op: 'let', name: 'pz', value: ['+', ['*', 'row', 2], 1] },
            { op: 'let', name: 'pick', value: ['rand', 0, 3] },
            {
              op: 'if',
              test: ['==', 'pick', 0],
              then: [
                {
                  op: 'fill',
                  min: ['px', 1, 'pz'],
                  max: [['+', 'px', 1], 3, ['+', 'pz', 1]],
                  block: 'minecraft:stone_bricks',
                },
              ],
            },
            {
              op: 'if',
              test: ['==', 'pick', 1],
              then: [
                {
                  op: 'fill',
                  min: ['px', 1, 'pz'],
                  max: [['+', 'px', 1], 2, ['+', 'pz', 1]],
                  block: 'minecraft:glass',
                },
              ],
            },
            {
              op: 'if',
              test: ['==', 'pick', 2],
              then: [{ op: 'set', at: ['px', 1, 'pz'], block: 'minecraft:air' }],
            },
          ],
        },
      ],
    },
    { op: 'anchor', name: 'entrance', at: [1, 1, 1] },
    { op: 'anchor', name: 'exit', at: [9, 1, 9] },
  ],
};

const INVALID_VERSION = {
  version: 2,
  id: 'm4-invalid-version',
  bounds: { min: [0, 0, 0], max: [4, 4, 4] },
  body: [{ op: 'fill', min: [0, 0, 0], max: [4, 1, 4], block: 'minecraft:stone' }],
};

const INVALID_INSTRUCTION = {
  version: 1,
  id: 'm4-invalid-instruction',
  bounds: { min: [0, 0, 0], max: [4, 4, 4] },
  body: [{ op: 'unknown_instruction', x: 1 }],
};

const UNLOADED_TWO_CELL = {
  version: 1,
  id: 'm4-unloaded-two-cell',
  bounds: { min: [0, 0, 0], max: [499961, 1, 1] },
  params: {},
  body: [
    { op: 'set', at: [0, 0, 0], block: 'minecraft:stone' },
    { op: 'set', at: [499960, 0, 0], block: 'minecraft:stone_bricks' },
  ],
};

const RUN_BUILD_LIMITS = {
  stepsPerTick: 32,
  maxSteps: 200000,
  blocksPerTick: 24,
  callsPerTick: 8,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

const CANCEL_GEN_BUILD_LIMITS = {
  stepsPerTick: 1,
  maxSteps: 200000,
  blocksPerTick: 24,
  callsPerTick: 8,
  maxChunkRetries: 10,
  maxBlocks: 20000,
};

const SCENARIOS: readonly ProgramScenario[] = [
  {
    label: 'program1',
    action: 'run',
    programName: 'program1',
    origin: { x: -4, y: 0, z: -4 },
    size: [9, 6, 5],
    params: {},
    parseLimits: { maxIterations: 4096, opsPerStep: 64 },
    buildLimits: RUN_BUILD_LIMITS,
  },
  {
    label: 'program2',
    action: 'run',
    programName: 'program2',
    origin: { x: -24, y: 0, z: -24 },
    size: [11, 4, 11],
    params: { seed: 7 },
    parseLimits: { maxIterations: 4096, opsPerStep: 64 },
    buildLimits: RUN_BUILD_LIMITS,
  },
  {
    label: 'invalidVersion',
    action: 'expect-parse-error',
    programName: 'invalidVersion',
    origin: { x: 20, y: 0, z: -4 },
    size: [4, 4, 4],
  },
  {
    label: 'invalidInstruction',
    action: 'expect-parse-error',
    programName: 'invalidInstruction',
    origin: { x: 25, y: 0, z: -4 },
    size: [4, 4, 4],
  },
  {
    label: 'overlimit',
    action: 'expect-generation-error',
    programName: 'program1',
    origin: { x: 32, y: 0, z: -4 },
    size: [9, 6, 5],
    params: {},
    parseLimits: { maxIterations: 2, opsPerStep: 128 },
    buildLimits: RUN_BUILD_LIMITS,
  },
  {
    label: 'cancelGen',
    action: 'cancel-generation',
    programName: 'program1',
    origin: { x: 20, y: 8, z: -4 },
    size: [9, 6, 5],
    params: {},
    parseLimits: { maxIterations: 4096, opsPerStep: 1 },
    buildLimits: CANCEL_GEN_BUILD_LIMITS,
  },
  {
    label: 'unloadedWrite',
    action: 'expect-unloaded',
    programName: 'unloadedTwoCell',
    origin: { x: 40, y: 0, z: 8 },
    size: [1, 1, 1],
    scanOrigin: { x: 39, y: 0, z: 7 },
    scanSize: [3, 2, 3],
    allowedBounds: { min: [40, 0, 8], max: [500001, 1, 9] },
    params: {},
    parseLimits: { maxIterations: 4096, opsPerStep: 128 },
    buildLimits: {
      stepsPerTick: 32,
      maxSteps: 200000,
      blocksPerTick: 16,
      callsPerTick: 4,
      maxChunkRetries: 1,
      maxBlocks: 20000,
    },
  },
];

export function createProgramPlan(): ProgramPlan {
  return {
    programs: {
      program1: JSON.stringify(PROGRAM_1),
      program2: JSON.stringify(PROGRAM_2),
      invalidVersion: JSON.stringify(INVALID_VERSION),
      invalidInstruction: JSON.stringify(INVALID_INSTRUCTION),
      unloadedTwoCell: JSON.stringify(UNLOADED_TWO_CELL),
    },
    scenarios: SCENARIOS,
    tickingAreas: [
      {
        name: 'bw_m4_a',
        from: [-16, -16, -16],
        to: [15, 24, 15],
        probes: [
          { x: -4, y: 0, z: -4 },
          { x: 4, y: 5, z: 0 },
        ],
      },
      {
        name: 'bw_m4_b',
        from: [-32, -16, -32],
        to: [-1, 24, -1],
        probes: [
          { x: -24, y: 0, z: -24 },
          { x: -14, y: 3, z: -14 },
        ],
      },
      {
        name: 'bw_m4_c',
        from: [16, -16, -16],
        to: [47, 24, 15],
        probes: [
          { x: 20, y: 0, z: -4 },
          { x: 40, y: 0, z: -4 },
          { x: 20, y: 8, z: -4 },
        ],
      },
    ],
  };
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64UrlEncode(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/** Chunk the host-only plan into short, space-free scriptevent console commands. */
export function encodeProgramPlanCommands(plan: ProgramPlan, chunkSize = 128): string[] {
  const payload = base64UrlEncode(JSON.stringify(plan));
  const total = Math.ceil(payload.length / chunkSize);
  const commands: string[] = [];
  for (let index = 0; index < total; index++) {
    const chunk = payload.slice(index * chunkSize, (index + 1) * chunkSize);
    commands.push(`scriptevent bewright:program m4:${index}:${total}:${chunk}\n`);
  }
  void B64URL;
  return commands;
}
