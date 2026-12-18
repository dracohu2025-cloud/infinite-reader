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

const FULLWIDTH_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef\u2014\u2026]/
const CJK_QUOTE_RE = /[\u2018\u2019\u201c\u201d]/

function charVisualWeight(ch: string): number {
  if (CJK_RE.test(ch)) return 1.0
  if (FULLWIDTH_PUNCT_RE.test(ch)) return 0.95
  if (CJK_QUOTE_RE.test(ch)) return 0.7
  if (/\s/.test(ch)) return 0.35
  return 0.55
}

function textVisualWeight(s: string): number {
  let w = 0
  for (const ch of s) w += charVisualWeight(ch)
  return w
}

/** Pixel surface abstraction so ink-projection line detection works on both browser Canvas and pure Node tests. */
export interface OcrOverlaySurface {
  width: number
  height: number
  /** Pixels per logical page coordinate unit (canvas.width / pageW). */
  scale: number
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray; width: number; height: number } | null
}

export function canvasToOverlaySurface(canvas: HTMLCanvasElement, scale: number): OcrOverlaySurface | null {
  const ctx = canvas.getContext('2d')
  if (!ctx || canvas.width < 4 || canvas.height < 4 || scale <= 0) return null
  return {
    width: canvas.width,
    height: canvas.height,
    scale,
    getImageData(sx, sy, sw, sh) {
      try {
        return ctx.getImageData(sx, sy, sw, sh)
      } catch {
        return null
      }
    },
  }
}

export interface DetectedInkLine {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Detect exact printed text-line ink bands `[x, y, w, h]` inside an OCR block's `sourceBbox`
 * directly from the rendered PDF page pixels via 1D horizontal ink-density projection.
 * Automatically captures true line count, exact glyph top/bottom, first-line CJK indents, and short final lines.
 */
export function detectCanvasInkLines(
  surface: OcrOverlaySurface,
  x: number,
  y: number,
  w: number,
  h: number,
): DetectedInkLine[] {
  const s = surface.scale
  const padPx = Math.max(1, Math.round(2 * s))
  const px0 = Math.max(0, Math.floor(x * s) - padPx)
  const py0 = Math.max(0, Math.floor(y * s) - padPx)
  const px1 = Math.min(surface.width, Math.ceil((x + w) * s) + padPx)
  const py1 = Math.min(surface.height, Math.ceil((y + h) * s) + padPx)
  const pw = px1 - px0
  const ph = py1 - py0
  if (pw < 8 || ph < 6) return []

  const img = surface.getImageData(px0, py0, pw, ph)
  if (!img || img.width < 8 || img.height < 6) return []
  const data = img.data

  // 1. Estimate local paper background luminance (85th percentile) and ink darkness (1st percentile)
  //    using odd strides so sampling cannot alias with regular glyph/halftone spacing.
  const lumSamples: number[] = []
  const sampleStepX = Math.max(1, Math.floor(pw / 44) | 1)
  const sampleStepY = Math.max(1, Math.floor(ph / 44) | 1)
  for (let r = 0; r < ph; r += sampleStepY) {
    const rowOff = r * pw * 4
    for (let c = 0; c < pw; c += sampleStepX) {
      const idx = rowOff + c * 4
      lumSamples.push(0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]!)
    }
  }
  if (lumSamples.length === 0) return []
  lumSamples.sort((a, b) => a - b)
  const paperWhite = lumSamples[Math.floor(lumSamples.length * 0.85)] ?? 245
  const darkLow = lumSamples[Math.floor(lumSamples.length * 0.01)] ?? 0
  if (paperWhite - darkLow < 18) return []
  const inkThresh = Math.min(paperWhite - 24, paperWhite * 0.86)

  // 2. Horizontal row ink density profile.
  const stepX = Math.max(1, Math.floor(pw / 260))
  const sampledCols = Math.ceil(pw / stepX)
  const rowActiveThresh = Math.max(2, Math.ceil(sampledCols * 0.01))
  const rowInk = new Uint16Array(ph)

