import { t, useT, localeUrl } from '../i18n'
import { Component, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DESK_SURFACES } from '../settings'
import { canImportBook, useReader } from '../store/useReader'
import { Icon } from './icons'
import { shouldShowDoubanSpineSeal, type DoubanSummary } from '../../../shared/douban'
import { ShelfControls } from './ShelfControls'
import { BookInfoDialog } from './BookInfoDialog'
import { DoubanCompactPill, DoubanCoverSeal } from './DoubanBadge'
import { READING_STATS_MIN_BADGE_SECONDS } from '../../../shared/readingStats'
import { formatDurationShort } from '../readingStats/format'
import { getStorageMode, isLocalBookId } from '../storage/mode'
import { isVirtualSampleId, mergeGuestShelfSamples, sampleKeyFromBookId } from '../shelf/samples'

const Bookshelf3D = lazy(() => import('./Bookshelf3D'))

type ShelfLayout = 'bookshelf' | 'spacious' | 'compact'

function readShelfLayout(): ShelfLayout {
  try {
    const saved = localStorage.getItem(SHELF_LAYOUT_KEY)
    if (saved === 'bookshelf' || saved === 'spacious' || saved === 'compact') return saved
  } catch {
    /* Storage may be unavailable. */
  }
  return 'bookshelf'
}

class BookshelfBoundary extends Component<{ children: ReactNode; onFallback: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? (
      <div className="bookshelf3d-fallback" role="status">
        <p>{t("3D bookshelf is unavailable on this device.")}</p>
        <button type="button" onClick={this.props.onFallback}>{t("Switch to compact view")}</button>
      </div>
    ) : this.props.children
  }
}

const PAGE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 't', 'T'])
const SHELF_BATCH = 60
const SHELF_LAYOUT_KEY = 'ir.shelf.layout'
const searchText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()

/** Keep the return-to-shelf action available independently of reading controls. */
export function ShelfUp() {
  const current = useReader((s) => s.current)
  if (!current) return null
  return (
    <div
      className="read-chrome"
      data-ui
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (PAGE_KEYS.has(e.key)) e.stopPropagation()
      }}
    >
      <BackToShelf />
    </div>
  )
}

function BackToShelf() {
  const returnToShelf = useReader((s) => s.returnToShelf)
  return (
    <button type="button" className="shelf-up" aria-label={t("Back")} title={t("Back")} onClick={() => returnToShelf()}>
      <Icon.left size={18} />
    </button>
  )
}

function ShelfProgress({ percent }: { percent: number }) {
  return <span className="shelf-progress">
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <circle className="shelf-progress-track" cx="16" cy="16" r="13" />
      <circle className="shelf-progress-arc" cx="16" cy="16" r="13" pathLength={100}
        strokeDasharray={`${percent} ${100 - percent}`} transform="rotate(-90 16 16)" />
    </svg>
    {percent}%
  </span>
}

function ShelfCover({ title, src }: { title: string; src?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const hasImage = !!src && src !== failedSrc
  return <span className="shelf-sample-cover shelf-book-cover" data-image={hasImage || undefined} aria-hidden="true">
    {hasImage ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} /> : Array.from(title.trim())[0]}
  </span>
}

type BookOfflineState = 'none' | 'cached' | 'downloading' | 'unavailable'

