import { AIR, Structure, block, defineSteppedBuilding } from '@bewright/runtime';

const STONE = block('stone');
const BRICKS = block('stone_bricks');
const MAX_WIDTH = 63;
const MAX_DEPTH = 63;
const MAX_WALL_HEIGHT = 6;
const DIRECTIONS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/** Small local deterministic PRNG (mulberry32); no Math.random or ambient state. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function validateDimension(value: number, name: 'width' | 'depth'): void {
  if (!Number.isSafeInteger(value) || value < 5 || value > 63 || value % 2 === 0)
    throw new Error(`Maze ${name} must be an odd integer between 5 and 63`);
}

export default defineSteppedBuilding({
  id: 'procedural-maze',
  name: 'Procedural Maze',
  description: 'Deterministic seeded maze with explicit-air passages and boundary anchors',
  editions: ['bedrock', 'java'],
  bounds: { min: [0, 0, 0], max: [MAX_WIDTH, MAX_WALL_HEIGHT + 1, MAX_DEPTH] },
  params: {
    seed: { type: 'int', default: 1, description: 'Deterministic PRNG seed' },
    width: { type: 'int', default: 15, min: 5, max: 63, description: 'Odd maze width' },
    depth: { type: 'int', default: 15, min: 5, max: 63, description: 'Odd maze depth' },
    wallHeight: { type: 'int', default: 3, min: 2, max: 6, description: 'Wall/passage height above the floor' },
  },
  check({ world }) {
    if (world.get(0, 0, 0)?.name !== STONE.name) throw new Error('Maze floor is missing');
    if (world.get(0, 1, 0)?.name !== BRICKS.name) throw new Error('Maze outer wall is missing');
  },
  *buildSteps(args) {
    const seed = Number(args.seed);
    const width = Number(args.width);
    const depth = Number(args.depth);
    const wallHeight = Number(args.wallHeight);
    if (!Number.isSafeInteger(seed)) throw new Error('Maze seed must be an integer');
    validateDimension(width, 'width');
    validateDimension(depth, 'depth');
    if (!Number.isSafeInteger(wallHeight) || wallHeight < 2 || wallHeight > MAX_WALL_HEIGHT)
      throw new Error('Maze wallHeight must be an integer between 2 and 6');

    const random = createRandom(seed);
    const world = new Structure();
    const wallTop = wallHeight + 1;

    // Fill the complete generated box row by row; every cell is explicit
    // (floor stone, walls brick, paths later overwritten with explicit air).
    for (let z = 0; z < depth; z++) {
      world.fill({ min: [0, 0, z], max: [width, 1, z + 1] }, STONE);
      world.fill({ min: [0, 1, z], max: [width, wallTop, z + 1] }, BRICKS);
      yield;
    }

    const carve = (x: number, z: number) => {
      world.fill({ min: [x, 1, z], max: [x + 1, wallTop, z + 1] }, AIR);
    };
    const cols = (width - 1) / 2;
    const rows = (depth - 1) / 2;
    const visited = new Uint8Array(cols * rows);
    const stack: Array<{ c: number; r: number }> = [{ c: 0, r: 0 }];
    visited[0] = 1;

    // Open the boundary entrance/exit and the first cell, then carve an
    // iterative depth-first spanning tree over every maze cell.
    carve(1, 0);
    carve(1, 1);
    carve(width - 2, depth - 1);
    let work = 0;
    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      const options: Array<{ c: number; r: number }> = [];
      for (const [dc, dr] of DIRECTIONS) {
        const c = current.c + dc;
        const r = current.r + dr;
        if (c >= 0 && c < cols && r >= 0 && r < rows && !visited[r * cols + c]) options.push({ c, r });
      }
      if (options.length === 0) {
        stack.pop();
        work++;
        if (work % 8 === 0) yield;
        continue;
      }
      const chosen = options[Math.floor(random() * options.length)]!;
      visited[chosen.r * cols + chosen.c] = 1;
      const currentX = current.c * 2 + 1;
      const currentZ = current.r * 2 + 1;
      const nextX = chosen.c * 2 + 1;
      const nextZ = chosen.r * 2 + 1;
      carve((currentX + nextX) / 2, (currentZ + nextZ) / 2);
      carve(nextX, nextZ);
      stack.push(chosen);
      work++;
      if (work % 8 === 0) yield;
    }

    return {
      model: world,
      anchors: {
        entrance: [1, 1, 0],
        exit: [width - 2, 1, depth - 1],
      },
    };
  },
});
