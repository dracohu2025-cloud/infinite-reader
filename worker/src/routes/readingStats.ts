import { Hono } from "hono";
import { z } from "zod";
import {
  READING_STATS_DAILY_CAP_SECONDS,
  READING_STATS_EVENT_RETENTION_MS,
  READING_STATS_MAX_BATCH,
  READING_STATS_MAX_EVENT_SECONDS,
  isReasonableEventDay,
  isValidMonth,
  monthBounds,
  monthEpochRange,
  utcMonthKey,
  type BookReadingStatsResponse,
  type ReadingStatsBookSummary,
  type ReadingStatsDay,
  type ReadingStatsMonthResponse,
} from "../../../shared/readingStats";
import { type AppEnv, requireAuth } from "../auth";
import { primaryDatabase } from "../lib/readReplication";
import { HttpError, enforceRateLimit, now, parseBody } from "../lib/util";

export const readingStats = new Hono<AppEnv>();
readingStats.use("*", requireAuth);

const idField = z.string().min(8).max(64).regex(/^[A-Za-z0-9:_-]+$/);
const bookIdField = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/);

const eventSchema = z.object({
  eventId: idField,
  bookId: bookIdField,
  day: z.string().length(10),
  seconds: z.number().finite().int().min(1).max(READING_STATS_MAX_EVENT_SECONDS),
  bookTitle: z.string().max(300).optional(),
});

const eventsBodySchema = z.object({
  events: z.array(eventSchema).min(1).max(READING_STATS_MAX_BATCH),
});

interface DailyStatRow {
  book_id: string;
  day: string;
  seconds: number;
  title: string;
  book_exists: number;
}

