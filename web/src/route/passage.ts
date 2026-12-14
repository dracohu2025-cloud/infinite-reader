import type { Locator } from '../book/annotations'
import type { Chapter } from '../book/types'
import { pathForBook } from './bookPath.ts'

export interface CrossBookCitationTarget {
  chapterIndex: number
  chapterHref: string | null
  charStart: number
  charEnd: number
  snippet: string
}

const SAFE_BOOK_ID = /^[\w-]{1,100}$/

/** Character offsets survive pagination and zoom changes; page numbers do not. */
export function pathForPassage(bookId: string, loc: Locator): string {
  return `${pathForBook(bookId)}#passage=${loc.chapter}:${loc.start}:${loc.end}`
}

export function passageFromHash(hash: string): Locator | null {
  const match = /^#passage=(\d+):(\d+):(\d+)$/.exec(hash)
  if (!match) return null
  const [chapter, start, end] = match.slice(1).map(Number)
  if (![chapter, start, end].every(Number.isSafeInteger) || end <= start) return null
  return { chapter, start, end }
}

/** Build a cross-book citation URL carrying chapterHref and snippet so the target tab resolves exact EPUB offsets. */
export function pathForCrossBookCitation(bookId: string, target: CrossBookCitationTarget): string | null {
  if (!SAFE_BOOK_ID.test(bookId)) return null
  if (![target.chapterIndex, target.charStart, target.charEnd].every(Number.isSafeInteger)) return null
  if (target.chapterIndex < 0 || target.charStart < 0 || target.charEnd <= target.charStart) return null
  const params = new URLSearchParams({
    c: String(target.chapterIndex),
    s: String(target.charStart),
    e: String(target.charEnd),
  })
  const href = target.chapterHref?.trim()
  if (href && href.length <= 500) params.set('h', href)
  const quote = target.snippet.trim().slice(0, 80)
  if (quote) params.set('q', quote)
  return `${pathForBook(bookId)}#cite=${params.toString()}`
}

export function citationFromHash(hash: string): CrossBookCitationTarget | null {
  if (!hash.startsWith('#cite=')) return null
  const params = new URLSearchParams(hash.slice('#cite='.length))
  const cRaw = params.get('c')
  const sRaw = params.get('s')
  const eRaw = params.get('e')
  if (!cRaw || !sRaw || !eRaw || !/^\d+$/.test(cRaw) || !/^\d+$/.test(sRaw) || !/^\d+$/.test(eRaw)) return null
  const chapterIndex = Number(cRaw)
  const charStart = Number(sRaw)
  const charEnd = Number(eRaw)
  if (![chapterIndex, charStart, charEnd].every(Number.isSafeInteger) || charEnd <= charStart) return null
  const href = params.get('h')?.trim()
  const chapterHref = href && href.length <= 500 ? href : null
  const snippet = (params.get('q') ?? '').slice(0, 120)
  return { chapterIndex, chapterHref, charStart, charEnd, snippet }
}

export function validatePassage(loc: Locator, chapters: Pick<Chapter, 'textLength'>[]): Locator | null {
  if (![loc.chapter, loc.start, loc.end].every(Number.isSafeInteger) || loc.chapter < 0 || loc.start < 0 || loc.end <= loc.start) return null
  const chapter = chapters[loc.chapter]
  if (!chapter) return null
  const length = chapter.textLength
  // Image-only chapters still have a page to navigate to, but no text to highlight.
  if (length === 0) return loc.start === 0 ? { chapter: loc.chapter, start: 0, end: 1 } : null
  if (loc.start >= length) return null
  return { ...loc, end: Math.min(loc.end, length) }
}
