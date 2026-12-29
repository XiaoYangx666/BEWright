import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { State, Vec3 } from '@bewright/core';
import { PackFiles, readJsonc } from './pack-files.js';

type Value = State['states'][string];
type Domains = Record<string, readonly Value[]>;
type BlockComponents = Readonly<Record<string, unknown>>;
type BlockFile = {
  'minecraft:block'?: {
    description: {
      identifier: string;
      states?: Record<string, Value[] | { values: { min: number; max: number } }>;
      traits?: Record<string, { enabled_states?: string[] }>;
    };
    components?: BlockComponents;
    permutations?: readonly { condition: string; components: BlockComponents }[];
  };
};
type CustomBlock = {
  source: string;
  fingerprint: string;
  defaults: State['states'];
  domains: Domains;
  components: BlockComponents;
  permutations: readonly { match?: Condition; components: BlockComponents }[];
};
type Condition = (states: State['states']) => Value;
const blocks = new Map<string, CustomBlock>();
const roots = new Set<string>();
const directions = ['north', 'south', 'west', 'east'];
const traitDomains: Domains = {
  'minecraft:cardinal_direction': directions,
  'minecraft:facing_direction': ['down', 'up', ...directions],
  'minecraft:block_face': ['down', 'up', ...directions],
  'minecraft:vertical_half': ['bottom', 'top'],
};

