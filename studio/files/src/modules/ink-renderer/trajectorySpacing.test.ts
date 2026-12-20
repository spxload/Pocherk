import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { applyChoices, getLockedChars } from '../handwriting-bank/variants';
import { place } from './penMotion.js';
import {
  computePlacedWordRightExtentMm,
  optimizeWordTrajectorySpacing,
  segmentToSegmentClosest,
} from './trajectorySpacing';

const TINY_PNG = 'data:image/png;base64,AA==';

type StrokePt = [number, number, number, number];

function interpolateStroke(
  anchors: Array<[number, number]>,
  radius4 = 7,
  alpha = 230
): StrokePt[] {
  const out: StrokePt[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const [x0, y0] = anchors[i];
    const [x1, y1] = anchors[i + 1];
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(2, Math.ceil(dist / 8));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push([
        Math.round(x0 + (x1 - x0) * t),
        Math.round(y0 + (y1 - y0) * t),
        radius4,
        alpha,
      ]);
    }
  }
  const [lx, ly] = anchors[anchors.length - 1];
  out.push([Math.round(lx), Math.round(ly), radius4, alpha]);
  return out;
}

/**
 * Helper to create synthetic trajectory glyphs in exact quarter-pixel coordinates
 * (width=44, height=84, refXHeightPx=40, baselineRatio=0.55 => baseline at y=46.2px => 4*y ≈ 185).
 */
function makeSyntheticGlyph(
  id: string,
  text: string,
  strokes: StrokePt[][],
  opts: {
    width?: number;
    height?: number;
    baselineRatio?: number;
    leftBearing?: number;
    rightBearing?: number;
    kind?: GlyphSample['kind'];
  } = {}
): GlyphSample {
  return {
    id,
    text,
    kind: opts.kind ?? 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width: opts.width ?? 44,
    height: opts.height ?? 84,
    baselineRatio: opts.baselineRatio ?? 0.55,
    refXHeightPx: 40,
    leftBearing: opts.leftBearing ?? -0.05,
    rightBearing: opts.rightBearing ?? -0.05,
    penPaths: strokes,
    createdAt: 1,
  };
}

// Baseline in 4x coords for height=84, baselineRatio=0.55 is ~185. Body is y in [25..185], descender y in [186..310].
function makeNormalBodyGlyph(id: string, ch: string): GlyphSample {
  const stroke = interpolateStroke([
    [32, 165],
    [48, 85],
    [84, 75],
    [112, 165],
    [140, 152],
  ]);
  return makeSyntheticGlyph(id, ch, [stroke]);
}

function makeRightDescenderLoopGlyph(id: string, ch: string): GlyphSample {
  // Body + lower descender loop swinging out to the right edge below baseline
  const stroke = interpolateStroke([
    [28, 160],
    [48, 88],
    [76, 165],
    [104, 88],
    [118, 185],
    [152, 260],
    [172, 276],
    [164, 224],
    [126, 178],
  ]);
  return makeSyntheticGlyph(id, ch, [stroke]);
}

function makeLeftDescenderLoopGlyph(id: string, ch: string): GlyphSample {
  // Lower descender loop protruding to the left edge below baseline + body
  const stroke = interpolateStroke([
    [52, 92],
    [36, 185],
    [10, 260],
    [4, 276],
    [22, 226],
    [68, 172],
    [104, 92],
    [136, 162],
  ]);
  return makeSyntheticGlyph(id, ch, [stroke]);
}

function makeCrampedEntryL(id: string): GlyphSample {
  // Synthetic 'л' with low left entry hook protruding toward the left edge
  const stroke = interpolateStroke([
    [6, 168],
    [22, 178],
    [52, 82],
    [92, 170],
    [132, 158],
  ]);
  return makeSyntheticGlyph(id, 'л', [stroke], { leftBearing: -0.14 });
}

function makeExitUGlyph(id: string): GlyphSample {
  // Synthetic 'у' with long descender loop sweeping right toward the following glyph
  const stroke = interpolateStroke([
    [24, 90],
    [50, 172],
    [88, 90],
    [102, 185],
    [146, 266],
    [170, 250],
    [136, 182],
    [166, 150],
  ]);
  return makeSyntheticGlyph(id, 'у', [stroke], { rightBearing: -0.14 });
}

function makeBank(glyphs: GlyphSample[], overrides: Partial<HandwritingBank['style']> = {}): HandwritingBank {
  const base = createDefaultHandwritingBank();
  return {
    ...base,
    id: 'synthetic-spacing-bank',
    name: 'Synthetic Spacing Bank',
    glyphs,
    style: {
      ...base.style,
      ...overrides,
    },
  };
}

function tokensFromGlyphs(glyphs: GlyphSample[]): MatchedToken[] {
  return glyphs.map((g, idx) => ({
    text: g.text,
    glyph: g,
    kind: g.kind,
    position: idx === 0 ? 'start' : idx === glyphs.length - 1 ? 'end' : 'mid',
  }));
}

test('two adjacent lower loops receive smallest sufficient spacing shift and reduce descender collision', () => {
  const g1 = makeRightDescenderLoopGlyph('loop-shcha', 'щ');
  const g2 = makeLeftDescenderLoopGlyph('loop-u', 'у');
  const bank = makeBank([g1, g2], { cursiveJoin: 0.88, letterSpacing: -0.08 });

  const res = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([g1, g2]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: bank.style.letterSpacing,
    lineStepMm: 5.0,
  });

  assert.ok(res.baseDescenderCollision > 0, 'Expected initial lower-loop collision');
  assert.ok(res.shiftsXHeight[1] > 0, 'Expected non-zero spacing adjustment for colliding loops');
  assert.ok(res.shiftsXHeight[1] <= 0.16, 'Shift must remain bounded');
  assert.ok(
    res.finalDescenderCollision < res.baseDescenderCollision,
    `Expected descender collision to decrease (${res.baseDescenderCollision} -> ${res.finalDescenderCollision})`
  );
  assert.deepEqual(res.adjustedPairIndices, [1]);
});

