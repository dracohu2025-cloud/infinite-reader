import { canonicalChapterPlainText } from '../../../shared/canonicalDoc';
import { createCostMeter, unmeteredEnv } from '../lib/costMeter';
import { canEmbedBooks } from '../lib/billing';
import { chunkText } from "./chunk";
import { parseEpub } from "./epub";
import { parsePdfFromR2 } from "./pdf";
import { deleteBookDerivedObjects } from "./source";
import { newId, now } from "../lib/util";
import { startAiCall, type AiUsageContext } from "../lib/aiUsage";
import { doubanEnabled, handleDoubanMessage, type DoubanMessage } from "../douban/jobs";

export type IndexMessage =
  | { type: "parse"; bookId: string; fileKey?: string }
  | { type: "metadata"; bookId: string }
  | { type: "embed"; bookId: string; from: number; to: number }
  | { type: "sync_shelf"; bookId: string; from: number; to: number };

type QueueableMessage = IndexMessage | DoubanMessage;

export const EMBED_BATCH = 32;
export const SHELF_SYNC_BATCH = 80;
const VECTORIZE_GET_BATCH = 20;
const SHELF_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const INSERT_ROWS = 11; // 9 bound params per row, D1 limit is 100 per statement
const STATEMENTS_PER_BATCH = 40;

export async function embedTexts(env: Env, texts: string[], context: AiUsageContext & { feature: "index_embedding" | "retrieval_embedding" }): Promise<number[][]> {
  const usage = await startAiCall(env, { ...context, provider: "cloudflare", model: env.EMBEDDING_MODEL, inputCharacters: texts.reduce((n, text) => n + Array.from(text).length, 0) });
  let errorCode: string | undefined;
  try {
    const res = (await env.AI.run(env.EMBEDDING_MODEL as keyof AiModels, { text: texts } as never)) as { data?: number[][] };
    usage.observe(res);
    if (!res?.data || res.data.length !== texts.length) {
      errorCode = "embedding_invalid_result";
      throw new Error("embedding model returned unexpected shape");
    }
    return res.data;
  } catch (error) {
    errorCode ??= "embedding_upstream";
    throw error;
  } finally {
    await usage.finish({ status: errorCode ? "failed" : "succeeded", errorCode });
  }
}

async function setStatus(env: Env, bookId: string, status: string, error: string | null = null) {
  await env.DB.prepare("UPDATE books SET status = ?2, error = ?3, updated_at = ?4 WHERE id = ?1 AND status != 'deleting'")
    .bind(bookId, status, error, now())
    .run();
}

export async function markFailed(env: Env, bookId: string, error: string) {
  await setStatus(env, bookId, "failed", error.slice(0, 500));
}

async function deleteVectorIds(env: Env, ids: string[]) {
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    await env.VECTORIZE.deleteByIds(batch);
    if (env.SHELF_VECTORIZE) await env.SHELF_VECTORIZE.deleteByIds(batch);
  }
}

/** Remove a book's chunks from D1 and its vectors from both per-book and per-user shelf indexes. */
export async function deleteBookIndex(env: Env, bookId: string) {
  const ids: string[] = [];
  const rows = await env.DB.prepare("SELECT id FROM chunks WHERE book_id = ?1").bind(bookId).all<{ id: string }>();
  for (const r of rows.results) ids.push(r.id);
  await deleteVectorIds(env, ids);
  await env.DB.prepare("DELETE FROM chunks WHERE book_id = ?1").bind(bookId).run();
}

async function activeBook(env: Env, bookId: string) {
  return !!await env.DB.prepare("SELECT id FROM books WHERE id = ?1 AND status != 'deleting'").bind(bookId).first();
}

