/**
 * Shared typography, pixel-exact baseline alignment, and character hit-testing
 * utilities for InlineTextEditor, AddTextBox, and PdfViewer.
 */

let sharedMeasureCanvas: HTMLCanvasElement | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!sharedMeasureCanvas) {
    sharedMeasureCanvas = document.createElement('canvas');
  }
  return sharedMeasureCanvas.getContext('2d');
}

/**
 * Strip CSS fallback chains/quotes into a canonical font family name
 * suitable for sending to the backend PDF engine.
 */
export function normalizeCanonicalFontFamily(fontName?: string): string {
  if (!fontName) return 'Helvetica';
  const primary = fontName.split(',')[0].replace(/['"]/g, '').trim();
  return primary || 'Helvetica';
}

/**
 * Resolve any PDF font name into standard web/system font families so bold (700),
 * italic, and normal (400) font weights render accurately in the browser.
 */
export function resolveCssFontFamily(fontName?: string): string {
  if (!fontName) return 'Helvetica, Arial, sans-serif';
  const clean = normalizeCanonicalFontFamily(fontName);
  const lower = clean.toLowerCase();

  if (lower.includes('times') || lower.includes('cmr') || lower.includes('cmbx') || lower.includes('nimbusrom')) {
    return `"${clean}", "Times New Roman", Times, Georgia, serif`;
  }
  if (lower.includes('courier') || lower.includes('consolas') || lower.includes('mono')) {
    return `"${clean}", "Courier New", Courier, monospace`;
  }
  if (lower.includes('calibri') || lower.includes('carlito')) {
    return `"${clean}", Calibri, Candara, Arial, sans-serif`;
  }
  if (lower.includes('segoe')) {
    return `"${clean}", "Segoe UI", Tahoma, Arial, sans-serif`;
  }
  if (lower.includes('georgia')) {
    return `"${clean}", Georgia, Cambria, serif`;
  }
  if (lower.includes('garamond')) {
    return `"${clean}", Garamond, "Times New Roman", serif`;
  }
  if (lower.includes('verdana')) {
    return `"${clean}", Verdana, Geneva, sans-serif`;
  }
  if (lower.includes('arial') || lower.includes('helvetica') || lower.includes('liberationsans')) {
    return `"${clean}", Arial, Helvetica, sans-serif`;
  }
  if (lower.includes('serif')) {
    return `"${clean}", "Times New Roman", Times, Georgia, serif`;
  }
  return `"${clean}", Helvetica, Arial, sans-serif`;
}

export interface BaselineMetrics {
  /** Exact vertical offset (px) to shift the text box top from bboxTop so the baseline matches PDF origin[1]. */
  deltaY: number;
  /** Non-negative top padding (px) when deltaY >= 0. */
  paddingTop: number;
  /** Top offset adjustment (px, <= 0) when deltaY < 0. */
  topOffset: number;
  /** Exact rendered text width (px) in the browser canvas. */
  textWidth: number;
}

/**
 * Measure exact CSS baseline position using Canvas 2D fontBoundingBoxAscent/Descent
 * so the editor and optimistic patch align with zero vertical jump against the PDF canvas.
 */
export function computeAlignedTextMetrics(params: {
  text: string;
  fontSizePx: number;
  fontFamily: string;
  isBold: boolean;
  isItalic?: boolean;
  baselineOffsetPx: number;
}): BaselineMetrics {
  const { text, fontSizePx, fontFamily, isBold, isItalic = false, baselineOffsetPx } = params;
  const resolved = resolveCssFontFamily(fontFamily);
  const ctx = getMeasureContext();

  let cssBaselineFromTop = fontSizePx * 0.82;
  let textWidth = text.length * fontSizePx * 0.56;

  if (ctx) {
    ctx.font = `${isItalic ? 'italic ' : ''}${isBold ? 'bold ' : 'normal '}${fontSizePx}px ${resolved}`;
    const sampleMetrics = ctx.measureText('Mg');
    if (
      typeof sampleMetrics.fontBoundingBoxAscent === 'number' &&
      typeof sampleMetrics.fontBoundingBoxDescent === 'number'
    ) {
      const boxHeight = sampleMetrics.fontBoundingBoxAscent + sampleMetrics.fontBoundingBoxDescent;
      const halfLeading = (fontSizePx - boxHeight) / 2;
      cssBaselineFromTop = halfLeading + sampleMetrics.fontBoundingBoxAscent;
    } else if (typeof sampleMetrics.actualBoundingBoxAscent === 'number') {
      cssBaselineFromTop = sampleMetrics.actualBoundingBoxAscent + fontSizePx * 0.06;
    }
    textWidth = ctx.measureText(text).width;
  }

  const deltaY = Math.round((baselineOffsetPx - cssBaselineFromTop) * 10) / 10;
  return {
    deltaY,
    paddingTop: deltaY > 0 ? deltaY : 0,
    topOffset: deltaY < 0 ? deltaY : 0,
    textWidth,
  };
}

/**
 * Measure exact character index at a horizontal click position (in px relative to bbox left)
 * using Canvas 2D proportional character widths instead of naive linear ratio.
 */
export function getCharIndexAtClickX(params: {
  text: string;
  clickX: number;
  bboxWidthPx: number;
  fontSizePx: number;
  fontFamily: string;
  isBold: boolean;
  isItalic?: boolean;
}): number {
  const { text, clickX, bboxWidthPx, fontSizePx, fontFamily, isBold, isItalic = false } = params;
  if (!text) return 0;
  if (clickX <= 0) return 0;

  const ctx = getMeasureContext();
  if (!ctx || bboxWidthPx <= 0) {
    const ratio = bboxWidthPx > 0 ? Math.max(0, Math.min(1, clickX / bboxWidthPx)) : 0;
    return Math.round(ratio * text.length);
  }

  const resolved = resolveCssFontFamily(fontFamily);
  ctx.font = `${isItalic ? 'italic ' : ''}${isBold ? 'bold ' : 'normal '}${fontSizePx}px ${resolved}`;
  const measuredTotal = ctx.measureText(text).width;
  const scaleRatio = measuredTotal > 0 ? bboxWidthPx / measuredTotal : 1;

  let prevX = 0;
  for (let i = 1; i <= text.length; i++) {
    const currX = ctx.measureText(text.slice(0, i)).width * scaleRatio;
    const midpoint = (prevX + currX) / 2;
    if (clickX <= midpoint) {
      return i - 1;
    }
    prevX = currX;
  }
  return text.length;
}

/**
 * Find word boundaries [start, end] around a character index.
 */
export function getWordRangeAtCharIndex(text: string, charIdx: number): [number, number] {
  if (!text || text.length === 0) return [0, 0];
  let idx = Math.max(0, Math.min(text.length - 1, charIdx));
  const isWordChar = (c: string) => /\S/.test(c);

  if (!isWordChar(text[idx])) {
    if (idx > 0 && isWordChar(text[idx - 1])) {
      idx = idx - 1;
    } else if (idx < text.length - 1 && isWordChar(text[idx + 1])) {
      idx = idx + 1;
    }
  }

  let start = idx;
  while (start > 0 && isWordChar(text[start - 1])) {
    start--;
  }

  let end = idx;
  while (end < text.length && isWordChar(text[end])) {
    end++;
  }

  if (end > start + 1 && /[.,;:!?)]$/.test(text.substring(start, end))) {
    end--;
  }

  return [start, end];
}

/**
 * Wrap text into visual lines matching CSS `white-space: pre-wrap; word-break: break-word`
 * at a given max width in px, so AddTextBox auto-expands vertically and commits
 * WYSIWYG line breaks to the PDF backend.
 */
export function wrapTextToWidth(params: {
  text: string;
  maxWidthPx: number;
  fontSizePx: number;
  fontFamily: string;
  isBold: boolean;
  isItalic?: boolean;
}): string[] {
  const { text, maxWidthPx, fontSizePx, fontFamily, isBold, isItalic = false } = params;
  if (!text) return [''];
  const ctx = getMeasureContext();
  if (!ctx || maxWidthPx <= 10) return text.split('\n');

  const resolved = resolveCssFontFamily(fontFamily);
  ctx.font = `${isItalic ? 'italic ' : ''}${isBold ? 'bold ' : 'normal '}${fontSizePx}px ${resolved}`;

  const result: string[] = [];
  for (const rawLine of text.split('\n')) {
    if (!rawLine) {
      result.push('');
      continue;
    }
    const tokens = rawLine.split(/( +)/);
    let current = '';
    for (const token of tokens) {
      const candidate = current + token;
      if (ctx.measureText(candidate).width <= maxWidthPx || !current) {
        if (ctx.measureText(candidate).width > maxWidthPx && !current) {
          // Break single overlong word
          let chunk = '';
          for (const ch of token) {
            if (ctx.measureText(chunk + ch).width > maxWidthPx && chunk) {
              result.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        } else {
          current = candidate;
        }
      } else {
        result.push(current.replace(/ +$/, ''));
        current = token.trimStart();
      }
    }
    result.push(current);
  }
  return result.length > 0 ? result : [''];
}

