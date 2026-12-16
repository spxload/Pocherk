import React, { useRef, useState } from 'react';
import { FileText, Upload, ShieldCheck, Layers, Eye, Compass } from 'lucide-react';
import type { SampleDocId } from '../utils/sampleDocx';

interface EmptyDocumentViewProps {
  onFileSelected: (file: File) => void;
  onLoadSample: (sampleId: SampleDocId) => void;
  isLoading: boolean;
  errorMessage: string | null;
}

export const EmptyDocumentView: React.FC<EmptyDocumentViewProps> = ({
  onFileSelected,
  onLoadSample,
  isLoading,
  errorMessage,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    onFileSelected(files[0]);
  };

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-12 w-full">
      <div className="max-w-2xl">
        <h1 className="text-2xl sm:text-4xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
          Ручная двухсторонняя печать документов Word и PDF на iPhone
        </h1>
        <p className="mt-3 text-base text-slate-600 leading-relaxed">
          Загрузите файл из приложения «Файлы» или iCloud. Шрифты, таблицы и отступы
          отображаются один в один как в Microsoft Word и фиксируются в миллиметрах без
          смещения при печати.
        </p>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="mt-6 rounded-2xl border border-red-200 bg-red-50 px-4 py-3.5 text-sm text-red-800"
        >
          <p className="font-semibold">Не удалось открыть файл</p>
          <p className="mt-0.5 text-red-700">{errorMessage}</p>
        </div>
      )}

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          handleFiles(e.dataTransfer.files);
        }}
        className={`mt-6 rounded-2xl border-2 border-dashed p-5 sm:p-10 transition-colors bg-white ${
          isDragging ? 'border-blue-600 bg-blue-50/40' : 'border-slate-300'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".docx,.pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf"
          className="hidden"
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = '';
          }}
        />

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-6">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
              <Upload className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                Выберите документ Word (.docx) или PDF
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Обработка выполняется прямо в браузере на вашем устройстве — файл никуда не
                загружается.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isLoading}
            onClick={() => inputRef.current?.click()}
            className="min-h-[48px] px-6 py-3 rounded-xl bg-blue-700 hover:bg-blue-800 active:scale-[0.99] text-white text-sm font-semibold transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
          >
            {isLoading ? 'Открываем документ...' : 'Выбрать файл'}
          </button>
        </div>

        <div className="mt-6 pt-6 border-t border-slate-100">
          <p className="text-xs font-medium text-slate-500 mb-3">
            Или откройте готовый документ Word или пробный лист для проверки вашего принтера:
          </p>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              disabled={isLoading}
              onClick={() => onLoadSample('contract-5p')}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <FileText className="w-4 h-4 text-blue-700 shrink-0" />
              <span>Договор (5 стр. · Times New Roman)</span>
            </button>
            <button
              type="button"
              disabled={isLoading}
              onClick={() => onLoadSample('report-4p')}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <FileText className="w-4 h-4 text-blue-700 shrink-0" />
              <span>Отчёт (4 стр. · Calibri)</span>
            </button>
            <button
              type="button"
              disabled={isLoading}
              onClick={() => onLoadSample('calibration-2p')}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl border border-amber-200 bg-amber-50/70 hover:bg-amber-100 text-amber-900 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <Compass className="w-4 h-4 text-amber-700 shrink-0" />
              <span>Пробный лист калибровки (2 стр.)</span>
            </button>
          </div>
        </div>
      </div>

      <div className="mt-8 grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <ShieldCheck className="w-5 h-5 text-blue-700" />
          <h3 className="mt-3 text-sm font-semibold text-slate-900">
            Вид 1:1 как в Word на ПК
          </h3>
          <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
            Метрические аналоги Calibri, Cambria, Times New Roman и Arial сохраняют точные
            переносы строк и чёрный текст без сдвигов.
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <Eye className="w-5 h-5 text-blue-700" />
          <h3 className="mt-3 text-sm font-semibold text-slate-900">
            Настройки печати как на ПК
          </h3>
          <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
            Копии и разбор по копиям, 1/2/4 страницы на листе, зеркальный сдвиг под переплёт,
            чётные/нечётные страницы и экспорт в PDF.
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <Layers className="w-5 h-5 text-blue-700" />
          <h3 className="mt-3 text-sm font-semibold text-slate-900">
            Профили принтера и тест-лист
          </h3>
          <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
            Распечатайте 1 пробный лист для проверки сторон и сохраните профиль вашего принтера,
            чтобы не настраивать лоток заново.
          </p>
        </div>
      </div>
    </div>
  );
};