test('ordinary pair without conflict keeps exact zero shift (no global tracking)', () => {
  const g1 = makeNormalBodyGlyph('clean-a', 'а');
  const g2 = makeNormalBodyGlyph('clean-n', 'н');
  const bank = makeBank([g1, g2], { cursiveJoin: 0.88, letterSpacing: 0.0 });

  const res = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([g1, g2]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: 0.0,
    lineStepMm: 5.0,
  });

  assert.equal(res.baseCollisionScore, 0);
  assert.deepEqual(res.shiftsXHeight, [0, 0]);
  assert.equal(res.totalExtraXHeight, 0);
});

test('entry into "л" and exit from "у" resolve cramped/overlapping contours without touching A, PNG, zero cursiveJoin, digits, punctuation, or script boundaries', () => {
  const gI = makeNormalBodyGlyph('g-i', 'и');
  const gL = makeCrampedEntryL('g-l');
  const gU = makeExitUGlyph('g-u');
  const gK = makeLeftDescenderLoopGlyph('g-k', 'к');
  const gDigit = makeRightDescenderLoopGlyph('g-2', '2');
  const gComma = makeLeftDescenderLoopGlyph('g-comma', ',');
  const gLat = makeLeftDescenderLoopGlyph('g-lat', 'a');

  const bank = makeBank([gI, gL, gU, gK, gDigit, gComma, gLat], {
    cursiveJoin: 0.88,
    letterSpacing: -0.09,
  });

  // Entry into 'л'
  const entryL = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gI, gL]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.09,
    lineStepMm: 5.0,
  });
  assert.ok(entryL.finalCollisionScore <= entryL.baseCollisionScore);

  // Exit from 'у' into 'к'
  const exitU = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gU, gK]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.09,
    lineStepMm: 5.0,
  });
  assert.ok(exitU.baseDescenderCollision > 0);
  assert.ok(exitU.shiftsXHeight[1] > 0);
  assert.ok(exitU.finalDescenderCollision < exitU.baseDescenderCollision);

  // Mode A (engine off): MUST NOT change
  const modeA = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gU, gK]),
    bank,
    enableCodexEngine: false,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.09,
    lineStepMm: 5.0,
  });
  assert.deepEqual(modeA.shiftsXHeight, [0, 0]);

  // Zero cursiveJoin: MUST NOT change
  const zeroJoinBank = makeBank([gU, gK], { cursiveJoin: 0, letterSpacing: -0.09 });
  const zeroJoin = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gU, gK]),
    bank: zeroJoinBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.09,
    lineStepMm: 5.0,
  });
  assert.deepEqual(zeroJoin.shiftsXHeight, [0, 0]);

  // Digits, punctuation, and mixed scripts: MUST NOT change
  for (const pair of [
    [gDigit, gK],
    [gU, gComma],
    [gU, gLat],
  ]) {
    const guarded = optimizeWordTrajectorySpacing({
      tokens: tokensFromGlyphs(pair),
      bank,
      enableCodexEngine: true,
      xHeightMm: 3.15,
      widthScale: 1.0,
      letterSpacing: -0.09,
      lineStepMm: 5.0,
    });
    assert.deepEqual(guarded.shiftsXHeight, [0, 0]);
  }
});

test('existing ligature token is never split or internally shifted', () => {
  const lig = makeSyntheticGlyph(
    'lig-shchu',
    'щу',
    [
      interpolateStroke([
        [16, 160],
        [44, 88],
        [70, 185],
        [96, 265],
        [114, 180],
        [146, 92],
        [162, 170],
      ]),
    ],
    { kind: 'ligature' }
  );
  const gK = makeNormalBodyGlyph('g-k', 'к');
  const bank = makeBank([lig, gK], { cursiveJoin: 0.88, letterSpacing: 0 });
  const res = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([lig, gK]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  // Only 2 tokens exist ([lig, gK]), never 3; index 0 is immutable
  assert.equal(res.shiftsXHeight.length, 2);
  assert.equal(res.shiftsXHeight[0], 0);
});

test('narrow table cell budget and long word stay deterministic, bounded, and consistent across 5mm and 10mm line steps', () => {
  const glyphs = [
    makeRightDescenderLoopGlyph('s-shch', 'щ'),
    makeExitUGlyph('s-u'),
    makeLeftDescenderLoopGlyph('s-k', 'к'),
    makeNormalBodyGlyph('s-a', 'а'),
    makeRightDescenderLoopGlyph('s-yu', 'ю'),
    makeCrampedEntryL('s-l'),
    makeNormalBodyGlyph('s-b', 'б'),
    makeNormalBodyGlyph('s-v', 'в'),
    makeNormalBodyGlyph('s-y', 'ы'),
    makeNormalBodyGlyph('s-i', 'и'),
    makeNormalBodyGlyph('s-n', 'н'),
    makeNormalBodyGlyph('s-ya', 'я'),
    makeNormalBodyGlyph('s-h', 'х'),
    makeNormalBodyGlyph('s-o', 'о'),
    makeLeftDescenderLoopGlyph('s-d', 'д'),
    makeNormalBodyGlyph('s-t', 'т'),
    makeNormalBodyGlyph('s-soft', 'ь'),
  ];
  const bank = makeBank(glyphs, { cursiveJoin: 0.88, letterSpacing: -0.08 });

  // Narrow budget strictly caps totalExtraXHeight
  const tight = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([glyphs[0], glyphs[1], glyphs[2]]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.08,
    lineStepMm: 5.0,
    maxExtraXHeight: 0.05,
  });
  assert.ok(tight.totalExtraXHeight <= 0.050001);

  // Zero budget in ultra-narrow cell preserves safe zero extra width
  const zeroBudget = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([glyphs[0], glyphs[1]]),
    bank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.08,
    lineStepMm: 5.0,
    maxExtraXHeight: 0,
  });
  assert.equal(zeroBudget.totalExtraXHeight, 0);

  // Compare target showcase words before (0) vs after (optimized) at 5mm and 10mm
  const words = ['щука', 'юла', 'буквы', 'линия', 'выход', 'нить'];
  const glyphByChar = new Map(glyphs.map((g) => [g.text, g]));
  for (const stepMm of [5.0, 10.0]) {
    for (const w of words) {
      const toks = tokensFromGlyphs(Array.from(w, (ch) => glyphByChar.get(ch)!));
      const r1 = optimizeWordTrajectorySpacing({
        tokens: toks,
        bank,
        enableCodexEngine: true,
        xHeightMm: 3.15,
        widthScale: 1.0,
        letterSpacing: -0.08,
        lineStepMm: stepMm,
      });
      const r2 = optimizeWordTrajectorySpacing({
        tokens: toks,
        bank,
        enableCodexEngine: true,
        xHeightMm: 3.15,
        widthScale: 1.0,
        letterSpacing: -0.08,
        lineStepMm: stepMm,
      });
      // Deterministic and never worsens collision score
      assert.deepEqual(r1.shiftsXHeight, r2.shiftsXHeight);
      assert.ok(r1.finalCollisionScore <= r1.baseCollisionScore + 0.05);
    }
  }

  // Long word + narrow table cell in composeHandwrittenDocument stays within cell borders & repeatable for same seed
  const paper5 = getPaperPreset('a5-grid-real');
  const paper10 = { ...paper5, lineStepMm: 10.0 };
  const sampleDoc =
    'щука юла буквы линия выход нить щукавыходбуквы\n\n| Поле | Узкая | Слово |\n| --- | --- | --- |\n| 1 | щука | юла |\n';

  const docA = composeHandwrittenDocument(sampleDoc, bank, paper5, 2026, {
    enableCodexEngine: false,
  });
  const docB1 = composeHandwrittenDocument(sampleDoc, bank, paper5, 2026, {
    enableCodexEngine: true,
  });
  const docB2 = composeHandwrittenDocument(sampleDoc, bank, paper5, 2026, {
    enableCodexEngine: true,
  });
  const doc10 = composeHandwrittenDocument(sampleDoc, bank, paper10, 2026, {
    enableCodexEngine: true,
  });

  // Mode A never records trajectoryPairShifts
  for (const line of docA.pages[0].lines) {
    for (const word of line.words) {
      assert.equal(word.trajectoryPairShifts, undefined);
    }
  }
  // Mode B is repeatable for identical seed
  assert.deepEqual(
    docB1.pages[0].lines.map((l) => l.words.map((w) => ({ t: w.text, w: w.widthMm, s: w.trajectoryPairShifts }))),
    docB2.pages[0].lines.map((l) => l.words.map((w) => ({ t: w.text, w: w.widthMm, s: w.trajectoryPairShifts })))
  );
  // Colliding word "щука" got wider in B than A and coordinated with layout width
  const shchukaA = docA.pages[0].lines[0].words.find((w) => w.text === 'щука')!;
  const shchukaB = docB1.pages[0].lines[0].words.find((w) => w.text === 'щука')!;
  assert.ok(shchukaB.widthMm > shchukaA.widthMm);
  assert.ok(shchukaB.trajectoryPairShifts && shchukaB.trajectoryPairShifts.some((s) => s > 0));

  // Table cell contents fit safely inside their column width
  const table = docB1.pages[0].tables[0];
  assert.ok(table);
  for (const row of table.rows) {
    for (const cell of row.cells) {
      for (const cl of cell.lines) {
        for (const w of cl.words) {
          assert.ok(
            w.xMm + w.widthMm <= cell.xMm + cell.widthMm + 2.5,
            `Table word "${w.text}" overflowed narrow cell`
          );
        }
      }
    }
  }
  assert.ok(doc10.pages.length >= 1);
});

