import {
  READING_STATS_FLUSH_MS,
  READING_STATS_IDLE_MS,
  localDayKey,
} from '../../../shared/readingStats.ts'

export interface TrackerDocumentLike {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface TrackerTargetLike {
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void
  removeEventListener(type: string, listener: () => void, options?: EventListenerOptions): void
}

export interface ReadingStatsFlushItem {
  bookId: string
  bookTitle: string
  day: string
  seconds: number
  isLocal: boolean
  userId: string | null
  keepalive: boolean
}

export interface ReadingStatsSession {
  active: boolean
  bookId: string | null
  bookTitle: string
  isLocal: boolean
  userId: string | null
}

export interface ReadingStatsTrackerEnv {
  document?: TrackerDocumentLike | null
  target?: TrackerTargetLike | null
  now?: () => number
  dayKey?: (ts: number) => string
  setInterval?: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void
  onFlush: (item: ReadingStatsFlushItem) => void
  idleMs?: number
  flushMs?: number
  tickMs?: number
}

export interface ReadingStatsTracker {
  update(next: ReadingStatsSession): void
  markActivity(): void
  flush(keepalive?: boolean): void
  destroy(): void
}

const ACTIVITY_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'wheel', 'scroll'] as const
const DEFAULT_TICK_MS = 1_000
const MAX_STEP_MS = 2_000

/**
 * Pure active-reading-time tracker for page reading only.
 * Counts elapsed foreground time only while visible and recently interacted with (<= 2 min idle).
 * Podcast playback does not trigger markActivity(), keeping background audio out of reading totals.
 */
export function createReadingStatsTracker(env: ReadingStatsTrackerEnv): ReadingStatsTracker {
  const doc = env.document !== undefined ? env.document : typeof document !== 'undefined' ? document : null
  const target = env.target !== undefined ? env.target : typeof window !== 'undefined' ? window : null
  const now = env.now ?? (() => Date.now())
  const dayKey = env.dayKey ?? ((ts: number) => localDayKey(ts))
  const setTimer = env.setInterval ?? ((cb, ms) => globalThis.setInterval(cb, ms))
  const clearTimer = env.clearInterval ?? ((id) => globalThis.clearInterval(id))
  const idleMs = env.idleMs ?? READING_STATS_IDLE_MS
  const flushMs = env.flushMs ?? READING_STATS_FLUSH_MS
  const tickMs = env.tickMs ?? DEFAULT_TICK_MS

  let disposed = false
  let session: ReadingStatsSession = { active: false, bookId: null, bookTitle: '', isLocal: true, userId: null }
  let timer: ReturnType<typeof globalThis.setInterval> | null = null
  let listenersAttached = false
  let lastTickAt = 0
  let lastActivityAt = 0
  let pendingMs = 0
  let pendingDay: string | null = null

  const isVisible = () => (doc ? doc.visibilityState === 'visible' : true)
  const isCounting = () => !disposed && session.active && Boolean(session.bookId) && isVisible()

  const emitPending = (keepalive = false) => {
    const wholeSeconds = Math.floor(pendingMs / 1000)
    if (wholeSeconds <= 0 || !session.bookId || !pendingDay) return
    pendingMs -= wholeSeconds * 1000
    const day = pendingDay
    if (pendingMs < 1) pendingDay = null
    env.onFlush({
      bookId: session.bookId,
      bookTitle: session.bookTitle,
      day,
      seconds: wholeSeconds,
      isLocal: session.isLocal,
      userId: session.userId,
      keepalive,
    })
  }

  const resetPending = () => {
    pendingMs = 0
    pendingDay = null
  }

  const tick = () => {
    if (!isCounting()) {
      lastTickAt = 0
      return
    }
    const ts = now()
    if (lastTickAt <= 0) {
      lastTickAt = ts
      return
    }
    const rawStep = Math.max(0, ts - lastTickAt)
    lastTickAt = ts
    // Guard against sleep/wake jumps and suspended background tabs.
    const stepMs = Math.min(rawStep, MAX_STEP_MS)
    if (ts - lastActivityAt > idleMs) return

    const currentDay = dayKey(Math.max(0, ts - stepMs))
    if (pendingDay && pendingDay !== currentDay) {
      emitPending(false)
    }
    pendingDay = currentDay
    pendingMs += stepMs
    if (pendingMs >= flushMs) {
      emitPending(false)
    }
  }

  const startTimer = () => {
    if (timer !== null || !isCounting()) return
    const ts = now()
    lastTickAt = ts
    if (lastActivityAt <= 0) lastActivityAt = ts
    timer = setTimer(tick, tickMs)
  }

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    lastTickAt = 0
  }

  const handleActivity = () => {
    const ts = now()
    lastActivityAt = ts
    if (isCounting() && timer === null) startTimer()
  }

  const handleVisibility = () => {
    if (!isVisible()) {
      tick()
      emitPending(true)
      stopTimer()
      return
    }
    const ts = now()
    lastActivityAt = ts
    lastTickAt = ts
    startTimer()
  }

  const handlePageHide = () => {
    tick()
    emitPending(true)
    stopTimer()
  }

  const attachListeners = () => {
    if (listenersAttached) return
    listenersAttached = true
    doc?.addEventListener('visibilitychange', handleVisibility)
    if (target) {
      for (const evt of ACTIVITY_EVENTS) {
        target.addEventListener(evt, handleActivity, { passive: true, capture: true })
      }
      target.addEventListener('pagehide', handlePageHide)
    }
  }

  const detachListeners = () => {
    if (!listenersAttached) return
    listenersAttached = false
    doc?.removeEventListener('visibilitychange', handleVisibility)
    if (target) {
      for (const evt of ACTIVITY_EVENTS) {
        target.removeEventListener(evt, handleActivity, { capture: true })
      }
      target.removeEventListener('pagehide', handlePageHide)
    }
  }

  return {
    update(next) {
      if (disposed) return
      const sameOwner =
        session.bookId === next.bookId &&
        session.isLocal === next.isLocal &&
        session.userId === next.userId
      if (!sameOwner) {
        // Flush any accumulated seconds under the previous book/account before switching.
        tick()
        emitPending(false)
        resetPending()
      } else if (session.active && !next.active) {
        tick()
        emitPending(false)
      }

      session = { ...next }
      if (isCounting()) {
        attachListeners()
        if (!sameOwner || lastActivityAt <= 0) lastActivityAt = now()
        startTimer()
      } else {
        stopTimer()
        detachListeners()
      }
    },
    markActivity() {
      if (disposed) return
      handleActivity()
    },
    flush(keepalive = false) {
      if (disposed) return
      tick()
      emitPending(keepalive)
    },
    destroy() {
      if (disposed) return
      tick()
      emitPending(true)
      disposed = true
      stopTimer()
      detachListeners()
      resetPending()
    },
  }
}
