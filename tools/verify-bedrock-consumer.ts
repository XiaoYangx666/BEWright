#!/usr/bin/env bun
// Verify @bewright/bedrock as an external consumer would use it: install the
// packed tarballs into an empty project outside the repository, type-check
// against @minecraft/server 2.10.0, and build a minimal behavior pack whose only
// external import is @minecraft/server.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  exports?: Record<string, Record<string, string> | string>;
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagesDir = resolve(process.argv[2] ?? join(root, 'artifacts', 'packages'));
const keepTemp = process.env.KEEP_TEMP === '1';

const REQUIRED_PACKAGES = [
  '@bewright/bedrock',
  '@bewright/runtime',
  '@bewright/authoring',
  '@bewright/blocks',
  '@bewright/core',
];
const BUNDLE_ALLOWED_FILES = new Set(['game-entry.ts', 'building.ts']);
const BUNDLE_ALLOWED_PREFIXES = [
  'node_modules/@bewright/bedrock/dist/',
  'node_modules/@bewright/runtime/dist/',
  'node_modules/@bewright/authoring/dist/definition.js',
  'node_modules/@bewright/core/dist/',
];
const BUNDLE_FORBIDDEN_TOKENS = [
  'node:',
  '@bewright/preview',
  '@bewright/raster',
  '@bewright/leveldb',
  '@bewright/world',
  '@bewright/blocks',
  '@minecraft/server-net',
  '@minecraft/server-ui',
  '@begame/',
  'BEGame',
  'bewright-src',
  'workspace:',
  'file:',
];
const BEDROCK_SMOKE_SOURCE = `import { world } from '@minecraft/server';
import arch from './building.ts';
import { BuildError, startBuild } from '@bewright/bedrock';
import type {
  BuildErrorCode,
  BuildJob,
  BuildLimits,
  BuildOptions,
  BuildPhase,
  BuildProgress,
  BuildResult,
  BuildStats,
} from '@bewright/bedrock';

let started = false;

world.afterEvents.worldLoad.subscribe(() => {
  if (started) return;
  started = true;
  const limits: BuildLimits = { blocksPerTick: 128, callsPerTick: 8, maxChunkRetries: 2 };
  const options: BuildOptions = {
    dimension: world.getDimension('overworld'),
    origin: { x: 0, y: 100, z: 0 },
    allowedBounds: { min: [-64, -64, -64], max: [64, 320, 64] },
    params: { height: 4 },
    limits,
  };
  try {
    const running: BuildJob = startBuild(arch, options);
    const progress: BuildProgress = running.progress;
    console.log('BEWRIGHT_M2|start|' + progress.phase);
    running.done
      .then((result: BuildResult) => {
        const stats: BuildStats = result.stats;
        const bounds = result.bounds;
        console.log('BEWRIGHT_M2|done|' + JSON.stringify({ bounds, stats }));
      })
      .catch((error: unknown) => {
        if (error instanceof BuildError) {
          const code: BuildErrorCode = error.code;
          const phase: BuildPhase | undefined = error.phase;
          console.log('BEWRIGHT_M2|error|' + JSON.stringify({ code, phase, reason: error.reason, stats: error.stats }));
          return;
        }
        console.log('BEWRIGHT_M2|error|' + JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
      });
  } catch (error) {
    console.log('BEWRIGHT_M2|error|' + JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
  }
});
`;

