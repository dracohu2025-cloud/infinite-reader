import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError } from '../api/http.ts'
import type { Annotation } from '../book/annotations.ts'
import type { BookMeta } from '../book/types.ts'
import { ApiAdapter } from './apiAdapter.ts'
import { CloudOfflineCache, MemoryOfflineCacheBackend } from './offlineCache.ts'
import { clearOfflineUser, isOfflineNetworkError, loadOfflineUser, saveOfflineUser } from './offlineSession.ts'

function sampleBook(id: string, overrides: Partial<BookMeta> = {}): BookMeta {
  return {
    id,
    title: `Book ${id}`,
    author: 'Author',
    language: 'zh-CN',
    addedAt: 1000,
    size: 4096,
    status: 'ready',
    ...overrides,
  }
}

function sampleAnnotation(id: string, bookId: string, withNote = true): Annotation {
  return {
    id,
    bookId,
    locator: { chapter: 0, start: 5, end: 25 },
    quote: '测试摘录',
    kind: 'highlight',
    color: 'yellow',
    ...(withNote ? { note: { text: '离线笔记', x: 0, y: 0, rot: 0 } } : {}),
    createdAt: 100,
    updatedAt: 200,
  }
}

test('CloudOfflineCache isolates users, preserves pinned state, overlays progress, and prunes deleted books', async () => {
  const cache = new CloudOfflineCache(new MemoryOfflineCacheBackend())
  assert.equal(await cache.hasLibrarySnapshot('u1'), false)

  await cache.replaceLibrary('u1', [sampleBook('b1', { lastLeaf: 2, lastReadAt: 100 }), sampleBook('b2', { addedAt: 2000 })])
  await cache.replaceLibrary('u2', [sampleBook('b9', { title: 'Other User Book' })])
  assert.equal(await cache.hasLibrarySnapshot('u1'), true)

  const blob1 = new Blob(['epub-bytes-1'], { type: 'application/epub+zip' })
  await cache.putBookFile('u1', 'b1', blob1, 'pinned')
  // An automatic read cache must never downgrade an explicitly pinned offline copy.
  const info = await cache.putBookFile('u1', 'b1', blob1, 'auto')
  assert.equal(info.source, 'pinned')
  await cache.putCover('u1', 'b1', 'data:image/png;base64,AAAA')
  await cache.putAnnotations('u1', 'b1', [sampleAnnotation('a1', 'b1')])
  await cache.putPendingProgress('u1', 'b1', { leaf: 9, percent: 45, updatedAt: 500 })

  const u1Books = await cache.listBooks('u1')
  assert.equal(u1Books.length, 2)
  const b1 = u1Books.find((b) => b.id === 'b1')!
  assert.equal(b1.lastLeaf, 9)
  assert.equal(b1.lastPercent, 45)
  assert.equal(b1.coverDataUrl, 'data:image/png;base64,AAAA')

  // User isolation: u2 never sees u1's files or library.
  assert.equal(await cache.getBookFile('u2', 'b1'), null)
  assert.deepEqual(Object.keys(await cache.listCachedFiles('u2')), [])
  assert.deepEqual((await cache.listBooks('u2')).map((b) => b.id), ['b9'])

  // Server library refresh without b1 prunes b1's file, cover, annotations, and pending progress.
  await cache.replaceLibrary('u1', [sampleBook('b2', { addedAt: 2000 })])
  assert.equal(await cache.getBookFile('u1', 'b1'), null)
  assert.equal(await cache.getCover('u1', 'b1'), null)
  assert.deepEqual(await cache.getAnnotations('u1', 'b1'), [])
  assert.deepEqual(await cache.listPendingProgress('u1'), [])

  // Explicit sign-out purge removes only that user's records.
  await cache.clearUser('u1')
  assert.equal(await cache.hasLibrarySnapshot('u1'), false)
  assert.equal(await cache.hasLibrarySnapshot('u2'), true)
})

