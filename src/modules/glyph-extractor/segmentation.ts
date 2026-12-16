import type { GlyphPosition, GlyphSample } from '../handwriting-bank/types';
import {
  PRIORITY_RUSSIAN_LIGATURES,
  PRIORITY_WHOLE_WORDS,
} from '../handwriting-bank/defaultProfile';
import type { PreparedInkSurface } from './imagePrep';

export interface DetectedWordBox {
  text: string;
  /** Normalized 0..1000 [ymin, xmin, ymax, xmax] */
  bbox: [number, number, number, number];
}

export interface DetectedLineBox {
  text: string;
  bbox: [number, number, number, number];
  words: DetectedWordBox[];
}

const DESCENDERS = new Set('дзруфцщДЗРУФЦЩgjpqy');
const ASCENDERS = new Set('бвдфБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

function getCharRelativeWidth(ch: string): number {
  if ('iIl1!|.,:;\'"`'.includes(ch)) return 0.4;
  if ('жмшщюЖМШЩЮWM'.includes(ch)) return 1.48;
  if (/[А-ЯЁA-Z]/.test(ch)) return 1.2;
  return 1.0;
}

function estimateBaselineRatioForText(text: string): number {
  const chars = Array.from(text);
  const hasDesc = chars.some((c) => DESCENDERS.has(c));
  const hasAsc = chars.some((c) => ASCENDERS.has(c));
  if (hasDesc && hasAsc) return 0.68;
  if (hasDesc) return 0.58;
  if (hasAsc) return 0.88;
  return 0.82;
}

function cropAlphaSprite(
  surface: PreparedInkSurface,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): {
  dataUrl: string;
  width: number;
  height: number;
  tightLeft: number;
  tightRight: number;
  tightTop: number;
  tightBottom: number;
  inkPixels: number;
} | null {
  const cx0 = Math.max(0, Math.min(surface.width - 1, Math.floor(x0)));
  const cy0 = Math.max(0, Math.min(surface.height - 1, Math.floor(y0)));
  const cx1 = Math.max(cx0 + 1, Math.min(surface.width, Math.ceil(x1)));
  const cy1 = Math.max(cy0 + 1, Math.min(surface.height, Math.ceil(y1)));

  // Tighten box to actual ink pixels inside the candidate rectangle
  let minX = cx1;
  let minY = cy1;
  let maxX = cx0;
  let maxY = cy0;
  let inkPixels = 0;

  for (let y = cy0; y < cy1; y++) {
    const rowOff = y * surface.width;
    for (let x = cx0; x < cx1; x++) {
      if (surface.inkAlpha[rowOff + x] > 28) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        inkPixels++;
      }
    }
  }

  if (inkPixels < 14 || maxX - minX < 3 || maxY - minY < 4) {
    return null;
  }

  const pad = 2;
  const rx0 = Math.max(0, minX - pad);
  const ry0 = Math.max(0, minY - pad);
  const rx1 = Math.min(surface.width, maxX + pad + 1);
  const ry1 = Math.min(surface.height, maxY + pad + 1);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const canvas = document.createElement('canvas');
  canvas.width = rw;
  canvas.height = rh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.drawImage(surface.cleanedCanvas, rx0, ry0, rw, rh, 0, 0, rw, rh);
  return {
    dataUrl: canvas.toDataURL('image/png'),
    width: rw,
    height: rh,
    tightLeft: minX,
    tightRight: maxX + 1,
    tightTop: ry0,
    tightBottom: ry1,
    inkPixels,
  };
}

/**
 * Finds the lowest-ink vertical valley near an expected x-cut inside a word box.
 * This prevents slicing right through the vertical stem of a cursive letter!
 */
function findBestVerticalCut(
  surface: PreparedInkSurface,
  y0: number,
  y1: number,
  targetX: number,
  searchRadiusPx: number,
  minX: number,
  maxX: number
): number {
  const left = Math.max(minX, Math.round(targetX - searchRadiusPx));
  const right = Math.min(maxX, Math.round(targetX + searchRadiusPx));
  let bestX = Math.round(targetX);
  let bestScore = Number.POSITIVE_INFINITY;

  for (let x = left; x <= right; x++) {
    let colInk = 0;
    for (let y = y0; y < y1; y++) {
      colInk += surface.inkAlpha[y * surface.width + x];
    }
    // Mild distance penalty keeps cut anchored near proportional character boundary
    const distPenalty = Math.abs(x - targetX) * 28;
    const score = colInk + distPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestX = x;
    }
  }
  return bestX;
}

