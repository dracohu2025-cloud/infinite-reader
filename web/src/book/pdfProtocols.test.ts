import assert from 'node:assert/strict'
import test from 'node:test'
import {
  analyzeTextHealth,
  classifyPdfProfile,
  detectBookFormat,
  isEpubBytes,
  isPdfBytes,
  needsOcrProfile,
  samplePageNumbers,
} from '../../../shared/pdfProfile.ts'
import {
  bookPageHeightForAspect,
  buildLogicalPages,
  computeDominantAspect,
  logicalToPhysicalPage,
  logicalTurnedToPhysical,
  physicalToLogicalPage,
  physicalTurnedToLogical,
} from '../../../shared/pdfLayout.ts'
import { canonicalChapterPlainText, isCanonicalDocV1 } from '../../../shared/canonicalDoc.ts'
import { buildReflowDocFromPdfPages } from '../../../shared/pdfReflow.ts'
import {
  encodePdfCropAssetId,
  isPdfCropAssetId,
  mapSubCropBbox,
  parsePdfCropAssetId,
} from '../../../shared/pdfCrop.ts'
import {
  chunkOcrBatches,
  estimateOcrBilledPages,
  parsePageRanges,
  resolveOcrTargetPages,
} from '../../../shared/pdfOcr.ts'
import { canonicalDocToParsedBook } from './canonical.ts'
import { formatLatexToUnicode } from './mathRender.ts'
import {
  findQuoteSpan,
  projectAnnotationsForOriginal,
  projectAnnotationsForReflow,
} from './pdf/annotationBridge.ts'
import { buildOcrPageOverlay, detectCanvasInkLines, type OcrOverlaySurface } from './pdf/textNormalize.ts'
import { markBand } from './pageRender.ts'
import type { Annotation } from './annotations.ts'
import type { Paginated } from './layout.ts'
import type { ParsedBook } from './types.ts'

test('detectBookFormat validates magic headers accurately', () => {
  const pdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj')
  const pdfWithPreamble = new Uint8Array([...new TextEncoder().encode('garbage-preamble-'), ...pdf])
  const epub = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  const random = new TextEncoder().encode('hello world')

  assert.equal(isPdfBytes(pdf), true)
  assert.equal(isPdfBytes(pdfWithPreamble), true)
  assert.equal(isEpubBytes(epub), true)
  assert.equal(detectBookFormat(pdf, 'book.epub'), 'pdf')
  assert.equal(detectBookFormat(epub, 'book.pdf'), 'epub')
  assert.equal(detectBookFormat(random, 'fake.pdf'), null)
})

test('samplePageNumbers skips covers on long books and stays bounded', () => {
  assert.deepEqual(samplePageNumbers(5), [1, 2, 3, 4, 5])
  const samples = samplePageNumbers(200, 12)
  assert.equal(samples.length, 12)
  assert.equal(samples[0], 2)
  assert.equal(samples[samples.length - 1], 199)
})

test('analyzeTextHealth flags PUA/replacement/CID garbage and Latin fragmentation', () => {
  const cleanZh = analyzeTextHealth('第一章 历史与地理的交汇。在漫长的岁月中，河流塑造了城市的格局。')
  assert.equal(cleanZh.garbageRatio, 0)
  assert.ok(cleanZh.cjkRatio > 0.8)

  const garbled = analyzeTextHealth('\uE001\uE002\uFFFD(cid:12)(cid:45)正常文字很少')
  assert.ok(garbled.garbageRatio > 0.3)

  const fragmented = analyzeTextHealth('T h e q u i c k b r o w n f o x j u m p s o v e r t h e l a z y d o g s')
  assert.ok(fragmented.fragmentationScore > 0.8)
})

