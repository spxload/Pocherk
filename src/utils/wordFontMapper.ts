/**
 * Rewrites Microsoft Office font names into fallback chains backed by metric-compatible
 * Cyrillic Google Fonts (Carlito = Calibri, Caladea = Cambria, Tinos = Times New Roman,
 * Arimo = Arial, Cousine = Courier New) so text metrics and line breaks match PC Word 1:1.
 */
const FONT_REPLACEMENTS: Array<[RegExp, string]> = [
  [/(['"]?)Times New Roman\1/gi, "'Times New Roman', 'Tinos', serif"],
  [/(['"]?)Calibri Light\1/gi, "'Calibri Light', 'Calibri', 'Carlito', sans-serif"],
  [/(['"]?)Calibri\1/gi, "'Calibri', 'Carlito', sans-serif"],
  [/(['"]?)Aptos\1/gi, "'Aptos', 'Calibri', 'Carlito', 'Arimo', sans-serif"],
  [/(['"]?)Cambria\1/gi, "'Cambria', 'Caladea', serif"],
  [/(['"]?)Arial\1/gi, "'Arial', 'Arimo', sans-serif"],
  [/(['"]?)Courier New\1/gi, "'Courier New', 'Cousine', monospace"],
  [/(['"]?)Segoe UI\1/gi, "'Segoe UI', 'Arimo', sans-serif"],
];

export function mapWordFontTokens(input: string): string {
  if (!input) return input;
  let result = input;
  for (const [pattern, replacement] of FONT_REPLACEMENTS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
