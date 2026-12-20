import test from 'node:test';
import assert from 'node:assert/strict';
import type { GlyphPosition, GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { getPaperPreset } from '../layout-engine/paperPresets';
import {
  composeHandwrittenDocument,
  type ComposedDocument,
  type LayoutDiagnostic,
} from '../layout-engine/pageComposer';
import { plan } from './penMotion.js';
import {
  mergeComposeAndRenderBoundaryAudit,
  prepareGuardedHandwrittenOutput,
} from './handwritingPdfExporter';
import type { RenderBoundaryAudit } from './sheetRenderer';
import {
  estimateGlyphBodySlant,
  measureLocalStrokeTangentRad,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
} from './trajectorySpacing';

type RawPt = [number, number, number, number];

function interpolateStroke(
  anchors: Array<[number, number]>,
  stepPx = 1.5,
  radius = 6,
  alpha = 235
): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0] = anchors[i];
    const [x1, y1] = anchors[i + 1];
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(2, Math.ceil(dist / stepPx));
    for (let s = 0; s <= steps; s++) {
      if (i > 0 && s === 0) continue;
      const t = s / steps;
      out.push([
        Math.round((x0 + (x1 - x0) * t) * 4),
        Math.round((y0 + (y1 - y0) * t) * 4),
        radius,
        alpha,
      ]);
    }
  }
  return out;
}

function makeTrajGlyph(
  id: string,
  text: string,
  width: number,
  height: number,
  baselineRatio: number,
  penPaths: RawPt[][],
  position: GlyphPosition = 'any',
  kind: GlyphSample['kind'] = 'char'
): GlyphSample {
  return {
    id,
    text,
    kind,
    position,
    alphaPngDataUrl: '',
    width,
    height,
    baselineRatio,
    refXHeightPx: 40,
    leftBearing: 0,
    rightBearing: 0,
    createdAt: 1700000000000,
    penPaths,
  };
}

function makeBank(
  glyphs: GlyphSample[],
  opts?: { cursiveJoin?: number; useTrajectories?: boolean; xHeightMm?: number }
): HandwritingBank {
  return {
    id: 'task09-synth-bank',
    name: 'Task09 Synthetic Bank',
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
      inkColorHex: '#1d3b8b',
      fallbackFontFamily: 'Caveat',
    },
  };
}

function makeToken(
  text: string,
  glyph: GlyphSample,
  position: GlyphPosition = 'mid',
  kind: MatchedToken['kind'] = 'char'
): MatchedToken {
  return { text, kind, position, glyph };
}

/**
 * Generates a straight line from (x0, y0) to (x1, y1) in refXHeight=40 units
 * (baseline y = 0, top of x-height y = -40 -> glyph px y = 80 + yU), sampled at
 * exact vertical step dyStep with quarter-pixel quantization.
 */
function makeControlLineGlyph(
  id: string,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  dyStep: number
): GlyphSample {
  const dyTotal = Math.abs(y1 - y0);
  const steps = Math.max(1, Math.round(dyTotal / dyStep));
  const stroke: RawPt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const xU = x0 + (x1 - x0) * t;
    const yU = y0 + (y1 - y0) * t;
    stroke.push([Math.round(xU * 4), Math.round((80 + yU) * 4), 6, 235]);
  }
  return makeTrajGlyph(id, 'l', 40, 120, 80 / 120, [stroke]);
}

