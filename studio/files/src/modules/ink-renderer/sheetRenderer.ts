import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import type { ComposedLine, ComposedPage, ComposedTable } from '../layout-engine/pageComposer';
import { getOutputSheetGeometry, type PaperCalibration } from '../layout-engine/paperPresets';
import { createSeededRandom } from '../layout-engine/handPhysics';
import { hexToRgb, rgbaString } from './inkPalette';
import { drawA5CropMarksOnA4Carrier, drawNotebookPaper } from './paperRenderer';
import {
  drawHandwrittenSymbolStroke,
  hasHandwrittenSymbolStroke,
} from './symbolStrokeRenderer';
import { fitLoops } from './loopFit';
import { measureEnds, penLink, type InkPoint } from './penLinks';
import { supported, ink } from './penMotion.js';
import { planTrajectoryRoute, type CanonicalPlacedGlyph } from './trajectoryRoute';
import {
  computePlacedWordInkBoundsMm,
  placeTrajectoryWord,
  type TrajectoryTokenPlacement,
} from './trajectorySpacing';

export type WordRenderBranch =
  | 'trajectories'
  | 'png'
  | 'procedural-symbol'
  | 'font'
  | 'mixed-fallback';

export type TrajectoryFallbackReason =
  | 'used-trajectories'
  | 'engine-disabled'
  | 'trajectories-disabled'
  | 'empty-word'
  | 'missing-glyph'
  | 'missing-pen-paths'
  | 'invalid-trajectory';

export interface TokenRenderKindInfo {
  text: string;
  kind: MatchedToken['kind'];
  glyphId: string | null;
  hasPenPaths: boolean;
  trajectorySupported: boolean;
  fallbackKind: 'trajectory' | 'png' | 'procedural-symbol' | 'font';
}

export interface WordRenderDecision {
  wordText: string;
  useTrajectories: boolean;
  reason: TrajectoryFallbackReason;
  branch: WordRenderBranch;
  tokens: TokenRenderKindInfo[];
}

export interface WordRenderExecutionEvent {
  wordText: string;
  decision: WordRenderDecision;
  invokedInk: boolean;
  actualTokenBranches: Array<'trajectory' | 'png' | 'procedural-symbol' | 'font'>;
  appliedShiftsXHeight: number[];
  /** Applied glyph IDs (null for non-glyph tokens) */
  appliedGlyphIds?: Array<string | null>;
  /** Exact word origin X in mm */
  wordOriginXMm?: number;
  /** Exact cursor advance end X in mm */
  cursorEndXMm?: number;
  /** Exact physical leftmost ink X in mm (including pen radius, tilt & strike) measured BEFORE canvas clipping */
  renderedInkLeftMm?: number;
  /** Exact physical rightmost ink X in mm (including pen radius, tilt & strike) measured BEFORE canvas clipping */
  renderedInkRightMm?: number;
  /** Exact physical bottommost ink offset below word baseline in mm measured BEFORE canvas clipping */
  renderedInkBottomMm?: number;
  /** Exact physical topmost ink offset relative to word baseline in mm measured BEFORE canvas clipping */
  renderedInkTopMm?: number;
  /** Exact physical topmost world Y in mm measured BEFORE canvas clipping */
  renderedInkWorldTopMm?: number;
  /** Exact physical bottommost world Y in mm measured BEFORE canvas clipping */
  renderedInkWorldBottomMm?: number;
  /** Applied belowU passed to penMotion.place */
  appliedBelowU?: number;
  /** Applied lineStepMm passed to penMotion.place / fitLoops */
  appliedLineStepMm?: number;
  /** Gap from previous word cursor advance end to this word origin (mm) */
  cursorGapFromPrevMm?: number;
  /** True ink-to-ink gap from previous word right ink edge to this word left ink edge (mm) */
  inkGapFromPrevMm?: number;
  /** Confirmed overflow past [hardLeftMm, hardRightMm] in mm measured BEFORE canvas clipping (0 when clean) */
  confirmedBoundaryOverflowMm?: number;
  /** Explicit reason when confirmedBoundaryOverflowMm > 0 */
  boundaryViolationReason?: 'none' | 'fallback-width-exceeded-budget' | 'hard-bound-exceeded';
  /** Hard physical left boundary in mm for this line/cell */
  hardLeftMm?: number;
  /** Hard physical right boundary in mm for this line/cell */
  hardRightMm?: number;
  /** Effective line/cell right boundary in mm */
  maxRightMm?: number;
  /** Distinguishes exact trajectory outer-ink guarantee from estimated fallback */
  boundaryGuarantee?: 'trajectory-exact' | 'fallback-estimated';
}

export interface PageRenderBreakdown {
  totalWords: number;
  trajectoryWords: number;
  pngWords: number;
  proceduralSymbolWords: number;
  fontWords: number;
  mixedFallbackWords: number;
  fallbackReasons: Partial<Record<TrajectoryFallbackReason, number>>;
}

export function shouldUseWordTrajectories(
  tokens: readonly MatchedToken[],
  bank: HandwritingBank,
  enableCodexEngine: boolean
): boolean {
  return (
    enableCodexEngine &&
    bank.useTrajectories !== false &&
    tokens.length > 0 &&
    tokens.every((t) => supported(t.glyph))
  );
}

export function explainWordRenderDecision(
  wordText: string,
  tokens: readonly MatchedToken[],
  bank: HandwritingBank,
  enableCodexEngine: boolean
): WordRenderDecision {
  const useTrajectories = shouldUseWordTrajectories(tokens, bank, enableCodexEngine);

  let reason: TrajectoryFallbackReason;
  if (!tokens.length) {
    reason = 'empty-word';
  } else if (!enableCodexEngine) {
    reason = 'engine-disabled';
  } else if (bank.useTrajectories === false) {
    reason = 'trajectories-disabled';
  } else if (useTrajectories) {
    reason = 'used-trajectories';
  } else {
    const firstFailed = tokens.find((t) => !supported(t.glyph));
    if (!firstFailed || !firstFailed.glyph) {
      reason = 'missing-glyph';
    } else if (!firstFailed.glyph.penPaths || firstFailed.glyph.penPaths.length === 0) {
      reason = 'missing-pen-paths';
    } else {
      reason = 'invalid-trajectory';
    }
  }

  const tokenInfo: TokenRenderKindInfo[] = tokens.map((t) => {
    const hasPenPaths = Boolean(t.glyph?.penPaths && t.glyph.penPaths.length > 0);
    const trajectorySupported = supported(t.glyph);
    const fallbackKind: TokenRenderKindInfo['fallbackKind'] = useTrajectories
      ? 'trajectory'
      : t.glyph
        ? 'png'
        : hasHandwrittenSymbolStroke(t.text)
          ? 'procedural-symbol'
          : 'font';
    return {
      text: t.text,
      kind: t.kind,
      glyphId: t.glyph?.id ?? null,
      hasPenPaths,
      trajectorySupported,
      fallbackKind,
    };
  });

  let branch: WordRenderBranch;
  if (useTrajectories) {
    branch = 'trajectories';
  } else if (!tokenInfo.length) {
    branch = 'font';
  } else {
    const firstKind = tokenInfo[0].fallbackKind;
    const uniform = tokenInfo.every((item) => item.fallbackKind === firstKind);
    branch = uniform && firstKind !== 'trajectory' ? firstKind : 'mixed-fallback';
  }

  return {
    wordText,
    useTrajectories,
    reason,
    branch,
    tokens: tokenInfo,
  };
}

