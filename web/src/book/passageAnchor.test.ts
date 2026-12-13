import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatPassageAnchorLabel,
  formatPassageAnchorMarkdown,
  openPassageAnchorHref,
  parsePassageAnchor,
} from './passageAnchor.ts'

const BOOK_UUID = '070a45b5-7a9b-4e38-b88e-3f9cd7bb2ee0'

test('parses valid cross-book passage anchors for cloud UUIDs and local books', () => {
  const full = `https://ereader.space/book/${BOOK_UUID.toUpperCase()}#passage=12:100:130`
  const parsed = parsePassageAnchor(full)
  assert.deepEqual(parsed, {
    bookId: BOOK_UUID,
    locator: { chapter: 12, start: 100, end: 130 },
    path: `/book/${BOOK_UUID}#passage=12:100:130`,
    url: `https://ereader.space/book/${BOOK_UUID}#passage=12:100:130`,
  })

  const rel = parsePassageAnchor('/book/bk_sample123#passage=0:5:25')
  assert.deepEqual(rel, {
    bookId: 'bk_sample123',
    locator: { chapter: 0, start: 5, end: 25 },
    path: '/book/bk_sample123#passage=0:5:25',
    url: '/book/bk_sample123#passage=0:5:25',
  })
  assert.equal(
    openPassageAnchorHref('/book/bk_sample123#passage=0:5:25', 'https://ereader.space/'),
    'https://ereader.space/book/bk_sample123#passage=0:5:25',
  )
})

test('rejects unsafe schemes, unrelated links, query overrides, and malformed passage ranges', () => {
  for (const raw of [
    '',
    '/relative',
    '#passage=0:1:2',
    'javascript:alert(1)',
    'data:text/html,<script>',
    'file:///book/abc#passage=0:1:2',
    'https://ereader.space/shelf#passage=0:1:2',
    `https://ereader.space/book/${BOOK_UUID}`,
    `https://ereader.space/book/${BOOK_UUID}?sample=alice#passage=0:1:2`,
    `https://ereader.space/book/${BOOK_UUID}#passage=3:20:20`,
    `https://ereader.space/book/${BOOK_UUID}#passage=3:30:10`,
    'https://ereader.space/book/..#passage=0:1:2',
  ]) {
    assert.equal(parsePassageAnchor(raw), null, raw)
  }
})

test('formats portable Markdown anchor links without breaking brackets or line breaks', () => {
  const md = formatPassageAnchorMarkdown({
    bookId: BOOK_UUID,
    bookTitle: '朝鲜战争[修订版]',
    quote: '沿着三八线南侧\n连接永平、[华川]、杨口……',
    locator: { chapter: 4, start: 50, end: 92 },
    origin: 'https://ereader.space',
  })
  assert.equal(
    md,
    `[《朝鲜战争 修订版》 · “沿着三八线南侧 连接永平、 华川 、杨口……”](https://ereader.space/book/${BOOK_UUID}#passage=4:50:92)`,
  )
  assert.equal(formatPassageAnchorLabel('', '', '书籍段落锚点'), '书籍段落锚点')
})
