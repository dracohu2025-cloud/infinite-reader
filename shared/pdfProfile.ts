export type BookFormat = 'epub' | 'pdf'

export type PdfProfile =
  | 'digital_good'
  | 'digital_garbled'
  | 'scanned_image'
  | 'scanned_with_ocr_layer'
  | 'hybrid'
  | 'slide_landscape'
  | 'image_heavy'
  | 'encrypted'

export type ReadingMode = 'original' | 'reflow'
export type ReadingDirection = 'ltr' | 'rtl'
export type WritingMode = 'horizontal' | 'vertical_rl'
export type PageSplitMode = 'auto' | 'none' | 'spread_ltr' | 'spread_rtl' | 'tall_strip'
export type SpreadParity = 'cover_right' | 'paired' | 'single_sheet'
export type ScanEnhanceMode = 'off' | 'clean_paper'

export interface PdfPresentation {
  readingDirection: ReadingDirection
  writingMode: WritingMode
  pageSplit: PageSplitMode
  spreadParity: SpreadParity
  scanEnhance: ScanEnhanceMode
}

export interface PdfPageProbe {
  /** 1-based physical PDF page number */
  pageNumber: number
  width: number
  height: number
  text: string
  /** Fraction [0,1] of characters drawn with PDF text rendering mode Tr=3 (invisible) or covered by full-page scan image */
  invisibleTextRatio?: number
  /** Fraction [0,1] of page area covered by the largest raster image XObject */
  fullPageImageRatio?: number
  /** Whether a central vertical binding gutter/margin valley was observed on a wide page */
  hasCenterGutter?: boolean
  /** Heuristic vertical writing direction hint for this page */
  verticalTextRatio?: number
  /** Average text items per line (used to detect broken single-char fragmentation) */
  avgItemLength?: number
}

export interface PdfMeta {
  writingMode: WritingMode
  readingDirection: ReadingDirection
  spreadScanned: boolean
  tallStripPages: number[]
  /** 1-based page numbers sampled or verified to lack usable text (for hybrid selective OCR) */
  missingTextPages: number[]
  /** 1-based page numbers with garbled/corrupted text layers */
  garbledPages: number[]
  hasPageLabels: boolean
  ownerRestricted: boolean
  /** Fraction [0,1] of sampled pages with healthy text */
  healthyPageRatio: number
  medianCharsPerPage: number
  avgGarbageRatio: number
  avgInvisibleRatio: number
  avgImageRatio: number
}

export interface PdfProfileResult {
  profile: PdfProfile
  meta: PdfMeta
  defaultView: ReadingMode
  recommendedPresentation: PdfPresentation
}

export interface TextHealthMetrics {
  validChars: number
  garbageChars: number
  garbageRatio: number
  fragmentationScore: number
  cjkRatio: number
}

const EPUB_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const // %PDF-

export function isEpubBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false
  return EPUB_MAGIC.every((b, i) => bytes[i] === b)
}

