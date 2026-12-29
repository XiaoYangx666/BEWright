import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { PROJECT_ROOT, atomicWrite, fileRecord } from '../../project/paths.js';
import { chunkOrigin, unpackMeshData } from '../../mesh/artifacts.js';
import type { MeshData, QuadMesh } from '@bewright/preview';
import type { RasterInput } from '@bewright/raster';
import type { Box, Vec3 } from '../../core/structure.js';
import type { DiagnosticMarker } from '../../preview/diagnostics.js';
import type { TextureBatch } from '../../mesh/bedrock-textures.js';

type RenderLegendEntry = Readonly<{ name: string; color: string }>;

type RenderLighting = Readonly<{ ambient?: number; exposure?: number; curve?: number; day?: number }>;

/** Scene metadata consumed by the CPU rasterizer. */
export type RenderScene = Readonly<{
  bounds: Box;
  chunkFiles: readonly string[];
  view?: string;
  fit?: 'geometry' | 'bounds';
  title?: string;
  diagnostics?: readonly { count: number }[];
  markers?: readonly DiagnosticMarker[];
  eye?: Vec3;
  target?: Vec3;
  direction?: Vec3;
  legend?: readonly RenderLegendEntry[];
  perspective?: boolean;
  lighting?: RenderLighting;
  textures?: readonly TextureBatch[];
}>;

export type RenderOptions = Readonly<{
  scenes: Readonly<Record<string, RenderScene>>;
  /** Output directory for PNGs; relative paths resolve against the project root. */
  outDir: string;
  /** Raw or packed chunks keyed by the `chunkFiles` prefix. */
  chunks?: ReadonlyMap<string, Uint8Array | MeshData | QuadMesh>;
  width?: number;
  height?: number;
  background?: string;
  /** Restrict rendering to these scene names. */
  only?: readonly string[];
  /** Scene name -> requested view override. */
  viewOverrides?: Readonly<Record<string, string>>;
  /** Static preview backend. CPU is the only backend. */
  renderer?: 'auto' | 'cpu';
  /** CPU renderer supersampling factor (1 or 2). */
  supersample?: 1 | 2;
  /** Optional manifest to refresh with rendered file records. */
  manifestPath?: string;
}>;

const CPU_RENDERER_LABEL = 'CPU software rasterizer (@bewright/raster)';

/**
 * Compatibility helper for callers that old versions used to choose a browser.
 * Text, textures and CSS background shorthands are now handled natively.
 */
export function cpuFallbackReasons(
  _scene: Pick<RenderScene, 'title' | 'legend' | 'textures'>,
  _background: string,
): string[] {
  return [];
}

function safeOutputPath(outDir: string, name: string, view: string) {
  const screenshot = resolve(outDir, `${name}-${view}.png`);
  if (!screenshot.startsWith(outDir + sep)) throw new Error(`Unsafe preview output path: ${name}-${view}.png`);
  return screenshot;
}

async function updateManifest(options: RenderOptions, renderer: string) {
  if (!options.manifestPath) return;
  const manifestPath = resolve(PROJECT_ROOT, options.manifestPath);
  const current = JSON.parse(await readFile(manifestPath, 'utf8'));
  const dir = resolve(manifestPath, '..');
  const files = [];
  for (const name of await readdir(dir, { recursive: true })) {
    const path = resolve(dir, name);
    if (path !== manifestPath && (await stat(path).catch(() => undefined))?.isFile())
      files.push(await fileRecord(path));
  }
  current.files = files;
  current.validation = { ...current.validation, rendered: true, renderer };
  await atomicWrite(manifestPath, JSON.stringify(current, null, 2));
}

function originFor(prefix: string) {
  const match = /(?:^|[/.])(-?\d+,-?\d+,-?\d+)$/.exec(prefix);
  if (!match) throw Error(`Cannot parse chunk origin: ${prefix}`);
  return chunkOrigin(match[1]);
}

async function renderCpuScenes(options: RenderOptions, names: readonly string[]): Promise<RenderResult[]> {
  const { rasterize } = await import('@bewright/raster');
  const { encodePng } = await import('@bewright/preview/views');
  const { width = 1280, height = 960, supersample, background } = options;
  const outDir = resolve(PROJECT_ROOT, options.outDir);
  const decoded = new Map<string, ReturnType<typeof unpackMeshData>>();
  const results: RenderResult[] = [];
  for (const name of names) {
    const start = performance.now();
    const scene = options.scenes[name];
    const view = options.viewOverrides?.[name] ?? scene.view ?? 'iso';
    const screenshot = safeOutputPath(outDir, name, view);
    const meshes: RasterInput[] = [];
    for (const prefix of scene.chunkFiles) {
      const inline = options.chunks?.get(prefix);
      if (inline && !(inline instanceof Uint8Array)) {
        meshes.push(inline);
        continue;
      }
      let mesh = decoded.get(prefix);
      if (!mesh) {
        const file = resolve(PROJECT_ROOT, `${prefix}.bin`);
        if (!inline && !['cache', 'artifacts'].some((dir) => file.startsWith(resolve(PROJECT_ROOT, dir) + sep)))
          throw Error(`Missing or invalid preview chunk: ${prefix}`);
        mesh = unpackMeshData(inline ?? (await readFile(file)), originFor(prefix));
        decoded.set(prefix, mesh);
      }
      meshes.push(mesh);
    }
    const { rgb, drawCalls, triangles } = rasterize(meshes, {
      ...scene,
      view,
      width,
      height,
      supersample,
      background: background?.trim(),
    });
    if ((scene.chunkFiles.length || scene.textures?.length) && !drawCalls)
      throw Error(`Scene ${name} loaded no geometry`);
    const fetchUploadRenderMs = performance.now() - start;
    await atomicWrite(screenshot, encodePng(width, height, rgb));
    results.push({
      name,
      view,
      screenshot,
      drawCalls,
      triangles,
      device: CPU_RENDERER_LABEL,
      fetchUploadRenderMs,
      includingScreenshotMs: performance.now() - start,
    });
  }
  return results;
}

export async function renderScenes(options: RenderOptions): Promise<RenderResult[]> {
  const renderer = options.renderer ?? 'auto';
  if (renderer !== 'auto' && renderer !== 'cpu') throw new Error(`Unknown renderer: ${renderer}`);
  const supersample = options.supersample ?? 1;
  if (supersample !== 1 && supersample !== 2) throw new Error('supersample must be 1 or 2');
  const names = options.only ?? Object.keys(options.scenes);
  for (const name of names) if (!options.scenes[name]) throw Error(`Unknown scene: ${name}`);
  const rendered = await renderCpuScenes(options, names);
  await updateManifest(options, CPU_RENDERER_LABEL);
  const byName = new Map(rendered.map((result) => [result.name, result]));
  return names.map((name) => byName.get(name)!);
}

export type RenderResult = Readonly<{
  name: string;
  view: string;
  screenshot: string;
  drawCalls: number;
  triangles: number;
  fetchUploadRenderMs: number;
  includingScreenshotMs: number;
  device: string;
}>;
