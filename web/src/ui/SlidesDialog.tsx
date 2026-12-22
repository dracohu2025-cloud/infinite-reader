import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PodcastShareState, PodcastState } from '../../../shared/podcast'
import type { SlidesResult, SlidesState } from '../../../shared/slides'
import type { RecordingProgress } from '../podcast/recordVideo'
import { api, jsonBody } from '../api/http'
import type { ReaderScene } from '../engine/scene'
import { t } from '../i18n'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
import { PodcastPlayer } from './PodcastPlayer'
import { SlideStage } from './SlideStage'
import './slides.css'
const pending = new Map<string, Promise<SlidesState>>()
function start(path: string, target: string, retry: boolean) {
  const key = path + ':' + target
  const existing = pending.get(key)
  if (existing) return existing
  const request = api<SlidesState>(path, { method: 'POST', body: jsonBody({ target, retry }) })
  pending.set(key, request)
  void request.finally(() => pending.delete(key)).catch(() => undefined)
  return request
}
export function SlidesDialog({ bookId, target, title, scene, onClose, onReady }: {
  bookId: string; target: string; title: string; scene: ReaderScene | null; onClose: () => void; onReady: () => void
}) {
  const closeRef = useRef(onClose)
  useLayoutEffect(() => { closeRef.current = onClose }, [onClose])
  const dialog = useRef<HTMLDialogElement>(null)
  const readyCallback = useRef(onReady)
  useLayoutEffect(() => { readyCallback.current = onReady }, [onReady])
  const [state, setState] = useState<SlidesState>({ status: 'running' })
  const [podcastDeck, setPodcastDeck] = useState<SlidesResult | null>(null)
  const [podcastState, setPodcastState] = useState<PodcastState>({ status: 'missing' })
  const [recProgress, setRecProgress] = useState<RecordingProgress | null>(null)
  const [localVideo, setLocalVideo] = useState<{ opId: string; url: string; ext: 'mp4' | 'webm' } | null>(null)
  const [savedVideo, setSavedVideo] = useState<{ opId: string; url: string; ext: 'mp4' | 'webm' } | null>(null)
  const recAbortRef = useRef<AbortController | null>(null)
  const [shareUi, setShareUi] = useState<{
    opId: string
    state: PodcastShareState
    open: boolean
    busy: boolean
    copied: boolean
    error: string
  }>({ opId: '', state: { shared: false }, open: false, busy: false, copied: false, error: '' })
  const shareWrapRef = useRef<HTMLDivElement>(null)
  const shareInputRef = useRef<HTMLInputElement>(null)
  const shareOpRef = useRef<string | undefined>(undefined)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [focus, setFocus] = useState<{ slideIndex: number; itemIndex: number } | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState({ n: 0, retry: false })
  const [page, setPage] = useState(0)
  const [full, setFull] = useState(false)
  const [autoSync, setAutoSync] = useState(true)
  const [seekToSlide, setSeekToSlide] = useState<{ slideIndex: number; seq: number } | null>(null)
  const [playToggleSeq, setPlayToggleSeq] = useState(0)

  const activeDeck = podcastDeck ?? state.result
  const activePodcast = podcastState.status === 'ready' ? podcastState.result : undefined
  const activeOpId = activePodcast?.operationId
  const currentShare = shareUi.opId === activeOpId
    ? shareUi
    : { opId: activeOpId ?? '', state: { shared: false } as PodcastShareState, open: false, busy: false, copied: false, error: '' }
  const shareState = currentShare.state
  const shareOpen = currentShare.open
  const shareBusy = currentShare.busy
  const shareCopied = currentShare.copied
  const shareError = currentShare.error
  const updateShare = (opId: string, patch: Partial<typeof shareUi>) => {
    setShareUi((prev) => {
      const base = prev.opId === opId
        ? prev
        : { opId, state: { shared: false } as PodcastShareState, open: false, busy: false, copied: false, error: '' }
      return { ...base, ...patch, opId }
    })
  }
  const shareUrl = useMemo(() => {
    if (!shareState.shared) return ''
    if (shareState.path && typeof location !== 'undefined') return `${location.origin}${shareState.path}`
    return shareState.url ?? ''
  }, [shareState])
  const videoDownload = useMemo(() => {
    if (!activeOpId) return null
    if (localVideo && localVideo.opId === activeOpId) return { url: localVideo.url, ext: localVideo.ext, isLocal: true }
    if (savedVideo && savedVideo.opId === activeOpId) return { url: savedVideo.url, ext: savedVideo.ext, isLocal: false }
    if (podcastState.videoUrl) {
      const ext = podcastState.videoContentType === 'video/webm' ? 'webm' as const : 'mp4' as const
      return { url: podcastState.videoUrl, ext, isLocal: false }
    }
    return null
  }, [activeOpId, localVideo, savedVideo, podcastState.videoUrl, podcastState.videoContentType])

  useEffect(() => () => {
    recAbortRef.current?.abort()
    clearTimeout(copyTimerRef.current)
  }, [])
  useEffect(() => {
    if (!localVideo) return
    const url = localVideo.url
    return () => { URL.revokeObjectURL(url) }
  }, [localVideo])

  // Load current share status whenever a ready podcast operation mounts or changes.
  useEffect(() => {
    shareOpRef.current = activeOpId
    if (!activeOpId) return
    let cancelled = false
    const path = `/books/${encodeURIComponent(bookId)}/podcast/share?target=${encodeURIComponent(target)}&op=${encodeURIComponent(activeOpId)}`
    void api<PodcastShareState>(path)
      .then((res) => { if (!cancelled && shareOpRef.current === activeOpId) updateShare(activeOpId, { state: res }) })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [bookId, target, activeOpId])

  // Close share popover when clicking outside it.
  useEffect(() => {
    if (!shareOpen || !activeOpId) return
    const onPointerDown = (e: PointerEvent) => {
      if (shareWrapRef.current && !shareWrapRef.current.contains(e.target as Node)) updateShare(activeOpId, { open: false })
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [shareOpen, activeOpId])

  const createShareLink = async (rotate = false) => {
    if (!activeOpId || shareBusy) return
    const opAtStart = activeOpId
    updateShare(opAtStart, { busy: true, error: '', copied: false })
    try {
      const res = await api<PodcastShareState>(`/books/${encodeURIComponent(bookId)}/podcast/share`, {
        method: 'POST',
        body: jsonBody({ target, ...(rotate ? { rotate: true } : {}) }),
      })
      if (shareOpRef.current === opAtStart) updateShare(opAtStart, { state: res })
    } catch {
      if (shareOpRef.current === opAtStart) updateShare(opAtStart, { error: t('无法生成分享链接，请稍后重试。') })
    } finally {
      if (shareOpRef.current === opAtStart) updateShare(opAtStart, { busy: false })
    }
  }

  const toggleSharePopover = () => {
    if (!activeOpId) return
    if (shareOpen) {
      updateShare(activeOpId, { open: false })
      return
    }
    updateShare(activeOpId, { open: true, error: '', copied: false })
    if (!shareState.shared) void createShareLink(false)
  }

  const copyShareUrl = async () => {
    if (!shareUrl || !activeOpId) return
    const opAtStart = activeOpId
    try {
      await navigator.clipboard.writeText(shareUrl)
      updateShare(opAtStart, { copied: true, error: '' })
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (shareOpRef.current === opAtStart) updateShare(opAtStart, { copied: false })
      }, 2000)
    } catch {
      shareInputRef.current?.select()
      updateShare(opAtStart, { error: t('复制失败，请手动选中链接复制。') })
    }
  }

  const revokeShareLink = async () => {
    if (!activeOpId || shareBusy) return
    const opAtStart = activeOpId
    updateShare(opAtStart, { busy: true, error: '' })
    try {
      await api<PodcastShareState>(
        `/books/${encodeURIComponent(bookId)}/podcast/share?target=${encodeURIComponent(target)}`,
        { method: 'DELETE' },
      )
      if (shareOpRef.current === opAtStart) {
        updateShare(opAtStart, { state: { shared: false }, copied: false, open: false })
      }
    } catch {
      if (shareOpRef.current === opAtStart) updateShare(opAtStart, { error: t('无法取消分享，请稍后重试。') })
    } finally {
      if (shareOpRef.current === opAtStart) updateShare(opAtStart, { busy: false })
    }
  }

  const startRecording = async () => {
    if (!activePodcast || !activeDeck || recProgress) return
    const abort = new AbortController()
    recAbortRef.current = abort
    setError('')
    setRecProgress({ phase: 'audio', pct: 2 })
    try {
      const { exportPodcastVideo } = await import('../podcast/recordVideo')
      const recorded = await exportPodcastVideo({
        bookId,
        target,
        podcast: activePodcast,
        deck: activeDeck,
        chapterTitle: title,
        headerBrand: `${'INFINITE · '}${t('章节幻灯片与播客')}`,
        eyebrow: t('章节精要'),
        podcastBadge: t('章节漫谈'),
        castLabel: activePodcast.language === 'en' ? 'Kayla · Owen' : t('咪仔 · 大一'),
        disclaimer: t('AI 整理，请结合原文阅读。'),
        signal: abort.signal,
        onProgress: setRecProgress,
      })
      const blobUrl = URL.createObjectURL(recorded.blob)
      setLocalVideo({ opId: activePodcast.operationId, url: blobUrl, ext: recorded.ext })
      if (recorded.savedVideoUrl) {
        setSavedVideo({ opId: activePodcast.operationId, url: recorded.savedVideoUrl, ext: recorded.ext })
      } else if (recorded.uploadFailed) {
        const mb = (recorded.sizeBytes / (1024 * 1024)).toFixed(1)
        const detail = recorded.uploadError ? ` (${mb} MB, ${recorded.uploadError})` : ` (${mb} MB)`
        setError(`${t('视频已生成但自动保存失败，仍可直接点击下载保存到本地。')}${detail}`)
      }
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : ''
        setError(
          msg === 'video_export_unsupported'
            ? t('当前浏览器暂不支持导出播客视频，请使用最新版 Chrome、Edge 或 Safari。')
            : t('录制未完成，请重试。'),
        )
      }
    } finally {
      if (recAbortRef.current === abort) recAbortRef.current = null
      setRecProgress(null)
    }
  }

  const downloadVideo = () => {
    if (!videoDownload) return
    const baseName = (title || activeDeck?.title || 'podcast').replace(/[\r\n"\\/:*?<>|]+/g, ' ').trim().slice(0, 80) || 'podcast'
    const a = document.createElement('a')
    if (videoDownload.isLocal) {
      a.href = videoDownload.url
      a.download = `${baseName}.${videoDownload.ext}`
    } else {
      const sep = videoDownload.url.includes('?') ? '&' : '?'
      a.href = `${videoDownload.url}${sep}download=1&name=${encodeURIComponent(baseName)}`
      a.download = `${baseName}.${videoDownload.ext}`
    }
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  const slideCount = activeDeck?.slides.length ?? 0
  const safePage = slideCount > 0 ? Math.min(page, slideCount - 1) : 0
  const slide = activeDeck?.slides[safePage]
  const theme = activeDeck?.theme ?? state.result?.theme ?? 'editorial'
  const activeFocusItem = autoSync && focus && focus.slideIndex === safePage ? focus.itemIndex : null
  const slideTitles = useMemo(() => activeDeck?.slides.map((s) => s.title) ?? [], [activeDeck])

  const selectPage = (index: number, fromUser: boolean) => {
    const clamped = Math.max(0, Math.min((slideCount || 1) - 1, index))
    setPage(clamped)
    if (fromUser && autoSync) {
      setSeekToSlide((prev) => ({ slideIndex: clamped, seq: (prev?.seq ?? 0) + 1 }))
    }
  }
  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null, el = dialog.current!, previousFullscreen = document.fullscreenElement
    scene?.suspendInteraction(true); el.showModal()
    const changed = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', changed); changed()
    return () => { document.removeEventListener('fullscreenchange', changed); if (document.fullscreenElement && document.fullscreenElement !== previousFullscreen) void document.exitFullscreen().catch(() => undefined); el.close(); scene?.suspendInteraction(false); previous?.focus({ preventScroll: true }) }
  }, [scene])
  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined
    const path = `/books/${encodeURIComponent(bookId)}/slides`
    const check = async (first: boolean) => {
      try {
        let next = await api<SlidesState>(`${path}?target=${encodeURIComponent(target)}`)
        if (cancelled) return
        if (first && (next.status === 'missing' || next.status === 'failed' && attempt.retry)) {
          const st = useReader.getState()
          if (st.billing?.mode === 'enforce' && !st.billing.canUseAi) {
            closeRef.current()
            st.openBilling({ tab: st.billing.plan === 'pro' ? 'topup' : 'plans', notice: t('Chapter slides require a Pro subscription or Credits.') })
            return
          }
          next = await start(path, target, attempt.retry)
        }
        if (cancelled) return
        setState(next); setError('')
        if (next.status === 'ready') { readyCallback.current(); void useReader.getState().refreshBilling() }
        if (next.status === 'failed' && next.errorCode === 'insufficient_credits') void useReader.getState().refreshBilling()
        if (next.status === 'running') timer = setTimeout(() => void check(false), 3000)
      } catch (e) { if (!cancelled) setError(e instanceof Error ? e.message : t('无法读取幻灯片，请稍后重试。')) }
    }
    void check(true)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [bookId, target, attempt])
  const isRecording = recProgress !== null
  useEffect(() => {
    if (!isRecording) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [isRecording])

  const requestClose = () => {
    if (shareOpen && activeOpId) { updateShare(activeOpId, { open: false }); return }
    if (isRecording && !window.confirm(t('视频正在录制中，关闭窗口将中断录制，确定关闭吗？'))) return
    onClose()
  }

  const move = (delta: number) => selectPage(safePage + delta, true)
  return <dialog ref={dialog} className={`slides-dialog theme-${theme}`} data-ui aria-labelledby="slides-title"
    onCancel={e => { e.preventDefault(); requestClose() }} onMouseDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape' && shareOpen && activeOpId) {
        e.preventDefault()
        updateShare(activeOpId, { open: false })
        return
      }
      if (!activeDeck || e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement).matches('input,textarea,select')) return
      if (e.key === ' ' && !(e.target as HTMLElement).matches('button,a')) {
        e.preventDefault()
        setPlayToggleSeq((n) => n + 1)
        return
      }
      if (['ArrowRight', 'PageDown', 'ArrowLeft', 'PageUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault()
        if (e.key === 'Home') selectPage(0, true)
        else if (e.key === 'End') selectPage(activeDeck.slides.length - 1, true)
        else move(e.key === 'ArrowRight' || e.key === 'PageDown' ? 1 : -1)
      }
    }}>
    <header className="slides-header"><div><span className="slides-brand">{'INFINITE · '}{t('章节幻灯片与播客')}</span><h2 id="slides-title">{title}</h2></div>
      <div className="slides-tools">
        {activePodcast && activeDeck && (
          <>
            {recProgress ? (
              <div className="slides-rec-status" role="status" aria-live="polite" title={t('录制中请勿关闭页面或浏览器')}>
                <span className="slides-rec-dot is-busy" aria-hidden="true" />
                <span>
                  {recProgress.phase === 'audio'
                    ? t('正在解析音频…')
                    : recProgress.phase === 'upload'
                      ? t('正在保存视频…')
                      : t('录制中 {0}%', recProgress.pct)}
                </span>
                <span className="slides-rec-hint">{t('请勿关闭页面')}</span>
                <button type="button" className="slides-rec-cancel" onClick={() => recAbortRef.current?.abort()}>
                  {t('取消')}
                </button>
              </div>
            ) : (
              <>
                {videoDownload && (
                  <button
                    type="button"
                    className="btn slides-dl-btn"
                    title={t('下载播客视频')}
                    onClick={downloadVideo}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M8 2.5v7.5m0 0-3-3m3 3 3-3M2.5 13h11" />
                    </svg>
                    <span>{t('下载')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn slides-rec-btn"
                  title={videoDownload ? t('重新录制播客视频') : t('录制播客视频')}
                  onClick={() => void startRecording()}
                >
                  <span className="slides-rec-dot" aria-hidden="true" />
                  <span>{videoDownload ? t('重录') : t('录制')}</span>
                </button>
              </>
            )}
            <div className="slides-share-wrap" ref={shareWrapRef}>
              <button
                type="button"
                className={`btn slides-share-btn${shareState.shared ? ' is-shared' : ''}`}
                aria-expanded={shareOpen}
                aria-haspopup="dialog"
                title={t('分享播客')}
                onClick={toggleSharePopover}
              >
                <Icon.share size={13} />
                <span>{shareState.shared ? t('已分享') : t('分享')}</span>
              </button>
              {shareOpen && (
                <div className="slides-share-popover" role="dialog" aria-label={t('分享播客')}>
                  <div className="slides-share-title">{t('分享链接')}</div>
                  {shareBusy && !shareState.shared ? (
                    <p className="slides-share-hint">{t('正在生成链接…')}</p>
                  ) : shareState.shared && shareUrl ? (
                    <>
                      <div className="slides-share-url-row">
                        <input
                          ref={shareInputRef}
                          type="text"
                          readOnly
                          value={shareUrl}
                          aria-label={t('分享链接')}
                          onFocus={(e) => e.currentTarget.select()}
                        />
                        <button type="button" className="btn slides-share-copy" onClick={() => void copyShareUrl()}>
                          {shareCopied ? t('已复制') : t('复制链接')}
                        </button>
                      </div>
                      <p className="slides-share-hint">{t('访客仅可查看与收听此章播客，无法访问书中其他内容。')}</p>
                      <p className="slides-share-hint">{t('重新生成播客后，现有分享链接将自动失效。')}</p>
                      <div className="slides-share-actions">
                        <button type="button" className="slides-share-revoke" disabled={shareBusy} onClick={() => void revokeShareLink()}>
                          {t('取消分享')}
                        </button>
                      </div>
                    </>
                  ) : shareState.shared ? (
                    <>
                      <p className="slides-share-hint">{t('当前密钥已变更，无法读取原链接；你可以重新生成链接或取消分享。')}</p>
                      <div className="slides-share-actions">
                        <button type="button" className="btn slides-share-copy" disabled={shareBusy} onClick={() => void createShareLink(true)}>
                          {t('重新生成链接')}
                        </button>
                        <button type="button" className="slides-share-revoke" disabled={shareBusy} onClick={() => void revokeShareLink()}>
                          {t('取消分享')}
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="slides-share-actions">
                      <button type="button" className="btn slides-share-copy" disabled={shareBusy} onClick={() => void createShareLink(false)}>
                        {t('重新生成链接')}
                      </button>
                    </div>
                  )}
                  {shareError && <p className="slides-share-error" role="alert">{shareError}</p>}
                </div>
              )}
            </div>
          </>
        )}
        {activeDeck && document.fullscreenEnabled && <button className="ib" aria-label={full ? t('退出全屏') : t('全屏演示')} title={full ? t('退出全屏') : t('全屏演示')} onClick={() => {
          const request = full ? document.exitFullscreen() : document.documentElement.requestFullscreen()
          void request.catch(() => setError(t('无法进入全屏，仍可在此窗口查看。')))
        }}><Icon.fit /></button>}
        <button className="ib" aria-label={t('关闭幻灯片')} title={t('关闭幻灯片')} onClick={requestClose}><Icon.close /></button>
      </div>
    </header>
    {state.result && activeDeck && slide ? <>
      <SlideStage
        slides={activeDeck.slides}
        page={safePage}
        activeFocusItem={activeFocusItem}
        onSelectPage={(i) => selectPage(i, true)}
      />
      <PodcastPlayer
        bookId={bookId}
        target={target}
        slideCount={activeDeck.slides.length}
        slideTitles={slideTitles}
        autoSync={autoSync}
        onToggleAutoSync={() => setAutoSync((v) => !v)}
        onSyncSlide={(idx) => selectPage(idx, false)}
        onDeckReady={(deck) => {
          setPodcastDeck(deck)
          if (deck) setPage(0)
        }}
        onFocusChange={setFocus}
        onStateChange={setPodcastState}
        seekToSlide={seekToSlide}
        playToggleSeq={playToggleSeq}
      />
      <footer className="slides-footer"><span className="slides-saved">{t('已保存 · 再次打开无需生成')}</span>
        <div className="slides-paging"><button className="ib" aria-label={t('上一张幻灯片')} disabled={safePage === 0} onClick={() => move(-1)}><Icon.left /></button>
          <span aria-live="polite">{safePage + 1} / {activeDeck.slides.length}</span>
          <button className="ib" aria-label={t('下一张幻灯片')} disabled={safePage === activeDeck.slides.length - 1} onClick={() => move(1)}><Icon.right /></button></div>
        <span className="slides-disclaimer">{t('AI 整理，请结合原文阅读。')}</span></footer>
      {error && <p className="slides-alert" role="alert">{error}</p>}
    </> : <div className="slides-status" role="status"><Icon.slides size={36} />
      <h3>{state.status === 'running' && !error ? t('正在将这一章整理为幻灯片…') : t('幻灯片暂未就绪')}</h3>
      {state.status === 'running' && !error && <><p>{t('根据章节内容生成 1–10 页，完成后自动保存。可以关闭窗口，稍后回来查看。')}</p>
        {!!state.total && <><progress value={state.completed ?? 0} max={state.total} /><small>{t('已完成 {0} / {1} 个步骤', state.completed ?? 0, state.total)}</small></>}</>}
      {error && <p role="alert">{error}</p>}
      {state.status === 'failed' && <p>{state.errorCode === 'slides_not_chapter' ? t('此目录项不是章，暂不提供幻灯片。') : state.errorCode === 'insufficient_credits' ? t('Credits balance is insufficient. Please subscribe or purchase a credit pack.') : t('生成未完成。已完成的步骤会保留，手动重试可能产生新的费用。')}</p>}
      {state.status === 'interrupted' && <p>{t('生成状态待确认，为避免重复生成，请稍后检查保存状态。')}</p>}
      {(error || state.status === 'interrupted') && <button className="btn" onClick={() => { setError(''); setAttempt(a => ({ n: a.n + 1, retry: false })) }}>{t('检查保存状态')}</button>}
      {state.status === 'failed' && state.errorCode !== 'slides_not_chapter' && <button className="btn" onClick={() => { setError(''); setState({ status: 'running' }); setAttempt(a => ({ n: a.n + 1, retry: true })) }}>{t('重试未完成的步骤')}</button>}
    </div>}
  </dialog>
}
