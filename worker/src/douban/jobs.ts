import type { BookBibliography } from '../../../shared/bibliography';
import { doubanSubjectUrl, DOUBAN_RESOLVER_VERSION, type DoubanRatingStatus, type DoubanRecord, type DoubanSummary } from '../../../shared/douban';
import { primaryDatabase } from '../lib/readReplication';
import { newId, now, safeJson } from '../lib/util';
import { deepseekFetchSubject, resolveBookDouban } from './lookup';

export interface DoubanMessage {
  type: 'douban';
  bookId: string;
  force?: boolean;
}

export interface DoubanRowFields {
  douban_status?: string | null;
  douban_subject_id?: string | null;
  douban_rating?: number | null;
  douban_rating_count?: number | null;
  douban_match_kind?: string | null;
  douban_volume_label?: string | null;
  douban_fetched_at?: number | null;
  douban_attempted_at?: number | null;
  douban_error?: string | null;
  douban_data?: string | null;
}

const RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 60 * 1000;

export function doubanSummaryFromRow(r: DoubanRowFields): DoubanSummary | null {
  if (!r.douban_status) return null;
  return {
    status: r.douban_status as DoubanRatingStatus,
    subjectId: r.douban_subject_id ?? null,
    url: r.douban_subject_id ? doubanSubjectUrl(r.douban_subject_id) : null,
    rating: typeof r.douban_rating === 'number' ? r.douban_rating : null,
    ratingCount: typeof r.douban_rating_count === 'number' ? r.douban_rating_count : null,
    matchKind: (r.douban_match_kind as DoubanSummary['matchKind']) ?? null,
    volumeLabel: r.douban_volume_label ?? null,
    fetchedAt: r.douban_fetched_at ?? null,
  };
}

export function doubanRecordFromRow(r: DoubanRowFields): DoubanRecord | null {
  const parsed = safeJson(r.douban_data) as Partial<DoubanRecord> | null;
  if (parsed && typeof parsed === 'object' && parsed.status) {
    return {
      status: (r.douban_status as DoubanRatingStatus) ?? parsed.status,
      subjectId: r.douban_subject_id ?? parsed.subjectId ?? null,
      url: r.douban_subject_id ? doubanSubjectUrl(r.douban_subject_id) : (parsed.url ?? null),
      rating: typeof r.douban_rating === 'number' ? r.douban_rating : (parsed.rating ?? null),
      ratingCount: typeof r.douban_rating_count === 'number' ? r.douban_rating_count : (parsed.ratingCount ?? null),
      matchKind: (r.douban_match_kind as DoubanRecord['matchKind']) ?? parsed.matchKind ?? null,
      volumeLabel: r.douban_volume_label ?? parsed.volumeLabel ?? null,
      fetchedAt: r.douban_fetched_at ?? parsed.fetchedAt ?? null,
      title: parsed.title ?? null,
      publisher: parsed.publisher ?? null,
      pubDate: parsed.pubDate ?? null,
      isbn: parsed.isbn ?? null,
      translators: Array.isArray(parsed.translators) ? parsed.translators : [],
      candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
      volumes: Array.isArray(parsed.volumes) ? parsed.volumes : [],
      worksUrl: parsed.worksUrl ?? null,
      attemptedAt: r.douban_attempted_at ?? parsed.attemptedAt ?? null,
      error: r.douban_error ?? parsed.error ?? null,
      confirmedByUser: Boolean(parsed.confirmedByUser),
      resolverVersion: parsed.resolverVersion ?? DOUBAN_RESOLVER_VERSION,
    };
  }
  const summary = doubanSummaryFromRow(r);
  if (!summary) return null;
  return {
    ...summary,
    title: null,
    publisher: null,
    pubDate: null,
    isbn: null,
    translators: [],
    candidates: [],
    volumes: [],
    worksUrl: null,
    attemptedAt: r.douban_attempted_at ?? null,
    error: r.douban_error ?? null,
    confirmedByUser: false,
    resolverVersion: DOUBAN_RESOLVER_VERSION,
  };
}

export async function saveDoubanRecord(env: Env, bookId: string, record: DoubanRecord) {
  await primaryDatabase(env.DB)
    .prepare(
      `UPDATE books SET
         douban_status = ?2,
         douban_subject_id = ?3,
         douban_rating = ?4,
         douban_rating_count = ?5,
         douban_match_kind = ?6,
         douban_volume_label = ?7,
         douban_fetched_at = ?8,
         douban_attempted_at = ?9,
         douban_error = ?10,
         douban_data = ?11
       WHERE id = ?1 AND status != 'deleting'`,
    )
    .bind(
      bookId,
      record.status,
      record.subjectId,
      record.rating,
      record.ratingCount,
      record.matchKind,
      record.volumeLabel,
      record.fetchedAt,
      record.attemptedAt ?? now(),
      record.error,
      JSON.stringify(record),
    )
    .run();
}

