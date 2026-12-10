import type { TextAtlasPlace, TextAtlasResult } from '../../../shared/textAtlas.ts'
import type { Annotation, Locator } from './annotations.ts'
import type { Line, Paginated } from './layout.ts'
import type { Chapter } from './types.ts'

export interface PlaceHighlight {
  key: string
  place: TextAtlasPlace
  locator: Locator
}

/** Shared geometry for the text-atlas location pin icon (bottom-left dock & inline page badges). */
export const TEXT_PIN_ICON = {
  viewBox: '0 0 24 24',
  path: 'M3 5h6M3 10h5M3 15h5M21 9c0 4-5 10-5 10S11 13 11 9a5 5 0 0 1 10 0Z',
  circle: { cx: '16', cy: '9', r: '1.5' },
} as const

const WORD_CHAR = /[\p{L}\p{N}]/u
const CJK_OR_FULLWIDTH = /[\u2e80-\u9fff\uac00-\ud7ff\uf900-\ufaff]/
const SKIP_CHAR = /[\s\u00ad\u200b-\u200d\ufeff]/
const BROAD_POLITY_CODES = new Set(['PCLI', 'PCL', 'CONT'])

function isWordBoundaryChar(ch: string | undefined): boolean {
  return !!ch && WORD_CHAR.test(ch) && !CJK_OR_FULLWIDTH.test(ch)
}

function hasValidBoundaries(text: string, start: number, end: number, target: string): boolean {
  const first = Array.from(target)[0]
  const last = Array.from(target).at(-1)
  if (isWordBoundaryChar(first) && start > 0) {
    const prev = Array.from(text.slice(0, start)).at(-1)
    if (isWordBoundaryChar(prev)) return false
  }
  if (isWordBoundaryChar(last) && end < text.length) {
    const next = Array.from(text.slice(end))[0]
    if (isWordBoundaryChar(next)) return false
  }
  return true
}

function compactWithOffsets(text: string): { value: string; offsets: number[] } {
  let value = ''
  const offsets: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (SKIP_CHAR.test(text[i])) continue
    value += text[i]
    offsets.push(i)
  }
  return { value, offsets }
}

/** Find exact UTF-16 ranges of `placeName` inside `chapter` within `[rangeStart, rangeEnd]`. */
export function findPlaceRangesInSpan(
  chapter: Chapter,
  rangeStart: number,
  rangeEnd: number,
  placeName: string,
): { start: number; end: number }[] {
  const target = placeName.trim()
  if (!target || rangeEnd <= rangeStart) return []
  const needsCompact = SKIP_CHAR.test(target)
  const compactTarget = needsCompact ? compactWithOffsets(target).value : ''
  if (needsCompact && !compactTarget) return []
  const ranges: { start: number; end: number }[] = []

  for (const block of chapter.blocks) {
    if (block.footnoteDefinition || block.kind === 'img' || block.kind === 'hr' || !block.text) continue
    const blockEnd = block.start + block.text.length
    if (blockEnd <= rangeStart) continue
    if (block.start >= rangeEnd) break

    const s0 = Math.max(0, rangeStart - block.start)
    const e0 = Math.min(block.text.length, rangeEnd - block.start)
    if (e0 <= s0) continue
    const slice = block.text.slice(s0, e0)

    if (!needsCompact && !slice.includes('\u00ad')) {
      let at = slice.indexOf(target)
      while (at !== -1) {
        const localStart = s0 + at
        const localEnd = localStart + target.length
        if (hasValidBoundaries(block.text, localStart, localEnd, target)) {
          ranges.push({ start: block.start + localStart, end: block.start + localEnd })
        }
        at = slice.indexOf(target, at + Math.max(1, target.length))
      }
      continue
    }

    const compacted = compactWithOffsets(slice)
    const needle = needsCompact ? compactTarget : target
    let at = compacted.value.indexOf(needle)
    while (at !== -1) {
      const localStart = s0 + compacted.offsets[at]!
      const localEnd = s0 + compacted.offsets[at + needle.length - 1]! + 1
      if (hasValidBoundaries(block.text, localStart, localEnd, target)) {
        ranges.push({ start: block.start + localStart, end: block.start + localEnd })
      }
      at = compacted.value.indexOf(needle, at + Math.max(1, needle.length))
    }
  }
  return ranges
}

