import type { GlyphSample } from '../handwriting-bank/types';

export interface InkPoint {
  x: number;
  y: number;
}

export interface GlyphInkEnds {
  start: InkPoint;
  end: InkPoint;
}

const anchors = new WeakMap<HTMLCanvasElement, GlyphInkEnds>();

/**
 * Picks real ink entry/exit anchor points inside the letter body,
 * biased away from translucent edge pixels.
 */
export function measureEnds(canvas: HTMLCanvasElement, g: GlyphSample): GlyphInkEnds | null {
  if (!/^\p{Script=Cyrillic}+$/u.test(g.text)) return null;
  const known = anchors.get(canvas);
  if (known) return known;

  const { width: w, height: h } = canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const pixels = ctx.getImageData(0, 0, w, h).data;
  const base = h * g.baselineRatio;
  const unit = g.refXHeightPx;
  const alpha = (x: number, y: number) =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : pixels[(y * w + x) * 4 + 3];

  let left = Infinity;
  let right = Infinity;
  const start: InkPoint = { x: 0, y: 0 };
  const end: InkPoint = { x: 0, y: 0 };

  const yMin = Math.max(0, Math.floor(base - unit * 0.86));
  const yMax = Math.min(h, base);

  for (let y = yMin; y < yMax; y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha(x, y);
      if (a < 80) continue;
      const support = alpha(x - 1, y) + alpha(x + 1, y) + alpha(x, y - 1) + alpha(x, y + 1);
      if (support < 190) continue;
      const cost = (1 - (a * 2 + support) / 1530) * unit * 0.25;
      const entry = x + cost + 0.26 * Math.abs(y - base + unit * 0.36);
      const exit = w - x + cost + 0.4 * Math.abs(y - base + unit * 0.16);
      if (entry < left) {
        left = entry;
        start.x = x + 0.5;
        start.y = y + 0.5 - base;
      }
      if (exit < right) {
        right = exit;
        end.x = x + 0.5;
        end.y = y + 0.5 - base;
      }
    }
  }

  if (!Number.isFinite(left)) return null;
  const result = { start, end };
  anchors.set(canvas, result);
  return result;
}

export function penLink(
  ctx: CanvasRenderingContext2D,
  a: InkPoint,
  b: InkPoint,
  height: number,
  ink: string,
  opacity: number,
  join: number
): void {
  const dx = b.x - a.x;
  if (
    join <= 0 ||
    dx < -height * 0.12 ||
    dx > height * 0.78 ||
    Math.abs(a.y - b.y) > height * 0.93
  ) {
    return;
  }
  const bend = Math.max(0, Math.min(dx * 0.24, height * 0.095));
  ctx.save();
  ctx.globalAlpha = Math.min(1, join * opacity * 0.92);
  ctx.lineWidth = height * 0.088;
  ctx.lineCap = 'round';
  ctx.strokeStyle = ink;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.bezierCurveTo(a.x + dx * 0.4, a.y + bend, b.x - dx * 0.37, b.y + bend, b.x, b.y);
  ctx.stroke();
  ctx.restore();
}
