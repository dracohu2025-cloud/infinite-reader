import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { CanonicalBlock } from '../../../../shared/canonicalDoc'
import type { LogicalPageSpec } from '../../../../shared/pdfLayout'
import type { WritingMode } from '../../../../shared/pdfProfile'
import type { Line, Word } from '../layout'

export interface PdfFitRect {
  /** Top-left offset inside the target canvas (pageW x pageH) */
  dx: number
  dy: number
  /** Rendered cropped page dimensions inside the target canvas */
  dw: number
  dh: number
  /** Scale factor from PDF points (scale=1) to canvas logical pixels */
  scale: number
  /** Top-left origin of the crop box in scale=1 PDF viewport pixels */
  cropX: number
  cropY: number
  cropW: number
  cropH: number
}

export interface PdfPageLink {
  x: number
  y: number
  w: number
  h: number
  /** 1-based physical PDF page number for internal cross-reference links */
  targetPdfPage?: number
  /** External HTTP(S) URL */
  url?: string
}

export interface NormalizedPdfPageContent {
  lines: Line[]
  links: PdfPageLink[]
  text: string
  fit: PdfFitRect
}

/**
 * Compute how a cropped logical PDF page fits inside a logical book canvas (pageW x pageH).
 * Keeps mixed-orientation pages cleanly letterboxed while filling normal pages edge-to-edge.
 */
export function computePdfFitRect(
  viewportW: number,
  viewportH: number,
  crop: [number, number, number, number],
  pageW: number,
  pageH: number,
): PdfFitRect {
  const cropX = crop[0] * viewportW
  const cropY = crop[1] * viewportH
  const cropW = Math.max(1, (crop[2] - crop[0]) * viewportW)
  const cropH = Math.max(1, (crop[3] - crop[1]) * viewportH)
  const scale = Math.min(pageW / cropW, pageH / cropH)
  const dw = cropW * scale
  const dh = cropH * scale
  const dx = (pageW - dw) / 2
  const dy = (pageH - dh) / 2
  return { dx, dy, dw, dh, scale, cropX, cropY, cropW, cropH }
}

interface ProjectedItem {
  str: string
  x: number
  y: number
  w: number
  h: number
  fontSize: number
  bold: boolean
  italic: boolean
}

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7ff]/

function needsSpaceBetween(a: ProjectedItem, b: ProjectedItem): boolean {
  if (!a.str || !b.str) return false
  if (/\s$/.test(a.str) || /^\s/.test(b.str)) return false
  const gap = b.x - (a.x + a.w)
  if (gap <= Math.max(1.5, a.fontSize * 0.2)) return false
  const last = a.str[a.str.length - 1]!
  const first = b.str[0]!
  if (CJK_RE.test(last) && CJK_RE.test(first)) return gap > a.fontSize * 0.65
  return true
}

/**
 * Recursive XY-Cut column detection: if a vertical gap cleanly separates left and right blocks
 * across multiple lines (typical 2-column academic papers), sort left column before right column.
 */
function orderHorizontalColumns(items: ProjectedItem[], fit: PdfFitRect, depth = 0): ProjectedItem[][] {
  if (items.length < 10 || depth >= 2) return [items]
  const minX = fit.dx
  const maxX = fit.dx + fit.dw
  const span = maxX - minX
  if (span < 120) return [items]

  // Probe candidate vertical gutter positions in the middle 30%..70% band
  let bestSplit = -1
  let bestScore = -1
  const steps = 16
  for (let s = 5; s <= 11; s++) {
    const cx = minX + (span * s) / steps
    const halfBand = Math.max(4, span * 0.015)
    let left = 0
    let right = 0
    let cross = 0
    for (const it of items) {
      if (it.x + it.w <= cx + halfBand) left++
      else if (it.x >= cx - halfBand) right++
      else cross++
    }
    if (left >= 5 && right >= 5 && cross <= Math.max(2, Math.floor(items.length * 0.06))) {
      const balance = Math.min(left, right) / Math.max(left, right)
      const score = balance * 10 - cross * 3
      if (score > bestScore) {
        bestScore = score
        bestSplit = cx
      }
    }
  }

  if (bestSplit < 0) return [items]

  const halfBand = Math.max(4, span * 0.015)
  const headerSpan: ProjectedItem[] = []
  const footerSpan: ProjectedItem[] = []
  const leftItems: ProjectedItem[] = []
  const rightItems: ProjectedItem[] = []
  const midY = fit.dy + fit.dh * 0.35

  for (const it of items) {
    if (it.x + it.w <= bestSplit + halfBand) leftItems.push(it)
    else if (it.x >= bestSplit - halfBand) rightItems.push(it)
    else if (it.y < midY) headerSpan.push(it)
    else footerSpan.push(it)
  }

  const out: ProjectedItem[][] = []
  if (headerSpan.length) out.push(headerSpan)
  out.push(...orderHorizontalColumns(leftItems, { ...fit, dw: bestSplit - fit.dx }, depth + 1))
  out.push(...orderHorizontalColumns(rightItems, { ...fit, dx: bestSplit, dw: fit.dx + fit.dw - bestSplit }, depth + 1))
  if (footerSpan.length) out.push(footerSpan)
  return out
}