test('classifyPdfProfile covers all 8 real-world PDF profiles', () => {
  const prose = '这是一段排印清晰、包含完整中文文本层的数字原生书籍正文内容，用于验证自动分类器能够准确识别良好排版的文档，而不会误判为扫描件或乱码文件。'

  // 1. digital_good
  const digital = classifyPdfProfile({
    pageCount: 120,
    probes: Array.from({ length: 10 }, (_, i) => ({
      pageNumber: i + 2,
      width: 595,
      height: 842,
      text: prose.repeat(3),
    })),
  })
  assert.equal(digital.profile, 'digital_good')
  assert.equal(digital.recommendedPresentation.spreadParity, 'cover_right')
  assert.equal(needsOcrProfile(digital.profile), false)

  // 2. scanned_image
  const scanned = classifyPdfProfile({
    pageCount: 240,
    probes: Array.from({ length: 10 }, (_, i) => ({
      pageNumber: i + 2,
      width: 600,
      height: 860,
      text: '',
      fullPageImageRatio: 0.96,
    })),
  })
  assert.equal(scanned.profile, 'scanned_image')
  assert.equal(needsOcrProfile(scanned.profile), true)

  // 3. scanned_with_ocr_layer (Sandwich PDF with Tr=3 invisible text + scan image)
  const sandwich = classifyPdfProfile({
    pageCount: 300,
    probes: Array.from({ length: 10 }, (_, i) => ({
      pageNumber: i + 2,
      width: 600,
      height: 850,
      text: prose,
      fullPageImageRatio: 0.94,
      invisibleTextRatio: 0.92,
    })),
  })
  assert.equal(sandwich.profile, 'scanned_with_ocr_layer')
  assert.equal(needsOcrProfile(sandwich.profile), true)

  // 4. digital_garbled
  const garbled = classifyPdfProfile({
    pageCount: 80,
    probes: Array.from({ length: 8 }, (_, i) => ({
      pageNumber: i + 2,
      width: 595,
      height: 842,
      text: '\uE010\uE011\uFFFD\uE012'.repeat(30),
    })),
  })
  assert.equal(garbled.profile, 'digital_garbled')
  assert.equal(needsOcrProfile(garbled.profile), true)

  // 5. hybrid (some digital pages, some scanned plates)
  const hybrid = classifyPdfProfile({
    pageCount: 50,
    probes: [
      { pageNumber: 2, width: 595, height: 842, text: prose.repeat(3) },
      { pageNumber: 3, width: 595, height: 842, text: prose.repeat(3) },
      { pageNumber: 4, width: 595, height: 842, text: '', fullPageImageRatio: 0.95 },
      { pageNumber: 5, width: 595, height: 842, text: prose.repeat(3) },
      { pageNumber: 6, width: 595, height: 842, text: '', fullPageImageRatio: 0.92 },
    ],
  })
  assert.equal(hybrid.profile, 'hybrid')
  assert.deepEqual(hybrid.meta.missingTextPages, [4, 6])

  // 5b. illustrated digital book with chapter dividers, blank pages, and captioned maps must stay digital_good (no OCR needed)
  const illustratedDigital = classifyPdfProfile({
    pageCount: 372,
    probes: [
      ...Array.from({ length: 15 }, (_, i) => ({
        pageNumber: i * 20 + 5,
        width: 595,
        height: 842,
        text: prose.repeat(5),
        fullPageImageRatio: 0,
      })),
      { pageNumber: 9, width: 595, height: 842, text: '第一章 古代以前：中国地区考古略说', fullPageImageRatio: 0 },
      { pageNumber: 17, width: 595, height: 842, text: '现代人类扩散路线图', fullPageImageRatio: 0.35 },
      { pageNumber: 52, width: 595, height: 842, text: '第二章 中国文化的黎明', fullPageImageRatio: 0 },
      { pageNumber: 84, width: 595, height: 842, text: '两河与埃及地形图', fullPageImageRatio: 0.42 },
      { pageNumber: 100, width: 595, height: 842, text: '', fullPageImageRatio: 0 },
    ],
  })
  assert.equal(illustratedDigital.profile, 'digital_good')
  assert.equal(needsOcrProfile(illustratedDigital.profile), false)
  assert.deepEqual(illustratedDigital.meta.missingTextPages, [])

  // 6. slide_landscape (16:9 presentation)
  const slides = classifyPdfProfile({
    pageCount: 35,
    probes: Array.from({ length: 8 }, (_, i) => ({
      pageNumber: i + 1,
      width: 960,
      height: 540,
      text: 'Quarterly Architecture Review • Key Milestones • Next Steps',
      fullPageImageRatio: 0.2,
      hasCenterGutter: false,
    })),
  })
  assert.equal(slides.profile, 'slide_landscape')
  assert.equal(slides.recommendedPresentation.spreadParity, 'single_sheet')

  // 7. 2-up spread scan + vertical RTL detection
  const ancientSpread = classifyPdfProfile({
    pageCount: 180,
    viewerDirection: 'R2L',
    probes: Array.from({ length: 8 }, (_, i) => ({
      pageNumber: i + 2,
      width: 1180,
      height: 840,
      text: '',
      fullPageImageRatio: 0.97,
      hasCenterGutter: true,
      verticalTextRatio: 0.9,
    })),
  })
  assert.equal(ancientSpread.profile, 'scanned_image')
  assert.equal(ancientSpread.meta.spreadScanned, true)
  assert.equal(ancientSpread.meta.readingDirection, 'rtl')
  assert.equal(ancientSpread.meta.writingMode, 'vertical_rl')
  assert.equal(ancientSpread.recommendedPresentation.pageSplit, 'spread_rtl')

  // 8. encrypted
  const enc = classifyPdfProfile({ pageCount: 0, probes: [], encrypted: true })
  assert.equal(enc.profile, 'encrypted')
})