test('cache budget quantization never returns a shift exceeding tighter budgets across any call order (0.100, 0.096, 0)', () => {
  // Craft a colliding pair whose optimal shift is exactly 0.10 (0.05 still has residual collision, 0.10 clears it)
  const leftStroke = interpolateStroke([
    [28, 160],
    [48, 88],
    [104, 88],
    [122, 185],
    [156, 250],
    [172, 260],
    [140, 200],
  ]);
  const rightStroke = interpolateStroke([
    [100, 92],
    [76, 165],
    [52, 240],
    [12, 258],
    [32, 210],
    [128, 155],
  ]);
  const g1 = makeSyntheticGlyph('cache-left', 'щ', [leftStroke], { rightBearing: -0.02 });
  const g2 = makeSyntheticGlyph('cache-right', 'у', [rightStroke], { leftBearing: -0.02 });
  const bank = makeBank([g1, g2], { cursiveJoin: 0.85, letterSpacing: -0.04 });
  const tokens = tokensFromGlyphs([g1, g2]);

  const callWith = (budget: number) =>
    optimizeWordTrajectorySpacing({
      tokens,
      bank,
      enableCodexEngine: true,
      xHeightMm: 3.15,
      widthScale: 1.0,
      letterSpacing: -0.04,
      lineStepMm: 5.0,
      maxExtraXHeight: budget,
    });

  // Confirm unconstrained / 0.100 optimum uses 0.10
  const base100 = callWith(0.1);
  assert.equal(base100.totalExtraXHeight, 0.1, `Expected 0.10 optimum, got ${base100.totalExtraXHeight}`);

  // Run all critical permutations on the SAME bank instance to verify cache isolation
  const orders: Array<[number, number, number]> = [
    [0.1, 0.096, 0],
    [0, 0.096, 0.1],
    [0.096, 0.1, 0],
    [0.1, 0, 0.096],
  ];
  for (const order of orders) {
    for (const b of order) {
      const res = callWith(b);
      assert.ok(
        res.totalExtraXHeight <= b + 1e-9,
        `Order ${order.join('->')}: budget ${b} returned oversized shift ${res.totalExtraXHeight}`
      );
      if (b === 0) assert.equal(res.totalExtraXHeight, 0);
      if (b === 0.096) assert.ok(res.totalExtraXHeight <= 0.05 + 1e-9);
      if (b === 0.1) assert.equal(res.totalExtraXHeight, 0.1);
    }
  }
});

