import { BlockPermutation, system, world } from '@minecraft/server';
import { secrets, variables, type SecretString } from '@minecraft/server-admin';
import { HttpHeader, websocket } from '@minecraft/server-net';
import { startBuild as sdkStartBuild, startPlacement as sdkStartPlacement } from '@bewright/bedrock';
import { createAreaPool } from './areas.js';
import { createBedrockInstanceHost } from './instances/bedrock.js';
import {
  createAddonController,
  type AddonBlockState,
  type AddonBox,
  type AddonHost,
  type AddonInspectBlock,
  type AddonRawConfig,
  type AddonSocket,
} from './controller.js';

function readRawConfig(): AddonRawConfig {
  let url: unknown;
  let bounds: unknown;
  let token: unknown;
  try {
    url = variables.get('bewrightUrl');
  } catch {
    url = undefined;
  }
  try {
    bounds = variables.get('bewrightBounds');
  } catch {
    bounds = undefined;
  }
  try {
    token = secrets.get('bewrightToken');
  } catch {
    token = undefined;
  }
  let verification: unknown;
  try {
    verification = variables.get('bewrightVerification');
  } catch {
    verification = 'full';
  }
  let blockPolicy: unknown;
  try {
    blockPolicy = variables.get('bewrightBlockPolicy');
  } catch {
    blockPolicy = undefined;
  }
  let instancePermissions: unknown;
  try {
    instancePermissions = variables.get('bewrightInstancePermissions');
  } catch {
    instancePermissions = undefined;
  }
  let protectedAreas: unknown;
  try {
    protectedAreas = variables.get('bewrightProtectedAreas');
  } catch {
    protectedAreas = undefined;
  }
  let planLimits: unknown;
  try {
    planLimits = variables.get('bewrightPlanLimits');
  } catch {
    planLimits = undefined;
  }
  let instanceLimits: unknown;
  try {
    instanceLimits = variables.get('bewrightInstanceLimits');
  } catch {
    instanceLimits = undefined;
  }
  let planOrder: unknown;
  try {
    planOrder = variables.get('bewrightPlanOrder');
  } catch {
    planOrder = undefined;
  }
  let planBatchMode: unknown;
  try {
    planBatchMode = variables.get('bewrightPlanBatchMode');
  } catch {
    planBatchMode = undefined;
  }
  return {
    url,
    bounds,
    token,
    verification,
    ...(blockPolicy === undefined ? {} : { blockPolicy }),
    ...(instancePermissions === undefined ? {} : { instancePermissions }),
    ...(protectedAreas === undefined ? {} : { protectedAreas }),
    ...(planLimits === undefined ? {} : { planLimits }),
    ...(instanceLimits === undefined ? {} : { instanceLimits }),
    ...(planOrder === undefined ? {} : { planOrder }),
    ...(planBatchMode === undefined ? {} : { planBatchMode }),
  };
}

const WORLD_ID_PROPERTY = 'bewright.addon.worldId.v1';

function createOpaqueWorldId(): string {
  const random = `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  return `world-${system.currentTick.toString(36)}-${random}`;
}

let fallbackWorldId: string | undefined;

function getWorldId(): string {
  try {
    const existing = world.getDynamicProperty(WORLD_ID_PROPERTY);
    if (typeof existing === 'string' && existing.length > 0) return existing;
    const generated = (fallbackWorldId ??= createOpaqueWorldId());
    try {
      world.setDynamicProperty(WORLD_ID_PROPERTY, generated);
    } catch {
      // Dynamic properties are unavailable: keep the opaque per-runtime id in memory.
    }
    return generated;
  } catch {
    return (fallbackWorldId ??= createOpaqueWorldId());
  }
}

function stateSnapshot(states: Record<string, boolean | number | string>): Record<string, boolean | number | string> {
  const result: Record<string, boolean | number | string> = {};
  for (const key of Object.keys(states).sort()) result[key] = states[key]!;
  return result;
}

function resolveBlockState(state: AddonBlockState): AddonBlockState {
  const permutation = BlockPermutation.resolve(state.name as never, { ...state.states } as never);
  if (!permutation) throw new Error(`Block state ${state.name} resolved to no permutation`);
  const resolvedStates = stateSnapshot(permutation.getAllStates() as Record<string, boolean | number | string>);
  for (const [key, expected] of Object.entries(state.states)) {
    if (!Object.hasOwn(resolvedStates, key) || resolvedStates[key] !== expected)
      throw new Error(`Block state ${state.name} resolved ${key}=${String(resolvedStates[key])}, expected ${String(expected)}`);
  }
  return { name: permutation.type.id, states: resolvedStates };
}

function inspectBlocks(box: AddonBox): AddonInspectBlock[] {
  const dimension = world.getDimension('overworld');
  const blocks: AddonInspectBlock[] = [];
  for (let x = box.min[0]; x < box.max[0]; x++) {
    for (let y = box.min[1]; y < box.max[1]; y++) {
      for (let z = box.min[2]; z < box.max[2]; z++) {
        const block = dimension.getBlock({ x, y, z });
        if (!block) {
          const error = new Error(`Unloaded chunk at ${x},${y},${z}`) as Error & { code?: string };
          error.code = 'UNLOADED';
          throw error;
        }
        blocks.push({
          x,
          y,
          z,
          name: block.type.id,
          states: stateSnapshot(block.permutation.getAllStates()),
        });
      }
    }
  }
  return blocks;
}

async function connectSocket(url: string, headers: HttpHeader[]): Promise<AddonSocket> {
  const client = await websocket.connect(url, headers);
  return {
    get isOpen() {
      return client.isOpen;
    },
    send(payload: string) {
      client.send(payload);
    },
    close() {
      client.close();
    },
    onMessage(callback: (message: string) => void) {
      client.afterEvents.message.subscribe((event) => callback(event.message));
    },
    onClose(callback: () => void) {
      client.afterEvents.close.subscribe(() => callback());
    },
  };
}

const areas = createAreaPool(() => world.tickingAreaManager, system, console.warn);
const instanceHost = createBedrockInstanceHost();

const host: AddonHost = {
  readConfig: readRawConfig,
  createHeader(key: string, value: string | SecretString) {
    return new HttpHeader(key, value);
  },
  connect: connectSocket,
  schedule(callback: () => void) {
    system.run(callback);
  },
  scheduleTimeout(callback: () => void, ticks: number) {
    return system.runTimeout(callback, ticks);
  },
  clearTimeout(timeoutId: number) {
    system.clearRun(timeoutId);
  },
  currentTick() {
    return system.currentTick;
  },
  getWorldId,
  getOverworld() {
    return world.getDimension('overworld');
  },
  getPlayers() {
    return world.getAllPlayers().map((player) => ({
      name: player.name,
      dimension: player.dimension.id,
      location: { x: player.location.x, y: player.location.y, z: player.location.z },
    }));
  },
  inspectBlocks,
  resolveBlockState,
  instanceHost,
  acquireAreaLease(dimension, box) {
    return areas.lease(dimension, box);
  },
  startBuild(definition, options, bounds) {
    return areas.build(options.dimension, bounds, () => sdkStartBuild(definition, options));
  },
  startPlacement(plan, options) {
    return sdkStartPlacement(plan, options);
  },
  log(level, message) {
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
  },
};

const addon = createAddonController(host);
system.beforeEvents.shutdown.subscribe(() => addon.stop());
let started = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (started) return;
  started = true;
  addon.start();
});
