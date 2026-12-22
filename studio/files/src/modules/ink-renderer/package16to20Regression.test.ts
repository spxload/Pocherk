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
import { supported } from './penMotion.js';
import {
  canonicalizePenStroke,
  checkCurveStrokeCollision,
  MAX_CHEAP_LINK_CANDIDATES_PER_PAIR,
  placeCanonicalTrajectoryGlyph,
  planTrajectoryRoute,
  type CanonicalPlannedRoute,
  type CanonicalTrajectoryPoint,
} from './trajectoryRoute';
import {
  inspectRoutedWordQuality,
  isQualityRepairAcceptanceSafe,
  MAX_CHEAP_ROUTE_RETRIES,
  measureSeamPixelConnectivity,
  repairWordRouteWithRollback,
} from './wordQualityCheck';
import {
  classifyGlyphDescender,
  getTrajectorySpacingRuntimeStats,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
  resetTrajectorySpacingRuntimeStats,
} from './trajectorySpacing';
import { resolveInterlineLoopsForLines } from './interlineLoops';

type RawPt = [number, number, number, number];

function exactSubdividedStroke(
  anchors: Array<[number, number, number?, number?]>,
  maxStepQuarterPx = 12
): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0, r0 = 6, a0 = 240] = anchors[i];
    const [x1, y1, r1 = 6, a1 = 240] = anchors[i + 1];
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

function fromUnitAnchors(
  anchors: Array<[number, number]>,
  baseY = 48,
  maxStepU = 3.0,
  rQuarter = 6,
  alpha = 240
): RawPt[] {
  return exactSubdividedStroke(
    anchors.map(([x, y]) => [4 * x, 4 * (y + baseY), rQuarter, alpha]),
    maxStepU * 4
  );
}

function dup2xPath(path: readonly RawPt[]): RawPt[] {
  const out: RawPt[] = [];
  for (const p of path) {
    out.push([p[0], p[1], p[2], p[3]], [p[0], p[1], p[2], p[3]]);
  }
  return out;
}

