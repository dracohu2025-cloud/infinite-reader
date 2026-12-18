import type {
  CanonicalBlock,
  CanonicalChapter,
  CanonicalDocV1,
  CanonicalRun,
  CanonicalTocItem,
} from '../../../shared/canonicalDoc';
import { isChapterBoundary, isNumberedChapter } from '../../../shared/chapters';
import { encodePdfCropAssetId, mapSubCropBbox } from '../../../shared/pdfCrop';
import type { ReadingDirection, WritingMode } from '../../../shared/pdfProfile';
import { inferFlatTocLevels } from '../../../shared/tocHierarchy';
import type { OcrStoredPageResult } from './provider';

export interface AssembleOcrInput {
  pages: readonly OcrStoredPageResult[];
  existingTextDoc?: CanonicalDocV1 | null;
  /** Physical pages covered by OCR (used for hybrid merging with `existingTextDoc`). */
  ocrPages?: readonly number[];
  meta: {
    title: string | null;
    author: string | null;
    language: string | null;
    pageCount: number;
    writingMode?: WritingMode;
    readingDirection?: ReadingDirection;
  };
  outline?: readonly { title: string; pageNumber: number; level: number }[];
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const TERMINAL_PUNCT_RE = /[.!?。！？…」』”"：:；;）)\]]$/;
const STANDALONE_PAGE_NUM_RE = /^(?:[-—–·•\s]*\d{1,5}[-—–·•\s]*|第\s*\d{1,5}\s*页|[ivxlcdm]{1,8}|page\s+\d{1,5})$/i;
const WATERMARK_HINT_RE = /(?:超星|读秀|仅供试读|试读样章|图书馆藏|电子书馆|all\s+rights\s+reserved|downloaded\s+from|https?:\/\/[^\s]{4,}|www\.[^\s]{4,})/i;

function normalizeMarginKey(line: string): string {
  return line
    .trim()
    .replace(/^[#*>\-\s]+/, '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Strip repeating running headers, running footers, standalone page numbers, and repeating scan watermarks
 * across OCR pages without ever altering script (Traditional/Simplified Chinese preserved verbatim).
 */
function stripRunningMarginsAndWatermarks(pages: readonly OcrStoredPageResult[]): Map<number, string[]> {
  const splitPages = pages.map((p) =>
    p.markdown
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd()),
  );

  const topCounts = new Map<string, number>();
  const botCounts = new Map<string, number>();
  const anyCounts = new Map<string, number>();

  for (const lines of splitPages) {
    const nonEmpty = lines.map((l, idx) => ({ l: l.trim(), idx })).filter((x) => x.l.length > 0);
    if (nonEmpty.length === 0) continue;

    const topKeys = new Set<string>();
    for (const item of nonEmpty.slice(0, 2)) {
      if (item.l.length <= 90 && !item.l.startsWith('![')) {
        const k = normalizeMarginKey(item.l);
        if (k) topKeys.add(k);
      }
    }
    for (const k of topKeys) topCounts.set(k, (topCounts.get(k) ?? 0) + 1);

    const botKeys = new Set<string>();
    for (const item of nonEmpty.slice(-2)) {
      if (item.l.length <= 90 && !item.l.startsWith('![')) {
        const k = normalizeMarginKey(item.l);
        if (k) botKeys.add(k);
      }
    }
    for (const k of botKeys) botCounts.set(k, (botCounts.get(k) ?? 0) + 1);

    const seenInPage = new Set<string>();
    for (const item of nonEmpty) {
      if (item.l.length <= 100 && WATERMARK_HINT_RE.test(item.l)) {
        const k = normalizeMarginKey(item.l);
        if (k) seenInPage.add(k);
      }
    }
    for (const k of seenInPage) anyCounts.set(k, (anyCounts.get(k) ?? 0) + 1);
  }

  const repeatThreshold = Math.max(3, Math.ceil(splitPages.length * 0.3));
  const watermarkThreshold = Math.max(2, Math.ceil(splitPages.length * 0.25));

  const cleaned = new Map<number, string[]>();
  for (let i = 0; i < splitPages.length; i++) {
    const lines = splitPages[i]!;
    const nonEmptyIdx = lines
      .map((l, idx) => ({ l: l.trim(), idx }))
      .filter((x) => x.l.length > 0);

    const dropIdx = new Set<number>();
    for (const item of nonEmptyIdx.slice(0, 2)) {
      const k = normalizeMarginKey(item.l);
      if (
        STANDALONE_PAGE_NUM_RE.test(item.l) ||
        (splitPages.length >= 4 && (topCounts.get(k) ?? 0) >= repeatThreshold && item.l.length <= 80 && !/^#{1,2}\s/.test(item.l))
      ) {
        dropIdx.add(item.idx);
      }
    }
    for (const item of nonEmptyIdx.slice(-2)) {
      const k = normalizeMarginKey(item.l);
      if (
        STANDALONE_PAGE_NUM_RE.test(item.l) ||
        (splitPages.length >= 4 && (botCounts.get(k) ?? 0) >= repeatThreshold && item.l.length <= 80)
      ) {
        dropIdx.add(item.idx);
      }
    }
    for (const item of nonEmptyIdx) {
      const k = normalizeMarginKey(item.l);
      if (WATERMARK_HINT_RE.test(item.l) && (anyCounts.get(k) ?? 0) >= watermarkThreshold) {
        dropIdx.add(item.idx);
      }
    }

    cleaned.set(
      i,
      lines.filter((_, idx) => !dropIdx.has(idx)),
    );
  }
  return cleaned;
}

/** Parse inline Markdown (`**bold**`, `*italic*`, `` `mono` ``, `[^fn]`, `$math$`) into CanonicalRuns. */
function parseInlineRuns(text: string, footnotes: Map<string, string>): { plain: string; runs: CanonicalRun[] } {
  const runs: CanonicalRun[] = [];
  // Match tokens in priority order without catastrophic backtracking.
  const tokenRe = /(\*\*[^*\n]+?\*\*|__[^_\n]+?__|`[^`\n]+?`|\[\^([^\]]+?)\]|\$[^$\n]+?\$|\*[^*\n]+?\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;

  const pushRun = (r: CanonicalRun) => {
    if (!r.text) return;
    runs.push(r);
  };

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      pushRun({ text: text.slice(last, match.index) });
    }
    const raw = match[1]!;
    if ((raw.startsWith('**') && raw.endsWith('**')) || (raw.startsWith('__') && raw.endsWith('__'))) {
      pushRun({ text: raw.slice(2, -2), bold: true });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      pushRun({ text: raw.slice(1, -1), mono: true });
    } else if (raw.startsWith('[^') && raw.endsWith(']')) {
      const fnId = match[2]!.trim();
      const fnText = footnotes.get(fnId);
      if (fnText) {
        pushRun({ text: `[${fnId}]`, sup: true, footnoteId: fnId, footnoteText: fnText });
      } else {
        pushRun({ text: `[${fnId}]`, sup: true });
      }
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      pushRun({ text: raw.slice(1, -1).trim(), italic: true });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      pushRun({ text: raw.slice(1, -1), italic: true });
    }
    last = match.index + raw.length;
  }

  if (last < text.length) {
    pushRun({ text: text.slice(last) });
  }

  if (runs.length === 0) {
    return { plain: text, runs: [{ text }] };
  }
  const plain = runs.map((r) => r.text).join('');
  return { plain, runs };
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = stripped.split('|').map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

/**
 * Pure-TS HTML `<table>` parser (zero `innerHTML`) for DeepSeek OCR complex table outputs.
 */
export function parseSimpleHtmlTable(html: string): { headers: string[]; rows: string[][] } | null {
  if (!/<table\b/i.test(html)) return null;
  const rowMatches = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (rowMatches.length === 0) return null;

  const parsedRows: { isHeader: boolean; cells: string[] }[] = [];
  for (const rm of rowMatches) {
    const inner = rm[1] ?? '';
    const cellMatches = [...inner.matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
    if (cellMatches.length === 0) continue;
    let thCount = 0;
    const cells: string[] = [];
    for (const cm of cellMatches) {
      if (cm[1]!.toLowerCase() === 'th') thCount++;
      const attrs = cm[2] ?? '';
      const text = stripHtmlTags(cm[3] ?? '');
      const spanMatch = /colspan\s*=\s*["']?(\d+)/i.exec(attrs);
      const colspan = spanMatch ? Math.min(8, Math.max(1, Number(spanMatch[1]))) : 1;
      cells.push(text);
      for (let extra = 1; extra < colspan; extra++) cells.push('');
    }
    parsedRows.push({ isHeader: thCount === cellMatches.length, cells });
  }

  if (parsedRows.length === 0) return null;
  const maxCols = Math.max(...parsedRows.map((r) => r.cells.length));
  if (maxCols === 0) return null;

  const pad = (cells: string[]) => {
    const out = cells.slice(0, maxCols);
    while (out.length < maxCols) out.push('');
    return out;
  };

  const firstIsHeader = parsedRows[0]!.isHeader || parsedRows.length >= 2;
  const headers = firstIsHeader ? pad(parsedRows[0]!.cells) : [];
  const rows = (firstIsHeader ? parsedRows.slice(1) : parsedRows).map((r) => pad(r.cells));
  return { headers, rows };
}

const DEEPSEEK_TAG_RE = /<[｜|]ref[｜|]>([^<]+?)<[｜|]\/ref[｜|]>\s*<[｜|](?:box|det)[｜|]>(\[[\s\S]*?\])<[｜|]\/(?:box|det)[｜|]>/g;
const RESIDUAL_TAG_RE = /<[｜|]\/?(?:ref|box|det|grounding)[｜|]>/g;

const SKIP_LABELS = new Set([
  'header',
  'page_header',
  'running_header',
  'footer',
  'page_footer',
  'running_footer',
  'page_number',
  'page_num',
  'pagenumber',
  'page_margin',
  'watermark',
  'header_image',
  'footer_image',
  'abandon',
]);

const IMAGE_LABELS = new Set([
  'image',
  'figure',
  'fig',
  'picture',
  'photo',
  'chart',
  'diagram',
  'graphic',
  'illustration',
  'map',
  'plot',
  'drawing',
]);

const CAPTION_LABELS = new Set(['image_caption', 'figure_caption', 'table_caption', 'caption']);
const H1_LABELS = new Set(['title', 'doc_title', 'document_title', 'chapter_title', 'h1']);
const H2_LABELS = new Set(['sub_title', 'subtitle', 'section_title', 'heading', 'h2']);
const H3_LABELS = new Set(['sub_sub_title', 'subsection_title', 'h3']);
const EQUATION_LABELS = new Set(['equation', 'formula', 'display_equation', 'interline_equation', 'math']);
const QUOTE_LABELS = new Set(['quote', 'blockquote', 'epigraph']);
const CODE_LABELS = new Set(['code', 'code_block']);
const FOOTNOTE_LABELS = new Set(['footnote', 'page_footnote', 'endnote']);

function hasDeepSeekLayoutTags(text: string): boolean {
  DEEPSEEK_TAG_RE.lastIndex = 0;
  return DEEPSEEK_TAG_RE.test(text);
}

function parseBoxCoords(raw: string): [number, number, number, number][] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const list = Array.isArray(parsed[0]) ? (parsed as unknown[]) : [parsed];
    const boxes: [number, number, number, number][] = [];
    for (const item of list) {
      if (!Array.isArray(item) || item.length < 4) continue;
      const nums = item.slice(0, 4).map(Number);
      if (!nums.every((n) => Number.isFinite(n))) continue;
      const maxVal = Math.max(...nums);
      const scale = maxVal > 1 ? 1000 : 1;
      const x0 = Math.max(0, Math.min(1, nums[0]! / scale));
      const y0 = Math.max(0, Math.min(1, nums[1]! / scale));
      const x1 = Math.max(0, Math.min(1, nums[2]! / scale));
      const y1 = Math.max(0, Math.min(1, nums[3]! / scale));
      if (x1 > x0 && y1 > y0) {
        boxes.push([x0, y0, x1, y1]);
      }
    }
    return boxes;
  } catch {
    return [];
  }
}

function normalizeLabel(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function stripMathDelimiters(text: string): string {
  const t = text.trim();
  if (t.startsWith('$$') && t.endsWith('$$') && t.length > 4) return t.slice(2, -2).trim();
  if (t.startsWith('\\[') && t.endsWith('\\]') && t.length > 4) return t.slice(2, -2).trim();
  if (t.startsWith('$') && t.endsWith('$') && t.length > 2) return t.slice(1, -1).trim();
  return t;
}

/**
 * Parse a DeepSeek OCR `rich_layout_recognition` page containing `<｜ref｜>Label<｜/ref｜><｜box｜>[[x1,y1,x2,y2]]<｜/box｜>`
 * regions into structured `CanonicalBlock[]`. Image/Figure boxes become `pdfcrop:p{page}:{x0},{y0},{x1},{y1}`
 * references resolved losslessly on the client via pdf.js.
 */
export function parseDeepSeekTaggedPage(
  rawText: string,
  pdfPage: number,
  pageCrop?: readonly [number, number, number, number],
  imageAssetMap: ReadonlyMap<string, { assetId: string; width?: number; height?: number; bbox?: [number, number, number, number] }> = new Map(),
): CanonicalBlock[] {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  DEEPSEEK_TAG_RE.lastIndex = 0;
  const matches = [...normalized.matchAll(DEEPSEEK_TAG_RE)];
  if (matches.length === 0) {
    return parseOcrMarkdownPage(normalized.split('\n'), pdfPage, imageAssetMap);
  }

  interface Region {
    label: string;
    boxes: [number, number, number, number][];
    content: string;
  }

  const regions: Region[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const label = normalizeLabel(m[1]!);
    const boxes = parseBoxCoords(m[2]!).map((b) => mapSubCropBbox(b, pageCrop));
    const contentStart = (m.index ?? 0) + m[0].length;
    const contentEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? normalized.length) : normalized.length;
    const content = normalized.slice(contentStart, contentEnd).replace(RESIDUAL_TAG_RE, '').trim();
    regions.push({ label, boxes, content });
  }

  const blocks: CanonicalBlock[] = [];
  const footnotes = new Map<string, string>();
  for (const r of regions) {
    if (!FOOTNOTE_LABELS.has(r.label) || !r.content) continue;
    const fnMatch = /^(?:\[\^?([^\]]+)\]|\[(\d+)\]|(\d+)[.)、])\s*:?\s*(.+)$/s.exec(r.content);
    if (fnMatch) {
      const id = (fnMatch[1] ?? fnMatch[2] ?? fnMatch[3] ?? '').trim();
      const body = fnMatch[4]!.replace(/\s+/g, ' ').trim();
      if (id && body) footnotes.set(id, body);
    }
  }

  for (const r of regions) {
    const primaryBox = r.boxes[0];
    if (SKIP_LABELS.has(r.label)) continue;

    // Images / figures / charts / maps -> virtual `pdfcrop:` asset references
    if (IMAGE_LABELS.has(r.label)) {
      const validBoxes = r.boxes.filter(([x0, y0, x1, y1]) => x1 - x0 >= 0.03 && y1 - y0 >= 0.02);
      const alt = r.content.replace(/^!\[([^\]]*)\]\([^)]*\)$/, '$1').trim();
      for (const box of validBoxes) {
        blocks.push({
          kind: 'img',
          text: alt,
          img: { assetId: encodePdfCropAssetId(pdfPage, box), alt },
          sourcePage: pdfPage,
          sourceBbox: box,
          origin: 'ocr',
        });
      }
      continue;
    }

    if (!r.content) continue;
    if (STANDALONE_PAGE_NUM_RE.test(r.content)) continue;

    // Captions: attach alt text to preceding image block and emit a centered caption line.
    if (CAPTION_LABELS.has(r.label)) {
      const captionText = r.content.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
      if (!captionText) continue;
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'img' && prev.img && !prev.img.alt) {
        prev.img.alt = captionText;
        prev.text = captionText;
      }
      const { plain, runs } = parseInlineRuns(captionText, footnotes);
      blocks.push({
        kind: 'p',
        text: plain,
        runs,
        align: 'center',
        sourcePage: pdfPage,
        ...(primaryBox ? { sourceBbox: primaryBox } : {}),
        origin: 'ocr',
      });
      continue;
    }

    // Headings
    if (H1_LABELS.has(r.label) || H2_LABELS.has(r.label) || H3_LABELS.has(r.label)) {
      const mdHead = /^(#{1,6})\s+(.+?)\s*#*$/.exec(r.content);
      const textBody = (mdHead ? mdHead[2]! : r.content).replace(/\s+/g, ' ').trim();
      const kind = mdHead
        ? mdHead[1]!.length === 1
          ? 'h1'
          : mdHead[1]!.length === 2
            ? 'h2'
            : 'h3'
        : H1_LABELS.has(r.label)
          ? 'h1'
          : H2_LABELS.has(r.label)
            ? 'h2'
            : 'h3';
      const { plain, runs } = parseInlineRuns(textBody, footnotes);
      if (plain) {
        blocks.push({
          kind,
          text: plain,
          runs,
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
      }
      continue;
    }

    // Tables (HTML `<table>` OR Markdown GFM table)
    if (r.label === 'table') {
      const htmlTbl = parseSimpleHtmlTable(r.content);
      if (htmlTbl) {
        const plain = [htmlTbl.headers, ...htmlTbl.rows].filter((row) => row.length > 0).map((row) => row.join(' | ')).join('\n');
        blocks.push({
          kind: 'table',
          text: plain,
          table: htmlTbl,
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
        continue;
      }
      const mdBlocks = parseOcrMarkdownPage(r.content.split('\n'), pdfPage, imageAssetMap);
      for (const b of mdBlocks) {
        blocks.push({ ...b, ...(primaryBox && !b.sourceBbox ? { sourceBbox: primaryBox } : {}) });
      }
      continue;
    }

    // Display equations
    if (EQUATION_LABELS.has(r.label)) {
      const latex = stripMathDelimiters(r.content);
      if (latex) {
        blocks.push({
          kind: 'math',
          text: latex,
          math: { latex, display: true },
          align: 'center',
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
      }
      continue;
    }

    // Blockquotes
    if (QUOTE_LABELS.has(r.label)) {
      const cleaned = r.content.replace(/^>\s?/gm, '').trim();
      const { plain, runs } = parseInlineRuns(joinFlowLines(cleaned.split('\n')), footnotes);
      if (plain) {
        blocks.push({
          kind: 'quote',
          text: plain,
          runs,
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
      }
      continue;
    }

    // Code blocks
    if (CODE_LABELS.has(r.label)) {
      const cleaned = r.content.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trimEnd();
      if (cleaned) {
        blocks.push({
          kind: 'pre',
          text: cleaned,
          runs: [{ text: cleaned, mono: true }],
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
      }
      continue;
    }

    // Footnotes (skip if already resolved inline; otherwise keep text as a compact quote/note block so nothing is lost)
    if (FOOTNOTE_LABELS.has(r.label)) {
      const { plain, runs } = parseInlineRuns(r.content.replace(/\s+/g, ' ').trim(), footnotes);
      if (plain) {
        blocks.push({
          kind: 'quote',
          text: plain,
          runs,
          sourcePage: pdfPage,
          ...(primaryBox ? { sourceBbox: primaryBox } : {}),
          origin: 'ocr',
        });
      }
      continue;
    }

    // Default body text / list / mixed content -> delegate to Markdown parser and inject footnotes + bbox.
    const innerBlocks = parseOcrMarkdownPage(r.content.split('\n'), pdfPage, imageAssetMap, footnotes);
    for (const b of innerBlocks) {
      blocks.push({ ...b, ...(primaryBox && !b.sourceBbox ? { sourceBbox: primaryBox } : {}) });
    }
  }

  return blocks;
}

/** Parse one cleaned OCR page's markdown lines into structured CanonicalBlocks. */
export function parseOcrMarkdownPage(
  lines: readonly string[],
  pdfPage: number,
  imageAssetMap: ReadonlyMap<string, { assetId: string; width?: number; height?: number; bbox?: [number, number, number, number] }>,
  externalFootnotes?: ReadonlyMap<string, string>,
): CanonicalBlock[] {
  // First pass: collect footnote definitions (`[^1]: ...`) so inline refs resolve on the same page.
  const footnotes = new Map<string, string>(externalFootnotes);
  const bodyLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fnMatch = /^\[\^([^\]]+)\]:\s*(.+)$/.exec(line.trim());
    if (fnMatch) {
      const id = fnMatch[1]!.trim();
      let def = fnMatch[2]!.trim();
      while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]!)) {
        i++;
        def += ' ' + lines[i]!.trim();
      }
      footnotes.set(id, def);
      continue;
    }
    bodyLines.push(line);
  }

  const blocks: CanonicalBlock[] = [];
  let i = 0;

  while (i < bodyLines.length) {
    const raw = bodyLines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ kind: 'hr', text: '', sourcePage: pdfPage, origin: 'ocr' });
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < bodyLines.length && !bodyLines[i]!.trim().startsWith('```')) {
        codeLines.push(bodyLines[i]!);
        i++;
      }
      if (i < bodyLines.length) i++;
      const text = codeLines.join('\n').trimEnd();
      if (text) {
        blocks.push({ kind: 'pre', text, runs: [{ text, mono: true }], sourcePage: pdfPage, origin: 'ocr' });
      }
      continue;
    }

    // Display math block ($$ ... $$ single-line or multi-line)
    if (trimmed.startsWith('$$')) {
      let latex: string;
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        latex = trimmed.slice(2, -2).trim();
        i++;
      } else {
        const mathLines: string[] = [];
        const firstRest = trimmed.slice(2).trim();
        if (firstRest) mathLines.push(firstRest);
        i++;
        while (i < bodyLines.length) {
          const ml = bodyLines[i]!.trim();
          i++;
          if (ml.endsWith('$$')) {
            const before = ml.slice(0, -2).trim();
            if (before) mathLines.push(before);
            break;
          }
          mathLines.push(ml);
        }
        latex = mathLines.join('\n').trim();
      }
      if (latex) {
        blocks.push({
          kind: 'math',
          text: latex,
          math: { latex, display: true },
          align: 'center',
          sourcePage: pdfPage,
          origin: 'ocr',
        });
      }
      continue;
    }

    // Image block `![alt](img-0.jpeg)`
    const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(trimmed);
    if (imgMatch) {
      const alt = imgMatch[1]!.trim();
      const refId = imgMatch[2]!.trim();
      const mapped = imageAssetMap.get(refId) ?? imageAssetMap.get(refId.split('/').pop() ?? refId);
      if (mapped) {
        blocks.push({
          kind: 'img',
          text: alt,
          img: {
            assetId: mapped.assetId,
            alt,
            ...(mapped.width ? { width: mapped.width } : {}),
            ...(mapped.height ? { height: mapped.height } : {}),
          },
          ...(mapped.bbox ? { sourceBbox: mapped.bbox } : {}),
          sourcePage: pdfPage,
          origin: 'ocr',
        });
      } else if (alt) {
        blocks.push({ kind: 'p', text: alt, runs: [{ text: alt, italic: true }], align: 'center', sourcePage: pdfPage, origin: 'ocr' });
      }
      i++;
      continue;
    }

    // Heading (`#`, `##`, `###`, ...)
    const headMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headMatch) {
      const level = headMatch[1]!.length;
      const kind = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
      const { plain, runs } = parseInlineRuns(headMatch[2]!.trim(), footnotes);
      if (plain) {
        blocks.push({ kind, text: plain, runs, sourcePage: pdfPage, origin: 'ocr' });
      }
      i++;
      continue;
    }

    // HTML `<table>...</table>` block (e.g. DeepSeek OCR table output)
    if (/^<table\b/i.test(trimmed)) {
      const htmlLines: string[] = [raw];
      let closed = /<\/table>/i.test(raw);
      i++;
      while (!closed && i < bodyLines.length) {
        htmlLines.push(bodyLines[i]!);
        if (/<\/table>/i.test(bodyLines[i]!)) closed = true;
        i++;
      }
      const htmlTbl = parseSimpleHtmlTable(htmlLines.join('\n'));
      if (htmlTbl) {
        const plain = [htmlTbl.headers, ...htmlTbl.rows].filter((row) => row.length > 0).map((row) => row.join(' | ')).join('\n');
        blocks.push({ kind: 'table', text: plain, table: htmlTbl, sourcePage: pdfPage, origin: 'ocr' });
      }
      continue;
    }

    // GFM Markdown table
    if (trimmed.includes('|') && i + 1 < bodyLines.length && isTableSeparator(bodyLines[i + 1]!)) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < bodyLines.length) {
        const rowLine = bodyLines[i]!.trim();
        if (!rowLine || !rowLine.includes('|')) break;
        const cells = splitTableRow(rowLine);
        if (cells.length === 0) break;
        // Pad/truncate to header count so grid stays rectangular.
        const colCount = Math.max(headers.length, cells.length);
        while (headers.length < colCount) headers.push('');
        while (cells.length < colCount) cells.push('');
        rows.push(cells.slice(0, headers.length));
        i++;
      }
      const plain = [headers, ...rows].map((r) => r.join(' | ')).join('\n');
      blocks.push({
        kind: 'table',
        text: plain,
        table: { headers, rows },
        sourcePage: pdfPage,
        origin: 'ocr',
      });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < bodyLines.length && bodyLines[i]!.trim().startsWith('>')) {
        qLines.push(bodyLines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      const joined = joinFlowLines(qLines);
      if (joined) {
        const { plain, runs } = parseInlineRuns(joined, footnotes);
        blocks.push({ kind: 'quote', text: plain, runs, sourcePage: pdfPage, origin: 'ocr' });
      }
      continue;
    }

    // List item
    const liMatch = /^([-*+•]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (liMatch) {
      const marker = liMatch[1] === '-' || liMatch[1] === '*' || liMatch[1] === '+' ? '•' : liMatch[1]!;
      const itemLines: string[] = [liMatch[2]!.trim()];
      i++;
      while (
        i < bodyLines.length &&
        bodyLines[i]!.trim().length > 0 &&
        !/^(?:[-*+•]|\d+[.)])\s+/.test(bodyLines[i]!.trim()) &&
        !/^(?:#{1,6}\s|>|```|\$\$|!\[|---+|\*\*\*+|___+)/.test(bodyLines[i]!.trim())
      ) {
        if (bodyLines[i]!.includes('|') && i + 1 < bodyLines.length && isTableSeparator(bodyLines[i + 1]!)) break;
        itemLines.push(bodyLines[i]!.trim());
        i++;
      }
      const joined = joinFlowLines(itemLines);
      const { plain, runs } = parseInlineRuns(joined, footnotes);
      if (plain) {
        blocks.push({ kind: 'li', marker, text: plain, runs, sourcePage: pdfPage, origin: 'ocr' });
      }
      continue;
    }

    // Regular paragraph: gather consecutive non-special lines until blank line or next structural block.
    const paraLines: string[] = [trimmed];
    i++;
    while (i < bodyLines.length) {
      const next = bodyLines[i]!.trim();
      if (!next) break;
      if (/^(?:#{1,6}\s|>|```|\$\$|!\[|---+|\*\*\*+|___+|(?:[-*+•]|\d+[.)])\s+)/.test(next)) break;
      if (next.includes('|') && i + 1 < bodyLines.length && isTableSeparator(bodyLines[i + 1]!)) break;
      paraLines.push(next);
      i++;
    }
    const joined = joinFlowLines(paraLines);
    const { plain, runs } = parseInlineRuns(joined, footnotes);
    if (plain) {
      blocks.push({ kind: 'p', text: plain, runs, sourcePage: pdfPage, origin: 'ocr' });
    }
  }

  return blocks;
}

function joinTextSpan(a: string, b: string): string {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (/[a-zA-Z]-$/.test(left) && /^[a-zA-Z]/.test(right)) {
    return left.slice(0, -1) + right;
  }
  const lastChar = left[left.length - 1] ?? '';
  const firstChar = right[0] ?? '';
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return left + right;
  }
  return `${left} ${right}`;
}

function joinFlowLines(lines: readonly string[]): string {
  let out = '';
  for (const l of lines) out = joinTextSpan(out, l);
  return out.trim();
}

function stitchCrossPageParagraphs(blocks: readonly CanonicalBlock[]): CanonicalBlock[] {
  const out: CanonicalBlock[] = [];
  for (const blk of blocks) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.kind === 'p' &&
      blk.kind === 'p' &&
      prev.sourcePage !== undefined &&
      blk.sourcePage !== undefined &&
      blk.sourcePage > prev.sourcePage &&
      prev.text.length >= 16 &&
      !TERMINAL_PUNCT_RE.test(prev.text.trim()) &&
      !isNumberedChapter(blk.text) &&
      !isChapterBoundary(blk.text)
    ) {
      const mergedText = joinTextSpan(prev.text, blk.text);
      const prevRuns = prev.runs?.length ? prev.runs : [{ text: prev.text }];
      const nextRuns = blk.runs?.length ? blk.runs : [{ text: blk.text }];
      const needSpace = mergedText.length > prev.text.length + blk.text.length;
      const dehyphenated = /[a-zA-Z]-$/.test(prev.text.trimEnd()) && /^[a-zA-Z]/.test(blk.text.trimStart());
      const mergedRuns: CanonicalRun[] = [...prevRuns];
      if (dehyphenated && mergedRuns.length > 0) {
        const lastRun = mergedRuns[mergedRuns.length - 1]!;
        mergedRuns[mergedRuns.length - 1] = { ...lastRun, text: lastRun.text.replace(/-\s*$/, '') };
      } else if (needSpace) {
        mergedRuns.push({ text: ' ' });
      }
      mergedRuns.push(...nextRuns);
      out[out.length - 1] = {
        ...prev,
        text: mergedText,
        runs: mergedRuns,
      };
      continue;
    }
    out.push(blk);
  }
  return out;
}