test('buildLogicalPages handles 2-up LTR/RTL spread splitting with single-width cover and tall strip slicing', () => {
  // Spread-scanned book: cover is single width, interior pages are double width
  const spreadPages = buildLogicalPages(
    [
      { pdfPage: 1, width: 590, height: 840, printedLabel: 'Cover' },
      { pdfPage: 2, width: 1180, height: 840, printedLabel: '2-3' },
      { pdfPage: 3, width: 1180, height: 840, printedLabel: '4-5' },
    ],
    { pageSplit: 'spread_rtl', readingDirection: 'rtl' },
  )
  assert.equal(spreadPages.length, 5)
  assert.equal(spreadPages[0].kind, 'full')
  assert.equal(spreadPages[1].kind, 'split_right')
  assert.deepEqual(spreadPages[1].crop, [0.5, 0, 1, 1])
  assert.equal(spreadPages[2].kind, 'split_left')
  assert.deepEqual(spreadPages[2].crop, [0, 0, 0.5, 1])

  // Tall webpage print-to-PDF strip (h/w = 5.0)
  const strips = buildLogicalPages(
    [{ pdfPage: 1, width: 600, height: 3000, printedLabel: '1' }],
    { pageSplit: 'auto' },
  )
  assert.ok(strips.length >= 4)
  assert.equal(strips[0].kind, 'strip_slice')
  assert.equal(strips[0].crop[1], 0)
  assert.equal(strips[strips.length - 1].crop[3], 1)

  const aspect = computeDominantAspect(spreadPages)
  assert.ok(aspect > 0.65 && aspect < 0.75)
  const bookH = bookPageHeightForAspect(6.4, aspect)
  assert.ok(bookH > 8.8 && bookH < 9.5)
})

test('RTL page and leaf turn mirror mappings are exact involutions', () => {
  const N = 4 // 8 faces
  for (let slot = 0; slot < 2 * N; slot++) {
    const phys = logicalToPhysicalPage(slot, N, true)
    assert.equal(physicalToLogicalPage(phys, N, true), slot)
  }
  // Start of RTL book (logicalTurned=0) has all leaves on left (physicalTurned=N)
  assert.equal(logicalTurnedToPhysical(0, N, true), N)
  assert.equal(physicalTurnedToLogical(N, N, true), 0)
  // First left-to-right turn exposes logical 1 on right (phys 2*(N-1)) and logical 2 on left (phys 2*(N-1)-1)
  const physTurn1 = logicalTurnedToPhysical(1, N, true)
  assert.equal(physicalToLogicalPage(2 * physTurn1, N, true), 1)
  assert.equal(physicalToLogicalPage(2 * physTurn1 - 1, N, true), 2)
})