export function createEmptyPageRenderBreakdown(): PageRenderBreakdown {
  return {
    totalWords: 0,
    trajectoryWords: 0,
    pngWords: 0,
    proceduralSymbolWords: 0,
    fontWords: 0,
    mixedFallbackWords: 0,
    fallbackReasons: {},
  };
}

export function classifyActualTokenBranches(
  actualTokenBranches: readonly ('trajectory' | 'png' | 'procedural-symbol' | 'font')[]
): WordRenderBranch {
  if (!actualTokenBranches.length) return 'font';
  const first = actualTokenBranches[0];
  const uniform = actualTokenBranches.every((b) => b === first);
  if (!uniform) return 'mixed-fallback';
  if (first === 'trajectory') return 'trajectories';
  return first;
}

/**
 * Accumulates ONLY numeric counts from an actual rendered word event based on actualTokenBranches
 * (never retains word text or user content).
 */
export function accumulateWordRenderEvent(
  summary: PageRenderBreakdown,
  event: WordRenderExecutionEvent
): void {
  const actualBranch = classifyActualTokenBranches(event.actualTokenBranches);
  summary.totalWords += 1;
  if (actualBranch === 'trajectories') summary.trajectoryWords += 1;
  else if (actualBranch === 'png') summary.pngWords += 1;
  else if (actualBranch === 'procedural-symbol') summary.proceduralSymbolWords += 1;
  else if (actualBranch === 'font') summary.fontWords += 1;
  else summary.mixedFallbackWords += 1;
  summary.fallbackReasons[event.decision.reason] =
    (summary.fallbackReasons[event.decision.reason] ?? 0) + 1;
}

export const RENDER_BOUNDARY_OVERFLOW_TOLERANCE_MM = 0.02;

export interface PageRenderBoundaryFinding {
  pageNumber: number;
  side: 'front' | 'back';
  maxOverflowMm: number;
  violationCount: number;
  hasExactContourOverflow: boolean;
  hasFallbackEstimatedOverflow: boolean;
  reasons: Array<'fallback-width-exceeded-budget' | 'hard-bound-exceeded'>;
}

export interface RenderBoundaryAudit {
  hasOverflow: boolean;
  maxOverflowMm: number;
  totalViolations: number;
  affectedPages: number[];
  hasExactContourOverflow: boolean;
  hasFallbackEstimatedOverflow: boolean;
  byPage: PageRenderBoundaryFinding[];
}

export interface RenderBoundaryAccumulator {
  record(pageNumber: number, side: 'front' | 'back', event: WordRenderExecutionEvent): void;
  finalize(): RenderBoundaryAudit;
}

/**
 * Collects ONLY numeric render-time boundary overflow telemetry from onWordRendered
 * across one or more pages. Never retains word strings or user text.
 */
export function createRenderBoundaryAccumulator(
  toleranceMm = RENDER_BOUNDARY_OVERFLOW_TOLERANCE_MM
): RenderBoundaryAccumulator {
  const byPageMap = new Map<number, PageRenderBoundaryFinding>();

  return {
    record(pageNumber, side, event) {
      const overflowMm = event.confirmedBoundaryOverflowMm ?? 0;
      if (!Number.isFinite(overflowMm) || overflowMm <= toleranceMm) return;

      let entry = byPageMap.get(pageNumber);
      if (!entry) {
        entry = {
          pageNumber,
          side,
          maxOverflowMm: 0,
          violationCount: 0,
          hasExactContourOverflow: false,
          hasFallbackEstimatedOverflow: false,
          reasons: [],
        };
        byPageMap.set(pageNumber, entry);
      }

      const roundedOverflow = Number(overflowMm.toFixed(4));
      if (roundedOverflow > entry.maxOverflowMm) {
        entry.maxOverflowMm = roundedOverflow;
      }
      entry.violationCount += 1;
      if (event.boundaryGuarantee === 'trajectory-exact') {
        entry.hasExactContourOverflow = true;
      } else {
        entry.hasFallbackEstimatedOverflow = true;
      }
      const reason =
        event.boundaryViolationReason && event.boundaryViolationReason !== 'none'
          ? event.boundaryViolationReason
          : 'hard-bound-exceeded';
      if (!entry.reasons.includes(reason)) {
        entry.reasons.push(reason);
      }
    },

    finalize(): RenderBoundaryAudit {
      const byPage = [...byPageMap.values()].sort((a, b) => a.pageNumber - b.pageNumber);
      let maxOverflowMm = 0;
      let totalViolations = 0;
      let hasExactContourOverflow = false;
      let hasFallbackEstimatedOverflow = false;

      for (const p of byPage) {
        if (p.maxOverflowMm > maxOverflowMm) maxOverflowMm = p.maxOverflowMm;
        totalViolations += p.violationCount;
        if (p.hasExactContourOverflow) hasExactContourOverflow = true;
        if (p.hasFallbackEstimatedOverflow) hasFallbackEstimatedOverflow = true;
      }

      return {
        hasOverflow: totalViolations > 0,
        maxOverflowMm: Number(maxOverflowMm.toFixed(4)),
        totalViolations,
        affectedPages: byPage.map((p) => p.pageNumber),
        hasExactContourOverflow,
        hasFallbackEstimatedOverflow,
        byPage,
      };
    },
  };
}

export function summarizePageRenderBreakdown(
  page: ComposedPage | null | undefined,
  bank: HandwritingBank | null | undefined,
  enableCodexEngine: boolean
): PageRenderBreakdown {
  const summary = createEmptyPageRenderBreakdown();
  if (!page || !bank) return summary;

  const visitLine = (line: ComposedLine) => {
    if (line.blockKind === 'blank') return;
    for (const word of line.words) {
      const dec = explainWordRenderDecision(word.text, word.tokens, bank, enableCodexEngine);
      summary.totalWords += 1;
      if (dec.branch === 'trajectories') summary.trajectoryWords += 1;
      else if (dec.branch === 'png') summary.pngWords += 1;
      else if (dec.branch === 'procedural-symbol') summary.proceduralSymbolWords += 1;
      else if (dec.branch === 'font') summary.fontWords += 1;
      else summary.mixedFallbackWords += 1;
      summary.fallbackReasons[dec.reason] = (summary.fallbackReasons[dec.reason] ?? 0) + 1;
    }
  };

  for (const line of page.lines) {
    visitLine(line);
  }
  for (const table of page.tables ?? []) {
    for (const row of table.rows) {
      for (const cell of row.cells) {
        for (const cellLine of cell.lines) {
          visitLine(cellLine);
        }
      }
    }
  }

  return summary;
}

