import type { ReadingDirection } from './pdfProfile'

export type OcrScope = 'all' | 'missing_only' | 'ranges'

export type OcrJobStatus = 'missing' | 'running' | 'ready' | 'failed' | 'canceled' | 'interrupted'

export interface PdfOcrOptions {
  splitSpread?: boolean
  readingDirection?: ReadingDirection
}

export interface PdfOcrEstimate {
  provider: string
  model: string
  configured: boolean
  scope: OcrScope
  targetPages: number[]
  /** Number of physical PDF pages targeted. */
  pageCount: number
  /** Expected billed OCR pages (accounts for 2-up spread splitting when enabled). */
  billedPages: number
  creditsPerPage: number
  estimatedCredits: number
  balanceCredits: number
  affordable: boolean
  billingEnforced: boolean
  canResume: boolean
  completedPages: number
  missingTextPageCount: number
  spreadScanned: boolean
  splitSpread: boolean
  hint?: string
}

export interface PdfOcrState {
  status: OcrJobStatus
  provider?: string
  model?: string
  scope?: OcrScope
  splitSpread?: boolean
  totalPages: number
  completedPages: number
  totalBatches: number
  completedBatches: number
  estimatedCredits: number
  chargedCredits: number
  hasOcrDoc: boolean
  errorCode?: string | null
  updatedAt?: number
}

/** Standard physical pages per OCR batch when not splitting 2-up spreads. */
export const OCR_BATCH_SIZE = 16
/** Physical spread pages per OCR batch when splitting each spread into 2 single pages (8 spreads -> 16 logical pages). */
export const OCR_SPREAD_BATCH_SIZE = 8
/** Hard safety cap matching Phase 1 bomb-PDF protection. */
export const OCR_MAX_PAGES = 1500

/**
 * Parse a human page range specification (e.g. "1-10, 15, 22-30" or Chinese commas "1-5，8")
 * into sorted, deduplicated 1-based physical page numbers clamped to [1, maxPage].
 * Returns `null` if the syntax is invalid or yields no valid pages.
 */
export function parsePageRanges(spec: string, maxPage: number): number[] | null {
  if (!Number.isInteger(maxPage) || maxPage < 1) return null
  const normalized = spec
    .trim()
    .replace(/[，、;；]/g, ',')
    .replace(/[–—~至到]/g, '-')
  if (!normalized) return null

  const pages = new Set<number>()
  for (const rawPart of normalized.split(',')) {
    const part = rawPart.trim()
    if (!part) continue
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part)
    if (rangeMatch) {
      const a = Number(rangeMatch[1])
      const b = Number(rangeMatch[2])
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1 || a > b || a > maxPage) {
        return null
      }
      const end = Math.min(b, maxPage)
      for (let p = a; p <= end; p++) {
        pages.add(p)
        if (pages.size > OCR_MAX_PAGES) return null
      }
      continue
    }
    if (/^\d+$/.test(part)) {
      const p = Number(part)
      if (!Number.isInteger(p) || p < 1 || p > maxPage) return null
      pages.add(p)
      if (pages.size > OCR_MAX_PAGES) return null
      continue
    }
    return null
  }

  if (pages.size === 0) return null
  return [...pages].sort((a, b) => a - b)
}

/** Resolve ordered 1-based target physical pages for an OCR request. */
export function resolveOcrTargetPages(opts: {
  scope: OcrScope
  pageCount: number
  missingTextPages?: readonly number[]
  ranges?: string
}): number[] | null {
  const total = Math.min(Math.max(0, Math.floor(opts.pageCount)), OCR_MAX_PAGES)
  if (total <= 0) return null

  if (opts.scope === 'all') {
    return Array.from({ length: total }, (_, i) => i + 1)
  }

  if (opts.scope === 'missing_only') {
    const unique = new Set<number>()
    for (const p of opts.missingTextPages ?? []) {
      if (Number.isInteger(p) && p >= 1 && p <= total) unique.add(p)
    }
    if (unique.size === 0) return []
    return [...unique].sort((a, b) => a - b)
  }

  return parsePageRanges(opts.ranges ?? '', total)
}

/** Partition sorted physical page numbers into deterministic OCR batches. */
export function chunkOcrBatches(targetPages: readonly number[], splitSpread: boolean): number[][] {
  const size = splitSpread ? OCR_SPREAD_BATCH_SIZE : OCR_BATCH_SIZE
  const batches: number[][] = []
  for (let i = 0; i < targetPages.length; i += size) {
    batches.push(targetPages.slice(i, i + size))
  }
  return batches
}

/**
 * Estimate billed OCR page count for a set of physical target pages.
 * When `splitSpread` is true, pages after a single-width cover typically split into 2 halves.
 */
export function estimateOcrBilledPages(targetPages: readonly number[], splitSpread: boolean, totalBookPages: number): number {
  if (!splitSpread) return targetPages.length
  let billed = 0
  for (const p of targetPages) {
    // Keep cover/back-cover conservative estimate: if book has >2 pages and p is 1 or last, assume 1-2; upper-bound 2 for safety.
    billed += totalBookPages > 2 && p === 1 ? 1 : 2
  }
  return billed
}
