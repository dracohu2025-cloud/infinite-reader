import { useEffect, useMemo, useRef, useState } from 'react'
import type { PodcastState, PodcastTurn } from '../../../shared/podcast'
import { api, jsonBody } from '../api/http'
import { t } from '../i18n'
import { useReader } from '../store/useReader'

const SPEEDS = [1, 1.25, 1.5, 2] as const
const pendingStarts = new Map<string, Promise<PodcastState>>()

function startPodcast(path: string, target: string, retry: boolean) {
  const key = `${path}:${target}`
  const existing = pendingStarts.get(key)
  if (existing) return existing
  const req = api<PodcastState>(path, { method: 'POST', body: jsonBody({ target, retry }) })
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
    if (currentMs < turns[i]!.endMs) return i
  }
  return turns.length - 1
}

export function PodcastPlayer({
  bookId,
  target,
  slideCount,
  autoSync,
  onToggleAutoSync,
  onSyncSlide,
  seekToSlide,
  playToggleSeq,
}: {
  bookId: string
  target: string
  slideCount: number
  autoSync: boolean
  onToggleAutoSync: () => void
  onSyncSlide: (slideIndex: number) => void
  seekToSlide: { slideIndex: number; seq: number } | null
  playToggleSeq: number
}) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const activeLineRef = useRef<HTMLButtonElement>(null)
  const autoSyncRef = useRef(autoSync)
  const onSyncSlideRef = useRef(onSyncSlide)
  const lastSyncedSlideRef = useRef<number>(-1)

  useEffect(() => { autoSyncRef.current = autoSync }, [autoSync])
  useEffect(() => { onSyncSlideRef.current = onSyncSlide }, [onSyncSlide])

  const [state, setState] = useState<PodcastState>({ status: 'running' })
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState({ n: 0, retry: false })
  const [playing, setPlaying] = useState(false)
  const [currentMs, setCurrentMs] = useState(0)
  const [speedIdx, setSpeedIdx] = useState(0)
  const [showTranscript, setShowTranscript] = useState(false)
  const [creditBlocked, setCreditBlocked] = useState(false)

  const result = state.result
  const turns = useMemo(() => result?.turns ?? [], [result])
  const durationMs = result?.durationMs ?? 0
  const speed = SPEEDS[speedIdx] ?? 1
  const activeTurnIdx = useMemo(() => findTurnIndex(turns, currentMs), [turns, currentMs])
  const activeTurn = activeTurnIdx >= 0 ? turns[activeTurnIdx] : null

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const path = `/books/${encodeURIComponent(bookId)}/podcast`

    const check = async (first: boolean) => {
      try {
        let next = await api<PodcastState>(`${path}?target=${encodeURIComponent(target)}`)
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
          next = await startPodcast(path, target, attempt.retry)
        }
        if (cancelled) return
        setState(next)
        setError('')
        if (next.status === 'ready') void useReader.getState().refreshBilling()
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

  // Sync slide when user clicks a slide in the outline while autoSync is active.
  useEffect(() => {
    if (!seekToSlide || !turns.length || !audioRef.current) return
    const match = turns.find((item) => item.slideIndex === seekToSlide.slideIndex)
    if (!match) return
    lastSyncedSlideRef.current = seekToSlide.slideIndex
    const targetSec = match.startMs / 1000
    if (Math.abs(audioRef.current.currentTime - targetSec) > 0.35) {
      audioRef.current.currentTime = targetSec
      setCurrentMs(match.startMs)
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
  }, [activeTurnIdx, showTranscript])

  const slideMarkers = useMemo(() => {
    if (!durationMs || !turns.length) return []
    const seen = new Set<number>()
    const out: { slideIndex: number; pct: number }[] = []
    for (const turn of turns) {
      if (turn.slideIndex > 0 && !seen.has(turn.slideIndex)) {
        seen.add(turn.slideIndex)
        out.push({ slideIndex: turn.slideIndex, pct: Math.min(99, Math.max(1, (turn.startMs / durationMs) * 100)) })
      }
    }
    return out
  }, [turns, durationMs])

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
    if (typeof slideIndex === 'number') {
      lastSyncedSlideRef.current = slideIndex
      onSyncSlideRef.current(slideIndex)
    }
  }

  const castLabel = result?.language === 'en' ? 'Kayla · Owen' : t('咪仔 · 大一')

  return (
    <div className="podcast-dock" data-ui>
      {result && showTranscript && (
        <div className="podcast-transcript" role="region" aria-label={t('播客字幕')}>
          {turns.map((turn, idx) => (
            <button
              key={idx}
              ref={idx === activeTurnIdx ? activeLineRef : undefined}
              type="button"
              className={`podcast-line${idx === activeTurnIdx ? ' is-active' : ''}`}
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
            src={result.audioUrl}
            preload="metadata"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => { setPlaying(false); setCurrentMs(durationMs) }}
            onTimeUpdate={(e) => {
              const ms = e.currentTarget.currentTime * 1000
              setCurrentMs(ms)
              const idx = findTurnIndex(turns, ms)
              const turn = idx >= 0 ? turns[idx] : undefined
              if (autoSyncRef.current && turn && turn.slideIndex !== lastSyncedSlideRef.current) {
                lastSyncedSlideRef.current = turn.slideIndex
                onSyncSlideRef.current(turn.slideIndex)
              }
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
              <span className="podcast-badge">{t('3 分钟播客')}</span>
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
                    const idx = findTurnIndex(turns, nextMs)
                    const turn = idx >= 0 ? turns[idx] : undefined
                    seekMs(nextMs, autoSync && turn ? turn.slideIndex : undefined)
                  }}
                />
                {slideMarkers.map((m) => (
                  <span
                    key={m.slideIndex}
                    className="podcast-marker"
                    style={{ left: `${m.pct}%` }}
                    title={t('第 {0} 页', m.slideIndex + 1)}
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
              onClick={onToggleAutoSync}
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
          </div>
        </div>
      ) : (
        <div className="podcast-bar is-status" role="status" aria-live="polite">
          <span className={`podcast-dot${state.status === 'running' && !error && !creditBlocked ? ' is-busy' : ''}`} aria-hidden="true" />
          <span className="podcast-status-text">
            {creditBlocked
              ? t('余额不足，暂未生成 3 分钟播客（幻灯片可正常查看）。')
              : error
                ? error
                : state.status === 'running'
                  ? state.total
                    ? t('正在生成 3 分钟播客（已完成 {0}/{1} 句）…', state.completed ?? 0, state.total)
                    : t('正在撰写 3 分钟轻松双人播客脚本…')
                  : state.status === 'interrupted'
                    ? t('播客生成状态待确认。')
                    : t('播客暂未就绪，幻灯片仍可正常浏览。')}
          </span>
          {(error || state.status === 'interrupted') && (
            <button type="button" className="podcast-chip" onClick={() => { setError(''); setAttempt((a) => ({ n: a.n + 1, retry: false })) }}>
              {t('检查状态')}
            </button>
          )}
          {state.status === 'failed' && !creditBlocked && (
            <button type="button" className="podcast-chip" onClick={() => { setError(''); setState({ status: 'running' }); setAttempt((a) => ({ n: a.n + 1, retry: true })) }}>
              {t('重试播客')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
