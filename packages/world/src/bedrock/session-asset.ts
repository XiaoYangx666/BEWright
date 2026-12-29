import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { placeStructure } from '@bewright/blocks';
import {
  assertBox,
  Structure,
  type Box,
  type Mirror,
  type Rotation,
  type State,
  type Vec3,
} from '@bewright/core';
import { exportMcstructure, type McstructureFormatVersion } from '@bewright/structure';

export type ExtractOptions = {
  /** Must be explicit: include covered air cells as AIR, or skip them (VOID). */
  air: 'include' | 'skip';
  /** Allow extracting primary blocks when entities/block entities/secondary layers exist. */
  allowLossy?: boolean;
  /** Policy when a chunk in the box is missing from the offline snapshot. */
  missingChunks?: 'void' | 'air' | 'error';
};

export type PlaceAssetOptions = {
  at: Vec3;
  dimension?: number;
  rotation?: Rotation;
  mirror?: Mirror;
  anchor?: Vec3;
  id?: string;
  priority?: number;
};

export type SaveTemplateOptions = {
  formatVersion?: McstructureFormatVersion;
};

export type PlacedAsset = Readonly<{
  id: string;
  dimension: number;
  bounds: Box;
  asset: ExtractedAsset;
  forEachCell(visit: (x: number, y: number, z: number, state: State) => void): void;
  localToWorld(pos: Vec3): Vec3;
  worldToLocal(pos: Vec3): Vec3;
}>;

function cloneBox(box: Box): Box {
  return { min: [...box.min] as Vec3, max: [...box.max] as Vec3 };
}

function boxSize(box: Box): Vec3 {
  return [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}

function normalizeDimension(dimension: number | undefined): number {
  const dim = dimension ?? 0;
  if (!Number.isInteger(dim) || ![0, 1, 2].includes(dim))
    throw new Error('dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  return dim;
}

/** Snapshot of an immutable extracted region asset. */
export class ExtractedAsset {
  readonly structure: Structure;
  readonly bounds: Box;
  readonly size: Vec3;
  readonly air: 'include' | 'skip';
  readonly losses: readonly string[];
  readonly source?: Readonly<{ path: string; dimension: number; box: Box }>;

  constructor(options: {
    structure: Structure;
    bounds: Box;
    air: 'include' | 'skip';
    losses?: readonly string[];
    source?: { path: string; dimension: number; box: Box };
  }) {
    assertBox(options.bounds);
    this.structure = options.structure;
    this.bounds = cloneBox(options.bounds);
    this.size = boxSize(options.bounds);
    this.air = options.air;
    this.losses = Object.freeze([...(options.losses ?? [])]);
    this.source = options.source
      ? Object.freeze({
          path: options.source.path,
          dimension: options.source.dimension,
          box: cloneBox(options.source.box),
        })
      : undefined;
  }

  place(options: PlaceAssetOptions): PlacedAsset {
    const dimension = normalizeDimension(options.dimension ?? this.source?.dimension);
    const id = options.id ?? 'asset';
    const layer = placeStructure(this.structure, this.bounds, {
      id,
      priority: options.priority ?? 0,
      at: options.at,
      rotation: options.rotation ?? 0,
      mirror: options.mirror ?? 'none',
      anchor: options.anchor,
    });
    return Object.freeze({
      id: layer.id,
      dimension,
      bounds: cloneBox(layer.bounds),
      asset: this,
      forEachCell: (visit: (x: number, y: number, z: number, state: State) => void) => layer.forEachCell(visit),
      localToWorld: (pos: Vec3) => layer.localToWorld(pos),
      worldToLocal: (pos: Vec3) => layer.worldToLocal(pos),
    });
  }

  async saveTemplate(filePath: string, options: SaveTemplateOptions = {}): Promise<void> {
    await saveTemplate(this, filePath, options);
  }
}

export async function saveTemplate(
  asset: ExtractedAsset,
  filePath: string,
  options: SaveTemplateOptions = {},
): Promise<void> {
  const bytes = exportMcstructure(asset.structure, asset.bounds, {
    formatVersion: options.formatVersion ?? 1,
  });
  const target = resolve(filePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
