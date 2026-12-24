import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  localDayKey,
  localMonthKey,
  monthBounds,
  monthEpochRange,
  shiftMonth,
  type BookReadingStatsResponse,
  type ReadingStatsMonthResponse,
} from "../../shared/readingStats";
import { Client, buildEpub, makeEnv, resetDb } from "./helpers";

beforeEach(resetDb);

async function uploadBook(c: Client, name = "history.epub") {
  const form = new FormData();
  form.set("file", new File([buildEpub()], name, { type: "application/epub+zip" }));
  const res = await c.fetch("/api/books", { method: "POST", body: form });
  expect(res.status).toBe(202);
  return ((await res.json()) as { book: { id: string; title: string } }).book;
}

describe("reading stats API", () => {
  it("requires authentication on all endpoints", async () => {
    const te = makeEnv();
    const anon = new Client(te);
    expect((await anon.fetch("/api/reading-stats/month?month=2026-12")).status).toBe(401);
    expect((await anon.fetch("/api/reading-stats/books/abc?month=2026-12")).status).toBe(401);
    expect(
      (
        await anon.fetch("/api/reading-stats/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: [{ eventId: "rs_12345678", bookId: "abc", day: "2026-12-20", seconds: 30 }] }),
        })
      ).status,
    ).toBe(401);
  });

  it("records reading events idempotently (including duplicates in the same batch and across retries)", async () => {
    const te = makeEnv();
    const c = new Client(te);
    await c.login("reader@example.test");
    const book = await uploadBook(c);

    const today = localDayKey();
    const month = localMonthKey();

    const first = await c.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { eventId: "rs_event_0001", bookId: book.id, day: today, seconds: 45 },
          { eventId: "rs_event_0002", bookId: book.id, day: today, seconds: 60 },
          // Duplicate of event 1 right after an inserted event in the same batch.
          { eventId: "rs_event_0001", bookId: book.id, day: today, seconds: 45 },
        ],
      }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, accepted: 2, deduplicated: 1, rejected: 0 });

    // Retry of the exact same batch must add zero seconds.
    const retry = await c.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { eventId: "rs_event_0001", bookId: book.id, day: today, seconds: 45 },
          { eventId: "rs_event_0002", bookId: book.id, day: today, seconds: 60 },
        ],
      }),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, accepted: 0, deduplicated: 2, rejected: 0 });

    const statsRes = await c.fetch(`/api/reading-stats/month?month=${month}&tz=0`);
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as ReadingStatsMonthResponse;
    expect(stats.totalSeconds).toBe(105);
    expect(stats.readingDays).toBe(1);
    expect(stats.longestDaySeconds).toBe(105);
    expect(stats.bookCount).toBe(1);
    expect(stats.books[0]).toMatchObject({ bookId: book.id, seconds: 105, days: 1, share: 1, bookExists: true });
    expect(stats.days[0]).toMatchObject({ day: today, totalSeconds: 105 });
  });

  it("aggregates previous month, per-book stats, highlights, and notes by local timezone offset", async () => {
    const te = makeEnv();
    const c = new Client(te);
    const { user } = await c.login("tz-reader@example.test");
    const book1 = await uploadBook(c, "one.epub");
    const book2 = await uploadBook(c, "two.epub");

    const month = localMonthKey();
    const prevMonth = shiftMonth(month, -1);
    const day1 = `${month}-01`;
    const day2 = `${month}-02`;
    const prevDay = `${prevMonth}-15`;

    const res = await c.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { eventId: "rs_tz_00001", bookId: book1.id, day: prevDay, seconds: 120 },
          { eventId: "rs_tz_00002", bookId: book1.id, day: day1, seconds: 90 },
          { eventId: "rs_tz_00003", bookId: book2.id, day: day1, seconds: 30 },
          { eventId: "rs_tz_00004", bookId: book1.id, day: day2, seconds: 60 },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: 4, deduplicated: 0, rejected: 0 });

    // Asia/Shanghai = UTC+8 -> getTimezoneOffset() = -480.
    // A highlight created at 00:30 local on the 1st is 16:30 UTC on the last day of the previous month.
    const { startMs } = monthEpochRange(month, -480);
    await env.DB.prepare(
      `INSERT INTO annotations (id, book_id, user_id, kind, color, anchor, text, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'highlight', '#ffe066', '{}', 'quote', ?4, ?4),
              (?5, ?2, ?3, 'judou', '#ffe066', '{}', '。', ?4, ?4),
              (?6, ?2, ?3, 'highlight', '#ffe066', '{}', 'prev', ?7, ?7)`,
    )
      .bind("ann_curr_001", book1.id, user.id, startMs + 30 * 60_000, "ann_judou_01", "ann_prev_001", startMs - 60_000)
      .run();
    await env.DB.prepare(
      `INSERT INTO notes (id, book_id, user_id, text, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'Real note', ?4, ?4),
              (?5, ?2, ?3, '   ', ?4, ?4)`,
    )
      .bind("note_curr_01", book1.id, user.id, startMs + 10_000, "note_empty_1")
      .run();

    const monthRes = await c.fetch(`/api/reading-stats/month?month=${month}&tz=-480`);
    const stats = (await monthRes.json()) as ReadingStatsMonthResponse;
    expect(stats.totalSeconds).toBe(180);
    expect(stats.prevMonthSeconds).toBe(120);
    expect(stats.readingDays).toBe(2);
    expect(stats.longestDaySeconds).toBe(120);
    expect(stats.bookCount).toBe(2);
    expect(stats.highlightsCount).toBe(1);
    expect(stats.notesCount).toBe(1);
    expect(stats.books[0]!.bookId).toBe(book1.id);
    expect(stats.books[0]!.seconds).toBe(150);

    const bookRes = await c.fetch(`/api/reading-stats/books/${book1.id}?month=${month}`);
    const bookStats = (await bookRes.json()) as BookReadingStatsResponse;
    expect(bookStats).toEqual({
      bookId: book1.id,
      totalSeconds: 270,
      monthSeconds: 150,
      monthDays: 2,
      lastReadDay: day2,
    });
  });

  it("isolates users, rejects invalid dates/fake books, and preserves stats after deleting a book", async () => {
    const te = makeEnv();
    const alice = new Client(te);
    const bob = new Client(te);
    await alice.login("alice@example.test");
    await bob.login("bob@example.test");

    const aliceBook = await uploadBook(alice, "alice.epub");
    const today = localDayKey();
    const month = localMonthKey();

    // Bob cannot log reading time against Alice's book or arbitrary unknown/local ids.
    const bobPost = await bob.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          { eventId: "rs_bob_00001", bookId: aliceBook.id, day: today, seconds: 60 },
          { eventId: "rs_bob_00002", bookId: "bk_sample_local", day: today, seconds: 60 },
          { eventId: "rs_bob_00003", bookId: "nonexistent-book", day: today, seconds: 60 },
          { eventId: "rs_bob_00004", bookId: aliceBook.id, day: "2099-01-01", seconds: 60 },
        ],
      }),
    });
    expect(bobPost.status).toBe(200);
    expect(await bobPost.json()).toEqual({ ok: true, accepted: 0, deduplicated: 0, rejected: 4 });

    // Alice records reading time, then deletes the book.
    const alicePost = await alice.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [{ eventId: "rs_alice_001", bookId: aliceBook.id, day: today, seconds: 75 }],
      }),
    });
    expect(alicePost.status).toBe(200);

    const del = await alice.fetch(`/api/books/${aliceBook.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);

    // Alice's historical monthly log still reflects those 75 seconds with bookExists: false.
    const monthRes = await alice.fetch(`/api/reading-stats/month?month=${month}&tz=0`);
    const stats = (await monthRes.json()) as ReadingStatsMonthResponse;
    expect(stats.totalSeconds).toBe(75);
    expect(stats.books[0]).toMatchObject({ bookId: aliceBook.id, seconds: 75, bookExists: false });

    // Delayed offline flush for a book Alice previously read is still accepted.
    const delayed = await alice.fetch("/api/reading-stats/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [{ eventId: "rs_alice_002", bookId: aliceBook.id, day: today, seconds: 30 }],
      }),
    });
    expect(delayed.status).toBe(200);
    expect(await delayed.json()).toEqual({ ok: true, accepted: 1, deduplicated: 0, rejected: 0 });
    expect(monthBounds("2026-02").daysInMonth).toBe(28);
  });
});