test('Task #09 §1.1: arc-length slant stays within <=1 deg on control line across dy=2,1,0.5,0.25 and edge trajectories', () => {
  const trueDeg = (Math.atan(10 / 40) * 180) / Math.PI; // 14.036243 deg
  const steps = [2, 1, 0.5, 0.25];
  const measured: number[] = [];

  for (const dy of steps) {
    const g = makeControlLineGlyph(`line-dy-${dy}`, 10, 0, 20, -40, dy);
    const snapshot = JSON.stringify(g.penPaths);
    const est = estimateGlyphBodySlant(g);
    assert.equal(JSON.stringify(g.penPaths), snapshot, 'measurement must never mutate penPaths');
    assert.equal(est.reliable, true, `control line at dy=${dy} must be reliable`);
    assert.ok(
      Math.abs(est.slantDeg - trueDeg) <= 1.0,
      `dy=${dy}: measured ${est.slantDeg} deg vs true ${trueDeg.toFixed(3)} deg (> 1 deg error)`
    );
    measured.push(est.slantDeg);
  }
  const spreadAcrossDensities = Math.max(...measured) - Math.min(...measured);
  assert.ok(
    spreadAcrossDensities <= 2.0,
    `density spread ${spreadAcrossDensities.toFixed(3)} deg exceeded 2 deg`
  );

  // Reverse draw direction: (20, -40) -> (10, 0)
  const reversed = makeControlLineGlyph('line-rev', 20, -40, 10, 0, 0.5);
  const revEst = estimateGlyphBodySlant(reversed);
  assert.equal(revEst.reliable, true);
  assert.ok(Math.abs(revEst.slantDeg - trueDeg) <= 1.0);

  // Negative slant: -18 deg (from (24, 0) to (24 - 40*tan(18°), -40))
  const negTrue = -18.0;
  const negDx = Math.tan((negTrue * Math.PI) / 180) * 40;
  const negGlyph = makeControlLineGlyph('line-neg', 24, 0, 24 + negDx, -40, 0.5);
  const negEst = estimateGlyphBodySlant(negGlyph);
  assert.equal(negEst.reliable, true);
  assert.ok(Math.abs(negEst.slantDeg - negTrue) <= 1.0);

  // Vertical 0 deg
  const vertGlyph = makeControlLineGlyph('line-vert', 18, 0, 18, -40, 0.5);
  const vertEst = estimateGlyphBodySlant(vertGlyph);
  assert.equal(vertEst.reliable, true);
  assert.ok(Math.abs(vertEst.slantDeg) <= 1.0);

  // Variable sampling speed along one stroke + repeated duplicate points
  const varStroke: RawPt[] = [];
  const pushAt = (t: number, repeat = 1) => {
    const xU = 10 + 10 * t;
    const yU = 0 - 40 * t;
    const pt: RawPt = [Math.round(xU * 4), Math.round((80 + yU) * 4), 6, 235];
    for (let r = 0; r < repeat; r++) varStroke.push([...pt] as RawPt);
  };
  for (let i = 0; i <= 40; i++) pushAt((i / 40) * 0.25, i % 7 === 0 ? 4 : 1); // ultra-dense + duplicates
  pushAt(0.55, 3); // sparse jump
  pushAt(0.8, 2);
  for (let i = 0; i <= 30; i++) pushAt(0.8 + (i / 30) * 0.2, 1); // dense end
  const varGlyph = makeTrajGlyph('line-var', 'l', 40, 120, 80 / 120, [varStroke]);
  const varEst = estimateGlyphBodySlant(varGlyph);
  assert.equal(varEst.reliable, true);
  assert.ok(
    Math.abs(varEst.slantDeg - trueDeg) <= 1.0,
    `variable speed + duplicates measured ${varEst.slantDeg} vs ${trueDeg.toFixed(3)}`
  );

  // Separate strokes must never be merged across stroke breaks
  const twoVertStems = makeTrajGlyph('two-stems', 'п', 44, 120, 80 / 120, [
    interpolateStroke([[10, 42], [10, 78]], 0.5),
    interpolateStroke([[30, 42], [30, 78]], 0.5),
  ]);
  const twoStemsEst = estimateGlyphBodySlant(twoVertStems);
  assert.equal(twoStemsEst.reliable, true);
  assert.ok(Math.abs(twoStemsEst.slantDeg) <= 1.0, 'separate vertical strokes must stay 0 deg');
});

