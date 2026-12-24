export const READING_STATS_MAX_EVENT_SECONDS = 120;
export const READING_STATS_DAILY_CAP_SECONDS = 86_400;
export const READING_STATS_IDLE_MS = 120_000;
export const READING_STATS_FLUSH_MS = 30_000;
export const READING_STATS_MAX_BATCH = 50;
export const READING_STATS_EVENT_RETENTION_MS = 30 * 86_400_000;
export const READING_STATS_MIN_BADGE_SECONDS = 60;

export interface ReadingStatsEventInput {
  eventId: string;
  bookId: string;
  day: string;
  seconds: number;
  bookTitle?: string;
}

export interface ReadingStatsDayBook {
  bookId: string;
  title: string;
  seconds: number;
  bookExists: boolean;
}

export interface ReadingStatsDay {
  day: string;
  totalSeconds: number;
  books: ReadingStatsDayBook[];
}

export interface ReadingStatsBookSummary {
  bookId: string;
  title: string;
  seconds: number;
  days: number;
  share: number;
  bookExists: boolean;
}

export interface ReadingStatsSummary {
  month: string;
  totalSeconds: number;
  readingDays: number;
}

export interface ReadingStatsMonthResponse {
  month: string;
  totalSeconds: number;
  prevMonthSeconds: number;
  readingDays: number;
  longestDaySeconds: number;
  bookCount: number;
  days: ReadingStatsDay[];
  books: ReadingStatsBookSummary[];
  highlightsCount: number;
  notesCount: number;
}

export interface BookReadingStatsResponse {
  bookId: string;
  totalSeconds: number;
  monthSeconds: number;
  monthDays: number;
  lastReadDay: string | null;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function daysInMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export function isValidMonth(month: string): boolean {
  const m = MONTH_RE.exec(month);
  if (!m) return false;
  const year = Number(m[1]);
  const mon = Number(m[2]);
  return year >= 2000 && year <= 2100 && mon >= 1 && mon <= 12;
}

export function isValidDay(day: string): boolean {
  const m = DAY_RE.exec(day);
  if (!m) return false;
  const year = Number(m[1]);
  const mon = Number(m[2]);
  const d = Number(m[3]);
  if (year < 2000 || year > 2100 || mon < 1 || mon > 12) return false;
  return d >= 1 && d <= daysInMonth(year, mon);
}

export function localDayKey(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function localMonthKey(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function utcDayKey(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function utcMonthKey(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

export function shiftMonth(month: string, delta: number): string {
  const m = MONTH_RE.exec(month);
  if (!m) return month;
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  const year = Math.floor(total / 12);
  const mon = ((total % 12) + 12) % 12 + 1;
  return `${year}-${pad2(mon)}`;
}

export function monthBounds(month: string): {
  year: number;
  monthIndex: number; // 0-indexed
  daysInMonth: number;
  startDay: string;
  endDay: string;
  prevMonth: string;
  prevStartDay: string;
  prevEndDay: string;
} {
  const m = MONTH_RE.exec(month);
  if (!m || !isValidMonth(month)) throw new Error(`Invalid month: ${month}`);
  const year = Number(m[1]);
  const mon = Number(m[2]);
  const count = daysInMonth(year, mon);
  const prevMonth = shiftMonth(month, -1);
  const pm = MONTH_RE.exec(prevMonth)!;
  const prevCount = daysInMonth(Number(pm[1]), Number(pm[2]));
  return {
    year,
    monthIndex: mon - 1,
    daysInMonth: count,
    startDay: `${month}-01`,
    endDay: `${month}-${pad2(count)}`,
    prevMonth,
    prevStartDay: `${prevMonth}-01`,
    prevEndDay: `${prevMonth}-${pad2(prevCount)}`,
  };
}

/**
 * Convert a local YYYY-MM month into half-open UTC epoch ms bounds [startMs, endMs).
 * `tzOffsetMinutes` follows Date.prototype.getTimezoneOffset() (e.g. Asia/Shanghai = -480).
 */
export function monthEpochRange(month: string, tzOffsetMinutes = 0): { startMs: number; endMs: number } {
  const clamped = Number.isFinite(tzOffsetMinutes) ? Math.max(-840, Math.min(840, Math.trunc(tzOffsetMinutes))) : 0;
  const b = monthBounds(month);
  const offsetMs = clamped * 60_000;
  const startMs = Date.UTC(b.year, b.monthIndex, 1) + offsetMs;
  const endMs = Date.UTC(b.year, b.monthIndex + 1, 1) + offsetMs;
  return { startMs, endMs };
}

/** Validate that a client-supplied local day is within a reasonable window around server UTC time. */
export function isReasonableEventDay(day: string, nowMs = Date.now()): boolean {
  if (!isValidDay(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const dayUtcMs = Date.UTC(y!, m! - 1, d!);
  const minMs = nowMs - 366 * 86_400_000;
  const maxMs = nowMs + 2 * 86_400_000;
  return dayUtcMs >= minMs && dayUtcMs <= maxMs;
}
