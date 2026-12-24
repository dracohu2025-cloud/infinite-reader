// Real production build + real Service Worker + real Chrome airplane-mode offline E2E check.
// Starts a local HTTP server serving web/dist and mock /api endpoints, caches cloud books
// online, cuts all network (CDP offline + server offline gate), verifies full offline reload,
// book reading, annotation/note editing, cross-book new-tab navigation, and reconnect sync.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { default: puppeteer } = await import(process.env.PUPPETEER_CORE || 'puppeteer-core')
const webRoot = fileURLToPath(new URL('..', import.meta.url))
const distDir = path.join(webRoot, 'dist')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.epub': 'application/epub+zip',
  '.txt': 'text/plain; charset=utf-8',
}

const zhEpub = await fs.readFile(path.join(webRoot, 'public/samples/zh-sample.epub'))
const aliceEpub = await fs.readFile(path.join(webRoot, 'public/samples/alice.epub'))

const user = { id: 'offline-u1', email: 'flight@example.com', name: 'Flight Reader', avatar_url: null, can_view_cost_debug: false }
const books = [
  {
    id: 'cloud-zh',
    title: '智人之后（云端离线测试）',
    author: '测试作者',
    language: 'zh-CN',
    filename: 'zh-sample.epub',
    sizeBytes: zhEpub.length,
    hasCover: false,
    status: 'ready',
    chapterCount: 3,
    chunkCount: 10,
    indexedChunks: 10,
    progress: { percent: 12, location: { leaf: 1 }, updatedAt: Date.now() - 5000 },
    createdAt: Date.now() - 10_000,
  },
  {
    id: 'cloud-alice',
    title: 'Alice Cloud Edition',
    author: 'Lewis Carroll',
    language: 'en',
    filename: 'alice.epub',
    sizeBytes: aliceEpub.length,
    hasCover: false,
    status: 'ready',
    chapterCount: 12,
    chunkCount: 20,
    indexedChunks: 20,
    progress: null,
    createdAt: Date.now() - 20_000,
  },
]

const serverAnnotations = { 'cloud-zh': [], 'cloud-alice': [] }
const serverNotes = { 'cloud-zh': [], 'cloud-alice': [] }
const serverProgress = {}
let serverOffline = false
let fileDownloads = { 'cloud-zh': 0, 'cloud-alice': 0 }

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

const server = http.createServer(async (req, res) => {
  if (serverOffline) {
    res.destroy()
    return
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname

  if (pathname.startsWith('/api/')) {
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (pathname === '/api/auth/me') return json({ user })
    if (pathname === '/api/auth/providers') return json({ email: true, google: false })
    if (pathname === '/api/auth/logout') return json({ ok: true })
    if (pathname === '/api/billing/status') return json({ mode: 'off', plan: 'free', canUseAi: true, credits: { total: 0 }, limits: {} })
    if (pathname === '/api/books' && req.method === 'GET') return json({ books })

    const fileMatch = /^\/api\/books\/([^/]+)\/file$/.exec(pathname)
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1])
      const data = id === 'cloud-zh' ? zhEpub : id === 'cloud-alice' ? aliceEpub : null
      if (!data) return json({ error: { code: 'not_found', message: 'Not found' } }, 404)
      fileDownloads[id] = (fileDownloads[id] ?? 0) + 1
      res.writeHead(200, { 'content-type': 'application/epub+zip', 'content-length': String(data.length) })
      res.end(data)
      return
    }

    const annMatch = /^\/api\/books\/([^/]+)\/annotations(?:\/([^/]+))?$/.exec(pathname)
    if (annMatch) {
      const bookId = decodeURIComponent(annMatch[1])
      if (req.method === 'GET') return json({ annotations: serverAnnotations[bookId] ?? [] })
      if (req.method === 'POST') {
        const body = await readBody(req)
        serverAnnotations[bookId] = [...(serverAnnotations[bookId] ?? []).filter((a) => a.id !== body.id), { ...body, bookId, createdAt: Date.now(), updatedAt: Date.now() }]
        return json({ ok: true }, 201)
      }
      if (req.method === 'PATCH') {
        const body = await readBody(req)
        const id = decodeURIComponent(annMatch[2] || '')
        serverAnnotations[bookId] = (serverAnnotations[bookId] ?? []).map((a) => (a.id === id ? { ...a, ...body, updatedAt: Date.now() } : a))
        return json({ ok: true })
      }
      return json({ ok: true })
    }

    const noteMatch = /^\/api\/books\/([^/]+)\/notes(?:\/([^/]+))?$/.exec(pathname)
    if (noteMatch) {
      const bookId = decodeURIComponent(noteMatch[1])
      if (req.method === 'GET') return json({ notes: serverNotes[bookId] ?? [] })
      if (req.method === 'POST') {
        const body = await readBody(req)
        serverNotes[bookId] = [...(serverNotes[bookId] ?? []).filter((n) => n.id !== body.id), { ...body, bookId, createdAt: Date.now(), updatedAt: Date.now() }]
        return json({ ok: true }, 201)
      }
      if (req.method === 'PATCH') {
        const body = await readBody(req)
        const id = decodeURIComponent(noteMatch[2] || '')
        serverNotes[bookId] = (serverNotes[bookId] ?? []).map((n) => (n.id === id ? { ...n, ...body, updatedAt: Date.now() } : n))
        return json({ ok: true })
      }
      return json({ ok: true })
    }

    const progMatch = /^\/api\/books\/([^/]+)\/progress$/.exec(pathname)
    if (progMatch && req.method === 'PUT') {
      const bookId = decodeURIComponent(progMatch[1])
      const body = await readBody(req)
      serverProgress[bookId] = body
      return json({ ok: true })
    }

    return json({ ok: true })
  }

  const isShell = pathname === '/' || pathname === '/index.html' || pathname === '/shelf' || pathname === '/shelf/' || pathname.startsWith('/book/')
  const rel = isShell ? 'index.html' : pathname.replace(/^\/+/, '')
  const filePath = path.join(distDir, rel)
  try {
    const data = await fs.readFile(filePath)
    const ext = path.extname(filePath)
    const headers = {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': isShell ? 'private, no-store' : rel === 'sw.js' ? 'no-cache' : 'public, max-age=3600',
    }
    res.writeHead(200, headers)
    res.end(data)
  } catch {
    res.writeHead(404)
    res.end('Not found')
  }
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const origin = `http://127.0.0.1:${port}`

