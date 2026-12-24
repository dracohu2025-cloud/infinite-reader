import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { CanonicalDocV1 } from '../../../../shared/canonicalDoc'
import type { PdfPageDimensions } from '../../../../shared/pdfLayout'
import {
  classifyPdfProfile,
  samplePageNumbers,
  type PdfPageProbe,
  type PdfProfileResult,
} from '../../../../shared/pdfProfile'
import {
  buildReflowDocFromPdfPages,
  type ExtractedPdfLine,
  type ExtractedPdfOutlineItem,
  type ExtractedPdfPage,
} from '../../../../shared/pdfReflow'

export class PdfPasswordError extends Error {
  readonly incorrect: boolean
  constructor(incorrect: boolean) {
    super(incorrect ? 'Incorrect PDF password' : 'PDF requires a password')
    this.name = 'PdfPasswordError'
    this.incorrect = incorrect
  }
}

export interface PdfInspection {
  title: string | null
  author: string | null
  language: string | null
  pageCount: number
  outline: ExtractedPdfOutlineItem[]
  pageLabels: (string | null)[] | null
  dimensions: PdfPageDimensions[]
  profileResult: PdfProfileResult
}

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null

export function pdfWorkerUrl(version: string): string {
  return `/pdfjs/pdf.worker.min.mjs?v=${encodeURIComponent(version)}-legacy`
}

function ensurePdfJsRuntimePolyfills(): void {
  const promiseCtor = Promise as PromiseConstructor & { withResolvers?: unknown }
  if (typeof promiseCtor.withResolvers !== 'function') {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true,
      writable: true,
      value: function withResolvers<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void
        let reject!: (reason?: unknown) => void
        const promise = new Promise<T>((res, rej) => {
          resolve = res
          reject = rej
        })
        return { promise, resolve, reject }
      },
    })
  }
}

/** Lazily load pdfjs-dist legacy build only when a PDF book is actually imported or opened. */
export async function loadPdfJs(): Promise<typeof import('pdfjs-dist')> {
  if (!pdfjsPromise) {
    ensurePdfJsRuntimePolyfills()
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((mod) => {
      if (typeof window !== 'undefined') {
        mod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl(mod.version || 'legacy')
      }
      return mod
    })
  }
  return pdfjsPromise
}

export type PdfSourceInput =
  | Blob
  | ArrayBuffer
  | Uint8Array
  | { url: string; length?: number }

export async function destroyPdfDocument(pdf: PDFDocumentProxy): Promise<void> {
  try {
    const withDestroy = pdf as unknown as { destroy?: () => Promise<void> }
    if (typeof withDestroy.destroy === 'function') await withDestroy.destroy()
    else await pdf.cleanup()
  } catch {
    /* ignore */
  }
}

export async function openPdfDocument(
  source: PdfSourceInput,
  opts: { password?: string } = {},
): Promise<PDFDocumentProxy> {
  const pdfjs = await loadPdfJs()
  const baseParams = {
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    useSystemFonts: false,
    isEvalSupported: false,
    password: opts.password,
  }

  let task: ReturnType<typeof pdfjs.getDocument>
  if (source instanceof Blob) {
    const data = new Uint8Array(await source.arrayBuffer())
    task = pdfjs.getDocument({ ...baseParams, data })
  } else if (source instanceof ArrayBuffer) {
    task = pdfjs.getDocument({ ...baseParams, data: new Uint8Array(source.slice(0)) })
  } else if (source instanceof Uint8Array) {
    task = pdfjs.getDocument({ ...baseParams, data: source.slice() })
  } else {
    task = pdfjs.getDocument({
      ...baseParams,
      url: source.url,
      withCredentials: true,
      disableAutoFetch: true,
      disableStream: false,
      rangeChunkSize: 65536,
    })
  }

  try {
    return await task.promise
  } catch (err: unknown) {
    const e = err as { name?: string; code?: number; message?: string }
    if (e?.name === 'PasswordException' || /password/i.test(String(e?.message ?? ''))) {
      // pdf.js PasswordResponses: NEED_PASSWORD = 1, INCORRECT_PASSWORD = 2
      throw new PdfPasswordError(e?.code === 2)
    }
    throw err
  }
}

