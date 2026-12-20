import test from 'node:test';
import assert from 'node:assert/strict';
import type { GlyphPosition, GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { getPaperPreset } from '../layout-engine/paperPresets';
import {
  composeHandwrittenDocument,
  computeIndependentPageBoundsMm,
  type ComposedDocument,
  type FallbackTextWidthMeasurer,
} from '../layout-engine/pageComposer';
import { plan } from './penMotion.js';
import { renderComposedPageToCanvas, type WordRenderExecutionEvent } from './sheetRenderer';
import {
  buildParsedDocumentFromHandwrittenPages,
  prepareGuardedHandwrittenOutput,
} from './handwritingPdfExporter';
import { optimizeWordTrajectorySpacing } from './trajectorySpacing';

type RawPt = [number, number, number, number];

function interpolateStroke(
  anchors: Array<[number, number]>,
  stepPx = 2.0,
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
      const x = Math.round((x0 + (x1 - x0) * t) * 4);
      const y = Math.round((y0 + (y1 - y0) * t) * 4);
      out.push([x, y, radius, alpha]);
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
    createdAt: 1700000000000,
    penPaths: strokes,
  };
}

function makeBank(
  glyphs: GlyphSample[],
  opts?: { cursiveJoin?: number; useTrajectories?: boolean }
): HandwritingBank {
  return {
    id: 'task08-synth-bank',
    name: 'Task08 Synthetic Bank',
    updatedAt: 1700000000000,
    glyphs,
    useTrajectories: opts?.useTrajectories ?? true,
    sourceSampleNames: [],
    verificationHistory: [],
    style: {
      slantDeg: 0,
      xHeightMm: 4.0,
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
  position: GlyphPosition,
  kind: MatchedToken['kind'] = 'char'
): MatchedToken {
  return { text, kind, glyph, position };
}

function createHeadlessMockCanvas(): HTMLCanvasElement {
  const ctx: Record<string, unknown> = {
    save: () => {},
    restore: () => {},
    scale: () => {},
    translate: () => {},
    rotate: () => {},
    transform: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    quadraticCurveTo: () => {},
    bezierCurveTo: () => {},
    arc: () => {},
    rect: () => {},
    clip: () => {},
    stroke: () => {},
    fill: () => {},
    fillRect: () => {},
    clearRect: () => {},
    strokeRect: () => {},
    setLineDash: () => {},
    fillText: () => {},
    strokeText: () => {},
    measureText: (txt: string) => ({ width: txt.length * 10 }),
    drawImage: () => {},
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
    }),
    putImageData: () => {},
    lineCap: 'round',
    lineJoin: 'round',
    lineWidth: 1,
    strokeStyle: '#000',
    fillStyle: '#000',
    font: '16px sans-serif',
    globalAlpha: 1,
  };
  return {
    width: 100,
    height: 100,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
}

async function withMockDocument<T>(fn: () => Promise<T>): Promise<T> {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: () => createHeadlessMockCanvas(),
  };
  try {
    return await fn();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  }
}

// ============================================================================
// §1.1 — Unified pre-save boundary guard (PDF export + Duplex handoff)
// ============================================================================

