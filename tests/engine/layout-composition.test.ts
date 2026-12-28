import assert from 'node:assert/strict';
import test from 'node:test';

import { AIR, Structure, block, composeLayout, type Box, type State } from '@bewright/core';
import { placeStructure, transformState } from '@bewright/blocks';
import { exportMcstructure, openMcstructure } from '@bewright/structure';

type Vec = [number, number, number];
type Rotation = 0 | 90 | 180 | 270;
type Mirror = 'none' | 'x' | 'z';

function transformPoint(point: readonly [number, number, number], rotation: Rotation, mirror: Mirror = 'none'): Vec {
  let [x, y, z] = point;
  for (let turn = 0; turn < rotation / 90; turn++) [x, z] = [-z, x];
  if (mirror === 'x') x = -x;
  else if (mirror === 'z') z = -z;
  return [x, y, z];
}

function translate(point: Vec, offset: Vec): Vec {
  return [point[0] + offset[0], point[1] + offset[1], point[2] + offset[2]];
}

function transformedBox(box: Box, rotation: Rotation, mirror: Mirror, offset: Vec): Box {
  const min: Vec = [Infinity, Infinity, Infinity];
  const max: Vec = [-Infinity, -Infinity, -Infinity];
  for (const x of [box.min[0], box.max[0] - 1])
    for (const y of [box.min[1], box.max[1] - 1])
      for (const z of [box.min[2], box.max[2] - 1]) {
        const point = translate(transformPoint([x, y, z], rotation, mirror), offset);
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], point[axis]);
          max[axis] = Math.max(max[axis], point[axis] + 1);
        }
      }
  return { min, max };
}

function collectLayerStates(layer: ReturnType<typeof placeStructure>): State[] {
  const states: State[] = [];
  layer.forEachCell((_x, _y, _z, state) => states.push(state));
  return states;
}

test('placeStructure maps asymmetric negative crops and rotates vanilla stair states', () => {
  const region: Box = { min: [-2, 4, -3], max: [1, 6, 2] };
  const model = new Structure();
  model.set(-2, 4, -3, block('stone'));
  model.set(-1, 4, 0, AIR);
  model.set(0, 5, 1, block('oak_stairs', { weirdo_direction: 0, upside_down_bit: false }));
  model.set(0, 5, -2, block('gold_block'));

  const at: Vec = [-10, 12, -20];
  const layer = placeStructure(model, region, { id: 'rotated', at, rotation: 90 });
  assert.deepEqual(layer.offset, [-9, 8, -18]);
  assert.deepEqual(layer.bounds, { min: at, max: [-5, 14, -17] });
  assert.deepEqual(layer.localBoxToWorld(region), layer.bounds);
  assert.deepEqual(layer.worldBoxToLocal(layer.bounds), region);

  assert.deepEqual(layer.localToWorld([-2, 4, -3]), [-6, 12, -20]);
  assert.deepEqual(layer.worldToLocal([-6, 12, -20]), [-2, 4, -3]);
  assert.deepEqual(layer.localToWorld([-1, 4, 0]), [-9, 12, -19]);
  assert.deepEqual(layer.localToWorld([0, 5, 1]), [-10, 13, -18]);
  assert.deepEqual(layer.localToWorld([0, 5, -2]), [-7, 13, -18]);
  assert.deepEqual(layer.worldToLocal([-7, 13, -18]), [0, 5, -2]);

  const composed = composeLayout([layer]);
  assert.equal(composed.world.get(-6, 12, -20)?.name, 'minecraft:stone');
  assert.deepEqual(composed.world.get(-9, 12, -19), AIR);
  assert.deepEqual(
    composed.world.get(-10, 13, -18),
    block('oak_stairs', { weirdo_direction: 2, upside_down_bit: false }),
  );
  assert.equal(composed.world.get(-7, 13, -18)?.name, 'minecraft:gold_block');
  assert.equal(composed.world.get(-7, 12, -20), null, 'VOID cells must not be written');
  assert.equal(composed.explicitAir, 1);
  assert.equal(composed.cells, 4);
  assert.deepEqual(composed.bounds, layer.bounds);

  const states = collectLayerStates(layer);
  assert.deepEqual(states.map((state) => state.name).sort(), [
    'minecraft:air',
    'minecraft:gold_block',
    'minecraft:oak_stairs',
    'minecraft:stone',
  ]);
  const stair = states.find((state) => state.name === 'minecraft:oak_stairs');
  assert.equal(stair?.states.weirdo_direction, 2);
  assert.equal(stair?.states.upside_down_bit, false);
  assert.deepEqual(
    states.find((state) => state.name === 'minecraft:air'),
    AIR,
  );
});

