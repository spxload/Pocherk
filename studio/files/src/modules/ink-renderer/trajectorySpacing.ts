import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { place, plan, supported } from './penMotion.js';

export const TRAJECTORY_SHIFT_CANDIDATES = [0, 0.05, 0.1, 0.16] as const;

export interface WordTrajectorySpacingParams {
  tokens: readonly MatchedToken[];
  bank: HandwritingBank;
  enableCodexEngine: boolean;
  xHeightMm: number;
  widthScale: number;
  letterSpacing: number;
  lineStepMm: number;
  /** Optional upper bound on total extra width in xHeight units (e.g. tight cell / margin) */
  maxExtraXHeight?: number;
}

export interface WordTrajectorySpacingResult {
  shiftsXHeight: number[];
  totalExtraXHeight: number;
  baseCollisionScore: number;
  finalCollisionScore: number;
  baseDescenderCollision: number;
  finalDescenderCollision: number;
  basePlanCost: number;
  finalPlanCost: number;
  adjustedPairIndices: number[];
}

type PlacedTrajectoryGlyph = ReturnType<typeof place>;
type TrajectoryPoint = PlacedTrajectoryGlyph['main'][number];
interface PlannedLink {
  pts: TrajectoryPoint[];
  cost?: number;
  first?: number;
  last?: number;
  eligible?: boolean;
  sum?: number;
}
type PlannedRoute = Omit<ReturnType<typeof plan>, 'links'> & { links: PlannedLink[] };

interface PairConflictMetrics {
  collision: number;
  descenderCollision: number;
  crampedJoin: boolean;
}

const spacingCache = new WeakMap<HandwritingBank, Map<string, WordTrajectorySpacingResult>>();
const MAX_CACHE_ENTRIES_PER_BANK = 512;

function isPairEligibleForSpacing(
  left: PlacedTrajectoryGlyph,
  right: PlacedTrajectoryGlyph
): boolean {
  return left.letters > 0 && left.letters === right.letters && /^\p{Ll}/u.test(right.txt);
}

function sampleContour(pts: readonly TrajectoryPoint[]): readonly TrajectoryPoint[] {
  if (pts.length <= 48) return pts;
  const step = Math.ceil(pts.length / 48);
  const out: TrajectoryPoint[] = [];
  for (let i = 0; i < pts.length; i += step) {
    out.push(pts[i]);
  }
  const last = pts[pts.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

function contourBounds(paths: readonly TrajectoryPoint[][]) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR = 1.2;
  for (const contour of paths) {
    for (const p of contour) {
      if (p.a < 18) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.r > maxR) maxR = p.r;
    }
  }
  return { minX, maxX, minY, maxY, maxR };
}

function joinBandEdgeX(main: readonly TrajectoryPoint[], side: 'right' | 'left'): number {
  let edge = side === 'right' ? -Infinity : Infinity;
  for (const p of main) {
    if (p.a < 18 || p.y < -40 || p.y > 4) continue;
    if (side === 'right') {
      if (p.x > edge) edge = p.x;
    } else if (p.x < edge) {
      edge = p.x;
    }
  }
  return edge;
}

/**
 * Evaluates stroke-to-stroke overlap between two placed trajectory glyphs considering:
 * - stroke radius (thickness),
 * - ascenders / descenders (heavy penalty for colliding lower loops below baseline),
 * - secondary contours (diacritics, crossbars, detached loops),
 * - acceptable contact inside the active/facing join zone.
 */
