import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleConspectDocxBytes, convertDocxToConspect } from './docxToConspect';
import { parseConspectText } from './textParser';
import {
  hasHandwrittenSymbolStroke,
  SUPPORTED_HANDWRITTEN_SYMBOLS,
} from '../ink-renderer/symbolStrokeRenderer';

test('convertDocxToConspect parses real Word .docx headings, highlights, OMML math, lists, and tables', async () => {
  const bytes = await buildSampleConspectDocxBytes();
  const res = await convertDocxToConspect(bytes);

  assert.ok(res.stats.headings >= 2);
  assert.equal(res.stats.tables, 1);
  assert.ok(res.stats.formulas >= 1);
  assert.equal(res.stats.listItems, 2);

  assert.ok(res.conspectText.includes('# Лекция №5. Электростатика и закон Кулона'));
  assert.ok(res.conspectText.includes('==Электрический заряд=='));
  assert.ok(res.conspectText.includes('__притягиваются__'));
  assert.ok(res.conspectText.includes('^{9}') || res.conspectText.includes('^9'));
  assert.ok(res.conspectText.includes('| Величина | Обозначение | Формула и единица |'));
  assert.ok(res.conspectText.includes('(|q₁·q₂|)/(r^{2})') || res.conspectText.includes('|q₁·q₂|'));

  // Ensure the generated text parses cleanly into structured conspectus blocks including a table
  const blocks = parseConspectText(res.conspectText);
  assert.ok(blocks.some((b) => b.kind === 'heading1'));
  assert.ok(blocks.some((b) => b.kind === 'table' && (b.tableRows?.length ?? 0) === 4));
  assert.ok(blocks.some((b) => b.kind === 'bullet'));
});

test('symbolStrokeRenderer covers essential Russian academic, Greek, math, and arrow symbols', () => {
  assert.ok(SUPPORTED_HANDWRITTEN_SYMBOLS.length >= 60);
  for (const ch of ['Δ', 'α', 'β', 'η', 'λ', 'μ', 'π', 'φ', 'ω', '∑', '∫', '√', '∞', '≈', '≠', '≤', '≥', '±', '·', '→', '⇒', '⇔', '°', '№', '§', '«', '»', '—']) {
    assert.equal(hasHandwrittenSymbolStroke(ch), true, `Missing handwritten stroke spec for ${ch}`);
  }
});
