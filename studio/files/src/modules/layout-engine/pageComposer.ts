import type { HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { buildGlyphIndex, matchWordToGlyphs } from '../handwriting-bank/ligatureMatcher';
import {
  getHandwrittenSymbolAdvanceRatio,
  hasHandwrittenSymbolStroke,
} from '../ink-renderer/symbolStrokeRenderer';
import { getPunchHoleSpec, type PaperCalibration } from './paperPresets';
import {
  parseConspectText,
  type BlockKind,
  type InlineSpanStyle,
  type TableRowData,
  type TextSpan,
} from './textParser';
import { splitRussianWordForWidth } from './ruHyphenator';
import {
  computeLineDynamics,
  computeWordDynamics,
  createSeededRandom,
  type LineHandDynamics,
  type WordHandDynamics,
} from './handPhysics';

import { supported } from '../ink-renderer/penMotion.js';
import type { RoutePlanOverrides } from '../ink-renderer/trajectoryRoute';
import type { WordQualityDiagnostics } from '../ink-renderer/wordQualityCheck';
import {
  computeNaturalBelowU,
  optimizeWordTrajectorySpacing,
  type TrajectoryTokenPlacement,
} from '../ink-renderer/trajectorySpacing';
import {
  buildWordWorldGeometryMm,
  resolveInterlineLoopsForLines,
  STRIKE_LEFT_OVERHANG_MM,
  STRIKE_RIGHT_OVERHANG_MM,
} from '../ink-renderer/interlineLoops';

export type WordBoundaryGuarantee = 'trajectory-exact' | 'fallback-estimated';

export type LayoutDiagnosticCode =
  | 'indivisible-char-overflow'
  | 'interline-loop-conflict'
  | 'output-bounds-overflow';

export interface LayoutDiagnostic {
  code: LayoutDiagnosticCode;
  pageNumber: number;
  side: 'front' | 'back';
  scope: 'line' | 'table-cell';
  lineIndex: number;
  wordText: string;
  requiredWidthMm?: number;
  availableWidthMm?: number;
  overflowMm: number;
  naturalDropMm?: number;
  reason?: string;
  message: string;
}

export interface IndependentPhysicalBoundsMm {
  hardLeftMm: number;
  hardRightMm: number;
  containerBottomMm: number;
}

export const TABLE_CELL_HARD_PAD_X_MM = 1.0;

export interface PlacedWord {
  text: string;
  style: InlineSpanStyle;
  xMm: number;
  widthMm: number;
  /** Physical leftmost ink offset from xMm in mm (may be negative for leftward overhang / strike) */
  inkLeftExtentMm?: number;
  /** Physical rightmost ink offset from xMm in mm (distinct from cursor advance widthMm) */
  inkRightExtentMm?: number;
  /** Distinguishes exact trajectory outer-ink guarantees from estimated PNG/font fallback widths */
  boundaryGuarantee?: WordBoundaryGuarantee;
  tokens: MatchedToken[];
  dynamics: WordHandDynamics;
  isSyntheticStrike?: boolean;
  /** True when directly attached to previous word without whitespace (e.g. H + _2 + O) */
  attachedToPrev?: boolean;
  /** Finalized per-token extra trajectory spacing in xHeight units (index 0 is always 0; saved even when all zeros) */
  trajectoryPairShifts?: number[];
  /** Finalized per-token deterministic placement jitter shared verbatim with sheetRenderer */
  trajectoryTokenPlans?: TrajectoryTokenPlacement[];
  /** Finalized penMotion belowU (in unit coordinates, 40 = 1 xHeight) shared verbatim with sheetRenderer */
  trajectoryBelowU?: number;
  /** True when a lower-loop interline or bottom-edge conflict remains after searching compatible forms */
  trajectoryInterlineConflict?: boolean;
  /** Diagnostic flag when a loop/stroke collision could not be resolved within available width / locked forms */
  trajectoryUnresolvedConflict?: boolean;
  /** Number of contextual glyph form swaps applied by step 3C (strictly numeric) */
  trajectoryContextSwaps?: number;
  /** Number of expensive penMotion.plan() candidate evaluations spent in step 3C (strictly numeric) */
  trajectoryContextPlanEvals?: number;
  /** Number of NEW Step 3C plan() evaluations executed on this compose call (0 on cache hit) */
  trajectoryFreshContextPlanEvals?: number;
  /** True when word spacing was served from cache */
  trajectoryCacheHit?: boolean;
  /** Optional bounded route overrides from post-word quality repair (№15) */
  trajectoryRouteOverrides?: RoutePlanOverrides;
  /** Strictly numeric/typed post-word quality inspection diagnostics (№15) */
  wordQualityDiagnostics?: WordQualityDiagnostics;
}

export interface ComposedLine {
  lineIndex: number;
  blockKind: BlockKind;
  baselineYMm: number;
  /** Unified vertical line step (mm) shared identically across planning, interline check, and rendering */
  lineStepMm?: number;
  leftXMm: number;
  /** Hard physical left boundary in mm computed independently from page/cell geometry */
  hardLeftMm?: number;
  /** Hard physical right boundary in mm computed independently from page/cell geometry */
  hardRightMm?: number;
  /** Effective organic right layout boundary in mm (always <= hardRightMm) */
  maxRightMm?: number;
  marker?: string;
  marginNote?: string;
  words: PlacedWord[];
  dynamics: LineHandDynamics;
}

export interface ComposedTableCell {
  colIndex: number;
  xMm: number;
  widthMm: number;
  lines: ComposedLine[];
}

export interface ComposedTableRow {
  rowIndex: number;
  isHeader: boolean;
  topYMm: number;
  heightMm: number;
  cells: ComposedTableCell[];
}

export interface ComposedTable {
  leftXMm: number;
  topYMm: number;
  widthMm: number;
  heightMm: number;
  /** Unified cell line step (mm) shared identically with sheetRenderer and interlineLoops */
  cellLineStepMm?: number;
  colWidthsMm: number[];
  rows: ComposedTableRow[];
}

export interface ComposedPage {
  pageNumber: number; // 1-indexed
  side: 'front' | 'back';
  widthMm: number;
  heightMm: number;
  leftMarginMm: number;
  rightMarginMm: number;
  redMarginXMm: number | null;
  ringHolesOnLeft: boolean;
  offsetXMm: number;
  offsetYMm: number;
  lines: ComposedLine[];
  tables: ComposedTable[];
}

export type ComposedDocument = ReturnType<typeof composeHandwrittenDocument>;

export interface ComposeResult {
  pages: ComposedPage[];
  diagnostics: LayoutDiagnostic[];
  stats: {
    totalWords: number;
    ligaturesUsed: number;
    wholeWordsUsed: number;
    userGlyphTokens: number;
    fallbackTokens: number;
    reconstructed: Set<string>;
    outsideBank: Set<string>;
    hyphenatedWords: number;
    tablesCount: number;
  };
}

/** Width estimation in mm calibrated closely to Caveat/Marck Script, pen-stroke symbols, and extracted sprite ratios */
export function estimateTokenWidthMm(
  token: MatchedToken,
  xHeightMm: number,
  widthScale: number,
  letterSpacing: number
): number {
  if (token.glyph && token.glyph.refXHeightPx > 0 && token.glyph.width > 0) {
    const rawRatio = token.glyph.width / token.glyph.refXHeightPx;
    const bearingDelta = (token.glyph.leftBearing ?? 0) + (token.glyph.rightBearing ?? 0);
    const advRatio = Math.max(0.24, rawRatio + bearingDelta);
    return Math.max(0.65, advRatio * xHeightMm * widthScale * (1 + letterSpacing * 0.4));
  }

  let sum = 0;
  for (const ch of token.text) {
    if (hasHandwrittenSymbolStroke(ch)) {
      sum += getHandwrittenSymbolAdvanceRatio(ch);
    } else if ('iIl1!|.,:;\'"`'.includes(ch)) {
      sum += 0.42;
    } else if ('жмшщюЖМШЩЮWM'.includes(ch)) {
      sum += 1.08;
    } else if ('гзкнпртфцчъыьэяабвдеёиосух'.includes(ch)) {
      sum += 0.76;
    } else if (/[А-ЯЁA-Z]/.test(ch)) {
      sum += 0.94;
    } else if (/[0-9]/.test(ch)) {
      sum += 0.72;
    } else {
      sum += 0.72;
    }
  }
  const spacingExtra = Math.max(0, token.text.length - 1) * letterSpacing * xHeightMm * 0.45;
  return Math.max(0.8, (sum * xHeightMm + spacingExtra) * widthScale);
}

function getWordSizeFactor(
  spanStyle: InlineSpanStyle,
  blockKind: BlockKind,
  inTableCell = false
): number {
  return !inTableCell && blockKind === 'heading1'
    ? 1.18
    : !inTableCell && blockKind === 'heading2'
      ? 1.08
      : spanStyle === 'sup' || spanStyle === 'sub'
        ? 0.68
        : 1.0;
}

function sampleTrajectoryTokenPlans(
  count: number,
  wordInkOpacity: number,
  rng: () => number
): TrajectoryTokenPlacement[] {
  const out: TrajectoryTokenPlacement[] = [];
  for (let i = 0; i < count; i++) {
    const alpha = Math.max(0.52, Math.min(1, wordInkOpacity * (0.93 + rng() * 0.12)));
    const scaleJitter = 0.985 + rng() * 0.03;
    const yShiftMm = (rng() - 0.5) * 0.08;
    const extraTiltRad = ((rng() - 0.5) * 0.9 * Math.PI) / 180;
    out.push({ scaleJitter, yShiftMm, extraTiltRad, alpha });
  }
  return out;
}

function hashTextForSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const PNG_MAX_SPRITE_SCALE_JITTER = 1.015;
const MIN_INK_TO_INK_GAP_MM = 0.35;
const CELL_TOP_INK_PAD_MM = 0.95;
const CELL_BOTTOM_INK_PAD_MM = 0.85;

export type FallbackTextWidthMeasurer = (params: {
  text: string;
  xHeightMm: number;
  widthScale: number;
  fontFamily: string;
  isBold: boolean;
}) => number | null;

let cachedBrowserMeasureCanvas: HTMLCanvasElement | null = null;

/**
 * Returns a browser 2D-canvas text width measurer matching sheetRenderer.ts fallback font metrics
 * so font-fallback words wrap accurately BEFORE render. Returns undefined in non-DOM environments.
 */
export function createBrowserFallbackTextMeasurer(): FallbackTextWidthMeasurer | undefined {
  if (typeof document === 'undefined') return undefined;
  return ({ text, xHeightMm, widthScale, fontFamily, isBold }) => {
    if (!cachedBrowserMeasureCanvas) {
      cachedBrowserMeasureCanvas = document.createElement('canvas');
    }
    const ctx = cachedBrowserMeasureCanvas.getContext('2d');
    if (!ctx) return null;
    const pxPerMm = 10;
    const fontPx = xHeightMm * pxPerMm * 1.62 * 1.03;
    const weight = isBold ? 600 : 400;
    ctx.font = `${weight} ${fontPx.toFixed(1)}px '${fontFamily}', 'Caveat', 'Marck Script', cursive`;
    const measuredPx = ctx.measureText(text).width * widthScale;
    if (!Number.isFinite(measuredPx) || measuredPx <= 0) return null;
    return measuredPx / pxPerMm + 0.08;
  };
}

function estimateWordBoundsMm(
  tokens: MatchedToken[],
  xHeightMm: number,
  widthScale: number,
  letterSpacing: number,
  spanStyle: InlineSpanStyle,
  blockKind: BlockKind,
  inTableCell = false,
  wordScale = 1.0,
  options?: {
    fallbackFontFamily?: string;
    isBoldFallback?: boolean;
    measureFallbackTextWidthMm?: FallbackTextWidthMeasurer;
  }
): { advanceMm: number; inkLeftExtentMm: number; inkRightExtentMm: number } {
  const sizeFactor = getWordSizeFactor(spanStyle, blockKind, inTableCell);
  const effXHeightMm = xHeightMm * sizeFactor * wordScale;
  const strikeLeftExtra = spanStyle === 'strike' ? STRIKE_LEFT_OVERHANG_MM : 0;
  const strikeRightExtra = spanStyle === 'strike' ? STRIKE_RIGHT_OVERHANG_MM : 0;

  let cursor = 0;
  let minInkX = 0;
  let maxInkX = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.glyph && token.glyph.refXHeightPx > 0 && token.glyph.width > 0) {
      // Match sheetRenderer.ts PNG sprite advance AND visual ink bounds (including negative bearings!)
      const scaledXHeight = effXHeightMm * PNG_MAX_SPRITE_SCALE_JITTER;
      const drawWMm = (token.glyph.width / token.glyph.refXHeightPx) * scaledXHeight * widthScale;
      const lbMm = (token.glyph.leftBearing ?? 0) * scaledXHeight * widthScale;
      const rbMm = (token.glyph.rightBearing ?? 0) * scaledXHeight * widthScale;
      const drawStart = cursor + lbMm;
      const drawEnd = drawStart + drawWMm;
      if (drawStart < minInkX) minInkX = drawStart;
      if (drawEnd > maxInkX) maxInkX = drawEnd;
      const isLast = i === tokens.length - 1;
      const intraKernMm = isLast ? 0 : letterSpacing * effXHeightMm * 0.58;
      cursor += Math.max(effXHeightMm * 0.2, drawWMm + lbMm + rbMm + intraKernMm);
    } else {
      const heuristicW = estimateTokenWidthMm(token, effXHeightMm * 1.03, widthScale, letterSpacing);
      let tokenW = heuristicW;
      if (
        !hasHandwrittenSymbolStroke(token.text) &&
        options?.measureFallbackTextWidthMm
      ) {
        const measured = options.measureFallbackTextWidthMm({
          text: token.text,
          xHeightMm: effXHeightMm,
          widthScale,
          fontFamily: options.fallbackFontFamily ?? 'Caveat',
          isBold: Boolean(options.isBoldFallback),
        });
        if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
          tokenW = Math.max(heuristicW, measured);
        }
      }
      if (cursor < minInkX) minInkX = cursor;
      if (cursor + tokenW > maxInkX) maxInkX = cursor + tokenW;
      cursor += tokenW;
      if (i < tokens.length - 1) {
        cursor += letterSpacing * effXHeightMm * 0.42;
      }
    }
  }

  return {
    advanceMm: cursor,
    inkLeftExtentMm: Math.min(minInkX, -strikeLeftExtra),
    inkRightExtentMm: Math.max(maxInkX, cursor + strikeRightExtra),
  };
}

