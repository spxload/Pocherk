import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import { parseBankBackup, serializeBankBackup } from '../handwriting-bank/storage';
import { loadChoices, saveChoices, variantStorageKey } from '../handwriting-bank/variants';
import {
  resolveCompareSlot,
  shouldApplyCodexAsyncLoad,
} from '../handwriting-bank/compareSlot';
import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { place, plan } from './penMotion.js';
import {
  getBankTrajectoryStats,
  renderComposedPageToCanvas,
  shouldUseWordTrajectories,
} from './sheetRenderer';

const TINY_PNG = 'data:image/png;base64,AA==';

function makeStroke(): [number, number, number, number][] {
  return Array.from({ length: 41 }, (_, i) => [20 + 3 * i, 148, 8, 225]);
}

function makeTrajectoryGlyph(id: string, text: string, withPaths = true): GlyphSample {
  return {
    id,
    text,
    kind: 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width: 40,
    height: 56,
    baselineRatio: 0.78,
    refXHeightPx: 40,
    leftBearing: -0.05,
    rightBearing: -0.05,
    ...(withPaths ? { penPaths: [makeStroke()] } : {}),
    createdAt: 1,
  };
}

function makeBank(id: string, glyphs: GlyphSample[], useTrajectories?: boolean): HandwritingBank {
  const base = createDefaultHandwritingBank();
  return {
    ...base,
    id,
    name: `Synthetic ${id}`,
    glyphs,
    ...(useTrajectories !== undefined ? { useTrajectories } : {}),
  };
}

function createMockCanvasEnv() {
  const createdCanvases: Array<{
    width: number;
    height: number;
    drawImageCalls: number;
    bezierCalls: number;
    putImageDataCalls: number;
  }> = [];

  const makeCanvas = () => {
    const rec = {
      width: 1,
      height: 1,
      drawImageCalls: 0,
      bezierCalls: 0,
      putImageDataCalls: 0,
    };
    const ctx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
      font: '',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      transform() {},
      scale() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      bezierCurveTo() {
        rec.bezierCalls++;
      },
      arc() {},
      rect() {},
      roundRect() {},
      clip() {},
      stroke() {},
      fill() {},
      fillRect() {},
      clearRect() {},
      fillText() {},
      strokeText() {},
      measureText(t: string) {
        return { width: t.length * 10 };
      },
      createImageData(w: number, h: number) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      getImageData(_x: number, _y: number, w: number, h: number) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      putImageData() {
        rec.putImageDataCalls++;
      },
      drawImage() {
        rec.drawImageCalls++;
      },
    };
    const canvas = {
      get width() {
        return rec.width;
      },
      set width(v: number) {
        rec.width = v;
      },
      get height() {
        return rec.height;
      },
      set height(v: number) {
        rec.height = v;
      },
      getContext() {
        return ctx;
      },
      _rec: rec,
    };
    createdCanvases.push(rec);
    return canvas;
  };

  return { makeCanvas, createdCanvases };
}

test('empty, loading, or unavailable C slot never leaks primary bank and blocks late async overwrite', () => {
  const primary = makeBank('primary-bank', [makeTrajectoryGlyph('p-a', 'а')]);

  for (const status of ['idle', 'loading', 'unavailable'] as const) {
    const slot = resolveCompareSlot({
      compareMode: 'codex-only',
      primaryBank: primary,
      codexBank: null,
      codexStatus: status,
    });
    assert.equal(slot.activeBank, null);
    assert.equal(slot.canEditOrExport, false);
    assert.equal(slot.variantSlot, 'codex');
    assert.equal(slot.enableCodexEngine, true);
  }

  // Late async load from generation 1 must be ignored after manual import bumped generation to 2
  assert.equal(shouldApplyCodexAsyncLoad(1, 2), false);
  assert.equal(shouldApplyCodexAsyncLoad(2, 2), true);

  // Ready C slot exposes only codexBank, never primaryBank
  const codex = makeBank('codex-bank', [makeTrajectoryGlyph('c-a', 'а')]);
  const readySlot = resolveCompareSlot({
    compareMode: 'codex-only',
    primaryBank: primary,
    codexBank: codex,
    codexStatus: 'ready',
  });
  assert.equal(readySlot.activeBank, codex);
  assert.equal(readySlot.canEditOrExport, true);
});

