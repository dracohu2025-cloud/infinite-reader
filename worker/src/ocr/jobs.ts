import { canonicalChapterPlainText, type CanonicalDocV1 } from '../../../shared/canonicalDoc';
import { microToCredits, peakUsdToMicro } from '../../../shared/billing';
import {
  chunkOcrBatches,
  type OcrScope,
  type PdfOcrOptions,
  type PdfOcrState,
} from '../../../shared/pdfOcr';
import type { PdfMeta } from '../../../shared/pdfProfile';
import { signValue } from '../auth';
import { canEmbedBooks, requireCredits } from '../lib/billing';
import { createCostMeter } from '../lib/costMeter';
import { HttpError, now, safeJson } from '../lib/util';
import { chunkText } from '../pipeline/chunk';
import { deleteBookIndex, EMBED_BATCH, type IndexMessage } from '../pipeline';
import { deleteBookDerivedObjects, loadCanonicalDoc } from '../pipeline/source';
import { assembleOcrCanonicalDoc } from './assemble';
import { buildOcrBatchPdf } from './pdfSplit';
import { getDefaultOcrProvider, type OcrStoredImageRef, type OcrStoredPageResult } from './provider';

export const OCR_STALE_AFTER_MS = 10 * 60_000;
const SIGNED_URL_TTL_MS = 5 * 60_000;
const INSERT_ROWS = 11;
const STATEMENTS_PER_BATCH = 40;

export interface PdfOcrMessage {
  type: 'pdf_ocr';
  bookId: string;
  operationId: string;
  attemptId: string;
  batch: number;
}

export interface PdfOcrJobRow {
  book_id: string;
  user_id: string;
  operation_id: string;
  attempt_id: string;
  provider: string;
  model: string;
  scope: OcrScope;
  target_pages_json: string;
  options_json: string | null;
  status: 'running' | 'ready' | 'failed' | 'canceled';
  total_pages: number;
  total_batches: number;
  completed_batches: number;
  completed_pages: number;
  estimated_micro: number;
  charged_micro: number;
  batch_started_at: number | null;
  created_at: number;
  updated_at: number;
  error_code: string | null;
}

interface ActivePdfBookRow {
  id: string;
  user_id: string;
  file_key: string;
  title: string;
  author: string | null;
  language: string | null;
  page_count: number | null;
  pdf_meta: string | null;
  text_doc_key: string | null;
  ocr_doc_key: string | null;
  toc: string | null;
}

export const ocrPrefix = (userId: string, bookId: string) => `users/${userId}/books/${bookId}/ocr/`;
export const ocrBatchKey = (job: Pick<PdfOcrJobRow, 'user_id' | 'book_id' | 'operation_id'>, batch: number) =>
  `${ocrPrefix(job.user_id, job.book_id)}${job.operation_id}/b-${batch}.json`;
export const ocrDocKey = (userId: string, bookId: string) =>
  `users/${userId}/books/${bookId}/doc/ocr.v1.json`;
export const ocrAssetKey = (userId: string, bookId: string, assetId: string) =>
  `users/${userId}/books/${bookId}/doc/assets/${assetId}`;

export function readOcrJob(env: Env, bookId: string): Promise<PdfOcrJobRow | null> {
  return env.DB.prepare('SELECT * FROM pdf_ocr_jobs WHERE book_id = ?1').bind(bookId).first<PdfOcrJobRow>();
}

export function parseJobOptions(raw: string | null | undefined): PdfOcrOptions {
  const parsed = safeJson<PdfOcrOptions>(raw);
  if (!parsed || typeof parsed !== 'object') return {};
  return {
    splitSpread: Boolean(parsed.splitSpread),
    readingDirection: parsed.readingDirection === 'rtl' ? 'rtl' : 'ltr',
  };
}

export function parseTargetPages(raw: string): number[] {
  const parsed = safeJson<unknown>(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1);
}