test('buildReflowDocFromPdfPages strips running headers/footers, stitches cross-page sentences, and splits chapters by outline', () => {
  const doc = buildReflowDocFromPdfPages({
    title: 'Sample Monograph',
    author: 'Ada',
    language: 'en',
    pageCount: 3,
    outline: [
      { title: 'Chapter 1 Introduction', pageNumber: 1, level: 0 },
      { title: 'Chapter 2 Method', pageNumber: 3, level: 0 },
    ],
    pages: [
      {
        pageNumber: 1,
        width: 600,
        height: 840,
        lines: [
          { text: 'SAMPLE MONOGRAPH', x: 0.3, y: 0.04, w: 0.4, h: 0.015, fontSize: 9 },
          { text: 'Chapter 1 Introduction', x: 0.1, y: 0.15, w: 0.5, h: 0.03, fontSize: 18, bold: true },
          { text: 'This study explores inter-', x: 0.1, y: 0.25, w: 0.78, h: 0.02, fontSize: 11 },
          { text: 'national trade routes that', x: 0.1, y: 0.275, w: 0.75, h: 0.02, fontSize: 11 },
          { text: '1', x: 0.48, y: 0.94, w: 0.04, h: 0.015, fontSize: 9 },
        ],
      },
      {
        pageNumber: 2,
        width: 600,
        height: 840,
        lines: [
          { text: 'SAMPLE MONOGRAPH', x: 0.3, y: 0.04, w: 0.4, h: 0.015, fontSize: 9 },
          { text: 'connected cities across continents.', x: 0.1, y: 0.16, w: 0.7, h: 0.02, fontSize: 11 },
          { text: '2', x: 0.48, y: 0.94, w: 0.04, h: 0.015, fontSize: 9 },
        ],
      },
      {
        pageNumber: 3,
        width: 600,
        height: 840,
        lines: [
          { text: 'SAMPLE MONOGRAPH', x: 0.3, y: 0.04, w: 0.4, h: 0.015, fontSize: 9 },
          { text: 'Chapter 2 Method', x: 0.1, y: 0.15, w: 0.4, h: 0.03, fontSize: 18, bold: true },
          { text: 'We analyze primary records carefully.', x: 0.1, y: 0.25, w: 0.7, h: 0.02, fontSize: 11 },
          { text: '3', x: 0.48, y: 0.94, w: 0.04, h: 0.015, fontSize: 9 },
        ],
      },
    ],
  })

  assert.equal(isCanonicalDocV1(doc), true)
  assert.equal(doc.chapters.length, 2)
  assert.equal(doc.toc.length, 2)
  const ch1Text = canonicalChapterPlainText(doc.chapters[0])
  assert.ok(!ch1Text.includes('SAMPLE MONOGRAPH'), 'running header should be stripped')
  assert.ok(ch1Text.includes('international trade routes that connected cities across continents.'), 'hyphenation and cross-page paragraph should stitch cleanly')
  assert.equal(doc.chapters[0].blocks[1].sourcePage, 1)
})

test('shared/pdfOcr parses ranges, resolves hybrid/all targets, chunks batches, and estimates spread-split billed pages', () => {
  assert.deepEqual(parsePageRanges('1-3, 5, 8-10', 20), [1, 2, 3, 5, 8, 9, 10])
  assert.deepEqual(parsePageRanges('3-5， 2、 4', 10), [2, 3, 4, 5])
  assert.equal(parsePageRanges('0-3', 10), null)
  assert.equal(parsePageRanges('5-2', 10), null)
  assert.equal(parsePageRanges('abc', 10), null)
  assert.equal(parsePageRanges('99', 10), null)

  assert.deepEqual(resolveOcrTargetPages({ scope: 'all', pageCount: 4 }), [1, 2, 3, 4])
  assert.deepEqual(resolveOcrTargetPages({ scope: 'missing_only', pageCount: 10, missingTextPages: [7, 2, 7] }), [2, 7])
  assert.deepEqual(resolveOcrTargetPages({ scope: 'ranges', pageCount: 10, ranges: '2-4, 9' }), [2, 3, 4, 9])

  const standard = chunkOcrBatches(Array.from({ length: 20 }, (_, i) => i + 1), false)
  assert.deepEqual(standard.map((b) => b.length), [16, 4])
  const spread = chunkOcrBatches(Array.from({ length: 10 }, (_, i) => i + 1), true)
  assert.deepEqual(spread.map((b) => b.length), [8, 2])

  assert.equal(estimateOcrBilledPages([1, 2, 3], false, 10), 3)
  assert.equal(estimateOcrBilledPages([1, 2, 3], true, 10), 5) // page 1 cover = 1, pages 2-3 = 2 each
})

