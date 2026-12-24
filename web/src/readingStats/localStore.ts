import {
  READING_STATS_DAILY_CAP_SECONDS,
  READING_STATS_MAX_EVENT_SECONDS,
  monthBounds,
  type BookReadingStatsResponse,
  type ReadingStatsBookSummary,
  type ReadingStatsDay,
  type ReadingStatsEventInput,
  type ReadingStatsMonthResponse,
  type ReadingStatsSummary,
} from '../../../shared/readingStats.ts'

export interface PendingReadingEvent extends ReadingStatsEventInput {
  userId: string
  createdAt: number
}

interface LocalDailyEntry {
  bookId: string
  day: string
  title: string
  seconds: number
  updatedAt: number
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

const OUTBOX_KEY = 'infinite-reader:reading-stats-outbox:v1'
const LOCAL_STATS_KEY = 'infinite-reader:reading-stats-local:v1'
const MAX_OUTBOX_ITEMS = 400

function defaultStorage(): KeyValueStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function readJson<T>(storage: KeyValueStorageLike | null, key: string, fallback: T): T {
  if (!storage) return fallback
  try {
    const raw = storage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJson(storage: KeyValueStorageLike | null, key: string, value: unknown): void {
  if (!storage) return
  try {
    storage.setItem(key, JSON.stringify(value))
  } catch {
    /* private mode / quota */
  }
}

export function createReadingEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rs_${crypto.randomUUID()}`
  }
  return `rs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

export function splitReadingEventSeconds(seconds: number): number[] {
  const clean = Math.floor(seconds)
  if (!Number.isFinite(clean) || clean <= 0) return []
  const parts: number[] = []
  let rem = clean
  while (rem > 0) {
    const chunk = Math.min(READING_STATS_MAX_EVENT_SECONDS, rem)
    parts.push(chunk)
    rem -= chunk
  }
  return parts
}

export function readPendingReadingEvents(
  userId?: string,
  storage: KeyValueStorageLike | null = defaultStorage(),
): PendingReadingEvent[] {
  const all = readJson<PendingReadingEvent[]>(storage, OUTBOX_KEY, [])
  if (!Array.isArray(all)) return []
  const valid = all.filter(
    (e) =>
      e &&
      typeof e.eventId === 'string' &&
      typeof e.userId === 'string' &&
      typeof e.bookId === 'string' &&
      typeof e.day === 'string' &&
      Number.isFinite(e.seconds) &&
      e.seconds > 0,
  )
  return userId ? valid.filter((e) => e.userId === userId) : valid
}

export function enqueuePendingReadingEvent(
  event: PendingReadingEvent,
  storage: KeyValueStorageLike | null = defaultStorage(),
): void {
  const current = readPendingReadingEvents(undefined, storage)
  if (current.some((e) => e.eventId === event.eventId)) return
  const next = [...current, event]
  // Trim oldest events only if an offline device stayed disconnected for months.
  const bounded = next.length > MAX_OUTBOX_ITEMS ? next.slice(next.length - MAX_OUTBOX_ITEMS) : next
  writeJson(storage, OUTBOX_KEY, bounded)
}

export function removePendingReadingEvents(
  eventIds: readonly string[],
  storage: KeyValueStorageLike | null = defaultStorage(),
): void {
  if (eventIds.length === 0) return
  const drop = new Set(eventIds)
  const remaining = readPendingReadingEvents(undefined, storage).filter((e) => !drop.has(e.eventId))
  writeJson(storage, OUTBOX_KEY, remaining)
}

/** Add pending unsynced events for a specific user onto a server response so UI reflects just-read minutes immediately. */
export function overlayPendingOnMonth(
  server: ReadingStatsMonthResponse,
  pending: readonly PendingReadingEvent[],
): ReadingStatsMonthResponse {
  if (pending.length === 0) return server
  const bounds = monthBounds(server.month)
  const relevant = pending.filter((e) => (e.day >= bounds.startDay && e.day <= bounds.endDay) || (e.day >= bounds.prevStartDay && e.day <= bounds.prevEndDay))
  if (relevant.length === 0) return server

  const dayBooks = new Map<string, Map<string, { title: string; seconds: number; bookExists: boolean }>>()
  for (const d of server.days) {
    const map = new Map<string, { title: string; seconds: number; bookExists: boolean }>()
    for (const b of d.books) map.set(b.bookId, { title: b.title, seconds: b.seconds, bookExists: b.bookExists })
    dayBooks.set(d.day, map)
  }

  let prevMonthSeconds = server.prevMonthSeconds
  for (const ev of relevant) {
    if (ev.day >= bounds.prevStartDay && ev.day <= bounds.prevEndDay) {
      prevMonthSeconds += ev.seconds
      continue
    }
    let map = dayBooks.get(ev.day)
    if (!map) {
      map = new Map()
      dayBooks.set(ev.day, map)
    }
    const existing = map.get(ev.bookId)
    if (existing) {
      existing.seconds = Math.min(READING_STATS_DAILY_CAP_SECONDS, existing.seconds + ev.seconds)
      if (!existing.title && ev.bookTitle) existing.title = ev.bookTitle
    } else {
      map.set(ev.bookId, {
        title: ev.bookTitle?.trim() || 'Untitled',
        seconds: Math.min(READING_STATS_DAILY_CAP_SECONDS, ev.seconds),
        bookExists: true,
      })
    }
  }

  return buildMonthFromDayBooks(server.month, dayBooks, prevMonthSeconds, server.highlightsCount, server.notesCount)
}

function buildMonthFromDayBooks(
  month: string,
  dayBooks: Map<string, Map<string, { title: string; seconds: number; bookExists: boolean }>>,
  prevMonthSeconds: number,
  highlightsCount: number,
  notesCount: number,
): ReadingStatsMonthResponse {
  const days: ReadingStatsDay[] = []
  const bookMap = new Map<string, { title: string; seconds: number; days: Set<string>; bookExists: boolean }>()
  let totalSeconds = 0
  let longestDaySeconds = 0

  for (const [day, map] of [...dayBooks.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const books = [...map.entries()]
      .filter(([, v]) => v.seconds > 0)
      .map(([bookId, v]) => ({ bookId, title: v.title, seconds: v.seconds, bookExists: v.bookExists }))
      .sort((a, b) => b.seconds - a.seconds || a.bookId.localeCompare(b.bookId))
    if (books.length === 0) continue
    const daySum = books.reduce((acc, b) => acc + b.seconds, 0)
    totalSeconds += daySum
    if (daySum > longestDaySeconds) longestDaySeconds = daySum
    days.push({ day, totalSeconds: daySum, books })

    for (const b of books) {
      const existing = bookMap.get(b.bookId)
      if (existing) {
        existing.seconds += b.seconds
        existing.days.add(day)
        if (!existing.title && b.title) existing.title = b.title
      } else {
        bookMap.set(b.bookId, { title: b.title, seconds: b.seconds, days: new Set([day]), bookExists: b.bookExists })
      }
    }
  }

  const books: ReadingStatsBookSummary[] = [...bookMap.entries()]
    .sort((a, b) => b[1].seconds - a[1].seconds || a[1].title.localeCompare(b[1].title))
    .map(([bookId, b]) => ({
      bookId,
      title: b.title,
      seconds: b.seconds,
      days: b.days.size,
      share: totalSeconds > 0 ? b.seconds / totalSeconds : 0,
      bookExists: b.bookExists,
    }))

  return {
    month,
    totalSeconds,
    prevMonthSeconds,
    readingDays: days.length,
    longestDaySeconds,
    bookCount: books.length,
    days,
    books,
    highlightsCount,
    notesCount,
  }
}

function readLocalEntries(storage: KeyValueStorageLike | null): LocalDailyEntry[] {
  const list = readJson<LocalDailyEntry[]>(storage, LOCAL_STATS_KEY, [])
  if (!Array.isArray(list)) return []
  return list.filter(
    (e) => e && typeof e.bookId === 'string' && typeof e.day === 'string' && Number.isFinite(e.seconds) && e.seconds > 0,
  )
}

export function recordLocalReadingSeconds(
  input: { bookId: string; day: string; title: string; seconds: number; updatedAt?: number },
  storage: KeyValueStorageLike | null = defaultStorage(),
): void {
  const add = Math.floor(input.seconds)
  if (!Number.isFinite(add) || add <= 0) return
  const entries = readLocalEntries(storage)
  const existing = entries.find((e) => e.bookId === input.bookId && e.day === input.day)
  if (existing) {
    existing.seconds = Math.min(READING_STATS_DAILY_CAP_SECONDS, existing.seconds + add)
    if (input.title.trim()) existing.title = input.title.trim().slice(0, 200)
    existing.updatedAt = input.updatedAt ?? Date.now()
  } else {
    entries.push({
      bookId: input.bookId,
      day: input.day,
      title: input.title.trim().slice(0, 200) || 'Untitled',
      seconds: Math.min(READING_STATS_DAILY_CAP_SECONDS, add),
      updatedAt: input.updatedAt ?? Date.now(),
    })
  }
  writeJson(storage, LOCAL_STATS_KEY, entries)
}

export function readLocalReadingMonth(
  month: string,
  storage: KeyValueStorageLike | null = defaultStorage(),
): ReadingStatsMonthResponse {
  const bounds = monthBounds(month)
  const entries = readLocalEntries(storage)
  const dayBooks = new Map<string, Map<string, { title: string; seconds: number; bookExists: boolean }>>()
  let prevMonthSeconds = 0
  for (const e of entries) {
    if (e.day >= bounds.prevStartDay && e.day <= bounds.prevEndDay) {
      prevMonthSeconds += e.seconds
      continue
    }
    if (e.day < bounds.startDay || e.day > bounds.endDay) continue
    let map = dayBooks.get(e.day)
    if (!map) {
      map = new Map()
      dayBooks.set(e.day, map)
    }
    map.set(e.bookId, { title: e.title, seconds: e.seconds, bookExists: true })
  }
  return buildMonthFromDayBooks(month, dayBooks, prevMonthSeconds, 0, 0)
}

export function readLocalReadingSummary(
  month: string,
  storage: KeyValueStorageLike | null = defaultStorage(),
): ReadingStatsSummary {
  const m = readLocalReadingMonth(month, storage)
  return { month: m.month, totalSeconds: m.totalSeconds, readingDays: m.readingDays }
}

export function readLocalBookReadingStats(
  bookId: string,
  month: string,
  storage: KeyValueStorageLike | null = defaultStorage(),
): BookReadingStatsResponse {
  const bounds = monthBounds(month)
  const entries = readLocalEntries(storage).filter((e) => e.bookId === bookId && e.seconds > 0)
  let totalSeconds = 0
  let monthSeconds = 0
  const monthDays = new Set<string>()
  let lastReadDay: string | null = null
  for (const e of entries) {
    totalSeconds += e.seconds
    if (e.day >= bounds.startDay && e.day <= bounds.endDay) {
      monthSeconds += e.seconds
      monthDays.add(e.day)
    }
    if (!lastReadDay || e.day > lastReadDay) lastReadDay = e.day
  }
  return { bookId, totalSeconds, monthSeconds, monthDays: monthDays.size, lastReadDay }
}
