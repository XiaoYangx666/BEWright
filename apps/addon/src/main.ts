import { system, world } from '@minecraft/server';
import { secrets, variables, type SecretString } from '@minecraft/server-admin';
import { HttpHeader, websocket } from '@minecraft/server-net';
import { startBuild as sdkStartBuild } from '@bewright/bedrock';
import {
  createAddonController,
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
  return { url, bounds, token };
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
  startBuild(definition, options) {
    return sdkStartBuild(definition, options);
  },
  log(level, message) {
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
  },
};

const addon = createAddonController(host);
let started = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (started) return;
  started = true;
  addon.start();
});
