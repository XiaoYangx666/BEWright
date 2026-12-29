/**
 * Minimal Bedrock behavior-pack script bundled by tools/bedrock-smoke/run.ts.
 * Bun bundles this file with only `@minecraft/server` external and the same
 * source `examples/demo-arch/building.ts` imported directly.
 */
import { world } from '@minecraft/server';
import arch from '../../examples/demo-arch/building.js';
import { generateBuilding } from '@bewright/runtime';
import { modelMetaLine, normalizeGenerated } from './normalize.js';

const MARKER = 'BEWRIGHT_M1';
const HEIGHTS = [4, 7] as const;

function log(parts: ReadonlyArray<string | number>): void {
  console.log([MARKER, ...parts].join('|'));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

let ran = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (ran) return;
  ran = true;
  let completed = 0;
  try {
    for (const height of HEIGHTS) {
      try {
        const result = generateBuilding(arch, { height });
        const model = normalizeGenerated(result);
        log(['meta', height, modelMetaLine(model)]);
        for (const cell of model.cells) log(['cell', height, cell]);
        log(['height', height, 'ok', model.cellCount]);
        completed++;
      } catch (error) {
        log(['height', height, 'error', JSON.stringify(errorMessage(error))]);
      }
    }
    log(['done', completed === HEIGHTS.length ? 'ok' : 'failed', completed]);
  } catch (error) {
    log(['done', 'failed', JSON.stringify(errorMessage(error))]);
  }
});
