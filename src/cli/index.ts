#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { EXIT, UsageError } from './errors.js';

// Compiled dist builds on plain Node need the retry hook to remap `./foo.js`
// to `foo.ts` and fall back to this install for external buildings. Under Bun,
// register the runtime plugin fallback in both compiled and source entry modes
// so external buildings without a local BEWright install can resolve imports.
if (import.meta.url.endsWith('.js') || 'bun' in process.versions) {
  const { registerContentResolution } = await import('./resolve-hooks.js');
  registerContentResolution();
}

type CommandModule = Record<string, unknown>;
type CommandSpec = {
  /** Loaded on demand so unrelated commands avoid pulling in preview dependencies. */
  load: () => Promise<CommandModule>;
  run: string;
  help: string;
};

const COMMANDS: Record<string, CommandSpec> = {
  init: { load: () => import('./commands/init.js'), run: 'initCommand', help: 'INIT_HELP' },
  list: { load: () => import('./commands/list.js'), run: 'listCommand', help: 'LIST_HELP' },
  check: { load: () => import('./commands/check.js'), run: 'checkCommand', help: 'CHECK_HELP' },
  build: { load: () => import('./commands/build.js'), run: 'buildCommand', help: 'BUILD_HELP' },
  preview: { load: () => import('./commands/preview.js'), run: 'previewCommand', help: 'PREVIEW_HELP' },
  connect: { load: () => import('./commands/connect.js'), run: 'connectCommand', help: 'CONNECT_HELP' },
  plan: { load: () => import('./commands/plan.js'), run: 'planCommand', help: 'PLAN_HELP' },
  instances: { load: () => import('./commands/instance.js'), run: 'instancesCommand', help: 'INSTANCES_HELP' },
  instance: { load: () => import('./commands/instance.js'), run: 'instanceCommand', help: 'INSTANCE_HELP' },
  demolish: { load: () => import('./commands/instance.js'), run: 'demolishCommand', help: 'DEMOLISH_HELP' },
  restore: { load: () => import('./commands/instance.js'), run: 'restoreCommand', help: 'RESTORE_HELP' },
  clear: { load: () => import('./commands/instance.js'), run: 'clearCommand', help: 'CLEAR_HELP' },
  export: { load: () => import('./commands/export.js'), run: 'exportCommand', help: 'EXPORT_HELP' },
  import: { load: () => import('./commands/import.js'), run: 'importCommand', help: 'IMPORT_HELP' },
  target: { load: () => import('./commands/deployment.js'), run: 'targetCommand', help: 'TARGET_HELP' },
  deploy: { load: () => import('./commands/deployment.js'), run: 'deployCommand', help: 'DEPLOY_HELP' },
  diff: { load: () => import('./commands/deployment.js'), run: 'diffCommand', help: 'DIFF_HELP' },
  world: { load: () => import('./commands/world.js'), run: 'worldCommand', help: 'WORLD_HELP' },
  pack: { load: () => import('./commands/pack.js'), run: 'packCommand', help: 'PACK_HELP' },
  blocks: { load: () => import('./commands/blocks.js'), run: 'blocksCommand', help: 'BLOCKS_HELP' },
  registry: { load: () => import('./commands/registry.js'), run: 'registryCommand', help: 'REGISTRY_HELP' },
  clean: { load: () => import('./commands/clean.js'), run: 'cleanCommand', help: 'CLEAN_HELP' },
};

export const HELP_INTRO = `BEWright — one-stop Minecraft building generation, preview and export

Usage: bewright <command> [options]

  list      list buildings found in every content root
  init      create a starter building in the current workspace
  check     generate and check one building (no meshing, no export, no world)
  build     generate and check one building (--mesh for preview meshes, --export for structure files)
  preview   render a headless PNG of a building or component
  connect   start local /mc/ bridge for a Bedrock addon (BEWRIGHT_TOKEN required)
  plan      generate locally and upload a BuildPlan/batches to the /mc/ bridge
  instances list persistent construction instances on the /mc/ bridge
  instance  show one construction instance (cells, snapshot, last operation)
  demolish  safely demolish an instance's recorded cells
  restore   restore an instance from its complete pre-write snapshot
  clear     independently authorized box clear to air (requires --confirm)
  export    export to Bedrock .mcstructure or a Java Anvil world
  import    place a building or layout into a Bedrock world (or export Java)
  target    register a reusable Bedrock layout and save
  deploy    apply source changes and preserve unrelated edits in the save
  diff      compare current sources with a registered Bedrock save
  world     unified offline Bedrock commands (inspect/extract/place/edit/create)
  pack      create an editable layout and building source .zip
  blocks    search the pinned Bedrock block registry
  registry  regenerate or verify the generated registry data
  clean     reclaim cache/artifacts/worlds and old game worlds

Pass a building id, a directory path such as ./my-building, or its manifest.
Add search roots with --content, BLOCKWRIGHT_CONTENT_PATH or blockwright.config.json.`;

/** Full help needs every command's text; `bewright <command> --help` stays lazy. */
export async function helpText() {
  const sections = await Promise.all(
    Object.values(COMMANDS).map(async (spec) => {
      const module = await spec.load();
      return String(module[spec.help] ?? '');
    }),
  );
  return [HELP_INTRO, ...sections].filter(Boolean).join('\n\n');
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (command === '--version' || command === '-v') {
    const packageInfo = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    console.log(packageInfo.version);
    return EXIT.ok;
  }
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(await helpText());
    return EXIT.ok;
  }
  const spec = COMMANDS[command];
  if (!spec) throw new UsageError(`Unknown command: ${command}. Run "bewright help" for usage.`);
  const module = await spec.load();
  if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
    const help = module[spec.help];
    if (typeof help === 'string') {
      console.log(help);
      return EXIT.ok;
    }
  }
  const handler = module[spec.run] as ((argv: string[]) => Promise<number | void>) | undefined;
  if (!handler) throw new UsageError(`Command "${command}" is missing its handler`);
  const code = await handler(rest);
  if (typeof code === 'number' && code !== EXIT.ok) process.exitCode = code;
  return code ?? EXIT.ok;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (process.env.BLOCKWRIGHT_DEBUG) console.error(error);
  // Usage and configuration errors are distinct from a failed check: exit 2,
  // never 1, so a caller cannot mistake a typo for a regression.
  process.exitCode = error instanceof UsageError ? EXIT.usage : EXIT.failed;
});
