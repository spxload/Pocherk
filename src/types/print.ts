export type PaperFormat = 'A4' | 'Letter' | 'A5';

export type Orientation = 'portrait' | 'landscape';

export type MarginPreset = 'word-original' | 'safe-fit' | 'narrow' | 'normal' | 'wide';

export type FlipEdge = 'long-edge' | 'short-edge';

export type OddPageHandling = 'insert-blank' | 'remove-last-sheet';

export type TrayOrder = 'face-up-reverse' | 'face-down-normal';

export type PagesPerSheet = 1 | 2 | 4;

export type PageSubset = 'all' | 'odd' | 'even';

export type BindingSide = 'left' | 'top';

export type PreviewTab = 'all' | 'pass1' | 'pass2' | 'sheets';

export type ActivePass = 'pass1' | 'pass2';

export interface PageSettings {
  paperFormat: PaperFormat;
  orientation: Orientation;
  marginPreset: MarginPreset;
  scalePercent: number; // 75 - 110
  pageRangeInput: string; // e.g. "" (all) or "1-4, 6"
  pageSubset: PageSubset;
  pagesPerSheet: PagesPerSheet;
  copies: number;
  collate: boolean;
  bindingGutterMm: number; // 0 - 20 mm binding shift
  mirrorMargins: boolean; // Mirror gutter on back side
  bindingSide: BindingSide;
}

export interface DuplexSettings {
  flipEdge: FlipEdge;
  trayOrder: TrayOrder;
  oddPageHandling: OddPageHandling;
  rotateEven180: boolean;
}

export interface PrinterProfile {
  id: string;
  name: string;
  trayOrder: TrayOrder;
  flipEdge: FlipEdge;
  rotateEven180: boolean;
  oddPageHandling: OddPageHandling;
  marginPreset: MarginPreset;
  bindingGutterMm: number;
}

export interface PageMarginsMm {
  top: number;
  right: number;
  bottom: number;
  left: number;
  gutter?: number;
  header?: number;
  footer?: number;
}

export interface ParsedPage {
  pageNumber: number; // 1-indexed
  kind: 'docx' | 'pdf';
  sourceWidthPx: number;
  sourceHeightPx: number;
  htmlContent?: string;
  paddingCss?: string;
  marginsMm?: PageMarginsMm;
  imageDataUrl?: string;
}

export interface ParsedDocument {
  id: string;
  fileName: string;
  fileType: 'docx' | 'pdf';
  fileSizeBytes: number;
  pages: ParsedPage[];
  scopedCss: string;
  detectedPaperFormat: PaperFormat;
  detectedOrientation: Orientation;
  documentMarginsMm?: PageMarginsMm;
  rawBytes?: ArrayBuffer;
  isCalibrationSheet?: boolean;
}

export interface PrintSlot {
  slotIndex: number; // 0-based order in the pass
  sheetNumber: number; // Physical sheet index 1..M
  copyIndex: number; // 1..copies
  pageNumbers: number[] | null; // null = intentional blank separator sheet
  side: 'front' | 'back';
  rotate180: boolean;
  note?: string;
}

export interface SheetPair {
  sheetNumber: number;
  copyIndex: number;
  frontPages: number[];
  backPages: number[] | null;
}

export interface DuplexPlan {
  selectedPages: number[];
  totalSelectedPages: number;
  totalLogicalSides: number;
  totalSheets: number;
  hasOddTrailingSheet: boolean;
  sheets: SheetPair[];
  pass1Slots: PrintSlot[];
  pass2Slots: PrintSlot[];
  needsRemoveLastSheetReminder: boolean;
  lastOddLabel: string | null;
}
