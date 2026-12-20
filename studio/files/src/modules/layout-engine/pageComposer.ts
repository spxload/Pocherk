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
import {
  optimizeWordTrajectorySpacing,
  type TrajectoryTokenPlacement,
} from '../ink-renderer/trajectorySpacing';

export interface PlacedWord {
  text: string;
  style: InlineSpanStyle;
  xMm: number;
  widthMm: number;
  /** Physical rightmost ink offset from xMm in mm (distinct from cursor advance widthMm) */
  inkRightExtentMm?: number;
  tokens: MatchedToken[];
  dynamics: WordHandDynamics;
  isSyntheticStrike?: boolean;
  /** True when directly attached to previous word without whitespace (e.g. H + _2 + O) */
  attachedToPrev?: boolean;
  /** Finalized per-token extra trajectory spacing in xHeight units (index 0 is always 0; saved even when all zeros) */
  trajectoryPairShifts?: number[];
  /** Finalized per-token deterministic placement jitter shared verbatim with sheetRenderer */
  trajectoryTokenPlans?: TrajectoryTokenPlacement[];
  /** Diagnostic flag when a loop/stroke collision could not be resolved within available width / locked forms */
  trajectoryUnresolvedConflict?: boolean;
}

export interface ComposedLine {
  lineIndex: number;
  blockKind: BlockKind;
  baselineYMm: number;
  leftXMm: number;
  /** Right layout boundary in mm used during line composition */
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

export interface ComposeResult {
  pages: ComposedPage[];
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

function estimateWordWidthMm(
  tokens: MatchedToken[],
  xHeightMm: number,
  widthScale: number,
  letterSpacing: number,
  spanStyle: InlineSpanStyle,
  blockKind: BlockKind,
  inTableCell = false
): number {
  const sizeFactor = getWordSizeFactor(spanStyle, blockKind, inTableCell);

  let width = 0;
  for (let i = 0; i < tokens.length; i++) {
    width += estimateTokenWidthMm(tokens[i], xHeightMm * sizeFactor, widthScale, letterSpacing);
    if (i < tokens.length - 1) {
      width += letterSpacing * xHeightMm * 0.42;
    }
  }
  return width;
}

interface MeasuredWordPlan {
  /** Cursor advance width in mm (used to advance cursorX for the next word) */
  widthMm: number;
  /** Physical rightmost ink edge from word origin in mm (used for right-margin fit checks) */
  inkRightExtentMm: number;
  /** True when the physical ink right edge fits within maxWidthBudgetMm */
  fitsRightBound: boolean;
  tokens: MatchedToken[];
  trajectoryPairShifts?: number[];
  trajectoryTokenPlans?: TrajectoryTokenPlacement[];
  trajectoryUnresolvedConflict?: boolean;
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
  wordScale?: number;
  exactTiltDeg?: number;
  tokenPlans?: TrajectoryTokenPlacement[];
  maxWidthBudgetMm?: number;
  maxTiltDeg?: number;
  lockedChars?: ReadonlySet<string>;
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
    wordScale = 1.0,
    exactTiltDeg,
    tokenPlans,
    maxWidthBudgetMm,
    maxTiltDeg,
    lockedChars,
  } = params;

  const baseWidthMm = estimateWordWidthMm(
    tokens,
    xHeightMm,
    widthScale,
    letterSpacing,
    spanStyle,
    blockKind,
    inTableCell
  );
  const baseFits =
    typeof maxWidthBudgetMm !== 'number' ||
    !Number.isFinite(maxWidthBudgetMm) ||
    baseWidthMm <= maxWidthBudgetMm + 1e-6;

  if (!enableCodexEngine || bank.useTrajectories === false || tokens.length === 0) {
    return {
      widthMm: baseWidthMm,
      inkRightExtentMm: baseWidthMm,
      fitsRightBound: baseFits,
      tokens,
    };
  }

  const allTrajectoriesSupported = tokens.every((t) => Boolean(t.glyph && supported(t.glyph)));
  if (!allTrajectoriesSupported) {
    return {
      widthMm: baseWidthMm,
      inkRightExtentMm: baseWidthMm,
      fitsRightBound: baseFits,
      tokens,
    };
  }

  const baseXHeightMm = xHeightMm * getWordSizeFactor(spanStyle, blockKind, inTableCell);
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
    maxRightExtentMm: maxWidthBudgetMm,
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