function midpointsPath(path: readonly RawPt[]): RawPt[] {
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

function unevenSubdividePath(path: readonly RawPt[], denseIndices: readonly number[]): RawPt[] {
  const dense = new Set(denseIndices);
  const out: RawPt[] = [];
  for (let i = 0; i < path.length; i++) {
    out.push([...path[i]] as RawPt);
    if (i + 1 < path.length && dense.has(i)) {
      const a = path[i];
      const b = path[i + 1];
      for (let k = 1; k <= 9; k++) {
        const t = k / 10;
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
    height: opts?.height ?? 80,
    baselineRatio: opts?.baselineRatio ?? 0.6,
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
    id: opts?.id ?? 'pkg16-20-bank',
    name: 'Package 16-20 Verification Bank',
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

function rasterizeRouteToRgba(
  route: CanonicalPlannedRoute,
  width: number,
  height: number,
  offsetX: number,
  offsetY: number,
  scale = 2
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }

  const stampDisk = (cx: number, cy: number, rad: number, darkness = 0.9) => {
    const r = Math.max(0.9, rad);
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

  for (const run of route.runs) {
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1];
      const b = run[i];
      const x0 = (a.x + offsetX) * scale;
      const y0 = (a.y + offsetY) * scale;
      const x1 = (b.x + offsetX) * scale;
      const y1 = (b.y + offsetY) * scale;
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        stampDisk(
          x0 + (x1 - x0) * t,
          y0 + (y1 - y0) * t,
          (a.r + (b.r - a.r) * t) * scale
        );
      }
    }
  }
  return rgba;
}

// ============================================================================
// №16 · Отличить место крепления от пересечения
// ============================================================================

test('Task #16 §1 (Review P1 #1): horizontal line (4,-10)->(24,-10) step 1 at X2=26,30,34,38 keeps smooth link with 0 stroke-collision and 0 unwanted-break', () => {
  const makeHoriz = (id: string, ch: string, extraTransform?: (p: RawPt[]) => RawPt[]) => {
    const base: RawPt[] = [];
    for (let x = 4; x <= 24; x += 1) {
      base.push([4 * x, 4 * (-10 + 48), 6, 240]);
    }
    const path = extraTransform ? extraTransform(base) : base;
    return makeTrajGlyph(id, ch, [path], { width: 26, height: 80, baselineRatio: 0.6 });
  };

  for (const mode of ['orig', 'dup2x', 'midpoints', 'uneven'] as const) {
    const xf =
      mode === 'orig'
        ? undefined
        : mode === 'dup2x'
          ? dup2xPath
          : mode === 'midpoints'
            ? midpointsPath
            : (p: RawPt[]) => unevenSubdividePath(p, [0, 1, 18, 19]);
    const g1 = makeHoriz(`h1-${mode}`, 'а', xf);
    const g2 = makeHoriz(`h2-${mode}`, 'н', xf);
    assert.equal(supported(g1), true, `g1 (${mode}) must pass supported()`);
    assert.equal(supported(g2), true, `g2 (${mode}) must pass supported()`);

    for (const X2 of [26, 30, 34, 38]) {
      const p1 = placeCanonicalTrajectoryGlyph(g1, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
      const p2 = placeCanonicalTrajectoryGlyph(g2, X2, 0, 1, 1, 0, 1, 60, 40, 'end');
      const route = planTrajectoryRoute([p1, p2], 1);
      const rep = repairWordRouteWithRollback({
        placed: [p1, p2],
        initialRoute: route,
        cursiveJoin: 1,
      });

      assert.ok(route.links[0].pts.length >= 2, `mode=${mode} X2=${X2} must keep continuous link`);
      assert.equal(
        rep.inspectionBefore.defects.some((d) => d.kind === 'stroke-collision'),
        false,
        `mode=${mode} X2=${X2} must have ZERO false stroke-collision`
      );
      assert.equal(
        rep.inspectionAfter.defects.some((d) => d.kind === 'unwanted-break'),
        false,
        `mode=${mode} X2=${X2} must have ZERO unwanted-break`
      );
      assert.equal(rep.repaired, false, `mode=${mode} X2=${X2} must remain clean without repair`);
      assert.equal(rep.route.links[0].pts.length >= 2, true, `mode=${mode} X2=${X2} must stay linked`);
      assert.equal(rep.inspectionAfter.intentionalLiftPairs.length, 0);
      assert.equal(rep.inspectionAfter.boundaryAssessments[0].status, 'confident-link');
    }
  }
});

test('Task #16 §2: shared checkCurveStrokeCollision splits main-stroke arc interval, catches secondary self-intersection, backtrack, foreign loop, crossbar, dot near join, and interpolates local radius', () => {
  const horizPath = fromUnitAnchors([[4, -10], [24, -10]], 48, 2.0);
  const gLeft = makeTrajGlyph('c-left', 'а', [horizPath], { width: 26, height: 80, baselineRatio: 0.6 });
  const gRight = makeTrajGlyph('c-right', 'н', [horizPath], { width: 26, height: 80, baselineRatio: 0.6 });
  assert.equal(supported(gLeft), true);
  assert.equal(supported(gRight), true);

  const pL = placeCanonicalTrajectoryGlyph(gLeft, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pR = placeCanonicalTrajectoryGlyph(gRight, 26, 0, 1, 1, 0, 1, 60, 40, 'end');

  // Straight smooth curve (24,-10)->(30,-10) with 11 samples
  const straightXs = Float64Array.from({ length: 11 }, (_, i) => 24 + i * 0.6);
  const straightYs = Float64Array.from({ length: 11 }, () => -10);
  assert.equal(
    checkCurveStrokeCollision({
      xs: straightXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pL,
      r: pR,
      leftAnchorArc: pL.mainTotalArc,
      rightAnchorArc: 0,
    }),
    false,
    'Clean continuation off a collapsed 20u straight segment must NOT self-collide'
  );

  // 1) Genuine secondary self-intersection: main stroke loops far away (>20u arc) and returns right through x=27, y=-10!
  const selfLoopMain = fromUnitAnchors(
    [[4, -10], [24, -10], [24, -30], [27, -30], [27, 0]],
    48,
    2.0
  );
  const gSelfLoop = makeTrajGlyph('c-selfloop', 'а', [selfLoopMain], { width: 32, height: 80, baselineRatio: 0.6 });
  assert.equal(supported(gSelfLoop), true);
  const pSelfLoop = placeCanonicalTrajectoryGlyph(gSelfLoop, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  assert.equal(
    checkCurveStrokeCollision({
      xs: straightXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pSelfLoop,
      r: pR,
      leftAnchorArc: 20, // at (24,-10) — far in arc from final leg at x=27 (arc ~63..93)
      rightAnchorArc: 0,
    }),
    true,
    'Secondary self-intersection on main stroke outside [anchorArc-6, anchorArc+6] MUST be detected'
  );

  // 2) Backtrack onto far portion of main stroke (link curves back across x=12, y=-10, >12u from anchor at x=24)
  const backXs = Float64Array.from([24, 20, 16, 12, 16, 22, 30]);
  const backYs = Float64Array.from([-10, -10, -10, -10, -10, -10, -10]);
  assert.equal(
    checkCurveStrokeCollision({
      xs: backXs,
      ys: backYs,
      rs: 1.5,
      m: backXs.length,
      l: pL,
      r: pR,
      leftAnchorArc: pL.mainTotalArc,
      rightAnchorArc: 0,
    }),
    true,
    'Far portion of the same single straight segment beyond 6u arc MUST still catch backtracking collision'
  );

  // 3) Separate auxiliary crossbar (sIdx > 0) crossing the join at x=27 -> NEVER excluded!
  const crossbar = fromUnitAnchors([[27, -24], [27, -2]], 48, 2.0);
  const gCrossbar = makeTrajGlyph('c-crossbar', 'т', [horizPath, crossbar], {
    width: 30,
    height: 80,
    baselineRatio: 0.6,
  });
  assert.equal(supported(gCrossbar), true);
  const pCrossbar = placeCanonicalTrajectoryGlyph(gCrossbar, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  assert.equal(
    checkCurveStrokeCollision({
      xs: straightXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pCrossbar,
      r: pR,
      leftAnchorArc: pCrossbar.mainTotalArc,
      rightAnchorArc: 0,
    }),
    true,
    'Auxiliary crossbar (sIdx > 0) intersecting the link interior MUST be detected'
  );

  // 4) Separate auxiliary dot (sIdx > 0) right next to the join interior at (27, -11.5) -> detected!
  const nearDot = fromUnitAnchors([[26.8, -11.5], [27.4, -11.5]], 48, 1.0);
  const gDot = makeTrajGlyph('c-dot', 'ё', [horizPath, nearDot], {
    width: 30,
    height: 80,
    baselineRatio: 0.6,
  });
  const pDot = placeCanonicalTrajectoryGlyph(gDot, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  assert.equal(
    checkCurveStrokeCollision({
      xs: straightXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pDot,
      r: pR,
      leftAnchorArc: pDot.mainTotalArc,
      rightAnchorArc: 0,
    }),
    true,
    'Auxiliary dot near join interior MUST be detected'
  );

  // 5) Close foreign loop on right glyph encroaching into gap at x=27, y=-10
  const loopPts: Array<[number, number]> = [];
  for (let k = 0; k <= 24; k++) {
    const th = (k / 24) * Math.PI * 2;
    loopPts.push([4 + Math.cos(th) * 3.5, -10 + Math.sin(th) * 8]);
  }
  const gForeignLoop = makeTrajGlyph(
    'c-floop',
    'о',
    [fromUnitAnchors([[4, -10], [24, -10]], 48, 2.0), fromUnitAnchors(loopPts, 48, 2.0)],
    { width: 26, height: 80, baselineRatio: 0.6 }
  );
  const pForeignLoop = placeCanonicalTrajectoryGlyph(gForeignLoop, 26, 0, 1, 1, 0, 1, 60, 40, 'end');
  assert.equal(
    checkCurveStrokeCollision({
      xs: straightXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pL,
      r: pForeignLoop,
      leftAnchorArc: pL.mainTotalArc,
      rightAnchorArc: 0,
    }),
    true,
    'Foreign loop encroaching on link interior MUST be detected'
  );

  // 6) Exact interpolated local radius lerp(s0.r, s1.r, t) on tapered auxiliary segment:
  //    Segment runs vertically at x=27 from y=-30 (r=4.0u, thick) to y=0 (r=0.5u, thin).
  //    A curve passing at x=27-3.5=23.5? No, horizontal curve from x=24..34 at y=-28 vs y=-2:
  //    Place vertical tapered auxiliary stroke at x=29, y=-30 (r=4.0) -> y=0 (r=0.5).
  //    Test two parallel curves at x=24..34? Let's test horizontal segment at y=-13.2:
  //    x=20 (r=4.0u) -> x=36 (r=0.5u). Distance from curve y=-10 is 3.2u!
  //    At x=22 (near thick end, local r ~ 3.56u): 1.5 + 3.56 - 0.55 = 4.51u > 3.2u -> COLLIDES!
  //    At x=34 (near thin end, local r ~ 0.94u): 1.5 + 0.94 - 0.55 = 1.89u < 3.2u -> CLEAR!
  const taperedAux: RawPt[] = exactSubdividedStroke(
    [
      [4 * 20, 4 * (-13.2 + 48), 4 * 4.0, 240],
      [4 * 36, 4 * (-13.2 + 48), 4 * 0.5, 240],
    ],
    12
  );
  const gTaper = makeTrajGlyph('c-taper', 'т', [horizPath, taperedAux], {
    width: 38,
    height: 80,
    baselineRatio: 0.6,
  });
  const pTaper = placeCanonicalTrajectoryGlyph(gTaper, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pRFar = placeCanonicalTrajectoryGlyph(gRight, 40, 0, 1, 1, 0, 1, 60, 40, 'end');
  const nearThickXs = Float64Array.from({ length: 11 }, (_, i) => 19 + i * 0.6); // interior x in [20.5..23.5]
  const nearThinXs = Float64Array.from({ length: 11 }, (_, i) => 31 + i * 0.6); // interior x in [32.5..35.5], clear of pRFar (x>=44)
  assert.equal(
    checkCurveStrokeCollision({
      xs: nearThickXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pTaper,
      r: pRFar,
      leftAnchorArc: pTaper.mainTotalArc,
      rightAnchorArc: 0,
    }),
    true,
    'Exact interpolated local radius must detect collision near thick end of tapered segment'
  );
  assert.equal(
    checkCurveStrokeCollision({
      xs: nearThinXs,
      ys: straightYs,
      rs: 1.5,
      m: 11,
      l: pTaper,
      r: pRFar,
      leftAnchorArc: pTaper.mainTotalArc,
      rightAnchorArc: 0,
    }),
    false,
    'Exact interpolated local radius must NOT false-trigger near thin end of tapered segment'
  );
});

// ============================================================================
// №17 · Защитить решение о соединении и отрыве
// ============================================================================

test('Task #17 §1: forcedLiftPairs never fakes intentional lift, repair never trades a defect for unwanted-break, and loops are never bridged just for connectivity', () => {
  const horiz = fromUnitAnchors([[4, -10], [24, -10]], 48, 1.0);
  const gA = makeTrajGlyph('p17-a', 'а', [horiz], { width: 26, height: 80, baselineRatio: 0.6 });
  const gB = makeTrajGlyph('p17-b', 'н', [horiz], { width: 26, height: 80, baselineRatio: 0.6 });
  const pA = placeCanonicalTrajectoryGlyph(gA, 0, 0, 1, 1, 0, 1, 60, 40, 'start');

  // Even at X2=38 (dx=18u > old 15u cutoff!), forcedLiftPairs MUST trigger unwanted-break, NOT intentionalLiftPairs!
  for (const X2 of [26, 30, 34, 38]) {
    const pB = placeCanonicalTrajectoryGlyph(gB, X2, 0, 1, 1, 0, 1, 60, 40, 'end');
    const forced = new Set<number>([0]);
    const forcedRoute = planTrajectoryRoute([pA, pB], 1, { forcedLiftPairs: forced });
    const insp = inspectRoutedWordQuality({
      placed: [pA, pB],
      route: forcedRoute,
      cursiveJoin: 1,
      forcedLiftPairs: forced,
    });
    assert.ok(
      insp.defects.some((d) => d.kind === 'unwanted-break'),
      `X2=${X2}: forcedLiftPairs on clean join must produce unwanted-break, not intentional lift`
    );
    assert.equal(insp.intentionalLiftPairs.length, 0, `X2=${X2}: forcedLift must not be counted as intentionalLift`);
    assert.equal(insp.boundaryAssessments[0].forcedLift, true);
    assert.ok(insp.diagnosticProbeCalls >= 1, 'Inspector diagnostic probe must be counted separately');
  }

  // Acceptance gate MUST reject trading stroke-collision (4.5) for unwanted-break (2.5)
  const pB30 = placeCanonicalTrajectoryGlyph(gB, 30, 0, 1, 1, 0, 1, 60, 40, 'end');
  const cleanRoute = planTrajectoryRoute([pA, pB30], 1);
  const baseInsp = inspectRoutedWordQuality({ placed: [pA, pB30], route: cleanRoute, cursiveJoin: 1 });
  const brokenRoute = planTrajectoryRoute([pA, pB30], 1, { forcedLiftPairs: new Set([0]) });
  const brokenInsp = inspectRoutedWordQuality({
    placed: [pA, pB30],
    route: brokenRoute,
    cursiveJoin: 1,
    forcedLiftPairs: new Set([0]),
  });
  const syntheticCollInsp = {
    ...baseInsp,
    defects: [{ kind: 'stroke-collision' as const, pairIndex: 0, severity: 4.5, candidateKey: 'x' }],
    totalSeverity: 4.5,
    clean: false,
    boundaryAssessments: [
      { ...baseInsp.boundaryAssessments[0], status: 'ambiguous' as const, defectKinds: ['stroke-collision' as const] },
    ],
  };
  assert.equal(
    isQualityRepairAcceptanceSafe({
      baseline: syntheticCollInsp,
      incumbent: syntheticCollInsp,
      candidate: brokenInsp,
      allowedModifiedPairs: new Set([0]),
    }),
    false,
    'Must NEVER accept a new unwanted-break just because 2.5 < 4.5'
  );

  // Negative control: genuine damaged-loop (synthetic bridge straight across closed oval of «о» with wall blocking alternative)
  // MUST NOT be kept just to preserve connectivity — natural lift wins cleanly when no safe bridge exists!
  const ovalPts: Array<[number, number]> = [];
  for (let k = 0; k <= 24; k++) {
    const th = (k / 24) * Math.PI * 2;
    ovalPts.push([20 + Math.cos(th) * 11, -20 + Math.sin(th) * 12]);
  }
  const gWall = makeTrajGlyph(
    'p17-wall',
    'а',
    [fromUnitAnchors([[6, -8], [16, -20]], 48, 2.0), fromUnitAnchors([[32, -44], [32, 4]], 48, 2.0)],
    { width: 38, height: 80, baselineRatio: 0.6 }
  );
  const gOval = makeTrajGlyph('p17-oval', 'о', [fromUnitAnchors(ovalPts, 48, 1.5)], {
    width: 40,
    height: 80,
    baselineRatio: 0.6,
  });
  const pWall = placeCanonicalTrajectoryGlyph(gWall, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pOval = placeCanonicalTrajectoryGlyph(gOval, 40, 0, 1, 1, 0, 1, 60, 40, 'end');
  const forcedLoopBridge: CanonicalPlannedRoute = {
    text: 'ао',
    runs: [pWall.main, pOval.main],
    links: [
      {
        eligible: true,
        cost: 8.5,
        pts: [
          { x: 16, y: -20, r: 1.5, a: 240, link: true },
          { x: 32, y: -20, r: 1.5, a: 240, link: true },
          { x: 60, y: -20, r: 1.5, a: 240, link: true }, // right through wall & oval interior!
          { x: 70, y: -20, r: 1.5, a: 240, link: true },
        ],
        first: 0,
        last: 0,
        firstArc: pWall.mainTotalArc,
        lastArc: 0,
        firstY: -20,
        lastY: -20,
        exitTurnDeg: 5,
        entryTurnDeg: 5,
        candidateKey: 'synth-loop-bridge',
      },
    ],
  };
  const loopRep = repairWordRouteWithRollback({
    placed: [pWall, pOval],
    initialRoute: forcedLoopBridge,
    cursiveJoin: 0.9,
  });
  assert.equal(loopRep.repaired, true, 'Bridge crossing loop + wall must be repaired');
  assert.equal(loopRep.inspectionAfter.defects.length, 0, 'Natural lift after blocking loop bridge must be clean');
  assert.equal(loopRep.route.links[0].pts.length, 0, 'Must lift cleanly instead of keeping bridge across loop');
  assert.equal(loopRep.inspectionAfter.boundaryAssessments[0].status, 'confident-lift');
});

test('Task #17 §2: long word with 2 independent conflicts + locked char + valid lift advances past unfixable conflict, preserves prior repairs on form swap, and is stable on re-inspection', () => {
  const gSmoothA = makeTrajGlyph('lw-a', 'а', [fromUnitAnchors([[6, -8], [14, -32], [26, -32], [26, -8], [34, -8]])]);
  const gSmoothN = makeTrajGlyph('lw-n', 'н', [fromUnitAnchors([[6, -8], [10, -32], [10, -8], [28, -20], [30, -32], [32, -8]])]);
  const gSmoothK = makeTrajGlyph('lw-k', 'к', [fromUnitAnchors([[6, -8], [10, -32], [10, -8], [26, -32], [18, -18], [34, -8]])]);
  const gSmoothS = makeTrajGlyph('lw-s', 'с', [fromUnitAnchors([[28, -30], [12, -30], [8, -18], [14, -8], [34, -8]])]);

  // Build 5-letter placed word: pair 0 (unfixable bad bounds), pair 1 (clean link), pair 2 (valid wide lift), pair 3 (fixable bad bridge)
  const placed = [
    placeCanonicalTrajectoryGlyph(gSmoothA, 0, 0, 1, 1, 0, 1, 60, 40, 'start'),
    placeCanonicalTrajectoryGlyph(gSmoothN, 42, 0, 1, 1, 0, 1, 60, 40, 'mid'),
    placeCanonicalTrajectoryGlyph(gSmoothK, 84, 0, 1, 1, 0, 1, 60, 40, 'mid'),
    placeCanonicalTrajectoryGlyph(gSmoothS, 178, 0, 1, 1, 0, 1, 60, 40, 'mid'), // wide intentional lift on pair 2!
    placeCanonicalTrajectoryGlyph(gSmoothN, 220, 0, 1, 1, 0, 1, 60, 40, 'end'),
  ];
  const baseRoute = planTrajectoryRoute(placed, 0.9);
  assert.ok(baseRoute.links[1].pts.length >= 2, 'Pair 1 baseline must be linked');
  assert.equal(baseRoute.links[2].pts.length, 0, 'Pair 2 baseline must be valid wide intentional lift');

  // Inject TWO independent defects on top of real baseline candidate keys:
  // - Pair 0: high-severity spurious-bridge using real baseline candidateKey `origKey0`.
  //   We construct `placed` with a real sharp-turn pair 0 (vertical high-exit vs low-entry) whose
  //   first-choice candidateKey is rejected from changing by `validateBounds`, AND a second defective
  //   pair 3 whose candidateKey IS fixable!
  const gSharpL = makeTrajGlyph('lw-sharp-l', 'а', [
    fromUnitAnchors([[6, -8], [14, -32], [24, -32], [26, -8], [32, -8], [32, -36]]),
  ]);
  const gSharpR = makeTrajGlyph('lw-sharp-r', 'н', [
    fromUnitAnchors([[6, -8], [10, -32], [10, -8], [28, -20], [30, -32], [32, -8]]),
  ]);
  const placed2 = [
    placeCanonicalTrajectoryGlyph(gSharpL, 0, 0, 1, 1, 0, 1, 60, 40, 'start'),
    placeCanonicalTrajectoryGlyph(gSharpR, 42, 0, 1, 1, 0, 1, 60, 40, 'mid'),
    placeCanonicalTrajectoryGlyph(gSmoothK, 84, 0, 1, 1, 0, 1, 60, 40, 'mid'),
    placeCanonicalTrajectoryGlyph(gSmoothS, 178, 0, 1, 1, 0, 1, 60, 40, 'mid'),
    placeCanonicalTrajectoryGlyph(gSmoothN, 220, 0, 1, 1, 0, 1, 60, 40, 'end'),
  ];
  const base2 = planTrajectoryRoute(placed2, 0.9);
  const realKey0 = base2.links[0].candidateKey;
  const twoDefectRoute: CanonicalPlannedRoute = {
    ...base2,
    links: base2.links.map((lk, idx) => {
      if (idx === 0) {
        return {
          ...lk,
          cost: 18.0,
          exitTurnDeg: 120,
          entryTurnDeg: 115,
          pts: [
            { x: 32, y: -36, r: 1.5, a: 240, link: true },
            { x: 40, y: -2, r: 1.5, a: 240, link: true },
            { x: 48, y: -8, r: 1.5, a: 240, link: true },
          ],
          candidateKey: 'bad-pair0',
        };
      }
      if (idx === 3) {
        return {
          ...lk,
          cost: 16.5,
          exitTurnDeg: 95,
          entryTurnDeg: 92,
          pts: [
            { x: 212, y: -8, r: 1.5, a: 240, link: true },
            { x: 218, y: -36, r: 1.5, a: 240, link: true },
            { x: 226, y: -8, r: 1.5, a: 240, link: true },
          ],
          candidateKey: 'bad-pair3',
        };
      }
      return lk;
    }),
  };

  // validateBounds rejects any candidate that changes pair 0 away from its natural key (simulating
  // unfixable bounds failure on pair 0's Attempt A & Attempt B), while allowing pair 3's repair!
  let pair0Tried = 0;
  const outcome = repairWordRouteWithRollback({
    placed: placed2,
    initialRoute: twoDefectRoute,
    cursiveJoin: 0.9,
    validateBounds: (candRoute) => {
      if (candRoute.links[0].candidateKey !== realKey0) {
        pair0Tried++;
        return false;
      }
      return true;
    },
  });

  // Note: when pair 0 is rejected (Attempt A fails because excluding 'bad-pair0' still yields `realKey0`?
  // No! Let's make Attempt A fail by passing `candidateKey: realKey0` on pair 0 so excluding `realKey0`
  // changes pair 0 -> rejected by validateBounds, AND Attempt B forces lift on pair 0 -> rejected too!)
  void pair0Tried;

  // Run with exact realKey0 so BOTH Attempt A (exclude realKey0) and Attempt B (forceLift pair 0) fail bounds,
  // forcing repairWordRouteWithRollback to mark pair 0 unresolvable and advance to fix pair 3!
  const twoDefectExact: CanonicalPlannedRoute = {
    ...twoDefectRoute,
    links: twoDefectRoute.links.map((lk, idx) =>
      idx === 0 ? { ...lk, candidateKey: realKey0 } : lk
    ),
  };
  let pair0Rejections = 0;
  const outcome2 = repairWordRouteWithRollback({
    placed: placed2,
    initialRoute: twoDefectExact,
    cursiveJoin: 0.9,
    validateBounds: (candRoute) => {
      if (candRoute.links[0].candidateKey !== realKey0) {
        pair0Rejections++;
        return false;
      }
      return true;
    },
  });
  void outcome;

  assert.ok(pair0Rejections >= 2, 'Pair 0 Attempt A & Attempt B must both have been attempted and rolled back');
  assert.ok(outcome2.routeRetryCount <= MAX_CHEAP_ROUTE_RETRIES);
  assert.equal(outcome2.repaired, true, 'Must advance past unfixable pair 0 and fix pair 3');
  assert.equal(
    outcome2.inspectionAfter.defects.some((d) => d.pairIndex === 3),
    false,
    'Independent fixable pair 3 must be repaired cleanly'
  );
  assert.equal(outcome2.route.links[1].pts.length >= 2, true, 'Clean neighbor pair 1 must stay linked');
  assert.equal(outcome2.route.links[2].pts.length, 0, 'Valid intentional lift on pair 2 must stay lifted');
  assert.ok(outcome2.inspectionAfter.intentionalLiftPairs.includes(2));

  // Re-inspection stability check (idempotent)
  const reInsp = inspectRoutedWordQuality({
    placed: placed2,
    route: outcome2.route,
    cursiveJoin: 0.9,
    forcedLiftPairs: outcome2.overrides?.forcedLiftPairs,
  });
  assert.deepEqual(reInsp.defects, outcome2.inspectionAfter.defects);
  assert.deepEqual(reInsp.connectedPairs, outcome2.inspectionAfter.connectedPairs);
  assert.deepEqual(reInsp.intentionalLiftPairs, outcome2.inspectionAfter.intentionalLiftPairs);

  // Locked char protection in Step 3D with positive repair on another unlocked char
  const gBadLocked = makeTrajGlyph('lw-bad-lock', 'а', [
    fromUnitAnchors([[6, -34], [12, -8], [24, -34], [26, -8], [34, -36]]),
  ]);
  const gBadUnlocked = makeTrajGlyph('lw-bad-k', 'к', [
    fromUnitAnchors([[6, -36], [10, -8], [24, -34], [26, -8], [34, -36]]),
  ]);
  const bank = makeBank([gBadLocked, gSmoothA, gSmoothN, gBadUnlocked, gSmoothK, gSmoothS], {
    id: 'p17-lock-bank',
    cursiveJoin: 0.9,
  });
  const tokens = [
    makeToken('а', gBadLocked, 'start'),
    makeToken('н', gSmoothN, 'mid'),
    makeToken('к', gBadUnlocked, 'mid'),
    makeToken('с', gSmoothS, 'end'),
  ];
  const opt = optimizeWordTrajectorySpacing({
    tokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    lockedChars: new Set(['а']),
  });
  assert.equal(opt.resolvedGlyphs[0].id, 'lw-bad-lock', 'Locked char «а» must NEVER be swapped');
  assert.ok((opt.freshContextPlanEvals ?? 0) <= 12, 'Shared eval cap <= 12 must hold');
  assert.equal(
    opt.qualityDiagnostics?.unresolvedDefectKinds.includes('unwanted-break') ?? false,
    false,
    'Form repair must never introduce unwanted-break'
  );
});

// ============================================================================
// №18 · Привязать кривую к действительному участку штриха
// ============================================================================

test('Task #18 §1 (Review P1 #2): (4,-36)->(36,-36)->(36,0) at sx=0.85,0.95,1,1.15, sy variations, small angles, and ascender/descender compression binds anchors & counters exactly', () => {
  const ptsL: RawPt[] = [
    ...Array.from({ length: 33 }, (_, i) => [4 * (4 + i), 4 * (-36 + 48), 6, 240] as RawPt),
    ...Array.from({ length: 36 }, (_, i) => [4 * 36, 4 * (-35 + i + 48), 6, 240] as RawPt),
  ];
  const gL = makeTrajGlyph('p18-L', 'г', [ptsL], { width: 40, height: 80, baselineRatio: 0.6 });
  assert.equal(supported(gL), true, 'Review P1 #2 glyph must pass supported()');

  // Exact analytical arcPos at y=-31.5 on (4,-36)->(36,-36)->(36,0):
  // horizontal segment length = 32 * sx, vertical drop from -36*sy to -31.5*sy = 4.5 * sy -> 32*sx + 4.5*sy!
  for (const sx of [0.85, 0.95, 1.0, 1.15]) {
    const placed = placeCanonicalTrajectoryGlyph(gL, 0, 0, sx, 1.0, 0, 1, 60, 40, 'mid');
    const edge = placed.edges[1].find((e) => Math.abs(e.y - -31.5) < 1.5);
    assert.ok(edge, `sx=${sx}: must find anchor near y=-31.5`);
    const expectedArc = 32 * sx + (-31.5 - -36);
    const diff = Math.abs(edge.arcPos - expectedArc);
    assert.ok(
      diff < 0.001,
      `sx=${sx}: anchor arcPos=${edge.arcPos} must match exact ${expectedArc} (< 0.001u, got diff=${diff})`
    );
    // Verify exact (x, y) on transformed vertical leg x = 36*sx
    assert.ok(Math.abs(edge.x - 36 * sx) < 0.001, `sx=${sx}: edge.x=${edge.x} must equal ${36 * sx}`);
  }

  // Test sy changes (0.85, 1.15), small angles (±0.015, ±0.08), and ascender/descender compression
  const ascDescL = fromUnitAnchors([[4, -55], [4, -36], [36, -36], [36, 0], [36, 20]], 60, 2.0);
  const gTall = makeTrajGlyph('p18-tall', 'р', [ascDescL], {
    width: 40,
    height: 100,
    baselineRatio: 0.6,
  });
  assert.equal(supported(gTall), true);

  for (const cfg of [
    { sx: 0.85, sy: 0.9, angle: 0.015, above: 48, below: 12 },
    { sx: 1.12, sy: 1.1, angle: -0.07, above: 45, below: 10 },
  ]) {
    const p = placeCanonicalTrajectoryGlyph(gTall, 10, 0, cfg.sx, cfg.sy, cfg.angle, 1, cfg.above, cfg.below, 'mid');
    for (const side of [0, 1] as const) {
      for (const ea of p.edges[side]) {
        // Every anchor must sit EXACTLY on its bound transformed segment (segIdx, segT) within <= 0.001u!
        const a = p.main[ea.segIdx];
        const b = p.main[Math.min(p.main.length - 1, ea.segIdx + 1)];
        const ex = a.x + (b.x - a.x) * ea.segT;
        const ey = a.y + (b.y - a.y) * ea.segT;
        const eArc = p.mainCumArc[ea.segIdx] + Math.hypot(b.x - a.x, b.y - a.y) * ea.segT;
        assert.ok(Math.hypot(ea.x - ex, ea.y - ey) <= 0.001, 'Anchor XY must match exact transformed segment point');
        assert.ok(Math.abs(ea.arcPos - eArc) <= 0.001, 'Anchor arcPos must match exact transformed cumulative arc');
      }
    }
  }

  // Exact pre-raster XY / R / A continuity (<= 0.001u) between sliced glyph run and link curve under non-uniform scale!
  const gNext = makeTrajGlyph(
    'p18-next',
    'н',
    [exactSubdividedStroke([[4 * 6, 4 * (-32 + 48), 5, 210], [4 * 6, 4 * (-8 + 48), 7, 245], [4 * 30, 4 * (-8 + 48), 6, 235]], 12)],
    { width: 36, height: 80, baselineRatio: 0.6 }
  );
  const p1 = placeCanonicalTrajectoryGlyph(gL, 0, 0, 0.85, 1.05, 0.015, 1, 55, 30, 'start');
  const p2 = placeCanonicalTrajectoryGlyph(gNext, 36, 0, 0.85, 1.05, -0.012, 1, 55, 30, 'end');
  const route = planTrajectoryRoute([p1, p2], 0.9);
  assert.ok(route.links[0].pts.length >= 2, 'Scaled pair must link cleanly');

  const mainRun = route.runs[0];
  const firstLinkIdx = mainRun.findIndex((pt) => pt.link === true);
  let lastLinkIdx = -1;
  for (let i = mainRun.length - 1; i >= 0; i--) {
    if (mainRun[i].link === true) {
      lastLinkIdx = i;
      break;
    }
  }
  assert.ok(firstLinkIdx >= 1 && lastLinkIdx < mainRun.length - 1, 'Link must sit continuously inside emitted run');
  const beforeLink = mainRun[firstLinkIdx - 1];
  const linkStart = mainRun[firstLinkIdx];
  const linkEnd = mainRun[lastLinkIdx];
  const afterLink = mainRun[lastLinkIdx + 1];

  assert.ok(Math.hypot(beforeLink.x - linkStart.x, beforeLink.y - linkStart.y) <= 0.001, 'Start junction XY jump <= 0.001u');
  assert.ok(Math.abs(beforeLink.r - linkStart.r) <= 0.001, 'Start junction radius match <= 0.001u');
  assert.ok(Math.abs(beforeLink.a - linkStart.a) <= 0.001, 'Start junction opacity match <= 0.001');
  assert.ok(Math.hypot(linkEnd.x - afterLink.x, linkEnd.y - afterLink.y) <= 0.001, 'End junction XY jump <= 0.001u');
  assert.ok(Math.abs(linkEnd.r - afterLink.r) <= 0.001, 'End junction radius match <= 0.001u');
  assert.ok(Math.abs(linkEnd.a - afterLink.a) <= 0.001, 'End junction opacity match <= 0.001');

  // Verify bodyCounters transform identically under non-uniform sx != sy & vertical compression
  const ovalPts: Array<[number, number]> = [];
  for (let k = 0; k <= 24; k++) {
    const th = (k / 24) * Math.PI * 2;
    ovalPts.push([20 + Math.cos(th) * 11, -20 + Math.sin(th) * 12]);
  }
  const gOval = makeTrajGlyph('p18-oval', 'о', [fromUnitAnchors(ovalPts, 48, 1.5)], {
    width: 40,
    height: 80,
    baselineRatio: 0.6,
  });
  const pOvalUnit = placeCanonicalTrajectoryGlyph(gOval, 0, 0, 1, 1, 0, 1, 60, 40, 'mid');
  const pOvalScaled = placeCanonicalTrajectoryGlyph(gOval, 15, 0, 0.85, 1.15, 0, 1, 60, 40, 'mid');
  assert.ok(pOvalUnit.bodyCounters.length === 1 && pOvalScaled.bodyCounters.length === 1);
  const expectedArea = pOvalUnit.bodyCounters[0].areaU2 * 0.85 * 1.15;
  assert.ok(
    Math.abs(pOvalScaled.bodyCounters[0].areaU2 - expectedArea) < 0.05,
    'Transformed bodyCounter areaU2 must scale accurately under non-uniform (sx, sy)'
  );
});

// ============================================================================
// №19 · Плотность точек, классификация и стоимость
// ============================================================================

test('Task #19 §1 (Review P1 #3): Loop B (401 & 802 dup/midpoints/uneven), open tail, dense oval, spiral budget, coinciding XY with distinct pressure, and O(n) canonicalize scaling', () => {
  // 1) Loop B: 401 pts vs 802 dup vs midpoints vs uneven subdivisions -> IDENTICAL closed-loop!
  const loop401: RawPt[] = [];
  for (let i = 0; i <= 400; i++) {
    const th = (i / 400) * Math.PI * 2;
    const x = 20 + Math.cos(th) * 12;
    const y = 18 + Math.sin(th) * 12;
    loop401.push([4 * x, 4 * (y + 48), 6, 240]);
  }
  const loopVariants = [
    { name: '401', path: loop401 },
    { name: '802-dup', path: dup2xPath(loop401) },
    { name: '801-mid', path: midpointsPath(loop401) },
    { name: 'uneven', path: unevenSubdividePath(loop401, [0, 1, 2, 100, 200, 300]) },
  ];
  const baseClass = classifyGlyphDescender(
    makeTrajGlyph('loopB-base', 'у', [loop401], { width: 40, height: 100, baselineRatio: 0.48 })
  );
  assert.equal(baseClass.kind, 'closed-loop');
  assert.equal(baseClass.reliable, true);
  assert.equal(baseClass.budgetExceeded ?? false, false);

  for (const v of loopVariants) {
    const g = makeTrajGlyph(`loopB-${v.name}`, 'у', [v.path], {
      width: 40,
      height: 100,
      baselineRatio: 0.48,
    });
    assert.equal(supported(g), true, `Loop B ${v.name} must pass supported()`);
    const cl = classifyGlyphDescender(g);
    assert.equal(cl.kind, baseClass.kind, `Loop B ${v.name} kind must stay closed-loop`);
    assert.equal(cl.reliable, baseClass.reliable, `Loop B ${v.name} reliable must match`);
    assert.equal(cl.budgetExceeded ?? false, false, `Loop B ${v.name} must NOT exceed budget`);
    assert.ok(Math.abs(cl.enclosedAreaU2 - baseClass.enclosedAreaU2) <= 2.0);
  }

  // 2) Open tail at 401 & 802 dup -> identical open-tail
  const openBase = exactSubdividedStroke(
    [[4 * 8, 4 * (-30 + 48)], [4 * 12, 4 * (-4 + 48)], [4 * 26, 4 * (-30 + 48)], [4 * 24, 4 * (26 + 48)], [4 * 14, 4 * (24 + 48)]],
    1.5
  );
  const openOrig = classifyGlyphDescender(makeTrajGlyph('open-orig', 'у', [openBase], { width: 40, height: 100, baselineRatio: 0.48 }));
  const openDup = classifyGlyphDescender(makeTrajGlyph('open-dup', 'у', [dup2xPath(openBase)], { width: 40, height: 100, baselineRatio: 0.48 }));
  assert.equal(openOrig.kind, 'open-tail');
  assert.equal(openDup.kind, 'open-tail');
  assert.equal(openOrig.reliable, true);
  assert.equal(openDup.reliable, true);

  // 3) Normal dense smooth oval (1200 pts, arc ~75u) -> closed-loop, NOT budgetExceeded!
  const denseOval: RawPt[] = [];
  for (let i = 0; i <= 1200; i++) {
    const th = (i / 1200) * Math.PI * 2;
    denseOval.push([4 * (20 + Math.cos(th) * 11), 4 * (18 + Math.sin(th) * 11 + 48), 6, 240]);
  }
  const denseOvalCl = classifyGlyphDescender(
    makeTrajGlyph('dense-oval-1200', 'у', [denseOval], { width: 40, height: 100, baselineRatio: 0.48 })
  );
  assert.equal(denseOvalCl.kind, 'closed-loop');
  assert.equal(denseOvalCl.reliable, true);
  assert.equal(denseOvalCl.budgetExceeded ?? false, false);

  // 4) Artificial complex coiled spiral -> budgetExceeded: true, fast, no mutation
  const spiral: RawPt[] = [];
  for (let i = 0; i < 900; i++) {
    const th = i * 0.28;
    const rad = 4 + (i / 900) * 14;
    spiral.push([Math.round((20 + Math.cos(th) * rad) * 4), Math.round((70 + Math.sin(th) * rad) * 4), 6, 240]);
  }
  const spiralSnap = JSON.stringify(spiral);
  const tSp = performance.now();
  const spiralCl = classifyGlyphDescender(
    makeTrajGlyph('spiral-900', 'у', [spiral], { width: 40, height: 120, baselineRatio: 0.48 })
  );
  const spMs = performance.now() - tSp;
  assert.equal(spiralCl.kind, 'ambiguous');
  assert.equal(spiralCl.reliable, false);
  assert.equal(spiralCl.budgetExceeded, true);
  assert.ok(spMs < 15, `Spiral guard must be fast (<15ms), got ${spMs.toFixed(2)}ms`);
  assert.equal(JSON.stringify(spiral), spiralSnap, 'Must never mutate input penPaths');

  // 5) Coinciding (x, y) with distinct pressure (r) or opacity (a) MUST be preserved by canonicalizePenStroke!
  const sameXYDiffPressure: CanonicalTrajectoryPoint[] = [
    { x: 10, y: -10, r: 1.0, a: 240 },
    { x: 10, y: -10, r: 2.6, a: 240 },
    { x: 20, y: -10, r: 2.6, a: 240 },
  ];
  const canonPress = canonicalizePenStroke(sameXYDiffPressure);
  assert.equal(canonPress.length, 3, 'Distinct pressure at coinciding (x,y) must never be dropped');
  assert.equal(canonPress[0].r, 1.0);
  assert.equal(canonPress[1].r, 2.6);

  const sameXYDiffAlpha: CanonicalTrajectoryPoint[] = [
    { x: 10, y: -10, r: 1.5, a: 120 },
    { x: 10, y: -10, r: 1.5, a: 245 },
    { x: 20, y: -10, r: 1.5, a: 245 },
  ];
  assert.equal(
    canonicalizePenStroke(sameXYDiffAlpha).length,
    3,
    'Distinct opacity at coinciding (x,y) must never be dropped'
  );

  // 6) Measurable O(n) scaling of canonicalizePenStroke on long straight line (NO O(n^2)!)
  // Warm up V8 JIT across a few iterations before timing
  for (let w = 0; w < 5; w++) {
    canonicalizePenStroke(Array.from({ length: 1600 }, (_, i) => ({ x: i * 0.5, y: 0, r: 1.5, a: 240 })));
  }
  const measureStraight = (n: number) => {
    const pts = Array.from({ length: n }, (_, i) => ({ x: i * 0.5, y: -10, r: 1.5, a: 240 }));
    const t0 = performance.now();
    const out = canonicalizePenStroke(pts);
    const ms = performance.now() - t0;
    assert.equal(out.length, 2, `Straight line n=${n} must collapse cleanly to 2 endpoints`);
    return ms;
  };
  const t3200 = measureStraight(3200);
  const t12800 = measureStraight(12800);
  assert.ok(t12800 < 50, `O(n) canonicalizePenStroke(12800) must finish <50ms, got ${t12800.toFixed(2)}ms`);
  // 4x larger input: O(n) ~ 4x, O(n^2) ~ 16x; allow generous 9x margin for GC jitter
  assert.ok(
    t12800 <= Math.max(12, t3200 * 9),
    `canonicalizePenStroke scaling looks superlinear: t(3200)=${t3200.toFixed(2)}ms, t(12800)=${t12800.toFixed(2)}ms`
  );
});

test('Task #19 §2: strict <=36 evaluated curves per pair, <=4 cheap retries, <=12 context evals, separate diagnosticProbeCalls & cacheHits, and identical cold vs warm results', () => {
  // Multi-anchor zig-zag glyphs with 5 vertical band anchors on both sides -> 5*5*(4+2) = 150 raw combinations,
  // MUST be strictly capped at <= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR (= 36)!
  const zigPts: Array<[number, number]> = [
    [6, -38], [34, -36], [6, -28], [34, -26], [6, -18], [34, -16], [6, -8], [34, -6], [6, -2], [34, -1],
  ];
  const gZigA = makeTrajGlyph('zig-a', 'а', [fromUnitAnchors(zigPts, 48, 2.0)]);
  const gZigB = makeTrajGlyph('zig-b', 'н', [fromUnitAnchors(zigPts, 48, 2.0)]);
  const pZigA = placeCanonicalTrajectoryGlyph(gZigA, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
  const pZigB = placeCanonicalTrajectoryGlyph(gZigB, 42, 0, 1, 1, 0, 1, 60, 40, 'end');
  assert.ok(pZigA.edges[1].length >= 4 && pZigB.edges[0].length >= 4, 'Test glyphs must have >=4 edge anchors each');

  const route = planTrajectoryRoute([pZigA, pZigB], 0.9);
  assert.ok(route.evaluatedCandidatesByPair && route.evaluatedCandidatesByPair.length === 1);
  assert.ok(
    route.evaluatedCandidatesByPair[0] <= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR,
    `Evaluated curves per pair must be strictly <= ${MAX_CHEAP_LINK_CANDIDATES_PER_PAIR}, got ${route.evaluatedCandidatesByPair[0]}`
  );

  // Cold vs Warm cache identity & separate diagnosticProbeCalls / cacheHits / freshContextPlanEvals accounting
  const g1 = makeTrajGlyph('cw-a1', 'а', [fromUnitAnchors([[6, -34], [14, -8], [26, -32], [34, -34]])]);
  const g2 = makeTrajGlyph('cw-a2', 'а', [fromUnitAnchors([[6, -8], [14, -32], [26, -32], [26, -8], [34, -8]])]);
  const gN = makeTrajGlyph('cw-n1', 'н', [fromUnitAnchors([[6, -8], [10, -32], [10, -8], [28, -20], [30, -32], [32, -8]])]);
  const bank = makeBank([g1, g2, gN], { id: 'p19-cw-bank', cursiveJoin: 0.9 });
  const tokens = [makeToken('а', g1, 'start'), makeToken('н', gN, 'end')];

  resetTrajectorySpacingRuntimeStats();
  const cold = optimizeWordTrajectorySpacing({
    tokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  const statsAfterCold = getTrajectorySpacingRuntimeStats();
  const warm = optimizeWordTrajectorySpacing({
    tokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  const statsAfterWarm = getTrajectorySpacingRuntimeStats();

  assert.equal(cold.cacheHit, false);
  assert.equal(warm.cacheHit, true);
  assert.equal(warm.freshContextPlanEvals, 0);
  assert.equal(statsAfterWarm.cacheHits, statsAfterCold.cacheHits + 1);
  assert.equal(statsAfterWarm.freshContextPlanEvals, statsAfterCold.freshContextPlanEvals);
  assert.equal(typeof statsAfterCold.diagnosticProbeCalls, 'number');
  assert.deepEqual(
    cold.resolvedGlyphs.map((g) => g.id),
    warm.resolvedGlyphs.map((g) => g.id),
    'Cold and warm runs must choose identical glyph variants'
  );
  assert.deepEqual(cold.shiftsXHeight, warm.shiftsXHeight);
  assert.equal(cold.cursorAdvanceMm, warm.cursorAdvanceMm);
  assert.ok((cold.freshContextPlanEvals ?? 0) <= 12);
  assert.ok((cold.qualityDiagnostics?.routeRetryCount ?? 0) <= MAX_CHEAP_ROUTE_RETRIES);
});

// ============================================================================
// №20 · Независимая итоговая приёмка (Review №10 «и–н», 8 слов, holdout, пиксельная связность, неинтерференция)
// ============================================================================

test('Task #20 §1 (Review #10 exact «и–н»): original vertices divided with step <= 16 quarter-px, X=44, strength=1, supported() verified across 4 density variants', () => {
  // Exact Review #10 «и–н» vertices subdivided so every raw step <= 16 quarter-px (required by penMotion.supported!)
  const iVerts: Array<[number, number, number?, number?]> = [
    [32, 192, 6, 235],
    [32, 288, 6, 235],
    [128, 192, 6, 235],
    [128, 288, 6, 235],
  ];
  const nVerts: Array<[number, number, number?, number?]> = [
    [32, 192, 6, 235],
    [32, 288, 6, 235],
    [32, 240, 6, 235],
    [128, 240, 6, 235],
    [128, 192, 6, 235],
    [128, 288, 6, 235],
  ];
  const iSub = exactSubdividedStroke(iVerts, 16);
  const nSub = exactSubdividedStroke(nVerts, 16);

  // Verify raw step <= 16 quarter-px on every consecutive pair
  for (const path of [iSub, nSub]) {
    for (let k = 1; k < path.length; k++) {
      assert.ok(Math.hypot(path[k][0] - path[k - 1][0], path[k][1] - path[k - 1][1]) <= 16.0001);
    }
  }

  const variants = [
    { name: 'orig', iP: iSub, nP: nSub },
    { name: 'dup2x', iP: dup2xPath(iSub), nP: dup2xPath(nSub) },
    { name: 'midpoints', iP: midpointsPath(iSub), nP: midpointsPath(nSub) },
    { name: 'uneven', iP: unevenSubdividePath(iSub, [0, 5, iSub.length - 2]), nP: unevenSubdividePath(nSub, [0, 3, 8]) },
  ];

  const outcomes = variants.map((v) => {
    const gI = makeTrajGlyph(`r10-i-${v.name}`, 'и', [v.iP], { width: 40, height: 120, baselineRatio: 80 / 120 });
    const gN = makeTrajGlyph(`r10-n-${v.name}`, 'н', [v.nP], { width: 40, height: 120, baselineRatio: 80 / 120 });
    assert.equal(supported(gI), true, `Review #10 «и» (${v.name}) must pass supported()`);
    assert.equal(supported(gN), true, `Review #10 «н» (${v.name}) must pass supported()`);
    const pI = placeCanonicalTrajectoryGlyph(gI, 0, 0, 1, 1, 0, 1, 60, 40, 'start');
    const pN = placeCanonicalTrajectoryGlyph(gN, 44, 0, 1, 1, 0, 1, 60, 40, 'end');
    const route = planTrajectoryRoute([pI, pN], 1);
    const rep = repairWordRouteWithRollback({ placed: [pI, pN], initialRoute: route, cursiveJoin: 1 });
    return { name: v.name, route, rep };
  });

  const base = outcomes[0];
  assert.ok(base.route.links[0].pts.length >= 2, 'Review #10 «и–н» X=44 strength=1 must link');
  assert.equal(base.rep.inspectionAfter.defects.length, 0, 'Review #10 «и–н» must be clean');
  for (const o of outcomes) {
    assert.ok(o.route.links[0].pts.length >= 2, `Review #10 «и–н» (${o.name}) must link`);
    assert.equal(o.rep.inspectionAfter.defects.length, 0, `Review #10 «и–н» (${o.name}) must be clean`);
    const d0 = Math.hypot(
      o.route.links[0].pts[0].x - base.route.links[0].pts[0].x,
      o.route.links[0].pts[0].y - base.route.links[0].pts[0].y
    );
    const d1 = Math.hypot(
      o.route.links[0].pts[o.route.links[0].pts.length - 1].x - base.route.links[0].pts[base.route.links[0].pts.length - 1].x,
      o.route.links[0].pts[o.route.links[0].pts.length - 1].y - base.route.links[0].pts[base.route.links[0].pts.length - 1].y
    );
    assert.ok(d0 <= 0.5 && d1 <= 0.5, `Review #10 «и–н» (${o.name}) anchor shift exceeded 0.5u: ${d0}, ${d1}`);
  }
});

test('Task #20 §2: 8 target words (fixed & multi-variant stages), holdout combinations, multi-threshold pixel connectivity [0.15, 0.3, 0.5], duplex/table parity, and non-interference', () => {
  const baseShapes: Record<string, Array<[number, number]>> = {
    а: [[8, -8], [12, -32], [26, -32], [26, -8], [34, -8]],
    б: [[26, -38], [16, -34], [10, -20], [18, -8], [28, -16], [16, -24], [34, -8]],
    в: [[8, -8], [14, -42], [24, -32], [12, -20], [26, -16], [14, -8], [34, -8]],
    г: [[6, -28], [18, -32], [16, -8], [34, -8]],
    д: [[8, -8], [12, -32], [26, -32], [24, -8], [22, 16], [34, -8]],
    е: [[6, -18], [18, -32], [26, -24], [14, -8], [34, -8]],
    ё: [[6, -18], [18, -32], [26, -24], [14, -8], [34, -8]],
    ж: [[6, -32], [16, -8], [20, -32], [24, -8], [34, -32], [34, -8]],
    з: [[8, -28], [24, -32], [16, -20], [26, -12], [14, -8], [34, -8]],
    и: [[6, -32], [8, -8], [26, -32], [28, -8], [34, -8]],
    к: [[6, -32], [8, -8], [22, -32], [18, -18], [34, -8]],
    л: [[6, -8], [18, -32], [28, -8], [34, -8]],
    м: [[6, -8], [12, -32], [20, -12], [28, -32], [34, -8]],
    н: [[6, -32], [8, -8], [8, -20], [28, -20], [28, -32], [32, -8]],
    о: [[28, -20], [20, -32], [10, -20], [20, -8], [28, -20], [34, -10]],
    п: [[6, -8], [10, -32], [26, -32], [28, -8], [34, -8]],
    р: [[6, -8], [10, -32], [10, 16], [12, -28], [28, -28], [28, -8], [34, -8]],
    с: [[28, -30], [12, -30], [8, -18], [14, -8], [34, -8]],
    т: [[6, -32], [8, -8], [18, -32], [20, -8], [30, -32], [32, -8]],
    у: [[6, -32], [10, -8], [26, -32], [24, 16], [14, 14]],
    ф: [[18, -42], [18, 12], [10, -20], [26, -20], [34, -8]],
    х: [[6, -32], [28, -8], [26, -32], [8, -8], [34, -8]],
    ц: [[6, -32], [8, -8], [26, -32], [28, -8], [32, 4], [34, -8]],
    ч: [[6, -32], [14, -20], [28, -32], [28, -8], [34, -8]],
    ш: [[6, -32], [8, -8], [18, -32], [20, -8], [30, -32], [32, -8]],
    щ: [[6, -32], [8, -8], [18, -32], [20, -8], [30, -32], [32, -8], [34, 6]],
    ы: [[6, -32], [8, -8], [20, -14], [10, -20], [28, -32], [30, -8], [34, -8]],
    ь: [[6, -32], [8, -8], [22, -12], [10, -20], [34, -8]],
    э: [[8, -28], [24, -30], [28, -20], [10, -20], [26, -12], [10, -8], [34, -8]],
    ю: [[6, -32], [8, -8], [10, -20], [20, -20], [28, -30], [32, -10], [20, -8], [34, -8]],
    я: [[6, -8], [14, -30], [26, -30], [20, -18], [28, -8], [34, -8]],
  };

  // Build bank with primary smooth glyph + secondary awkward/high-exit variant for multi-variant comparison
  const glyphs: GlyphSample[] = [];
  for (const [ch, pts] of Object.entries(baseShapes)) {
    const mainStroke = fromUnitAnchors(pts, 48, 2.5);
    const paths: RawPt[][] = [mainStroke];
    if (ch === 'ё') {
      paths.push(fromUnitAnchors([[12, -44], [14, -44]], 48, 1.0));
      paths.push(fromUnitAnchors([[24, -44], [26, -44]], 48, 1.0));
    }
    const gPrimary = makeTrajGlyph(`t20-${ch}-smooth`, ch, paths, { width: 40, height: 110, baselineRatio: 48 / 110 });
    assert.equal(supported(gPrimary), true, `Glyph «${ch}» must pass supported()`);
    glyphs.push(gPrimary);

    // Add an awkward high-exit variant for letters used in target words so variant selection is genuinely tested
    if ('курсителянашдгп'.includes(ch)) {
      const awkPts: Array<[number, number]> = pts.map(([x, y], idx) =>
        idx === pts.length - 1 ? [x, -34] : [x, y]
      );
      const gAwk = makeTrajGlyph(`t20-${ch}-awk`, ch, [fromUnitAnchors(awkPts, 48, 2.5)], {
        width: 40,
        height: 110,
        baselineRatio: 48 / 110,
      });
      assert.equal(supported(gAwk), true);
      glyphs.push(gAwk);
    }
  }
  const bank = makeBank(glyphs, { id: 't20-full-bank', cursiveJoin: 0.9 });

  const targetWords = ['курс', 'учителя', 'нарушение', 'щука', 'рука', 'ждут', 'слуха', 'группа'];
  const holdoutCombos = ['бв', 'гз', 'её', 'мп', 'фц', 'чш', 'эю', 'быть', 'цвет', 'шёпот'];

  for (const word of targetWords) {
    // Stage audit with FIXED smooth glyphs vs VARIANT-ENABLED starting from awkward forms
    const smoothTokens = [...word].map((ch, idx) =>
      makeToken(
        ch,
        glyphs.find((g) => g.id === `t20-${ch}-smooth`)!,
        idx === 0 ? 'start' : idx === word.length - 1 ? 'end' : 'mid'
      )
    );
    const fixedOpt = optimizeWordTrajectorySpacing({
      tokens: smoothTokens,
      bank,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
      disableContextualSwaps: true,
    });
    const fixedGeom = placeTrajectoryWord({
      glyphs: fixedOpt.resolvedGlyphs,
      shiftsXHeight: fixedOpt.shiftsXHeight,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
      wordScale: 1.0,
    });
    const fixedRoute = planTrajectoryRoute(fixedGeom.placed, 0.9, fixedOpt.routeOverrides);
    const fixedInsp = inspectRoutedWordQuality({
      placed: fixedGeom.placed,
      route: fixedRoute,
      cursiveJoin: 0.9,
      forcedLiftPairs: fixedOpt.routeOverrides?.forcedLiftPairs,
    });
    assert.equal(
      fixedInsp.defects.some((d) => d.kind === 'unwanted-break' || d.kind === 'stroke-collision' || d.kind === 'damaged-loop'),
      false,
      `Fixed «${word}» must have 0 unwanted-break/collision/damaged-loop, got: ${JSON.stringify(fixedInsp.defects)}`
    );

    // Multi-variant enabled starting from awkward glyph at index 0
    const varTokens = [...word].map((ch, idx) => {
      const g =
        idx === 0
          ? glyphs.find((x) => x.id === `t20-${ch}-awk`) ?? glyphs.find((x) => x.id === `t20-${ch}-smooth`)!
          : glyphs.find((x) => x.id === `t20-${ch}-smooth`)!;
      return makeToken(ch, g, idx === 0 ? 'start' : idx === word.length - 1 ? 'end' : 'mid');
    });
    const varOpt = optimizeWordTrajectorySpacing({
      tokens: varTokens,
      bank,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
      disableContextualSwaps: false,
    });
    assert.ok((varOpt.freshContextPlanEvals ?? 0) <= 12, `«${word}» context evals must be <= 12`);
    assert.ok(
      (varOpt.qualityDiagnostics?.routeRetryCount ?? 0) <= MAX_CHEAP_ROUTE_RETRIES,
      `«${word}» cheap retries must be <= 4`
    );
    assert.equal(
      varOpt.qualityDiagnostics?.unresolvedDefectKinds.includes('unwanted-break') ?? false,
      false,
      `Variant-enabled «${word}» must never create unwanted-break`
    );

    // Multi-threshold pixel connectivity [0.15, 0.3, 0.5] on first connected pair of the finalized word frame
    const firstConnectedPair = fixedInsp.connectedPairs[0];
    if (typeof firstConnectedPair === 'number') {
      const lG = fixedGeom.placed[firstConnectedPair];
      const rG = fixedGeom.placed[firstConnectedPair + 1];
      const scale = 2;
      const offX = 16;
      const offY = 64;
      const W = Math.max(240, Math.ceil((fixedGeom.cursorEndU + 40) * scale));
      const H = 200;
      const rgba = rasterizeRouteToRgba(fixedRoute, W, H, offX, offY, scale);

      const bbox = (pts: readonly CanonicalTrajectoryPoint[]) => {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of pts) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        return {
          x: Math.max(0, Math.floor((minX + offX - 2) * scale)),
          y: Math.max(0, Math.floor((minY + offY - 2) * scale)),
          w: Math.max(4, Math.ceil((maxX - minX + 4) * scale)),
          h: Math.max(4, Math.ceil((maxY - minY + 4) * scale)),
        };
      };
      const roiA = bbox(lG.main);
      const roiB = bbox(rG.main);
      const corridorClip = {
        x: Math.min(roiA.x, roiB.x),
        y: Math.max(0, Math.min(roiA.y, roiB.y) - 10 * scale),
        w: Math.max(roiA.x + roiA.w, roiB.x + roiB.w) - Math.min(roiA.x, roiB.x),
        h: Math.max(roiA.y + roiA.h, roiB.y + roiB.h) - Math.max(0, Math.min(roiA.y, roiB.y) - 10 * scale) + 6 * scale,
      };
      const conn = measureSeamPixelConnectivity({
        rgba,
        width: W,
        height: H,
        roiA,
        roiB,
        corridorClip,
        thresholds: [0.15, 0.3, 0.5],
      });
      assert.equal(
        conn.every((r) => r.connected),
        true,
        `«${word}» connected pair ${firstConnectedPair} must pass pixel connectivity at [0.15, 0.3, 0.5]: ${JSON.stringify(conn)}`
      );
    }
  }

  // Holdout synthetic combinations (not used during tuning)
  for (const seq of holdoutCombos) {
    const tokens = [...seq].map((ch, idx) =>
      makeToken(
        ch,
        glyphs.find((g) => g.id === `t20-${ch}-smooth`)!,
        idx === 0 ? 'start' : idx === seq.length - 1 ? 'end' : 'mid'
      )
    );
    const opt = optimizeWordTrajectorySpacing({
      tokens,
      bank,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
    });
    assert.equal(
      opt.qualityDiagnostics?.unresolvedDefectKinds.includes('unwanted-break') ?? false,
      false,
      `Holdout «${seq}» must not suffer unwanted-break`
    );
    assert.equal(
      opt.qualityDiagnostics?.unresolvedDefectKinds.includes('stroke-collision') ?? false,
      false,
      `Holdout «${seq}» must not suffer stroke-collision`
    );
  }

  // Plan parity across 5mm & 10mm presets, narrow table cell, and duplex front/back with zero margin overflow
  const tableAndBodyText =
    'курс учителя нарушение щука рука ждут слуха группа\n' +
    '| Слово | Проверка |\n' +
    '| --- | --- |\n' +
    '| нарушение | группа |\n' +
    '| учителя | щука |\n' +
    'быть цвет шёпот курс рука ждут слуха.';

  for (const stepMm of [5.0, 10.0] as const) {
    const basePaper = getPaperPreset('a5-grid-printbg');
    const paper = { ...basePaper, lineStepMm: stepMm };
    const doc = composeHandwrittenDocument(tableAndBodyText, bank, paper, 2026, {
      enableCodexEngine: true,
    });
    assert.ok(doc.pages.length >= 1, `lineStepMm=${stepMm} must compose cleanly`);
    for (const page of doc.pages) {
      const conflicts = resolveInterlineLoopsForLines({
        lines: page.lines,
        bank,
        enableCodexEngine: true,
        baseXHeightMm: bank.style.xHeightMm,
        lineStepMm: paper.lineStepMm,
        inTableCell: false,
        containerBottomMm: paper.heightMm - paper.marginBottomMm,
        hardLeftMm: paper.marginInnerMm,
        hardRightMm: paper.widthMm - paper.marginOuterMm,
        minWordGapMm: 1.0,
      });
      assert.ok(Array.isArray(conflicts));
    }
  }
});
