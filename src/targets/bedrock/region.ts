import { colors } from '../../blocks/materials.js';
import { assertBox, type Box, type State, type Structure, type Vec3 } from '../../core/structure.js';
import { requireSidecar, runSidecarJson } from '../../project/sidecar.js';
import { readWorldBlocks } from './readback.js';
import { validateWorldDirectory } from './world.js';

export type RegionEntityMarker = {
  identifier: string | null;
  position: [number, number, number] | null;
  uniqueId: number | null;
};

export type RegionBlockEntityMarker = {
  id: string | null;
  position: [number, number, number] | null;
  customName: string | null;
};

export type RegionSecondaryLayerMarker = {
  chunk: [number, number];
  subchunkY: number;
  layer: number;
  count: number;
  positions: [number, number, number][];
  truncated: boolean;
};

export type RegionUnsupportedMarker = {
  kind: string;
  chunk: [number, number];
  subchunkY?: number;
  format?: string;
  tag?: string;
  bytes?: number;
  identifier?: string | null;
  id?: string | null;
};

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

function escapeXml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

function defaultBlockColor(name: string) {
  return colors[name.replace(/^minecraft:/, '')] ?? '#89929b';
}

/**
 * Render a deterministic top-down SVG preview of the highest block in each X/Z
 * column, with overlays for special or unsupported data markers.
 */
