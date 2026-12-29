#!/usr/bin/env bun
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAddonManifest } from './src/constants.js';

const ALLOWED_EXTERNALS = new Set(['@minecraft/server', '@minecraft/server-net', '@minecraft/server-admin']);

type BuildOutput = {
  path?: string;
  text(): Promise<string>;
};

type MetaImport = {
  path?: string;
  original?: string;
  external?: boolean;
};

type BuildResult = {
  success: boolean;
  logs: Array<{ message?: string }>;
  outputs: BuildOutput[];
  metafile?: {
    inputs?: Record<string, { imports?: MetaImport[] }>;
    outputs?: Record<string, { imports?: MetaImport[] }>;
  };
};

function parseOut(argv: readonly string[]): string {
  let out: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--out') {
      out = argv[++index];
      if (!out) throw new Error('--out requires a directory argument');
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
      if (!out) throw new Error('--out requires a directory argument');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!out) throw new Error('Usage: bun apps/addon/build.ts --out <new directory>');
  return out;
}

function extractImports(script: string): string[] {
  const specifiers = new Set<string>();
  for (const match of script.matchAll(
    /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
  ))
    specifiers.add(match[1]!);
  for (const match of script.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g))
    specifiers.add(match[1]!);
  return [...specifiers].sort();
}

async function main(): Promise<void> {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const outArg = parseOut(process.argv.slice(2));
  const outDir = resolve(process.cwd(), outArg);
  const existing = await stat(outDir).catch(() => undefined);
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`--out exists and is not a directory: ${outDir}`);
    const entries = await readdir(outDir);
    if (entries.length > 0) throw new Error(`--out must be a new or empty directory: ${outDir}`);
  }

  const bun = (
    globalThis as unknown as {
      Bun?: { build(options: Record<string, unknown>): Promise<BuildResult> };
    }
  ).Bun;
  if (!bun) throw new Error('bun apps/addon/build.ts must run under Bun');

  const entryPath = join(root, 'apps', 'addon', 'src', 'main.ts');
  const result = await bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'esm',
    conditions: ['bewright-src'],
    external: [...ALLOWED_EXTERNALS],
    minify: false,
    sourcemap: 'none',
    metafile: true,
    write: false,
  });
  if (!result.success) {
    const logs = result.logs.map((log) => log.message ?? JSON.stringify(log)).join('\n');
    throw new Error(`Addon bundle failed:\n${logs}`);
  }
  const jsOutput = result.outputs.find((output) => output.path?.endsWith('.js')) ?? result.outputs[0];
  if (!jsOutput) throw new Error('Addon bundle produced no JavaScript output');
  const script = await jsOutput.text();

  const externalImports = new Set(extractImports(script));
  for (const output of Object.values(result.metafile?.outputs ?? {})) {
    for (const item of output.imports ?? []) {
      if (item.external && item.path) externalImports.add(item.original ?? item.path);
    }
  }
  for (const input of Object.values(result.metafile?.inputs ?? {})) {
    for (const item of input.imports ?? []) {
      if (item.external && item.path) externalImports.add(item.original ?? item.path);
    }
  }
  const externals = [...externalImports].sort();
  for (const specifier of externals) {
    if (specifier.startsWith('node:') || specifier.startsWith('bun:'))
      throw new Error(`Forbidden runtime import in addon bundle: ${specifier}`);
    if (!ALLOWED_EXTERNALS.has(specifier))
      throw new Error(`Unexpected external import in addon bundle: ${specifier}`);
  }
  for (const expected of ALLOWED_EXTERNALS) {
    if (!externalImports.has(expected))
      throw new Error(`Addon bundle is missing runtime external import: ${expected}`);
  }
  const forbidden = ['require(', 'node:', 'bun:'];
  for (const token of forbidden) {
    if (script.includes(token)) throw new Error(`Addon bundle contains forbidden token: ${token}`);
  }
  if (script.includes(root)) throw new Error('Addon bundle contains an absolute workspace path');

  const manifest = createAddonManifest();
  await mkdir(join(outDir, 'scripts'), { recursive: true });
  await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(outDir, 'scripts', 'main.js'), script);
  console.log(
    `Built BEWright addon at ${outDir} (externals: ${externals.join(', ')}; script bytes: ${Buffer.byteLength(script)})`,
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