async function parseBook(env: Env, bookId: string, fileKey?: string): Promise<IndexMessage[]> {
  const book = await env.DB.prepare("SELECT id, user_id, file_key, format, size_bytes, title, filename FROM books WHERE id = ?1 AND status != 'deleting'")
    .bind(bookId)
    .first<{ id: string; user_id: string; file_key: string; format: string | null; size_bytes: number; title: string; filename: string | null }>();
  if (!book) {
    if (fileKey) await env.BOOKS.delete(`${fileKey}.cover`);
    await deleteBookIndex(env, bookId);
    return [];
  }
  if (book.format === "pdf") {
    return parsePdfBook(env, book);
  }
  try {
    await setStatus(env, bookId, "parsing");

    const obj = await env.BOOKS.get(book.file_key);
    if (!obj) throw new Error("uploaded file missing from R2");
    const parsed = parseEpub(new Uint8Array(await obj.arrayBuffer()));
    if (parsed.chapters.length === 0) throw new Error("no readable text found in EPUB");

    await deleteBookIndex(env, bookId);

    let coverKey: string | null = null;
    if (parsed.cover) {
      coverKey = `${book.file_key}.cover`;
      await env.BOOKS.put(coverKey, parsed.cover.bytes, { httpMetadata: { contentType: parsed.cover.mime } });
    }

    const rows: unknown[][] = [];
    let ordinal = 0;
    for (const ch of parsed.chapters) {
      for (const c of chunkText(ch.text)) {
        rows.push([`${bookId}:${ordinal}`, bookId, ordinal, ch.index, ch.title, ch.href, c.start, c.end, c.text]);
        ordinal++;
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += INSERT_ROWS) {
      const part = rows.slice(i, i + INSERT_ROWS);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO chunks (id, book_id, ordinal, chapter_index, chapter_title, chapter_href, char_start, char_end, text) VALUES ${part
            .map(() => "(?,?,?,?,?,?,?,?,?)")
            .join(",")}`,
        ).bind(...part.flat()),
      );
    }
    for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
      await env.DB.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH));
    }

    const shouldEmbed = await canEmbedBooks(env, book.user_id);
    const nextStatus = shouldEmbed && rows.length > 0 ? "indexing" : "ready";

    await env.DB.prepare(
      `UPDATE books SET status = ?12, error = NULL, title = ?2, author = ?3, language = ?4, description = ?5,
         toc = ?6, cover_key = ?7, chapter_count = ?8, chunk_count = ?9, indexed_chunks = 0, shelf_indexed_chunks = 0,
         shelf_sync_attempted_at = NULL, updated_at = ?10, bibliography = ?11, bibliography_attempted_at = ?10,
         bibliography_error = NULL WHERE id = ?1 AND status != 'deleting'`,
    )
      .bind(
        bookId,
        parsed.title ?? book.title,
        parsed.author,
        parsed.language,
        parsed.description?.slice(0, 2000) ?? null,
        JSON.stringify(parsed.toc.map((t) => ({ ...t, chapter: chapterIndexFor(parsed.chapters, t.href) }))),
        coverKey,
        parsed.chapters.length,
        rows.length,
        now(),
        JSON.stringify(parsed.bibliography),
        nextStatus,
      )
      .run();

    const msgs: QueueableMessage[] = [];
    if (doubanEnabled(env as Env & { DOUBAN_ENABLED?: string })) msgs.push({ type: "douban", bookId });
    if (shouldEmbed) {
      for (let from = 0; from < rows.length; from += EMBED_BATCH) {
        msgs.push({ type: "embed", bookId, from, to: Math.min(rows.length, from + EMBED_BATCH) });
      }
    }
    return await activeBook(env, bookId) ? msgs as IndexMessage[] : [];
  } finally {
    // A deletion can race parsing after its initial ownership check.
    if (!await activeBook(env, bookId)) {
      await env.BOOKS.delete(`${book.file_key}.cover`);
      await deleteBookIndex(env, bookId);
    }
  }
}

async function parsePdfBook(
  env: Env,
  book: { id: string; user_id: string; file_key: string; size_bytes: number; title: string; filename: string | null },
): Promise<IndexMessage[]> {
  const bookId = book.id;
  try {
    await setStatus(env, bookId, "parsing");
    const parsed = await parsePdfFromR2(env.BOOKS, book.file_key, book.size_bytes);
    await deleteBookIndex(env, bookId);

    let textDocKey: string | null = null;
    const rows: unknown[][] = [];
    let ordinal = 0;

    if (parsed.doc && parsed.doc.chapters.length > 0) {
      textDocKey = `users/${book.user_id}/books/${bookId}/doc/text-layer.v1.json`;
      await env.BOOKS.put(textDocKey, JSON.stringify(parsed.doc), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      for (const ch of parsed.doc.chapters) {
        const plain = canonicalChapterPlainText(ch);
        if (!plain) continue;
        for (const c of chunkText(plain)) {
          rows.push([`${bookId}:${ordinal}`, bookId, ordinal, ch.index, ch.title, ch.href, c.start, c.end, c.text]);
          ordinal++;
        }
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += INSERT_ROWS) {
      const part = rows.slice(i, i + INSERT_ROWS);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO chunks (id, book_id, ordinal, chapter_index, chapter_title, chapter_href, char_start, char_end, text) VALUES ${part
            .map(() => "(?,?,?,?,?,?,?,?,?)")
            .join(",")}`,
        ).bind(...part.flat()),
      );
    }
    for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
      await env.DB.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH));
    }

    const shouldEmbed = await canEmbedBooks(env, book.user_id);
    const nextStatus = shouldEmbed && rows.length > 0 ? "indexing" : "ready";
    const tocJson = JSON.stringify(parsed.doc?.toc ?? []);
    const chapterCount = parsed.doc?.chapters.length ?? 0;

    await env.DB.prepare(
      `UPDATE books SET status = ?12, error = NULL, title = ?2, author = ?3, language = ?4, description = ?5,
         toc = ?6, chapter_count = ?7, chunk_count = ?8, indexed_chunks = 0, shelf_indexed_chunks = 0,
         shelf_sync_attempted_at = NULL, updated_at = ?9, bibliography = ?10, bibliography_attempted_at = ?9,
         bibliography_error = NULL, page_count = ?11, pdf_profile = ?13, pdf_meta = ?14, text_doc_key = ?15,
         default_view = ?16 WHERE id = ?1 AND status != 'deleting'`,
    )
      .bind(
        bookId,
        parsed.title ?? book.title,
        parsed.author,
        parsed.language,
        parsed.description?.slice(0, 2000) ?? null,
        tocJson,
        chapterCount,
        rows.length,
        now(),
        JSON.stringify(parsed.bibliography),
        parsed.pageCount,
        nextStatus,
        parsed.profile,
        JSON.stringify(parsed.meta),
        textDocKey,
        parsed.defaultView,
      )
      .run();

    const msgs: QueueableMessage[] = [];
    if (doubanEnabled(env as Env & { DOUBAN_ENABLED?: string })) msgs.push({ type: "douban", bookId });
    if (shouldEmbed && rows.length > 0) {
      for (let from = 0; from < rows.length; from += EMBED_BATCH) {
        msgs.push({ type: "embed", bookId, from, to: Math.min(rows.length, from + EMBED_BATCH) });
      }
    }
    return (await activeBook(env, bookId)) ? msgs as IndexMessage[] : [];
  } catch (error) {
    // Never leave a valid PDF unreadable in 3D original mode when Worker-side text extraction hits an exotic PDF.
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(JSON.stringify({ message: "pdf parse fallback to scanned_image", bookId, error: msg.slice(0, 200) }));
    await env.DB.prepare(
      `UPDATE books SET status = 'ready', error = NULL, pdf_profile = COALESCE(pdf_profile, 'scanned_image'),
         updated_at = ?2 WHERE id = ?1 AND status != 'deleting'`,
    )
      .bind(bookId, now())
      .run();
    return [];
  } finally {
    if (!(await activeBook(env, bookId))) {
      await env.BOOKS.delete(`${book.file_key}.cover`);
      await deleteBookDerivedObjects(env.BOOKS, book.user_id, bookId);
      await deleteBookIndex(env, bookId);
    }
  }
}

