import type {
  HandwritingBank,
  HandwritingStyleDNA,
  VerificationIteration,
} from '../handwriting-bank/types';
import { clampStyleDNA } from '../handwriting-bank/defaultProfile';
import { composeHandwrittenDocument } from '../layout-engine/pageComposer';
import { getPaperPreset } from '../layout-engine/paperPresets';
import { renderComposedPageToCanvas } from '../ink-renderer/sheetRenderer';
import { extractAlphaInkFromCanvas, loadImageToCanvas } from './imagePrep';
import {
  detectLinesLocallyWithTextHint,
  extractGlyphsFromDetectedLines,
  type DetectedLineBox,
} from './segmentation';

export interface CloneProgressEvent {
  stage: 'preparing' | 'analyzing' | 'slicing' | 'verifying' | 'done';
  message: string;
  iteration?: number;
  maxIterations?: number;
}

export interface AutoCloneResult {
  updatedBank: HandwritingBank;
  aiSummary: string;
  usedAiVision: boolean;
  addedGlyphsCount: number;
  addedLigaturesCount: number;
  addedWordsCount: number;
  transcribedExcerpt: string;
  originalCropDataUrl: string;
  finalRenderedDataUrl: string;
  warningMessage?: string;
}

interface AnalyzeApiResponse {
  summary: string;
  styleDNA: Partial<HandwritingStyleDNA>;
  lines: DetectedLineBox[];
}

interface CompareApiResponse {
  similarityScore: number;
  critique: string;
  converged: boolean;
  adjustments: {
    slantDeltaDeg: number;
    xHeightMultiplier: number;
    widthScaleMultiplier: number;
    letterSpacingDelta: number;
    wordSpacingDelta: number;
    inkDensityDelta: number;
    strokeWeightDelta: number;
    baselineWaveDelta: number;
  };
}

function cropCanvasRegionDataUrl(
  source: HTMLCanvasElement,
  yminNorm: number,
  xminNorm: number,
  ymaxNorm: number,
  xmaxNorm: number
): string {
  const x0 = Math.max(0, Math.floor((xminNorm / 1000) * source.width) - 12);
  const y0 = Math.max(0, Math.floor((yminNorm / 1000) * source.height) - 12);
  const x1 = Math.min(source.width, Math.ceil((xmaxNorm / 1000) * source.width) + 12);
  const y1 = Math.min(source.height, Math.ceil((ymaxNorm / 1000) * source.height) + 12);
  const w = Math.max(80, x1 - x0);
  const h = Math.max(60, y1 - y0);

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (ctx) {
    ctx.drawImage(source, x0, y0, w, h, 0, 0, w, h);
  }
  return out.toDataURL('image/jpeg', 0.88);
}

async function renderExcerptPreviewDataUrl(
  excerptText: string,
  bank: HandwritingBank
): Promise<string> {
  const paper = getPaperPreset('a5-grid-printbg');
  const composed = composeHandwrittenDocument(excerptText, bank, paper, 1337);
  const page = composed.pages[0];
  const fullCanvas = document.createElement('canvas');
  await renderComposedPageToCanvas(fullCanvas, page, bank, paper, {
    pxPerMm: 5.5,
    forPrint: false,
    seed: 1337,
  });

  // Crop strictly to the rendered lines region so side-by-side visual comparison is 1:1
  const lineCount = Math.max(2, Math.min(6, page.lines.length));
  const cropHeightPx = Math.min(
    fullCanvas.height,
    Math.round((paper.marginTopMm + (lineCount + 1.4) * paper.lineStepMm) * 5.5)
  );
  const crop = document.createElement('canvas');
  crop.width = fullCanvas.width;
  crop.height = Math.max(120, cropHeightPx);
  const ctx = crop.getContext('2d');
  if (ctx) {
    ctx.drawImage(fullCanvas, 0, 0, crop.width, crop.height, 0, 0, crop.width, crop.height);
  }
  return crop.toDataURL('image/png');
}

