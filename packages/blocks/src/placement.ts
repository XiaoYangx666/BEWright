import {
  AIR,
  block,
  locateBox,
  type Box,
  type LayoutLayer,
  type PlacementPosition,
  type State,
  type Structure,
} from '@bewright/core';
import { transformState } from './transform.js';

/** Visit a model's effective cells at their final coordinates, transforming used palette entries once. */
export function forEachPlacedCell(
  model: Structure,
  sourceBounds: Box,
  placement: Pick<ReturnType<typeof locateBox>, 'spec' | 'offset' | 'localToWorld'> & { id: string },
  visit: Parameters<LayoutLayer['forEachCell']>[0],
) {
  const { spec, offset, id, localToWorld } = placement;
  const identity = spec.rotation === 0 && spec.mirror === 'none';
  const transformed = new Map<number, State>();
  model.forEach((x, y, z, index) => {
    const state = model.palette[index]!;
    if (identity) {
      visit(x + offset[0], y + offset[1], z + offset[2], state);
      return;
    }
    if (state.name === AIR.name) {
      visit(...localToWorld([x, y, z]), state);
      return;
    }
    let mapped = transformed.get(index);
    if (!mapped) {
      const result = transformState(state, spec);
      if (result.untransformed.length)
        throw new Error(`Placement "${id}": cannot rotate ${state.name} state ${result.untransformed.join(', ')}`);
      mapped = result.remapped ? block(state.name, result.states) : state;
      transformed.set(index, mapped);
    }
    visit(...localToWorld([x, y, z]), mapped);
  }, sourceBounds);
}

/** Locate an in-memory building or decoded template without mutating its source. */
export function placeStructure(
  model: Structure,
  sourceBounds: Box,
  options: PlacementPosition & Pick<LayoutLayer, 'id' | 'priority'>,
) {
  const { id, priority } = options;
  const region: Box = { min: [...sourceBounds.min], max: [...sourceBounds.max] };
  const mapping = locateBox(region, options);
  return {
    ...mapping,
    id,
    priority,
    forEachCell: (visit: Parameters<LayoutLayer['forEachCell']>[0]) =>
      forEachPlacedCell(model, region, { ...mapping, id }, visit),
  };
}
