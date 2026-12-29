import { QUAD_STRIDE } from '@bewright/preview/mesher';
import {
  parsePackedMesh,
  type PackedAlphas,
  type PackedColors,
  type PackedLight,
  type PackedMeshChunk,
  type PackedPositions,
} from '@bewright/preview/mesh-buffers';
import type { TextureBatch } from '@bewright/preview/bedrock-textures';
import { corners, type Camera } from './camera.js';
import type { RasterInput, RasterOptions } from './index.js';
import { decodeTexture, type DecodedTexture, type TextureMaterial } from './texture.js';

class Vertex {
  x = 0;
  y = 0;
  z = 0;
  r = 0;
  g = 0;
  b = 0;
  alpha = 1;
  light = 1;
  sky = 1;
  u = 0;
  v = 0;
  shade = 1;
}

function cut(a: Vertex, b: Vertex, z: number) {
  const t = (z - a.z) / (b.z - a.z);
  const v = new Vertex();
  v.x = a.x + t * (b.x - a.x);
  v.y = a.y + t * (b.y - a.y);
  v.z = z;
  v.r = a.r + t * (b.r - a.r);
  v.g = a.g + t * (b.g - a.g);
  v.b = a.b + t * (b.b - a.b);
  v.alpha = a.alpha + t * (b.alpha - a.alpha);
  v.light = a.light + t * (b.light - a.light);
  v.sky = a.sky + t * (b.sky - a.sky);
  v.u = a.u + t * (b.u - a.u);
  v.v = a.v + t * (b.v - a.v);
  v.shade = a.shade + t * (b.shade - a.shade);
  return v;
}

function clip(poly: Vertex[], plane: number, near: boolean) {
  const result: Vertex[] = [];
  let prev = poly[poly.length - 1];
  for (const v of poly) {
    const inside = near ? v.z >= plane : v.z <= plane;
    if (inside !== (near ? prev.z >= plane : prev.z <= plane)) result.push(cut(prev, v, plane));
    if (inside) result.push(v);
    prev = v;
  }
  return result;
}

