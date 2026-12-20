import test from 'node:test';
import assert from 'node:assert/strict';
import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import { getPaperPreset } from '../layout-engine/paperPresets';
import {
  composeHandwrittenDocument,
  computeIndependentCellBoundsMm,
  computeIndependentPageBoundsMm,
  type ComposedLine,
  type ComposedPage,
} from '../layout-engine/pageComposer';
import {
  renderComposedPageToCanvas,
  type WordRenderExecutionEvent,
} from './sheetRenderer';
import {
  buildWordWorldGeometryMm,
  resolveInterlineLoopsForLines,
  STRIKE_RIGHT_OVERHANG_MM,
} from './interlineLoops';
import {
  computeNaturalBelowU,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
} from './trajectorySpacing';
import { plan, supported } from './penMotion.js';

const TINY_PNG = 'data:image/png;base64,AA==';

/** Densifies coarse quarter-pixel waypoints so every step <= 10 qpx and stays strictly within [0, 4*w) x [0, 4*h). */
function densifyStroke(
  waypoints: readonly number[][],
  width: number,
  height: number,
  maxStep = 10
): [number, number, number, number][] {
  const maxX = 4 * width - 1;
  const maxY = 4 * height - 1;
  const clampPt = (p: readonly number[]): [number, number, number, number] => [
    Math.max(1, Math.min(maxX, Math.round(p[0]))),
    Math.max(1, Math.min(maxY, Math.round(p[1]))),
    Math.max(1, Math.min(16, Math.round(p[2]))),
    Math.max(0, Math.min(255, Math.round(p[3]))),
  ];
  const out: [number, number, number, number][] = [];
  for (let i = 0; i < waypoints.length; i++) {
    const cur = clampPt(waypoints[i]);
    if (out.length === 0) {
      out.push(cur);
      continue;
    }
    const prev = out[out.length - 1];
    const dist = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
    const steps = Math.max(1, Math.ceil(dist / maxStep));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push(
        clampPt([
          prev[0] + (cur[0] - prev[0]) * t,
          prev[1] + (cur[1] - prev[1]) * t,
          prev[2] + (cur[2] - prev[2]) * t,
          prev[3] + (cur[3] - prev[3]) * t,
        ])
      );
    }
  }
  return out;
}

function makeGlyph(params: {
  id: string;
  text: string;
  width?: number;
  height?: number;
  refXHeightPx?: number;
  baselineRatio?: number;
  leftBearing?: number;
  rightBearing?: number;
  penPaths?: number[][][];
}): GlyphSample {
  const width = params.width ?? 40;
  const height = params.height ?? 100;
  const refXHeightPx = params.refXHeightPx ?? 40;
  const baselineRatio = params.baselineRatio ?? 0.5;
  const base4 = height * baselineRatio * 4;
  const defaultPaths = [
    [
      [20, base4 - 120, 6, 210],
      [20, base4 - 10, 6, 210],
      [width * 4 - 20, base4 - 10, 6, 210],
      [width * 4 - 20, base4 - 120, 6, 210],
    ],
  ];
  const rawPaths = params.penPaths ?? defaultPaths;
  const penPaths = rawPaths.map((stroke) => densifyStroke(stroke, width, height));
  const glyph: GlyphSample = {
    id: params.id,
    text: params.text,
    kind: 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width,
    height,
    baselineRatio,
    refXHeightPx,
    leftBearing: params.leftBearing ?? 0,
    rightBearing: params.rightBearing ?? 0,
    createdAt: 0,
    penPaths,
  };
  assert.ok(supported(glyph), `synthetic glyph ${params.id} must satisfy penMotion.supported()`);
  return glyph;
}

/** Creates a Russian glyph with a specified descender depth in xHeight units (40u = 1 xHeight) and ascender height */
function makeLoopGlyph(params: {
  id: string;
  text: string;
  widthU?: number;
  descenderU?: number;
  ascenderU?: number;
  leftOverhangU?: number;
  rightBearing?: number;
  penRadiusU?: number;
  exitY4Delta?: number;
  entryY4Delta?: number;
}): GlyphSample {
  const widthU = params.widthU ?? 36;
  const descU = params.descenderU ?? 0;
  const ascU = params.ascenderU ?? 40;
  const leftOverhangU = params.leftOverhangU ?? 0;
  const penR4 = (params.penRadiusU ?? 1.6) * 4;
  const topPad = Math.max(50, ascU + 12);
  const bottomPad = Math.max(20, descU + 12);
  const height = Math.ceil(topPad + bottomPad);
  const baselineRatio = topPad / height;
  const base4 = height * baselineRatio * 4;
  const w4 = widthU * 4;
  const leftX4 = Math.max(4, (4 - leftOverhangU) * 4);
  const entryY = base4 - 110 + (params.entryY4Delta ?? 0);
  const exitY = base4 - 40 + (params.exitY4Delta ?? 0);

  const pts: number[][] = [
    [leftX4, entryY, penR4, 220],
    [w4 * 0.25, base4 - ascU * 4, penR4, 220],
    [w4 * 0.72, base4 - 120, penR4, 220],
    [w4 * 0.72, base4 - 10, penR4, 220],
  ];
  if (descU > 0) {
    pts.push(
      [w4 * 0.65, base4 + descU * 4, penR4, 220],
      [w4 * 0.35, base4 + descU * 4, penR4, 220],
      [w4 * 0.55, base4 + descU * 2, penR4, 220]
    );
  }
  pts.push([w4 - 16, exitY, penR4, 220]);

  return makeGlyph({
    id: params.id,
    text: params.text,
    width: widthU,
    height,
    refXHeightPx: 40,
    baselineRatio,
    leftBearing: leftOverhangU > 0 ? -leftOverhangU / 40 : 0,
    rightBearing: params.rightBearing ?? 0,
    penPaths: [pts],
  });
}

function makeBank(glyphs: GlyphSample[], overrides: Partial<HandwritingBank['style']> = {}): HandwritingBank {
  const base = createDefaultHandwritingBank();
  return {
    ...base,
    id: 'task07-test-bank',
    name: 'Task07 Test Bank',
    useTrajectories: true,
    glyphs,
    style: {
      ...base.style,
      xHeightMm: 3.0,
      lineHeightMultiplier: 1.0,
      slantDeg: 0,
      baselineWaveMm: 0,
      fatigueAmount: 0,
      mistakeRate: 0,
      cursiveJoin: 0.75,
      wordSpacing: 1.15,
      letterSpacing: 0.04,
      ...overrides,
    },
  };
}

