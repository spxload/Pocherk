const RUSSIAN_LETTER_WORDS: Record<string, string> = {
  а: 'анализ',
  б: 'быстрый',
  в: 'время',
  г: 'график',
  д: 'данные',
  е: 'если',
  ё: 'объём',
  ж: 'жизнь',
  з: 'закон',
  и: 'итоги',
  й: 'важный',
  к: 'конспект',
  л: 'лекция',
  м: 'модель',
  н: 'наука',
  о: 'основа',
  п: 'процесс',
  р: 'работа',
  с: 'система',
  т: 'теория',
  у: 'уровень',
  ф: 'формула',
  х: 'химия',
  ц: 'центр',
  ч: 'число',
  ш: 'шкала',
  щ: 'вещество',
  ъ: 'объект',
  ы: 'вывод',
  ь: 'связь',
  э: 'энергия',
  ю: 'плюс',
  я: 'явление',
};

/**
 * Generates compact natural Russian phrases covering ONLY the characters missing from the user's bank.
 * Writing real words instead of isolated grid squares keeps natural cursive slant and ligatures!
 */
export function buildMissingCharsNaturalLines(
  missingLower: string[],
  missingUpper: string[],
  missingDigits: string[]
): string[] {
  const lines: string[] = [];

  if (missingLower.length > 0) {
    const words: string[] = [];
    const seen = new Set<string>();
    for (const ch of missingLower) {
      const w = RUSSIAN_LETTER_WORDS[ch] ?? ch;
      if (!seen.has(w)) {
        seen.add(w);
        words.push(w);
      }
    }
    for (let i = 0; i < words.length; i += 4) {
      lines.push(words.slice(i, i + 4).join(', '));
    }
  }

  if (missingUpper.length > 0) {
    const capsWords = missingUpper.map((ch) => {
      const base = RUSSIAN_LETTER_WORDS[ch.toLowerCase()];
      return base ? ch + base.slice(1) : ch;
    });
    for (let i = 0; i < capsWords.length; i += 4) {
      lines.push(capsWords.slice(i, i + 4).join(' · '));
    }
  }

  if (missingDigits.length > 0) {
    lines.push('12345 67890 (1 + 2 = 3; 45% − 10/2 = 40!)');
    lines.push('Δ α β γ π λ μ φ ω ∑ ∫ √ ≈ ≠ ≤ ≥ ± → ⇒ № § ° «»');
  }

  // Always add high-value Russian ligatures line if missing > 5 letters
  if (missingLower.length > 5) {
    lines.push('просто при этом для того чтобы решение системы было точным');
  }

  return lines;
}
