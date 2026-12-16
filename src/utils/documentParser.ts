import { renderAsync } from 'docx-preview';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type {
  Orientation,
  PageMarginsMm,
  PaperFormat,
  ParsedDocument,
  ParsedPage,
} from '../types/print';
import { MM_TO_PX } from './duplexPlanner';
import { isDocxSectionEmpty, isDomNodeEmpty } from './docxCleanup';
import { mapWordFontTokens } from './wordFontMapper';
import { applyWordTabStopsLayout, parseCssLengthToMm, PT_TO_PX, parseCssLengthToPt } from './wordTabLayout';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function detectPaperFormatFromPx(
  widthPx: number,
  heightPx: number
): { format: PaperFormat; orientation: Orientation } {
  const widthMm = widthPx / MM_TO_PX;
  const heightMm = heightPx / MM_TO_PX;
  const orientation: Orientation = widthMm > heightMm + 5 ? 'landscape' : 'portrait';
  const shortSide = Math.min(widthMm, heightMm);
  const longSide = Math.max(widthMm, heightMm);

  if (shortSide < 175 && longSide < 245) {
    return { format: 'A5', orientation };
  }
  if (Math.abs(shortSide - 215.9) < 4 && Math.abs(longSide - 279.4) < 6) {
    return { format: 'Letter', orientation };
  }
  return { format: 'A4', orientation };
}

function extractMarginsMmFromComputed(computed: CSSStyleDeclaration): PageMarginsMm {
  const pxToMm = (pxStr: string) =>
    Number(((parseFloat(pxStr) || 0) / MM_TO_PX).toFixed(1));
  return {
    top: pxToMm(computed.paddingTop),
    right: pxToMm(computed.paddingRight),
    bottom: pxToMm(computed.paddingBottom),
    left: pxToMm(computed.paddingLeft),
  };
}

/**
 * Splits an overflowing <section class="docx"> into fixed-height page buckets
 * when a Word document lacks explicit page breaks, while stripping phantom blank pages.
 */