interface ClipBoxPx {
  x: number;
  y: number;
  w: number;
  h: number;
}

function createTrackingCanvasMock(opts: {
  measureTextWidthPx?: (text: string) => number;
} = {}) {
  const clips: ClipBoxPx[] = [];
  let pendingRect: ClipBoxPx | null = null;
  let clipCount = 0;

  const ctx = {
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    globalAlpha: 1,
    font: '16px sans-serif',
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    transform() {},
    scale() {},
    beginPath() {
      pendingRect = null;
    },
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    bezierCurveTo() {},
    arc() {},
    ellipse() {},
    rect(x: number, y: number, w: number, h: number) {
      pendingRect = { x, y, w, h };
    },
    roundRect() {},
    clip() {
      clipCount++;
      if (pendingRect) {
        clips.push({ ...pendingRect });
      }
    },
    fill() {},
    stroke() {},
    fillRect() {},
    strokeRect() {},
    clearRect() {},
    fillText() {},
    strokeText() {},
    drawImage() {},
    createImageData(w: number, h: number) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData() {},
    setLineDash() {},
    measureText(text: string) {
      const w = opts.measureTextWidthPx ? opts.measureTextWidthPx(text) : text.length * 14;
      return { width: w };
    },
  };

  const canvas = {
    width: 100,
    height: 100,
    getContext() {
      return ctx;
    },
  } as unknown as HTMLCanvasElement;

  return {
    canvas,
    clips,
    getClipCount: () => clipCount,
    async withMockDocument<T>(fn: () => Promise<T>): Promise<T> {
      const origDoc = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = {
        createElement: (tag: string) =>
          tag === 'canvas' ? createTrackingCanvasMock(opts).canvas : {},
      };
      try {
        return await fn();
      } finally {
        if (origDoc === undefined) {
          delete (globalThis as { document?: unknown }).document;
        } else {
          (globalThis as { document?: unknown }).document = origDoc;
        }
      }
    },
  };
}

test('Task #07 §1.1: Review #06 60-unit table-cell descender never clips at actual canvas clip (3.96+ mm vs old 2.90 mm)', async () => {
  // Exact Review #06 counterexample: xHeight = 3.0 mm -> normal cell xHeight = 0.88 * 3.0 = 2.64 mm.
  // A 60-unit descender + 1.6u pen radius drops 61.6 * 2.64 / 40 = 4.0656 mm below baseline.
  // Legacy height = 1.6 + 3.0*1.25 + 1.6 = 6.95 mm, firstBaseline = +4.45 mm, clip ended at +7.35 mm -> only 2.90 mm room (clipped 1.16+ mm!).
  const deepD = makeLoopGlyph({ id: 'd-deep60', text: 'д', descenderU: 60, ascenderU: 40, penRadiusU: 1.6 });
  const plainA = makeLoopGlyph({ id: 'a-1', text: 'а', descenderU: 0, ascenderU: 40 });
  const bank = makeBank([deepD, plainA]);
  const paper = getPaperPreset('a5-grid-printbg');
  paper.lineStepMm = 5;

  const docText = '| Заголовок | Значение |\n| --- | --- |\n| да | д_д |\n';
  const composed = composeHandwrittenDocument(docText, bank, paper, 2026);
  const page = composed.pages[0];
  assert.equal(page.tables.length, 1);
  const dataRow = page.tables[0].rows[1];
  assert.ok(dataRow && !dataRow.isHeader);

  // Legacy formula would have given 6.95 mm -> clip bottom at rowTop + 7.35 mm -> FAILS!
  const legacyHeightMm = 1.6 + 3.0 * 1.25 + 1.6;
  const legacyClipBottomMm = dataRow.topYMm + legacyHeightMm + 0.4;

  // Render through sheetRenderer with clip-tracking canvas mock
  const pxPerMm = 6;
  const mock = createTrackingCanvasMock();
  const events: WordRenderExecutionEvent[] = [];
  await mock.withMockDocument(() =>
    renderComposedPageToCanvas(mock.canvas, page, bank, paper, {
      pxPerMm,
      forPrint: false,
      seed: 2026,
      enableCodexEngine: true,
      onWordRendered: (ev) => events.push(ev),
    })
  );

  // Cell-neighbor clip protection MUST remain active!
  assert.ok(mock.getClipCount() >= 4, 'table cell canvas clip protection must remain active');

  // Verify the data row's deep descender & subscript words
  const deepEvents = events.filter((ev) => ev.wordText.includes('д') && ev.invokedInk);
  assert.ok(deepEvents.length >= 2, 'must render deep descender trajectory words in table');

  // Prove the counterexample detector catches legacy 6.95 mm clip
  const worstWorldBottomMm = Math.max(
    ...deepEvents.map((ev) => ev.renderedInkWorldBottomMm ?? -Infinity)
  );
  const worstWorldTopMm = Math.min(
    ...deepEvents.map((ev) => ev.renderedInkWorldTopMm ?? Infinity)
  );
  assert.ok(
    worstWorldBottomMm > legacyClipBottomMm + 0.9,
    `counterexample must prove legacy 6.95 mm row clipped loop (worldBottom=${worstWorldBottomMm.toFixed(3)} vs legacyClip=${legacyClipBottomMm.toFixed(3)})`
  );

  // Verify NEW final-geometry row height strictly contains BOTH top and bottom ink (with pen radius & sub)
  assert.ok(
    dataRow.heightMm > legacyHeightMm + 2.0,
    `row height must expand from final geometry (got ${dataRow.heightMm.toFixed(3)} mm vs legacy ${legacyHeightMm.toFixed(3)} mm)`
  );
  assert.ok(
    worstWorldTopMm >= dataRow.topYMm + 0.45,
    `top ink (${worstWorldTopMm.toFixed(3)}) must stay cleanly below row top (${dataRow.topYMm.toFixed(3)})`
  );
  assert.ok(
    worstWorldBottomMm <= dataRow.topYMm + dataRow.heightMm - 0.75,
    `bottom loop tip with pen radius (${worstWorldBottomMm.toFixed(3)}) must stay cleanly above row bottom (${(dataRow.topYMm + dataRow.heightMm).toFixed(3)})`
  );

  // Check against the actual recorded canvas clip box for the data row's cells
  const dataRowClips = mock.clips.slice(-2);
  for (const c of dataRowClips) {
    const clipTopMm = c.y / pxPerMm;
    const clipBottomMm = (c.y + c.h) / pxPerMm;
    assert.ok(
      worstWorldBottomMm <= clipBottomMm - 1.0,
      `bottom loop tip (${worstWorldBottomMm.toFixed(3)}) must fit strictly inside actual canvas clip (${clipBottomMm.toFixed(3)})`
    );
    assert.ok(
      worstWorldTopMm >= clipTopMm + 0.7,
      `top ink (${worstWorldTopMm.toFixed(3)}) must fit strictly inside actual canvas clip (${clipTopMm.toFixed(3)})`
    );
  }

  // Zero output-bounds-overflow diagnostics on this fitting table
  assert.equal(
    composed.diagnostics.filter((d) => d.code === 'output-bounds-overflow').length,
    0,
    'expanded fitting table row must produce 0 output-bounds-overflow diagnostics'
  );
});