test('Task #08 §1.1: blocks Page 2 render-time overflow even when Page 1 is clean and composed.diagnostics is empty, plus exact 134.218 vs 133.000 mm case', async () => {
  await withMockDocument(async () => {
    const gA = makeTrajGlyph(
      'a-clean',
      'а',
      36,
      110,
      80 / 110,
      [
        interpolateStroke([
          [6, 74],
          [10, 48],
          [24, 48],
          [26, 74],
          [32, 74],
        ]),
      ],
      { leftBearing: 0, rightBearing: 0 }
    );
    const bank = makeBank([gA], { cursiveJoin: 0.85 });
    const paper = getPaperPreset('a5-grid-printbg');
    const twoPageText = 'а\n---page---\nа';
    const baseDoc = composeHandwrittenDocument(twoPageText, bank, paper, 42, {
      enableCodexEngine: true,
    });
    assert.equal(baseDoc.pages.length, 2, 'must have 2 pages (Page 1 clean, Page 2 will overflow)');

    // Inject render-time overflow ONLY on Page 2 (exact Review #07 P1 delta: +1.218 mm beyond hardRightMm,
    // equivalent to 134.218 mm vs 133.000 mm) while deliberately keeping composed.diagnostics = []!
    const makePage2OverflowDoc = (): ComposedDocument => {
      const cloned = composeHandwrittenDocument(twoPageText, bank, paper, 42, {
        enableCodexEngine: true,
      });
      assert.equal(
        cloned.diagnostics.length,
        0,
        'composed.diagnostics must be empty to prove render-time guard'
      );
      const p2 = cloned.pages[1];
      const p2Bounds = computeIndependentPageBoundsMm(paper, p2.pageNumber);
      const p2Word = p2.lines[0].words[0];
      // Stroke ends at x=32px + radius=1.5px = 33.5px => 3.35 mm from word origin at 4mm xHeight
      const strokeRightMm = 3.35;
      p2Word.xMm = Number((p2Bounds.hardRightMm + 1.218 - strokeRightMm).toFixed(4));
      return cloned;
    };

    let fontWaits = 0;
    let attempts = 0;
    const blockedOutcome = await prepareGuardedHandwrittenOutput({
      text: twoPageText,
      bank,
      paper,
      seed: 42,
      enableCodexEngine: true,
      pxPerMm: 3,
      createCanvas: createHeadlessMockCanvas,
      waitForFontsReady: async () => {
        fontWaits++;
      },
      composeDocument: () => {
        attempts++;
        return makePage2OverflowDoc();
      },
    });

    assert.equal(
      blockedOutcome.status,
      'blocked',
      'must block before save/share/duplex when Page 2 overflows at render time'
    );
    assert.equal(fontWaits, 1, 'must wait for fonts once before blocking');
    assert.equal(attempts, 2, 'must attempt clean re-layout once after fonts ready');
    assert.equal(blockedOutcome.retriedWithFonts, true);
    assert.deepEqual(
      blockedOutcome.guard.pages,
      [2],
      'deduplicated affected pages must list ONLY page 2'
    );
    assert.equal(blockedOutcome.guard.hasRenderConfirmedOverflow, true);
    assert.equal(blockedOutcome.guard.hasExactContourOverflow, true);
    assert.equal(blockedOutcome.guard.hasFallbackEstimatedOverflow, false);
    assert.ok(
      Math.abs(blockedOutcome.guard.maxOverflowMm - 1.218) < 0.08,
      `expected ~1.218 mm overflow, got ${blockedOutcome.guard.maxOverflowMm} mm`
    );
    // Verify NO word text is ever retained in audit or guard payloads
    const serialized = JSON.stringify({ audit: blockedOutcome.audit, guard: blockedOutcome.guard });
    assert.equal(serialized.includes('"wordText"'), false, 'audit/guard must stay purely numeric');
    assert.equal(serialized.includes('"а"'), false, 'audit/guard must never retain word strings');

    // Explicit user confirmation (allowOverflow: true) proceeds cleanly and packs valid %PDF- bytes + Duplex doc
    const forcedOutcome = await prepareGuardedHandwrittenOutput({
      text: twoPageText,
      bank,
      paper,
      seed: 42,
      enableCodexEngine: true,
      allowOverflow: true,
      pxPerMm: 3,
      createCanvas: createHeadlessMockCanvas,
      composeDocument: () => makePage2OverflowDoc(),
    });
    assert.equal(forcedOutcome.status, 'ready');
    assert.ok(forcedOutcome.bytes.byteLength > 200, 'forced export must pack valid PDF bytes');
    assert.equal(new TextDecoder().decode(forcedOutcome.bytes.slice(0, 5)), '%PDF-');

    const duplexDoc = await buildParsedDocumentFromHandwrittenPages(
      'Тест дуплекса',
      forcedOutcome.composed.pages,
      bank,
      paper,
      42,
      true,
      forcedOutcome.bytes,
      createHeadlessMockCanvas
    );
    assert.equal(duplexDoc.pages.length, 2);
    assert.equal(duplexDoc.fileSizeBytes, forcedOutcome.bytes.byteLength);
  });
});

