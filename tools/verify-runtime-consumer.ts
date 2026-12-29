#!/usr/bin/env bun
// Verify @bewright/runtime as an external consumer would use it: install the
// packed tarballs into an empty project outside the repository, generate
// examples/demo-arch/building.ts through the public package entry, type-check
// that project, and inspect a browser-targeted bundle for dependency leaks.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  exports?: Record<string, Record<string, string> | string>;
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagesDir = resolve(process.argv[2] ?? join(root, 'artifacts', 'packages'));
const keepTemp = process.env.KEEP_TEMP === '1';

const REQUIRED_PACKAGES = ['@bewright/runtime', '@bewright/authoring', '@bewright/blocks', '@bewright/core'];
const BROWSER_ALLOWED_PREFIXES = [
  'node_modules/@bewright/runtime/',
  'node_modules/@bewright/core/',
  'node_modules/@bewright/authoring/dist/definition.js',
];
const BROWSER_ALLOWED_FILES = new Set(['consumer.ts', 'building.ts']);
const BROWSER_FORBIDDEN_TOKENS = [
  'node:',
  '@bewright/preview',
  '@bewright/raster',
  '@bewright/leveldb',
  '@bewright/world',
  '@bewright/blocks',
  '@minecraft/server',
  'server-net',
  'BEGame',
  'bewright-src',
  'workspace:',
  'file:',
];

const CONSUMER_SOURCE = `import arch from './building.ts';
import { block, generateBuilding, Structure } from '@bewright/runtime';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function stateName(structure: Structure, x: number, y: number, z: number): string | null {
  const state = structure.get(x, y, z);
  return state ? state.name : null;
}

const height4 = generateBuilding(arch, { height: 4 });
expect(height4.world instanceof Structure, 'height 4 did not return a Structure');
expect(height4.args.height === 4, 'height 4 arguments were not resolved');
expect(JSON.stringify(height4.bounds) === JSON.stringify({ min: [0, 0, 0], max: [9, 8, 7] }), 'bounds mismatch');
expect(stateName(height4.world, 0, 0, 0) === block('stone').name, 'base floor is not stone');
expect(height4.world.get(4, 1, 3) === null, 'passage should be void');
expect(stateName(height4.world, 4, 4, 3) === block('stone_bricks').name, 'height 4 lintel missing');
expect(height4.world.get(4, 5, 3) === null, 'height 4 lintel is too tall');

const height7 = generateBuilding(arch, { height: 7 });
expect(height7.args.height === 7, 'height 7 arguments were not resolved');
expect(height7.world.get(4, 6, 3) === null, 'height 7 passage should be void');
expect(stateName(height7.world, 4, 7, 3) === block('stone_bricks').name, 'height 7 lintel missing');

const repeat = generateBuilding(arch, { height: 4 });
expect(
  JSON.stringify(repeat.world.snapshot()) === JSON.stringify(height4.world.snapshot()),
  'same source and parameters produced different models',
);

console.log(JSON.stringify({
  ok: true,
  structure: height4.world instanceof Structure,
  bounds: height4.bounds,
  args: height4.args,
  height4Occupied: height4.world.inspect().occupied,
  height7Occupied: height7.world.inspect().occupied,
}));
`;

