import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIR,
  Structure,
  block,
  buildPlanBatchBytes,
  buildPlanBatchDigest,
  compileBuildPlan,
  createBlockPolicy,
  materializeBuildPlanBatches,
  parseBuildPlanBatch,
  parseBuildPlanManifest,
  validateBuildPlanBatchAgainstManifest,
  LEGACY_BLOCK_WHITELIST,
  type BuildPlan,
  type BuildPlanBatch,
} from '../../src/core/index.js';

function sampleCompilation(overrides: Partial<Parameters<typeof compileBuildPlan>[1]> = {}) {
  const world = new Structure();
  world.fill({ min: [0, 0, 0], max: [4, 2, 3] }, block('stone'));
  world.set(1, 0, 1, AIR);
  world.set(2, 1, 2, block('oak_planks'));
  return compileBuildPlan(world, {
    taskId: 'plan-test-1',
    source: { id: 'demo', digest: 'a'.repeat(64) },
    declaredBounds: { min: [0, 0, 0], max: [4, 2, 3] },
    origin: [10, 20, 30],
    params: { height: 2, name: 'arch' },
    seed: 7,
    verification: 'full',
    ...overrides,
  });
}

test('compileBuildPlan produces a validated manifest, batches and round-trips explicit air/void', () => {
  const { plan, batches } = sampleCompilation();
  assert.equal(plan.version, 1);
  assert.equal(plan.taskId, 'plan-test-1');
  assert.deepEqual(plan.origin, [10, 20, 30]);
  assert.deepEqual(plan.declaredBounds, { min: [0, 0, 0], max: [4, 2, 3] });
  assert.deepEqual(plan.worldBounds, { min: [10, 20, 30], max: [14, 22, 33] });
  assert.equal(plan.batches.length, 1);
  assert.equal(batches.length, 1);
  assert.equal(plan.batches[0]!.bytes, buildPlanBatchBytes(batches[0]!));
  assert.equal(plan.batches[0]!.digest, buildPlanBatchDigest(batches[0]!));
  assert.equal(parseBuildPlanManifest(plan).planDigest, plan.planDigest);
  const parsedBatch = parseBuildPlanBatch(batches[0]!);
  validateBuildPlanBatchAgainstManifest(parsedBatch, plan);

  const reconstructed = materializeBuildPlanBatches(plan, [parsedBatch]);
  assert.equal(reconstructed.get(0, 0, 0)?.name, 'minecraft:stone');
  assert.equal(reconstructed.get(1, 0, 1)?.name, 'minecraft:air');
  assert.equal(reconstructed.get(3, 1, 2)?.name, 'minecraft:stone');
  assert.equal(reconstructed.get(2, 1, 2)?.name, 'minecraft:oak_planks');

  // A ragged/VOID cell inside the declared bounds stays absent.
  const sparseWorld = new Structure();
  sparseWorld.set(0, 0, 0, block('stone'));
  const sparse = compileBuildPlan(sparseWorld, {
    taskId: 'sparse-1',
    source: { id: 'sparse' },
    declaredBounds: { min: [0, 0, 0], max: [2, 2, 2] },
    origin: [0, 0, 0],
  });
  const sparseWorldBack = materializeBuildPlanBatches(sparse.plan, sparse.batches);
  assert.equal(sparseWorldBack.get(0, 0, 0)?.name, 'minecraft:stone');
  assert.equal(sparseWorldBack.get(1, 0, 0), null);
  assert.equal(sparseWorldBack.get(1, 1, 1), null);
});

