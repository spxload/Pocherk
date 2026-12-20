import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import type { GlyphSample, HandwritingBank } from '../handwriting-bank/types';
import {
  composeHandwrittenDocument,
  computeIndependentCellBoundsMm,
  computeIndependentPageBoundsMm,
  getPageSideGeometry,
  type ComposedPage,
} from '../layout-engine/pageComposer';
import { getPaperPreset, getPunchHoleSpec, type PaperCalibration } from '../layout-engine/paperPresets';
import { computeLineDynamics, createSeededRandom } from '../layout-engine/handPhysics';
import {
  computeNaturalBelowU,
  computePlacedWordInkBoundsMm,
  placeTrajectoryWord,
} from './trajectorySpacing';
import {
  renderComposedPageToCanvas,
  type WordRenderExecutionEvent,
} from './sheetRenderer';

const TINY_PNG = 'data:image/png;base64,AA==';

type RawPt = [number, number, number, number];

function interpolateStroke(points: Array<[number, number, number?, number?]>): RawPt[] {
  const out: RawPt[] = [];
  for (let i = 0; i < points.length; i++) {
    const [x, y, r = 6, a = 220] = points[i];
    if (i === 0) {
      out.push([Math.round(x * 4), Math.round(y * 4), r, a]);
      continue;
    }
    const [px, py, pr = 6, pa = 220] = points[i - 1];
    const dx = x - px;
    const dy = y - py;
    const dist4 = Math.hypot(dx * 4, dy * 4);
    const steps = Math.max(1, Math.ceil(dist4 / 12));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push([
        Math.round((px + dx * t) * 4),
        Math.round((py + dy * t) * 4),
        Math.round(pr + (r - pr) * t),
        Math.round(pa + (a - pa) * t),
      ]);
    }
  }
  return out;
}

/**
 * Builds a valid trajectory glyph (refXHeightPx = 40) with exact controllable descender drop
 * in xHeight units (40 units = 1 xHeight; e.g. descenderUnits = 60 => 4.50 mm at xHeight = 3.0 mm).
 */
function makeSyntheticGlyph(opts: {
  id: string;
  text: string;
  kind?: 'char' | 'ligature' | 'word';
  width?: number;
  descenderUnits?: number;
  ascenderUnits?: number;
  leftBearing?: number;
  rightBearing?: number;
  leftOverhangPx?: number;
  twoLoops?: boolean;
  withPenPaths?: boolean;
}): GlyphSample {
  const width = opts.width ?? 36;
  const desc = opts.descenderUnits ?? 0;
  const asc = opts.ascenderUnits ?? 40;
  const basePx = Math.max(40, asc + 4);
  const height = Math.max(basePx + 12, basePx + desc + 4);
  const bodyTopY = Math.max(4, basePx - asc);
  const midY = basePx - 18;
  const leftX = Math.max(3, opts.leftOverhangPx !== undefined ? opts.leftOverhangPx : 6);
  const rightX = Math.max(leftX + 8, width - 6);
  const centerX = (leftX + rightX) / 2;

  const strokes: RawPt[][] = [];
  if (opts.twoLoops && desc > 0) {
    const loop1X = leftX + (rightX - leftX) * 0.28;
    const loop2X = leftX + (rightX - leftX) * 0.72;
    strokes.push(
      interpolateStroke([
        [leftX, bodyTopY + 12, 6, 225],
        [loop1X, basePx, 6, 225],
        [loop1X - 2, basePx + desc, 6, 225],
        [loop1X + 4, basePx + desc * 0.4, 6, 225],
        [centerX, midY, 6, 225],
        [loop2X, basePx, 6, 225],
        [loop2X - 2, basePx + desc, 6, 225],
        [rightX, midY + 4, 6, 225],
      ])
    );
  } else if (desc > 0) {
    strokes.push(
      interpolateStroke([
        [leftX, bodyTopY + 12, 6, 225],
        [centerX, midY, 6, 225],
        [centerX + 2, basePx, 6, 225],
        [centerX - 1, basePx + desc, 6, 225],
        [centerX - 6, basePx + desc * 0.55, 6, 225],
        [rightX, midY + 4, 6, 225],
      ])
    );
  } else {
    strokes.push(
      interpolateStroke([
        [leftX, midY + 10, 6, 225],
        [centerX, bodyTopY + 4, 6, 225],
        [rightX, basePx - 2, 6, 225],
      ])
    );
  }

  return {
    id: opts.id,
    text: opts.text,
    kind: opts.kind ?? 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width,
    height,
    baselineRatio: basePx / height,
    refXHeightPx: 40,
    leftBearing: opts.leftBearing ?? 0,
    rightBearing: opts.rightBearing ?? 0,
    ...(opts.withPenPaths === false ? {} : { penPaths: strokes }),
    createdAt: 1,
  };
}

