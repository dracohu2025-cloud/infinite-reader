import { detectBookFormat } from "../../../shared/pdfProfile";
import { deleteBookDerivedObjects } from "../pipeline/source";
import { deleteSlides } from '../slides/jobs';
import { deletePodcasts } from '../podcast/jobs';
import { deleteBookList } from '../booklist/jobs';
import { deleteMindmaps } from './mindmaps';
import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, requireAuth } from "../auth";
import { assertShelfQuota, getShelfQuotaLimits } from "../lib/billing";
import { primaryDatabase } from "../lib/readReplication";
import { deleteBookIndex, enqueue, enqueueUnsyncedShelfBooks, requestBibliography } from "../pipeline";
import { deleteAtlasCache } from "../atlas/cache";
import { parseDoubanSubjectId } from "../../../shared/douban";
import { clearDoubanRecord, confirmDoubanSubject, doubanEnabled, doubanRecordFromRow, doubanSummaryFromRow, requestDoubanLookup, type DoubanRowFields } from "../douban/jobs";
import { clearBookAgents } from "../agent/client";
import { HttpError, enforceRateLimit, newId, now, parseBody, safeJson } from "../lib/util";

export const books = new Hono<AppEnv>();
books.use("*", requireAuth);

interface BookRow extends DoubanRowFields {
  id: string;
  user_id: string;
  title: string;
  author: string | null;
  language: string | null;
  description: string | null;
  bibliography: string | null;
  bibliography_attempted_at: number | null;
  bibliography_error: string | null;
  filename: string | null;
  format?: string | null;
  page_count?: number | null;
  pdf_profile?: string | null;
  pdf_meta?: string | null;
  text_doc_key?: string | null;
  ocr_doc_key?: string | null;
  default_view?: string | null;
  size_bytes: number;
  file_key: string;
  cover_key: string | null;
  status: string;
  error: string | null;
  chapter_count: number;
  chunk_count: number;
  indexed_chunks: number;
  shelf_indexed_chunks?: number;
  toc: string | null;
  progress: string | null;
  state: string | null;
  created_at: number;
  updated_at: number;
}

