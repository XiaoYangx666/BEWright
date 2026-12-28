import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { forEachPlacedCell } from '@bewright/blocks/placement';
import {
  AIR,
  composeLayout,
  locateBox,
  orderLayoutLayers,
  type Box,
  type LayoutConflict,
  type LayoutLayer,
  type Rotation,
  type Structure,
  type Vec3,
} from '@bewright/core';
import { resolveBuildingArgs, resolveTilePlan, type BuildingArgs } from './definition.js';
import { findBuilding, type ContentOptions } from './discover.js';
import { loadBuilding, type LoadedBuilding } from './load.js';
import { buildModel } from './model.js';

type Placement = {
  id: string;
  origin: Vec3;
  rotation: Rotation;
  priority: number;
} & (
  { building: string; template?: never; params: BuildingArgs } | { template: string; building?: never; params?: never }
);

type LocatedLayer = LayoutLayer & {
  placement: Placement;
  bounds: Box;
  offset: Vec3;
};

function object(value: unknown, label: string, fields?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const unknown = fields && Object.keys(record).find((key) => !fields.includes(key));
  if (unknown !== undefined) throw new Error(`Unknown ${label} field: ${JSON.stringify(unknown)}`);
  return record;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string`);
  return value;
}

export function isWorldCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

function coordinates(value: unknown, label: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(isWorldCoordinate))
    throw new Error(`${label} must be an array of three 32-bit integers`);
  return [value[0], value[1], value[2]];
}

export async function readWorldLayout(file: string) {
  const path = resolve(file);
  const raw: unknown = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  const layout = object(raw, 'layout', ['name', 'spawn', 'seed', 'conflict', 'placements']);
  const name = string(layout.name, 'layout.name');
  const spawn = coordinates(layout.spawn, 'layout.spawn');
  const seed = layout.seed === undefined ? 0 : layout.seed;
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed)) throw new Error('layout.seed must be an integer');
  const conflict = (layout.conflict === undefined ? 'overwrite' : layout.conflict) as LayoutConflict;
  if (conflict !== 'overwrite' && conflict !== 'keep' && conflict !== 'error')
    throw new Error('layout.conflict must be "overwrite", "keep", or "error"');
  if (!Array.isArray(layout.placements) || !layout.placements.length)
    throw new Error('layout.placements must be a nonempty array');
  const ids = new Set<string>();
  const placements = layout.placements.map((value, index): Placement => {
    const label = `layout.placements[${index}]`;
    const item = object(value, label, ['id', 'building', 'template', 'origin', 'rotation', 'priority', 'params']);
    const id = string(item.id, `${label}.id`);
    if (ids.has(id)) throw new Error(`Duplicate placement id: ${id}`);
    ids.add(id);
    if (Object.hasOwn(item, 'building') === Object.hasOwn(item, 'template'))
      throw new Error(`${label} must specify exactly one of "building" or "template"`);
    const origin = coordinates(item.origin, `${label}.origin`);
    const rotation = item.rotation === undefined ? 0 : item.rotation;
    if (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270)
      throw new Error(`${label}.rotation must be 0, 90, 180, or 270`);
    const priority = item.priority === undefined ? 0 : item.priority;
    if (typeof priority !== 'number' || !Number.isFinite(priority))
      throw new Error(`${label}.priority must be a finite number`);
    if (Object.hasOwn(item, 'template')) {
      const template = string(item.template, `${label}.template`);
      if (!template.toLowerCase().endsWith('.mcstructure'))
        throw new Error(`${label}.template must name a .mcstructure file`);
      if (Object.hasOwn(item, 'params')) throw new Error(`${label}.params is only supported for building placements`);
      return { id, template, origin, rotation, priority };
    }
    const building = string(item.building, `${label}.building`);
    const overrides = item.params === undefined ? {} : object(item.params, `${label}.params`);
    const params: Record<string, number | string | boolean> = Object.create(null);
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string')
        throw new Error(`${label}.params.${key} must be a number, boolean, or string`);
      params[key] = value;
    }
    return { id, building, origin, rotation, priority, params };
  });
  return { path, name, spawn, seed, conflict, placements };
}

export function findLayoutBuilding(layoutPath: string, reference: string, options: ContentOptions) {
  const source =
    reference.startsWith('.') || /[\\/]/.test(reference) || reference === 'blockwright.building.json'
      ? resolve(dirname(layoutPath), reference)
      : reference;
  return findBuilding(source, options);
}

export function layoutTemplatePath(layoutPath: string, reference: string) {
  return resolve(dirname(layoutPath), reference);
}

/** Accept repeatable and comma-separated placement ids (`--only a --only b,c`). */
export function normalizePlacementIds(values: readonly string[] | undefined) {
  return [
    ...new Set(
      (values ?? [])
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

export async function loadLayoutLayers(
  layout: Awaited<ReturnType<typeof readWorldLayout>>,
  options: {
    edition: 'bedrock' | 'java';
    content: ContentOptions;
    only: readonly string[];
    except?: readonly string[];
    skipAir: boolean;
  },
) {
  const selected = new Set(options.only);
  const excluded = new Set(options.except ?? []);
  for (const id of [...selected, ...excluded])
    if (!layout.placements.some((placement) => placement.id === id)) throw new Error(`Unknown placement id: ${id}`);
  const loaded = new Map<string, LoadedBuilding>();
  const templates = new Map<string, { size: Vec3; structure: Structure }>();
  const conflict = layout.conflict ?? 'overwrite';
  const layers: LocatedLayer[] = [];
  for (const placement of orderLayoutLayers(layout.placements, conflict)) {
    if (selected.size && !selected.has(placement.id)) continue;
    if (excluded.has(placement.id)) continue;
    const { id, priority } = placement;
    let region: Box;
    let getModel: () => Structure;
    let reference: Placement;
    if (placement.template !== undefined) {
      const path = layoutTemplatePath(layout.path, placement.template);
      let template = templates.get(path);
      if (!template) {
        try {
          if (!(await stat(path)).isFile()) throw new Error('Expected a regular template file');
          const { openMcstructure } = await import('@bewright/structure');
          template = openMcstructure(await readFile(path)).toModel();
          templates.set(path, template);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Placement "${id}": cannot use template "${placement.template}": ${message}`, {
            cause: error,
          });
        }
      }
      const { size, structure } = template;
      region = { min: [0, 0, 0], max: size };
      getModel = () => structure;
      reference = placement;
    } else {
      let source = loaded.get(placement.building);
      if (!source) {
        source = await loadBuilding(await findLayoutBuilding(layout.path, placement.building, options.content));
        loaded.set(placement.building, source);
      }
      const { definition } = source;
      if (!(definition.editions ?? ['bedrock']).includes(options.edition))
        throw new Error(`Placement "${id}": ${definition.id} does not declare the ${options.edition} edition`);
      const params = resolveBuildingArgs(definition.params, placement.params);
      region =
        (options.edition === 'bedrock'
          ? resolveTilePlan(definition.tiles, definition.bounds)?.placement.region
          : undefined) ?? definition.bounds;
      getModel = () => buildModel(definition, params).world;
      reference = { ...placement, building: definition.id, params };
    }
    const mapping = locateBox(region, { at: placement.origin, rotation: placement.rotation });
    const { bounds, offset } = mapping;
    if (bounds.max.some((value) => !isWorldCoordinate(value - 1)))
      throw new Error(`Placement "${placement.id}" exceeds the world coordinate range`);
    layers.push({
      id,
      priority,
      placement: reference,
      bounds,
      offset,
      forEachCell: (visit) =>
        forEachPlacedCell(getModel(), region, { ...mapping, id }, (x, y, z, state) => {
          if (options.skipAir && state.name === AIR.name) return;
          if (y < -64 || y > 319)
            throw new Error(`Placement "${id}" exceeds the Overworld Y range -64..319 at ${x},${y},${z}`);
          visit(x, y, z, state);
        }),
    });
  }
  return layers;
}

export async function composeWorldLayout(
  layout: Awaited<ReturnType<typeof readWorldLayout>>,
  options: Parameters<typeof loadLayoutLayers>[1] & {
    /** Off for one-shot imports: incremental preview bookkeeping is pure overhead. */
    meshVersions?: boolean;
    allowEmpty?: boolean;
  },
) {
  const conflict = layout.conflict ?? 'overwrite';
  const layers = await loadLayoutLayers(layout, options);
  const references = new Map(layers.map((layer) => [layer.id, layer]));
  const {
    world,
    bounds,
    layers: results,
    cells,
    explicitAir,
  } = composeLayout(layers, {
    conflict,
    meshVersions: options.meshVersions,
    trackOwnership: false,
  });
  if (!cells && !options.allowEmpty) throw new Error('Selected placements contain no blocks to write');
  return {
    world,
    bounds: bounds ?? { min: [Infinity, Infinity, Infinity] as Vec3, max: [-Infinity, -Infinity, -Infinity] as Vec3 },
    conflict,
    placements: results.map((result) => {
      const { placement, bounds, offset } = references.get(result.id)!;
      return { ...placement, bounds, offset, ...result };
    }),
    cells,
    explicitAir,
  };
}