test('CloudOfflineCache removePendingProgress ignores stale acknowledgements', async () => {
  const cache = new CloudOfflineCache(new MemoryOfflineCacheBackend())
  await cache.putPendingProgress('u1', 'b1', { leaf: 3, percent: 15, updatedAt: 1000 })
  await cache.putPendingProgress('u1', 'b1', { leaf: 7, percent: 35, updatedAt: 2000 })
  await cache.removePendingProgress('u1', 'b1', 1000)
  assert.equal((await cache.listPendingProgress('u1')).length, 1)
  await cache.removePendingProgress('u1', 'b1', 2000)
  assert.equal((await cache.listPendingProgress('u1')).length, 0)
})

test('offlineSession persists, validates, and clears cached user snapshots', () => {
  const store = new Map<string, string>()
  const prev = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    },
  })
  try {
    assert.equal(loadOfflineUser(), null)
    saveOfflineUser({ id: 'u1', email: 'reader@example.com', name: 'Reader', avatar_url: null, can_view_cost_debug: false })
    assert.deepEqual(loadOfflineUser(), {
      id: 'u1',
      email: 'reader@example.com',
      name: 'Reader',
      avatar_url: null,
      can_view_cost_debug: false,
    })
    clearOfflineUser()
    assert.equal(loadOfflineUser(), null)
    assert.equal(isOfflineNetworkError(new ApiError(0, 'network', 'Network error')), true)
    assert.equal(isOfflineNetworkError(new ApiError(401, 'unauthorized', 'Unauthorized')), false)
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prev })
  }
})

