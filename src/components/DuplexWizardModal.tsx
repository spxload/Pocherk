import React, { useEffect, useState } from 'react';
import {
  Printer,
  CheckCircle2,
  Download,
  X,
  ArrowLeft,
  ArrowRight,
  RotateCcw,
  BookmarkPlus,
  ExternalLink,
  Share,
  FileText,
} from 'lucide-react';
import type {
  ActivePass,
  DuplexPlan,
  DuplexSettings,
  PageSettings,
  ParsedDocument,
} from '../types/print';
import {
  isStandaloneMode,
  triggerPdfAnchorDownload,
  type PdfPassArtifact,
} from '../utils/pdfExporter';
import { formatPageGroupLabel, formatRussianPlural } from '../utils/duplexPlanner';
import { renderPdfBlobToPreviewImages } from '../utils/documentParser';
import { FlipGuideDiagram, type TroubleshootFixType } from './FlipGuideDiagram';

interface DuplexWizardModalProps {
  isOpen: boolean;
  doc: ParsedDocument;
  pageSettings: PageSettings;
  duplexSettings: DuplexSettings;
  plan: DuplexPlan;
  isExportingPdf: boolean;
  isEmbeddedPreview?: boolean;
  readyPdfByPass?: Partial<Record<ActivePass, PdfPassArtifact>>;
  pdfShareHint?: string | null;
  onClose: () => void;
  onSelectPass?: (pass: ActivePass) => void;
  onTriggerPrintPass: (pass: ActivePass) => void;
  onDownloadPdfPass: (pass: ActivePass) => void;
  onShareReadyPdf?: (pass: ActivePass) => void;
  onSaveProfileFromCalibration?: (name: string) => void;
  onApplyTroubleshoot?: (fix: TroubleshootFixType) => void;
}

