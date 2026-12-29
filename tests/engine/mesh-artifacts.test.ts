import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Structure, type Box } from '../../src/core/structure.js';
import { minecraftBlock } from '../../src/blocks/registry.js';
import { mesh } from '../../src/mesh/mesher.js';
import { defineBuilding, type BuildingDefinition } from '../../src/content/definition.js';
import { runBuild } from '../../src/content/pipeline.js';
import type { DiscoveredBuilding } from '../../src/content/discover.js';
import {
  MESH_BUFFERS,
  MESH_CACHE_VERSION,
  chunkOrigin,
  meshChunkDecoderSource,
  meshFingerprint,
  packMeshData,
  parsePackedMesh,
  unpackMeshData,
} from '../../src/mesh/artifacts.js';

/** Scratch directories must stay inside the project; cache/ is regenerable. */
const scratch = (suffix: string) => join('cache', `test-mesh-cache-${suffix}`);

const stone = minecraftBlock('stone');
const origin = [0, 0, 0];

function sampleWorld() {
  const world = new Structure();
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) world.set(x, 0, z, stone);
  return world;
}

/** Slabs, stairs, glass and light sources: fractional boxes, translucency, emission. */
function detailedWorld() {
  const world = new Structure();
  for (let x = 0; x < 16; x++)
    for (let z = 0; z < 16; z++) {
      world.set(x, 0, z, minecraftBlock('oak_slab', { 'minecraft:vertical_half': 'bottom' }));
      if (x % 3 === 0) world.set(x, 1, z, minecraftBlock('oak_stairs', { weirdo_direction: (x / 3) % 4 }));
      if (x % 5 === 0) world.set(x, 2, z, minecraftBlock('glass'));
      if (x === 7 && z === 7) world.set(x, 3, z, minecraftBlock('glowstone'));
      if (x === 8 && z === 8) world.set(x, 1, z, minecraftBlock('oak_leaves'));
    }
  return world;
}

test('the packed chunk format round-trips every buffer exactly', () => {
  const data = mesh(sampleWorld(), undefined, '0,0,0');
  const restored = unpackMeshData(packMeshData(data, origin), origin);
  assert.deepEqual(Object.keys(restored), [...MESH_BUFFERS]);
  for (const name of MESH_BUFFERS) {
    assert.deepEqual([...restored[name]], [...data[name]], `${name} must survive packing`);
    // A copy, not a view: the caller keeps these past the source buffer.
    assert.notEqual(restored[name].buffer, data[name].buffer);
  }
  assert.equal(restored.positions.length / 3, data.quads * 6, 'six vertices per quad');
});

test('fractional boxes, translucency and lighting all survive packing exactly', () => {
  // The compact form quantises positions, tables colours and packs light into one
  // byte. Anything less than bit-exact here would show up as shifted geometry,
  // recoloured faces or wrong shading, so compare every value.
  const data = mesh(detailedWorld(), undefined, '0,0,0');
  assert.ok(data.translucentPositions.length, 'fixture must produce translucent geometry');
  assert.ok(data.quads > 0);
  const packed = packMeshData(data, origin);
  const restored = unpackMeshData(packed, origin);
  for (const name of MESH_BUFFERS) assert.deepEqual([...restored[name]], [...data[name]], name);
  // The compact form must actually be smaller than the buffers it encodes.
  const raw = MESH_BUFFERS.reduce((total, name) => total + data[name].byteLength, 0);
  assert.ok(packed.length < raw, `packed ${packed.length} should beat raw ${raw}`);
});

test('positions are stored chunk-local, so the file does not grow with world position', () => {
  const world = new Structure();
  for (let x = 0; x < 32; x++) for (let z = 0; z < 16; z++) world.set(x, 0, z, stone);
  const near = mesh(world, undefined, '0,0,0');
  const far = mesh(world, undefined, '1,0,0');
  assert.deepEqual([...unpackMeshData(packMeshData(near, chunkOrigin('0,0,0')), chunkOrigin('0,0,0')).positions], [
    ...near.positions,
  ]);
  assert.deepEqual([...unpackMeshData(packMeshData(far, chunkOrigin('1,0,0')), chunkOrigin('1,0,0')).positions], [
    ...far.positions,
  ]);
  // Both chunks hold the same slab, so the chunk a world position lands in does
  // not change the file's size: positions are stored relative to their chunk.
  assert.equal(packMeshData(near, chunkOrigin('0,0,0')).length, packMeshData(far, chunkOrigin('1,0,0')).length);
  // The origin is part of the contract: a mismatched one cannot silently decode.
  const shifted = unpackMeshData(packMeshData(far, chunkOrigin('1,0,0')), chunkOrigin('0,0,0'));
  assert.notDeepEqual([...shifted.positions].slice(0, 3), [...far.positions].slice(0, 3));
});

