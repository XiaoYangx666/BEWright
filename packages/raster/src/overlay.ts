/**
 * CPU overlay text for raster previews draws a title (#12324a, top-left),
 * placeholder diagnostic (#c026a8), and a light legend bar (#25405a on
 * rgba(234,240,244,0.82) at the bottom).
 *
 * ASCII uses the built-in 5x7 bitmap font. Other scripts use a locally
 * installed outline font through fontkit, with no browser dependency.
 */
import { glyphAdvance, glyphMask } from './font.js';

export type OverlayLegendEntry = Readonly<{ name: string; color: string }>;
export type OverlayDiagnostic = Readonly<{ count: number }>;

export type OverlayOptions = {
  title?: string;
  legend?: readonly OverlayLegendEntry[];
  diagnostics?: readonly OverlayDiagnostic[];
};

const GLYPH_W = 5;
const GLYPH_H = 7;

const FONT: readonly string[] = [
  // 32 space .. 47 '/'
  '00000 00000 00000 00000 00000 00000 00000',
  '00100 00100 00100 00100 00100 00000 00100',
  '01010 01010 01010 00000 00000 00000 00000',
  '01010 01010 11111 01010 11111 01010 01010',
  '00100 01111 10100 01110 00101 11110 00100',
  '11001 11001 00010 00100 01000 10011 10011',
  '01100 10010 10100 01000 10101 10010 01101',
  '00100 00100 01000 00000 00000 00000 00000',
  '00010 00100 01000 01000 01000 00100 00010',
  '01000 00100 00010 00010 00010 00100 01000',
  '00000 00100 10101 01110 10101 00100 00000',
  '00000 00100 00100 11111 00100 00100 00000',
  '00000 00000 00000 00000 00000 00100 01000',
  '00000 00000 00000 11111 00000 00000 00000',
  '00000 00000 00000 00000 00000 00000 00100',
  '00001 00001 00010 00100 01000 10000 10000',
  // 48 '0' .. 57 '9'
  '01110 10001 10011 10101 11001 10001 01110',
  '00100 01100 00100 00100 00100 00100 01110',
  '01110 10001 00001 00010 00100 01000 11111',
  '11111 00010 00100 00010 00001 10001 01110',
  '00010 00110 01010 10010 11111 00010 00010',
  '11111 10000 11110 00001 00001 10001 01110',
  '00110 01000 10000 11110 10001 10001 01110',
  '11111 00001 00010 00100 01000 01000 01000',
  '01110 10001 10001 01110 10001 10001 01110',
  '01110 10001 10001 01111 00001 00010 01100',
  // 58 ':' .. 64 '@'
  '00000 00100 00000 00000 00100 00000 00000',
  '00000 00100 00000 00000 00100 00100 01000',
  '00010 00100 01000 10000 01000 00100 00010',
  '00000 00000 11111 00000 11111 00000 00000',
  '01000 00100 00010 00001 00010 00100 01000',
  '01110 10001 00001 00010 00100 00000 00100',
  '01110 10001 00001 01101 10101 10101 01110',
  // 65 'A' .. 90 'Z'
  '01110 10001 10001 11111 10001 10001 10001',
  '11110 10001 10001 11110 10001 10001 11110',
  '01110 10001 10000 10000 10000 10001 01110',
  '11100 10010 10001 10001 10001 10010 11100',
  '11111 10000 10000 11110 10000 10000 11111',
  '11111 10000 10000 11110 10000 10000 10000',
  '01110 10001 10000 10111 10001 10001 01110',
  '10001 10001 10001 11111 10001 10001 10001',
  '01110 00100 00100 00100 00100 00100 01110',
  '00111 00010 00010 00010 00010 10010 01100',
  '10001 10010 10100 11000 10100 10010 10001',
  '10000 10000 10000 10000 10000 10000 11111',
  '10001 11011 10101 10101 10001 10001 10001',
  '10001 11001 10101 10011 10001 10001 10001',
  '01110 10001 10001 10001 10001 10001 01110',
  '11110 10001 10001 11110 10000 10000 10000',
  '01110 10001 10001 10001 10101 10010 01101',
  '11110 10001 10001 11110 10100 10010 10001',
  '01111 10000 10000 01110 00001 00001 11110',
  '11111 00100 00100 00100 00100 00100 00100',
  '10001 10001 10001 10001 10001 10001 01110',
  '10001 10001 10001 10001 10001 01010 00100',
  '10001 10001 10001 10101 10101 11011 10001',
  '10001 10001 01010 00100 01010 10001 10001',
  '10001 10001 01010 00100 00100 00100 00100',
  '11111 00001 00010 00100 01000 10000 11111',
  // 91 '[' .. 96 '`'
  '01110 01000 01000 01000 01000 01000 01110',
  '10000 10000 01000 00100 00010 00001 00001',
  '01110 00010 00010 00010 00010 00010 01110',
  '00100 01010 10001 00000 00000 00000 00000',
  '00000 00000 00000 00000 00000 00000 11111',
  '01000 00100 00010 00000 00000 00000 00000',
  // 97 'a' .. 122 'z'
  '00000 00000 01110 00001 01111 10001 01111',
  '10000 10000 11110 10001 10001 10001 11110',
  '00000 00000 01110 10000 10000 10001 01110',
  '00001 00001 01111 10001 10001 10001 01111',
  '00000 00000 01110 10001 11111 10000 01110',
  '00110 01001 01000 11100 01000 01000 01000',
  '00000 01111 10001 10001 01111 00001 01110',
  '10000 10000 11110 10001 10001 10001 10001',
  '00100 00000 01100 00100 00100 00100 01110',
  '00010 00000 00110 00010 00010 10010 01100',
  '10000 10000 10010 10100 11000 10100 10010',
  '01100 00100 00100 00100 00100 00100 01110',
  '00000 00000 11010 10101 10101 10101 10101',
  '00000 00000 11110 10001 10001 10001 10001',
  '00000 00000 01110 10001 10001 10001 01110',
  '00000 11110 10001 10001 11110 10000 10000',
  '00000 01111 10001 10001 01111 00001 00001',
  '00000 00000 10110 11001 10000 10000 10000',
  '00000 00000 01111 10000 01110 00001 11110',
  '01000 01000 11100 01000 01000 01001 00110',
  '00000 00000 10001 10001 10001 10011 01101',
  '00000 00000 10001 10001 10001 01010 00100',
  '00000 00000 10001 10001 10101 10101 01010',
  '00000 00000 10001 01010 00100 01010 10001',
  '00000 10001 10001 10001 01111 00001 01110',
  '00000 00000 11111 00010 00100 01000 11111',
  // 123 '{' .. 126 '~'
  '00010 00100 00100 01000 00100 00100 00010',
  '00100 00100 00100 00100 00100 00100 00100',
  '01000 00100 00100 00010 00100 00100 01000',
  '00000 00000 01000 10101 00010 00000 00000',
];

