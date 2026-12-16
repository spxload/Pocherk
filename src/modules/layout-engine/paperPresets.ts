import type { PaperFormat } from '../../types/print';

export type PaperPattern = 'blank' | 'grid' | 'lined' | 'dotgrid';

export type PaperPresetId =
  | 'a5-blank'
  | 'a5-grid-real'
  | 'a5-grid-printbg'
  | 'a5-bleed-on-a4'
  | 'a5-ring-grid'
  | 'a5-lined-real'
  | 'a4-grid-printbg'
  | 'a4-grid-real'
  | 'a4-lined-printbg'
  | 'a4-blank';

export type PunchHolePreset =
  | 'none'
  | 'a5-4ring'
  | 'a5-2ring'
  | 'a5-6ring'
  | 'a4-2ring'
  | 'a4-4ring';

export interface PunchHolePresetMeta {
  id: PunchHolePreset;
  format: PaperFormat | 'ANY';
  shortLabel: string;
  title: string;
  subtitle: string;
}

export const PUNCH_HOLE_PRESETS: PunchHolePresetMeta[] = [
  {
    id: 'none',
    format: 'ANY',
    shortLabel: 'Без меток',
    title: 'Без меток дырокола',
    subtitle: 'Обычный лист без перфорации',
  },
  {
    id: 'a5-4ring',
    format: 'A5',
    shortLabel: '4 кольца (45-65-45)',
    title: 'A5 · 4 кольца (блочная тетрадь РФ)',
    subtitle: '45–65–45 мм · отступ центра 10 мм от края · Ø 5.5 мм',
  },
  {
    id: 'a5-2ring',
    format: 'A5',
    shortLabel: '2 отв. (80 мм)',
    title: 'A5 · Стандартный дырокол (2 отв.)',
    subtitle: '80 мм по центру (65 и 145 мм) · отступ 12 мм · Ø 6 мм',
  },
  {
    id: 'a5-6ring',
    format: 'A5',
    shortLabel: '6 колец (органайзер)',
    title: 'A5 · 6 колец (планер / Filofax)',
    subtitle: '19–19–70–19–19 мм · отступ 10 мм · Ø 5 мм',
  },
  {
    id: 'a4-2ring',
    format: 'A4',
    shortLabel: '2 отв. (ISO 80 мм)',
    title: 'A4 · Стандартный дырокол ISO 838 (2 отв.)',
    subtitle: '80 мм по центру (108.5 и 188.5 мм) · отступ 12 мм · Ø 6 мм',
  },
  {
    id: 'a4-4ring',
    format: 'A4',
    shortLabel: '4 кольца (80-80-80)',
    title: 'A4 · 4 кольца (папка-регистратор)',
    subtitle: '80–80–80 мм (28.5 / 108.5 / 188.5 / 268.5 мм) · отступ 12 мм · Ø 6 мм',
  },
];

export interface PunchHoleSpec {
  preset: PunchHolePreset;
  centers: Array<{ xMm: number; yMm: number }>;
  diameterMm: number;
  edgeOffsetMm: number;
  /** Minimum inner margin (mm) so text and handwritten tables never collide with punched holes */
  safeInnerMarginMm: number;
}

export function getDefaultPunchPresetForFormat(format: PaperFormat): PunchHolePreset {
  return format === 'A4' ? 'a4-2ring' : 'a5-4ring';
}

/**
 * Computes exact physical millimeter coordinates for standard Russian & ISO hole punches.
 * Centers automatically mirror between left (front/odd) and right (back/even) edges.
 */
