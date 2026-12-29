import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { assertBox, type Box, type Mirror, type Rotation, type Vec3 } from '@bewright/core';
import { openMcstructure, parseMcstructureFormatVersion } from '@bewright/structure';
import {
  applyLocalEdit,
  createBedrockWorld,
  ExtractedAsset,
  openBedrock,
  overlay,
  planLocalEdit,
  readLocalEditSpec,
  saveTemplate,
} from '@bewright/world/bedrock';
import { atomicWrite, within } from '../../project/paths.js';
import { inspectWorldRegion } from '../../targets/bedrock/region.js';
import { renderRegionViews } from '../../targets/bedrock/views.js';
import { parseTriple } from '../args.js';
import { EXIT, UsageError } from '../errors.js';

export const WORLD_HELP = `bewright world <subcommand> [options]

Unified offline Bedrock world operations (source is always read-only; writes go to a new copy):

  world inspect --source WORLD --min X,Y,Z --max X,Y,Z [--dimension 0|1|2] [--output DIR [--views [--cut-y Y --section-z Z]]] [--json]
      Read a world box and print chunk coverage and special/unsupported markers.
      With --output DIR, also writes report.json and top.svg (--views adds iso.png, cut.png, section.png).

  world extract --source WORLD --min X,Y,Z --max X,Y,Z --air include|skip --output FILE [--dimension 0|1|2] [--missing void|air|error] [--allow-lossy] [--format 1|2] [--json]
      Extract a world box into a .mcstructure template. --air is required.

  world place --source WORLD --template FILE --at X,Y,Z [--dimension 0|1|2] [--rotation 0|90|180|270] [--mirror none|x|z] [--overwrite none|any] [--apply --output NEW_WORLD] [--json]
      Overlay a plain .mcstructure template. Dry-run by default; --apply --output writes a verified new copy.

  world edit --source WORLD --spec FILE [--apply --output NEW_WORLD] [--json]
      Checked local edit from a JSON spec. Dry-run by default; --apply --output writes a verified new copy.

  world create --output NEW_WORLD [--name NAME] [--json]
      Create a brand-new offline Bedrock flat world directory.`;

function parseDimension(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!/^[012]$/.test(raw.trim()))
    throw new UsageError('--dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  return Number(raw);
}

function parseRotation(raw: string | undefined): Rotation {
  if (raw === undefined) return 0;
  const value = Number(raw);
  if (value !== 0 && value !== 90 && value !== 180 && value !== 270)
    throw new UsageError('--rotation must be 0, 90, 180, or 270');
  return value;
}

function parseMirror(raw: string | undefined): Mirror {
  if (raw === undefined) return 'none';
  if (raw !== 'none' && raw !== 'x' && raw !== 'z')
    throw new UsageError('--mirror must be none, x, or z');
  return raw;
}

function parseBox(minRaw: string | undefined, maxRaw: string | undefined): Box {
  if (!minRaw || !maxRaw) throw new UsageError('--min X,Y,Z and --max X,Y,Z are required');
  const min = parseTriple(minRaw, '--min') as Vec3;
  const max = parseTriple(maxRaw, '--max') as Vec3;
  const box: Box = { min, max };
  try {
    assertBox(box);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  return box;
}

function parseOptionalInteger(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) throw new UsageError(`${label} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new UsageError(`${label} must be an integer`);
  return value;
}

/**
 * Resolve a possibly nonexistent output path through the nearest existing
 * ancestor so symlinked parents cannot redirect writes into the source world.
 */
export async function resolvePathForGuard(target: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(target);
  for (;;) {
    let exists = true;
    try {
      await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) {
      let real: string;
      try {
        real = await realpath(current);
      } catch (error) {
        throw new UsageError(
          `Cannot resolve output path ${current}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return resolve(real, ...missing);
    }
    const parent = dirname(current);
    if (parent === current) throw new UsageError(`Cannot resolve output path: ${target}`);
    missing.unshift(basename(current));
    current = parent;
  }
}