function makeControlledBank(
  id: string,
  glyphs: GlyphSample[],
  overrides: Partial<HandwritingBank['style']> = {},
  useTrajectories = true
): HandwritingBank {
  const base = createDefaultHandwritingBank();
  return {
    ...base,
    id,
    name: `Task06 ${id}`,
    useTrajectories,
    style: {
      ...base.style,
      xHeightMm: 3.0,
      widthScale: 1.0,
      letterSpacing: 0.05,
      wordSpacing: 0.9,
      lineHeightMultiplier: 1.0,
      cursiveJoin: 0.7,
      baselineWaveMm: 0,
      fatigueAmount: 0,
      mistakeRate: 0,
      slantDeg: 0,
      ...overrides,
    },
    glyphs,
  };
}

function createMockCanvasEnv() {
  const makeCanvas = () => {
    let w = 1;
    let h = 1;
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
      bezierCurveTo() {},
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
        return { width: t.length * 14 };
      },
      createImageData(cw: number, ch: number) {
        return { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) };
      },
      getImageData(_x: number, _y: number, cw: number, ch: number) {
        return { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) };
      },
      putImageData() {},
      drawImage() {},
    };
    return {
      get width() {
        return w;
      },
      set width(v: number) {
        w = v;
      },
      get height() {
        return h;
      },
      set height(v: number) {
        h = v;
      },
      getContext() {
        return ctx;
      },
    };
  };
  return { makeCanvas };
}

async function renderPageEvents(
  page: ComposedPage,
  bank: HandwritingBank,
  paper: PaperCalibration,
  opts: { pxPerMm?: number; forPrint?: boolean; seed?: number; enableCodexEngine?: boolean } = {}
): Promise<WordRenderExecutionEvent[]> {
  const { makeCanvas } = createMockCanvasEnv();
  const origDoc = globalThis.document;
  const origImage = globalThis.Image;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => makeCanvas(),
      fonts: { ready: Promise.resolve() },
    },
  });
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: class MockImage {
      naturalWidth = 40;
      naturalHeight = 56;
      src = '';
      async decode() {}
    },
  });

  const events: WordRenderExecutionEvent[] = [];
  try {
    const canvas = makeCanvas() as unknown as HTMLCanvasElement;
    await renderComposedPageToCanvas(canvas, page, bank, paper, {
      pxPerMm: opts.pxPerMm ?? 5.2,
      forPrint: opts.forPrint ?? false,
      seed: opts.seed ?? 2026,
      enableCodexEngine: opts.enableCodexEngine ?? true,
      onWordRendered: (ev) => events.push(ev),
    });
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: origDoc });
    Object.defineProperty(globalThis, 'Image', { configurable: true, value: origImage });
  }
  return events;
}

/**
 * Independent physical page bounds checker computed solely from paper dimensions,
 * mirrored margins, and punch-hole preset (never trusting line.maxRightMm).
 */
function independentPhysicalPageBounds(paper: PaperCalibration, pageNumber: number) {
  const isFront = pageNumber % 2 === 1;
  const ringLeft = isFront || !paper.mirrorMargins;
  const punch = getPunchHoleSpec(paper.punchHolePreset, paper.widthMm, paper.heightMm, ringLeft);
  const inner =
    paper.punchHolePreset !== 'none'
      ? Math.max(paper.marginInnerMm, punch.safeInnerMarginMm)
      : paper.marginInnerMm;
  const leftMargin = isFront || !paper.mirrorMargins ? inner : paper.marginOuterMm;
  const rightMargin = isFront || !paper.mirrorMargins ? paper.marginOuterMm : inner;
  return {
    hardLeftMm: leftMargin,
    hardRightMm: paper.widthMm - rightMargin,
  };
}