function cleanStr(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.replace(/\s+/g, ' ').trim()
  return s || null
}

/**
 * Inspect operator list on one page to measure:
 * - invisibleTextRatio (Tr=3 or Tr=7, hallmark of Sandwich PDFs with legacy hidden OCR)
 * - fullPageImageRatio (largest painted raster image / page area)
 */
async function probePageOperators(
  page: PDFPageProxy,
  pageArea: number,
  OPS: typeof import('pdfjs-dist').OPS,
): Promise<{ invisibleTextRatio: number; fullPageImageRatio: number }> {
  try {
    const opList = await page.getOperatorList()
    const fnArray = opList.fnArray
    const argsArray = opList.argsArray

    let renderMode = 0
    let totalTextOps = 0
    let invisibleTextOps = 0
    let maxImageArea = 0

    // Maintain a lightweight 2D CTM stack [a, b, c, d, e, f]
    let ctm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0]
    const stack: [number, number, number, number, number, number][] = []

    const mul = (
      m1: [number, number, number, number, number, number],
      m2: number[],
    ): [number, number, number, number, number, number] => [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ]

    for (let i = 0; i < fnArray.length; i++) {
      const fn = fnArray[i]
      const args = argsArray[i]
      if (fn === OPS.save) {
        stack.push([...ctm])
      } else if (fn === OPS.restore) {
        ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0]
      } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
        ctm = mul(ctm, args)
      } else if (fn === OPS.setTextRenderingMode && Array.isArray(args)) {
        renderMode = Number(args[0] ?? 0)
      } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
        totalTextOps++
        if (renderMode === 3 || renderMode === 7) invisibleTextOps++
      } else if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageXObjectRepeat
      ) {
        // Unit square mapped through current CTM has area = |ad - bc|
        const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])
        if (area > maxImageArea) maxImageArea = area
      }
    }

    return {
      invisibleTextRatio: totalTextOps > 0 ? invisibleTextOps / totalTextOps : 0,
      fullPageImageRatio: pageArea > 0 ? Math.min(1, maxImageArea / pageArea) : 0,
    }
  } catch {
    return { invisibleTextRatio: 0, fullPageImageRatio: 0 }
  }
}

async function resolveOutline(pdf: PDFDocumentProxy): Promise<ExtractedPdfOutlineItem[]> {
  let raw: Awaited<ReturnType<PDFDocumentProxy['getOutline']>> | null = null
  try {
    raw = await pdf.getOutline()
  } catch {
    return []
  }
  if (!raw?.length) return []
  const out: ExtractedPdfOutlineItem[] = []
  const walk = async (items: typeof raw, level: number) => {
    for (const item of items ?? []) {
      if (out.length >= 600) return
      const title = cleanStr(item.title)
      let pageNumber: number | null = null
      if (item.dest) {
        try {
          const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest
          if (Array.isArray(dest) && dest[0] != null) {
            const ref = dest[0]
            if (typeof ref === 'number') pageNumber = ref + 1
            else {
              const idx = await pdf.getPageIndex(ref)
              if (Number.isInteger(idx)) pageNumber = idx + 1
            }
          }
        } catch {
          /* skip invalid outline destination */
        }
      }
      if (title && pageNumber !== null && pageNumber >= 1) {
        out.push({ title: title.slice(0, 200), pageNumber, level })
      }
      if (item.items?.length && level < 5) {
        await walk(item.items, level + 1)
      }
    }
  }
  await walk(raw, 0)
  return out
}

