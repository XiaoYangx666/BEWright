import { deflateSync } from 'node:zlib';
import { minecraftBlock } from '../../blocks/registry.js';
import { assertBox, block, Structure, type Box, type State, type Vec3 } from '../../core/structure.js';
import { mesh } from '../../mesh/mesher.js';
import { planPreviewCamera } from '../../preview/camera.js';

export type RegionViewOptions = {
  /**
   * World Y used by the interior cut view. Blocks with Y > cutY are removed;
   * blocks at or below cutY remain. Defaults to region.max[1] - 1 (no cut).
   */
  cutY?: number;
  /**
   * World Z plane shown by the elevation section view. Only blocks with
   * z === sectionZ are drawn. Defaults to the middle Z plane of the region.
   */
  sectionZ?: number;
};

export type RegionViewImages = {
  /** Isometric PNG of the full region. */
  iso: Buffer;
  /** Isometric PNG after removing blocks above cutY. */
  cut: Buffer;
  /** Front elevation PNG of the single Z plane at sectionZ. */
  section: Buffer;
};

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 720;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encode a filter-0 8-bit RGB PNG. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  if (rgb.length !== width * height * 3)
    throw new Error(`RGB buffer length ${rgb.length} does not match ${width}x${height}`);
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', new Uint8Array()),
  ]);
}

function normalize(v: Vec3): Vec3 {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function linearToSrgb(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  const encoded = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(encoded * 255)));
}

function filterStructure(
  blocks: Structure,
  region: Box,
  include: (x: number, y: number, z: number) => boolean,
): Structure {
  const result = new Structure(false);
  const remap = new Map<number, number>();
  blocks.forEach((x, y, z, id) => {
    if (!include(x, y, z)) return;
    let targetId = remap.get(id);
    if (targetId === undefined) {
      const state = blocks.palette[id];
      if (!state) throw new Error(`Missing palette state ${id}`);
      targetId = result.intern(state);
      remap.set(id, targetId);
    }
    result.setId(x, y, z, targetId);
  }, region);
  return result;
}

type Triangle = {
  a: [number, number, number];
  b: [number, number, number];
  c: [number, number, number];
  r: number;
  g: number;
  bColor: number;
  alpha: number;
  depth: number;
};

type PreviewNormalization = {
  readonly state: State;
  readonly aliased: boolean;
  readonly hadCorner: boolean;
  readonly cornerValue: string | undefined;
  readonly convertedBoolean: boolean;
};

/** Preview-only compatibility for newer Bedrock saves; never mutates source states. */
function normalizePreviewState(original: State): PreviewNormalization {
  let name = original.name;
  let aliased = false;
  if (name === 'minecraft:iron_chain') {
    name = 'minecraft:chain';
    aliased = true;
  }
  const states = { ...original.states };
  let hadCorner = false;
  let cornerValue: string | undefined;
  if (name.endsWith('_stairs') && Object.hasOwn(states, 'minecraft:corner')) {
    hadCorner = true;
    cornerValue = String(states['minecraft:corner']);
    delete states['minecraft:corner'];
  }
  const defaults = minecraftBlock(name).states;
  let convertedBoolean = false;
  for (const [key, value] of Object.entries(states)) {
    if (typeof defaults[key] === 'boolean' && (value === 0 || value === 1)) {
      states[key] = value === 1;
      convertedBoolean = true;
    }
  }
  return {
    state: block(name, states),
    aliased,
    hadCorner,
    cornerValue,
    convertedBoolean,
  };
}

function buildPreviewWorld(blocks: Structure, region: Box) {
  const world = new Structure(false);
  const normalized = new Map<number, PreviewNormalization & { readonly targetId: number; cells: number }>();
  blocks.forEach((x, y, z, id) => {
    let entry = normalized.get(id);
    if (!entry) {
      const original = blocks.palette[id];
      if (!original) throw new Error(`Missing palette state ${id}`);
      const result = normalizePreviewState(original);
      entry = { ...result, targetId: world.intern(result.state), cells: 0 };
      normalized.set(id, entry);
    }
    world.setId(x, y, z, entry.targetId);
    entry.cells++;
  }, region);

  let aliasCells = 0;
  let cornerCells = 0;
  let booleanCells = 0;
  const cornerValues = new Set<string>();
  for (const entry of normalized.values()) {
    if (entry.aliased) aliasCells += entry.cells;
    if (entry.hadCorner) {
      cornerCells += entry.cells;
      if (entry.cornerValue !== undefined) cornerValues.add(entry.cornerValue);
    }
    if (entry.convertedBoolean) booleanCells += entry.cells;
  }
  const warnings: string[] = [];
  if (cornerCells > 0)
    warnings.push(
      `approximate stair corner rendering (ignored minecraft:corner values ${[...cornerValues].sort().join(', ')}; ${cornerCells} cell(s))`,
    );
  if (aliasCells > 0) warnings.push(`aliased minecraft:iron_chain -> minecraft:chain (${aliasCells} cell(s))`);
  if (booleanCells > 0)
    warnings.push(`normalized numeric byte booleans using registry field types (${booleanCells} cell(s))`);
  return {
    world,
    warning:
      warnings.length > 0
        ? `[region-views] preview-only compatibility: ${warnings.join('; ')}. Original structure and report are unchanged; strict writes still reject these states.`
        : undefined,
  };
}

