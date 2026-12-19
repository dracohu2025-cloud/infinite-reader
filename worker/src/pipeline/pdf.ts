import { getResolvedPDFJS, inspectPages } from 'unpdf';
import type { BookBibliography } from '../../../shared/bibliography';
import type { CanonicalDocV1 } from '../../../shared/canonicalDoc';
import {
  classifyPdfProfile,
  samplePageNumbers,
  type PdfMeta,
  type PdfPageProbe,
  type PdfProfile,
  type ReadingMode,
} from '../../../shared/pdfProfile';
import {
  buildReflowDocFromPdfPages,
  type ExtractedPdfLine,
  type ExtractedPdfOutlineItem,
  type ExtractedPdfPage,
} from '../../../shared/pdfReflow';
import { addCopyrightIdentifiers } from './bibliography';

export const MAX_PDF_PAGES = 1500;
const DIRECT_BUFFER_THRESHOLD = 4 * 1024 * 1024; // <= 4 MB reads directly; larger PDFs stream via R2 Range
const RANGE_CHUNK_SIZE = 64 * 1024;

export interface ParsedPdfResult {
  title: string | null;
  author: string | null;
  language: string | null;
  description: string | null;
  pageCount: number;
  profile: PdfProfile;
  meta: PdfMeta;
  defaultView: ReadingMode;
  doc: CanonicalDocV1 | null;
  bibliography: BookBibliography;
}

interface RawTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
  fontName?: string;
}

function cleanStr(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s || null;
}

/**
 * Group raw PDF.js TextContent items on one page into ordered normalized geometric lines.
 * Supports multi-column layouts (simple left/right split) and vertical RTL chains.
 */
