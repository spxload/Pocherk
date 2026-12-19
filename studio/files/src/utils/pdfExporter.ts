import { PDFDocument, degrees } from 'pdf-lib';
import { domToPng } from 'modern-screenshot';
import type { Orientation, PaperFormat, PrintSlot } from '../types/print';
import { getPaperDimensionsMm, MM_TO_PX } from './duplexPlanner';

const MM_TO_PT = 72 / 25.4;

/**
 * Fast vector-exact PDF pass export when source is already a 1-up PDF with no custom gutter/scale.
 */
export async function exportVectorPdfPassBytes(
  sourcePdfBytes: ArrayBuffer,
  slots: PrintSlot[],
  paperFormat: PaperFormat,
  orientation: Orientation
): Promise<Uint8Array> {
  const srcDoc = await PDFDocument.load(sourcePdfBytes);
  const outDoc = await PDFDocument.create();
  const { widthMm, heightMm } = getPaperDimensionsMm(paperFormat, orientation);
  const targetWidthPt = widthMm * MM_TO_PT;
  const targetHeightPt = heightMm * MM_TO_PT;

  for (const slot of slots) {
    if (slot.pageNumbers === null || slot.pageNumbers.length === 0) {
      outDoc.addPage([targetWidthPt, targetHeightPt]);
      continue;
    }

    const pageIndex = slot.pageNumbers[0] - 1;
    const [copiedPage] = await outDoc.copyPages(srcDoc, [pageIndex]);
    if (slot.rotate180) {
      const existingRotation = copiedPage.getRotation().angle;
      copiedPage.setRotation(degrees((existingRotation + 180) % 360));
    }
    outDoc.addPage(copiedPage);
  }

  return outDoc.save();
}

/**
 * Universal PDF exporter for Word (.docx) and N-up / gutter-adjusted PDFs.
 * Captures each locked physical .print-sheet element at 2.2x DPI and packs into exact-mm PDF pages.
 */
export async function exportPrintSheetsToPdfBytes(
  sheetElements: HTMLElement[],
  paperFormat: PaperFormat,
  orientation: Orientation
): Promise<Uint8Array> {
  const outDoc = await PDFDocument.create();
  const { widthMm, heightMm } = getPaperDimensionsMm(paperFormat, orientation);
  const targetWidthPt = widthMm * MM_TO_PT;
  const targetHeightPt = heightMm * MM_TO_PT;
  const targetWidthPx = Math.round(widthMm * MM_TO_PX);
  const targetHeightPx = Math.round(heightMm * MM_TO_PX);

  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((resolve) => setTimeout(resolve, 600)),
    ]);
  }

  for (const sheetEl of sheetElements) {
    const isBlank = sheetEl.dataset.blankSheet === 'true';
    const pdfPage = outDoc.addPage([targetWidthPt, targetHeightPt]);
    if (isBlank) {
      continue;
    }

    const dataUrl = await domToPng(sheetEl, {
      scale: 2.2,
      width: targetWidthPx,
      height: targetHeightPx,
      backgroundColor: '#ffffff',
      style: {
        visibility: 'visible',
        opacity: '1',
        position: 'relative',
        margin: '0',
      },
    });

    const base64 = dataUrl.split(',')[1];
    const pngBytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const pngImage = await outDoc.embedPng(pngBytes);

    pdfPage.drawImage(pngImage, {
      x: 0,
      y: 0,
      width: targetWidthPt,
      height: targetHeightPt,
    });
  }

  return outDoc.save();
}

export interface PdfPassArtifact {
  blob: Blob;
  url: string;
  fileName: string;
  file: File | null;
}

export function createPdfArtifact(bytes: Uint8Array, fileName: string): PdfPassArtifact {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const file =
    typeof File !== 'undefined'
      ? new File([blob], fileName, { type: 'application/pdf' })
      : null;
  return { blob, url, fileName, file };
}

export function isTouchIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Boolean((window.navigator as any)?.standalone)
  );
}

export function triggerPdfAnchorDownload(url: string, fileName: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export async function sharePdfArtifact(
  artifact: PdfPassArtifact
): Promise<'shared' | 'cancelled' | 'gesture-expired' | 'unsupported'> {
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    artifact.file &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [artifact.file] })
  ) {
    try {
      await navigator.share({ files: [artifact.file], title: artifact.fileName });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'cancelled';
      }
      if (err instanceof Error && err.name === 'NotAllowedError') {
        return 'gesture-expired';
      }
      return 'unsupported';
    }
  }
  return 'unsupported';
}