type Rgb = [number, number, number];

function parseColor(value: string, fallback: Rgb = [37, 64, 90]): Rgb {
  const input = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(input);
  if (fn) {
    const parts = fn[1]!.split(',').map((p) => Number.parseFloat(p.trim()));
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      return [
        Math.max(0, Math.min(255, Math.round(parts[0]!))),
        Math.max(0, Math.min(255, Math.round(parts[1]!))),
        Math.max(0, Math.min(255, Math.round(parts[2]!))),
      ];
    }
  }
  return fallback;
}

class Canvas {
  readonly width: number;
  readonly height: number;
  constructor(
    readonly rgb: Uint8Array,
    width: number,
    height: number,
  ) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
  }

  blend(x: number, y: number, color: Rgb, alpha: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const index = (y * this.width + x) * 3;
    if (index + 2 >= this.rgb.length) return;
    const a = Math.min(1, alpha);
    const inv = 1 - a;
    this.rgb[index] = Math.round(color[0] * a + this.rgb[index]! * inv);
    this.rgb[index + 1] = Math.round(color[1] * a + this.rgb[index + 1]! * inv);
    this.rgb[index + 2] = Math.round(color[2] * a + this.rgb[index + 2]! * inv);
  }

  rect(x: number, y: number, w: number, h: number, color: Rgb, alpha: number): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) this.blend(px, py, color, alpha);
  }

  glyph(char: string, x: number, y: number, scale: number, color: Rgb, alpha = 1): void {
    const code = char.charCodeAt(0);
    if (code < 32 || code > 126) return;
    const rows = FONT[code - 32]!.split(' ');
    for (let gy = 0; gy < GLYPH_H; gy++) {
      const row = rows[gy]!;
      for (let gx = 0; gx < GLYPH_W; gx++) {
        if (row[gx] !== '1') continue;
        this.rect(x + gx * scale, y + gy * scale, scale, scale, color, alpha);
      }
    }
  }

  fallbackGlyph(x: number, y: number, scale: number, color: Rgb, alpha: number): void {
    const s = Math.max(1, scale);
    const size = GLYPH_H * scale;
    this.rect(x + s, y, size - 2 * s, s, color, alpha);
    this.rect(x + s, y + size - s, size - 2 * s, s, color, alpha);
    this.rect(x, y + s, s, size - 2 * s, color, alpha);
    this.rect(x + size - s, y + s, s, size - 2 * s, color, alpha);
  }

  text(value: string, x: number, y: number, scale: number, color: Rgb, alpha = 1): void {
    let cursor = x;
    const size = GLYPH_H * scale;
    for (const char of value) {
      const code = char.charCodeAt(0);
      if (code >= 32 && code <= 126) {
        this.glyph(char, cursor, y, scale, color, alpha);
        cursor += (GLYPH_W + 1) * scale;
      } else {
        const mask = glyphMask(char, size);
        if (!mask) this.fallbackGlyph(cursor, y, scale, color, alpha);
        else {
          const baseline = y + size - Math.max(1, Math.round(scale * 0.5));
          for (let gy = 0; gy < mask.height; gy++) {
            for (let gx = 0; gx < mask.width; gx++) {
              const a = mask.alpha[gy * mask.width + gx]!;
              if (a > 0) this.blend(cursor + mask.offsetX + gx, baseline + mask.offsetY + gy, color, alpha * a);
            }
          }
        }
        cursor += glyphAdvance(char, size);
      }
    }
  }
}

