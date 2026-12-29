import { AIR, CHUNK, Structure, type Box, type State, type Vec3 } from './structure.js';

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

/** Owner zero means untouched. Store layer indices rather than a string key per voxel. */
function layoutOwners(layers: readonly LayoutLayer[]) {
  const names = layers.map((layer) => layer.id);
  const BufferType = names.length <= 255 ? Uint8Array : names.length <= 65535 ? Uint16Array : Uint32Array;
  const chunks = new Map<string, Uint8Array | Uint16Array | Uint32Array>();
  let ox = NaN,
    oy = NaN,
    oz = NaN;
  let key = '';
  let cells: Uint8Array | Uint16Array | Uint32Array | undefined;
  function index(x: number, y: number, z: number) {
    if (!(x >= ox && x < ox + CHUNK && y >= oy && y < oy + CHUNK && z >= oz && z < oz + CHUNK)) {
      ox = Math.floor(x / CHUNK) * CHUNK;
      oy = Math.floor(y / CHUNK) * CHUNK;
      oz = Math.floor(z / CHUNK) * CHUNK;
      key = `${ox},${oy},${oz}`;
      cells = chunks.get(key);
    }
    return ((x - ox) * CHUNK + (y - oy)) * CHUNK + (z - oz);
  }
  return {
    set(x: number, y: number, z: number, layer: number) {
      const i = index(x, y, z);
      if (!cells) chunks.set(key, (cells = new BufferType(CHUNK ** 3)));
      cells[i] = layer + 1;
    },
    get(x: number, y: number, z: number) {
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) return null;
      const i = index(x, y, z);
      return cells && cells[i] ? names[cells[i] - 1] : null;
    },
  };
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
  const ordered = orderLayoutLayers(layers, conflict);
  const owners = options.trackOwnership !== false || conflict === 'error' ? layoutOwners(ordered) : null;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let cells = 0;
  let explicitAir = 0;
  const results = ordered.map((layer, layerIndex) => {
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
          const owner = owners?.get(x, y, z);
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
      owners?.set(x, y, z, layerIndex);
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
    ownerAt: (x: number, y: number, z: number) => owners?.get(x, y, z) ?? null,
  };
}
