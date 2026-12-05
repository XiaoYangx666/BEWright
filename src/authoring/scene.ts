import { Structure, assertBox, type Box, type State, type Vec3 } from '../core/structure.js';
import { BlockKit, resolveMaterial, type AuthoringMaterial, type KitDefaults } from './kit.js';
import {
  planConstruction,
  commitConstruction,
  type ConstructionPlan,
  type ConstructionRequest,
  type ConstructionSink,
} from './construction.js';
import { DiagnosticError, coordinateDiagnostic, type Diagnostic } from './diagnostic-core.js';
import {
  attachAuthoringChecks,
  authoredCellOwner,
  authoredCellRole,
  checkAuthoredModel,
  recordAuthoringPlan,
  registerAuthoringCheck,
  type AuthoringCheck,
} from './model-checks.js';
import { ProtectionRegistry, type ProtectionZoneInput } from './protection.js';
import { auditProtection } from './operators.js';
import { SurfaceQuery, isTerrainSurface } from './surface.js';
import {
  roofSurface,
  gableRoof,
  profileHipRoof,
  alternatingGable,
  type RoofSurfaceSpec,
  type RoofSurfaceMaterials,
  type ProfileRoofSpec,
  type AlternatingGableSpec,
  type RoofPlan,
} from './roof-surface.js';
import { floatingRoofTiles } from './checks.js';
import { matchesRecordedState } from './recorded-geometry.js';
import { tree, treePreset, type TreeSpec, type TreePresetSpec } from './tree.js';
import { railing, type RailingSpec, type RailingStyle } from './railing.js';
import { scatterPlants, type PlantScatterSpec } from './plants.js';
import { terrainRecipe, type TerrainRecipe, type TerrainRecipeSpec } from './terrain/recipe.js';
import { recordTerrain, type TerrainBuildOptions } from './terrain/build.js';
import { planWaterSystem } from './water/plan.js';
import { recordWaterSystem, type WaterMaterials } from './water/build.js';
import { checkWaterSystem } from './water/check.js';
import type { WaterSystemSpec, WaterPlan, WaterSegmentSpec } from './water/contracts.js';
import { planWalkway, checkWalkway, type WalkwaySpec } from './walkway.js';
import { planFinishedCanal, checkFinishedCanal, type CanalSpec } from './canal.js';
import { routeCentreline, waypointHeightAt, type RoadMaterials } from './roads.js';
import {
  planRoadProfile,
  recordRoadProfile,
  checkRoadProfile,
  type RoadProfileSpec,
  type RoadProfileMaterials,
} from './road-profile.js';
import { assertRect, voxelPath, type RectXZ } from './layout.js';
import {
  planValleyStream,
  buildValleyStream,
  checkValleyStream,
  type ValleyStreamSpec,
  type ValleyStreamMaterials,
} from './recipes.js';
import {
  planGrounding,
  recordGrounding,
  checkGrounding,
  type GroundingSpec,
  type GroundingMaterials,
} from './grounding.js';
import { planVegetation, checkVegetation, type VegetationSpec } from './vegetation.js';
import { woodlandSpec, type WoodlandSpec } from './woodland.js';
import { planPlacement, type PlacementRequest } from './placement.js';
import type { ProtectionRuleSet } from './rules.js';

/** Fixed strings/states are as valid as callbacks. Geometry builders keep their own signatures. */
export type MaterialInputs<T> = {
  readonly [K in keyof T]: NonNullable<T[K]> extends (...args: infer A) => infer R
    ? R extends State | null
      ? | AuthoringMaterial
        | (null extends R ? null : never)
        | ((...args: A) => AuthoringMaterial | (null extends R ? null : never))
      : T[K]
    : T[K];
};

function materials<T>(input: MaterialInputs<T>, keys: readonly string[]): T {
  const output = { ...input } as Record<string, unknown>;
  for (const key of keys) {
    const value = output[key];
    if (value === undefined) continue;
    output[key] = (...args: unknown[]) => {
      const selected = typeof value === 'function' ? value(...args) : value;
      return selected === null ? null : resolveMaterial(selected as AuthoringMaterial);
    };
  }
  return output as T;
}