function sanitize(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? (code === 9 || code === 10 || code === 13 ? ' ' : ' ') : char;
  }
  return out;
}

function charStep(char: string, scale: number): number {
  const code = char.charCodeAt(0);
  return code >= 32 && code <= 126 ? (GLYPH_W + 1) * scale : glyphAdvance(char, GLYPH_H * scale);
}

function textWidth(value: string, scale: number, maxWidth = Infinity): number {
  let cursor = 0;
  for (const char of value) cursor += charStep(char, scale);
  // Adjacent ASCII cells share the one-pixel tracking gap, matching the bitmap.
  if (cursor > 0) {
    const last = value[value.length - 1]!;
    const code = last.charCodeAt(0);
    cursor -= code >= 32 && code <= 126 ? scale : 1;
  }
  return Math.min(maxWidth, cursor);
}

function fitText(value: string, scale: number, maxWidth: number): string {
  let width = 0;
  let out = '';
  for (const char of value) {
    const step = charStep(char, scale);
    if (width + step > maxWidth) break;
    out += char;
    width += step;
  }
  return out;
}

/** Draw ASCII title, diagnostics, and legend onto an RGB buffer in place. */
export function drawOverlay(rgb: Uint8Array, width: number, height: number, options: OverlayOptions): void {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w === 0 || h === 0 || rgb.length < w * h * 3) return;
  const canvas = new Canvas(rgb, w, h);
  const scale = w >= 240 && h >= 160 ? 2 : 1;
  const pad = Math.max(2, 4 * (scale / 2));
  const margin = Math.max(2, 8 * (scale / 2));
  const lineH = GLYPH_H * scale;

  const title = options.title ? sanitize(options.title) : '';
  const total = (options.diagnostics ?? []).reduce(
    (sum, item) => sum + (Number.isFinite(item.count) ? Math.max(0, item.count) : 0),
    0,
  );
  const diagnostic = total > 0 ? `PLACEHOLDER: ${total} cells / magenta cross = unsupported geometry` : '';

  let cursorY = margin;
  const drawPanelText = (value: string, color: Rgb, bg: Rgb, maxWidth: number): void => {
    if (!value || cursorY + lineH + pad * 2 > h) return;
    const shown = fitText(value, scale, Math.max(0, maxWidth - pad * 2));
    if (!shown) return;
    const panelW = Math.min(w - margin * 2, textWidth(shown, scale) + pad * 2);
    const panelH = lineH + pad * 2;
    if (panelW <= 0 || panelH <= 0) return;
    canvas.rect(margin, cursorY, panelW, panelH, bg, 0.72);
    canvas.text(shown, margin + pad, cursorY + pad, scale, color);
    cursorY += panelH + pad;
  };

  drawPanelText(title, [18, 50, 74], [243, 246, 250], w - margin * 2);
  drawPanelText(diagnostic, [192, 38, 168], [234, 240, 244], w - margin * 2);

  const entries = options.legend ?? [];
  if (entries.length === 0) return;

  const legendScale = scale;
  const legendLineH = GLYPH_H * legendScale;
  const swatch = Math.max(4, Math.round(6.5 * legendScale));
  const gap = Math.max(3, 4 * legendScale);
  const itemPadX = Math.max(2, 3 * legendScale);
  const maxPanelW = Math.max(0, w - margin * 2);
  const innerW = Math.max(0, maxPanelW - itemPadX * 2);
  if (maxPanelW < swatch + gap + (GLYPH_W + 1) * legendScale + itemPadX * 2) return;

  type Item = { label: string; color: Rgb; width: number };
  const items: Item[] = [];
  for (const entry of entries) {
    const label = sanitize(entry.name ?? '');
    const width = swatch + gap + textWidth(label.slice(0, 256), legendScale);
    items.push({ label, color: parseColor(entry.color ?? '', [128, 128, 128]), width });
  }

  const rows: Item[][] = [];
  let row: Item[] = [];
  let rowW = 0;
  for (const item of items) {
    const extra = row.length === 0 ? item.width : gap + item.width;
    if (row.length > 0 && rowW + extra > innerW) {
      rows.push(row);
      row = [];
      rowW = 0;
    }
    const firstExtra = row.length === 0 ? item.width : gap + item.width;
    row.push(item);
    rowW += firstExtra;
  }
  if (row.length > 0) rows.push(row);
  if (rows.length === 0) return;

  const panelMaxH = Math.max(legendLineH + itemPadX * 2, Math.floor(h / 2));
  const maxRows = Math.max(1, Math.floor((panelMaxH - itemPadX * 2) / legendLineH));
  const visibleRows = rows.slice(Math.max(0, rows.length - maxRows));
  const panelH = visibleRows.length * legendLineH + itemPadX * 2;
  if (panelH > h) return;
  const widest = Math.min(
    innerW,
    Math.max(...visibleRows.map((r) => r.reduce((sum, it, i) => sum + it.width + (i ? gap : 0), 0))),
  );
  const panelW = Math.min(maxPanelW, widest + itemPadX * 2);
  const panelX = margin;
  const panelY = Math.max(0, h - margin - panelH);

  canvas.rect(panelX, panelY, panelW, panelH, [234, 240, 244], 0.82);
  for (let r = 0; r < visibleRows.length; r++) {
    const y = panelY + itemPadX + r * legendLineH;
    let x = panelX + itemPadX;
    for (const item of visibleRows[r]!) {
      const swatchY = y + Math.max(0, Math.floor((legendLineH - swatch) / 2));
      const border = 1;
      canvas.rect(x, swatchY, swatch, swatch, [128, 148, 165], 1);
      canvas.rect(x + border, swatchY + border, swatch - border * 2, swatch - border * 2, item.color, 1);
      const tx = x + swatch + gap;
      const label = fitText(item.label, legendScale, Math.max(0, panelX + panelW - itemPadX - tx));
      canvas.text(label, tx, y, legendScale, [37, 64, 90]);
      x += item.width + gap;
    }
  }
}
