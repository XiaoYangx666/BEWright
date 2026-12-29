import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { configuredWorldsDir } from '../../project/config.js';

export { createBedrockWorld } from '@bewright/world/bedrock';
export type { CreatedWorld, NewWorldOptions } from '@bewright/world/bedrock';

const runTasklist = promisify(execFile);

export async function minecraftRunning(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  for (const image of ['Minecraft.Windows.exe', 'bedrock_server.exe']) {
    const { stdout } = await runTasklist('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], {
      windowsHide: true,
      timeout: 4000,
    }).catch((error: Error) => {
      throw new Error('Could not check whether Minecraft is running. For an isolated new world, use --local.', {
        cause: error,
      });
    });
    if (stdout.toLowerCase().includes(image.toLowerCase())) return image;
  }
  return undefined;
}

export async function defaultMinecraftWorldsDir() {
  const configured = await configuredWorldsDir('bedrock');
  if (configured) return configured;
  if (process.platform !== 'win32')
    throw new Error('Automatic Bedrock world discovery only supports Windows; pass --worlds-dir explicitly');
  const usersRoot = resolve(homedir(), 'AppData', 'Roaming', 'Minecraft Bedrock', 'Users');
  return await readdirFirst(usersRoot);
}

async function readdirFirst(usersRoot: string): Promise<string> {
  const { readdir, stat } = await import('node:fs/promises');
  for (const user of (await readdir(usersRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory())) {
    const candidate = join(usersRoot, user.name, 'games', 'com.mojang', 'minecraftWorlds');
    if ((await stat(candidate).catch(() => undefined))?.isDirectory()) return candidate;
  }
  throw new Error(`No Bedrock minecraftWorlds directory found under ${usersRoot}; pass --worlds-dir explicitly`);
}