function quoteMatchesAllPlaces(quote: string, places: readonly TextAtlasPlace[]): boolean {
  if (!quote || !places.length) return false
  const compacted = compactWithOffsets(quote).value
  return places.every((place) => {
    const target = place.name.trim()
    if (!target) return false
    const needle = SKIP_CHAR.test(target) ? compactWithOffsets(target).value : target
    if (!needle) return false
    let at = quote.indexOf(target)
    while (at !== -1) {
      if (hasValidBoundaries(quote, at, at + target.length, target)) return true
      at = quote.indexOf(target, at + 1)
    }
    return SKIP_CHAR.test(target) && compacted.includes(needle)
  })
}

function eligibleLegacySinglePlace(place: TextAtlasPlace): boolean {
  const chars = Array.from(place.name.trim())
  if (chars.length < 2) return false
  const hasCjk = CJK_OR_FULLWIDTH.test(place.name)
  if (!hasCjk && chars.length < 3) return false
  if (BROAD_POLITY_CODES.has(place.featureCode) && chars.length <= 3) return false
  return true
}

function activeLatestResults(results: readonly TextAtlasResult[]): TextAtlasResult[] {
  const latest = new Map<string, TextAtlasResult>()
  const unkeyed: TextAtlasResult[] = []
  for (const result of results) {
    const id = result.cacheId ?? result.map?.id
    if (!id) {
      unkeyed.push(result)
      continue
    }
    const prev = latest.get(id)
    if (!prev || result.createdAt >= prev.createdAt) latest.set(id, result)
  }
  return [...latest.values(), ...unkeyed]
    .filter((r) => r.status === 'ready' && !!r.map?.places.length)
}

/**
 * Resolve active, non-deleted text-atlas places onto exact chapter source ranges.
 * Passage-anchored results use their recorded locators; legacy saved results without
 * locators fall back conservatively to matching annotations, co-occurring spans, or
 * specific single-place mentions.
 */