export async function clearDoubanRecord(env: Env, bookId: string) {
  await primaryDatabase(env.DB)
    .prepare(
      `UPDATE books SET
         douban_status = NULL,
         douban_subject_id = NULL,
         douban_rating = NULL,
         douban_rating_count = NULL,
         douban_match_kind = NULL,
         douban_volume_label = NULL,
         douban_fetched_at = NULL,
         douban_attempted_at = NULL,
         douban_error = NULL,
         douban_data = NULL
       WHERE id = ?1 AND status != 'deleting'`,
    )
    .bind(bookId)
    .run();
}

export function doubanEnabled(env: Pick<Env, 'DEEPSEEK_API_KEY'> & { DOUBAN_ENABLED?: string }): boolean {
  return Boolean(env.DEEPSEEK_API_KEY) && env.DOUBAN_ENABLED === 'true';
}

/** Handle one isolated Douban lookup queue message. Never fails the book itself. */
export async function handleDoubanMessage(env: Env, msg: DoubanMessage): Promise<void> {
  if (!doubanEnabled(env as Env & { DOUBAN_ENABLED?: string })) return;
  const primary = primaryDatabase(env.DB);
  const book = await primary
    .prepare(
      `SELECT id, user_id, title, author, language, filename, bibliography, douban_status, douban_subject_id, douban_data, douban_attempted_at
       FROM books WHERE id = ?1 AND status != 'deleting'`,
    )
    .bind(msg.bookId)
    .first<{
      id: string;
      user_id: string;
      title: string;
      author: string | null;
      language: string | null;
      filename: string | null;
      bibliography: string | null;
      douban_status: string | null;
      douban_subject_id: string | null;
      douban_data: string | null;
      douban_attempted_at: number | null;
    }>();
  if (!book) return;

  const existing = doubanRecordFromRow(book);
  // Preserve manual user confirmation on background retries; explicit force refresh refreshes the pinned subject directly.
  if (existing?.confirmedByUser && existing.subjectId) {
    if (!msg.force) return;
    await refreshPinnedSubject(env, book.user_id, book.id, existing);
    return;
  }
  if (!msg.force && book.douban_status && book.douban_status !== 'pending' && book.douban_status !== 'unavailable') {
    return;
  }

  try {
    const bibliography = safeJson(book.bibliography) as BookBibliography | null;
    const record = await resolveBookDouban(
      env,
      {
        id: book.id,
        userId: book.user_id,
        title: book.title,
        author: book.author,
        language: book.language,
        filename: book.filename,
        bibliography,
      },
      newId(),
      { bypassCache: Boolean(msg.force) },
    );
    // Double-check a concurrent user confirmation didn't win while we were querying DeepSeek.
    const latest = await primary
      .prepare("SELECT status, douban_data FROM books WHERE id = ?1 AND status != 'deleting'")
      .bind(book.id)
      .first<{ status: string; douban_data: string | null }>();
    if (!latest) return;
    const latestParsed = safeJson(latest.douban_data) as Partial<DoubanRecord> | null;
    if (latestParsed?.confirmedByUser) return;
    await saveDoubanRecord(env, book.id, record);
  } catch (err) {
    const code = err instanceof Error ? err.message.slice(0, 80) : 'douban_unavailable';
    console.warn(JSON.stringify({ message: 'douban lookup failed', bookId: book.id, error: code }));
    await primary
      .prepare(
        `UPDATE books SET douban_status = 'unavailable', douban_error = ?2, douban_attempted_at = ?3
         WHERE id = ?1 AND status != 'deleting' AND (douban_data IS NULL OR json_extract(douban_data, '$.confirmedByUser') IS NOT 1)`,
      )
      .bind(book.id, code, now())
      .run();
  }
}

