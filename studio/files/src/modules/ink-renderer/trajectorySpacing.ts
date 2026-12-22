import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { supported } from './penMotion.js';
import {
  buildCumulativeArc,
  canonicalizePenStroke,
  extractCanonicalEdgeAnchors,
  placeCanonicalTrajectoryGlyph,
  planTrajectoryRoute,
  type CanonicalPlacedGlyph,
  type CanonicalPlannedLink,
  type CanonicalPlannedRoute,
  type CanonicalTrajectoryPoint,
  type RoutePlanOverrides,
} from './trajectoryRoute';
import {
  cloneRouteOverrides,
  filterRouteOverridesExcludingPairs,
  hasNonEmptyRouteOverrides,
  inspectRoutedWordQuality,
  isQualityRepairAcceptanceSafe,
  repairWordRouteWithRollback,
  type WordQualityDiagnostics,
} from './wordQualityCheck';

export const TRAJECTORY_SHIFT_CANDIDATES = [0, 0.05, 0.1, 0.16] as const;

const MAX_CACHE_ENTRIES_PER_BANK = 512;
const MAX_ALTERNATIVES_PER_LETTER = 6;
const MAX_ALT_ROUNDS = 4;
const MAX_TOTAL_ALT_EVALS = 24;
/** Matches max spriteScaleJitter = 0.985 + 0.03 in sheetRenderer.ts when per-token plans are not supplied */
const MAX_SPRITE_SCALE_JITTER = 1.015;

export interface TrajectoryTokenPlacement {
  scaleJitter: number;
  yShiftMm: number;
  extraTiltRad: number;
  alpha: number;
}

export interface WordTrajectorySpacingParams {
  tokens: readonly MatchedToken[];
  bank: HandwritingBank;
  enableCodexEngine: boolean;
  xHeightMm: number;
  widthScale: number;
  letterSpacing: number;
  lineStepMm: number;
  /** Real word-level scale factor (e.g. word.dynamics.scaleJitter); defaults to 1.0 */
  wordScale?: number;
  /** Pre-sampled per-token deterministic placement jitter shared between layout and renderer */
  tokenPlans?: readonly TrajectoryTokenPlacement[];
  /** Optional upper bound on total extra advance width in xHeight units (e.g. tight cell / margin) */
  maxExtraXHeight?: number;
  /** Optional absolute physical right-edge budget from word origin in mm (includes overhangs, scale, slant, pen radius) */
  maxRightExtentMm?: number;
  /** Optional minimum allowed left ink offset from word origin in mm (<= 0 when hardLeftMm <= originXMm) */
  minLeftOffsetMm?: number;
  /** Optional explicit below-baseline limiter in unit coords (40 = 1 xHeight); defaults to safe lineStep limiter when omitted */
  belowU?: number;
  /** Optional exact word rotation angle in degrees (used when known during layout/render) */
  exactTiltDeg?: number;
  /** Optional worst-case absolute tilt/slant angle in degrees when exactTiltDeg is unknown */
  maxTiltDeg?: number;
  /** Optional set of characters explicitly locked by valid (char, id) user variant choices */
  lockedChars?: ReadonlySet<string>;
  /** When true, skip Step 3C contextual swaps (used by post-layout interline resolution when testing explicit compact forms) */
  disableContextualSwaps?: boolean;
}

export type ContextualSwapReason =
  | 'smoother-join'
  | 'anomalous-slant-alignment'
  | 'cleaner-pen-lift'
  | 'two-sided-seam-improvement';

export type GlyphDescenderClass = 'none' | 'open-tail' | 'closed-loop' | 'ambiguous';

export interface GlyphDescenderClassification {
  kind: GlyphDescenderClass;
  reliable: boolean;
  /** Maximum depth below baseline in refXHeight=40 units */
  descenderDepthU: number;
  /** Largest enclosed cavity area below baseline (y >= -2) in refXHeight=40 square units */
  enclosedAreaU2: number;
  /** Minimum ink-edge gap (center distance minus sum of pen radii) across candidate descender cavities */
  minInkGapU: number;
  /** True when pre-allocation or operation budget aborted a pathological coiled stroke safely */
  budgetExceeded?: boolean;
}

export interface ContextualGlyphSwapRecord {
  tokenIndex: number;
  fromGlyphId: string;
  toGlyphId: string;
  reason: ContextualSwapReason;
  scoreBefore: number;
  scoreAfter: number;
  fromDescenderClass?: GlyphDescenderClass;
  toDescenderClass?: GlyphDescenderClass;
  fromDescenderReliable?: boolean;
  toDescenderReliable?: boolean;
}

export interface WordTrajectorySpacingResult {
  shiftsXHeight: number[];
  /** Resolved glyphs (same length as tokens); equals original glyphs unless an unlocked compatible alternative improved the word */
  resolvedGlyphs: GlyphSample[];
  replacedTokenIndices: number[];
  /** Extra advance width in xHeight units (shifts + width delta from any alternative glyph) */
  totalExtraXHeight: number;
  /** Exact advance width delta in xHeight units from shifts only */
  shiftExtraXHeight: number;
  /** Width delta in xHeight units caused by swapping an unlocked alternative glyph */
  glyphWidthDeltaXHeight: number;
  /** Exact cursor advance width in mm (distinct from outer ink edge) */
  cursorAdvanceMm: number;
  /** Physical leftmost ink coordinate from word origin in mm (can be negative on left bearings/overhangs/tilt) */
  renderedLeftExtentMm: number;
  /** Physical rightmost ink coordinate from word origin in mm (accounting for pen radius, overhangs, scale, tilt) */
  renderedRightExtentMm: number;
  /** Physical bottommost ink coordinate below baseline in mm (accounting for pen radius, scale, tilt) */
  renderedBottomExtentMm: number;
  /** Effective below-baseline limiter (in unit coords) used for this finalized placement */
  appliedBelowU: number;
  /** True when renderedLeftExtentMm stays >= minLeftOffsetMm (or when no left bound was given) */
  fitsLeftBound: boolean;
  /** True when renderedRightExtentMm fits within maxRightExtentMm (or when no right bound was given) */
  fitsRightBound: boolean;
  baseCollisionScore: number;
  finalCollisionScore: number;
  baseDescenderCollision: number;
  finalDescenderCollision: number;
  baseLoopIntersections: number;
  finalLoopIntersections: number;
  basePlanCost: number;
  finalPlanCost: number;
  adjustedPairIndices: number[];
  unresolvedConflict: boolean;
  unresolvedPairIndices: number[];
  /** Records of any contextual form selections made in B/C trajectory mode (even without collisions) */
  contextualSwaps?: ContextualGlyphSwapRecord[];
  /** Historical number of expensive Step 3C plan() evaluations for this word entry */
  contextPlanEvals?: number;
  /** Actual NEW expensive Step 3C plan() evaluations executed on THIS call (0 on cache hit) */
  freshContextPlanEvals?: number;
  /** True when this call was served directly from spacingCache without running Step 3C */
  cacheHit?: boolean;
  /** Optional bounded route overrides from Task №15 quality repair (shared identically with renderer/PDF) */
  routeOverrides?: RoutePlanOverrides;
  /** Strictly numeric/typed post-word quality inspection diagnostics (never logs document text) */
  qualityDiagnostics?: WordQualityDiagnostics;
}

export interface TrajectorySpacingRuntimeStats {
  calls: number;
  cacheHits: number;
  cacheMisses: number;
  freshContextPlanEvals: number;
  diagnosticProbeCalls: number;
}

const runtimeSpacingStats: TrajectorySpacingRuntimeStats = {
  calls: 0,
  cacheHits: 0,
  cacheMisses: 0,
  freshContextPlanEvals: 0,
  diagnosticProbeCalls: 0,
};

/** Strictly numeric runtime telemetry for cache hits, fresh Step 3C/3D evals, and diagnostic probes (never logs text). */
export function getTrajectorySpacingRuntimeStats(): TrajectorySpacingRuntimeStats {
  return { ...runtimeSpacingStats };
}

export function resetTrajectorySpacingRuntimeStats(): void {
  runtimeSpacingStats.calls = 0;
  runtimeSpacingStats.cacheHits = 0;
  runtimeSpacingStats.cacheMisses = 0;
  runtimeSpacingStats.freshContextPlanEvals = 0;
  runtimeSpacingStats.diagnosticProbeCalls = 0;
}

type PlacedTrajectoryGlyph = CanonicalPlacedGlyph;
type TrajectoryPoint = CanonicalTrajectoryPoint;
type PlannedLink = CanonicalPlannedLink;
type PlannedRoute = CanonicalPlannedRoute;

interface ContourBBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  maxR: number;
  valid: boolean;
}

interface SegmentInfo {
  p0: TrajectoryPoint;
  p1: TrajectoryPoint;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  maxR: number;
}

interface PreparedContour {
  bbox: ContourBBox;
  segments: SegmentInfo[];
}

interface PairConflictMetrics {
  collision: number;
  descenderCollision: number;
  hasLoopIntersection: boolean;
  crampedJoin: boolean;
}

const spacingCache = new WeakMap<HandwritingBank, Map<string, WordTrajectorySpacingResult>>();
const bankCharIndexCache = new WeakMap<HandwritingBank, Map<string, GlyphSample[]>>();

function getBankCharIndex(bank: HandwritingBank): Map<string, GlyphSample[]> {
  const existing = bankCharIndexCache.get(bank);
  if (existing) return existing;
  const map = new Map<string, GlyphSample[]>();
  for (const g of bank.glyphs) {
    if (g.kind !== 'char' || !g.text || !supported(g)) continue;
    let list = map.get(g.text);
    if (!list) {
      list = [];
      map.set(g.text, list);
    }
    list.push(g);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.id.localeCompare(b.id));
  }
  bankCharIndexCache.set(bank, map);
  return map;
}

export function getCompatibleTrajectoryAlternatives(
  bank: HandwritingBank,
  token: MatchedToken,
  currentGlyph: GlyphSample,
  lockedChars?: ReadonlySet<string>,
  maxCount = MAX_ALTERNATIVES_PER_LETTER
): GlyphSample[] {
  if (token.kind !== 'char' || currentGlyph.kind !== 'char') return [];
  if (lockedChars?.has(token.text)) return [];
  if (!/^[а-яёa-z]+$/i.test(token.text)) return [];

  const candidates = getBankCharIndex(bank).get(token.text);
  if (!candidates || candidates.length <= 1) return [];

  const out: GlyphSample[] = [];
  for (const cand of candidates) {
    if (cand.id === currentGlyph.id) continue;
    // Preserve exact case (map key is exact token.text) and compatible positional form
    const posCompatible =
      cand.position === token.position ||
      cand.position === 'any' ||
      (token.position === 'any' && cand.position === currentGlyph.position);
    if (!posCompatible) continue;
    out.push(cand);
    if (out.length >= maxCount) break;
  }
  return out;
}

function getCompatibleAlternatives(
  bank: HandwritingBank,
  token: MatchedToken,
  currentGlyph: GlyphSample,
  lockedChars?: ReadonlySet<string>
): GlyphSample[] {
  return getCompatibleTrajectoryAlternatives(
    bank,
    token,
    currentGlyph,
    lockedChars,
    MAX_ALTERNATIVES_PER_LETTER
  );
}

function isPairEligibleForSpacing(
  left: PlacedTrajectoryGlyph,
  right: PlacedTrajectoryGlyph
): boolean {
  return left.letters > 0 && left.letters === right.letters && /^\p{Ll}/u.test(right.txt);
}

function prepareContour(pts: readonly TrajectoryPoint[]): PreparedContour {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR = 1.0;
  const segments: SegmentInfo[] = [];

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.a >= 18) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.r > maxR) maxR = p.r;
    }
    if (i > 0) {
      const p0 = pts[i - 1];
      const p1 = p;
      if (p0.a < 18 && p1.a < 18) continue;
      segments.push({
        p0,
        p1,
        minX: p0.x < p1.x ? p0.x : p1.x,
        maxX: p0.x > p1.x ? p0.x : p1.x,
        minY: p0.y < p1.y ? p0.y : p1.y,
        maxY: p0.y > p1.y ? p0.y : p1.y,
        maxR: Math.max(1.0, p0.r, p1.r),
      });
    }
  }

  // Handle single-point contour safely
  if (pts.length === 1 && pts[0].a >= 18) {
    const p0 = pts[0];
    segments.push({
      p0,
      p1: p0,
      minX: p0.x,
      maxX: p0.x,
      minY: p0.y,
      maxY: p0.y,
      maxR: Math.max(1.0, p0.r),
    });
  }

  return {
    bbox: {
      minX,
      maxX,
      minY,
      maxY,
      maxR,
      valid: Number.isFinite(minX) && Number.isFinite(maxX),
    },
    segments,
  };
}

function glyphBoundsFromPrepared(contours: readonly PreparedContour[]): ContourBBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR = 1.0;
  for (const c of contours) {
    if (!c.bbox.valid) continue;
    if (c.bbox.minX < minX) minX = c.bbox.minX;
    if (c.bbox.maxX > maxX) maxX = c.bbox.maxX;
    if (c.bbox.minY < minY) minY = c.bbox.minY;
    if (c.bbox.maxY > maxY) maxY = c.bbox.maxY;
    if (c.bbox.maxR > maxR) maxR = c.bbox.maxR;
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    maxR,
    valid: Number.isFinite(minX) && Number.isFinite(maxX),
  };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Exact 2D closest-point parameters (s, t) in [0, 1] x [0, 1] and Euclidean distance
 * between continuous line segments p0->p1 and q0->q1.
 * Returns d = 0 when segments intersect (even between sparse vertices).
 */
export function segmentToSegmentClosest(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  q0: { x: number; y: number },
  q1: { x: number; y: number }
): { dist: number; s: number; t: number } {
  const d1x = p1.x - p0.x;
  const d1y = p1.y - p0.y;
  const d2x = q1.x - q0.x;
  const d2y = q1.y - q0.y;
  const rx = p0.x - q0.x;
  const ry = p0.y - q0.y;

  const a = d1x * d1x + d1y * d1y;
  const e = d2x * d2x + d2y * d2y;
  const f = d2x * rx + d2y * ry;

  let s = 0;
  let t = 0;

  if (a <= 1e-10 && e <= 1e-10) {
    return { dist: Math.hypot(rx, ry), s: 0, t: 0 };
  }
  if (a <= 1e-10) {
    t = clamp01(f / e);
  } else {
    const c = d1x * rx + d1y * ry;
    if (e <= 1e-10) {
      s = clamp01(-c / a);
    } else {
      const b = d1x * d2x + d1y * d2y;
      const denom = a * e - b * b;
      if (denom > 1e-10) {
        s = clamp01((b * f - c * e) / denom);
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }

  const cx = p0.x + d1x * s - (q0.x + d2x * t);
  const cy = p0.y + d1y * s - (q0.y + d2y * t);
  return { dist: Math.hypot(cx, cy), s, t };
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
 * Evaluates stroke-to-stroke overlap between two placed trajectory glyphs using:
 * 1) Fast glyph & contour AABB rejection for distant contours,
 * 2) Exact continuous segment-to-segment distance with interpolated pen radii
 *    (catches crossings between sparse vertices in lower/upper loops & secondary contours),
 * 3) Explicit distinction between acceptable body join-zone touch vs unwanted loop intersection.
 */