function chapterIndexFor(chapters: { index: number; href: string }[], href: string): number | null {
  const base = href.split("#")[0];
  return chapters.find((c) => c.href === base)?.index ?? null;
}

async function embedBatch(env: Env, bookId: string, from: number, to: number): Promise<void> {
  const book = await env.DB.prepare("SELECT user_id FROM books WHERE id = ?1 AND status != 'deleting'").bind(bookId).first<{ user_id: string }>();
  // An interrupted job may be retried after the book row has already gone.
  if (!book) {
    if (to > from) await deleteVectorIds(env, Array.from({ length: to - from }, (_, i) => `${bookId}:${from + i}`));
    return;
  }
  const rows = await env.DB.prepare(
    `SELECT id, ordinal, chapter_index, text FROM chunks
     WHERE book_id = ?1 AND ordinal >= ?2 AND ordinal < ?3 AND embedded = 0 ORDER BY ordinal`,
  )
    .bind(bookId, from, to)
    .all<{ id: string; ordinal: number; chapter_index: number; text: string }>();
  if (rows.results.length > 0) {
    try {
      const vectors = await embedTexts(
        env,
        rows.results.map((r) => r.text),
        { operationId: newId(), userId: book.user_id, bookId, feature: "index_embedding" },
      );
      await env.VECTORIZE.upsert(
        rows.results.map((r, i) => ({
          id: r.id,
          namespace: bookId,
          values: vectors[i]!,
          metadata: { ordinal: r.ordinal, chapter: r.chapter_index },
        })),
      );
      if (env.SHELF_VECTORIZE) {
        await env.SHELF_VECTORIZE.upsert(
          rows.results.map((r, i) => ({
            id: r.id,
            namespace: book.user_id,
            values: vectors[i]!,
            metadata: { bookId, ordinal: r.ordinal, chapter: r.chapter_index },
          })),
        );
      }
      await env.DB.prepare(
        env.SHELF_VECTORIZE
          ? `UPDATE chunks SET embedded = 1, shelf_embedded = 1 WHERE id IN (${rows.results.map(() => "?").join(",")})`
          : `UPDATE chunks SET embedded = 1 WHERE id IN (${rows.results.map(() => "?").join(",")})`,
      )
        .bind(...rows.results.map((r) => r.id))
        .run();
    } finally {
      if (!await activeBook(env, bookId)) await deleteVectorIds(env, rows.results.map((r) => r.id));
    }
  }
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM chunks WHERE book_id = ?1 AND embedded = 0")
    .bind(bookId)
    .first<{ n: number }>();
  const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM chunks WHERE book_id = ?1")
    .bind(bookId)
    .first<{ n: number }>();
  const shelfDone = env.SHELF_VECTORIZE
    ? await env.DB.prepare("SELECT COUNT(*) AS n FROM chunks WHERE book_id = ?1 AND shelf_embedded = 1").bind(bookId).first<{ n: number }>()
    : null;
  const done = (total?.n ?? 0) - (left?.n ?? 0);
  await env.DB.prepare(
    `UPDATE books SET indexed_chunks = ?2, shelf_indexed_chunks = COALESCE(?5, shelf_indexed_chunks), updated_at = ?3,
       status = CASE WHEN ?4 = 0 AND status = 'indexing' THEN 'ready' ELSE status END
     WHERE id = ?1 AND status != 'deleting'`,
  )
    .bind(bookId, done, now(), left?.n ?? 0, shelfDone?.n ?? null)
    .run();
}

