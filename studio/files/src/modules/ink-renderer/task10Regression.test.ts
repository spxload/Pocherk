import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  GlyphPosition,
  GlyphSample,
  HandwritingBank,
  MatchedToken,
} from '../handwriting-bank/types';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import { plan } from './penMotion.js';
import {
  classifyGlyphDescender,
  DESCENDER_CLASS_MISMATCH_PENALTY,
  estimateGlyphBodySlant,
  getTrajectorySpacingRuntimeStats,
  measureLocalStrokeTangentRad,
  optimizeWordTrajectorySpacing,
  resetTrajectorySpacingRuntimeStats,
} from './trajectorySpacing';
import { prepareGuardedHandwrittenOutput } from './handwritingPdfExporter';

type RawPt = [number, number, number, number];

function interpolateStroke(
  anchors: Array<[number, number]>,
  stepPx = 1.0,
  radius4 = 6,
  alpha = 235
): RawPt[] {
  const out: RawPt[] = [];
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
        radius4,
        alpha,
      ]);
    }
  }
  return out;
}

/** Exact N equal intervals per segment (matches Review #09 control polyline spec). */
function subdivideExact(
  anchors: Array<[number, number]>,
  intervalsPerSegment = 16,
  radius4 = 6,
  alpha = 235
): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0] = anchors[i];
    const [x1, y1] = anchors[i + 1];
    for (let k = 0; k < intervalsPerSegment; k++) {
      const t = k / intervalsPerSegment;
      out.push([
        (x0 + (x1 - x0) * t) * 4,
        (y0 + (y1 - y0) * t) * 4,
        radius4,
        alpha,
      ]);
    }
  }
  const last = anchors[anchors.length - 1];
  out.push([last[0] * 4, last[1] * 4, radius4, alpha]);
  return out;
}

function reverseRawStroke(stroke: readonly RawPt[]): RawPt[] {
  return stroke.slice().reverse().map((p) => [p[0], p[1], p[2], p[3]]);
}

function clonePenPaths(paths: readonly RawPt[][]): RawPt[][] {
  return paths.map((s) => s.map((p) => [p[0], p[1], p[2], p[3]]));
}

function makeTrajGlyph(
  id: string,
  text: string,
  width: number,
  height: number,
  baselineRatio: number,
  strokes: RawPt[][],
  opts?: {
    kind?: 'char' | 'ligature' | 'word';
    leftBearing?: number;
    rightBearing?: number;
    position?: GlyphPosition;
  }
): GlyphSample {
  return {
    id,
    text,
    kind: opts?.kind ?? 'char',
    alphaPngDataUrl: '',
    width,
    height,
    baselineRatio,
    refXHeightPx: 40,
    leftBearing: opts?.leftBearing ?? 0,
    rightBearing: opts?.rightBearing ?? 0,
    position: opts?.position ?? 'any',
    penPaths: strokes,
    createdAt: 1,
  };
}

function makeBank(
  glyphs: GlyphSample[],
  opts?: { id?: string; cursiveJoin?: number; useTrajectories?: boolean; xHeightMm?: number }
): HandwritingBank {
  return {
    id: opts?.id ?? 'task10-bank',
    name: 'Task 10 Test Bank',
    updatedAt: 1700000000000,
    useTrajectories: opts?.useTrajectories ?? true,
    sourceSampleNames: [],
    verificationHistory: [],
    style: {
      slantDeg: 0,
      xHeightMm: opts?.xHeightMm ?? 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      wordSpacing: 0.85,
      lineHeightMultiplier: 1.0,
      inkDensity: 0.9,
      strokeWeight: 1.0,
      baselineWaveMm: 0,
      wordTiltJitterDeg: 0,
      fatigueAmount: 0,
      mistakeRate: 0,
      cursiveJoin: opts?.cursiveJoin ?? 0.9,
      inkColorHex: '#1d3b8b',
      fallbackFontFamily: 'Caveat',
    },
    glyphs,
  };
}

function makeToken(
  text: string,
  glyph: GlyphSample,
  position: GlyphPosition = 'mid',
  kind: 'char' | 'ligature' | 'word' = 'char'
): MatchedToken {
  return { kind, text, glyph, position };
}

// ============================================================================
// §1 · Direction-invariant geometry (Review #09 P1 #1)
// ============================================================================