export function resolveBookPlaceMarks(
  results: readonly TextAtlasResult[],
  chapters: readonly Chapter[],
  annotations: readonly Annotation[] = [],
): PlaceHighlight[] {
  const candidates: { place: TextAtlasPlace; locator: Locator }[] = []
  const active = activeLatestResults(results)
  const nonJudouMarks = annotations.filter((a) => a.kind !== 'judou')

  for (const result of active) {
    const places = result.map!.places
    if (result.locators?.length) {
      for (const loc of result.locators) {
        const chapter = chapters[loc.chapter]
        if (!chapter || loc.end <= loc.start) continue
        for (const place of places) {
          for (const span of findPlaceRangesInSpan(chapter, loc.start, loc.end, place.name)) {
            candidates.push({ place, locator: { chapter: loc.chapter, ...span } })
          }
        }
      }
      continue
    }

    const matchedMarks = nonJudouMarks.filter((mark) => quoteMatchesAllPlaces(mark.quote, places))
    if (matchedMarks.length) {
      for (const mark of matchedMarks) {
        const chapter = chapters[mark.locator.chapter]
        if (!chapter) continue
        for (const place of places) {
          for (const span of findPlaceRangesInSpan(chapter, mark.locator.start, mark.locator.end, place.name)) {
            candidates.push({ place, locator: { chapter: mark.locator.chapter, ...span } })
          }
        }
      }
      continue
    }

    if (places.length >= 2) {
      let matchedInBook = false
      for (let ci = 0; ci < chapters.length; ci++) {
        const chapter = chapters[ci]!
        const blocks = chapter.blocks.filter((b) => !b.footnoteDefinition && b.kind !== 'img' && b.kind !== 'hr' && b.text)
        const pairedBlocks = new Set<number>()
        for (let bi = 0; bi < blocks.length; bi++) {
          const b0 = blocks[bi]!
          const singleHits = places.map((place) => ({
            place,
            spans: findPlaceRangesInSpan(chapter, b0.start, b0.start + b0.text.length, place.name),
          })).filter((entry) => entry.spans.length > 0)
          if (singleHits.length >= 2) {
            matchedInBook = true
            pairedBlocks.add(bi)
            for (const entry of singleHits) {
              for (const span of entry.spans) candidates.push({ place: entry.place, locator: { chapter: ci, ...span } })
            }
          }
        }
        for (let bi = 0; bi < blocks.length - 1; bi++) {
          if (pairedBlocks.has(bi) || pairedBlocks.has(bi + 1)) continue
          const b0 = blocks[bi]!
          const b1 = blocks[bi + 1]!
          if (b1.start - (b0.start + b0.text.length) > 4 || b1.start + b1.text.length - b0.start > 900) continue
          const hits = places.map((place) => ({
            place,
            spans: findPlaceRangesInSpan(chapter, b0.start, b1.start + b1.text.length, place.name),
          })).filter((entry) => entry.spans.length > 0)
          if (hits.length >= 2) {
            matchedInBook = true
            for (const entry of hits) {
              for (const span of entry.spans) candidates.push({ place: entry.place, locator: { chapter: ci, ...span } })
            }
          }
        }
      }
      if (matchedInBook) continue
    }

    const single = places[0]!
    if (!eligibleLegacySinglePlace(single)) continue
    for (let ci = 0; ci < chapters.length; ci++) {
      const chapter = chapters[ci]!
      for (const span of findPlaceRangesInSpan(chapter, 0, chapter.textLength, single.name)) {
        candidates.push({ place: single, locator: { chapter: ci, ...span } })
      }
    }
  }

  // Prefer longer place names when ranges overlap, and deduplicate identical ranges.
  candidates.sort((a, b) =>
    (b.locator.end - b.locator.start) - (a.locator.end - a.locator.start)
    || a.locator.chapter - b.locator.chapter
    || a.locator.start - b.locator.start
    || a.place.id.localeCompare(b.place.id),
  )

  const acceptedByChapter = new Map<number, Locator[]>()
  const seenExact = new Set<string>()
  const out: PlaceHighlight[] = []

  for (const item of candidates) {
    const exactKey = `${item.place.id}:${item.locator.chapter}:${item.locator.start}:${item.locator.end}`
    if (seenExact.has(exactKey)) continue
    const list = acceptedByChapter.get(item.locator.chapter) ?? []
    if (list.some((existing) => item.locator.start < existing.end && item.locator.end > existing.start)) continue
    seenExact.add(exactKey)
    list.push(item.locator)
    acceptedByChapter.set(item.locator.chapter, list)
    out.push({ key: exactKey, place: item.place, locator: item.locator })
  }

  out.sort((a, b) =>
    a.locator.chapter - b.locator.chapter
    || a.locator.start - b.locator.start
    || a.locator.end - b.locator.end
    || a.place.id.localeCompare(b.place.id),
  )
  return out
}

export function placeLineFontSize(line: Line, start: number, end: number, fallback: number): number {
  let size = 0
  for (const w of line.words) {
    if (w.s < 0 || w.e <= start || w.s >= end) continue
    if (w.size > size) size = w.size
  }
  return size > 0 ? size : fallback
}

export function touchedPlacePages(
  pag: Paginated | null | undefined,
  prev: readonly PlaceHighlight[],
  next: readonly PlaceHighlight[],
): Set<number> {
  const touched = new Set<number>()
  if (!pag) return touched
  const prevMap = new Map(prev.map((p) => [p.key, p]))
  const nextMap = new Map(next.map((p) => [p.key, p]))
  const mark = (item: PlaceHighlight) => {
    for (const p of pag.pages) {
      if (p.chapter === item.locator.chapter && !p.special && item.locator.end > p.start && item.locator.start < p.end) {
        touched.add(p.index)
      }
    }
  }
  for (const [key, item] of prevMap) if (!nextMap.has(key)) mark(item)
  for (const [key, item] of nextMap) if (!prevMap.has(key)) mark(item)
  return touched
}
