import { decode } from 'fast-png';

export type TextureMaterial = {
  texture: {
    id: string;
    pixels: { png: string } | { rgba: string; width: number; height: number };
  };
  mode: 'opaque' | 'cutout' | 'blend';
  repeat: boolean;
};

export type DecodedTexture = {
  width: number;
  height: number;
  /** Linear RGB and straight alpha, four floats per texel. */
  rgba: Float32Array;
};

function decodeBase64(value: string): Uint8Array {
  const raw = value.includes(',') ? value.slice(value.indexOf(',') + 1) : value;
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function linear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

const cache = new WeakMap<object, DecodedTexture>();

/** Decode a Bedrock PNG data URL or RGBA payload once into linear presentation data. */
export function decodeTexture(material: TextureMaterial): DecodedTexture {
  const { texture } = material;
  const cached = cache.get(texture.pixels);
  if (cached) return cached;
  let width: number, height: number, channels: number, depth: number, data: ArrayLike<number>;
  if ('png' in texture.pixels) {
    const decoded = decode(decodeBase64(texture.pixels.png));
    width = decoded.width;
    height = decoded.height;
    channels = decoded.channels;
    depth = decoded.depth;
    data = decoded.data as ArrayLike<number>;
  } else {
    const bytes = decodeBase64(texture.pixels.rgba);
    width = texture.pixels.width;
    height = texture.pixels.height;
    channels = 4;
    depth = 8;
    data = bytes;
  }
  if (!width || !height || width * height > 16_777_216 || channels < 1 || channels > 4)
    throw Error(`Invalid raster texture ${texture.id}`);
  const rgba = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * channels;
    const sample = (channel: number) => (depth === 16 ? data[p + channel]! / 257 : data[p + channel]!);
    let r: number, g: number, b: number, a: number;
    if (channels === 1 || channels === 2) {
      r = g = b = sample(0);
      a = channels === 2 ? sample(1) : 255;
    } else {
      r = sample(0);
      g = sample(1);
      b = sample(2);
      a = channels === 4 ? sample(3) : 255;
    }
    const out = i * 4;
    rgba[out] = linear(Math.round(r));
    rgba[out + 1] = linear(Math.round(g));
    rgba[out + 2] = linear(Math.round(b));
    rgba[out + 3] = a / 255;
  }
  const result = { width, height, rgba };
  cache.set(texture.pixels, result);
  return result;
}