export async function inspectPdfDocument(pdf: PDFDocumentProxy): Promise<PdfInspection> {
  const pdfjs = await loadPdfJs()
  const pageCount = pdf.numPages

  let title: string | null = null
  let author: string | null = null
  let language: string | null = null
  try {
    const meta = await pdf.getMetadata()
    const info = (meta?.info ?? {}) as Record<string, unknown>
    title = cleanStr(info.Title)
    author = cleanStr(info.Author)
    language = cleanStr(info.Language)
  } catch {
    /* ignore */
  }

  let viewerDirection: 'L2R' | 'R2L' | null = null
  try {
    const prefs = await pdf.getViewerPreferences()
    const dir = prefs instanceof Map ? prefs.get('Direction') : (prefs as Record<string, unknown> | null)?.Direction
    if (dir === 'R2L' || dir === 'L2R') viewerDirection = dir
  } catch {
    /* ignore */
  }

  let pageLabels: (string | null)[] | null = null
  try {
    pageLabels = await pdf.getPageLabels()
  } catch {
    pageLabels = null
  }
  const hasPageLabels = Array.isArray(pageLabels) && pageLabels.some((l) => Boolean(l))

  let ownerRestricted = false
  try {
    const perms = await pdf.getPermissions()
    if (Array.isArray(perms) && perms.length > 0 && !perms.includes(0x10)) ownerRestricted = true
  } catch {
    /* ignore */
  }

  const outline = await resolveOutline(pdf)
  const sampled = samplePageNumbers(pageCount, 18)
  const sampleSet = new Set(sampled)
  const probes: PdfPageProbe[] = []
  const dimMap = new Map<number, { width: number; height: number }>()

  // Always measure page 1 (cover) and all sampled pages so spread/cover geometry is exact.
  const measureList = pageCount <= 48
    ? Array.from({ length: pageCount }, (_, i) => i + 1)
    : [...new Set([1, ...sampled, pageCount])].sort((a, b) => a - b)

  for (const pNum of measureList) {
    const page = await pdf.getPage(pNum)
    const vp = page.getViewport({ scale: 1 })
    dimMap.set(pNum, { width: vp.width, height: vp.height })

    if (sampleSet.has(pNum)) {
      const textContent = await page.getTextContent()
      let verticalLike = 0
      let itemCount = 0
      const parts: string[] = []
      for (const rawItem of textContent.items) {
        if (!('str' in rawItem) || !rawItem.str.trim()) continue
        itemCount++
        parts.push(rawItem.str)
        const t = rawItem.transform
        const bw = rawItem.width || 0
        const bh = rawItem.height || Math.hypot(t[0] ?? 0, t[1] ?? 0) || 12
        if (Math.abs(t[1] ?? 0) > Math.abs(t[0] ?? 0) * 1.5 || (rawItem.str.trim().length === 1 && bh > bw * 1.15)) {
          verticalLike++
        }
      }
      const ops = await probePageOperators(page, vp.width * vp.height, pdfjs.OPS)
      probes.push({
        pageNumber: pNum,
        width: vp.width,
        height: vp.height,
        text: parts.join(' '),
        invisibleTextRatio: ops.invisibleTextRatio,
        fullPageImageRatio: ops.fullPageImageRatio,
        verticalTextRatio: itemCount > 0 ? verticalLike / itemCount : 0,
      })
    }
    page.cleanup()
  }

  // Fallback dimensions for unmeasured pages in large (>48 page) books use the interior median.
  const interiorDims = [...dimMap.entries()]
    .filter(([p]) => p > 1 && p < pageCount)
    .map(([, d]) => d)
  const fallbackDim =
    interiorDims[Math.floor(interiorDims.length / 2)] ??
    dimMap.get(1) ?? { width: 595, height: 842 }

  const dimensions: PdfPageDimensions[] = Array.from({ length: pageCount }, (_, idx) => {
    const pdfPage = idx + 1
    const d = dimMap.get(pdfPage) ?? fallbackDim
    return {
      pdfPage,
      width: d.width,
      height: d.height,
      printedLabel: pageLabels?.[idx] ?? undefined,
    }
  })

  const profileResult = classifyPdfProfile({
    pageCount,
    probes,
    viewerDirection,
    hasPageLabels,
    ownerRestricted,
  })

  return {
    title,
    author,
    language,
    pageCount,
    outline,
    pageLabels,
    dimensions,
    profileResult,
  }
}

/**
 * Case 1.5 local free reflow builder: extracts geometric text lines directly in the browser
 * so local/offline digital PDFs can also switch into Reflow mode without a server round-trip.
 */
