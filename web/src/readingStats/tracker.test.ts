import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isReasonableEventDay,
  isValidDay,
  isValidMonth,
  monthBounds,
  monthEpochRange,
  shiftMonth,
} from '../../../shared/readingStats.ts'
import {
  enqueuePendingReadingEvent,
  overlayPendingOnMonth,
  readLocalBookReadingStats,
  readLocalReadingMonth,
  readPendingReadingEvents,
  recordLocalReadingSeconds,
  removePendingReadingEvents,
  splitReadingEventSeconds,
  type KeyValueStorageLike,
} from './localStore.ts'
import { createReadingStatsTracker, type ReadingStatsFlushItem } from './tracker.ts'

function memoryStorage(): KeyValueStorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v) },
    removeItem: (k) => { map.delete(k) },
  }
}

function fakeClock(startMs = Date.UTC(2026, 11, 24, 15, 59, 50)) {
  let now = startMs
  let intervalFn: (() => void) | null = null
  const docListeners = new Map<string, Set<() => void>>()
  const targetListeners = new Map<string, Set<() => void>>()
  let visibilityState: DocumentVisibilityState = 'visible'

  const doc = {
    get visibilityState() { return visibilityState },
    addEventListener(type: 'visibilitychange', listener: () => void) {
      let s = docListeners.get(type)
      if (!s) docListeners.set(type, (s = new Set()))
      s.add(listener)
    },
    removeEventListener(type: 'visibilitychange', listener: () => void) {
      docListeners.get(type)?.delete(listener)
    },
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    },
  }

  const target = {
    addEventListener(type: string, listener: () => void) {
      let s = targetListeners.get(type)
      if (!s) targetListeners.set(type, (s = new Set()))
      s.add(listener)
    },
    removeEventListener(type: string, listener: () => void) {
      targetListeners.get(type)?.delete(listener)
    },
    emit(type: string) {
      for (const fn of targetListeners.get(type) ?? []) fn()
    },
  }

  return {
    doc,
    target,
    now: () => now,
    setInterval: (cb: () => void) => {
      intervalFn = cb
      return 1 as unknown as ReturnType<typeof globalThis.setInterval>
    },
    clearInterval: () => {
      intervalFn = null
    },
    step(seconds: number) {
      for (let i = 0; i < seconds; i++) {
        now += 1000
        intervalFn?.()
      }
    },
    jump(ms: number) {
      now += ms
      intervalFn?.()
    },
  }
}

describe('shared reading stats date helpers', () => {
  it('validates days, months, bounds, and timezone epoch windows', () => {
    assert.equal(isValidMonth('2026-12'), true)
    assert.equal(isValidMonth('2026-13'), false)
    assert.equal(isValidDay('2024-02-29'), true)
    assert.equal(isValidDay('2026-02-29'), false)
    assert.equal(shiftMonth('2026-01', -1), '2025-12')
    assert.equal(shiftMonth('2026-12', 1), '2027-01')
    assert.deepEqual(monthBounds('2026-01'), {
      year: 2026,
      monthIndex: 0,
      daysInMonth: 31,
      startDay: '2026-01-01',
      endDay: '2026-01-31',
      prevMonth: '2025-12',
      prevStartDay: '2025-12-01',
      prevEndDay: '2025-12-31',
    })
    const utc8 = monthEpochRange('2026-12', -480)
    assert.equal(new Date(utc8.startMs).toISOString(), '2026-11-30T16:00:00.000Z')
    assert.equal(new Date(utc8.endMs).toISOString(), '2026-12-31T16:00:00.000Z')
    assert.equal(isReasonableEventDay('2026-12-24', Date.UTC(2026, 11, 24)), true)
    assert.equal(isReasonableEventDay('2099-01-01', Date.UTC(2026, 11, 24)), false)
  })
})

