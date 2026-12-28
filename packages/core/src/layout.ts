import { AIR, Structure, type Box, type State, type Vec3 } from './structure.js';

export type LayoutConflict = 'overwrite' | 'keep' | 'error';

export type LayoutLayer = Readonly<{
  id: string;
  priority?: number;
  /** Visit each explicitly written world cell at most once. VOID is omitted. */
  forEachCell(visit: (x: number, y: number, z: number, state: State) => void): void;
}>;

export type LayoutOptions = Readonly<{
  conflict?: LayoutConflict;
  skipAir?: boolean;
  meshVersions?: boolean;
  trackOwnership?: boolean;
}>;

/** Array order breaks ties; `error` rejects overlaps regardless of priority. */
export function orderLayoutLayers<T extends Pick<LayoutLayer, 'priority'>>(
  layers: readonly T[],
  conflict: LayoutConflict,
) {
  const priority = (layer: T) => layer.priority ?? 0;
  return [...layers].sort((a, b) => (conflict === 'keep' ? priority(b) - priority(a) : priority(a) - priority(b)));
}

/** Merge already-positioned sparse layers without imposing any world or file format limits. */
export function composeLayout(layers: readonly LayoutLayer[], options: LayoutOptions = {}) {
  const { conflict = 'overwrite', skipAir } = options;
  if (conflict !== 'overwrite' && conflict !== 'keep' && conflict !== 'error')
    throw new Error(`Invalid layout conflict policy: ${conflict}`);
  const ids = new Set<string>();
  for (const { id, priority = 0 } of layers) {
    if (ids.has(id)) throw new Error(`Duplicate placement id: ${id}`);
    if (!Number.isFinite(priority)) throw new Error(`Invalid placement priority: ${id}`);
    ids.add(id);
  }
  const world = new Structure(options.meshVersions ?? true);
  const owners = options.trackOwnership !== false || conflict === 'error' ? new Map<string, string>() : null;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let cells = 0;
  let explicitAir = 0;
  const results = orderLayoutLayers(layers, conflict).map((layer) => {
    let placed = 0;
    let overlaps = 0;
    let skipped = 0;
    layer.forEachCell((x, y, z, state) => {
      const air = state.name === AIR.name;
      if (air && skipAir) return;
      const previous = world.getId(x, y, z);
      if (previous) {
        overlaps++;
        if (conflict === 'error') {
          const owner = owners?.get(`${x},${y},${z}`);
          throw new Error(
            `Placement "${layer.id}" conflicts with "${owner}" at ${x},${y},${z} (layout.conflict="error")`,
          );
        }
        if (conflict === 'keep') {
          skipped++;
          return;
        }
        if (world.palette[previous]?.name === AIR.name) explicitAir--;
      } else {
        cells++;
        if (x < min[0]) min[0] = x;
        if (y < min[1]) min[1] = y;
        if (z < min[2]) min[2] = z;
        if (x + 1 > max[0]) max[0] = x + 1;
        if (y + 1 > max[1]) max[1] = y + 1;
        if (z + 1 > max[2]) max[2] = z + 1;
      }
      if (air) explicitAir++;
      world.set(x, y, z, state);
      owners?.set(`${x},${y},${z}`, layer.id);
      placed++;
    });
    return { id: layer.id, cells: placed, overlaps, skipped };
  });
  const bounds: Box | null = cells ? { min, max } : null;
  return {
    world,
    bounds,
    layers: results,
    cells,
    explicitAir,
    ownerAt: (x: number, y: number, z: number) => owners?.get(`${x},${y},${z}`) ?? null,
  };
}