function paginateDocxSection(section: HTMLElement): ParsedPage[] {
  if (isDocxSectionEmpty(section)) {
    return [];
  }

  const computed = window.getComputedStyle(section);
  const widthPx =
    parseFloat(computed.width) || section.getBoundingClientRect().width || 210 * MM_TO_PX;
  const minHeightPx =
    parseFloat(computed.minHeight) || section.getBoundingClientRect().height || 297 * MM_TO_PX;

  const paddingTop = parseFloat(computed.paddingTop) || 0;
  const paddingBottom = parseFloat(computed.paddingBottom) || 0;
  const paddingCss = `${computed.paddingTop} ${computed.paddingRight} ${computed.paddingBottom} ${computed.paddingLeft}`;
  const marginsMm = extractMarginsMmFromComputed(computed);

  const targetPageHeightPx = Math.max(minHeightPx, 400);
  const contentBudgetPx = Math.max(200, targetPageHeightPx - paddingTop - paddingBottom);

  // Measure actual non-empty content bounds so trailing empty Word paragraphs don't cause phantom splits
  if (section.scrollHeight <= targetPageHeightPx + 18) {
    return [
      {
        pageNumber: 0,
        kind: 'docx',
        sourceWidthPx: widthPx,
        sourceHeightPx: targetPageHeightPx,
        htmlContent: mapWordFontTokens(section.innerHTML),
        paddingCss,
        marginsMm,
      },
    ];
  }

  const articles = Array.from(section.querySelectorAll(':scope > article')) as HTMLElement[];
  const headerEl = section.querySelector(':scope > header') as HTMLElement | null;
  const footerEl = section.querySelector(':scope > footer') as HTMLElement | null;
  const headerHtml = headerEl && !isDomNodeEmpty(headerEl) ? headerEl.outerHTML : '';
  const footerHtml = footerEl && !isDomNodeEmpty(footerEl) ? footerEl.outerHTML : '';
  const articleStyleAttr =
    articles[0]?.getAttribute('style')
      ? ` style="${articles[0].getAttribute('style')}"`
      : '';

  const rawBodyBlocks: HTMLElement[] =
    articles.length > 0
      ? articles.flatMap((a) => Array.from(a.children) as HTMLElement[])
      : (Array.from(section.children) as HTMLElement[]).filter(
          (el) => el.tagName !== 'HEADER' && el.tagName !== 'FOOTER'
        );

  // Trim trailing empty paragraphs so a trailing Word newline never spawns a blank last page
  const bodyBlocks = [...rawBodyBlocks];
  while (bodyBlocks.length > 0 && isDomNodeEmpty(bodyBlocks[bodyBlocks.length - 1])) {
    bodyBlocks.pop();
  }

  if (bodyBlocks.length === 0) {
    return [];
  }

  // Check if after removing trailing empty paragraphs the content fits within one page
  const lastBlock = bodyBlocks[bodyBlocks.length - 1];
  const sectionRect = section.getBoundingClientRect();
  const lastRect = lastBlock.getBoundingClientRect();
  const usedBodyBottom = lastRect.bottom - sectionRect.top + paddingBottom;
  if (usedBodyBottom <= targetPageHeightPx + 18) {
    return [
      {
        pageNumber: 0,
        kind: 'docx',
        sourceWidthPx: widthPx,
        sourceHeightPx: targetPageHeightPx,
        htmlContent: mapWordFontTokens(section.innerHTML),
        paddingCss,
        marginsMm,
      },
    ];
  }

  const wrapBucket = (htmlItems: string[]) => {
    const inner = `<article${articleStyleAttr}>${htmlItems.join('')}</article>`;
    return mapWordFontTokens(`${headerHtml}${inner}${footerHtml}`);
  };

  const pages: ParsedPage[] = [];
  let bucketHtml: string[] = [];
  let bucketHasContent = false;
  let usedHeight = 0;

  for (let i = 0; i < bodyBlocks.length; i++) {
    const child = bodyBlocks[i];
    const childEmpty = isDomNodeEmpty(child);

    // Avoid starting a fresh page with empty spacer lines
    if (bucketHtml.length === 0 && childEmpty) {
      continue;
    }

    const style = window.getComputedStyle(child);
    const marginTop = parseFloat(style.marginTop) || 0;
    const marginBottom = parseFloat(style.marginBottom) || 0;
    const childHeight = child.getBoundingClientRect().height + marginTop + marginBottom;

    if (bucketHasContent && usedHeight + childHeight > contentBudgetPx) {
      pages.push({
        pageNumber: 0,
        kind: 'docx',
        sourceWidthPx: widthPx,
        sourceHeightPx: targetPageHeightPx,
        htmlContent: wrapBucket(bucketHtml),
        paddingCss,
        marginsMm,
      });

      if (childEmpty) {
        bucketHtml = [];
        bucketHasContent = false;
        usedHeight = 0;
      } else {
        bucketHtml = [child.outerHTML];
        bucketHasContent = true;
        usedHeight = childHeight;
      }
    } else {
      bucketHtml.push(child.outerHTML);
      if (!childEmpty) bucketHasContent = true;
      usedHeight += childHeight;
    }
  }

  if (bucketHasContent && bucketHtml.length > 0) {
    pages.push({
      pageNumber: 0,
      kind: 'docx',
      sourceWidthPx: widthPx,
      sourceHeightPx: targetPageHeightPx,
      htmlContent: wrapBucket(bucketHtml),
      paddingCss,
      marginsMm,
    });
  }

  return pages;
}

async function readDocxSettingsFlags(buffer: ArrayBuffer): Promise<{
  mirrorMargins: boolean;
}> {
  try {
    const zip = await JSZip.loadAsync(buffer.slice(0));
    const settingsXml = await zip.file('word/settings.xml')?.async('string');
    if (!settingsXml) return { mirrorMargins: false };
    return {
      mirrorMargins: /<w:mirrorMargins(?:\s[^>]*)?(?:\/>|>)/i.test(settingsXml),
    };
  } catch {
    return { mirrorMargins: false };
  }
}

