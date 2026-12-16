import type { HandwritingStyleDNA } from '../handwriting-bank/types';

/** Deterministic mulberry32 PRNG so a given seed always renders the exact same organic handwriting */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth 1D value noise in [-1, 1] for organic baseline drift ("snake") rather than robotic jitter */
export function smoothWaveNoise(x: number, seed: number): number {
  const hash = (n: number) => {
    const s = Math.sin(n * 127.1 + seed * 311.7) * 43758.5453123;
    return (s - Math.floor(s)) * 2 - 1;
  };
  const i = Math.floor(x);
  const f = x - i;
  // Smoothstep cubic interpolation
  const u = f * f * (3 - 2 * f);
  return hash(i) * (1 - u) + hash(i + 1) * u;
}

export interface LineHandDynamics {
  /** Progressive fatigue ratio 0 (top of page) -> 1 (bottom of page) */
  fatigueRatio: number;
  /** Slight line-level slope in degrees (-0.45..+0.45) */
  lineSlopeDeg: number;
  /** Left margin micro-jitter in mm (human doesn't start every line on exact same pixel!) */
  leftJitterMm: number;
  /** Slight right margin drift in mm */
  rightDriftMm: number;
  /** Effective slant for this line (grows slightly with fatigue) */
  effectiveSlantDeg: number;
  /** Effective horizontal stretch (widens slightly as hand speeds up toward bottom) */
  effectiveWidthScale: number;
  /** Seed for smooth baseline wave along this line */
  waveSeed: number;
}

export function computeLineDynamics(
  pageIndex: number,
  lineIndex: number,
  totalLinesOnPage: number,
  style: HandwritingStyleDNA,
  rng: () => number
): LineHandDynamics {
  const fatigueRatio = totalLinesOnPage > 1 ? lineIndex / (totalLinesOnPage - 1) : 0;
  const fatigue = style.fatigueAmount * fatigueRatio;

  const waveFactor = Math.min(1.5, style.baselineWaveMm);
  const lineSlopeDeg = (rng() - 0.5) * 0.55 * (0.4 + waveFactor);
  const leftJitterMm = (rng() - 0.45) * 1.4 * (0.5 + fatigue * 0.8);
  const rightDriftMm = (rng() - 0.5) * 3.8 * (0.6 + fatigue * 0.6);

  return {
    fatigueRatio,
    lineSlopeDeg,
    leftJitterMm,
    rightDriftMm,
    effectiveSlantDeg: style.slantDeg + fatigue * 1.6 + (rng() - 0.5) * 0.7,
    effectiveWidthScale: style.widthScale * (1 + fatigue * 0.045),
    waveSeed: (pageIndex + 1) * 97 + (lineIndex + 1) * 13,
  };
}

export interface WordHandDynamics {
  tiltDeg: number;
  baselineOffsetMm: number;
  scaleJitter: number;
  inkOpacity: number;
  /** Optional synthetic human slip-of-pen crossed out right before this word */
  crossedOutPrefix?: string;
}

export function computeWordDynamics(
  xProgress: number, // 0..1 across line
  word: string,
  line: LineHandDynamics,
  style: HandwritingStyleDNA,
  rng: () => number
): WordHandDynamics {
  const wave =
    smoothWaveNoise(xProgress * 3.4, line.waveSeed) * style.baselineWaveMm * (0.75 + line.fatigueRatio * 0.45);
  const tiltDeg = (rng() - 0.5) * 2 * style.wordTiltJitterDeg;
  const scaleJitter = 0.965 + rng() * 0.075;
  // Natural ballpoint pressure modulation across words
  const inkOpacity = Math.max(
    0.55,
    Math.min(1, style.inkDensity * (0.91 + rng() * 0.14 - line.fatigueRatio * 0.03))
  );

  // Subtle occasional crossed-out false start (e.g. wrote "пр-" then crossed out and wrote "процесс")
  let crossedOutPrefix: string | undefined;
  if (
    style.mistakeRate > 0.02 &&
    word.length >= 6 &&
    /^[а-яёА-ЯЁ]+$/.test(word) &&
    rng() < style.mistakeRate * 0.022
  ) {
    const cut = Math.min(3, Math.max(2, Math.floor(word.length * 0.35)));
    crossedOutPrefix = word.slice(0, cut);
  }

  return {
    tiltDeg,
    baselineOffsetMm: wave,
    scaleJitter,
    inkOpacity,
    crossedOutPrefix,
  };
}
