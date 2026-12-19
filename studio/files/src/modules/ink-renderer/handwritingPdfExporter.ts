import { PDFDocument } from 'pdf-lib';
import type { HandwritingBank } from '../handwriting-bank/types';
import type { ComposedPage } from '../layout-engine/pageComposer';
import { getOutputSheetGeometry, type PaperCalibration } from '../layout-engine/paperPresets';
import type { ParsedDocument, ParsedPage } from '../../types/print';
import { renderComposedPageToCanvas } from './sheetRenderer';
import { renderCalibrationSheetToCanvas, type CalibrationSheetKind } from './calibrationRenderer';

const MM_TO_PT = 72 / 25.4;
const PRINT_DPI = 240; // Crisp inkjet print quality with fast client-side PDF packing
const PRINT_PX_PER_MM = PRINT_DPI / 25.4;

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const dataUrl = canvas.toDataURL('image/png');
  const base64 = dataUrl.split(',')[1];
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export async function exportHandwrittenPagesToPdfBytes(
  pages: ComposedPage[],
  bank: HandwritingBank,
  paper: PaperCalibration,
  seed: number,
  onProgress?: (current: number, total: number) => void,
  enableCodexEngine = true
): Promise<Uint8Array> {
  const outDoc = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  const outGeo = getOutputSheetGeometry(paper);

  for (let i = 0; i < pages.length; i++) {
    onProgress?.(i + 1, pages.length);
    const page = pages[i];
    await renderComposedPageToCanvas(canvas, page, bank, paper, {
      pxPerMm: PRINT_PX_PER_MM,
      forPrint: true,
      seed,
      enableCodexEngine,
    });

    const pngBytes = await canvasToPngBytes(canvas);
    const pngImg = await outDoc.embedPng(pngBytes);
    const widthPt = outGeo.sheetWidthMm * MM_TO_PT;
    const heightPt = outGeo.sheetHeightMm * MM_TO_PT;
    const pdfPage = outDoc.addPage([widthPt, heightPt]);
    pdfPage.drawImage(pngImg, { x: 0, y: 0, width: widthPt, height: heightPt });
  }

  return outDoc.save();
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
  enableCodexEngine = true
): Promise<ParsedDocument> {
  const pdfBytes = await exportHandwrittenPagesToPdfBytes(
    pages,
    bank,
    paper,
    seed,
    undefined,
    enableCodexEngine
  );
  const outGeo = getOutputSheetGeometry(paper);
  const previewCanvas = document.createElement('canvas');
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
      imageDataUrl: previewCanvas.toDataURL('image/png'),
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
