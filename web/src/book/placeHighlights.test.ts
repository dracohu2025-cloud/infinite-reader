import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TextAtlasPlace, TextAtlasResult } from '../../../shared/textAtlas.ts'
import {
  MARK_COLORS,
  PLACE_HIGHLIGHT_FILL,
  PLACE_HIGHLIGHT_INK,
  type Annotation,
} from './annotations.ts'
import { DEFAULT_LAYOUT, type Line, type Page, type Word } from './layout.ts'
import {
  placeLineFontSize,
  resolveBookPlaceMarks,
  touchedPlacePages,
} from './placeHighlights.ts'
import type { Chapter } from './types.ts'

function makePlace(id: string, name: string, featureCode = 'PPL'): TextAtlasPlace {
  return {
    id,
    name,
    modernName: name,
    coordinates: [127.62, 39.83],
    imagePoint: null,
    source: 'GeoNames',
    sourceUrl: `https://www.geonames.org/${id.replace('geonames:', '')}/`,
    featureCode,
    countryCode: 'KP',
  }
}

function makeChapter(index: number, paragraphs: string[]): Chapter {
  let offset = 0
  const blocks = paragraphs.map((text) => {
    const start = offset
    offset += text.length + 1
    return {
      kind: 'p' as const,
      runs: [{ text }],
      text,
      start,
    }
  })
  return {
    index,
    href: `ch${index}.xhtml`,
    title: `Chapter ${index + 1}`,
    blocks,
    textLength: Math.max(0, offset - 1),
  }
}

function makeWord(text: string, x: number, s: number, size = 22): Word {
  return { text, x, w: size, font: `${size}px serif`, s, e: s + text.length, space: false, size }
}

function makePage(index: number, chapter: number, start: number, end: number, lines: Line[] = []): Page {
  return {
    index,
    chapter,
    chapterTitle: '',
    lines,
    images: [],
    rules: [],
    start,
    end,
    chapterStart: false,
    label: String(index + 1),
  }
}

test('place highlight colors are distinct from every swatch in the reader highlighter palette', () => {
  const paletteColors = new Set(
    Object.values(MARK_COLORS).flatMap((c) => [c.fill.toLowerCase(), c.ink.toLowerCase(), c.note.toLowerCase()]),
  )
  assert.equal(paletteColors.has(PLACE_HIGHLIGHT_FILL.toLowerCase()), false)
  assert.equal(paletteColors.has(PLACE_HIGHLIGHT_INK.toLowerCase()), false)
})

test('resolves exact places within recorded locators without bleeding into unrelated occurrences', () => {
  const chapters = [
    makeChapter(0, [
      '圣诞节前夕，北朝鲜东部的兴南港处在空前的混乱之中。美军在兴南港外围的防御圈逐渐缩小。',
      '美军从兴南港撤离。',
    ]),
    makeChapter(1, [
      '部队经开城南下，后来在另一处打开城门。',
    ]),
  ]
  const p0 = chapters[0]!.blocks[0]!
  const hungnam = makePlace('geonames:1875702', '兴南港', 'HBR')
  const gaeseong = makePlace('geonames:1875680', '开城', 'PPLA')
  const results: TextAtlasResult[] = [
    {
      cacheId: 'r-hungnam',
      status: 'ready',
      createdAt: 10,
      cached: false,
      unresolved: [],
      locators: [{ chapter: 0, start: p0.start, end: p0.start + 24 }],
      map: { id: 'r-hungnam', title: '兴南港', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [hungnam] },
    },
    {
      cacheId: 'r-gaeseong',
      status: 'ready',
      createdAt: 11,
      cached: false,
      unresolved: [],
      locators: [{ chapter: 1, start: 0, end: 7 }],
      map: { id: 'r-gaeseong', title: '开城', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [gaeseong] },
    },
  ]

  const marks = resolveBookPlaceMarks(results, chapters)
  assert.equal(marks.length, 2)
  assert.equal(marks[0]!.place.id, 'geonames:1875702')
  assert.equal(chapters[0]!.blocks[0]!.text.slice(marks[0]!.locator.start, marks[0]!.locator.end), '兴南港')
  assert.equal(marks[1]!.place.id, 'geonames:1875680')
  assert.equal(chapters[1]!.blocks[0]!.text.slice(marks[1]!.locator.start, marks[1]!.locator.end), '开城')
})