test('Task #08 §1.1: font-ready retry resolves fallback overflow cleanly; clean document saves with zero warnings', async () => {
  await withMockDocument(async () => {
    const gA = makeTrajGlyph('a-clean', 'а', 36, 110, 80 / 110, [
      interpolateStroke([
        [6, 74],
        [10, 48],
        [24, 48],
        [28, 74],
      ]),
    ]);
    const bank = makeBank([gA], { cursiveJoin: 0.85 });
    const paper = getPaperPreset('a5-grid-printbg');

    // 1) Clean document saves on first pass with zero warnings and no font retry
    let cleanFontWaits = 0;
    const cleanRes = await prepareGuardedHandwrittenOutput({
      text: 'а а а',
      bank,
      paper,
      seed: 11,
      enableCodexEngine: true,
      pxPerMm: 3,
      createCanvas: createHeadlessMockCanvas,
      waitForFontsReady: async () => {
        cleanFontWaits++;
      },
    });
    assert.equal(cleanRes.status, 'ready');
    assert.equal(cleanRes.retriedWithFonts, false);
    assert.equal(cleanFontWaits, 0);
    assert.equal(cleanRes.guard.hasBlockingOverflow, false);
    assert.deepEqual(cleanRes.guard.pages, []);
    assert.equal(new TextDecoder().decode(cleanRes.bytes.slice(0, 5)), '%PDF-');

    // 2) Fallback font overflow on attempt 0 resolved after waitForFontsReady on attempt 1
    let retryFontWaits = 0;
    const fallbackOnlyText = 'жжжжжжжжжжжжжжжжжжжж';
    const narrowWrongMeasurer: FallbackTextWidthMeasurer = (p) => p.text.length * 1.0;
    const wideRealMeasurer: FallbackTextWidthMeasurer = (p) => p.text.length * 5.0;

    const retryRes = await prepareGuardedHandwrittenOutput({
      text: fallbackOnlyText,
      bank,
      paper,
      seed: 11,
      enableCodexEngine: true,
      pxPerMm: 3,
      createCanvas: createHeadlessMockCanvas,
      measureFallbackTextWidthMm: narrowWrongMeasurer,
      createFallbackMeasurer: () => wideRealMeasurer,
      waitForFontsReady: async () => {
        retryFontWaits++;
      },
      composeDocument: (attempt, measurer) => {
        const doc = composeHandwrittenDocument(fallbackOnlyText, bank, paper, 11, {
          enableCodexEngine: true,
          measureFallbackTextWidthMm: measurer,
        });
        if (attempt === 0) {
          const bounds = computeIndependentPageBoundsMm(paper, 1);
          const w = doc.pages[0].lines[0].words[0];
          w.xMm = bounds.hardRightMm - 2;
        }
        return doc;
      },
    });
    assert.equal(retryFontWaits, 1, 'must wait for fonts on initial overflow');
    assert.equal(
      retryRes.status,
      'ready',
      'clean re-layout after fonts ready must succeed without warning'
    );
    assert.equal(retryRes.retriedWithFonts, true);
    assert.equal(retryRes.guard.hasBlockingOverflow, false);
    assert.equal(new TextDecoder().decode(retryRes.bytes.slice(0, 5)), '%PDF-');
  });
});

// ============================================================================
// §1.2 — Review #07 P2: table cell top & bottom ink re-check after interline loops
// ============================================================================

