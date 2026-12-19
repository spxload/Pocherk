import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGlyphIndex, matchWordToGlyphs, computeBankCoverage } from './ligatureMatcher';
import type { GlyphSample } from './types';

function makeGlyph(
  id: string,
  text: string,
  kind: GlyphSample['kind'] = 'char',
  position: GlyphSample['position'] = 'any'
): GlyphSample {
  return {
    id,
    text,
    kind,
    position,
    alphaPngDataUrl: 'data:image/png;base64,AA==',
    width: 32,
    height: 40,
    baselineRatio: 0.72,
    refXHeightPx: 28,
    createdAt: 1,
  };
}

test('prefers whole word, then 3-char ligature, then 2-char ligature, then positional char', () => {
  const glyphs: GlyphSample[] = [
    makeGlyph('w-что', 'что', 'word'),
    makeGlyph('l-про', 'про', 'ligature'),
    makeGlyph('l-ст', 'ст', 'ligature'),
    makeGlyph('c-о-1', 'о', 'char', 'mid'),
    makeGlyph('c-о-2', 'о', 'char', 'end'),
  ];
  const index = buildGlyphIndex(glyphs);
  const lastUsed = new Map<string, string>();
  const rng = () => 0.1;

  const whole = matchWordToGlyphs('что', index, lastUsed, rng);
  assert.equal(whole.length, 1);
  assert.equal(whole[0].kind, 'word');
  assert.equal(whole[0].glyph?.id, 'w-что');

  const ligs = matchWordToGlyphs('просто', index, lastUsed, rng);
  assert.deepEqual(
    ligs.map((t) => t.text),
    ['про', 'ст', 'о']
  );
  assert.equal(ligs[0].glyph?.id, 'l-про');
  assert.equal(ligs[1].glyph?.id, 'l-ст');
  assert.equal(ligs[2].glyph?.id, 'c-о-2'); // end-position allograph picked!
});

test('avoids picking the exact same allograph twice in a row', () => {
  const glyphs: GlyphSample[] = [
    makeGlyph('a1', 'а', 'char', 'any'),
    makeGlyph('a2', 'а', 'char', 'any'),
  ];
  const index = buildGlyphIndex(glyphs);
  const lastUsed = new Map<string, string>();

  const tokens = matchWordToGlyphs('аааа', index, lastUsed, () => 0);
  const ids = tokens.map((t) => t.glyph?.id);
  for (let i = 1; i < ids.length; i++) {
    assert.notEqual(ids[i], ids[i - 1]);
  }
});

test('computes weighted bank coverage accurately', () => {
  const glyphs = [
    makeGlyph('a', 'а', 'char'),
    makeGlyph('b', 'б', 'char'),
    makeGlyph('A', 'А', 'char'),
    makeGlyph('1', '1', 'char'),
    makeGlyph('l1', 'ст', 'ligature'),
    makeGlyph('w1', 'для', 'word'),
  ];
  const report = computeBankCoverage(glyphs, ['а', 'б', 'в', 'г'], ['А', 'Б'], ['1', '2']);
  assert.deepEqual(report.lowercaseCovered, ['а', 'б']);
  assert.deepEqual(report.lowercaseMissing, ['в', 'г']);
  assert.equal(report.ligatureCount, 1);
  assert.equal(report.wordCount, 1);
  assert.equal(report.coveragePercent, 50);
});

test('matches whole words inside punctuation while preserving exact case', () => {
  const glyphs = [
    makeGlyph('w-при', 'при', 'word'),
    makeGlyph('c-П', 'П', 'char'),
    makeGlyph('c-р', 'р', 'char'),
    makeGlyph('c-и', 'и', 'char'),
    makeGlyph('c-comma', ',', 'char'),
  ];
  const index = buildGlyphIndex(glyphs);
  const lastUsed = new Map<string, string>();
  const punct = matchWordToGlyphs('при,', index, lastUsed, () => 0);
  assert.deepEqual(
    punct.map((t) => [t.text, t.kind]),
    [
      ['при', 'word'],
      [',', 'char'],
    ]
  );
  const cap = matchWordToGlyphs('При', index, lastUsed, () => 0);
  assert.deepEqual(
    cap.map((t) => t.text),
    ['П', 'р', 'и']
  );
});

