/**
 * Canonical in-memory model normalization shared by the Bun host and the
 * isolated Bedrock script bundle. Pure code only: no host or @minecraft/server
 * imports so the same module works in both environments.
 */

export type GeneratedBuildingLike = Readonly<{
  world: Readonly<{
    palette: readonly unknown[];
    forEach(callback: (x: number, y: number, z: number, id: number) => void): void;
  }>;
  bounds: Readonly<{ min: readonly number[]; max: readonly number[] }>;
  args: Readonly<Record<string, unknown>>;
}>;

export type NormalizedModel = Readonly<{
  args: Readonly<Record<string, unknown>>;
  bounds: Readonly<{ min: number[]; max: number[] }>;
  cellCount: number;
  cells: readonly string[];
}>;

function canonicalObject(value: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const source = value ?? {};
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) sorted[key] = source[key];
  return sorted;
}

type PaletteState = Readonly<{
  name?: unknown;
  states?: Readonly<Record<string, unknown>>;
}>;

/**
 * Normalize one generated model: sorted args/bounds, and one canonical JSON
 * tuple per written cell (including explicit air, omitting VOID cells).
 */
export function normalizeGenerated(generated: GeneratedBuildingLike): NormalizedModel {
  if (!generated || !generated.world || !generated.bounds || !generated.args)
    throw new Error('generateBuilding result must contain { world, bounds, args }');
  const { world, bounds, args } = generated;
  if (!Array.isArray(world.palette) || typeof world.forEach !== 'function')
    throw new Error('generateBuilding result.world must be a Structure-like object');
  if (
    !Array.isArray(bounds.min) ||
    !Array.isArray(bounds.max) ||
    bounds.min.length !== 3 ||
    bounds.max.length !== 3
  )
    throw new Error('generateBuilding result.bounds must have 3D min/max');

  const records: Array<{ x: number; y: number; z: number; cell: string }> = [];
  world.forEach((x, y, z, id) => {
    const state = world.palette[id] as PaletteState | undefined | null;
    if (!state || typeof state.name !== 'string')
      throw new Error(`Missing palette state ${id} at ${x},${y},${z}`);
    const states = canonicalObject(state.states as Record<string, unknown> | undefined);
    records.push({
      x,
      y,
      z,
      cell: JSON.stringify([x, y, z, state.name, states]),
    });
  });
  records.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  return {
    args: canonicalObject(args),
    bounds: {
      min: bounds.min.map((value) => Number(value)),
      max: bounds.max.map((value) => Number(value)),
    },
    cellCount: records.length,
    cells: records.map((record) => record.cell),
  };
}

export function modelMetaLine(model: NormalizedModel): string {
  return JSON.stringify({
    args: model.args,
    bounds: model.bounds,
    cellCount: model.cellCount,
  });
}
