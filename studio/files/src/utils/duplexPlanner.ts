import type {
  BindingSide,
  DuplexPlan,
  DuplexSettings,
  MarginPreset,
  Orientation,
  PagesPerSheet,
  PageSubset,
  PaperFormat,
  PrintSlot,
  SheetPair,
} from '../types/print';

export const PAPER_DIMENSIONS_MM: Record<
  PaperFormat,
  { width: number; height: number; label: string }
> = {
  A4: { width: 210, height: 297, label: 'A4 (210 × 297 мм)' },
  Letter: { width: 215.9, height: 279.4, label: 'Letter (216 × 279 мм)' },
  A5: { width: 148, height: 210, label: 'A5 (148 × 210 мм)' },
};

// 96 CSS pixels per inch, 25.4 mm per inch
export const MM_TO_PX = 96 / 25.4;

export function getPaperDimensionsMm(
  format: PaperFormat,
  orientation: Orientation
): { widthMm: number; heightMm: number } {
  const base = PAPER_DIMENSIONS_MM[format];
  if (orientation === 'landscape') {
    return { widthMm: base.height, heightMm: base.width };
  }
  return { widthMm: base.width, heightMm: base.height };
}

export function getMarginPresetScaleAndPad(preset: MarginPreset): {
  scaleMultiplier: number;
  extraSafePaddingMm: number;
  label: string;
  description: string;
} {
  switch (preset) {
    case 'word-original':
      return {
        scaleMultiplier: 1,
        extraSafePaddingMm: 0,
        label: 'Как в Word (1:1)',
        description: 'Точные отступы и переносы строк без единого смещения',
      };
    case 'safe-fit':
      return {
        scaleMultiplier: 0.94,
        extraSafePaddingMm: 4,
        label: 'Безопасные поля (94%)',
        description: 'Пропорционально сжимает лист от краёв принтера без переноса слов',
      };
    case 'narrow':
      return {
        scaleMultiplier: 0.96,
        extraSafePaddingMm: 2,
        label: 'Узкие поля (12.7 мм · 96%)',
        description: 'Больше полезной площади с защитой от обрезки краёв',
      };
    case 'normal':
      return {
        scaleMultiplier: 0.92,
        extraSafePaddingMm: 6,
        label: 'Обычные поля (20 мм · 92%)',
        description: 'Сбалансированный отступ для офисных струйных и лазерных принтеров',
      };
    case 'wide':
      return {
        scaleMultiplier: 0.86,
        extraSafePaddingMm: 10,
        label: 'Широкие поля (25 мм · 86%)',
        description: 'Увеличенный отступ для пометок и брошюровки без сдвига текста',
      };
  }
}

/**
 * Computes physical gutter shift in mm for a sheet side, supporting mirrored book binding.
 */
export function computeSideGutterOffsetMm(params: {
  side: 'front' | 'back';
  bindingGutterMm: number;
  mirrorMargins: boolean;
  bindingSide: BindingSide;
}): { offsetXMm: number; offsetYMm: number } {
  const gutter = Math.max(0, Math.min(20, params.bindingGutterMm));
  if (gutter === 0) {
    return { offsetXMm: 0, offsetYMm: 0 };
  }

  // Front side pushes content away from left or top binding edge.
  // With mirrorMargins enabled, Back side pushes content away from the opposite (right/bottom) edge
  // so front & back margins align identically through the sheet!
  const sign = params.side === 'back' && params.mirrorMargins ? -1 : 1;

  if (params.bindingSide === 'top') {
    return { offsetXMm: 0, offsetYMm: sign * gutter };
  }
  return { offsetXMm: sign * gutter, offsetYMm: 0 };
}

/**
 * Parses page ranges like "1-4, 6, 8-10" into sorted, unique, valid 1-based page numbers.
 */
export function parsePageRange(
  input: string,
  totalPages: number
): { pages: number[]; error: string | null } {
  if (totalPages <= 0) {
    return { pages: [], error: null };
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return {
      pages: Array.from({ length: totalPages }, (_, i) => i + 1),
      error: null,
    };
  }

  const tokens = trimmed
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return {
      pages: Array.from({ length: totalPages }, (_, i) => i + 1),
      error: null,
    };
  }

  const picked = new Set<number>();

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n < 1 || n > totalPages) {
        return {
          pages: Array.from({ length: totalPages }, (_, i) => i + 1),
          error: `Страница ${n} вне диапазона документа (1–${totalPages})`,
        };
      }
      picked.add(n);
    } else if (/^\d+\s*-\s*\d+$/.test(token)) {
      const [startStr, endStr] = token.split('-').map((s) => s.trim());
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < 1 || end > totalPages || start > end) {
        return {
          pages: Array.from({ length: totalPages }, (_, i) => i + 1),
          error: `Некорректный интервал "${token}" для документа из ${totalPages} стр.`,
        };
      }
      for (let p = start; p <= end; p++) {
        picked.add(p);
      }
    } else {
      return {
        pages: Array.from({ length: totalPages }, (_, i) => i + 1),
        error: `Неверный формат "${token}". Пример: 1-4, 6`,
      };
    }
  }

  const sorted = Array.from(picked).sort((a, b) => a - b);
  return { pages: sorted, error: null };
}

export function filterPagesBySubset(pages: number[], subset: PageSubset): number[] {
  if (subset === 'odd') {
    return pages.filter((p) => p % 2 === 1);
  }
  if (subset === 'even') {
    return pages.filter((p) => p % 2 === 0);
  }
  return pages;
}