test('Task #10 §1: Review #09 control polylines 1 & 2 measure ~0 deg with reliable=true in BOTH directions; right/left slant, single-stroke reversal, duplicates, uneven density, and trailing remainder stay <= 1 deg', () => {
  // Baseline at y = 80 (baselineRatio = 80/120, refXHeightPx = 40), so baseline-relative Y = y - 80.
  const toRaw = (pts: Array<[number, number]>): Array<[number, number]> =>
    pts.map(([x, y]) => [x, 80 + y]);

  // Review #09 Control Polyline 1: (8, -36) -> (8, 0) -> (24, -36) -> (24, 0)
  const poly1Anchors = toRaw([
    [8, -36],
    [8, 0],
    [24, -36],
    [24, 0],
  ]);
  const poly1FwdStroke = subdivideExact(poly1Anchors, 16);
  const poly1RevStroke = reverseRawStroke(poly1FwdStroke);
  const poly1Fwd = makeTrajGlyph('p1-fwd', 'и', 40, 120, 80 / 120, [poly1FwdStroke]);
  const poly1Rev = makeTrajGlyph('p1-rev', 'и', 40, 120, 80 / 120, [poly1RevStroke]);

  const snap1 = clonePenPaths(poly1Fwd.penPaths!);
  const s1Fwd = estimateGlyphBodySlant(poly1Fwd);
  const s1Rev = estimateGlyphBodySlant(poly1Rev);

  assert.equal(s1Fwd.reliable, true, 'Polyline 1 forward must be reliable');
  assert.equal(s1Rev.reliable, true, 'Polyline 1 reverse must be reliable');
  assert.ok(Math.abs(s1Fwd.slantDeg) <= 1.0, `Polyline 1 forward expected ~0 deg, got ${s1Fwd.slantDeg}`);
  assert.ok(Math.abs(s1Rev.slantDeg) <= 1.0, `Polyline 1 reverse expected ~0 deg, got ${s1Rev.slantDeg}`);
  assert.ok(
    Math.abs(s1Fwd.slantDeg - s1Rev.slantDeg) <= 0.05,
    `Polyline 1 fwd/rev mismatch: ${s1Fwd.slantDeg} vs ${s1Rev.slantDeg}`
  );
  assert.deepEqual(poly1Fwd.penPaths, snap1, 'penPaths must NEVER be mutated or reversed');

  // Review #09 Control Polyline 2: (8, -36) -> (8, 0) -> (32, -36) -> (32, 0)
  const poly2Anchors = toRaw([
    [8, -36],
    [8, 0],
    [32, -36],
    [32, 0],
  ]);
  const poly2FwdStroke = subdivideExact(poly2Anchors, 16);
  const poly2RevStroke = reverseRawStroke(poly2FwdStroke);
  const poly2Fwd = makeTrajGlyph('p2-fwd', 'и', 44, 120, 80 / 120, [poly2FwdStroke]);
  const poly2Rev = makeTrajGlyph('p2-rev', 'и', 44, 120, 80 / 120, [poly2RevStroke]);

  const s2Fwd = estimateGlyphBodySlant(poly2Fwd);
  const s2Rev = estimateGlyphBodySlant(poly2Rev);

  assert.equal(s2Fwd.reliable, true, 'Polyline 2 forward must be reliable');
  assert.equal(s2Rev.reliable, true, 'Polyline 2 reverse must be reliable');
  assert.ok(Math.abs(s2Fwd.slantDeg) <= 1.0, `Polyline 2 forward expected ~0 deg, got ${s2Fwd.slantDeg}`);
  assert.ok(Math.abs(s2Rev.slantDeg) <= 1.0, `Polyline 2 reverse expected ~0 deg, got ${s2Rev.slantDeg}`);
  assert.ok(
    Math.abs(s2Fwd.slantDeg - s2Rev.slantDeg) <= 0.05,
    `Polyline 2 fwd/rev mismatch: ${s2Fwd.slantDeg} vs ${s2Rev.slantDeg}`
  );

  // Right slant (+16 deg) and left slant (-16 deg) in BOTH forward and reverse directions
  for (const trueDeg of [16, -16]) {
    const dx = Math.tan((trueDeg * Math.PI) / 180) * 34;
    const x1Top = 16 + dx * 0.5;
    const x1Bot = 16 - dx * 0.5;
    const x2Top = 30 + dx * 0.5;
    const x2Bot = 30 - dx * 0.5;
    const strokeFwd = subdivideExact(
      toRaw([
        [x1Top, -36],
        [x1Bot, -2],
        [x2Top, -36],
        [x2Bot, -2],
      ]),
      16
    );
    const gFwd = makeTrajGlyph(`sl-${trueDeg}-f`, 'и', 52, 120, 80 / 120, [strokeFwd]);
    const gRev = makeTrajGlyph(`sl-${trueDeg}-r`, 'и', 52, 120, 80 / 120, [
      reverseRawStroke(strokeFwd),
    ]);
    const estF = estimateGlyphBodySlant(gFwd);
    const estR = estimateGlyphBodySlant(gRev);
    assert.equal(estF.reliable, true, `trueDeg=${trueDeg} fwd must be reliable`);
    assert.equal(estR.reliable, true, `trueDeg=${trueDeg} rev must be reliable`);
    assert.ok(
      Math.abs(estF.slantDeg - trueDeg) <= 1.0,
      `trueDeg=${trueDeg} fwd error > 1 deg: got ${estF.slantDeg}`
    );
    assert.ok(
      Math.abs(estR.slantDeg - trueDeg) <= 1.0,
      `trueDeg=${trueDeg} rev error > 1 deg: got ${estR.slantDeg}`
    );
    assert.ok(
      Math.abs(estF.slantDeg - estR.slantDeg) <= 0.05,
      `trueDeg=${trueDeg} fwd/rev mismatch: ${estF.slantDeg} vs ${estR.slantDeg}`
    );
  }

  // Reversing ONE of multiple separate strokes must keep identical slant & reliable=true
  const dx14 = Math.tan((14 * Math.PI) / 180) * 34;
  const stem1 = interpolateStroke(toRaw([[14 + dx14 * 0.5, -36], [14 - dx14 * 0.5, -2]]), 0.75);
  const stem2 = interpolateStroke(toRaw([[28 + dx14 * 0.5, -36], [28 - dx14 * 0.5, -2]]), 0.75);
  const twoDown = makeTrajGlyph('two-down', 'н', 46, 120, 80 / 120, [stem1, stem2]);
  const oneRev = makeTrajGlyph('one-rev', 'н', 46, 120, 80 / 120, [
    stem1,
    reverseRawStroke(stem2),
  ]);
  const eTwoDown = estimateGlyphBodySlant(twoDown);
  const eOneRev = estimateGlyphBodySlant(oneRev);
  assert.equal(eTwoDown.reliable, true);
  assert.equal(eOneRev.reliable, true);
  assert.ok(Math.abs(eTwoDown.slantDeg - 14) <= 1.0);
  assert.ok(Math.abs(eOneRev.slantDeg - 14) <= 1.0);
  assert.ok(Math.abs(eTwoDown.slantDeg - eOneRev.slantDeg) <= 0.05);

  // Duplicate points + uneven sampling frequency + short trailing remainder (33.5u -> non-multiple of 4u)
  const dx12 = Math.tan((12 * Math.PI) / 180) * 33.5;
  const xStart = 22 + dx12 * 0.5;
  const xEnd = 22 - dx12 * 0.5;
  const unevenPts: RawPt[] = [];
  const tVals = [0, 0, 0.02, 0.04, 0.04, 0.06, 0.08, 0.25, 0.5, 0.5, 0.5, 0.88, 0.91, 0.94, 0.97, 1, 1];
  for (const t of tVals) {
    unevenPts.push([
      (xStart + (xEnd - xStart) * t) * 4,
      (44 + 33.5 * t) * 4,
      6,
      235,
    ]);
  }
  const unevenFwd = makeTrajGlyph('uneven-f', 'л', 44, 120, 80 / 120, [unevenPts]);
  const unevenRev = makeTrajGlyph('uneven-r', 'л', 44, 120, 80 / 120, [
    reverseRawStroke(unevenPts),
  ]);
  const eUF = estimateGlyphBodySlant(unevenFwd);
  const eUR = estimateGlyphBodySlant(unevenRev);
  assert.equal(eUF.reliable, true);
  assert.equal(eUR.reliable, true);
  assert.ok(Math.abs(eUF.slantDeg - 12) <= 1.0, `uneven fwd got ${eUF.slantDeg}`);
  assert.ok(Math.abs(eUR.slantDeg - 12) <= 1.0, `uneven rev got ${eUR.slantDeg}`);
  assert.ok(Math.abs(eUF.slantDeg - eUR.slantDeg) <= 0.05);

  // Ambiguous figures MUST still be rejected (reliable: false)
  // 1) Circle & Oval
  const circlePts: Array<[number, number]> = [];
  const ovalPts: Array<[number, number]> = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    circlePts.push([20 + Math.cos(a) * 14, 62 + Math.sin(a) * 14]);
    ovalPts.push([20 + Math.cos(a) * 11, 62 + Math.sin(a) * 16]);
  }
  assert.equal(
    estimateGlyphBodySlant(makeTrajGlyph('circle', 'о', 40, 120, 80 / 120, [interpolateStroke(circlePts, 1.0)])).reliable,
    false
  );
  assert.equal(
    estimateGlyphBodySlant(makeTrajGlyph('oval', 'о', 40, 120, 80 / 120, [interpolateStroke(ovalPts, 1.0)])).reliable,
    false
  );
  // 2) Tiny stroke & single point
  assert.equal(
    estimateGlyphBodySlant(makeTrajGlyph('tiny', 'и', 40, 120, 80 / 120, [interpolateStroke([[16, 60], [16, 68]], 0.5)])).reliable,
    false
  );
  assert.equal(
    estimateGlyphBodySlant(makeTrajGlyph('pt', '.', 20, 120, 80 / 120, [[[40, 280, 6, 235]]])).reliable,
    false
  );
  // 3) X-shape and 2-stroke opposite slants
  assert.equal(
    estimateGlyphBodySlant(
      makeTrajGlyph('x-shape', 'х', 44, 120, 80 / 120, [
        interpolateStroke([[10, 44], [30, 78]], 1.0),
        interpolateStroke([[30, 44], [10, 78]], 1.0),
      ])
    ).reliable,
    false
  );
  // 4) 4-stroke opposite slants (2 parallel strokes at +22 deg AND 2 parallel strokes at -22 deg!)
  const dx22 = Math.tan((22 * Math.PI) / 180) * 34;
  const fourOpp = makeTrajGlyph('four-opp', 'ж', 60, 120, 80 / 120, [
    interpolateStroke([[16 + dx22 * 0.5, 44], [16 - dx22 * 0.5, 78]], 1.0),
    interpolateStroke([[26 + dx22 * 0.5, 44], [26 - dx22 * 0.5, 78]], 1.0),
    interpolateStroke([[36 - dx22 * 0.5, 44], [36 + dx22 * 0.5, 78]], 1.0),
    interpolateStroke([[46 - dx22 * 0.5, 44], [46 + dx22 * 0.5, 78]], 1.0),
  ]);
  assert.equal(
    estimateGlyphBodySlant(fourOpp).reliable,
    false,
    '4-stroke opposite slants (2 at +22 deg vs 2 at -22 deg) must be rejected as ambiguous'
  );

  // Tangent density invariance check still holds
  const sparseLine = [
    { x: 0, y: 0 },
    { x: 10, y: -5 },
    { x: 20, y: -10 },
  ];
  const denseLine: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= 40; i++) {
    denseLine.push({ x: (20 * i) / 40, y: (-10 * i) / 40 });
    if (i % 7 === 0) denseLine.push({ x: (20 * i) / 40, y: (-10 * i) / 40 });
  }
  const tSparse = measureLocalStrokeTangentRad(sparseLine, 0, false);
  const tDense = measureLocalStrokeTangentRad(denseLine, 0, false);
  assert.ok(tSparse !== null && tDense !== null);
  assert.ok(Math.abs(tSparse - tDense) < 1e-6);
});