/** Per PDF 1.7 spec, the `%PDF-` header may appear anywhere within the first 1024 bytes. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024) - PDF_MAGIC.length
  if (limit < 0) return false
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < PDF_MAGIC.length; j++) {
      if (bytes[i + j] !== PDF_MAGIC[j]) continue outer
    }
    return true
  }
  return false
}

export function detectBookFormat(bytes: Uint8Array, filename?: string, mimeType?: string): BookFormat | null {
  if (isPdfBytes(bytes)) return 'pdf'
  if (isEpubBytes(bytes)) return 'epub'
  // Never trust extension/mime alone when bytes are present, unless buffer is empty fallback check.
  if (bytes.length === 0) {
    if (mimeType === 'application/pdf' || /\.pdf$/i.test(filename ?? '')) return 'pdf'
    if (mimeType === 'application/epub+zip' || /\.epub$/i.test(filename ?? '')) return 'epub'
  }
  return null
}

const CJK_CHAR_RE = /[\u2e80-\u312f\u3190-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\u{20000}-\u{3134f}]/u
const CID_ARTIFACT_RE = /\(cid:\d+\)/gi

function isGarbageCodePoint(cp: number): boolean {
  if (cp === 0xfffd) return true
  if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return true
  if (cp >= 0x7f && cp <= 0x9f) return true
  // Private Use Areas commonly appear when CJK/math fonts lack ToUnicode CMaps.
  if ((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf0000 && cp <= 0xffffd) || (cp >= 0x100000 && cp <= 0x10fffd)) {
    return true
  }
  return false
}

export function analyzeTextHealth(text: string): TextHealthMetrics {
  const cidMatches = text.match(CID_ARTIFACT_RE)
  const cidCount = cidMatches ? cidMatches.length : 0
  const cleaned = cidCount > 0 ? text.replace(CID_ARTIFACT_RE, '\uFFFD') : text

  let totalNonSpace = 0
  let garbageChars = 0
  let cjkChars = 0

  for (const ch of cleaned) {
    if (/\s/u.test(ch)) continue
    totalNonSpace++
    const cp = ch.codePointAt(0)!
    if (isGarbageCodePoint(cp)) {
      garbageChars++
    } else if (CJK_CHAR_RE.test(ch)) {
      cjkChars++
    }
  }

  const validChars = Math.max(0, totalNonSpace - garbageChars)
  const garbageRatio = totalNonSpace > 0 ? garbageChars / totalNonSpace : 0
  const cjkRatio = validChars > 0 ? cjkChars / validChars : 0

  // Detect severe Latin single-character spacing fragmentation (e.g. "T h e  q u i c k").
  let fragmentationScore = 0
  if (validChars >= 30 && cjkRatio < 0.2) {
    const tokens = cleaned.trim().split(/\s+/).filter(Boolean)
    if (tokens.length >= 15) {
      let singleLetters = 0
      for (const tok of tokens) {
        if (tok.length === 1 && /[A-Za-z]/.test(tok)) singleLetters++
      }
      fragmentationScore = singleLetters / tokens.length
    }
  }

  return { validChars, garbageChars, garbageRatio, fragmentationScore, cjkRatio }
}

/** Pick up to `maxSamples` evenly distributed 1-based page numbers, skipping covers on longer books. */
export function samplePageNumbers(pageCount: number, maxSamples = 24): number[] {
  const total = Math.max(0, Math.floor(pageCount))
  if (total === 0) return []
  if (total <= maxSamples) return Array.from({ length: total }, (_, i) => i + 1)
  const start = total > 10 ? 2 : 1
  const end = total > 10 ? total - 1 : total
  const span = Math.max(1, end - start)
  const out = new Set<number>()
  for (let i = 0; i < maxSamples; i++) {
    const p = start + Math.round((i / Math.max(1, maxSamples - 1)) * span)
    out.add(Math.min(total, Math.max(1, p)))
  }
  return [...out].sort((a, b) => a - b)
}

function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function defaultPdfPresentation(profile: PdfProfile, meta: Pick<PdfMeta, 'writingMode' | 'readingDirection' | 'spreadScanned' | 'tallStripPages'>): PdfPresentation {
  const pageSplit: PageSplitMode = meta.spreadScanned
    ? meta.readingDirection === 'rtl'
      ? 'spread_rtl'
      : 'spread_ltr'
    : meta.tallStripPages.length > 0
      ? 'tall_strip'
      : 'auto'

  const spreadParity: SpreadParity = profile === 'slide_landscape' ? 'single_sheet' : 'cover_right'
  const scanEnhance: ScanEnhanceMode = 'off'

  return {
    readingDirection: meta.readingDirection,
    writingMode: meta.writingMode,
    pageSplit,
    spreadParity,
    scanEnhance,
  }
}

export function needsOcrProfile(profile?: PdfProfile | null): boolean {
  return (
    profile === 'scanned_image' ||
    profile === 'digital_garbled' ||
    profile === 'scanned_with_ocr_layer' ||
    profile === 'hybrid'
  )
}