export function ocrMessageFor(job: Pick<PdfOcrJobRow, 'book_id' | 'operation_id' | 'attempt_id' | 'completed_batches'>): PdfOcrMessage {
  return {
    type: 'pdf_ocr',
    bookId: job.book_id,
    operationId: job.operation_id,
    attemptId: job.attempt_id,
    batch: job.completed_batches,
  };
}

export function toOcrState(job: PdfOcrJobRow | null, hasOcrDoc: boolean): PdfOcrState {
  if (!job) {
    return {
      status: hasOcrDoc ? 'ready' : 'missing',
      totalPages: 0,
      completedPages: 0,
      totalBatches: 0,
      completedBatches: 0,
      estimatedCredits: 0,
      chargedCredits: 0,
      hasOcrDoc,
    };
  }
  const opts = parseJobOptions(job.options_json);
  const stale = job.status === 'running' && now() - job.updated_at > OCR_STALE_AFTER_MS;
  return {
    status: stale ? 'interrupted' : job.status,
    provider: job.provider,
    model: job.model,
    scope: job.scope,
    splitSpread: Boolean(opts.splitSpread),
    totalPages: job.total_pages,
    completedPages: job.completed_pages,
    totalBatches: job.total_batches,
    completedBatches: job.completed_batches,
    estimatedCredits: microToCredits(job.estimated_micro),
    chargedCredits: microToCredits(job.charged_micro),
    hasOcrDoc,
    errorCode: job.error_code,
    updatedAt: job.updated_at,
  };
}

export async function mintSignedOcrSourceUrl(env: Env, job: PdfOcrJobRow): Promise<string | null> {
  const base = (env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base || !/^https:\/\//i.test(base) || /:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::|\/|$)/i.test(base)) {
    return null;
  }
  if (!env.SESSION_SECRET) return null;
  const expiresAt = now() + SIGNED_URL_TTL_MS;
  const payload = `${job.book_id}:${job.user_id}:${job.operation_id}:${expiresAt}`;
  const token = await signValue(env.SESSION_SECRET, payload);
  return `${base}/api/ocr-source/${encodeURIComponent(job.book_id)}?token=${encodeURIComponent(token)}`;
}

async function activePdfBook(env: Env, job: Pick<PdfOcrJobRow, 'book_id' | 'user_id'>): Promise<ActivePdfBookRow | null> {
  return env.DB.prepare(
    `SELECT id, user_id, file_key, title, author, language, page_count, pdf_meta, text_doc_key, ocr_doc_key, toc
     FROM books WHERE id = ?1 AND user_id = ?2 AND format = 'pdf' AND status != 'deleting'`,
  )
    .bind(job.book_id, job.user_id)
    .first<ActivePdfBookRow>();
}

function extForMime(mime: 'image/jpeg' | 'image/png' | 'image/webp'): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

function sanitizeAssetPart(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'img';
}

