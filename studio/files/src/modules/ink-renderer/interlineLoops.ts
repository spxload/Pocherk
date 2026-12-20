import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import type { ComposedLine, PlacedWord } from '../layout-engine/pageComposer';
import { plan, supported } from './penMotion.js';
import {
  computeNaturalBelowU,
  getCompatibleTrajectoryAlternatives,
  optimizeWordTrajectorySpacing,
  placeTrajectoryWord,
  segmentToSegmentClosest,
} from './trajectorySpacing';

const MAX_INTERLINE_ALT_EVALS = 16;
const INTERLINE_CLEARANCE_MM = 0.16;

export interface InterlineConflictRecord {
  lineIndex: number;
  wordIndex: number;
  wordText: string;
  reason: 'next-line-overlap' | 'bottom-edge-overflow';
  maxOverlapMm: number;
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

interface WorldWordGeometryMm {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  maxDropFromBaselineMm: number;
  /** Per-token descender segments below baseline (empty for tokens without lower loops) */
  tokenDescenderSegments: WorldSegmentMm[][];
  /** All stroke segments (for being tested as a next-line target) */
  allSegments: WorldSegmentMm[];
  /** Fallback conservative bounding box when next-line word is PNG/font rather than trajectory */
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
  } = params;

  const sizeFactor = getLineWordSizeFactor(word, line, inTableCell);
  const wordBaselineMm = getWordBaselineMm(word, line, baseXHeightMm, inTableCell);
  const wordTiltDeg = word.dynamics.tiltDeg * (inTableCell ? 0.55 : 1.0);

  if (!overrideGlyphs && !isTrajectoryWord(word, bank)) {
    const effH = baseXHeightMm * sizeFactor * word.dynamics.scaleJitter;
    const ascMm = effH * 1.45;
    const descMm = effH * 0.45;
    const minX = word.xMm;
    const maxX = word.xMm + word.widthMm;
    const minY = wordBaselineMm - ascMm;
    const maxY = wordBaselineMm + descMm;
    return {
      minX,
      maxX,
      minY,
      maxY,
      maxDropFromBaselineMm: descMm,
      tokenDescenderSegments: [],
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
    lineStepMm,
    wordScale: word.dynamics.scaleJitter,
    tokenPlans: word.trajectoryTokenPlans,
    belowU,
  });

