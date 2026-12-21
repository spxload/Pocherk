import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import type {
  GlyphPosition,
  GlyphSample,
  HandwritingBank,
  MatchedToken,
} from '../handwriting-bank/types';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import {
  canonicalizePenStroke,
  placeCanonicalTrajectoryGlyph,
  planTrajectoryRoute,
  simulateLinkVelocityAndPressure,
  type CanonicalPlannedRoute,
  type CanonicalTrajectoryPoint,
} from './trajectoryRoute';
import {
  inspectRoutedWordQuality,
  measureSeamPixelConnectivity,
  repairWordRouteWithRollback,
  MAX_CHEAP_ROUTE_RETRIES,
} from './wordQualityCheck';
import {
  classifyGlyphDescender,
  extractEdgeAnchorsForSide,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
} from './trajectorySpacing';

type RawPt = [number, number, number, number];

function interpolateStroke(
  anchors: Array<[number, number]>,
  stepPx = 2.0,
  radiusPx = 1.5,
  alpha = 235
): RawPt[] {
  const out: RawPt[] = [];
  const rq = Math.round(radiusPx * 4);
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0] = anchors[i];
    const [x1, y1] = anchors[i + 1];
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / stepPx));
    for (let s = 0; s <= steps; s++) {
      if (i > 0 && s === 0) continue;
      const t = s / steps;
      out.push([
        Math.round((x0 + (x1 - x0) * t) * 4),
        Math.round((y0 + (y1 - y0) * t) * 4),
        rq,
        alpha,
      ]);
    }
  }
  return out;
}

function exactLinearStroke(
  anchors: Array<[number, number, number?, number?]>,
  maxStepQuarterPx = 12
): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0, r0 = 6, a0 = 235] = anchors[i];
    const [x1, y1, r1 = 6, a1 = 235] = anchors[i + 1];
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / maxStepQuarterPx));
    for (let k = 0; k <= steps; k++) {
      if (i > 0 && k === 0) continue;
      const t = k / steps;
      out.push([
        x0 + (x1 - x0) * t,
        y0 + (y1 - y0) * t,
        r0 + (r1 - r0) * t,
        a0 + (a1 - a0) * t,
      ]);
    }
  }
  return out;
}

function dup2xPath(path: RawPt[]): RawPt[] {
  const out: RawPt[] = [];
  for (const p of path) {
    out.push([p[0], p[1], p[2], p[3]], [p[0], p[1], p[2], p[3]]);
  }
  return out;
}

function midpointsPath(path: RawPt[]): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < path.length; i++) {
    out.push([...path[i]] as RawPt);
    if (i + 1 < path.length) {
      const a = path[i];
      const b = path[i + 1];
      out.push([
        (a[0] + b[0]) * 0.5,
        (a[1] + b[1]) * 0.5,
        (a[2] + b[2]) * 0.5,
        (a[3] + b[3]) * 0.5,
      ]);
    }
  }
  return out;
}

function unevenNearAnchorPath(path: RawPt[], denseIndices: number[]): RawPt[] {
  const out: RawPt[] = [];
  const denseSet = new Set(denseIndices);
  for (let i = 0; i < path.length; i++) {
    out.push([...path[i]] as RawPt);
    if (i + 1 < path.length && denseSet.has(i)) {
      const a = path[i];
      const b = path[i + 1];
      for (let k = 1; k <= 10; k++) {
        const t = k / 11;
        out.push([
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
          a[3] + (b[3] - a[3]) * t,
        ]);
      }
    }
  }
  return out;
}

function makeTrajGlyph(
  id: string,
  text: string,
  penPaths: RawPt[][],
  opts?: {
    width?: number;
    height?: number;
    baselineRatio?: number;
    refXHeightPx?: number;
    position?: GlyphPosition;
    kind?: GlyphSample['kind'];
  }
): GlyphSample {
  return {
    id,
    text,
    kind: opts?.kind ?? 'char',
    position: opts?.position ?? 'any',
    alphaPngDataUrl: '',
    width: opts?.width ?? 40,
    height: opts?.height ?? 120,
    baselineRatio: opts?.baselineRatio ?? 80 / 120,
    refXHeightPx: opts?.refXHeightPx ?? 40,
    leftBearing: 0,
    rightBearing: 0,
    createdAt: 1700000000000,
    penPaths,
  };
}

function makeToken(
  text: string,
  glyph: GlyphSample,
  position: GlyphPosition = 'mid'
): MatchedToken {
  return {
    text,
    kind: glyph.kind,
    position,
    glyph,
  };
}

function makeBank(
  glyphs: GlyphSample[],
  opts?: { id?: string; cursiveJoin?: number; useTrajectories?: boolean; xHeightMm?: number }
): HandwritingBank {
  return {
    id: opts?.id ?? 'pkg11-15-bank',
    name: 'Package 11-15 Synthetic Bank',
    updatedAt: 1700000000000,
    glyphs,
    useTrajectories: opts?.useTrajectories ?? true,
    sourceSampleNames: [],
    verificationHistory: [],
    style: {
      slantDeg: 0,
      xHeightMm: opts?.xHeightMm ?? 4.0,
      widthScale: 1.0,
      letterSpacing: 0.0,
      wordSpacing: 0.85,
      lineHeightMultiplier: 1.0,
      inkDensity: 0.9,
      strokeWeight: 1.0,
      baselineWaveMm: 0,
      wordTiltJitterDeg: 0,
      fatigueAmount: 0,
      mistakeRate: 0,
      cursiveJoin: opts?.cursiveJoin ?? 0.9,
      inkColorHex: '#1b3a6b',
      fallbackFontFamily: 'Caveat',
    },
  };
}

/** Rasterizes a planned trajectory route onto an in-memory RGBA buffer for pixel connectivity checks. */
function rasterizeRouteToRgba(
  route: CanonicalPlannedRoute,
  width: number,
  height: number,
  offsetX: number,
  offsetY: number,
  scale = 2,
  extraStrokes?: Array<{ x0: number; y0: number; x1: number; y1: number; r: number }>
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  // Fill white background
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }

  const stampDisk = (cx: number, cy: number, rad: number, darkness = 0.88) => {
    const r = Math.max(0.8, rad);
    const x0 = Math.max(0, Math.floor(cx - r - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + r + 1));
    const y0 = Math.max(0, Math.floor(cy - r - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + r + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= r) {
          const cov = Math.min(1, (r - d + 0.5) * darkness);
          const idx = (y * width + x) * 4;
          const v = Math.round(255 * (1 - cov));
          if (v < rgba[idx]) {
            rgba[idx] = v;
            rgba[idx + 1] = v;
            rgba[idx + 2] = Math.min(255, v + 30);
          }
        }
      }
    }
  };

  const drawSeg = (x0: number, y0: number, x1: number, y1: number, r0: number, r1: number) => {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist * 2));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      stampDisk(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, r0 + (r1 - r0) * t);
    }
  };

  for (const run of route.runs) {
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1];
      const b = run[i];
      drawSeg(
        (a.x + offsetX) * scale,
        (a.y + offsetY) * scale,
        (b.x + offsetX) * scale,
        (b.y + offsetY) * scale,
        a.r * scale,
        b.r * scale
      );
    }
  }
  if (extraStrokes) {
    for (const st of extraStrokes) {
      drawSeg(
        (st.x0 + offsetX) * scale,
        (st.y0 + offsetY) * scale,
        (st.x1 + offsetX) * scale,
        (st.y1 + offsetY) * scale,
        st.r * scale,
        st.r * scale
      );
    }
  }
  return rgba;
}

// ============================================================================
// №11 · Одинаковый след пера при разной плотности точек
// ============================================================================

