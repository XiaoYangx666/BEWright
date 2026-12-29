import test from 'node:test';
import assert from 'node:assert/strict';
import { createRasterSession, rasterize, type RasterMesh, type RasterOptions } from '@bewright/raster';
import { Structure, block } from '@bewright/core';
import { mesh, packMeshData, unpackMeshData, QuadWriter, QUAD_STRIDE } from '@bewright/preview';
import { minecraftBlock } from '@bewright/blocks';

const options: RasterOptions = {
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  width: 64,
  height: 64,
  view: 'front',
  background: '#000',
};

test('compact faces match expanded geometry and lighting, including clipped transparent panes', () => {
  const world = new Structure();
  world.fill({ min: [-2, -1, -2], max: [3, 0, 3] }, minecraftBlock('stone'));
  world.set(1, 0, 1, minecraftBlock('stone_brick_stairs'));
  world.set(-1, 0, 1, minecraftBlock('glass'));
  world.set(1, 0, -1, minecraftBlock('water'));
  const light = { at: (x: number) => Math.abs(x) + 1, skyAt: () => 9 };
  const expanded = mesh(world, undefined, undefined, {}, light);
  const writer = new QuadWriter();
  const summary = mesh(world, undefined, undefined, {}, light, undefined, writer);
  const compact = writer.finishMesh();
  assert.equal(compact.faces.length, expanded.quads * QUAD_STRIDE);
  assert.equal(summary.positions.length + summary.translucentPositions.length, 0);
  assert.equal(summary.translucentQuads, expanded.translucentQuads);
  for (const view of ['iso', 'front', 'top', 'side', 'inside']) {
    const scene: RasterOptions = {
      ...options,
      view,
      fit: 'geometry',
      supersample: 2,
      ...(view === 'inside'
        ? { eye: [-0.5, 0.55, 1.92] as [number, number, number], target: [0.8, 0.3, 0] as [number, number, number] }
        : {}),
    };
    const expected = rasterize([expanded], scene);
    const actual = rasterize([compact], scene);
    assert.equal(actual.triangles, expected.triangles);
    assert.ok(Buffer.compare(expected.rgb, actual.rgb) === 0, view);
  }
});

function pane(z: number, color: number[], glass = false): RasterMesh {
  const empty = new Float32Array();
  const positions = new Float32Array([-1, -1, z, 1, -1, z, 1, 1, z, -1, -1, z, 1, 1, z, -1, 1, z]);
  const colors = new Float32Array(Array(6).fill(color).flat());
  const light = new Float32Array(6).fill(1);
  return {
    positions: glass ? empty : positions,
    colors: glass ? empty : colors,
    lights: glass ? empty : light,
    skies: glass ? empty : light,
    translucentPositions: glass ? positions : empty,
    translucentColors: glass ? colors : empty,
    translucentLights: glass ? light : empty,
    translucentSkies: glass ? light.slice() : empty,
    translucentAlphas: glass ? new Float32Array(6).fill(0.5) : empty,
  };
}

function pixel(rgb: Uint8Array, x = 32, y = 32) {
  const i = (64 * y + x) * 3;
  return Array.from(rgb.slice(i, i + 3));
}

test('opaque depth and global glass order are independent of chunk order, including diagonal seams', () => {
  const panes = [
    pane(0.8, [1, 0, 0], true),
    pane(-0.4, [1, 1, 1], true),
    pane(0.3, [0, 1, 0], true),
    pane(0, [0, 0, 1]),
    pane(-1, [1, 0, 0]),
  ];
  const result = rasterize(panes, options);
  assert.equal(result.triangles, 10);
  assert.deepEqual(result.rgb, rasterize(panes.reverse(), options).rgb);
  for (let i = 8; i < 56; i++) assert.deepEqual(pixel(result.rgb, i, 63 - i), [128, 64, 64]);
});

test('geometry fitting includes translucent-only chunks and lights obey day and exposure', () => {
  const glass = pane(0, [1, 0, 0], true);
  for (let i = 0; i < glass.translucentPositions.length; i += 3) glass.translucentPositions[i] += 40;
  glass.translucentLights.fill(0);
  const scene = { ...options, fit: 'geometry' as const };
  assert.deepEqual(pixel(rasterize([glass], scene).rgb), [128, 0, 0]);
  assert.deepEqual(pixel(rasterize([glass], { ...scene, lighting: { day: 0, ambient: 0 } }).rgb), [0, 0, 0]);
  assert.deepEqual(pixel(rasterize([glass], { ...scene, lighting: { exposure: 0 } }).rgb), [0, 0, 0]);
});

test('perspective clips triangles crossing the eye, near and far planes before projection', () => {
  const scene: RasterOptions = { ...options, eye: [0, 0, 2], target: [0, 0, 0] };
  for (const z of [2.1, 1.99, -100001]) {
    assert.ok(!rasterize([pane(z, [1, 0, 0])], scene).rgb.some(Boolean));
  }
  const crossing = pane(1, [1, 0, 0]);
  crossing.positions.set([-0.5, -0.5, 1, 0.5, -0.5, 1, 0, 0.5, 2.2, 0, 0, 3, 0, 0, 3, 0, 0, 3]);
  const { rgb } = rasterize([crossing], scene);
  assert.deepEqual(pixel(rgb), [255, 0, 0]);
  assert.deepEqual(pixel(rgb, 32, 63), [0, 0, 0]);
});