/** Copy already-embedded vectors into the per-user shelf index without re-running BGE-M3. */
async function syncShelfBatch(env: Env, bookId: string, from: number, to: number): Promise<void> {
  if (!env.SHELF_VECTORIZE) return;
  const book = await env.DB.prepare("SELECT user_id FROM books WHERE id = ?1 AND status != 'deleting'").bind(bookId).first<{ user_id: string }>();
  if (!book) {
    if (to > from) {
      const ids = Array.from({ length: to - from }, (_, i) => `${bookId}:${from + i}`);
      for (let i = 0; i < ids.length; i += 100) await env.SHELF_VECTORIZE.deleteByIds(ids.slice(i, i + 100));
    }
    return;
  }
  const rows = await env.DB.prepare(
    `SELECT id, ordinal, chapter_index, text FROM chunks
     WHERE book_id = ?1 AND ordinal >= ?2 AND ordinal < ?3 AND embedded = 1 AND shelf_embedded = 0 ORDER BY ordinal`,
  )
    .bind(bookId, from, to)
    .all<{ id: string; ordinal: number; chapter_index: number; text: string }>();
  if (rows.results.length > 0) {
    try {
      const valuesById = new Map<string, VectorFloatArray | number[]>();
      const ids = rows.results.map((r) => r.id);
      for (let i = 0; i < ids.length; i += VECTORIZE_GET_BATCH) {
        const fetched = await env.VECTORIZE.getByIds(ids.slice(i, i + VECTORIZE_GET_BATCH));
        for (const v of fetched) {
          if (v?.id && v.values?.length) valuesById.set(v.id, v.values);
        }
      }
      const missing = rows.results.filter((r) => !valuesById.has(r.id));
      for (let i = 0; i < missing.length; i += EMBED_BATCH) {
        const batch = missing.slice(i, i + EMBED_BATCH);
        const vectors = await embedTexts(
          env,
          batch.map((r) => r.text),
          { operationId: newId(), userId: book.user_id, bookId, feature: "index_embedding" },
        );
        batch.forEach((r, idx) => valuesById.set(r.id, vectors[idx]!));
      }
      await env.SHELF_VECTORIZE.upsert(
        rows.results.map((r) => ({
          id: r.id,
          namespace: book.user_id,
          values: valuesById.get(r.id)!,
          metadata: { bookId, ordinal: r.ordinal, chapter: r.chapter_index },
        })),
      );
      await env.DB.prepare(
        `UPDATE chunks SET shelf_embedded = 1 WHERE id IN (${rows.results.map(() => "?").join(",")})`,
      )
        .bind(...rows.results.map((r) => r.id))
        .run();
    } finally {
      if (!await activeBook(env, bookId)) {
        for (let i = 0; i < rows.results.length; i += 100) {
          await env.SHELF_VECTORIZE.deleteByIds(rows.results.slice(i, i + 100).map((r) => r.id));
        }
      }
    }
  }
  const shelfDone = await env.DB.prepare("SELECT COUNT(*) AS n FROM chunks WHERE book_id = ?1 AND shelf_embedded = 1")
    .bind(bookId)
    .first<{ n: number }>();
  await env.DB.prepare("UPDATE books SET shelf_indexed_chunks = ?2 WHERE id = ?1 AND status != 'deleting'")
    .bind(bookId, shelfDone?.n ?? 0)
    .run();
}

