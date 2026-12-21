import type { GlyphSample } from '../handwriting-bank/types';
import {
  isPointInsidePolygon,
  planTrajectoryRoute,
  type CanonicalPlacedGlyph,
  type CanonicalPlannedRoute,
  type CanonicalTrajectoryPoint,
  type RoutePlanOverrides,
} from './trajectoryRoute';

export type WordQualityDefectKind =
  | 'unwanted-break'
  | 'spurious-bridge'
  | 'closed-open-tail'
  | 'damaged-loop'
  | 'protruding-stub'
  | 'stroke-collision';

export interface WordQualityDefect {
  kind: WordQualityDefectKind;
  /** Pair index in 0..(n-2) where the defect occurs */
  pairIndex: number;
  /** Severity score (> 0; higher = worse) used for strict improvement & rollback gating */
  severity: number;
  /** Optional offending link candidate key for targeted route retry */
  candidateKey?: string;
}

export interface WordQualityInspection {
  defects: WordQualityDefect[];
  totalSeverity: number;
  connectedPairs: number[];
  intentionalLiftPairs: number[];
  /** Number of intact enclosed body counters across the word */
  intactCounterCount: number;
  /** Number of body counters invaded by a link curve */
  invadedCounterCount: number;
  clean: boolean;
}

/** Strictly numeric/typed diagnostics attached to a word (never logs document text). */
export interface WordQualityDiagnostics {
  defectCountBefore: number;
  defectCountAfter: number;
  repaired: boolean;
  rolledBackAttempts: number;
  routeRetryCount: number;
  formRepairEvals: number;
  unresolvedDefectKinds: WordQualityDefectKind[];
  intentionalLiftCount: number;
  connectedPairCount: number;
}

export const MAX_CHEAP_ROUTE_RETRIES = 4;

function pointToSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function isPairEligible(l: CanonicalPlacedGlyph, r: CanonicalPlacedGlyph): boolean {
  return l.letters > 0 && l.letters === r.letters && /^\p{Ll}/u.test(r.txt);
}

function polylineLength(pts: readonly { x: number; y: number }[]): number {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return acc;
}

/**
 * Checks whether an active link curve passes through an unrelated stroke segment
 * (accounting for rendered pen thickness, excluding 6.0u arc around the link's own anchors).
 */
function detectLinkStrokeCollision(
  pts: readonly CanonicalTrajectoryPoint[],
  l: CanonicalPlacedGlyph,
  r: CanonicalPlacedGlyph,
  leftArc: number,
  rightArc: number
): boolean {
  const m = pts.length;
  if (m < 3) return false;
  const iStart = Math.max(1, Math.floor(m * 0.15));
  const iEnd = Math.min(m - 2, Math.ceil(m * 0.85));

  let linkMinX = Infinity;
  let linkMaxX = -Infinity;
  let linkMinY = Infinity;
  let linkMaxY = -Infinity;
  let linkMaxR = 0;
  for (let idx = iStart; idx <= iEnd; idx++) {
    const p = pts[idx];
    if (p.x < linkMinX) linkMinX = p.x;
    if (p.x > linkMaxX) linkMaxX = p.x;
    if (p.y < linkMinY) linkMinY = p.y;
    if (p.y > linkMaxY) linkMaxY = p.y;
    if (p.r > linkMaxR) linkMaxR = p.r;
  }

  const collidesGlyph = (g: CanonicalPlacedGlyph, anchorArc: number): boolean => {
    for (let sIdx = 0; sIdx < g.paths.length; sIdx++) {
      const stroke = g.paths[sIdx];
      const isMain = sIdx === 0;
      for (let k = 0; k < stroke.length - 1; k++) {
        const s0 = stroke[k];
        const s1 = stroke[k + 1];
        const segR = (s0.r + s1.r) * 0.5;
        const padAll = linkMaxR + segR + 0.2;
        const minX = s0.x < s1.x ? s0.x : s1.x;
        const maxX = s0.x > s1.x ? s0.x : s1.x;
        if (linkMaxX + padAll < minX || linkMinX - padAll > maxX) continue;
        const minY = s0.y < s1.y ? s0.y : s1.y;
        const maxY = s0.y > s1.y ? s0.y : s1.y;
        if (linkMaxY + padAll < minY || linkMinY - padAll > maxY) continue;

        if (isMain) {
          const midArc = (g.mainCumArc[k] + g.mainCumArc[k + 1]) * 0.5;
          if (Math.abs(midArc - anchorArc) < 6.0) continue;
        }

        for (let idx = iStart; idx <= iEnd; idx++) {
          const p = pts[idx];
          const pad = p.r + segR + 0.2;
          if (
            p.x + pad < minX ||
            p.x - pad > maxX ||
            p.y + pad < minY ||
            p.y - pad > maxY
          ) {
            continue;
          }
          const d = pointToSegmentDist(p.x, p.y, s0.x, s0.y, s1.x, s1.y);
          if (d < p.r + segR - 0.5) {
            return true;
          }
        }
      }
    }
    return false;
  };

  return collidesGlyph(l, leftArc) || collidesGlyph(r, rightArc);
}

