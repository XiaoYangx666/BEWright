import { join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Structure, type Box } from '../core/structure.js';
import type { Components } from '../core/components.js';
import type { MeshData, MeshDiagnostic } from '../mesh/mesher.js';
import type { LightField as WorldLightField } from '../mesh/light.js';
import {
  DEFAULT_MCSTRUCTURE_FORMAT_VERSION,
  exportMcstructure,
  type McstructureFormatVersion,
} from '../structure/mcstructure.js';
import { modelSession } from './model.js';
import { TARGET } from '../blocks/target.js';
import { atomicWrite, manifest, within } from '../project/paths.js';
import { DEFAULT_PROJECT, type ProjectContext } from '../project/context.js';
import { mergeDiagnostics, countSeverities, type Diagnostic } from '../authoring/diagnostic-core.js';
import {
  checkBlocksOutput,
  generateModel,
  runModelCheck,
  type GeneratedModel,
  type ModelCheckSummary,
} from './check.js';
import {
  resolveTilePlan,
  resolveBuildingArgs,
  type BuildingArgs,
  type BuildingDefinition,
  type BuildingView,
  type ResolvedTilePlan,
} from './definition.js';
import type { LoadedBuilding } from './load.js';
import { buildingOutputDir } from './output.js';

/** mcstructure export budget; larger structures must be delivered as tiles. */
const EXPORT_VOLUME_BUDGET = 2_000_000;

/**
 * Cut a region into export shards. Shard size is an artifact-file concern only:
 * nothing here decides where or how anything is placed in a world.
 *
 * Shards always cover the region completely: the last row and column are
 * clamped to the region edge, so a non-zero origin, negative coordinates and an
 * edge shard all keep their exact cells.
 */
function structureTileRegions(region: Box, shard: number): Box[] {
  if (!Number.isSafeInteger(shard) || shard < 1)
    throw new Error(`Tile shard size must be a positive integer: ${shard}`);
  const regions: Box[] = [];
  for (let x = region.min[0]; x < region.max[0]; x += shard)
    for (let z = region.min[2]; z < region.max[2]; z += shard)
      regions.push({
        min: [x, region.min[1], z],
        max: [Math.min(x + shard, region.max[0]), region.max[1], Math.min(z + shard, region.max[2])],
      });
  return regions;
}

/**
 * World placements for a resolved plan: the placement region cut into write
 * batches, each with the world position of its own minimum corner.
 *
 * `baseOrigin` is where the placement region's **minimum corner** lands in the
 * world (the caller's `--origin`, defaulting to the plan's own origin). The
 * mapping is derived from the placement region, so the export shard size cannot
 * shift a placement, and a negative or non-zero origin lands exactly where the
 * declared region says it should — the same arithmetic the pre-split code used.
 */
export function placementBatches(
  plan: ResolvedTilePlan,
  baseOrigin: readonly [number, number, number] = plan.placement.origin,
): { region: Box; position: [number, number, number] }[] {
  const { region, batchSize } = plan.placement;
  const batches = batchSize && batchSize > 0 ? structureTileRegions(region, batchSize) : [region];
  return batches.map((batch) => ({
    region: batch,
    position: [
      baseOrigin[0] + batch.min[0] - region.min[0],
      baseOrigin[1],
      baseOrigin[2] + batch.min[2] - region.min[2],
    ],
  }));
}

export type BuildRequest = Readonly<{
  /** Explicit output root for library callers. CLI uses DEFAULT_PROJECT. */
  project?: ProjectContext;
  args?: BuildingArgs;
  /** Artifact directory override; relative paths resolve against the project root. */
  artifactDir?: string;
  /** Use the building's own output directory when no explicit override was supplied. */
  buildingOutput?: boolean;
  /** Explicit destination for a single-file Bedrock export. */
  structurePath?: string;
  /** Write scenes.json, report.json and manifest.json. On by default for library callers. */
  writeMetadata?: boolean;
  /** Compute preview geometry. With metadata enabled, publish the scene's packed chunks. */
  mesh?: boolean;
  /** Run the building's own check(); on by default. */
  check?: boolean;
  /** Treat check warnings as publication blockers. */
  strict?: boolean;
  /** Write Bedrock structure files (.mcstructure / tiles / assembly.json); off by default. */
  export?: boolean;
  /** `.mcstructure` layout version to write; 1 (broadest client support) by default. */
  structureVersion?: McstructureFormatVersion;
  /** Override the definition's tile plan. */
  tiles?: boolean;
}>;

