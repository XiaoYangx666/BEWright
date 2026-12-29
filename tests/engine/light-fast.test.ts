import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Structure, block } from '../../src/core/structure.js';
import { LightField } from '../../packages/preview/src/light.js';

function checker(span: number, holes: [number, number][] = []) {
  const world = new Structure();
  const stone = block('stone');
  const glow = block('glowstone');
  const skip = new Set(holes.map(([x, z]) => `${x},${z}`));
  for (let x = 0; x < span; x++)
    for (let z = 0; z < span; z++) {
      world.set(x, 0, z, stone);
      if ((x + z) % 2 === 0 && !skip.has(`${x},${z}`)) world.set(x, 24, z, stone);
    }
  for (let x = 8; x < span; x += 32)
    for (let z = 8; z < span; z += 32) world.set(x, 12, z, glow);
  return world;
}

function normalized(entries: readonly (readonly [string, Uint8Array])[]) {
  return [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, grid]) => [key, Buffer.from(grid).toString('hex')] as const);
}

test('sky flood across sparse chunk grids preserves levels, boundaries and snapshot copies', () => {
  const world = checker(48);
  const field = LightField.compute(world);
  // Direct sky stays open over odd columns; shadowed roof columns receive
  // lateral flood from all four neighbouring open columns.
  assert.equal(field.skyAt(1, 10, 0), 15);
  assert.equal(field.skyAt(0, 10, 0), 14);
  assert.equal(field.skyAt(0, 24, 0), 0);
  assert.equal(field.skyAt(0, 0, 0), 0);
  // Values span the 15/16 chunk boundary without a seam.
  for (let y = 1; y <= 20; y++) assert.ok(Math.abs(field.skyAt(15, y, 15) - field.skyAt(16, y, 15)) <= 1);
  for (let y = 1; y <= 20; y++) assert.ok(Math.abs(field.skyAt(16, y, 15) - field.skyAt(16, y, 16)) <= 1);
  // The block channel still floods from the embedded emitters.
  assert.equal(field.at(8, 12, 8), 15);
  assert.equal(field.at(10, 12, 8), 13);

  const snap = field.snapshot();
  const sky = snap.sky.find(([key]) => key === '0,0,0')![1];
  sky.fill(7);
  assert.equal(field.skyAt(0, 10, 0), 14);

  const restored = LightField.fromSnapshot(world, field.snapshot());
  assert.deepEqual(normalized(restored.snapshot().sky), normalized(field.snapshot().sky));
  assert.deepEqual(normalized(restored.snapshot().block), normalized(field.snapshot().block));
});

test('local sky flood repair across negative chunk boundaries matches cold compute', () => {
  const make = (opened: boolean) => {
    const world = new Structure();
    const stone = block('stone');
    for (let x = -40; x <= 8; x++) for (let z = -40; z <= 8; z++) world.set(x, 0, z, stone);
    for (let x = -34; x <= -29; x++)
      for (let z = -18; z <= -9; z++)
        if (!opened || x !== -32 || z !== -14) world.set(x, 20, z, stone);
    return world;
  };
  const before = make(false);
  const after = make(true);
  const field = LightField.compute(before);
  field.applyWorld(after, ['-2,1,-1']);
  const cold = LightField.compute(after);
  assert.deepEqual(normalized(field.snapshot().sky), normalized(cold.snapshot().sky));
  for (let x = -36; x <= -28; x++)
    for (let y = 1; y <= 22; y++)
      for (let z = -20; z <= -8; z++) assert.equal(field.skyAt(x, y, z), cold.skyAt(x, y, z));
});

test('local repair keeps distant sparse chunks intact and matches cold compute', () => {
  const make = (opened: boolean) => {
    const world = new Structure();
    world.set(0, 0, 0, block('stone'));
    world.set(48, 0, -32, block('stone'));
    if (opened) world.set(48, 9, -32, block('stone'));
    return world;
  };
  const before = make(false);
  const after = make(true);
  const field = LightField.compute(before);
  const oldSky = field.snapshot().sky;
  field.applyWorld(after, ['3,0,-2']);
  const cold = LightField.compute(after);
  assert.deepEqual(normalized(field.snapshot().sky), normalized(cold.snapshot().sky));
  // A far-away sparse chunk not touched by the edit keeps its own grid entry.
  assert.ok(oldSky.some(([key]) => key === '0,0,0'));
  assert.ok(field.snapshot().sky.some(([key]) => key === '3,0,-2'));
});
