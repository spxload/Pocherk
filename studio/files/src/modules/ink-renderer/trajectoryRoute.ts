import type { GlyphSample } from '../handwriting-bank/types';
import { supported } from './penMotion.js';

export interface CanonicalTrajectoryPoint {
  x: number;
  y: number;
  r: number;
  a: number;
  link?: boolean;
  /** Optional relative speed in [0.25, 1.0] computed by the physical velocity model (№14) */
  v?: number;
}

export interface CanonicalEdgeAnchor {
  /** Nearest vertex index on placed `main` (kept for compatibility) */
  i: number;
  /** Exact canonical segment index in `0 .. main.length - 2` (№18) */
  segIdx: number;
  /** Exact local linear parameter `t` in `[0, 1]` along segment `[main[segIdx], main[segIdx + 1]]` (№18) */
  segT: number;
  /** Physical arc-length position along `main` (in refXHeight=40 units) */
  arcPos: number;
  /** Exact anchor coordinates & pen sample in placed word space (refXHeight=40 units) */
  x: number;
  y: number;
  r: number;
  a: number;
  /** Directed local stroke tangent (rad) in the natural direction of pen travel through this anchor */
  tanRad: number;
  /** Edge support penalty (density-invariant physical arc-length formula) */
  score: number;
  /** True when a short non-stem protruding connector stub (<= 10u) terminates right past this anchor */
  trimsLeftoverStub: boolean;
  /** Length (in refXHeight=40 units) of trimmed leftover stub if `trimsLeftoverStub` is true */
  stubLenU: number;
  /** Deterministic geometric key identifying this anchor independently of point indices */
  anchorKey: string;
}

export interface EnclosedBodyCounter {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  polygon: Array<{ x: number; y: number }>;
  areaU2: number;
}

export interface CanonicalPlacedGlyph {
  paths: CanonicalTrajectoryPoint[][];
  main: CanonicalTrajectoryPoint[];
  /** Cumulative physical arc-length table for `main` */
  mainCumArc: Float64Array;
  /** Total physical arc length of `main` */
  mainTotalArc: number;
  /** Physical arc length of each contour in `paths` */
  pathArcLengths: number[];
  /** Left ([0]) and right ([1]) density-invariant edge anchors */
  edges: [CanonicalEdgeAnchor[], CanonicalEdgeAnchor[]];
  /** Enclosed x-height body ovals/counters (e.g. 'о', 'а', 'д' bowl) protected from link intrusion */
  bodyCounters: EnclosedBodyCounter[];
  /** 1 = Cyrillic letters, 2 = Latin letters, 0 = other */
  letters: number;
  base: number;
  txt: string;
  /** Optional word-position hint ('start' | 'mid' | 'end' | 'single') */
  wordPosition?: 'start' | 'mid' | 'end' | 'single';
  /** Lazily cached barrier arrays for side +1 (right) and -1 (left) */
  _boundaryPos?: Float32Array;
  _boundaryNeg?: Float32Array;
}

export interface CanonicalPlannedLink {
  eligible?: boolean;
  cost: number;
  pts: CanonicalTrajectoryPoint[];
  /** Nearest vertex index on left.main (for legacy consumers) */
  first: number;
  /** Nearest vertex index on right.main (for legacy consumers) */
  last: number;
  /** Exact physical arc-length anchor on left.main */
  firstArc: number;
  /** Exact physical arc-length anchor on right.main */
  lastArc: number;
  /** Exact anchor Y on left.main */
  firstY: number;
  /** Exact anchor Y on right.main */
  lastY: number;
  /** Directed exit turn error (deg) between glyph tangent and link start direction */
  exitTurnDeg: number;
  /** Directed entry turn error (deg) between link end direction and glyph tangent */
  entryTurnDeg: number;
  /** True if left/right anchor cleanly trims a short leftover connector stub */
  trimsLeftStub?: boolean;
  trimsRightStub?: boolean;
  /** Deterministic anchor-pair + curve family key for bounded retry/exclusion in №15 */
  candidateKey?: string;
  kind?: string;
}

export interface CanonicalPlannedRoute {
  runs: CanonicalTrajectoryPoint[][];
  links: CanonicalPlannedLink[];
  text: string;
  /** Number of actual candidate curves evaluated per adjacent boundary pair (strictly <= 36, №19) */
  evaluatedCandidatesByPair?: number[];
}

export interface RoutePlanOverrides {
  /** Excluded candidate keys per pair index (pairIdx = 0..n-2), used by №15 bounded repair */
  excludedCandidatesByPair?: ReadonlyMap<number, ReadonlySet<string>>;
  /** Pair indices forced to natural pen lift (e.g. to drop a spurious bridge cleanly) */
  forcedLiftPairs?: ReadonlySet<number>;
}

const DEDUP_EPS_XY = 1e-6;
const DEDUP_EPS_R = 1e-6;
const DEDUP_EPS_A = 1e-6;

// Strict collinear + single-parameter (x, y, r, a) linearity tolerances for canonical collapse:
// collapses exact linear subdivisions without rounding real curves, corners, or pressure extrema.
const COLLINEAR_EPS_XY = 2e-3;
const COLLINEAR_EPS_R = 2e-3;
const COLLINEAR_EPS_A = 2e-2;

/** Physical arc-length sampling step for continuous anchor search along segments (refXHeight=40). */
const ANCHOR_SAMPLE_STEP_U = 0.75;
/** Physical arc-length penalty weight from nearest stroke endpoint (matches ~0.19/u scale). */
const ANCHOR_END_ARC_WEIGHT = 0.19;
/** Physical arc-length window for local entry/exit slope/tangent estimation (refXHeight=40). */
const SLOPE_ARC_DIST_U = 10.0;
/** Maximum physical stub length eligible for continuous retrace without pen lift (refXHeight=40). */
const STUB_RETRACE_MAX_ARC_U = 16.0;
/** Maximum physical length of a short leftover connector stub that may be cleanly trimmed (№12). */
const LEFTOVER_STUB_MAX_ARC_U = 10.0;
/** Segment rasterization step for barrier occupancy map (refXHeight=40). */
const BOUNDARY_STEP_U = 1.0;
/** Maximum physical arc spacing on simulated link curves (№14) to prevent white gaps. */
const LINK_SAMPLE_STEP_U = 0.85;
/** Maximum candidate curves checked per boundary pair to keep routing strictly O(1). */
export const MAX_CHEAP_LINK_CANDIDATES_PER_PAIR = 36;

function clip(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function wrapAngleDiffRad(a: number, b: number): number {
  let d = Math.abs(a - b) % (2 * Math.PI);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d;
}

export function computeStrokeArcLength(pts: readonly { x: number; y: number }[]): number {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return acc;
}

export function buildCumulativeArc(pts: readonly { x: number; y: number }[]): Float64Array {
  const cum = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    cum[i] = cum[i - 1] + Math.sqrt(dx * dx + dy * dy);
  }
  return cum;
}

/**
 * Canonicalizes a single stroke in strict O(n) time without mutating source data (№11 + №19):
 * 1) Removes consecutive duplicate samples ONLY when ALL 4 channels (x, y, r, a) match.
 *    (Distinct pressure/opacity values at coinciding (x, y) coordinates are preserved!)
 * 2) Collapses strictly redundant intermediate points on a straight segment in a single O(n) streaming
 *    cone/slope-interval pass ONLY when coordinates, radius, and opacity are simultaneously linear
 *    in the SAME monotonic parameter t in [0, 1].
 * Preserves sharp corners, curved arcs, pressure/opacity local extrema, loops, and retraces.
 */
export function canonicalizePenStroke(
  pts: readonly CanonicalTrajectoryPoint[]
): CanonicalTrajectoryPoint[] {
  if (pts.length <= 1) {
    return pts.map((p) => ({ x: p.x, y: p.y, r: p.r, a: p.a }));
  }

  // Step 1: exact full-sample deduplication (x, y, r, a must ALL match)
  const dedup: CanonicalTrajectoryPoint[] = [{ x: pts[0].x, y: pts[0].y, r: pts[0].r, a: pts[0].a }];
  for (let i = 1; i < pts.length; i++) {
    const prev = dedup[dedup.length - 1];
    const cur = pts[i];
    const sameSample =
      Math.abs(cur.x - prev.x) <= DEDUP_EPS_XY &&
      Math.abs(cur.y - prev.y) <= DEDUP_EPS_XY &&
      Math.abs(cur.r - prev.r) <= DEDUP_EPS_R &&
      Math.abs(cur.a - prev.a) <= DEDUP_EPS_A;
    if (!sameSample) {
      dedup.push({ x: cur.x, y: cur.y, r: cur.r, a: cur.a });
    }
  }

  if (dedup.length <= 2) return dedup;

  // Step 2: O(n) streaming cone + slope-interval intersection for exact 4-channel (x, y, r, a) linearity.
  // Guarantees every skipped intermediate point j in (anchorIdx, endIdx) lies within COLLINEAR_EPS_{XY,R,A}
  // of the linear interpolation between anchor and end without ever rescanning prefixes.
  const out: CanonicalTrajectoryPoint[] = [dedup[0]];
  let anchorIdx = 0;

  while (anchorIdx < dedup.length - 1) {
    const a = dedup[anchorIdx];
    const b1 = dedup[anchorIdx + 1];
    const d1x = b1.x - a.x;
    const d1y = b1.y - a.y;
    const s1 = Math.hypot(d1x, d1y);

    // Coinciding (x, y) with distinct (r, a): keep verbatim so pressure/opacity changes are NEVER lost
    if (s1 <= 1e-6) {
      out.push(b1);
      anchorIdx = anchorIdx + 1;
      continue;
    }

    let bestEnd = anchorIdx + 1;
    // Reference unit ray from anchor through first point (used to unwrap relative angles & monotonicity)
    const refAng = Math.atan2(d1y, d1x);
    const refUx = d1x / s1;
    const refUy = d1y / s1;

    // Feasible angular cone [minRelAng, maxRelAng] relative to refAng, plus feasible linear slope intervals
    // for dr/ds and da/ds that satisfy ALL intermediate points j in (anchorIdx, endIdx) simultaneously.
    const halfCone1 = s1 > COLLINEAR_EPS_XY ? Math.asin(Math.min(1, COLLINEAR_EPS_XY / s1)) : Math.PI;
    let minRelAng = -halfCone1;
    let maxRelAng = halfCone1;
    let minDr = (b1.r - a.r - COLLINEAR_EPS_R) / s1;
    let maxDr = (b1.r - a.r + COLLINEAR_EPS_R) / s1;
    let minDa = (b1.a - a.a - COLLINEAR_EPS_A) / s1;
    let maxDa = (b1.a - a.a + COLLINEAR_EPS_A) / s1;
    let prevProj = s1;

    for (let endIdx = anchorIdx + 2; endIdx < dedup.length; endIdx++) {
      const c = dedup[endIdx];
      const dx = c.x - a.x;
      const dy = c.y - a.y;
      const sc = Math.hypot(dx, dy);
      if (sc <= 1e-6) {
        // Closed return to anchor point (loop / zero-length retrace) — NEVER collapse!
        break;
      }

      // Must advance strictly forward along the initial ray (prevents backtracking / zero-delta pressure steps)
      const proj = dx * refUx + dy * refUy;
      if (proj <= prevProj + 1e-6) {
        break;
      }

      // Compute signed angle relative to refAng in (-PI, PI]
      let relAng = Math.atan2(dy, dx) - refAng;
      if (relAng > Math.PI) relAng -= 2 * Math.PI;
      else if (relAng < -Math.PI) relAng += 2 * Math.PI;

      // Check whether endpoint c itself lies inside the cone & slope intervals of all prior intermediates
      const dr = (c.r - a.r) / sc;
      const da = (c.a - a.a) / sc;
      const validEndpoint =
        relAng >= minRelAng - 1e-9 &&
        relAng <= maxRelAng + 1e-9 &&
        dr >= minDr - 1e-9 &&
        dr <= maxDr + 1e-9 &&
        da >= minDa - 1e-9 &&
        da <= maxDa + 1e-9;

      if (!validEndpoint) {
        break;
      }

      // Tighten cone & slope intervals to include c as an intermediate for subsequent points
      const halfConeC = sc > COLLINEAR_EPS_XY ? Math.asin(Math.min(1, COLLINEAR_EPS_XY / sc)) : Math.PI;
      const nextMinAng = Math.max(minRelAng, relAng - halfConeC);
      const nextMaxAng = Math.min(maxRelAng, relAng + halfConeC);
      const nextMinDr = Math.max(minDr, (c.r - a.r - COLLINEAR_EPS_R) / sc);
      const nextMaxDr = Math.min(maxDr, (c.r - a.r + COLLINEAR_EPS_R) / sc);
      const nextMinDa = Math.max(minDa, (c.a - a.a - COLLINEAR_EPS_A) / sc);
      const nextMaxDa = Math.min(maxDa, (c.a - a.a + COLLINEAR_EPS_A) / sc);

      bestEnd = endIdx;
      prevProj = proj;
      minRelAng = nextMinAng;
      maxRelAng = nextMaxAng;
      minDr = nextMinDr;
      maxDr = nextMaxDr;
      minDa = nextMinDa;
      maxDa = nextMaxDa;

      if (minRelAng > maxRelAng || minDr > maxDr || minDa > maxDa) {
        break;
      }
    }

    out.push(dedup[bestEnd]);
    anchorIdx = bestEnd;
  }

  return out;
}

