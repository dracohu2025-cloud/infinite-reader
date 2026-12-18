import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { CanonicalDocV1 } from '../../../shared/canonicalDoc.ts'
import type { Annotation } from '../book/annotations.ts'
import type { BookMeta } from '../book/types.ts'

export type OfflineFileSource = 'auto' | 'pinned'

export interface OfflineBookInfo {
  bookId: string
  sizeBytes: number
  savedAt: number
  source: OfflineFileSource
}

export interface PendingProgress {
  bookId: string
  leaf?: number
  percent?: number
  updatedAt: number
}

interface LibraryRecord {
  key: string
  userId: string
  bookId: string
  meta: BookMeta
  updatedAt: number
}

interface LibraryMetaRecord {
  userId: string
  syncedAt: number
}

interface FileRecord {
  key: string
  userId: string
  bookId: string
  blob: Blob
}

interface FileIndexRecord {
  key: string
  userId: string
  bookId: string
  sizeBytes: number
  savedAt: number
  source: OfflineFileSource
}

interface CoverRecord {
  key: string
  userId: string
  bookId: string
  dataUrl: string
  savedAt: number
}

interface AnnotationsRecord {
  key: string
  userId: string
  bookId: string
  annotations: Annotation[]
  savedAt: number
}

interface ProgressRecord extends PendingProgress {
  key: string
  userId: string
}

interface DocRecord {
  key: string
  userId: string
  bookId: string
  doc: CanonicalDocV1
  savedAt: number
}

interface DocAssetRecord {
  key: string
  bookKey: string
  userId: string
  bookId: string
  assetId: string
  blob: Blob
  savedAt: number
}

interface OfflineCacheSchema extends DBSchema {
  library: { key: string; value: LibraryRecord; indexes: { byUser: string } }
  libraryMeta: { key: string; value: LibraryMetaRecord }
  files: { key: string; value: FileRecord; indexes: { byUser: string } }
  fileIndex: { key: string; value: FileIndexRecord; indexes: { byUser: string } }
  covers: { key: string; value: CoverRecord; indexes: { byUser: string } }
  annotations: { key: string; value: AnnotationsRecord; indexes: { byUser: string } }
  progress: { key: string; value: ProgressRecord; indexes: { byUser: string } }
  docs: { key: string; value: DocRecord; indexes: { byUser: string } }
  docAssets: { key: string; value: DocAssetRecord; indexes: { byUser: string; byBook: string } }
}

const DB_NAME = 'infinite-reader-cloud-cache'
const DB_VERSION = 2

function scopedKey(userId: string, bookId: string): string {
  return `${userId}:${bookId}`
}

function scopedAssetKey(userId: string, bookId: string, assetId: string): string {
  return `${userId}:${bookId}:${assetId}`
}

export interface OfflineCacheBackend {
  getLibraryMeta(userId: string): Promise<LibraryMetaRecord | undefined>
  putLibraryMeta(record: LibraryMetaRecord): Promise<void>
  deleteLibraryMeta(userId: string): Promise<void>

  listLibrary(userId: string): Promise<LibraryRecord[]>
  getLibrary(key: string): Promise<LibraryRecord | undefined>
  putLibrary(record: LibraryRecord): Promise<void>
  deleteLibrary(key: string): Promise<void>

  getFile(key: string): Promise<FileRecord | undefined>
  putFile(record: FileRecord, index: FileIndexRecord): Promise<void>
  deleteFile(key: string): Promise<void>
  getFileIndex(key: string): Promise<FileIndexRecord | undefined>
  listFileIndex(userId: string): Promise<FileIndexRecord[]>

  getCover(key: string): Promise<CoverRecord | undefined>
  listCovers(userId: string): Promise<CoverRecord[]>
  putCover(record: CoverRecord): Promise<void>
  deleteCover(key: string): Promise<void>

  getAnnotations(key: string): Promise<AnnotationsRecord | undefined>
  listAnnotations(userId: string): Promise<AnnotationsRecord[]>
  putAnnotations(record: AnnotationsRecord): Promise<void>
  deleteAnnotations(key: string): Promise<void>

  getProgress(key: string): Promise<ProgressRecord | undefined>
  listProgress(userId: string): Promise<ProgressRecord[]>
  putProgress(record: ProgressRecord): Promise<void>
  deleteProgress(key: string): Promise<void>