const check = (ok, label) => {
  assert.ok(ok, label)
  console.log('PASS', label)
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader'],
  defaultViewport: { width: 1280, height: 900 },
})

try {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))

  await page.evaluateOnNewDocument(() => {
    try {
      localStorage.setItem('ir:locale', 'zh-CN')
      if (!localStorage.getItem('ir.shelf.layout')) localStorage.setItem('ir.shelf.layout', 'compact')
    } catch { /* ignore */ }
  })

  // 1. Open shelf online, verify manifest + SW registration + activation.
  await page.goto(`${origin}/shelf`, { waitUntil: 'networkidle0' })
  await page.waitForFunction(() => window.__store?.getState().session.status === 'user')
  await page.waitForSelector('.shelf-book-open:not([data-sample])')
  const manifestRes = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]')?.getAttribute('href')
    if (!link) return null
    const res = await fetch(link)
    return { status: res.status, json: await res.json() }
  })
  check(manifestRes?.status === 200 && manifestRes.json.start_url === '/shelf' && manifestRes.json.display === 'standalone',
    'PWA manifest loads with standalone shelf start_url')

  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/')
    return Boolean(reg?.active)
  }, { timeout: 20_000 })
  check(true, 'Service Worker registers, precaches shell, and activates cleanly')

  // 2. Open first book online (auto-caches EPUB + fonts), return to shelf, then pin second book via "全部离线缓存".
  await page.click('.shelf-books li:nth-child(1) .shelf-book-open')
  await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 60_000 })
  check(fileDownloads['cloud-zh'] === 1, 'opening cloud book downloads EPUB once and caches it automatically')

  await page.evaluate(() => window.__store.getState().returnToShelf())
  await page.waitForSelector('.shelf-books li[data-offline="cached"]')
  check((await page.$$('.shelf-books li[data-offline="cached"]')).length === 1, 'opened cloud book displays cached badge on shelf')

  await page.click('[data-offline-download-all]')
  await page.waitForFunction(() => document.querySelectorAll('.shelf-books li[data-offline="cached"]').length === 2, { timeout: 60_000 })
  check(fileDownloads['cloud-zh'] === 1 && fileDownloads['cloud-alice'] === 1,
    'Cache all offline downloads only uncached books and skips already-cached EPUBs')
  await page.waitForFunction(async () => {
    const cacheName = (await caches.keys()).find((k) => k.startsWith('ir-assets-'))
    if (!cacheName) return false
    const cache = await caches.open(cacheName)
    const keys = await cache.keys()
    return keys.some((req) => req.url.includes('lxgw-wenkai') && req.url.endsWith('.woff2'))
  }, { timeout: 15_000 })
  check(true, 'first-visit reading and offline download pre-warm CJK font subsets into SW cache')

  // 3. Enter TRUE AIRPLANE MODE (both CDP offline + server hard cut).
  const cdp = await page.createCDPSession()
  await cdp.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  })
  serverOffline = true

  // 4. Hard reload /shelf completely offline!
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__store?.getState().session.status === 'user', { timeout: 30_000 })
  await page.waitForSelector('.shelf-book-open:not([data-sample])', { timeout: 30_000 })
  await page.waitForSelector('.shelf-offline-pill', { timeout: 10_000 })
  const offlineShelfCount = await page.$$eval('.shelf-book-open', (els) => els.length)
  check(offlineShelfCount === 2, 'offline reload of /shelf restores signed-in cloud shelf via SW + IndexedDB')

  // 5. Open cloud-zh completely offline, turn a page, create highlight + inline note, and reload while STILL offline!
  await page.click('.shelf-books li:nth-child(1) .shelf-book-open')
  await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 60_000 })
  await page.evaluate(async () => {
    const st = window.__store.getState()
    st.scene.goToLeaf(2)
    await st.saveReadingProgress()
    st.setPopover({ kind: 'selection', locator: { chapter: 0, start: 0, end: 12 }, text: '离线划线原文', rect: { left: 100, top: 100, width: 80, height: 24 } })
    await st.mark('highlight', 'yellow', true)
    const created = window.__store.getState().annotations.at(-1)
    await st.updateNoteText(created.id, '飞机上写下的离线笔记')
    st.finishNoteEditing(false)
  })
  await new Promise((r) => setTimeout(r, 300))

  // Reload the /book/cloud-zh URL directly while STILL completely offline!
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 60_000 })
  const offlineRestored = await page.evaluate(() => {
    const st = window.__store.getState()
    return {
      bookId: st.current?.meta.id,
      turned: st.turned,
      noteText: st.annotations.find((a) => a.note?.text)?.note?.text ?? null,
    }
  })
  check(offlineRestored.bookId === 'cloud-zh' && offlineRestored.noteText === '飞机上写下的离线笔记',
    'reloading /book/<id> completely offline reopens book and preserves offline highlight + note')

  // 6. Simulate clicking a cross-book passage anchor: open a BRAND-NEW TAB directly to /book/cloud-alice#passage=0:0:20 while offline!
  const tab2 = await context.newPage()
  tab2.setDefaultTimeout(60_000)
  tab2.on('pageerror', (e) => errors.push(e.message))
  const cdp2 = await tab2.createCDPSession()
  await cdp2.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  })
  await tab2.goto(`${origin}/book/cloud-alice#passage=0:0:20`, { waitUntil: 'domcontentloaded' })
  await tab2.waitForFunction(() => window.__reader?.hasBook && !window.__store.getState().loading, { timeout: 60_000 })
  const tab2State = await tab2.evaluate(() => ({
    bookId: window.__store.getState().current?.meta.id,
    open: window.__store.getState().open,
    online: window.__store.getState().online,
  }))
  check(tab2State.bookId === 'cloud-alice' && tab2State.open && tab2State.online === false,
    'new tab to /book/<id>#passage=... works completely offline via SW + IndexedDB')
  await tab2.close()

  // 7. Reconnect internet (plane landed!) and verify offline highlight, note, and reading progress sync automatically!
  serverOffline = false
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  const startWait = Date.now()
  while (Date.now() - startWait < 10_000) {
    if (serverNotes['cloud-zh'].some((n) => n.text === '飞机上写下的离线笔记') && serverProgress['cloud-zh']) break
    await new Promise((r) => setTimeout(r, 150))
  }
  check(serverAnnotations['cloud-zh'].length === 1 && serverNotes['cloud-zh'].some((n) => n.text === '飞机上写下的离线笔记'),
    'reconnecting automatically replays offline highlights and inline notes to cloud API')
  check(Boolean(serverProgress['cloud-zh']),
    'reconnecting automatically syncs offline reading progress to cloud API')

  // 8. Sign out clears offline cloud cache for privacy.
  await page.evaluate(() => window.__store.getState().logout())
  await page.waitForFunction(() => window.__store.getState().session.status === 'anon')
  const cachedAfterLogout = await page.evaluate(() => localStorage.getItem('ir:offline-user:v1'))
  check(cachedAfterLogout === null, 'signing out clears persisted offline user snapshot')

  check(errors.length === 0, `no browser page errors: ${errors.join('; ')}`)
  await context.close()
} finally {
  await browser.close()
  server.close()
}
