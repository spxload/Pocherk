import { PDFDocument } from 'pdf-lib';
import type { HandwritingBank } from '../handwriting-bank/types';
import {
  composeHandwrittenDocument,
  createBrowserFallbackTextMeasurer,
  type ComposedDocument,
  type ComposedPage,
  type FallbackTextWidthMeasurer,
  type LayoutDiagnostic,
} from '../layout-engine/pageComposer';
import { getOutputSheetGeometry, type PaperCalibration } from '../layout-engine/paperPresets';
import type { ParsedDocument, ParsedPage } from '../../types/print';
import {
  createRenderBoundaryAccumulator,
  renderComposedPageToCanvas,
  type RenderBoundaryAudit,
  type WordRenderExecutionEvent,
} from './sheetRenderer';
import { renderCalibrationSheetToCanvas, type CalibrationSheetKind } from './calibrationRenderer';

const MM_TO_PT = 72 / 25.4;
const PRINT_DPI = 240; // Crisp inkjet print quality with fast client-side PDF packing
const PRINT_PX_PER_MM = PRINT_DPI / 25.4;

// Minimal valid 1x1 transparent PNG fallback when running in headless Node unit tests without canvas.toDataURL
const FALLBACK_1X1_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
  0, 0, 31, 21, 196, 137, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1,
  13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  if (typeof canvas.toDataURL !== 'function') {
    return FALLBACK_1X1_PNG;
  }
  const dataUrl = canvas.toDataURL('image/png');
  const base64 = dataUrl.split(',')[1];
  if (!base64) return FALLBACK_1X1_PNG;
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export interface ExportPdfWithAuditOptions {
  onProgress?: (current: number, total: number) => void;
  enableCodexEngine?: boolean;
  pxPerMm?: number;
  onWordRendered?: (pageNumber: number, event: WordRenderExecutionEvent) => void;
  createCanvas?: () => HTMLCanvasElement;
  skipPdfPacking?: boolean;
}

export interface ExportPdfWithAuditResult {
  bytes: Uint8Array;
  audit: RenderBoundaryAudit;
}

/**
 * Renders every page of the composed document, collects numeric onWordRendered boundary
 * violations across ALL pages (without storing word text), and packs the PDF.
 */
export async function exportHandwrittenPagesToPdfWithAudit(
  pages: ComposedPage[],
  bank: HandwritingBank,
  paper: PaperCalibration,
  seed: number,
  options: ExportPdfWithAuditOptions = {}
): Promise<ExportPdfWithAuditResult> {
  const enableCodexEngine = options.enableCodexEngine !== false;
  const pxPerMm = options.pxPerMm ?? PRINT_PX_PER_MM;
  const canvas = options.createCanvas ? options.createCanvas() : document.createElement('canvas');
  const outGeo = getOutputSheetGeometry(paper);
  const accumulator = createRenderBoundaryAccumulator();
  const outDoc = options.skipPdfPacking ? null : await PDFDocument.create();

  for (let i = 0; i < pages.length; i++) {
    options.onProgress?.(i + 1, pages.length);
    const page = pages[i];
    await renderComposedPageToCanvas(canvas, page, bank, paper, {
      pxPerMm,
      forPrint: true,
      seed,
      enableCodexEngine,
      onWordRendered: (event) => {
        accumulator.record(page.pageNumber, page.side, event);
        options.onWordRendered?.(page.pageNumber, event);
      },
    });

    if (outDoc) {
      const pngBytes = await canvasToPngBytes(canvas);
      const pngImg = await outDoc.embedPng(pngBytes);
      const widthPt = outGeo.sheetWidthMm * MM_TO_PT;
      const heightPt = outGeo.sheetHeightMm * MM_TO_PT;
      const pdfPage = outDoc.addPage([widthPt, heightPt]);
      pdfPage.drawImage(pngImg, { x: 0, y: 0, width: widthPt, height: heightPt });
    }
  }

  const audit = accumulator.finalize();
  const bytes = outDoc ? await outDoc.save() : new Uint8Array(0);
  return { bytes, audit };
}

export async function exportHandwrittenPagesToPdfBytes(
  pages: ComposedPage[],
  bank: HandwritingBank,
  paper: PaperCalibration,
  seed: number,
  onProgress?: (current: number, total: number) => void,
  enableCodexEngine = true
): Promise<Uint8Array> {
  const { bytes } = await exportHandwrittenPagesToPdfWithAudit(pages, bank, paper, seed, {
    onProgress,
    enableCodexEngine,
  });
  return bytes;
}