function summary(r: BookRow) {
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    language: r.language,
    description: r.description,
    filename: r.filename,
    format: r.format === "pdf" ? "pdf" : "epub",
    pageCount: r.page_count ?? null,
    pdfProfile: r.pdf_profile ?? null,
    pdfMeta: safeJson(r.pdf_meta),
    hasTextDoc: !!r.text_doc_key,
    hasOcrDoc: !!r.ocr_doc_key,
    defaultView: r.format === "pdf" ? "original" : r.default_view === "original" ? "original" : "reflow",
    sizeBytes: r.size_bytes,
    hasCover: !!r.cover_key,
    status: r.status,
    error: r.error,
    chapterCount: r.chapter_count,
    chunkCount: r.chunk_count,
    indexedChunks: r.indexed_chunks,
    douban: doubanSummaryFromRow(r),
    progress: safeJson(r.progress),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function statusOf(r: BookRow) {
  const pct =
    r.status === "ready"
      ? 100
      : r.status === "indexing" && r.chunk_count > 0
        ? Math.round(10 + (r.indexed_chunks / r.chunk_count) * 90)
        : r.status === "parsing"
          ? 5
          : 0;
  return {
    id: r.id,
    status: r.status,
    error: r.error,
    chapterCount: r.chapter_count,
    chunkCount: r.chunk_count,
    indexedChunks: r.indexed_chunks,
    percent: pct,
    updatedAt: r.updated_at,
  };
}

async function ownedBook(c: { env: Env; get: (k: "user") => { id: string } }, id: string, includeDeleting = false): Promise<BookRow> {
  const row = await c.env.DB.prepare("SELECT * FROM books WHERE id = ?1 AND user_id = ?2")
    .bind(id, c.get("user").id)
    .first<BookRow>();
  if (!row || (row.status === "deleting" && !includeDeleting)) throw new HttpError(404, "not_found", "Book not found");
  return row;
}

export { ownedBook };

function detectCoverMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

const MAX_COVER_BYTES = 128 * 1024;

function maxUploadBytes(env: Env): number {
  const mb = Number(env.MAX_UPLOAD_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 50) * 1024 * 1024;
}

books.post("/", async (c) => {
  const user = c.get("user");
  const max = maxUploadBytes(c.env);
  await enforceRateLimit(c.env.DB, `upload:${user.id}`, 20, 3600);

  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > max + 1024 * 1024) throw new HttpError(413, "too_large", `File exceeds ${c.env.MAX_UPLOAD_MB} MB`);

  const ctype = c.req.header("content-type") ?? "";
  let data: ArrayBuffer;
  let filename = "";
  let title: string | undefined;
  if (ctype.startsWith("multipart/form-data")) {
    const form = await c.req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "invalid_request", "multipart field `file` is required");
    data = await file.arrayBuffer();
    filename = file.name || filename;
    const t = form.get("title");
    if (typeof t === "string" && t.trim()) title = t.trim().slice(0, 300);
  } else {
    data = await c.req.arrayBuffer();
    const hdr = c.req.header("x-filename");
    if (hdr) {
      try {
        filename = decodeURIComponent(hdr);
      } catch {
        filename = hdr;
      }
    }
  }
  if (data.byteLength === 0) throw new HttpError(400, "empty_file", "Empty upload");
  if (data.byteLength > max) throw new HttpError(413, "too_large", `File exceeds ${c.env.MAX_UPLOAD_MB} MB`);
  const head = new Uint8Array(data, 0, Math.min(data.byteLength, 1024));
  const format = detectBookFormat(head, filename, ctype);
  if (!format) throw new HttpError(415, "unsupported_format", "File must be a valid EPUB or PDF document");
  await assertShelfQuota(c.env, user, data.byteLength);
  const quota = await getShelfQuotaLimits(c.env, user);

  const id = newId();
  const ext = format === "pdf" ? "pdf" : "epub";
  const contentType = format === "pdf" ? "application/pdf" : "application/epub+zip";
  const defaultView = format === "pdf" ? "original" : "reflow";
  if (!filename) filename = `book.${ext}`;
  const fileKey = `users/${user.id}/books/${id}.${ext}`;
  filename = filename.slice(-200);
  await c.env.BOOKS.put(fileKey, data, { httpMetadata: { contentType } });
  const t = now();
  const fallbackTitle = title ?? (filename.replace(/\.(?:epub|pdf)$/i, "").trim() || "Untitled");
  const primary = primaryDatabase(c.env.DB);
  const inserted = quota.enforced
    ? await primary
        .prepare(
          `INSERT INTO books (id, user_id, title, filename, format, default_view, size_bytes, file_key, status, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?10, ?11, ?5, ?6, 'uploaded', ?7, ?7
           WHERE (?8 IS NULL OR (SELECT COUNT(*) FROM books WHERE user_id = ?2 AND status != 'deleting') + 1 <= ?8)
             AND (SELECT COALESCE(SUM(size_bytes), 0) FROM books WHERE user_id = ?2 AND status != 'deleting') + ?5 <= ?9`,
        )
        .bind(id, user.id, fallbackTitle, filename, data.byteLength, fileKey, t, quota.maxBooks, quota.maxStorageBytes, format, defaultView)
        .run()
    : await primary
        .prepare(
          `INSERT INTO books (id, user_id, title, filename, format, default_view, size_bytes, file_key, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?8, ?9, ?5, ?6, 'uploaded', ?7, ?7)`,
        )
        .bind(id, user.id, fallbackTitle, filename, data.byteLength, fileKey, t, format, defaultView)
        .run();

  if (quota.enforced && inserted.meta.changes !== 1) {
    c.executionCtx.waitUntil(c.env.BOOKS.delete(fileKey).catch(() => undefined));
    await assertShelfQuota(c.env, user, data.byteLength);
    throw new HttpError(403, 'storage_limit_reached', 'You have reached the cloud storage limit. Please delete older books to free up space.');
  }

  enqueue(c.env, c.executionCtx, [{ type: "parse", bookId: id, fileKey }]);
  const row = await primary.prepare("SELECT * FROM books WHERE id = ?1 AND user_id = ?2").bind(id, user.id).first<BookRow>();
  if (!row) throw new HttpError(500, "internal_error", "Internal server error");
  c.set("costBookId", id);
  return c.json({ book: summary(row) }, 202);
});

