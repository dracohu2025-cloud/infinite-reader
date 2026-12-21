-- Additive: platform-absorbed Douban rating lookup metadata & shared public ISBN cache.
ALTER TABLE books ADD COLUMN douban_status TEXT;
ALTER TABLE books ADD COLUMN douban_subject_id TEXT;
ALTER TABLE books ADD COLUMN douban_rating REAL;
ALTER TABLE books ADD COLUMN douban_rating_count INTEGER;
ALTER TABLE books ADD COLUMN douban_match_kind TEXT;
ALTER TABLE books ADD COLUMN douban_volume_label TEXT;
ALTER TABLE books ADD COLUMN douban_fetched_at INTEGER;
ALTER TABLE books ADD COLUMN douban_attempted_at INTEGER;
ALTER TABLE books ADD COLUMN douban_error TEXT;
ALTER TABLE books ADD COLUMN douban_data TEXT;

-- Shared cache strictly for public ISBN-13 -> Douban subject metadata (never user overrides or private files).
CREATE TABLE douban_isbn_cache (
  isbn TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('matched', 'no_rating', 'not_found')),
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_douban_isbn_cache_expires ON douban_isbn_cache(expires_at);
