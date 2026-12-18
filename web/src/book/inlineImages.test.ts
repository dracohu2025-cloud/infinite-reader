import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlineImageFootnotes } from './imageFootnotes.ts'
import { DEFAULT_LAYOUT, paginate } from './layout.ts'
import { rangeRects, renderPage } from './pageRender.ts'
import type { Block, ParsedBook } from './types.ts'

class MeasuringCanvas {
  getContext() {
    return {
      font: '22px serif',
      measureText(text: string) {
        const size = Number(/([\d.]+)px/.exec(this.font)?.[1] ?? 22)
        return { width: Array.from(text).length * size }
      },
    }
  }
}
Object.defineProperty(globalThis, 'OffscreenCanvas', { value: MeasuringCanvas, configurable: true })

test('inline rare CJK glyph images rejoin their paragraph without spacing, caption shrink, or offset drift', async () => {
  const blocks: Block[] = [
    { kind: 'p', flowId: 1, start: 0, text: '另一种看法，则认为是曹', runs: [{ text: '另一种看法，则认为是曹' }] },
    { kind: 'img', flowId: 1, start: 12, text: '', runs: [], img: { path: 'zi.png', alt: '頫' } },
    { kind: 'p', flowId: 1, start: 13, text: '。', runs: [{ text: '。' }] },
    { kind: 'p', flowId: 2, start: 15, text: '康熙又特命曹寅的胞弟曹荃（宣）之子曹', runs: [{ text: '康熙又特命曹寅的胞弟曹荃（宣）之子曹' }] },
    { kind: 'img', flowId: 2, start: 34, text: '', runs: [], img: { path: 'zi.png', alt: '頫' } },
    { kind: 'p', flowId: 2, start: 35, text: '过继给曹寅并继任织造之职。', runs: [{ text: '过继给曹寅并继任织造之职。' }] },
  ]
  const original = JSON.stringify(blocks)
  const sizes = new Map([['zi.png', { w: 120, h: 96 }]])
  const display = inlineImageFootnotes(blocks, sizes)
  assert.equal(display.length, 2)
  assert.equal(display[0].text, '另一种看法，则认为是曹。')
  assert.equal(display[1].text, '康熙又特命曹寅的胞弟曹荃（宣）之子曹过继给曹寅并继任织造之职。')

  const originalCreateBitmap = globalThis.createImageBitmap
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async () => ({ width: 120, height: 96, close() {} }),
  })
  try {
    const book: ParsedBook = {
      meta: { title: '红楼梦', author: '曹雪芹', language: 'zh-CN' },
      toc: [],
      chapters: [{ index: 0, href: 'ch1.xhtml', title: '前言', blocks, textLength: 49 }],
      getImage: async (p) => (p === 'zi.png' ? new Blob(['png'], { type: 'image/png' }) : null),
    }
    const cfg = { ...DEFAULT_LAYOUT, pageW: 640, pageH: 920 }
    const pag = await paginate(book, cfg)
    const contentPages = pag.pages.filter((p) => p.chapter === 0 && !p.special)
    assert.equal(contentPages.length, 1)
    const page = contentPages[0]
    assert.equal(page.images.length, 0, 'inline glyph must not become a standalone figure block')

    const lines = page.lines
    const firstGlyphLine = lines.find((l) => l.words.some((w) => w.inlineImage))!
    const glyphWord = firstGlyphLine.words.find((w) => w.inlineImage)!
    const idx = firstGlyphLine.words.indexOf(glyphWord)
    assert.equal(firstGlyphLine.words[idx - 1].text, '曹')
    assert.equal(firstGlyphLine.words[idx - 1].space, false, 'no stray space before inline Chinese glyph')
    assert.equal(firstGlyphLine.words[idx + 1].text, '。')
    assert.equal(glyphWord.s, 11)
    assert.equal(glyphWord.e, 13)
    assert.equal(firstGlyphLine.words[idx + 1].s, 13)
    assert.equal(firstGlyphLine.words[idx + 1].size, cfg.fontSize, 'period stays full body size instead of caption size')
    assert.ok(glyphWord.inlineImage!.h > 0 && glyphWord.inlineImage!.h <= cfg.fontSize * 1.1)
    assert.ok(glyphWord.w > cfg.fontSize && glyphWord.w < cfg.fontSize * 1.35, 'aspect ratio preserved at text size')

    // Highlight spanning across inline glyph covers it continuously and pageForOffset finds it.
    assert.equal(pag.pageForOffset(0, 12), page.index)
    const rects = rangeRects(page, 9, 14)
    assert.equal(rects.length, 1)
    assert.ok(rects[0].x1 - rects[0].x0 >= cfg.fontSize * 2.5)
    assert.equal(JSON.stringify(blocks), original, 'source blocks remain immutable')

    // Paint through renderPage with a mocked Bitmap canvas context to confirm multiply drawImage runs cleanly.
    const draws: { w: number; h: number }[] = []
    class PaintCanvas {
      width = 1280
      height = 1840
      getContext() {
        return {
          scale() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
          bezierCurveTo() {}, closePath() {}, arc() {}, stroke() {}, fill() {}, save() {}, restore() {}, translate() {},
          fillText() {}, roundRect() {},
          measureText(text: string) { return { width: Array.from(text).length * 22 } },
          createLinearGradient() { return { addColorStop() {} } },
          drawImage(_bmp: unknown, _x: number, _y: number, w: number, h: number) { draws.push({ w, h }) },
          font: '22px serif', textBaseline: 'alphabetic', textAlign: 'left', fillStyle: '#000', strokeStyle: '#000',
          lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1, globalCompositeOperation: 'source-over', filter: 'none',
        }
      }
    }
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: PaintCanvas, configurable: true })
    renderPage(page, {
      cfg, scale: 2, bookTitle: '红楼梦', author: '曹雪芹', marks: [],
      images: new Map([['zi.png', { width: 120, height: 96, close() {} } as unknown as ImageBitmap]]),
    })
    assert.equal(draws.length, 2)
    assert.ok(draws.every((d) => d.h < 24 && d.w < 30))
  } finally {
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: MeasuringCanvas, configurable: true })
    if (originalCreateBitmap) Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: originalCreateBitmap })
    else Reflect.deleteProperty(globalThis, 'createImageBitmap')
  }
})

