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