export function getBankTrajectoryStats(bank: HandwritingBank | null | undefined): {
  available: boolean;
  supportedCount: number;
  totalCount: number;
} {
  if (!bank || !bank.glyphs.length) {
    return { available: false, supportedCount: 0, totalCount: 0 };
  }
  let supportedCount = 0;
  for (const g of bank.glyphs) {
    if (supported(g)) supportedCount++;
  }
  return {
    available: supportedCount > 0,
    supportedCount,
    totalCount: bank.glyphs.length,
  };
}

// Key by GlyphSample object identity so imported JSON banks reusing IDs never collide
const tintedSpriteCache = new WeakMap<GlyphSample, Map<string, HTMLCanvasElement>>();

function getCachedTintedSprite(
  glyph: GlyphSample,
  inkHex: string
): HTMLCanvasElement | null {
  return tintedSpriteCache.get(glyph)?.get(inkHex) ?? null;
}

async function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  return img;
}

async function getTintedGlyphCanvas(
  glyph: GlyphSample,
  inkHex: string
): Promise<HTMLCanvasElement | null> {
  const palette = tintedSpriteCache.get(glyph) ?? new Map<string, HTMLCanvasElement>();
  tintedSpriteCache.set(glyph, palette);
  const cached = palette.get(inkHex);
  if (cached) return cached;

  try {
    const img = await loadImage(glyph.alphaPngDataUrl);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, img.naturalWidth || glyph.width);
    canvas.height = Math.max(1, img.naturalHeight || glyph.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = imgData.data;
    const { r, g, b } = hexToRgb(inkHex);

    // Recolor RGB to the calibrated inkjet pen color while preserving exact pen-pressure alpha!
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a > 0) {
        // Subtle darker pooling where pressure alpha is highest (realistic ballpoint physics)
        const pressureBoost = a > 205 ? 0.88 : 1.0;
        data[i] = Math.round(r * pressureBoost);
        data[i + 1] = Math.round(g * pressureBoost);
        data[i + 2] = Math.round(b * pressureBoost);
      }
    }
    ctx.putImageData(imgData, 0, 0);

    if (palette.size >= 4) {
      palette.clear();
    }
    palette.set(inkHex, canvas);
    return canvas;
  } catch {
    return null;
  }
}

export async function preloadBankSprites(
  bank: HandwritingBank,
  inkHex: string
): Promise<void> {
  const tasks = bank.glyphs.map((g) => getTintedGlyphCanvas(g, inkHex));
  await Promise.allSettled(tasks);
}

/** Draws an organic, slightly imperfect hand-drawn pen line (for underlines, crossouts, and hand-ruled tables) */
function drawHandLine(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thicknessPx: number,
  color: string,
  rng: () => number,
  wobblePx = 1.4
): void {
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const segments = Math.max(3, Math.round(dist / 26));
  const lineRng = createSeededRandom(Math.floor(rng() * 0x7fffffff) ^ 0x51a7);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = thicknessPx;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(x1 + (lineRng() - 0.5) * wobblePx * 0.5, y1 + (lineRng() - 0.5) * wobblePx);
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const isHorizontal = Math.abs(x2 - x1) >= Math.abs(y2 - y1);
    const jx = isHorizontal ? 0 : (lineRng() - 0.5) * wobblePx * 1.15;
    const jy = isHorizontal ? (lineRng() - 0.5) * wobblePx * 1.15 : 0;
    const px = x1 + (x2 - x1) * t + jx;
    const py = y1 + (y2 - y1) * t + jy;
    ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.restore();
}

export interface RenderSheetOptions {
  pxPerMm: number;
  forPrint: boolean;
  seed?: number;
  enableCodexEngine?: boolean;
  onWordRendered?: (event: WordRenderExecutionEvent) => void;
}