export function measurePlacedPairConflict(
  left: PlacedTrajectoryGlyph,
  right: PlacedTrajectoryGlyph,
  link?: PlannedRoute['links'][number]
): PairConflictMetrics {
  const prepL = left.paths.map(prepareContour);
  const prepR = right.paths.map(prepareContour);
  const lb = glyphBoundsFromPrepared(prepL);
  const rb = glyphBoundsFromPrepared(prepR);

  if (
    !lb.valid ||
    !rb.valid ||
    lb.maxX + lb.maxR + rb.maxR + 2.4 < rb.minX ||
    rb.maxX + lb.maxR + rb.maxR + 2.4 < lb.minX
  ) {
    return { collision: 0, descenderCollision: 0, hasLoopIntersection: false, crampedJoin: false };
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
  let hasLoopIntersection = false;

  for (let cL = 0; cL < prepL.length; cL++) {
    const contourL = prepL[cL];
    if (!contourL.bbox.valid) continue;
    for (let cR = 0; cR < prepR.length; cR++) {
      const contourR = prepR[cR];
      if (!contourR.bbox.valid) continue;

      const cPad = contourL.bbox.maxR + contourR.bbox.maxR + 2.4;
      if (
        contourL.bbox.maxX + cPad < contourR.bbox.minX ||
        contourR.bbox.maxX + cPad < contourL.bbox.minX ||
        contourL.bbox.maxY + cPad < contourR.bbox.minY ||
        contourR.bbox.maxY + cPad < contourL.bbox.minY
      ) {
        continue;
      }

      const involvesSecondary = cL > 0 || cR > 0;
      const segsL = contourL.segments;
      const segsR = contourR.segments;

      for (let i = 0; i < segsL.length; i++) {
        const sL = segsL[i];
        const lPad = sL.maxR + contourR.bbox.maxR + 2.2;
        if (
          sL.maxX + lPad < contourR.bbox.minX ||
          sL.minX - lPad > contourR.bbox.maxX ||
          sL.maxY + lPad < contourR.bbox.minY ||
          sL.minY - lPad > contourR.bbox.maxY
        ) {
          continue;
        }

        for (let j = 0; j < segsR.length; j++) {
          const sR = segsR[j];
          const sPad = sL.maxR + sR.maxR + 2.0;
          if (
            sL.maxX + sPad < sR.minX ||
            sR.maxX + sPad < sL.minX ||
            sL.maxY + sPad < sR.minY ||
            sR.maxY + sPad < sL.minY
          ) {
            continue;
          }

          const { dist: d, s, t } = segmentToSegmentClosest(sL.p0, sL.p1, sR.p0, sR.p1);
          const px = sL.p0.x + (sL.p1.x - sL.p0.x) * s;
          const py = sL.p0.y + (sL.p1.y - sL.p0.y) * s;
          const pr = sL.p0.r + (sL.p1.r - sL.p0.r) * s;
          const pa = sL.p0.a + (sL.p1.a - sL.p0.a) * s;

          const qx = sR.p0.x + (sR.p1.x - sR.p0.x) * t;
          const qy = sR.p0.y + (sR.p1.y - sR.p0.y) * t;
          const qr = sR.p0.r + (sR.p1.r - sR.p0.r) * t;
          const qa = sR.p0.a + (sR.p1.a - sR.p0.a) * t;

          if (pa < 18 || qa < 18) continue;

          const radSum = Math.max(1.0, pr) + Math.max(1.0, qr);
          const inDescenderZone =
            py > 3 || qy > 3 || (sL.maxY > 4.5 && sR.maxY > 4.5 && Math.max(py, qy) > 2.2);

          // 1. Descender / lower-loop zone (below baseline): never acceptable to overlap or cross
          if (inDescenderZone) {
            const target = radSum + 1.4;
            if (d < target) {
              const pen = target - d;
              const weight = involvesSecondary ? 2.8 : 3.6;
              const weighted = pen * weight;
              collision += weighted;
              descenderCollision += weighted;
              if (d < radSum + 0.65) {
                hasLoopIntersection = true;
              }
            }
            continue;
          }

          // 2. Secondary contours (crossbars, diacritics, extra loops) must never collide
          if (involvesSecondary) {
            const target = radSum + 1.1;
            if (d < target) {
              collision += (target - d) * 2.4;
            }
            continue;
          }

          // 3. Ascender / upper-loop zone
          if (py < -42 || qy < -42) {
            const target = radSum + 0.9;
            if (d < target) {
              collision += (target - d) * 2.2;
            }
            continue;
          }

          // 4. Body / x-height zone: distinguish acceptable join-zone contact from unwanted intrusion
          if (anchorA && anchorB) {
            const nearA = Math.hypot(px - anchorA.x, py - anchorA.y) <= 5.5;
            const nearB = Math.hypot(qx - anchorB.x, qy - anchorB.y) <= 5.5;
            if (nearA && nearB && px <= qx + radSum * 0.65) {
              continue;
            }
          }

          const onFacingEdges =
            Number.isFinite(leftEdgeX) &&
            Number.isFinite(rightEdgeX) &&
            leftEdgeX - px <= 4.0 &&
            qx - rightEdgeX <= 4.0 &&
            px <= qx + 1.0 &&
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

  return { collision, descenderCollision, hasLoopIntersection, crampedJoin };
}

function glyphAdvanceXHeight(g: GlyphSample): number {
  const ref = Math.max(8, g.refXHeightPx || 40);
  return Math.max(0.2, g.width / ref + (g.leftBearing ?? 0) + (g.rightBearing ?? 0));
}

/**
 * Computes the minimum belowU (in unit coordinates, 40 = 1 xHeight) needed so penMotion.place
 * preserves 100% natural uncompressed lower-loop proportions (bottom === 1) for every glyph.
 */
export function computeNaturalBelowU(
  glyphs: readonly GlyphSample[],
  tokenPlans?: readonly TrajectoryTokenPlacement[]
): number {
  let maxBelow = 34;
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    const tokenScale = tokenPlans?.[i]?.scaleJitter ?? 1.0;
    const sy = (40 / Math.max(8, g.refXHeightPx)) * tokenScale;
    const naturalBelowSpan = Math.max(0, g.height * (1 - g.baselineRatio)) * sy;
    if (naturalBelowSpan + 2 > maxBelow) {
      maxBelow = naturalBelowSpan + 2;
    }
  }
  return Number(maxBelow.toFixed(3));
}

export interface PlacedTrajectoryWordGeometry {
  placed: PlacedTrajectoryGlyph[];
  cursorAdvanceMm: number;
  cursorEndU: number;
  effectiveXHeightMm: number;
  unitMm: number;
  belowU: number;
}

/**
 * Shared deterministic placement for B/C trajectory words used identically by
 * trajectorySpacing, pageComposer, interlineLoops, and sheetRenderer so layout and rendering
 * never diverge on cursor advance, loop proportions, or outer ink coordinates.
 */
export function placeTrajectoryWord(params: {
  glyphs: readonly GlyphSample[];
  shiftsXHeight: readonly number[];
  xHeightMm: number;
  widthScale: number;
  letterSpacing: number;
  lineStepMm: number;
  wordScale?: number;
  tokenPlans?: readonly TrajectoryTokenPlacement[];
  belowU?: number;
}): PlacedTrajectoryWordGeometry {
  const {
    glyphs,
    shiftsXHeight,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    wordScale = 1.0,
    tokenPlans,
    belowU: explicitBelowU,
  } = params;

  const effectiveXHeightMm = Math.max(0.25, xHeightMm * wordScale);
  const unitMm = effectiveXHeightMm / 40;
  const aboveU = Math.max(68.8, (lineStepMm * 0.83) / unitMm);
  // Keep safe default belowU when caller does not explicitly supply a clearance-verified value.
  const belowU =
    typeof explicitBelowU === 'number' && Number.isFinite(explicitBelowU) && explicitBelowU > 0
      ? explicitBelowU
      : Math.min(64.8, Math.max(34, lineStepMm / unitMm - 46.4));

  const placed: PlacedTrajectoryGlyph[] = [];
  let cursorMm = 0;

  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (i > 0 && (shiftsXHeight[i] ?? 0) > 0) {
      cursorMm += shiftsXHeight[i] * effectiveXHeightMm * widthScale;
    }

    const tp = tokenPlans?.[i];
    const tokenScale = tp ? tp.scaleJitter : 1.0;
    const tokenYShiftMm = tp ? tp.yShiftMm : 0;
    const tokenExtraTiltRad = tp ? tp.extraTiltRad : 0;
    const tokenAlpha = tp ? tp.alpha : 1;

    const refH = Math.max(8, g.refXHeightPx);
    const scaleMmPerPx = (effectiveXHeightMm / refH) * tokenScale;
    const drawWMm = g.width * scaleMmPerPx * widthScale;
    const lbMm = (g.leftBearing ?? 0) * effectiveXHeightMm * tokenScale * widthScale;
    const rbMm = (g.rightBearing ?? 0) * effectiveXHeightMm * tokenScale * widthScale;

    const wordPos: 'start' | 'mid' | 'end' | 'single' =
      glyphs.length === 1 ? 'single' : i === 0 ? 'start' : i === glyphs.length - 1 ? 'end' : 'mid';
    placed.push(
      placeCanonicalTrajectoryGlyph(
        g,
        (cursorMm + lbMm) / unitMm,
        tokenYShiftMm / unitMm,
        (scaleMmPerPx * widthScale) / unitMm,
        scaleMmPerPx / unitMm,
        tokenExtraTiltRad,
        tokenAlpha,
        aboveU,
        belowU,
        wordPos
      )
    );

    const isLast = i === glyphs.length - 1;
    const intraKernMm = isLast ? 0 : letterSpacing * effectiveXHeightMm * 0.58;
    const naturalAdvMm = drawWMm + lbMm + rbMm;
    cursorMm += Math.max(effectiveXHeightMm * 0.2, naturalAdvMm + intraKernMm);
  }

  return {
    placed,
    cursorAdvanceMm: cursorMm,
    cursorEndU: cursorMm / unitMm,
    effectiveXHeightMm,
    unitMm,
    belowU,
  };
}

export interface PlacedWordInkBoundsMm {
  leftMm: number;
  rightMm: number;
  topMm: number;
  bottomMm: number;
}

/**
 * Computes physical outer ink bounds (left, right, top, bottom in mm relative to word origin)
 * across all placed glyph contours and planned route links, accounting for stroke radii,
 * contour overhangs, scale, and word tilt BEFORE any canvas clipping.
 */
export function computePlacedWordInkBoundsMm(
  placed: readonly PlacedTrajectoryGlyph[],
  cursorEndU: number,
  effectiveXHeightMm: number,
  maxTiltDeg = 2.0,
  options: {
    exactTiltDeg?: number;
    scaleMultiplier?: number;
    route?: PlannedRoute;
  } = {}
): PlacedWordInkBoundsMm {
  const mmPerUnit = effectiveXHeightMm / 40;
  const scaleMult = options.scaleMultiplier ?? MAX_SPRITE_SCALE_JITTER;
  const hasExactTilt =
    typeof options.exactTiltDeg === 'number' && Number.isFinite(options.exactTiltDeg);
  const thetaRad = hasExactTilt
    ? (options.exactTiltDeg! * Math.PI) / 180
    : (Math.abs(maxTiltDeg) * Math.PI) / 180;
  const cosT = Math.cos(thetaRad);
  const sinT = Math.sin(thetaRad);

  let minInkLeftU = Infinity;
  let maxInkRightU = -Infinity;
  let minInkTopU = Infinity;
  let maxInkBottomU = -Infinity;

  const scanContour = (contour: readonly TrajectoryPoint[]) => {
    for (const p of contour) {
      if (p.a <= 0) continue;
      const sx = p.x * scaleMult;
      const sy = p.y * scaleMult;
      const r = p.r * scaleMult;
      const rotLeft = hasExactTilt
        ? sx * cosT - sy * sinT - r
        : sx * cosT - Math.abs(sy) * sinT - r;
      const rotRight = hasExactTilt
        ? sx * cosT - sy * sinT + r
        : sx * cosT + Math.abs(sy) * sinT + r;
      const rotTop = hasExactTilt
        ? sx * sinT + sy * cosT - r
        : sy * cosT - Math.abs(sx) * sinT - r;
      const rotBottom = hasExactTilt
        ? sx * sinT + sy * cosT + r
        : sy * cosT + Math.abs(sx) * sinT + r;
      if (rotLeft < minInkLeftU) minInkLeftU = rotLeft;
      if (rotRight > maxInkRightU) maxInkRightU = rotRight;
      if (rotTop < minInkTopU) minInkTopU = rotTop;
      if (rotBottom > maxInkBottomU) maxInkBottomU = rotBottom;
    }
  };

  for (const g of placed) {
    for (const contour of g.paths) {
      scanContour(contour);
    }
  }
  if (options.route?.links) {
    for (const link of options.route.links) {
      if (link?.pts?.length) scanContour(link.pts);
    }
  }

  return {
    leftMm: (Number.isFinite(minInkLeftU) ? minInkLeftU : 0) * mmPerUnit,
    rightMm: (Number.isFinite(maxInkRightU) ? maxInkRightU : cursorEndU * scaleMult) * mmPerUnit,
    topMm: (Number.isFinite(minInkTopU) ? minInkTopU : -40 * scaleMult) * mmPerUnit,
    bottomMm: (Number.isFinite(maxInkBottomU) ? maxInkBottomU : 0) * mmPerUnit,
  };
}

/**
 * Computes the physical rightmost ink coordinate (in mm from word origin) of placed trajectory glyphs
 * and optional planned links, accounting for stroke radii, contour overhangs, scale, and word tilt.
 * Preserves the distinction between cursor advance and true outer ink edge.
 */
export function computePlacedWordRightExtentMm(
  placed: readonly PlacedTrajectoryGlyph[],
  cursorEndU: number,
  effectiveXHeightMm: number,
  maxTiltDeg = 2.0,
  options: {
    exactTiltDeg?: number;
    scaleMultiplier?: number;
    route?: PlannedRoute;
  } = {}
): number {
  return computePlacedWordInkBoundsMm(placed, cursorEndU, effectiveXHeightMm, maxTiltDeg, options)
    .rightMm;
}

interface WordPlacementEval {
  route: PlannedRoute;
  collisionScore: number;
  descenderCollision: number;
  loopIntersections: number;
  planCost: number;
  objective: number;
  /** Pure adjacent pair conflicts for (i-1, i), length = max(0, n-1) */
  pairConflicts: PairConflictMetrics[];
  /** Skip-neighbor (far overhang) conflicts for (i-2, i), length = max(0, n-2) */
  skipConflicts: PairConflictMetrics[];
  /** Combined per-index conflict view (adjacent + skip landing at i) for diagnostics */
  combinedPairConflicts: PairConflictMetrics[];
}

function evaluateWordPlacement(
  placed: readonly PlacedTrajectoryGlyph[],
  cursiveJoin: number,
  shiftsXHeight: readonly number[],
  routeOverrides?: RoutePlanOverrides
): WordPlacementEval {
  const route = planTrajectoryRoute(placed, cursiveJoin, routeOverrides);
  let collisionScore = 0;
  let descenderCollision = 0;
  let loopIntersections = 0;
  const pairConflicts: PairConflictMetrics[] = [];
  const skipConflicts: PairConflictMetrics[] = [];
  const combinedPairConflicts: PairConflictMetrics[] = [];

  for (let i = 1; i < placed.length; i++) {
    const link = route.links[i - 1];
    const adj = measurePlacedPairConflict(placed[i - 1], placed[i], link);
    pairConflicts.push(adj);
    collisionScore += adj.collision;
    descenderCollision += adj.descenderCollision;

    const combined: PairConflictMetrics = { ...adj };

    // Also guard against a long lower loop from i-2 reaching glyph i
    if (i >= 2) {
      const skip = measurePlacedPairConflict(placed[i - 2], placed[i]);
      skipConflicts.push(skip);
      if (skip.descenderCollision > 0 || skip.hasLoopIntersection) {
        collisionScore += skip.descenderCollision * 0.8;
        descenderCollision += skip.descenderCollision * 0.8;
        combined.collision += skip.descenderCollision * 0.8;
        combined.descenderCollision += skip.descenderCollision * 0.8;
        if (skip.hasLoopIntersection) {
          combined.hasLoopIntersection = true;
        }
      }
    }

    combinedPairConflicts.push(combined);
    if (combined.hasLoopIntersection || combined.descenderCollision > 0.05) {
      loopIntersections += 1;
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
    loopIntersections,
    planCost,
    objective,
    pairConflicts,
    skipConflicts,
    combinedPairConflicts,
  };
}

function boundaryHasConflict(c: PairConflictMetrics): boolean {
  return c.hasLoopIntersection || c.descenderCollision > 0.05 || c.collision > 0.05;
}

/**
 * Ensures replacing a glyph NEVER creates a new collision on any previously clean
 * boundary (adjacent OR skip-neighbor / far overhang) and never worsens a clean/other boundary.
 */
function createsOrWorsensBoundaryConflict(
  before: WordPlacementEval,
  after: WordPlacementEval,
  changedTokenIdx: number
): boolean {
  // 1. Check all adjacent boundaries (i-1, i)
  for (let idx = 0; idx < after.pairConflicts.length; idx++) {
    const prev = before.pairConflicts[idx];
    const next = after.pairConflicts[idx];
    if (!boundaryHasConflict(prev) && boundaryHasConflict(next)) {
      return true;
    }
    if (!prev.hasLoopIntersection && next.hasLoopIntersection) {
      return true;
    }
    // On boundaries adjacent to the changed glyph (or any other boundary), forbid worsening an existing conflict
    const touchesChanged = idx === changedTokenIdx - 1 || idx === changedTokenIdx;
    if (touchesChanged || boundaryHasConflict(prev)) {
      if (next.descenderCollision > prev.descenderCollision + 0.05) return true;
      if (next.collision > prev.collision + 0.05) return true;
    }
  }

  // 2. Check all skip-neighbor (far overhang) boundaries (i-2, i)
  for (let idx = 0; idx < after.skipConflicts.length; idx++) {
    const prev = before.skipConflicts[idx];
    const next = after.skipConflicts[idx];
    if (!boundaryHasConflict(prev) && boundaryHasConflict(next)) {
      return true;
    }
    if (!prev.hasLoopIntersection && next.hasLoopIntersection) {
      return true;
    }
    if (next.descenderCollision > prev.descenderCollision + 0.05) return true;
    if (next.collision > prev.collision + 0.05) return true;
  }

  return false;
}

function zeroResult(
  glyphs: readonly GlyphSample[],
  cursorAdvanceMm = 0,
  renderedRightExtentMm = 0,
  fitsRightBound = true,
  extras: {
    renderedLeftExtentMm?: number;
    renderedBottomExtentMm?: number;
    appliedBelowU?: number;
    fitsLeftBound?: boolean;
  } = {}
): WordTrajectorySpacingResult {
  const len = glyphs.length;
  return {
    shiftsXHeight: new Array<number>(len).fill(0),
    resolvedGlyphs: glyphs.slice(),
    replacedTokenIndices: [],
    totalExtraXHeight: 0,
    shiftExtraXHeight: 0,
    glyphWidthDeltaXHeight: 0,
    cursorAdvanceMm,
    renderedLeftExtentMm: extras.renderedLeftExtentMm ?? 0,
    renderedRightExtentMm,
    renderedBottomExtentMm: extras.renderedBottomExtentMm ?? 0,
    appliedBelowU: extras.appliedBelowU ?? 34,
    fitsLeftBound: extras.fitsLeftBound ?? true,
    fitsRightBound,
    baseCollisionScore: 0,
    finalCollisionScore: 0,
    baseDescenderCollision: 0,
    finalDescenderCollision: 0,
    baseLoopIntersections: 0,
    finalLoopIntersections: 0,
    basePlanCost: 0,
    finalPlanCost: 0,
    adjustedPairIndices: [],
    unresolvedConflict: false,
    unresolvedPairIndices: [],
    contextualSwaps: [],
    contextPlanEvals: 0,
    freshContextPlanEvals: 0,
    cacheHit: false,
  };
}

function cloneResult(
  r: WordTrajectorySpacingResult,
  fromCache = false
): WordTrajectorySpacingResult {
  const clonedOverrides =
    r.routeOverrides && hasNonEmptyRouteOverrides(r.routeOverrides)
      ? cloneRouteOverrides(r.routeOverrides)
      : undefined;
  return {
    ...r,
    shiftsXHeight: r.shiftsXHeight.slice(),
    resolvedGlyphs: r.resolvedGlyphs.slice(),
    replacedTokenIndices: r.replacedTokenIndices.slice(),
    adjustedPairIndices: r.adjustedPairIndices.slice(),
    unresolvedPairIndices: r.unresolvedPairIndices.slice(),
    contextualSwaps: r.contextualSwaps ? r.contextualSwaps.map((s) => ({ ...s })) : [],
    freshContextPlanEvals: fromCache ? 0 : (r.freshContextPlanEvals ?? r.contextPlanEvals ?? 0),
    cacheHit: fromCache,
    ...(clonedOverrides ? { routeOverrides: clonedOverrides } : {}),
    ...(r.qualityDiagnostics
      ? {
          qualityDiagnostics: {
            ...r.qualityDiagnostics,
            unresolvedDefectKinds: r.qualityDiagnostics.unresolvedDefectKinds.slice(),
          },
        }
      : {}),
  };
}

export interface GlyphBodySlantEstimate {
  /** Forward-leaning slant in degrees (+ = right/italic lean, - = backward lean, 0 = upright) */
  slantDeg: number;
  /** True only when the glyph has sufficient coherent, straight vertical stem strokes */
  reliable: boolean;
  /** Weighted RMS angular spread around mean slant (deg); low on coherent stems, high on circles/X-shapes */
  angularSpreadDeg?: number;
  /** Accumulated physical vertical stem span in refXHeight=40 units */
  stemWeightU?: number;
}

const glyphSlantCache = new WeakMap<GlyphSample, GlyphBodySlantEstimate>();
const glyphDescenderCache = new WeakMap<GlyphSample, GlyphDescenderClassification>();

const SLANT_CHORD_ARC_U = 4.0;
const DESCENDER_RESAMPLE_ARC_U = 2.0;
const TANGENT_ARC_DIST_U = 8.0;

interface SimplePt {
  x: number;
  y: number;
  r?: number;
}

/**
 * Symmetric measurement-only arc-length resampling of a SINGLE stroke in refXHeight=40 coordinates.
 * Divides total physical arc length into `count = max(1, round(totalLen / stepArcU))` EQUAL intervals
 * so reversing the stroke yields the exact same sample points in reverse order (zero end-remainder bias).
 * Never mutates glyph.penPaths, never merges separate strokes, and skips duplicate points.
 */
function resampleSingleStrokeForMeasurement(
  pts: readonly SimplePt[],
  stepArcU: number
): SimplePt[] {
  if (pts.length < 2) return [];

  // Deduplicate consecutive coincident points while preserving stroke order
  const clean: SimplePt[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    const cur = pts[i];
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y) >= 1e-6) {
      clean.push(cur);
    }
  }
  if (clean.length < 2) return [];

  const cumLen = new Float64Array(clean.length);
  for (let i = 1; i < clean.length; i++) {
    cumLen[i] =
      cumLen[i - 1] + Math.hypot(clean[i].x - clean[i - 1].x, clean[i].y - clean[i - 1].y);
  }
  const totalLen = cumLen[clean.length - 1];
  if (totalLen < 2.0) return [];

  const count = Math.max(1, Math.round(totalLen / stepArcU));
  const out: SimplePt[] = new Array(count + 1);
  out[0] = clean[0];
  out[count] = clean[clean.length - 1];

  let segIdx = 0;
  for (let k = 1; k < count; k++) {
    const s = (k * totalLen) / count;
    while (segIdx + 1 < clean.length - 1 && cumLen[segIdx + 1] < s) {
      segIdx++;
    }
    const segStart = cumLen[segIdx];
    const segEnd = cumLen[segIdx + 1];
    const span = segEnd - segStart;
    const t = span > 1e-9 ? Math.max(0, Math.min(1, (s - segStart) / span)) : 0;
    const a = clean[segIdx];
    const b = clean[segIdx + 1];
    const ra = a.r ?? 1.5;
    const rb = b.r ?? 1.5;
    out[k] = {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      r: ra + (rb - ra) * t,
    };
  }
  return out;
}

/**
 * Estimates the principal body stem slant of a trajectory glyph (in degrees) using
 * symmetric per-stroke physical arc-length resampling (refXHeight=40) and undirected
 * straight-stem clustering.
 * Completely invariant to stroke traversal direction (whole-glyph OR reversing one of
 * multiple strokes), point density, speed changes, trailing remainders, and duplicates.
 * Rejects false confidence on circles, ovals, tiny strokes, single points, X-intersections,
 * and opposing-slant strokes.
 */
export function estimateGlyphBodySlant(glyph: GlyphSample): GlyphBodySlantEstimate {
  const cached = glyphSlantCache.get(glyph);
  if (cached) return cached;

  if (!glyph.penPaths || glyph.penPaths.length === 0 || glyph.refXHeightPx <= 0) {
    const res: GlyphBodySlantEstimate = {
      slantDeg: 0,
      reliable: false,
      angularSpreadDeg: 0,
      stemWeightU: 0,
    };
    glyphSlantCache.set(glyph, res);
    return res;
  }

  const baseU = glyph.height * glyph.baselineRatio;
  const scaleTo40 = 40 / glyph.refXHeightPx;

  interface StemChordSample {
    theta: number;
    weight: number;
    curved: boolean;
    runId: number;
  }
  const samples: StemChordSample[] = [];
  let nextRunId = 1;

  for (const rawStroke of glyph.penPaths) {
    if (!rawStroke || rawStroke.length < 2) continue;
    const normPts: SimplePt[] = new Array(rawStroke.length);
    for (let i = 0; i < rawStroke.length; i++) {
      normPts[i] = {
        x: (rawStroke[i][0] / 4) * scaleTo40,
        y: (rawStroke[i][1] / 4 - baseU) * scaleTo40,
      };
    }

    const resampled = resampleSingleStrokeForMeasurement(normPts, SLANT_CHORD_ARC_U);
    if (resampled.length < 2) continue;

    // Precompute chord undirected slant angles (completely invariant to traversal direction!)
    const chordCount = resampled.length - 1;
    const chordAngles = new Float64Array(chordCount);
    const chordEligible = new Uint8Array(chordCount);
    const chordWeights = new Float64Array(chordCount);
    const chordDirs = new Int8Array(chordCount); // +1 = down, -1 = up (only used to split sharp V-reversals symmetrically)

    for (let i = 0; i < chordCount; i++) {
      const a = resampled[i];
      const b = resampled[i + 1];
      const midY = (a.y + b.y) * 0.5;
      // Restrict to main x-height body band [-42, 0] so descender loops never pollute body slant
      if (midY < -42 || midY > 0) continue;

      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const segLen = Math.hypot(dx, dy);
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      if (segLen < 1.8 || absDy < absDx * 1.05) continue;

      const rawDir: 1 | -1 = dy > 0 ? 1 : -1;
      // Orient upward (dy < 0) so forward/right-leaning slant gives positive angle, independent of draw direction
      if (dy > 0) {
        dx = -dx;
        dy = -dy;
      }
      const theta = Math.atan2(dx, -dy);
      if (Math.abs(theta) > (55 * Math.PI) / 180) continue;

      chordEligible[i] = 1;
      chordAngles[i] = theta;
      chordWeights[i] = absDy;
      chordDirs[i] = rawDir;
    }

    // Symmetric straight-run segmentation: two adjacent chords belong to the same stem run iff
    // they share stroke continuity (same y-traversal sign — symmetric under reversal!) AND do not
    // turn sharply (<= 14 deg). Curvature is checked symmetrically against both neighbors in the run.
    const chordRunId = new Int32Array(chordCount);
    let currentRun = 0;
    for (let i = 0; i < chordCount; i++) {
      if (!chordEligible[i]) {
        currentRun = 0;
        continue;
      }
      const continuesPrev =
        i > 0 &&
        chordEligible[i - 1] === 1 &&
        chordDirs[i] === chordDirs[i - 1] &&
        (Math.abs(chordAngles[i] - chordAngles[i - 1]) * 180) / Math.PI <= 14.0;
      if (!continuesPrev) {
        currentRun = nextRunId++;
      }
      chordRunId[i] = currentRun;
    }

    for (let i = 0; i < chordCount; i++) {
      if (!chordEligible[i]) continue;
      const rId = chordRunId[i];
      let maxNeighborTurnDeg = 0;
      let neighborCount = 0;
      let sumNeighborTurnDeg = 0;
      if (i > 0 && chordEligible[i - 1] && chordDirs[i - 1] === chordDirs[i]) {
        const d = (Math.abs(chordAngles[i] - chordAngles[i - 1]) * 180) / Math.PI;
        sumNeighborTurnDeg += d;
        maxNeighborTurnDeg = Math.max(maxNeighborTurnDeg, d);
        neighborCount++;
      }
      if (i + 1 < chordCount && chordEligible[i + 1] && chordDirs[i + 1] === chordDirs[i]) {
        const d = (Math.abs(chordAngles[i + 1] - chordAngles[i]) * 180) / Math.PI;
        sumNeighborTurnDeg += d;
        maxNeighborTurnDeg = Math.max(maxNeighborTurnDeg, d);
        neighborCount++;
      }
      const avgTurnDeg = neighborCount > 0 ? sumNeighborTurnDeg / neighborCount : 0;
      // Reject chords sitting on a strongly curving arc (circle/oval)
      const curved = neighborCount >= 1 && (avgTurnDeg > 10.5 || maxNeighborTurnDeg > 16.5);
      samples.push({
        theta: chordAngles[i],
        weight: chordWeights[i],
        curved,
        runId: rId,
      });
    }
  }

  const summarizeSamples = (subset: readonly StemChordSample[]) => {
    let weight = 0;
    let sumSin = 0;
    let sumCos = 0;
    const runWeights = new Map<number, number>();

    for (const s of subset) {
      if (s.curved) continue;
      weight += s.weight;
      sumSin += s.weight * Math.sin(s.theta);
      sumCos += s.weight * Math.cos(s.theta);
      runWeights.set(s.runId, (runWeights.get(s.runId) ?? 0) + s.weight);
    }

    let substantialRuns = 0;
    for (const w of runWeights.values()) {
      if (w >= 10) substantialRuns++;
    }

    const resultant = weight > 1e-6 ? Math.hypot(sumSin, sumCos) / weight : 0;
    const meanTheta = weight > 1e-6 ? Math.atan2(sumSin, sumCos) : 0;

    let weightedSqErrRad = 0;
    if (weight > 1e-6) {
      for (const s of subset) {
        if (s.curved) continue;
        const diff = s.theta - meanTheta;
        weightedSqErrRad += s.weight * diff * diff;
      }
    }
    const angularSpreadDeg =
      weight > 1e-6 ? (Math.sqrt(weightedSqErrRad / weight) * 180) / Math.PI : 90;

    return { weight, resultant, meanTheta, angularSpreadDeg, substantialRuns };
  };

  let totalVerticalWeight = 0;
  for (const s of samples) {
    totalVerticalWeight += s.weight;
  }

  const allStats = summarizeSamples(samples);
  const straightFraction =
    totalVerticalWeight > 1e-6 ? allStats.weight / totalVerticalWeight : 0;

  // Build per-run straight stem descriptors (completely direction-independent!)
  interface StraightRunSummary {
    runId: number;
    weight: number;
    meanTheta: number;
    spreadDeg: number;
    chords: StemChordSample[];
  }
  const byRun = new Map<number, StemChordSample[]>();
  for (const s of samples) {
    if (s.curved) continue;
    let list = byRun.get(s.runId);
    if (!list) {
      list = [];
      byRun.set(s.runId, list);
    }
    list.push(s);
  }
  const substantialRuns: StraightRunSummary[] = [];
  for (const [runId, chords] of byRun.entries()) {
    const st = summarizeSamples(chords);
    if (st.weight >= 10 && st.angularSpreadDeg <= 8.0) {
      substantialRuns.push({
        runId,
        weight: st.weight,
        meanTheta: st.meanTheta,
        spreadDeg: st.angularSpreadDeg,
        chords,
      });
    }
  }

  // Undirected parallel stem-cluster detection:
  // Finds the strongest coherent cluster of >= 2 parallel straight stems (within +/- 6.5 deg)
  // regardless of which direction any stroke or contour was traced.
  const CLUSTER_RADIUS_RAD = (6.5 * Math.PI) / 180;
  let bestCluster: {
    stats: ReturnType<typeof summarizeSamples>;
    runIds: Set<number>;
  } | null = null;

  if (straightFraction >= 0.55 && substantialRuns.length >= 2) {
    for (const seed of substantialRuns) {
      const clusterChords: StemChordSample[] = [];
      const runIds = new Set<number>();
      for (const r of substantialRuns) {
        if (Math.abs(r.meanTheta - seed.meanTheta) <= CLUSTER_RADIUS_RAD) {
          runIds.add(r.runId);
          for (const c of r.chords) clusterChords.push(c);
        }
      }
      if (runIds.size < 2) continue;
      const stats = summarizeSamples(clusterChords);
      if (
        stats.weight < 28 ||
        stats.weight < allStats.weight * 0.4 ||
        stats.resultant < 0.985 ||
        stats.angularSpreadDeg > 8.0
      ) {
        continue;
      }
      if (
        !bestCluster ||
        stats.weight > bestCluster.stats.weight + 0.5 ||
        (Math.abs(stats.weight - bestCluster.stats.weight) <= 0.5 &&
          stats.angularSpreadDeg < bestCluster.stats.angularSpreadDeg)
      ) {
        bestCluster = { stats, runIds };
      }
    }
  }

  // Reject opposing-slant ambiguity even when both opposing sides have >= 2 parallel strokes:
  // if a disjoint runner-up cluster has >= 70% of the best cluster's weight AND differs by > 22 deg,
  // the figure has conflicting stem populations -> do NOT promote either side!
  let clusterValid = false;
  if (bestCluster) {
    let runnerUpWeight = 0;
    let runnerUpTheta = 0;
    for (const seed of substantialRuns) {
      if (bestCluster.runIds.has(seed.runId)) continue;
      let w = 0;
      let sSin = 0;
      let sCos = 0;
      for (const r of substantialRuns) {
        if (bestCluster.runIds.has(r.runId)) continue;
        if (Math.abs(r.meanTheta - seed.meanTheta) <= CLUSTER_RADIUS_RAD) {
          w += r.weight;
          sSin += r.weight * Math.sin(r.meanTheta);
          sCos += r.weight * Math.cos(r.meanTheta);
        }
      }
      if (w > runnerUpWeight) {
        runnerUpWeight = w;
        runnerUpTheta = Math.atan2(sSin, sCos);
      }
    }
    const opposingConflict =
      runnerUpWeight >= bestCluster.stats.weight * 0.7 &&
      (Math.abs(runnerUpTheta - bestCluster.stats.meanTheta) * 180) / Math.PI > 22.0;
    clusterValid = !opposingConflict;
  }

  let chosen = allStats;
  let reliable = false;

  if (clusterValid && bestCluster) {
    chosen = bestCluster.stats;
    reliable = true;
  } else {
    // Strict reliability gate for single-stem / general glyphs (completely invariant to draw direction):
    // - >= 22u of straight vertical body stem span (rejects single points, tiny strokes, pure circles)
    // - straightFraction >= 0.55 (rejects mostly-curved ovals with a tiny straight tangent)
    // - resultant >= 0.96 AND angularSpreadDeg <= 12.5 deg (rejects X-intersections, opposite slants, circles)
    reliable =
      allStats.weight >= 22 &&
      straightFraction >= 0.55 &&
      allStats.resultant >= 0.96 &&
      allStats.angularSpreadDeg <= 12.5;
  }

  const slantDeg = reliable ? (chosen.meanTheta * 180) / Math.PI : 0;

  const out: GlyphBodySlantEstimate = {
    slantDeg: Number(slantDeg.toFixed(2)),
    reliable,
    angularSpreadDeg: Number(chosen.angularSpreadDeg.toFixed(2)),
    stemWeightU: Number(chosen.weight.toFixed(2)),
  };
  glyphSlantCache.set(glyph, out);
  return out;
}

interface LinkSeamMetrics {
  eligible: boolean;
  isActive: boolean;
  isGoodActive: boolean;
  isAwkwardActive: boolean;
  score: number;
  planCost: number;
  connectorLen: number;
  heightDrop: number;
  seamAngleDiff: number;
}

function wrapAngleDiffRad(a: number, b: number): number {
  let d = Math.abs(a - b) % (2 * Math.PI);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d;
}

/**
 * Walks along `main` from `startIdx` in direction `dir` (-1 or +1) by physical arc distance `targetArcU`,
 * interpolating the exact point on the segment where `targetArcU` is reached.
 * Completely independent of sampling point density and ignores repeated zero-length points.
 */
function walkStrokeByArcDistance(
  main: readonly { x: number; y: number }[],
  startIdx: number,
  dir: -1 | 1,
  targetArcU: number
): { pt: SimplePt; walkedU: number } | null {
  let acc = 0;
  let prev = main[startIdx];
  let idx = startIdx + dir;
  let lastValid = prev;

  while (idx >= 0 && idx < main.length) {
    const cur = main[idx];
    const seg = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    if (seg >= 1e-6) {
      if (acc + seg >= targetArcU) {
        const remain = targetArcU - acc;
        const t = remain / seg;
        return {
          pt: {
            x: prev.x + (cur.x - prev.x) * t,
            y: prev.y + (cur.y - prev.y) * t,
          },
          walkedU: targetArcU,
        };
      }
      acc += seg;
      lastValid = cur;
    }
    prev = cur;
    idx += dir;
  }

  if (acc >= 1.5) {
    return { pt: lastValid, walkedU: acc };
  }
  return null;
}

/**
 * Measures local stroke tangent at `idx` using physical arc-length distance (`arcDistU`, default 8.0u in refXHeight=40)
 * instead of a fixed point-index offset. Invariant to stroke point density and repeated points.
 */
export function measureLocalStrokeTangentRad(
  main: readonly { x: number; y: number }[],
  idx: number,
  towardsEnd: boolean,
  arcDistU = TANGENT_ARC_DIST_U
): number | null {
  if (main.length < 2) return null;
  const clamped = Math.max(0, Math.min(main.length - 1, idx));
  const p = main[clamped];
  const primaryDir: -1 | 1 = towardsEnd ? -1 : 1;
  const fallbackDir: -1 | 1 = towardsEnd ? 1 : -1;

  const primary = walkStrokeByArcDistance(main, clamped, primaryDir, arcDistU);
  let dx = 0;
  let dy = 0;
  if (primary && primary.walkedU >= 2.0) {
    dx = towardsEnd ? p.x - primary.pt.x : primary.pt.x - p.x;
    dy = towardsEnd ? p.y - primary.pt.y : primary.pt.y - p.y;
  } else {
    const fallback = walkStrokeByArcDistance(main, clamped, fallbackDir, arcDistU);
    if (!fallback || fallback.walkedU < 1.5) return null;
    // Walking in the opposite direction reverses the vector sign relative to stroke traversal
    dx = towardsEnd ? fallback.pt.x - p.x : p.x - fallback.pt.x;
    dy = towardsEnd ? fallback.pt.y - p.y : p.y - fallback.pt.y;
  }
  if (Math.hypot(dx, dy) < 0.8) return null;
  return Math.atan2(dy, dx);
}

/**
 * Evaluates a single adjacent boundary from penMotion.plan() in whole-word context:
 * - active link cost, connector length, height drop, and arc-length entry/exit direction continuity;
 * - natural pen lift scored neutrally so we NEVER swap just to force more connections.
 */
function measureLinkSeamQuality(
  left: PlacedTrajectoryGlyph,
  right: PlacedTrajectoryGlyph,
  link: PlannedLink | undefined,
  cursiveJoin: number
): LinkSeamMetrics {
  if (!isPairEligibleForSpacing(left, right)) {
    return {
      eligible: false,
      isActive: false,
      isGoodActive: false,
      isAwkwardActive: false,
      score: 0,
      planCost: 0,
      connectorLen: 0,
      heightDrop: 0,
      seamAngleDiff: 0,
    };
  }

  const strength = Math.max(0.25, cursiveJoin);
  // Neutral natural pen-lift baseline: genuinely smooth links (< 11) beat lift cleanly,
  // whereas awkward/stretched links (> 13) do NOT beat a clean natural lift.
  const naturalLiftBaseline = 12.2 * strength;

  if (!link || !link.pts || link.pts.length < 2) {
    return {
      eligible: true,
      isActive: false,
      isGoodActive: false,
      isAwkwardActive: false,
      score: naturalLiftBaseline,
      planCost: link?.cost ?? 18 * strength,
      connectorLen: 0,
      heightDrop: 0,
      seamAngleDiff: 0,
    };
  }

  const pts = link.pts;
  let connectorLen = 0;
  for (let i = 1; i < pts.length; i++) {
    connectorLen += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  const firstPt = pts[0];
  const lastPt = pts[pts.length - 1];
  const heightDrop = Math.abs(lastPt.y - firstPt.y);

  const linkStartAngle = Math.atan2(pts[1].y - firstPt.y, pts[1].x - firstPt.x);
  const linkEndAngle = Math.atan2(
    lastPt.y - pts[pts.length - 2].y,
    lastPt.x - pts[pts.length - 2].x
  );
  const exitTan =
    typeof link.first === 'number'
      ? measureLocalStrokeTangentRad(left.main, link.first, true)
      : null;
  const entryTan =
    typeof link.last === 'number'
      ? measureLocalStrokeTangentRad(right.main, link.last, false)
      : null;

  // Use undirected tangent min-angle for robustness on bidirectional strokes
  const exitDiff =
    exitTan !== null
      ? Math.min(
          wrapAngleDiffRad(exitTan, linkStartAngle),
          wrapAngleDiffRad(exitTan + Math.PI, linkStartAngle)
        )
      : 0;
  const entryDiff =
    entryTan !== null
      ? Math.min(
          wrapAngleDiffRad(entryTan, linkEndAngle),
          wrapAngleDiffRad(entryTan + Math.PI, linkEndAngle)
        )
      : 0;
  const seamAngleDiff = exitDiff + entryDiff;

  const basePlanCost = link.cost ?? 12;
  const lengthPenalty = Math.max(0, connectorLen - 22) * 0.28;
  const dropPenalty = Math.max(0, heightDrop - 16) * 0.16;
  const anglePenalty = seamAngleDiff * 1.1;
  const score = basePlanCost + lengthPenalty + dropPenalty + anglePenalty;

  const isGoodActive =
    basePlanCost <= 10.5 * Math.max(0.5, strength) && connectorLen <= 28 && heightDrop <= 22;
  const isAwkwardActive =
    score > 13.2 * Math.max(0.5, strength) || connectorLen > 32 || heightDrop > 28;

  return {
    eligible: true,
    isActive: true,
    isGoodActive,
    isAwkwardActive,
    score,
    planCost: basePlanCost,
    connectorLen,
    heightDrop,
    seamAngleDiff,
  };
}

interface ContextualWordEvaluation {
  totalScore: number;
  seamTotal: number;
  collisionPenalty: number;
  pairMetrics: LinkSeamMetrics[];
  slants: GlyphBodySlantEstimate[];
  slantPenalties: number[];
  totalSlantPenalty: number;
}

function evaluateContextualWordQuality(
  placed: readonly PlacedTrajectoryGlyph[],
  glyphs: readonly GlyphSample[],
  evalRes: WordPlacementEval,
  cursiveJoin: number
): ContextualWordEvaluation {
  const n = placed.length;
  const pairMetrics: LinkSeamMetrics[] = [];
  let seamTotal = 0;

  for (let i = 1; i < n; i++) {
    const m = measureLinkSeamQuality(
      placed[i - 1],
      placed[i],
      evalRes.route.links[i - 1],
      cursiveJoin
    );
    pairMetrics.push(m);
    seamTotal += m.score;
  }

  const slants = glyphs.map((g) => estimateGlyphBodySlant(g));
  const slantPenalties = new Array<number>(n).fill(0);
  let totalSlantPenalty = 0;

  for (let i = 0; i < n; i++) {
    if (!slants[i].reliable) continue;
    let refSum = 0;
    let refCount = 0;
    if (
      i > 0 &&
      slants[i - 1].reliable &&
      placed[i - 1].letters > 0 &&
      placed[i - 1].letters === placed[i].letters
    ) {
      refSum += slants[i - 1].slantDeg;
      refCount++;
    }
    if (
      i + 1 < n &&
      slants[i + 1].reliable &&
      placed[i + 1].letters > 0 &&
      placed[i + 1].letters === placed[i].letters
    ) {
      refSum += slants[i + 1].slantDeg;
      refCount++;
    }
    if (refCount === 0) continue;
    const neighborSlant = refSum / refCount;
    const diff = Math.abs(slants[i].slantDeg - neighborSlant);
    // Tolerate natural handwriting variation up to 10 deg; penalize anomalous slant outliers
    if (diff > 10) {
      const p = Math.min(14, (diff - 10) * 0.42);
      slantPenalties[i] = p;
      totalSlantPenalty += p;
    }
  }

  const collisionPenalty =
    evalRes.loopIntersections * 50 +
    evalRes.descenderCollision * 10 +
    evalRes.collisionScore * 10;

  return {
    totalScore: seamTotal + totalSlantPenalty + collisionPenalty,
    seamTotal,
    collisionPenalty,
    pairMetrics,
    slants,
    slantPenalties,
    totalSlantPenalty,
  };
}

/**
 * Calibrated contextual preference penalty (in Step 3C seam-score units) when swapping
 * between two CONFIDENTLY classified opposite descender shapes ('open-tail' <-> 'closed-loop').
 * Rationale:
 * - Typical awkward->smooth join improvement is 4..14 units; CONTEXT_MIN_GAIN is 1.25 units.
 * - A slight join edge between two already-smooth forms is typically 0.3..1.9 units.
 * - At 2.2 units, a smooth same-class alternative wins over a slightly smoother opposite-class
 *   form (preserving open tail vs closed loop symmetrically), while a genuinely large seam rescue
 *   (> 3.45 units with no compatible same-class option) is still permitted (not a rigid ban).
 * - Never overrides physical margins, collision/interline guards, or user locks.
 */
export const DESCENDER_CLASS_MISMATCH_PENALTY = 2.2;

/**
 * Comparable contextual score when comparing candidate `candCtxEval` (replacing `tokenIdx`)
 * against baseline `baseCtxEval`:
 * 1) NEVER rewards an alternative for lacking a measurable slant angle when the original glyph
 *    had a reliable slant measurement.
 * 2) Applies a symmetric calibrated penalty (DESCENDER_CLASS_MISMATCH_PENALTY) when BOTH
 *    original glyph and candidate have a confident ('reliable: true') opposite descender class
 *    ('open-tail' <-> 'closed-loop'), so comparable-quality swaps preserve the writer's tail/loop form.
 */
function comparableCandidateScore(
  baseCtxEval: ContextualWordEvaluation,
  candCtxEval: ContextualWordEvaluation,
  tokenIdx: number,
  originalGlyph?: GlyphSample,
  candidateGlyph?: GlyphSample
): { comparableCandTotal: number; comparableSlantGain: number; descenderPenalty: number } {
  const baseRel = baseCtxEval.slants[tokenIdx]?.reliable ?? false;
  const candRel = candCtxEval.slants[tokenIdx]?.reliable ?? false;

  let descenderPenalty = 0;
  if (originalGlyph && candidateGlyph) {
    const origDesc = classifyGlyphDescender(originalGlyph);
    const candDesc = classifyGlyphDescender(candidateGlyph);
    if (
      origDesc.reliable &&
      candDesc.reliable &&
      ((origDesc.kind === 'open-tail' && candDesc.kind === 'closed-loop') ||
        (origDesc.kind === 'closed-loop' && candDesc.kind === 'open-tail'))
    ) {
      descenderPenalty = DESCENDER_CLASS_MISMATCH_PENALTY;
    }
  }

  // If candidate lost slant measurability while baseline had a measurable slant,
  // carry forward at least the baseline slant penalty so missing data never looks like improvement.
  if (baseRel && !candRel) {
    const preservedSlantPenalty = Math.max(
      candCtxEval.totalSlantPenalty,
      baseCtxEval.totalSlantPenalty
    );
    return {
      comparableCandTotal:
        candCtxEval.seamTotal +
        preservedSlantPenalty +
        candCtxEval.collisionPenalty +
        descenderPenalty,
      comparableSlantGain: 0,
      descenderPenalty,
    };
  }

  return {
    comparableCandTotal: candCtxEval.totalScore + descenderPenalty,
    comparableSlantGain: baseCtxEval.totalSlantPenalty - candCtxEval.totalSlantPenalty,
    descenderPenalty,
  };
}

/** Clips a closed 2D polygon to the half-plane y >= yMin (Sutherland-Hodgman). */
function clipPolygonBelowY(poly: readonly SimplePt[], yMin: number): SimplePt[] {
  if (poly.length < 3) return [];
  const out: SimplePt[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const aIn = a.y >= yMin;
    const bIn = b.y >= yMin;
    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const dy = b.y - a.y;
      const t = Math.abs(dy) > 1e-9 ? (yMin - a.y) / dy : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: yMin });
    } else if (!aIn && bIn) {
      const dy = b.y - a.y;
      const t = Math.abs(dy) > 1e-9 ? (yMin - a.y) / dy : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: yMin });
      out.push(b);
    }
  }
  return out;
}

