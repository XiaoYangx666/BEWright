import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BUILDING_MANIFEST, DEFAULT_CONTENT_ROOT, isBuildingId } from '../../content/discover.js';
import { BEWRIGHT_PACKAGE } from '../../content/package-name.js';
import { loadBlockwrightConfig } from '../../project/config.js';

export const INIT_HELP = `bewright init [id] [--name NAME]

  Create a starter building under the configured sourceRoot (default: buildings/).
  The default id is starter. Creates a workspace .gitignore if one is missing.`;

const WORKSPACE_IGNORE = [
  '/node_modules/',
  '/artifacts/',
  '/dist/',
  '**/buildings/*/output/',
  '/cache/',
  '/worlds/',
  '/blockwright.local.json',
  '/.bewright/',
  '',
].join('\n');

export async function initCommand(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { name: { type: 'string' } },
  });
  const id = positionals[0] ?? 'starter';
  if (positionals.length > 1 || !isBuildingId(id)) throw new Error('Building id must be a lowercase slug');
  const name = values.name?.trim() ?? (id === 'starter' ? 'Starter Pavilion' : id);
  if (!name) throw new Error('Building name cannot be blank');

  const { sourceRoot } = await loadBlockwrightConfig(undefined, { absolutePaths: true });
  const root = resolve(sourceRoot ?? DEFAULT_CONTENT_ROOT, id);
  await mkdir(dirname(root), { recursive: true });
  await mkdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error(`Building directory already exists: ${root}`);
    throw error;
  });

  const entry = './building.mts';
  const editions = ['bedrock', 'java'];
  const manifest = { schemaVersion: 1, id, name, entry, editions };
  await writeFile(
    join(root, entry),
    `import { createScene, defineBuilding, minecraftBlock, type Box } from '${BEWRIGHT_PACKAGE}';

const bounds: Box = { min: [0, 0, 0], max: [14, 12, 14] };

export default defineBuilding({
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(name)},
  editions: ${JSON.stringify(editions)},
  bounds,
  spawn: [7, 2, 12],
  views: [
    { name: 'exterior', view: 'iso' },
    { name: 'section', region: { min: [0, 0, 0], max: [14, 12, 7] }, view: 'iso' },
  ],
  build() {
    const scene = createScene({ bounds, seed: 12 });
    scene.terrain('ground', { base: 1 }, {
      materials: { rock: 'stone', soil: 'dirt', surface: 'grass_block' },
    });
    scene.draw('pavilion', (kit) => {
      kit.fill({ min: [3, 2, 3], max: [11, 3, 11] }, 'stone_bricks');
      for (const x of [3, 10]) {
        for (const z of [3, 10]) {
          kit.fill({ min: [x, 3, z], max: [x + 1, 7, z + 1] }, minecraftBlock('spruce_log', { pillar_axis: 'y' }));
        }
      }
    });
    scene.gableRoof(
      'roof',
      {
        x0: 2,
        x1: 11,
        z0: 2,
        z1: 11,
        eaveY: 7,
        ridgeAxis: 'x',
        thickness: 2,
        profile: (distance, span) => Math.round((distance * 3) / span),
      },
      { tile: 'deepslate_tiles', stairs: 'deepslate_tile_stairs', slab: 'deepslate_tile_slab' },
      { overlap: 'replace' },
    );
    return scene.world;
  },
});
`,
    { flag: 'wx' },
  );
  await writeFile(join(root, BUILDING_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  await writeFile(resolve('.gitignore'), WORKSPACE_IGNORE, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  console.log(`Created ${root}\nNext: bewright build ${id} && bewright preview ${id} --all-views`);
}