export function renderRegionTopSvg(
  blocks: Structure,
  region: Box,
  markers: {
    entities?: readonly RegionEntityMarker[];
    blockEntities?: readonly RegionBlockEntityMarker[];
    pendingTicks?: readonly { chunk: [number, number]; count: number }[];
    hardcodedSpawnAreas?: readonly { chunk: [number, number]; count: number }[];
    secondaryLayers?: readonly RegionSecondaryLayerMarker[];
    unsupported?: readonly RegionUnsupportedMarker[];
  } = {},
): string {
  assertBox(region);
  const [width, depth] = [region.max[0] - region.min[0], region.max[2] - region.min[2]];
  const top = new Map<string, { y: number; state: State }>();
  blocks.forEach(
    (x, y, z, id) => {
      const state = blocks.palette[id]!;
      if (state.name === 'minecraft:air') return;
      const key = `${x},${z}`;
      const previous = top.get(key);
      if (!previous || y > previous.y) top.set(key, { y, state });
    },
    region,
  );

  const [minX, minY, minZ] = region.min;
  const [maxX, maxY, maxZ] = region.max;
  const scale = Math.max(1, Math.min(16, Math.floor(512 / Math.max(width, depth))));
  const mapWidth = width * scale;
  const mapHeight = depth * scale;
  const pad = 12;
  const header = 30;
  const footer = 34;
  const totalWidth = mapWidth + pad * 2;
  const totalHeight = mapHeight + pad * 2 + header + footer;
  const xToPx = (x: number) => (x - minX) * scale;
  const zToPx = (z: number) => (z - minZ) * scale;
  const insideX = (x: number) => x >= minX && x < maxX;
  const insideZ = (z: number) => z >= minZ && z < maxZ;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}" role="img" aria-label="BEWright region top preview">`,
    `<rect width="${totalWidth}" height="${totalHeight}" fill="#0b1020"/>`,
    `<text x="${pad}" y="18" fill="#e2e8f0" font-family="monospace" font-size="11">X ${minX}..${maxX} · Z ${minZ}..${maxZ} · Y ${minY}..${maxY} (half-open world bounds)</text>`,
    `<g transform="translate(${pad},${header})">`,
    `<rect width="${mapWidth}" height="${mapHeight}" fill="#111827" stroke="#334155"/>`,
  ];

  for (const [key, { y, state }] of [...top].sort(([a], [b]) => compareText(a, b))) {
    const [x, z] = key.split(',').map(Number) as [number, number];
    const color = defaultBlockColor(state.name);
    parts.push(
      `<rect x="${xToPx(x)}" y="${zToPx(z)}" width="${scale}" height="${scale}" fill="${color}" data-block="${escapeXml(state.name)}"><title>${x},${y},${z} ${escapeXml(state.name)}</title></rect>`,
    );
  }

  const secondaryPositions = new Set<string>();
  for (const layer of markers.secondaryLayers ?? []) {
    for (const [x, , z] of layer.positions) {
      if (!insideX(x) || !insideZ(z)) continue;
      const key = `${x},${z}`;
      if (secondaryPositions.has(key)) continue;
      secondaryPositions.add(key);
      parts.push(
        `<rect x="${xToPx(x)}" y="${zToPx(z)}" width="${scale}" height="${scale}" fill="none" stroke="#d946ef" stroke-width="1.5" data-kind="secondary-layer" data-position="${x},${z}"><title>secondary layer at ${x},${z}</title></rect>`,
      );
    }
  }
  for (const marker of markers.blockEntities ?? []) {
    const position = marker.position;
    if (!position) continue;
    const [x, y, z] = position;
    if (!insideX(x) || !insideZ(z)) continue;
    const [left, topY] = [xToPx(x), zToPx(z)];
    const centerX = left + scale / 2;
    const centerY = topY + scale / 2;
    const radius = Math.max(2, scale / 2);
    parts.push(
      `<polygon points="${centerX},${centerY - radius} ${centerX + radius},${centerY} ${centerX},${centerY + radius} ${centerX - radius},${centerY}" fill="none" stroke="#22d3ee" stroke-width="1.5" data-kind="block-entity" data-position="${x},${y},${z}"><title>${escapeXml(marker.id ?? 'block entity')} at ${x},${y},${z}</title></polygon>`,
    );
  }
  for (const marker of markers.entities ?? []) {
    const position = marker.position;
    if (!position) continue;
    const [x, y, z] = position;
    if (!insideX(Math.floor(x)) || !insideZ(Math.floor(z))) continue;
    const centerX = xToPx(Math.floor(x)) + scale * (x - Math.floor(x));
    const centerY = zToPx(Math.floor(z)) + scale * (z - Math.floor(z));
    parts.push(
      `<circle cx="${centerX}" cy="${centerY}" r="${Math.max(2, scale / 3)}" fill="none" stroke="#f59e0b" stroke-width="1.5" data-kind="entity" data-position="${x},${y},${z}"><title>${escapeXml(marker.identifier ?? 'entity')} at ${x},${y},${z}</title></circle>`,
    );
  }

  const markedChunks = new Set<string>();
  const chunkMarkers = [
    ...(markers.unsupported ?? []).map((item) => ({
      kind: 'unsupported',
      chunk: item.chunk,
      detail: item.kind,
    })),
    ...(markers.pendingTicks ?? []).map((item) => ({
      kind: 'pending-ticks',
      chunk: item.chunk,
      detail: `${item.count} pending tick(s)`,
    })),
    ...(markers.hardcodedSpawnAreas ?? []).map((item) => ({
      kind: 'hardcoded-spawn-area',
      chunk: item.chunk,
      detail: `${item.count} hardcoded spawn area(s)`,
    })),
  ];
  for (const marker of chunkMarkers) {
    const chunkKey = marker.chunk.join(',');
    const markerKey = `${marker.kind}:${chunkKey}`;
    if (markedChunks.has(markerKey)) continue;
    markedChunks.add(markerKey);
    const chunkX = marker.chunk[0] * 16;
    const chunkZ = marker.chunk[1] * 16;
    const [leftX, rightX] = [Math.max(chunkX, minX), Math.min(chunkX + 16, maxX)];
    const [leftZ, rightZ] = [Math.max(chunkZ, minZ), Math.min(chunkZ + 16, maxZ)];
    if (leftX >= rightX || leftZ >= rightZ) continue;
    const details = [
      ...new Set(chunkMarkers.filter((item) => item.kind === marker.kind && item.chunk[0] === marker.chunk[0] && item.chunk[1] === marker.chunk[1]).map((item) => item.detail)),
    ];
    parts.push(
      `<rect x="${xToPx(leftX)}" y="${zToPx(leftZ)}" width="${(rightX - leftX) * scale}" height="${(rightZ - leftZ) * scale}" fill="none" stroke="#ef4444" stroke-width="2" stroke-dasharray="4 3" data-kind="${marker.kind}" data-chunk="${chunkKey}"><title>${marker.kind}: ${escapeXml(details.join(', '))}</title></rect>`,
    );
  }

  parts.push('</g>');
  parts.push(
    `<text x="${pad}" y="${header + mapHeight + 18}" fill="#fca5a5" font-family="monospace" font-size="10">Read-only primary-layer preview; not a lossless write-back source.</text>`,
  );
  parts.push(
    `<text x="${pad}" y="${header + mapHeight + 32}" fill="#94a3b8" font-family="monospace" font-size="9">Markers: cyan=block entity, amber=entity, purple=secondary layer, red=unsupported data</text>`,
  );
  parts.push('</svg>');
  return parts.join('\n') + '\n';
}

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