interface MeasuredWordPlan {
  /** Cursor advance width in mm (used to advance cursorX for the next word) */
  widthMm: number;
  /** Physical leftmost ink edge from word origin in mm */
  inkLeftExtentMm: number;
  /** Physical rightmost ink edge from word origin in mm (used for right-margin fit checks) */
  inkRightExtentMm: number;
  /** True when physical ink left edge satisfies minLeftOffsetMm */
  fitsLeftBound: boolean;
  /** True when the physical ink right edge fits within maxWidthBudgetMm */
  fitsRightBound: boolean;
  /** Exact trajectory vs estimated fallback guarantee */
  boundaryGuarantee: WordBoundaryGuarantee;
  tokens: MatchedToken[];
  trajectoryPairShifts?: number[];
  trajectoryTokenPlans?: TrajectoryTokenPlacement[];
  trajectoryBelowU?: number;
  trajectoryUnresolvedConflict?: boolean;
  trajectoryContextSwaps?: number;
  trajectoryContextPlanEvals?: number;
  trajectoryFreshContextPlanEvals?: number;
  trajectoryCacheHit?: boolean;
  trajectoryRouteOverrides?: RoutePlanOverrides;
  wordQualityDiagnostics?: WordQualityDiagnostics;
}

function measureWordWithTrajectorySpacing(params: {
  tokens: MatchedToken[];
  bank: HandwritingBank;
  enableCodexEngine: boolean;
  xHeightMm: number;
  widthScale: number;
  letterSpacing: number;
  lineStepMm: number;
  spanStyle: InlineSpanStyle;
  blockKind: BlockKind;
  inTableCell?: boolean;
  isTableHeader?: boolean;
  wordScale?: number;
  exactTiltDeg?: number;
  tokenPlans?: TrajectoryTokenPlacement[];
  minLeftOffsetMm?: number;
  maxWidthBudgetMm?: number;
  belowU?: number;
  maxTiltDeg?: number;
  lockedChars?: ReadonlySet<string>;
  measureFallbackTextWidthMm?: FallbackTextWidthMeasurer;
}): MeasuredWordPlan {
  const {
    tokens,
    bank,
    enableCodexEngine,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    spanStyle,
    blockKind,
    inTableCell = false,
    isTableHeader = false,
    wordScale = 1.0,
    exactTiltDeg,
    tokenPlans,
    minLeftOffsetMm,
    maxWidthBudgetMm,
    belowU,
    maxTiltDeg,
    lockedChars,
    measureFallbackTextWidthMm,
  } = params;

  const strikeLeftExtra = spanStyle === 'strike' ? STRIKE_LEFT_OVERHANG_MM : 0;
  const strikeRightExtra = spanStyle === 'strike' ? STRIKE_RIGHT_OVERHANG_MM : 0;
  const isBoldFallback =
    blockKind === 'heading1' || isTableHeader || bank.style.strokeWeight > 1.18;

  const fallbackBounds = estimateWordBoundsMm(
    tokens,
    xHeightMm,
    widthScale,
    letterSpacing,
    spanStyle,
    blockKind,
    inTableCell,
    wordScale,
    {
      fallbackFontFamily: bank.style.fallbackFontFamily,
      isBoldFallback,
      measureFallbackTextWidthMm,
    }
  );
  const baseWidthMm = fallbackBounds.advanceMm;
  const fallbackLeftMm = fallbackBounds.inkLeftExtentMm;
  const fallbackRightMm = fallbackBounds.inkRightExtentMm;
  const fallbackFitsLeft =
    typeof minLeftOffsetMm !== 'number' ||
    !Number.isFinite(minLeftOffsetMm) ||
    fallbackLeftMm >= minLeftOffsetMm - 1e-6;
  const fallbackFitsRight =
    typeof maxWidthBudgetMm !== 'number' ||
    !Number.isFinite(maxWidthBudgetMm) ||
    fallbackRightMm <= maxWidthBudgetMm + 1e-6;

  if (!enableCodexEngine || bank.useTrajectories === false || tokens.length === 0) {
    return {
      widthMm: baseWidthMm,
      inkLeftExtentMm: fallbackLeftMm,
      inkRightExtentMm: fallbackRightMm,
      fitsLeftBound: fallbackFitsLeft,
      fitsRightBound: fallbackFitsRight,
      boundaryGuarantee: 'fallback-estimated',
      tokens,
    };
  }

  const allTrajectoriesSupported = tokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
  if (!allTrajectoriesSupported) {
    return {
      widthMm: baseWidthMm,
      inkLeftExtentMm: fallbackLeftMm,
      inkRightExtentMm: fallbackRightMm,
      fitsLeftBound: fallbackFitsLeft,
      fitsRightBound: fallbackFitsRight,
      boundaryGuarantee: 'fallback-estimated',
      tokens,
    };
  }

  const baseXHeightMm = xHeightMm * getWordSizeFactor(spanStyle, blockKind, inTableCell);
  const naturalBelowU =
    typeof belowU === 'number' && Number.isFinite(belowU) && belowU > 0
      ? belowU
      : computeNaturalBelowU(
          tokens.map((t) => t.glyph!),
          tokenPlans
        );

  const effectiveMinLeft =
    typeof minLeftOffsetMm === 'number' && Number.isFinite(minLeftOffsetMm)
      ? minLeftOffsetMm + strikeLeftExtra
      : undefined;
  const effectiveMaxRight =
    typeof maxWidthBudgetMm === 'number' && Number.isFinite(maxWidthBudgetMm)
      ? Math.max(0, maxWidthBudgetMm - strikeRightExtra)
      : undefined;

  const spacing = optimizeWordTrajectorySpacing({
    tokens,
    bank,
    enableCodexEngine,
    xHeightMm: baseXHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    wordScale,
    tokenPlans,
    belowU: naturalBelowU,
    minLeftOffsetMm: effectiveMinLeft,
    maxRightExtentMm: effectiveMaxRight,
    exactTiltDeg,
    maxTiltDeg,
    lockedChars,
  });

  const resolvedTokens =
    spacing.replacedTokenIndices.length > 0
      ? tokens.map((t, idx) =>
          spacing.resolvedGlyphs[idx] ? { ...t, glyph: spacing.resolvedGlyphs[idx] } : t
        )
      : tokens;

  const finalBelowU =
    spacing.replacedTokenIndices.length > 0
      ? computeNaturalBelowU(spacing.resolvedGlyphs, tokenPlans)
      : spacing.appliedBelowU;

  const inkLeftExtentMm = Math.min(spacing.renderedLeftExtentMm, -strikeLeftExtra);
  const inkRightExtentMm = Math.max(
    spacing.renderedRightExtentMm,
    spacing.cursorAdvanceMm + strikeRightExtra
  );
  const fitsLeftBound =
    spacing.fitsLeftBound &&
    (typeof minLeftOffsetMm !== 'number' ||
      !Number.isFinite(minLeftOffsetMm) ||
      inkLeftExtentMm >= minLeftOffsetMm - 1e-6);
  const fitsRightBound =
    spacing.fitsRightBound &&
    (typeof maxWidthBudgetMm !== 'number' ||
      !Number.isFinite(maxWidthBudgetMm) ||
      inkRightExtentMm <= maxWidthBudgetMm + 1e-6);

  return {
    widthMm: spacing.cursorAdvanceMm,
    inkLeftExtentMm,
    inkRightExtentMm,
    fitsLeftBound,
    fitsRightBound,
    boundaryGuarantee: 'trajectory-exact',
    tokens: resolvedTokens,
    trajectoryPairShifts: spacing.shiftsXHeight,
    trajectoryTokenPlans: tokenPlans,
    trajectoryBelowU: finalBelowU,
    ...(spacing.unresolvedConflict ? { trajectoryUnresolvedConflict: true } : {}),
    ...(spacing.contextualSwaps && spacing.contextualSwaps.length > 0
      ? { trajectoryContextSwaps: spacing.contextualSwaps.length }
      : {}),
    ...(typeof spacing.contextPlanEvals === 'number' && spacing.contextPlanEvals > 0
      ? { trajectoryContextPlanEvals: spacing.contextPlanEvals }
      : {}),
    ...(typeof spacing.freshContextPlanEvals === 'number'
      ? { trajectoryFreshContextPlanEvals: spacing.freshContextPlanEvals }
      : {}),
    ...(spacing.cacheHit ? { trajectoryCacheHit: true } : {}),
    ...(spacing.routeOverrides ? { trajectoryRouteOverrides: spacing.routeOverrides } : {}),
    ...(spacing.qualityDiagnostics ? { wordQualityDiagnostics: spacing.qualityDiagnostics } : {}),
  };
}

