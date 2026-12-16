import JSZip from 'jszip';

export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export interface DocxImportStats {
  paragraphs: number;
  headings: number;
  tables: number;
  formulas: number;
  listItems: number;
  pageBreaks: number;
}

export interface DocxImportResult {
  conspectText: string;
  stats: DocxImportStats;
  title?: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Lightweight pure-TypeScript XML parser (works identically in browser & Node.js unit tests).
 * Preserves namespace prefixes (w:p, w:tbl, m:oMath, etc.) and text nodes.
 */
export function parseXml(xml: string): XmlNode {
  const cleaned = xml
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root: XmlNode = { tag: '__root__', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];

  const tokenRe = /<(\/?)([^\s>/]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(cleaned)) !== null) {
    const [, closingSlash, tagName, attrStr, selfClosingSlash, textContent] = match;

    if (textContent !== undefined) {
      const parent = stack[stack.length - 1];
      if (parent && textContent.length > 0) {
        parent.text += decodeXmlEntities(textContent);
      }
      continue;
    }

    if (closingSlash === '/') {
      if (stack.length > 1) {
        // Pop until matching tag (guards against rare malformed tags)
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tag === tagName) {
            stack.length = i;
            break;
          }
        }
      }
      continue;
    }

    const attrs: Record<string, string> = {};
    if (attrStr) {
      const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrStr)) !== null) {
        attrs[am[1]] = decodeXmlEntities(am[2] ?? am[3] ?? '');
      }
    }

    const node: XmlNode = { tag: tagName, attrs, children: [], text: '' };
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    }
    if (selfClosingSlash !== '/') {
      stack.push(node);
    }
  }

  return root;
}

function findChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag);
}

function findChildren(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag);
}

function getAttr(node: XmlNode | undefined, key: string): string | undefined {
  if (!node) return undefined;
  return node.attrs[key];
}

function collectAllText(node: XmlNode): string {
  let out = node.text;
  for (const child of node.children) {
    out += collectAllText(child);
  }
  return out;
}

/** Parses Word styles.xml to map styleId -> heading level (1 | 2 | 3) */
function parseHeadingStyleMap(stylesXml: string | null): Map<string, 1 | 2 | 3> {
  const map = new Map<string, 1 | 2 | 3>();
  if (!stylesXml) return map;

  const doc = parseXml(stylesXml);
  const stylesRoot = findChild(doc, 'w:styles') ?? doc;
  for (const st of findChildren(stylesRoot, 'w:style')) {
    const id = getAttr(st, 'w:styleId') || '';
    const name = (getAttr(findChild(st, 'w:name'), 'w:val') || '').toLowerCase();
    const outlineLvl = getAttr(findChild(findChild(st, 'w:pPr') ?? { tag: '', attrs: {}, children: [], text: '' }, 'w:outlineLvl'), 'w:val');

    if (name === 'title' || name === 'heading 1' || name === 'заголовок 1' || outlineLvl === '0') {
      map.set(id, 1);
    } else if (
      name === 'heading 2' ||
      name === 'subtitle' ||
      name === 'заголовок 2' ||
      outlineLvl === '1'
    ) {
      map.set(id, 2);
    } else if (name === 'heading 3' || name === 'заголовок 3' || outlineLvl === '2') {
      map.set(id, 3);
    }
  }
  return map;
}