test('continuous segment check catches crossings between sparse vertices and evaluates tight pairs (щу, уд, зд, дд) and 8 words at 5mm and 10mm', () => {
  // 1. Direct segment crossing check
  const cross = segmentToSegmentClosest(
    { x: 0, y: 10 },
    { x: 20, y: 30 },
    { x: 0, y: 30 },
    { x: 20, y: 10 }
  );
  assert.ok(cross.dist < 1e-9, `Crossing segments must report 0 distance, got ${cross.dist}`);

  // 2. Sparse-vertex crossing loops (step ~3.5px <= 4px penMotion limit, long 120-pt stroke to defeat naive subsampling)
  const longLeftLoop: StrokePt[] = [];
  for (let i = 0; i <= 70; i++) {
    const t = i / 70;
    const x = Math.round(28 + t * 136);
    const y = Math.round(160 + Math.sin(t * Math.PI) * 110);
    longLeftLoop.push([x, y, 7, 230]);
  }
  const longRightLoop: StrokePt[] = [];
  for (let i = 0; i <= 70; i++) {
    const t = i / 70;
    const x = Math.round(12 + (1 - t) * 124);
    const y = Math.round(165 + Math.sin(t * Math.PI) * 112);
    longRightLoop.push([x, y, 7, 230]);
  }
  const sparseL = makeSyntheticGlyph('sparse-l', 'щ', [longLeftLoop], { rightBearing: -0.1 });
  const sparseR = makeSyntheticGlyph('sparse-r', 'у', [longRightLoop], { leftBearing: -0.1 });
  const sparseBank = makeBank([sparseL, sparseR], { cursiveJoin: 0.85, letterSpacing: -0.05 });
  const sparseRes = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([sparseL, sparseR]),
    bank: sparseBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.05,
    lineStepMm: 5.0,
  });
  assert.ok(sparseRes.baseDescenderCollision > 0, 'Must detect descender intersection on long contour');
  assert.ok(sparseRes.totalExtraXHeight > 0, 'Must shift colliding long contours');
  assert.ok(sparseRes.finalDescenderCollision < sparseRes.baseDescenderCollision);

  // 3. Synthetic alphabet covering щу, уд, зд, дд and 8 target words:
  // щука, здание, поддержка, выход, буквы, линия, юла, нить
  const makeLeftSweepDescender = (id: string, ch: string, reachX = 6, rightReachX = 166) => {
    const s = interpolateStroke([
      [112, 92],
      [88, 165],
      [rightReachX, 240],
      [80, 266],
      [reachX, 250],
      [40, 200],
      [132, 152],
    ]);
    return makeSyntheticGlyph(id, ch, [s], { leftBearing: -0.08, rightBearing: -0.06 });
  };
  const makeRightTailDescender = (id: string, ch: string) => {
    const s = interpolateStroke([
      [28, 156],
      [48, 88],
      [84, 165],
      [112, 88],
      [124, 185],
      [164, 248],
      [172, 260],
      [144, 212],
      [126, 172],
    ]);
    return makeSyntheticGlyph(id, ch, [s], { leftBearing: -0.04, rightBearing: -0.08 });
  };

  const glyphs: GlyphSample[] = [
    makeRightTailDescender('g-shch', 'щ'),
    makeLeftSweepDescender('g-u', 'у', 14, 168),
    makeRightTailDescender('g-z', 'з'),
    makeLeftSweepDescender('g-d', 'д', 10, 168),
    makeNormalBodyGlyph('g-k', 'к'),
    makeNormalBodyGlyph('g-a', 'а'),
    makeNormalBodyGlyph('g-n', 'н'),
    makeNormalBodyGlyph('g-i', 'и'),
    makeNormalBodyGlyph('g-e', 'е'),
    makeNormalBodyGlyph('g-p', 'п'),
    makeNormalBodyGlyph('g-o', 'о'),
    makeNormalBodyGlyph('g-r', 'р'),
    makeNormalBodyGlyph('g-zh', 'ж'),
    makeNormalBodyGlyph('g-v', 'в'),
    makeNormalBodyGlyph('g-y', 'ы'),
    makeNormalBodyGlyph('g-h', 'х'),
    makeNormalBodyGlyph('g-b', 'б'),
    makeNormalBodyGlyph('g-l', 'л'),
    makeNormalBodyGlyph('g-ya', 'я'),
    makeNormalBodyGlyph('g-yu', 'ю'),
    makeNormalBodyGlyph('g-t', 'т'),
    makeNormalBodyGlyph('g-soft', 'ь'),
  ];
  const bank = makeBank(glyphs, { cursiveJoin: 0.85, letterSpacing: -0.04 });
  const byChar = new Map(glyphs.map((g) => [g.text, g]));

  // Verify all 4 tight pairs have detectable initial loop collision and reduce after spacing
  for (const pair of ['щу', 'уд', 'зд', 'дд']) {
    const toks = tokensFromGlyphs(Array.from(pair, (c) => byChar.get(c)!));
    const res = optimizeWordTrajectorySpacing({
      tokens: toks,
      bank,
      enableCodexEngine: true,
      xHeightMm: 3.15,
      widthScale: 1.0,
      letterSpacing: -0.04,
      lineStepMm: 5.0,
    });
    assert.ok(res.baseLoopIntersections > 0, `Pair "${pair}" should exhibit initial loop overlap`);
    assert.ok(res.totalExtraXHeight > 0, `Pair "${pair}" should receive positive shift`);
    assert.ok(
      res.finalDescenderCollision < res.baseDescenderCollision,
      `Pair "${pair}" descender collision should decrease`
    );
  }

  // Verify all 8 target words at 5mm and 10mm
  const targetWords = ['щука', 'здание', 'поддержка', 'выход', 'буквы', 'линия', 'юла', 'нить'];
  for (const stepMm of [5.0, 10.0]) {
    let totalBefore = 0;
    let totalAfter = 0;
    for (const w of targetWords) {
      const toks = tokensFromGlyphs(Array.from(w, (c) => byChar.get(c)!));
      const res = optimizeWordTrajectorySpacing({
        tokens: toks,
        bank,
        enableCodexEngine: true,
        xHeightMm: 3.15,
        widthScale: 1.0,
        letterSpacing: -0.04,
        lineStepMm: stepMm,
      });
      totalBefore += res.baseLoopIntersections;
      totalAfter += res.finalLoopIntersections;
      if (res.baseLoopIntersections === 0 && res.baseCollisionScore <= 0.05) {
        assert.deepEqual(res.replacedTokenIndices, [], `Non-colliding "${w}" must keep original forms`);
      }
      assert.ok(res.finalDescenderCollision <= res.baseDescenderCollision + 0.05);
    }
    assert.ok(totalBefore > 0, `Expected synthetic loop collisions at ${stepMm}mm`);
    assert.ok(totalAfter < totalBefore, `Expected fewer loop intersections at ${stepMm}mm (${totalBefore} -> ${totalAfter})`);
  }
});

