import type { PdfPresentation, ReadingMode } from '../../../shared/pdfProfile.ts'
import { isPdfBytes } from '../../../shared/pdfProfile.ts'
import { flushAnnotation } from '../storage'
import { fetchBookCanonicalDoc, fetchBookDocAsset, uploadPdfCover } from '../storage/apiAdapter'
import { projectAnnotationsForReflow } from '../book/pdf/annotationBridge'
import type { PdfBookSession } from '../book/pdf/session'
import { phonePositionKey, restoreReadingPosition } from '../book/readingPosition'
import { mergeReadTimes, orderLibrary, touchLibrary } from '../book/libraryOrder'
import { t } from '../i18n/runtime.ts'
import { DEFAULT_NOTE_FONT, noteFontIdOf, type NoteFontId } from '../book/noteFontCatalog'
import { readerFontIdOf, quoteFontIdOf, type ReaderFontId, type QuoteFontId } from '../book/fontCatalog'
import { create } from 'zustand'
import { ApiError, onBillingError } from '../api/http'
import { authApi, type User } from '../api/auth'
import { billingApi, formatBillingNotice } from '../api/billing'
import type { BillingStatus } from '../../../shared/billing'
import { localMonthKey, type ReadingStatsSummary } from '../../../shared/readingStats'
import { readingStatsApi } from '../readingStats/api'
import { overlayPendingOnMonth, readLocalReadingSummary, readPendingReadingEvents } from '../readingStats/localStore'
import { drainPendingReadingEvents, flushReadingStats, setReadingStatsListener } from '../readingStats/runtime'
import {
    DEFAULT_NOTE_TEXT_COLOR,
    JUDOU_DEFAULT_SYMBOL,
    MARK_COLORS,
    resolveJudou,
    noteLayoutSignature,
    noteTextColorOf,
    uid,
    type Annotation,
    type Locator,
    type MarkColor,
    type MarkKind,
    type NoteTextColor
} from '../book/annotations'
import { sanitizeNoteTags } from '../book/noteTags'
import {
  BOOKMARK_STATE_KEY,
  bookmarkEquals,
  createBookmark,
  extractBookmarkFromState,
  suggestedBookmarkDeskSpot,
  type Bookmark,
} from '../book/bookmark'
import type { BookMeta, ParsedBook } from '../book/types'
import type { ReaderScene } from '../engine/scene'
import { deskIdOf, endpaperIdOf, loadPrefs, savePrefs, screenAwakeMinutesOf, TILT_MAX, TILT_MIN, type DeskId, type EndpaperId, type ScreenAwakeMinutes } from '../settings'
import { BOOK_UNAVAILABLE, bookIdFromPath } from '../route/bookPath'
import { resolveHashLocator } from '../ui/citationTarget'
import { runHistoryNav } from '../route/historyLock'
import {
  clearCloudOfflineCache,
  downloadCloudBookOffline,
  flushStorage,
  getAnnotationSaveState,
  getPendingCloudSyncCount,
  getStorageMode,
  isLocalBookId,
  listCloudOfflineBooks,
  localBookStorage,
  onSyncError,
  removeCloudOfflineBook,
  replayCloudStorage,
  setCloudUserId,
  setStorageMode,
  storage,
  subscribeCloudOfflineCache,
  subscribePendingCloudSync,
} from '../storage'
import type { OfflineBookInfo } from '../storage/offlineCache'
import { clearOfflineUser, isBrowserOnline, loadOfflineUser, saveOfflineUser } from '../storage/offlineSession'
import { readCachedPageCount, rememberBookPageCount } from '../shelf/bookMetrics'
import { warmServiceWorkerUrls } from '../pwa/register'

export type Session =
  | { status: 'checking' }
  | { status: 'anon' }
  | { status: 'user'; user: User }
  | { status: 'local' }

export interface CurrentBook {
  meta: BookMeta
  parsed: ParsedBook
  pdfSession?: PdfBookSession
  readingMode?: ReadingMode
  pdfPresentation?: PdfPresentation
}

export interface PdfPasswordPrompt {
  blob: Blob
  name?: string
  knownId?: string
  opts?: { sample?: boolean }
  incorrect: boolean
}

type Panel = 'none' | 'library' | 'toc'

/** hold: a deep link is still resolving. keep: a lookup failed and the id should stay for a retry. */
export type UrlLock = 'none' | 'hold' | 'keep'

interface Popover {
  kind: 'selection' | 'mark'
  rect: { left: number; top: number; width: number; height: number }
  locator?: Locator
  text?: string
  id?: string
}

export type OfflineDownloadStage = 'file' | 'annotations' | 'fonts'

interface ReaderState {
  scene: ReaderScene | null
  library: BookMeta[]
  current: CurrentBook | null
  loading: { progress: number; label: string } | null
  error: string | null
  annotations: Annotation[]
  bookmark: Bookmark | null
  panel: Panel
  popover: Popover | null
  editingNote: { id: string; rect: { left: number; top: number; width: number; height: number } } | null
  ask: { kind: 'book' } | { kind: 'passage'; locator: Locator; text: string; rect: Popover['rect'] } | null
  open: boolean
  turned: number
  leafCount: number
  phoneControls: boolean
  zoom: number
  tilt: number
  desk: DeskId
  readerFont: ReaderFontId
  quoteFont: QuoteFontId
  endpaper: EndpaperId
  screenAwakeMinutes: ScreenAwakeMinutes
  showSpineDouban: boolean
  turnHintSeen: boolean
  tiltHintSeen: boolean
  lastColor: MarkColor
  lastKind: MarkKind
  toast: string | null
  session: Session
  online: boolean
  offlineBooks: Record<string, OfflineBookInfo>
  offlineDownloads: Record<string, OfflineDownloadStage>
  bulkOfflineDownloading: boolean
  pendingSyncCount: number
  billing: BillingStatus | null
  billingOpen: boolean
  billingTab: 'plans' | 'topup' | 'history'
  billingNotice: string | null
  readingStatsOpen: boolean
  readingStatsSummary: ReadingStatsSummary | null
  providers: { email: boolean; google: boolean }
  showLogin: boolean
  authError: string | null
  /** While a /book/<id> link is resolving, or after a transient miss, don't strip it from the address. */
  urlLock: UrlLock
  pdfPasswordPrompt: PdfPasswordPrompt | null
  pdfJumpHistory: number[]
  pdfOcrOpen: boolean

  initSession(): Promise<void>
  refreshOfflineBooks(): Promise<void>
  downloadBookOffline(id: string, opts?: { silent?: boolean }): Promise<boolean>
  removeBookOffline(id: string): Promise<void>
  downloadAllOffline(): Promise<void>
  cancelOfflineDownloads(): void
  /** Open the book named in the address, or the ?sample= book, once the session can read it. */
  resolveRoute(): Promise<void>
  /** Open a stored book by the id already in the address. Unknown ids stay on the shelf. */
  openFromRoute(id: string): Promise<void>
  /** Drop the loaded book and show the shelf. Cover-close does not call this. */
  returnToShelf(): void
  loggedIn(user: User): Promise<void>
  logout(): Promise<void>
  goOffline(): void
  setShowLogin(v: boolean): Promise<void>
  refreshBilling(): Promise<BillingStatus | null>
  openBilling(opts?: { tab?: 'plans' | 'topup' | 'history'; notice?: string | null }): void
  closeBilling(): void
  refreshReadingStatsSummary(): Promise<void>
  openReadingStats(): void
  closeReadingStats(): void
  setScene(s: ReaderScene | null): void
  saveReadingProgress(): Promise<void>
  placeBookmarkHere(): void
  removeBookmark(): void
  jumpToBookmark(): void
  toggleBookmarkDesk(): void
  toggleBookmarkQuick(): void
  updateBookmarkFromScene(bookmark: Bookmark | null): void
  setTilt(rad: number, animate?: boolean): void
  setReaderFont(id: ReaderFontId): Promise<void>
  setQuoteFont(id: QuoteFontId): Promise<void>
  setReadingFonts(reader: ReaderFontId, quote: QuoteFontId): Promise<void>
  setDesk(id: DeskId): void
  setEndpaper(id: EndpaperId): void
  setScreenAwakeMinutes(minutes: ScreenAwakeMinutes): void
  setShowSpineDouban(show: boolean): void
  /** the scene moved the tilt itself (drag, glide, T): mirror it into the store, persist once settled */
  syncTilt(rad: number, persist: boolean): void
  dismissTurnHint(): void
  dismissTiltHint(): void
  refreshLibrary(): Promise<'ok' | 'anon' | 'error'>
  patchBookDouban(bookId: string, douban: BookMeta['douban']): void
  openBlob(blob: Blob, name?: string, knownId?: string, opts?: { sample?: boolean; password?: string }): Promise<void>
  submitPdfPassword(password: string): Promise<void>
  cancelPdfPassword(): void
  setPdfReadingMode(mode: ReadingMode): Promise<void>
  updatePdfPresentation(patch: Partial<PdfPresentation>): Promise<void>
  jumpToPdfPage(pdfPage: number, recordBack?: boolean): void
  jumpToPdfLabel(query: string): boolean
  jumpBackPdf(): void
  openPdfOcr(): void
  closePdfOcr(): void
  applyCompletedPdfOcr(bookId: string, opts?: { closeDialog?: boolean; quiet?: boolean }): Promise<void>
  openSample(name?: string): Promise<void>
  openFromLibrary(id: string, opts?: { quiet?: boolean }): Promise<void>
  removeBook(id: string): Promise<void>
  setPanel(p: Panel): void
  setPopover(p: Popover | null): void
  mark(kind: MarkKind, color: MarkColor, withNote?: boolean): Promise<void>

  toggleJudou(locator: Locator): Promise<void>
  restyle(id: string, patch: Partial<Pick<Annotation, 'kind' | 'color'>>): Promise<void>
  removeMark(id: string): Promise<void>
  updateNoteText(id: string, text: string): Promise<void>
  updateNoteTextColor(id: string, color: NoteTextColor): Promise<void>
  updateNoteFont(id: string, font: NoteFontId): Promise<void>
  updateNoteTags(id: string, tags: string[]): Promise<void>
  reflowNotes(focusNoteId?: string): Promise<void>
  editNote(id: string, anchor?: Popover['rect']): Promise<void>
  finishNoteEditing(keepNoteInView?: boolean): void
  moveNote(id: string, x: number, y: number, rot: number): void
  addNoteToMark(id: string): Promise<void>
  removeNote(id: string): Promise<void>
  startAsk(): void
  openAsk(): void
  closeAsk(): void
  say(msg: string): void
  goToToc(chapter: number, block?: number): void
  revealAnnotation(annotation: Annotation): void
}