  const route = plan(geom.placed, bank.style.cursiveJoin);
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
        if (pt.y - wordBaselineMm > maxDropMm) {
          maxDropMm = pt.y - wordBaselineMm;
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
        if (tokenIdx !== null && (prev.localY > 2.5 || pt.localY > 2.5)) {
          tokenDescenderSegments[tokenIdx].push(seg);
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
    const depth = seg.maxY - r.minY + INTERLINE_CLEARANCE_MM;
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

interface InterlineEvalResult {
  collidingTokenIndices: number[];
  maxOverlapMm: number;
  bottomOverflowMm: number;
  reason: 'none' | 'next-line-overlap' | 'bottom-edge-overflow';
}

function evaluateInterlineGeometry(
  geom: WorldWordGeometryMm,
  nextLineTargets: readonly WorldWordGeometryMm[],
  containerBottomMm: number
): InterlineEvalResult {
  const colliding = new Set<number>();
  let maxOverlapMm = 0;
  let bottomOverflowMm = 0;

  for (let tIdx = 0; tIdx < geom.tokenDescenderSegments.length; tIdx++) {
    const segs = geom.tokenDescenderSegments[tIdx];
    if (segs.length === 0) continue;

    for (const seg of segs) {
      if (Number.isFinite(containerBottomMm) && seg.maxY > containerBottomMm + 0.02) {
        const ov = seg.maxY - containerBottomMm;
        if (ov > bottomOverflowMm) bottomOverflowMm = ov;
        colliding.add(tIdx);
      }
      for (const target of nextLineTargets) {
        const ov = measureSegmentOverlapAgainstTarget(seg, target);
        if (ov > 0) {
          if (ov > maxOverlapMm) maxOverlapMm = ov;
          colliding.add(tIdx);
        }
      }
    }
  }

  const reason =
    maxOverlapMm > 0
      ? 'next-line-overlap'
      : bottomOverflowMm > 0
        ? 'bottom-edge-overflow'
        : 'none';

  return {
    collidingTokenIndices: [...colliding].sort((a, b) => a - b),
    maxOverlapMm: Math.max(maxOverlapMm, bottomOverflowMm),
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
 * - Checks ONLY against horizontally overlapping words on the immediately following line (k + 1)
 *   and the container bottom edge, avoiding full-page pairwise O(N^2) comparisons.
 * - On conflict, first searches compact compatible unlocked alternatives (preserving lockedChars,
 *   exact case, position, physical horizontal margins, same-line neighbor clearance, and ligatures).
 * - If unresolvable, keeps the original natural form intact (never squashing/cropping the loop
 *   separately or changing lineStepMm) and returns explicit conflict diagnostics.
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
          lineStepMm,
          inTableCell,
          overrideBelowU: naturalBelowU,
        });
      }
      return buildWordWorldGeometryMm({
        word,
        line,
        bank,
        baseXHeightMm,
        lineStepMm,
        inTableCell,
      });
    })
  );

  const conflicts: InterlineConflictRecord[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const nextLineGeoms = lineIdx + 1 < lines.length ? lineGeoms[lineIdx + 1] : [];

    for (let wordIdx = 0; wordIdx < line.words.length; wordIdx++) {
      const word = line.words[wordIdx];
      if (!isTrajectoryWord(word, bank)) continue;

      const curGeom = lineGeoms[lineIdx][wordIdx];
      const hasAnyDescender = curGeom.tokenDescenderSegments.some((segs) => segs.length > 0);
      if (!hasAnyDescender) continue;

      // Filter next-line targets to horizontally overlapping words ONLY
      const overlappingTargets = nextLineGeoms.filter(
        (t) =>
          t.maxX >= curGeom.minX - INTERLINE_CLEARANCE_MM &&
          t.minX <= curGeom.maxX + INTERLINE_CLEARANCE_MM
      );

      const baseCheck = evaluateInterlineGeometry(curGeom, overlappingTargets, containerBottomMm);
      if (baseCheck.reason === 'none') {
        // Free vertical space (last line, horizontal gap, or 10mm step): keep 100% natural proportions!
        word.trajectoryInterlineConflict = false;
        continue;
      }

      // Conflict detected: first search for a compact compatible unlocked alternative
      const sizeFactor = getLineWordSizeFactor(word, line, inTableCell);
      const wordTiltDeg = word.dynamics.tiltDeg * (inTableCell ? 0.55 : 1.0);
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
        lineStepMm,
        wordScale: word.dynamics.scaleJitter,
        tokenPlans: word.trajectoryTokenPlans,
        belowU: word.trajectoryBelowU,
        maxRightExtentMm: maxRightFromOriginMm,
        minLeftOffsetMm: minLeftFromOriginMm,
        exactTiltDeg: wordTiltDeg,
        lockedChars,
      });

      let bestGlyphs = origGlyphs.slice();
      let bestShifts = origShifts.slice();
      let bestBelowU = word.trajectoryBelowU ?? computeNaturalBelowU(origGlyphs, word.trajectoryTokenPlans);
      let bestGeom = curGeom;
      let bestCheck: InterlineEvalResult = baseCheck;
      let bestResolved = false;
      let bestAdvanceMm = word.widthMm;
      let bestLeftMm = word.inkLeftExtentMm ?? 0;
      let bestRightMm = word.inkRightExtentMm ?? word.widthMm;
      let bestUnresolvedIntra = Boolean(word.trajectoryUnresolvedConflict);
      let evalCount = 0;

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
              lineStepMm,
              wordScale: word.dynamics.scaleJitter,
              tokenPlans: word.trajectoryTokenPlans,
              belowU: candBelowU,
              maxRightExtentMm: maxRightFromOriginMm,
              minLeftOffsetMm: minLeftFromOriginMm,
              exactTiltDeg: wordTiltDeg,
              lockedChars,
            });

            // Reject if it violates horizontal margins, pushes into same-line neighbors, or introduces intraline conflicts
            if (!candIntra.fitsRightBound || !candIntra.fitsLeftBound) continue;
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
              lineStepMm,
              inTableCell,
              overrideGlyphs: candIntra.resolvedGlyphs,
              overrideShifts: candIntra.shiftsXHeight,
              overrideBelowU: candFinalBelowU,
            });
            const candTargets = nextLineGeoms.filter(
              (t) =>
                t.maxX >= candWorld.minX - INTERLINE_CLEARANCE_MM &&
                t.minX <= candWorld.maxX + INTERLINE_CLEARANCE_MM
            );
            const candCheck = evaluateInterlineGeometry(candWorld, candTargets, containerBottomMm);

            const strictlyBetter =
              (candCheck.reason === 'none' && !bestResolved) ||
              (candCheck.collidingTokenIndices.length < bestCheck.collidingTokenIndices.length &&
                candCheck.maxOverlapMm <= bestCheck.maxOverlapMm + 0.02) ||
              candCheck.maxOverlapMm < bestCheck.maxOverlapMm - 0.08;

            if (strictlyBetter) {
              bestGlyphs = candIntra.resolvedGlyphs.slice();
              bestShifts = candIntra.shiftsXHeight.slice();
              bestBelowU = candFinalBelowU;
              bestGeom = candWorld;
              bestCheck = candCheck;
              bestResolved = candCheck.reason === 'none';
              bestAdvanceMm = candIntra.cursorAdvanceMm;
              bestLeftMm = candIntra.renderedLeftExtentMm;
              bestRightMm = candIntra.renderedRightExtentMm;
              bestUnresolvedIntra = candIntra.unresolvedConflict;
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
      word.widthMm = bestAdvanceMm;
      word.inkLeftExtentMm = bestLeftMm;
      word.inkRightExtentMm = bestRightMm;
      lineGeoms[lineIdx][wordIdx] = bestGeom;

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
