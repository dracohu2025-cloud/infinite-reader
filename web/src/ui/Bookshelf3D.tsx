import { useT } from '../i18n'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BookMeta } from '../book/types'
import { formatDoubanRating, shouldShowDoubanSpineSeal } from '../../../shared/douban'
import { doubanTooltip, safeDoubanHref } from './doubanFormat'
import type { DeskId } from '../settings'
import { isLocalBookId } from '../storage/mode'
import { isVirtualSampleId } from '../shelf/samples'
import type { OfflineBookInfo } from '../storage/offlineCache'
import { estimateBookPages } from '../shelf/bookMetrics'
import { BookshelfScene, type BookshelfDebugSnapshot } from '../shelf/bookshelfScene'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
import './bookshelf3d.css'

type BookOfflineState = 'none' | 'cached' | 'downloading' | 'unavailable'

export interface Bookshelf3DProps {
  books: BookMeta[]
  desk: DeskId
  pale?: boolean
  isCloud: boolean
  online: boolean
  offlineBooks: Record<string, OfflineBookInfo>
  offlineDownloads: Record<string, unknown>
  onOpen: (bookId: string) => void
  onInfo: (bookId: string, anchor: HTMLButtonElement) => void
  onDownloadOffline: (bookId: string) => void
  onRemoveOffline: (bookId: string) => void
  onDelete: (bookId: string, title: string) => void
  onFallbackLayout: () => void
}