test('Task #07 §1.2: unified cellLineStepMm matches identically between plan and sheetRenderer at 5 mm and 10 mm (no hardcoded 4.6)', async () => {
  // Tall ascender = 95 units -> at 5 mm (cellStep = 4.6 mm -> aboveU = 68.8) it is capped by aboveU,
  // whereas at 10 mm (cellStep = 9.2 mm -> aboveU = 115.70) it preserves its full 95-unit ascender!
  const tallB = makeLoopGlyph({ id: 'b-tall95', text: 'б', descenderU: 0, ascenderU: 95 });
  const plainA = makeLoopGlyph({ id: 'a-1', text: 'а', descenderU: 0, ascenderU: 40 });
  const bank = makeBank([tallB, plainA]);
  const docText = '| Кол |\n| --- |\n| ба |\n';

  const runAtStep = async (stepMm: number) => {
    const paper = getPaperPreset('a5-grid-printbg');
    paper.lineStepMm = stepMm;
    const composed = composeHandwrittenDocument(docText, bank, paper, 2026);
    const page = composed.pages[0];
    const table = page.tables[0];
    const dataRow = table.rows[1];
    const line = dataRow.cells[0].lines[0];
    const word = line.words[0];

    const expectedCellStep = Math.max(4.4, stepMm * 0.92);
    assert.ok(
      Math.abs((table.cellLineStepMm ?? 0) - expectedCellStep) < 1e-6,
      `table.cellLineStepMm must equal ${expectedCellStep}`
    );
    assert.ok(
      Math.abs((line.lineStepMm ?? 0) - expectedCellStep) < 1e-6,
      `cellLine.lineStepMm must equal ${expectedCellStep}`
    );

    const plannedGeom = buildWordWorldGeometryMm({
      word,
      line,
      bank,
      baseXHeightMm: bank.style.xHeightMm * 0.88,
      lineStepMm: expectedCellStep,
      inTableCell: true,
    });

    const mock = createTrackingCanvasMock();
    const events: WordRenderExecutionEvent[] = [];
    await mock.withMockDocument(() =>
      renderComposedPageToCanvas(mock.canvas, page, bank, paper, {
        pxPerMm: 6,
        forPrint: false,
        seed: 2026,
        enableCodexEngine: true,
        onWordRendered: (ev) => events.push(ev),
      })
    );

    const baEvent = events.find((e) => e.wordText === 'ба');
    assert.ok(baEvent, 'must render word ба in table');
    assert.ok(
      Math.abs((baEvent.appliedLineStepMm ?? 0) - expectedCellStep) < 1e-6,
      `sheetRenderer must pass unified cellLineStepMm=${expectedCellStep}, got ${baEvent.appliedLineStepMm}`
    );
    assert.ok(
      Math.abs((baEvent.renderedInkWorldTopMm ?? 0) - plannedGeom.minY) < 0.02,
      `rendered top (${baEvent.renderedInkWorldTopMm?.toFixed(3)}) must match planned top (${plannedGeom.minY.toFixed(3)}) at ${stepMm} mm`
    );
    return {
      ascenderHeightMm: -(baEvent.renderedInkTopMm ?? 0),
      rowHeightMm: dataRow.heightMm,
      appliedStep: baEvent.appliedLineStepMm!,
    };
  };

  const at5 = await runAtStep(5);
  const at10 = await runAtStep(10);

  assert.equal(Number(at5.appliedStep.toFixed(2)), 4.6);
  assert.equal(Number(at10.appliedStep.toFixed(2)), 9.2);
  assert.ok(
    at10.ascenderHeightMm > at5.ascenderHeightMm + 1.0,
    `10 mm cell step must allow taller natural ascender than 5 mm (10mm=${at10.ascenderHeightMm.toFixed(2)} mm vs 5mm=${at5.ascenderHeightMm.toFixed(2)} mm)`
  );
});

test('Task #07 §1.3: problem table row moving from page 1 to page 2 repeats header, respects mirrored bounds, and NEVER leaks diagnostics onto page 1', () => {
  // Create a very wide indivisible 'ш' glyph (~59 mm wide in narrow col 1 -> triggers indivisible-char-overflow)
  const hugeSh = makeLoopGlyph({ id: 'sh-huge', text: 'ш', widthU: 900, descenderU: 45, ascenderU: 40 });
  const plainA = makeLoopGlyph({ id: 'a-1', text: 'а', widthU: 28, descenderU: 0, ascenderU: 40 });
  const bank = makeBank([hugeSh, plainA]);

  const paper = getPaperPreset('a5-ring-grid');
  paper.mirrorMargins = true;
  paper.punchHolePreset = 'a5-4ring';
  paper.lineStepMm = 5;

  // Fill page 1 almost to the bottom so the problem row MUST move to page 2 (back side!)
  const fillerLines = Array.from({ length: 34 }, (_, i) => `ааа ааа ${i + 1}`).join('\n');
  const docText = `${fillerLines}\n\n| а | ааааааааааааааааа | ааааааааааааааааа |\n| --- | --- | --- |\n| а | а | а |\n| а | а | а |\n| ш | а | а |\n`;

  const composed = composeHandwrittenDocument(docText, bank, paper, 2026);
  assert.ok(composed.pages.length >= 2, `table must split onto page 2, got ${composed.pages.length} pages`);

  const page2 = composed.pages[1];
  assert.equal(page2.side, 'back');
  assert.ok(page2.tables.length >= 1, 'page 2 must contain continued table');

  const p2Table = page2.tables[0];
  assert.equal(p2Table.rows[0].isHeader, true, 'header row must be repeated on page 2');

  // Verify mirrored back-side + punch-hole bounds on page 2
  const p2Bounds = computeIndependentPageBoundsMm(paper, 2);
  assert.ok(
    p2Table.leftXMm >= p2Bounds.hardLeftMm - 1e-6,
    `page 2 table left (${p2Table.leftXMm}) must respect mirrored hardLeft (${p2Bounds.hardLeftMm})`
  );
  assert.ok(
    p2Table.leftXMm + p2Table.widthMm <= p2Bounds.hardRightMm + 1e-6,
    `page 2 table right (${p2Table.leftXMm + p2Table.widthMm}) must respect mirrored punch-hole hardRight (${p2Bounds.hardRightMm})`
  );

  // CRITICAL: ZERO leaked diagnostics on page 1 for the moved 'ш' row!
  const shDiagsPage1 = composed.diagnostics.filter(
    (d) => d.pageNumber === 1 && d.wordText === 'ш'
  );
  const shDiagsPage2 = composed.diagnostics.filter(
    (d) => d.pageNumber === 2 && d.wordText === 'ш' && d.code === 'indivisible-char-overflow'
  );
  assert.equal(shDiagsPage1.length, 0, 'discarded pre-layout on page 1 must NEVER leak diagnostics');
  assert.equal(shDiagsPage2.length, 1, 'moved problem row must emit exactly 1 diagnostic on page 2');
});