  return {
    widthMm: spacing.cursorAdvanceMm,
    inkRightExtentMm: spacing.renderedRightExtentMm,
    fitsRightBound: spacing.fitsRightBound,
    tokens: resolvedTokens,
    trajectoryPairShifts: spacing.shiftsXHeight,
    trajectoryTokenPlans: tokenPlans,
    ...(spacing.unresolvedConflict ? { trajectoryUnresolvedConflict: true } : {}),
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
  const blocks = parseConspectText(rawText);
  const index = buildGlyphIndex(bank.glyphs);
  const rng = createSeededRandom(seed);
  const lastUsedIdByKey = new Map<string, string>();
  const style = bank.style;

  const lineStepMm = Math.max(4.0, paper.lineStepMm * style.lineHeightMultiplier);
  const usableHeightMm = Math.max(40, paper.heightMm - paper.marginTopMm - paper.marginBottomMm);
  const maxLinesPerPage = Math.max(4, Math.floor(usableHeightMm / lineStepMm) + 1);

  const pages: ComposedPage[] = [];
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

  let currentPageNumber = 1;
  let currentGeo = getPageSideGeometry(currentPageNumber, paper);
  let currentLines: ComposedLine[] = [];
  let currentTables: ComposedTable[] = [];
  let nextLineSlot = 0;

  const pushPage = () => {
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

  /** Wraps cell spans cleanly inside a single table column box */
  const composeCellLines = (
    cellSpans: TextSpan[],
    cellLeftMm: number,
    cellWidthMm: number,
    firstBaselineYMm: number,
    cellLineStepMm: number,
    isHeader: boolean,
    baseLineIdx: number
  ): ComposedLine[] => {
    const atoms = tokenizeSpans(cellSpans);
    if (atoms.length === 0) return [];

    const padXMm = 1.9;
    const availW = Math.max(10, cellWidthMm - padXMm * 2);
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
      const startX = cellLeftMm + padXMm + lineDyn.leftJitterMm * 0.25;
      const cellMaxRightMm = Math.min(startX + availW, cellLeftMm + cellWidthMm - 1.0);
      const cellMinWordGapMm =
        cellXHeight * Math.max(0.55, style.wordSpacing * 0.58);
      let cursorX = startX;
      let prevWordAdvanceEndMm = -1;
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

        const wordStartXMm =
          prevWordAdvanceEndMm < 0
            ? cursorX
            : next.attachedToPrev
              ? prevWordAdvanceEndMm + 0.15
              : Math.max(cursorX, prevWordAdvanceEndMm + cellMinWordGapMm);
        const remMm = cellMaxRightMm - wordStartXMm;
        const xProg = Math.min(1, Math.max(0, (wordStartXMm - startX) / availW));
        const wordDyn = next.pinnedDynamics ?? computeWordDynamics(xProg, next.text, lineDyn, style, rng);
        // Keep table cells neat — disable accidental synthetic slips inside tight columns
        wordDyn.crossedOutPrefix = undefined;

        const matchedTokens =
          next.pinnedTokens ?? matchWordToGlyphs(next.text, index, lastUsedIdByKey, rng);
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
        const measuredCell = measureWordWithTrajectorySpacing({
          tokens: matchedTokens,
          bank,
          enableCodexEngine,
          xHeightMm: cellXHeight,
          widthScale: lineDyn.effectiveWidthScale,
          letterSpacing: style.letterSpacing,
          lineStepMm: 4.6,
          spanStyle: next.style,
          blockKind: cellBlockKind,
          inTableCell: true,
          wordScale: wordDyn.scaleJitter,
          exactTiltDeg: cellWordTiltDeg,
          tokenPlans: cellTokenPlans,
          maxWidthBudgetMm: remMm,
          lockedChars,
        });
        const wordW = measuredCell.widthMm;
        const cellFitW = Math.max(wordW, measuredCell.inkRightExtentMm);
        const cellExceeds = !measuredCell.fitsRightBound || cellFitW > remMm + 1e-6;

        if (!placedWords.length && cellExceeds && wrapOversizedAtom(queue, cellFitW, remMm)) {
          continue;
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
                const ct = matchWordToGlyphs(candidate, index, new Map(lastUsedIdByKey), () => 0.5);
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
                  lineStepMm: 4.6,
                  spanStyle: next.style,
                  blockKind: cellBlockKind,
                  inTableCell: true,
                  wordScale: splitDynamics.scaleJitter,
                  exactTiltDeg: cellWordTiltDeg,
                  tokenPlans: candPlans,
                  maxWidthBudgetMm: remMm,
                  lockedChars,
                });
                if (!candMeasured.fitsRightBound) return Infinity;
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
              stats.hyphenatedWords++;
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
        if (!next.attachedToPrev) stats.totalWords++;
        for (const t of finalCellTokens) {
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
          xMm: wordStartXMm,
          widthMm: wordW,
          inkRightExtentMm: measuredCell.inkRightExtentMm,
          tokens: finalCellTokens,
          dynamics: wordDyn,
          attachedToPrev: next.attachedToPrev && placedWords.length > 0,
          ...(measuredCell.trajectoryPairShifts
            ? { trajectoryPairShifts: measuredCell.trajectoryPairShifts }
            : {}),
          ...(measuredCell.trajectoryTokenPlans
            ? { trajectoryTokenPlans: measuredCell.trajectoryTokenPlans }
            : {}),
          ...(measuredCell.trajectoryUnresolvedConflict
            ? { trajectoryUnresolvedConflict: true }
            : {}),
        });
        prevWordAdvanceEndMm = wordStartXMm + wordW;
        cursorX = prevWordAdvanceEndMm;
      }

