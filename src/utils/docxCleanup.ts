export interface MinimalElementLike {
  tagName: string;
  textContent: string | null;
  querySelectorAll?: (selector: string) => ArrayLike<MinimalElementLike>;
  children?: ArrayLike<MinimalElementLike>;
}

const VISUAL_MEDIA_SELECTOR = 'img, svg, canvas, video, object, embed, hr, table';
const VISUAL_TAGS = new Set([
  'IMG',
  'SVG',
  'CANVAS',
  'VIDEO',
  'OBJECT',
  'EMBED',
  'HR',
  'TABLE',
]);

/**
 * Returns true if text contains at least one visible character
 * after stripping standard whitespace, non-breaking spaces, and zero-width characters.
 */
export function hasMeaningfulText(text: string | null | undefined): boolean {
  if (!text) return false;
  const cleaned = text.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF\r\n\t]+/g, '');
  return cleaned.length > 0;
}

/**
 * Returns true if a DOM element (e.g. paragraph, div, article) contains no visible text
 * and no visual media/table elements.
 */
export function isDomNodeEmpty(el: MinimalElementLike | null | undefined): boolean {
  if (!el) return true;
  const tag = (el.tagName || '').toUpperCase();
  if (VISUAL_TAGS.has(tag)) {
    return false;
  }

  if (hasMeaningfulText(el.textContent)) {
    return false;
  }

  if (typeof el.querySelectorAll === 'function') {
    const media = el.querySelectorAll(VISUAL_MEDIA_SELECTOR);
    if (media.length > 0) return false;
  } else if (el.children) {
    for (let i = 0; i < el.children.length; i++) {
      if (!isDomNodeEmpty(el.children[i])) return false;
    }
  }

  return true;
}

/**
 * Checks whether a rendered <section class="docx"> represents an empty phantom page
 * (e.g. created by trailing Word section breaks or empty paragraphs after a page break).
 */
export function isDocxSectionEmpty(section: MinimalElementLike): boolean {
  const articles =
    typeof section.querySelectorAll === 'function'
      ? Array.from(section.querySelectorAll('article'))
      : [];

  if (articles.length > 0) {
    return articles.every((article) => isDomNodeEmpty(article));
  }

  // Fallback if <article> wrapper is absent: inspect direct children excluding header/footer
  const children = section.children ? Array.from(section.children) : [];
  if (children.length === 0) {
    return isDomNodeEmpty(section);
  }

  const bodyNodes = children.filter((child) => {
    const tag = (child.tagName || '').toUpperCase();
    return tag !== 'HEADER' && tag !== 'FOOTER';
  });

  if (bodyNodes.length === 0) return true;
  return bodyNodes.every((node) => isDomNodeEmpty(node));
}
