import React from 'react';
import { RotateCw, ArrowDownUp, Maximize2, Check } from 'lucide-react';
import type { DuplexPlan, DuplexSettings, PageSettings } from '../types/print';
import { formatPageGroupLabel, formatRussianPlural } from '../utils/duplexPlanner';

export type TroubleshootFixType = 'flip-180' | 'toggle-tray-order' | 'safe-margins';

interface FlipGuideDiagramProps {
  duplexSettings: DuplexSettings;
  pageSettings?: PageSettings;
  plan?: DuplexPlan;
  lastOddLabel: string | null;
  needsRemoveLastSheetReminder: boolean;
  isCalibration?: boolean;
  onApplyTroubleshoot?: (fix: TroubleshootFixType) => void;
}

export const FlipGuideDiagram: React.FC<FlipGuideDiagramProps> = ({
  duplexSettings,
  pageSettings,
  plan,
  lastOddLabel,
  needsRemoveLastSheetReminder,
  isCalibration = false,
  onApplyTroubleshoot,
}) => {
  const isLongEdge = duplexSettings.flipEdge === 'long-edge';
  const isReverse = duplexSettings.trayOrder === 'face-up-reverse';
  const totalSheets = plan?.totalSheets ?? 1;

  const formatSheetsWord = (count: number) =>
    formatRussianPlural(count, ['лист', 'листа', 'листов']);

  const formatSheetsGenitive = (count: number) =>
    formatRussianPlural(count, ['листа', 'листов', 'листов']);

  // Build concrete sequence preview for the active document (first 4 sheets)
  const previewPass1 = plan?.pass1Slots
    .slice(0, 4)
    .map((s) => `Л${s.sheetNumber} (стр. ${formatPageGroupLabel(s.pageNumbers)})`)
    .join(' → ');
  const previewPass2 = plan?.pass2Slots
    .slice(0, 4)
    .map((s) =>
      s.pageNumbers === null
        ? `Л${s.sheetNumber} (пусто)`
        : `Л${s.sheetNumber} (стр. ${formatPageGroupLabel(s.pageNumbers)})`
    )
    .join(' → ');

  return (
    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:p-5 space-y-4">
      {/* Visual SVG: Whole stack flip & tray insertion */}
      <div className="bg-white rounded-xl border border-slate-200 p-3.5 sm:p-4">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="shrink-0 mx-auto sm:mx-0">
            <svg
              width="256"
              height="126"
              viewBox="0 0 256 126"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              className="w-full max-w-[264px] h-auto"
              aria-label="Схема переворота всей стопки бумаги и вставки в лоток"
            >
              {/* Left: Stack from Pass 1 */}
              <text x="48" y="12" textAnchor="middle" fill="#475569" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
                1. ВЫШЛА СТОПКА
              </text>
              <rect x="22" y="25" width="56" height="72" rx="4" fill="#E2E8F0" stroke="#CBD5E1" />
              <rect x="19" y="22" width="56" height="72" rx="4" fill="#F1F5F9" stroke="#94A3B8" />
              <rect x="16" y="19" width="56" height="72" rx="4" fill="#FFFFFF" stroke="#1D4ED8" strokeWidth="1.6" />
              {/* Top edge arrow on front */}
              <path d="M38 29 L44 23 L50 29" stroke="#1D4ED8" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              <text x="44" y="39" textAnchor="middle" fill="#1D4ED8" fontSize="8" fontWeight="700" fontFamily="sans-serif">
                ВЕРХ
              </text>
              <line x1="25" y1="48" x2="63" y2="48" stroke="#64748B" strokeWidth="2" strokeLinecap="round" />
              <line x1="25" y1="55" x2="57" y2="55" stroke="#94A3B8" strokeWidth="2" strokeLinecap="round" />
              <line x1="25" y1="62" x2="60" y2="62" stroke="#94A3B8" strokeWidth="2" strokeLinecap="round" />
              <text x="44" y="81" textAnchor="middle" fill="#1E293B" fontSize="8" fontWeight="700" fontFamily="sans-serif">
                Л1 · Л2 · Л3
              </text>
              <text x="48" y="112" textAnchor="middle" fill="#64748B" fontSize="8.5" fontFamily="sans-serif">
                Не перемешивать
              </text>

              {/* Flip arrow in center */}
              {isLongEdge ? (
                <>
                  <path
                    d="M92 55 C106 36, 134 36, 148 55"
                    stroke="#B45309"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    fill="none"
                  />
                  <path
                    d="M143 54 L149 56 L149 49"
                    stroke="#B45309"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <text x="120" y="33" textAnchor="middle" fill="#B45309" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
                    Как книгу
                  </text>
                  <text x="120" y="72" textAnchor="middle" fill="#B45309" fontSize="8" fontFamily="sans-serif">
                    слева → направо
                  </text>
                </>
              ) : (
                <>
                  <path
                    d="M120 35 C138 43, 138 69, 120 77"
                    stroke="#B45309"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    fill="none"
                  />
                  <path
                    d="M124 72 L119 78 L126 80"
                    stroke="#B45309"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <text x="120" y="28" textAnchor="middle" fill="#B45309" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
                    Сверху ↓ вниз
                  </text>
                  <text x="120" y="91" textAnchor="middle" fill="#B45309" fontSize="8" fontFamily="sans-serif">
                    короткий край
                  </text>
                </>
              )}

              {/* Right: Insert into tray */}
              <text x="200" y="12" textAnchor="middle" fill="#475569" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
                2. В ЛОТОК (ВСЯ ПАЧКА)
              </text>
              {/* Tray rollers indicator */}
              <rect x="160" y="18" width="80" height="10" rx="3" fill="#334155" />
              <text x="200" y="25.5" textAnchor="middle" fill="#FFFFFF" fontSize="6.8" fontWeight="700" fontFamily="sans-serif">
                ЛОТОК ПРИНТЕРА
              </text>
              <rect x="176" y="34" width="54" height="62" rx="4" fill="#E2E8F0" stroke="#CBD5E1" />
              <rect x="173" y="31" width="54" height="62" rx="4" fill="#FDE68A" stroke="#D97706" />
              <rect x="170" y="28" width="54" height="62" rx="4" fill="#FFFBEB" stroke="#B45309" strokeWidth="1.6" strokeDasharray="3 2" />
              {isLongEdge ? (
                <>
                  <path d="M191 40 L197 34 L203 40" stroke="#B45309" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  <text x="197" y="50" textAnchor="middle" fill="#92400E" fontSize="8" fontWeight="700" fontFamily="sans-serif">
                    ВЕРХ
                  </text>
                </>
              ) : (
                <>
                  <path d="M191 75 L197 81 L203 75" stroke="#B45309" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  <text x="197" y="70" textAnchor="middle" fill="#92400E" fontSize="7.5" fontWeight="700" fontFamily="sans-serif">
                    ВЕРХ ВНИЗ
                  </text>
                </>
              )}
              <text x="197" y="61" textAnchor="middle" fill="#B45309" fontSize="8.5" fontWeight="700" fontFamily="sans-serif">
                Чистая
              </text>
              <text x="200" y="112" textAnchor="middle" fill="#64748B" fontSize="8.5" fontFamily="sans-serif">
                {isReverse ? 'Сверху последний лист' : 'Сверху 1-й лист'}
              </text>
            </svg>
          </div>

          <div className="space-y-2 text-xs text-slate-700 leading-relaxed flex-1">
            <p className="font-semibold text-slate-900 text-xs sm:text-sm">
              Как правильно переложить стопку перед Проходом 2:
            </p>
            <ol className="list-decimal list-inside space-y-1.5">
              <li>
                <strong>Дождитесь печати всех {totalSheets} {formatSheetsGenitive(totalSheets)}</strong>{' '}
                Прохода 1. Не вытаскивайте и не подкладывайте листы по одному!
              </li>
              {needsRemoveLastSheetReminder && lastOddLabel !== null && (
                <li className="text-amber-900 font-medium">
                  Отложите в сторону последний лист (стр. {lastOddLabel}) — он уже готов, а всю остальную стопку вставьте целиком за 1 раз.
                </li>
              )}
              <li>
                <strong>Переверните на другую (чистую) сторону — НЕ крутите по кругу на столе!</strong>{' '}
                {isLongEdge
                  ? 'Переверните всю стопку целиком слева направо (как перелистывают страницу книги): край ▲ ВЕРХ остаётся сверху.'
                  : 'Переверните всю стопку целиком сверху вниз (вокруг короткого края). Текст Прохода 2 уже развёрнут на 180°, чтобы совпасть с лицом.'}
              </li>
              <li>
                Вставьте всю пачку в лоток тем же краем вглубь.{' '}
                {isReverse
                  ? 'Сверху оказался последний лист — принтер сам напечатает оборот с конца к началу на каждый лист.'
                  : 'Принтер сам напечатает оборот в прямом порядке от первого листа к последнему.'}
              </li>
            </ol>
          </div>
        </div>
      </div>

      {/* Concrete multi-sheet example: directly answers "what happens after sheet 2 and for odd pages?" */}
      <div className="rounded-xl border border-blue-200/80 bg-blue-50/70 p-3.5 text-xs text-slate-800 space-y-2">
        <p className="font-semibold text-blue-950">
          {totalSheets > 1
            ? `Готовый пример для вашего документа (${totalSheets} ${formatSheetsWord(totalSheets)} — вставляете всю пачку целиком):`
            : 'Как это работает на длинном документе (пример 5 или 7 страниц — вставляете всю пачку разом):'}
        </p>

        {totalSheets > 1 && previewPass1 && previewPass2 ? (
          <div className="space-y-1.5 font-mono-tabular text-[11px] leading-relaxed">
            <p>
              <span className="font-semibold text-blue-800">Проход 1 (все подряд):</span>{' '}
              {previewPass1}
              {plan && plan.pass1Slots.length > 4 ? ' → …' : ''}
            </p>
            <p>
              <span className="font-semibold text-amber-800">Проход 2 (всю пачку вставили 1 раз):</span>{' '}
              {previewPass2}
              {plan && plan.pass2Slots.length > 4 ? ' → …' : ''}
            </p>
            <p className="font-sans text-[11px] text-slate-700 pt-0.5">
              {plan?.hasOddTrailingSheet
                ? `У документа нечётное число сторон (последняя стр. ${plan.lastOddLabel} без оборота) — но вам НЕ нужно печатать по 1 листу! Вставьте всю пачку сразу: последний лист пройдёт пустым${needsRemoveLastSheetReminder ? ' (вы отложили его заранее)' : ''}, а остальные ${totalSheets - 1} ${formatSheetsWord(totalSheets - 1)} получат свои обороты автоматически.`
                : `После 1-го и 2-го листа ничего поправлять не нужно — вставьте всю пачку целиком, и принтер сам напечатает оборот на все ${totalSheets} ${formatSheetsWord(totalSheets)}.`}
            </p>
          </div>
        ) : (
          <div className="space-y-1 text-[11px] leading-relaxed text-slate-700">
            <p>
              <strong>1. Проход 1:</strong> принтер печатает все нечётные стороны подряд: Лист 1 (стр. 1), Лист 2 (стр. 3), Лист 3 (стр. 5) — вся пачка собирается в лотке.
            </p>
            <p>
              <strong>2. Одно движение для всей пачки:</strong> берёте все 3 листа разом (по одному вставлять НЕ нужно!) и переворачиваете <strong>на чистую сторону</strong> обратно в лоток.
            </p>
            <p>
              <strong>3. Проход 2:</strong>{' '}
              {isReverse
                ? 'если страниц нечётное число (например, 5 стр.), верхний Лист 3 программа сама пропустит пустым, а на Лист 2 и Лист 1 автоматически напечатает стр. 4 и стр. 2!'
                : 'принтер сам напечатает оборот в прямом порядке (стр. 2 на Л1, стр. 4 на Л2, а Л3 останется с чистым оборотом).'}
            </p>
          </div>
        )}
      </div>

      {/* Interactive troubleshooter for calibration or quick adjustment */}
      {onApplyTroubleshoot && (
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2.5">
          <p className="text-xs font-semibold text-slate-900">
            {isCalibration
              ? 'Проверка пробного листа — если оборот вышел не так:'
              : 'Быстрая корректировка, если тест на обороте не совпал:'}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => onApplyTroubleshoot('flip-180')}
              className={`min-h-[44px] flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                duplexSettings.rotateEven180
                  ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                  : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 font-medium'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <RotateCw className="w-3.5 h-3.5 shrink-0" />
                <span>Оборот вверх ногами</span>
              </span>
              {duplexSettings.rotateEven180 && <Check className="w-3.5 h-3.5 shrink-0 text-blue-700" />}
            </button>

            <button
              type="button"
              onClick={() => onApplyTroubleshoot('toggle-tray-order')}
              className="min-h-[44px] flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-left text-xs font-medium transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <ArrowDownUp className="w-3.5 h-3.5 shrink-0" />
                <span>Порядок наоборот ({isReverse ? 'Обрат.' : 'Прям.'})</span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => onApplyTroubleshoot('safe-margins')}
              className={`min-h-[44px] flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                pageSettings?.marginPreset === 'safe-fit'
                  ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                  : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 font-medium'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                <span>Обрезало края (94%)</span>
              </span>
              {pageSettings?.marginPreset === 'safe-fit' && (
                <Check className="w-3.5 h-3.5 shrink-0 text-blue-700" />
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