test('perspective interpolation weights linear colors by reciprocal distance', () => {
  const triangle = pane(0, [0, 0, 0]);
  triangle.positions.set([-0.5, -0.5, 1, 0.5, -0.5, 1, 0, 1, 0, 0, 0, 3, 0, 0, 3, 0, 0, 3]);
  triangle.colors[6] = 1;
  const { rgb } = rasterize([triangle], { ...options, eye: [0, 0, 2], target: [0, 0, 0] });
  // At the centre, the far vertex contributes ~1/3, not 1/2, before sRGB encoding.
  assert.ok(Math.abs(pixel(rgb)[0] - 156) < 4);
});

test('packed and raw negative-origin geometry agree for standard views and SSAA', () => {
  const world = new Structure();
  world.set(-1, 0, 0, block('minecraft:stone'));
  const data = mesh(world);
  const origin = [-16, 0, 0];
  const unpacked = unpackMeshData(packMeshData(data, origin), origin);
  for (const view of ['iso', 'side', 'top', 'front']) {
    const scene = { ...options, view, fit: 'geometry' as const, supersample: 2 as const };
    const result = rasterize([data], scene);
    assert.ok(pixel(result.rgb).some(Boolean));
    assert.deepEqual(result.rgb, rasterize([unpacked], scene).rgb);
  }
});

test('markers remain visible through geometry and excessive allocations fail early', () => {
  const scene = { ...options, markers: [{ bounds: options.bounds, color: '#ff3159' }] };
  const rgb = rasterize([pane(1, [0, 0, 1])], scene).rgb;
  assert.ok(rgb.some((n, i) => i % 3 === 0 && n === 255 && rgb[i + 1] === 49 && rgb[i + 2] === 89));
  assert.throws(() => rasterize([], { ...options, width: 1e10 }), /size/);
  assert.throws(() => rasterize([], { ...options, background: 'not-a-color' }), /background/);
  assert.equal(rasterize([], { ...options, background: 'red' }).rgb[0], 255);
});

test('streaming packed chunks match expanded and unpacked rasterization across poses and lighting', () => {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 2, 4] }, minecraftBlock('stone'));
  world.set(1, 2, 1, minecraftBlock('oak_stairs', { weirdo_direction: 1 }));
  world.set(2, 2, 2, minecraftBlock('glass'));
  world.set(3, 2, 3, minecraftBlock('water'));
  world.set(0, 1, 0, minecraftBlock('glowstone'));
  const light = { at: (x: number, y: number) => Math.max(0, 10 - (x + y)), skyAt: () => 12 };
  const data = mesh(world, undefined, undefined, {}, light);
  const origin = [0, 0, 0];
  const packed = packMeshData(data, origin);
  const unpacked = unpackMeshData(packed, origin);
  for (const scene of [
    { ...options, view: 'iso', fit: 'bounds' as const },
    { ...options, view: 'front', fit: 'bounds' as const, supersample: 2 as const },
    { ...options, eye: [7, 6, 9] as [number, number, number], target: [2, 1, 2] as [number, number, number] },
  ]) {
    const expected = rasterize([unpacked], scene);
    const session = createRasterSession(scene);
    session.pushPacked(packed, origin);
    const actual = session.finish();
    assert.equal(actual.triangles, expected.triangles);
    assert.equal(actual.drawCalls, expected.drawCalls);
    assert.ok(Buffer.compare(expected.rgb, actual.rgb) === 0, 'packed streaming must match expanded geometry');
    const direct = rasterize([data], scene);
    assert.ok(Buffer.compare(expected.rgb, direct.rgb) === 0, 'unpacked packed data must match source mesh');
  }
});

test('streaming raster session matches batch rasterize and rejects fit: geometry without eye', () => {
  const panes = [pane(0.8, [1, 0, 0], true), pane(-0.4, [1, 1, 1], true), pane(0, [0, 0, 1]), pane(-1, [1, 0, 0])];
  assert.throws(() => createRasterSession({ ...options, fit: 'geometry' }), /fit: "bounds"/);
  for (const scene of [
    { ...options, fit: 'bounds' as const, supersample: 2 as const },
    { ...options, eye: [0, 0.3, 2.5] as [number, number, number], target: [0, 0, 0] as [number, number, number] },
  ]) {
    const expected = rasterize(panes, scene);
    const session = createRasterSession(scene);
    for (const chunk of panes) session.push(chunk);
    const actual = session.finish();
    assert.equal(actual.triangles, expected.triangles);
    assert.equal(actual.drawCalls, expected.drawCalls);
    assert.ok(Buffer.compare(expected.rgb, actual.rgb) === 0);
  }
});