/**
 * Checks whether an active link invades any enclosed body counter/oval on either glyph
 * or dips into an open-tail descender zone below baseline.
 */
function inspectLinkLoopAndTailSafety(
  pts: readonly CanonicalTrajectoryPoint[],
  l: CanonicalPlacedGlyph,
  r: CanonicalPlacedGlyph,
  leftIsOpenTail: boolean,
  rightIsOpenTail: boolean
): { invadedCounter: boolean; closedOpenTail: boolean } {
  const m = pts.length;
  if (m < 3) return { invadedCounter: false, closedOpenTail: false };
  const iStart = Math.max(1, Math.floor(m * 0.14));
  const iEnd = Math.min(m - 2, Math.ceil(m * 0.86));

  let invadedCounter = false;
  let closedOpenTail = false;

  for (let idx = iStart; idx <= iEnd; idx++) {
    const p = pts[idx];
    for (const c of l.bodyCounters) {
      if (
        p.x > c.minX + 1.0 &&
        p.x < c.maxX - 1.0 &&
        p.y > c.minY + 1.0 &&
        p.y < c.maxY - 1.0 &&
        isPointInsidePolygon(p.x, p.y, c.polygon)
      ) {
        invadedCounter = true;
      }
    }
    for (const c of r.bodyCounters) {
      if (
        p.x > c.minX + 1.0 &&
        p.x < c.maxX - 1.0 &&
        p.y > c.minY + 1.0 &&
        p.y < c.maxY - 1.0 &&
        isPointInsidePolygon(p.x, p.y, c.polygon)
      ) {
        invadedCounter = true;
      }
    }

    // Check if the link dips into the descender zone near an open tail (closing an open tail)
    if (p.y > 5.0 && (leftIsOpenTail || rightIsOpenTail)) {
      const checkTailProximity = (g: CanonicalPlacedGlyph) => {
        for (const stroke of g.paths) {
          for (let k = 0; k < stroke.length - 1; k++) {
            const s0 = stroke[k];
            const s1 = stroke[k + 1];
            if (s0.y < 5.0 && s1.y < 5.0) continue;
            if (pointToSegmentDist(p.x, p.y, s0.x, s0.y, s1.x, s1.y) <= 3.5) {
              return true;
            }
          }
        }
        return false;
      };
      if ((leftIsOpenTail && checkTailProximity(l)) || (rightIsOpenTail && checkTailProximity(r))) {
        closedOpenTail = true;
      }
    }
  }

  return { invadedCounter, closedOpenTail };
}

/**
 * Checks whether an active link attached to an inner anchor leaves an untrimmed protruding
 * horizontal stub sticking outward beyond the junction (second-tail artifact, №12/№15).
 */