function srgb(v: number) {
  return Math.round(255 * Math.min(1, v <= 0.0031308 ? 12.92 * Math.max(0, v) : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
}

function same(a: Vertex, b: Vertex) {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.light === b.light && a.sky === b.sky && a.alpha === b.alpha;
}

// Shared edges belong to exactly one triangle, including the two halves of a glass pane.
function inclusive(a: Vertex, b: Vertex) {
  return b.y < a.y || (b.y === a.y && b.x > a.x);
}

// 3 vertices * (x,y,z,r,g,b,alpha,light,sky) + distance.
const TRANSPARENT_STRIDE = 28;
const TRANSPARENT_BLOCK_SHIFT = 9;
const TRANSPARENT_BLOCK_SIZE = 1 << TRANSPARENT_BLOCK_SHIFT;
const TRANSPARENT_BLOCK_MASK = TRANSPARENT_BLOCK_SIZE - 1;

export function createTriangleRenderer(
  camera: Camera,
  rgb: Uint8Array,
  width: number,
  height: number,
  lighting: RasterOptions['lighting'],
  textures?: readonly TextureBatch[],
) {
  const depth = new Float32Array(width * height).fill(-Infinity);
  const { ambient = 0.18, exposure = 1, curve = 1.45, day = 1 } = lighting ?? {};
  function brightness(light: number, sky: number) {
    return (ambient + (1 - ambient) * Math.pow(Math.max(light, sky * day), curve)) * exposure;
  }
  let triangles = 0,
    drawCalls = 0;
  // Transparent triangles are stored compactly in fixed-size Float32 blocks:
  // three vertices (9 fields each) followed by their sort distance. Sorting an
  // index array keeps the vertex payload untouched and scales with count.
  const transparentBlocks: Float32Array[] = [];
  let transparentCount = 0;
  const hasTextures = !!textures?.length;
  // Mixed scenes keep one insertion sequence across solid-color and textured
  // translucent triangles, while preserving the color-only path when possible.
  const mixed: number[] = [];
  const texturedBlocks: Float32Array[] = [];
  const texturedMaterial: number[] = [];
  const textureMaterials: { material: TextureMaterial; image: DecodedTexture }[] = [];
  let texturedCount = 0;

  function draw(a: Vertex, b: Vertex, c: Vertex, blend: boolean) {
    let area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (!area || (!blend && area > 0)) return;
    if (area < 0) {
      const tmp = b;
      b = c;
      c = tmp;
      area = -area;
    }
    const minX = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x) - 0.5));
    const maxX = Math.min(width - 1, Math.floor(Math.max(a.x, b.x, c.x) - 0.5));
    const minY = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y) - 0.5));
    const maxY = Math.min(height - 1, Math.floor(Math.max(a.y, b.y, c.y) - 0.5));
    if (minX > maxX || minY > maxY) return;
    const dx0 = b.y - c.y,
      dy0 = c.x - b.x,
      dx1 = c.y - a.y,
      dy1 = a.x - c.x,
      dx2 = a.y - b.y,
      dy2 = b.x - a.x;
    let row0 = dx0 * (minX + 0.5 - b.x) + dy0 * (minY + 0.5 - b.y);
    let row1 = dx1 * (minX + 0.5 - c.x) + dy1 * (minY + 0.5 - c.y);
    let row2 = dx2 * (minX + 0.5 - a.x) + dy2 * (minY + 0.5 - a.y);
    const edge0 = inclusive(b, c),
      edge1 = inclusive(c, a),
      edge2 = inclusive(a, b);
    const inv = 1 / area;
    // The voxel mesher emits constant-colour faces. Shade these once per
    // triangle, while retaining full per-fragment lighting for gradients.
    const flat = same(a, b) && same(a, c);
    let r = 0,
      g = 0,
      blue = 0,
      alpha = a.alpha;
    if (flat) {
      const f = brightness(a.light, a.sky);
      r = srgb(a.r * f);
      g = srgb(a.g * f);
      blue = srgb(a.b * f);
    }
    for (let y = minY; y <= maxY; y++) {
      let u = row0,
        v = row1,
        w = row2;
      let index = y * width + minX;
      for (let x = minX; x <= maxX; x++, index++, u += dx0, v += dx1, w += dx2) {
        if (u < 0 || v < 0 || w < 0 || (!u && !edge0) || (!v && !edge1) || (!w && !edge2)) continue;
        const z = Math.fround((u * a.z + v * b.z + w * c.z) * inv);
        if (z < depth[index]) continue;
        if (!flat) {
          let i = u * inv,
            j = v * inv,
            k = w * inv;
          if (camera.perspective) {
            i *= a.z / z;
            j *= b.z / z;
            k *= c.z / z;
          }
          const f = brightness(i * a.light + j * b.light + k * c.light, i * a.sky + j * b.sky + k * c.sky);
          r = srgb((i * a.r + j * b.r + k * c.r) * f);
          g = srgb((i * a.g + j * b.g + k * c.g) * f);
          blue = srgb((i * a.b + j * b.b + k * c.b) * f);
          alpha = i * a.alpha + j * b.alpha + k * c.alpha;
        }
        const p = index * 3;
        if (blend) {
          rgb[p] = Math.round(r * alpha + rgb[p] * (1 - alpha));
          rgb[p + 1] = Math.round(g * alpha + rgb[p + 1] * (1 - alpha));
          rgb[p + 2] = Math.round(blue * alpha + rgb[p + 2] * (1 - alpha));
        } else {
          depth[index] = z;
          rgb[p] = r;
          rgb[p + 1] = g;
          rgb[p + 2] = blue;
        }
      }
      row0 += dy0;
      row1 += dy1;
      row2 += dy2;
    }
  }

  function drawTextured(a: Vertex, b: Vertex, c: Vertex, material: TextureMaterial, image: DecodedTexture) {
    const blend = material.mode === 'blend';
    let area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (!area || (!blend && area > 0)) return;
    if (area < 0) {
      const tmp = b;
      b = c;
      c = tmp;
      area = -area;
    }
    const minX = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x) - 0.5));
    const maxX = Math.min(width - 1, Math.floor(Math.max(a.x, b.x, c.x) - 0.5));
    const minY = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y) - 0.5));
    const maxY = Math.min(height - 1, Math.floor(Math.max(a.y, b.y, c.y) - 0.5));
    if (minX > maxX || minY > maxY) return;
    const dx0 = b.y - c.y,
      dy0 = c.x - b.x,
      dx1 = c.y - a.y,
      dy1 = a.x - c.x,
      dx2 = a.y - b.y,
      dy2 = b.x - a.x;
    let row0 = dx0 * (minX + 0.5 - b.x) + dy0 * (minY + 0.5 - b.y);
    let row1 = dx1 * (minX + 0.5 - c.x) + dy1 * (minY + 0.5 - c.y);
    let row2 = dx2 * (minX + 0.5 - a.x) + dy2 * (minY + 0.5 - a.y);
    const edge0 = inclusive(b, c),
      edge1 = inclusive(c, a),
      edge2 = inclusive(a, b);
    const inv = 1 / area;
    const cutoff = material.mode === 'cutout' ? 0.5 : blend ? 0.005 : 0;
    const repeat = material.repeat;
    const texW = image.width,
      texH = image.height,
      pixels = image.rgba;
    for (let y = minY; y <= maxY; y++) {
      let u = row0,
        v = row1,
        w = row2;
      let index = y * width + minX;
      for (let x = minX; x <= maxX; x++, index++, u += dx0, v += dx1, w += dx2) {
        if (u < 0 || v < 0 || w < 0 || (!u && !edge0) || (!v && !edge1) || (!w && !edge2)) continue;
        const z = Math.fround((u * a.z + v * b.z + w * c.z) * inv);
        if (z < depth[index]) continue;
        let i = u * inv,
          j = v * inv,
          k = w * inv;
        if (camera.perspective) {
          i *= a.z / z;
          j *= b.z / z;
          k *= c.z / z;
        }
        let tu = i * a.u + j * b.u + k * c.u;
        let tv = i * a.v + j * b.v + k * c.v;
        if (repeat) {
          tu -= Math.floor(tu);
          tv -= Math.floor(tv);
        } else {
          tu = Math.min(1, Math.max(0, tu));
          tv = Math.min(1, Math.max(0, tv));
        }
        const tx = Math.min(texW - 1, Math.max(0, Math.floor(tu * texW)));
        const ty = Math.min(texH - 1, Math.max(0, Math.floor((1 - tv) * texH)));
        const texel = (ty * texW + tx) * 4;
        const texAlpha = pixels[texel + 3]!;
        if (texAlpha < cutoff) continue;
        const factor =
          brightness(i * a.light + j * b.light + k * c.light, i * a.sky + j * b.sky + k * c.sky) *
          (i * a.shade + j * b.shade + k * c.shade);
        const r = srgb(pixels[texel]! * factor);
        const g = srgb(pixels[texel + 1]! * factor);
        const blue = srgb(pixels[texel + 2]! * factor);
        const p = index * 3;
        if (blend) {
          rgb[p] = Math.round(r * texAlpha + rgb[p]! * (1 - texAlpha));
          rgb[p + 1] = Math.round(g * texAlpha + rgb[p + 1]! * (1 - texAlpha));
          rgb[p + 2] = Math.round(blue * texAlpha + rgb[p + 2]! * (1 - texAlpha));
        } else {
          depth[index] = z;
          rgb[p] = r;
          rgb[p + 1] = g;
          rgb[p + 2] = blue;
        }
      }
      row0 += dy0;
      row1 += dy1;
      row2 += dy2;
    }
  }

  function project(v: Vertex) {
    camera.project(v);
    // Fixed subpixel grid keeps shared edges watertight through incremental stepping.
    v.x = Math.round(v.x * 8192) / 8192;
    v.y = Math.round(v.y * 8192) / 8192;
  }
  function storeVertex(data: Float32Array, offset: number, v: Vertex) {
    data[offset] = v.x;
    data[offset + 1] = v.y;
    data[offset + 2] = v.z;
    data[offset + 3] = v.r;
    data[offset + 4] = v.g;
    data[offset + 5] = v.b;
    data[offset + 6] = v.alpha;
    data[offset + 7] = v.light;
    data[offset + 8] = v.sky;
  }
  function loadVertex(data: Float32Array, offset: number, v: Vertex) {
    v.x = data[offset];
    v.y = data[offset + 1];
    v.z = data[offset + 2];
    v.r = data[offset + 3];
    v.g = data[offset + 4];
    v.b = data[offset + 5];
    v.alpha = data[offset + 6];
    v.light = data[offset + 7];
    v.sky = data[offset + 8];
  }
  function submit(a: Vertex, b: Vertex, c: Vertex, blend: boolean) {
    if (!blend) return draw(a, b, c, false);
    const distance = camera.perspective ? 1 / a.z + 1 / b.z + 1 / c.z : -(a.z + b.z + c.z);
    const index = transparentCount++;
    const blockIndex = index >>> TRANSPARENT_BLOCK_SHIFT;
    let block = transparentBlocks[blockIndex];
    if (!block) {
      block = new Float32Array(TRANSPARENT_BLOCK_SIZE * TRANSPARENT_STRIDE);
      transparentBlocks.push(block);
    }
    const base = (index & TRANSPARENT_BLOCK_MASK) * TRANSPARENT_STRIDE;
    storeVertex(block, base, a);
    storeVertex(block, base + 9, b);
    storeVertex(block, base + 18, c);
    block[base + 27] = distance;
    if (hasTextures) mixed.push(index);
  }
  const a = new Vertex(),
    b = new Vertex(),
    c = new Vertex(),
    d = new Vertex();
  const vertices = [a, b, c, d];
  function transformCorner(x: number, y: number, z: number, k: number) {
    camera.transform(vertices[k], x, y, z);
  }
  function submitClipped(a: Vertex, b: Vertex, c: Vertex, blend: boolean) {
    const min = Math.min(a.z, b.z, c.z),
      max = Math.max(a.z, b.z, c.z);
    if (max < camera.near || min > camera.far) return;
    // Corners can be shared by both halves of a face. Project copies only
    // when clipping so the second triangle still sees camera-space coordinates.
    let polygon = [{ ...a }, { ...b }, { ...c }];
    if (min < camera.near) polygon = clip(polygon, camera.near, true);
    if (max > camera.far) polygon = clip(polygon, camera.far, false);
    for (const v of polygon) project(v);
    for (let j = 2; j < polygon.length; j++) submit(polygon[0], polygon[j - 1], polygon[j], blend);
  }
  function quadBatch(f: Float32Array) {
    if (f.length % QUAD_STRIDE) throw Error('Invalid compact face buffer');
    triangles += (2 * f.length) / QUAD_STRIDE;
    let solid = false,
      transparent = false;
    for (let i = 0; i < f.length; i += QUAD_STRIDE) {
      const normal = f[i + 6],
        axis = Math.abs(normal) - 1;
      const blend = f[i + 12] < 1;
      if (blend) transparent = true;
      else {
        solid = true;
        const facing = camera.perspective ? camera.origin[axis] - f[i + axis] : camera.back[axis];
        if (normal * facing <= 0) continue;
      }
      corners(f, i, transformCorner);
      const min = Math.min(a.z, b.z, c.z, d.z),
        max = Math.max(a.z, b.z, c.z, d.z);
      if (max < camera.near || min > camera.far) continue;
      for (let k = 0; k < 4; k++) {
        const v = vertices[k];
        v.r = f[i + 7];
        v.g = f[i + 8];
        v.b = f[i + 9];
        v.light = f[i + 10];
        v.sky = f[i + 11];
        v.alpha = f[i + 12];
      }
      const clipped = min < camera.near || max > camera.far;
      if (!clipped) {
        project(a);
        project(b);
        project(c);
        project(d);
      }
      const emit = clipped ? submitClipped : submit;
      if (normal > 0) {
        emit(a, b, c, blend);
        emit(a, c, d, blend);
      } else {
        emit(a, c, b, blend);
        emit(a, d, c, blend);
      }
    }
    drawCalls += Number(solid) + Number(transparent);
  }
  function batch(
    positions: Float32Array,
    colors: Float32Array,
    lights: Float32Array,
    skies: Float32Array,
    alphas?: Float32Array,
  ) {
    const n = positions.length / 3;
    if (!n) return;
    if (
      n % 3 ||
      colors.length !== positions.length ||
      lights.length !== n ||
      skies.length !== n ||
      (alphas && alphas.length !== n)
    )
      throw Error('Invalid raster mesh attribute lengths');
    triangles += n / 3;
    drawCalls++;
    const blend = !!alphas;
    function read(v: Vertex, i: number) {
      const p = i * 3;
      camera.transform(v, positions[p], positions[p + 1], positions[p + 2]);
      v.r = colors[p];
      v.g = colors[p + 1];
      v.b = colors[p + 2];
      v.light = lights[i];
      v.sky = skies[i];
      v.alpha = alphas?.[i] ?? 1;
    }
    for (let i = 0; i < n; i += 3) {
      read(a, i);
      read(b, i + 1);
      read(c, i + 2);
      if (camera.perspective) {
        const min = Math.min(a.z, b.z, c.z),
          max = Math.max(a.z, b.z, c.z);
        if (max < camera.near || min > camera.far) continue;
        if (min < camera.near || max > camera.far) {
          submitClipped(a, b, c, blend);
          continue;
        }
      }
      project(a);
      project(b);
      project(c);
      submit(a, b, c, blend);
    }
  }
  function packedBatch(packed: PackedMeshChunk) {
    function runPass(
      positions: PackedPositions,
      colors: PackedColors,
      light: PackedLight,
      count: number,
      alphas?: PackedAlphas,
    ) {
      if (!count) return;
      if (count % 3) throw Error('Invalid raster mesh attribute lengths');
      triangles += count / 3;
      drawCalls++;
      const blend = !!alphas;
      let readPosition: (v: Vertex, i: number) => void;
      if (positions.kind === 'raw') {
        const p = positions.values;
        readPosition = (v, i) => {
          const k = i * 3;
          camera.transform(v, p[k], p[k + 1], p[k + 2]);
        };
      } else {
        const local = positions.values,
          scale = positions.scale;
        const ox = positions.origin[0]!,
          oy = positions.origin[1]!,
          oz = positions.origin[2]!;
        readPosition = (v, i) => {
          const k = i * 3;
          camera.transform(
            v,
            Math.fround(ox + local[k] / scale),
            Math.fround(oy + local[k + 1] / scale),
            Math.fround(oz + local[k + 2] / scale),
          );
        };
      }
      let readColor: (v: Vertex, i: number) => void;
      if (colors.kind === 'raw') {
        const c = colors.values;
        readColor = (v, i) => {
          const k = i * 3;
          v.r = c[k];
          v.g = c[k + 1];
          v.b = c[k + 2];
        };
      } else {
        const table = colors.table,
          index = colors.indices;
        readColor = (v, i) => {
          const k = index[i] * 3;
          v.r = table[k];
          v.g = table[k + 1];
          v.b = table[k + 2];
        };
      }
      let readLight: (v: Vertex, i: number) => void;
      if (light.kind === 'raw') {
        const levels = light.levels,
          skies = light.skies;
        readLight = (v, i) => {
          v.light = levels[i];
          v.sky = skies[i];
        };
      } else {
        const values = light.values;
        readLight = (v, i) => {
          const value = values[i];
          v.light = Math.fround((value >> 4) / 15);
          v.sky = Math.fround((value & 15) / 15);
        };
      }
      let readAlpha: ((v: Vertex, i: number) => void) | undefined;
      if (alphas?.kind === 'raw') {
        const values = alphas.values;
        readAlpha = (v, i) => (v.alpha = values[i]);
      } else if (alphas) {
        const table = alphas.table,
          index = alphas.indices;
        readAlpha = (v, i) => (v.alpha = table[index[i]]);
      }
      function read(v: Vertex, i: number) {
        readPosition(v, i);
        readColor(v, i);
        readLight(v, i);
        if (readAlpha) readAlpha(v, i);
        else v.alpha = 1;
      }
      for (let i = 0; i < count; i += 3) {
        read(a, i);
        read(b, i + 1);
        read(c, i + 2);
        if (camera.perspective) {
          const min = Math.min(a.z, b.z, c.z),
            max = Math.max(a.z, b.z, c.z);
          if (max < camera.near || min > camera.far) continue;
          if (min < camera.near || max > camera.far) {
            submitClipped(a, b, c, blend);
            continue;
          }
        }
        project(a);
        project(b);
        project(c);
        submit(a, b, c, blend);
      }
    }
    runPass(packed.opaquePositions, packed.opaqueColors, packed.opaqueLight, packed.opaqueVerts);
    runPass(
      packed.translucentPositions,
      packed.translucentColors,
      packed.translucentLight,
      packed.translucentVerts,
      packed.translucentAlphas,
    );
  }
  function push(m: RasterInput) {
    if ('faces' in m) {
      quadBatch(m.faces);
      return;
    }
    batch(m.positions, m.colors, m.lights, m.skies);
    batch(m.translucentPositions, m.translucentColors, m.translucentLights, m.translucentSkies, m.translucentAlphas);
  }
  function pushPacked(buffer: Buffer | Uint8Array, origin: readonly number[]) {
    packedBatch(parsePackedMesh(buffer, origin));
  }
  const TEXTURE_STRIDE = 25;
  function storeTextureVertex(data: Float32Array, offset: number, v: Vertex) {
    data[offset] = v.x;
    data[offset + 1] = v.y;
    data[offset + 2] = v.z;
    data[offset + 3] = v.u;
    data[offset + 4] = v.v;
    data[offset + 5] = v.light;
    data[offset + 6] = v.sky;
    data[offset + 7] = v.shade;
  }
  function loadTextureVertex(data: Float32Array, offset: number, v: Vertex) {
    v.x = data[offset]!;
    v.y = data[offset + 1]!;
    v.z = data[offset + 2]!;
    v.u = data[offset + 3]!;
    v.v = data[offset + 4]!;
    v.light = data[offset + 5]!;
    v.sky = data[offset + 6]!;
    v.shade = data[offset + 7]!;
    v.alpha = 1;
  }
  function submitTextured(
    a: Vertex,
    b: Vertex,
    c: Vertex,
    material: TextureMaterial,
    image: DecodedTexture,
    materialIndex: number,
    blend: boolean,
  ) {
    if (!blend) return drawTextured(a, b, c, material, image);
    const distance = camera.perspective ? 1 / a.z + 1 / b.z + 1 / c.z : -(a.z + b.z + c.z);
    const index = texturedCount++;
    const blockIndex = index >>> TRANSPARENT_BLOCK_SHIFT;
    let block = texturedBlocks[blockIndex];
    if (!block) {
      block = new Float32Array(TRANSPARENT_BLOCK_SIZE * TEXTURE_STRIDE);
      texturedBlocks.push(block);
    }
    const base = (index & TRANSPARENT_BLOCK_MASK) * TEXTURE_STRIDE;
    storeTextureVertex(block, base, a);
    storeTextureVertex(block, base + 8, b);
    storeTextureVertex(block, base + 16, c);
    block[base + 24] = distance;
    texturedMaterial[index] = materialIndex;
    mixed.push(0x80000000 | index);
  }
  function submitTexturedClipped(
    a: Vertex,
    b: Vertex,
    c: Vertex,
    material: TextureMaterial,
    image: DecodedTexture,
    materialIndex: number,
    blend: boolean,
  ) {
    const min = Math.min(a.z, b.z, c.z),
      max = Math.max(a.z, b.z, c.z);
    if (max < camera.near || min > camera.far) return;
    let polygon = [{ ...a }, { ...b }, { ...c }];
    if (min < camera.near) polygon = clip(polygon, camera.near, true);
    if (max > camera.far) polygon = clip(polygon, camera.far, false);
    for (const v of polygon) project(v);
    for (let j = 2; j < polygon.length; j++)
      submitTextured(polygon[0]!, polygon[j - 1]!, polygon[j]!, material, image, materialIndex, blend);
  }
  function textureBatch(batch: TextureBatch) {
    const count = batch.positions.length / 3;
    if (
      batch.positions.length % 3 ||
      count % 3 ||
      batch.uvs.length !== count * 2 ||
      batch.shades.length !== count ||
      batch.lights.length !== count ||
      batch.skies.length !== count
    )
      throw Error('Invalid raster texture attributes');
    if (!count) return;
    const material = batch.material as TextureMaterial;
    const image = decodeTexture(material);
    const materialIndex = textureMaterials.length;
    textureMaterials.push({ material, image });
    triangles += count / 3;
    drawCalls++;
    const blend = material.mode === 'blend';
    for (let i = 0; i < count; i += 3) {
      for (let corner = 0; corner < 3; corner++) {
        const v = corner === 0 ? a : corner === 1 ? b : c;
        const k = i + corner;
        const p = k * 3;
        camera.transform(v, batch.positions[p]!, batch.positions[p + 1]!, batch.positions[p + 2]!);
        v.u = batch.uvs[k * 2]!;
        v.v = batch.uvs[k * 2 + 1]!;
        v.shade = batch.shades[k]!;
        v.light = batch.lights[k]!;
        v.sky = batch.skies[k]!;
        v.alpha = 1;
      }
      if (camera.perspective) {
        const min = Math.min(a.z, b.z, c.z),
          max = Math.max(a.z, b.z, c.z);
        if (max < camera.near || min > camera.far) continue;
        if (min < camera.near || max > camera.far) {
          submitTexturedClipped(a, b, c, material, image, materialIndex, blend);
          continue;
        }
      }
      project(a);
      project(b);
      project(c);
      submitTextured(a, b, c, material, image, materialIndex, blend);
    }
  }
  function finish() {
    // Sort across chunk boundaries, after every opaque depth has been written.
    if (transparentCount || texturedCount) {
      const distance = (code: number) => {
        if (code >= 0 && code < 0x80000000) {
          const index = code;
          return transparentBlocks[index >>> TRANSPARENT_BLOCK_SHIFT]![
            (index & TRANSPARENT_BLOCK_MASK) * TRANSPARENT_STRIDE + 27
          ]!;
        }
        const index = code & 0x7fffffff;
        return texturedBlocks[index >>> TRANSPARENT_BLOCK_SHIFT]![
          (index & TRANSPARENT_BLOCK_MASK) * TEXTURE_STRIDE + 24
        ]!;
      };
      const total = hasTextures && texturedCount ? mixed.length : transparentCount;
      const order = new Uint32Array(total);
      for (let i = 0; i < total; i++) order[i] = i;
      order.sort((i, j) => {
        if (!hasTextures || !texturedCount) return distance(j) - distance(i) || i - j;
        return distance(mixed[j]!) - distance(mixed[i]!) || i - j;
      });
      for (let n = 0; n < total; n++) {
        const seq = order[n]!;
        const code = hasTextures && texturedCount ? mixed[seq]! : seq;
        if (code >= 0) {
          const block = transparentBlocks[code >>> TRANSPARENT_BLOCK_SHIFT]!;
          const offset = (code & TRANSPARENT_BLOCK_MASK) * TRANSPARENT_STRIDE;
          loadVertex(block, offset, a);
          loadVertex(block, offset + 9, b);
          loadVertex(block, offset + 18, c);
          draw(a, b, c, true);
        } else {
          const index = code & 0x7fffffff;
          const block = texturedBlocks[index >>> TRANSPARENT_BLOCK_SHIFT]!;
          const offset = (index & TRANSPARENT_BLOCK_MASK) * TEXTURE_STRIDE;
          loadTextureVertex(block, offset, a);
          loadTextureVertex(block, offset + 8, b);
          loadTextureVertex(block, offset + 16, c);
          const entry = textureMaterials[texturedMaterial[index]!]!;
          drawTextured(a, b, c, entry.material, entry.image);
        }
      }
      transparentBlocks.length = 0;
      transparentCount = 0;
      texturedBlocks.length = 0;
      texturedCount = 0;
      texturedMaterial.length = 0;
      mixed.length = 0;
    }
    return { triangles, drawCalls };
  }
  for (const batch of textures ?? []) textureBatch(batch);
  return { push, pushPacked, finish };
}

export function renderTriangles(
  meshes: readonly RasterInput[],
  camera: Camera,
  rgb: Uint8Array,
  width: number,
  height: number,
  lighting: RasterOptions['lighting'],
  textures?: readonly TextureBatch[],
) {
  const renderer = createTriangleRenderer(camera, rgb, width, height, lighting, textures);
  for (const m of meshes) renderer.push(m);
  return renderer.finish();
}