export async function buildLocalPdfReflowDoc(
  pdf: PDFDocumentProxy,
  inspection: PdfInspection,
  onProgress?: (p: number) => void,
): Promise<CanonicalDocV1> {
  const pages: ExtractedPdfPage[] = []
  for (let pNum = 1; pNum <= inspection.pageCount; pNum++) {
    const page = await pdf.getPage(pNum)
    const vp = page.getViewport({ scale: 1 })
    const tc = await page.getTextContent()
    const w = Math.max(1, vp.width)
    const h = Math.max(1, vp.height)

    interface Box { str: string; x: number; y: number; bw: number; bh: number; fontSize: number; bold: boolean; italic: boolean }
    const boxes: Box[] = []
    for (const item of tc.items) {
      if (!('str' in item) || !item.str.trim()) continue
      const t = item.transform
      const fontSize = Math.max(4, Math.hypot(t[0] ?? 0, t[1] ?? 0) || item.height || 12)
      const bh = Math.max(item.height || fontSize, 4)
      const bw = Math.max(item.width || item.str.length * fontSize * 0.5, 1)
      const x = Math.max(0, Math.min(1, (t[4] ?? 0) / w))
      const y = Math.max(0, Math.min(1, 1 - ((t[5] ?? 0) + bh) / h))
      const fontName = String(item.fontName ?? '')
      boxes.push({
        str: item.str,
        x,
        y,
        bw: bw / w,
        bh: bh / h,
        fontSize,
        bold: /bold|black|heavy|semibold|demi/i.test(fontName),
        italic: /italic|oblique/i.test(fontName),
      })
    }

    const sorted = boxes.sort((a, b) => a.y - b.y || a.x - b.x)
    const rows: Box[][] = []
    for (const b of sorted) {
      const tol = Math.max(b.bh * 0.55, 0.008)
      const last = rows[rows.length - 1]
      if (last && Math.abs(last[0]!.y - b.y) <= tol) last.push(b)
      else rows.push([b])
    }
    const lines: ExtractedPdfLine[] = []
    for (const row of rows) {
      row.sort((a, b) => a.x - b.x)
      let text = ''
      for (let i = 0; i < row.length; i++) {
        const cur = row[i]!
        if (i > 0) {
          const prev = row[i - 1]!
          const gap = cur.x - (prev.x + prev.bw)
          if (gap > Math.max(0.003, (prev.fontSize / w) * 0.25) && !text.endsWith(' ') && !cur.str.startsWith(' ')) text += ' '
        }
        text += cur.str
      }
      text = text.replace(/\s+/g, ' ').trim()
      if (!text) continue
      const x0 = Math.min(...row.map((c) => c.x))
      const y0 = Math.min(...row.map((c) => c.y))
      const x1 = Math.max(...row.map((c) => c.x + c.bw))
      const y1 = Math.max(...row.map((c) => c.y + c.bh))
      lines.push({
        text,
        x: x0,
        y: y0,
        w: Math.max(0.005, x1 - x0),
        h: Math.max(0.005, y1 - y0),
        fontSize: row.reduce((s, c) => s + c.fontSize, 0) / row.length,
        bold: row.filter((c) => c.bold).length > row.length / 2,
        italic: row.filter((c) => c.italic).length > row.length / 2,
      })
    }

    pages.push({
      pageNumber: pNum,
      width: vp.width,
      height: vp.height,
      printedLabel: inspection.pageLabels?.[pNum - 1] ?? undefined,
      lines,
    })
    page.cleanup()
    onProgress?.(pNum / inspection.pageCount)
    if (pNum % 12 === 0) await new Promise((r) => setTimeout(r, 0))
  }

  return buildReflowDocFromPdfPages({
    pages,
    outline: inspection.outline,
    title: inspection.title,
    author: inspection.author,
    language: inspection.language,
    pageCount: inspection.pageCount,
    writingMode: inspection.profileResult.meta.writingMode,
    readingDirection: inspection.profileResult.meta.readingDirection,
  })
}
