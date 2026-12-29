import { colorProfile } from '@bewright/blocks/materials';
import { assertBox, CHUNK, type Box, type Structure } from '@bewright/core';
import { mesh, type LightSampler, type MeshData, type QuadWriter } from './mesher.js';
import type { TexturedMesh } from './bedrock-textures.js';

/** Shared scene computation. Cache persistence and publication belong to callers. */
export function sceneMesher(
  world: Structure,
  region: Box,
  overrides: Readonly<Record<string, string>> = {},
  light?: LightSampler | null,
  textured?: TexturedMesh,
) {
  assertBox(region);
  const bounds: Box = { min: [...region.min], max: [...region.max] };
  const style = colorProfile(overrides);
  const chunk = (key: string, compact?: QuadWriter): MeshData | null => {
    const source = world.chunks.get(key);
    if (!source || source.origin.some((v, axis) => v >= bounds.max[axis] || v + CHUNK <= bounds.min[axis])) return null;
    return mesh(world, bounds, key, style, light, textured, compact);
  };
  return {
    chunk: (key: string) => chunk(key),
    /** Emit compact faces into the caller's writer, keeping counts and diagnostics. */
    compactChunk: (key: string, writer: QuadWriter) => chunk(key, writer),
    *chunks(keys: Iterable<string> = world.chunks.keys()) {
      for (const key of keys) yield [key, chunk(key)] as const;
    },
  };
}
