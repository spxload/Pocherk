const RU_VOWELS = new Set('аеёиоуыэюяАЕЁИОУЫЭЮЯ');
const RU_SIGNS = new Set('ьъйЬЪЙ');
const RU_LETTERS = /^[а-яёА-ЯЁ]+$/;

/**
 * Returns valid Russian syllabic hyphenation break indices for a word.
 * Never leaves 1 letter orphaned on either side, never breaks before ь/ъ/й,
 * and ensures each side contains at least one vowel.
 */
export function findRussianHyphenationPoints(word: string): number[] {
  if (word.length < 5 || !RU_LETTERS.test(word)) {
    return [];
  }

  const chars = Array.from(word);
  const vowelIndices: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (RU_VOWELS.has(chars[i])) vowelIndices.push(i);
  }
  if (vowelIndices.length < 2) return [];

  const points: number[] = [];

  for (let i = 2; i <= chars.length - 2; i++) {
    const prev = chars[i - 1];
    const curr = chars[i];

    // Never start next line with ь, ъ, й
    if (RU_SIGNS.has(curr)) continue;

    // Both sides must have at least one vowel
    const hasLeftVowel = vowelIndices.some((v) => v < i);
    const hasRightVowel = vowelIndices.some((v) => v >= i);
    if (!hasLeftVowel || !hasRightVowel) continue;

    // Allow break right after vowel (open syllable), after ь/ъ/й, or between two consonants (e.g. кон-спект)
    const isPrevVowel = RU_VOWELS.has(prev);
    const isPrevSign = RU_SIGNS.has(prev);
    const isCurrVowel = RU_VOWELS.has(curr);

    if (isPrevSign) {
      points.push(i);
    } else if (isPrevVowel && !isCurrVowel) {
      // Avoid breaking right before a single consonant followed by ь/ъ
      if (i + 1 < chars.length && RU_SIGNS.has(chars[i + 1])) continue;
      points.push(i);
    } else if (!isPrevVowel && !isCurrVowel) {
      // Break between consonant cluster (e.g. с-т, н-с, р-м), keeping at least 1 consonant with next vowel
      points.push(i);
    }
  }

  return points;
}

/**
 * Splits a word at the largest valid Russian hyphenation point where the prefix + '-' fits `maxChars`.
 * Returns null if no clean hyphenation fits.
 */
export function splitRussianWordForWidth(
  word: string,
  measureWidth: (text: string) => number,
  maxWidth: number
): [string, string] | null {
  // Strip trailing punctuation only for hyphenation calculation, keep it on second half
  const match = word.match(/^([а-яёА-ЯЁ]+)([^а-яёА-ЯЁ]*)$/);
  if (!match) return null;
  const [, letters, trailing] = match;
  const points = findRussianHyphenationPoints(letters);
  if (points.length === 0) return null;

  for (let idx = points.length - 1; idx >= 0; idx--) {
    const cut = points[idx];
    const firstPart = `${letters.slice(0, cut)}-`;
    if (measureWidth(firstPart) <= maxWidth) {
      return [firstPart, `${letters.slice(cut)}${trailing}`];
    }
  }
  return null;
}
