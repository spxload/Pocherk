import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  RefreshCw,
  Printer,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  FileUp,
  Layers,
  Table2,
  Sigma,
  FileText,
  CircleDot,
} from 'lucide-react';
import type { HandwritingBank, HandwritingStyleDNA } from '../handwriting-bank/types';
import { isLegacySyntheticBank, parseBankBackup } from '../handwriting-bank/storage';
import { getLockedChars, type Choices } from '../handwriting-bank/variants';
import {
  getBankSlotForCompareMode,
  type BankSlot,
  type CodexSlotStatus,
  type CompareEngineMode,
} from '../handwriting-bank/compareSlot';
import { VariantPanel } from './VariantPanel';
import {
  PAPER_PRESETS,
  PUNCH_HOLE_PRESETS,
  getDefaultPunchPresetForFormat,
  getPaperPreset,
  type PaperCalibration,
  type PaperPresetId,
} from '../layout-engine/paperPresets';
import {
  composeHandwrittenDocument,
  createBrowserFallbackTextMeasurer,
} from '../layout-engine/pageComposer';
import {
  buildSampleConspectDocxBytes,
  convertDocxToConspect,
} from '../layout-engine/docxToConspect';
import { INK_SHADE_PRESETS } from '../ink-renderer/inkPalette';
import {
  accumulateWordRenderEvent,
  createEmptyPageRenderBreakdown,
  createRenderBoundaryAccumulator,
  getBankTrajectoryStats,
  renderComposedPageToCanvas,
  type PageRenderBreakdown,
  type RenderBoundaryAudit,
} from '../ink-renderer/sheetRenderer';

const QUICK_SYMBOLS = [
  'Δ',
  'α',
  'β',
  'γ',
  'η',
  'λ',
  'μ',
  'π',
  'ρ',
  'φ',
  'ω',
  '∑',
  '∫',
  '√',
  '∞',
  '≈',
  '≠',
  '≤',
  '≥',
  '±',
  '·',
  '→',
  '⇒',
  '⇔',
  '°',
  '№',
  '§',
];

export type { CompareEngineMode };

interface ConspectWorkspaceProps {
  text: string;
  onChangeText: (next: string) => void;
  bank: HandwritingBank | null;
  originalBank: HandwritingBank | null;
  codexStatus: CodexSlotStatus;
  choices: Choices;
  onChoice: (next: Choices) => void;
  onReplaceBank: (bank: HandwritingBank, explicitSlot?: BankSlot) => void;
  compareMode: CompareEngineMode;
  onChangeCompareMode: (next: CompareEngineMode) => void;
  onUpdateStyle: (patch: Partial<HandwritingStyleDNA>, explicitSlot?: BankSlot) => void;
  paper: PaperCalibration;
  onChangePaper: (next: PaperCalibration) => void;
  seed: number;
  onRerollSeed: () => void;
  isExporting: boolean;
  onExportPdf: () => void;
  onSendToDuplex: () => void;
  onOpenClonerTab: () => void;
}

