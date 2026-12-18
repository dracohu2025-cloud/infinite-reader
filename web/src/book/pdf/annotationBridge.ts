import type { Annotation } from '../annotations.ts'
import type { Page, Paginated } from '../layout.ts'
import type { Chapter, ParsedBook } from '../types.ts'

/**
 * Build a whitespace- and soft-hyphen-normalized version of `src` together with
 * a parallel index map (`normToRaw[i]`) back to UTF-16 offsets in `src`.
 */
function normalizeWithMap(src: string): { norm: string; map: number[] } {
  const chars: string[] = []
  const map: number[] = []
  let prevSpace = true
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    // Drop soft hyphens and zero-width joiners that vary between PDF text layers and reflow.
    if (ch === '\u00ad' || ch === '\u200b' || ch === '\ufeff') continue
    if (/\s/.test(ch)) {
      if (!prevSpace) {
        chars.push(' ')
        map.push(i)
        prevSpace = true
      }
      continue
    }
    chars.push(ch.toLowerCase())
    map.push(i)
    prevSpace = false
  }
  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop()
    map.pop()
  }
  return { norm: chars.join(''), map }
}

/** Remove all spaces/punctuation for resilient CJK/Latin cross-OCR matching. */
function compactWithMap(src: string): { norm: string; map: number[] } {
  const chars: string[] = []
  const map: number[] = []
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (/[\s\u00ad\u200b\ufeff\-—–·•,，.。;；:：!！?？"'“”‘’()（）[\]【】《》<>]/u.test(ch)) continue
    chars.push(ch.toLowerCase())
    map.push(i)
  }
  return { norm: chars.join(''), map }
}

/**
 * Find the UTF-16 `[start, end)` span of `quote` inside `haystack` across formatting differences
 * between fixed-layout PDF text extraction and reflow/OCR text.
 */
export function findQuoteSpan(haystack: string, quote: string): { start: number; end: number } | null {
  const q = quote.trim()
  if (!haystack || !q) return null

  // 1. Exact fast path
  const exact = haystack.indexOf(q)
  if (exact >= 0) return { start: exact, end: exact + q.length }

  // 2. Whitespace/case normalized match
  const hNorm = normalizeWithMap(haystack)
  const qNorm = normalizeWithMap(q).norm
  if (qNorm.length >= 2) {
    const idx = hNorm.norm.indexOf(qNorm)
    if (idx >= 0) {
      const start = hNorm.map[idx]!
      const end = (hNorm.map[idx + qNorm.length - 1] ?? start) + 1
      return { start, end }
    }
  }

  // 3. Punctuation/space-stripped compact match (handles PDF line-break hyphens and CJK spacing drift)
  const hComp = compactWithMap(haystack)
  const qComp = compactWithMap(q).norm
  if (qComp.length >= 4) {
    const idx = hComp.norm.indexOf(qComp)
    if (idx >= 0) {
      const start = hComp.map[idx]!
      const end = (hComp.map[idx + qComp.length - 1] ?? start) + 1
      return { start, end }
    }

    // 4. Anchor prefix + suffix match for long quotes with a minor OCR typo in the middle
    if (qComp.length >= 18) {
      const anchorLen = Math.min(10, Math.floor(qComp.length / 3))
      const head = qComp.slice(0, anchorLen)
      const tail = qComp.slice(qComp.length - anchorLen)
      const hStart = hComp.norm.indexOf(head)
      if (hStart >= 0) {
        const searchFrom = hStart + anchorLen
        const maxWindow = Math.ceil(qComp.length * 1.45) + 12
        const tailIdx = hComp.norm.indexOf(tail, searchFrom)
        if (tailIdx >= 0 && tailIdx + anchorLen - hStart <= maxWindow) {
          const start = hComp.map[hStart]!
          const end = (hComp.map[tailIdx + anchorLen - 1] ?? start) + 1
          return { start, end }
        }
      }
    }
  }

  return null
}

function chapterTextOf(ch: Chapter): string {
  return ch.blocks.map((b) => b.text).join('\n')
}

function sliceRoughlyMatches(haystack: string, start: number, end: number, quote: string): boolean {
  const q = quote.trim()
  if (!q) return true
  if (start < 0 || end > haystack.length || end <= start) return false
  const slice = haystack.slice(start, end)
  const a = compactWithMap(slice).norm
  const b = compactWithMap(q).norm
  if (!a || !b) return true
  return a === b || a.includes(b) || b.includes(a)
}

/**
 * Project canonical stored annotations onto a PDF Reflow `ParsedBook`.
 * - Annotations created in `'reflow'` mode keep their exact offsets.
 * - Annotations created in `'original'` mode are bridged via `pdfPage` + `quote` onto matching reflow blocks.
 * - Unmatched cross-view annotations are excluded from on-page painting (never highlighting wrong text)
 *   while remaining preserved in `state.annotations` and side drawers.
 */
export function projectAnnotationsForReflow(
  annotations: readonly Annotation[],
  parsed: ParsedBook,
): Annotation[] {
  if (parsed.meta.format !== 'pdf') return [...annotations]

  const chapterTexts = parsed.chapters.map(chapterTextOf)
  const out: Annotation[] = []

  for (const a of annotations) {
    // 1. Same-mode Reflow annotation: exact offsets.
    if (a.locator.mode === 'reflow') {
      const chText = chapterTexts[a.locator.chapter]
      if (chText !== undefined && a.locator.end <= chText.length) {
        out.push(a)
        continue
      }
    }

    // 2. Legacy untagged PDF annotation: accept exact offsets only if text actually matches quote.
    if (!a.locator.mode) {
      const chText = chapterTexts[a.locator.chapter]
      if (chText !== undefined && sliceRoughlyMatches(chText, a.locator.start, a.locator.end, a.quote)) {
        out.push(a)
        continue
      }
    }

    // 3. Cross-view Original -> Reflow bridge via sourcePage + quote.
    if (!a.quote.trim() || a.kind === 'judou') continue
    const targetPdfPage = a.locator.pdfPage

    let matched: { chapter: number; start: number; end: number } | null = null

    // First search blocks near `targetPdfPage` (+/- 1 page for cross-page stitched paragraphs).
    if (targetPdfPage) {
      for (const ch of parsed.chapters) {
        const nearBlocks = ch.blocks.filter(
          (b) => b.sourcePage !== undefined && Math.abs(b.sourcePage - targetPdfPage) <= 1 && b.text.length > 0,
        )
        if (nearBlocks.length === 0) continue
        const firstBlock = nearBlocks[0]!
        const lastBlock = nearBlocks[nearBlocks.length - 1]!
        const chText = chapterTexts[ch.index]!
        const sliceStart = firstBlock.start
        const sliceEnd = Math.min(chText.length, lastBlock.start + lastBlock.text.length)
        const hit = findQuoteSpan(chText.slice(sliceStart, sliceEnd), a.quote)
        if (hit) {
          matched = { chapter: ch.index, start: sliceStart + hit.start, end: sliceStart + hit.end }
          break
        }
      }
    }

    // Fallback: search all chapters when pdfPage wasn't recorded or moved slightly.
    if (!matched) {
      for (let ci = 0; ci < chapterTexts.length; ci++) {
        const hit = findQuoteSpan(chapterTexts[ci]!, a.quote)
        if (hit) {
          matched = { chapter: ci, start: hit.start, end: hit.end }
          break
        }
      }
    }

    if (matched) {
      out.push({
        ...a,
        locator: {
          ...a.locator,
          chapter: matched.chapter,
          start: matched.start,
          end: matched.end,
        },
      })
    }
  }

  return out
}

/**
 * Project canonical stored annotations onto fixed-layout Original PDF pages.
 * - `'original'` annotations always pass through with exact logical-page offsets.
 * - `'reflow'` annotations are bridged onto any hydrated Original page matching `pdfPage` + `quote`.
 */
export function projectAnnotationsForOriginal(
  annotations: readonly Annotation[],
  pag: Paginated,
  chapters: readonly Chapter[],
): Annotation[] {
  if (!pag.fixedLayout) return [...annotations]

  // Build quick lookup of hydrated original pages by physical pdfPage and full list.
  const hydratedPages: { page: Page; text: string }[] = []
  const byPdfPage = new Map<number, { page: Page; text: string }[]>()

  for (const p of pag.pages) {
    if (p.special || !p.pdfSpec) continue
    const ch = chapters[p.chapter]
    const text = ch?.blocks[0]?.text ?? ''
    if (!text) continue
    const entry = { page: p, text }
    hydratedPages.push(entry)
    const list = byPdfPage.get(p.pdfSpec.pdfPage) ?? []
    list.push(entry)
    byPdfPage.set(p.pdfSpec.pdfPage, list)
  }

  const out: Annotation[] = []
  for (const a of annotations) {
    // 1. Same-mode Original annotation: preserve exact offsets when logical chapter still matches pdfPage & quote.
    if (a.locator.mode === 'original') {
      const targetPage = pag.pages.find((p) => !p.special && p.chapter === a.locator.chapter)
      const samePdfPage = !a.locator.pdfPage || !targetPage?.pdfSpec || targetPage.pdfSpec.pdfPage === a.locator.pdfPage
      const ch = chapters[a.locator.chapter]
      const text = ch?.blocks[0]?.text ?? ''
      if (samePdfPage && (!text || sliceRoughlyMatches(text, a.locator.start, a.locator.end, a.quote))) {
        out.push(a)
        continue
      }
      // If pageSplit changed (e.g. single <-> 2-up), fall through to pdfPage + quote re-anchoring!
    }

    // 2. Legacy untagged annotation: preserve if its target logical page either isn't hydrated yet
    //    or matches the quote on that logical page.
    if (!a.locator.mode) {
      const ch = chapters[a.locator.chapter]
      const text = ch?.blocks[0]?.text ?? ''
      if (!text || sliceRoughlyMatches(text, a.locator.start, a.locator.end, a.quote)) {
        out.push(a)
        continue
      }
    }

    // 3. Cross-view Reflow -> Original bridge onto hydrated pages matching pdfPage (+/- 1) + quote.
    if (!a.quote.trim() || a.kind === 'judou') continue
    const targetPdfPage = a.locator.pdfPage
    const candidates: { page: Page; text: string }[] = []
    if (targetPdfPage) {
      for (const pNum of [targetPdfPage, targetPdfPage - 1, targetPdfPage + 1]) {
        const list = byPdfPage.get(pNum)
        if (list) candidates.push(...list)
      }
    } else {
      candidates.push(...hydratedPages)
    }

    for (const cand of candidates) {
      const hit = findQuoteSpan(cand.text, a.quote)
      if (hit) {
        out.push({
          ...a,
          locator: {
            ...a.locator,
            chapter: cand.page.chapter,
            start: hit.start,
            end: hit.end,
          },
        })
        break
      }
    }
  }

  return out
}
