import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AIR,
  Components,
  Structure,
  block,
  defineBuilding,
  generateBuilding,
  resolveBuildingArgs,
  type Box,
} from '@bewright/runtime';
import * as core from '@bewright/core';
import * as definitionModule from '@bewright/authoring/definition';
import demoArch from '../../examples/demo-arch/building.js';

test('runtime public entry re-exports the canonical modeling and authoring APIs', () => {
  assert.equal(Structure, core.Structure);
  assert.equal(Components, core.Components);
  assert.equal(block, core.block);
  assert.equal(AIR, core.AIR);
  assert.equal(defineBuilding, definitionModule.defineBuilding);
  assert.equal(resolveBuildingArgs, definitionModule.resolveBuildingArgs);
});

test('demo-arch generates the same model at heights 4 and 7 through the public runtime entry', () => {
  const bounds: Box = { min: [0, 0, 0], max: [9, 8, 7] };

  for (const [height, bricks] of [
    [4, 11],
    [7, 17],
  ] as const) {
    const generated = generateBuilding(demoArch, { height });
    assert.deepEqual(generated.args, { height });
    assert.deepEqual(generated.bounds, bounds);
    assert.ok(generated.world instanceof Structure);

    const inspected = generated.world.inspect();
    assert.equal(inspected.occupied, 63 + bricks);
    assert.equal(inspected.explicitAir, 0);
    assert.equal(inspected.materials['minecraft:stone'], 63);
    assert.equal(inspected.materials['minecraft:stone_bricks'], bricks);
    assert.deepEqual(inspected.bounds, { min: [0, 0, 0], max: [9, height + 1, 7] });

    // Base floor and the two pillars leave the centre passage empty.
    assert.equal(generated.world.get(4, 0, 3)?.name, 'minecraft:stone');
    assert.equal(generated.world.get(4, 1, 3), null);
    assert.equal(generated.world.get(4, height - 1, 3), null);
    // Pillars, lintel and open level above the lintel.
    assert.equal(generated.world.get(2, 1, 3)?.name, 'minecraft:stone_bricks');
    assert.equal(generated.world.get(6, height - 1, 3)?.name, 'minecraft:stone_bricks');
    assert.equal(generated.world.get(7, height - 1, 3), null);
    assert.equal(generated.world.get(2, height - 1, 4), null);
    assert.equal(generated.world.get(2, height, 3)?.name, 'minecraft:stone_bricks');
    assert.equal(generated.world.get(6, height, 3)?.name, 'minecraft:stone_bricks');
    assert.equal(generated.world.get(2, height + 1, 3), null);

    // Same source and Components composition as the direct build path.
    const direct = demoArch.build(generated.args);
    assert.ok(direct instanceof Components);
    assert.deepEqual(generated.world.snapshot(), direct.world.snapshot());
  }
});

test('runtime resolves defaults and coerces parameters exactly like authoring', () => {
  const def = defineBuilding({
    id: 'runtime-params',
    name: 'Runtime Params',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    params: {
      size: { type: 'int', default: 2, min: 1, max: 4 },
      enabled: { type: 'boolean', default: true },
      mode: { type: 'string', default: 'a', values: ['a', 'b'] },
    },
    build() {
      return new Structure();
    },
  });

  const generated = generateBuilding(def, { size: '3', enabled: 'false', mode: 'b' });
  assert.deepEqual(generated.args, { size: 3, enabled: false, mode: 'b' });
  assert.deepEqual(generated.args, resolveBuildingArgs(def.params, { size: '3', enabled: 'false', mode: 'b' }));
  assert.deepEqual(generateBuilding(def).args, { size: 2, enabled: true, mode: 'a' });

  assert.throws(() => generateBuilding(def, { unknown: 1 }), /Unknown building parameter: unknown/);
  assert.throws(() => generateBuilding(def, { size: 5 }), /Parameter size must be <= 4/);
  assert.throws(() => generateBuilding(def, { size: 1.5 }), /Parameter size must be an integer/);
  assert.throws(() => generateBuilding(def, { enabled: 'maybe' }), /Parameter enabled must be true or false/);
  assert.throws(() => generateBuilding(def, { mode: 'c' }), /Parameter mode must be one of a, b/);
});

