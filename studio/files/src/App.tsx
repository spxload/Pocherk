import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PenTool, Sparkles, Sliders, Printer } from 'lucide-react';
import type { ParsedDocument } from './types/print';
import type { HandwritingBank, HandwritingStyleDNA } from './modules/handwriting-bank/types';
import { createDefaultHandwritingBank } from './modules/handwriting-bank/defaultProfile';
import {
  loadCodexHandwritingBank,
  loadHandwritingBank,
  saveCodexHandwritingBank,
  saveHandwritingBank,
} from './modules/handwriting-bank/storage';
import {
  applyChoices,
  getLockedChars,
  loadChoices,
  saveChoices,
  type Choices,
} from './modules/handwriting-bank/variants';
import {
  applyAsyncBankLoadForSlot,
  applyReplaceBankForSlot,
  applyUpdateStyleForSlot,
  getBankSlotForCompareMode,
  resolveCompareSlot,
  shouldApplySlotAsyncLoad,
  type BankSlot,
  type BankSlotsState,
  type CompareEngineMode,
} from './modules/handwriting-bank/compareSlot';
import {
  loadSavedPaperCalibration,
  savePaperCalibration,
  type PaperCalibration,
} from './modules/layout-engine/paperPresets';
import { SAMPLE_CONSPECT_TEXT } from './modules/layout-engine/textParser';
import {
  composeHandwrittenDocument,
  createBrowserFallbackTextMeasurer,
} from './modules/layout-engine/pageComposer';
import {
  buildParsedDocumentFromHandwrittenPages,
  exportHandwrittenPagesToPdfBytes,
} from './modules/ink-renderer/handwritingPdfExporter';
import {
  createPdfArtifact,
  isStandaloneMode,
  isTouchIosDevice,
  sharePdfArtifact,
  triggerPdfAnchorDownload,
} from './utils/pdfExporter';
import { ConspectWorkspace } from './modules/workspace-ui/ConspectWorkspace';
import { HandwritingClonerView } from './modules/workspace-ui/HandwritingClonerView';
import { PaperCalibrationView } from './modules/workspace-ui/PaperCalibrationView';
import { DuplexWorkspace } from './modules/duplex-workspace/DuplexWorkspace';

type AppTab = 'conspect' | 'cloner' | 'calibration' | 'duplex';

