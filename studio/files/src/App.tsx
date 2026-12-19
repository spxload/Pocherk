import React, { useCallback, useEffect, useState } from 'react';
import { PenTool, Sparkles, Sliders, Printer } from 'lucide-react';
import type { ParsedDocument } from './types/print';
import type { HandwritingBank, HandwritingStyleDNA } from './modules/handwriting-bank/types';
import {
  clampStyleDNA,
  createDefaultHandwritingBank,
} from './modules/handwriting-bank/defaultProfile';
import {
  loadCodexHandwritingBank,
  loadHandwritingBank,
  saveCodexHandwritingBank,
  saveHandwritingBank,
} from './modules/handwriting-bank/storage';
import {
  applyChoices,
  loadChoices,
  saveChoices,
  type Choices,
} from './modules/handwriting-bank/variants';
import {
  loadSavedPaperCalibration,
  savePaperCalibration,
  type PaperCalibration,
} from './modules/layout-engine/paperPresets';
import { SAMPLE_CONSPECT_TEXT } from './modules/layout-engine/textParser';
import { composeHandwrittenDocument } from './modules/layout-engine/pageComposer';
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
import { ConspectWorkspace, type CompareEngineMode } from './modules/workspace-ui/ConspectWorkspace';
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
  const [bank, setBank] = useState<HandwritingBank>(() => createDefaultHandwritingBank());
  const [codexBank, setCodexBank] = useState<HandwritingBank | null>(null);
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

  // Load persisted Codex JSON bank (or GitHub branch template fallback) when 'codex-only' is active
  useEffect(() => {
    if (compareMode === 'codex-only' && !codexBank) {
      void loadCodexHandwritingBank().then((loaded) => {
        if (loaded) {
          setCodexBank((cur) => cur ?? loaded);
        }
      });
    }
  }, [compareMode, codexBank]);

  const activeSourceBank =
    compareMode === 'codex-only' && codexBank ? codexBank : bank;
  const enableCodexEngine = compareMode !== 'real-only';

  const [selection, setSelection] = useState<{ id: string; value: Choices } | null>(null);
  const choices = React.useMemo(
    () => (selection?.id === activeSourceBank.id ? selection.value : loadChoices(activeSourceBank.id)),
    [selection, activeSourceBank.id]
  );
  const handleChangeChoices = useCallback(
    (value: Choices) => {
      saveChoices(activeSourceBank.id, value);
      setSelection({ id: activeSourceBank.id, value });
    },
    [activeSourceBank.id]
  );
  const writingBank = React.useMemo(
    () => applyChoices(activeSourceBank, choices),
    [activeSourceBank, choices]
  );

  const [paper, setPaper] = useState<PaperCalibration>(() => loadSavedPaperCalibration());
  const [seed, setSeed] = useState<number>(2026);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [incomingDuplexDoc, setIncomingDuplexDoc] = useState<ParsedDocument | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Load persisted IndexedDB handwriting bank on mount (never overwrite an already-imported bank)
  useEffect(() => {
    void loadHandwritingBank().then((loaded) => {
      setBank((current) => (current.glyphs.length ? current : loaded));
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

  const handleReplaceBank = useCallback(
    (next: HandwritingBank) => {
      if (compareMode === 'codex-only') {
        const codexImported: HandwritingBank = {
          ...next,
          id: next.id === 'bank-personal-default' ? `bank-codex-${Date.now()}` : next.id,
        };
        setCodexBank(codexImported);
        void saveCodexHandwritingBank(codexImported);
        return;
      }
      setBank(next);
      void saveHandwritingBank(next);
    },
    [compareMode]
  );

  const handleUpdateStyle = useCallback(
    (patch: Partial<HandwritingStyleDNA>) => {
      if (compareMode === 'codex-only') {
        setCodexBank((prev) => {
          if (!prev) return prev;
          const next: HandwritingBank = {
            ...prev,
            updatedAt: Date.now(),
            style: clampStyleDNA({ ...prev.style, ...patch }),
          };
          void saveCodexHandwritingBank(next);
          return next;
        });
        return;
      }
      setBank((prev) => {
        const next: HandwritingBank = {
          ...prev,
          updatedAt: Date.now(),
          style: clampStyleDNA({ ...prev.style, ...patch }),
        };
        void saveHandwritingBank(next);
        return next;
      });
    },
    [compareMode]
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

  const handleExportConspectPdf = async () => {
    setIsExportingPdf(true);
    try {
      const composed = composeHandwrittenDocument(text, writingBank, paper, seed);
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

  const handleSendConspectToDuplex = async () => {
    setIsExportingPdf(true);
    try {
      const composed = composeHandwrittenDocument(text, writingBank, paper, seed);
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
              disabled={isExportingPdf}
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
            choices={choices}
            onChoice={handleChangeChoices}
            onReplaceBank={handleReplaceBank}
            compareMode={compareMode}
            onChangeCompareMode={handleChangeCompareMode}
            onUpdateStyle={handleUpdateStyle}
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
            bank={bank}
            onReplaceBank={handleReplaceBank}
            onGoToConspect={() => setActiveTab('conspect')}
            onGoToCalibration={() => setActiveTab('calibration')}
          />
        )}

        {activeTab === 'calibration' && (
          <PaperCalibrationView
            paper={paper}
            onChangePaper={handleChangePaper}
            bank={bank}
            onSelectInkHex={(hex) => handleUpdateStyle({ inkColorHex: hex })}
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