function roadMaterials<T extends RoadMaterials>(input: MaterialInputs<T>, keys: readonly string[]): T {
  const resolved = materials<T>(input, keys);
  const stair = input.stairs;
  if (stair !== undefined && typeof stair !== 'function')
    (resolved as { stairs: RoadMaterials['stairs'] }).stairs = (_, direction) =>
      stair === null ? null : resolveMaterial(stair, { weirdo_direction: direction });
  return resolved;
}

export type SceneOptions = Readonly<{
  bounds: Box;
  seed?: number;
  defaults?: KitDefaults;
  rules?: ProtectionRuleSet;
  /** An existing structure remains the sole voxel authority. */
  world?: Structure;
}>;
export type ScopedOverlap = Readonly<{
  /** Component ids / owners this component is explicitly allowed to replace. */
  allow: readonly string[];
  /** Also allow replacing natural terrain (default true). */
  includeTerrain?: boolean;
}>;

export type ComponentOptions = Readonly<{
  bounds?: Box;
  /** Explicit owner label (used to match protected zones such as a room interior). */
  owner?: string;
  /** Ordinary objects may replace terrain. Scoped allowlists restrict replacement to named owners. */
  overlap?: 'empty' | 'terrain' | 'replace' | ScopedOverlap | ((existing: State | null, position: Vec3) => boolean);
}>;
type Reader = Pick<Structure, 'get'>;
type GeometryCheck<R> = (world: Reader, result: R) => readonly Diagnostic[];
type SceneWaterMaterials = Omit<MaterialInputs<WaterMaterials>, 'water'> & {
  water?: MaterialInputs<WaterMaterials>['water'];
};
/** A route is a few control points; path is an explicitly sampled water profile. */
export type SceneWaterSegment = Omit<WaterSegmentSpec, 'path'> &
  ({ route: readonly Vec3[]; path?: never } | { path: readonly Vec3[]; route?: never });
export type SceneWaterSpec = Omit<WaterSystemSpec, 'id' | 'segments'> & { segments: readonly SceneWaterSegment[] };
export type SceneRoadSpec = Partial<Omit<RoadProfileSpec, 'id' | 'waypoints'>> & { route: readonly Vec3[] };

function waterPlan(id: string, spec: SceneWaterSpec | WaterPlan): WaterPlan {
  if ('feasible' in spec) return spec;
  return planWaterSystem({
    ...spec,
    id,
    segments: spec.segments.map((segment) => {
      const { route, ...rest } = segment;
      const path =
        segment.path ??
        (route!.length < 2 || segment.kind === 'drop' || segment.kind === 'wall-sheet'
          ? voxelPath(route!)
          : routeCentreline(route!).map(
              ({ x, z, segment: part, fraction }) => [x, waypointHeightAt(route!, part, fraction), z] as Vec3,
            ));
      return { ...rest, path };
    }),
  });
}

/**
 * A shared authoring entry: one Structure, one surface query, one protection
 * registry, atomic components, and final checks consumed by build/check.
 * No second voxel world or independent transaction implementation.
 */
export type RoomSide = 'north' | 'south' | 'east' | 'west';

export type RoomOpening = Readonly<{
  side: RoomSide;
  /** Inclusive world coordinate range along the wall axis (X for north/south, Z for east/west). */
  from: number;
  to: number;
  /** Inclusive world Y range. */
  y0: number;
  y1: number;
  /** Material to place in the opening (e.g. 'glass_pane' or 'glass'); null/undefined leaves it open. */
  fill?: AuthoringMaterial | null;
}>;

export type RoomDoorAnchor = Readonly<{
  side: RoomSide;
  /** World threshold position at floorY + 1 (center of opening). */
  position: Vec3;
  /** Cell immediately outside the doorway at floorY + 1. */
  outside: Vec3;
  /** Outward direction matching repo convention: 0=+X, 1=-X, 2=+Z, 3=-Z. */
  facing: 0 | 1 | 2 | 3;
}>;

export type RoomProtectionOptions = Readonly<{
  /** Protect the room interior air volume against external components (default true). */
  interior?: boolean;
  /** Clear depth in blocks outside each open doorway (default 1; 0 disables). */
  openingClearance?: number;
}>;

