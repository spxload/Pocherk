import type { PageMarginsMm } from '../types/print';

export interface ParsedTabStop {
  posPt: number;
  style: string; // 'left' | 'right' | 'center' | 'decimal' | 'clear' | 'bar' | 'num'
  leader: string; // 'none' | 'dot' | 'middleDot' | 'hyphen' | 'underscore' | 'heavy'
}

export interface EffectiveSheetMarginsMm {
  top: number;
  right: number;
  bottom: number;
  left: number;
  textWidthMm: number;
  textHeightMm: number;
  gutterLeftMm: number;
  gutterRightMm: number;
  gutterTopMm: number;
  gutterBottomMm: number;
}

export const PT_TO_PX = 96 / 72;
export const PX_TO_PT = 72 / 96;
export const PT_TO_MM = 25.4 / 72;
export const PX_TO_MM = 25.4 / 96;

export function parseCssLengthToPt(value: unknown, fallbackPt = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') return fallbackPt;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return fallbackPt;

  const num = parseFloat(trimmed);
  if (!Number.isFinite(num)) return fallbackPt;

  if (trimmed.endsWith('pt')) return num;
  if (trimmed.endsWith('px')) return num * PX_TO_PT;
  if (trimmed.endsWith('mm')) return (num / 25.4) * 72;
  if (trimmed.endsWith('cm')) return (num / 2.54) * 72;
  if (trimmed.endsWith('in')) return num * 72;
  return num;
}

export function parseCssLengthToMm(value: unknown, fallbackMm = 0): number {
  const pt = parseCssLengthToPt(value, Number.NaN);
  if (!Number.isFinite(pt)) return fallbackMm;
  return pt * PT_TO_MM;
}

export function normalizeTabList(
  rawTabs: Array<{ position?: unknown; pos?: unknown; style?: string; val?: string; leader?: string }> | undefined
): ParsedTabStop[] {
  if (!rawTabs || rawTabs.length === 0) return [];
  const list: ParsedTabStop[] = [];
  for (const t of rawTabs) {
    const posPt = parseCssLengthToPt(t.position ?? t.pos, Number.NaN);
    if (!Number.isFinite(posPt)) continue;
    list.push({
      posPt,
      style: (t.style || t.val || 'left').toLowerCase(),
      leader: (t.leader || 'none').toLowerCase(),
    });
  }
  return list.sort((a, b) => a.posPt - b.posPt);
}

export function resolveTabStopsForParagraph(params: {
  inlineTabs?: ParsedTabStop[];
  styleTabs?: ParsedTabStop[];
  defaultTabSizePt?: number;
}): ParsedTabStop[] {
  const merged = new Map<number, ParsedTabStop>();

  for (const t of params.styleTabs ?? []) {
    const key = Math.round(t.posPt * 10);
    merged.set(key, t);
  }
  for (const t of params.inlineTabs ?? []) {
    const key = Math.round(t.posPt * 10);
    if (t.style === 'clear') {
      merged.delete(key);
    } else {
      merged.set(key, t);
    }
  }

  return Array.from(merged.values())
    .filter((t) => t.style !== 'clear')
    .sort((a, b) => a.posPt - b.posPt);
}

export function pickNextTabStop(params: {
  tabStops: ParsedTabStop[];
  currentPt: number;
  defaultTabSizePt?: number;
}): ParsedTabStop {
  const defaultStep = Math.max(12, params.defaultTabSizePt || 36);
  const found = params.tabStops.find((t) => t.posPt > params.currentPt + 0.5);
  if (found) return found;

  const nextDefaultPos =
    Math.floor((params.currentPt + 0.5) / defaultStep + 1) * defaultStep;
  return {
    posPt: nextDefaultPos,
    style: 'left',
    leader: 'none',
  };
}