export function measurePlacedPairConflict(
  left: PlacedTrajectoryGlyph,
  right: PlacedTrajectoryGlyph,
  link?: PlannedRoute['links'][number]
): PairConflictMetrics {
  const lb = contourBounds(left.paths);
  const rb = contourBounds(right.paths);
  if (
    !Number.isFinite(lb.maxX) ||
    !Number.isFinite(rb.minX) ||
    lb.maxX + lb.maxR + rb.maxR + 2.4 < rb.minX
  ) {
    return { collision: 0, descenderCollision: 0, crampedJoin: false };
  }

  const leftEdgeX = joinBandEdgeX(left.main, 'right');
  const rightEdgeX = joinBandEdgeX(right.main, 'left');
  const activeJoin = Boolean(link && link.pts.length > 0);
  const anchorA =
    activeJoin && link && typeof link.first === 'number' ? left.main[link.first] : null;
  const anchorB =
    activeJoin && link && typeof link.last === 'number' ? right.main[link.last] : null;

  let collision = 0;
  let descenderCollision = 0;

  for (let cL = 0; cL < left.paths.length; cL++) {
    const sL = sampleContour(left.paths[cL]);
    for (let cR = 0; cR < right.paths.length; cR++) {
      const sR = sampleContour(right.paths[cR]);
      const involvesSecondary = cL > 0 || cR > 0;

      for (let i = 0; i < sL.length; i++) {
        const p = sL[i];
        if (p.a < 18) continue;
        // Quick x-bound against whole right glyph
        if (p.x + p.r + rb.maxR + 2.0 < rb.minX) continue;

        for (let j = 0; j < sR.length; j++) {
          const q = sR[j];
          if (q.a < 18) continue;

          const radSum = Math.max(1.0, p.r) + Math.max(1.0, q.r);
          const dx = Math.abs(p.x - q.x);
          const dy = Math.abs(p.y - q.y);
          if (dx > radSum + 2.2 || dy > radSum + 2.2) continue;

          const d = Math.hypot(dx, dy);

          // 1. Secondary contours (crossbars, diacritics, extra loops) must never collide
          if (involvesSecondary) {
            const target = radSum + 1.1;
            if (d < target) {
              const pen = target - d;
              collision += pen * 2.4;
              if (p.y > 3 || q.y > 3) descenderCollision += pen * 2.4;
            }
            continue;
          }

          // 2. Descender / lower-loop zone (below baseline): never acceptable to overlap or tangle
          if (p.y > 3 || q.y > 3) {
            const target = radSum + 1.4;
            if (d < target) {
              const pen = target - d;
              const weighted = pen * 3.5;
              collision += weighted;
              descenderCollision += weighted;
            }
            continue;
          }

          // 3. Ascender / upper-loop zone
          if (p.y < -42 || q.y < -42) {
            const target = radSum + 0.9;
            if (d < target) {
              collision += (target - d) * 2.2;
            }
            continue;
          }

          // 4. Body / x-height zone: distinguish acceptable join-zone contact from unwanted intrusion
          if (anchorA && anchorB) {
            const nearA = Math.hypot(p.x - anchorA.x, p.y - anchorA.y) <= 5.5;
            const nearB = Math.hypot(q.x - anchorB.x, q.y - anchorB.y) <= 5.5;
            if (nearA && nearB && p.x <= q.x + radSum * 0.65) {
              continue;
            }
          }

          const onFacingEdges =
            Number.isFinite(leftEdgeX) &&
            Number.isFinite(rightEdgeX) &&
            leftEdgeX - p.x <= 4.0 &&
            q.x - rightEdgeX <= 4.0 &&
            p.x <= q.x + 1.0 &&
            d >= radSum * 0.45;
          if (onFacingEdges) {
            continue;
          }

          const target = radSum + 0.5;
          if (d < target) {
            collision += (target - d) * 2.0;
          }
        }
      }
    }
  }

  // Cramped join check (e.g. tight entry into 'л' or exit from 'у' blocking a smooth curve)
  let crampedJoin = false;
  if (
    isPairEligibleForSpacing(left, right) &&
    left.edges[1].length > 0 &&
    right.edges[0].length > 0 &&
    Number.isFinite(leftEdgeX) &&
    Number.isFinite(rightEdgeX)
  ) {
    const facingGap = rightEdgeX - leftEdgeX;
    if (!activeJoin && facingGap < 0.8) {
      crampedJoin = true;
    } else if (activeJoin && link && (link.cost ?? 0) > 12.5 && facingGap < 1.0) {
      crampedJoin = true;
    }
  }

  return { collision, descenderCollision, crampedJoin };
}

function placeWordWithShifts(
  glyphs: readonly GlyphSample[],
  shiftsXHeight: readonly number[],
  xHeightMm: number,
  widthScale: number,
  letterSpacing: number,
  lineStepMm: number
): PlacedTrajectoryGlyph[] {
  const stepRatio = lineStepMm / Math.max(1.5, xHeightMm);
  const aboveU = Math.max(68.8, stepRatio * 40 * 0.83);
  const belowU = Math.min(64.8, Math.max(34, stepRatio * 40 - 46.4));

  const placed: PlacedTrajectoryGlyph[] = [];
  let cursorU = 0;

  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (i > 0 && shiftsXHeight[i] > 0) {
      cursorU += shiftsXHeight[i] * 40 * widthScale;
    }
    const drawWU = g.width * widthScale;
    const lbU = (g.leftBearing ?? 0) * 40 * widthScale;
    const rbU = (g.rightBearing ?? 0) * 40 * widthScale;

    placed.push(place(g, cursorU + lbU, 0, widthScale, 1, 0, 1, aboveU, belowU));

    const isLast = i === glyphs.length - 1;
    const intraKernU = isLast ? 0 : letterSpacing * 40 * 0.58;
    const naturalAdvU = drawWU + lbU + rbU;
    cursorU += Math.max(40 * 0.2, naturalAdvU + intraKernU);
  }

  return placed;
}

