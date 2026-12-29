import type { Box, Vec3 } from '@bewright/core';
import type { unpackMeshData } from '@bewright/preview/mesh-buffers';
import type { QuadMesh } from '@bewright/preview/mesher';
import { createCamera, drawMarkers } from './camera.js';
import { drawOverlay } from './overlay.js';
import { renderTriangles } from './triangles.js';

/** Both raw MeshData and unpacked cached chunks carry these attributes. */
export type RasterMesh = ReturnType<typeof unpackMeshData>;
export type RasterInput = RasterMesh | QuadMesh;
export type RasterOptions = Readonly<{
  width: number;
  height: number;
  bounds: Box;
  background?: string;
  supersample?: 1 | 2;
  view?: string;
  direction?: Vec3;
  fit?: 'geometry' | 'bounds';
  /** Supplying an eye selects a perspective camera with 65° vertical field of view. */
  eye?: Vec3;
  target?: Vec3;
  lighting?: { ambient?: number; exposure?: number; curve?: number; day?: number };
  markers?: readonly { bounds: Box; color: string }[];
  title?: string;
  legend?: readonly { name: string; color: string }[];
  diagnostics?: readonly { count: number }[];
}>;

function downsample(source: Uint8Array, width: number, height: number) {
  const rgb = new Uint8Array(width * height * 3);
  const stride = width * 6;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = 2 * y * stride + x * 6;
      for (let c = 0; c < 3; c++) {
        const i = p + c;
        rgb[(y * width + x) * 3 + c] =
          (source[i] + source[i + 3] + source[i + stride] + source[i + stride + 3] + 2) >> 2;
      }
    }
  return rgb;
}

/** Returns packed, top-to-bottom sRGB bytes. No DOM, filesystem, or browser required. */
export function rasterize(meshes: readonly RasterInput[], options: RasterOptions) {
  const { width, height, supersample: ss = 1, background = '#eaf0f4' } = options;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    (ss !== 1 && ss !== 2) ||
    width * height * ss * ss > 4096 * 4096 * 2
  )
    throw Error('Invalid raster size (maximum 32 Mi samples including SSAA)');
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(background)) throw Error('Expected #RGB or #RRGGBB background');
  const color = parseInt(background.length === 4 ? background.slice(1).replace(/./g, '$&$&') : background.slice(1), 16);
  const w = width * ss,
    h = height * ss;
  const camera = createCamera(meshes, options, w, h);
  const buffer = new Uint8Array(w * h * 3);
  for (let p = 0; p < buffer.length; p += 3) {
    buffer[p] = color >> 16;
    buffer[p + 1] = color >> 8;
    buffer[p + 2] = color;
  }
  const stats = renderTriangles(meshes, camera, buffer, w, h, options.lighting);
  const rgb = ss === 1 ? buffer : downsample(buffer, width, height);
  if (options.markers?.length) drawMarkers(rgb, width, height, camera, options.markers, ss);
  drawOverlay(rgb, width, height, options);
  return { rgb, ...stats };
}
