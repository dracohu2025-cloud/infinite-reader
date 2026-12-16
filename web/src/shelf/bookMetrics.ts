import type { BookMeta } from '../book/types.ts'

export type BookLengthInput = Pick<
  BookMeta,
  'id' | 'title' | 'language' | 'pageCount' | 'chunkCount' | 'chapterCount' | 'lastLeaf' | 'lastPercent' | 'size'
>

export interface EstimatedPages {
  pages: number
  exact: boolean
}

export interface BookDimensions {
  pages: number
  exactPages: boolean
  /** Spine thickness along X (1 unit = 10 cm). */
  width: number
  /** Book height along Y (1 unit = 10 cm). */
  height: number
  /** Book depth front-to-back along Z (1 unit = 10 cm). */
  depth: number
  /** Subtle front/back resting offset so adjacent spines feel hand-shelved. */
  zOffset: number
  /** Deterministic per-book visual seed. */
  seed: number
}

export interface PlacedBook<T extends BookLengthInput = BookLengthInput> {
  book: T
  index: number
  row: number
  /** Center X on the shelf (shelf centered at x = 0). */
  x: number
  /** Shelf top surface Y for this row. */
  shelfY: number
  dims: BookDimensions
}

export interface ShelfRow<T extends BookLengthInput = BookLengthInput> {
  index: number
  /** Y coordinate of the top surface of this shelf plank. */
  y: number
  books: PlacedBook<T>[]
  /** Right edge X of the last placed book (used to position the brass bookend). */
  contentRight: number
  /** Remaining horizontal clearance to the right cabinet wall. */
  trailingSpace: number
}

export interface ShelfLayoutResult<T extends BookLengthInput = BookLengthInput> {
  rows: ShelfRow<T>[]
  books: PlacedBook<T>[]
  innerWidth: number
  rowPitch: number
  shelfThickness: number
  topY: number
  bottomY: number
}

export const SHELF_ROW_PITCH = 3.04
export const SHELF_PLANK_THICKNESS = 0.16
export const SHELF_BOOK_GAP = 0.018
export const SHELF_SIDE_PADDING = 0.24
export const BOOKEND_CLEARANCE = 0.32

const PAGE_CACHE_KEY = 'ir.shelf.pages:v1'
const MAX_CACHED_BOOKS = 500
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const CJK_LANG_RE = /^(?:zh|ja|ko)(?:\b|[-_])/i

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function stableBookHash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function unitFloat(seed: number, salt: number): number {
  let x = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b) >>> 0
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35) >>> 0
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

/** Detect CJK books from language metadata or title script density. */
export function isCjkBook(book: Pick<BookMeta, 'language' | 'title'>): boolean {
  if (book.language && CJK_LANG_RE.test(book.language.trim())) return true
  const title = (book.title ?? '').trim()
  if (!title) return false
  const cjkCount = title.match(CJK_RE)?.length ?? 0
  const letterCount = title.replace(/[\s\p{P}\p{S}\d]/gu, '').length
  return cjkCount > 0 && cjkCount >= Math.max(1, letterCount * 0.3)
}

/**
 * Estimate physical page count from the best signal available on the shelf:
 * 1. Exact desktop pagination count measured when the book was opened.
 * 2. Server-indexed chunkCount (~780-900 net chars/chunk) scaled for CJK vs Latin density.
 * 3. Saved reading leaf/percentage ratio when the reader has progressed into the book.
 * 4. Mild file-size fallback when indexing metadata is absent.
 */
export function estimateBookPages(book: BookLengthInput): EstimatedPages {
  if (typeof book.pageCount === 'number' && Number.isFinite(book.pageCount) && book.pageCount >= 4) {
    return { pages: Math.round(book.pageCount), exact: true }
  }
  const cjk = isCjkBook(book)
  if (typeof book.chunkCount === 'number' && Number.isFinite(book.chunkCount) && book.chunkCount > 0) {
    const pagesPerChunk = cjk ? 1.45 : 0.56
    const chapterBonus = typeof book.chapterCount === 'number' && book.chapterCount > 0 ? book.chapterCount * 1.15 : 0
    const raw = book.chunkCount * pagesPerChunk + chapterBonus
    return { pages: Math.round(clamp(raw, 24, 2400)), exact: false }
  }
  if (
    typeof book.lastLeaf === 'number' &&
    typeof book.lastPercent === 'number' &&
    book.lastLeaf >= 2 &&
    book.lastPercent >= 5 &&
    book.lastPercent <= 100
  ) {
    const inferred = (book.lastLeaf * 2 * 100) / book.lastPercent
    if (Number.isFinite(inferred) && inferred >= 16) {
      return { pages: Math.round(clamp(inferred, 24, 2400)), exact: false }
    }
  }
  if (typeof book.size === 'number' && Number.isFinite(book.size) && book.size > 0) {
    // Sub-linear byte mapping prevents image-heavy short books from becoming unrealistically thick bricks.
    const raw = Math.pow(book.size / 1450, 0.66) * (cjk ? 1.08 : 0.92)
    return { pages: Math.round(clamp(raw, 48, 920)), exact: false }
  }
  return { pages: 220, exact: false }
}

