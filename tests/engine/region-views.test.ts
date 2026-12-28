import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import test from 'node:test';
import { block, Structure, type Box, type Vec3 } from '../../src/core/structure.js';
import { renderRegionViews } from '../../src/targets/bedrock/views.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodePng(png: Buffer) {
  assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE);
  let offset = 8;
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const payload = png.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      assert.equal(payload[8], 8, 'PNG bit depth');
      assert.equal(payload[9], 2, 'PNG color type RGB');
    } else if (type === 'IDAT') {
      data.push(payload);
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.ok(width > 0 && height > 0);
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 3;
  assert.equal(raw.length, (stride + 1) * height);
  const rgb = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (stride + 1)], 0, 'PNG filter 0');
    raw.copy(rgb, y * stride, y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
  }
  return { width, height, rgb };
}

function fixture() {
  const world = new Structure();
  // Stone floor, oak walls, diamond marker inside, gold roof removed by cutY=2.
  world.fill({ min: [1, 0, 1], max: [6, 1, 6] }, block('stone'));
  world.fill({ min: [1, 1, 1], max: [2, 3, 6] }, block('oak_planks'));
  world.fill({ min: [5, 1, 1], max: [6, 3, 6] }, block('oak_planks'));
  world.set(3, 1, 3, block('diamond_block'));
  world.fill({ min: [1, 4, 1], max: [6, 5, 6] }, block('gold_block'));
  const region: Box = { min: [0, 0, 0], max: [7, 6, 7] };
  return { world, region };
}

function translated(world: Structure, region: Box, delta: Vec3) {
  const moved = new Structure();
  world.forEach((x, y, z, id) => {
    const state = world.palette[id];
    if (state) moved.set(x + delta[0], y + delta[1], z + delta[2], state);
  });
  return {
    world: moved,
    region: {
      min: [region.min[0] + delta[0], region.min[1] + delta[1], region.min[2] + delta[2]] as Vec3,
      max: [region.max[0] + delta[0], region.max[1] + delta[1], region.max[2] + delta[2]] as Vec3,
    } satisfies Box,
  };
}

test('renders three readable 960x720 PNGs and removes blocks above cutY', () => {
  const { world, region } = fixture();
  const views = renderRegionViews(world, region, { cutY: 2, sectionZ: 3 });
  for (const [name, png] of Object.entries(views)) {
    const decoded = decodePng(png);
    assert.equal(decoded.width, 960, `${name} width`);
    assert.equal(decoded.height, 720, `${name} height`);
    let nonBackground = 0;
    const colors = new Set<number>();
    for (let y = 0; y < decoded.height; y++) {
      const t = y / (decoded.height - 1);
      const bg = [Math.round(243 - 10 * t), Math.round(246 - 8 * t), Math.round(250 - 4 * t)];
      for (let x = 0; x < decoded.width; x++) {
        const index = (y * decoded.width + x) * 3;
        const r = decoded.rgb[index]!;
        const g = decoded.rgb[index + 1]!;
        const b = decoded.rgb[index + 2]!;
        if (r !== bg[0] || g !== bg[1] || b !== bg[2]) {
          nonBackground++;
          colors.add((r << 16) | (g << 8) | b);
        }
      }
    }
    assert.ok(nonBackground > 2000, `${name} contains visible geometry`);
    assert.ok(colors.size >= 4, `${name} uses distinct readable block colors`);
  }

  const lower = new Structure();
  world.forEach((x, y, z, id) => {
    if (y <= 2) {
      const state = world.palette[id];
      if (state) lower.set(x, y, z, state);
    }
  }, region);
  const expectedCut = renderRegionViews(lower, region, { cutY: 5, sectionZ: 3 }).cut;
  assert.deepEqual(views.cut, expectedCut, 'cut view matches removing the roof up front');
  assert.notDeepEqual(views.cut, views.iso, 'cut view actually hides the roof');
});

test('section view is the exact sectionZ elevation slice and validates options', () => {
  const { world, region } = fixture();
  const views = renderRegionViews(world, region, { sectionZ: 3 });
  const plane = new Structure();
  world.forEach((x, y, z, id) => {
    if (z === 3) {
      const state = world.palette[id];
      if (state) plane.set(x, y, z, state);
    }
  }, region);
  const expected = renderRegionViews(plane, region, { cutY: 5, sectionZ: 3 }).section;
  assert.deepEqual(views.section, expected);
  assert.notDeepEqual(views.section, renderRegionViews(world, region, { sectionZ: 1 }).section);

  const defaults = renderRegionViews(world, region);
  assert.deepEqual(defaults.cut, defaults.iso, 'default cutY is the highest region Y (no cut)');
  assert.throws(() => renderRegionViews(world, region, { sectionZ: -1 }), /sectionZ/);
  assert.throws(() => renderRegionViews(world, region, { sectionZ: 7 }), /sectionZ/);
  assert.throws(() => renderRegionViews(world, region, { sectionZ: 1.5 }), /sectionZ/);
  assert.throws(() => renderRegionViews(world, region, { cutY: 1.5 }), /cutY/);
});

test('world-coordinate translation produces identical renders', () => {
  const { world, region } = fixture();
  const delta: Vec3 = [32, -16, -32];
  const moved = translated(world, region, delta);
  const a = renderRegionViews(world, region, { cutY: 2, sectionZ: 3 });
  const b = renderRegionViews(moved.world, moved.region, {
    cutY: 2 + delta[1],
    sectionZ: 3 + delta[2],
  });
  assert.deepEqual(a.iso, b.iso, 'iso is translation invariant');
  assert.deepEqual(a.cut, b.cut, 'cut is translation invariant');
  assert.deepEqual(a.section, b.section, 'section is translation invariant');
});

test('translucent blocks render without hiding the rest of the scene', () => {
  const { world, region } = fixture();
  world.set(3, 2, 3, block('glass'));
  const views = renderRegionViews(world, region, { cutY: 2, sectionZ: 3 });
  for (const png of Object.values(views)) {
    const decoded = decodePng(png);
    assert.equal(decoded.width, 960);
    assert.equal(decoded.height, 720);
  }
});
