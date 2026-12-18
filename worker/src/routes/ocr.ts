import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { FEATURE_ADMISSION_CREDITS, microToCredits, peakUsdToMicro } from '../../../shared/billing';
import {
  chunkOcrBatches,
  estimateOcrBilledPages,
  OCR_BATCH_SIZE,
  OCR_SPREAD_BATCH_SIZE,
  resolveOcrTargetPages,
  type OcrScope,
  type PdfOcrEstimate,
  type PdfOcrOptions,
} from '../../../shared/pdfOcr';
import type { PdfMeta } from '../../../shared/pdfProfile';
import { requireAuth, verifySigned, type AppEnv } from '../auth';
import { effectiveBillingMode, getCreditBalance, isBillingBypassed, requireCredits } from '../lib/billing';
import { enforceRateLimit, HttpError, newId, now, parseBody, safeJson } from '../lib/util';
import {
  handlePdfOcrMessage,
  OCR_STALE_AFTER_MS,
  ocrAssetKey,
  ocrMessageFor,
  parseJobOptions,
  parseTargetPages,
  readOcrJob,
  toOcrState,
} from '../ocr/jobs';
import { getDefaultOcrProvider } from '../ocr/provider';
import { ownedBook } from './books';

const ASSET_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;

const startSchema = z
  .object({
    scope: z.enum(['all', 'missing_only', 'ranges']).optional(),
    ranges: z.string().max(1000).optional(),
    splitSpread: z.boolean().optional(),
    resume: z.boolean().default(false),
  })
  .strict();

function defaultScopeFor(pdfProfile: string | null | undefined, missingTextPages: number[]): OcrScope {
  return pdfProfile === 'hybrid' && missingTextPages.length > 0 ? 'missing_only' : 'all';
}