test('runtime preserves negative coordinates, explicit air and Components replacement semantics', () => {
  const bounds: Box = { min: [-2, -1, -2], max: [2, 2, 2] };
  const def = defineBuilding({
    id: 'runtime-components',
    name: 'Runtime Components',
    bounds,
    build() {
      const model = new Components();
      const base = new Structure();
      base.set(-1, 0, -1, block('stone'));
      base.set(0, -1, 0, block('dirt'));
      model.replace('base', base);

      const erase = new Structure();
      erase.set(1, 0, 0, AIR);
      model.replace('erase', erase);

      const overlay = new Structure();
      overlay.set(-1, 0, -1, AIR);
      overlay.set(1, 1, 1, block('glass'));
      model.replace('overlay', overlay);

      const replacement = new Structure();
      replacement.set(0, -1, 0, block('sand'));
      replacement.set(1, 1, 1, block('stone'));
      model.replace('overlay', replacement);
      return model;
    },
  });

  const generated = generateBuilding(def);
  assert.deepEqual(generated.bounds, bounds);
  assert.equal(generated.world.get(-1, 0, -1)?.name, 'minecraft:stone');
  assert.equal(generated.world.get(0, -1, 0)?.name, 'minecraft:sand');
  assert.equal(generated.world.get(1, 1, 1)?.name, 'minecraft:stone');
  assert.equal(generated.world.get(1, 0, 0)?.name, 'minecraft:air');

  const inspected = generated.world.inspect();
  assert.equal(inspected.explicitAir, 1);
  assert.equal(inspected.occupied, 3);
  assert.equal(inspected.materials['minecraft:stone'], 2);
  assert.equal(inspected.materials['minecraft:sand'], 1);

  // Removing a layer recomposes the remaining layers at the exact same cells.
  const componentDef = defineBuilding({
    id: 'runtime-layer-removal',
    name: 'Runtime Layer Removal',
    bounds,
    build() {
      const model = new Components();
      const base = new Structure();
      base.set(-1, 0, -1, block('stone'));
      model.replace('base', base);
      const mask = new Structure();
      mask.set(-1, 0, -1, AIR);
      model.replace('mask', mask);
      model.replace('mask', null);
      return model;
    },
  });
  const recomposed = generateBuilding(componentDef);
  assert.equal(recomposed.world.get(-1, 0, -1)?.name, 'minecraft:stone');
  assert.equal(recomposed.world.inspect().explicitAir, 0);
});

test('runtime rejects models outside declared bounds, including negative coordinates and explicit air', () => {
  const bounds: Box = { min: [0, 0, 0], max: [2, 2, 2] };
  const outside = (id: string, write: (world: Structure) => void) =>
    defineBuilding({
      id,
      name: id,
      bounds,
      build() {
        const world = new Structure();
        write(world);
        return world;
      },
    });

  assert.throws(
    () => generateBuilding(outside('runtime-oob-x', (world) => world.set(2, 0, 0, block('stone')))),
    /wrote outside its declared bounds at 2,0,0/,
  );
  assert.throws(
    () => generateBuilding(outside('runtime-oob-negative', (world) => world.set(-1, 0, 0, block('stone')))),
    /wrote outside its declared bounds at -1,0,0/,
  );
  assert.throws(
    () => generateBuilding(outside('runtime-oob-air', (world) => world.set(0, 2, 0, AIR))),
    /wrote outside its declared bounds at 0,2,0/,
  );
  // The maximum corner is exclusive.
  assert.throws(
    () => generateBuilding(outside('runtime-oob-high', (world) => world.set(1, 1, 2, block('stone')))),
    /wrote outside its declared bounds at 1,1,2/,
  );
  // The opposite corner is accepted.
  const inside = generateBuilding(outside('runtime-inside', (world) => world.set(1, 1, 1, block('stone'))));
  assert.equal(inside.world.get(1, 1, 1)?.name, 'minecraft:stone');
});

test('runtime does not run the offline check callback', () => {
  let checked = false;
  const def = defineBuilding({
    id: 'runtime-no-check',
    name: 'Runtime No Check',
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    build() {
      const world = new Structure();
      world.set(0, 0, 0, block('stone'));
      return world;
    },
    check() {
      checked = true;
      throw new Error('offline check should not run');
    },
  });
  const generated = generateBuilding(def);
  assert.equal(checked, false);
  assert.equal(generated.world.get(0, 0, 0)?.name, 'minecraft:stone');
});