function hasUntrimmedProtrudingStub(
  g: CanonicalPlacedGlyph,
  anchorArc: number,
  side: 0 | 1,
  trimmedByLink: boolean
): boolean {
  if (trimmedByLink || g.main.length < 3) return false;
  const total = g.mainTotalArc;
  const distToStart = anchorArc;
  const distToEnd = Math.max(0, total - anchorArc);
  const nearestEndDist = Math.min(distToStart, distToEnd);
  if (nearestEndDist <= 2.5 || nearestEndDist > 10.5) return false;

  const endPt = distToEnd <= distToStart ? g.main[g.main.length - 1] : g.main[0];
  // Find anchor coordinates
  const nearestEdge = g.edges[side].find((e) => Math.abs(e.arcPos - anchorArc) <= 1.0);
  if (!nearestEdge) return false;

  const sign = side === 1 ? 1 : -1;
  const dx = (endPt.x - nearestEdge.x) * sign;
  const dy = Math.abs(endPt.y - nearestEdge.y);
  // Protruding outward horizontally past the junction while the link continues onward
  return dx >= 3.0 && dy <= 4.5 && dy <= dx * 0.65;
}

/**
 * Post-selection & post-interline geometric inspection of a finalized routed word (№15).
 * Distinguishes real defects (unwanted break, spurious bridge, closed open-tail, damaged loop/counter,
 * protruding stub, stroke collision) from clean intentional pen lifts.
 * Checks local seam neighborhoods and free interior counters (not naive whole-word components).
 */