test('Task #08 §1.2 (Review #07 P2): table cell re-checks minY after interline loop swap that raises ascenders and keeps both top and bottom strokes inside cell', async () => {
  await withMockDocument(async () => {
    // 'д' variant 1: deep descender (y=128) colliding with line 2 'б', normal ascender (y=48)
    const dDeepLowTop = makeTrajGlyph('d-deep-low', 'д', 44, 140, 80 / 140, [
      interpolateStroke([
        [10, 74],
        [14, 48],
        [28, 48],
        [30, 74],
        [28, 128],
        [14, 126],
        [22, 92],
        [36, 72],
      ]),
    ]);
    // 'д' variant 2: compact descender (y=94, resolves interline loop!), BUT tall ascender loop rising to y=20 (+28px = +2.8mm taller!)
    const dCompactTallTop = makeTrajGlyph('d-compact-tall', 'д', 44, 140, 80 / 140, [
      interpolateStroke([
        [10, 74],
        [16, 20],
        [26, 20],
        [28, 74],
        [26, 94],
        [18, 92],
        [34, 72],
      ]),
    ]);
    // 'б' on line 2: tall ascender reaching up to y=18 so it collides with d-deep-low's descender at 5mm line step
    const bTallAsc = makeTrajGlyph('b-tall', 'б', 44, 140, 80 / 140, [
      interpolateStroke([
        [12, 74],
        [14, 46],
        [28, 46],
        [28, 74],
        [14, 74],
        [16, 22],
        [34, 18],
      ]),
    ]);
    const gA = makeTrajGlyph('a-std', 'а', 36, 140, 80 / 140, [
      interpolateStroke([
        [8, 74],
        [12, 46],
        [26, 46],
        [28, 74],
      ]),
    ]);

    const bank = makeBank([dDeepLowTop, dCompactTallTop, bTallAsc, gA], { cursiveJoin: 0.85 });
    const paper = getPaperPreset('a5-grid-printbg');
    paper.lineStepMm = 5;

    // 4 columns with long words force "дддддддд бббббббб" onto 2 lines inside cell 3
    const tableText =
      '| аааааааа | аааааааа | аааааааа | а |\n| аааааааа | аааааааа | аааааааа | дддддддд бббббббб |';
    const doc = composeHandwrittenDocument(tableText, bank, paper, 1, {
      enableCodexEngine: true,
    });

    const canvas = createHeadlessMockCanvas();
    const renderedEvents: WordRenderExecutionEvent[] = [];
    for (const page of doc.pages) {
      await renderComposedPageToCanvas(canvas, page, bank, paper, {
        pxPerMm: 4,
        forPrint: true,
        seed: 1,
        enableCodexEngine: true,
        onWordRendered: (ev) => {
          renderedEvents.push(ev);
        },
      });
    }

    assert.ok(doc.pages[0].tables.length >= 1, 'table must be composed');
    const table = doc.pages[0].tables[0];
    const dataRow = table.rows[1];
    const dataCell = dataRow.cells[3];
    assert.ok(
      dataCell.lines.length >= 2,
      `expected wrapped 2-line cell, got ${dataCell.lines.length}`
    );
    const usedCompactTall = dataCell.lines[0].words.some((w) =>
      w.tokens.some((t) => t.glyph?.id === 'd-compact-tall')
    );
    assert.equal(
      usedCompactTall,
      true,
      'interline loop resolver must swap to d-compact-tall inside cell'
    );

    const cellTopMm = dataRow.topYMm;
    const cellBottomMm = dataRow.topYMm + dataRow.heightMm;
    const cellWordEvents = renderedEvents.filter(
      (ev) => ev.wordText === 'дддддддд' || ev.wordText === 'бббббббб'
    );
    assert.equal(
      cellWordEvents.length,
      2,
      'must capture rendered telemetry for both lines inside the cell'
    );

    for (const ev of cellWordEvents) {
      assert.ok(
        ev.renderedInkWorldTopMm !== undefined && ev.renderedInkWorldTopMm >= cellTopMm - 0.02,
        `top stroke ${ev.renderedInkWorldTopMm} mm must stay inside cellTop ${cellTopMm} mm for "${ev.wordText}"`
      );
      assert.ok(
        ev.renderedInkWorldBottomMm !== undefined &&
          ev.renderedInkWorldBottomMm <= cellBottomMm + 0.02,
        `bottom stroke ${ev.renderedInkWorldBottomMm} mm must stay inside cellBottom ${cellBottomMm} mm for "${ev.wordText}"`
      );
      assert.equal(
        ev.confirmedBoundaryOverflowMm ?? 0,
        0,
        'table cell word must have zero horizontal overflow'
      );
    }
  });
});

// ============================================================================
// §2 — Contextual form selection in B/C with trajectories
// ============================================================================

