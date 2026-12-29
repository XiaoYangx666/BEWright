/** Extra trusted building definitions used only by the M2 placement smoke. */
import { block, defineBuilding, Structure } from '@bewright/runtime';
import { PLACEMENT_SITES } from './placement-layout.js';

/**
 * Writes stone and stone_bricks plus one explicit air cell; the remaining six
 * cells of its 3x1x3 bounds are VOID so the world sentinel must survive them.
 */
export const AIR_PROBE = defineBuilding({
  id: 'bewright-smoke-air-probe',
  name: 'BEWright Air Probe',
  bounds: { min: [0, 0, 0], max: [3, 1, 3] },
  build() {
    const structure = new Structure();
    structure.fill({ min: [0, 0, 0], max: [1, 1, 1] }, block('stone'));
    structure.fill({ min: [2, 0, 2], max: [3, 1, 3] }, block('stone_bricks'));
    structure.fill({ min: [1, 0, 1], max: [2, 1, 2] }, block('air'));
    return structure;
  },
});

export const INVALID_STATE_PROBE = defineBuilding({
  id: 'bewright-smoke-invalid-state',
  name: 'BEWright Invalid State Probe',
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  build() {
    const structure = new Structure();
    structure.fill({ min: [0, 0, 0], max: [1, 1, 1] }, block('bewright_smoke:not_a_real_block'));
    return structure;
  },
});

/** Smaller allowed box for the out-of-bounds rejection case. */
export const INVALID_BOUNDS_SIZE = [4, 4, 4] as const;
export const INVALID_ORIGIN = PLACEMENT_SITES.invalid.origin;

/** Two-cell vertical probe placed so local y=0 lands at heightRange.max-1 and y=1 at max. */
export const WRITE_MAX_BOUNDARY_PROBE = defineBuilding({
  id: 'bewright-smoke-write-max-boundary',
  name: 'BEWright Write Max Boundary Probe',
  bounds: { min: [0, 0, 0], max: [1, 2, 1] },
  build() {
    const structure = new Structure();
    structure.fill({ min: [0, 0, 0], max: [1, 2, 1] }, block('stone_bricks'));
    return structure;
  },
});