const STEPPED_CONSUMER_SOURCE = `import demoArch from './building.ts';
import maze from './maze.ts';
import {
  AIR,
  Structure,
  block,
  defineSteppedBuilding,
  generateBuilding,
  generateBuildingSteps,
  type GeneratedBuilding,
  type SteppedBuildingInput,
  type Vec3,
} from '@bewright/runtime';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function collectSteps(steps: Generator<void, GeneratedBuilding, void>): { result: GeneratedBuilding; steps: number } {
  let count = 0;
  for (;;) {
    const next = steps.next();
    count++;
    if (next.done) return { result: next.value, steps: count };
  }
}

const mazeParams = { seed: 7, width: 15, depth: 15, wallHeight: 3 };
const mazeSync = generateBuilding(maze, mazeParams);
const mazeStepped = collectSteps(generateBuildingSteps(maze, mazeParams));
expect(mazeStepped.steps === 28, 'unexpected maze steps: ' + mazeStepped.steps);
expect(
  JSON.stringify(mazeStepped.result.world.snapshot()) === JSON.stringify(mazeSync.world.snapshot()),
  'maze sync/stepped world mismatch',
);
expect(
  JSON.stringify(mazeStepped.result.anchors) === JSON.stringify({ entrance: [1, 1, 0], exit: [13, 1, 14] }),
  'maze anchors mismatch: ' + JSON.stringify(mazeStepped.result.anchors),
);
expect(
  JSON.stringify(mazeSync.anchors) === JSON.stringify(mazeStepped.result.anchors),
  'maze sync/stepped anchors mismatch',
);
expect(mazeSync.world.get(1, 0, 0)?.name === block('stone').name, 'maze floor missing');
expect(mazeSync.world.get(1, 1, 0)?.name === AIR.name, 'maze entrance passage missing');

const builtModel = maze.build(mazeParams);
expect(builtModel instanceof Structure, 'synthesized maze.build did not return a Structure');
expect(
  JSON.stringify(builtModel.snapshot()) === JSON.stringify(mazeSync.world.snapshot()),
  'maze build/runtime mismatch',
);

const demo: Array<{ height: number; steps: number; occupied: number; anchors: number }> = [];
for (const height of [4, 7] as const) {
  const sync = generateBuilding(demoArch, { height });
  const stepped = collectSteps(generateBuildingSteps(demoArch, { height }));
  expect(stepped.steps === 1, 'ordinary demo should finish in one next(), got ' + stepped.steps);
  expect(
    JSON.stringify(stepped.result.world.snapshot()) === JSON.stringify(sync.world.snapshot()),
    'demo sync/stepped mismatch at height ' + height,
  );
  expect(Object.keys(stepped.result.anchors).length === 0, 'ordinary demo should have empty anchors');
  demo.push({ height, steps: stepped.steps, occupied: sync.world.inspect().occupied, anchors: Object.keys(stepped.result.anchors).length });
}

let finallyRan = 0;
const tiny: SteppedBuildingInput = {
  id: 'smoke-stepped',
  name: 'Smoke Stepped',
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  *buildSteps() {
    try {
      yield;
      yield;
      return { model: new Structure(), anchors: { origin: [0, 0, 0] } };
    } finally {
      finallyRan++;
    }
  },
};
const tinyDef = defineSteppedBuilding(tiny);
const tinyIterator: Generator<void, GeneratedBuilding, void> = generateBuildingSteps(tinyDef);
expect(tinyIterator.next().done === false, 'tiny stepped generator should yield');
expect(tinyIterator.return(undefined as never).done === true, 'tiny cancellation should close');

console.log(JSON.stringify({
  ok: true,
  maze: { steps: mazeStepped.steps, anchors: mazeSync.anchors },
  demo,
  cancellationFinally: finallyRan,
}));
`;

