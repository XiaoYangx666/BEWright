import { parseArgs } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { minecraftBlock, registryBlock, registryBlocks, registrySource } from '../../blocks/registry.js';
import { block } from '../../core/structure.js';
import { materials } from '../../blocks/materials.js';
import { loadBedrockBehaviorPack } from '../../blocks/bedrock-pack.js';
import { PROJECT_ROOT } from '../../project/paths.js';
import { blockSupport, buildingBlockSupport } from '../../content/block-support.js';
import { findBuilding } from '../../content/discover.js';
import { loadBuilding } from '../../content/load.js';
import { buildingModelWorld } from '../../content/definition.js';
import { CONTENT_OPTION, PARAM_OPTION, contentOptions, buildingArgs } from '../args.js';

export const BLOCKS_HELP = `bewright blocks [--search TEXT] [--limit N] [--compact] [--report]

Searches the pinned Bedrock block registry and reports preview geometry coverage.

  --search TEXT     substring match on block names
  --limit N         number of matches to print (default 30)
  --report          write artifacts/block-coverage.json
  --name NAME       check one block, filling pinned default states
  --names A,B,C     check multiple comma-separated blocks with default states
  --behavior-pack DIR  register custom blocks from a behavior pack before checking a name or building (repeatable)
  --states JSON     typed state overrides with --name (e.g. '{"hanging":true}')
  --building ID     check every placed state in a building, with counts and coordinates
  --compact         print a concise one-line-per-block table instead of verbose JSON
  --content DIR     additional building content root
  --param k=v       building parameter override (repeatable)`;

type BlockSupportEntry = ReturnType<typeof blockSupport>;
type SupportRow = BlockSupportEntry & { count?: number };

export function parseBlockNamesList(raw: string): string[] {
  const names = [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  if (!names.length) throw new Error('--names must contain at least one block name');
  return names;
}

export function formatCompactBlockSupport(entries: readonly SupportRow[]): string {
  const hasCount = entries.some((entry) => entry.count !== undefined);
  const rows = entries.map((entry) => {
    const statePairs = Object.entries(entry.states);
    const states = statePairs.length ? JSON.stringify(entry.states) : '-';
    return {
      name: entry.name.replace(/^minecraft:/, ''),
      registry: entry.registry.status,
      preview: entry.preview.status,
      collision: entry.collision.status,
      bedrock: entry.bedrock.status,
      java: entry.javaMapping.status,
      count: entry.count !== undefined ? String(entry.count) : '',
      states,
    };
  });
  const headers = hasCount
    ? ['block', 'count', 'registry', 'preview', 'collision', 'bedrock', 'java', 'states']
    : ['block', 'registry', 'preview', 'collision', 'bedrock', 'java', 'states'];
  const widths = headers.map((header) => {
    const key = header === 'block' ? 'name' : (header as keyof (typeof rows)[number]);
    return Math.max(header.length, ...rows.map((row) => row[key].length));
  });
  const formatRow = (values: string[]) =>
    values.map((value, index) => (index === values.length - 1 ? value : value.padEnd(widths[index]))).join('  ');
  const lines = [formatRow(headers), formatRow(widths.map((width) => '-'.repeat(width)))];
  for (const row of rows) {
    lines.push(
      formatRow(
        hasCount
          ? [row.name, row.count, row.registry, row.preview, row.collision, row.bedrock, row.java, row.states]
          : [row.name, row.registry, row.preview, row.collision, row.bedrock, row.java, row.states],
      ),
    );
  }
  return lines.join('\n');
}

function supportForName(name: string, overrides: Record<string, string | number | boolean> = {}): BlockSupportEntry {
  let defaults = {};
  try {
    defaults = registryBlock(name).defaultStates;
  } catch {
    /* Report an unknown name through the unified gates. */
  }
  return blockSupport(block(name, { ...defaults, ...overrides }));
}

export async function blocksCommand(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      search: { type: 'string', default: '' },
      limit: { type: 'string', default: '30' },
      report: { type: 'boolean' },
      compact: { type: 'boolean' },
      name: { type: 'string' },
      names: { type: 'string' },
      'behavior-pack': { type: 'string', multiple: true },
      states: { type: 'string' },
      building: { type: 'string' },
      content: CONTENT_OPTION,
      param: PARAM_OPTION,
    },
    strict: true,
  });

  const limit = Number(values.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new Error('--limit must be 1..2000');
  const modeCount = Number(Boolean(values.name)) + Number(Boolean(values.names)) + Number(Boolean(values.building));
  if (modeCount > 1) throw new Error('Choose one of --name, --names, or --building');
  if (values.states && !values.name) throw new Error('--states requires --name');
  for (const path of values['behavior-pack'] ?? []) loadBedrockBehaviorPack(path);
  if (values.name || values.names || values.building) {
    let matches: SupportRow[];
    if (values.name) {
      const overrides = JSON.parse(values.states ?? '{}');
      if (!overrides || Array.isArray(overrides) || typeof overrides !== 'object')
        throw new Error('--states must be a JSON object');
      matches = [supportForName(values.name, overrides)];
    } else if (values.names) {
      matches = parseBlockNamesList(values.names).map((name) => supportForName(name));
    } else {
      const loaded = await loadBuilding(await findBuilding(values.building!, contentOptions(values)));
      const { world } = buildingModelWorld(loaded.definition.build(buildingArgs(loaded, values)));
      matches = buildingBlockSupport(world);
    }
    const result = {
      source: registrySource,
      scope: values.building ? 'placed-states' : 'state-with-defaults',
      matches,
    };
    if (values.report) {
      await mkdir(join(PROJECT_ROOT, 'artifacts'), { recursive: true });
      await writeFile(join(PROJECT_ROOT, 'artifacts', 'block-coverage.json'), JSON.stringify(result, null, 2));
    }
    console.log(values.compact ? formatCompactBlockSupport(matches) : JSON.stringify(result, null, 2));
    return;
  }
  const describe = (entry: (typeof registryBlocks)[number]) => ({
    name: entry.name,
    defaultStates: minecraftBlock(entry.name).states,
    states: entry.variants.length,
    geometry: materials[entry.name].geometry,
    color: materials[entry.name].color,
    colorSource: materials[entry.name].colorSource,
    reason: materials[entry.name].reason,
    transparent: entry.transparent,
    emitLight: entry.emitLight,
    filterLight: entry.filterLight,
    support: blockSupport(minecraftBlock(entry.name)),
  });
  const counts: Record<string, number> = {};
  for (const material of Object.values(materials)) counts[material.geometry] = (counts[material.geometry] ?? 0) + 1;
  if (values.report) {
    await mkdir(join(PROJECT_ROOT, 'artifacts'), { recursive: true });
    await writeFile(
      join(PROJECT_ROOT, 'artifacts', 'block-coverage.json'),
      JSON.stringify({ source: registrySource, counts, blocks: registryBlocks.map(describe) }, null, 2),
    );
  }
  const matched = registryBlocks.filter((entry) => entry.name.includes(values.search!)).slice(0, limit);
  if (values.compact) {
    console.log(formatCompactBlockSupport(matched.map((entry) => blockSupport(minecraftBlock(entry.name)))));
    return;
  }
  console.log(
    JSON.stringify(
      {
        source: registrySource,
        counts,
        matches: matched.map(describe),
      },
      null,
      2,
    ),
  );
}
