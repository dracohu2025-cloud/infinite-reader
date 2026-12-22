import { useEffect, useMemo, useRef, useState } from 'react'
import type { PodcastState, PodcastTurn } from '../../../shared/podcast'
import type { SlidesResult } from '../../../shared/slides'
import { api, jsonBody } from '../api/http'
import { t } from '../i18n'
import { useReader } from '../store/useReader'

const SPEEDS = [1, 1.25, 1.5, 2] as const
const pendingStarts = new Map<string, Promise<PodcastState>>()

function startPodcast(path: string, target: string, retry: boolean, regenerate = false) {
  const key = `${path}:${target}`
  const existing = pendingStarts.get(key)
  if (existing && !regenerate) return existing
  const req = api<PodcastState>(path, { method: 'POST', body: jsonBody({ target, retry, regenerate }) })
  pendingStarts.set(key, req)
  void req.finally(() => pendingStarts.delete(key)).catch(() => undefined)
  return req
}

function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

function findTurnIndex(turns: PodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    const boundary = next ? (next.cueAtMs ?? next.startMs) : Number.POSITIVE_INFINITY
    if (currentMs < boundary) return i
  }
  return turns.length - 1
}

function findCaptionIndex(turns: PodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    if (currentMs < (next ? next.startMs : Number.POSITIVE_INFINITY)) return i
  }
  return turns.length - 1
}

