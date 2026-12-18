import type { ReadingDirection, WritingMode } from './pdfProfile'

export type CanonicalBlockKind =
  | 'p'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'quote'
  | 'li'
  | 'pre'
  | 'img'
  | 'hr'
  | 'table'
  | 'math'

export interface CanonicalRun {
  text: string
  bold?: boolean
  italic?: boolean
  sup?: boolean
  mono?: boolean
  footnoteId?: string
  footnoteText?: string
}

export interface CanonicalBlock {
  kind: CanonicalBlockKind
  text: string
  runs?: CanonicalRun[]
  align?: 'left' | 'center' | 'right' | 'justify'
  marker?: string
  img?: { assetId: string; alt: string; width?: number; height?: number }
  table?: { headers: string[]; rows: string[][] }
  math?: { latex: string; display: boolean }
  footnoteDef?: { id: string; text: string }
  /** 1-based physical PDF page provenance for bidirectional Original <-> Reflow navigation */
  sourcePage?: number
  /** Normalized bounding box [x0, y0, x1, y1] in [0, 1] on sourcePage */
  sourceBbox?: [number, number, number, number]
  origin?: 'text_layer' | 'ocr'
}

export interface CanonicalChapter {
  index: number
  href: string
  title: string
  sourcePageRange?: [number, number]
  blocks: CanonicalBlock[]
}

export interface CanonicalTocItem {
  title: string
  href: string
  chapter: number
  block?: number
  level: number
  sourcePage?: number
  printedLabel?: string
}

export interface CanonicalDocV1 {
  schemaVersion: 1
  source: 'pdf_text' | 'pdf_ocr' | 'pdf_hybrid'
  meta: {
    title: string | null
    author: string | null
    language: string | null
    pageCount: number
    writingMode?: WritingMode
    readingDirection?: ReadingDirection
  }
  toc: CanonicalTocItem[]
  chapters: CanonicalChapter[]
}

export function isCanonicalDocV1(value: unknown): value is CanonicalDocV1 {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (v.schemaVersion !== 1) return false
  if (v.source !== 'pdf_text' && v.source !== 'pdf_ocr' && v.source !== 'pdf_hybrid') return false
  if (!v.meta || typeof v.meta !== 'object') return false
  if (!Array.isArray(v.chapters) || !Array.isArray(v.toc)) return false
  return true
}

export function canonicalChapterPlainText(chapter: CanonicalChapter): string {
  const parts: string[] = []
  for (const b of chapter.blocks) {
    if (b.kind === 'hr') continue
    if (b.kind === 'table' && b.table) {
      const rows = [b.table.headers, ...b.table.rows].map((row) => row.join(' | ')).filter(Boolean)
      if (rows.length) parts.push(rows.join('\n'))
      continue
    }
    const text = b.text.trim()
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

export function canonicalDocCharCount(doc: CanonicalDocV1): number {
  let total = 0
  for (const ch of doc.chapters) {
    for (const b of ch.blocks) total += b.text.length
  }
  return total
}
