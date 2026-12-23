import { useEffect, useRef, useState } from 'react'
import type { PodcastState } from '../../../shared/podcast'
import type { SlidesResult } from '../../../shared/slides'
import { api, jsonBody } from '../api/http'
import { t } from '../i18n'
import { useReader } from '../store/useReader'
import { PodcastDockView } from './PodcastDockView'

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
  const onDeckReadyRef = useRef(onDeckReady)
  const onFocusChangeRef = useRef(onFocusChange)
  const onStateChangeRef = useRef(onStateChange)

  useEffect(() => { onDeckReadyRef.current = onDeckReady }, [onDeckReady])
  useEffect(() => { onFocusChangeRef.current = onFocusChange }, [onFocusChange])
  useEffect(() => { onStateChangeRef.current = onStateChange }, [onStateChange])

  const [state, setState] = useState<PodcastState>({ status: 'running' })
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState({ n: 0, retry: false, regenerate: false })
  const [creditBlocked, setCreditBlocked] = useState(false)

  const result = state.result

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

  if (state.enabled === false && state.status !== 'ready') return null

  const triggerRegenerate = () => {
    const msg = result?.version === 2
      ? t('确定重新生成这一章的漫谈与配套幻灯片吗？将按实际字数重新计费。')
      : t('升级为新版音画一体漫谈（约 4–5 分钟，含开篇综述与卡片高亮，约 160 Credits）？')
    if (!window.confirm(msg)) return
    setError('')
    setState({ status: 'running', stage: 'draft' })
    onStateChangeRef.current?.({ status: 'running', stage: 'draft' })
    setAttempt((a) => ({ n: a.n + 1, retry: false, regenerate: true }))
  }

  if (result) {
    return (
      <PodcastDockView
        key={result.operationId}
        podcast={result}
        audioKey={result.operationId}
        slideCount={slideCount}
        slideTitles={slideTitles}
        autoSync={autoSync}
        onToggleAutoSync={onToggleAutoSync}
        onSyncSlide={onSyncSlide}
        onFocusChange={onFocusChange}
        seekToSlide={seekToSlide}
        playToggleSeq={playToggleSeq}
        onRegenerate={state.enabled !== false ? triggerRegenerate : undefined}
        regenerateLabel={result.version === 2 ? t('重生成') : t('升级新版')}
        regenerateTitle={result.version === 2 ? t('重新生成漫谈与配套幻灯片') : t('升级为新版 4–5 分钟音画一体漫谈')}
      />
    )
  }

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
    </div>
  )
}