export type RoomSpec = Readonly<{
  footprint: RectXZ;
  floorY: number;
  /** Wall height above floorY (top beam sits at floorY + height). */
  height: number;
  floor?: AuthoringMaterial;
  plinth?: AuthoringMaterial;
  wall: AuthoringMaterial;
  wainscot?: AuthoringMaterial;
  pillar?: AuthoringMaterial;
  pillarEvery?: number;
  beam?: AuthoringMaterial;
  ceiling?: AuthoringMaterial;
  openings?: readonly RoomOpening[];
  /** Register interior and doorway clearance envelopes in scene.protection. */
  protect?: boolean | RoomProtectionOptions;
}>;

export type SceneValleyStreamSpec = Omit<
  ValleyStreamSpec,
  'id' | 'region' | 'seed' | 'materials' | 'protection' | 'rules'
> & {
  region?: Box;
  seed?: number;
  materials: MaterialInputs<ValleyStreamMaterials>;
};

export class AuthoringScene {
  readonly world: Structure;
  readonly bounds: Box;
  readonly seed: number;
  readonly surfaces: SurfaceQuery;
  readonly protection: ProtectionRegistry;
  readonly #defaults: KitDefaults;
  readonly #rules: ProtectionRuleSet;
  readonly #ids = new Set<string>();
  #busy = false;

  constructor(options: SceneOptions) {
    assertBox(options.bounds);
    this.bounds = structuredClone(options.bounds);
    this.seed = options.seed ?? 0;
    if (!Number.isSafeInteger(this.seed)) throw new Error('Scene seed must be an integer');
    this.world = options.world ?? new Structure();
    this.#defaults = options.defaults ?? {};
    this.#rules = options.rules ?? [];
    this.surfaces = new SurfaceQuery(this.world, {
      minY: this.bounds.min[1],
      maxY: this.bounds.max[1],
      scanLimit: this.bounds.max[1] - this.bounds.min[1] + 1,
      airStopsTerrain: false,
    });
    this.protection = new ProtectionRegistry(this.bounds, { rules: this.#rules });
    attachAuthoringChecks(this.world, this.protection);
    registerAuthoringCheck(this.world, 'scene.protection', (world) => auditProtection(world, this.protection, { cellOwner: (pos) => authoredCellOwner(world, pos) }));
  }

  #available(id: string): void {
    if (this.#busy) throw new Error('Build inside the supplied kit; scene components cannot be nested during planning');
    if (!id.trim()) throw new Error('A component needs a nonempty id');
    if (this.#ids.has(id)) throw new Error(`Duplicate scene component: ${id}`);
  }

  #options(id: string, options: ComponentOptions): Omit<ConstructionRequest, 'build'> {
    const overlap = options.overlap ?? 'terrain';
    const isTerrainCell = (state: State | null, position: Vec3) => {
      const role = authoredCellRole(this.world, position);
      return role === 'terrain' || (role === undefined && isTerrainSurface(state?.name ?? null));
    };
    const allowed =
      typeof overlap === 'function'
        ? overlap
        : typeof overlap === 'object'
          ? (() => {
              const allowSet = new Set(overlap.allow);
              const includeTerrain = overlap.includeTerrain ?? true;
              return (state: State | null, position: Vec3) => {
                const owner = authoredCellOwner(this.world, position);
                if (owner !== undefined && allowSet.has(owner)) return true;
                return includeTerrain && isTerrainCell(state, position);
              };
            })()
          : overlap === 'terrain'
            ? isTerrainCell
            : () => overlap === 'replace';
    return {
      id,
      object: { kind: 'component', id, ...(options.owner ? { owner: options.owner } : {}) },
      bounds: this.#region(options.bounds),
      protection: this.protection,
      rules: this.#rules,
      excavationAuthorized: overlap === 'replace',
      overlapAllowed: allowed,
      carveAllowed: allowed,
    };
  }

  #region(region = this.bounds): Box {
    assertBox(region);
    if (region.min.some((v, i) => v < this.bounds.min[i]) || region.max.some((v, i) => v > this.bounds.max[i]))
      throw new Error('Component bounds must stay inside the scene bounds');
    return region;
  }

  #commit(id: string, plan: ConstructionPlan, check?: AuthoringCheck): void {
    if (!plan.feasible) throw new DiagnosticError(plan.diagnostics);
    commitConstruction(this.world, plan);
    recordAuthoringPlan(this.world, plan);
    this.#ids.add(id);
    if (check) registerAuthoringCheck(this.world, `component:${id}`, check);
  }

