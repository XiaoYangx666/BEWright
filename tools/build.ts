#!/usr/bin/env bun
// Compile the CLI and libraries together so they can all resolve workspace
// source even when there are no previously built declarations on disk.
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
if (!existsSync(tsc)) throw new Error(`TypeScript not found at ${tsc}; run bun install first`);

const cache = join(root, 'cache');
await mkdir(cache, { recursive: true });
const staging = await mkdtemp(join(cache, 'compile-'));
try {
  execFileSync(process.execPath, [tsc, '-p', 'tools/tsconfig.build.json', '--outDir', staging], {
    stdio: 'inherit',
    cwd: root,
  });

  await cp(
    join(root, 'packages', 'blocks', 'src', 'generated'),
    join(staging, 'packages', 'blocks', 'src', 'generated'),
    { recursive: true },
  );

  const outputs = [['src', 'dist']];
  for (const name of ['core', 'blocks', 'authoring', 'runtime', 'bedrock', 'structure', 'preview', 'raster', 'leveldb', 'world'])
    outputs.push([join('packages', name, 'src'), join('packages', name, 'dist')]);
  for (const [from, to] of outputs) {
    await rm(join(root, to), { recursive: true, force: true });
    await rename(join(staging, from), join(root, to));
  }

  // Package managers link the CLI straight to this file.
  if (process.platform !== 'win32') await chmod(join(root, 'dist', 'cli', 'index.js'), 0o755);
} finally {
  await rm(staging, { recursive: true, force: true });
}

console.log('Built the CLI and workspace libraries. Run: bun dist/cli/index.js <command> (or node dist/cli/index.js <command>)');