/** Parses Word numbering.xml to distinguish bullet lists vs numbered lists */
function parseNumberingFormats(numberingXml: string | null): Map<string, 'bullet' | 'numbered'> {
  const result = new Map<string, 'bullet' | 'numbered'>();
  if (!numberingXml) return result;

  const doc = parseXml(numberingXml);
  const root = findChild(doc, 'w:numbering') ?? doc;

  const abstractFmt = new Map<string, 'bullet' | 'numbered'>();
  for (const abs of findChildren(root, 'w:abstractNum')) {
    const absId = getAttr(abs, 'w:abstractNumId');
    if (!absId) continue;
    const lvls = findChildren(abs, 'w:lvl');
    for (const lvl of lvls) {
      const ilvl = getAttr(lvl, 'w:ilvl') ?? '0';
      const numFmt = (getAttr(findChild(lvl, 'w:numFmt'), 'w:val') || '').toLowerCase();
      const kind: 'bullet' | 'numbered' = numFmt === 'bullet' ? 'bullet' : 'numbered';
      abstractFmt.set(`${absId}:${ilvl}`, kind);
    }
  }

  for (const num of findChildren(root, 'w:num')) {
    const numId = getAttr(num, 'w:numId');
    const absId = getAttr(findChild(num, 'w:abstractNumId'), 'w:val');
    if (!numId || !absId) continue;
    for (let ilvl = 0; ilvl <= 4; ilvl++) {
      const fmt = abstractFmt.get(`${absId}:${ilvl}`);
      if (fmt) {
        result.set(`${numId}:${ilvl}`, fmt);
      }
    }
  }
  return result;
}

/** Converts a Word OMML math node (<m:oMath>) into clean conspectus math text with sup/sub/√/Greek */
function convertOmmlNode(node: XmlNode): string {
  switch (node.tag) {
    case 'm:t':
      return node.text;
    case 'm:f': {
      const num = convertOmmlChildren(findChild(node, 'm:num')).trim();
      const den = convertOmmlChildren(findChild(node, 'm:den')).trim();
      const simpleNum = /^[a-zA-Zа-яА-Я0-9Δα-ω]+$/.test(num);
      const simpleDen = /^[a-zA-Zа-яА-Я0-9Δα-ω]+$/.test(den);
      return `${simpleNum ? num : `(${num})`}/${simpleDen ? den : `(${den})`}`;
    }
    case 'm:sSup': {
      const base = convertOmmlChildren(findChild(node, 'm:e')).trim();
      const sup = convertOmmlChildren(findChild(node, 'm:sup')).trim();
      return sup ? `${base}^{${sup}}` : base;
    }
    case 'm:sSub': {
      const base = convertOmmlChildren(findChild(node, 'm:e')).trim();
      const sub = convertOmmlChildren(findChild(node, 'm:sub')).trim();
      return sub ? `${base}_{${sub}}` : base;
    }
    case 'm:sSubSup': {
      const base = convertOmmlChildren(findChild(node, 'm:e')).trim();
      const sub = convertOmmlChildren(findChild(node, 'm:sub')).trim();
      const sup = convertOmmlChildren(findChild(node, 'm:sup')).trim();
      return `${base}${sub ? `_{${sub}}` : ''}${sup ? `^{${sup}}` : ''}`;
    }
    case 'm:rad': {
      const deg = convertOmmlChildren(findChild(node, 'm:deg')).trim();
      const inner = convertOmmlChildren(findChild(node, 'm:e')).trim();
      const prefix = deg && deg !== '2' ? `^{${deg}}√` : '√';
      return /^[a-zA-Zа-яА-Я0-9]$/.test(inner) ? `${prefix}${inner}` : `${prefix}(${inner})`;
    }
    case 'm:nary': {
      const pr = findChild(node, 'm:naryPr');
      const chr = getAttr(findChild(pr ?? { tag: '', attrs: {}, children: [], text: '' }, 'm:chr'), 'm:val') || '∫';
      const sub = convertOmmlChildren(findChild(node, 'm:sub')).trim();
      const sup = convertOmmlChildren(findChild(node, 'm:sup')).trim();
      const body = convertOmmlChildren(findChild(node, 'm:e')).trim();
      return `${chr}${sub ? `_{${sub}}` : ''}${sup ? `^{${sup}}` : ''} ${body}`.trim();
    }
    case 'm:d': {
      const dPr = findChild(node, 'm:dPr');
      const beg = getAttr(findChild(dPr ?? { tag: '', attrs: {}, children: [], text: '' }, 'm:begChr'), 'm:val') ?? '(';
      const end = getAttr(findChild(dPr ?? { tag: '', attrs: {}, children: [], text: '' }, 'm:endChr'), 'm:val') ?? ')';
      const parts = findChildren(node, 'm:e').map((e) => convertOmmlChildren(e).trim());
      return `${beg}${parts.join(', ')}${end}`;
    }
    default:
      return convertOmmlChildren(node);
  }
}