/**
 * Evaluates a point along a polyline at exact physical arc length `s` in [0, totalArc],
 * returning linearly interpolated (x, y, r, a) and nearest vertex index.
 */
export function samplePolylineAtArc(
  pts: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  s: number
): { pt: CanonicalTrajectoryPoint; nearestIdx: number } {
  const n = pts.length;
  if (n === 0) {
    return { pt: { x: 0, y: 0, r: 1.5, a: 235 }, nearestIdx: 0 };
  }
  if (n === 1 || s <= 0) {
    return { pt: { ...pts[0] }, nearestIdx: 0 };
  }
  const total = cumArc[n - 1];
  if (s >= total || total <= 1e-9) {
    return { pt: { ...pts[n - 1] }, nearestIdx: n - 1 };
  }

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumArc[mid] <= s) lo = mid;
    else hi = mid;
  }

  const segStart = cumArc[lo];
  const segEnd = cumArc[lo + 1];
  const span = segEnd - segStart;
  const t = span > 1e-9 ? clip((s - segStart) / span, 0, 1) : 0;
  const a = pts[lo];
  const b = pts[lo + 1];
  return {
    pt: {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      r: a.r + (b.r - a.r) * t,
      a: a.a + (b.a - a.a) * t,
    },
    nearestIdx: t < 0.5 ? lo : lo + 1,
  };
}

/**
 * Measures the directed stroke tangent (rad) at `arcPos` along `main` in the natural travel
 * direction of the pen:
 * - For exit (`side = 1`): vector arriving at `arcPos` from the main body side of the stroke.
 * - For entry (`side = 0`): vector departing from `arcPos` into the main body side of the stroke.
 * Completely invariant to point density, duplicates, and uneven sampling.
 */
export function measureDirectedAnchorTangentRad(
  main: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  arcPos: number,
  side: 0 | 1,
  windowArcU = SLOPE_ARC_DIST_U
): number {
  const total = cumArc.length > 0 ? cumArc[cumArc.length - 1] : 0;
  if (main.length < 2 || total <= 1e-6) return 0;

  const { pt: p } = samplePolylineAtArc(main, cumArc, arcPos);
  // Determine which direction along `main` leads into the bulk of the glyph body:
  const bodySideSign: -1 | 1 = arcPos >= total * 0.5 ? -1 : 1;
  // For exit (side=1): arrive from bodySideSign toward `p` -> vector = p - qBody
  // For entry (side=0): depart from `p` toward bodySideSign -> vector = qBody - p
  const probeArc = clip(arcPos + bodySideSign * windowArcU, 0, total);
  let { pt: q } = samplePolylineAtArc(main, cumArc, probeArc);
  let flipped = false;
  if (Math.hypot(q.x - p.x, q.y - p.y) < 2.0) {
    const altArc = clip(arcPos - bodySideSign * windowArcU, 0, total);
    q = samplePolylineAtArc(main, cumArc, altArc).pt;
    flipped = true;
  }

  let dx = side === 1 ? p.x - q.x : q.x - p.x;
  let dy = side === 1 ? p.y - q.y : q.y - p.y;
  if (flipped) {
    dx = -dx;
    dy = -dy;
  }
  if (Math.hypot(dx, dy) < 1e-5) return 0;
  return Math.atan2(dy, dx);
}

interface LeftoverStubBinding {
  hasStub: boolean;
  /** Exact canonical segment index `0 .. main.length - 2` where the inner bend sits (№18) */
  bendSegIdx: number;
  /** Exact local linear parameter `t` in `[0, 1]` on `bendSegIdx` (№18) */
  bendSegT: number;
  /** True if the stub is at the end (`totalArc`), false if at the start (`0`) */
  atEnd: boolean;
  innerArc: number;
  stubLenU: number;
}

/**
 * Detects whether the very start or very end of `main` is a short outward leftover connector stub
 * (length <= 10u, mostly horizontal/shallow tail protruding past the body with a distinct bend >= 50 deg
 * off a tall vertical stem, NOT a structural letter stroke like 'л', 'х', 'н', 'у', 'щ').
 * Binds the inner bend to exact `(bendSegIdx, bendSegT, atEnd)` so non-uniform scaling preserves
 * exact arc & coordinate placement (№18).
 */
function detectLeftoverEndpointStub(
  main: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  side: 0 | 1
): LeftoverStubBinding {
  const none: LeftoverStubBinding = {
    hasStub: false,
    bendSegIdx: 0,
    bendSegT: 0,
    atEnd: true,
    innerArc: 0,
    stubLenU: 0,
  };
  const n = main.length;
  if (n < 3) return none;
  const total = cumArc[n - 1];
  if (total < 24) return none;

  const sign = side === 1 ? 1 : -1;
  // Check both stroke endpoints (since stroke traversal order can be forward or reversed)
  for (const atEnd of [true, false]) {
    const endPt = atEnd ? main[n - 1] : main[0];
    if (endPt.y < -40 || endPt.y > 4) continue;

    // Walk inward from endpoint up to LEFTOVER_STUB_MAX_ARC_U looking for the first clear corner bend
    const idxSeq: number[] = [];
    if (atEnd) {
      for (let i = n - 2; i >= 1; i--) {
        const dArc = total - cumArc[i];
        if (dArc > LEFTOVER_STUB_MAX_ARC_U) break;
        if (dArc >= 2.2) idxSeq.push(i);
      }
    } else {
      for (let i = 1; i < n - 1; i++) {
        const dArc = cumArc[i];
        if (dArc > LEFTOVER_STUB_MAX_ARC_U) break;
        if (dArc >= 2.2) idxSeq.push(i);
      }
    }

    for (const bendIdx of idxSeq) {
      const bendPt = main[bendIdx];
      const stubArc = atEnd ? total - cumArc[bendIdx] : cumArc[bendIdx];
      const stubDx = endPt.x - bendPt.x;
      const stubDy = endPt.y - bendPt.y;
      const stubLen = Math.hypot(stubDx, stubDy);

      // Must actually protrude OUTWARD on this side (side=1 -> rightward, side=0 -> leftward)
      if (stubDx * sign < 2.5) continue;
      // Must be a short shallow horizontal connector stub (protects 'л' entry hook, 'х' legs, stems of 'н', 'у', 'щ')
      if (Math.abs(stubDy) > 4.5 || Math.abs(stubDy) > Math.abs(stubDx) * 0.65) continue;
      if (stubLen < 2.5 || stubArc > LEFTOVER_STUB_MAX_ARC_U) continue;
      if (bendPt.y < -40 || bendPt.y > 4) continue;

      // Measure inner body segment direction right past the bend (over ~8u into body)
      const inwardDir = atEnd ? -1 : 1;
      const bodyArc = clip(cumArc[bendIdx] + inwardDir * 8.0, 0, total);
      const bodyPt = samplePolylineAtArc(main, cumArc, bodyArc).pt;
      const bDx = bodyPt.x - bendPt.x;
      const bDy = bodyPt.y - bendPt.y;
      if (Math.hypot(bDx, bDy) < 5.0) continue;

      // Require an unmistakable corner bend (>= 50 deg) off a tall vertical structural stem
      // (so diagonal legs like 'л' or 'х' and smooth curved bowls are NEVER trimmed).
      const stubAngle = Math.atan2(stubDy, stubDx);
      const bodyContinuationAngle = Math.atan2(-bDy, -bDx);
      const turnDeg = (wrapAngleDiffRad(stubAngle, bodyContinuationAngle) * 180) / Math.PI;
      const bodyIsVerticalStem =
        Math.abs(bDy) >= 5.5 && Math.abs(bDx) <= Math.abs(bDy) * 0.85;
      if (turnDeg >= 50 && bodyIsVerticalStem) {
        const segIdx = Math.min(bendIdx, n - 2);
        const segT = bendIdx > n - 2 ? 1 : 0;
        return {
          hasStub: true,
          bendSegIdx: segIdx,
          bendSegT: segT,
          atEnd,
          innerArc: cumArc[bendIdx],
          stubLenU: stubArc,
        };
      }
    }
  }

  return none;
}