export function inspectRoutedWordQuality(params: {
  placed: readonly CanonicalPlacedGlyph[];
  route: CanonicalPlannedRoute;
  cursiveJoin: number;
  openTailFlags?: readonly boolean[];
}): WordQualityInspection {
  const { placed, route, cursiveJoin, openTailFlags } = params;
  const defects: WordQualityDefect[] = [];
  const connectedPairs: number[] = [];
  const intentionalLiftPairs: number[] = [];

  let totalCounters = 0;
  for (const g of placed) {
    totalCounters += g.bodyCounters.length;
  }
  let invadedCounterCount = 0;

  const strength = Math.max(0.25, cursiveJoin);

  for (let i = 1; i < placed.length; i++) {
    const pairIndex = i - 1;
    const l = placed[i - 1];
    const r = placed[i];
    const link = route.links[pairIndex];

    if (!isPairEligible(l, r) || cursiveJoin <= 0.05) {
      continue;
    }

    const active = Boolean(link && link.pts.length >= 2);
    if (!active) {
      // Distinguish intentional pen lift from an unwanted break:
      // Check if two well-aligned close anchors with no barrier existed (only flag as unwanted break
      // when cursiveJoin is substantial and there is a close aligned gap with a feasible curve).
      let hasCloseAlignedAnchors = false;
      if (cursiveJoin >= 0.35 && l.edges[1].length > 0 && r.edges[0].length > 0) {
        for (const ea of l.edges[1]) {
          for (const eb of r.edges[0]) {
            const dx = eb.x - ea.x;
            const dy = Math.abs(eb.y - ea.y);
            if (dx >= 0.8 && dx <= 15.0 && dy <= 10.0 && ea.score <= 2.5 && eb.score <= 2.5) {
              hasCloseAlignedAnchors = true;
              break;
            }
          }
          if (hasCloseAlignedAnchors) break;
        }
      }

      if (hasCloseAlignedAnchors) {
        const probe = planTrajectoryRoute([l, r], cursiveJoin);
        const probeLink = probe.links[0];
        const probeClean =
          Boolean(probeLink && probeLink.pts.length >= 2) &&
          probeLink.cost <= 11.5 * strength &&
          probeLink.exitTurnDeg <= 40 &&
          probeLink.entryTurnDeg <= 40;
        if (probeClean) {
          defects.push({
            kind: 'unwanted-break',
            pairIndex,
            severity: 2.5,
          });
        } else {
          intentionalLiftPairs.push(pairIndex);
        }
      } else {
        intentionalLiftPairs.push(pairIndex);
      }
      continue;
    }

    connectedPairs.push(pairIndex);
    const pts = link.pts;
    const len = polylineLength(pts);
    const dy = Math.abs(pts[pts.length - 1].y - pts[0].y);
    const dx = pts[pts.length - 1].x - pts[0].x;

    // 1. Spurious / awkward / stretched bridge
    const tooLong = len > 34;
    const tooSteepDrop = dy > 28;
    const tooSharpTurn = link.exitTurnDeg > 55 || link.entryTurnDeg > 55;
    const tooExpensive = link.cost > 15.6 * strength;
    const backtracks = dx < -0.5;
    if (tooLong || tooSteepDrop || tooSharpTurn || tooExpensive || backtracks) {
      const sev =
        3.0 +
        (tooLong ? (len - 34) * 0.2 : 0) +
        (tooSharpTurn ? Math.max(link.exitTurnDeg, link.entryTurnDeg) * 0.04 : 0) +
        (tooExpensive ? (link.cost - 15.6 * strength) * 0.5 : 0);
      defects.push({
        kind: 'spurious-bridge',
        pairIndex,
        severity: Number(sev.toFixed(3)),
        candidateKey: link.candidateKey,
      });
    }

    // 2. Damaged loop/counter or closed open-tail
    const leftIsOpenTail = Boolean(openTailFlags?.[i - 1]);
    const rightIsOpenTail = Boolean(openTailFlags?.[i]);
    const { invadedCounter, closedOpenTail } = inspectLinkLoopAndTailSafety(
      pts,
      l,
      r,
      leftIsOpenTail,
      rightIsOpenTail
    );
    if (invadedCounter) {
      invadedCounterCount++;
      defects.push({
        kind: 'damaged-loop',
        pairIndex,
        severity: 6.0,
        candidateKey: link.candidateKey,
      });
    }
    if (closedOpenTail) {
      defects.push({
        kind: 'closed-open-tail',
        pairIndex,
        severity: 5.5,
        candidateKey: link.candidateKey,
      });
    }

    // 3. Thickness-aware stroke collision on active link
    if (detectLinkStrokeCollision(pts, l, r, link.firstArc, link.lastArc)) {
      defects.push({
        kind: 'stroke-collision',
        pairIndex,
        severity: 4.5,
        candidateKey: link.candidateKey,
      });
    }

    // 4. Protruding untrimmed second-tail stub
    if (
      hasUntrimmedProtrudingStub(l, link.firstArc, 1, Boolean(link.trimsLeftStub)) ||
      hasUntrimmedProtrudingStub(r, link.lastArc, 0, Boolean(link.trimsRightStub))
    ) {
      defects.push({
        kind: 'protruding-stub',
        pairIndex,
        severity: 2.2,
        candidateKey: link.candidateKey,
      });
    }
  }

  const totalSeverity = defects.reduce((acc, d) => acc + d.severity, 0);
  return {
    defects,
    totalSeverity: Number(totalSeverity.toFixed(3)),
    connectedPairs,
    intentionalLiftPairs,
    intactCounterCount: Math.max(0, totalCounters - invadedCounterCount),
    invadedCounterCount,
    clean: defects.length === 0,
  };
}

export function cloneRouteOverrides(overrides?: RoutePlanOverrides): {
  excludedCandidatesByPair: Map<number, Set<string>>;
  forcedLiftPairs: Set<number>;
} {
  const excludedCandidatesByPair = new Map<number, Set<string>>();
  if (overrides?.excludedCandidatesByPair) {
    for (const [k, set] of overrides.excludedCandidatesByPair.entries()) {
      excludedCandidatesByPair.set(k, new Set(set));
    }
  }
  const forcedLiftPairs = new Set<number>(overrides?.forcedLiftPairs ?? []);
  return { excludedCandidatesByPair, forcedLiftPairs };
}

export function hasNonEmptyRouteOverrides(overrides?: RoutePlanOverrides): boolean {
  if (!overrides) return false;
  if (overrides.forcedLiftPairs && overrides.forcedLiftPairs.size > 0) return true;
  if (overrides.excludedCandidatesByPair) {
    for (const s of overrides.excludedCandidatesByPair.values()) {
      if (s.size > 0) return true;
    }
  }
  return false;
}