test('identical bank.id in A/B and C keeps variant choices isolated while preserving legacy A/B key', () => {
  const store = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
  });

  try {
    const sharedId = 'bank-shared-42';
    assert.equal(variantStorageKey(sharedId, 'primary'), 'pocherk:variants:bank-shared-42');
    assert.equal(variantStorageKey(sharedId, 'codex'), 'pocherk:variants:codex:bank-shared-42');

    saveChoices(sharedId, { а: 'v-primary' }, 'primary');
    saveChoices(sharedId, { а: 'v-codex' }, 'codex');

    assert.deepEqual(loadChoices(sharedId, 'primary'), { а: 'v-primary' });
    assert.deepEqual(loadChoices(sharedId, 'codex'), { а: 'v-codex' });
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
  }
});

test('re-importing serialized bank preserves penPaths and explicit useTrajectories=false', () => {
  const bank = makeBank('bank-traj', [makeTrajectoryGlyph('g1', 'а')], false);
  const raw = serializeBankBackup(bank);
  const restored = parseBankBackup(raw);

  assert.equal(restored.useTrajectories, false);
  assert.equal(restored.glyphs.length, 1);
  assert.deepEqual(restored.glyphs[0].penPaths, bank.glyphs[0].penPaths);
  assert.equal(getBankTrajectoryStats(restored).available, true);

  // Direct bank JSON (without wrapper) also preserves useTrajectories=false
  const direct = parseBankBackup(JSON.stringify(bank));
  assert.equal(direct.useTrajectories, false);
});

test('trajectory word selection enforces full-word validity, engine toggle, PNG-only bank, and single corrupted glyph fallback', () => {
  const gA = makeTrajectoryGlyph('g-a', 'а', true);
  const gB = makeTrajectoryGlyph('g-b', 'б', true);
  const gBroken: GlyphSample = {
    ...makeTrajectoryGlyph('g-bad', 'в', true),
    penPaths: [[[NaN, 40, 8, 220]]],
  };
  const gPngOnly = makeTrajectoryGlyph('g-png', 'г', false);

  const trajBank = makeBank('b-traj', [gA, gB, gBroken]);
  const disabledBank = makeBank('b-off', [gA, gB], false);
  const pngBank = makeBank('b-png', [gPngOnly]);

  const goodTokens: MatchedToken[] = [
    { text: 'а', glyph: gA, kind: 'char', position: 'start' },
    { text: 'б', glyph: gB, kind: 'char', position: 'end' },
  ];
  const brokenWordTokens: MatchedToken[] = [
    { text: 'а', glyph: gA, kind: 'char', position: 'start' },
    { text: 'в', glyph: gBroken, kind: 'char', position: 'end' },
  ];
  const pngWordTokens: MatchedToken[] = [
    { text: 'г', glyph: gPngOnly, kind: 'char', position: 'any' },
  ];

  assert.equal(shouldUseWordTrajectories(goodTokens, trajBank, true), true);
  assert.equal(shouldUseWordTrajectories(goodTokens, trajBank, false), false);
  assert.equal(shouldUseWordTrajectories(goodTokens, disabledBank, true), false);
  assert.equal(shouldUseWordTrajectories(brokenWordTokens, trajBank, true), false);
  assert.equal(shouldUseWordTrajectories(pngWordTokens, pngBank, true), false);
  assert.equal(getBankTrajectoryStats(pngBank).available, false);
});

test('renderComposedPageToCanvas draws full trajectory word once via penMotion without penLink overlay', async () => {
  const env = createMockCanvasEnv();
  const origDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => (tag === 'canvas' ? env.makeCanvas() : {}),
    },
  });

  try {
    const bank = makeBank('b-render', [
      makeTrajectoryGlyph('g-a', 'а', true),
      makeTrajectoryGlyph('g-я', 'я', true),
    ]);
    const paper = getPaperPreset('a5-blank');
    const doc = composeHandwrittenDocument('ая', bank, paper, 2026);
    const target = env.makeCanvas();

    await renderComposedPageToCanvas(
      target as unknown as HTMLCanvasElement,
      doc.pages[0],
      bank,
      paper,
      { pxPerMm: 3, forPrint: true, seed: 2026, enableCodexEngine: true }
    );

    // Trajectory word is drawn onto the target canvas exactly once via ink() with zero penLink bezier overlays
    assert.equal(target._rec.drawImageCalls, 1);
    assert.equal(target._rec.bezierCalls, 0);
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: origDocument,
    });
  }
});

