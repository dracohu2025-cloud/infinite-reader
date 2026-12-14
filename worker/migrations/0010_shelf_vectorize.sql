-- Track per-user shelf Vectorize index synchronization alongside the legacy per-book index.
ALTER TABLE books ADD COLUMN shelf_indexed_chunks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE books ADD COLUMN shelf_sync_attempted_at INTEGER;
ALTER TABLE chunks ADD COLUMN shelf_embedded INTEGER NOT NULL DEFAULT 0;
