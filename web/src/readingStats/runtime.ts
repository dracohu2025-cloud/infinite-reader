import { useEffect } from 'react'
import { READING_STATS_MAX_BATCH, localMonthKey } from '../../../shared/readingStats'
import { readingStatsApi } from './api'
import {
  createReadingEventId,
  enqueuePendingReadingEvent,
  readLocalReadingSummary,
  readPendingReadingEvents,
  recordLocalReadingSeconds,
  removePendingReadingEvents,
  splitReadingEventSeconds,
} from './localStore'
import { createReadingStatsTracker, type ReadingStatsFlushItem, type ReadingStatsTracker } from './tracker'

let singletonTracker: ReadingStatsTracker | null = null
let activeFlush: Promise<void> | null = null
let onSummaryChanged: ((delta: { month: string; userId: string | null }) => void) | null = null

export function setReadingStatsListener(fn: ((delta: { month: string; userId: string | null }) => void) | null): void {
  onSummaryChanged = fn
}

export async function drainPendingReadingEvents(userId: string, opts: { keepalive?: boolean } = {}): Promise<void> {
  if (!userId) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  if (activeFlush) return activeFlush

  const run = (async () => {
    while (true) {
      const pending = readPendingReadingEvents(userId).slice(0, READING_STATS_MAX_BATCH)
      if (pending.length === 0) break
      const payload = pending.map((e) => ({
        eventId: e.eventId,
        bookId: e.bookId,
        day: e.day,
        seconds: e.seconds,
        bookTitle: e.bookTitle,
      }))
      try {
        await readingStatsApi.postEvents(payload, { keepalive: opts.keepalive })
        removePendingReadingEvents(pending.map((e) => e.eventId))
      } catch {
        break
      }
      if (pending.length < READING_STATS_MAX_BATCH) break
    }
  })()

  activeFlush = run
  try {
    await run
  } finally {
    if (activeFlush === run) activeFlush = null
  }
}

function handleFlush(item: ReadingStatsFlushItem): void {
  if (item.isLocal || !item.userId) {
    recordLocalReadingSeconds({
      bookId: item.bookId,
      day: item.day,
      title: item.bookTitle,
      seconds: item.seconds,
    })
    onSummaryChanged?.({ month: item.day.slice(0, 7), userId: item.userId })
    return
  }

  for (const chunk of splitReadingEventSeconds(item.seconds)) {
    enqueuePendingReadingEvent({
      eventId: createReadingEventId(),
      userId: item.userId,
      bookId: item.bookId,
      day: item.day,
      seconds: chunk,
      bookTitle: item.bookTitle,
      createdAt: Date.now(),
    })
  }
  onSummaryChanged?.({ month: item.day.slice(0, 7), userId: item.userId })
  void drainPendingReadingEvents(item.userId, { keepalive: item.keepalive })
}

function getTracker(): ReadingStatsTracker {
  if (!singletonTracker) {
    singletonTracker = createReadingStatsTracker({ onFlush: handleFlush })
  }
  return singletonTracker
}

export function flushReadingStats(keepalive = false): void {
  singletonTracker?.flush(keepalive)
}

export function markReadingActivity(): void {
  singletonTracker?.markActivity()
}

export function getLocalCurrentMonthSummary() {
  return readLocalReadingSummary(localMonthKey())
}

export function useReadingStatsTracker(opts: {
  active: boolean
  bookId: string | null
  bookTitle: string
  isLocal: boolean
  userId: string | null
}) {
  const { active, bookId, bookTitle, isLocal, userId } = opts
  useEffect(() => {
    const tracker = getTracker()
    tracker.update({ active, bookId, bookTitle, isLocal, userId })
    return () => {
      tracker.update({ active: false, bookId: null, bookTitle: '', isLocal: true, userId: null })
    }
  }, [active, bookId, bookTitle, isLocal, userId])
}