/** Evaluates exact placed (x, y, r, a, arcPos) from a canonical (segIdx, segT) binding (№18). */
function evaluateSegmentParamOnPlaced(
  main: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  segIdx: number,
  segT: number
): { pt: CanonicalTrajectoryPoint; arcPos: number; nearestIdx: number } {
  const n = main.length;
  if (n === 0) {
    return { pt: { x: 0, y: 0, r: 1.5, a: 235 }, arcPos: 0, nearestIdx: 0 };
  }
  if (n === 1) {
    return { pt: { ...main[0] }, arcPos: 0, nearestIdx: 0 };
  }
  const idx = clip(segIdx, 0, n - 2);
  const t = clip(segT, 0, 1);
  const a = main[idx];
  const b = main[idx + 1];
  const segArc = cumArc[idx + 1] - cumArc[idx];
  return {
    pt: {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      r: a.r + (b.r - a.r) * t,
      a: a.a + (b.a - a.a) * t,
    },
    arcPos: cumArc[idx] + segArc * t,
    nearestIdx: t < 0.5 ? idx : idx + 1,
  };
}

/**
 * Extracts density-invariant natural edge anchors along `main` for side 0 (left/entry) or 1 (right/exit) (№11 + №12).
 * - Uses continuous physical arc-length evaluation (canonical vertices + uniform 0.5u arc samples).
 * - Excludes auxiliary strokes (dots of 'ё', breve of 'й', crossbar of 'т'), descender loops (y > 5),
 *   and high ascender ornaments (y < -42).
 * - Detects clean short leftover stubs without cutting structural letter strokes.
 * - Shared identically by route planning (`trajectoryRoute.ts`) and geometric pre-scoring (`trajectorySpacing.ts`).
 */
export function extractCanonicalEdgeAnchors(
  main: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  side: 0 | 1,
  precomputedStubInfo?: LeftoverStubBinding
): CanonicalEdgeAnchor[] {
  const n = main.length;
  if (n === 0) return [];
  const totalArc = cumArc[n - 1];
  const sign = side === 1 ? 1 : -1;

  // Step 1: exact extreme X inside the x-height body band [-40, 4) across continuous segments
  let edge = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = main[i];
    if (p.y >= -40 && p.y < 4) {
      const v = p.x * sign;
      if (v > edge) edge = v;
    }
    if (i + 1 < n) {
      const q = main[i + 1];
      const dy = q.y - p.y;
      if (Math.abs(dy) > 1e-9) {
        if ((p.y < -40 && q.y > -40) || (p.y > -40 && q.y < -40)) {
          const t = (-40 - p.y) / dy;
          const v = (p.x + (q.x - p.x) * t) * sign;
          if (v > edge) edge = v;
        }
        if ((p.y < 3.999 && q.y > 3.999) || (p.y > 3.999 && q.y < 3.999)) {
          const t = (3.999 - p.y) / dy;
          const v = (p.x + (q.x - p.x) * t) * sign;
          if (v > edge) edge = v;
        }
      }
    }
  }
  if (!Number.isFinite(edge)) return [];

  interface RawSlot {
    i: number;
    segIdx: number;
    segT: number;
    arcPos: number;
    x: number;
    y: number;
    r: number;
    a: number;
    score: number;
    trimsLeftoverStub: boolean;
    stubLenU: number;
  }
  const slots = new Map<number, RawSlot>();

  const consider = (
    x: number,
    y: number,
    r: number,
    a: number,
    arcPos: number,
    nearestIdx: number,
    segIdx: number,
    segT: number,
    trimsLeftoverStub = false,
    stubLenU = 0
  ) => {
    const offset = trimsLeftoverStub ? 0 : edge - sign * x;
    if (y < -42 || y > 5 || offset > 9) return;
    const baseKey = Math.floor((5 - y) / 12);
    const key = trimsLeftoverStub ? baseKey + 100 : baseKey;
    const endDistArc = trimsLeftoverStub
      ? 0
      : Math.min(arcPos, Math.max(0, totalArc - arcPos));
    const stubBonus = trimsLeftoverStub ? -0.45 : 0;
    const score =
      offset +
      Math.min(6, endDistArc * ANCHOR_END_ARC_WEIGHT) +
      Math.abs(y + (side === 1 ? 6 : 14)) * 0.057 +
      stubBonus;
    const cur = slots.get(key);
    const better =
      !cur ||
      score < cur.score - 1e-6 ||
      (Math.abs(score - cur.score) <= 1e-6 &&
        (Math.abs(y - cur.y) > 1e-6 ? y > cur.y : x * sign > cur.x * sign));
    if (better) {
      slots.set(key, {
        i: nearestIdx,
        segIdx,
        segT,
        arcPos,
        x,
        y,
        r,
        a,
        score,
        trimsLeftoverStub,
        stubLenU,
      });
    }
  };

  // Step 2: single linear O(N) pass over canonical vertices & segment interior points (exact segIdx + segT)
  const maxSegIdx = Math.max(0, n - 2);
  for (let i = 0; i < n; i++) {
    const p = main[i];
    const vSegIdx = i < n - 1 ? i : maxSegIdx;
    const vSegT = i < n - 1 ? 0 : n > 1 ? 1 : 0;
    consider(p.x, p.y, p.r, p.a, cumArc[i], i, vSegIdx, vSegT, false, 0);
    if (i + 1 < n) {
      const q = main[i + 1];
      const segLen = cumArc[i + 1] - cumArc[i];
      if (segLen > ANCHOR_SAMPLE_STEP_U) {
        // Skip interior sampling if the entire segment is strictly outside the edge band or Y band
        const segMaxEdge = Math.max(p.x * sign, q.x * sign);
        const segMinY = p.y < q.y ? p.y : q.y;
        const segMaxY = p.y > q.y ? p.y : q.y;
        if (edge - segMaxEdge <= 9 && segMaxY >= -42 && segMinY <= 5) {
          const steps = Math.ceil(segLen / ANCHOR_SAMPLE_STEP_U);
          const dx = q.x - p.x;
          const dy = q.y - p.y;
          const dr = q.r - p.r;
          const da = q.a - p.a;
          const baseArc = cumArc[i];
          for (let k = 1; k < steps; k++) {
            const t = k / steps;
            consider(
              p.x + dx * t,
              p.y + dy * t,
              p.r + dr * t,
              p.a + da * t,
              baseArc + segLen * t,
              t < 0.5 ? i : i + 1,
              i,
              t,
              false,
              0
            );
          }
        }
      }
    }
  }

  // Step 3: register clean inner bend via exact (bendSegIdx, bendSegT) binding (№18)
  const stubInfo = precomputedStubInfo ?? detectLeftoverEndpointStub(main, cumArc, side);
  if (stubInfo.hasStub && n >= 2) {
    const bound = evaluateSegmentParamOnPlaced(main, cumArc, stubInfo.bendSegIdx, stubInfo.bendSegT);
    const actualStubLen = stubInfo.atEnd ? Math.max(0, totalArc - bound.arcPos) : bound.arcPos;
    if (actualStubLen > 0.5 && actualStubLen <= LEFTOVER_STUB_MAX_ARC_U + 0.5) {
      consider(
        bound.pt.x,
        bound.pt.y,
        bound.pt.r,
        bound.pt.a,
        bound.arcPos,
        bound.nearestIdx,
        clip(stubInfo.bendSegIdx, 0, maxSegIdx),
        clip(stubInfo.bendSegT, 0, 1),
        true,
        actualStubLen
      );
    }
  }

  // Step 4: compute directed tangent ONCE per winning slot (<= 5 slots total!)
  const out: CanonicalEdgeAnchor[] = [];
  for (const [key, s] of slots.entries()) {
    const tanRad = measureDirectedAnchorTangentRad(main, cumArc, s.arcPos, side);
    const anchorKey = `${side}:${key}:${Math.round(s.arcPos * 2)}:${s.trimsLeftoverStub ? 'T' : 'N'}`;
    out.push({
      ...s,
      tanRad,
      anchorKey,
    });
  }
  return out.sort((a, b) => a.score - b.score || a.y - b.y || a.x - b.x);
}

/**
 * Detects enclosed body ovals/counters (in x-height band y in [-40, 4], area >= 45 u^2)
 * on a glyph's canonical contours so adaptive link curves never invade letter counters (№13).
 * Strictly bounded O(1) work per glyph (max 80 segments checked).
 */
function extractEnclosedBodyCounters(
  paths: readonly CanonicalTrajectoryPoint[][]
): EnclosedBodyCounter[] {
  const counters: EnclosedBodyCounter[] = [];

  for (const stroke of paths) {
    if (stroke.length < 4) continue;
    const cum = buildCumulativeArc(stroke);
    const total = cum[stroke.length - 1];
    if (total < 18 || total > 360) continue;

    // Sample at ~2.5u for fast O(1) counter detection
    const segCount = Math.min(80, Math.max(4, Math.round(total / 2.5)));
    const pts: Array<{ x: number; y: number }> = new Array(segCount + 1);
    for (let k = 0; k <= segCount; k++) {
      const p = samplePolylineAtArc(stroke, cum, (k * total) / segCount).pt;
      pts[k] = { x: p.x, y: p.y };
    }

    let foundForStroke = false;
    for (let i = 0; i < segCount - 4 && !foundForStroke; i++) {
      const pi = pts[i];
      if (pi.y < -42 || pi.y > 4) continue;
      for (let j = i + 5; j <= segCount && !foundForStroke; j++) {
        const pj = pts[j];
        if (pj.y < -42 || pj.y > 4) continue;
        const d = Math.hypot(pj.x - pi.x, pj.y - pi.y);
        if (d > 4.2) continue;

        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        let area2 = 0;
        const poly: Array<{ x: number; y: number }> = [];
        for (let k = i; k <= j; k++) {
          const pk = pts[k];
          poly.push(pk);
          if (pk.x < minX) minX = pk.x;
          if (pk.x > maxX) maxX = pk.x;
          if (pk.y < minY) minY = pk.y;
          if (pk.y > maxY) maxY = pk.y;
        }
        if (maxY > 6 || minY < -44) continue;
        for (let k = 0; k < poly.length; k++) {
          const a = poly[k];
          const b = poly[(k + 1) % poly.length];
          area2 += a.x * b.y - b.x * a.y;
        }
        const area = Math.abs(area2) * 0.5;
        if (area >= 45 && maxX - minX >= 6 && maxY - minY >= 6) {
          counters.push({ minX, maxX, minY, maxY, polygon: poly, areaU2: area });
          foundForStroke = true;
        }
      }
    }
  }
  return counters;
}