  #planning<R>(id: string, action: () => R): R {
    this.#available(id);
    this.#busy = true;
    try {
      return action();
    } finally {
      this.#busy = false;
    }
  }

  #build<R>(
    id: string,
    build: (kit: BlockKit, sink: ConstructionSink) => R,
    options: ComponentOptions,
    check?: GeometryCheck<R>,
  ): R {
    let result!: R;
    const plan = this.#planning(id, () =>
      planConstruction(this.world, {
        ...this.#options(id, options),
        build: (sink) => {
          result = build(new BlockKit(sink, this.#defaults), sink);
          if (result && typeof (result as { then?: unknown }).then === 'function')
            throw new Error('Component builders are synchronous; an async callback cannot be committed');
          if (check) for (const diagnostic of check(sink, result)) sink.report(diagnostic);
        },
      }),
    );
    this.#commit(id, plan, check ? (world) => check(world, result) : undefined);
    return result;
  }

  /** Arbitrary geometry uses the same actions and atomic path as built-in components. */
  draw<R>(id: string, build: (kit: BlockKit) => R, options: ComponentOptions = {}): R {
    return this.#build(id, build, options);
  }

  /** Keep a scene-specific final assertion without writing a separate building check. */
  verify(id: string, check: AuthoringCheck): void {
    if (this.#busy) throw new Error('Register final checks outside component builders');
    registerAuthoringCheck(this.world, `custom:${id}`, check);
  }

  protect(zone: ProtectionZoneInput): void {
    if (this.#busy) throw new Error('Declare protection outside component builders');
    this.protection.add(zone);
  }

  check(): Diagnostic[] {
    return checkAuthoredModel(this.world);
  }

  #roofCheck(id: string): GeometryCheck<RoofPlan> {
    return (world, plan) =>
      floatingRoofTiles(new BlockKit({ put: () => {}, air: () => {}, get: (...p) => world.get(...p) }), plan).map(
        (position) =>
          coordinateDiagnostic({ rule: 'roof.floating', object: id, position, message: '屋面格没有邻接支撑' }),
      );
  }

  roof(id: string, spec: RoofSurfaceSpec, palette: RoofSurfaceMaterials, options: ComponentOptions = {}): RoofPlan {
    return this.#build(id, (kit) => roofSurface(kit, spec, palette), options, this.#roofCheck(id));
  }

  gableRoof(
    id: string,
    spec: Parameters<typeof gableRoof>[1],
    palette: RoofSurfaceMaterials,
    options: ComponentOptions = {},
  ): RoofPlan {
    return this.#build(id, (kit) => gableRoof(kit, spec, palette), options, this.#roofCheck(id));
  }

  hipRoof(id: string, spec: ProfileRoofSpec, palette: RoofSurfaceMaterials, options: ComponentOptions = {}): RoofPlan {
    return this.#build(id, (kit) => profileHipRoof(kit, spec, palette), options, this.#roofCheck(id));
  }

  alternatingGable(id: string, spec: AlternatingGableSpec, options: ComponentOptions = {}): RoofPlan {
    return this.#build(id, (kit) => alternatingGable(kit, spec), options, this.#roofCheck(id));
  }

  tree(id: string, spec: Omit<TreeSpec, 'collision'>, options: ComponentOptions = {}) {
    return this.#build(
      id,
      (kit) => tree(kit, { ...spec, collision: 'replace' }),
      options,
      this.#treeCheck(id, spec.origin ?? [0, 0, 0]),
    );
  }

  treePreset(id: string, spec: Omit<TreePresetSpec, 'collision'>, options: ComponentOptions = {}) {
    return this.#build(
      id,
      (kit) => treePreset(kit, { seed: this.seed, ...spec, collision: 'replace' }),
      options,
      this.#treeCheck(id, spec.origin),
    );
  }

  #treeCheck(id: string, offset: Vec3): GeometryCheck<ReturnType<typeof tree>> {
    const origin: Vec3 = [...offset];
    let cells: { position: Vec3; state: State }[] | undefined;
    let floating: Diagnostic[] = [];
    return (world, result) => {
      // Freeze the generated contract once. The returned local template and
      // author input may subsequently be reused or changed without moving it.
      if (!cells) {
        cells = [];
        result.structure.forEach((x, y, z, state) =>
          cells!.push({
            position: [x + origin[0], y + origin[1], z + origin[2]],
            state: result.structure.palette[state]!,
          }),
        );
        floating = result.floating.map(([x, y, z]) =>
          coordinateDiagnostic({
            rule: 'tree.floating',
            object: id,
            position: [x + origin[0], y + origin[1], z + origin[2]],
            message: '树冠未与枝干连接',
          }),
        );
      }
      return [
        ...floating,
        ...cells
          .filter((cell) => !matchesRecordedState(world, cell.position, cell.state))
          .map((cell) =>
            coordinateDiagnostic({
              rule: 'tree.changed-cell',
              object: id,
              position: cell.position,
              message: '最终树形缺少已生成的枝干或树冠，或其状态被改变',
            }),
          ),
      ];
    };
  }

  railing(id: string, spec: RailingSpec, style: RailingStyle, options: ComponentOptions = {}) {
    return this.#build(id, (kit) => railing(kit, spec, style), options);
  }

  plants(
    id: string,
    spec: Omit<PlantScatterSpec, 'surfaceY'> & { surfaceY?: PlantScatterSpec['surfaceY'] },
    options: ComponentOptions = {},
  ) {
    return this.#build(
      id,
      (kit) =>
        scatterPlants(kit, {
          seed: this.seed,
          ...spec,
          surfaceY: spec.surfaceY ?? ((x, z) => this.surfaces.terrain(x, z)),
        }),
      options,
    );
  }

  terrain(
    id: string,
    recipe: TerrainRecipe | (Omit<TerrainRecipeSpec, 'seed'> & { seed?: number }),
    spec: Omit<TerrainBuildOptions, 'region' | 'floorY' | 'materials'> & {
      region?: Box;
      floorY?: number;
      materials: MaterialInputs<TerrainBuildOptions['materials']>;
    },
    options: ComponentOptions = {},
  ) {
    const resolved = 'at' in recipe ? recipe : terrainRecipe({ seed: this.seed, ...recipe });
    return this.#build(
      id,
      (_, sink) =>
        recordTerrain(sink, resolved, {
          ...spec,
          region: spec.region ?? this.bounds,
          floorY: spec.floorY ?? this.bounds.min[1],
          existing: spec.existing ?? this.surfaces,
          object: id,
          materials: materials(spec.materials, ['rock', 'soil', 'surface']),
        }),
      options,
    );
  }

  water(
    id: string,
    spec: SceneWaterSpec | WaterPlan,
    palette: SceneWaterMaterials,
    options: ComponentOptions = {},
  ): WaterPlan {
    const plan = this.#planning(id, () => waterPlan(id, spec));
    this.#build(
      id,
      (_, sink) =>
        recordWaterSystem(
          sink,
          plan,
          materials<WaterMaterials>({ water: 'water', ...palette }, ['water', 'bed', 'wall']),
        ),
      options,
      (world) => checkWaterSystem(world, plan),
    );
    return plan;
  }

  walkway(
    id: string,
    spec: Omit<WalkwaySpec, 'id' | 'materials'> & { materials: MaterialInputs<WalkwaySpec['materials']> },
    options: ComponentOptions = {},
  ) {
    const plan = this.#planning(id, () =>
      planWalkway(
        this.world,
        {
          ...spec,
          id,
          materials: roadMaterials(spec.materials, ['surface', 'support', 'stairs', 'slab', 'beam', 'pier', 'rail']),
        },
        this.#options(id, options),
      ),
    );
    this.#commit(id, plan.construction, (world) => checkWalkway(world, plan));
    return plan;
  }

  canal(
    id: string,
    spec: Omit<CanalSpec, 'water' | 'materials'> & {
      water: SceneWaterSpec | WaterPlan;
      materials: Omit<MaterialInputs<CanalSpec['materials']>, 'water'> & {
        water?: MaterialInputs<CanalSpec['materials']>['water'];
      };
    },
    options: ComponentOptions = {},
  ) {
    const plan = this.#planning(id, () => {
      const water = waterPlan(id, spec.water);
      return planFinishedCanal(
        this.world,
        {
          ...spec,
          water,
          materials: materials<CanalSpec['materials']>({ water: 'water', ...spec.materials }, [
            'water',
            'bed',
            'wall',
            'bank',
          ]),
        },
        this.#options(id, options),
      );
    });
    this.#commit(id, plan.construction, (world) => checkFinishedCanal(world, plan));
    return plan;
  }

  road(id: string, spec: SceneRoadSpec, palette: MaterialInputs<RoadProfileMaterials>, options: ComponentOptions = {}) {
    const width = spec.width ?? 3,
      maxCut = spec.maxCut ?? 8,
      maxFill = spec.maxFill ?? 16;
    const levels = spec.route.map((point) => point[1]);
    const plan = this.#planning(id, () =>
      planRoadProfile(this.world, {
        ...spec,
        id,
        waypoints: spec.route,
        width,
        maxCut,
        maxFill,
        minY: spec.minY ?? Math.max(this.bounds.min[1], Math.min(...levels) - maxCut),
        maxY: spec.maxY ?? Math.min(this.bounds.max[1] - 1, Math.max(...levels) + maxFill),
        earthworkBudget: spec.earthworkBudget ?? routeCentreline(spec.route).length * width * (maxCut + maxFill),
        landingLength: spec.landingLength ?? Math.max(2, width),
        bounds: spec.bounds ?? this.bounds,
      }),
    );
    this.#build(
      id,
      (_, sink) =>
        recordRoadProfile(
          sink,
          this.world,
          plan,
          roadMaterials(palette, ['surface', 'support', 'stairs', 'slab', 'bridgeEdge', 'bridgeRailing']),
        ),
      options,
      (world) => checkRoadProfile(world, plan),
    );
    return plan;
  }

  grounding(
    id: string,
    spec: Omit<GroundingSpec, 'id'>,
    palette: MaterialInputs<GroundingMaterials>,
    options: ComponentOptions = {},
  ) {
    const plan = this.#planning(id, () => planGrounding(this.world, { ...spec, id }));
    this.#build(
      id,
      (_, sink) => recordGrounding(sink, this.world, plan, materials(palette, ['floor', 'foundation', 'transition'])),
      options,
      // Interior clearance is validated before superstructure is added. Final
      // checks keep the floor/foundation contract, allowing authored columns.
      (world) => checkGrounding(world, plan, { interior: false }),
    );
    return plan;
  }

  vegetation(
    id: string,
    spec: Omit<VegetationSpec, 'id' | 'height' | 'bounds' | 'protection' | 'rules'> & {
      height?: VegetationSpec['height'];
      bounds?: Box;
    },
  ) {
    const plan = this.#planning(id, () =>
      planVegetation(this.world, {
        ...spec,
        id,
        height: spec.height ?? ((x, z) => this.surfaces.terrain(x, z) ?? this.bounds.min[1] - 1),
        bounds: this.#region(spec.bounds),
        protection: this.protection,
        rules: this.#rules,
      }),
    );
    this.#commit(id, plan.construction, (world) => checkVegetation(world, plan.report));
    return { ...plan.report, committed: true };
  }

  woodland(
    id: string,
    spec: Omit<WoodlandSpec, 'id' | 'bounds' | 'seed' | 'protection'> & { bounds?: Box; seed?: number },
  ) {
    return this.vegetation(
      id,
      woodlandSpec(this.world, {
        bounds: this.bounds,
        seed: this.seed,
        ...spec,
        id,
        protection: this.protection,
      }),
    );
  }

  place(
    id: string,
    spec: Omit<
      PlacementRequest,
      'object' | 'bounds' | 'protection' | 'rules' | 'overlapAllowed' | 'carveAllowed' | 'foundation'
    > & {
      foundation?: MaterialInputs<Pick<PlacementRequest, 'foundation'>>['foundation'];
    },
    options: ComponentOptions = {},
  ) {
    const common = this.#options(id, options);
    const { foundation, ...placement } = spec;
    const plan = this.#planning(id, () =>
      planPlacement(this.world, {
        ...placement,
        ...materials<Pick<PlacementRequest, 'foundation'>>({ foundation }, ['foundation']),
        object: common.object,
        bounds: common.bounds,
        protection: this.protection,
        rules: this.#rules,
        overlapAllowed: options.overlap === 'replace' ? () => true : common.overlapAllowed,
        carveAllowed: common.carveAllowed,
      }),
    );
    if (plan.diagnostics.some((d) => d.severity === 'error' || d.severity === 'unknown'))
      throw new DiagnosticError(plan.diagnostics);
    // Resolve transformed prefab and foundation states through the same
    // registry-validated transaction as every other scene component.
    this.#build(
      id,
      (_, sink) => {
        for (const diagnostic of plan.diagnostics) sink.report(diagnostic);
        for (const position of plan.carves) sink.air(...position);
        for (const write of plan.writes) sink.put(...write.position, write.state);
      },
      options,
    );
    return plan;
  }

  valleyStream(id: string, spec: SceneValleyStreamSpec) {
    const { region, seed, materials: rawMaterials, ...rest } = spec;
    const plan = this.#planning(id, () =>
      planValleyStream({
        ...rest,
        id,
        seed: seed ?? this.seed,
        region: this.#region(region),
        protection: this.protection,
        rules: this.#rules,
        materials: materials<ValleyStreamMaterials>(rawMaterials, ['rock', 'soil', 'surface', 'water', 'bed', 'bank']),
      }),
    );
    const report = buildValleyStream(this.world, plan);
    if (!report.committed) throw new DiagnosticError(report.diagnostics);
    this.verify(`${id}:water`, (world) => checkValleyStream(world, plan));
    return { plan, report, landmarks: plan.landmarks };
  }

  room(id: string, spec: RoomSpec, options: ComponentOptions = {}) {
    assertRect(spec.footprint);
    if (!Number.isSafeInteger(spec.floorY) || !Number.isSafeInteger(spec.height) || spec.height < 1) {
      throw new Error('room requires integer floorY and height >= 1');
    }
    const { x0, x1, z0, z1 } = spec.footprint;
    const topY = spec.floorY + spec.height;
    const openings = spec.openings ?? [];
    const pillarEvery = spec.pillarEvery ?? 0;
    const isPillarXZ = (x: number, z: number): boolean => {
      const onX = x === x0 || x === x1;
      const onZ = z === z0 || z === z1;
      if (onX && onZ) return true;
      if (pillarEvery > 0) {
        if (onZ && (x - x0) % pillarEvery === 0 && x1 - x >= Math.ceil(pillarEvery / 2)) return true;
        if (onX && (z - z0) % pillarEvery === 0 && z1 - z >= Math.ceil(pillarEvery / 2)) return true;
      }
      return false;
    };
    const matchOpening = (side: RoomSide, coord: number, y: number): RoomOpening | undefined =>
      openings.find((op) => op.side === side && coord >= op.from && coord <= op.to && y >= op.y0 && y <= op.y1);

    const result = this.draw(
      id,
      (kit) => {
        if (spec.floor || spec.plinth) {
          for (let x = x0; x <= x1; x++) {
            for (let z = z0; z <= z1; z++) {
              const isEdge = x === x0 || x === x1 || z === z0 || z === z1;
              const mat = isEdge ? (spec.plinth ?? spec.floor) : spec.floor;
              if (mat) kit.put(x, spec.floorY, z, mat);
            }
          }
        }
        const wallTopY = spec.beam ? topY - 1 : topY;
        const placeWallCell = (x: number, y: number, z: number, side: RoomSide, coord: number) => {
          const opening = matchOpening(side, coord, y);
          if (opening) {
            if (opening.fill) kit.put(x, y, z, opening.fill);
            return;
          }
          if (spec.pillar && isPillarXZ(x, z)) {
            kit.put(x, y, z, spec.pillar);
            return;
          }
          if (spec.wainscot && y === spec.floorY + 1) {
            kit.put(x, y, z, spec.wainscot);
            return;
          }
          kit.put(x, y, z, spec.wall);
        };
        for (let y = spec.floorY + 1; y <= wallTopY; y++) {
          for (let x = x0; x <= x1; x++) {
            placeWallCell(x, y, z0, 'north', x);
            if (z1 !== z0) placeWallCell(x, y, z1, 'south', x);
          }
          for (let z = z0 + 1; z <= z1 - 1; z++) {
            placeWallCell(x0, y, z, 'west', z);
            if (x1 !== x0) placeWallCell(x1, y, z, 'east', z);
          }
        }
        if (spec.beam) {
          for (let x = x0; x <= x1; x++) {
            kit.put(x, topY, z0, spec.beam);
            if (z1 !== z0) kit.put(x, topY, z1, spec.beam);
          }
          for (let z = z0 + 1; z <= z1 - 1; z++) {
            kit.put(x0, topY, z, spec.beam);
            if (x1 !== x0) kit.put(x1, topY, z, spec.beam);
          }
        }
        if (spec.ceiling) {
          for (let x = x0 + 1; x <= x1 - 1; x++) {
            for (let z = z0 + 1; z <= z1 - 1; z++) {
              kit.put(x, topY, z, spec.ceiling);
            }
          }
        }
        const doors: RoomDoorAnchor[] = [];
        for (const op of openings) {
          if (op.fill) continue;
          const mid = Math.floor((op.from + op.to) / 2);
          const y = op.y0;
          if (op.side === 'north') doors.push({ side: 'north', position: [mid, y, z0], outside: [mid, y, z0 - 1], facing: 3 });
          else if (op.side === 'south') doors.push({ side: 'south', position: [mid, y, z1], outside: [mid, y, z1 + 1], facing: 2 });
          else if (op.side === 'west') doors.push({ side: 'west', position: [x0, y, mid], outside: [x0 - 1, y, mid], facing: 1 });
          else doors.push({ side: 'east', position: [x1, y, mid], outside: [x1 + 1, y, mid], facing: 0 });
        }
        return {
          footprint: spec.footprint,
          floorY: spec.floorY,
          topY,
          bounds: { min: [x0, spec.floorY, z0], max: [x1 + 1, topY + 1, z1 + 1] } as Box,
          doors,
        };
      },
      options,
    );
    if (spec.protect) {
      const cfg = spec.protect === true ? {} : spec.protect;
      const protectInterior = cfg.interior ?? true;
      const clearanceDepth = cfg.openingClearance ?? 1;
      const owner = options.owner ?? id;
      if (protectInterior && x1 - x0 >= 2 && z1 - z0 >= 2 && topY > spec.floorY + 1) {
        this.protection.addVoid({
          id: `${id}:interior`,
          kind: 'room-interior',
          owner,
          allowOwner: true,
          region: { min: [x0 + 1, spec.floorY + 1, z0 + 1], max: [x1, topY, z1] },
        });
      }
      if (clearanceDepth > 0) {
        let index = 0;
        for (const op of openings) {
          if (op.fill) continue;
          const region: Box =
            op.side === 'north'
              ? { min: [op.from, op.y0, z0 - clearanceDepth], max: [op.to + 1, op.y1 + 1, z0] }
              : op.side === 'south'
                ? { min: [op.from, op.y0, z1 + 1], max: [op.to + 1, op.y1 + 1, z1 + 1 + clearanceDepth] }
                : op.side === 'west'
                  ? { min: [x0 - clearanceDepth, op.y0, op.from], max: [x0, op.y1 + 1, op.to + 1] }
                  : { min: [x1 + 1, op.y0, op.from], max: [x1 + 1 + clearanceDepth, op.y1 + 1, op.to + 1] };
          this.protection.addVoid({
            id: `${id}:opening-${index++}`,
            kind: 'door-clearance',
            owner,
            allowOwner: true,
            region,
          });
        }
      }
    }
    return result;
  }
}

export function createScene(options: SceneOptions): AuthoringScene {
  return new AuthoringScene(options);
}