export type BuiltView = Readonly<{
  name: string;
  region: Box;
  bounds: Box;
  chunkFiles: readonly string[];
  quads: number;
  diagnostics: readonly MeshDiagnostic[];
  /** `reused` means an identical mesh was already built for an earlier view. */
  meshSource: 'built' | 'reused';
  meshMs: number;
  meshWriteMs: number;
  chunks: number;
}>;

export type BuildResult = Readonly<{
  definition: BuildingDefinition;
  world: Structure;
  components: Components | null;
  args: BuildingArgs;
  inspect: ReturnType<Structure['inspect']>;
  views: readonly BuiltView[];
  artifactDir: string;
  exported: boolean;
  structureFile: string | null;
  /** Set when tiled export was used above the single-file budget; recommend direct world import. */
  exportNotice: string | null;
  files: readonly string[];
  /** Unified diagnostics for the generated model (model stage + preview mesh stage). */
  diagnostics: readonly Diagnostic[];
  /** The building's own check, as run inside this build. */
  check: ModelCheckSummary;
  report: Record<string, unknown>;
}>;

const toPosix = (path: string) => path.replaceAll('\\', '/');

function outputDir(project: ProjectContext, override: string | undefined, fallback: string) {
  const resolved = resolve(project.root, override ?? fallback);
  if (!within(project.root, resolved)) throw new Error(`Output directory must stay inside the project: ${resolved}`);
  return resolved;
}

function defaultViews(definition: BuildingDefinition): readonly BuildingView[] {
  return definition.views?.length ? definition.views : [{ name: definition.id, view: 'iso' }];
}

export function runBuild(loaded: LoadedBuilding, request: BuildRequest = {}): Promise<BuildResult> {
  return runPipeline(loaded, request, request.mesh !== false);
}

/** Generate and check once, then publish structure files without preparing any views. */
export function runStructureExport(
  loaded: LoadedBuilding,
  request: Omit<BuildRequest, 'export' | 'mesh'> = {},
): Promise<BuildResult> {
  return runPipeline(loaded, { ...request, export: true }, false);
}