export const DuplexWizardModal: React.FC<DuplexWizardModalProps> = ({
  isOpen,
  doc,
  pageSettings,
  duplexSettings,
  plan,
  isExportingPdf,
  isEmbeddedPreview = false,
  readyPdfByPass = {},
  pdfShareHint = null,
  onClose,
  onSelectPass,
  onTriggerPrintPass,
  onDownloadPdfPass,
  onShareReadyPdf,
  onSaveProfileFromCalibration,
  onApplyTroubleshoot,
}) => {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [profileName, setProfileName] = useState('Мой принтер');
  const [profileSaved, setProfileSaved] = useState(false);
  const [iframePrintHint, setIframePrintHint] = useState(false);
  const [inAppPdfPass, setInAppPdfPass] = useState<ActivePass | null>(null);
  const [inAppPdfPages, setInAppPdfPages] = useState<string[]>([]);
  const [isRenderingInAppPdf, setIsRenderingInAppPdf] = useState(false);

  const isStandalone = isStandaloneMode();

  const changeStep = (nextStep: 1 | 2 | 3) => {
    setStep(nextStep);
    setInAppPdfPass(null);
    if (nextStep === 1) onSelectPass?.('pass1');
    if (nextStep === 2) onSelectPass?.('pass2');
  };

  useEffect(() => {
    setStep(1);
    setProfileSaved(false);
    setInAppPdfPass(null);
  }, [doc.id]);

  // Keep App's activePrintPass synchronized whenever the wizard opens
  useEffect(() => {
    if (isOpen) {
      if (step === 1) onSelectPass?.('pass1');
      if (step === 2) onSelectPass?.('pass2');
    } else {
      setInAppPdfPass(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Render actual PDF pages cleanly via pdfjs-dist when in-app viewer opens (works on iOS standalone without blank iframes)
  const activePreviewBlob = inAppPdfPass ? readyPdfByPass[inAppPdfPass]?.blob : undefined;
  useEffect(() => {
    if (!inAppPdfPass || !activePreviewBlob) {
      setInAppPdfPages([]);
      setIsRenderingInAppPdf(false);
      return;
    }

    let cancelled = false;
    setIsRenderingInAppPdf(true);
    void renderPdfBlobToPreviewImages(activePreviewBlob, 1.5)
      .then((imgs) => {
        if (!cancelled) {
          setInAppPdfPages(imgs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInAppPdfPages([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsRenderingInAppPdf(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [inAppPdfPass, activePreviewBlob]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (inAppPdfPass) {
          setInAppPdfPass(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, inAppPdfPass, onClose]);

  if (!isOpen) return null;

  const handlePrintClick = (pass: ActivePass) => {
    onTriggerPrintPass(pass);
    if (isEmbeddedPreview) {
      setIframePrintHint(true);
    }
  };

  const pass1List = plan.pass1Slots
    .map((s) => formatPageGroupLabel(s.pageNumbers))
    .join(', ');
  const pass2List = plan.pass2Slots
    .map((s) => formatPageGroupLabel(s.pageNumbers))
    .join(', ');

  const activePreviewArtifact = inAppPdfPass ? readyPdfByPass[inAppPdfPass] : undefined;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="duplex-wizard-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/55 backdrop-blur-sm pt-[max(12px,env(safe-area-inset-top))] sm:p-4"
    >
      {/* Safe In-App PDF Viewer Modal with permanent Back button so iOS Home Screen users never get stuck */}
      {inAppPdfPass && activePreviewArtifact && (
        <div className="fixed inset-0 z-[60] bg-slate-900 flex flex-col pt-[max(12px,env(safe-area-inset-top))] pb-safe">
          <div className="bg-slate-900 border-b border-slate-700 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setInAppPdfPass(null)}
              className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white text-slate-900 text-xs sm:text-sm font-bold shadow-sm cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Назад в приложение</span>
            </button>
            <span className="text-xs font-medium text-slate-300 truncate hidden sm:inline">
              {activePreviewArtifact.fileName}
            </span>
            {onShareReadyPdf && (
              <button
                type="button"
                onClick={() => onShareReadyPdf(inAppPdfPass)}
                className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs sm:text-sm font-bold cursor-pointer"
              >
                <Share className="w-4 h-4" />
                <span>Поделиться → Напечатать</span>
              </button>
            )}
          </div>
          <div className="flex-1 bg-slate-800 w-full h-full overflow-y-auto overscroll-contain p-4 sm:p-6">
            {isRenderingInAppPdf ? (
              <div className="h-full flex items-center justify-center text-sm font-medium text-slate-200">
                Открываем страницы PDF...
              </div>
            ) : inAppPdfPages.length > 0 ? (
              <div className="max-w-2xl mx-auto space-y-5 pb-6">
                {inAppPdfPages.map((src, idx) => (
                  <div key={`pdf-page-${idx}`} className="space-y-1.5">
                    <p className="text-center text-xs font-mono-tabular text-slate-300">
                      Лист {idx + 1} из {inAppPdfPages.length}
                    </p>
                    <img
                      src={src}
                      alt={`Лист PDF ${idx + 1}`}
                      className="w-full h-auto rounded-sm bg-white shadow-xl"
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-3 text-center text-sm text-slate-200 px-4">
                <p>PDF готов к отправке на печать.</p>
                {onShareReadyPdf && (
                  <button
                    type="button"
                    onClick={() => onShareReadyPdf(inAppPdfPass)}
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold cursor-pointer"
                  >
                    <Share className="w-4 h-4" />
                    <span>Поделиться → Напечатать</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="w-full sm:max-w-xl bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 max-h-full sm:max-h-[88dvh] flex flex-col overflow-hidden">
        <div className="sm:hidden pt-2.5 pb-0.5 shrink-0">
          <div className="w-10 h-1.5 bg-slate-300 rounded-full mx-auto" />
        </div>

        <div className="flex items-center justify-between gap-2 px-4 sm:px-6 py-3 border-b border-slate-200 shrink-0">
          <div className="min-w-0">
            <h2
              id="duplex-wizard-title"
              className="text-base sm:text-lg font-bold text-slate-900 truncate"
            >
              Мастер двухсторонней печати
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 font-mono-tabular truncate">
              {pageSettings.paperFormat} · {plan.totalSelectedPages} стр. · {plan.totalSheets}{' '}
              {formatRussianPlural(plan.totalSheets, ['лист', 'листа', 'листов'])}
              {pageSettings.copies > 1 &&
                ` · ${pageSettings.copies} ${formatRussianPlural(pageSettings.copies, ['копия', 'копии', 'копий'])}`}
            </p>
          </div>
          <button
            type="button"
            aria-label="Закрыть мастер печати"
            onClick={onClose}
            className="min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
            <span>Закрыть</span>
          </button>
        </div>

        <div className="px-4 sm:px-6 py-2.5 bg-slate-50 border-b border-slate-200 grid grid-cols-3 gap-1.5 text-xs font-medium shrink-0">
          <button
            type="button"
            onClick={() => changeStep(1)}
            className={`text-left py-1.5 px-2.5 rounded-lg transition-colors cursor-pointer ${
              step === 1
                ? 'bg-blue-700 text-white'
                : step > 1
                ? 'text-blue-800 bg-blue-50'
                : 'text-slate-500'
            }`}
          >
            1. Лицевая
          </button>
          <button
            type="button"
            onClick={() => changeStep(2)}
            className={`text-left py-1.5 px-2.5 rounded-lg transition-colors cursor-pointer ${
              step === 2
                ? 'bg-blue-700 text-white'
                : step > 2
                ? 'text-blue-800 bg-blue-50'
                : 'text-slate-500'
            }`}
          >
            2. Оборот
          </button>
          <button
            type="button"
            onClick={() => changeStep(3)}
            className={`text-left py-1.5 px-2.5 rounded-lg transition-colors cursor-pointer ${
              step === 3 ? 'bg-emerald-700 text-white' : 'text-slate-500'
            }`}
          >
            3. Готово
          </button>
        </div>

        <div className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto overscroll-contain space-y-4">
          {step === 1 && (
            <>
              <div className="space-y-2">
                <h3 className="text-base font-semibold text-slate-900">
                  Проход 1 — Печать лицевой стороны
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Загрузите в лоток принтера{' '}
                  <strong className="font-mono-tabular text-slate-900">
                    {plan.totalSheets}
                  </strong>{' '}
                  чистых листов формата <strong>{pageSettings.paperFormat}</strong>. На первом
                  шаге будут напечатаны стороны:{' '}
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    {pass1List}
                  </span>
                  .{' '}
                  {plan.totalSheets > 1
                    ? 'Дождитесь выхода всей стопки целиком — не вытаскивайте и не переворачивайте листы после 1-го или 2-го листа.'
                    : doc.isCalibrationSheet
                    ? 'Распечатайте этот 1 пробный лист, затем нажмите кнопку «Лицевые стороны готовы» — там будет наглядная схема, какой стороной вернуть его в лоток.'
                    : ''}
                </p>
              </div>

              {isEmbeddedPreview && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-950 space-y-2">
                  <p className="font-semibold">
                    {iframePrintHint
                      ? 'Встроенный предпросмотр заблокировал окно печати AirPrint'
                      : 'Открыто во встроенном окне предпросмотра'}
                  </p>
                  <p className="text-amber-900 leading-relaxed">
                    Чтобы кнопка AirPrint открывала системную печать на iPhone, откройте
                    приложение как отдельный сайт в Safari или нажмите «Печать / PDF» ниже.
                  </p>
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 font-semibold text-blue-800 hover:underline"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Открыть сайт в отдельной вкладке Safari</span>
                  </a>
                </div>
              )}

              <div className="flex flex-col gap-2.5">
                <button
                  type="button"
                  disabled={isExportingPdf}
                  onClick={() => onDownloadPdfPass('pass1')}
                  className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                >
                  <Share className="w-4 h-4" />
                  <span>
                    {isExportingPdf
                      ? 'Готовим чистый PDF...'
                      : 'Печать прохода 1 (AirPrint без адреса и даты)'}
                  </span>
                </button>

                {readyPdfByPass.pass1 && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 space-y-2">
                    <p className="text-xs font-semibold text-emerald-950">
                      {pdfShareHint ||
                        'Чистый PDF прохода 1 готов (в меню iPhone выберите «Напечатать»):'}
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {onShareReadyPdf && (
                        <button
                          type="button"
                          onClick={() => onShareReadyPdf('pass1')}
                          className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold cursor-pointer"
                        >
                          <Share className="w-3.5 h-3.5" />
                          <span>Поделиться → Напечатать</span>
                        </button>
                      )}
                      {isStandalone ? (
                        <button
                          type="button"
                          onClick={() => setInAppPdfPass('pass1')}
                          className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-300 bg-white hover:bg-emerald-100/60 text-emerald-900 text-xs font-semibold cursor-pointer"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>Открыть PDF (с кнопкой Назад)</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            if (readyPdfByPass.pass1) {
                              triggerPdfAnchorDownload(
                                readyPdfByPass.pass1.url,
                                readyPdfByPass.pass1.fileName
                              );
                            }
                          }}
                          className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-300 bg-white hover:bg-emerald-100/60 text-emerald-900 text-xs font-semibold cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Скачать PDF-файл</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {!isStandalone && (
                  <button
                    type="button"
                    onClick={() => handlePrintClick('pass1')}
                    className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-sm font-medium transition-colors cursor-pointer"
                  >
                    <Printer className="w-4 h-4" />
                    <span>Печать прохода 1 (AirPrint браузера Safari)</span>
                  </button>
                )}

                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-[11px] text-slate-600 leading-relaxed">
                  {isStandalone ? (
                    <>
                      <strong>Режим экрана «Домой»:</strong> в иконках на экране «Домой» iOS открывает AirPrint через системное меню — нажмите синюю или зелёную кнопку выше и в появившемся меню iPhone выберите пункт <strong>«Напечатать»</strong>.
                    </>
                  ) : (
                    <>
                      <strong>Важно для iPhone:</strong> в AirPrint браузера Safari нет переключателя колонтитулов — Safari сам добавляет внизу ссылку и дату. Синяя кнопка выше открывает чистый PDF через «Поделиться → Напечатать» вообще без адреса сайта и времени.
                    </>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => changeStep(2)}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-blue-200 bg-blue-50/70 hover:bg-blue-100 text-blue-900 text-sm font-semibold transition-colors cursor-pointer"
                >
                  <span>Лицевые стороны готовы — перейти к обороту</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <div className="space-y-2">
                <h3 className="text-base font-semibold text-slate-900">
                  Проход 2 — Переложите стопку и напечатайте оборот
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Очередь печати 2-го прохода:{' '}
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    {pass2List || 'нет страниц'}
                  </span>
                  .
                </p>
                {plan.hasOddTrailingSheet &&
                  !plan.needsRemoveLastSheetReminder &&
                  plan.lastOddLabel !== null && (
                    <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      «Пусто» — автоматический пустой оборот для последней стр.{' '}
                      {plan.lastOddLabel}, чтобы остальные страницы легли точно на свои места.
                    </p>
                  )}
              </div>

              <FlipGuideDiagram
                duplexSettings={duplexSettings}
                pageSettings={pageSettings}
                plan={plan}
                lastOddLabel={plan.lastOddLabel}
                needsRemoveLastSheetReminder={plan.needsRemoveLastSheetReminder}
                isCalibration={doc.isCalibrationSheet}
                onApplyTroubleshoot={onApplyTroubleshoot}
              />

              {plan.pass2Slots.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
                  Выбрана только одна сторона листа — второй проход не требуется.
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  <button
                    type="button"
                    disabled={isExportingPdf}
                    onClick={() => onDownloadPdfPass('pass2')}
                    className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <Share className="w-4 h-4" />
                    <span>
                      {isExportingPdf
                        ? 'Готовим чистый PDF...'
                        : 'Печать прохода 2 (AirPrint без адреса и даты)'}
                    </span>
                  </button>

                  {readyPdfByPass.pass2 && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 space-y-2">
                      <p className="text-xs font-semibold text-emerald-950">
                        {pdfShareHint ||
                          'Чистый PDF прохода 2 готов (в меню iPhone выберите «Напечатать»):'}
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {onShareReadyPdf && (
                          <button
                            type="button"
                            onClick={() => onShareReadyPdf('pass2')}
                            className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold cursor-pointer"
                          >
                            <Share className="w-3.5 h-3.5" />
                            <span>Поделиться → Напечатать</span>
                          </button>
                        )}
                        {isStandalone ? (
                          <button
                            type="button"
                            onClick={() => setInAppPdfPass('pass2')}
                            className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-300 bg-white hover:bg-emerald-100/60 text-emerald-900 text-xs font-semibold cursor-pointer"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            <span>Открыть PDF (с кнопкой Назад)</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (readyPdfByPass.pass2) {
                                triggerPdfAnchorDownload(
                                  readyPdfByPass.pass2.url,
                                  readyPdfByPass.pass2.fileName
                                );
                              }
                            }}
                            className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-300 bg-white hover:bg-emerald-100/60 text-emerald-900 text-xs font-semibold cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Скачать PDF-файл</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {!isStandalone && (
                    <button
                      type="button"
                      onClick={() => handlePrintClick('pass2')}
                      className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-sm font-medium transition-colors cursor-pointer"
                    >
                      <Printer className="w-4 h-4" />
                      <span>Печать прохода 2 (AirPrint браузера Safari)</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {step === 3 && (
            <div className="text-center py-2 space-y-4">
              <div className="w-12 h-12 rounded-full bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-7 h-7" />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-lg font-bold text-slate-900">
                  {doc.isCalibrationSheet
                    ? 'Пробный лист проверен'
                    : 'Двухсторонняя печать завершена'}
                </h3>
                <p className="text-sm text-slate-600 max-w-sm mx-auto">
                  {doc.isCalibrationSheet
                    ? 'Если стороны на листе совпали правильно, сохраните текущие настройки как профиль вашего принтера.'
                    : `Документ «${doc.fileName}» подготовлен и отправлен в двух проходах без сдвига форматирования.`}
                </p>
              </div>

              {doc.isCalibrationSheet && onSaveProfileFromCalibration && !profileSaved && (
                <div className="max-w-sm mx-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-left space-y-2.5">
                  <label
                    htmlFor="cal-profile-name"
                    className="block text-xs font-semibold text-slate-800"
                  >
                    Сохранить настройки в профиль принтера:
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="cal-profile-name"
                      type="text"
                      value={profileName}
                      onChange={(e) => setProfileName(e.target.value)}
                      className="flex-1 min-w-0 min-h-[40px] px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (profileName.trim()) {
                          onSaveProfileFromCalibration(profileName.trim());
                          setProfileSaved(true);
                        }
                      }}
                      className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-700 text-white text-xs font-semibold cursor-pointer"
                    >
                      <BookmarkPlus className="w-3.5 h-3.5" />
                      <span>Сохранить</span>
                    </button>
                  </div>
                </div>
              )}

              {profileSaved && (
                <p className="text-xs font-semibold text-emerald-700">
                  Профиль «{profileName}» сохранён на устройстве.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Sticky Thumb-Zone Footer so user can ALWAYS go back on iPhone */}
        <div className="shrink-0 border-t border-slate-200 bg-white px-4 sm:px-6 py-3 pb-safe flex items-center justify-between gap-2">
          {step === 1 && (
            <>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Назад к документу</span>
              </button>
              <button
                type="button"
                onClick={() => changeStep(2)}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <span>К обороту</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </>
          )}

          {step === 2 && (
            <>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => changeStep(1)}
                  className="min-h-[44px] inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-semibold cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Шаг 1</span>
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[44px] inline-flex items-center px-3 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs sm:text-sm font-medium cursor-pointer"
                >
                  Закрыть
                </button>
              </div>
              <button
                type="button"
                onClick={() => changeStep(3)}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <span>Завершить</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </>
          )}

          {step === 3 && (
            <>
              <button
                type="button"
                onClick={() => changeStep(1)}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Повторить</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Назад к документу</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
