import type { GlyphSample } from '../handwriting-bank/types';

type Point = { x: number; y: number };
type Ends = { start: Point; end: Point };
const anchors = new WeakMap<HTMLCanvasElement, Ends>();

/** Find the outer ink within the letter body, excluding loops, dots and padding. */
export function measureEnds(canvas: HTMLCanvasElement, g: GlyphSample): Ends | null {
  if (!/^\p{Script=Cyrillic}+$/u.test(g.text)) return null;
  const known = anchors.get(canvas);
  if (known) return known;
  const { width: w, height: h } = canvas;
  const pixels = canvas.getContext('2d')!.getImageData(0,0,w,h).data;
  const base = h * g.baselineRatio;
  const unit = g.refXHeightPx;
  let l = Infinity, r = Infinity;
  const start = {x:0, y:0}, end = {x:0, y:0};
  for (let y=Math.max(0,Math.floor(base-unit*.86)); y<Math.min(h,base+unit*.02); y++) {
    for (let x=0; x<w; x++) {
      if (pixels[(y*w+x)*4+3] < 90) continue;
      const cost = .28*Math.abs(y-base+unit*.24);
      if (x+cost<l) { l=x+cost; start.x=x+.5; start.y=y+.5-base; }
      if (w-x+cost<r) { r=w-x+cost; end.x=x+.5; end.y=y+.5-base; }
    }
  }
  if (!Number.isFinite(l)) return null;
  const result = {start,end};
  anchors.set(canvas,result);
  return result;
}

export function penLink(ctx: CanvasRenderingContext2D, a:Point, b:Point, height:number,
  ink:string, opacity:number, join:number) {
  const dx = b.x-a.x;
  if (join<=0 || dx<height*.018 || dx>height*.52 || Math.abs(a.y-b.y)>height*.62) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1,join*opacity*.89);
  ctx.lineWidth = height*.074;
  ctx.lineCap = 'round';
  ctx.strokeStyle = ink;
  ctx.beginPath();
  ctx.moveTo(a.x,a.y);
  ctx.bezierCurveTo(a.x+dx*.4,a.y+dx*.24,b.x-dx*.37,b.y+dx*.26,b.x,b.y);
  ctx.stroke();
  ctx.restore();
}
