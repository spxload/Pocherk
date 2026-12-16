export const SAMPLE_HANDWRITING_TRANSCRIPT = `Лекция по общей физике и основам термодинамики
Внутренняя энергия системы просто зависит от температуры
При постоянном объёме работа газа равна нулю
Для каждого процесса важен точный расчёт и вывод
Формула связи: 12 + 34 = 46, объём вещества 98%`;

/**
 * Generates a realistic synthetic photo of Russian cursive on checkered A5 paper
 * so the user can test the complete automatic cloning & extraction pipeline immediately in 1 click.
 */
export async function generateDemoHandwrittenPhotoDataUrl(): Promise<string> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready,
      new Promise<void>((r) => setTimeout(r, 350)),
    ]);
  }

  const width = 1280;
  const height = 740;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Slight realistic warm paper gradient (mimicking phone photo under desk lamp)
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, '#fbfaf6');
  grad.addColorStop(0.6, '#f6f4ee');
  grad.addColorStop(1, '#ece9e0');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Light cyan 5mm-style notebook grid
  const cell = 36;
  ctx.strokeStyle = 'rgba(130, 168, 210, 0.36)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  for (let y = 30; y < height; y += cell) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  for (let x = 28; x < width; x += cell) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  ctx.stroke();

  // Faint red margin line on right
  ctx.strokeStyle = 'rgba(220, 92, 108, 0.42)';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(width - 96, 0);
  ctx.lineTo(width - 96, height);
  ctx.stroke();

  // Natural blue ballpoint handwritten lines drawn word-by-word with authentic spacing
  const lines = SAMPLE_HANDWRITING_TRANSCRIPT.split('\n');
  ctx.fillStyle = '#1b3688';
  ctx.strokeStyle = 'rgba(27, 54, 136, 0.35)';
  ctx.lineWidth = 0.7;

  lines.forEach((line, idx) => {
    const y = 118 + idx * 112;
    const words = line.split(/\s+/).filter(Boolean);
    let cursorX = 68 + (idx % 2) * 6;
    ctx.font = '500 40px "Marck Script", Caveat, cursive';

    words.forEach((w, wIdx) => {
      ctx.save();
      ctx.translate(cursorX, y + ((wIdx % 3) - 1) * 1.4);
      ctx.rotate(((wIdx % 3) - 1) * 0.009);
      ctx.transform(1, 0, -0.15, 1, 0, 0);
      ctx.fillText(w, 0, 0);
      ctx.strokeText(w, 0.45, 0.35);
      ctx.restore();

      const wWidth = ctx.measureText(w).width;
      cursorX += wWidth + 24;
    });
  });

  return canvas.toDataURL('image/jpeg', 0.92);
}