test('Task #11 §1: Review #10 «и–н» 4 density variants, 3 extra controls, contour-order invariance, and extractEdgeAnchorsForSide parity', () => {
  // Exact Review #10 «и–н» geometry in raw 4x coordinates (yBase = 80 -> yRaw = 320)
  const iRaw: RawPt[] = [
    [32, 192, 6, 235],
    [32, 288, 6, 235],
    [128, 192, 6, 235],
    [128, 288, 6, 235],
  ];
  const nRaw: RawPt[] = [
    [32, 192, 6, 235],
    [32, 288, 6, 235],
    [32, 240, 6, 235],
    [128, 240, 6, 235],
    [128, 192, 6, 235],
    [128, 288, 6, 235],
  ];

  const variants: Array<{ name: string; iP: RawPt[]; nP: RawPt[] }> = [
    { name: 'orig', iP: iRaw, nP: nRaw },
    { name: 'dup2x', iP: dup2xPath(iRaw), nP: dup2xPath(nRaw) },
    { name: 'midpoints', iP: midpointsPath(iRaw), nP: midpointsPath(nRaw) },
    {
      name: 'uneven-near-anchor',
      iP: unevenNearAnchorPath(iRaw, [2]),
      nP: unevenNearAnchorPath(nRaw, [0, 1]),
    },
  ];

  const results = variants.map(({ name, iP, nP }) => {
    const gI = makeTrajGlyph(`i-${name}`, 'и', [iP]);
    const gN = makeTrajGlyph(`n-${name}`, 'н', [nP]);
    const pI = placeCanonicalTrajectoryGlyph(gI, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
    const pN = placeCanonicalTrajectoryGlyph(gN, 40, 0, 1, 1, 0, 1, 60, 40, 'end');
    const route = planTrajectoryRoute([pI, pN], 0.9);
    const link = route.links[0];
    // Verify extractEdgeAnchorsForSide matches canonical edges exactly
    const sideRight = extractEdgeAnchorsForSide(pI.main, pI.mainCumArc, 1);
    const sideLeft = extractEdgeAnchorsForSide(pN.main, pN.mainCumArc, 0);
    return { name, link, pI, pN, sideRight, sideLeft };
  });

  const base = results[0];
  assert.ok(base.link.pts.length > 0, 'Review #10 «и–н» orig must link');

  let maxAnchorShiftU = 0;
  for (const r of results) {
    assert.ok(r.link.pts.length > 0, `Variant ${r.name} must keep the link (no density breakage)`);
    const fromShift = Math.hypot(
      r.link.pts[0].x - base.link.pts[0].x,
      r.link.pts[0].y - base.link.pts[0].y
    );
    const toShift = Math.hypot(
      r.link.pts[r.link.pts.length - 1].x - base.link.pts[base.link.pts.length - 1].x,
      r.link.pts[r.link.pts.length - 1].y - base.link.pts[base.link.pts.length - 1].y
    );
    maxAnchorShiftU = Math.max(maxAnchorShiftU, fromShift, toShift);
    assert.ok(
      fromShift <= 0.5 && toShift <= 0.5,
      `Variant ${r.name} anchor shift exceeded 0.5u: from=${fromShift.toFixed(4)}, to=${toShift.toFixed(4)}`
    );
    assert.ok(
      Math.abs(r.link.cost - base.link.cost) <= 0.05,
      `Variant ${r.name} link cost drifted: ${r.link.cost} vs ${base.link.cost}`
    );
    // extractEdgeAnchorsForSide parity with canonical edges
    assert.equal(r.sideRight.length, base.sideRight.length);
    assert.equal(r.sideLeft.length, base.sideLeft.length);
    for (let k = 0; k < r.sideRight.length; k++) {
      assert.ok(
        Math.hypot(r.sideRight[k].x - base.sideRight[k].x, r.sideRight[k].y - base.sideRight[k].y) <=
          0.5
      );
    }
  }
  assert.ok(maxAnchorShiftU <= 0.5, `Expected max anchor shift <= 0.5u, got ${maxAnchorShiftU}`);

  // Extra control 1: guaranteed smooth join invariant to density
  const smL = exactLinearStroke([[24, 288], [40, 192], [112, 192], [136, 288]]);
  const smR = exactLinearStroke([[24, 288], [48, 192], [112, 192], [136, 288]]);
  const pSmOrig = planTrajectoryRoute(
    [
      placeCanonicalTrajectoryGlyph(makeTrajGlyph('smL-0', 'а', [smL]), 0, 0, 1, 1, 0, 1, 60, 40),
      placeCanonicalTrajectoryGlyph(makeTrajGlyph('smR-0', 'н', [smR]), 40, 0, 1, 1, 0, 1, 60, 40),
    ],
    0.9
  );
  const pSmDense = planTrajectoryRoute(
    [
      placeCanonicalTrajectoryGlyph(
        makeTrajGlyph('smL-d', 'а', [dup2xPath(midpointsPath(smL))]),
        0,
        0,
        1,
        1,
        0,
        1,
        60,
        40
      ),
      placeCanonicalTrajectoryGlyph(
        makeTrajGlyph('smR-d', 'н', [dup2xPath(midpointsPath(smR))]),
        40,
        0,
        1,
        1,
        0,
        1,
        60,
        40
      ),
    ],
    0.9
  );
  assert.ok(pSmOrig.links[0].pts.length > 0 && pSmDense.links[0].pts.length > 0);
  assert.ok(
    Math.hypot(
      pSmOrig.links[0].pts[0].x - pSmDense.links[0].pts[0].x,
      pSmOrig.links[0].pts[0].y - pSmDense.links[0].pts[0].y
    ) <= 0.5
  );

  // Extra control 2: intentional pen lift (large gap > 37u) stays lifted across densities
  const liftOrig = planTrajectoryRoute(
    [
      placeCanonicalTrajectoryGlyph(makeTrajGlyph('lfL-0', 'а', [smL]), 0, 0, 1, 1, 0, 1, 60, 40),
      placeCanonicalTrajectoryGlyph(makeTrajGlyph('lfR-0', 'н', [smR]), 90, 0, 1, 1, 0, 1, 60, 40),
    ],
    0.9
  );
  const liftDense = planTrajectoryRoute(
    [
      placeCanonicalTrajectoryGlyph(
        makeTrajGlyph('lfL-d', 'а', [dup2xPath(smL)]),
        0,
        0,
        1,
        1,
        0,
        1,
        60,
        40
      ),
      placeCanonicalTrajectoryGlyph(
        makeTrajGlyph('lfR-d', 'н', [midpointsPath(smR)]),
        90,
        0,
        1,
        1,
        0,
        1,
        60,
        40
      ),
    ],
    0.9
  );
  assert.equal(liftOrig.links[0].pts.length, 0, 'Intentional lift must stay lifted');
  assert.equal(liftDense.links[0].pts.length, 0, 'Intentional lift must stay lifted on dense points');

  // Extra control 3: main stroke + densely-sampled short 6u dash (121 points!) -> dash must NEVER hijack `main`
  // Also test reversed contour ordering [dash, main] vs [main, dash]!
  const shortDenseDash: RawPt[] = [];
  for (let k = 0; k <= 120; k++) {
    shortDenseDash.push([48 + (24 * k) / 120, 140, 6, 235]); // 6u long horizontal dash above letter
  }
  const mainWithDashA = makeTrajGlyph('t-dash-a', 'т', [iRaw, shortDenseDash]);
  const mainWithDashB = makeTrajGlyph('t-dash-b', 'т', [shortDenseDash, iRaw]);
  const placedA = placeCanonicalTrajectoryGlyph(mainWithDashA, 0, 0, 1, 1, 0, 1, 60, 40);
  const placedB = placeCanonicalTrajectoryGlyph(mainWithDashB, 0, 0, 1, 1, 0, 1, 60, 40);
  assert.ok(placedA.mainTotalArc > 40, 'Main stroke must be selected by arc length, not point count');
  assert.ok(
    Math.abs(placedA.mainTotalArc - placedB.mainTotalArc) < 1e-4,
    'Contour order must not change main stroke selection'
  );
  const placedNext = placeCanonicalTrajectoryGlyph(
    makeTrajGlyph('n-after-dash', 'н', [nRaw]),
    40,
    0,
    1,
    1,
    0,
    1,
    60,
    40
  );
  const routeA = planTrajectoryRoute([placedA, placedNext], 0.9);
  const routeB = planTrajectoryRoute([placedB, placedNext], 0.9);
  assert.ok(routeA.links[0].pts.length > 0 && routeB.links[0].pts.length > 0);
  assert.equal(routeA.runs.length, routeB.runs.length, 'Auxiliary short dash must be preserved identically');
});

test('Task #11 §2: Canonical collapse preserves corners, curves, pressure/opacity extrema, loops, and separate strokes without mutating GlyphSample', () => {
  // 1) Exact 1-parameter collinear subdivision collapses cleanly
  const linearPts: CanonicalTrajectoryPoint[] = [
    { x: 0, y: 0, r: 1.0, a: 200 },
    { x: 5, y: 0, r: 1.25, a: 210 },
    { x: 10, y: 0, r: 1.5, a: 220 },
    { x: 15, y: 0, r: 1.75, a: 230 },
    { x: 20, y: 0, r: 2.0, a: 240 },
  ];
  const collapsedLinear = canonicalizePenStroke(linearPts);
  assert.equal(collapsedLinear.length, 2, 'Exact 4-channel linear subdivisions must collapse to endpoints');

  // 2) Pressure peak (r extremum) on a straight geometric segment MUST be preserved!
  const pressurePeak: CanonicalTrajectoryPoint[] = [
    { x: 0, y: 0, r: 1.0, a: 230 },
    { x: 10, y: 0, r: 2.4, a: 230 },
    { x: 20, y: 0, r: 1.0, a: 230 },
  ];
  assert.equal(
    canonicalizePenStroke(pressurePeak).length,
    3,
    'Pressure extremum along straight line must never be collapsed'
  );

  // 3) Opacity dip (a extremum) MUST be preserved!
  const alphaDip: CanonicalTrajectoryPoint[] = [
    { x: 0, y: 0, r: 1.5, a: 240 },
    { x: 10, y: 0, r: 1.5, a: 150 },
    { x: 20, y: 0, r: 1.5, a: 240 },
  ];
  assert.equal(
    canonicalizePenStroke(alphaDip).length,
    3,
    'Opacity extremum along straight line must never be collapsed'
  );

  // 4) Corner & closed loop MUST be preserved!
  const loopPts: CanonicalTrajectoryPoint[] = [
    { x: 10, y: -10, r: 1.5, a: 235 },
    { x: 20, y: -20, r: 1.5, a: 235 },
    { x: 30, y: -10, r: 1.5, a: 235 },
    { x: 20, y: 0, r: 1.5, a: 235 },
    { x: 10, y: -10, r: 1.5, a: 235 },
  ];
  assert.equal(canonicalizePenStroke(loopPts).length, 5, 'Loop vertices must remain intact');

  // 5) Input GlyphSample must never be mutated
  const origRaw: RawPt[] = [
    [24, 288, 6, 235],
    [24, 288, 6, 235],
    [80, 192, 6, 235],
    [136, 288, 6, 235],
  ];
  const snapshotBefore = JSON.stringify(origRaw);
  const g = makeTrajGlyph('immut-g', 'л', [origRaw]);
  placeCanonicalTrajectoryGlyph(g, 0, 0, 1, 1, 0, 1, 60, 40);
  assert.equal(JSON.stringify(g.penPaths), JSON.stringify([JSON.parse(snapshotBefore)]));
  assert.equal(g.id, 'immut-g');
  assert.equal(g.width, 40);
});

test('Task #11 §3: Internal joins in «рука», «курс», «ждут», «нарушение», «щука», «слуха» stay density-invariant (cold & warm cache)', () => {
  const shapes: Record<string, Array<[number, number]>> = {
    а: [[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]],
    д: [[8, 72], [12, 48], [26, 48], [24, 72], [22, 92], [34, 72]],
    е: [[6, 62], [18, 48], [26, 56], [14, 72], [34, 72]],
    ж: [[6, 48], [16, 72], [20, 48], [24, 72], [34, 48], [34, 72]],
    и: [[6, 48], [8, 72], [26, 48], [28, 72], [34, 72]],
    к: [[6, 48], [8, 72], [18, 56], [28, 48], [20, 62], [34, 72]],
    л: [[6, 72], [18, 48], [28, 72], [34, 72]],
    н: [[6, 48], [8, 72], [8, 60], [28, 60], [28, 48], [30, 72], [34, 72]],
    р: [[6, 72], [10, 48], [10, 92], [12, 52], [28, 52], [28, 72], [34, 72]],
    с: [[28, 50], [12, 50], [8, 62], [14, 72], [34, 72]],
    т: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [32, 72]],
    у: [[6, 48], [10, 72], [26, 48], [24, 92], [16, 90], [34, 72]],
    х: [[6, 48], [28, 72], [26, 48], [8, 72], [34, 72]],
    ш: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [32, 72]],
    щ: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [32, 72], [34, 82]],
  };

  const buildBankForDensity = (mode: 'orig' | 'dup2x' | 'midpoints') => {
    const glyphs: GlyphSample[] = [];
    for (const [ch, pts] of Object.entries(shapes)) {
      const base = exactLinearStroke(
        pts.map(([x, y]) => [x * 4, y * 4, 6, 235] as [number, number, number, number]),
        12
      );
      const path = mode === 'orig' ? base : mode === 'dup2x' ? dup2xPath(base) : midpointsPath(base);
      glyphs.push(makeTrajGlyph(`${ch}-${mode}`, ch, [path]));
    }
    return makeBank(glyphs, { id: `words-${mode}`, cursiveJoin: 0.9 });
  };

  const bankOrig = buildBankForDensity('orig');
  const bankDup = buildBankForDensity('dup2x');
  const bankMid = buildBankForDensity('midpoints');
  const words = ['рука', 'курс', 'ждут', 'нарушение', 'щука', 'слуха'];

  for (const w of words) {
    const runWord = (bank: HandwritingBank) => {
      const tokens: MatchedToken[] = [...w].map((ch, idx) => {
        const g = bank.glyphs.find((x) => x.text === ch)!;
        const pos: GlyphPosition = idx === 0 ? 'start' : idx === w.length - 1 ? 'end' : 'mid';
        return makeToken(ch, g, pos);
      });
      const opt = optimizeWordTrajectorySpacing({
        tokens,
        bank,
        enableCodexEngine: true,
        xHeightMm: 4.0,
        widthScale: 1.0,
        letterSpacing: 0,
        lineStepMm: 5.0,
      });
      const geom = placeTrajectoryWord({
        glyphs: opt.resolvedGlyphs,
        shiftsXHeight: opt.shiftsXHeight,
        xHeightMm: 4.0,
        widthScale: 1.0,
        letterSpacing: 0,
        lineStepMm: 5.0,
        wordScale: 1.0,
      });
      return {
        opt,
        route: planTrajectoryRoute(geom.placed, 0.9, opt.routeOverrides),
      };
    };

    const rOrigCold = runWord(bankOrig);
    const rOrigWarm = runWord(bankOrig);
    const rDup = runWord(bankDup);
    const rMid = runWord(bankMid);

    assert.equal(rOrigWarm.opt.cacheHit, true, `Warm cache hit expected on «${w}»`);
    assert.equal(rOrigCold.route.links.length, rDup.route.links.length);
    assert.equal(rOrigCold.route.links.length, rMid.route.links.length);

    for (let i = 0; i < rOrigCold.route.links.length; i++) {
      const a = rOrigCold.route.links[i];
      const b = rDup.route.links[i];
      const c = rMid.route.links[i];
      assert.equal(a.pts.length > 0, b.pts.length > 0, `«${w}» pair ${i} dup2x link parity`);
      assert.equal(a.pts.length > 0, c.pts.length > 0, `«${w}» pair ${i} midpoints link parity`);
      if (a.pts.length > 0) {
        const shiftDup = Math.max(
          Math.hypot(a.pts[0].x - b.pts[0].x, a.pts[0].y - b.pts[0].y),
          Math.hypot(
            a.pts[a.pts.length - 1].x - b.pts[b.pts.length - 1].x,
            a.pts[a.pts.length - 1].y - b.pts[b.pts.length - 1].y
          )
        );
        const shiftMid = Math.max(
          Math.hypot(a.pts[0].x - c.pts[0].x, a.pts[0].y - c.pts[0].y),
          Math.hypot(
            a.pts[a.pts.length - 1].x - c.pts[c.pts.length - 1].x,
            a.pts[a.pts.length - 1].y - c.pts[c.pts.length - 1].y
          )
        );
        assert.ok(
          shiftDup <= 0.5 && shiftMid <= 0.5,
          `«${w}» pair ${i} anchor shift > 0.5u: dup=${shiftDup.toFixed(3)}, mid=${shiftMid.toFixed(3)}`
        );
      }
    }
  }
});