function convertOmmlChildren(node: XmlNode | undefined): string {
  if (!node) return '';
  let out = node.tag === 'm:t' ? node.text : '';
  for (const child of node.children) {
    out += convertOmmlNode(child);
  }
  return out;
}

interface FormattedRunChunk {
  text: string;
  highlight: boolean;
  underline: boolean;
  strike: boolean;
  vertAlign: 'normal' | 'sup' | 'sub';
  bold: boolean;
  fontSizeHalfPt: number | null;
  hasExplicitPageBreak: boolean;
}

function extractParagraphRuns(pNode: XmlNode, stats: DocxImportStats): FormattedRunChunk[] {
  const chunks: FormattedRunChunk[] = [];

  const visit = (node: XmlNode) => {
    if (node.tag === 'm:oMath' || node.tag === 'm:oMathPara') {
      const formulaText = convertOmmlNode(node).replace(/\s+/g, ' ').trim();
      if (formulaText) {
        stats.formulas++;
        chunks.push({
          text: formulaText,
          highlight: false,
          underline: false,
          strike: false,
          vertAlign: 'normal',
          bold: false,
          fontSizeHalfPt: null,
          hasExplicitPageBreak: false,
        });
      }
      return;
    }

    if (node.tag === 'w:r') {
      const rPr = findChild(node, 'w:rPr');
      const highlightVal = getAttr(findChild(rPr ?? { tag: '', attrs: {}, children: [], text: '' }, 'w:highlight'), 'w:val');
      const shdFill = (getAttr(findChild(rPr ?? { tag: '', attrs: {}, children: [], text: '' }, 'w:shd'), 'w:fill') || '').toLowerCase();
      const highlight =
        (Boolean(highlightVal) && highlightVal !== 'none') ||
        shdFill === 'ffff00' ||
        shdFill === 'fef08a' ||
        shdFill === 'fff59d';

      const uNode = rPr ? findChild(rPr, 'w:u') : undefined;
      const uVal = getAttr(uNode, 'w:val');
      const underline = Boolean(uNode) && uVal !== 'none';

      const strikeNode = rPr ? findChild(rPr, 'w:strike') ?? findChild(rPr, 'w:dstrike') : undefined;
      const strike = Boolean(strikeNode) && getAttr(strikeNode, 'w:val') !== '0' && getAttr(strikeNode, 'w:val') !== 'false';

      const vertVal = getAttr(rPr ? findChild(rPr, 'w:vertAlign') : undefined, 'w:val');
      const vertAlign: 'normal' | 'sup' | 'sub' =
        vertVal === 'superscript' ? 'sup' : vertVal === 'subscript' ? 'sub' : 'normal';

      const bNode = rPr ? findChild(rPr, 'w:b') : undefined;
      const bold = Boolean(bNode) && getAttr(bNode, 'w:val') !== '0' && getAttr(bNode, 'w:val') !== 'false';

      const szStr = getAttr(rPr ? findChild(rPr, 'w:sz') : undefined, 'w:val');
      const fontSizeHalfPt = szStr && /^\d+$/.test(szStr) ? Number(szStr) : null;

      let text = '';
      let hasExplicitPageBreak = false;

      for (const child of node.children) {
        if (child.tag === 'w:t') {
          text += child.text;
        } else if (child.tag === 'w:tab') {
          text += ' ';
        } else if (child.tag === 'w:br') {
          if (getAttr(child, 'w:type') === 'page') {
            hasExplicitPageBreak = true;
          } else {
            text += ' ';
          }
        } else if (child.tag === 'w:sym') {
          const charHex = getAttr(child, 'w:char');
          if (charHex && /^[0-9a-fA-F]+$/.test(charHex)) {
            text += String.fromCodePoint(parseInt(charHex, 16));
          }
        }
      }

      if (text.length > 0 || hasExplicitPageBreak) {
        chunks.push({
          text,
          highlight,
          underline,
          strike,
          vertAlign,
          bold,
          fontSizeHalfPt,
          hasExplicitPageBreak,
        });
      }
      return;
    }

    // Recurse into hyperlinks, smartTags, ins (track changes insertions), etc. (skip w:del deletions!)
    if (node.tag === 'w:del' || node.tag === 'w:pPr' || node.tag === 'w:rPr') {
      return;
    }
    for (const child of node.children) {
      visit(child);
    }
  };

  for (const child of pNode.children) {
    visit(child);
  }

  return chunks;
}