// ============================================================================
// §2 · Descender shape classification (Review #09 P1 #2) & Step 3C integration
// ============================================================================

test('Task #10 §2.1: classifyGlyphDescender handles Review #09 A/B/C (fwd & rev), low loop (<Y=4), near-touch pen thickness, upper bowl + open tail, dense auxiliary stroke, no descender, and never bridges separate strokes', () => {
  const toRaw = (pts: Array<[number, number]>): Array<[number, number]> =>
    pts.map(([x, y]) => [x, 80 + y]);

  const baseDesc: Array<[number, number]> = [
    [12, -25],
    [12, 28],
    [24, 35],
    [34, 24],
  ];

  // Variant A: wide open U-arc returning to (34, 1) -> open-tail (BOTH directions)
  const strokeA = interpolateStroke(toRaw([...baseDesc, [34, 1]]), 1.0, 6);
  const cAFwd = classifyGlyphDescender(makeTrajGlyph('A-f', 'д', 48, 130, 80 / 130, [strokeA]));
  const cARev = classifyGlyphDescender(
    makeTrajGlyph('A-r', 'д', 48, 130, 80 / 130, [reverseRawStroke(strokeA)])
  );
  assert.equal(cAFwd.kind, 'open-tail', 'Variant A forward must be open-tail');
  assert.equal(cAFwd.reliable, true);
  assert.equal(cARev.kind, 'open-tail', 'Variant A reverse must be open-tail');
  assert.equal(cARev.reliable, true);

  // Variant B: crosses back to (6, 1) -> closed-loop (BOTH directions)
  const strokeB = interpolateStroke(toRaw([...baseDesc, [6, 1]]), 1.0, 6);
  const cBFwd = classifyGlyphDescender(makeTrajGlyph('B-f', 'д', 48, 130, 80 / 130, [strokeB]));
  const cBRev = classifyGlyphDescender(
    makeTrajGlyph('B-r', 'д', 48, 130, 80 / 130, [reverseRawStroke(strokeB)])
  );
  assert.equal(cBFwd.kind, 'closed-loop', 'Variant B forward must be closed-loop');
  assert.equal(cBFwd.reliable, true);
  assert.equal(cBRev.kind, 'closed-loop', 'Variant B reverse must be closed-loop');
  assert.equal(cBRev.reliable, true);

  // Variant C: short upward hook to (34, 15) -> open-tail (BOTH directions)
  const strokeC = interpolateStroke(toRaw([...baseDesc, [34, 15]]), 1.0, 6);
  const cCFwd = classifyGlyphDescender(makeTrajGlyph('C-f', 'д', 48, 130, 80 / 130, [strokeC]));
  const cCRev = classifyGlyphDescender(
    makeTrajGlyph('C-r', 'д', 48, 130, 80 / 130, [reverseRawStroke(strokeC)])
  );
  assert.equal(cCFwd.kind, 'open-tail', 'Variant C forward must be open-tail');
  assert.equal(cCFwd.reliable, true);
  assert.equal(cCRev.kind, 'open-tail', 'Variant C reverse must be open-tail');
  assert.equal(cCRev.reliable, true);

  // Closed loop lying ENTIRELY below Y = 4 (starts at y=6, loops around y=12..34, closes at y=10)
  const lowLoopAnchors = toRaw([
    [18, 6],
    [16, 28],
    [8, 32],
    [6, 20],
    [22, 12],
  ]);
  const lowLoopFwd = interpolateStroke(lowLoopAnchors, 1.0, 6);
  const cLowF = classifyGlyphDescender(makeTrajGlyph('low-f', 'у', 40, 130, 80 / 130, [lowLoopFwd]));
  const cLowR = classifyGlyphDescender(
    makeTrajGlyph('low-r', 'у', 40, 130, 80 / 130, [reverseRawStroke(lowLoopFwd)])
  );
  assert.equal(cLowF.kind, 'closed-loop', 'Low loop wholly below Y=4 must be closed-loop (fwd)');
  assert.equal(cLowF.reliable, true);
  assert.equal(cLowR.kind, 'closed-loop', 'Low loop wholly below Y=4 must be closed-loop (rev)');
  assert.equal(cLowR.reliable, true);

  // Near-touch depends on rendered stroke thickness (center gap = 5.0u):
  // thick pen (r = 3.0u => rP+rQ = 6.0u => inkGap = -1.0u) -> closed-loop
  // thin pen  (r = 1.0u => rP+rQ = 2.0u => inkGap = +3.0u) -> ambiguous (reliable: false)
  const nearTouchAnchors = toRaw([
    [14, -20],
    [14, 30],
    [28, 34],
    [34, 18],
    [19, 10], // closest distance to x=14 vertical stem is exactly 5.0u!
  ]);
  const cNearThick = classifyGlyphDescender(
    makeTrajGlyph('near-thick', 'д', 48, 130, 80 / 130, [interpolateStroke(nearTouchAnchors, 1.0, 12)])
  );
  const cNearThin = classifyGlyphDescender(
    makeTrajGlyph('near-thin', 'д', 48, 130, 80 / 130, [interpolateStroke(nearTouchAnchors, 1.0, 4)])
  );
  assert.equal(cNearThick.kind, 'closed-loop', 'Thick stroke near-touch must close cavity');
  assert.equal(cNearThick.reliable, true);
  assert.equal(cNearThin.kind, 'ambiguous', 'Thin stroke near-touch must be marked ambiguous');
  assert.equal(cNearThin.reliable, false);

  // Upper oval of «д» (closed bowl ABOVE baseline) + OPEN lower tail -> MUST be open-tail!
  const dUpperBowlOpenTail = interpolateStroke(
    toRaw([
      [24, -28],
      [12, -26],
      [10, -10],
      [24, -6],
      [26, -28], // closes upper bowl above y = -2
      [26, 26],
      [14, 30], // open lower tail
    ]),
    1.0,
    6
  );
  const cDU = classifyGlyphDescender(
    makeTrajGlyph('d-bowl-open', 'д', 44, 130, 80 / 130, [dUpperBowlOpenTail])
  );
  assert.equal(cDU.kind, 'open-tail', 'Upper oval of «д» + open tail must stay open-tail');
  assert.equal(cDU.reliable, true);

  // Extra densely-sampled short auxiliary stroke must NEVER break classification or main-stroke selection
  const denseShortAux: RawPt[] = [];
  for (let i = 0; i <= 160; i++) {
    denseShortAux.push([(8 + (i / 160) * 6) * 4, (50 + (i / 160) * 2) * 4, 6, 235]);
  }
  const cWithDenseAux = classifyGlyphDescender(
    makeTrajGlyph('aux-dense', 'д', 48, 130, 80 / 130, [denseShortAux, strokeA])
  );
  assert.equal(cWithDenseAux.kind, 'open-tail');
  assert.equal(cWithDenseAux.reliable, true);

  // No descender -> 'none'
  const cNone = classifyGlyphDescender(
    makeTrajGlyph('no-desc', 'а', 40, 120, 80 / 120, [
      interpolateStroke(toRaw([[8, -28], [8, -2], [28, -2], [28, -28]]), 1.0, 6),
    ])
  );
  assert.equal(cNone.kind, 'none');
  assert.equal(cNone.reliable, true);

  // Separate strokes MUST NEVER be artificially bridged into a false closed loop
  const sep1 = interpolateStroke(toRaw([[12, -20], [12, 28], [26, 34]]), 1.0, 6);
  const sep2 = interpolateStroke(toRaw([[28, 30], [8, 6]]), 1.0, 6);
  const cSep = classifyGlyphDescender(
    makeTrajGlyph('sep-strokes', 'д', 44, 130, 80 / 130, [sep1, sep2])
  );
  assert.equal(cSep.kind, 'open-tail', 'Two separate strokes must never be artificially bridged');
  assert.equal(cSep.reliable, true);
});