test('mathRender formats LaTeX to Unicode cleanly and canonicalDocToParsedBook preserves tables, math, footnotes, and image assets', async () => {
  const formatted = formatLatexToUnicode('E = mc^2 + \\frac{\\alpha + 1}{\\beta_0} + \\sqrt{x_i} \\le \\infty')
  assert.ok(formatted.includes('mc²'))
  assert.ok(formatted.includes('α'))
  assert.ok(formatted.includes('β₀'))
  assert.ok(formatted.includes('√'))
  assert.ok(formatted.includes('≤ ∞'))

  const fakeBlob = new Blob(['img'], { type: 'image/jpeg' })
  const parsed = canonicalDocToParsedBook(
    {
      schemaVersion: 1,
      source: 'pdf_ocr',
      meta: { title: 'OCR Book', author: 'Ada', language: 'zh', pageCount: 2 },
      toc: [{ title: 'Ch 1', href: 'chapter-0', chapter: 0, level: 0, sourcePage: 1 }],
      chapters: [
        {
          index: 0,
          href: 'chapter-0',
          title: 'Ch 1',
          blocks: [
            { kind: 'table', text: 'A | B\n1 | 2', table: { headers: ['A', 'B'], rows: [['1', '2']] }, sourcePage: 1 },
            { kind: 'math', text: 'x^2', math: { latex: 'x^2 + \\pi', display: true }, sourcePage: 1 },
            { kind: 'img', text: 'Figure 1', img: { assetId: 'p1-0-fig.jpg', alt: 'Figure 1' }, sourcePage: 2 },
          ],
        },
      ],
    },
    { getAsset: async (id) => (id === 'p1-0-fig.jpg' ? fakeBlob : null) },
  )

  assert.equal(parsed.chapters[0].blocks[0].kind, 'table')
  assert.deepEqual(parsed.chapters[0].blocks[0].table?.headers, ['A', 'B'])
  assert.equal(parsed.chapters[0].blocks[1].kind, 'math')
  assert.ok(parsed.chapters[0].blocks[1].text.includes('x² + π'))
  assert.equal(parsed.chapters[0].blocks[2].kind, 'img')
  assert.equal(await parsed.getImage('p1-0-fig.jpg'), fakeBlob)
})

test('shared/pdfCrop encodes, parses, validates, and maps 2-up spread coordinates back to physical PDF pages', () => {
  const id = encodePdfCropAssetId(12, [0.1234, 0.25, 0.8766, 0.75])
  assert.equal(id, 'pdfcrop:p12:123,250,877,750')
  assert.equal(isPdfCropAssetId(id), true)
  assert.equal(isPdfCropAssetId('p1-0-fig.jpg'), false)

  const parsed = parsePdfCropAssetId(id)
  assert.deepEqual(parsed, { pdfPage: 12, bbox: [0.123, 0.25, 0.877, 0.75] })
  assert.equal(parsePdfCropAssetId('pdfcrop:p0:10,10,50,50'), null)
  assert.equal(parsePdfCropAssetId('pdfcrop:p1:500,10,400,50'), null)
  assert.equal(parsePdfCropAssetId('p1-0-fig.jpg'), null)

  // Map a figure from the right half of a 2-up spread ([0.5, 0, 1, 1]) back to physical coordinates
  const rightMapped = mapSubCropBbox([0.2, 0.1, 0.8, 0.6], [0.5, 0, 1, 1])
  assert.deepEqual(rightMapped, [0.6, 0.1, 0.9, 0.6])
  // Left half ([0, 0, 0.5, 1])
  const leftMapped = mapSubCropBbox([0.2, 0.1, 0.8, 0.6], [0, 0, 0.5, 1])
  assert.deepEqual(leftMapped, [0.1, 0.1, 0.4, 0.6])
})

