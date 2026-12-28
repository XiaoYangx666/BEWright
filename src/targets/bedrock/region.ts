import {
  renderRegionTopSvg,
  type RegionBlockEntityMarker,
  type RegionEntityMarker,
  type RegionSecondaryLayerMarker,
  type RegionUnsupportedMarker,
} from '@bewright/preview/region-svg';
import { assertBox, type Box, type State, type Structure, type Vec3 } from '../../core/structure.js';
import { requireSidecar, runSidecarJson } from '../../project/sidecar.js';
import { readWorldBlocks } from './readback.js';
import { validateWorldDirectory } from './world.js';

export { renderRegionTopSvg };
export type { RegionBlockEntityMarker, RegionEntityMarker, RegionSecondaryLayerMarker, RegionUnsupportedMarker };

export type RegionChunkSummary = {
  x: number;
  z: number;
  present: boolean;
  records: Record<string, number>;
};

export type RegionSidecarInspection = {
  ok: boolean;
  dimension: number;
  min: Vec3;
  max: Vec3;
  size: Vec3;
  chunks: RegionChunkSummary[];
  recordCounts: Record<string, number>;
  entities: RegionEntityMarker[];
  blockEntities: RegionBlockEntityMarker[];
  pendingTicks: { chunk: [number, number]; count: number }[];
  hardcodedSpawnAreas: { chunk: [number, number]; count: number }[];
  secondaryLayers: RegionSecondaryLayerMarker[];
  unsupported: RegionUnsupportedMarker[];
};

export type RegionInspectionReport = {
  version: 1;
  kind: 'bewright-region-inspection';
  lossless: false;
  writeBack: 'unsupported';
  notice: string;
  world: string;
  dimension: number;
  bounds: {
    min: Vec3;
    max: Vec3;
    size: Vec3;
    halfOpen: true;
    coordinateSpace: 'world';
  };
  blocks: {
    cells: number;
    palette: { name: string; states: Record<string, string | number | boolean>; count: number }[];
  };
  markers: {
    entities: RegionEntityMarker[];
    blockEntities: RegionBlockEntityMarker[];
    pendingTicks: { chunk: [number, number]; count: number }[];
    hardcodedSpawnAreas: { chunk: [number, number]; count: number }[];
    secondaryLayers: RegionSecondaryLayerMarker[];
    unsupported: RegionUnsupportedMarker[];
  };
  chunks: RegionChunkSummary[];
  recordCounts: Record<string, number>;
};

const REGION_NOTICE =
  'Read-only primary-layer inspection. Not a lossless write-back source: entities, block entities, pending ticks, extra block layers and unsupported records are only marked, not preserved by re-import.';

const DIMENSION_Y: Readonly<Record<number, readonly [number, number]>> = {
  0: [-64, 320],
  1: [0, 128],
  2: [0, 256],
};

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function inspectWorldRegionMetadata(
  world: string,
  region: Box,
  dimension = 0,
): Promise<RegionSidecarInspection> {
  assertBox(region);
  if (!Number.isInteger(dimension) || ![0, 1, 2].includes(dimension))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  const path = await validateWorldDirectory(world);
  const size: Vec3 = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const result = await runSidecarJson<RegionSidecarInspection>(
    requireSidecar('blockwright-world-export'),
    [
      '--world',
      path,
      '--inspect',
      '--x',
      String(region.min[0]),
      '--y',
      String(region.min[1]),
      '--z',
      String(region.min[2]),
      '--size-x',
      String(size[0]),
      '--size-y',
      String(size[1]),
      '--size-z',
      String(size[2]),
      '--dimension',
      String(dimension),
    ],
    'World region inspection (run "bewright sidecar build" if the binary is out of date)',
  );
  if (result.dimension !== dimension) throw new Error('World region inspection returned a different dimension');
  return result;
}

/** Read-only extraction of an existing world region plus its preview/markers. */
export async function inspectWorldRegion(
  world: string,
  region: Box,
  options: { dimension?: number } = {},
): Promise<{ report: RegionInspectionReport; svg: string; blocks: Structure }> {
  assertBox(region);
  const dimension = options.dimension ?? 0;
  if (!Number.isInteger(dimension) || ![0, 1, 2].includes(dimension))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  const [minY, maxY] = DIMENSION_Y[dimension]!;
  if (region.min[1] < minY || region.max[1] > maxY)
    throw new Error(`Region Y range must fit dimension ${dimension} (${minY}..${maxY - 1})`);
  const size: Vec3 = [
    region.max[0] - region.min[0],
    region.max[1] - region.min[1],
    region.max[2] - region.min[2],
  ];
  const volume = size[0] * size[1] * size[2];
  if (!Number.isSafeInteger(volume) || volume > 2_000_000)
    throw new Error(
      `Region volume (${volume}) exceeds the 2,000,000-cell inspection budget; split it into smaller regions`,
    );
  const path = await validateWorldDirectory(world);
  const [blocks, metadata] = await Promise.all([
    readWorldBlocks(path, [region], dimension),
    inspectWorldRegionMetadata(path, region, dimension),
  ]);

  const palette = new Map<string, { name: string; states: State['states']; count: number; key: string }>();
  let cells = 0;
  blocks.forEach((_x, _y, _z, id) => {
    const state = blocks.palette[id]!;
    const states = Object.fromEntries(Object.entries(state.states).sort(([a], [b]) => compareText(a, b)));
    const key = JSON.stringify([state.name, Object.entries(states)]);
    const existing = palette.get(key);
    if (existing) existing.count++;
    else palette.set(key, { name: state.name, states, count: 1, key });
    cells++;
  }, region);
  const paletteEntries = [...palette.values()]
    .sort((a, b) => compareText(a.name, b.name) || compareText(a.key, b.key))
    .map(({ name, states, count }) => ({ name, states, count }));

  const report: RegionInspectionReport = {
    version: 1,
    kind: 'bewright-region-inspection',
    lossless: false,
    writeBack: 'unsupported',
    notice: REGION_NOTICE,
    world: path,
    dimension,
    bounds: {
      min: [...region.min] as Vec3,
      max: [...region.max] as Vec3,
      size,
      halfOpen: true,
      coordinateSpace: 'world',
    },
    blocks: { cells, palette: paletteEntries },
    markers: {
      entities: metadata.entities,
      blockEntities: metadata.blockEntities,
      pendingTicks: metadata.pendingTicks,
      hardcodedSpawnAreas: metadata.hardcodedSpawnAreas,
      secondaryLayers: metadata.secondaryLayers,
      unsupported: metadata.unsupported,
    },
    chunks: metadata.chunks,
    recordCounts: metadata.recordCounts,
  };
  const svg = renderRegionTopSvg(blocks, region, report.markers);
  // In-memory world-coordinate model for previews/views; never serialized into `report`.
  return { report, svg, blocks };
}