export function isPointInsidePolygon(
  x: number,
  y: number,
  poly: readonly { x: number; y: number }[]
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

interface CanonicalGlyphModel {
  paths: CanonicalTrajectoryPoint[][];
  pathArcLengths: number[];
  /** Enclosed body counters precomputed once in glyph-local coordinates (scaled to refXHeight=40) */
  normBodyCounters: EnclosedBodyCounter[];
  /** Precomputed canonical edge anchors in refXHeight=40 normalized space */
  normEdges: [CanonicalEdgeAnchor[], CanonicalEdgeAnchor[]];
  /** Precomputed cumulative arc length of normalized main stroke */
  normMainCumArc: Float64Array;
  /** Whether normalized main has any point above x-height (y < -40) or below baseline (y > 0) */
  normMainHasAscender: boolean;
  normMainHasDescender: boolean;
  /** Precomputed leftover stub descriptors bound to exact canonical (segIdx, segT) (№18) */
  leftStub: LeftoverStubBinding;
  rightStub: LeftoverStubBinding;
  normMainTotalArc: number;
  scaleTo40: number;
  letters: number;
  base: number;
  txt: string;
}

const canonicalModelCache = new WeakMap<GlyphSample, CanonicalGlyphModel>();

function buildCanonicalGlyphModel(g: GlyphSample): CanonicalGlyphModel {
  const cached = canonicalModelCache.get(g);
  if (cached) return cached;

  const base = g.height * g.baselineRatio;
  const scaleTo40 = g.refXHeightPx > 0 ? 40 / g.refXHeightPx : 1;
  const rawPaths = g.penPaths ?? [];

  const canonicalWithArc = rawPaths
    .map((stroke) => {
      const pts: CanonicalTrajectoryPoint[] = stroke.map(([x, y, r, a]) => ({
        x: x / 4,
        y: y / 4 - base,
        r: r / 4,
        a,
      }));
      const canon = canonicalizePenStroke(pts);
      const arc = computeStrokeArcLength(canon);
      let minX = Infinity;
      let maxY = -Infinity;
      for (const p of canon) {
        if (p.x < minX) minX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const tieKey =
        (Number.isFinite(minX) ? minX : 0) * 1e-3 - (Number.isFinite(maxY) ? maxY : 0) * 1e-6;
      return { canon, arc, tieKey };
    })
    .filter((entry) => entry.canon.length > 0)
    // Select main stroke strictly by physical arc length (descending), NEVER raw point count!
    .sort((a, b) => {
      if (Math.abs(b.arc - a.arc) > 1e-4) return b.arc - a.arc;
      return a.tieKey - b.tieKey;
    });

  const paths = canonicalWithArc.map((e) => e.canon);
  const pathArcLengths = canonicalWithArc.map((e) => e.arc);
  const letters = /^[а-яё]+$/i.test(g.text) ? 1 : /^[a-z]+$/i.test(g.text) ? 2 : 0;

  // Precompute body counters, leftover stub metadata, and normalized edge anchors ONCE per GlyphSample
  const normPaths = paths.map((s) =>
    s.map((p) => ({
      x: p.x * scaleTo40,
      y: p.y * scaleTo40,
      r: p.r * scaleTo40,
      a: p.a,
    }))
  );
  const normBodyCounters = letters ? extractEnclosedBodyCounters(normPaths) : [];
  let leftStub: LeftoverStubBinding = {
    hasStub: false,
    bendSegIdx: 0,
    bendSegT: 0,
    atEnd: false,
    innerArc: 0,
    stubLenU: 0,
  };
  let rightStub: LeftoverStubBinding = {
    hasStub: false,
    bendSegIdx: 0,
    bendSegT: 0,
    atEnd: true,
    innerArc: 0,
    stubLenU: 0,
  };
  let normMainTotalArc = 0;
  let normMainCumArc: Float64Array = new Float64Array(0);
  let normMainHasAscender = false;
  let normMainHasDescender = false;
  const normEdges: [CanonicalEdgeAnchor[], CanonicalEdgeAnchor[]] = [[], []];

  if (normPaths[0] && normPaths[0].length >= 1) {
    const nm = normPaths[0];
    normMainCumArc = buildCumulativeArc(nm);
    normMainTotalArc = normMainCumArc[nm.length - 1];
    for (let i = 0; i < nm.length; i++) {
      const py = nm[i].y;
      if (py < -40) normMainHasAscender = true;
      else if (py > 0) normMainHasDescender = true;
    }
    if (letters) {
      if (nm.length >= 3 && normMainTotalArc > 1e-6) {
        leftStub = detectLeftoverEndpointStub(nm, normMainCumArc, 0);
        rightStub = detectLeftoverEndpointStub(nm, normMainCumArc, 1);
      }
      normEdges[0] = extractCanonicalEdgeAnchors(nm, normMainCumArc, 0, leftStub);
      normEdges[1] = extractCanonicalEdgeAnchors(nm, normMainCumArc, 1, rightStub);
    }
  }

  const model: CanonicalGlyphModel = {
    paths,
    pathArcLengths,
    normBodyCounters,
    normEdges,
    normMainCumArc,
    normMainHasAscender,
    normMainHasDescender,
    leftStub,
    rightStub,
    normMainTotalArc,
    scaleTo40,
    letters,
    base,
    txt: g.text,
  };
  canonicalModelCache.set(g, model);
  return model;
}

/**
 * Places a canonicalized trajectory glyph into word-local refXHeight=40 coordinates.
 * Applies exact vertical compression (`above`, `below`), scale, rotation, and opacity,
 * binding every edge anchor, leftover stub trim point, body counter, and directed tangent
 * to the ACTUAL transformed canonical stroke segments (`segIdx`, `segT`, №18).
 * Never mutates `g.penPaths`, dimensions, or identifiers.
 */
export function placeCanonicalTrajectoryGlyph(
  g: GlyphSample,
  x: number,
  y: number,
  sx: number,
  sy: number,
  angle: number,
  alpha: number,
  above: number,
  below: number,
  wordPosition?: 'start' | 'mid' | 'end' | 'single'
): CanonicalPlacedGlyph {
  const m = buildCanonicalGlyphModel(g);
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const top = Math.min(1, (above / sy - 40) / Math.max(1, m.base - 40));
  const bottom = Math.min(1, below / sy / Math.max(1, g.height - m.base));

  const srcPaths = m.paths;
  const numPaths = srcPaths.length;
  const paths: CanonicalTrajectoryPoint[][] = new Array(numPaths);
  const placedArcs: number[] = new Array(numPaths);

  const mainUncompressed =
    (top >= 0.999 || !m.normMainHasAscender) && (bottom >= 0.999 || !m.normMainHasDescender);
  const invNorm = m.scaleTo40 > 1e-6 ? 1 / m.scaleTo40 : 1;
  const rx = sx * invNorm;
  const ry = sy * invNorm;
  const isUniformScale = Math.abs(rx - ry) <= 1e-6;

  let mainCumArc: Float64Array = new Float64Array(0);
  let mainTotalArc = 0;

  for (let sIdx = 0; sIdx < numPaths; sIdx++) {
    const src = srcPaths[sIdx];
    const len = src.length;
    const dst: CanonicalTrajectoryPoint[] = new Array(len);
    const isMain = sIdx === 0;
    const needCum = isMain && !(mainUncompressed && isUniformScale);
    const cum = needCum ? new Float64Array(len) : null;
    let accArc = 0;
    let prevX = 0;
    let prevY = 0;

    for (let i = 0; i < len; i++) {
      const p = src[i];
      const u = p.x * sx;
      const py = p.y;
      const v = sy * (py > 0 ? py * bottom : py < -40 ? -40 + (py + 40) * top : py);
      const px = x + cs * u - sn * v;
      const qy = y + sn * u + cs * v;
      dst[i] = {
        x: px,
        y: qy,
        r: p.r * sy,
        a: p.a * alpha,
      };
      if (i > 0) {
        if (cum) {
          const ddx = px - prevX;
          const ddy = qy - prevY;
          accArc += Math.sqrt(ddx * ddx + ddy * ddy);
          cum[i] = accArc;
        } else if (!isMain) {
          const ddx = px - prevX;
          const ddy = qy - prevY;
          accArc += Math.sqrt(ddx * ddx + ddy * ddy);
        }
      }
      prevX = px;
      prevY = qy;
    }

    paths[sIdx] = dst;
    if (isMain) {
      if (cum) {
        mainCumArc = cum;
        mainTotalArc = len > 0 ? cum[len - 1] : 0;
      } else if (len > 0) {
        if (Math.abs(rx - 1) <= 1e-6) {
          mainCumArc = m.normMainCumArc;
          mainTotalArc = m.normMainTotalArc;
        } else {
          const scaled = new Float64Array(len);
          for (let i = 0; i < len; i++) scaled[i] = m.normMainCumArc[i] * rx;
          mainCumArc = scaled;
          mainTotalArc = m.normMainTotalArc * rx;
        }
      }
      placedArcs[0] = mainTotalArc;
    } else {
      placedArcs[sIdx] = accArc;
    }
  }

  const main = paths[0] ?? [];
  const edges: [CanonicalEdgeAnchor[], CanonicalEdgeAnchor[]] = [[], []];
  if (m.letters && main.length > 0) {
    // Fast exact (segIdx, segT) re-evaluation when Y-band mapping is unchanged (uncompressed, small tilt,
    // ry ~ 1, and moderate sx). Computes exact transformed arcPos, (x, y, r, a), stub length, and
    // directed tangent directly from the transformed `main` segment (ZERO global arc-ratio approximation, №18).
    // Falls back to full `extractCanonicalEdgeAnchors` whenever Y-compression, non-unit ry, or larger angle applies.
    const canReuseExactParamAnchors =
      mainUncompressed &&
      Math.abs(angle) <= 0.02 &&
      Math.abs(ry - 1) <= 1e-4 &&
      Math.abs(rx - 1) <= 0.25 &&
      m.normMainTotalArc > 1e-6;
    if (canReuseExactParamAnchors) {
      for (let side = 0 as 0 | 1; side <= 1; side = (side + 1) as 0 | 1) {
        const srcE = m.normEdges[side];
        const stubBind = side === 0 ? m.leftStub : m.rightStub;
        const outE: CanonicalEdgeAnchor[] = new Array(srcE.length);
        for (let k = 0; k < srcE.length; k++) {
          const ea = srcE[k];
          const bound = evaluateSegmentParamOnPlaced(main, mainCumArc, ea.segIdx, ea.segT);
          // Under uniform scale + rotation (Euclidean similarity), directed tangent rotates by exact `angle`;
          // under non-uniform scale (rx !== ry), recompute exact directed tangent on transformed `main`!
          const tanRad = isUniformScale
            ? ea.tanRad + angle
            : measureDirectedAnchorTangentRad(main, mainCumArc, bound.arcPos, side);
          const stubLenU = ea.trimsLeftoverStub
            ? stubBind.atEnd
              ? Math.max(0, mainTotalArc - bound.arcPos)
              : bound.arcPos
            : 0;
          outE[k] = {
            i: bound.nearestIdx,
            segIdx: ea.segIdx,
            segT: ea.segT,
            arcPos: bound.arcPos,
            x: bound.pt.x,
            y: bound.pt.y,
            r: bound.pt.r,
            a: bound.pt.a,
            tanRad,
            score: ea.score,
            trimsLeftoverStub: ea.trimsLeftoverStub,
            stubLenU,
            anchorKey: ea.anchorKey,
          };
        }
        edges[side] = outE;
      }
    } else {
      edges[0] = extractCanonicalEdgeAnchors(main, mainCumArc, 0, m.leftStub);
      edges[1] = extractCanonicalEdgeAnchors(main, mainCumArc, 1, m.rightStub);
    }
  }

  // Transform precomputed x-height body counters using the EXACT same point transform
  // (including ascender/descender vertical compression top/bottom and exact shoelace area, №18)
  const srcCounters = m.normBodyCounters;
  const bodyCounters: EnclosedBodyCounter[] = new Array(srcCounters.length);
  for (let ci = 0; ci < srcCounters.length; ci++) {
    const c = srcCounters[ci];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const polySrc = c.polygon;
    const polygon: Array<{ x: number; y: number }> = new Array(polySrc.length);
    for (let pi = 0; pi < polySrc.length; pi++) {
      const pt = polySrc[pi];
      const u = pt.x * rx;
      const pyRaw = pt.y * invNorm;
      const v = sy * (pyRaw > 0 ? pyRaw * bottom : pyRaw < -40 ? -40 + (pyRaw + 40) * top : pyRaw);
      const px = x + cs * u - sn * v;
      const py = y + sn * u + cs * v;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      polygon[pi] = { x: px, y: py };
    }
    let area2 = 0;
    for (let pi = 0; pi < polygon.length; pi++) {
      const aPt = polygon[pi];
      const bPt = polygon[(pi + 1) % polygon.length];
      area2 += aPt.x * bPt.y - bPt.x * aPt.y;
    }
    bodyCounters[ci] = {
      minX,
      maxX,
      minY,
      maxY,
      polygon,
      areaU2: Math.abs(area2) * 0.5,
    };
  }

  return {
    paths,
    main,
    mainCumArc,
    mainTotalArc,
    pathArcLengths: placedArcs,
    edges,
    bodyCounters,
    letters: m.letters,
    base: m.base,
    txt: m.txt,
    wordPosition,
  };
}

/**
 * Physical arc-length slope estimation at `arcPos` along `main` (in refXHeight=40 units).
 * Completely invariant to point density, duplicates, and uneven sampling.
 */
function measureCanonicalSlope(
  main: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  arcPos: number,
  exit: boolean
): number {
  const total = cumArc.length > 0 ? cumArc[cumArc.length - 1] : 0;
  if (main.length < 2 || total <= 1e-6) return 0;

  const { pt: p } = samplePolylineAtArc(main, cumArc, arcPos);
  const dir = exit ? -1 : 1;
  const primaryArc = clip(arcPos + dir * SLOPE_ARC_DIST_U, 0, total);
  let { pt: q } = samplePolylineAtArc(main, cumArc, primaryArc);

  if (Math.hypot(q.x - p.x, q.y - p.y) < 2.0) {
    const fallbackArc = clip(arcPos - dir * SLOPE_ARC_DIST_U, 0, total);
    q = samplePolylineAtArc(main, cumArc, fallbackArc).pt;
  }

  return clip((q.y - p.y) / (q.x - p.x || 0.001), -2.4, 2.4);
}

/**
 * Deterministic physical velocity & pressure/opacity profile along a new connector curve (№14):
 * - Resamples curve to uniform physical arc length (`<= 0.85u`) -> independent of raw sample count, zero white gaps.
 * - Models smooth relative speed `v(s)` from arc-length acceleration/deceleration + curvature slowdown on turns.
 * - Matches exact `(r, a)` at BOTH endpoints (`u = 0` and `u = 1`) with smooth C1 Hermite blending
 *   and gentle velocity-driven mid-link thinning (zero random jitter, zero blobs, safe fallback on missing data).
 */
export function simulateLinkVelocityAndPressure(
  rawCurve: readonly { x: number; y: number }[],
  startSample: { r?: number; a?: number },
  endSample: { r?: number; a?: number }
): CanonicalTrajectoryPoint[] {
  if (rawCurve.length === 0) return [];
  const r0 =
    typeof startSample.r === 'number' && Number.isFinite(startSample.r) && startSample.r > 0
      ? startSample.r
      : 1.5;
  const r1 =
    typeof endSample.r === 'number' && Number.isFinite(endSample.r) && endSample.r > 0
      ? endSample.r
      : r0;
  const a0 =
    typeof startSample.a === 'number' && Number.isFinite(startSample.a) && startSample.a >= 0
      ? startSample.a
      : 235;
  const a1 =
    typeof endSample.a === 'number' && Number.isFinite(endSample.a) && endSample.a >= 0
      ? endSample.a
      : a0;

  if (rawCurve.length === 1) {
    return [{ x: rawCurve[0].x, y: rawCurve[0].y, r: r0, a: a0, link: true, v: 0.6 }];
  }

  // Step 1: physical arc-length uniform resampling (<= LINK_SAMPLE_STEP_U)
  const rawCum = buildCumulativeArc(rawCurve);
  const totalLen = rawCum[rawCurve.length - 1];
  if (totalLen <= 1e-6) {
    return [
      { x: rawCurve[0].x, y: rawCurve[0].y, r: r0, a: a0, link: true, v: 0.6 },
      {
        x: rawCurve[rawCurve.length - 1].x,
        y: rawCurve[rawCurve.length - 1].y,
        r: r1,
        a: a1,
        link: true,
        v: 0.6,
      },
    ];
  }

  const segCount = Math.max(4, Math.ceil(totalLen / LINK_SAMPLE_STEP_U));
  const stepArc = totalLen / segCount;
  const pts: Array<{ x: number; y: number }> = new Array(segCount + 1);
  pts[0] = rawCurve[0];
  pts[segCount] = rawCurve[rawCurve.length - 1];

  let segIdx = 0;
  for (let k = 1; k < segCount; k++) {
    const s = k * stepArc;
    while (segIdx + 1 < rawCurve.length - 1 && rawCum[segIdx + 1] < s) {
      segIdx++;
    }
    const span = rawCum[segIdx + 1] - rawCum[segIdx];
    const t = span > 1e-9 ? clip((s - rawCum[segIdx]) / span, 0, 1) : 0;
    pts[k] = {
      x: rawCurve[segIdx].x + (rawCurve[segIdx + 1].x - rawCurve[segIdx].x) * t,
      y: rawCurve[segIdx].y + (rawCurve[segIdx + 1].y - rawCurve[segIdx].y) * t,
    };
  }

  // Step 2: compute local curvature |dtheta / ds| and smooth relative velocity profile v(s)
  const m = pts.length;
  const rawSpeed = new Float64Array(m);
  const rampArc = Math.min(6.0, totalLen * 0.28);

  for (let i = 0; i < m; i++) {
    const s = i * stepArc;
    const dEnd = Math.min(s, totalLen - s);
    // Smooth cosine ease-in/ease-out ramp from 0.62 at junctions to 1.0 in mid-stroke
    const rampT = rampArc > 1e-6 ? clip(dEnd / rampArc, 0, 1) : 1;
    const accelEnvelope = 0.62 + 0.38 * (0.5 - 0.5 * Math.cos(Math.PI * rampT));

    let kappa = 0;
    if (i > 0 && i < m - 1) {
      const thPrev = Math.atan2(pts[i].y - pts[i - 1].y, pts[i].x - pts[i - 1].x);
      const thNext = Math.atan2(pts[i + 1].y - pts[i].y, pts[i + 1].x - pts[i].x);
      const dTheta = wrapAngleDiffRad(thPrev, thNext);
      kappa = dTheta / Math.max(0.25, stepArc);
    }
    const turnSlowdown = 1 / (1 + 2.4 * kappa);
    rawSpeed[i] = clip(accelEnvelope * turnSlowdown, 0.28, 1.0);
  }

  // 2-pass symmetric 3-tap smoothing so relative speed transitions are C1-smooth
  let speed = new Float64Array(rawSpeed);
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float64Array(m);
    next[0] = speed[0];
    next[m - 1] = speed[m - 1];
    for (let i = 1; i < m - 1; i++) {
      next[i] = 0.25 * speed[i - 1] + 0.5 * speed[i] + 0.25 * speed[i + 1];
    }
    speed = next;
  }

  // Step 3: synthesize smooth (r, a) matching exact endpoint values at u=0 and u=1
  const out: CanonicalTrajectoryPoint[] = new Array(m);
  for (let i = 0; i < m; i++) {
    const u = i / (m - 1);
    const hermite = u * u * (3 - 2 * u);
    const baseR = r0 + (r1 - r0) * hermite;
    const baseA = a0 + (a1 - a0) * hermite;
    // Envelope is strictly 0 at both endpoints so start & end samples match adjacent glyphs exactly
    const archEnv = Math.sin(Math.PI * u);
    const speedExcess = clip((speed[i] - 0.45) / 0.55, 0, 1);
    const r = i === 0 ? r0 : i === m - 1 ? r1 : baseR * (1 - 0.14 * archEnv * speedExcess);
    const a = i === 0 ? a0 : i === m - 1 ? a1 : baseA * (1 - 0.05 * archEnv * speedExcess);
    out[i] = {
      x: pts[i].x,
      y: pts[i].y,
      r,
      a,
      link: true,
      v: Number(speed[i].toFixed(4)),
    };
  }
  return out;
}

/**
 * Continuous segment-rasterized horizontal barrier profile (invariant to sparse vs dense points).
 * Lazily cached per placed glyph so repeated pair evaluations incur zero redundant rasterization.
 */
function buildCanonicalBoundary(placed: CanonicalPlacedGlyph, side: 1 | -1): Float32Array {
  const cached = side === 1 ? placed._boundaryPos : placed._boundaryNeg;
  if (cached) return cached;

  const arr = new Float32Array(125).fill(-Infinity);
  const stamp = (x: number, y: number) => {
    if (y >= -60 && y <= 60) {
      const k = Math.round(y) + 62;
      const sx = side * x;
      const jLo = k - 2 < 0 ? 0 : k - 2;
      const jHi = k + 2 > 124 ? 124 : k + 2;
      for (let j = jLo; j <= jHi; j++) {
        if (sx > arr[j]) arr[j] = sx;
      }
    }
  };

  for (let sIdx = 0; sIdx < placed.paths.length; sIdx++) {
    const stroke = placed.paths[sIdx];
    const len = stroke.length;
    if (len === 0) continue;
    stamp(stroke[0].x, stroke[0].y);
    for (let i = 1; i < len; i++) {
      const a = stroke[i - 1];
      const b = stroke[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const manh = (dx < 0 ? -dx : dx) + (dy < 0 ? -dy : dy);
      if (manh <= BOUNDARY_STEP_U) {
        stamp(b.x, b.y);
      } else {
        const segLen = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(segLen / BOUNDARY_STEP_U));
        const inv = 1 / steps;
        for (let s = 1; s <= steps; s++) {
          const t = s * inv;
          stamp(a.x + dx * t, a.y + dy * t);
        }
      }
    }
  }
  if (side === 1) placed._boundaryPos = arr;
  else placed._boundaryNeg = arr;
  return arr;
}

// Reusable zero-allocation scratch buffers for candidate Bezier curve evaluation & collision checks
let scratchCurveX = new Float64Array(128);
let scratchCurveY = new Float64Array(128);
let scratchCurveArc = new Float64Array(128);

function ensureScratchCapacity(size: number): void {
  if (size <= scratchCurveX.length) return;
  let cap = scratchCurveX.length;
  while (cap < size) cap *= 2;
  scratchCurveX = new Float64Array(cap);
  scratchCurveY = new Float64Array(cap);
  scratchCurveArc = new Float64Array(cap);
}

/**
 * Shared thickness-aware stroke-collision detector used identically by BOTH candidate evaluation
 * (`trajectoryRoute.ts`) and post-word quality inspection (`wordQualityCheck.ts`) (№16).
 *
 * Rules:
 * - On the glyph's `main` stroke (`sIdx === 0`), excludes ONLY the physical arc-length interval
 *   `[anchorArc - anchorExcludeArcU, anchorArc + anchorExcludeArcU]` around the link's own
 *   attachment by splitting any segment that crosses the interval boundary. Far portions of the
 *   same long segment remain checked!
 * - ALL non-main auxiliary contours (`sIdx > 0`: dots, crossbars, breves, secondary strokes) are
 *   always checked completely with ZERO exclusion.
 * - Uses exact interpolated local stroke radius `lerp(a.r, b.r, t)` at the closest point `t in [0,1]`.
 * - Checks interior curve samples strictly at physical arc distance `>= endMargin` from both curve
 *   ends (`endMargin = min(curveEndMarginU, curveTotalArc * 0.25)`), invariant to point density.
 */
function subSegmentCollidesCurve(
  ax: number,
  ay: number,
  ar: number,
  bx: number,
  by: number,
  br: number,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  rs: ArrayLike<number> | number,
  isConstR: boolean,
  constR: number,
  iStart: number,
  iEnd: number,
  cMinX: number,
  cMaxX: number,
  cMinY: number,
  cMaxY: number,
  maxCurveR: number,
  clearanceAllowanceU: number
): boolean {
  const segMaxR = ar > br ? ar : br;
  const broadPad = maxCurveR + segMaxR + 0.2;
  const minX = ax < bx ? ax : bx;
  const maxX = ax > bx ? ax : bx;
  if (maxX + broadPad < cMinX || minX - broadPad > cMaxX) return false;
  const minY = ay < by ? ay : by;
  const maxY = ay > by ? ay : by;
  if (maxY + broadPad < cMinY || minY - broadPad > cMaxY) return false;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const invLenSq = lenSq > 1e-12 ? 1 / lenSq : 0;
  const dr = br - ar;

  for (let idx = iStart; idx <= iEnd; idx++) {
    const px = xs[idx];
    const pr = isConstR ? constR : (rs as ArrayLike<number>)[idx];
    const pad = pr + segMaxR + 0.2;
    if (px + pad < minX || px - pad > maxX) continue;
    const py = ys[idx];
    if (py + pad < minY || py - pad > maxY) continue;
    let t = invLenSq > 0 ? ((px - ax) * dx + (py - ay) * dy) * invLenSq : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const rx = px - (ax + dx * t);
    const ry = py - (ay + dy * t);
    const thresh = pr + ar + dr * t - clearanceAllowanceU;
    if (thresh > 0 && rx * rx + ry * ry < thresh * thresh) {
      return true;
    }
  }
  return false;
}

function glyphSegmentsCollideCurve(
  g: CanonicalPlacedGlyph,
  anchorArc: number,
  anchorExcludeArcU: number,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  rs: ArrayLike<number> | number,
  isConstR: boolean,
  constR: number,
  iStart: number,
  iEnd: number,
  cMinX: number,
  cMaxX: number,
  cMinY: number,
  cMaxY: number,
  maxCurveR: number,
  clearanceAllowanceU: number
): boolean {
  const paths = g.paths;
  const cumArc = g.mainCumArc;
  const exclLo = anchorArc - anchorExcludeArcU;
  const exclHi = anchorArc + anchorExcludeArcU;

  for (let sIdx = 0; sIdx < paths.length; sIdx++) {
    const stroke = paths[sIdx];
    const len = stroke.length;
    if (len < 2) continue;
    const isMain = sIdx === 0;

    for (let k = 0; k < len - 1; k++) {
      const s0 = stroke[k];
      const s1 = stroke[k + 1];

      // Fast broad-phase AABB cull BEFORE arc-interval splitting (skips ~95% of segments in 4 ops)
      const segMaxR = s0.r > s1.r ? s0.r : s1.r;
      const broadPad = maxCurveR + segMaxR + 0.2;
      const minX = s0.x < s1.x ? s0.x : s1.x;
      const maxX = s0.x > s1.x ? s0.x : s1.x;
      if (maxX + broadPad < cMinX || minX - broadPad > cMaxX) continue;
      const minY = s0.y < s1.y ? s0.y : s1.y;
      const maxY = s0.y > s1.y ? s0.y : s1.y;
      if (maxY + broadPad < cMinY || minY - broadPad > cMaxY) continue;

      if (!isMain) {
        if (
          subSegmentCollidesCurve(
            s0.x, s0.y, s0.r, s1.x, s1.y, s1.r,
            xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
          )
        ) return true;
        continue;
      }

      const sArc0 = cumArc[k];
      const sArc1 = cumArc[k + 1];
      const segArcLen = sArc1 - sArc0;

      if (segArcLen <= 1e-9) {
        if (sArc0 >= exclLo && sArc0 <= exclHi) continue;
        if (
          subSegmentCollidesCurve(
            s0.x, s0.y, s0.r, s1.x, s1.y, s1.r,
            xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
          )
        ) return true;
        continue;
      }

      if (sArc0 >= exclLo - 1e-9 && sArc1 <= exclHi + 1e-9) continue;

      if (sArc1 <= exclLo + 1e-9 || sArc0 >= exclHi - 1e-9) {
        if (
          subSegmentCollidesCurve(
            s0.x, s0.y, s0.r, s1.x, s1.y, s1.r,
            xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
          )
        ) return true;
        continue;
      }

      if (sArc0 < exclLo - 1e-9) {
        const tHi = clip((exclLo - sArc0) / segArcLen, 0, 1);
        if (tHi > 1e-9) {
          const bx = s0.x + (s1.x - s0.x) * tHi;
          const by = s0.y + (s1.y - s0.y) * tHi;
          const br = s0.r + (s1.r - s0.r) * tHi;
          if (
            subSegmentCollidesCurve(
              s0.x, s0.y, s0.r, bx, by, br,
              xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
            )
          ) return true;
        }
      }
      if (sArc1 > exclHi + 1e-9) {
        const tLo = clip((exclHi - sArc0) / segArcLen, 0, 1);
        if (1 - tLo > 1e-9) {
          const ax = s0.x + (s1.x - s0.x) * tLo;
          const ay = s0.y + (s1.y - s0.y) * tLo;
          const ar = s0.r + (s1.r - s0.r) * tLo;
          if (
            subSegmentCollidesCurve(
              ax, ay, ar, s1.x, s1.y, s1.r,
              xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
            )
          ) return true;
        }
      }
    }
  }
  return false;
}

export function checkCurveStrokeCollision(params: {
  xs: ArrayLike<number>;
  ys: ArrayLike<number>;
  rs: ArrayLike<number> | number;
  m: number;
  l: CanonicalPlacedGlyph;
  r: CanonicalPlacedGlyph;
  leftAnchorArc: number;
  rightAnchorArc: number;
  curveEndMarginU?: number;
  anchorExcludeArcU?: number;
  clearanceAllowanceU?: number;
}): boolean {
  const {
    xs,
    ys,
    rs,
    m,
    l,
    r,
    leftAnchorArc,
    rightAnchorArc,
    curveEndMarginU = 1.5,
    anchorExcludeArcU = 6.0,
    clearanceAllowanceU = 0.55,
  } = params;
  if (m < 3) return false;

  ensureScratchCapacity(m);
  const cArc = scratchCurveArc;
  cArc[0] = 0;
  for (let i = 1; i < m; i++) {
    const ddx = xs[i] - xs[i - 1];
    const ddy = ys[i] - ys[i - 1];
    cArc[i] = cArc[i - 1] + Math.sqrt(ddx * ddx + ddy * ddy);
  }
  const totalCurveArc = cArc[m - 1];
  if (totalCurveArc <= 1e-6) return false;

  const endMargin = Math.min(curveEndMarginU, totalCurveArc * 0.25);
  let iStart = 1;
  while (iStart < m - 1 && cArc[iStart] < endMargin - 1e-9) iStart++;
  let iEnd = m - 2;
  while (iEnd > iStart && totalCurveArc - cArc[iEnd] < endMargin - 1e-9) iEnd--;
  if (iStart > iEnd) return false;

  const isConstR = typeof rs === 'number';
  const constR = isConstR ? rs : 0;

  let cMinX = Infinity;
  let cMaxX = -Infinity;
  let cMinY = Infinity;
  let cMaxY = -Infinity;
  let maxCurveR = 0;
  for (let idx = iStart; idx <= iEnd; idx++) {
    const px = xs[idx];
    const py = ys[idx];
    const pr = isConstR ? constR : rs[idx];
    if (px < cMinX) cMinX = px;
    if (px > cMaxX) cMaxX = px;
    if (py < cMinY) cMinY = py;
    if (py > cMaxY) cMaxY = py;
    if (pr > maxCurveR) maxCurveR = pr;
  }

  return (
    glyphSegmentsCollideCurve(
      l, leftAnchorArc, anchorExcludeArcU,
      xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
    ) ||
    glyphSegmentsCollideCurve(
      r, rightAnchorArc, anchorExcludeArcU,
      xs, ys, rs, isConstR, constR, iStart, iEnd, cMinX, cMaxX, cMinY, cMaxY, maxCurveR, clearanceAllowanceU
    )
  );
}

/**
 * Checks whether an interior link curve sample invades an enclosed body counter/oval
 * or drops down into an open descender zone (№13) using zero-allocation coordinate buffers.
 */
function curveArraysViolateCounterOrDescenderSafety(
  xs: Float64Array,
  ys: Float64Array,
  m: number,
  l: CanonicalPlacedGlyph,
  r: CanonicalPlacedGlyph
): boolean {
  if (m < 3) return false;
  const iStart = Math.max(1, Math.floor(m * 0.14));
  const iEnd = Math.min(m - 2, Math.ceil(m * 0.86));
  const lCounters = l.bodyCounters;
  const rCounters = r.bodyCounters;
  const hasCounters = lCounters.length > 0 || rCounters.length > 0;

  for (let idx = iStart; idx <= iEnd; idx++) {
    const py = ys[idx];
    if (py > 6.5) return true;
    if (!hasCounters) continue;
    const px = xs[idx];

    for (let ci = 0; ci < lCounters.length; ci++) {
      const c = lCounters[ci];
      if (
        px > c.minX + 1.0 &&
        px < c.maxX - 1.0 &&
        py > c.minY + 1.0 &&
        py < c.maxY - 1.0 &&
        isPointInsidePolygon(px, py, c.polygon)
      ) {
        return true;
      }
    }
    for (let ci = 0; ci < rCounters.length; ci++) {
      const c = rCounters[ci];
      if (
        px > c.minX + 1.0 &&
        px < c.maxX - 1.0 &&
        py > c.minY + 1.0 &&
        py < c.maxY - 1.0 &&
        isPointInsidePolygon(px, py, c.polygon)
      ) {
        return true;
      }
    }
  }
  return false;
}

function curveArraysViolateStrokeOrCounterSafety(
  xs: Float64Array,
  ys: Float64Array,
  m: number,
  rAvg: number,
  l: CanonicalPlacedGlyph,
  r: CanonicalPlacedGlyph,
  ea: CanonicalEdgeAnchor,
  eb: CanonicalEdgeAnchor
): boolean {
  if (curveArraysViolateCounterOrDescenderSafety(xs, ys, m, l, r)) return true;
  return checkCurveStrokeCollision({
    xs,
    ys,
    rs: rAvg,
    m,
    l,
    r,
    leftAnchorArc: ea.arcPos,
    rightAnchorArc: eb.arcPos,
  });
}

interface CandidateEvalResult {
  link: CanonicalPlannedLink;
  isAdaptive: boolean;
}

function evaluateCubicBezierCandidate(params: {
  p0: CanonicalTrajectoryPoint;
  p1: { x: number; y: number };
  p2: { x: number; y: number };
  p3: CanonicalTrajectoryPoint;
  ea: CanonicalEdgeAnchor;
  eb: CanonicalEdgeAnchor;
  l: CanonicalPlacedGlyph;
  r: CanonicalPlacedGlyph;
  L: Float32Array;
  R: Float32Array;
  exitSlopeRad: number;
  entrySlopeRad: number;
  baseExtraCost: number;
  maxCost: number;
  kind: string;
  candidateKey: string;
  isAdaptive: boolean;
}): CandidateEvalResult | null {
  const {
    p0,
    p1,
    p2,
    p3,
    ea,
    eb,
    l,
    r,
    L,
    R,
    exitSlopeRad,
    entrySlopeRad,
    baseExtraCost,
    maxCost,
    kind,
    candidateKey,
    isAdaptive,
  } = params;

  if (
    !Number.isFinite(p0.x) ||
    !Number.isFinite(p0.y) ||
    !Number.isFinite(p3.x) ||
    !Number.isFinite(p3.y)
  ) {
    return null;
  }
  const dx = p3.x - p0.x;
  const dy = p3.y - p0.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist > 2000) return null;
  const n = Math.max(6, Math.ceil(dist * 1.2));
  ensureScratchCapacity(n + 1);
  const xs = scratchCurveX;
  const ys = scratchCurveY;
  xs[0] = p0.x;
  ys[0] = p0.y;

  const earlyCostCutoff = isAdaptive ? maxCost + 0.8 : maxCost;
  let cost = (ea.score + eb.score) * 0.7 + Math.abs(dy) * 0.22 + dx * 0.26 + baseExtraCost;
  if (cost >= earlyCostCutoff) return null;

  let prev = exitSlopeRad;
  let prevDeltaAngle = 0;
  let sharpInflections = 0;
  const invN = 1 / n;

  for (let j = 1; j <= n; j++) {
    const u = j * invN;
    const v = 1 - u;
    const vv = v * v;
    const uu = u * u;
    const b0 = vv * v;
    const b1 = 3 * vv * u;
    const b2 = 3 * v * uu;
    const b3 = uu * u;
    const x = b0 * p0.x + b1 * p1.x + b2 * p2.x + b3 * p3.x;
    const y = b0 * p0.y + b1 * p1.y + b2 * p2.y + b3 * p3.y;

    // Backtracking guard (№13): forbid curling behind start or overshooting past target
    if (x < p0.x - 1.25 || x > p3.x + 1.25) return null;

    const row = Math.round(y) + 62;
    if (
      row >= 0 &&
      row < 125 &&
      ((L[row] > x + 1.8 && x - p0.x > 2) || (R[row] > -x + 1.8 && p3.x - x > 2))
    ) {
      return null;
    }

    const angle = Math.atan2(y - ys[j - 1], x - xs[j - 1]);
    const dAng = angle - prev;
    if (j >= 2 && Math.abs(dAng) > 0.22 && Math.abs(prevDeltaAngle) > 0.22 && dAng * prevDeltaAngle < 0) {
      sharpInflections++;
      if (sharpInflections > 1) return null;
    }
    cost += 2.6 * dAng * dAng;
    if (cost >= earlyCostCutoff) return null;
    prevDeltaAngle = dAng;
    prev = angle;
    xs[j] = x;
    ys[j] = y;
  }
  cost += 2.6 * (prev - entrySlopeRad) ** 2;
  if (cost >= earlyCostCutoff) return null;

  // Directed turn angles at both ends in the direction of motion
  const linkStartAng = Math.atan2(ys[1] - ys[0], xs[1] - xs[0]);
  const linkEndAng = Math.atan2(ys[n] - ys[n - 1], xs[n] - xs[n - 1]);
  const exitTurnDeg = (wrapAngleDiffRad(ea.tanRad, linkStartAng) * 180) / Math.PI;
  const entryTurnDeg = (wrapAngleDiffRad(linkEndAng, eb.tanRad) * 180) / Math.PI;

  // Mild tangent alignment reward/penalty only when adaptive curve is genuinely aligned
  if (isAdaptive) {
    if (exitTurnDeg > 55 || entryTurnDeg > 55) return null;
    const alignBonus = Math.max(0, (30 - (exitTurnDeg + entryTurnDeg) * 0.5) * 0.025);
    cost = Math.max(0.2, cost - alignBonus);
  }
  if (cost >= maxCost) return null;

  const rAvg = (p0.r + p3.r) * 0.5;
  const m = n + 1;
  // Shared thickness-aware stroke & counter safety check on BOTH baseline and adaptive curves (№16)
  if (curveArraysViolateStrokeOrCounterSafety(xs, ys, m, rAvg, l, r, ea, eb)) {
    return null;
  }

  // Only allocate preview points for a genuine winning candidate!
  const previewPts: CanonicalTrajectoryPoint[] = new Array(m);
  const dA = p3.a - p0.a;
  for (let idx = 0; idx < m; idx++) {
    previewPts[idx] = {
      x: xs[idx],
      y: ys[idx],
      r: idx === 0 ? p0.r : idx === n ? p3.r : rAvg,
      a: p0.a + dA * (idx * invN),
      link: true,
    };
  }

  return {
    isAdaptive,
    link: {
      eligible: true,
      cost,
      pts: previewPts,
      first: ea.i,
      last: eb.i,
      firstArc: ea.arcPos,
      lastArc: eb.arcPos,
      firstY: ea.y,
      lastY: eb.y,
      exitTurnDeg: Number(exitTurnDeg.toFixed(2)),
      entryTurnDeg: Number(entryTurnDeg.toFixed(2)),
      trimsLeftStub: ea.trimsLeftoverStub,
      trimsRightStub: eb.trimsLeftoverStub,
      candidateKey,
      kind,
    },
  };
}

