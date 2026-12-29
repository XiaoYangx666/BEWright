import test from 'node:test';
import assert from 'node:assert/strict';
import { AIR, block, Components, composeLayout, Structure, type Box, type LayoutLayer } from '@bewright/core';

const stone = block('stone');
const gold = block('gold_block');

test('bulk runs preserve ordered per-cell writes, exact neighbour versions and cached misses', () => {
  const fast = new Structure(),
    slow = new Structure();
  for (const state of [null, stone, AIR, stone, null, gold]) {
    for (const region of [
      { min: [-17, -1, -16], max: [2, 2, 19] },
      { min: [-16, -18, -15], max: [1, 18, -14] },
      { min: [15, -16, 0], max: [17, 17, 1] },
      { min: [-1, -2, -17], max: [16, 1, 16] },
    ] as Box[]) {
      const { min, max } = region;
      fast.getId(...min);
      fast.fill(region, state);
      for (let x = min[0]; x < max[0]; x++)
        for (let y = min[1]; y < max[1]; y++) for (let z = min[2]; z < max[2]; z++) slow.set(x, y, z, state);
      assert.deepEqual(fast.snapshot(), slow.snapshot());
      assert.equal(fast.touched(min[0], min[2]), slow.touched(min[0], min[2]));
    }
  }
});

test('conditional paint selects against the original model across sparse pages and sign bits', () => {
  const box: Box = { min: [-5, -2, -31], max: [7, 8, 69] };
  const fast = new Structure(),
    slow = new Structure();
  const chosen = new Set([0, 31, 32, 63, 4095, 4096, 4127, 11999]);
  let i = 0;
  assert.equal(
    fast.fillWhere(box, AIR, (_, pos) => {
      assert.equal(fast.revision, 0);
      if (!chosen.has(i++)) return false;
      slow.set(...pos, AIR);
      return true;
    }),
    chosen.size,
  );
  assert.deepEqual(fast.snapshot(), slow.snapshot());
});

test('translated components clip in destination space, detach, and restore covered layers on removal', () => {
  const model = new Components();
  const base = new Structure();
  base.fill({ min: [-17, 0, 0], max: [3, 1, 1] }, stone);
  assert.equal(model.replace('base', base), 20);
  const cover = new Structure();
  cover.fill({ min: [0, 0, 0], max: [25, 1, 1] }, gold);
  cover.set(1, 0, 0, AIR);
  const clip: Box = { min: [-16, 0, 0], max: [1, 1, 1] };
  assert.equal(model.replace('cover', cover, { offset: [-17, 0, 0], clip }), 17);
  cover.set(1, 0, 0, gold);
  assert.deepEqual(model.world.get(-16, 0, 0), AIR);
  assert.deepEqual(model.world.get(1, 0, 0), stone);
  assert.deepEqual(model.world.get(-17, 0, 0), stone);
  const replacement = new Structure();
  replacement.fill({ min: [-16, 0, 0], max: [4, 1, 1] }, AIR);
  assert.equal(model.replace('base', replacement), 21);
  assert.deepEqual(model.world.get(0, 0, 0), gold);
  assert.equal(model.world.get(-17, 0, 0), null);
  assert.equal(model.replace('cover', null), 17);
  assert.deepEqual(model.world.get(0, 0, 0), AIR);
  assert.equal(model.replace('cover', null), 0);
  assert.equal(model.compose().inspect().explicitAir, 20);
});

test('direct clone and public snapshot remain independently writable', () => {
  const original = new Structure(false);
  original.set(-1, 15, 16, stone);
  const copy = original.clone();
  assert.equal(copy.trackMeshVersions, false);
  assert.deepEqual(copy.snapshot(), original.snapshot());
  const snap = original.snapshot();
  const restored = Structure.fromSnapshot(snap);
  snap.chunks[0][2].fill(0);
  original.set(-1, 15, 16, AIR);
  assert.deepEqual(copy.get(-1, 15, 16), stone);
  copy.set(-1, 15, 16, gold);
  assert.deepEqual(restored.get(-1, 15, 16), stone);
  assert.ok(copy.touched(-1, 16));
});

test('layout ownership tracks sorted layer indices beyond one byte, boundaries and explicit air', () => {
  const layers: LayoutLayer[] = Array.from({ length: 260 }, (_, i) => ({
    id: `layer-${i}`,
    priority: 259 - i,
    forEachCell(visit) {
      visit(i - 17, 0, -16, i === 0 ? AIR : stone);
    },
  }));
  const model = composeLayout(layers);
  for (let i = 0; i < layers.length; i++) assert.equal(model.ownerAt(i - 17, 0, -16), `layer-${i}`);
  assert.equal(model.ownerAt(-17, 0, -15), null);
  assert.equal(model.ownerAt(-17, 0, 16), null);
  assert.throws(
    () =>
      composeLayout(
        [
          ...layers,
          {
            id: 'last',
            priority: 300,
            forEachCell(visit) {
              visit(-17, 0, -16, stone);
            },
          },
        ],
        { conflict: 'error', trackOwnership: false },
      ),
    /conflicts with "layer-0"/,
  );
});