function sanitizeTitle(title: string | undefined): string {
  return (title ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
}

readingStats.post("/events", async (c) => {
  const user = c.get("user");
  const primary = primaryDatabase(c.env.DB);
  await enforceRateLimit(primary, `reading-stats:${user.id}`, 240, 3600);

  const body = await parseBody(c, eventsBodySchema);
  const t = now();

  const candidateEvents = body.events.filter((ev) => !ev.bookId.startsWith("bk_") && isReasonableEventDay(ev.day, t));
  const uniqueBookIds = [...new Set(candidateEvents.map((ev) => ev.bookId))];
  const ownedTitles = new Map<string, string>();
  const foreignBookIds = new Set<string>();
  const priorStatTitles = new Map<string, string>();

  if (uniqueBookIds.length > 0) {
    const placeholders = uniqueBookIds.map((_, i) => `?${i + 1}`).join(",");
    const bookRows = await primary
      .prepare(`SELECT id, user_id, title FROM books WHERE id IN (${placeholders})`)
      .bind(...uniqueBookIds)
      .all<{ id: string; user_id: string; title: string }>();
    for (const row of bookRows.results) {
      if (row.user_id === user.id) ownedTitles.set(row.id, sanitizeTitle(row.title));
      else foreignBookIds.add(row.id);
    }

    const missingBookIds = uniqueBookIds.filter((id) => !ownedTitles.has(id) && !foreignBookIds.has(id));
    if (missingBookIds.length > 0) {
      const mPlaceholders = missingBookIds.map((_, i) => `?${i + 2}`).join(",");
      const priorRows = await primary
        .prepare(
          `SELECT book_id, MAX(book_title) AS title
           FROM reading_daily_stats
           WHERE user_id = ?1 AND book_id IN (${mPlaceholders})
           GROUP BY book_id`,
        )
        .bind(user.id, ...missingBookIds)
        .all<{ book_id: string; title: string }>();
      for (const row of priorRows.results) {
        priorStatTitles.set(row.book_id, sanitizeTitle(row.title));
      }
    }
  }

  let accepted = 0;
  let deduplicated = 0;
  let rejected = body.events.length - candidateEvents.length;

  for (const ev of candidateEvents) {
    if (foreignBookIds.has(ev.bookId)) {
      rejected++;
      continue;
    }
    const resolvedTitle = ownedTitles.get(ev.bookId) ?? priorStatTitles.get(ev.bookId);
    if (resolvedTitle === undefined) {
      rejected++;
      continue;
    }
    const titleToStore = resolvedTitle || sanitizeTitle(ev.bookTitle);
    const seconds = Math.min(READING_STATS_MAX_EVENT_SECONDS, Math.max(1, Math.trunc(ev.seconds)));

    // Single SQLite transaction batch: INSERT OR IGNORE claims the event id; the follow-up upsert
    // runs only when changes() === 1 so retries or concurrent tabs never double-count seconds.
    const results = await primary.batch([
      primary
        .prepare(`INSERT OR IGNORE INTO reading_stat_events (id, user_id, created_at) VALUES (?1, ?2, ?3)`)
        .bind(ev.eventId, user.id, t),
      primary
        .prepare(
          `INSERT INTO reading_daily_stats (user_id, book_id, day, book_title, seconds, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE changes() = 1
           ON CONFLICT(user_id, book_id, day) DO UPDATE SET
             seconds = MIN(?7, reading_daily_stats.seconds + excluded.seconds),
             book_title = CASE WHEN excluded.book_title != '' THEN excluded.book_title ELSE reading_daily_stats.book_title END,
             updated_at = excluded.updated_at`,
        )
        .bind(user.id, ev.bookId, ev.day, titleToStore, seconds, t, READING_STATS_DAILY_CAP_SECONDS),
    ]);
    if (results[0]?.meta.changes === 1) accepted++;
    else deduplicated++;
  }

  // Opportunistic bounded pruning of old idempotency keys without extra cron complexity.
  if (Math.random() < 0.05) {
    c.executionCtx.waitUntil(
      primary
        .prepare(
          `DELETE FROM reading_stat_events
           WHERE id IN (
             SELECT id FROM reading_stat_events WHERE created_at < ?1 LIMIT 100
           )`,
        )
        .bind(t - READING_STATS_EVENT_RETENTION_MS)
        .run()
        .catch(() => undefined),
    );
  }

  return c.json({ ok: true, accepted, deduplicated, rejected });
});

readingStats.get("/month", async (c) => {
  const user = c.get("user");
  const primary = primaryDatabase(c.env.DB);
  const rawMonth = c.req.query("month") ?? utcMonthKey(now());
  if (!isValidMonth(rawMonth)) {
    throw new HttpError(400, "invalid_request", "month must be formatted as YYYY-MM");
  }
  const rawTz = Number(c.req.query("tz") ?? 0);
  const tzOffset = Number.isFinite(rawTz) ? Math.max(-840, Math.min(840, Math.trunc(rawTz))) : 0;

  const bounds = monthBounds(rawMonth);
  const epoch = monthEpochRange(rawMonth, tzOffset);

  const [rowsRes, prevRes, highlightsRes, notesRes] = await primary.batch([
    primary
      .prepare(
        `SELECT
           s.book_id,
           s.day,
           s.seconds,
           COALESCE(NULLIF(b.title, ''), NULLIF(s.book_title, ''), 'Untitled') AS title,
           CASE WHEN b.id IS NOT NULL AND b.status != 'deleting' THEN 1 ELSE 0 END AS book_exists
         FROM reading_daily_stats s
         LEFT JOIN books b ON b.id = s.book_id AND b.user_id = s.user_id
         WHERE s.user_id = ?1 AND s.day >= ?2 AND s.day <= ?3 AND s.seconds > 0
         ORDER BY s.day ASC, s.seconds DESC, s.book_id ASC`,
      )
      .bind(user.id, bounds.startDay, bounds.endDay),
    primary
      .prepare(
        `SELECT COALESCE(SUM(seconds), 0) AS total
         FROM reading_daily_stats
         WHERE user_id = ?1 AND day >= ?2 AND day <= ?3`,
      )
      .bind(user.id, bounds.prevStartDay, bounds.prevEndDay),
    primary
      .prepare(
        `SELECT COUNT(*) AS count
         FROM annotations
         WHERE user_id = ?1 AND kind IN ('highlight', 'underline')
           AND created_at >= ?2 AND created_at < ?3`,
      )
      .bind(user.id, epoch.startMs, epoch.endMs),
    primary
      .prepare(
        `SELECT COUNT(*) AS count
         FROM notes
         WHERE user_id = ?1 AND TRIM(text) != ''
           AND created_at >= ?2 AND created_at < ?3`,
      )
      .bind(user.id, epoch.startMs, epoch.endMs),
  ]);

  const rows = (rowsRes.results ?? []) as DailyStatRow[];
  const dayMap = new Map<string, ReadingStatsDay>();
  const bookMap = new Map<string, { bookId: string; title: string; seconds: number; days: Set<string>; bookExists: boolean }>();
  let totalSeconds = 0;

  for (const row of rows) {
    totalSeconds += row.seconds;
    const bookExists = row.book_exists === 1;
    let day = dayMap.get(row.day);
    if (!day) {
      day = { day: row.day, totalSeconds: 0, books: [] };
      dayMap.set(row.day, day);
    }
    day.totalSeconds += row.seconds;
    day.books.push({ bookId: row.book_id, title: row.title, seconds: row.seconds, bookExists });

    let book = bookMap.get(row.book_id);
    if (!book) {
      book = { bookId: row.book_id, title: row.title, seconds: 0, days: new Set(), bookExists };
      bookMap.set(row.book_id, book);
    }
    book.seconds += row.seconds;
    book.days.add(row.day);
  }

  const days = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
  let longestDaySeconds = 0;
  for (const d of days) if (d.totalSeconds > longestDaySeconds) longestDaySeconds = d.totalSeconds;

  const books: ReadingStatsBookSummary[] = [...bookMap.values()]
    .sort((a, b) => b.seconds - a.seconds || a.title.localeCompare(b.title))
    .map((b) => ({
      bookId: b.bookId,
      title: b.title,
      seconds: b.seconds,
      days: b.days.size,
      share: totalSeconds > 0 ? b.seconds / totalSeconds : 0,
      bookExists: b.bookExists,
    }));

  const prevRow = (prevRes.results?.[0] ?? null) as { total?: number } | null;
  const hlRow = (highlightsRes.results?.[0] ?? null) as { count?: number } | null;
  const noteRow = (notesRes.results?.[0] ?? null) as { count?: number } | null;

  const response: ReadingStatsMonthResponse = {
    month: rawMonth,
    totalSeconds,
    prevMonthSeconds: Number(prevRow?.total ?? 0),
    readingDays: days.length,
    longestDaySeconds,
    bookCount: books.length,
    days,
    books,
    highlightsCount: Number(hlRow?.count ?? 0),
    notesCount: Number(noteRow?.count ?? 0),
  };
  return c.json(response);
});

readingStats.get("/books/:bookId", async (c) => {
  const user = c.get("user");
  const primary = primaryDatabase(c.env.DB);
  const bookId = c.req.param("bookId");
  if (!bookId || bookId.length > 128) {
    throw new HttpError(400, "invalid_request", "Invalid bookId");
  }
  const rawMonth = c.req.query("month") ?? utcMonthKey(now());
  if (!isValidMonth(rawMonth)) {
    throw new HttpError(400, "invalid_request", "month must be formatted as YYYY-MM");
  }
  const bounds = monthBounds(rawMonth);

  const [totalRes, monthRes] = await primary.batch([
    primary
      .prepare(
        `SELECT COALESCE(SUM(seconds), 0) AS total_seconds, MAX(day) AS last_day
         FROM reading_daily_stats
         WHERE user_id = ?1 AND book_id = ?2 AND seconds > 0`,
      )
      .bind(user.id, bookId),
    primary
      .prepare(
        `SELECT COALESCE(SUM(seconds), 0) AS month_seconds, COUNT(DISTINCT day) AS month_days
         FROM reading_daily_stats
         WHERE user_id = ?1 AND book_id = ?2 AND day >= ?3 AND day <= ?4 AND seconds > 0`,
      )
      .bind(user.id, bookId, bounds.startDay, bounds.endDay),
  ]);

  const totalRow = (totalRes.results?.[0] ?? null) as { total_seconds?: number; last_day?: string | null } | null;
  const monthRow = (monthRes.results?.[0] ?? null) as { month_seconds?: number; month_days?: number } | null;

  const response: BookReadingStatsResponse = {
    bookId,
    totalSeconds: Number(totalRow?.total_seconds ?? 0),
    monthSeconds: Number(monthRow?.month_seconds ?? 0),
    monthDays: Number(monthRow?.month_days ?? 0),
    lastReadDay: totalRow?.last_day ?? null,
  };
  return c.json(response);
});