const STEPPED_TYPES_SOURCE = `import type { Dimension, Vector3 } from '@minecraft/server';
import {
  startBuild,
  type BuildErrorCode,
  type BuildJob,
  type BuildLimits,
  type BuildOptions,
  type BuildProgress,
  type BuildResult,
  type BuildStats,
} from '@bewright/bedrock';
import maze from './maze.ts';

export function verifySteppedBedrockTypes(dimension: Dimension): void {
  const limits: BuildLimits = {
    blocksPerTick: 128,
    callsPerTick: 8,
    stepsPerTick: 4,
    maxSteps: 512,
    maxChunkRetries: 2,
    maxBlocks: 10_000,
  };
  const options: BuildOptions = {
    dimension,
    origin: { x: 0, y: 100, z: 0 },
    allowedBounds: { min: [-64, -64, -64], max: [64, 320, 64] },
    params: { seed: 7, width: 15, depth: 15, wallHeight: 3 },
    limits,
  };
  let job: BuildJob;
  try {
    job = startBuild(maze, options);
  } catch (error: unknown) {
    if (error instanceof Error) console.error(error.message);
    return;
  }
  const progress: BuildProgress = job.progress;
  const generationSteps: number = progress.generationSteps;
  job.done.then(
    (result: BuildResult) => {
      const anchors: Readonly<Record<string, Vector3>> = result.anchors;
      const entrance: Vector3 | undefined = anchors.entrance;
      const exit: Vector3 | undefined = anchors.exit;
      const stats: BuildStats = result.stats;
      console.log(JSON.stringify({
        generationSteps,
        stats,
        bounds: result.bounds,
        anchors: {
          entrance: entrance ? [entrance.x, entrance.y, entrance.z] : null,
          exit: exit ? [exit.x, exit.y, exit.z] : null,
        },
      }));
    },
    (error: unknown) => {
      const code = (error as { code?: BuildErrorCode }).code;
      if (code) console.error(String(code));
      else if (error instanceof Error) console.error(error.message);
    },
  );
}
`;

const PROGRAM_TYPES_SOURCE = `import type { Dimension, Vector3 } from '@minecraft/server';
import {
  startBuild,
  type BuildJob,
  type BuildLimits,
  type BuildOptions,
  type BuildProgress,
  type BuildResult,
} from '@bewright/bedrock';
import { parseProgram, type ProgramV1 } from '@bewright/runtime';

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

// Type-check the public parseProgram -> startBuild declaration path.
const definition = parseProgram(JSON.stringify(program), { maxOperations: 20_000 });

export function verifyProgramBedrockTypes(dimension: Dimension): void {
  const limits: BuildLimits = {
    blocksPerTick: 16,
    callsPerTick: 4,
    stepsPerTick: 4,
    maxSteps: 512,
    maxChunkRetries: 2,
    maxBlocks: 1_000,
  };
  const options: BuildOptions = {
    dimension,
    origin: { x: 1, y: 2, z: 3 },
    allowedBounds: { min: [0, 0, 0], max: [16, 16, 16] },
    params: { height: 2 },
    limits,
  };
  const job: BuildJob = startBuild(definition, options);
  const progress: BuildProgress = job.progress;
  const generationSteps: number = progress.generationSteps;
  job.done.then((result: BuildResult) => {
    const anchors: Readonly<Record<string, Vector3>> = result.anchors;
    const entrance: Vector3 | undefined = anchors.entrance;
    const exit: Vector3 | undefined = anchors.exit;
    console.log(
      JSON.stringify({
        generationSteps,
        bounds: result.bounds,
        exit: exit ? [exit.x, exit.y, exit.z] : null,
        entrance: entrance ? [entrance.x, entrance.y, entrance.z] : null,
      }),
    );
  });
}
`;

const PLACEMENT_TYPES_SOURCE = `import type { Dimension } from '@minecraft/server';
import {
  startPlacement,
  type BuildJob,
  type BuildProgress,
  type BuildResult,
  type BuildStats,
  type PlacementOptions,
  type PlacementPlan,
} from '@bewright/bedrock';

export function verifyPlacementTypes(dimension: Dimension): void {
  const plan: PlacementPlan = {
    version: 1,
    size: [2, 1, 1],
    palette: [
      { name: 'minecraft:stone', states: {} },
      { name: 'minecraft:air', states: {} },
    ],
    fills: [
      [0, 0, 0, 1, 1, 1, 0],
      [1, 0, 0, 2, 1, 1, 1],
    ],
  };
  const options: PlacementOptions = {
    dimension,
    origin: { x: 10, y: 20, z: -30 },
    allowedBounds: { min: [-64, -64, -64], max: [64, 320, 64] },
    verification: 'full',
    limits: { blocksPerTick: 32, callsPerTick: 4 },
    hooks: {
      onBoxWritten(record) {
        const bounds = record.bounds;
        const minX: number = bounds.min[0];
        const blocks: number = record.blocks;
        console.log(minX, blocks, record.state.name, record.blocksWritten, record.fillCalls);
      },
    },
  };
  const job: BuildJob = startPlacement(plan, options);
  const progress: BuildProgress = job.progress;
  job.done.then((result: BuildResult) => {
    const stats: BuildStats = result.stats;
    console.log(progress.phase, stats.blocksWritten, result.anchors);
  });
}
`;

