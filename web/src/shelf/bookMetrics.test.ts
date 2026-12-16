import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bookThicknessFromPages,
  computeBookDimensions,
  estimateBookPages,
  isCjkBook,
  packBooksIntoShelves,
} from './bookMetrics.ts'

test('isCjkBook detects language tags and CJK titles', () => {
  assert.equal(isCjkBook({ language: 'zh-CN', title: 'Sample' }), true)
  assert.equal(isCjkBook({ language: 'ja', title: 'Kokoro' }), true)
  assert.equal(isCjkBook({ language: '', title: '红楼梦' }), true)
  assert.equal(isCjkBook({ language: 'en', title: "Alice's Adventures in Wonderland" }), false)
})

test('estimateBookPages prefers exact measured pageCount over chunk and size estimates', () => {
  const exact = estimateBookPages({
    id: 'b1',
    title: '短篇集',
    language: 'zh-CN',
    pageCount: 142,
    chunkCount: 800,
    size: 20_000_000,
  })
  assert.deepEqual(exact, { pages: 142, exact: true })

  const fromChunksZh = estimateBookPages({
    id: 'b2',
    title: '长篇小说',
    language: 'zh-CN',
    chunkCount: 300,
    chapterCount: 20,
    size: 500_000,
  })
  const fromChunksEn = estimateBookPages({
    id: 'b3',
    title: 'Long English Novel',
    language: 'en',
    chunkCount: 300,
    chapterCount: 20,
    size: 500_000,
  })
  assert.equal(fromChunksZh.exact, false)
  assert.equal(fromChunksEn.exact, false)
  assert.ok(fromChunksZh.pages > fromChunksEn.pages, 'same char chunks produce more CJK pages than Latin pages')
  assert.ok(fromChunksZh.pages > 400 && fromChunksZh.pages < 520)
  assert.ok(fromChunksEn.pages > 160 && fromChunksEn.pages < 240)
})

test('bookThicknessFromPages scales monotonically with strong visual contrast', () => {
  const thin = bookThicknessFromPages(50)
  const medium = bookThicknessFromPages(280)
  const thick = bookThicknessFromPages(900)
  const huge = bookThicknessFromPages(1500)
  assert.ok(thin < medium && medium < thick && thick < huge)
  assert.ok(thick / thin >= 2.8, `expected dramatic thin-vs-thick contrast, got ${(thick / thin).toFixed(2)}x`)
  assert.ok(huge / thin >= 3.8, `expected huge-vs-thin contrast, got ${(huge / thin).toFixed(2)}x`)
})

test('packBooksIntoShelves packs variable-thickness books without overlap across rows', () => {
  const books = [
    { id: '1', title: '薄书一', language: 'zh-CN', pageCount: 60 },
    { id: '2', title: '巨著二', language: 'zh-CN', pageCount: 1200 },
    { id: '3', title: '中篇三', language: 'zh-CN', pageCount: 320 },
    { id: '4', title: '巨著四', language: 'en', pageCount: 1100 },
    { id: '5', title: '诗集五', language: 'zh-CN', pageCount: 48 },
    { id: '6', title: '史书六', language: 'zh-CN', pageCount: 820 },
  ]
  const layout = packBooksIntoShelves(books, 4.2, { minRows: 2 })
  assert.equal(layout.books.length, books.length)
  assert.ok(layout.rows.length >= 2)
  for (const row of layout.rows) {
    for (let i = 1; i < row.books.length; i++) {
      const prev = row.books[i - 1]
      const cur = row.books[i]
      const prevRight = prev.x + prev.dims.width / 2
      const curLeft = cur.x - cur.dims.width / 2
      assert.ok(curLeft > prevRight, `books must not overlap: ${prevRight} >= ${curLeft}`)
    }
  }
  const slimDims = computeBookDimensions(books[0])
  const thickDims = computeBookDimensions(books[1])
  assert.ok(thickDims.width > slimDims.width * 3, '1200p book must be visibly much thicker than 60p book')
})
