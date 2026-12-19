import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasMeaningfulText,
  isDocxSectionEmpty,
  isDomNodeEmpty,
  type MinimalElementLike,
} from './docxCleanup';

function makeNode(
  tagName: string,
  textContent: string | null,
  children: MinimalElementLike[] = []
): MinimalElementLike {
  const collect = (node: MinimalElementLike, pred: (n: MinimalElementLike) => boolean): MinimalElementLike[] => {
    const res: MinimalElementLike[] = [];
    for (const c of Array.from(node.children || [])) {
      if (pred(c)) res.push(c);
      res.push(...collect(c, pred));
    }
    return res;
  };

  return {
    tagName,
    textContent,
    children,
    querySelectorAll(selector: string) {
      const wanted = new Set(selector.split(',').map((s) => s.trim().toUpperCase()));
      return collect(this, (n) => wanted.has(n.tagName.toUpperCase()));
    },
  };
}

test('hasMeaningfulText ignores spaces, NBSP, and zero-width characters', () => {
  assert.equal(hasMeaningfulText(''), false);
  assert.equal(hasMeaningfulText('   \u00A0\u200B\n\t '), false);
  assert.equal(hasMeaningfulText('  Текст  '), true);
});

test('isDomNodeEmpty detects empty paragraphs vs paragraphs with text or images', () => {
  const emptyP = makeNode('P', '\u00A0 \n');
  assert.equal(isDomNodeEmpty(emptyP), true);

  const imgP = makeNode('P', '', [makeNode('IMG', null)]);
  assert.equal(isDomNodeEmpty(imgP), false);

  const textP = makeNode('P', 'Договор № 1');
  assert.equal(isDomNodeEmpty(textP), false);
});

test('isDocxSectionEmpty ignores phantom header/footer sections with empty article body', () => {
  const phantomSection = makeNode('SECTION', 'Колонтитул', [
    makeNode('HEADER', 'Колонтитул'),
    makeNode('ARTICLE', '\u00A0', [makeNode('P', '\u00A0')]),
    makeNode('FOOTER', '1'),
  ]);
  assert.equal(isDocxSectionEmpty(phantomSection), true);

  const realSection = makeNode('SECTION', 'Текст', [
    makeNode('ARTICLE', 'Пункт 1.1', [makeNode('P', 'Пункт 1.1')]),
  ]);
  assert.equal(isDocxSectionEmpty(realSection), false);
});
