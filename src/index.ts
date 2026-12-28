/**
 * BEWright public API.
 *
 * External building content imports from this entry (`import { Structure, defineBuilding } from 'bewright'`),
 * so every symbol exported here is part of the tool's stable surface.
 */
export * from './core/index.js';
// Keep the original root `PlacementPlan` name for the authoring planner; expose
// the core serializable contract under `BlockPlacementPlan`.
export { compilePlacementPlan, type PlacementPlan as BlockPlacementPlan } from './core/index.js';
export type { PlacementPlan } from './authoring/index.js';
export * from './blocks/index.js';
export * from './mesh/index.js';
export * from './preview/index.js';
export * from './targets/index.js';
export * from './authoring/index.js';
export * from './project/index.js';
export * from './content/index.js';
