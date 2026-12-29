import test from 'node:test';
import assert from 'node:assert/strict';
import { rasterize, type RasterMesh, type RasterOptions } from '@bewright/raster';
import { QUAD_STRIDE } from '@bewright/preview';

const scene: RasterOptions = {
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  width: 32,
  height: 32,
  view: 'front',
  background: '#000000',
};

const empty = () => new Float32Array();

function mesh(parts: Partial<RasterMesh> = {}): RasterMesh {
  return {
    positions: empty(),
    colors: empty(),
    lights: empty(),
    skies: empty(),
    translucentPositions: empty(),
    translucentColors: empty(),
    translucentLights: empty(),
    translucentSkies: empty(),
    translucentAlphas: empty(),
    ...parts,
  };
}

function transparentPane(z: number, color: number[], alpha = 0.5): RasterMesh {
  const positions = new Float32Array([-1, -1, z, 1, -1, z, 1, 1, z, -1, -1, z, 1, 1, z, -1, 1, z]);
  const colors = new Float32Array(Array.from({ length: 6 }, () => color).flat());
  const light = new Float32Array(6).fill(1);
  return mesh({
    translucentPositions: positions,
    translucentColors: colors,
    translucentLights: light,
    translucentSkies: light.slice(),
    translucentAlphas: new Float32Array(6).fill(alpha),
  });
}

// Normal +3 is a +Z face: corners() emits (-1,-1), (1,-1), (1,1), (-1,1).
function compactPane(faces: Float32Array, at: number, z: number, color: number[], light: number, alpha: number) {
  faces.set([-1, -1, z, 1, 1, z, 3, ...color, light, 1, alpha], at);
}

function paneTriangles(z: number, color: number[], light: number, alpha: number) {
  const positions = [-1, -1, z, 1, -1, z, 1, 1, z, -1, -1, z, 1, 1, z, -1, 1, z];
  const colors = Array.from({ length: 6 }, () => color).flat();
  return { positions, colors, lights: Array(6).fill(light), skies: Array(6).fill(1), alphas: Array(6).fill(alpha) };
}

function pixel(rgb: Uint8Array, x = 16, y = 16) {
  const i = (32 * y + x) * 3;
  return Array.from(rgb.slice(i, i + 3));
}

test('equal-distance transparent triangles keep insertion order for raw and compact inputs', () => {
  const red = [1, 0, 0];
  const blue = [0, 0, 1];
  const rawOrder = rasterize([transparentPane(0, red), transparentPane(0, blue)], scene).rgb;
  const rawReverse = rasterize([transparentPane(0, blue), transparentPane(0, red)], scene).rgb;
  const faces = new Float32Array(2 * QUAD_STRIDE);
  compactPane(faces, 0, 0, red, 1, 0.5);
  compactPane(faces, QUAD_STRIDE, 0, blue, 1, 0.5);
  const compactOrder = rasterize([{ faces }], scene).rgb;
  const reversed = new Float32Array(2 * QUAD_STRIDE);
  reversed.set(faces.subarray(QUAD_STRIDE));
  reversed.set(faces.subarray(0, QUAD_STRIDE), QUAD_STRIDE);
  assert.deepEqual(pixel(rawOrder), [64, 0, 128]);
  assert.deepEqual(pixel(rawReverse), [128, 0, 64]);
  assert.deepEqual(compactOrder, rawOrder);
  assert.deepEqual(rasterize([{ faces: reversed }], scene).rgb, rawReverse);
});

test('transparent gradient lighting and alpha match opaque shading', () => {
  // One triangle with distinct per-vertex colour, block light, sky light and alpha.
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
  const colors = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const lights = new Float32Array([0.1, 0.7, 0.3]);
  const skies = new Float32Array([0.9, 0.2, 0.6]);
  const opaque = mesh({ positions, colors, lights, skies });
  const translucent = (alpha: number) =>
    mesh({
      translucentPositions: positions,
      translucentColors: colors,
      translucentLights: lights,
      translucentSkies: skies,
      translucentAlphas: new Float32Array(3).fill(alpha),
    });
  const lighting = { ambient: 0.25, exposure: 1.1, curve: 1.3, day: 0.8 };
  const solid = rasterize([opaque], { ...scene, lighting }).rgb;
  const translucentRgb = rasterize([translucent(1)], { ...scene, lighting }).rgb;
  assert.ok(solid.some(Boolean));
  assert.deepEqual(translucentRgb, solid);
  const blended = rasterize([translucent(0.5)], { ...scene, lighting }).rgb;
  for (let i = 0; i < blended.length; i++) assert.ok(Math.abs(blended[i] - solid[i] * 0.5) <= 0.5);
  // Transparent gradient values are not constant across the face.
  const shades = new Set<string>();
  for (let i = 0; i < solid.length; i += 3)
    if (solid[i] || solid[i + 1] || solid[i + 2]) shades.add(`${solid[i]},${solid[i + 1]},${solid[i + 2]}`);
  assert.ok(shades.size > 1);
});