test('Task #09 §1.2: rejects false confidence on circles, tiny strokes, single points, X-intersections, opposite slants, and never rewards missing slant', () => {
  // 1) Circle
  const circleStroke: RawPt[] = [];
  for (let i = 0; i <= 96; i++) {
    const a = (i / 96) * Math.PI * 2;
    circleStroke.push([
      Math.round((20 + 17 * Math.cos(a)) * 4),
      Math.round((60 + 17 * Math.sin(a)) * 4),
      6,
      235,
    ]);
  }
  const circleGlyph = makeTrajGlyph('circle', 'о', 40, 120, 80 / 120, [circleStroke]);
  assert.equal(estimateGlyphBodySlant(circleGlyph).reliable, false, 'circle must not be reliable');

  // 2) Tiny stroke (6u)
  const tinyGlyph = makeTrajGlyph('tiny', 'ь', 40, 120, 80 / 120, [
    interpolateStroke([[18, 60], [20, 54]], 0.5),
  ]);
  assert.equal(estimateGlyphBodySlant(tinyGlyph).reliable, false, 'tiny stroke must not be reliable');

  // 3) Single point (with duplicates)
  const singlePtGlyph = makeTrajGlyph('dot', '.', 40, 120, 80 / 120, [
    [
      [80, 240, 6, 235],
      [80, 240, 6, 235],
      [80, 240, 6, 235],
    ],
  ]);
  assert.equal(estimateGlyphBodySlant(singlePtGlyph).reliable, false, 'single point must not be reliable');

  // 4) X-intersection (both downward)
  const xBothDown = makeTrajGlyph('x-down', 'х', 40, 120, 80 / 120, [
    interpolateStroke([[10, 42], [28, 78]], 0.5),
    interpolateStroke([[28, 42], [10, 78]], 0.5),
  ]);
  assert.equal(estimateGlyphBodySlant(xBothDown).reliable, false, 'X (both down) must not be reliable');

  // 5) X-intersection (mixed draw directions: one down, one up)
  const xMixed = makeTrajGlyph('x-mixed', 'х', 40, 120, 80 / 120, [
    interpolateStroke([[10, 42], [28, 78]], 0.5),
    interpolateStroke([[10, 78], [28, 42]], 0.5),
  ]);
  assert.equal(estimateGlyphBodySlant(xMixed).reliable, false, 'X (mixed dir) must not be reliable');

  // 6) Two separate strokes with opposite slants (+22 deg and -22 deg)
  const oppSlants = makeTrajGlyph('opp-slants', 'ж', 46, 120, 80 / 120, [
    interpolateStroke([[6, 78], [22, 42]], 0.5),
    interpolateStroke([[40, 78], [24, 42]], 0.5),
  ]);
  assert.equal(estimateGlyphBodySlant(oppSlants).reliable, false, 'opposite slants must not be reliable');

  // 7) Comparable-only scoring: an unmeasurable (reliable: false) alternative must NEVER win
  // by dropping the slant penalty of a reliably slanted anomalous letter.
  const makeSlantedStem = (id: string, text: string, slantDeg: number) => {
    const dx = Math.tan((slantDeg * Math.PI) / 180) * 32;
    const xTop = 18 + dx * 0.5;
    const xBot = 18 - dx * 0.5;
    return makeTrajGlyph(id, text, 42, 120, 80 / 120, [
      interpolateStroke(
        [
          [6, 72],
          [xTop, 44],
          [xBot, 76],
          [xTop + 8, 44],
          [xBot + 8, 76],
          [36, 72],
        ],
        1.0
      ),
    ]);
  };
  const left = makeSlantedStem('left-n', 'н', 12);
  const right = makeSlantedStem('right-p', 'п', 12);
  const midAnomalous = makeSlantedStem('mid-anom', 'и', -24);
  // Same entry [6, 72] and exit [36, 72], but interior is an X-shape so slant is reliable: false
  const midUnreliable = makeTrajGlyph('mid-unrel', 'и', 42, 120, 80 / 120, [
    interpolateStroke(
      [
        [6, 72],
        [10, 44],
        [30, 76],
        [36, 72],
      ],
      1.0
    ),
    interpolateStroke(
      [
        [30, 44],
        [10, 76],
      ],
      1.0
    ),
  ]);
  assert.equal(estimateGlyphBodySlant(midAnomalous).reliable, true);
  assert.equal(estimateGlyphBodySlant(midUnreliable).reliable, false);

  const bank = makeBank([left, right, midAnomalous, midUnreliable], { cursiveJoin: 0.85 });
  const res = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('н', left, 'start'),
      makeToken('и', midAnomalous, 'mid'),
      makeToken('п', right, 'end'),
    ],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    res.resolvedGlyphs[1].id,
    'mid-anom',
    'losing slant reliability (reliable: false) must never grant a free score bonus'
  );
});

test('Task #09 §1.3: physical arc-length tangent is invariant to point density and duplicate points; penMotion.plan() remains untouched', () => {
  const trueTangentDeg = (Math.atan2(-40, 10) * 180) / Math.PI; // -75.964 deg for (10,0)->(20,-40)
  const angles: number[] = [];

  for (const dy of [2, 1, 0.5, 0.25]) {
    const g = makeControlLineGlyph(`tan-dy-${dy}`, 10, 0, 20, -40, dy);
    const { placed } = placeTrajectoryWord({
      glyphs: [g],
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
      shiftsXHeight: [0],
    });
    const main = placed[0].main;
    const rad = measureLocalStrokeTangentRad(main, 0, true, 8.0);
    assert.ok(rad !== null, `tangent at dy=${dy} must resolve`);
    const deg = (rad! * 180) / Math.PI;
    assert.ok(
      Math.abs(deg - trueTangentDeg) <= 1.5,
      `dy=${dy}: tangent ${deg.toFixed(2)} deg vs true ${trueTangentDeg.toFixed(2)} deg`
    );
    angles.push(deg);
  }
  assert.ok(Math.max(...angles) - Math.min(...angles) <= 1.5);

  // Duplicate points at anchor must not collapse tangent
  const dupStroke: RawPt[] = [
    [40, 320, 6, 235],
    [40, 320, 6, 235],
    [40, 320, 6, 235],
    ...interpolateStroke([[10, 80], [20, 40]], 0.5),
  ];
  const dupGlyph = makeTrajGlyph('tan-dup', 'l', 40, 120, 80 / 120, [dupStroke]);
  const { placed: dupPlaced } = placeTrajectoryWord({
    glyphs: [dupGlyph],
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    shiftsXHeight: [0],
  });
  const dupRad = measureLocalStrokeTangentRad(dupPlaced[0].main, 0, true, 8.0);
  assert.ok(dupRad !== null);
  assert.ok(Math.abs((dupRad! * 180) / Math.PI - trueTangentDeg) <= 1.5);

  // Separately verify penMotion.plan() works across densities without modifying penMotion.js
  const uGlyph = makeTrajGlyph('u-anchor', 'у', 36, 120, 80 / 120, [
    interpolateStroke([[6, 68], [16, 46], [24, 72], [32, 68]], 1.0),
  ]);
  const anchorPositionsU: number[] = [];
  for (const dy of [2, 1, 0.5, 0.25]) {
    const leftLine = makeControlLineGlyph(`plan-dy-${dy}`, 10, 0, 20, -40, dy);
    const { placed } = placeTrajectoryWord({
      glyphs: [leftLine, uGlyph],
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
      shiftsXHeight: [0, 0],
    });
    const route = plan(placed, 0.9) as {
      links: Array<{ pts: Array<{ x: number; y: number }>; first?: number; last?: number }>;
    };
    assert.equal(route.links.length, 1);
    const firstIdx = route.links[0].first;
    if (typeof firstIdx === 'number' && placed[0].main[firstIdx]) {
      anchorPositionsU.push(placed[0].main[firstIdx].x);
    }
  }
  assert.equal(anchorPositionsU.length, 4);
});