test('Task #08 §2: contextual selection on «ду» separately (collision-free smoother join, open-tail vs closed-loop «у», preserved pen lift, locked char)', () => {
  const dAwkward = makeTrajGlyph('d-awkward', 'д', 40, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [10, 48],
      [26, 48],
      [26, 72],
      [18, 96],
      [24, 44],
    ]),
  ]);
  const dSmooth = makeTrajGlyph('d-smooth', 'д', 40, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [10, 48],
      [26, 48],
      [26, 72],
      [22, 94],
      [34, 72],
    ]),
  ]);
  const uOpenTail = makeTrajGlyph('u-open', 'у', 40, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [12, 48],
      [14, 74],
      [26, 74],
      [28, 48],
      [26, 102],
      [18, 100],
    ]),
  ]);
  const uClosedLoop = makeTrajGlyph('u-closed', 'у', 40, 120, 80 / 120, [
    interpolateStroke([
      [14, 42],
      [14, 74],
      [26, 74],
      [28, 48],
      [24, 106],
      [12, 98],
      [28, 86],
    ]),
  ]);

  const bank = makeBank([dAwkward, dSmooth, uOpenTail, uClosedLoop], { cursiveJoin: 0.9 });

  // 1) Collision-free «ду» with d-awkward + u-open -> swaps d-awkward -> d-smooth!
  const duTokens: MatchedToken[] = [
    makeToken('д', dAwkward, 'start'),
    makeToken('у', uOpenTail, 'end'),
  ];
  const duRes = optimizeWordTrajectorySpacing({
    tokens: duTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  const duSwaps = duRes.contextualSwaps ?? [];
  assert.equal(duRes.baseCollisionScore, 0, 'must start with ZERO collisions');
  assert.equal(duRes.finalCollisionScore, 0, 'must keep ZERO collisions');
  assert.equal(
    duRes.resolvedGlyphs[0].id,
    'd-smooth',
    'must choose smoother d-smooth in collision-free «ду»'
  );
  assert.ok(duSwaps.length >= 1, 'must record contextual swap audit entry');
  assert.ok(
    duSwaps[0].scoreAfter < duSwaps[0].scoreBefore,
    'contextual swap must strictly lower seam score'
  );

  // 2) Open tail vs closed loop «у»: starting with d-smooth + u-closed -> chooses u-open!
  const duClosedTokens: MatchedToken[] = [
    makeToken('д', dSmooth, 'start'),
    makeToken('у', uClosedLoop, 'end'),
  ];
  const duClosedRes = optimizeWordTrajectorySpacing({
    tokens: duClosedTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(duClosedRes.finalCollisionScore, 0);
  assert.equal(
    duClosedRes.resolvedGlyphs[1].id,
    'u-open',
    'must prefer open-tail «у» with cleaner entry'
  );

  // 3) Locked 'д' must NEVER be swapped
  const duLockedRes = optimizeWordTrajectorySpacing({
    tokens: duTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    lockedChars: new Set(['д']),
  });
  assert.equal(duLockedRes.resolvedGlyphs[0].id, 'd-awkward', 'locked char must never be swapped');

  // 4) Natural pen lift preserved: never swap solely to force an awkward stretched link
  const aFarLift = makeTrajGlyph('a-lift', 'а', 50, 120, 80 / 120, [
    interpolateStroke([
      [4, 72],
      [6, 48],
      [14, 48],
      [12, 72],
    ]),
  ]);
  const aAwkwardLink = makeTrajGlyph('a-stretch', 'а', 50, 120, 80 / 120, [
    interpolateStroke([
      [4, 72],
      [6, 48],
      [18, 42],
      [20, 42],
    ]),
  ]);
  const bLowRight = makeTrajGlyph('b-low', 'б', 44, 120, 80 / 120, [
    interpolateStroke([
      [18, 78],
      [20, 50],
      [34, 50],
      [34, 78],
    ]),
  ]);
  const liftBank = makeBank([aFarLift, aAwkwardLink, bLowRight], { cursiveJoin: 0.9 });
  const liftRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('а', aFarLift, 'start'), makeToken('б', bLowRight, 'end')],
    bank: liftBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    liftRes.resolvedGlyphs[0].id,
    'a-lift',
    'natural pen lift must be preserved instead of swapping to an awkward stretched link'
  );
  assert.equal((liftRes.contextualSwaps ?? []).length, 0);
});