export interface MergedOutputBoundaryGuard {
  hasBlockingOverflow: boolean;
  /** Deduplicated sorted page numbers across compose + render checks */
  pages: number[];
  /** Unique number of affected pages across compose + render checks */
  affectedPageCount: number;
  /** Separate count of compose-time blocking diagnostics */
  composeViolationCount: number;
  /** Separate count of render-time boundary violations (never suppressed when compose also flags the same page) */
  renderViolationCount: number;
  /** Maximum confirmed overflow across compose diagnostics and actual render (mm) */
  maxOverflowMm: number;
  /** Backward-compatible summary count: unique affected page count (no 1:1 cross-stage violation key) */
  count: number;
  hasIndivisibleOverflow: boolean;
  hasOutputBoundsOverflow: boolean;
  hasRenderConfirmedOverflow: boolean;
  hasExactContourOverflow: boolean;
  hasFallbackEstimatedOverflow: boolean;
  summary: string;
}

export function isBlockingComposeDiagnostic(diag: LayoutDiagnostic): boolean {
  return diag.code === 'indivisible-char-overflow' || diag.code === 'output-bounds-overflow';
}

/**
 * Merges compose-time blocking diagnostics with actual render-time onWordRendered boundary
 * violations into a single deduplicated summary (strictly numeric, never logging word strings).
 * Without a 1:1 cross-stage violation key, reports unique affected page count plus separate
 * composeViolationCount / renderViolationCount so render violations on a page with a compose
 * diagnostic are never silently discarded.
 */
export function mergeComposeAndRenderBoundaryAudit(
  diagnostics: readonly LayoutDiagnostic[],
  renderAudit: RenderBoundaryAudit
): MergedOutputBoundaryGuard {
  const composeBlocking = diagnostics.filter(isBlockingComposeDiagnostic);
  const pageSet = new Set<number>();
  let maxOverflowMm = renderAudit.maxOverflowMm;

  for (const d of composeBlocking) {
    pageSet.add(d.pageNumber);
    if (Number.isFinite(d.overflowMm) && d.overflowMm > maxOverflowMm) {
      maxOverflowMm = d.overflowMm;
    }
  }
  for (const p of renderAudit.affectedPages) {
    pageSet.add(p);
  }

  const pages = [...pageSet].sort((a, b) => a - b);
  const affectedPageCount = pages.length;
  const composeViolationCount = composeBlocking.length;
  const renderViolationCount = renderAudit.byPage.reduce((acc, p) => acc + p.violationCount, 0);

  const hasIndivisibleOverflow = composeBlocking.some(
    (d) => d.code === 'indivisible-char-overflow'
  );
  const hasOutputBoundsOverflow = composeBlocking.some(
    (d) => d.code === 'output-bounds-overflow'
  );
  const hasRenderConfirmedOverflow = renderAudit.hasOverflow || renderViolationCount > 0;
  const hasExactContourOverflow = renderAudit.hasExactContourOverflow;
  const hasFallbackEstimatedOverflow = renderAudit.hasFallbackEstimatedOverflow;

  const parts: string[] = [];
  if (hasIndivisibleOverflow) parts.push('неделимый символ шире границы');
  if (hasOutputBoundsOverflow) {
    parts.push('выход за границы вывода (риск обрезки нижней петли или строки таблицы)');
  }
  if (hasRenderConfirmedOverflow) {
    const contourTag =
      hasExactContourOverflow && hasFallbackEstimatedOverflow
        ? 'точный контур и оценка шрифта/PNG'
        : hasExactContourOverflow
          ? 'точный контур'
          : 'оценка шрифта/PNG';
    parts.push(`подтверждённый выход при отрисовке (${contourTag})`);
  }

  const rawSummary = parts.length > 0 ? parts.join('; ') : '';
  const summary = rawSummary
    ? rawSummary.charAt(0).toUpperCase() + rawSummary.slice(1)
    : '';

  return {
    hasBlockingOverflow: affectedPageCount > 0,
    pages,
    affectedPageCount,
    composeViolationCount,
    renderViolationCount,
    maxOverflowMm: Number(maxOverflowMm.toFixed(3)),
    count: affectedPageCount,
    hasIndivisibleOverflow,
    hasOutputBoundsOverflow,
    hasRenderConfirmedOverflow,
    hasExactContourOverflow,
    hasFallbackEstimatedOverflow,
    summary,
  };
}

