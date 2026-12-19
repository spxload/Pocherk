import type { HandwritingBank, GlyphSample } from './types';

export type Choices = Record<string, string>;

const storageKey = (id: string) => `pocherk:variants:${id}`;

export function loadChoices(id: string): Choices {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(id)) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Choices;
    }
  } catch {
    // Restricted storage contexts fall back to session-only state
  }
  return {};
}

export function saveChoices(id: string, choices: Choices): void {
  try {
    localStorage.setItem(storageKey(id), JSON.stringify(choices));
  } catch {
    // Ignore storage quota errors
  }
}

export function variantGroups(glyphs: GlyphSample[]): Array<[string, GlyphSample[]]> {
  const groups = new Map<string, GlyphSample[]>();
  for (const g of glyphs) {
    if (g.kind !== 'char') continue;
    const list = groups.get(g.text) ?? [];
    list.push(g);
    groups.set(g.text, list);
  }
  return [...groups]
    .filter(([, list]) => list.length > 1)
    .sort(([a], [b]) => Number(/\p{L}/u.test(a)) - Number(/\p{L}/u.test(b)));
}

export function applyChoices(bank: HandwritingBank, choices: Choices): HandwritingBank {
  // Validate preferences against the active bank so stale IDs never remove a character
  const locked = new Set(
    bank.glyphs
      .filter((g) => g.kind === 'char' && choices[g.text] === g.id)
      .map((g) => g.text)
  );
  if (!locked.size) return bank;
  return {
    ...bank,
    glyphs: bank.glyphs.filter(
      (g) => g.kind !== 'char' || !locked.has(g.text) || choices[g.text] === g.id
    ),
  };
}
