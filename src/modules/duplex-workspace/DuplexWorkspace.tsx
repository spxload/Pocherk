import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { SlidersHorizontal, Printer, Upload, FileText, X, BookOpen } from 'lucide-react';
import type {
  ActivePass,
  DuplexSettings,
  PageSettings,
  ParsedDocument,
  PreviewTab,
  PrinterProfile,
} from '../../types/print';
import {
  computeDuplexPlan,
  filterPagesBySubset,
  formatFileSize,
  formatRussianPlural,
  parsePageRange,
} from '../../utils/duplexPlanner';
import { parseDocxFile, parseDocumentFile } from '../../utils/documentParser';
import { createSampleDocx, type SampleDocId } from '../../utils/sampleDocx';
import {
  createPdfArtifact,
  exportPrintSheetsToPdfBytes,
  exportVectorPdfPassBytes,
  isStandaloneMode,
  isTouchIosDevice,
  sharePdfArtifact,
  triggerPdfAnchorDownload,
  type PdfPassArtifact,
} from '../../utils/pdfExporter';
import { loadPrinterProfiles, savePrinterProfiles } from '../../utils/printerProfiles';
import { EmptyDocumentView } from '../../components/EmptyDocumentView';
import { SettingsPanel } from '../../components/SettingsPanel';
import { PreviewStage } from '../../components/PreviewStage';
import { PrintStage } from '../../components/PrintStage';
import { DuplexWizardModal } from '../../components/DuplexWizardModal';
import { IphoneGuideModal } from '../../components/IphoneGuideModal';
import type { TroubleshootFixType } from '../../components/FlipGuideDiagram';

const DEFAULT_PAGE_SETTINGS: PageSettings = {
  paperFormat: 'A4',
  orientation: 'portrait',
  marginPreset: 'word-original',
  scalePercent: 100,
  pageRangeInput: '',
  pageSubset: 'all',
  pagesPerSheet: 1,
  copies: 1,
  collate: true,
  bindingGutterMm: 0,
  mirrorMargins: true,
  bindingSide: 'left',
};

const DEFAULT_DUPLEX_SETTINGS: DuplexSettings = {
  flipEdge: 'long-edge',
  trayOrder: 'face-up-reverse',
  oddPageHandling: 'insert-blank',
  rotateEven180: false,
};

interface DuplexWorkspaceProps {
  incomingDocument: ParsedDocument | null;
  onConsumeIncomingDocument: () => void;
}