test('default at anchors the transformed box minimum and explicit anchors round-trip across rotations and mirrors', () => {
  const region: Box = { min: [-3, 2, -1], max: [1, 5, 4] };
  const model = new Structure();
  model.set(-3, 2, -1, block('stone'));
  model.set(0, 4, 2, block('gold_block'));

  const points: Vec[] = [region.min, [region.max[0] - 1, region.min[1], region.min[2]], [0, 3, 1], [-1.5, 2.25, -0.75]];

  for (const rotation of [0, 90, 180, 270] as const) {
    for (const mirror of ['none', 'x', 'z'] as const) {
      const label = `${rotation}/${mirror}`;
      const defaultAt: Vec = [-7, -4, 9];
      const placed = placeStructure(model, region, {
        id: `default-${label}`,
        at: defaultAt,
        rotation,
        mirror,
      });
      const rotated = transformedBox(region, rotation, mirror, [0, 0, 0]);
      const expectedOffset: Vec = [
        defaultAt[0] - rotated.min[0],
        defaultAt[1] - rotated.min[1],
        defaultAt[2] - rotated.min[2],
      ];
      assert.deepEqual(placed.offset, expectedOffset, `${label} default offset`);
      assert.deepEqual(placed.bounds.min, defaultAt, `${label} default bounds minimum`);
      assert.deepEqual(
        placed.bounds,
        transformedBox(region, rotation, mirror, expectedOffset),
        `${label} default bounds`,
      );
      assert.deepEqual(placed.localBoxToWorld(region), placed.bounds, `${label} default local box`);
      assert.deepEqual(placed.worldBoxToLocal(placed.bounds), region, `${label} default world box`);
      assert.deepEqual(placed.localToWorld([0, 0, 0]), placed.offset, `${label} origin maps to offset`);

      for (const point of points) {
        const expected = translate(transformPoint(point, rotation, mirror), expectedOffset);
        assert.deepEqual(placed.localToWorld(point), expected, `${label} default localToWorld`);
        assert.deepEqual(placed.worldToLocal(expected), point, `${label} default worldToLocal`);
        assert.deepEqual(placed.localToWorld(placed.worldToLocal(expected)), expected, `${label} default round trip`);
      }

      const anchor: Vec = [0, 3, 1];
      const explicitAt: Vec = [-9, -5, -11];
      const explicit = placeStructure(model, region, {
        id: `explicit-${label}`,
        at: explicitAt,
        rotation,
        mirror,
        anchor,
      });
      const transformedAnchor = transformPoint(anchor, rotation, mirror);
      const explicitOffset: Vec = [
        explicitAt[0] - transformedAnchor[0],
        explicitAt[1] - transformedAnchor[1],
        explicitAt[2] - transformedAnchor[2],
      ];
      assert.deepEqual(explicit.offset, explicitOffset, `${label} explicit offset`);
      assert.deepEqual(explicit.localToWorld(anchor), explicitAt, `${label} explicit anchor lands at at`);
      assert.deepEqual(
        explicit.bounds,
        transformedBox(region, rotation, mirror, explicitOffset),
        `${label} explicit bounds`,
      );
      assert.deepEqual(explicit.localBoxToWorld(region), explicit.bounds, `${label} explicit local box`);
      assert.deepEqual(explicit.worldBoxToLocal(explicit.bounds), region, `${label} explicit world box`);

      for (const point of points) {
        const expected = translate(transformPoint(point, rotation, mirror), explicitOffset);
        assert.deepEqual(explicit.localToWorld(point), expected, `${label} explicit localToWorld`);
        assert.deepEqual(explicit.worldToLocal(expected), point, `${label} explicit worldToLocal`);
        assert.deepEqual(
          explicit.localToWorld(explicit.worldToLocal(expected)),
          expected,
          `${label} explicit round trip`,
        );
      }
    }
  }
});

test('mirroring a quarter turn transforms block axes and sign directions in geometry order', () => {
  const spec = { rotation: 90, mirror: 'x' } as const;
  assert.equal(transformState(block('oak_log', { pillar_axis: 'x' }), spec).states.pillar_axis, 'z');
  assert.equal(
    transformState(block('standing_sign', { ground_sign_direction: 0 }), spec).states.ground_sign_direction,
    12,
  );
});