export function PodcastPlayer({
  bookId,
  target,
  slideCount,
  slideTitles,
  autoSync,
  onToggleAutoSync,
  onSyncSlide,
  onDeckReady,
  onFocusChange,
  onStateChange,
  seekToSlide,
  playToggleSeq,
}: {
  bookId: string
  target: string
  slideCount: number
  slideTitles: string[]
  autoSync: boolean
  onToggleAutoSync: () => void
  onSyncSlide: (slideIndex: number) => void
  onDeckReady: (deck: SlidesResult | null) => void
  onFocusChange: (focus: { slideIndex: number; itemIndex: number } | null) => void
  onStateChange?: (state: PodcastState) => void
  seekToSlide: { slideIndex: number; seq: number } | null
  playToggleSeq: number
}) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const activeLineRef = useRef<HTMLButtonElement>(null)
  const autoSyncRef = useRef(autoSync)
  const onSyncSlideRef = useRef(onSyncSlide)
  const onDeckReadyRef = useRef(onDeckReady)
  const onFocusChangeRef = useRef(onFocusChange)
  const onStateChangeRef = useRef(onStateChange)
  const lastSyncedSlideRef = useRef<number>(-1)
  const lastFocusKeyRef = useRef<string>('')

  useEffect(() => { autoSyncRef.current = autoSync }, [autoSync])
  useEffect(() => { onSyncSlideRef.current = onSyncSlide }, [onSyncSlide])
  useEffect(() => { onDeckReadyRef.current = onDeckReady }, [onDeckReady])
  useEffect(() => { onFocusChangeRef.current = onFocusChange }, [onFocusChange])
  useEffect(() => { onStateChangeRef.current = onStateChange }, [onStateChange])

  const [state, setState] = useState<PodcastState>({ status: 'running' })
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState({ n: 0, retry: false, regenerate: false })
  const [playing, setPlaying] = useState(false)
  const [currentMs, setCurrentMs] = useState(0)
  const [speedIdx, setSpeedIdx] = useState(0)
  const [showTranscript, setShowTranscript] = useState(true)
  const [creditBlocked, setCreditBlocked] = useState(false)

  const result = state.result
  const turns = useMemo(() => result?.turns ?? [], [result])
  const durationMs = result?.durationMs ?? 0
  const speed = SPEEDS[speedIdx] ?? 1
  const activeCaptionIdx = useMemo(() => findCaptionIndex(turns, currentMs), [turns, currentMs])
  const activeTurn = activeCaptionIdx >= 0 ? turns[activeCaptionIdx] : null

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const path = `/books/${encodeURIComponent(bookId)}/podcast`

    const check = async (first: boolean) => {
      try {
        let next: PodcastState
        if (first && attempt.regenerate) {
          const st = useReader.getState()
          if (st.billing?.mode === 'enforce' && !st.billing.canUseAi) {
            setCreditBlocked(true)
            return
          }
          setCreditBlocked(false)
          onDeckReadyRef.current(null)
          onFocusChangeRef.current(null)
          next = await startPodcast(path, target, false, true)
        } else {
          next = await api<PodcastState>(`${path}?target=${encodeURIComponent(target)}`)
          if (cancelled) return
          if (next.enabled === false && next.status === 'missing') {
            setState(next)
            return
          }
          if (first && (next.status === 'missing' || (next.status === 'failed' && attempt.retry))) {
            const st = useReader.getState()
            if (st.billing?.mode === 'enforce' && !st.billing.canUseAi) {
              setCreditBlocked(true)
              setState({ status: 'missing', enabled: next.enabled })
              return
            }
            setCreditBlocked(false)
            next = await startPodcast(path, target, attempt.retry, false)
          }
        }
        if (cancelled) return
        setState(next)
        onStateChangeRef.current?.(next)
        setError('')
        if (next.status === 'ready') {
          onDeckReadyRef.current(next.result?.deck ?? null)
          void useReader.getState().refreshBilling()
        }
        if (next.status === 'failed' && next.errorCode === 'insufficient_credits') void useReader.getState().refreshBilling()
        if (next.status === 'running') timer = setTimeout(() => void check(false), 3000)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : t('暂无法读取播客状态。'))
      }
    }
    void check(true)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [bookId, target, attempt])

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed
  }, [speed])

  // Sync audio when user clicks a slide in the outline while autoSync is active.
  useEffect(() => {
    if (!seekToSlide || !turns.length || !audioRef.current) return
    const match = turns.find((item) => item.slideIndex === seekToSlide.slideIndex)
    if (!match) return
    lastSyncedSlideRef.current = seekToSlide.slideIndex
    const targetSec = (match.cueAtMs ?? match.startMs) / 1000
    if (Math.abs(audioRef.current.currentTime - targetSec) > 0.35) {
      audioRef.current.currentTime = targetSec
      setCurrentMs(match.cueAtMs ?? match.startMs)
    }
  }, [seekToSlide, turns])

  // Space-bar toggle delegated from SlidesDialog.
  useEffect(() => {
    if (!playToggleSeq || !audioRef.current || !result) return
    const el = audioRef.current
    if (el.paused) void el.play().catch(() => undefined)
    else el.pause()
  }, [playToggleSeq, result])

  // Keep the active transcript line visible inside the scrollable drawer.
  useEffect(() => {
    if (showTranscript && activeLineRef.current) {
      activeLineRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [activeCaptionIdx, showTranscript])

  const emitFocus = (turn: PodcastTurn | undefined) => {
    if (!turn || typeof turn.focusItem !== 'number') {
      if (lastFocusKeyRef.current !== '') {
        lastFocusKeyRef.current = ''
        onFocusChangeRef.current(null)
      }
      return
    }
    const key = `${turn.slideIndex}:${turn.focusItem}`
    if (key !== lastFocusKeyRef.current) {
      lastFocusKeyRef.current = key
      onFocusChangeRef.current({ slideIndex: turn.slideIndex, itemIndex: turn.focusItem })
    }
  }

  const slideMarkers = useMemo(() => {
    if (!durationMs || !turns.length) return []
    const seen = new Set<number>()
    const out: { slideIndex: number; pct: number; title: string }[] = []
    for (const turn of turns) {
      if (turn.slideIndex > 0 && !seen.has(turn.slideIndex)) {
        seen.add(turn.slideIndex)
        const cue = turn.cueAtMs ?? turn.startMs
        out.push({
          slideIndex: turn.slideIndex,
          pct: Math.min(99, Math.max(1, (cue / durationMs) * 100)),
          title: slideTitles[turn.slideIndex] ?? t('第 {0} 页', turn.slideIndex + 1),
        })
      }
    }
    return out
  }, [turns, durationMs, slideTitles])

  if (state.enabled === false && state.status !== 'ready') return null

  const togglePlay = () => {
    const el = audioRef.current
    if (!el) return
    if (el.paused) void el.play().catch(() => undefined)
    else el.pause()
  }

  const seekMs = (ms: number, slideIndex?: number) => {
    const el = audioRef.current
    const clamped = Math.max(0, Math.min(durationMs, ms))
    if (el) el.currentTime = clamped / 1000
    setCurrentMs(clamped)
    const capIdx = findCaptionIndex(turns, clamped)
    emitFocus(capIdx >= 0 ? turns[capIdx] : undefined)
    if (typeof slideIndex === 'number') {
      lastSyncedSlideRef.current = slideIndex
      onSyncSlideRef.current(slideIndex)
    }
  }

  const triggerRegenerate = () => {
    const msg = result?.version === 2
      ? t('确定重新生成这一章的漫谈与配套幻灯片吗？将按实际字数重新计费。')
      : t('升级为新版音画一体漫谈（约 4–5 分钟，含开篇综述与卡片高亮，约 80 Credits）？')
    if (!window.confirm(msg)) return
    setPlaying(false)
    setCurrentMs(0)
    lastSyncedSlideRef.current = -1
    lastFocusKeyRef.current = ''
    setError('')
    setState({ status: 'running', stage: 'draft' })
    onStateChangeRef.current?.({ status: 'running', stage: 'draft' })
    setAttempt((a) => ({ n: a.n + 1, retry: false, regenerate: true }))
  }

  const castLabel = result?.language === 'en' ? 'Kayla · Owen' : t('咪仔 · 大一')
  const runningLabel = state.stage === 'audio' && state.total
    ? t('正在合成语音（已完成 {0}/{1} 句）…', state.completed ?? 0, state.total)
    : state.stage === 'polish'
      ? t('正在打磨脚本节奏与细节…')
      : state.stage === 'deck'
        ? t('正在生成 1:1 配套主题幻灯片…')
        : state.total
          ? t('正在合成语音（已完成 {0}/{1} 句）…', state.completed ?? 0, state.total)
          : t('正在通读本章并撰写深度漫谈脚本…')

  return (
    <div className="podcast-dock" data-ui>
      {result && showTranscript && (
        <div className="podcast-transcript" role="region" aria-label={t('播客字幕')}>
          {turns.map((turn, idx) => (
            <button
              key={idx}
              ref={idx === activeCaptionIdx ? activeLineRef : undefined}
              type="button"
              className={`podcast-line${idx === activeCaptionIdx ? ' is-active' : ''}`}
              onClick={() => seekMs(turn.startMs, turn.slideIndex)}
            >
              <span className={`podcast-speaker is-${turn.speaker}`}>{turn.speakerName}</span>
              <span className="podcast-line-text">{turn.text}</span>
              <span className="podcast-line-meta">
                <span>P{Math.min(slideCount, turn.slideIndex + 1)}</span>
                <span>{formatClock(turn.startMs)}</span>
              </span>
            </button>
          ))}
        </div>
      )}

      {result ? (
        <div className="podcast-bar">
          <audio
            ref={audioRef}
            key={result.operationId}
            src={result.audioUrl}
            preload="metadata"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              setPlaying(false)
              setCurrentMs(durationMs)
              emitFocus(undefined)
            }}
            onTimeUpdate={(e) => {
              const ms = e.currentTarget.currentTime * 1000
              setCurrentMs(ms)
              const cueIdx = findTurnIndex(turns, ms)
              const cueTurn = cueIdx >= 0 ? turns[cueIdx] : undefined
              if (autoSyncRef.current && cueTurn && cueTurn.slideIndex !== lastSyncedSlideRef.current) {
                lastSyncedSlideRef.current = cueTurn.slideIndex
                onSyncSlideRef.current(cueTurn.slideIndex)
              }
              const capIdx = findCaptionIndex(turns, ms)
              emitFocus(autoSyncRef.current && capIdx >= 0 ? turns[capIdx] : undefined)
            }}
          />
          <button
            type="button"
            className="podcast-play-btn"
            aria-label={playing ? t('暂停播客') : t('播放播客')}
            onClick={togglePlay}
          >
            {playing ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="3.5" y="2.5" width="3" height="11" rx="0.8" />
                <rect x="9.5" y="2.5" width="3" height="11" rx="0.8" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.5 2.5 13 8l-8.5 5.5V2.5Z" />
              </svg>
            )}
          </button>

          <div className="podcast-info">
            <div className="podcast-label-row">
              <span className="podcast-badge">{t('章节漫谈')}</span>
              <span className="podcast-cast">{castLabel}</span>
              {activeTurn && !showTranscript && (
                <span className="podcast-live-caption" title={activeTurn.text}>
                  <b>{activeTurn.speakerName}：</b>{activeTurn.text}
                </span>
              )}
            </div>
            <div className="podcast-scrub-wrap">
              <div className="podcast-track-box">
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, durationMs)}
                  value={Math.min(currentMs, durationMs)}
                  aria-label={t('播客进度')}
                  onChange={(e) => {
                    const nextMs = Number(e.target.value)
                    const cueIdx = findTurnIndex(turns, nextMs)
                    const cueTurn = cueIdx >= 0 ? turns[cueIdx] : undefined
                    seekMs(nextMs, autoSync && cueTurn ? cueTurn.slideIndex : undefined)
                  }}
                />
                {slideMarkers.map((m) => (
                  <span
                    key={m.slideIndex}
                    className="podcast-marker"
                    style={{ left: `${m.pct}%` }}
                    title={m.title}
                    aria-hidden="true"
                  />
                ))}
              </div>
              <span className="podcast-time">
                {formatClock(currentMs)} / {formatClock(durationMs)}
              </span>
            </div>
          </div>

          <div className="podcast-controls">
            <button
              type="button"
              className="podcast-chip"
              title={t('切换倍速')}
              onClick={() => setSpeedIdx((i) => (i + 1) % SPEEDS.length)}
            >
              {speed}x
            </button>
            <button
              type="button"
              className={`podcast-chip${autoSync ? ' is-on' : ''}`}
              aria-pressed={autoSync}
              onClick={() => {
                if (autoSync) emitFocus(undefined)
                onToggleAutoSync()
              }}
            >
              {t('自动翻页')}
            </button>
            <button
              type="button"
              className={`podcast-chip${showTranscript ? ' is-on' : ''}`}
              aria-pressed={showTranscript}
              onClick={() => setShowTranscript((v) => !v)}
            >
              {t('字幕')}
            </button>
            {state.enabled !== false && (
              <button
                type="button"
                className="podcast-chip"
                title={result.version === 2 ? t('重新生成漫谈与配套幻灯片') : t('升级为新版 4–5 分钟音画一体漫谈')}
                onClick={triggerRegenerate}
              >
                {result.version === 2 ? t('重生成') : t('升级新版')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="podcast-bar is-status" role="status" aria-live="polite">
          <span className={`podcast-dot${state.status === 'running' && !error && !creditBlocked ? ' is-busy' : ''}`} aria-hidden="true" />
          <span className="podcast-status-text">
            {creditBlocked
              ? t('余额不足，暂未生成章节漫谈（幻灯片可正常查看）。')
              : error
                ? error
                : state.status === 'running'
                  ? runningLabel
                  : state.status === 'interrupted'
                    ? t('播客生成状态待确认。')
                    : state.errorCode === 'podcast_tts_content_policy' || state.errorCode === 'podcast_tts_http_422'
                      ? t('部分台词触发语音内容审核，自动改写后仍未通过，请重试。')
                      : t('播客暂未就绪，幻灯片仍可正常浏览。')}
          </span>
          {(error || state.status === 'interrupted') && (
            <button type="button" className="podcast-chip" onClick={() => { setError(''); setAttempt((a) => ({ n: a.n + 1, retry: false, regenerate: false })) }}>
              {t('检查状态')}
            </button>
          )}
          {state.status === 'failed' && !creditBlocked && (
            <button type="button" className="podcast-chip" onClick={() => { setError(''); setState({ status: 'running', stage: 'draft' }); setAttempt((a) => ({ n: a.n + 1, retry: true, regenerate: false })) }}>
              {t('重试播客')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