function renderComposedLine(
  ctx: CanvasRenderingContext2D,
  line: ComposedLine,
  page: ComposedPage,
  bank: HandwritingBank,
  pxPerMm: number,
  baseFontFamily: string,
  rng: () => number,
  options: {
    inTableCell?: boolean;
    isTableHeader?: boolean;
    hardLeftMm?: number;
    hardRightMm?: number;
    maxRightPx?: number;
    lineStep?: number;
    enableCodexEngine?: boolean;
    onWordRendered?: (event: WordRenderExecutionEvent) => void;
  } = {}
): void {
  if (line.blockKind === 'blank') return;

  const style = bank.style;
  const lineBaselineYPx = line.baselineYMm * pxPerMm;
  const lineSlopeRad = (line.dynamics.lineSlopeDeg * Math.PI) / 180;
  const slantShear = -Math.tan((line.dynamics.effectiveSlantDeg * Math.PI) / 180);
  const cellScaleMult = options.inTableCell ? (options.isTableHeader ? 0.92 : 0.88) : 1.0;

  // Optional margin date/note (e.g. "16.12") rendered neatly in outer margin
  if (line.marginNote && !options.inTableCell) {
    const marginXMm =
      page.redMarginXMm !== null
        ? page.side === 'front'
          ? page.redMarginXMm + 2.5
          : Math.max(3, page.redMarginXMm - 16)
        : Math.max(2, page.leftMarginMm - 11);
    ctx.save();
    ctx.translate(marginXMm * pxPerMm, lineBaselineYPx - 0.3 * pxPerMm);
    ctx.rotate(((rng() - 0.5) * 3 * Math.PI) / 180);
    ctx.transform(1, 0, slantShear * 0.5, 1, 0, 0);
    const noteFontPx = Math.max(10, style.xHeightMm * 1.45 * pxPerMm);
    ctx.font = `500 ${noteFontPx.toFixed(1)}px ${baseFontFamily}`;
    ctx.fillStyle = rgbaString(style.inkColorHex, style.inkDensity * 0.85);
    ctx.fillText(line.marginNote, 0, 0);
    ctx.restore();
  }

  // Bullet / numbered marker to the left of text start (uses personal glyph sprites for 1., 2., - or vector strokes for →, •, ☐, ☑!)
  if (line.marker && !options.inTableCell) {
    const markerX = (line.leftXMm - 5.4) * pxPerMm;
    const markerY = lineBaselineYPx + (rng() - 0.5) * 0.4 * pxPerMm;
    const markerChars = Array.from(line.marker);
    const markerSprites = markerChars.map((ch) => {
      const g = bank.glyphs.find((item) => item.kind === 'char' && item.text === ch);
      const sp = g ? getCachedTintedSprite(g, style.inkColorHex) : null;
      return g && sp ? { g, sp } : null;
    });

    if (markerSprites.length > 0 && markerSprites.every((item) => item !== null)) {
      const targetXHeightPx = style.xHeightMm * pxPerMm;
      let mx = markerX;
      ctx.save();
      ctx.globalAlpha = Math.min(1, style.inkDensity * 0.94);
      for (const item of markerSprites) {
        if (!item) continue;
        const { g, sp } = item;
        const scale = targetXHeightPx / Math.max(8, g.refXHeightPx);
        const dw = sp.width * scale * line.dynamics.effectiveWidthScale;
        const dh = sp.height * scale;
        const lbPx = (g.leftBearing ?? 0) * targetXHeightPx * line.dynamics.effectiveWidthScale;
        const rbPx = (g.rightBearing ?? 0) * targetXHeightPx * line.dynamics.effectiveWidthScale;
        ctx.drawImage(sp, mx + lbPx, markerY - dh * g.baselineRatio, dw, dh);
        mx += Math.max(targetXHeightPx * 0.22, dw + lbPx + rbPx);
      }
      ctx.restore();
    } else if (hasHandwrittenSymbolStroke(line.marker)) {
      drawHandwrittenSymbolStroke(ctx, line.marker, markerX, markerY, style.xHeightMm * pxPerMm, {
        inkHex: style.inkColorHex,
        alpha: style.inkDensity * 0.92,
        strokeWeight: style.strokeWeight,
        widthScale: line.dynamics.effectiveWidthScale,
        slantShear,
        rng,
      });
    } else {
      ctx.save();
      ctx.translate(markerX, markerY);
      const mFontPx = Math.max(10, style.xHeightMm * 1.65 * pxPerMm);
      ctx.font = `500 ${mFontPx.toFixed(1)}px ${baseFontFamily}`;
      ctx.fillStyle = rgbaString(style.inkColorHex, style.inkDensity * 0.92);
      ctx.fillText(line.marker, 0, 0);
      ctx.restore();
    }
  }

  let headingStartPx: number | null = null;
  let headingEndPx = 0;
  let prevWordEndPx = -1;
  let prevWordInkEndPx = -1;
  let prevWordWasFallback = false;
  const minInkGapPx = 0.35 * pxPerMm;
  const minWordGapPx = Math.max(
    minInkGapPx,
    style.xHeightMm *
      cellScaleMult *
      Math.max(0.55, style.wordSpacing * (options.inTableCell ? 0.58 : 0.72)) *
      pxPerMm
  );
  const effectiveLineStepMm = options.lineStep ?? line.lineStepMm ?? 5;

  for (const word of line.words) {
    const sizeFactor =
      !options.inTableCell && line.blockKind === 'heading1'
        ? 1.18
        : !options.inTableCell && line.blockKind === 'heading2'
          ? 1.08
          : word.style === 'sup' || word.style === 'sub'
            ? 0.68
            : 1.0;

    const supSubShiftPx =
      word.style === 'sup'
        ? -style.xHeightMm * cellScaleMult * 0.56 * pxPerMm
        : word.style === 'sub'
          ? style.xHeightMm * cellScaleMult * 0.34 * pxPerMm
          : 0;

    const plannedXPx = word.xMm * pxPerMm;
    const effectiveHardLeftMm = options.hardLeftMm ?? line.hardLeftMm ?? page.leftMarginMm;
    const effectiveHardRightMm =
      options.hardRightMm ??
      line.hardRightMm ??
      (typeof options.maxRightPx === 'number'
        ? options.maxRightPx / pxPerMm
        : line.maxRightMm ?? page.widthMm - page.rightMarginMm);
    const wordLeftOverhangPx = Math.max(0, -(word.inkLeftExtentMm ?? 0)) * pxPerMm;
    let wordXPx =
      prevWordEndPx < 0
        ? plannedXPx
        : word.attachedToPrev
          ? prevWordEndPx + 0.15 * pxPerMm
          : Math.max(
              plannedXPx,
              prevWordEndPx + minWordGapPx,
              prevWordInkEndPx + minInkGapPx + wordLeftOverhangPx
            );

    let pushedByFallbackOverflow = false;

    // If a preceding PNG/font fallback word rendered wider than estimated and pushed this
    // trajectory word past hardRightMm, tighten the inter-word gap down to >= 0.35 mm ink-to-ink
    // (accounting for negative left overhang!) so strokes never collide; if even minSafeXPx exceeds
    // hardRightMm, keep ink separated and report confirmedBoundaryOverflowMm explicitly.
    if (
      prevWordEndPx >= 0 &&
      !word.attachedToPrev &&
      wordXPx > plannedXPx &&
      word.boundaryGuarantee === 'trajectory-exact' &&
      typeof word.inkRightExtentMm === 'number' &&
      wordXPx / pxPerMm + word.inkRightExtentMm > effectiveHardRightMm + 1e-6
    ) {
      const targetMaxXPx = (effectiveHardRightMm - word.inkRightExtentMm) * pxPerMm;
      const minSafeXPx = Math.max(
        plannedXPx,
        prevWordEndPx + minInkGapPx,
        prevWordInkEndPx + minInkGapPx + wordLeftOverhangPx
      );
      wordXPx = Math.max(minSafeXPx, Math.min(wordXPx, targetMaxXPx));
      if (minSafeXPx > targetMaxXPx + 1e-4 && prevWordWasFallback) {
        pushedByFallbackOverflow = true;
      }
    }

    const slopeDeltaPx = (wordXPx - line.leftXMm * pxPerMm) * Math.sin(lineSlopeRad);
    const wordBaselinePx =
      lineBaselineYPx +
      slopeDeltaPx +
      word.dynamics.baselineOffsetMm * (options.inTableCell ? 0.55 : 1.0) * pxPerMm +
      supSubShiftPx;

    if (headingStartPx === null) headingStartPx = wordXPx;

    const targetXHeightPx =
      style.xHeightMm * cellScaleMult * sizeFactor * word.dynamics.scaleJitter * pxPerMm;

    // Highlighter strip (drawn underneath ink)
    if (word.style === 'highlight') {
      const fontPxPreview = targetXHeightPx * 1.62;
      const weightPreview =
        line.blockKind === 'heading1' || options.isTableHeader || style.strokeWeight > 1.18
          ? 600
          : 400;
      ctx.save();
      ctx.font = `${weightPreview} ${fontPxPreview.toFixed(1)}px ${baseFontFamily}`;
      const measuredHighlightWidthPx = Math.max(
        word.widthMm * pxPerMm,
        ctx.measureText(word.text).width * line.dynamics.effectiveWidthScale
      );
      ctx.restore();

      const hlWidthPx = measuredHighlightWidthPx + 1.5 * pxPerMm;
      const hlHeightPx = style.xHeightMm * cellScaleMult * 1.38 * pxPerMm;
      ctx.save();
      ctx.translate(wordXPx - 0.45 * pxPerMm, wordBaselinePx - hlHeightPx * 0.72);
      ctx.rotate(((rng() - 0.5) * 1.1 * Math.PI) / 180);
      ctx.fillStyle = 'rgba(253, 224, 71, 0.38)';
      ctx.beginPath();
      ctx.roundRect(0, 0, hlWidthPx, hlHeightPx, hlHeightPx * 0.25);
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.translate(wordXPx, wordBaselinePx);
    const wordTiltDeg = word.dynamics.tiltDeg * (options.inTableCell ? 0.55 : 1.0);
    ctx.rotate((wordTiltDeg * Math.PI) / 180);

    const useCodexEngine = options.enableCodexEngine !== false;
    const wordDecision = explainWordRenderDecision(word.text, word.tokens, bank, useCodexEngine);
    const useMotion = wordDecision.useTrajectories;
    let paths: CanonicalPlacedGlyph[] = [];
    const actualTokenBranches: Array<'trajectory' | 'png' | 'procedural-symbol' | 'font'> = [];
    const unit = targetXHeightPx / 40;
    let cursorPx = 0;
    let previousEnd: InkPoint | null = null;
    let renderedInkLeftMm: number | undefined;
    let renderedInkRightMm: number | undefined;
    let renderedInkTopMm: number | undefined;
    let renderedInkBottomMm: number | undefined;
    let appliedBelowU: number | undefined;
    let fallbackMinInkPx = 0;
    let fallbackMaxInkPx = 0;

    // Strictly honor the finalized layout plan (including all-zero plans when budget forbade shifts).
    // For legacy ComposedPage objects lacking trajectoryPairShifts, stay safely at zero shifts
    // instead of running unconstrained optimization that could cross the right margin.
    let appliedShiftsXHeight: number[] = new Array<number>(word.tokens.length).fill(0);
    if (
      useMotion &&
      style.cursiveJoin > 0 &&
      word.tokens.length >= 2 &&
      Array.isArray(word.trajectoryPairShifts) &&
      word.trajectoryPairShifts.length === word.tokens.length
    ) {
      appliedShiftsXHeight = word.trajectoryPairShifts;
    }

    let invokedInk = false;
    if (useMotion) {
      const hasStoredTokenPlans =
        Array.isArray(word.trajectoryTokenPlans) &&
        word.trajectoryTokenPlans.length === word.tokens.length;
      const effectiveTokenPlans: TrajectoryTokenPlacement[] = hasStoredTokenPlans
        ? word.trajectoryTokenPlans!
        : word.tokens.map(() => {
            const alpha = Math.max(
              0.52,
              Math.min(1, word.dynamics.inkOpacity * (0.93 + rng() * 0.12))
            );
            const scaleJitter = 0.985 + rng() * 0.03;
            const yShiftMm = (rng() - 0.5) * 0.08;
            const extraTiltRad = ((rng() - 0.5) * 0.9 * Math.PI) / 180;
            return { scaleJitter, yShiftMm, extraTiltRad, alpha };
          });

      const trajGlyphs: GlyphSample[] = [];
      for (const token of word.tokens) {
        actualTokenBranches.push('trajectory');
        trajGlyphs.push(token.glyph!);
      }

      const placedGeom = placeTrajectoryWord({
        glyphs: trajGlyphs,
        shiftsXHeight: appliedShiftsXHeight,
        xHeightMm: style.xHeightMm * cellScaleMult * sizeFactor,
        widthScale: line.dynamics.effectiveWidthScale,
        letterSpacing: style.letterSpacing,
        lineStepMm: effectiveLineStepMm,
        wordScale: word.dynamics.scaleJitter,
        tokenPlans: effectiveTokenPlans,
        belowU: word.trajectoryBelowU,
      });

      paths = placedGeom.placed;
      cursorPx = placedGeom.cursorAdvanceMm * pxPerMm;
      appliedBelowU = placedGeom.belowU;

      if (paths.length) {
        invokedInk = true;
        const route = planTrajectoryRoute(
          paths,
          style.cursiveJoin,
          word.trajectoryRouteOverrides
        );
        const inkBoundsMm = computePlacedWordInkBoundsMm(
          paths,
          placedGeom.cursorEndU,
          placedGeom.effectiveXHeightMm,
          0,
          {
            exactTiltDeg: wordTiltDeg,
            scaleMultiplier: 1.0,
            route,
          }
        );
        renderedInkLeftMm = wordXPx / pxPerMm + inkBoundsMm.leftMm;
        renderedInkRightMm = wordXPx / pxPerMm + inkBoundsMm.rightMm;
        renderedInkTopMm = inkBoundsMm.topMm;
        renderedInkBottomMm = inkBoundsMm.bottomMm;

        if (!ink(ctx, route, unit, style.inkColorHex)) {
          // Bound offscreen memory for unusually long unbroken strings
          for (const path of paths) {
            ink(ctx, planTrajectoryRoute([path], 0), unit, style.inkColorHex);
          }
        }
      }
    } else {
      for (let tIdx = 0; tIdx < word.tokens.length; tIdx++) {
        const token: MatchedToken = word.tokens[tIdx];

        const charScaleJitter = 0.97 + rng() * 0.06;
        const charYShift = (rng() - 0.5) * 0.2 * pxPerMm;
        const charAlpha = Math.max(
          0.52,
          Math.min(1, word.dynamics.inkOpacity * (0.93 + rng() * 0.12))
        );

        const spriteCanvas = token.glyph
          ? getCachedTintedSprite(token.glyph, style.inkColorHex)
          : null;

        if (token.glyph && spriteCanvas) {
          // Real / calibrated personal handwriting alpha-sprite with optical bearings
          const spriteScaleJitter = 0.985 + rng() * 0.03;
          const spriteYShift = (rng() - 0.5) * 0.08 * pxPerMm;
          const refH = Math.max(8, token.glyph.refXHeightPx);
          const scale = (targetXHeightPx / refH) * spriteScaleJitter;
          const glyphW = spriteCanvas.width;
          const glyphH = spriteCanvas.height;
          const drawW = glyphW * scale * line.dynamics.effectiveWidthScale;
          const drawH = glyphH * scale;
          const baselineInImg = drawH * token.glyph.baselineRatio;
          const lbPx =
            (token.glyph.leftBearing ?? 0) *
            targetXHeightPx *
            spriteScaleJitter *
            line.dynamics.effectiveWidthScale;
          const rbPx =
            (token.glyph.rightBearing ?? 0) *
            targetXHeightPx *
            spriteScaleJitter *
            line.dynamics.effectiveWidthScale;

          const extraTilt = ((rng() - 0.5) * 0.9 * Math.PI) / 180;

          actualTokenBranches.push('png');
          ctx.save();
          ctx.globalAlpha = charAlpha;

          if (useCodexEngine) {
            const ends = measureEnds(spriteCanvas, token.glyph);
            if (ends) {
              const point = (p: InkPoint): InkPoint => ({
                x: cursorPx + lbPx + (p.x * drawW) / spriteCanvas.width - extraTilt * p.y * scale,
                y: spriteYShift + p.y * scale + (extraTilt * p.x * drawW) / spriteCanvas.width,
              });
              if (previousEnd && /^\p{Ll}/u.test(token.text)) {
                penLink(
                  ctx,
                  previousEnd,
                  point(ends.start),
                  targetXHeightPx,
                  style.inkColorHex,
                  charAlpha,
                  style.cursiveJoin
                );
              }
              previousEnd = point(ends.end);
            } else {
              previousEnd = null;
            }
          } else {
            previousEnd = null;
          }

          ctx.translate(cursorPx + lbPx, spriteYShift);
          ctx.rotate(extraTilt);

          if (useCodexEngine) {
            // Fit tall loops into available line spacing without distorting letter bodies
            const step = effectiveLineStepMm * pxPerMm;
            const room = Math.min(
              1.62 * targetXHeightPx,
              Math.max(0.85 * targetXHeightPx, step - 1.16 * targetXHeightPx)
            );
            const maxTop = Math.max(1.72 * targetXHeightPx, step * 0.83);
            const fitted = fitLoops(
              spriteCanvas,
              spriteCanvas.height * token.glyph.baselineRatio,
              refH,
              maxTop / scale,
              room / scale
            );
            ctx.drawImage(fitted.image, 0, -fitted.baseline * scale, drawW, fitted.image.height * scale);
          } else {
            ctx.drawImage(spriteCanvas, 0, -baselineInImg, drawW, drawH);
          }

          ctx.restore();

          if (cursorPx + lbPx < fallbackMinInkPx) fallbackMinInkPx = cursorPx + lbPx;
          if (cursorPx + lbPx + drawW > fallbackMaxInkPx) {
            fallbackMaxInkPx = cursorPx + lbPx + drawW;
          }

          const isLastInWord = tIdx === word.tokens.length - 1;
          const intraWordKernPx = isLastInWord ? 0 : style.letterSpacing * targetXHeightPx * 0.58;
          const naturalAdvPx = drawW + lbPx + rbPx;
          cursorPx += Math.max(targetXHeightPx * 0.2, naturalAdvPx + intraWordKernPx);
        } else if (hasHandwrittenSymbolStroke(token.text)) {
          previousEnd = null;
          actualTokenBranches.push('procedural-symbol');
          // Procedural handwritten pen-stroke symbol (Greek, math, physics, arrows, №, §, °, etc.)
          const advPx = drawHandwrittenSymbolStroke(
            ctx,
            token.text,
            cursorPx,
            charYShift,
            targetXHeightPx * charScaleJitter,
            {
              inkHex: style.inkColorHex,
              alpha: charAlpha,
              strokeWeight: style.strokeWeight * (options.isTableHeader ? 1.15 : 1.0),
              widthScale: line.dynamics.effectiveWidthScale,
              slantShear,
              rng,
            }
          );
          if (cursorPx + advPx > fallbackMaxInkPx) fallbackMaxInkPx = cursorPx + advPx;
          cursorPx += advPx + style.letterSpacing * targetXHeightPx * 0.25;
        } else {
          previousEnd = null;
          actualTokenBranches.push('font');
          // Live procedural cursive fallback with organic per-character variation & ink grain
          const fontPx = targetXHeightPx * 1.62 * charScaleJitter;
          const weight =
            line.blockKind === 'heading1' ||
            options.isTableHeader ||
            style.strokeWeight > 1.18
              ? 600
              : 400;
          ctx.save();
          ctx.font = `${weight} ${fontPx.toFixed(1)}px ${baseFontFamily}`;
          const measuredW =
            ctx.measureText(token.text).width * line.dynamics.effectiveWidthScale;

          ctx.translate(cursorPx, charYShift);
          const charRot = ((rng() - 0.5) * 2.0 * Math.PI) / 180;
          ctx.rotate(charRot);
          ctx.transform(line.dynamics.effectiveWidthScale, 0, slantShear * 0.38, 1, 0, 0);

          // Main ink fill
          ctx.fillStyle = rgbaString(style.inkColorHex, charAlpha);
          ctx.fillText(token.text, 0, 0);

          // Ballpoint micro-double-stroke for genuine pen-pressure depth
          if (style.strokeWeight >= 0.85 || options.isTableHeader) {
            ctx.strokeStyle = rgbaString(
              style.inkColorHex,
              charAlpha * (options.isTableHeader ? 0.48 : 0.32)
            );
            ctx.lineWidth = Math.max(0.24, 0.1 * style.strokeWeight * pxPerMm);
            ctx.strokeText(token.text, 0.04 * pxPerMm, 0.03 * pxPerMm);
          }

          // Subtle cursive connector tick between consecutive Russian lowercase letters
          if (
            style.cursiveJoin > 0.35 &&
            tIdx < word.tokens.length - 1 &&
            /[а-яё]/.test(token.text) &&
            /[а-яё]/.test(word.tokens[tIdx + 1].text) &&
            rng() < style.cursiveJoin * 0.65
          ) {
            ctx.strokeStyle = rgbaString(style.inkColorHex, charAlpha * 0.5);
            ctx.lineWidth = Math.max(0.32, 0.13 * pxPerMm);
            ctx.beginPath();
            ctx.moveTo(measuredW * 0.84, -targetXHeightPx * 0.16);
            ctx.quadraticCurveTo(
              measuredW * 0.96,
              -targetXHeightPx * 0.04,
              measuredW * 1.06,
              -targetXHeightPx * 0.28
            );
            ctx.stroke();
          }

          ctx.restore();
          if (cursorPx + measuredW > fallbackMaxInkPx) fallbackMaxInkPx = cursorPx + measuredW;
          cursorPx += measuredW + style.letterSpacing * targetXHeightPx * 0.4;
        }
      }
      renderedInkLeftMm = (wordXPx + fallbackMinInkPx) / pxPerMm;
      renderedInkRightMm = (wordXPx + Math.max(cursorPx, fallbackMaxInkPx)) / pxPerMm;
    }

    const actualEndPx = wordXPx + Math.max(cursorPx, 0.25 * pxPerMm);
    const strikeLeftMm = word.style === 'strike' ? wordXPx / pxPerMm - 0.55 : Infinity;
    const strikeRightMm = word.style === 'strike' ? actualEndPx / pxPerMm + 0.65 : -Infinity;
    const reportedLeftMm = Math.min(renderedInkLeftMm ?? wordXPx / pxPerMm, strikeLeftMm);
    const reportedRightMm = Math.max(renderedInkRightMm ?? actualEndPx / pxPerMm, strikeRightMm);
    const renderedInkWorldTopMm =
      typeof renderedInkTopMm === 'number' ? wordBaselinePx / pxPerMm + renderedInkTopMm : undefined;
    const renderedInkWorldBottomMm =
      typeof renderedInkBottomMm === 'number'
        ? wordBaselinePx / pxPerMm + renderedInkBottomMm
        : undefined;
    const cursorGapFromPrevMm =
      prevWordEndPx >= 0 ? (wordXPx - prevWordEndPx) / pxPerMm : undefined;
    const inkGapFromPrevMm =
      prevWordInkEndPx >= 0 ? reportedLeftMm - prevWordInkEndPx / pxPerMm : undefined;
    const confirmedBoundaryOverflowMm = Math.max(
      0,
      reportedRightMm - effectiveHardRightMm,
      effectiveHardLeftMm - reportedLeftMm
    );
    const boundaryViolationReason: NonNullable<WordRenderExecutionEvent['boundaryViolationReason']> =
      confirmedBoundaryOverflowMm > 1e-4
        ? pushedByFallbackOverflow || (prevWordWasFallback && wordXPx > plannedXPx + 1e-4)
          ? 'fallback-width-exceeded-budget'
          : 'hard-bound-exceeded'
        : 'none';

    if (options.onWordRendered) {
      options.onWordRendered({
        wordText: word.text,
        decision: wordDecision,
        invokedInk,
        actualTokenBranches,
        appliedShiftsXHeight,
        appliedGlyphIds: word.tokens.map((t) => t.glyph?.id ?? null),
        wordOriginXMm: wordXPx / pxPerMm,
        cursorEndXMm: actualEndPx / pxPerMm,
        renderedInkLeftMm: reportedLeftMm,
        renderedInkRightMm: reportedRightMm,
        renderedInkTopMm,
        renderedInkBottomMm,
        renderedInkWorldTopMm,
        renderedInkWorldBottomMm,
        appliedBelowU,
        appliedLineStepMm: effectiveLineStepMm,
        cursorGapFromPrevMm,
        inkGapFromPrevMm,
        confirmedBoundaryOverflowMm: Number(confirmedBoundaryOverflowMm.toFixed(4)),
        boundaryViolationReason,
        hardLeftMm: effectiveHardLeftMm,
        hardRightMm: effectiveHardRightMm,
        maxRightMm:
          typeof options.maxRightPx === 'number'
            ? options.maxRightPx / pxPerMm
            : line.maxRightMm,
        boundaryGuarantee: useMotion ? 'trajectory-exact' : 'fallback-estimated',
      });
    }

    ctx.restore();

    prevWordEndPx = actualEndPx;
    prevWordInkEndPx = Math.max(actualEndPx, reportedRightMm * pxPerMm);
    prevWordWasFallback = !useMotion;
    headingEndPx = Math.max(headingEndPx, actualEndPx);

    // Hand-drawn underline for __underlined__ words
    if (word.style === 'underline') {
      drawHandLine(
        ctx,
        wordXPx,
        wordBaselinePx + 0.95 * pxPerMm,
        actualEndPx,
        wordBaselinePx + 1.05 * pxPerMm,
        Math.max(0.7, 0.24 * pxPerMm),
        rgbaString(style.inkColorHex, word.dynamics.inkOpacity * 0.85),
        rng,
        0.35 * pxPerMm
      );
    }

    // Natural human cross-out for ~~strikethrough~~ or synthetic slip-of-pen
    if (word.style === 'strike') {
      const midY = wordBaselinePx - targetXHeightPx * 0.48;
      drawHandLine(
        ctx,
        wordXPx - 0.4 * pxPerMm,
        midY + 0.3 * pxPerMm,
        actualEndPx + 0.5 * pxPerMm,
        midY - 0.35 * pxPerMm,
        Math.max(0.85, 0.28 * pxPerMm),
        rgbaString(style.inkColorHex, word.dynamics.inkOpacity * 0.92),
        rng,
        0.42 * pxPerMm
      );
      if (word.isSyntheticStrike) {
        drawHandLine(
          ctx,
          wordXPx,
          midY - 0.3 * pxPerMm,
          actualEndPx,
          midY + 0.25 * pxPerMm,
          Math.max(0.65, 0.2 * pxPerMm),
          rgbaString(style.inkColorHex, word.dynamics.inkOpacity * 0.78),
          rng,
          0.38 * pxPerMm
        );
      }
    }
  }

  // Subtle hand-drawn underline under H1 headings
  if (
    !options.inTableCell &&
    line.blockKind === 'heading1' &&
    headingStartPx !== null &&
    headingEndPx > headingStartPx
  ) {
    drawHandLine(
      ctx,
      headingStartPx - 0.5 * pxPerMm,
      lineBaselineYPx + 1.35 * pxPerMm,
      headingEndPx + 1.0 * pxPerMm,
      lineBaselineYPx + 1.45 * pxPerMm,
      Math.max(0.85, 0.28 * pxPerMm),
      rgbaString(style.inkColorHex, style.inkDensity * 0.85),
      rng,
      0.4 * pxPerMm
    );
  }
}

/** Draws a full hand-ruled notebook table (slightly imperfect ballpoint pen lines + overshoot + handwritten cells) */
function renderHandwrittenTable(
  ctx: CanvasRenderingContext2D,
  table: ComposedTable,
  page: ComposedPage,
  bank: HandwritingBank,
  pxPerMm: number,
  baseFontFamily: string,
  rng: () => number,
  defaultCellLineStepMm: number,
  enableCodexEngine = true,
  onWordRendered?: (event: WordRenderExecutionEvent) => void
): void {
  const style = bank.style;
  const tableCellLineStepMm = table.cellLineStepMm ?? defaultCellLineStepMm;
  const leftPx = table.leftXMm * pxPerMm;
  const rightPx = (table.leftXMm + table.widthMm) * pxPerMm;
  const topPx = table.topYMm * pxPerMm;
  const bottomPx = (table.topYMm + table.heightMm) * pxPerMm;
  const borderWidthPx = Math.max(0.95, 0.28 * style.strokeWeight * pxPerMm);
  const borderColor = rgbaString(style.inkColorHex, style.inkDensity * 0.84);
  const headerBorderColor = rgbaString(style.inkColorHex, Math.min(1, style.inkDensity * 0.96));
  const overshoot = () => (0.25 + rng() * 0.55) * pxPerMm;

  // 1. Horizontal borders (top, each row boundary, bottom)
  drawHandLine(
    ctx,
    leftPx - overshoot(),
    topPx,
    rightPx + overshoot(),
    topPx + (rng() - 0.5) * 0.35 * pxPerMm,
    borderWidthPx * 1.08,
    headerBorderColor,
    rng,
    0.32 * pxPerMm
  );

  for (const row of table.rows) {
    const rowBottomPx = (row.topYMm + row.heightMm) * pxPerMm;
    drawHandLine(
      ctx,
      leftPx - overshoot() * 0.6,
      rowBottomPx,
      rightPx + overshoot() * 0.6,
      rowBottomPx + (rng() - 0.5) * 0.35 * pxPerMm,
      row.isHeader ? borderWidthPx * 1.25 : borderWidthPx * 0.9,
      row.isHeader ? headerBorderColor : borderColor,
      rng,
      0.3 * pxPerMm
    );

    // Subtle second pen stroke under table header (classic student double-line)
    if (row.isHeader) {
      drawHandLine(
        ctx,
        leftPx + 0.2 * pxPerMm,
        rowBottomPx + 0.55 * pxPerMm,
        rightPx - 0.2 * pxPerMm,
        rowBottomPx + 0.55 * pxPerMm + (rng() - 0.5) * 0.25 * pxPerMm,
        borderWidthPx * 0.72,
        borderColor,
        rng,
        0.24 * pxPerMm
      );
    }
  }

  // 2. Vertical column borders (outer left, internal dividers, outer right)
  let colXMm = table.leftXMm;
  for (let c = 0; c <= table.colWidthsMm.length; c++) {
    const xPx = colXMm * pxPerMm;
    const isOuter = c === 0 || c === table.colWidthsMm.length;
    drawHandLine(
      ctx,
      xPx,
      topPx - overshoot() * 0.7,
      xPx + (rng() - 0.5) * 0.4 * pxPerMm,
      bottomPx + overshoot() * 0.7,
      isOuter ? borderWidthPx * 1.05 : borderWidthPx * 0.88,
      isOuter ? headerBorderColor : borderColor,
      rng,
      0.34 * pxPerMm
    );
    if (c < table.colWidthsMm.length) {
      colXMm += table.colWidthsMm[c];
    }
  }

  // 3. Render handwritten text inside every cell
  for (const row of table.rows) {
    for (const cell of row.cells) {
      ctx.save();
      // Soft clip strictly inside column box + small margin so long unbreakable formulas never spill across dividers
      ctx.beginPath();
      ctx.rect(
        cell.xMm * pxPerMm + 0.4 * pxPerMm,
        row.topYMm * pxPerMm - 0.4 * pxPerMm,
        cell.widthMm * pxPerMm - 0.8 * pxPerMm,
        row.heightMm * pxPerMm + 0.8 * pxPerMm
      );
      ctx.clip();

      for (const cellLine of cell.lines) {
        const lineMaxRightPx = (cellLine.maxRightMm ?? cell.xMm + cell.widthMm - 1.0) * pxPerMm;
        renderComposedLine(ctx, cellLine, page, bank, pxPerMm, baseFontFamily, rng, {
          inTableCell: true,
          isTableHeader: row.isHeader,
          hardLeftMm: cellLine.hardLeftMm ?? cell.xMm + Math.min(1.0, cell.widthMm * 0.15),
          hardRightMm:
            cellLine.hardRightMm ?? cell.xMm + cell.widthMm - Math.min(1.0, cell.widthMm * 0.15),
          maxRightPx: lineMaxRightPx,
          lineStep: cellLine.lineStepMm ?? tableCellLineStepMm,
          enableCodexEngine,
          onWordRendered,
        });
      }
      ctx.restore();
    }
  }
}

export async function renderComposedPageToCanvas(
  canvas: HTMLCanvasElement,
  page: ComposedPage,
  bank: HandwritingBank,
  paper: PaperCalibration,
  options: RenderSheetOptions
): Promise<void> {
  const { pxPerMm, forPrint, seed = 2026, enableCodexEngine = true, onWordRendered } = options;
  const outGeo = getOutputSheetGeometry(paper);
  const widthPx = Math.round(outGeo.sheetWidthMm * pxPerMm);
  const heightPx = Math.round(outGeo.sheetHeightMm * pxPerMm);

  if (canvas.width !== widthPx || canvas.height !== heightPx) {
    canvas.width = widthPx;
    canvas.height = heightPx;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((r) => setTimeout(r, 350)),
    ]);
  }

  const style = bank.style;
  await preloadBankSprites(bank, style.inkColorHex);

  // Fill carrier sheet background (pure white for print; clean A4 studio white on screen)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, widthPx, heightPx);

  ctx.save();
  if (outGeo.hasBleedCarrier) {
    ctx.translate(outGeo.trimXMm * pxPerMm, outGeo.trimYMm * pxPerMm);
  }

  // 1. Paper surface (+3mm bleed extends grid & red margin cleanly outside A5 trim edges when on A4 carrier!)
  drawNotebookPaper(ctx, page.pageNumber, paper, {
    forPrint,
    pxPerMm,
    bleedMm: outGeo.bleedMm,
  });

  // 2. Apply printer physical alignment calibration shift (mm)
  ctx.save();
  ctx.translate(page.offsetXMm * pxPerMm, page.offsetYMm * pxPerMm);

  const rng = createSeededRandom(seed + page.pageNumber * 7919);
  const baseFontFamily = `'${style.fallbackFontFamily}', 'Caveat', 'Marck Script', cursive`;

  const pageLineStepMm = Math.max(4.0, paper.lineStepMm * style.lineHeightMultiplier);
  const defaultCellLineStepMm = Math.max(4.4, pageLineStepMm * 0.92);

  // 3. Render handwritten text lines
  for (const line of page.lines) {
    const lineMaxRightMm = line.maxRightMm ?? page.widthMm - page.rightMarginMm;
    renderComposedLine(ctx, line, page, bank, pxPerMm, baseFontFamily, rng, {
      hardLeftMm: line.hardLeftMm ?? page.leftMarginMm,
      hardRightMm: line.hardRightMm ?? page.widthMm - page.rightMarginMm,
      maxRightPx: lineMaxRightMm * pxPerMm,
      lineStep: line.lineStepMm ?? pageLineStepMm,
      enableCodexEngine,
      onWordRendered,
    });
  }

  // 4. Render handwritten tables (borders + cell contents)
  for (const table of page.tables ?? []) {
    renderHandwrittenTable(
      ctx,
      table,
      page,
      bank,
      pxPerMm,
      baseFontFamily,
      rng,
      defaultCellLineStepMm,
      enableCodexEngine,
      onWordRendered
    );
  }

  ctx.restore();
  ctx.restore();

  // 5. Outer hairline crop marks & trim guide when printing A5 on an A4 carrier sheet
  if (outGeo.hasBleedCarrier) {
    drawA5CropMarksOnA4Carrier(ctx, outGeo, page.pageNumber, paper, pxPerMm, forPrint);
  }
}