test('Task #07 §1.4: row taller than usable page terminates finitely with explicit output-bounds-overflow (separated from interline-loop-conflict)', () => {
  const plainA = makeLoopGlyph({ id: 'a-1', text: 'а', widthU: 34, descenderU: 0, ascenderU: 40 });
  const deepD = makeLoopGlyph({ id: 'd-deep', text: 'д', widthU: 34, descenderU: 75, ascenderU: 40 });
  const bank = makeBank([plainA, deepD]);
  const paper = getPaperPreset('a5-grid-printbg');
  paper.lineStepMm = 5;

  // 1) One gigantic row containing ~650 words in a narrow column -> taller than A5 usable page height (~186 mm)
  const hugeCell = Array.from({ length: 650 }, () => 'ааа').join(' ');
  const tableDoc = `| К1 | К2 |\n| --- | --- |\n| ${hugeCell} | ${hugeCell} |\n`;
  const composedTable = composeHandwrittenDocument(tableDoc, bank, paper, 2026);
  assert.ok(composedTable.pages.length <= 3, 'oversized row must terminate finitely without infinite loop');
  const boundsOverflow = composedTable.diagnostics.filter(
    (d) => d.code === 'output-bounds-overflow'
  );
  assert.ok(boundsOverflow.length >= 1, 'oversized row must emit explicit output-bounds-overflow');
  assert.equal(boundsOverflow[0].reason, 'row-taller-than-page');
  assert.ok(boundsOverflow[0].pageNumber >= 1);
  assert.ok(boundsOverflow[0].overflowMm > 1);

  // 2) Body last-line deep descender exceeding containerBottomMm emits output-bounds-overflow, NOT interline-loop-conflict
  const tightPaper = getPaperPreset('a5-grid-printbg');
  tightPaper.heightMm = 50;
  tightPaper.marginTopMm = 10;
  tightPaper.marginBottomMm = 10; // usable = 30 mm -> containerBottomMm = 40 mm; lineIdx=6 -> baseline = 40 mm -> descender drops below 40 mm!
  tightPaper.lineStepMm = 5;
  const bodyLines = Array.from({ length: 7 }, (_, i) => (i === 6 ? 'дд' : 'аа')).join('\n');
  const composedBody = composeHandwrittenDocument(bodyLines, bank, tightPaper, 2026);
  const bodyBounds = composedBody.diagnostics.filter((d) => d.code === 'output-bounds-overflow');
  const bodyInterline = composedBody.diagnostics.filter((d) => d.code === 'interline-loop-conflict');
  assert.ok(
    bodyBounds.length >= 1,
    'last-line deep descender past containerBottomMm must emit output-bounds-overflow'
  );
  assert.equal(bodyBounds[0].reason, 'bottom-edge-overflow');
  assert.equal(
    bodyInterline.length,
    0,
    'bottom-edge overflow on last line must NOT be misclassified as interline-loop-conflict'
  );
});