function buildLinkOptions(
  l: CanonicalPlacedGlyph,
  r: CanonicalPlacedGlyph,
  strength: number,
  excludedKeys?: ReadonlySet<string>,
  forceLift = false
): { choices: CanonicalPlannedLink[]; evaluatedCount: number } {
  const liftChoice: CanonicalPlannedLink = {
    cost: 18 * strength,
    pts: [],
    first: 0,
    last: 0,
    firstArc: 0,
    lastArc: 0,
    firstY: 0,
    lastY: 0,
    exitTurnDeg: 0,
    entryTurnDeg: 0,
    candidateKey: 'lift',
    kind: 'отрыв',
  };
  const choices: CanonicalPlannedLink[] = [liftChoice];
  if (!strength || !l.letters || l.letters !== r.letters || !/^\p{Ll}/u.test(r.txt)) {
    return { choices, evaluatedCount: 0 };
  }
  liftChoice.eligible = true;
  if (forceLift) return { choices, evaluatedCount: 0 };

  const L = buildCanonicalBoundary(l, 1);
  const R = buildCanonicalBoundary(r, -1);

  let evaluatedCount = 0;

  for (const ea of l.edges[1]) {
    if (evaluatedCount >= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR) break;
    for (const eb of r.edges[0]) {
      if (evaluatedCount >= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR) break;
      const a: CanonicalTrajectoryPoint = { x: ea.x, y: ea.y, r: ea.r, a: ea.a };
      const b: CanonicalTrajectoryPoint = { x: eb.x, y: eb.y, r: eb.r, a: eb.a };
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if (dx < 0.3 || dx > 37 || Math.abs(dy) > 39) continue;

      const s = measureCanonicalSlope(l.main, l.mainCumArc, ea.arcPos, true);
      const t = measureCanonicalSlope(r.main, r.mainCumArc, eb.arcPos, false);
      const exitSlopeRad = Math.atan(s);
      const entrySlopeRad = Math.atan(t);

      let bestBaseline: CanonicalPlannedLink | undefined;
      let bestAdaptive: CanonicalPlannedLink | undefined;

      // Family A: baseline canonical Bezier shapes (exact compatibility with good existing joins)
      for (const [fIdx, [k, bend]] of (
        [
          [0.34, 0],
          [0.22, 3.6],
          [0.25, -3],
          [0.12, 0],
        ] as const
      ).entries()) {
        if (evaluatedCount >= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR) break;
        const candKey = `${ea.anchorKey}|${eb.anchorKey}|base${fIdx}`;
        if (excludedKeys?.has(candKey)) continue;
        evaluatedCount++;
        const h = Math.min(10, k * dx);
        const y1 = clip(a.y + h * s + bend, -44, 6);
        const y2 = clip(b.y - h * t + bend, -44, 6);
        const ev = evaluateCubicBezierCandidate({
          p0: a,
          p1: { x: a.x + h, y: y1 },
          p2: { x: b.x - h, y: y2 },
          p3: b,
          ea,
          eb,
          l,
          r,
          L,
          R,
          exitSlopeRad,
          entrySlopeRad,
          baseExtraCost: Math.abs(bend) * 0.38,
          maxCost: bestBaseline ? bestBaseline.cost : 18,
          kind: bend > 0 ? 'дуга вниз' : bend < 0 ? 'дуга вверх' : k < 0.2 ? 'короткая' : 'плавная',
          candidateKey: candKey,
          isAdaptive: false,
        });
        if (ev) {
          bestBaseline = ev.link;
        }
      }

      // Family B: adaptive tangent-aligned Bezier curves scaled by gap, height delta & clearance (№13).
      // Skip when baseline is already smooth & tangent-aligned (keeps good baseline joins fast & intact).
      const baselineAlreadySmooth =
        bestBaseline &&
        bestBaseline.cost <= 9.5 &&
        bestBaseline.exitTurnDeg <= 14 &&
        bestBaseline.entryTurnDeg <= 14;
      const chordDist = Math.hypot(dx, dy);
      const uExitX = Math.cos(ea.tanRad);
      const uExitY = Math.sin(ea.tanRad);
      const uEntryX = Math.cos(eb.tanRad);
      const uEntryY = Math.sin(eb.tanRad);
      // Only build tangent-aligned handles when both directed tangents flow forward (>= ~15 deg forward)
      if (!baselineAlreadySmooth && uExitX >= 0.25 && uEntryX >= 0.25 && chordDist >= 2.0) {
        const maxHandle = Math.min(11.5, dx * 0.65);
        for (const [aIdx, scale] of ([0.26, 0.36] as const).entries()) {
          if (evaluatedCount >= MAX_CHEAP_LINK_CANDIDATES_PER_PAIR) break;
          const candKey = `${ea.anchorKey}|${eb.anchorKey}|adap${aIdx}`;
          if (excludedKeys?.has(candKey)) continue;
          evaluatedCount++;
          const hLen = clip(chordDist * scale, 1.2, maxHandle);
          const p1x = clip(a.x + uExitX * hLen, a.x + 0.4, b.x - 0.3);
          const p1y = clip(a.y + uExitY * hLen, -44, 6);
          const p2x = clip(b.x - uEntryX * hLen, a.x + 0.3, b.x - 0.4);
          const p2y = clip(b.y - uEntryY * hLen, -44, 6);
          const adaptiveMaxCost = bestAdaptive
            ? bestAdaptive.cost
            : bestBaseline
              ? bestBaseline.cost - 0.15
              : 18;
          const ev = evaluateCubicBezierCandidate({
            p0: a,
            p1: { x: p1x, y: p1y },
            p2: { x: p2x, y: p2y },
            p3: b,
            ea,
            eb,
            l,
            r,
            L,
            R,
            exitSlopeRad: ea.tanRad,
            entrySlopeRad: eb.tanRad,
            baseExtraCost: 0.05,
            maxCost: adaptiveMaxCost,
            kind: 'адаптивная',
            candidateKey: candKey,
            isAdaptive: true,
          });
          if (ev) {
            bestAdaptive = ev.link;
          }
        }
      }

      // Keep already-good baseline join unless adaptive curve offers a measurable improvement (>= 0.15)
      let winner = bestBaseline;
      if (
        bestAdaptive &&
        (!bestBaseline || bestAdaptive.cost < bestBaseline.cost - 0.15)
      ) {
        winner = bestAdaptive;
      }
      if (winner) choices.push(winner);
    }
  }
  return { choices, evaluatedCount };
}