export function getPunchHoleSpec(
  preset: PunchHolePreset,
  widthMm: number,
  heightMm: number,
  onLeft: boolean
): PunchHoleSpec {
  if (preset === 'none') {
    return {
      preset: 'none',
      centers: [],
      diameterMm: 0,
      edgeOffsetMm: 0,
      safeInnerMarginMm: 0,
    };
  }

  const centerY = heightMm / 2;
  let yPositions: number[] = [];
  let edgeOffsetMm = 12.0;
  let diameterMm = 6.0;

  switch (preset) {
    case 'a5-4ring':
      // Classic Russian A5 4-ring binder block: 45 - 65 - 45 mm centered vertically (27.5, 72.5, 137.5, 182.5 on 210mm)
      edgeOffsetMm = 10.0;
      diameterMm = 5.5;
      yPositions = [
        centerY - 32.5 - 45,
        centerY - 32.5,
        centerY + 32.5,
        centerY + 32.5 + 45,
      ];
      break;
    case 'a5-2ring':
      // Standard 80 mm 2-hole punch centered on A5 (65 and 145 mm on 210 mm)
      edgeOffsetMm = 12.0;
      diameterMm = 6.0;
      yPositions = [centerY - 40, centerY + 40];
      break;
    case 'a5-6ring':
      // A5 6-ring organizer: 19 - 19 - 70 - 19 - 19 mm centered vertically (32, 51, 70, 140, 159, 178)
      edgeOffsetMm = 10.0;
      diameterMm = 5.0;
      yPositions = [
        centerY - 35 - 38,
        centerY - 35 - 19,
        centerY - 35,
        centerY + 35,
        centerY + 35 + 19,
        centerY + 35 + 38,
      ];
      break;
    case 'a4-2ring':
      // ISO 838 standard 80 mm 2-hole punch centered on A4 (108.5 and 188.5 mm on 297 mm)
      edgeOffsetMm = 12.0;
      diameterMm = 6.0;
      yPositions = [centerY - 40, centerY + 40];
      break;
    case 'a4-4ring':
      // ISO 80-80-80 mm 4-ring binder centered on A4 (28.5, 108.5, 188.5, 268.5 mm on 297 mm)
      edgeOffsetMm = 12.0;
      diameterMm = 6.0;
      yPositions = [centerY - 120, centerY - 40, centerY + 40, centerY + 120];
      break;
  }

  const xMm = onLeft ? edgeOffsetMm : widthMm - edgeOffsetMm;
  // Filter to sheet bounds just in case a custom paper height is ever passed
  const centers = yPositions
    .filter((y) => y >= 8 && y <= heightMm - 8)
    .map((yMm) => ({
      xMm: Math.round(xMm * 100) / 100,
      yMm: Math.round(yMm * 100) / 100,
    }));

  // Keep >= 5.5 mm clear buffer past hole edge so text/tables never get punched through
  const safeInnerMarginMm = Math.ceil(edgeOffsetMm + diameterMm / 2 + 5.5);

  return {
    preset,
    centers,
    diameterMm,
    edgeOffsetMm,
    safeInnerMarginMm,
  };
}

export interface PaperCalibration {
  presetId: PaperPresetId;
  paperFormat: PaperFormat; // 'A5' or 'A4'
  widthMm: number;
  heightMm: number;
  pattern: PaperPattern;
  /** When true, grid/lines are rendered ONLY on screen preview and omitted from print/PDF (for real notebook sheets!) */
  inkOnlyForPrint: boolean;
  /** Cell pitch or line pitch in mm (standard Russian notebook = 5.0 mm grid, 7.0-8.0 mm lined) */
  gridPitchMm: number;
  /** Distance between handwritten baselines in mm (5.0 mm = every grid row, 10.0 mm = every 2 rows) */
  lineStepMm: number;
  /** Top margin to first baseline in mm */
  marginTopMm: number;
  /** Bottom margin in mm */
  marginBottomMm: number;
  /** Inner margin (binding/ring side) in mm */
  marginInnerMm: number;
  /** Outer margin (red field side) in mm */
  marginOuterMm: number;
  /** Mirror left/right margins on even (back) pages like a real notebook */
  mirrorMargins: boolean;
  /** Draw red vertical notebook field line */
  showRedMargin: boolean;
  /** Legacy flag synced with punchHolePreset !== 'none' */
  showRingHoles: boolean;
  /** Hole-punch geometry standard (none, a5-4ring, a5-2ring, a5-6ring, a4-2ring, a4-4ring) */
  punchHolePreset: PunchHolePreset;
  /** When true, print subtle precision target crosshairs (⊕) onto the PDF/paper for manual hole punching */
  printPunchMarks: boolean;
  /** When true on A5 paper, centers the 148x210 mm A5 page on an A4 (210x297 mm) sheet with +3mm full-bleed grid & hairline crop marks */
  printA5OnA4WithBleed?: boolean;
  /** Grid/red-margin bleed extension in mm beyond A5 trim edges when printA5OnA4WithBleed is enabled (default 3.0 mm) */
  bleedMm?: number;
  /** Subtle warm paper tint for screen preview only (0..0.2); print output is always pure white */
  paperWarmth: number;
  /** Fine printer alignment shift in mm for front (odd) pages */
  frontOffsetXMm: number;
  frontOffsetYMm: number;
  /** Fine printer alignment shift in mm for back (even) pages */
  backOffsetXMm: number;
  backOffsetYMm: number;
}