test('Task #07 §2: post-font/PNG real start, negative left overhang (-0.5 mm), and explicit overflow telemetry on Review #06 P1 counterexample', async () => {
  // Glyph with negative left overhang (-0.5 mm at xHeight 3.0 mm -> -6.67u left overhang)
  const overhangG = makeLoopGlyph({
    id: 'a-overhang',
    text: 'а',
    widthU: 40,
    descenderU: 0,
    ascenderU: 40,
    leftOverhangU: 6, // (1 - 6 - 1.6)u * 3/40 = -0.495 mm ~= -0.50 mm left overhang!
  });
  const normalB = makeLoopGlyph({ id: 'b-1', text: 'б', widthU: 40, descenderU: 0, ascenderU: 40 });
  // PNG-only glyph with negative rightBearing (visual sprite extends past cursor advance!)
  const pngWideZ: GlyphSample = {
    id: 'z-png',
    text: 'з',
    kind: 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width: 60,
    height: 80,
    baselineRatio: 0.65,
    refXHeightPx: 40,
    leftBearing: 0,
    rightBearing: -0.45, // sprite visually overhangs 0.45*xHeight past cursor advance!
    createdAt: 0,
  };

  // A) With measureFallbackTextWidthMm: wide fallback font word + tight trailing trajectory word wraps BEFORE render
  const bankMixed = makeBank([overhangG, normalB, pngWideZ]);
  const narrowPaper = getPaperPreset('a5-grid-printbg');
  narrowPaper.widthMm = 60;
  narrowPaper.marginInnerMm = 10;
  narrowPaper.marginOuterMm = 10; // usable width = 40 mm, hardRight = 50 mm

  const docWithMeasurer = composeHandwrittenDocument('QQQQQQ абаб', bankMixed, narrowPaper, 2026, {
    measureFallbackTextWidthMm: ({ text }) => text.length * 4.6, // 6*4.6 = 27.6 mm (much wider than heuristic!)
  });
  const linesWithMeasurer = docWithMeasurer.pages[0].lines;
  assert.ok(
    linesWithMeasurer.length >= 2,
    'real fallback width measurer must wrap tight trailing trajectory word BEFORE render'
  );
  const pBounds = computeIndependentPageBoundsMm(narrowPaper, 1);
  for (const ln of linesWithMeasurer) {
    for (const w of ln.words) {
      if (w.boundaryGuarantee === 'trajectory-exact') {
        assert.ok(
          w.xMm + (w.inkRightExtentMm ?? w.widthMm) <= pBounds.hardRightMm + 1e-4,
          'wrapped trajectory word must fit strictly within hardRightMm'
        );
      }
    }
  }

  // B) PNG negative rightBearing + trailing trajectory word with negative left overhang:
  // verify composeHandwrittenDocument keeps true ink-to-ink gap >= 0.35 mm OR wraps cleanly!
  const docPngOverhang = composeHandwrittenDocument('ззззз абаб', bankMixed, narrowPaper, 2026);
  for (const ln of docPngOverhang.pages[0].lines) {
    for (let i = 1; i < ln.words.length; i++) {
      const prev = ln.words[i - 1];
      const cur = ln.words[i];
      const prevInkRight = prev.xMm + Math.max(prev.widthMm, prev.inkRightExtentMm ?? prev.widthMm);
      const curInkLeft = cur.xMm + (cur.inkLeftExtentMm ?? 0);
      assert.ok(
        curInkLeft - prevInkRight >= 0.349,
        `compose must enforce >= 0.35 mm ink-to-ink gap after PNG overhang (got ${(curInkLeft - prevInkRight).toFixed(3)} mm)`
      );
    }
  }

  // C) Exact Review #06 P1 counterexample at render time:
  // planned word 1 ('аб') at xMm = 128 mm, hardRightMm = 133 mm, real inkRightExtentMm ~= 5.0 mm, inkLeftExtentMm ~= -0.50 mm;
  // preceding fallback font word actually renders up to 128.0 mm at render time!
  const bankC = makeBank([overhangG, normalB]);
  const paperC = getPaperPreset('a5-grid-printbg');
  const pxPerMm = 6;
  const trajTokens: MatchedToken[] = [
    { text: 'а', kind: 'char', position: 'start', glyph: overhangG },
    { text: 'б', kind: 'char', position: 'end', glyph: normalB },
  ];
  const fallbackTokens: MatchedToken[] = [{ text: 'Q', kind: 'char', position: 'any', glyph: null }];
  const placedC = placeTrajectoryWord({
    glyphs: [overhangG, normalB],
    shiftsXHeight: [0, 0],
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
    belowU: computeNaturalBelowU([overhangG, normalB]),
  });
  const routeC = plan(placedC.placed, bankC.style.cursiveJoin);
  let routeMinXMm = Infinity;
  let routeMaxXMm = -Infinity;
  for (const run of routeC.runs) {
    for (const pt of run) {
      const rMm = (pt.r ?? 0) * placedC.unitMm;
      const xMm = pt.x * placedC.unitMm;
      if (xMm - rMm < routeMinXMm) routeMinXMm = xMm - rMm;
      if (xMm + rMm > routeMaxXMm) routeMaxXMm = xMm + rMm;
    }
  }

  const syntheticLine: ComposedLine = {
    lineIndex: 0,
    blockKind: 'paragraph',
    baselineYMm: 25,
    lineStepMm: 5,
    leftXMm: 100,
    hardLeftMm: 100,
    hardRightMm: 133,
    maxRightMm: 133,
    words: [
      {
        text: 'Q',
        style: 'normal',
        xMm: 100,
        widthMm: 24, // underestimated at compose time
        inkLeftExtentMm: 0,
        inkRightExtentMm: 24,
        boundaryGuarantee: 'fallback-estimated',
        tokens: fallbackTokens,
        dynamics: {
          baselineOffsetMm: 0,
          tiltDeg: 0,
          scaleJitter: 1,
          inkOpacity: 0.92,
        },
      },
      {
        text: 'аб',
        style: 'normal',
        xMm: 128,
        widthMm: placedC.cursorAdvanceMm,
        inkLeftExtentMm: routeMinXMm,
        inkRightExtentMm: routeMaxXMm,
        boundaryGuarantee: 'trajectory-exact',
        tokens: trajTokens,
        trajectoryPairShifts: [0, 0],
        trajectoryTokenPlans: [
          { scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 0.92 },
          { scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 0.92 },
        ],
        trajectoryBelowU: computeNaturalBelowU([overhangG, normalB]),
        dynamics: {
          baselineOffsetMm: 0,
          tiltDeg: 0,
          scaleJitter: 1,
          inkOpacity: 0.92,
        },
      },
    ],
    dynamics: {
      lineSlopeDeg: 0,
      effectiveSlantDeg: 0,
      effectiveWidthScale: 1,
      leftJitterMm: 0,
      rightDriftMm: 0,
      fatigueRatio: 0,
      waveSeed: 0,
    },
  };

  const syntheticPage: ComposedPage = {
    pageNumber: 1,
    side: 'front',
    widthMm: paperC.widthMm,
    heightMm: paperC.heightMm,
    leftMarginMm: 10,
    rightMarginMm: 15,
    redMarginXMm: 133,
    ringHolesOnLeft: true,
    offsetXMm: 0,
    offsetYMm: 0,
    lines: [syntheticLine],
    tables: [],
  };

  // Mock measureText so word 0 ('Q') ends right at 128.0 mm (28.0 mm wide -> 28 * pxPerMm = 168 px)
  const mock = createTrackingCanvasMock({
    measureTextWidthPx: () => 27.9 * pxPerMm, // + letterSpacing*0.4 -> ~28.0 mm -> ends at ~128.0 mm!
  });
  const events: WordRenderExecutionEvent[] = [];
  await mock.withMockDocument(() =>
    renderComposedPageToCanvas(mock.canvas, syntheticPage, bankC, paperC, {
      pxPerMm,
      forPrint: false,
      seed: 2026,
      enableCodexEngine: true,
      onWordRendered: (ev) => events.push(ev),
    })
  );

  assert.equal(events.length, 2);
  const [evFallback, evTraj] = events;
  assert.equal(evFallback.boundaryGuarantee, 'fallback-estimated');
  assert.equal(evTraj.boundaryGuarantee, 'trajectory-exact');

  // True ink-to-ink gap MUST be >= 0.35 mm even with negative left overhang (-0.5 mm)!
  // (Old code only ensured cursorGap >= 0.35, allowing 128.35 - 0.5 = 127.85 < 128.0 overlap!)
  assert.ok(
    (evTraj.inkGapFromPrevMm ?? -1) >= 0.34,
    `ink-to-ink gap must stay >= 0.35 mm despite negative left overhang (got inkGap=${evTraj.inkGapFromPrevMm?.toFixed(3)}, cursorGap=${evTraj.cursorGapFromPrevMm?.toFixed(3)})`
  );
  assert.ok(
    (evTraj.cursorGapFromPrevMm ?? 0) > (evTraj.inkGapFromPrevMm ?? 0) + 0.3,
    'cursorGapFromPrevMm and inkGapFromPrevMm must be distinctly measured when negative left overhang exists'
  );
  // Since actual word 0 reached 128 mm and hardRight is 133 mm, overflow MUST be explicitly diagnosed!
  assert.ok(
    (evTraj.confirmedBoundaryOverflowMm ?? 0) > 0.1,
    `unmeasured fallback push past hardRightMm must report confirmedBoundaryOverflowMm > 0 (got ${evTraj.confirmedBoundaryOverflowMm})`
  );
  assert.equal(
    evTraj.boundaryViolationReason,
    'fallback-width-exceeded-budget',
    'must explicitly diagnose fallback-width-exceeded-budget instead of silently clipping'
  );
});

