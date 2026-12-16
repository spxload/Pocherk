import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Eye,
  ArrowLeftRight,
  RotateCw,
  ArrowDownUp,
  Maximize2,
  Check,
  FlipHorizontal2,
} from 'lucide-react';
import type {
  DuplexPlan,
  DuplexSettings,
  PageSettings,
  ParsedDocument,
  ParsedPage,
  PreviewTab,
} from '../types/print';
import {
  formatPageGroupLabel,
  formatRussianPlural,
  getMarginPresetScaleAndPad,
  getPaperDimensionsMm,
  groupPagesIntoSides,
  MM_TO_PX,
} from '../utils/duplexPlanner';
import { computeEffectiveSheetMarginsMm } from '../utils/wordTabLayout';
import {
  clampPanOffset,
  computePinchZoomUpdate,
  computePointZoomUpdate,
  type ZoomPanState,
} from '../utils/viewportGesture';
import type { TroubleshootFixType } from './FlipGuideDiagram';
import { RULER_SIZE_PX } from './MarginRulerOverlay';
import { PageFrame } from './PageFrame';

interface PreviewStageProps {
  doc: ParsedDocument;
  pageSettings: PageSettings;
  duplexSettings: DuplexSettings;
  plan: DuplexPlan;
  activeTab: PreviewTab;
  onChangeTab: (tab: PreviewTab) => void;
  onApplyTroubleshoot?: (fix: TroubleshootFixType) => void;
}

const INITIAL_ZOOM_PAN: ZoomPanState = { scale: 1, panX: 0, panY: 0 };

function formatSheetsWord(count: number): string {
  return formatRussianPlural(count, ['лист', 'листа', 'листов']);
}

