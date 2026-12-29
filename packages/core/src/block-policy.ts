/** Configurable block-write policy shared by CLI, Addon and instance writes. */

export type BlockPolicyState = Readonly<{
  name: string;
  states: Readonly<Record<string, string | number | boolean>>;
}>;

export type BlockStateRestriction = Readonly<{
  /** When present, a state value must be one of these. */
  allow?: Readonly<Record<string, readonly (string | number | boolean)[]>>;
  /** State values that are always rejected. */
  deny?: Readonly<Record<string, readonly (string | number | boolean)[]>>;
}>;

export type BlockPolicyConfig = Readonly<{
  preset?: 'default' | 'legacy';
  /** Explicitly allowed block names; overrides default category classification. */
  allow?: readonly string[];
  /** Explicitly denied block names; always wins. */
  deny?: readonly string[];
  /** When set, only these names are allowed (legacy-compatible narrowing). */
  allowOnly?: readonly string[];
  /** Optional per-block state restrictions. */
  states?: Readonly<Record<string, BlockStateRestriction>>;
}>;

export type BlockPolicyDecision =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: string }>;

export interface BlockPolicy {
  readonly config: BlockPolicyConfig;
  check(name: string, states?: Readonly<Record<string, string | number | boolean>>): BlockPolicyDecision;
  checkName(name: string): BlockPolicyDecision;
}

export const LEGACY_BLOCK_WHITELIST = Object.freeze([
  'minecraft:stone',
  'minecraft:stone_bricks',
  'minecraft:air',
  'minecraft:dirt',
  'minecraft:cobblestone',
  'minecraft:oak_planks',
  'minecraft:glass',
  'minecraft:oak_log',
] as const);

const NAME_PATTERN = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

const DEFAULT_DENY_NAMES = new Set([
  // fluids
  'minecraft:water',
  'minecraft:flowing_water',
  'minecraft:lava',
  'minecraft:flowing_lava',
  'minecraft:bubble_column',
  'minecraft:powder_snow',
  // gravity / falling
  'minecraft:sand',
  'minecraft:red_sand',
  'minecraft:gravel',
  'minecraft:concrete_powder',
  'minecraft:dragon_egg',
  'minecraft:anvil',
  'minecraft:chipped_anvil',
  'minecraft:damaged_anvil',
  'minecraft:suspicious_sand',
  'minecraft:suspicious_gravel',
  'minecraft:pointed_dripstone',
  'minecraft:scaffolding',
  // dangerous / special / interactive dynamic blocks
  'minecraft:tnt',
  'minecraft:fire',
  'minecraft:soul_fire',
  'minecraft:command_block',
  'minecraft:repeating_command_block',
  'minecraft:chain_command_block',
  'minecraft:structure_block',
  'minecraft:structure_void',
  'minecraft:jigsaw',
  'minecraft:barrier',
  'minecraft:light_block',
  'minecraft:end_portal',
  'minecraft:end_portal_frame',
  'minecraft:end_gateway',
  'minecraft:nether_portal',
  'minecraft:portal',
  'minecraft:respawn_anchor',
  'minecraft:bed',
  'minecraft:bedrock',
  'minecraft:moving_block',
  'minecraft:invisible_bedrock',
  // block entities / containers not supported by surrogate writes
  'minecraft:chest',
  'minecraft:trapped_chest',
  'minecraft:ender_chest',
  'minecraft:barrel',
  'minecraft:furnace',
  'minecraft:lit_furnace',
  'minecraft:blast_furnace',
  'minecraft:lit_blast_furnace',
  'minecraft:smoker',
  'minecraft:lit_smoker',
  'minecraft:hopper',
  'minecraft:dropper',
  'minecraft:dispenser',
  'minecraft:brewing_stand',
  'minecraft:enchanting_table',
  'minecraft:beacon',
  'minecraft:jukebox',
  'minecraft:flower_pot',
  'minecraft:campfire',
  'minecraft:soul_campfire',
  'minecraft:beehive',
  'minecraft:bee_nest',
  'minecraft:decorated_pot',
  'minecraft:chiseled_bookshelf',
  'minecraft:lectern',
  'minecraft:cauldron',
  'minecraft:spawner',
  'minecraft:trial_spawner',
  'minecraft:vault',
  'minecraft:sign',
  'minecraft:hanging_sign',
  'minecraft:banner',
  'minecraft:skull',
  'minecraft:player_head',
]);

