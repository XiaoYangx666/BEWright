import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import nbt from 'prismarine-nbt';
import { collisionBoxes, loadBedrockBehaviorPack, minecraftBlock, Structure, type Box } from 'bewright';
import { unloadBedrockBehaviorPack } from '@bewright/blocks/bedrock-pack';
import { BedrockTextures, TexturedMesh } from '../../src/mesh/bedrock-textures.js';
import { mesh } from '../../src/mesh/mesher.js';
import { exportMcstructure } from '../../src/targets/bedrock/mcstructure.js';
import { toJavaBlockState } from '../../src/targets/java/blocks.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mP4DwABAQEAG7buVgAAAABJRU5ErkJggg==',
  'base64',
);

test('behavior-pack states survive Bedrock export and select their resource-pack geometry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bewright-packs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string, value: string | Uint8Array) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  file(
    'bp/blocks/test.json',
    JSON.stringify({
      'minecraft:block': {
        description: {
          identifier: 'fixtures:pack_test',
          states: { 'fixtures:lit': [false, true] },
          traits: { 'minecraft:placement_direction': { enabled_states: ['minecraft:cardinal_direction'] } },
        },
        components: {
          'minecraft:geometry': 'geometry.cube',
          'minecraft:material_instances': { '*': { texture: 'cabinet', render_method: 'opaque' } },
        },
        permutations: [
          {
            condition: "q.block_state('minecraft:cardinal_direction') == 'west' && q.block_state('fixtures:lit')",
            components: {
              'minecraft:geometry': 'geometry.fixtures.cabinet',
              'minecraft:collision_box': { origin: [-4, 0, -4], size: [8, 8, 8] },
            },
          },
        ],
      },
    }),
  );
  file(
    'rp/textures/terrain_texture.json',
    '{"texture_data": {"cabinet": {"textures": "textures/blocks/cabinet",},},} // local pack',
  );
  const entry = 'cabinet.png';
  const archive = Buffer.alloc(16 + 256 + png.length);
  archive.writeBigUInt64BE(0x7d2725b1a0527026n);
  archive.writeUInt32LE(1, 8);
  archive.writeUInt32LE(1, 12);
  archive[16] = entry.length;
  archive.write(entry, 17);
  archive.writeUInt32LE(png.length, 16 + 252);
  png.copy(archive, 16 + 256);
  file('rp/__brarchive/textures/blocks.brarchive', archive);
  file(
    'rp/models/test.geo.json',
    JSON.stringify({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.fixtures.cabinet', texture_width: 16, texture_height: 16 },
          bones: [
            {
              name: 'body',
              cubes: [
                {
                  origin: [-4, 0, -4],
                  size: [8, 8, 8],
                  uv: { south: { uv: [1, 2], uv_size: [8, 8] } },
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  assert.throws(() => minecraftBlock('fixtures:pack_test'), /Unknown Bedrock/);
  loadBedrockBehaviorPack(join(root, 'bp'));
  t.after(() => unloadBedrockBehaviorPack(join(root, 'bp')));
  const active = minecraftBlock('fixtures:pack_test', {
    'minecraft:cardinal_direction': 'west',
    'fixtures:lit': true,
  });
  assert.throws(() => minecraftBlock(active.name, { 'fixtures:lit': 1 }), /Invalid custom Bedrock state/);
  assert.throws(() => toJavaBlockState(active), /custom Bedrock block/);
  assert.deepEqual(collisionBoxes(active), { kind: 'supported', boxes: [[0.25, 0, 0.25, 0.75, 0.5, 0.75]] });

  const bounds: Box = { min: [0, 0, 0], max: [2, 1, 1] };
  const world = new Structure();
  world.set(0, 0, 0, active);
  world.set(1, 0, 0, minecraftBlock(active.name));
  const saved = nbt.simplify(nbt.parseUncompressed(exportMcstructure(world, bounds), 'little'));
  const [first, second] = saved.structure.palette.default.block_palette;
  assert.equal(first.name, active.name);
  assert.deepEqual(first.states, { 'fixtures:lit': 1, 'minecraft:cardinal_direction': 'west' });
  assert.equal(second.states['fixtures:lit'], 0);

  const textures = new TexturedMesh(new BedrockTextures({ resourcePacks: [join(root, 'rp')] }));
  const result = mesh(world, bounds, undefined, {}, null, textures);
  const [model, cube] = textures.batches();
  assert.equal(result.positions.length, 0);
  assert.equal(result.quads, 7);
  assert.equal(model?.positions.length, 18);
  assert.equal(cube?.positions.length, 108);
  assert.deepEqual(model?.uvs.slice(0, 2), [1 / 16, 14 / 16]);
});