/** Merges consecutive runs with identical inline styling and serializes into our conspectus markup */
function serializeRunsToInlineMarkup(chunks: FormattedRunChunk[]): string {
  type MergedRun = {
    text: string;
    highlight: boolean;
    underline: boolean;
    strike: boolean;
    vertAlign: 'normal' | 'sup' | 'sub';
  };
  const merged: MergedRun[] = [];

  for (const ch of chunks) {
    if (!ch.text) continue;
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.highlight === ch.highlight &&
      prev.underline === ch.underline &&
      prev.strike === ch.strike &&
      prev.vertAlign === ch.vertAlign
    ) {
      prev.text += ch.text;
    } else {
      merged.push({
        text: ch.text,
        highlight: ch.highlight,
        underline: ch.underline,
        strike: ch.strike,
        vertAlign: ch.vertAlign,
      });
    }
  }

  return merged
    .map((run) => {
      const raw = run.text;
      if (!raw.trim()) return raw;
      const lead = raw.match(/^\s*/)?.[0] ?? '';
      const trail = raw.match(/\s*$/)?.[0] ?? '';
      let core = raw.trim();

      if (run.vertAlign === 'sup') {
        core = core.length === 1 && /^[0-9a-zA-Zа-яА-Я]$/.test(core) ? `^${core}` : `^{${core}}`;
      } else if (run.vertAlign === 'sub') {
        core = core.length === 1 && /^[0-9a-zA-Zа-яА-Я]$/.test(core) ? `_${core}` : `_{${core}}`;
      } else if (run.strike) {
        core = `~~${core}~~`;
      } else if (run.highlight) {
        core = `==${core}==`;
      } else if (run.underline) {
        core = `__${core}__`;
      }

      return `${lead}${core}${trail}`;
    })
    .join('')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function detectParagraphHeadingLevel(
  pNode: XmlNode,
  chunks: FormattedRunChunk[],
  plainText: string,
  headingStyleMap: Map<string, 1 | 2 | 3>
): 1 | 2 | 3 | 0 {
  const pPr = findChild(pNode, 'w:pPr');
  const styleId = getAttr(pPr ? findChild(pPr, 'w:pStyle') : undefined, 'w:val') || '';

  if (headingStyleMap.has(styleId)) {
    return headingStyleMap.get(styleId)!;
  }
  const lowerId = styleId.toLowerCase();
  if (/^(heading1|title|1|заголовок1)$/.test(lowerId)) return 1;
  if (/^(heading2|subtitle|2|заголовок2)$/.test(lowerId)) return 2;
  if (/^(heading3|3|заголовок3)$/.test(lowerId)) return 3;

  // Heuristic for Word documents where author manually formatted bold large titles instead of using Heading styles
  if (plainText.length >= 3 && plainText.length <= 95 && chunks.length > 0) {
    const nonEmpty = chunks.filter((c) => c.text.trim().length > 0);
    const allBold = nonEmpty.length > 0 && nonEmpty.every((c) => c.bold);
    const maxSz = Math.max(...nonEmpty.map((c) => c.fontSizeHalfPt ?? 0));
    if (maxSz >= 30) return 1; // >= 15pt
    if (allBold && maxSz >= 26) return 2; // >= 13pt bold
  }
  return 0;
}