test('the browser reader agrees with the node reader on real chunks', () => {
  // Two implementations of one format is one too many, so pin them together.
  const decode = new Function(`${meshChunkDecoderSource()}; return { decodeMeshChunk, chunkOriginFor };`)() as {
    decodeMeshChunk: (bytes: Uint8Array, origin: number[]) => Record<string, Float32Array>;
    chunkOriginFor: (prefix: string) => number[];
  };
  const world = new Structure();
  for (let x = 0; x < 32; x++)
    for (let z = 0; z < 16; z++) {
      world.set(x, 0, z, stone);
      if (x % 4 === 0) world.set(x, 1, z, minecraftBlock('oak_stairs', { weirdo_direction: 1 }));
      if (x === 9) world.set(x, 1, z, minecraftBlock('glass'));
    }
  for (const key of ['0,0,0', '1,0,0']) {
    const data = mesh(world, undefined, key);
    const packed = packMeshData(data, chunkOrigin(key));
    const prefix = `m0123456789abcdef.${key}`;
    assert.deepEqual(decode.chunkOriginFor(prefix), chunkOrigin(key));
    const browser = decode.decodeMeshChunk(new Uint8Array(packed), decode.chunkOriginFor(prefix));
    const node = unpackMeshData(packed, chunkOrigin(key));
    for (const name of MESH_BUFFERS) assert.deepEqual([...browser[name]], [...node[name]], `${name} differs`);
  }
  assert.equal(decode.decodeMeshChunk(new Uint8Array(8), origin), null, 'foreign bytes are not a chunk');
});

test('raw light and alpha blocks round-trip through parsed and unpacked chunks', () => {
  const count = 300;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const lights = new Float32Array(count);
  const skies = new Float32Array(count);
  const translucentAlphas = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = i * 0.01;
    colors[i * 3] = 0.25;
    colors[i * 3 + 1] = 0.5;
    colors[i * 3 + 2] = 0.75;
    lights[i] = 0.31;
    skies[i] = 0.67;
    translucentAlphas[i] = i / count;
  }
  const data = {
    diagnostics: [],
    positions,
    colors,
    lights,
    skies,
    translucentPositions: positions.slice(),
    translucentColors: colors.slice(),
    translucentLights: lights.slice(),
    translucentSkies: skies.slice(),
    translucentAlphas,
    quads: count / 3,
    translucentQuads: count / 3,
    chunks: 1,
  };
  const packed = packMeshData(data, origin);
  // Raw light (bit 2) and raw translucent alpha (bit 8) fallback blocks.
  assert.ok(packed.readUInt32LE(12) & 2);
  assert.ok(packed.readUInt32LE(12) & 8);
  const parsed = parsePackedMesh(packed, origin);
  assert.equal(parsed.opaqueLight.kind, 'raw');
  assert.equal(parsed.translucentAlphas.kind, 'raw');
  assert.equal(parsed.opaqueVerts, count);
  assert.equal(parsed.translucentVerts, count);
  const restored = unpackMeshData(packed, origin);
  for (const name of MESH_BUFFERS) assert.deepEqual([...restored[name]], [...data[name]], name);
});

test('the packed header is self-describing and rejects foreign or stale files', () => {
  const packed = packMeshData(mesh(sampleWorld(), undefined, '0,0,0'), origin);
  assert.equal(packed.readUInt32LE(0), 0xb10d1e56);
  assert.equal(packed.readUInt32LE(4), MESH_CACHE_VERSION);
  assert.equal(packed.readUInt32LE(32), packed.length, 'the header records its own length');
  assert.throws(() => unpackMeshData(Buffer.alloc(64), origin), /Not a blockwright mesh chunk/);
  const stale = Buffer.from(packed);
  stale.writeUInt32LE(MESH_CACHE_VERSION + 1, 4);
  assert.throws(() => unpackMeshData(stale, origin), /version mismatch/);
  assert.throws(() => unpackMeshData(packed.subarray(0, packed.length - 8), origin), /Truncated mesh chunk/);
  assert.throws(() => unpackMeshData(packed, []), /chunk origin is required/);
  assert.throws(() => packMeshData(mesh(sampleWorld(), undefined, '0,0,0'), []), /chunk origin is required/);
});

