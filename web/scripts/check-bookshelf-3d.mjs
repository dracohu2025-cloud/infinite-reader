// Production-build browser regression for the 3D realistic bookshelf view ("Bookshelf" / "仿真").
// Verifies lazy Three.js loading, proportional thickness by page count, cover palette extraction,
// desktop/mobile interactions, theme switching, search filtering, and zero page errors.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

const { default: puppeteer } = await import(process.env.PUPPETEER_CORE || 'puppeteer-core')
const base = new URL(process.env.READER_URL || 'http://127.0.0.1:5220').origin
const outDir = process.env.BOOKSHELF_SCREENSHOT_DIR || '/tmp/bookshelf-3d-shots'
await fs.mkdir(outDir, { recursive: true })

const svgCover = (bg, accent, title) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360">
    <rect width="240" height="360" fill="${bg}"/>
    <rect x="0" y="0" width="240" height="72" fill="${accent}" opacity="0.88"/>
    <rect x="20" y="20" width="200" height="320" fill="none" stroke="${accent}" stroke-width="4" opacity="0.7"/>
    <circle cx="120" cy="215" r="56" fill="${accent}" opacity="0.32"/>
    <text x="120" y="140" text-anchor="middle" fill="#fff8eb" font-family="Georgia,serif" font-size="22">${title}</text>
  </svg>`

const COVERS = {
  'bk-epic-zh': svgCover('#7d2624', '#e8c47a', '史记'),
  'bk-sapiens': svgCover('#f2ead8', '#b8422a', '人类简史'),
  'bk-gatsby': svgCover('#16334a', '#e6b85c', 'Gatsby'),
  'bk-dunhuang': svgCover('#1f565a', '#df9b56', '敦煌'),
  'bk-dune': svgCover('#b36429', '#f5ddb0', 'Dune'),
  'bk-kyoto': svgCover('#2e4d3a', '#d7c69a', '古都'),
  'bk-odyssey': svgCover('#27314e', '#d6b676', 'Odyssey'),
  'bk-silk': svgCover('#4b2944', '#e0b86e', '丝绸之路'),
  'bk-poems': svgCover('#eae4d7', '#355043', '飞鸟集'),
  'bk-montaigne': svgCover('#533824', '#d8b46d', '随笔'),
}

const now = Date.now()
const fixtureBooks = [
  { id: 'bk-epic-zh', title: '史记（全三册精装典藏本）', author: '司马迁', language: 'zh-CN', filename: 'shiji.epub', sizeBytes: 4_800_000, hasCover: true, status: 'ready', chapterCount: 130, chunkCount: 980, indexedChunks: 980, progress: { percent: 34, location: { leaf: 210 }, updatedAt: now - 1000 }, createdAt: now - 20_000 },
  { id: 'bk-poems', title: '飞鸟集', author: '泰戈尔', language: 'zh-CN', filename: 'birds.epub', sizeBytes: 180_000, hasCover: true, status: 'ready', chapterCount: 4, chunkCount: 28, indexedChunks: 28, progress: null, createdAt: now - 19_000 },
  { id: 'bk-sapiens', title: '人类简史：从动物到上帝', author: '尤瓦尔·赫拉利', language: 'zh-CN', filename: 'sapiens.epub', sizeBytes: 2_100_000, hasCover: true, status: 'ready', chapterCount: 20, chunkCount: 310, indexedChunks: 310, progress: { percent: 62, location: { leaf: 140 }, updatedAt: now - 2000 }, createdAt: now - 18_000 },
  { id: 'bk-gatsby', title: 'The Great Gatsby', author: 'F. Scott Fitzgerald', language: 'en', filename: 'gatsby.epub', sizeBytes: 340_000, hasCover: true, status: 'ready', chapterCount: 9, chunkCount: 240, indexedChunks: 240, progress: null, createdAt: now - 17_000 },
  { id: 'bk-montaigne', title: '蒙田随笔全集', author: '米歇尔·德·蒙田', language: 'zh-CN', filename: 'montaigne.epub', sizeBytes: 3_900_000, hasCover: true, status: 'ready', chapterCount: 84, chunkCount: 720, indexedChunks: 720, progress: { percent: 12, location: { leaf: 64 }, updatedAt: now - 3000 }, createdAt: now - 16_000 },
  { id: 'bk-dune', title: 'Dune', author: 'Frank Herbert', language: 'en', filename: 'dune.epub', sizeBytes: 1_850_000, hasCover: true, status: 'ready', chapterCount: 48, chunkCount: 1180, indexedChunks: 1180, progress: null, createdAt: now - 15_000 },
  { id: 'bk-dunhuang', title: '敦煌石窟艺术简史', author: '樊锦诗', language: 'zh-CN', filename: 'dunhuang.epub', sizeBytes: 6_200_000, hasCover: true, status: 'ready', chapterCount: 14, chunkCount: 195, indexedChunks: 195, progress: null, createdAt: now - 14_000 },
  { id: 'bk-kyoto', title: '古都', author: '川端康成', language: 'zh-CN', filename: 'kyoto.epub', sizeBytes: 420_000, hasCover: true, status: 'ready', chapterCount: 9, chunkCount: 120, indexedChunks: 120, progress: null, createdAt: now - 13_000 },
  { id: 'bk-odyssey', title: 'The Odyssey', author: 'Homer', language: 'en', filename: 'odyssey.epub', sizeBytes: 1_120_000, hasCover: true, status: 'ready', chapterCount: 24, chunkCount: 820, indexedChunks: 820, progress: { percent: 81, location: { leaf: 204 }, updatedAt: now - 4000 }, createdAt: now - 12_000 },
  { id: 'bk-silk', title: '丝绸之路：一部全新的世界史', author: '彼得·弗兰科潘', language: 'zh-CN', filename: 'silk.epub', sizeBytes: 2_800_000, hasCover: true, status: 'ready', chapterCount: 25, chunkCount: 540, indexedChunks: 540, progress: null, createdAt: now - 11_000 },
  { id: 'bk-essay', title: '茶之书', author: '冈仓天心', language: 'zh-CN', filename: 'tea.epub', sizeBytes: 160_000, hasCover: false, status: 'ready', chapterCount: 7, chunkCount: 38, indexedChunks: 38, progress: null, createdAt: now - 10_000 },
  { id: 'bk-decline', title: 'The Decline and Fall of the Roman Empire', author: 'Edward Gibbon', language: 'en', filename: 'roman.epub', sizeBytes: 7_400_000, hasCover: false, status: 'ready', chapterCount: 71, chunkCount: 2400, indexedChunks: 2400, progress: null, createdAt: now - 9000 },
  { id: 'bk-wanli', title: '万历十五年', author: '黄仁宇', language: 'zh-CN', filename: 'wanli.epub', sizeBytes: 980_000, hasCover: false, status: 'ready', chapterCount: 7, chunkCount: 225, indexedChunks: 225, progress: { percent: 45, location: { leaf: 70 }, updatedAt: now - 5000 }, createdAt: now - 8000 },
  { id: 'bk-meditations', title: 'Meditations', author: 'Marcus Aurelius', language: 'en', filename: 'meditations.epub', sizeBytes: 310_000, hasCover: false, status: 'ready', chapterCount: 12, chunkCount: 260, indexedChunks: 260, progress: null, createdAt: now - 7000 },
  { id: 'bk-red', title: '红楼梦', author: '曹雪芹', language: 'zh-CN', filename: 'hongloumeng.epub', sizeBytes: 3_400_000, hasCover: false, status: 'ready', chapterCount: 120, chunkCount: 1050, indexedChunks: 1050, progress: null, createdAt: now - 6000 },
  { id: 'bk-little', title: '小王子', author: '圣埃克苏佩里', language: 'zh-CN', filename: 'prince.epub', sizeBytes: 220_000, hasCover: false, status: 'ready', chapterCount: 27, chunkCount: 35, indexedChunks: 35, progress: null, createdAt: now - 5000 },
  { id: 'bk-cities', title: 'Invisible Cities', author: 'Italo Calvino', language: 'en', filename: 'cities.epub', sizeBytes: 290_000, hasCover: false, status: 'ready', chapterCount: 9, chunkCount: 185, indexedChunks: 185, progress: null, createdAt: now - 4000 },
  { id: 'bk-zizhi', title: '资治通鉴精选', author: '司马光', language: 'zh-CN', filename: 'zizhi.epub', sizeBytes: 3_100_000, hasCover: false, status: 'ready', chapterCount: 56, chunkCount: 680, indexedChunks: 680, progress: null, createdAt: now - 3000 },
  { id: 'bk-cosmos', title: 'Cosmos', author: 'Carl Sagan', language: 'en', filename: 'cosmos.epub', sizeBytes: 1_500_000, hasCover: false, status: 'ready', chapterCount: 13, chunkCount: 620, indexedChunks: 620, progress: null, createdAt: now - 2000 },
  { id: 'bk-art', title: '美的历程', author: '李泽厚', language: 'zh-CN', filename: 'mei.epub', sizeBytes: 760_000, hasCover: false, status: 'ready', chapterCount: 10, chunkCount: 185, indexedChunks: 185, progress: null, createdAt: now - 1000 },
  { id: 'bk-war', title: 'War and Peace', author: 'Leo Tolstoy', language: 'en', filename: 'warpeace.epub', sizeBytes: 4_200_000, hasCover: false, status: 'ready', chapterCount: 365, chunkCount: 2200, indexedChunks: 2200, progress: null, createdAt: now - 900 },
  { id: 'bk-tang', title: '唐诗三百首', author: '蘅塘退士', language: 'zh-CN', filename: 'tang.epub', sizeBytes: 410_000, hasCover: false, status: 'ready', chapterCount: 6, chunkCount: 95, indexedChunks: 95, progress: null, createdAt: now - 800 },
  { id: 'bk-borges', title: 'Ficciones', author: 'Jorge Luis Borges', language: 'en', filename: 'ficciones.epub', sizeBytes: 240_000, hasCover: false, status: 'ready', chapterCount: 17, chunkCount: 190, indexedChunks: 190, progress: null, createdAt: now - 700 },
  { id: 'bk-notes', title: '沈从文散文选', author: '沈从文', language: 'zh-CN', filename: 'shen.epub', sizeBytes: 510_000, hasCover: false, status: 'ready', chapterCount: 22, chunkCount: 175, indexedChunks: 175, progress: null, createdAt: now - 600 },
  { id: 'bk-capital', title: '21世纪资本论', author: '托马斯·皮凯蒂', language: 'zh-CN', filename: 'capital.epub', sizeBytes: 2_600_000, hasCover: false, status: 'ready', chapterCount: 16, chunkCount: 640, indexedChunks: 640, progress: null, createdAt: now - 500 },
  { id: 'bk-short-en', title: 'The Old Man and the Sea', author: 'Ernest Hemingway', language: 'en', filename: 'oldman.epub', sizeBytes: 190_000, hasCover: false, status: 'ready', chapterCount: 1, chunkCount: 110, indexedChunks: 110, progress: null, createdAt: now - 400 },
  { id: 'bk-dream', title: '长安的荔枝', author: '马伯庸', language: 'zh-CN', filename: 'lychee.epub', sizeBytes: 340_000, hasCover: false, status: 'ready', chapterCount: 6, chunkCount: 82, indexedChunks: 82, progress: null, createdAt: now - 300 },
  { id: 'bk-history', title: '剑桥中国秦汉史', author: '崔瑞德 / 鲁惟一', language: 'zh-CN', filename: 'qinhan.epub', sizeBytes: 3_700_000, hasCover: false, status: 'ready', chapterCount: 16, chunkCount: 840, indexedChunks: 840, progress: null, createdAt: now - 200 },
]

const epub = await fs.readFile(new URL('../public/samples/zh-sample.epub', import.meta.url))
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader'],
  defaultViewport: { width: 1440, height: 920 },
})

const sleep = ms => new Promise(r => setTimeout(r, ms))
const check = (ok, label) => { assert.ok(ok, label); console.log('PASS', label) }

try {
  const page = await browser.newPage()
  page.setDefaultTimeout(60000)
  const errors = []
  let bookshelfChunkRequests = 0
  page.on('pageerror', e => errors.push(e.message))

  await page.setRequestInterception(true)
  page.on('request', req => {
    const u = new URL(req.url())
    if (u.pathname === '/sw.js') return void req.abort()
    if (/Bookshelf3D/.test(u.pathname)) bookshelfChunkRequests++
    if (!u.pathname.startsWith('/api/')) return void req.continue()
    const json = (data, status = 200) => req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) })
    if (u.pathname === '/api/auth/me') return void json({ user: { id: 'bs-user', email: 'bs@example.test', name: 'Collector', avatar_url: null } })
    if (u.pathname === '/api/books') return void json({ books: fixtureBooks })
    const coverMatch = /^\/api\/books\/([^/]+)\/cover$/.exec(u.pathname)
    if (coverMatch) {
      const svg = COVERS[decodeURIComponent(coverMatch[1])]
      if (svg) return void req.respond({ status: 200, contentType: 'image/svg+xml', body: svg })
      return void req.respond({ status: 404, body: '' })
    }
    if (u.pathname.endsWith('/file')) return void req.respond({ status: 200, contentType: 'application/epub+zip', body: epub })
    if (u.pathname.endsWith('/annotations')) return void json({ annotations: [] })
    if (u.pathname.endsWith('/notes')) return void json({ notes: [] })
    if (u.pathname.endsWith('/chat')) return void json({ messages: [], pending: null })
    void json({ ok: true })
  })

  // 1. Default shelf layout is 仿真 (bookshelf) and toggle order is 仿真 -> 宽松 -> 紧凑
  await page.goto(`${base}/shelf?lang=zh-CN`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.bookshelf3d-canvas')
  const layoutLabels = await page.$$eval('.shelf-layout button', els => els.map(el => el.textContent?.trim()))
  check(JSON.stringify(layoutLabels) === JSON.stringify(['仿真', '宽松', '紧凑']), `layout toggle order is Bookshelf -> Spacious -> Compact (${layoutLabels.join(' / ')})`)
  check(await page.$eval('.shelf', el => el.dataset.layout) === 'bookshelf', 'bookshelf (仿真) is the default shelf layout')

  // Switching to Compact (3rd button) and reloading keeps Bookshelf3D lazy (zero chunk requests)
  await page.click('.shelf-layout button:nth-child(3)')
  await page.waitForSelector('.shelf-book-open')
  bookshelfChunkRequests = 0
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.shelf-book-open')
  await sleep(300)
  check(bookshelfChunkRequests === 0, 'compact shelf never loads 3D bookshelf chunk')

  // 2. Switch back to 仿真 (1st button)
  await page.click('.shelf-layout button:nth-child(1)')
  await page.waitForSelector('.bookshelf3d-canvas')
  await page.waitForFunction(() => {
    const snap = window.__bookshelf3d?.()
    return snap && snap.bookCount === 28 && snap.books.filter(b => b.fromCover).length >= 8
  }, { timeout: 20000 })
  await sleep(600)

  const snap = await page.evaluate(() => window.__bookshelf3d())
  check(snap.bookCount === 28, `renders all 28 books in 3D (${snap.bookCount})`)
  check(snap.rowCount >= 2, `packs 28 books into multiple shelves (${snap.rowCount} rows)`)

  const slim = snap.books.find(b => b.id === 'bk-poems')
  const medium = snap.books.find(b => b.id === 'bk-sapiens')
  const thick = snap.books.find(b => b.id === 'bk-epic-zh')
  const huge = snap.books.find(b => b.id === 'bk-decline')
  check(slim.width < medium.width && medium.width < thick.width, `thickness increases visibly with page count (${slim.width} < ${medium.width} < ${thick.width})`)
  check(huge.width / slim.width >= 3.2, `dramatic thick-vs-thin ratio (${(huge.width / slim.width).toFixed(2)}x)`)
  check(thick.fromCover && snap.books.find(b => b.id === 'bk-sapiens').fromCover, 'extracts spine palettes directly from book covers')

  await page.screenshot({ path: path.join(outDir, 'bookshelf-walnut-desktop.png') })

  // 3. First click on a 3D spine pinches/pulls the book out without opening it yet
  const targetBook = snap.books.find(b => b.id === 'bk-epic-zh')
  await page.mouse.click(targetBook.screenX, targetBook.screenY)
  await page.waitForSelector('.bookshelf3d-inspector')
  await page.waitForFunction(() => {
    const cur = window.__bookshelf3d?.()
    const item = cur?.books.find(b => b.id === 'bk-epic-zh')
    return cur?.selectedId === 'bk-epic-zh' && item && item.pull >= 0.9
  }, { timeout: 5000 })
  check(await page.evaluate(() => !window.__store.getState().current && !window.__store.getState().loading), 'first click pinches book out without opening reader')
  const inspectorText = await page.$eval('.bookshelf3d-inspector', el => el.textContent)
  check(inspectorText.includes('史记') && /约 \d+ 页/.test(inspectorText), `inspector shows title and estimated pages: ${inspectorText.trim()}`)
  await page.screenshot({ path: path.join(outDir, 'bookshelf-walnut-selected.png') })

  // Clicking a different spine smoothly tucks the first back and pinches the second out
  const secondBook = (await page.evaluate(() => window.__bookshelf3d())).books.find(b => b.id === 'bk-sapiens')
  await page.mouse.click(secondBook.screenX, secondBook.screenY)
  await page.waitForFunction(() => {
    const cur = window.__bookshelf3d?.()
    const first = cur?.books.find(b => b.id === 'bk-epic-zh')
    const second = cur?.books.find(b => b.id === 'bk-sapiens')
    return cur?.selectedId === 'bk-sapiens' && first && first.pull < 0.15 && second && second.pull >= 0.9
  }, { timeout: 5000 })
  check(await page.evaluate(() => !window.__store.getState().current), 'clicking another spine switches pinched-out selection cleanly')

  // 4. Desk theme switch updates 3D cabinet wood & lighting cleanly
  await page.evaluate(() => window.__store.getState().setDesk('ash'))
  await sleep(500)
  await page.screenshot({ path: path.join(outDir, 'bookshelf-ash-desktop.png') })

  await page.evaluate(() => window.__store.getState().setDesk('baize'))
  await sleep(500)
  await page.screenshot({ path: path.join(outDir, 'bookshelf-baize-desktop.png') })

  await page.evaluate(() => window.__store.getState().setDesk('walnut'))
  await sleep(300)

  // 5. Search filters the 3D bookshelf dynamically
  await page.type('.shelf-search input', '史')
  await page.waitForFunction(() => (window.__bookshelf3d?.()?.bookCount ?? 0) > 0 && window.__bookshelf3d().bookCount < 10)
  const filteredCount = await page.evaluate(() => window.__bookshelf3d().bookCount)
  check(filteredCount >= 3 && filteredCount < 10, `search filters 3D bookshelf dynamically (${filteredCount} books)`)
  await page.click('.shelf-search button')
  await page.waitForFunction(() => window.__bookshelf3d?.()?.bookCount === 28)

  // 6. Reload persists bookshelf layout choice
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.bookshelf3d-canvas')
  check(await page.$eval('.shelf', el => el.dataset.layout) === 'bookshelf', 'bookshelf layout persists across reload')

  // 7. Mobile viewport frames cleanly without horizontal overflow
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.waitForSelector('.bookshelf3d-canvas')
  await sleep(700)
  check(await page.$eval('.shelf-list', el => el.scrollWidth <= el.clientWidth + 1), '3D bookshelf fits 390px phone without horizontal overflow')
  await page.screenshot({ path: path.join(outDir, 'bookshelf-walnut-mobile.png') })

  // 8. Second click on an already pinched-out spine opens the book in the reader
  await page.setViewport({ width: 1440, height: 920 })
  await page.waitForSelector('.bookshelf3d-canvas')
  await sleep(500)
  const reopenTarget = (await page.evaluate(() => window.__bookshelf3d())).books.find(b => b.id === 'bk-epic-zh')
  await page.mouse.click(reopenTarget.screenX, reopenTarget.screenY)
  await page.waitForFunction(() => window.__bookshelf3d?.()?.selectedId === 'bk-epic-zh')
  await sleep(450)
  const pulledTarget = (await page.evaluate(() => window.__bookshelf3d())).books.find(b => b.id === 'bk-epic-zh')
  await page.mouse.click(pulledTarget.screenX, pulledTarget.screenY)
  await page.waitForFunction(() => window.__store.getState().current?.meta.id === 'bk-epic-zh' && !window.__store.getState().loading, { timeout: 60000 })
  check(await page.evaluate(() => window.__store.getState().open), 'second click on pinched-out spine opens the book')

  check(errors.length === 0, `no browser page errors: ${errors.join('; ')}`)
} finally {
  await browser.close()
}