async function runInspect(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      min: { type: 'string' },
      max: { type: 'string' },
      dimension: { type: 'string' },
      output: { type: 'string' },
      views: { type: 'boolean' },
      'cut-y': { type: 'string' },
      'section-z': { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  if (positionals.length || !values.source) throw new UsageError(WORLD_HELP);
  if (values.views && !values.output) throw new UsageError('--views requires --output DIR');
  if ((values['cut-y'] !== undefined || values['section-z'] !== undefined) && !values.views)
    throw new UsageError('--cut-y and --section-z require --views');
  const cutY = parseOptionalInteger(values['cut-y'], '--cut-y');
  const sectionZ = parseOptionalInteger(values['section-z'], '--section-z');
  const box = parseBox(values.min, values.max);
  const dimension = parseDimension(values.dimension);
  const source = resolve(values.source);

  if (values.output) {
    const output = resolve(values.output);
    let realWorld: string;
    try {
      realWorld = await realpath(source);
    } catch {
      throw new UsageError(`World directory not found: ${source}`);
    }
    const realOutput = await resolvePathForGuard(output);
    if (within(realWorld, realOutput))
      throw new UsageError('Inspection output must be outside the read-only world directory');
    const { report, svg, blocks } = await inspectWorldRegion(source, box, { dimension });
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
    const viewFiles = {
      iso: join(output, 'iso.png'),
      cut: join(output, 'cut.png'),
      section: join(output, 'section.png'),
    };
    try {
      await atomicWrite(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
      await atomicWrite(join(output, 'top.svg'), svg);
      if (values.views) {
        const views = renderRegionViews(blocks, box, { cutY, sectionZ });
        await atomicWrite(viewFiles.iso, views.iso);
        await atomicWrite(viewFiles.cut, views.cut);
        await atomicWrite(viewFiles.section, views.section);
      }
    } catch (error) {
      await rm(output, { recursive: true, force: true });
      throw error;
    }
    const files = {
      report: join(output, 'report.json'),
      preview: join(output, 'top.svg'),
      ...(values.views ? { views: viewFiles } : {}),
    };
    if (values.json) console.log(JSON.stringify({ ...report, files }, null, 2));
    else
      console.log(
        `Inspected ${box.min.join(',')}..${box.max.join(',')} (${report.blocks.cells} primary cells, ` +
          `${report.markers.unsupported.length} unsupported markers) into ${output}` +
          (values.views ? '; wrote iso/cut/section PNG views' : ''),
      );
    return EXIT.ok;
  }

  const world = await openBedrock(source);
  const area = await world.read({ dimension, box });
  const summary = {
    source: area.source.path,
    dimension: area.dimension,
    box: area.box,
    size: area.size,
    chunkCoverage: area.chunkCoverage,
    hasSpecialData: area.hasSpecialData,
    counts: {
      entities: area.inspection.entities.length,
      blockEntities: area.inspection.blockEntities.length,
      pendingTicks: area.inspection.pendingTicks.length,
      hardcodedSpawnAreas: area.inspection.hardcodedSpawnAreas.length,
      secondaryLayers: area.inspection.secondaryLayers.length,
      unsupported: area.inspection.unsupported.length,
    },
  };
  if (values.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(
      `Area [${box.min.join(',')}]..[${box.max.join(',')}) (dim ${dimension}): ` +
        `chunks ${area.chunkCoverage.present}/${area.chunkCoverage.total} present` +
        `${area.chunkCoverage.missing.length ? `, ${area.chunkCoverage.missing.length} missing` : ''}` +
        `; special=${area.hasSpecialData ? 'yes' : 'no'}.`,
    );
  }
  return EXIT.ok;
}

async function runExtract(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      min: { type: 'string' },
      max: { type: 'string' },
      air: { type: 'string' },
      output: { type: 'string' },
      dimension: { type: 'string' },
      missing: { type: 'string' },
      'allow-lossy': { type: 'boolean' },
      format: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  if (positionals.length || !values.source || !values.output) throw new UsageError(WORLD_HELP);
  if (values.air !== 'include' && values.air !== 'skip')
    throw new UsageError('--air must be explicitly set to "include" or "skip"');
  const missing = values.missing ?? 'void';
  if (missing !== 'void' && missing !== 'air' && missing !== 'error')
    throw new UsageError('--missing must be void, air, or error');
  const box = parseBox(values.min, values.max);
  const dimension = parseDimension(values.dimension);
  const formatVersion = parseMcstructureFormatVersion(values.format);
  const world = await openBedrock(resolve(values.source));
  const area = await world.read({ dimension, box });
  const asset = area.extract({
    air: values.air,
    allowLossy: Boolean(values['allow-lossy']),
    missingChunks: missing,
  });
  const output = resolve(values.output);
  await saveTemplate(asset, output, { formatVersion });
  const summary = {
    source: area.source.path,
    output,
    dimension,
    box,
    size: asset.size,
    air: asset.air,
    formatVersion,
    losses: asset.losses,
  };
  if (values.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(
      `Extracted [${asset.size.join('×')}] (air=${asset.air}) to ${output}` +
        `${asset.losses.length ? `; losses: ${asset.losses.join(', ')}` : ''}.`,
    );
  }
  return EXIT.ok;
}

async function runPlace(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      template: { type: 'string' },
      at: { type: 'string' },
      dimension: { type: 'string' },
      rotation: { type: 'string' },
      mirror: { type: 'string' },
      overwrite: { type: 'string' },
      apply: { type: 'boolean' },
      output: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  if (positionals.length || !values.source || !values.template || !values.at)
    throw new UsageError(WORLD_HELP);
  if (values.apply && !values.output)
    throw new UsageError('--apply requires --output NEW_WORLD');
  const overwrite = values.overwrite ?? 'none';
  if (overwrite !== 'none' && overwrite !== 'any')
    throw new UsageError('--overwrite must be none or any');
  const at = parseTriple(values.at, '--at') as Vec3;
  const dimension = parseDimension(values.dimension);
  const rotation = parseRotation(values.rotation);
  const mirror = parseMirror(values.mirror);

  const bytes = await readFile(resolve(values.template));
  const model = openMcstructure(bytes).toModel();
  const asset = new ExtractedAsset({
    structure: model.structure,
    bounds: { min: [0, 0, 0], max: model.size },
    air: 'include',
  });
  const placed = asset.place({ at, dimension, rotation, mirror });
  const world = await openBedrock(resolve(values.source));
  const plan = await world.plan(overlay(placed, { allowOverwrite: overwrite }));

  if (!values.apply) {
    const summary = {
      kind: plan.kind,
      ready: plan.ready,
      dimension: plan.dimension,
      stats: plan.stats,
      blockers: plan.blockers,
      samples: plan.samples,
      unverified: plan.unverified,
    };
    if (values.json) console.log(JSON.stringify(summary, null, 2));
    else
      console.log(
        `Dry run: ready=${plan.ready}, ${plan.stats.writeCells} cell(s) to write, ` +
          `${plan.stats.unchangedCells} unchanged, ${plan.blockers.length} blocker(s).`,
      );
    return plan.ready ? EXIT.ok : EXIT.failed;
  }

  if (!plan.ready) {
    if (values.json)
      console.log(
        JSON.stringify({ kind: plan.kind, ready: false, blockers: plan.blockers, stats: plan.stats }, null, 2),
      );
    else
      console.error(
        `Blocked (${plan.blockers.length}): ${plan.blockers[0]!.code}: ${plan.blockers[0]!.message}`,
      );
    return EXIT.failed;
  }

  const result = await plan.writeCopy(resolve(values.output!));
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else
    console.log(
      `Placed ${result.placedBlocks} cell(s) across ${result.touchedChunks} chunk(s) into ${result.output} (verified).`,
    );
  return EXIT.ok;
}

async function runEdit(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      spec: { type: 'string' },
      apply: { type: 'boolean' },
      output: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  if (positionals.length || !values.source || !values.spec) throw new UsageError(WORLD_HELP);
  if (values.apply && !values.output)
    throw new UsageError('--apply requires --output NEW_WORLD');
  const source = resolve(values.source);
  const spec = await readLocalEditSpec(resolve(values.spec));
  if (!values.apply) {
    const report = await planLocalEdit(source, spec, {
      output: values.output ? resolve(values.output) : undefined,
    });
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else
      console.log(
        `Dry run: ${report.counts.toChange} to change, ${report.counts.alreadyApplied} already applied. No world was copied or written.`,
      );
    return EXIT.ok;
  }
  const report = await applyLocalEdit(source, resolve(values.output!), spec);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else
    console.log(
      `Applied ${report.applied} change(s) to new copy ${report.output} (verified).`,
    );
  return EXIT.ok;
}

async function runCreate(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: 'string' },
      name: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  if (positionals.length || !values.output) throw new UsageError(WORLD_HELP);
  const output = resolve(values.output);
  const folderName = basename(output);
  const created = await createBedrockWorld({
    parentDir: dirname(output),
    folderName,
    name: values.name ?? folderName,
  });
  if (values.json) console.log(JSON.stringify(created, null, 2));
  else console.log(`Created Bedrock world "${created.name}" at ${created.world}.`);
  return EXIT.ok;
}

export async function worldCommand(argv: string[]) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(WORLD_HELP);
    return EXIT.ok;
  }
  try {
    switch (sub) {
      case 'inspect':
        return await runInspect(rest);
      case 'extract':
        return await runExtract(rest);
      case 'place':
        return await runPlace(rest);
      case 'edit':
        return await runEdit(rest);
      case 'create':
        return await runCreate(rest);
      default:
        throw new UsageError(`Unknown world subcommand: ${sub}\n\n${WORLD_HELP}`);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (error instanceof TypeError && /Unknown option|Option/.test(error.message)) {
      throw new UsageError(error.message);
    }
    throw error;
  }
}
