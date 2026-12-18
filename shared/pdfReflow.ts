import type { CanonicalBlock, CanonicalChapter, CanonicalDocV1, CanonicalTocItem } from './canonicalDoc'
import type { ReadingDirection, WritingMode } from './pdfProfile'

export interface ExtractedPdfLine {
  text: string
  /** Left coordinate in top-left normalized page space [0, 1] */
  x: number
  /** Top coordinate in top-left normalized page space [0, 1] */
  y: number
  /** Width in normalized page space [0, 1] */
  w: number
  /** Height in normalized page space [0, 1] */
  h: number
  fontSize: number
  bold?: boolean
  italic?: boolean
}

export interface ExtractedPdfPage {
  /** 1-based physical PDF page number */
  pageNumber: number
  width: number
  height: number
  printedLabel?: string
  lines: ExtractedPdfLine[]
}

export interface ExtractedPdfOutlineItem {
  title: string
  /** 1-based physical PDF page number */
  pageNumber: number
  level: number
}

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7ff]/
const TERMINAL_PUNCT_RE = /[。！？!?…」』”’"'.;:：；)]$/
const STANDALONE_PAGE_NUM_RE = /^(?:[-—–·\s]*\d{1,5}[-—–·\s]*|[ivxlcdm]{1,7}|第\s*\d+\s*页|page\s*\d+(?:\s*of\s*\d+)?)$/i
const LIST_MARKER_RE = /^(?:([•●◦▪■–—-])\s+|(\d{1,3}[.)、]|[（(]\d{1,3}[)）]|[a-zA-Z][.)])\s+)/
const HEADING_PATTERN_RE = /^(?:第\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*[章节回篇部卷]|chapter\s+(?:\d+|[ivxlcdm]+)\b|part\s+(?:\d+|[ivxlcdm]+)\b|\d+(?:\.\d+){0,2}\s+\S)/i

function normalizeHeaderKey(text: string): string {
  return text.trim().replace(/\d+/g, '#').replace(/\s+/g, ' ').toLowerCase()
}

function joinStrings(prev: string, next: string): string {
  const a = prev.trimEnd()
  const b = next.trimStart()
  if (!a) return b
  if (!b) return a
  // Heal hyphenated Latin line breaks: "inter-\nnational" -> "international"
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) {
    return a.slice(0, -1) + b
  }
  const lastChar = a[a.length - 1]!
  const firstChar = b[0]!
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) return a + b
  if (/[（(「『《〈【“‘]$/.test(a) || /^[）)」』》〉】”’，。、；：！？,.!?;:]/.test(b)) return a + b
  return a + ' ' + b
}

function median(nums: readonly number[]): number {
  if (!nums.length) return 12
  const sorted = [...nums].sort((a, b) => a - b)
  const m = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2
}

/**
 * Case 1.5 deterministic text-layer reconstructor:
 * converts extracted geometric PDF lines + outline into a clean CanonicalDocV1 suitable for
 * zero-cost reflow reading, RAG indexing, mindmaps, slides, and booklists.
 */