export function groupPagesIntoSides(
  pages: number[],
  pagesPerSheet: PagesPerSheet
): number[][] {
  if (pages.length === 0) return [];
  if (pagesPerSheet === 1) {
    return pages.map((p) => [p]);
  }
  const sides: number[][] = [];
  for (let i = 0; i < pages.length; i += pagesPerSheet) {
    sides.push(pages.slice(i, i + pagesPerSheet));
  }
  return sides;
}

export function formatPageGroupLabel(pages: number[] | null): string {
  if (pages === null) return 'Пусто';
  if (pages.length === 1) return `${pages[0]}`;
  return pages.join('+');
}

/**
 * Computes exact sheet pairs and Pass 1 / Pass 2 print queues for manual duplex printing,
 * supporting N-up (1, 2, 4 pages per side), copies, collation, and odd-side handling.
 */
export function computeDuplexPlan(
  selectedPages: number[],
  duplex: DuplexSettings,
  options?: {
    pagesPerSheet?: PagesPerSheet;
    copies?: number;
    collate?: boolean;
  }
): DuplexPlan {
  const pagesPerSheet = options?.pagesPerSheet ?? 1;
  const copies = Math.max(1, Math.min(99, Math.round(options?.copies ?? 1)));
  const collate = options?.collate ?? true;

  const totalSelectedPages = selectedPages.length;
  if (totalSelectedPages === 0) {
    return {
      selectedPages: [],
      totalSelectedPages: 0,
      totalLogicalSides: 0,
      totalSheets: 0,
      hasOddTrailingSheet: false,
      sheets: [],
      pass1Slots: [],
      pass2Slots: [],
      needsRemoveLastSheetReminder: false,
      lastOddLabel: null,
    };
  }

  const sides = groupPagesIntoSides(selectedPages, pagesPerSheet);
  const totalLogicalSides = sides.length;

  const baseSheets: Array<{ frontPages: number[]; backPages: number[] | null }> = [];
  for (let i = 0; i < sides.length; i += 2) {
    baseSheets.push({
      frontPages: sides[i],
      backPages: i + 1 < sides.length ? sides[i + 1] : null,
    });
  }

  // Expand copies respecting collation ("Разобрать по копиям")
  const expandedSheets: SheetPair[] = [];
  if (collate) {
    for (let copy = 1; copy <= copies; copy++) {
      for (const s of baseSheets) {
        expandedSheets.push({
          sheetNumber: expandedSheets.length + 1,
          copyIndex: copy,
          frontPages: s.frontPages,
          backPages: s.backPages,
        });
      }
    }
  } else {
    for (const s of baseSheets) {
      for (let copy = 1; copy <= copies; copy++) {
        expandedSheets.push({
          sheetNumber: expandedSheets.length + 1,
          copyIndex: copy,
          frontPages: s.frontPages,
          backPages: s.backPages,
        });
      }
    }
  }

  const totalSheets = expandedSheets.length;
  const hasOddTrailingSheet = expandedSheets.some((s) => s.backPages === null);
  const lastOddSheet = [...expandedSheets].reverse().find((s) => s.backPages === null);
  const lastOddLabel = lastOddSheet ? formatPageGroupLabel(lastOddSheet.frontPages) : null;

  // Pass 1 always prints front sides in physical sheet order (Sheet 1..M)
  const pass1Slots: PrintSlot[] = expandedSheets.map((sheet, idx) => ({
    slotIndex: idx,
    sheetNumber: sheet.sheetNumber,
    copyIndex: sheet.copyIndex,
    pageNumbers: sheet.frontPages,
    side: 'front',
    rotate180: false,
  }));

  const shouldRotateBack = duplex.rotateEven180;
  const isReverseOrder = duplex.trayOrder === 'face-up-reverse';

  let pass2Slots: PrintSlot[] = [];
  let needsRemoveLastSheetReminder = false;

  if (isReverseOrder) {
    const reversedSheets = [...expandedSheets].reverse();
    if (hasOddTrailingSheet && duplex.oddPageHandling === 'remove-last-sheet') {
      needsRemoveLastSheetReminder = true;
      pass2Slots = reversedSheets
        .filter((s) => s.backPages !== null)
        .map((sheet, idx) => ({
          slotIndex: idx,
          sheetNumber: sheet.sheetNumber,
          copyIndex: sheet.copyIndex,
          pageNumbers: sheet.backPages,
          side: 'back',
          rotate180: shouldRotateBack,
        }));
    } else {
      pass2Slots = reversedSheets.map((sheet, idx) => ({
        slotIndex: idx,
        sheetNumber: sheet.sheetNumber,
        copyIndex: sheet.copyIndex,
        pageNumbers: sheet.backPages,
        side: 'back',
        rotate180: shouldRotateBack,
        note:
          sheet.backPages === null
            ? `Пустая страница (оборот для стр. ${formatPageGroupLabel(sheet.frontPages)})`
            : undefined,
      }));
    }
  } else {
    pass2Slots = expandedSheets
      .filter((s) => s.backPages !== null)
      .map((sheet, idx) => ({
        slotIndex: idx,
        sheetNumber: sheet.sheetNumber,
        copyIndex: sheet.copyIndex,
        pageNumbers: sheet.backPages,
        side: 'back',
        rotate180: shouldRotateBack,
      }));
  }

  return {
    selectedPages,
    totalSelectedPages,
    totalLogicalSides,
    totalSheets,
    hasOddTrailingSheet,
    sheets: expandedSheets,
    pass1Slots,
    pass2Slots,
    needsRemoveLastSheetReminder,
    lastOddLabel,
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

export function formatRussianPlural(
  count: number,
  forms: [one: string, few: string, many: string]
): string {
  const abs = Math.abs(Math.trunc(count));
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return forms[2];
  }
  if (mod10 === 1) {
    return forms[0];
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return forms[1];
  }
  return forms[2];
}