export interface RouteRepairOutcome {
  route: CanonicalPlannedRoute;
  overrides?: RoutePlanOverrides;
  inspectionBefore: WordQualityInspection;
  inspectionAfter: WordQualityInspection;
  routeRetryCount: number;
  rolledBackAttempts: number;
  repaired: boolean;
}

/**
 * Bounded route-level quality repair (№15 Step 1, cheap retries <= MAX_CHEAP_ROUTE_RETRIES = 4):
 * - If the word is already clean, returns immediately without touching the route.
 * - For defective active bridges (spurious-bridge, stroke-collision, damaged-loop, closed-open-tail,
 *   protruding-stub), first excludes the offending candidate key to try the next valid anchor/curve,
 *   then tries a clean natural pen lift if needed.
 * - Strictly rolls back any attempt that worsens severity, introduces a defect on a clean neighbor
 *   seam, violates physical bounds (`validateBounds`), or increases counter invasion.
 */
export function repairWordRouteWithRollback(params: {
  placed: readonly CanonicalPlacedGlyph[];
  initialRoute: CanonicalPlannedRoute;
  cursiveJoin: number;
  openTailFlags?: readonly boolean[];
  validateBounds?: (route: CanonicalPlannedRoute) => boolean;
}): RouteRepairOutcome {
  const { placed, initialRoute, cursiveJoin, openTailFlags, validateBounds } = params;
  const inspectionBefore = inspectRoutedWordQuality({
    placed,
    route: initialRoute,
    cursiveJoin,
    openTailFlags,
  });

  if (inspectionBefore.clean || cursiveJoin <= 0.05) {
    return {
      route: initialRoute,
      inspectionBefore,
      inspectionAfter: inspectionBefore,
      routeRetryCount: 0,
      rolledBackAttempts: 0,
      repaired: false,
    };
  }

  let bestRoute = initialRoute;
  let bestInspection = inspectionBefore;
  let bestOverrides = cloneRouteOverrides();
  let routeRetryCount = 0;
  let rolledBackAttempts = 0;

  const isStrictlyBetter = (
    candInsp: WordQualityInspection,
    incInsp: WordQualityInspection,
    targetPair: number
  ): boolean => {
    if (candInsp.invadedCounterCount > incInsp.invadedCounterCount) return false;
    // Never introduce a new defect on a previously clean neighbor pair
    for (const d of candInsp.defects) {
      if (d.pairIndex !== targetPair) {
        const existed = incInsp.defects.some(
          (prev) => prev.pairIndex === d.pairIndex && prev.kind === d.kind
        );
        if (!existed) return false;
      }
    }
    return (
      candInsp.totalSeverity < incInsp.totalSeverity - 0.1 ||
      (candInsp.defects.length < incInsp.defects.length &&
        candInsp.totalSeverity <= incInsp.totalSeverity)
    );
  };

  while (!bestInspection.clean && routeRetryCount < MAX_CHEAP_ROUTE_RETRIES) {
    // Pick highest-severity actionable defect
    const sorted = bestInspection.defects
      .slice()
      .sort((a, b) => b.severity - a.severity || a.pairIndex - b.pairIndex);
    const target = sorted.find((d) => d.kind !== 'unwanted-break');
    if (!target) break;

    let acceptedThisRound = false;

    // Attempt A: exclude offending candidateKey to try next valid anchor/curve
    if (target.candidateKey && target.candidateKey !== 'lift' && routeRetryCount < MAX_CHEAP_ROUTE_RETRIES) {
      routeRetryCount++;
      const candOverrides = cloneRouteOverrides(bestOverrides);
      const set = candOverrides.excludedCandidatesByPair.get(target.pairIndex) ?? new Set<string>();
      set.add(target.candidateKey);
      candOverrides.excludedCandidatesByPair.set(target.pairIndex, set);

      const candRoute = planTrajectoryRoute(placed, cursiveJoin, candOverrides);
      const boundsOk = !validateBounds || validateBounds(candRoute);
      const candInsp = inspectRoutedWordQuality({
        placed,
        route: candRoute,
        cursiveJoin,
        openTailFlags,
      });

      if (boundsOk && isStrictlyBetter(candInsp, bestInspection, target.pairIndex)) {
        bestRoute = candRoute;
        bestInspection = candInsp;
        bestOverrides = candOverrides;
        acceptedThisRound = true;
      } else {
        rolledBackAttempts++;
      }
    }

    // Attempt B: if still defective on target pair, try clean natural pen lift on this pair
    if (
      !acceptedThisRound &&
      !bestOverrides.forcedLiftPairs.has(target.pairIndex) &&
      routeRetryCount < MAX_CHEAP_ROUTE_RETRIES
    ) {
      routeRetryCount++;
      const candOverrides = cloneRouteOverrides(bestOverrides);
      candOverrides.forcedLiftPairs.add(target.pairIndex);

      const candRoute = planTrajectoryRoute(placed, cursiveJoin, candOverrides);
      const boundsOk = !validateBounds || validateBounds(candRoute);
      const candInsp = inspectRoutedWordQuality({
        placed,
        route: candRoute,
        cursiveJoin,
        openTailFlags,
      });

      if (boundsOk && isStrictlyBetter(candInsp, bestInspection, target.pairIndex)) {
        bestRoute = candRoute;
        bestInspection = candInsp;
        bestOverrides = candOverrides;
        acceptedThisRound = true;
      } else {
        rolledBackAttempts++;
      }
    }

    if (!acceptedThisRound) break;
  }

  return {
    route: bestRoute,
    overrides: hasNonEmptyRouteOverrides(bestOverrides) ? bestOverrides : undefined,
    inspectionBefore,
    inspectionAfter: bestInspection,
    routeRetryCount,
    rolledBackAttempts,
    repaired: bestInspection.totalSeverity < inspectionBefore.totalSeverity - 0.1,
  };
}

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SeamPixelConnectivityThresholdResult {
  threshold: number;
  hasInkA: boolean;
  hasInkB: boolean;
  connected: boolean;
  /** Minimum pixel ink intensity along the discovered path (0 if disconnected) */
  pathBottleneckInk: number;
  /** Shortest 8-connected pixel path length from roiA ink to roiB ink (-1 if disconnected) */
  pathLengthPx: number;
}