function samePages(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export const ocr = new Hono<AppEnv>();
ocr.use('/:id/ocr*', requireAuth);
ocr.use('/:id/doc/assets/*', requireAuth);
ocr.use(
  '/:id/ocr*',
  bodyLimit({
    maxSize: 4096,
    onError: () => {
      throw new HttpError(413, 'too_large', 'Request too large');
    },
  }),
);

ocr.get('/:id/ocr/estimate', async (c) => {
  const book = await ownedBook(c, c.req.param('id'));
  if (book.format !== 'pdf') {
    throw new HttpError(400, 'invalid_request', 'OCR is only supported for PDF books');
  }
  const pageCount = book.page_count ?? 0;
  if (pageCount <= 0) {
    throw new HttpError(409, 'book_not_ready', 'PDF page count is not available yet');
  }

  const pdfMeta = safeJson<PdfMeta>(book.pdf_meta);
  const missingTextPages = pdfMeta?.missingTextPages ?? [];
  const spreadScanned = Boolean(pdfMeta?.spreadScanned);
  const rawScope = c.req.query('scope');
  const scope: OcrScope =
    rawScope === 'all' || rawScope === 'missing_only' || rawScope === 'ranges'
      ? rawScope
      : defaultScopeFor(book.pdf_profile, missingTextPages);
  const ranges = c.req.query('ranges') ?? '';
  const rawSplit = c.req.query('splitSpread');
  const splitSpread =
    rawSplit === '1' || rawSplit === 'true'
      ? true
      : rawSplit === '0' || rawSplit === 'false'
        ? false
        : spreadScanned;

  const targetPages = resolveOcrTargetPages({ scope, pageCount, missingTextPages, ranges });
  if (targetPages === null) {
    throw new HttpError(400, 'invalid_page_ranges', '页码范围格式无效或超出本书总页数。');
  }

  const provider = getDefaultOcrProvider(c.env);
  const usdPerPage = provider.usdPerPage();
  const creditsPerPage = microToCredits(peakUsdToMicro(usdPerPage));
  const billedPages = estimateOcrBilledPages(targetPages, splitSpread, pageCount);
  const estimatedMicro = peakUsdToMicro(billedPages * usdPerPage);
  const estimatedCredits = microToCredits(estimatedMicro);

  const user = c.get('user');
  const billingEnforced = effectiveBillingMode(c.env, user.email) === 'enforce' && !isBillingBypassed(user.email, c.env);
  const balance = await getCreditBalance(c.env.DB, user.id);
  const balanceCredits = microToCredits(balance.totalMicro);
  const previous = await readOcrJob(c.env, book.id);
  const prevPages = previous ? parseTargetPages(previous.target_pages_json) : [];
  const prevOpts = previous ? parseJobOptions(previous.options_json) : {};
  const prevStale = previous?.status === 'running' && now() - previous.updated_at > OCR_STALE_AFTER_MS;
  const canResume = Boolean(
    previous &&
      (previous.status === 'failed' || previous.status === 'canceled' || prevStale) &&
      previous.scope === scope &&
      Boolean(prevOpts.splitSpread) === splitSpread &&
      samePages(prevPages, targetPages) &&
      previous.completed_batches < previous.total_batches,
  );

  const remainingBilled = canResume && previous
    ? Math.max(0, billedPages - estimateOcrBilledPages(targetPages.slice(0, previous.completed_pages), splitSpread, pageCount))
    : billedPages;
  const remainingCredits = microToCredits(peakUsdToMicro(remainingBilled * usdPerPage));
  const affordable = !billingEnforced || balanceCredits >= remainingCredits;

  const res: PdfOcrEstimate = {
    provider: provider.name,
    model: provider.model,
    configured: provider.isConfigured(c.env),
    scope,
    targetPages,
    pageCount: targetPages.length,
    billedPages: canResume ? remainingBilled : billedPages,
    creditsPerPage,
    estimatedCredits: canResume ? remainingCredits : estimatedCredits,
    balanceCredits,
    affordable,
    billingEnforced,
    canResume,
    completedPages: canResume && previous ? previous.completed_pages : 0,
    missingTextPageCount: missingTextPages.length,
    spreadScanned,
    splitSpread,
  };
  return c.json(res);
});

ocr.get('/:id/ocr', async (c) => {
  const book = await ownedBook(c, c.req.param('id'));
  if (book.format !== 'pdf') {
    throw new HttpError(400, 'invalid_request', 'OCR is only supported for PDF books');
  }
  const job = await readOcrJob(c.env, book.id);
  return c.json(toOcrState(job, Boolean(book.ocr_doc_key)));
});

ocr.post('/:id/ocr', async (c) => {
  const book = await ownedBook(c, c.req.param('id'));
  const user = c.get('user');
  if (book.format !== 'pdf') {
    throw new HttpError(400, 'invalid_request', 'OCR is only supported for PDF books');
  }
  const pageCount = book.page_count ?? 0;
  if (pageCount <= 0) {
    throw new HttpError(409, 'book_not_ready', 'PDF page count is not available yet');
  }

  const provider = getDefaultOcrProvider(c.env);
  if (!provider.isConfigured(c.env)) {
    throw new HttpError(503, 'ocr_unavailable', '当前部署尚未配置云端 OCR 服务密钥。');
  }

  const input = await parseBody(c, startSchema);
  const previous = await readOcrJob(c.env, book.id);
  const t = now();

  // If a healthy job is already running, return its current state idempotently.
  if (previous && previous.status === 'running' && t - previous.updated_at <= OCR_STALE_AFTER_MS) {
    return c.json(toOcrState(previous, Boolean(book.ocr_doc_key)));
  }

  const pdfMeta = safeJson<PdfMeta>(book.pdf_meta);
  const missingTextPages = pdfMeta?.missingTextPages ?? [];
  const scope: OcrScope = input.scope ?? (input.resume && previous ? previous.scope : defaultScopeFor(book.pdf_profile, missingTextPages));
  const prevOpts = previous ? parseJobOptions(previous.options_json) : {};
  const splitSpread =
    input.splitSpread ??
    (input.resume && previous ? Boolean(prevOpts.splitSpread) : Boolean(pdfMeta?.spreadScanned));
  const readingDirection = pdfMeta?.readingDirection === 'rtl' ? 'rtl' : 'ltr';

  const prevPages = previous ? parseTargetPages(previous.target_pages_json) : [];
  const canReusePrevious = Boolean(
    input.resume &&
      previous &&
      (previous.status === 'failed' || previous.status === 'canceled' || (previous.status === 'running' && t - previous.updated_at > OCR_STALE_AFTER_MS)) &&
      previous.completed_batches < previous.total_batches &&
      (!input.scope || input.scope === previous.scope) &&
      (input.splitSpread === undefined || input.splitSpread === Boolean(prevOpts.splitSpread)),
  );

  const targetPages = canReusePrevious
    ? prevPages
    : resolveOcrTargetPages({ scope, pageCount, missingTextPages, ranges: input.ranges });

  if (targetPages === null) {
    throw new HttpError(400, 'invalid_page_ranges', '页码范围格式无效或超出本书总页数。');
  }
  if (targetPages.length === 0) {
    throw new HttpError(400, 'ocr_no_target_pages', '未检测到缺字或扫描页。');
  }

  const usdPerPage = provider.usdPerPage();
  const billedPages = estimateOcrBilledPages(targetPages, splitSpread, pageCount);
  const estimatedMicro = peakUsdToMicro(billedPages * usdPerPage);
  const creditsPerPage = microToCredits(peakUsdToMicro(usdPerPage));
  const batchCapPages = splitSpread ? OCR_SPREAD_BATCH_SIZE * 2 : OCR_BATCH_SIZE;
  const remainingBilled = canReusePrevious && previous
    ? Math.max(1, billedPages - estimateOcrBilledPages(targetPages.slice(0, previous.completed_pages), splitSpread, pageCount))
    : billedPages;
  const minCredits = Math.max(
    FEATURE_ADMISSION_CREDITS.pdf_ocr,
    microToCredits(peakUsdToMicro(Math.min(remainingBilled, batchCapPages) * usdPerPage)),
  );
  // Ensure minCredits never exceeds the actual full remaining cost for tiny jobs while still >= 1 page admission.
  const admissionCredits = Math.min(minCredits, Math.max(creditsPerPage, microToCredits(peakUsdToMicro(remainingBilled * usdPerPage))));

  await requireCredits(c.env, user, 'pdf_ocr', { minCredits: admissionCredits });
  await enforceRateLimit(c.env.DB, `ocr:minute:${user.id}`, 4, 60);
  await enforceRateLimit(c.env.DB, `ocr:day:${user.id}`, 30, 86400);

  const attemptId = newId();
  let claimed = false;

  if (canReusePrevious && previous) {
    const res = await c.env.DB.prepare(
      `UPDATE pdf_ocr_jobs
       SET status = 'running', attempt_id = ?3, batch_started_at = NULL, error_code = NULL, updated_at = ?4
       WHERE book_id = ?1 AND attempt_id = ?2
         AND (status IN ('failed', 'canceled') OR (status = 'running' AND updated_at < ?5))`,
    )
      .bind(book.id, previous.attempt_id, attemptId, t, t - OCR_STALE_AFTER_MS)
      .run();
    claimed = res.meta.changes === 1;
  } else {
    const batches = chunkOcrBatches(targetPages, splitSpread);
    const options: PdfOcrOptions = { splitSpread, readingDirection };
    const operationId = newId();
    if (previous) {
      const res = await c.env.DB.prepare(
        `UPDATE pdf_ocr_jobs
         SET operation_id = ?3, attempt_id = ?4, provider = ?5, model = ?6, scope = ?7,
             target_pages_json = ?8, options_json = ?9, status = 'running',
             total_pages = ?10, total_batches = ?11, completed_batches = 0, completed_pages = 0,
             estimated_micro = ?12, charged_micro = 0, batch_started_at = NULL,
             created_at = ?13, updated_at = ?13, error_code = NULL
         WHERE book_id = ?1 AND attempt_id = ?2
           AND (status IN ('ready', 'failed', 'canceled') OR (status = 'running' AND updated_at < ?14))`,
      )
        .bind(
          book.id,
          previous.attempt_id,
          operationId,
          attemptId,
          provider.name,
          provider.model,
          scope,
          JSON.stringify(targetPages),
          JSON.stringify(options),
          targetPages.length,
          batches.length,
          estimatedMicro,
          t,
          t - OCR_STALE_AFTER_MS,
        )
        .run();
      claimed = res.meta.changes === 1;
    } else {
      const res = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO pdf_ocr_jobs (
           book_id, user_id, operation_id, attempt_id, provider, model, scope,
           target_pages_json, options_json, status, total_pages, total_batches,
           completed_batches, completed_pages, estimated_micro, charged_micro,
           batch_started_at, created_at, updated_at, error_code
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'running', ?10, ?11, 0, 0, ?12, 0, NULL, ?13, ?13, NULL)`,
      )
        .bind(
          book.id,
          user.id,
          operationId,
          attemptId,
          provider.name,
          provider.model,
          scope,
          JSON.stringify(targetPages),
          JSON.stringify(options),
          targetPages.length,
          batches.length,
          estimatedMicro,
          t,
        )
        .run();
      claimed = res.meta.changes === 1;
    }
  }

  const job = await readOcrJob(c.env, book.id);
  if (claimed && job) {
    const msg = ocrMessageFor(job);
    if (c.env.INDEX_QUEUE) {
      try {
        await c.env.INDEX_QUEUE.send(msg);
      } catch {
        await c.env.DB.prepare(
          `UPDATE pdf_ocr_jobs SET status = 'failed', error_code = 'ocr_queue', batch_started_at = NULL, updated_at = ?3
           WHERE book_id = ?1 AND attempt_id = ?2 AND batch_started_at IS NULL`,
        )
          .bind(book.id, attemptId, now())
          .run();
      }
    } else {
      c.executionCtx.waitUntil(handlePdfOcrMessage(c.env, msg).catch(() => undefined));
    }
  }

  c.set('costBookId', book.id);
  return c.json(toOcrState(await readOcrJob(c.env, book.id), Boolean(book.ocr_doc_key)), 202);
});

ocr.post('/:id/ocr/cancel', async (c) => {
  const book = await ownedBook(c, c.req.param('id'));
  if (book.format !== 'pdf') {
    throw new HttpError(400, 'invalid_request', 'OCR is only supported for PDF books');
  }
  await c.env.DB.prepare(
    `UPDATE pdf_ocr_jobs SET status = 'canceled', batch_started_at = NULL, updated_at = ?3
     WHERE book_id = ?1 AND user_id = ?2 AND status = 'running'`,
  )
    .bind(book.id, c.get('user').id, now())
    .run();
  return c.json(toOcrState(await readOcrJob(c.env, book.id), Boolean(book.ocr_doc_key)));
});

/** Serve OCR-extracted images stored under `users/{userId}/books/{bookId}/doc/assets/{assetId}`. */
ocr.get('/:id/doc/assets/:assetId', async (c) => {
  const book = await ownedBook(c, c.req.param('id'));
  const assetId = c.req.param('assetId');
  if (!ASSET_ID_RE.test(assetId) || assetId.includes('..')) {
    throw new HttpError(400, 'invalid_asset', 'Invalid asset identifier');
  }
  const obj = await c.env.BOOKS.get(ocrAssetKey(book.user_id, book.id, assetId));
  if (!obj) throw new HttpError(404, 'asset_not_found', 'Asset not found');
  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType ?? 'image/jpeg',
      'cache-control': 'private, max-age=86400',
    },
  });
});

/**
 * Short-lived HMAC-signed PDF source route for external OCR providers (e.g. Mistral OCR document_url).
 * Mounted outside session auth; strictly scoped to a single active running OCR operation.
 */
export const ocrSource = new Hono<AppEnv>();

ocrSource.get('/:bookId', async (c) => {
  const token = c.req.query('token');
  if (!token || !c.env.SESSION_SECRET) {
    throw new HttpError(403, 'invalid_token', 'Invalid or expired OCR source token');
  }
  const verified = await verifySigned(c.env.SESSION_SECRET, token);
  if (!verified) {
    throw new HttpError(403, 'invalid_token', 'Invalid or expired OCR source token');
  }
  const parts = verified.split(':');
  if (parts.length !== 4) {
    throw new HttpError(403, 'invalid_token', 'Invalid or expired OCR source token');
  }
  const [bookId, userId, operationId, expStr] = parts;
  const expiresAt = Number(expStr);
  if (bookId !== c.req.param('bookId') || !Number.isFinite(expiresAt) || expiresAt < now()) {
    throw new HttpError(403, 'invalid_token', 'Invalid or expired OCR source token');
  }

  const job = await c.env.DB.prepare(
    `SELECT book_id FROM pdf_ocr_jobs
     WHERE book_id = ?1 AND user_id = ?2 AND operation_id = ?3 AND status = 'running'`,
  )
    .bind(bookId, userId, operationId)
    .first<{ book_id: string }>();
  if (!job) {
    throw new HttpError(403, 'invalid_token', 'OCR job is not active');
  }

  const book = await c.env.DB.prepare(
    `SELECT file_key FROM books WHERE id = ?1 AND user_id = ?2 AND format = 'pdf' AND status != 'deleting'`,
  )
    .bind(bookId, userId)
    .first<{ file_key: string }>();
  if (!book) {
    throw new HttpError(404, 'file_missing', 'File missing');
  }

  const range = c.req.header('range');
  const obj = await c.env.BOOKS.get(book.file_key, range ? { range: c.req.raw.headers } : undefined);
  if (!obj || !('body' in obj) || !obj.body) {
    throw new HttpError(404, 'file_missing', 'File missing');
  }

  const headers = new Headers({
    'content-type': 'application/pdf',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
  });
  if (range && obj.range && 'offset' in obj.range) {
    const off = obj.range.offset ?? 0;
    const len = obj.range.length ?? obj.size - off;
    headers.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
    headers.set('content-length', String(len));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { headers });
});