/** Lazily backfill a user's existing indexed books into SHELF_VECTORIZE without blocking requests. */
export async function enqueueUnsyncedShelfBooks(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  userId: string,
  limit = 20,
): Promise<number> {
  if (!env.SHELF_VECTORIZE) return 0;
  const t = now();
  const cutoff = t - SHELF_SYNC_COOLDOWN_MS;
  const rows = await env.DB.prepare(
    `SELECT id, chunk_count FROM books
     WHERE user_id = ?1 AND status = 'ready' AND indexed_chunks > 0 AND shelf_indexed_chunks < indexed_chunks
       AND (shelf_sync_attempted_at IS NULL OR shelf_sync_attempted_at < ?2)
     ORDER BY updated_at DESC LIMIT ?3`,
  )
    .bind(userId, cutoff, limit)
    .all<{ id: string; chunk_count: number }>();
  const msgs: IndexMessage[] = [];
  let queuedBooks = 0;
  for (const b of rows.results) {
    const claimed = await env.DB.prepare(
      `UPDATE books SET shelf_sync_attempted_at = ?2
       WHERE id = ?1 AND status = 'ready' AND indexed_chunks > 0 AND shelf_indexed_chunks < indexed_chunks
         AND (shelf_sync_attempted_at IS NULL OR shelf_sync_attempted_at < ?3)`,
    )
      .bind(b.id, t, cutoff)
      .run();
    if (claimed.meta.changes !== 1) continue;
    queuedBooks++;
    for (let from = 0; from < b.chunk_count; from += SHELF_SYNC_BATCH) {
      msgs.push({ type: "sync_shelf", bookId: b.id, from, to: Math.min(b.chunk_count, from + SHELF_SYNC_BATCH) });
    }
  }
  if (msgs.length > 0) enqueue(env, ctx, msgs);
  return queuedBooks;
}

