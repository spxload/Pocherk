import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import type { ComposedLine, PlacedWord } from '../layout-engine/pageComposer';
import { supported } from './penMotion.js';
import { planTrajectoryRoute, type RoutePlanOverrides } from './trajectoryRoute';
import {
  classifyGlyphDescender,
  computeNaturalBelowU,
  getCompatibleTrajectoryAlternatives,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
  segmentToSegmentClosest,
} from './trajectorySpacing';
import {
  inspectRoutedWordQuality,
  isQualityRepairAcceptanceSafe,
  type WordQualityInspection,
} from './wordQualityCheck';

const MAX_INTERLINE_ALT_EVALS = 16;
const INTERLINE_CLEARANCE_MM = 0.16;

export const STRIKE_LEFT_OVERHANG_MM = 0.55;
export const STRIKE_RIGHT_OVERHANG_MM = 0.65;

export interface InterlineConflictRecord {
  lineIndex: number;
  wordIndex: number;
  wordText: string;
  reason: 'next-line-overlap' | 'bottom-edge-overflow';
  maxOverlapMm: number;
  nextLineOverlapMm: number;
  bottomOverflowMm: number;
  naturalDropMm: number;
}

interface WorldSegmentMm {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  rMm: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface WorldWordGeometryMm {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  maxDropFromBaselineMm: number;
  /** Per-token descender segments below baseline (empty for tokens without lower loops) */
  tokenDescenderSegments: WorldSegmentMm[][];
  /** Per-token all stroke segments (used for bottom-edge overflow & upward collision checks) */
  tokenAllSegments: WorldSegmentMm[][];
  /** All stroke segments (for being tested as a neighboring-line target) */
  allSegments: WorldSegmentMm[];
  /** Fallback conservative bounding box when word is PNG/font rather than trajectory */
  fallbackRect?: { minX: number; maxX: number; minY: number; maxY: number };
}

function getLineWordSizeFactor(word: PlacedWord, line: ComposedLine, inTableCell: boolean): number {
  return !inTableCell && line.blockKind === 'heading1'
    ? 1.18
    : !inTableCell && line.blockKind === 'heading2'
      ? 1.08
      : word.style === 'sup' || word.style === 'sub'
        ? 0.68
        : 1.0;
}

function getWordBaselineMm(
  word: PlacedWord,
  line: ComposedLine,
  baseXHeightMm: number,
  inTableCell: boolean
): number {
  const lineSlopeRad = (line.dynamics.lineSlopeDeg * Math.PI) / 180;
  const slopeDeltaMm = (word.xMm - line.leftXMm) * Math.sin(lineSlopeRad);
  const supSubShiftMm =
    word.style === 'sup'
      ? -baseXHeightMm * 0.56
      : word.style === 'sub'
        ? baseXHeightMm * 0.34
        : 0;
  return (
    line.baselineYMm +
    slopeDeltaMm +
    word.dynamics.baselineOffsetMm * (inTableCell ? 0.55 : 1.0) +
    supSubShiftMm
  );
}

function isTrajectoryWord(word: PlacedWord, bank: HandwritingBank): boolean {
  return (
    bank.useTrajectories !== false &&
    word.tokens.length > 0 &&
    word.tokens.every((t) => Boolean(t.glyph && supported(t.glyph)))
  );
}

/**
 * Projects a composed word into exact page millimeter coordinates matching sheetRenderer.ts
 * (real xHeight, word scale, per-token plans, word tilt, line slope, baseline wave, and pen radius).
 */
export function buildWordWorldGeometryMm(params: {
  word: PlacedWord;
  line: ComposedLine;
  bank: HandwritingBank;
  baseXHeightMm: number;
  lineStepMm: number;
  inTableCell: boolean;
  overrideGlyphs?: readonly GlyphSample[];
  overrideShifts?: readonly number[];
  overrideBelowU?: number;
  overrideRouteOverrides?: RoutePlanOverrides;
}): WorldWordGeometryMm {
  const {
    word,
    line,
    bank,
    baseXHeightMm,
    lineStepMm,
    inTableCell,
    overrideGlyphs,
    overrideShifts,
    overrideBelowU,
    overrideRouteOverrides,
  } = params;

  const effectiveLineStepMm = line.lineStepMm ?? lineStepMm;
  const sizeFactor = getLineWordSizeFactor(word, line, inTableCell);
  const wordBaselineMm = getWordBaselineMm(word, line, baseXHeightMm, inTableCell);
  const wordTiltDeg = word.dynamics.tiltDeg * (inTableCell ? 0.55 : 1.0);

  if (!overrideGlyphs && !isTrajectoryWord(word, bank)) {
    const effH = baseXHeightMm * sizeFactor * word.dynamics.scaleJitter;
    let ascMm = effH * 1.45;
    let descMm = effH * 0.45;
    for (const token of word.tokens) {
      const g = token.glyph;
      if (g && g.refXHeightPx > 0 && g.height > 0) {
        const scale = (effH * 1.015) / Math.max(8, g.refXHeightPx);
        const gAsc = g.height * g.baselineRatio * scale;
        const gDesc = g.height * (1 - g.baselineRatio) * scale;
        if (gAsc > ascMm) ascMm = gAsc;
        if (gDesc > descMm) descMm = gDesc;
      }
    }
    const tiltAbsRad = (Math.abs(wordTiltDeg) * Math.PI) / 180;
    const widthSpanMm = Math.max(word.widthMm, word.inkRightExtentMm ?? word.widthMm);
    const tiltExtraY = widthSpanMm * Math.sin(tiltAbsRad);
    const minX = word.xMm + (word.inkLeftExtentMm ?? 0);
    const maxX = word.xMm + widthSpanMm;
    const minY = wordBaselineMm - ascMm - tiltExtraY;
    const maxY = wordBaselineMm + descMm + tiltExtraY;
    return {
      minX,
      maxX,
      minY,
      maxY,
      maxDropFromBaselineMm: descMm + tiltExtraY,
      tokenDescenderSegments: [],
      tokenAllSegments: [],
      allSegments: [],
      fallbackRect: { minX, maxX, minY, maxY },
    };
  }

  const glyphs = overrideGlyphs ?? word.tokens.map((t) => t.glyph!);
  const shifts =
    overrideShifts ??
    (Array.isArray(word.trajectoryPairShifts) && word.trajectoryPairShifts.length === glyphs.length
      ? word.trajectoryPairShifts
      : new Array<number>(glyphs.length).fill(0));
  const belowU =
    overrideBelowU ??
    word.trajectoryBelowU ??
    computeNaturalBelowU(glyphs, word.trajectoryTokenPlans);

  const geom = placeTrajectoryWord({
    glyphs,
    shiftsXHeight: shifts,
    xHeightMm: baseXHeightMm * sizeFactor,
    widthScale: line.dynamics.effectiveWidthScale,
    letterSpacing: bank.style.letterSpacing,
    lineStepMm: effectiveLineStepMm,
    wordScale: word.dynamics.scaleJitter,
    tokenPlans: word.trajectoryTokenPlans,
    belowU,
  });

  const effectiveOverrides =
    overrideRouteOverrides !== undefined
      ? overrideRouteOverrides
      : overrideGlyphs
        ? undefined
        : word.trajectoryRouteOverrides;
  const route = planTrajectoryRoute(geom.placed, bank.style.cursiveJoin, effectiveOverrides);
  const thetaRad = (wordTiltDeg * Math.PI) / 180;
  const cosT = Math.cos(thetaRad);
  const sinT = Math.sin(thetaRad);
  const unitMm = geom.unitMm;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxDropMm = 0;

  const allSegments: WorldSegmentMm[] = [];
  const tokenDescenderSegments: WorldSegmentMm[][] = glyphs.map(() => []);
  const tokenAllSegments: WorldSegmentMm[][] = glyphs.map(() => []);

  const transformPt = (p: { x: number; y: number; r: number; a: number }) => {
    const lx = p.x * unitMm;
    const ly = p.y * unitMm;
    const rMm = p.r * unitMm;
    const wx = word.xMm + lx * cosT - ly * sinT;
    const wy = wordBaselineMm + lx * sinT + ly * cosT;
    return { x: wx, y: wy, rMm, localY: p.y, a: p.a };
  };

  const pushContour = (
    contour: readonly { x: number; y: number; r: number; a: number }[],
    tokenIdx: number | null
  ) => {
    let prev: ReturnType<typeof transformPt> | null = null;
    for (const rawP of contour) {
      const pt = transformPt(rawP);
      if (pt.a > 0) {
        if (pt.x - pt.rMm < minX) minX = pt.x - pt.rMm;
        if (pt.x + pt.rMm > maxX) maxX = pt.x + pt.rMm;
        if (pt.y - pt.rMm < minY) minY = pt.y - pt.rMm;
        if (pt.y + pt.rMm > maxY) maxY = pt.y + pt.rMm;
        if (pt.y + pt.rMm - wordBaselineMm > maxDropMm) {
          maxDropMm = pt.y + pt.rMm - wordBaselineMm;
        }
      }
      if (prev && (prev.a > 0 || pt.a > 0)) {
        const segR = Math.max(prev.rMm, pt.rMm);
        const seg: WorldSegmentMm = {
          x0: prev.x,
          y0: prev.y,
          x1: pt.x,
          y1: pt.y,
          rMm: segR,
          minX: Math.min(prev.x, pt.x) - segR,
          maxX: Math.max(prev.x, pt.x) + segR,
          minY: Math.min(prev.y, pt.y) - segR,
          maxY: Math.max(prev.y, pt.y) + segR,
        };
        allSegments.push(seg);
        if (tokenIdx !== null) {
          tokenAllSegments[tokenIdx].push(seg);
          if (prev.localY > 2.5 || pt.localY > 2.5) {
            tokenDescenderSegments[tokenIdx].push(seg);
          }
        }
      }
      prev = pt;
    }
  };

  for (let tIdx = 0; tIdx < geom.placed.length; tIdx++) {
    for (const contour of geom.placed[tIdx].paths) {
      pushContour(contour, tIdx);
    }
  }
  for (const link of route.links) {
    if (link?.pts?.length) {
      pushContour(link.pts, null);
    }
  }

  return {
    minX: Number.isFinite(minX) ? minX : word.xMm,
    maxX: Number.isFinite(maxX) ? maxX : word.xMm + word.widthMm,
    minY: Number.isFinite(minY) ? minY : wordBaselineMm - baseXHeightMm,
    maxY: Number.isFinite(maxY) ? maxY : wordBaselineMm,
    maxDropFromBaselineMm: maxDropMm,
    tokenDescenderSegments,
    tokenAllSegments,
    allSegments,
  };
}

function measureSegmentOverlapAgainstTarget(
  seg: WorldSegmentMm,
  target: WorldWordGeometryMm
): number {
  if (
    seg.maxX + INTERLINE_CLEARANCE_MM < target.minX ||
    seg.minX - INTERLINE_CLEARANCE_MM > target.maxX ||
    seg.maxY + INTERLINE_CLEARANCE_MM < target.minY ||
    seg.minY - INTERLINE_CLEARANCE_MM > target.maxY
  ) {
    return 0;
  }

  if (target.fallbackRect) {
    const r = target.fallbackRect;
    const xOverlap = seg.maxX >= r.minX && seg.minX <= r.maxX;
    if (!xOverlap) return 0;
    const depth = Math.min(seg.maxY - r.minY, r.maxY - seg.minY) + INTERLINE_CLEARANCE_MM;
    return depth > 0 ? depth : 0;
  }

  let worstOverlap = 0;
  for (const tSeg of target.allSegments) {
    if (
      seg.maxX + INTERLINE_CLEARANCE_MM < tSeg.minX ||
      seg.minX - INTERLINE_CLEARANCE_MM > tSeg.maxX ||
      seg.maxY + INTERLINE_CLEARANCE_MM < tSeg.minY ||
      seg.minY - INTERLINE_CLEARANCE_MM > tSeg.maxY
    ) {
      continue;
    }
    const { dist } = segmentToSegmentClosest(
      { x: seg.x0, y: seg.y0 },
      { x: seg.x1, y: seg.y1 },
      { x: tSeg.x0, y: tSeg.y0 },
      { x: tSeg.x1, y: tSeg.y1 }
    );
    const required = seg.rMm + tSeg.rMm + INTERLINE_CLEARANCE_MM;
    if (dist < required) {
      const ov = required - dist;
      if (ov > worstOverlap) worstOverlap = ov;
    }
  }
  return worstOverlap;
}

function measureWordOverlapAgainstTargets(
  geom: WorldWordGeometryMm,
  targets: readonly WorldWordGeometryMm[]
): number {
  if (targets.length === 0) return 0;
  let worst = 0;
  for (const seg of geom.allSegments) {
    for (const target of targets) {
      const ov = measureSegmentOverlapAgainstTarget(seg, target);
      if (ov > worst) worst = ov;
    }
  }
  return worst;
}

interface InterlineEvalResult {
  collidingTokenIndices: number[];
  maxOverlapMm: number;
  nextLineOverlapMm: number;
  bottomOverflowMm: number;
  reason: 'none' | 'next-line-overlap' | 'bottom-edge-overflow';
}

function evaluateInterlineGeometry(
  geom: WorldWordGeometryMm,
  lowerLineTargets: readonly WorldWordGeometryMm[],
  containerBottomMm: number
): InterlineEvalResult {
  const colliding = new Set<number>();
  let nextLineOverlapMm = 0;
  let bottomOverflowMm = 0;

  for (let tIdx = 0; tIdx < geom.tokenAllSegments.length; tIdx++) {
    const allSegs = geom.tokenAllSegments[tIdx];
    if (Number.isFinite(containerBottomMm)) {
      for (const seg of allSegs) {
        if (seg.maxY > containerBottomMm + 0.02) {
          const ov = seg.maxY - containerBottomMm;
          if (ov > bottomOverflowMm) bottomOverflowMm = ov;
          colliding.add(tIdx);
        }
      }
    }

    const descSegs = geom.tokenDescenderSegments[tIdx];
    if (descSegs && descSegs.length > 0) {
      for (const seg of descSegs) {
        for (const target of lowerLineTargets) {
          const ov = measureSegmentOverlapAgainstTarget(seg, target);
          if (ov > 0) {
            if (ov > nextLineOverlapMm) nextLineOverlapMm = ov;
            colliding.add(tIdx);
          }
        }
      }
    }
  }

  const reason =
    bottomOverflowMm > 0
      ? 'bottom-edge-overflow'
      : nextLineOverlapMm > 0
        ? 'next-line-overlap'
        : 'none';

  return {
    collidingTokenIndices: [...colliding].sort((a, b) => a - b),
    maxOverlapMm: Math.max(nextLineOverlapMm, bottomOverflowMm),
    nextLineOverlapMm,
    bottomOverflowMm,
    reason,
  };
}

function glyphDescenderSpanPx(g: GlyphSample): number {
  if (!g.penPaths?.length) return Math.max(0, g.height * (1 - g.baselineRatio));
  const base4 = g.height * g.baselineRatio * 4;
  let maxBelow4 = 0;
  for (const s of g.penPaths) {
    for (const p of s) {
      if (p[3] <= 0) continue;
      const below4 = p[1] + p[2] - base4;
      if (below4 > maxBelow4) maxBelow4 = below4;
    }
  }
  return maxBelow4 / 4;
}

/**
 * Single-pass interline lower-loop resolver for a sequence of composed lines (page body or table cell).
 *
 * - Preserves 100% natural lower-loop proportions (bottom === 1) whenever vertical space is free
 *   (last line, horizontal empty gap below, or sufficient line step like 10 mm).
 * - Checks against ALL lower lines whose vertical and horizontal ranges overlap (including k + 2
 *   across an empty horizontal gap on k + 1) using per-line Y envelopes to avoid O(N^2) scans.
 * - On conflict, first searches compact compatible unlocked alternatives (preserving lockedChars,
 *   exact case, position, physical horizontal margins including strikethrough overhangs, same-line
 *   neighbor clearance, ligatures, and upward clearance against already-processed upper lines).
 * - If unresolvable, keeps the original natural form intact (never squashing/cropping the loop
 *   separately or changing lineStepMm) and returns explicit conflict diagnostics separating
 *   neighbor-line touches from output-bounds bottom overflow.
 */
export function resolveInterlineLoopsForLines(params: {
  lines: ComposedLine[];
  bank: HandwritingBank;
  enableCodexEngine: boolean;
  baseXHeightMm: number;
  lineStepMm: number;
  inTableCell: boolean;
  containerBottomMm: number;
  hardLeftMm: number;
  hardRightMm: number;
  minWordGapMm: number;
  lockedChars?: ReadonlySet<string>;
}): InterlineConflictRecord[] {
  const {
    lines,
    bank,
    enableCodexEngine,
    baseXHeightMm,
    lineStepMm,
    inTableCell,
    containerBottomMm,
    hardLeftMm,
    hardRightMm,
    minWordGapMm,
    lockedChars,
  } = params;

  if (!enableCodexEngine || bank.useTrajectories === false || lines.length === 0) {
    return [];
  }

  // Pre-build world-space geometry for every line once (at natural belowU for trajectory words)
  const lineGeoms: WorldWordGeometryMm[][] = lines.map((line) =>
    line.words.map((word) => {
      if (isTrajectoryWord(word, bank)) {
        const glyphs = word.tokens.map((t) => t.glyph!);
        const naturalBelowU = computeNaturalBelowU(glyphs, word.trajectoryTokenPlans);
        word.trajectoryBelowU = naturalBelowU;
        return buildWordWorldGeometryMm({
          word,
          line,
          bank,
          baseXHeightMm,
          lineStepMm: line.lineStepMm ?? lineStepMm,
          inTableCell,
          overrideBelowU: naturalBelowU,
        });
      }
      return buildWordWorldGeometryMm({
        word,
        line,
        bank,
        baseXHeightMm,
        lineStepMm: line.lineStepMm ?? lineStepMm,
        inTableCell,
      });
    })
  );

  // Per-line Y envelopes for fast bounded multi-line downward (k+1, k+2...) and upward (k-1, k-2...) checks
  const lineMinY = new Array<number>(lines.length).fill(Infinity);
  const lineMaxY = new Array<number>(lines.length).fill(-Infinity);
  const recomputeLineEnvelope = (idx: number) => {
    let minY = Infinity;
    let maxY = -Infinity;
    for (const g of lineGeoms[idx]) {
      if (g.minY < minY) minY = g.minY;
      if (g.maxY > maxY) maxY = g.maxY;
    }
    lineMinY[idx] = minY;
    lineMaxY[idx] = maxY;
  };
  for (let i = 0; i < lines.length; i++) {
    recomputeLineEnvelope(i);
  }

  const verticalScanHorizonMm = Math.max(lineStepMm * 2.5, baseXHeightMm * 4.5);

  const collectLowerTargets = (lineIdx: number, geom: WorldWordGeometryMm): WorldWordGeometryMm[] => {
    const targets: WorldWordGeometryMm[] = [];
    for (let j = lineIdx + 1; j < lines.length; j++) {
      if (lines[j].baselineYMm > geom.maxY + verticalScanHorizonMm) break;
      if (lineMinY[j] > geom.maxY + INTERLINE_CLEARANCE_MM) continue;
      for (const t of lineGeoms[j]) {
        if (
          t.minY <= geom.maxY + INTERLINE_CLEARANCE_MM &&
          t.maxY >= geom.minY - INTERLINE_CLEARANCE_MM &&
          t.maxX >= geom.minX - INTERLINE_CLEARANCE_MM &&
          t.minX <= geom.maxX + INTERLINE_CLEARANCE_MM
        ) {
          targets.push(t);
        }
      }
    }
    return targets;
  };

  const collectUpperTargets = (lineIdx: number, geom: WorldWordGeometryMm): WorldWordGeometryMm[] => {
    const targets: WorldWordGeometryMm[] = [];
    const curBaseline = lines[lineIdx].baselineYMm;
    for (let p = lineIdx - 1; p >= 0; p--) {
      if (curBaseline - lines[p].baselineYMm > verticalScanHorizonMm) break;
      if (lineMaxY[p] < geom.minY - INTERLINE_CLEARANCE_MM) continue;
      for (const t of lineGeoms[p]) {
        if (
          t.maxY >= geom.minY - INTERLINE_CLEARANCE_MM &&
          t.minY <= geom.maxY + INTERLINE_CLEARANCE_MM &&
          t.maxX >= geom.minX - INTERLINE_CLEARANCE_MM &&
          t.minX <= geom.maxX + INTERLINE_CLEARANCE_MM
        ) {
          targets.push(t);
        }
      }
    }
    return targets;
  };

  const conflicts: InterlineConflictRecord[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const effectiveLineStepMm = line.lineStepMm ?? lineStepMm;

    for (let wordIdx = 0; wordIdx < line.words.length; wordIdx++) {
      const word = line.words[wordIdx];
      if (!isTrajectoryWord(word, bank)) continue;

      const curGeom = lineGeoms[lineIdx][wordIdx];
      const hasAnyDescender = curGeom.tokenDescenderSegments.some((segs) => segs.length > 0);
      const overflowsBottom =
        Number.isFinite(containerBottomMm) && curGeom.maxY > containerBottomMm + 0.02;
      if (!hasAnyDescender && !overflowsBottom) continue;

      const overlappingTargets = collectLowerTargets(lineIdx, curGeom);
      const baseCheck = evaluateInterlineGeometry(curGeom, overlappingTargets, containerBottomMm);
      if (baseCheck.reason === 'none') {
        // Free vertical space (last line, horizontal gap, or 10mm step): keep 100% natural proportions!
        word.trajectoryInterlineConflict = false;
        continue;
      }

      // Conflict detected: first search for a compact compatible unlocked alternative
      const sizeFactor = getLineWordSizeFactor(word, line, inTableCell);
      const wordTiltDeg = word.dynamics.tiltDeg * (inTableCell ? 0.55 : 1.0);
      const strikeLeftExtra = word.style === 'strike' ? STRIKE_LEFT_OVERHANG_MM : 0;
      const strikeRightExtra = word.style === 'strike' ? STRIKE_RIGHT_OVERHANG_MM : 0;
      const lineRightLimit = Math.min(hardRightMm, line.maxRightMm ?? hardRightMm);
      const prevWordOnSameLine = wordIdx > 0 ? line.words[wordIdx - 1] : null;
      const nextWordOnSameLine = wordIdx + 1 < line.words.length ? line.words[wordIdx + 1] : null;
      const prevWordRightLimitMm = prevWordOnSameLine
        ? prevWordOnSameLine.xMm +
          Math.max(
            prevWordOnSameLine.widthMm,
            prevWordOnSameLine.inkRightExtentMm ?? prevWordOnSameLine.widthMm
          ) +
          (word.attachedToPrev ? 0.05 : 0.12)
        : hardLeftMm;
      const nextWordLeftLimitMm = nextWordOnSameLine
        ? nextWordOnSameLine.xMm +
          (nextWordOnSameLine.inkLeftExtentMm ?? 0) -
          (nextWordOnSameLine.attachedToPrev ? 0.05 : 0.12)
        : lineRightLimit;
      const maxAllowedAdvanceMm = nextWordOnSameLine
        ? Math.max(
            word.widthMm,
            nextWordOnSameLine.xMm -
              word.xMm -
              (nextWordOnSameLine.attachedToPrev ? 0.15 : minWordGapMm)
          )
        : lineRightLimit - word.xMm;
      const maxRightFromOriginMm = Math.min(lineRightLimit, nextWordLeftLimitMm) - word.xMm;
      const minLeftFromOriginMm = Math.max(hardLeftMm, prevWordRightLimitMm) - word.xMm;
      const effectiveMaxRightForTraj = Math.max(0, maxRightFromOriginMm - strikeRightExtra);
      const effectiveMinLeftForTraj = minLeftFromOriginMm + strikeLeftExtra;

      const origUpperTargets = collectUpperTargets(lineIdx, curGeom);
      const origUpwardOverlap = measureWordOverlapAgainstTargets(curGeom, origUpperTargets);

      const origGlyphs = word.tokens.map((t) => t.glyph!);
      const origShifts =
        Array.isArray(word.trajectoryPairShifts) && word.trajectoryPairShifts.length === origGlyphs.length
          ? word.trajectoryPairShifts
          : new Array<number>(origGlyphs.length).fill(0);
      const origIntraline = optimizeWordTrajectorySpacing({
        tokens: word.tokens,
        bank,
        enableCodexEngine: true,
        xHeightMm: baseXHeightMm * sizeFactor,
        widthScale: line.dynamics.effectiveWidthScale,
        letterSpacing: bank.style.letterSpacing,
        lineStepMm: effectiveLineStepMm,
        wordScale: word.dynamics.scaleJitter,
        tokenPlans: word.trajectoryTokenPlans,
        belowU: word.trajectoryBelowU,
        maxRightExtentMm: effectiveMaxRightForTraj,
        minLeftOffsetMm: effectiveMinLeftForTraj,
        exactTiltDeg: wordTiltDeg,
        lockedChars,
        disableContextualSwaps: true,
      });

      let bestGlyphs = origGlyphs.slice();
      let bestShifts = origShifts.slice();
      let bestBelowU = word.trajectoryBelowU ?? computeNaturalBelowU(origGlyphs, word.trajectoryTokenPlans);
      let bestGeom = curGeom;
      let bestCheck: InterlineEvalResult = baseCheck;
      let bestResolved = false;
      let bestAdvanceMm = word.widthMm;
      let bestLeftMm = word.inkLeftExtentMm ?? -strikeLeftExtra;
      let bestRightMm = word.inkRightExtentMm ?? word.widthMm + strikeRightExtra;
      let bestUnresolvedIntra = Boolean(word.trajectoryUnresolvedConflict);
      let bestRouteOverrides = word.trajectoryRouteOverrides;
      let bestQualityDiagnostics = word.wordQualityDiagnostics;
      let evalCount = 0;

      const inspectWordState = (
        gs: readonly GlyphSample[],
        sh: readonly number[],
        bU: number | undefined,
        rOverrides: RoutePlanOverrides | undefined
      ): WordQualityInspection | null => {
        if (gs.length < 2 || bank.style.cursiveJoin <= 0.05) return null;
        const gPlaced = placeTrajectoryWord({
          glyphs: gs,
          shiftsXHeight: sh,
          xHeightMm: baseXHeightMm * sizeFactor,
          widthScale: line.dynamics.effectiveWidthScale,
          letterSpacing: bank.style.letterSpacing,
          lineStepMm: effectiveLineStepMm,
          wordScale: word.dynamics.scaleJitter,
          tokenPlans: word.trajectoryTokenPlans,
          belowU: bU,
        });
        const rPlan = planTrajectoryRoute(gPlaced.placed, bank.style.cursiveJoin, rOverrides);
        const oTails = gs.map((g) => {
          const d = classifyGlyphDescender(g);
          return d.reliable && d.kind === 'open-tail';
        });
        return inspectRoutedWordQuality({
          placed: gPlaced.placed,
          route: rPlan,
          cursiveJoin: bank.style.cursiveJoin,
          openTailFlags: oTails,
          forcedLiftPairs: rOverrides?.forcedLiftPairs,
        });
      };

      const origQualityInspection = inspectWordState(
        origGlyphs,
        origShifts,
        word.trajectoryBelowU,
        word.trajectoryRouteOverrides
      );
      let bestQualityInspection = origQualityInspection;

      for (let round = 0; round < 2 && !bestResolved && evalCount < MAX_INTERLINE_ALT_EVALS; round++) {
        let roundImproved = false;

        for (const tIdx of bestCheck.collidingTokenIndices) {
          if (evalCount >= MAX_INTERLINE_ALT_EVALS) break;
          const tok = word.tokens[tIdx];
          const curGlyph = bestGlyphs[tIdx];
          if (!tok || tok.kind !== 'char' || curGlyph.kind !== 'char') continue;

          const alts = getCompatibleTrajectoryAlternatives(bank, tok, curGlyph, lockedChars, 8)
            .slice()
            .sort((a, b) => glyphDescenderSpanPx(a) - glyphDescenderSpanPx(b));

          for (const alt of alts) {
            if (evalCount >= MAX_INTERLINE_ALT_EVALS) break;
            evalCount++;

            const candGlyphs = bestGlyphs.slice();
            candGlyphs[tIdx] = alt;
            const candTokens: MatchedToken[] = word.tokens.map((t, i) => ({
              ...t,
              glyph: candGlyphs[i],
            }));
            const candBelowU = computeNaturalBelowU(candGlyphs, word.trajectoryTokenPlans);

            const candIntra = optimizeWordTrajectorySpacing({
              tokens: candTokens,
              bank,
              enableCodexEngine: true,
              xHeightMm: baseXHeightMm * sizeFactor,
              widthScale: line.dynamics.effectiveWidthScale,
              letterSpacing: bank.style.letterSpacing,
              lineStepMm: effectiveLineStepMm,
              wordScale: word.dynamics.scaleJitter,
              tokenPlans: word.trajectoryTokenPlans,
              belowU: candBelowU,
              maxRightExtentMm: effectiveMaxRightForTraj,
              minLeftOffsetMm: effectiveMinLeftForTraj,
              exactTiltDeg: wordTiltDeg,
              lockedChars,
              disableContextualSwaps: true,
            });

            const candInkLeftMm = Math.min(candIntra.renderedLeftExtentMm, -strikeLeftExtra);
            const candInkRightMm = Math.max(
              candIntra.renderedRightExtentMm,
              candIntra.cursorAdvanceMm + strikeRightExtra
            );

            // Reject if it violates horizontal margins (including strikethrough overhang),
            // pushes into same-line neighbors, or introduces intraline conflicts
            if (!candIntra.fitsRightBound || !candIntra.fitsLeftBound) continue;
            if (candInkLeftMm < minLeftFromOriginMm - 1e-6) continue;
            if (candInkRightMm > maxRightFromOriginMm + 1e-6) continue;
            if (candIntra.cursorAdvanceMm > maxAllowedAdvanceMm + 0.02) continue;
            if (candIntra.finalLoopIntersections > origIntraline.finalLoopIntersections) continue;
            if (candIntra.finalDescenderCollision > origIntraline.finalDescenderCollision + 0.05) {
              continue;
            }
            if (candIntra.finalCollisionScore > origIntraline.finalCollisionScore + 0.05) {
              continue;
            }

            const candFinalBelowU =
              candIntra.replacedTokenIndices.length > 0
                ? computeNaturalBelowU(candIntra.resolvedGlyphs, word.trajectoryTokenPlans)
                : candBelowU;

            const candWorld = buildWordWorldGeometryMm({
              word,
              line,
              bank,
              baseXHeightMm,
              lineStepMm: effectiveLineStepMm,
              inTableCell,
              overrideGlyphs: candIntra.resolvedGlyphs,
              overrideShifts: candIntra.shiftsXHeight,
              overrideBelowU: candFinalBelowU,
              overrideRouteOverrides: candIntra.routeOverrides,
            });

            // Never introduce or worsen a collision upward into already-processed upper lines!
            const candUpperTargets = collectUpperTargets(lineIdx, candWorld);
            const candUpwardOverlap = measureWordOverlapAgainstTargets(candWorld, candUpperTargets);
            if (candUpwardOverlap > origUpwardOverlap + 0.02) {
              continue;
            }

            // Never accept an interline swap that introduces a new severe word-level defect,
            // creates an unwanted-break, or loses a clean/confident link on an unaffected seam (№17)
            const origDefectCount = origIntraline.qualityDiagnostics?.defectCountAfter ?? 0;
            const candDefectCount = candIntra.qualityDiagnostics?.defectCountAfter ?? 0;
            if (candDefectCount > origDefectCount) {
              continue;
            }
            const candQualityInspection = origQualityInspection
              ? inspectWordState(
                  candIntra.resolvedGlyphs,
                  candIntra.shiftsXHeight,
                  candFinalBelowU,
                  candIntra.routeOverrides
                )
              : null;
            if (origQualityInspection && bestQualityInspection && candQualityInspection) {
              const affectedPairs = new Set<number>();
              if (tIdx > 0) affectedPairs.add(tIdx - 1);
              if (tIdx < candIntra.resolvedGlyphs.length - 1) affectedPairs.add(tIdx);
              if (
                !isQualityRepairAcceptanceSafe({
                  baseline: origQualityInspection,
                  incumbent: bestQualityInspection,
                  candidate: candQualityInspection,
                  allowedModifiedPairs: affectedPairs,
                  requireImprovement: false,
                })
              ) {
                continue;
              }
            }

            const candTargets = collectLowerTargets(lineIdx, candWorld);
            const candCheck = evaluateInterlineGeometry(candWorld, candTargets, containerBottomMm);

            const strictlyBetter =
              (candCheck.reason === 'none' && !bestResolved) ||
              (candCheck.bottomOverflowMm < bestCheck.bottomOverflowMm - 0.05 &&
                candCheck.nextLineOverlapMm <= bestCheck.nextLineOverlapMm + 0.02) ||
              (candCheck.collidingTokenIndices.length < bestCheck.collidingTokenIndices.length &&
                candCheck.maxOverlapMm <= bestCheck.maxOverlapMm + 0.02 &&
                candCheck.bottomOverflowMm <= bestCheck.bottomOverflowMm + 0.02) ||
              (candCheck.maxOverlapMm < bestCheck.maxOverlapMm - 0.08 &&
                candCheck.bottomOverflowMm <= bestCheck.bottomOverflowMm + 0.02);

            if (strictlyBetter) {
              bestGlyphs = candIntra.resolvedGlyphs.slice();
              bestShifts = candIntra.shiftsXHeight.slice();
              bestBelowU = candFinalBelowU;
              bestGeom = candWorld;
              bestCheck = candCheck;
              bestResolved = candCheck.reason === 'none';
              bestAdvanceMm = candIntra.cursorAdvanceMm;
              bestLeftMm = candInkLeftMm;
              bestRightMm = candInkRightMm;
              bestUnresolvedIntra = candIntra.unresolvedConflict;
              bestRouteOverrides = candIntra.routeOverrides;
              bestQualityDiagnostics = candIntra.qualityDiagnostics;
              if (candQualityInspection) bestQualityInspection = candQualityInspection;
              roundImproved = true;
              if (bestResolved) break;
            }
          }
          if (bestResolved) break;
        }
        if (!roundImproved) break;
      }

      // Apply finalized decision (either compact compatible replacement or preserved natural form)
      word.tokens = word.tokens.map((t, i) => ({ ...t, glyph: bestGlyphs[i] }));
      word.trajectoryPairShifts = bestShifts;
      word.trajectoryBelowU = bestBelowU;
      word.trajectoryRouteOverrides = bestRouteOverrides;
      word.wordQualityDiagnostics = bestQualityDiagnostics;
      word.widthMm = bestAdvanceMm;
      word.inkLeftExtentMm = bestLeftMm;
      word.inkRightExtentMm = bestRightMm;
      lineGeoms[lineIdx][wordIdx] = bestGeom;
      recomputeLineEnvelope(lineIdx);

      if (!bestResolved && bestCheck.reason !== 'none') {
        // Honest residual conflict: keep natural form without separately squashing/cropping the loop
        word.trajectoryInterlineConflict = true;
        word.trajectoryUnresolvedConflict = true;
        conflicts.push({
          lineIndex: line.lineIndex,
          wordIndex: wordIdx,
          wordText: word.text,
          reason: bestCheck.reason,
          maxOverlapMm: Number(bestCheck.maxOverlapMm.toFixed(3)),
          nextLineOverlapMm: Number(bestCheck.nextLineOverlapMm.toFixed(3)),
          bottomOverflowMm: Number(bestCheck.bottomOverflowMm.toFixed(3)),
          naturalDropMm: Number(bestGeom.maxDropFromBaselineMm.toFixed(3)),
        });
      } else {
        word.trajectoryInterlineConflict = false;
        word.trajectoryUnresolvedConflict = bestUnresolvedIntra;
      }
    }
  }

  return conflicts;
}
