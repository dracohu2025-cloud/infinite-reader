import { AnnotationSaveStateStore } from './annotationSaveState'
import type { StorageAdapter } from './adapter'
import { ApiAdapter } from './apiAdapter'
import { IndexedDbAdapter } from './indexedDb'

import { getStorageMode, isLocalBookId, setStorageMode } from './mode'

export { getStorageMode, isLocalBookId, setStorageMode }
export type { StorageMode } from './mode'

const local = new IndexedDbAdapter()
const remote = new ApiAdapter()
const localSaves = new AnnotationSaveStateStore()
let localVersion = 0
let syncError: ((error: unknown) => void) | undefined

/** Direct IndexedDB access for sample books, which stay device-local even while signed in. */
export const localBookStorage = {
  listBooks: () => local.listBooks(),
  saveBook: (m: Parameters<StorageAdapter['saveBook']>[0], f: Parameters<StorageAdapter['saveBook']>[1]) => local.saveBook(m, f),
}

/**
 * The adapter the rest of the app uses. It forwards to IndexedDB (signed out / offline / VITE_BACKEND=local) or to the
 * Worker API (signed in), and can be flipped at runtime with `setStorageMode` after login/logout.
 * Local/sample books (`bk_...`) always read and write via IndexedDB so opening a sample never uploads to the cloud.
 */
export const storage: StorageAdapter = {
  listBooks: () => active().listBooks(),
  getBookFile: (id) => (isLocalBookId(id) ? local : active()).getBookFile(id),
  saveBook: (m, f) => active().saveBook(m, f),
  updateBook: (id, p) => (isLocalBookId(id) ? local : active()).updateBook(id, p),
  deleteBook: (id) => (isLocalBookId(id) ? local : active()).deleteBook(id),
  listAnnotations: (b) => (isLocalBookId(b) ? local : active()).listAnnotations(b),
  putAnnotation: async (a) => {
    if (getStorageMode() === 'api' && !isLocalBookId(a.bookId)) return remote.putAnnotation(a)
    const version = ++localVersion
    localSaves.set(a.id, version, 'saving')
    try {
      await local.putAnnotation(a)
      localSaves.set(a.id, version, 'saved')
    } catch (error) {
      localSaves.set(a.id, version, 'error')
      syncError?.(error)
    }
  },
  deleteAnnotation: (id, b) => (b && isLocalBookId(b) ? local : active()).deleteAnnotation(id, b),
  getBookState: (id) => (isLocalBookId(id) ? local : active()).getBookState?.(id) ?? Promise.resolve(null),
  putBookState: (id, patch) => (isLocalBookId(id) ? local : active()).putBookState?.(id, patch) ?? Promise.resolve(),
}

function active(): StorageAdapter {
  return getStorageMode() === 'api' ? remote : local
}

export function onSyncError(fn: (e: unknown) => void) {
  remote.onError = fn
  syncError = fn
}

export function flushStorage() {
  return remote.flush()
}

export function getAnnotationSaveState(id: string, bookId?: string) {
  const useCloud = getStorageMode() === 'api' && !(bookId && isLocalBookId(bookId))
  return (useCloud ? remote.saves : localSaves).get(id)
}

export function subscribeAnnotationSaves(listener: () => void) {
  const local = localSaves.subscribe(listener), cloud = remote.saves.subscribe(listener)
  return () => { local(); cloud() }
}

export function flushAnnotation(id: string, bookId?: string) {
  return getStorageMode() === 'api' && !(bookId && isLocalBookId(bookId)) ? remote.flushAnnotation(id) : Promise.resolve()
}

export function setCloudUserId(userId: string | null) {
  remote.setUserId(userId)
}

export function replayCloudStorage() {
  return remote.replay()
}

export function clearCloudOfflineCache(userId?: string | null) {
  return remote.clearUserOfflineCache(userId)
}

export function downloadCloudBookOffline(
  id: string,
  opts?: Parameters<ApiAdapter['downloadBookForOffline']>[1],
) {
  return remote.downloadBookForOffline(id, opts)
}

export function listCloudOfflineBooks(userId: string) {
  return remote.cache.listCachedFiles(userId)
}

export function removeCloudOfflineBook(userId: string, bookId: string) {
  return remote.cache.removeBookFile(userId, bookId)
}

export function subscribeCloudOfflineCache(listener: () => void) {
  return remote.cache.subscribe(listener)
}

export function subscribePendingCloudSync(listener: () => void) {
  return remote.subscribePendingSync(listener)
}

export function getPendingCloudSyncCount() {
  return remote.pendingSyncCount()
}
