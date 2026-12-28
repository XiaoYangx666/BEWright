import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import nbt from 'prismarine-nbt';
import { openMcstructure } from 'bewright/structure';
import { block } from '../../src/core/structure.js';

type Vec3 = [number, number, number];
type StateTag = { type: string; value: unknown };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const intList = (values: readonly number[]) => ({
  type: 'list' as const,
  value: { type: 'int' as const, value: [...values] },
});

const compound = (value: Record<string, any>) => ({ type: 'compound' as const, value });

function paletteEntry(name: string, states: Record<string, StateTag> = {}) {
  return {
    name: nbt.string(name),
    states: compound(states),
    version: nbt.int(18168865),
  };
}

const defaultPalette = [
  paletteEntry('minecraft:stone'),
  paletteEntry('minecraft:air'),
  paletteEntry('minecraft:oak_stairs', {
    weirdo_direction: nbt.int(2),
    upside_down_bit: nbt.byte(1),
    custom_note: nbt.string('kept'),
  }),
];

const cellIndex = (size: Vec3, x: number, y: number, z: number) => (x * size[1] + y) * size[2] + z;

type FixtureOptions = {
  formatVersion?: 1 | 2;
  size?: Vec3;
  worldOrigin?: Vec3 | null;
  primary?: number[];
  palette?: ReturnType<typeof paletteEntry>[];
  mutate?: (tree: any) => void;
};

/** Generated prismarine-nbt fixture with a plain local model, no special records. */
function buildFixture(options: FixtureOptions = {}): Buffer {
  const formatVersion = options.formatVersion ?? 1;
  const size = options.size ?? [2, 3, 4];
  const volume = size[0] * size[1] * size[2];
  const primary = options.primary ?? Array.from({ length: volume }, () => -1);
  if (primary.length !== volume) throw new Error('Fixture primary layer does not match size');
  const secondary = Array.from({ length: volume }, () => -1);

  const blockIndices =
    formatVersion === 1
      ? {
          type: 'list',
          value: {
            type: 'list',
            value: [
              { type: 'int', value: primary },
              { type: 'int', value: secondary },
            ],
          },
        }
      : {
          type: 'list',
          value: { type: 'intArray', value: [primary] },
        };

  const value: Record<string, any> = {
    format_version: nbt.int(formatVersion),
    size: intList(size),
    structure: compound({
      block_indices: blockIndices,
      entities: { type: 'list', value: { type: 'compound', value: [] } },
      palette: compound({
        default: compound({
          block_palette: { type: 'list', value: { type: 'compound', value: options.palette ?? defaultPalette } },
          block_position_data: compound({}),
        }),
      }),
    }),
  };
  if (options.worldOrigin !== null) value.structure_world_origin = intList(options.worldOrigin ?? [-8, 64, 12]);

  const tree: any = { name: '', type: 'compound', value };
  options.mutate?.(tree);
  return nbt.writeUncompressed(tree, 'little');
}

function coordinateFixture(formatVersion: 1 | 2): Buffer {
  const size: Vec3 = [2, 3, 4];
  const primary = Array.from({ length: size[0] * size[1] * size[2] }, () => -1);
  primary[cellIndex(size, 1, 2, 3)] = 2; // oak_stairs at the last cell
  primary[cellIndex(size, 0, 1, 2)] = 1; // explicit air
  primary[cellIndex(size, 1, 0, 0)] = 0; // stone
  return buildFixture({ formatVersion, size, primary, worldOrigin: [-8, 64, 12] });
}

function assertSpecialTemplateIsolation(
  callerBytes: Buffer,
  opened: ReturnType<typeof openMcstructure>,
  expected: Buffer,
  rejection: RegExp,
) {
  assert.equal(opened.metadata.sha256, digest(expected));
  assert.deepEqual(opened.copyBytes(), expected);
  assert.throws(() => opened.toModel(), rejection);

  const copy = opened.copyBytes();
  assert.ok(Buffer.isBuffer(copy));
  assert.notStrictEqual(copy, callerBytes);
  copy[0] = (copy[0] + 1) % 256;
  assert.deepEqual(opened.copyBytes(), expected, 'mutating a copied buffer must not change later copies');
  assert.throws(() => opened.toModel(), rejection);

  callerBytes.fill(0);
  assert.deepEqual(opened.copyBytes(), expected, "mutating the caller's buffer must not change retained bytes");
  assert.equal(opened.metadata.sha256, digest(expected));
  assert.throws(() => opened.toModel(), rejection);
}

