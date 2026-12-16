export type InlineSpanStyle = 'normal' | 'highlight' | 'underline' | 'strike' | 'sup' | 'sub';

export interface TextSpan {
  text: string;
  style: InlineSpanStyle;
}

export interface TableRowData {
  cells: TextSpan[][];
  isHeader: boolean;
}

export type BlockKind =
  | 'heading1'
  | 'heading2'
  | 'paragraph'
  | 'bullet'
  | 'numbered'
  | 'table'
  | 'pagebreak'
  | 'blank';

export interface ParsedBlock {
  kind: BlockKind;
  marker?: string;
  marginNote?: string;
  spans: TextSpan[];
  tableRows?: TableRowData[];
}

const UNICODE_SUP_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
};

const UNICODE_SUB_MAP: Record<string, string> = {
  '₀': '0',
  '₁': '1',
  '₂': '2',
  '₃': '3',
  '₄': '4',
  '₅': '5',
  '₆': '6',
  '₇': '7',
  '₈': '8',
  '₉': '9',
  '₊': '+',
  '₋': '-',
};

function normalizeUnicodeSupSub(input: string): string {
  return input
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+/g, (seq) => {
      const mapped = Array.from(seq)
        .map((c) => UNICODE_SUP_MAP[c] ?? c)
        .join('');
      return `^{${mapped}}`;
    })
    .replace(/[₀₁₂₃₄₅₆₇₈₉₊₋]+/g, (seq) => {
      const mapped = Array.from(seq)
        .map((c) => UNICODE_SUB_MAP[c] ?? c)
        .join('');
      return `_{${mapped}}`;
    });
}

const INLINE_TOKEN_RE =
  /(==.+?==|__.+?__|~~.+?~~|\^\{[^}]+\}|\^(?:[0-9+\-]+|[a-zA-Zа-яА-Я])|_\{[^}]+\}|_(?:[0-9]+|[a-zA-Zа-яА-Я]))/g;

export function parseInlineSpans(rawLine: string): TextSpan[] {
  const line = normalizeUnicodeSupSub(rawLine);
  const spans: TextSpan[] = [];
  let lastIdx = 0;

  for (const match of line.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      spans.push({ text: line.slice(lastIdx, idx), style: 'normal' });
    }
    const token = match[0];
    if (token.startsWith('==') && token.endsWith('==')) {
      spans.push({ text: token.slice(2, -2), style: 'highlight' });
    } else if (token.startsWith('__') && token.endsWith('__')) {
      spans.push({ text: token.slice(2, -2), style: 'underline' });
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      spans.push({ text: token.slice(2, -2), style: 'strike' });
    } else if (token.startsWith('^{') && token.endsWith('}')) {
      spans.push({ text: token.slice(2, -1), style: 'sup' });
    } else if (token.startsWith('^')) {
      spans.push({ text: token.slice(1), style: 'sup' });
    } else if (token.startsWith('_{') && token.endsWith('}')) {
      spans.push({ text: token.slice(2, -1), style: 'sub' });
    } else if (token.startsWith('_')) {
      spans.push({ text: token.slice(1), style: 'sub' });
    }
    lastIdx = idx + token.length;
  }

  if (lastIdx < line.length) {
    spans.push({ text: line.slice(lastIdx), style: 'normal' });
  }

  return spans.filter((s) => s.text.length > 0);
}

function isTableLine(trimmed: string): boolean {
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length >= 3;
}

function splitTableRowCells(trimmed: string): string[] {
  const inner = trimmed.slice(1, -1);
  // Support escaped \| inside cell text
  const rawCells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (inner[i] === '|') {
      rawCells.push(cur.trim());
      cur = '';
    } else {
      cur += inner[i];
    }
  }
  rawCells.push(cur.trim());
  return rawCells;
}

function isTableSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

/**
 * Parses Russian conspectus text supporting:
 * - # Heading 1 / ## Heading 2
 * - @16.12 Margin date/note prefix on any line (e.g. "@16.12 # Тема 4")
 * - - / * / → Bullet items
 * - 1) / 1. Numbered lists
 * - Markdown / Word tables: | Col 1 | Col 2 | (optional | --- | --- | header divider)
 * - Explicit page break: ---page--- or ===page===
 * - Inline: ==highlighted==, __underlined__, ~~crossed out~~, x^2, H_2O, Greek & math symbols
 */
