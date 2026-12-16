import React, { useState } from 'react';
import { RotateCw, BookmarkPlus, Trash2, Compass } from 'lucide-react';
import type {
  BindingSide,
  DuplexPlan,
  DuplexSettings,
  MarginPreset,
  Orientation,
  PagesPerSheet,
  PageSettings,
  PageSubset,
  PaperFormat,
  PrinterProfile,
} from '../types/print';
import {
  formatRussianPlural,
  getMarginPresetScaleAndPad,
  getPaperDimensionsMm,
  PAPER_DIMENSIONS_MM,
} from '../utils/duplexPlanner';

interface SettingsPanelProps {
  totalPages: number;
  pageSettings: PageSettings;
  duplexSettings: DuplexSettings;
  plan: DuplexPlan;
  rangeError: string | null;
  profiles: PrinterProfile[];
  activeProfileId: string;
  onSelectProfile: (profileId: string) => void;
  onSaveProfile: (name: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onLoadCalibrationSheet: () => void;
  onChangePageSettings: (next: Partial<PageSettings>) => void;
  onChangeDuplexSettings: (next: Partial<DuplexSettings>) => void;
}

const PAPER_FORMATS: PaperFormat[] = ['A4', 'Letter', 'A5'];

const MARGIN_PRESETS: MarginPreset[] = [
  'word-original',
  'safe-fit',
  'narrow',
  'normal',
  'wide',
];

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  totalPages,
  pageSettings,
  duplexSettings,
  plan,
  rangeError,
  profiles,
  activeProfileId,
  onSelectProfile,
  onSaveProfile,
  onDeleteProfile,
  onLoadCalibrationSheet,
  onChangePageSettings,
  onChangeDuplexSettings,
}) => {
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');

  const { widthMm, heightMm } = getPaperDimensionsMm(
    pageSettings.paperFormat,
    pageSettings.orientation
  );

  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  const isCustomProfile = Boolean(activeProfile && !activeProfile.id.startsWith('preset-'));

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newProfileName.trim();
    if (!trimmed) return;
    onSaveProfile(trimmed);
    setNewProfileName('');
    setIsSavingProfile(false);
  };

  return (
    <div className="space-y-6">
      {/* Section 0: Printer Profile & Calibration */}
      <section aria-labelledby="printer-profile-heading" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 id="printer-profile-heading" className="text-sm font-semibold text-slate-900">
            Профиль принтера
          </h2>
          <button
            type="button"
            onClick={onLoadCalibrationSheet}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 hover:underline cursor-pointer"
          >
            <Compass className="w-3.5 h-3.5" />
            <span>Пробный лист</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="Выбрать профиль принтера"
            value={activeProfileId}
            onChange={(e) => onSelectProfile(e.target.value)}
            className="flex-1 min-w-0 min-h-[44px] px-3 py-2 text-xs sm:text-sm font-medium text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {profiles.map((prof) => (
              <option key={prof.id} value={prof.id}>
                {prof.name}
              </option>
            ))}
            {!activeProfile && <option value="custom">Изменённые настройки</option>}
          </select>

          <button
            type="button"
            aria-label="Сохранить настройки как профиль принтера"
            title="Сохранить текущий профиль"
            onClick={() => setIsSavingProfile((v) => !v)}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 cursor-pointer shrink-0"
          >
            <BookmarkPlus className="w-4 h-4" />
          </button>

          {isCustomProfile && (
            <button
              type="button"
              aria-label={`Удалить профиль ${activeProfile?.name}`}
              onClick={() => onDeleteProfile(activeProfileId)}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-200 bg-white hover:bg-red-50 text-slate-500 hover:text-red-700 cursor-pointer shrink-0"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>

        {isSavingProfile && (
          <form onSubmit={handleSaveSubmit} className="flex items-center gap-2">
            <input
              type="text"
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder="Например: HP LaserJet дома"
              className="flex-1 min-w-0 min-h-[40px] px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={!newProfileName.trim()}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-blue-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              Сохранить
            </button>
          </form>
        )}
      </section>

      <div className="border-t border-slate-200" />

      {/* Section 1: PC Word Print Parameters */}
      <section aria-labelledby="page-params-heading" className="space-y-4">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="page-params-heading" className="text-sm font-semibold text-slate-900">
            Параметры печати (как в Word)
          </h2>
          <span className="text-xs font-mono-tabular text-slate-500">
            {widthMm} × {heightMm} мм
          </span>
        </div>

        {/* Copies & Collation */}
        <div className="grid grid-cols-1 gap-2.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-slate-600">Число копий</span>
            <div className="inline-flex items-center border border-slate-200 rounded-xl bg-white overflow-hidden">
              <button
                type="button"
                aria-label="Уменьшить количество копий"
                onClick={() =>
                  onChangePageSettings({ copies: Math.max(1, pageSettings.copies - 1) })
                }
                className="min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
              >
                −
              </button>
              <span className="min-w-[36px] text-center text-sm font-mono-tabular font-semibold text-slate-900">
                {pageSettings.copies}
              </span>
              <button
                type="button"
                aria-label="Увеличить количество копий"
                onClick={() =>
                  onChangePageSettings({ copies: Math.min(99, pageSettings.copies + 1) })
                }
                className="min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
              >
                +
              </button>
            </div>
          </div>

          {pageSettings.copies > 1 && (
            <label className="flex items-center justify-between gap-3 min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer">
              <span className="text-xs font-medium text-slate-800">
                Разобрать по копиям (1,2,3 / 1,2,3)
              </span>
              <input
                type="checkbox"
                checked={pageSettings.collate}
                onChange={(e) => onChangePageSettings({ collate: e.target.checked })}
                className="w-4 h-4 accent-blue-700 rounded cursor-pointer shrink-0"
              />
            </label>
          )}
        </div>

        {/* Pages Per Sheet (1 / 2 / 4) */}
        <div>
          <span className="block text-xs font-medium text-slate-600 mb-1.5">
            Страниц на одном листе
          </span>
          <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 rounded-xl">
            {([1, 2, 4] as PagesPerSheet[]).map((count) => {
              const active = pageSettings.pagesPerSheet === count;
              return (
                <button
                  key={count}
                  type="button"
                  onClick={() => onChangePageSettings({ pagesPerSheet: count })}
                  className={`min-h-[40px] px-2 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer font-mono-tabular ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {count} стр/лист
                </button>
              );
            })}
          </div>
        </div>

        {/* Paper Format */}
        <div>
          <span className="block text-xs font-medium text-slate-600 mb-1.5">
            Формат бумаги
          </span>
          <div className="grid grid-cols-3 gap-1.5 p-1 bg-slate-100 rounded-xl">
            {PAPER_FORMATS.map((fmt) => {
              const active = pageSettings.paperFormat === fmt;
              return (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => onChangePageSettings({ paperFormat: fmt })}
                  className={`min-h-[40px] px-3 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {fmt}
                </button>
              );
            })}
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            {PAPER_DIMENSIONS_MM[pageSettings.paperFormat].label}
          </p>
        </div>

        {/* Orientation */}
        <div>
          <span className="block text-xs font-medium text-slate-600 mb-1.5">
            Ориентация листа
          </span>
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl">
            {(
              [
                { value: 'portrait', label: 'Книжная' },
                { value: 'landscape', label: 'Альбомная' },
              ] as { value: Orientation; label: string }[]
            ).map((opt) => {
              const active = pageSettings.orientation === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onChangePageSettings({ orientation: opt.value })}
                  className={`min-h-[40px] px-3 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Margins & Anti-shift Scale */}
        <div>
          <label
            htmlFor="margin-preset-select"
            className="block text-xs font-medium text-slate-600 mb-1.5"
          >
            Поля и защита от смещения
          </label>
          <select
            id="margin-preset-select"
            value={pageSettings.marginPreset}
            onChange={(e) =>
              onChangePageSettings({ marginPreset: e.target.value as MarginPreset })
            }
            className="w-full min-h-[44px] px-3 py-2 text-sm font-medium text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {MARGIN_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {getMarginPresetScaleAndPad(preset).label}
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-xs text-slate-500 leading-relaxed">
            {getMarginPresetScaleAndPad(pageSettings.marginPreset).description}
          </p>
        </div>

        {/* Binding Gutter & Mirror Margins */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <label htmlFor="gutter-range" className="text-xs font-medium text-slate-700">
              Сдвиг под переплёт
            </label>
            <span className="text-xs font-mono-tabular font-semibold text-slate-900">
              {pageSettings.bindingGutterMm} мм
            </span>
          </div>
          <input
            id="gutter-range"
            type="range"
            min={0}
            max={20}
            step={1}
            value={pageSettings.bindingGutterMm}
            onChange={(e) =>
              onChangePageSettings({ bindingGutterMm: Number(e.target.value) })
            }
            className="w-full accent-blue-700 h-2 bg-slate-200 rounded-lg cursor-pointer"
          />

          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-200/70 rounded-lg">
            {(
              [
                { value: 'left', label: 'Переплёт слева' },
                { value: 'top', label: 'Переплёт сверху' },
              ] as { value: BindingSide; label: string }[]
            ).map((opt) => {
              const active = pageSettings.bindingSide === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onChangePageSettings({ bindingSide: opt.value })}
                  className={`min-h-[34px] px-2 py-1 text-[11px] font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <label className="flex items-center justify-between gap-2 cursor-pointer">
            <span className="text-xs text-slate-700">
              Зеркальные поля (совмещение лицевой и оборота)
            </span>
            <input
              type="checkbox"
              checked={pageSettings.mirrorMargins}
              onChange={(e) => onChangePageSettings({ mirrorMargins: e.target.checked })}
              className="w-4 h-4 accent-blue-700 rounded cursor-pointer shrink-0"
            />
          </label>
        </div>

        {/* Fine Scale */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <label htmlFor="scale-range" className="text-xs font-medium text-slate-600">
              Точный масштаб листа
            </label>
            <div className="flex items-center gap-2">
              <span className="text-xs font-mono-tabular font-semibold text-slate-900">
                {pageSettings.scalePercent}%
              </span>
              {pageSettings.scalePercent !== 100 && (
                <button
                  type="button"
                  onClick={() => onChangePageSettings({ scalePercent: 100 })}
                  className="text-xs text-blue-700 hover:underline cursor-pointer"
                >
                  Сброс
                </button>
              )}
            </div>
          </div>
          <input
            id="scale-range"
            type="range"
            min={80}
            max={105}
            step={1}
            value={pageSettings.scalePercent}
            onChange={(e) =>
              onChangePageSettings({ scalePercent: Number(e.target.value) })
            }
            className="w-full accent-blue-700 h-2 bg-slate-200 rounded-lg cursor-pointer"
          />
        </div>

        {/* Page Subset (All / Odd / Even) + Range */}
        <div className="space-y-2">
          <span className="block text-xs font-medium text-slate-600">
            Выбор страниц (всего {totalPages})
          </span>
          <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
            {(
              [
                { value: 'all', label: 'Все' },
                { value: 'odd', label: 'Нечётные' },
                { value: 'even', label: 'Чётные' },
              ] as { value: PageSubset; label: string }[]
            ).map((opt) => {
              const active = pageSettings.pageSubset === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onChangePageSettings({ pageSubset: opt.value })}
                  className={`min-h-[36px] px-2 py-1 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between pt-1">
            <label htmlFor="page-range-input" className="text-xs text-slate-500">
              Диапазон страниц
            </label>
            {pageSettings.pageRangeInput.trim() !== '' && (
              <button
                type="button"
                onClick={() => onChangePageSettings({ pageRangeInput: '' })}
                className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
              >
                Сбросить
              </button>
            )}
          </div>
          <input
            id="page-range-input"
            type="text"
            value={pageSettings.pageRangeInput}
            onChange={(e) => onChangePageSettings({ pageRangeInput: e.target.value })}
            placeholder={`Все (1–${totalPages}) или например: 1-3, 5`}
            className={`w-full min-h-[44px] px-3 py-2 text-sm bg-white border rounded-xl focus:outline-none focus:ring-2 ${
              rangeError
                ? 'border-red-400 focus:ring-red-500 text-red-900'
                : 'border-slate-200 focus:ring-blue-600 text-slate-900'
            }`}
          />
          {rangeError && <p className="mt-1 text-xs text-red-600">{rangeError}</p>}
        </div>
      </section>

      <div className="border-t border-slate-200" />

      {/* Section 2: Manual Duplex Settings */}
      <section aria-labelledby="duplex-params-heading" className="space-y-4">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="duplex-params-heading" className="text-sm font-semibold text-slate-900">
            Двухсторонняя печать
          </h2>
          <span className="text-xs font-mono-tabular text-slate-500">
            {plan.totalSheets}{' '}
            {formatRussianPlural(plan.totalSheets, ['лист', 'листа', 'листов'])}
          </span>
        </div>

        {/* Flip Edge */}
        <div>
          <span className="block text-xs font-medium text-slate-600 mb-1.5">
            Переплёт (переворот листа)
          </span>
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl">
            <button
              type="button"
              onClick={() =>
                onChangeDuplexSettings({
                  flipEdge: 'long-edge',
                  rotateEven180: false,
                })
              }
              className={`min-h-[40px] px-2.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                duplexSettings.flipEdge === 'long-edge'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Длинный край
            </button>
            <button
              type="button"
              onClick={() =>
                onChangeDuplexSettings({
                  flipEdge: 'short-edge',
                  rotateEven180: true,
                })
              }
              className={`min-h-[40px] px-2.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                duplexSettings.flipEdge === 'short-edge'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Короткий край
            </button>
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            {duplexSettings.flipEdge === 'long-edge'
              ? 'Обычная книга: страницы открываются слева направо.'
              : 'Блокнот вверх: оборот автоматически поворачивается на 180°.'}
          </p>
        </div>

        {/* Output Tray Order */}
        <div>
          <label
            htmlFor="tray-order-select"
            className="block text-xs font-medium text-slate-600 mb-1.5"
          >
            Как принтер складывает листы
          </label>
          <select
            id="tray-order-select"
            value={duplexSettings.trayOrder}
            onChange={(e) =>
              onChangeDuplexSettings({
                trayOrder: e.target.value as DuplexSettings['trayOrder'],
              })
            }
            className="w-full min-h-[44px] px-3 py-2 text-sm font-medium text-slate-900 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="face-up-reverse">
              Лицом вверх (обратный порядок оборота)
            </option>
            <option value="face-down-normal">
              Лицом вниз (прямой порядок оборота)
            </option>
          </select>
        </div>

        {/* Odd Page Handling */}
        {plan.hasOddTrailingSheet && duplexSettings.trayOrder === 'face-up-reverse' && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5">
            <p className="text-xs font-semibold text-amber-900">
              Нечётное число сторон ({plan.totalLogicalSides})
            </p>
            <p className="text-xs text-amber-800 leading-relaxed">
              На последнем листе (стр. {plan.lastOddLabel}) оборот должен остаться пустым.
            </p>
            <div className="space-y-1.5">
              <label className="flex items-start gap-2.5 cursor-pointer min-h-[36px] py-1">
                <input
                  type="radio"
                  name="odd-page-handling"
                  checked={duplexSettings.oddPageHandling === 'insert-blank'}
                  onChange={() =>
                    onChangeDuplexSettings({ oddPageHandling: 'insert-blank' })
                  }
                  className="mt-0.5 accent-blue-700 w-4 h-4 shrink-0"
                />
                <span className="text-xs text-slate-800">
                  <strong className="font-semibold">Добавить пустой оборот</strong> — просто
                  переверните всю стопку целиком
                </span>
              </label>
              <label className="flex items-start gap-2.5 cursor-pointer min-h-[36px] py-1">
                <input
                  type="radio"
                  name="odd-page-handling"
                  checked={duplexSettings.oddPageHandling === 'remove-last-sheet'}
                  onChange={() =>
                    onChangeDuplexSettings({ oddPageHandling: 'remove-last-sheet' })
                  }
                  className="mt-0.5 accent-blue-700 w-4 h-4 shrink-0"
                />
                <span className="text-xs text-slate-800">
                  <strong className="font-semibold">Убрать последний лист</strong> (стр.{' '}
                  {plan.lastOddLabel}) перед проходом 2
                </span>
              </label>
            </div>
          </div>
        )}

        {/* Explicit 180 Rotation Override */}
        <label className="flex items-center justify-between gap-3 min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white cursor-pointer">
          <span className="flex items-center gap-2 text-xs font-medium text-slate-800">
            <RotateCw className="w-4 h-4 text-slate-500 shrink-0" />
            <span>Повернуть чётные страницы на 180°</span>
          </span>
          <input
            type="checkbox"
            checked={duplexSettings.rotateEven180}
            onChange={(e) =>
              onChangeDuplexSettings({ rotateEven180: e.target.checked })
            }
            className="w-5 h-5 accent-blue-700 rounded cursor-pointer shrink-0"
          />
        </label>
      </section>
    </div>
  );
};
