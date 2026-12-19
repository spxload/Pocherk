/**
 * Renders high-resolution visual instruction diagrams directly as PNGs
 * to be embedded inside Пробный_тестовый_лист.docx so users see drawn arrows,
 * "don't spin in a circle vs flip to other side" examples, and multi-sheet stack flow
 * straight on the printed sheet itself.
 */

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Не удалось сформировать изображение для пробного листа.'));
        return;
      }
      void blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)));
    }, 'image/png');
  });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawSheetIcon(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  options: {
    fill?: string;
    stroke?: string;
    dashed?: boolean;
    arrowDir?: 'up' | 'down';
    label: string;
    sublabel?: string;
    invertedText?: boolean;
  }
) {
  ctx.save();
  drawRoundedRect(ctx, x, y, w, h, 8);
  ctx.fillStyle = options.fill ?? '#FFFFFF';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = options.stroke ?? '#0F172A';
  if (options.dashed) ctx.setLineDash([7, 5]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Top/bottom orientation triangle
  const cx = x + w / 2;
  if (options.arrowDir === 'up') {
    ctx.fillStyle = options.stroke ?? '#1D4ED8';
    ctx.beginPath();
    ctx.moveTo(cx, y + 10);
    ctx.lineTo(cx - 11, y + 26);
    ctx.lineTo(cx + 11, y + 26);
    ctx.closePath();
    ctx.fill();
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ВЕРХ', cx, y + 43);
  } else if (options.arrowDir === 'down') {
    ctx.fillStyle = options.stroke ?? '#B45309';
    ctx.beginPath();
    ctx.moveTo(cx, y + h - 10);
    ctx.lineTo(cx - 11, y + h - 26);
    ctx.lineTo(cx + 11, y + h - 26);
    ctx.closePath();
    ctx.fill();
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ВЕРХ ВНИЗ', cx, y + h - 32);
  }

  // Main side number / text
  ctx.save();
  ctx.translate(cx, y + h / 2 + 12);
  if (options.invertedText) ctx.rotate(Math.PI);
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 28px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(options.label, 0, 0);
  ctx.restore();

  if (options.sublabel) {
    ctx.fillStyle = '#475569';
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(options.sublabel, cx, y + h - 12);
  }
  ctx.restore();
}

export async function createCalibrationFrontDiagramPng(): Promise<Uint8Array> {
  const width = 1120;
  const height = 680;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new Uint8Array();

  // White background + outer print-boundary check frame
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = '#0F172A';
  ctx.lineWidth = 3;
  ctx.strokeRect(8, 8, width - 16, height - 16);

  // Header bar inside drawing with fixed-coordinate ▲ alignment ticks (matches Side 2 1:1 through paper)
  ctx.fillStyle = '#EFF6FF';
  ctx.fillRect(20, 20, width - 40, 56);
  ctx.strokeStyle = '#1D4ED8';
  ctx.lineWidth = 2;
  ctx.strokeRect(20, 20, width - 40, 56);

  for (const ax of [46, width - 46]) {
    ctx.fillStyle = '#1D4ED8';
    ctx.beginPath();
    ctx.moveTo(ax, 30);
    ctx.lineTo(ax - 12, 54);
    ctx.lineTo(ax + 12, 54);
    ctx.closePath();
    ctx.fill();
  }

  ctx.fillStyle = '#1E3A8A';
  ctx.font = 'bold 21px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('КАК ПЕРЕВЕРНУТЬ ЛИСТ И ВСЮ ПАЧКУ ПОСЛЕ 1-ГО ПРОХОДА', width / 2, 55);

  // 3 Comparison Cards: Don't spin in circle vs Flip Long Edge vs Flip Short Edge
  const cardY = 94;
  const cardH = 306;
  const cardW = 342;
  const gap = 27;

  // --- CARD 1: DON'T SPIN IN A CIRCLE ---
  const c1x = 20;
  drawRoundedRect(ctx, c1x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#FEF2F2';
  ctx.fill();
  ctx.strokeStyle = '#DC2626';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#991B1B';
  ctx.font = 'bold 19px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('✗  НЕ ПО КРУГУ НА СТОЛЕ!', c1x + cardW / 2, cardY + 32);

  drawSheetIcon(ctx, c1x + 36, cardY + 56, 94, 134, {
    fill: '#FFFFFF',
    stroke: '#475569',
    arrowDir: 'up',
    label: '1',
    sublabel: 'Текст',
  });
  drawSheetIcon(ctx, c1x + 212, cardY + 56, 94, 134, {
    fill: '#FEE2E2',
    stroke: '#DC2626',
    arrowDir: 'down',
    label: '1',
    sublabel: 'Та же!',
    invertedText: true,
  });

  // Circular flat spin arrow with red cross
  ctx.strokeStyle = '#DC2626';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(c1x + cardW / 2, cardY + 123, 28, Math.PI * 0.9, Math.PI * 2.1);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(c1x + cardW / 2 - 14, cardY + 109);
  ctx.lineTo(c1x + cardW / 2 + 14, cardY + 137);
  ctx.moveTo(c1x + cardW / 2 + 14, cardY + 109);
  ctx.lineTo(c1x + cardW / 2 - 14, cardY + 137);
  ctx.stroke();

  ctx.fillStyle = '#7F1D1D';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Та же сторона осталась сверху!', c1x + cardW / 2, cardY + 224);
  ctx.font = '15px sans-serif';
  ctx.fillText('2-й проход напечатается прямо', c1x + cardW / 2, cardY + 250);
  ctx.fillText('поверх текста 1-й стороны.', c1x + cardW / 2, cardY + 272);

  // --- CARD 2: FLIP TO OTHER SIDE LIKE A BOOK (RECOMMENDED) ---
  const c2x = c1x + cardW + gap;
  drawRoundedRect(ctx, c2x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#F0FDF4';
  ctx.fill();
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 19px sans-serif';
  ctx.fillText('✓  НА ЧИСТУЮ СТОРОНУ (КНИГА)', c2x + cardW / 2, cardY + 32);

  drawSheetIcon(ctx, c2x + 30, cardY + 56, 94, 134, {
    fill: '#FFFFFF',
    stroke: '#1D4ED8',
    arrowDir: 'up',
    label: '1',
    sublabel: 'Лицо',
  });
  drawSheetIcon(ctx, c2x + 218, cardY + 56, 94, 134, {
    fill: '#FFFBEB',
    stroke: '#15803D',
    dashed: true,
    arrowDir: 'up',
    label: '?',
    sublabel: 'Чистая!',
  });

  // Left-to-right page-turn arrow
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(c2x + 132, cardY + 118);
  ctx.quadraticCurveTo(c2x + cardW / 2, cardY + 78, c2x + 210, cardY + 118);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(c2x + 196, cardY + 118);
  ctx.lineTo(c2x + 212, cardY + 120);
  ctx.lineTo(c2x + 206, cardY + 104);
  ctx.stroke();

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('Слева → направо', c2x + cardW / 2, cardY + 150);
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Переверните на ДРУГУЮ сторону', c2x + cardW / 2, cardY + 224);
  ctx.font = '15px sans-serif';
  ctx.fillText('Стрелка ВЕРХ остаётся сверху.', c2x + cardW / 2, cardY + 250);
  ctx.fillText('Так работает «Длинный край».', c2x + cardW / 2, cardY + 272);

  // --- CARD 3: FLIP TOP-TO-BOTTOM (SHORT EDGE) ---
  const c3x = c2x + cardW + gap;
  drawRoundedRect(ctx, c3x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#FFFBEB';
  ctx.fill();
  ctx.strokeStyle = '#B45309';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#78350F';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('↕  ЧЕРЕЗ ВЕРХ НА ОБОРОТ', c3x + cardW / 2, cardY + 32);

  drawSheetIcon(ctx, c3x + 28, cardY + 54, 92, 130, {
    fill: '#FFFFFF',
    stroke: '#1D4ED8',
    arrowDir: 'up',
    label: '1',
    sublabel: 'Лицо',
  });
  drawSheetIcon(ctx, c3x + 222, cardY + 54, 92, 130, {
    fill: '#FEF3C7',
    stroke: '#B45309',
    dashed: true,
    arrowDir: 'down',
    label: '?',
    sublabel: 'Чистая!',
  });

  // Top-to-bottom flip arc cleanly between mini-sheets
  ctx.strokeStyle = '#B45309';
  ctx.lineWidth = 4.2;
  ctx.beginPath();
  ctx.moveTo(c3x + 150, cardY + 80);
  ctx.bezierCurveTo(c3x + 190, cardY + 92, c3x + 190, cardY + 142, c3x + 150, cardY + 154);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(c3x + 162, cardY + 144);
  ctx.lineTo(c3x + 148, cardY + 155);
  ctx.lineTo(c3x + 164, cardY + 160);
  ctx.stroke();

  ctx.fillStyle = '#78350F';
  ctx.font = 'bold 14px sans-serif';
  ctx.fillText('Сверху ↓ вниз', c3x + cardW / 2, cardY + 202);
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Для лотков с подачей через верх', c3x + cardW / 2, cardY + 228);
  ctx.font = '15px sans-serif';
  ctx.fillText('Если оборот вышел вверх ногами —', c3x + cardW / 2, cardY + 253);
  ctx.fillText('включите в программе «Поворот 180°».', c3x + cardW / 2, cardY + 275);

  // --- BOTTOM SECTION: READY EXAMPLE FOR A WHOLE MULTI-PAGE STACK ---
  const botY = 418;
  const botH = 242;
  drawRoundedRect(ctx, 20, botY, width - 40, botH, 12);
  ctx.fillStyle = '#F8FAFC';
  ctx.fill();
  ctx.strokeStyle = '#64748B';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 19px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    'ГОТОВЫЙ ПРИМЕР ДЛЯ ПАЧКИ (5–6 СТР. = 3 ЛИСТА): ВСТАВЛЯТЬ ВСЮ СТОПКУ РАЗОМ!',
    42,
    botY + 34
  );

  // Stack 1 (Pass 1 output)
  const s1x = 46;
  const s1y = botY + 56;
  for (let i = 2; i >= 0; i--) {
    drawRoundedRect(ctx, s1x + i * 10, s1y + i * 10, 185, 114, 8);
    ctx.fillStyle = i === 0 ? '#FFFFFF' : '#E2E8F0';
    ctx.fill();
    ctx.strokeStyle = i === 0 ? '#1D4ED8' : '#64748B';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }
  ctx.fillStyle = '#1E3A8A';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('1. Вышла вся пачка:', s1x + 14, s1y + 30);
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('Л1 (стр.1) → Л2 (стр.3)', s1x + 14, s1y + 58);
  ctx.fillText('→ Л3 (стр.5 сверху)', s1x + 14, s1y + 82);

  // Big Arrow: Take ALL sheets together
  ctx.strokeStyle = '#1D4ED8';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(272, botY + 122);
  ctx.lineTo(436, botY + 122);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(418, botY + 110);
  ctx.lineTo(438, botY + 122);
  ctx.lineTo(418, botY + 134);
  ctx.stroke();

  ctx.fillStyle = '#1D4ED8';
  ctx.font = 'bold 16px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Берёте ВСЮ стопку', 354, botY + 96);
  ctx.fillText('НЕ по 1 листу!', 354, botY + 152);

  // Stack 2 (Insert back into tray once)
  const s2x = 458;
  const s2y = botY + 56;
  for (let i = 2; i >= 0; i--) {
    drawRoundedRect(ctx, s2x + i * 10, s2y + i * 10, 206, 114, 8);
    ctx.fillStyle = i === 0 ? '#FFFBEB' : '#FDE68A';
    ctx.fill();
    ctx.strokeStyle = '#B45309';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }
  ctx.fillStyle = '#92400E';
  ctx.font = 'bold 16px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('2. На чистую сторону:', s2x + 14, s2y + 30);
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('Один раз всю пачку', s2x + 14, s2y + 58);
  ctx.fillText('вставить в лоток', s2x + 14, s2y + 82);

  // Final Result Box
  const resX = 702;
  const resY = botY + 56;
  drawRoundedRect(ctx, resX, resY, 376, 134, 10);
  ctx.fillStyle = '#ECFDF5';
  ctx.fill();
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('3. Результат Прохода 2 (авто):', resX + 16, resY + 30);
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('• Лист 3 (стр.5) → оборот ПУСТО (или стр.6)', resX + 16, resY + 60);
  ctx.fillText('• Лист 2 (стр.3) → оборот стр.4', resX + 16, resY + 86);
  ctx.fillText('• Лист 1 (стр.1) → оборот стр.2', resX + 16, resY + 112);

  ctx.fillStyle = '#334155';
  ctx.font = 'bold 15px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(
    'Вывод: после 1-го и 2-го листа НИЧЕГО вынимать не надо — дождитесь всей стопки и вставьте её целиком!',
    width / 2,
    botY + 220
  );

  return canvasToPngBytes(canvas);
}

export async function createCalibrationBackDiagramPng(): Promise<Uint8Array> {
  const width = 1120;
  const height = 500;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new Uint8Array();

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = '#0F172A';
  ctx.lineWidth = 3;
  ctx.strokeRect(8, 8, width - 16, height - 16);

  // Header bar with identical fixed-coordinate ▲ alignment ticks as Side 1
  ctx.fillStyle = '#ECFDF5';
  ctx.fillRect(20, 20, width - 40, 56);
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 2;
  ctx.strokeRect(20, 20, width - 40, 56);

  for (const ax of [46, width - 46]) {
    ctx.fillStyle = '#15803D';
    ctx.beginPath();
    ctx.moveTo(ax, 30);
    ctx.lineTo(ax - 12, 54);
    ctx.lineTo(ax + 12, 54);
    ctx.closePath();
    ctx.fill();
  }

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 20px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('ГОТОВЫЙ ПРИМЕР: ПРОВЕРЬТЕ ЭТОТ ЛИСТ НА ПРОСВЕТ ПОСЛЕ 2-ГО ПРОХОДА', width / 2, 55);

  const cardY = 92;
  const cardH = 382;
  const cardW = 342;
  const gap = 27;

  // Card 1: Correct alignment
  const c1x = 20;
  drawRoundedRect(ctx, c1x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#F0FDF4';
  ctx.fill();
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 19px sans-serif';
  ctx.fillText('✓  ВСЁ СОВПАЛО ИДЕАЛЬНО', c1x + cardW / 2, cardY + 34);

  drawSheetIcon(ctx, c1x + 36, cardY + 62, 112, 162, {
    fill: '#FFFFFF',
    stroke: '#1D4ED8',
    arrowDir: 'up',
    label: '1',
    sublabel: 'Лицо',
  });
  drawSheetIcon(ctx, c1x + 192, cardY + 62, 112, 162, {
    fill: '#FFFFFF',
    stroke: '#15803D',
    arrowDir: 'up',
    label: '2',
    sublabel: 'Оборот',
  });

  ctx.fillStyle = '#14532D';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Стрелки ВЕРХ на 1 и 2 стороне', c1x + cardW / 2, cardY + 266);
  ctx.font = '15px sans-serif';
  ctx.fillText('смотрят в ОДНУ сторону, текст', c1x + cardW / 2, cardY + 292);
  ctx.fillText('читается прямо, рамки не срезаны.', c1x + cardW / 2, cardY + 314);
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('→ Сохраните профиль принтера!', c1x + cardW / 2, cardY + 348);

  // Card 2: Upside down
  const c2x = c1x + cardW + gap;
  drawRoundedRect(ctx, c2x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#FFFBEB';
  ctx.fill();
  ctx.strokeStyle = '#B45309';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#78350F';
  ctx.font = 'bold 19px sans-serif';
  ctx.fillText('⟳  ОБОРОТ ВВЕРХ НОГАМИ', c2x + cardW / 2, cardY + 34);

  drawSheetIcon(ctx, c2x + 36, cardY + 62, 112, 162, {
    fill: '#FFFFFF',
    stroke: '#1D4ED8',
    arrowDir: 'up',
    label: '1',
    sublabel: 'Лицо',
  });
  drawSheetIcon(ctx, c2x + 192, cardY + 62, 112, 162, {
    fill: '#FEF3C7',
    stroke: '#B45309',
    arrowDir: 'down',
    label: '2',
    sublabel: 'Перевёрнут',
    invertedText: true,
  });

  ctx.fillStyle = '#78350F';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Если заголовок «Сторона 2»', c2x + cardW / 2, cardY + 266);
  ctx.fillText('оказался снизу и вверх ногами:', c2x + cardW / 2, cardY + 290);
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('→ Нажмите «Вверх ногами (180°)»', c2x + cardW / 2, cardY + 332);
  ctx.font = '15px sans-serif';
  ctx.fillText('(и переключите край на короткий)', c2x + cardW / 2, cardY + 356);

  // Card 3: Printed on same side
  const c3x = c2x + cardW + gap;
  drawRoundedRect(ctx, c3x, cardY, cardW, cardH, 12);
  ctx.fillStyle = '#FEF2F2';
  ctx.fill();
  ctx.strokeStyle = '#DC2626';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#991B1B';
  ctx.font = 'bold 19px sans-serif';
  ctx.fillText('✗  НАПЕЧАТАЛО ПОВЕРХ 1-Й', c3x + cardW / 2, cardY + 34);

  drawSheetIcon(ctx, c3x + 115, cardY + 62, 112, 162, {
    fill: '#FEE2E2',
    stroke: '#DC2626',
    arrowDir: 'up',
    label: '1 + 2',
    sublabel: 'Наложено!',
  });

  ctx.fillStyle = '#7F1D1D';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('Значит лист вставили в лоток', c3x + cardW / 2, cardY + 266);
  ctx.fillText('той же стороной (или по кругу).', c3x + cardW / 2, cardY + 290);
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('→ Вставьте чистой стороной туда,', c3x + cardW / 2, cardY + 332);
  ctx.fillText('где была печать при 1-м проходе.', c3x + cardW / 2, cardY + 356);

  return canvasToPngBytes(canvas);
}