const WHOLE_WORD_SET = new Set(PRIORITY_WHOLE_WORDS);
const LIGATURE_SET = new Set(PRIORITY_RUSSIAN_LIGATURES);

/**
 * Automatically slices whole words, 2-3 char ligatures, and positional allographs
 * from detected word bounding boxes on an extracted alpha-ink surface.
 */
export function extractGlyphsFromDetectedLines(
  surface: PreparedInkSurface,
  lines: DetectedLineBox[],
  sourcePageName: string,
  maxPerKey = 4
): GlyphSample[] {
  const extracted: GlyphSample[] = [];
  const countByKey = new Map<string, number>();

  const canAdd = (key: string) => (countByKey.get(key) ?? 0) < maxPerKey;
  const register = (key: string, sample: GlyphSample) => {
    countByKey.set(key, (countByKey.get(key) ?? 0) + 1);
    extracted.push(sample);
  };

  // Estimate median x-height across all detected words
  const wordHeights: number[] = [];
  for (const line of lines) {
    for (const w of line.words) {
      const hPx = ((w.bbox[2] - w.bbox[0]) / 1000) * surface.height;
      if (hPx >= 10 && hPx <= 320) wordHeights.push(hPx);
    }
  }
  wordHeights.sort((a, b) => a - b);
  const medianWordH = wordHeights[Math.floor(wordHeights.length * 0.5)] || Math.round(surface.height * 0.032);
  const refXHeightPx = Math.max(12, Math.round(medianWordH * 0.58));

  let idCounter = 0;

  for (const line of lines) {
    for (const word of line.words) {
      const cleanWord = word.text.trim();
      if (!cleanWord) continue;

      const [ymin, xmin, ymax, xmax] = word.bbox;
      const wx0 = Math.round((xmin / 1000) * surface.width);
      const wy0 = Math.round((ymin / 1000) * surface.height);
      const wx1 = Math.round((xmax / 1000) * surface.width);
      const wy1 = Math.round((ymax / 1000) * surface.height);
      if (wx1 - wx0 < 6 || wy1 - wy0 < 8) continue;

      // Tighten word bounds to actual ink first
      const wordCrop = cropAlphaSprite(surface, wx0, wy0, wx1, wy1);
      if (!wordCrop) continue;

      // Estimate word baseline in image pixels (typically ~74% down the tightened word box)
      const wordBaselineY =
        wordCrop.tightTop + wordCrop.height * estimateBaselineRatioForText(cleanWord);

      // 1. Extract intact whole frequent short words (e.g. "что", "для", "при", "как", "это")
      const lowerWord = cleanWord.toLowerCase();
      const maxExpectedWholeWordW = medianWordH * (lowerWord.length * 0.95 + 0.75);
      if (
        WHOLE_WORD_SET.has(lowerWord) &&
        cleanWord === lowerWord &&
        wordCrop.width <= maxExpectedWholeWordW &&
        canAdd(`w:${lowerWord}`)
      ) {
        register(`w:${lowerWord}`, {
          id: `g-${Date.now()}-${idCounter++}`,
          text: lowerWord,
          kind: 'word',
          position: 'any',
          alphaPngDataUrl: wordCrop.dataUrl,
          width: wordCrop.width,
          height: wordCrop.height,
          baselineRatio: Math.max(
            0.35,
            Math.min(0.95, (wordBaselineY - wordCrop.tightTop) / Math.max(1, wordCrop.height))
          ),
          refXHeightPx,
          sourcePageName,
          createdAt: Date.now(),
        });
      }

      // Compute proportional character boundaries strictly across tightened ink span [tightLeft, tightRight]
      const chars = Array.from(cleanWord);
      const actualLeft = wordCrop.tightLeft;
      const actualRight = wordCrop.tightRight;
      const spanW = Math.max(4, actualRight - actualLeft);
      const avgCharW = spanW / Math.max(1, chars.length);

      // Guard against mis-aligned/noisy boxes corrupting the glyph bank (e.g. a whole word tagged as "=")
      if (avgCharW < 4 || avgCharW > medianWordH * 1.65) {
        continue;
      }

      const weights = chars.map(getCharRelativeWidth);
      const totalWeight = weights.reduce((s, v) => s + v, 0);
      const cuts: number[] = [actualLeft];

      let accum = 0;
      for (let i = 0; i < chars.length - 1; i++) {
        accum += weights[i];
        const expectedX = actualLeft + (accum / totalWeight) * spanW;
        const cutX = findBestVerticalCut(
          surface,
          wordCrop.tightTop,
          wordCrop.tightBottom,
          expectedX,
          Math.max(2, Math.round(avgCharW * 0.24)),
          cuts[cuts.length - 1] + 2,
          actualRight - 2
        );
        cuts.push(cutX);
      }
      cuts.push(actualRight);

      // 2. Extract 2- and 3-character priority Russian ligatures directly with intact cursive joins!
      for (let len = 3; len >= 2; len--) {
        for (let i = 0; i <= chars.length - len; i++) {
          const slice = chars.slice(i, i + len).join('');
          if (!LIGATURE_SET.has(slice)) continue;
          const pos: GlyphPosition =
            i === 0 ? 'start' : i + len === chars.length ? 'end' : 'mid';
          const key = `l:${slice}:${pos}`;
          if (!canAdd(key)) continue;

          const lx0 = cuts[i];
          const lx1 = cuts[i + len];
          const ligCrop = cropAlphaSprite(surface, lx0, wordCrop.tightTop, lx1, wordCrop.tightBottom);
          if (!ligCrop) continue;

          const relBaseline =
            (wordBaselineY - ligCrop.tightTop) / Math.max(1, ligCrop.height);
          register(key, {
            id: `g-${Date.now()}-${idCounter++}`,
            text: slice,
            kind: 'ligature',
            position: pos,
            alphaPngDataUrl: ligCrop.dataUrl,
            width: ligCrop.width,
            height: ligCrop.height,
            baselineRatio: Math.max(0.32, Math.min(0.95, relBaseline)),
            refXHeightPx,
            sourcePageName,
            createdAt: Date.now(),
          });
        }
      }

      // 3. Extract individual positional allographs (start / mid / end)
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (/\s/.test(ch)) continue;
        const pos: GlyphPosition =
          chars.length === 1 ? 'any' : i === 0 ? 'start' : i === chars.length - 1 ? 'end' : 'mid';
        const key = `c:${ch}:${pos}`;
        if (!canAdd(key)) continue;

        const cx0 = cuts[i];
        const cx1 = cuts[i + 1];
        const chCrop = cropAlphaSprite(surface, cx0, wordCrop.tightTop, cx1, wordCrop.tightBottom);
        if (!chCrop) continue;

        const relBaseline =
          (wordBaselineY - chCrop.tightTop) / Math.max(1, chCrop.height);
        register(key, {
          id: `g-${Date.now()}-${idCounter++}`,
          text: ch,
          kind: 'char',
          position: pos,
          alphaPngDataUrl: chCrop.dataUrl,
          width: chCrop.width,
          height: chCrop.height,
          baselineRatio: Math.max(0.32, Math.min(0.96, relBaseline)),
          refXHeightPx,
          sourcePageName,
          createdAt: Date.now(),
        });
      }
    }
  }

  return extracted;
}