      outLines.push({
        lineIndex: baseLineIdx + localLine,
        blockKind: cellBlockKind,
        baselineYMm: firstBaselineYMm + localLine * cellLineStepMm,
        leftXMm: startX,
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
        currentLines.push({
          lineIndex: lineIdx,
          blockKind: 'blank',
          baselineYMm: paper.marginTopMm + lineIdx * lineStepMm,
          leftXMm: currentGeo.leftMarginMm,
          maxRightMm: paper.widthMm - currentGeo.rightMarginMm,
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
      let activeTableLeftMm = currentGeo.leftMarginMm + 0.5;
      let activeTableWidthMm = Math.max(
        40,
        paper.widthMm - currentGeo.leftMarginMm - currentGeo.rightMarginMm - 1.5
      );
      let activeColWidthsMm = computeTableColumnWidths(tableRowsData, activeTableWidthMm);
      let activeTableTopMm = paper.marginTopMm + nextLineSlot * lineStepMm - lineStepMm * 0.65;

      const flushActiveTable = () => {
        if (activeTableRows.length === 0) return;
        const totalH = activeTableRows.reduce((s, r) => s + r.heightMm, 0);
        currentTables.push({
          leftXMm: activeTableLeftMm,
          topYMm: activeTableTopMm,
          widthMm: activeTableWidthMm,
          heightMm: totalH,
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
      ): { composedRow: ComposedTableRow; slotsUsed: number } => {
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
            baseSlot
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

        const heightMm =
          cellTopPadMm +
          (maxCellLines - 1) * cellLineStepMm +
          style.xHeightMm * 1.25 +
          cellBottomPadMm;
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
        };
      };

      let cursorYMm = activeTableTopMm;

      for (let rIdx = 0; rIdx < tableRowsData.length; rIdx++) {
        const rowData = tableRowsData[rIdx];
        // Pre-layout row to measure its exact height before deciding page split
        let { composedRow, slotsUsed } = layoutSingleRow(rowData, rIdx, cursorYMm, nextLineSlot);

        const pageBottomLimitMm = paper.heightMm - paper.marginBottomMm + 1.5;
        if (
          cursorYMm + composedRow.heightMm > pageBottomLimitMm &&
          (activeTableRows.length > 0 || nextLineSlot > 0)
        ) {
          flushActiveTable();
          pushPage();

          // Recompute geometry for new page (front/back mirrored margins!)
          activeTableLeftMm = currentGeo.leftMarginMm + 0.5;
          activeTableWidthMm = Math.max(
            40,
            paper.widthMm - currentGeo.leftMarginMm - currentGeo.rightMarginMm - 1.5
          );
          activeColWidthsMm = computeTableColumnWidths(tableRowsData, activeTableWidthMm);
          activeTableTopMm = paper.marginTopMm - lineStepMm * 0.65;
          cursorYMm = activeTableTopMm;

          // Repeat table header row automatically on continued page
          if (headerRowData && rIdx > 0) {
            const rep = layoutSingleRow(headerRowData, 0, cursorYMm, nextLineSlot);
            activeTableRows.push(rep.composedRow);
            cursorYMm += rep.composedRow.heightMm;
            nextLineSlot += rep.slotsUsed;
          }

          const relaid = layoutSingleRow(rowData, rIdx, cursorYMm, nextLineSlot);
          composedRow = relaid.composedRow;
          slotsUsed = relaid.slotsUsed;
        }

        activeTableRows.push(composedRow);
        cursorYMm += composedRow.heightMm;
        nextLineSlot += slotsUsed;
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

      const lineStartMm = Math.max(
        4,
        currentGeo.leftMarginMm + indentMm + lineDyn.leftJitterMm
      );
      const maxLineRightMm =
        paper.widthMm - currentGeo.rightMarginMm + lineDyn.rightDriftMm;
      const availableWidthMm = Math.max(25, maxLineRightMm - lineStartMm);

      const lineLimitRightMm = lineStartMm + availableWidthMm;
      const lineMinWordGapMm =
        style.xHeightMm * Math.max(0.55, style.wordSpacing * 0.72);
      let cursorX = lineStartMm;
      let prevWordAdvanceEndMm = -1;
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

        const wordStartXMm =
          prevWordAdvanceEndMm < 0
            ? cursorX
            : next.attachedToPrev
              ? prevWordAdvanceEndMm + 0.15
              : Math.max(cursorX, prevWordAdvanceEndMm + lineMinWordGapMm);
        const remainingMm = lineLimitRightMm - wordStartXMm;
        const xProgress = Math.min(1, Math.max(0, (wordStartXMm - lineStartMm) / availableWidthMm));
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
          maxWidthBudgetMm: remainingMm,
          lockedChars,
        });
        let wordWidthMm = measuredLine.widthMm;
        const lineFitW = Math.max(wordWidthMm, measuredLine.inkRightExtentMm);
        const lineExceeds = !measuredLine.fitsRightBound || lineFitW > remainingMm + 1e-6;

        if (
          !placedWords.length &&
          lineExceeds &&
          wrapOversizedAtom(queue, lineFitW, remainingMm)
        ) {
          continue;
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
                  maxWidthBudgetMm: remainingMm,
                  lockedChars,
                });
                if (!candMeasured.fitsRightBound) return Infinity;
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
        // the crossed-out prefix AND the shifted main word fit strictly within lineLimitRightMm!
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
          const slipBudgetMm = Math.max(0, remainingMm - lineFitW - style.xHeightMm * 0.95);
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
            maxWidthBudgetMm: slipBudgetMm,
            lockedChars,
          });
          const slipWidth = slipMeasured.widthMm;
          const postSlipStartXMm = Math.max(
            wordStartXMm + slipWidth + style.xHeightMm * 0.95,
            wordStartXMm + slipWidth + lineMinWordGapMm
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
            maxWidthBudgetMm: postSlipRemMm,
            lockedChars,
          });