test('enforces Latin word boundaries and normalizes whitespace inside locators', () => {
  const chapters = [makeChapter(0, ['From Yorktown to New  York and Pearl Harbor.'])]
  const york = makePlace('geonames:1', 'York')
  const pearl = makePlace('geonames:2', 'Pearl Harbor', 'BAY')
  const result: TextAtlasResult = {
    cacheId: 'r-en',
    status: 'ready',
    createdAt: 1,
    cached: false,
    unresolved: [],
    locators: [{ chapter: 0, start: 0, end: chapters[0]!.textLength }],
    map: { id: 'r-en', title: 'NY', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [york, pearl] },
  }

  const marks = resolveBookPlaceMarks([result], chapters)
  assert.deepEqual(
    marks.map((m) => [m.place.name, chapters[0]!.blocks[0]!.text.slice(m.locator.start, m.locator.end)]),
    [['York', 'York'], ['Pearl Harbor', 'Pearl Harbor']],
  )
})

test('supports legacy results without locators via annotations, co-occurrence, and conservative single-place fallback', () => {
  const chapters = [
    makeChapter(0, [
      '圣诞节前夕，北朝鲜东部的兴南港处在空前的混乱之中。',
      '美军在兴南港外围布防。',
      '中国军队对三所里和龙源里的占领，震动了整个战线。',
      '此处仅提到三所里。',
      '志愿军以价川为中心展开攻击。',
      '朝鲜军队也在周边行动。',
    ]),
  ]
  const blocks = chapters[0]!.blocks
  const hungnam = makePlace('geonames:1875702', '兴南港', 'HBR')
  const samso = makePlace('geonames:1868786', '三所里')
  const yongwon = makePlace('geonames:1866045', '龙源里')
  const kaechon = makePlace('geonames:1876401', '价川')
  const korea = makePlace('geonames:1873107', '朝鲜', 'PCLI')

  const annotationOnLine1: Annotation = {
    id: 'a1',
    bookId: 'b1',
    locator: { chapter: 0, start: blocks[0]!.text.indexOf('兴南港'), end: blocks[0]!.text.indexOf('兴南港') + 3 },
    quote: '兴南港',
    kind: 'highlight',
    color: 'orange',
    createdAt: 1,
    updatedAt: 1,
  }

  const legacyResults: TextAtlasResult[] = [
    {
      cacheId: 'legacy-hungnam',
      status: 'ready',
      createdAt: 1,
      cached: true,
      unresolved: [],
      map: { id: 'legacy-hungnam', title: '兴南港', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [hungnam] },
    },
    {
      cacheId: 'legacy-pair',
      status: 'ready',
      createdAt: 2,
      cached: true,
      unresolved: [],
      map: { id: 'legacy-pair', title: '三所里', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [samso, yongwon] },
    },
    {
      cacheId: 'legacy-kaechon',
      status: 'ready',
      createdAt: 3,
      cached: true,
      unresolved: [],
      map: { id: 'legacy-kaechon', title: '价川', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [kaechon] },
    },
    {
      cacheId: 'legacy-korea',
      status: 'ready',
      createdAt: 4,
      cached: true,
      unresolved: [],
      map: { id: 'legacy-korea', title: '朝鲜', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [korea] },
    },
  ]

  const marks = resolveBookPlaceMarks(legacyResults, chapters, [annotationOnLine1])
  assert.deepEqual(marks.map((m) => [m.place.name, m.locator.start]), [
    ['兴南港', blocks[0]!.start + blocks[0]!.text.indexOf('兴南港')],
    ['三所里', blocks[2]!.start + blocks[2]!.text.indexOf('三所里')],
    ['龙源里', blocks[2]!.start + blocks[2]!.text.indexOf('龙源里')],
    ['价川', blocks[4]!.start + blocks[4]!.text.indexOf('价川')],
  ])
})