export function computeTabGapPx(params: {
  elemLeftPx: number;
  originLeftPx: number;
  maxRightPx: number;
  trailingWidthPx: number;
  tabStop: ParsedTabStop;
  pxPerPt?: number;
}): { gapPx: number; leader: string } {
  const pxPerPt = params.pxPerPt ?? PT_TO_PX;
  const targetPx = Math.min(
    params.originLeftPx + params.tabStop.posPt * pxPerPt,
    params.maxRightPx
  );

  let rawGapPx: number;
  if (params.tabStop.style === 'right' || params.tabStop.style === 'end' || params.tabStop.style === 'decimal') {
    rawGapPx = targetPx - params.elemLeftPx - params.trailingWidthPx - 0.75;
  } else if (params.tabStop.style === 'center') {
    rawGapPx = targetPx - params.trailingWidthPx / 2 - params.elemLeftPx - 0.5;
  } else {
    const maxSafe = Math.max(4, params.maxRightPx - params.elemLeftPx - 1);
    rawGapPx = Math.min(targetPx - params.elemLeftPx, maxSafe);
  }

  const gapPx = Math.max(4, rawGapPx);
  return {
    gapPx,
    leader: params.tabStop.leader,
  };
}

export function computeEffectiveSheetMarginsMm(params: {
  sourceMarginsMm: PageMarginsMm;
  paperWidthMm: number;
  paperHeightMm: number;
  userScale: number;
  offsetXMm: number;
  offsetYMm: number;
}): EffectiveSheetMarginsMm {
  const gutterLeftMm = params.offsetXMm > 0 ? params.offsetXMm : 0;
  const gutterRightMm = params.offsetXMm < 0 ? Math.abs(params.offsetXMm) : 0;
  const gutterTopMm = params.offsetYMm > 0 ? params.offsetYMm : 0;
  const gutterBottomMm = params.offsetYMm < 0 ? Math.abs(params.offsetYMm) : 0;

  const usableW = Math.max(20, params.paperWidthMm - gutterLeftMm - gutterRightMm);
  const usableH = Math.max(20, params.paperHeightMm - gutterTopMm - gutterBottomMm);

  const fitScale = Math.min(usableW / params.paperWidthMm, usableH / params.paperHeightMm) * params.userScale;
  const scaledW = params.paperWidthMm * fitScale;
  const scaledH = params.paperHeightMm * fitScale;

  const extraXEach = (usableW - scaledW) / 2;
  const extraYEach = (usableH - scaledH) / 2;

  const left = Math.max(0, gutterLeftMm + extraXEach + params.sourceMarginsMm.left * fitScale);
  const right = Math.max(0, gutterRightMm + extraXEach + params.sourceMarginsMm.right * fitScale);
  const top = Math.max(0, gutterTopMm + extraYEach + params.sourceMarginsMm.top * fitScale);
  const bottom = Math.max(0, gutterBottomMm + extraYEach + params.sourceMarginsMm.bottom * fitScale);

  const textWidthMm = Math.max(0, params.paperWidthMm - left - right);
  const textHeightMm = Math.max(0, params.paperHeightMm - top - bottom);

  return {
    top: Number(top.toFixed(1)),
    right: Number(right.toFixed(1)),
    bottom: Number(bottom.toFixed(1)),
    left: Number(left.toFixed(1)),
    textWidthMm: Number(textWidthMm.toFixed(1)),
    textHeightMm: Number(textHeightMm.toFixed(1)),
    gutterLeftMm: Number(gutterLeftMm.toFixed(1)),
    gutterRightMm: Number(gutterRightMm.toFixed(1)),
    gutterTopMm: Number(gutterTopMm.toFixed(1)),
    gutterBottomMm: Number(gutterBottomMm.toFixed(1)),
  };
}

interface DocxBodyNode {
  type?: string;
  styleName?: string;
  tabs?: Array<{ position?: unknown; style?: string; leader?: string }>;
  children?: DocxBodyNode[];
}

