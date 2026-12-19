import type { HandwritingBank, HandwritingStyleDNA } from './types';

export const DEFAULT_STYLE_DNA: HandwritingStyleDNA = {
  slantDeg: 2.0,
  xHeightMm: 3.15,
  widthScale: 1.04,
  letterSpacing: -0.075,
  wordSpacing: 1.04,
  lineHeightMultiplier: 1.0,
  inkDensity: 0.96,
  strokeWeight: 0.92,
  baselineWaveMm: 0.16,
  wordTiltJitterDeg: 0.28,
  fatigueAmount: 0.18,
  mistakeRate: 0.02,
  cursiveJoin: 0.88,
  inkColorHex: '#202d54',
  fallbackFontFamily: 'Bad Script',
};

export function createDefaultHandwritingBank(): HandwritingBank {
  return {
    id: 'bank-personal-default',
    name: 'Мой почерк (из реальных фото)',
    updatedAt: Date.now(),
    style: { ...DEFAULT_STYLE_DNA },
    glyphs: [],
    sourceSampleNames: [],
    verificationHistory: [],
  };
}

/** Most frequent Russian 2- and 3-letter cursive ligatures for automatic extraction prioritization */
export const PRIORITY_RUSSIAN_LIGATURES: readonly string[] = [
  'ого', 'ени', 'про', 'при', 'ние', 'ост', 'ств', 'ель', 'ать', 'ить', 'что', 'как', 'для', 'или', 'при',
  'ст', 'но', 'ен', 'то', 'на', 'ов', 'ни', 'ра', 'ко', 'ро', 'по', 'пр', 'ть', 'ся', 'ал', 'ор', 'ер',
  'ли', 'ре', 'ос', 'ан', 'не', 'во', 'от', 'та', 'те', 'ин', 'ет', 'ит', 'ом', 'ам', 'ем', 'им', 'де',
  'ве', 'ме', 'пе', 'се', 'ле', 'ке', 'до', 'со', 'мо', 'ло', 'за', 'ка', 'ма', 'ла', 'ва', 'да', 'па',
];

/** Frequent short Russian words worth preserving as intact whole-word sprites */
export const PRIORITY_WHOLE_WORDS: readonly string[] = [
  'и', 'в', 'на', 'не', 'что', 'как', 'это', 'для', 'при', 'или', 'по', 'из', 'от', 'до', 'но',
  'же', 'бы', 'так', 'все', 'его', 'они', 'к', 'с', 'у', 'о', 'а', 'за', 'под', 'над', 'без', 'уже',
];

export const CORE_RUSSIAN_LOWERCASE = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя'.split('');
export const CORE_RUSSIAN_UPPERCASE = CORE_RUSSIAN_LOWERCASE.map((ch) => ch.toUpperCase());
export const CORE_DIGITS_AND_PUNCT = '0123456789.,:;!?()-+=/%'.split('');

export function clampStyleDNA(style: HandwritingStyleDNA): HandwritingStyleDNA {
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
  return {
    ...style,
    slantDeg: Number(clamp(style.slantDeg, -18, 24).toFixed(2)),
    xHeightMm: Number(clamp(style.xHeightMm, 2.2, 5.6).toFixed(2)),
    widthScale: Number(clamp(style.widthScale, 0.72, 1.38).toFixed(3)),
    letterSpacing: Number(clamp(style.letterSpacing, -0.18, 0.35).toFixed(3)),
    wordSpacing: Number(clamp(style.wordSpacing, 0.45, 1.65).toFixed(3)),
    lineHeightMultiplier: Number(clamp(style.lineHeightMultiplier, 0.8, 1.35).toFixed(3)),
    inkDensity: Number(clamp(style.inkDensity, 0.45, 1.0).toFixed(3)),
    strokeWeight: Number(clamp(style.strokeWeight, 0.65, 1.5).toFixed(3)),
    baselineWaveMm: Number(clamp(style.baselineWaveMm, 0, 1.5).toFixed(2)),
    wordTiltJitterDeg: Number(clamp(style.wordTiltJitterDeg, 0, 2.4).toFixed(2)),
    fatigueAmount: Number(clamp(style.fatigueAmount, 0, 1).toFixed(2)),
    mistakeRate: Number(clamp(style.mistakeRate, 0, 1).toFixed(2)),
    cursiveJoin: Number(clamp(style.cursiveJoin, 0, 1).toFixed(2)),
  };
}
