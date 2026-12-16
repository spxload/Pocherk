import { getPunchHoleSpec, type PaperCalibration } from '../layout-engine/paperPresets';
import { getPageSideGeometry } from '../layout-engine/pageComposer';
import { INK_SHADE_PRESETS } from './inkPalette';
import { drawPunchHoleMarks } from './paperRenderer';

export type CalibrationSheetKind = 'grid-alignment' | 'ink-shades' | 'missing-chars';

/**
 * Renders 1:1 millimeter calibration sheets for inkjet printers:
 * 1) grid-alignment: fine crosshairs & mm ruler to measure printer X/Y shift on a real notebook sheet
 * 2) ink-shades: 8 realistic blue/black ballpoint pen samples so user matches their physical pen 1:1
 * 3) missing-chars: natural Russian word list containing only letters missing from user's handwriting bank
 */
export function renderCalibrationSheetToCanvas(
  canvas: HTMLCanvasElement,
  kind: CalibrationSheetKind,
  paper: PaperCalibration,
  pxPerMm: number,
  missingWordsLines: string[] = []
): void {
  const widthPx = Math.round(paper.widthMm * pxPerMm);
  const heightPx = Math.round(paper.heightMm * pxPerMm);
  canvas.width = widthPx;
  canvas.height = heightPx;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, widthPx, heightPx);

  const mm = (v: number) => v * pxPerMm;

  if (kind === 'grid-alignment') {
    const geo = getPageSideGeometry(1, paper);
    const leftEdgeMm = geo.leftMarginMm;
    const rightEdgeMm = paper.widthMm - geo.rightMarginMm;

    ctx.save();
    ctx.translate(mm(paper.frontOffsetXMm), mm(paper.frontOffsetYMm));

    // Title block
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${Math.round(mm(3.9))}px Manrope, sans-serif`;
    ctx.fillText(
      `Калибровка клетки (${paper.paperFormat}, шаг ${paper.gridPitchMm.toFixed(2)} мм)`,
      mm(leftEdgeMm),
      mm(paper.marginTopMm - 4.2)
    );

    // Draw reference horizontal baselines every 2 cells with mm labels
    ctx.strokeStyle = 'rgba(29, 60, 142, 0.72)';
    ctx.lineWidth = Math.max(0.7, mm(0.22));
    ctx.font = `500 ${Math.round(mm(2.5))}px "IBM Plex Mono", monospace`;
    ctx.fillStyle = '#1d3c8e';

    const maxLines = Math.floor(
      (paper.heightMm - paper.marginTopMm - paper.marginBottomMm) / paper.lineStepMm
    );

    for (let i = 0; i <= maxLines; i += 2) {
      const y = mm(paper.marginTopMm + i * paper.lineStepMm);
      ctx.beginPath();
      ctx.moveTo(mm(leftEdgeMm), y);
      ctx.lineTo(mm(rightEdgeMm), y);
      ctx.stroke();

      ctx.fillText(
        `стр.${i + 1} (${(paper.marginTopMm + i * paper.lineStepMm).toFixed(1)} мм)`,
        mm(leftEdgeMm + 1.5),
        y - mm(0.9)
      );
    }

    // Corner precision crosshairs (+5mm ticks)
    const corners = [
      { x: leftEdgeMm, y: paper.marginTopMm, label: 'Верх-Лево', alignRight: false },
      { x: rightEdgeMm, y: paper.marginTopMm, label: 'Красное поле', alignRight: true },
      { x: leftEdgeMm, y: paper.marginTopMm + maxLines * paper.lineStepMm, label: 'Низ-Лево', alignRight: false },
    ];

    ctx.strokeStyle = '#dc2626';
    ctx.fillStyle = '#dc2626';
    ctx.lineWidth = Math.max(0.8, mm(0.26));

    for (const c of corners) {
      const cx = mm(c.x);
      const cy = mm(c.y);
      ctx.beginPath();
      ctx.moveTo(cx - mm(5), cy);
      ctx.lineTo(cx + mm(5), cy);
      ctx.moveTo(cx, cy - mm(5));
      ctx.lineTo(cx, cy + mm(5));
      ctx.stroke();

      // 1mm tick marks along crosshair arms
      for (let t = -4; t <= 4; t++) {
        if (t === 0) continue;
        ctx.beginPath();
        ctx.moveTo(cx + mm(t), cy - mm(0.9));
        ctx.lineTo(cx + mm(t), cy + mm(0.9));
        ctx.moveTo(cx - mm(0.9), cy + mm(t));
        ctx.lineTo(cx + mm(0.9), cy + mm(t));
        ctx.stroke();
      }
      ctx.save();
      ctx.textAlign = c.alignRight ? 'right' : 'left';
      ctx.fillText(c.label, c.alignRight ? cx - mm(1.8) : cx + mm(1.5), cy + mm(4.2));
      ctx.restore();
    }

    // Optional hole-punch alignment marks if enabled (placed cleanly in binding margin)
    if (paper.punchHolePreset !== 'none' && paper.printPunchMarks) {
      const punchSpec = getPunchHoleSpec(
        paper.punchHolePreset,
        paper.widthMm,
        paper.heightMm,
        true
      );
      drawPunchHoleMarks(ctx, punchSpec, pxPerMm, {
        forPrint: true,
        printPunchMarks: true,
      });
    }

    // Bottom instruction
    ctx.fillStyle = '#334155';
    ctx.font = `500 ${Math.round(mm(2.5))}px Manrope, sans-serif`;
    ctx.fillText(
      'Печатайте в масштабе 100%. Если линии ниже клеток на 1.5 мм — задайте сдвиг Y = -1.5 мм.',
      mm(leftEdgeMm),
      mm(paper.heightMm - 5.5)
    );
    ctx.restore();
    return;
  }

  if (kind === 'ink-shades') {
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${Math.round(mm(4.5))}px Manrope, sans-serif`;
    ctx.fillText(
      'Палитра оттенков пасты для струйного принтера',
      mm(12),
      mm(16)
    );
    ctx.fillStyle = '#475569';
    ctx.font = `400 ${Math.round(mm(2.9))}px Manrope, sans-serif`;
    ctx.fillText(
      'Проведите своей реальной ручкой справа от строк и выберите совпавший код (B1–K2):',
      mm(12),
      mm(22)
    );

    const rowHeight = Math.min(20, (paper.heightMm - 36) / INK_SHADE_PRESETS.length);

    INK_SHADE_PRESETS.forEach((shade, idx) => {
      const y = 32 + idx * rowHeight;
      ctx.fillStyle = shade.hex;
      ctx.font = `700 ${Math.round(mm(3.6))}px "IBM Plex Mono", monospace`;
      ctx.fillText(shade.code, mm(12), mm(y + 4));

      ctx.fillStyle = '#334155';
      ctx.font = `600 ${Math.round(mm(2.8))}px Manrope, sans-serif`;
      ctx.fillText(`${shade.name} (${shade.hex})`, mm(24), mm(y + 2));

      // Simulated pen stroke line + cursive sample phrase in this exact shade
      ctx.strokeStyle = shade.hex;
      ctx.lineWidth = mm(0.45);
      ctx.beginPath();
      ctx.moveTo(mm(24), mm(y + 6.5));
      ctx.lineTo(mm(paper.widthMm * 0.56), mm(y + 6.5));
      ctx.stroke();

      ctx.fillStyle = shade.hex;
      ctx.font = `400 ${Math.round(mm(5.4))}px Caveat, cursive`;
      ctx.fillText(
        'Конспект лекции по физике 12345',
        mm(24),
        mm(y + 12.2)
      );

      // Empty box on the right for the user's real pen stroke
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = mm(0.2);
      ctx.strokeRect(
        mm(paper.widthMm * 0.64),
        mm(y),
        mm(paper.widthMm * 0.28),
        mm(rowHeight - 4)
      );
      ctx.fillStyle = '#94a3b8';
      ctx.font = `400 ${Math.round(mm(2.2))}px Manrope, sans-serif`;
      ctx.fillText('проба вашей ручкой', mm(paper.widthMm * 0.66), mm(y + 3.5));
    });
    return;
  }

  // Missing characters natural words sheet
  ctx.fillStyle = '#0f172a';
  ctx.font = `700 ${Math.round(mm(4.3))}px Manrope, sans-serif`;
  ctx.fillText('Лист-добор недостающих букв и слогов', mm(12), mm(15));
  ctx.fillStyle = '#475569';
  ctx.font = `400 ${Math.round(mm(2.8))}px Manrope, sans-serif`;
  ctx.fillText(
    'Перепишите строки ниже своим обычным живым почерком на чистом листе и загрузите фото в «Мой почерк»:',
    mm(12),
    mm(21)
  );

  const lines =
    missingWordsLines.length > 0
      ? missingWordsLines
      : ['Все базовые русские буквы уже есть в вашем банке почерка!'];

  let curY = 33;
  for (const line of lines) {
    ctx.fillStyle = '#0f172a';
    ctx.font = `600 ${Math.round(mm(3.4))}px Manrope, sans-serif`;
    ctx.fillText(line, mm(12), mm(curY));

    // Light guide line underneath for natural writing
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.lineWidth = mm(0.2);
    ctx.beginPath();
    ctx.moveTo(mm(12), mm(curY + 9));
    ctx.lineTo(mm(paper.widthMm - 12), mm(curY + 9));
    ctx.stroke();

    curY += 16;
    if (curY > paper.heightMm - 16) break;
  }
}
