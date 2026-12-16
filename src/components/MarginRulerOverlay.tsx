import React from 'react';
import type { EffectiveSheetMarginsMm } from '../utils/wordTabLayout';

export const RULER_SIZE_PX = 22;

interface MarginRulerOverlayProps {
  paperWidthMm: number;
  paperHeightMm: number;
  zoomedWidthPx: number;
  zoomedHeightPx: number;
  margins: EffectiveSheetMarginsMm;
  hasWordMargins: boolean;
  bindingGutterMm: number;
  children: React.ReactNode;
}

/**
 * Renders Microsoft Word-style horizontal & vertical millimeter rulers around the sheet
 * plus crisp dashed margin boundaries and millimeter numeric callouts over the margins.
 */
export const MarginRulerOverlay: React.FC<MarginRulerOverlayProps> = ({
  paperWidthMm,
  paperHeightMm,
  zoomedWidthPx,
  zoomedHeightPx,
  margins,
  hasWordMargins,
  bindingGutterMm,
  children,
}) => {
  const leftPct = Math.min(48, Math.max(0, (margins.left / paperWidthMm) * 100));
  const rightPct = Math.min(48, Math.max(0, (margins.right / paperWidthMm) * 100));
  const topPct = Math.min(48, Math.max(0, (margins.top / paperHeightMm) * 100));
  const bottomPct = Math.min(48, Math.max(0, (margins.bottom / paperHeightMm) * 100));

  const xTicks: Array<{ mm: number; pct: number; major: boolean; label?: string }> = [];
  for (let mm = 0; mm <= paperWidthMm + 0.1; mm += 5) {
    const rounded = Math.round(mm);
    const major = rounded % 10 === 0;
    const showLabel = rounded > 0 && rounded < paperWidthMm - 8 && rounded % 20 === 0;
    xTicks.push({
      mm: rounded,
      pct: Math.min(100, (mm / paperWidthMm) * 100),
      major,
      label: showLabel ? `${rounded / 10}` : undefined,
    });
  }

  const yTicks: Array<{ mm: number; pct: number; major: boolean; label?: string }> = [];
  for (let mm = 0; mm <= paperHeightMm + 0.1; mm += 5) {
    const rounded = Math.round(mm);
    const major = rounded % 10 === 0;
    const showLabel = rounded > 0 && rounded < paperHeightMm - 8 && rounded % 20 === 0;
    yTicks.push({
      mm: rounded,
      pct: Math.min(100, (mm / paperHeightMm) * 100),
      major,
      label: showLabel ? `${rounded / 10}` : undefined,
    });
  }

  const safe4MmPctX = (4 / paperWidthMm) * 100;
  const safe4MmPctY = (4 / paperHeightMm) * 100;

  return (
    <div
      data-testid="margin-ruler-frame"
      className="relative mx-auto shrink-0 select-none"
      style={{
        width: `${zoomedWidthPx + RULER_SIZE_PX}px`,
        height: `${zoomedHeightPx + RULER_SIZE_PX}px`,
      }}
    >
      {/* Top-left corner unit badge */}
      <div
        aria-hidden="true"
        className="absolute top-0 left-0 flex items-center justify-center bg-slate-200 border border-slate-300 text-[9px] font-mono-tabular font-semibold text-slate-700 rounded-tl-sm"
        style={{ width: `${RULER_SIZE_PX}px`, height: `${RULER_SIZE_PX}px` }}
        title="Линейка в сантиметрах (шаг делений 5 мм)"
      >
        см
      </div>

      {/* Top Horizontal Millimeter Ruler */}
      <div
        aria-hidden="true"
        className="absolute top-0 overflow-hidden bg-white border-t border-r border-b border-slate-300 rounded-tr-sm"
        style={{
          left: `${RULER_SIZE_PX}px`,
          width: `${zoomedWidthPx}px`,
          height: `${RULER_SIZE_PX}px`,
        }}
      >
        {/* Shaded left & right margin zones */}
        <div
          className="absolute inset-y-0 left-0 bg-slate-200/90 border-r border-blue-600/80"
          style={{ width: `${leftPct}%` }}
        />
        <div
          className="absolute inset-y-0 right-0 bg-slate-200/90 border-l border-blue-600/80"
          style={{ width: `${rightPct}%` }}
        />

        {/* Tick marks */}
        {xTicks.map((t) => (
          <div
            key={`xt-${t.mm}`}
            className="absolute inset-y-0 pointer-events-none"
            style={{ left: `${t.pct}%` }}
          >
            <div
              className={`absolute bottom-0 ${
                t.major ? 'w-px h-2 bg-slate-500' : 'w-px h-1 bg-slate-400'
              }`}
            />
            {t.label && (
              <span className="absolute top-0.5 -translate-x-1/2 text-[8.5px] font-mono-tabular font-semibold text-slate-700 leading-none">
                {t.label}
              </span>
            )}
          </div>
        ))}
      </div>

      {/* Left Vertical Millimeter Ruler */}
      <div
        aria-hidden="true"
        className="absolute left-0 overflow-hidden bg-white border-l border-r border-b border-slate-300 rounded-bl-sm"
        style={{
          top: `${RULER_SIZE_PX}px`,
          width: `${RULER_SIZE_PX}px`,
          height: `${zoomedHeightPx}px`,
        }}
      >
        {/* Shaded top & bottom margin zones */}
        <div
          className="absolute inset-x-0 top-0 bg-slate-200/90 border-b border-blue-600/80"
          style={{ height: `${topPct}%` }}
        />
        <div
          className="absolute inset-x-0 bottom-0 bg-slate-200/90 border-t border-blue-600/80"
          style={{ height: `${bottomPct}%` }}
        />

        {/* Tick marks */}
        {yTicks.map((t) => (
          <div
            key={`yt-${t.mm}`}
            className="absolute inset-x-0 pointer-events-none"
            style={{ top: `${t.pct}%` }}
          >
            <div
              className={`absolute right-0 ${
                t.major ? 'h-px w-2 bg-slate-500' : 'h-px w-1 bg-slate-400'
              }`}
            />
            {t.label && (
              <span className="absolute left-0.5 -translate-y-1/2 text-[8px] font-mono-tabular font-semibold text-slate-700 leading-none">
                {t.label}
              </span>
            )}
          </div>
        ))}
      </div>

      {/* Sheet container + crisp screen-space margin boundaries & numeric labels */}
      <div
        className="absolute"
        style={{
          top: `${RULER_SIZE_PX}px`,
          left: `${RULER_SIZE_PX}px`,
          width: `${zoomedWidthPx}px`,
          height: `${zoomedHeightPx}px`,
        }}
      >
        {children}

        {/* Hardware 4mm printer edge reference */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute border border-dashed border-rose-400/55"
          style={{
            top: `${safe4MmPctY}%`,
            right: `${safe4MmPctX}%`,
            bottom: `${safe4MmPctY}%`,
            left: `${safe4MmPctX}%`,
          }}
        />

        {/* Exact text content margin boundary */}
        {hasWordMargins && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute border border-dashed border-blue-600/85"
            style={{
              top: `${topPct}%`,
              right: `${rightPct}%`,
              bottom: `${bottomPct}%`,
              left: `${leftPct}%`,
            }}
          />
        )}

        {/* Shaded binding gutter zone if active */}
        {bindingGutterMm > 0 && (
          <>
            {margins.gutterLeftMm > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 bg-amber-300/30 border-r border-dashed border-amber-600/70"
                style={{ width: `${(margins.gutterLeftMm / paperWidthMm) * 100}%` }}
              />
            )}
            {margins.gutterRightMm > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 bg-amber-300/30 border-l border-dashed border-amber-600/70"
                style={{ width: `${(margins.gutterRightMm / paperWidthMm) * 100}%` }}
              />
            )}
            {margins.gutterTopMm > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 bg-amber-300/30 border-b border-dashed border-amber-600/70"
                style={{ height: `${(margins.gutterTopMm / paperHeightMm) * 100}%` }}
              />
            )}
            {margins.gutterBottomMm > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 bg-amber-300/30 border-t border-dashed border-amber-600/70"
                style={{ height: `${(margins.gutterBottomMm / paperHeightMm) * 100}%` }}
              />
            )}
          </>
        )}

        {/* Crisp numeric margin callouts positioned cleanly inside the outer margin strips */}
        {hasWordMargins ? (
          <>
            <div
              data-testid="margin-badge-top"
              className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-1 px-1.5 py-0.5 rounded bg-blue-600/90 text-white text-[9.5px] leading-none font-mono-tabular font-semibold whitespace-nowrap shadow-xs"
            >
              Верх {margins.top} мм
            </div>
            <div
              data-testid="margin-badge-bottom"
              className="pointer-events-none absolute left-1/2 -translate-x-1/2 bottom-1 px-1.5 py-0.5 rounded bg-blue-600/90 text-white text-[9.5px] leading-none font-mono-tabular font-semibold whitespace-nowrap shadow-xs"
            >
              Низ {margins.bottom} мм
            </div>
            <div
              data-testid="margin-badge-left"
              className="pointer-events-none absolute left-1 top-1 px-1 py-0.5 rounded bg-slate-900/85 text-white text-[9px] leading-none font-mono-tabular font-semibold whitespace-nowrap shadow-xs"
            >
              Л: {margins.left} мм
            </div>
            <div
              data-testid="margin-badge-right"
              className="pointer-events-none absolute right-1 top-1 px-1 py-0.5 rounded bg-slate-900/85 text-white text-[9px] leading-none font-mono-tabular font-semibold whitespace-nowrap shadow-xs"
            >
              П: {margins.right} мм
            </div>
          </>
        ) : (
          <div className="pointer-events-none absolute left-1/2 -translate-x-1/2 top-1 px-1.5 py-0.5 rounded bg-slate-800/85 text-white text-[9.5px] leading-none font-mono-tabular font-semibold whitespace-nowrap">
            {paperWidthMm}×{paperHeightMm} мм · край 4 мм
          </div>
        )}
      </div>
    </div>
  );
};