export function buildReflowDocFromPdfPages(input: {
  pages: readonly ExtractedPdfPage[]
  outline?: readonly ExtractedPdfOutlineItem[]
  title?: string | null
  author?: string | null
  language?: string | null
  pageCount: number
  writingMode?: WritingMode
  readingDirection?: ReadingDirection
}): CanonicalDocV1 {
  const { pages, outline = [], title = null, author = null, language = null, pageCount, writingMode = 'horizontal', readingDirection = 'ltr' } = input

  // 1. Detect repeated running headers/footers across pages (top 11% / bottom 11%).
  const headerCounts = new Map<string, number>()
  const footerCounts = new Map<string, number>()
  const fontSizes: number[] = []

  for (const page of pages) {
    for (const line of page.lines) {
      const t = line.text.trim()
      if (!t) continue
      if (line.fontSize > 0) fontSizes.push(line.fontSize)
      if (line.y <= 0.11 && t.length <= 80) {
        const key = normalizeHeaderKey(t)
        headerCounts.set(key, (headerCounts.get(key) ?? 0) + 1)
      } else if (line.y + line.h >= 0.89 && t.length <= 80) {
        const key = normalizeHeaderKey(t)
        footerCounts.set(key, (footerCounts.get(key) ?? 0) + 1)
      }
    }
  }

  const repeatThreshold = Math.max(3, Math.ceil(pages.length * 0.28))
  const bodySize = median(fontSizes)

  // 2. Convert each page's surviving lines into raw blocks with sourcePage provenance.
  const rawBlocks: CanonicalBlock[] = []

  const isRunningNoise = (line: ExtractedPdfLine): boolean => {
    const t = line.text.trim()
    if (!t) return true
    if (line.y <= 0.11 || line.y + line.h >= 0.89) {
      if (STANDALONE_PAGE_NUM_RE.test(t)) return true
      const key = normalizeHeaderKey(t)
      if (line.y <= 0.11 && (headerCounts.get(key) ?? 0) >= repeatThreshold) return true
      if (line.y + line.h >= 0.89 && (footerCounts.get(key) ?? 0) >= repeatThreshold) return true
    }
    return false
  }

  for (const page of pages) {
    const lines = page.lines.filter((l) => !isRunningNoise(l))
    if (!lines.length) continue

    const lineHeights = lines.map((l) => l.h).filter((h) => h > 0)
    const medLineH = lineHeights.length ? median(lineHeights) : 0.02

    let current: {
      kind: CanonicalBlock['kind']
      text: string
      marker?: string
      lastLine: ExtractedPdfLine
      firstLine: ExtractedPdfLine
      pageNumber: number
      bbox: [number, number, number, number]
    } | null = null

    const flushCurrent = () => {
      if (!current) return
      const text = current.text.trim()
      if (!text) {
        current = null
        return
      }
      // Cross-page sentence stitching when previous block ended mid-sentence on the prior page.
      const prev = rawBlocks[rawBlocks.length - 1]
      if (
        prev &&
        prev.kind === 'p' &&
        current.kind === 'p' &&
        prev.sourcePage === current.pageNumber - 1 &&
        !TERMINAL_PUNCT_RE.test(prev.text.trimEnd()) &&
        current.firstLine.y < 0.25 &&
        !HEADING_PATTERN_RE.test(text)
      ) {
        prev.text = joinStrings(prev.text, text)
        current = null
        return
      }
      rawBlocks.push({
        kind: current.kind,
        text,
        ...(current.marker ? { marker: current.marker } : {}),
        sourcePage: current.pageNumber,
        sourceBbox: current.bbox,
        origin: 'text_layer',
      })
      current = null
    }

    for (const line of lines) {
      const text = line.text.trim()
      const sizeRatio = bodySize > 0 ? line.fontSize / bodySize : 1
      const isHeading =
        text.length <= 120 &&
        (sizeRatio >= 1.22 || (sizeRatio >= 1.1 && Boolean(line.bold)) || (HEADING_PATTERN_RE.test(text) && text.length <= 70 && (sizeRatio >= 1.05 || Boolean(line.bold))))
      const listMatch = !isHeading ? text.match(LIST_MARKER_RE) : null

      if (isHeading) {
        // Merge consecutive heading lines of similar font size.
        if (
          current &&
          (current.kind === 'h1' || current.kind === 'h2' || current.kind === 'h3') &&
          Math.abs(line.fontSize - current.lastLine.fontSize) <= 1.2 &&
          line.y - (current.lastLine.y + current.lastLine.h) <= Math.max(medLineH * 1.4, 0.025)
        ) {
          current.text = joinStrings(current.text, text)
          current.lastLine = line
          current.bbox = [
            Math.min(current.bbox[0], line.x),
            Math.min(current.bbox[1], line.y),
            Math.max(current.bbox[2], line.x + line.w),
            Math.max(current.bbox[3], line.y + line.h),
          ]
          continue
        }
        flushCurrent()
        const headingKind: CanonicalBlock['kind'] = sizeRatio >= 1.55 ? 'h1' : sizeRatio >= 1.28 ? 'h2' : 'h3'
        current = {
          kind: headingKind,
          text,
          firstLine: line,
          lastLine: line,
          pageNumber: page.pageNumber,
          bbox: [line.x, line.y, line.x + line.w, line.y + line.h],
        }
        continue
      }

      if (listMatch) {
        flushCurrent()
        const marker = (listMatch[1] ?? listMatch[2] ?? '•').trim()
        const body = text.slice(listMatch[0].length).trim()
        current = {
          kind: 'li',
          text: body || text,
          marker,
          firstLine: line,
          lastLine: line,
          pageNumber: page.pageNumber,
          bbox: [line.x, line.y, line.x + line.w, line.y + line.h],
        }
        continue
      }

      // Decide whether this line continues the current paragraph or starts a new one.
      if (current && (current.kind === 'p' || current.kind === 'li')) {
        const gapY = line.y - (current.lastLine.y + current.lastLine.h)
        const sameColumn = Math.abs(line.x - current.lastLine.x) < 0.22
        const newIndent = line.x - current.lastLine.x > 0.025 && TERMINAL_PUNCT_RE.test(current.lastLine.text.trimEnd())
        const shortPrevLine = current.lastLine.w < 0.42 && TERMINAL_PUNCT_RE.test(current.lastLine.text.trimEnd())
        const verticalJump = gapY > Math.max(medLineH * 0.95, 0.018) || gapY < -medLineH * 0.5
        if (sameColumn && !verticalJump && !newIndent && !shortPrevLine) {
          current.text = joinStrings(current.text, text)
          current.lastLine = line
          current.bbox = [
            Math.min(current.bbox[0], line.x),
            Math.min(current.bbox[1], line.y),
            Math.max(current.bbox[2], line.x + line.w),
            Math.max(current.bbox[3], line.y + line.h),
          ]
          continue
        }
      }

      flushCurrent()
      current = {
        kind: 'p',
        text,
        firstLine: line,
        lastLine: line,
        pageNumber: page.pageNumber,
        bbox: [line.x, line.y, line.x + line.w, line.y + line.h],
      }
    }
    flushCurrent()
  }

  // 3. Split raw blocks into logical chapters using PDF Outline when available, otherwise headings or page windows.
  const chapters: CanonicalChapter[] = []
  const toc: CanonicalTocItem[] = []

  const usableOutline = outline
    .filter((o) => o.title.trim() && o.pageNumber >= 1 && o.pageNumber <= Math.max(1, pageCount))
    .sort((a, b) => a.pageNumber - b.pageNumber)

  if (usableOutline.length >= 2) {
    // Build top-level chapter boundaries from level-0 (or minimum-level) outline entries.
    const minLevel = Math.min(...usableOutline.map((o) => o.level))
    const chapterStarts: Array<{ title: string; pageNumber: number }> = []
    const seenPages = new Set<number>()
    for (const o of usableOutline) {
      if (o.level === minLevel && !seenPages.has(o.pageNumber)) {
        seenPages.add(o.pageNumber)
        chapterStarts.push({ title: o.title.trim(), pageNumber: o.pageNumber })
      }
    }
    if (chapterStarts.length > 0 && chapterStarts[0]!.pageNumber > 1) {
      chapterStarts.unshift({ title: title?.trim() || 'Front Matter', pageNumber: 1 })
    }

    for (let ci = 0; ci < chapterStarts.length; ci++) {
      const startPage = chapterStarts[ci]!.pageNumber
      const endPage = ci + 1 < chapterStarts.length ? chapterStarts[ci + 1]!.pageNumber - 1 : pageCount
      const blocks = rawBlocks.filter((b) => (b.sourcePage ?? 1) >= startPage && (b.sourcePage ?? 1) <= endPage)
      if (!blocks.length) continue
      const idx = chapters.length
      chapters.push({
        index: idx,
        href: `ch/${idx + 1}`,
        title: chapterStarts[ci]!.title,
        sourcePageRange: [startPage, Math.max(startPage, endPage)],
        blocks,
      })
    }

    for (const o of usableOutline) {
      const ch = chapters.find((c) => {
        const range = c.sourcePageRange
        return range ? o.pageNumber >= range[0] && o.pageNumber <= range[1] : false
      })
      if (!ch) continue
      const blockIndex = ch.blocks.findIndex((b) => (b.sourcePage ?? 0) >= o.pageNumber)
      toc.push({
        title: o.title.trim(),
        href: blockIndex > 0 ? `${ch.href}#b${blockIndex}` : ch.href,
        chapter: ch.index,
        ...(blockIndex > 0 ? { block: blockIndex } : {}),
        level: Math.max(0, o.level - minLevel),
        sourcePage: o.pageNumber,
      })
    }
  }

  if (chapters.length === 0 && rawBlocks.length > 0) {
    // Fallback: split on h1/h2 headings or every ~20 physical pages to keep chapters bounded.
    const PAGE_WINDOW = 20
    let currentBlocks: CanonicalBlock[] = []
    let currentTitle = title?.trim() || 'Document'
    let windowStart = rawBlocks[0]!.sourcePage ?? 1

    const pushChapter = () => {
      if (!currentBlocks.length) return
      const idx = chapters.length
      const firstPage = currentBlocks[0]!.sourcePage ?? windowStart
      const lastPage = currentBlocks[currentBlocks.length - 1]!.sourcePage ?? firstPage
      chapters.push({
        index: idx,
        href: `ch/${idx + 1}`,
        title: currentTitle,
        sourcePageRange: [firstPage, Math.max(firstPage, lastPage)],
        blocks: currentBlocks,
      })
      toc.push({
        title: currentTitle,
        href: `ch/${idx + 1}`,
        chapter: idx,
        level: 0,
        sourcePage: firstPage,
      })
      currentBlocks = []
    }

    for (const block of rawBlocks) {
      const pageNum = block.sourcePage ?? windowStart
      const hitHeading = (block.kind === 'h1' || block.kind === 'h2') && currentBlocks.length >= 4
      const hitWindow = pageNum - windowStart >= PAGE_WINDOW && currentBlocks.length >= 8
      if (hitHeading || hitWindow) {
        pushChapter()
        windowStart = pageNum
        currentTitle = block.kind === 'h1' || block.kind === 'h2' ? block.text.slice(0, 80) : `Pages ${pageNum}–${Math.min(pageCount, pageNum + PAGE_WINDOW - 1)}`
      } else if (chapters.length === 0 && currentBlocks.length === 0 && (block.kind === 'h1' || block.kind === 'h2')) {
        currentTitle = block.text.slice(0, 80)
      }
      currentBlocks.push(block)
    }
    pushChapter()
  }

  return {
    schemaVersion: 1,
    source: 'pdf_text',
    meta: {
      title,
      author,
      language,
      pageCount,
      writingMode,
      readingDirection,
    },
    toc,
    chapters,
  }
}