function polygonAreaAndPerimeter(poly: readonly SimplePt[]): { area: number; perimeter: number } {
  if (poly.length < 3) return { area: 0, perimeter: 0 };
  let sum2 = 0;
  let perim = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum2 += a.x * b.y - b.x * a.y;
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return { area: Math.abs(sum2) * 0.5, perimeter: perim };
}

/** Fast raw input-size safety cap (matches penMotion.js limit) — never penalizes dense linear/dup points <= 20k */
const MAX_DESCENDER_RAW_SAFETY_POINTS = 20000;
/** Geometric complexity cap evaluated AFTER O(n) canonical collapse (№19) */
const MAX_DESCENDER_CANONICAL_POINTS = 600;
const MAX_DESCENDER_STROKE_ARC_U = 420;
const MAX_DESCENDER_SEGMENTS = 180;
const MAX_DESCENDER_PAIR_CHECKS = 4000;
const MAX_DESCENDER_POLY_EVALS = 180;

/**
 * Classifies a trajectory glyph's descender shape geometrically ('none' | 'open-tail' | 'closed-loop' | 'ambiguous'):
 * - Direction-invariant (identical in forward and reverse stroke order via symmetric arc resampling).
 * - Point-density invariant (№19): separates fast raw input-size safety check (20,000 pts) from
 *   geometric complexity budget evaluated AFTER O(n) canonical collapse, so duplicated points,
 *   exact midpoints, and uneven linear subdivisions produce identical classification.
 * - Strictly bounded BEFORE O(M^2) pair scans (Review #10 P2): pathological coiled spirals return
 *   `{ kind: 'ambiguous', reliable: false, budgetExceeded: true }` quickly without mutating the glyph.
 */