books.get("/", async (c) => {
  const userId = c.get("user").id;
  const rows = await c.env.DB.prepare(`SELECT id, title, author, language, description, filename, format, page_count,
    pdf_profile, pdf_meta, text_doc_key, ocr_doc_key, default_view, size_bytes,
    cover_key, status, error, chapter_count, chunk_count, indexed_chunks, shelf_indexed_chunks,
    douban_status, douban_subject_id, douban_rating, douban_rating_count, douban_match_kind, douban_volume_label, douban_fetched_at,
    progress, created_at, updated_at
    FROM books WHERE user_id = ?1 ORDER BY created_at DESC`)
    .bind(userId)
    .all<BookRow>();
  if (c.env.SHELF_VECTORIZE && rows.results.some((r) => r.status === "ready" && r.indexed_chunks > 0 && (r.shelf_indexed_chunks ?? 0) < r.indexed_chunks)) {
    c.executionCtx.waitUntil(enqueueUnsyncedShelfBooks(c.env, c.executionCtx, userId).catch(() => undefined));
  }
  return c.json({ books: rows.results.map(summary) });
});

books.get("/:id", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  return c.json({
    book: { ...summary(r), toc: safeJson(r.toc) ?? [], state: safeJson(r.state), bibliography: safeJson(r.bibliography), douban: doubanRecordFromRow(r) },
  });
});

books.get('/:id/douban', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  return c.json({ douban: doubanRecordFromRow(r) });
});

const doubanLookupSchema = z.object({ force: z.boolean().optional() }).optional();

books.post('/:id/douban', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  if (r.status !== 'ready' && r.status !== 'indexing') {
    throw new HttpError(409, 'book_not_ready', 'Wait until the book is parsed before looking up Douban rating');
  }
  await enforceRateLimit(c.env.DB, `douban:${c.get('user').id}`, 30, 3600);
  let force = false;
  try {
    const raw = await c.req.text();
    if (raw.trim()) {
      const parsed = doubanLookupSchema.parse(JSON.parse(raw));
      force = Boolean(parsed?.force);
    }
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body must be JSON');
  }
  const outcome = await requestDoubanLookup(c.env, c.executionCtx, r.id, { force });
  const latest = await ownedBook(c, r.id);
  return c.json({ status: outcome, douban: doubanRecordFromRow(latest) }, outcome === 'queued' ? 202 : 200);
});

const doubanConfirmSchema = z.object({
  subjectId: z.string().trim().min(1).max(32).optional(),
  url: z.string().trim().min(1).max(500).optional(),
});

books.post('/:id/douban/confirm', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  const body = await parseBody(c, doubanConfirmSchema);
  const subjectId = parseDoubanSubjectId(body.subjectId ?? body.url ?? '');
  if (!subjectId) {
    throw new HttpError(400, 'invalid_douban_url', 'Please enter a valid book.douban.com/subject/<id>/ link or subject ID');
  }
  if (!doubanEnabled(c.env as Env & { DOUBAN_ENABLED?: string })) {
    throw new HttpError(503, 'douban_unavailable', 'Douban lookup service is temporarily unavailable');
  }
  await enforceRateLimit(c.env.DB, `douban_confirm:${c.get('user').id}`, 20, 3600);
  try {
    const douban = await confirmDoubanSubject(c.env, c.get('user').id, r.id, subjectId);
    return c.json({ douban });
  } catch {
    throw new HttpError(502, 'douban_fetch_failed', 'Could not load that Douban book entry right now');
  }
});

books.delete('/:id/douban', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  await clearDoubanRecord(c.env, r.id);
  return c.json({ ok: true });
});