let toastTimer = 0
let libraryTimer = 0
let doubanPollCount = 0
let billingTimers: number[] = []
let localJudouWrite = Promise.resolve()
const offlineDownloadControllers = new Map<string, AbortController>()
let bulkOfflineController: AbortController | null = null
let reconnecting = false

function isQuotaError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED')
}

function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return
  void navigator.storage.persist().catch(() => undefined)
}

function clearBillingTimers() {
  for (const id of billingTimers) window.clearTimeout(id)
  billingTimers = []
}
let noteLayoutVersion = 0
const noteFontSelections = new Map<string, symbol>()
/** Read times recorded in this page session, merged over a refresh that may not see them yet. */
const sessionReadAt = new Map<string, number>()
let lastSessionReadAt = 0

function nextReadAt() {
  lastSessionReadAt = Math.max(Date.now(), lastSessionReadAt + 1)
  return lastSessionReadAt
}

function clearSessionReads() {
  sessionReadAt.clear()
  lastSessionReadAt = 0
}

function recordRead(books: BookMeta[], id: string, at: number) {
  sessionReadAt.set(id, Math.max(sessionReadAt.get(id) ?? 0, at))
  return touchLibrary(books, id, at)
}

function bookAndNoteText(parsed: ParsedBook, annotations: Annotation[]) {
  return '笔记·续写下你的想法Note continued Write your thoughts' + parsed.meta.title + parsed.meta.author + parsed.chapters.map((ch) => ch.blocks.map((b) => b.text).join('')).join('') +
    annotations.map((a) => a.note ? a.note.text + (a.note.tags ?? []).join('') : '').join('')
}

/** Attach PDF reading-mode & physical-page provenance to new locators without changing EPUB locators. */
function enrichLocatorForBook(current: CurrentBook, locator: Locator): Locator {
  if (current.meta.format !== 'pdf') return locator
  const mode: ReadingMode = current.readingMode === 'original' ? 'original' : 'reflow'
  let pdfPage = locator.pdfPage
  if (!pdfPage) {
    if (mode === 'original') {
      pdfPage = current.pdfSession?.logicalPages[locator.chapter]?.pdfPage
        ?? current.parsed.chapters[locator.chapter]?.blocks[0]?.sourcePage
    } else {
      const ch = current.parsed.chapters[locator.chapter]
      if (ch) {
        const overlapping = ch.blocks.find(
          (b) => b.sourcePage !== undefined && b.start < locator.end && b.start + b.text.length > locator.start,
        )
        const nearest = overlapping
          ?? ch.blocks.find((b) => b.sourcePage !== undefined && b.start >= locator.start)
          ?? [...ch.blocks].reverse().find((b) => b.sourcePage !== undefined)
        pdfPage = nearest?.sourcePage
      }
    }
  }
  return { ...locator, mode, ...(pdfPage ? { pdfPage } : {}) }
}

/** Project canonical annotations for the active view (PDF Reflow bridges Original annotations by pdfPage + quote). */
function viewAnnotationsForBook(current: CurrentBook | null, annotations: readonly Annotation[]): Annotation[] {
  if (current?.meta.format === 'pdf' && current.readingMode === 'reflow') {
    return projectAnnotationsForReflow(annotations, current.parsed)
  }
  return [...annotations]
}

function pendingBookLoading() {
  return bookIdFromPath(location.pathname) ? { progress: 0, label: t("Opening") } : null
}

function releaseUrlLock() {
  if (useReader.getState().urlLock === 'hold') useReader.setState({ urlLock: 'none' })
}

function showUnavailable() {
  runHistoryNav(() => {
    const st = useReader.getState()
    st.scene?.clearBook()
    useReader.setState({
      current: null,
      annotations: [],
      open: false,
      loading: null,
      panel: 'none',
      popover: null,
      ask: null,
      editingNote: null,
      error: BOOK_UNAVAILABLE,
      urlLock: 'none',
    })
    if (bookIdFromPath(location.pathname)) history.replaceState({ bookId: null, open: false }, '', '/shelf')
    st.say(BOOK_UNAVAILABLE)
  })
}

function waitForScene() {
  if (useReader.getState().scene) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => finish(new Error(t("Could not open the book"))), 30_000)
    const finish = (error?: Error) => {
      window.clearTimeout(timer)
      unsub()
      if (error) reject(error)
      else resolve()
    }
    const unsub = useReader.subscribe((s) => {
      if (s.scene) finish()
      else if (s.error) finish(new Error(s.error))
    })
    const state = useReader.getState()
    if (state.scene) finish()
    else if (state.error) finish(new Error(state.error))
  })
}

/** A new EPUB may be uploaded only for a signed-in API session. */
export function canImportBook() {
  return useReader.getState().session.status === 'user' && getStorageMode() === 'api'
}

onSyncError((err) => {
  const offline = err instanceof ApiError && err.status === 0
  if (offline && !isBrowserOnline()) {
    useReader.setState({ online: false })
    return
  }
  const unavailable = err instanceof ApiError && err.status >= 500
  useReader.getState().say(offline ? t("Offline - changes will not sync") : unavailable ? t("Cloud sync is temporarily unavailable. Changes have not reached the server.") : t("Could not sync a change"))
})

onBillingError((err) => {
  const st = useReader.getState()
  if (st.session.status !== 'user') return
  const tab = err.code === 'insufficient_credits' && st.billing?.plan === 'pro' ? 'topup' : 'plans'
  st.openBilling({ tab, notice: formatBillingNotice(err) })
  void st.refreshBilling()
})