test('annotationBridge projects Original <-> Reflow PDF annotations cleanly and prevents misaligned highlights', () => {
  // 1. Quote span matching across whitespace, soft hyphens, CJK spacing, and middle OCR typo
  const hay = '第一章 导言\n国际贸易路线连接了东西方城市，推动了文化交流与技术传播。'
  const cjkHit = findQuoteSpan(hay, '国际贸易路线 连接了 东西方城市')
  assert.ok(cjkHit)
  assert.equal(hay.slice(cjkHit.start, cjkHit.end), '国际贸易路线连接了东西方城市')

  const enHay = 'This study explores international trade routes connecting cities across continents.'
  const typoHit = findQuoteSpan(enHay, 'explores inter- national trade r0utes connecting cities')
  assert.ok(typoHit)
  assert.ok(enHay.slice(typoHit.start, typoHit.end).includes('explores'))
  assert.ok(enHay.slice(typoHit.start, typoHit.end).includes('cities'))

  // 2. Original -> Reflow projection
  const reflowParsed: ParsedBook = {
    meta: { title: 'Test PDF', author: 'Author', language: 'zh', format: 'pdf', pageCount: 3 },
    toc: [],
    chapters: [
      {
        index: 0,
        href: 'ch-0',
        title: 'Ch 1',
        textLength: hay.length,
        blocks: [
          { kind: 'h1', runs: [{ text: '第一章 导言' }], text: '第一章 导言', start: 0, sourcePage: 1 },
          { kind: 'p', runs: [{ text: '国际贸易路线连接了东西方城市，推动了文化交流与技术传播。' }], text: '国际贸易路线连接了东西方城市，推动了文化交流与技术传播。', start: 7, sourcePage: 2 },
        ],
      },
    ],
    getImage: async () => null,
  }

  const origMark: Annotation = {
    id: 'a_orig',
    bookId: 'bk1',
    locator: { chapter: 1, start: 0, end: 14, mode: 'original', pdfPage: 2 },
    quote: '国际贸易路线 连接了 东西方城市',
    kind: 'highlight',
    color: 'yellow',
    createdAt: 1,
    updatedAt: 1,
  }
  const unmatchedOrigMark: Annotation = {
    id: 'a_unmatched',
    bookId: 'bk1',
    locator: { chapter: 0, start: 0, end: 5, mode: 'original', pdfPage: 1 },
    quote: '不存在于重排中的页眉文字',
    kind: 'highlight',
    color: 'green',
    createdAt: 2,
    updatedAt: 2,
  }
  const reflowMark: Annotation = {
    id: 'a_reflow',
    bookId: 'bk1',
    locator: { chapter: 0, start: 22, end: 34, mode: 'reflow', pdfPage: 2 },
    quote: '推动了文化交流与技术传播',
    kind: 'underline',
    color: 'blue',
    createdAt: 3,
    updatedAt: 3,
  }

  const forReflow = projectAnnotationsForReflow([origMark, unmatchedOrigMark, reflowMark], reflowParsed)
  assert.equal(forReflow.length, 2, 'unmatched original mark must not mis-highlight in reflow')
  const bridgedOrig = forReflow.find((a) => a.id === 'a_orig')!
  assert.equal(bridgedOrig.locator.chapter, 0)
  assert.equal(hay.slice(bridgedOrig.locator.start, bridgedOrig.locator.end), '国际贸易路线连接了东西方城市')
  assert.equal(forReflow.find((a) => a.id === 'a_reflow')!.locator.start, 22)

  // 3. Reflow -> Original projection & 2-up pageSplit drift re-anchoring
  const origChapters = [
    { index: 0, href: 'page/1', title: 'p1', blocks: [{ kind: 'p' as const, runs: [{ text: '第一章 导言' }], text: '第一章 导言', start: 0, sourcePage: 1 }], textLength: 6 },
    { index: 1, href: 'page/2', title: 'p2', blocks: [{ kind: 'p' as const, runs: [{ text: '国际贸易路线连接了东西方城市，推动了文化交流与技术传播。' }], text: '国际贸易路线连接了东西方城市，推动了文化交流与技术传播。', start: 0, sourcePage: 2 }], textLength: 28 },
  ]
  const fakePag = {
    fixedLayout: true,
    pages: [
      { index: 0, chapter: 0, chapterTitle: 'p1', lines: [], images: [], rules: [], start: 0, end: 6, chapterStart: true, label: '1', fixedLayout: true, pdfSpec: { logicalIndex: 0, pdfPage: 1, kind: 'full' as const, crop: [0, 0, 1, 1] as [number, number, number, number], width: 600, height: 840 } },
      { index: 1, chapter: 1, chapterTitle: 'p2', lines: [], images: [], rules: [], start: 0, end: 28, chapterStart: false, label: '2', fixedLayout: true, pdfSpec: { logicalIndex: 1, pdfPage: 2, kind: 'full' as const, crop: [0, 0, 1, 1] as [number, number, number, number], width: 600, height: 840 } },
    ],
  } as unknown as Paginated

  const staleSplitOrig: Annotation = {
    id: 'a_stale_split',
    bookId: 'bk1',
    // Suppose pageSplit changed so chapter 0 used to be pdfPage 2, now pdfPage 2 is chapter 1
    locator: { chapter: 0, start: 0, end: 6, mode: 'original', pdfPage: 2 },
    quote: '国际贸易路线连接了东西方城市',
    kind: 'highlight',
    color: 'pink',
    createdAt: 4,
    updatedAt: 4,
  }

  const forOriginal = projectAnnotationsForOriginal([reflowMark, staleSplitOrig], fakePag, origChapters)
  assert.equal(forOriginal.length, 2)
  const bridgedReflow = forOriginal.find((a) => a.id === 'a_reflow')!
  assert.equal(bridgedReflow.locator.chapter, 1)
  assert.equal(origChapters[1].blocks[0].text.slice(bridgedReflow.locator.start, bridgedReflow.locator.end), '推动了文化交流与技术传播')
  const reanchoredSplit = forOriginal.find((a) => a.id === 'a_stale_split')!
  assert.equal(reanchoredSplit.locator.chapter, 1)
  assert.equal(origChapters[1].blocks[0].text.slice(reanchoredSplit.locator.start, reanchoredSplit.locator.end), '国际贸易路线连接了东西方城市')
})