test('ApiAdapter serves cached books, EPUB files, annotations, and replays offline edits and progress', async (t) => {
  const ls = new Map<string, string>()
  const prevLs = globalThis.localStorage
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let isOnline = true
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v) },
      removeItem: (k: string) => { ls.delete(k) },
    },
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    get: () => ({ onLine: isOnline }),
  })

  const cache = new CloudOfflineCache(new MemoryOfflineCacheBackend())
  let fileFetches = 0
  const calls: { method: string; path: string; body?: unknown }[] = []

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const pathname = new URL(url, 'https://ereader.space').pathname
    if (!isOnline) throw new TypeError('Failed to fetch')
    calls.push({ method, path: pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })

    if (pathname === '/api/books' && method === 'GET') {
      return new Response(JSON.stringify({
        books: [{
          id: 'cloud-1',
          title: '朝鲜战争',
          author: '王树增',
          language: 'zh-CN',
          filename: 'cw.epub',
          sizeBytes: 12,
          hasCover: false,
          status: 'ready',
          chapterCount: 2,
          chunkCount: 10,
          indexedChunks: 10,
          progress: { percent: 10, location: { leaf: 2 }, updatedAt: 100 },
          createdAt: 100,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (pathname === '/api/books/cloud-1/file') {
      fileFetches++
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'application/epub+zip' },
      })
    }
    if (pathname === '/api/books/cloud-1/annotations' && method === 'GET') {
      return new Response(JSON.stringify({
        annotations: [{
          id: 'ann-1',
          bookId: 'cloud-1',
          kind: 'highlight',
          color: 'yellow',
          anchor: { chapter: 0, start: 0, end: 10, quote: '原文' },
          text: '原文',
          noteId: 'n_ann-1',
          createdAt: 10,
          updatedAt: 20,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (pathname === '/api/books/cloud-1/notes' && method === 'GET') {
      return new Response(JSON.stringify({
        notes: [{
          id: 'n_ann-1',
          bookId: 'cloud-1',
          text: '原笔记',
          color: '#2b241d',
          x: 0,
          y: 0,
          annotationId: 'ann-1',
          anchor: { chapter: 0, start: 0, end: 10, rot: 0 },
          createdAt: 10,
          updatedAt: 20,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  try {
    const adapter = new ApiAdapter(cache)
    adapter.setUserId('user-1')

    // 1. Online fetch populates offline cache.
    const onlineBooks = await adapter.listBooks()
    assert.equal(onlineBooks.length, 1)
    assert.equal(onlineBooks[0].title, '朝鲜战争')
    const blob = await adapter.getBookFile('cloud-1')
    assert.equal(blob?.size, 8)
    assert.equal(fileFetches, 1)
    const anns = await adapter.listAnnotations('cloud-1')
    assert.equal(anns.length, 1)
    assert.equal(anns[0].note?.text, '原笔记')

    // Wait a microtask for background cache puts to finish.
    await new Promise((r) => setTimeout(r, 20))

    // 2. Subsequent online read hits local cache instead of re-downloading EPUB.
    const cachedOnlineBlob = await adapter.getBookFile('cloud-1')
    assert.equal(cachedOnlineBlob?.size, 8)
    assert.equal(fileFetches, 1)

    // 3. Go offline (airplane mode!) with a brand-new adapter instance (simulating browser restart).
    isOnline = false
    const offlineAdapter = new ApiAdapter(cache)
    offlineAdapter.setUserId('user-1')
    const offlineBooks = await offlineAdapter.listBooks()
    assert.equal(offlineBooks.length, 1)
    assert.equal(offlineBooks[0].id, 'cloud-1')

    const offlineBlob = await offlineAdapter.getBookFile('cloud-1')
    assert.equal(offlineBlob?.size, 8)

    await assert.rejects(() => offlineAdapter.getBookFile('cloud-missing'), (err: unknown) => {
      return err instanceof ApiError && err.code === 'offline_not_cached'
    })

    const offlineAnns = await offlineAdapter.listAnnotations('cloud-1')
    assert.equal(offlineAnns.length, 1)

    // Remove the sticky note from ann-1 while offline, and queue offline reading progress.
    const cleared: Annotation = { ...offlineAnns[0], updatedAt: 500 }
    delete cleared.note
    await offlineAdapter.putAnnotation(cleared)
    await cache.putPendingProgress('user-1', 'cloud-1', { leaf: 12, percent: 60, updatedAt: 600 })

    // Verify offline listAnnotations reflects note removal immediately.
    const afterClear = await offlineAdapter.listAnnotations('cloud-1')
    assert.equal(afterClear[0].note, undefined)

    // 4. Reconnect on a fresh adapter instance and verify note deletion + progress replay to server!
    isOnline = true
    calls.length = 0
    const reconnected = new ApiAdapter(cache)
    reconnected.setUserId('user-1')
    await reconnected.replay()

    assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/api/books/cloud-1/notes/n_ann-1'),
      'offline sticky-note removal must delete the server note after reload')
    assert.ok(calls.some((c) => c.method === 'PUT' && c.path === '/api/books/cloud-1/progress'),
      'offline reading progress must sync to server on reconnect')
    assert.equal(await reconnected.pendingSyncCount(), 0)
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLs })
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
})

test('CloudOfflineCache stores, isolates, and prunes PDF CanonicalDocV1 and OCR figure assets', async () => {
  const cache = new CloudOfflineCache(new MemoryOfflineCacheBackend())
  await cache.replaceLibrary('u1', [sampleBook('pdf-1', { format: 'pdf' })])

  await cache.putCanonicalDoc('u1', 'pdf-1', {
    schemaVersion: 1,
    source: 'pdf_ocr',
    meta: { title: 'Scanned PDF', author: null, language: 'zh', pageCount: 3 },
    toc: [],
    chapters: [{ index: 0, href: 'chapter-0', title: 'Ch 1', blocks: [{ kind: 'p', text: 'OCR body' }] }],
  })
  const asset = new Blob(['jpeg-data'], { type: 'image/jpeg' })
  await cache.putDocAsset('u1', 'pdf-1', 'p1-0-map.jpg', asset)

  const gotDoc = await cache.getCanonicalDoc('u1', 'pdf-1')
  assert.equal(gotDoc?.source, 'pdf_ocr')
  assert.equal((await cache.getDocAsset('u1', 'pdf-1', 'p1-0-map.jpg'))?.size, asset.size)
  // User isolation
  assert.equal(await cache.getCanonicalDoc('u2', 'pdf-1'), null)
  assert.equal(await cache.getDocAsset('u2', 'pdf-1', 'p1-0-map.jpg'), null)

  // Deleting book prunes canonical doc and OCR figure assets
  await cache.deleteBook('u1', 'pdf-1')
  assert.equal(await cache.getCanonicalDoc('u1', 'pdf-1'), null)
  assert.equal(await cache.getDocAsset('u1', 'pdf-1', 'p1-0-map.jpg'), null)
})
