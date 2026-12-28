import assert from 'node:assert/strict';
import test from 'node:test';
import { AIR, block, Structure, type State } from '../../src/core/structure.js';
import {
  deploymentStateKey,
  equalDeploymentState,
  equalLocalEditState,
  forEachModelDifference,
} from '../../src/targets/bedrock/model-diff.js';

test('deployment and local-edit state keys keep their distinct equivalence policies', () => {
  const plainStairs = block('oak_stairs', { weirdo_direction: 1, upside_down_bit: false });
  const cornerStairs = block('oak_stairs', {
    weirdo_direction: 1,
    upside_down_bit: false,
    'minecraft:corner': 'outer_left',
  });
  const chain = block('chain', { pillar_axis: 'y' });
  const ironChain = block('iron_chain', { pillar_axis: 'y' });

  // Deployment ignores game-derived corner details and aliases chain names.
  assert.equal(equalDeploymentState(plainStairs, cornerStairs), true);
  assert.equal(equalDeploymentState(chain, ironChain), true);
  // Strict local edits compare the complete serialized state.
  assert.equal(equalLocalEditState(plainStairs, cornerStairs), false);
  assert.equal(equalLocalEditState(chain, ironChain), false);

  // Local edits treat missing cells (VOID) as air; deployment does not.
  assert.equal(equalLocalEditState(undefined, AIR), true);
  assert.equal(deploymentStateKey(undefined), '');
  assert.equal(equalDeploymentState(undefined, AIR), false);
});

test('model diff reports explicit-cell differences under the caller equality policy', () => {
  const before = new Structure(false);
  const after = new Structure(false);
  before.set(0, 0, 0, AIR);
  before.set(1, 0, 0, block('stone'));
  after.set(1, 0, 0, block('stone'));
  after.set(2, 0, 0, AIR);
  after.set(3, 0, 0, block('gold_block'));

  const collect = (equal: (before: State | undefined, after: State | undefined) => boolean) => {
    const differences: { position: number[]; before: string | null; after: string | null }[] = [];
    const visitedAfter: string[] = [];
    const visitedBefore: string[] = [];
    forEachModelDifference(before, after, {
      equal,
      visitAfter: (x, y, z) => visitedAfter.push(`${x},${y},${z}`),
      visitBefore: (x, y, z) => visitedBefore.push(`${x},${y},${z}`),
      onDifference: (x, y, z, oldState, newState) =>
        differences.push({
          position: [x, y, z],
          before: oldState?.name ?? null,
          after: newState?.name ?? null,
        }),
    });
    differences.sort((a, b) => a.position[0] - b.position[0]);
    return { differences, visitedAfter: visitedAfter.sort(), visitedBefore: visitedBefore.sort() };
  };

  const local = collect(equalLocalEditState);
  assert.deepEqual(local.differences, [
    { position: [3, 0, 0], before: null, after: 'minecraft:gold_block' },
  ]);
  assert.deepEqual(local.visitedAfter, ['1,0,0', '2,0,0', '3,0,0']);
  assert.deepEqual(local.visitedBefore, ['0,0,0', '1,0,0']);

  const deployment = collect(equalDeploymentState);
  assert.deepEqual(deployment.differences, [
    { position: [0, 0, 0], before: 'minecraft:air', after: null },
    { position: [2, 0, 0], before: null, after: 'minecraft:air' },
    { position: [3, 0, 0], before: null, after: 'minecraft:gold_block' },
  ]);
});
