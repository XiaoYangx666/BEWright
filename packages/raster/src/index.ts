import type { Box, Vec3 } from '@bewright/core';
import type { unpackMeshData } from '@bewright/preview/mesh-buffers';
import type { QuadMesh } from '@bewright/preview/mesher';
import type { TextureBatch } from '@bewright/preview/bedrock-textures';
import { createCamera, drawMarkers } from './camera.js';
import { drawOverlay } from './overlay.js';
import { createTriangleRenderer } from './triangles.js';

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
  /** Textured block and custom-model triangles, plus their material metadata. */
  textures?: readonly TextureBatch[];
  title?: string;
  legend?: readonly { name: string; color: string }[];
  diagnostics?: readonly { count: number }[];
}>;

const NAMED_COLORS: Record<string, number> = {
  black: 0x000000,
  white: 0xffffff,
  red: 0xff0000,
  green: 0x008000,
  blue: 0x0000ff,
  yellow: 0xffff00,
  cyan: 0x00ffff,
  aqua: 0x00ffff,
  magenta: 0xff00ff,
  fuchsia: 0xff00ff,
  gray: 0x808080,
  grey: 0x808080,
  silver: 0xc0c0c0,
  maroon: 0x800000,
  olive: 0x808000,
  lime: 0x00ff00,
  teal: 0x008080,
  navy: 0x000080,
  purple: 0x800080,
  orange: 0xffa500,
  transparent: 0xeaf0f4,
};

/** Accept the usual opaque CSS color shorthands used by preview backgrounds. */
export function parseBackground(value: string): number {
  const input = value.trim().toLowerCase();
  if (NAMED_COLORS[input] !== undefined) return NAMED_COLORS[input]!;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input);
  if (hex) {
    const h = hex[1]!;
    return parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
  }
  const fn = /^rgba?\(\s*([^)]+)\)$/.exec(input);
  if (fn) {
    const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3 || parts.length > 4) throw Error(`Invalid background color "${value}"`);
    const channels = parts.slice(0, 3).map((part) => {
      const n = part.endsWith('%') ? (parseFloat(part) / 100) * 255 : parseFloat(part);
      if (!Number.isFinite(n) || n < 0 || n > 255) throw Error(`Invalid background color "${value}"`);
      return Math.round(n);
    });
    return (channels[0]! << 16) | (channels[1]! << 8) | channels[2]!;
  }
  throw Error(`Invalid background color "${value}"`);
}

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

function prepareRasterFrame(options: RasterOptions) {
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
  const color = parseBackground(background);
  const w = width * ss,
    h = height * ss;
  const buffer = new Uint8Array(w * h * 3);
  for (let p = 0; p < buffer.length; p += 3) {
    buffer[p] = color >> 16;
    buffer[p + 1] = color >> 8;
    buffer[p + 2] = color;
  }
  return { width, height, ss, w, h, buffer };
}

function finalizeRasterFrame(
  frame: ReturnType<typeof prepareRasterFrame>,
  camera: ReturnType<typeof createCamera>,
  options: RasterOptions,
  stats: { triangles: number; drawCalls: number },
) {
  const rgb = frame.ss === 1 ? frame.buffer : downsample(frame.buffer, frame.width, frame.height);
  if (options.markers?.length) drawMarkers(rgb, frame.width, frame.height, camera, options.markers, frame.ss);
  drawOverlay(rgb, frame.width, frame.height, options);
  return { rgb, ...stats };
}

/**
 * Streaming raster session: feed one chunk mesh at a time and release it
 * immediately after `push()`. Requires `fit: 'bounds'` (or a perspective `eye`
 * camera) so the camera is known before geometry arrives.
 */
export function createRasterSession(options: RasterOptions) {
  if (!options.eye && options.fit === 'geometry')
    throw Error('Streaming raster session requires fit: "bounds" or a perspective eye camera');
  const frame = prepareRasterFrame(options);
  const camera = createCamera([], options, frame.w, frame.h);
  const renderer = createTriangleRenderer(camera, frame.buffer, frame.w, frame.h, options.lighting, options.textures);
  return {
    push: renderer.push,
    /** Consume a resident packed chunk directly without expanding all its arrays. */
    pushPacked: renderer.pushPacked,
    finish: () => finalizeRasterFrame(frame, camera, options, renderer.finish()),
  };
}

/** Returns packed, top-to-bottom sRGB bytes. No DOM or browser required; non-ASCII labels read a local system font. */
export function rasterize(meshes: readonly RasterInput[], options: RasterOptions) {
  const frame = prepareRasterFrame(options);
  const camera = createCamera(meshes, options, frame.w, frame.h);
  const renderer = createTriangleRenderer(camera, frame.buffer, frame.w, frame.h, options.lighting, options.textures);
  for (const mesh of meshes) renderer.push(mesh);
  return finalizeRasterFrame(frame, camera, options, renderer.finish());
}