/** Process one message; returns follow-up messages to enqueue. */
export async function handleIndexMessage(env: Env, msg: IndexMessage): Promise<IndexMessage[]> {
  const root = unmeteredEnv(env), started = Date.now();
  const owner = await root.DB.prepare('SELECT user_id FROM books WHERE id = ?').bind(msg.bookId).first<{ user_id: string }>();
  const meter = createCostMeter(root);
  let status = 'succeeded';
  try {
    if (msg.type === 'metadata') { await extractStoredBibliography(meter.env, msg.bookId); return []; }
    if (msg.type === 'sync_shelf') { await syncShelfBatch(meter.env, msg.bookId, msg.from, msg.to); return []; }
    if (msg.type === 'parse') return await parseBook(meter.env, msg.bookId, msg.fileKey);
    await embedBatch(meter.env, msg.bookId, msg.from, msg.to);
    return [];
  } catch (error) { status = 'failed'; throw error; }
  finally { if (owner) await meter.finish(owner.user_id, msg.bookId, msg.type === 'metadata' ? '提取书籍出版信息' : msg.type === 'sync_shelf' ? '同步书架向量索引' : msg.type === 'parse' ? '后台解析书籍' : '后台索引批次', started, status); }
}

/** Metadata-only backfill: no chunks, vectors, marks, display fields or reading status are changed. */
async function extractStoredBibliography(env: Env, bookId: string) {
  const book = await env.DB.prepare("SELECT file_key, format, size_bytes FROM books WHERE id = ? AND status = 'ready' AND bibliography IS NULL")
    .bind(bookId).first<{ file_key: string; format: string | null; size_bytes: number }>();
  if (!book) return;
  try {
    if (book.format === 'pdf') {
      const { bibliography } = await parsePdfFromR2(env.BOOKS, book.file_key, book.size_bytes);
      await env.DB.prepare("UPDATE books SET bibliography = ?, bibliography_error = NULL WHERE id = ? AND status = 'ready' AND bibliography IS NULL")
        .bind(JSON.stringify(bibliography), bookId).run();
      return;
    }
    const file = await env.BOOKS.get(book.file_key);
    if (!file) throw new Error('file_missing');
    const { bibliography } = parseEpub(new Uint8Array(await file.arrayBuffer()), { skipCover: true });
    await env.DB.prepare("UPDATE books SET bibliography = ?, bibliography_error = NULL WHERE id = ? AND status = 'ready' AND bibliography IS NULL")
      .bind(JSON.stringify(bibliography), bookId).run();
  } catch (error) {
    await env.DB.prepare("UPDATE books SET bibliography_error = 'extraction_failed' WHERE id = ? AND status = 'ready' AND bibliography IS NULL").bind(bookId).run();
    throw error;
  }
}

/** Claim at most once per five minutes; a failed backfill must never prevent reading. */
export async function requestBibliography(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, bookId: string) {
  const t = now();
  const claim = await env.DB.prepare(`UPDATE books SET bibliography_attempted_at = ?, bibliography_error = NULL
    WHERE id = ? AND status = 'ready' AND bibliography IS NULL
    AND (bibliography_attempted_at IS NULL OR bibliography_attempted_at < ?)`)
    .bind(t, bookId, t - 5 * 60 * 1000).run();
  if (claim.meta.changes) enqueue(env, ctx, [{ type: 'metadata', bookId }]);
}