export const ConspectWorkspace: React.FC<ConspectWorkspaceProps> = ({
  text,
  onChangeText,
  bank,
  originalBank,
  codexStatus,
  choices,
  onChoice,
  onReplaceBank,
  compareMode,
  onChangeCompareMode,
  onUpdateStyle,
  paper,
  onChangePaper,
  seed,
  onRerollSeed,
  isExporting,
  onExportPdf,
  onSendToDuplex,
  onOpenClonerTab,
}) => {
  const enableCodexEngine = compareMode !== 'real-only';
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const docFileInputRef = useRef<HTMLInputElement | null>(null);

  const [activePageIndex, setActivePageIndex] = useState(0);
  const [mobilePane, setMobilePane] = useState<'preview' | 'editor'>('preview');
  const [showPhysics, setShowPhysics] = useState(true);
  const [showSymbolsBar, setShowSymbolsBar] = useState(false);
  const [previewForPrint, setPreviewForPrint] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [renderedBreakdown, setRenderedBreakdown] = useState<PageRenderBreakdown | null>(null);
  const [frameBoundaryAudit, setFrameBoundaryAudit] = useState<RenderBoundaryAudit | null>(null);
  const renderSeqRef = useRef(0);

  const lockedChars = useMemo(
    () => getLockedChars(bank, choices),
    [bank, choices]
  );

  const measureFallbackTextWidthMm = useMemo(
    () => createBrowserFallbackTextMeasurer(),
    []
  );

  const composed = useMemo(
    () =>
      bank
        ? composeHandwrittenDocument(text, bank, paper, seed, {
            enableCodexEngine,
            lockedChars,
            measureFallbackTextWidthMm,
          })
        : null,
    [text, bank, paper, seed, enableCodexEngine, lockedChars, measureFallbackTextWidthMm]
  );

  const pageCount = composed?.pages.length ?? 0;
  const safePageIdx = Math.min(activePageIndex, Math.max(0, pageCount - 1));
  const currentPage = composed?.pages[safePageIdx] ?? null;

  useEffect(() => {
    if (activePageIndex >= pageCount && pageCount > 0) {
      setActivePageIndex(pageCount - 1);
    }
  }, [activePageIndex, pageCount]);

  useEffect(() => {
    const renderId = ++renderSeqRef.current;
    const canvas = canvasRef.current;
    if (!canvas || !currentPage || !bank) {
      setRenderedBreakdown(null);
      setFrameBoundaryAudit(null);
      return;
    }
    let cancelled = false;
    const buffer = document.createElement('canvas');
    const frameBreakdown = createEmptyPageRenderBreakdown();
    const boundaryAcc = createRenderBoundaryAccumulator();
    void renderComposedPageToCanvas(buffer, currentPage, bank, paper, {
      pxPerMm: 5.2,
      forPrint: previewForPrint,
      seed,
      enableCodexEngine,
      onWordRendered: (event) => {
        if (cancelled || renderId !== renderSeqRef.current) return;
        accumulateWordRenderEvent(frameBreakdown, event);
        boundaryAcc.record(currentPage.pageNumber, currentPage.side, event);
      },
    }).then(() => {
      if (cancelled || renderId !== renderSeqRef.current) return;
      canvas.width = buffer.width;
      canvas.height = buffer.height;
      canvas.getContext('2d')?.drawImage(buffer, 0, 0);
      setRenderedBreakdown(frameBreakdown);
      setFrameBoundaryAudit(boundaryAcc.finalize());
    });
    return () => {
      cancelled = true;
    };
  }, [currentPage, bank, paper, previewForPrint, seed, enableCodexEngine]);

  const insertSnippet = (before: string, after = '', defaultInner = 'текст') => {
    const el = textareaRef.current;
    if (!el) {
      onChangeText(`${text}\n${before}${defaultInner}${after}`);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const selected = text.slice(start, end) || defaultInner;
    const next = `${text.slice(0, start)}${before}${selected}${after}${text.slice(end)}`;
    onChangeText(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const insertRawAtCursor = (snippet: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChangeText(`${text}${snippet}`);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const next = `${text.slice(0, start)}${snippet}${text.slice(end)}`;
    onChangeText(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleImportDocumentFile = async (file: File) => {
    setImportError(null);
    setImportNotice(null);
    const lowerName = file.name.toLowerCase();

    const targetSlot = getBankSlotForCompareMode(compareMode);

    try {
      if (lowerName.endsWith('.json')) {
        const next = parseBankBackup(await file.text());
        if (
          !next.glyphs.length ||
          next.glyphs.some(
            (g) =>
              !g.alphaPngDataUrl.startsWith('data:image/png;base64,') ||
              ![g.width, g.height, g.refXHeightPx].every((v) => Number.isFinite(v) && v > 0) ||
              !(g.baselineRatio >= 0 && g.baselineRatio <= 1)
          )
        ) {
          throw new Error('Проверьте файл банка и размеры образцов PNG.');
        }
        onReplaceBank(next, targetSlot);
        setImportNotice(`Выбран почерк «${next.name}» (${next.glyphs.length} форм).`);
        return;
      }

      if (lowerName.endsWith('.docx')) {
        const buffer = await file.arrayBuffer();
        const res = await convertDocxToConspect(buffer);
        if (!res.conspectText.trim()) {
          setImportError('Документ Word оказался пустым или содержит только картинки.');
          return;
        }
        onChangeText(res.conspectText.normalize('NFC'));
        setMobilePane('preview');
        setActivePageIndex(0);
        const parts: string[] = [];
        if (res.stats.headings > 0) parts.push(`заголовков: ${res.stats.headings}`);
        if (res.stats.tables > 0) parts.push(`таблиц: ${res.stats.tables}`);
        if (res.stats.formulas > 0) parts.push(`формул: ${res.stats.formulas}`);
        if (res.stats.listItems > 0) parts.push(`списков: ${res.stats.listItems}`);
        setImportNotice(
          `Word «${file.name}» разобран${parts.length ? ` (${parts.join(', ')})` : ''}`
        );
        return;
      }

      if (lowerName.endsWith('.doc')) {
        setImportError(
          'Старый бинарный формат .doc не поддерживается напрямую — пересохраните файл в Word как .docx.'
        );
        return;
      }

      const content = await file.text();
      if (content.trim()) {
        onChangeText(content);
        setActivePageIndex(0);
        setImportNotice(`Загружен файл «${file.name}»`);
      }
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Не удалось прочитать документ. Проверьте формат .docx.'
      );
    }
  };

  const handleLoadSampleDocx = async () => {
    setImportError(null);
    try {
      const bytes = await buildSampleConspectDocxBytes();
      const res = await convertDocxToConspect(bytes);
      onChangeText(res.conspectText);
      setActivePageIndex(0);
      setImportNotice(
        `Демо Word (.docx) разобран: заголовков ${res.stats.headings}, таблиц ${res.stats.tables}, формул ${res.stats.formulas}`
      );
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Ошибка загрузки примера Word.');
    }
  };

  const quickPresets: PaperPresetId[] = [
    'a5-grid-real',
    'a5-grid-printbg',
    'a5-bleed-on-a4',
    'a5-blank',
    'a5-ring-grid',
    'a4-grid-printbg',
  ];

  const handleSelectQuickPreset = (pid: PaperPresetId) => {
    const next = getPaperPreset(pid);
    // Preserve user's active printable hole-punch marks when switching paper formats
    if (paper.printPunchMarks && pid !== 'a5-ring-grid') {
      next.punchHolePreset = getDefaultPunchPresetForFormat(next.paperFormat);
      next.printPunchMarks = true;
      next.showRingHoles = true;
    }
    onChangePaper(next);
  };

  const handleTogglePunchMarks = () => {
    if (paper.punchHolePreset !== 'none' && paper.printPunchMarks) {
      onChangePaper({
        ...paper,
        punchHolePreset: paper.presetId === 'a5-ring-grid' ? 'a5-4ring' : 'none',
        printPunchMarks: false,
        showRingHoles: paper.presetId === 'a5-ring-grid',
      });
    } else {
      const targetPreset =
        paper.punchHolePreset !== 'none'
          ? paper.punchHolePreset
          : getDefaultPunchPresetForFormat(paper.paperFormat);
      onChangePaper({
        ...paper,
        punchHolePreset: targetPreset,
        printPunchMarks: true,
        showRingHoles: true,
      });
    }
  };

  const activePunchMeta = PUNCH_HOLE_PRESETS.find((p) => p.id === paper.punchHolePreset);
  const userGlyphCount = bank?.glyphs.length ?? 0;
  const isCodexLegacyPlaceholder =
    compareMode === 'codex-only' && Boolean(originalBank) && isLegacySyntheticBank(originalBank);
  const isCodexSlotEmpty = compareMode === 'codex-only' && !bank;
  const trajectoryStats = useMemo(() => getBankTrajectoryStats(originalBank), [originalBank]);
  const trajectoriesEnabled =
    enableCodexEngine && trajectoryStats.available && originalBank?.useTrajectories !== false;
  const slotModeLabel =
    compareMode === 'real-only'
      ? 'A · Основной банк'
      : compareMode === 'merged'
        ? 'B · Основной банк + движок'
        : 'C · Отдельный банк Codex';
  const bankCapabilitiesLabel = trajectoryStats.available
    ? `Банк: траектории есть (${trajectoryStats.supportedCount}/${trajectoryStats.totalCount})`
    : 'Банк: только PNG (траекторий нет)';
  const pageRenderSummaryLabel = useMemo(() => {
    if (!bank) {
      return codexStatus === 'loading' ? 'Загрузка отдельного банка C…' : 'Банк C не загружен';
    }
    if (!renderedBreakdown) {
      return 'Отрисовка страницы…';
    }
    if (renderedBreakdown.totalWords === 0) {
      return !enableCodexEngine
        ? 'Страница пуста (движок выключен)'
        : trajectoriesEnabled
          ? 'Страница пуста (траектории активны)'
          : 'Страница пуста (PNG-режим)';
    }
    const parts: string[] = [];
    if (renderedBreakdown.trajectoryWords > 0) {
      parts.push(`траектории ${renderedBreakdown.trajectoryWords}/${renderedBreakdown.totalWords}`);
    }
    if (renderedBreakdown.pngWords > 0) {
      parts.push(
        `${enableCodexEngine ? 'PNG+связки' : 'PNG'} ${renderedBreakdown.pngWords}`
      );
    }
    if (renderedBreakdown.proceduralSymbolWords > 0) {
      parts.push(`символы ${renderedBreakdown.proceduralSymbolWords}`);
    }
    if (renderedBreakdown.fontWords > 0) {
      parts.push(`шрифт ${renderedBreakdown.fontWords}`);
    }
    if (renderedBreakdown.mixedFallbackWords > 0) {
      parts.push(`смеш. резерв ${renderedBreakdown.mixedFallbackWords}`);
    }
    const modeNote = !enableCodexEngine
      ? ' · движок выключен'
      : trajectoryStats.available && originalBank?.useTrajectories === false
        ? ' · траектории отключены'
        : '';
    return `На странице: ${parts.join(', ')}${modeNote}`;
  }, [
    bank,
    codexStatus,
    enableCodexEngine,
    originalBank?.useTrajectories,
    renderedBreakdown,
    trajectoriesEnabled,
    trajectoryStats.available,
  ]);

  return (
    <div className="flex-1 min-h-0 w-full max-w-full flex flex-col overflow-hidden">
      <input
        ref={docFileInputRef}
        type="file"
        accept=".docx,.txt,.md,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleImportDocumentFile(file);
          e.target.value = '';
        }}
      />

      {/* Mobile pane switch */}
      <div className="lg:hidden bg-white border-b border-slate-200 px-3 py-2 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
          <button
            type="button"
            onClick={() => setMobilePane('preview')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
              mobilePane === 'preview'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600'
            }`}
          >
            Листы ({pageCount})
          </button>
          <button
            type="button"
            onClick={() => setMobilePane('editor')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
              mobilePane === 'editor'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600'
            }`}
          >
            Текст и стиль
          </button>
        </div>

        <button
          type="button"
          onClick={onSendToDuplex}
          disabled={isExporting || !bank}
          className="min-h-[36px] px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          В дуплекс
        </button>
      </div>

      {/* Main 2-column workspace */}
      <div className="flex-1 min-h-0 w-full grid grid-cols-1 lg:grid-cols-[430px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]">
        {/* Left Rail: Conspectus Editor, Word DOCX Import & Living Hand Physics */}
        <aside
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={() => setIsDraggingFile(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingFile(false);
            const file = e.dataTransfer.files?.[0];
            if (file) void handleImportDocumentFile(file);
          }}
          className={`${
            mobilePane === 'editor' ? 'flex' : 'hidden'
          } lg:flex flex-col border-r border-slate-200 bg-white min-h-0 overflow-hidden pb-16 lg:pb-0 transition-colors ${
            isDraggingFile ? 'ring-2 ring-inset ring-blue-600 bg-blue-50/30' : ''
          }`}
        >
          {/* Editor Header, Word DOCX Upload & Markup helpers */}
          <div className="px-3 sm:px-4 py-3 border-b border-slate-200 space-y-2.5 shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
              <div className="text-xs text-slate-600 font-mono-tabular whitespace-nowrap shrink-0">
                {composed ? (
                  <>
                    <span className="font-semibold text-slate-900">{composed.stats.totalWords} сл.</span>
                    {composed.stats.tablesCount > 0 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>{composed.stats.tablesCount} табл.</span>
                      </>
                    )}
                    <span aria-hidden="true"> · </span>
                    <span>{pageCount} стр.</span>
                  </>
                ) : (
                  <span className="text-slate-500">
                    {codexStatus === 'loading' ? 'Загрузка C…' : 'Банк C не загружен'}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => docFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-50 border border-blue-200 text-xs font-semibold text-blue-800 hover:bg-blue-100 whitespace-nowrap cursor-pointer"
                  title="Импортировать Word (.docx) с таблицами, формулами и списками или .txt/.md"
                >
                  <FileUp className="w-3.5 h-3.5" />
                  <span>Word .docx</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadSampleDocx()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 text-[11px] font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                  title="Загрузить реальный пример Word (.docx) с таблицей и формулой"
                >
                  <FileText className="w-3 h-3" />
                  <span>Тест .docx</span>
                </button>
              </div>
            </div>

            {importNotice && (
              <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 text-[11px] text-emerald-900">
                {importNotice}
              </div>
            )}
            {importError && (
              <div
                role="alert"
                className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] text-red-800"
              >
                {importError}
              </div>
            )}

            <div className="flex items-center gap-1 flex-wrap">
              <button
                type="button"
                onClick={() => insertSnippet('# ', '', 'Заголовок')}
                className="px-2 py-1 rounded-md border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                # Заголовок
              </button>
              <button
                type="button"
                onClick={() =>
                  insertRawAtCursor(
                    '\n| Параметр | Значение | Примечание |\n| --- | --- | --- |\n| Запись 1 | x = 1 | описание |\n| Запись 2 | y = 2 | формула |\n'
                  )
                }
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <Table2 className="w-3 h-3" />
                <span>Таблица</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSymbolsBar((v) => !v)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-semibold cursor-pointer ${
                  showSymbolsBar
                    ? 'border-blue-600 bg-blue-50 text-blue-800'
                    : 'border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <Sigma className="w-3 h-3" />
                <span>Символы</span>
              </button>
              <button
                type="button"
                onClick={() => insertSnippet('==', '==')}
                className="px-2 py-1 rounded-md border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Маркер
              </button>
              <button
                type="button"
                onClick={() => insertSnippet('__', '__')}
                className="px-2 py-1 rounded-md border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Подчеркнуть
              </button>
              <button
                type="button"
                onClick={() => insertSnippet('~~', '~~')}
                className="px-2 py-1 rounded-md border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Зачеркнуть
              </button>
            </div>

            {showSymbolsBar && (
              <div className="p-2 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap gap-1">
                {QUICK_SYMBOLS.map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    onClick={() => insertRawAtCursor(sym)}
                    className="w-7 h-7 rounded-md bg-white border border-slate-200 hover:border-blue-500 hover:bg-blue-50 text-xs font-medium text-slate-800 flex items-center justify-center cursor-pointer"
                  >
                    {sym}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Scrollable Editor + Physics Settings */}
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden lock-pan-y p-4 space-y-5">
            <div>
              <label htmlFor="conspect-editor" className="sr-only">
                Текст конспекта для преобразования в рукописный вид
              </label>
              <textarea
                id="conspect-editor"
                ref={textareaRef}
                value={text}
                onChange={(e) => onChangeText(e.target.value)}
                rows={11}
                placeholder="Вставьте текст лекции или перетащите сюда файл Word (.docx) — заголовки, таблицы и формулы подхватятся автоматически…"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 resize-y"
              />
            </div>

            {/* Active handwriting bank status + JSON import + trajectory & line-step controls */}
            <div className="pt-1 border-t border-slate-200 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold text-slate-500">{slotModeLabel}</p>
                  <p className="text-xs font-semibold text-slate-900 truncate mt-0.5">
                    {bank
                      ? bank.name
                      : codexStatus === 'loading'
                        ? 'Загрузка отдельного банка C…'
                        : 'Отдельный банк C не загружен'}
                  </p>
                  <p className="text-xs text-slate-500 font-mono-tabular mt-0.5">
                    {bank && composed
                      ? userGlyphCount > 0
                        ? `${userGlyphCount} образцов · ${composed.stats.ligaturesUsed} связок · ${composed.stats.wholeWordsUsed} целых слов`
                        : 'Базовый живой курсив · загрузите фото своего почерка'
                      : 'Основной банк A/B изолирован и не подменяет C'}
                  </p>
                  {bank && (
                    <div className="text-[11px] text-slate-600 mt-1 space-y-0.5" data-testid="bank-trajectory-status">
                      <p data-testid="bank-trajectory-capabilities">{bankCapabilitiesLabel}</p>
                      <p className="text-slate-500" data-testid="page-render-summary">
                        {pageRenderSummaryLabel}
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <label className="relative inline-flex items-center px-2.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-semibold text-blue-800 whitespace-nowrap cursor-pointer">
                    <span>Импорт .json</span>
                    <input
                      type="file"
                      accept=".json,application/json,text/plain"
                      aria-label="Импорт почерка"
                      className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleImportDocumentFile(file);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {compareMode !== 'codex-only' && (
                    <button
                      type="button"
                      onClick={onOpenClonerTab}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 whitespace-nowrap cursor-pointer"
                    >
                      {userGlyphCount > 0 ? 'Обновить' : 'Клонировать'}
                    </button>
                  )}
                </div>
              </div>

              {bank &&
                composed &&
                userGlyphCount > 0 &&
                (composed.stats.reconstructed.size > 0 || composed.stats.outsideBank.size > 0) && (
                  <div className="text-[11px] text-slate-500 break-words space-y-0.5" aria-live="polite">
                    {composed.stats.reconstructed.size > 0 && (
                      <p>Дорисованные формы: {[...composed.stats.reconstructed].join(' ')}</p>
                    )}
                    {composed.stats.outsideBank.size > 0 && (
                      <p className="text-amber-700">
                        Вне банка: {[...composed.stats.outsideBank].join(' ')}
                      </p>
                    )}
                  </div>
                )}

              {bank && composed && (composed.diagnostics.length > 0 || frameBoundaryAudit?.hasOverflow) && (() => {
                const overflowDiags = composed.diagnostics.filter(
                  (d) => d.code === 'indivisible-char-overflow'
                );
                const outputBoundsDiags = composed.diagnostics.filter(
                  (d) => d.code === 'output-bounds-overflow'
                );
                const loopDiags = composed.diagnostics.filter(
                  (d) => d.code === 'interline-loop-conflict'
                );
                const overflowPages = [...new Set(overflowDiags.map((d) => d.pageNumber))].sort(
                  (a, b) => a - b
                );
                const outputBoundsPages = [
                  ...new Set(outputBoundsDiags.map((d) => d.pageNumber)),
                ].sort((a, b) => a - b);
                const loopPages = [...new Set(loopDiags.map((d) => d.pageNumber))].sort(
                  (a, b) => a - b
                );
                const hasRenderOverflow = Boolean(frameBoundaryAudit?.hasOverflow);
                const hasBlockingOverflow =
                  overflowDiags.length > 0 || outputBoundsDiags.length > 0 || hasRenderOverflow;
                const renderContourLabel =
                  frameBoundaryAudit?.hasExactContourOverflow &&
                  frameBoundaryAudit?.hasFallbackEstimatedOverflow
                    ? 'точный контур и оценка шрифта/PNG'
                    : frameBoundaryAudit?.hasExactContourOverflow
                      ? 'точный контур'
                      : 'оценка шрифта/PNG';
                return (
                  <div
                    role="status"
                    data-testid="layout-diagnostics-warning"
                    className={`rounded-lg border px-2.5 py-2 text-[11px] space-y-1 ${
                      hasBlockingOverflow
                        ? 'bg-red-50 border-red-200 text-red-900'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    {overflowDiags.length > 0 && (
                      <p data-testid="overflow-diagnostic-text" className="font-semibold">
                        Неделимый символ шире границы ({overflowDiags.length}, стр.{' '}
                        {overflowPages.join(', ')}): уменьшите размер букв или уменьшите поля.
                      </p>
                    )}
                    {outputBoundsDiags.length > 0 && (
                      <p data-testid="output-bounds-diagnostic-text" className="font-semibold">
                        Выход за границы вывода ({outputBoundsDiags.length}, стр.{' '}
                        {outputBoundsPages.join(', ')}): {outputBoundsDiags[0].message}.
                      </p>
                    )}
                    {hasRenderOverflow && frameBoundaryAudit && (
                      <p data-testid="render-boundary-audit-text" className="font-semibold">
                        Подтверждённый выход при отрисовке ({frameBoundaryAudit.totalViolations}, стр.{' '}
                        {frameBoundaryAudit.affectedPages.join(', ')}, макс. +
                        {frameBoundaryAudit.maxOverflowMm.toFixed(2)} мм, {renderContourLabel}).
                      </p>
                    )}
                    {loopDiags.length > 0 && (
                      <p data-testid="loop-conflict-diagnostic-text">
                        Межстрочные касания нижних петель ({loopDiags.length}, стр.{' '}
                        {loopPages.join(', ')}): форма сохранена без сжатия.
                      </p>
                    )}
                  </div>
                );
              })()}

              {originalBank && trajectoryStats.available && (
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={originalBank.useTrajectories !== false}
                    disabled={!enableCodexEngine}
                    onChange={(e) =>
                      onReplaceBank(
                        {
                          ...originalBank,
                          useTrajectories: e.target.checked,
                        },
                        getBankSlotForCompareMode(compareMode)
                      )
                    }
                    className="accent-blue-700 disabled:opacity-50"
                  />
                  <span>
                    Писать по траекториям и подбирать соединения
                    {!enableCodexEngine ? ' (доступно в B/C)' : ''}
                  </span>
                </label>
              )}

              {paper.pattern === 'grid' && (
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={paper.lineStepMm >= paper.gridPitchMm * 1.9}
                    onChange={(e) =>
                      onChangePaper({
                        ...paper,
                        lineStepMm: paper.gridPitchMm * (e.target.checked ? 2 : 1),
                      })
                    }
                    className="accent-blue-700"
                  />
                  <span>Писать через клетку (для длинных петель)</span>
                </label>
              )}
            </div>

            {originalBank && <VariantPanel bank={originalBank} choices={choices} onChange={onChoice} />}

            {/* Collapsible Physics & Pen Controls (hidden/disabled while C has no loaded bank) */}
            {bank && (
            <div className="border-t border-slate-200 pt-4 space-y-4">
              <button
                type="button"
                aria-expanded={showPhysics}
                onClick={() => setShowPhysics((v) => !v)}
                className="w-full flex items-center justify-between text-left cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 text-xs font-bold text-slate-900">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" />
                  <span>Физика руки и оттенок пасты</span>
                </span>
                <span className="text-xs text-slate-500">{showPhysics ? 'Скрыть' : 'Открыть'}</span>
              </button>

              {showPhysics && (
                <div className="space-y-4">
                  {/* Inkjet Pen Shade Swatches */}
                  <div>
                    <div className="flex items-center justify-between text-xs mb-2">
                      <span className="font-medium text-slate-700">Паста (струйный принтер)</span>
                      <span className="font-mono-tabular text-slate-500">{bank.style.inkColorHex}</span>
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {INK_SHADE_PRESETS.map((shade) => {
                        const active =
                          bank.style.inkColorHex.toLowerCase() === shade.hex.toLowerCase();
                        return (
                          <button
                            key={shade.id}
                            type="button"
                            onClick={() => onUpdateStyle({ inkColorHex: shade.hex })}
                            title={`${shade.code}: ${shade.name} (${shade.penType})`}
                            className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg border text-xs font-mono-tabular transition-colors cursor-pointer ${
                              active
                                ? 'border-slate-900 bg-slate-100 font-semibold text-slate-900'
                                : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                            }`}
                          >
                            <span
                              className="w-3.5 h-3.5 rounded-full shrink-0 border border-black/15"
                              style={{ backgroundColor: shade.hex }}
                            />
                            <span>{shade.code}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Fallback base handwriting face */}
                  <div>
                    <label
                      htmlFor="fallback-face"
                      className="block text-xs font-medium text-slate-700 mb-1.5"
                    >
                      Базовый стиль недостающих букв
                    </label>
                    <select
                      id="fallback-face"
                      value={bank.style.fallbackFontFamily}
                      onChange={(e) =>
                        onUpdateStyle({
                          fallbackFontFamily: e.target
                            .value as HandwritingStyleDNA['fallbackFontFamily'],
                        })
                      }
                      className="w-full min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-900"
                    >
                      <option value="Caveat">Беглый студенческий (Caveat)</option>
                      <option value="Marck Script">Наклонный курсив (Marck Script)</option>
                      <option value="Bad Script">Тонкая шариковая (Bad Script)</option>
                      <option value="Neucha">Разборчивый полупечатный (Neucha)</option>
                    </select>
                  </div>

                  {/* Key Sliders */}
                  <div className="grid grid-cols-2 gap-3.5">
                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Размер букв</span>
                        <span className="font-mono-tabular text-slate-900">
                          {bank.style.xHeightMm.toFixed(1)} мм
                        </span>
                      </span>
                      <input
                        type="range"
                        min={2.4}
                        max={4.8}
                        step={0.1}
                        value={bank.style.xHeightMm}
                        onChange={(e) => onUpdateStyle({ xHeightMm: Number(e.target.value) })}
                        className="w-full accent-blue-700"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Наклон</span>
                        <span className="font-mono-tabular text-slate-900">
                          {bank.style.slantDeg > 0 ? '+' : ''}
                          {bank.style.slantDeg.toFixed(0)}°
                        </span>
                      </span>
                      <input
                        type="range"
                        min={-12}
                        max={20}
                        step={1}
                        value={bank.style.slantDeg}
                        onChange={(e) => onUpdateStyle({ slantDeg: Number(e.target.value) })}
                        className="w-full accent-blue-700"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Волна строки</span>
                        <span className="font-mono-tabular text-slate-900">
                          {bank.style.baselineWaveMm.toFixed(2)} мм
                        </span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1.2}
                        step={0.05}
                        value={bank.style.baselineWaveMm}
                        onChange={(e) =>
                          onUpdateStyle({ baselineWaveMm: Number(e.target.value) })
                        }
                        className="w-full accent-blue-700"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Усталость руки</span>
                        <span className="font-mono-tabular text-slate-900">
                          {Math.round(bank.style.fatigueAmount * 100)}%
                        </span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={bank.style.fatigueAmount}
                        onChange={(e) =>
                          onUpdateStyle({ fatigueAmount: Number(e.target.value) })
                        }
                        className="w-full accent-blue-700"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Нажим пасты</span>
                        <span className="font-mono-tabular text-slate-900">
                          {Math.round(bank.style.inkDensity * 100)}%
                        </span>
                      </span>
                      <input
                        type="range"
                        min={0.55}
                        max={1}
                        step={0.02}
                        value={bank.style.inkDensity}
                        onChange={(e) => onUpdateStyle({ inkDensity: Number(e.target.value) })}
                        className="w-full accent-blue-700"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="flex justify-between text-xs text-slate-600">
                        <span>Редкие помарки</span>
                        <span className="font-mono-tabular text-slate-900">
                          {Math.round(bank.style.mistakeRate * 100)}%
                        </span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={bank.style.mistakeRate}
                        onChange={(e) => onUpdateStyle({ mistakeRate: Number(e.target.value) })}
                        className="w-full accent-blue-700"
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>
            )}
          </div>

          {/* Left Rail Footer Actions */}
          <div className="p-4 border-t border-slate-200 bg-slate-50 space-y-2 shrink-0">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isExporting || !bank}
                onClick={onExportPdf}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isExporting ? 'Сборка…' : 'Скачать PDF'}</span>
              </button>
              <button
                type="button"
                disabled={isExporting || !bank}
                onClick={onSendToDuplex}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>В дуплекс (2 ст.)</span>
              </button>
            </div>
          </div>
        </aside>

        {/* Right Stage: Live High-DPI Sheet Preview */}
        <section
          aria-label="Живой предпросмотр рукописного листа"
          className={`${
            mobilePane === 'preview' ? 'flex' : 'hidden'
          } lg:flex flex-col min-w-0 min-h-0 bg-[#eceff4] overflow-hidden pb-16 lg:pb-0`}
        >
          {/* Paper Quick-Switch & Page Navigation Strip */}
          <div className="bg-white border-b border-slate-200 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-1 sm:gap-1.5 min-w-0">
              {quickPresets.map((pid) => {
                const def = PAPER_PRESETS.find((p) => p.id === pid);
                if (!def) return null;
                const active = paper.presetId === pid;
                const shortLabel =
                  pid === 'a5-grid-real'
                    ? 'A5 на клетку'
                    : pid === 'a5-grid-printbg'
                      ? 'A5 белый + клетка'
                      : pid === 'a5-bleed-on-a4'
                        ? 'A5 на A4 (+3 мм)'
                        : pid === 'a5-blank'
                          ? 'A5 чистый'
                          : pid === 'a5-ring-grid'
                            ? 'A5 блочный'
                            : 'A4 + клетка';
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => handleSelectQuickPreset(pid)}
                    title={def.subtitle}
                    className={`px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-lg text-[11px] sm:text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {shortLabel}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={handleTogglePunchMarks}
                aria-pressed={paper.printPunchMarks && paper.punchHolePreset !== 'none'}
                className={`inline-flex items-center gap-1 px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-lg border text-[11px] sm:text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  paper.printPunchMarks && paper.punchHolePreset !== 'none'
                    ? 'border-blue-600 bg-blue-50 text-blue-800'
                    : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                }`}
                title="Печатать точные метки под прокол дыроколом (⊕) с отступом и зеркализацией лицо/оборот"
              >
                <CircleDot className="w-3.5 h-3.5" />
                <span>
                  {paper.printPunchMarks && paper.punchHolePreset !== 'none'
                    ? `Дырокол: ${paper.punchHolePreset.includes('4ring') ? '4 отв.' : paper.punchHolePreset.includes('6ring') ? '6 отв.' : '2 отв.'}`
                    : 'Дырокол'}
                </span>
              </button>

              <div
                role="group"
                aria-label="Сравнение вариантов почерка"
                className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5 shrink-0"
              >
                <button
                  type="button"
                  aria-pressed={compareMode === 'real-only'}
                  onClick={() => onChangeCompareMode('real-only')}
                  title="Мой вариант: чистые вырезанные буквы с ваших 12 МП фото без автосвязок и сжатия петель"
                  className={`px-2 py-1 rounded-md text-[11px] sm:text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    compareMode === 'real-only'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Мой вариант
                </button>
                <button
                  type="button"
                  aria-pressed={compareMode === 'merged'}
                  onClick={() => onChangeCompareMode('merged')}
                  title="Объединённый: ваши реальные буквы с 12 МП фото + движок Codex (автосвязки ручки и подгонка петель)"
                  className={`px-2 py-1 rounded-md text-[11px] sm:text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    compareMode === 'merged'
                      ? 'bg-blue-700 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Мой + Codex
                </button>
                <button
                  type="button"
                  aria-pressed={compareMode === 'codex-only'}
                  onClick={() => onChangeCompareMode('codex-only')}
                  title="Чисто Codex: точный банк и движок из ветки codex/docx-personal-handwriting"
                  className={`px-2 py-1 rounded-md text-[11px] sm:text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    compareMode === 'codex-only'
                      ? 'bg-indigo-700 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Чисто Codex
                </button>
              </div>

              <button
                type="button"
                onClick={() => setPreviewForPrint((v) => !v)}
                aria-pressed={previewForPrint}
                className={`inline-flex items-center gap-1 px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-lg border text-[11px] sm:text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  previewForPrint
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                }`}
                title="Показать точно то, что уйдёт на струйный принтер"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>{previewForPrint ? 'Вид печати' : 'Вид тетради'}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={onRerollSeed}
                aria-label="Новый вариант неровностей почерка"
                className="min-h-[30px] sm:min-h-[34px] inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 whitespace-nowrap cursor-pointer"
                title="Сгенерировать новый живой вариант неровностей и вариаций букв"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Новый вариант</span>
              </button>

              <div className="flex items-center gap-0.5 sm:gap-1 border border-slate-200 rounded-lg bg-white p-0.5">
                <button
                  type="button"
                  aria-label="Предыдущая страница"
                  disabled={safePageIdx === 0}
                  onClick={() => setActivePageIndex((i) => Math.max(0, i - 1))}
                  className="p-1 sm:p-1.5 rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="px-1.5 sm:px-2 text-[11px] sm:text-xs font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                  {pageCount > 0
                    ? `${safePageIdx + 1} / ${pageCount} · ${currentPage?.side === 'front' ? 'лицо' : 'оборот'}`
                    : '—'}
                </span>
                <button
                  type="button"
                  aria-label="Следующая страница"
                  disabled={safePageIdx >= pageCount - 1 || pageCount === 0}
                  onClick={() =>
                    setActivePageIndex((i) => Math.min(Math.max(0, pageCount - 1), i + 1))
                  }
                  className="p-1 sm:p-1.5 rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Sheet Stage — strictly locked vertically (no accidental horizontal wobble) */}
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden lock-pan-y p-3 sm:p-6 flex flex-col items-center">
            <div className="w-full max-w-[660px] flex flex-col items-center">
              {isCodexSlotEmpty ? (
                <div
                  data-testid="codex-slot-empty"
                  className="mt-8 w-full rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4 text-center"
                >
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-slate-900">
                      {codexStatus === 'loading'
                        ? 'Загрузка отдельного банка C…'
                        : 'Отдельный банк C недоступен'}
                    </p>
                    <p className="text-xs text-slate-600 max-w-md mx-auto leading-relaxed">
                      {codexStatus === 'loading'
                        ? 'Ожидается загрузка отдельного банка Codex. Основной банк A/B не подставляется вместо C.'
                        : 'Отдельный банк Codex не найден. Загрузите свой JSON-файл в слот C или вернитесь в режим A/B.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <label className="relative inline-flex items-center px-3.5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold whitespace-nowrap cursor-pointer">
                      <span>Загрузить .json в C</span>
                      <input
                        type="file"
                        accept=".json,application/json,text/plain"
                        aria-label="Загрузить JSON в слот C"
                        className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void handleImportDocumentFile(file);
                          e.target.value = '';
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => onChangeCompareMode('real-only')}
                      className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                    >
                      Вернуться в A (Мой вариант)
                    </button>
                    <button
                      type="button"
                      onClick={() => onChangeCompareMode('merged')}
                      className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                    >
                      Вернуться в B (Мой + Codex)
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {isCodexLegacyPlaceholder && (
                    <div className="mb-3 w-full rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
                      <span className="leading-snug">
                        В ветке GitHub у Codex лежит старый шрифтовой шаблон (свой .json он не пушил в репозиторий). Загрузите .json от Codex сюда — «Мой вариант» сохранится.
                      </span>
                      <label className="relative inline-flex items-center px-2.5 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer">
                        <span>Загрузить .json от Codex</span>
                        <input
                          type="file"
                          accept=".json,application/json,text/plain"
                          aria-label="Загрузить JSON почерка от Codex"
                          className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) void handleImportDocumentFile(file);
                            e.target.value = '';
                          }}
                        />
                      </label>
                    </div>
                  )}

                  <div className="mb-2.5 w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] sm:text-xs text-slate-500 font-mono-tabular">
                    <span>
                      {paper.printA5OnA4WithBleed && paper.paperFormat === 'A5'
                        ? `A5 (${paper.widthMm}×${paper.heightMm} мм) на A4 · вылет +${(paper.bleedMm ?? 3).toFixed(0)} мм`
                        : `${paper.paperFormat} (${paper.widthMm}×${paper.heightMm} мм)`}
                      {paper.pattern === 'grid' ? ` · клетка ${paper.gridPitchMm.toFixed(1)} мм` : ''}
                      {' · '}
                      {paper.inkOnlyForPrint && paper.pattern !== 'blank'
                        ? 'только чернила'
                        : paper.pattern === 'blank'
                          ? 'чистый лист'
                          : 'печать с клеткой'}
                      {paper.punchHolePreset !== 'none' && paper.printPunchMarks && activePunchMeta
                        ? ` · ⊕ ${activePunchMeta.shortLabel}`
                        : ''}
                    </span>
                    <span>
                      Переносов: {composed?.stats.hyphenatedWords ?? 0} · Вариант #{seed % 1000}
                    </span>
                  </div>

                  <div className="w-full bg-white shadow-[0_14px_38px_-14px_rgba(15,23,42,0.22)] border border-slate-300/80 rounded-sm overflow-hidden select-none">
                    <canvas
                      ref={canvasRef}
                      data-testid="conspect-sheet-canvas"
                      className="w-full h-auto block pointer-events-none"
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