test('unlocked compatible alternative clears residual collision while checking both boundaries; locked variant and unresolvable cases preserve original strokes', () => {
  // Deeply colliding pair "уда": left 'у' has huge right loop, primary 'д' has huge left loop (even +0.16 shift still collides).
  const gU = makeSyntheticGlyph(
    'alt-u',
    'у',
    [
      interpolateStroke([
        [24, 155],
        [44, 88],
        [96, 88],
        [116, 185],
        [168, 250],
        [174, 270],
        [146, 210],
        [124, 165],
      ]),
    ],
    { rightBearing: -0.18 }
  );
  const gDWide = makeSyntheticGlyph(
    'd-wide',
    'д',
    [
      interpolateStroke([
        [112, 92],
        [88, 165],
        [100, 236],
        [4, 266],
        [12, 232],
        [52, 188],
        [126, 152],
      ]),
    ],
    { leftBearing: -0.18 }
  );
  // Alternative 1: avoids left 'у' BUT crashes into right 'а' (must be rejected when checking both boundaries!)
  const gDRightCrash = makeSyntheticGlyph(
    'd-alt-bad-right',
    'д',
    [
      interpolateStroke([
        [96, 92],
        [84, 165],
        [116, 230],
        [172, 260],
        [174, 224],
        [136, 175],
      ]),
    ],
    { leftBearing: -0.02, rightBearing: -0.18 }
  );
  // Alternative 2: clean compact lower loop on 'д' — clears BOTH left ('у') and right ('а') boundaries!
  const gDCompact = makeSyntheticGlyph(
    'd-alt-clean',
    'д',
    [
      interpolateStroke([
        [76, 92],
        [68, 165],
        [82, 226],
        [66, 254],
        [54, 222],
        [92, 170],
        [128, 152],
      ]),
    ],
    { leftBearing: -0.02, rightBearing: -0.02 }
  );
  // Right neighbor 'а' with a lower left-side secondary tail to catch gDRightCrash on the right boundary
  const gARightNeighbor = makeSyntheticGlyph(
    'alt-a-right',
    'а',
    [
      interpolateStroke([
        [44, 156],
        [64, 92],
        [104, 92],
        [124, 160],
        [140, 152],
      ]),
      interpolateStroke([
        [16, 240],
        [36, 256],
        [48, 230],
      ]),
    ],
    { leftBearing: -0.14 }
  );

  // Uppercase 'Д' must NEVER be chosen as alternative for lowercase 'д'
  const gDUpper = makeSyntheticGlyph('D-upper', 'Д', gDCompact.penPaths!);

  const bankWithAlts = makeBank(
    [gU, gDWide, gDRightCrash, gDCompact, gARightNeighbor, gDUpper],
    { cursiveJoin: 0.85, letterSpacing: -0.04 }
  );
  const tokens = tokensFromGlyphs([gU, gDWide, gARightNeighbor]);

  // A. Unlocked: chooses d-alt-clean (NOT d-alt-bad-right, NOT D-upper), clears collision completely
  const unlocked = optimizeWordTrajectorySpacing({
    tokens,
    bank: bankWithAlts,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
  });
  assert.ok(unlocked.baseLoopIntersections > 0);
  assert.equal(unlocked.resolvedGlyphs[1].id, 'd-alt-clean');
  assert.deepEqual(unlocked.replacedTokenIndices, [1]);
  assert.equal(unlocked.finalLoopIntersections, 0);
  assert.equal(unlocked.unresolvedConflict, false);

  // B. User-locked variant via lockedChars: MUST NOT swap d-wide, marks unresolvedConflict=true
  const lockedBySet = optimizeWordTrajectorySpacing({
    tokens,
    bank: bankWithAlts,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
    lockedChars: new Set(['д']),
  });
  assert.equal(lockedBySet.resolvedGlyphs[1].id, 'd-wide');
  assert.deepEqual(lockedBySet.replacedTokenIndices, []);
  assert.equal(lockedBySet.unresolvedConflict, true);
  assert.ok(lockedBySet.finalLoopIntersections > 0);

  // C. User-locked via applyChoices: bank only contains d-wide, same protection
  const lockedBank = applyChoices(bankWithAlts, { д: 'd-wide' });
  const lockedByChoices = optimizeWordTrajectorySpacing({
    tokens,
    bank: lockedBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
  });
  assert.equal(lockedByChoices.resolvedGlyphs[1].id, 'd-wide');
  assert.equal(lockedByChoices.unresolvedConflict, true);

  // D. Unresolvable case (bank has NO safe alternative & zero budget): strokes untouched, unresolvedConflict=true
  const noAltBank = makeBank([gU, gDWide], { cursiveJoin: 0.85, letterSpacing: -0.04 });
  const origSnapshot = JSON.stringify(gDWide.penPaths);
  const unresolvable = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gU, gDWide]),
    bank: noAltBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
    maxExtraXHeight: 0,
  });
  assert.equal(unresolvable.totalExtraXHeight, 0);
  assert.deepEqual(unresolvable.shiftsXHeight, [0, 0]);
  assert.equal(unresolvable.unresolvedConflict, true);
  assert.ok(unresolvable.finalLoopIntersections > 0);
  assert.equal(JSON.stringify(gDWide.penPaths), origSnapshot, 'Original glyph strokes must never be mutated');
});