function renderStructurePng(world: Structure, region: Box, direction: Vec3): Buffer {
  const width = VIEW_WIDTH;
  const height = VIEW_HEIGHT;
  const aspect = width / height;
  const camera = planPreviewCamera(region, {
    direction,
    padding: 1.12,
    aspect,
  });
  const meshData = mesh(world, region);
  const eye = camera.eye;
  const forward = normalize(subtract(camera.target, eye));
  const right = normalize(cross(forward, camera.up));
  const up = normalize(cross(right, forward));
  const span = camera.span;
  const halfW = span * aspect * 0.5;
  const halfH = span * 0.5;

  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(1, height - 1);
    const r = Math.round(243 - 10 * t);
    const g = Math.round(246 - 8 * t);
    const b = Math.round(250 - 4 * t);
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 3;
      pixels[index] = r;
      pixels[index + 1] = g;
      pixels[index + 2] = b;
    }
  }
  const depth = new Float32Array(width * height).fill(Infinity);

  const project = (positions: Float32Array, index: number): [number, number, number] => {
    const p: Vec3 = [positions[index]!, positions[index + 1]!, positions[index + 2]!];
    const rel = subtract(p, eye);
    return [
      width * 0.5 + (dot(rel, right) / halfW) * (width * 0.5),
      height * 0.5 - (dot(rel, up) / halfH) * (height * 0.5),
      dot(rel, forward),
    ];
  };

  const trianglesFrom = (
    positions: Float32Array,
    colors: Float32Array,
    alphas: Float32Array | undefined,
  ): Triangle[] => {
    const result: Triangle[] = [];
    for (let base = 0; base + 8 < positions.length; base += 9) {
      const a = project(positions, base);
      const b = project(positions, base + 3);
      const c = project(positions, base + 6);
      const alpha = alphas ? (alphas[base / 3] ?? 1) : 1;
      result.push({
        a,
        b,
        c,
        r: linearToSrgb(colors[base]!),
        g: linearToSrgb(colors[base + 1]!),
        bColor: linearToSrgb(colors[base + 2]!),
        alpha,
        depth: (a[2] + b[2] + c[2]) / 3,
      });
    }
    return result;
  };

  const rasterize = (triangle: Triangle, blend: boolean) => {
    const { a, b, c } = triangle;
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    if (minX > maxX || minY > maxY) return;
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area) < 1e-9) return;
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const x = px + 0.5;
        const y = py + 0.5;
        const w0 = ((b[0] - x) * (c[1] - y) - (b[1] - y) * (c[0] - x)) / area;
        const w1 = ((c[0] - x) * (a[1] - y) - (c[1] - y) * (a[0] - x)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * a[2] + w1 * b[2] + w2 * c[2];
        const pixel = py * width + px;
        if (z >= depth[pixel]!) continue;
        const out = pixel * 3;
        if (!blend || triangle.alpha >= 0.999) {
          pixels[out] = triangle.r;
          pixels[out + 1] = triangle.g;
          pixels[out + 2] = triangle.bColor;
          depth[pixel] = z;
        } else {
          const alpha = Math.max(0, Math.min(1, triangle.alpha));
          pixels[out] = Math.round(triangle.r * alpha + pixels[out]! * (1 - alpha));
          pixels[out + 1] = Math.round(triangle.g * alpha + pixels[out + 1]! * (1 - alpha));
          pixels[out + 2] = Math.round(triangle.bColor * alpha + pixels[out + 2]! * (1 - alpha));
        }
      }
    }
  };

  for (const triangle of trianglesFrom(meshData.positions, meshData.colors, undefined)) rasterize(triangle, false);
  const translucent = trianglesFrom(
    meshData.translucentPositions,
    meshData.translucentColors,
    meshData.translucentAlphas,
  ).sort((left, right) => right.depth - left.depth);
  for (const triangle of translucent) rasterize(triangle, true);

  return encodePng(width, height, pixels);
}

/**
 * Render three read-only views of an existing world region in world coordinates.
 * The full region is shown isometrically, `cut` hides blocks with Y > cutY, and
 * `section` shows only the Z plane at sectionZ as a straight-on elevation.
 */
export function renderRegionViews(blocks: Structure, region: Box, options: RegionViewOptions = {}): RegionViewImages {
  assertBox(region);
  const cutY = options.cutY ?? region.max[1] - 1;
  if (!Number.isSafeInteger(cutY)) throw new Error(`cutY must be an integer world Y: ${options.cutY}`);
  const sectionZ = options.sectionZ ?? Math.floor((region.min[2] + region.max[2] - 1) / 2);
  if (!Number.isSafeInteger(sectionZ)) throw new Error(`sectionZ must be an integer world Z: ${options.sectionZ}`);
  if (sectionZ < region.min[2] || sectionZ >= region.max[2])
    throw new Error(`sectionZ ${sectionZ} must be inside region Z ${region.min[2]}..${region.max[2] - 1}`);

  const preview = buildPreviewWorld(blocks, region);
  const iso = renderStructurePng(preview.world, region, [1, 0.85, 1]);
  const cutWorld = filterStructure(preview.world, region, (_x, y) => y <= cutY);
  const cut = renderStructurePng(cutWorld, region, [1, 0.85, 1]);
  const sectionWorld = filterStructure(preview.world, region, (_x, _y, z) => z === sectionZ);
  const section = renderStructurePng(sectionWorld, region, [0, 0, 1]);
  if (preview.warning) console.warn(preview.warning);
  return { iso, cut, section };
}