/** Backfill BGE-M3 embeddings for ready books that skipped vectorization while on the free tier. */
export async function enqueueUnindexedBooks(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  userId: string,
  bookId?: string,
): Promise<number> {
  if (!(await canEmbedBooks(env, userId))) return 0;
  const rows = bookId
    ? await env.DB.prepare(
        `SELECT id, chunk_count FROM books
         WHERE id = ?1 AND user_id = ?2 AND status = 'ready' AND chunk_count > 0 AND indexed_chunks < chunk_count`,
      )
        .bind(bookId, userId)
        .all<{ id: string; chunk_count: number }>()
    : await env.DB.prepare(
        `SELECT id, chunk_count FROM books
         WHERE user_id = ?1 AND status = 'ready' AND chunk_count > 0 AND indexed_chunks < chunk_count
         ORDER BY created_at DESC LIMIT 20`,
      )
        .bind(userId)
        .all<{ id: string; chunk_count: number }>();

  const msgs: IndexMessage[] = [];
  let queuedBooks = 0;
  const t = now();
  for (const b of rows.results) {
    const claimed = await env.DB.prepare(
      `UPDATE books SET status = 'indexing', updated_at = ?2
       WHERE id = ?1 AND status = 'ready' AND indexed_chunks < chunk_count`,
    )
      .bind(b.id, t)
      .run();
    if (claimed.meta.changes !== 1) continue;
    queuedBooks++;
    for (let from = 0; from < b.chunk_count; from += EMBED_BATCH) {
      msgs.push({ type: "embed", bookId: b.id, from, to: Math.min(b.chunk_count, from + EMBED_BATCH) });
    }
  }
  if (msgs.length > 0) enqueue(env, ctx, msgs);
  return queuedBooks;
}

/** Send messages to the queue, or (no queue bound) process them inline under `ctx.waitUntil`. */
export function enqueue(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, msgs: QueueableMessage[]) {
  if (msgs.length === 0) return;
  if (env.INDEX_QUEUE) {
    ctx.waitUntil(
      (async () => {
        for (let i = 0; i < msgs.length; i += 100) {
          await env.INDEX_QUEUE.sendBatch(msgs.slice(i, i + 100).map((body) => ({ body })));
        }
      })(),
    );
    return;
  }
  ctx.waitUntil(runInline(env, msgs));
}

export async function runInline(env: Env, msgs: QueueableMessage[]) {
  const pending = [...msgs];
  while (pending.length) {
    const m = pending.shift()!;
    try {
      if (m.type === 'douban') {
        await handleDoubanMessage(env, m);
      } else {
        pending.push(...(await handleIndexMessage(env, m)));
      }
    } catch (e) {
      if (m.type !== 'metadata' && m.type !== 'sync_shelf' && m.type !== 'douban') await markFailed(env, m.bookId, e instanceof Error ? e.message : String(e));
      return;
    }
  }
}

export async function indexQueueHandler(batch: MessageBatch<IndexMessage>, env: Env) {
  for (const message of batch.messages) {
    try {
      const follow = await handleIndexMessage(env, message.body);
      for (let i = 0; i < follow.length; i += 100) {
        await env.INDEX_QUEUE.sendBatch(follow.slice(i, i + 100).map((body) => ({ body })));
      }
      message.ack();
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.error(JSON.stringify({ message: "index job failed", attempt: message.attempts, bookId: message.body.bookId, error: err }));
      if (message.attempts >= 5) {
        if (message.body.type !== 'metadata' && message.body.type !== 'sync_shelf') await markFailed(env, message.body.bookId, err);
        message.ack();
      } else {
        message.retry({ delaySeconds: Math.min(60, 2 ** message.attempts * 2) });
      }
    }
  }
}