test('buildOcrPageOverlay synthesizes selectable word boxes from DeepSeek OCR sourceBbox and respects 2-up spread crops', () => {
  const blocks = [
    { kind: 'h1' as const, text: '第一章 起源', sourcePage: 2, sourceBbox: [0.05, 0.08, 0.42, 0.14] as [number, number, number, number] },
    { kind: 'p' as const, text: '左侧半页扫描正文内容，包含多个汉字与标点。', sourcePage: 2, sourceBbox: [0.05, 0.18, 0.45, 0.34] as [number, number, number, number] },
    { kind: 'p' as const, text: 'Right half page English paragraph for testing selection.', sourcePage: 2, sourceBbox: [0.55, 0.18, 0.94, 0.34] as [number, number, number, number] },
    { kind: 'img' as const, text: 'Figure 1', img: { assetId: 'pdfcrop:p2:550,400,900,750', alt: 'Figure 1' }, sourcePage: 2, sourceBbox: [0.55, 0.4, 0.9, 0.75] as [number, number, number, number] },
  ]

  // Left half of 2-up spread
  const leftSpec = { logicalIndex: 1, pdfPage: 2, kind: 'split_left' as const, crop: [0, 0, 0.5, 1] as [number, number, number, number], width: 590, height: 840 }
  const leftOverlay = buildOcrPageOverlay(blocks, leftSpec, 1180, 840, 640, 910)
  assert.ok(leftOverlay.text.replace(/\n/g, '').includes('第一章 起源'))
  assert.ok(leftOverlay.text.replace(/\n/g, '').includes('左侧半页扫描正文内容，包含多个汉字与标点。'))
  assert.ok(findQuoteSpan(leftOverlay.text, '左侧半页扫描正文内容'), 'cross-line OCR quote must remain bridgeable')
  assert.ok(!leftOverlay.text.includes('Right half page'), 'left crop must exclude right-half OCR blocks')
  assert.ok(leftOverlay.lines.length >= 2)
  for (const line of leftOverlay.lines) {
    for (const w of line.words) {
      assert.equal(w.fixedWidth, true)
      assert.equal(leftOverlay.text.slice(w.s, w.e), w.text)
    }
  }

  // Right half of 2-up spread
  const rightSpec = { logicalIndex: 2, pdfPage: 2, kind: 'split_right' as const, crop: [0.5, 0, 1, 1] as [number, number, number, number], width: 590, height: 840 }
  const rightOverlay = buildOcrPageOverlay(blocks, rightSpec, 1180, 840, 640, 910)
  assert.ok(rightOverlay.text.replace(/\n/g, ' ').includes('Right half page English paragraph'))
  assert.ok(findQuoteSpan(rightOverlay.text, 'Right half page English paragraph for testing selection.'))
  assert.ok(!rightOverlay.text.includes('左侧半页'), 'right crop must exclude left-half OCR blocks')
  assert.ok(!rightOverlay.text.includes('Figure 1'), 'image blocks must not pollute text overlay')
  for (const line of rightOverlay.lines) {
    for (const w of line.words) {
      assert.equal(rightOverlay.text.slice(w.s, w.e), w.text)
    }
  }
})