test('Task #09 §2.1: 7 compatible forms compare all 6 alternatives regardless of ID or array order; exact tie keeps original', () => {
  // 7 variants of 'д': 6 with suboptimal exits + 1 uniquely best smooth exit placed LAST with id 'zzz-best'
  const makeDVariant = (id: string, exitY: number, extraTipY = exitY) =>
    makeTrajGlyph(id, 'д', 38, 120, 80 / 120, [
      interpolateStroke(
        [
          [8, 70],
          [16, 44],
          [24, 74],
          [18, 92],
          [26, extraTipY],
          [34, exitY],
        ],
        1.0
      ),
    ]);

  const uTarget = makeTrajGlyph('u-target', 'у', 36, 120, 80 / 120, [
    interpolateStroke(
      [
        [4, 72],
        [14, 44],
        [20, 74],
        [28, 44],
        [32, 72],
      ],
      1.0
    ),
  ]);

  const baseD = makeDVariant('aaa-base', 42, 42); // high exit (awkward jump down to y=72)
  const mediocre1 = makeDVariant('bbb-v1', 45, 45);
  const mediocre2 = makeDVariant('ccc-v2', 48, 48);
  const mediocre3 = makeDVariant('ddd-v3', 51, 51);
  const mediocre4 = makeDVariant('eee-v4', 54, 54);
  const mediocre5 = makeDVariant('fff-v5', 58, 58);
  const bestLast = makeDVariant('zzz-best', 72, 72); // exact smooth join to uTarget [4, 72]

  const bank7 = makeBank([baseD, mediocre1, mediocre2, mediocre3, mediocre4, mediocre5, bestLast, uTarget], {
    cursiveJoin: 0.9,
  });

  const res7 = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', baseD, 'start'), makeToken('у', uTarget, 'end')],
    bank: bank7,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });

  assert.equal(
    res7.resolvedGlyphs[0].id,
    'zzz-best',
    '7th/last variant must be evaluated and chosen by geometry'
  );
  assert.equal(
    res7.contextPlanEvals,
    6,
    `short 1-char word with 7 forms must evaluate all 6 alternatives, got ${res7.contextPlanEvals}`
  );

  // Permute BOTH id names AND array order: uniquely best geometric variant must ALWAYS win
  const permutations: Array<{ bestId: string; order: 'normal' | 'reverse' | 'middle' }> = [
    { bestId: 'zzz-999', order: 'normal' },
    { bestId: 'aaa-000', order: 'reverse' },
    { bestId: 'mmm-500', order: 'middle' },
    { bestId: '999-last', order: 'reverse' },
  ];

  for (const perm of permutations) {
    const startVariant = makeDVariant('mid-start', 42, 42);
    const others = [
      makeDVariant('id-z1', 45, 45),
      makeDVariant('id-a2', 48, 48),
      makeDVariant('id-m3', 51, 51),
      makeDVariant('id-b4', 54, 54),
      makeDVariant('id-y5', 58, 58),
    ];
    const bestVariant = makeDVariant(perm.bestId, 72, 72);

    let list: GlyphSample[];
    if (perm.order === 'normal') {
      list = [startVariant, ...others, bestVariant, uTarget];
    } else if (perm.order === 'reverse') {
      list = [uTarget, bestVariant, ...others.slice().reverse(), startVariant];
    } else {
      list = [others[0], others[1], bestVariant, startVariant, ...others.slice(2), uTarget];
    }

    const pBank = makeBank(list, { cursiveJoin: 0.9 });
    const pRes = optimizeWordTrajectorySpacing({
      tokens: [makeToken('д', startVariant, 'start'), makeToken('у', uTarget, 'end')],
      bank: pBank,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
    });
    assert.equal(
      pRes.resolvedGlyphs[0].id,
      perm.bestId,
      `permutation (${perm.bestId}, ${perm.order}) must always pick the uniquely best geometric form`
    );
  }

  // Exact geometric tie: original must be preserved
  const bestTwin = makeDVariant('aaa-twin-exact', 72, 72);
  const tieBank = makeBank([bestLast, bestTwin, baseD, uTarget], { cursiveJoin: 0.9 });
  const tieRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', bestLast, 'start'), makeToken('у', uTarget, 'end')],
    bank: tieBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(tieRes.resolvedGlyphs[0].id, 'zzz-best', 'exact tie must keep original glyph');
  assert.equal((tieRes.contextualSwaps ?? []).length, 0);
});

