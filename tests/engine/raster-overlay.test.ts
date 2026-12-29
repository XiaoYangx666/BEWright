import assert from 'node:assert/strict';
import test from 'node:test';
import { drawOverlay } from '../../packages/raster/src/overlay.js';

function blank(width: number, height: number, fill: [number, number, number] = [245, 245, 245]) {
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) rgb.set(fill, i * 3);
  return rgb;
}

function pixel(rgb: Uint8Array, width: number, x: number, y: number): [number, number, number] {
  const i = (y * width + x) * 3;
  return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!];
}

function changed(rgb: Uint8Array, base: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] !== base[i] || rgb[i + 1] !== base[i + 1] || rgb[i + 2] !== base[i + 2]) count++;
  }
  return count;
}

function hasColorNear(
  rgb: Uint8Array,
  width: number,
  height: number,
  target: [number, number, number],
  tolerance: number,
): boolean {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(rgb, width, x, y);
      if (
        Math.abs(r - target[0]) <= tolerance &&
        Math.abs(g - target[1]) <= tolerance &&
        Math.abs(b - target[2]) <= tolerance
      )
        return true;
    }
  }
  return false;
}

test('draws title, diagnostics, and legend without fully covering the buffer', () => {
  const width = 320;
  const height = 200;
  const rgb = blank(width, height);
  const before = rgb.slice();
  drawOverlay(rgb, width, height, {
    title: 'Demo Hall',
    diagnostics: [{ count: 2 }, { count: 3 }],
    legend: [
      { name: 'oak_planks', color: '#b8945f' },
      { name: 'stone', color: '#808080' },
      { name: 'diamond_block', color: '#5decf5' },
    ],
  });
  assert.ok(changed(rgb, before) > 100);
  assert.ok(hasColorNear(rgb, width, height, [18, 50, 74], 40), 'title text color present');
  assert.ok(hasColorNear(rgb, width, height, [192, 38, 168], 50), 'diagnostic magenta present');
  assert.ok(hasColorNear(rgb, width, height, [93, 236, 245], 25), 'legend swatch color present');
  // Panels are semi-transparent, so the untouched model/background remains visible.
  assert.ok(changed(rgb, before) < width * height * 0.8);
  // Lower-case and upper-case glyphs differ.
  const upper = blank(160, 80);
  const lower = blank(160, 80);
  drawOverlay(upper, 160, 80, { title: 'A' });
  drawOverlay(lower, 160, 80, { title: 'a' });
  assert.notDeepEqual(upper.slice(0, 120 * 3 * 20), lower.slice(0, 120 * 3 * 20));
});

test('clips safely for tiny and invalid buffers', () => {
  for (const [w, h] of [
    [1, 1],
    [4, 3],
    [16, 12],
    [40, 20],
    [0, 10],
    [10, 0],
  ]) {
    const rgb = blank(w, h);
    assert.doesNotThrow(() =>
      drawOverlay(rgb, w, h, {
        title: 'Very Long Title 1234567890',
        diagnostics: [{ count: 999 }],
        legend: Array.from({ length: 8 }, (_, i) => ({ name: `item_${i}`, color: i % 2 ? '#abc' : 'rgb(10, 20, 30)' })),
      }),
    );
    assert.equal(rgb.length, w * h * 3);
  }
  // Truncated buffer must not throw or write past its bounds.
  const short = new Uint8Array(15);
  assert.doesNotThrow(() => drawOverlay(short, 100, 100, { title: 'x' }));
});

test('legend is capped to half the frame height and non-ASCII is tolerated', () => {
  const width = 120;
  const height = 60;
  const rgb = blank(width, height, [10, 20, 30]);
  const before = rgb.slice();
  drawOverlay(rgb, width, height, {
    title: '标题 fallback?',
    legend: Array.from({ length: 30 }, (_, i) => ({ name: `entry_${i}`, color: '#ff0000' })),
  });
  let topChanged = Infinity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(rgb, width, x, y);
      if (r !== 10 || g !== 20 || b !== 30) {
        topChanged = Math.min(topChanged, y);
      }
    }
  }
  assert.ok(Number.isFinite(topChanged));
  // Top half stays visible; legend occupies at most the bottom half.
  let topHalfChanged = 0;
  for (let y = 0; y < height / 2; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (rgb[i] !== before[i] || rgb[i + 1] !== before[i + 1] || rgb[i + 2] !== before[i + 2]) topHalfChanged++;
    }
  }
  assert.ok(topHalfChanged < (width * height) / 4, 'legend does not cover the whole frame');
});
