import type {
  BookReadingStatsResponse,
  ReadingStatsEventInput,
  ReadingStatsMonthResponse,
} from '../../../shared/readingStats'
import { api } from '../api/http'

export interface ReadingStatsPostResponse {
  ok: true
  accepted: number
  deduplicated: number
  rejected: number
}

export const readingStatsApi = {
  postEvents(events: ReadingStatsEventInput[], opts: { signal?: AbortSignal; keepalive?: boolean } = {}) {
    return api<ReadingStatsPostResponse>('/reading-stats/events', {
      method: 'POST',
      body: JSON.stringify({ events }),
      signal: opts.signal,
      keepalive: opts.keepalive,
    })
  },
  month(month: string, tzOffsetMinutes: number, signal?: AbortSignal) {
    const qs = new URLSearchParams({ month, tz: String(tzOffsetMinutes) })
    return api<ReadingStatsMonthResponse>(`/reading-stats/month?${qs.toString()}`, { signal })
  },
  book(bookId: string, month: string, signal?: AbortSignal) {
    const qs = new URLSearchParams({ month })
    return api<BookReadingStatsResponse>(`/reading-stats/books/${encodeURIComponent(bookId)}?${qs.toString()}`, { signal })
  },
}