const CONSPECT_TEXT_KEY = 'rukopis_conspect_text_v1';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('conspect');
  const [text, setText] = useState<string>(() => {
    try {
      return localStorage.getItem(CONSPECT_TEXT_KEY) || SAMPLE_CONSPECT_TEXT;
    } catch {
      return SAMPLE_CONSPECT_TEXT;
    }
  });
  const [bankSlots, setBankSlots] = useState<BankSlotsState>(() => ({
    primaryBank: createDefaultHandwritingBank(),
    primaryGen: 0,
    codexBank: null,
    codexStatus: 'idle',
    codexGen: 0,
  }));
  const bankSlotsRef = useRef<BankSlotsState>(bankSlots);
  bankSlotsRef.current = bankSlots;

  const [compareMode, setCompareMode] = useState<CompareEngineMode>(() => {
    try {
      const saved = localStorage.getItem('pocherk:compare-mode');
      if (saved === 'real-only' || saved === 'merged' || saved === 'codex-only') {
        return saved;
      }
      return 'merged';
    } catch {
      return 'merged';
    }
  });
  const handleChangeCompareMode = useCallback((next: CompareEngineMode) => {
    setCompareMode(next);
    try {
      localStorage.setItem('pocherk:compare-mode', next);
    } catch {
      // ignore storage limits
    }
  }, []);

  // Load persisted Codex JSON bank (or built-in C bank) when 'codex-only' is entered,
  // guarded by generation counter so a late async response never overwrites a manual import.
  useEffect(() => {
    if (compareMode !== 'codex-only' || bankSlots.codexStatus !== 'idle') return;
    const requestGen = bankSlotsRef.current.codexGen + 1;
    setBankSlots((prev) => {
      if (prev.codexStatus !== 'idle') return prev;
      const next: BankSlotsState = {
        ...prev,
        codexStatus: 'loading',
        codexGen: requestGen,
      };
      bankSlotsRef.current = next;
      return next;
    });
    void loadCodexHandwritingBank()
      .then((loaded) => {
        setBankSlots((prev) => {
          const next = applyAsyncBankLoadForSlot(prev, 'codex', requestGen, loaded);
          bankSlotsRef.current = next;
          return next;
        });
      })
      .catch(() => {
        setBankSlots((prev) => {
          const next = applyAsyncBankLoadForSlot(prev, 'codex', requestGen, null);
          bankSlotsRef.current = next;
          return next;
        });
      });
  }, [compareMode, bankSlots.codexStatus]);

  const compareSlot = resolveCompareSlot({
    compareMode,
    primaryBank: bankSlots.primaryBank,
    codexBank: bankSlots.codexBank,
    codexStatus: bankSlots.codexStatus,
  });
  const activeSourceBank = compareSlot.activeBank;
  const enableCodexEngine = compareSlot.enableCodexEngine;
  const variantSlot = compareSlot.variantSlot;

  const [selection, setSelection] = useState<{ key: string; value: Choices } | null>(null);
  const activeSelectionKey = activeSourceBank ? `${variantSlot}:${activeSourceBank.id}` : '';
  const choices = React.useMemo(() => {
    if (!activeSourceBank) return {};
    return selection?.key === activeSelectionKey
      ? selection.value
      : loadChoices(activeSourceBank.id, variantSlot);
  }, [selection, activeSelectionKey, activeSourceBank, variantSlot]);
  const handleChangeChoices = useCallback(
    (value: Choices) => {
      if (!activeSourceBank) return;
      saveChoices(activeSourceBank.id, value, variantSlot);
      setSelection({ key: `${variantSlot}:${activeSourceBank.id}`, value });
    },
    [activeSourceBank, variantSlot]
  );
  const writingBank = React.useMemo(
    () => (activeSourceBank ? applyChoices(activeSourceBank, choices) : null),
    [activeSourceBank, choices]
  );

  const [paper, setPaper] = useState<PaperCalibration>(() => loadSavedPaperCalibration());
  const [seed, setSeed] = useState<number>(2026);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [incomingDuplexDoc, setIncomingDuplexDoc] = useState<ParsedDocument | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Load persisted IndexedDB primary handwriting bank on mount;
  // generation guard prevents late built-in template load from overwriting manual imports (in state OR IndexedDB).
  useEffect(() => {
    const requestGen = bankSlotsRef.current.primaryGen;
    const isStillCurrent = () =>
      shouldApplySlotAsyncLoad(requestGen, bankSlotsRef.current.primaryGen);
    void loadHandwritingBank(isStillCurrent).then((loaded) => {
      setBankSlots((prev) => {
        const next = applyAsyncBankLoadForSlot(prev, 'primary', requestGen, loaded);
        bankSlotsRef.current = next;
        return next;
      });
    });
  }, []);

  // Support deep-link ?tab=duplex|cloner|calibration for direct navigation/testing
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab === 'duplex' || tab === 'cloner' || tab === 'calibration' || tab === 'conspect') {
      setActiveTab(tab);
    }
  }, []);

  const handleTextChange = (next: string) => {
    setText(next);
    try {
      localStorage.setItem(CONSPECT_TEXT_KEY, next);
    } catch {
      // ignore storage limits
    }
  };

  const commitReplaceBankForSlot = useCallback((targetSlot: BankSlot, nextBank: HandwritingBank) => {
    const outcome = applyReplaceBankForSlot(bankSlotsRef.current, targetSlot, nextBank);
    bankSlotsRef.current = outcome.state;
    setBankSlots(outcome.state);
    if (outcome.persistedSlot === 'codex' && outcome.persistedBank) {
      void saveCodexHandwritingBank(outcome.persistedBank);
    } else if (outcome.persistedSlot === 'primary' && outcome.persistedBank) {
      void saveHandwritingBank(outcome.persistedBank);
    }
  }, []);

  const commitUpdateStyleForSlot = useCallback(
    (targetSlot: BankSlot, patch: Partial<HandwritingStyleDNA>) => {
      const outcome = applyUpdateStyleForSlot(bankSlotsRef.current, targetSlot, patch);
      bankSlotsRef.current = outcome.state;
      setBankSlots(outcome.state);
      if (outcome.persistedSlot === 'codex' && outcome.persistedBank) {
        void saveCodexHandwritingBank(outcome.persistedBank);
      } else if (outcome.persistedSlot === 'primary' && outcome.persistedBank) {
        void saveHandwritingBank(outcome.persistedBank);
      }
    },
    []
  );

  // ConspectWorkspace writes to an explicit pre-locked slot (never derived after an async gap)
  const handleReplaceConspectBank = useCallback(
    (next: HandwritingBank, explicitSlot?: BankSlot) => {
      const targetSlot = explicitSlot ?? getBankSlotForCompareMode(compareMode);
      commitReplaceBankForSlot(targetSlot, next);
    },
    [compareMode, commitReplaceBankForSlot]
  );

  const handleUpdateConspectStyle = useCallback(
    (patch: Partial<HandwritingStyleDNA>, explicitSlot?: BankSlot) => {
      const targetSlot = explicitSlot ?? getBankSlotForCompareMode(compareMode);
      commitUpdateStyleForSlot(targetSlot, patch);
    },
    [compareMode, commitUpdateStyleForSlot]
  );

  // Cloner ("Мой почерк") and Calibration ("Бумага и тест") are ALWAYS bound to the primary slot (A/B)
  const handleReplacePrimaryBank = useCallback(
    (next: HandwritingBank) => {
      commitReplaceBankForSlot('primary', next);
    },
    [commitReplaceBankForSlot]
  );

  const handleSelectPrimaryInkHex = useCallback(
    (inkColorHex: string) => {
      commitUpdateStyleForSlot('primary', { inkColorHex });
    },
    [commitUpdateStyleForSlot]
  );

  const handleChangePaper = useCallback((next: PaperCalibration) => {
    setPaper(next);
    savePaperCalibration(next);
  }, []);

  const showNotice = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? null : cur));
    }, 3500);
  };

  const [pendingOverflowExport, setPendingOverflowExport] = useState<{
    target: 'pdf' | 'duplex';
    pages: number[];
    count: number;
    summary: string;
  } | null>(null);

  useEffect(() => {
    setPendingOverflowExport(null);
  }, [text, paper, writingBank, seed, compareMode, choices]);

  const lockedChars = React.useMemo(
    () => getLockedChars(writingBank, choices),
    [writingBank, choices]
  );

  const measureFallbackTextWidthMm = React.useMemo(
    () => createBrowserFallbackTextMeasurer(),
    []
  );

  const formatBlockingOverflowSummary = (
    blocking: Array<{ code: string; pageNumber: number; message: string }>
  ) => {
    const hasIndivisible = blocking.some((d) => d.code === 'indivisible-char-overflow');
    const hasOutputBounds = blocking.some((d) => d.code === 'output-bounds-overflow');
    if (hasIndivisible && hasOutputBounds) {
      return 'Неделимый символ шире границы и выход за границы вывода';
    }
    if (hasOutputBounds) {
      return 'Выход за границы вывода (риск обрезки нижней петли или строки таблицы)';
    }
    return 'Неделимый символ шире границы';
  };

  const handleExportConspectPdf = async (allowOverflow = false) => {
    if (!writingBank) {
      showNotice('Банк C ещё не загружен — импортируйте JSON или переключитесь на A/B.');
      return;
    }
    setIsExportingPdf(true);
    try {
      const composed = composeHandwrittenDocument(text, writingBank, paper, seed, {
        enableCodexEngine,
        lockedChars,
        measureFallbackTextWidthMm,
      });
      const overflowDiags = composed.diagnostics.filter(
        (d) => d.code === 'indivisible-char-overflow' || d.code === 'output-bounds-overflow'
      );
      if (overflowDiags.length > 0 && !allowOverflow) {
        const affectedPages = [...new Set(overflowDiags.map((d) => d.pageNumber))].sort(
          (a, b) => a - b
        );
        setPendingOverflowExport({
          target: 'pdf',
          pages: affectedPages,
          count: overflowDiags.length,
          summary: formatBlockingOverflowSummary(overflowDiags),
        });
        return;
      }
      setPendingOverflowExport(null);
      const bytes = await exportHandwrittenPagesToPdfBytes(
        composed.pages,
        writingBank,
        paper,
        seed,
        undefined,
        enableCodexEngine
      );
      const formatTag =
        paper.paperFormat === 'A5' && paper.printA5OnA4WithBleed
          ? 'a5_na_a4_bleed'
          : paper.paperFormat.toLowerCase();
      const formatHuman =
        paper.paperFormat === 'A5' && paper.printA5OnA4WithBleed
          ? 'A5 на листе A4 (+3 мм вылет)'
          : paper.paperFormat;
      const artifact = createPdfArtifact(
        bytes,
        `konspekt_${formatTag}_${composed.pages.length}str.pdf`
      );
      if (isTouchIosDevice() || isStandaloneMode()) {
        const res = await sharePdfArtifact(artifact);
        if (res === 'unsupported') {
          triggerPdfAnchorDownload(artifact.url, artifact.fileName);
        }
      } else {
        triggerPdfAnchorDownload(artifact.url, artifact.fileName);
      }
      showNotice(`PDF готов (${composed.pages.length} стр., ${formatHuman}, 1:1 мм).`);
      setTimeout(() => URL.revokeObjectURL(artifact.url), 60_000);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Ошибка сборки PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleSendConspectToDuplex = async (allowOverflow = false) => {
    if (!writingBank) {
      showNotice('Банк C ещё не загружен — импортируйте JSON или переключитесь на A/B.');
      return;
    }
    setIsExportingPdf(true);
    try {
      const composed = composeHandwrittenDocument(text, writingBank, paper, seed, {
        enableCodexEngine,
        lockedChars,
        measureFallbackTextWidthMm,
      });
      const overflowDiags = composed.diagnostics.filter(
        (d) => d.code === 'indivisible-char-overflow' || d.code === 'output-bounds-overflow'
      );
      if (overflowDiags.length > 0 && !allowOverflow) {
        const affectedPages = [...new Set(overflowDiags.map((d) => d.pageNumber))].sort(
          (a, b) => a - b
        );
        setPendingOverflowExport({
          target: 'duplex',
          pages: affectedPages,
          count: overflowDiags.length,
          summary: formatBlockingOverflowSummary(overflowDiags),
        });
        return;
      }
      setPendingOverflowExport(null);
      const firstLine = text
        .split('\n')
        .map((l) => l.replace(/^[#@\s]+/, '').trim())
        .find(Boolean);
      const parsedDoc = await buildParsedDocumentFromHandwrittenPages(
        firstLine || 'Рукописный конспект',
        composed.pages,
        writingBank,
        paper,
        seed,
        enableCodexEngine
      );
      setIncomingDuplexDoc(parsedDoc);
      setActiveTab('duplex');
    } catch (err) {
      showNotice(
        err instanceof Error ? err.message : 'Не удалось передать конспект в двухстороннюю печать.'
      );
    } finally {
      setIsExportingPdf(false);
    }
  };

  const navItems: Array<{ id: AppTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'conspect', label: 'Конспект', icon: PenTool },
    { id: 'cloner', label: 'Мой почерк', icon: Sparkles },
    { id: 'calibration', label: 'Бумага и тест', icon: Sliders },
    { id: 'duplex', label: 'Двусторонняя печать', icon: Printer },
  ];

  return (
    <div
      id="app-ui"
      className="h-dvh w-full max-w-full overflow-hidden overscroll-none flex flex-col bg-[#f3f5f8] text-slate-900 select-none"
    >
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="h-[54px] w-full bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 sm:gap-8 shrink-0 z-30">
        {/* Zone 1: Single-element display wordmark */}
        <button
          type="button"
          onClick={() => setActiveTab('conspect')}
          className="text-base sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Рукопись
        </button>

        {/* Zone 2: 4 clean single-line text nav links */}
        <nav
          aria-label="Основная навигация"
          className="hidden md:flex items-center gap-6 text-sm font-medium"
        >
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setActiveTab(item.id)}
                className={`py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                  active
                    ? 'text-slate-900 border-blue-700 font-semibold'
                    : 'text-slate-600 border-transparent hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: 1 primary CTA action */}
        <div className="shrink-0">
          {activeTab === 'conspect' && (
            <button
              type="button"
              disabled={isExportingPdf || !compareSlot.canEditOrExport}
              onClick={() => void handleExportConspectPdf()}
              className="min-h-[38px] px-3.5 sm:px-4 py-1.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {isExportingPdf ? 'Сборка PDF…' : 'Скачать PDF'}
            </button>
          )}
          {activeTab === 'cloner' && (
            <button
              type="button"
              onClick={() => setActiveTab('conspect')}
              className="min-h-[38px] px-3.5 sm:px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
            >
              К конспекту
            </button>
          )}
          {activeTab === 'calibration' && (
            <button
              type="button"
              onClick={() => setActiveTab('conspect')}
              className="min-h-[38px] px-3.5 sm:px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
            >
              Применить
            </button>
          )}
          {activeTab === 'duplex' && (
            <button
              type="button"
              onClick={() => setActiveTab('conspect')}
              className="min-h-[38px] px-3.5 sm:px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
            >
              К рукописи
            </button>
          )}
        </div>
      </header>

      {/* Overflow export guard banner (never silently exports clipped indivisible characters) */}
      {pendingOverflowExport && (
        <div
          role="alert"
          data-testid="overflow-export-guard"
          className="bg-red-700 text-white text-xs font-medium px-4 py-2 flex flex-wrap items-center justify-center gap-3 shrink-0"
        >
          <span>
            {pendingOverflowExport.summary} ({pendingOverflowExport.count}, стр.{' '}
            {pendingOverflowExport.pages.join(', ')}). Экспорт с риском обрезки приостановлен.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                pendingOverflowExport.target === 'pdf'
                  ? void handleExportConspectPdf(true)
                  : void handleSendConspectToDuplex(true)
              }
              className="px-2.5 py-1 rounded-md bg-white text-red-800 font-semibold hover:bg-red-50 cursor-pointer"
            >
              Экспортировать всё равно
            </button>
            <button
              type="button"
              onClick={() => setPendingOverflowExport(null)}
              className="px-2.5 py-1 rounded-md border border-white/40 text-white hover:bg-white/10 cursor-pointer"
            >
              Отмена
            </button>
          </div>
        </div>
      )}

      {/* Subtle transient feedback bar */}
      {toastMsg && (
        <div
          role="status"
          className="bg-slate-900 text-white text-xs font-medium px-4 py-2 text-center shrink-0"
        >
          {toastMsg}
        </div>
      )}

      {/* Active Workspace */}
      <main className="flex-1 min-h-0 w-full max-w-full flex flex-col overflow-hidden select-text">
        {activeTab === 'conspect' && (
          <ConspectWorkspace
            text={text}
            onChangeText={handleTextChange}
            bank={writingBank}
            originalBank={activeSourceBank}
            codexStatus={compareSlot.codexStatus}
            choices={choices}
            onChoice={handleChangeChoices}
            onReplaceBank={handleReplaceConspectBank}
            compareMode={compareMode}
            onChangeCompareMode={handleChangeCompareMode}
            onUpdateStyle={handleUpdateConspectStyle}
            paper={paper}
            onChangePaper={handleChangePaper}
            seed={seed}
            onRerollSeed={() => setSeed((s) => s + 1)}
            isExporting={isExportingPdf}
            onExportPdf={() => void handleExportConspectPdf()}
            onSendToDuplex={() => void handleSendConspectToDuplex()}
            onOpenClonerTab={() => setActiveTab('cloner')}
          />
        )}

        {activeTab === 'cloner' && (
          <HandwritingClonerView
            bank={bankSlots.primaryBank}
            compareMode={compareMode}
            onReplaceBank={handleReplacePrimaryBank}
            onGoToConspect={() => setActiveTab('conspect')}
            onGoToCalibration={() => setActiveTab('calibration')}
          />
        )}

        {activeTab === 'calibration' && (
          <PaperCalibrationView
            paper={paper}
            onChangePaper={handleChangePaper}
            bank={bankSlots.primaryBank}
            compareMode={compareMode}
            onSelectInkHex={handleSelectPrimaryInkHex}
          />
        )}

        {activeTab === 'duplex' && (
          <DuplexWorkspace
            incomingDocument={incomingDuplexDoc}
            onConsumeIncomingDocument={() => setIncomingDuplexDoc(null)}
          />
        )}
      </main>

      {/* Compact Mobile Bottom Tab Bar (under 15% mobile sticky cap) */}
      <nav
        aria-label="Мобильная навигация"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-slate-200 px-1 pt-1 pb-safe grid grid-cols-4"
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          const shortLabel =
            item.id === 'duplex'
              ? 'Дуплекс'
              : item.id === 'calibration'
                ? 'Бумага'
                : item.id === 'cloner'
                  ? 'Почерк'
                  : 'Конспект';
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => setActiveTab(item.id)}
              className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                active ? 'text-blue-700' : 'text-slate-500'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span className="truncate">{shortLabel}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
