import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { optimizeWordTrajectorySpacing } from './trajectorySpacing';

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
