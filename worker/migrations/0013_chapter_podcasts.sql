-- Additive: one immutable 3-minute chapter podcast per owned chapter, isolated from chapter_slides.
CREATE TABLE chapter_podcasts (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'failed')),
  total_turns INTEGER NOT NULL DEFAULT 0,
  completed_turns INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  part_started_at INTEGER,
  error_code TEXT,
  PRIMARY KEY (book_id, user_id, target)
);