export const useReader = create<ReaderState>((set, get) => ({
  scene: null,
  library: [],
  current: null,
  loading: null,
  error: null,
  annotations: [],
  bookmark: null,
  panel: 'none',
  popover: null,
  editingNote: null,
  ask: null,
  open: false,
  turned: 0,
  leafCount: 0,
  phoneControls: false,
  zoom: 1,
  tilt: loadPrefs().tilt,
  desk: loadPrefs().desk,
  readerFont: loadPrefs().readerFont,
  quoteFont: loadPrefs().quoteFont,
  endpaper: loadPrefs().endpaper,
  screenAwakeMinutes: loadPrefs().screenAwakeMinutes,
  showSpineDouban: loadPrefs().showSpineDouban,
  turnHintSeen: loadPrefs().turnHintSeen,
  tiltHintSeen: loadPrefs().tiltHintSeen,
  lastColor: 'yellow',
  lastKind: 'highlight',
  toast: null,
  session: { status: 'checking' },
  online: isBrowserOnline(),
  offlineBooks: {},
  offlineDownloads: {},
  bulkOfflineDownloading: false,
  pendingSyncCount: 0,
  billing: null,
  billingOpen: false,
  billingTab: 'plans',
  billingNotice: null,
  readingStatsOpen: false,
  readingStatsSummary: null,
  providers: { email: true, google: false },
  showLogin: false,
  authError: null,
  urlLock: 'hold',
  pdfPasswordPrompt: null,
  pdfJumpHistory: [],
  pdfOcrOpen: false,

  async initSession() {
    clearBillingTimers()
    set({ urlLock: 'hold' })
    const params = new URLSearchParams(location.search)
    const authError = params.get('auth_error')
    const billingReturn = params.get('billing')
    const billingSessionId = params.get('session_id')
    if (authError) {
      set({ authError, showLogin: true })
      history.replaceState(null, '', location.pathname === '/' ? '/shelf' : location.pathname)
    } else if (billingReturn === 'success' || billingReturn === 'canceled') {
      params.delete('billing')
      params.delete('session_id')
      const qs = params.toString()
      history.replaceState(null, '', `${location.pathname}${qs ? '?' + qs : ''}`)
    }
    try {
      if (import.meta.env.VITE_BACKEND === 'local') {
        setCloudUserId(null)
        setStorageMode('local')
        set({ session: { status: 'local' }, offlineBooks: {}, offlineDownloads: {}, bulkOfflineDownloading: false, pendingSyncCount: 0, loading: pendingBookLoading() })
        await get().refreshLibrary()
        await get().resolveRoute()
        return
      }
      const enterOfflineUser = async (user: User) => {
        setStorageMode('api')
        setCloudUserId(user.id)
        clearSessionReads()
        set({
          urlLock: 'hold',
          online: isBrowserOnline(),
          session: { status: 'user', user },
          showLogin: false,
          authError: null,
          current: null,
          annotations: [],
          open: false,
          library: [],
          loading: pendingBookLoading(),
        })
        await get().refreshOfflineBooks()
        await get().refreshLibrary()
        await get().resolveRoute()
      }
      const cachedUser = loadOfflineUser()
      if (!isBrowserOnline() && cachedUser) {
        await enterOfflineUser(cachedUser)
        return
      }
      try {
        const user = await authApi.me(AbortSignal.timeout(8000))
        set({ online: true })
        await get().loggedIn(user)
        if (billingReturn === 'success') {
          const startCredits = get().billing?.credits.total ?? 0
          get().say(t("Payment received! Your Credits are being updated."))
          const validSession = billingSessionId && /^cs_[A-Za-z0-9_]{8,128}$/.test(billingSessionId) ? billingSessionId : null
          const scheduleFallbackPolls = () => {
            // Poll across several intervals so both fast card webhooks and delayed Alipay/WeChat callbacks land cleanly.
            let confirmed = false
            billingTimers = [1500, 4000, 8500].map((delay) =>
              window.setTimeout(() => {
                if (get().session.status !== 'user' || confirmed) return
                void (async () => {
                  const next = validSession
                    ? await billingApi.syncSession(validSession).then((res) => {
                        if (get().session.status === 'user') set({ billing: res.billing })
                        return res
                      }).catch(() => null)
                    : null
                  const updated = next?.billing ?? (await get().refreshBilling())
                  void get().refreshLibrary()
                  if (!confirmed && (next?.status === 'synced' || (updated && updated.credits.total > startCredits))) {
                    confirmed = true
                    clearBillingTimers()
                    get().say(t("Payment confirmed! Your Credits are ready."))
                  }
                })()
              }, delay),
            )
          }
          if (validSession) {
            void billingApi.syncSession(validSession)
              .then((res) => {
                if (get().session.status !== 'user') return
                set({ billing: res.billing })
                void get().refreshLibrary()
                if (res.status === 'synced' || res.billing.credits.total > startCredits) {
                  get().say(t("Payment confirmed! Your Credits are ready."))
                } else {
                  scheduleFallbackPolls()
                }
              })
              .catch(() => {
                if (get().session.status === 'user') scheduleFallbackPolls()
              })
          } else {
            scheduleFallbackPolls()
          }
        } else if (billingReturn === 'canceled') {
          get().say(t("Checkout was cancelled."))
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.code === 'terms_required')) {
          clearOfflineUser()
          setCloudUserId(null)
          if (err.code === 'terms_required') set({ authError: 'terms_required', showLogin: true })
          // Only an already-visible sign-in form needs provider configuration.
          if (get().showLogin) void authApi.providers().then(providers => set({ providers })).catch(() => undefined)
          setStorageMode('local')
          const id = bookIdFromPath(location.pathname)
          // A sample or local book already in this browser reopens. A server id that is not here
          // stays on the address and lands on sign-in, without requesting the file.
          if (id) {
            const listed = await get().refreshLibrary()
            if (listed === 'ok' && get().library.some((b) => b.id === id)) {
              set({ session: { status: 'local' }, offlineBooks: {}, pendingSyncCount: 0, loading: { progress: 0, label: t("Opening") } })
              await get().resolveRoute()
              return
            }
            // A server id that is not on this device keeps the address and asks for sign-in.
            set({ session: { status: 'anon' }, library: [], offlineBooks: {}, pendingSyncCount: 0 })
            void authApi.providers().then(providers => set({ providers })).catch(() => undefined)
            return
          }
          // `/shelf` is the shelf. Signed-out visitors see books already in this browser.
          await get().refreshLibrary()
          set({ session: { status: 'local' }, offlineBooks: {}, pendingSyncCount: 0 })
          await get().resolveRoute()
        } else if (cachedUser) {
          await enterOfflineUser(cachedUser)
        } else {
          setCloudUserId(null)
          setStorageMode('local')
          set({ session: { status: 'local' }, offlineBooks: {}, pendingSyncCount: 0, loading: pendingBookLoading() })
          await get().refreshLibrary()
          await get().resolveRoute()
        }
      }
    } finally {
      releaseUrlLock()
    }
  },

  async resolveRoute() {
    if (get().session.status === 'anon' || get().session.status === 'checking') return
    const id = bookIdFromPath(location.pathname)
    if (id) {
      await get().openFromRoute(id)
      return
    }
    const sample = new URLSearchParams(location.search).get('sample')
    if (sample !== null) await get().openSample(sample || undefined)
  },

  async openFromRoute(id) {
    const session = get().session
    if (session.status === 'checking' || session.status === 'anon') return
    if (get().current?.meta.id === id && get().open) return
    if (get().current?.meta.id === id) {
      get().scene?.setOpen(true)
      return
    }
    const held = get().urlLock === 'hold'
    if (!held) set({ urlLock: 'hold' })
    if (!get().loading) set({ loading: { progress: 0, label: t("Opening") } })
    try {
      const listed = await get().refreshLibrary()
      if (get().session.status === 'anon' || get().session.status === 'checking' || listed === 'anon') return
      if (listed !== 'ok') {
        set({ urlLock: 'keep', loading: null })
        get().say(t("Could not open the book"))
        return
      }
      // Only ids already in this library (or a local sample book on this device) are opened. Another account's id is not requested.
      const inLibrary = get().library.some((b) => b.id === id)
      const inLocalSample = !inLibrary && isLocalBookId(id) && (await localBookStorage.listBooks()).some((b) => b.id === id)
      if (!inLibrary && !inLocalSample) {
        showUnavailable()
        return
      }
      await get().openFromLibrary(id, { quiet: true })
      if (get().session.status === 'anon' || get().session.status === 'checking') return
      if (get().current?.meta.id !== id || !get().open) {
        if (!isBrowserOnline() && inLibrary) {
          set({ urlLock: 'keep', loading: null, error: t("当前处于离线状态，这本书尚未缓存到本地。") })
          get().say(t("当前处于离线状态，这本书尚未缓存到本地。"))
        } else {
          showUnavailable()
        }
      }
    } finally {
      if (!held) releaseUrlLock()
    }
  },

  returnToShelf() {
    flushReadingStats(false)
    get().current?.pdfSession?.dispose()
    get().scene?.clearBook()
    set({
      current: null,
      annotations: [],
      bookmark: null,
      open: false,
      loading: null,
      panel: 'none',
      popover: null,
      ask: null,
      editingNote: null,
      error: null,
      urlLock: 'none',
      pdfPasswordPrompt: null,
      pdfJumpHistory: [],
      pdfOcrOpen: false,
    })
    void get().refreshReadingStatsSummary()
  },

  async loggedIn(user) {
    saveOfflineUser(user)
    setCloudUserId(user.id)
    setStorageMode('api')
    clearSessionReads()
    get().scene?.clearBook()
    set({
      urlLock: 'hold',
      online: isBrowserOnline(),
      session: { status: 'user', user },
      showLogin: false,
      authError: null,
      current: null,
      annotations: [],
      bookmark: null,
      open: false,
      library: [],
      loading: pendingBookLoading(),
    })
    try {
      void get().refreshBilling()
      void get().refreshReadingStatsSummary()
      await get().refreshOfflineBooks()
      await get().refreshLibrary()
      await get().resolveRoute()
    } finally {
      releaseUrlLock()
    }
  },

  async logout() {
    clearBillingTimers()
    flushReadingStats(true)
    get().cancelOfflineDownloads()
    const currentSession = get().session
    const prevUserId = currentSession.status === 'user' ? currentSession.user.id : null
    if (prevUserId) await drainPendingReadingEvents(prevUserId, { keepalive: true }).catch(() => undefined)
    await flushStorage().catch(() => undefined)
    await authApi.logout().catch(() => undefined)
    clearOfflineUser()
    setCloudUserId(null)
    if (prevUserId) await clearCloudOfflineCache(prevUserId).catch(() => undefined)
    clearSessionReads()
    get().current?.pdfSession?.dispose()
    get().scene?.clearBook()
    const providers = await authApi.providers().catch(() => ({ email: true, google: false }))
    setStorageMode('local')
    // The book id stays in the address so the next sign-in can reopen it.
    set({ session: { status: 'anon' }, billing: null, billingOpen: false, billingNotice: null, readingStatsOpen: false, readingStatsSummary: null, offlineBooks: {}, offlineDownloads: {}, bulkOfflineDownloading: false, pendingSyncCount: 0, providers, current: null, annotations: [], bookmark: null, open: false, library: [], panel: 'none', popover: null, ask: null, editingNote: null, urlLock: 'none', loading: null, pdfPasswordPrompt: null, pdfJumpHistory: [], pdfOcrOpen: false })
  },

  async refreshOfflineBooks() {
    const session = get().session
    if (session.status !== 'user' || getStorageMode() !== 'api') {
      set({ offlineBooks: {}, pendingSyncCount: 0 })
      return
    }
    const [offlineBooks, pendingSyncCount] = await Promise.all([
      listCloudOfflineBooks(session.user.id),
      getPendingCloudSyncCount(),
    ])
    const latest = get().session
    if (latest.status === 'user' && latest.user.id === session.user.id) {
      set({ offlineBooks, pendingSyncCount })
    }
  },

  async downloadBookOffline(id, opts) {
    const session = get().session
    if (session.status !== 'user' || getStorageMode() !== 'api' || isLocalBookId(id)) return false
    if (!isBrowserOnline()) {
      if (!opts?.silent) get().say(t("当前处于离线状态，联网后才能下载离线副本。"))
      return false
    }
    if (offlineDownloadControllers.has(id)) return false
    const controller = new AbortController()
    offlineDownloadControllers.set(id, controller)
    const setStage = (stage: OfflineDownloadStage) => {
      set((s) => ({ offlineDownloads: { ...s.offlineDownloads, [id]: stage } }))
    }
    const clearStage = () => {
      set((s) => {
        const next = { ...s.offlineDownloads }
        delete next[id]
        return { offlineDownloads: next }
      })
    }
    setStage('file')
    try {
      const meta = get().library.find((b) => b.id === id)
      const { blob, annotations } = await downloadCloudBookOffline(id, {
        hasCover: Boolean(meta?.coverDataUrl),
        signal: controller.signal,
        onStage: setStage,
      })
      if (controller.signal.aborted) return false
      setStage('fonts')
      try {
        const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer())
        if (isPdfBytes(head)) {
          const { loadPdfJs } = await import('../book/pdf/client')
          const pdfjs = await loadPdfJs()
          if (pdfjs.GlobalWorkerOptions.workerSrc) {
            warmServiceWorkerUrls([pdfjs.GlobalWorkerOptions.workerSrc])
          }
        } else {
          const [{ parseEpub }, { ensureBookFonts }, { ensureFonts }] = await Promise.all([
            import('../book/epub'),
            import('../book/fonts'),
            import('../book/loader'),
          ])
          if (!controller.signal.aborted) {
            await ensureFonts()
            const parsed = await parseEpub(blob)
            const { readerFont, quoteFont } = get()
            const text = bookAndNoteText(parsed, annotations)
            const fonts = await ensureBookFonts(readerFont, text, annotations, { id: quoteFont, book: parsed }, { allowOfflineFallback: true })
            warmServiceWorkerUrls(fonts.map((f) => f.url))
          }
        }
      } catch {
        /* EPUB + annotations are already safely stored; font pre-warming is best-effort. */
      }
      requestPersistentStorage()
      await get().refreshOfflineBooks()
      if (!opts?.silent) get().say(t("已离线保存，断网也可阅读"))
      return true
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return false
      if (err instanceof ApiError && err.status === 401) {
        clearOfflineUser()
        set({ session: { status: 'anon' } })
        return false
      }
      if (!opts?.silent) {
        get().say(isQuotaError(err) ? t("设备存储空间不足，无法离线保存本书。") : err instanceof Error ? err.message : t("离线保存失败，请重试。"))
      }
      return false
    } finally {
      offlineDownloadControllers.delete(id)
      clearStage()
    }
  },

  async removeBookOffline(id) {
    const session = get().session
    if (session.status !== 'user' || getStorageMode() !== 'api' || isLocalBookId(id)) return
    const active = offlineDownloadControllers.get(id)
    if (active) active.abort()
    await removeCloudOfflineBook(session.user.id, id)
    await get().refreshOfflineBooks()
    get().say(t("已移除本书的离线缓存"))
  },

  async downloadAllOffline() {
    const session = get().session
    if (session.status !== 'user' || getStorageMode() !== 'api') return
    if (get().bulkOfflineDownloading) return
    if (!isBrowserOnline()) {
      get().say(t("当前处于离线状态，联网后才能下载离线副本。"))
      return
    }
    const targets = get().library.filter((b) => !isLocalBookId(b.id) && !get().offlineBooks[b.id])
    if (!targets.length) {
      get().say(t("全部云端书籍均已离线缓存"))
      return
    }
    const batch = new AbortController()
    bulkOfflineController = batch
    set({ bulkOfflineDownloading: true })
    let ok = 0
    try {
      for (const book of targets) {
        if (batch.signal.aborted || get().session.status !== 'user') break
        if (await get().downloadBookOffline(book.id, { silent: true })) ok++
      }
      if (!batch.signal.aborted) {
        if (ok === targets.length) get().say(t("已完成 {0} 本书的离线缓存", ok))
        else if (ok > 0) get().say(t("已完成 {0}/{1} 本书的离线缓存", ok, targets.length))
        else get().say(t("离线保存失败，请重试。"))
      }
    } finally {
      if (bulkOfflineController === batch) bulkOfflineController = null
      set({ bulkOfflineDownloading: false })
    }
  },

  cancelOfflineDownloads() {
    bulkOfflineController?.abort()
    bulkOfflineController = null
    for (const ctl of offlineDownloadControllers.values()) ctl.abort()
    offlineDownloadControllers.clear()
    set({ bulkOfflineDownloading: false, offlineDownloads: {} })
  },

  goOffline() {
    clearOfflineUser()
    setCloudUserId(null)
    setStorageMode('local')
    clearSessionReads()
    get().current?.pdfSession?.dispose()
    get().scene?.clearBook()
    set({ urlLock: 'hold', session: { status: 'local' }, offlineBooks: {}, offlineDownloads: {}, bulkOfflineDownloading: false, pendingSyncCount: 0, showLogin: false, current: null, annotations: [], open: false, loading: pendingBookLoading() })
    void (async () => {
      try {
        await get().refreshLibrary()
        await get().resolveRoute()
      } finally {
        releaseUrlLock()
      }
    })()
  },

  async setShowLogin(v) {
    set({ showLogin: v })
    if (v) set({ providers: await authApi.providers().catch(() => ({ email: false, google: false })) })
  },

  async refreshBilling() {
    if (get().session.status !== 'user' || getStorageMode() !== 'api') {
      set({ billing: null })
      return null
    }
    try {
      const billing = await billingApi.status(AbortSignal.timeout(8000))
      if (get().session.status === 'user' && billing && typeof billing.mode === 'string' && billing.credits && billing.limits) {
        set({ billing })
      }
      return billing
    } catch {
      return null
    }
  },

  openBilling(opts = {}) {
    if (get().session.status !== 'user') {
      void get().setShowLogin(true)
      return
    }
    set((s) => ({
      billingOpen: true,
      billingTab: opts.tab ?? (s.billing?.plan === 'pro' && s.billing.credits.total <= 10 ? 'topup' : 'plans'),
      billingNotice: opts.notice === undefined ? null : opts.notice,
    }))
    void get().refreshBilling()
  },

  closeBilling() {
    set({ billingOpen: false, billingNotice: null })
  },

  async refreshReadingStatsSummary() {
    const month = localMonthKey()
    const session = get().session
    if (session.status !== 'user' || getStorageMode() !== 'api') {
      if (session.status === 'local') {
        set({ readingStatsSummary: readLocalReadingSummary(month) })
      } else {
        set({ readingStatsSummary: null })
      }
      return
    }
    const userId = session.user.id
    const pending = readPendingReadingEvents(userId)
    if (!isBrowserOnline()) {
      const localPending = overlayPendingOnMonth(
        {
          month,
          totalSeconds: 0,
          prevMonthSeconds: 0,
          readingDays: 0,
          longestDaySeconds: 0,
          bookCount: 0,
          days: [],
          books: [],
          highlightsCount: 0,
          notesCount: 0,
        },
        pending,
      )
      set({
        readingStatsSummary: {
          month: localPending.month,
          totalSeconds: localPending.totalSeconds,
          readingDays: localPending.readingDays,
        },
      })
      return
    }
    try {
      await drainPendingReadingEvents(userId)
      const server = await readingStatsApi.month(month, new Date().getTimezoneOffset(), AbortSignal.timeout(8000))
      const merged = overlayPendingOnMonth(server, readPendingReadingEvents(userId))
      const latest = get().session
      if (latest.status === 'user' && latest.user.id === userId) {
        set({
          readingStatsSummary: {
            month: merged.month,
            totalSeconds: merged.totalSeconds,
            readingDays: merged.readingDays,
          },
        })
      }
    } catch {
      /* keep previous summary on transient error */
    }
  },

  openReadingStats() {
    flushReadingStats(false)
    set({ readingStatsOpen: true })
    void get().refreshReadingStatsSummary()
  },

  closeReadingStats() {
    set({ readingStatsOpen: false })
  },

  setScene: (scene) => {
    set({ scene })
    scene?.setTilt(get().tilt, false)
    scene?.setDesk(get().desk)
    scene?.setEndpaper(get().endpaper)
  },
  async saveReadingProgress() {
    const { current, scene, session } = get()
    if (!current || !scene) return
    const progress = scene.savedProgress
    const page = scene.pagination?.pages[scene.visiblePages.right]
    if (scene.phone && page) {
      const scope = session.status === 'user' ? session.user.id : 'local'
      try {
        localStorage.setItem(phonePositionKey(scope, current.meta.id), JSON.stringify({ leaf: progress.lastLeaf,
          chapter: page.chapter, start: page.start, title: page.special === 'title' }))
      } catch { /* Reading still works when browser storage is unavailable. */ }
    }
    // Opening or turning a page leads the shelf with this book and keeps its ring current.
    const lastReadAt = nextReadAt()
    set({
      library: recordRead(get().library, current.meta.id, lastReadAt).map((book) =>
        book.id === current.meta.id ? { ...book, lastLeaf: progress.lastLeaf, lastPercent: progress.lastPercent } : book),
    })
    await storage.updateBook(current.meta.id, { ...progress, lastReadAt })
  },
  async setReaderFont(value) { await get().setReadingFonts(value, get().quoteFont) },
  async setQuoteFont(value) { await get().setReadingFonts(get().readerFont, value) },
  async setReadingFonts(value, quoteValue) {
    const readerFont = readerFontIdOf(value)
    const quoteFont = quoteFontIdOf(quoteValue)
    if ((readerFont === get().readerFont && quoteFont === get().quoteFont) || get().loading) return
    const { current, scene } = get()
    if (!current || !scene?.pagination || scene.pagination.fixedLayout) {
      set({ readerFont, quoteFont }); savePrefs({ readerFont, quoteFont }); return
    }
    set({ editingNote: null })
    ++noteLayoutVersion
    const config = scene.readingLayout(scene.pagination.config)
    scene.clearSelection()
    scene.suspendInteraction(true)
    set({ loading: { progress: 0.1, label: t("正在加载阅读字体…") }, popover: null })
    try {
      const [{ ensureBookFonts, readerFontFamily, quoteFontFamily }, { paginate }] = await Promise.all([import('../book/fonts'), import('../book/layout')])
      const viewAnns = viewAnnotationsForBook(current, get().annotations)
      const text = bookAndNoteText(current.parsed, viewAnns) + current.meta.title + current.meta.author
      const fonts = await ensureBookFonts(readerFont, text, viewAnns, { id: quoteFont, book: current.parsed })
      if (get().current !== current || get().scene !== scene) return
      const pag = await paginate(current.parsed, { ...config, family: readerFontFamily(readerFont), quoteFamily: quoteFontFamily(quoteFont) },
        (p) => { if (get().current === current) set({ loading: { progress: 0.25 + p * 0.7, label: t("正在重新排版…") } }) }, viewAnns)
      if (get().current !== current || get().scene !== scene) return
      pag.fonts = fonts
      scene.reflow(pag)
      const turned = scene.turnedLeaves
      set({ readerFont, quoteFont, turned, leafCount: scene.leafCount })
      savePrefs({ readerFont, quoteFont })
      await get().saveReadingProgress()
    } catch (error) {
      get().say(error instanceof Error ? error.message : t("字体加载失败，请重试。"))
    } finally {
      if (get().current === current && get().scene === scene) {
        scene.suspendInteraction(false)
        set({ loading: null })
      }
    }
  },
  setDesk: (id) => {
    const desk = deskIdOf(id)
    set({ desk })
    savePrefs({ desk })
    get().scene?.setDesk(desk)
  },
  setEndpaper: (id) => {
    const endpaper = endpaperIdOf(id)
    set({ endpaper })
    savePrefs({ endpaper })
    get().scene?.setEndpaper(endpaper)
  },
  setScreenAwakeMinutes: (minutes) => {
    const screenAwakeMinutes = screenAwakeMinutesOf(minutes)
    set({ screenAwakeMinutes })
    savePrefs({ screenAwakeMinutes })
  },

  setShowSpineDouban: (show) => {
    const showSpineDouban = !!show
    set({ showSpineDouban })
    savePrefs({ showSpineDouban })
  },
  setTilt: (rad, animate = true) => {
    const tilt = Math.min(TILT_MAX, Math.max(TILT_MIN, rad))
    set({ tilt })
    savePrefs({ tilt })
    get().scene?.setTilt(tilt, animate)
  },
  syncTilt: (rad, persist) => {
    const tilt = Math.min(TILT_MAX, Math.max(TILT_MIN, rad))
    set({ tilt })
    if (persist) savePrefs({ tilt })
  },
  dismissTiltHint: () => {
    if (get().tiltHintSeen) return
    set({ tiltHintSeen: true })
    savePrefs({ tiltHintSeen: true })
  },
  dismissTurnHint: () => {
    if (get().turnHintSeen) return
    set({ turnHintSeen: true })
    savePrefs({ turnHintSeen: true })
  },

  async refreshLibrary() {
    try {
      const library = orderLibrary(mergeReadTimes(await storage.listBooks(), sessionReadAt)).map((book) =>
        book.pageCount ? book : (() => {
          const cached = readCachedPageCount(book.id)
          return cached ? { ...book, pageCount: cached } : book
        })(),
      )
      set({ library })
      window.clearTimeout(libraryTimer)
      const busyBook = library.some((b) => b.status && b.status !== 'ready' && b.status !== 'failed')
      const pendingDouban = library.some((b) => b.douban?.status === 'pending')
      if (busyBook && isBrowserOnline()) {
        doubanPollCount = 0
        libraryTimer = window.setTimeout(() => void get().refreshLibrary(), 4000)
      } else if (pendingDouban && isBrowserOnline() && doubanPollCount < 20) {
        doubanPollCount++
        libraryTimer = window.setTimeout(() => void get().refreshLibrary(), 5000)
      } else {
        doubanPollCount = 0
      }
      return 'ok' as const
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearOfflineUser()
        setCloudUserId(null)
        set({ session: { status: 'anon' }, library: [], offlineBooks: {}, pendingSyncCount: 0 })
        return 'anon' as const
      }
      return 'error' as const
    }
  },

  patchBookDouban(bookId, douban) {
    set({ library: get().library.map((book) => (book.id === bookId ? { ...book, douban } : book)) })
  },

  async openBlob(blob, name, knownId, opts) {
    // Samples and books already stored are not uploads. Anything else must not be saved while signed out.
    if (!knownId && !opts?.sample && !canImportBook()) {
      await get().setShowLogin(true)
      return
    }
    // Sample books stay in browser IndexedDB even when signed in, so they never upload or consume cloud shelf quota.
    const keepLocal = Boolean(opts?.sample || (knownId && isLocalBookId(knownId)))
    set({ loading: { progress: 0, label: t("Opening") }, error: null, panel: 'none', popover: null, ask: null, editingNote: null, pdfPasswordPrompt: null })
    try {
      const { prepareBook } = await import('../book/loader')
      const existingScene = get().scene
      const prepared = await prepareBook(
        blob,
        undefined,
        (p, label) => {
          if (!get().error) set({ loading: { progress: p, label } })
        },
        {
          filename: name,
          password: opts?.password,
          phone: existingScene?.phone ?? false,
          viewportW: typeof window !== 'undefined' ? window.innerWidth : undefined,
          viewportH: typeof window !== 'undefined' ? window.innerHeight : undefined,
        },
      )
      // A concurrently loading reader module may have failed while fonts were downloading.
      if (get().error) throw new Error(get().error!)
      // identify by title+author+size so re-dropping the same file reuses annotations
      const idSeed = `${prepared.parsed.meta.title}|${prepared.parsed.meta.author}|${blob.size}`
      let h = 5381
      for (let i = 0; i < idSeed.length; i++) h = ((h << 5) + h + idSeed.charCodeAt(i)) >>> 0
      const hashId = 'bk_' + h.toString(36)
      const targetStorage = keepLocal ? localBookStorage : storage
      const known = await targetStorage.listBooks()
      const existing = known.find((b) => b.id === (knownId ?? hashId)) ?? (name ? known.find((b) => b.size === blob.size && b.filename === name) : undefined)
      let meta: BookMeta
      if (existing) {
        meta = {
          ...existing,
          format: existing.format ?? prepared.parsed.meta.format,
          pageCount: existing.pageCount ?? prepared.parsed.meta.pageCount,
          pdfProfile: existing.pdfProfile ?? prepared.parsed.meta.pdfProfile,
          pdfMeta: existing.pdfMeta ?? prepared.parsed.meta.pdfMeta,
        }
      } else {
        set({ loading: { progress: 1, label: t("Saving") } })
        meta = await targetStorage.saveBook(
          {
            id: hashId,
            title: prepared.parsed.meta.title || name || t("Untitled"),
            author: prepared.parsed.meta.author,
            language: prepared.parsed.meta.language,
            format: prepared.parsed.meta.format ?? 'epub',
            pageCount: prepared.parsed.meta.pageCount ?? (prepared.loaded.pag.pages.length || undefined),
            pdfProfile: prepared.parsed.meta.pdfProfile,
            pdfMeta: prepared.parsed.meta.pdfMeta,
            defaultView: prepared.parsed.meta.format === 'pdf' ? 'original' : prepared.parsed.meta.defaultView,
            addedAt: Date.now(),
            coverDataUrl: prepared.coverDataUrl,
            lastLeaf: 0,
            size: blob.size,
            filename: name,
            chapterCount: prepared.parsed.chapters.length || undefined,
          },
          blob,
        )
        if (meta.format === 'pdf' && prepared.coverBlob && !keepLocal && getStorageMode() === 'api') {
          void uploadPdfCover(meta.id, prepared.coverBlob)
        }
      }
      const id = meta.id
      const annotations = await storage.listAnnotations(id)
      const isFixedPdf = Boolean(prepared.loaded.pag.fixedLayout)
      if (!isFixedPdf && annotations.some((a) => a.note)) {
        const [{ ensureBookFonts }, { paginate }] = await Promise.all([import('../book/fonts'), import('../book/layout')])
        const fonts = await ensureBookFonts(get().readerFont, bookAndNoteText(prepared.parsed, annotations), annotations, { id: get().quoteFont, book: prepared.parsed }, { allowOfflineFallback: true })
        prepared.loaded.pag = await paginate(prepared.parsed, prepared.loaded.pag.config, undefined, annotations)
        prepared.loaded.pag.fonts = fonts
      }
      const desktopPageCount = prepared.parsed.meta.format === 'pdf'
        ? (prepared.parsed.meta.pageCount ?? prepared.loaded.pag.pages.length)
        : prepared.loaded.pag.pages.length
      if (desktopPageCount > 0) {
        rememberBookPageCount(id, desktopPageCount)
        if (meta.pageCount !== desktopPageCount) {
          meta = { ...meta, pageCount: desktopPageCount }
          if (keepLocal) void storage.updateBook(id, { pageCount: desktopPageCount }).catch(() => undefined)
        }
      }
      let turned = meta.lastLeaf ?? 0
      await waitForScene()
      const scene = get().scene
      if (!scene) throw new Error(t("Could not open the book"))
      if (scene.phone && !isFixedPdf) {
        const [{ paginate }, { reflowTarget }] = await Promise.all([import('../book/layout'), import('../engine/reflowTarget')])
        const desktop = prepared.loaded.pag
        const pag = await paginate(prepared.parsed, scene.readingLayout(desktop.config), undefined, annotations)
        pag.fonts = desktop.fonts
        turned = reflowTarget(desktop, pag, [2 * turned - 1, 2 * turned])
        const session = get().session
        const scope = session.status === 'user' ? session.user.id : 'local'
        try {
          const saved = JSON.parse(localStorage.getItem(phonePositionKey(scope, id)) ?? 'null')
          turned = restoreReadingPosition(saved, meta.lastLeaf ?? 0, pag) ?? turned
        } catch { /* Ignore missing, stale or malformed device-local progress. */ }
        prepared.loaded = { ...prepared.loaded, progressPag: desktop, pag }
      }
      const initialPassage = bookIdFromPath(location.pathname) === id ? resolveHashLocator(location.hash, prepared.parsed.chapters) : null
      if (initialPassage) {
        turned = scene.pageToLeafTurned(prepared.loaded.pag.pageForOffset(initialPassage.chapter, initialPassage.start))
      }
      get().current?.pdfSession?.dispose()
      scene?.setAnnotations(annotations)
      scene?.setTextAtlasResults([], prepared.parsed.chapters)
      scene?.setBookmark(null, true)
      // Choosing a book opens it, so the address can carry this book's existing id.
      scene?.loadBook({ ...prepared.loaded, id, turned, chapters: prepared.parsed.chapters }, true)
      set({
        current: {
          meta,
          parsed: prepared.parsed,
          pdfSession: prepared.pdfSession,
          readingMode: meta.format === 'pdf' ? 'original' : (prepared.readingMode ?? 'reflow'),
          pdfPresentation: prepared.pdfSession ? { ...prepared.pdfSession.presentation } : undefined,
        },
        annotations,
        bookmark: null,
        turned: scene?.turnedLeaves ?? turned,
        loading: null,
        leafCount: scene?.leafCount ?? 0,
        open: true,
        phoneControls: false,
        urlLock: 'none',
        error: null,
        pdfJumpHistory: [],
      })
      // Opening counts as reading, so a book that is never turned still leads the shelf.
      void get().saveReadingProgress().catch(() => undefined)
      if (storage.getBookState) {
        void storage.getBookState(id).then((state) => {
          if (get().current?.meta.id !== id) return
          const restored = extractBookmarkFromState(state)
          if (!restored) return
          set({ bookmark: restored })
          get().scene?.setBookmark(restored, true)
        }).catch(() => undefined)
      }
      await get().refreshLibrary()
      // If a cloud PDF already has an OCR/canonical doc (online or offline cached), attach it in the background
      // so Original 3D scanned pages immediately gain DeepSeek OCR sourceBbox selection & annotation overlays.
      if (
        prepared.pdfSession &&
        meta.format === 'pdf' &&
        (prepared.readingMode ?? 'original') === 'original' &&
        !keepLocal &&
        getStorageMode() === 'api' &&
        (meta.hasOcrDoc || meta.hasTextDoc)
      ) {
        const activeSession = prepared.pdfSession
        const sess = get().session
        const userId = sess.status === 'user' ? sess.user.id : null
        void fetchBookCanonicalDoc(id, { userId }).then((doc) => {
          if (!doc || get().current?.pdfSession !== activeSession) return
          activeSession.setCanonicalDoc(doc)
          if (activeSession.hasOcrOverlayBoxes) {
            get().scene?.refreshPdfOverlays()
          }
        }).catch(() => undefined)
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'PdfPasswordError') {
        const incorrect = Boolean((err as { incorrect?: boolean }).incorrect)
        set({
          loading: null,
          error: null,
          pdfPasswordPrompt: { blob, name, knownId, opts, incorrect },
        })
        return
      }
      console.error(err)
      const msg = err instanceof ApiError && err.status === 401 ? t("Your session expired. Please sign in again.") : err instanceof Error ? err.message : String(err)
      set({ loading: null, error: msg })
      get().say(msg)
      if (err instanceof ApiError && err.status === 401) set({ session: { status: 'anon' } })
    }
  },

  async submitPdfPassword(password) {
    const prompt = get().pdfPasswordPrompt
    if (!prompt) return
    set({ pdfPasswordPrompt: null })
    await get().openBlob(prompt.blob, prompt.name, prompt.knownId, { ...prompt.opts, password })
  },

  cancelPdfPassword() {
    set({ pdfPasswordPrompt: null, loading: null })
  },

  async setPdfReadingMode(mode) {
    const { current, scene, annotations, readerFont, quoteFont } = get()
    const pdfSession = current?.pdfSession
    if (!current || !scene || !pdfSession || current.readingMode === mode) return
    const curPag = scene.pagination
    const vis = scene.visiblePages
    const activePage = curPag?.pages[vis.right] ?? curPag?.pages[vis.left]
    let currentPdfPage = 1
    if (activePage?.pdfSpec) {
      currentPdfPage = activePage.pdfSpec.pdfPage
    } else if (activePage && current.parsed.chapters[activePage.chapter]) {
      const blk = current.parsed.chapters[activePage.chapter].blocks.find(
        (b) => b.start + b.text.length >= activePage.start && b.sourcePage,
      )
      if (blk?.sourcePage) currentPdfPage = blk.sourcePage
    }

    get().finishNoteEditing(false)
    set({ loading: { progress: 0.1, label: mode === 'reflow' ? t('正在准备重排视图…') : t('正在切换原版视图…') }, popover: null })
    try {
      const { makeCover } = await import('../engine/cover')
      const { DEFAULT_LAYOUT, paginate } = await import('../book/layout')
      const { ensureBookFonts, readerFontFamily, quoteFontFamily } = await import('../book/fonts')
      pdfSession.readingMode = mode

      if (mode === 'original') {
        const { parsed, pag } = pdfSession.buildOriginalView({
          phone: scene.phone,
          viewportW: window.innerWidth,
          viewportH: window.innerHeight,
          fallbackTitle: current.meta.title,
          fallbackAuthor: current.meta.author,
          annotations,
        })
        const cover = makeCover(parsed.meta.title, parsed.meta.author, pdfSession.coverBitmap ?? null, DEFAULT_LAYOUT.family)
        const targetPage = pdfSession.pageIndexForPdfPage(currentPdfPage)
        const targetTurned = scene.phone || pag.desktopSingleSheet ? targetPage : Math.floor(targetPage / 2) + (targetPage % 2 === 0 ? 0 : 1)
        scene.setAnnotations(annotations)
        scene.loadBook({ id: current.meta.id, title: parsed.meta.title, author: parsed.meta.author, pag, images: new Map(), cover, turned: targetTurned, chapters: parsed.chapters, pdfSession }, true)
        set({
          current: { ...current, parsed, readingMode: 'original', pdfPresentation: { ...pdfSession.presentation } },
          turned: scene.turnedLeaves,
          leafCount: scene.leafCount,
          loading: null,
        })
        return
      }

      const isCloud = getStorageMode() === 'api' && !isLocalBookId(current.meta.id)
      const session = get().session
      const userId = session.status === 'user' ? session.user.id : null
      const doc = await pdfSession.ensureCanonicalDoc({
        fetchCloudDoc: isCloud ? () => fetchBookCanonicalDoc(current.meta.id, { userId }) : undefined,
        onProgress: (p) => set({ loading: { progress: 0.1 + p * 0.45, label: t('正在整理正文结构…') } }),
      })
      if (!doc) {
        pdfSession.readingMode = 'original'
        set({ loading: null })
        get().say(t('该扫描版 PDF 暂无可用文本层，完成 OCR 识别后即可切换重排视图。'))
        return
      }
      const parsed = pdfSession.buildReflowParsedBook(
        current.meta.title,
        current.meta.author,
        isCloud ? (assetId) => fetchBookDocAsset(current.meta.id, assetId, { userId }) : undefined,
      )
      if (!parsed || parsed.chapters.length === 0) {
        pdfSession.readingMode = 'original'
        set({ loading: null })
        get().say(t('该 PDF 暂无法提取可重排的正文内容。'))
        return
      }
      const cfg = scene.readingLayout({
        ...DEFAULT_LAYOUT,
        family: readerFontFamily(readerFont),
        quoteFamily: quoteFontFamily(quoteFont),
      })
      const reflowAnnotations = projectAnnotationsForReflow(annotations, parsed)
      const fonts = await ensureBookFonts(readerFont, bookAndNoteText(parsed, reflowAnnotations), reflowAnnotations, { id: quoteFont, book: parsed }, { allowOfflineFallback: true })
      const pag = await paginate(parsed, cfg, (p) => set({ loading: { progress: 0.55 + p * 0.35, label: t('Typesetting') } }), reflowAnnotations)
      pag.fonts = fonts

      // Detect map figures for Atlas support; decode figure bitmaps lazily inside PageTextures.
      const { identifyBookMap } = await import('../atlas/catalog')
      const images = new Map<string, ImageBitmap>()
      const maps = new Map<string, Awaited<ReturnType<typeof identifyBookMap>> extends infer M ? NonNullable<M> : never>()
      const imgPaths = new Set<string>()
      for (const ch of parsed.chapters) for (const b of ch.blocks) if (b.img) imgPaths.add(b.img.path)
      for (const p of imgPaths) {
        const blob = await parsed.getImage(p)
        if (!blob) continue
        try {
          const foundMap = await identifyBookMap(blob)
          if (foundMap) maps.set(p, foundMap)
        } catch {
          /* skip undecodable asset */
        }
      }

      const cover = makeCover(parsed.meta.title, parsed.meta.author, pdfSession.coverBitmap ?? null, cfg.family)

      let targetTurned = 0
      outer: for (const ch of parsed.chapters) {
        for (const blk of ch.blocks) {
          if ((blk.sourcePage ?? 0) >= currentPdfPage) {
            const pgIdx = pag.pageForOffset(ch.index, blk.start)
            targetTurned = scene.phone ? pgIdx : Math.floor(pgIdx / 2) + (pgIdx % 2 === 0 ? 0 : 1)
            break outer
          }
        }
      }
      scene.setAnnotations(reflowAnnotations)
      scene.loadBook({ id: current.meta.id, title: parsed.meta.title, author: parsed.meta.author, pag, images, getImage: parsed.getImage, maps, cover, turned: targetTurned, chapters: parsed.chapters }, true)
      set({
        current: { ...current, parsed, readingMode: 'reflow' },
        turned: scene.turnedLeaves,
        leafCount: scene.leafCount,
        loading: null,
      })
    } catch (err) {
      set({ loading: null })
      get().say(err instanceof Error ? err.message : t('切换视图失败，请重试。'))
    }
  },

  async updatePdfPresentation(patch) {
    const { current, scene, annotations } = get()
    const pdfSession = current?.pdfSession
    if (!current || !scene || !pdfSession) return
    const curPag = scene.pagination
    const vis = scene.visiblePages
    const activePage = curPag?.pages[vis.right] ?? curPag?.pages[vis.left]
    const currentPdfPage = activePage?.pdfSpec?.pdfPage ?? 1

    pdfSession.presentation = { ...pdfSession.presentation, ...patch }
    if (current.readingMode !== 'original') {
      set({ current: { ...current, pdfPresentation: { ...pdfSession.presentation } } })
      return
    }
    const { makeCover } = await import('../engine/cover')
    const { DEFAULT_LAYOUT } = await import('../book/layout')
    const { parsed, pag } = pdfSession.buildOriginalView({
      phone: scene.phone,
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      fallbackTitle: current.meta.title,
      fallbackAuthor: current.meta.author,
      annotations,
    })
    const cover = makeCover(parsed.meta.title, parsed.meta.author, pdfSession.coverBitmap ?? null, DEFAULT_LAYOUT.family)
    const targetPage = pdfSession.pageIndexForPdfPage(currentPdfPage)
    const targetTurned = scene.phone || pag.desktopSingleSheet ? targetPage : Math.floor(targetPage / 2) + (targetPage % 2 === 0 ? 0 : 1)
    scene.setAnnotations(annotations)
    scene.loadBook({ id: current.meta.id, title: parsed.meta.title, author: parsed.meta.author, pag, images: new Map(), cover, turned: targetTurned, chapters: parsed.chapters, pdfSession }, true)
    set({
      current: { ...current, parsed, pdfPresentation: { ...pdfSession.presentation } },
      turned: scene.turnedLeaves,
      leafCount: scene.leafCount,
    })
  },

  jumpToPdfPage(pdfPage, recordBack = true) {
    const { current, scene, pdfJumpHistory } = get()
    const pdfSession = current?.pdfSession
    if (!scene || !pdfSession || !scene.pagination?.fixedLayout) return
    const vis = scene.visiblePages
    const curPage = scene.pagination.pages[vis.right] ?? scene.pagination.pages[vis.left]
    const curPdfPage = curPage?.pdfSpec?.pdfPage
    const targetIdx = pdfSession.pageIndexForPdfPage(pdfPage)
    if (recordBack && curPdfPage && curPdfPage !== pdfPage) {
      set({ pdfJumpHistory: [...pdfJumpHistory.slice(-19), curPdfPage] })
    }
    scene.goToLeaf(scene.pageToLeafTurned(targetIdx))
  },

  jumpToPdfLabel(query) {
    const { current, scene } = get()
    const pdfSession = current?.pdfSession
    if (!scene || !pdfSession || !scene.pagination?.fixedLayout) return false
    const idx = pdfSession.pageIndexForLabelOrNumber(query)
    if (idx === null) return false
    const targetSpec = scene.pagination.pages[idx]?.pdfSpec
    if (targetSpec) get().jumpToPdfPage(targetSpec.pdfPage, true)
    else scene.goToLeaf(scene.pageToLeafTurned(idx))
    return true
  },

  jumpBackPdf() {
    const history = get().pdfJumpHistory
    if (!history.length) return
    const prev = history[history.length - 1]!
    set({ pdfJumpHistory: history.slice(0, -1) })
    get().jumpToPdfPage(prev, false)
  },

  openPdfOcr() {
    if (get().current?.meta.format !== 'pdf') return
    set({ pdfOcrOpen: true, popover: null })
  },

  closePdfOcr() {
    set({ pdfOcrOpen: false })
  },

  async applyCompletedPdfOcr(bookId, opts) {
    const closeDialog = opts?.closeDialog ?? true
    const { current, session } = get()
    if (closeDialog) set({ pdfOcrOpen: false })
    void get().refreshBilling()
    void get().refreshLibrary()
    if (!current || current.meta.id !== bookId || !current.pdfSession) return
    const userId = session.status === 'user' ? session.user.id : null
    const freshDoc = await fetchBookCanonicalDoc(bookId, { userId, forceNetwork: true })
    if (freshDoc) {
      current.pdfSession.setCanonicalDoc(freshDoc)
      const wasReflow = current.readingMode === 'reflow'
      set({
        current: {
          ...current,
          meta: { ...current.meta, hasOcrDoc: true, defaultView: 'original' },
        },
      })
      if (wasReflow) {
        await get().setPdfReadingMode('original')
      } else {
        get().scene?.refreshPdfOverlays()
      }
      if (!opts?.quiet) {
        get().say(t('OCR 识别已完成，原版页面现已支持划词、划线与 AI 问答'))
      }
    }
  },

  async openSample(name = 'alice') {
    set({ loading: { progress: 0, label: t("Loading book") }, error: null })
    const file = name === 'zh' ? 'zh-sample.epub' : 'alice.epub'
    try {
      const res = await fetch('/samples/' + file)
      if (!res.ok) throw new Error(t("Could not open the book"))
      await get().openBlob(await res.blob(), file, undefined, { sample: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : t("Could not open the book")
      set({ loading: null, error: message })
      get().say(message)
    }
  },

  async openFromLibrary(id, opts) {
    // File retrieval is part of opening: show feedback before waiting for R2/IndexedDB.
    const downloading = { progress: 0, label: t("Loading book") }
    set({ loading: downloading, error: null, panel: 'none', popover: null, ask: null, editingNote: null })
    try {
      const blob = await storage.getBookFile(id)
      if (blob) await get().openBlob(blob, undefined, id)
      else if (!opts?.quiet) get().say(t("Book file not found"))
    } catch (err) {
      if (!opts?.quiet) get().say(err instanceof Error ? err.message : t("Could not open the book"))
      if (err instanceof ApiError && err.status === 401) set({ session: { status: 'anon' } })
    } finally {
      // openBlob owns parsing progress; only clear the download state this call created.
      if (get().loading === downloading) set({ loading: null })
    }
  },

  async removeBook(id) {
    sessionReadAt.delete(id)
    await storage.deleteBook(id)
    set({ library: get().library.filter((book) => book.id !== id) })
    if (get().current?.meta.id === id) {
      get().current?.pdfSession?.dispose()
      get().scene?.clearBook()
      set({ current: null, annotations: [], bookmark: null, open: false, pdfJumpHistory: [] })
    }
    await get().refreshLibrary()
  },

  setPanel: (panel) => {
    if (panel !== 'none') get().finishNoteEditing(false)
    set({ panel, popover: null })
  },
  setPopover: (popover) => set({ popover }),

  placeBookmarkHere() {
    const { current, scene, bookmark } = get()
    if (!current || !scene) return
    const anchor = scene.currentBookmarkAnchor(1)
    if (!anchor) return
    const next = createBookmark(anchor, {
      designId: bookmark?.designId,
      edge: bookmark?.edge ?? 'head',
      edgePos: bookmark?.edgePos,
      placement: 'tucked',
    })
    set({ bookmark: next })
    scene.setBookmark(next, !bookmark)
    void storage.putBookState?.(current.meta.id, { [BOOKMARK_STATE_KEY]: next }).catch(() => undefined)
    get().say(t('已夹入书签'))
  },

  removeBookmark() {
    const { current, scene, bookmark } = get()
    if (!current || !bookmark) return
    set({ bookmark: null })
    scene?.setBookmark(null)
    void storage.putBookState?.(current.meta.id, { [BOOKMARK_STATE_KEY]: null }).catch(() => undefined)
    get().say(t('已取下书签'))
  },

  jumpToBookmark() {
    const { scene, bookmark } = get()
    if (!scene || !bookmark) return
    const pageIdx = scene.bookmarkPageIndex(bookmark)
    if (pageIdx === null) return
    scene.goToLeaf(scene.pageToLeafTurned(pageIdx))
  },

  toggleBookmarkDesk() {
    const { current, scene, bookmark } = get()
    if (!current || !scene || !bookmark) return
    const nextPlacement = bookmark.placement === 'desk' ? 'tucked' : 'desk'
    const spot = suggestedBookmarkDeskSpot(1, 6.4, 0, bookmark.designId)
    const next: Bookmark = nextPlacement === 'desk'
      ? { ...bookmark, placement: 'desk', x: spot.x, y: spot.y, rot: spot.rot, updatedAt: Date.now() }
      : { ...bookmark, placement: 'tucked', updatedAt: Date.now() }
    set({ bookmark: next })
    scene.setBookmark(next, false)
    void storage.putBookState?.(current.meta.id, { [BOOKMARK_STATE_KEY]: next }).catch(() => undefined)
  },

  toggleBookmarkQuick() {
    const { current, scene, bookmark } = get()
    if (!current || !scene) return
    if (!bookmark || !scene.isBookmarkOnCurrentSpread(bookmark)) {
      get().placeBookmarkHere()
      return
    }
    get().toggleBookmarkDesk()
  },

  updateBookmarkFromScene(next) {
    const { current, bookmark } = get()
    if (!current || bookmarkEquals(bookmark, next)) return
    set({ bookmark: next })
    void storage.putBookState?.(current.meta.id, { [BOOKMARK_STATE_KEY]: next }).catch(() => undefined)
  },

  async mark(kind, color, withNote) {
    const { popover, current, scene } = get()
    if (!popover || !popover.locator || !current) return
    const now = Date.now()
    // merge into an existing identical range instead of stacking
    const a: Annotation = {
      id: uid(),
      bookId: current.meta.id,
      locator: enrichLocatorForBook(current, popover.locator),
      quote: popover.text ?? '',
      kind,
      color,
      createdAt: now,
      updatedAt: now,
    }
    if (withNote && scene) {
      a.note = { text: '', textColor: DEFAULT_NOTE_TEXT_COLOR, font: DEFAULT_NOTE_FONT, x: 0, y: 0, rot: 0 }
    }
    const annotations = [...get().annotations, a]
    set({ annotations, lastColor: color, lastKind: kind, popover: null })
    scene?.clearSelection()
    scene?.setAnnotations(viewAnnotationsForBook(current, annotations))
    // Opening the editor must not wait for persistence or repaginate the book.
    if (withNote && get().current === current) void get().editNote(a.id, popover.rect)
    await storage.putAnnotation(a)
  },

  async toggleJudou(locator) {
    const { current, scene, lastColor } = get()
    if (!current) return
    const toggle = async () => {
      if (get().current !== current) return
      const modeJudouCandidates = current.meta.format === 'pdf'
        ? get().annotations.filter((a) => !a.locator.mode || a.locator.mode === (current.readingMode ?? 'original'))
        : get().annotations
      const target = resolveJudou(current.parsed.chapters[locator.chapter], locator, modeJudouCandidates)
      if (!target) return
      if (locator.start !== locator.end) scene?.clearSelection()
      set({ popover: null })
      if (target.existing) return get().removeMark(target.existing.id)
      const now = Date.now()
      const mark: Annotation = {
        id: uid(), bookId: current.meta.id, locator: enrichLocatorForBook(current, target.locator), quote: target.quote,
        kind: 'judou', color: lastColor, symbol: JUDOU_DEFAULT_SYMBOL, createdAt: now, updatedAt: now,
      }
      const localBook = getStorageMode() === 'local' || isLocalBookId(current.meta.id)
      const saving = storage.putAnnotation(mark)
      if (localBook) {
        await saving
        if (get().current !== current) return
        if (getAnnotationSaveState(mark.id, current.meta.id) === 'error') {
          get().say(t("保存失败，请重试"))
          return
        }
      }
      const annotations = [...get().annotations, mark]
      set({ annotations })
      get().scene?.setAnnotations(viewAnnotationsForBook(current, annotations))
      return saving
    }
    if (getStorageMode() === 'api' && !isLocalBookId(current.meta.id)) return toggle()
    // Apply rapid local toggles in order so the second press sees the first committed mark.
    localJudouWrite = localJudouWrite.then(toggle, toggle)
    return localJudouWrite
  },

  async restyle(id, patch) {
    const annotations = get().annotations.map((a) => (a.id === id ? { ...a, ...patch, updatedAt: Date.now() } : a))
    set({ annotations, lastColor: patch.color ?? get().lastColor, lastKind: patch.kind ?? get().lastKind })
    get().scene?.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    const a = annotations.find((x) => x.id === id)
    if (a) await storage.putAnnotation(a)
  },

  async removeMark(id) {
    const { current } = get()
    if (!current) return
    const deletion = storage.deleteAnnotation(id, current.meta.id)
    // Cloud deletes are already in the durable outbox. Local deletes need the IndexedDB commit.
    if (getStorageMode() === 'local' || isLocalBookId(current.meta.id)) {
      try { await deletion } catch {
        if (get().current === current) get().say(t("保存失败，请重试"))
        return
      }
    }
    if (get().current !== current) return
    const { annotations: previous, popover, editingNote } = get()
    const hadNote = !!previous.find((a) => a.id === id)?.note
    const annotations = previous.filter((a) => a.id !== id)
    set({ annotations, popover: popover?.id === id ? null : popover, editingNote: editingNote?.id === id ? null : editingNote })
    get().scene?.setAnnotations(viewAnnotationsForBook(current, annotations))
    await deletion
    if (hadNote && get().current === current) await get().reflowNotes()
  },

  async updateNoteText(id, text) {
    if (get().annotations.find(a => a.id === id)?.note?.text === text) return
    const annotations = get().annotations.map((a) => (a.id === id && a.note ? { ...a, note: { ...a.note, text }, updatedAt: Date.now() } : a))
    set({ annotations })
    get().scene?.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    const a = annotations.find((x) => x.id === id)
    if (a) await storage.putAnnotation(a)
  },

  async updateNoteTextColor(id, color) {
    const existing = get().annotations.find(a => a.id === id)
    const textColor = noteTextColorOf(color)
    if (!existing?.note || noteTextColorOf(existing.note.textColor) === textColor) return
    const note = { ...existing.note }
    if (textColor === 'default') delete note.textColor
    else note.textColor = textColor
    const updated = { ...existing, note, updatedAt: Date.now() }
    const annotations = get().annotations.map(a => a.id === id ? updated : a)
    set({ annotations })
    get().scene?.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    await storage.putAnnotation(updated)
  },

  async updateNoteFont(id, value) {
    const font = noteFontIdOf(value), current = get().current
    noteFontSelections.delete(id)
    const existing = get().annotations.find(a => a.id === id)
    if (!existing?.note || noteFontIdOf(existing.note.font) === font) return
    const request = Symbol()
    noteFontSelections.set(id, request)
    try {
      const { ensureInlineNoteFont } = await import('../book/fonts')
      await ensureInlineNoteFont(font, existing.note.text + (existing.note.tags ?? []).join(' '))
      if (get().current !== current || noteFontSelections.get(id) !== request) return
      // Text and tags may have changed while the font was loading.
      const latest = get().annotations.find(a => a.id === id)
      if (!latest?.note) return
      const note = { ...latest.note }
      if (font === 'inherit') delete note.font
      else note.font = font
      const updated = { ...latest, note, updatedAt: Date.now() }
      const annotations = get().annotations.map(a => a.id === id ? updated : a)
      set({ annotations })
      get().scene?.setAnnotations(viewAnnotationsForBook(current, annotations))
      await storage.putAnnotation(updated)
      if (get().editingNote?.id !== id) await get().reflowNotes(id)
    } catch (error) {
      if (get().current === current && noteFontSelections.get(id) === request) get().say(error instanceof Error ? error.message : t("笔记字体加载失败，请重试。"))
    } finally { if (noteFontSelections.get(id) === request) noteFontSelections.delete(id) }
  },

  async updateNoteTags(id, tags) {
    const clean = sanitizeNoteTags(tags)
    let changed = false
    const annotations = get().annotations.map((a) => {
      if (a.id !== id || !a.note) return a
      const prev = a.note.tags ?? []
      if (prev.length === clean.length && prev.every((tag, i) => tag === clean[i])) return a
      changed = true
      const note = { ...a.note }
      if (clean.length) note.tags = clean
      else delete note.tags
      return { ...a, note, updatedAt: Date.now() }
    })
    if (!changed) return
    set({ annotations })
    get().scene?.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    const a = annotations.find((x) => x.id === id)
    if (a) await storage.putAnnotation(a)
  },

  async reflowNotes(focusNoteId) {
    const { current, scene, annotations, readerFont } = get()
    if (!current || !scene?.pagination || scene.pagination.fixedLayout) return
    const version = ++noteLayoutVersion
    const previous = scene.pagination
    const config = scene.readingLayout(previous.config)
    const viewAnns = viewAnnotationsForBook(current, annotations)
    try {
      const [{ ensureBookFonts }, { paginate }] = await Promise.all([import('../book/fonts'), import('../book/layout')])
      // Body fonts are already loaded for the existing pagination. Only notes can
      // introduce new characters here; avoid scanning the entire book again.
      const noteText = '笔记·续写下你的想法Note continued Write your thoughts' + viewAnns.map(a => a.note ? a.note.text + (a.note.tags ?? []).join('') : '').join('')
      const noteFonts = await ensureBookFonts(readerFont, noteText, viewAnns, undefined, { allowOfflineFallback: true })
      const fonts = [...new Map([...(previous.fonts ?? []), ...noteFonts].map(font => [font.url, font])).values()]
      const pag = await paginate(current.parsed, config, undefined, viewAnns, previous)
      if (version !== noteLayoutVersion || get().current !== current || get().scene !== scene) return
      pag.fonts = fonts
      scene.clearSelection()
      scene.reflow(pag, get().editingNote?.id ?? focusNoteId)
      set({ turned: scene.turnedLeaves, leafCount: scene.leafCount })
      await get().saveReadingProgress()
    } catch (error) {
      if (version === noteLayoutVersion && get().current === current) get().say(error instanceof Error ? error.message : t("Could not lay out notes. Please retry."))
    }
  },

  async editNote(id, anchor) {
    const { annotations, scene, editingNote, popover } = get()
    if (!annotations.some(a => a.id === id && a.note) || editingNote?.id === id) return
    // Cancel an older pending note layout before it can replace the book under
    // this editor. New/changed note content is laid out on Done, not on entry.
    ++noteLayoutVersion
    if (editingNote) void flushAnnotation(editingNote.id)
    let rect = scene?.noteScreenRect(id)
    if (!rect) {
      scene?.revealNote(id)
      rect = scene?.noteScreenRect(id)
    }
    const fallback = anchor ?? popover?.rect ?? { left: window.innerWidth / 2 - 160, top: window.innerHeight / 2 - 80, width: 320, height: 160 }
    set({ popover: null, editingNote: { id, rect: rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : fallback } })
  },

  finishNoteEditing: (keepNoteInView = true) => {
    const { editingNote, annotations, scene } = get()
    const id = editingNote?.id
    if (!id) return
    void flushAnnotation(id)
    set({ editingNote: null })
    // Compare with what is on the page, covering both editor entry paths and
    // changes reverted before Done. Unchanged notes retain the book and textures.
    if (scene?.pagination?.noteSignature === noteLayoutSignature(viewAnnotationsForBook(get().current, annotations))) return
    void get().reflowNotes(keepNoteInView ? id : undefined)
  },

  moveNote(id, x, y, rot) {
    const annotations = get().annotations.map((a) => (a.id === id && a.note ? { ...a, note: { ...a.note, x, y, rot }, updatedAt: Date.now() } : a))
    set({ annotations })
    const a = annotations.find((q) => q.id === id)
    if (a) void storage.putAnnotation(a)
  },

  async addNoteToMark(id) {
    const { scene, popover } = get()
    const target = get().annotations.find((a) => a.id === id)
    if (!target || !scene) return
    // A repeated click must reopen the note, never replace a draft with empty text.
    if (target.note) { await get().editNote(id); return }
    const pos = { x: 0, y: 0, rot: 0 }
    const annotations = get().annotations.map((a) => (a.id === id ? { ...a, note: { text: '', textColor: DEFAULT_NOTE_TEXT_COLOR, font: DEFAULT_NOTE_FONT, ...pos }, updatedAt: Date.now() } : a))
    set({ annotations, popover: null })
    scene.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    const a = annotations.find((x) => x.id === id)!
    void get().editNote(id, popover?.rect)
    await storage.putAnnotation(a)
  },

  async removeNote(id) {
    const annotations = get().annotations.map((a) => {
      if (a.id !== id) return a
      const { note: _n, ...rest } = a
      void _n
      return { ...rest, updatedAt: Date.now() }
    })
    set({ annotations, editingNote: null })
    get().scene?.setAnnotations(viewAnnotationsForBook(get().current, annotations))
    const a = annotations.find((x) => x.id === id)
    if (a) await storage.putAnnotation(a)
    await get().reflowNotes()
  },

  startAsk() {
    get().finishNoteEditing(false)
    const { popover, scene, annotations } = get()
    if (!popover) return
    const annotation = popover.kind === 'mark' ? annotations.find(a => a.id === popover.id) : undefined
    const locator = popover.kind === 'mark' ? (scene?.projectedLocatorFor(popover.id!) ?? annotation?.locator) : popover.locator
    const text = popover.kind === 'mark' ? annotation?.quote : popover.text
    if (!locator || !text) return
    scene?.clearSelection()
    scene?.showPseudoSelection(locator)
    set({ ask: { kind: 'passage', locator, text, rect: popover.rect }, popover: null, editingNote: null, panel: 'none', phoneControls: false })
    const room = window.innerWidth - 440
    const over = popover.rect.left + popover.rect.width + 24 - room
    if (over > 0 && window.innerWidth > 900) scene?.nudgePx(-over)
  },

  openAsk() {
    get().finishNoteEditing(false)
    if (!get().current) return
    get().scene?.clearSelection()
    get().scene?.showPseudoSelection(null)
    set({ ask: { kind: 'book' }, popover: null, editingNote: null, panel: 'none', phoneControls: false })
  },

  closeAsk() {
    get().scene?.showPseudoSelection(null)
    set({ ask: null })
  },

  say(msg) {
    set({ toast: msg })
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => set({ toast: null }), 2600)
  },

  goToToc(chapter, block) {
    get().finishNoteEditing(false)
    const { scene, current } = get()
    if (!scene || !current) return
    const pag = scene.pagination
    if (!pag) return
    const ch = current.parsed.chapters[chapter]
    const offset = block !== undefined ? ch.blocks[block]?.start ?? 0 : 0
    const page = pag.pageForOffset(chapter, offset)
    scene.goToLeaf(scene.pageToLeafTurned(page))
    set({ panel: 'none' })
  },

  revealAnnotation(annotation) {
    get().finishNoteEditing(false)
    const { scene, current } = get()
    if (!scene || !current) return
    // 1. Prefer the active view's already-projected locator (works for EPUB, same-mode PDF, and bridged PDF).
    const projected = scene.projectedLocatorFor(annotation.id)
    if (projected) {
      scene.revealLocator(projected)
      return
    }
    if (current.meta.format === 'pdf') {
      if (current.readingMode === 'original' || scene.pagination?.fixedLayout) {
        if (annotation.locator.mode !== 'reflow') {
          scene.revealLocator(annotation.locator)
          return
        }
        if (annotation.locator.pdfPage) {
          scene.revealPdfPageAnnotation(annotation.locator.pdfPage, annotation.id)
          return
        }
      } else {
        const bridged = projectAnnotationsForReflow([annotation], current.parsed)[0]
        if (bridged) {
          scene.revealLocator(bridged.locator)
          return
        }
        if (annotation.locator.pdfPage) {
          for (const ch of current.parsed.chapters) {
            const blk = ch.blocks.find((b) => (b.sourcePage ?? 0) >= annotation.locator.pdfPage!)
            if (blk) {
              scene.revealLocator({
                chapter: ch.index,
                start: blk.start,
                end: blk.start + Math.max(1, Math.min(blk.text.length, 40)),
              })
              return
            }
          }
        }
      }
    }
    scene.revealLocator(annotation.locator)
  },
}))

