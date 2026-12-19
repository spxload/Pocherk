import React from 'react';
import type {
  BindingSide,
  MarginPreset,
  Orientation,
  PagesPerSheet,
  PaperFormat,
  ParsedPage,
} from '../types/print';
import {
  computeSideGutterOffsetMm,
  getMarginPresetScaleAndPad,
  getPaperDimensionsMm,
  MM_TO_PX,
} from '../utils/duplexPlanner';
import { computeEffectiveSheetMarginsMm } from '../utils/wordTabLayout';
import { MarginRulerOverlay } from './MarginRulerOverlay';

interface PageFrameProps {
  pages: ParsedPage[] | null; // null = intentional blank separator sheet
  pagesPerSheet?: PagesPerSheet;
  side?: 'front' | 'back';
  paperFormat: PaperFormat;
  orientation: Orientation;
  marginPreset: MarginPreset;
  scalePercent: number;
  bindingGutterMm?: number;
  mirrorMargins?: boolean;
  bindingSide?: BindingSide;
  rotate180?: boolean;
  displayZoom?: number;
  showMarginGuide?: boolean;
  blankNote?: string;
  forPrint?: boolean;
  scopedCss?: string;
}

const SinglePageContent: React.FC<{
  page: ParsedPage;
  boxWidthPx: number;
  boxHeightPx: number;
  userScale: number;
}> = ({ page, boxWidthPx, boxHeightPx, userScale }) => {
  const fitX = boxWidthPx / page.sourceWidthPx;
  const fitY = boxHeightPx / page.sourceHeightPx;
  const scale = Math.min(fitX, fitY) * userScale;
  const scaledWidthPx = page.sourceWidthPx * scale;
  const scaledHeightPx = page.sourceHeightPx * scale;
  const offsetLeftPx = (boxWidthPx - scaledWidthPx) / 2;
  const offsetTopPx = (boxHeightPx - scaledHeightPx) / 2;

  return (
    <div className="relative w-full h-full overflow-hidden">
      <div
        className="docx-locked-page absolute"
        style={{
          left: `${offsetLeftPx.toFixed(2)}px`,
          top: `${offsetTopPx.toFixed(2)}px`,
          width: `${page.sourceWidthPx}px`,
          height: `${page.sourceHeightPx}px`,
          transform: `scale(${scale.toFixed(5)})`,
          transformOrigin: '0 0',
        }}
      >
        {page.kind === 'docx' ? (
          <div
            className="docx-wrapper w-full h-full"
            style={{ background: 'transparent', padding: 0 }}
          >
            <section
              className="docx"
              style={{
                width: `${page.sourceWidthPx}px`,
                minHeight: `${page.sourceHeightPx}px`,
                height: `${page.sourceHeightPx}px`,
                padding: page.paddingCss,
                margin: 0,
                boxShadow: 'none',
                overflow: 'hidden',
                background: '#ffffff',
                color: '#000000',
              }}
              dangerouslySetInnerHTML={{ __html: page.htmlContent || '' }}
            />
          </div>
        ) : (
          <img
            src={page.imageDataUrl}
            alt={`Страница ${page.pageNumber}`}
            referrerPolicy="no-referrer"
            className="w-full h-full object-contain block"
          />
        )}
      </div>
    </div>
  );
};