function ShelfBook({ title, author, cover, percent, douban, spacious, cloudBook, sampleKey, online, offlineState, onOpen, onDelete, onInfo, onDownloadOffline, onRemoveOffline }: {
  title: string
  author?: string
  cover?: string
  percent?: number
  douban?: DoubanSummary | null
  spacious: boolean
  cloudBook: boolean
  sampleKey?: string
  online: boolean
  offlineState: BookOfflineState
  onOpen: () => void
  onDelete: () => void
  onInfo: (anchor: HTMLButtonElement) => void
  onDownloadOffline: () => void
  onRemoveOffline: () => void
}) {
  const showDouban = shouldShowDoubanSpineSeal(douban)
  const progress = spacious && percent !== undefined && Number.isFinite(percent)
    ? Math.min(100, Math.max(0, Math.round(percent))) : 0
  const titleRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLSpanElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number } | null>(null)
  const [showTitle, setShowTitle] = useState(false)
  const [titleAbove, setTitleAbove] = useState(false)
  const revealTitle = () => {
    const el = titleRef.current
    setShowTitle(!!el && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight + 1))
  }

  useLayoutEffect(() => {
    const tooltip = tooltipRef.current
    const title = titleRef.current
    const list = title?.closest('.shelf-list')
    if (!showTitle || !tooltip || !title || !list) return
    const row = title.getBoundingClientRect()
    const bounds = list.getBoundingClientRect()
    // Keep the last visible row's full title inside the scrolling book list.
    setTitleAbove(row.bottom + tooltip.offsetHeight > bounds.bottom && row.top - bounds.top > bounds.bottom - row.bottom)
  }, [showTitle])

  useEffect(() => {
    if (!showTitle) return
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowTitle(false)
    }
    window.addEventListener('keydown', dismiss)
    return () => window.removeEventListener('keydown', dismiss)
  }, [showTitle])

  useLayoutEffect(() => {
    if (!menuPosition) return
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || menuButton.current?.contains(event.target))) return
      setMenuPosition(null)
    }
    const key = (event: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        event.preventDefault(); event.stopPropagation(); items[next]?.focus()
        return
      }
      if (event.key === 'Tab') { setMenuPosition(null); menuButton.current?.focus(); return }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setMenuPosition(null)
      menuButton.current?.focus()
    }
    const move = () => setMenuPosition(null)
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('scroll', move, true)
    window.addEventListener('resize', move)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', move, true)
      window.removeEventListener('resize', move)
    }
  }, [menuPosition])

  return (
    <li data-offline={offlineState !== 'none' ? offlineState : undefined} data-sample={sampleKey}>
      <button
        type="button"
        className="shelf-book-open"
        data-sample={sampleKey}
        onClick={onOpen}
        onFocus={revealTitle}
        onBlur={() => setShowTitle(false)}
        onMouseLeave={() => setShowTitle(false)}
      >
        {spacious && (
          <span className="shelf-book-cover-wrap">
            <ShelfCover title={title} src={cover} />
            {showDouban && <DoubanCoverSeal douban={douban} />}
          </span>
        )}
        <span className="shelf-book-copy">
          <span className="shelf-title-wrap" onMouseEnter={revealTitle}>
            <span className="title" ref={titleRef}>{title}</span>
            {showTitle && (
              <span className="shelf-full-title" ref={tooltipRef} data-above={titleAbove ? '' : undefined} aria-hidden="true">
                <span>{title}</span>
              </span>
            )}
          </span>
          <span className="shelf-book-meta">
            <span className="author">{author}</span>
            {spacious && showDouban && douban.volumeLabel && (
              <span className="shelf-douban-vol">{douban.volumeLabel}</span>
            )}
            {(offlineState !== 'none') && (
              <span className="shelf-book-meta-badges">
                {offlineState === 'cached' && (
                  <span className="shelf-offline-badge is-cached" title={t("已离线缓存，断网也可阅读")} aria-label={t("已离线缓存")}>
                    <Icon.checkCircle size={12} />
                    {spacious && <span>{t("可离线")}</span>}
                  </span>
                )}
                {offlineState === 'downloading' && (
                  <span className="shelf-offline-badge is-downloading" aria-live="polite">
                    {t("缓存中…")}
                  </span>
                )}
                {offlineState === 'unavailable' && (
                  <span className="shelf-offline-badge is-unavailable" title={t("当前处于离线状态，这本书尚未缓存到本地。")}>
                    {t("需联网")}
                  </span>
                )}
              </span>
            )}
          </span>
          {spacious && <span className="shelf-book-action">
            {progress > 0 && <ShelfProgress percent={progress} />}
            {progress > 0 ? t("Continue reading") : t("Start reading")}
            <Icon.right size={14} />
          </span>}
        </span>
      </button>
      {!spacious && showDouban && <DoubanCompactPill douban={douban} />}
      <button ref={menuButton} type="button" className="shelf-book-more" aria-label={t("More actions for {0}", title)}
        aria-haspopup="menu" aria-expanded={!!menuPosition} title={t("Book actions")}
        onClick={() => {
          if (menuPosition) { setMenuPosition(null); return }
          const rect = menuButton.current!.getBoundingClientRect()
          const menuHeight = cloudBook ? 152 : sampleKey ? 56 : 104
          setMenuPosition({ left: Math.max(8, Math.min(window.innerWidth - 188, rect.right - 180)),
            top: rect.bottom + menuHeight <= window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight) })
        }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" />
        </svg>
      </button>
      {menuPosition && createPortal(
        <div ref={menuRef} className="shelf-book-menu" role="menu" aria-label={t("Actions for {0}", title)}
          style={{ top: menuPosition.top, left: menuPosition.left }} data-ui>
          <button type="button" role="menuitem" className="shelf-book-menu-info"
            onClick={() => { setMenuPosition(null); onInfo(menuButton.current!) }}>
            <Icon.library size={16} /> <span>{t("书籍信息")}</span>
          </button>
          {cloudBook && offlineState !== 'cached' && (
            <button type="button" role="menuitem" className="shelf-book-menu-offline"
              disabled={!online || offlineState === 'downloading'}
              onClick={() => { setMenuPosition(null); onDownloadOffline() }}>
              <Icon.download size={16} /> <span>{offlineState === 'downloading' ? t("离线缓存中…") : t("离线保存")}</span>
            </button>
          )}
          {cloudBook && offlineState === 'cached' && (
            <button type="button" role="menuitem" className="shelf-book-menu-offline"
              onClick={() => { setMenuPosition(null); onRemoveOffline() }}>
              <Icon.checkCircle size={16} /> <span>{t("移除离线缓存")}</span>
            </button>
          )}
          {!sampleKey && (
            <button type="button" role="menuitem" className="shelf-book-menu-delete"
              disabled={cloudBook && !online}
              onClick={() => { setMenuPosition(null); onDelete() }}>
              <Icon.trash size={16} /> <span>{t("Delete book")}</span>
            </button>
          )}
        </div>, document.body,
      )}
    </li>
  )
}

