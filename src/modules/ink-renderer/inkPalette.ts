export interface InkShadePreset {
  id: string;
  code: string;
  name: string;
  penType: string;
  hex: string;
}

/**
 * 8 inkjet-calibrated blue/violet/black pen ink shades.
 * Tuned slightly less saturated than pure digital #0000FF so inkjet prints on 65-80gsm paper
 * closely match real ballpoint / gel ink under daylight.
 */
export const INK_SHADE_PRESETS: InkShadePreset[] = [
  {
    id: 'personal-navy',
    code: 'B0',
    name: 'Моя ручка (тёмно-синяя)',
    penType: 'Калибровано по вашим фото тетради',
    hex: '#253152',
  },
  {
    id: 'bic-classic',
    code: 'B1',
    name: 'Шариковая классика',
    penType: 'Bic / ErichKrause синяя',
    hex: '#1d3c8e',
  },
  {
    id: 'pilot-royal',
    code: 'B2',
    name: 'Ярко-синяя шариковая',
    penType: 'Pilot BPS-GP / масляная',
    hex: '#1c4fb8',
  },
  {
    id: 'violet-ballpoint',
    code: 'B3',
    name: 'Сине-фиолетовая паста',
    penType: 'Советская / Brauberg шариковая',
    hex: '#2c3186',
  },
  {
    id: 'deep-navy',
    code: 'B4',
    name: 'Тёмно-синяя гелевая',
    penType: 'Гелевая 0.5 мм (плотная)',
    hex: '#13245c',
  },
  {
    id: 'cobalt-soft',
    code: 'B5',
    name: 'Мягкий кобальт',
    penType: 'Светлая шариковая (слабый нажим)',
    hex: '#2b55a8',
  },
  {
    id: 'indigo-gel',
    code: 'B6',
    name: 'Индиго / роллер',
    penType: 'Роллер / чернильная синяя',
    hex: '#1e2c6b',
  },
  {
    id: 'graphite-black',
    code: 'K1',
    name: 'Чёрная гелевая',
    penType: 'Гелевая чёрная 0.5 мм',
    hex: '#1b1d24',
  },
  {
    id: 'soft-black',
    code: 'K2',
    name: 'Чёрная шариковая',
    penType: 'Шариковая чёрная (с серым подтоном)',
    hex: '#2c303a',
  },
];

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return { r: 29, g: 60, b: 142 };
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

export function rgbaString(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}
