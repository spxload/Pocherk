export type GlyphPosition = 'any' | 'start' | 'mid' | 'end';

export type GlyphKind = 'char' | 'ligature' | 'word';

export interface GlyphSample {
  id: string;
  /** Lowercase or exact character / 2-3 char ligature / short whole word */
  text: string;
  kind: GlyphKind;
  position: GlyphPosition;
  /** Data URL of transparent PNG where alpha channel = ink density (0..255) and RGB = white/normalized ink */
  alphaPngDataUrl: string;
  width: number;
  height: number;
  /** Normalized vertical baseline position inside glyph image (0 = top, 1 = bottom, typical ~0.72) */
  baselineRatio: number;
  /** Measured x-height in source pixels for proportional scaling across characters */
  refXHeightPx: number;
  /** Optional left/right optical kerning adjustments as fraction of x-height */
  leftBearing?: number;
  rightBearing?: number;
  /** Optional pen strokes in quarter pixels, followed by opacity in each sample. */
  penPaths?: [number, number, number, number][][];
  sourcePageName?: string;
  createdAt: number;
}

export interface HandwritingStyleDNA {
  /** Slant in degrees: positive tilts right (e.g. +8°), negative tilts left */
  slantDeg: number;
  /** Base visual letter height in mm relative to line height (typical 3.0 - 4.4 mm) */
  xHeightMm: number;
  /** Horizontal width stretch multiplier (0.75 - 1.35) */
  widthScale: number;
  /** Extra letter spacing multiplier relative to xHeight (-0.15..+0.35) */
  letterSpacing: number;
  /** Word spacing multiplier relative to xHeight (0.55..1.45) */
  wordSpacing: number;
  /** Line tightness multiplier (0.85..1.25) */
  lineHeightMultiplier: number;
  /** Ink opacity / pen pressure intensity (0.55..1.0) */
  inkDensity: number;
  /** Natural stroke width multiplier for fallback/procedural strokes (0.7..1.45) */
  strokeWeight: number;
  /** Smooth baseline wave amplitude in mm (0..1.4) */
  baselineWaveMm: number;
  /** Per-word micro-tilt variation in degrees (0..2.2) */
  wordTiltJitterDeg: number;
  /** Hand fatigue intensity toward bottom of page (0..1) */
  fatigueAmount: number;
  /** Probability of subtle human cross-out correction per ~120 words (0..1) */
  mistakeRate: number;
  /** Cursive connection tendency between characters (0..1) */
  cursiveJoin: number;
  /** Dominant detected or selected pen ink hex color */
  inkColorHex: string;
  /** Fallback cursive font family used for characters not yet in extracted glyph bank */
  fallbackFontFamily: 'Caveat' | 'Marck Script' | 'Bad Script' | 'Neucha';
}

export interface VerificationIteration {
  iteration: number;
  similarityScore: number;
  critique: string;
  appliedAdjustments: string[];
  converged: boolean;
  previewDataUrl?: string;
}

export interface HandwritingBank {
  id: string;
  name: string;
  updatedAt: number;
  style: HandwritingStyleDNA;
  glyphs: GlyphSample[];
  useTrajectories?: boolean;
  sourceSampleNames: string[];
  lastSimilarityScore?: number;
  verificationHistory: VerificationIteration[];
}

export interface MatchedToken {
  text: string;
  glyph: GlyphSample | null;
  kind: GlyphKind;
  position: GlyphPosition;
}
