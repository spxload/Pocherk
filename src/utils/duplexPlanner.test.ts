import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDuplexPlan,
  computeSideGutterOffsetMm,
  filterPagesBySubset,
  formatRussianPlural,
  getPaperDimensionsMm,
  groupPagesIntoSides,
  parsePageRange,
} from './duplexPlanner';

test('getPaperDimensionsMm swaps width and height for landscape', () => {
  assert.deepEqual(getPaperDimensionsMm('A4', 'portrait'), {
    widthMm: 210,
    heightMm: 297,
  });
  assert.deepEqual(getPaperDimensionsMm('A4', 'landscape'), {
    widthMm: 297,
    heightMm: 210,
  });
});

test('parsePageRange handles empty, single pages, ranges, and invalid inputs', () => {
  assert.deepEqual(parsePageRange('', 5), {
    pages: [1, 2, 3, 4, 5],
    error: null,
  });
  assert.deepEqual(parsePageRange('1-3, 5, 2', 6), {
    pages: [1, 2, 3, 5],
    error: null,
  });

  const outOfBounds = parsePageRange('1-8', 5);
  assert.ok(outOfBounds.error !== null);
  assert.deepEqual(outOfBounds.pages, [1, 2, 3, 4, 5]);
});

test('filterPagesBySubset filters odd and even pages properly', () => {
  assert.deepEqual(filterPagesBySubset([1, 2, 3, 4, 5], 'odd'), [1, 3, 5]);
  assert.deepEqual(filterPagesBySubset([1, 2, 3, 4, 5], 'even'), [2, 4]);
  assert.deepEqual(filterPagesBySubset([1, 2, 3], 'all'), [1, 2, 3]);
});

test('groupPagesIntoSides packs 2-up and 4-up pages per sheet side', () => {
  assert.deepEqual(groupPagesIntoSides([1, 2, 3, 4, 5], 2), [
    [1, 2],
    [3, 4],
    [5],
  ]);
  assert.deepEqual(groupPagesIntoSides([1, 2, 3, 4, 5], 4), [
    [1, 2, 3, 4],
    [5],
  ]);
});

test('computeDuplexPlan inserts blank page for odd total in reverse tray mode', () => {
  const plan = computeDuplexPlan([1, 2, 3, 4, 5], {
    flipEdge: 'long-edge',
    trayOrder: 'face-up-reverse',
    oddPageHandling: 'insert-blank',
    rotateEven180: false,
  });

  assert.equal(plan.totalSheets, 3);
  assert.equal(plan.hasOddTrailingSheet, true);
  assert.equal(plan.lastOddLabel, '5');
  assert.deepEqual(
    plan.pass1Slots.map((s) => s.pageNumbers),
    [[1], [3], [5]]
  );
  assert.deepEqual(
    plan.pass2Slots.map((s) => s.pageNumbers),
    [null, [4], [2]]
  );
});

test('computeDuplexPlan supports 2 pages per sheet with duplex pairing', () => {
  const plan = computeDuplexPlan(
    [1, 2, 3, 4, 5, 6],
    {
      flipEdge: 'long-edge',
      trayOrder: 'face-up-reverse',
      oddPageHandling: 'insert-blank',
      rotateEven180: false,
    },
    { pagesPerSheet: 2, copies: 1, collate: true }
  );

  // 6 pages at 2-up -> 3 sides -> 2 physical sheets: Sheet 1 ([1,2] / [3,4]), Sheet 2 ([5,6] / null)
  assert.equal(plan.totalLogicalSides, 3);
  assert.equal(plan.totalSheets, 2);
  assert.deepEqual(
    plan.pass1Slots.map((s) => s.pageNumbers),
    [
      [1, 2],
      [5, 6],
    ]
  );
  assert.deepEqual(
    plan.pass2Slots.map((s) => s.pageNumbers),
    [null, [3, 4]]
  );
});

test('computeDuplexPlan handles copies with collated and uncollated order', () => {
  const duplex = {
    flipEdge: 'long-edge' as const,
    trayOrder: 'face-up-reverse' as const,
    oddPageHandling: 'insert-blank' as const,
    rotateEven180: false,
  };

  const collated = computeDuplexPlan([1, 2, 3, 4], duplex, {
    pagesPerSheet: 1,
    copies: 2,
    collate: true,
  });
  assert.deepEqual(
    collated.pass1Slots.map((s) => s.pageNumbers),
    [[1], [3], [1], [3]]
  );
  assert.deepEqual(
    collated.pass2Slots.map((s) => s.pageNumbers),
    [[4], [2], [4], [2]]
  );

  const uncollated = computeDuplexPlan([1, 2, 3, 4], duplex, {
    pagesPerSheet: 1,
    copies: 2,
    collate: false,
  });
  assert.deepEqual(
    uncollated.pass1Slots.map((s) => s.pageNumbers),
    [[1], [1], [3], [3]]
  );
  assert.deepEqual(
    uncollated.pass2Slots.map((s) => s.pageNumbers),
    [[4], [4], [2], [2]]
  );
});

test('computeSideGutterOffsetMm mirrors back offset when mirrorMargins is true', () => {
  assert.deepEqual(
    computeSideGutterOffsetMm({
      side: 'front',
      bindingGutterMm: 10,
      mirrorMargins: true,
      bindingSide: 'left',
    }),
    { offsetXMm: 10, offsetYMm: 0 }
  );
  assert.deepEqual(
    computeSideGutterOffsetMm({
      side: 'back',
      bindingGutterMm: 10,
      mirrorMargins: true,
      bindingSide: 'left',
    }),
    { offsetXMm: -10, offsetYMm: 0 }
  );
  assert.deepEqual(
    computeSideGutterOffsetMm({
      side: 'back',
      bindingGutterMm: 10,
      mirrorMargins: false,
      bindingSide: 'top',
    }),
    { offsetXMm: 0, offsetYMm: 10 }
  );
});

test('formatRussianPlural handles 1, 2-4, 5-20, 21, 22-24, 111-114 accurately', () => {
  const sheetForms: [string, string, string] = ['лист', 'листа', 'листов'];
  assert.equal(formatRussianPlural(1, sheetForms), 'лист');
  assert.equal(formatRussianPlural(2, sheetForms), 'листа');
  assert.equal(formatRussianPlural(4, sheetForms), 'листа');
  assert.equal(formatRussianPlural(5, sheetForms), 'листов');
  assert.equal(formatRussianPlural(11, sheetForms), 'листов');
  assert.equal(formatRussianPlural(14, sheetForms), 'листов');
  assert.equal(formatRussianPlural(21, sheetForms), 'лист');
  assert.equal(formatRussianPlural(22, sheetForms), 'листа');
  assert.equal(formatRussianPlural(25, sheetForms), 'листов');
  assert.equal(formatRussianPlural(112, sheetForms), 'листов');

  const copyForms: [string, string, string] = ['копия', 'копии', 'копий'];
  assert.equal(formatRussianPlural(1, copyForms), 'копия');
  assert.equal(formatRussianPlural(3, copyForms), 'копии');
  assert.equal(formatRussianPlural(5, copyForms), 'копий');
  assert.equal(formatRussianPlural(21, copyForms), 'копия');
});

