import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import nbt from 'prismarine-nbt';
import { AIR, Structure, type Box, type Vec3 } from '../../src/core/structure.js';
import { minecraftBlock as b } from '../../src/blocks/registry.js';
import { sidecarBinary } from '../../src/project/sidecar.js';
import { createBedrockWorld } from '../../src/targets/bedrock/create.js';
import { exportMcstructure } from '../../src/targets/bedrock/mcstructure.js';
import { readWorldBlocks } from '../../src/targets/bedrock/readback.js';
import { placeStructureInWorld, writeStructureToWorld } from '../../src/targets/bedrock/world.js';

const binaries = ['blockwright-world', 'blockwright-world-init', 'blockwright-world-export'];
const hasSidecars = binaries.every((name) => existsSync(sidecarBinary(name)));

async function fixtureRoot(t: test.TestContext, name: string) {
  await mkdir(resolve('cache'), { recursive: true });
  const root = await mkdtemp(join(resolve('cache'), `${name}-`));
  const previous = process.env.BLOCKWRIGHT_BIN_DIR;
  process.env.BLOCKWRIGHT_BIN_DIR = dirname(sidecarBinary('blockwright-world'));
  t.after(async () => {
    if (previous === undefined) delete process.env.BLOCKWRIGHT_BIN_DIR;
    else process.env.BLOCKWRIGHT_BIN_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function sha256(path: string) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

function blockNameAt(world: Structure, x: number, y: number, z: number) {
  return world.get(x, y, z)?.name ?? 'minecraft:air';
}

async function makeWorld(root: string, name = 'world') {
  return await createBedrockWorld({
    parentDir: root,
    name: 'Unaligned fixture',
    folderName: name,
    spawn: [0, 0, 0],
    seed: 1,
  });
}

test(
  'unaligned plain v1 placement pads with VOID, keeps explicit air, handles negative coords and preserves source',
  { skip: !hasSidecars },
  async (t) => {
    const root = await fixtureRoot(t, 'unaligned-plain');
    const created = await makeWorld(root);

    const background = new Structure(false);
    const fillBox: Box = { min: [-16, 10, -16], max: [16, 12, 16] };
    background.fill(fillBox, b('dirt'));
    await writeStructureToWorld(background, fillBox, {
      world: created.world,
      position: fillBox.min,
      backup: false,
      skipEmptyChunks: true,
    });

    const sourceBox: Box = { min: [-3, 10, -1], max: [-1, 12, 1] };
    const source = new Structure(false);
    source.set(-3, 10, -1, b('stone'));
    source.set(-2, 10, -1, AIR);
    source.set(-2, 11, 0, b('gold_block'));
    // Keep (-3,11,-1) and other source cells unset/VOID.
    const structureFile = join(root, 'plain.mcstructure');
    const raw = exportMcstructure(source, sourceBox);
    await writeFile(structureFile, raw);
    const before = await sha256(structureFile);

    const result = await placeStructureInWorld({
      world: created.world,
      structure: structureFile,
      position: [-3, 10, -1],
      backup: false,
    });
    assert.equal(result.backupPath, undefined);
    assert.equal(result.placedBlocks, 3);
    assert.equal(result.regionCells, 16 * 2 * 32);
    assert.equal(await sha256(structureFile), before);

    const readBack: Box = { min: [-17, 10, -17], max: [2, 12, 2] };
    const world = await readWorldBlocks(created.world, [readBack]);
    assert.equal(blockNameAt(world, -3, 10, -1), 'minecraft:stone');
    assert.equal(blockNameAt(world, -2, 10, -1), 'minecraft:air', 'explicit air clears existing dirt');
    assert.equal(blockNameAt(world, -2, 11, 0), 'minecraft:gold_block');
    assert.equal(blockNameAt(world, -3, 11, -1), 'minecraft:dirt', 'source VOID keeps existing dirt');
    assert.equal(blockNameAt(world, -2, 11, -1), 'minecraft:dirt', 'source VOID keeps existing dirt');
    assert.equal(blockNameAt(world, -4, 10, -1), 'minecraft:dirt', 'left X padding stays VOID');
    assert.equal(blockNameAt(world, -2, 10, -2), 'minecraft:dirt', 'left Z padding stays VOID');
    assert.equal(blockNameAt(world, 0, 10, 1), 'minecraft:dirt', 'right padding stays VOID');
    assert.equal(blockNameAt(world, -16, 10, -16), 'minecraft:dirt', 'aligned corner padding stays VOID');
  },
);

test(
  'unaligned placement explicitly refuses entities, block_position_data, secondary layers, v2 and transforms',
  { skip: !hasSidecars },
  async (t) => {
    const root = await fixtureRoot(t, 'unaligned-refuse');
    const created = await makeWorld(root);
    const box: Box = { min: [0, 0, 0], max: [1, 1, 1] };
    const source = new Structure(false);
    source.set(0, 0, 0, b('stone'));
    const plain = exportMcstructure(source, box);

    const withMutation = (mutate: (tree: any) => void) => {
      const tree: any = nbt.parseUncompressed(plain, 'little');
      mutate(tree);
      return nbt.writeUncompressed(tree, 'little');
    };
    const entities = withMutation((tree) => {
      tree.value.structure.value.entities.value = {
        type: 'compound',
        value: [{ identifier: { type: 'string', value: 'minecraft:pig' } }],
      };
    });
    const positionData = withMutation((tree) => {
      tree.value.structure.value.palette.value.default.value.block_position_data.value = {
        '0': { type: 'compound', value: {} },
      };
    });
    const secondary = withMutation((tree) => {
      tree.value.structure.value.block_indices.value.value[1].value[0] = 0;
    });
    const v2 = exportMcstructure(source, box, { formatVersion: 2 });
    const sourceTwo = new Structure(false);
    sourceTwo.set(0, 0, 0, b('stone'));
    sourceTwo.set(1, 0, 0, b('stone'));
    const plainTwo = exportMcstructure(sourceTwo, { min: [0, 0, 0], max: [2, 1, 1] });

    const cases: { name: string; bytes: Buffer; position?: Vec3; extra?: Record<string, unknown>; message: RegExp }[] = [
      { name: 'entities', bytes: entities, message: /entities/i },
      { name: 'block-position-data', bytes: positionData, message: /block_position_data|block entities/i },
      { name: 'secondary-layer', bytes: secondary, message: /secondary|multi-layer|palette layer/i },
      { name: 'v2', bytes: v2, message: /format_version 1/i },
      { name: 'rotation', bytes: plain, extra: { rotation: 90 }, message: /unrotated|unmirrored/i },
      { name: 'mirror', bytes: plain, extra: { mirrorX: true }, message: /unrotated|unmirrored/i },
      {
        name: 'coordinate-overflow',
        bytes: plainTwo,
        position: [2147483647, 0, 0],
        message: /32-bit|overflow/i,
      },
    ];
    for (const item of cases) {
      const file = join(root, `${item.name}.mcstructure`);
      await writeFile(file, item.bytes);
      const before = await sha256(file);
      await assert.rejects(
        () => placeStructureInWorld({
          world: created.world,
          structure: file,
          position: item.position ?? [1, 10, 1],
          backup: true,
          ...item.extra,
        }),
        item.message,
      );
      assert.equal(await sha256(file), before, `${item.name} source must be unchanged`);
    }
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.includes('.blockwright-backup-')),
      [],
      'refusals must happen before backup or world writes',
    );
  },
);