export function classifyGlyphDescender(glyph: GlyphSample): GlyphDescenderClassification {
  const cached = glyphDescenderCache.get(glyph);
  if (cached) return cached;

  if (!glyph.penPaths || glyph.penPaths.length === 0 || glyph.refXHeightPx <= 0) {
    const res: GlyphDescenderClassification = {
      kind: 'none',
      reliable: true,
      descenderDepthU: 0,
      enclosedAreaU2: 0,
      minInkGapU: Infinity,
    };
    glyphDescenderCache.set(glyph, res);
    return res;
  }

  const baseU = glyph.height * glyph.baselineRatio;
  const scaleTo40 = 40 / glyph.refXHeightPx;

  let globalMaxY = -Infinity;
  let budgetExceeded = false;
  const descenderStrokes: SimplePt[][] = [];

  for (const rawStroke of glyph.penPaths) {
    if (!rawStroke || rawStroke.length < 2) continue;

    // 1) Fast raw input-size safety guard BEFORE allocations
    if (rawStroke.length > MAX_DESCENDER_RAW_SAFETY_POINTS) {
      let hasDeepPoint = false;
      const stride = Math.max(1, Math.floor(rawStroke.length / 2000));
      for (let i = 0; i < rawStroke.length; i += stride) {
        const y = (rawStroke[i][1] / 4 - baseU) * scaleTo40;
        if (y > globalMaxY) globalMaxY = y;
        if (y >= 10) hasDeepPoint = true;
      }
      if (hasDeepPoint) budgetExceeded = true;
      continue;
    }

    // 2) Single O(n) pass for vertical depth and physical arc length (invariant to duplicates/subdivisions!)
    let strokeMaxY = -Infinity;
    let strokeArcU = 0;
    let prevX = (rawStroke[0][0] / 4) * scaleTo40;
    let prevY = (rawStroke[0][1] / 4 - baseU) * scaleTo40;
    if (prevY > strokeMaxY) strokeMaxY = prevY;
    if (prevY > globalMaxY) globalMaxY = prevY;

    let arcTooLong = false;
    for (let i = 1; i < rawStroke.length; i++) {
      const x = (rawStroke[i][0] / 4) * scaleTo40;
      const y = (rawStroke[i][1] / 4 - baseU) * scaleTo40;
      if (y > strokeMaxY) strokeMaxY = y;
      if (y > globalMaxY) globalMaxY = y;
      strokeArcU += Math.hypot(x - prevX, y - prevY);
      prevX = x;
      prevY = y;
      if (strokeArcU > MAX_DESCENDER_STROKE_ARC_U) {
        arcTooLong = true;
      }
    }

    if (strokeMaxY < 10) continue;

    if (arcTooLong) {
      budgetExceeded = true;
      continue;
    }

    // 3) O(n) canonical collapse BEFORE geometric point-count complexity budget (№19)
    const rawCanonIn: CanonicalTrajectoryPoint[] = new Array(rawStroke.length);
    for (let i = 0; i < rawStroke.length; i++) {
      const x = (rawStroke[i][0] / 4) * scaleTo40;
      const y = (rawStroke[i][1] / 4 - baseU) * scaleTo40;
      const r =
        typeof rawStroke[i][2] === 'number' && rawStroke[i][2] > 0
          ? (rawStroke[i][2] / 4) * scaleTo40
          : 1.5;
      const a = typeof rawStroke[i][3] === 'number' ? rawStroke[i][3] : 235;
      rawCanonIn[i] = { x, y, r, a };
    }
    const canonical = canonicalizePenStroke(rawCanonIn);
    if (canonical.length > MAX_DESCENDER_CANONICAL_POINTS) {
      budgetExceeded = true;
      continue;
    }

    const pts: SimplePt[] = new Array(canonical.length);
    for (let i = 0; i < canonical.length; i++) {
      pts[i] = { x: canonical[i].x, y: canonical[i].y, r: canonical[i].r };
    }
    descenderStrokes.push(pts);
  }

  const descenderDepthU = Number.isFinite(globalMaxY) ? Math.max(0, globalMaxY) : 0;
  if (descenderDepthU < 10) {
    const res: GlyphDescenderClassification = {
      kind: 'none',
      reliable: true,
      descenderDepthU: Number(descenderDepthU.toFixed(2)),
      enclosedAreaU2: 0,
      minInkGapU: Infinity,
    };
    glyphDescenderCache.set(glyph, res);
    return res;
  }

  if (descenderStrokes.length === 0 && budgetExceeded) {
    const res: GlyphDescenderClassification = {
      kind: 'ambiguous',
      reliable: false,
      descenderDepthU: Number(descenderDepthU.toFixed(2)),
      enclosedAreaU2: 0,
      minInkGapU: Infinity,
      budgetExceeded: true,
    };
    glyphDescenderCache.set(glyph, res);
    return res;
  }

  let hasConfidentClosedLoop = false;
  let hasAmbiguousClosure = false;
  let bestEnclosedAreaU2 = 0;
  let bestMinInkGapU = Infinity;
  let totalPairChecks = 0;
  let totalPolyEvals = 0;

  for (const strokePts of descenderStrokes) {
    if (budgetExceeded) break;
    const resampled = resampleSingleStrokeForMeasurement(strokePts, DESCENDER_RESAMPLE_ARC_U);
    const m = resampled.length;
    if (m < 4) continue;

    const segCount = m - 1;
    if (segCount > MAX_DESCENDER_SEGMENTS) {
      budgetExceeded = true;
      break;
    }

    const cumArc = new Float64Array(m);
    for (let i = 1; i < m; i++) {
      cumArc[i] =
        cumArc[i - 1] +
        Math.hypot(resampled[i].x - resampled[i - 1].x, resampled[i].y - resampled[i - 1].y);
    }

    // Precompute segment bounding boxes & maxY for fast pruning
    const segMinX = new Float64Array(segCount);
    const segMaxX = new Float64Array(segCount);
    const segMinY = new Float64Array(segCount);
    const segMaxY = new Float64Array(segCount);
    const segMaxR = new Float64Array(segCount);
    for (let i = 0; i < segCount; i++) {
      const a = resampled[i];
      const b = resampled[i + 1];
      segMinX[i] = Math.min(a.x, b.x);
      segMaxX[i] = Math.max(a.x, b.x);
      segMinY[i] = Math.min(a.y, b.y);
      segMaxY[i] = Math.max(a.y, b.y);
      segMaxR[i] = Math.max(a.r ?? 1.5, b.r ?? 1.5);
    }

    let stopStroke = false;
    for (let i = 0; i < segCount - 2 && !stopStroke; i++) {
      for (let j = i + 2; j < segCount; j++) {
        // Require meaningful physical arc span along the stroke (>= 18u) so sharp corners never false-trigger
        const arcSpan = (cumArc[j] + cumArc[j + 1]) * 0.5 - (cumArc[i] + cumArc[i + 1]) * 0.5;
        if (arcSpan < 18.0) continue;

        // Fast AABB pruning: only pairs within max ink-touch + ambiguity tolerance (~6u + radii) can close a cavity
        const pad = segMaxR[i] + segMaxR[j] + 5.5;
        if (
          segMaxX[i] + pad < segMinX[j] ||
          segMaxX[j] + pad < segMinX[i] ||
          segMaxY[i] + pad < segMinY[j] ||
          segMaxY[j] + pad < segMinY[i]
        ) {
          continue;
        }

        totalPairChecks++;
        if (totalPairChecks > MAX_DESCENDER_PAIR_CHECKS) {
          budgetExceeded = true;
          stopStroke = true;
          break;
        }

        const a0 = resampled[i];
        const a1 = resampled[i + 1];
        const b0 = resampled[j];
        const b1 = resampled[j + 1];

        const { dist, s, t } = segmentToSegmentClosest(a0, a1, b0, b1);
        const rP = (a0.r ?? 1.5) + ((a1.r ?? 1.5) - (a0.r ?? 1.5)) * s;
        const rQ = (b0.r ?? 1.5) + ((b1.r ?? 1.5) - (b0.r ?? 1.5)) * t;
        const inkGap = dist - (rP + rQ);
        if (inkGap > 4.5) continue;

        // Check that the sub-loop actually dips deep into the descender zone (y >= 12)
        let subMaxY = -Infinity;
        for (let k = i + 1; k <= j; k++) {
          if (resampled[k].y > subMaxY) subMaxY = resampled[k].y;
        }
        if (subMaxY < 12) continue;

        totalPolyEvals++;
        if (totalPolyEvals > MAX_DESCENDER_POLY_EVALS) {
          budgetExceeded = true;
          stopStroke = true;
          break;
        }

        // Build closed candidate sub-loop polygon P -> resampled[i+1..j] -> Q -> P
        const pClose: SimplePt = {
          x: a0.x + (a1.x - a0.x) * s,
          y: a0.y + (a1.y - a0.y) * s,
        };
        const qClose: SimplePt = {
          x: b0.x + (b1.x - b0.x) * t,
          y: b0.y + (b1.y - b0.y) * t,
        };
        const poly: SimplePt[] = [pClose];
        for (let k = i + 1; k <= j; k++) {
          poly.push(resampled[k]);
        }
        if (Math.hypot(qClose.x - pClose.x, qClose.y - pClose.y) > 1e-4) {
          poly.push(qClose);
        }

        // Clip strictly to descender half-plane (y >= -2) so upper-body ovals (e.g. «д» bowl) yield 0 area!
        const descPoly = clipPolygonBelowY(poly, -2.0);
        const { area: descAreaU2, perimeter: descPerimU } = polygonAreaAndPerimeter(descPoly);
        const cavityWidthU = descPerimU > 1e-6 ? (2 * descAreaU2) / descPerimU : 0;

        if (descAreaU2 < 22) continue;

        // Direction-invariant neck-pinch check:
        const midX = (pClose.x + qClose.x) * 0.5;
        const midY = (pClose.y + qClose.y) * 0.5;
        let farX = midX;
        let farY = midY;
        let farDistSq = -1;
        for (const v of descPoly) {
          const dSq = (v.x - midX) * (v.x - midX) + (v.y - midY) * (v.y - midY);
          if (dSq > farDistSq) {
            farDistSq = dSq;
            farX = v.x;
            farY = v.y;
          }
        }
        const axisLen = Math.sqrt(Math.max(0, farDistSq));
        let maxInteriorWidth = 0;
        if (axisLen > 1e-6) {
          const perpX = -(farY - midY) / axisLen;
          const perpY = (farX - midX) / axisLen;
          let minP = Infinity;
          let maxP = -Infinity;
          for (const v of descPoly) {
            const proj = (v.x - midX) * perpX + (v.y - midY) * perpY;
            if (proj < minP) minP = proj;
            if (proj > maxP) maxP = proj;
          }
          maxInteriorWidth = maxP - minP;
        }

        // Non-touching gap (inkGap > 0) MUST actually pinch back inward after bulging wider!
        const hasRealNeckPinch =
          inkGap <= 0 ||
          (maxInteriorWidth >= dist * 1.35 && maxInteriorWidth >= dist + 2.5);
        if (!hasRealNeckPinch) continue;

        if (descAreaU2 > bestEnclosedAreaU2) bestEnclosedAreaU2 = descAreaU2;
        if (inkGap < bestMinInkGapU) bestMinInkGapU = inkGap;

        if (inkGap <= 0.75 && descAreaU2 >= 55 && cavityWidthU >= 2.2) {
          hasConfidentClosedLoop = true;
          if (totalPairChecks > 500) {
            stopStroke = true;
            break;
          }
        } else if (
          (inkGap <= 4.5 && descAreaU2 >= 55 && cavityWidthU >= 2.2) ||
          (inkGap <= 0.75 && descAreaU2 >= 22)
        ) {
          hasAmbiguousClosure = true;
        }
      }
    }
  }

  let kind: GlyphDescenderClass;
  let reliable: boolean;
  if (budgetExceeded) {
    kind = 'ambiguous';
    reliable = false;
  } else if (hasConfidentClosedLoop) {
    kind = 'closed-loop';
    reliable = true;
  } else if (hasAmbiguousClosure) {
    kind = 'ambiguous';
    reliable = false;
  } else {
    kind = 'open-tail';
    reliable = true;
  }

  const out: GlyphDescenderClassification = {
    kind,
    reliable,
    descenderDepthU: Number(descenderDepthU.toFixed(2)),
    enclosedAreaU2: Number(bestEnclosedAreaU2.toFixed(2)),
    minInkGapU: Number.isFinite(bestMinInkGapU) ? Number(bestMinInkGapU.toFixed(2)) : Infinity,
    ...(budgetExceeded ? { budgetExceeded: true } : {}),
  };
  glyphDescenderCache.set(glyph, out);
  return out;
}