export const PreviewStage: React.FC<PreviewStageProps> = ({
  doc,
  pageSettings,
  duplexSettings,
  plan,
  activeTab,
  onChangeTab,
  onApplyTroubleshoot,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const [containerWidth, setContainerWidth] = useState(720);
  const [showMarginGuide, setShowMarginGuide] = useState(false);
  const [zoomPan, setZoomPan] = useState<ZoomPanState>(INITIAL_ZOOM_PAN);
  const [flippedPairSide, setFlippedPairSide] = useState<Record<number, 'front' | 'back'>>({});

  const zoomPanRef = useRef<ZoomPanState>(INITIAL_ZOOM_PAN);
  zoomPanRef.current = zoomPan;

  const gestureRef = useRef<{
    mode: 'none' | 'pan' | 'pinch';
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    startDistance: number;
    startState: ZoomPanState;
    moved: boolean;
    lastTapTime: number;
    lastTapX: number;
    lastTapY: number;
  }>({
    mode: 'none',
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    startDistance: 0,
    startState: INITIAL_ZOOM_PAN,
    moved: false,
    lastTapTime: 0,
    lastTapX: 0,
    lastTapY: 0,
  });

  // Reset zoom and flipped pair state cleanly when switching document or preview tab
  useEffect(() => {
    setZoomPan(INITIAL_ZOOM_PAN);
    setFlippedPairSide({});
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [doc.id, doc.fileName, activeTab]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateWidth = () => {
      const next = el.clientWidth;
      if (next > 0) setContainerWidth(next);
    };
    updateWidth();

    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const getStageMetrics = useCallback(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    const viewportWidth = container?.clientWidth || containerWidth;
    const viewportHeight = container?.clientHeight || 600;
    const contentWidth = content?.offsetWidth || viewportWidth;
    const contentHeight = content?.offsetHeight || viewportHeight;
    return { viewportWidth, viewportHeight, contentWidth, contentHeight };
  }, [containerWidth]);

  // Re-clamp pan coordinates if device orientation / container width changes while zoomed in
  useEffect(() => {
    if (zoomPanRef.current.scale <= 1.01) return;
    const { viewportWidth, viewportHeight, contentWidth, contentHeight } = getStageMetrics();
    const clamped = clampPanOffset({
      panX: zoomPanRef.current.panX,
      panY: zoomPanRef.current.panY,
      contentWidth,
      contentHeight,
      viewportWidth,
      viewportHeight,
      scale: zoomPanRef.current.scale,
    });
    if (
      Math.abs(clamped.x - zoomPanRef.current.panX) > 1 ||
      Math.abs(clamped.y - zoomPanRef.current.panY) > 1
    ) {
      setZoomPan((prev) => ({ ...prev, panX: clamped.x, panY: clamped.y }));
    }
  }, [containerWidth, getStageMetrics]);

  const applyTargetZoom = useCallback(
    (targetScale: number, focalX?: number, focalY?: number) => {
      const container = containerRef.current;
      const { viewportWidth, viewportHeight, contentWidth, contentHeight } = getStageMetrics();
      const current = zoomPanRef.current;

      // Capture native scrollTop before switching into zoomed transform mode
      const currentScrollTop =
        current.scale <= 1.01 && container ? container.scrollTop : 0;

      if (targetScale <= 1.01) {
        const restoreScroll = Math.max(0, -current.panY);
        setZoomPan(INITIAL_ZOOM_PAN);
        if (container && restoreScroll > 0) {
          window.requestAnimationFrame(() => {
            if (containerRef.current) {
              containerRef.current.scrollTop = restoreScroll;
            }
          });
        }
        return;
      }

      const startState: ZoomPanState =
        current.scale <= 1.01
          ? { scale: 1, panX: 0, panY: -currentScrollTop }
          : current;

      if (current.scale <= 1.01 && container) {
        container.scrollTop = 0;
      }

      const next = computePointZoomUpdate({
        currentState: startState,
        targetScale,
        focalX: focalX ?? viewportWidth / 2,
        focalY: focalY ?? viewportHeight / 2,
        contentWidth,
        contentHeight,
        viewportWidth,
        viewportHeight,
      });
      setZoomPan(next);
    },
    [getStageMetrics]
  );

  // Native non-passive touch & Ctrl+wheel listeners so two-finger pinch and free 360° pan
  // affect ONLY the document inside preview-canvas without moving or zooming the browser page
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const getDistance = (t1: Touch, t2: Touch) =>
      Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    const getMidpoint = (t1: Touch, t2: Touch) => {
      const rect = container.getBoundingClientRect();
      return {
        x: (t1.clientX + t2.clientX) / 2 - rect.left,
        y: (t1.clientY + t2.clientY) / 2 - rect.top,
      };
    };

    const handleTouchStart = (e: TouchEvent) => {
      const g = gestureRef.current;

      if (e.touches.length === 2) {
        e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const current = zoomPanRef.current;
        const startScrollTop = current.scale <= 1.01 ? container.scrollTop : 0;
        const effectiveStart: ZoomPanState =
          current.scale <= 1.01
            ? { scale: 1, panX: 0, panY: -startScrollTop }
            : current;

        if (current.scale <= 1.01) {
          container.scrollTop = 0;
        }

        g.mode = 'pinch';
        g.startDistance = getDistance(t1, t2);
        g.startState = effectiveStart;
        g.moved = true;
        return;
      }

      if (e.touches.length === 1) {
        const touch = e.touches[0];
        const current = zoomPanRef.current;
        g.startX = touch.clientX;
        g.startY = touch.clientY;
        g.startPanX = current.panX;
        g.startPanY = current.panY;
        g.moved = false;

        if (current.scale > 1.01) {
          const targetEl = e.target as HTMLElement | null;
          if (!targetEl?.closest('button, a, input')) {
            g.mode = 'pan';
          }
        } else {
          g.mode = 'none';
        }
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      const g = gestureRef.current;

      if (e.touches.length === 2 && g.mode === 'pinch') {
        e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const dist = getDistance(t1, t2);
        const mid = getMidpoint(t1, t2);
        const { viewportWidth, viewportHeight, contentWidth, contentHeight } =
          getStageMetrics();

        const next = computePinchZoomUpdate({
          startState: g.startState,
          startDistance: g.startDistance,
          currentDistance: dist,
          focalX: mid.x,
          focalY: mid.y,
          contentWidth,
          contentHeight,
          viewportWidth,
          viewportHeight,
        });
        setZoomPan(next);
        return;
      }

      if (e.touches.length === 1 && g.mode === 'pan' && zoomPanRef.current.scale > 1.01) {
        const touch = e.touches[0];
        const dx = touch.clientX - g.startX;
        const dy = touch.clientY - g.startY;
        if (Math.hypot(dx, dy) > 3) {
          g.moved = true;
        }
        e.preventDefault();

        const { viewportWidth, viewportHeight, contentWidth, contentHeight } =
          getStageMetrics();
        const clamped = clampPanOffset({
          panX: g.startPanX + dx,
          panY: g.startPanY + dy,
          contentWidth,
          contentHeight,
          viewportWidth,
          viewportHeight,
          scale: zoomPanRef.current.scale,
        });
        setZoomPan((prev) => ({
          scale: prev.scale,
          panX: clamped.x,
          panY: clamped.y,
        }));
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      const g = gestureRef.current;

      if (g.mode === 'pinch' && e.touches.length < 2) {
        if (zoomPanRef.current.scale <= 1.01) {
          applyTargetZoom(1);
        }
        g.mode = 'none';
        return;
      }

      if (e.touches.length === 0) {
        const wasTap = !g.moved;
        g.mode = 'none';

        if (wasTap && e.changedTouches[0]) {
          const targetEl = e.target as HTMLElement | null;
          if (targetEl?.closest('button, a, input')) return;

          const touch = e.changedTouches[0];
          const now = Date.now();
          const dt = now - g.lastTapTime;
          const dist = Math.hypot(touch.clientX - g.lastTapX, touch.clientY - g.lastTapY);

          if (dt > 0 && dt < 280 && dist < 36) {
            const rect = container.getBoundingClientRect();
            const focalX = touch.clientX - rect.left;
            const focalY = touch.clientY - rect.top;
            const nextScale = zoomPanRef.current.scale > 1.05 ? 1 : 2;
            applyTargetZoom(nextScale, focalX, focalY);
            g.lastTapTime = 0;
          } else {
            g.lastTapTime = now;
            g.lastTapX = touch.clientX;
            g.lastTapY = touch.clientY;
          }
        }
      }
    };

    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const focalX = e.clientX - rect.left;
      const focalY = e.clientY - rect.top;
      const delta = -e.deltaY * 0.005;
      const nextScale = Math.max(1, Math.min(3, zoomPanRef.current.scale + delta));
      applyTargetZoom(nextScale, focalX, focalY);
    };

    container.addEventListener('touchstart', handleTouchStart, { passive: false });
    container.addEventListener('touchmove', handleTouchMove, { passive: false });
    container.addEventListener('touchend', handleTouchEnd, { passive: false });
    container.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('wheel', handleWheel);
    };
  }, [applyTargetZoom, getStageMetrics]);

  // Desktop mouse drag panning when zoomed in (supports free 360° diagonal pan)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (zoomPanRef.current.scale <= 1.01) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('button, a, input')) return;

    const g = gestureRef.current;
    g.mode = 'pan';
    g.startX = e.clientX;
    g.startY = e.clientY;
    g.startPanX = zoomPanRef.current.panX;
    g.startPanY = zoomPanRef.current.panY;
    g.moved = false;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    const g = gestureRef.current;
    if (g.mode !== 'pan' || zoomPanRef.current.scale <= 1.01) return;

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (Math.hypot(dx, dy) > 2) g.moved = true;

    const { viewportWidth, viewportHeight, contentWidth, contentHeight } = getStageMetrics();
    const clamped = clampPanOffset({
      panX: g.startPanX + dx,
      panY: g.startPanY + dy,
      contentWidth,
      contentHeight,
      viewportWidth,
      viewportHeight,
      scale: zoomPanRef.current.scale,
    });
    setZoomPan((prev) => ({
      scale: prev.scale,
      panX: clamped.x,
      panY: clamped.y,
    }));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    if (gestureRef.current.mode === 'pan') {
      gestureRef.current.mode = 'none';
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  };

  const { widthMm, heightMm } = getPaperDimensionsMm(
    pageSettings.paperFormat,
    pageSettings.orientation
  );
  const sheetWidthPx = widthMm * MM_TO_PX;

  const rulerReservePx = showMarginGuide ? RULER_SIZE_PX + 4 : 0;
  const availablePx = Math.max(
    240,
    containerWidth - (containerWidth < 640 ? 24 : 80) - rulerReservePx
  );
  const autoFitZoom = Math.min(0.82, availablePx / sheetWidthPx);

  const spreadZoom =
    containerWidth >= 820
      ? Math.min(0.42, (availablePx - 48 - rulerReservePx) / (sheetWidthPx * 2))
      : Math.min(0.36, availablePx / sheetWidthPx);

  const presetInfo = getMarginPresetScaleAndPad(pageSettings.marginPreset);
  const activeScale = (pageSettings.scalePercent / 100) * presetInfo.scaleMultiplier;
  const firstDocMargins = doc.documentMarginsMm ?? doc.pages[0]?.marginsMm;
  const frontEffectiveMargins = firstDocMargins
    ? computeEffectiveSheetMarginsMm({
        sourceMarginsMm: firstDocMargins,
        paperWidthMm: widthMm,
        paperHeightMm: heightMm,
        userScale: activeScale,
        offsetXMm: pageSettings.bindingSide === 'left' ? pageSettings.bindingGutterMm : 0,
        offsetYMm: pageSettings.bindingSide === 'top' ? pageSettings.bindingGutterMm : 0,
      })
    : null;

  const isZoomed = zoomPan.scale > 1.01;
  const pageMap = new Map(doc.pages.map((p) => [p.pageNumber, p]));

  const resolvePages = (nums: number[] | null): ParsedPage[] | null => {
    if (nums === null) return null;
    return nums
      .map((n) => pageMap.get(n))
      .filter((p): p is ParsedPage => Boolean(p));
  };

  const allLogicalSides = groupPagesIntoSides(
    plan.selectedPages,
    pageSettings.pagesPerSheet
  );

  const tabs: {
    id: PreviewTab;
    label: string;
    mobileLabel: string;
    countText: string;
  }[] = [
    {
      id: 'all',
      label: 'Все стороны',
      mobileLabel: 'Все',
      countText: `${allLogicalSides.length}`,
    },
    {
      id: 'pass1',
      label: 'Проход 1 · Лицо',
      mobileLabel: 'Лицо',
      countText: `${plan.pass1Slots.length}`,
    },
    {
      id: 'pass2',
      label: 'Проход 2 · Оборот',
      mobileLabel: 'Оборот',
      countText: `${plan.pass2Slots.length}`,
    },
    {
      id: 'sheets',
      label: 'Пары на листе',
      mobileLabel: 'Пары',
      countText: `${plan.totalSheets}`,
    },
  ];

  const isLongEdge = duplexSettings.flipEdge === 'long-edge';
  const isReverse = duplexSettings.trayOrder === 'face-up-reverse';

  return (
    <div className="flex flex-col h-full min-h-0 w-full max-w-full overflow-x-hidden">
      {doc.scopedCss && <style>{doc.scopedCss}</style>}

      {/* Preview Sub-Header */}
      <div className="lg:sticky lg:top-0 z-10 bg-white/95 backdrop-blur-md border-b border-slate-200 px-3 sm:px-6 py-2.5 w-full max-w-full">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
          <div
            role="tablist"
            aria-label="Режим предварительного просмотра"
            className="grid grid-cols-4 sm:flex items-center gap-1 p-1 bg-slate-100 rounded-xl"
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  onClick={() => onChangeTab(tab.id)}
                  className={`min-h-[38px] px-1.5 sm:px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center justify-center ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <span className="sm:hidden">{tab.mobileLabel}</span>
                  <span className="hidden sm:inline">{tab.label}</span>
                  <span className="ml-1 sm:ml-1.5 text-slate-400 font-mono-tabular">
                    {tab.countText}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between sm:justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowMarginGuide((prev) => !prev)}
              aria-pressed={showMarginGuide}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showMarginGuide
                  ? 'border-blue-600 bg-blue-50 text-blue-800'
                  : 'border-slate-200 bg-white text-slate-600 hover:text-slate-900'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Поля</span>
            </button>

            <div className="flex items-center gap-1 border border-slate-200 bg-white rounded-lg p-0.5">
              <button
                type="button"
                aria-label="Уменьшить масштаб просмотра"
                onClick={() => applyTargetZoom(Number((zoomPan.scale - 0.35).toFixed(2)))}
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="Текущий масштаб просмотра"
                onClick={() => applyTargetZoom(1)}
                className="min-h-[34px] px-2 text-xs font-mono-tabular font-medium text-slate-700 hover:bg-slate-100 rounded-md whitespace-nowrap cursor-pointer"
              >
                {!isZoomed ? 'Авто' : `${Math.round(zoomPan.scale * 100)}%`}
              </button>
              <button
                type="button"
                aria-label="Увеличить масштаб просмотра"
                onClick={() => applyTargetZoom(Number((zoomPan.scale + 0.35).toFixed(2)))}
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {isZoomed && (
          <div className="mt-2 flex items-center justify-between text-[11px] text-blue-900 bg-blue-50 border border-blue-200/70 rounded-lg px-3 py-1.5">
            <span>Документ увеличен ({Math.round(zoomPan.scale * 100)}%) — двигайте пальцем свободно в любую сторону</span>
            <button
              type="button"
              onClick={() => applyTargetZoom(1)}
              className="font-semibold underline ml-2 whitespace-nowrap cursor-pointer"
            >
              Сбросить
            </button>
          </div>
        )}
      </div>

      {/* Document Viewport: vertical scroll only when 1x; full free 360° 2D pan + pinch zoom when zoomed */}
      <div
        ref={containerRef}
        data-testid="preview-canvas"
        data-pan-locked={isZoomed ? 'false' : 'true'}
        data-zoom-scale={zoomPan.scale.toFixed(2)}
        data-pan-x={Math.round(zoomPan.panX)}
        data-pan-y={Math.round(zoomPan.panY)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`flex-1 relative w-full max-w-full ${
          isZoomed
            ? 'overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing'
            : 'overflow-y-auto overflow-x-hidden lock-pan-y'
        }`}
      >
        <div
          ref={contentRef}
          data-testid="preview-transform-layer"
          className="px-3 sm:px-8 py-5 space-y-7 w-full"
          style={
            isZoomed
              ? {
                  transform: `translate3d(${zoomPan.panX.toFixed(1)}px, ${zoomPan.panY.toFixed(
                    1
                  )}px, 0) scale(${zoomPan.scale})`,
                  transformOrigin: '0 0',
                }
              : undefined
          }
        >
          {/* Numeric Margins & Rulers Summary Card when «Поля» is active */}
          {showMarginGuide && (
            <div
              data-testid="margin-summary-bar"
              className="max-w-2xl mx-auto rounded-xl border border-blue-200 bg-blue-50/90 px-3.5 py-2.5 text-xs text-slate-800 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-blue-950">
                  Линейка и поля листа ({pageSettings.paperFormat}: {widthMm} × {heightMm} мм)
                </span>
                <span className="font-mono-tabular text-[11px] font-medium text-blue-800">
                  {Math.round(activeScale * 100)}% · 1 деление = 5 мм
                </span>
              </div>

              {firstDocMargins && frontEffectiveMargins ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] font-mono-tabular">
                  <div className="bg-white/80 rounded-lg px-2.5 py-1.5 border border-blue-100">
                    <span className="text-slate-500 font-sans block text-[10px]">
                      Поля документа (Word):
                    </span>
                    <span className="font-semibold text-slate-900">
                      Верх {firstDocMargins.top} · Низ {firstDocMargins.bottom} · Лево{' '}
                      {firstDocMargins.left} · Право {firstDocMargins.right} мм
                      {firstDocMargins.gutter ? ` (+переплёт ${firstDocMargins.gutter})` : ''}
                    </span>
                  </div>
                  <div className="bg-white/80 rounded-lg px-2.5 py-1.5 border border-blue-100">
                    <span className="text-slate-500 font-sans block text-[10px]">
                      Итого на листе · Текстовая область:
                    </span>
                    <span className="font-semibold text-slate-900">
                      {frontEffectiveMargins.textWidthMm} × {frontEffectiveMargins.textHeightMm} мм
                      {pageSettings.bindingGutterMm > 0 &&
                        ` · Сдвиг ${pageSettings.bindingGutterMm} мм`}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-slate-700 font-mono-tabular">
                  Размер листа: {widthMm} × {heightMm} мм · Край принтера: 4 мм · Сдвиг переплёта:{' '}
                  {pageSettings.bindingGutterMm} мм
                </p>
              )}

              <p className="text-[10.5px] text-slate-600">
                Синий пунктир — граница текста (поля) · Красный пунктир — край печати принтера (4 мм).
              </p>
            </div>
          )}

          {/* Calibration quick-diagnostic banner right in preview */}
          {doc.isCalibrationSheet && onApplyTroubleshoot && (
            <div className="max-w-2xl mx-auto rounded-2xl border border-amber-200 bg-amber-50/90 p-3.5 sm:p-4 space-y-2.5">
              <p className="text-xs sm:text-sm font-semibold text-amber-950">
                Пробный лист: распечатайте 1 лист, переверните и сравните стороны
              </p>
              <p className="text-xs text-amber-900 leading-relaxed">
                Сначала нажмите «Печать · 2 прохода» и отправьте Проход 1. После выхода листа переверните его и вставьте в лоток для Прохода 2. Если оборот вышел с ошибкой — исправьте в 1 касание:
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => onApplyTroubleshoot('flip-180')}
                  className={`min-h-[42px] flex items-center justify-between gap-1.5 px-3 py-1.5 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                    duplexSettings.rotateEven180
                      ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                      : 'border-amber-200 bg-white text-slate-800 font-medium'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <RotateCw className="w-3.5 h-3.5 shrink-0" />
                    <span>Вверх ногами (180°)</span>
                  </span>
                  {duplexSettings.rotateEven180 && <Check className="w-3.5 h-3.5 text-blue-700 shrink-0" />}
                </button>
                <button
                  type="button"
                  onClick={() => onApplyTroubleshoot('toggle-tray-order')}
                  className="min-h-[42px] flex items-center justify-between gap-1.5 px-3 py-1.5 rounded-lg border border-amber-200 bg-white text-slate-800 text-left text-xs font-medium transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5">
                    <ArrowDownUp className="w-3.5 h-3.5 shrink-0" />
                    <span>{isReverse ? 'Порядок: Обратный' : 'Порядок: Прямой'}</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onApplyTroubleshoot('safe-margins')}
                  className={`min-h-[42px] flex items-center justify-between gap-1.5 px-3 py-1.5 rounded-lg border text-left text-xs transition-colors cursor-pointer ${
                    pageSettings.marginPreset === 'safe-fit'
                      ? 'border-blue-600 bg-blue-50 text-blue-900 font-semibold'
                      : 'border-amber-200 bg-white text-slate-800 font-medium'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Обрезало края (94%)</span>
                  </span>
                  {pageSettings.marginPreset === 'safe-fit' && (
                    <Check className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                  )}
                </button>
              </div>
            </div>
          )}

          {plan.selectedPages.length === 0 ? (
            <div className="max-w-md mx-auto text-center py-16">
              <p className="text-sm font-semibold text-slate-800">
                Нет выбранных страниц для печати
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Проверьте указанный диапазон или фильтр чётных/нечётных страниц.
              </p>
            </div>
          ) : activeTab === 'all' ? (
            allLogicalSides.map((sidePages, idx) => {
              const sideType: 'front' | 'back' = idx % 2 === 0 ? 'front' : 'back';
              return (
                <div key={`all-${sidePages.join('-')}`} className="space-y-2">
                  <div className="flex items-center justify-center gap-2 text-xs text-slate-500 font-mono-tabular">
                    <span>Стр. {formatPageGroupLabel(sidePages)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Лист {Math.floor(idx / 2) + 1} ({sideType === 'front' ? 'Лицевая' : 'Оборот'})
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {widthMm}×{heightMm} мм
                    </span>
                  </div>
                  <PageFrame
                    pages={resolvePages(sidePages)}
                    pagesPerSheet={pageSettings.pagesPerSheet}
                    side={sideType}
                    paperFormat={pageSettings.paperFormat}
                    orientation={pageSettings.orientation}
                    marginPreset={pageSettings.marginPreset}
                    scalePercent={pageSettings.scalePercent}
                    bindingGutterMm={pageSettings.bindingGutterMm}
                    mirrorMargins={pageSettings.mirrorMargins}
                    bindingSide={pageSettings.bindingSide}
                    displayZoom={autoFitZoom}
                    showMarginGuide={showMarginGuide}
                  />
                </div>
              );
            })
          ) : activeTab === 'pass1' ? (
            <>
              <div className="max-w-xl mx-auto rounded-xl border border-blue-200/80 bg-blue-50/75 px-4 py-3 text-xs text-slate-700 space-y-1">
                <p className="font-semibold text-blue-950">
                  Проход 1 · Лицевая сторона ({plan.pass1Slots.length}{' '}
                  {formatSheetsWord(plan.pass1Slots.length)})
                </p>
                <p className="leading-relaxed">
                  Очередь печати:{' '}
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    {plan.pass1Slots
                      .map((s) => `Л${s.sheetNumber} (стр. ${formatPageGroupLabel(s.pageNumbers)})`)
                      .join(' → ')}
                  </span>
                  . Дождитесь выхода всей пачки целиком, не вытаскивайте листы после 1-го или 2-го листа.
                </p>
              </div>
              {plan.pass1Slots.map((slot, idx) => (
                <div key={`p1-${slot.copyIndex}-${slot.slotIndex}`} className="space-y-1.5">
                  <div className="flex items-center justify-center gap-2 text-xs text-slate-500 font-mono-tabular">
                    <span className="font-semibold text-blue-700">Очередь #{idx + 1}</span>
                    <span aria-hidden="true">·</span>
                    <span>Лист {slot.sheetNumber} (Лицо)</span>
                    <span aria-hidden="true">·</span>
                    <span>Стр. {formatPageGroupLabel(slot.pageNumbers)}</span>
                  </div>
                  <p className="text-center text-[11px] font-medium text-blue-700">
                    ▲ Верх листа (край подачи к роликам принтера)
                  </p>
                  <PageFrame
                    pages={resolvePages(slot.pageNumbers)}
                    pagesPerSheet={pageSettings.pagesPerSheet}
                    side="front"
                    paperFormat={pageSettings.paperFormat}
                    orientation={pageSettings.orientation}
                    marginPreset={pageSettings.marginPreset}
                    scalePercent={pageSettings.scalePercent}
                    bindingGutterMm={pageSettings.bindingGutterMm}
                    mirrorMargins={pageSettings.mirrorMargins}
                    bindingSide={pageSettings.bindingSide}
                    displayZoom={autoFitZoom}
                    showMarginGuide={showMarginGuide}
                  />
                </div>
              ))}
            </>
          ) : activeTab === 'pass2' ? (
            <>
              <div className="max-w-xl mx-auto rounded-xl border border-amber-200/80 bg-amber-50/75 px-4 py-3 text-xs text-slate-700 space-y-1">
                <p className="font-semibold text-amber-950">
                  Проход 2 · Оборот ({plan.pass2Slots.length}{' '}
                  {formatSheetsWord(plan.pass2Slots.length)}) ·{' '}
                  {isLongEdge ? 'Переворот по длинному краю' : 'Переворот по короткому краю'}
                </p>
                <p className="leading-relaxed">
                  Всю стопку после Прохода 1 переверните целиком{' '}
                  <strong>на чистую сторону</strong> (не по кругу и не по 1 листу!) и вставьте обратно в лоток за один раз. Очередь печати:{' '}
                  <span className="font-mono-tabular font-semibold text-slate-900">
                    {plan.pass2Slots
                      .map((s) =>
                        s.pageNumbers === null
                          ? `Л${s.sheetNumber} (пусто)`
                          : `Л${s.sheetNumber} (стр. ${formatPageGroupLabel(s.pageNumbers)})`
                      )
                      .join(' → ')}
                  </span>
                  {duplexSettings.rotateEven180 && ' · Поворот 180° включён'}.
                </p>
                {plan.hasOddTrailingSheet && plan.lastOddLabel && (
                  <p className="text-[11px] text-amber-900 leading-relaxed pt-0.5">
                    {plan.needsRemoveLastSheetReminder
                      ? `У документа нечётное число сторон: последний лист (стр. ${plan.lastOddLabel}) отложите в сторону — остальные вставьте одной пачкой.`
                      : `Последняя стр. ${plan.lastOddLabel} не имеет оборота, поэтому пустая страница в начале очереди просто прогонит последний лист чистым — вставляйте всю пачку целиком!`}
                  </p>
                )}
              </div>
              {plan.pass2Slots.map((slot, idx) => (
                <div key={`p2-${slot.copyIndex}-${slot.slotIndex}`} className="space-y-1.5">
                  <div className="flex items-center justify-center gap-2 text-xs text-slate-500 font-mono-tabular">
                    <span className="font-semibold text-amber-700">Очередь #{idx + 1}</span>
                    <span aria-hidden="true">·</span>
                    <span>Лист {slot.sheetNumber} (Оборот)</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {slot.pageNumbers === null
                        ? 'Пустая страница'
                        : `Стр. ${formatPageGroupLabel(slot.pageNumbers)}`}
                    </span>
                    {slot.rotate180 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>180°</span>
                      </>
                    )}
                  </div>
                  <p className="text-center text-[11px] font-medium text-amber-800">
                    {slot.rotate180
                      ? '▼ Развёрнуто на 180° (совпадёт с лицом при перевороте сверху вниз)'
                      : '▲ Верх совпадает с лицевой стороной (переворот как книга слева направо)'}
                  </p>
                  <PageFrame
                    pages={resolvePages(slot.pageNumbers)}
                    pagesPerSheet={pageSettings.pagesPerSheet}
                    side="back"
                    paperFormat={pageSettings.paperFormat}
                    orientation={pageSettings.orientation}
                    marginPreset={pageSettings.marginPreset}
                    scalePercent={pageSettings.scalePercent}
                    bindingGutterMm={pageSettings.bindingGutterMm}
                    mirrorMargins={pageSettings.mirrorMargins}
                    bindingSide={pageSettings.bindingSide}
                    rotate180={slot.rotate180}
                    blankNote={slot.note}
                    displayZoom={autoFitZoom}
                    showMarginGuide={showMarginGuide}
                  />
                </div>
              ))}
            </>
          ) : (
            <div className="space-y-7 max-w-5xl mx-auto">
              <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <span>
                  Здесь видно, какие страницы окажутся спереди и сзади на каждом физическом листе.
                  Переворот:{' '}
                  <strong className="text-slate-900">
                    {isLongEdge ? 'по длинному краю (как книга)' : 'по короткому краю (блокнот)'}
                  </strong>
                  .
                </span>
              </div>

              {plan.sheets.map((sheet) => {
                const interactiveSide = flippedPairSide[sheet.sheetNumber];
                return (
                  <div
                    key={`sheet-pair-${sheet.sheetNumber}`}
                    className="rounded-2xl border border-slate-200 bg-white/90 p-4 sm:p-6 space-y-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                      <div>
                        <span className="font-semibold text-slate-900 font-mono-tabular">
                          Физический лист {sheet.sheetNumber}
                          {pageSettings.copies > 1 && ` · Копия ${sheet.copyIndex}`}
                        </span>
                        <span className="ml-2 font-mono-tabular text-slate-500">
                          Лицо: стр. {formatPageGroupLabel(sheet.frontPages)} · Оборот:{' '}
                          {sheet.backPages === null
                            ? 'Пусто'
                            : `стр. ${formatPageGroupLabel(sheet.backPages)}`}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setFlippedPairSide((prev) => ({
                            ...prev,
                            [sheet.sheetNumber]:
                              prev[sheet.sheetNumber] === 'back' ? 'front' : 'back',
                          }))
                        }
                        className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs font-semibold cursor-pointer"
                      >
                        <FlipHorizontal2 className="w-3.5 h-3.5" />
                        <span>
                          {interactiveSide === 'back'
                            ? 'Показать лицевую'
                            : 'Перевернуть лист'}
                        </span>
                      </button>
                    </div>

                    {interactiveSide === 'back' ? (
                      <div className="space-y-2 py-2">
                        <p className="text-center text-xs font-semibold text-amber-800">
                          Обратная сторона листа {sheet.sheetNumber} ·{' '}
                          {sheet.backPages === null
                            ? 'Пусто'
                            : `Стр. ${formatPageGroupLabel(sheet.backPages)}`}
                          {duplexSettings.rotateEven180 ? ' (повёрнуто 180°)' : ''}
                        </p>
                        <PageFrame
                          pages={resolvePages(sheet.backPages)}
                          pagesPerSheet={pageSettings.pagesPerSheet}
                          side="back"
                          paperFormat={pageSettings.paperFormat}
                          orientation={pageSettings.orientation}
                          marginPreset={pageSettings.marginPreset}
                          scalePercent={pageSettings.scalePercent}
                          bindingGutterMm={pageSettings.bindingGutterMm}
                          mirrorMargins={pageSettings.mirrorMargins}
                          bindingSide={pageSettings.bindingSide}
                          rotate180={duplexSettings.rotateEven180}
                          blankNote="Оборот последнего листа остаётся чистым"
                          displayZoom={autoFitZoom * 0.85}
                          showMarginGuide={showMarginGuide}
                        />
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] items-center gap-4">
                        <div className="space-y-2">
                          <p className="text-center text-xs font-medium text-blue-700">
                            ▲ Лицевая · Стр. {formatPageGroupLabel(sheet.frontPages)}
                          </p>
                          <PageFrame
                            pages={resolvePages(sheet.frontPages)}
                            pagesPerSheet={pageSettings.pagesPerSheet}
                            side="front"
                            paperFormat={pageSettings.paperFormat}
                            orientation={pageSettings.orientation}
                            marginPreset={pageSettings.marginPreset}
                            scalePercent={pageSettings.scalePercent}
                            bindingGutterMm={pageSettings.bindingGutterMm}
                            mirrorMargins={pageSettings.mirrorMargins}
                            bindingSide={pageSettings.bindingSide}
                            displayZoom={spreadZoom}
                            showMarginGuide={showMarginGuide}
                          />
                        </div>

                        <div className="flex flex-col items-center justify-center text-slate-400 gap-1">
                          <ArrowLeftRight className="w-5 h-5" />
                          <span className="text-[10px] font-medium text-slate-500">
                            {isLongEdge ? 'Как книга' : 'Сверху вниз'}
                          </span>
                        </div>

                        <div className="space-y-2">
                          <p className="text-center text-xs font-medium text-amber-700">
                            {duplexSettings.rotateEven180 ? '▼' : '▲'} Оборот ·{' '}
                            {sheet.backPages === null
                              ? 'Пусто'
                              : `Стр. ${formatPageGroupLabel(sheet.backPages)}`}
                          </p>
                          <PageFrame
                            pages={resolvePages(sheet.backPages)}
                            pagesPerSheet={pageSettings.pagesPerSheet}
                            side="back"
                            paperFormat={pageSettings.paperFormat}
                            orientation={pageSettings.orientation}
                            marginPreset={pageSettings.marginPreset}
                            scalePercent={pageSettings.scalePercent}
                            bindingGutterMm={pageSettings.bindingGutterMm}
                            mirrorMargins={pageSettings.mirrorMargins}
                            bindingSide={pageSettings.bindingSide}
                            rotate180={duplexSettings.rotateEven180}
                            blankNote="Оборот последнего листа остаётся чистым"
                            displayZoom={spreadZoom}
                            showMarginGuide={showMarginGuide}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
