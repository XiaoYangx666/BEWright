import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isWorldCoordinate } from '../../content/world-layout.js';
import { assertBox, type Box } from '../../core/structure.js';
import { atomicWrite, within } from '../../project/paths.js';
import { inspectWorldRegion } from '../../targets/bedrock/region.js';
import { renderRegionViews } from '../../targets/bedrock/views.js';
import { parseTriple } from '../args.js';
import { EXIT, UsageError } from '../errors.js';

export const INSPECT_HELP = `bewright inspect region --world PATH --min X,Y,Z --max X,Y,Z --output DIR [--dimension 0|1|2] [--views [--cut-y Y --section-z Z]] [--json]

Read-only extraction and top-down SVG preview of an existing Bedrock world region.
Bounds are half-open world coordinates [min, max). Writes report.json and top.svg in DIR.
--views additionally writes iso.png, cut.png and section.png; --cut-y and --section-z
select the optional horizontal cut / vertical section coordinates.
Special and unsupported data (entities, block entities, pending ticks, extra layers,
unparsed/legacy records) are marked, not preserved: this output is not a lossless
write-back source.`;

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

function parseOptionalInteger(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) throw new UsageError(`${label} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new UsageError(`${label} must be an integer`);
  return value;
}

export async function inspectCommand(argv: string[]) {
  if (argv.length === 0 || argv.includes('--help')) return console.log(INSPECT_HELP);
  if (argv[0] !== 'region') throw new UsageError(INSPECT_HELP);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        world: { type: 'string' },
        min: { type: 'string' },
        max: { type: 'string' },
        output: { type: 'string' },
        dimension: { type: 'string' },
        views: { type: 'boolean' },
        'cut-y': { type: 'string' },
        'section-z': { type: 'string' },
        json: { type: 'boolean' },
      },
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (positionals.length || !values.world || !values.min || !values.max || !values.output)
    throw new UsageError(INSPECT_HELP);
  if ((values['cut-y'] !== undefined || values['section-z'] !== undefined) && !values.views)
    throw new UsageError('--cut-y and --section-z require --views');
  const cutY = parseOptionalInteger(values['cut-y'], '--cut-y');
  const sectionZ = parseOptionalInteger(values['section-z'], '--section-z');
  let min: [number, number, number], max: [number, number, number];
  try {
    min = parseTriple(values.min, '--min');
    max = parseTriple(values.max, '--max');
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (![...min, ...max].every(isWorldCoordinate))
    throw new UsageError('--min and --max must fit 32-bit integer world coordinates');
  const region: Box = { min, max };
  try {
    assertBox(region);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const dimension = values.dimension === undefined ? 0 : Number(values.dimension);
  if (![0, 1, 2].includes(dimension))
    throw new UsageError('--dimension must be 0 (Overworld), 1 (Nether), or 2 (End)');
  const world = resolve(values.world);
  const output = resolve(values.output);
  let realWorld: string;
  try {
    realWorld = await realpath(world);
  } catch {
    throw new UsageError(`World directory not found: ${world}`);
  }
  const realOutput = await resolvePathForGuard(output);
  if (within(realWorld, realOutput))
    throw new UsageError('Inspection output must be outside the read-only world directory');
  const { report, svg, blocks } = await inspectWorldRegion(world, region, { dimension });
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const viewFiles: { iso: string; cut: string; section: string } = {
    iso: join(output, 'iso.png'),
    cut: join(output, 'cut.png'),
    section: join(output, 'section.png'),
  };
  try {
    await atomicWrite(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await atomicWrite(join(output, 'top.svg'), svg);
    if (values.views) {
      const views = renderRegionViews(blocks, region, { cutY, sectionZ });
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
  if (values.json) {
    console.log(JSON.stringify({ ...report, files }, null, 2));
    return EXIT.ok;
  }
  console.log(
    `Inspected ${region.min.join(',')}..${region.max.join(',')} (${report.blocks.cells} primary cells, ` +
      `${report.markers.unsupported.length} unsupported markers) into ${output}` +
      (values.views ? `; wrote iso/cut/section PNG views` : ''),
  );
  return EXIT.ok;
}
