import React from 'react';
import { X } from 'lucide-react';

interface IphoneGuideModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const IphoneGuideModal: React.FC<IphoneGuideModalProps> = ({
  isOpen,
  onClose,
}) => {
  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="iphone-guide-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/55 backdrop-blur-sm pt-[max(12px,env(safe-area-inset-top))] sm:p-4"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 max-h-full sm:max-h-[88dvh] flex flex-col overflow-hidden">
        <div className="sm:hidden pt-2.5 pb-0.5 shrink-0">
          <div className="w-10 h-1.5 bg-slate-300 rounded-full mx-auto" />
        </div>

        <div className="flex items-center justify-between gap-2 px-4 sm:px-6 py-3.5 border-b border-slate-200 shrink-0">
          <h2 id="iphone-guide-title" className="text-base sm:text-lg font-bold text-slate-900">
            Памятка для печати с iPhone
          </h2>
          <button
            type="button"
            aria-label="Закрыть памятку"
            onClick={onClose}
            className="min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
            <span>Закрыть</span>
          </button>
        </div>

        <div className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto overscroll-contain space-y-5 text-sm text-slate-700 leading-relaxed">
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900">
              1. Как открыть файл из Microsoft Word на iPhone
            </h3>
            <p className="text-slate-600">
              В мобильном приложении Word нажмите «Поделиться» → «Сохранить в Файлы» (формат
              .docx или PDF). Затем в этом приложении нажмите «Выбрать файл» и укажите его из
              папки «Файлы» или iCloud Drive.
            </p>
          </div>

          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900">
              2. Почему текст и таблицы здесь не съезжают
            </h3>
            <p className="text-slate-600">
              Обычная печать веб-страницы с телефона заново пересчитывает ширину текста под экран
              iPhone. Мы фиксируем каждую страницу Word в точных физических миллиметрах (A4 /
              Letter / A5) и убираем лишние отступы браузера, поэтому принтер получает готовые
              заблокированные листы.
            </p>
          </div>

          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900">
              3. Если принтер обрезает края страницы
            </h3>
            <p className="text-slate-600">
              Откройте «Параметры» и выберите режим{' '}
              <strong>«Безопасные поля (94%)»</strong>. Лист пропорционально сожмётся на 6% внутрь
              зоны печати принтера — при этом переносы строк и границы таблиц останутся такими же,
              как в оригинале.
            </p>
          </div>

          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900">
              4. Как печатать без адреса сайта и даты внизу страницы
            </h3>
            <p className="text-slate-600">
              В окне <strong>AirPrint на iPhone</strong> нет кнопки отключения колонтитулов — при
              прямой печати веб-страницы Safari всегда подставляет адрес сайта и время внизу
              листа. Чтобы печатать чистые листы без подписей браузера (а также если вы вынесли
              приложение на экран «Домой»), нажмите синюю кнопку{' '}
              <strong>«Печать прохода (AirPrint без адреса и даты)»</strong> и выберите пункт{' '}
              <strong>«Напечатать»</strong> в появившемся меню iPhone.
            </p>
          </div>

          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900">
              5. Быстрый тест на 1 листе перед большим тиражом
            </h3>
            <p className="text-slate-600">
              Чтобы проверить, какой стороной ваш принтер забирает бумагу, нажмите кнопку
              «Пробный лист (2 стр.)» или укажите в поле «Страницы» значение{' '}
              <strong className="font-mono-tabular">1-2</strong>.
            </p>
          </div>
        </div>

        <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 pb-safe shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold cursor-pointer"
          >
            Понятно
          </button>
        </div>
      </div>
    </div>
  );
};
