import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScene, terrainRecipe, type Box } from '../../src/index.js';

test('bare-rock cliff columns (surface() returning null) skip soil and render pure rock', () => {
  const bounds: Box = { min: [0, 0, 0], max: [20, 24, 20] };
  const scene = createScene({ bounds, seed: 7 });
  const recipe = terrainRecipe({
    base: 4,
    seed: 7,
    plateaus: [{ id: 'cliff', x0: 2, x1: 10, z0: 2, z1: 10, top: 14, transition: 4, outer: 4, cliff: ['z+'] }],
  });
  scene.terrain('cliff-test', recipe, {
    floorY: 1,
    soilDepth: 3,
    materials: {
      rock: 'stone',
      soil: 'dirt',
      surface: (site) => (site.slope > 2 ? null : 'grass_block'),
    },
  });

  // Flat interior column keeps grass_block + 3 dirt + stone
  assert.equal(scene.world.get(6, 14, 6)?.name, 'minecraft:grass_block');
  assert.equal(scene.world.get(6, 13, 6)?.name, 'minecraft:dirt');
  assert.equal(scene.world.get(6, 10, 6)?.name, 'minecraft:stone');

  // Sheer cliff edge (z = 10, slope = 10 > 2) must be bare stone from top to bottom, no dirt stripe
  for (let y = 14; y >= 10; y--) {
    assert.equal(scene.world.get(6, y, 10)?.name, 'minecraft:stone', `expected stone at y=${y}`);
  }
});

test('overlapping plateaus resolve order-independently without a lower platform slicing a higher one', () => {
  const high = { id: 'high', x0: 4, x1: 20, z0: 4, z1: 20, top: 18, transition: 6, outer: 5 } as const;
  const low = { id: 'low', x0: 16, x1: 30, z0: 16, z1: 30, top: 9, transition: 5, outer: 5 } as const;

  const first = terrainRecipe({ base: 5, seed: 11, plateaus: [high, low] });
  const second = terrainRecipe({ base: 5, seed: 11, plateaus: [low, high] });

  for (let x = 0; x <= 32; x += 2) {
    for (let z = 0; z <= 32; z += 2) {
      assert.equal(first.at(x, z), second.at(x, z), `order mismatch at ${x},${z}`);
    }
  }
  // Inside overlap region [16..20, 16..20], the higher plateau (18) must not be notched down to 9
  assert.equal(first.at(18, 18), 18);
  // Inside high plateau's transition band overlapping low plateau's flat top, height stays >= 9 and smooth
  assert.ok(first.at(22, 18) >= 13, `expected smooth transition >= 13, got ${first.at(22, 18)}`);
});

test('PlateauSpec.roughness creates an organic non-straight cliff edge', () => {
  const recipe = terrainRecipe({
    base: 5,
    seed: 21,
    plateaus: [
      { id: 'headland', x0: 4, x1: 30, z0: 4, z1: 20, top: 16, transition: 6, outer: 5, cliff: ['z+'], roughness: 4 },
    ],
  });
  const cliffZ = new Set<number>();
  for (let x = 6; x <= 28; x++) {
    let lastHigh = 4;
    for (let z = 4; z <= 26; z++) {
      if (recipe.at(x, z) >= 14) lastHigh = z;
    }
    cliffZ.add(lastHigh);
  }
  assert.ok(cliffZ.size >= 3, `expected organic cliff edge variation, got ${[...cliffZ].join(',')}`);
});