for (const formatVersion of [1, 2] as const) {
  test(`openMcstructure decodes v${formatVersion} local coordinates, explicit air, VOID and metadata`, () => {
    const bytes = coordinateFixture(formatVersion);
    const expected = Buffer.from(bytes);
    const opened = openMcstructure(bytes);
    const layers = [{ cells: 24, used: 3 }];
    if (formatVersion === 1) layers.push({ cells: 24, used: 0 });
    assert.deepEqual(opened.metadata, {
      formatVersion,
      size: [2, 3, 4],
      worldOrigin: [-8, 64, 12],
      sha256: digest(expected),
      entityCount: 0,
      layers,
      palettes: [{ name: 'default', blocks: 3, positionRecords: 0 }],
      unknownFields: [],
    });

    const copy = opened.copyBytes();
    assert.deepEqual(copy, expected);
    copy.fill(0);
    bytes.fill(0);
    assert.deepEqual(opened.copyBytes(), expected);

    const { structure, size } = opened.toModel();
    assert.deepEqual(size, [2, 3, 4]);
    assert.deepEqual(
      structure.get(1, 2, 3),
      block('oak_stairs', { weirdo_direction: 2, upside_down_bit: true, custom_note: 'kept' }),
    );
    assert.deepEqual(structure.get(0, 1, 2), block('air'));
    assert.deepEqual(structure.get(1, 0, 0), block('stone'));
    assert.equal(structure.get(0, 0, 0), null);
    assert.equal(structure.get(-7, 66, 15), null, 'world origin must not offset local model coordinates');
  });
}

test('openMcstructure reports an absent world origin as null', () => {
  const bytes = buildFixture({
    worldOrigin: null,
    size: [1, 1, 1],
    palette: [paletteEntry('minecraft:stone')],
    primary: [0],
  });
  const opened = openMcstructure(bytes);

  assert.equal(opened.metadata.formatVersion, 1);
  assert.equal(opened.metadata.worldOrigin, null);
  assert.deepEqual(opened.metadata.size, [1, 1, 1]);
  assert.deepEqual(opened.metadata.layers, [
    { cells: 1, used: 1 },
    { cells: 1, used: 0 },
  ]);
  const { structure, size } = opened.toModel();
  assert.deepEqual(size, [1, 1, 1]);
  assert.deepEqual(structure.get(0, 0, 0), block('stone'));
});

test('openMcstructure retains an entity template byte-exact and toModel rejects entities', () => {
  const bytes = buildFixture({
    mutate: (tree) => {
      tree.value.structure.value.entities = {
        type: 'list',
        value: {
          type: 'compound',
          value: [
            { identifier: nbt.string('minecraft:pig') },
            { identifier: nbt.string('minecraft:cow'), custom_name: nbt.string('kept') },
          ],
        },
      };
    },
  });
  const expected = Buffer.from(bytes);
  const opened = openMcstructure(bytes);

  assert.equal(opened.metadata.entityCount, 2);
  assert.deepEqual(opened.metadata.unknownFields, []);
  assert.deepEqual(opened.metadata.layers, [
    { cells: 24, used: 0 },
    { cells: 24, used: 0 },
  ]);
  assertSpecialTemplateIsolation(bytes, opened, expected, /entities/i);
});

test('openMcstructure retains block_position_data byte-exact and toModel rejects it', () => {
  const bytes = buildFixture({
    mutate: (tree) => {
      const palette = tree.value.structure.value.palette.value.default.value;
      palette.block_position_data = compound({
        '0': compound({ block_entity_data: compound({ id: nbt.string('minecraft:chest') }) }),
        '17': compound({ tick_count: nbt.int(3) }),
      });
    },
  });
  const expected = Buffer.from(bytes);
  const opened = openMcstructure(bytes);

  assert.deepEqual(opened.metadata.palettes, [{ name: 'default', blocks: 3, positionRecords: 2 }]);
  assert.deepEqual(opened.metadata.unknownFields, []);
  assertSpecialTemplateIsolation(bytes, opened, expected, /block_position_data/i);
});

test('openMcstructure reports unknown fields byte-exact and toModel rejects them', () => {
  const unknownPaths = [
    'root.extra_root',
    'structure.extra_structure',
    'structure.palette.default.extra_palette',
    'structure.palette.default.block_palette[].extra_block',
  ];
  const bytes = buildFixture({
    mutate: (tree) => {
      tree.value.extra_root = nbt.int(7);
      tree.value.structure.value.extra_structure = nbt.byte(1);
      const palette = tree.value.structure.value.palette.value.default.value;
      palette.extra_palette = nbt.string('mystery');
      palette.block_palette.value.value[0].extra_block = nbt.int(42);
    },
  });
  const expected = Buffer.from(bytes);
  const opened = openMcstructure(bytes);

  assert.deepEqual([...opened.metadata.unknownFields].sort(), [...unknownPaths].sort());
  assert.deepEqual(opened.metadata.palettes, [{ name: 'default', blocks: 3, positionRecords: 0 }]);
  assert.throws(
    () => opened.toModel(),
    (error: unknown) => {
      if (!(error instanceof Error)) return false;
      assert.match(error.message, /unknown fields/i);
      for (const field of unknownPaths) assert.ok(error.message.includes(field), `missing unknown field ${field}`);
      return true;
    },
  );
  assertSpecialTemplateIsolation(bytes, opened, expected, /unknown fields/i);
});
