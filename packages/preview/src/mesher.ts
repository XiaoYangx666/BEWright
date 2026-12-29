import { Structure, CHUNK, contains, type Box, type State, type Vec3 } from '@bewright/core';
import { colorProfile, materialDefinition, PLACEHOLDER_COLOR } from '@bewright/blocks/materials';
import { visualGeometry, fullCube, kind, validateVisual } from '@bewright/blocks/shapes';
import { lightEmission } from './light.js';
import type { TexturedMesh } from './bedrock-textures.js';
export type LightSampler = {
  at(x: number, y: number, z: number): number;
  skyAt(x: number, y: number, z: number): number;
};
export type MeshDiagnostic = import('@bewright/core/geometry-diagnostic').GeometryDiagnostic;
export type MeshData = {
  diagnostics: MeshDiagnostic[];
  positions: Float32Array;
  colors: Float32Array;
  lights: Float32Array;
  skies: Float32Array;
  translucentPositions: Float32Array;
  translucentColors: Float32Array;
  translucentLights: Float32Array;
  translucentSkies: Float32Array;
  translucentAlphas: Float32Array;
  quads: number;
  translucentQuads: number;
  chunks: number;
};

/** CPU-only, axis-aligned faces. Each record is two opposite corners, signed
 * (axis + 1), linear RGB, block light, sky light and opacity. No GPU expansion. */
export type QuadMesh = { faces: Float32Array };
export const QUAD_STRIDE = 13;

// One reusable scratch set per JS isolate. Check it out before invoking
// callbacks so nested mesh calls cannot overwrite a partially merged plane.
function meshScratch() {
  return {
    layerMasks: new Uint16Array(6 * CHUNK ** 3),
    layerLevels: new Uint8Array(6 * CHUNK ** 3),
    layerCounts: new Uint16Array(6 * CHUNK),
    special: new Uint16Array(CHUNK ** 3),
  };
}
let spareScratch: ReturnType<typeof meshScratch> | undefined;

/** Triangle order per face direction, as indices into the (a, b) unit square. */
const TRIANGLE_POSITIVE: readonly number[] = [0, 1, 2, 0, 2, 3];
const TRIANGLE_NEGATIVE: readonly number[] = [0, 2, 1, 0, 3, 2];

type PaletteMeshProfile = {
  cube: boolean[];
  opacity: number[];
  emission: number[];
  color: number[][];
  geometryKind: string[];
  staticGeometry: (ReturnType<typeof visualGeometry> | null)[];
};
const paletteProfiles = new WeakMap<Structure, { states: (State | null)[]; styles: Map<string, PaletteMeshProfile> }>();