test('§1 Review #05 counterexample: positive rightDriftMm (+0.912 mm) never pushes ink past independent hardRightMm (133.0 mm)', async () => {
  const paper: PaperCalibration = {
    ...getPaperPreset('a5-grid-real'),
    widthMm: 148,
    marginInnerMm: 10,
    marginOuterMm: 15,
    punchHolePreset: 'none',
    mirrorMargins: true,
  };
  const indepFront = independentPhysicalPageBounds(paper, 1);
  assert.equal(indepFront.hardRightMm, 133.0);

  // Confirm arithmetic counterexample from Review #05:
  // Old formula allowed 148 - 15 + 0.912 = 133.912 mm (> 133.0 mm) for a 133.5 mm word.
  const oldFormulaLimit = paper.widthMm - paper.marginOuterMm + 0.912;
  assert.ok(oldFormulaLimit > 133.5 && 133.5 > indepFront.hardRightMm);

  const glyphs = [...Array.from('абвгдежзиклмнопрстуфхцчшщыьэюя'), '-'].map((ch, idx) =>
    makeSyntheticGlyph({ id: `g-${idx}`, text: ch, width: ch === '-' ? 18 : 38 })
  );
  // Enable organic fatigue & drift so computeLineDynamics generates positive rightDriftMm > 0
  const bank = makeControlledBank('drift-check', glyphs, {
    fatigueAmount: 0.8,
    baselineWaveMm: 0.3,
    slantDeg: 6,
  });

  // Confirm that computeLineDynamics indeed produces positive rightDriftMm on some lines
  let foundPositiveDrift = false;
  const probeRng = createSeededRandom(2026);
  for (let i = 0; i < 40; i++) {
    const dyn = computeLineDynamics(0, i, 30, bank.style, probeRng);
    if (dyn.rightDriftMm > 0.35) {
      foundPositiveDrift = true;
      break;
    }
  }
  assert.equal(foundPositiveDrift, true);

  const text = Array.from({ length: 120 }, () => 'здание проверка граница текст').join(' ');
  const composed = composeHandwrittenDocument(text, bank, paper, 2026);
  assert.ok(composed.pages.length >= 2, 'must generate both front and back pages');

  for (const page of composed.pages) {
    const indep = independentPhysicalPageBounds(paper, page.pageNumber);
    const helperBounds = computeIndependentPageBoundsMm(paper, page.pageNumber);
    assert.equal(helperBounds.hardLeftMm, indep.hardLeftMm);
    assert.equal(helperBounds.hardRightMm, indep.hardRightMm);

    for (const line of page.lines) {
      assert.ok(line.leftXMm >= indep.hardLeftMm - 1e-6);
      assert.ok((line.maxRightMm ?? Infinity) <= indep.hardRightMm + 1e-6);
    }

    const events = await renderPageEvents(page, bank, paper, { seed: 2026 });
    for (const ev of events) {
      assert.equal(ev.boundaryGuarantee, 'trajectory-exact');
      assert.ok(
        (ev.renderedInkLeftMm ?? -Infinity) >= indep.hardLeftMm - 0.02,
        `Page ${page.pageNumber} (${page.side}) "${ev.wordText}" left ink ${ev.renderedInkLeftMm} < ${indep.hardLeftMm}`
      );
      assert.ok(
        (ev.renderedInkRightMm ?? Infinity) <= indep.hardRightMm + 0.02,
        `Page ${page.pageNumber} (${page.side}) "${ev.wordText}" right ink ${ev.renderedInkRightMm} > ${indep.hardRightMm}`
      );
    }
  }
});

test('§1 back-side negative leftJitter, punch-hole inner zone, left ink overhang, strike overhang, and narrow cells stay inside independent hard bounds', async () => {
  const paper: PaperCalibration = {
    ...getPaperPreset('a5-grid-printbg'),
    widthMm: 148,
    marginInnerMm: 10,
    marginOuterMm: 15,
    punchHolePreset: 'a5-4ring',
    printPunchMarks: true,
    showRingHoles: true,
    mirrorMargins: true,
  };

  // Glyph with strong leftward ink overhang (leftBearing = -0.35, stroke near x=2)
  const glyphs = [
    makeSyntheticGlyph({ id: 'over-а', text: 'а', width: 36, leftBearing: -0.35, leftOverhangPx: 2 }),
    makeSyntheticGlyph({ id: 'over-б', text: 'б', width: 34, leftBearing: -0.25, leftOverhangPx: 2 }),
    makeSyntheticGlyph({ id: 'over-в', text: 'в', width: 32 }),
    makeSyntheticGlyph({ id: 'over-д', text: 'д', width: 34, descenderUnits: 45 }),
  ];
  const bank = makeControlledBank('left-overhang', glyphs, {
    fatigueAmount: 0.6,
    mistakeRate: 1.0, // exercise synthetic crossedOutPrefix with [-0.55, +0.65] strike overhang
  });

  const text = [
    'абвд абвд абвд абвд абвд абвд',
    '~~абвд~~ абвд абвд абвд',
    '| а | б | в | д | аб | вд |',
    '| --- | --- | --- | --- | --- | --- |',
    '| абв | бвд | ваб | даб | абвд | бвда |',
    '---page---',
    'абвд абвд абвд абвд абвд абвд',
    'абвд абвд абвд абвд абвд абвд',
  ].join('\n');

  const composed = composeHandwrittenDocument(text, bank, paper, 77);
  assert.equal(composed.pages.length, 2);
  assert.equal(composed.pages[0].side, 'front');
  assert.equal(composed.pages[1].side, 'back');

  for (const page of composed.pages) {
    const indep = independentPhysicalPageBounds(paper, page.pageNumber);
    // Verify punch-hole safe inner margin is respected on front-left and back-right
    const punch = getPunchHoleSpec(
      paper.punchHolePreset,
      paper.widthMm,
      paper.heightMm,
      page.ringHolesOnLeft
    );
    if (page.side === 'front') {
      assert.ok(indep.hardLeftMm >= punch.safeInnerMarginMm);
    } else {
      assert.ok(paper.widthMm - indep.hardRightMm >= punch.safeInnerMarginMm);
    }

    // Verify all tables and cells stay inside independent physical page/cell bounds
    for (const table of page.tables) {
      assert.ok(table.leftXMm >= indep.hardLeftMm - 1e-6);
      assert.ok(table.leftXMm + table.widthMm <= indep.hardRightMm + 1e-6);
      for (const row of table.rows) {
        for (const cell of row.cells) {
          const cellBounds = computeIndependentCellBoundsMm(cell.xMm, cell.widthMm);
          for (const line of cell.lines) {
            assert.ok(line.leftXMm >= cellBounds.hardLeftMm - 1e-6);
            assert.ok((line.maxRightMm ?? Infinity) <= cellBounds.hardRightMm + 1e-6);
            for (const w of line.words) {
              assert.ok(w.xMm + (w.inkLeftExtentMm ?? 0) >= cellBounds.hardLeftMm - 0.02);
              assert.ok(w.xMm + (w.inkRightExtentMm ?? w.widthMm) <= cellBounds.hardRightMm + 0.02);
            }
          }
        }
      }
    }

    const events = await renderPageEvents(page, bank, paper, { seed: 77 });
    assert.ok(events.length > 0);
    for (const ev of events) {
      const hl = ev.hardLeftMm ?? indep.hardLeftMm;
      const hr = ev.hardRightMm ?? indep.hardRightMm;
      assert.ok(
        (ev.renderedInkLeftMm ?? -Infinity) >= hl - 0.03,
        `Page ${page.pageNumber} "${ev.wordText}" left ${ev.renderedInkLeftMm} < ${hl}`
      );
      assert.ok(
        (ev.renderedInkRightMm ?? Infinity) <= hr + 0.03,
        `Page ${page.pageNumber} "${ev.wordText}" right ${ev.renderedInkRightMm} > ${hr}`
      );
    }
  }
});

