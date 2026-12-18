import type { PageSplitMode, ReadingDirection, SpreadParity } from './pdfProfile'

export interface PdfPageDimensions {
  /** 1-based physical PDF page number */
  pdfPage: number
  width: number
  height: number
  printedLabel?: string
}

export type LogicalPageKind = 'full' | 'split_left' | 'split_right' | 'strip_slice'

export interface LogicalPageSpec {
  /** 0-based reading index */
  logicalIndex: number
  /** 1-based physical PDF page number */
  pdfPage: number
  /** Normalized crop box [x0, y0, x1, y1] within the physical PDF page, origin top-left */
  crop: [number, number, number, number]
  kind: LogicalPageKind
  /** Logical page dimensions in PDF points after applying crop */
  width: number
  height: number
  printedLabel?: string
}

const SPREAD_ASPECT_THRESHOLD = 1.24
const TALL_STRIP_HEIGHT_RATIO = 3.0
const TARGET_SLICE_ASPECT = 1.42
const SLICE_OVERLAP_RATIO = 0.025

/**
 * Expand physical PDF pages into reading-order logical pages.
 * Supports 2-up spread splitting (LTR & RTL), tall web-export strip slicing, and cover-preserving auto split.
 */
export function buildLogicalPages(
  pages: readonly PdfPageDimensions[],
  opts: {
    pageSplit?: PageSplitMode
    readingDirection?: ReadingDirection
    autoSpreadDetected?: boolean
  } = {},
): LogicalPageSpec[] {
  const mode = opts.pageSplit ?? 'auto'
  const dir = opts.readingDirection ?? 'ltr'
  const out: LogicalPageSpec[] = []

  const push = (
    pdfPage: number,
    crop: [number, number, number, number],
    kind: LogicalPageKind,
    width: number,
    height: number,
    printedLabel?: string,
  ) => {
    out.push({
      logicalIndex: out.length,
      pdfPage,
      crop,
      kind,
      width: Math.max(1, width),
      height: Math.max(1, height),
      printedLabel,
    })
  }

  for (const p of pages) {
    const w = Math.max(1, p.width)
    const h = Math.max(1, p.height)
    const aspect = w / h

    // 1. Tall single-page strip slicing (e.g., long webpage print-to-PDF)
    if (mode === 'tall_strip' || (mode === 'auto' && h / w > TALL_STRIP_HEIGHT_RATIO)) {
      const sliceH = w * TARGET_SLICE_ASPECT
      if (h > sliceH * 1.15) {
        const step = sliceH * (1 - SLICE_OVERLAP_RATIO)
        const count = Math.max(2, Math.ceil((h - sliceH) / step) + 1)
        for (let i = 0; i < count; i++) {
          const y0Px = i === count - 1 ? Math.max(0, h - sliceH) : i * step
          const y1Px = Math.min(h, y0Px + sliceH)
          const label = p.printedLabel ? `${p.printedLabel} (${i + 1}/${count})` : undefined
          push(p.pdfPage, [0, y0Px / h, 1, y1Px / h], 'strip_slice', w, y1Px - y0Px, label)
        }
        continue
      }
    }

    // 2. 2-up spread splitting
    const wantSpread =
      mode === 'spread_ltr' ||
      mode === 'spread_rtl' ||
      (mode === 'auto' && Boolean(opts.autoSpreadDetected))

    if (wantSpread && aspect >= SPREAD_ASPECT_THRESHOLD) {
      const rtlOrder = mode === 'spread_rtl' || (mode === 'auto' && dir === 'rtl')
      const halfW = w / 2
      if (rtlOrder) {
        push(p.pdfPage, [0.5, 0, 1, 1], 'split_right', halfW, h, p.printedLabel)
        push(p.pdfPage, [0, 0, 0.5, 1], 'split_left', halfW, h, p.printedLabel)
      } else {
        push(p.pdfPage, [0, 0, 0.5, 1], 'split_left', halfW, h, p.printedLabel)
        push(p.pdfPage, [0.5, 0, 1, 1], 'split_right', halfW, h, p.printedLabel)
      }
      continue
    }

    // 3. Standard single page (also preserves narrow front/back covers in spread-scanned books)
    push(p.pdfPage, [0, 0, 1, 1], 'full', w, h, p.printedLabel)
  }

  return out
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

/** Dominant (median) width/height aspect ratio across logical pages, clamped to physical book bounds. */
export function computeDominantAspect(specs: readonly Pick<LogicalPageSpec, 'width' | 'height'>[]): number {
  if (!specs.length) return 640 / 920
  const sample = specs.slice(0, 24).map((s) => s.width / Math.max(1, s.height)).sort((a, b) => a - b)
  const mid = Math.floor(sample.length / 2)
  const med = sample.length % 2 === 1 ? sample[mid]! : (sample[mid - 1]! + sample[mid]!) / 2
  return clamp(med, 0.58, 1.55)
}

/** Map a logical aspect ratio to 3D BookModel pageHeight given fixed BookModel width (6.4). */
export function bookPageHeightForAspect(bookW: number, aspect: number): number {
  return clamp(bookW / Math.max(0.4, aspect), 4.2, 10.6)
}

/** Compute canvas logical pixel size (width fixed around 640 on desktop) matching a book aspect ratio. */
export function pdfCanvasDimensions(aspect: number, baseW = 640): { pageW: number; pageH: number } {
  const clamped = clamp(aspect, 0.58, 1.55)
  return {
    pageW: Math.round(baseW),
    pageH: Math.round(baseW / clamped),
  }
}

/**
 * Number of leading blank padding slots before logical page 0.
 * - `cover_right` (default): logical page 0 sits on the right-hand page (slot 0 in LTR, or left-hand slot 0 in RTL).
 * - `paired`: logical pages 0 & 1 form the first open spread (insert 1 blank cover verso so page 0 is left, page 1 is right).
 * - `single_sheet`: no spread padding.
 */
export function spreadLeadingBlanks(spreadParity: SpreadParity, singlePage: boolean): number {
  if (singlePage || spreadParity === 'single_sheet') return 0
  return spreadParity === 'paired' ? 1 : 0
}

/**
 * Mirror logical book slots onto physical BookModel leaf faces for right-to-left (RTL / 右开本) binding.
 *
 * Physical BookModel has `leafCount` leaves (`2 * leafCount` faces):
 * - Physical face `2*k` is leaf `k` front (exposed on RIGHT when resting on right stack).
 * - Physical face `2*k + 1` is leaf `k` back (exposed on LEFT when resting on left stack).
 *
 * Under RTL mirror `physicalFace = 2 * leafCount - 1 - logicalSlot`:
 * - `logicalTurned = 0` maps to `physicalTurned = leafCount` (unread stack on LEFT, logical slot 0 on LEFT).
 * - Turning forward (`logicalTurned = 1`, `physicalTurned = leafCount - 1`) flips the top left leaf LEFT->RIGHT,
 *   exposing logical slot 1 on RIGHT and logical slot 2 on LEFT — exact traditional RTL book pagination.
 */
export function logicalToPhysicalPage(logicalSlot: number, leafCount: number, rtl: boolean): number {
  if (!rtl) return logicalSlot
  return 2 * leafCount - 1 - logicalSlot
}

export function physicalToLogicalPage(physicalPage: number, leafCount: number, rtl: boolean): number {
  if (!rtl) return physicalPage
  return 2 * leafCount - 1 - physicalPage
}

export function logicalTurnedToPhysical(logicalTurned: number, leafCount: number, rtl: boolean): number {
  if (!rtl) return logicalTurned
  return Math.max(0, Math.min(leafCount, leafCount - logicalTurned))
}

export function physicalTurnedToLogical(physicalTurned: number, leafCount: number, rtl: boolean): number {
  if (!rtl) return physicalTurned
  return Math.max(0, Math.min(leafCount, leafCount - physicalTurned))
}