test('Task #11 §4 (Review #10 P2): classifyGlyphDescender bounds long densely coiled backtracking stroke without mutation, while preserving normal closed-loop & open-tail detection', () => {
  // 800-point densely coiled spiral in descender zone
  const spiral: RawPt[] = [];
  for (let i = 0; i < 800; i++) {
    const theta = i * 0.28;
    const rad = 4 + (i / 800) * 14;
    const x = Math.round((20 + Math.cos(theta) * rad) * 4);
    const y = Math.round((96 + Math.sin(theta) * rad) * 4);
    spiral.push([x, y, 6, 235]);
  }
  const beforeStr = JSON.stringify(spiral);
  const gSpiral = makeTrajGlyph('spiral-800', 'у', [spiral]);

  const t0 = performance.now();
  const res = classifyGlyphDescender(gSpiral);
  const elapsedMs = performance.now() - t0;

  assert.equal(res.kind, 'ambiguous');
  assert.equal(res.reliable, false);
  assert.equal(res.budgetExceeded, true);
  assert.ok(elapsedMs < 15, `Coiled spiral descender classification must stay fast (<15ms), got ${elapsedMs.toFixed(2)}ms`);
  assert.equal(JSON.stringify(gSpiral.penPaths![0]), beforeStr, 'Must never mutate glyph penPaths');

  // Normal closed-loop & open-tail remain accurately classified
  const uOpen = makeTrajGlyph('u-open-check', 'у', [
    interpolateStroke([[6, 72], [12, 48], [14, 74], [26, 74], [28, 48], [26, 104], [16, 102]]),
  ]);
  const uClosed = makeTrajGlyph('u-closed-check', 'у', [
    interpolateStroke([[14, 48], [14, 74], [26, 74], [28, 48], [24, 106], [12, 98], [28, 84]]),
  ]);
  const openInfo = classifyGlyphDescender(uOpen);
  const closedInfo = classifyGlyphDescender(uClosed);
  assert.equal(openInfo.kind, 'open-tail');
  assert.equal(openInfo.reliable, true);
  assert.equal(openInfo.budgetExceeded ?? false, false);
  assert.equal(closedInfo.kind, 'closed-loop');
  assert.equal(closedInfo.reliable, true);
  assert.equal(closedInfo.budgetExceeded ?? false, false);
});