/**
 * Assemble OCR page results (optionally merged with existing text-layer pages for Case 3 Hybrid PDFs)
 * into a publication-ready `CanonicalDocV1`.
 */
export function assembleOcrCanonicalDoc(input: AssembleOcrInput): CanonicalDocV1 {
  const sortedOcr = [...input.pages].sort(
    (a, b) => a.pdfPage - b.pdfPage || (a.subIndex ?? 0) - (b.subIndex ?? 0),
  );
  const plainMarkdownPages = sortedOcr.filter((p) => !hasDeepSeekLayoutTags(p.markdown));
  const cleanedPlain = stripRunningMarginsAndWatermarks(plainMarkdownPages);
  const cleanedByPageObj = new Map<OcrStoredPageResult, string[]>();
  plainMarkdownPages.forEach((p, idx) => cleanedByPageObj.set(p, cleanedPlain.get(idx) ?? []));

  // Parse OCR blocks grouped by physical page.
  const ocrBlocksByPage = new Map<number, CanonicalBlock[]>();
  const ocrPageSet = new Set<number>(input.ocrPages ?? sortedOcr.map((p) => p.pdfPage));

  for (let i = 0; i < sortedOcr.length; i++) {
    const page = sortedOcr[i]!;
    ocrPageSet.add(page.pdfPage);
    const assetMap = new Map(
      page.images.map((img) => [img.sourceId, { assetId: img.assetId, width: img.width, height: img.height, bbox: img.bbox }]),
    );
    const parsed = hasDeepSeekLayoutTags(page.markdown)
      ? parseDeepSeekTaggedPage(page.markdown, page.pdfPage, page.sourceCrop, assetMap)
      : parseOcrMarkdownPage(cleanedByPageObj.get(page) ?? [], page.pdfPage, assetMap);
    const list = ocrBlocksByPage.get(page.pdfPage) ?? [];
    list.push(...parsed);
    ocrBlocksByPage.set(page.pdfPage, list);
  }

  // Merge with untouched digital pages if this is a Case 3 Hybrid OCR job.
  const existingByPage = new Map<number, CanonicalBlock[]>();
  let usedExistingPages = false;
  if (input.existingTextDoc) {
    for (const ch of input.existingTextDoc.chapters) {
      for (const blk of ch.blocks) {
        const p = blk.sourcePage ?? ch.sourcePageRange?.[0] ?? 1;
        if (ocrPageSet.has(p)) continue;
        usedExistingPages = true;
        const list = existingByPage.get(p) ?? [];
        list.push({ ...blk, sourcePage: p, origin: blk.origin ?? 'text_layer' });
        existingByPage.set(p, list);
      }
    }
  }

  const allPageNums = [...new Set([...ocrBlocksByPage.keys(), ...existingByPage.keys()])].sort((a, b) => a - b);
  const rawBlocks: CanonicalBlock[] = [];
  for (const p of allPageNums) {
    const blocks = ocrBlocksByPage.get(p) ?? existingByPage.get(p) ?? [];
    rawBlocks.push(...blocks);
  }

  const stitched = stitchCrossPageParagraphs(rawBlocks);
  const { chapters, toc } = buildChaptersAndToc(stitched, input.outline ?? [], input.meta.title);

  return {
    schemaVersion: 1,
    source: usedExistingPages ? 'pdf_hybrid' : 'pdf_ocr',
    meta: {
      title: input.meta.title,
      author: input.meta.author,
      language: input.meta.language,
      pageCount: input.meta.pageCount,
      ...(input.meta.writingMode ? { writingMode: input.meta.writingMode } : {}),
      ...(input.meta.readingDirection ? { readingDirection: input.meta.readingDirection } : {}),
    },
    toc,
    chapters,
  };
}