test('explicit block illustrations, <br>-isolated figures, and large in-paragraph photos remain block images', async () => {
  const blocks: Block[] = [
    { kind: 'p', flowId: 1, start: 0, text: '附图如下：', runs: [{ text: '附图如下：' }] },
    { kind: 'img', flowId: 1, start: 6, text: '', runs: [], img: { path: 'photo.jpg', alt: '插图' } },
    { kind: 'p', flowId: 1, start: 7, text: '注：图片', runs: [{ text: '注：图片' }] },
    { kind: 'p', flowId: 2, start: 12, text: '带换行隔离：', runs: [{ text: '带换行隔离：' }] },
    { kind: 'img', flowId: 2, start: 19, text: '', runs: [], img: { path: 'badge.png', alt: '', isolated: true } },
    { kind: 'p', flowId: 3, start: 20, text: '显式块图：', runs: [{ text: '显式块图：' }] },
    { kind: 'img', flowId: 3, start: 26, text: '', runs: [], img: { path: 'explicit.png', alt: '', block: true } },
  ]
  const sizes = new Map([['photo.jpg', { w: 500, h: 350 }], ['badge.png', { w: 96, h: 96 }], ['explicit.png', { w: 96, h: 96 }]])
  const display = inlineImageFootnotes(blocks, sizes)
  assert.equal(display.filter((b) => b.kind === 'img').length, 3)
})

test('inline image never causes trailing Chinese closing punctuation to start a line', async () => {
  const blocks: Block[] = [
    { kind: 'p', flowId: 1, start: 0, text: '一二三四五', runs: [{ text: '一二三四五' }] },
    { kind: 'img', flowId: 1, start: 6, text: '', runs: [], img: { path: 'zi.png', alt: '頫', inline: true, widthEm: 1, heightEm: 1 } },
    { kind: 'p', flowId: 1, start: 7, text: '。', runs: [{ text: '。' }] },
  ]
  const cfg = { ...DEFAULT_LAYOUT, pageW: 200, pageH: 400, marginInner: 30, marginOuter: 30, fontSize: 20, lineHeight: 1.5 }
  // avail = 140px = 7 chars; indent = 40px -> first line holds 5 chars; [img] + '。' wrap together cleanly or '。' hangs.
  const book: ParsedBook = {
    meta: { title: 'Test', author: '', language: 'zh' },
    toc: [],
    chapters: [{ index: 0, href: 'c1', title: '', blocks, textLength: 8 }],
    getImage: async () => null,
  }
  const pag = await paginate(book, cfg)
  const lines = pag.pages.filter((p) => !p.special).flatMap((p) => p.lines)
  for (const line of lines) {
    assert.notEqual(line.words[0]?.text, '。', 'closing period after inline glyph must never start a line')
  }
})

test('English inline symbol preserves surrounding word spaces at zero extra offset cost', async () => {
  const blocks: Block[] = [
    { kind: 'p', flowId: 1, start: 0, text: 'See', runs: [{ text: 'See' }] },
    { kind: 'img', flowId: 1, start: 4, text: '', runs: [], img: { path: 'sym.png', alt: '★', inline: true, heightEm: 1, spaceBefore: true, spaceAfter: true } },
    { kind: 'p', flowId: 1, start: 5, text: 'here.', runs: [{ text: 'here.' }] },
  ]
  const book: ParsedBook = {
    meta: { title: 'English', author: '', language: 'en' },
    toc: [],
    chapters: [{ index: 0, href: 'c1', title: '', blocks, textLength: 10 }],
    getImage: async () => null,
  }
  const pag = await paginate(book, { ...DEFAULT_LAYOUT, pageW: 500, pageH: 600 })
  const words = pag.pages.filter((p) => !p.special).flatMap((p) => p.lines.flatMap((l) => l.words))
  assert.equal(words[0].text, 'See')
  assert.equal(words[0].space, true)
  assert.equal(words[0].s, 0)
  assert.equal(words[0].e, 3)
  assert.ok(words[1].inlineImage)
  assert.equal(words[1].space, true)
  assert.equal(words[1].s, 3)
  assert.equal(words[1].e, 5)
  assert.equal(words[2].text, 'here.')
  assert.equal(words[2].s, 5)
})