function extractGeometricLines(
  items: readonly RawTextItem[],
  pageWidth: number,
  pageHeight: number,
): { lines: ExtractedPdfLine[]; plainText: string; verticalRatio: number } {
  const w = Math.max(1, pageWidth);
  const h = Math.max(1, pageHeight);

  interface Box {
    str: string;
    x: number;
    y: number;
    bw: number;
    bh: number;
    fontSize: number;
    bold: boolean;
    italic: boolean;
  }

  const boxes: Box[] = [];
  let verticalLike = 0;

  for (const item of items) {
    const str = item.str;
    if (!str || !str.trim()) continue;
    const t = item.transform;
    if (!Array.isArray(t) || t.length < 6) continue;
    const fontSize = Math.max(4, Math.hypot(t[0] ?? 0, t[1] ?? 0) || Math.hypot(t[2] ?? 0, t[3] ?? 0) || item.height || 12);
    const bh = Math.max(item.height || fontSize, 4);
    const bw = Math.max(item.width || str.length * fontSize * 0.5, 1);
    // PDF origin is bottom-left; convert to top-left normalized [0, 1]
    const x = Math.max(0, Math.min(1, (t[4] ?? 0) / w));
    const yTop = Math.max(0, Math.min(1, 1 - ((t[5] ?? 0) + bh) / h));
    const fontName = String(item.fontName ?? '');
    const bold = /bold|black|heavy|semibold|demi|medi/i.test(fontName);
    const italic = /italic|oblique/i.test(fontName);

    if (Math.abs(t[1] ?? 0) > Math.abs(t[0] ?? 0) * 1.5 || (str.trim().length === 1 && bh > bw * 1.15)) {
      verticalLike++;
    }
    boxes.push({ str, x, y: yTop, bw: bw / w, bh: bh / h, fontSize, bold, italic });
  }

  if (boxes.length === 0) return { lines: [], plainText: '', verticalRatio: 0 };

  const verticalRatio = verticalLike / boxes.length;

  // Detect clear vertical-RL columns when >60% of boxes are single-glyph vertical runs
  if (verticalRatio >= 0.65 && boxes.length >= 12) {
    boxes.sort((a, b) => b.x - a.x || a.y - b.y);
    const cols: Box[][] = [];
    for (const b of boxes) {
      const col = cols.find((c) => Math.abs(c[0]!.x - b.x) < Math.max(b.bw * 0.9, 0.025));
      if (col) col.push(b);
      else cols.push([b]);
    }
    cols.sort((a, b) => b[0]!.x - a[0]!.x);
    const lines: ExtractedPdfLine[] = cols.map((col) => {
      col.sort((a, b) => a.y - b.y);
      const text = col.map((c) => c.str).join('').trim();
      const x0 = Math.min(...col.map((c) => c.x));
      const y0 = Math.min(...col.map((c) => c.y));
      const x1 = Math.max(...col.map((c) => c.x + c.bw));
      const y1 = Math.max(...col.map((c) => c.y + c.bh));
      return {
        text,
        x: x0,
        y: y0,
        w: Math.max(0.005, x1 - x0),
        h: Math.max(0.005, y1 - y0),
        fontSize: col.reduce((s, c) => s + c.fontSize, 0) / col.length,
        bold: col.some((c) => c.bold),
        italic: col.some((c) => c.italic),
      };
    }).filter((l) => l.text.length > 0);
    return { lines, plainText: lines.map((l) => l.text).join('\n'), verticalRatio };
  }

  // Horizontal layout: check for a clean 2-column split (no boxes crossing center band 0.46..0.54)
  const leftBoxes = boxes.filter((b) => b.x + b.bw <= 0.51);
  const rightBoxes = boxes.filter((b) => b.x >= 0.49);
  const crossing = boxes.filter((b) => b.x < 0.46 && b.x + b.bw > 0.54);
  const isTwoCol =
    leftBoxes.length >= 6 &&
    rightBoxes.length >= 6 &&
    crossing.length <= Math.max(2, Math.floor(boxes.length * 0.08));

  const groupRows = (subset: Box[]): ExtractedPdfLine[] => {
    const sorted = [...subset].sort((a, b) => a.y - b.y || a.x - b.x);
    const rows: Box[][] = [];
    for (const b of sorted) {
      const tol = Math.max(b.bh * 0.55, 0.008);
      const last = rows[rows.length - 1];
      if (last && Math.abs(last[0]!.y - b.y) <= tol) {
        last.push(b);
      } else {
        rows.push([b]);
      }
    }
    const out: ExtractedPdfLine[] = [];
    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      let text = '';
      for (let i = 0; i < row.length; i++) {
        const cur = row[i]!;
        if (i > 0) {
          const prev = row[i - 1]!;
          const gap = cur.x - (prev.x + prev.bw);
          const spaceThresh = Math.max(0.003, (prev.fontSize / w) * 0.25);
          if (gap > spaceThresh && !text.endsWith(' ') && !cur.str.startsWith(' ')) text += ' ';
        }
        text += cur.str;
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const x0 = Math.min(...row.map((c) => c.x));
      const y0 = Math.min(...row.map((c) => c.y));
      const x1 = Math.max(...row.map((c) => c.x + c.bw));
      const y1 = Math.max(...row.map((c) => c.y + c.bh));
      out.push({
        text,
        x: x0,
        y: y0,
        w: Math.max(0.005, x1 - x0),
        h: Math.max(0.005, y1 - y0),
        fontSize: row.reduce((s, c) => s + c.fontSize, 0) / row.length,
        bold: row.filter((c) => c.bold).length > row.length / 2,
        italic: row.filter((c) => c.italic).length > row.length / 2,
      });
    }
    return out;
  };

  let lines: ExtractedPdfLine[];
  if (isTwoCol) {
    const headerSpan = crossing.filter((b) => b.y < 0.35);
    const footerSpan = crossing.filter((b) => b.y >= 0.35);
    lines = [...groupRows(headerSpan), ...groupRows(leftBoxes), ...groupRows(rightBoxes), ...groupRows(footerSpan)];
  } else {
    lines = groupRows(boxes);
  }

  return { lines, plainText: lines.map((l) => l.text).join('\n'), verticalRatio };
}

