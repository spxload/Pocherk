import type { PrinterProfile } from '../types/print';

const STORAGE_KEY = 'duplex_print_profiles_v1';

export const DEFAULT_PRINTER_PROFILES: PrinterProfile[] = [
  {
    id: 'preset-standard-faceup',
    name: 'Стандартный (выдача лицом вверх)',
    trayOrder: 'face-up-reverse',
    flipEdge: 'long-edge',
    rotateEven180: false,
    oddPageHandling: 'insert-blank',
    marginPreset: 'word-original',
    bindingGutterMm: 0,
  },
  {
    id: 'preset-facedown-180',
    name: 'Нижний лоток (выдача лицом вниз)',
    trayOrder: 'face-down-normal',
    flipEdge: 'long-edge',
    rotateEven180: false,
    oddPageHandling: 'insert-blank',
    marginPreset: 'safe-fit',
    bindingGutterMm: 0,
  },
  {
    id: 'preset-short-edge-180',
    name: 'Короткий край (блокнот · 180°)',
    trayOrder: 'face-up-reverse',
    flipEdge: 'short-edge',
    rotateEven180: true,
    oddPageHandling: 'insert-blank',
    marginPreset: 'safe-fit',
    bindingGutterMm: 0,
  },
];

export function loadPrinterProfiles(): PrinterProfile[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PRINTER_PROFILES;
    const parsed = JSON.parse(raw) as PrinterProfile[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return DEFAULT_PRINTER_PROFILES;
    }
    return parsed;
  } catch {
    return DEFAULT_PRINTER_PROFILES;
  }
}

export function savePrinterProfiles(profiles: PrinterProfile[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // Ignore storage quota errors in private browsing
  }
}
