import test from 'node:test';
import assert from 'node:assert/strict';
import { findRussianHyphenationPoints, splitRussianWordForWidth } from './ruHyphenator';
import { parseConspectText, SAMPLE_CONSPECT_TEXT } from './textParser';
import { composeHandwrittenDocument, getPageSideGeometry } from './pageComposer';
import { createDefaultHandwritingBank } from '../handwriting-bank/defaultProfile';
import { getOutputSheetGeometry, getPaperPreset, getPunchHoleSpec } from './paperPresets';

test('Russian syllabic hyphenation splits long words validly without orphan letters', () => {
  const points = findRussianHyphenationPoints('термодинамика');
  assert.ok(points.length >= 3);
  assert.ok(points.every((p) => p >= 2 && p <= 'термодинамика'.length - 2));

  const split = splitRussianWordForWidth('термодинамика,', (s) => s.length * 2.5, 16);
  assert.ok(split !== null);
  assert.ok(split[0].endsWith('-'));
  assert.ok(split[1].endsWith(','));
});

test('textParser extracts headings, margin notes, lists, and inline formulas/highlights', () => {
  const blocks = parseConspectText(
    '@16.12 # Тема 1\n- Элемент ==важный== H_2O x^2 ~~ошибка~~\n1) Первый __подчёркнутый__'
  );
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].kind, 'heading1');
  assert.equal(blocks[0].marginNote, '16.12');
  assert.equal(blocks[1].kind, 'bullet');
  assert.ok(blocks[1].spans.some((s) => s.style === 'highlight' && s.text === 'важный'));
  assert.ok(blocks[1].spans.some((s) => s.style === 'sub' && s.text === '2'));
  assert.ok(blocks[1].spans.some((s) => s.style === 'sup' && s.text === '2'));
  assert.ok(blocks[1].spans.some((s) => s.style === 'strike' && s.text === 'ошибка'));
  assert.equal(blocks[2].kind, 'numbered');
  assert.equal(blocks[2].marker, '1)');
});

test('pageComposer mirrors red notebook margin between front and back pages', () => {
  const paper = getPaperPreset('a5-grid-real');
  const p1 = getPageSideGeometry(1, paper);
  const p2 = getPageSideGeometry(2, paper);
  assert.equal(p1.side, 'front');
  assert.equal(p2.side, 'back');
  assert.equal(p1.leftMarginMm, paper.marginInnerMm);
  assert.equal(p1.rightMarginMm, paper.marginOuterMm);
  assert.equal(p2.leftMarginMm, paper.marginOuterMm);
  assert.equal(p2.rightMarginMm, paper.marginInnerMm);
  assert.ok(p1.redMarginXMm !== null && p1.redMarginXMm > paper.widthMm / 2);
  assert.ok(p2.redMarginXMm !== null && p2.redMarginXMm < paper.widthMm / 2);
});

test('composeHandwrittenDocument produces deterministic multi-line pages for sample lecture', () => {
  const bank = createDefaultHandwritingBank();
  const paper = getPaperPreset('a5-grid-real');
  const resultA = composeHandwrittenDocument(SAMPLE_CONSPECT_TEXT, bank, paper, 42);
  const resultB = composeHandwrittenDocument(SAMPLE_CONSPECT_TEXT, bank, paper, 42);

  assert.ok(resultA.pages.length >= 1);
  assert.ok(resultA.stats.totalWords > 50);
  assert.ok(resultA.stats.tablesCount >= 1);
  assert.equal(resultA.pages.length, resultB.pages.length);
  assert.equal(
    resultA.pages[0].lines[0].leftXMm,
    resultB.pages[0].lines[0].leftXMm
  );
  assert.ok(resultA.pages.some((p) => p.tables.length > 0));
});

test('textParser normalizes Unicode superscripts/subscripts and groups table blocks + pagebreaks', () => {
  const blocks = parseConspectText(
    'Вода H₂O и ускорение 9.8 м/с²\n| A | B |\n| --- | --- |\n| 1 | ΔU |\n---page---\nНовая страница'
  );
  assert.equal(blocks[0].kind, 'paragraph');
  assert.ok(blocks[0].spans.some((s) => s.style === 'sub' && s.text === '2'));
  assert.ok(blocks[0].spans.some((s) => s.style === 'sup' && s.text === '2'));

  const tbl = blocks.find((b) => b.kind === 'table');
  assert.ok(tbl && tbl.tableRows);
  assert.equal(tbl.tableRows.length, 2);
  assert.equal(tbl.tableRows[0].isHeader, true);
  assert.equal(tbl.tableRows[1].isHeader, false);
  assert.equal(blocks.some((b) => b.kind === 'pagebreak'), true);
});

test('pageComposer splits tall tables across A5 pages and repeats table header automatically', () => {
  const bank = createDefaultHandwritingBank();
  const paper = getPaperPreset('a5-grid-real');
  const rows = [
    '| № | Величина | Формула |',
    '| --- | --- | --- |',
    ...Array.from(
      { length: 28 },
      (_, idx) => `| ${idx + 1} | Параметр ${idx + 1} | ΔE_${idx + 1} = α·T_${idx + 1} |`
    ),
  ].join('\n');

  const composed = composeHandwrittenDocument(rows, bank, paper, 7);
  assert.ok(composed.pages.length >= 2);
  assert.equal(composed.stats.tablesCount, 1);
  assert.ok(composed.pages[0].tables.length === 1);
  assert.ok(composed.pages[1].tables.length === 1);
  // Header row repeated on page 2
  assert.equal(composed.pages[1].tables[0].rows[0].isHeader, true);
});

