import { contains, type Box, type Structure, type Vec3 } from '../core/structure.js';
import { materialDefinition } from '../blocks/materials.js';
import { coordinateDiagnostic, fromMessage, type Diagnostic } from './diagnostic-core.js';
import { collisionBoxes } from './traversal.js';
import type { BlockKit } from './kit.js';
import type { RoofPlan } from './roof-surface.js';

/**
 * 结构诊断：生成后调用，只报告、不抛错、不放置。
 * 悬空与支撑判定均基于最终模型与碰撞盒表。
 */

/**
 * 屋面格中“正下方为空且同层四个面邻全为空”的悬空瓦。
 * 薄壳屋面横向相连不会误报；同层的烟囱、山墙等已有方块也算支撑。
 */
export function floatingRoofTiles(kit: BlockKit, plan: RoofPlan): Vec3[] {
  const floating: Vec3[] = [];
  for (const cell of plan.cells) {
    const [x, y, z] = cell.position;
    if (!kit.empty(x, y - 1, z)) continue;
    if (
      [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ].every(([dx, dz]) => kit.empty(x + dx, y, z + dz))
    )
      floating.push([x, y, z]);
  }
  return floating;
}

export type StandardIssueOptions = Readonly<{
  minOccupied?: number;
  maxIssues?: number;
  label?: string;
  previewPlaceholderBlocks?: readonly string[];
}>;

/** Check whether a lantern has solid collision contact on its attachment face (explicit AIR is never support). */
function lanternSupportStatus(
  world: Structure,
  x: number,
  y: number,
  z: number,
  hanging: boolean,
): 'ok' | 'missing' | 'unknown' {
  const support = world.get(x, y + (hanging ? 1 : -1), z);
  if (!support || support.name === 'minecraft:air') return 'missing';
  const collision = collisionBoxes(support);
  if (collision.kind === 'unknown') return 'unknown';
  if (collision.boxes.length === 0) return 'missing';
  const touchesFace = hanging
    ? collision.boxes.some((box) => box[1] <= 0.01)
    : collision.boxes.some((box) => box[4] >= 0.99);
  return touchesFace ? 'ok' : 'missing';
}

/**
 * 标准模型诊断，返回统一诊断对象。
 *
 * 覆盖：方块落在声明边界内、可见几何已确认（无洋红占位）、每盏灯笼有真实碰撞支撑，
 * 以及可选的体量下限。占用为 0 时单独报 unknown——"没有方块"不等于"检查通过"。
 */
export function modelIssues(world: Structure, bounds: Box, options: StandardIssueOptions = {}): Diagnostic[] {
  const issues: Diagnostic[] = [];
  const max = options.maxIssues ?? 20;
  const label = options.label ?? 'model';
  const object = { kind: 'model', id: label };
  let occupied = 0;
  world.forEach((x, y, z, id) => {
    if (issues.length >= max) return;
    const state = world.palette[id]!;
    if (state.name === 'minecraft:air') return;
    occupied++;
    if (!contains(bounds, x, y, z)) {
      issues.push(fromMessage(`方块越界 ${x},${y},${z}`, 'model.out-of-bounds', object, bounds));
      return;
    }
    if (materialDefinition(state.name.replace('minecraft:', ''))?.geometry === 'placeholder') {
      const message = `${state.name} 没有确认的视觉几何`;
      if (!issues.some((issue) => issue.message.includes(message))) {
        const issue = fromMessage(message, 'model.placeholder-geometry', { kind: 'geometry', id: state.name });
        issues.push(options.previewPlaceholderBlocks?.includes(state.name) ? { ...issue, severity: 'warning' } : issue);
      }
    }
    if (state.name === 'minecraft:lantern') {
      const hanging = state.states.hanging === true;
      const status = lanternSupportStatus(world, x, y, z, hanging);
      if (status === 'missing') {
        issues.push(
          coordinateDiagnostic({
            rule: 'model.floating-lantern',
            object,
            position: [x, y, z],
            message: `灯笼 ${x},${y},${z} 没有有效支撑`,
            source: 'standard-issues',
          }),
        );
      } else if (status === 'unknown') {
        issues.push(
          coordinateDiagnostic({
            rule: 'model.lantern-support-unknown',
            severity: 'unknown',
            object,
            position: [x, y, z],
            message: `灯笼 ${x},${y},${z} 支撑方块的碰撞形状未确认`,
            conclusive: false,
            source: 'standard-issues',
          }),
        );
      }
    }
  });
  if (options.minOccupied !== undefined && occupied < options.minOccupied && issues.length < max)
    issues.push(fromMessage(`体量过小（${occupied} 格）`, 'model.under-volume', object));
  if (occupied === 0)
    issues.push({
      rule: 'model.empty',
      severity: 'unknown',
      object,
      target: { kind: 'region', region: bounds },
      message: '模型没有任何方块，诊断无法判断生成是否成功',
      conclusive: false,
      source: 'standard-issues',
    });
  return issues;
}