function makeFont(fontSize: number, bold: boolean, italic: boolean): string {
  const weight = bold ? 650 : 440
  const size = Math.max(6, Math.round(fontSize * 10) / 10)
  return `${italic ? 'italic ' : ''}${weight} ${size}px sans-serif`
}

/**
 * Convert a PDFPageProxy + LogicalPageSpec into reading-order `Line[]` & `Word[]` in page coordinates
 * (origin = top-left of page canvas, matching fixed-layout `contentOrigin = { x: 0, y: 0 }`).
 */
export async function extractPdfPageOverlay(
  pdf: PDFDocumentProxy,
  page: PDFPageProxy,
  spec: LogicalPageSpec,
  pageW: number,
  pageH: number,
  writingMode: WritingMode,
): Promise<NormalizedPdfPageContent> {
  const vp = page.getViewport({ scale: 1 })
  const fit = computePdfFitRect(vp.width, vp.height, spec.crop, pageW, pageH)

  const [textContent, rawAnnotations] = await Promise.all([
    page.getTextContent(),
    page.getAnnotations({ intent: 'display' }).catch(() => [] as any[]),
  ])

  const projected: ProjectedItem[] = []
  const padX = fit.cropW * 0.01
  const padY = fit.cropH * 0.01

  for (const raw of textContent.items) {
    if (!('str' in raw) || !raw.str) continue
    const str = raw.str
    if (!str.trim()) continue
    const t = raw.transform
    // Multiply viewport transform with text item transform: pdfjs viewport converts PDF user space -> top-left viewport px
    const [a, b, c, d, tx, ty] = vp.transform
    const m0 = a * t[0] + c * t[1]
    const m1 = b * t[0] + d * t[1]
    const m4 = a * t[4] + c * t[5] + tx
    const m5 = b * t[4] + d * t[5] + ty

    const fontPt = Math.max(4, Math.hypot(m0, m1) || raw.height || 12)
    const itemW = Math.max(raw.width || str.length * fontPt * 0.5, fontPt * 0.35)
    const itemH = Math.max(raw.height || fontPt, fontPt * 0.8)

    // Top-left box in scale=1 viewport coordinates
    const vx = m4
    const vy = m5 - itemH * 0.85

    // Filter to items whose center lies inside this logical page's crop box
    const cx = vx + itemW * 0.5
    const cy = vy + itemH * 0.5
    if (
      cx < fit.cropX - padX ||
      cx > fit.cropX + fit.cropW + padX ||
      cy < fit.cropY - padY ||
      cy > fit.cropY + fit.cropH + padY
    ) {
      continue
    }

    const fontName = String(raw.fontName ?? '')
    projected.push({
      str,
      x: fit.dx + (vx - fit.cropX) * fit.scale,
      y: fit.dy + (vy - fit.cropY) * fit.scale,
      w: Math.max(2, itemW * fit.scale),
      h: Math.max(4, itemH * fit.scale),
      fontSize: Math.max(6, fontPt * fit.scale),
      bold: /bold|black|heavy|semibold|demi/i.test(fontName),
      italic: /italic|oblique/i.test(fontName),
    })
  }

  const lines: Line[] = []
  let text = ''
  let offset = 0

  if (writingMode === 'vertical_rl' && projected.length > 0) {
    // Cluster into vertical columns sorted Right -> Left, glyphs Top -> Bottom.
    const sorted = [...projected].sort((a, b) => b.x - a.x || a.y - b.y)
    const cols: ProjectedItem[][] = []
    for (const item of sorted) {
      const col = cols.find((c) => Math.abs(c[0]!.x - item.x) <= Math.max(item.w * 0.85, item.fontSize * 0.75))
      if (col) col.push(item)
      else cols.push([item])
    }
    cols.sort((a, b) => b[0]!.x - a[0]!.x)

    for (const col of cols) {
      col.sort((a, b) => a.y - b.y)
      for (const item of col) {
        const s = offset
        const e = s + item.str.length
        const word: Word = {
          text: item.str,
          x: item.x,
          w: item.w,
          font: makeFont(item.fontSize, item.bold, item.italic),
          s,
          e,
          space: false,
          size: item.fontSize,
          fixedWidth: true,
        }
        lines.push({
          y: item.y,
          h: item.h,
          baseline: item.h * 0.82,
          words: [word],
        })
        text += item.str
        offset = e
      }
      text += '\n'
      offset += 1
    }
  } else {
    // Horizontal (single or multi-column)
    const columnGroups = orderHorizontalColumns(projected, fit)
    for (const group of columnGroups) {
      const sorted = [...group].sort((a, b) => a.y - b.y || a.x - b.x)
      const rows: ProjectedItem[][] = []
      for (const item of sorted) {
        const tol = Math.max(item.h * 0.5, 3)
        const last = rows[rows.length - 1]
        if (last && Math.abs(last[0]!.y - item.y) <= tol) {
          last.push(item)
        } else {
          rows.push([item])
        }
      }

      for (const row of rows) {
        row.sort((a, b) => a.x - b.x)
        const yTop = Math.min(...row.map((r) => r.y))
        const yBot = Math.max(...row.map((r) => r.y + r.h))
        const lineH = Math.max(6, yBot - yTop)
        const words: Word[] = []

        for (let i = 0; i < row.length; i++) {
          const item = row[i]!
          const next = row[i + 1]
          const addSpace = Boolean(next && needsSpaceBetween(item, next))
          const cleanText = item.str
          const s = offset
          const e = s + cleanText.length
          words.push({
            text: cleanText,
            x: item.x,
            w: item.w,
            font: makeFont(item.fontSize, item.bold, item.italic),
            s,
            e,
            space: addSpace,
            size: item.fontSize,
            fixedWidth: true,
          })
          text += addSpace ? cleanText + ' ' : cleanText
          offset = e + (addSpace ? 1 : 0)
        }
        if (words.length > 0) {
          lines.push({
            y: yTop,
            h: lineH,
            baseline: lineH * 0.82,
            words,
          })
          text += '\n'
          offset += 1
        }
      }
    }
  }

  // Extract clickable PDF Link annotations (internal page jumps + safe external URLs)
  const links: PdfPageLink[] = []
  for (const ann of rawAnnotations ?? []) {
    if (ann?.subtype !== 'Link' || !Array.isArray(ann.rect) || ann.rect.length < 4) continue
    const [rx0, ry0] = vp.convertToViewportPoint(ann.rect[0], ann.rect[1]) as [number, number]
    const [rx1, ry1] = vp.convertToViewportPoint(ann.rect[2], ann.rect[3]) as [number, number]
    const vx0 = Math.min(rx0, rx1)
    const vx1 = Math.max(rx0, rx1)
    const vy0 = Math.min(ry0, ry1)
    const vy1 = Math.max(ry0, ry1)
    const cx = (vx0 + vx1) * 0.5
    const cy = (vy0 + vy1) * 0.5
    if (cx < fit.cropX || cx > fit.cropX + fit.cropW || cy < fit.cropY || cy > fit.cropY + fit.cropH) continue

    const x = fit.dx + (vx0 - fit.cropX) * fit.scale
    const y = fit.dy + (vy0 - fit.cropY) * fit.scale
    const w = Math.max(6, (vx1 - vx0) * fit.scale)
    const h = Math.max(6, (vy1 - vy0) * fit.scale)

    if (ann.dest) {
      try {
        const dest = typeof ann.dest === 'string' ? await pdf.getDestination(ann.dest) : ann.dest
        if (Array.isArray(dest) && dest[0] != null) {
          const ref = dest[0]
          const pageIdx = typeof ref === 'number' ? ref : await pdf.getPageIndex(ref)
          if (Number.isInteger(pageIdx) && pageIdx >= 0) {
            links.push({ x, y, w, h, targetPdfPage: pageIdx + 1 })
          }
        }
      } catch {
        /* ignore unresolvable internal link */
      }
    } else if (typeof ann.url === 'string' && /^https?:\/\//i.test(ann.url)) {
      links.push({ x, y, w, h, url: ann.url })
    }
  }

  return { lines, links, text: text.trimEnd(), fit }
}