test('layout persists zero-array trajectoryPairShifts, respects physical right edge (slant, scale, overhang), and runs fast on long text', () => {
  const g1 = makeRightDescenderLoopGlyph('rt-shch', 'щ');
  const g2 = makeLeftDescenderLoopGlyph('rt-u', 'у');
  const g3 = makeNormalBodyGlyph('rt-k', 'к');
  const g4 = makeNormalBodyGlyph('rt-a', 'а');
  const bank = makeBank([g1, g2, g3, g4], {
    cursiveJoin: 0.85,
    letterSpacing: -0.04,
    wordTiltJitterDeg: 1.8,
  });

  // Non-colliding word ("кака") and colliding word ("щука") in tight A5 notebook + duplex mirrored pages + table
  const basePaper = getPaperPreset('a5-grid-real');
  const longParagraph = Array.from({ length: 160 }, (_, i) => (i % 2 === 0 ? 'щука' : 'кака')).join(' ');
  const docText = `${longParagraph}\n\n| Поле | Узкая |\n| --- | --- |\n| кака | щука |\n\n${longParagraph}`;

  const t0 = performance.now();
  const doc1 = composeHandwrittenDocument(docText, bank, basePaper, 2026, {
    enableCodexEngine: true,
  });
  const t1 = performance.now();
  const doc2 = composeHandwrittenDocument(docText, bank, basePaper, 2026, {
    enableCodexEngine: true,
  });

  assert.ok(doc1.pages.length >= 2, 'Long text should span front & back duplex pages');
  assert.ok(t1 - t0 < 2500, `Long text layout took too long: ${(t1 - t0).toFixed(1)}ms`);

  let checkedWords = 0;
  let zeroPlanCount = 0;
  for (const page of doc1.pages) {
    for (const line of page.lines) {
      assert.ok(typeof line.maxRightMm === 'number' && line.maxRightMm > line.leftXMm);
      for (const word of line.words) {
        if (word.tokens.length >= 2 && word.tokens.every((t) => Boolean(t.glyph))) {
          checkedWords++;
          // Finalized trajectoryPairShifts MUST ALWAYS be present (even when all zeros!)
          assert.ok(
            Array.isArray(word.trajectoryPairShifts) &&
              word.trajectoryPairShifts.length === word.tokens.length,
            `Word "${word.text}" must persist finalized trajectoryPairShifts`
          );
          if (word.trajectoryPairShifts.every((s) => s === 0)) {
            zeroPlanCount++;
          }
          // Check physical right edge including overhangs, scale, and tilt
          const placed = word.tokens.map((t, idx) => {
            const g = t.glyph!;
            const shiftU = word.trajectoryPairShifts![idx] * 40 * line.dynamics.effectiveWidthScale;
            return { g, shiftU };
          });
          let cursorU = 0;
          const placedGlyphs = placed.map(({ g, shiftU }, idx) => {
            if (idx > 0) cursorU += shiftU;
            const lbU = (g.leftBearing ?? 0) * 40 * line.dynamics.effectiveWidthScale;
            const rbU = (g.rightBearing ?? 0) * 40 * line.dynamics.effectiveWidthScale;
            const pg = place(
              g,
              cursorU + lbU,
              0,
              line.dynamics.effectiveWidthScale,
              1,
              0,
              1,
              68.8,
              34
            );
            cursorU += Math.max(
              8,
              g.width * line.dynamics.effectiveWidthScale +
                lbU +
                rbU +
                (idx < placed.length - 1 ? bank.style.letterSpacing * 40 * 0.58 : 0)
            );
            return pg;
          });
          const rightExtentMm = computePlacedWordRightExtentMm(
            placedGlyphs,
            cursorU,
            bank.style.xHeightMm,
            Math.abs(word.dynamics.tiltDeg) + 0.5
          );
          // Physical right edge of any shifted word stays within line's maxRightMm (+ small natural glyph overshoot if unshifted)
          if (word.trajectoryPairShifts.some((s) => s > 0)) {
            assert.ok(
              word.xMm + rightExtentMm <= (line.maxRightMm ?? page.widthMm) + 1.5,
              `Shifted word "${word.text}" exceeded physical right edge`
            );
          }
        }
      }
    }
  }
  assert.ok(checkedWords >= 80);
  assert.ok(zeroPlanCount > 0, 'Non-colliding words must persist explicit all-zero trajectoryPairShifts');

  // Repeat composition produces byte-identical layout plans
  assert.deepEqual(
    doc1.pages.map((p) => p.lines.map((l) => l.words.map((w) => w.trajectoryPairShifts))),
    doc2.pages.map((p) => p.lines.map((l) => l.words.map((w) => w.trajectoryPairShifts)))
  );
});