function DeleteBookDialog({ title, busy, error, onCancel, onConfirm }: {
  title: string; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    dialog.current?.showModal()
    cancel.current?.focus()
  }, [])

  return (
    <dialog ref={dialog} className="shelf-delete-dialog" aria-labelledby="shelf-delete-title" aria-describedby="shelf-delete-description"
      onCancel={(e) => { e.preventDefault(); if (!busy) onCancel() }}>
      <h2 id="shelf-delete-title">{t("Delete book?")}</h2>
      <p className="shelf-delete-name">{title}</p>
      <p id="shelf-delete-description">{t("The EPUB, highlights, inline notes, AI conversations and search data for this book will be permanently deleted. This cannot be undone.")}</p>
      {error && <p className="shelf-delete-error" role="alert">{t(error)}</p>}
      <div className="shelf-delete-actions">
        <button ref={cancel} type="button" className="shelf-delete-cancel" disabled={busy} onClick={onCancel}>{t("Cancel")}</button>
        <button type="button" className="shelf-delete-confirm" disabled={busy} onClick={onConfirm}>{busy ? t("Deleting…") : t("Delete book")}</button>
      </div>
    </dialog>
  )
}

/**
 * Shelf at `/shelf`. Shelf controls stay above the independently scrolling book list.
 * Adding an EPUB still opens sign-in unless this session may import.
 */