export interface GuardedOutputPipelineOptions {
  text: string;
  bank: HandwritingBank;
  paper: PaperCalibration;
  seed: number;
  enableCodexEngine?: boolean;
  lockedChars?: ReadonlySet<string>;
  allowOverflow?: boolean;
  pxPerMm?: number;
  onProgress?: (current: number, total: number) => void;
  createCanvas?: () => HTMLCanvasElement;
  measureFallbackTextWidthMm?: FallbackTextWidthMeasurer;
  /** Optional factory to rebuild fallback measurer after fonts become ready */
  createFallbackMeasurer?: () => FallbackTextWidthMeasurer | undefined;
  /** Optional hook to wait for web fonts before retrying layout on overflow */
  waitForFontsReady?: () => Promise<void>;
  /** Optional custom composer hook (used in deterministic tests to exercise render-only overflow) */
  composeDocument?: (
    attempt: number,
    measurer?: FallbackTextWidthMeasurer
  ) => ComposedDocument;
  /** Skip PDF packing when blocked (default true); only packs final PDF bytes when ready or allowed */
  deferPdfPackingUntilClear?: boolean;
}

export type GuardedOutputPipelineResult =
  | {
      status: 'blocked';
      composed: ComposedDocument;
      audit: RenderBoundaryAudit;
      guard: MergedOutputBoundaryGuard;
      retriedWithFonts: boolean;
    }
  | {
      status: 'ready';
      composed: ComposedDocument;
      bytes: Uint8Array;
      audit: RenderBoundaryAudit;
      guard: MergedOutputBoundaryGuard;
      retriedWithFonts: boolean;
    };

async function defaultWaitForFontsReady(): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts && 'ready' in document.fonts) {
    try {
      await document.fonts.ready;
    } catch {
      // ignore font loading failures
    }
  }
}

/**
 * Unified pre-save verification pipeline for BOTH PDF export and Duplex handoff:
 * 1) Composes document and audits ALL pages via actual onWordRendered telemetry.
 * 2) If any compose or render-time boundary overflow is detected, waits for web fonts
 *    and retries layout once with updated font metrics.
 * 3) If overflow still remains and allowOverflow !== true, halts BEFORE download/share/duplex
 *    and returns a deduplicated numeric guard summary (pages, maxOverflowMm, contour type).
 * 4) Clean documents pack & return PDF bytes immediately with zero warnings.
 */
export async function prepareGuardedHandwrittenOutput(
  options: GuardedOutputPipelineOptions
): Promise<GuardedOutputPipelineResult> {
  const enableCodexEngine = options.enableCodexEngine !== false;
  const allowOverflow = options.allowOverflow === true;
  const waitForFonts = options.waitForFontsReady ?? defaultWaitForFontsReady;

  const runAttempt = async (attempt: number, measurer?: FallbackTextWidthMeasurer) => {
    const composed = options.composeDocument
      ? options.composeDocument(attempt, measurer)
      : composeHandwrittenDocument(options.text, options.bank, options.paper, options.seed, {
          enableCodexEngine,
          lockedChars: options.lockedChars,
          measureFallbackTextWidthMm: measurer,
        });

    const composeHasBlocking = composed.diagnostics.some(isBlockingComposeDiagnostic);
    const shouldPackNow = allowOverflow || !composeHasBlocking;
    const renderRes = await exportHandwrittenPagesToPdfWithAudit(
      composed.pages,
      options.bank,
      options.paper,
      options.seed,
      {
        onProgress: options.onProgress,
        enableCodexEngine,
        pxPerMm: options.pxPerMm,
        createCanvas: options.createCanvas,
        skipPdfPacking: !shouldPackNow,
      }
    );
    const guard = mergeComposeAndRenderBoundaryAudit(composed.diagnostics, renderRes.audit);
    return { composed, bytes: renderRes.bytes, audit: renderRes.audit, guard };
  };

  const initialMeasurer =
    options.measureFallbackTextWidthMm ??
    (options.createFallbackMeasurer
      ? options.createFallbackMeasurer()
      : createBrowserFallbackTextMeasurer());

  let current = await runAttempt(0, initialMeasurer);
  let retriedWithFonts = false;

  // On any detected boundary shortage, wait for ready fonts and attempt one clean re-layout
  if (current.guard.hasBlockingOverflow && !allowOverflow) {
    await waitForFonts();
    retriedWithFonts = true;
    const freshMeasurer = options.createFallbackMeasurer
      ? options.createFallbackMeasurer()
      : createBrowserFallbackTextMeasurer() ?? initialMeasurer;
    current = await runAttempt(1, freshMeasurer);
  }

  if (current.guard.hasBlockingOverflow && !allowOverflow) {
    return {
      status: 'blocked',
      composed: current.composed,
      audit: current.audit,
      guard: current.guard,
      retriedWithFonts,
    };
  }

  // If allowOverflow was false and compose had been clear, bytes are already packed cleanly!
  // If for any reason bytes are empty (e.g. skipped earlier), pack them now.
  let finalBytes = current.bytes;
  if (finalBytes.byteLength === 0) {
    const packed = await exportHandwrittenPagesToPdfWithAudit(
      current.composed.pages,
      options.bank,
      options.paper,
      options.seed,
      {
        onProgress: options.onProgress,
        enableCodexEngine,
        pxPerMm: options.pxPerMm,
        createCanvas: options.createCanvas,
        skipPdfPacking: false,
      }
    );
    finalBytes = packed.bytes;
  }

  return {
    status: 'ready',
    composed: current.composed,
    bytes: finalBytes,
    audit: current.audit,
    guard: current.guard,
    retriedWithFonts,
  };
}