  getDoc(key: string): Promise<DocRecord | undefined>
  listDocs(userId: string): Promise<DocRecord[]>
  putDoc(record: DocRecord): Promise<void>
  deleteDoc(key: string): Promise<void>

  getDocAsset(key: string): Promise<DocAssetRecord | undefined>
  putDocAsset(record: DocAssetRecord): Promise<void>
  deleteDocAssetsForBook(bookKey: string): Promise<void>

  clearUser(userId: string): Promise<void>
}

export class MemoryOfflineCacheBackend implements OfflineCacheBackend {
  private library = new Map<string, LibraryRecord>()
  private libraryMeta = new Map<string, LibraryMetaRecord>()
  private files = new Map<string, FileRecord>()
  private fileIndex = new Map<string, FileIndexRecord>()
  private covers = new Map<string, CoverRecord>()
  private annotations = new Map<string, AnnotationsRecord>()
  private progress = new Map<string, ProgressRecord>()
  private docs = new Map<string, DocRecord>()
  private docAssets = new Map<string, DocAssetRecord>()

  async getLibraryMeta(userId: string) { return this.libraryMeta.get(userId) }
  async putLibraryMeta(record: LibraryMetaRecord) { this.libraryMeta.set(record.userId, record) }
  async deleteLibraryMeta(userId: string) { this.libraryMeta.delete(userId) }

  async listLibrary(userId: string) { return [...this.library.values()].filter((r) => r.userId === userId) }
  async getLibrary(key: string) { return this.library.get(key) }
  async putLibrary(record: LibraryRecord) { this.library.set(record.key, record) }
  async deleteLibrary(key: string) { this.library.delete(key) }

  async getFile(key: string) { return this.files.get(key) }
  async putFile(record: FileRecord, index: FileIndexRecord) {
    this.files.set(record.key, record)
    this.fileIndex.set(index.key, index)
  }
  async deleteFile(key: string) {
    this.files.delete(key)
    this.fileIndex.delete(key)
  }
  async getFileIndex(key: string) { return this.fileIndex.get(key) }
  async listFileIndex(userId: string) { return [...this.fileIndex.values()].filter((r) => r.userId === userId) }

  async getCover(key: string) { return this.covers.get(key) }
  async listCovers(userId: string) { return [...this.covers.values()].filter((r) => r.userId === userId) }
  async putCover(record: CoverRecord) { this.covers.set(record.key, record) }
  async deleteCover(key: string) { this.covers.delete(key) }

  async getAnnotations(key: string) { return this.annotations.get(key) }
  async listAnnotations(userId: string) { return [...this.annotations.values()].filter((r) => r.userId === userId) }
  async putAnnotations(record: AnnotationsRecord) { this.annotations.set(record.key, record) }
  async deleteAnnotations(key: string) { this.annotations.delete(key) }

  async getProgress(key: string) { return this.progress.get(key) }
  async listProgress(userId: string) { return [...this.progress.values()].filter((r) => r.userId === userId) }
  async putProgress(record: ProgressRecord) { this.progress.set(record.key, record) }
  async deleteProgress(key: string) { this.progress.delete(key) }

  async getDoc(key: string) { return this.docs.get(key) }
  async listDocs(userId: string) { return [...this.docs.values()].filter((r) => r.userId === userId) }
  async putDoc(record: DocRecord) { this.docs.set(record.key, record) }
  async deleteDoc(key: string) { this.docs.delete(key) }

  async getDocAsset(key: string) { return this.docAssets.get(key) }
  async putDocAsset(record: DocAssetRecord) { this.docAssets.set(record.key, record) }
  async deleteDocAssetsForBook(bookKey: string) {
    for (const [k, v] of this.docAssets) if (v.bookKey === bookKey) this.docAssets.delete(k)
  }

  async clearUser(userId: string) {
    this.libraryMeta.delete(userId)
    for (const map of [this.library, this.files, this.fileIndex, this.covers, this.annotations, this.progress, this.docs, this.docAssets]) {
      for (const [k, v] of map) if (v.userId === userId) map.delete(k)
    }
  }
}

class IdbOfflineCacheBackend implements OfflineCacheBackend {
  private dbPromise: Promise<IDBPDatabase<OfflineCacheSchema>> | null = null
  private name: string