describe('createReadingStatsTracker', () => {
  it('accumulates active seconds, pauses after 2 min idle, and flushes every 30s', () => {
    const clock = fakeClock(Date.UTC(2026, 11, 24, 12, 0, 0))
    const flushed: ReadingStatsFlushItem[] = []
    const tracker = createReadingStatsTracker({
      document: clock.doc,
      target: clock.target,
      now: clock.now,
      dayKey: (ts) => new Date(ts).toISOString().slice(0, 10),
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      onFlush: (item) => flushed.push(item),
    })

    tracker.update({ active: true, bookId: 'b1', bookTitle: 'History', isLocal: false, userId: 'u1' })
    clock.step(30)
    assert.equal(flushed.length, 1)
    assert.deepEqual(flushed[0], {
      bookId: 'b1',
      bookTitle: 'History',
      day: '2026-12-24',
      seconds: 30,
      isLocal: false,
      userId: 'u1',
      keepalive: false,
    })

    // Advance without activity past idle timeout: only up to 120s counts.
    clock.step(180)
    tracker.flush()
    const total = flushed.reduce((s, x) => s + x.seconds, 0)
    assert.equal(total, 120)

    // New page interaction resumes counting immediately.
    clock.target.emit('pointerdown')
    clock.step(15)
    tracker.flush()
    assert.equal(flushed.reduce((s, x) => s + x.seconds, 0), 135)
    tracker.destroy()
  })

  it('pauses on hidden tab, clamps laptop sleep jumps, and splits across midnight', () => {
    const clock = fakeClock(Date.UTC(2026, 11, 24, 23, 59, 50))
    const flushed: ReadingStatsFlushItem[] = []
    const tracker = createReadingStatsTracker({
      document: clock.doc,
      target: clock.target,
      now: clock.now,
      dayKey: (ts) => new Date(ts).toISOString().slice(0, 10),
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      onFlush: (item) => flushed.push(item),
    })

    tracker.update({ active: true, bookId: 'b1', bookTitle: 'History', isLocal: false, userId: 'u1' })
    clock.step(15) // 10s on 2026-12-24, 5s on 2026-12-25
    tracker.flush()
    assert.deepEqual(flushed.map((f) => ({ day: f.day, seconds: f.seconds })), [
      { day: '2026-12-24', seconds: 10 },
      { day: '2026-12-25', seconds: 5 },
    ])

    // Hiding tab flushes pending seconds with keepalive and pauses counting.
    clock.step(4)
    clock.doc.setVisibility('hidden')
    assert.equal(flushed.at(-1)?.seconds, 4)
    assert.equal(flushed.at(-1)?.keepalive, true)
    const countHidden = flushed.length
    clock.step(20)
    assert.equal(flushed.length, countHidden)

    // Returning visible and experiencing a 10-minute sleep jump exceeds idle timeout: adds 0 seconds.
    clock.doc.setVisibility('visible')
    clock.jump(600_000)
    tracker.flush()
    assert.equal(flushed.length, countHidden)

    // Interacting after wake resumes cleanly without backfilling the slept period.
    clock.target.emit('pointerdown')
    clock.step(3)
    tracker.flush()
    assert.equal(flushed.at(-1)?.seconds, 3)
    tracker.destroy()
  })
})

describe('localStore outbox and local aggregation', () => {
  it('isolates pending cloud events by user and overlays them on monthly stats', () => {
    const storage = memoryStorage()
    assert.deepEqual(splitReadingEventSeconds(250), [120, 120, 10])

    enqueuePendingReadingEvent({
      eventId: 'rs_1',
      userId: 'u1',
      bookId: 'book-a',
      bookTitle: 'Book A',
      day: '2026-12-20',
      seconds: 60,
      createdAt: 1,
    }, storage)
    enqueuePendingReadingEvent({
      eventId: 'rs_2',
      userId: 'u2',
      bookId: 'book-b',
      bookTitle: 'Book B',
      day: '2026-12-20',
      seconds: 90,
      createdAt: 2,
    }, storage)

    assert.equal(readPendingReadingEvents('u1', storage).length, 1)
    assert.equal(readPendingReadingEvents('u2', storage).length, 1)

    const merged = overlayPendingOnMonth(
      {
        month: '2026-12',
        totalSeconds: 120,
        prevMonthSeconds: 60,
        readingDays: 1,
        longestDaySeconds: 120,
        bookCount: 1,
        days: [{ day: '2026-12-19', totalSeconds: 120, books: [{ bookId: 'book-a', title: 'Book A', seconds: 120, bookExists: true }] }],
        books: [{ bookId: 'book-a', title: 'Book A', seconds: 120, days: 1, share: 1, bookExists: true }],
        highlightsCount: 3,
        notesCount: 1,
      },
      readPendingReadingEvents('u1', storage),
    )
    assert.equal(merged.totalSeconds, 180)
    assert.equal(merged.readingDays, 2)
    assert.equal(merged.highlightsCount, 3)

    removePendingReadingEvents(['rs_1'], storage)
    assert.equal(readPendingReadingEvents('u1', storage).length, 0)
    assert.equal(readPendingReadingEvents('u2', storage).length, 1)
  })

  it('tracks guest/sample reading stats locally per month and book', () => {
    const storage = memoryStorage()
    recordLocalReadingSeconds({ bookId: 'bk_alice', day: '2026-11-30', title: 'Alice', seconds: 120 }, storage)
    recordLocalReadingSeconds({ bookId: 'bk_alice', day: '2026-12-05', title: 'Alice', seconds: 180 }, storage)
    recordLocalReadingSeconds({ bookId: 'bk_alice', day: '2026-12-05', title: 'Alice', seconds: 60 }, storage)

    const month = readLocalReadingMonth('2026-12', storage)
    assert.equal(month.totalSeconds, 240)
    assert.equal(month.prevMonthSeconds, 120)
    assert.equal(month.readingDays, 1)

    const book = readLocalBookReadingStats('bk_alice', '2026-12', storage)
    assert.deepEqual(book, {
      bookId: 'bk_alice',
      totalSeconds: 360,
      monthSeconds: 240,
      monthDays: 1,
      lastReadDay: '2026-12-05',
    })
  })
})
