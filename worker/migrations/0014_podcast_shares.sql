-- Additive: revocable public share links scoped strictly to one immutable chapter podcast operation.
-- Public lookups always join chapter_podcasts (matching operation_id and status='ready') and books (status!='deleting'),
-- so regenerating the podcast or deleting the book invalidates existing links immediately without blocking operation_id rotation.
CREATE TABLE podcast_shares (
  token_hash TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_podcast_shares_chapter ON podcast_shares(book_id, user_id, target);