const DENY_PATTERNS: readonly RegExp[] = [
  /^minecraft:.*_chest$/,
  /^minecraft:.*_shulker_box$/,
  /^minecraft:.*_sign$/,
  /^minecraft:.*_banner$/,
  /^minecraft:.*_bed$/,
  /^minecraft:.*_head$/,
  /^minecraft:.*_skull$/,
  /^(?!minecraft:).+$/, // custom namespaces must be explicitly allowed
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertNameList(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Block policy ${label} must be an array of block names`);
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !NAME_PATTERN.test(entry))
      throw new Error(`Block policy ${label} contains an invalid block name: ${String(entry)}`);
    result.push(entry);
  }
  return Object.freeze(result);
}

function assertStateValue(value: unknown, label: string): string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) return value;
  throw new Error(`Block policy ${label} must contain string, boolean or integer state values`);
}

function assertStateMap(
  value: unknown,
  label: string,
): Readonly<Record<string, readonly (string | number | boolean)[]>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error(`Block policy ${label} must be an object`);
  const result: Record<string, readonly (string | number | boolean)[]> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error(`Block policy ${label} has an invalid state name: ${key}`);
    if (!Array.isArray(raw)) throw new Error(`Block policy ${label}.${key} must be an array`);
    result[key] = Object.freeze(raw.map((entry) => assertStateValue(entry, `${label}.${key}`)));
  }
  return Object.freeze(result);
}

/** Parse and validate a deployment block policy. Throws on malformed input. */
export function normalizeBlockPolicy(input: unknown): BlockPolicyConfig {
  if (input === undefined) return Object.freeze({ preset: 'default' });
  if (!isPlainObject(input)) throw new Error('Block policy must be an object');
  const allowedKeys = new Set(['preset', 'allow', 'deny', 'allowOnly', 'states']);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) throw new Error(`Unknown block policy field: ${key}`);
  }
  const preset = input.preset === undefined ? 'default' : input.preset;
  if (preset !== 'default' && preset !== 'legacy') throw new Error('Block policy preset must be "default" or "legacy"');
  const allow = assertNameList(input.allow, 'allow');
  const deny = assertNameList(input.deny, 'deny');
  const allowOnly = assertNameList(input.allowOnly, 'allowOnly');
  let states: Readonly<Record<string, BlockStateRestriction>> | undefined;
  if (input.states !== undefined) {
    if (!isPlainObject(input.states)) throw new Error('Block policy states must be an object');
    const parsed: Record<string, BlockStateRestriction> = {};
    for (const [name, restriction] of Object.entries(input.states)) {
      if (!NAME_PATTERN.test(name)) throw new Error(`Block policy states has an invalid block name: ${name}`);
      if (!isPlainObject(restriction)) throw new Error(`Block policy states.${name} must be an object`);
      for (const key of Object.keys(restriction)) {
        if (key !== 'allow' && key !== 'deny')
          throw new Error(`Unknown block policy state field for ${name}: ${key}`);
      }
      parsed[name] = Object.freeze({
        ...(restriction.allow === undefined
          ? {}
          : { allow: assertStateMap(restriction.allow, `states.${name}.allow`) }),
        ...(restriction.deny === undefined
          ? {}
          : { deny: assertStateMap(restriction.deny, `states.${name}.deny`) }),
      });
    }
    states = Object.freeze(parsed);
  }
  return Object.freeze({
    preset,
    ...(allow === undefined ? {} : { allow }),
    ...(deny === undefined ? {} : { deny }),
    ...(allowOnly === undefined ? {} : { allowOnly }),
    ...(states === undefined ? {} : { states }),
  });
}

/** Compile a validated policy config into a reusable checker. */
export function createBlockPolicy(input: unknown = undefined): BlockPolicy {
  const config = normalizeBlockPolicy(input);
  const allowSet = new Set(config.allow ?? []);
  const denySet = new Set(config.deny ?? []);
  const legacySet = new Set<string>(config.preset === 'legacy' ? LEGACY_BLOCK_WHITELIST : []);
  const allowOnlySet = config.allowOnly ? new Set(config.allowOnly) : undefined;
  const statesConfig = config.states ?? {};

  function checkName(name: string): BlockPolicyDecision {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name))
      return { ok: false, reason: `Invalid block name: ${String(name)}` };
    if (denySet.has(name)) return { ok: false, reason: `Block is denied by policy: ${name}` };
    if (allowOnlySet) {
      return allowOnlySet.has(name)
        ? { ok: true }
        : { ok: false, reason: `Block is outside policy allowOnly list: ${name}` };
    }
    if (legacySet.size > 0 && !legacySet.has(name) && !allowSet.has(name)) {
      return { ok: false, reason: `Block is outside legacy whitelist: ${name}` };
    }
    if (legacySet.size > 0 && legacySet.has(name)) return { ok: true };
    if (allowSet.has(name)) return { ok: true };
    if (DEFAULT_DENY_NAMES.has(name)) return { ok: false, reason: `Block is not a safe stable block: ${name}` };
    for (const pattern of DENY_PATTERNS) {
      if (pattern.test(name)) return { ok: false, reason: `Block is not allowed by default policy: ${name}` };
    }
    return { ok: true };
  }

  function check(
    name: string,
    values: Readonly<Record<string, string | number | boolean>> = {},
  ): BlockPolicyDecision {
    const nameDecision = checkName(name);
    if (!nameDecision.ok) return nameDecision;
    const restriction = statesConfig[name];
    if (!restriction) return { ok: true };
    for (const [key, value] of Object.entries(values)) {
      if (restriction.deny?.[key]?.includes(value))
        return { ok: false, reason: `Block state is denied by policy: ${name}.${key}=${String(value)}` };
    }
    if (restriction.allow) {
      for (const [key, allowedValues] of Object.entries(restriction.allow)) {
        if (!Object.hasOwn(values, key))
          return { ok: false, reason: `Block state is required by policy: ${name}.${key}` };
        if (!allowedValues.includes(values[key]!))
          return {
            ok: false,
            reason: `Block state is not allowed by policy: ${name}.${key}=${String(values[key])}`,
          };
      }
    }
    if (restriction.deny) {
      for (const [key, deniedValues] of Object.entries(restriction.deny)) {
        if (Object.hasOwn(values, key) && deniedValues.includes(values[key]!))
          return { ok: false, reason: `Block state is denied by policy: ${name}.${key}=${String(values[key])}` };
      }
    }
    return { ok: true };
  }

  return Object.freeze({ config, check, checkName });
}

/** True when a state object is syntactically valid for plan/write validation. */
export function isValidBlockStateName(name: unknown): name is string {
  return typeof name === 'string' && NAME_PATTERN.test(name);
}

/** Validate a plan state map; throws with a readable reason. */
export function normalizeBlockState(input: unknown): { name: string; states: Record<string, string | number | boolean> } {
  if (!isPlainObject(input)) throw new Error('Block state must be an object');
  if (!isValidBlockStateName(input.name)) throw new Error(`Invalid block name: ${String(input.name)}`);
  const rawStates = input.states === undefined ? {} : input.states;
  if (!isPlainObject(rawStates)) throw new Error(`Block state ${input.name} states must be an object`);
  const states: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(rawStates)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error(`Invalid block state name: ${input.name}.${key}`);
    if (typeof value === 'string' || typeof value === 'boolean') states[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) states[key] = value;
    else throw new Error(`Block state ${input.name}.${key} must be a string, boolean or integer`);
  }
  return { name: input.name, states };
}
