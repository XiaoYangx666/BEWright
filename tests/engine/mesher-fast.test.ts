import test from 'node:test';
import assert from 'node:assert/strict';
import { Structure, type Box } from '@bewright/core';
import { minecraftBlock } from '@bewright/blocks';
import { mesh, QuadWriter, QUAD_STRIDE } from '@bewright/preview';

const stone = minecraftBlock('stone');
const slab = minecraftBlock('oak_slab', { 'minecraft:vertical_half': 'bottom' });
const stairs = minecraftBlock('oak_stairs', { weirdo_direction: 1 });
const water = minecraftBlock('water');
const glass = minecraftBlock('glass');

const quadSummary = (
  world: Structure,
  region?: Box,
  light?: { at(x: number, y: number, z: number): number; skyAt(x: number, y: number, z: number): number },
) => {
  const writer = new QuadWriter();
  const data = mesh(world, region, undefined, {}, light, undefined, writer);
  return { data, faces: writer.finishMesh().faces };
};

test('greedy masks merge equal faces, split on light, and preserve rectangle order', () => {
  const world = new Structure();
  world.set(0, 0, 0, stone);
  world.set(1, 0, 0, stone);

  const flat = quadSummary(world);
  assert.equal(flat.data.quads, 6, 'two adjacent cubes merge into six faces');
  assert.equal(flat.faces.length, 6 * QUAD_STRIDE);

  const splitLight = { at: (x: number, y: number) => (y === 1 && x === 1 ? 15 : 0), skyAt: () => 15 };
  const lit = quadSummary(world, undefined, splitLight);
  assert.equal(lit.data.quads, 7, 'differing top-face light prevents merging that rectangle');
  let fullBright = 0;
  for (let i = 0; i < lit.faces.length; i += QUAD_STRIDE) if (lit.faces[i + 10] === 1) fullBright++;
  assert.equal(fullBright, 1, 'only the single lit top face is full-bright');
});

test('cross-chunk culling covers both signs of every axis including negative coordinates', () => {
  const keyOf = (v: [number, number, number]) => v.map((n) => Math.floor(n / 16)).join(',');
  for (let d = 0; d < 3; d++) {
    for (const base of [-1, 15]) {
      const world = new Structure();
      const p: [number, number, number] = [0, 0, 0];
      const q: [number, number, number] = [0, 0, 0];
      p[d] = base;
      q[d] = base + 1;
      world.set(...p, stone);
      world.set(...q, stone);

      const whole = quadSummary(world);
      assert.equal(whole.data.quads, 10, `axis ${d} base ${base}: seam faces are culled across chunks`);
      assert.equal(mesh(world, undefined, keyOf(p)).quads, 5, 'chunk-local mesh culls a positive neighbour');
      assert.equal(mesh(world, undefined, keyOf(q)).quads, 5, 'chunk-local mesh culls a negative neighbour');

      const isolated = new Structure();
      isolated.set(...q, stone);
      assert.equal(mesh(isolated, undefined, keyOf(q)).quads, 6, 'without the neighbour all six faces remain');
    }
  }
});

test('region clipping matches a world containing only the sliced cells and skips empty chunks', () => {
  const full = new Structure();
  full.fill({ min: [-2, 0, -2], max: [18, 4, 18] }, stone);
  const region: Box = { min: [-2, 1, -2], max: [18, 2, 18] };
  const clipped = mesh(full, region, undefined, {}, { at: () => 4, skyAt: () => 12 });

  const sliced = new Structure();
  sliced.fill(region, stone);
  const expected = mesh(sliced, region, undefined, {}, { at: () => 4, skyAt: () => 12 });
  for (const key of [
    'positions',
    'colors',
    'lights',
    'skies',
    'translucentPositions',
    'translucentColors',
    'translucentLights',
    'translucentSkies',
    'translucentAlphas',
  ] as const)
    assert.deepEqual(clipped[key], expected[key], key);
  assert.equal(clipped.quads, expected.quads);

  const empty = new Structure();
  empty.set(100, 100, 100, stone);
  assert.equal(mesh(empty, { min: [0, 0, 0], max: [16, 16, 16] }).quads, 0, 'outside chunks are skipped');
  assert.equal(quadSummary(empty).data.quads, 6, 'sparse non-empty chunks still mesh');
});

test('special voxels keep emitting after greedy faces and retain transparency and diagnostics', () => {
  const world = new Structure();
  world.set(1, 1, 1, slab);
  world.set(0, 0, 0, stone);
  world.set(2, 0, 2, glass);
  world.set(3, 0, 3, water);
  world.set(4, 0, 4, water);
  world.set(5, 0, 5, stairs);

  const { data, faces } = quadSummary(world);
  assert.ok(data.quads > 12, 'greedy and special faces are all emitted');
  assert.ok(data.translucentQuads > 0, 'glass and water stay translucent');
  assert.equal(faces.length, data.quads * QUAD_STRIDE);

  // Compact faces begin with the greedy cube's six faces, before any special
  // voxel seen earlier in cell order.
  for (let q = 0; q < 6; q++) {
    const i = q * QUAD_STRIDE;
    assert.ok(faces[i]! <= 1 && faces[i + 1]! <= 1 && faces[i + 2]! <= 1, `quad ${q} is from the stone cube`);
    assert.ok(faces[i + 3]! <= 1 && faces[i + 4]! <= 1 && faces[i + 5]! <= 1, `quad ${q} stays on the cube`);
  }
  assert.deepEqual(data.diagnostics, []);
});