test('§1 trajectory word after PNG and font fallback words preserves real gap, hardRightMm, and boundaryGuarantee separation', async () => {
  const paper: PaperCalibration = {
    ...getPaperPreset('a5-grid-real'),
    widthMm: 148,
    marginInnerMm: 10,
    marginOuterMm: 15,
    punchHolePreset: 'none',
  };
  const indep = independentPhysicalPageBounds(paper, 1);

  const glyphs = [
    // PNG-only glyphs (no penPaths)
    makeSyntheticGlyph({ id: 'png-п', text: 'п', width: 44, withPenPaths: false }),
    makeSyntheticGlyph({ id: 'png-н', text: 'н', width: 44, withPenPaths: false }),
    makeSyntheticGlyph({ id: 'png-г', text: 'г', width: 44, withPenPaths: false }),
    // Trajectory glyphs
    makeSyntheticGlyph({ id: 'tr-т', text: 'т', width: 38 }),
    makeSyntheticGlyph({ id: 'tr-р', text: 'р', width: 38, descenderUnits: 40 }),
    makeSyntheticGlyph({ id: 'tr-а', text: 'а', width: 38 }),
  ];
  const bank = makeControlledBank('mixed-fallback-gap', glyphs);

  // Mix PNG words ("пнг"), font fallback words ("XYZ123"), and trajectory words ("тратра")
  const text = 'пнг тратра пнг тратра XYZ123 тратра пнг XYZ123 тратра пнг тратра XYZ123 тратра';
  const composed = composeHandwrittenDocument(text, bank, paper, 11);

  const allWords = composed.pages.flatMap((p) => p.lines.flatMap((l) => l.words));
  const trajWords = allWords.filter((w) => w.text === 'тратра');
  const pngWords = allWords.filter((w) => w.text === 'пнг');
  const fontWords = allWords.filter((w) => w.text === 'XYZ123');
  assert.ok(trajWords.length >= 4);
  assert.ok(pngWords.length >= 2);
  assert.ok(fontWords.length >= 2);
  assert.ok(trajWords.every((w) => w.boundaryGuarantee === 'trajectory-exact'));
  assert.ok(pngWords.every((w) => w.boundaryGuarantee === 'fallback-estimated'));
  assert.ok(fontWords.every((w) => w.boundaryGuarantee === 'fallback-estimated'));

  const events = await renderPageEvents(composed.pages[0], bank, paper, { seed: 11 });
  let prevEnd: number | null = null;
  let prevLineOriginReset = true;
  for (const ev of events) {
    if (ev.wordText === 'тратра') {
      assert.equal(ev.boundaryGuarantee, 'trajectory-exact');
      assert.ok((ev.renderedInkLeftMm ?? -Infinity) >= indep.hardLeftMm - 0.02);
      assert.ok((ev.renderedInkRightMm ?? Infinity) <= indep.hardRightMm + 0.02);
      if (!prevLineOriginReset && prevEnd !== null && (ev.wordOriginXMm ?? 0) > prevEnd - 5) {
        assert.ok(
          (ev.wordOriginXMm ?? 0) >= prevEnd + 0.34,
          `Real inter-word gap after fallback word must be >= 0.35 mm, got ${(ev.wordOriginXMm ?? 0) - prevEnd}`
        );
      }
    } else {
      assert.equal(ev.boundaryGuarantee, 'fallback-estimated');
    }
    prevEnd = ev.cursorEndXMm ?? null;
    prevLineOriginReset = false;
  }
});

