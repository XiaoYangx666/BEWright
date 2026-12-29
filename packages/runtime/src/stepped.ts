import { assertBox, Components, contains, Structure, type Box, type Vec3 } from '@bewright/core';
import {
  buildingModelWorld,
  defineBuilding,
  resolveBuildingArgs,
  type BuildingArgs,
  type BuildingDefinition,
  type BuildingModel,
} from '@bewright/authoring/definition';

export { AIR, CHUNK, Components, Structure, VOID, assertBox, block, contains } from '@bewright/core';
export type { Box, State, StructureSnapshot, Vec3 } from '@bewright/core';

export { buildingModelWorld, defineBuilding, resolveBuildingArgs };
export type {
  BuildingArgs,
  BuildingCheckContext,
  BuildingDefinition,
  BuildingEdition,
  BuildingModel,
  BuildingParam,
  BuildingParams,
  BuildingParamType,
  BuildingTileContext,
  BuildingView,
} from '@bewright/authoring/definition';

/** Pure in-memory result of running a building definition with resolved arguments. */
export type GeneratedBuilding = Readonly<{
  world: Structure;
  /** Declared building bounds, not the actual occupied range. */
  bounds: Box;
  args: BuildingArgs;
  /** Named local-coordinate anchors; empty when the definition declares none. */
  anchors: Readonly<Record<string, Vec3>>;
}>;

/** Final value yielded by a stepped building generator. */
export type SteppedBuildResult = Readonly<{
  model: BuildingModel;
  anchors?: Readonly<Record<string, Vec3>>;
}>;

/** Stepped building generator: yields once per cooperative step and returns the model and anchors. */
export type BuildingSteps = Generator<void, SteppedBuildResult, void>;

/** A building definition that also retains its stepped generator. */
export type SteppedBuildingDefinition = BuildingDefinition &
  Readonly<{
    buildSteps: (args: BuildingArgs) => BuildingSteps;
  }>;

/** Input shape accepted by `defineSteppedBuilding`; `build` is generated automatically. */
export type SteppedBuildingInput = Omit<BuildingDefinition, 'build'> &
  Readonly<{
    buildSteps: (args: BuildingArgs) => BuildingSteps;
  }>;

const ANCHOR_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const EMPTY_ANCHORS: Readonly<Record<string, Vec3>> = Object.freeze({});

type CapturedSteps = Readonly<{
  buildSteps: (args: BuildingArgs) => BuildingSteps;
  receiver: SteppedBuildingDefinition;
}>;

const steppedImplementations = new WeakMap<BuildingDefinition, CapturedSteps>();

function normalizeAnchors(buildingId: string, bounds: Box, raw: unknown): Readonly<Record<string, Vec3>> {
  if (raw === undefined) return EMPTY_ANCHORS;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`Building ${buildingId} anchors must be a record of named Vec3 positions`);
  const result: Record<string, Vec3> = {};
  for (const [name, position] of Object.entries(raw as Record<string, unknown>)) {
    if (!ANCHOR_NAME.test(name))
      throw new Error(`Building ${buildingId} has invalid anchor name: ${name}`);
    if (
      !Array.isArray(position) ||
      position.length !== 3 ||
      !position.every((value) => typeof value === 'number' && Number.isSafeInteger(value))
    )
      throw new Error(`Building ${buildingId} anchor ${name} must be an integer Vec3`);
    const [x, y, z] = position as [number, number, number];
    if (!contains(bounds, x, y, z))
      throw new Error(`Building ${buildingId} anchor ${name} is outside declared bounds at ${x},${y},${z}`);
    const vec: Vec3 = [x, y, z];
    Object.freeze(vec);
    result[name] = vec;
  }
  return Object.freeze(result);
}

/**
 * Create a building definition whose generator is driven step by step by
 * `generateBuildingSteps`, while a compatible synchronous `build(args)` is
 * synthesized for existing CLI/content consumers.
 */
