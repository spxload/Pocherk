import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download, RotateCcw, CircleDot } from 'lucide-react';
import type { HandwritingBank } from '../handwriting-bank/types';
import {
  CORE_DIGITS_AND_PUNCT,
  CORE_RUSSIAN_LOWERCASE,
  CORE_RUSSIAN_UPPERCASE,
} from '../handwriting-bank/defaultProfile';
import { computeBankCoverage } from '../handwriting-bank/ligatureMatcher';
import {
  PAPER_PRESETS,
  PUNCH_HOLE_PRESETS,
  getPaperPreset,
  type PaperCalibration,
  type PunchHolePreset,
} from '../layout-engine/paperPresets';
import { INK_SHADE_PRESETS } from '../ink-renderer/inkPalette';
import {
  renderCalibrationSheetToCanvas,
  type CalibrationSheetKind,
} from '../ink-renderer/calibrationRenderer';
import { exportCalibrationSheetToPdfBytes } from '../ink-renderer/handwritingPdfExporter';
import { buildMissingCharsNaturalLines } from '../glyph-extractor/missingCharsSheet';
import { createPdfArtifact, triggerPdfAnchorDownload } from '../../utils/pdfExporter';

import type { CompareEngineMode } from '../handwriting-bank/compareSlot';

interface PaperCalibrationViewProps {
  paper: PaperCalibration;
  onChangePaper: (next: PaperCalibration) => void;
  bank: HandwritingBank;
  compareMode?: CompareEngineMode;
  onSelectInkHex: (hex: string) => void;
}