test('Task #10 §2.2: Step 3C preserves open-tail AND closed-loop symmetrically on comparable joins, allows large cross-class rescue when no same-class alt exists, respects locks/margins/lifts, and covers «ду», «учителя», «группа», «щука» at 5mm and 10mm', () => {
  const toRaw = (pts: Array<[number, number]>): Array<[number, number]> =>
    pts.map(([x, y]) => [x, 80 + y]);

  // Helper letter 'а' with clean right exit at (34, -8)
  const aLeft = makeTrajGlyph('a-left', 'а', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [34, -8]]), 1.5),
  ]);

  // Four variants of 'у' for symmetric open-tail vs closed-loop selection:
  // 1) openAwkward: entry high/far at (18, -38) -> poor join with aLeft, OPEN tail
  const uOpenAwkward = makeTrajGlyph('u-open-awk', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[18, -38], [14, -8], [26, -8], [28, -32], [24, 24], [12, 22]]), 1.5),
  ]);
  // 2) openSmooth: clean entry at (8, -10) -> very smooth join, OPEN tail
  const uOpenSmooth = makeTrajGlyph('u-open-smooth', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -10], [14, -32], [14, -8], [26, -8], [28, -32], [24, 24], [12, 22]]), 1.5),
  ]);
  // 3) closedSlightlyBetter: entry at (6, -8) -> slightly better raw join (~0.6..1.5 pts better than openSmooth), CLOSED loop
  const uClosedSlightlyBetter = makeTrajGlyph('u-closed-edge', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [14, -32], [14, -8], [26, -8], [28, -32], [24, 28], [10, 20], [30, 8]]), 1.5),
  ]);
  // 4) closedAwkward: entry high/far at (18, -38) -> poor join, CLOSED loop
  const uClosedAwkward = makeTrajGlyph('u-closed-awk', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[18, -38], [14, -8], [26, -8], [28, -32], [24, 28], [10, 20], [30, 8]]), 1.5),
  ]);
  // 5) closedSmooth: clean entry at (8, -10) -> very smooth join, CLOSED loop
  const uClosedSmooth = makeTrajGlyph('u-closed-smooth', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -10], [14, -32], [14, -8], [26, -8], [28, -32], [24, 28], [10, 20], [30, 8]]), 1.5),
  ]);
  // 6) openSlightlyBetter: entry at (6, -8) -> slightly better raw join than closedSmooth, OPEN tail
  const uOpenSlightlyBetter = makeTrajGlyph('u-open-edge', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [14, -32], [14, -8], [26, -8], [28, -32], [24, 24], [12, 22]]), 1.5),
  ]);

  assert.equal(classifyGlyphDescender(uOpenAwkward).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(uOpenSmooth).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(uOpenSlightlyBetter).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(uClosedAwkward).kind, 'closed-loop');
  assert.equal(classifyGlyphDescender(uClosedSmooth).kind, 'closed-loop');
  assert.equal(classifyGlyphDescender(uClosedSlightlyBetter).kind, 'closed-loop');
  assert.ok(DESCENDER_CLASS_MISMATCH_PENALTY > 1.5 && DESCENDER_CLASS_MISMATCH_PENALTY < 4.0);

  const origPathsSnapshot = clonePenPaths(uOpenAwkward.penPaths!);

  // Case A: OPEN original + smooth OPEN alt + slightly-better CLOSED alt -> MUST pick smooth OPEN!
  const bankOpenCase = makeBank([aLeft, uOpenAwkward, uOpenSmooth, uClosedSlightlyBetter], {
    id: 'bank-open-preserve',
  });
  const resOpen = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', aLeft, 'start'), makeToken('у', uOpenAwkward, 'end')],
    bank: bankOpenCase,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    resOpen.resolvedGlyphs[1].id,
    'u-open-smooth',
    'Open-tail original must pick smooth open-tail alt over slightly-smoother closed-loop alt'
  );
  assert.equal(resOpen.contextualSwaps?.[0]?.fromDescenderClass, 'open-tail');
  assert.equal(resOpen.contextualSwaps?.[0]?.toDescenderClass, 'open-tail');
  assert.equal(resOpen.contextualSwaps?.[0]?.fromDescenderReliable, true);
  assert.equal(resOpen.contextualSwaps?.[0]?.toDescenderReliable, true);
  assert.ok(resOpen.contextualSwaps![0].scoreAfter < resOpen.contextualSwaps![0].scoreBefore);
  assert.deepEqual(uOpenAwkward.penPaths, origPathsSnapshot, 'Original glyph points must stay immutable');

  // Case B (REVERSE): CLOSED original + smooth CLOSED alt + slightly-better OPEN alt -> MUST pick smooth CLOSED!
  const bankClosedCase = makeBank([aLeft, uClosedAwkward, uClosedSmooth, uOpenSlightlyBetter], {
    id: 'bank-closed-preserve',
  });
  const resClosed = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', aLeft, 'start'), makeToken('у', uClosedAwkward, 'end')],
    bank: bankClosedCase,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    resClosed.resolvedGlyphs[1].id,
    'u-closed-smooth',
    'Closed-loop original must symmetrically pick smooth closed-loop alt over slightly-smoother open-tail alt'
  );
  assert.equal(resClosed.contextualSwaps?.[0]?.fromDescenderClass, 'closed-loop');
  assert.equal(resClosed.contextualSwaps?.[0]?.toDescenderClass, 'closed-loop');

  // Case C: NO compatible same-class alt AND large real seam gain -> cross-class rescue IS ALLOWED (not a rigid ban)!
  const bankRescue = makeBank([aLeft, uOpenAwkward, uClosedSlightlyBetter], {
    id: 'bank-cross-rescue',
  });
  const resRescue = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', aLeft, 'start'), makeToken('у', uOpenAwkward, 'end')],
    bank: bankRescue,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    resRescue.resolvedGlyphs[1].id,
    'u-closed-edge',
    'Without a same-class alt, a genuinely large seam rescue must still be permitted'
  );
  assert.equal(resRescue.contextualSwaps?.[0]?.fromDescenderClass, 'open-tail');
  assert.equal(resRescue.contextualSwaps?.[0]?.toDescenderClass, 'closed-loop');

  // Case D: Locked char always stays untouched (higher priority than contextual choice)
  const resLocked = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', aLeft, 'start'), makeToken('у', uOpenAwkward, 'end')],
    bank: bankOpenCase,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    lockedChars: new Set(['у']),
  });
  assert.equal(resLocked.resolvedGlyphs[1].id, 'u-open-awk');

  // Case E: Synthetic control words «ду», «учителя», «группа», «щука» at BOTH 5 mm and 10 mm
  const makeSimpleLetter = (id: string, ch: string, entryY = -8, exitY = -8): GlyphSample =>
    makeTrajGlyph(id, ch, 38, 120, 80 / 120, [
      interpolateStroke(
        toRaw([
          [6, entryY],
          [12, -32],
          [14, -8],
          [26, -32],
          [26, -8],
          [32, exitY],
        ]),
        1.5
      ),
    ]);

  const dOpenAwk = makeTrajGlyph('d-open-awk', 'д', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [22, 22], [14, 18]]), 1.5),
  ]);
  const dOpenSmooth = makeTrajGlyph('d-open-smooth', 'д', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [22, 22], [32, -8]]), 1.5),
  ]);
  const dClosedEdge = makeTrajGlyph('d-closed-edge', 'д', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [22, 26], [8, 18], [34, -8]]), 1.5),
  ]);
  const rOpenAwk = makeTrajGlyph('r-open-awk', 'р', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[18, -38], [28, -30], [26, -10], [14, -10], [14, 24]]), 1.5),
  ]);
  const rOpenSmooth = makeTrajGlyph('r-open-smooth', 'р', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -10], [14, -30], [28, -30], [26, -10], [14, -10], [14, 24]]), 1.5),
  ]);
  const rClosedEdge = makeTrajGlyph('r-closed-edge', 'р', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [16, 28], [2, 18], [26, 2], [28, -30], [34, -8]]), 1.5),
  ]);
  const shchaOpen = makeTrajGlyph('shcha-open', 'щ', 46, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -30], [10, -8], [18, -30], [20, -8], [30, -30], [32, -8], [34, 18], [40, -8]]), 1.5),
  ]);

  assert.equal(classifyGlyphDescender(dOpenAwk).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(dOpenSmooth).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(dClosedEdge).kind, 'closed-loop');
  assert.equal(classifyGlyphDescender(rOpenAwk).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(rOpenSmooth).kind, 'open-tail');
  assert.equal(classifyGlyphDescender(rClosedEdge).kind, 'closed-loop');

  // Case D2: Intentional pen lift preserved (far natural lift must NOT be replaced by an awkward stretched link)
  const liftLeft = makeTrajGlyph('lift-l', 'а', 44, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [10, -32], [18, -32], [14, -8]]), 1.5),
  ]);
  const liftRight = makeTrajGlyph('lift-r', 'о', 44, 120, 80 / 120, [
    interpolateStroke(toRaw([[32, -36], [36, -10], [24, -10], [32, -36]]), 1.5),
  ]);
  const liftRightStretched = makeTrajGlyph('lift-r-stretch', 'о', 44, 120, 80 / 120, [
    interpolateStroke(toRaw([[24, -38], [36, -10], [24, -10], [32, -36]]), 1.5),
  ]);
  const liftRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', liftLeft, 'start'), makeToken('о', liftRight, 'end')],
    bank: makeBank([liftLeft, liftRight, liftRightStretched], { id: 'task10-lift-preserve' }),
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(liftRes.resolvedGlyphs[1].id, 'lift-r', 'Intentional pen lift must be preserved');

  const controlGlyphs: GlyphSample[] = [
    dOpenAwk,
    dOpenSmooth,
    dClosedEdge,
    uOpenAwkward,
    uOpenSmooth,
    uClosedSlightlyBetter,
    rOpenAwk,
    rOpenSmooth,
    rClosedEdge,
    shchaOpen,
    makeSimpleLetter('ch-1', 'ч'),
    makeSimpleLetter('i-1', 'и'),
    makeSimpleLetter('t-1', 'т'),
    makeSimpleLetter('e-1', 'е'),
    makeSimpleLetter('l-1', 'л'),
    makeSimpleLetter('ya-1', 'я'),
    makeSimpleLetter('g-1', 'г'),
    makeSimpleLetter('p-1', 'п'),
    makeSimpleLetter('a-1', 'а'),
    makeSimpleLetter('k-1', 'к'),
  ];
  const controlBank = makeBank(controlGlyphs, { id: 'task10-control-words' });
  const pickFirst = (ch: string) => controlGlyphs.find((g) => g.text === ch)!;

  for (const lineStepMm of [5.0, 10.0]) {
    for (const word of ['ду', 'учителя', 'группа', 'щука']) {
      const chars = Array.from(word);
      const tokens: MatchedToken[] = chars.map((ch, i) =>
        makeToken(ch, pickFirst(ch), i === 0 ? 'start' : i === chars.length - 1 ? 'end' : 'mid')
      );
      const res = optimizeWordTrajectorySpacing({
        tokens,
        bank: controlBank,
        enableCodexEngine: true,
        xHeightMm: 4.0,
        widthScale: 1.0,
        letterSpacing: 0,
        lineStepMm,
      });
      assert.equal(res.finalCollisionScore, 0, `word «${word}» at ${lineStepMm}mm must have 0 collisions`);
      // Every open-tail original letter that had a smooth open-tail alt must remain open-tail!
      for (let i = 0; i < chars.length; i++) {
        const tokGlyph = tokens[i].glyph;
        if (!tokGlyph) continue;
        const origClass = classifyGlyphDescender(tokGlyph).kind;
        const chosenClass = classifyGlyphDescender(res.resolvedGlyphs[i]).kind;
        if (origClass === 'open-tail') {
          assert.equal(
            chosenClass,
            'open-tail',
            `word «${word}» char '${chars[i]}' at ${lineStepMm}mm must preserve open-tail (got ${chosenClass})`
          );
        }
      }
    }
  }
});