  for (let r = 0; r < ph; r++) {
    const rowOff = r * pw * 4
    let count = 0
    for (let c = 0; c < pw; c += stepX) {
      const idx = rowOff + c * 4
      const lum = 0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]!
      if (lum < inkThresh) count++
    }
    rowInk[r] = count
  }

  // 3. Extract contiguous vertical ink runs.
  interface RowRun {
    r0: number
    r1: number
  }
  const rawRuns: RowRun[] = []
  let inRun = false
  let runStart = 0
  for (let r = 0; r < ph; r++) {
    const active = rowInk[r]! >= rowActiveThresh
    if (active && !inRun) {
      inRun = true
      runStart = r
    } else if (!active && inRun) {
      inRun = false
      rawRuns.push({ r0: runStart, r1: r })
    }
  }
  if (inRun) rawRuns.push({ r0: runStart, r1: ph })
  if (rawRuns.length === 0) return []

  // 4. Merge split intra-glyph strokes (e.g., top radicals, accents, or faint thin horizontal strokes).
  const substantialHeights = rawRuns.map((r) => r.r1 - r.r0).filter((rh) => rh >= Math.max(3, 3.5 * s))
  substantialHeights.sort((a, b) => a - b)
  const medRunH = substantialHeights.length > 0
    ? substantialHeights[Math.floor(substantialHeights.length * 0.5)]!
    : Math.max(6, 10 * s)

  const maxIntraGap = Math.max(2, Math.min(medRunH * 0.34, 4.5 * s))
  const merged: RowRun[] = []
  for (const run of rawRuns) {
    const prev = merged[merged.length - 1]
    if (prev && run.r0 - prev.r1 <= maxIntraGap) {
      prev.r1 = run.r1
    } else {
      merged.push({ ...run })
    }
  }

  // Drop tiny noise specks (dust / scan artifacts) when real lines exist.
  const minLinePx = Math.max(3, Math.min(medRunH * 0.4, 5 * s))
  const cleanRuns = merged.filter((r) => r.r1 - r.r0 >= minLinePx)
  const finalRuns = cleanRuns.length > 0 ? cleanRuns : merged

  // 5. Measure exact horizontal ink bounds [cLeft, cRight] for each detected line band.
  const lines: DetectedInkLine[] = []
  const padXLog = 1.5
  const padYLog = 0.6
  for (const run of finalRuns) {
    let cLeft = pw
    let cRight = 0
    for (let r = run.r0; r < run.r1; r++) {
      const rowOff = r * pw * 4
      for (let c = 0; c < cLeft; c++) {
        const idx = rowOff + c * 4
        if (0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]! < inkThresh) {
          cLeft = c
          break
        }
      }
      for (let c = pw - 1; c > cRight; c--) {
        const idx = rowOff + c * 4
        if (0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]! < inkThresh) {
          cRight = c + 1
          break
        }
      }
    }
    const lx0 = cRight > cLeft ? Math.max(x, (px0 + cLeft) / s - padXLog) : x
    const lx1 = cRight > cLeft ? Math.min(x + w, (px0 + cRight) / s + padXLog) : x + w
    const ly0 = Math.max(y - 1, (py0 + run.r0) / s - padYLog)
    const ly1 = Math.min(y + h + 1, (py0 + run.r1) / s + padYLog)
    lines.push({
      x: lx0,
      y: ly0,
      w: Math.max(8, lx1 - lx0),
      h: Math.max(6, ly1 - ly0),
    })
  }
  return lines
}

/**
 * Split a block's text into `lineCapacities.length` lines weighted proportionally to each line's
 * horizontal ink width (handles first-line indents & short final lines without breaking inside Latin words).
 */