test('composeLayout resolves priorities and ties, tracks ownership, skips explicit air, and restores bottom layers', () => {
  const cellRegion: Box = { min: [0, 0, 0], max: [1, 1, 1] };
  const singleCell = (name: string) => {
    const model = new Structure();
    model.set(0, 0, 0, block(name));
    return model;
  };
  const stone = singleCell('stone');
  const gold = singleCell('gold_block');
  const air = new Structure();
  air.set(0, 0, 0, AIR);
  const cellAt: Vec = [-1, 0, 3];

  const first = placeStructure(stone, cellRegion, { id: 'first', at: cellAt });
  const second = placeStructure(gold, cellRegion, { id: 'second', at: cellAt });
  const kept = composeLayout([first, second], { conflict: 'keep' });
  assert.equal(kept.world.get(-1, 0, 3)?.name, 'minecraft:stone', 'keep ties retain the first layer');
  assert.equal(kept.ownerAt(-1, 0, 3), 'first');
  const overwritten = composeLayout([first, second], { conflict: 'overwrite' });
  assert.equal(overwritten.world.get(-1, 0, 3)?.name, 'minecraft:gold_block', 'overwrite ties keep the last layer');
  assert.equal(overwritten.ownerAt(-1, 0, 3), 'second');
  assert.equal(
    composeLayout([first, second]).world.get(-1, 0, 3)?.name,
    'minecraft:gold_block',
    'overwrite is default',
  );
  assert.equal(composeLayout([first, second]).ownerAt(-1, 0, 3), 'second', 'ownership is on by default');

  const low = placeStructure(gold, cellRegion, { id: 'low', at: cellAt, priority: 0 });
  const high = placeStructure(stone, cellRegion, { id: 'high', at: cellAt, priority: 5 });
  const keepPriority = composeLayout([low, high], { conflict: 'keep' });
  assert.equal(keepPriority.world.get(-1, 0, 3)?.name, 'minecraft:stone', 'higher priority wins in keep mode');
  assert.equal(keepPriority.ownerAt(-1, 0, 3), 'high');
  const overwritePriority = composeLayout([high, low], { conflict: 'overwrite' });
  assert.equal(
    overwritePriority.world.get(-1, 0, 3)?.name,
    'minecraft:stone',
    'higher priority wins in overwrite mode',
  );
  assert.equal(overwritePriority.ownerAt(-1, 0, 3), 'high');

  assert.throws(() => composeLayout([low, high], { conflict: 'error' }), /conflict|overlap/i);
  assert.throws(() => composeLayout([first, second], { conflict: 'error' }), /conflict|overlap/i);
  const airLayer = placeStructure(air, cellRegion, { id: 'air', at: cellAt });
  assert.throws(
    () => composeLayout([first, airLayer], { conflict: 'error' }),
    /conflict|overlap/i,
    'explicit air is an effective cell',
  );

  const strip: Box = { min: [0, 0, 0], max: [3, 1, 1] };
  const bottomModel = new Structure();
  bottomModel.fill(strip, block('stone'));
  const topModel = new Structure();
  topModel.set(0, 0, 0, block('diamond_block'));
  topModel.set(1, 0, 0, AIR);
  // Local (2, 0, 0) is intentionally VOID.
  const stripAt: Vec = [-5, 10, -2];
  const bottom = placeStructure(bottomModel, strip, { id: 'bottom', at: stripAt, priority: 0 });
  const top = placeStructure(topModel, strip, { id: 'top', at: stripAt, priority: 5 });

  const merged = composeLayout([top, bottom]);
  assert.equal(merged.layers.length, 2);
  assert.equal(merged.world.get(-5, 10, -2)?.name, 'minecraft:diamond_block');
  assert.deepEqual(merged.world.get(-4, 10, -2), AIR);
  assert.equal(
    merged.world.get(-3, 10, -2)?.name,
    'minecraft:stone',
    'VOID from the top layer leaves the bottom visible',
  );
  assert.equal(merged.ownerAt(-5, 10, -2), 'top');
  assert.equal(merged.ownerAt(-4, 10, -2), 'top');
  assert.equal(merged.ownerAt(-3, 10, -2), 'bottom');
  assert.equal(merged.ownerAt(-5, 11, -2) ?? null, null);
  assert.equal(merged.explicitAir, 1);
  assert.equal(merged.cells, 3);
  assert.deepEqual(merged.bounds, { min: stripAt, max: [-2, 11, -1] });
  assert.ok(merged.world.meshVersions.size > 0);

  const skipped = composeLayout([top, bottom], { skipAir: true });
  assert.equal(skipped.world.get(-5, 10, -2)?.name, 'minecraft:diamond_block');
  assert.equal(skipped.world.get(-4, 10, -2)?.name, 'minecraft:stone', 'skipAir preserves the lower layer');
  assert.equal(skipped.ownerAt(-4, 10, -2), 'bottom');
  assert.equal(skipped.explicitAir, 0);

  const noMesh = composeLayout([bottom], { meshVersions: false });
  assert.equal(noMesh.world.meshVersions.size, 0);

  const withoutTop = composeLayout([bottom]);
  assert.equal(withoutTop.layers.length, 1);
  for (const x of [-5, -4, -3]) {
    assert.equal(withoutTop.world.get(x, 10, -2)?.name, 'minecraft:stone', 'removing the top layer exposes the bottom');
    assert.equal(withoutTop.ownerAt(x, 10, -2), 'bottom');
  }
  assert.equal(withoutTop.explicitAir, 0);
  assert.equal(withoutTop.cells, 3);

  const voidTopModel = new Structure();
  // Local (0, 0, 0) is left VOID, so only the layer bounds overlap the first layer.
  voidTopModel.set(1, 0, 0, block('gold_block'));
  const voidTop = placeStructure(voidTopModel, { min: [0, 0, 0], max: [2, 1, 1] }, { id: 'void-top', at: cellAt });
  const nonOverlapping = composeLayout([first, voidTop], { conflict: 'error' });
  assert.equal(nonOverlapping.world.get(-1, 0, 3)?.name, 'minecraft:stone');
  assert.equal(nonOverlapping.world.get(0, 0, 3)?.name, 'minecraft:gold_block');
  assert.equal(nonOverlapping.ownerAt(-1, 0, 3), 'first');
  assert.equal(nonOverlapping.ownerAt(0, 0, 3), 'void-top');
});