test('perspective near-plane clipping preserves transparent gradient pixels', () => {
  const positions = new Float32Array([-0.5, -0.5, 1, 0.5, -0.5, 1, 0, 0.5, 2.2]);
  const colors = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const lights = new Float32Array([0.2, 0.8, 0.5]);
  const skies = new Float32Array([0.6, 0.3, 0.9]);
  const opaque = mesh({ positions, colors, lights, skies });
  const translucent = mesh({
    translucentPositions: positions,
    translucentColors: colors,
    translucentLights: lights,
    translucentSkies: skies,
    translucentAlphas: new Float32Array(3).fill(1),
  });
  const perspective: RasterOptions = { ...scene, eye: [0, 0, 2], target: [0, 0, 0] };
  const solid = rasterize([opaque], perspective).rgb;
  assert.ok(solid.some(Boolean));
  assert.deepEqual(rasterize([translucent], perspective).rgb, solid);

  // A compact transparent quad cut by the near plane agrees with its raw triangles.
  const faces = new Float32Array(QUAD_STRIDE);
  compactPane(faces, 0, 1, [1, 0, 0], 1, 0.5);
  const raw = transparentPane(1, [1, 0, 0]);
  const tilted: RasterOptions = { ...scene, eye: [0.2, 0.3, 1.05], target: [0, 0, 0], fit: 'geometry' };
  assert.deepEqual(rasterize([{ faces }], tilted).rgb, rasterize([raw], tilted).rgb);
});

test('transparent depth tests against opaque geometry regardless of distance', () => {
  const opaqueRed = mesh({
    positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]),
    colors: new Float32Array(Array.from({ length: 6 }, () => [1, 0, 0]).flat()),
    lights: new Float32Array(6).fill(1),
    skies: new Float32Array(6).fill(1),
  });
  const behind = transparentPane(-1, [0, 0, 1], 0.5);
  const front = transparentPane(1, [0, 1, 0], 0.5);
  assert.deepEqual(pixel(rasterize([opaqueRed, behind], scene).rgb), [255, 0, 0]);
  assert.deepEqual(pixel(rasterize([opaqueRed, front], scene).rgb), [128, 128, 0]);
});

test('global transparent sorting spans many compact blocks and matches raw geometry', () => {
  const count = 300; // 600 triangles, crossing the 512-triangle storage block.
  const faces = new Float32Array(count * QUAD_STRIDE);
  const rawParts = {
    positions: [] as number[],
    colors: [] as number[],
    lights: [] as number[],
    skies: [] as number[],
    alphas: [] as number[],
  };
  for (let i = 0; i < count; i++) {
    const z = -0.98 + (1.96 * i) / (count - 1);
    const color = [((i * 37) % 101) / 100, ((i * 53) % 97) / 96, ((i * 71) % 89) / 88];
    const light = ((i * 17) % 23) / 22;
    const alpha = 0.15 + ((i * 11) % 13) / 100;
    compactPane(faces, i * QUAD_STRIDE, z, color, light, alpha);
  }
  // Raw triangles arrive in the opposite chunk order; distinct depths must sort identically.
  for (let i = count - 1; i >= 0; i--) {
    const z = -0.98 + (1.96 * i) / (count - 1);
    const color = [((i * 37) % 101) / 100, ((i * 53) % 97) / 96, ((i * 71) % 89) / 88];
    const light = ((i * 17) % 23) / 22;
    const alpha = 0.15 + ((i * 11) % 13) / 100;
    const pane = paneTriangles(z, color, light, alpha);
    rawParts.positions.push(...pane.positions);
    rawParts.colors.push(...pane.colors);
    rawParts.lights.push(...pane.lights);
    rawParts.skies.push(...pane.skies);
    rawParts.alphas.push(...pane.alphas);
  }
  const raw = mesh({
    translucentPositions: new Float32Array(rawParts.positions),
    translucentColors: new Float32Array(rawParts.colors),
    translucentLights: new Float32Array(rawParts.lights),
    translucentSkies: new Float32Array(rawParts.skies),
    translucentAlphas: new Float32Array(rawParts.alphas),
  });
  const sceneBoth: RasterOptions = { ...scene, width: 16, height: 16 };
  const compactResult = rasterize([{ faces }], sceneBoth);
  const rawResult = rasterize([raw], sceneBoth);
  assert.equal(compactResult.triangles, 600);
  assert.deepEqual(compactResult.rgb, rawResult.rgb);
  assert.ok(compactResult.rgb.some(Boolean));
});