test('buildOcrPageOverlay aligns highlight bands to printed ink rows via page calibration and canvas ink projection', () => {
  const pageW = 640
  const pageH = 914
  const spec = { logicalIndex: 0, pdfPage: 1, kind: 'full' as const, crop: [0, 0, 1, 1] as [number, number, number, number], width: pageW, height: pageH }
  const paraText = '这是测试中文扫描版电子书长段落逐行对齐精度的示例文本，包含全角标点符号。'.repeat(14)

  // Include 4 single-line blocks above the 17-line paragraph so page calibration matches real page geometry.
  const blocks = [
    { kind: 'p' as const, text: '第一行诗句示例文本', sourcePage: 1, sourceBbox: [0.22, 0.181, 0.455, 0.2] as [number, number, number, number] },
    { kind: 'p' as const, text: '第二行诗句示例文本', sourcePage: 1, sourceBbox: [0.22, 0.208, 0.455, 0.226] as [number, number, number, number] },
    { kind: 'p' as const, text: '第三行诗句示例文本', sourcePage: 1, sourceBbox: [0.22, 0.234, 0.432, 0.252] as [number, number, number, number] },
    { kind: 'p' as const, text: '第四行诗句示例文本', sourcePage: 1, sourceBbox: [0.22, 0.261, 0.408, 0.279] as [number, number, number, number] },
    { kind: 'p' as const, text: paraText, sourcePage: 1, sourceBbox: [0.12, 0.422, 0.864, 0.876] as [number, number, number, number] },
  ]

  // 1. Page-calibrated geometric mode (no canvas): must detect 17 lines with < 1.5px highlight center drift
  const geo = buildOcrPageOverlay(blocks, spec, pageW, pageH, pageW, pageH)
  const geoPara = geo.lines.slice(4)
  assert.equal(geoPara.length, 17, 'page-calibrated OCR overlay must estimate exact 17 lines')
  for (let i = 0; i < 17; i++) {
    const l = geoPara[i]!
    const band = markBand(l, l.words[0]!.size)
    const realY0 = 0.422 * pageH + (i * ((0.876 - 0.422) * pageH - 0.019 * pageH)) / 16
    const realY1 = realY0 + 0.019 * pageH
    const delta = Math.abs((band.top + band.bot) / 2 - (realY0 + realY1) / 2)
    assert.ok(delta < 1.5, `line ${i + 1} geometric highlight drift ${delta.toFixed(2)}px must be < 1.5px`)
  }

  // 2. Canvas pixel ink-projection mode: locks onto 17 printed rows, 2-em CJK indent on line 1, and shorter line 17
  const scale = 2
  const cw = pageW * scale
  const ch = pageH * scale
  const buf = new Uint8ClampedArray(cw * ch * 4)
  buf.fill(244)
  for (let i = 0; i < 17; i++) {
    const ry0 = Math.round((0.422 * pageH + (i * ((0.876 - 0.422) * pageH - 0.019 * pageH)) / 16) * scale)
    const ry1 = Math.round(ry0 + 0.019 * pageH * scale)
    const xStart = Math.round((i === 0 ? 0.168 : 0.12) * pageW * scale)
    const xEnd = Math.round((i === 16 ? 0.74 : 0.864) * pageW * scale)
    for (let r = ry0; r < ry1; r++) {
      for (let c = xStart; c < xEnd; c++) {
        if (c % 6 < 4) {
          const idx = (r * cw + c) * 4
          buf[idx] = buf[idx + 1] = buf[idx + 2] = 32
        }
      }
    }
  }
  const surface: OcrOverlaySurface = {
    width: cw,
    height: ch,
    scale,
    getImageData(sx, sy, sw, sh) {
      const out = new Uint8ClampedArray(sw * sh * 4)
      for (let r = 0; r < sh; r++) {
        out.set(buf.subarray(((sy + r) * cw + sx) * 4, ((sy + r) * cw + sx + sw) * 4), r * sw * 4)
      }
      return { data: out, width: sw, height: sh }
    },
  }

  const detected = detectCanvasInkLines(surface, 0.12 * pageW, 0.422 * pageH, (0.864 - 0.12) * pageW, (0.876 - 0.422) * pageH)
  assert.equal(detected.length, 17)
  assert.ok(detected[0]!.x > 100 && detected[0]!.x < 112, 'must detect 2-em CJK first-line indent')
  assert.ok(detected[16]!.x + detected[16]!.w < 480, 'must detect shorter last paragraph line')

  const pix = buildOcrPageOverlay(blocks, spec, pageW, pageH, pageW, pageH, [], surface)
  const pixPara = pix.lines.slice(4)
  assert.equal(pixPara.length, 17)
  for (let i = 0; i < 17; i++) {
    const l = pixPara[i]!
    const band = markBand(l, l.words[0]!.size)
    const realY0 = 0.422 * pageH + (i * ((0.876 - 0.422) * pageH - 0.019 * pageH)) / 16
    const realY1 = realY0 + 0.019 * pageH
    const delta = Math.abs((band.top + band.bot) / 2 - (realY0 + realY1) / 2)
    assert.ok(delta < 1.0, `line ${i + 1} pixel-locked highlight drift ${delta.toFixed(2)}px must be < 1.0px`)
  }
})