test('Task #11 §5: Pixel-level multi-threshold connectivity distinguishes joined vs lifted seams and excludes adjacent lines & stray dots', () => {
  const gL = makeTrajGlyph('px-l', 'и', [
    interpolateStroke([[6, 48], [8, 72], [26, 48], [28, 72], [34, 72]]),
  ]);
  const gR = makeTrajGlyph('px-r', 'н', [
    interpolateStroke([[6, 72], [10, 48], [10, 72], [28, 60], [30, 48], [32, 72]]),
  ]);
  const pL = placeCanonicalTrajectoryGlyph(gL, 0, 0, 1, 1, 0, 1, 60, 40);
  const pR = placeCanonicalTrajectoryGlyph(gR, 42, 0, 1, 1, 0, 1, 60, 40);

  const joinedRoute = planTrajectoryRoute([pL, pR], 0.9);
  const liftedRoute = planTrajectoryRoute([pL, pR], 0.9, { forcedLiftPairs: new Set([0]) });
  assert.ok(joinedRoute.links[0].pts.length > 0);
  assert.equal(liftedRoute.links[0].pts.length, 0);

  const W = 260;
  const H = 180;
  const offX = 10;
  const offY = 70;
  const scale = 2;

  // Add an adjacent line ABOVE (y = -46) that bridges horizontally across BOTH letters,
  // plus a stray dot between letters — pixel connectivity MUST ignore both!
  const distractors = [
    { x0: 4, y0: -46, x1: 80, y1: -46, r: 2.0 }, // adjacent upper line spanning both glyphs
    { x0: 38, y0: -26, x1: 38.5, y1: -26, r: 1.5 }, // stray dot inside gap
  ];

  const rgbaJoined = rasterizeRouteToRgba(joinedRoute, W, H, offX, offY, scale, distractors);
  const rgbaLifted = rasterizeRouteToRgba(liftedRoute, W, H, offX, offY, scale, distractors);

  // ROIs tightly covering left glyph body & right glyph body in pixel coordinates
  const roiA = {
    x: Math.round((6 + offX) * scale),
    y: Math.round((-34 + offY) * scale),
    w: Math.round(28 * scale),
    h: Math.round(36 * scale),
  };
  const roiB = {
    x: Math.round((48 + offX) * scale),
    y: Math.round((-34 + offY) * scale),
    w: Math.round(26 * scale),
    h: Math.round(36 * scale),
  };
  const corridorClip = {
    x: roiA.x,
    y: Math.round((-38 + offY) * scale),
    w: roiB.x + roiB.w - roiA.x,
    h: Math.round(44 * scale),
  };

  const connJoined = measureSeamPixelConnectivity({
    rgba: rgbaJoined,
    width: W,
    height: H,
    roiA,
    roiB,
    thresholds: [0.15, 0.3, 0.5],
    corridorClip,
  });
  const connLifted = measureSeamPixelConnectivity({
    rgba: rgbaLifted,
    width: W,
    height: H,
    roiA,
    roiB,
    thresholds: [0.15, 0.3, 0.5],
    corridorClip,
  });

  assert.equal(
    connJoined.every((r) => r.connected),
    true,
    'Smoothly joined pair must be pixel-connected at all thresholds'
  );
  assert.equal(
    connLifted.some((r) => r.connected),
    false,
    'Lifted pair must stay disconnected despite adjacent upper line & stray dot'
  );
});

// ============================================================================
// №12 · Естественные точки входа и выхода и аккуратная очистка лишних хвостов
// ============================================================================