  constructor(name = DB_NAME) {
    this.name = name
  }

  private db(): Promise<IDBPDatabase<OfflineCacheSchema>> {
    if (!this.dbPromise) {
      this.dbPromise = openDB<OfflineCacheSchema>(this.name, DB_VERSION, {
        upgrade(db) {
          if (!db.objectStoreNames.contains('library')) {
            const lib = db.createObjectStore('library', { keyPath: 'key' })
            lib.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('libraryMeta')) {
            db.createObjectStore('libraryMeta', { keyPath: 'userId' })
          }
          if (!db.objectStoreNames.contains('files')) {
            const files = db.createObjectStore('files', { keyPath: 'key' })
            files.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('fileIndex')) {
            const fileIndex = db.createObjectStore('fileIndex', { keyPath: 'key' })
            fileIndex.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('covers')) {
            const covers = db.createObjectStore('covers', { keyPath: 'key' })
            covers.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('annotations')) {
            const annotations = db.createObjectStore('annotations', { keyPath: 'key' })
            annotations.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('progress')) {
            const progress = db.createObjectStore('progress', { keyPath: 'key' })
            progress.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('docs')) {
            const docs = db.createObjectStore('docs', { keyPath: 'key' })
            docs.createIndex('byUser', 'userId')
          }
          if (!db.objectStoreNames.contains('docAssets')) {
            const docAssets = db.createObjectStore('docAssets', { keyPath: 'key' })
            docAssets.createIndex('byUser', 'userId')
            docAssets.createIndex('byBook', 'bookKey')
          }
        },
      })
    }
    return this.dbPromise
  }

  async getLibraryMeta(userId: string) { return (await this.db()).get('libraryMeta', userId) }
  async putLibraryMeta(record: LibraryMetaRecord) { await (await this.db()).put('libraryMeta', record) }
  async deleteLibraryMeta(userId: string) { await (await this.db()).delete('libraryMeta', userId) }

  async listLibrary(userId: string) { return (await this.db()).getAllFromIndex('library', 'byUser', userId) }
  async getLibrary(key: string) { return (await this.db()).get('library', key) }
  async putLibrary(record: LibraryRecord) { await (await this.db()).put('library', record) }
  async deleteLibrary(key: string) { await (await this.db()).delete('library', key) }

  async getFile(key: string) { return (await this.db()).get('files', key) }
  async putFile(record: FileRecord, index: FileIndexRecord) {
    const db = await this.db()
    const tx = db.transaction(['files', 'fileIndex'], 'readwrite')
    await tx.objectStore('files').put(record)
    await tx.objectStore('fileIndex').put(index)
    await tx.done
  }
  async deleteFile(key: string) {
    const db = await this.db()
    const tx = db.transaction(['files', 'fileIndex'], 'readwrite')
    await tx.objectStore('files').delete(key)
    await tx.objectStore('fileIndex').delete(key)
    await tx.done
  }
  async getFileIndex(key: string) { return (await this.db()).get('fileIndex', key) }
  async listFileIndex(userId: string) { return (await this.db()).getAllFromIndex('fileIndex', 'byUser', userId) }

  async getCover(key: string) { return (await this.db()).get('covers', key) }
  async listCovers(userId: string) { return (await this.db()).getAllFromIndex('covers', 'byUser', userId) }
  async putCover(record: CoverRecord) { await (await this.db()).put('covers', record) }
  async deleteCover(key: string) { await (await this.db()).delete('covers', key) }

  async getAnnotations(key: string) { return (await this.db()).get('annotations', key) }
  async listAnnotations(userId: string) { return (await this.db()).getAllFromIndex('annotations', 'byUser', userId) }
  async putAnnotations(record: AnnotationsRecord) { await (await this.db()).put('annotations', record) }
  async deleteAnnotations(key: string) { await (await this.db()).delete('annotations', key) }

  async getProgress(key: string) { return (await this.db()).get('progress', key) }
  async listProgress(userId: string) { return (await this.db()).getAllFromIndex('progress', 'byUser', userId) }
  async putProgress(record: ProgressRecord) { await (await this.db()).put('progress', record) }
  async deleteProgress(key: string) { await (await this.db()).delete('progress', key) }