export const PaperCalibrationView: React.FC<PaperCalibrationViewProps> = ({
  paper,
  onChangePaper,
  bank,
  compareMode,
  onSelectInkHex,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [sheetKind, setSheetKind] = useState<CalibrationSheetKind>('grid-alignment');
  const [isExporting, setIsExporting] = useState(false);

  const coverage = useMemo(
    () =>
      computeBankCoverage(
        bank.glyphs,
        CORE_RUSSIAN_LOWERCASE,
        CORE_RUSSIAN_UPPERCASE,
        CORE_DIGITS_AND_PUNCT
      ),
    [bank.glyphs]
  );

  const missingLines = useMemo(
    () =>
      buildMissingCharsNaturalLines(
        coverage.lowercaseMissing,
        coverage.uppercaseMissing,
        coverage.digitsMissing
      ),
    [coverage]
  );

  const compatiblePunchPresets = useMemo(
    () =>
      PUNCH_HOLE_PRESETS.filter(
        (item) => item.format === 'ANY' || item.format === paper.paperFormat
      ),
    [paper.paperFormat]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    renderCalibrationSheetToCanvas(canvas, sheetKind, paper, 4.6, missingLines);
  }, [sheetKind, paper, missingLines]);

  const handleDownloadCalibrationPdf = async () => {
    setIsExporting(true);
    try {
      const bytes = await exportCalibrationSheetToPdfBytes(sheetKind, paper, missingLines);
      const nameMap: Record<CalibrationSheetKind, string> = {
        'grid-alignment': `kalibrovka_kletki_${paper.paperFormat}.pdf`,
        'ink-shades': `palitra_pasty_${paper.paperFormat}.pdf`,
        'missing-chars': `list_dobor_bukv_${paper.paperFormat}.pdf`,
      };
      const artifact = createPdfArtifact(bytes, nameMap[sheetKind]);
      triggerPdfAnchorDownload(artifact.url, artifact.fileName);
      setTimeout(() => URL.revokeObjectURL(artifact.url), 60_000);
    } finally {
      setIsExporting(false);
    }
  };

  const patchPaper = (patch: Partial<PaperCalibration>) => {
    onChangePaper({ ...paper, ...patch });
  };

  const handleSelectPunchPreset = (presetId: PunchHolePreset) => {
    if (presetId === 'none') {
      patchPaper({
        punchHolePreset: 'none',
        printPunchMarks: false,
        showRingHoles: false,
      });
    } else {
      patchPaper({
        punchHolePreset: presetId,
        printPunchMarks: true,
        showRingHoles: true,
      });
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden lock-pan-y bg-[#f3f5f8] pb-20 lg:pb-8">
      <div className="max-w-[1220px] mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-[440px_minmax(0,1fr)] gap-6 items-start">
        {/* Left: Paper Formats, 5mm Grid Printing, Hole-Punch Marks & Inkjet Calibration */}
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-6">
          <div className="space-y-1">
            <h1 className="text-lg font-bold text-slate-900">
              Бумага, клетка 5 мм и метки дырокола
            </h1>
            <p className="text-xs text-slate-500">
              Печатайте текст прямо с ровной клеткой 5.0 мм на чистой белой бумаге A5/A4 или
              только чернилами на готовых тетрадных и блочных листах.
            </p>
          </div>

          {/* Paper Preset Picker */}
          <div className="space-y-2">
            <div className="text-xs font-bold text-slate-900">Тип листа</div>
            <div className="grid grid-cols-1 gap-1.5">
              {PAPER_PRESETS.map((preset) => {
                const active = paper.presetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => onChangePaper(getPaperPreset(preset.id))}
                    className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-colors cursor-pointer ${
                      active
                        ? 'border-blue-700 bg-blue-50/70'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-900">{preset.title}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">{preset.subtitle}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Clear 2-option Print Grid Mode Selector */}
          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="text-xs font-bold text-slate-900">Печать клетки на принтере</div>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() =>
                  patchPaper({
                    inkOnlyForPrint: false,
                    pattern: paper.pattern === 'blank' ? 'grid' : paper.pattern,
                  })
                }
                className={`px-2.5 py-2 rounded-lg text-xs font-semibold text-center transition-colors cursor-pointer ${
                  !paper.inkOnlyForPrint && paper.pattern !== 'blank'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Белая бумага · с клеткой
              </button>
              <button
                type="button"
                onClick={() => patchPaper({ inkOnlyForPrint: true })}
                className={`px-2.5 py-2 rounded-lg text-xs font-semibold text-center transition-colors cursor-pointer ${
                  paper.inkOnlyForPrint
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Готовая тетрадь · только чернила
              </button>
            </div>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              При печати PDF выбирайте масштаб <strong>100% (Реальный размер)</strong> — тогда
              ширина каждой клетки будет строго <strong>{paper.gridPitchMm.toFixed(2)} мм</strong>{' '}
              на всём листе без накопления погрешности.
            </p>

            <div className="space-y-2 pt-1">
              {paper.paperFormat === 'A5' && (
                <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(paper.printA5OnA4WithBleed)}
                    onChange={(e) =>
                      patchPaper({
                        printA5OnA4WithBleed: e.target.checked,
                        bleedMm: paper.bleedMm ?? 3.0,
                        inkOnlyForPrint: e.target.checked ? false : paper.inkOnlyForPrint,
                        pattern:
                          e.target.checked && paper.pattern === 'blank' ? 'grid' : paper.pattern,
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 accent-blue-700"
                  />
                  <span>
                    <strong className="text-slate-900">
                      Вылет клетки +3 мм на листе A4 под обрезку
                    </strong>{' '}
                    — центрирует A5 на обычном A4, продлевает клетки и красное поле на +3 мм за
                    края и ставит метки реза (никаких белых рамок!).
                  </span>
                </label>
              )}

              <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={paper.showRedMargin}
                  onChange={(e) => patchPaper({ showRedMargin: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 accent-blue-700"
                />
                <span>
                  <strong className="text-slate-900">Красное поле тетради</strong> — вертикальная
                  линия полей (зеркалится на обороте).
                </span>
              </label>

              <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={paper.mirrorMargins}
                  onChange={(e) => patchPaper({ mirrorMargins: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 accent-blue-700"
                />
                <span>
                  <strong className="text-slate-900">Зеркальные поля (лицо / оборот)</strong> —
                  красное поле и метки дырокола зеркалятся на чётных страницах.
                </span>
              </label>
            </div>
          </div>

          {/* Dedicated Hole-Punch Target Marks Section */}
          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-900">
                <CircleDot className="w-3.5 h-3.5 text-blue-700" />
                <span>Метки под прокол дыроколом ({paper.paperFormat})</span>
              </span>
            </div>

            <div className="grid grid-cols-1 gap-1.5">
              {compatiblePunchPresets.map((item) => {
                const active = paper.punchHolePreset === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectPunchPreset(item.id)}
                    className={`w-full text-left px-3 py-2 rounded-xl border transition-colors cursor-pointer ${
                      active
                        ? 'border-blue-700 bg-blue-50/70'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-900">{item.title}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">{item.subtitle}</div>
                  </button>
                );
              })}
            </div>

            {paper.punchHolePreset !== 'none' && (
              <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={paper.printPunchMarks}
                  onChange={(e) => patchPaper({ printPunchMarks: e.target.checked })}
                  className="mt-0.5 rounded border-slate-300 accent-blue-700"
                />
                <span>
                  <strong className="text-slate-900">Печатать метки прокола на бумаге (⊕)</strong>{' '}
                  — тонкие прицелы по ГОСТ/ISO со стороны переплёта; отступ текста и таблиц
                  автоматически защищён (≥ 19 мм).
                </span>
              </label>
            )}
          </div>

          {/* Exact Millimeter Geometry */}
          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-900">Точные миллиметры тетради</span>
              <button
                type="button"
                onClick={() => onChangePaper(getPaperPreset(paper.presetId))}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Сбросить</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Шаг клетки (мм)</span>
                <input
                  type="number"
                  step={0.05}
                  min={4.5}
                  max={10.0}
                  value={paper.gridPitchMm}
                  onChange={(e) =>
                    patchPaper({ gridPitchMm: Math.max(4.5, Number(e.target.value) || 5.0) })
                  }
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Шаг текста (мм)</span>
                <input
                  type="number"
                  step={0.25}
                  min={4.5}
                  max={12.0}
                  value={paper.lineStepMm}
                  onChange={(e) =>
                    patchPaper({ lineStepMm: Math.max(4.5, Number(e.target.value) || 5.0) })
                  }
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Верхнее поле (мм)</span>
                <input
                  type="number"
                  step={0.5}
                  min={4}
                  max={40}
                  value={paper.marginTopMm}
                  onChange={(e) =>
                    patchPaper({ marginTopMm: Math.max(4, Number(e.target.value) || 15) })
                  }
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Поле переплёта/колец (мм)</span>
                <input
                  type="number"
                  step={0.5}
                  min={4}
                  max={35}
                  value={paper.marginInnerMm}
                  onChange={(e) =>
                    patchPaper({ marginInnerMm: Math.max(4, Number(e.target.value) || 10) })
                  }
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>
            </div>
          </div>

          {/* Printer X/Y Calibration Offsets */}
          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="text-xs font-bold text-slate-900">
              Компенсация сдвига лотка принтера (мм)
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Лицо X (влево/вправо)</span>
                <input
                  type="number"
                  step={0.25}
                  min={-8}
                  max={8}
                  value={paper.frontOffsetXMm}
                  onChange={(e) => patchPaper({ frontOffsetXMm: Number(e.target.value) || 0 })}
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Лицо Y (вверх/вниз)</span>
                <input
                  type="number"
                  step={0.25}
                  min={-8}
                  max={8}
                  value={paper.frontOffsetYMm}
                  onChange={(e) => patchPaper({ frontOffsetYMm: Number(e.target.value) || 0 })}
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Оборот X</span>
                <input
                  type="number"
                  step={0.25}
                  min={-8}
                  max={8}
                  value={paper.backOffsetXMm}
                  onChange={(e) => patchPaper({ backOffsetXMm: Number(e.target.value) || 0 })}
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-600">Оборот Y</span>
                <input
                  type="number"
                  step={0.25}
                  min={-8}
                  max={8}
                  value={paper.backOffsetYMm}
                  onChange={(e) => patchPaper({ backOffsetYMm: Number(e.target.value) || 0 })}
                  className="w-full min-h-[36px] rounded-lg border border-slate-200 px-2.5 text-xs font-mono-tabular text-slate-900"
                />
              </label>
            </div>
          </div>

          {/* Inkjet Ballpoint Shade Picker */}
          <div className="border-t border-slate-200 pt-4 space-y-2.5">
            <div className="space-y-0.5">
              <div className="text-xs font-bold text-slate-900">
                Выбранный оттенок пасты (B1–K2)
              </div>
              <p
                className="text-[11px] text-slate-600"
                data-testid="calibration-target-bank"
              >
                Изменяется основной банк A/B: «{bank.name}»
                {compareMode === 'codex-only'
                  ? ' · отдельный банк C настраивается в «Конспекте»'
                  : ''}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {INK_SHADE_PRESETS.map((shade) => {
                const active = bank.style.inkColorHex.toLowerCase() === shade.hex.toLowerCase();
                return (
                  <button
                    key={shade.id}
                    type="button"
                    onClick={() => onSelectInkHex(shade.hex)}
                    className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer ${
                      active
                        ? 'border-slate-900 bg-slate-100'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <span
                      className="w-4 h-4 rounded-full shrink-0 border border-black/15"
                      style={{ backgroundColor: shade.hex }}
                    />
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold text-slate-900 truncate">
                        {shade.code} · {shade.name}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right: Printable 1:1 mm Calibration Test Sheets */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  ['grid-alignment', 'Попадание в клетку'],
                  ['ink-shades', '8 оттенков пасты'],
                  ['missing-chars', 'Лист-добор букв'],
                ] as const
              ).map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setSheetKind(kind)}
                  className={`px-2.5 sm:px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    sheetKind === kind
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={isExporting}
              onClick={() => void handleDownloadCalibrationPdf()}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isExporting ? 'Сборка…' : 'Скачать тест-лист PDF'}</span>
            </button>
          </div>

          <div className="bg-[#eceff4] rounded-xl p-3 sm:p-6 flex justify-center select-none">
            <div className="w-full max-w-[540px] bg-white border border-slate-300 shadow-sm rounded-sm overflow-hidden">
              <canvas
                ref={canvasRef}
                data-testid="calibration-sheet-canvas"
                className="w-full h-auto block pointer-events-none"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