test('excludes deleted places and keeps longer match on overlapping ranges', () => {
  const chapters = [makeChapter(0, ['朝鲜半岛与兴南港。'])]
  const korea = makePlace('geonames:1', '朝鲜', 'PCLI')
  const peninsula = makePlace('geonames:2', '朝鲜半岛', 'PEN')
  const hungnam = makePlace('geonames:3', '兴南港', 'HBR')
  const raw: TextAtlasResult = {
    cacheId: 'overlap',
    status: 'ready',
    createdAt: 1,
    cached: false,
    unresolved: [],
    locators: [{ chapter: 0, start: 0, end: chapters[0]!.textLength }],
    map: { id: 'overlap', title: 'overlap', period: '', number: '', bounds: [[0, 0], [1, 1]], center: [0, 0], places: [korea, peninsula, hungnam] },
  }

  const beforeDelete = resolveBookPlaceMarks([raw], chapters)
  assert.deepEqual(beforeDelete.map((m) => m.place.name), ['朝鲜半岛', '兴南港'])

  // Simulate manual place deletion (excludedPlaceIds filtering before resolution).
  const afterDeleteResult: TextAtlasResult = {
    ...raw,
    map: { ...raw.map!, places: raw.map!.places.filter((p) => p.id !== 'geonames:3') },
  }
  const afterDelete = resolveBookPlaceMarks([afterDeleteResult], chapters)
  assert.deepEqual(afterDelete.map((m) => m.place.name), ['朝鲜半岛'])

  const pag = {
    noteSignature: '',
    config: DEFAULT_LAYOUT,
    chapterFirstPage: [0],
    pages: [makePage(0, 0, 0, 5), makePage(1, 0, 5, 20)],
    pageForOffset: () => 0,
  }
  assert.deepEqual([...touchedPlacePages(pag, beforeDelete, afterDelete)], [1])
})

test('highlights canonical and explicit graticule line names alongside nearby settlements', () => {
  const chapters = [makeChapter(0, ['“堪萨斯线”是一条战线目标，即从临津江口向东到涟川，而后沿着三八线南侧连接永平、华川、杨口，再参照北纬38°标注。'])]
  const places: TextAtlasPlace[] = [
    makePlace('geonames:10', '涟川'),
    {
      id: 'geoline:lat:38',
      name: '三八线',
      modernName: '38°N',
      coordinates: [127.5, 38],
      imagePoint: null,
      source: 'Geographic Grid',
      featureCode: 'LAT',
      line: { axis: 'lat', degree: 38, focusSpan: [124.2, 129.6] },
    },
    makePlace('geonames:11', '永平'),
    makePlace('geonames:12', '华川'),
    makePlace('geonames:13', '杨口'),
  ]
  const result: TextAtlasResult = {
    cacheId: 'text-parallel',
    status: 'ready',
    createdAt: 1,
    cached: false,
    unresolved: [],
    locators: [{ chapter: 0, start: 0, end: chapters[0]!.textLength }],
    map: { id: 'text-parallel', title: '三八线防线', period: '', number: '', bounds: [[127, 37.9], [128, 38.2]], center: [127.5, 38], places },
  }
  const marks = resolveBookPlaceMarks([result], chapters)
  assert.deepEqual(marks.map((m) => m.place.name), ['涟川', '三八线', '永平', '华川', '杨口'])
  assert.equal(marks.some((m) => chapters[0]!.blocks[0]!.text.slice(m.locator.start, m.locator.end) === '堪萨斯线'), false)
})

test('computes place line font size from matching words', () => {
  const line: Line = {
    y: 0,
    h: 40,
    baseline: 28,
    words: [makeWord('兴', 0, 10, 32), makeWord('南', 32, 11, 32), makeWord('港', 64, 12, 32)],
  }
  assert.equal(placeLineFontSize(line, 10, 13, 22), 32)
  assert.equal(placeLineFontSize(line, 50, 53, 22), 22)
})