test('compileBuildPlan splits regions above 2,000,000 cells and covers declared bounds exactly', () => {
  const world = new Structure(false);
  world.set(0, 0, 0, block('stone'));
  world.set(125, 125, 125, block('oak_planks'));
  const bounds = { min: [0, 0, 0] as [number, number, number], max: [126, 126, 126] as [number, number, number] };
  const { plan, batches } = compileBuildPlan(world, {
    taskId: 'large-tile',
    source: { id: 'large' },
    declaredBounds: bounds,
    origin: [0, 0, 0],
  });
  assert.ok(plan.batches.length >= 2);
  for (const entry of plan.batches) {
    const volume =
      (entry.region.max[0] - entry.region.min[0]) *
      (entry.region.max[1] - entry.region.min[1]) *
      (entry.region.max[2] - entry.region.min[2]);
    assert.ok(volume <= 2_000_000);
  }
  const parsed = parseBuildPlanManifest(plan).batches;
  const volumeSum = parsed.reduce(
    (sum, entry) =>
      sum +
      (entry.region.max[0] - entry.region.min[0]) *
        (entry.region.max[1] - entry.region.min[1]) *
        (entry.region.max[2] - entry.region.min[2]),
    0,
  );
  assert.equal(volumeSum, 126 ** 3);
  for (let i = 0; i < parsed.length; i++)
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i]!.region;
      const b = parsed[j]!.region;
      const disjoint =
        a.max[0] <= b.min[0] || b.max[0] <= a.min[0] ||
        a.max[1] <= b.min[1] || b.max[1] <= a.min[1] ||
        a.max[2] <= b.min[2] || b.max[2] <= a.min[2];
      assert.ok(disjoint);
    }
  const back = materializeBuildPlanBatches(parseBuildPlanManifest(plan), batches.map(parseBuildPlanBatch));
  assert.equal(back.get(0, 0, 0)?.name, 'minecraft:stone');
  assert.equal(back.get(125, 125, 125)?.name, 'minecraft:oak_planks');
});

test('compileBuildPlan splits batches by canonical byte budget and deterministically', () => {
  const world = new Structure();
  for (let x = 0; x < 8; x++)
    for (let z = 0; z < 8; z++) world.set(x, 0, z, block(x % 2 === 0 ? 'stone' : 'dirt'));
  const options = {
    taskId: 'fragmented',
    source: { id: 'frag' },
    declaredBounds: { min: [0, 0, 0] as [number, number, number], max: [8, 1, 8] as [number, number, number] },
    origin: [0, 0, 0] as [number, number, number],
    maxBatchBytes: 300,
  };
  const first = compileBuildPlan(world, options);
  const second = compileBuildPlan(world, options);
  assert.ok(first.plan.batches.length > 1);
  assert.deepEqual(first.plan, second.plan);
  assert.deepEqual(first.batches, second.batches);
  for (const entry of first.plan.batches) assert.ok(entry.bytes <= 300);
  assert.equal(parseBuildPlanManifest(first.plan).batches.length, first.batches.length);
  const parsedBatches = first.batches.map((batch) => parseBuildPlanBatch(batch));
  const back = materializeBuildPlanBatches(parseBuildPlanManifest(first.plan), parsedBatches);
  for (let x = 0; x < 8; x++)
    for (let z = 0; z < 8; z++)
      assert.equal(back.get(x, 0, z)?.name, x % 2 === 0 ? 'minecraft:stone' : 'minecraft:dirt');
});

test('plan and batch validation rejects tampering, overlaps, bad bounds and bad budgets', () => {
  const { plan, batches } = sampleCompilation();
  const tamperedPlan = { ...plan, seed: 8 };
  assert.throws(() => parseBuildPlanManifest(tamperedPlan), /planDigest/);
  assert.throws(
    () => parseBuildPlanManifest({ ...plan, worldBounds: { min: [0, 0, 0], max: [4, 2, 3] } }),
    /worldBounds/,
  );
  assert.throws(() => parseBuildPlanManifest(plan, { maxPlanBlocks: 1 }), /block count/);
  assert.throws(() => parseBuildPlanManifest(plan, { maxBatches: 0 as never }), /limit maxBatches/);
  assert.throws(
    () => parseBuildPlanManifest({ ...plan, batches: [] }),
    /nonempty/,
  );

  const batch = batches[0]!;
  const tamperedBatch: BuildPlanBatch = {
    ...batch,
    plan: { ...batch.plan, fills: [...batch.plan.fills, [0, 0, 0, 1, 1, 1, 0]] },
  };
  assert.throws(() => parseBuildPlanBatch(tamperedBatch), /overlap/);
  const outOfRange: BuildPlanBatch = {
    ...batch,
    plan: { ...batch.plan, fills: [[0, 0, 0, 9, 1, 1, 0]] },
  };
  assert.throws(() => parseBuildPlanBatch(outOfRange), /outside its size/);
  const digestMismatch: BuildPlanBatch = {
    ...batch,
    plan: { ...batch.plan, fills: [[0, 0, 0, 1, 1, 1, 0]] },
  };
  const parsedMismatch = parseBuildPlanBatch(digestMismatch);
  assert.throws(() => validateBuildPlanBatchAgainstManifest(parsedMismatch, plan), /digest|block count/);

  const badPalette: BuildPlanBatch = {
    ...batch,
    plan: { ...batch.plan, palette: [{ name: 'Stone', states: {} }] },
  };
  assert.throws(() => parseBuildPlanBatch(badPalette), /Invalid block name/);
});

