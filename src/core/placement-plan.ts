import { assertBox, type Box, type State, type Structure } from './structure.js';

/** One block state in a placement plan palette, matching the JSON contract. */
export type PlacementPaletteEntry = {
  name: string;
  states: Record<string, string | number | boolean>;
};

/**
 * Version 1 placement plan consumed by BeGame.
 *
 * Coordinates are zero-based and relative to `region.min`; fills are half-open
 * boxes `[x0, y0, z0, x1, y1, z1, paletteIndex]`. VOID cells are omitted while
 * explicit air is kept as a normal palette entry and fill.
 */
export type PlacementPlan = {
  version: 1;
  size: [number, number, number];
  palette: PlacementPaletteEntry[];
  fills: [number, number, number, number, number, number, number][];
};

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function sortedStates(states: State['states']): PlacementPaletteEntry['states'] {
  return Object.fromEntries(Object.entries(states).sort(([a], [b]) => compareText(a, b)));
}

/**
 * Compile the visible cells of `world` inside `region` into a deterministic,
 * non-overlapping cuboid placement plan.
 */
export function compilePlacementPlan(world: Structure, region: Box): PlacementPlan {
  assertBox(region);
  const size: [number, number, number] = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const volume = size[0] * size[1] * size[2];
  const budget = 2_000_000;
  if (!Number.isSafeInteger(volume) || volume > budget)
    throw new Error(
      `Placement plan region volume (${volume}) exceeds the ${budget.toLocaleString('en-US')}-cell budget; split the region into smaller tiles`,
    );

  const used = new Set<number>();
  world.forEach((_x, _y, _z, id) => used.add(id), region);

  const palette = [...used]
    .map((id) => {
      const state = world.palette[id]!;
      const states = sortedStates(state.states);
      return {
        id,
        name: state.name,
        states,
        key: JSON.stringify([state.name, Object.entries(states)]),
      };
    })
    .sort((a, b) => compareText(a.name, b.name) || compareText(a.key, b.key));

  const localIds = new Int32Array(world.palette.length).fill(-1);
  for (let index = 0; index < palette.length; index++) localIds[palette[index]!.id] = index;

  const grid = new Int32Array(volume).fill(-1);
  const [sx, sy, sz] = size;
  const offsetX = region.min[0],
    offsetY = region.min[1],
    offsetZ = region.min[2];
  world.forEach(
    (x, y, z, id) => {
      const local = localIds[id]!;
      if (local < 0) return;
      grid[((x - offsetX) * sy + (y - offsetY)) * sz + (z - offsetZ)] = local;
    },
    region,
  );

  const visited = new Uint8Array(volume);
  const fills: PlacementPlan['fills'] = [];
  const cellIndex = (x: number, y: number, z: number) => (x * sy + y) * sz + z;

  for (let x = 0; x < sx; x++) {
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        const start = cellIndex(x, y, z);
        const state = grid[start]!;
        if (state < 0 || visited[start]) continue;

        let x1 = x + 1;
        while (x1 < sx) {
          const index = cellIndex(x1, y, z);
          if (visited[index] || grid[index] !== state) break;
          x1++;
        }

        let y1 = y + 1;
        extendY: while (y1 < sy) {
          for (let ix = x; ix < x1; ix++) {
            const index = cellIndex(ix, y1, z);
            if (visited[index] || grid[index] !== state) break extendY;
          }
          y1++;
        }

        let z1 = z + 1;
        extendZ: while (z1 < sz) {
          for (let ix = x; ix < x1; ix++) {
            for (let iy = y; iy < y1; iy++) {
              const index = cellIndex(ix, iy, z1);
              if (visited[index] || grid[index] !== state) break extendZ;
            }
          }
          z1++;
        }

        for (let ix = x; ix < x1; ix++)
          for (let iy = y; iy < y1; iy++)
            for (let iz = z; iz < z1; iz++) visited[cellIndex(ix, iy, iz)] = 1;
        fills.push([x, y, z, x1, y1, z1, state]);
      }
    }
  }

  return {
    version: 1,
    size,
    palette: palette.map(({ name, states }) => ({ name, states })),
    fills,
  };
}
