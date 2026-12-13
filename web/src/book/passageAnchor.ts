import { bookIdFromPath, pathForBook } from '../route/bookPath.ts'
import { passageFromHash, pathForPassage } from '../route/passage.ts'
import type { Locator } from './annotations.ts'

export interface PassageAnchor {
  bookId: string
  locator: Locator
  path: string
  url: string
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function clipGraphemes(text: string, max: number): { value: string; clipped: boolean } {
  const cleaned = text.replace(/[\r\n[\]<>]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return { value: '', clipped: false }
  const parts = Array.from(graphemeSegmenter.segment(cleaned), (s) => s.segment)
  if (parts.length <= max) return { value: cleaned, clipped: false }
  return { value: parts.slice(0, max).join('').trimEnd(), clipped: true }
}

/** Parse a cross-book passage anchor URL pointing to `/book/<bookId>#passage=<ch>:<start>:<end>`. */
export function parsePassageAnchor(rawUrl: string): PassageAnchor | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  const isRelative = trimmed.startsWith('/book/')
  let parsed: URL
  try {
    parsed = isRelative ? new URL(trimmed, 'https://reader.invalid') : new URL(trimmed)
  } catch {
    return null
  }
  if (!isRelative && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.search) return null
  const bookId = bookIdFromPath(parsed.pathname)
  const locator = passageFromHash(parsed.hash)
  if (!bookId || !locator) return null
  const path = pathForPassage(bookId, locator)
  return {
    bookId,
    locator,
    path,
    url: isRelative ? path : `${parsed.origin}${path}`,
  }
}

/** Resolve the safest target URL to open in a new browser tab from a note passage anchor. */
export function openPassageAnchorHref(rawUrl: string, currentOrigin?: string): string {
  const anchor = parsePassageAnchor(rawUrl)
  if (!anchor) return ''
  if (anchor.url.startsWith('/')) {
    return currentOrigin ? `${currentOrigin.replace(/\/+$/, '')}${anchor.path}` : anchor.path
  }
  return anchor.url
}

/** Build a concise human-readable label for tooltips and Markdown link fallback display. */
export function formatPassageAnchorLabel(bookTitle: string, quote: string, fallback = 'Passage anchor'): string {
  const title = clipGraphemes(bookTitle, 18)
  const excerpt = clipGraphemes(quote, 22)
  const titleText = title.value ? `《${title.value}${title.clipped ? '…' : ''}》` : ''
  const quoteText = excerpt.value ? `“${excerpt.value}${excerpt.clipped ? '…' : ''}”` : ''
  if (titleText && quoteText) return `${titleText} · ${quoteText}`
  return titleText || quoteText || fallback
}

/** Format a cross-book passage anchor as a portable Markdown link for clipboard copy. */
export function formatPassageAnchorMarkdown(opts: {
  bookId: string
  bookTitle: string
  quote: string
  locator: Locator
  origin?: string
  fallbackLabel?: string
}): string {
  const basePath = `${pathForBook(opts.bookId)}#passage=${opts.locator.chapter}:${opts.locator.start}:${opts.locator.end}`
  const url = opts.origin ? `${opts.origin.replace(/\/+$/, '')}${basePath}` : basePath
  const label = formatPassageAnchorLabel(opts.bookTitle, opts.quote, opts.fallbackLabel)
  return `[${label}](${url})`
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback for permissions or non-clipboard environments below.
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0'
  document.body.appendChild(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  area.remove()
  return copied
}
