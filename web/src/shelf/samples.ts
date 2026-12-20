import type { BookMeta } from '../book/types.ts'

export type SampleKey = 'zh' | 'alice'

export interface ShelfSampleSpec {
  id: string
  sampleKey: SampleKey
  filename: string
  title: string
  author: string
  language: string
  label: string
  glyph: string
  addedAt: number
}

// Original book titles and author names are kept in their source language.
export const SHELF_SAMPLES: readonly ShelfSampleSpec[] = [
  {
    id: 'sample_zh',
    sampleKey: 'zh',
    filename: 'zh-sample.epub',
    title: '智人之后（排版样书）',
    author: 'Infinite Reader',
    language: 'zh-CN',
    label: 'Chinese sample',
    glyph: '文',
    addedAt: 2,
  },
  {
    id: 'sample_alice',
    sampleKey: 'alice',
    filename: 'alice.epub',
    title: "Alice's Adventures in Wonderland",
    author: 'Lewis Carroll',
    language: 'en',
    label: 'English classic',
    glyph: 'Aa',
    addedAt: 1,
  },
]

export function sampleKeyFromBookId(id: string): SampleKey | null {
  return SHELF_SAMPLES.find((s) => s.id === id)?.sampleKey ?? null
}

export function isVirtualSampleId(id: string): boolean {
  return sampleKeyFromBookId(id) !== null
}

/**
 * Show unopened sample books directly on the guest shelf without pre-downloading
 * EPUB files or writing to IndexedDB until the reader clicks one to open it.
 */
export function mergeGuestShelfSamples(
  library: readonly BookMeta[],
  sessionStatus: 'checking' | 'anon' | 'user' | 'local',
): BookMeta[] {
  const sampleFilenames = new Set(SHELF_SAMPLES.map((sample) => sample.filename))
  const hasOnlySamples = library.every((book) => sampleFilenames.has(book.filename ?? ''))
  const shouldShow = (sessionStatus === 'local' && hasOnlySamples) || (sessionStatus === 'checking' && library.length === 0)
  if (!shouldShow) return [...library]
  const missing = SHELF_SAMPLES
    .filter((sample) => !library.some((book) => book.filename === sample.filename))
    .map<BookMeta>((sample) => ({
      id: sample.id,
      title: sample.title,
      author: sample.author,
      language: sample.language,
      format: 'epub',
      addedAt: sample.addedAt,
      filename: sample.filename,
    }))
  return [...library, ...missing]
}