// ============================================================================
// §3 · Fair budget (10 equal-priority positions), cache telemetry, regressions
// ============================================================================

test('Task #10 §3.1: 10 equally prioritized problematic positions (2 candidates each) where ONLY position 10 has a gain fixes position 10 within <= 12 evals; 7-form order & ID invariance preserved', () => {
  const toRaw = (pts: Array<[number, number]>): Array<[number, number]> =>
    pts.map(([x, y]) => [x, 80 + y]);

  // Build a 12-letter word: fixed anchor 'н' + 10 interior letters (positions 1..10) + fixed anchor 'п'.
  // Every letter exits at (34, -8) and enters awkwardly at (18, -38), so ALL 10 interior positions
  // have IDENTICAL left+right seam severity in prioritizedPositions!
  // Positions 1..9 each have 2 no-gain alternatives; ONLY position 10 (the 10th equally prioritized
  // position!) has a genuinely smooth alternative entering at (6, -8) that drops seam cost from ~12 to ~5.5.
  const startAnchor = makeTrajGlyph('anc-start', 'н', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [12, -32], [26, -32], [34, -8]]), 1.5),
  ]);
  const endAnchor = makeTrajGlyph('anc-end', 'п', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[18, -38], [14, -8], [26, -8], [34, -8]]), 1.5),
  ]);

  const letters = ['а', 'б', 'в', 'г', 'д', 'е', 'ж', 'з', 'и', 'к'];
  const glyphs: GlyphSample[] = [startAnchor, endAnchor];
  const startTokens: MatchedToken[] = [makeToken('н', startAnchor, 'start')];

  for (let i = 0; i < letters.length; i++) {
    const ch = letters[i];
    const baseG = makeTrajGlyph(`${ch}-orig`, ch, 40, 120, 80 / 120, [
      interpolateStroke(toRaw([[18, -38], [14, -8], [26, -8], [34, -8]]), 1.5),
    ]);
    glyphs.push(baseG);
    startTokens.push(makeToken(ch, baseG, 'mid'));

    if (i < 9) {
      // Positions 1..9: 2 equally-awkward no-gain alternatives each
      glyphs.push(
        makeTrajGlyph(`${ch}-alt1`, ch, 40, 120, 80 / 120, [
          interpolateStroke(toRaw([[18, -38], [13, -8], [27, -8], [34, -8]]), 1.5),
        ]),
        makeTrajGlyph(`${ch}-alt2`, ch, 40, 120, 80 / 120, [
          interpolateStroke(toRaw([[19, -38], [14, -9], [26, -9], [34, -8]]), 1.5),
        ])
      );
    } else {
      // Position 10 (the 10th equally prioritized position!): 1 no-gain alt + 1 smooth winner entering at (6, -8)!
      glyphs.push(
        makeTrajGlyph(`${ch}-alt-nogain`, ch, 40, 120, 80 / 120, [
          interpolateStroke(toRaw([[19, -38], [14, -8], [26, -8], [34, -8]]), 1.5),
        ]),
        makeTrajGlyph(`${ch}-alt-winner`, ch, 40, 120, 80 / 120, [
          interpolateStroke(toRaw([[6, -8], [12, -32], [26, -32], [34, -8]]), 1.5),
        ])
      );
    }
  }
  startTokens.push(makeToken('п', endAnchor, 'end'));

  resetTrajectorySpacingRuntimeStats();
  const bank10 = makeBank(glyphs, { id: 'task10-ten-equal-pos' });
  const res10 = optimizeWordTrajectorySpacing({
    tokens: startTokens,
    bank: bank10,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });

  assert.ok(
    (res10.freshContextPlanEvals ?? 0) <= 12,
    `Must respect MAX_CONTEXT_EVALS_PER_WORD=12, got ${res10.freshContextPlanEvals}`
  );
  assert.equal(
    res10.resolvedGlyphs[10].id,
    'к-alt-winner',
    '10th equally prioritized position MUST receive its Wave-1 attempt and be fixed within budget 12'
  );
  assert.equal(res10.cacheHit, false);

  // Re-verify 1 position with 6 alternatives (7 forms), array permutation, and ID renaming
  const leftAnchor = makeTrajGlyph('l-anc', 'н', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [12, -32], [14, -8], [26, -32], [34, -8]]), 1.5),
  ]);
  const rightAnchor = makeTrajGlyph('r-anc', 'п', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [12, -32], [26, -32], [28, -8], [34, -8]]), 1.5),
  ]);
  const sevenForms: GlyphSample[] = [
    makeTrajGlyph('m-0', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[18, -38], [14, -8], [26, -8], [20, -38]]), 1.5)]),
    makeTrajGlyph('m-1', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[16, -34], [14, -8], [26, -8], [22, -34]]), 1.5)]),
    makeTrajGlyph('m-2', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[14, -28], [14, -8], [26, -8], [24, -28]]), 1.5)]),
    makeTrajGlyph('m-3', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[12, -22], [14, -8], [26, -8], [26, -22]]), 1.5)]),
    makeTrajGlyph('m-4', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[10, -16], [14, -8], [26, -8], [28, -16]]), 1.5)]),
    makeTrajGlyph('m-5', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[8, -12], [14, -8], [26, -8], [30, -12]]), 1.5)]),
    makeTrajGlyph('m-6-best', 'о', 40, 120, 80 / 120, [interpolateStroke(toRaw([[6, -8], [14, -32], [26, -32], [34, -8]]), 1.5)]),
  ];

  const runWithOrderAndIds = (ordered: GlyphSample[], idSuffix: string) => {
    const renamed = ordered.map((g, idx) => ({ ...g, id: `rn-${idSuffix}-${idx}-${g.id}` }));
    const orig = renamed.find((g) => g.id.endsWith('m-0'))!;
    const b = makeBank([leftAnchor, rightAnchor, ...renamed], { id: `bank-7-${idSuffix}` });
    const r = optimizeWordTrajectorySpacing({
      tokens: [
        makeToken('н', leftAnchor, 'start'),
        makeToken('о', orig, 'mid'),
        makeToken('п', rightAnchor, 'end'),
      ],
      bank: b,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
    });
    return r.resolvedGlyphs[1].id;
  };

  const w1 = runWithOrderAndIds(sevenForms, 'fwd');
  const w2 = runWithOrderAndIds(sevenForms.slice().reverse(), 'rev');
  const w3 = runWithOrderAndIds(
    [sevenForms[3], sevenForms[0], sevenForms[6], sevenForms[1], sevenForms[5], sevenForms[2], sevenForms[4]],
    'shuf'
  );
  assert.ok(w1.endsWith('m-6-best'));
  assert.ok(w2.endsWith('m-6-best'));
  assert.ok(w3.endsWith('m-6-best'));
});