export function defineSteppedBuilding(definition: SteppedBuildingInput): SteppedBuildingDefinition {
  if (typeof definition.buildSteps !== 'function')
    throw new Error(`Building ${definition.id} needs a buildSteps generator function`);
  // Capture the implementation and its receiver once at definition creation.
  // Both the synthesized synchronous build and generateBuildingSteps call this
  // exact pair, so mutating the input or definition object later cannot make
  // the CLI path and the stepped path diverge.
  const buildSteps = definition.buildSteps;
  let defined!: SteppedBuildingDefinition;
  const withBuild = {
    ...definition,
    buildSteps(args: BuildingArgs): BuildingSteps {
      return buildSteps.call(defined, args);
    },
    build(args: BuildingArgs): BuildingModel {
      const steps = buildSteps.call(defined, args);
      let next = steps.next();
      while (!next.done) next = steps.next();
      const result = next.value;
      if (!result || typeof result !== 'object' || !('model' in result))
        throw new Error(`Building ${definition.id} buildSteps must finish with { model, anchors? }`);
      return result.model;
    },
  };
  defined = defineBuilding(withBuild) as SteppedBuildingDefinition;
  steppedImplementations.set(defined, { buildSteps, receiver: defined });
  return defined;
}

function* runBuildingSteps(
  definition: BuildingDefinition,
  params: Readonly<Record<string, number | string | boolean>>,
): Generator<void, GeneratedBuilding, void> {
  assertBox(definition.bounds);
  const args = resolveBuildingArgs(definition.params, params);
  const captured = steppedImplementations.get(definition);
  const buildSteps = captured?.buildSteps ?? (definition as Partial<SteppedBuildingDefinition>).buildSteps;
  let model: BuildingModel;
  let rawAnchors: unknown;
  if (typeof buildSteps === 'function') {
    const receiver = captured?.receiver ?? definition;
    const result: unknown = yield* buildSteps.call(receiver, args) as Generator<void, unknown, void>;
    if (!result || typeof result !== 'object' || !('model' in result))
      throw new Error(`Building ${definition.id} buildSteps must finish with { model, anchors? }`);
    const outcome = result as { model: BuildingModel; anchors?: unknown };
    model = outcome.model;
    rawAnchors = outcome.anchors;
  } else {
    model = definition.build(args);
  }
  if (!(model instanceof Structure) && !(model instanceof Components))
    throw new Error(`Building ${definition.id} must return a Structure or Components`);
  const { world } = buildingModelWorld(model);
  if (!(world instanceof Structure))
    throw new Error(`Building ${definition.id} produced an invalid Structure`);
  const bounds = definition.bounds;
  world.forEach((x, y, z) => {
    if (!contains(bounds, x, y, z))
      throw new Error(`Building ${definition.id} wrote outside its declared bounds at ${x},${y},${z}`);
  });
  const anchors = normalizeAnchors(definition.id, bounds, rawAnchors);
  return { world, bounds, args, anchors };
}

/**
 * Drive a building definition as a generator: one `.next()` advances one
 * yielded step (ordinary synchronous `build` definitions finish in one call).
 * Parameter/model/anchor validation is shared with `generateBuilding`.
 */
export function generateBuildingSteps(
  definition: BuildingDefinition,
  params: Readonly<Record<string, number | string | boolean>> = {},
): Generator<void, GeneratedBuilding, void> {
  return runBuildingSteps(definition, { ...params });
}

/**
 * Run a building definition synchronously and return its merged model.
 *
 * Arguments use the same defaults, coercion and validation as the CLI. A model
 * may use negative coordinates, but every written cell (including explicit air)
 * must fall inside `definition.bounds`. The definition's offline `check()` is
 * deliberately not executed here. Stepped definitions share one generation
 * path with `generateBuildingSteps`.
 */
export function generateBuilding(
  definition: BuildingDefinition,
  params: Readonly<Record<string, number | string | boolean>> = {},
): GeneratedBuilding {
  const iterator = generateBuildingSteps(definition, params);
  for (;;) {
    const next = iterator.next();
    if (next.done) return next.value;
  }
}
