import type { GlyphPosition, GlyphSample, MatchedToken } from './types';

export interface GlyphIndex {
  words: Map<string, GlyphSample[]>;
  ligatures: Map<string, GlyphSample[]>;
  chars: Map<string, GlyphSample[]>;
  maxLigatureLen: number;
}

export function buildGlyphIndex(glyphs: GlyphSample[]): GlyphIndex {
  const words = new Map<string, GlyphSample[]>();
  const ligatures = new Map<string, GlyphSample[]>();
  const chars = new Map<string, GlyphSample[]>();
  let maxLigatureLen = 2;

  for (const glyph of glyphs) {
    if (!glyph.text) continue;
    if (glyph.kind === 'word') {
      const key = glyph.text;
      const arr = words.get(key) ?? [];
      arr.push(glyph);
      words.set(key, arr);
    } else if (glyph.kind === 'ligature' || glyph.text.length > 1) {
      const key = glyph.text;
      if (key.length > maxLigatureLen) maxLigatureLen = Math.min(4, key.length);
      const arr = ligatures.get(key) ?? [];
      arr.push(glyph);
      ligatures.set(key, arr);
    } else {
      const arr = chars.get(glyph.text) ?? [];
      arr.push(glyph);
      chars.set(glyph.text, arr);
    }
  }

  return { words, ligatures, chars, maxLigatureLen };
}

function pickNonRepeating(
  candidates: GlyphSample[],
  position: GlyphPosition,
  lastUsedIdByKey: Map<string, string>,
  key: string,
  nextRandom: () => number
): GlyphSample | null {
  if (candidates.length === 0) return null;

  // Prefer position-matched allographs (start / mid / end) if available
  const posMatched = candidates.filter((g) => g.position === position);
  const pool = posMatched.length > 0 ? posMatched : candidates;

  if (pool.length === 1) {
    lastUsedIdByKey.set(key, pool[0].id);
    return pool[0];
  }

  const lastId = lastUsedIdByKey.get(key);
  const filtered = lastId ? pool.filter((g) => g.id !== lastId) : pool;
  const activePool = filtered.length > 0 ? filtered : pool;
  const chosen = activePool[Math.floor(nextRandom() * activePool.length) % activePool.length];
  lastUsedIdByKey.set(key, chosen.id);
  return chosen;
}

/**
 * Greedily segments a word into:
 * 1) Whole-word sprite (if exact word exists in user's handwriting bank)
 * 2) Longest available 2-3+ char ligatures
 * 3) Positional single-character allographs (start/mid/end) without consecutive repeats
 */
export function matchWordToGlyphs(
  word: string,
  index: GlyphIndex,
  lastUsedIdByKey: Map<string, string>,
  nextRandom: () => number
): MatchedToken[] {
  if (!word) return [];

  // 1. Keep exact case; split surrounding punctuation so whole words & ligatures still match cleanly
  const whole = index.words.get(word);
  if (whole && whole.length > 0) {
    const picked = pickNonRepeating(
      whole,
      'any',
      lastUsedIdByKey,
      `word:${word}`,
      nextRandom
    );
    if (picked) {
      return [{ text: word, glyph: picked, kind: 'word', position: 'any' }];
    }
  }
  const parts = word.match(/[\p{L}\p{M}]+|[^\p{L}\p{M}]+/gu);
  if (parts && parts.length > 1) {
    return parts.flatMap((part) => matchWordToGlyphs(part, index, lastUsedIdByKey, nextRandom));
  }

  // 2. Greedy left-to-right ligature & allograph matching
  const tokens: MatchedToken[] = [];
  const chars = Array.from(word);
  let i = 0;

  while (i < chars.length) {
    let matched = false;
    const maxLen = Math.min(index.maxLigatureLen, chars.length - i);

    for (let len = maxLen; len >= 2; len--) {
      const slice = chars.slice(i, i + len).join('');
      const ligCandidates = index.ligatures.get(slice);
      if (ligCandidates && ligCandidates.length > 0) {
        const position: GlyphPosition =
          i === 0 ? 'start' : i + len === chars.length ? 'end' : 'mid';
        const picked = pickNonRepeating(
          ligCandidates,
          position,
          lastUsedIdByKey,
          `lig:${slice}`,
          nextRandom
        );
        if (picked) {
          tokens.push({ text: slice, glyph: picked, kind: 'ligature', position });
          i += len;
          matched = true;
          break;
        }
      }
    }

    if (!matched) {
      const ch = chars[i];
      const position: GlyphPosition =
        chars.length === 1 ? 'any' : i === 0 ? 'start' : i === chars.length - 1 ? 'end' : 'mid';
      const charCandidates = index.chars.get(ch) ?? [];
      const picked = pickNonRepeating(
        charCandidates,
        position,
        lastUsedIdByKey,
        `ch:${ch}`,
        nextRandom
      );
      tokens.push({
        text: ch,
        glyph: picked,
        kind: 'char',
        position,
      });
      i += 1;
    }
  }

  return tokens;
}

export interface BankCoverageReport {
  lowercaseCovered: string[];
  lowercaseMissing: string[];
  uppercaseCovered: string[];
  uppercaseMissing: string[];
  digitsCovered: string[];
  digitsMissing: string[];
  ligatureCount: number;
  wordCount: number;
  totalAllographs: number;
  coveragePercent: number;
}

export function computeBankCoverage(
  glyphs: GlyphSample[],
  coreLower: string[],
  coreUpper: string[],
  coreDigits: string[]
): BankCoverageReport {
  const charSet = new Set<string>();
  let ligatureCount = 0;
  let wordCount = 0;
  let totalAllographs = 0;

  for (const g of glyphs) {
    if (g.kind === 'word') {
      wordCount++;
    } else if (g.kind === 'ligature' || g.text.length > 1) {
      ligatureCount++;
    } else {
      charSet.add(g.text);
      totalAllographs++;
    }
  }

  const lowercaseCovered = coreLower.filter((c) => charSet.has(c));
  const lowercaseMissing = coreLower.filter((c) => !charSet.has(c));
  const uppercaseCovered = coreUpper.filter((c) => charSet.has(c));
  const uppercaseMissing = coreUpper.filter((c) => !charSet.has(c));
  const digitsCovered = coreDigits.filter((c) => charSet.has(c));
  const digitsMissing = coreDigits.filter((c) => !charSet.has(c));

  // Weighted coverage: lowercase carries 65%, uppercase 20%, digits/punct 15%
  const lowerRatio = coreLower.length ? lowercaseCovered.length / coreLower.length : 1;
  const upperRatio = coreUpper.length ? uppercaseCovered.length / coreUpper.length : 1;
  const digitRatio = coreDigits.length ? digitsCovered.length / coreDigits.length : 1;
  const coveragePercent = Math.round((lowerRatio * 0.65 + upperRatio * 0.2 + digitRatio * 0.15) * 100);

  return {
    lowercaseCovered,
    lowercaseMissing,
    uppercaseCovered,
    uppercaseMissing,
    digitsCovered,
    digitsMissing,
    ligatureCount,
    wordCount,
    totalAllographs,
    coveragePercent,
  };
}
