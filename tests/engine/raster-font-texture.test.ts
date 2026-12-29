import test from 'node:test';
import assert from 'node:assert/strict';
import { encode } from 'fast-png';
import { rasterize, type RasterOptions } from '@bewright/raster';
import { drawOverlay } from '../../packages/raster/src/overlay.js';
import type { TextureBatch } from '@bewright/preview';

const baseScene: RasterOptions = {
  width: 32,
  height: 32,
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  view: 'front',
  fit: 'geometry',
  background: '#000000',
};

function pngDataUrl(width: number, height: number, rgba: Uint8Array): string {
  const png = encode({ width, height, data: rgba, channels: 4, depth: 8 });
  return `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
}

function material(
  png: string,
  mode: 'opaque' | 'cutout' | 'blend' = 'opaque',
  repeat = false,
): TextureBatch['material'] {
  return {
    texture: { id: `fixture-${png.length}-${mode}-${repeat}`, pixels: { png } },
    mode,
    repeat,
  };
}

function quad(
  mat: TextureBatch['material'],
  positions: number[] = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0],
  uvs: number[] = [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1],
): TextureBatch {
  return {
    material: mat,
    positions,
    uvs,
    shades: ones(6),
    lights: ones(6),
    skies: ones(6),
  };
}

function ones(count: number, value = 1): number[] {
  return Array.from({ length: count }, () => value);
}

function pixel(rgb: Uint8Array, width: number, x: number, y: number) {
  const i = (y * width + x) * 3;
  return Array.from(rgb.slice(i, i + 3));
}

function quadColor(colors: [number[], number[], number[], number[]]): string {
  const rgba = new Uint8Array(16);
  // Top-left, top-right, bottom-left, bottom-right.
  colors.forEach((color, index) => rgba.set(color, index * 4));
  return pngDataUrl(2, 2, rgba);
}

test('Chinese overlay text draws distinct glyphs without a browser and keeps legend bounds', () => {
  const width = 240;
  const height = 90;
  const first = new Uint8Array(width * height * 3).fill(245);
  const second = first.slice();
  drawOverlay(first, width, height, { title: '石厅' });
  drawOverlay(second, width, height, { title: '石厅 A' });
  const ink = (rgb: Uint8Array) => {
    let count = 0;
    for (let i = 0; i < rgb.length; i += 3) if (rgb[i]! < 220) count++;
    return count;
  };
  assert.ok(ink(first) > 20, 'CJK glyphs produce visible ink');
  assert.ok(ink(second) > ink(first), 'mixed ASCII follows CJK text');
  assert.notDeepEqual(first, second);
  const other = new Uint8Array(width * height * 3).fill(245);
  drawOverlay(other, width, height, { title: '木楼' });
  assert.notDeepEqual(first, other, 'different characters produce different shapes');
  const legend = new Uint8Array(120 * 60 * 3).fill(30);
  drawOverlay(legend, 120, 60, { legend: [{ name: '石英块', color: '#ff0000' }] });
  assert.ok(legend.some((value, index) => index % 3 === 1 && value > 100));
});

test('opaque texture sampling preserves orientation, sRGB and lighting', () => {
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const blue = [0, 0, 255, 255];
  const white = [255, 255, 255, 255];
  const data = quadColor([red, green, blue, white]);
  const batch = quad(material(data));
  const output = rasterize([], { ...baseScene, textures: [batch] });
  assert.equal(output.triangles, 2);
  assert.equal(output.drawCalls, 1);
  // Screen top-left samples the image top-left because mesh V increases upward.
  assert.deepEqual(pixel(output.rgb, 32, 8, 8), [255, 0, 0]);
  assert.deepEqual(pixel(output.rgb, 32, 24, 8), [0, 255, 0]);
  assert.deepEqual(pixel(output.rgb, 32, 8, 24), [0, 0, 255]);
  assert.deepEqual(pixel(output.rgb, 32, 24, 24), [255, 255, 255]);

  const dim = rasterize([], {
    ...baseScene,
    lighting: { ambient: 0, exposure: 0.5, curve: 1, day: 0 },
    textures: [quad(material(quadColor([white, white, white, white])))],
  });
  assert.deepEqual(pixel(dim.rgb, 32, 16, 16), [188, 188, 188]);
  const tiled = rasterize([], {
    ...baseScene,
    textures: [quad(material(data, 'opaque', true), undefined, [0, 0, 2, 0, 2, 2, 0, 0, 2, 2, 0, 2])],
  });
  assert.deepEqual(pixel(tiled.rgb, 32, 8, 8), pixel(output.rgb, 32, 8, 8));
  assert.deepEqual(pixel(tiled.rgb, 32, 16, 16), [255, 0, 0]);
});

test('cutout discards low alpha and blend composites in global depth order with plain glass', () => {
  const transparent = [255, 0, 0, 64];
  const cutout = rasterize([], {
    ...baseScene,
    textures: [quad(material(quadColor([transparent, transparent, transparent, transparent]), 'cutout'))],
  });
  assert.deepEqual(pixel(cutout.rgb, 32, 16, 16), [0, 0, 0]);
  const blend = rasterize([], {
    ...baseScene,
    textures: [quad(material(quadColor([transparent, transparent, transparent, transparent]), 'blend'))],
  });
  assert.deepEqual(pixel(blend.rgb, 32, 16, 16), [64, 0, 0]);

  // Raw translucent red at z=1 overlays textured blue at z=0; the far-to-near
  // global order must put the blue texture behind the red pane.
  const blueTexture = [0, 0, 255, 128];
  const pane: TextureBatch = quad(
    material(quadColor([blueTexture, blueTexture, blueTexture, blueTexture]), 'blend'),
    [-1, -1, -0.5, 1, -1, -0.5, 1, 1, -0.5, -1, -1, -0.5, 1, 1, -0.5, -1, 1, -0.5],
  );
  const glass = {
    positions: new Float32Array(0),
    colors: new Float32Array(0),
    lights: new Float32Array(0),
    skies: new Float32Array(0),
    translucentPositions: new Float32Array([-1, -1, 0.5, 1, -1, 0.5, 1, 1, 0.5, -1, -1, 0.5, 1, 1, 0.5, -1, 1, 0.5]),
    translucentColors: new Float32Array(Array.from({ length: 6 }, () => [1, 0, 0]).flat()),
    translucentLights: new Float32Array(6).fill(1),
    translucentSkies: new Float32Array(6).fill(1),
    translucentAlphas: new Float32Array(6).fill(0.5),
  };
  const mixed = rasterize([glass], { ...baseScene, textures: [pane] });
  // Thrown-away depth: both translucent layers affect the pixel. Blue first,
  // then 50% red over it: red = 128, blue = 32.
  const [r, g, b] = pixel(mixed.rgb, 32, 16, 16);
  assert.ok(r! > 100 && g === 0 && b! > 0 && b! <= 80);
});

test('CSS background shorthands and arbitrary SSAA work in the CPU renderer', () => {
  const red = rasterize([], { ...baseScene, width: 4, height: 4, background: 'rgb(255, 0, 0)', supersample: 2 });
  assert.deepEqual(pixel(red.rgb, 4, 2, 2), [255, 0, 0]);
  assert.throws(() => rasterize([], { ...baseScene, background: 'nonsense' }), /background/);
});