const CONSUMER_TSCONFIG = JSON.stringify(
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
    include: ['game-entry.ts', 'building.ts', 'stepped-types.ts', 'program-types.ts', 'placement-types.ts', 'maze.ts'],
  },
  null,
  2,
);

const MANIFEST = JSON.stringify(
  {
    format_version: 2,
    header: {
      name: 'BEWright M2 Minimal Consumer',
      description: 'Independent @bewright/bedrock tarball consumer smoke pack',
      uuid: '5c5c5b7c-34df-4d8e-a9e0-6a1e1c9f7d01',
      version: [1, 0, 0],
      min_engine_version: [1, 21, 60],
    },
    modules: [
      {
        type: 'script',
        language: 'javascript',
        uuid: '5c5c5b7c-34df-4d8e-a9e0-6a1e1c9f7d02',
        version: [1, 0, 0],
        entry: 'scripts/main.js',
      },
    ],
    dependencies: [{ module_name: '@minecraft/server', version: '2.10.0' }],
  },
  null,
  2,
);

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

async function checkInstalledPackages(consumerDir: string, installedRoot: string): Promise<void> {
  const bedrockManifest = JSON.parse(
    await readFile(join(installedRoot, '@bewright', 'bedrock', 'package.json'), 'utf8'),
  ) as Manifest;
  const dependencies = Object.keys(bedrockManifest.dependencies ?? {}).sort();
  if (JSON.stringify(dependencies) !== JSON.stringify(['@bewright/core', '@bewright/runtime']))
    throw new Error(`Unexpected @bewright/bedrock dependencies: ${dependencies.join(', ')}`);
  for (const [name, range] of Object.entries(bedrockManifest.dependencies ?? {})) {
    if (range.startsWith('workspace:') || range.startsWith('file:'))
      throw new Error(`@bewright/bedrock dependency ${name} still uses a local range: ${range}`);
  }
  if (bedrockManifest.peerDependencies?.['@minecraft/server'] !== '2.10.0')
    throw new Error('@bewright/bedrock must declare @minecraft/server 2.10.0 as a peer dependency');
  if (bedrockManifest.devDependencies)
    throw new Error('Packed @bewright/bedrock tarball must not ship devDependencies');
  const exportNames = Object.keys(bedrockManifest.exports ?? {});
  if (JSON.stringify(exportNames) !== JSON.stringify(['.']))
    throw new Error(`@bewright/bedrock should expose only the public entry: ${exportNames.join(', ')}`);
  const rootConditions = bedrockManifest.exports?.['.'];
  if (!rootConditions || typeof rootConditions === 'string' || 'bewright-src' in rootConditions)
    throw new Error('Packed @bewright/bedrock manifest must expose only built conditions');
  if (!('types' in rootConditions) || !('import' in rootConditions))
    throw new Error('Packed @bewright/bedrock manifest is missing types/import conditions');

  const declaration = await readFile(join(installedRoot, '@bewright', 'bedrock', 'dist', 'index.d.ts'), 'utf8');
  for (const token of [
    'startBuild',
    'startPlacement',
    'PlacementPlan',
    'PlacementOptions',
    'BuildError',
    'BuildJob',
    'BuildOptions',
    'BuildProgress',
    'BuildStats',
  ])
    if (!declaration.includes(token)) throw new Error(`Packed @bewright/bedrock d.ts is missing ${token}`);
  for (const leaked of ['BuildHost', 'createBuild', 'createPlacementBuild', 'createMinecraftHost']) {
    if (declaration.includes(leaked))
      throw new Error(`Packed @bewright/bedrock d.ts leaks internal host detail: ${leaked}`);
  }

  const forbidden = [root, root.replaceAll('\\', '/'), 'workspace:', 'bewright-src'];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const label = relative(consumerDir, path);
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

function assertPublicImports(source: string, label: string): void {
  for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^;]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const specifier = match[1]!;
    if (specifier.startsWith('./') || specifier.startsWith('../')) continue;
    if (
      specifier === '@minecraft/server' ||
      specifier === '@bewright/bedrock' ||
      specifier === '@bewright/runtime'
    )
      continue;
    throw new Error(`${label} imports a non-public or unexpected module: ${specifier}`);
  }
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
  const bedrockTarball = tarballs.get('@bewright/bedrock');
  const runtimeTarball = tarballs.get('@bewright/runtime');
  if (!bedrockTarball || !runtimeTarball) throw new Error('Missing packed bedrock/runtime artifacts');

  const demoBuilding = await readFile(join(root, 'examples', 'demo-arch', 'building.ts'), 'utf8');
  const mazeBuilding = await readFile(join(root, 'examples', 'procedural-maze', 'building.ts'), 'utf8');
  assertPublicImports(demoBuilding, 'examples/demo-arch/building.ts');
  assertPublicImports(mazeBuilding, 'examples/procedural-maze/building.ts');
  assertPublicImports(BEDROCK_SMOKE_SOURCE, 'game-entry.ts');
  assertPublicImports(STEPPED_TYPES_SOURCE, 'stepped-types.ts');
  assertPublicImports(PROGRAM_TYPES_SOURCE, 'program-types.ts');
  assertPublicImports(PLACEMENT_TYPES_SOURCE, 'placement-types.ts');

  const consumerDir = await mkdtemp(join(tmpdir(), 'bewright-bedrock-consumer-'));
  try {
    const overrides = Object.fromEntries(
      [...tarballs].map(([name, file]) => [name, `file:${file.replaceAll('\\', '/')}`]),
    );
    await writeFile(
      join(consumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'bewright-bedrock-consumer',
          private: true,
          type: 'module',
          dependencies: {
            '@bewright/bedrock': `file:${bedrockTarball.replaceAll('\\', '/')}`,
            '@bewright/runtime': `file:${runtimeTarball.replaceAll('\\', '/')}`,
          },
          devDependencies: { '@minecraft/server': '2.10.0' },
          overrides,
        },
        null,
        2,
      ) + '\n',
    );
    await copyFile(join(root, 'examples', 'demo-arch', 'building.ts'), join(consumerDir, 'building.ts'));
    await writeFile(join(consumerDir, 'maze.ts'), mazeBuilding);
    await writeFile(join(consumerDir, 'game-entry.ts'), BEDROCK_SMOKE_SOURCE);
    await writeFile(join(consumerDir, 'stepped-types.ts'), STEPPED_TYPES_SOURCE);
    await writeFile(join(consumerDir, 'program-types.ts'), PROGRAM_TYPES_SOURCE);
    await writeFile(join(consumerDir, 'placement-types.ts'), PLACEMENT_TYPES_SOURCE);
    await writeFile(join(consumerDir, 'tsconfig.json'), CONSUMER_TSCONFIG + '\n');
    await mkdir(join(consumerDir, 'behavior-pack', 'scripts'), { recursive: true });
    await writeFile(join(consumerDir, 'behavior-pack', 'manifest.json'), MANIFEST + '\n');

    run(['install'], consumerDir);
    const installedRoot = join(consumerDir, 'node_modules');
    await checkInstalledPackages(consumerDir, installedRoot);

    // Type-check the isolated project with the real 2.10.0 d.ts declarations.
    run(['check', '--no-script'], consumerDir);

    run(
      [
        'build',
        'game-entry.ts',
        '--target=browser',
        '--format=esm',
        '--external=@minecraft/server',
        '--outfile=behavior-pack/scripts/main.js',
        '--metafile=behavior-pack-meta.json',
      ],
      consumerDir,
    );
    const meta = JSON.parse(await readFile(join(consumerDir, 'behavior-pack-meta.json'), 'utf8')) as {
      inputs: Record<string, { imports?: Array<{ path?: string; external?: boolean }> }>;
      outputs: Record<string, { bytes: number; imports: Array<{ path?: string; external?: boolean }>; inputs: Record<string, unknown> }>;
    };
    const inputs = Object.keys(meta.inputs)
      .map((input) => input.replaceAll('\\', '/').replace(/^\.\//, ''))
      .sort();
    for (const input of inputs) {
      const allowed =
        BUNDLE_ALLOWED_FILES.has(input) || BUNDLE_ALLOWED_PREFIXES.some((prefix) => input.startsWith(prefix));
      if (!allowed) throw new Error(`Behavior pack bundle pulled an unexpected input: ${input}`);
      for (const token of BUNDLE_FORBIDDEN_TOKENS)
        if (input.includes(token)) throw new Error(`Behavior pack input leaks ${token}: ${input}`);
    }
    const outputs = Object.entries(meta.outputs);
    if (outputs.length !== 1) throw new Error(`Expected one behavior pack script, got ${outputs.length}`);
    const [outputPath] = outputs[0]!;
    const externalImports = [
      ...new Set(
        Object.values(meta.inputs)
          .flatMap((input) => input.imports ?? [])
          .filter((item) => item.external)
          .map((item) => item.path ?? ''),
      ),
    ].sort();
    if (JSON.stringify(externalImports) !== JSON.stringify(['@minecraft/server']))
      throw new Error(`Behavior pack must import only @minecraft/server externally: ${externalImports.join(', ')}`);
    const scriptPath = join(consumerDir, 'behavior-pack', 'scripts', 'main.js');
    const script = await readFile(scriptPath, 'utf8');
    for (const token of [...BUNDLE_FORBIDDEN_TOKENS, root, root.replaceAll('\\', '/')])
      if (script.includes(token)) throw new Error(`Behavior pack script leaks ${token}`);
    if (!script.includes('@minecraft/server')) throw new Error('Behavior pack script lost the @minecraft/server import');

    const manifestBytes = (await stat(join(consumerDir, 'behavior-pack', 'manifest.json'))).size;
    const scriptBytes = (await stat(scriptPath)).size;
    const bedrockTarballBytes = (await stat(bedrockTarball)).size;
    if (bedrockTarballBytes > 256 * 1024)
      throw new Error(`@bewright/bedrock tarball is unexpectedly large: ${bedrockTarballBytes} bytes`);
    if (scriptBytes > 512 * 1024)
      throw new Error(`Behavior pack script is unexpectedly large: ${scriptBytes} bytes`);

    console.log(
      JSON.stringify(
        {
          consumerDir: keepTemp ? consumerDir : undefined,
          installed: {
            dependencies: Object.keys(
              JSON.parse(await readFile(join(installedRoot, '@bewright', 'bedrock', 'package.json'), 'utf8'))
                .dependencies ?? {},
            ),
            minecraftServer: JSON.parse(
              await readFile(join(installedRoot, '@minecraft', 'server', 'package.json'), 'utf8'),
            ).version,
          },
          typecheck: 'passed',
          steppedTypes: 'passed',
          programTypes: 'passed',
          placementTypes: 'passed',
          behaviorPack: {
            output: outputPath,
            externalImports,
            inputs,
            manifestBytes,
            scriptBytes,
            totalBytes: manifestBytes + scriptBytes,
          },
          sizes: {
            tarballs: Object.fromEntries(
              await Promise.all(
                [...tarballs].map(async ([name, file]) => [name, (await stat(file)).size] as const),
              ),
            ),
            installedNodeModulesBytes: await directorySize(installedRoot),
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