test('Task #09 §2.2: long word prioritizes trailing bad seam (no left-to-right starvation), covers «ду», «жду», «дуга», «щука», open-tail preservation, and boundaries', () => {
  const smoothA = makeTrajGlyph('a-smooth', 'а', 34, 120, 80 / 120, [
    interpolateStroke([[4, 70], [14, 46], [22, 74], [30, 70]], 1.0),
  ]);
  const smoothA2 = makeTrajGlyph('a-smooth-2', 'а', 34, 120, 80 / 120, [
    interpolateStroke([[4, 69], [14, 46], [22, 74], [30, 69]], 1.0),
  ]);
  const dAwkward = makeTrajGlyph('d-awk', 'д', 38, 120, 80 / 120, [
    interpolateStroke([[6, 70], [16, 44], [24, 74], [18, 92], [32, 42]], 1.0),
  ]);
  const dSmooth = makeTrajGlyph('zzz-d-smooth', 'д', 38, 120, 80 / 120, [
    interpolateStroke([[4, 70], [16, 44], [24, 74], [18, 92], [34, 70]], 1.0),
  ]);
  const uOpen = makeTrajGlyph('u-open', 'у', 36, 120, 80 / 120, [
    interpolateStroke([[4, 70], [14, 46], [20, 72], [28, 46], [22, 92], [14, 96]], 1.0),
  ]);
  const gSmooth = makeTrajGlyph('g-smooth', 'г', 34, 120, 80 / 120, [
    interpolateStroke([[4, 70], [14, 44], [26, 44], [20, 72], [30, 70]], 1.0),
  ]);
  const zhSmooth = makeTrajGlyph('zh-smooth', 'ж', 42, 120, 80 / 120, [
    interpolateStroke([[6, 68], [14, 46], [20, 72], [28, 46], [36, 70]], 1.0),
  ]);
  const shchAwk = makeTrajGlyph('shch-awk', 'щ', 46, 120, 80 / 120, [
    interpolateStroke([[6, 68], [14, 46], [20, 74], [28, 46], [34, 74], [40, 42]], 1.0),
  ]);
  const shchSmooth = makeTrajGlyph('zzz-shch-smooth', 'щ', 46, 120, 80 / 120, [
    interpolateStroke([[6, 68], [14, 46], [20, 74], [28, 46], [34, 74], [42, 70]], 1.0),
  ]);
  const kSmooth = makeTrajGlyph('k-smooth', 'к', 36, 120, 80 / 120, [
    interpolateStroke([[4, 70], [12, 44], [18, 72], [28, 46], [32, 70]], 1.0),
  ]);

  const bank = makeBank(
    [smoothA, smoothA2, dAwkward, dSmooth, uOpen, gSmooth, zhSmooth, shchAwk, shchSmooth, kSmooth],
    { cursiveJoin: 0.9 }
  );

  // 1) Long word (14 chars): 12 smooth 'а' prefix + bad trailing seam 'д'->'у' at indices 12..13
  const longTokens: MatchedToken[] = [];
  for (let i = 0; i < 12; i++) {
    longTokens.push(makeToken('а', smoothA, i === 0 ? 'start' : 'mid'));
  }
  longTokens.push(makeToken('д', dAwkward, 'mid'), makeToken('у', uOpen, 'end'));

  const longRes = optimizeWordTrajectorySpacing({
    tokens: longTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    longRes.resolvedGlyphs[12].id,
    'zzz-d-smooth',
    'trailing bad seam at end of long word must be prioritized and fixed without budget starvation'
  );
  assert.ok((longRes.contextPlanEvals ?? 0) <= 12, 'expensive plan() evals must stay within budget <= 12');

  // 2) Synthetic control words: «ду», «жду», «дуга», «щука» + open-tail path immutability
  const uOpenSnapshot = JSON.stringify(uOpen.penPaths);
  const cases: Array<{ label: string; tokens: MatchedToken[]; idx: number; expectedId: string }> = [
    {
      label: 'ду',
      tokens: [makeToken('д', dAwkward, 'start'), makeToken('у', uOpen, 'end')],
      idx: 0,
      expectedId: 'zzz-d-smooth',
    },
    {
      label: 'жду',
      tokens: [
        makeToken('ж', zhSmooth, 'start'),
        makeToken('д', dAwkward, 'mid'),
        makeToken('у', uOpen, 'end'),
      ],
      idx: 1,
      expectedId: 'zzz-d-smooth',
    },
    {
      label: 'дуга',
      tokens: [
        makeToken('д', dAwkward, 'start'),
        makeToken('у', uOpen, 'mid'),
        makeToken('г', gSmooth, 'mid'),
        makeToken('а', smoothA, 'end'),
      ],
      idx: 0,
      expectedId: 'zzz-d-smooth',
    },
    {
      label: 'щука',
      tokens: [
        makeToken('щ', shchAwk, 'start'),
        makeToken('у', uOpen, 'mid'),
        makeToken('к', kSmooth, 'mid'),
        makeToken('а', smoothA, 'end'),
      ],
      idx: 0,
      expectedId: 'zzz-shch-smooth',
    },
  ];

  for (const c of cases) {
    const res = optimizeWordTrajectorySpacing({
      tokens: c.tokens,
      bank,
      enableCodexEngine: true,
      xHeightMm: 4.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: 5.0,
    });
    assert.equal(res.resolvedGlyphs[c.idx].id, c.expectedId, `word «${c.label}» must pick smooth form`);
  }
  assert.equal(JSON.stringify(uOpen.penPaths), uOpenSnapshot, 'open-tail «у» penPaths must never be deformed/closed');

  // 3) Locked char, Mode A, PNG, cursiveJoin=0 stay strictly untouched
  const locked = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('у', uOpen, 'end')],
    bank,
    enableCodexEngine: true,
    lockedChars: new Set(['д']),
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(locked.resolvedGlyphs[0].id, 'd-awk');

  const modeA = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('у', uOpen, 'end')],
    bank,
    enableCodexEngine: false,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(modeA.resolvedGlyphs[0].id, 'd-awk');
});