/**
 * Map page count to spine thickness (1 unit = 10 cm).
 * Produces an unmistakable ~5x range from slim chapbooks (~1.6 cm) to monumental hardcovers (~7.8 cm).
 */
export function bookThicknessFromPages(pages: number): number {
  const clamped = clamp(pages, 28, 1500)
  const norm = (clamped - 28) / (1500 - 28)
  return 0.165 + 0.615 * Math.pow(norm, 0.66)
}

export function computeBookDimensions(book: BookLengthInput): BookDimensions {
  const { pages, exact } = estimateBookPages(book)
  const seed = stableBookHash(`${book.id}|${book.title}`)
  const width = bookThicknessFromPages(pages)
  const thicknessFactor = clamp((width - 0.165) / (0.78 - 0.165), 0, 1)
  // Taller/deeper formats bias naturally toward hefty volumes while leaving crisp clearance for top-edge pinch tilt.
  const height = 1.98 + thicknessFactor * 0.2 + unitFloat(seed, 1) * 0.21
  const depth = 1.38 + thicknessFactor * 0.14 + unitFloat(seed, 2) * 0.12
  const zOffset = (unitFloat(seed, 3) - 0.52) * 0.08
  return { pages, exactPages: exact, width, height, depth, zOffset, seed }
}

export function packBooksIntoShelves<T extends BookLengthInput>(
  items: readonly T[],
  shelfInnerWidth: number,
  options?: { minRows?: number },
): ShelfLayoutResult<T> {
  const innerWidth = Math.max(3.6, shelfInnerWidth)
  const usableWidth = Math.max(1.2, innerWidth - SHELF_SIDE_PADDING * 2)
  const leftEdge = -innerWidth / 2 + SHELF_SIDE_PADDING
  const rightWall = innerWidth / 2 - SHELF_SIDE_PADDING
  const rows: ShelfRow<T>[] = []
  const placedBooks: PlacedBook<T>[] = []

  let currentRowIndex = 0
  let cursorX = leftEdge
  let currentRowBooks: PlacedBook<T>[] = []

  const flushRow = () => {
    const y = -currentRowIndex * SHELF_ROW_PITCH
    const contentRight = currentRowBooks.length
      ? currentRowBooks[currentRowBooks.length - 1].x + currentRowBooks[currentRowBooks.length - 1].dims.width / 2
      : leftEdge
    rows.push({
      index: currentRowIndex,
      y,
      books: currentRowBooks,
      contentRight,
      trailingSpace: Math.max(0, rightWall - contentRight),
    })
    currentRowIndex++
    cursorX = leftEdge
    currentRowBooks = []
  }

  for (let i = 0; i < items.length; i++) {
    const book = items[i]
    const dims = computeBookDimensions(book)
    const gap = currentRowBooks.length > 0 ? SHELF_BOOK_GAP : 0
    const needed = gap + dims.width
    if (currentRowBooks.length > 0 && cursorX + needed > leftEdge + usableWidth + 0.001) {
      flushRow()
    }
    const rowGap = currentRowBooks.length > 0 ? SHELF_BOOK_GAP : 0
    const x = cursorX + rowGap + dims.width / 2
    const placed: PlacedBook<T> = {
      book,
      index: i,
      row: currentRowIndex,
      x,
      shelfY: -currentRowIndex * SHELF_ROW_PITCH,
      dims,
    }
    currentRowBooks.push(placed)
    placedBooks.push(placed)
    cursorX = x + dims.width / 2
  }
  if (currentRowBooks.length > 0 || rows.length === 0) flushRow()

  const minRows = options?.minRows ?? 1
  while (rows.length < minRows) flushRow()

  const topY = SHELF_ROW_PITCH
  const bottomY = -(rows.length - 1) * SHELF_ROW_PITCH - SHELF_PLANK_THICKNESS
  return {
    rows,
    books: placedBooks,
    innerWidth,
    rowPitch: SHELF_ROW_PITCH,
    shelfThickness: SHELF_PLANK_THICKNESS,
    topY,
    bottomY,
  }
}

function readPageCache(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(PAGE_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 4 && v < 100000) out[k] = Math.round(v)
    }
    return out
  } catch {
    return {}
  }
}

export function readCachedPageCount(bookId: string): number | undefined {
  return readPageCache()[bookId]
}

export function rememberBookPageCount(bookId: string, pageCount: number): void {
  if (!bookId || !Number.isFinite(pageCount) || pageCount < 4) return
  try {
    if (typeof localStorage === 'undefined') return
    const cache = readPageCache()
    const rounded = Math.round(pageCount)
    if (cache[bookId] === rounded) return
    delete cache[bookId]
    cache[bookId] = rounded
    const keys = Object.keys(cache)
    if (keys.length > MAX_CACHED_BOOKS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_CACHED_BOOKS)) delete cache[oldKey]
    }
    localStorage.setItem(PAGE_CACHE_KEY, JSON.stringify(cache))
  } catch {
    /* Ignore quota/private-mode storage errors. */
  }
}
