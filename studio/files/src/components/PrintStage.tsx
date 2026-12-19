import React from 'react';
import type { PageSettings, ParsedDocument, ParsedPage, PrintSlot } from '../types/print';
import { getPaperDimensionsMm } from '../utils/duplexPlanner';
import { PageFrame } from './PageFrame';

interface PrintStageProps {
  doc: ParsedDocument | null;
  pageSettings: PageSettings;
  slotsToPrint: PrintSlot[];
  stageRef?: React.RefObject<HTMLDivElement | null>;
}

export const PrintStage: React.FC<PrintStageProps> = ({
  doc,
  pageSettings,
  slotsToPrint,
  stageRef,
}) => {
  if (!doc || slotsToPrint.length === 0) {
    return <div id="print-stage" ref={stageRef} aria-hidden="true" />;
  }

  const { widthMm, heightMm } = getPaperDimensionsMm(
    pageSettings.paperFormat,
    pageSettings.orientation
  );

  const pageMap = new Map(doc.pages.map((p) => [p.pageNumber, p]));

  return (
    <div id="print-stage" ref={stageRef} aria-hidden="true">
      <style>{`
        @page {
          size: ${widthMm}mm ${heightMm}mm;
          margin: 0 !important;
          @top-left { content: none !important; }
          @top-center { content: none !important; }
          @top-right { content: none !important; }
          @bottom-left { content: none !important; }
          @bottom-center { content: none !important; }
          @bottom-right { content: none !important; }
        }
      `}</style>
      {doc.scopedCss && <style>{doc.scopedCss}</style>}
      {slotsToPrint.map((slot) => {
        const resolvedPages: ParsedPage[] | null =
          slot.pageNumbers === null
            ? null
            : slot.pageNumbers
                .map((num) => pageMap.get(num))
                .filter((p): p is ParsedPage => Boolean(p));

        return (
          <PageFrame
            key={`${slot.side}-${slot.copyIndex}-${slot.slotIndex}`}
            pages={resolvedPages}
            pagesPerSheet={pageSettings.pagesPerSheet}
            side={slot.side}
            paperFormat={pageSettings.paperFormat}
            orientation={pageSettings.orientation}
            marginPreset={pageSettings.marginPreset}
            scalePercent={pageSettings.scalePercent}
            bindingGutterMm={pageSettings.bindingGutterMm}
            mirrorMargins={pageSettings.mirrorMargins}
            bindingSide={pageSettings.bindingSide}
            rotate180={slot.rotate180}
            forPrint={true}
            scopedCss={doc.scopedCss}
          />
        );
      })}
    </div>
  );
};