test('placeStructure accepts a decoded mcstructure template using its size', () => {
  const size: Vec = [2, 3, 4];
  const templateOrigin: Vec = [100, 64, -50];
  const source = new Structure();
  source.set(templateOrigin[0], templateOrigin[1], templateOrigin[2], block('stone'));
  source.set(
    templateOrigin[0] + 1,
    templateOrigin[1] + 2,
    templateOrigin[2] + 3,
    block('oak_stairs', { weirdo_direction: 2, upside_down_bit: false }),
  );
  source.set(templateOrigin[0] + 1, templateOrigin[1] + 1, templateOrigin[2] + 2, AIR);

  const bytes = exportMcstructure(source, {
    min: templateOrigin,
    max: [templateOrigin[0] + size[0], templateOrigin[1] + size[1], templateOrigin[2] + size[2]],
  });
  const decoded = openMcstructure(bytes).toModel();
  const decodedSize: Vec = [decoded.size[0], decoded.size[1], decoded.size[2]];
  assert.deepEqual(decodedSize, size);
  assert.deepEqual(decoded.structure.get(0, 0, 0), block('stone'));
  assert.deepEqual(
    decoded.structure.get(1, 2, 3),
    block('oak_stairs', { weirdo_direction: 2, upside_down_bit: false }),
  );
  assert.deepEqual(decoded.structure.get(1, 1, 2), AIR);

  const placed = placeStructure(
    decoded.structure,
    { min: [0, 0, 0], max: decodedSize },
    { id: 'template', at: [-4, 7, -6], rotation: 270 },
  );
  assert.deepEqual(placed.bounds, { min: [-4, 7, -6], max: [0, 10, -4] });
  const composed = composeLayout([placed]);
  assert.deepEqual(composed.world.get(-4, 7, -5), block('stone'));
  assert.deepEqual(composed.world.get(-1, 9, -6), block('oak_stairs', { weirdo_direction: 0, upside_down_bit: false }));
  assert.deepEqual(composed.world.get(-2, 8, -6), AIR);
  assert.equal(composed.explicitAir, 1);
  assert.equal(composed.cells, 3);
});