test('zero cursiveJoin, digits, punctuation, and mixed scripts produce no trajectory links', () => {
  const placed = (txt: string) =>
    Array.from(txt, (ch, i) =>
      place(makeTrajectoryGlyph(`t-${ch}-${i}`, ch, true), i * 40, 0, 1, 1, 0, 1, 80, 70)
    );

  // Zero cursiveJoin disables links even for valid Cyrillic lowercase pairs
  assert.equal(
    plan(placed('линия'), 0).links.every((l) => l.pts.length === 0),
    true
  );

  // Positive cursiveJoin links Cyrillic lowercase pairs
  assert.ok(plan(placed('линия'), 1).links.some((l) => l.pts.length > 0));

  // Digits, punctuation, and mixed scripts never link
  for (const sample of ['12', '2,', '№2', 'а1', 'Aа', 'aА', 'я.']) {
    assert.equal(
      plan(placed(sample), 1).links.every((l) => l.pts.length === 0),
      true,
      `Expected no link for "${sample}"`
    );
  }
});

test('explains rendering branch for "юла" across full trajectories, missing letter, corrupted trajectory, adjacent symbol, fixed variants, and ligatures', async () => {
  const {
    explainWordRenderDecision,
    summarizePageRenderBreakdown,
  } = await import('./sheetRenderer');
  const { applyChoices } = await import('../handwriting-bank/variants');

  const env = createMockCanvasEnv();
  const origDocument = globalThis.document;
  const origImage = globalThis.Image;

  class MockImage {
    naturalWidth = 40;
    naturalHeight = 56;
    src = '';
    async decode() {}
  }

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => (tag === 'canvas' ? env.makeCanvas() : {}),
    },
  });
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: MockImage,
  });

  try {
    const paper = getPaperPreset('a5-blank');
    const gYu = makeTrajectoryGlyph('g-yu', 'ю', true);
    const gL = makeTrajectoryGlyph('g-l', 'л', true);
    const gA = makeTrajectoryGlyph('g-a', 'а', true);

    const runSingleWord = async (text: string, bank: HandwritingBank, enableCodexEngine = true) => {
      const doc = composeHandwrittenDocument(text, bank, paper, 2026, { enableCodexEngine });
      const events: import('./sheetRenderer').WordRenderExecutionEvent[] = [];
      const target = env.makeCanvas();
      await renderComposedPageToCanvas(
        target as unknown as HTMLCanvasElement,
        doc.pages[0],
        bank,
        paper,
        {
          pxPerMm: 3,
          forPrint: true,
          seed: 2026,
          enableCodexEngine,
          onWordRendered: (ev) => events.push(ev),
        }
      );
      return {
        doc,
        events,
        breakdown: summarizePageRenderBreakdown(doc.pages[0], bank, enableCodexEngine),
      };
    };

    // 1. Complete valid trajectories for "юла": MUST call ink() and NEVER fall back to PNG/font
    const fullBank = makeBank('yula-full', [gYu, gL, gA]);
    const fullRes = await runSingleWord('юла', fullBank, true);
    assert.equal(fullRes.events.length, 1);
    assert.deepEqual(
      fullRes.events[0].decision.tokens.map((t) => t.text),
      ['ю', 'л', 'а']
    );
    assert.equal(fullRes.events[0].decision.reason, 'used-trajectories');
    assert.equal(fullRes.events[0].decision.branch, 'trajectories');
    assert.equal(fullRes.events[0].invokedInk, true);
    assert.deepEqual(fullRes.events[0].actualTokenBranches, [
      'trajectory',
      'trajectory',
      'trajectory',
    ]);
    assert.equal(fullRes.breakdown.trajectoryWords, 1);
    assert.equal(fullRes.breakdown.pngWords, 0);

    // 2. Missing letter ('л' absent): falls back with reason 'missing-glyph' distinguishing PNG vs font
    const missingBank = makeBank('yula-missing-l', [gYu, gA]);
    const missingRes = await runSingleWord('юла', missingBank, true);
    assert.equal(missingRes.events[0].decision.reason, 'missing-glyph');
    assert.equal(missingRes.events[0].decision.branch, 'mixed-fallback');
    assert.equal(missingRes.events[0].invokedInk, false);
    assert.deepEqual(missingRes.events[0].actualTokenBranches, ['png', 'font', 'png']);
    assert.equal(missingRes.breakdown.mixedFallbackWords, 1);
    assert.equal(missingRes.breakdown.trajectoryWords, 0);

    // 3. Corrupted trajectory on 'л' (valid PNG): entire word falls back to PNG with reason 'invalid-trajectory'
    const brokenL: GlyphSample = { ...gL, id: 'g-l-bad', penPaths: [[[NaN, 148, 8, 225]]] };
    const brokenBank = makeBank('yula-broken-l', [gYu, brokenL, gA]);
    const brokenRes = await runSingleWord('юла', brokenBank, true);
    assert.equal(brokenRes.events[0].decision.reason, 'invalid-trajectory');
    assert.equal(brokenRes.events[0].decision.branch, 'png');
    assert.equal(brokenRes.events[0].invokedInk, false);
    assert.deepEqual(brokenRes.events[0].actualTokenBranches, ['png', 'png', 'png']);
    assert.equal(brokenRes.breakdown.pngWords, 1);

    // 4. Unsupported procedural symbol adjacent ("юла№"): distinguishes PNG + procedural-symbol
    const symRes = await runSingleWord('юла№', fullBank, true);
    assert.equal(symRes.events[0].decision.reason, 'missing-glyph');
    assert.equal(symRes.events[0].decision.branch, 'mixed-fallback');
    assert.equal(symRes.events[0].invokedInk, false);
    assert.deepEqual(symRes.events[0].actualTokenBranches, [
      'png',
      'png',
      'png',
      'procedural-symbol',
    ]);

    // 5. Fixed variant choice & ligatures are reflected in the rendering decision
    const gLPngOnly = makeTrajectoryGlyph('g-l-png', 'л', false);
    const variantBank = makeBank('yula-variants', [gYu, gL, gLPngOnly, gA]);
    const forcedPngL = applyChoices(variantBank, { л: 'g-l-png' });
    const forcedPngRes = await runSingleWord('юла', forcedPngL, true);
    assert.equal(forcedPngRes.events[0].decision.reason, 'missing-pen-paths');
    assert.equal(forcedPngRes.events[0].invokedInk, false);
    assert.deepEqual(
      forcedPngRes.events[0].decision.tokens.map((t) => t.glyphId),
      ['g-yu', 'g-l-png', 'g-a']
    );

    const ligYulTraj: GlyphSample = {
      ...makeTrajectoryGlyph('lig-yul-traj', 'юл', true),
      kind: 'ligature',
    };
    const ligBank = makeBank('yula-lig', [ligYulTraj, gYu, gL, gA]);
    const ligRes = await runSingleWord('юла', ligBank, true);
    assert.deepEqual(
      ligRes.events[0].decision.tokens.map((t) => t.text),
      ['юл', 'а']
    );
    assert.equal(ligRes.events[0].decision.reason, 'used-trajectories');
    assert.equal(ligRes.events[0].invokedInk, true);

    // Direct check of pure procedural-symbol vs pure font word decisions
    const procDec = explainWordRenderDecision(
      '№',
      [{ text: '№', glyph: null, kind: 'char', position: 'any' }],
      fullBank,
      true
    );
    assert.equal(procDec.branch, 'procedural-symbol');
    const fontDec = explainWordRenderDecision(
      'Z',
      [{ text: 'Z', glyph: null, kind: 'char', position: 'any' }],
      fullBank,
      true
    );
    assert.equal(fontDec.branch, 'font');
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: origDocument,
    });
    Object.defineProperty(globalThis, 'Image', {
      configurable: true,
      value: origImage,
    });
  }
});

