import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openSync } from 'fontkit';

/** A rasterized glyph mask, anchored relative to the text cursor and baseline. */
export type GlyphMask = Readonly<{
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  advance: number;
  alpha: Float32Array;
}>;

type Point = [number, number];
type OutlineFont = {
  unitsPerEm: number;
  layout(value: string): {
    glyphs: { advanceWidth: number; path: { commands: { command: string; args: number[] }[] } }[];
  };
};

const CANDIDATES = [
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/STHeiti Light.ttc',
  '/Library/Fonts/Arial Unicode.ttf',
  'C:\\Windows\\Fonts\\msyh.ttc',
  'C:\\Windows\\Fonts\\simhei.ttf',
  'C:\\Windows\\Fonts\\simsun.ttc',
];

function findFontPath(): string | undefined {
  const win = process.env.WINDIR || process.env.SystemRoot;
  const paths = [
    ...(process.env.BEWRIGHT_FONT ? [process.env.BEWRIGHT_FONT] : []),
    ...CANDIDATES,
    ...(win ? [join(win, 'Fonts', 'msyh.ttc'), join(win, 'Fonts', 'simhei.ttf')] : []),
  ];
  return paths.find((path) => existsSync(path));
}

let loaded: OutlineFont | null | undefined;

function outlineFont(): OutlineFont | null {
  if (loaded !== undefined) return loaded ?? null;
  const path = findFontPath();
  if (!path) {
    loaded = null;
    return loaded;
  }
  try {
    const opened = openSync(path);
    const font = Array.isArray(opened.fonts) && opened.fonts.length ? opened.fonts[0] : opened;
    loaded = typeof font.layout === 'function' && Number.isFinite(font.unitsPerEm) ? font : null;
  } catch {
    loaded = null;
  }
  return loaded ?? null;
}

const masks = new Map<string, GlyphMask>();

function flatten(commands: { command: string; args: number[] }[]): Point[][] {
  const contours: Point[][] = [];
  let current: Point[] = [];
  let x = 0,
    y = 0;
  const line = (px: number, py: number) => {
    if (!current.length) current.push([x, y]);
    current.push([px, py]);
    x = px;
    y = py;
  };
  for (const { command, args } of commands) {
    if (command === 'moveTo') {
      if (current.length > 1) contours.push(current);
      current = [];
      x = args[0]!;
      y = args[1]!;
      current.push([x, y]);
    } else if (command === 'lineTo') line(args[0]!, args[1]!);
    else if (command === 'quadraticCurveTo') {
      const [cx, cy, ex, ey] = args as [number, number, number, number];
      const sx = x,
        sy = y;
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps,
          u = 1 - t;
        line(u * u * sx + 2 * u * t * cx + t * t * ex, u * u * sy + 2 * u * t * cy + t * t * ey);
      }
    } else if (command === 'bezierCurveTo') {
      const [c1x, c1y, c2x, c2y, ex, ey] = args as [number, number, number, number, number, number];
      const sx = x,
        sy = y;
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps,
          u = 1 - t;
        line(
          u * u * u * sx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * ex,
          u * u * u * sy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ey,
        );
      }
    } else if (command === 'closePath') {
      if (current.length > 1) contours.push(current);
      current = [];
    }
  }
  if (current.length > 1) contours.push(current);
  return contours;
}

/** Rasterize an outline using 4x4 subpixel coverage, returning nonzero alpha bytes. */
function fillContours(contours: Point[][], width: number, height: number): Float32Array {
  const alpha = new Float32Array(width * height);
  const edges: [number, number, number, number][] = [];
  let minY = Infinity,
    maxY = -Infinity;
  for (const contour of contours) {
    for (let i = 0; i < contour.length; i++) {
      const a = contour[i]!,
        b = contour[(i + 1) % contour.length]!;
      if (a[1] === b[1]) continue;
      edges.push([a[0], a[1], b[0], b[1]]);
      minY = Math.min(minY, a[1], b[1]);
      maxY = Math.max(maxY, a[1], b[1]);
    }
  }
  if (!edges.length) return alpha;
  const sub = 4;
  const yStart = Math.max(0, Math.floor(minY)),
    yEnd = Math.min(height - 1, Math.ceil(maxY));
  const crossings: number[] = [];
  for (let py = yStart; py <= yEnd; py++) {
    const row = new Int32Array(width);
    for (let sy = 0; sy < sub; sy++) {
      const sampleY = py + (sy + 0.5) / sub;
      if (sampleY < minY || sampleY > maxY) continue;
      crossings.length = 0;
      for (const [x0, y0, x1, y1] of edges) {
        if (sampleY < Math.min(y0, y1) || sampleY >= Math.max(y0, y1)) continue;
        crossings.push(x0 + ((sampleY - y0) / (y1 - y0)) * (x1 - x0));
      }
      crossings.sort((a, b) => a - b);
      for (let n = 0; n + 1 < crossings.length; n += 2) {
        const left = crossings[n]!,
          right = crossings[n + 1]!;
        const x0 = Math.max(0, Math.ceil(left * sub - 0.5)),
          x1 = Math.min(width * sub - 1, Math.floor(right * sub - 0.5));
        for (let sx = x0; sx <= x1; sx++) {
          const sampleX = (sx + 0.5) / sub;
          if (sampleX < left || sampleX > right) continue;
          row[sx >> 2]! += 1;
        }
      }
    }
    for (let px = 0; px < width; px++) if (row[px]) alpha[py * width + px] = row[px]! / (sub * sub);
  }
  return alpha;
}

/** Cache a glyph mask at the requested pixel em size. Returns null without a usable font. */
export function glyphMask(char: string, size: number): GlyphMask | null {
  const font = outlineFont();
  if (!font) return null;
  const key = `${char}\u0000${size}`;
  const cached = masks.get(key);
  if (cached) return cached;
  const run = font.layout(char);
  const glyph = run.glyphs[0];
  if (!glyph) return null;
  const scale = size / font.unitsPerEm;
  const advance = Math.max(1, Math.ceil(glyph.advanceWidth * scale));
  const contours = flatten(glyph.path.commands);
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const contour of contours)
    for (const [x, y] of contour) {
      minX = Math.min(minX, x * scale);
      maxX = Math.max(maxX, x * scale);
      minY = Math.min(minY, -y * scale);
      maxY = Math.max(maxY, -y * scale);
    }
  if (!Number.isFinite(minX)) return null;
  const offsetX = Math.floor(minX) - 1;
  const offsetY = Math.floor(minY) - 1;
  const width = Math.max(1, Math.ceil(maxX) + 1 - offsetX);
  const height = Math.max(1, Math.ceil(maxY) + 1 - offsetY);
  const translated = contours.map((contour) =>
    contour.map(([x, y]): Point => [x * scale - offsetX, -y * scale - offsetY]),
  );
  const mask: GlyphMask = {
    width,
    height,
    offsetX,
    offsetY,
    advance,
    alpha: fillContours(translated, width, height),
  };
  masks.set(key, mask);
  return mask;
}

/** Advance width for a non-ASCII character, including a one-pixel tracking gap. */
export function glyphAdvance(char: string, size: number): number {
  const mask = glyphMask(char, size);
  if (!mask) return Math.ceil(size * 0.6);
  return mask.advance + 1;
}

export function hasOutlineFont() {
  return outlineFont() !== null;
}