function evaluateWordPlacement(
  placed: readonly PlacedTrajectoryGlyph[],
  cursiveJoin: number,
  shiftsXHeight: readonly number[]
): {
  route: PlannedRoute;
  collisionScore: number;
  descenderCollision: number;
  planCost: number;
  objective: number;
  pairConflicts: PairConflictMetrics[];
} {
  const route = plan(placed, cursiveJoin) as PlannedRoute;
  let collisionScore = 0;
  let descenderCollision = 0;
  const pairConflicts: PairConflictMetrics[] = [];

  for (let i = 1; i < placed.length; i++) {
    const link = route.links[i - 1];
    const metrics = measurePlacedPairConflict(placed[i - 1], placed[i], link);
    pairConflicts.push(metrics);
    collisionScore += metrics.collision;
    descenderCollision += metrics.descenderCollision;

    // Also guard against a long lower loop from i-2 reaching glyph i
    if (i >= 2) {
      const skipMetrics = measurePlacedPairConflict(placed[i - 2], placed[i]);
      if (skipMetrics.descenderCollision > 0) {
        collisionScore += skipMetrics.descenderCollision * 0.8;
        descenderCollision += skipMetrics.descenderCollision * 0.8;
        metrics.collision += skipMetrics.descenderCollision * 0.8;
        metrics.descenderCollision += skipMetrics.descenderCollision * 0.8;
      }
    }
  }

  const planCost = route.links.reduce((acc, l) => acc + (l.cost ?? 0), 0);
  const totalShift = shiftsXHeight.reduce((acc, s) => acc + s, 0);
  // Small parsimony regularizer ensures we always prefer the smallest sufficient adjustment
  const objective = collisionScore + planCost * 0.85 + totalShift * 14;

  return {
    route,
    collisionScore,
    descenderCollision,
    planCost,
    objective,
    pairConflicts,
  };
}

function zeroResult(len: number): WordTrajectorySpacingResult {
  return {
    shiftsXHeight: new Array<number>(len).fill(0),
    totalExtraXHeight: 0,
    baseCollisionScore: 0,
    finalCollisionScore: 0,
    baseDescenderCollision: 0,
    finalDescenderCollision: 0,
    basePlanCost: 0,
    finalPlanCost: 0,
    adjustedPairIndices: [],
  };
}

/**
 * Optimizes inter-token spacing for a single trajectory word in B/C mode without global tracking
 * or word-specific exceptions. Never modifies A, PNG banks, zero cursiveJoin, digits, punctuation,
 * script boundaries, or internal strokes of an existing ligature.
 */