/**
 * Extracts a continuous sub-polyline from physical arc `fromArc` to `toArc` (0 <= fromArc <= toArc <= totalArc),
 * preserving every canonical vertex strictly inside (fromArc, toArc) and linearly interpolating exact endpoints.
 */
function slicePolylineByArc(
  pts: readonly CanonicalTrajectoryPoint[],
  cumArc: Float64Array,
  fromArc: number,
  toArc: number
): CanonicalTrajectoryPoint[] {
  const n = pts.length;
  if (n === 0) return [];
  const total = cumArc[n - 1];
  const s0 = clip(fromArc, 0, total);
  const s1 = clip(toArc, s0, total);

  const out: CanonicalTrajectoryPoint[] = [samplePolylineAtArc(pts, cumArc, s0).pt];
  for (let i = 0; i < n; i++) {
    const ci = cumArc[i];
    if (ci > s0 + 1e-5 && ci < s1 - 1e-5) {
      out.push({ x: pts[i].x, y: pts[i].y, r: pts[i].r, a: pts[i].a });
    }
  }
  const endPt = samplePolylineAtArc(pts, cumArc, s1).pt;
  const last = out[out.length - 1];
  if (
    Math.hypot(endPt.x - last.x, endPt.y - last.y) > 1e-5 ||
    Math.abs(endPt.r - last.r) > 1e-5 ||
    Math.abs(endPt.a - last.a) > 1e-4
  ) {
    out.push(endPt);
  }
  return out;
}