function collectBodyParagraphTabs(
  nodes: DocxBodyNode[] | undefined,
  out: Array<{ styleName?: string; tabs: ParsedTabStop[] }>
) {
  if (!nodes) return;
  for (const node of nodes) {
    if (node.type === 'paragraph') {
      out.push({
        styleName: node.styleName,
        tabs: normalizeTabList(node.tabs),
      });
    } else if (node.children) {
      collectBodyParagraphTabs(node.children, out);
    }
  }
}

/**
 * Replaces docx-preview's fragile wordSpacing tab stops with measured inline-block
 * tab spacers relative to the Word text column / table cell, guaranteeing TOC page numbers
 * and right-aligned tabs never wrap or drift on Chrome or iOS Safari.
 */
export function applyWordTabStopsLayout(
  bodyStage: HTMLElement,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wordDoc: any
): void {
  const styleTabsByCssClass = new Map<string, ParsedTabStop[]>();
  const styles: Array<{
    id?: string;
    cssName?: string;
    basedOn?: string;
    paragraphProps?: { tabs?: Array<{ position?: unknown; style?: string; leader?: string }> };
  }> = wordDoc?.stylesPart?.styles ?? [];

  const stylesById = new Map<string, (typeof styles)[number]>();
  for (const style of styles) {
    if (style.id) stylesById.set(style.id, style);
  }

  const resolveStyleInheritedTabs = (
    style: (typeof styles)[number],
    visited = new Set<string>()
  ): ParsedTabStop[] => {
    if (style.id && visited.has(style.id)) return [];
    if (style.id) visited.add(style.id);

    const parent = style.basedOn ? stylesById.get(style.basedOn) : undefined;
    const parentTabs = parent ? resolveStyleInheritedTabs(parent, visited) : [];
    const ownTabs = normalizeTabList(style.paragraphProps?.tabs);

    if (parentTabs.length === 0) return ownTabs;
    if (ownTabs.length === 0) return parentTabs;
    return resolveTabStopsForParagraph({ styleTabs: parentTabs, inlineTabs: ownTabs });
  };

  for (const style of styles) {
    const tabs = resolveStyleInheritedTabs(style);
    if (tabs.length > 0 && style.cssName) {
      styleTabsByCssClass.set(style.cssName, tabs);
    }
  }

  const defaultTabSizePt = parseCssLengthToPt(
    wordDoc?.settingsPart?.settings?.defaultTabStop,
    36
  );

  // Extract paragraph tab stops in document order (covers inline <w:tabs> + style-inherited tabs)
  const docParagraphs: Array<{ styleName?: string; tabs: ParsedTabStop[] }> = [];
  collectBodyParagraphTabs(wordDoc?.documentPart?.body?.children, docParagraphs);

  const domArticleParagraphs = Array.from(
    bodyStage.querySelectorAll('section.docx > article p')
  ) as HTMLElement[];
  const canMatchByIndex = domArticleParagraphs.length === docParagraphs.length;

  const pIndexMap = new Map<HTMLElement, number>();
  if (canMatchByIndex) {
    domArticleParagraphs.forEach((p, idx) => pIndexMap.set(p, idx));
  }

  const allTabParagraphs = Array.from(bodyStage.querySelectorAll('section.docx p')).filter(
    (p) => p.querySelector('.docx-tab-stop') !== null
  ) as HTMLElement[];

  for (const p of allTabParagraphs) {
    const tabSpans = Array.from(p.querySelectorAll('.docx-tab-stop')) as HTMLElement[];
    if (tabSpans.length === 0) continue;

    // Resolve tab stops from matching style classes and/or inline paragraph definition
    let styleTabs: ParsedTabStop[] = [];
    for (const cls of Array.from(p.classList)) {
      const found = styleTabsByCssClass.get(cls);
      if (found && found.length > 0) {
        styleTabs = found;
        break;
      }
    }

    const pIdx = pIndexMap.get(p);
    const inlineTabs = pIdx !== undefined ? docParagraphs[pIdx]?.tabs ?? [] : [];

    let tabStops = resolveTabStopsForParagraph({
      inlineTabs,
      styleTabs,
      defaultTabSizePt,
    });

    // Determine coordinate origin (table cell inner box or article column box)
    const td = p.closest('td, th') as HTMLElement | null;
    const containerEl =
      td ||
      (p.closest('article') as HTMLElement | null) ||
      (p.closest('header, footer') as HTMLElement | null) ||
      (p.closest('section.docx') as HTMLElement | null);

    if (!containerEl) continue;

    const containerRect = containerEl.getBoundingClientRect();
    const containerCs = window.getComputedStyle(containerEl);
    const hasInnerPadding = Boolean(td) || containerEl.matches('section.docx');
    const padLeft = hasInnerPadding ? parseFloat(containerCs.paddingLeft) || 0 : 0;
    const padRight = hasInnerPadding ? parseFloat(containerCs.paddingRight) || 0 : 0;
    const pRect = p.getBoundingClientRect();
    const pCs = window.getComputedStyle(p);
    const pPadRight = parseFloat(pCs.paddingRight) || 0;

    const originLeftPx = containerRect.left + padLeft;
    const maxRightPx = Math.min(
      containerRect.right - padRight,
      pRect.right - pPadRight
    );

    // If a Word TOC paragraph has a single trailing tab stop (or looks like TOC) without explicit
    // tab stops preserved, fall back to a right-aligned tab at the column right edge
    if (tabStops.length === 0 && tabSpans.length === 1) {
      const isTocLike = Array.from(p.classList).some((c) => /toc|оглав|содерж/i.test(c));
      if (isTocLike) {
        tabStops = [
          {
            posPt: (maxRightPx - originLeftPx) * PX_TO_PT,
            style: 'right',
            leader: 'dot',
          },
        ];
      }
    }

    // Reset all tab spans inside this paragraph first so earlier spans don't distort positions
    for (const span of tabSpans) {
      span.textContent = '\u200B';
      span.style.display = 'inline-block';
      span.style.width = '4px';
      span.style.height = '0.72em';
      span.style.wordSpacing = 'normal';
      span.style.textDecoration = 'none';
      span.style.borderBottom = 'none';
      span.style.margin = '0';
    }

    for (let i = 0; i < tabSpans.length; i++) {
      const span = tabSpans[i];
      const spanRect = span.getBoundingClientRect();
      const currentPt = (spanRect.left - originLeftPx) * PX_TO_PT;
      const tabStop = pickNextTabStop({
        tabStops,
        currentPt,
        defaultTabSizePt,
      });

      const range = document.createRange();
      range.setStartAfter(span);
      if (i + 1 < tabSpans.length) {
        range.setEndBefore(tabSpans[i + 1]);
      } else {
        range.setEnd(p, p.childNodes.length);
      }
      const trailingRect = range.getBoundingClientRect();
      const trailingWidthPx = trailingRect.width;

      const { gapPx, leader } = computeTabGapPx({
        elemLeftPx: spanRect.left,
        originLeftPx,
        maxRightPx,
        trailingWidthPx,
        tabStop,
      });

      const hasVisibleLeader =
        leader === 'dot' ||
        leader === 'middleDot' ||
        leader === 'middledot' ||
        leader === 'hyphen' ||
        leader === 'underscore' ||
        leader === 'heavy';

      if (hasVisibleLeader && gapPx > 10) {
        const inset = Math.min(3, gapPx * 0.15);
        span.style.width = `${Math.max(2, gapPx - inset * 2).toFixed(2)}px`;
        span.style.margin = `0 ${inset.toFixed(1)}px`;
        const borderStyle =
          leader === 'hyphen' ? 'dashed' : leader === 'underscore' || leader === 'heavy' ? 'solid' : 'dotted';
        span.style.borderBottom = `1.35px ${borderStyle} currentColor`;
      } else {
        span.style.width = `${gapPx.toFixed(2)}px`;
        span.style.margin = '0';
        span.style.borderBottom = 'none';
      }
    }
  }
}
