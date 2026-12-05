import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScene, DiagnosticError, type Box } from '../../src/index.js';
import { composeWorldLayout, readWorldLayout } from '../../src/content/world-layout.js';

test('scoped overlap allowlist permits cutting named owners while rejecting unrelated components', () => {
  const bounds: Box = { min: [0, 0, 0], max: [16, 12, 16] };
  const scene = createScene({ bounds, seed: 1 });
  scene.draw('wall', (kit) => {
    kit.fill({ min: [2, 1, 2], max: [8, 5, 3] }, 'stone_bricks');
  });
  scene.draw('roof', (kit) => {
    kit.fill({ min: [2, 5, 2], max: [8, 6, 8] }, 'deepslate_tiles');
  });

  // Chimney is allowed to penetrate 'roof', but NOT 'wall'
  scene.draw(
    'chimney-ok',
    (kit) => {
      kit.fill({ min: [4, 5, 5], max: [5, 9, 6] }, 'stone_bricks');
    },
    { overlap: { allow: ['roof'] } },
  );
  assert.equal(scene.world.get(4, 5, 5)?.name, 'minecraft:stone_bricks');

  assert.throws(
    () =>
      scene.draw(
        'chimney-hits-wall',
        (kit) => {
          kit.put(4, 3, 2, 'cobblestone');
        },
        { overlap: { allow: ['roof'] } },
      ),
    DiagnosticError,
  );
  // Wall stays untouched
  assert.equal(scene.world.get(4, 3, 2)?.name, 'minecraft:stone_bricks');
});

test('scene.room returns door anchors and protects interior and doorway clearance from external components', () => {
  const bounds: Box = { min: [0, 0, 0], max: [20, 12, 20] };
  const scene = createScene({ bounds, seed: 2 });
  const room = scene.room('cottage', {
    footprint: { x0: 4, x1: 12, z0: 4, z1: 10 },
    floorY: 1,
    height: 4,
    floor: 'oak_planks',
    wall: 'calcite',
    beam: 'spruce_planks',
    openings: [{ side: 'south', from: 7, to: 9, y0: 2, y1: 3, fill: null }],
    protect: true,
  });

  assert.equal(room.doors.length, 1);
  assert.deepEqual(room.doors[0], {
    side: 'south',
    position: [8, 2, 10],
    outside: [8, 2, 11],
    facing: 2,
  });

  // External component cannot invade room interior
  assert.throws(
    () =>
      scene.draw('intruder-interior', (kit) => {
        kit.put(8, 2, 7, 'stone');
      }),
    DiagnosticError,
  );

  // External component cannot block doorway exterior clearance
  assert.throws(
    () =>
      scene.draw('intruder-doorway', (kit) => {
        kit.put(8, 2, 11, 'stone');
      }),
    DiagnosticError,
  );

  // Furniture with matching owner is allowed inside the room interior
  scene.draw(
    'cottage-furniture',
    (kit) => {
      kit.put(8, 2, 7, 'spruce_fence');
    },
    { owner: 'cottage' },
  );
  assert.equal(scene.world.get(8, 2, 7)?.name, 'minecraft:spruce_fence');
  assert.deepEqual(scene.check(), [], 'final audit must keep honoring allowOwner');
});

test('world-layout supports conflict error, keep, and priority ordering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bewright-conflict-'));
  try {
    const writeBld = async (id: string, mat: string) => {
      const bdir = join(dir, id);
      await mkdir(bdir, { recursive: true });
      await writeFile(
        join(bdir, 'building.mjs'),
        `import { defineBuilding, Structure, minecraftBlock } from '${pathToFileURL(resolve('src/index.ts')).href}';
export default defineBuilding({
  id: '${id}',
  name: '${id}',
  editions: ['bedrock'],
  bounds: { min: [0, 0, 0], max: [4, 2, 4] },
  build() {
    const s = new Structure();
    s.fill({ min: [0, 0, 0], max: [4, 1, 4] }, minecraftBlock('${mat}'));
    return s;
  },
});`,
      );
      await writeFile(
        join(bdir, 'blockwright.building.json'),
        JSON.stringify({ schemaVersion: 1, id, name: id, entry: './building.mjs', editions: ['bedrock'] }),
      );
      return bdir;
    };
    await writeBld('pad-a', 'stone_bricks');
    await writeBld('pad-b', 'oak_planks');

    const runLayout = async (conflict: string, priorities: [number, number]) => {
      const layoutFile = join(dir, `layout-${conflict}.json`);
      await writeFile(
        layoutFile,
        JSON.stringify({
          name: 'conflict-test',
          spawn: [0, 2, 0],
          conflict,
          placements: [
            { id: 'first', building: './pad-a', origin: [0, 10, 0], priority: priorities[0] },
            { id: 'second', building: './pad-b', origin: [2, 10, 0], priority: priorities[1] },
          ],
        }),
      );
      const layout = await readWorldLayout(layoutFile);
      return composeWorldLayout(layout, { edition: 'bedrock', content: {}, only: [], skipAir: false });
    };

    // 1. conflict: 'error' rejects overlapping placements with exact ids and coordinates
    await assert.rejects(() => runLayout('error', [0, 0]), /conflicts with "first" at 2,10,0/);

    // 2. conflict: 'overwrite' with higher priority on 'first' lets 'first' win even though listed earlier
    const overwriteRes = await runLayout('overwrite', [10, 0]);
    assert.equal(overwriteRes.world.get(2, 10, 0)?.name, 'minecraft:stone_bricks');

    // 3. conflict: 'keep' with higher priority on 'second' preserves 'second' and skips conflicting cells from 'first'
    const keepRes = await runLayout('keep', [0, 10]);
    assert.equal(keepRes.world.get(2, 10, 0)?.name, 'minecraft:oak_planks');
    const firstStats = keepRes.placements.find((p) => p.id === 'first')!;
    assert.equal(firstStats.skipped, 8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
