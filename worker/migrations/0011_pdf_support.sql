-- Phase 1 PDF support: multi-format books, full-scenario PDF profiles, canonical derived documents, and OCR job table.
ALTER TABLE books ADD COLUMN format TEXT NOT NULL DEFAULT 'epub' CHECK (format IN ('epub', 'pdf'));
ALTER TABLE books ADD COLUMN page_count INTEGER;
ALTER TABLE books ADD COLUMN pdf_profile TEXT CHECK (
  pdf_profile IN (
    'digital_good', 'digital_garbled', 'scanned_image',
    'scanned_with_ocr_layer', 'hybrid', 'slide_landscape', 'image_heavy', 'encrypted'
  )
);
ALTER TABLE books ADD COLUMN pdf_meta TEXT;
ALTER TABLE books ADD COLUMN text_doc_key TEXT;
ALTER TABLE books ADD COLUMN ocr_doc_key TEXT;
ALTER TABLE books ADD COLUMN default_view TEXT NOT NULL DEFAULT 'reflow' CHECK (default_view IN ('original', 'reflow'));

CREATE TABLE pdf_ocr_jobs (
  book_id               TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id          TEXT NOT NULL UNIQUE,
  attempt_id            TEXT NOT NULL,
  provider              TEXT NOT NULL,
  model                 TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'all',
  target_pages_json     TEXT NOT NULL,
  options_json          TEXT,
  status                TEXT NOT NULL CHECK (status IN ('running', 'ready', 'failed', 'canceled')),
  total_pages           INTEGER NOT NULL CHECK (total_pages > 0),
  total_batches         INTEGER NOT NULL CHECK (total_batches > 0),
  completed_batches     INTEGER NOT NULL DEFAULT 0,
  completed_pages       INTEGER NOT NULL DEFAULT 0,
  estimated_micro       INTEGER NOT NULL DEFAULT 0,
  charged_micro         INTEGER NOT NULL DEFAULT 0,
  batch_started_at      INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  error_code            TEXT
);
CREATE INDEX idx_pdf_ocr_jobs_user ON pdf_ocr_jobs(user_id, updated_at DESC);