/**
 * Densifies long segments in emitted ink runs ONLY when stroke radius or opacity varies along
 * the segment so `penMotion.ink` preserves exact pressure/opacity transitions after canonical collapse.
 */
function expandVaryingAttributeSegmentsForInk(
  run: readonly CanonicalTrajectoryPoint[]
): CanonicalTrajectoryPoint[] {
  if (run.length <= 1) return run.slice();
  const out: CanonicalTrajectoryPoint[] = [run[0]];
  for (let i = 1; i < run.length; i++) {
    const a = run[i - 1];
    const b = run[i];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const attrVaries = Math.abs(b.r - a.r) > 0.02 || Math.abs(b.a - a.a) > 0.5;
    if (attrVaries && d > 1.0) {
      const steps = Math.ceil(d / 0.9);
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          r: a.r + (b.r - a.r) * t,
          a: a.a + (b.a - a.a) * t,
          link: b.link,
        });
      }
    }
    out.push(b);
  }
  return out;
}

/**
 * Shared density-invariant word route planner used identically across:
 * - contextual form selection (`trajectorySpacing.ts`),
 * - margin & overhang calculation (`pageComposer.ts` / `trajectorySpacing.ts`),
 * - interline loop checks (`interlineLoops.ts`),
 * - post-word quality inspection & bounded repair (`wordQualityCheck.ts`),
 * - screen canvas, PDF export, and duplex output (`sheetRenderer.ts` -> `penMotion.ink`).
 */