export function Shelf({ onOpenCosts }: { onOpenCosts?: () => void }) {
  const {
    library,
    current,
    loading,
    error,
    session,
    online,
    offlineBooks,
    offlineDownloads,
    bulkOfflineDownloading,
    pendingSyncCount,
    openFromLibrary,
    openSample,
    removeBook,
    downloadBookOffline,
    removeBookOffline,
    downloadAllOffline,
    cancelOfflineDownloads,
    readingStatsSummary,
    openReadingStats,
    refreshReadingStatsSummary,
    desk,
  } = useReader()
  useEffect(() => {
    if (session.status === 'user' || session.status === 'local') {
      void refreshReadingStatsSummary()
    }
  }, [session.status, refreshReadingStatsSummary])
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(SHELF_BATCH)
  const [layout, setLayout] = useState<ShelfLayout>(readShelfLayout)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const t = useT()
  const shelfBooks = useMemo(() => mergeGuestShelfSamples(library, session.status), [library, session.status])
  const indexedBooks = useMemo(() => shelfBooks.map(book => ({ book, text: searchText(`${book.title || t("Untitled")} ${book.author ?? ''}`) })), [shelfBooks, t])
  const normalizedQuery = searchText(query)
  const matches = useMemo(() => {
    const terms = normalizedQuery.split(' ').filter(Boolean)
    return indexedBooks.filter(({ text }) => terms.every(term => text.includes(term))).map(({ book }) => book)
  }, [indexedBooks, normalizedQuery])
  const openShelfBook = (id: string) => {
    const sampleKey = sampleKeyFromBookId(id)
    if (sampleKey) void openSample(sampleKey)
    else void openFromLibrary(id)
  }
  const changeQuery = (value: string) => {
    setQuery(value)
    setLimit(SHELF_BATCH)
    listRef.current?.scrollTo({ top: 0 })
  }
  const changeLayout = (value: ShelfLayout) => {
    setLayout(value)
    try { localStorage.setItem(SHELF_LAYOUT_KEY, value) } catch { /* Keep the choice for this visit. */ }
  }
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null)
  const [infoTarget, setInfoTarget] = useState<{ id: string; owner: string; anchor: HTMLButtonElement } | null>(null)
  const owner = session.status === 'user' ? session.user.id : session.status
  const infoBook = infoTarget?.owner === owner ? shelfBooks.find(b => b.id === infoTarget.id) : undefined
  if (infoTarget && (infoTarget.owner !== owner || !infoBook)) setInfoTarget(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deletingRef = useRef(false)
  const confirmDelete = async () => {
    if (!deleteTarget || deletingRef.current) return
    deletingRef.current = true
    setDeleting(true)
    setDeleteError(null)
    try {
      await removeBook(deleteTarget.id)
      setDeleteTarget(null)
    } catch {
      setDeleteError(t("Could not delete this book. Please check your connection and try again."))
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }
  if (current || loading) return null
  const canAdd = session.status === 'user' && canImportBook()
  const isCloud = session.status === 'user' && getStorageMode() === 'api'
  const cloudBooks = isCloud ? library.filter((b) => !isLocalBookId(b.id)) : []
  const cachedCloudCount = cloudBooks.filter((b) => Boolean(offlineBooks[b.id])).length
  const pale = DESK_SURFACES.find((s) => s.id === desk)?.pale

  return (
    <div className="shelf" data-ui data-pale={pale ? '' : undefined} data-layout={layout}>
      <ShelfControls onOpenCosts={onOpenCosts} />
      <div
        className="shelf-col"
        onMouseDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (PAGE_KEYS.has(e.key)) e.stopPropagation()
        }}
      >
        <header className="shelf-heading">
          <div>
            <p className="kicker"><a className="shelf-home-link" href={localeUrl('/')} aria-label={t("Infinite Reader home")}>Infinite Reader <span aria-hidden="true">↗</span></a></p>
            <h1>{t("Shelf")}</h1>
          </div>
        </header>
        <div className="shelf-browse">
          <form className="shelf-search" role="search" onSubmit={(e) => e.preventDefault()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" />
            </svg>
            <input ref={searchRef} type="search" aria-label={t("Search books by title or author")} placeholder={t("Search title or author")}
              value={query} onChange={(e) => changeQuery(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); changeQuery('') }
              }} />
            {query && <button type="button" aria-label={t("Clear search")} title={t("Clear search")} onClick={() => { changeQuery(''); searchRef.current?.focus() }}><Icon.close size={16} /></button>}
          </form>
          <div className="shelf-layout" role="group" aria-label={t("Book layout")}>
            <button type="button" aria-pressed={layout === 'bookshelf'} onClick={() => changeLayout('bookshelf')}>{t("Bookshelf")}</button>
            <button type="button" aria-pressed={layout === 'spacious'} onClick={() => changeLayout('spacious')}>{t("Spacious")}</button>
            <button type="button" aria-pressed={layout === 'compact'} onClick={() => changeLayout('compact')}>{t("Compact")}</button>
          </div>
        </div>
        <div className="shelf-summary">
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 10px' }}>
            <p className="shelf-count" role="status" aria-live="polite" aria-atomic="true">
              {normalizedQuery ? t('{0} of {1} books', matches.length, shelfBooks.length) : t(shelfBooks.length === 1 ? '{0} book' : '{0} books', shelfBooks.length)}
            </p>
            {readingStatsSummary && readingStatsSummary.totalSeconds >= READING_STATS_MIN_BADGE_SECONDS && (
              <button
                type="button"
                className="shelf-stats-pill"
                aria-label={t('阅读统计')}
                onClick={() => openReadingStats()}
              >
                <span className="shelf-stats-dot" aria-hidden="true" />
                <span>
                  {t(
                    '本月 {0} · {1} 天',
                    formatDurationShort(readingStatsSummary.totalSeconds),
                    readingStatsSummary.readingDays,
                  )}
                </span>
                <Icon.right size={12} />
              </button>
            )}
          </div>
          {!canAdd && <p className="note">{t("Sign in to add a book.")}</p>}
          {isCloud && (
            <div className="shelf-offline-bar">
              {!online && (
                <span className="shelf-offline-pill" role="status">
                  <Icon.cloudOff size={13} />
                  <span>{pendingSyncCount > 0 ? t("离线模式 · {0} 项待同步", pendingSyncCount) : t("离线模式")}</span>
                </span>
              )}
              {online && pendingSyncCount > 0 && (
                <span className="shelf-offline-pending" role="status">{t("{0} 项待同步", pendingSyncCount)}</span>
              )}
              {cloudBooks.length > 0 && (
                bulkOfflineDownloading ? (
                  <span className="shelf-offline-progress" role="status">
                    <span>{t("正在离线缓存 ({0}/{1})", cachedCloudCount, cloudBooks.length)}</span>
                    <button type="button" className="shelf-offline-btn" onClick={() => cancelOfflineDownloads()}>{t("Cancel")}</button>
                  </span>
                ) : cachedCloudCount < cloudBooks.length ? (
                  online ? (
                    <button
                      type="button"
                      className="shelf-offline-btn"
                      data-offline-download-all
                      title={t("将书架上未缓存的云端书籍下载到本机，断网也可阅读")}
                      onClick={() => void downloadAllOffline()}
                    >
                      <Icon.download size={13} />
                      <span>{t("全部离线缓存 ({0}/{1})", cachedCloudCount, cloudBooks.length)}</span>
                    </button>
                  ) : (
                    <span className="shelf-offline-ready">{t("已离线缓存 {0}/{1}", cachedCloudCount, cloudBooks.length)}</span>
                  )
                ) : (
                  <span className="shelf-offline-ready">
                    <Icon.checkCircle size={13} />
                    <span>{t("已全部离线缓存")}</span>
                  </span>
                )
              )}
            </div>
          )}
        </div>
        {error && (
          <div className="error" role="alert">
            {error && t(error)}
          </div>
        )}
        <div ref={listRef} className="shelf-list" role="region" aria-label={t("Books")} tabIndex={0}>
          {matches.length ? (
            layout === 'bookshelf' ? (
              <BookshelfBoundary onFallback={() => changeLayout('compact')}>
                <Suspense fallback={<div className="bookshelf3d-loading" role="status"><span className="spinner" aria-hidden="true" /><span>{t("Loading 3D bookshelf…")}</span></div>}>
                  <Bookshelf3D
                    books={matches}
                    desk={desk}
                    pale={pale}
                    isCloud={isCloud}
                    online={online}
                    offlineBooks={offlineBooks}
                    offlineDownloads={offlineDownloads}
                    onOpen={openShelfBook}
                    onInfo={(id, anchor) => setInfoTarget({ id, owner, anchor })}
                    onDownloadOffline={(id) => void downloadBookOffline(id)}
                    onRemoveOffline={(id) => void removeBookOffline(id)}
                    onDelete={(id, title) => { if (!isVirtualSampleId(id)) { setDeleteError(null); setDeleteTarget({ id, title }) } }}
                    onFallbackLayout={() => changeLayout('compact')}
                  />
                </Suspense>
              </BookshelfBoundary>
            ) : (
            <ul className="shelf-books">
              {matches.slice(0, limit).map((b) => {
                const sampleKey = sampleKeyFromBookId(b.id) ?? undefined
                const cloudBook = isCloud && !isLocalBookId(b.id) && !sampleKey
                const offlineState: BookOfflineState = !cloudBook
                  ? 'none'
                  : offlineDownloads[b.id]
                    ? 'downloading'
                    : offlineBooks[b.id]
                      ? 'cached'
                      : !online
                        ? 'unavailable'
                        : 'none'
                return (
                  <ShelfBook
                    key={b.id}
                    title={b.title || t("Untitled")}
                    author={b.author?.trim()}
                    cover={b.coverDataUrl}
                    percent={b.lastPercent}
                    douban={b.douban}
                    spacious={layout === 'spacious'}
                    cloudBook={cloudBook}
                    sampleKey={sampleKey}
                    online={online}
                    offlineState={offlineState}
                    onOpen={() => openShelfBook(b.id)}
                    onInfo={anchor => setInfoTarget({ id: b.id, owner, anchor })}
                    onDownloadOffline={() => void downloadBookOffline(b.id)}
                    onRemoveOffline={() => void removeBookOffline(b.id)}
                    onDelete={() => { if (!sampleKey) { setDeleteError(null); setDeleteTarget({ id: b.id, title: b.title || t("Untitled") }) } }}
                  />
                )
              })}
            </ul>
            )
          ) : (
            <div className="shelf-empty">
              <p className="empty">{shelfBooks.length ? t("No matching books.") : t("Nothing on the shelf yet.")}</p>
              {shelfBooks.length > 0 && <button type="button" onClick={() => { changeQuery(''); searchRef.current?.focus() }}>{t("Clear search")}</button>}
            </div>
          )}
          {layout !== 'bookshelf' && matches.length > limit && <div className="shelf-more">
            <span>{t('Showing {0} of {1}', limit, matches.length)}</span>
            <button type="button" onClick={() => setLimit(value => value + SHELF_BATCH)}>{t("Show more books")}</button>
          </div>}
        </div>
      </div>
      {deleteTarget && <DeleteBookDialog title={deleteTarget.title} busy={deleting} error={deleteError}
        onCancel={() => setDeleteTarget(null)} onConfirm={() => void confirmDelete()} />}
      {infoTarget && infoBook && <BookInfoDialog key={`${owner}:${infoBook.id}`} book={infoBook} anchor={infoTarget.anchor}
        cloud={session.status === 'user' && getStorageMode() === 'api'} onClose={() => setInfoTarget(null)} />}
    </div>
  )
}