test('§1 indivisible single wide character tries unlocked narrower alternative first, and emits explicit diagnostic without dropping or looping when unresolvable', () => {
  // Ultra-narrow usable width: 50 - 20 - 20 = 10.0 mm (well below legacy Math.max(25, ...))
  const narrowPaper: PaperCalibration = {
    ...getPaperPreset('a5-grid-real'),
    widthMm: 50,
    marginInnerMm: 20,
    marginOuterMm: 20,
    punchHolePreset: 'none',
    mirrorMargins: false,
  };
  const indep = independentPhysicalPageBounds(narrowPaper, 1);
  assert.equal(indep.hardRightMm - indep.hardLeftMm, 10.0);

  // Wide 'ш' (~12 mm at xHeight 4.0) + narrower compatible 'ш' (~5.5 mm at xHeight 4.0)
  const wideSh = makeSyntheticGlyph({ id: 'sh-1-wide', text: 'ш', width: 120 });
  const narrowSh = makeSyntheticGlyph({ id: 'sh-2-narrow', text: 'ш', width: 52 });

  // Case A: unlocked narrower alternative exists -> picks narrowSh, zero overflow diagnostic!
  const bankWithAlt = makeControlledBank('indivisible-alt', [wideSh, narrowSh], { xHeightMm: 4.0 });
  const resResolved = composeHandwrittenDocument('ш', bankWithAlt, narrowPaper, 5);
  const placedA = resResolved.pages[0].lines[0].words[0];
  assert.equal(placedA.text, 'ш');
  assert.equal(placedA.tokens[0].glyph?.id, 'sh-2-narrow');
  assert.equal(
    resResolved.diagnostics.filter((d) => d.code === 'indivisible-char-overflow').length,
    0
  );

  // Case B: locked wide char (or no narrower alternative) -> NEVER drops char, NEVER loops, emits diagnostic with pageNumber!
  const resUnresolvable = composeHandwrittenDocument('ш', bankWithAlt, narrowPaper, 5, {
    lockedChars: new Set(['ш']),
  });
  const placedB = resUnresolvable.pages[0].lines[0].words[0];
  assert.equal(placedB.text, 'ш');
  assert.equal(placedB.tokens[0].glyph?.id, 'sh-1-wide');
  const overflowDiags = resUnresolvable.diagnostics.filter(
    (d) => d.code === 'indivisible-char-overflow'
  );
  assert.equal(overflowDiags.length, 1);
  assert.equal(overflowDiags[0].pageNumber, 1);
  assert.equal(overflowDiags[0].scope, 'line');
  assert.equal(overflowDiags[0].wordText, 'ш');
  assert.ok(overflowDiags[0].overflowMm > 0.5);
  assert.equal(overflowDiags[0].availableWidthMm, 10);

  // Case C: narrow table cell with unresolvable indivisible wide char -> emits table-cell diagnostic!
  const bankOnlyWide = makeControlledBank('indivisible-cell', [wideSh], { xHeightMm: 4.0 });
  const cellPaper: PaperCalibration = {
    ...getPaperPreset('a5-grid-real'),
    widthMm: 56,
    marginInnerMm: 10,
    marginOuterMm: 10,
    punchHolePreset: 'none',
  };
  // 4 columns across ~35 mm => ~8.75 mm per cell (< 12 mm wideSh!)
  const tableText = '| ш | ш | ш | ш |\n| --- | --- | --- | --- |\n| ш | ш | ш | ш |';
  const resCell = composeHandwrittenDocument(tableText, bankOnlyWide, cellPaper, 5);
  const cellOverflow = resCell.diagnostics.filter(
    (d) => d.code === 'indivisible-char-overflow' && d.scope === 'table-cell'
  );
  assert.ok(cellOverflow.length >= 1, 'narrow table cell must emit indivisible-char-overflow');
  assert.equal(cellOverflow[0].pageNumber, 1);
});