export function planTrajectoryRoute(
  word: readonly CanonicalPlacedGlyph[],
  strength = 1,
  overrides?: RoutePlanOverrides
): CanonicalPlannedRoute {
  interface DpNode extends CanonicalPlannedLink {
    sum: number;
    prev?: DpNode;
  }

  const none: DpNode = {
    cost: 0,
    pts: [],
    first: 0,
    last: 0,
    firstArc: 0,
    lastArc: 0,
    firstY: 0,
    lastY: 0,
    exitTurnDeg: 0,
    entryTurnDeg: 0,
    sum: 0,
  };

  let layer: DpNode[] = [none];
  const evaluatedCandidatesByPair: number[] = [];
  for (let i = 1; i < word.length; i++) {
    const pairIdx = i - 1;
    const excluded = overrides?.excludedCandidatesByPair?.get(pairIdx);
    const forceLift = overrides?.forcedLiftPairs?.has(pairIdx) ?? false;
    const { choices: nextOpts, evaluatedCount } = buildLinkOptions(
      word[i - 1],
      word[i],
      strength,
      excluded,
      forceLift
    );
    evaluatedCandidatesByPair.push(evaluatedCount);
    const nextLayer: DpNode[] = nextOpts.map((opt) => ({ ...opt, sum: Infinity }));
    const prevTotalArc = Math.max(1e-6, word[i - 1].mainTotalArc);

    for (const z of nextLayer) {
      for (const p of layer) {
        let c = p.sum + z.cost;
        if (p.pts.length && z.pts.length) {
          c +=
            0.07 * Math.abs(p.lastY - z.firstY) +
            4 * (1 - Math.abs(z.firstArc - p.lastArc) / prevTotalArc);
        }
        if (c < z.sum) {
          z.sum = c;
          z.prev = p;
        }
      }
    }
    layer = nextLayer;
  }

  const links: CanonicalPlannedLink[] = [];
  let bestNode = layer[0];
  for (let i = 1; i < layer.length; i++) {
    if (layer[i].sum < bestNode.sum) bestNode = layer[i];
  }
  for (let cur: DpNode | undefined = bestNode; cur?.prev; cur = cur.prev) {
    const { sum: _sum, prev: _prev, ...linkOnly } = cur;
    if (linkOnly.pts.length >= 2) {
      const startPt = linkOnly.pts[0];
      const endPt = linkOnly.pts[linkOnly.pts.length - 1];
      linkOnly.pts = simulateLinkVelocityAndPressure(linkOnly.pts, startPt, endPt);
    }
    links.unshift(linkOnly);
  }

  const runs: CanonicalTrajectoryPoint[][] = [];
  const extras: CanonicalTrajectoryPoint[][] = [];
  let run: CanonicalTrajectoryPoint[] = [];

  for (let i = 0; i < word.length; i++) {
    const g = word[i];
    const s = g.main;
    const totalArc = g.mainTotalArc;
    const pre = links[i - 1];
    const post = links[i];

    let aArc = pre?.pts.length ? pre.lastArc : 0;
    let bArc = post?.pts.length ? post.firstArc : totalArc;

    // Direction choice by physical halfway point (never point-index halfway!)
    if (!pre?.pts.length && post?.pts.length) {
      aArc = bArc < totalArc * 0.5 ? totalArc : 0;
    }
    if (pre?.pts.length && !post?.pts.length) {
      bArc = aArc < totalArc * 0.5 ? totalArc : 0;
    }

    const trimStartStub = Boolean(pre?.pts.length && pre.trimsRightStub);
    const trimEndStub = Boolean(post?.pts.length && post.trimsLeftStub);

    const reverse = aArc > bArc;
    let line = s;
    let lineCum = g.mainCumArc;
    if (reverse) {
      line = s.slice().reverse();
      lineCum = buildCumulativeArc(line);
      aArc = totalArc - aArc;
      bArc = totalArc - bArc;
    }

    const tailArc = Math.max(0, totalArc - bArc);

    // Retrace short stubs by physical arc length (<= 16u), OR cleanly drop trimmed leftover connector stub (№12)!
    const dropAStub = trimStartStub && aArc > 0.25 && aArc <= LEFTOVER_STUB_MAX_ARC_U + 0.5;
    if (!dropAStub) {
      if (aArc > 0.25 && aArc <= STUB_RETRACE_MAX_ARC_U) {
        const stub = slicePolylineByArc(line, lineCum, 0, aArc);
        if (stub.length >= 2) {
          run.push(...stub.slice().reverse(), ...stub.slice(1, stub.length - 1));
        }
      } else if (aArc > 0.25) {
        extras.push(slicePolylineByArc(line, lineCum, 0, aArc));
      }
    }

    run.push(...slicePolylineByArc(line, lineCum, aArc, bArc));

    const dropTailStub = trimEndStub && tailArc > 0.25 && tailArc <= LEFTOVER_STUB_MAX_ARC_U + 0.5;
    if (!dropTailStub) {
      if (tailArc > 0.25 && tailArc <= STUB_RETRACE_MAX_ARC_U) {
        const tailStub = slicePolylineByArc(line, lineCum, bArc, totalArc);
        if (tailStub.length >= 2) {
          run.push(...tailStub.slice(1), ...tailStub.slice(0, tailStub.length - 1).reverse());
        }
      } else if (tailArc > 0.25) {
        extras.push(slicePolylineByArc(line, lineCum, bArc, totalArc));
      }
    }

    // Preserve ALL independent auxiliary strokes (dots of 'ё', breve of 'й', crossbar of 'т', etc.)
    for (let k = 1; k < g.paths.length; k++) {
      extras.push(g.paths[k]);
    }

    if (post?.pts.length) {
      run.push(...post.pts);
    } else {
      runs.push(expandVaryingAttributeSegmentsForInk(run));
      for (const ex of extras.splice(0)) {
        runs.push(expandVaryingAttributeSegmentsForInk(ex));
      }
      run = [];
    }
  }

  return {
    runs,
    links,
    text: word.map((g) => g.txt).join(''),
    evaluatedCandidatesByPair,
  };
}

export { supported };