export function getPageSideGeometry(pageNumber: number, paper: PaperCalibration) {
  const isFront = pageNumber % 2 === 1;
  const side: 'front' | 'back' = isFront ? 'front' : 'back';
  const ringHolesOnLeft = isFront || !paper.mirrorMargins;

  const punchSpec = getPunchHoleSpec(
    paper.punchHolePreset,
    paper.widthMm,
    paper.heightMm,
    ringHolesOnLeft
  );
  const effectiveInnerMarginMm =
    paper.punchHolePreset !== 'none'
      ? Math.max(paper.marginInnerMm, punchSpec.safeInnerMarginMm)
      : paper.marginInnerMm;

  // Real Russian notebook: front (right-hand page) has binding on LEFT and red field on RIGHT;
  // back (left-hand page) has binding on RIGHT and red field on LEFT when mirrorMargins is true!
  const leftMarginMm =
    isFront || !paper.mirrorMargins ? effectiveInnerMarginMm : paper.marginOuterMm;
  const rightMarginMm =
    isFront || !paper.mirrorMargins ? paper.marginOuterMm : effectiveInnerMarginMm;

  const redMarginXMm = paper.showRedMargin
    ? isFront || !paper.mirrorMargins
      ? paper.widthMm - paper.marginOuterMm
      : paper.marginOuterMm
    : null;

  const offsetXMm = isFront ? paper.frontOffsetXMm : paper.backOffsetXMm;
  const offsetYMm = isFront ? paper.frontOffsetYMm : paper.backOffsetYMm;

  return {
    side,
    leftMarginMm,
    rightMarginMm,
    redMarginXMm,
    ringHolesOnLeft,
    offsetXMm,
    offsetYMm,
  };
}

/**
 * Computes hard physical left/right/bottom writing bounds directly from paper dimensions,
 * mirrored front/back margins, and punch-hole safe zone — independent of line dynamics.
 */
export function computeIndependentPageBoundsMm(
  paper: PaperCalibration,
  pageNumber: number
): IndependentPhysicalBoundsMm {
  const geo = getPageSideGeometry(pageNumber, paper);
  const hardLeftMm = Math.max(0, Math.min(paper.widthMm, geo.leftMarginMm));
  const hardRightMm = Math.max(
    hardLeftMm,
    Math.min(paper.widthMm, paper.widthMm - geo.rightMarginMm)
  );
  const containerBottomMm = Math.max(
    paper.marginTopMm,
    Math.min(paper.heightMm, paper.heightMm - paper.marginBottomMm)
  );
  return { hardLeftMm, hardRightMm, containerBottomMm };
}

/**
 * Computes hard physical left/right writing bounds for a single table cell directly
 * from its column box coordinates (never widened by arbitrary minimums or organic jitter).
 */
export function computeIndependentCellBoundsMm(
  cellLeftMm: number,
  cellWidthMm: number
): { hardLeftMm: number; hardRightMm: number } {
  const safeWidth = Math.max(0, cellWidthMm);
  const pad = Math.min(TABLE_CELL_HARD_PAD_X_MM, safeWidth * 0.15);
  const hardLeftMm = cellLeftMm + pad;
  const hardRightMm = Math.max(hardLeftMm, cellLeftMm + safeWidth - pad);
  return { hardLeftMm, hardRightMm };
}

interface RawAtom {
  text: string;
  style: InlineSpanStyle;
  isSpace: boolean;
  attachedToPrev?: boolean;
  /** Optional pinned dynamics/tokens/tokenPlans when a hyphenated first half was already verified for fit */
  pinnedDynamics?: WordHandDynamics;
  pinnedTokens?: MatchedToken[];
  pinnedTokenPlans?: TrajectoryTokenPlacement[];
}

// Long names, URLs and uninterrupted character sequences must not cross a margin.
function wrapOversizedAtom(queue: RawAtom[], width: number, available: number): boolean {
  const next = queue[0];
  const chars = Array.from(next.text);
  if (width <= available || chars.length < 2) return false;
  const safeAvail = Math.max(0.1, available);
  const cut = Math.max(
    1,
    Math.min(chars.length - 1, Math.floor(((chars.length * safeAvail) / width) * 0.96))
  );
  queue.splice(
    0,
    1,
    {
      text: chars.slice(0, cut).join(''),
      style: next.style,
      isSpace: false,
      attachedToPrev: next.attachedToPrev,
    },
    {
      text: chars.slice(cut).join(''),
      style: next.style,
      isSpace: false,
      attachedToPrev: false,
    }
  );
  return true;
}

function tokenizeSpans(spans: TextSpan[]): RawAtom[] {
  const atoms: RawAtom[] = [];
  for (const span of spans) {
    const parts = span.text.normalize('NFC').split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        atoms.push({ text: ' ', style: 'normal', isSpace: true });
      } else {
        const prevAtom = atoms[atoms.length - 1];
        const attachedToPrev = Boolean(prevAtom && !prevAtom.isSpace);
        atoms.push({ text: part, style: span.style, isSpace: false, attachedToPrev });
      }
    }
  }
  while (atoms.length > 0 && atoms[0].isSpace) atoms.shift();
  while (atoms.length > 0 && atoms[atoms.length - 1].isSpace) atoms.pop();
  return atoms;
}

function computeTableColumnWidths(rows: TableRowData[], totalWidthMm: number): number[] {
  const colCount = Math.max(1, rows[0]?.cells.length ?? 1);
  if (colCount === 1) return [totalWidthMm];

  const colScores = new Array<number>(colCount).fill(4);
  for (const row of rows) {
    for (let c = 0; c < colCount; c++) {
      const cellText = (row.cells[c] ?? []).map((s) => s.text).join('');
      const len = Math.max(3, cellText.trim().length);
      // Sub-linear weighting prevents a single huge description column from starving label columns
      colScores[c] = Math.max(colScores[c], Math.pow(len, 0.72));
    }
  }

  const minColMm = Math.min(18, totalWidthMm / (colCount + 0.4));
  const rawSum = colScores.reduce((s, v) => s + v, 0);
  const widths = colScores.map((s) => Math.max(minColMm, (s / rawSum) * totalWidthMm));
  const adjustedSum = widths.reduce((s, v) => s + v, 0);
  return widths.map((w) => (w / adjustedSum) * totalWidthMm);
}

export interface ComposeDocumentOptions {
  enableCodexEngine?: boolean;
  /** Optional set of user-locked characters that must never be swapped for alternatives */
  lockedChars?: ReadonlySet<string>;
  /** Optional real font width measurer (e.g. offscreen 2D canvas) so fallback words wrap before render */
  measureFallbackTextWidthMm?: FallbackTextWidthMeasurer;
}

interface LocalStatsDelta {
  totalWords: number;
  ligaturesUsed: number;
  wholeWordsUsed: number;
  userGlyphTokens: number;
  fallbackTokens: number;
  reconstructed: Set<string>;
  outsideBank: Set<string>;
  hyphenatedWords: number;
}

function createEmptyStatsDelta(): LocalStatsDelta {
  return {
    totalWords: 0,
    ligaturesUsed: 0,
    wholeWordsUsed: 0,
    userGlyphTokens: 0,
    fallbackTokens: 0,
    reconstructed: new Set<string>(),
    outsideBank: new Set<string>(),
    hyphenatedWords: 0,
  };
}