function applyBoundedAdjustments(
  style: HandwritingStyleDNA,
  adj: CompareApiResponse['adjustments']
): { nextStyle: HandwritingStyleDNA; applied: string[] } {
  const applied: string[] = [];
  const next = { ...style };

  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

  const slantDelta = clamp(adj.slantDeltaDeg || 0, -5, 5);
  if (Math.abs(slantDelta) >= 0.4) {
    next.slantDeg += slantDelta;
    applied.push(`наклон ${slantDelta > 0 ? '+' : ''}${slantDelta.toFixed(1)}°`);
  }

  const xMult = clamp(adj.xHeightMultiplier || 1, 0.85, 1.18);
  if (Math.abs(xMult - 1) >= 0.025) {
    next.xHeightMm *= xMult;
    applied.push(`высота ×${xMult.toFixed(2)}`);
  }

  const wMult = clamp(adj.widthScaleMultiplier || 1, 0.86, 1.16);
  if (Math.abs(wMult - 1) >= 0.025) {
    next.widthScale *= wMult;
    applied.push(`ширина ×${wMult.toFixed(2)}`);
  }

  const lsDelta = clamp(adj.letterSpacingDelta || 0, -0.07, 0.07);
  if (Math.abs(lsDelta) >= 0.01) {
    next.letterSpacing += lsDelta;
    applied.push(`интервал букв ${lsDelta > 0 ? '+' : ''}${lsDelta.toFixed(2)}`);
  }

  const wsDelta = clamp(adj.wordSpacingDelta || 0, -0.2, 0.2);
  if (Math.abs(wsDelta) >= 0.03) {
    next.wordSpacing += wsDelta;
    applied.push(`пробелы ${wsDelta > 0 ? '+' : ''}${wsDelta.toFixed(2)}`);
  }

  const inkDelta = clamp(adj.inkDensityDelta || 0, -0.15, 0.15);
  if (Math.abs(inkDelta) >= 0.02) {
    next.inkDensity += inkDelta;
    applied.push(`плотность пасты ${inkDelta > 0 ? '+' : ''}${Math.round(inkDelta * 100)}%`);
  }

  const swDelta = clamp(adj.strokeWeightDelta || 0, -0.2, 0.2);
  if (Math.abs(swDelta) >= 0.03) {
    next.strokeWeight += swDelta;
    applied.push(`толщина штриха ${swDelta > 0 ? '+' : ''}${swDelta.toFixed(2)}`);
  }

  const waveDelta = clamp(adj.baselineWaveDelta || 0, -0.22, 0.22);
  if (Math.abs(waveDelta) >= 0.03) {
    next.baselineWaveMm += waveDelta;
    applied.push(`волна строки ${waveDelta > 0 ? '+' : ''}${waveDelta.toFixed(2)} мм`);
  }

  return { nextStyle: clampStyleDNA(next), applied };
}

