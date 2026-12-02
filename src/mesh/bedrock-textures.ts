import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { blockCondition, customBlock, customComponents } from '../blocks/bedrock-pack.js';
import { PackFiles, readJsonc } from '../blocks/pack-files.js';
import type { State, Vec3 } from '../core/structure.js';

type Uv = [number, number];
type Face = 'north' | 'south' | 'west' | 'east' | 'up' | 'down';
type Mode = 'opaque' | 'cutout' | 'blend';
type PixelData = { png: string } | { rgba: string; width: number; height: number };
type Texture = { id: string; pixels: PixelData };
type Material = { texture: Texture; mode: Mode; repeat: boolean };
type TerrainTexture = string | { path?: string } | readonly (string | { path?: string })[];
type BlockTextures = string | Partial<Record<Face | 'side' | '*', string>>;
type FaceUv = { uv: Uv; uv_size?: Uv; material_instance?: string };
type Transform = { rotation?: Vec3; rotation_pivot?: Vec3; translation?: Vec3; scale?: Vec3; scale_pivot?: Vec3 };
type Cube = {
  origin: Vec3;
  size: Vec3;
  uv?: Uv | Partial<Record<Face, FaceUv>>;
  pivot?: Vec3;
  rotation?: Vec3;
  inflate?: number;
  mirror?: boolean;
};
type Bone = { name: string; parent?: string; pivot?: Vec3; rotation?: Vec3; cubes?: Cube[]; mirror?: boolean };
type Geometry = {
  description: { identifier: string; texture_width?: number; texture_height?: number };
  bones?: Bone[];
};
type MaterialInstance = string | { texture?: string; render_method?: string };
type ModelQuad = { material: Material; corners: Vec3[]; uvs: Uv[]; shade: number };
export type TextureBatch = {
  material: Material;
  positions: number[];
  uvs: number[];
  shades: number[];
  lights: number[];
  skies: number[];
};
export type TextureSettings = { vanillaData?: string; resourcePacks?: readonly string[] };
export type PreviewModel = Readonly<{
  geometry: string;
  texture: string;
  at: readonly [number, number, number];
  yaw?: number;
  hiddenBones?: readonly string[];
  render?: Mode;
}>;

const axisFaces: readonly (readonly [Face, Face])[] = [
  ['west', 'east'],
  ['down', 'up'],
  ['north', 'south'],
];
const bedrockFaces: Record<Face, readonly number[]> = {
  up: [7, 6, 5, 4],
  down: [0, 1, 2, 3],
  north: [4, 5, 1, 0],
  south: [6, 7, 3, 2],
  east: [7, 4, 0, 3],
  west: [5, 6, 2, 1],
};
const pointOrder: Vec3[] = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 0, 1],
  [0, 0, 1],
  [0, 1, 0],
  [1, 1, 0],
  [1, 1, 1],
  [0, 1, 1],
];
const geometryKeys = ['minecraft:geometry', 'minecraft:material_instances', 'minecraft:transformation'];

function rotate(point: Vec3, pivot: Vec3 = [0, 0, 0], degrees: Vec3 = [0, 0, 0]): Vec3 {
  let [x, y, z] = point.map((value, i) => value - pivot[i]!);
  const [rx, ry, rz] = degrees.map((value) => (value * Math.PI) / 180);
  [y, z] = [y * Math.cos(rx!) - z * Math.sin(rx!), y * Math.sin(rx!) + z * Math.cos(rx!)];
  [x, z] = [x * Math.cos(ry!) + z * Math.sin(ry!), -x * Math.sin(ry!) + z * Math.cos(ry!)];
  [x, y] = [x * Math.cos(rz!) - y * Math.sin(rz!), x * Math.sin(rz!) + y * Math.cos(rz!)];
  return [x + pivot[0], y + pivot[1], z + pivot[2]];
}