export function colorOf(c: MarkColor) {
  return MARK_COLORS[c]
}

if (typeof window !== 'undefined') {
  setReadingStatsListener(({ month }) => {
    if (month !== localMonthKey()) return
    const st = useReader.getState()
    if (st.session.status === 'local' || getStorageMode() !== 'api') {
      useReader.setState({ readingStatsSummary: readLocalReadingSummary(month) })
    } else if (!st.current) {
      void st.refreshReadingStatsSummary()
    }
  })
  subscribeCloudOfflineCache(() => {
    void useReader.getState().refreshOfflineBooks()
  })
  subscribePendingCloudSync(() => {
    void getPendingCloudSyncCount().then((pendingSyncCount) => {
      if (useReader.getState().pendingSyncCount !== pendingSyncCount) {
        useReader.setState({ pendingSyncCount })
      }
    }).catch(() => undefined)
  })
  window.addEventListener('offline', () => {
    useReader.setState({ online: false })
  })
  window.addEventListener('online', () => {
    useReader.setState({ online: true })
    const state = useReader.getState()
    if (state.session.status !== 'user' || getStorageMode() !== 'api' || reconnecting) return
    reconnecting = true
    const currentUserId = state.session.user.id
    void (async () => {
      try {
        const before = await getPendingCloudSyncCount()
        const user = await authApi.me(AbortSignal.timeout(8000))
        if (user.id !== currentUserId) {
          await useReader.getState().loggedIn(user)
          return
        }
        saveOfflineUser(user)
        setCloudUserId(user.id)
        await replayCloudStorage()
        await drainPendingReadingEvents(user.id)
        const after = await getPendingCloudSyncCount()
        await useReader.getState().refreshOfflineBooks()
        void useReader.getState().refreshLibrary()
        void useReader.getState().refreshBilling()
        void useReader.getState().refreshReadingStatsSummary()
        if (before > 0 && after < before) {
          useReader.getState().say(t("已恢复联网，离线更改已同步"))
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.code === 'terms_required')) {
          clearOfflineUser()
          useReader.getState().say(t("登录已过期，重新登录后将自动同步离线更改"))
          void useReader.getState().setShowLogin(true)
        }
      } finally {
        reconnecting = false
      }
    })()
  })
}