test('Task #07 §3.1: strikethrough overhang [-0.55, +0.65] mm is respected during interline alternative substitution', () => {
  // Original 'д' has deep descender (55u) and narrow width (32u -> 2.4 mm).
  // Compact alternative 'д' has shallow descender (10u) but wider width (42u -> 3.15 mm).
  // Place struck-through word at xMm = 50.0 mm with hardRightMm = 53.5 mm -> remaining = 3.5 mm.
  // Without strike overhang (+0.65 mm), compact alt (3.15 mm) looks like it fits (3.15 <= 3.5)!
  // WITH strike overhang (+0.65 mm), compact alt reaches 50.0 + 3.15 + 0.65 = 53.80 > 53.50 mm -> MUST BE REJECTED!
  const origD = makeLoopGlyph({ id: 'd-orig-narrow', text: 'д', widthU: 32, descenderU: 55, ascenderU: 36 });
  const wideCompactD = makeLoopGlyph({ id: 'd-compact-wide', text: 'д', widthU: 42, descenderU: 10, ascenderU: 36 });
  const tallB = makeLoopGlyph({ id: 'b-tall', text: 'б', widthU: 36, descenderU: 0, ascenderU: 55 });
  const bank = makeBank([origD, wideCompactD, tallB]);

  const strikeWordLine: ComposedLine = {
    lineIndex: 0,
    blockKind: 'paragraph',
    baselineYMm: 20,
    lineStepMm: 5,
    leftXMm: 15,
    hardLeftMm: 15,
    hardRightMm: 53.5,
    maxRightMm: 53.5,
    words: [
      {
        text: 'д',
        style: 'strike',
        xMm: 50.0,
        widthMm: 2.4,
        inkLeftExtentMm: -0.55,
        inkRightExtentMm: 2.4 + STRIKE_RIGHT_OVERHANG_MM,
        boundaryGuarantee: 'trajectory-exact',
        tokens: [{ text: 'д', kind: 'char', position: 'any', glyph: origD }],
        trajectoryPairShifts: [0],
        trajectoryTokenPlans: [{ scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 0.92 }],
        dynamics: { baselineOffsetMm: 0, tiltDeg: 0, scaleJitter: 1, inkOpacity: 0.92 },
      },
    ],
    dynamics: { lineSlopeDeg: 0, effectiveSlantDeg: 0, effectiveWidthScale: 1, leftJitterMm: 0, rightDriftMm: 0, fatigueRatio: 0, waveSeed: 0 },
  };
  const nextLine: ComposedLine = {
    lineIndex: 1,
    blockKind: 'paragraph',
    baselineYMm: 25,
    lineStepMm: 5,
    leftXMm: 15,
    hardLeftMm: 15,
    hardRightMm: 53.5,
    maxRightMm: 53.5,
    words: [
      {
        text: 'б',
        style: 'normal',
        xMm: 50.0,
        widthMm: 2.7,
        inkLeftExtentMm: 0,
        inkRightExtentMm: 2.7,
        boundaryGuarantee: 'trajectory-exact',
        tokens: [{ text: 'б', kind: 'char', position: 'any', glyph: tallB }],
        trajectoryPairShifts: [0],
        trajectoryTokenPlans: [{ scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 0.92 }],
        dynamics: { baselineOffsetMm: 0, tiltDeg: 0, scaleJitter: 1, inkOpacity: 0.92 },
      },
    ],
    dynamics: { lineSlopeDeg: 0, effectiveSlantDeg: 0, effectiveWidthScale: 1, leftJitterMm: 0, rightDriftMm: 0, fatigueRatio: 0, waveSeed: 0 },
  };

  resolveInterlineLoopsForLines({
    lines: [strikeWordLine, nextLine],
    bank,
    enableCodexEngine: true,
    baseXHeightMm: 3.0,
    lineStepMm: 5,
    inTableCell: false,
    containerBottomMm: 100,
    hardLeftMm: 15,
    hardRightMm: 53.5,
    minWordGapMm: 2.0,
  });

  const finalWord = strikeWordLine.words[0];
  assert.equal(
    finalWord.tokens[0].glyph?.id,
    'd-orig-narrow',
    'wider compact alternative that overflows hardRightMm once +0.65 mm strike overhang is included MUST be rejected'
  );
  assert.ok(
    finalWord.xMm + (finalWord.inkRightExtentMm ?? 0) <= 53.5 + 1e-4,
    'final struck-through word right ink edge including +0.65 mm strike overhang must stay <= hardRightMm'
  );
});

