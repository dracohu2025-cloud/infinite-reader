import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeTocIndex, type VisibleTocPage } from './activeToc.ts'
import type { Chapter, TocItem } from './types.ts'

const chapter = (index: number, starts: number[]): Chapter => ({
  index,
  href: `ch${index}.xhtml`,
  title: `Chapter ${index + 1}`,
  blocks: starts.map((start) => ({ kind: 'p', runs: [], text: 'x', start })),
  textLength: (starts.at(-1) ?? 0) + 100,
})

const page = (
  ch: number,
  start: number,
  end: number,
  extra: Partial<VisibleTocPage> = {},
): VisibleTocPage => ({
  chapter: ch,
  start,
  end,
  chapterStart: start === 0,
  ...extra,
})

test('returns -1 when TOC is empty or only title/blank pages are visible', () => {
  const chapters = [chapter(0, [0])]
  const toc: TocItem[] = [{ title: 'Chapter 1', chapter: 0, level: 0 }]
  assert.equal(activeTocIndex([], chapters, [page(0, 0, 200)]), -1)
  assert.equal(activeTocIndex(toc, chapters, []), -1)
  assert.equal(activeTocIndex(toc, chapters, [undefined, page(0, 0, 0, { special: 'title' })]), -1)
  assert.equal(activeTocIndex(toc, chapters, [page(0, 0, 0, { blank: true })]), -1)
})

test('tracks chapter and sub-chapter block anchors on desktop spreads and phone pages', () => {
  const chapters = [
    chapter(0, [0, 300, 900]),
    chapter(1, [0, 400]),
    chapter(2, [0]),
  ]
  const toc: TocItem[] = [
    { title: 'Chapter 1', chapter: 0, block: 0, level: 0 },
    { title: 'Section 1.1', chapter: 0, block: 1, level: 1 },
    { title: 'Section 1.2', chapter: 0, block: 2, level: 1 },
    { title: 'Chapter 2', chapter: 1, block: 0, level: 0 },
    { title: 'Section 2.1', chapter: 1, block: 1, level: 1 },
    { title: 'Chapter 3', chapter: 2, block: 0, level: 0 },
  ]

  // Blank left padding + first page of Chapter 1
  assert.equal(activeTocIndex(toc, chapters, [page(0, 0, 0, { special: 'blank' }), page(0, 0, 250)]), 0)
  // Spread spanning Section 1.1 on right page
  assert.equal(activeTocIndex(toc, chapters, [page(0, 0, 250), page(0, 250, 500, { chapterStart: false })]), 1)
  // Single phone page inside Section 1.2
  assert.equal(activeTocIndex(toc, chapters, [page(0, 850, 1200, { chapterStart: false })]), 2)
  // Right page starts Chapter 2 while left finishes Chapter 1 -> Chapter 2 is active
  assert.equal(
    activeTocIndex(toc, chapters, [page(0, 900, 1100, { chapterStart: false }), page(1, 0, 300, { chapterStart: true })]),
    3,
  )
  // Two single-page chapters side-by-side -> keep leading left chapter
  assert.equal(
    activeTocIndex(toc, chapters, [page(1, 0, 200, { chapterStart: true }), page(2, 0, 200, { chapterStart: true })]),
    3,
  )
  // Deep into Chapter 2 past Section 2.1
  assert.equal(
    activeTocIndex(toc, chapters, [page(1, 500, 800, { chapterStart: false }), page(1, 800, 1100, { chapterStart: false })]),
    4,
  )
})

test('falls back to the enclosing TOC entry when a chapter has no direct TOC item and prefers the deeper item at equal offsets', () => {
  const chapters = [chapter(0, [0]), chapter(1, [0]), chapter(2, [0])]
  const toc: TocItem[] = [
    { title: 'Part I', chapter: 0, block: 0, level: 0 },
    { title: 'Chapter 1', chapter: 0, block: 0, level: 1 },
    { title: 'Chapter 3', chapter: 2, block: 0, level: 1 },
  ]
  // Equal chapter+offset selects the more specific nested chapter.
  assert.equal(activeTocIndex(toc, chapters, [page(0, 0, 200)]), 1)
  // Chapter 1 (index 1) has no explicit TOC row -> encloses under Chapter 1 (toc index 1).
  assert.equal(activeTocIndex(toc, chapters, [page(1, 0, 200)]), 1)
  // Chapter 2 (index 2) matches Chapter 3 (toc index 2).
  assert.equal(activeTocIndex(toc, chapters, [page(2, 0, 200)]), 2)
})
