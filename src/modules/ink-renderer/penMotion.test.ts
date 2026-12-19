import test from 'node:test';
import assert from 'node:assert/strict';
import { place, plan, supported } from './penMotion';

function fixture(text: string) {
  const stroke = Array.from({ length: 41 }, (_, i) => [20 + 3 * i, 150, 8, 230]);
  return { text, width: 40, height: 55, refXHeightPx: 40, baselineRatio: 0.8, penPaths: [stroke] };
}
function word(text: string) {
  return Array.from(text, (c, i) => place(fixture(c), i * 40, 0, 1, 1, 0, 1, 80, 70));
}
test('Reject absent or broken trajectories and keep the bitmap fallback', () => {
  const a = fixture('о');
  assert.ok(supported(a));
  assert.ok(!supported(null));
  assert.ok(!supported({ ...a, penPaths: [] }));
  assert.ok(
    !supported({
      ...a,
      penPaths: [
        [
          [40, 40, 8, 255],
          [80, 40, 8, 255],
        ],
      ],
    }),
  );
  assert.ok(!supported({ ...a, penPaths: [[[NaN, 40, 8, 255]]] }));
});
test('Only link letters of the same script before a lowercase letter', () => {
  for (const w of ['Ма', 'ая', 'go', 'Ян', 'Hi']) assert.ok(plan(word(w)).links[0].pts.length);
  for (const w of ['ab', 'бм', 'мама']) assert.ok(plan(word(w), 0).links.every((l) => !l.pts.length));
  for (const w of ['1а', 'б1', 'аБ', 'aа', '-а', 'я,', '12', '!a', 'ВA'])
    assert.equal(plan(word(w)).links[0].pts.length, 0);
});
test('Short entry spurs are retraced without a jump; long tails stay separate', () => {
  const letters = word('аяа');
  // A vertical lead-in and terminal keep both anchors on the exposed boundary.
  const stem = letters[1].main;
  for (let i = 0; i < 12; i++) Object.assign(stem[i], { x: stem[12].x, y: stem[12].y + i - 12 });
  for (let i = 36; i < stem.length; i++)
    Object.assign(stem[i], { x: stem[35].x, y: stem[35].y + i - 35 });
  letters[1].edges[0] = [{ i: 12, score: 0 }];
  letters[1].edges[1] = [{ i: 35, score: 0 }];
  const r = plan(letters);
  assert.ok(r.links.every((l) => l.pts.length));
  const pts = r.runs.flat();
  for (const g of letters) for (const p of g.main) assert.ok(pts.includes(p));
  for (const s of r.runs)
    for (let i = 1; i < s.length; i++) {
      assert.ok(Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y) < 2);
    }
  const separate = word('ба');
  const longStem = separate[1].main;
  for (let i = 0; i < 20; i++)
    Object.assign(longStem[i], { x: longStem[20].x, y: longStem[20].y + i - 20 });
  separate[1].edges[0] = [{ i: 20, score: 0 }];
  assert.equal(plan(separate).runs.length, 2);
});