function convertWordTable(tblNode: XmlNode, stats: DocxImportStats): string[] {
  const trNodes = findChildren(tblNode, 'w:tr');
  if (trNodes.length === 0) return [];

  const gridRows: string[][] = [];
  let hasExplicitHeader = false;

  for (let rIdx = 0; rIdx < trNodes.length; rIdx++) {
    const tr = trNodes[rIdx];
    const trPr = findChild(tr, 'w:trPr');
    if (rIdx === 0 && trPr && findChild(trPr, 'w:tblHeader')) {
      hasExplicitHeader = true;
    }

    const rowCells: string[] = [];
    for (const tc of findChildren(tr, 'w:tc')) {
      const tcPr = findChild(tc, 'w:tcPr');
      const gridSpanRaw = getAttr(tcPr ? findChild(tcPr, 'w:gridSpan') : undefined, 'w:val');
      const gridSpan = gridSpanRaw && /^\d+$/.test(gridSpanRaw) ? Math.max(1, Number(gridSpanRaw)) : 1;

      const cellParas: string[] = [];
      for (const child of tc.children) {
        if (child.tag === 'w:p') {
          const runs = extractParagraphRuns(child, stats);
          const text = serializeRunsToInlineMarkup(runs);
          if (text) cellParas.push(text);
        }
      }
      const cellText = cellParas
        .join('; ')
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, ' ')
        .trim();

      rowCells.push(cellText);
      // Fill horizontally merged cells cleanly so column alignment stays intact
      for (let s = 1; s < gridSpan; s++) {
        rowCells.push('');
      }
    }

    if (rowCells.some((c) => c.length > 0)) {
      gridRows.push(rowCells);
    }
  }

  if (gridRows.length === 0) return [];
  stats.tables++;

  const colCount = Math.max(1, ...gridRows.map((r) => r.length));
  const normalizedRows = gridRows.map((row) =>
    Array.from({ length: colCount }, (_, c) => row[c] ?? '')
  );

  const out: string[] = [];
  out.push(`| ${normalizedRows[0].join(' | ')} |`);
  if (hasExplicitHeader || normalizedRows.length > 1) {
    out.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
  }
  for (let r = 1; r < normalizedRows.length; r++) {
    out.push(`| ${normalizedRows[r].join(' | ')} |`);
  }
  return out;
}

/**
 * Pure TypeScript OOXML Word (.docx) → Handwritten Conspectus converter.
 * Extracts headings, lists, highlights, underlines, strikethroughs, sup/sub,
 * OMML math equations, explicit page breaks, and full multi-column tables.
 */