test('block policy defaults to stable blocks and supports legacy, allow/deny and state restrictions', () => {
  const policy = createBlockPolicy();
  for (const name of ['minecraft:stone', 'minecraft:stone_bricks', 'minecraft:air', 'minecraft:oak_stairs', 'minecraft:glass'])
    assert.equal(policy.check(name).ok, true, name);
  for (const name of [
    'minecraft:water',
    'minecraft:lava',
    'minecraft:sand',
    'minecraft:gravel',
    'minecraft:tnt',
    'minecraft:command_block',
    'minecraft:chest',
    'mod:custom',
  ])
    assert.equal(policy.check(name).ok, false, name);

  const legacy = createBlockPolicy({ preset: 'legacy' });
  for (const name of LEGACY_BLOCK_WHITELIST) assert.equal(legacy.check(name).ok, true);
  assert.equal(legacy.check('minecraft:oak_stairs').ok, false);
  const legacyExtended = createBlockPolicy({ preset: 'legacy', allow: ['minecraft:oak_stairs'] });
  assert.equal(legacyExtended.check('minecraft:oak_stairs').ok, true);
  assert.equal(legacyExtended.check('minecraft:glass_pane').ok, false);

  const allowOnly = createBlockPolicy({ allowOnly: ['minecraft:stone'] });
  assert.equal(allowOnly.check('minecraft:stone').ok, true);
  assert.equal(allowOnly.check('minecraft:dirt').ok, false);

  const custom = createBlockPolicy({
    allow: ['mod:custom', 'minecraft:sand'],
    deny: ['minecraft:stone'],
    states: {
      'minecraft:oak_stairs': {
        allow: { upside_down_bit: [false], weirdo_direction: [0, 1, 2, 3] },
        deny: { weirdo_direction: [3] },
      },
    },
  });
  assert.equal(custom.check('minecraft:stone').ok, false);
  assert.equal(custom.check('mod:custom').ok, true);
  assert.equal(custom.check('minecraft:sand').ok, true);
  assert.equal(custom.check('minecraft:oak_stairs', { upside_down_bit: false, weirdo_direction: 1 }).ok, true);
  assert.equal(custom.check('minecraft:oak_stairs', { upside_down_bit: true, weirdo_direction: 1 }).ok, false);
  assert.equal(custom.check('minecraft:oak_stairs', { upside_down_bit: false, weirdo_direction: 3 }).ok, false);
  assert.equal(custom.check('minecraft:oak_stairs', {}).ok, false);
  assert.throws(() => createBlockPolicy({ preset: 'nope' }), /preset/);
});

test('plan manifest type keeps verification/policy/source metadata', () => {
  const { plan } = sampleCompilation({ verification: 'sample', blockPolicy: { preset: 'legacy' } });
  const parsed: BuildPlan = parseBuildPlanManifest(plan);
  assert.equal(parsed.verification, 'sample');
  assert.equal(parsed.blockPolicy.preset, 'legacy');
  assert.equal(parsed.source.id, 'demo');
  assert.equal(parsed.source.digest, 'a'.repeat(64));
});