export function parseConspectText(rawText: string): ParsedBlock[] {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: ParsedBlock[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trimEnd();
    if (!line.trim()) {
      blocks.push({ kind: 'blank', spans: [] });
      continue;
    }

    const trimmedRaw = line.trim();
    if (/^(---page---|===page===|\\pagebreak)$/i.test(trimmedRaw)) {
      blocks.push({ kind: 'pagebreak', spans: [] });
      continue;
    }

    // Group consecutive Markdown / DOCX table lines into a single structured table block
    if (isTableLine(trimmedRaw)) {
      const rawTableLines: string[][] = [];
      while (i < lines.length && isTableLine(lines[i].trim())) {
        rawTableLines.push(splitTableRowCells(lines[i].trim()));
        i++;
      }
      i--; // outer for-loop will increment

      const hasExplicitHeaderSep =
        rawTableLines.length >= 2 && isTableSeparatorRow(rawTableLines[1]);

      const filteredRows = rawTableLines.filter((cells, idx) => {
        if (idx === 1 && hasExplicitHeaderSep) return false;
        return !isTableSeparatorRow(cells);
      });

      const colCount = Math.max(
        1,
        ...filteredRows.map((r) => r.length)
      );

      if (filteredRows.length > 0) {
        const tableRows: TableRowData[] = filteredRows.map((cells, rIdx) => {
          const padded = Array.from({ length: colCount }, (_, cIdx) => cells[cIdx] ?? '');
          return {
            isHeader: hasExplicitHeaderSep ? rIdx === 0 : rIdx === 0 && filteredRows.length > 1,
            cells: padded.map((cellText) => parseInlineSpans(cellText)),
          };
        });
        blocks.push({
          kind: 'table',
          spans: [],
          tableRows,
        });
      }
      continue;
    }

    let marginNote: string | undefined;
    const marginMatch = line.match(/^@([^\s]+)\s+(.*)$/);
    if (marginMatch) {
      marginNote = marginMatch[1];
      line = marginMatch[2];
    }

    const trimmed = line.trimStart();

    if (trimmed.startsWith('### ')) {
      blocks.push({
        kind: 'heading2',
        marginNote,
        spans: parseInlineSpans(trimmed.slice(4).trim()),
      });
      continue;
    }

    if (trimmed.startsWith('## ')) {
      blocks.push({
        kind: 'heading2',
        marginNote,
        spans: parseInlineSpans(trimmed.slice(3).trim()),
      });
      continue;
    }

    if (trimmed.startsWith('# ')) {
      blocks.push({
        kind: 'heading1',
        marginNote,
        spans: parseInlineSpans(trimmed.slice(2).trim()),
      });
      continue;
    }

    const bulletMatch = trimmed.match(/^([-*•→☐☑])\s+(.*)$/);
    if (bulletMatch) {
      blocks.push({
        kind: 'bullet',
        marker: bulletMatch[1] === '*' || bulletMatch[1] === '-' ? '—' : bulletMatch[1],
        marginNote,
        spans: parseInlineSpans(bulletMatch[2]),
      });
      continue;
    }

    const numMatch = trimmed.match(/^(\d+[.)])\s+(.*)$/);
    if (numMatch) {
      blocks.push({
        kind: 'numbered',
        marker: numMatch[1],
        marginNote,
        spans: parseInlineSpans(numMatch[2]),
      });
      continue;
    }

    blocks.push({
      kind: 'paragraph',
      marginNote,
      spans: parseInlineSpans(trimmed),
    });
  }

  return blocks;
}

export const SAMPLE_CONSPECT_TEXT = `@16.12 # Лекция 4. Термодинамика и закон сохранения энергии

==Внутренняя энергия системы== — это сумма кинетической энергии теплового движения всех молекул и потенциальной энергии их взаимодействия.

## 1. Первое начало термодинамики
Количество теплоты Q, переданное системе, идёт на изменение её внутренней энергии и совершение работы против внешних сил:
Q = ΔU + A, где A = p · ΔV ⇒ dQ = dU + p · dV.

| Процесс | Условие | Формула |
| --- | --- | --- |
| Изотермический | T = const | ΔU = 0, Q = A |
| Изохорный | V = const | A = 0, Q = ΔU |
| Изобарный | p = const | Q = ΔU + p·ΔV |
| Адиабатный | Q = 0 | A = -ΔU |

## 2. Теплоёмкость и формулы
Для идеального одноатомного газа C_V = 3/2 · R, а при нагревании H_2O энергия тратится на разрыв ~~слабых~~ водородных связей.
1) КПД цикла Карно: η = (T_1 − T_2) / T_1 ≤ 1, где α ≈ 0.00366 °C^{-1}.
2) Среднеквадратичная скорость: v = √(3·R·T / μ), ∑E_i = const.

→ Вывод: вечный двигатель №1 невозможен (η ≠ 100%, ΔE = 0).`;