export async function convertDocxToConspect(
  input: ArrayBuffer | Uint8Array
): Promise<DocxImportResult> {
  const zip = await JSZip.loadAsync(input);
  const documentXmlFile = zip.file('word/document.xml');
  if (!documentXmlFile) {
    throw new Error('Файл не содержит word/document.xml (некорректный .docx).');
  }

  const [documentXml, stylesXml, numberingXml] = await Promise.all([
    documentXmlFile.async('string'),
    zip.file('word/styles.xml')?.async('string') ?? Promise.resolve(null),
    zip.file('word/numbering.xml')?.async('string') ?? Promise.resolve(null),
  ]);

  const headingStyleMap = parseHeadingStyleMap(stylesXml);
  const numberingFormats = parseNumberingFormats(numberingXml);

  const docRoot = parseXml(documentXml);
  const wDoc = findChild(docRoot, 'w:document') ?? docRoot;
  const body = findChild(wDoc, 'w:body');
  if (!body) {
    throw new Error('Не найден раздел w:body в документе Word.');
  }

  const stats: DocxImportStats = {
    paragraphs: 0,
    headings: 0,
    tables: 0,
    formulas: 0,
    listItems: 0,
    pageBreaks: 0,
  };

  const outputLines: string[] = [];
  const numberedCounters = new Map<string, number>();
  let detectedTitle: string | undefined;

  for (const node of body.children) {
    if (node.tag === 'w:tbl') {
      const tableLines = convertWordTable(node, stats);
      if (tableLines.length > 0) {
        if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '') {
          outputLines.push('');
        }
        outputLines.push(...tableLines, '');
      }
      continue;
    }

    if (node.tag !== 'w:p') continue;

    const pPr = findChild(node, 'w:pPr');
    const hasPageBreakBefore = Boolean(pPr && findChild(pPr, 'w:pageBreakBefore'));
    const runs = extractParagraphRuns(node, stats);
    const hasRunPageBreak = runs.some((r) => r.hasExplicitPageBreak);

    if (hasPageBreakBefore && outputLines.length > 0) {
      outputLines.push('', '---page---', '');
      stats.pageBreaks++;
    }

    const inlineText = serializeRunsToInlineMarkup(runs);
    const plainText = collectAllText(node).trim();

    if (!inlineText) {
      if (hasRunPageBreak && outputLines.length > 0) {
        outputLines.push('', '---page---', '');
        stats.pageBreaks++;
      } else if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '') {
        outputLines.push('');
      }
      continue;
    }

    // Check list numbering
    const numPr = pPr ? findChild(pPr, 'w:numPr') : undefined;
    if (numPr) {
      const numId = getAttr(findChild(numPr, 'w:numId'), 'w:val') ?? '0';
      const ilvl = getAttr(findChild(numPr, 'w:ilvl'), 'w:val') ?? '0';
      const listKind = numberingFormats.get(`${numId}:${ilvl}`) ?? 'bullet';
      stats.listItems++;

      if (listKind === 'numbered') {
        const key = `${numId}:${ilvl}`;
        const nextNum = (numberedCounters.get(key) ?? 0) + 1;
        numberedCounters.set(key, nextNum);
        outputLines.push(`${nextNum}) ${inlineText}`);
      } else {
        outputLines.push(`- ${inlineText}`);
      }
      if (hasRunPageBreak) {
        outputLines.push('', '---page---', '');
        stats.pageBreaks++;
      }
      continue;
    }

    const headingLevel = detectParagraphHeadingLevel(node, runs, plainText, headingStyleMap);
    if (headingLevel > 0) {
      stats.headings++;
      if (!detectedTitle) detectedTitle = plainText;
      if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '') {
        outputLines.push('');
      }
      outputLines.push(`${headingLevel === 1 ? '# ' : '## '}${inlineText}`);
    } else {
      stats.paragraphs++;
      outputLines.push(inlineText);
    }

    if (hasRunPageBreak) {
      outputLines.push('', '---page---', '');
      stats.pageBreaks++;
    }
  }

  // Collapse excessive blank lines
  const compact = outputLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    conspectText: compact,
    stats,
    title: detectedTitle,
  };
}

/**
 * Creates a real valid Word (.docx) binary in-memory containing headings, highlighted text,
 * an OMML equation, lists, and a multi-column Word table — great for instant 1-click testing & unit tests.
 */
export async function buildSampleConspectDocxBytes(): Promise<Uint8Array> {
  const zip = new JSZip();

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>`
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );

  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`
  );

  zip.file(
    'word/numbering.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>`
  );

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Лекция №5. Электростатика и закон Кулона</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>Электрический заряд</w:t></w:r>
      <w:r><w:t> — физическая величина, определяющая интенсивность электромагнитного взаимодействия (q = n·e, где e ≈ 1.6·10</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>-19</w:t></w:r>
      <w:r><w:t> Кл).</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. Основные формулы поля</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Сила взаимодействия двух точечных зарядов: </w:t></w:r>
      <m:oMath>
        <m:r><m:t>F = k · </m:t></m:r>
        <m:f>
          <m:num><m:r><m:t>|q₁·q₂|</m:t></m:r></m:num>
          <m:den><m:sSup><m:e><m:r><m:t>r</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:den>
        </m:f>
      </m:oMath>
      <w:r><w:t>, где k = 9·10</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>9</w:t></w:r>
      <w:r><w:t> Н·м</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2</w:t></w:r>
      <w:r><w:t>/Кл</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2</w:t></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:p><w:r><w:t>Величина</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Обозначение</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Формула и единица</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Напряжённость</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>E</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>E = F / q (Н/Кл)</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Потенциал</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>φ</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>φ = W / q (В)</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Диэлектрическая проницаемость</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>ε</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>ε = E</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>0</w:t></w:r><w:r><w:t> / E ≥ 1</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Одноимённые заряды отталкиваются, разноимённые </w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>притягиваются</w:t></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Принцип суперпозиции: E = ∑E</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>i</w:t></w:r>
      <w:r><w:t> ⇒ поля складываются векторно.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  );

  return zip.generateAsync({ type: 'uint8array' });
}