test('Task #10 §3.2: Separate freshContextPlanEvals & cacheHits verify 0 fresh evals on cached repeat and cold vs warm long-document compose parity; Mode A, PNG, cursiveJoin=0, digits, ligatures, words, script boundaries, and export guard remain intact', () => {
  const toRaw = (pts: Array<[number, number]>): Array<[number, number]> =>
    pts.map(([x, y]) => [x, 80 + y]);

  const a1 = makeTrajGlyph('a1', 'а', 38, 120, 80 / 120, [
    interpolateStroke(toRaw([[16, -36], [12, -8], [26, -8], [20, -34]]), 1.5),
  ]);
  const a2 = makeTrajGlyph('a2', 'а', 38, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [12, -32], [26, -32], [32, -8]]), 1.5),
  ]);
  const u1 = makeTrajGlyph('u1', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[18, -36], [14, -8], [26, -8], [24, 22], [12, 20]]), 1.5),
  ]);
  const u2 = makeTrajGlyph('u2', 'у', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [14, -32], [26, -8], [24, 22], [12, 20]]), 1.5),
  ]);
  const d1 = makeTrajGlyph('d1', 'д', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [22, 22], [14, 18]]), 1.5),
  ]);
  const d2 = makeTrajGlyph('d2', 'д', 40, 120, 80 / 120, [
    interpolateStroke(toRaw([[8, -8], [10, -32], [26, -32], [26, -8], [22, 22], [34, -8]]), 1.5),
  ]);
  const latA = makeTrajGlyph('lat-a', 'a', 38, 120, 80 / 120, [
    interpolateStroke(toRaw([[6, -8], [12, -32], [26, -32], [32, -8]]), 1.5),
  ]);
  const digit5 = makeTrajGlyph('dig-5', '5', 36, 120, 80 / 120, [
    interpolateStroke(toRaw([[26, -34], [10, -34], [10, -18], [26, -12], [10, -6]]), 1.5),
  ]);
  const ligDu = makeTrajGlyph(
    'lig-du',
    'ду',
    76,
    120,
    80 / 120,
    [interpolateStroke(toRaw([[8, -8], [12, -32], [28, -8], [44, -32], [68, -8]]), 1.5)],
    { kind: 'ligature' }
  );
  const wordDu = makeTrajGlyph(
    'word-du',
    'ду',
    76,
    120,
    80 / 120,
    [interpolateStroke(toRaw([[8, -8], [12, -32], [28, -8], [44, -32], [68, -8]]), 1.5)],
    { kind: 'word' }
  );

  const bank = makeBank([a1, a2, u1, u2, d1, d2, latA, digit5, ligDu, wordDu], {
    id: 'task10-cache-bank',
  });

  // 1) Exact single-call repeat: cold has freshContextPlanEvals > 0 & cacheHit=false;
  //    warm repeat has freshContextPlanEvals === 0 & cacheHit=true & runtime fresh delta === 0!
  resetTrajectorySpacingRuntimeStats();
  const callParams = {
    tokens: [makeToken('д', d1, 'start'), makeToken('у', u1, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  };
  const coldCall = optimizeWordTrajectorySpacing(callParams);
  const statsAfterCold = getTrajectorySpacingRuntimeStats();
  assert.equal(coldCall.cacheHit, false);
  assert.ok((coldCall.freshContextPlanEvals ?? 0) > 0, 'Cold call must run fresh context plan evals');
  assert.equal(statsAfterCold.cacheMisses, 1);
  assert.equal(statsAfterCold.cacheHits, 0);
  assert.equal(statsAfterCold.freshContextPlanEvals, coldCall.freshContextPlanEvals);

  const warmCall = optimizeWordTrajectorySpacing(callParams);
  const statsAfterWarm = getTrajectorySpacingRuntimeStats();
  assert.equal(warmCall.cacheHit, true, 'Exact repeat must be a cache hit');
  assert.equal(warmCall.freshContextPlanEvals, 0, 'Cached repeat MUST report 0 fresh evals');
  assert.equal(
    statsAfterWarm.freshContextPlanEvals - statsAfterCold.freshContextPlanEvals,
    0,
    'Runtime freshContextPlanEvals delta on cached repeat must be strictly 0'
  );
  assert.equal(statsAfterWarm.cacheHits, 1);
  assert.deepEqual(
    warmCall.resolvedGlyphs.map((g) => g.id),
    coldCall.resolvedGlyphs.map((g) => g.id)
  );

  // 2) Cold vs Warm long-document compose telemetry & exact output parity
  const longText = Array.from({ length: 18 }, (_, i) => `ду аду уда дау дуа адуу ${i + 1}`).join(
    ' '
  );
  const preset = getPaperPreset('a5-grid-printbg');
  const docBank = makeBank([a1, a2, u1, u2, d1, d2, latA, digit5], {
    id: 'task10-doc-cache-bank',
  });

  resetTrajectorySpacingRuntimeStats();
  const coldDoc = composeHandwrittenDocument(longText, docBank, preset, 26, {
    enableCodexEngine: true,
  });
  const docStatsCold = getTrajectorySpacingRuntimeStats();

  resetTrajectorySpacingRuntimeStats();
  const warmDoc = composeHandwrittenDocument(longText, docBank, preset, 26, {
    enableCodexEngine: true,
  });
  const docStatsWarm = getTrajectorySpacingRuntimeStats();

  assert.ok(docStatsCold.freshContextPlanEvals > 0, 'Cold compose must perform real Step 3C evals');
  assert.equal(docStatsWarm.freshContextPlanEvals, 0, 'Warm repeat compose must perform 0 fresh evals');
  assert.ok(docStatsWarm.cacheHits > 0, 'Warm repeat compose must record cache hits');
  assert.equal(warmDoc.pages.length, coldDoc.pages.length, 'Cold vs warm page count must match');

  const collectWordSig = (doc: typeof coldDoc) =>
    doc.pages.flatMap((p) =>
      p.lines.flatMap((l) =>
        l.words.map((w) => ({
          t: w.text,
          ids: w.tokens.map((tok) => tok.glyph?.id ?? tok.text),
          sh: w.trajectoryPairShifts ?? [],
        }))
      )
    );
  assert.deepEqual(collectWordSig(warmDoc), collectWordSig(coldDoc), 'Cold vs warm forms & shifts must match 1:1');

  // 3) Non-interference: Mode A (enableCodexEngine=false), PNG (useTrajectories=false), cursiveJoin=0,
  //    digits, script boundaries, ligatures, whole words, and export guard
  const modeARes = optimizeWordTrajectorySpacing({ ...callParams, enableCodexEngine: false });
  assert.deepEqual(modeARes.resolvedGlyphs.map((g) => g.id), ['d1', 'u1']);
  assert.equal(modeARes.freshContextPlanEvals, 0);

  const pngBank = makeBank([d1, d2, u1, u2], { id: 'png-bank', useTrajectories: false });
  const pngRes = optimizeWordTrajectorySpacing({ ...callParams, bank: pngBank });
  assert.deepEqual(pngRes.resolvedGlyphs.map((g) => g.id), ['d1', 'u1']);

  const zeroJoinBank = makeBank([d1, d2, u1, u2], { id: 'zero-join', cursiveJoin: 0 });
  const zeroJoinRes = optimizeWordTrajectorySpacing({ ...callParams, bank: zeroJoinBank });
  assert.deepEqual(zeroJoinRes.resolvedGlyphs.map((g) => g.id), ['d1', 'u1']);

  const mixedScriptRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', d1, 'start'), makeToken('a', latA, 'mid'), makeToken('5', digit5, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.deepEqual(mixedScriptRes.resolvedGlyphs.map((g) => g.id), ['d1', 'lat-a', 'dig-5']);

  const ligRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('ду', ligDu, 'any', 'ligature')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.deepEqual(ligRes.resolvedGlyphs.map((g) => g.id), ['lig-du']);

  const wordRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('ду', wordDu, 'any', 'word')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.deepEqual(wordRes.resolvedGlyphs.map((g) => g.id), ['word-du']);

  // Export guard intact
  assert.equal(typeof prepareGuardedHandwrittenOutput, 'function');
  assert.equal(typeof plan, 'function');
});
