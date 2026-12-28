import { assertBox, type Box, type Vec3 } from '@bewright/core';

export type PreviewCameraRequest = {
  eye?: Vec3;
  target?: Vec3;
  direction?: Vec3;
  perspective?: boolean;
  /** Vertical world-space span; omit to fit bounds. */
  span?: number;
  aspect?: number;
  padding?: number;
};

type Vec3Ops = {
  sub: (a: Vec3, b: Vec3) => Vec3;
  dot: (a: Vec3, b: Vec3) => number;
  lengthSq: (v: Vec3) => number;
  normalize: (v: Vec3) => Vec3;
  cross: (a: Vec3, b: Vec3) => Vec3;
  distance: (a: Vec3, b: Vec3) => number;
};

/** Scalar operations mirror Three.js Vector3 arithmetic order for stable preview output. */
const vec: Vec3Ops = {
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  lengthSq: (v) => v[0] * v[0] + v[1] * v[1] + v[2] * v[2],
  normalize: (v) => {
    const scalar = 1 / (Math.sqrt(vec.lengthSq(v)) || 1);
    return [v[0] * scalar, v[1] * scalar, v[2] * scalar];
  },
  cross: (a, b) => {
    const ax = a[0],
      ay = a[1],
      az = a[2],
      bx = b[0],
      by = b[1],
      bz = b[2];
    return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
  },
  distance: (a, b) => {
    const dx = a[0] - b[0],
      dy = a[1] - b[1],
      dz = a[2] - b[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  },
};

/** Orthographic cameras may retreat without changing composition. Perspective eyes remain intentional. */
export function planPreviewCamera(bounds: Box, request: PreviewCameraRequest = {}) {
  assertBox(bounds);
  const aspect = request.aspect ?? 4 / 3,
    padding = request.padding ?? 1.12;
  if (!Number.isFinite(aspect) || aspect <= 0 || !Number.isFinite(padding) || padding < 1)
    throw Error('Invalid camera aspect or padding');
  if (request.span !== undefined && (!Number.isFinite(request.span) || request.span <= 0))
    throw Error('Camera span must be positive');
  for (const v of [request.eye, request.target, request.direction])
    if (v && (v.length !== 3 || v.some((n) => !Number.isFinite(n)))) throw Error('Invalid camera vector');
  const target: Vec3 = [...(request.target ?? (bounds.min.map((v, i) => (v + bounds.max[i]) / 2) as Vec3))] as Vec3;
  const direction = request.eye ? vec.sub(request.eye, target) : ([...(request.direction ?? [1, 0.85, 1])] as Vec3);
  if (vec.lengthSq(direction) === 0) throw Error('Camera eye and direction must differ from target');
  const normalizedDirection = vec.normalize(direction);
  const up: Vec3 = Math.abs(normalizedDirection[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
  const right = vec.normalize(vec.cross(up, normalizedDirection)),
    vertical = vec.cross(normalizedDirection, right);
  let extentX = 0,
    extentY = 0,
    front = -Infinity,
    back = Infinity;
  for (const x of [bounds.min[0], bounds.max[0]])
    for (const y of [bounds.min[1], bounds.max[1]])
      for (const z of [bounds.min[2], bounds.max[2]]) {
        const p = vec.sub([x, y, z], target),
          depth = vec.dot(p, normalizedDirection);
        extentX = Math.max(extentX, Math.abs(vec.dot(p, right)));
        extentY = Math.max(extentY, Math.abs(vec.dot(p, vertical)));
        front = Math.max(front, depth);
        back = Math.min(back, depth);
      }
  const originalDistance = request.eye ? vec.distance(request.eye, target) : 0;
  if (request.perspective && !request.eye) throw Error('Perspective preview requires an explicit eye');
  const distance = request.perspective
    ? originalDistance
    : Math.max(originalDistance, front + Math.max(1, (front - back) * 0.05));
  return {
    eye: [
      target[0] + normalizedDirection[0] * distance,
      target[1] + normalizedDirection[1] * distance,
      target[2] + normalizedDirection[2] * distance,
    ] as Vec3,
    target: [...target] as Vec3,
    up: [...up] as Vec3,
    near: 0.05,
    far: Math.max(10, distance - back + 10),
    span: request.span ?? 2 * Math.max(extentY, extentX / aspect, 0.5) * padding,
    aspect,
    perspective: request.perspective ?? false,
  };
}