function paletteMeshProfile(world: Structure, overrides: Readonly<Record<string, string>>): PaletteMeshProfile {
  const style = colorProfile(overrides);
  const styleKey = JSON.stringify(Object.entries(style).sort(([a], [b]) => a.localeCompare(b)));
  let cached = paletteProfiles.get(world);
  if (
    !cached ||
    cached.states.length !== world.palette.length ||
    cached.states.some((state, id) => state !== world.palette[id])
  ) {
    cached = { states: [...world.palette], styles: new Map() };
    paletteProfiles.set(world, cached);
  }
  const prior = cached.styles.get(styleKey);
  if (prior) return prior;
  const geometryKind = world.palette.map((s) => (s ? materialDefinition(kind(s))?.geometry : 'void'));
  const profile: PaletteMeshProfile = {
    geometryKind: geometryKind.map((geometry) => geometry ?? 'void'),
    cube: world.palette.map(fullCube),
    opacity: world.palette.map((s) => (s ? (materialDefinition(kind(s))?.opacity ?? 1) : 1)),
    emission: world.palette.map((s) => (s ? lightEmission(s) : 0)),
    color: world.palette.map((s) => {
      if (s) validateVisual(s);
      const hex = s ? (style[kind(s)] ?? materialDefinition(kind(s))?.color) : undefined;
      if (s && !hex) throw new Error(`No preview color: ${s.name}`);
      return [0, 2, 4].map((i) => {
        const srgb = parseInt((hex ?? '#ffffff').slice(1 + i, 3 + i), 16) / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      });
    }),
    staticGeometry: world.palette.map((s, id) =>
      s && geometryKind[id] !== 'stairs' && geometryKind[id] !== 'fence' && geometryKind[id] !== 'pane'
        ? visualGeometry(s, () => null)
        : null,
    ),
  };
  cached.styles.set(styleKey, profile);
  return profile;
}
/** Chunk-local greedy rectangle meshing, with world-neighbor culling across chunk boundaries. */
export function mesh(
  world: Structure,
  region?: Box,
  chunkKey?: string,
  overrides: Readonly<Record<string, string>> = {},
  light?: LightSampler | null,
  textured?: TexturedMesh,
  compact?: QuadWriter,
): MeshData {
  if (compact && textured) throw Error('Compact faces do not carry texture coordinates');
  const {
    cube,
    opacity: opacityCache,
    emission: emissionCache,
    color: colorCache,
    geometryKind,
    staticGeometry,
  } = paletteMeshProfile(world, overrides);
  const diagnostics = new Map<string, MeshDiagnostic>();
  const markerColor = [0, 2, 4].map((i) => {
    const v = parseInt(PLACEHOLDER_COLOR.slice(i + 1, i + 3), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const positions = new FloatWriter(),
    rgb = new FloatWriter(),
    lightLevels = new FloatWriter(),
    skyLevels = new FloatWriter(),
    translucentPositions = new FloatWriter(),
    translucentRgb = new FloatWriter(),
    translucentLightLevels = new FloatWriter(),
    translucentSkyLevels = new FloatWriter(),
    translucentAlpha = new FloatWriter();
  let quads = 0,
    translucentQuads = 0;
  const get = (p: Vec3) => (region && !contains(region, ...p) ? 0 : world.getId(...p));
  const linear = (hex: string) =>
    [0, 2, 4].map((i) => {
      const v = parseInt(hex.slice(i + 1, i + 3), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
  /** Scalar face emitter: every coordinate is by value, so neither pass allocates
   *  a vector per voxel or per face. */
  function face(
    ox: number,
    oy: number,
    oz: number,
    dux: number,
    duy: number,
    duz: number,
    dvx: number,
    dvy: number,
    dvz: number,
    sign: number,
    id: number,
    axis: number,
    diagnostic = false,
    boxColor?: string,
    faceLevel?: number,
    faceSky?: number,
  ) {
    const shade = axis === 1 ? (sign > 0 ? 1 : 0.52) : axis === 0 ? 0.77 : 0.9;
    const color = diagnostic ? markerColor : boxColor ? linear(boxColor) : colorCache[id];
    const opacity = diagnostic ? 1 : opacityCache[id],
      transparent = opacity < 1;
    const positionWriter = transparent ? translucentPositions : positions,
      colorWriter = transparent ? translucentRgb : rgb,
      lightWriter = transparent ? translucentLightLevels : lightLevels,
      skyWriter = transparent ? translucentSkyLevels : skyLevels;
    // Faces sample both channels of the voxel they open into; emitters stay
    // full-bright and diagnostic markers ignore lighting so they remain visible.
    let level = faceLevel,
      sky = faceSky;
    if (level === undefined || sky === undefined) {
      if (!light || diagnostic) {
        level = 1;
        sky = 1;
      } else {
        const back = sign > 0 ? 0 : -1;
        const qx = ox + (axis === 0 ? back : 0),
          qy = oy + (axis === 1 ? back : 0),
          qz = oz + (axis === 2 ? back : 0);
        level ??= Math.max(light.at(qx, qy, qz), emissionCache[id]) / 15;
        sky ??= light.skyAt(qx, qy, qz) / 15;
      }
    }
    quads++;
    if (transparent) translucentQuads++;
    if (compact) {
      compact.triple(ox, oy, oz);
      compact.triple(ox + dux + dvx, oy + duy + dvy, oz + duz + dvz);
      compact.value(sign * (axis + 1));
      compact.triple(color[0] * shade, color[1] * shade, color[2] * shade);
      compact.triple(level, sky, opacity);
      return;
    }
    const order = sign > 0 ? TRIANGLE_POSITIVE : TRIANGLE_NEGATIVE;
    const material = diagnostic ? undefined : textured?.catalog.face(world.palette[id]!, axis, sign, opacity);
    for (let t = 0; t < 6; t++) {
      const j = order[t],
        a = j === 1 || j === 2 ? 1 : 0,
        b = j >= 2 ? 1 : 0;
      const x = ox + dux * a + dvx * b,
        y = oy + duy * a + dvy * b,
        z = oz + duz * a + dvz * b;
      if (material) {
        const uv: [number, number] = axis === 0 ? [-z * sign, y] : axis === 1 ? [x, z * sign] : [x * sign, y];
        textured!.emit(material, [x, y, z], uv, shade, level, sky);
        continue;
      }
      positionWriter.triple(x, y, z);
      colorWriter.triple(color[0] * shade, color[1] * shade, color[2] * shade);
      lightWriter.value(level);
      skyWriter.value(sky);
      if (transparent) translucentAlpha.value(opacity);
    }
  }
  const target = chunkKey === undefined ? undefined : world.chunks.get(chunkKey);
  const chunks: Iterable<readonly [string, { origin: Vec3; cells: Uint16Array }]> =
    chunkKey === undefined ? world.chunks : target ? [[chunkKey, target]] : [];
  // The greedy pass processes exposed rectangles per direction and layer.
  // Exposed voxels are bucketed by direction and layer in one chunk scan, so
  // air cells and empty planes never enter the six-direction mask pass.
  const scratch = spareScratch ?? meshScratch();
  spareScratch = undefined;
  const { layerMasks, layerLevels, layerCounts, special } = scratch;
  let specialCount = 0;
  for (const [, { origin, cells }] of chunks) {
    if (region && origin.some((v, i) => v >= region.max[i] || v + CHUNK <= region.min[i])) continue;
    const ox = origin[0],
      oy = origin[1],
      oz = origin[2];
    const cx = ox / CHUNK,
      cy = oy / CHUNK,
      cz = oz / CHUNK;
    const nxNeg = world.chunks.get(`${cx - 1},${cy},${cz}`)?.cells,
      nxPos = world.chunks.get(`${cx + 1},${cy},${cz}`)?.cells,
      nyNeg = world.chunks.get(`${cx},${cy - 1},${cz}`)?.cells,
      nyPos = world.chunks.get(`${cx},${cy + 1},${cz}`)?.cells,
      nzNeg = world.chunks.get(`${cx},${cy},${cz - 1}`)?.cells,
      nzPos = world.chunks.get(`${cx},${cy},${cz + 1}`)?.cells;
    // Region bounds in chunk-local coordinates. Sentinels keep unclipped
    // axes out of the per-voxel boundary comparisons.
    const rMinX = region ? region.min[0] - ox : -1,
      rMaxX = region ? region.max[0] - ox - 1 : CHUNK,
      rMinY = region ? region.min[1] - oy : -1,
      rMaxY = region ? region.max[1] - oy - 1 : CHUNK,
      rMinZ = region ? region.min[2] - oz : -1,
      rMaxZ = region ? region.max[2] - oz - 1 : CHUNK;
    let exposedFaces = 0;
    const expose = (
      d: number,
      side: number,
      layer: number,
      a: number,
      b: number,
      wx: number,
      wy: number,
      wz: number,
      id: number,
    ) => {
      const layerIndex = (d * 2 + side) * CHUNK + layer;
      const offset = layerIndex * CHUNK * CHUNK + b * CHUNK + a;
      // Faces merge only across equal block and light; the combined
      // signature packs both channels into one comparison byte.
      const blockLevel = light ? Math.max(light.at(wx, wy, wz), emissionCache[id]) : 15;
      const skyLevel = light ? light.skyAt(wx, wy, wz) : 15;
      layerMasks[offset] = id;
      layerLevels[offset] = blockLevel * 16 + skyLevel;
      layerCounts[layerIndex]++;
      exposedFaces++;
    };
    for (let i = 0; i < cells.length; i++) {
      const id = cells[i];
      if (!id) continue;
      const lx = i >> 8,
        ly = (i >> 4) & 15,
        lz = i & 15;
      if (lx < rMinX || lx > rMaxX || ly < rMinY || ly > rMaxY || lz < rMinZ || lz > rMaxZ) continue;
      const x = ox + lx,
        y = oy + ly,
        z = oz + lz;
      if (!cube[id]) {
        if (target) special[specialCount] = i;
        specialCount++;
        continue;
      }
      // -X
      let other = 0;
      if (lx !== rMinX) {
        if (lx > 0) other = cells[i - 256];
        else if (nxNeg) other = nxNeg[3840 + (i & 255)];
      }
      if (!cube[other]) expose(0, 0, lx, ly, lz, x - 1, y, z, id);
      // +X
      other = 0;
      if (lx !== rMaxX) {
        if (lx < 15) other = cells[i + 256];
        else if (nxPos) other = nxPos[i & 255];
      }
      if (!cube[other]) expose(0, 1, lx, ly, lz, x + 1, y, z, id);
      // -Y
      other = 0;
      if (ly !== rMinY) {
        if (ly > 0) other = cells[i - 16];
        else if (nyNeg) other = nyNeg[(lx << 8) + 240 + lz];
      }
      if (!cube[other]) expose(1, 0, ly, lz, lx, x, y - 1, z, id);
      // +Y
      other = 0;
      if (ly !== rMaxY) {
        if (ly < 15) other = cells[i + 16];
        else if (nyPos) other = nyPos[(lx << 8) + lz];
      }
      if (!cube[other]) expose(1, 1, ly, lz, lx, x, y + 1, z, id);
      // -Z
      other = 0;
      if (lz !== rMinZ) {
        if (lz > 0) other = cells[i - 1];
        else if (nzNeg) other = nzNeg[(i & 0xfff0) | 15];
      }
      if (!cube[other]) expose(2, 0, lz, lx, ly, x, y, z - 1, id);
      // +Z
      other = 0;
      if (lz !== rMaxZ) {
        if (lz < 15) other = cells[i + 1];
        else if (nzPos) other = nzPos[i & 0xfff0];
      }
      if (!cube[other]) expose(2, 1, lz, lx, ly, x, y, z + 1, id);
    }
    if (!exposedFaces) continue;
    for (let d = 0; d < 3; d++) {
      const u = (d + 1) % 3,
        v = (d + 2) % 3;
      // Axis unit vectors as scalars keep both passes free of per-voxel arrays.
      const dx = d === 0 ? 1 : 0,
        dy = d === 1 ? 1 : 0,
        dz = d === 2 ? 1 : 0;
      const ux = u === 0 ? 1 : 0,
        uy = u === 1 ? 1 : 0,
        uz = u === 2 ? 1 : 0;
      const vx = v === 0 ? 1 : 0,
        vy = v === 1 ? 1 : 0,
        vz = v === 2 ? 1 : 0;
      for (let side = 0; side < 2; side++) {
        const sign = side === 0 ? -1 : 1;
        const dirBase = (d * 2 + side) * CHUNK;
        for (let layer = 0; layer < CHUNK; layer++) {
          const layerIndex = dirBase + layer;
          if (!layerCounts[layerIndex]) continue;
          const base = layerIndex * CHUNK * CHUNK;
          layerCounts[layerIndex] = 0;
          for (let b = 0; b < CHUNK; b++)
            for (let a = 0; a < CHUNK;) {
              const id = layerMasks[base + b * CHUNK + a];
              if (!id) {
                a++;
                continue;
              }
              const combined = layerLevels[base + b * CHUNK + a];
              let w = 1,
                h = 1;
              while (
                a + w < CHUNK &&
                layerMasks[base + b * CHUNK + a + w] === id &&
                layerLevels[base + b * CHUNK + a + w] === combined
              )
                w++;
              outer: while (b + h < CHUNK) {
                for (let i = 0; i < w; i++)
                  if (
                    layerMasks[base + (b + h) * CHUNK + a + i] !== id ||
                    layerLevels[base + (b + h) * CHUNK + a + i] !== combined
                  )
                    break outer;
                h++;
              }
              const lift = layer + (sign > 0 ? 1 : 0);
              face(
                ox + dx * lift + ux * a + vx * b,
                oy + dy * lift + uy * a + vy * b,
                oz + dz * lift + uz * a + vz * b,
                ux * w,
                uy * w,
                uz * w,
                vx * h,
                vy * h,
                vz * h,
                sign,
                id,
                d,
                false,
                undefined,
                Math.floor(combined / 16) / 15,
                (combined % 16) / 15,
              );
              for (let j = 0; j < h; j++)
                layerMasks.fill(0, base + (b + j) * CHUNK + a, base + (b + j) * CHUNK + a + w);
              a += w;
            }
        }
      }
    }
  }
  const emitSpecial = (x: number, y: number, z: number, id: number) => {
    const s = world.palette[id]!;
    if (cube[id]) return;
    const model = geometryKind[id] === 'custom' ? textured?.catalog.model(s) : undefined;
    if (model) {
      const level = light ? Math.max(light.at(x, y, z), emissionCache[id]) / 15 : 1;
      const sky = light ? light.skyAt(x, y, z) / 15 : 1;
      textured!.emitModel(model, x, y, z, level, sky);
      quads += model.length;
      return;
    }
    const geometry =
      staticGeometry[id] ?? visualGeometry(s, ([dx, dy, dz]) => world.palette[get([x + dx, y + dy, z + dz])]);
    if (geometry.placeholder) {
      const key = id + '|' + geometry.placeholder;
      let item = diagnostics.get(key);
      if (!item) {
        item = {
          code: 'placeholder',
          name: s.name,
          states: s.states,
          reason: geometry.placeholder,
          count: 0,
          samples: [],
        };
        diagnostics.set(key, item);
      }
      item.count++;
      if (item.samples.length < 16) item.samples.push([x, y, z]);
    }
    for (const [boxIndex, box] of geometry.boxes.entries()) {
      const w0 = box[3] - box[0],
        w1 = box[4] - box[1],
        w2 = box[5] - box[2];
      for (let d = 0; d < 3; d++)
        for (const sign of [-1, 1]) {
          // A contiguous water body has a shell, not six transparent faces
          // per voxel. Cull only fully covered boundary faces; different
          // liquid levels keep their exposed step faces. Region clipping
          // intentionally exposes the cut surface for section views.
          if (geometryKind[id] === 'water' && box[sign > 0 ? d + 3 : d] === (sign > 0 ? 1 : 0)) {
            const adjacent: Vec3 = [x, y, z];
            adjacent[d] += sign;
            const otherId = get(adjacent);
            const other = world.palette[otherId];
            if (cube[otherId] && opacityCache[otherId] === 1) continue;
            if (other && geometryKind[otherId] === 'water') {
              const a = (d + 1) % 3,
                b = (d + 2) % 3;
              const covered = (staticGeometry[otherId] ?? visualGeometry(other, () => null)).boxes.some(
                (n) =>
                  n[sign > 0 ? d : d + 3] === (sign > 0 ? 0 : 1) &&
                  n[a] <= box[a] &&
                  n[a + 3] >= box[a + 3] &&
                  n[b] <= box[b] &&
                  n[b + 3] >= box[b + 3],
              );
              if (covered) continue;
            }
          }
          const u = (d + 1) % 3,
            v = (d + 2) % 3,
            shift = sign > 0 ? (d === 0 ? w0 : d === 1 ? w1 : w2) : 0;
          face(
            x + box[0] + (d === 0 ? shift : 0),
            y + box[1] + (d === 1 ? shift : 0),
            z + box[2] + (d === 2 ? shift : 0),
            u === 0 ? w0 : 0,
            u === 1 ? w1 : 0,
            u === 2 ? w2 : 0,
            v === 0 ? w0 : 0,
            v === 1 ? w1 : 0,
            v === 2 ? w2 : 0,
            sign,
            id,
            d,
            !!geometry.placeholder,
            geometry.boxColors?.[boxIndex],
          );
        }
    }
  };
  // Emit special shapes after all greedy faces. For a whole-world request
  // revisit the source rather than storing an unbounded coordinate list.
  if (target) {
    const [x, y, z] = target.origin;
    for (let n = 0; n < specialCount; n++) {
      const i = special[n];
      emitSpecial(x + (i >> 8), y + ((i >> 4) & 15), z + (i & 15), target.cells[i]);
    }
  } else if (specialCount) world.forEach(emitSpecial, region);
  // All nonempty masks and counts have been consumed. On an exception the
  // dirty scratch set is discarded instead of being reused.
  spareScratch = scratch;
  return {
    diagnostics: [...diagnostics.values()],
    positions: positions.finish(),
    colors: rgb.finish(),
    lights: lightLevels.finish(),
    skies: skyLevels.finish(),
    translucentPositions: translucentPositions.finish(),
    translucentColors: translucentRgb.finish(),
    translucentLights: translucentLightLevels.finish(),
    translucentSkies: translucentSkyLevels.finish(),
    translucentAlphas: translucentAlpha.finish(),
    quads,
    translucentQuads,
    chunks: world.chunks.size,
  };
}

/** Bounded geometric growth replaces boxed number[] staging. Exact output owns its buffer. */
const emptyFloats = new Float32Array(0);
class FloatWriter {
  private data = emptyFloats;
  private length = 0;
  triple(x: number, y: number, z: number) {
    this.ensure(3);
    this.data[this.length++] = x;
    this.data[this.length++] = y;
    this.data[this.length++] = z;
  }
  value(x: number) {
    this.ensure(1);
    this.data[this.length++] = x;
  }
  private ensure(count: number) {
    if (this.length + count <= this.data.length) return;
    const next = new Float32Array(Math.max(256, this.data.length * 2, this.length + count));
    next.set(this.data);
    this.data = next;
  }
  finish() {
    return this.data.length === this.length ? this.data : this.data.slice(0, this.length);
  }
}
/** Pass to mesh() instead of requesting expanded attribute buffers. */
export class QuadWriter extends FloatWriter {
  finishMesh(): QuadMesh {
    return { faces: this.finish() };
  }
}
/** Independent caches do not consume a shared dirty set. Region is copied and fixed. */
export class ChunkMeshes {
  readonly meshes = new Map<string, MeshData>();
  private versions = new Map<string, number>();
  private readonly region?: Box;
  private readonly style: Readonly<Record<string, string>>;
  constructor(
    readonly world: Structure,
    region?: Box,
    overrides: Readonly<Record<string, string>> = {},
    private readonly light?: LightSampler | null,
  ) {
    this.style = colorProfile(overrides);
    this.region = region ? { min: [...region.min], max: [...region.max] } : undefined;
  }
  update() {
    const rebuilt: string[] = [];
    for (const [key, { origin }] of this.world.chunks) {
      if (this.region && origin.some((v, i) => v >= this.region!.max[i] || v + CHUNK <= this.region!.min[i])) continue;
      const version = this.world.meshVersions.get(key) ?? 0;
      if (this.versions.get(key) === version) continue;
      this.meshes.set(key, mesh(this.world, this.region, key, this.style, this.light));
      this.versions.set(key, version);
      rebuilt.push(key);
    }
    return rebuilt;
  }
}

/** Aggregate current cache warnings, including unchanged chunks, without unbounded coordinate output. */
export function meshDiagnostics(meshes: Iterable<Pick<MeshData, 'diagnostics'>>): MeshDiagnostic[] {
  const result = new Map<string, MeshDiagnostic>();
  for (const mesh of meshes)
    for (const d of mesh.diagnostics) {
      const key = JSON.stringify([d.name, d.states, d.reason]);
      const old = result.get(key);
      if (old) {
        old.count += d.count;
        old.samples.push(...d.samples.slice(0, Math.max(0, 16 - old.samples.length)));
      } else result.set(key, { ...d, samples: d.samples.slice(0, 16) });
    }
  return [...result.values()];
}
