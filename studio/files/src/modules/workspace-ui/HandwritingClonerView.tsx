import React, { useMemo, useRef, useState } from 'react';
import {
  Camera,
  Sparkles,
  Download,
  Upload,
  Trash2,
  CheckCircle2,
  AlertCircle,
  FlaskConical,
} from 'lucide-react';
import type { HandwritingBank } from '../handwriting-bank/types';
import {
  CORE_DIGITS_AND_PUNCT,
  CORE_RUSSIAN_LOWERCASE,
  CORE_RUSSIAN_UPPERCASE,
  createDefaultHandwritingBank,
} from '../handwriting-bank/defaultProfile';
import { computeBankCoverage } from '../handwriting-bank/ligatureMatcher';
import {
  loadBuiltInPersonalBankTemplate,
  parseBankBackup,
  serializeBankBackup,
} from '../handwriting-bank/storage';
import {
  runAutomaticHandwritingClone,
  type AutoCloneResult,
  type CloneProgressEvent,
} from '../glyph-extractor/autoClonePipeline';
import {
  SAMPLE_HANDWRITING_TRANSCRIPT,
  generateDemoHandwrittenPhotoDataUrl,
} from '../glyph-extractor/sampleHandwritingSheet';

import type { CompareEngineMode } from '../handwriting-bank/compareSlot';

interface HandwritingClonerViewProps {
  bank: HandwritingBank;
  compareMode?: CompareEngineMode;
  onReplaceBank: (next: HandwritingBank) => void;
  onGoToConspect: () => void;
  onGoToCalibration: () => void;
}

