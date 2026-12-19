// Keep joins between the original letter body and compressed loops on integer
// pixels. Rotate and scale the result only once to avoid antialiased seams.
const fitted = new WeakMap<HTMLCanvasElement, Map<string, HTMLCanvasElement>>();

export function fitLoops(
  source: HTMLCanvasElement,
  baseline: number,
  unit: number,
  above: number,
  below: number
): { image: HTMLCanvasElement; baseline: number } {
  const base = Math.round(baseline);
  const body = Math.min(base, Math.round(unit));
  const head = base - body;
  const foot = source.height - base;
  const top = Math.min(head, Math.max(1, Math.floor(above - body)));
  const tail = Math.min(foot, Math.max(1, Math.floor(below)));

  if (head === top && foot === tail) {
    return { image: source, baseline };
  }

  const key = [base, body, top, tail].join('/');
  const variants = fitted.get(source) ?? new Map<string, HTMLCanvasElement>();
  const cached = variants.get(key);
  const y = top + body;
  if (cached) {
    return { image: cached, baseline: y };
  }

  const image = document.createElement('canvas');
  const w = (image.width = source.width);
  image.height = y + tail;
  const ctx = image.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';

  if (top) ctx.drawImage(source, 0, 0, w, head, 0, 0, w, top);
  if (body) ctx.drawImage(source, 0, head, w, body, 0, top, w, body);
  if (tail) ctx.drawImage(source, 0, base, w, foot, 0, y, w, tail);

  if (variants.size >= 8) variants.clear();
  variants.set(key, image);
  fitted.set(source, variants);
  return { image, baseline: y };
}