test('Task #07 §3.2: multi-line k+2 collision across empty gap on k+1 AND upward k-1 collision prevention', () => {
  // Part A: Baselines 0, 5, 10 mm -> line 0 descender 7.5 mm (100u at 3 mm xHeight) reaches y=7.5 mm,
  // line 1 is empty at x=50 mm, line 2 ascender 3.0 mm (40u) reaches y=7.0 mm -> collides across gap!
  const ultraDeepD = makeLoopGlyph({ id: 'd-ultra', text: 'д', widthU: 34, descenderU: 100, ascenderU: 36 });
  const compactD = makeLoopGlyph({ id: 'd-compact', text: 'д', widthU: 34, descenderU: 20, ascenderU: 36 });
  const plainA = makeLoopGlyph({ id: 'a-1', text: 'а', widthU: 34, descenderU: 0, ascenderU: 40 });

  const makeSimpleLine = (lineIndex: number, baselineYMm: number, xMm: number, glyph: GlyphSample): ComposedLine => ({
    lineIndex,
    blockKind: 'paragraph',
    baselineYMm,
    lineStepMm: 5,
    leftXMm: 15,
    hardLeftMm: 15,
    hardRightMm: 130,
    maxRightMm: 130,
    words: [
      {
        text: glyph.text,
        style: 'normal',
        xMm,
        widthMm: 2.6,
        inkLeftExtentMm: 0,
        inkRightExtentMm: 2.6,
        boundaryGuarantee: 'trajectory-exact',
        tokens: [{ text: glyph.text, kind: 'char', position: 'any', glyph }],
        trajectoryPairShifts: [0],
        trajectoryTokenPlans: [{ scaleJitter: 1, yShiftMm: 0, extraTiltRad: 0, alpha: 0.92 }],
        dynamics: { baselineOffsetMm: 0, tiltDeg: 0, scaleJitter: 1, inkOpacity: 0.92 },
      },
    ],
    dynamics: { lineSlopeDeg: 0, effectiveSlantDeg: 0, effectiveWidthScale: 1, leftJitterMm: 0, rightDriftMm: 0, fatigueRatio: 0, waveSeed: 0 },
  });

  // A1: With unlocked compact alternative -> resolves k+2 collision cleanly!
  const bankWithAlt = makeBank([ultraDeepD, compactD, plainA]);
  const linesA1 = [
    makeSimpleLine(0, 10, 50, ultraDeepD), // descender reaches y = 17.5+ mm
    makeSimpleLine(1, 15, 18, plainA),     // empty at x = 50 mm!
    makeSimpleLine(2, 20, 50, plainA),     // ascender reaches y = 17.0 mm -> collides with line 0!
  ];
  const conflictsA1 = resolveInterlineLoopsForLines({
    lines: linesA1,
    bank: bankWithAlt,
    enableCodexEngine: true,
    baseXHeightMm: 3.0,
    lineStepMm: 5,
    inTableCell: false,
    containerBottomMm: 100,
    hardLeftMm: 15,
    hardRightMm: 130,
    minWordGapMm: 2.0,
  });
  assert.equal(conflictsA1.length, 0, 'k+2 collision across empty k+1 gap must be resolved by unlocked compact alternative');
  assert.equal(linesA1[0].words[0].tokens[0].glyph?.id, 'd-compact');

  // A2: When locked -> detects and reports k+2 conflict honestly without touching locked form!
  const linesA2 = [
    makeSimpleLine(0, 10, 50, ultraDeepD),
    makeSimpleLine(1, 15, 18, plainA),
    makeSimpleLine(2, 20, 50, plainA),
  ];
  const conflictsA2 = resolveInterlineLoopsForLines({
    lines: linesA2,
    bank: bankWithAlt,
    enableCodexEngine: true,
    baseXHeightMm: 3.0,
    lineStepMm: 5,
    inTableCell: false,
    containerBottomMm: 100,
    hardLeftMm: 15,
    hardRightMm: 130,
    minWordGapMm: 2.0,
    lockedChars: new Set(['д']),
  });
  assert.equal(conflictsA2.length, 1, 'locked k+2 collision across empty gap must be detected and reported');
  assert.equal(conflictsA2[0].reason, 'next-line-overlap');
  assert.equal(linesA2[0].words[0].tokens[0].glyph?.id, 'd-ultra');

  // Part B: Upward k-1 re-check prevents a replacement on line 1 from newly colliding with already-processed line 0!
  // Line 0 at y=10 has a moderate descender reaching y=12.6 mm (35u -> 2.625 mm).
  // Line 1 at y=15 has orig 'д' with ascender 20u (reaches y=13.5 mm -> clean gap of 0.9 mm from line 0!),
  // and descender 45u (reaches y=18.4 mm -> collides with line 2 at y=20 whose ascender reaches y=17.0 mm!).
  // Only alternative 'д' has shallow descender 10u BUT giant ascender 50u (reaches y=11.25 mm -> CRASHES upward into line 0!).
  const line0Desc = makeLoopGlyph({ id: 'u-line0', text: 'у', widthU: 34, descenderU: 35, ascenderU: 30 });
  const line1OrigD = makeLoopGlyph({ id: 'd-l1-orig', text: 'д', widthU: 34, descenderU: 45, ascenderU: 20 });
  const line1BadUpD = makeLoopGlyph({ id: 'd-l1-tall-asc', text: 'д', widthU: 34, descenderU: 10, ascenderU: 55 });
  const bankUpward = makeBank([line0Desc, line1OrigD, line1BadUpD, plainA]);

  const linesB = [
    makeSimpleLine(0, 10, 50, line0Desc),
    makeSimpleLine(1, 15, 50, line1OrigD),
    makeSimpleLine(2, 20, 50, plainA),
  ];
  const conflictsB = resolveInterlineLoopsForLines({
    lines: linesB,
    bank: bankUpward,
    enableCodexEngine: true,
    baseXHeightMm: 3.0,
    lineStepMm: 5,
    inTableCell: false,
    containerBottomMm: 100,
    hardLeftMm: 15,
    hardRightMm: 130,
    minWordGapMm: 2.0,
  });

  assert.equal(
    linesB[1].words[0].tokens[0].glyph?.id,
    'd-l1-orig',
    'replacement on line k+1 that creates a new upward collision with already-processed line k MUST be rejected'
  );
  assert.ok(
    conflictsB.some((c) => c.lineIndex === 1 && c.reason === 'next-line-overlap'),
    'must report honest residual conflict on line 1 instead of introducing an upward collision with line 0'
  );
});