export default function Bookshelf3D({
  books,
  desk,
  pale,
  isCloud,
  online,
  offlineBooks,
  offlineDownloads,
  onOpen,
  onInfo,
  onDownloadOffline,
  onRemoveOffline,
  onDelete,
  onFallbackLayout,
}: Bookshelf3DProps) {
  const t = useT()
  const stageRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<BookshelfScene | null>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const onOpenRef = useRef(onOpen)
  const showSpineDouban = useReader((s) => s.showSpineDouban)
  const initialDeskRef = useRef(desk)
  const initialShowSpineDoubanRef = useRef(showSpineDouban)

  useEffect(() => {
    onOpenRef.current = onOpen
  }, [onOpen])

  const [webglFailed, setWebglFailed] = useState(false)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number } | null>(null)
  const [scrollState, setScrollState] = useState({ progress: 0, canScroll: false, currentRow: 1, rowCount: 1 })
  const [coverFailedSrc, setCoverFailedSrc] = useState<string | null>(null)

  const booksById = useMemo(() => new Map(books.map((b) => [b.id, b])), [books])

  useEffect(() => {
    const host = stageRef.current
    if (!host) return
    let scene: BookshelfScene
    try {
      scene = new BookshelfScene(host, initialDeskRef.current, {
        onHoverChange(id) {
          setHoveredId(id)
        },
        onSelectChange(id) {
          setSelectedId(id)
          setMenuPosition(null)
        },
        onOpenBook(id) {
          onOpenRef.current(id)
        },
        onScrollChange(state) {
          setScrollState(state)
        },
        onContextLost() {
          setWebglFailed(true)
        },
      })
    } catch {
      // WebGL context unavailable (software blocklist / low-memory device): expose clean fallback UI.
      // eslint-disable-next-line react/set-state-in-effect
      setWebglFailed(true)
      return
    }

    scene.setShowSpineDouban(initialShowSpineDoubanRef.current)
    sceneRef.current = scene
    ;(window as unknown as { __bookshelf3d?: () => BookshelfDebugSnapshot }).__bookshelf3d = () => scene.getDebugSnapshot()

    return () => {
      delete (window as unknown as { __bookshelf3d?: () => BookshelfDebugSnapshot }).__bookshelf3d
      scene.dispose()
      sceneRef.current = null
    }
  }, [])

  useEffect(() => {
    sceneRef.current?.setDesk(desk)
  }, [desk])

  useEffect(() => {
    sceneRef.current?.setShowSpineDouban(showSpineDouban)
  }, [showSpineDouban])

  useEffect(() => {
    sceneRef.current?.setBooks(books)
  }, [books])

  const selectedBook = selectedId ? booksById.get(selectedId) ?? null : null
  const hoveredBook = !selectedBook && hoveredId ? booksById.get(hoveredId) ?? null : null
  const activeBook = selectedBook

  useLayoutEffect(() => {
    if (!menuPosition) return
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || menuButtonRef.current?.contains(event.target))) return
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
      if (event.key === 'Tab') { setMenuPosition(null); menuButtonRef.current?.focus(); return }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setMenuPosition(null)
      menuButtonRef.current?.focus()
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('resize', () => setMenuPosition(null), { once: true })
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [menuPosition])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const scene = sceneRef.current
    if (!scene || !books.length) return
    if (event.key === 'Escape') {
      if (selectedId || hoveredId) {
        event.preventDefault()
        setHoveredId(null)
        setMenuPosition(null)
        scene.setSelectedId(null)
      }
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (activeBook) {
        event.preventDefault()
        onOpen(activeBook.id)
      }
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const order = scene.getBookOrder()
      if (!order.length) return
      const curIndex = activeBook ? order.indexOf(activeBook.id) : -1
      const nextIndex = curIndex < 0
        ? 0
        : (curIndex + (event.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length
      scene.setSelectedId(order[nextIndex])
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!scrollState.canScroll) return
      const step = 1 / Math.max(1, scrollState.rowCount - 1)
      scene.scrollToProgress(scrollState.progress + (event.key === 'ArrowDown' ? step : -step))
    }
  }

  const handleRailPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const rail = event.currentTarget
    const update = (clientY: number) => {
      const rect = rail.getBoundingClientRect()
      const ratio = (clientY - rect.top) / Math.max(1, rect.height)
      sceneRef.current?.scrollToProgress(ratio)
    }
    update(event.clientY)
    const onMove = (moveEvt: PointerEvent) => update(moveEvt.clientY)
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  if (webglFailed) {
    return (
      <div className="bookshelf3d-fallback" role="status">
        <p>{t("3D bookshelf is unavailable on this device.")}</p>
        <button type="button" onClick={onFallbackLayout}>{t("Switch to compact view")}</button>
      </div>
    )
  }

  const activeTitle = activeBook ? (activeBook.title || t("Untitled")) : ''
  const activeAuthor = activeBook?.author?.trim() || ''
  const activePages = activeBook ? estimateBookPages(activeBook) : null
  const activePercent = activeBook && typeof activeBook.lastPercent === 'number' && Number.isFinite(activeBook.lastPercent)
    ? Math.min(100, Math.max(0, Math.round(activeBook.lastPercent)))
    : 0
  const activeIsSample = activeBook ? isVirtualSampleId(activeBook.id) : false
  const activeCloudBook = activeBook ? isCloud && !isLocalBookId(activeBook.id) && !activeIsSample : false
  const activeOfflineState: BookOfflineState = !activeBook || !activeCloudBook
    ? 'none'
    : offlineDownloads[activeBook.id]
      ? 'downloading'
      : offlineBooks[activeBook.id]
        ? 'cached'
        : !online
          ? 'unavailable'
          : 'none'
  const showActiveCover = Boolean(activeBook?.coverDataUrl && activeBook.coverDataUrl !== coverFailedSrc)

  const hoveredPages = hoveredBook ? estimateBookPages(hoveredBook) : null

  return (
    <div
      className="bookshelf3d"
      data-pale={pale ? '' : undefined}
      data-book-count={books.length}
      data-active-book={activeBook?.id ?? undefined}
      role="region"
      aria-label={t("3D Bookshelf")}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div ref={stageRef} className="bookshelf3d-stage" />
      <ul className="bookshelf3d-sr-list">
        {books.map((b) => (
          <li key={b.id}>
            {b.title || t("Untitled")}
            {b.author?.trim() ? ` — ${b.author.trim()}` : ''}
          </li>
        ))}
      </ul>

      {scrollState.canScroll && (
        <div className="bookshelf3d-rail-wrap" aria-label={t("Scroll bookshelf")}>
          <span className="bookshelf3d-tier">{t("Shelf {0} of {1}", scrollState.currentRow, scrollState.rowCount)}</span>
          <div className="bookshelf3d-rail" onPointerDown={handleRailPointer}>
            <span
              className="bookshelf3d-rail-thumb"
              style={{
                height: `${Math.max(18, 100 / Math.max(1, scrollState.rowCount))}%`,
                top: `${scrollState.progress * (100 - Math.max(18, 100 / Math.max(1, scrollState.rowCount)))}%`,
              }}
            />
          </div>
        </div>
      )}

      {!activeBook && hoveredBook && (
        <div className="bookshelf3d-hover-pill" aria-live="polite">
          <strong>{hoveredBook.title || t("Untitled")}</strong>
          {hoveredBook.author?.trim() && <span>{hoveredBook.author.trim()}</span>}
          {hoveredPages && (
            <span className="bookshelf3d-inspector-pages">
              {hoveredPages.exact ? t("{0} pages", hoveredPages.pages) : t("~{0} pages", hoveredPages.pages)}
            </span>
          )}
          {shouldShowDoubanSpineSeal(hoveredBook.douban) && (
            <span className="bookshelf3d-douban-pill">
              <span className="bookshelf3d-douban-dot">{t("豆")}</span>
              <span>{formatDoubanRating(hoveredBook.douban.rating)}</span>
            </span>
          )}
        </div>
      )}

      {!activeBook && !hoveredBook && (
        <p className="bookshelf3d-hint" aria-hidden="true">
          {t("Click a spine to pull it out; click again to read")}
        </p>
      )}

      {activeBook && (
        <div className="bookshelf3d-inspector">
          <span className="bookshelf3d-inspector-cover" data-image={showActiveCover || undefined} aria-hidden="true">
            {showActiveCover ? (
              <img
                src={activeBook.coverDataUrl}
                alt=""
                decoding="async"
                onError={() => setCoverFailedSrc(activeBook.coverDataUrl ?? null)}
              />
            ) : (
              Array.from(activeTitle.trim())[0] || '·'
            )}
          </span>
          <div className="bookshelf3d-inspector-copy">
            <strong className="bookshelf3d-inspector-title" title={activeTitle}>{activeTitle}</strong>
            <div className="bookshelf3d-inspector-meta">
              {activeAuthor && <span className="bookshelf3d-inspector-author">{activeAuthor}</span>}
              {activePages && (
                <span className="bookshelf3d-inspector-pages">
                  {activePages.exact ? t("{0} pages", activePages.pages) : t("~{0} pages", activePages.pages)}
                </span>
              )}
              {activePercent > 0 && <span className="bookshelf3d-inspector-pct">{activePercent}%</span>}
              {shouldShowDoubanSpineSeal(activeBook.douban) && (() => {
                const href = safeDoubanHref(activeBook.douban)
                const label = doubanTooltip(activeBook.douban)
                const inner = (
                  <>
                    <span className="bookshelf3d-douban-dot">{t("豆")}</span>
                    <span>{formatDoubanRating(activeBook.douban.rating)}</span>
                    {activeBook.douban.volumeLabel && <small>{activeBook.douban.volumeLabel}</small>}
                  </>
                )
                return href ? (
                  <a
                    className="bookshelf3d-douban-pill is-link"
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={label}
                    aria-label={label}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {inner}
                  </a>
                ) : (
                  <span className="bookshelf3d-douban-pill" title={label} aria-label={label}>
                    {inner}
                  </span>
                )
              })()}
              {activeOfflineState === 'cached' && (
                <span className="shelf-offline-badge is-cached" title={t("已离线缓存，断网也可阅读")} aria-label={t("已离线缓存")}>
                  <Icon.checkCircle size={12} />
                  <span>{t("可离线")}</span>
                </span>
              )}
              {activeOfflineState === 'downloading' && (
                <span className="shelf-offline-badge is-downloading">{t("缓存中…")}</span>
              )}
              {activeOfflineState === 'unavailable' && (
                <span className="shelf-offline-badge is-unavailable" title={t("当前处于离线状态，这本书尚未缓存到本地。")}>
                  {t("需联网")}
                </span>
              )}
            </div>
          </div>
          <div className="bookshelf3d-inspector-actions">
            <button
              type="button"
              className="bookshelf3d-open-btn"
              onClick={() => onOpen(activeBook.id)}
            >
              <span>{activePercent > 0 ? t("Continue reading") : t("Start reading")}</span>
              <Icon.right size={14} />
            </button>
            <button
              ref={menuButtonRef}
              type="button"
              className="shelf-book-more"
              aria-label={t("More actions for {0}", activeTitle)}
              aria-haspopup="menu"
              aria-expanded={!!menuPosition}
              title={t("Book actions")}
              onClick={() => {
                if (menuPosition) { setMenuPosition(null); return }
                const rect = menuButtonRef.current!.getBoundingClientRect()
                const menuHeight = activeCloudBook ? 152 : activeIsSample ? 56 : 104
                setMenuPosition({
                  left: Math.max(8, Math.min(window.innerWidth - 188, rect.right - 180)),
                  top: rect.top - menuHeight - 6 >= 8 ? rect.top - menuHeight - 6 : Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 4),
                })
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {menuPosition && activeBook && createPortal(
        <div
          ref={menuRef}
          className="shelf-book-menu"
          role="menu"
          aria-label={t("Actions for {0}", activeTitle)}
          style={{ top: menuPosition.top, left: menuPosition.left }}
          data-ui
        >
          <button
            type="button"
            role="menuitem"
            className="shelf-book-menu-info"
            onClick={() => { setMenuPosition(null); onInfo(activeBook.id, menuButtonRef.current!) }}
          >
            <Icon.library size={16} /> <span>{t("书籍信息")}</span>
          </button>
          {activeCloudBook && activeOfflineState !== 'cached' && (
            <button
              type="button"
              role="menuitem"
              className="shelf-book-menu-offline"
              disabled={!online || activeOfflineState === 'downloading'}
              onClick={() => { setMenuPosition(null); onDownloadOffline(activeBook.id) }}
            >
              <Icon.download size={16} /> <span>{activeOfflineState === 'downloading' ? t("离线缓存中…") : t("离线保存")}</span>
            </button>
          )}
          {activeCloudBook && activeOfflineState === 'cached' && (
            <button
              type="button"
              role="menuitem"
              className="shelf-book-menu-offline"
              onClick={() => { setMenuPosition(null); onRemoveOffline(activeBook.id) }}
            >
              <Icon.checkCircle size={16} /> <span>{t("移除离线缓存")}</span>
            </button>
          )}
          {!activeIsSample && (
            <button
              type="button"
              role="menuitem"
              className="shelf-book-menu-delete"
              disabled={activeCloudBook && !online}
              onClick={() => { setMenuPosition(null); onDelete(activeBook.id, activeTitle) }}
            >
              <Icon.trash size={16} /> <span>{t("Delete book")}</span>
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}
