import { AIR, type State, type Structure } from '../../core/structure.js';

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const localEditStateKeys = new WeakMap<State, string>();

/**
 * Exact block-state key for validated local edits. Missing cells (VOID) compare
 * equal to explicit air; state names and properties are never normalized.
 */
export function localEditStateKey(state: State | null | undefined): string {
  if (!state) return localEditStateKey(AIR);
  const cached = localEditStateKeys.get(state);
  if (cached !== undefined) return cached;
  const sorted = Object.entries(state.states)
    .map(([key, value]) => [key, typeof value === 'boolean' ? Number(value) : value] as const)
    .sort(([a], [b]) => compareText(a, b));
  const result = JSON.stringify([state.name, sorted]);
  localEditStateKeys.set(state, result);
  return result;
}

export function equalLocalEditState(a: State | null | undefined, b: State | null | undefined) {
  return localEditStateKey(a) === localEditStateKey(b);
}

const deploymentStateKeys = new WeakMap<State, string>();

/**
 * Game-visible deployment key. Missing cells (VOID) differ from explicit air,
 * and states Bedrock derives or aliases (iron_chain, stair corner, redstone
 * wire connections, fence/pane/bars connections) are ignored.
 */
export function deploymentStateKey(state: State | null | undefined): string {
  if (!state) return '';
  const cached = deploymentStateKeys.get(state);
  if (cached !== undefined) return cached;
  const name = state.name === 'minecraft:chain' ? 'minecraft:iron_chain' : state.name;
  const states = Object.entries(state.states)
    .filter(([key]) => {
      const property = key.replace(/^minecraft:/, '');
      if (name.endsWith('_stairs') && property === 'corner') return false;
      // The game derives the dust's side connections from neighboring blocks.
      if (name === 'minecraft:redstone_wire' && /^redstone_(east|north|south|west)$/.test(property)) return false;
      const connects = name.endsWith('_fence') || name.endsWith('_pane') || name === 'minecraft:iron_bars';
      return !connects || !/^connection_(east|north|south|west)$/.test(property);
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, typeof value === 'boolean' ? Number(value) : value]);
  const result = JSON.stringify([name, states]);
  deploymentStateKeys.set(state, result);
  return result;
}

export function equalDeploymentState(
  a: State | null | undefined,
  b: State | null | undefined,
): boolean {
  return a === b || deploymentStateKey(a) === deploymentStateKey(b);
}

type ModelDiffOptions = {
  /** Equality policy for a pair of states; `undefined` means the cell is absent (VOID). */
  equal: (before: State | undefined, after: State | undefined) => boolean;
  /** Called for every cell explicitly present in `after`, including unchanged cells. */
  visitAfter?: (x: number, y: number, z: number, state: State) => void;
  /** Called for every cell explicitly present in `before`, including unchanged cells. */
  visitBefore?: (x: number, y: number, z: number, state: State) => void;
  /** Called for each cell that differs under `equal`. */
  onDifference: (
    x: number,
    y: number,
    z: number,
    before: State | undefined,
    after: State | undefined,
  ) => void;
};

/**
 * Walk the explicit cells of two models and report differences under the
 * caller's equality policy. Writing, releasing, clearing and conflict policies
 * stay with each caller: deployment/diff only computes which cells differ.
 */
export function forEachModelDifference(
  before: Structure | undefined,
  after: Structure,
  options: ModelDiffOptions,
) {
  const { equal, visitAfter, visitBefore, onDifference } = options;
  after.forEach((x, y, z, id) => {
    const afterState = after.palette[id]!;
    visitAfter?.(x, y, z, afterState);
    const beforeState = before?.get(x, y, z) ?? undefined;
    if (!equal(beforeState, afterState)) onDifference(x, y, z, beforeState, afterState);
  });
  before?.forEach((x, y, z, id) => {
    const beforeState = before.palette[id]!;
    visitBefore?.(x, y, z, beforeState);
    if (after.getId(x, y, z) !== 0) return;
    if (!equal(beforeState, undefined)) onDifference(x, y, z, beforeState, undefined);
  });
}