async function buildViews(
  definition: BuildingDefinition,
  { world, bounds }: GeneratedModel,
  viewModels: ReturnType<typeof modelSession>,
  project: ProjectContext,
  meshDir?: string,
) {
  const [{ meshDiagnostics }, { sceneMesher }, { LightField }, { chunkOrigin, meshChunkPrefix, meshFingerprint, writePackedMeshes }] =
    await Promise.all([
      import('../mesh/mesher.js'),
      import('../mesh/scene.js'),
      import('../mesh/light.js'),
      import('../mesh/artifacts.js'),
    ]);
  let light: WorldLightField | undefined;
  let lightMs = 0;
  const scenes: Record<string, unknown> = {};
  const builtViews: BuiltView[] = [];
  const meshDiagnosticsByView: { view: string; diagnostics: readonly MeshDiagnostic[] }[] = [];
  /** Fingerprint -> mesh already produced in this run; identical views share it. */
  const produced = new Map<string, Pick<BuiltView, 'chunkFiles' | 'chunks' | 'quads' | 'diagnostics'>>();

  const t = performance.now();
  for (const view of defaultViews(definition)) {
    const region = view.region ?? bounds;
    const targetWorld = view.build ? viewModels.preview(viewModels.generate(view.build).world, region) : world;
    const fingerprint = meshFingerprint(targetWorld, region, view.style ?? {}, true);
    let entry = produced.get(fingerprint);
    let meshSource: BuiltView['meshSource'] = 'reused';
    let meshMs = 0;
    let meshWriteMs = 0;
    if (!entry) {
      const lightStarted = performance.now();
      const viewLight = view.build ? LightField.compute(targetWorld) : (light ??= LightField.compute(world));
      lightMs += performance.now() - lightStarted;
      const meshStarted = performance.now();
      const mesher = sceneMesher(targetWorld, region, view.style ?? {}, viewLight);
      meshSource = 'built';
      const prefix = 'view-' + produced.size;
      const chunkFiles: string[] = [];
      const pending: { baseName: string; data: MeshData; origin: number[] }[] = [];
      const parts: Pick<MeshData, 'diagnostics'>[] = [];
      let quads = 0;
      const flush = async () => {
        if (!meshDir || !pending.length) return;
        const started = performance.now();
        await writePackedMeshes(meshDir, pending);
        meshWriteMs += performance.now() - started;
        pending.length = 0;
      };
      for (const [key, chunk] of targetWorld.chunks) {
        if (!chunk.origin.every((v, i) => v < region.max[i] && v + 16 > region.min[i])) continue;
        const data = mesher.chunk(key);
        if (!data || (!data.positions.length && !data.translucentPositions.length)) continue;
        quads += data.quads;
        parts.push({ diagnostics: data.diagnostics });
        if (meshDir) {
          chunkFiles.push(meshChunkPrefix(project.root, meshDir, prefix, key));
          pending.push({ baseName: prefix + '.' + key, data, origin: chunkOrigin(key) });
          if (pending.length >= 16) await flush();
        }
      }
      await flush();
      meshMs = performance.now() - meshStarted - meshWriteMs;
      entry = { chunkFiles, chunks: parts.length, quads, diagnostics: meshDiagnostics(parts) };
      produced.set(fingerprint, entry);
    }

    const viewDiagnostics = entry.diagnostics;
    meshDiagnosticsByView.push({ view: view.name, diagnostics: viewDiagnostics });
    const { chunkFiles, chunks } = entry;
    builtViews.push({
      name: view.name,
      region,
      bounds: region,
      chunkFiles,
      quads: entry.quads,
      diagnostics: viewDiagnostics,
      meshSource,
      meshMs,
      meshWriteMs,
      chunks,
    });
    scenes[view.name] = {
      bounds: region,
      chunkFiles,
      quads: entry.quads,
      view: view.view ?? 'iso',
      fit: view.fit ?? 'geometry',
      title: view.title ?? `${definition.name} / ${view.name}`,
      diagnostics: viewDiagnostics,
      ...(view.direction ? { direction: view.direction } : {}),
      ...(view.eye ? { eye: view.eye } : {}),
      ...(view.target ? { target: view.target } : {}),
    };
  }
  const meshMs = performance.now() - t - lightMs;
  return { scenes, builtViews, meshDiagnosticsByView, meshMs, lightMs, lightSource: produced.size ? 'computed' : 'unused' };
}

async function publishStructures(
  { world, bounds }: GeneratedModel,
  definition: BuildingDefinition,
  request: BuildRequest,
  artifactDir: string,
  managedOutput: boolean,
  structureVersion: McstructureFormatVersion,
  files: string[],
) {
  const volume = (bounds.max[0] - bounds.min[0]) * (bounds.max[1] - bounds.min[1]) * (bounds.max[2] - bounds.min[2]);
  const resolvedTiles = request.tiles === false ? null : resolveTilePlan(definition.tiles, bounds);
  let structureFile: string | null = null;
  if (volume <= EXPORT_VOLUME_BUDGET) {
    const bytes = exportMcstructure(world, bounds, { formatVersion: structureVersion });
    structureFile = request.structurePath ?? join(artifactDir, `${definition.id}.mcstructure`);
    await atomicWrite(structureFile, bytes);
    files.push(structureFile);
  } else if (request.structurePath) {
    throw new Error(
      `Building "${definition.id}" exceeds the single-file budget. Export without --output to write tiles.`,
    );
  } else if (!resolvedTiles) {
    throw new Error(
      `Structure volume ${volume} exceeds the ${EXPORT_VOLUME_BUDGET} budget; declare a tile plan for ${definition.id}`,
    );
  }

  const tiles: { file: string; offset: number[]; size: number[] }[] = [];
  let exportNotice: string | null = null;
  if (resolvedTiles && !request.structurePath && (!managedOutput || !structureFile)) {
    const { region, shard } = resolvedTiles.export;
    const { origin } = resolvedTiles.placement;
    const size = region.max.map((value, axis) => value - region.min[axis]);
    for (const shardRegion of structureTileRegions(region, shard)) {
      const file = `tile-${shardRegion.min[0] - region.min[0]}-${shardRegion.min[2] - region.min[2]}.mcstructure`;
      const bytes = exportMcstructure(world, shardRegion, { formatVersion: structureVersion });
      const path = join(artifactDir, file);
      await atomicWrite(path, bytes);
      files.push(path);
      tiles.push({
        file,
        offset: [shardRegion.min[0] - origin[0], 0, shardRegion.min[2] - origin[2]],
        size: shardRegion.max.map((value, axis) => value - shardRegion.min[axis]),
      });
    }
    const assemblyFile = join(artifactDir, 'assembly.json');
    await atomicWrite(
      assemblyFile,
      JSON.stringify(
        {
          target: TARGET,
          fullRegion: region,
          origin,
          tiles,
          size,
          // The three stages are recorded separately so a reader of the artifact
          // cannot mistake an export shard size for a world placement decision.
          exportShard: shard,
          structureFormatVersion: structureVersion,
          placement: resolvedTiles.placement,
          gameVerified: false,
        },
        null,
        2,
      ),
    );
    files.push(assemblyFile);
    if (volume > EXPORT_VOLUME_BUDGET)
      exportNotice =
        `Structure volume ${volume} exceeds the single-file budget ${EXPORT_VOLUME_BUDGET}; wrote ${tiles.length} tiles. ` +
        `Importing tiles one by one with structure blocks is error-prone; use "bewright import ${definition.id}" to write the whole building into a save instead.`;
  }
  return { structureFile, exportNotice };
}

