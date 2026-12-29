import {
  BlockPermutation,
  BlockVolume,
  system,
  world,
  type Block,
  type Dimension,
  type Vector3,
} from '@minecraft/server';
import type { InstanceManagerHost, InstanceWorldHost, WorldReadOptions, WorldBlockRead } from './host.js';
import type { InstancePropertyStore } from './store.js';
import {
  type BlockState,
  type Box,
  type Vec3,
  canonicalState,
  errorMessage,
  instanceError,
  isPlainObject,
  isSafeInteger,
  isUnloadedError,
} from './types.js';

const SPECIAL_RESTORE_COMPONENTS = new Set([
  'minecraft:inventory',
  'minecraft:sign',
  'minecraft:record_player',
  'minecraft:fluid_container',
  'minecraft:dynamic_properties',
  'minecraft:piston',
]);

function unloadedError(error: unknown): Error | undefined {
  if (!isUnloadedError(error)) return undefined;
  return instanceError('UNLOADED', errorMessage(error));
}

function snapshotStates(states: Record<string, boolean | number | string>): Record<string, boolean | number | string> {
  const result: Record<string, boolean | number | string> = {};
  for (const key of Object.keys(states).sort()) result[key] = states[key]!;
  return result;
}

export function createBedrockPropertyStore(source: typeof world = world): InstancePropertyStore {
  return {
    get(key) {
      const value = source.getDynamicProperty(key);
      return typeof value === 'string' ? value : undefined;
    },
    set(key, value) {
      source.setDynamicProperty(key, value);
    },
    remove(key) {
      source.setDynamicProperty(key, undefined);
    },
    listKeys(prefix) {
      return source.getDynamicPropertyIds().filter((key) => key.startsWith(prefix));
    },
    totalBytes() {
      return source.getDynamicPropertyTotalByteCount();
    },
  };
}

export type BedrockWorldHostOptions = Readonly<{
  dimension?: Dimension;
  /**
   * Override the conservative special-data check used by snapshots. Return a
   * non-empty reason to mark a cell non-restorable.
   */
  isRestorableBlock?: (block: Block) => string | undefined;
}>;

function defaultRestoreUnsupportedReason(block: Block): string | undefined {
  if (typeof block.getComponents !== 'function') return undefined;
  for (const component of block.getComponents()) {
    const typeId = (component as { typeId?: unknown }).typeId;
    if (typeof typeId === 'string' && SPECIAL_RESTORE_COMPONENTS.has(typeId))
      return `block has special component ${typeId}`;
  }
  return undefined;
}