export async function exportCalibrationSheetToPdfBytes(
  kind: CalibrationSheetKind,
  paper: PaperCalibration,
  missingWordsLines: string[] = []
): Promise<Uint8Array> {
  const outDoc = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  renderCalibrationSheetToCanvas(canvas, kind, paper, PRINT_PX_PER_MM, missingWordsLines);

  const pngBytes = await canvasToPngBytes(canvas);
  const pngImg = await outDoc.embedPng(pngBytes);
  const widthPt = paper.widthMm * MM_TO_PT;
  const heightPt = paper.heightMm * MM_TO_PT;
  const pdfPage = outDoc.addPage([widthPt, heightPt]);
  pdfPage.drawImage(pngImg, { x: 0, y: 0, width: widthPt, height: heightPt });

  return outDoc.save();
}

/**
 * Compiles composed handwritten sheets into a ParsedDocument so the user can jump
 * 1-click directly into the preserved Manual Duplex Printing tab with exact A5/A4 pages!
 */
export async function buildParsedDocumentFromHandwrittenPages(
  title: string,
  pages: ComposedPage[],
  bank: HandwritingBank,
  paper: PaperCalibration,
  seed: number,
  enableCodexEngine = true,
  preRenderedPdfBytes?: Uint8Array,
  createCanvas?: () => HTMLCanvasElement
): Promise<ParsedDocument> {
  const pdfBytes =
    preRenderedPdfBytes ??
    (await exportHandwrittenPagesToPdfBytes(
      pages,
      bank,
      paper,
      seed,
      undefined,
      enableCodexEngine
    ));
  const outGeo = getOutputSheetGeometry(paper);
  const previewCanvas = createCanvas ? createCanvas() : document.createElement('canvas');
  const parsedPages: ParsedPage[] = [];

  for (const page of pages) {
    await renderComposedPageToCanvas(previewCanvas, page, bank, paper, {
      pxPerMm: 4.5, // Fast sharp preview inside DuplexWorkspace
      forPrint: true,
      seed,
      enableCodexEngine,
    });
    parsedPages.push({
      pageNumber: page.pageNumber,
      kind: 'pdf',
      sourceWidthPx: Math.round(outGeo.sheetWidthMm * (96 / 25.4)),
      sourceHeightPx: Math.round(outGeo.sheetHeightMm * (96 / 25.4)),
      imageDataUrl:
        typeof previewCanvas.toDataURL === 'function'
          ? previewCanvas.toDataURL('image/png')
          : '',
    });
  }

  const safeName = title.trim().replace(/[^a-zA-Zа-яА-Я0-9_\- ]/g, '').slice(0, 42) || 'Конспект';
  const formatSuffix = outGeo.hasBleedCarrier ? 'A5_na_A4_bleed' : paper.paperFormat;

  return {
    id: `handwritten-${Date.now()}`,
    fileName: `${safeName}_${formatSuffix}.pdf`,
    fileType: 'pdf',
    fileSizeBytes: pdfBytes.byteLength,
    pages: parsedPages,
    scopedCss: '',
    detectedPaperFormat: outGeo.sheetFormat,
    detectedOrientation: 'portrait',
    rawBytes: pdfBytes.buffer as ArrayBuffer,
  };
}