interface GeomEdgeAnchor {
  /** Local x relative to glyph origin (0..advanceU) in refXHeight=40 units */
  x: number;
  /** Local y relative to baseline (negative = above baseline) in refXHeight=40 units */
  y: number;
  /** Local stroke tangent angle (rad) measured by arc length */
  tanRad: number | null;
  /** Edge support penalty mirroring penMotion anchor scoring */
  edgeScore: number;
}

interface GlyphGeometricProfile {
  advanceU: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  descenderDepthU: number;
  ascenderHeightU: number;
  descender: GlyphDescenderClassification;
  leftAnchors: GeomEdgeAnchor[];
  rightAnchors: GeomEdgeAnchor[];
  slant: GlyphBodySlantEstimate;
  /** Purely geometric tie-breaker key (never uses glyph.id or array order) */
  geomTieKey: number;
}

const glyphGeomProfileCache = new WeakMap<GlyphSample, GlyphGeometricProfile>();

/**
 * Synced 1:1 with `extractCanonicalEdgeAnchors` in `trajectoryRoute.ts` (Task №11):
 * density-invariant physical arc-length anchor extraction shared by cheap pre-scoring and routing.
 */
export function extractEdgeAnchorsForSide(
  mainPts: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  side: 0 | 1
): GeomEdgeAnchor[] {
  return extractCanonicalEdgeAnchors(mainPts, cumArc, side).map((ea) => ({
    x: ea.x,
    y: ea.y,
    tanRad: ea.tanRad,
    edgeScore: ea.score,
  }));
}