export const PageFrame: React.FC<PageFrameProps> = ({
  pages,
  pagesPerSheet = 1,
  side = 'front',
  paperFormat,
  orientation,
  marginPreset,
  scalePercent,
  bindingGutterMm = 0,
  mirrorMargins = true,
  bindingSide = 'left',
  rotate180 = false,
  displayZoom = 1,
  showMarginGuide = false,
  blankNote,
  forPrint = false,
  scopedCss,
}) => {
  const { widthMm, heightMm } = getPaperDimensionsMm(paperFormat, orientation);
  const sheetWidthPx = Math.round(widthMm * MM_TO_PX);
  const sheetHeightPx = Math.round(heightMm * MM_TO_PX);

  const presetInfo = getMarginPresetScaleAndPad(marginPreset);
  const userScale = (scalePercent / 100) * presetInfo.scaleMultiplier;

  const { offsetXMm, offsetYMm } = computeSideGutterOffsetMm({
    side,
    bindingGutterMm,
    mirrorMargins,
    bindingSide,
  });

  // Shrink content area slightly when binding gutter is present so opposite margin isn't pushed off-page
  const gutterPxX = Math.abs(offsetXMm) * MM_TO_PX;
  const gutterPxY = Math.abs(offsetYMm) * MM_TO_PX;
  const usableWidthPx = Math.max(120, sheetWidthPx - gutterPxX);
  const usableHeightPx = Math.max(120, sheetHeightPx - gutterPxY);

  const paddingLeftPx = offsetXMm > 0 ? gutterPxX : 0;
  const paddingRightPx = offsetXMm < 0 ? gutterPxX : 0;
  const paddingTopPx = offsetYMm > 0 ? gutterPxY : 0;
  const paddingBottomPx = offsetYMm < 0 ? gutterPxY : 0;

  // Determine N-up grid geometry
  const isTwoCols =
    pagesPerSheet === 4 || (pagesPerSheet === 2 && orientation === 'landscape');
  const isTwoRows =
    pagesPerSheet === 4 || (pagesPerSheet === 2 && orientation === 'portrait');
  const cols = isTwoCols ? 2 : 1;
  const rows = isTwoRows ? 2 : 1;
  const cellWidthPx = usableWidthPx / cols;
  const cellHeightPx = usableHeightPx / rows;

  const isBlank = pages === null || pages.length === 0;

  const sheetInner = (
    <div
      data-blank-sheet={isBlank ? 'true' : 'false'}
      className={forPrint ? 'print-sheet' : 'relative bg-white overflow-hidden select-none'}
      style={{
        width: `${sheetWidthPx}px`,
        height: `${sheetHeightPx}px`,
        backgroundColor: '#ffffff',
      }}
    >
      {forPrint && scopedCss && <style>{scopedCss}</style>}
      {isBlank ? (
        <div
          className="w-full h-full flex flex-col items-center justify-center text-center px-8"
          style={{
            transform: rotate180 ? 'rotate(180deg)' : undefined,
          }}
        >
          {!forPrint && (
            <div className="border border-dashed border-slate-300 rounded-xl px-6 py-8 max-w-sm bg-slate-50/70">
              <p className="text-sm font-semibold text-slate-700">Пустая оборотная страница</p>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                {blankNote ||
                  'Добавлена автоматически, чтобы остальные чётные страницы легли строго на свои листы при обратной подаче.'}
              </p>
            </div>
          )}
        </div>
      ) : (
        <div
          className="w-full h-full"
          style={{
            paddingLeft: `${paddingLeftPx}px`,
            paddingRight: `${paddingRightPx}px`,
            paddingTop: `${paddingTopPx}px`,
            paddingBottom: `${paddingBottomPx}px`,
            transform: rotate180 ? 'rotate(180deg)' : undefined,
            transformOrigin: 'center center',
            boxSizing: 'border-box',
          }}
        >
          <div
            className="w-full h-full grid"
            style={{
              gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
            }}
          >
            {pages.map((p) => (
              <SinglePageContent
                key={`cell-${p.pageNumber}`}
                page={p}
                boxWidthPx={cellWidthPx}
                boxHeightPx={cellHeightPx}
                userScale={userScale}
              />
            ))}
          </div>
        </div>
      )}

    </div>
  );

  if (forPrint) {
    return sheetInner;
  }

  const zoomedWidth = Math.round(sheetWidthPx * displayZoom);
  const zoomedHeight = Math.round(sheetHeightPx * displayZoom);

  const sourceWordMargins =
    pagesPerSheet === 1 && pages && pages.length === 1 ? pages[0].marginsMm : undefined;
  const hasWordMargins = Boolean(sourceWordMargins);

  const effectiveMargins = computeEffectiveSheetMarginsMm({
    sourceMarginsMm: sourceWordMargins ?? {
      top: Math.max(4, presetInfo.extraSafePaddingMm),
      right: Math.max(4, presetInfo.extraSafePaddingMm),
      bottom: Math.max(4, presetInfo.extraSafePaddingMm),
      left: Math.max(4, presetInfo.extraSafePaddingMm),
    },
    paperWidthMm: widthMm,
    paperHeightMm: heightMm,
    userScale,
    offsetXMm,
    offsetYMm,
  });

  const sheetCard = (
    <div
      className="relative mx-auto shrink-0 rounded-sm bg-white shadow-[0_6px_24px_rgba(15,23,42,0.09)] ring-1 ring-slate-200/90 overflow-hidden"
      style={{
        width: `${zoomedWidth}px`,
        height: `${zoomedHeight}px`,
      }}
    >
      <div
        style={{
          width: `${sheetWidthPx}px`,
          height: `${sheetHeightPx}px`,
          transform: `scale(${displayZoom})`,
          transformOrigin: 'top left',
        }}
      >
        {sheetInner}
      </div>
    </div>
  );

  if (showMarginGuide) {
    return (
      <MarginRulerOverlay
        paperWidthMm={widthMm}
        paperHeightMm={heightMm}
        zoomedWidthPx={zoomedWidth}
        zoomedHeightPx={zoomedHeight}
        margins={effectiveMargins}
        hasWordMargins={hasWordMargins}
        bindingGutterMm={bindingGutterMm}
      >
        {sheetCard}
      </MarginRulerOverlay>
    );
  }

  return sheetCard;
};
