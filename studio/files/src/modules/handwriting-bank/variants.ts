import type { HandwritingBank, GlyphSample } from './types';

export type Choices = Record<string, string>;
export type VariantSlot = 'primary' | 'codex';

export const variantStorageKey = (id: string, slot: VariantSlot = 'primary'): string =>
  slot === 'codex' ? `pocherk:variants:codex:${id}` : `pocherk:variants:${id}`;

export function loadChoices(id: string, slot: VariantSlot = 'primary'): Choices {
  try {
    const parsed = JSON.parse(localStorage.getItem(variantStorageKey(id, slot)) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Choices;
    }
  } catch {
    // Restricted storage contexts fall back to session-only state
  }
  return {};
}

export function saveChoices(id: string, choices: Choices, slot: VariantSlot = 'primary'): void {
  try {
    localStorage.setItem(variantStorageKey(id, slot), JSON.stringify(choices));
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

export function getLockedChars(
  bank: HandwritingBank | null | undefined,
  choices: Choices
): Set<string> {
  const locked = new Set<string>();
  if (!bank) return locked;
  for (const g of bank.glyphs) {
    if (g.kind === 'char' && choices[g.text] === g.id) {
      locked.add(g.text);
    }
  }
  return locked;
}

export function applyChoices(bank: HandwritingBank, choices: Choices): HandwritingBank {
  // Validate preferences against the active bank so stale IDs never remove a character
  const locked = getLockedChars(bank, choices);
  if (!locked.size) return bank;
  return {
    ...bank,
    glyphs: bank.glyphs.filter(
      (g) => g.kind !== 'char' || !locked.has(g.text) || choices[g.text] === g.id
    ),
  };
}