test('Task #08 §2: «жду» letter-by-letter — two-sided smooth selection AND reverse case rejecting right-join improvement that breaks good left join', () => {
  const zhStd = makeTrajGlyph('zh-std', 'ж', 42, 120, 80 / 120, [
    interpolateStroke([
      [8, 48],
      [14, 72],
      [22, 48],
      [22, 72],
      [30, 48],
      [36, 72],
    ]),
  ]);
  const dGoodLeftBadRight = makeTrajGlyph('d-goodL-badR', 'д', 42, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [12, 48],
      [26, 48],
      [24, 72],
      [22, 42],
    ]),
  ]);
  const dBadLeftGoodRight = makeTrajGlyph('d-badL-goodR', 'д', 42, 120, 80 / 120, [
    interpolateStroke([
      [24, 42],
      [26, 72],
      [36, 72],
    ]),
  ]);
  const dGoodBoth = makeTrajGlyph('d-goodBoth', 'д', 42, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [12, 48],
      [26, 48],
      [28, 72],
      [36, 72],
    ]),
  ]);
  const uStd = makeTrajGlyph('u-std', 'у', 40, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [14, 48],
      [16, 74],
      [28, 74],
      [28, 48],
      [26, 100],
      [18, 98],
    ]),
  ]);

  const reverseBank = makeBank([zhStd, dGoodLeftBadRight, dBadLeftGoodRight, uStd], {
    cursiveJoin: 0.9,
  });
  const zhduReverse = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('ж', zhStd, 'start'),
      makeToken('д', dGoodLeftBadRight, 'mid'),
      makeToken('у', uStd, 'end'),
    ],
    bank: reverseBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    zhduReverse.resolvedGlyphs[1].id,
    'd-goodL-badR',
    'reverse case MUST reject alternative that improves right join at the cost of breaking good left join'
  );
  assert.equal((zhduReverse.contextualSwaps ?? []).length, 0);

  const fullBank = makeBank([zhStd, dGoodLeftBadRight, dBadLeftGoodRight, dGoodBoth, uStd], {
    cursiveJoin: 0.9,
  });
  const zhduFull = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('ж', zhStd, 'start'),
      makeToken('д', dGoodLeftBadRight, 'mid'),
      makeToken('у', uStd, 'end'),
    ],
    bank: fullBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    zhduFull.resolvedGlyphs[1].id,
    'd-goodBoth',
    'must choose d-goodBoth when both boundaries stay smooth'
  );
  assert.ok((zhduFull.contextualSwaps ?? []).length >= 1);

  const paper5 = getPaperPreset('a5-grid-printbg');
  paper5.lineStepMm = 5;
  const paper10 = getPaperPreset('a5-grid-printbg');
  paper10.lineStepMm = 10;

  const doc5 = composeHandwrittenDocument('жду', fullBank, paper5, 7, { enableCodexEngine: true });
  const doc10 = composeHandwrittenDocument('жду', fullBank, paper10, 7, {
    enableCodexEngine: true,
  });
  assert.equal(doc5.pages[0].lines[0].words[0].tokens[1].glyph?.id, 'd-goodBoth');
  assert.equal(doc10.pages[0].lines[0].words[0].tokens[1].glyph?.id, 'd-goodBoth');
});

test('Task #08 §2: reliable anomalous slant mismatch swapped while ties keep original and output is deterministic', () => {
  const makeSlantedStemGlyph = (id: string, text: string, slantDeg: number) => {
    const dx = Math.tan((slantDeg * Math.PI) / 180) * 32;
    const xTop = 18 + dx * 0.5;
    const xBot = 18 - dx * 0.5;
    return makeTrajGlyph(id, text, 42, 120, 80 / 120, [
      interpolateStroke([
        [6, 72],
        [xTop, 44],
        [xBot, 76],
        [xTop + 8, 44],
        [xBot + 8, 76],
        [36, 72],
      ]),
    ]);
  };

  const nLeft = makeSlantedStemGlyph('n-left', 'н', 12);
  const nRight = makeSlantedStemGlyph('n-right', 'п', 12);
  const mAnomalous = makeSlantedStemGlyph('m-anomalous', 'и', -26);
  const mAligned = makeSlantedStemGlyph('m-aligned', 'и', 12);
  const mAlignedTwin = makeSlantedStemGlyph('m-aligned-twin', 'и', 12);

  const slantBank = makeBank([nLeft, nRight, mAnomalous, mAligned, mAlignedTwin], {
    cursiveJoin: 0.85,
  });

  const slantRes = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('н', nLeft, 'start'),
      makeToken('и', mAnomalous, 'mid'),
      makeToken('п', nRight, 'end'),
    ],
    bank: slantBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    slantRes.resolvedGlyphs[1].id,
    'm-aligned',
    'anomalous slant outlier must be swapped to consistent slant'
  );
  assert.ok((slantRes.contextualSwaps ?? []).some((s) => s.reason === 'anomalous-slant-alignment'));

  const tieRes1 = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('н', nLeft, 'start'),
      makeToken('и', mAligned, 'mid'),
      makeToken('п', nRight, 'end'),
    ],
    bank: slantBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(
    tieRes1.resolvedGlyphs[1].id,
    'm-aligned',
    'on tie original must be kept to preserve diversity'
  );
  assert.equal((tieRes1.contextualSwaps ?? []).length, 0);

  const slantRes2 = optimizeWordTrajectorySpacing({
    tokens: [
      makeToken('н', nLeft, 'start'),
      makeToken('и', mAnomalous, 'mid'),
      makeToken('п', nRight, 'end'),
    ],
    bank: slantBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.deepEqual(
    slantRes.resolvedGlyphs.map((g) => g.id),
    slantRes2.resolvedGlyphs.map((g) => g.id)
  );
  assert.equal(slantRes.cursorAdvanceMm, slantRes2.cursorAdvanceMm);
});