const PROGRAM_CONSUMER_SOURCE = `import {
  ProgramError,
  Structure,
  block,
  generateBuilding,
  generateBuildingSteps,
  parseProgram,
  type GeneratedBuilding,
  type ProgramV1,
} from '@bewright/runtime';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function collectSteps(steps: Generator<void, GeneratedBuilding, void>): { result: GeneratedBuilding; steps: number } {
  let count = 0;
  for (;;) {
    const next = steps.next();
    count++;
    if (next.done) return { result: next.value, steps: count };
  }
}

const program: ProgramV1 = {
  version: 1,
  id: 'consumer-program',
  bounds: { min: [0, 0, 0], max: [8, 6, 4] },
  params: { height: { type: 'int', default: 2, min: 1, max: 3 } },
  body: [
    { op: 'fill', min: [0, 0, 0], max: [8, 1, 4], block: 'minecraft:stone' },
    { op: 'let', name: 'h', value: 'height' },
    {
      op: 'repeat',
      index: 'i',
      count: 'h',
      body: [
        {
          op: 'if',
          test: ['<', 'i', 2],
          then: [
            {
              op: 'fill',
              min: [0, ['+', 'i', 1], 0],
              max: [8, ['+', 'i', 2], 4],
              block: 'minecraft:glass',
            },
          ],
          else: [{ op: 'set', at: ['i', ['+', 'i', 1], 0], block: 'minecraft:gold_block' }],
        },
      ],
    },
    { op: 'anchor', name: 'entrance', at: [0, 1, 0] },
    { op: 'anchor', name: 'exit', at: [7, 1, 3] },
  ],
};

let syntaxRejected = false;
try {
  parseProgram('{');
} catch (error) {
  syntaxRejected = error instanceof ProgramError && error.code === 'SYNTAX';
}
expect(syntaxRejected, 'parseProgram did not reject invalid JSON with ProgramError SYNTAX');

const programText = JSON.stringify(program, null, 2);
const definition = parseProgram(programText, { opsPerStep: 4 });
const sync = generateBuilding(definition, { height: 2 });
const stepped = collectSteps(generateBuildingSteps(definition, { height: 2 }));
expect(stepped.steps > 1, 'program generateBuildingSteps did not yield multiple steps: ' + stepped.steps);
expect(
  JSON.stringify(stepped.result.world.snapshot()) === JSON.stringify(sync.world.snapshot()),
  'program sync/stepped world mismatch',
);
expect(
  JSON.stringify(stepped.result.anchors) === JSON.stringify({ entrance: [0, 1, 0], exit: [7, 1, 3] }),
  'program anchors mismatch: ' + JSON.stringify(stepped.result.anchors),
);
expect(sync.world.get(0, 0, 0)?.name === block('stone').name, 'program floor cell missing');
expect(sync.world.get(7, 1, 3)?.name === block('glass').name, 'program looped glass cell missing');
expect(sync.world instanceof Structure, 'program model is not a Structure');
expect(sync.args.height === 2 && sync.args.seed === 1, 'program args mismatch: ' + JSON.stringify(sync.args));

console.log(JSON.stringify({
  ok: true,
  steps: stepped.steps,
  anchors: sync.anchors,
  args: sync.args,
  occupied: sync.world.inspect().occupied,
}));
`;

const STEPPED_BROWSER_ALLOWED_FILES = new Set(['stepped-consumer.ts', 'building.ts', 'maze.ts']);
const PROGRAM_BROWSER_ALLOWED_FILES = new Set(['program-consumer.ts']);

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      lib: ['ES2023', 'DOM'],
      types: [],
    },
    include: ['consumer.ts', 'building.ts', 'stepped-consumer.ts', 'maze.ts', 'program-consumer.ts'],
  },
  null,
  2,
);

function assertPublicImports(source: string, label: string, allowed: readonly string[]): void {
  for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^;]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const specifier = match[1]!;
    if (specifier.startsWith('./') || specifier.startsWith('../')) continue;
    if (allowed.includes(specifier)) continue;
    throw new Error(`${label} imports a non-public or unexpected module: ${specifier}`);
  }
}

function run(command: readonly string[], cwd: string): string {
  return execFileSync(process.execPath, command, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await directorySize(path);
    else if (entry.isFile()) total += (await stat(path)).size;
  }
  return total;
}

async function checkInstalledPackage(directory: string, installedRoot: string): Promise<void> {
  const runtimeManifest = JSON.parse(
    await readFile(join(installedRoot, '@bewright', 'runtime', 'package.json'), 'utf8'),
  ) as Manifest;
  const runtimeDependencies = Object.keys(runtimeManifest.dependencies ?? {}).sort();
  if (JSON.stringify(runtimeDependencies) !== JSON.stringify(['@bewright/authoring', '@bewright/core']))
    throw new Error(`Unexpected @bewright/runtime dependencies: ${runtimeDependencies.join(', ')}`);
  for (const [name, range] of Object.entries(runtimeManifest.dependencies ?? {})) {
    if (range.startsWith('workspace:') || range.startsWith('file:'))
      throw new Error(`@bewright/runtime dependency ${name} still uses a local range: ${range}`);
  }
  const rootConditions = runtimeManifest.exports?.['.'];
  if (!rootConditions || typeof rootConditions === 'string' || 'bewright-src' in rootConditions)
    throw new Error('Packed @bewright/runtime manifest must expose only built conditions');
  if (!('types' in rootConditions) || !('import' in rootConditions))
    throw new Error('Packed @bewright/runtime manifest is missing types/import conditions');

  const forbidden = [root, root.replaceAll('\\', '/'), 'workspace:', 'bewright-src'];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const label = relative(directory, path);
      if (entry.isSymbolicLink()) throw new Error(`Installed package contains a symlink: ${label}`);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const source = await readFile(path, 'utf8');
      for (const token of forbidden)
        if (source.includes(token)) throw new Error(`Installed ${label} references ${token}`);
      if (entry.name === 'package.json' && source.includes('file:'))
        throw new Error(`Installed ${label} still contains a file: dependency`);
    }
  };
  await visit(join(installedRoot, '@bewright'));
}

