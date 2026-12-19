import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEffectiveSheetMarginsMm,
  computeTabGapPx,
  normalizeTabList,
  parseCssLengthToMm,
  parseCssLengthToPt,
  pickNextTabStop,
  PT_TO_PX,
  resolveTabStopsForParagraph,
} from './wordTabLayout';

test('parseCssLengthToPt and parseCssLengthToMm convert pt, px, mm, and in accurately', () => {
  assert.equal(parseCssLengthToPt('72pt'), 72);
  assert.equal(parseCssLengthToPt('96px'), 72);
  assert.ok(Math.abs(parseCssLengthToMm('56.69pt') - 20) < 0.05);
  assert.ok(Math.abs(parseCssLengthToMm('20mm') - 20) < 0.01);
});

test('resolveTabStopsForParagraph merges style tabs with inline overrides and clear stops', () => {
  const styleTabs = normalizeTabList([
    { position: '36pt', style: 'left', leader: 'none' },
    { position: '467.5pt', style: 'right', leader: 'dot' },
  ]);
  const inlineTabs = normalizeTabList([
    { position: '36pt', style: 'clear' },
    { position: '22pt', style: 'left', leader: 'none' },
  ]);

  const resolved = resolveTabStopsForParagraph({ inlineTabs, styleTabs });
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].posPt, 22);
  assert.equal(resolved[1].posPt, 467.5);
  assert.equal(resolved[1].style, 'right');
  assert.equal(resolved[1].leader, 'dot');
});

test('computeTabGapPx aligns TOC 1 and indented TOC 2/3 page numbers to the exact same right X coordinate', () => {
  const originLeftPx = 113.39; // 30mm left Word margin
  const tabPosPt = 467.72; // 165mm printable width (210 - 30 - 15)
  const maxRightPx = originLeftPx + tabPosPt * PT_TO_PX;
  const tabStop = { posPt: tabPosPt, style: 'right', leader: 'dot' };

  // Level 1 TOC entry starting at 0 indent
  const toc1Left = originLeftPx + 140;
  const toc1Trailing = 16; // e.g. "12"
  const gap1 = computeTabGapPx({
    elemLeftPx: toc1Left,
    originLeftPx,
    maxRightPx,
    trailingWidthPx: toc1Trailing,
    tabStop,
  });

  // Level 2 indented TOC entry starting further right
  const toc2Left = originLeftPx + 215;
  const toc2Trailing = 22; // e.g. "104"
  const gap2 = computeTabGapPx({
    elemLeftPx: toc2Left,
    originLeftPx,
    maxRightPx,
    trailingWidthPx: toc2Trailing,
    tabStop,
  });

  const endX1 = toc1Left + gap1.gapPx + toc1Trailing;
  const endX2 = toc2Left + gap2.gapPx + toc2Trailing;

  assert.ok(Math.abs(endX1 - endX2) < 0.01);
  assert.ok(endX1 < maxRightPx);
  assert.equal(gap1.leader, 'dot');
});

test('pickNextTabStop steps to default 36pt multiples past explicit stops', () => {
  const next = pickNextTabStop({
    tabStops: [{ posPt: 40, style: 'left', leader: 'none' }],
    currentPt: 50,
    defaultTabSizePt: 36,
  });
  assert.equal(next.posPt, 72);
  assert.equal(next.style, 'left');
});

test('computeEffectiveSheetMarginsMm preserves 1:1 Word GOST margins and mirrors binding gutter on back side', () => {
  const wordGostMargins = { top: 20, right: 15, bottom: 20, left: 30 };

  const exact = computeEffectiveSheetMarginsMm({
    sourceMarginsMm: wordGostMargins,
    paperWidthMm: 210,
    paperHeightMm: 297,
    userScale: 1,
    offsetXMm: 0,
    offsetYMm: 0,
  });
  assert.equal(exact.left, 30);
  assert.equal(exact.right, 15);
  assert.equal(exact.top, 20);
  assert.equal(exact.bottom, 20);
  assert.equal(exact.textWidthMm, 165);
  assert.equal(exact.textHeightMm, 257);

  // With 10mm left gutter + mirrorMargins: front shifts right, back mirrors to right side
  const frontGutter = computeEffectiveSheetMarginsMm({
    sourceMarginsMm: wordGostMargins,
    paperWidthMm: 210,
    paperHeightMm: 297,
    userScale: 1,
    offsetXMm: 10,
    offsetYMm: 0,
  });
  const backGutter = computeEffectiveSheetMarginsMm({
    sourceMarginsMm: wordGostMargins,
    paperWidthMm: 210,
    paperHeightMm: 297,
    userScale: 1,
    offsetXMm: -10,
    offsetYMm: 0,
  });

  assert.ok(frontGutter.left > exact.left);
  assert.ok(backGutter.right > exact.right);
  assert.equal(frontGutter.gutterLeftMm, 10);
  assert.equal(backGutter.gutterRightMm, 10);
});