function boxUvs([u, v]: Uv, [w, h, d]: Vec3, mirror: boolean): Record<Face, FaceUv> {
  const result: Record<Face, FaceUv> = {
    west: { uv: [u + d + w, v + d], uv_size: [d, h] },
    east: { uv: [u, v + d], uv_size: [d, h] },
    north: { uv: [u + d, v + d], uv_size: [w, h] },
    south: { uv: [u + 2 * d + w, v + d], uv_size: [w, h] },
    up: { uv: [u + d, v], uv_size: [w, d] },
    down: { uv: [u + d + w, v + d], uv_size: [w, -d] },
  };
  if (mirror) {
    [result.east, result.west] = [result.west, result.east];
    for (const face of Object.values(result)) {
      face.uv[0] += face.uv_size![0];
      face.uv_size![0] *= -1;
    }
  }
  return result;
}

function textureAlias(value: TerrainTexture | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first : (first as { path?: string } | undefined)?.path;
}

function decodeTga(data: Buffer): PixelData | undefined {
  if (data.length < 18 || data[1] !== 0 || (data[2] !== 2 && data[2] !== 10)) return;
  const width = data.readUInt16LE(12);
  const height = data.readUInt16LE(14);
  const stride = data[16]! / 8;
  if (!width || !height || width * height > 16_777_216 || (stride !== 3 && stride !== 4)) return;
  const pixels = Buffer.alloc(width * height * 4);
  let input = 18 + data[0]!;
  let written = 0;
  while (written < width * height) {
    if (input >= data.length) return;
    const packet = data[2] === 10 ? data[input++]! : 0;
    const count = (packet & 127) + 1;
    const repeat = (packet & 128) !== 0;
    if (written + count > width * height || input + stride * (repeat ? 1 : count) > data.length) return;
    for (let i = 0; i < count; i++, written++) {
      const x = written % width;
      const y = Math.floor(written / width);
      const column = data[17]! & 16 ? width - x - 1 : x;
      const row = data[17]! & 32 ? height - y - 1 : y;
      const target = (row * width + column) * 4;
      pixels[target] = data[input + 2]!;
      pixels[target + 1] = data[input + 1]!;
      pixels[target + 2] = data[input]!;
      pixels[target + 3] = stride === 4 ? data[input + 3]! : 255;
      if (!repeat) input += stride;
    }
    if (repeat) input += stride;
  }
  return { rgba: pixels.toString('base64'), width, height };
}

export function vanillaPackPaths(data: string): string[] {
  const root = resolve(data, 'resource_packs');
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const versions = names
    .filter((name) => /^vanilla_\d+(?:\.\d+)+$/.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!names.includes('vanilla')) throw new Error(`Bedrock data directory has no vanilla resource pack: ${data}`);
  return [...(names.includes('vanilla_base') ? ['vanilla_base'] : []), 'vanilla', ...versions].map((name) =>
    join(root, name),
  );
}

type ResourcePack = {
  root: string;
  files: PackFiles;
  blocks: Record<string, { textures?: BlockTextures }>;
  terrain: Record<string, { textures?: TerrainTexture }>;
};

/** Read pack layers in the same order as a Bedrock stack, with later packs overriding earlier packs. */
export class BedrockTextures {
  private readonly packs: ResourcePack[];
  private readonly geometry = new Map<string, Geometry>();
  private readonly assets = new Map<string, Texture | undefined>();
  private readonly faces = new WeakMap<State, (Material | undefined)[]>();
  private readonly models = new WeakMap<State, ModelQuad[] | null>();