/** Compile the boolean block-state expressions used by pack permutations. */
export function blockCondition(source: string): Condition | undefined {
  const lexer =
    /\s*(?:(?:q|query)\.block_state\(\s*(['"])([a-z0-9_:.-]+)\1\s*\)|('[^']*'|"[^"]*"|-?\d+|true\b|false\b|&&|\|\||==|!=|[()!]))/iy;
  const tokens: { key?: string; value?: string }[] = [];
  for (let at = 0; at < source.length;) {
    if (!source.slice(at).trim()) break;
    lexer.lastIndex = at;
    const token = lexer.exec(source);
    if (!token) return;
    tokens.push(token[2] ? { key: token[2] } : { value: token[3] });
    at = lexer.lastIndex;
  }
  let cursor = 0;
  const accept = (value: string) => tokens[cursor]?.value === value && !!++cursor;
  const primary = (): Condition => {
    if (accept('!')) {
      const inner = primary();
      return (states) => !inner(states);
    }
    if (accept('(')) {
      const inner = expression(0);
      if (!accept(')')) throw new Error('Unclosed block condition');
      return inner;
    }
    const token = tokens[cursor++];
    if (token?.key) return (states) => states[token.key!] ?? false;
    const value = token?.value;
    if (value?.startsWith("'") || value?.startsWith('"')) return () => value.slice(1, -1);
    if (value === 'true' || value === 'false') return () => value === 'true';
    if (value && /^-?\d+$/.test(value)) return () => Number(value);
    throw new Error('Expected a block state or literal');
  };
  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3 };
  function expression(min: number): Condition {
    let lhs = primary();
    for (;;) {
      const op = tokens[cursor]?.value ?? '';
      const level = precedence[op];
      if (!level || level < min) return lhs;
      cursor++;
      const left = lhs;
      const right = expression(level + 1);
      const equal = (states: State['states']) => {
        const a = left(states);
        const b = right(states);
        return a === b || (typeof a === 'boolean' && Number(a) === b) || (typeof b === 'boolean' && Number(b) === a);
      };
      lhs =
        op === '||'
          ? (s) => !!left(s) || !!right(s)
          : op === '&&'
            ? (s) => !!left(s) && !!right(s)
            : op === '=='
              ? equal
              : (s) => !equal(s);
    }
  }
  try {
    const result = expression(0);
    if (cursor === tokens.length) return result;
  } catch {
    return undefined;
  }
}

function stateDomains(description: NonNullable<BlockFile['minecraft:block']>['description']): Domains {
  const result: Domains = Object.create(null);
  for (const [key, spec] of Object.entries(description.states ?? {})) {
    if (Array.isArray(spec)) result[key] = spec;
    else if (
      Number.isInteger(spec?.values?.min) &&
      Number.isInteger(spec.values.max) &&
      spec.values.min <= spec.values.max &&
      spec.values.max - spec.values.min < 256
    ) {
      result[key] = Array.from({ length: spec.values.max - spec.values.min + 1 }, (_, i) => spec.values.min + i);
    }
    const values = result[key];
    if (
      !values?.length ||
      !values.every(
        (value) =>
          typeof value === typeof values[0] &&
          (typeof value === 'string' || typeof value === 'boolean' || Number.isInteger(value)),
      )
    )
      throw new Error(`Invalid state domain ${key} in ${description.identifier}`);
  }
  for (const trait of Object.values(description.traits ?? {})) {
    for (const key of trait.enabled_states ?? []) {
      if (!traitDomains[key]) throw new Error(`Unsupported block trait state ${key} in ${description.identifier}`);
      result[key] = traitDomains[key]!;
    }
  }
  return result;
}

/** Register namespaced block definitions before constructing building states. */
export function loadBedrockBehaviorPack(path: string | URL): void {
  const root = resolve(path instanceof URL ? fileURLToPath(path) : path);
  if (!statSync(root).isDirectory()) throw new Error(`Expected a Bedrock behavior pack directory: ${root}`);
  const files = new PackFiles(root);
  const paths = new Set([...files.archive('blocks').keys()].filter((name) => name.endsWith('.json')));
  try {
    for (const name of readdirSync(resolve(root, 'blocks'), { recursive: true, encoding: 'utf8' })) {
      if (name.endsWith('.json')) paths.add(name.replaceAll('\\', '/'));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const definitions = new Map<string, CustomBlock>();
  for (const path of paths) {
    const raw = files.read(`blocks/${path}`);
    if (!raw) continue;
    const data = readJsonc<BlockFile>(raw)['minecraft:block'];
    if (!data) continue;
    const name = data.description.identifier;
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(name) || name.startsWith('minecraft:'))
      throw new Error(`Expected a custom block identifier in ${path}: ${name}`);
    if (definitions.has(name) || (blocks.has(name) && blocks.get(name)!.source !== root))
      throw new Error(`Duplicate custom block: ${name}`);
    const domains = stateDomains(data.description);
    definitions.set(name, {
      source: root,
      fingerprint: createHash('sha256').update(raw).digest('hex'),
      domains,
      defaults: Object.freeze(Object.fromEntries(Object.entries(domains).map(([key, values]) => [key, values[0]!]))),
      components: data.components ?? {},
      permutations: (data.permutations ?? []).map(({ condition, components }) => ({
        match: blockCondition(condition),
        components,
      })),
    });
  }
  for (const [name, block] of blocks) if (block.source === root) blocks.delete(name);
  for (const entry of definitions) blocks.set(...entry);
  roots.add(root);
}

/** Remove block definitions previously registered from a behavior pack directory. */
export function unloadBedrockBehaviorPack(path: string | URL): void {
  const root = resolve(path instanceof URL ? fileURLToPath(path) : path);
  for (const [name, block] of blocks) if (block.source === root) blocks.delete(name);
  roots.delete(root);
}

export const customBehaviorPacks = () => [...roots];
export const customBlock = (name: string) => blocks.get(name);
export const customBlockFingerprint = (name: string) => blocks.get(name)?.fingerprint;

export function customComponents(state: State, keys: readonly string[]): BlockComponents | undefined {
  const definition = blocks.get(state.name);
  if (!definition) return;
  const result = { ...definition.components };
  for (const { match, components } of definition.permutations) {
    if (!keys.some((key) => Object.hasOwn(components, key))) continue;
    if (!match) return;
    if (match(state.states)) Object.assign(result, components);
  }
  return result;
}

type Bounds = [number, number, number, number, number, number];
export function customCollision(state: State): Bounds[] | undefined {
  const components = customComponents(state, ['minecraft:collision_box', 'minecraft:transformation']);
  if (!components || components['minecraft:transformation']) return;
  const box = components['minecraft:collision_box'];
  if (box === false) return [];
  if (box === true || box === undefined) return [[0, 0, 0, 1, 1, 1]];
  if (typeof box !== 'object' || box === null) return;
  const { origin, size } = box as { origin?: Vec3; size?: Vec3 };
  if (origin?.length !== 3 || size?.length !== 3 || ![...origin, ...size].every(Number.isFinite)) return;
  const at = (i: number) => origin[i]! / 16 + (i === 1 ? 0 : 0.5);
  return [[at(0), at(1), at(2), at(0) + size[0] / 16, at(1) + size[1] / 16, at(2) + size[2] / 16]];
}