function charVisualWeight(ch: string): number {
  if (CJK_RE.test(ch)) return 1.0
  if (/\s/.test(ch)) return 0.35
  return 0.55
}

function textVisualWeight(s: string): number {
  let w = 0
  for (const ch of s) w += charVisualWeight(ch)
  return w
}

/** Split a block's text into `targetLines` visually balanced lines without breaking inside Latin words. */
function splitIntoBalancedLines(text: string, targetLines: number): string[] {
  const clean = text.replace(/\r\n?/g, '\n').trim()
  if (!clean) return []
  const explicit = clean.split('\n').map((l) => l.trim()).filter(Boolean)
  if (explicit.length >= targetLines || targetLines <= 1) return explicit

  // Tokenize into indivisible atoms (Latin words or individual CJK chars/punctuation)
  const atoms: string[] = []
  const re = /[A-Za-z0-9_'-]+|\s+|./gu
  for (const m of clean.matchAll(re)) atoms.push(m[0]!)

  const totalW = textVisualWeight(clean)
  const perLine = totalW / targetLines
  const lines: string[] = []
  let cur = ''
  let curW = 0

  for (const atom of atoms) {
    const aw = textVisualWeight(atom)
    if (cur && curW + aw > perLine * 1.08 && lines.length < targetLines - 1) {
      lines.push(cur.trim())
      cur = atom.trimStart()
      curW = textVisualWeight(cur)
    } else {
      cur += atom
      curW += aw
    }
  }
  if (cur.trim()) lines.push(cur.trim())
  return lines.length > 0 ? lines : [clean]
}

/** Split one OCR line into selectable Word spans proportionally distributed across `[x, x + lineW]`. */
function tokenizeOcrLine(lineText: string): { text: string; space: boolean }[] {
  const out: { text: string; space: boolean }[] = []
  let i = 0
  while (i < lineText.length) {
    if (/\s/.test(lineText[i]!)) {
      i++
      continue
    }
    const start = i
    if (CJK_RE.test(lineText[i]!)) {
      // Group 2 CJK chars per span for fine-grained selection without excessive DOM nodes
      let count = 0
      while (i < lineText.length && !/\s/.test(lineText[i]!) && CJK_RE.test(lineText[i]!) && count < 2) {
        i++
        count++
      }
    } else {
      while (i < lineText.length && !/\s/.test(lineText[i]!) && !CJK_RE.test(lineText[i]!)) {
        i++
      }
    }
    const token = lineText.slice(start, i)
    let hasSpace = false
    while (i < lineText.length && /\s/.test(lineText[i]!)) {
      hasSpace = true
      i++
    }
    if (token) out.push({ text: token, space: hasSpace })
  }
  return out
}

/**
 * Synthesize a selectable, highlightable transparent text overlay directly from OCR `sourceBbox`
 * blocks (e.g. DeepSeek OCR `<｜box｜>` coordinates) so scanned PDFs support full selection,
 * highlights, underlines, judou, and margin notes right on the original 3D scanned page.
 */
export function buildOcrPageOverlay(
  blocks: readonly CanonicalBlock[],
  spec: LogicalPageSpec,
  viewportW: number,
  viewportH: number,
  pageW: number,
  pageH: number,
  links: PdfPageLink[] = [],
): NormalizedPdfPageContent {
  const fit = computePdfFitRect(viewportW, viewportH, spec.crop, pageW, pageH)
  const [cx0, cy0, cx1, cy1] = spec.crop
  const cropSpanX = Math.max(0.001, cx1 - cx0)
  const cropSpanY = Math.max(0.001, cy1 - cy0)

  const lines: Line[] = []
  let text = ''
  let offset = 0

  for (const blk of blocks) {
    if (blk.kind === 'img' || blk.kind === 'hr' || !blk.text.trim() || !blk.sourceBbox) continue
    const [bx0, by0, bx1, by1] = blk.sourceBbox
    const midX = (bx0 + bx1) * 0.5
    const midY = (by0 + by1) * 0.5
    if (midX < cx0 || midX > cx1 || midY < cy0 || midY > cy1) continue

    const ux0 = Math.max(0, Math.min(1, (bx0 - cx0) / cropSpanX))
    const uy0 = Math.max(0, Math.min(1, (by0 - cy0) / cropSpanY))
    const ux1 = Math.max(0, Math.min(1, (bx1 - cx0) / cropSpanX))
    const uy1 = Math.max(0, Math.min(1, (by1 - cy0) / cropSpanY))
    const x = fit.dx + ux0 * fit.dw
    const y = fit.dy + uy0 * fit.dh
    const w = Math.max(12, (ux1 - ux0) * fit.dw)
    const h = Math.max(10, (uy1 - uy0) * fit.dh)

    const cleanText = blk.text.trim()
    const totalWeight = Math.max(1, textVisualWeight(cleanText))
    const isHeading = blk.kind === 'h1' || blk.kind === 'h2' || blk.kind === 'h3'
    const approxFont = Math.max(8, Math.min(26, Math.sqrt((w * h) / (totalWeight * 1.38))))
    const estLines = isHeading && h <= w * 0.22
      ? 1
      : Math.max(1, Math.min(Math.ceil(totalWeight / 2), Math.round(h / (approxFont * 1.42))))

    const wrapped = splitIntoBalancedLines(cleanText, estLines)
    if (wrapped.length === 0) continue

    const lineH = Math.max(8, h / wrapped.length)
    const fontSize = Math.max(7, Math.min(28, lineH * 0.72))
    const font = makeFont(fontSize, isHeading, blk.kind === 'math')
    const maxLineWeight = Math.max(...wrapped.map((l) => Math.max(0.5, textVisualWeight(l))))

    for (let li = 0; li < wrapped.length; li++) {
      const lineStr = wrapped[li]!
      const tokens = tokenizeOcrLine(lineStr)
      if (tokens.length === 0) continue

      const lineWeight = Math.max(0.5, textVisualWeight(lineStr))
      // Last line of a multi-line paragraph is often shorter than full column width.
      const fillRatio = wrapped.length > 1 && li === wrapped.length - 1
        ? Math.max(0.25, Math.min(1, lineWeight / maxLineWeight))
        : 1
      const usableW = w * fillRatio
      const totalTokenW = tokens.reduce((acc, tk) => acc + Math.max(0.4, textVisualWeight(tk.text)) + (tk.space ? 0.35 : 0), 0)

      let curX = x
      const words: Word[] = []
      for (let ti = 0; ti < tokens.length; ti++) {
        const tk = tokens[ti]!
        const tw = Math.max(0.4, textVisualWeight(tk.text))
        const spw = tk.space ? 0.35 : 0
        const pxW = Math.max(2, (tw / Math.max(0.4, totalTokenW)) * usableW)
        const pxAdvance = ((tw + spw) / Math.max(0.4, totalTokenW)) * usableW
        const s = offset
        const e = s + tk.text.length
        words.push({
          text: tk.text,
          x: curX,
          w: pxW,
          font,
          s,
          e,
          space: tk.space,
          size: fontSize,
          fixedWidth: true,
        })
        text += tk.space ? tk.text + ' ' : tk.text
        offset = e + (tk.space ? 1 : 0)
        curX += pxAdvance
      }

      if (words.length > 0) {
        lines.push({
          y: y + li * lineH,
          h: lineH,
          baseline: lineH * 0.82,
          words,
        })
        text += '\n'
        offset += 1
      }
    }
  }

  return { lines, links, text: text.trimEnd(), fit }
}