function buildChaptersAndToc(
  blocks: readonly CanonicalBlock[],
  outline: readonly { title: string; pageNumber: number; level: number }[],
  fallbackTitle: string | null,
): { chapters: CanonicalChapter[]; toc: CanonicalTocItem[] } {
  if (blocks.length === 0) return { chapters: [], toc: [] };

  // Strategy 1: Anchor to original PDF outline entries when available.
  const validOutline = outline
    .filter((o) => o.title.trim().length > 0 && o.pageNumber >= 1)
    .sort((a, b) => a.pageNumber - b.pageNumber);

  if (validOutline.length >= 2) {
    const topLevel = validOutline.filter((o) => o.level === 0);
    const splitAnchors = topLevel.length >= 2 ? topLevel : validOutline;
    const chapters: CanonicalChapter[] = [];
    const anchorPages = splitAnchors.map((a) => a.pageNumber);

    // Optional front matter before first outline entry
    const preBlocks = blocks.filter((b) => (b.sourcePage ?? 1) < anchorPages[0]!);
    if (preBlocks.length > 0) {
      chapters.push({
        index: 0,
        href: 'chapter-0',
        title: fallbackTitle || 'Front Matter',
        sourcePageRange: [preBlocks[0]!.sourcePage ?? 1, preBlocks[preBlocks.length - 1]!.sourcePage ?? 1],
        blocks: preBlocks,
      });
    }

    for (let i = 0; i < splitAnchors.length; i++) {
      const startPage = anchorPages[i]!;
      const endPage = i + 1 < anchorPages.length ? anchorPages[i + 1]! - 1 : Infinity;
      const chBlocks = blocks.filter((b) => {
        const p = b.sourcePage ?? 1;
        return p >= startPage && p <= endPage;
      });
      if (chBlocks.length === 0) continue;
      const idx = chapters.length;
      chapters.push({
        index: idx,
        href: `chapter-${idx}`,
        title: splitAnchors[i]!.title.trim(),
        sourcePageRange: [chBlocks[0]!.sourcePage ?? startPage, chBlocks[chBlocks.length - 1]!.sourcePage ?? startPage],
        blocks: chBlocks,
      });
    }

    if (chapters.length > 0) {
      const toc: CanonicalTocItem[] = validOutline.map((o) => {
        const chIdx = chapters.findIndex(
          (ch) => ch.sourcePageRange && o.pageNumber >= ch.sourcePageRange[0] && o.pageNumber <= ch.sourcePageRange[1],
        );
        const targetCh = chIdx >= 0 ? chIdx : Math.max(0, chapters.length - 1);
        const blockIdx = chapters[targetCh]!.blocks.findIndex((b) => (b.sourcePage ?? 0) >= o.pageNumber);
        return {
          title: o.title.trim(),
          href: `chapter-${targetCh}`,
          chapter: targetCh,
          ...(blockIdx > 0 ? { block: blockIdx } : {}),
          level: o.level,
          sourcePage: o.pageNumber,
        };
      });
      return { chapters, toc: inferFlatTocLevels(toc) };
    }
  }

  // Strategy 2: Split on OCR h1 headings or semantic chapter boundaries (`shared/chapters.ts`).
  const splitIndices: number[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const isTopHeading =
      b.kind === 'h1' ||
      ((b.kind === 'h2' || b.kind === 'h3') && (isNumberedChapter(b.text) || isChapterBoundary(b.text)));
    if (isTopHeading && (splitIndices.length === 0 || i - splitIndices[splitIndices.length - 1]! >= 2)) {
      splitIndices.push(i);
    }
  }

  if (splitIndices.length >= 2) {
    const chapters: CanonicalChapter[] = [];
    if (splitIndices[0]! > 0) {
      const pre = blocks.slice(0, splitIndices[0]!);
      chapters.push({
        index: 0,
        href: 'chapter-0',
        title: fallbackTitle || '前言',
        sourcePageRange: [pre[0]!.sourcePage ?? 1, pre[pre.length - 1]!.sourcePage ?? 1],
        blocks: pre,
      });
    }
    for (let s = 0; s < splitIndices.length; s++) {
      const start = splitIndices[s]!;
      const end = s + 1 < splitIndices.length ? splitIndices[s + 1]! : blocks.length;
      const slice = blocks.slice(start, end);
      if (slice.length === 0) continue;
      const idx = chapters.length;
      chapters.push({
        index: idx,
        href: `chapter-${idx}`,
        title: slice[0]!.text.slice(0, 120),
        sourcePageRange: [slice[0]!.sourcePage ?? 1, slice[slice.length - 1]!.sourcePage ?? 1],
        blocks: slice,
      });
    }

    const rawToc: CanonicalTocItem[] = [];
    for (const ch of chapters) {
      rawToc.push({
        title: ch.title,
        href: ch.href,
        chapter: ch.index,
        level: 0,
        sourcePage: ch.sourcePageRange?.[0],
      });
      for (let bi = 1; bi < ch.blocks.length; bi++) {
        const blk = ch.blocks[bi]!;
        if (blk.kind === 'h2' || blk.kind === 'h3') {
          rawToc.push({
            title: blk.text.slice(0, 120),
            href: `${ch.href}#b${bi}`,
            chapter: ch.index,
            block: bi,
            level: blk.kind === 'h2' ? 1 : 2,
            sourcePage: blk.sourcePage,
          });
        }
      }
    }
    return { chapters, toc: inferFlatTocLevels(rawToc) };
  }

  // Strategy 3: Group by page ranges (every 20 pages) so long books remain snappy to navigate and paginate.
  const PAGES_PER_SECTION = 20;
  const chapters: CanonicalChapter[] = [];
  let bucket: CanonicalBlock[] = [];
  let startP = blocks[0]!.sourcePage ?? 1;

  const flush = () => {
    if (bucket.length === 0) return;
    const endP = bucket[bucket.length - 1]!.sourcePage ?? startP;
    const idx = chapters.length;
    const firstHeading = bucket.find((b) => b.kind === 'h1' || b.kind === 'h2')?.text;
    const title = firstHeading
      ? firstHeading.slice(0, 120)
      : chapters.length === 0 && endP === startP && fallbackTitle
        ? fallbackTitle
        : `p.${startP}–${endP}`;
    chapters.push({
      index: idx,
      href: `chapter-${idx}`,
      title,
      sourcePageRange: [startP, endP],
      blocks: bucket,
    });
    bucket = [];
  };

  for (const blk of blocks) {
    const p = blk.sourcePage ?? startP;
    if (bucket.length > 0 && p - startP >= PAGES_PER_SECTION) {
      flush();
      startP = p;
    }
    bucket.push(blk);
  }
  flush();

  const toc: CanonicalTocItem[] = chapters.map((ch) => ({
    title: ch.title,
    href: ch.href,
    chapter: ch.index,
    level: 0,
    sourcePage: ch.sourcePageRange?.[0],
  }));
  return { chapters, toc };
}