/**
 * Multi-threshold pixel-level connectivity audit between two adjacent control letter regions
 * (`roiA` and `roiB`) inside a rendered screen canvas or rasterized PDF page (№11).
 * - Computes ink density per pixel as `max(alpha/255 * (1 - luma/255), alpha_only)` depending on background.
 * - Restricts flood-fill strictly to the horizontal corridor uniting `roiA` and `roiB` (clipped to
 *   their vertical band) so adjacent lines, distant stray dots, and unrelated strokes cannot create false paths.
 */
export function measureSeamPixelConnectivity(params: {
  rgba: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  roiA: PixelRect;
  roiB: PixelRect;
  thresholds?: readonly number[];
  /** Optional explicit corridor clip box (defaults to tight union of roiA & roiB) */
  corridorClip?: PixelRect;
  /** True when pixels are drawn on transparent background (alpha = ink), false on opaque paper (darkness = ink) */
  transparentBackground?: boolean;
}): SeamPixelConnectivityThresholdResult[] {
  const {
    rgba,
    width,
    height,
    roiA,
    roiB,
    thresholds = [0.15, 0.3, 0.5],
    transparentBackground = false,
  } = params;

  const clip = params.corridorClip ?? {
    x: Math.max(0, Math.floor(Math.min(roiA.x, roiB.x))),
    y: Math.max(0, Math.floor(Math.min(roiA.y, roiB.y))),
    w: Math.min(
      width,
      Math.ceil(Math.max(roiA.x + roiA.w, roiB.x + roiB.w))
    ) - Math.max(0, Math.floor(Math.min(roiA.x, roiB.x))),
    h: Math.min(
      height,
      Math.ceil(Math.max(roiA.y + roiA.h, roiB.y + roiB.h))
    ) - Math.max(0, Math.floor(Math.min(roiA.y, roiB.y))),
  };

  const x0 = Math.max(0, Math.floor(clip.x));
  const y0 = Math.max(0, Math.floor(clip.y));
  const x1 = Math.min(width, Math.ceil(clip.x + clip.w));
  const y1 = Math.min(height, Math.ceil(clip.y + clip.h));
  const cw = Math.max(0, x1 - x0);
  const ch = Math.max(0, y1 - y0);

  if (cw === 0 || ch === 0) {
    return thresholds.map((threshold) => ({
      threshold,
      hasInkA: false,
      hasInkB: false,
      connected: false,
      pathBottleneckInk: 0,
      pathLengthPx: -1,
    }));
  }

  // Extract ink intensity map [0..1] in corridor
  const inkMap = new Float32Array(cw * ch);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const pIdx = (py * width + px) * 4;
      const r = rgba[pIdx] / 255;
      const g = rgba[pIdx + 1] / 255;
      const b = rgba[pIdx + 2] / 255;
      const a = rgba[pIdx + 3] / 255;
      let ink = 0;
      if (transparentBackground) {
        ink = a;
      } else {
        // Ink on paper (including notebook ruled cyan/red paper): measure darkness weighted by blue/dark ink
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        ink = a * (1 - luma);
      }
      inkMap[(py - y0) * cw + (px - x0)] = ink;
    }
  }

  const inRect = (px: number, py: number, rect: PixelRect) =>
    px >= rect.x && px < rect.x + rect.w && py >= rect.y && py < rect.y + rect.h;

  const dx8 = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];

  return thresholds.map((threshold) => {
    const visited = new Uint8Array(cw * ch);
    const dist = new Int32Array(cw * ch).fill(-1);
    const minInk = new Float32Array(cw * ch);
    const queue = new Int32Array(cw * ch);
    let qHead = 0;
    let qTail = 0;

    let hasInkA = false;
    let hasInkB = false;

    for (let ly = 0; ly < ch; ly++) {
      const py = y0 + ly;
      for (let lx = 0; lx < cw; lx++) {
        const px = x0 + lx;
        const idx = ly * cw + lx;
        const v = inkMap[idx];
        if (v < threshold) continue;
        if (inRect(px, py, roiA)) {
          hasInkA = true;
          visited[idx] = 1;
          dist[idx] = 0;
          minInk[idx] = v;
          queue[qTail++] = idx;
        }
        if (inRect(px, py, roiB)) {
          hasInkB = true;
        }
      }
    }

    if (!hasInkA || !hasInkB) {
      return {
        threshold,
        hasInkA,
        hasInkB,
        connected: false,
        pathBottleneckInk: 0,
        pathLengthPx: -1,
      };
    }

    let connected = false;
    let bestPathLen = -1;
    let bestBottleneck = 0;

    while (qHead < qTail) {
      const cur = queue[qHead++];
      const lx = cur % cw;
      const ly = (cur - lx) / cw;
      const px = x0 + lx;
      const py = y0 + ly;

      if (inRect(px, py, roiB)) {
        connected = true;
        bestPathLen = dist[cur];
        bestBottleneck = minInk[cur];
        break;
      }

      for (let d = 0; d < 8; d++) {
        const nx = lx + dx8[d];
        const ny = ly + dy8[d];
        if (nx < 0 || nx >= cw || ny < 0 || ny >= ch) continue;
        const nIdx = ny * cw + nx;
        if (visited[nIdx]) continue;
        const nv = inkMap[nIdx];
        if (nv < threshold) continue;
        visited[nIdx] = 1;
        dist[nIdx] = dist[cur] + 1;
        minInk[nIdx] = Math.min(minInk[cur], nv);
        queue[qTail++] = nIdx;
      }
    }

    return {
      threshold,
      hasInkA,
      hasInkB,
      connected,
      pathBottleneckInk: Number(bestBottleneck.toFixed(4)),
      pathLengthPx: bestPathLen,
    };
  });
}

export type { GlyphSample };