async function resolveOutline(pdf: any): Promise<ExtractedPdfOutlineItem[]> {
  let rawOutline: any[] | null = null;
  try {
    rawOutline = await pdf.getOutline();
  } catch {
    return [];
  }
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) return [];

  const out: ExtractedPdfOutlineItem[] = [];
  const walk = async (items: any[], level: number) => {
    for (const item of items) {
      if (out.length >= 600) return;
      const title = cleanStr(item?.title);
      let pageNumber: number | null = null;
      if (item?.dest) {
        try {
          const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
          if (Array.isArray(dest) && dest[0] != null) {
            const ref = dest[0];
            if (typeof ref === 'number') pageNumber = ref + 1;
            else {
              const idx = await pdf.getPageIndex(ref);
              if (Number.isInteger(idx)) pageNumber = idx + 1;
            }
          }
        } catch {
          /* ignore broken bookmark target */
        }
      }
      if (title && pageNumber !== null && pageNumber >= 1) {
        out.push({ title: title.slice(0, 200), pageNumber, level });
      }
      if (Array.isArray(item?.items) && item.items.length > 0 && level < 5) {
        await walk(item.items, level + 1);
      }
    }
  };
  await walk(rawOutline, 0);
  return out;
}

function buildPdfBibliography(
  info: Record<string, unknown>,
  frontPages: Array<{ href: string; title: string; text: string }>,
): BookBibliography {
  const b: BookBibliography = {
    schemaVersion: 1,
    extractorVersion: 1,
    format: 'pdf',
    extractedAt: Date.now(),
    titles: [],
    contributors: [],
    publishers: [],
    dates: [],
    languages: [],
    descriptions: [],
    subjects: [],
    rights: [],
    editions: [],
    identifiers: [],
    raw: [],
    warnings: [],
  };

  const addRaw = (field: string, rawVal: unknown, index = 0) => {
    const value = cleanStr(rawVal);
    if (!value) return null;
    const bounded = value.slice(0, 2048);
    const source = { kind: 'pdf-info' as const, path: 'pdf:info', field, index };
    b.raw.push({ field, value: bounded, attributes: {}, source });
    return { value: bounded, source };
  };

  const title = addRaw('Title', info.Title);
  if (title) b.titles.push(title);
  const author = addRaw('Author', info.Author);
  if (author) b.contributors.push({ name: author.value, roles: ['aut'], sortAs: null, source: author.source });
  const subject = addRaw('Subject', info.Subject);
  if (subject) b.subjects.push(subject);
  const creator = addRaw('Creator', info.Creator);
  void creator;
  const producer = addRaw('Producer', info.Producer);
  void producer;
  const date = addRaw('CreationDate', info.CreationDate);
  if (date) b.dates.push({ ...date, type: 'creation' });
  const lang = addRaw('Language', info.Language);
  if (lang) b.languages.push(lang);

  // Extract copyright-page ISBNs conservatively using the same evidence validator as EPUB.
  if (frontPages.length > 0) {
    addCopyrightIdentifiers(b, frontPages);
  }
  return b;
}

/**
 * Parse a PDF stored in R2 cleanly inside Cloudflare Workers without loading large embedded images into RAM.
 * Uses R2 Range requests via PDFDataRangeTransport for files > 4 MB and falls back safely for encrypted/scanned PDFs.
 */