test('Review #04 control example (5.15mm vs 5.05mm), single glyph, cache tightening on zero shift, overhang vs advance, narrower alternative, and cursiveJoin=0', () => {
  // Exact Review #04 control example:
  // two 40px glyphs, refXHeightPx=40, xHeightMm=2.5, widthScale=1, zero bearings/kerning,
  // last stroke x=38px + radius=2px => 40px, wordScale=1.03 => 80 * (2.5*1.03/40) = 5.15 mm!
  const exact40Stroke = interpolateStroke(
    [
      [16, 140],
      [80, 128],
      [112, 152],
      [152, 140], // 152/4 = 38px, radius 8/4 = 2px => right ink edge = 40px exact
    ],
    8,
    230
  );
  const gA = makeSyntheticGlyph('ctrl-a', 'а', [exact40Stroke], {
    width: 40,
    height: 56,
    baselineRatio: 0.75,
    leftBearing: 0,
    rightBearing: 0,
  });
  const gB = makeSyntheticGlyph('ctrl-b', 'б', [exact40Stroke], {
    width: 40,
    height: 56,
    baselineRatio: 0.75,
    leftBearing: 0,
    rightBearing: 0,
  });

  const bankCtrl = makeBank([gA, gB], {
    cursiveJoin: 0.85,
    letterSpacing: 0,
    xHeightMm: 2.5,
  });
  const exactTokenPlans = [
    { scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 1 },
    { scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 1 },
  ];

  // 1. Cache tightening order: 5.20mm (fits, zero shift) THEN 5.05mm (MUST NOT fit!)
  const fits520 = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gA, gB]),
    bank: bankCtrl,
    enableCodexEngine: true,
    xHeightMm: 2.5,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.03,
    exactTiltDeg: 0,
    tokenPlans: exactTokenPlans,
    maxRightExtentMm: 5.2,
  });
  assert.ok(Math.abs(fits520.cursorAdvanceMm - 5.15) < 1e-6, `Expected 5.15mm advance, got ${fits520.cursorAdvanceMm}`);
  assert.ok(Math.abs(fits520.renderedRightExtentMm - 5.15) < 1e-6, `Expected 5.15mm ink right, got ${fits520.renderedRightExtentMm}`);
  assert.equal(fits520.fitsRightBound, true);
  assert.equal(fits520.totalExtraXHeight, 0);

  const fails505 = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gA, gB]),
    bank: bankCtrl,
    enableCodexEngine: true,
    xHeightMm: 2.5,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.03,
    exactTiltDeg: 0,
    tokenPlans: exactTokenPlans,
    maxRightExtentMm: 5.05,
  });
  assert.ok(Math.abs(fails505.cursorAdvanceMm - 5.15) < 1e-6);
  assert.ok(Math.abs(fails505.renderedRightExtentMm - 5.15) < 1e-6);
  assert.equal(fails505.fitsRightBound, false, '5.15mm word MUST NOT fit in 5.05mm even after 5.20mm cache hit');

  // 2. Zero cursiveJoin: keeps zero shifts AND still reports exact 5.15mm overflow vs 5.05mm
  const bankNoJoin = makeBank([gA, gB], { cursiveJoin: 0, letterSpacing: 0, xHeightMm: 2.5 });
  const noJoin505 = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gA, gB]),
    bank: bankNoJoin,
    enableCodexEngine: true,
    xHeightMm: 2.5,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.03,
    exactTiltDeg: 0,
    tokenPlans: exactTokenPlans,
    maxRightExtentMm: 5.05,
  });
  assert.deepEqual(noJoin505.shiftsXHeight, [0, 0]);
  assert.ok(Math.abs(noJoin505.renderedRightExtentMm - 5.15) < 1e-6);
  assert.equal(noJoin505.fitsRightBound, false);

  // 3. Valid narrower compatible alternative allows the word to fit cleanly inside 5.05mm without clipping
  const narrowStroke = interpolateStroke(
    [
      [12, 140],
      [68, 128],
      [100, 152],
      [128, 140], // 32px + 2px radius = 34px
    ],
    8,
    230
  );
  const gBNarrow = makeSyntheticGlyph('ctrl-b-narrow', 'б', [narrowStroke], {
    width: 34,
    height: 56,
    baselineRatio: 0.75,
    leftBearing: 0,
    rightBearing: 0,
  });
  const bankWithNarrow = makeBank([gA, gB, gBNarrow], {
    cursiveJoin: 0.85,
    letterSpacing: 0,
    xHeightMm: 2.5,
  });
  const fittedNarrow = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gA, gB]),
    bank: bankWithNarrow,
    enableCodexEngine: true,
    xHeightMm: 2.5,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.03,
    exactTiltDeg: 0,
    tokenPlans: exactTokenPlans,
    maxRightExtentMm: 5.05,
  });
  assert.equal(fittedNarrow.fitsRightBound, true);
  assert.equal(fittedNarrow.resolvedGlyphs[1].id, 'ctrl-b-narrow');
  assert.ok(fittedNarrow.renderedRightExtentMm <= 5.05 + 1e-6);

  // 4. Single glyph (n === 1) with right overhang beyond cursor advance (via negative rightBearing):
  // distinguishes cursorAdvanceMm (2.5mm) vs renderedRightExtentMm (~3.1875mm)!
  const overhangStroke = interpolateStroke(
    [
      [16, 140],
      [110, 128],
      [160, 152],
      [196, 140], // 49px + 2px radius = 51px (> 40px advance!)
    ],
    8,
    230
  );
  const gSingleOverhang = makeSyntheticGlyph('single-overhang', 'а', [overhangStroke], {
    width: 52, // 4*52 = 208 > 196 => supported() is true
    height: 56,
    baselineRatio: 0.75,
    leftBearing: 0,
    rightBearing: -0.3, // 52 - 0.3*40 = 40px exact advance (2.5mm)
  });
  const bankSingle = makeBank([gSingleOverhang], { cursiveJoin: 0.85, letterSpacing: 0, xHeightMm: 2.5 });
  const singleRes = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([gSingleOverhang]),
    bank: bankSingle,
    enableCodexEngine: true,
    xHeightMm: 2.5,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.0,
    exactTiltDeg: 0,
    tokenPlans: [{ scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 1 }],
    maxRightExtentMm: 2.8, // advance is 2.5mm (< 2.8), but ink right edge is 3.25mm (> 2.8!)
  });
  assert.ok(Math.abs(singleRes.cursorAdvanceMm - 2.5) < 1e-6);
  assert.ok(singleRes.renderedRightExtentMm > singleRes.cursorAdvanceMm + 0.5);
  assert.equal(singleRes.fitsRightBound, false, 'Single overhanging glyph must fail right bound when ink > 2.8mm');
});