/**
 * Pure client-side computer vision fallback when AI Vision is unavailable:
 * Finds horizontal text lines & words via ink projection profiles and maps them onto user-provided lines of text.
 */
export function detectLinesLocallyWithTextHint(
  surface: PreparedInkSurface,
  hintText: string
): DetectedLineBox[] {
  const hintLines = hintText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (hintLines.length === 0) return [];

  // Horizontal ink projection
  const rowCounts = new Int32Array(surface.height);
  for (let y = 0; y < surface.height; y++) {
    let sum = 0;
    const off = y * surface.width;
    for (let x = 0; x < surface.width; x++) {
      if (surface.inkAlpha[off + x] > 35) sum++;
    }
    rowCounts[y] = sum;
  }

  const threshold = Math.max(4, Math.round(surface.width * 0.005));
  const bands: Array<{ y0: number; y1: number }> = [];
  let inBand = false;
  let bandStart = 0;
  let emptyGap = 0;

  for (let y = 0; y < surface.height; y++) {
    if (rowCounts[y] >= threshold) {
      if (!inBand) {
        inBand = true;
        bandStart = y;
      }
      emptyGap = 0;
    } else if (inBand) {
      emptyGap++;
      if (emptyGap > Math.max(6, Math.round(surface.height * 0.008))) {
        const bandEnd = y - emptyGap;
        if (bandEnd - bandStart >= 10) {
          bands.push({ y0: bandStart, y1: bandEnd });
        }
        inBand = false;
      }
    }
  }
  if (inBand && surface.height - bandStart >= 10) {
    bands.push({ y0: bandStart, y1: surface.height - 1 });
  }

  const result: DetectedLineBox[] = [];
  const count = Math.min(bands.length, hintLines.length);

  for (let idx = 0; idx < count; idx++) {
    const band = bands[idx];
    const lineStr = hintLines[idx];
    const wordsText = lineStr.split(/\s+/).filter(Boolean);
    if (wordsText.length === 0) continue;

    // Vertical ink projection within band to find left/right edges and word gaps
    let minX = surface.width;
    let maxX = 0;
    const colCounts = new Int32Array(surface.width);
    for (let x = 0; x < surface.width; x++) {
      let c = 0;
      for (let y = band.y0; y <= band.y1; y++) {
        if (surface.inkAlpha[y * surface.width + x] > 35) c++;
      }
      colCounts[x] = c;
      if (c > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (maxX <= minX) continue;

    // Find ALL empty horizontal gaps between ink columns inside the line
    const emptyGaps: Array<{ start: number; end: number; width: number; center: number }> = [];
    let gapStart = -1;
    for (let x = minX; x <= maxX; x++) {
      if (colCounts[x] === 0) {
        if (gapStart === -1) gapStart = x;
      } else if (gapStart !== -1) {
        const gWidth = x - gapStart;
        if (gWidth >= 4) {
          emptyGaps.push({
            start: gapStart,
            end: x - 1,
            width: gWidth,
            center: (gapStart + x - 1) / 2,
          });
        }
        gapStart = -1;
      }
    }

    // Match each expected inter-word boundary to the strongest whitespace gap near its proportional X!
    // This prevents wide intra-word gaps after capital cursive letters (e.g. "В н", "Д л") from shifting words.
    const neededSplits = wordsText.length - 1;
    const words: DetectedWordBox[] = [];

    if (neededSplits === 0) {
      words.push({
        text: wordsText[0],
        bbox: [
          Math.round((band.y0 / surface.height) * 1000),
          Math.round((minX / surface.width) * 1000),
          Math.round((band.y1 / surface.height) * 1000),
          Math.round((maxX / surface.width) * 1000),
        ],
      });
    } else {
      const wordWeights = wordsText.map((w) =>
        Array.from(w).reduce((sum, ch) => sum + getCharRelativeWidth(ch), 0)
      );
      const spaceWeight = 1.35;
      const totalWeight =
        wordWeights.reduce((s, v) => s + v, 0) + neededSplits * spaceWeight;
      const lineSpan = Math.max(1, maxX - minX);

      const chosenSplits: Array<{ start: number; end: number }> = [];
      let accumW = 0;
      let prevSplitEnd = minX + 2;

      for (let s = 0; s < neededSplits; s++) {
        accumW += wordWeights[s];
        const expectedCenter =
          minX + ((accumW + spaceWeight * 0.5) / totalWeight) * lineSpan;
        accumW += spaceWeight;

        const searchRadius = Math.max(24, lineSpan * 0.11);
        let bestGap: (typeof emptyGaps)[number] | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;

        for (const g of emptyGaps) {
          if (g.start <= prevSplitEnd + 2) continue;
          const dist = Math.abs(g.center - expectedCenter);
          if (dist > searchRadius) continue;
          // Strongly reward wide real spaces close to expected proportional word boundary
          const score = g.width * 2.4 - dist * 0.45;
          if (score > bestScore) {
            bestScore = score;
            bestGap = g;
          }
        }

        if (bestGap) {
          chosenSplits.push({ start: bestGap.start, end: bestGap.end });
          prevSplitEnd = bestGap.end;
        } else {
          const fallbackX = Math.max(prevSplitEnd + 4, Math.round(expectedCenter));
          chosenSplits.push({ start: fallbackX, end: fallbackX });
          prevSplitEnd = fallbackX;
        }
      }

      let curX0 = minX;
      for (let w = 0; w < wordsText.length; w++) {
        const curX1 = w < chosenSplits.length ? chosenSplits[w].start - 1 : maxX;
        words.push({
          text: wordsText[w],
          bbox: [
            Math.round((band.y0 / surface.height) * 1000),
            Math.round((curX0 / surface.width) * 1000),
            Math.round((band.y1 / surface.height) * 1000),
            Math.round((Math.max(curX0 + 2, curX1) / surface.width) * 1000),
          ],
        });
        if (w < chosenSplits.length) {
          curX0 = chosenSplits[w].end + 1;
        }
      }
    }

    result.push({
      text: lineStr,
      bbox: [
        Math.round((band.y0 / surface.height) * 1000),
        Math.round((minX / surface.width) * 1000),
        Math.round((band.y1 / surface.height) * 1000),
        Math.round((maxX / surface.width) * 1000),
      ],
      words,
    });
  }

  return result;
}