test('getPunchHoleSpec computes exact ISO/Russian millimeter spacing and mirrors front/back', () => {
  // Russian A5 4-ring: 45-65-45 mm centered on 210 mm height
  const a5Front = getPunchHoleSpec('a5-4ring', 148, 210, true);
  assert.equal(a5Front.centers.length, 4);
  assert.deepEqual(
    a5Front.centers.map((c) => c.yMm),
    [27.5, 72.5, 137.5, 182.5]
  );
  assert.equal(a5Front.centers[0].xMm, 10);

  const a5Back = getPunchHoleSpec('a5-4ring', 148, 210, false);
  assert.equal(a5Back.centers[0].xMm, 138); // 148 - 10

  // ISO 838 A4 2-hole: 80 mm spacing centered on 297 mm height
  const a4Two = getPunchHoleSpec('a4-2ring', 210, 297, true);
  assert.deepEqual(
    a4Two.centers.map((c) => c.yMm),
    [108.5, 188.5]
  );
  assert.equal(a4Two.centers[1].yMm - a4Two.centers[0].yMm, 80);
  assert.equal(a4Two.centers[0].xMm, 12);

  // ISO A4 4-ring: 80-80-80 mm
  const a4Four = getPunchHoleSpec('a4-4ring', 210, 297, false);
  assert.deepEqual(
    a4Four.centers.map((c) => c.yMm),
    [28.5, 108.5, 188.5, 268.5]
  );
  assert.equal(a4Four.centers[0].xMm, 198); // 210 - 12
});

test('enabling punch marks protects inner margin so text and tables never collide with holes', () => {
  const paper = {
    ...getPaperPreset('a5-grid-printbg'),
    punchHolePreset: 'a5-4ring' as const,
    printPunchMarks: true,
    showRingHoles: true,
  };
  // Blank white A5 + printed 5mm grid must have exact 5.0 mm pitch and inkOnlyForPrint = false
  assert.equal(paper.gridPitchMm, 5.0);
  assert.equal(paper.inkOnlyForPrint, false);
  assert.equal(paper.marginTopMm % 5, 0);
  assert.equal(paper.marginOuterMm % 5, 0);

  const front = getPageSideGeometry(1, paper);
  const back = getPageSideGeometry(2, paper);
  const punchFront = getPunchHoleSpec('a5-4ring', 148, 210, true);

  assert.ok(front.leftMarginMm >= punchFront.safeInnerMarginMm);
  assert.ok(back.rightMarginMm >= punchFront.safeInnerMarginMm);

  const bank = createDefaultHandwritingBank();
  const composed = composeHandwrittenDocument(SAMPLE_CONSPECT_TEXT, bank, paper, 99);
  for (const line of composed.pages[0].lines) {
    if (line.words.length > 0) {
      assert.ok(line.leftXMm >= punchFront.edgeOffsetMm + punchFront.diameterMm / 2 + 3);
    }
  }
  for (const tbl of composed.pages[0].tables) {
    assert.ok(tbl.leftXMm >= punchFront.safeInnerMarginMm);
  }
});

test('getOutputSheetGeometry centers A5 trim box symmetrically on A4 with +3mm bleed for exact duplex alignment', () => {
  const bleedPreset = getPaperPreset('a5-bleed-on-a4');
  const out = getOutputSheetGeometry(bleedPreset);
  assert.equal(out.hasBleedCarrier, true);
  assert.equal(out.sheetFormat, 'A4');
  assert.equal(out.sheetWidthMm, 210);
  assert.equal(out.sheetHeightMm, 297);
  assert.equal(out.trimWidthMm, 148);
  assert.equal(out.trimHeightMm, 210);
  assert.equal(out.bleedMm, 3.0);
  // Symmetric horizontal & vertical margins guarantee 0.00 mm front/back duplex registration
  assert.equal(out.trimXMm, 31);
  assert.equal(out.sheetWidthMm - (out.trimXMm + out.trimWidthMm), 31);
  assert.equal(out.trimYMm, 43.5);
  assert.equal(out.sheetHeightMm - (out.trimYMm + out.trimHeightMm), 43.5);

  const regularA5 = getOutputSheetGeometry(getPaperPreset('a5-grid-printbg'));
  assert.equal(regularA5.hasBleedCarrier, false);
  assert.equal(regularA5.sheetFormat, 'A5');
  assert.equal(regularA5.sheetWidthMm, 148);
  assert.equal(regularA5.bleedMm, 0);
});

test('unspaced long sequences wrap without losing text or crossing margins', () => {
  const text = 'ABC123'.repeat(36);
  const bank = createDefaultHandwritingBank();
  const doc = composeHandwrittenDocument(text, bank, getPaperPreset('a5-grid-printbg'), 42);
  const words = doc.pages.flatMap((page) => page.lines.flatMap((line) => line.words));
  assert.equal(words.map((w) => w.text).join(''), text);
  assert.ok(words.length > 1);
  assert.ok(words.every((w) => w.xMm + w.widthMm <= 130));
  assert.equal(doc.stats.outsideBank.size, 6);
});



