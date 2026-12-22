import type { GlyphSample } from '../handwriting-bank/types';
import {
  checkCurveStrokeCollision,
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

export type BoundaryLinkStatus = 'confident-link' | 'confident-lift' | 'ambiguous';

export interface BoundaryLinkAssessment {
  pairIndex: number;
  eligible: boolean;
  linked: boolean;
  status: BoundaryLinkStatus;
  forcedLift: boolean;
  defectKinds: WordQualityDefectKind[];
}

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
  /** Per-boundary independent connectivity & link-confidence assessment (№17) */
  boundaryAssessments: BoundaryLinkAssessment[];
  /** Number of intact enclosed body counters across the word */
  intactCounterCount: number;
  /** Number of body counters invaded by a link curve */
  invadedCounterCount: number;
  /** Separate count of diagnostic probe calls run by inspector (never mixed with replacement evals, №19) */
  diagnosticProbeCalls: number;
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
  diagnosticProbeCalls: number;
  unresolvedDefectKinds: WordQualityDefectKind[];
  intentionalLiftCount: number;
  connectedPairCount: number;
}

export const MAX_CHEAP_ROUTE_RETRIES = 4;

const FATAL_LINK_DEFECT_KINDS = new Set<WordQualityDefectKind>([
  'damaged-loop',
  'closed-open-tail',
  'stroke-collision',
  'spurious-bridge',
]);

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
 * Delegates directly to the single shared stroke-collision detector in `trajectoryRoute.ts` (№16)
 * so candidate evaluation and post-word quality inspection use identical arc-interval splitting
 * and interpolated local stroke radius math.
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
  const xs = new Float64Array(m);
  const ys = new Float64Array(m);
  const rs = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    xs[i] = pts[i].x;
    ys[i] = pts[i].y;
    rs[i] = pts[i].r;
  }
  return checkCurveStrokeCollision({
    xs,
    ys,
    rs,
    m,
    l,
    r,
    leftAnchorArc: leftArc,
    rightAnchorArc: rightArc,
  });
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
  const nearestEdge = g.edges[side].find((e) => Math.abs(e.arcPos - anchorArc) <= 1.0);
  if (!nearestEdge) return false;

  const sign = side === 1 ? 1 : -1;
  const dx = (endPt.x - nearestEdge.x) * sign;
  const dy = Math.abs(endPt.y - nearestEdge.y);
  // Protruding outward horizontally past the junction while the link continues onward
  return dx >= 3.0 && dy <= 4.5 && dy <= dx * 0.65;
}