export const HandwritingClonerView: React.FC<HandwritingClonerViewProps> = ({
  bank,
  compareMode,
  onReplaceBank,
  onGoToConspect,
  onGoToCalibration,
}) => {
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const mutationGenRef = useRef(0);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [selectedPreviews, setSelectedPreviews] = useState<string[]>([]);
  const [hintText, setHintText] = useState('');
  const [showHintField, setShowHintField] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);

  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState<CloneProgressEvent | null>(null);
  const [lastResult, setLastResult] = useState<AutoCloneResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [glyphFilter, setGlyphFilter] = useState<'all' | 'ligature' | 'word' | 'char'>('all');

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

  const handleSelectPhotos = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const arr = Array.from(files).slice(0, 20);
    setSelectedFiles(arr);
    setErrorMsg(null);
    const urls = arr.map((f) => URL.createObjectURL(f));
    setSelectedPreviews((prev) => {
      prev.forEach((u) => URL.revokeObjectURL(u));
      return urls;
    });
  };

  const handleRunAutoClone = async () => {
    if (selectedFiles.length === 0) {
      photoInputRef.current?.click();
      return;
    }
    setIsRunning(true);
    setErrorMsg(null);

    const opGen = ++mutationGenRef.current;
    try {
      let workingBank = bank;
      let latestResult: AutoCloneResult | null = null;

      for (let idx = 0; idx < selectedFiles.length; idx++) {
        const file = selectedFiles[idx];
        const isLast = idx === selectedFiles.length - 1;
        const result = await runAutomaticHandwritingClone(file, file.name, workingBank, {
          hintText: idx === 0 ? hintText : '',
          // Run full 3-pass autonomous visual self-verification on the final page after all glyphs are gathered
          maxVerificationIterations: isLast ? 3 : 0,
          replaceExistingGlyphs: replaceExisting && idx === 0,
          onProgress: (ev) => {
            setProgress({
              ...ev,
              message:
                selectedFiles.length > 1
                  ? `Фото ${idx + 1}/${selectedFiles.length}: ${ev.message}`
                  : ev.message,
            });
          },
        });
        workingBank = result.updatedBank;
        latestResult = result;
      }

      if (latestResult && opGen === mutationGenRef.current) {
        onReplaceBank(workingBank);
        setLastResult(latestResult);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Не удалось выполнить автоматическое клонирование.'
      );
    } finally {
      setIsRunning(false);
    }
  };

  const handleRunDemoSample = async () => {
    setIsRunning(true);
    setErrorMsg(null);
    const opGen = ++mutationGenRef.current;
    try {
      setProgress({
        stage: 'preparing',
        message: 'Генерирую реалистичный образец рукописной страницы в клетку…',
      });
      const sampleUrl = await generateDemoHandwrittenPhotoDataUrl();
      const result = await runAutomaticHandwritingClone(
        sampleUrl,
        'demo_handwriting_page.jpg',
        bank,
        {
          hintText: SAMPLE_HANDWRITING_TRANSCRIPT,
          maxVerificationIterations: 2,
          replaceExistingGlyphs: true,
          onProgress: setProgress,
        }
      );
      if (opGen === mutationGenRef.current) {
        onReplaceBank(result.updatedBank);
        setLastResult(result);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Ошибка при запуске демонстрационного клонирования.'
      );
    } finally {
      setIsRunning(false);
    }
  };

  const handleExportBackup = () => {
    const json = serializeBankBackup(bank);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `my_handwriting_bank_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportBackup = async (file: File) => {
    const opGen = ++mutationGenRef.current;
    try {
      const text = await file.text();
      const imported = parseBankBackup(text);
      if (opGen === mutationGenRef.current) {
        onReplaceBank(imported);
        setErrorMsg(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Ошибка импорта файла почерка.');
    }
  };

  const filteredGlyphs = useMemo(() => {
    if (glyphFilter === 'all') return bank.glyphs.slice(0, 84);
    return bank.glyphs.filter((g) => g.kind === glyphFilter).slice(0, 84);
  }, [bank.glyphs, glyphFilter]);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden lock-pan-y bg-[#f3f5f8] pb-20 lg:pb-8">
      <input
        ref={photoInputRef}
        type="file"
        multiple
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={(e) => {
          handleSelectPhotos(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={backupInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportBackup(f);
          e.target.value = '';
        }}
      />

      <div className="max-w-[1160px] mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Top Row: Automatic Upload + Live Status */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-6 items-stretch">
          {/* Left: Automatic Photo Upload & One-Click Cloner */}
          <div className="bg-white border border-slate-200 rounded-2xl p-6 flex flex-col justify-between space-y-5">
            <div className="space-y-2">
              <h1 className="text-xl font-bold tracking-tight text-slate-900">
                Автоматическое клонирование вашего почерка
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                Загрузите от 1 до 20 фото любых ваших рукописных страниц — чем больше текста, тем
                больше разных букв, связок и вариантов написания попадёт в банк. ИИ очистит фон
                клетки, нарежет слова, 2–3-буквенные лигатуры и сверит копию с оригиналом.
              </p>
            </div>

            {/* Drop / Pick Zone */}
            <div className="space-y-3">
              <button
                type="button"
                onClick={() => photoInputRef.current?.click()}
                className="w-full min-h-[120px] rounded-xl border border-dashed border-slate-300 bg-slate-50/70 hover:bg-slate-50 hover:border-blue-500 transition-colors p-5 flex flex-col items-center justify-center gap-2 text-center cursor-pointer"
              >
                <Camera className="w-6 h-6 text-blue-700" />
                <span className="text-sm font-semibold text-slate-900">
                  {selectedFiles.length > 0
                    ? `Выбрано фото: ${selectedFiles.length} (${selectedFiles.slice(0, 3).map((f) => f.name).join(', ')}${selectedFiles.length > 3 ? ` и ещё ${selectedFiles.length - 3}` : ''})`
                    : 'Выбрать фото ваших рукописных страниц (JPG, PNG, до 20 шт.)'}
                </span>
                <span className="text-xs text-slate-500">
                  Лучше всего: ровное освещение, чёткий фокус — можно сразу загрузить пачку страниц
                </span>
              </button>

              {selectedPreviews.length > 0 && (
                <div className="flex items-center gap-2 overflow-x-auto py-1">
                  {selectedPreviews.map((url, i) => (
                    <img
                      key={url}
                      src={url}
                      alt={`Образец почерка ${i + 1}`}
                      className="h-20 w-auto rounded-lg border border-slate-200 object-cover shrink-0"
                    />
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={replaceExisting}
                    onChange={(e) => setReplaceExisting(e.target.checked)}
                    className="rounded border-slate-300 accent-blue-700"
                  />
                  <span>Заменить старые образцы (иначе дополнить банк)</span>
                </label>

                <button
                  type="button"
                  onClick={() => setShowHintField((v) => !v)}
                  className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                >
                  {showHintField ? 'Скрыть подсказку текста' : 'Добавить текст вручную (опционально)'}
                </button>
              </div>

              {showHintField && (
                <textarea
                  value={hintText}
                  onChange={(e) => setHintText(e.target.value)}
                  rows={3}
                  placeholder="Необязательно: если на фото сложный врачебный почерк, можно вставить построчную расшифровку…"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none"
                />
              )}
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-xl bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            {isRunning && progress && (
              <div className="rounded-xl bg-blue-50 border border-blue-200 px-4 py-3 space-y-1.5">
                <div className="flex items-center justify-between text-xs font-semibold text-blue-900">
                  <span>Автоматическая обработка…</span>
                  {progress.iteration && progress.maxIterations && (
                    <span className="font-mono-tabular">
                      Сверка {progress.iteration}/{progress.maxIterations}
                    </span>
                  )}
                </div>
                <p className="text-xs text-blue-800">{progress.message}</p>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => void handleRunAutoClone()}
                className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-4 h-4" />
                <span>
                  {selectedFiles.length > 0
                    ? 'Автоматически клонировать и сверить'
                    : 'Загрузить фото и клонировать'}
                </span>
              </button>

              <button
                type="button"
                disabled={isRunning}
                onClick={() => void handleRunDemoSample()}
                className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <FlaskConical className="w-4 h-4 text-slate-500" />
                <span>Тестовый образец</span>
              </button>
            </div>
          </div>

          {/* Right: Bank Coverage & Style DNA Summary */}
          <div className="bg-white border border-slate-200 rounded-2xl p-6 flex flex-col justify-between space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-slate-900">Покрытие банка почерка</h2>
              <p
                className="text-xs font-medium text-slate-700"
                data-testid="cloner-target-bank"
              >
                Изменяется основной банк A/B: «{bank.name}»
                {compareMode === 'codex-only'
                  ? ' · отдельный банк C не затрагивается (управляется в «Конспекте»)'
                  : ''}
              </p>
              <p className="text-xs text-slate-500">
                Хранится локально в IndexedDB — мгновенно и без лимита на сотни вырезанных форм.
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 gap-3">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-xs text-slate-500">Алфавит и цифры</div>
                <div className="mt-1 text-2xl font-bold font-mono-tabular text-slate-900">
                  {coverage.coveragePercent}%
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-xs text-slate-500">Лигатуры (2–3 б.)</div>
                <div className="mt-1 text-2xl font-bold font-mono-tabular text-slate-900">
                  {coverage.ligatureCount}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-xs text-slate-500">Целые слова</div>
                <div className="mt-1 text-2xl font-bold font-mono-tabular text-slate-900">
                  {coverage.wordCount}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <div className="text-xs text-slate-500">Вариантов букв</div>
                <div className="mt-1 text-2xl font-bold font-mono-tabular text-slate-900">
                  {coverage.totalAllographs}
                </div>
              </div>
            </div>

            {/* Missing letters quick hint */}
            <div className="text-xs text-slate-600 space-y-1.5 border-t border-slate-200 pt-4">
              {coverage.lowercaseMissing.length > 0 ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">
                      Ещё не вырезаны строчные ({coverage.lowercaseMissing.length}):
                    </span>
                    <button
                      type="button"
                      onClick={onGoToCalibration}
                      className="text-blue-700 font-semibold hover:underline shrink-0 cursor-pointer"
                    >
                      Лист-добор →
                    </button>
                  </div>
                  <p className="font-mono-tabular text-slate-500 leading-relaxed">
                    {coverage.lowercaseMissing.join(' ')}
                  </p>
                </>
              ) : (
                <p className="text-emerald-700 font-semibold inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Все 33 строчные буквы русского алфавита собраны!</span>
                </p>
              )}
            </div>

            {/* Backup & Reset controls */}
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-4">
              <button
                type="button"
                onClick={handleExportBackup}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Сохранить бэкап .json</span>
              </button>
              <button
                type="button"
                onClick={() => backupInputRef.current?.click()}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Импорт</span>
              </button>
              {bank.glyphs.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const opGen = ++mutationGenRef.current;
                    void loadBuiltInPersonalBankTemplate().then((tpl) => {
                      if (opGen !== mutationGenRef.current) return;
                      onReplaceBank(tpl.glyphs.length > 0 ? tpl : createDefaultHandwritingBank());
                      setLastResult(null);
                    });
                  }}
                  className="ml-auto min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 text-slate-500" />
                  <span>К базовому шаблону</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Self-Verification Side-by-Side Comparison Result */}
        {lastResult && (
          <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-base font-bold text-slate-900">
                  Результат автонарезки и визуальной самопроверки
                </h2>
                <p className="text-xs text-slate-600">{lastResult.aiSummary}</p>
                <p className="text-xs text-slate-500 font-mono-tabular">
                  Извлечено: {lastResult.addedWordsCount} целых слов ·{' '}
                  {lastResult.addedLigaturesCount} лигатур · {lastResult.addedGlyphsCount} аллографов
                  {typeof bank.lastSimilarityScore === 'number' &&
                    ` · Итоговое сходство по ИИ-сверке: ${bank.lastSimilarityScore}%`}
                </p>
              </div>
              <button
                type="button"
                onClick={onGoToConspect}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold whitespace-nowrap cursor-pointer"
              >
                Проверить на конспекте →
              </button>
            </div>

            {lastResult.warningMessage && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-900">
                {lastResult.warningMessage}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700">
                  Оригинал (фрагмент вашего фото)
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 overflow-hidden">
                  <img
                    src={lastResult.originalCropDataUrl}
                    alt="Оригинальный рукописный фрагмент"
                    className="w-full h-auto block"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700">
                  Сгенерированная копия (тем же текстом после автоподгонки)
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 overflow-hidden">
                  <img
                    src={lastResult.finalRenderedDataUrl}
                    alt="Сгенерированная копия почерка"
                    className="w-full h-auto block"
                  />
                </div>
              </div>
            </div>

            {bank.verificationHistory.length > 0 && (
              <div className="border-t border-slate-200 pt-4 space-y-2">
                <h3 className="text-xs font-bold text-slate-900">
                  Журнал итераций автоматической подгонки
                </h3>
                <div className="divide-y divide-slate-100">
                  {bank.verificationHistory.map((step) => (
                    <div
                      key={step.iteration}
                      className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-0.5">
                        <span className="font-mono-tabular font-semibold text-slate-900">
                          Итерация {step.iteration} · Сходство {step.similarityScore}%
                        </span>
                        <p className="text-slate-600">{step.critique}</p>
                      </div>
                      <div className="font-mono-tabular text-slate-500 shrink-0">
                        {step.appliedAdjustments.length > 0
                          ? `Сдвиги: ${step.appliedAdjustments.join(', ')}`
                          : 'Схождение достигнуто'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Extracted Glyphs & Ligatures Library Inspector */}
        <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Библиотека вырезанных букв, лигатур и слов
              </h2>
              <p className="text-xs text-slate-500">
                Все образцы сохраняют реальную прозрачность нажима вашей ручки (альфа-маска 300 DPI).
              </p>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(
                [
                  ['all', `Все (${bank.glyphs.length})`],
                  ['ligature', `Лигатуры (${coverage.ligatureCount})`],
                  ['word', `Слова (${coverage.wordCount})`],
                  ['char', `Буквы (${coverage.totalAllographs})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setGlyphFilter(key)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    glyphFilter === key
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {filteredGlyphs.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-500">
              Пока нет вырезанных образцов. Загрузите фото своего конспекта выше или нажмите
              «Тестовый образец», чтобы увидеть автонарезку в действии.
            </div>
          ) : (
            <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-10 gap-2.5">
              {filteredGlyphs.map((glyph) => (
                <div
                  key={glyph.id}
                  className="rounded-xl border border-slate-200 bg-slate-50 p-2 flex flex-col items-center justify-between gap-1.5"
                >
                  <div className="h-10 w-full flex items-center justify-center bg-slate-900/90 rounded-lg p-1 overflow-hidden">
                    <img
                      src={glyph.alphaPngDataUrl}
                      alt={glyph.text}
                      className="max-h-full max-w-full object-contain"
                    />
                  </div>
                  <div className="text-[11px] font-mono-tabular text-slate-700 truncate max-w-full">
                    {glyph.text}
                    {glyph.position !== 'any' && (
                      <span className="text-slate-400"> · {glyph.position[0]}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
