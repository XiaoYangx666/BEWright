import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScene, minecraftBlock, type Box } from '../../src/index.js';
import { blockSupport } from '../../src/content/block-support.js';
import { visualGeometry } from '../../src/blocks/shapes.js';
import { collisionBoxes } from '../../src/authoring/traversal.js';
import { cellDiagnostic, formatDiagnostics } from '../../src/authoring/diagnostic-core.js';

test('glass_pane and stained_glass_pane have supported preview, collision and neighbor arms', () => {
  for (const name of ['glass_pane', 'light_blue_stained_glass_pane']) {
    const support = blockSupport(minecraftBlock(name));
    assert.equal(support.registry.status, 'supported', name);
    assert.equal(support.preview.status, 'supported', name);
    assert.equal(support.collision.status, 'supported', name);
    assert.equal(support.bedrock.status, 'supported', name);
    assert.equal(support.javaMapping.status, 'mapped', name);
  }
  const isolated = visualGeometry(minecraftBlock('glass_pane'), () => null);
  assert.equal(isolated.placeholder, undefined);
  assert.equal(isolated.boxes.length, 1);

  const connected = visualGeometry(minecraftBlock('glass_pane'), ([dx, dy, dz]) =>
    dy === 0 && dz === 0 && (dx === -1 || dx === 1) ? minecraftBlock('stone_bricks') : null,
  );
  assert.equal(connected.boxes.length, 3);
});

test('doors and trapdoors expose supported collision matching open/closed states', () => {
  const closedDoor = minecraftBlock('wooden_door', {
    'minecraft:cardinal_direction': 'south',
    open_bit: false,
    door_hinge_bit: false,
    upper_block_bit: false,
  });
  const openDoor = minecraftBlock('wooden_door', {
    'minecraft:cardinal_direction': 'south',
    open_bit: true,
    door_hinge_bit: false,
    upper_block_bit: false,
  });
  const closedSupport = blockSupport(closedDoor);
  assert.equal(closedSupport.preview.status, 'supported');
  assert.equal(closedSupport.collision.status, 'supported');
  const closedBoxes = collisionBoxes(closedDoor);
  const openBoxes = collisionBoxes(openDoor);
  assert.equal(closedBoxes.kind, 'supported');
  assert.equal(openBoxes.kind, 'supported');
  assert.notDeepEqual(closedBoxes.boxes, openBoxes.boxes);

  const trapdoorSupport = blockSupport(minecraftBlock('spruce_trapdoor'));
  assert.equal(trapdoorSupport.preview.status, 'supported');
  assert.equal(trapdoorSupport.collision.status, 'supported');
});

test('formatDiagnostics collapses repeated errors when exceeding limit', () => {
  const diagnostics = Array.from({ length: 50 }, (_, i) =>
    cellDiagnostic('construction.material', `${i},10,0 的材料无法解析：boom`, [i, 10, 0], {
      object: 'terrain',
    }),
  );
  const lines = formatDiagnostics(diagnostics, 10, 3);
  assert.equal(lines.length, 4);
  assert.match(lines[3], /同类诊断共 50 条（已省略 47 条）/);
});

test('scene.room builds walls, pillars, wainscot, beam and openings without self-overwrites', () => {
  const bounds: Box = { min: [0, 0, 0], max: [16, 12, 16] };
  const scene = createScene({ bounds, seed: 1 });
  scene.room('cottage', {
    footprint: { x0: 2, x1: 10, z0: 2, z1: 8 },
    floorY: 1,
    height: 4,
    plinth: 'stone_bricks',
    floor: 'oak_planks',
    wainscot: 'stone_bricks',
    wall: 'calcite',
    pillar: minecraftBlock('spruce_log', { pillar_axis: 'y' }),
    beam: 'spruce_planks',
    openings: [
      { side: 'south', from: 5, to: 7, y0: 2, y1: 4, fill: null },
      { side: 'west', from: 4, to: 6, y0: 3, y1: 4, fill: 'glass_pane' },
    ],
  });
  assert.equal(scene.world.get(6, 2, 8), null); // open doorway
  assert.equal(scene.world.get(2, 3, 5)?.name, 'minecraft:glass_pane');
  assert.equal(scene.world.get(2, 2, 2)?.name, 'minecraft:spruce_log');
  assert.equal(scene.world.get(6, 1, 5)?.name, 'minecraft:oak_planks');
  const findings = scene.check().filter((d) => d.severity !== 'info');
  assert.deepEqual(findings, []);
});

test('scene.valleyStream integrates terrain, waterfall, plunge pool and water check', () => {
  const bounds: Box = { min: [0, 0, 0], max: [48, 32, 44] };
  const scene = createScene({ bounds, seed: 19 });
  const valley = scene.valleyStream('valley', {
    floorY: 2,
    springY: 14,
    poolY: 7,
    ridgeTop: 22,
    poolDepth: 3,
    materials: {
      rock: 'stone',
      soil: 'dirt',
      surface: (site) => (site.slope > 2 ? null : 'grass_block'),
      water: 'water',
      bed: 'gravel',
      bank: (_, band) => (band === 1 ? 'sand' : null),
    },
  });
  assert.equal(valley.report.committed, true);
  assert.ok(valley.landmarks.fallHeight > 0);
  const errors = scene.check().filter((d) => d.severity === 'error' || d.severity === 'unknown');
  assert.deepEqual(errors, []);
});
