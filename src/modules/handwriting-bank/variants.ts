import type { HandwritingBank, GlyphSample } from './types';

export type Choices = Record<string, string>;
const key = (id: string) => 'pocherk:variants:' + id;
export function loadChoices(id: string): Choices {
  try {
    const v = JSON.parse(localStorage.getItem(key(id)) || '{}');
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* local files may not have storage */ }
  return {};
}
export function saveChoices(id: string, choices: Choices) {
  try { localStorage.setItem(key(id), JSON.stringify(choices)); } catch { /* session only */ }
}
export function variantGroups(glyphs: GlyphSample[]) {
  const groups = new Map<string, GlyphSample[]>();
  for (const g of glyphs) {
    if (g.kind !== 'char') continue;
    const list = groups.get(g.text) ?? [];
    list.push(g);
    groups.set(g.text, list);
  }
  return [...groups].filter(([, list]) => list.length > 1)
    .sort(([a], [b]) => Number(/\p{L}/u.test(a)) - Number(/\p{L}/u.test(b)));
}
export function applyChoices(bank: HandwritingBank, choices: Choices): HandwritingBank {
  // Validate preferences against the active bank so stale ids never remove a character.
  const locked = new Set(bank.glyphs.filter(g => g.kind === 'char' && choices[g.text] === g.id).map(g => g.text));
  if (!locked.size) return bank;
  return {...bank, glyphs: bank.glyphs.filter(g =>
    g.kind !== 'char' || !locked.has(g.text) || choices[g.text] === g.id)};
}
