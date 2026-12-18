import type { CanonicalBlock, CanonicalDocV1 } from '../../../shared/canonicalDoc'
import { formatLatexToUnicode } from './mathRender.ts'
import type { Block, BlockKind, Chapter, ParsedBook, TextRun, TocItem } from './types'

function toBlockKind(kind: CanonicalBlock['kind']): BlockKind {
  switch (kind) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'quote':
    case 'li':
    case 'pre':
    case 'img':
    case 'hr':
    case 'table':
    case 'math':
      return kind
    default:
      return 'p'
  }
}

function toTextAndRuns(block: CanonicalBlock): { text: string; runs: TextRun[] } {
  if (block.kind === 'table' && block.table) {
    const rows = [block.table.headers, ...block.table.rows]
      .filter((r) => r.length > 0)
      .map((r) => r.join(' | '))
    const text = rows.join('\n') || block.text
    return { text, runs: [{ text }] }
  }
  if (block.kind === 'math' && block.math) {
    const formatted = formatLatexToUnicode(block.math.latex || block.text)
    return { text: formatted, runs: [{ text: formatted, italic: true }] }
  }
  if (block.runs?.length) {
    const runs: TextRun[] = block.runs.map((r) => ({
      text: r.text,
      ...(r.bold ? { bold: true } : {}),
      ...(r.italic ? { italic: true } : {}),
      ...(r.sup ? { sup: true } : {}),
      ...(r.mono ? { mono: true } : {}),
      ...(r.footnoteId && r.footnoteText ? { footnote: { id: r.footnoteId, text: r.footnoteText } } : {}),
    }))
    return { text: runs.map((r) => r.text).join(''), runs }
  }
  return { text: block.text, runs: [{ text: block.text }] }
}

/**
 * Adapt a CanonicalDocV1 (Case 1.5 text-layer reflow OR Phase 2 OCR doc) into Infinite Reader's
 * native `ParsedBook` so `layout.ts`, `pageRender.ts`, inline notes, judou, and fonts work identically to EPUB.
 */
export function canonicalDocToParsedBook(
  doc: CanonicalDocV1,
  opts: {
    fallbackTitle?: string
    fallbackAuthor?: string
    cover?: Blob
    getAsset?: (assetId: string) => Promise<Blob | null>
  } = {},
): ParsedBook {
  const chapters: Chapter[] = doc.chapters.map((ch, idx) => {
    const blocks: Block[] = []
    let cursor = 0
    for (const cb of ch.blocks) {
      const kind = toBlockKind(cb.kind)
      const { text, runs } = toTextAndRuns(cb)
      const block: Block = {
        kind,
        runs: kind === 'hr' || kind === 'img' ? [] : runs,
        text: kind === 'hr' ? '' : text,
        start: cursor,
        ...(cb.align ? { align: cb.align } : {}),
        ...(cb.marker ? { marker: cb.marker } : {}),
        ...(cb.img ? { img: { path: cb.img.assetId, alt: cb.img.alt } } : {}),
        ...(cb.table ? { table: cb.table } : {}),
        ...(cb.math ? { math: cb.math } : {}),
        ...(cb.sourcePage ? { sourcePage: cb.sourcePage } : {}),
      }
      blocks.push(block)
      cursor += block.text.length + 1
    }
    return {
      index: idx,
      href: ch.href,
      title: ch.title,
      blocks,
      textLength: Math.max(0, cursor - 1),
    }
  })

  const toc: TocItem[] = doc.toc.map((t) => ({
    title: t.title,
    href: t.href,
    chapter: t.chapter,
    ...(t.block !== undefined ? { block: t.block } : {}),
    level: t.level,
    ...(t.sourcePage !== undefined ? { sourcePage: t.sourcePage } : {}),
  }))

  return {
    meta: {
      title: doc.meta.title || opts.fallbackTitle || 'Untitled',
      author: doc.meta.author || opts.fallbackAuthor || '',
      language: doc.meta.language || '',
      format: 'pdf',
      pageCount: doc.meta.pageCount,
    },
    chapters,
    toc,
    cover: opts.cover,
    getImage: (path) => (opts.getAsset ? opts.getAsset(path) : Promise.resolve(null)),
  }
}