test('Task #12: Multi-anchor extraction excludes auxiliary strokes & descender loops; trims short leftover connector stubs without cutting «л», «х», «н», «у», «щ»', () => {
  // 1) 'ё' with two top dots, 'й' with breve, 'т' with high crossbar -> anchors stay on main body only
  const mainBody = interpolateStroke([[6, 72], [14, 48], [22, 72], [32, 48], [34, 72]]);
  const dot1 = interpolateStroke([[12, 34], [14, 34]]);
  const dot2 = interpolateStroke([[24, 34], [26, 34]]);
  const gYo = makeTrajGlyph('yo-1', 'ё', [mainBody, dot1, dot2]);
  const pYo = placeCanonicalTrajectoryGlyph(gYo, 0, 0, 1, 1, 0, 1, 60, 40, 'mid');
  assert.ok(pYo.edges[0].length >= 1 && pYo.edges[1].length >= 1);
  for (const ea of [...pYo.edges[0], ...pYo.edges[1]]) {
    assert.ok(ea.y >= -42 && ea.y <= 5, `Anchor y=${ea.y} must stay inside body band (not dots or descenders)`);
  }
  const nextN = placeCanonicalTrajectoryGlyph(
    makeTrajGlyph('n-after-yo', 'н', [interpolateStroke([[6, 72], [10, 48], [28, 48], [30, 72]])]),
    42,
    0,
    1,
    1,
    0,
    1,
    60,
    40,
    'end'
  );
  const yoRoute = planTrajectoryRoute([pYo, nextN], 0.9);
  assert.ok(yoRoute.runs.length >= 3, 'Both dots of «ё» must remain preserved as separate runs');

  // 2) Short leftover horizontal connector stub (7u horizontal off vertical stem with 90° bend)
  // Main stem goes (8,48) -> (8,72) -> (24,72) -> (24,48) -> (24,72) -> short horizontal stub (31,72)
  const stubbedRight = makeTrajGlyph('n-stub', 'н', [
    exactLinearStroke([
      [32, 192],
      [32, 288],
      [96, 288],
      [96, 192],
      [96, 288],
      [124, 288], // 7u horizontal stub right off vertical stem
    ]),
  ]);
  const pStub = placeCanonicalTrajectoryGlyph(stubbedRight, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  assert.ok(
    pStub.edges[1].some((ea) => ea.trimsLeftoverStub && ea.stubLenU > 0 && ea.stubLenU <= 10),
    'Short horizontal leftover stub off vertical stem must offer a clean inner trim anchor'
  );

  // 3) Structural letter strokes MUST NEVER be marked as leftover stubs:
  // «л» entry hook, «х» legs, vertical stems of «н», «у», «щ»
  const structuralCases: Array<{ name: string; ch: string; pts: Array<[number, number]> }> = [
    { name: 'л entry hook', ch: 'л', pts: [[6, 72], [12, 66], [20, 48], [28, 72]] },
    { name: 'х legs', ch: 'х', pts: [[8, 48], [28, 72], [28, 48], [8, 72]] },
    { name: 'н vertical stem', ch: 'н', pts: [[8, 48], [8, 72], [8, 60], [28, 60], [28, 48], [28, 72]] },
    { name: 'у stem+tail', ch: 'у', pts: [[8, 48], [12, 72], [26, 48], [24, 102], [16, 100]] },
    { name: 'щ descender hook', ch: 'щ', pts: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [30, 72], [34, 82]] },
  ];
  for (const sc of structuralCases) {
    const g = makeTrajGlyph(`struct-${sc.ch}`, sc.ch, [interpolateStroke(sc.pts)]);
    const placed = placeCanonicalTrajectoryGlyph(g, 0, 0, 1, 1, 0, 1, 60, 40, 'mid');
    assert.equal(
      placed.edges[0].some((ea) => ea.trimsLeftoverStub),
      false,
      `${sc.name}: left side must NEVER trim structural stroke`
    );
    assert.equal(
      placed.edges[1].some((ea) => ea.trimsLeftoverStub),
      false,
      `${sc.name}: right side must NEVER trim structural stroke`
    );
  }
});

// ============================================================================
// №13 · Адаптивные кривые соединений и holdout-пары
// ============================================================================