  constructor(settings: TextureSettings) {
    const vanilla = settings.vanillaData ? vanillaPackPaths(settings.vanillaData) : [];
    const addons = (settings.resourcePacks ?? []).map((path) => resolve(path));
    this.packs = [...vanilla, ...addons]
      .map((root) => {
        const files = new PackFiles(root);
        const blocks = files.read('blocks.json');
        const terrain = files.read('textures/terrain_texture.json');
        return {
          root,
          files,
          blocks: blocks ? readJsonc<ResourcePack['blocks']>(blocks) : {},
          terrain: terrain ? (readJsonc<{ texture_data?: ResourcePack['terrain'] }>(terrain).texture_data ?? {}) : {},
        };
      })
      .reverse();
    for (const pack of this.packs.filter(({ root }) => addons.includes(root)).reverse()) {
      this.loadModels(pack, 'models');
    }
  }

  private loadModels(pack: ResourcePack, directory: string) {
    const archived = pack.files.archive(directory);
    const names = new Set([...archived.keys()].filter((name) => name.endsWith('.json')));
    try {
      const entries = readdirSync(join(pack.root, directory), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) this.loadModels(pack, `${directory}/${entry.name}`);
        else if (entry.name.endsWith('.json')) names.add(entry.name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const name of names) {
      const data = pack.files.read(`${directory}/${name}`);
      if (!data) continue;
      const models = readJsonc<{ 'minecraft:geometry'?: Geometry[] }>(data)['minecraft:geometry'];
      for (const model of models ?? []) this.geometry.set(model.description.identifier, model);
    }
  }

  private asset(path: string): Texture | undefined {
    if (this.assets.has(path)) return this.assets.get(path);
    let result: Texture | undefined;
    for (const { files } of this.packs) {
      const png = files.read(`${path}.png`);
      const tga = png ? undefined : files.read(`${path}.tga`);
      const pixels = png ? { png: `data:image/png;base64,${png.toString('base64')}` } : tga && decodeTga(tga);
      if (!pixels) continue;
      result = {
        id: createHash('sha256')
          .update(png ?? tga!)
          .digest('hex')
          .slice(0, 24),
        pixels,
      };
      break;
    }
    this.assets.set(path, result);
    return result;
  }

  private texture(alias: string): Texture | undefined {
    const declared = this.packs
      .map(({ terrain }) => textureAlias(terrain[alias]?.textures))
      .find((path) => path !== undefined);
    return (
      (declared && this.asset(declared)) ||
      this.asset(alias.startsWith('textures/') ? alias : `textures/blocks/${alias}`)
    );
  }

  private instance(
    instances: Record<string, MaterialInstance>,
    face: Face,
    name = face as string,
    repeat = false,
  ): Material | undefined {
    let item = instances[name] ?? instances[face] ?? instances['*'];
    const visited = new Set<string>();
    while (typeof item === 'string' && !visited.has(item)) {
      visited.add(item);
      item = instances[item];
    }
    if (!item || typeof item === 'string' || !item.texture) return;
    const texture = this.texture(item.texture);
    if (!texture) return;
    const method = item.render_method ?? 'opaque';
    const mode = /blend/.test(method) ? 'blend' : /alpha_test/.test(method) ? 'cutout' : 'opaque';
    return { texture, mode, repeat };
  }

  face(state: State, axis: number, sign: number, fallbackOpacity: number): Material | undefined {
    const index = axis * 2 + Number(sign > 0);
    const prior = this.faces.get(state);
    if (prior && index in prior) return prior[index];
    const face = axisFaces[axis]![Number(sign > 0)]!;
    const name = state.name.replace(/^minecraft:/, '');
    const custom = customBlock(state.name);
    let result: Material | undefined;
    if (custom) {
      const components = customComponents(state, geometryKeys);
      const geo = components?.['minecraft:geometry'] as string | { identifier?: string } | undefined;
      const identifier = typeof geo === 'string' ? geo : geo?.identifier;
      if (
        !identifier ||
        identifier === 'minecraft:geometry.full_block' ||
        identifier === 'geometry.full_block' ||
        identifier === 'geometry.cube'
      ) {
        result = this.instance(
          (components?.['minecraft:material_instances'] as Record<string, MaterialInstance>) ?? {},
          face,
          face,
          true,
        );
      }
    }
    if (!result && !custom) {
      const base = name.replace(/^(waxed_)/, '').replace(/_double_slab$|_slab$|_stairs$|_wall$/, '');
      const roots = [name, base, `${base}s`];
      let from = face;
      const axisState = state.states.pillar_axis;
      if (axisState === 'x') from = axis === 0 ? 'up' : 'north';
      if (axisState === 'z') from = axis === 2 ? 'up' : 'east';
      const textureFor = (keys: BlockTextures | undefined) =>
        typeof keys === 'string' ? keys : (keys?.[from] ?? keys?.side ?? keys?.['*']);
      const aliases = roots.flatMap((key) => [
        ...this.packs.map(({ blocks }) => textureFor(blocks[key]?.textures ?? blocks[`minecraft:${key}`]?.textures)),
        key,
      ]);
      let texture: Texture | undefined;
      for (const alias of aliases) {
        if (alias) texture = this.texture(alias);
        if (texture) break;
      }
      if (texture) {
        const mode = /water|glass/.test(name)
          ? 'blend'
          : /leaves|grass|sapling|flower|chain/.test(name) && name !== 'grass_block'
            ? 'cutout'
            : 'opaque';
        result = { texture, mode: fallbackOpacity < 1 && mode === 'opaque' ? 'blend' : mode, repeat: true };
      }
    }
    const cache = prior ?? [];
    cache[index] = result;
    this.faces.set(state, cache);
    return result;
  }

  model(state: State): ModelQuad[] | undefined {
    if (this.models.has(state)) return this.models.get(state) ?? undefined;
    const result = customBlock(state.name) ? this.buildModel(state) : undefined;
    this.models.set(state, result ?? null);
    return result;
  }

  private buildModel(state: State): ModelQuad[] | undefined {
    const components = customComponents(state, geometryKeys);
    const geo = components?.['minecraft:geometry'] as
      string | { identifier: string; bone_visibility?: Record<string, boolean | string> } | undefined;
    if (!geo) return;
    const geometry = this.geometry.get(typeof geo === 'string' ? geo : geo.identifier);
    if (!geometry) return;
    const instances = (components?.['minecraft:material_instances'] as Record<string, MaterialInstance>) ?? {};
    const transform = components?.['minecraft:transformation'] as Transform | undefined;
    const visibility = typeof geo === 'string' ? {} : (geo.bone_visibility ?? {});
    const hidden = new Set<string>();
    for (const [name, rule] of Object.entries(visibility)) {
      const match = typeof rule === 'string' ? blockCondition(rule) : undefined;
      if (typeof rule === 'string' && !match) return;
      if (rule === false || (match && !match(state.states))) hidden.add(name);
    }
    return this.bake(geometry, transform, hidden, (face, name) => this.instance(instances, face, name));
  }

  staticModel(model: PreviewModel): ModelQuad[] {
    const geometry = this.geometry.get(model.geometry);
    const texture = this.texture(model.texture);
    if (!geometry || !texture)
      throw new Error(`Missing preview model geometry or texture: ${model.geometry} / ${model.texture}`);
    const material: Material = { texture, mode: model.render ?? 'cutout', repeat: false };
    const quads = this.bake(
      geometry,
      { rotation: [0, 180 - (model.yaw ?? 0), 0] },
      new Set(model.hiddenBones ?? []),
      () => material,
    );
    if (!quads) throw new Error(`Unsupported preview model geometry: ${model.geometry}`);
    return quads;
  }

  private bake(
    geometry: Geometry,
    transform: Transform | undefined,
    hidden: ReadonlySet<string>,
    materialFor: (face: Face, name?: string) => Material | undefined,
  ): ModelQuad[] | undefined {
    const { texture_width: w = 16, texture_height: h = 16 } = geometry.description;
    const bones = new Map((geometry.bones ?? []).map((bone) => [bone.name, bone]));
    const result: ModelQuad[] = [];
    for (const bone of bones.values()) {
      const chain = [bone];
      for (let parent = bone.parent; parent;) {
        const found = bones.get(parent);
        if (!found || chain.includes(found)) return;
        chain.push(found);
        parent = found.parent;
      }
      if (chain.some(({ name }) => hidden.has(name))) continue;
      for (const cube of bone.cubes ?? []) {
        const uv = Array.isArray(cube.uv) ? boxUvs(cube.uv, cube.size, cube.mirror ?? bone.mirror ?? false) : cube.uv;
        if (!uv) return;
        const points = pointOrder.map((offset): Vec3 => {
          const inflate = cube.inflate ?? 0;
          const local = offset.map(
            (value, axis) => cube.origin[axis]! + value * cube.size[axis]! + (value ? inflate : -inflate),
          ) as Vec3;
          const rotated = chain.reduce(
            (point, part) => rotate(point, part.pivot, part.rotation),
            rotate(local, cube.pivot, cube.rotation),
          );
          const p: Vec3 = [-rotated[0] / 16, rotated[1] / 16 - 0.5, rotated[2] / 16];
          const pivot = transform?.scale_pivot ?? [0, 0, 0];
          const scaled = p.map(
            (value, axis) => (value - pivot[axis]!) * (transform?.scale?.[axis] ?? 1) + pivot[axis]!,
          ) as Vec3;
          return rotate(scaled, transform?.rotation_pivot, transform?.rotation).map(
            (value, axis) => value + 0.5 + (transform?.translation?.[axis] ?? 0),
          ) as Vec3;
        });
        for (const [face, info] of Object.entries(uv) as [Face, FaceUv][]) {
          const pointIds = bedrockFaces[face];
          if (!pointIds || !info) continue;
          const material = materialFor(face, info.material_instance);
          if (!material) return;
          const [u, v] = info.uv;
          const [uw, vh] =
            info.uv_size ??
            (face === 'up' || face === 'down'
              ? [cube.size[0], cube.size[2]]
              : [cube.size[face === 'east' || face === 'west' ? 2 : 0], cube.size[1]]);
          const corners = pointIds.map((point) => points[point]!);
          const uvs: Uv[] = [
            [u / w, 1 - v / h],
            [(u + uw) / w, 1 - v / h],
            [(u + uw) / w, 1 - (v + vh) / h],
            [u / w, 1 - (v + vh) / h],
          ];
          const shade = face === 'up' ? 1 : face === 'down' ? 0.55 : face === 'east' || face === 'west' ? 0.77 : 0.9;
          result.push({ material, corners, uvs, shade });
        }
      }
    }
    return result;
  }
}

export class TexturedMesh {
  private readonly groups = new Map<string, TextureBatch>();
  constructor(readonly catalog: BedrockTextures) {}

  emit(material: Material, position: Vec3, uv: Uv, shade: number, light: number, sky: number) {
    const key = `${material.texture.id}/${material.mode}/${material.repeat}`;
    let batch = this.groups.get(key);
    if (!batch) {
      batch = { material, positions: [], uvs: [], shades: [], lights: [], skies: [] };
      this.groups.set(key, batch);
    }
    batch.positions.push(...position);
    batch.uvs.push(...uv);
    batch.shades.push(shade);
    batch.lights.push(light);
    batch.skies.push(sky);
  }

  emitModel(model: readonly ModelQuad[], x: number, y: number, z: number, light: number, sky: number) {
    for (const { material, corners, uvs, shade } of model) {
      // Bedrock geometry is mirrored on X when converted to the scene coordinates.
      for (const index of [0, 2, 1, 0, 3, 2]) {
        const [dx, dy, dz] = corners[index]!;
        this.emit(material, [x + dx, y + dy, z + dz], uvs[index]!, shade, light, sky);
      }
    }
  }

  batches(): TextureBatch[] {
    return [...this.groups.values()];
  }
}
