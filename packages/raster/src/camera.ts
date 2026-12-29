import type { Vec3 } from '@bewright/core';
import { planPreviewCamera } from '@bewright/preview/camera';
import { QUAD_STRIDE } from '@bewright/preview/mesher';
import type { RasterInput, RasterOptions } from './index.js';

const directions: Record<string, Vec3> = { iso: [1, 0.85, 1], front: [0, 0, 1], side: [1, 0, 0], top: [0, 1, 0] };

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit(v: Vec3): Vec3 {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
}

export type Point = { x: number; y: number; z: number };

/** The mesher uses cyclic tangent axes: YZ for X faces, ZX for Y, XY for Z. */
export function corners(f: Float32Array, i: number, visit: (x: number, y: number, z: number, k: number) => void) {
  const axis = Math.abs(f[i + 6]) - 1;
  const x = f[i],
    y = f[i + 1],
    z = f[i + 2],
    X = f[i + 3],
    Y = f[i + 4],
    Z = f[i + 5];
  visit(x, y, z, 0);
  visit(axis === 2 ? X : x, axis === 0 ? Y : y, axis === 1 ? Z : z, 1);
  visit(X, Y, Z, 2);
  visit(axis === 1 ? X : x, axis === 2 ? Y : y, axis === 0 ? Z : z, 3);
}

export function createCamera(meshes: readonly RasterInput[], options: RasterOptions, width: number, height: number) {
  const { bounds, eye, view = 'iso' } = options;
  const aspect = width / height;
  const plan = planPreviewCamera(bounds, {
    aspect,
    padding: 1.16,
    eye,
    perspective: !!eye,
    target: eye ? (options.target ?? bounds.min) : undefined,
    direction: options.direction ?? directions[view] ?? directions.iso,
  });
  const origin = plan.eye;
  const back = unit([origin[0] - plan.target[0], origin[1] - plan.target[1], origin[2] - plan.target[2]]);
  const right = unit(cross(plan.up, back));
  const up = cross(back, right);
  function transform(p: Point, x: number, y: number, z: number) {
    x -= origin[0];
    y -= origin[1];
    z -= origin[2];
    p.x = x * right[0] + y * right[1] + z * right[2];
    p.y = x * up[0] + y * up[1] + z * up[2];
    p.z = -(x * back[0] + y * back[1] + z * back[2]);
  }
  let scale = eye ? height / (2 * Math.tan((65 * Math.PI) / 360)) : height / plan.span;
  let ox = width / 2,
    oy = height / 2;
  if (!eye && options.fit === 'geometry') {
    const p = { x: 0, y: 0, z: 0 };
    let left = Infinity,
      rightEdge = -Infinity,
      bottom = Infinity,
      top = -Infinity;
    const include = (x: number, y: number, z: number) => {
      transform(p, x, y, z);
      left = Math.min(left, p.x);
      rightEdge = Math.max(rightEdge, p.x);
      bottom = Math.min(bottom, p.y);
      top = Math.max(top, p.y);
    };
    for (const m of meshes) {
      if ('faces' in m) {
        for (let i = 0; i < m.faces.length; i += QUAD_STRIDE) corners(m.faces, i, include);
      } else
        for (const positions of [m.positions, m.translucentPositions]) {
          for (let i = 0; i < positions.length; i += 3) include(positions[i], positions[i + 1], positions[i + 2]);
        }
    }
    for (const batch of options.textures ?? []) {
      const positions = batch.positions;
      for (let i = 0; i + 2 < positions.length; i += 3) include(positions[i]!, positions[i + 1]!, positions[i + 2]!);
    }
    if (left <= rightEdge) {
      scale = height / (Math.max(top - bottom, (rightEdge - left) / aspect, 1) * 1.16);
      ox -= (left + rightEdge) * 0.5 * scale;
      oy += (bottom + top) * 0.5 * scale;
    }
  }
  // Keep forward distance until near/far clipping. Reciprocal depth is affine
  // in screen coordinates and also supplies the perspective interpolation weights.
  function project(p: Point) {
    const factor = eye ? scale / p.z : scale;
    p.x = ox + p.x * factor;
    p.y = oy - p.y * factor;
    p.z = eye ? 1 / p.z : -p.z;
  }
  return {
    transform,
    project,
    back,
    origin,
    near: eye ? 0.1 : -Infinity,
    far: eye ? 100000 : Infinity,
    perspective: !!eye,
  };
}

export type Camera = ReturnType<typeof createCamera>;

/** Diagnostic boxes are drawn on top, without depth testing. */
export function drawMarkers(
  rgb: Uint8Array,
  width: number,
  height: number,
  camera: Camera,
  markers: RasterOptions['markers'],
  ss: number,
) {
  for (const { bounds, color } of markers ?? []) {
    const value = parseInt(color.slice(1), 16);
    const corners = Array.from({ length: 8 }, (_, i) => {
      const coord = (axis: number) => (i & (1 << axis) ? bounds.max[axis] + 0.03 : bounds.min[axis] - 0.03);
      const p = { x: 0, y: 0, z: 0 };
      camera.transform(p, coord(0), coord(1), coord(2));
      return p;
    });
    for (let i = 0; i < 8; i++)
      for (const bit of [1, 2, 4]) {
        if (i & bit) continue;
        let a = { ...corners[i] },
          b = { ...corners[i | bit] };
        if (a.z > b.z) [a, b] = [b, a];
        if (b.z < camera.near || a.z > camera.far) continue;
        const trim = (p: Point, q: Point, z: number) => {
          const t = (z - p.z) / (q.z - p.z);
          p.x += t * (q.x - p.x);
          p.y += t * (q.y - p.y);
          p.z = z;
        };
        if (a.z < camera.near) trim(a, b, camera.near);
        if (b.z > camera.far) trim(b, a, camera.far);
        camera.project(a);
        camera.project(b);
        a.x /= ss;
        a.y /= ss;
        b.x /= ss;
        b.y /= ss;
        const dx = b.x - a.x,
          dy = b.y - a.y;
        // Restrict the DDA to the viewport, even for edges crossing the eye plane.
        let start = 0,
          end = 1;
        for (const [p, d, limit] of [
          [a.x, dx, width],
          [a.y, dy, height],
        ]) {
          if (!d) continue;
          start = Math.max(start, ((d > 0 ? 0 : limit) - p) / d);
          end = Math.min(end, ((d > 0 ? limit : 0) - p) / d);
        }
        if (start > end) continue;
        const steps = Math.max(1, Math.ceil((end - start) * Math.max(Math.abs(dx), Math.abs(dy))));
        for (let k = 0; k <= steps; k++) {
          const t = start + ((end - start) * k) / steps;
          const x = Math.floor(a.x + dx * t),
            y = Math.floor(a.y + dy * t);
          if (x < 0 || x >= width || y < 0 || y >= height) continue;
          const index = (y * width + x) * 3;
          rgb[index] = value >> 16;
          rgb[index + 1] = value >> 8;
          rgb[index + 2] = value;
        }
      }
  }
}