export async function parseDocxFile(
  buffer: ArrayBuffer,
  fileName: string,
  options?: { isCalibrationSheet?: boolean }
): Promise<ParsedDocument> {
  const stage = document.createElement('div');
  stage.style.position = 'fixed';
  stage.style.left = '-10000px';
  stage.style.top = '0';
  stage.style.width = '1200px';
  stage.style.visibility = 'hidden';
  stage.style.pointerEvents = 'none';
  document.body.appendChild(stage);

  const styleStage = document.createElement('div');
  const bodyStage = document.createElement('div');
  stage.appendChild(styleStage);
  stage.appendChild(bodyStage);

  try {
    const [wordDoc, settingsFlags] = await Promise.all([
      renderAsync(buffer.slice(0), bodyStage, styleStage, {
        className: 'docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        ignoreFonts: false,
        breakPages: true,
        ignoreLastRenderedPageBreak: false,
        useBase64URL: true,
        experimental: true,
      }),
      readDocxSettingsFlags(buffer),
    ]);

    const autoHyphenation = Boolean(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (wordDoc as any)?.settingsPart?.settings?.autoHyphenation
    );

    // Remap Office font names inside extracted styles AND inline styles BEFORE tab & pagination measurement
    const allStyleNodes = [
      ...Array.from(styleStage.querySelectorAll('style')),
      ...Array.from(bodyStage.querySelectorAll('style')),
    ];

    for (const styleEl of allStyleNodes) {
      if (styleEl.textContent) {
        let css = mapWordFontTokens(styleEl.textContent);
        if (!autoHyphenation) {
          css = css.replace(/hyphens:\s*auto\s*;/gi, 'hyphens: manual;');
        }
        styleEl.textContent = css;
      }
    }

    const inlineStyledNodes = Array.from(bodyStage.querySelectorAll('[style]')) as HTMLElement[];
    for (const el of inlineStyledNodes) {
      if (el.style.fontFamily) {
        el.style.fontFamily = mapWordFontTokens(el.style.fontFamily);
      }
    }

    // Wait briefly for metric-compatible Office fonts (Carlito, Caladea, Tinos, Arimo)
    if (document.fonts && document.fonts.ready) {
      await Promise.race([
        document.fonts.ready,
        new Promise<void>((resolve) => setTimeout(resolve, 700)),
      ]);
    }

    // Apply Word <w:pgMar w:gutter="..."/> onto rendered sections if present (docx-preview omits gutter)
    const renderedSections = Array.from(bodyStage.querySelectorAll('section.docx')) as HTMLElement[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const docGutterRaw = (wordDoc as any)?.documentPart?.body?.props?.pageMargins?.gutter;
    const docGutterPt = parseCssLengthToPt(docGutterRaw, 0);
    const docGutterMm = parseCssLengthToMm(docGutterRaw, 0);

    if (docGutterPt > 0.1) {
      const gutterPx = docGutterPt * PT_TO_PX;
      renderedSections.forEach((sec, idx) => {
        const cs = window.getComputedStyle(sec);
        const isEvenPage = idx % 2 === 1;
        if (settingsFlags.mirrorMargins && isEvenPage) {
          sec.style.paddingRight = `${(parseFloat(cs.paddingRight) || 0) + gutterPx}px`;
        } else {
          sec.style.paddingLeft = `${(parseFloat(cs.paddingLeft) || 0) + gutterPx}px`;
        }
      });
    }

    // Measure & place Word TOC / tab-stop leaders AFTER fonts & section margins are finalized
    applyWordTabStopsLayout(bodyStage, wordDoc);

    const scopedCss = allStyleNodes.map((s) => s.textContent || '').join('\n');

    if (renderedSections.length === 0) {
      throw new Error('Не удалось извлечь страницы из документа Word (.docx).');
    }

    const pages: ParsedPage[] = [];
    for (const section of renderedSections) {
      const sliced = paginateDocxSection(section);
      for (const p of sliced) {
        pages.push({
          ...p,
          pageNumber: pages.length + 1,
        });
      }
    }

    // Safeguard: if someone intentionally opens an entirely blank 1-page .docx, keep 1 page
    if (pages.length === 0 && renderedSections[0]) {
      const firstComputed = window.getComputedStyle(renderedSections[0]);
      pages.push({
        pageNumber: 1,
        kind: 'docx',
        sourceWidthPx: parseFloat(firstComputed.width) || 210 * MM_TO_PX,
        sourceHeightPx: parseFloat(firstComputed.minHeight) || 297 * MM_TO_PX,
        htmlContent: mapWordFontTokens(renderedSections[0].innerHTML),
        paddingCss: `${firstComputed.paddingTop} ${firstComputed.paddingRight} ${firstComputed.paddingBottom} ${firstComputed.paddingLeft}`,
        marginsMm: extractMarginsMmFromComputed(firstComputed),
      });
    }

    const firstPage = pages[0];
    const detected = detectPaperFormatFromPx(
      firstPage.sourceWidthPx,
      firstPage.sourceHeightPx
    );

    const documentMarginsMm: PageMarginsMm | undefined = firstPage.marginsMm
      ? {
          ...firstPage.marginsMm,
          gutter: docGutterMm > 0.1 ? Number(docGutterMm.toFixed(1)) : undefined,
        }
      : undefined;

    return {
      id: `${fileName}-${Date.now()}`,
      fileName,
      fileType: 'docx',
      fileSizeBytes: buffer.byteLength,
      pages,
      scopedCss,
      detectedPaperFormat: detected.format,
      detectedOrientation: detected.orientation,
      documentMarginsMm,
      rawBytes: buffer,
      isCalibrationSheet: options?.isCalibrationSheet,
    };
  } finally {
    document.body.removeChild(stage);
  }
}

export async function parsePdfFile(
  buffer: ArrayBuffer,
  fileName: string
): Promise<ParsedDocument> {
  const loadingTask = pdfjsLib.getDocument({ data: buffer.slice(0) });
  const pdf = await loadingTask.promise;

  if (pdf.numPages === 0) {
    throw new Error('PDF-документ не содержит ни одной страницы.');
  }

  const pages: ParsedPage[] = [];
  const renderScale = 2;

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport1x = page.getViewport({ scale: 1 });
    const viewport2x = page.getViewport({ scale: renderScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport2x.width);
    canvas.height = Math.round(viewport2x.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Не удалось инициализировать графический контекст для PDF.');
    }

    await page.render({
      canvasContext: ctx,
      viewport: viewport2x,
      canvas,
    }).promise;

    const imageDataUrl = canvas.toDataURL('image/png');
    const cssScale = 96 / 72;

    pages.push({
      pageNumber: i,
      kind: 'pdf',
      sourceWidthPx: viewport1x.width * cssScale,
      sourceHeightPx: viewport1x.height * cssScale,
      imageDataUrl,
    });
  }

  const firstPage = pages[0];
  const detected = detectPaperFormatFromPx(
    firstPage.sourceWidthPx,
    firstPage.sourceHeightPx
  );

  return {
    id: `${fileName}-${Date.now()}`,
    fileName,
    fileType: 'pdf',
    fileSizeBytes: buffer.byteLength,
    pages,
    scopedCss: '',
    detectedPaperFormat: detected.format,
    detectedOrientation: detected.orientation,
    rawBytes: buffer,
  };
}

export async function renderPdfBlobToPreviewImages(
  blob: Blob,
  scale = 1.5
): Promise<string[]> {
  const buffer = await blob.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: buffer.slice(0) });
  const pdf = await loadingTask.promise;
  const images: string[] = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    await page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    }).promise;

    images.push(canvas.toDataURL('image/png'));
  }

  await loadingTask.destroy();
  return images;
}

export async function parseDocumentFile(file: File): Promise<ParsedDocument> {
  const lower = file.name.toLowerCase();
  const buffer = await file.arrayBuffer();

  if (lower.endsWith('.docx')) {
    return parseDocxFile(buffer, file.name);
  }
  if (lower.endsWith('.pdf')) {
    return parsePdfFile(buffer, file.name);
  }
  if (lower.endsWith('.doc')) {
    throw new Error(
      'Устаревший формат .doc не поддерживается напрямую. Сохраните документ в Word как .docx или .pdf.'
    );
  }
  throw new Error('Поддерживаются только файлы Word (.docx) и PDF (.pdf).');
}