test('the fingerprint tracks content, region, style and lighting but not chunk order', () => {
  const region: Box = { min: [0, 0, 0], max: [16, 16, 16] };
  const world = sampleWorld();
  const base = meshFingerprint(world, region, {}, true);
  assert.equal(meshFingerprint(sampleWorld(), region, {}, true), base, 'identical content fingerprints equally');

  const other = sampleWorld();
  other.set(3, 2, 4, stone);
  assert.notEqual(meshFingerprint(other, region, {}, true), base, 'new content must miss the cache');
  assert.notEqual(meshFingerprint(world, { min: [0, 0, 0], max: [16, 16, 32] }, {}, true), base);
  assert.notEqual(meshFingerprint(world, region, { stone: '#123456' }, true), base);
  assert.notEqual(meshFingerprint(world, region, {}, false), base);

  // Rebuilding the same cells in a different insertion order must still hit.
  const rebuilt = new Structure();
  for (let x = 15; x >= 0; x--) for (let z = 15; z >= 0; z--) rebuilt.set(x, 0, z, stone);
  assert.equal(meshFingerprint(rebuilt, region, {}, true), base);
});

/** A two-chunk slab with four views: three camera-only, one region-limited. */
function testBuilding(extraBlock: boolean): BuildingDefinition {
  const bounds: Box = { min: [0, 0, 0], max: [32, 8, 16] };
  return defineBuilding({
    id: 'mesh-cache-fixture',
    name: 'Mesh cache fixture',
    bounds,
    build: () => {
      const world = new Structure();
      for (let x = 0; x < 32; x++) for (let z = 0; z < 16; z++) world.set(x, 0, z, stone);
      if (extraBlock) world.set(5, 1, 5, minecraftBlock('glowstone'));
      return world;
    },
    views: [
      { name: 'full-a', eye: [40, 20, 40], target: [16, 0, 8] },
      { name: 'full-b', eye: [40, 30, 40], target: [16, 0, 8] },
      { name: 'full-c', eye: [40, 40, 40], target: [16, 0, 8] },
      { name: 'half', region: { min: [0, 0, 0], max: [16, 8, 16] } },
    ],
  });
}

async function buildFixture(definition: BuildingDefinition, suffix: string) {
  const loaded = {
    discovered: { id: definition.id, name: definition.name } as DiscoveredBuilding,
    definition,
  };
  return runBuild(loaded, {
    artifactDir: scratch(`fixture-artifacts-${suffix}`),
    check: false,
  });
}

test('views that differ only by camera mesh once and share their chunk files', async () => {
  const definition = testBuilding(false);
  const meshDir = join(scratch('fixture-artifacts-dedup'), 'meshes');
  try {
    const result = await buildFixture(definition, 'dedup');
    const sources = result.views.map((view) => view.meshSource);
    assert.deepEqual(sources, ['built', 'reused', 'reused', 'built'], 'camera-only views reuse the first mesh');

    const [fullA, fullB, fullC, half] = result.views;
    assert.deepEqual(fullB.chunkFiles, fullA.chunkFiles, 'reused views publish the same files');
    assert.deepEqual(fullC.chunkFiles, fullA.chunkFiles);
    assert.deepEqual(fullB.diagnostics, fullA.diagnostics);
    assert.equal(fullB.quads, fullA.quads);
    assert.ok(fullA.chunkFiles.length && half.chunkFiles.length, 'both meshes wrote chunks');

    // Only two distinct meshes were written, and every published prefix exists.
    const written = await readdir(meshDir);
    assert.equal(written.filter((file) => /^view-\d+\..*\.bin$/.test(file)).length, fullA.chunkFiles.length + half.chunkFiles.length);
    assert.ok(written.every((file) => file.endsWith(".bin")));
    for (const prefix of [...fullA.chunkFiles, ...half.chunkFiles])
      assert.ok(await readFile(`${prefix}.bin`).then(() => true, () => false), `${prefix}.bin must exist`);

    // The scene metadata still carries per-view cameras for the shared geometry.
    const scenes = JSON.parse(await readFile(join(scratch('fixture-artifacts-dedup'), 'scenes.json'), 'utf8'));
    assert.deepEqual(Object.keys(scenes), ['full-a', 'full-b', 'full-c', 'half']);
    assert.notDeepEqual(scenes['full-a'].eye, scenes['full-b'].eye);
    assert.deepEqual(scenes['full-b'].chunkFiles, scenes['full-a'].chunkFiles);
  } finally {
    await rm(scratch('fixture-artifacts-dedup'), { recursive: true, force: true });
  }
});

test('palette mesh tables refresh when a structure gains a new block state', () => {
  const world = sampleWorld();
  mesh(world, undefined, '0,0,0'); // populate the shared palette tables
  world.set(2, 1, 2, minecraftBlock('glass'));
  const updated = packMeshData(mesh(world, undefined, '0,0,0'), origin);
  const fresh = Structure.fromSnapshot(world.snapshot());
  assert.deepEqual(updated, packMeshData(mesh(fresh, undefined, '0,0,0'), origin));
});
