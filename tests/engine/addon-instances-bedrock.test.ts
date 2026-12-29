import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function runChild(): Promise<void> {
  const bunTest = (await import('bun:' + 'test')) as {
    mock: { module(specifier: string, factory: () => Record<string, unknown>): void };
  };
  const { mock } = bunTest;

  type Vec3 = { x: number; y: number; z: number };
  type MockPermutation = {
    type: { id: string };
    getAllStates(): Record<string, boolean | number | string>;
  };
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const blocks = new Map<string, MockPermutation>();
  const specialBlocks = new Set<string>();
  let fillCalls = 0;
  let componentChecks = 0;
  let blockReads = 0;
  let resolveCalls = 0;
  let fillVolumes: number[] = [];

  function makePermutation(name: string, states: Record<string, boolean | number | string> = {}): MockPermutation {
    const source = { name, states: { ...states } };
    return {
      get type() {
        return { id: source.name };
      },
      getAllStates() {
        return { ...source.states };
      },
    };
  }

  class MockBlockVolume {
    constructor(
      readonly from: Vec3,
      readonly to: Vec3,
    ) {}
    getCapacity(): number {
      return (
        (Math.abs(this.to.x - this.from.x) + 1) *
        (Math.abs(this.to.y - this.from.y) + 1) *
        (Math.abs(this.to.z - this.from.z) + 1)
      );
    }
  }

  const dynamicProperties = new Map<string, boolean | number | string>();
  let currentTick = 0;
  let queue: Array<() => void> = [];

  const dimension = {
    heightRange: { min: -64, max: 320 },
    getBlock(location: Vec3) {
      blockReads++;
      if (location.y < -64 || location.y >= 320) return undefined;
      const existing = blocks.get(key(location.x, location.y, location.z)) ?? makePermutation('minecraft:air');
      const locationKey = key(location.x, location.y, location.z);
      return {
        type: { id: existing.type.id },
        permutation: existing,
        getComponents() {
          componentChecks++;
          return specialBlocks.has(locationKey) ? [{ typeId: 'minecraft:inventory' }] : [];
        },
      };
    },
    fillBlocks(volume: MockBlockVolume, permutation: MockPermutation) {
      fillCalls++;
      fillVolumes.push(volume.getCapacity());
      for (let x = volume.from.x; x <= volume.to.x; x++)
        for (let y = volume.from.y; y <= volume.to.y; y++)
          for (let z = volume.from.z; z <= volume.to.z; z++)
            blocks.set(key(x, y, z), makePermutation(permutation.type.id, permutation.getAllStates()));
      return { getCapacity: () => volume.getCapacity() };
    },
  };

  const mockWorld = {
    getDynamicProperty(name: string) {
      return dynamicProperties.get(name);
    },
    setDynamicProperty(name: string, value?: boolean | number | string) {
      if (value === undefined) dynamicProperties.delete(name);
      else dynamicProperties.set(name, value);
    },
    getDynamicPropertyIds() {
      return [...dynamicProperties.keys()];
    },
    getDynamicPropertyTotalByteCount() {
      let total = 0;
      for (const [name, value] of dynamicProperties) total += name.length + String(value).length;
      return total;
    },
    getDimension() {
      return dimension;
    },
  };

  mock.module('@minecraft/server', () => ({
    BlockPermutation: {
      resolve(name: string, states: Record<string, boolean | number | string> = {}) {
        resolveCalls++;
        if (name === 'minecraft:unknown_block') return undefined;
        return makePermutation(name, states);
      },
    },
    BlockVolume: MockBlockVolume,
    system: {
      get currentTick() {
        return currentTick;
      },
      run(callback: () => void) {
        queue.push(callback);
        return queue.length;
      },
    },
    world: mockWorld,
  }));

  const adapter = (await import(
    new URL('../../apps/addon/src/instances/bedrock.ts', import.meta.url).href
  )) as typeof import('../../apps/addon/src/instances/bedrock.js');
  const instances = (await import(
    new URL('../../apps/addon/src/instances.ts', import.meta.url).href
  )) as typeof import('../../apps/addon/src/instances.js');

  const propertyStore = adapter.createBedrockPropertyStore();
  propertyStore.set('probe.key', 'value');
  assert.equal(propertyStore.get('probe.key'), 'value');
  assert.deepEqual(propertyStore.listKeys('probe.'), ['probe.key']);
  assert.equal(propertyStore.totalBytes?.(), 'probe.key'.length + 'value'.length);
  propertyStore.set('other', 'x');
  assert.deepEqual(propertyStore.listKeys('probe.'), ['probe.key']);
  propertyStore.remove('probe.key');
  assert.equal(propertyStore.get('probe.key'), undefined);
  propertyStore.remove('other');

  const worldHost = adapter.createBedrockWorldHost();
  blocks.clear();
  specialBlocks.clear();
  const read = worldHost.readBlock([0, 0, 0]);
  assert.deepEqual(read, { state: { name: 'minecraft:air', states: {} } });
  const checksBeforeSkip = componentChecks;
  assert.deepEqual(worldHost.readBlock([0, 0, 0], { checkRestore: false }), {
    state: { name: 'minecraft:air', states: {} },
  });
  assert.equal(componentChecks, checksBeforeSkip, 'checkRestore:false skips special-component inspection');
  specialBlocks.add('0,0,0');
  assert.match(worldHost.readBlock([0, 0, 0]).unsupportedRestore ?? '', /inventory/);
  specialBlocks.clear();
  worldHost.writeBox({ min: [0, 0, 0], max: [2, 1, 1] }, instances.canonicalState({ name: 'minecraft:stone', states: {} }));
  assert.equal(fillCalls, 1);
  assert.equal(blocks.get('0,0,0')?.type.id, 'minecraft:stone');
  assert.equal(blocks.get('1,0,0')?.type.id, 'minecraft:stone');
  assert.throws(
    () => worldHost.writeBox({ min: [0, 0, 0], max: [1, 1, 1] }, { name: 'minecraft:unknown_block', states: {} }),
    (error: unknown) => error instanceof instances.InstanceError && error.code === 'INVALID',
  );

  let asyncTicks = 0;
  const host = adapter.createBedrockInstanceHost();
  assert.equal(host.currentTick(), 0);
  host.schedule(() => {
    asyncTicks++;
  });
  assert.equal(queue.length, 1);
  currentTick++;
  const callbacks = queue;
  queue = [];
  for (const callback of callbacks) callback();
  assert.equal(asyncTicks, 1);

  function pump(max = 200): void {
    let rounds = 0;
    while (queue.length > 0) {
      if (rounds++ > max) throw new Error('tick pump limit');
      const next = queue;
      queue = [];
      currentTick++;
      for (const callback of next) callback();
    }
  }

  const manager = instances.createInstanceManager(host, {
    allowedBounds: { min: [-8, -8, -8], max: [32, 8, 32] },
    heightRange: { min: -64, max: 320 },
    permissions: { clear: true },
    authorize: () => true,
  });
  const plan = {
    version: 1 as const,
    size: [2, 1, 1] as [number, number, number],
    palette: [{ name: 'minecraft:stone', states: {} }],
    fills: [[0, 0, 0, 2, 1, 1, 0] as BlockPlacementPlanFill],
  };
  type BlockPlacementPlanFill = [number, number, number, number, number, number, number];
  blocks.clear();
  specialBlocks.clear();
  const session = manager.beginBuild({
    id: 'adapter-e2e',
    plan,
    origin: [0, 0, 0],
    snapshot: true,
  });
  const snapshot = manager.captureSnapshot('adapter-e2e');
  pump();
  const snapResult = await snapshot.done;
  assert.equal(snapResult.complete, true);
  session.recordBatch({
    index: 0,
    writes: [
      {
        box: { min: [0, 0, 0], max: [2, 1, 1] },
        state: { name: 'minecraft:stone', states: {} },
        outcome: 'confirmed',
      },
    ],
  });
  blocks.set('0,0,0', makePermutation('minecraft:stone'));
  blocks.set('1,0,0', makePermutation('minecraft:stone'));
  session.complete();
  assert.ok([...dynamicProperties.keys()].some((name) => name.startsWith('bewright.inst.v1.adapter-e2e')));

  const restore = manager.restore('adapter-e2e');
  pump();
  const restoreResult = await restore.done;
  assert.equal(restoreResult.writtenCells, 2);
  assert.equal(blocks.get('0,0,0')?.type.id, 'minecraft:air');
  assert.equal(blocks.get('1,0,0')?.type.id, 'minecraft:air');
  assert.equal(manager.getInstance('adapter-e2e')?.status, 'restored');

  blocks.set('0,0,0', makePermutation('minecraft:stone'));
  blocks.set('1,0,0', makePermutation('minecraft:stone'));
  const readsBeforeClear = blockReads;
  const resolveBeforeClear = resolveCalls;
  fillVolumes = [];
  const clear = manager.clear({ box: { min: [0, 0, 0], max: [18, 1, 2] } });
  pump();
  const clearResult = await clear.done;
  assert.equal(clearResult.mode, 'fast-chunked');
  assert.equal(clearResult.readCells, 0);
  assert.equal(clearResult.verifiedCells, 0);
  assert.equal(clearResult.totalCells, 36);
  assert.equal(clearResult.writtenCells, 36);
  assert.equal(clearResult.fillCalls, 2, 'box spans two chunk columns');
  assert.equal(blockReads, readsBeforeClear, 'fast clear must not read any cells');
  assert.equal(resolveCalls, resolveBeforeClear, 'air permutation is cached across chunk fills');
  assert.equal(fillVolumes.length, 2);
  assert.ok(fillVolumes.every((volume) => volume <= 32_768));
  assert.equal(blocks.get('0,0,0')?.type.id, 'minecraft:air');
  assert.equal(blocks.get('1,0,0')?.type.id, 'minecraft:air');
  assert.equal(blocks.get('17,0,1')?.type.id, 'minecraft:air');

  console.log('instances-bedrock-child-ok');
}

const child = process.env.BEWRIGHT_INSTANCES_BEDROCK_CHILD;

if (child) {
  await runChild();
} else {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const testFile = fileURLToPath(import.meta.url);
  test('bedrock instance adapter integrates property store, world writes, snapshots, restore and clear', () => {
    const result = spawnSync(process.execPath, ['--conditions=bewright-src', testFile], {
      cwd: repoRoot,
      env: { ...process.env, BEWRIGHT_INSTANCES_BEDROCK_CHILD: '1' },
      encoding: 'utf8',
    });
    assert.equal(
      result.status,
      0,
      `instances bedrock child failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
    assert.match(result.stdout, /instances-bedrock-child-ok/);
  });
}
