import { getLocale, t } from '../i18n/runtime.ts'
import type { Identity, PhoneBook, Point, Snapshot, Source } from './position'

type Entry = { index: number; title: string; isVolume: boolean }
export type Status = { version: 1; extensionVersion?: string; phone: boolean; dav: boolean; writable: boolean }
type Calls = {
  getStatus: Status
  listPhoneBooks: PhoneBook[]
  getChapters: Entry[]
  getChapter: Entry & { body: string }
  readProgress: Snapshot
  writeProgress: Snapshot
}
type Request = { action: 'listPhoneBooks' } | { action: 'getStatus' } | { action: 'getChapters'; key: string }
  | { action: 'getChapter'; key: string; index: number }
  | { action: 'readProgress'; book: Identity; source: Source | 'auto' }
  | { action: 'writeProgress'; book: Identity; source: Source; expected: Point | null; value: Point }
type Bridge = { runtime?: {
  sendMessage(id: string, input: unknown, callback: (response?: { ok: boolean; data: unknown; error: string }) => void): void
  lastError?: unknown
} }
export const extensionId = 'ir.legado.extension'
export const failure = (err: unknown) => err instanceof Error && err.message === 'mismatch'
  ? t('legado.mismatch')
  : err instanceof Error && err.name === 'LegadoError' ? err.message : t('legado.failed')
export function problem(message: string) {
  const error = Error(message)
  error.name = 'LegadoError'
  return error
}

export function supported(url: Pick<Location, 'origin' | 'pathname'>) {
  return (url.origin === 'http://127.0.0.1:5173' || url.origin === 'http://localhost:5173') &&
    /^\/(?:shelf|book\/bk_txt_[\w-]+)\/?$/.test(url.pathname)
}
export function validStatus(data: unknown): data is Status {
  const s = data as Partial<Status> | null
  return s?.version === 1 && typeof s.phone === 'boolean' && typeof s.dav === 'boolean' &&
    (s.phone || s.dav) && typeof s.writable === 'boolean' &&
    (s.extensionVersion === undefined || (typeof s.extensionVersion === 'string' && /^\d+(\.\d+){0,3}$/.test(s.extensionVersion)))
}
export function savedId() {
  try { return localStorage.getItem(extensionId) || '' } catch { return '' }
}

function call<R extends Request>(id: string, request: R): Promise<Calls[R['action']]> {
  return new Promise((resolve, reject) => {
    const runtime = (window as Window & { chrome?: Bridge }).chrome?.runtime
    if (window.top !== window || !supported(location)) throw problem(t('legado.useShelf'))
    if (!/^[a-p]{32}$/.test(id)) throw problem(t('legado.invalidId'))
    const unavailable = () => reject(problem(t('legado.unreachable')))
    if (!runtime?.sendMessage) return unavailable()
    const timer = request.action === 'getStatus' ? window.setTimeout(unavailable, 8000) : undefined
    runtime.sendMessage(id, { v: 1, lang: getLocale(), ...request }, response => {
      window.clearTimeout(timer)
      if (runtime.lastError || !response) unavailable()
      else if (response.ok !== true) {
        if (typeof response.error === 'string' && response.error) reject(problem(response.error))
        else unavailable()
      } else if (!validReply(request, response.data)) {
        reject(problem(t('legado.protocol')))
      } else resolve(response.data as Calls[R['action']])
    })
  })
}

function validReply(request: Request, data: unknown) {
  if (request.action === 'getStatus') return validStatus(data)
  if (request.action === 'listPhoneBooks') return Array.isArray(data) && data.length <= 5000 &&
    data.every(b => b && typeof b.name === 'string' && typeof b.author === 'string' &&
      typeof b.key === 'string' && /^[a-f0-9]{64}$/.test(b.key) && (b.count === null || Number.isSafeInteger(b.count)))
  if (request.action === 'getChapters') return Array.isArray(data) && data.length > 0 && data.length <= 50000
  if (request.action === 'getChapter') return !!data && typeof data === 'object'
  const snapshot = data as Snapshot | null
  if (!snapshot || (snapshot.source !== 'dav' && snapshot.source !== 'phone') ||
    (request.source !== 'auto' && request.source !== snapshot.source)) return false
  const p = snapshot.value
  if (p === null) return request.action === 'readProgress'
  return !!p && p.name === request.book.name && p.author === request.book.author &&
    Number.isSafeInteger(p.durChapterTime) && Number.isSafeInteger(p.durChapterIndex) && Number.isSafeInteger(p.durChapterPos)
}

// Only a successful status exchange may replace the saved ID. Never send
// book data to an unverified ID, including on automatic sync after reload.
let verified = ''
export async function connect(id: string, signal: AbortSignal) {
  const before = savedId()
  const status = await call(id, { action: 'getStatus' })
  signal.throwIfAborted()
  if (savedId() !== before) throw problem(t('legado.changedId'))
  if (before !== id) localStorage.setItem(extensionId, id)
  verified = id
  return status
}

export async function send<R extends Request>(request: R) {
  const id = savedId()
  if (!verified && request.action !== 'getStatus') {
    await call(id, { action: 'getStatus' })
    verified = id
  }
  if ((verified && verified !== id) || savedId() !== id) throw problem(t('legado.changedId'))
  return call(id, request)
}