async function runPipeline(loaded: LoadedBuilding, request: BuildRequest, mesh: boolean): Promise<BuildResult> {
  const { definition } = loaded;
  const project = request.project ?? DEFAULT_PROJECT;
  const managedOutput = request.buildingOutput === true && request.artifactDir === undefined;
  const artifactDir = managedOutput
    ? await buildingOutputDir(loaded, request.export ? 'bedrock' : 'diagnostics', project)
    : outputDir(project, request.artifactDir ?? definition.artifacts, join(project.artifacts, definition.id));
  const started = Date.now();
  const resolvedArgs = request.args ?? resolveBuildingArgs(definition.params);
  const viewModels = modelSession(definition, resolvedArgs);
  const generated = generateModel(definition, { args: resolvedArgs }, () => {
    const source = viewModels.generate();
    // Capture alternate regions before deriving connections in the full bounds.
    if (mesh) {
      for (const view of defaultViews(definition))
        if (view.build === definition.build) viewModels.preview(source.world, view.region ?? definition.bounds);
    }
    return source;
  });
  const { world, components, args, inspect, bounds, generateMs } = generated;
  const check = await runModelCheck(loaded, generated, { check: request.check });
  const checkMs = check.executed ? check.ms : 0;
  const blocked = request.export === true && checkBlocksOutput(check, request.strict);
  const exported = request.export === true && !blocked;
  const writeMetadata = request.writeMetadata !== false && !blocked;
  const { scenes, builtViews, meshDiagnosticsByView, meshMs, lightMs, lightSource } =
    mesh && !blocked
      ? await buildViews(definition, generated, viewModels, project, writeMetadata ? join(artifactDir, 'meshes') : undefined)
      : {
          scenes: {},
          builtViews: [],
          meshDiagnosticsByView: [],
          meshMs: 0,
          lightMs: 0,
          lightSource: 'unused',
        };

  const structureVersion = request.structureVersion ?? DEFAULT_MCSTRUCTURE_FORMAT_VERSION;
  const files: string[] = [];
  if (writeMetadata) {
    const prefixes = new Set(builtViews.flatMap((view) => view.chunkFiles));
    for (const prefix of prefixes) files.push(resolve(project.root, prefix + '.bin'));
    const sceneFile = join(artifactDir, 'scenes.json');
    await atomicWrite(sceneFile, JSON.stringify(scenes, null, 2));
    files.push(sceneFile);
  }
  const exportStarted = performance.now();
  const { structureFile, exportNotice } = exported
    ? await publishStructures(generated, definition, request, artifactDir, managedOutput, structureVersion, files)
    : { structureFile: null, exportNotice: null };
  const exportMs = exported ? performance.now() - exportStarted : 0;

  // Model and preview diagnostics remain separately attributable in the report.
  const diagnostics: Diagnostic[] = mergeDiagnostics([
    ...check.diagnostics,
    ...meshDiagnosticsByView.flatMap((entry) => fromMeshDiagnostics(entry.diagnostics, entry.view)),
  ]);
  const meshDiagnosticsFlat = meshDiagnosticsByView.flatMap((entry) => entry.diagnostics);
  const modelDiagnosticList = mergeDiagnostics(generated.diagnostics);
  const previewDiagnosticList = mergeDiagnostics(
    meshDiagnosticsByView.flatMap((entry) => fromMeshDiagnostics(entry.diagnostics, entry.view)),
  );

  const meshOnlyMs = builtViews.reduce((total, view) => total + view.meshMs, 0);
  const meshWriteMs = builtViews.reduce((total, view) => total + view.meshWriteMs, 0);
  const report = {
    id: definition.id,
    name: definition.name,
    target: TARGET,
    args,
    generateMs,
    lightMs,
    lightSource,
    meshMs,
    meshOnlyMs,
    meshWriteMs,
    exportMs,
    checkMs,
    totalMs: Date.now() - started,
    ...inspect,
    bounds,
    componentCellBytes: components?.snapshotCellBytes ?? 0,
    components: components?.list(),
    views: builtViews.map((view) => ({
      name: view.name,
      chunks: view.chunks,
      quads: view.quads,
      meshSource: view.meshSource,
      meshMs: Math.round(view.meshMs),
      meshWriteMs: Math.round(view.meshWriteMs),
    })),
    /** Legacy shape kept for readers of older reports. */
    diagnostics: meshDiagnosticsFlat,
    modelDiagnostics: modelDiagnosticList,
    buildingDiagnostics: mergeDiagnostics(check.diagnostics.filter((d) => !generated.diagnostics.includes(d))),
    previewDiagnostics: previewDiagnosticList,
    diagnosticCounts: countSeverities(diagnostics),
    diagnosticsUnified: diagnostics,
    check: {
      status: check.status,
      executed: check.executed,
      severity: check.severity,
      rule: check.rule,
      message: check.message,
      counts: check.counts,
      diagnostics: check.diagnostics,
      ms: Math.round(check.ms),
    },
    exported,
    structureFormatVersion: exported ? structureVersion : null,
    exportNotice,
    gameVerified: false,
  };
  if (writeMetadata) {
    const reportFile = join(artifactDir, 'report.json');
    await atomicWrite(reportFile, JSON.stringify(report, null, 2));
    files.push(reportFile);

    await atomicWrite(
      join(artifactDir, 'manifest.json'),
      JSON.stringify(
        await manifest(
          definition.id,
          { args, target: TARGET },
          files,
          {
            exported,
            structureFormatVersion: exported ? structureVersion : null,
            check: check.status,
            diagnostics: countSeverities(diagnostics),
            gameVerified: false,
          },
          project,
        ),
        null,
        2,
      ),
    );
  }

  return {
    definition,
    world,
    components,
    args,
    inspect,
    views: builtViews,
    artifactDir,
    exported,
    structureFile,
    exportNotice,
    files,
    diagnostics,
    check,
    report,
  };
}

