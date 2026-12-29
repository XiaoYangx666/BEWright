/** A half-open cuboid of equal-valued cells in grid-local coordinates. */
export type GridCuboid = Readonly<{
  min: readonly [number, number, number];
  max: readonly [number, number, number];
  value: number;
}>;

/**
 * Deterministically merge a dense voxel grid into non-overlapping cuboids.
 *
 * `data` is indexed as `((x * size[1]) + y) * size[2] + z`. Cells equal to
 * `empty` are skipped (VOID). Equal neighboring values are extended along X,
 * then Y, then Z in a stable scan order so callers that share this helper get
 * identical results for the same grid.
 */
export function mergeGridCuboids(
  size: readonly [number, number, number],
  data: ArrayLike<number>,
  empty = -1,
): GridCuboid[] {
  const [sx, sy, sz] = size;
  if (
    !Number.isSafeInteger(sx) ||
    !Number.isSafeInteger(sy) ||
    !Number.isSafeInteger(sz) ||
    sx < 0 ||
    sy < 0 ||
    sz < 0
  )
    throw new Error('Grid size must contain non-negative safe integers');
  const volume = sx * sy * sz;
  if (!Number.isSafeInteger(volume) || data.length !== volume)
    throw new Error(`Grid data length ${data.length} does not match size volume ${volume}`);

  const grid = data;
  const visited = new Uint8Array(volume);
  const cuboids: GridCuboid[] = [];
  const cellIndex = (x: number, y: number, z: number) => (x * sy + y) * sz + z;

  for (let x = 0; x < sx; x++) {
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        const start = cellIndex(x, y, z);
        const value = grid[start]!;
        if (value === empty || visited[start]) continue;

        let x1 = x + 1;
        while (x1 < sx) {
          const index = cellIndex(x1, y, z);
          if (visited[index] || grid[index] !== value) break;
          x1++;
        }

        let y1 = y + 1;
        extendY: while (y1 < sy) {
          for (let ix = x; ix < x1; ix++) {
            const index = cellIndex(ix, y1, z);
            if (visited[index] || grid[index] !== value) break extendY;
          }
          y1++;
        }

        let z1 = z + 1;
        extendZ: while (z1 < sz) {
          for (let ix = x; ix < x1; ix++) {
            for (let iy = y; iy < y1; iy++) {
              const index = cellIndex(ix, iy, z1);
              if (visited[index] || grid[index] !== value) break extendZ;
            }
          }
          z1++;
        }

        for (let ix = x; ix < x1; ix++)
          for (let iy = y; iy < y1; iy++)
            for (let iz = z; iz < z1; iz++) visited[cellIndex(ix, iy, iz)] = 1;
        cuboids.push({
          min: [x, y, z],
          max: [x1, y1, z1],
          value,
        });
      }
    }
  }

  return cuboids;
}
