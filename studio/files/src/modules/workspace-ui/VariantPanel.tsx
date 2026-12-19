import React, { useMemo, useState } from 'react';
import type { HandwritingBank } from '../handwriting-bank/types';
import { variantGroups, type Choices } from '../handwriting-bank/variants';

interface VariantPanelProps {
  bank: HandwritingBank;
  choices: Choices;
  onChange: (value: Choices) => void;
}

export const VariantPanel: React.FC<VariantPanelProps> = ({ bank, choices, onChange }) => {
  const groups = useMemo(() => variantGroups(bank.glyphs), [bank.glyphs]);
  const [active, setActive] = useState('4');

  if (!groups.length) return null;

  const [text, variants] = groups.find(([t]) => t === active) ?? groups[0];
  const picked = variants.find((g) => g.id === choices[text]);
  const choose = (id: string) => onChange({ ...choices, [text]: id });
  const pinnedCount = Object.values(choices).filter(Boolean).length;

  return (
    <details className="border-t border-slate-200 pt-3 text-xs text-slate-700">
      <summary className="cursor-pointer font-bold text-slate-900 py-1 flex items-center justify-between list-none">
        <span>Выбрать начертание буквы</span>
        <span className="font-normal text-slate-500">
          {pinnedCount > 0 ? `закреплено: ${pinnedCount}` : 'авточередование'}
        </span>
      </summary>
      <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
        Закрепите конкретный вариант для любой буквы или цифры. В слитных связках и целых словах сохраняется исходная запись.
      </p>
      <div className="flex flex-wrap items-center gap-2 pt-2.5 pb-1">
        <select
          aria-label="Символ"
          className="min-h-[34px] px-2.5 border border-slate-200 rounded-lg bg-white text-slate-900 font-semibold"
          value={text}
          onChange={(e) => setActive(e.target.value)}
        >
          {groups.map(([t]) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>

        <button
          type="button"
          aria-pressed={!picked}
          onClick={() => choose('')}
          className="min-h-[34px] px-2.5 border border-slate-200 rounded-lg bg-white text-slate-700 hover:bg-slate-50 aria-pressed:bg-blue-50 aria-pressed:border-blue-600 aria-pressed:text-blue-800 font-medium cursor-pointer"
        >
          Чередовать
        </button>

        {variants.map((g, i) => (
          <button
            type="button"
            key={g.id}
            aria-pressed={picked === g}
            onClick={() => choose(g.id)}
            title={`${text} · вариант ${i + 1}`}
            className="p-1 border-2 border-slate-200 rounded-lg bg-white hover:border-slate-400 aria-pressed:border-blue-600 aria-pressed:bg-blue-50/40 cursor-pointer"
          >
            <img
              src={g.alphaPngDataUrl}
              alt={`${text} · вариант ${i + 1}`}
              className="w-10 h-12 object-contain brightness-[0.18]"
            />
          </button>
        ))}

        {pinnedCount > 0 && (
          <button
            type="button"
            onClick={() => onChange({})}
            className="text-blue-700 hover:underline font-medium ml-auto cursor-pointer"
          >
            Сбросить
          </button>
        )}
      </div>
    </details>
  );
};