test('Task #07 §3.3: synthetic pair «ду» — Case 1 (smooth active link via unlocked swap) & Case 2 (necessary natural pen lift)', () => {
  // Build synthetic 'у' with a smooth left entry near mid-xHeight and a descender loop
  const makeSyntheticU = (): GlyphSample => {
    const height = 110;
    const base4 = height * 0.45 * 4; // 198
    return makeGlyph({
      id: 'u-syn',
      text: 'у',
      width: 34,
      height,
      refXHeightPx: 40,
      baselineRatio: 0.45,
      penPaths: [
        [
          [20, base4 - 90, 6, 220],
          [32, base4 - 10, 6, 220],
          [84, base4 - 16, 6, 220],
          [104, base4 - 110, 6, 220],
          [94, base4 + 130, 6, 220],
          [60, base4 + 140, 6, 220],
          [82, base4 + 30, 6, 220],
          [122, base4 - 40, 6, 220],
        ],
      ],
    });
  };

  // Case 1: Original 'д' has a wide rightward lower loop crashing into 'у' AND an awkward exit;
  // unlocked alternative 'д' has a clean left-tucked lower loop exiting right at mid-height toward 'у' ->
  // smooth active penMotion.plan link (pts.length > 0), zero loop collision, lower planCost!
  const uGlyph = makeSyntheticU();
  const base4D = 110 * 0.45 * 4;
  const dClashing = makeGlyph({
    id: 'd-clashing',
    text: 'д',
    width: 56,
    height: 110,
    refXHeightPx: 40,
    baselineRatio: 0.45,
    rightBearing: -0.55, // advance = 56 - 22 = 34u while loop swings right to x=216qpx right into 'у' loop!
    penPaths: [
      [
        [24, base4D - 100, 6, 220],
        [96, base4D - 110, 6, 220],
        [98, base4D - 10, 6, 220],
        [156, base4D + 95, 6, 220], // swings right into next glyph 'у' descender!
        [216, base4D + 125, 6, 220],
        [170, base4D + 135, 6, 220],
      ],
    ],
  });
  const dSmoothJoin = makeGlyph({
    id: 'd-smooth-join',
    text: 'д',
    width: 34,
    height: 110,
    refXHeightPx: 40,
    baselineRatio: 0.45,
    penPaths: [
      [
        [24, base4D - 100, 6, 220],
        [96, base4D - 110, 6, 220],
        [96, base4D - 10, 6, 220],
        [80, base4D + 115, 6, 220],
        [44, base4D + 110, 6, 220],
        [72, base4D + 15, 6, 220],
        [118, base4D - 70, 6, 220], // smooth upward exit aligned with 'у' entry!
      ],
    ],
  });

  const bankCase1 = makeBank([dClashing, dSmoothJoin, uGlyph], { cursiveJoin: 0.8 });
  const tokens1: MatchedToken[] = [
    { text: 'д', kind: 'char', position: 'start', glyph: dClashing },
    { text: 'у', kind: 'char', position: 'end', glyph: uGlyph },
  ];

  const resCase1 = optimizeWordTrajectorySpacing({
    tokens: tokens1,
    bank: bankCase1,
    enableCodexEngine: true,
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
  });

  assert.equal(resCase1.resolvedGlyphs[0].id, 'd-smooth-join', 'Case 1 must swap unlocked д for clean-linking variant');
  assert.equal(resCase1.finalLoopIntersections, 0, 'Case 1 must eliminate loop intersection');
  assert.equal(resCase1.finalDescenderCollision, 0, 'Case 1 must achieve clean contour distance');
  const placedCase1 = placeTrajectoryWord({
    glyphs: resCase1.resolvedGlyphs,
    shiftsXHeight: resCase1.shiftsXHeight,
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
    belowU: resCase1.appliedBelowU,
  });
  const routeCase1 = plan(placedCase1.placed, bankCase1.style.cursiveJoin);
  assert.ok(
    routeCase1.links[0] && routeCase1.links[0].pts.length > 0,
    'Case 1 must produce a smooth active penMotion.plan link (pts.length > 0)'
  );

  // Locking 'д' must prevent swapping
  const resCase1Locked = optimizeWordTrajectorySpacing({
    tokens: tokens1,
    bank: bankCase1,
    enableCodexEngine: true,
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
    lockedChars: new Set(['д']),
  });
  assert.equal(resCase1Locked.resolvedGlyphs[0].id, 'd-clashing', 'lockedChars must strictly prevent swapping д');

  // Case 2: Natural pen lift is necessary — 'д' has a compact left oval and a long rightward descender flourish
  // (no smooth linking alternative in bank). To keep loop contours cleanly separated from 'у', the horizontal jump
  // exceeds natural cursive reach -> penMotion.plan naturally lifts the pen (pts.length === 0) without forcing a link!
  const dPenLift = makeGlyph({
    id: 'd-pen-lift',
    text: 'д',
    width: 68,
    height: 110,
    refXHeightPx: 40,
    baselineRatio: 0.45,
    rightBearing: 0,
    penPaths: [
      [
        [20, base4D - 100, 6, 220],
        [72, base4D - 105, 6, 220],
        [74, base4D - 10, 6, 220],
        [24, base4D - 10, 6, 220],
        [20, base4D - 100, 6, 220],
      ],
      [
        // Second detached leg/flourish sweeping rightward below baseline -> requires natural pen lift before 'у'
        [74, base4D - 12, 6, 220],
        [96, base4D + 115, 6, 220],
        [248, base4D + 125, 6, 220],
      ],
    ],
  });
  const bankCase2 = makeBank([dPenLift, uGlyph], { cursiveJoin: 0.8 });
  const tokens2: MatchedToken[] = [
    { text: 'д', kind: 'char', position: 'start', glyph: dPenLift },
    { text: 'у', kind: 'char', position: 'end', glyph: uGlyph },
  ];
  const resCase2 = optimizeWordTrajectorySpacing({
    tokens: tokens2,
    bank: bankCase2,
    enableCodexEngine: true,
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
  });
  assert.equal(resCase2.finalLoopIntersections, 0, 'Case 2 must preserve clean contour distance');
  const placedCase2 = placeTrajectoryWord({
    glyphs: resCase2.resolvedGlyphs,
    shiftsXHeight: resCase2.shiftsXHeight,
    xHeightMm: 3.0,
    widthScale: 1.0,
    letterSpacing: 0.04,
    lineStepMm: 5,
    belowU: resCase2.appliedBelowU,
  });
  const routeCase2 = plan(placedCase2.placed, bankCase2.style.cursiveJoin);
  assert.equal(
    routeCase2.links[0]?.pts?.length ?? 0,
    0,
    'Case 2 must preserve natural pen lift (empty link, NEVER force a connector when geometry requires lift)'
  );
});
