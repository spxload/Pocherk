export interface PreparedInkSurface {
  width: number;
  height: number;
  /** Ink intensity per pixel in [0..255]: 0 = pure paper/grid, 255 = deepest ink stroke */
  inkAlpha: Uint8ClampedArray;
  /** Dominant detected pen ink hex color sampled from deepest ink strokes */
  detectedInkHex: string;
  /** Clean preview data URL showing extracted ink on transparent background */
  cleanedCanvas: HTMLCanvasElement;
}

/**
 * Loads an image File or Data URL onto a normalized canvas (capped at maxDim px for fast processing).
 */
export async function loadImageToCanvas(
  source: File | string,
  maxDim = 1800
): Promise<{ canvas: HTMLCanvasElement; dataUrl: string; mimeType: string }> {
  const rawUrl =
    typeof source === 'string'
      ? source
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('Не удалось прочитать файл изображения.'));
          reader.readAsDataURL(source);
        });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Не удалось декодировать изображение.'));
    el.src = rawUrl;
  });

  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight, 1));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D недоступен.');
  ctx.drawImage(img, 0, 0, w, h);

  const mimeType = typeof source !== 'string' && source.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const dataUrl = canvas.toDataURL(mimeType, 0.9);
  return { canvas, dataUrl, mimeType };
}

/**
 * Removes uneven phone-camera paper lighting AND light notebook grid/ruled lines,
 * preserving every ink pixel's natural pen-pressure alpha (0..255).
 */