books.get('/:id/metadata', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  return c.json({ bibliography: safeJson(r.bibliography), attemptedAt: r.bibliography_attempted_at,
    error: r.bibliography_error, status: r.bibliography ? 'ready' : r.bibliography_error ? 'failed' : r.bibliography_attempted_at ? 'pending' : 'not_extracted' });
});

// Explicit backfill/retry for old books; cached metadata never triggers paid indexing.
books.post('/:id/metadata', async (c) => {
  const r = await ownedBook(c, c.req.param('id'));
  if (r.bibliography) return c.json({ bibliography: safeJson(r.bibliography), status: 'ready' });
  if (r.status !== 'ready') throw new HttpError(409, 'book_not_ready', 'Wait until the book is ready before extracting metadata');
  await enforceRateLimit(c.env.DB, `metadata:${c.get('user').id}`, 30, 3600);
  await requestBibliography(c.env, c.executionCtx, r.id);
  return c.json({ status: 'pending' }, 202);
});

books.get("/:id/status", async (c) => c.json(statusOf(await ownedBook(c, c.req.param("id")))));

books.get("/:id/file", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  if (!r.bibliography && r.status === 'ready') {
    // Avoid backfill/storage failures breaking a successful download.
    c.executionCtx.waitUntil(requestBibliography(c.env, c.executionCtx, r.id).catch(() => {
      console.warn('Book metadata backfill could not be scheduled');
    }));
  }
  const range = c.req.header("range");
  const obj = await c.env.BOOKS.get(r.file_key, range ? { range: c.req.raw.headers } : undefined);
  if (!obj) throw new HttpError(404, "file_missing", "File missing");
  const isPdf = r.format === "pdf";
  const headers = new Headers({
    "content-type": isPdf ? "application/pdf" : "application/epub+zip",
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=3600",
    etag: obj.httpEtag,
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(r.filename ?? (isPdf ? "book.pdf" : "book.epub"))}`,
  });
  if ("body" in obj && obj.body) {
    if (range && obj.range && "offset" in obj.range) {
      const off = obj.range.offset ?? 0;
      const len = obj.range.length ?? obj.size - off;
      headers.set("content-range", `bytes ${off}-${off + len - 1}/${obj.size}`);
      headers.set("content-length", String(len));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set("content-length", String(obj.size));
    return new Response(obj.body, { headers });
  }
  throw new HttpError(404, "file_missing", "File missing");
});

books.get("/:id/cover", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  if (!r.cover_key) throw new HttpError(404, "no_cover", "No cover");
  const obj = await c.env.BOOKS.get(r.cover_key);
  if (!obj) throw new HttpError(404, "no_cover", "No cover");
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "image/jpeg",
      "cache-control": "private, max-age=86400",
    },
  });
});

/** Client-rendered thumbnail upload for PDF books (Workers have no native 2D canvas). */
books.put("/:id/cover", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  if (r.format !== "pdf") throw new HttpError(400, "invalid_request", "Cover upload is only supported for PDF books");
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > MAX_COVER_BYTES) throw new HttpError(413, "too_large", "Cover exceeds 128 KB");
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength === 0) throw new HttpError(400, "empty_file", "Empty cover");
  if (buf.byteLength > MAX_COVER_BYTES) throw new HttpError(413, "too_large", "Cover exceeds 128 KB");
  const mime = detectCoverMime(new Uint8Array(buf));
  if (!mime) throw new HttpError(415, "invalid_cover", "Cover must be a JPEG, PNG, or WebP image");
  const coverKey = `${r.file_key}.cover`;
  await c.env.BOOKS.put(coverKey, buf, { httpMetadata: { contentType: mime } });
  await primaryDatabase(c.env.DB)
    .prepare("UPDATE books SET cover_key = ?2, updated_at = ?3 WHERE id = ?1 AND status != 'deleting'")
    .bind(r.id, coverKey, now())
    .run();
  return c.json({ ok: true, hasCover: true });
});

/** Serve the canonical structured document (ir-doc.v1.json) for PDF reflow reading and offline caching. */
books.get("/:id/doc", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  const prefer = c.req.query("source");
  const key =
    prefer === "ocr"
      ? r.ocr_doc_key
      : prefer === "text"
        ? r.text_doc_key
        : (r.ocr_doc_key ?? r.text_doc_key);
  if (!key) throw new HttpError(404, "no_doc", "Structured document not available");
  const obj = await c.env.BOOKS.get(key);
  if (!obj) throw new HttpError(404, "no_doc", "Structured document not available");
  return new Response(obj.body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, max-age=3600",
    },
  });
});

const patchSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  author: z.string().trim().max(300).nullable().optional(),
});

books.patch("/:id", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  const b = await parseBody(c, patchSchema);
  await c.env.DB.prepare("UPDATE books SET title = ?2, author = ?3, updated_at = ?4 WHERE id = ?1")
    .bind(r.id, b.title ?? r.title, b.author === undefined ? r.author : b.author, now())
    .run();
  return c.json({ book: summary(await ownedBook(c, r.id)) });
});

const progressSchema = z.object({
  location: z.unknown().optional(),
  percent: z.number().min(0).max(100).optional(),
  chapterIndex: z.number().int().min(0).optional(),
});

books.put("/:id/progress", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  const b = await parseBody(c, progressSchema);
  const value = JSON.stringify({ ...b, updatedAt: now() });
  if (value.length > 8192) throw new HttpError(413, "too_large", "progress too large");
  await c.env.DB.prepare("UPDATE books SET progress = ?2 WHERE id = ?1").bind(r.id, value).run();
  return c.json({ ok: true, progress: JSON.parse(value) });
});

books.put("/:id/state", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Body must be JSON");
  }
  const value = JSON.stringify(raw ?? null);
  if (value.length > 256 * 1024) throw new HttpError(413, "too_large", "state exceeds 256 KB");
  await c.env.DB.prepare("UPDATE books SET state = ?2, updated_at = ?3 WHERE id = ?1").bind(r.id, value, now()).run();
  return c.json({ ok: true });
});

books.post("/:id/reindex", async (c) => {
  const r = await ownedBook(c, c.req.param("id"));
  await c.env.DB.prepare("UPDATE books SET status = 'uploaded', error = NULL, indexed_chunks = 0, shelf_indexed_chunks = 0, shelf_sync_attempted_at = NULL, updated_at = ?2 WHERE id = ?1 AND status != 'deleting'")
    .bind(r.id, now())
    .run();
  enqueue(c.env, c.executionCtx, [{ type: "parse", bookId: r.id, fileKey: r.file_key }]);
  return c.json({ ok: true }, 202);
});

books.delete("/:id", async (c) => {
  let r = await ownedBook(c, c.req.param("id"), true);
  // Keep the row until every external cleanup succeeds, so a failed deletion can be retried.
  await c.env.DB.prepare("UPDATE books SET status = 'deleting', updated_at = ?2 WHERE id = ?1").bind(r.id, now()).run();
  r = await ownedBook(c, r.id, true);
  await clearBookAgents(c.env, r.user_id, r.id);
  await deleteBookIndex(c.env, r.id);
  await c.env.BOOKS.delete([...new Set([r.file_key, `${r.file_key}.cover`, ...(r.cover_key ? [r.cover_key] : [])])]);
  await deleteAtlasCache(c.env.BOOKS, r.user_id, r.id);
  await deleteMindmaps(c.env.BOOKS, r.user_id, r.id);
  await deleteSlides(c.env.BOOKS, r.user_id, r.id);
  await deletePodcasts(c.env.BOOKS, r.user_id, r.id);
  await deleteBookList(c.env.BOOKS, r.user_id, r.id);
  await deleteBookDerivedObjects(c.env.BOOKS, r.user_id, r.id);
  await c.env.DB.prepare("DELETE FROM books WHERE id = ?1 AND user_id = ?2").bind(r.id, r.user_id).run();
  return c.json({ ok: true });
});
