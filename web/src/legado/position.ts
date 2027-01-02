import type { Novel, Part } from '../book/novel.ts'

export type Identity = { name: string; author: string; key?: string }
export type PhoneBook = Identity & { key: string; count: number | null }
export type Position = { chapter: number; start: number }
export type Point = {
  name: string; author: string; durChapterTitle: string | null
  durChapterTime: number; durChapterIndex: number; durChapterPos: number
}
export type Source = 'phone' | 'dav'
export type Snapshot = { source: Source; value: Point | null }
export type Link = {
  book: Identity; hidden: boolean; raw: boolean; auto: boolean
  // Last synced position, used only to skip idle checks.
  base: Point | null
}
export const beginning = { chapter: 0, start: 0 }

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('mismatch')
}
function section(novel: Novel, i: number) {
  const part = novel.parts[i] as Part & { isVolume?: boolean }
  check(Number.isSafeInteger(i) && part?.index === i && part.title &&
    !/[\n\r]/.test(part.title) && !/\r|<img\b|<usehtml>|\[newpage\]/i.test(part.body))
  return part
}
function heading(part: Part & { isVolume?: boolean }, link: Link) {
  return link.hidden && !part.isVolume && part.body ? 0 : part.title.length + 1
}
function valid(text: string, offset: number) {
  check(Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length &&
    !(/[\ud800-\udbff]/.test(text[offset - 1]) && /[\udc00-\udfff]/.test(text[offset])))
  return offset
}

// Phone chapters already include paragraph indentation. A TXT copied by hand
// has raw whitespace instead. Map its nonempty paragraphs to two-space indents.
function offset(body: string, pos: number, raw: boolean, toPhone: boolean) {
  check(Number.isSafeInteger(pos) && pos >= 0)
  if (raw) {
    let n = pos
    for (const match of body.matchAll(/\n{2,}/g)) {
      if (match.index >= (toPhone ? pos : n)) break
      n += toPhone ? 1 - Math.min(match[0].length, pos - match.index) : match[0].length - 1
    }
    return n
  }
  let source = 0, phone = 0
  for (const line of body.split('\n')) {
    const text = line.trim()
    if (text) {
      const first = source + line.length - line.trimStart().length
      const [from, to, min] = toPhone ? [first, phone + 2, phone] : [phone + 2, first, source]
      if (pos <= from + text.length) return Math.max(min, to + pos - from)
      phone += text.length + 3
    }
    source += line.length + 1
  }
  check(toPhone || pos <= Math.max(phone - 1, 0))
  return toPhone ? Math.max(phone - 1, 0) : body.length
}
export function locate(novel: Novel, link: Link, p: Point): Position {
  const part = section(novel, p.durChapterIndex)
  check(p.name === link.book.name && p.author === link.book.author &&
    (p.durChapterTitle === part.title || (link.raw && !p.durChapterTitle)))
  const head = heading(part, link)
  const pos = p.durChapterPos
  const start = pos === 0 || pos < head ? valid(part.title, pos)
    : part.title.length + 1 + valid(part.body, offset(part.body, pos - head, link.raw, false))
  check(part.body || start <= part.title.length)
  return { chapter: part.index, start }
}
export function encode(novel: Novel, link: Link, at: Position): Point {
  const part = section(novel, at.chapter)
  const head = heading(part, link)
  const pos = at.start <= part.title.length ? (head ? valid(part.title, at.start) : 0)
    : head + offset(part.body, valid(part.body, at.start - part.title.length - 1), link.raw, true)
  return { name: link.book.name, author: link.book.author, durChapterIndex: at.chapter,
    durChapterTitle: part.title, durChapterPos: pos, durChapterTime: Date.now() }
}
export function same(a: Position, b: Position) {
  return a.chapter === b.chapter && a.start === b.start
}
function compare(a: Point, b: Point) {
  return a.durChapterIndex - b.durChapterIndex || a.durChapterPos - b.durChapterPos
}
export function equal(a: Point | null | undefined, b: Point | null, source: Source) {
  // Some WebDAV clients refresh the timestamp without moving the cursor.
  return a === b || (!!a && !!b && a.name === b.name && a.author === b.author &&
    !compare(a, b) && a.durChapterTitle === b.durChapterTitle &&
    (source === 'dav' || a.durChapterTime === b.durChapterTime))
}
// Match Legado's enhanced sync. Both positions are in phone coordinates.
// Timestamps and previous sync sources never determine reading order.
export function decide(local: Point, remote: Point | null) {
  if (remote === null) return 'push'
  const order = compare(local, remote)
  return order < 0 ? 'ask' : order > 0 ? 'push' : 'same'
}