test('Task #09 §3.1: boundary audit counter never drops render violations on compose-flagged page and reports unique affected pages + maxOverflowMm', async () => {
  // Case A: 2 distinct violations on 1 page (1 compose + 1 render on page 2, render has larger overflow)
  const diagPage2: LayoutDiagnostic[] = [
    {
      code: 'output-bounds-overflow',
      pageNumber: 2,
      side: 'back',
      scope: 'line',
      lineIndex: 0,
      wordText: 'w2',
      overflowMm: 1.15,
      message: 'compose output bounds warning on page 2',
    },
  ];
  const renderPage2: RenderBoundaryAudit = {
    hasOverflow: true,
    totalViolations: 1,
    affectedPages: [2],
    maxOverflowMm: 2.45,
    hasExactContourOverflow: true,
    hasFallbackEstimatedOverflow: false,
    byPage: [
      {
        pageNumber: 2,
        side: 'back',
        violationCount: 1,
        maxOverflowMm: 2.45,
        hasExactContourOverflow: true,
        hasFallbackEstimatedOverflow: false,
        reasons: ['hard-bound-exceeded'],
      },
    ],
  };
  const mergedA = mergeComposeAndRenderBoundaryAudit(diagPage2, renderPage2);
  assert.equal(mergedA.hasBlockingOverflow, true);
  assert.deepEqual(mergedA.pages, [2]);
  assert.equal(mergedA.affectedPageCount, 1);
  assert.equal(mergedA.count, 1);
  assert.equal(mergedA.composeViolationCount, 1);
  assert.equal(
    mergedA.renderViolationCount,
    1,
    'render violation on a page with a compose warning must NEVER be suppressed to 0'
  );
  assert.equal(mergedA.maxOverflowMm, 2.45);
  assert.equal(mergedA.hasOutputBoundsOverflow, true);
  assert.equal(mergedA.hasRenderConfirmedOverflow, true);

  // Case B: 1 violation caught on BOTH compose & render on page 1 (same page, different overflow precision)
  const diagPage1: LayoutDiagnostic[] = [
    {
      code: 'indivisible-char-overflow',
      pageNumber: 1,
      side: 'front',
      scope: 'line',
      lineIndex: 0,
      wordText: 'w1',
      overflowMm: 1.218,
      message: 'indivisible char overflow on page 1',
    },
  ];
  const renderPage1: RenderBoundaryAudit = {
    hasOverflow: true,
    totalViolations: 1,
    affectedPages: [1],
    maxOverflowMm: 1.218,
    hasExactContourOverflow: true,
    hasFallbackEstimatedOverflow: false,
    byPage: [
      {
        pageNumber: 1,
        side: 'front',
        violationCount: 1,
        maxOverflowMm: 1.218,
        hasExactContourOverflow: true,
        hasFallbackEstimatedOverflow: false,
        reasons: ['hard-bound-exceeded'],
      },
    ],
  };
  const mergedB = mergeComposeAndRenderBoundaryAudit(diagPage1, renderPage1);
  assert.equal(mergedB.hasBlockingOverflow, true);
  assert.deepEqual(mergedB.pages, [1]);
  assert.equal(mergedB.affectedPageCount, 1, 'same violation on both stages must not inflate affected pages');
  assert.equal(mergedB.composeViolationCount, 1);
  assert.equal(mergedB.renderViolationCount, 1);
  assert.equal(mergedB.maxOverflowMm, 1.218);

  // Case C: Multi-page mix (p1 compose only, p2 both with 2 render violations, p3 render only)
  const mergedC = mergeComposeAndRenderBoundaryAudit(
    [
      {
        code: 'output-bounds-overflow',
        pageNumber: 1,
        side: 'front',
        scope: 'line',
        lineIndex: 0,
        wordText: 'p1',
        overflowMm: 0.4,
        message: 'p1',
      },
      {
        code: 'output-bounds-overflow',
        pageNumber: 2,
        side: 'back',
        scope: 'line',
        lineIndex: 0,
        wordText: 'p2',
        overflowMm: 0.8,
        message: 'p2',
      },
    ],
    {
      hasOverflow: true,
      totalViolations: 3,
      affectedPages: [2, 3],
      maxOverflowMm: 1.9,
      hasExactContourOverflow: true,
      hasFallbackEstimatedOverflow: true,
      byPage: [
        {
          pageNumber: 2,
          side: 'back',
          violationCount: 2,
          maxOverflowMm: 1.9,
          hasExactContourOverflow: true,
          hasFallbackEstimatedOverflow: false,
          reasons: ['hard-bound-exceeded'],
        },
        {
          pageNumber: 3,
          side: 'front',
          violationCount: 1,
          maxOverflowMm: 0.6,
          hasExactContourOverflow: false,
          hasFallbackEstimatedOverflow: true,
          reasons: ['fallback-width-exceeded-budget'],
        },
      ],
    }
  );
  assert.deepEqual(mergedC.pages, [1, 2, 3]);
  assert.equal(mergedC.affectedPageCount, 3);
  assert.equal(mergedC.composeViolationCount, 2);
  assert.equal(mergedC.renderViolationCount, 3);
  assert.equal(mergedC.maxOverflowMm, 1.9);

  // Verify blocking is preserved end-to-end in prepareGuardedHandwrittenOutput (used by PDF & Duplex)
  const createHeadlessCanvas = (): HTMLCanvasElement => {
    const ctx: Record<string, unknown> = {
      save: () => {},
      restore: () => {},
      scale: () => {},
      translate: () => {},
      rotate: () => {},
      transform: () => {},
      setTransform: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {},
      bezierCurveTo: () => {},
      arc: () => {},
      rect: () => {},
      clip: () => {},
      fill: () => {},
      stroke: () => {},
      fillRect: () => {},
      strokeRect: () => {},
      clearRect: () => {},
      fillText: () => {},
      strokeText: () => {},
      drawImage: () => {},
      setLineDash: () => {},
      measureText: (t: string) => ({ width: t.length * 10 }),
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
      }),
      putImageData: () => {},
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      font: '16px sans-serif',
      lineCap: 'round',
      lineJoin: 'round',
      textBaseline: 'alphabetic',
    };
    return {
      width: 100,
      height: 100,
      getContext: () => ctx,
    } as unknown as HTMLCanvasElement;
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: () => createHeadlessCanvas(),
  };
  try {
    const wideGlyph = makeTrajGlyph('wide-g', 'ж', 420, 120, 80 / 120, [
      interpolateStroke([[10, 70], [410, 70]], 4.0),
    ]);
    const overflowBank = makeBank([wideGlyph], { cursiveJoin: 0.9, xHeightMm: 12.0 });
    const narrowPaper = {
      ...getPaperPreset('a5-grid-printbg'),
      marginLeftMm: 25,
      marginRightMm: 25,
    };
    const blockedRes = await prepareGuardedHandwrittenOutput({
      text: 'жжжжжж',
      bank: overflowBank,
      paper: narrowPaper,
      seed: 2026,
      enableCodexEngine: true,
      allowOverflow: false,
      pxPerMm: 3,
      createCanvas: createHeadlessCanvas,
    });
    assert.equal(blockedRes.status, 'blocked');
    assert.ok(blockedRes.guard.affectedPageCount >= 1);
    assert.ok(blockedRes.guard.maxOverflowMm > 0);

    const overrideRes = await prepareGuardedHandwrittenOutput({
      text: 'жжжжжж',
      bank: overflowBank,
      paper: narrowPaper,
      seed: 2026,
      enableCodexEngine: true,
      allowOverflow: true,
      pxPerMm: 3,
      createCanvas: createHeadlessCanvas,
    });
    assert.equal(overrideRes.status, 'ready');
    assert.equal(overrideRes.guard.affectedPageCount, blockedRes.guard.affectedPageCount);
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  }
});

