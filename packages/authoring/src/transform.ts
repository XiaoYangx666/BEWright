import type { Vec3 } from '@bewright/core';
import { diagnosticObject, type Diagnostic, type DiagnosticObject } from './diagnostic-core.js';

export {
  IDENTITY_TRANSFORM,
  describeTransform,
  inverseTransform,
  inverseTransformPosition,
  transform,
  transformBox,
  transformOffset,
  transformPosition,
  type BlockTransform,
  type Mirror,
  type Rotation,
} from '@bewright/core';
export {
  directionVector,
  transformAxis,
  transformDirection,
  transformState,
  type DirectionalStateResult,
  type FacingIndex,
} from '@bewright/blocks/transform';

export type UntransformableState = Readonly<{ name: string; keys: readonly string[] }>;

/** Group unsupported state transforms into a placement diagnostic before any writes. */
export function untransformableDiagnostics(
  states: readonly UntransformableState[],
  options: Readonly<{ object?: DiagnosticObject | string; rule?: string }> = {},
): Diagnostic[] {
  const grouped = new Map<string, { name: string; keys: string[]; count: number }>();
  for (const entry of states) {
    const key = `${entry.name}|${[...entry.keys].sort().join(',')}`;
    const old = grouped.get(key);
    if (old) old.count++;
    else grouped.set(key, { name: entry.name, keys: [...entry.keys], count: 1 });
  }
  return [...grouped.values()].map((entry) => ({
    rule: options.rule ?? 'transform.untransformed-state',
    severity: 'error',
    object: diagnosticObject(options.object ?? { kind: 'geometry', id: entry.name }),
    target: { kind: 'region', region: { min: [0, 0, 0] as Vec3, max: [0, 0, 0] as Vec3 } },
    message: `${entry.name} 的 ${entry.keys.join(', ')} 无法随旋转变换（${entry.count} 格），拒绝放置以免朝向静默出错`,
    data: { block: entry.name, keys: entry.keys, count: entry.count },
    source: 'transform',
  }));
}