test('Task #08 §2: strict non-interference (Mode A, PNG, cursiveJoin=0, whole words, ligatures, digits, punctuation, uppercase, script boundary) & bounded long word', () => {
  const dAwkward = makeTrajGlyph('d-awk', 'д', 40, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [10, 48],
      [26, 48],
      [26, 72],
      [24, 44],
    ]),
  ]);
  const dSmooth = makeTrajGlyph('d-sm', 'д', 40, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [10, 48],
      [26, 48],
      [26, 72],
      [34, 72],
    ]),
  ]);
  const uOpen = makeTrajGlyph('u-op', 'у', 40, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [12, 48],
      [14, 74],
      [26, 74],
      [28, 48],
      [26, 100],
    ]),
  ]);
  const dUpper1 = makeTrajGlyph('D-up-1', 'Д', 44, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [18, 22],
      [28, 72],
      [24, 42],
    ]),
  ]);
  const dUpper2 = makeTrajGlyph('D-up-2', 'Д', 44, 120, 80 / 120, [
    interpolateStroke([
      [8, 72],
      [18, 22],
      [28, 72],
      [38, 72],
    ]),
  ]);
  const latA = makeTrajGlyph('lat-a', 'a', 36, 120, 80 / 120, [
    interpolateStroke([
      [6, 72],
      [10, 48],
      [26, 48],
      [28, 72],
    ]),
  ]);
  const digit1 = makeTrajGlyph('dig-1', '1', 30, 120, 80 / 120, [
    interpolateStroke([
      [12, 48],
      [16, 42],
      [16, 74],
    ]),
  ]);
  const ligDu = makeTrajGlyph(
    'lig-du',
    'ду',
    72,
    120,
    80 / 120,
    [
      interpolateStroke([
        [6, 72],
        [12, 48],
        [28, 48],
        [34, 72],
        [48, 48],
        [58, 74],
        [62, 100],
      ]),
    ],
    { kind: 'ligature' }
  );
  const wholeWord = makeTrajGlyph(
    'word-du',
    'ду',
    72,
    120,
    80 / 120,
    [
      interpolateStroke([
        [6, 72],
        [12, 48],
        [28, 48],
        [34, 72],
        [48, 48],
        [58, 74],
        [62, 100],
      ]),
    ],
    { kind: 'word' }
  );

  const bank = makeBank(
    [dAwkward, dSmooth, uOpen, dUpper1, dUpper2, latA, digit1, ligDu, wholeWord],
    { cursiveJoin: 0.9 }
  );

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
  assert.equal((modeA.contextualSwaps ?? []).length, 0);

  const pngBank = makeBank([dAwkward, dSmooth, uOpen], {
    cursiveJoin: 0.9,
    useTrajectories: false,
  });
  const pngRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('у', uOpen, 'end')],
    bank: pngBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(pngRes.resolvedGlyphs[0].id, 'd-awk');
  assert.equal((pngRes.contextualSwaps ?? []).length, 0);

  const noJoinBank = makeBank([dAwkward, dSmooth, uOpen], { cursiveJoin: 0 });
  const noJoinRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('у', uOpen, 'end')],
    bank: noJoinBank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(noJoinRes.resolvedGlyphs[0].id, 'd-awk');
  assert.equal((noJoinRes.contextualSwaps ?? []).length, 0);

  const upperRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('Д', dUpper1, 'start'), makeToken('у', uOpen, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(upperRes.resolvedGlyphs[0].id, 'D-up-1');

  const crossAlphaRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('a', latA, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(crossAlphaRes.resolvedGlyphs[0].id, 'd-awk');
  assert.equal((crossAlphaRes.contextualSwaps ?? []).length, 0);

  const digitRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('д', dAwkward, 'start'), makeToken('1', digit1, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(digitRes.resolvedGlyphs[0].id, 'd-awk');

  const ligRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('ду', ligDu, 'start', 'ligature'), makeToken('у', uOpen, 'end')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(ligRes.resolvedGlyphs[0].id, 'lig-du');

  const wordRes = optimizeWordTrajectorySpacing({
    tokens: [makeToken('ду', wholeWord, 'any', 'word')],
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  assert.equal(wordRes.resolvedGlyphs[0].id, 'word-du');

  const longTokens: MatchedToken[] = [];
  for (let i = 0; i < 28; i++) {
    const pos: GlyphPosition = i === 0 ? 'start' : i === 27 ? 'end' : 'mid';
    longTokens.push(i % 2 === 0 ? makeToken('д', dAwkward, pos) : makeToken('у', uOpen, pos));
  }
  const t0 = performance.now();
  const long5 = optimizeWordTrajectorySpacing({
    tokens: longTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
  });
  const long10 = optimizeWordTrajectorySpacing({
    tokens: longTokens,
    bank,
    enableCodexEngine: true,
    xHeightMm: 4.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 10.0,
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 800,
    `28-char word optimization should stay bounded & fast, took ${elapsedMs.toFixed(1)} ms`
  );
  assert.equal(long5.finalCollisionScore, 0);
  assert.equal(long10.finalCollisionScore, 0);
  const long5Swaps = long5.contextualSwaps ?? [];
  assert.ok(long5Swaps.length > 0 && long5Swaps.length <= 12);
});

test('Task #08 §2 (autonomous): dense multi-variant trajectory bank long-document compose runs contextual swaps fast and deterministically', () => {
  const letters = ['а', 'г', 'д', 'е', 'ж', 'и', 'к', 'н', 'о', 'п', 'р', 'с', 'т', 'у', 'щ'];
  const glyphs: GlyphSample[] = [];
  for (const ch of letters) {
    // 3 dense trajectory variants per letter with distinct exit/entry heights & widths
    glyphs.push(
      makeTrajGlyph(`${ch}-awk`, ch, 40, 120, 80 / 120, [
        interpolateStroke(
          [
            [6, 46],
            [14, 76],
            [24, 48],
            [30, 76],
            [34, 44],
          ],
          0.75
        ),
      ]),
      makeTrajGlyph(`${ch}-mid`, ch, 38, 120, 80 / 120, [
        interpolateStroke(
          [
            [6, 62],
            [14, 44],
            [18, 76],
            [28, 46],
            [34, 62],
          ],
          0.75
        ),
      ]),
      makeTrajGlyph(`${ch}-smooth`, ch, 36, 120, 80 / 120, [
        interpolateStroke(
          [
            [4, 72],
            [14, 44],
            [18, 76],
            [26, 46],
            [34, 72],
          ],
          0.75
        ),
      ])
    );
  }
  const bank = makeBank(glyphs, { cursiveJoin: 0.9, useTrajectories: true });
  const paper = getPaperPreset('a5-grid-printbg');
  const paragraph =
    'жду дугу и щуку, дуга и дорога на уроке физики, где формула движения связывает скорость, ускорение и время без лишних пауз и разрывов.';
  const longText = Array.from({ length: 24 }, (_, idx) => `${idx + 1}. ${paragraph}`).join('\n');

  assert.ok(
    bank.glyphs.every((g) => Array.isArray(g.penPaths) && g.penPaths.length > 0),
    'autonomous test bank must have real trajectory paths'
  );

  const t0 = performance.now();
  const doc1 = composeHandwrittenDocument(longText, bank, paper, 2026, {
    enableCodexEngine: true,
  });
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  const doc2 = composeHandwrittenDocument(longText, bank, paper, 2026, {
    enableCodexEngine: true,
  });
  const warmMs = performance.now() - t1;

  assert.ok(doc1.pages.length >= 2, `expected multi-page document, got ${doc1.pages.length} pages`);
  assert.ok(coldMs < 8000, `cold long document compose took too long: ${coldMs.toFixed(1)} ms`);
  assert.ok(warmMs < 8000, `warm long document compose took too long: ${warmMs.toFixed(1)} ms`);

  const extractSignature = (doc: ComposedDocument) =>
    doc.pages.map((p) =>
      p.lines.map((l) =>
        l.words.map((w) => ({
          ids: w.tokens.map((t) => t.glyph?.id ?? t.text),
          shifts: w.trajectoryPairShifts ?? [],
          swaps: w.trajectoryContextSwaps ?? 0,
        }))
      )
    );

  const sig1 = extractSignature(doc1);
  const sig2 = extractSignature(doc2);
  assert.deepEqual(sig1, sig2, 'repeated compose must produce identical forms, shifts, and pages');

  let totalContextualSwaps = 0;
  for (const page of doc1.pages) {
    for (const line of page.lines) {
      for (const word of line.words) {
        totalContextualSwaps += word.trajectoryContextSwaps ?? 0;
      }
    }
  }
  assert.ok(
    totalContextualSwaps > 0,
    'autonomous trajectory benchmark must exercise actual contextual form selection'
  );
  assert.equal(typeof plan, 'function');
});
