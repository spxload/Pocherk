import test from 'node:test';
import assert from 'node:assert/strict';
import type { GlyphSample, HandwritingBank } from '../handwriting-bank/types';
import { applyChoices, variantGroups } from '../handwriting-bank/variants';
import { fitLoops } from './loopFit';
import { measureEnds, penLink } from './penLinks';

test('pen anchors sit inside real ink rather than isolated dust', () => {
  const pixels = new Uint8ClampedArray(40 * 100 * 4);
  const dot = (x: number, y: number) => {
    pixels[4 * (y * 40 + x) + 3] = 210;
  };
  dot(0, 43);
  dot(39, 40);
  for (let y = 8; y < 90; y++) {
    for (let x = 9; x < 31; x++) dot(x, y);
  }
  const canvas = {
    width: 40,
    height: 100,
    getContext: () => ({ getImageData: () => ({ data: pixels }) }),
  } as unknown as HTMLCanvasElement;
  const g = { text: 'у', baselineRatio: 0.5, refXHeightPx: 40 } as GlyphSample;
  const ends = measureEnds(canvas, g)!;
  assert.ok(ends.start.x > 10 && ends.end.x < 30 && ends.end.y < 0);
  for (const text of ['!', '5', '%', '№']) {
    assert.equal(measureEnds(canvas, { ...g, text }), null);
  }
});

test('close and vertical joins draw a full stroke while distant or disabled joins are skipped', () => {
  let count = 0;
  const noop = () => {};
  const ctx = {
    save: noop,
    restore: noop,
    beginPath: noop,
    moveTo: noop,
    bezierCurveTo: noop,
    stroke: () => {
      count++;
    },
  } as unknown as CanvasRenderingContext2D;
  for (const [x, join] of [
    [0, 1],
    [6, 1],
    [24, 1],
    [9, 0],
    [40, 1],
    [-20, 1],
  ]) {
    penLink(ctx, { x: 0, y: 0 }, { x, y: -8 }, 40, '#123456', 1, join);
  }
  assert.equal(count, 3);
  assert.ok(ctx.lineWidth >= 3);
});

test('loop compression joins bands on integer coordinates and reuses fitted canvas', () => {
  const src = { width: 44, height: 155 } as HTMLCanvasElement;
  const bands: number[][] = [];
  const next = {
    getContext: () => ({ drawImage: (...args: number[]) => bands.push(args.slice(5)) }),
  };
  const old = globalThis.document;
  try {
    globalThis.document = { createElement: () => next } as unknown as Document;
    const fit = fitLoops(src, 81.1, 40, 65.2, 37.9);
    assert.equal(fit.baseline, 65);
    assert.equal(fit.image.height, 102);
    assert.equal(fitLoops(src, 81.1, 40, 65.2, 37.9).image, fit.image);
    assert.deepEqual(bands, [
      [0, 0, 44, 25],
      [0, 25, 44, 40],
      [0, 65, 44, 37],
    ]);
    assert.equal(fitLoops(src, 81.1, 40, 100, 100).image, src);
  } finally {
    globalThis.document = old;
  }
});

test('a fixed variant cannot remove an unseen character or modify the source bank', () => {
  const bank = {
    glyphs: [
      { kind: 'char', text: '4', id: 'a' },
      { kind: 'char', text: '4', id: 'b' },
      { kind: 'char', text: '5', id: 'c' },
      { kind: 'word', text: '4', id: 'd' },
    ],
  } as HandwritingBank;
  const out = applyChoices(bank, { '4': 'b', '5': 'unknown' });
  assert.deepEqual(
    out.glyphs.map((g) => g.id),
    ['b', 'c', 'd']
  );
  assert.equal(variantGroups(bank.glyphs).length, 1);
  assert.equal(applyChoices(bank, {}).glyphs.length, 4);
});