  async getDoc(key: string) { return (await this.db()).get('docs', key) }
  async listDocs(userId: string) { return (await this.db()).getAllFromIndex('docs', 'byUser', userId) }
  async putDoc(record: DocRecord) { await (await this.db()).put('docs', record) }
  async deleteDoc(key: string) { await (await this.db()).delete('docs', key) }

  async getDocAsset(key: string) { return (await this.db()).get('docAssets', key) }
  async putDocAsset(record: DocAssetRecord) { await (await this.db()).put('docAssets', record) }
  async deleteDocAssetsForBook(bookKey: string) {
    const db = await this.db()
    const tx = db.transaction('docAssets', 'readwrite')
    const keys = await tx.objectStore('docAssets').index('byBook').getAllKeys(bookKey)
    for (const k of keys) await tx.objectStore('docAssets').delete(k)
    await tx.done
  }

  async clearUser(userId: string) {
    const db = await this.db()
    const stores = ['library', 'files', 'fileIndex', 'covers', 'annotations', 'progress', 'docs', 'docAssets'] as const
    const tx = db.transaction([...stores, 'libraryMeta'], 'readwrite')
    await tx.objectStore('libraryMeta').delete(userId)
    for (const storeName of stores) {
      const store = tx.objectStore(storeName)
      const keys = await store.index('byUser').getAllKeys(userId)
      for (const k of keys) await store.delete(k)
    }
    await tx.done
  }
}

function defaultBackend(): OfflineCacheBackend {
  return typeof indexedDB !== 'undefined' ? new IdbOfflineCacheBackend() : new MemoryOfflineCacheBackend()
}

/**
 * User-scoped local cache for cloud shelf metadata, EPUB binaries, covers, annotations, and unsynced progress.
 * All entries are isolated by userId and purged on explicit sign-out.
 */
export class CloudOfflineCache {
  private backend: OfflineCacheBackend
  private listeners = new Set<() => void>()