test('render honors finalized zero-array plans, handles legacy pages safely, matches screen vs print plans, and counts completed-frame actualTokenBranches including tables and corrupted PNGs', async () => {
  const {
    accumulateWordRenderEvent,
    createEmptyPageRenderBreakdown,
    summarizePageRenderBreakdown,
  } = await import('./sheetRenderer');

  const env = createMockCanvasEnv();
  const origDocument = globalThis.document;
  const origImage = globalThis.Image;

  const CORRUPT_PNG = 'data:image/png;base64,BAD!';

  class SelectiveMockImage {
    naturalWidth = 40;
    naturalHeight = 56;
    src = '';
    async decode() {
      if (this.src === CORRUPT_PNG) {
        throw new Error('Failed to decode corrupted PNG');
      }
    }
  }

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => (tag === 'canvas' ? env.makeCanvas() : {}),
    },
  });
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: SelectiveMockImage,
  });

  try {
    const paper = getPaperPreset('a5-grid-real');
    const gYu = makeTrajectoryGlyph('t04-yu', 'ю', true);
    const gL = makeTrajectoryGlyph('t04-l', 'л', true);
    const gA = makeTrajectoryGlyph('t04-a', 'а', true);
    const fullBank = makeBank('t04-screen-print', [gYu, gL, gA]);

    // 1. Finalized zero-array plan is respected verbatim; legacy word without trajectoryPairShifts stays safely at zeros
    const composed = composeHandwrittenDocument('юла', fullBank, paper, 2026, {
      enableCodexEngine: true,
    });
    const placedWord = composed.pages[0].lines[0].words[0];
    assert.ok(
      Array.isArray(placedWord.trajectoryPairShifts) &&
        placedWord.trajectoryPairShifts.length === placedWord.tokens.length,
      'composeHandwrittenDocument must persist trajectoryPairShifts'
    );

    // Force an explicit zero-array plan (as when tight width budget forbade expansion)
    placedWord.trajectoryPairShifts = [0, 0, 0];
    const zeroEvents: import('./sheetRenderer').WordRenderExecutionEvent[] = [];
    await renderComposedPageToCanvas(
      env.makeCanvas() as unknown as HTMLCanvasElement,
      composed.pages[0],
      fullBank,
      paper,
      {
        pxPerMm: 5.2,
        forPrint: false,
        seed: 2026,
        enableCodexEngine: true,
        onWordRendered: (ev) => zeroEvents.push(ev),
      }
    );
    assert.deepEqual(zeroEvents[0].appliedShiftsXHeight, [0, 0, 0]);

    // Legacy page object without trajectoryPairShifts MUST stay safely at zeros (never re-optimize unbounded)
    const legacyPage = structuredClone(composed.pages[0]);
    delete legacyPage.lines[0].words[0].trajectoryPairShifts;
    const legacyEvents: import('./sheetRenderer').WordRenderExecutionEvent[] = [];
    await renderComposedPageToCanvas(
      env.makeCanvas() as unknown as HTMLCanvasElement,
      legacyPage,
      fullBank,
      paper,
      {
        pxPerMm: 5.2,
        forPrint: false,
        seed: 2026,
        enableCodexEngine: true,
        onWordRendered: (ev) => legacyEvents.push(ev),
      }
    );
    assert.deepEqual(legacyEvents[0].appliedShiftsXHeight, [0, 0, 0]);

    // 2. Screen preview vs PDF print parity for the exact same seed
    const docParity = composeHandwrittenDocument(
      'юла\n\n| Поле | Слово |\n| --- | --- |\n| юла | юла |\n',
      fullBank,
      paper,
      777,
      { enableCodexEngine: true }
    );
    const screenEvents: import('./sheetRenderer').WordRenderExecutionEvent[] = [];
    const printEvents: import('./sheetRenderer').WordRenderExecutionEvent[] = [];
    await renderComposedPageToCanvas(
      env.makeCanvas() as unknown as HTMLCanvasElement,
      docParity.pages[0],
      fullBank,
      paper,
      {
        pxPerMm: 5.2,
        forPrint: false,
        seed: 777,
        enableCodexEngine: true,
        onWordRendered: (ev) => screenEvents.push(ev),
      }
    );
    await renderComposedPageToCanvas(
      env.makeCanvas() as unknown as HTMLCanvasElement,
      docParity.pages[0],
      fullBank,
      paper,
      {
        pxPerMm: 240 / 25.4,
        forPrint: true,
        seed: 777,
        enableCodexEngine: true,
        onWordRendered: (ev) => printEvents.push(ev),
      }
    );
    assert.equal(screenEvents.length, printEvents.length);
    assert.deepEqual(
      screenEvents.map((e) => ({
        shifts: e.appliedShiftsXHeight,
        glyphs: e.decision.tokens.map((t) => t.glyphId),
        branches: e.actualTokenBranches,
      })),
      printEvents.map((e) => ({
        shifts: e.appliedShiftsXHeight,
        glyphs: e.decision.tokens.map((t) => t.glyphId),
        branches: e.actualTokenBranches,
      }))
    );

    // 3. Completed-frame numeric accumulator on corrupted PNG + table + symbol + font + disabled trajectories
    const gGoodPng = makeTrajectoryGlyph('good-a', 'а', false);
    const gBrokenPng: GlyphSample = {
      ...makeTrajectoryGlyph('broken-l', 'л', false),
      alphaPngDataUrl: CORRUPT_PNG,
    };
    const brokenPngBank: HandwritingBank = {
      ...makeBank('t04-corrupt-png', [gGoodPng, gBrokenPng]),
      useTrajectories: false,
    };

    // Words: "ла" (corrupt PNG + good PNG => mixed-fallback actual!), "лл" (all corrupt PNG => font actual!),
    // "аа" (good PNG => png actual!), "№" (procedural-symbol!), "Z" (missing glyph => font!), plus table cell "аа" & "лл"
    const mixedText = 'ла лл аа № Z\n\n| аа | лл |\n| --- | --- |\n| № | Z |\n';
    const mixedDoc = composeHandwrittenDocument(mixedText, brokenPngBank, paper, 2026, {
      enableCodexEngine: true,
    });

    // Predictive summary falsely thinks "лл" and "ла" are PNG because glyph objects exist
    const predictive = summarizePageRenderBreakdown(mixedDoc.pages[0], brokenPngBank, true);
    assert.ok(predictive.pngWords >= 5);

    // Actual completed-frame accumulator via onWordRendered reflects true runtime fallback!
    const actual = createEmptyPageRenderBreakdown();
    await renderComposedPageToCanvas(
      env.makeCanvas() as unknown as HTMLCanvasElement,
      mixedDoc.pages[0],
      brokenPngBank,
      paper,
      {
        pxPerMm: 3,
        forPrint: false,
        seed: 2026,
        enableCodexEngine: true,
        onWordRendered: (ev) => accumulateWordRenderEvent(actual, ev),
      }
    );

    // Verify all 9 words (5 in line + 4 in table cells) were counted accurately by actualTokenBranches:
    // "аа" (line + table) = 2 pngWords
    // "ла" (line) = 1 mixedFallbackWords (corrupt 'л' -> font, good 'а' -> png)
    // "лл" (line + table) + "Z" (line + table) = 4 fontWords
    // "№" (line + table) = 2 proceduralSymbolWords
    assert.equal(actual.totalWords, 9);
    assert.equal(actual.trajectoryWords, 0);
    assert.equal(actual.pngWords, 2);
    assert.equal(actual.mixedFallbackWords, 1);
    assert.equal(actual.fontWords, 4);
    assert.equal(actual.proceduralSymbolWords, 2);

    // Verify numeric-only payload: no word text stored anywhere in PageRenderBreakdown
    const serialized = JSON.stringify(actual);
    assert.equal(serialized.includes('ла'), false);
    assert.equal(serialized.includes('аа'), false);
    assert.equal(serialized.includes('№'), false);
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: origDocument,
    });
    Object.defineProperty(globalThis, 'Image', {
      configurable: true,
      value: origImage,
    });
  }
});

