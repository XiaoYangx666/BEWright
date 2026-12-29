// Run once per process so peak RSS includes short-lived construction allocations.
// bun --conditions=bewright-src tools/bench-model.ts <building-directory>
import { createHash } from 'node:crypto';
import { findBuilding } from '../src/content/discover.js';
import { loadBuilding } from '../src/content/load.js';
import { resolveBuildingArgs } from '../src/content/definition.js';
import { modelSession } from '../src/content/model.js';
import { registerContentResolution } from '../src/cli/resolve-hooks.js';

const path = process.argv[2];
if (!path) throw Error('Expected a building directory or ID');
registerContentResolution();
const { definition } = await loadBuilding(await findBuilding(path, {}));
const session = modelSession(definition, resolveBuildingArgs(definition.params, {}));
const peakMiB = () => Math.round(process.resourceUsage().maxRSS / 1024);
const loadedMiB = peakMiB();
const start = performance.now();
const { world, components } = session.generate();
const built = performance.now();
const builtMiB = peakMiB();
const summary = world.inspect(definition.bounds);
const inspected = performance.now();
const preview = session.preview(world, definition.bounds);
const prepared = performance.now();
const previewMiB = peakMiB();
function digest(model: typeof world) {
  const hash = createHash('sha256').update(JSON.stringify(model.palette));
  for (const [key, { cells }] of model.chunks) hash.update(key).update(cells);
  return hash.digest('hex');
}
console.log(
  JSON.stringify({
    id: definition.id,
    cells: summary.occupied + summary.explicitAir,
    chunks: world.chunks.size,
    layerBytes: components?.snapshotCellBytes,
    buildMs: Math.round(built - start),
    inspectMs: Math.round(inspected - built),
    prepareMs: Math.round(prepared - inspected),
    loadedMiB,
    builtMiB,
    previewMiB,
    source: digest(world),
    preview: digest(preview),
  }),
);