  constructor(backend: OfflineCacheBackend = defaultBackend()) {
    this.backend = backend
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit() {
    for (const listener of this.listeners) {
      try { listener() } catch { /* Ignore subscriber error. */ }
    }
  }

  async hasLibrarySnapshot(userId: string): Promise<boolean> {
    try {
      return Boolean(await this.backend.getLibraryMeta(userId))
    } catch {
      return false
    }
  }

  /** Replace the user's cached cloud shelf with the authoritative server list and prune deleted books. */
  async replaceLibrary(userId: string, books: BookMeta[]): Promise<void> {
    const now = Date.now()
    const keepIds = new Set(books.map((b) => b.id))
    const pending = new Map((await this.backend.listProgress(userId)).map((p) => [p.bookId, p]))

    const [existingLib, existingFiles, existingCovers, existingAnns, existingDocs] = await Promise.all([
      this.backend.listLibrary(userId),
      this.backend.listFileIndex(userId),
      this.backend.listCovers(userId),
      this.backend.listAnnotations(userId),
      this.backend.listDocs(userId),
    ])

    let filesChanged = false
    for (const row of existingLib) {
      if (!keepIds.has(row.bookId)) await this.backend.deleteLibrary(row.key)
    }
    for (const row of existingFiles) {
      if (!keepIds.has(row.bookId)) {
        await this.backend.deleteFile(row.key)
        filesChanged = true
      }
    }
    for (const row of existingCovers) {
      if (!keepIds.has(row.bookId)) await this.backend.deleteCover(row.key)
    }
    for (const row of existingAnns) {
      if (!keepIds.has(row.bookId)) await this.backend.deleteAnnotations(row.key)
    }
    for (const row of existingDocs) {
      if (!keepIds.has(row.bookId)) {
        await this.backend.deleteDoc(row.key)
        await this.backend.deleteDocAssetsForBook(row.key)
      }
    }
    for (const row of pending.values()) {
      if (!keepIds.has(row.bookId)) await this.backend.deleteProgress(row.key)
    }

    for (const book of books) {
      const p = pending.get(book.id)
      const meta: BookMeta = p && p.updatedAt >= (book.lastReadAt ?? 0)
        ? {
            ...book,
            ...(p.leaf !== undefined ? { lastLeaf: p.leaf } : {}),
            ...(p.percent !== undefined ? { lastPercent: p.percent } : {}),
            lastReadAt: p.updatedAt,
          }
        : book
      await this.backend.putLibrary({
        key: scopedKey(userId, book.id),
        userId,
        bookId: book.id,
        meta,
        updatedAt: now,
      })
    }
    await this.backend.putLibraryMeta({ userId, syncedAt: now })
    if (filesChanged) this.emit()
  }

  async upsertBookMeta(userId: string, meta: BookMeta): Promise<void> {
    const now = Date.now()
    await this.backend.putLibrary({
      key: scopedKey(userId, meta.id),
      userId,
      bookId: meta.id,
      meta,
      updatedAt: now,
    })
    const existingMeta = await this.backend.getLibraryMeta(userId)
    if (!existingMeta) await this.backend.putLibraryMeta({ userId, syncedAt: now })
  }

  /** Return cached cloud shelf books with locally cached cover data URLs and pending progress overlaid. */
  async listBooks(userId: string): Promise<BookMeta[]> {
    const [records, covers, pending] = await Promise.all([
      this.backend.listLibrary(userId),
      this.backend.listCovers(userId),
      this.backend.listProgress(userId),
    ])
    const coverMap = new Map(covers.map((c) => [c.bookId, c.dataUrl]))
    const progressMap = new Map(pending.map((p) => [p.bookId, p]))
    return records
      .map((r) => {
        const p = progressMap.get(r.bookId)
        const cachedCover = coverMap.get(r.bookId)
        return {
          ...r.meta,
          ...(cachedCover ? { coverDataUrl: cachedCover } : {}),
          ...(p && p.updatedAt >= (r.meta.lastReadAt ?? 0)
            ? {
                ...(p.leaf !== undefined ? { lastLeaf: p.leaf } : {}),
                ...(p.percent !== undefined ? { lastPercent: p.percent } : {}),
                lastReadAt: p.updatedAt,
              }
            : {}),
        }
      })
      .sort((a, b) => b.addedAt - a.addedAt)
  }

  async getBookFile(userId: string, bookId: string): Promise<Blob | null> {
    try {
      const rec = await this.backend.getFile(scopedKey(userId, bookId))
      return rec?.blob ?? null
    } catch {
      return null
    }
  }

  async putBookFile(userId: string, bookId: string, blob: Blob, source: OfflineFileSource): Promise<OfflineBookInfo> {
    const key = scopedKey(userId, bookId)
    const existing = await this.backend.getFileIndex(key).catch(() => undefined)
    // Never downgrade an explicitly pinned offline book back to 'auto'.
    const finalSource: OfflineFileSource = existing?.source === 'pinned' ? 'pinned' : source
    const savedAt = Date.now()
    const index: FileIndexRecord = {
      key,
      userId,
      bookId,
      sizeBytes: blob.size,
      savedAt,
      source: finalSource,
    }
    await this.backend.putFile({ key, userId, bookId, blob }, index)
    this.emit()
    return { bookId, sizeBytes: index.sizeBytes, savedAt, source: finalSource }
  }

  async removeBookFile(userId: string, bookId: string): Promise<void> {
    const key = scopedKey(userId, bookId)
    await this.backend.deleteFile(key)
    await this.backend.deleteCover(key)
    await this.backend.deleteDoc(key)
    await this.backend.deleteDocAssetsForBook(key)
    this.emit()
  }

  async listCachedFiles(userId: string): Promise<Record<string, OfflineBookInfo>> {
    try {
      const items = await this.backend.listFileIndex(userId)
      const out: Record<string, OfflineBookInfo> = {}
      for (const item of items) {
        out[item.bookId] = {
          bookId: item.bookId,
          sizeBytes: item.sizeBytes,
          savedAt: item.savedAt,
          source: item.source,
        }
      }
      return out
    } catch {
      return {}
    }
  }

  async getCover(userId: string, bookId: string): Promise<string | null> {
    try {
      return (await this.backend.getCover(scopedKey(userId, bookId)))?.dataUrl ?? null
    } catch {
      return null
    }
  }

  async listCovers(userId: string): Promise<Map<string, string>> {
    try {
      const rows = await this.backend.listCovers(userId)
      return new Map(rows.map((r) => [r.bookId, r.dataUrl]))
    } catch {
      return new Map()
    }
  }

  async putCover(userId: string, bookId: string, dataUrl: string): Promise<void> {
    const key = scopedKey(userId, bookId)
    await this.backend.putCover({ key, userId, bookId, dataUrl, savedAt: Date.now() })
  }

  async getAnnotations(userId: string, bookId: string): Promise<Annotation[]> {
    try {
      return (await this.backend.getAnnotations(scopedKey(userId, bookId)))?.annotations ?? []
    } catch {
      return []
    }
  }

  async putAnnotations(userId: string, bookId: string, annotations: Annotation[]): Promise<void> {
    const key = scopedKey(userId, bookId)
    await this.backend.putAnnotations({ key, userId, bookId, annotations, savedAt: Date.now() })
  }

  async putPendingProgress(userId: string, bookId: string, patch: { leaf?: number; percent?: number; updatedAt: number }): Promise<void> {
    const key = scopedKey(userId, bookId)
    const cur = await this.backend.getProgress(key).catch(() => undefined)
    const next: ProgressRecord = {
      key,
      userId,
      bookId,
      leaf: patch.leaf ?? cur?.leaf,
      percent: patch.percent ?? cur?.percent,
      updatedAt: Math.max(patch.updatedAt, cur?.updatedAt ?? 0),
    }
    await this.backend.putProgress(next)
    const lib = await this.backend.getLibrary(key).catch(() => undefined)
    if (lib) {
      await this.backend.putLibrary({
        ...lib,
        meta: {
          ...lib.meta,
          ...(next.leaf !== undefined ? { lastLeaf: next.leaf } : {}),
          ...(next.percent !== undefined ? { lastPercent: next.percent } : {}),
          lastReadAt: next.updatedAt,
        },
        updatedAt: Date.now(),
      })
    }
    this.emit()
  }

  async listPendingProgress(userId: string): Promise<PendingProgress[]> {
    try {
      const rows = await this.backend.listProgress(userId)
      return rows.map(({ bookId, leaf, percent, updatedAt }) => ({ bookId, leaf, percent, updatedAt }))
    } catch {
      return []
    }
  }

  async removePendingProgress(userId: string, bookId: string, updatedAt: number): Promise<void> {
    const key = scopedKey(userId, bookId)
    const cur = await this.backend.getProgress(key).catch(() => undefined)
    if (!cur || cur.updatedAt > updatedAt) return
    await this.backend.deleteProgress(key)
    this.emit()
  }

  async getCanonicalDoc(userId: string, bookId: string): Promise<CanonicalDocV1 | null> {
    try {
      return (await this.backend.getDoc(scopedKey(userId, bookId)))?.doc ?? null
    } catch {
      return null
    }
  }

  async putCanonicalDoc(userId: string, bookId: string, doc: CanonicalDocV1): Promise<void> {
    const key = scopedKey(userId, bookId)
    await this.backend.putDoc({ key, userId, bookId, doc, savedAt: Date.now() })
  }

  async getDocAsset(userId: string, bookId: string, assetId: string): Promise<Blob | null> {
    try {
      return (await this.backend.getDocAsset(scopedAssetKey(userId, bookId, assetId)))?.blob ?? null
    } catch {
      return null
    }
  }

  async putDocAsset(userId: string, bookId: string, assetId: string, blob: Blob): Promise<void> {
    const bookKey = scopedKey(userId, bookId)
    await this.backend.putDocAsset({
      key: scopedAssetKey(userId, bookId, assetId),
      bookKey,
      userId,
      bookId,
      assetId,
      blob,
      savedAt: Date.now(),
    })
  }

  async deleteBook(userId: string, bookId: string): Promise<void> {
    const key = scopedKey(userId, bookId)
    await Promise.all([
      this.backend.deleteLibrary(key),
      this.backend.deleteFile(key),
      this.backend.deleteCover(key),
      this.backend.deleteAnnotations(key),
      this.backend.deleteProgress(key),
      this.backend.deleteDoc(key),
      this.backend.deleteDocAssetsForBook(key),
    ])
    this.emit()
  }

  async clearUser(userId: string): Promise<void> {
    await this.backend.clearUser(userId)
    this.emit()
  }
}

export const cloudOfflineCache = new CloudOfflineCache()
