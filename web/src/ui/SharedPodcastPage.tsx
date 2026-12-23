import '@fontsource-variable/inter'
import { useEffect, useMemo, useState } from 'react'
import { sharedPodcastTokenFromPath, type SharedPodcastPayload } from '../../../shared/podcast'
import { t, useLocale } from '../i18n'
import { Icon } from './icons'
import { PodcastDockView } from './PodcastDockView'
import { SlideStage } from './SlideStage'
import './slides.css'

const SHELF_ENTRY_URL = 'https://ereader.space/shelf'

/**
 * Isolated public read-only view for `/s/:token`.
 * Intentionally imports zero reader, shelf, auth, storage, or `/api/books` modules.
 */
export default function SharedPodcastPage() {
  useLocale()
  const token = useMemo(() => sharedPodcastTokenFromPath(location.pathname), [])
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>(() => (token ? 'loading' : 'missing'))
  const [data, setData] = useState<SharedPodcastPayload | null>(null)
  const [page, setPage] = useState(0)
  const [focus, setFocus] = useState<{ slideIndex: number; itemIndex: number } | null>(null)
  const [autoSync, setAutoSync] = useState(true)
  const [seekToSlide, setSeekToSlide] = useState<{ slideIndex: number; seq: number } | null>(null)
  const [playToggleSeq, setPlayToggleSeq] = useState(0)
  const [full, setFull] = useState(false)

  // Ensure crawlers never index and the share token never leaks in Referer headers.
  useEffect(() => {
    const ensureMeta = (name: string, content: string) => {
      let el = document.querySelector(`meta[name="${name}"]`)
      if (!el) {
        el = document.createElement('meta')
        el.setAttribute('name', name)
        document.head.appendChild(el)
      }
      el.setAttribute('content', content)
    }
    ensureMeta('robots', 'noindex, nofollow')
    ensureMeta('referrer', 'no-referrer')
  }, [])

  useEffect(() => {
    const changed = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', changed)
    changed()
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])

  useEffect(() => {
    if (!token) return
    const abort = new AbortController()
    fetch(`/api/shared/podcast/${encodeURIComponent(token)}`, {
      credentials: 'omit',
      cache: 'no-store',
      signal: abort.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('not_found')
        const ct = res.headers.get('content-type') ?? ''
        if (!ct.includes('json')) throw new Error('not_found')
        return (await res.json()) as SharedPodcastPayload
      })
      .then((payload) => {
        if (abort.signal.aborted) return
        setData(payload)
        setPage(0)
        setFocus(null)
        setStatus('ready')
        document.title = `${payload.title} · Infinite Reader`
      })
      .catch(() => {
        if (abort.signal.aborted) return
        setStatus('missing')
        document.title = 'Infinite Reader'
      })
    return () => abort.abort()
  }, [token])

  const slideCount = data?.deck.slides.length ?? 0
  const safePage = slideCount > 0 ? Math.min(page, slideCount - 1) : 0
  const theme = data?.deck.theme ?? 'editorial'
  const activeFocusItem = autoSync && focus && focus.slideIndex === safePage ? focus.itemIndex : null
  const slideTitles = useMemo(() => data?.deck.slides.map((s) => s.title) ?? [], [data])

  const selectPage = (index: number, fromUser: boolean) => {
    const clamped = Math.max(0, Math.min((slideCount || 1) - 1, index))
    setPage(clamped)
    if (fromUser && autoSync) {
      setSeekToSlide((prev) => ({ slideIndex: clamped, seq: (prev?.seq ?? 0) + 1 }))
    }
  }

  useEffect(() => {
    if (status !== 'ready' || !data) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return
      const target = e.target as HTMLElement | null
      if (target?.matches('input,textarea,select')) return
      if (e.key === ' ' && !target?.matches('button,a')) {
        e.preventDefault()
        setPlayToggleSeq((n) => n + 1)
        return
      }
      if (['ArrowRight', 'PageDown', 'ArrowLeft', 'PageUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault()
        if (e.key === 'Home') selectPage(0, true)
        else if (e.key === 'End') selectPage(data.deck.slides.length - 1, true)
        else selectPage(safePage + (e.key === 'ArrowRight' || e.key === 'PageDown' ? 1 : -1), true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  if (status !== 'ready' || !data) {
    return (
      <main className="slides-dialog is-shared theme-editorial" data-ui>
        <div className="slides-status" role="status">
          <Icon.slides size={36} />
          <h3>{status === 'loading' ? t('正在加载播客…') : t('该分享链接已失效或已取消')}</h3>
          {status === 'missing' && (
            <>
              <p>{t('请联系分享者获取新链接。')}</p>
              <a
                className="slides-shelf-cta is-large"
                href={SHELF_ENTRY_URL}
                referrerPolicy="no-referrer"
              >
                <Icon.sparkle size={14} />
                <span>{t('前往 Infinite Reader 书架')}</span>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 8h10M9 4l4 4-4 4" />
                </svg>
              </a>
            </>
          )}
          <span className="slides-share-imprint">INFINITE READER</span>
        </div>
      </main>
    )
  }

  return (
    <main className={`slides-dialog is-shared theme-${theme}`} data-ui aria-labelledby="shared-slides-title">
      <header className="slides-header">
        <div>
          <span className="slides-brand">{'INFINITE · '}{data.bookTitle}</span>
          <h2 id="shared-slides-title">{data.title}</h2>
        </div>
        <div className="slides-tools">
          <a
            className="slides-shelf-cta"
            href={SHELF_ENTRY_URL}
            referrerPolicy="no-referrer"
          >
            <Icon.sparkle size={13} />
            <span className="slides-shelf-cta-wide">{t('用我的书生成播客')}</span>
            <span className="slides-shelf-cta-short">{t('用我的书试试')}</span>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 8h10M9 4l4 4-4 4" />
            </svg>
          </a>
          {document.fullscreenEnabled && (
            <button
              type="button"
              className="ib"
              aria-label={full ? t('退出全屏') : t('全屏演示')}
              title={full ? t('退出全屏') : t('全屏演示')}
              onClick={() => {
                const req = full ? document.exitFullscreen() : document.documentElement.requestFullscreen()
                void req.catch(() => undefined)
              }}
            >
              <Icon.fit />
            </button>
          )}
        </div>
      </header>
      <SlideStage
        slides={data.deck.slides}
        page={safePage}
        activeFocusItem={activeFocusItem}
        onSelectPage={(i) => selectPage(i, true)}
      />
      <PodcastDockView
        podcast={data}
        audioKey={token ?? 'shared'}
        slideCount={slideCount}
        slideTitles={slideTitles}
        autoSync={autoSync}
        onToggleAutoSync={() => setAutoSync((v) => !v)}
        onSyncSlide={(idx) => selectPage(idx, false)}
        onFocusChange={setFocus}
        seekToSlide={seekToSlide}
        playToggleSeq={playToggleSeq}
      />
      <footer className="slides-footer">
        <a
          className="slides-saved slides-shelf-footlink"
          href={SHELF_ENTRY_URL}
          referrerPolicy="no-referrer"
        >
          {t('由 Infinite Reader 生成 · 前往书架')}
        </a>
        <div className="slides-paging">
          <button type="button" className="ib" aria-label={t('上一张幻灯片')} disabled={safePage === 0} onClick={() => selectPage(safePage - 1, true)}>
            <Icon.left />
          </button>
          <span aria-live="polite">{safePage + 1} / {slideCount}</span>
          <button type="button" className="ib" aria-label={t('下一张幻灯片')} disabled={safePage === slideCount - 1} onClick={() => selectPage(safePage + 1, true)}>
            <Icon.right />
          </button>
        </div>
        <span className="slides-disclaimer">{t('AI 整理，请结合原文阅读。')}</span>
      </footer>
    </main>
  )
}
