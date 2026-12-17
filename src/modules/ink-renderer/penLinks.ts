import type { GlyphSample } from '../handwriting-bank/types';

type Point = { x: number; y: number };
type Ends = { start: Point; end: Point };
const anchors = new WeakMap<HTMLCanvasElement, Ends>();

/** Pick real ink in the letter body. Bias anchors away from translucent edges. */
export function measureEnds(canvas: HTMLCanvasElement, g: GlyphSample): Ends | null {
  if (!/^\p{Script=Cyrillic}+$/u.test(g.text)) return null;
  const known = anchors.get(canvas);
  if (known) return known;
  const { width: w, height: h } = canvas;
  const pixels = canvas.getContext('2d')!.getImageData(0, 0, w, h).data;
  const base = h * g.baselineRatio;
  const unit = g.refXHeightPx;
  const alpha = (x: number, y: number) =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : pixels[(y*w+x)*4+3];
  let left = Infinity, right = Infinity;
  const start = {x:0, y:0}, end = {x:0, y:0};
  for (let y = Math.max(0, Math.floor(base-unit*.86)); y < Math.min(h, base); y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha(x,y);
      if (a < 80) continue;
      const support = alpha(x-1,y)+alpha(x+1,y)+alpha(x,y-1)+alpha(x,y+1);
      if (support < 190) continue;
      const cost = (1-(a*2+support)/1530)*unit*.25;
      const entry = x+cost+.26*Math.abs(y-base+unit*.36);
      const exit = w-x+cost+.4*Math.abs(y-base+unit*.16);
      if (entry < left) { left=entry; start.x=x+.5; start.y=y+.5-base; }
      if (exit < right) { right=exit; end.x=x+.5; end.y=y+.5-base; }
    }
  }
  if (!Number.isFinite(left)) return null;
  const result = {start,end};
  anchors.set(canvas,result);
  return result;
}

export function penLink(ctx: CanvasRenderingContext2D, a:Point, b:Point, height:number,
  ink:string, opacity:number, join:number) {
  const dx = b.x-a.x;
  if (join<=0 || dx < -height*.12 || dx>height*.78 || Math.abs(a.y-b.y)>height*.93) return;
  const bend = Math.max(0, Math.min(dx*.24, height*.095));
  ctx.save();
  ctx.globalAlpha = Math.min(1,join*opacity);
  ctx.lineWidth = height*.103;
  ctx.lineCap = 'round';
  ctx.strokeStyle = ink;
  ctx.beginPath();
  ctx.moveTo(a.x,a.y);
  ctx.bezierCurveTo(a.x+dx*.4,a.y+bend,b.x-dx*.37,b.y+bend,b.x,b.y);
  ctx.stroke();
  ctx.restore();
}