export function extractAlphaInkFromCanvas(sourceCanvas: HTMLCanvasElement): PreparedInkSurface {
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  const ctx = sourceCanvas.getContext('2d');
  if (!ctx) throw new Error('Canvas context unavailable');

  const srcData = ctx.getImageData(0, 0, width, height).data;
  const totalPixels = width * height;

  // 1. Estimate smooth local paper RGB via coarse 82nd-percentile background blocks (handles phone shadows + cream/yellow paper!)
  const gridStep = Math.max(16, Math.round(Math.min(width, height) / 28));
  const gw = Math.ceil(width / gridStep);
  const gh = Math.ceil(height / gridStep);
  const bgRGrid = new Float32Array(gw * gh);
  const bgGGrid = new Float32Array(gw * gh);
  const bgBGrid = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const rs: number[] = [];
      const gs: number[] = [];
      const bs: number[] = [];
      const y0 = gy * gridStep;
      const x0 = gx * gridStep;
      const y1 = Math.min(height, y0 + gridStep);
      const x1 = Math.min(width, x0 + gridStep);
      const stride = Math.max(1, Math.floor(gridStep / 6));
      for (let y = y0; y < y1; y += stride) {
        for (let x = x0; x < x1; x += stride) {
          const idx = (y * width + x) * 4;
          rs.push(srcData[idx]);
          gs.push(srcData[idx + 1]);
          bs.push(srcData[idx + 2]);
        }
      }
      rs.sort((a, b) => a - b);
      gs.sort((a, b) => a - b);
      bs.sort((a, b) => a - b);
      const p = Math.floor(rs.length * 0.82);
      bgRGrid[gy * gw + gx] = rs[p] ?? 240;
      bgGGrid[gy * gw + gx] = gs[p] ?? 240;
      bgBGrid[gy * gw + gx] = bs[p] ?? 240;
    }
  }

  // 2. Score each pixel using red-channel absorption + blue-shift relative to local paper (erases olive/gray/cyan notebook grids!)
  const inkScore = new Float32Array(totalPixels);
  const strongMask = new Uint8Array(totalPixels);
  const weakMask = new Uint8Array(totalPixels);

  for (let y = 0; y < height; y++) {
    const gy = Math.min(gh - 1, Math.floor(y / gridStep));
    for (let x = 0; x < width; x++) {
      const gx = Math.min(gw - 1, Math.floor(x / gridStep));
      const pIdx = y * width + x;
      const idx = pIdx * 4;
      const r = srcData[idx];
      const g = srcData[idx + 1];
      const b = srcData[idx + 2];

      const bgR = bgRGrid[gy * gw + gx];
      const bgG = bgGGrid[gy * gw + gx];
      const bgB = bgBGrid[gy * gw + gx];
      const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const darkness = bgLum - lum;

      // Suppress faint pinkish-red notebook margin line
      const isFaintRedMargin = r > g + 22 && r > b + 18 && darkness < 95;
      if (isFaintRedMargin) continue;

      const dR = Math.max(0, bgR - r);
      const dB = Math.max(0, bgB - b);
      // Blue/navy ballpoint ink absorbs red strongly while preserving relatively more blue than neutral gray/olive grid lines
      const blueShift = Math.max(0, dR - dB);
      const score = darkness * 0.65 + dR * 0.35 + blueShift * 0.55;

      inkScore[pIdx] = score;
      if (score >= 46 || darkness >= 52) {
        strongMask[pIdx] = 1;
        weakMask[pIdx] = 1;
      } else if (score >= 28 && (blueShift >= 8 || darkness >= 34)) {
        weakMask[pIdx] = 1;
      }
    }
  }

  // 3. Hysteresis flood-fill: keep weak stroke edges ONLY when connected to strong ink cores (eliminates standalone grid lines & specks)
  const kept = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let qHead = 0;
  let qTail = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (strongMask[i]) {
      kept[i] = 1;
      queue[qTail++] = i;
    }
  }
  while (qHead < qTail) {
    const cur = queue[qHead++];
    const cx = cur % width;
    const cy = (cur - cx) / width;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx;
        if (nx < 0 || nx >= width) continue;
        const ni = ny * width + nx;
        if (!kept[ni] && weakMask[ni]) {
          kept[ni] = 1;
          queue[qTail++] = ni;
        }
      }
    }
  }

  const inkAlpha = new Uint8ClampedArray(totalPixels);
  let inkRSum = 0;
  let inkGSum = 0;
  let inkBSum = 0;
  let inkWeightSum = 0;

  for (let i = 0; i < totalPixels; i++) {
    if (!kept[i]) continue;
    const normalized = Math.max(0, Math.min(1, (inkScore[i] - 24) / 72));
    const alpha = Math.round(Math.pow(normalized, 0.85) * 255);
    inkAlpha[i] = alpha;

    if (alpha > 155) {
      const idx = i * 4;
      inkRSum += srcData[idx] * alpha;
      inkGSum += srcData[idx + 1] * alpha;
      inkBSum += srcData[idx + 2] * alpha;
      inkWeightSum += alpha;
    }
  }

  let detectedInkHex = '#253152';
  if (inkWeightSum > 0) {
    const avgR = Math.max(10, Math.min(110, Math.round(inkRSum / inkWeightSum)));
    const avgG = Math.max(15, Math.min(125, Math.round(inkGSum / inkWeightSum)));
    const avgB = Math.max(20, Math.min(195, Math.round(inkBSum / inkWeightSum)));
    detectedInkHex = `#${avgR.toString(16).padStart(2, '0')}${avgG
      .toString(16)
      .padStart(2, '0')}${avgB.toString(16).padStart(2, '0')}`;
  }

  const cleanedCanvas = document.createElement('canvas');
  cleanedCanvas.width = width;
  cleanedCanvas.height = height;
  const outCtx = cleanedCanvas.getContext('2d');
  if (outCtx) {
    const outImg = outCtx.createImageData(width, height);
    for (let i = 0; i < totalPixels; i++) {
      const a = inkAlpha[i];
      if (a > 0) {
        outImg.data[i * 4] = 255;
        outImg.data[i * 4 + 1] = 255;
        outImg.data[i * 4 + 2] = 255;
        outImg.data[i * 4 + 3] = a;
      }
    }
    outCtx.putImageData(outImg, 0, 0);
  }

  return {
    width,
    height,
    inkAlpha,
    detectedInkHex,
    cleanedCanvas,
  };
}