async function saveBatchObject(env: Env, job: PdfOcrJobRow, batch: number, pages: OcrStoredPageResult[]) {
  await env.BOOKS.put(ocrBatchKey(job, batch), JSON.stringify(pages), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
  if (!(await activePdfBook(env, job))) {
    await deleteBookDerivedObjects(env.BOOKS, job.user_id, job.book_id);
    throw new HttpError(404, 'not_found', 'Book not found');
  }
}

async function enqueueMessages(env: Env, messages: (PdfOcrMessage | IndexMessage)[]) {
  if (messages.length === 0) return;
  if (env.INDEX_QUEUE) {
    if (messages.length === 1) {
      await env.INDEX_QUEUE.send(messages[0]!);
    } else {
      for (let i = 0; i < messages.length; i += 100) {
        await env.INDEX_QUEUE.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
      }
    }
    return;
  }
  // Inline fallback when running without an INDEX_QUEUE binding.
  for (const m of messages) {
    if (m.type === 'pdf_ocr') await handlePdfOcrMessage(env, m);
  }
}

async function finalizeOcrJob(env: Env, job: PdfOcrJobRow, book: ActivePdfBookRow) {
  const allPages: OcrStoredPageResult[] = [];
  for (let b = 0; b < job.total_batches; b++) {
    const obj = await env.BOOKS.get(ocrBatchKey(job, b));
    if (!obj) throw new Error(`Missing completed OCR batch ${b}`);
    const parsed = await obj.json<OcrStoredPageResult[]>();
    allPages.push(...parsed);
  }

  const targetPages = parseTargetPages(job.target_pages_json);
  const existingTextDoc: CanonicalDocV1 | null =
    job.scope !== 'all' && book.text_doc_key
      ? await loadCanonicalDoc(env, { text_doc_key: book.text_doc_key, ocr_doc_key: null })
      : null;

  const pdfMeta = safeJson<PdfMeta>(book.pdf_meta);
  const existingToc = safeJson<{ title?: string; sourcePage?: number; level?: number }[]>(book.toc) ?? [];
  const outline = existingToc
    .filter((item): item is { title: string; sourcePage: number; level?: number } =>
      typeof item?.title === 'string' && typeof item?.sourcePage === 'number' && item.sourcePage >= 1,
    )
    .map((item) => ({ title: item.title, pageNumber: item.sourcePage, level: item.level ?? 0 }));

  const doc = assembleOcrCanonicalDoc({
    pages: allPages,
    existingTextDoc,
    ocrPages: targetPages,
    meta: {
      title: book.title,
      author: book.author,
      language: book.language,
      pageCount: book.page_count ?? Math.max(1, ...targetPages),
      writingMode: pdfMeta?.writingMode,
      readingDirection: pdfMeta?.readingDirection,
    },
    outline,
  });

  const finalKey = ocrDocKey(job.user_id, job.book_id);
  await env.BOOKS.put(finalKey, JSON.stringify(doc), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  if (!(await activePdfBook(env, job))) {
    await deleteBookDerivedObjects(env.BOOKS, job.user_id, job.book_id);
    return;
  }

  // Rebuild chunks & re-trigger BGE-M3 Vectorize indexing for RAG + Shelf Search.
  await deleteBookIndex(env, job.book_id);
  const rows: unknown[][] = [];
  let ordinal = 0;
  for (const ch of doc.chapters) {
    const plain = canonicalChapterPlainText(ch);
    if (!plain) continue;
    for (const c of chunkText(plain)) {
      rows.push([`${job.book_id}:${ordinal}`, job.book_id, ordinal, ch.index, ch.title, ch.href, c.start, c.end, c.text]);
      ordinal++;
    }
  }

  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += INSERT_ROWS) {
    const part = rows.slice(i, i + INSERT_ROWS);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO chunks (id, book_id, ordinal, chapter_index, chapter_title, chapter_href, char_start, char_end, text) VALUES ${part
          .map(() => '(?,?,?,?,?,?,?,?,?)')
          .join(',')}`,
      ).bind(...part.flat()),
    );
  }
  for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
    await env.DB.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH));
  }

  const shouldEmbed = await canEmbedBooks(env, job.user_id);
  const nextBookStatus = shouldEmbed && rows.length > 0 ? 'indexing' : 'ready';
  const t = now();

  await env.DB.prepare(
    `UPDATE books SET ocr_doc_key = ?2, default_view = 'original', toc = ?3, chapter_count = ?4,
       chunk_count = ?5, indexed_chunks = 0, shelf_indexed_chunks = 0, shelf_sync_attempted_at = NULL,
       status = ?6, error = NULL, updated_at = ?7
     WHERE id = ?1 AND status != 'deleting'`,
  )
    .bind(job.book_id, finalKey, JSON.stringify(doc.toc), doc.chapters.length, rows.length, nextBookStatus, t)
    .run();

  await env.DB.prepare(
    `UPDATE pdf_ocr_jobs SET status = 'ready', batch_started_at = NULL, error_code = NULL, updated_at = ?3
     WHERE book_id = ?1 AND attempt_id = ?2 AND status = 'running'`,
  )
    .bind(job.book_id, job.attempt_id, t)
    .run();

  if (!(await activePdfBook(env, job))) {
    await deleteBookDerivedObjects(env.BOOKS, job.user_id, job.book_id);
    await deleteBookIndex(env, job.book_id);
    return;
  }

  if (shouldEmbed && rows.length > 0 && env.INDEX_QUEUE) {
    const embedMsgs: IndexMessage[] = [];
    for (let from = 0; from < rows.length; from += EMBED_BATCH) {
      embedMsgs.push({ type: 'embed', bookId: job.book_id, from, to: Math.min(rows.length, from + EMBED_BATCH) });
    }
    for (let i = 0; i < embedMsgs.length; i += 100) {
      await env.INDEX_QUEUE.sendBatch(embedMsgs.slice(i, i + 100).map((body) => ({ body })));
    }
  }
}

async function advanceOcrJob(env: Env, job: PdfOcrJobRow) {
  const current = await readOcrJob(env, job.book_id);
  if (!current || current.status !== 'running' || current.attempt_id !== job.attempt_id) return;
  if (current.completed_batches < current.total_batches) {
    await enqueueMessages(env, [ocrMessageFor(current)]);
    return;
  }
  const book = await activePdfBook(env, current);
  if (!book) return;
  await finalizeOcrJob(env, current, book);
}

async function processOcrBatch(env: Env, job: PdfOcrJobRow, message: PdfOcrMessage) {
  const book = await activePdfBook(env, job);
  if (!book) return;

  if (message.batch < job.completed_batches) {
    await advanceOcrJob(env, job);
    return;
  }
  if (message.batch !== job.completed_batches) return;
  if (job.completed_batches >= job.total_batches) {
    await finalizeOcrJob(env, job, book);
    return;
  }

  const batch = job.completed_batches;
  const opts = parseJobOptions(job.options_json);
  const targetPages = parseTargetPages(job.target_pages_json);
  const batches = chunkOcrBatches(targetPages, Boolean(opts.splitSpread));
  const batchPages = batches[batch];
  if (!batchPages || batchPages.length === 0) {
    await finalizeOcrJob(env, job, book);
    return;
  }

  // Idempotency: if this batch was already paid & stored in R2 (e.g. crash before D1 commit), reuse it without billing again.
  const cached = await env.BOOKS.get(ocrBatchKey(job, batch));
  let batchChargedMicro = 0;

  if (!cached) {
    const provider = getDefaultOcrProvider(env);
    if (!provider.isConfigured(env)) {
      throw new HttpError(503, 'ocr_unavailable', '当前部署尚未配置云端 OCR 服务密钥。');
    }

    await requireCredits(env, { id: job.user_id }, 'pdf_ocr', { minCredits: 0.001 });

    // Atomic single-flight lease claim: at most one paid upstream OCR request per batch/attempt.
    const tClaim = now();
    const claim = await env.DB.prepare(
      `UPDATE pdf_ocr_jobs SET batch_started_at = ?4, updated_at = ?4
       WHERE book_id = ?1 AND attempt_id = ?2 AND status = 'running' AND completed_batches = ?3 AND batch_started_at IS NULL`,
    )
      .bind(job.book_id, job.attempt_id, batch, tClaim)
      .run();
    if (claim.meta.changes !== 1) return;

    const splitSpread = Boolean(opts.splitSpread);
    const readingDirection = opts.readingDirection ?? 'ltr';
    const signedPdfUrl = splitSpread || provider.requiresSubsetPdf ? null : await mintSignedOcrSourceUrl(env, job);

    let pdfBytes: Uint8Array | undefined;
    let pageMap: { pdfPage: number; subIndex?: number; sourceCrop?: [number, number, number, number] }[] | undefined;

    if (!signedPdfUrl) {
      const obj = await env.BOOKS.get(book.file_key);
      if (!obj) throw new HttpError(404, 'ocr_source_missing', 'PDF file missing from storage');
      const rawBytes = new Uint8Array(await obj.arrayBuffer());
      try {
        const built = await buildOcrBatchPdf(rawBytes, batchPages, { splitSpread, readingDirection });
        pdfBytes = built.bytes;
        pageMap = built.pageMap;
      } catch {
        // Fallback for non-standard PDFs that pdf-lib cannot rewrite: send original bytes if small enough.
        pdfBytes = rawBytes;
        pageMap = undefined;
      }
    }

    const response = await provider.recognizeBatch(env, {
      bookId: job.book_id,
      userId: job.user_id,
      fileKey: book.file_key,
      signedPdfUrl,
      pdfBytes,
      pages: batchPages,
      pageMap,
      splitSpread,
      readingDirection,
      usageContext: {
        operationId: job.operation_id,
        userId: job.user_id,
        bookId: job.book_id,
      },
    });

    batchChargedMicro = peakUsdToMicro(response.billedPages * provider.usdPerPage());

    // Store extracted OCR images into R2 under `doc/assets/` and replace binary buffers with asset IDs.
    const storedPages: OcrStoredPageResult[] = [];
    for (const page of response.pages) {
      const storedImages: OcrStoredImageRef[] = [];
      for (let idx = 0; idx < page.images.length; idx++) {
        const img = page.images[idx]!;
        const subTag = page.subIndex !== undefined ? `s${page.subIndex}-` : '';
        const assetId = `p${page.pdfPage}-${subTag}${idx}-${sanitizeAssetPart(img.id)}.${extForMime(img.mime)}`;
        await env.BOOKS.put(ocrAssetKey(job.user_id, job.book_id, assetId), img.bytes, {
          httpMetadata: { contentType: img.mime },
        });
        storedImages.push({
          sourceId: img.id,
          assetId,
          ...(img.width ? { width: img.width } : {}),
          ...(img.height ? { height: img.height } : {}),
          ...(img.bbox ? { bbox: img.bbox } : {}),
        });
      }
      storedPages.push({
        pdfPage: page.pdfPage,
        ...(page.subIndex !== undefined ? { subIndex: page.subIndex } : {}),
        ...(page.sourceCrop ? { sourceCrop: page.sourceCrop } : {}),
        markdown: page.markdown,
        images: storedImages,
      });
    }

    await saveBatchObject(env, job, batch, storedPages);
  }

  // Record batch completion unconditionally on matching attempt_id/batch so even a racing Cancel preserves paid progress.
  await env.DB.prepare(
    `UPDATE pdf_ocr_jobs
     SET completed_batches = completed_batches + 1,
         completed_pages = MIN(total_pages, completed_pages + ?4),
         charged_micro = charged_micro + ?5,
         batch_started_at = NULL,
         updated_at = ?6
     WHERE book_id = ?1 AND attempt_id = ?2 AND completed_batches = ?3`,
  )
    .bind(job.book_id, job.attempt_id, batch, batchPages.length, batchChargedMicro, now())
    .run();

  await advanceOcrJob(env, job);
}

export async function handlePdfOcrMessage(input: Env, message: PdfOcrMessage) {
  const meter = createCostMeter(input);
  const env = meter.env;
  const started = Date.now();
  const job = await readOcrJob(env, message.bookId);
  if (!job || job.status !== 'running' || job.operation_id !== message.operationId || job.attempt_id !== message.attemptId) {
    return;
  }
  let status = 'succeeded';
  try {
    await processOcrBatch(env, job, message);
  } catch (error) {
    status = 'failed';
    if (!(error instanceof HttpError)) throw error;
    await env.DB.prepare(
      `UPDATE pdf_ocr_jobs SET status = 'failed', error_code = ?3, batch_started_at = NULL, updated_at = ?4
       WHERE book_id = ?1 AND attempt_id = ?2 AND status = 'running'`,
    )
      .bind(job.book_id, job.attempt_id, error.code, now())
      .run();
  } finally {
    await meter.finish(job.user_id, job.book_id, 'PDF OCR 识别后台任务', started, status);
  }
}