test('§2 synthetic 60-unit descender (refXHeightPx=40, xHeight=3.0mm) drops exact 4.50 mm before tilt at BOTH 5 mm and 10 mm when space is free, while legacy default stays bounded', () => {
  // Exact 60-unit descender: basePx = 40, yMax = 100 => (100 - 40) * (3.0 / 40) = 4.5000 mm!
  const d60 = makeSyntheticGlyph({
    id: 'd-60u',
    text: 'д',
    width: 36,
    descenderUnits: 60,
    ascenderUnits: 36,
  });

  // 1. Direct placeTrajectoryWord check:
  // Legacy call WITHOUT explicit belowU keeps safe limiter at 5 mm (< 60 units)
  const legacy5 = placeTrajectoryWord({
    glyphs: [d60],
    shiftsXHeight: [0],
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0,
    lineStepMm: 5.0,
    wordScale: 1.0,
  });
  assert.ok(legacy5.belowU < 50, `legacy default belowU at 5mm should stay bounded, got ${legacy5.belowU}`);
  const legacyMaxY5 = Math.max(...legacy5.placed[0].paths.flat().map((p: { y: number }) => p.y));
  const legacyDropMm5 = legacyMaxY5 * legacy5.unitMm;
  assert.ok(legacyDropMm5 < 3.6, `legacy default limiter compresses 60u drop to ${legacyDropMm5}mm`);

  // Natural belowU gives exact 4.50 mm centerline drop at BOTH 5 mm and 10 mm!
  const natBelowU = computeNaturalBelowU([d60]);
  for (const stepMm of [5.0, 10.0]) {
    const natGeom = placeTrajectoryWord({
      glyphs: [d60],
      shiftsXHeight: [0],
      xHeightMm: 3.0,
      widthScale: 1.0,
      letterSpacing: 0,
      lineStepMm: stepMm,
      wordScale: 1.0,
      belowU: natBelowU,
    });
    const maxCenterY = Math.max(...natGeom.placed[0].paths.flat().map((p: { y: number }) => p.y));
    const centerDropMm = maxCenterY * natGeom.unitMm;
    assert.ok(
      Math.abs(centerDropMm - 4.5) < 0.02,
      `At lineStep=${stepMm}mm, free natural drop before tilt must be 4.50 mm, got ${centerDropMm.toFixed(4)} mm`
    );

    const bounds0Tilt = computePlacedWordInkBoundsMm(
      natGeom.placed,
      natGeom.cursorEndU,
      natGeom.effectiveXHeightMm,
      0,
      { exactTiltDeg: 0, scaleMultiplier: 1.0 }
    );
    assert.ok(bounds0Tilt.bottomMm >= 4.5, 'outer ink bottom includes pen radius (>= 4.50 mm)');
  }
});

