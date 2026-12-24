-- Additive: privacy-minimal per-user daily reading time ledger and idempotency event log.
-- books(id) is intentionally NOT a foreign key so deleting a finished book preserves historical monthly totals.
CREATE TABLE reading_daily_stats (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id    TEXT NOT NULL,
  day        TEXT NOT NULL,
  book_title TEXT NOT NULL DEFAULT '',
  seconds    INTEGER NOT NULL DEFAULT 0 CHECK (seconds >= 0 AND seconds <= 86400),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id, day)
);
CREATE INDEX idx_reading_daily_stats_user_day ON reading_daily_stats(user_id, day);
CREATE INDEX idx_reading_daily_stats_user_book ON reading_daily_stats(user_id, book_id, day);

CREATE TABLE reading_stat_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_reading_stat_events_created ON reading_stat_events(created_at);
