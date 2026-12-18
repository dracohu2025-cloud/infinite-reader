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

test('inline quote / commentary runs use quoteFont, scaled size, paper ink, and single pale wash without altering offsets', async () => {
  const blocks: Block[] = [
    {
      kind: 'p',
      start: 0,
      text: '那些人只嚷：“快请出甄爷来！”一丝不乱。封肃忙陪笑道。',
      runs: [
        { text: '那些人只嚷：“快请出甄爷来！”' },
        { text: '一丝不乱。', inlineQuote: { color: '#7a251d', scale: 0.88, quoteFont: true } },
        { text: '封肃忙陪笑道。' },
      ],
    },
    {
      kind: 'quote',
      literary: { role: 'quote', group: 1, first: true, last: true },
      start: 28,
      text: '整段引用保留块级竖线。',
      runs: [{ text: '整段引用保留块级竖线。', inlineQuote: { color: '#2b4c7e', scale: 0.88, quoteFont: true } }],
    },
  ]
  const book: ParsedBook = {
    meta: { title: '脂评测试', author: '', language: 'zh-CN' },
    toc: [],
    chapters: [{ index: 0, href: 'ch1.xhtml', title: '', blocks, textLength: 39 }],
    getImage: async () => null,
  }
  const cfg = { ...DEFAULT_LAYOUT, pageW: 640, pageH: 920, family: 'Body Serif', quoteFamily: 'Quote Kai' }
  const pag = await paginate(book, cfg)
  const page = pag.pages.find((p) => p.chapter === 0 && !p.special)!

  const inlineLine = page.lines.find((l) => l.words.some((w) => w.inlineQuote))!
  const proseWords = inlineLine.words.filter((w) => !w.inlineQuote)
  const quoteWords = inlineLine.words.filter((w) => w.inlineQuote)
  assert.ok(proseWords.length > 0 && quoteWords.length === 5)
  assert.ok(proseWords.every((w) => w.font.includes('Body Serif') && w.size === cfg.fontSize))
  assert.ok(quoteWords.every((w) => w.font.includes('Quote Kai') && Math.abs(w.size - cfg.fontSize * 0.88) < 0.05))
  assert.equal(quoteWords.map((w) => w.text).join(''), '一丝不乱。')
  assert.equal(blocks[0].text.slice(quoteWords[0].s, quoteWords.at(-1)!.e), '一丝不乱。')

  // Block quotes do not double-shrink nested inlineQuote scale.
  const blockQuoteLine = page.lines.find((l) => l.quoteDecoration)!
  assert.ok(blockQuoteLine.words.every((w) => Math.abs(w.size - cfg.fontSize * 0.9) < 0.05))

  // Verify pale wash is painted once per contiguous inline-quote span (and skipped inside quoteDecoration),
  // while text ink honors the commentary color.
  const washFills: number[] = []
  const drawnText: { text: string; fillStyle: string }[] = []
  class PaintCanvas {
    width = 1280
    height = 1840
    getContext() {
      const ctx = {
        scale() {},
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        quadraticCurveTo() {},
        bezierCurveTo() {},
        closePath() { washFills.push(1) },
        arc() {},
        stroke() {},
        fill() {},
        save() {},
        restore() {},
        translate() {},
        roundRect() {},
        drawImage() {},
        measureText(text: string) { return { width: Array.from(text).length * 22 } },
        createLinearGradient() { return { addColorStop() {} } },
        fillText(text: string) { drawnText.push({ text, fillStyle: ctx.fillStyle }) },
        font: '22px serif',
        textBaseline: 'alphabetic',
        textAlign: 'left',
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        filter: 'none',
      }
      return ctx
    }
  }
  Object.defineProperty(globalThis, 'OffscreenCanvas', { value: PaintCanvas, configurable: true })
  try {
    renderPage(page, { cfg, scale: 2, bookTitle: '脂评测试', author: '', marks: [], images: new Map() })
  } finally {
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: MeasuringCanvas, configurable: true })
  }
  assert.equal(washFills.length, 1, 'one continuous rounded wash pill per line segment')
  assert.equal(drawnText.find((d) => d.text === '一')?.fillStyle, '#7a251d')
  assert.equal(drawnText.find((d) => d.text === '封')?.fillStyle, '#241c15')
})

test('inline badge image inside commentary span merges with inlineQuote style and keeps highlight rects continuous', async () => {
  const iq = { color: '#7a251d', scale: 0.86, quoteFont: true }
  const blocks: Block[] = [
    { kind: 'p', flowId: 1, start: 0, text: '快请出甄爷来！', runs: [{ text: '快请出甄爷来！' }] },
    { kind: 'img', flowId: 1, start: 8, text: '', runs: [], img: { path: 'jia-ce.png', alt: '甲侧', inline: true, widthEm: 1, heightEm: 1, inlineQuote: iq } },
    { kind: 'p', flowId: 1, start: 9, text: '一丝不乱。', runs: [{ text: '一丝不乱。', inlineQuote: iq }] },
    { kind: 'p', flowId: 1, start: 15, text: '封肃忙陪笑道。', runs: [{ text: '封肃忙陪笑道。' }] },
  ]
  const display = inlineImageFootnotes(blocks, new Map([['jia-ce.png', { w: 48, h: 48 }]]))
  assert.equal(display.length, 1)
  assert.equal(display[0].runs[1].inlineImage?.inlineQuote?.color, '#7a251d')

  const book: ParsedBook = {
    meta: { title: '脂评徽章', author: '', language: 'zh-CN' },
    toc: [],
    chapters: [{ index: 0, href: 'ch1.xhtml', title: '', blocks, textLength: 22 }],
    getImage: async () => null,
  }
  const cfg = { ...DEFAULT_LAYOUT, pageW: 640, pageH: 920 }
  const pag = await paginate(book, cfg)
  const page = pag.pages.find((p) => p.chapter === 0 && !p.special)!
  const badgeWord = page.lines.flatMap((l) => l.words).find((w) => w.inlineImage)!
  assert.equal(badgeWord.inlineQuote?.color, '#7a251d')
  assert.ok(Math.abs(badgeWord.size - cfg.fontSize * 0.86) < 0.05)
  assert.ok(badgeWord.w < cfg.fontSize, 'badge scales down cleanly with inlineQuote scale')
  assert.equal(rangeRects(page, 6, 16).length, 1)
})
