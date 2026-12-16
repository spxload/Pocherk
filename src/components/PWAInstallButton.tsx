import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Smartphone, Share, PlusSquare, X, CheckCircle2 } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return (
      <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-[11px] font-semibold text-emerald-800">
        <CheckCircle2 className="w-3.5 h-3.5" />
        <span>Веб-приложение активно</span>
      </span>
    );
  }

  const handleClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        className="min-h-[38px] inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50/80 hover:bg-blue-100 text-blue-900 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        <Smartphone className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline">На экран «Домой»</span>
        <span className="sm:hidden">Приложение</span>
      </button>

      {showGuide &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="pwa-install-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowGuide(false);
            }}
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/55 backdrop-blur-sm pt-[max(12px,env(safe-area-inset-top))] sm:p-4"
          >
            <div className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 max-h-full sm:max-h-[88dvh] flex flex-col overflow-hidden">
              <div className="sm:hidden pt-2.5 pb-0.5 shrink-0">
                <div className="w-10 h-1.5 bg-slate-300 rounded-full mx-auto" />
              </div>

              <div className="flex items-center justify-between gap-2 px-4 sm:px-6 py-3.5 border-b border-slate-200 shrink-0">
                <h2 id="pwa-install-title" className="text-base font-bold text-slate-900">
                  Добавить на экран «Домой» (iPhone)
                </h2>
                <button
                  type="button"
                  aria-label="Закрыть инструкцию установки"
                  onClick={() => setShowGuide(false)}
                  className="min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                  <span>Закрыть</span>
                </button>
              </div>

              <div className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto overscroll-contain space-y-4 text-sm text-slate-700 leading-relaxed">
                <p className="text-xs sm:text-sm text-slate-600">
                  Установите <strong>ДуплексПечать</strong> как отдельное веб-приложение на iPhone —
                  оно будет открываться на весь экран без адресной строки и нижних панелей Safari:
                </p>

                <div className="space-y-2.5">
                  <div className="flex items-start gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-800 flex items-center justify-center shrink-0 mt-0.5">
                      <Share className="w-4 h-4" />
                    </div>
                    <div className="text-xs space-y-0.5">
                      <p className="font-semibold text-slate-900">1. Нажмите «Поделиться» в Safari</p>
                      <p className="text-slate-600">
                        Коснитесь значка со стрелкой вверх в нижней (или верхней) панели браузера Safari.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-start gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-800 flex items-center justify-center shrink-0 mt-0.5">
                      <PlusSquare className="w-4 h-4" />
                    </div>
                    <div className="text-xs space-y-0.5">
                      <p className="font-semibold text-slate-900">
                        2. Выберите «На экран „Домой“»
                      </p>
                      <p className="text-slate-600">
                        Прокрутите список действий вниз, нажмите «На экран „Домой“» → «Добавить».
                      </p>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-3.5 text-xs text-blue-950 space-y-1.5">
                  <p className="font-semibold">Что даёт установка как веб-приложение и как печатать без URL:</p>
                  <ul className="list-disc pl-4 space-y-1 text-blue-900">
                    <li>
                      <strong>Полный экран без рамок Safari:</strong> адресная строка и панели браузера
                      исчезают, кнопки управления никогда не уезжают за экран.
                    </li>
                    <li>
                      <strong>Печать без адреса сайта и даты:</strong> при запуске с иконки на экране
                      «Домой» iOS открывает AirPrint через системное меню — в мастере печати нажмите
                      синюю кнопку <strong>«Печать прохода (AirPrint без адреса и даты)»</strong> и
                      выберите <strong>«Напечатать»</strong>. Готовый PDF со 100% форматированием
                      Word отправится на принтер абсолютно чистым, без ссылки и даты.
                    </li>
                  </ul>
                </div>
              </div>

              <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 pb-safe shrink-0">
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold cursor-pointer"
                >
                  Понятно
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
