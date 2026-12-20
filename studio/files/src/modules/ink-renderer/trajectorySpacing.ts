import type { GlyphSample, HandwritingBank, MatchedToken } from '../handwriting-bank/types';
import { place, plan, supported } from './penMotion.js';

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

export interface ContextualGlyphSwapRecord {
  tokenIndex: number;
  fromGlyphId: string;
  toGlyphId: string;
  reason: ContextualSwapReason;
  scoreBefore: number;
  scoreAfter: number;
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

    placed.push(
      place(
        g,
        (cursorMm + lbMm) / unitMm,
        tokenYShiftMm / unitMm,
        (scaleMmPerPx * widthScale) / unitMm,
        scaleMmPerPx / unitMm,
        tokenExtraTiltRad,
        tokenAlpha,
        aboveU,
        belowU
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
  shiftsXHeight: readonly number[]
): WordPlacementEval {
  const route = plan(placed, cursiveJoin) as PlannedRoute;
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
  };
}

function cloneResult(r: WordTrajectorySpacingResult): WordTrajectorySpacingResult {
  return {
    ...r,
    shiftsXHeight: r.shiftsXHeight.slice(),
    resolvedGlyphs: r.resolvedGlyphs.slice(),
    replacedTokenIndices: r.replacedTokenIndices.slice(),
    adjustedPairIndices: r.adjustedPairIndices.slice(),
    unresolvedPairIndices: r.unresolvedPairIndices.slice(),
    contextualSwaps: r.contextualSwaps ? r.contextualSwaps.map((s) => ({ ...s })) : [],
  };
}

export interface GlyphBodySlantEstimate {
  /** Forward-leaning slant in degrees (+ = right/italic lean, - = backward lean, 0 = upright) */
  slantDeg: number;
  /** True only when the glyph has sufficient coherent vertical stem strokes to determine slant reliably */
  reliable: boolean;
}

const glyphSlantCache = new WeakMap<GlyphSample, GlyphBodySlantEstimate>();

/**
 * Estimates the principal body stem slant of a trajectory glyph (in degrees).
 * Returns reliable=false for round, horizontal, or short-stem letters so slant
 * comparison never fires on ambiguous shapes.
 */
export function estimateGlyphBodySlant(glyph: GlyphSample): GlyphBodySlantEstimate {
  const cached = glyphSlantCache.get(glyph);
  if (cached) return cached;

  if (!glyph.penPaths || glyph.penPaths.length === 0 || glyph.refXHeightPx <= 0) {
    const res = { slantDeg: 0, reliable: false };
    glyphSlantCache.set(glyph, res);
    return res;
  }

  const baseU = glyph.height * glyph.baselineRatio;
  const scaleTo40 = 40 / glyph.refXHeightPx;
  let sumSin = 0;
  let sumCos = 0;
  let sumWeight = 0;

  for (const stroke of glyph.penPaths) {
    for (let i = 1; i < stroke.length; i++) {
      const p0 = stroke[i - 1];
      const p1 = stroke[i];
      const x0 = (p0[0] / 4) * scaleTo40;
      const y0 = (p0[1] / 4 - baseU) * scaleTo40;
      const x1 = (p1[0] / 4) * scaleTo40;
      const y1 = (p1[1] / 4 - baseU) * scaleTo40;
      const midY = (y0 + y1) * 0.5;
      // Only consider main body vertical stems strictly above baseline (x-height band [-42, 0])
      // so deep descender loops never skew body slant estimation.
      if (midY < -42 || midY > 0) continue;

      let dx = x1 - x0;
      let dy = y1 - y0;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      const segLen = Math.hypot(dx, dy);
      if (segLen < 1.1 || absDy < absDx * 1.05) continue;

      // Orient upward (dy < 0) so right-leaning cursive has dx > 0 -> positive slantDeg
      if (dy > 0) {
        dx = -dx;
        dy = -dy;
      }
      const theta = Math.atan2(dx, -dy);
      if (Math.abs(theta) > (55 * Math.PI) / 180) continue;

      sumSin += absDy * Math.sin(theta);
      sumCos += absDy * Math.cos(theta);
      sumWeight += absDy;
    }
  }

  const resultant = sumWeight > 1e-6 ? Math.hypot(sumSin, sumCos) / sumWeight : 0;
  const reliable = sumWeight >= 22 && resultant >= 0.72;
  const slantDeg = reliable ? (Math.atan2(sumSin, sumCos) * 180) / Math.PI : 0;
  const out: GlyphBodySlantEstimate = {
    slantDeg: Number(slantDeg.toFixed(2)),
    reliable,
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

function localStrokeTangentRad(
  main: readonly TrajectoryPoint[],
  idx: number,
  towardsEnd: boolean
): number | null {
  if (main.length < 2) return null;
  const clamped = Math.max(0, Math.min(main.length - 1, idx));
  const p = main[clamped];
  const step = towardsEnd ? -1 : 1;
  let q = main[Math.max(0, Math.min(main.length - 1, clamped + step * 8))];
  if (Math.hypot(q.x - p.x, q.y - p.y) < 1.8) {
    q = main[Math.max(0, Math.min(main.length - 1, clamped - step * 8))];
  }
  const dx = towardsEnd ? p.x - q.x : q.x - p.x;
  const dy = towardsEnd ? p.y - q.y : q.y - p.y;
  if (Math.hypot(dx, dy) < 0.8) return null;
  return Math.atan2(dy, dx);
}

/**
 * Evaluates a single adjacent boundary from penMotion.plan() in whole-word context:
 * - active link cost, connector length, height drop, and entry/exit direction continuity;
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
    typeof link.first === 'number' ? localStrokeTangentRad(left.main, link.first, true) : null;
  const entryTan =
    typeof link.last === 'number' ? localStrokeTangentRad(right.main, link.last, false) : null;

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
  pairMetrics: LinkSeamMetrics[];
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
    const m = measureLinkSeamQuality(placed[i - 1], placed[i], evalRes.route.links[i - 1], cursiveJoin);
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
    pairMetrics,
    slantPenalties,
    totalSlantPenalty,
  };
}

const MAX_CONTEXT_POSITIONS = 10;
const MAX_CONTEXT_ALTS_PER_LETTER = 3;
const MAX_CONTEXT_EVALS_PER_WORD = 12;
const MAX_CONTEXT_PASSES = 1;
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
    const route = plan(geom.placed, 0) as PlannedRoute;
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
      return cloneResult(cached);
    }
  }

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

  // 3C. Contextual whole-word form selection in B/C trajectory mode (Task #08 §2):
  // Even with ZERO collisions, evaluate unlocked lowercase letters with compatible alternatives
  // using full-word penMotion.plan() context (entry + exit, height drop, direction continuity,
  // connector length, natural lift neutrality, and reliable anomalous slant mismatch).
  const contextualSwaps: ContextualGlyphSwapRecord[] = [];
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

    // Collect eligible lowercase unlocked positions that have >= 2 bank variants and a same-alphabet neighbor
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
      // Bound position count deterministically on very long words
      let positionsToCheck = allEligiblePositions;
      if (positionsToCheck.length > MAX_CONTEXT_POSITIONS) {
        const sampled: number[] = [];
        for (let k = 0; k < MAX_CONTEXT_POSITIONS; k++) {
          const idx = Math.floor((k * positionsToCheck.length) / MAX_CONTEXT_POSITIONS);
          sampled.push(positionsToCheck[idx]);
        }
        positionsToCheck = sampled;
      }

      let bestCtxEval = evaluateContextualWordQuality(
        bestPlacedGeom.placed,
        bestGlyphs,
        bestEval,
        bank.style.cursiveJoin
      );
      const bestShiftSum = bestShifts.reduce((a, b) => a + b, 0);
      let contextEvals = 0;

      for (
        let pass = 0;
        pass < MAX_CONTEXT_PASSES && contextEvals < MAX_CONTEXT_EVALS_PER_WORD;
        pass++
      ) {
        let passChanged = false;

        for (const tokenIdx of positionsToCheck) {
          if (contextEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;

          // Skip letters whose adjacent eligible seams are already very smooth (low total seam score)
          // AND whose slant matches neighbors — preserves natural diversity and keeps long docs fast.
          const smoothEnoughThreshold = 7.2 * Math.max(0.25, bank.style.cursiveJoin);
          const leftMetric = tokenIdx > 0 ? bestCtxEval.pairMetrics[tokenIdx - 1] : null;
          const rightMetric =
            tokenIdx < bestCtxEval.pairMetrics.length ? bestCtxEval.pairMetrics[tokenIdx] : null;
          const leftNeedsWork = Boolean(
            leftMetric?.eligible && (!leftMetric.isActive || leftMetric.score > smoothEnoughThreshold)
          );
          const rightNeedsWork = Boolean(
            rightMetric?.eligible &&
              (!rightMetric.isActive || rightMetric.score > smoothEnoughThreshold)
          );
          const slantNeedsWork = bestCtxEval.slantPenalties[tokenIdx] > 0;
          if (!leftNeedsWork && !rightNeedsWork && !slantNeedsWork) continue;

          const alternatives = getCompatibleTrajectoryAlternatives(
            bank,
            tokens[tokenIdx],
            bestGlyphs[tokenIdx],
            lockedChars,
            MAX_CONTEXT_ALTS_PER_LETTER
          );
          if (alternatives.length === 0) continue;

          let bestLocal: {
            glyphs: GlyphSample[];
            alt: GlyphSample;
            geom: PlacedTrajectoryWordGeometry;
            evalRes: WordPlacementEval;
            ctxEval: ContextualWordEvaluation;
            bounds: ReturnType<typeof computePlacedWordInkBoundsMm>;
            widthDelta: number;
            fitsLeft: boolean;
            fitsRight: boolean;
            reason: ContextualSwapReason;
          } | null = null;

          for (const alt of alternatives) {
            if (contextEvals >= MAX_CONTEXT_EVALS_PER_WORD) break;
            contextEvals++;

            const candGlyphs = bestGlyphs.slice();
            candGlyphs[tokenIdx] = alt;
            const candSumWidth = candGlyphs.reduce((acc, g) => acc + glyphAdvanceXHeight(g), 0);
            const widthDelta = candSumWidth - baseSumWidth;
            if (Math.max(0, widthDelta) + bestShiftSum > budget + 1e-9) continue;

            const candBelowU =
              typeof explicitBelowU === 'number' && Number.isFinite(explicitBelowU) && explicitBelowU > 0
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
            if (createsOrWorsensBoundaryConflict(bestEval, candEval, tokenIdx)) continue;
            if (candEval.loopIntersections > bestEval.loopIntersections) continue;
            if (candEval.descenderCollision > bestEval.descenderCollision + 0.01) continue;
            if (candEval.collisionScore > bestEval.collisionScore + 0.01) continue;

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
            if (bestFitsLeftBound && !candFitsLeft) continue;
            if (bestFitsRightBound && !candFitsRight) continue;

            const candCtxEval = evaluateContextualWordQuality(
              candGeom.placed,
              candGlyphs,
              candEval,
              bank.style.cursiveJoin
            );

            // Guard 3: NEVER break or materially degrade an already-good neighbor link,
            // and NEVER replace a clean natural pen lift with an awkward/stretched forced connector!
            let violatesNeighborGuard = false;
            const touchedPairs = [tokenIdx - 1, tokenIdx].filter(
              (pIdx) => pIdx >= 0 && pIdx < bestCtxEval.pairMetrics.length
            );
            for (const pIdx of touchedPairs) {
              const beforeP = bestCtxEval.pairMetrics[pIdx];
              const afterP = candCtxEval.pairMetrics[pIdx];
              if (!beforeP.eligible) continue;
              if (beforeP.isGoodActive) {
                if (!afterP.isActive || afterP.score > beforeP.score + 2.0) {
                  violatesNeighborGuard = true;
                  break;
                }
              }
              if (!beforeP.isActive && afterP.isActive && afterP.isAwkwardActive) {
                violatesNeighborGuard = true;
                break;
              }
            }
            if (violatesNeighborGuard) continue;

            // Guard 4: Require meaningful contextual improvement; ties keep original for diversity/determinism
            const threshold = bestLocal ? bestLocal.ctxEval.totalScore - 1e-4 : bestCtxEval.totalScore - CONTEXT_MIN_GAIN;
            if (candCtxEval.totalScore >= threshold) continue;

            // Classify concrete reason for decision audit
            const slantGain = bestCtxEval.totalSlantPenalty - candCtxEval.totalSlantPenalty;
            const leftImproved =
              tokenIdx > 0 &&
              bestCtxEval.pairMetrics[tokenIdx - 1].eligible &&
              candCtxEval.pairMetrics[tokenIdx - 1].score < bestCtxEval.pairMetrics[tokenIdx - 1].score - 0.5;
            const rightImproved =
              tokenIdx < bestCtxEval.pairMetrics.length &&
              bestCtxEval.pairMetrics[tokenIdx].eligible &&
              candCtxEval.pairMetrics[tokenIdx].score < bestCtxEval.pairMetrics[tokenIdx].score - 0.5;
            const replacedAwkwardWithLift = touchedPairs.some(
              (pIdx) => bestCtxEval.pairMetrics[pIdx].isAwkwardActive && !candCtxEval.pairMetrics[pIdx].isActive
            );
            const reason: ContextualSwapReason =
              slantGain >= 1.2 && !leftImproved && !rightImproved
                ? 'anomalous-slant-alignment'
                : replacedAwkwardWithLift
                  ? 'cleaner-pen-lift'
                  : leftImproved && rightImproved
                    ? 'two-sided-seam-improvement'
                    : 'smoother-join';

            bestLocal = {
              glyphs: candGlyphs,
              alt,
              geom: candGeom,
              evalRes: candEval,
              ctxEval: candCtxEval,
              bounds: candBounds,
              widthDelta,
              fitsLeft: candFitsLeft,
              fitsRight: candFitsRight,
              reason,
            };
          }

          if (bestLocal) {
            contextualSwaps.push({
              tokenIndex: tokenIdx,
              fromGlyphId: bestGlyphs[tokenIdx].id,
              toGlyphId: bestLocal.alt.id,
              reason: bestLocal.reason,
              scoreBefore: Number(bestCtxEval.totalScore.toFixed(3)),
              scoreAfter: Number(bestLocal.ctxEval.totalScore.toFixed(3)),
            });
            bestGlyphs = bestLocal.glyphs;
            bestPlacedGeom = bestLocal.geom;
            bestEval = bestLocal.evalRes;
            bestCtxEval = bestLocal.ctxEval;
            bestCursorMm = bestLocal.geom.cursorAdvanceMm;
            bestLeftMm = bestLocal.bounds.leftMm;
            bestRightMm = bestLocal.bounds.rightMm;
            bestBottomMm = bestLocal.bounds.bottomMm;
            bestAppliedBelowU = bestLocal.geom.belowU;
            bestFitsLeftBound = bestLocal.fitsLeft;
            bestFitsRightBound = bestLocal.fitsRight;
            bestGlyphWidthDelta = bestLocal.widthDelta;
            passChanged = true;
          }
        }

        if (!passChanged) break;
      }
    }
  }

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

  return cloneResult(result);
}