export function createBedrockWorldHost(options: BedrockWorldHostOptions = {}): InstanceWorldHost {
  const getDimension = (): Dimension => options.dimension ?? world.getDimension('overworld');

  const permutationCache = new Map<string, BlockPermutation>();

  function resolvePermutation(state: BlockState): BlockPermutation {
    const canonical = canonicalState(state);
    const cacheKey = `${canonical.name}|${JSON.stringify(canonical.states ?? {})}`;
    const cached = permutationCache.get(cacheKey);
    if (cached) return cached;
    let permutation: BlockPermutation;
    try {
      permutation = BlockPermutation.resolve(canonical.name as never, { ...(canonical.states ?? {}) } as never);
    } catch (error) {
      throw instanceError('INVALID', `Failed to resolve block state ${canonical.name}: ${errorMessage(error)}`);
    }
    if (!permutation) throw instanceError('INVALID', `Block state ${canonical.name} resolved to no permutation`);
    const actual = permutation.getAllStates();
    for (const [name, expected] of Object.entries(canonical.states ?? {})) {
      if (!Object.hasOwn(actual, name))
        throw instanceError(
          'INVALID',
          `Block state ${canonical.name} was resolved without requested state ${name}`,
        );
      if (actual[name] !== expected)
        throw instanceError(
          'INVALID',
          `Block state ${canonical.name} resolved ${name}=${String(actual[name])}, expected ${String(expected)}`,
        );
    }
    permutationCache.set(cacheKey, permutation);
    return permutation;
  }

  return {
    readBlock(location: Vec3, readOptions: WorldReadOptions = {}): WorldBlockRead {
      if (!Array.isArray(location) || location.length !== 3 || !location.every(isSafeInteger))
        throw instanceError('INVALID', 'Block location must be three safe integers');
      const vector: Vector3 = { x: location[0], y: location[1], z: location[2] };
      let block: Block | undefined;
      try {
        block = getDimension().getBlock(vector);
      } catch (error) {
        const unloaded = unloadedError(error);
        if (unloaded) throw unloaded;
        throw instanceError('WRITE_FAILED', `Failed to read block at ${vector.x},${vector.y},${vector.z}: ${errorMessage(error)}`);
      }
      if (!block)
        throw instanceError('UNLOADED', `Unloaded chunk at ${vector.x},${vector.y},${vector.z}`);
      let states: Record<string, boolean | number | string>;
      try {
        states = snapshotStates(block.permutation.getAllStates());
      } catch (error) {
        const unloaded = unloadedError(error);
        if (unloaded) throw unloaded;
        throw instanceError('UNLOADED', `Failed to read block state at ${vector.x},${vector.y},${vector.z}: ${errorMessage(error)}`);
      }
      let unsupported: string | undefined;
      try {
        if (readOptions.checkRestore !== false) {
          unsupported = options.isRestorableBlock
            ? options.isRestorableBlock(block)
            : defaultRestoreUnsupportedReason(block);
        }
      } catch (error) {
        const unloaded = unloadedError(error);
        if (unloaded) throw unloaded;
        throw instanceError('WRITE_FAILED', `Failed to inspect block at ${vector.x},${vector.y},${vector.z}: ${errorMessage(error)}`);
      }
      return {
        state: canonicalState({ name: block.type.id, states }),
        ...(unsupported ? { unsupportedRestore: unsupported } : {}),
      };
    },
    writeBox(box: Box, state: BlockState): void {
      if (!isPlainObject(box))
        throw instanceError('INVALID', 'writeBox requires a half-open box');
      const min = box.min;
      const max = box.max;
      if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3)
        throw instanceError('INVALID', 'writeBox box must have three-component min/max');
      if (![...min, ...max].every(isSafeInteger))
        throw instanceError('INVALID', 'writeBox box must contain safe integers');
      for (let axis = 0; axis < 3; axis++) {
        if (min[axis]! >= max[axis]!)
          throw instanceError('INVALID', 'writeBox box must be non-empty on every axis');
      }
      const permutation = resolvePermutation(state);
      const from: Vector3 = { x: min[0], y: min[1], z: min[2] };
      const to: Vector3 = { x: max[0] - 1, y: max[1] - 1, z: max[2] - 1 };
      try {
        const volume = new BlockVolume(from, to);
        getDimension().fillBlocks(volume, permutation);
      } catch (error) {
        const unloaded = unloadedError(error);
        if (unloaded) throw unloaded;
        throw instanceError(
          'WRITE_FAILED',
          `Bedrock fill failed at ${from.x},${from.y},${from.z}..${to.x},${to.y},${to.z}: ${errorMessage(error)}`,
        );
      }
    },
    validateState(state: BlockState): void {
      resolvePermutation(state);
    },
    resolveState(state: BlockState): BlockState {
      const permutation = resolvePermutation(state);
      const states = snapshotStates(permutation.getAllStates() as Record<string, boolean | number | string>);
      return canonicalState({ name: permutation.type.id, states });
    },
  };
}

export type BedrockInstanceHostOptions = BedrockWorldHostOptions &
  Readonly<{
    propertyStore?: InstancePropertyStore;
  }>;

export function createBedrockInstanceHost(
  options: BedrockInstanceHostOptions = {},
): InstanceManagerHost {
  return {
    kv: options.propertyStore ?? createBedrockPropertyStore(world),
    world: createBedrockWorldHost(options),
    schedule(callback) {
      system.run(callback);
    },
    currentTick() {
      return system.currentTick;
    },
    now() {
      return Date.now();
    },
    log(level, message) {
      if (level === 'error') console.error(message);
      else if (level === 'warn') console.warn(message);
      else console.log(message);
    },
  };
}