test('Task #09 §3.2: autonomous dense multi-variant trajectory long-doc benchmark is deterministic and tracks bounded plan() evals', () => {
  const letters = ['а', 'г', 'д', 'е', 'ж', 'и', 'к', 'н', 'о', 'п', 'р', 'с', 'т', 'у', 'щ'];
  const glyphs: GlyphSample[] = [];
  for (const ch of letters) {
    // 4 dense trajectory variants per letter (step=0.6px -> ~120-160 pts per glyph)
    glyphs.push(
      makeTrajGlyph(`${ch}-v1-awk`, ch, 40, 120, 80 / 120, [
        interpolateStroke([[6, 44], [14, 76], [24, 46], [30, 76], [34, 42]], 0.6),
      ]),
      makeTrajGlyph(`${ch}-v2-hi`, ch, 39, 120, 80 / 120, [
        interpolateStroke([[6, 52], [14, 44], [20, 76], [28, 46], [34, 52]], 0.6),
      ]),
      makeTrajGlyph(`${ch}-v3-mid`, ch, 38, 120, 80 / 120, [
        interpolateStroke([[6, 62], [14, 44], [18, 76], [28, 46], [34, 62]], 0.6),
      ]),
      makeTrajGlyph(`zzz-${ch}-v4-smooth`, ch, 36, 120, 80 / 120, [
        interpolateStroke([[4, 72], [14, 44], [18, 76], [26, 46], [34, 72]], 0.6),
      ])
    );
  }

  const bank = makeBank(glyphs, { cursiveJoin: 0.9, useTrajectories: true });
  const paper = getPaperPreset('a5-grid-printbg');
  const paragraph =
    'жду дугу и щуку, дуга и дорога на уроке физики, где формула движения связывает скорость, ускорение и время без лишних пауз и разрывов.';
  const longText = Array.from({ length: 28 }, (_, idx) => `${idx + 1}. ${paragraph}`).join('\n');

  assert.ok(
    bank.glyphs.every((g) => Array.isArray(g.penPaths) && g.penPaths.length > 0 && g.penPaths[0].length >= 40),
    'autonomous benchmark bank must contain dense trajectories'
  );

  const t0 = performance.now();
  const docCold = composeHandwrittenDocument(longText, bank, paper, 2026, { enableCodexEngine: true });
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  const docWarm = composeHandwrittenDocument(longText, bank, paper, 2026, { enableCodexEngine: true });
  const warmMs = performance.now() - t1;

  const extractSig = (doc: ComposedDocument) =>
    doc.pages.map((p) =>
      p.lines.map((l) =>
        l.words.map((w) => ({
          ids: w.tokens.map((t) => t.glyph?.id ?? t.text),
          shifts: w.trajectoryPairShifts ?? [],
          swaps: w.trajectoryContextSwaps ?? 0,
        }))
      )
    );

  assert.deepEqual(extractSig(docCold), extractSig(docWarm), 'cold and warm runs must be bit-identical');

  let totalWords = 0;
  let totalSwaps = 0;
  let totalContextPlanEvals = 0;
  let maxWordEvals = 0;
  for (const page of docCold.pages) {
    for (const line of page.lines) {
      for (const word of line.words) {
        totalWords++;
        totalSwaps += word.trajectoryContextSwaps ?? 0;
        const evals = word.trajectoryContextPlanEvals ?? 0;
        totalContextPlanEvals += evals;
        if (evals > maxWordEvals) maxWordEvals = evals;
      }
    }
  }

  assert.ok(docCold.pages.length >= 2, `expected multi-page doc, got ${docCold.pages.length}`);
  assert.ok(totalSwaps > 0, 'contextual form selection must actually fire');
  assert.ok(totalContextPlanEvals > 0, 'contextual plan() evaluations must be > 0');
  assert.ok(maxWordEvals <= 12, `per-word eval budget exceeded: ${maxWordEvals}`);
  assert.ok(coldMs < 8000, `cold run too slow: ${coldMs.toFixed(1)} ms`);
  assert.ok(warmMs < 8000, `warm run too slow: ${warmMs.toFixed(1)} ms`);
  assert.ok(totalWords >= 300, `expected >= 300 words, got ${totalWords}`);
});