function getGlyphGeometricProfile(glyph: GlyphSample): GlyphGeometricProfile {
  const cached = glyphGeomProfileCache.get(glyph);
  if (cached) return cached;

  const baseU = glyph.height * glyph.baselineRatio;
  const scaleTo40 = glyph.refXHeightPx > 0 ? 40 / glyph.refXHeightPx : 1;
  const lb = glyph.leftBearing ?? 0;
  const rb = glyph.rightBearing ?? 0;
  const advanceU = glyph.width * scaleTo40 + (lb + rb) * 40;

  let mainPts: CanonicalTrajectoryPoint[] = [];
  let mainArcLen = -1;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let totalArcLen = 0;

  const strokes = glyph.penPaths ?? [];
  for (const raw of strokes) {
    if (!raw || raw.length === 0) continue;
    const pts: CanonicalTrajectoryPoint[] = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      pts[i] = {
        x: (raw[i][0] / 4) * scaleTo40 + lb * 40,
        y: (raw[i][1] / 4 - baseU) * scaleTo40,
        r: (raw[i][2] / 4) * scaleTo40,
        a: raw[i][3],
      };
    }
    const canon = canonicalizePenStroke(pts);
    let strokeArc = 0;
    for (let i = 0; i < canon.length; i++) {
      const p = canon[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (i > 0) {
        const seg = Math.hypot(p.x - canon[i - 1].x, p.y - canon[i - 1].y);
        strokeArc += seg;
        totalArcLen += seg;
      }
    }
    // Select main stroke by physical arc length (never raw point count, so densely-sampled tiny strokes never hijack!)
    if (strokeArc > mainArcLen) {
      mainArcLen = strokeArc;
      mainPts = canon;
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = advanceU;
    minY = -40;
    maxY = 0;
  }

  const descenderDepthU = Math.max(0, maxY);
  const ascenderHeightU = Math.max(0, -minY - 40);
  const descender = classifyGlyphDescender(glyph);
  const mainCumArc = buildCumulativeArc(mainPts);

  const leftAnchors = extractEdgeAnchorsForSide(mainPts, mainCumArc, 0);
  const rightAnchors = extractEdgeAnchorsForSide(mainPts, mainCumArc, 1);
  const slant = estimateGlyphBodySlant(glyph);

  // Purely geometric tie key (invariant to glyph.id and array order)
  const laY = leftAnchors[0]?.y ?? 0;
  const raY = rightAnchors[0]?.y ?? 0;
  const geomTieKey =
    Math.round(advanceU * 100) * 1e-3 +
    Math.round(laY * 100) * 1e-6 +
    Math.round(raY * 100) * 1e-9 +
    Math.round(maxY * 100) * 1e-11 +
    Math.round(totalArcLen * 10) * 1e-13;

  const profile: GlyphGeometricProfile = {
    advanceU,
    minX,
    maxX,
    minY,
    maxY,
    descenderDepthU,
    ascenderHeightU,
    descender,
    leftAnchors,
    rightAnchors,
    slant,
    geomTieKey,
  };
  glyphGeomProfileCache.set(glyph, profile);
  return profile;
}

/**
 * Cheap O(1) geometric compatibility pre-score for a candidate alternative `alt` at `tokenIdx`
 * BEFORE calling expensive placeTrajectoryWord + penMotion.plan().
 * Strictly independent of glyph.id and bank array ordering.
 */
function scoreCandidateByCheapGeometry(params: {
  alt: GlyphSample;
  currentGlyph: GlyphSample;
  leftGlyph: GlyphSample | null;
  rightGlyph: GlyphSample | null;
  leftEligible: boolean;
  rightEligible: boolean;
  gapBeforeU: number;
  gapAfterU: number;
  remainingWidthBudgetU: number;
  lineStepMm: number;
  effectiveXHeightMm: number;
  cursiveJoin: number;
}): { score: number; geomTieKey: number } {
  const {
    alt,
    currentGlyph,
    leftGlyph,
    rightGlyph,
    leftEligible,
    rightEligible,
    gapBeforeU,
    gapAfterU,
    remainingWidthBudgetU,
    lineStepMm,
    effectiveXHeightMm,
    cursiveJoin,
  } = params;

  const altProf = getGlyphGeometricProfile(alt);
  const curProf = getGlyphGeometricProfile(currentGlyph);
  const strength = Math.max(0.25, cursiveJoin);
  const naturalLift = 12.2 * strength;

  const bestPairEst = (
    lAnchors: readonly GeomEdgeAnchor[],
    lAdvanceU: number,
    rAnchors: readonly GeomEdgeAnchor[],
    gapU: number
  ): number => {
    if (lAnchors.length === 0 || rAnchors.length === 0) return naturalLift;
    let best = naturalLift;
    for (const a of lAnchors) {
      for (const b of rAnchors) {
        const dx = lAdvanceU + gapU + b.x - a.x;
        const dy = b.y - a.y;
        if (dx < 0.3 || dx > 37 || Math.abs(dy) > 39) continue;
        const chordAngle = Math.atan2(dy, dx);
        const exitDiff =
          a.tanRad !== null
            ? Math.min(
                wrapAngleDiffRad(a.tanRad, chordAngle),
                wrapAngleDiffRad(a.tanRad + Math.PI, chordAngle)
              )
            : 0.3;
        const entryDiff =
          b.tanRad !== null
            ? Math.min(
                wrapAngleDiffRad(b.tanRad, chordAngle),
                wrapAngleDiffRad(b.tanRad + Math.PI, chordAngle)
              )
            : 0.3;
        const est =
          (a.edgeScore + b.edgeScore) * 0.7 +
          Math.abs(dy) * 0.24 +
          dx * 0.26 +
          (exitDiff + entryDiff) * 1.15;
        if (est < best) best = est;
      }
    }
    return best;
  };

  let total = 0;

  if (leftEligible && leftGlyph) {
    const leftProf = getGlyphGeometricProfile(leftGlyph);
    total += bestPairEst(leftProf.rightAnchors, leftProf.advanceU, altProf.leftAnchors, gapBeforeU);
  }
  if (rightEligible && rightGlyph) {
    const rightProf = getGlyphGeometricProfile(rightGlyph);
    total += bestPairEst(altProf.rightAnchors, altProf.advanceU, rightProf.leftAnchors, gapAfterU);
  }

  // Comparable slant check (never reward missing slant reliability!)
  let refSlantSum = 0;
  let refSlantCount = 0;
  if (leftEligible && leftGlyph) {
    const ls = getGlyphGeometricProfile(leftGlyph).slant;
    if (ls.reliable) {
      refSlantSum += ls.slantDeg;
      refSlantCount++;
    }
  }
  if (rightEligible && rightGlyph) {
    const rs = getGlyphGeometricProfile(rightGlyph).slant;
    if (rs.reliable) {
      refSlantSum += rs.slantDeg;
      refSlantCount++;
    }
  }
  if (refSlantCount > 0) {
    const refSlant = refSlantSum / refSlantCount;
    if (altProf.slant.reliable) {
      const diff = Math.abs(altProf.slant.slantDeg - refSlant);
      if (diff > 10) total += Math.min(14, (diff - 10) * 0.42);
    } else if (curProf.slant.reliable) {
      // Do not reward losing measurability in cheap pre-ranking either
      const curDiff = Math.abs(curProf.slant.slantDeg - refSlant);
      if (curDiff > 10) total += Math.min(14, (curDiff - 10) * 0.42);
    }
  }

  // Width / free-room budget penalty
  const widthDeltaU = altProf.advanceU - curProf.advanceU;
  if (Number.isFinite(remainingWidthBudgetU) && widthDeltaU > remainingWidthBudgetU + 0.2) {
    total += 40 + (widthDeltaU - remainingWidthBudgetU);
  }

  // Tight line-step descender pressure (e.g. 5 mm grid vs 10 mm)
  const descenderMm = (altProf.descenderDepthU / 40) * effectiveXHeightMm;
  const safeDescenderMm = Math.max(1.2, lineStepMm - effectiveXHeightMm * 0.85);
  if (descenderMm > safeDescenderMm) {
    total += (descenderMm - safeDescenderMm) * 2.2;
  }

  // Symmetric preference matching final-selection penalty when BOTH forms have confident opposite descender class
  if (
    curProf.descender.reliable &&
    altProf.descender.reliable &&
    ((curProf.descender.kind === 'open-tail' && altProf.descender.kind === 'closed-loop') ||
      (curProf.descender.kind === 'closed-loop' && altProf.descender.kind === 'open-tail'))
  ) {
    total += DESCENDER_CLASS_MISMATCH_PENALTY;
  }

  return { score: total, geomTieKey: altProf.geomTieKey };
}

const MAX_CONTEXT_POSITIONS = 10;
const MAX_CONTEXT_EVALS_PER_WORD = 12;
const CONTEXT_MIN_GAIN = 1.25;

interface ShiftSearchOutcome {
  shifts: number[];
  evalRes: WordPlacementEval;
  cursorAdvanceMm: number;
  renderedLeftExtentMm: number;
  renderedRightExtentMm: number;
  renderedBottomExtentMm: number;
  appliedBelowU: number;
  fitsLeftBound: boolean;
  fitsRightBound: boolean;
}

function searchOptimalShiftsForGlyphs(params: {
  glyphs: readonly GlyphSample[];
  cursiveJoin: number;
  xHeightMm: number;
  widthScale: number;
  letterSpacing: number;
  lineStepMm: number;
  wordScale: number;
  tokenPlans?: readonly TrajectoryTokenPlacement[];
  belowU?: number;
  shiftBudget: number;
  maxRightExtentMm: number;
  minLeftOffsetMm: number;
  exactTiltDeg?: number;
  maxTiltDeg: number;
}): ShiftSearchOutcome {
  const {
    glyphs,
    cursiveJoin,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    wordScale,
    tokenPlans,
    belowU,
    shiftBudget,
    maxRightExtentMm,
    minLeftOffsetMm,
    exactTiltDeg,
    maxTiltDeg,
  } = params;
  const n = glyphs.length;
  const scaleMultiplier = tokenPlans ? 1.0 : MAX_SPRITE_SCALE_JITTER;
  const baseShifts = new Array<number>(n).fill(0);

  const measureWithShifts = (shifts: readonly number[]) => {
    const geom = placeTrajectoryWord({
      glyphs,
      shiftsXHeight: shifts,
      xHeightMm,
      widthScale,
      letterSpacing,
      lineStepMm,
      wordScale,
      tokenPlans,
      belowU,
    });
    const evalRes = evaluateWordPlacement(geom.placed, cursiveJoin, shifts);
    const inkBounds = computePlacedWordInkBoundsMm(
      geom.placed,
      geom.cursorEndU,
      geom.effectiveXHeightMm,
      maxTiltDeg,
      {
        exactTiltDeg,
        scaleMultiplier,
        route: evalRes.route,
      }
    );
    const fitsLeftBound =
      !Number.isFinite(minLeftOffsetMm) || inkBounds.leftMm >= minLeftOffsetMm - 1e-6;
    const fitsRightBound =
      !Number.isFinite(maxRightExtentMm) || inkBounds.rightMm <= maxRightExtentMm + 1e-6;
    return {
      geom,
      evalRes,
      renderedLeftExtentMm: inkBounds.leftMm,
      renderedRightExtentMm: inkBounds.rightMm,
      renderedBottomExtentMm: inkBounds.bottomMm,
      appliedBelowU: geom.belowU,
      fitsLeftBound,
      fitsRightBound,
    };
  };

  const baseMeasured = measureWithShifts(baseShifts);

  if (
    n < 2 ||
    cursiveJoin <= 0 ||
    !baseMeasured.fitsRightBound ||
    !baseMeasured.fitsLeftBound ||
    shiftBudget < TRAJECTORY_SHIFT_CANDIDATES[1] - 1e-9
  ) {
    return {
      shifts: baseShifts,
      evalRes: baseMeasured.evalRes,
      cursorAdvanceMm: baseMeasured.geom.cursorAdvanceMm,
      renderedLeftExtentMm: baseMeasured.renderedLeftExtentMm,
      renderedRightExtentMm: baseMeasured.renderedRightExtentMm,
      renderedBottomExtentMm: baseMeasured.renderedBottomExtentMm,
      appliedBelowU: baseMeasured.appliedBelowU,
      fitsLeftBound: baseMeasured.fitsLeftBound,
      fitsRightBound: baseMeasured.fitsRightBound,
    };
  }

  const problematic: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isPairEligibleForSpacing(baseMeasured.geom.placed[i - 1], baseMeasured.geom.placed[i])) {
      continue;
    }
    const conflict = baseMeasured.evalRes.combinedPairConflicts[i - 1];
    if (conflict.collision > 0.05 || conflict.descenderCollision > 0.05 || conflict.crampedJoin) {
      problematic.push(i);
    }
  }

  let bestShifts = baseShifts;
  let bestEval = baseMeasured.evalRes;
  let bestLeftMm = baseMeasured.renderedLeftExtentMm;
  let bestRightMm = baseMeasured.renderedRightExtentMm;
  let bestBottomMm = baseMeasured.renderedBottomExtentMm;
  let bestCursorMm = baseMeasured.geom.cursorAdvanceMm;
  let bestAppliedBelowU = baseMeasured.appliedBelowU;
  let bestFitsLeft: boolean = baseMeasured.fitsLeftBound;
  let bestFitsRight: boolean = baseMeasured.fitsRightBound;

  if (problematic.length === 0) {
    return {
      shifts: bestShifts,
      evalRes: bestEval,
      cursorAdvanceMm: bestCursorMm,
      renderedLeftExtentMm: bestLeftMm,
      renderedRightExtentMm: bestRightMm,
      renderedBottomExtentMm: bestBottomMm,
      appliedBelowU: bestAppliedBelowU,
      fitsLeftBound: bestFitsLeft,
      fitsRightBound: bestFitsRight,
    };
  }

  const sumShifts = (arr: readonly number[]) => arr.reduce((a, b) => a + b, 0);

  const isBetter = (
    cand: WordPlacementEval,
    candShifts: readonly number[],
    incumbent: WordPlacementEval,
    incumbentShifts: readonly number[]
  ) => {
    // If base had zero collision (cramped join only), require a meaningful plan improvement
    if (baseMeasured.evalRes.collisionScore <= 0.05 && cand.collisionScore <= 0.05) {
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

  const fitsLimits = (shifts: readonly number[], leftMm: number, rightMm: number): boolean => {
    const total = sumShifts(shifts);
    if (total > shiftBudget + 1e-9) return false;
    if (Number.isFinite(minLeftOffsetMm) && leftMm < minLeftOffsetMm - 1e-6) {
      return false;
    }
    if (Number.isFinite(maxRightExtentMm) && rightMm > maxRightExtentMm + 1e-6) {
      return false;
    }
    return true;
  };

  if (problematic.length <= 2) {
    const tryCombo = (idx: number, current: number[]) => {
      if (idx === problematic.length) {
        const total = sumShifts(current);
        if (total <= 1e-9 || total > shiftBudget + 1e-9) return;
        const measured = measureWithShifts(current);
        if (!fitsLimits(current, measured.renderedLeftExtentMm, measured.renderedRightExtentMm)) {
          return;
        }
        if (isBetter(measured.evalRes, current, bestEval, bestShifts)) {
          bestEval = measured.evalRes;
          bestShifts = current.slice();
          bestLeftMm = measured.renderedLeftExtentMm;
          bestRightMm = measured.renderedRightExtentMm;
          bestBottomMm = measured.renderedBottomExtentMm;
          bestCursorMm = measured.geom.cursorAdvanceMm;
          bestAppliedBelowU = measured.appliedBelowU;
          bestFitsLeft = measured.fitsLeftBound;
          bestFitsRight = measured.fitsRightBound;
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
    const working = baseShifts.slice();
    for (let pass = 0; pass < 2; pass++) {
      let changed = false;
      for (const pairIdx of problematic) {
        const prevVal = working[pairIdx];
        let localBestVal = prevVal;
        for (const candShift of TRAJECTORY_SHIFT_CANDIDATES) {
          if (candShift === prevVal) continue;
          working[pairIdx] = candShift;
          if (sumShifts(working) > shiftBudget + 1e-9) continue;
          const measured = measureWithShifts(working);
          if (!fitsLimits(working, measured.renderedLeftExtentMm, measured.renderedRightExtentMm)) {
            continue;
          }
          if (isBetter(measured.evalRes, working, bestEval, bestShifts)) {
            bestEval = measured.evalRes;
            bestShifts = working.slice();
            bestLeftMm = measured.renderedLeftExtentMm;
            bestRightMm = measured.renderedRightExtentMm;
            bestBottomMm = measured.renderedBottomExtentMm;
            bestCursorMm = measured.geom.cursorAdvanceMm;
            bestAppliedBelowU = measured.appliedBelowU;
            bestFitsLeft = measured.fitsLeftBound;
            bestFitsRight = measured.fitsRightBound;
            localBestVal = candShift;
            changed = true;
          }
        }
        working[pairIdx] = localBestVal;
      }
      if (!changed) break;
    }
  }

  return {
    shifts: bestShifts,
    evalRes: bestEval,
    cursorAdvanceMm: bestCursorMm,
    renderedLeftExtentMm: bestLeftMm,
    renderedRightExtentMm: bestRightMm,
    renderedBottomExtentMm: bestBottomMm,
    appliedBelowU: bestAppliedBelowU,
    fitsLeftBound: bestFitsLeft,
    fitsRightBound: bestFitsRight,
  };
}

/**
 * Optimizes inter-token spacing (and, only if a real collision or right-edge overflow still
 * persists, sequential compatible unlocked alternative glyphs in the same bank) for a single
 * trajectory word in B/C mode without global tracking, word exceptions, or glyph distortion.
 *
 * Strictly never modifies A, PNG banks, zero cursiveJoin, digits, punctuation, script boundaries,
 * locked user variants, or internal strokes of an existing ligature.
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
    wordScale = 1.0,
    tokenPlans,
    maxExtraXHeight,
    maxRightExtentMm,
    minLeftOffsetMm,
    belowU: explicitBelowU,
    exactTiltDeg,
    maxTiltDeg = 2.0,
    lockedChars,
    disableContextualSwaps = false,
  } = params;

  const n = tokens.length;
  const rawGlyphs: GlyphSample[] = [];
  for (const t of tokens) {
    if (!t.glyph || !supported(t.glyph)) {
      return zeroResult([]);
    }
    rawGlyphs.push(t.glyph);
  }

  if (!enableCodexEngine || bank.useTrajectories === false || n === 0) {
    return zeroResult(rawGlyphs);
  }

  const budget =
    typeof maxExtraXHeight === 'number' && Number.isFinite(maxExtraXHeight)
      ? Math.max(0, maxExtraXHeight)
      : Infinity;
  const rightBoundMm =
    typeof maxRightExtentMm === 'number' && Number.isFinite(maxRightExtentMm)
      ? Math.max(0, maxRightExtentMm)
      : Infinity;
  const leftBoundMm =
    typeof minLeftOffsetMm === 'number' && Number.isFinite(minLeftOffsetMm)
      ? minLeftOffsetMm
      : -Infinity;

  const effectiveXHeightMm = Math.max(0.25, xHeightMm * wordScale);
  const scaleMultiplier = tokenPlans ? 1.0 : MAX_SPRITE_SCALE_JITTER;

  // When cursiveJoin <= 0 (disabled connections), NEVER shift or swap forms,
  // but STILL return exact cursorAdvanceMm, left/right/bottom bounds, and fits flags!
  if (bank.style.cursiveJoin <= 0) {
    const baseZeroShifts = new Array<number>(n).fill(0);
    const geom = placeTrajectoryWord({
      glyphs: rawGlyphs,
      shiftsXHeight: baseZeroShifts,
      xHeightMm,
      widthScale,
      letterSpacing,
      lineStepMm,
      wordScale,
      tokenPlans,
      belowU: explicitBelowU,
    });
    const route = planTrajectoryRoute(geom.placed, 0);
    const bounds = computePlacedWordInkBoundsMm(
      geom.placed,
      geom.cursorEndU,
      geom.effectiveXHeightMm,
      maxTiltDeg,
      { exactTiltDeg, scaleMultiplier, route }
    );
    const fitsLeftBound = !Number.isFinite(leftBoundMm) || bounds.leftMm >= leftBoundMm - 1e-6;
    const fitsRightBound = !Number.isFinite(rightBoundMm) || bounds.rightMm <= rightBoundMm + 1e-6;
    return zeroResult(
      rawGlyphs,
      Number(geom.cursorAdvanceMm.toFixed(4)),
      Number(bounds.rightMm.toFixed(4)),
      fitsRightBound,
      {
        renderedLeftExtentMm: Number(bounds.leftMm.toFixed(4)),
        renderedBottomExtentMm: Number(bounds.bottomMm.toFixed(4)),
        appliedBelowU: geom.belowU,
        fitsLeftBound,
      }
    );
  }

  // Floor/ceil quantization (never relaxing constraints) prevents a looser cached entry
  // from ever being returned for a tighter constraint (e.g. 0.100 vs 0.096, 5.15 vs 5.05, or left overhang).
  const budgetKey = Number.isFinite(budget) ? String(Math.floor(budget * 10000)) : 'inf';
  const rightKey = Number.isFinite(rightBoundMm) ? String(Math.floor(rightBoundMm * 1000)) : 'inf';
  const leftKey = Number.isFinite(leftBoundMm) ? String(Math.ceil(leftBoundMm * 1000)) : 'ninf';
  const belowKey =
    typeof explicitBelowU === 'number' && Number.isFinite(explicitBelowU) && explicitBelowU > 0
      ? `b${explicitBelowU.toFixed(2)}`
      : 'bdef';
  const lockedKey = lockedChars?.size
    ? tokens
        .map((t, idx) => (lockedChars.has(t.text) ? String(idx) : ''))
        .filter(Boolean)
        .join(',')
    : '';
  const posKey = tokens.map((t) => `${t.kind[0]}${t.position[0]}`).join('');
  const tiltKey =
    typeof exactTiltDeg === 'number' && Number.isFinite(exactTiltDeg)
      ? `e${exactTiltDeg.toFixed(3)}`
      : `m${maxTiltDeg.toFixed(2)}`;
  const tokenPlansKey = tokenPlans
    ? tokenPlans
        .map(
          (tp) =>
            `${tp.scaleJitter.toFixed(4)},${tp.yShiftMm.toFixed(4)},${tp.extraTiltRad.toFixed(4)}`
        )
        .join(';')
    : 'std';

  const ctxKey = disableContextualSwaps ? 'nc' : 'c';
  const cacheKey = `${rawGlyphs.map((g) => g.id).join('|')}|${posKey}|${effectiveXHeightMm.toFixed(4)}|${widthScale.toFixed(4)}|${letterSpacing.toFixed(4)}|${bank.style.cursiveJoin.toFixed(3)}|${lineStepMm.toFixed(3)}|${belowKey}|${tiltKey}|${tokenPlansKey}|${budgetKey}|${leftKey}|${rightKey}|${lockedKey}|${ctxKey}`;

  runtimeSpacingStats.calls++;
  let bankMap = spacingCache.get(bank);
  const cached = bankMap?.get(cacheKey);
  if (cached) {
    const cachedMatchesRightBound =
      !Number.isFinite(rightBoundMm) ||
      cached.fitsRightBound === (cached.renderedRightExtentMm <= rightBoundMm + 1e-6);
    const cachedMatchesLeftBound =
      !Number.isFinite(leftBoundMm) ||
      cached.fitsLeftBound === (cached.renderedLeftExtentMm >= leftBoundMm - 1e-6);
    if (
      cached.totalExtraXHeight <= budget + 1e-9 &&
      cachedMatchesRightBound &&
      cachedMatchesLeftBound &&
      (!Number.isFinite(rightBoundMm) ||
        !cached.fitsRightBound ||
        cached.renderedRightExtentMm <= rightBoundMm + 1e-6) &&
      (!Number.isFinite(leftBoundMm) ||
        !cached.fitsLeftBound ||
        cached.renderedLeftExtentMm >= leftBoundMm - 1e-6)
    ) {
      runtimeSpacingStats.cacheHits++;
      return cloneResult(cached, true);
    }
  }
  runtimeSpacingStats.cacheMisses++;

  // 1. Evaluate base placement on original glyphs (including n === 1 single glyph!)
  const baseZeroShifts = new Array<number>(n).fill(0);
  const baseGeom = placeTrajectoryWord({
    glyphs: rawGlyphs,
    shiftsXHeight: baseZeroShifts,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    wordScale,
    tokenPlans,
    belowU: explicitBelowU,
  });
  const baseEval = evaluateWordPlacement(
    baseGeom.placed,
    bank.style.cursiveJoin,
    baseZeroShifts
  );

  // 2. First try minimal spacing shifts on the ORIGINAL glyphs within available width & bounds
  const origOutcome = searchOptimalShiftsForGlyphs({
    glyphs: rawGlyphs,
    cursiveJoin: bank.style.cursiveJoin,
    xHeightMm,
    widthScale,
    letterSpacing,
    lineStepMm,
    wordScale,
    tokenPlans,
    belowU: explicitBelowU,
    shiftBudget: budget,
    maxRightExtentMm: rightBoundMm,
    minLeftOffsetMm: leftBoundMm,
    exactTiltDeg,
    maxTiltDeg,
  });

  let bestGlyphs = rawGlyphs;
  let bestShifts = origOutcome.shifts;
  let bestEval = origOutcome.evalRes;
  let bestCursorMm = origOutcome.cursorAdvanceMm;
  let bestLeftMm = origOutcome.renderedLeftExtentMm;
  let bestRightMm = origOutcome.renderedRightExtentMm;
  let bestBottomMm = origOutcome.renderedBottomExtentMm;
  let bestAppliedBelowU = origOutcome.appliedBelowU;
  let bestFitsLeftBound = origOutcome.fitsLeftBound;
  let bestFitsRightBound = origOutcome.fitsRightBound;
  let bestGlyphWidthDelta = 0;

  const baseSumWidth = rawGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
  const countReplaced = (gs: readonly GlyphSample[]) => {
    let cnt = 0;
    for (let i = 0; i < gs.length; i++) {
      if (gs[i].id !== rawGlyphs[i].id) cnt++;
    }
    return cnt;
  };
  let totalAltEvals = 0;

  // 3A. If base word overflows the physical right OR left edge (including single indivisible glyph n === 1!),
  // look for a compatible unlocked narrower/cleaner alternative that brings ink within bounds without new collisions.
  const bestFitsBoth = () => bestFitsLeftBound && bestFitsRightBound;
  if (!bestFitsBoth() && (Number.isFinite(rightBoundMm) || Number.isFinite(leftBoundMm))) {
    for (let round = 0; round < 2 && !bestFitsBoth() && totalAltEvals < MAX_TOTAL_ALT_EVALS; round++) {
      let roundBest: {
        glyphs: GlyphSample[];
        outcome: ShiftSearchOutcome;
        widthDelta: number;
      } | null = null;

      // Prefer checking right-to-left (trailing overhang / width) and index 0 for left overhang
      for (let tokenIdx = n - 1; tokenIdx >= 0 && totalAltEvals < MAX_TOTAL_ALT_EVALS; tokenIdx--) {
        const alternatives = getCompatibleAlternatives(
          bank,
          tokens[tokenIdx],
          bestGlyphs[tokenIdx],
          lockedChars
        );
        if (alternatives.length === 0) continue;

        for (const alt of alternatives) {
          if (totalAltEvals >= MAX_TOTAL_ALT_EVALS) break;
          totalAltEvals++;

          const candGlyphs = bestGlyphs.slice();
          candGlyphs[tokenIdx] = alt;
          const candSumWidth = candGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
          const widthDelta = candSumWidth - baseSumWidth;
          const remainingShiftBudget = budget - Math.max(0, widthDelta);
          if (remainingShiftBudget < -1e-9) continue;

          const candBelowU =
            typeof explicitBelowU === 'number' && Number.isFinite(explicitBelowU) && explicitBelowU > 0
              ? Math.max(explicitBelowU, computeNaturalBelowU(candGlyphs, tokenPlans))
              : undefined;

          const candOutcome = searchOptimalShiftsForGlyphs({
            glyphs: candGlyphs,
            cursiveJoin: bank.style.cursiveJoin,
            xHeightMm,
            widthScale,
            letterSpacing,
            lineStepMm,
            wordScale,
            tokenPlans,
            belowU: candBelowU,
            shiftBudget: Math.max(0, remainingShiftBudget),
            maxRightExtentMm: rightBoundMm,
            minLeftOffsetMm: leftBoundMm,
            exactTiltDeg,
            maxTiltDeg,
          });

          const candShiftSum = candOutcome.shifts.reduce((a, b) => a + b, 0);
          if (Math.max(0, widthDelta) + candShiftSum > budget + 1e-9) continue;
          if (createsOrWorsensBoundaryConflict(bestEval, candOutcome.evalRes, tokenIdx)) continue;

          const candBoth = candOutcome.fitsLeftBound && candOutcome.fitsRightBound;
          const candSpan = candOutcome.renderedRightExtentMm - Math.min(0, candOutcome.renderedLeftExtentMm);
          const bestSpan = bestRightMm - Math.min(0, bestLeftMm);
          const improvesFit =
            (candBoth && !bestFitsBoth()) ||
            (candOutcome.fitsRightBound && !bestFitsRightBound) ||
            (candOutcome.fitsLeftBound && !bestFitsLeftBound) ||
            candOutcome.renderedRightExtentMm < bestRightMm - 0.01 ||
            candSpan < bestSpan - 0.01;
          if (!improvesFit) continue;

          const roundBoth = roundBest
            ? roundBest.outcome.fitsLeftBound && roundBest.outcome.fitsRightBound
            : false;
          if (
            !roundBest ||
            (candBoth && !roundBoth) ||
            (candBoth === roundBoth &&
              (candOutcome.evalRes.loopIntersections < roundBest.outcome.evalRes.loopIntersections ||
                (candOutcome.evalRes.loopIntersections === roundBest.outcome.evalRes.loopIntersections &&
                  candOutcome.renderedRightExtentMm < roundBest.outcome.renderedRightExtentMm - 1e-4)))
          ) {
            roundBest = { glyphs: candGlyphs, outcome: candOutcome, widthDelta };
          }
        }
      }

      if (!roundBest) break;
      bestGlyphs = roundBest.glyphs;
      bestShifts = roundBest.outcome.shifts;
      bestEval = roundBest.outcome.evalRes;
      bestCursorMm = roundBest.outcome.cursorAdvanceMm;
      bestLeftMm = roundBest.outcome.renderedLeftExtentMm;
      bestRightMm = roundBest.outcome.renderedRightExtentMm;
      bestBottomMm = roundBest.outcome.renderedBottomExtentMm;
      bestAppliedBelowU = roundBest.outcome.appliedBelowU;
      bestFitsLeftBound = roundBest.outcome.fitsLeftBound;
      bestFitsRightBound = roundBest.outcome.fitsRightBound;
      bestGlyphWidthDelta = roundBest.widthDelta;
    }
  }

  // 3B. ONLY if a real collision STILL remains after spacing shifts, run bounded sequential rounds
  // over compatible unlocked alternatives (building on previous rounds to resolve multiple independent conflicts),
  // strictly rejecting any candidate that introduces or worsens a conflict on any adjacent or skip-neighbor boundary.
  const hasResidualCollision = (ev: WordPlacementEval) =>
    ev.loopIntersections > 0 || ev.collisionScore > 0.05 || ev.descenderCollision > 0.05;

  for (
    let round = 0;
    round < MAX_ALT_ROUNDS &&
    n >= 2 &&
    hasResidualCollision(bestEval) &&
    totalAltEvals < MAX_TOTAL_ALT_EVALS;
    round++
  ) {
    const currentGeom = placeTrajectoryWord({
      glyphs: bestGlyphs,
      shiftsXHeight: bestShifts,
      xHeightMm,
      widthScale,
      letterSpacing,
      lineStepMm,
      wordScale,
      tokenPlans,
      belowU: bestAppliedBelowU,
    });

    const collidingTokenIndices = new Set<number>();
    for (let i = 1; i < n; i++) {
      if (!isPairEligibleForSpacing(currentGeom.placed[i - 1], currentGeom.placed[i])) continue;
      const adj = bestEval.pairConflicts[i - 1];
      if (boundaryHasConflict(adj)) {
        collidingTokenIndices.add(i - 1);
        collidingTokenIndices.add(i);
      }
      if (i >= 2) {
        const skip = bestEval.skipConflicts[i - 2];
        if (boundaryHasConflict(skip)) {
          collidingTokenIndices.add(i - 2);
          collidingTokenIndices.add(i);
        }
      }
    }

    const orderedIndices = [...collidingTokenIndices].sort((a, b) => a - b);
    if (orderedIndices.length === 0) break;

    let roundBest: {
      glyphs: GlyphSample[];
      outcome: ShiftSearchOutcome;
      widthDelta: number;
    } | null = null;

    const isStrictlyBetterCandidate = (
      cand: { glyphs: GlyphSample[]; outcome: ShiftSearchOutcome; widthDelta: number },
      inc: {
        glyphs: readonly GlyphSample[];
        evalRes: WordPlacementEval;
        shifts: readonly number[];
        widthDelta: number;
        fitsBoth: boolean;
      }
    ): boolean => {
      const candFitsBoth = cand.outcome.fitsLeftBound && cand.outcome.fitsRightBound;
      if (candFitsBoth && !inc.fitsBoth) return true;
      if (!candFitsBoth && inc.fitsBoth) return false;

      const candEv = cand.outcome.evalRes;
      const incEv = inc.evalRes;

      const candResolved = !hasResidualCollision(candEv);
      const incResolved = !hasResidualCollision(incEv);
      const candTotalExtra =
        Math.max(0, cand.widthDelta) + cand.outcome.shifts.reduce((a, b) => a + b, 0);
      const incTotalExtra = Math.max(0, inc.widthDelta) + inc.shifts.reduce((a, b) => a + b, 0);

      if (candResolved && !incResolved) return true;
      if (!candResolved && incResolved) return false;

      if (candEv.loopIntersections < incEv.loopIntersections) return true;
      if (candEv.loopIntersections > incEv.loopIntersections) return false;

      if (candResolved && incResolved) {
        const candRep = countReplaced(cand.glyphs);
        const incRep = countReplaced(inc.glyphs);
        if (candRep < incRep) return true;
        if (candRep > incRep) return false;
        if (candTotalExtra < incTotalExtra - 1e-6) return true;
        if (candTotalExtra > incTotalExtra + 1e-6) return false;
        return candEv.objective < incEv.objective - 0.15;
      }

      if (candEv.descenderCollision < incEv.descenderCollision - 0.15) return true;
      if (
        Math.abs(candEv.descenderCollision - incEv.descenderCollision) <= 0.15 &&
        candEv.collisionScore < incEv.collisionScore - 0.15
      ) {
        return true;
      }
      return false;
    };

    for (const tokenIdx of orderedIndices) {
      if (totalAltEvals >= MAX_TOTAL_ALT_EVALS) break;
      const alternatives = getCompatibleAlternatives(
        bank,
        tokens[tokenIdx],
        bestGlyphs[tokenIdx],
        lockedChars
      );
      if (alternatives.length === 0) continue;

      for (const alt of alternatives) {
        if (totalAltEvals >= MAX_TOTAL_ALT_EVALS) break;
        totalAltEvals++;

        const candGlyphs = bestGlyphs.slice();
        candGlyphs[tokenIdx] = alt;

        const candSumWidth = candGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
        const widthDelta = candSumWidth - baseSumWidth;
        const remainingShiftBudget = budget - Math.max(0, widthDelta);
        if (remainingShiftBudget < -1e-9) continue;

        const candBelowU =
          typeof explicitBelowU === 'number' && Number.isFinite(explicitBelowU) && explicitBelowU > 0
            ? Math.max(explicitBelowU, computeNaturalBelowU(candGlyphs, tokenPlans))
            : undefined;

        const candOutcome = searchOptimalShiftsForGlyphs({
          glyphs: candGlyphs,
          cursiveJoin: bank.style.cursiveJoin,
          xHeightMm,
          widthScale,
          letterSpacing,
          lineStepMm,
          wordScale,
          tokenPlans,
          belowU: candBelowU,
          shiftBudget: Math.max(0, remainingShiftBudget),
          maxRightExtentMm: rightBoundMm,
          minLeftOffsetMm: leftBoundMm,
          exactTiltDeg,
          maxTiltDeg,
        });

        const candShiftSum = candOutcome.shifts.reduce((a, b) => a + b, 0);
        const candTotalExtra = Math.max(0, widthDelta) + candShiftSum;
        if (candTotalExtra > budget + 1e-9) continue;
        if (bestFitsRightBound && !candOutcome.fitsRightBound) continue;
        if (bestFitsLeftBound && !candOutcome.fitsLeftBound) continue;
        if (createsOrWorsensBoundaryConflict(bestEval, candOutcome.evalRes, tokenIdx)) continue;

        const candEntry = { glyphs: candGlyphs, outcome: candOutcome, widthDelta };
        const incumbent = roundBest
          ? {
              glyphs: roundBest.glyphs,
              evalRes: roundBest.outcome.evalRes,
              shifts: roundBest.outcome.shifts,
              widthDelta: roundBest.widthDelta,
              fitsBoth: roundBest.outcome.fitsLeftBound && roundBest.outcome.fitsRightBound,
            }
          : {
              glyphs: bestGlyphs,
              evalRes: bestEval,
              shifts: bestShifts,
              widthDelta: bestGlyphWidthDelta,
              fitsBoth: bestFitsLeftBound && bestFitsRightBound,
            };

        if (isStrictlyBetterCandidate(candEntry, incumbent)) {
          roundBest = candEntry;
        }
      }
    }

    if (!roundBest) break;
    bestGlyphs = roundBest.glyphs;
    bestShifts = roundBest.outcome.shifts;
    bestEval = roundBest.outcome.evalRes;
    bestCursorMm = roundBest.outcome.cursorAdvanceMm;
    bestLeftMm = roundBest.outcome.renderedLeftExtentMm;
    bestRightMm = roundBest.outcome.renderedRightExtentMm;
    bestBottomMm = roundBest.outcome.renderedBottomExtentMm;
    bestAppliedBelowU = roundBest.outcome.appliedBelowU;
    bestFitsLeftBound = roundBest.outcome.fitsLeftBound;
    bestFitsRightBound = roundBest.outcome.fitsRightBound;
    bestGlyphWidthDelta = roundBest.widthDelta;
  }

  // 3C. Contextual whole-word form selection in B/C trajectory mode (Task #08 §2 + Task #09 §2):
  // Uses cheap geometric pre-scoring of ALL compatible alternatives (zero dependence on glyph.id
  // or array order) and severity-prioritized budget allocation so problematic seams anywhere in
  // a word (including the end of long words) and up to all 6 alternatives in a 7-form short word
  // are evaluated deterministically within the bounded plan() call budget.
  const contextualSwaps: ContextualGlyphSwapRecord[] = [];
  let contextPlanEvals = 0;
  if (!disableContextualSwaps && n >= 2 && bank.style.cursiveJoin > 0.05) {
    const bankIndex = getBankCharIndex(bank);
    let bestPlacedGeom = placeTrajectoryWord({
      glyphs: bestGlyphs,
      shiftsXHeight: bestShifts,
      xHeightMm,
      widthScale,
      letterSpacing,
      lineStepMm,
      wordScale,
      tokenPlans,
      belowU: bestAppliedBelowU,
    });

    const allEligiblePositions: number[] = [];
    for (let i = 0; i < n; i++) {
      const tok = tokens[i];
      if (tok.kind !== 'char' || bestGlyphs[i].kind !== 'char') continue;
      if (lockedChars?.has(tok.text)) continue;
      if (!/^\p{Ll}$/u.test(tok.text)) continue;
      const bankPool = bankIndex.get(tok.text);
      if (!bankPool || bankPool.length < 2) continue;
      const hasLeftSameAlpha =
        i > 0 && isPairEligibleForSpacing(bestPlacedGeom.placed[i - 1], bestPlacedGeom.placed[i]);
      const hasRightSameAlpha =
        i + 1 < n &&
        isPairEligibleForSpacing(bestPlacedGeom.placed[i], bestPlacedGeom.placed[i + 1]);
      if (!hasLeftSameAlpha && !hasRightSameAlpha) continue;
      allEligiblePositions.push(i);
    }

    if (allEligiblePositions.length > 0) {
      let bestCtxEval = evaluateContextualWordQuality(
        bestPlacedGeom.placed,
        bestGlyphs,
        bestEval,
        bank.style.cursiveJoin
      );
      const bestShiftSum = bestShifts.reduce((a, b) => a + b, 0);
      const smoothEnoughThreshold = 7.2 * Math.max(0.25, bank.style.cursiveJoin);

      // Prioritize positions by problem severity (awkward/weak seams & anomalous slant FIRST),
      // so a problematic seam near the end of a long word never starves behind early letters.
      const prioritizedPositions = allEligiblePositions
        .map((pos) => {
          const leftMetric = pos > 0 ? bestCtxEval.pairMetrics[pos - 1] : null;
          const rightMetric =
            pos < bestCtxEval.pairMetrics.length ? bestCtxEval.pairMetrics[pos] : null;
          const leftNeed =
            leftMetric?.eligible && (!leftMetric.isActive || leftMetric.score > smoothEnoughThreshold)
              ? Math.max(1.5, leftMetric.score - smoothEnoughThreshold) +
                (leftMetric.isAwkwardActive ? 6.0 : 0)
              : 0;
          const rightNeed =
            rightMetric?.eligible &&
            (!rightMetric.isActive || rightMetric.score > smoothEnoughThreshold)
              ? Math.max(1.5, rightMetric.score - smoothEnoughThreshold) +
                (rightMetric.isAwkwardActive ? 6.0 : 0)
              : 0;
          const slantNeed = bestCtxEval.slantPenalties[pos];
          return { pos, severity: leftNeed + rightNeed + slantNeed };
        })
        .filter((item) => item.severity > 0)
        .sort((a, b) => b.severity - a.severity || a.pos - b.pos)
        .slice(0, MAX_CONTEXT_POSITIONS);

      const baseGapU = letterSpacing * 40;

      interface PositionCandidateQueue {
        pos: number;
        originalGlyph: GlyphSample;
        rankedAlts: Array<{ alt: GlyphSample; score: number; geomTieKey: number }>;
        nextIdx: number;
        swappedInWave: boolean;
      }

      const buildRankedAltsForPos = (tokenIdx: number): Array<{ alt: GlyphSample; score: number; geomTieKey: number }> => {
        const allAlternatives = getCompatibleTrajectoryAlternatives(
          bank,
          tokens[tokenIdx],
          bestGlyphs[tokenIdx],
          lockedChars,
          Infinity
        );
        if (allAlternatives.length === 0) return [];

        const leftMetric = tokenIdx > 0 ? bestCtxEval.pairMetrics[tokenIdx - 1] : null;
        const rightMetric =
          tokenIdx < bestCtxEval.pairMetrics.length ? bestCtxEval.pairMetrics[tokenIdx] : null;
        const leftEligible = Boolean(leftMetric?.eligible);
        const rightEligible = Boolean(rightMetric?.eligible);
        const leftGlyph = tokenIdx > 0 ? bestGlyphs[tokenIdx - 1] : null;
        const rightGlyph = tokenIdx + 1 < n ? bestGlyphs[tokenIdx + 1] : null;
        const gapBeforeU = baseGapU + (bestShifts[tokenIdx] ?? 0) * 40;
        const gapAfterU = baseGapU + (bestShifts[tokenIdx + 1] ?? 0) * 40;
        const remainingWidthBudgetU = Number.isFinite(budget)
          ? Math.max(0, budget - bestShiftSum - bestGlyphWidthDelta) * 40
          : Infinity;

        return allAlternatives
          .map((alt) => ({
            alt,
            ...scoreCandidateByCheapGeometry({
              alt,
              currentGlyph: rawGlyphs[tokenIdx],
              leftGlyph,
              rightGlyph,
              leftEligible,
              rightEligible,
              gapBeforeU,
              gapAfterU,
              remainingWidthBudgetU,
              lineStepMm,
              effectiveXHeightMm,
              cursiveJoin: bank.style.cursiveJoin,
            }),
          }))
          .sort((a, b) => a.score - b.score || a.geomTieKey - b.geomTieKey);
      };

      const positionStillNeedsWork = (tokenIdx: number): boolean => {
        const leftMetric = tokenIdx > 0 ? bestCtxEval.pairMetrics[tokenIdx - 1] : null;
        const rightMetric =
          tokenIdx < bestCtxEval.pairMetrics.length ? bestCtxEval.pairMetrics[tokenIdx] : null;
        const leftNeedsWork = Boolean(
          leftMetric?.eligible &&
            (!leftMetric.isActive || leftMetric.score > smoothEnoughThreshold)
        );
        const rightNeedsWork = Boolean(
          rightMetric?.eligible &&
            (!rightMetric.isActive || rightMetric.score > smoothEnoughThreshold)
        );
        const slantNeedsWork = bestCtxEval.slantPenalties[tokenIdx] > 0;
        return leftNeedsWork || rightNeedsWork || slantNeedsWork;
      };

      interface EvaluatedCandidate {
        glyphs: GlyphSample[];
        alt: GlyphSample;
        geom: PlacedTrajectoryWordGeometry;
        evalRes: WordPlacementEval;
        ctxEval: ContextualWordEvaluation;
        comparableScore: number;
        geomTieKey: number;
        bounds: ReturnType<typeof computePlacedWordInkBoundsMm>;
        widthDelta: number;
        fitsLeft: boolean;
        fitsRight: boolean;
        reason: ContextualSwapReason;
      }

      const evaluateSingleCandidate = (
        tokenIdx: number,
        originalGlyph: GlyphSample,
        alt: GlyphSample,
        geomTieKey: number,
        minGainRequired: number
      ): EvaluatedCandidate | null => {
        const candGlyphs = bestGlyphs.slice();
        candGlyphs[tokenIdx] = alt;
        const candSumWidth = candGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
        const widthDelta = candSumWidth - baseSumWidth;
        if (Math.max(0, widthDelta) + bestShiftSum > budget + 1e-9) return null;

        contextPlanEvals++;

        const candBelowU =
          typeof explicitBelowU === 'number' &&
          Number.isFinite(explicitBelowU) &&
          explicitBelowU > 0
            ? Math.max(explicitBelowU, computeNaturalBelowU(candGlyphs, tokenPlans))
            : undefined;

        const candGeom = placeTrajectoryWord({
          glyphs: candGlyphs,
          shiftsXHeight: bestShifts,
          xHeightMm,
          widthScale,
          letterSpacing,
          lineStepMm,
          wordScale,
          tokenPlans,
          belowU: candBelowU,
        });
        const candEval = evaluateWordPlacement(
          candGeom.placed,
          bank.style.cursiveJoin,
          bestShifts
        );

        // Guard 1: NEVER create or worsen any collision or loop intersection
        if (createsOrWorsensBoundaryConflict(bestEval, candEval, tokenIdx)) return null;
        if (candEval.loopIntersections > bestEval.loopIntersections) return null;
        if (candEval.descenderCollision > bestEval.descenderCollision + 0.01) return null;
        if (candEval.collisionScore > bestEval.collisionScore + 0.01) return null;

        // Guard 2: NEVER violate left or right physical ink bounds
        const candBounds = computePlacedWordInkBoundsMm(
          candGeom.placed,
          candGeom.cursorEndU,
          candGeom.effectiveXHeightMm,
          maxTiltDeg,
          { exactTiltDeg, scaleMultiplier, route: candEval.route }
        );
        const candFitsLeft =
          !Number.isFinite(leftBoundMm) || candBounds.leftMm >= leftBoundMm - 1e-6;
        const candFitsRight =
          !Number.isFinite(rightBoundMm) || candBounds.rightMm <= rightBoundMm + 1e-6;
        if (bestFitsLeftBound && !candFitsLeft) return null;
        if (bestFitsRightBound && !candFitsRight) return null;

        const candCtxEval = evaluateContextualWordQuality(
          candGeom.placed,
          candGlyphs,
          candEval,
          bank.style.cursiveJoin
        );

        // Guard 3: NEVER break or materially degrade an already-good neighbor link,
        // and NEVER replace a clean natural pen lift with an awkward/stretched forced connector!
        const touchedPairs = [tokenIdx - 1, tokenIdx].filter(
          (pIdx) => pIdx >= 0 && pIdx < bestCtxEval.pairMetrics.length
        );
        for (const pIdx of touchedPairs) {
          const beforeP = bestCtxEval.pairMetrics[pIdx];
          const afterP = candCtxEval.pairMetrics[pIdx];
          if (!beforeP.eligible) continue;
          if (beforeP.isGoodActive) {
            if (!afterP.isActive || afterP.score > beforeP.score + 2.0) {
              return null;
            }
          }
          if (!beforeP.isActive && afterP.isActive && afterP.isAwkwardActive) {
            return null;
          }
        }

        // Guard 4: Comparable feature comparison (never rewards missing slant reliability,
        // preserves confident open-tail vs closed-loop class on comparable quality; ties keep original).
        const { comparableCandTotal, comparableSlantGain } = comparableCandidateScore(
          bestCtxEval,
          candCtxEval,
          tokenIdx,
          originalGlyph,
          alt
        );
        // Also add any existing descender mismatch penalty carried by bestGlyphs[tokenIdx]
        // when refining an already-swapped position in Wave 2 so comparisons stay apples-to-apples!
        const currentDescPen = (() => {
          if (bestGlyphs[tokenIdx] === originalGlyph) return 0;
          const origD = classifyGlyphDescender(originalGlyph);
          const curD = classifyGlyphDescender(bestGlyphs[tokenIdx]);
          if (
            origD.reliable &&
            curD.reliable &&
            ((origD.kind === 'open-tail' && curD.kind === 'closed-loop') ||
              (origD.kind === 'closed-loop' && curD.kind === 'open-tail'))
          ) {
            return DESCENDER_CLASS_MISMATCH_PENALTY;
          }
          return 0;
        })();

        const baselineThreshold = bestCtxEval.totalScore + currentDescPen - minGainRequired;
        if (comparableCandTotal >= baselineThreshold) return null;

        const leftImproved =
          tokenIdx > 0 &&
          bestCtxEval.pairMetrics[tokenIdx - 1].eligible &&
          candCtxEval.pairMetrics[tokenIdx - 1].score <
            bestCtxEval.pairMetrics[tokenIdx - 1].score - 0.5;
        const rightImproved =
          tokenIdx < bestCtxEval.pairMetrics.length &&
          bestCtxEval.pairMetrics[tokenIdx].eligible &&
          candCtxEval.pairMetrics[tokenIdx].score <
            bestCtxEval.pairMetrics[tokenIdx].score - 0.5;
        const replacedAwkwardWithLift = touchedPairs.some(
          (pIdx) =>
            bestCtxEval.pairMetrics[pIdx].isAwkwardActive &&
            !candCtxEval.pairMetrics[pIdx].isActive
        );
        const totalSeamGain = bestCtxEval.seamTotal - candCtxEval.seamTotal;
        const reason: ContextualSwapReason =
          comparableSlantGain >= 1.2 &&
          ((!leftImproved && !rightImproved) || comparableSlantGain > Math.max(2.0, totalSeamGain * 1.5))
            ? 'anomalous-slant-alignment'
            : replacedAwkwardWithLift
              ? 'cleaner-pen-lift'
              : leftImproved && rightImproved
                ? 'two-sided-seam-improvement'
                : 'smoother-join';

        return {
          glyphs: candGlyphs,
          alt,
          geom: candGeom,
          evalRes: candEval,
          ctxEval: candCtxEval,
          comparableScore: comparableCandTotal,
          geomTieKey,
          bounds: candBounds,
          widthDelta,
          fitsLeft: candFitsLeft,
          fitsRight: candFitsRight,
          reason,
        };
      };

      const applyEvaluatedCandidate = (
        tokenIdx: number,
        originalGlyph: GlyphSample,
        chosen: EvaluatedCandidate
      ) => {
        const fromDesc = classifyGlyphDescender(originalGlyph);
        const toDesc = classifyGlyphDescender(chosen.alt);
        const existingIdx = contextualSwaps.findIndex((s) => s.tokenIndex === tokenIdx);
        const record: ContextualGlyphSwapRecord = {
          tokenIndex: tokenIdx,
          fromGlyphId: originalGlyph.id,
          toGlyphId: chosen.alt.id,
          reason: chosen.reason,
          scoreBefore:
            existingIdx >= 0
              ? contextualSwaps[existingIdx].scoreBefore
              : Number(bestCtxEval.totalScore.toFixed(3)),
          scoreAfter: Number(chosen.comparableScore.toFixed(3)),
          fromDescenderClass: fromDesc.kind,
          toDescenderClass: toDesc.kind,
          fromDescenderReliable: fromDesc.reliable,
          toDescenderReliable: toDesc.reliable,
        };
        if (existingIdx >= 0) {
          contextualSwaps[existingIdx] = record;
        } else {
          contextualSwaps.push(record);
        }
        bestGlyphs = chosen.glyphs;
        bestPlacedGeom = chosen.geom;
        bestEval = chosen.evalRes;
        bestCtxEval = chosen.ctxEval;
        bestCursorMm = chosen.geom.cursorAdvanceMm;
        bestLeftMm = chosen.bounds.leftMm;
        bestRightMm = chosen.bounds.rightMm;
        bestBottomMm = chosen.bounds.bottomMm;
        bestAppliedBelowU = chosen.geom.belowU;
        bestFitsLeftBound = chosen.fitsLeft;
        bestFitsRightBound = chosen.fitsRight;
        bestGlyphWidthDelta = chosen.widthDelta;
      };

      if (prioritizedPositions.length === 1) {
        // Single prioritized position (e.g. short word with 7 forms): evaluate ALL compatible
        // alternatives within MAX_CONTEXT_EVALS_PER_WORD against the original baseline and pick global best!
        const tokenIdx = prioritizedPositions[0].pos;
        const originalGlyph = rawGlyphs[tokenIdx];
        const rankedAlts = buildRankedAltsForPos(tokenIdx);
        let bestLocal: EvaluatedCandidate | null = null;
        for (let aIdx = 0; aIdx < rankedAlts.length; aIdx++) {
          if (contextPlanEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;
          const { alt, geomTieKey } = rankedAlts[aIdx];
          const ev = evaluateSingleCandidate(
            tokenIdx,
            originalGlyph,
            alt,
            geomTieKey,
            CONTEXT_MIN_GAIN
          );
          if (!ev) continue;
          if (
            !bestLocal ||
            ev.comparableScore < bestLocal.comparableScore - 1e-4 ||
            (Math.abs(ev.comparableScore - bestLocal.comparableScore) <= 1e-4 &&
              ev.geomTieKey < bestLocal.geomTieKey)
          ) {
            bestLocal = ev;
          }
        }
        if (bestLocal) {
          applyEvaluatedCandidate(tokenIdx, originalGlyph, bestLocal);
        }
      } else if (prioritizedPositions.length > 1) {
        // Fair two-wave breadth-first / round-robin budget distribution across up to 10 positions:
        // Wave 1 guarantees EVERY prioritized position gets its #1 cheap-ranked attempt BEFORE
        // any position spends a 2nd eval (so 10 equal-priority positions never starve positions 7..10!).
        // Wave 2 distributes the remaining budget round-robin across positions' 2nd, 3rd, ... candidates.
        const queues: PositionCandidateQueue[] = prioritizedPositions.map(({ pos }) => ({
          pos,
          originalGlyph: rawGlyphs[pos],
          rankedAlts: buildRankedAltsForPos(pos),
          nextIdx: 0,
          swappedInWave: false,
        }));

        // Wave 1: 1st attempt for every prioritized position
        let anySwappedInWave = false;
        for (let qIdx = 0; qIdx < queues.length; qIdx++) {
          if (contextPlanEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;
          const q = queues[qIdx];
          if (!positionStillNeedsWork(q.pos)) continue;
          // Refresh cheap pre-ranking only if an earlier position swapped in Wave 1
          if (anySwappedInWave) {
            q.rankedAlts = buildRankedAltsForPos(q.pos);
          }
          if (q.rankedAlts.length === 0) continue;
          const cand = q.rankedAlts[0];
          q.nextIdx = 1;
          const ev = evaluateSingleCandidate(
            q.pos,
            q.originalGlyph,
            cand.alt,
            cand.geomTieKey,
            CONTEXT_MIN_GAIN
          );
          if (ev) {
            applyEvaluatedCandidate(q.pos, q.originalGlyph, ev);
            q.swappedInWave = true;
            anySwappedInWave = true;
          }
        }

        // Wave 2: distribute remaining budget (up to MAX_CONTEXT_EVALS_PER_WORD = 12) round-robin
        let progressed = true;
        while (contextPlanEvals < MAX_CONTEXT_EVALS_PER_WORD && progressed) {
          progressed = false;
          for (let qIdx = 0; qIdx < queues.length; qIdx++) {
            if (contextPlanEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;
            const q = queues[qIdx];
            if (q.nextIdx >= q.rankedAlts.length) continue;
            if (!q.swappedInWave && !positionStillNeedsWork(q.pos)) continue;
            const cand = q.rankedAlts[q.nextIdx++];
            if (cand.alt.id === bestGlyphs[q.pos].id) continue;
            progressed = true;
            const minGain = q.swappedInWave ? 1e-4 : CONTEXT_MIN_GAIN;
            const ev = evaluateSingleCandidate(
              q.pos,
              q.originalGlyph,
              cand.alt,
              cand.geomTieKey,
              minGain
            );
            if (ev) {
              applyEvaluatedCandidate(q.pos, q.originalGlyph, ev);
              q.swappedInWave = true;
            }
          }
        }
      }
    }
  }

  // 3D. Task №15: Post-selection word quality inspection & bounded repair with strict rollback.
  // Leaves already-clean words untouched. Shares the single MAX_CONTEXT_EVALS_PER_WORD (= 12) budget.
  let bestRouteOverrides: RoutePlanOverrides | undefined;
  let qualityDiagnostics: WordQualityDiagnostics | undefined;

  if (n >= 2 && bank.style.cursiveJoin > 0.05) {
    let curGeom = placeTrajectoryWord({
      glyphs: bestGlyphs,
      shiftsXHeight: bestShifts,
      xHeightMm,
      widthScale,
      letterSpacing,
      lineStepMm,
      wordScale,
      tokenPlans,
      belowU: bestAppliedBelowU,
    });
    const openTailFlagsFor = (gs: readonly GlyphSample[]) =>
      gs.map((g) => {
        const d = classifyGlyphDescender(g);
        return d.reliable && d.kind === 'open-tail';
      });

    const routeRepair = repairWordRouteWithRollback({
      placed: curGeom.placed,
      initialRoute: bestEval.route,
      cursiveJoin: bank.style.cursiveJoin,
      openTailFlags: openTailFlagsFor(bestGlyphs),
      validateBounds: (candRoute) => {
        const b = computePlacedWordInkBoundsMm(
          curGeom.placed,
          curGeom.cursorEndU,
          curGeom.effectiveXHeightMm,
          maxTiltDeg,
          { exactTiltDeg, scaleMultiplier, route: candRoute }
        );
        const okL = !bestFitsLeftBound || !Number.isFinite(leftBoundMm) || b.leftMm >= leftBoundMm - 1e-6;
        const okR = !bestFitsRightBound || !Number.isFinite(rightBoundMm) || b.rightMm <= rightBoundMm + 1e-6;
        return okL && okR;
      },
    });

    let curInspection = routeRepair.inspectionAfter;
    let rolledBackAttempts = routeRepair.rolledBackAttempts;
    let formRepairEvals = 0;
    let diagnosticProbeCalls = routeRepair.diagnosticProbeCalls;

    if (routeRepair.repaired && routeRepair.overrides) {
      bestRouteOverrides = routeRepair.overrides;
      bestEval = evaluateWordPlacement(
        curGeom.placed,
        bank.style.cursiveJoin,
        bestShifts,
        bestRouteOverrides
      );
      const updatedBounds = computePlacedWordInkBoundsMm(
        curGeom.placed,
        curGeom.cursorEndU,
        curGeom.effectiveXHeightMm,
        maxTiltDeg,
        { exactTiltDeg, scaleMultiplier, route: bestEval.route }
      );
      bestLeftMm = updatedBounds.leftMm;
      bestRightMm = updatedBounds.rightMm;
      bestBottomMm = updatedBounds.bottomMm;
    }

    // Step 3D.2: ONLY if defects remain AND unlocked alternatives exist within the shared 12-eval cap.
    // Preserves prior successful route repairs on all unrelated pairs (№17) and enforces per-boundary safety.
    if (
      !curInspection.clean &&
      !disableContextualSwaps &&
      contextPlanEvals < MAX_CONTEXT_EVALS_PER_WORD
    ) {
      // Order defective tokens by highest defect severity first, keeping all independent defective pairs reachable
      const tokenSeverity = new Map<number, number>();
      for (const d of curInspection.defects) {
        tokenSeverity.set(d.pairIndex, Math.max(tokenSeverity.get(d.pairIndex) ?? 0, d.severity));
        tokenSeverity.set(
          d.pairIndex + 1,
          Math.max(tokenSeverity.get(d.pairIndex + 1) ?? 0, d.severity)
        );
      }
      const orderedDefectiveTokens = [...tokenSeverity.keys()].sort(
        (a, b) => (tokenSeverity.get(b) ?? 0) - (tokenSeverity.get(a) ?? 0) || a - b
      );
      const bestShiftSum = bestShifts.reduce((a, b) => a + b, 0);

      for (const tokenIdx of orderedDefectiveTokens) {
        if (curInspection.clean || contextPlanEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;
        const tok = tokens[tokenIdx];
        if (!tok || tok.kind !== 'char' || lockedChars?.has(tok.text)) continue;

        // Skip if neither adjacent seam still has a defect
        const hasAdjacentDefect = curInspection.defects.some(
          (d) => d.pairIndex === tokenIdx - 1 || d.pairIndex === tokenIdx
        );
        if (!hasAdjacentDefect) continue;

        const affectedPairs = new Set<number>();
        if (tokenIdx > 0) affectedPairs.add(tokenIdx - 1);
        if (tokenIdx < n - 1) affectedPairs.add(tokenIdx);

        const alts = getCompatibleTrajectoryAlternatives(
          bank,
          tok,
          bestGlyphs[tokenIdx],
          lockedChars,
          3
        );
        for (const alt of alts) {
          if (curInspection.clean || contextPlanEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;

          const candGlyphs = bestGlyphs.slice();
          candGlyphs[tokenIdx] = alt;
          const candSumWidth = candGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
          const widthDelta = candSumWidth - baseSumWidth;
          if (Math.max(0, widthDelta) + bestShiftSum > budget + 1e-9) continue;

          contextPlanEvals++;
          formRepairEvals++;

          const candBelowU =
            typeof explicitBelowU === 'number' &&
            Number.isFinite(explicitBelowU) &&
            explicitBelowU > 0
              ? Math.max(explicitBelowU, computeNaturalBelowU(candGlyphs, tokenPlans))
              : undefined;

          const candGeom = placeTrajectoryWord({
            glyphs: candGlyphs,
            shiftsXHeight: bestShifts,
            xHeightMm,
            widthScale,
            letterSpacing,
            lineStepMm,
            wordScale,
            tokenPlans,
            belowU: candBelowU,
          });
          // Preserve earlier successful route repairs on all pairs NOT touching tokenIdx! (№17)
          const preservedOverrides = filterRouteOverridesExcludingPairs(
            bestRouteOverrides,
            affectedPairs
          );
          const candEval = evaluateWordPlacement(
            candGeom.placed,
            bank.style.cursiveJoin,
            bestShifts,
            preservedOverrides
          );
          const candBounds = computePlacedWordInkBoundsMm(
            candGeom.placed,
            candGeom.cursorEndU,
            candGeom.effectiveXHeightMm,
            maxTiltDeg,
            { exactTiltDeg, scaleMultiplier, route: candEval.route }
          );
          const candFitsLeft =
            !Number.isFinite(leftBoundMm) || candBounds.leftMm >= leftBoundMm - 1e-6;
          const candFitsRight =
            !Number.isFinite(rightBoundMm) || candBounds.rightMm <= rightBoundMm + 1e-6;

          const candInsp = inspectRoutedWordQuality({
            placed: candGeom.placed,
            route: candEval.route,
            cursiveJoin: bank.style.cursiveJoin,
            openTailFlags: openTailFlagsFor(candGlyphs),
            forcedLiftPairs: preservedOverrides?.forcedLiftPairs,
          });
          diagnosticProbeCalls += candInsp.diagnosticProbeCalls;

          const safeBounds =
            (!bestFitsLeftBound || candFitsLeft) && (!bestFitsRightBound || candFitsRight);
          const safeConflicts =
            !createsOrWorsensBoundaryConflict(bestEval, candEval, tokenIdx) &&
            candEval.loopIntersections <= bestEval.loopIntersections &&
            candEval.descenderCollision <= bestEval.descenderCollision + 0.01 &&
            candEval.collisionScore <= bestEval.collisionScore + 0.01;
          const safeQualityGain = isQualityRepairAcceptanceSafe({
            baseline: routeRepair.inspectionBefore,
            incumbent: curInspection,
            candidate: candInsp,
            allowedModifiedPairs: affectedPairs,
            minSeverityGain: 0.5,
          });

          if (safeBounds && safeConflicts && safeQualityGain) {
            bestGlyphs = candGlyphs;
            curGeom = candGeom;
            bestEval = candEval;
            bestRouteOverrides = preservedOverrides;
            bestCursorMm = candGeom.cursorAdvanceMm;
            bestLeftMm = candBounds.leftMm;
            bestRightMm = candBounds.rightMm;
            bestBottomMm = candBounds.bottomMm;
            bestAppliedBelowU = candGeom.belowU;
            bestFitsLeftBound = candFitsLeft;
            bestFitsRightBound = candFitsRight;
            bestGlyphWidthDelta = widthDelta;
            curInspection = candInsp;
          } else {
            rolledBackAttempts++;
          }
        }
      }
    }

    runtimeSpacingStats.diagnosticProbeCalls += diagnosticProbeCalls;

    qualityDiagnostics = {
      defectCountBefore: routeRepair.inspectionBefore.defects.length,
      defectCountAfter: curInspection.defects.length,
      repaired: curInspection.totalSeverity < routeRepair.inspectionBefore.totalSeverity - 0.1,
      rolledBackAttempts,
      routeRetryCount: routeRepair.routeRetryCount,
      formRepairEvals,
      diagnosticProbeCalls,
      unresolvedDefectKinds: curInspection.defects.map((d) => d.kind),
      intentionalLiftCount: curInspection.intentionalLiftPairs.length,
      connectedPairCount: curInspection.connectedPairs.length,
    };
  }

  runtimeSpacingStats.freshContextPlanEvals += contextPlanEvals;

  const adjustedPairIndices: number[] = [];
  let shiftExtraXHeight = 0;
  for (let i = 1; i < bestShifts.length; i++) {
    if (bestShifts[i] > 0) {
      adjustedPairIndices.push(i);
      shiftExtraXHeight += bestShifts[i];
    }
  }

  const replacedTokenIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (bestGlyphs[i].id !== rawGlyphs[i].id) {
      replacedTokenIndices.push(i);
    }
  }

  const unresolvedPairIndices: number[] = [];
  for (let i = 1; i < n; i++) {
    const c = bestEval.combinedPairConflicts[i - 1];
    if (boundaryHasConflict(c)) {
      unresolvedPairIndices.push(i);
    }
  }

  const totalExtraXHeight = Math.max(0, bestGlyphWidthDelta) + shiftExtraXHeight;

  const result: WordTrajectorySpacingResult = {
    shiftsXHeight: bestShifts,
    resolvedGlyphs: bestGlyphs,
    replacedTokenIndices,
    totalExtraXHeight,
    shiftExtraXHeight,
    glyphWidthDeltaXHeight: bestGlyphWidthDelta,
    cursorAdvanceMm: Number(bestCursorMm.toFixed(4)),
    renderedLeftExtentMm: Number(bestLeftMm.toFixed(4)),
    renderedRightExtentMm: Number(bestRightMm.toFixed(4)),
    renderedBottomExtentMm: Number(bestBottomMm.toFixed(4)),
    appliedBelowU: bestAppliedBelowU,
    fitsLeftBound: bestFitsLeftBound,
    fitsRightBound: bestFitsRightBound,
    baseCollisionScore: Number(baseEval.collisionScore.toFixed(3)),
    finalCollisionScore: Number(bestEval.collisionScore.toFixed(3)),
    baseDescenderCollision: Number(baseEval.descenderCollision.toFixed(3)),
    finalDescenderCollision: Number(bestEval.descenderCollision.toFixed(3)),
    baseLoopIntersections: baseEval.loopIntersections,
    finalLoopIntersections: bestEval.loopIntersections,
    basePlanCost: Number(baseEval.planCost.toFixed(3)),
    finalPlanCost: Number(bestEval.planCost.toFixed(3)),
    adjustedPairIndices,
    unresolvedConflict: unresolvedPairIndices.length > 0,
    unresolvedPairIndices,
    contextualSwaps,
    contextPlanEvals,
    freshContextPlanEvals: contextPlanEvals,
    cacheHit: false,
    ...(bestRouteOverrides && hasNonEmptyRouteOverrides(bestRouteOverrides)
      ? { routeOverrides: bestRouteOverrides }
      : {}),
    ...(qualityDiagnostics ? { qualityDiagnostics } : {}),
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

  return cloneResult(result, false);
}
