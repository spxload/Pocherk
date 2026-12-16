import {
  getPunchHoleSpec,
  type OutputSheetGeometry,
  type PaperCalibration,
  type PunchHoleSpec,
} from '../layout-engine/paperPresets';
import { getPageSideGeometry } from '../layout-engine/pageComposer';

export interface PaperRenderOptions {
  /** True when rendering for final print/PDF output; suppresses background if inkOnlyForPrint is enabled */
  forPrint: boolean;
  /** Pixels per millimeter (e.g. 5.2 for crisp screen preview, 9.45+ for 240+ DPI print) */
  pxPerMm: number;
  /** Optional bleed extension in mm outside the trim box (e.g. 3.0 mm when printing A5 on an A4 carrier sheet) */
  bleedMm?: number;
}

/**
 * Draws hole-punch guides or printable precision crosshair targets (⊕).
 * Can be called independently of inkOnlyForPrint so users can print punch marks even on blank sheets.
 */
export function drawPunchHoleMarks(
  ctx: CanvasRenderingContext2D,
  spec: PunchHoleSpec,
  pxPerMm: number,
  options: { forPrint: boolean; printPunchMarks: boolean }
): void {
  if (spec.preset === 'none' || spec.centers.length === 0) return;

  const { forPrint, printPunchMarks } = options;
  if (forPrint && !printPunchMarks) return;

  const radiusPx = (spec.diameterMm / 2) * pxPerMm;
  const crossArmPx = (spec.diameterMm / 2 + 1.8) * pxPerMm;

  ctx.save();
  for (const pt of spec.centers) {
    const cx = pt.xMm * pxPerMm;
    const cy = pt.yMm * pxPerMm;

    if (printPunchMarks) {
      // Printable precision target (⊕) — clean thin neutral gray so inkjet prints crisp alignment marks
      if (!forPrint) {
        ctx.beginPath();
        ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(226, 232, 240, 0.48)';
        ctx.fill();
      }

      // Outer punch diameter ring
      ctx.beginPath();
      ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
      ctx.strokeStyle = forPrint ? 'rgba(100, 116, 139, 0.72)' : 'rgba(71, 85, 105, 0.78)';
      ctx.lineWidth = Math.max(0.65, 0.16 * pxPerMm);
      ctx.stroke();

      // Precision crosshair arms
      ctx.beginPath();
      ctx.moveTo(cx - crossArmPx, cy);
      ctx.lineTo(cx + crossArmPx, cy);
      ctx.moveTo(cx, cy - crossArmPx);
      ctx.lineTo(cx, cy + crossArmPx);
      ctx.strokeStyle = forPrint ? 'rgba(71, 85, 105, 0.78)' : 'rgba(51, 65, 85, 0.85)';
      ctx.lineWidth = Math.max(0.6, 0.14 * pxPerMm);
      ctx.stroke();

      // Center pinpoint dot
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(0.9, 0.35 * pxPerMm), 0, Math.PI * 2);
      ctx.fillStyle = forPrint ? 'rgba(51, 65, 85, 0.88)' : 'rgba(15, 23, 42, 0.85)';
      ctx.fill();
    } else if (!forPrint) {
      // Screen-only pre-punched ring-sheet visual guide (does not print)
      ctx.beginPath();
      ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(226, 232, 240, 0.88)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.72)';
      ctx.lineWidth = Math.max(0.75, 0.2 * pxPerMm);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawNotebookPaper(
  ctx: CanvasRenderingContext2D,
  pageNumber: number,
  paper: PaperCalibration,
  options: PaperRenderOptions
): void {
  const { forPrint, pxPerMm, bleedMm = 0 } = options;
  const minXMm = -bleedMm;
  const minYMm = -bleedMm;
  const maxXMm = paper.widthMm + bleedMm;
  const maxYMm = paper.heightMm + bleedMm;

  const minXPx = minXMm * pxPerMm;
  const minYPx = minYMm * pxPerMm;
  const maxXPx = maxXMm * pxPerMm;
  const maxYPx = maxYMm * pxPerMm;
  const spanWPx = maxXPx - minXPx;
  const spanHPx = maxYPx - minYPx;

  const geo = getPageSideGeometry(pageNumber, paper);
  const punchSpec = getPunchHoleSpec(
    paper.punchHolePreset,
    paper.widthMm,
    paper.heightMm,
    geo.ringHolesOnLeft
  );

  ctx.save();

  // Clip cleanly to the bleed box so grid lines stop precisely at +bleedMm outside trim edges
  ctx.beginPath();
  ctx.rect(minXPx, minYPx, spanWPx, spanHPx);
  ctx.clip();

  // Base sheet fill — print output is ALWAYS pure #ffffff so inkjet printers never waste yellow/gray ink tinting white sheets!
  if (forPrint) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(minXPx, minYPx, spanWPx, spanHPx);
  } else {
    const warmth = paper.paperWarmth;
    const r = Math.round(255 - warmth * 6);
    const g = Math.round(255 - warmth * 7);
    const b = Math.round(255 - warmth * 14);
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fillRect(minXPx, minYPx, spanWPx, spanHPx);
  }

  // Ink-only mode on print skips grid & red margin, BUT still prints punch target marks if user enabled them
  if (forPrint && paper.inkOnlyForPrint) {
    drawPunchHoleMarks(ctx, punchSpec, pxPerMm, {
      forPrint: true,
      printPunchMarks: paper.printPunchMarks,
    });
    ctx.restore();
    return;
  }

  const isScreenPreviewOnly = !forPrint && paper.inkOnlyForPrint;

  // Grid, Lined, or Dotgrid — computed strictly by integer millimeter index (zero floating-point cumulative drift!)
  if (paper.pattern === 'grid') {
    const pitchMm = Math.max(4.0, paper.gridPitchMm);
    const startYMm = ((paper.marginTopMm % pitchMm) + pitchMm) % pitchMm;
    const anchorXMm = geo.redMarginXMm !== null ? geo.redMarginXMm : geo.leftMarginMm;
    const startXMm = ((anchorXMm % pitchMm) + pitchMm) % pitchMm;

    ctx.strokeStyle = isScreenPreviewOnly
      ? 'rgba(120, 152, 198, 0.34)'
      : forPrint
        ? 'rgba(116, 154, 198, 0.56)'
        : 'rgba(122, 158, 202, 0.48)';
    ctx.lineWidth = Math.max(0.55, 0.15 * pxPerMm);

    ctx.beginPath();
    const rowStart = Math.floor((minYMm - startYMm) / pitchMm);
    const rowEnd = Math.ceil((maxYMm - startYMm) / pitchMm);
    for (let i = rowStart; i <= rowEnd; i++) {
      const yMm = startYMm + i * pitchMm;
      if (yMm < minYMm - 0.05 || yMm > maxYMm + 0.05) continue;
      const py = forPrint ? yMm * pxPerMm : Math.round(yMm * pxPerMm) + 0.5;
      ctx.moveTo(minXPx, py);
      ctx.lineTo(maxXPx, py);
    }

    const colStart = Math.floor((minXMm - startXMm) / pitchMm);
    const colEnd = Math.ceil((maxXMm - startXMm) / pitchMm);
    for (let j = colStart; j <= colEnd; j++) {
      const xMm = startXMm + j * pitchMm;
      if (xMm < minXMm - 0.05 || xMm > maxXMm + 0.05) continue;
      const px = forPrint ? xMm * pxPerMm : Math.round(xMm * pxPerMm) + 0.5;
      ctx.moveTo(px, minYPx);
      ctx.lineTo(px, maxYPx);
    }
    ctx.stroke();
  } else if (paper.pattern === 'lined') {
    const pitchMm = Math.max(4.0, paper.gridPitchMm);
    const startYMm = paper.marginTopMm;
    const endYMm = maxYMm;

    ctx.strokeStyle = isScreenPreviewOnly
      ? 'rgba(118, 148, 192, 0.38)'
      : 'rgba(118, 152, 198, 0.55)';
    ctx.lineWidth = Math.max(0.65, 0.17 * pxPerMm);

    ctx.beginPath();
    const rowStart = Math.floor((minYMm - startYMm) / pitchMm);
    const rowEnd = Math.ceil((endYMm - startYMm) / pitchMm);
    for (let i = Math.max(0, rowStart); i <= rowEnd; i++) {
      const yMm = startYMm + i * pitchMm;
      if (yMm > paper.heightMm - paper.marginBottomMm + pitchMm && bleedMm === 0) break;
      const py = forPrint ? yMm * pxPerMm : Math.round(yMm * pxPerMm) + 0.5;
      ctx.moveTo(minXPx, py);
      ctx.lineTo(maxXPx, py);
    }
    ctx.stroke();
  } else if (paper.pattern === 'dotgrid') {
    const pitchMm = Math.max(4.0, paper.gridPitchMm);
    const startYMm = ((paper.marginTopMm % pitchMm) + pitchMm) % pitchMm;
    const startXMm = ((geo.leftMarginMm % pitchMm) + pitchMm) % pitchMm;
    ctx.fillStyle = 'rgba(120, 138, 168, 0.48)';
    const radius = Math.max(0.65, 0.17 * pxPerMm);
    const rowStart = Math.floor((minYMm - startYMm) / pitchMm);
    const rowEnd = Math.ceil((maxYMm - startYMm) / pitchMm);
    const colStart = Math.floor((minXMm - startXMm) / pitchMm);
    const colEnd = Math.ceil((maxXMm - startXMm) / pitchMm);
    for (let i = rowStart; i <= rowEnd; i++) {
      const py = (startYMm + i * pitchMm) * pxPerMm;
      for (let j = colStart; j <= colEnd; j++) {
        const px = (startXMm + j * pitchMm) * pxPerMm;
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Red vertical margin line (classic Russian notebook field — extends cleanly into top/bottom +bleedMm!)
  if (geo.redMarginXMm !== null) {
    const mx = forPrint
      ? geo.redMarginXMm * pxPerMm
      : Math.round(geo.redMarginXMm * pxPerMm) + 0.5;
    ctx.strokeStyle = isScreenPreviewOnly
      ? 'rgba(218, 86, 102, 0.45)'
      : 'rgba(214, 78, 96, 0.68)';
    ctx.lineWidth = Math.max(0.85, 0.24 * pxPerMm);
    ctx.beginPath();
    ctx.moveTo(mx, minYPx);
    ctx.lineTo(mx, maxYPx);
    ctx.stroke();
  }

  // Hole-punch marks (guide or printable ⊕ crosshair targets)
  drawPunchHoleMarks(ctx, punchSpec, pxPerMm, {
    forPrint,
    printPunchMarks: paper.printPunchMarks,
  });

  // Subtle screen-only bottom caption when ink-only mode is active on patterned sheets
  if (isScreenPreviewOnly && paper.pattern !== 'blank') {
    ctx.fillStyle = 'rgba(71, 85, 105, 0.45)';
    ctx.font = `${Math.max(8, Math.round(2.3 * pxPerMm))}px Manrope, sans-serif`;
    ctx.fillText(
      'Сетка только на экране · в печать идут только чернила',
      Math.round(6 * pxPerMm),
      Math.round((paper.heightMm - 3.2) * pxPerMm)
    );
  }

  ctx.restore();
}

/**
 * Draws crisp hairline print-shop crop marks around the centered A5 trim box on an A4 sheet.
 * Marks sit strictly outside the +3 mm bleed zone so they never touch the finished A5 page!
 */
export function drawA5CropMarksOnA4Carrier(
  ctx: CanvasRenderingContext2D,
  outGeo: OutputSheetGeometry,
  pageNumber: number,
  paper: PaperCalibration,
  pxPerMm: number,
  forPrint: boolean
): void {
  if (!outGeo.hasBleedCarrier) return;

  const x0 = outGeo.trimXMm * pxPerMm;
  const y0 = outGeo.trimYMm * pxPerMm;
  const x1 = (outGeo.trimXMm + outGeo.trimWidthMm) * pxPerMm;
  const y1 = (outGeo.trimYMm + outGeo.trimHeightMm) * pxPerMm;
  const gapPx = (outGeo.bleedMm + 1.2) * pxPerMm;
  const lenPx = 7.0 * pxPerMm;

  ctx.save();

  // Screen-only faint dashed trim guide showing exact 148x210 mm cut boundary vs +3mm bleed overhang
  if (!forPrint) {
    ctx.save();
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.28)';
    ctx.lineWidth = Math.max(0.7, 0.18 * pxPerMm);
    ctx.setLineDash([3 * pxPerMm, 2.2 * pxPerMm]);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }

  // 8 corner hairline crop marks strictly outside the bleed area (printed in both screen & PDF!)
  ctx.strokeStyle = forPrint ? 'rgba(30, 41, 59, 0.85)' : 'rgba(15, 23, 42, 0.78)';
  ctx.lineWidth = Math.max(0.75, 0.18 * pxPerMm);
  ctx.beginPath();

  // Top-left corner
  ctx.moveTo(x0 - gapPx - lenPx, y0);
  ctx.lineTo(x0 - gapPx, y0);
  ctx.moveTo(x0, y0 - gapPx - lenPx);
  ctx.lineTo(x0, y0 - gapPx);

  // Top-right corner
  ctx.moveTo(x1 + gapPx, y0);
  ctx.lineTo(x1 + gapPx + lenPx, y0);
  ctx.moveTo(x1, y0 - gapPx - lenPx);
  ctx.lineTo(x1, y0 - gapPx);

  // Bottom-left corner
  ctx.moveTo(x0 - gapPx - lenPx, y1);
  ctx.lineTo(x0 - gapPx, y1);
  ctx.moveTo(x0, y1 + gapPx);
  ctx.lineTo(x0, y1 + gapPx + lenPx);

  // Bottom-right corner
  ctx.moveTo(x1 + gapPx, y1);
  ctx.lineTo(x1 + gapPx + lenPx, y1);
  ctx.moveTo(x1, y1 + gapPx);
  ctx.lineTo(x1, y1 + gapPx + lenPx);

  ctx.stroke();

  // Subtle print-safe footer caption outside the trim box (gets cut off cleanly!)
  const sideLabel = pageNumber % 2 === 1 ? 'лицо' : 'оборот';
  ctx.fillStyle = forPrint ? 'rgba(71, 85, 105, 0.75)' : 'rgba(71, 85, 105, 0.7)';
  ctx.font = `500 ${Math.max(8, Math.round(2.5 * pxPerMm))}px "IBM Plex Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.fillText(
    `A5 (${paper.widthMm}×${paper.heightMm} мм) · вылет +${outGeo.bleedMm.toFixed(0)} мм · обрезка по уголкам · стр. ${pageNumber} (${sideLabel}) · масштаб 100% на A4`,
    (outGeo.sheetWidthMm / 2) * pxPerMm,
    (outGeo.trimYMm + outGeo.trimHeightMm + outGeo.bleedMm + 11.5) * pxPerMm
  );

  ctx.restore();
}