export interface PaperPresetDefinition {
  id: PaperPresetId;
  title: string;
  subtitle: string;
  config: PaperCalibration;
}

export const PAPER_PRESETS: PaperPresetDefinition[] = [
  {
    id: 'a5-grid-real',
    title: 'Тетрадь A5 в клетку (на готовый лист)',
    subtitle: '148×210 мм · Шаг 5.0 мм · В печать только чернила',
    config: {
      presetId: 'a5-grid-real',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'grid',
      inkOnlyForPrint: true,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 12.0,
      marginInnerMm: 10.0,
      marginOuterMm: 20.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.14,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a5-grid-printbg',
    title: 'Белый лист A5 → печать с клеткой 5 мм',
    subtitle: '148×210 мм · Печатает точную клетку 5.0 мм, красное поле и текст',
    config: {
      presetId: 'a5-grid-printbg',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'grid',
      inkOnlyForPrint: false,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 15.0,
      marginInnerMm: 10.0,
      marginOuterMm: 20.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      printA5OnA4WithBleed: false,
      bleedMm: 3.0,
      paperWarmth: 0.06,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a5-bleed-on-a4',
    title: 'A5 на листе A4 (вылет клетки +3 мм под обрезку)',
    subtitle: 'Печать на обычной A4 при 100% · Клетки заходят за край на +3 мм + метки реза',
    config: {
      presetId: 'a5-bleed-on-a4',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'grid',
      inkOnlyForPrint: false,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 15.0,
      marginInnerMm: 10.0,
      marginOuterMm: 20.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      printA5OnA4WithBleed: true,
      bleedMm: 3.0,
      paperWarmth: 0.04,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a5-blank',
    title: 'Чисто белый лист A5 (без сетки)',
    subtitle: '148×210 мм · Свободный конспект без клетки и полей',
    config: {
      presetId: 'a5-blank',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'blank',
      inkOnlyForPrint: true,
      gridPitchMm: 5.0,
      lineStepMm: 6.4,
      marginTopMm: 14.0,
      marginBottomMm: 14.0,
      marginInnerMm: 13.0,
      marginOuterMm: 12.0,
      mirrorMargins: true,
      showRedMargin: false,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.0,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a5-ring-grid',
    title: 'Блочный A5 на 4 кольцах (клетка)',
    subtitle: '148×210 мм · Отступ 20 мм под кольца · Только чернила',
    config: {
      presetId: 'a5-ring-grid',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'grid',
      inkOnlyForPrint: true,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 12.0,
      marginInnerMm: 20.0,
      marginOuterMm: 15.0,
      mirrorMargins: true,
      showRedMargin: false,
      showRingHoles: true,
      punchHolePreset: 'a5-4ring',
      printPunchMarks: false,
      paperWarmth: 0.1,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a4-grid-printbg',
    title: 'Белый лист A4 → печать с клеткой 5 мм',
    subtitle: '210×297 мм · Печатает точную клетку 5.0 мм, красное поле и текст',
    config: {
      presetId: 'a4-grid-printbg',
      paperFormat: 'A4',
      widthMm: 210,
      heightMm: 297,
      pattern: 'grid',
      inkOnlyForPrint: false,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 15.0,
      marginInnerMm: 15.0,
      marginOuterMm: 25.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.06,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a4-grid-real',
    title: 'Тетрадь A4 в клетку (на готовый лист)',
    subtitle: '210×297 мм · Только чернила · Для вырванных листов A4',
    config: {
      presetId: 'a4-grid-real',
      paperFormat: 'A4',
      widthMm: 210,
      heightMm: 297,
      pattern: 'grid',
      inkOnlyForPrint: true,
      gridPitchMm: 5.0,
      lineStepMm: 5.0,
      marginTopMm: 15.0,
      marginBottomMm: 15.0,
      marginInnerMm: 15.0,
      marginOuterMm: 25.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.14,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a4-blank',
    title: 'Чисто белый лист A4 (без сетки)',
    subtitle: '210×297 мм · Без разметки · Реферат или лекция от руки',
    config: {
      presetId: 'a4-blank',
      paperFormat: 'A4',
      widthMm: 210,
      heightMm: 297,
      pattern: 'blank',
      inkOnlyForPrint: true,
      gridPitchMm: 5.0,
      lineStepMm: 7.0,
      marginTopMm: 18.0,
      marginBottomMm: 18.0,
      marginInnerMm: 18.0,
      marginOuterMm: 16.0,
      mirrorMargins: true,
      showRedMargin: false,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.0,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
  {
    id: 'a5-lined-real',
    title: 'Тетрадь A5 в линейку (на готовый лист)',
    subtitle: '148×210 мм · Шаг 8 мм · В печать только чернила',
    config: {
      presetId: 'a5-lined-real',
      paperFormat: 'A5',
      widthMm: 148,
      heightMm: 210,
      pattern: 'lined',
      inkOnlyForPrint: true,
      gridPitchMm: 8.0,
      lineStepMm: 8.0,
      marginTopMm: 18.0,
      marginBottomMm: 14.0,
      marginInnerMm: 10.0,
      marginOuterMm: 20.0,
      mirrorMargins: true,
      showRedMargin: true,
      showRingHoles: false,
      punchHolePreset: 'none',
      printPunchMarks: false,
      paperWarmth: 0.12,
      frontOffsetXMm: 0,
      frontOffsetYMm: 0,
      backOffsetXMm: 0,
      backOffsetYMm: 0,
    },
  },
];

export interface OutputSheetGeometry {
  sheetFormat: PaperFormat;
  sheetWidthMm: number;
  sheetHeightMm: number;
  trimWidthMm: number;
  trimHeightMm: number;
  /** Symmetric horizontal offset of A5 trim box inside A4 carrier (31.0 mm) so front/back duplex matches to 0.00 mm */
  trimXMm: number;
  /** Symmetric vertical offset of A5 trim box inside A4 carrier (43.5 mm) */
  trimYMm: number;
  bleedMm: number;
  hasBleedCarrier: boolean;
}

export function getOutputSheetGeometry(paper: PaperCalibration): OutputSheetGeometry {
  if (paper.paperFormat === 'A5' && paper.printA5OnA4WithBleed) {
    const sheetWidthMm = 210;
    const sheetHeightMm = 297;
    const bleedMm = Math.max(0, Math.min(8, paper.bleedMm ?? 3.0));
    return {
      sheetFormat: 'A4',
      sheetWidthMm,
      sheetHeightMm,
      trimWidthMm: paper.widthMm,
      trimHeightMm: paper.heightMm,
      trimXMm: (sheetWidthMm - paper.widthMm) / 2,
      trimYMm: (sheetHeightMm - paper.heightMm) / 2,
      bleedMm,
      hasBleedCarrier: true,
    };
  }

  return {
    sheetFormat: paper.paperFormat,
    sheetWidthMm: paper.widthMm,
    sheetHeightMm: paper.heightMm,
    trimWidthMm: paper.widthMm,
    trimHeightMm: paper.heightMm,
    trimXMm: 0,
    trimYMm: 0,
    bleedMm: 0,
    hasBleedCarrier: false,
  };
}

export function getPaperPreset(id: PaperPresetId): PaperCalibration {
  const found = PAPER_PRESETS.find((p) => p.id === id) ?? PAPER_PRESETS[0];
  return { ...found.config };
}

const CALIBRATION_STORAGE_KEY = 'rukopis_paper_calibration_v1';

export function loadSavedPaperCalibration(): PaperCalibration {
  try {
    const raw = localStorage.getItem(CALIBRATION_STORAGE_KEY);
    if (!raw) return getPaperPreset('a5-grid-real');
    const parsed = JSON.parse(raw) as Partial<PaperCalibration>;
    const base = getPaperPreset(parsed.presetId ?? 'a5-grid-real');
    const merged: PaperCalibration = { ...base, ...parsed };
    // Backward-compatible migration for saved configs prior to punchHolePreset
    if (!merged.punchHolePreset) {
      merged.punchHolePreset = merged.showRingHoles
        ? getDefaultPunchPresetForFormat(merged.paperFormat)
        : 'none';
    }
    if (typeof merged.printPunchMarks !== 'boolean') {
      merged.printPunchMarks = false;
    }
    merged.showRingHoles = merged.punchHolePreset !== 'none';
    return merged;
  } catch {
    return getPaperPreset('a5-grid-real');
  }
}

export function savePaperCalibration(cal: PaperCalibration): void {
  try {
    localStorage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(cal));
  } catch {
    // ignore storage errors
  }
}