async function fetchWithTimeout(
  url: string,
  payload: unknown,
  timeoutMs = 18_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deterministic local CV measurement of handwriting density & x-height from extracted alpha ink
 * used when Gemini Vision API is temporarily unavailable (rate limit / offline / timeout).
 */
function measureLocalStyleDna(
  surface: ReturnType<typeof extractAlphaInkFromCanvas>,
  lines: DetectedLineBox[],
  baseStyle: HandwritingStyleDNA
): HandwritingStyleDNA {
  let inkSum = 0;
  let inkCount = 0;
  for (let i = 0; i < surface.inkAlpha.length; i += 2) {
    const a = surface.inkAlpha[i];
    if (a > 40) {
      inkSum += a;
      inkCount++;
    }
  }
  const avgAlpha = inkCount > 0 ? inkSum / inkCount / 255 : 0.85;
  const measuredInkDensity = Math.max(0.62, Math.min(0.98, 0.55 + avgAlpha * 0.45));

  // Estimate visual line height ratio from detected bands
  let xHeightMm = baseStyle.xHeightMm;
  if (lines.length >= 2) {
    const lineHeights = lines.map((l) => l.bbox[2] - l.bbox[0]).filter((h) => h > 10);
    const gaps: number[] = [];
    for (let i = 1; i < lines.length; i++) {
      const g = lines[i].bbox[0] - lines[i - 1].bbox[0];
      if (g > 15) gaps.push(g);
    }
    if (lineHeights.length > 0 && gaps.length > 0) {
      const avgH = lineHeights.reduce((s, v) => s + v, 0) / lineHeights.length;
      const avgStep = gaps.reduce((s, v) => s + v, 0) / gaps.length;
      const ratio = avgH / Math.max(1, avgStep);
      xHeightMm = Math.max(2.7, Math.min(4.4, 2.3 + ratio * 2.6));
    }
  }

  return clampStyleDNA({
    ...baseStyle,
    inkColorHex: surface.detectedInkHex,
    inkDensity: measuredInkDensity,
    xHeightMm,
  });
}

/**
 * Full 100% automatic handwriting cloning + autonomous visual self-verification loop.
 * 1. Normalizes lighting & strips notebook grid to preserve real pen-pressure alpha sprites.
 * 2. Calls Gemini Vision to transcribe lines/words with bounding boxes + measure handwriting DNA.
 * 3. Automatically slices whole words, 2-3 char cursive ligatures, and positional allographs.
 * 4. Runs up to 3 visual self-check iterations comparing generated handwriting vs original photo,
 *    automatically refining style parameters until convergence.
 */
export async function runAutomaticHandwritingClone(
  imageSource: File | string,
  sourceName: string,
  currentBank: HandwritingBank,
  options: {
    hintText?: string;
    maxVerificationIterations?: number;
    replaceExistingGlyphs?: boolean;
    onProgress?: (ev: CloneProgressEvent) => void;
  } = {}
): Promise<AutoCloneResult> {
  const {
    hintText = '',
    maxVerificationIterations = 3,
    replaceExistingGlyphs = false,
    onProgress,
  } = options;

  onProgress?.({
    stage: 'preparing',
    message: 'Очищаю фон бумаги и клетки, извлекаю слой реальных чернил…',
  });

  const { canvas, dataUrl, mimeType } = await loadImageToCanvas(imageSource, 1650);
  const surface = extractAlphaInkFromCanvas(canvas);
  const base64Only = dataUrl.split(',')[1] || '';

  onProgress?.({
    stage: 'analyzing',
    message: 'ИИ распознаёт строки, слова, связки и измеряет ДНК вашего почерка…',
  });

  let detectedLines: DetectedLineBox[] = [];
  let aiSummary = '';
  let usedAiVision = false;
  let warningMessage: string | undefined;
  let nextStyle: HandwritingStyleDNA = {
    ...currentBank.style,
    inkColorHex: surface.detectedInkHex,
  };

  try {
    const resp = await fetchWithTimeout(
      '/api/handwriting/analyze',
      {
        imageBase64: base64Only,
        mimeType,
        hintText,
      },
      18_000
    );

    if (resp.ok) {
      const payload = (await resp.json()) as AnalyzeApiResponse;
      usedAiVision = true;
      detectedLines = Array.isArray(payload.lines) ? payload.lines : [];
      aiSummary = payload.summary || 'Почерк успешно проанализирован ИИ.';

      if (payload.styleDNA) {
        const dna = payload.styleDNA;
        const allowedFonts = new Set(['Caveat', 'Marck Script', 'Bad Script', 'Neucha']);
        nextStyle = clampStyleDNA({
          ...nextStyle,
          slantDeg: typeof dna.slantDeg === 'number' ? dna.slantDeg : nextStyle.slantDeg,
          xHeightMm: typeof dna.xHeightMm === 'number' ? dna.xHeightMm : nextStyle.xHeightMm,
          widthScale: typeof dna.widthScale === 'number' ? dna.widthScale : nextStyle.widthScale,
          letterSpacing:
            typeof dna.letterSpacing === 'number' ? dna.letterSpacing : nextStyle.letterSpacing,
          wordSpacing:
            typeof dna.wordSpacing === 'number' ? dna.wordSpacing : nextStyle.wordSpacing,
          lineHeightMultiplier:
            typeof dna.lineHeightMultiplier === 'number'
              ? dna.lineHeightMultiplier
              : nextStyle.lineHeightMultiplier,
          inkDensity: typeof dna.inkDensity === 'number' ? dna.inkDensity : nextStyle.inkDensity,
          strokeWeight:
            typeof dna.strokeWeight === 'number' ? dna.strokeWeight : nextStyle.strokeWeight,
          baselineWaveMm:
            typeof dna.baselineWaveMm === 'number'
              ? dna.baselineWaveMm
              : nextStyle.baselineWaveMm,
          cursiveJoin:
            typeof dna.cursiveJoin === 'number' ? dna.cursiveJoin : nextStyle.cursiveJoin,
          inkColorHex:
            typeof dna.inkColorHex === 'string' && /^#[0-9a-fA-F]{6}$/.test(dna.inkColorHex)
              ? dna.inkColorHex
              : surface.detectedInkHex,
          fallbackFontFamily:
            typeof dna.fallbackFontFamily === 'string' && allowedFonts.has(dna.fallbackFontFamily)
              ? (dna.fallbackFontFamily as HandwritingStyleDNA['fallbackFontFamily'])
              : nextStyle.fallbackFontFamily,
        });
      }
    } else {
      const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
      warningMessage =
        errJson.error || `ИИ-анализ недоступен (HTTP ${resp.status}). Применена локальная автонарезка.`;
    }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    warningMessage = isAbort
      ? 'ИИ-анализ превысил время ожидания. Автоматически выполнена локальная компьютерная нарезка по строкам.'
      : 'Нет связи с сервером ИИ-анализа. Выполнена локальная автонарезка по строкам.';
  }

  // Fallback to deterministic client-side CV line/word slicing when AI wasn't available
  if (detectedLines.length === 0 && hintText.trim().length > 0) {
    detectedLines = detectLinesLocallyWithTextHint(surface, hintText);
    nextStyle = measureLocalStyleDna(surface, detectedLines, nextStyle);
    if (!aiSummary) {
      aiSummary =
        'Выполнена локальная компьютерная автонарезка по строкам и измерение плотности чернил и размера букв.';
    }
  }

  onProgress?.({
    stage: 'slicing',
    message: 'Нарезаю целые частые слова, 2–3-буквенные лигатуры и варианты каждой буквы…',
  });

  const newlyExtracted = extractGlyphsFromDetectedLines(surface, detectedLines, sourceName, 4);
  const addedLigaturesCount = newlyExtracted.filter((g) => g.kind === 'ligature').length;
  const addedWordsCount = newlyExtracted.filter((g) => g.kind === 'word').length;
  const addedGlyphsCount = newlyExtracted.filter((g) => g.kind === 'char').length;

  const mergedGlyphs = replaceExistingGlyphs
    ? newlyExtracted
    : [...currentBank.glyphs, ...newlyExtracted].slice(-1200);

  let workingBank: HandwritingBank = {
    ...currentBank,
    updatedAt: Date.now(),
    style: nextStyle,
    glyphs: mergedGlyphs,
    sourceSampleNames: Array.from(new Set([...currentBank.sourceSampleNames, sourceName])),
    verificationHistory: [],
  };

  // Pick a clean 3-4 line excerpt from the analyzed page for 1:1 side-by-side self-verification
  const excerptLines = detectedLines.slice(0, 4);
  const transcribedExcerpt =
    excerptLines.map((l) => l.text).join('\n').trim() ||
    hintText.split('\n').slice(0, 4).join('\n').trim() ||
    'Конспект лекции по физике и математике.';

  const cropYMin = excerptLines.length
    ? Math.min(...excerptLines.map((l) => l.bbox[0]))
    : 50;
  const cropXMin = excerptLines.length
    ? Math.min(...excerptLines.map((l) => l.bbox[1]))
    : 40;
  const cropYMax = excerptLines.length
    ? Math.max(...excerptLines.map((l) => l.bbox[2]))
    : 450;
  const cropXMax = excerptLines.length
    ? Math.max(...excerptLines.map((l) => l.bbox[3]))
    : 960;

  const originalCropDataUrl = cropCanvasRegionDataUrl(
    canvas,
    cropYMin,
    cropXMin,
    cropYMax,
    cropXMax
  );
  const originalCropBase64 = originalCropDataUrl.split(',')[1] || '';

  let finalRenderedDataUrl = await renderExcerptPreviewDataUrl(transcribedExcerpt, workingBank);
  const history: VerificationIteration[] = [];

  // Autonomous Visual Self-Verification & Auto-Tuning Loop (runs only when AI Vision is live)
  if (usedAiVision && maxVerificationIterations > 0) {
    for (let iter = 1; iter <= maxVerificationIterations; iter++) {
      onProgress?.({
        stage: 'verifying',
        iteration: iter,
        maxIterations: maxVerificationIterations,
        message: `Самопроверка сходства (${iter}/${maxVerificationIterations}): сравниваю копию с вашим оригиналом и подкручиваю параметры…`,
      });

      try {
        const renderedBase64 = finalRenderedDataUrl.split(',')[1] || '';
        const cmpResp = await fetchWithTimeout(
          '/api/handwriting/compare',
          {
            originalBase64: originalCropBase64,
            originalMimeType: 'image/jpeg',
            renderedBase64,
            currentStyle: workingBank.style,
            iteration: iter,
          },
          18_000
        );

        if (!cmpResp.ok) break;
        const cmp = (await cmpResp.json()) as CompareApiResponse;
        const score = Math.max(0, Math.min(100, Math.round(cmp.similarityScore || 0)));

        const { nextStyle: tunedStyle, applied } = cmp.converged
          ? { nextStyle: workingBank.style, applied: [] }
          : applyBoundedAdjustments(workingBank.style, cmp.adjustments);

        history.push({
          iteration: iter,
          similarityScore: score,
          critique: cmp.critique || 'Визуальная проверка завершена.',
          appliedAdjustments: applied,
          converged: Boolean(cmp.converged || applied.length === 0),
          previewDataUrl: finalRenderedDataUrl,
        });

        workingBank = {
          ...workingBank,
          style: tunedStyle,
          lastSimilarityScore: score,
          verificationHistory: [...history],
        };

        if (cmp.converged || applied.length === 0) {
          break;
        }

        // Re-render with refined DNA for next verification round or final display
        finalRenderedDataUrl = await renderExcerptPreviewDataUrl(transcribedExcerpt, workingBank);
      } catch {
        break;
      }
    }
  }

  onProgress?.({
    stage: 'done',
    message: 'Клонирование и самопроверка завершены.',
  });

  return {
    updatedBank: workingBank,
    aiSummary,
    usedAiVision,
    addedGlyphsCount,
    addedLigaturesCount,
    addedWordsCount,
    transcribedExcerpt,
    originalCropDataUrl,
    finalRenderedDataUrl,
    warningMessage,
  };
}