export function classifyPdfProfile(input: {
  pageCount: number
  probes: readonly PdfPageProbe[]
  viewerDirection?: 'L2R' | 'R2L' | null
  hasPageLabels?: boolean
  ownerRestricted?: boolean
  encrypted?: boolean
}): PdfProfileResult {
  const { pageCount, probes, viewerDirection = null, hasPageLabels = false, ownerRestricted = false, encrypted = false } = input

  if (encrypted) {
    const meta: PdfMeta = {
      writingMode: 'horizontal',
      readingDirection: viewerDirection === 'R2L' ? 'rtl' : 'ltr',
      spreadScanned: false,
      tallStripPages: [],
      missingTextPages: [],
      garbledPages: [],
      hasPageLabels,
      ownerRestricted: true,
      healthyPageRatio: 0,
      medianCharsPerPage: 0,
      avgGarbageRatio: 0,
      avgInvisibleRatio: 0,
      avgImageRatio: 0,
    }
    return {
      profile: 'encrypted',
      meta,
      defaultView: 'original',
      recommendedPresentation: defaultPdfPresentation('encrypted', meta),
    }
  }

  const validProbes = probes.filter((p) => p.width > 0 && p.height > 0)
  const n = validProbes.length

  const charCounts: number[] = []
  const garbageRatios: number[] = []
  const invisibleRatios: number[] = []
  const imageRatios: number[] = []
  const verticalRatios: number[] = []
  const missingTextPages: number[] = []
  const garbledPages: number[] = []
  const tallStripPages: number[] = []

  let healthyPages = 0
  let blankSpacerPages = 0
  let sandwichPages = 0
  let landscapePages = 0
  let wideSpreadCandidates = 0
  let gutterPages = 0
  let highImagePages = 0
  let fragmentedPages = 0

  for (const p of validProbes) {
    const health = analyzeTextHealth(p.text)
    const inv = p.invisibleTextRatio ?? 0
    const img = p.fullPageImageRatio ?? 0
    const aspect = p.width / p.height

    charCounts.push(health.validChars)
    garbageRatios.push(health.garbageRatio)
    invisibleRatios.push(inv)
    imageRatios.push(img)
    if (typeof p.verticalTextRatio === 'number') verticalRatios.push(p.verticalTextRatio)

    if (p.height / p.width > 3.0) tallStripPages.push(p.pageNumber)
    if (aspect >= 1.25) {
      landscapePages++
      if (p.hasCenterGutter) gutterPages++
      // Wide pages with high prose density or full-page scan images + center gutter are likely 2-up spreads.
      if (p.hasCenterGutter || (img >= 0.7 && aspect >= 1.28 && aspect <= 1.68) || (health.validChars >= 450 && aspect >= 1.28 && aspect <= 1.65)) {
        wideSpreadCandidates++
      }
    }

    if (img >= 0.65) highImagePages++
    if (health.fragmentationScore >= 0.55) fragmentedPages++

    const isGarbled = health.validChars + health.garbageChars >= 15 && (health.garbageRatio >= 0.03 || health.fragmentationScore >= 0.65)
    const isSandwich = img >= 0.72 && inv >= 0.55 && health.validChars >= 20
    // Chapter title pages, captioned map/figure pages, and blank spacers in a digital book are not scanned prose.
    const hasImageMetric = typeof p.fullPageImageRatio === 'number'
    const isShortDigitalPage = hasImageMetric && !isGarbled && health.validChars >= 4 && health.validChars < 40 && img < 0.65
    const isBlankSpacer = hasImageMetric && !isGarbled && health.validChars === 0 && img < 0.15
    const isMissingText = health.validChars < 40 && !isGarbled && !isShortDigitalPage && !isBlankSpacer

    if (isSandwich) {
      sandwichPages++
      missingTextPages.push(p.pageNumber)
    } else if (isGarbled) {
      garbledPages.push(p.pageNumber)
    } else if (isBlankSpacer) {
      blankSpacerPages++
    } else if (isMissingText) {
      missingTextPages.push(p.pageNumber)
    } else {
      healthyPages++
    }
  }

  const nonBlankCount = n - blankSpacerPages
  const healthyPageRatio = nonBlankCount > 0 ? healthyPages / nonBlankCount : 0
  const sandwichRatio = n > 0 ? sandwichPages / n : 0
  const garbledRatio = n > 0 ? garbledPages.length / n : 0
  const landscapeRatio = n > 0 ? landscapePages / n : 0
  const highImageRatio = n > 0 ? highImagePages / n : 0
  const medianCharsPerPage = Math.round(median(charCounts))
  const avgGarbageRatio = n > 0 ? garbageRatios.reduce((a, b) => a + b, 0) / n : 0
  const avgInvisibleRatio = n > 0 ? invisibleRatios.reduce((a, b) => a + b, 0) / n : 0
  const avgImageRatio = n > 0 ? imageRatios.reduce((a, b) => a + b, 0) / n : 0
  const avgVerticalRatio = verticalRatios.length > 0 ? verticalRatios.reduce((a, b) => a + b, 0) / verticalRatios.length : 0

  const writingMode: WritingMode = avgVerticalRatio >= 0.55 ? 'vertical_rl' : 'horizontal'
  const readingDirection: ReadingDirection = viewerDirection === 'R2L' || writingMode === 'vertical_rl' ? 'rtl' : 'ltr'

  // Distinguish 2-up scanned book spreads from 16:9/4:3 presentation slide decks.
  const spreadScanned =
    n > 0 &&
    wideSpreadCandidates / n >= 0.5 &&
    (gutterPages / n >= 0.35 || highImageRatio >= 0.5 || medianCharsPerPage >= 450)

  let profile: PdfProfile
  if (n === 0 || pageCount <= 0 || nonBlankCount === 0) {
    profile = 'scanned_image'
    if (nonBlankCount === 0) {
      for (const p of validProbes) missingTextPages.push(p.pageNumber)
    }
  } else if (sandwichRatio >= 0.45) {
    profile = 'scanned_with_ocr_layer'
  } else if (garbledRatio >= 0.3 || (fragmentedPages / n >= 0.5 && healthyPageRatio < 0.5)) {
    profile = 'digital_garbled'
  } else if (landscapeRatio >= 0.7 && !spreadScanned && medianCharsPerPage <= 450 && highImageRatio < 0.75) {
    profile = 'slide_landscape'
  } else if (healthyPageRatio >= 0.85 && medianCharsPerPage >= 60) {
    profile = 'digital_good'
  } else if (healthyPageRatio >= 0.25 && missingTextPages.length >= 1) {
    profile = 'hybrid'
  } else if (highImageRatio >= 0.7 && medianCharsPerPage < 40 && !spreadScanned && pageCount <= 120 && landscapeRatio >= 0.35) {
    profile = 'image_heavy'
  } else if (healthyPageRatio < 0.25 || medianCharsPerPage < 20) {
    // Low-text documents with full-page raster images are treated as scanned books unless clearly visual-heavy.
    profile = highImageRatio >= 0.7 && avgImageRatio >= 0.8 && medianCharsPerPage < 15 && pageCount <= 40 ? 'image_heavy' : 'scanned_image'
  } else {
    profile = 'digital_good'
  }

  const meta: PdfMeta = {
    writingMode,
    readingDirection,
    spreadScanned,
    tallStripPages,
    missingTextPages,
    garbledPages,
    hasPageLabels,
    ownerRestricted,
    healthyPageRatio: Number(healthyPageRatio.toFixed(3)),
    medianCharsPerPage,
    avgGarbageRatio: Number(avgGarbageRatio.toFixed(4)),
    avgInvisibleRatio: Number(avgInvisibleRatio.toFixed(3)),
    avgImageRatio: Number(avgImageRatio.toFixed(3)),
  }

  return {
    profile,
    meta,
    defaultView: 'original',
    recommendedPresentation: defaultPdfPresentation(profile, meta),
  }
}
