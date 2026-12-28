import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { applyLocalEdit, planLocalEdit, readLocalEditSpec } from '../../targets/bedrock/local-edit.js';
import { EXIT, UsageError } from '../errors.js';

export const EDIT_HELP = `bewright edit region --source WORLD --output NEW_WORLD --spec FILE [--apply] [--json]

Offline local edit of an existing Bedrock world, Overworld only.
The source world is read-only. --output must be a new path outside the source;
dry-run is the default and only prints the checked diff. --apply first copies the
source to that new directory, writes only verified primary-layer cells, then
reads back the changes, protect/neighbor regions, special-data markers and the
source. Edits touching special or unsupported data are refused.`;

export async function editCommand(argv: string[]) {
  if (argv.length === 0 || argv.includes('--help')) return console.log(EDIT_HELP);
  if (argv[0] !== 'region') throw new UsageError(EDIT_HELP);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        source: { type: 'string' },
        output: { type: 'string' },
        spec: { type: 'string' },
        apply: { type: 'boolean' },
        json: { type: 'boolean' },
      },
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (positionals.length || !values.source || !values.output || !values.spec)
    throw new UsageError(EDIT_HELP);
  const source = resolve(values.source);
  const output = resolve(values.output);
  const spec = await readLocalEditSpec(resolve(values.spec));
  if (!values.apply) {
    const report = await planLocalEdit(source, spec, { output });
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else
      console.log(
        `Dry run: ${report.counts.toChange} to change, ${report.counts.alreadyApplied} already applied; ` +
          `output would be ${report.output}. No world was copied or written.`,
      );
    return EXIT.ok;
  }
  const report = await applyLocalEdit(source, output, spec);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else
    console.log(
      `Applied ${report.applied} change(s) to new copy ${report.output}; ` +
        `verified ${report.verification.changes} change(s), ${report.verification.neighborsChecked} neighbor cell(s), ` +
        `${report.verification.protectCellsChecked} protect cell(s), special markers and read-only source.`,
    );
  return EXIT.ok;
}