export function composeHandwrittenDocument(
  rawText: string,
  bank: HandwritingBank,
  paper: PaperCalibration,
  seed = 2026,
  options: ComposeDocumentOptions = {}
): ComposeResult {
  const enableCodexEngine = options.enableCodexEngine !== false;
  const lockedChars = options.lockedChars;
  const measureFallbackTextWidthMm = options.measureFallbackTextWidthMm;
  const blocks = parseConspectText(rawText);
  const index = buildGlyphIndex(bank.glyphs);
  const rng = createSeededRandom(seed);
  let lastUsedIdByKey = new Map<string, string>();
  const style = bank.style;

  const lineStepMm = Math.max(4.0, paper.lineStepMm * style.lineHeightMultiplier);
  const usableHeightMm = Math.max(40, paper.heightMm - paper.marginTopMm - paper.marginBottomMm);
  const maxLinesPerPage = Math.max(4, Math.floor(usableHeightMm / lineStepMm) + 1);

  const pages: ComposedPage[] = [];
  const diagnostics: LayoutDiagnostic[] = [];
  const stats = {
    totalWords: 0,
    ligaturesUsed: 0,
    wholeWordsUsed: 0,
    userGlyphTokens: 0,
    fallbackTokens: 0,
    reconstructed: new Set<string>(),
    outsideBank: new Set<string>(),
    hyphenatedWords: 0,
    tablesCount: 0,
  };

  const mergeStatsDelta = (delta: LocalStatsDelta) => {
    stats.totalWords += delta.totalWords;
    stats.ligaturesUsed += delta.ligaturesUsed;
    stats.wholeWordsUsed += delta.wholeWordsUsed;
    stats.userGlyphTokens += delta.userGlyphTokens;
    stats.fallbackTokens += delta.fallbackTokens;
    stats.hyphenatedWords += delta.hyphenatedWords;
    for (const ch of delta.reconstructed) stats.reconstructed.add(ch);
    for (const ch of delta.outsideBank) stats.outsideBank.add(ch);
  };

  let currentPageNumber = 1;
  let currentGeo = getPageSideGeometry(currentPageNumber, paper);
  let currentLines: ComposedLine[] = [];
  let currentTables: ComposedTable[] = [];
  let nextLineSlot = 0;

  const pushPage = () => {
    const pageBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
    const pageLineMinWordGapMm = style.xHeightMm * Math.max(0.55, style.wordSpacing * 0.72);
    const lineConflicts = resolveInterlineLoopsForLines({
      lines: currentLines,
      bank,
      enableCodexEngine,
      baseXHeightMm: style.xHeightMm,
      lineStepMm,
      inTableCell: false,
      containerBottomMm: pageBounds.containerBottomMm,
      hardLeftMm: pageBounds.hardLeftMm,
      hardRightMm: pageBounds.hardRightMm,
      minWordGapMm: pageLineMinWordGapMm,
      lockedChars,
    });
    for (const c of lineConflicts) {
      if (c.bottomOverflowMm > 0) {
        diagnostics.push({
          code: 'output-bounds-overflow',
          pageNumber: currentPageNumber,
          side: currentGeo.side,
          scope: 'line',
          lineIndex: c.lineIndex,
          wordText: c.wordText,
          overflowMm: c.bottomOverflowMm,
          naturalDropMm: c.naturalDropMm,
          reason: 'bottom-edge-overflow',
          message: `Стр. ${currentPageNumber}: нижняя петля «${c.wordText}» выходит за нижнюю границу листа (${c.bottomOverflowMm.toFixed(2)} мм)`,
        });
      }
      if (c.nextLineOverlapMm > 0) {
        diagnostics.push({
          code: 'interline-loop-conflict',
          pageNumber: currentPageNumber,
          side: currentGeo.side,
          scope: 'line',
          lineIndex: c.lineIndex,
          wordText: c.wordText,
          overflowMm: c.nextLineOverlapMm,
          naturalDropMm: c.naturalDropMm,
          reason: 'next-line-overlap',
          message: `Стр. ${currentPageNumber}: нижняя петля «${c.wordText}» сохраняет естественную форму с межстрочным касанием (${c.nextLineOverlapMm.toFixed(2)} мм)`,
        });
      }
    }

    pages.push({
      pageNumber: currentPageNumber,
      side: currentGeo.side,
      widthMm: paper.widthMm,
      heightMm: paper.heightMm,
      leftMarginMm: currentGeo.leftMarginMm,
      rightMarginMm: currentGeo.rightMarginMm,
      redMarginXMm: currentGeo.redMarginXMm,
      ringHolesOnLeft: currentGeo.ringHolesOnLeft,
      offsetXMm: currentGeo.offsetXMm,
      offsetYMm: currentGeo.offsetYMm,
      lines: currentLines,
      tables: currentTables,
    });
    currentPageNumber++;
    currentGeo = getPageSideGeometry(currentPageNumber, paper);
    currentLines = [];
    currentTables = [];
    nextLineSlot = 0;
  };

  const ensureLineSpace = (needed = 1) => {
    if (nextLineSlot + needed > maxLinesPerPage && nextLineSlot > 0) {
      pushPage();
    }
  };

  /**
   * Wraps cell spans cleanly inside a single table column box.
   * Pure wrt diagnostics and stats: writes to local sinks so discarded pre-layouts before page breaks
   * NEVER leak diagnostics or double-count stats on the old page.
   */
  const composeCellLines = (
    cellSpans: TextSpan[],
    cellLeftMm: number,
    cellWidthMm: number,
    firstBaselineYMm: number,
    cellLineStepMm: number,
    isHeader: boolean,
    baseLineIdx: number,
    localDiagnostics: LayoutDiagnostic[],
    localStats: LocalStatsDelta,
    localLastUsed: Map<string, string>
  ): ComposedLine[] => {
    const atoms = tokenizeSpans(cellSpans);
    if (atoms.length === 0) return [];

    const { hardLeftMm: cellHardLeftMm, hardRightMm: cellHardRightMm } =
      computeIndependentCellBoundsMm(cellLeftMm, cellWidthMm);
    const cellHardWidthMm = Math.max(0, cellHardRightMm - cellHardLeftMm);
    const organicInnerPadMm = Math.min(1.9, TABLE_CELL_HARD_PAD_X_MM + cellHardWidthMm * 0.12);
    const cellBlockKind: BlockKind = isHeader ? 'heading2' : 'table';
    const cellXHeight = style.xHeightMm * (isHeader ? 0.92 : 0.88);

    const outLines: ComposedLine[] = [];
    const queue = [...atoms];
    let localLine = 0;

    while (queue.length > 0) {
      const lineDyn = computeLineDynamics(
        currentPageNumber - 1,
        baseLineIdx + localLine,
        maxLinesPerPage,
        style,
        rng
      );
      // Organic jitter may only narrow inside [cellHardLeftMm, cellHardRightMm], never expand past them
      const startX = Math.max(
        cellHardLeftMm,
        Math.min(cellHardRightMm, cellLeftMm + organicInnerPadMm + Math.max(0, lineDyn.leftJitterMm * 0.25))
      );
      const cellMaxRightMm = Math.max(
        startX,
        Math.min(cellHardRightMm, cellHardRightMm + Math.min(0, lineDyn.rightDriftMm * 0.25))
      );
      const cellAvailW = Math.max(0, cellMaxRightMm - startX);
      const cellMinWordGapMm =
        cellXHeight * Math.max(0.55, style.wordSpacing * 0.58);
      let cursorX = startX;
      let prevWordAdvanceEndMm = -1;
      let prevWordInkRightEndMm = -1;
      const placedWords: PlacedWord[] = [];

      while (queue.length > 0) {
        const next = queue[0];
        if (next.isSpace) {
          queue.shift();
          if (placedWords.length > 0) {
            cursorX +=
              cellXHeight *
              style.wordSpacing *
              0.78 *
              (0.92 + rng() * 0.16) *
              lineDyn.effectiveWidthScale;
          }
          continue;
        }

        const baseWordStartXMm =
          prevWordAdvanceEndMm < 0
            ? cursorX
            : next.attachedToPrev
              ? prevWordAdvanceEndMm + 0.15
              : Math.max(cursorX, prevWordAdvanceEndMm + cellMinWordGapMm);
        const xProg =
          cellAvailW > 1e-6
            ? Math.min(1, Math.max(0, (baseWordStartXMm - startX) / cellAvailW))
            : 0;
        const wordDyn = next.pinnedDynamics ?? computeWordDynamics(xProg, next.text, lineDyn, style, rng);
        // Keep table cells neat — disable accidental synthetic slips inside tight columns
        wordDyn.crossedOutPrefix = undefined;

        const matchedTokens =
          next.pinnedTokens ?? matchWordToGlyphs(next.text, index, localLastUsed, rng);
        const isCellTrajectory =
          enableCodexEngine &&
          bank.useTrajectories !== false &&
          matchedTokens.length > 0 &&
          matchedTokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
        const cellTokenPlans = isCellTrajectory
          ? next.pinnedTokenPlans && next.pinnedTokenPlans.length === matchedTokens.length
            ? next.pinnedTokenPlans
            : sampleTrajectoryTokenPlans(matchedTokens.length, wordDyn.inkOpacity, rng)
          : undefined;
        const cellWordTiltDeg = wordDyn.tiltDeg * 0.55;

        const minWordInkLeftWorldMm =
          prevWordInkRightEndMm >= 0 && !next.attachedToPrev
            ? Math.max(cellHardLeftMm, prevWordInkRightEndMm + MIN_INK_TO_INK_GAP_MM)
            : cellHardLeftMm;

        let wordStartXMm = baseWordStartXMm;
        let remMm = cellMaxRightMm - wordStartXMm;
        let measuredCell = measureWordWithTrajectorySpacing({
          tokens: matchedTokens,
          bank,
          enableCodexEngine,
          xHeightMm: cellXHeight,
          widthScale: lineDyn.effectiveWidthScale,
          letterSpacing: style.letterSpacing,
          lineStepMm: cellLineStepMm,
          spanStyle: next.style,
          blockKind: cellBlockKind,
          inTableCell: true,
          isTableHeader: isHeader,
          wordScale: wordDyn.scaleJitter,
          exactTiltDeg: cellWordTiltDeg,
          tokenPlans: cellTokenPlans,
          minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
          maxWidthBudgetMm: remMm,
          lockedChars,
          measureFallbackTextWidthMm,
        });

        // If leftward ink overhang crosses cellHardLeftMm OR violates ink-to-ink gap against prev word,
        // shift word origin right and re-verify fit BEFORE deciding whether to wrap!
        const leftDeficitMm = minWordInkLeftWorldMm - (wordStartXMm + measuredCell.inkLeftExtentMm);
        if (leftDeficitMm > 1e-6) {
          wordStartXMm += leftDeficitMm;
          remMm = cellMaxRightMm - wordStartXMm;
          measuredCell = measureWordWithTrajectorySpacing({
            tokens: matchedTokens,
            bank,
            enableCodexEngine,
            xHeightMm: cellXHeight,
            widthScale: lineDyn.effectiveWidthScale,
            letterSpacing: style.letterSpacing,
            lineStepMm: cellLineStepMm,
            spanStyle: next.style,
            blockKind: cellBlockKind,
            inTableCell: true,
            isTableHeader: isHeader,
            wordScale: wordDyn.scaleJitter,
            exactTiltDeg: cellWordTiltDeg,
            tokenPlans: cellTokenPlans,
            minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
            maxWidthBudgetMm: remMm,
            lockedChars,
            measureFallbackTextWidthMm,
          });
        }

        const wordW = measuredCell.widthMm;
        const cellFitW = Math.max(wordW, measuredCell.inkRightExtentMm);
        const cellExceeds =
          !measuredCell.fitsLeftBound ||
          !measuredCell.fitsRightBound ||
          cellFitW > remMm + 1e-6;

        if (!placedWords.length && cellExceeds) {
          if (wrapOversizedAtom(queue, cellFitW, remMm)) {
            continue;
          }
          // Indivisible single character: never drop or loop; place once and emit explicit diagnostic
          const requiredWidthMm = Math.max(
            wordW,
            measuredCell.inkRightExtentMm - Math.min(0, measuredCell.inkLeftExtentMm)
          );
          const actualLeftEdge = wordStartXMm + measuredCell.inkLeftExtentMm;
          const actualRightEdge = wordStartXMm + measuredCell.inkRightExtentMm;
          const overflowMm = Math.max(
            0,
            actualRightEdge - cellHardRightMm,
            cellHardLeftMm - actualLeftEdge
          );
          if (overflowMm > 1e-4) {
            localDiagnostics.push({
              code: 'indivisible-char-overflow',
              pageNumber: currentPageNumber,
              side: currentGeo.side,
              scope: 'table-cell',
              lineIndex: baseLineIdx + localLine,
              wordText: next.text,
              requiredWidthMm: Number(requiredWidthMm.toFixed(3)),
              availableWidthMm: Number(cellHardWidthMm.toFixed(3)),
              overflowMm: Number(overflowMm.toFixed(3)),
              reason: 'indivisible-char-wider-than-cell',
              message: `Стр. ${currentPageNumber} (ячейка таблицы): неделимый символ «${next.text}» (${requiredWidthMm.toFixed(1)} мм) шире ячейки (${cellHardWidthMm.toFixed(1)} мм)`,
            });
          }
        }
        if (cellExceeds && placedWords.length > 0) {
          if (remMm >= 11 && next.style === 'normal') {
            const splitDynamics: WordHandDynamics = { ...wordDyn, crossedOutPrefix: undefined };
            const verifiedCandidates = new Map<
              string,
              { tokens: MatchedToken[]; plans?: TrajectoryTokenPlacement[] }
            >();
            const split = splitRussianWordForWidth(
              next.text,
              (candidate) => {
                const ct = matchWordToGlyphs(candidate, index, new Map(localLastUsed), () => 0.5);
                const candIsTraj =
                  enableCodexEngine &&
                  bank.useTrajectories !== false &&
                  ct.length > 0 &&
                  ct.every((t) => Boolean(t.glyph && supported(t.glyph)));
                const candPlans = candIsTraj
                  ? sampleTrajectoryTokenPlans(
                      ct.length,
                      splitDynamics.inkOpacity,
                      createSeededRandom(seed ^ hashTextForSeed(candidate))
                    )
                  : undefined;
                const candMeasured = measureWordWithTrajectorySpacing({
                  tokens: ct,
                  bank,
                  enableCodexEngine,
                  xHeightMm: cellXHeight,
                  widthScale: lineDyn.effectiveWidthScale,
                  letterSpacing: style.letterSpacing,
                  lineStepMm: cellLineStepMm,
                  spanStyle: next.style,
                  blockKind: cellBlockKind,
                  inTableCell: true,
                  isTableHeader: isHeader,
                  wordScale: splitDynamics.scaleJitter,
                  exactTiltDeg: cellWordTiltDeg,
                  tokenPlans: candPlans,
                  minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
                  maxWidthBudgetMm: remMm,
                  lockedChars,
                  measureFallbackTextWidthMm,
                });
                if (!candMeasured.fitsLeftBound || !candMeasured.fitsRightBound) return Infinity;
                const candFit = Math.max(candMeasured.widthMm, candMeasured.inkRightExtentMm);
                if (candFit <= remMm + 1e-6) {
                  verifiedCandidates.set(candidate, { tokens: ct, plans: candPlans });
                }
                return candFit;
              },
              remMm
            );
            if (split) {
              const verified = verifiedCandidates.get(split[0]);
              localStats.hyphenatedWords++;
              queue.shift();
              queue.unshift({ text: split[1], style: next.style, isSpace: false });
              queue.unshift({
                text: split[0],
                style: next.style,
                isSpace: false,
                pinnedDynamics: splitDynamics,
                pinnedTokens: verified?.tokens,
                pinnedTokenPlans: verified?.plans,
              });
              continue;
            }
          }
          break;
        }

        queue.shift();

        const finalCellTokens = measuredCell.tokens;
        if (!next.attachedToPrev) localStats.totalWords++;
        for (const t of finalCellTokens) {
          if (t.glyph) {
            localStats.userGlyphTokens++;
            if (t.glyph.id?.startsWith('draw-')) localStats.reconstructed.add(t.text);
            if (t.kind === 'word') localStats.wholeWordsUsed++;
            else if (t.kind === 'ligature') localStats.ligaturesUsed++;
          } else {
            localStats.fallbackTokens++;
            localStats.outsideBank.add(t.text);
          }
        }

        placedWords.push({
          text: next.text,
          style: next.style,
          xMm: wordStartXMm,
          widthMm: wordW,
          inkLeftExtentMm: measuredCell.inkLeftExtentMm,
          inkRightExtentMm: measuredCell.inkRightExtentMm,
          boundaryGuarantee: measuredCell.boundaryGuarantee,
          tokens: finalCellTokens,
          dynamics: wordDyn,
          attachedToPrev: next.attachedToPrev && placedWords.length > 0,
          ...(measuredCell.trajectoryPairShifts
            ? { trajectoryPairShifts: measuredCell.trajectoryPairShifts }
            : {}),
          ...(measuredCell.trajectoryTokenPlans
            ? { trajectoryTokenPlans: measuredCell.trajectoryTokenPlans }
            : {}),
          ...(typeof measuredCell.trajectoryBelowU === 'number'
            ? { trajectoryBelowU: measuredCell.trajectoryBelowU }
            : {}),
          ...(measuredCell.trajectoryUnresolvedConflict
            ? { trajectoryUnresolvedConflict: true }
            : {}),
          ...(measuredCell.trajectoryRouteOverrides
            ? { trajectoryRouteOverrides: measuredCell.trajectoryRouteOverrides }
            : {}),
          ...(measuredCell.wordQualityDiagnostics
            ? { wordQualityDiagnostics: measuredCell.wordQualityDiagnostics }
            : {}),
        });
        prevWordAdvanceEndMm = wordStartXMm + wordW;
        prevWordInkRightEndMm = Math.max(
          prevWordAdvanceEndMm,
          wordStartXMm + measuredCell.inkRightExtentMm
        );
        cursorX = prevWordAdvanceEndMm;
      }

      outLines.push({
        lineIndex: baseLineIdx + localLine,
        blockKind: cellBlockKind,
        baselineYMm: firstBaselineYMm + localLine * cellLineStepMm,
        lineStepMm: cellLineStepMm,
        leftXMm: startX,
        hardLeftMm: cellHardLeftMm,
        hardRightMm: cellHardRightMm,
        maxRightMm: cellMaxRightMm,
        words: placedWords,
        dynamics: {
          ...lineDyn,
          // Keep cell lines gentler in slope so text stays cleanly inside hand-drawn cell borders
          lineSlopeDeg: lineDyn.lineSlopeDeg * 0.45,
        },
      });
      localLine++;
    }

    return outLines;
  };

  for (const block of blocks) {
    if (block.kind === 'pagebreak') {
      if (nextLineSlot > 0) {
        pushPage();
      }
      continue;
    }

    if (block.kind === 'blank') {
      if (nextLineSlot > 0 && nextLineSlot < maxLinesPerPage - 1) {
        const lineIdx = nextLineSlot++;
        const dyn = computeLineDynamics(currentPageNumber - 1, lineIdx, maxLinesPerPage, style, rng);
        const blankBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
        currentLines.push({
          lineIndex: lineIdx,
          blockKind: 'blank',
          baselineYMm: paper.marginTopMm + lineIdx * lineStepMm,
          lineStepMm,
          leftXMm: blankBounds.hardLeftMm,
          hardLeftMm: blankBounds.hardLeftMm,
          hardRightMm: blankBounds.hardRightMm,
          maxRightMm: blankBounds.hardRightMm,
          words: [],
          dynamics: dyn,
        });
      }
      continue;
    }

    // === Native Handwritten Table Layout ===
    if (block.kind === 'table' && block.tableRows && block.tableRows.length > 0) {
      stats.tablesCount++;
      const tableRowsData = block.tableRows;
      const cellLineStepMm = Math.max(4.4, lineStepMm * 0.92);
      const cellTopPadMm = 1.6;
      const cellBottomPadMm = 1.6;

      // Slight breathing room before a table if not at top of page
      if (nextLineSlot > 0 && currentLines[currentLines.length - 1]?.blockKind !== 'blank') {
        ensureLineSpace(2);
      }

      const headerRowData = tableRowsData[0]?.isHeader ? tableRowsData[0] : null;
      let activeTableRows: ComposedTableRow[] = [];
      const initPageBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
      const initSpanMm = Math.max(0, initPageBounds.hardRightMm - initPageBounds.hardLeftMm);
      const initInsetMm = initSpanMm > 2.0 ? 0.5 : 0;
      let activeTableLeftMm = initPageBounds.hardLeftMm + initInsetMm;
      let activeTableWidthMm = Math.max(0, initSpanMm - initInsetMm * 2);
      let activeColWidthsMm = computeTableColumnWidths(tableRowsData, activeTableWidthMm);
      let activeTableTopMm = Math.max(
        paper.marginTopMm,
        paper.marginTopMm + nextLineSlot * lineStepMm - lineStepMm * 0.65
      );

      const flushActiveTable = () => {
        if (activeTableRows.length === 0) return;
        const totalH = activeTableRows.reduce((s, r) => s + r.heightMm, 0);
        currentTables.push({
          leftXMm: activeTableLeftMm,
          topYMm: activeTableTopMm,
          widthMm: activeTableWidthMm,
          heightMm: totalH,
          cellLineStepMm,
          colWidthsMm: activeColWidthsMm,
          rows: activeTableRows,
        });
        activeTableRows = [];
      };

      const layoutSingleRow = (
        rowData: TableRowData,
        rowIdx: number,
        rowTopYMm: number,
        baseSlot: number
      ): {
        composedRow: ComposedTableRow;
        slotsUsed: number;
        rowDiagnostics: LayoutDiagnostic[];
        rowStats: LocalStatsDelta;
        nextLastUsed: Map<string, string>;
        minInkYMm: number;
        maxInkYMm: number;
      } => {
        const rowDiagnostics: LayoutDiagnostic[] = [];
        const rowStats = createEmptyStatsDelta();
        const localLastUsed = new Map(lastUsedIdByKey);
        const cellXHeight = style.xHeightMm * (rowData.isHeader ? 0.92 : 0.88);
        const cellMinGapMm = cellXHeight * Math.max(0.55, style.wordSpacing * 0.58);
        const cells: ComposedTableCell[] = [];
        let colX = activeTableLeftMm;
        let maxCellLines = 1;

        for (let c = 0; c < activeColWidthsMm.length; c++) {
          const colW = activeColWidthsMm[c];
          const firstBaseline = rowTopYMm + cellTopPadMm + style.xHeightMm * 0.95;
          const cellLines = composeCellLines(
            rowData.cells[c] ?? [],
            colX,
            colW,
            firstBaseline,
            cellLineStepMm,
            rowData.isHeader,
            baseSlot,
            rowDiagnostics,
            rowStats,
            localLastUsed
          );
          maxCellLines = Math.max(maxCellLines, cellLines.length || 1);
          cells.push({
            colIndex: c,
            xMm: colX,
            widthMm: colW,
            lines: cellLines,
          });
          colX += colW;
        }

        // Measure exact world vertical ink bounds BEFORE top adjustment (pen radius, tilt, sup/sub, baselineOffset)
        const measureRowInkYBounds = () => {
          let minY = Infinity;
          let maxY = -Infinity;
          for (const cell of cells) {
            for (const cLine of cell.lines) {
              for (const w of cLine.words) {
                const geom = buildWordWorldGeometryMm({
                  word: w,
                  line: cLine,
                  bank,
                  baseXHeightMm: cellXHeight,
                  lineStepMm: cellLineStepMm,
                  inTableCell: true,
                });
                if (geom.minY < minY) minY = geom.minY;
                if (geom.maxY > maxY) maxY = geom.maxY;
              }
            }
          }
          return { minY, maxY };
        };

        const initialInkY = measureRowInkYBounds();
        if (Number.isFinite(initialInkY.minY) && initialInkY.minY < rowTopYMm + CELL_TOP_INK_PAD_MM) {
          const topShiftMm = rowTopYMm + CELL_TOP_INK_PAD_MM - initialInkY.minY;
          for (const cell of cells) {
            for (const cLine of cell.lines) {
              cLine.baselineYMm += topShiftMm;
            }
          }
        }

        // Resolve cell-internal interline loops (with open bottom so natural loops are never clipped by arbitrary cell height)
        for (const cell of cells) {
          const cellBounds = computeIndependentCellBoundsMm(cell.xMm, cell.widthMm);
          const cellConflicts = resolveInterlineLoopsForLines({
            lines: cell.lines,
            bank,
            enableCodexEngine,
            baseXHeightMm: cellXHeight,
            lineStepMm: cellLineStepMm,
            inTableCell: true,
            containerBottomMm: Infinity,
            hardLeftMm: cellBounds.hardLeftMm,
            hardRightMm: cellBounds.hardRightMm,
            minWordGapMm: cellMinGapMm,
            lockedChars,
          });
          for (const c of cellConflicts) {
            if (c.nextLineOverlapMm > 0) {
              rowDiagnostics.push({
                code: 'interline-loop-conflict',
                pageNumber: currentPageNumber,
                side: currentGeo.side,
                scope: 'table-cell',
                lineIndex: c.lineIndex,
                wordText: c.wordText,
                overflowMm: c.nextLineOverlapMm,
                naturalDropMm: c.naturalDropMm,
                reason: 'next-line-overlap',
                message: `Стр. ${currentPageNumber} (таблица): нижняя петля «${c.wordText}» имеет межстрочное касание (${c.nextLineOverlapMm.toFixed(2)} мм)`,
              });
            }
          }
        }

        // Measure FINAL vertical ink bounds AFTER interline resolution (Review #07 P2):
        // if an alternative glyph raised the top stroke above rowTopYMm + CELL_TOP_INK_PAD_MM,
        // shift ALL baselines in the row downward and re-measure BOTH minY and maxY before sizing heightMm!
        let finalInkY = measureRowInkYBounds();
        if (Number.isFinite(finalInkY.minY) && finalInkY.minY < rowTopYMm + CELL_TOP_INK_PAD_MM - 1e-6) {
          const extraTopShiftMm = rowTopYMm + CELL_TOP_INK_PAD_MM - finalInkY.minY;
          for (const cell of cells) {
            for (const cLine of cell.lines) {
              cLine.baselineYMm += extraTopShiftMm;
            }
          }
          finalInkY = measureRowInkYBounds();
        }
        const baseHeightMm =
          cellTopPadMm +
          (maxCellLines - 1) * cellLineStepMm +
          style.xHeightMm * 1.25 +
          cellBottomPadMm;
        const requiredBottomHeightMm = Number.isFinite(finalInkY.maxY)
          ? finalInkY.maxY - rowTopYMm + CELL_BOTTOM_INK_PAD_MM
          : 0;
        const heightMm = Math.max(baseHeightMm, requiredBottomHeightMm);
        const slotsUsed = Math.max(1, Math.ceil(heightMm / lineStepMm));

        return {
          composedRow: {
            rowIndex: rowIdx,
            isHeader: rowData.isHeader,
            topYMm: rowTopYMm,
            heightMm,
            cells,
          },
          slotsUsed,
          rowDiagnostics,
          rowStats,
          nextLastUsed: localLastUsed,
          minInkYMm: finalInkY.minY,
          maxInkYMm: finalInkY.maxY,
        };
      };

      const commitRowPlan = (
        plan: ReturnType<typeof layoutSingleRow>,
        pageBottomLimitMm: number
      ) => {
        activeTableRows.push(plan.composedRow);
        for (const d of plan.rowDiagnostics) diagnostics.push(d);
        mergeStatsDelta(plan.rowStats);
        lastUsedIdByKey = plan.nextLastUsed;

        // Explicitly diagnose if row/ink STILL exceeds page output bounds (e.g. row taller than usable page)
        const rowBottomMm = plan.composedRow.topYMm + plan.composedRow.heightMm;
        const worstBottomMm = Math.max(
          rowBottomMm,
          Number.isFinite(plan.maxInkYMm) ? plan.maxInkYMm : rowBottomMm
        );
        const bottomOverflowMm = worstBottomMm - pageBottomLimitMm;
        if (bottomOverflowMm > 0.02) {
          const tallerThanPage = plan.composedRow.heightMm > usableHeightMm + 0.02;
          const firstWord =
            plan.composedRow.cells
              .flatMap((c) => c.lines)
              .flatMap((l) => l.words)
              .find((w) => w.text)?.text ?? `строка ${plan.composedRow.rowIndex + 1}`;
          diagnostics.push({
            code: 'output-bounds-overflow',
            pageNumber: currentPageNumber,
            side: currentGeo.side,
            scope: 'table-cell',
            lineIndex: nextLineSlot,
            wordText: firstWord,
            overflowMm: Number(bottomOverflowMm.toFixed(3)),
            reason: tallerThanPage ? 'row-taller-than-page' : 'bottom-edge-overflow',
            message: tallerThanPage
              ? `Стр. ${currentPageNumber} (таблица): строка таблицы выше рабочей области листа (+${bottomOverflowMm.toFixed(2)} мм)`
              : `Стр. ${currentPageNumber} (таблица): строка таблицы выходит за нижнюю границу листа (+${bottomOverflowMm.toFixed(2)} мм)`,
          });
        }
      };

      let cursorYMm = activeTableTopMm;

      for (let rIdx = 0; rIdx < tableRowsData.length; rIdx++) {
        const rowData = tableRowsData[rIdx];
        // Pre-layout row without committing diagnostics/stats to measure exact FINAL height
        let rowPlan = layoutSingleRow(rowData, rIdx, cursorYMm, nextLineSlot);
        let activePageBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
        let pageBottomLimitMm = activePageBounds.containerBottomMm;

        if (
          (cursorYMm + rowPlan.composedRow.heightMm > pageBottomLimitMm + 0.02 ||
            (Number.isFinite(rowPlan.maxInkYMm) && rowPlan.maxInkYMm > pageBottomLimitMm + 0.02)) &&
          (activeTableRows.length > 0 || nextLineSlot > 0)
        ) {
          // Discard tentative row & its diagnostics cleanly (zero leaks onto old page!)
          flushActiveTable();
          pushPage();

          // Recompute geometry for new page (front/back mirrored margins + punch-hole safe zone!)
          activePageBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
          pageBottomLimitMm = activePageBounds.containerBottomMm;
          const nextSpanMm = Math.max(0, activePageBounds.hardRightMm - activePageBounds.hardLeftMm);
          const nextInsetMm = nextSpanMm > 2.0 ? 0.5 : 0;
          activeTableLeftMm = activePageBounds.hardLeftMm + nextInsetMm;
          activeTableWidthMm = Math.max(0, nextSpanMm - nextInsetMm * 2);
          activeColWidthsMm = computeTableColumnWidths(tableRowsData, activeTableWidthMm);
          activeTableTopMm = paper.marginTopMm;
          cursorYMm = activeTableTopMm;

          // Repeat table header row automatically on continued page (only if header fits reasonably)
          if (headerRowData && rIdx > 0) {
            const rep = layoutSingleRow(headerRowData, 0, cursorYMm, nextLineSlot);
            if (rep.composedRow.heightMm <= usableHeightMm * 0.45) {
              commitRowPlan(rep, pageBottomLimitMm);
              cursorYMm += rep.composedRow.heightMm;
              nextLineSlot += rep.slotsUsed;
            }
          }

          // Re-layout row ONCE on the fresh page (guarantees finite termination even for oversized rows!)
          rowPlan = layoutSingleRow(rowData, rIdx, cursorYMm, nextLineSlot);
        }

        commitRowPlan(rowPlan, pageBottomLimitMm);
        cursorYMm += rowPlan.composedRow.heightMm;
        nextLineSlot += rowPlan.slotsUsed;
      }

      flushActiveTable();
      // Align next text baseline cleanly below the table bottom
      const afterTableSlot = Math.ceil(
        (cursorYMm + 2.2 - paper.marginTopMm) / lineStepMm
      );
      nextLineSlot = Math.max(nextLineSlot, afterTableSlot);
      continue;
    }

    // Add a subtle extra space before major headings if not at top of page
    if (block.kind === 'heading1' && nextLineSlot > 0) {
      ensureLineSpace(2);
    }

    const atoms = tokenizeSpans(block.spans);
    if (atoms.length === 0) continue;

    let isFirstLineOfBlock = true;
    const queue: RawAtom[] = [...atoms];

    while (queue.length > 0) {
      ensureLineSpace(1);
      const lineIdx = nextLineSlot++;
      const lineDyn = computeLineDynamics(
        currentPageNumber - 1,
        lineIdx,
        maxLinesPerPage,
        style,
        rng
      );

      const indentMm =
        block.kind === 'paragraph' && isFirstLineOfBlock
          ? 7.5
          : block.kind === 'bullet' || block.kind === 'numbered'
            ? isFirstLineOfBlock
              ? 6.5
              : 8.0
            : 0;

      const pageBounds = computeIndependentPageBoundsMm(paper, currentPageNumber);
      const hardLeftMm = pageBounds.hardLeftMm;
      const hardRightMm = pageBounds.hardRightMm;
      const hardSpanMm = Math.max(0, hardRightMm - hardLeftMm);
      const effectiveIndentMm = hardSpanMm >= 25 ? indentMm : 0;

      // Organic jitter/drift may ONLY narrow inside [hardLeftMm, hardRightMm], never expand past them
      const lineStartMm = Math.min(
        hardRightMm,
        Math.max(hardLeftMm, hardLeftMm + effectiveIndentMm + lineDyn.leftJitterMm)
      );
      const lineLimitRightMm = Math.max(
        lineStartMm,
        Math.min(hardRightMm, hardRightMm + Math.min(0, lineDyn.rightDriftMm))
      );
      const availableWidthMm = Math.max(0, lineLimitRightMm - lineStartMm);

      const lineMinWordGapMm =
        style.xHeightMm * Math.max(0.55, style.wordSpacing * 0.72);
      let cursorX = lineStartMm;
      let prevWordAdvanceEndMm = -1;
      let prevWordInkRightEndMm = -1;
      const placedWords: PlacedWord[] = [];

      while (queue.length > 0) {
        const next = queue[0];
        if (next.isSpace) {
          queue.shift();
          if (placedWords.length > 0) {
            const spaceMm =
              style.xHeightMm *
              style.wordSpacing *
              (0.9 + rng() * 0.25) *
              lineDyn.effectiveWidthScale;
            cursorX += spaceMm;
          }
          continue;
        }

        const baseWordStartXMm =
          prevWordAdvanceEndMm < 0
            ? cursorX
            : next.attachedToPrev
              ? prevWordAdvanceEndMm + 0.15
              : Math.max(cursorX, prevWordAdvanceEndMm + lineMinWordGapMm);
        const xProgress =
          availableWidthMm > 1e-6
            ? Math.min(1, Math.max(0, (baseWordStartXMm - lineStartMm) / availableWidthMm))
            : 0;
        const wordDyn = next.pinnedDynamics ?? computeWordDynamics(xProgress, next.text, lineDyn, style, rng);

        const matchedTokens =
          next.pinnedTokens ?? matchWordToGlyphs(next.text, index, lastUsedIdByKey, rng);
        const isLineTrajectory =
          enableCodexEngine &&
          bank.useTrajectories !== false &&
          matchedTokens.length > 0 &&
          matchedTokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
        const lineTokenPlans = isLineTrajectory
          ? next.pinnedTokenPlans && next.pinnedTokenPlans.length === matchedTokens.length
            ? next.pinnedTokenPlans
            : sampleTrajectoryTokenPlans(matchedTokens.length, wordDyn.inkOpacity, rng)
          : undefined;

        const minWordInkLeftWorldMm =
          prevWordInkRightEndMm >= 0 && !next.attachedToPrev
            ? Math.max(hardLeftMm, prevWordInkRightEndMm + MIN_INK_TO_INK_GAP_MM)
            : hardLeftMm;

        let wordStartXMm = baseWordStartXMm;
        let remainingMm = lineLimitRightMm - wordStartXMm;
        let measuredLine = measureWordWithTrajectorySpacing({
          tokens: matchedTokens,
          bank,
          enableCodexEngine,
          xHeightMm: style.xHeightMm,
          widthScale: lineDyn.effectiveWidthScale,
          letterSpacing: style.letterSpacing,
          lineStepMm,
          spanStyle: next.style,
          blockKind: block.kind,
          inTableCell: false,
          wordScale: wordDyn.scaleJitter,
          exactTiltDeg: wordDyn.tiltDeg,
          tokenPlans: lineTokenPlans,
          minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
          maxWidthBudgetMm: remainingMm,
          lockedChars,
          measureFallbackTextWidthMm,
        });

        // If leftward ink overhang (or strike overhang) crosses hardLeftMm OR violates ink-to-ink gap
        // against the preceding word (including PNG/font visual overhang), shift origin right and re-verify!
        const leftDeficitMm = minWordInkLeftWorldMm - (wordStartXMm + measuredLine.inkLeftExtentMm);
        if (leftDeficitMm > 1e-6) {
          wordStartXMm += leftDeficitMm;
          remainingMm = lineLimitRightMm - wordStartXMm;
          measuredLine = measureWordWithTrajectorySpacing({
            tokens: matchedTokens,
            bank,
            enableCodexEngine,
            xHeightMm: style.xHeightMm,
            widthScale: lineDyn.effectiveWidthScale,
            letterSpacing: style.letterSpacing,
            lineStepMm,
            spanStyle: next.style,
            blockKind: block.kind,
            inTableCell: false,
            wordScale: wordDyn.scaleJitter,
            exactTiltDeg: wordDyn.tiltDeg,
            tokenPlans: lineTokenPlans,
            minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
            maxWidthBudgetMm: remainingMm,
            lockedChars,
            measureFallbackTextWidthMm,
          });
        }

        let wordWidthMm = measuredLine.widthMm;
        const lineFitW = Math.max(wordWidthMm, measuredLine.inkRightExtentMm);
        const lineExceeds =
          !measuredLine.fitsLeftBound ||
          !measuredLine.fitsRightBound ||
          lineFitW > remainingMm + 1e-6;

        if (!placedWords.length && lineExceeds) {
          if (wrapOversizedAtom(queue, lineFitW, remainingMm)) {
            continue;
          }
          // Indivisible single character on empty line: never drop or loop; place once with explicit diagnostic
          const requiredWidthMm = Math.max(
            wordWidthMm,
            measuredLine.inkRightExtentMm - Math.min(0, measuredLine.inkLeftExtentMm)
          );
          const actualLeftEdge = wordStartXMm + measuredLine.inkLeftExtentMm;
          const actualRightEdge = wordStartXMm + measuredLine.inkRightExtentMm;
          const overflowMm = Math.max(
            0,
            actualRightEdge - hardRightMm,
            hardLeftMm - actualLeftEdge
          );
          if (overflowMm > 1e-4) {
            diagnostics.push({
              code: 'indivisible-char-overflow',
              pageNumber: currentPageNumber,
              side: currentGeo.side,
              scope: 'line',
              lineIndex: lineIdx,
              wordText: next.text,
              requiredWidthMm: Number(requiredWidthMm.toFixed(3)),
              availableWidthMm: Number(hardSpanMm.toFixed(3)),
              overflowMm: Number(overflowMm.toFixed(3)),
              reason: 'indivisible-char-wider-than-line',
              message: `Стр. ${currentPageNumber}: неделимый символ «${next.text}» (${requiredWidthMm.toFixed(1)} мм) шире рабочей строки (${hardSpanMm.toFixed(1)} мм)`,
            });
          }
        }
        if (lineExceeds && placedWords.length > 0) {
          // Try Russian syllabic hyphenation if enough space (> 14 mm)
          if (remainingMm >= 14 && next.style === 'normal') {
            const splitDynamics: WordHandDynamics = { ...wordDyn, crossedOutPrefix: undefined };
            const verifiedCandidates = new Map<
              string,
              { tokens: MatchedToken[]; plans?: TrajectoryTokenPlacement[] }
            >();
            const split = splitRussianWordForWidth(
              next.text,
              (candidate) => {
                const candidateTokens = matchWordToGlyphs(
                  candidate,
                  index,
                  new Map(lastUsedIdByKey),
                  () => 0.5
                );
                const candIsTraj =
                  enableCodexEngine &&
                  bank.useTrajectories !== false &&
                  candidateTokens.length > 0 &&
                  candidateTokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
                const candPlans = candIsTraj
                  ? sampleTrajectoryTokenPlans(
                      candidateTokens.length,
                      splitDynamics.inkOpacity,
                      createSeededRandom(seed ^ hashTextForSeed(candidate))
                    )
                  : undefined;
                const candMeasured = measureWordWithTrajectorySpacing({
                  tokens: candidateTokens,
                  bank,
                  enableCodexEngine,
                  xHeightMm: style.xHeightMm,
                  widthScale: lineDyn.effectiveWidthScale,
                  letterSpacing: style.letterSpacing,
                  lineStepMm,
                  spanStyle: next.style,
                  blockKind: block.kind,
                  inTableCell: false,
                  wordScale: splitDynamics.scaleJitter,
                  exactTiltDeg: splitDynamics.tiltDeg,
                  tokenPlans: candPlans,
                  minLeftOffsetMm: minWordInkLeftWorldMm - wordStartXMm,
                  maxWidthBudgetMm: remainingMm,
                  lockedChars,
                  measureFallbackTextWidthMm,
                });
                if (!candMeasured.fitsLeftBound || !candMeasured.fitsRightBound) return Infinity;
                const candFit = Math.max(candMeasured.widthMm, candMeasured.inkRightExtentMm);
                if (candFit <= remainingMm + 1e-6) {
                  verifiedCandidates.set(candidate, { tokens: candidateTokens, plans: candPlans });
                }
                return candFit;
              },
              remainingMm
            );

            if (split) {
              const [firstHalf, secondHalf] = split;
              const verified = verifiedCandidates.get(firstHalf);
              stats.hyphenatedWords++;
              queue.shift();
              queue.unshift({ text: secondHalf, style: next.style, isSpace: false });
              queue.unshift({
                text: firstHalf,
                style: next.style,
                isSpace: false,
                pinnedDynamics: splitDynamics,
                pinnedTokens: verified?.tokens,
                pinnedTokenPlans: verified?.plans,
              });
              continue;
            }
          }
          break; // Wrap to next line
        }

        queue.shift();
        let placedWordXMm = wordStartXMm;

        // Optional crossed-out false start right before the word — ONLY emit if BOTH
        // the crossed-out prefix (including strike overhang [-0.55, +0.65] mm) AND
        // the shifted main word fit strictly within [hardLeftMm, lineLimitRightMm]!
        if (
          !next.attachedToPrev &&
          wordDyn.crossedOutPrefix &&
          remainingMm > lineFitW + 16
        ) {
          const slipTokens = matchWordToGlyphs(
            wordDyn.crossedOutPrefix,
            index,
            lastUsedIdByKey,
            rng
          );
          const slipDynamics: WordHandDynamics = { ...wordDyn, crossedOutPrefix: undefined };
          const slipIsTraj =
            enableCodexEngine &&
            bank.useTrajectories !== false &&
            slipTokens.length > 0 &&
            slipTokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
          const slipTokenPlans = slipIsTraj
            ? sampleTrajectoryTokenPlans(slipTokens.length, slipDynamics.inkOpacity, rng)
            : undefined;
          const slipStartXMm = Math.max(
            wordStartXMm,
            minWordInkLeftWorldMm + STRIKE_LEFT_OVERHANG_MM
          );
          const slipRemMm = lineLimitRightMm - slipStartXMm;
          const slipBudgetMm = Math.max(0, slipRemMm - lineFitW - style.xHeightMm * 0.95);
          const slipMeasured = measureWordWithTrajectorySpacing({
            tokens: slipTokens,
            bank,
            enableCodexEngine,
            xHeightMm: style.xHeightMm,
            widthScale: lineDyn.effectiveWidthScale,
            letterSpacing: style.letterSpacing,
            lineStepMm,
            spanStyle: 'strike',
            blockKind: block.kind,
            inTableCell: false,
            wordScale: slipDynamics.scaleJitter,
            exactTiltDeg: slipDynamics.tiltDeg,
            tokenPlans: slipTokenPlans,
            minLeftOffsetMm: minWordInkLeftWorldMm - slipStartXMm,
            maxWidthBudgetMm: slipBudgetMm,
            lockedChars,
            measureFallbackTextWidthMm,
          });
          const slipWidth = slipMeasured.widthMm;
          const slipOuterRightMm = Math.max(slipWidth + STRIKE_RIGHT_OVERHANG_MM, slipMeasured.inkRightExtentMm);
          const postSlipStartXMm = Math.max(
            slipStartXMm + slipOuterRightMm + style.xHeightMm * 0.95,
            slipStartXMm + slipWidth + lineMinWordGapMm
          );
          const postSlipMinLeftWorldMm = Math.max(
            hardLeftMm,
            slipStartXMm + slipOuterRightMm + MIN_INK_TO_INK_GAP_MM
          );
          const postSlipRemMm = lineLimitRightMm - postSlipStartXMm;
          const postSlipMainMeasured = measureWordWithTrajectorySpacing({
            tokens: matchedTokens,
            bank,
            enableCodexEngine,
            xHeightMm: style.xHeightMm,
            widthScale: lineDyn.effectiveWidthScale,
            letterSpacing: style.letterSpacing,
            lineStepMm,
            spanStyle: next.style,
            blockKind: block.kind,
            inTableCell: false,
            wordScale: wordDyn.scaleJitter,
            exactTiltDeg: wordDyn.tiltDeg,
            tokenPlans: lineTokenPlans,
            minLeftOffsetMm: postSlipMinLeftWorldMm - postSlipStartXMm,
            maxWidthBudgetMm: postSlipRemMm,
            lockedChars,
            measureFallbackTextWidthMm,
          });

          if (
            slipMeasured.fitsLeftBound &&
            slipMeasured.fitsRightBound &&
            slipStartXMm + slipMeasured.inkLeftExtentMm >= minWordInkLeftWorldMm - 1e-6 &&
            slipStartXMm + slipOuterRightMm <= lineLimitRightMm + 1e-6 &&
            postSlipMainMeasured.fitsLeftBound &&
            postSlipMainMeasured.fitsRightBound &&
            postSlipStartXMm + postSlipMainMeasured.inkLeftExtentMm >= postSlipMinLeftWorldMm - 1e-6 &&
            Math.max(postSlipMainMeasured.widthMm, postSlipMainMeasured.inkRightExtentMm) <=
              postSlipRemMm + 1e-6
          ) {
            placedWords.push({
              text: wordDyn.crossedOutPrefix,
              style: 'strike',
              xMm: slipStartXMm,
              widthMm: slipWidth,
              inkLeftExtentMm: slipMeasured.inkLeftExtentMm,
              inkRightExtentMm: slipOuterRightMm,
              boundaryGuarantee: slipMeasured.boundaryGuarantee,
              tokens: slipMeasured.tokens,
              dynamics: slipDynamics,
              isSyntheticStrike: true,
              ...(slipMeasured.trajectoryPairShifts
                ? { trajectoryPairShifts: slipMeasured.trajectoryPairShifts }
                : {}),
              ...(slipMeasured.trajectoryTokenPlans
                ? { trajectoryTokenPlans: slipMeasured.trajectoryTokenPlans }
                : {}),
              ...(typeof slipMeasured.trajectoryBelowU === 'number'
                ? { trajectoryBelowU: slipMeasured.trajectoryBelowU }
                : {}),
              ...(slipMeasured.trajectoryUnresolvedConflict
                ? { trajectoryUnresolvedConflict: true }
                : {}),
              ...(slipMeasured.trajectoryRouteOverrides
                ? { trajectoryRouteOverrides: slipMeasured.trajectoryRouteOverrides }
                : {}),
              ...(slipMeasured.wordQualityDiagnostics
                ? { wordQualityDiagnostics: slipMeasured.wordQualityDiagnostics }
                : {}),
            });
            placedWordXMm = postSlipStartXMm;
            measuredLine = postSlipMainMeasured;
            wordWidthMm = postSlipMainMeasured.widthMm;
          } else {
            wordDyn.crossedOutPrefix = undefined;
          }
        }

        // Update coverage & realism stats
        const finalLineTokens = measuredLine.tokens;
        if (!next.attachedToPrev) stats.totalWords++;
        for (const t of finalLineTokens) {
          if (t.glyph) {
            stats.userGlyphTokens++;
            if (t.glyph.id?.startsWith('draw-')) stats.reconstructed.add(t.text);
            if (t.kind === 'word') stats.wholeWordsUsed++;
            else if (t.kind === 'ligature') stats.ligaturesUsed++;
          } else {
            stats.fallbackTokens++;
            stats.outsideBank.add(t.text);
          }
        }

        placedWords.push({
          text: next.text,
          style: next.style,
          xMm: placedWordXMm,
          widthMm: wordWidthMm,
          inkLeftExtentMm: measuredLine.inkLeftExtentMm,
          inkRightExtentMm: measuredLine.inkRightExtentMm,
          boundaryGuarantee: measuredLine.boundaryGuarantee,
          tokens: finalLineTokens,
          dynamics: wordDyn,
          attachedToPrev: next.attachedToPrev && placedWords.length > 0,
          ...(measuredLine.trajectoryPairShifts
            ? { trajectoryPairShifts: measuredLine.trajectoryPairShifts }
            : {}),
          ...(measuredLine.trajectoryTokenPlans
            ? { trajectoryTokenPlans: measuredLine.trajectoryTokenPlans }
            : {}),
          ...(typeof measuredLine.trajectoryBelowU === 'number'
            ? { trajectoryBelowU: measuredLine.trajectoryBelowU }
            : {}),
          ...(measuredLine.trajectoryUnresolvedConflict
            ? { trajectoryUnresolvedConflict: true }
            : {}),
          ...(typeof measuredLine.trajectoryContextSwaps === 'number'
            ? { trajectoryContextSwaps: measuredLine.trajectoryContextSwaps }
            : {}),
          ...(typeof measuredLine.trajectoryContextPlanEvals === 'number'
            ? { trajectoryContextPlanEvals: measuredLine.trajectoryContextPlanEvals }
            : {}),
          ...(typeof measuredLine.trajectoryFreshContextPlanEvals === 'number'
            ? { trajectoryFreshContextPlanEvals: measuredLine.trajectoryFreshContextPlanEvals }
            : {}),
          ...(measuredLine.trajectoryCacheHit ? { trajectoryCacheHit: true } : {}),
          ...(measuredLine.trajectoryRouteOverrides
            ? { trajectoryRouteOverrides: measuredLine.trajectoryRouteOverrides }
            : {}),
          ...(measuredLine.wordQualityDiagnostics
            ? { wordQualityDiagnostics: measuredLine.wordQualityDiagnostics }
            : {}),
        });
        prevWordAdvanceEndMm = placedWordXMm + wordWidthMm;
        prevWordInkRightEndMm = Math.max(
          prevWordAdvanceEndMm,
          placedWordXMm + measuredLine.inkRightExtentMm
        );
        cursorX = prevWordAdvanceEndMm;
      }

      currentLines.push({
        lineIndex: lineIdx,
        blockKind: block.kind,
        baselineYMm: paper.marginTopMm + lineIdx * lineStepMm,
        lineStepMm,
        leftXMm: lineStartMm,
        hardLeftMm,
        hardRightMm,
        maxRightMm: lineLimitRightMm,
        marker: isFirstLineOfBlock ? block.marker : undefined,
        marginNote: isFirstLineOfBlock ? block.marginNote : undefined,
        words: placedWords,
        dynamics: lineDyn,
      });

      isFirstLineOfBlock = false;
    }
  }

  if (currentLines.length > 0 || currentTables.length > 0 || pages.length === 0) {
    pushPage();
  }

  return { pages, diagnostics, stats };
}
