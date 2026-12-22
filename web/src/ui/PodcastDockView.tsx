import { useEffect, useMemo, useRef, useState } from 'react'
import type { SharedPodcastTurn } from '../../../shared/podcast'
import { t } from '../i18n'

const SPEEDS = [1, 1.25, 1.5, 2] as const

export interface PlayablePodcast {
  language: 'zh' | 'en'
  durationMs: number
  turns: SharedPodcastTurn[]
  audioUrl: string
}

function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

function findTurnIndex(turns: SharedPodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    const boundary = next ? (next.cueAtMs ?? next.startMs) : Number.POSITIVE_INFINITY
    if (currentMs < boundary) return i
  }
  return turns.length - 1
}

function findCaptionIndex(turns: SharedPodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    if (currentMs < (next ? next.startMs : Number.POSITIVE_INFINITY)) return i
  }
  return turns.length - 1
}

/**
 * Pure presentational podcast transcript drawer and playback bar.
 * Has zero store, auth, or API dependencies so it can power both SlidesDialog and /s/:token.
 */
export function PodcastDockView({
  podcast,
  audioKey,
  slideCount,
  slideTitles,
  autoSync,
  onToggleAutoSync,
  onSyncSlide,
  onFocusChange,
  seekToSlide,
  playToggleSeq,
  onRegenerate,
  regenerateLabel,
  regenerateTitle,
}: {
  podcast: PlayablePodcast
  audioKey: string
  slideCount: number
  slideTitles: string[]
  autoSync: boolean
  onToggleAutoSync: () => void
  onSyncSlide: (slideIndex: number) => void
  onFocusChange: (focus: { slideIndex: number; itemIndex: number } | null) => void
  seekToSlide: { slideIndex: number; seq: number } | null
  playToggleSeq: number
  onRegenerate?: () => void
  regenerateLabel?: string
  regenerateTitle?: string
}) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const activeLineRef = useRef<HTMLButtonElement>(null)
  const autoSyncRef = useRef(autoSync)
  const onSyncSlideRef = useRef(onSyncSlide)
  const onFocusChangeRef = useRef(onFocusChange)
  const lastSyncedSlideRef = useRef<number>(-1)
  const lastFocusKeyRef = useRef<string>('')

  useEffect(() => { autoSyncRef.current = autoSync }, [autoSync])
  useEffect(() => { onSyncSlideRef.current = onSyncSlide }, [onSyncSlide])
  useEffect(() => { onFocusChangeRef.current = onFocusChange }, [onFocusChange])

  const [playing, setPlaying] = useState(false)
  const [currentMs, setCurrentMs] = useState(0)
  const [speedIdx, setSpeedIdx] = useState(0)
  const [showTranscript, setShowTranscript] = useState(true)

  const turns = podcast.turns
  const durationMs = podcast.durationMs
  const speed = SPEEDS[speedIdx] ?? 1
  const activeCaptionIdx = useMemo(() => findCaptionIndex(turns, currentMs), [turns, currentMs])
  const activeTurn = activeCaptionIdx >= 0 ? turns[activeCaptionIdx] : null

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

  // Space-bar toggle delegated from host dialog/page.
  useEffect(() => {
    if (!playToggleSeq || !audioRef.current) return
    const el = audioRef.current
    if (el.paused) void el.play().catch(() => undefined)
    else el.pause()
  }, [playToggleSeq])

  // Keep the active transcript line visible inside the scrollable drawer.
  useEffect(() => {
    if (showTranscript && activeLineRef.current) {
      activeLineRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [activeCaptionIdx, showTranscript])

  const emitFocus = (turn: SharedPodcastTurn | undefined) => {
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
    emitFocus(autoSyncRef.current && capIdx >= 0 ? turns[capIdx] : undefined)
    if (typeof slideIndex === 'number') {
      lastSyncedSlideRef.current = slideIndex
      onSyncSlideRef.current(slideIndex)
    }
  }

  const castLabel = podcast.language === 'en' ? 'Kayla · Owen' : t('咪仔 · 大一')

  return (
    <div className="podcast-dock" data-ui>
      {showTranscript && (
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

      <div className="podcast-bar">
        <audio
          ref={audioRef}
          key={audioKey}
          src={podcast.audioUrl}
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
          {onRegenerate && regenerateLabel && (
            <button
              type="button"
              className="podcast-chip"
              title={regenerateTitle}
              onClick={onRegenerate}
            >
              {regenerateLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