function splitIntoWeightedLines(text: string, lineCapacities: readonly number[]): string[] {
  const clean = text.replace(/\r\n?/g, '\n').trim()
  const targetLines = lineCapacities.length
  if (!clean) return []
  const explicit = clean.split('\n').map((l) => l.trim()).filter(Boolean)
  if (explicit.length >= targetLines || targetLines <= 1) return explicit

  const atoms: string[] = []
  const re = /[A-Za-z0-9_'-]+|\s+|./gu
  for (const m of clean.matchAll(re)) atoms.push(m[0]!)

  const totalW = textVisualWeight(clean)
  const capSum = lineCapacities.reduce((acc, c) => acc + Math.max(0.1, c), 0)
  const targets = lineCapacities.map((c) => (Math.max(0.1, c) / Math.max(0.1, capSum)) * totalW)

  const lines: string[] = []
  let cur = ''
  let curW = 0

  for (const atom of atoms) {
    const aw = textVisualWeight(atom)
    const targetW = targets[lines.length] ?? (totalW / targetLines)
    // Break when adding the next atom moves further from this line's target width than breaking now.
    const overIfAdd = curW + aw - targetW
    const underIfBreak = targetW - curW
    if (cur && lines.length < targetLines - 1 && overIfAdd > 0 && overIfAdd >= underIfBreak * 0.85) {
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

function medianOf(nums: number[]): number | null {
  if (nums.length === 0) return null
  const sorted = [...nums].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

/**
 * Calibrate typical single-line glyph height & line pitch from single-line blocks on the same page
 * so multi-line paragraph estimation is accurate even without canvas pixel projection.
 */
function calibratePageLineMetrics(
  blocks: readonly CanonicalBlock[],
  crop: readonly [number, number, number, number],
  fit: PdfFitRect,
): { glyphH: number | null; pitch: number | null } {
  const [cx0, cy0, cx1, cy1] = crop
  const cropSpanX = Math.max(0.001, cx1 - cx0)
  const cropSpanY = Math.max(0.001, cy1 - cy0)

  const singleLines: { y0: number; h: number }[] = []
  for (const blk of blocks) {
    if (blk.kind !== 'p' && blk.kind !== 'quote' && blk.kind !== 'li') continue
    if (!blk.sourceBbox || !blk.text.trim()) continue
    const [bx0, by0, bx1, by1] = blk.sourceBbox
    const midX = (bx0 + bx1) * 0.5
    const midY = (by0 + by1) * 0.5
    if (midX < cx0 || midX > cx1 || midY < cy0 || midY > cy1) continue
    const bw = ((bx1 - bx0) / cropSpanX) * fit.dw
    const bh = ((by1 - by0) / cropSpanY) * fit.dh
    const weight = textVisualWeight(blk.text.trim())
    // Single-line candidate: aspect is wide/shallow and text fits comfortably in 1 line.
    if (bh >= 7 && bh <= 30 && bw > bh * 2 && weight <= (bw / Math.max(6, bh * 0.72)) * 1.35) {
      singleLines.push({ y0: fit.dy + ((by0 - cy0) / cropSpanY) * fit.dh, h: bh })
    }
  }
  if (singleLines.length === 0) return { glyphH: null, pitch: null }

  const glyphH = medianOf(singleLines.map((s) => s.h))
  singleLines.sort((a, b) => a.y0 - b.y0)
  const pitches: number[] = []
  if (glyphH !== null) {
    for (let i = 1; i < singleLines.length; i++) {
      const dy = singleLines[i]!.y0 - singleLines[i - 1]!.y0
      if (dy >= glyphH * 1.08 && dy <= glyphH * 2.1) pitches.push(dy)
    }
  }
  return { glyphH, pitch: medianOf(pitches) }
}

/**
 * Synthesize a selectable, highlightable transparent text overlay directly from OCR `sourceBbox`
 * blocks (e.g. DeepSeek OCR `<｜box｜>` coordinates) so scanned PDFs support full selection,
 * highlights, underlines, judou, and margin notes right on the original 3D scanned page.
 *
 * When `surface` (the rendered PDF page canvas) is provided, horizontal ink-density projection
 * locks every synthesized line onto the exact printed ink rows & horizontal bounds (including
 * CJK first-line indents and short final lines). Without a surface, falls back to page-calibrated
 * ink-bounded line geometry.
 */
export function buildOcrPageOverlay(
  blocks: readonly CanonicalBlock[],
  spec: LogicalPageSpec,
  viewportW: number,
  viewportH: number,
  pageW: number,
  pageH: number,
  links: PdfPageLink[] = [],
  surface?: OcrOverlaySurface | null,
): NormalizedPdfPageContent {
  const fit = computePdfFitRect(viewportW, viewportH, spec.crop, pageW, pageH)
  const [cx0, cy0, cx1, cy1] = spec.crop
  const cropSpanX = Math.max(0.001, cx1 - cx0)
  const cropSpanY = Math.max(0.001, cy1 - cy0)
  const pageMetrics = calibratePageLineMetrics(blocks, spec.crop, fit)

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
    const cjkChars = (cleanText.match(/[\u2e80-\u9fff\uac00-\ud7ff]/g) ?? []).length
    const isCjkBlock = cjkChars / Math.max(1, cleanText.length) >= 0.35

    // 1. Prefer exact pixel-locked ink lines from the rendered PDF canvas when available.
    let lineBoxes: DetectedInkLine[] = []
    if (surface) {
      const detected = detectCanvasInkLines(surface, x, y, w, h)
      // Guard against inverted/solid-dark boxes that collapse a big paragraph into 1 giant band.
      const collapsedBigBlock = detected.length === 1 && h > w * 0.16 && totalWeight > 70
      if (detected.length > 0 && !collapsedBigBlock) {
        lineBoxes = detected
      }
    }

    // 2. Fallback: ink-bounded geometric estimation calibrated by page single-line metrics.
    if (lineBoxes.length === 0) {
      let estLines: number
      if (isHeading && h <= w * 0.22) {
        estLines = 1
      } else if (pageMetrics.glyphH && pageMetrics.pitch && h > pageMetrics.glyphH * 1.4) {
        estLines = Math.max(
          2,
          Math.min(Math.ceil(totalWeight / 2), Math.round((h - pageMetrics.glyphH) / pageMetrics.pitch) + 1),
        )
      } else {
        const leadingRatio = isCjkBlock ? 1.44 : 1.32
        const approxFont = Math.max(8, Math.min(26, Math.sqrt((w * h) / (totalWeight * leadingRatio))))
        estLines = Math.max(
          1,
          Math.min(Math.ceil(totalWeight / 2), Math.round((h - approxFont) / (approxFont * leadingRatio)) + 1),
        )
      }

      const leadingRatio = pageMetrics.glyphH && pageMetrics.pitch
        ? Math.max(1.15, Math.min(1.85, pageMetrics.pitch / pageMetrics.glyphH))
        : isCjkBlock
          ? 1.44
          : 1.32
      // Tight ink bbox [y, y+h] spans (N-1)*pitch + glyphH so Line 0 sits flush at y and Line N-1 flush at y+h.
      const glyphH = estLines === 1 ? h : Math.max(7, h / ((estLines - 1) * leadingRatio + 1))
      const pitch = estLines === 1 ? h : (h - glyphH) / Math.max(1, estLines - 1)

      const indentFirst = isCjkBlock && blk.kind === 'p' && estLines >= 3 ? Math.min(w * 0.14, glyphH * 2) : 0
      for (let li = 0; li < estLines; li++) {
        const lx = li === 0 ? x + indentFirst : x
        const lw = li === 0 ? Math.max(12, w - indentFirst) : w
        lineBoxes.push({ x: lx, y: y + li * pitch, w: lw, h: glyphH })
      }
    }

    // 3. Distribute block text proportionally to each line's horizontal ink width.
    const capacities = lineBoxes.map((b, li) => {
      // In geometric fallback (no canvas), leave mild slack for a typical shorter last paragraph line.
      if (!surface && lineBoxes.length >= 3 && li === lineBoxes.length - 1) return b.w * 0.85
      return b.w
    })
    const wrapped = splitIntoWeightedLines(cleanText, capacities)
    if (wrapped.length === 0) continue

    // If explicit newlines produced more lines than detected boxes, fall back to uniform ink-bounded boxes.
    const boxes: DetectedInkLine[] = wrapped.length === lineBoxes.length
      ? lineBoxes
      : (() => {
          const n = wrapped.length
          const lr = isCjkBlock ? 1.44 : 1.32
          const gh = n === 1 ? h : Math.max(7, h / ((n - 1) * lr + 1))
          const pt = n === 1 ? h : (h - gh) / Math.max(1, n - 1)
          return Array.from({ length: n }, (_, li) => ({ x, y: y + li * pt, w, h: gh }))
        })()

    const maxLineWeight = Math.max(...wrapped.map((l) => Math.max(0.5, textVisualWeight(l))))

    for (let li = 0; li < wrapped.length; li++) {
      const lineStr = wrapped[li]!
      const tokens = tokenizeOcrLine(lineStr)
      if (tokens.length === 0) continue
      const box = boxes[li]!

      const fontSize = Math.max(7, Math.min(28, box.h * 0.88))
      const font = makeFont(fontSize, isHeading, blk.kind === 'math')

      const lineWeight = Math.max(0.5, textVisualWeight(lineStr))
      // When boxes come from pixel projection, box.w ALREADY equals the exact printed ink width;
      // only shrink the last line heuristically in non-canvas fallback mode.
      const fillRatio = !surface && wrapped.length > 1 && li === wrapped.length - 1
        ? Math.max(0.25, Math.min(1, lineWeight / maxLineWeight))
        : 1
      const usableW = box.w * fillRatio
      const totalTokenW = tokens.reduce((acc, tk) => acc + Math.max(0.4, textVisualWeight(tk.text)) + (tk.space ? 0.35 : 0), 0)

      let curX = box.x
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
        // Ink-bounded glyph box: baseline at 0.76*h with fontSize=0.88*h puts markBand squarely on [box.y, box.y+box.h].
        lines.push({
          y: box.y,
          h: box.h,
          baseline: box.h * 0.76,
          words,
        })
        text += '\n'
        offset += 1
      }
    }
  }

  return { lines, links, text: text.trimEnd(), fit }
}
