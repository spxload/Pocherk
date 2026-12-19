const cache = new WeakMap();
const clip = (x, l, h) => Math.max(l, Math.min(h, x));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
// Quarter-pixel samples [4*x,4*y,4*radius,opacity] are optional.
// Use the PNG renderer for the entire word when data is missing or unsupported.
const checked = new WeakMap();
export function supported(g) {
  if (!g?.penPaths || g.refXHeightPx !== 40) return false;
  if (checked.has(g)) return checked.get(g);
  let count = 0;
  const ok =
    [g.width, g.height].every((v) => Number.isInteger(v) && v > 0 && v <= 1536) &&
    Number.isFinite(g.baselineRatio) &&
    g.baselineRatio >= 0 &&
    g.baselineRatio <= 1 &&
    [g.leftBearing ?? 0, g.rightBearing ?? 0].every((x) => Number.isFinite(x) && Math.abs(x) <= 4) &&
    Array.isArray(g.penPaths) &&
    g.penPaths.length > 0 &&
    g.penPaths.length <= 100 &&
    g.penPaths.every(
      (s) =>
        Array.isArray(s) &&
        s.length > 0 &&
        (count += s.length) <= 20000 &&
        s.every(
          (p, i) =>
            Array.isArray(p) &&
            p.length === 4 &&
            p.every(Number.isFinite) &&
            p[0] >= 0 &&
            p[0] < 4 * g.width &&
            p[1] >= 0 &&
            p[1] < 4 * g.height &&
            p[2] > 0 &&
            p[2] <= 16 &&
            p[3] >= 0 &&
            p[3] <= 255 &&
            (!i || Math.hypot(p[0] - s[i - 1][0], p[1] - s[i - 1][1]) <= 16),
        ),
    );
  checked.set(g, ok);
  return ok;
}
// Keep the best supported anchor per height band on each side.
function model(g) {
  if (cache.has(g)) return cache.get(g);
  const base = g.height * g.baselineRatio;
  const paths = g.penPaths
    .map((s) => s.map(([x, y, r, a]) => ({ x: x / 4, y: y / 4 - base, r: r / 4, a })))
    .sort((a, b) => b.length - a.length);
  const main = paths[0],
    letters = /^[а-яё]+$/i.test(g.text) ? 1 : /^[a-z]+$/i.test(g.text) ? 2 : 0;
  const edges = [[], []];
  if (letters)
    for (let side = 0; side < 2; side++) {
      const sign = side ? 1 : -1,
        slots = new Map();
      let edge = -Infinity;
      for (const p of main) if (p.y >= -40 && p.y < 4) edge = Math.max(edge, p.x * sign);
      for (let i = 0; i < main.length; i++) {
        const p = main[i],
          offset = edge - sign * p.x;
        if (p.y < -42 || p.y > 5 || offset > 9) continue;
        const key = Math.floor((5 - p.y) / 12);
        const score =
          offset +
          Math.min(6, Math.min(i, main.length - 1 - i) * 0.19) +
          Math.abs(p.y + (side ? 6 : 14)) * 0.057;
        if (!slots.has(key) || slots.get(key).score > score) slots.set(key, { i, score });
      }
      edges[side] = [...slots.values()];
    }
  const m = { paths, edges, letters, base, txt: g.text };
  cache.set(g, m);
  return m;
}
export function place(g, x, y, sx, sy, angle, alpha, above, below) {
  const m = model(g),
    cs = Math.cos(angle),
    sn = Math.sin(angle);
  const top = Math.min(1, (above / sy - 40) / Math.max(1, m.base - 40)),
    bottom = Math.min(1, below / sy / Math.max(1, g.height - m.base));
  const paths = m.paths.map((s) =>
    s.map((p) => {
      const u = p.x * sx,
        v = sy * (p.y > 0 ? p.y * bottom : p.y < -40 ? -40 + (p.y + 40) * top : p.y);
      return { x: x + cs * u - sn * v, y: y + sn * u + cs * v, r: p.r * sy, a: p.a * alpha };
    }),
  );
  return { ...m, paths, main: paths[0] };
}
function slope(s, i, exit) {
  const p = s[i],
    d = exit ? -1 : 1;
  let q = s[clip(i + d * 12, 0, s.length - 1)];
  if (dist(p, q) < 2) q = s[clip(i - d * 12, 0, s.length - 1)];
  return clip((q.y - p.y) / (q.x - p.x || 0.001), -2.4, 2.4);
}
function boundary(s, side) {
  const a = new Float32Array(125).fill(-Infinity);
  for (const p of s.paths.flat())
    if (p.y >= -60 && p.y <= 60) {
      const k = Math.round(p.y) + 62;
      for (let j = k - 2; j <= k + 2; j++) a[j] = Math.max(a[j], side * p.x);
    }
  return a;
}
function options(l, r, strength) {
  const choices = [{ cost: 18 * strength, pts: [], first: 0, last: 0 }];
  if (!strength || !l.letters || l.letters !== r.letters || !/^\p{Ll}/u.test(r.txt)) return choices;
  choices[0].eligible = true;
  const L = boundary(l, 1),
    R = boundary(r, -1);
  for (const ea of l.edges[1])
    for (const eb of r.edges[0]) {
      const a = l.main[ea.i],
        b = r.main[eb.i],
        dx = b.x - a.x,
        dy = b.y - a.y;
      if (dx < 0.3 || dx > 37 || Math.abs(dy) > 39) continue;
      const s = slope(l.main, ea.i, true),
        t = slope(r.main, eb.i, false);
      let best = 18,
        win;
      for (const [k, bend] of [
        [0.34, 0],
        [0.22, 3.6],
        [0.25, -3],
        [0.12, 0],
      ]) {
        const h = Math.min(10, k * dx),
          y1 = clip(a.y + h * s + bend, -44, 6),
          y2 = clip(b.y - h * t + bend, -44, 6);
        let cost =
          (ea.score + eb.score) * 0.7 + Math.abs(dy) * 0.22 + dx * 0.26 + Math.abs(bend) * 0.38;
        const points = [a],
          n = Math.max(6, Math.ceil(Math.hypot(dx, dy) * 1.2));
        let prev = Math.atan(s),
          valid = true;
        for (let j = 1; j <= n; j++) {
          const u = j / n,
            v = 1 - u,
            c = 3 * v * v * u,
            d = 3 * v * u * u;
          const x = a.x + (d + u * u * u) * dx + (c - d) * h,
            y = v * v * v * a.y + c * y1 + d * y2 + u * u * u * b.y;
          const row = Math.round(y) + 62;
          if ((L[row] > x + 1.8 && x - a.x > 2) || (R[row] > -x + 1.8 && b.x - x > 2)) {
            valid = false;
            break;
          }
          const last = points[j - 1],
            angle = Math.atan2(y - last.y, x - last.x);
          cost += 2.6 * (angle - prev) ** 2;
          prev = angle;
          points.push({
            x,
            y,
            r: (v * a.r + u * b.r) * (1 - 0.19 * 4 * u * v),
            a: (v * a.a + u * b.a) * (1 - 0.06 * 4 * u * v),
            link: true,
          });
        }
        cost += 2.6 * (prev - Math.atan(t)) ** 2;
        if (valid && cost < best) {
          best = cost;
          win = {
            eligible: true,
            cost,
            pts: points,
            first: ea.i,
            last: eb.i,
            kind: bend > 0 ? 'дуга вниз' : bend < 0 ? 'дуга вверх' : k < 0.2 ? 'короткая' : 'плавная',
          };
        }
      }
      if (win) choices.push(win);
    }
  return choices;
}
// Joint optimization across each word. Penalize abrupt height changes and retracing.
export function plan(word, strength = 1) {
  const none = { pts: [], sum: 0 };
  let layer = [none];
  for (let i = 1; i < word.length; i++) {
    const next = options(word[i - 1], word[i], strength);
    for (const z of next) {
      z.sum = Infinity;
      for (const p of layer) {
        let c = p.sum + z.cost;
        if (p.pts.length && z.pts.length) {
          const s = word[i - 1].main;
          c +=
            0.07 * Math.abs(s[p.last].y - s[z.first].y) +
            4 * (1 - Math.abs(z.first - p.last) / s.length);
        }
        if (c < z.sum) {
          z.sum = c;
          z.prev = p;
        }
      }
    }
    layer = next;
  }
  const links = [];
  for (let p = layer.reduce((a, b) => (a.sum < b.sum ? a : b)); p.prev; p = p.prev) links.unshift(p);
  for (const l of links) delete l.prev;
  const runs = [],
    extras = [];
  let run = [];
  for (let i = 0; i < word.length; i++) {
    const g = word[i],
      s = g.main,
      pre = links[i - 1],
      post = links[i];
    let a = pre?.pts.length ? pre.last : 0,
      b = post?.pts.length ? post.first : s.length - 1;
    if (!pre?.pts.length && post?.pts.length) a = b < s.length / 2 ? s.length - 1 : 0;
    if (pre?.pts.length && !post?.pts.length) b = a < s.length / 2 ? s.length - 1 : 0;
    const reverse = a > b;
    if (reverse) {
      a = s.length - 1 - a;
      b = s.length - 1 - b;
    }
    const line = reverse ? s.slice().reverse() : s;
    const tail = line.length - 1 - b;
    // Retrace short stubs in both directions without jumping across a loop.
    if (a > 0 && a <= 16) run.push(...line.slice(0, a + 1).reverse(), ...line.slice(1, a));
    else if (a > 0) extras.push(line.slice(0, a + 1));
    run.push(...line.slice(a, b + 1));
    if (tail > 0 && tail <= 16) run.push(...line.slice(b + 1), ...line.slice(b, -1).reverse());
    else if (tail > 0) extras.push(line.slice(b));
    extras.push(...g.paths.slice(1));
    if (post?.pts.length) run.push(...post.pts);
    else {
      runs.push(run, ...extras.splice(0));
      run = [];
    }
  }
  return { runs, links, text: word.map((g) => g.txt).join('') };
}
const surfaces = new Map();
export function ink(ctx, route, unit, color) {
  // Supersample at a fixed resolution. Max opacity avoids dark seams at crossings.
  const points = route.runs.flat();
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y);
    y1 = Math.max(y1, p.y);
  }
  if (!points.length) return;
  x0 = Math.floor(x0) - 6;
  y0 = Math.floor(y0) - 6;
  const W = Math.ceil(x1 - x0 + 6) * 2,
    H = Math.ceil(y1 - y0 + 6) * 2;
  if (W > 12000 || H > 4096 || W * H > 4500000) return false;
  const key = W + 'x' + H;
  let brush = surfaces.get(key);
  if (!brush) {
    brush = document.createElement('canvas');
    brush.width = W;
    brush.height = H;
    if (W * H < 750000) {
      if (surfaces.size >= 8) surfaces.delete(surfaces.keys().next().value);
      surfaces.set(key, brush);
    }
  }
  const c = brush.getContext('2d'),
    data = c.createImageData(W, H),
    buf = data.data;
  const rgb = parseInt(color.slice(1), 16);
  function dot(x, y, r, a) {
    x = (x - x0) * 2;
    y = (y - y0) * 2;
    r *= 2;
    for (let v = Math.floor(y - r); v <= y + r + 1; v++)
      for (let u = Math.floor(x - r); u <= x + r + 1; u++) {
        const j = 4 * (v * W + u),
          f = a * Math.min(1, r + 0.45 - Math.sqrt((u - x) ** 2 + (v - y) ** 2));
        if (f > buf[j + 3]) {
          buf[j] = rgb >> 16;
          buf[j + 1] = (rgb >> 8) & 255;
          buf[j + 2] = rgb & 255;
          buf[j + 3] = f;
        }
      }
  }
  for (const s of route.runs) {
    let last;
    for (const p of s) {
      if (last) {
        const n = Math.ceil(dist(last, p) / 0.95);
        for (let j = 1; j < n; j++)
          dot(last.x + ((p.x - last.x) * j) / n, last.y + ((p.y - last.y) * j) / n, p.r, p.a);
      }
      dot(p.x, p.y, p.r, p.a);
      last = p;
    }
  }
  c.clearRect(0, 0, W + 6, H + 6);
  c.putImageData(data, 0, 0);
  ctx.drawImage(brush, 0, 0, W, H, x0 * unit, y0 * unit, (W * unit) / 2, (H * unit) / 2);
  return true;
}