export const DuplexWorkspace: React.FC<DuplexWorkspaceProps> = ({
  incomingDocument,
  onConsumeIncomingDocument,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const printStageRef = useRef<HTMLDivElement | null>(null);

  const [doc, setDoc] = useState<ParsedDocument | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<PrinterProfile[]>(() => loadPrinterProfiles());
  const [activeProfileId, setActiveProfileId] = useState<string>(
    () => loadPrinterProfiles()[0]?.id ?? 'preset-standard-faceup'
  );

  const [pageSettings, setPageSettings] = useState<PageSettings>(DEFAULT_PAGE_SETTINGS);
  const [duplexSettings, setDuplexSettings] = useState<DuplexSettings>(DEFAULT_DUPLEX_SETTINGS);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('all');

  const [activePrintPass, setActivePrintPass] = useState<ActivePass>('pass1');
  const [readyPdfByPass, setReadyPdfByPass] = useState<Partial<Record<ActivePass, PdfPassArtifact>>>({});
  const [pdfShareHint, setPdfShareHint] = useState<string | null>(null);
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [isMobileSettingsOpen, setIsMobileSettingsOpen] = useState(false);
  const [isGuideOpen, setIsGuideOpen] = useState(false);

  const pdfBuildVersionRef = useRef(0);
  const failedPdfPassRef = useRef<Partial<Record<ActivePass, number>>>({});
  const readyPdfRef = useRef(readyPdfByPass);
  readyPdfRef.current = readyPdfByPass;

  const applyParsedDocument = (parsed: ParsedDocument) => {
    setDoc(parsed);
    setPageSettings((prev) => ({
      ...prev,
      paperFormat: parsed.detectedPaperFormat,
      orientation: parsed.detectedOrientation,
      pageRangeInput: '',
      pageSubset: 'all',
      pagesPerSheet: parsed.isCalibrationSheet ? 1 : prev.pagesPerSheet,
      copies: parsed.isCalibrationSheet ? 1 : prev.copies,
    }));
    setPreviewTab('all');
    setErrorMessage(null);
  };

  useEffect(() => {
    if (incomingDocument) {
      applyParsedDocument(incomingDocument);
      onConsumeIncomingDocument();
    }
  }, [incomingDocument, onConsumeIncomingDocument]);

  const totalPages = doc?.pages.length ?? 0;

  const { pages: rangedPages, error: rangeError } = useMemo(
    () => parsePageRange(pageSettings.pageRangeInput, totalPages),
    [pageSettings.pageRangeInput, totalPages]
  );

  const selectedPages = useMemo(
    () => filterPagesBySubset(rangedPages, pageSettings.pageSubset),
    [rangedPages, pageSettings.pageSubset]
  );

  const plan = useMemo(
    () =>
      computeDuplexPlan(selectedPages, duplexSettings, {
        pagesPerSheet: pageSettings.pagesPerSheet,
        copies: pageSettings.copies,
        collate: pageSettings.collate,
      }),
    [selectedPages, duplexSettings, pageSettings.pagesPerSheet, pageSettings.copies, pageSettings.collate]
  );

  const slotsToPrint = activePrintPass === 'pass1' ? plan.pass1Slots : plan.pass2Slots;

  useEffect(() => {
    pdfBuildVersionRef.current += 1;
    failedPdfPassRef.current = {};
    setPdfShareHint(null);
    setReadyPdfByPass((prev) => {
      Object.values(prev).forEach((art) => {
        if (art) URL.revokeObjectURL(art.url);
      });
      return {};
    });
  }, [doc, pageSettings, duplexSettings]);

  useEffect(() => {
    return () => {
      Object.values(readyPdfRef.current).forEach((art) => {
        if (art) URL.revokeObjectURL(art.url);
      });
    };
  }, []);

  const handleFileSelected = async (file: File) => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const parsed = await parseDocumentFile(file);
      applyParsedDocument(parsed);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Произошла ошибка при разборе документа.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleLoadSample = async (sampleId: SampleDocId) => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const sample = await createSampleDocx(sampleId);
      const parsed = await parseDocxFile(sample.buffer, sample.fileName, {
        isCalibrationSheet: sample.isCalibration,
      });
      applyParsedDocument(parsed);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Не удалось создать тестовый документ.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleSelectProfile = (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return;
    setActiveProfileId(profile.id);
    setDuplexSettings({
      trayOrder: profile.trayOrder,
      flipEdge: profile.flipEdge,
      rotateEven180: profile.rotateEven180,
      oddPageHandling: profile.oddPageHandling,
    });
    setPageSettings((prev) => ({
      ...prev,
      marginPreset: profile.marginPreset,
      bindingGutterMm: profile.bindingGutterMm,
    }));
  };

  const handleSaveProfile = (name: string) => {
    const newProfile: PrinterProfile = {
      id: `custom-${Date.now()}`,
      name,
      trayOrder: duplexSettings.trayOrder,
      flipEdge: duplexSettings.flipEdge,
      rotateEven180: duplexSettings.rotateEven180,
      oddPageHandling: duplexSettings.oddPageHandling,
      marginPreset: pageSettings.marginPreset,
      bindingGutterMm: pageSettings.bindingGutterMm,
    };
    const next = [...profiles, newProfile];
    setProfiles(next);
    savePrinterProfiles(next);
    setActiveProfileId(newProfile.id);
  };

  const handleDeleteProfile = (profileId: string) => {
    if (profileId.startsWith('preset-')) return;
    const next = profiles.filter((p) => p.id !== profileId);
    setProfiles(next);
    savePrinterProfiles(next);
    if (next[0]) handleSelectProfile(next[0].id);
  };

  const handleApplyTroubleshoot = (fix: TroubleshootFixType) => {
    if (fix === 'flip-180') {
      setDuplexSettings((prev) => ({ ...prev, rotateEven180: !prev.rotateEven180 }));
      setActiveProfileId('custom');
    } else if (fix === 'toggle-tray-order') {
      setDuplexSettings((prev) => ({
        ...prev,
        trayOrder:
          prev.trayOrder === 'face-up-reverse' ? 'face-down-normal' : 'face-up-reverse',
      }));
      setActiveProfileId('custom');
    } else if (fix === 'safe-margins') {
      setPageSettings((prev) => ({
        ...prev,
        marginPreset: prev.marginPreset === 'safe-fit' ? 'word-original' : 'safe-fit',
      }));
    }
  };

  const isEmbeddedPreview = useMemo(() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  }, []);

  const buildPdfPassArtifact = async (pass: ActivePass): Promise<PdfPassArtifact | null> => {
    if (!doc) return null;
    const slots = pass === 'pass1' ? plan.pass1Slots : plan.pass2Slots;
    if (slots.length === 0) return null;

    const buildVersion = pdfBuildVersionRef.current;
    setIsExportingPdf(true);
    setActivePrintPass(pass);

    try {
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => setTimeout(resolve, 40))
        )
      );

      if (pdfBuildVersionRef.current !== buildVersion) return null;

      const suffix = pass === 'pass1' ? 'проход_1_лицо' : 'проход_2_оборот';
      const baseName = doc.fileName.replace(/\.(docx|pdf)$/i, '');

      const canUseFastVectorPdf =
        doc.fileType === 'pdf' &&
        Boolean(doc.rawBytes) &&
        pageSettings.pagesPerSheet === 1 &&
        pageSettings.bindingGutterMm === 0 &&
        pageSettings.scalePercent === 100 &&
        pageSettings.marginPreset === 'word-original';

      let bytes: Uint8Array;
      if (canUseFastVectorPdf && doc.rawBytes) {
        bytes = await exportVectorPdfPassBytes(
          doc.rawBytes,
          slots,
          pageSettings.paperFormat,
          pageSettings.orientation
        );
      } else {
        const sheetEls = Array.from(
          printStageRef.current?.querySelectorAll('.print-sheet') ?? []
        ) as HTMLElement[];
        if (sheetEls.length === 0) {
          throw new Error('Нет страниц для формирования PDF.');
        }
        bytes = await exportPrintSheetsToPdfBytes(
          sheetEls,
          pageSettings.paperFormat,
          pageSettings.orientation
        );
      }

      const artifact = createPdfArtifact(bytes, `${baseName}_${suffix}.pdf`);
      if (pdfBuildVersionRef.current !== buildVersion) {
        URL.revokeObjectURL(artifact.url);
        return null;
      }

      delete failedPdfPassRef.current[pass];
      setReadyPdfByPass((prev) => {
        const old = prev[pass];
        if (old) URL.revokeObjectURL(old.url);
        return { ...prev, [pass]: artifact };
      });
      return artifact;
    } catch (err) {
      if (pdfBuildVersionRef.current === buildVersion) {
        failedPdfPassRef.current[pass] = buildVersion;
        setErrorMessage(
          err instanceof Error ? err.message : 'Не удалось сформировать PDF-файл.'
        );
      }
      return null;
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleTriggerPrintPass = (pass: ActivePass) => {
    if (isStandaloneMode()) {
      const existing = readyPdfByPass[pass];
      if (existing) {
        void sharePdfArtifact(existing);
        return;
      }
      setActivePrintPass(pass);
      setIsWizardOpen(true);
      void buildPdfPassArtifact(pass);
      return;
    }

    const prevTitle = document.title;
    document.title = '';
    const restoreTitle = () => {
      document.title = prevTitle;
      window.removeEventListener('afterprint', restoreTitle);
    };
    window.addEventListener('afterprint', restoreTitle);

    flushSync(() => {
      setActivePrintPass(pass);
    });
    window.print();
    setTimeout(restoreTitle, 3000);
  };

  useEffect(() => {
    if (!isWizardOpen || !doc || isExportingPdf) return;
    if (failedPdfPassRef.current[activePrintPass] === pdfBuildVersionRef.current) return;
    if (!readyPdfByPass[activePrintPass]) {
      const slots = activePrintPass === 'pass1' ? plan.pass1Slots : plan.pass2Slots;
      if (slots.length > 0) {
        void buildPdfPassArtifact(activePrintPass);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWizardOpen, activePrintPass, doc, readyPdfByPass, isExportingPdf]);

  const handleDownloadPdfPass = async (pass: ActivePass) => {
    setPdfShareHint(null);
    const existing = readyPdfByPass[pass];
    const onIosOrStandalone = isTouchIosDevice() || isStandaloneMode();

    if (existing) {
      if (onIosOrStandalone) {
        const res = await sharePdfArtifact(existing);
        if (res === 'gesture-expired') {
          setPdfShareHint('PDF готов — нажмите зелёную кнопку «Поделиться → Напечатать» ниже.');
        } else if (res === 'unsupported' && !isStandaloneMode()) {
          triggerPdfAnchorDownload(existing.url, existing.fileName);
        }
      } else {
        triggerPdfAnchorDownload(existing.url, existing.fileName);
      }
      return;
    }

    const artifact = await buildPdfPassArtifact(pass);
    if (!artifact) return;

    if (onIosOrStandalone) {
      const res = await sharePdfArtifact(artifact);
      if (res === 'gesture-expired') {
        setPdfShareHint('PDF готов — нажмите зелёную кнопку «Поделиться → Напечатать» ниже.');
      } else if (res === 'unsupported' && !isStandaloneMode()) {
        triggerPdfAnchorDownload(artifact.url, artifact.fileName);
      }
    } else {
      triggerPdfAnchorDownload(artifact.url, artifact.fileName);
    }
  };

  const handleShareReadyPdf = async (pass: ActivePass) => {
    setPdfShareHint(null);
    const artifact = readyPdfByPass[pass];
    if (!artifact) return;
    const res = await sharePdfArtifact(artifact);
    if (res === 'unsupported' && !isStandaloneMode()) {
      triggerPdfAnchorDownload(artifact.url, artifact.fileName);
    }
  };

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".docx,.pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleFileSelected(file);
          e.target.value = '';
        }}
      />

      <div className="flex-1 min-h-0 w-full max-w-full flex flex-col">
        {/* Contextual sub-toolbar for Duplex Print */}
        <div className="bg-white border-b border-slate-200 px-3 sm:px-6 py-2 flex items-center justify-between gap-2 sm:gap-3 shrink-0">
          <div className="flex items-center gap-3 sm:gap-4 text-xs text-slate-600 min-w-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="font-semibold text-slate-900 hover:text-blue-700 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Открыть Word / PDF
            </button>
            <span aria-hidden="true" className="hidden md:inline text-slate-300">·</span>
            <button
              type="button"
              onClick={() => void handleLoadSample('contract-5p')}
              className="hidden md:inline hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Пример договора
            </button>
            <span aria-hidden="true" className="hidden md:inline text-slate-300">·</span>
            <button
              type="button"
              onClick={() => void handleLoadSample('calibration-2p')}
              className="hidden md:inline hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Пробный лист
            </button>
            <span aria-hidden="true" className="hidden sm:inline text-slate-300">·</span>
            <button
              type="button"
              onClick={() => setIsGuideOpen(true)}
              className="hidden sm:inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Памятка iPhone</span>
            </button>
          </div>
          {doc && (
            <button
              type="button"
              onClick={() => {
                setActivePrintPass('pass1');
                setIsWizardOpen(true);
              }}
              className="min-h-[36px] px-3 sm:px-3.5 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
            >
              Мастер 2 проходов
            </button>
          )}
        </div>

        {doc && errorMessage && (
          <div
            role="alert"
            className="bg-red-50 border-b border-red-200 px-4 py-2.5 flex items-center justify-between gap-3 text-xs text-red-900 shrink-0"
          >
            <span className="font-medium">{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="px-2 py-1 rounded-md bg-red-100 hover:bg-red-200 text-red-800 font-semibold shrink-0 cursor-pointer"
            >
              Закрыть
            </button>
          </div>
        )}

        {!doc ? (
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden lock-pan-y pb-16 lg:pb-0">
            <EmptyDocumentView
              onFileSelected={(f) => void handleFileSelected(f)}
              onLoadSample={(id) => void handleLoadSample(id)}
              isLoading={isLoading}
              errorMessage={errorMessage}
            />
          </div>
        ) : (
          <div className="flex-1 min-h-0 w-full max-w-full grid grid-cols-1 lg:grid-cols-[376px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]">
            <aside className="hidden lg:flex flex-col border-r border-slate-200 bg-white min-h-0 overflow-hidden">
              <div className="p-5 border-b border-slate-200 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-slate-900">
                      <FileText className="w-4 h-4 text-blue-700 shrink-0" />
                      <h2 className="text-sm font-bold truncate" title={doc.fileName}>
                        {doc.fileName}
                      </h2>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 font-mono-tabular">
                      {doc.pages.length} стр. · {plan.totalSheets}{' '}
                      {formatRussianPlural(plan.totalSheets, ['лист', 'листа', 'листов'])} ·{' '}
                      {doc.fileType.toUpperCase()} · {formatFileSize(doc.fileSizeBytes)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Другой</span>
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto overflow-x-hidden lock-pan-y p-5">
                <SettingsPanel
                  totalPages={doc.pages.length}
                  pageSettings={pageSettings}
                  duplexSettings={duplexSettings}
                  plan={plan}
                  rangeError={rangeError}
                  profiles={profiles}
                  activeProfileId={activeProfileId}
                  onSelectProfile={handleSelectProfile}
                  onSaveProfile={handleSaveProfile}
                  onDeleteProfile={handleDeleteProfile}
                  onLoadCalibrationSheet={() => void handleLoadSample('calibration-2p')}
                  onChangePageSettings={(next) =>
                    setPageSettings((prev) => ({ ...prev, ...next }))
                  }
                  onChangeDuplexSettings={(next) => {
                    setDuplexSettings((prev) => ({ ...prev, ...next }));
                    setActiveProfileId('custom');
                  }}
                />
              </div>

              <div className="p-4 border-t border-slate-200 bg-slate-50 space-y-2">
                <button
                  type="button"
                  disabled={plan.selectedPages.length === 0}
                  onClick={() => setIsWizardOpen(true)}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  <span>Мастер двухсторонней печати</span>
                </button>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={plan.pass1Slots.length === 0}
                    onClick={() => handleTriggerPrintPass('pass1')}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    Проход 1 ({plan.pass1Slots.length})
                  </button>
                  <button
                    type="button"
                    disabled={plan.pass2Slots.length === 0}
                    onClick={() => handleTriggerPrintPass('pass2')}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    Проход 2 ({plan.pass2Slots.length})
                  </button>
                </div>
              </div>
            </aside>

            <section
              aria-label="Предварительный просмотр документа"
              className="flex-1 flex flex-col min-w-0 min-h-0 w-full max-w-full pb-16 lg:pb-0 h-full overflow-hidden"
            >
              <div className="lg:hidden bg-white border-b border-slate-200 px-3 py-2 flex items-center justify-between gap-2 w-full">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-slate-900 truncate">{doc.fileName}</p>
                  <p className="text-[11px] text-slate-500 font-mono-tabular truncate">
                    {plan.selectedPages.length} стр. · {plan.totalSheets}{' '}
                    {formatRussianPlural(plan.totalSheets, ['лист', 'листа', 'листов'])} ·{' '}
                    {pageSettings.paperFormat}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsMobileSettingsOpen(true)}
                  className="min-h-[36px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 text-xs font-semibold text-slate-800 shrink-0 cursor-pointer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Параметры</span>
                </button>
              </div>

              <PreviewStage
                doc={doc}
                pageSettings={pageSettings}
                duplexSettings={duplexSettings}
                plan={plan}
                activeTab={previewTab}
                onChangeTab={setPreviewTab}
                onApplyTroubleshoot={handleApplyTroubleshoot}
              />
            </section>
          </div>
        )}
      </div>

      {doc && isMobileSettingsOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="duplex-mobile-settings-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsMobileSettingsOpen(false);
          }}
          className="lg:hidden fixed inset-0 z-50 flex items-end bg-slate-950/55 backdrop-blur-sm pt-[max(12px,env(safe-area-inset-top))]"
        >
          <div className="w-full bg-white rounded-t-3xl shadow-2xl max-h-full flex flex-col overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 shrink-0">
              <h2 id="duplex-mobile-settings-title" className="text-base font-bold text-slate-900">
                Параметры двухсторонней печати
              </h2>
              <button
                type="button"
                aria-label="Закрыть параметры"
                onClick={() => setIsMobileSettingsOpen(false)}
                className="min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-semibold shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
                <span>Закрыть</span>
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4">
              <SettingsPanel
                totalPages={doc.pages.length}
                pageSettings={pageSettings}
                duplexSettings={duplexSettings}
                plan={plan}
                rangeError={rangeError}
                profiles={profiles}
                activeProfileId={activeProfileId}
                onSelectProfile={handleSelectProfile}
                onSaveProfile={handleSaveProfile}
                onDeleteProfile={handleDeleteProfile}
                onLoadCalibrationSheet={() => {
                  setIsMobileSettingsOpen(false);
                  void handleLoadSample('calibration-2p');
                }}
                onChangePageSettings={(next) =>
                  setPageSettings((prev) => ({ ...prev, ...next }))
                }
                onChangeDuplexSettings={(next) => {
                  setDuplexSettings((prev) => ({ ...prev, ...next }));
                  setActiveProfileId('custom');
                }}
              />
            </div>
          </div>
        </div>
      )}

      {doc && (
        <DuplexWizardModal
          isOpen={isWizardOpen}
          doc={doc}
          pageSettings={pageSettings}
          duplexSettings={duplexSettings}
          plan={plan}
          isExportingPdf={isExportingPdf}
          isEmbeddedPreview={isEmbeddedPreview}
          readyPdfByPass={readyPdfByPass}
          pdfShareHint={pdfShareHint}
          onClose={() => {
            setIsWizardOpen(false);
            setPdfShareHint(null);
          }}
          onSelectPass={(pass) => {
            setPdfShareHint(null);
            setActivePrintPass(pass);
          }}
          onTriggerPrintPass={handleTriggerPrintPass}
          onDownloadPdfPass={(pass) => void handleDownloadPdfPass(pass)}
          onShareReadyPdf={(pass) => void handleShareReadyPdf(pass)}
          onSaveProfileFromCalibration={handleSaveProfile}
          onApplyTroubleshoot={handleApplyTroubleshoot}
        />
      )}

      <IphoneGuideModal isOpen={isGuideOpen} onClose={() => setIsGuideOpen(false)} />

      <PrintStage
        doc={doc}
        pageSettings={pageSettings}
        slotsToPrint={slotsToPrint}
        stageRef={printStageRef}
      />
    </>
  );
};