test('Task #13: Smooth tangent alignment (<= 15 deg), enclosed counter & open-tail protection, natural pen lift, target pairs + triples + holdout pairs', () => {
  // 1) Smooth pair directed tangent error <= 15 deg at BOTH ends
  const gSmoothL = makeTrajGlyph('sm13-l', 'а', [
    interpolateStroke([[6, 56], [10, 48], [24, 48], [22, 72], [28, 70], [34, 66]]),
  ]);
  const gSmoothR = makeTrajGlyph('sm13-r', 'н', [
    interpolateStroke([[6, 66], [12, 62], [16, 48], [16, 72], [28, 60], [32, 72]]),
  ]);
  const rSmooth = planTrajectoryRoute(
    [
      placeCanonicalTrajectoryGlyph(gSmoothL, 0, 0, 1, 1, 0, 1, 60, 40, 'start'),
      placeCanonicalTrajectoryGlyph(gSmoothR, 42, 0, 1, 1, 0, 1, 60, 40, 'end'),
    ],
    0.9
  );
  assert.ok(rSmooth.links[0].pts.length > 0, 'Smooth control must link');
  assert.ok(
    rSmooth.links[0].exitTurnDeg <= 15 && rSmooth.links[0].entryTurnDeg <= 15,
    `Smooth control tangent errors must be <= 15 deg, got exit=${rSmooth.links[0].exitTurnDeg}°, entry=${rSmooth.links[0].entryTurnDeg}°`
  );

  // 2) Enclosed body oval ('о') must never be invaded by a connector curve
  const ovalPts: Array<[number, number]> = [];
  for (let k = 0; k <= 24; k++) {
    const th = (k / 24) * Math.PI * 2;
    ovalPts.push([20 + Math.cos(th) * 11, 60 + Math.sin(th) * 12]);
  }
  const gOval = makeTrajGlyph('o-bowl', 'о', [interpolateStroke(ovalPts, 1.5)]);
  const pOvalL = placeCanonicalTrajectoryGlyph(gSmoothL, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pOvalR = placeCanonicalTrajectoryGlyph(gOval, 40, 0, 1, 1, 0, 1, 60, 40, 'end');
  assert.ok(pOvalR.bodyCounters.length >= 1, 'Closed oval «о» must detect its enclosed body counter');
  const rOval = planTrajectoryRoute([pOvalL, pOvalR], 0.9);
  const qOval = inspectRoutedWordQuality({ placed: [pOvalL, pOvalR], route: rOval, cursiveJoin: 0.9 });
  assert.equal(
    qOval.defects.some((d) => d.kind === 'damaged-loop'),
    false,
    'Connector into «о» must never invade the enclosed bowl counter'
  );

  // 3) Natural pen lift chosen when curve is blocked by an intervening tall wall or huge gap
  const gBlockedL = makeTrajGlyph('blk-l', 'д', [
    interpolateStroke([[6, 72], [12, 48], [14, 72], [18, 52]]),
    interpolateStroke([[35, 36], [35, 84]]), // tall vertical barrier right in front of exit
  ]);
  const pBlkL = placeCanonicalTrajectoryGlyph(gBlockedL, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pBlkR = placeCanonicalTrajectoryGlyph(gSmoothR, 42, 0, 1, 1, 0, 1, 60, 40, 'end');
  const rBlocked = planTrajectoryRoute([pBlkL, pBlkR], 0.9);
  const qBlocked = inspectRoutedWordQuality({
    placed: [pBlkL, pBlkR],
    route: rBlocked,
    cursiveJoin: 0.9,
  });
  assert.equal(
    qBlocked.defects.some((d) => d.kind === 'stroke-collision'),
    false,
    'Blocked geometry must never produce a colliding bridge'
  );

  // 4) Target pairs («ду», «ул», «ли», «ни», «ст», «ро», «щу», «ух», «ия») + triples + HOLDOUT pairs
  const synth: Record<string, Array<[number, number]>> = {
    а: [[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]],
    в: [[8, 72], [14, 38], [24, 48], [12, 60], [26, 64], [14, 72], [34, 72]],
    г: [[6, 52], [18, 48], [16, 72], [34, 72]],
    д: [[8, 72], [12, 48], [26, 48], [24, 72], [22, 94], [34, 72]],
    е: [[6, 62], [18, 48], [26, 56], [14, 72], [34, 72]],
    ж: [[6, 48], [16, 72], [20, 48], [24, 72], [34, 48], [34, 72]],
    и: [[6, 48], [8, 72], [26, 48], [28, 72], [34, 72]],
    к: [[6, 48], [8, 72], [22, 48], [18, 62], [34, 72]],
    л: [[6, 72], [18, 48], [28, 72], [34, 72]],
    м: [[6, 72], [12, 48], [20, 68], [28, 48], [34, 72]],
    н: [[6, 48], [8, 72], [8, 60], [28, 60], [28, 48], [34, 72]],
    о: ovalPts,
    р: [[6, 72], [10, 48], [10, 92], [12, 52], [28, 52], [28, 72], [34, 72]],
    с: [[28, 50], [12, 50], [8, 62], [14, 72], [34, 72]],
    т: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [32, 72]],
    у: [[6, 72], [12, 48], [14, 72], [26, 48], [24, 96], [16, 94]],
    х: [[6, 48], [28, 72], [26, 48], [8, 72], [34, 72]],
    щ: [[6, 48], [8, 72], [18, 48], [20, 72], [30, 48], [32, 72], [34, 82]],
    ы: [[6, 48], [8, 72], [20, 66], [10, 60], [28, 48], [30, 72], [34, 72]],
    я: [[6, 72], [14, 50], [26, 50], [20, 62], [28, 72], [34, 72]],
  };

  const targetPairs = ['ду', 'ул', 'ли', 'ни', 'ст', 'ро', 'щу', 'ух', 'ия'];
  const triples = ['дул', 'ули', 'сни', 'тро', 'щух'];
  const holdoutPairs = ['ом', 'ве', 'тр', 'жа', 'гы', 'со', 'кл'];

  for (const seq of [...targetPairs, ...triples, ...holdoutPairs]) {
    const placed = [...seq].map((ch, idx) =>
      placeCanonicalTrajectoryGlyph(
        makeTrajGlyph(`seq-${seq}-${idx}`, ch, [interpolateStroke(synth[ch])]),
        idx * 42,
        0,
        1,
        1,
        0,
        1,
        60,
        40,
        idx === 0 ? 'start' : idx === seq.length - 1 ? 'end' : 'mid'
      )
    );
    const initialRoute = planTrajectoryRoute(placed, 0.9);
    const repaired = repairWordRouteWithRollback({
      placed,
      initialRoute,
      cursiveJoin: 0.9,
    });
    const quality = repaired.inspectionAfter;
    assert.equal(
      quality.defects.some(
        (d) =>
          d.kind === 'closed-open-tail' ||
          d.kind === 'damaged-loop' ||
          d.kind === 'stroke-collision'
      ),
      false,
      `Sequence «${seq}» must have zero counter/open-tail/collision defects after route+repair, got: ${JSON.stringify(quality.defects)}`
    );
  }
});

// ============================================================================
// №14 · Симуляция скорости и нажима пера
// ============================================================================

test('Task #14: Velocity & pressure model is density-invariant, slows on sharp turns, matches exact (r, a) at both ends, avoids white gaps/knots, and falls back safely', () => {
  // 1) Straight line accel/decel & invariance to raw curve sample count
  const straightSparse = [
    { x: 0, y: 0 },
    { x: 24, y: 0 },
  ];
  const straightDense = Array.from({ length: 49 }, (_, i) => ({ x: i * 0.5, y: 0 }));
  const simSparse = simulateLinkVelocityAndPressure(
    straightSparse,
    { r: 1.2, a: 210 },
    { r: 2.0, a: 245 }
  );
  const simDense = simulateLinkVelocityAndPressure(
    straightDense,
    { r: 1.2, a: 210 },
    { r: 2.0, a: 245 }
  );

  assert.equal(simSparse.length, simDense.length, 'Resampled point count must be invariant to raw sample density');
  // Exact endpoint matching at BOTH ends
  assert.equal(simSparse[0].r, 1.2);
  assert.equal(simSparse[0].a, 210);
  assert.equal(simSparse[simSparse.length - 1].r, 2.0);
  assert.equal(simSparse[simSparse.length - 1].a, 245);

  // Max adjacent step spacing <= 0.9u (no white gaps) & smooth velocity ramp (mid faster than endpoints)
  let maxStep = 0;
  let maxRadiusJump = 0;
  for (let i = 1; i < simSparse.length; i++) {
    maxStep = Math.max(
      maxStep,
      Math.hypot(simSparse[i].x - simSparse[i - 1].x, simSparse[i].y - simSparse[i - 1].y)
    );
    maxRadiusJump = Math.max(maxRadiusJump, Math.abs(simSparse[i].r - simSparse[i - 1].r));
  }
  assert.ok(maxStep <= 0.9, `Max link sample spacing must be <= 0.9u, got ${maxStep}`);
  assert.ok(maxRadiusJump <= 0.12, `Adjacent radius transition must stay smooth, got ${maxRadiusJump}`);
  const midIdx = Math.floor(simSparse.length / 2);
  assert.ok(
    (simSparse[midIdx].v ?? 0) > (simSparse[0].v ?? 1),
    'Straight link must accelerate toward mid-stroke relative to endpoints'
  );

  // 2) Sharp turn slows down compared to straight line (curvature slowdown)
  const sharpTurn = [
    { x: 0, y: 0 },
    { x: 12, y: 0 },
    { x: 12, y: -12 },
  ];
  const simTurn = simulateLinkVelocityAndPressure(sharpTurn, { r: 1.5, a: 235 }, { r: 1.5, a: 235 });
  const minTurnV = Math.min(...simTurn.map((p) => p.v ?? 1));
  const midStraightV = simSparse[midIdx].v ?? 0;
  assert.ok(
    minTurnV < midStraightV - 0.15,
    `Sharp turn must slow down (minTurnV=${minTurnV}, midStraightV=${midStraightV})`
  );

  // 3) Safe fallback on missing / NaN endpoint attributes
  const simFallback = simulateLinkVelocityAndPressure(
    straightSparse,
    { r: Number.NaN, a: undefined },
    { r: -1, a: Number.NaN }
  );
  assert.ok(simFallback.every((p) => Number.isFinite(p.r) && p.r > 0 && Number.isFinite(p.a) && p.a >= 0));
});

// ============================================================================
// №15 · Контроль и исправление готового слова
// ============================================================================

test('Task #15 §1: Quality inspector distinguishes all 6 defect types from clean intentional pen lift', () => {
  const gA = makeTrajGlyph('q-a', 'а', [
    interpolateStroke([[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]]),
  ]);
  const gB = makeTrajGlyph('q-b', 'н', [
    interpolateStroke([[6, 72], [10, 48], [10, 72], [28, 60], [30, 48], [32, 72]]),
  ]);
  const pA = placeCanonicalTrajectoryGlyph(gA, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pB = placeCanonicalTrajectoryGlyph(gB, 42, 0, 1, 1, 0, 1, 60, 40, 'end');

  // 1) Intentional lift across wide gap (> 37u) -> ZERO defects, counted in intentionalLiftPairs
  const pBFar = placeCanonicalTrajectoryGlyph(gB, 92, 0, 1, 1, 0, 1, 60, 40, 'end');
  const farRoute = planTrajectoryRoute([pA, pBFar], 0.9);
  const farQ = inspectRoutedWordQuality({ placed: [pA, pBFar], route: farRoute, cursiveJoin: 0.9 });
  assert.equal(farQ.defects.length, 0);
  assert.equal(farQ.intentionalLiftPairs.length, 1);

  // 2) Forced break when a smooth join was available -> unwanted-break
  const forcedBreakRoute = planTrajectoryRoute([pA, pB], 0.9, { forcedLiftPairs: new Set([0]) });
  const breakQ = inspectRoutedWordQuality({
    placed: [pA, pB],
    route: forcedBreakRoute,
    cursiveJoin: 0.9,
  });
  assert.ok(
    breakQ.defects.some((d) => d.kind === 'unwanted-break'),
    'Breaking a naturally smooth join must be flagged as unwanted-break'
  );

  // 3) Synthetic spurious-bridge (sharp turn > 105 deg / high cost)
  const spuriousRoute: CanonicalPlannedRoute = {
    text: 'ан',
    runs: [pA.main, pB.main],
    links: [
      {
        eligible: true,
        cost: 16.5,
        pts: [
          { x: 34, y: -8, r: 1.5, a: 235, link: true },
          { x: 40, y: -38, r: 1.5, a: 235, link: true },
          { x: 48, y: -8, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pA.mainTotalArc,
        lastArc: 0,
        firstY: -8,
        lastY: -8,
        exitTurnDeg: 118,
        entryTurnDeg: 112,
        candidateKey: 'synth-spurious',
      },
    ],
  };
  const spuriousQ = inspectRoutedWordQuality({
    placed: [pA, pB],
    route: spuriousRoute,
    cursiveJoin: 0.9,
  });
  assert.ok(spuriousQ.defects.some((d) => d.kind === 'spurious-bridge'));

  // 4) Synthetic closed-open-tail (link drops deep below baseline y > 5 right onto open tail of «у»)
  const pUOpen = placeCanonicalTrajectoryGlyph(
    makeTrajGlyph('q-u-open', 'у', [
      interpolateStroke([[6, 72], [12, 48], [14, 74], [26, 48], [24, 96], [16, 94]]),
    ]),
    0,
    0,
    1,
    1,
    0,
    1,
    60,
    40,
    'start'
  );
  const closedTailRoute: CanonicalPlannedRoute = {
    text: 'ун',
    runs: [pUOpen.main, pB.main],
    links: [
      {
        eligible: true,
        cost: 9.0,
        pts: [
          { x: 24, y: 12, r: 1.5, a: 235, link: true },
          { x: 25, y: 14, r: 1.5, a: 235, link: true },
          { x: 48, y: -8, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pUOpen.mainTotalArc,
        lastArc: 0,
        firstY: 12,
        lastY: -8,
        exitTurnDeg: 10,
        entryTurnDeg: 10,
        candidateKey: 'synth-tail',
      },
    ],
  };
  const tailQ = inspectRoutedWordQuality({
    placed: [pUOpen, pB],
    route: closedTailRoute,
    cursiveJoin: 0.9,
    openTailFlags: [true, false],
  });
  assert.ok(tailQ.defects.some((d) => d.kind === 'closed-open-tail'));

  // 5) Synthetic damaged-loop (link passes straight through enclosed bowl of «о»)
  const ovalPts: Array<[number, number]> = [];
  for (let k = 0; k <= 24; k++) {
    const th = (k / 24) * Math.PI * 2;
    ovalPts.push([20 + Math.cos(th) * 11, 60 + Math.sin(th) * 12]);
  }
  const pOval = placeCanonicalTrajectoryGlyph(
    makeTrajGlyph('q-o', 'о', [interpolateStroke(ovalPts, 1.5)]),
    40,
    0,
    1,
    1,
    0,
    1,
    60,
    40,
    'end'
  );
  const damagedLoopRoute: CanonicalPlannedRoute = {
    text: 'ао',
    runs: [pA.main, pOval.main],
    links: [
      {
        eligible: true,
        cost: 8.5,
        pts: [
          { x: 34, y: -20, r: 1.5, a: 235, link: true },
          { x: 60, y: -20, r: 1.5, a: 235, link: true }, // dead center of oval!
          { x: 70, y: -20, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pA.mainTotalArc,
        lastArc: 0,
        firstY: -20,
        lastY: -20,
        exitTurnDeg: 5,
        entryTurnDeg: 5,
        candidateKey: 'synth-loop',
      },
    ],
  };
  const loopQ = inspectRoutedWordQuality({
    placed: [pA, pOval],
    route: damagedLoopRoute,
    cursiveJoin: 0.9,
  });
  assert.ok(loopQ.defects.some((d) => d.kind === 'damaged-loop'));

  // 6) Synthetic protruding-stub (anchor leaves > 10u untrimmed stub past anchor)
  const stubRoute: CanonicalPlannedRoute = {
    text: 'ан',
    runs: [pA.main, pB.main],
    links: [
      {
        eligible: true,
        cost: 8.5,
        pts: [
          { x: 26, y: -8, r: 1.5, a: 235, link: true },
          { x: 48, y: -8, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: Math.max(0, pA.mainTotalArc - 7.5), // 7.5u untrimmed protruding tail past anchor!
        lastArc: 0,
        firstY: -8,
        lastY: -8,
        exitTurnDeg: 5,
        entryTurnDeg: 5,
        candidateKey: 'synth-stub',
      },
    ],
  };
  const stubQ = inspectRoutedWordQuality({
    placed: [pA, pB],
    route: stubRoute,
    cursiveJoin: 0.9,
  });
  assert.ok(stubQ.defects.some((d) => d.kind === 'protruding-stub'));

  // 7) Synthetic stroke-collision (link crosses right through an unrelated vertical stem)
  const collRoute: CanonicalPlannedRoute = {
    text: 'ан',
    runs: [pA.main, pB.main],
    links: [
      {
        eligible: true,
        cost: 8.5,
        pts: [
          { x: 34, y: -20, r: 1.5, a: 235, link: true },
          { x: 52, y: -20, r: 1.5, a: 235, link: true }, // hits left stem of 'н' at x=52, y=-20
          { x: 70, y: -20, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pA.mainTotalArc,
        lastArc: pB.mainTotalArc, // far in arc from left stem!
        firstY: -20,
        lastY: -20,
        exitTurnDeg: 5,
        entryTurnDeg: 5,
        candidateKey: 'synth-coll',
      },
    ],
  };
  const collQ = inspectRoutedWordQuality({
    placed: [pA, pB],
    route: collRoute,
    cursiveJoin: 0.9,
  });
  assert.ok(collQ.defects.some((d) => d.kind === 'stroke-collision'));
});

test('Task #15 §2: Bounded repair respects retry cap (<= 4), rolls back bad bounds/repairs, leaves good words untouched, protects locked chars, and emits strictly numeric diagnostics (no document text)', () => {
  const gA = makeTrajGlyph('rep-a', 'а', [
    interpolateStroke([[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]]),
  ]);
  const gB = makeTrajGlyph('rep-b', 'н', [
    interpolateStroke([[6, 72], [10, 48], [10, 72], [28, 60], [30, 48], [32, 72]]),
  ]);
  const pA = placeCanonicalTrajectoryGlyph(gA, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pB = placeCanonicalTrajectoryGlyph(gB, 42, 0, 1, 1, 0, 1, 60, 40, 'end');

  // 1) Already-good word is left completely untouched (0 repair attempts)
  const goodRoute = planTrajectoryRoute([pA, pB], 0.9);
  const goodRepair = repairWordRouteWithRollback({
    placed: [pA, pB],
    initialRoute: goodRoute,
    cursiveJoin: 0.9,
  });
  assert.equal(goodRepair.repaired, false);
  assert.equal(goodRepair.routeRetryCount, 0);
  assert.equal(goodRepair.inspectionBefore.defects.length, 0);

  // 2) Rollback guard: when validateBounds rejects every candidate on a defective active bridge,
  //    repair rolls back cleanly, stays within <= MAX_CHEAP_ROUTE_RETRIES, and logs NO text!
  const defectiveBridgeRoute: CanonicalPlannedRoute = {
    text: 'ан',
    runs: [pA.main, pB.main],
    links: [
      {
        eligible: true,
        cost: 16.5,
        pts: [
          { x: 34, y: -8, r: 1.5, a: 235, link: true },
          { x: 40, y: -38, r: 1.5, a: 235, link: true },
          { x: 48, y: -8, r: 1.5, a: 235, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pA.mainTotalArc,
        lastArc: 0,
        firstY: -8,
        lastY: -8,
        exitTurnDeg: 118,
        entryTurnDeg: 112,
        candidateKey: 'synth-spurious',
      },
    ],
  };
  const rolledBack = repairWordRouteWithRollback({
    placed: [pA, pB],
    initialRoute: defectiveBridgeRoute,
    cursiveJoin: 0.9,
    validateBounds: () => false,
  });
  assert.equal(rolledBack.repaired, false, 'Failed validation must trigger strict rollback');
  assert.ok(rolledBack.rolledBackAttempts >= 1, 'Rollback counter must increment');
  assert.ok(
    rolledBack.routeRetryCount <= MAX_CHEAP_ROUTE_RETRIES,
    `Cheap retries must stay <= ${MAX_CHEAP_ROUTE_RETRIES}`
  );
  // Positive repair test: with valid bounds, defective bridge IS repaired and re-checked clean!
  const fixedOutcome = repairWordRouteWithRollback({
    placed: [pA, pB],
    initialRoute: defectiveBridgeRoute,
    cursiveJoin: 0.9,
    validateBounds: () => true,
  });
  assert.equal(fixedOutcome.repaired, true, 'Valid repair must fix defective bridge');
  assert.equal(fixedOutcome.inspectionAfter.clean, true, 'Re-checked repaired word must be clean');
  assert.ok(fixedOutcome.routeRetryCount <= MAX_CHEAP_ROUTE_RETRIES);

  // Diagnostics must contain ZERO document text
  const diagJson = JSON.stringify({
    before: rolledBack.inspectionBefore.defects,
    after: rolledBack.inspectionAfter.defects,
    retries: rolledBack.routeRetryCount,
    rollbacks: rolledBack.rolledBackAttempts,
  });
  assert.equal(/[а-яёА-ЯЁ]/.test(diagJson), false, 'Diagnostics must never contain document Cyrillic text');

  // 3) Locked char protection + deterministic same-seed & idempotent re-compose
  const gAwk = makeTrajGlyph('awk-a', 'а', [
    interpolateStroke([[8, 44], [12, 72], [26, 48], [26, 72], [34, 42]]),
  ]);
  const bank = makeBank([gAwk, gA, gB], { id: 'rep-lock-bank', cursiveJoin: 0.9 });
  const lockedRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', gAwk, 'start'), makeToken('н', gB, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    lockedChars: new Set(['а']),
  });
  assert.equal(lockedRes.resolvedGlyphs[0].id, 'awk-a', 'Locked char must never be swapped during repair');
  assert.ok((lockedRes.freshContextPlanEvals ?? 0) <= 12, 'Shared eval cap <= 12 must hold');

  // Same-seed deterministic & idempotent re-compose
  const paper = getPaperPreset('a5-grid-printbg');
  const doc1 = composeHandwrittenDocument('ан на ан', bank, paper, 777, { enableCodexEngine: true });
  const doc2 = composeHandwrittenDocument('ан на ан', bank, paper, 777, { enableCodexEngine: true });
  assert.deepEqual(
    doc1.pages.map((p) =>
      p.lines.map((l) => l.words.map((w) => [w.tokens.map((t) => t.glyph?.id), w.trajectoryPairShifts]))
    ),
    doc2.pages.map((p) =>
      p.lines.map((l) => l.words.map((w) => [w.tokens.map((t) => t.glyph?.id), w.trajectoryPairShifts]))
    ),
    'Repeated compose with same seed must be bit-identical and idempotent'
  );
});

// ============================================================================
// Non-interference: Mode A, PNG-only bank, cursiveJoin=0, digits, punctuation, mixed scripts, words/ligatures
// ============================================================================

test('Task #11-15 Non-interference: Mode A, PNG bank, cursiveJoin=0, digits, punctuation, mixed scripts, whole words & ligatures stay intact', () => {
  const gA = makeTrajGlyph('ni-a', 'а', [
    interpolateStroke([[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]]),
  ]);
  const gN = makeTrajGlyph('ni-n', 'н', [
    interpolateStroke([[6, 72], [10, 48], [28, 48], [30, 72]]),
  ]);
  const gLat = makeTrajGlyph('ni-lat', 'a', [
    interpolateStroke([[8, 72], [12, 48], [26, 48], [26, 72], [34, 72]]),
  ]);
  const gDig = makeTrajGlyph('ni-dig', '5', [
    interpolateStroke([[28, 48], [10, 48], [10, 60], [26, 62], [24, 72], [8, 72]]),
  ]);
  const gWord = makeTrajGlyph(
    'ni-word',
    'на',
    [interpolateStroke([[6, 48], [8, 72], [28, 48], [34, 72], [52, 48], [62, 72]])],
    { width: 70, kind: 'word' }
  );
  const gLig = makeTrajGlyph(
    'ni-lig',
    'ан',
    [interpolateStroke([[6, 72], [18, 48], [34, 72], [48, 48], [62, 72]])],
    { width: 70, kind: 'ligature' }
  );
  const gPngOnly: GlyphSample = {
    ...gA,
    id: 'ni-png',
    penPaths: undefined,
  };

  // 1) cursiveJoin = 0 produces ZERO links across all pairs
  const pA = placeCanonicalTrajectoryGlyph(gA, 0, 0, 1, 1, 0, 1, 60, 40);
  const pN = placeCanonicalTrajectoryGlyph(gN, 42, 0, 1, 1, 0, 1, 60, 40);
  const rZero = planTrajectoryRoute([pA, pN], 0);
  assert.equal(rZero.links[0].pts.length, 0, 'cursiveJoin=0 must produce zero links');

  // 2) Mixed script (Cyrillic -> Latin) and digit boundary produce ZERO links
  const pLat = placeCanonicalTrajectoryGlyph(gLat, 42, 0, 1, 1, 0, 1, 60, 40);
  const pDig = placeCanonicalTrajectoryGlyph(gDig, 42, 0, 1, 1, 0, 1, 60, 40);
  assert.equal(planTrajectoryRoute([pA, pLat], 0.9).links[0].pts.length, 0, 'Cyrillic-Latin boundary must not link');
  assert.equal(planTrajectoryRoute([pA, pDig], 0.9).links[0].pts.length, 0, 'Letter-digit boundary must not link');

  // 3) Mode A (enableCodexEngine: false) & PNG-only bank compose cleanly without errors
  const paper = getPaperPreset('a5-grid-printbg');
  const mixedBank = makeBank([gA, gN, gLat, gDig, gWord, gLig], { id: 'ni-mixed', cursiveJoin: 0.9 });
  const docModeA = composeHandwrittenDocument('ан на a5, 55!', mixedBank, paper, 101, {
    enableCodexEngine: false,
  });
  assert.ok(docModeA.pages.length >= 1);

  const pngBank = makeBank([gPngOnly], { id: 'ni-png-bank', useTrajectories: false });
  const docPng = composeHandwrittenDocument('ааа', pngBank, paper, 101, { enableCodexEngine: true });
  assert.ok(docPng.pages.length >= 1);
});