export function optimizeWordTrajectorySpacing(
  params: WordTrajectorySpacingParams
): WordTrajectorySpacingResult {
  const {
    tokens,
    bank,
    enableCodexEngine,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    maxExtraXHeight,
  } = params;

  const n = tokens.length;
  if (
    !enableCodexEngine ||
    bank.useTrajectories === false ||
    bank.style.cursiveJoin <= 0 ||
    n < 2
  ) {
    return zeroResult(n);
  }

  const glyphs: GlyphSample[] = [];
  for (const t of tokens) {
    if (!t.glyph || !supported(t.glyph)) {
      return zeroResult(n);
    }
    glyphs.push(t.glyph);
  }

  const budget =
    typeof maxExtraXHeight === 'number' && Number.isFinite(maxExtraXHeight)
      ? Math.max(0, maxExtraXHeight)
      : Infinity;
  if (budget < TRAJECTORY_SHIFT_CANDIDATES[1] - 1e-6) {
    return zeroResult(n);
  }

  const budgetKey = Number.isFinite(budget) ? budget.toFixed(2) : 'inf';
  const cacheKey = `${glyphs.map((g) => g.id).join('|')}|${widthScale.toFixed(2)}|${letterSpacing.toFixed(3)}|${bank.style.cursiveJoin.toFixed(2)}|${(lineStepMm / Math.max(1.5, xHeightMm)).toFixed(2)}|${budgetKey}`;

  let bankMap = spacingCache.get(bank);
  if (bankMap?.has(cacheKey)) {
    return bankMap.get(cacheKey)!;
  }

  const baseShifts = new Array<number>(n).fill(0);
  const basePlaced = placeWordWithShifts(
    glyphs,
    baseShifts,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm
  );
  const baseEval = evaluateWordPlacement(basePlaced, bank.style.cursiveJoin, baseShifts);

  // Identify ONLY eligible pairs with a genuine collision or cramped join
  const problematic: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isPairEligibleForSpacing(basePlaced[i - 1], basePlaced[i])) continue;
    const conflict = baseEval.pairConflicts[i - 1];
    if (conflict.collision > 0.05 || conflict.crampedJoin) {
      problematic.push(i);
    }
  }

  let bestShifts = baseShifts;
  let bestEval = baseEval;

  if (problematic.length > 0) {
    const sumShifts = (arr: readonly number[]) => arr.reduce((a, b) => a + b, 0);

    const isBetter = (
      cand: ReturnType<typeof evaluateWordPlacement>,
      candShifts: readonly number[],
      incumbent: ReturnType<typeof evaluateWordPlacement>,
      incumbentShifts: readonly number[]
    ) => {
      // If base had zero collision (cramped join only), require a meaningful plan improvement
      if (baseEval.collisionScore <= 0.05 && cand.collisionScore <= 0.05) {
        const gain = incumbent.planCost - cand.planCost;
        const extraDelta = sumShifts(candShifts) - sumShifts(incumbentShifts);
        if (extraDelta > 0 && gain < 2.5) return false;
      }
      if (cand.objective < incumbent.objective - 0.15) return true;
      if (
        Math.abs(cand.objective - incumbent.objective) <= 0.15 &&
        sumShifts(candShifts) < sumShifts(incumbentShifts) - 1e-6
      ) {
        return true;
      }
      return false;
    };

    if (problematic.length <= 2) {
      // Exact joint search over up to 4^2 = 16 candidate combinations
      const tryCombo = (idx: number, current: number[]) => {
        if (idx === problematic.length) {
          const total = sumShifts(current);
          if (total <= 1e-6 || total > budget + 1e-6) return;
          const placed = placeWordWithShifts(
            glyphs,
            current,
            xHeightMm,
            widthScale,
            letterSpacing,
            lineStepMm
          );
          const ev = evaluateWordPlacement(placed, bank.style.cursiveJoin, current);
          if (isBetter(ev, current, bestEval, bestShifts)) {
            bestEval = ev;
            bestShifts = current.slice();
          }
          return;
        }
        const pairIdx = problematic[idx];
        for (const candShift of TRAJECTORY_SHIFT_CANDIDATES) {
          current[pairIdx] = candShift;
          tryCombo(idx + 1, current);
        }
        current[pairIdx] = 0;
      };
      tryCombo(0, baseShifts.slice());
    } else {
      // Deterministic coordinate descent for long words with 3+ problematic pairs
      const working = baseShifts.slice();
      for (let pass = 0; pass < 2; pass++) {
        let changed = false;
        for (const pairIdx of problematic) {
          const prevVal = working[pairIdx];
          let localBestVal = prevVal;
          for (const candShift of TRAJECTORY_SHIFT_CANDIDATES) {
            if (candShift === prevVal) continue;
            working[pairIdx] = candShift;
            if (sumShifts(working) > budget + 1e-6) continue;
            const placed = placeWordWithShifts(
              glyphs,
              working,
              xHeightMm,
              widthScale,
              letterSpacing,
              lineStepMm
            );
            const ev = evaluateWordPlacement(placed, bank.style.cursiveJoin, working);
            if (isBetter(ev, working, bestEval, bestShifts)) {
              bestEval = ev;
              bestShifts = working.slice();
              localBestVal = candShift;
              changed = true;
            }
          }
          working[pairIdx] = localBestVal;
        }
        if (!changed) break;
      }
    }
  }

  const adjustedPairIndices: number[] = [];
  let totalExtraXHeight = 0;
  for (let i = 1; i < bestShifts.length; i++) {
    if (bestShifts[i] > 0) {
      adjustedPairIndices.push(i);
      totalExtraXHeight += bestShifts[i];
    }
  }

  const result: WordTrajectorySpacingResult = {
    shiftsXHeight: bestShifts,
    totalExtraXHeight,
    baseCollisionScore: Number(baseEval.collisionScore.toFixed(3)),
    finalCollisionScore: Number(bestEval.collisionScore.toFixed(3)),
    baseDescenderCollision: Number(baseEval.descenderCollision.toFixed(3)),
    finalDescenderCollision: Number(bestEval.descenderCollision.toFixed(3)),
    basePlanCost: Number(baseEval.planCost.toFixed(3)),
    finalPlanCost: Number(bestEval.planCost.toFixed(3)),
    adjustedPairIndices,
  };

  if (!bankMap) {
    bankMap = new Map();
    spacingCache.set(bank, bankMap);
  }
  if (bankMap.size >= MAX_CACHE_ENTRIES_PER_BANK) {
    const oldestKey = bankMap.keys().next().value;
    if (oldestKey !== undefined) bankMap.delete(oldestKey);
  }
  bankMap.set(cacheKey, result);

  return result;
}