test('multi-conflict sequential resolution resolves two distant conflicts, rejects skip-neighbor collisions, breaks ties cleanly, and validates getLockedChars on stale IDs', () => {
  // Build two independent deeply colliding pairs inside one 6-letter word: "удтощу"
  // Pair (0,1) = 'у'+'д', Pair (2,3) = clean 'т'+'о', Pair (4,5) = 'щ'+'у'
  const gUDeepRight = makeSyntheticGlyph(
    'mc-u-wide',
    'у',
    [
      interpolateStroke([
        [24, 155],
        [44, 88],
        [96, 88],
        [116, 185],
        [168, 250],
        [174, 270],
        [146, 210],
        [124, 165],
      ]),
    ],
    { rightBearing: -0.18 }
  );
  const gDDeepLeft = makeSyntheticGlyph(
    'mc-d-wide',
    'д',
    [
      interpolateStroke([
        [112, 92],
        [88, 165],
        [100, 236],
        [4, 266],
        [12, 232],
        [52, 188],
        [126, 152],
      ]),
    ],
    { leftBearing: -0.18 }
  );
  const gDClean = makeSyntheticGlyph(
    'mc-d-clean',
    'д',
    [
      interpolateStroke([
        [76, 92],
        [68, 165],
        [82, 226],
        [66, 254],
        [54, 222],
        [92, 170],
        [128, 152],
      ]),
    ],
    { leftBearing: -0.02, rightBearing: -0.02 }
  );
  const gT = makeNormalBodyGlyph('mc-t', 'т');
  const gO = makeNormalBodyGlyph('mc-o', 'о');
  const gShchWide = makeSyntheticGlyph(
    'mc-shch-wide',
    'щ',
    [
      interpolateStroke([
        [24, 155],
        [44, 88],
        [96, 88],
        [116, 185],
        [168, 252],
        [174, 272],
        [146, 210],
        [124, 165],
      ]),
    ],
    { rightBearing: -0.18 }
  );
  const gShchClean = makeSyntheticGlyph(
    'mc-shch-clean',
    'щ',
    [
      interpolateStroke([
        [28, 155],
        [48, 88],
        [88, 88],
        [100, 185],
        [106, 238],
        [92, 246],
        [88, 190],
        [124, 158],
      ]),
    ],
    { leftBearing: -0.02, rightBearing: -0.02 }
  );
  const gU2Left = makeSyntheticGlyph(
    'mc-z-left',
    'з',
    [
      interpolateStroke([
        [112, 92],
        [88, 165],
        [100, 236],
        [4, 266],
        [12, 232],
        [52, 188],
        [126, 152],
      ]),
    ],
    { leftBearing: -0.18 }
  );

  // Tie duplicate of gT (identical strokes): must never swap on a tie!
  const gTDup = makeNormalBodyGlyph('mc-t-dup', 'т');

  const multiBank = makeBank(
    [gUDeepRight, gDDeepLeft, gDClean, gT, gTDup, gO, gShchWide, gShchClean, gU2Left],
    { cursiveJoin: 0.85, letterSpacing: -0.04 }
  );
  const wordTokens = tokensFromGlyphs([gUDeepRight, gDDeepLeft, gT, gO, gShchWide, gU2Left]);

  // 1. Both distant conflicts resolved in sequential combination (0 -> 2 replacements, 2+ -> 0 intersections)
  const r1 = optimizeWordTrajectorySpacing({
    tokens: wordTokens,
    bank: multiBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
  });
  const r2 = optimizeWordTrajectorySpacing({
    tokens: wordTokens,
    bank: multiBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
  });
  assert.ok(r1.baseLoopIntersections >= 2, `Expected >=2 distant conflicts, got ${r1.baseLoopIntersections}`);
  assert.equal(r1.finalLoopIntersections, 0, 'Sequential resolution must clear BOTH distant conflicts');
  assert.equal(r1.unresolvedConflict, false);
  assert.deepEqual(r1.replacedTokenIndices, [1, 4]);
  assert.equal(r1.resolvedGlyphs[1].id, 'mc-d-clean');
  assert.equal(r1.resolvedGlyphs[4].id, 'mc-shch-clean');
  assert.equal(r1.resolvedGlyphs[2].id, 'mc-t', 'Tie-breaker must preserve original clean glyph');
  assert.deepEqual(r1.resolvedGlyphs.map((g) => g.id), r2.resolvedGlyphs.map((g) => g.id));

  // 2. Skip-neighbor (i-2, i) non-regression check:
  // Word [g0='у', g1='и'(narrow), g2='д']: (0,1) has a small collision; alternative for 'у' clears (0,1)
  // ONLY by extending a deep lower loop across narrow 'и' into 'д' (skip pair 0-2). Must be REJECTED!
  const g0Base = makeSyntheticGlyph(
    'sk-u-base',
    'у',
    [
      interpolateStroke([
        [24, 150],
        [60, 100],
        [120, 165],
        [148, 165],
      ]),
    ],
    { width: 40, rightBearing: -0.05 }
  );
  const g0SkipCrash = makeSyntheticGlyph(
    'sk-u-skip-crash',
    'у',
    [
      interpolateStroke([
        [24, 150],
        [60, 100],
        [96, 175],
        [110, 250],
        [260, 256], // sweeps right past narrow g1 straight into g2's lower loop!
        [120, 240],
      ]),
    ],
    { width: 70, rightBearing: -0.8 } // advance = 70 - 32 = 38px, 4*70 = 280 > 260 => supported() is true!
  );
  const g1Narrow = makeSyntheticGlyph(
    'sk-i-narrow',
    'и',
    [
      interpolateStroke([
        [14, 162],
        [24, 96],
        [32, 162],
        [46, 96],
        [56, 162],
        [70, 150],
      ]),
    ],
    { width: 22, leftBearing: -0.04, rightBearing: -0.04 }
  );
  const g2Loop = makeSyntheticGlyph(
    'sk-d-far',
    'д',
    [
      interpolateStroke([
        [60, 100],
        [52, 170],
        [44, 245],
        [28, 260],
        [72, 250],
        [104, 160],
      ]),
    ],
    { width: 40, leftBearing: 0, rightBearing: 0 }
  );
  const skipBank = makeBank([g0Base, g0SkipCrash, g1Narrow, g2Loop], {
    cursiveJoin: 0.85,
    letterSpacing: 0,
  });
  const skipRes = optimizeWordTrajectorySpacing({
    tokens: tokensFromGlyphs([g0Base, g1Narrow, g2Loop]),
    bank: skipBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    maxExtraXHeight: 0,
  });
  assert.notEqual(
    skipRes.resolvedGlyphs[0].id,
    'sk-u-skip-crash',
    'Candidate creating a new skip-neighbor (0,2) collision must be rejected'
  );

  // 3. Shared getLockedChars validates (char, id) against current bank:
  // Stale ID after re-import with same bank.id MUST NOT lock 'д', while valid ID MUST lock 'д'!
  const staleLocked = getLockedChars(multiBank, { д: 'old-deleted-glyph-id' });
  assert.equal(staleLocked.size, 0, 'Stale choice ID after re-import must not lock character');
  const staleRes = optimizeWordTrajectorySpacing({
    tokens: wordTokens,
    bank: multiBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
    lockedChars: staleLocked,
  });
  assert.equal(staleRes.resolvedGlyphs[1].id, 'mc-d-clean');

  const validLocked = getLockedChars(multiBank, { д: 'mc-d-wide' });
  assert.deepEqual(Array.from(validLocked), ['д']);
  const validLockedRes = optimizeWordTrajectorySpacing({
    tokens: wordTokens,
    bank: multiBank,
    enableCodexEngine: true,
    xHeightMm: 3.15,
    widthScale: 1.0,
    letterSpacing: -0.04,
    lineStepMm: 5.0,
    lockedChars: validLocked,
  });
  assert.equal(validLockedRes.resolvedGlyphs[1].id, 'mc-d-wide', 'Valid locked variant must stay intact');
  assert.equal(validLockedRes.resolvedGlyphs[4].id, 'mc-shch-clean', 'Unlocked second conflict still resolves');
  assert.equal(validLockedRes.unresolvedConflict, true, 'Locked unresolvable conflict must be reported honestly');
});