async function main(): Promise<void> {
  const workspacePackages: Manifest[] = [];
  for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    workspacePackages.push(
      JSON.parse(await readFile(join(root, 'packages', entry.name, 'package.json'), 'utf8')) as Manifest,
    );
  }
  const tarballs = new Map<string, string>();
  for (const manifest of workspacePackages) {
    const file = join(
      packagesDir,
      `${manifest.name.replace(/^@/, '').replaceAll('/', '-')}-${manifest.version}.tgz`,
    );
    if (REQUIRED_PACKAGES.includes(manifest.name) && !(await stat(file).catch(() => null)))
      throw new Error(`Missing packed artifact ${file}; run "bun tools/pack-packages.ts" first`);
    if (await stat(file).catch(() => null)) tarballs.set(manifest.name, file);
  }
  const runtimeTarball = tarballs.get('@bewright/runtime');
  if (!runtimeTarball) throw new Error('Missing packed @bewright/runtime artifact');

  const consumerDir = await mkdtemp(join(tmpdir(), 'bewright-runtime-consumer-'));
  try {
    const overrides = Object.fromEntries(
      [...tarballs].filter(([name]) => name !== '@bewright/runtime').map(([name, file]) => [
        name,
        `file:${file.replaceAll('\\', '/')}`,
      ]),
    );
    await writeFile(
      join(consumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'bewright-runtime-consumer',
          private: true,
          type: 'module',
          dependencies: { '@bewright/runtime': `file:${runtimeTarball.replaceAll('\\', '/')}` },
          overrides,
        },
        null,
        2,
      ) + '\n',
    );
    await copyFile(join(root, 'examples', 'demo-arch', 'building.ts'), join(consumerDir, 'building.ts'));
    const mazeSource = await readFile(join(root, 'examples', 'procedural-maze', 'building.ts'), 'utf8');
    assertPublicImports(mazeSource, 'examples/procedural-maze/building.ts', ['@bewright/runtime']);
    await writeFile(join(consumerDir, 'maze.ts'), mazeSource);
    await writeFile(join(consumerDir, 'consumer.ts'), CONSUMER_SOURCE);
    await writeFile(join(consumerDir, 'stepped-consumer.ts'), STEPPED_CONSUMER_SOURCE);
    await writeFile(join(consumerDir, 'program-consumer.ts'), PROGRAM_CONSUMER_SOURCE);
    await writeFile(join(consumerDir, 'tsconfig.json'), TSCONFIG + '\n');

    run(['install'], consumerDir);
    const installedRoot = join(consumerDir, 'node_modules');
    await checkInstalledPackage(consumerDir, installedRoot);

    const result = JSON.parse(run(['consumer.ts'], consumerDir)) as {
      ok: boolean;
      structure: boolean;
      bounds: unknown;
      args: Record<string, unknown>;
      height4Occupied: number;
      height7Occupied: number;
    };
    if (!result.ok || !result.structure) throw new Error('Consumer run did not return a Structure');

    // Type-check the isolated project so declaration resolution cannot fall back
    // to the repository's workspace links.
    run(['check', '--no-script'], consumerDir);

    run(
      [
        'build',
        'consumer.ts',
        '--target=browser',
        '--format=esm',
        '--outdir=browser-dist',
        '--metafile=browser-meta.json',
      ],
      consumerDir,
    );
    const meta = JSON.parse(await readFile(join(consumerDir, 'browser-meta.json'), 'utf8')) as {
      inputs: Record<string, unknown>;
      outputs: Record<string, { bytes: number; imports: unknown[]; inputs: Record<string, unknown> }>;
    };
    for (const input of Object.keys(meta.inputs)) {
      const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '');
      const allowed =
        BROWSER_ALLOWED_FILES.has(normalized) ||
        BROWSER_ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
      if (!allowed) throw new Error(`Browser bundle pulled an unexpected input: ${normalized}`);
      for (const token of BROWSER_FORBIDDEN_TOKENS)
        if (normalized.includes(token)) throw new Error(`Browser bundle input leaks ${token}: ${normalized}`);
    }
    const outputs = Object.entries(meta.outputs);
    if (outputs.length !== 1) throw new Error(`Expected one browser bundle, got ${outputs.length}`);
    const [outputPath, output] = outputs[0]!;
    if (output.imports.length) throw new Error(`Browser bundle has external imports: ${output.imports.join(', ')}`);
    const bundlePath = join(consumerDir, 'browser-dist', outputPath);
    const bundle = await readFile(bundlePath, 'utf8');
    for (const token of [...BROWSER_FORBIDDEN_TOKENS, root, root.replaceAll('\\', '/')])
      if (bundle.includes(token)) throw new Error(`Browser bundle leaks ${token}`);
    const browserResult = JSON.parse(run([bundlePath], consumerDir)) as { ok: boolean };
    if (!browserResult.ok) throw new Error('Browser bundle did not generate the expected model');

    const steppedResult = JSON.parse(run(['stepped-consumer.ts'], consumerDir)) as {
      ok: boolean;
      maze: { steps: number; anchors: Record<string, number[]> };
      demo: Array<{ height: number; steps: number; occupied: number; anchors: number }>;
      cancellationFinally: number;
    };
    if (!steppedResult.ok) throw new Error('Stepped consumer did not succeed');
    if (steppedResult.maze.steps !== 28)
      throw new Error(`Stepped maze expected 28 steps, got ${steppedResult.maze.steps}`);
    if (JSON.stringify(steppedResult.maze.anchors) !== JSON.stringify({ entrance: [1, 1, 0], exit: [13, 1, 14] }))
      throw new Error(`Stepped maze anchors mismatch: ${JSON.stringify(steppedResult.maze.anchors)}`);
    if (steppedResult.demo.map((entry) => entry.height).join(',') !== '4,7')
      throw new Error('Stepped consumer did not verify demo heights 4 and 7');
    if (steppedResult.cancellationFinally !== 1)
      throw new Error('Stepped consumer cancellation did not reach finally');

    run(
      [
        'build',
        'stepped-consumer.ts',
        '--target=browser',
        '--format=esm',
        '--outdir=browser-stepped-dist',
        '--metafile=browser-stepped-meta.json',
      ],
      consumerDir,
    );
    const steppedMeta = JSON.parse(
      await readFile(join(consumerDir, 'browser-stepped-meta.json'), 'utf8'),
    ) as {
      inputs: Record<string, unknown>;
      outputs: Record<string, { bytes: number; imports: unknown[]; inputs: Record<string, unknown> }>;
    };
    for (const input of Object.keys(steppedMeta.inputs)) {
      const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '');
      const allowed =
        STEPPED_BROWSER_ALLOWED_FILES.has(normalized) ||
        BROWSER_ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
      if (!allowed) throw new Error(`Stepped browser bundle pulled an unexpected input: ${normalized}`);
      for (const token of BROWSER_FORBIDDEN_TOKENS)
        if (normalized.includes(token)) throw new Error(`Stepped browser bundle input leaks ${token}: ${normalized}`);
    }
    const steppedOutputs = Object.entries(steppedMeta.outputs);
    if (steppedOutputs.length !== 1)
      throw new Error(`Expected one stepped browser bundle, got ${steppedOutputs.length}`);
    const [steppedOutputPath, steppedOutput] = steppedOutputs[0]!;
    if (steppedOutput.imports.length)
      throw new Error(`Stepped browser bundle has external imports: ${steppedOutput.imports.join(', ')}`);
    const steppedBundlePath = join(consumerDir, 'browser-stepped-dist', steppedOutputPath);
    const steppedBundle = await readFile(steppedBundlePath, 'utf8');
    for (const token of [...BROWSER_FORBIDDEN_TOKENS, root, root.replaceAll('\\', '/')])
      if (steppedBundle.includes(token)) throw new Error(`Stepped browser bundle leaks ${token}`);
    const steppedBrowserResult = JSON.parse(run([steppedBundlePath], consumerDir)) as {
      ok: boolean;
      maze: { steps: number };
    };
    if (!steppedBrowserResult.ok || steppedBrowserResult.maze.steps !== 28)
      throw new Error('Stepped browser bundle did not generate the expected maze');

    const programResult = JSON.parse(run(['program-consumer.ts'], consumerDir)) as {
      ok: boolean;
      steps: number;
      anchors: Record<string, number[]>;
      args: Record<string, unknown>;
      occupied: number;
    };
    if (!programResult.ok) throw new Error('Program consumer did not succeed');
    if (programResult.steps <= 1)
      throw new Error(`Program consumer expected multiple steps, got ${programResult.steps}`);
    if (JSON.stringify(programResult.anchors) !== JSON.stringify({ entrance: [0, 1, 0], exit: [7, 1, 3] }))
      throw new Error(`Program consumer anchors mismatch: ${JSON.stringify(programResult.anchors)}`);

    run(
      [
        'build',
        'program-consumer.ts',
        '--target=browser',
        '--format=esm',
        '--outdir=browser-program-dist',
        '--metafile=browser-program-meta.json',
      ],
      consumerDir,
    );
    const programMeta = JSON.parse(
      await readFile(join(consumerDir, 'browser-program-meta.json'), 'utf8'),
    ) as {
      inputs: Record<string, unknown>;
      outputs: Record<string, { bytes: number; imports: unknown[]; inputs: Record<string, unknown> }>;
    };
    for (const input of Object.keys(programMeta.inputs)) {
      const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '');
      const allowed =
        PROGRAM_BROWSER_ALLOWED_FILES.has(normalized) ||
        BROWSER_ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
      if (!allowed) throw new Error(`Program browser bundle pulled an unexpected input: ${normalized}`);
      for (const token of BROWSER_FORBIDDEN_TOKENS)
        if (normalized.includes(token)) throw new Error(`Program browser bundle input leaks ${token}: ${normalized}`);
    }
    const programOutputs = Object.entries(programMeta.outputs);
    if (programOutputs.length !== 1)
      throw new Error(`Expected one program browser bundle, got ${programOutputs.length}`);
    const [programOutputPath, programOutput] = programOutputs[0]!;
    if (programOutput.imports.length)
      throw new Error(`Program browser bundle has external imports: ${programOutput.imports.join(', ')}`);
    const programBundlePath = join(consumerDir, 'browser-program-dist', programOutputPath);
    const programBundle = await readFile(programBundlePath, 'utf8');
    for (const token of [...BROWSER_FORBIDDEN_TOKENS, root, root.replaceAll('\\', '/')])
      if (programBundle.includes(token)) throw new Error(`Program browser bundle leaks ${token}`);
    const programBrowserResult = JSON.parse(run([programBundlePath], consumerDir)) as {
      ok: boolean;
      steps: number;
    };
    if (!programBrowserResult.ok || programBrowserResult.steps <= 1)
      throw new Error('Program browser bundle did not run the looped program');

    const tarballSizes = Object.fromEntries(
      await Promise.all(
        [...tarballs].map(async ([name, file]) => [name, (await stat(file)).size] as const),
      ),
    );
    const installedBytes = await directorySize(installedRoot);
    if (tarballSizes['@bewright/runtime']! > 256 * 1024)
      throw new Error(`@bewright/runtime tarball is unexpectedly large: ${tarballSizes['@bewright/runtime']} bytes`);
    if (output.bytes > 512 * 1024)
      throw new Error(`Browser bundle is unexpectedly large: ${output.bytes} bytes`);

    console.log(
      JSON.stringify(
        {
          consumerDir: keepTemp ? consumerDir : undefined,
          dependencies: Object.keys(JSON.parse(await readFile(join(installedRoot, '@bewright', 'runtime', 'package.json'), 'utf8')).dependencies ?? {}),
          generated: result,
          typecheck: 'passed',
          browser: {
            output: outputPath,
            bytes: output.bytes,
            inputs: Object.keys(meta.inputs).sort(),
          },
          stepped: {
            runtime: steppedResult,
            browser: {
              output: steppedOutputPath,
              bytes: steppedOutput.bytes,
              inputs: Object.keys(steppedMeta.inputs).sort(),
            },
          },
          program: {
            runtime: programResult,
            browser: {
              output: programOutputPath,
              bytes: programOutput.bytes,
              inputs: Object.keys(programMeta.inputs).sort(),
            },
          },
          sizes: {
            tarballs: tarballSizes,
            installedNodeModulesBytes: installedBytes,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    if (!keepTemp) await rm(consumerDir, { recursive: true, force: true });
  }
}

await main();