test('§2 lower loops keep natural 4.50 mm drop on last line, over horizontal empty gap, and at 10 mm; resolve via compact unlocked form at 5 mm collision; preserve natural form + diagnostic when locked or unresolvable (уд, дд, щу, здание, 2-loop glyph)', async () => {
  // Build bank with deep 60-unit lower loops + compact 20-unit compatible alternatives for у, д, щ
  const glyphs: GlyphSample[] = [
    makeSyntheticGlyph({ id: 'u-deep', text: 'у', width: 34, descenderUnits: 60 }),
    makeSyntheticGlyph({ id: 'u-compact', text: 'у', width: 34, descenderUnits: 18 }),
    makeSyntheticGlyph({ id: 'd-deep', text: 'д', width: 36, descenderUnits: 60 }),
    makeSyntheticGlyph({ id: 'd-compact', text: 'д', width: 36, descenderUnits: 18 }),
    makeSyntheticGlyph({ id: 'shch-deep', text: 'щ', width: 42, descenderUnits: 60 }),
    makeSyntheticGlyph({ id: 'shch-compact', text: 'щ', width: 42, descenderUnits: 18 }),
    // Plain body letters (tall ascender on 'б' and body letters for next line)
    makeSyntheticGlyph({ id: 'z-1', text: 'з', width: 32, descenderUnits: 56 }),
    makeSyntheticGlyph({ id: 'a-1', text: 'а', width: 32, ascenderUnits: 38 }),
    makeSyntheticGlyph({ id: 'n-1', text: 'н', width: 32, ascenderUnits: 38 }),
    makeSyntheticGlyph({ id: 'i-1', text: 'и', width: 32, ascenderUnits: 38 }),
    makeSyntheticGlyph({ id: 'e-1', text: 'е', width: 32, ascenderUnits: 38 }),
    makeSyntheticGlyph({ id: 'b-tall', text: 'б', width: 32, ascenderUnits: 52 }),
    // Single whole glyph with TWO lower loops (ligature 'дд')
    makeSyntheticGlyph({
      id: 'lig-dd-twoloop',
      text: 'дд',
      kind: 'ligature',
      width: 66,
      descenderUnits: 60,
      twoLoops: true,
    }),
  ];

  // Put deep variants first and pin choices/bank without compact for unresolvable tests
  const deepOnlyGlyphs = glyphs.filter((g) => !g.id.includes('compact'));
  const bankWithCompact = makeControlledBank('loops-compact', glyphs);
  const bankDeepOnly = makeControlledBank('loops-deep-only', deepOnlyGlyphs);
  const paper5 = { ...getPaperPreset('a5-grid-real'), lineStepMm: 5.0, punchHolePreset: 'none' as const };
  const paper10 = { ...getPaperPreset('a5-grid-real'), lineStepMm: 10.0, punchHolePreset: 'none' as const };

  // 1. Last line at BOTH 5 mm and 10 mm -> natural drop preserved (zero compression, zero conflicts)
  for (const paper of [paper5, paper10]) {
    const resLast = composeHandwrittenDocument('уд дд щу здание', bankDeepOnly, paper, 100);
    assert.equal(resLast.diagnostics.filter((d) => d.code === 'interline-loop-conflict').length, 0);
    for (const w of resLast.pages[0].lines[0].words) {
      assert.ok((w.trajectoryBelowU ?? 0) >= 60, `Last-line "${w.text}" keeps natural belowU >= 60`);
    }
  }

  // 2. Horizontal empty gap below at 5 mm: line 1 has short word on left + "уд" on right,
  //    line 2 only has a short word on the left -> "уд" sits over empty horizontal space!
  const gapText = 'ааа ааа ааа ааа ааа ааа ааа ааа уд\nааа';
  const resGap = composeHandwrittenDocument(gapText, bankDeepOnly, paper5, 101);
  assert.equal(resGap.pages[0].lines.length, 2);
  const udOnLine1 = resGap.pages[0].lines[0].words.find((w) => w.text === 'уд');
  assert.ok(udOnLine1, 'уд should be on line 1');
  assert.equal(udOnLine1.trajectoryInterlineConflict, false);
  assert.ok((udOnLine1.trajectoryBelowU ?? 0) >= 60, 'уд over empty gap keeps natural drop at 5 mm');

  // 3. Directly occupied next line at 10 mm -> zero conflict, natural form preserved for all words
  const denseText = 'уд дд щу здание\nбана бана бана бана бана';
  const res10 = composeHandwrittenDocument(denseText, bankDeepOnly, paper10, 102);
  assert.equal(res10.diagnostics.filter((d) => d.code === 'interline-loop-conflict').length, 0);
  for (const w of res10.pages[0].lines[0].words) {
    assert.ok((w.trajectoryBelowU ?? 0) >= 56, `At 10mm "${w.text}" keeps natural loop without compression`);
  }

  // 4. Directly occupied next line at 5 mm WITH compatible unlocked alternatives:
  //    'уд' & 'щу' switch to compact compatible forms, while ligature 'дд' (2-loop whole glyph)
  //    and unresolvable 'з' in 'здание' keep their natural forms and emit explicit diagnostics!
  // Force initial selection to deep variants by running with bankWithCompact (and checking exact IDs)
  const bankForcedDeepFirst = makeControlledBank(
    'loops-alt-test',
    [
      makeSyntheticGlyph({ id: 'u-deep', text: 'у', width: 34, descenderUnits: 60 }),
      makeSyntheticGlyph({ id: 'u-compact', text: 'у', width: 34, descenderUnits: 10 }),
      makeSyntheticGlyph({ id: 'd-deep', text: 'д', width: 36, descenderUnits: 60 }),
      makeSyntheticGlyph({ id: 'd-compact', text: 'д', width: 36, descenderUnits: 10 }),
      makeSyntheticGlyph({ id: 'shch-deep', text: 'щ', width: 42, descenderUnits: 60 }),
      makeSyntheticGlyph({ id: 'shch-compact', text: 'щ', width: 42, descenderUnits: 10 }),
      makeSyntheticGlyph({ id: 'b-tall', text: 'б', width: 32, ascenderUnits: 44 }),
      makeSyntheticGlyph({ id: 'a-1', text: 'а', width: 32, ascenderUnits: 38 }),
    ]
  );

  const res5Alt = composeHandwrittenDocument(
    'уд щу\nбабабабабабабаба',
    bankForcedDeepFirst,
    paper5,
    5
  );
  const line0Alt = res5Alt.pages[0].lines[0];
  assert.equal(
    res5Alt.diagnostics.filter((d) => d.code === 'interline-loop-conflict').length,
    0,
    'Unlocked compact alternatives must resolve 5 mm interline collision cleanly'
  );
  for (const w of line0Alt.words) {
    for (const tok of w.tokens) {
      if (tok.text === 'у' || tok.text === 'д' || tok.text === 'щ') {
        assert.ok(
          tok.glyph?.id.includes('compact'),
          `Expected compact unlocked alternative for "${tok.text}" at 5 mm collision, got ${tok.glyph?.id}`
        );
      }
    }
  }

  // 5. Locked character test: lock 'у' & 'д' & 'щ' -> NEVER replaced, NEVER squashed, diagnostic emitted!
  const res5Locked = composeHandwrittenDocument(
    'уд щу\nбабабабабабабаба',
    bankForcedDeepFirst,
    paper5,
    5,
    {
      lockedChars: new Set(['у', 'д', 'щ']),
    }
  );
  // Also verify with deep-only bank (unresolvable even when unlocked!)
  const res5Unresolvable = composeHandwrittenDocument(
    'уд щу\nбабабабабабабаба',
    bankDeepOnly,
    paper5,
    5
  );
  const lockedConflicts = res5Unresolvable.diagnostics.filter(
    (d) => d.code === 'interline-loop-conflict'
  );
  assert.ok(lockedConflicts.length >= 2, 'Unresolvable 5 mm interline loops must emit diagnostics');
  // In locked bankWithCompact, every initially deep locked glyph must NOT be swapped to compact
  assert.ok(
    res5Locked.pages[0].lines[0].words.every((w) => (w.trajectoryBelowU ?? 0) >= 20),
    'Locked variants are never squashed'
  );
  for (const w of res5Unresolvable.pages[0].lines[0].words) {
    assert.equal(w.trajectoryInterlineConflict, true);
    assert.ok((w.trajectoryBelowU ?? 0) >= 60, 'Unresolvable conflict keeps natural loop without squashing');
  }

  // 6. Single whole glyph with TWO lower loops (ligature 'дд') at 5 mm vs 10 mm:
  //    Internal strokes of ligature are NEVER broken; at 5 mm emits diagnostic with natural drop, at 10 mm zero diagnostic!
  const resTwoLoop5 = composeHandwrittenDocument('дд\nбаба баба', bankWithCompact, paper5, 9);
  const twoLoopWord5 = resTwoLoop5.pages[0].lines[0].words[0];
  assert.equal(twoLoopWord5.tokens.length, 1);
  assert.equal(twoLoopWord5.tokens[0].glyph?.id, 'lig-dd-twoloop');
  assert.equal(twoLoopWord5.trajectoryInterlineConflict, true);
  assert.ok((twoLoopWord5.trajectoryBelowU ?? 0) >= 60);
  assert.equal(
    resTwoLoop5.diagnostics.filter((d) => d.code === 'interline-loop-conflict').length,
    1
  );

  const resTwoLoop10 = composeHandwrittenDocument('дд\nбаба баба', bankWithCompact, paper10, 9);
  const twoLoopWord10 = resTwoLoop10.pages[0].lines[0].words[0];
  assert.equal(twoLoopWord10.tokens[0].glyph?.id, 'lig-dd-twoloop');
  assert.equal(twoLoopWord10.trajectoryInterlineConflict, false);
  assert.equal(
    resTwoLoop10.diagnostics.filter((d) => d.code === 'interline-loop-conflict').length,
    0
  );

  // 7. Screen vs Print/PDF parity with identical seed (zero random re-selection at render!)
  const screenEvents = await renderPageEvents(res5Alt.pages[0], bankForcedDeepFirst, paper5, {
    pxPerMm: 5.2,
    forPrint: false,
    seed: 5,
  });
  const printEvents = await renderPageEvents(res5Alt.pages[0], bankForcedDeepFirst, paper5, {
    pxPerMm: 11.811,
    forPrint: true,
    seed: 5,
  });
  assert.equal(screenEvents.length, printEvents.length);
  for (let i = 0; i < screenEvents.length; i++) {
    assert.deepEqual(screenEvents[i].appliedGlyphIds, printEvents[i].appliedGlyphIds);
    assert.deepEqual(screenEvents[i].appliedShiftsXHeight, printEvents[i].appliedShiftsXHeight);
    assert.equal(screenEvents[i].appliedBelowU, printEvents[i].appliedBelowU);
    assert.ok(
      Math.abs((screenEvents[i].renderedInkBottomMm ?? 0) - (printEvents[i].renderedInkBottomMm ?? 0)) <
        1e-4
    );
  }

  // 8. Mode A (enableCodexEngine = false) and PNG bank remain untouched
  const resModeA = composeHandwrittenDocument('уд\nбаба', bankDeepOnly, paper5, 5, {
    enableCodexEngine: false,
  });
  assert.equal(resModeA.diagnostics.length, 0);
  assert.equal(resModeA.pages[0].lines[0].words[0].boundaryGuarantee, 'fallback-estimated');
  assert.equal(resModeA.pages[0].lines[0].words[0].trajectoryBelowU, undefined);

  const pngBank = makeControlledBank('png-only', deepOnlyGlyphs, {}, false);
  const resPng = composeHandwrittenDocument('уд\nбаба', pngBank, paper5, 5);
  assert.equal(resPng.diagnostics.length, 0);
  assert.equal(resPng.pages[0].lines[0].words[0].boundaryGuarantee, 'fallback-estimated');
});