export async function parsePdfFromR2(
  bucket: R2Bucket,
  fileKey: string,
  sizeBytes?: number,
): Promise<ParsedPdfResult> {
  const pdfjs = await getResolvedPDFJS();

  let docSize = sizeBytes;
  if (!docSize || docSize <= 0) {
    const head = await bucket.head(fileKey);
    if (!head) throw new Error('uploaded file missing from R2');
    docSize = head.size;
  }

  let loadingTask: any;
  if (docSize <= DIRECT_BUFFER_THRESHOLD) {
    const obj = await bucket.get(fileKey);
    if (!obj) throw new Error('uploaded file missing from R2');
    const bytes = new Uint8Array(await obj.arrayBuffer());
    loadingTask = pdfjs.getDocument({
      data: bytes,
      useSystemFonts: true,
      disableFontFace: true,
      maxImageSize: 1024 * 1024,
    });
  } else {
    // Stream via R2 byte ranges so 20–50 MB illustrated PDFs never decode full buffers into Worker memory.
    const transport = new pdfjs.PDFDataRangeTransport(docSize, null);
    transport.requestDataRange = (begin: number, end: number) => {
      const length = Math.max(0, Math.min(docSize! - begin, end - begin));
      if (length === 0) {
        transport.onDataRange(begin, new Uint8Array(0));
        return;
      }
      void bucket
        .get(fileKey, { range: { offset: begin, length } })
        .then(async (res) => {
          if (!res) throw new Error('R2 range missing');
          const buf = new Uint8Array(await res.arrayBuffer());
          transport.onDataRange(begin, buf);
        })
        .catch(() => {
          transport.onDataRange(begin, new Uint8Array(0));
        });
    };
    loadingTask = pdfjs.getDocument({
      range: transport,
      rangeChunkSize: RANGE_CHUNK_SIZE,
      useSystemFonts: true,
      disableFontFace: true,
      maxImageSize: 1024 * 1024,
    });
  }

  let pdf: any;
  try {
    pdf = await loadingTask.promise;
  } catch (err: any) {
    const name = String(err?.name ?? '');
    const msg = String(err?.message ?? '');
    if (name === 'PasswordException' || /password/i.test(msg)) {
      const classified = classifyPdfProfile({ pageCount: 0, probes: [], encrypted: true });
      return {
        title: null,
        author: null,
        language: null,
        description: null,
        pageCount: 0,
        profile: classified.profile,
        meta: classified.meta,
        defaultView: classified.defaultView,
        doc: null,
        bibliography: buildPdfBibliography({}, []),
      };
    }
    throw err;
  }

  try {
    const pageCount = Math.min(MAX_PDF_PAGES, Number(pdf.numPages) || 0);
    let info: Record<string, unknown> = {};
    let viewerDirection: 'L2R' | 'R2L' | null = null;
    try {
      const metaObj = await pdf.getMetadata();
      info = (metaObj?.info && typeof metaObj.info === 'object' ? metaObj.info : {}) as Record<string, unknown>;
    } catch {
      /* ignore missing metadata */
    }
    try {
      const prefs = await pdf.getViewerPreferences?.();
      const dir = prefs instanceof Map ? prefs.get('Direction') : prefs?.Direction;
      if (dir === 'R2L' || dir === 'L2R') viewerDirection = dir;
    } catch {
      /* ignore */
    }

    let pageLabels: (string | null)[] | null = null;
    try {
      pageLabels = await pdf.getPageLabels?.();
    } catch {
      pageLabels = null;
    }
    const hasPageLabels = Array.isArray(pageLabels) && pageLabels.some((l) => Boolean(l));

    let ownerRestricted = false;
    try {
      const perms = await pdf.getPermissions?.();
      // Permission flag bit 4 (0x10) is copy permission when permissions array is present.
      if (Array.isArray(perms) && perms.length > 0 && !perms.includes(0x10)) ownerRestricted = true;
    } catch {
      /* ignore */
    }

    const sampledPages = samplePageNumbers(pageCount, 20);

    // Run unpdf's built-in page inspection on sampled pages to detect Tr=3 invisible OCR layers & image coverage!
    const inspectionMap = new Map<number, { textLength: number; invisibleTextLength: number; imageCoverage: number }>();
    if (sampledPages.length > 0) {
      try {
        const inspected = await inspectPages(pdf, { pages: sampledPages });
        sampledPages.forEach((pNum, idx) => {
          const item = inspected.pages[idx];
          if (item) {
            inspectionMap.set(pNum, {
              textLength: item.textLength,
              invisibleTextLength: item.invisibleTextLength,
              imageCoverage: item.imageCoverage,
            });
          }
        });
      } catch {
        /* fallback cleanly to text-only probing when image inspection fails */
      }
    }

    const probes: PdfPageProbe[] = [];
    const sampleExtracted = new Map<number, ExtractedPdfPage>();

    for (const pageNumber of sampledPages) {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const { lines, plainText, verticalRatio } = extractGeometricLines(
        (textContent.items ?? []) as RawTextItem[],
        viewport.width,
        viewport.height,
      );
      const insp = inspectionMap.get(pageNumber);
      const invisibleTextRatio =
        insp && insp.textLength > 0 ? Math.min(1, insp.invisibleTextLength / insp.textLength) : 0;

      probes.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        text: plainText,
        invisibleTextRatio,
        fullPageImageRatio: insp?.imageCoverage ?? 0,
        verticalTextRatio: verticalRatio,
      });

      sampleExtracted.set(pageNumber, {
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        printedLabel: pageLabels?.[pageNumber - 1] ?? undefined,
        lines,
      });
      page.cleanup();
    }

    const classified = classifyPdfProfile({
      pageCount,
      probes,
      viewerDirection,
      hasPageLabels,
      ownerRestricted,
    });

    const title = cleanStr(info.Title);
    const author = cleanStr(info.Author);
    const language = cleanStr(info.Language);
    const description = cleanStr(info.Subject);
    const outline = await resolveOutline(pdf);

    // Only build a full text-layer CanonicalDocV1 when the text layer is trustworthy.
    const shouldExtractText =
      classified.profile === 'digital_good' ||
      classified.profile === 'hybrid' ||
      classified.profile === 'slide_landscape' ||
      classified.profile === 'image_heavy';

    let doc: CanonicalDocV1 | null = null;
    const missingTextPages = new Set<number>(classified.meta.missingTextPages);
    const copyrightCandidates: Array<{ href: string; title: string; text: string }> = [];

    if (shouldExtractText && pageCount > 0) {
      const allPages: ExtractedPdfPage[] = [];
      for (let p = 1; p <= pageCount; p++) {
        let extracted = sampleExtracted.get(p);
        if (!extracted) {
          const page = await pdf.getPage(p);
          const viewport = page.getViewport({ scale: 1 });
          const textContent = await page.getTextContent();
          const { lines, plainText } = extractGeometricLines(
            (textContent.items ?? []) as RawTextItem[],
            viewport.width,
            viewport.height,
          );
          if (classified.profile === 'hybrid' && plainText.replace(/\s+/g, '').length < 15) {
            missingTextPages.add(p);
          }
          extracted = {
            pageNumber: p,
            width: viewport.width,
            height: viewport.height,
            printedLabel: pageLabels?.[p - 1] ?? undefined,
            lines,
          };
          page.cleanup();
        }
        allPages.push(extracted);
        if (p <= 6 || p >= pageCount - 2) {
          const txt = extracted.lines.map((l) => l.text).join('\n');
          if (txt.trim()) copyrightCandidates.push({ href: `page/${p}`, title: `Page ${p}`, text: txt });
        }
      }

      doc = buildReflowDocFromPdfPages({
        pages: allPages,
        outline,
        title,
        author,
        language,
        pageCount,
        writingMode: classified.meta.writingMode,
        readingDirection: classified.meta.readingDirection,
      });

      if (doc.chapters.length === 0) doc = null;
    }

    const updatedMeta: PdfMeta = {
      ...classified.meta,
      missingTextPages: [...missingTextPages].sort((a, b) => a - b).slice(0, 500),
    };

    const bibliography = buildPdfBibliography(info, copyrightCandidates);

    return {
      title,
      author,
      language,
      description,
      pageCount,
      profile: classified.profile,
      meta: updatedMeta,
      defaultView: classified.defaultView,
      doc,
      bibliography,
    };
  } finally {
    try {
      await pdf?.destroy?.();
    } catch {
      /* ignore cleanup errors */
    }
  }
}
