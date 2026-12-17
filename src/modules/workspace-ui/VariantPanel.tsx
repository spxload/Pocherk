import React, { useMemo, useState } from 'react';
import type { HandwritingBank } from '../handwriting-bank/types';
import { variantGroups, type Choices } from '../handwriting-bank/variants';

export function VariantPanel({ bank, choices, change }: {
  bank: HandwritingBank; choices: Choices; change: (value: Choices) => void
}) {
  const groups = useMemo(() => variantGroups(bank.glyphs), [bank.glyphs]);
  const [active, setActive] = useState('4');
  if (!groups.length) return null;
  const [text, variants] = groups.find(([t]) => t === active) ?? groups[0];
  const picked = variants.find(g => g.id === choices[text]);
  const choose = (id: string) => change({...choices, [text]: id});
  return <details className="text-xs text-slate-700">
    <summary className="cursor-pointer font-semibold py-2">Выбрать начертание</summary>
    <p>Закрепите вариант для отдельного символа. В слитных сочетаниях и целых словах сохраняется исходная запись.</p>
    <div className="flex flex-wrap items-center gap-2 py-2">
      <select aria-label="Символ" className="p-2 border rounded-lg bg-white" value={text}
        onChange={e => setActive(e.target.value)}>
        {groups.map(([t]) => <option key={t} value={t}>{t}</option>)}
      </select>
      <button type="button" aria-pressed={!picked} className="p-2 border rounded-lg aria-pressed:bg-blue-100"
        onClick={() => choose('')}>Чередовать</button>
      {variants.map((g,i) => <button type="button" key={g.id} aria-pressed={picked === g}
        onClick={() => choose(g.id)} className="p-1 border-2 rounded-lg bg-white aria-pressed:border-blue-600">
        <img src={g.alphaPngDataUrl} alt={text+' · вариант '+(i+1)}
          className="w-11 h-14 object-contain" style={{filter:'brightness(.18)'}} />
      </button>)}
      <button type="button" className="text-blue-700" onClick={() => change({})}>Сбросить выбор</button>
    </div>
  </details>;
}