async function refreshPinnedSubject(env: Env, userId: string, bookId: string, existing: DoubanRecord): Promise<DoubanRecord> {
  const fetched = await deepseekFetchSubject(env, { operationId: newId(), userId, bookId }, existing.subjectId!);
  const t = now();
  if (!fetched) {
    const updated: DoubanRecord = { ...existing, attemptedAt: t, error: 'subject_fetch_empty' };
    await saveDoubanRecord(env, bookId, updated);
    return updated;
  }
  const updated: DoubanRecord = {
    ...existing,
    status: fetched.rating !== null ? 'matched' : 'no_rating',
    subjectId: fetched.subjectId,
    url: fetched.url,
    rating: fetched.rating,
    ratingCount: fetched.ratingCount,
    title: fetched.title || existing.title,
    publisher: fetched.publisher ?? existing.publisher,
    pubDate: fetched.pubDate ?? existing.pubDate,
    isbn: fetched.isbn ?? existing.isbn,
    translators: fetched.translators.length ? fetched.translators : existing.translators,
    volumeLabel: fetched.volumeLabel ?? existing.volumeLabel,
    fetchedAt: t,
    attemptedAt: t,
    error: null,
    resolverVersion: DOUBAN_RESOLVER_VERSION,
  };
  await saveDoubanRecord(env, bookId, updated);
  return updated;
}

/** Claim and enqueue a Douban lookup (respects cooldown unless explicit user refresh). */
export async function requestDoubanLookup(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  bookId: string,
  options: { force?: boolean } = {},
): Promise<'queued' | 'skipped'> {
  if (!doubanEnabled(env as Env & { DOUBAN_ENABLED?: string })) return 'skipped';
  const t = now();
  const cooldown = options.force ? REFRESH_COOLDOWN_MS : RETRY_COOLDOWN_MS;
  const primary = primaryDatabase(env.DB);
  const claim = options.force
    ? await primary
        .prepare(
          `UPDATE books SET douban_status = COALESCE(NULLIF(douban_status, 'unavailable'), 'pending'), douban_attempted_at = ?2, douban_error = NULL
           WHERE id = ?1 AND status != 'deleting' AND (douban_attempted_at IS NULL OR douban_attempted_at < ?3)`,
        )
        .bind(bookId, t, t - cooldown)
        .run()
    : await primary
        .prepare(
          `UPDATE books SET douban_status = 'pending', douban_attempted_at = ?2, douban_error = NULL
           WHERE id = ?1 AND status != 'deleting'
             AND (douban_status IS NULL OR douban_status = 'unavailable')
             AND (douban_attempted_at IS NULL OR douban_attempted_at < ?3)`,
        )
        .bind(bookId, t, t - cooldown)
        .run();
  if (claim.meta.changes !== 1) return 'skipped';
  const msg: DoubanMessage = { type: 'douban', bookId, ...(options.force ? { force: true } : {}) };
  if (env.INDEX_QUEUE) {
    ctx.waitUntil(env.INDEX_QUEUE.send(msg).catch((err) => console.warn('douban enqueue failed', err)));
  } else {
    ctx.waitUntil(handleDoubanMessage(env, msg));
  }
  return 'queued';
}

/** User explicitly binds a Douban subject ID (never mutates shared ISBN cache). */
export async function confirmDoubanSubject(env: Env, userId: string, bookId: string, subjectId: string): Promise<DoubanRecord> {
  const existingRow = await primaryDatabase(env.DB)
    .prepare('SELECT douban_data FROM books WHERE id = ?1 AND user_id = ?2')
    .bind(bookId, userId)
    .first<{ douban_data: string | null }>();
  const prev = existingRow ? doubanRecordFromRow(existingRow) : null;
  const fetched = await deepseekFetchSubject(env, { operationId: newId(), userId, bookId }, subjectId);
  const t = now();
  if (!fetched) {
    throw new Error('douban_subject_unavailable');
  }
  const record: DoubanRecord = {
    status: fetched.rating !== null ? 'matched' : 'no_rating',
    subjectId: fetched.subjectId,
    url: fetched.url,
    rating: fetched.rating,
    ratingCount: fetched.ratingCount,
    matchKind: 'user_confirmed',
    volumeLabel: fetched.volumeLabel ?? null,
    fetchedAt: t,
    title: fetched.title || null,
    publisher: fetched.publisher,
    pubDate: fetched.pubDate,
    isbn: fetched.isbn,
    translators: fetched.translators,
    candidates: prev?.candidates?.some((c) => c.subjectId === fetched.subjectId)
      ? prev.candidates
      : [fetched, ...(prev?.candidates ?? []).slice(0, 4)],
    volumes: [],
    worksUrl: prev?.worksUrl ?? null,
    attemptedAt: t,
    error: null,
    confirmedByUser: true,
    resolverVersion: DOUBAN_RESOLVER_VERSION,
  };
  await saveDoubanRecord(env, bookId, record);
  return record;
}