/** Evaluates all structural defects on a single active link curve. */
function evaluateActiveLinkDefects(params: {
  link: NonNullable<CanonicalPlannedRoute['links'][number]>;
  pairIndex: number;
  l: CanonicalPlacedGlyph;
  r: CanonicalPlacedGlyph;
  strength: number;
  leftIsOpenTail: boolean;
  rightIsOpenTail: boolean;
}): { defects: WordQualityDefect[]; invadedCounter: boolean } {
  const { link, pairIndex, l, r, strength, leftIsOpenTail, rightIsOpenTail } = params;
  const pairDefects: WordQualityDefect[] = [];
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
    pairDefects.push({
      kind: 'spurious-bridge',
      pairIndex,
      severity: Number(sev.toFixed(3)),
      candidateKey: link.candidateKey,
    });
  }

  // 2. Damaged loop/counter or closed open-tail
  const { invadedCounter, closedOpenTail } = inspectLinkLoopAndTailSafety(
    pts,
    l,
    r,
    leftIsOpenTail,
    rightIsOpenTail
  );
  if (invadedCounter) {
    pairDefects.push({
      kind: 'damaged-loop',
      pairIndex,
      severity: 6.0,
      candidateKey: link.candidateKey,
    });
  }
  if (closedOpenTail) {
    pairDefects.push({
      kind: 'closed-open-tail',
      pairIndex,
      severity: 5.5,
      candidateKey: link.candidateKey,
    });
  }

  // 3. Shared thickness-aware stroke collision on active link (№16)
  if (detectLinkStrokeCollision(pts, l, r, link.firstArc, link.lastArc)) {
    pairDefects.push({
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
    pairDefects.push({
      kind: 'protruding-stub',
      pairIndex,
      severity: 2.2,
      candidateKey: link.candidateKey,
    });
  }

  return { defects: pairDefects, invadedCounter };
}

/**
 * Post-selection & post-interline geometric inspection of a finalized routed word (№15, №16, №17).
 * Distinguishes real defects (unwanted break, spurious bridge, closed open-tail, damaged loop/counter,
 * protruding stub, stroke collision) from clean intentional pen lifts.
 * Never treats absence of a link caused by `forcedLiftPairs` as evidence of an intentional lift!
 */
export function inspectRoutedWordQuality(params: {
  placed: readonly CanonicalPlacedGlyph[];
  route: CanonicalPlannedRoute;
  cursiveJoin: number;
  openTailFlags?: readonly boolean[];
  forcedLiftPairs?: ReadonlySet<number>;
}): WordQualityInspection {
  const { placed, route, cursiveJoin, openTailFlags, forcedLiftPairs } = params;
  const defects: WordQualityDefect[] = [];
  const connectedPairs: number[] = [];
  const intentionalLiftPairs: number[] = [];
  const boundaryAssessments: BoundaryLinkAssessment[] = [];

  let totalCounters = 0;
  for (const g of placed) {
    totalCounters += g.bodyCounters.length;
  }
  let invadedCounterCount = 0;
  let diagnosticProbeCalls = 0;

  const strength = Math.max(0.25, cursiveJoin);

  for (let i = 1; i < placed.length; i++) {
    const pairIndex = i - 1;
    const l = placed[i - 1];
    const r = placed[i];
    const link = route.links[pairIndex];
    const forcedLift = Boolean(forcedLiftPairs?.has(pairIndex));

    if (!isPairEligible(l, r) || cursiveJoin <= 0.05) {
      boundaryAssessments.push({
        pairIndex,
        eligible: false,
        linked: false,
        status: 'confident-lift',
        forcedLift: false,
        defectKinds: [],
      });
      continue;
    }

    const leftIsOpenTail = Boolean(openTailFlags?.[i - 1]);
    const rightIsOpenTail = Boolean(openTailFlags?.[i]);

    const active = Boolean(link && link.pts.length >= 2);
    if (!active) {
      // Distinguish genuine intentional pen lift from an unwanted break:
      // Check across the FULL physical planner span (dx in [0.3, 37], |dy| <= 39) so a clean link
      // at dx = 18..34 is NEVER misclassified as an intentional lift when dropped by forcedLiftPairs!
      let hasFeasibleAnchorSpan = false;
      if (cursiveJoin >= 0.35 && l.edges[1].length > 0 && r.edges[0].length > 0) {
        for (const ea of l.edges[1]) {
          for (const eb of r.edges[0]) {
            const dx = eb.x - ea.x;
            const dy = Math.abs(eb.y - ea.y);
            if (dx >= 0.3 && dx <= 37.0 && dy <= 39.0) {
              hasFeasibleAnchorSpan = true;
              break;
            }
          }
          if (hasFeasibleAnchorSpan) break;
        }
      }

      if (hasFeasibleAnchorSpan) {
        diagnosticProbeCalls++;
        const probe = planTrajectoryRoute([l, r], cursiveJoin);
        const probeLink = probe.links[0];
        let probeClean = false;
        let probeViable = false;
        if (probeLink && probeLink.pts.length >= 2) {
          const probeEval = evaluateActiveLinkDefects({
            link: probeLink,
            pairIndex,
            l,
            r,
            strength,
            leftIsOpenTail,
            rightIsOpenTail,
          });
          const hasFatal = probeEval.defects.some((d) => FATAL_LINK_DEFECT_KINDS.has(d.kind));
          probeViable = probeEval.defects.length === 0;
          probeClean =
            !hasFatal &&
            probeEval.defects.length === 0 &&
            probeLink.cost <= 13.5 * strength &&
            probeLink.exitTurnDeg <= 45 &&
            probeLink.entryTurnDeg <= 45;
        }

        if (probeClean) {
          defects.push({
            kind: 'unwanted-break',
            pairIndex,
            severity: 2.5,
          });
          boundaryAssessments.push({
            pairIndex,
            eligible: true,
            linked: false,
            status: 'ambiguous',
            forcedLift,
            defectKinds: ['unwanted-break'],
          });
        } else if (forcedLift && probeViable) {
          // Forced lift suppressed a viable (non-defective) link: never call this a confident intentional lift
          boundaryAssessments.push({
            pairIndex,
            eligible: true,
            linked: false,
            status: 'ambiguous',
            forcedLift: true,
            defectKinds: [],
          });
        } else {
          intentionalLiftPairs.push(pairIndex);
          boundaryAssessments.push({
            pairIndex,
            eligible: true,
            linked: false,
            status: 'confident-lift',
            forcedLift,
            defectKinds: [],
          });
        }
      } else {
        intentionalLiftPairs.push(pairIndex);
        boundaryAssessments.push({
          pairIndex,
          eligible: true,
          linked: false,
          status: 'confident-lift',
          forcedLift,
          defectKinds: [],
        });
      }
      continue;
    }

    connectedPairs.push(pairIndex);
    const { defects: pairDefects, invadedCounter } = evaluateActiveLinkDefects({
      link,
      pairIndex,
      l,
      r,
      strength,
      leftIsOpenTail,
      rightIsOpenTail,
    });
    if (invadedCounter) invadedCounterCount++;
    for (const d of pairDefects) defects.push(d);

    const status: BoundaryLinkStatus =
      pairDefects.length === 0 &&
      link.cost <= 12.5 * strength &&
      link.exitTurnDeg <= 42 &&
      link.entryTurnDeg <= 42
        ? 'confident-link'
        : 'ambiguous';

    boundaryAssessments.push({
      pairIndex,
      eligible: true,
      linked: true,
      status,
      forcedLift: false,
      defectKinds: pairDefects.map((d) => d.kind),
    });
  }

  const totalSeverity = defects.reduce((acc, d) => acc + d.severity, 0);
  return {
    defects,
    totalSeverity: Number(totalSeverity.toFixed(3)),
    connectedPairs,
    intentionalLiftPairs,
    boundaryAssessments,
    intactCounterCount: Math.max(0, totalCounters - invadedCounterCount),
    invadedCounterCount,
    diagnosticProbeCalls,
    clean: defects.length === 0,
  };
}

/**
 * Shared per-boundary acceptance guard for route retry, Step 3D form swap, and interline swap (№17):
 * - Never increases enclosed counter invasion.
 * - Never accepts a new `unwanted-break` on ANY boundary (including the target boundary).
 * - Never drops a clean or initially-confident link on any boundary that lacked a fatal structural defect.
 * - Never introduces any new defect on an unaffected boundary (preserving earlier repairs).
 * - Requires strict improvement in total severity (or defect count at equal/lower severity) when `requireImprovement` is true.
 */
export function isQualityRepairAcceptanceSafe(params: {
  baseline: WordQualityInspection;
  incumbent: WordQualityInspection;
  candidate: WordQualityInspection;
  allowedModifiedPairs: ReadonlySet<number>;
  requireImprovement?: boolean;
  minSeverityGain?: number;
}): boolean {
  const {
    baseline,
    incumbent,
    candidate,
    allowedModifiedPairs,
    requireImprovement = true,
    minSeverityGain = 0.1,
  } = params;

  if (candidate.invadedCounterCount > incumbent.invadedCounterCount) return false;

  // 1. NEVER accept a new unwanted-break on ANY pair (even if totalSeverity would drop!)
  for (const d of candidate.defects) {
    if (d.kind === 'unwanted-break') {
      const alreadyBroken = incumbent.defects.some(
        (prev) => prev.pairIndex === d.pairIndex && prev.kind === 'unwanted-break'
      );
      if (!alreadyBroken) return false;
    }
  }

  // 2. Protect clean/confident links & preserve unaffected boundaries
  const pairCount = Math.min(incumbent.boundaryAssessments.length, candidate.boundaryAssessments.length);
  for (let p = 0; p < pairCount; p++) {
    const incB = incumbent.boundaryAssessments[p];
    const candB = candidate.boundaryAssessments[p];
    const baseB = baseline.boundaryAssessments[p];
    if (!incB.eligible) continue;

    const incHasFatal = incB.defectKinds.some((k) => FATAL_LINK_DEFECT_KINDS.has(k));

    // Never lose a clean/confident link when incumbent had no fatal structural defect on this seam
    if (incB.linked && !incHasFatal && !candB.linked) {
      if (incB.status === 'confident-link' || incB.defectKinds.length === 0 || baseB?.status === 'confident-link') {
        return false;
      }
    }

    // On pairs outside the explicitly targeted boundary set, never worsen or lose a prior repair
    if (!allowedModifiedPairs.has(p)) {
      if (incB.linked && !candB.linked && !incHasFatal) return false;
      for (const dk of candB.defectKinds) {
        if (!incB.defectKinds.includes(dk)) return false;
      }
      if (incB.defectKinds.length === 0 && candB.defectKinds.length > 0) return false;
    }
  }

  // 3. Never introduce a new defect on any unaffected pair
  for (const d of candidate.defects) {
    if (!allowedModifiedPairs.has(d.pairIndex)) {
      const existed = incumbent.defects.some(
        (prev) => prev.pairIndex === d.pairIndex && prev.kind === d.kind
      );
      if (!existed) return false;
    }
  }

  if (!requireImprovement) return true;

  return (
    candidate.totalSeverity < incumbent.totalSeverity - minSeverityGain ||
    (candidate.defects.length < incumbent.defects.length &&
      candidate.totalSeverity <= incumbent.totalSeverity)
  );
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

/**
 * Returns a copy of `overrides` preserving ONLY repairs on pairs outside `clearedPairs`
 * (e.g. when a form swap modifies `tokenIdx`, pairs not touching `tokenIdx` keep their repairs, №17).
 */
export function filterRouteOverridesExcludingPairs(
  overrides: RoutePlanOverrides | undefined,
  clearedPairs: ReadonlySet<number>
): RoutePlanOverrides | undefined {
  if (!overrides) return undefined;
  const excludedCandidatesByPair = new Map<number, Set<string>>();
  if (overrides.excludedCandidatesByPair) {
    for (const [k, set] of overrides.excludedCandidatesByPair.entries()) {
      if (!clearedPairs.has(k) && set.size > 0) {
        excludedCandidatesByPair.set(k, new Set(set));
      }
    }
  }
  const forcedLiftPairs = new Set<number>();
  if (overrides.forcedLiftPairs) {
    for (const k of overrides.forcedLiftPairs) {
      if (!clearedPairs.has(k)) forcedLiftPairs.add(k);
    }
  }
  const res = { excludedCandidatesByPair, forcedLiftPairs };
  return hasNonEmptyRouteOverrides(res) ? res : undefined;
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
  diagnosticProbeCalls: number;
  repaired: boolean;
}

/**
 * Bounded route-level quality repair (№15 Step 1, №17 protected decision & multi-defect progression):
 * - If the word is already clean, returns immediately without touching the route.
 * - For defective active bridges (spurious-bridge, stroke-collision, damaged-loop, closed-open-tail,
 *   protruding-stub), first excludes the offending candidate key to try the next valid anchor/curve,
 *   then tries a clean natural pen lift ONLY if it does NOT create an `unwanted-break` or drop a clean link.
 * - If the highest-severity defect cannot be fixed safely, marks that pair unresolvable and continues
 *   within `MAX_CHEAP_ROUTE_RETRIES = 4` so another independent defect in the word still gets repaired!
 */
export function repairWordRouteWithRollback(params: {
  placed: readonly CanonicalPlacedGlyph[];
  initialRoute: CanonicalPlannedRoute;
  cursiveJoin: number;
  openTailFlags?: readonly boolean[];
  initialOverrides?: RoutePlanOverrides;
  validateBounds?: (route: CanonicalPlannedRoute) => boolean;
}): RouteRepairOutcome {
  const { placed, initialRoute, cursiveJoin, openTailFlags, initialOverrides, validateBounds } = params;
  const inspectionBefore = inspectRoutedWordQuality({
    placed,
    route: initialRoute,
    cursiveJoin,
    openTailFlags,
    forcedLiftPairs: initialOverrides?.forcedLiftPairs,
  });

  if (inspectionBefore.clean || cursiveJoin <= 0.05) {
    return {
      route: initialRoute,
      overrides: hasNonEmptyRouteOverrides(initialOverrides) ? initialOverrides : undefined,
      inspectionBefore,
      inspectionAfter: inspectionBefore,
      routeRetryCount: 0,
      rolledBackAttempts: 0,
      diagnosticProbeCalls: inspectionBefore.diagnosticProbeCalls,
      repaired: false,
    };
  }

  let bestRoute = initialRoute;
  let bestInspection = inspectionBefore;
  let bestOverrides = cloneRouteOverrides(initialOverrides);
  let routeRetryCount = 0;
  let rolledBackAttempts = 0;
  let diagnosticProbeCalls = inspectionBefore.diagnosticProbeCalls;
  const unresolvablePairs = new Set<number>();

  while (!bestInspection.clean && routeRetryCount < MAX_CHEAP_ROUTE_RETRIES) {
    // Pick highest-severity actionable defect not yet marked unresolvable
    const sorted = bestInspection.defects
      .slice()
      .sort((a, b) => b.severity - a.severity || a.pairIndex - b.pairIndex);
    const target = sorted.find(
      (d) => d.kind !== 'unwanted-break' && !unresolvablePairs.has(d.pairIndex)
    );
    if (!target) break;

    const allowedPairs = new Set<number>([target.pairIndex]);
    let acceptedThisRound = false;

    // Attempt A: exclude offending candidateKey to try next valid anchor/curve
    if (
      target.candidateKey &&
      target.candidateKey !== 'lift' &&
      routeRetryCount < MAX_CHEAP_ROUTE_RETRIES
    ) {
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
        forcedLiftPairs: candOverrides.forcedLiftPairs,
      });
      diagnosticProbeCalls += candInsp.diagnosticProbeCalls;

      if (
        boundsOk &&
        isQualityRepairAcceptanceSafe({
          baseline: inspectionBefore,
          incumbent: bestInspection,
          candidate: candInsp,
          allowedModifiedPairs: allowedPairs,
        })
      ) {
        bestRoute = candRoute;
        bestInspection = candInsp;
        bestOverrides = candOverrides;
        acceptedThisRound = true;
      } else {
        rolledBackAttempts++;
      }
    }

    // Attempt B: if still defective on target pair and it has a fatal structural defect,
    // try clean natural pen lift on this pair (strictly blocked if it causes unwanted-break!)
    const targetHasFatal = bestInspection.defects.some(
      (d) => d.pairIndex === target.pairIndex && FATAL_LINK_DEFECT_KINDS.has(d.kind)
    );
    if (
      !acceptedThisRound &&
      targetHasFatal &&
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
        forcedLiftPairs: candOverrides.forcedLiftPairs,
      });
      diagnosticProbeCalls += candInsp.diagnosticProbeCalls;

      if (
        boundsOk &&
        isQualityRepairAcceptanceSafe({
          baseline: inspectionBefore,
          incumbent: bestInspection,
          candidate: candInsp,
          allowedModifiedPairs: allowedPairs,
        })
      ) {
        bestRoute = candRoute;
        bestInspection = candInsp;
        bestOverrides = candOverrides;
        acceptedThisRound = true;
      } else {
        rolledBackAttempts++;
      }
    }

    if (!acceptedThisRound) {
      // Do NOT abort the entire word! Mark this pair unresolvable and give remaining independent defects a chance.
      unresolvablePairs.add(target.pairIndex);
    }
  }

  return {
    route: bestRoute,
    overrides: hasNonEmptyRouteOverrides(bestOverrides) ? bestOverrides : undefined,
    inspectionBefore,
    inspectionAfter: bestInspection,
    routeRetryCount,
    rolledBackAttempts,
    diagnosticProbeCalls,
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