          if (
            slipMeasured.fitsRightBound &&
            postSlipMainMeasured.fitsRightBound &&
            Math.max(postSlipMainMeasured.widthMm, postSlipMainMeasured.inkRightExtentMm) <=
              postSlipRemMm + 1e-6
          ) {
            placedWords.push({
              text: wordDyn.crossedOutPrefix,
              style: 'strike',
              xMm: wordStartXMm,
              widthMm: slipWidth,
              inkRightExtentMm: slipMeasured.inkRightExtentMm,
              tokens: slipMeasured.tokens,
              dynamics: slipDynamics,
              isSyntheticStrike: true,
              ...(slipMeasured.trajectoryPairShifts
                ? { trajectoryPairShifts: slipMeasured.trajectoryPairShifts }
                : {}),
              ...(slipMeasured.trajectoryTokenPlans
                ? { trajectoryTokenPlans: slipMeasured.trajectoryTokenPlans }
                : {}),
              ...(slipMeasured.trajectoryUnresolvedConflict
                ? { trajectoryUnresolvedConflict: true }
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
          inkRightExtentMm: measuredLine.inkRightExtentMm,
          tokens: finalLineTokens,
          dynamics: wordDyn,
          attachedToPrev: next.attachedToPrev && placedWords.length > 0,
          ...(measuredLine.trajectoryPairShifts
            ? { trajectoryPairShifts: measuredLine.trajectoryPairShifts }
            : {}),
          ...(measuredLine.trajectoryTokenPlans
            ? { trajectoryTokenPlans: measuredLine.trajectoryTokenPlans }
            : {}),
          ...(measuredLine.trajectoryUnresolvedConflict
            ? { trajectoryUnresolvedConflict: true }
            : {}),
        });
        prevWordAdvanceEndMm = placedWordXMm + wordWidthMm;
        cursorX = prevWordAdvanceEndMm;
      }

      currentLines.push({
        lineIndex: lineIdx,
        blockKind: block.kind,
        baselineYMm: paper.marginTopMm + lineIdx * lineStepMm,
        leftXMm: lineStartMm,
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

  return { pages, stats };
}