export function describeBuilding(loaded: LoadedBuilding, project: ProjectContext = DEFAULT_PROJECT) {
  const { definition, discovered } = loaded;
  return {
    id: definition.id,
    name: definition.name,
    description: definition.description,
    root: toPosix(relative(project.root, discovered.root)),
    source: discovered.source,
    editions: definition.editions ?? ['bedrock'],
    bounds: definition.bounds,
    spawn: definition.spawn,
    tiles: resolveTilePlan(definition.tiles, definition.bounds),
    params: definition.params ?? {},
    views: defaultViews(definition).map((view) => view.name),
  };
}

function fromMeshDiagnostics(diagnostics: readonly MeshDiagnostic[], view?: string): Diagnostic[] {
  return diagnostics.map((diagnostic) => ({
    rule: `geometry.${diagnostic.code}`,
    severity: 'error' as const,
    object: { kind: 'geometry', id: diagnostic.name },
    target: diagnostic.samples[0]
      ? { kind: 'cell' as const, position: [...diagnostic.samples[0]] as [number, number, number] }
      : { kind: 'region' as const },
    message: `${diagnostic.name}: ${diagnostic.reason}（${diagnostic.count} 格）`,
    source: view ? `mesh:${view}` : 'mesh',
    conclusive: true,
    data: { count: diagnostic.count, states: diagnostic.states, samples: diagnostic.samples },
  }));
}
