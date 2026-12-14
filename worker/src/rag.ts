import { embedTexts } from "./pipeline";
import type { AiUsageContext } from "./lib/aiUsage";

export interface RetrievedChunk {
  id: string;
  bookId: string;
  bookTitle: string;
  ordinal: number;
  chapterIndex: number;
  chapterTitle: string | null;
  chapterHref: string | null;
  charStart: number;
  charEnd: number;
  text: string;
  score: number;
}

export interface ShelfSearchOptions {
  topK?: number;
  bookIds?: string[];
  excludeBookId?: string;
}

export interface ShelfSearchResult {
  chunks: RetrievedChunk[];
  searchedBooks: number;
  unindexedBooks: number;
  needsSync: boolean;
}

type HydratedRow = {
  id: string;
  book_id: string;
  book_title: string;
  ordinal: number;
  chapter_index: number;
  chapter_title: string | null;
  chapter_href: string | null;
  char_start: number;
  char_end: number;
  text: string;
};

const MAX_FALLBACK_BOOKS = 12;

function toRetrievedChunk(r: HydratedRow, score: number): RetrievedChunk {
  return {
    id: r.id,
    bookId: r.book_id,
    bookTitle: r.book_title,
    ordinal: r.ordinal,
    chapterIndex: r.chapter_index,
    chapterTitle: r.chapter_title,
    chapterHref: r.chapter_href,
    charStart: r.char_start,
    charEnd: r.char_end,
    text: r.text,
    score,
  };
}

export async function retrieveChunks(
  env: Env,
  bookId: string,
  queryText: string,
  context: AiUsageContext,
  topK = 6,
  userId?: string,
): Promise<RetrievedChunk[]> {
  const [vec] = await embedTexts(env, [queryText.slice(0, 2000)], { ...context, feature: "retrieval_embedding" });
  const res = await env.VECTORIZE.query(vec!, { topK, namespace: bookId, returnMetadata: "none", returnValues: false });
  const matches = res.matches ?? [];
  if (matches.length === 0) return [];
  const ids = matches.map((m) => m.id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = userId
    ? await env.DB.prepare(
        `SELECT c.id, c.book_id, b.title AS book_title, c.ordinal, c.chapter_index, c.chapter_title, c.chapter_href, c.char_start, c.char_end, c.text
         FROM chunks c JOIN books b ON b.id = c.book_id
         WHERE c.book_id = ?1 AND b.user_id = ?2 AND b.status != 'deleting' AND c.id IN (${placeholders})`,
      )
        .bind(bookId, userId, ...ids)
        .all<HydratedRow>()
    : await env.DB.prepare(
        `SELECT c.id, c.book_id, b.title AS book_title, c.ordinal, c.chapter_index, c.chapter_title, c.chapter_href, c.char_start, c.char_end, c.text
         FROM chunks c JOIN books b ON b.id = c.book_id
         WHERE c.book_id = ?1 AND b.status != 'deleting' AND c.id IN (${placeholders})`,
      )
        .bind(bookId, ...ids)
        .all<HydratedRow>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  const out: RetrievedChunk[] = [];
  for (const m of matches) {
    const r = byId.get(m.id);
    if (!r) continue;
    out.push(toRetrievedChunk(r, m.score));
  }
  return out;
}

/**
 * Semantic search across a single user's own shelf (strictly isolated by userId).
 * Uses SHELF_VECTORIZE (namespace: userId, metadata: { bookId }) for one-shot retrieval across
 * all synced books, and seamlessly merges legacy per-book namespaces for any books not yet synced.
 */
export async function retrieveShelfChunks(
  env: Env,
  userId: string,
  queryText: string,
  context: AiUsageContext,
  options: ShelfSearchOptions = {},
): Promise<ShelfSearchResult> {
  const topK = Math.max(1, Math.min(12, Math.floor(options.topK ?? 8)));
  const owned = await env.DB.prepare(
    `SELECT id, title, indexed_chunks, shelf_indexed_chunks
     FROM books WHERE user_id = ?1 AND status = 'ready' ORDER BY updated_at DESC`,
  )
    .bind(userId)
    .all<{ id: string; title: string; indexed_chunks: number; shelf_indexed_chunks: number }>();

  const requestedIds = options.bookIds?.length ? new Set(options.bookIds) : null;
  const scoped = owned.results.filter((b) => {
    if (requestedIds && !requestedIds.has(b.id)) return false;
    if (options.excludeBookId && b.id === options.excludeBookId) return false;
    return true;
  });

  const indexed = scoped.filter((b) => b.indexed_chunks > 0);
  const unindexedBooks = scoped.length - indexed.length;
  if (indexed.length === 0) {
    return { chunks: [], searchedBooks: 0, unindexedBooks, needsSync: false };
  }

  const [vec] = await embedTexts(env, [queryText.slice(0, 2000)], { ...context, feature: "retrieval_embedding" });
  const scoreById = new Map<string, number>();
  const recordMatches = (matches?: VectorizeMatch[]) => {
    for (const m of matches ?? []) {
      const prev = scoreById.get(m.id);
      if (prev === undefined || m.score > prev) scoreById.set(m.id, m.score);
    }
  };

  const hasShelfIndex = Boolean(env.SHELF_VECTORIZE);
  const anySynced = hasShelfIndex && indexed.some((b) => b.shelf_indexed_chunks > 0);
  const unsynced = hasShelfIndex ? indexed.filter((b) => b.shelf_indexed_chunks < b.indexed_chunks) : indexed;
  const allowedBookIds = new Set(indexed.map((b) => b.id));

  const queries: Promise<void>[] = [];
  if (anySynced && env.SHELF_VECTORIZE) {
    let filter: VectorizeVectorMetadataFilter | undefined;
    if (requestedIds) {
      const ids = indexed.map((b) => b.id).slice(0, 16);
      filter = ids.length === 1 ? { bookId: ids[0]! } : { bookId: { $in: ids } };
    } else if (options.excludeBookId) {
      filter = { bookId: { $ne: options.excludeBookId } };
    }
    queries.push(
      env.SHELF_VECTORIZE.query(vec!, {
        topK: Math.min(20, Math.max(topK * 2, 12)),
        namespace: userId,
        ...(filter ? { filter } : {}),
        returnMetadata: "none",
        returnValues: false,
      }).then((res) => recordMatches(res.matches)),
    );
  }

  const fallbackBooks = unsynced.slice(0, MAX_FALLBACK_BOOKS);
  const perBookTopK = fallbackBooks.length <= 2 ? topK : Math.min(topK, 4);
  for (const book of fallbackBooks) {
    queries.push(
      env.VECTORIZE.query(vec!, { topK: perBookTopK, namespace: book.id, returnMetadata: "none", returnValues: false })
        .then((res) => recordMatches(res.matches)),
    );
  }

  await Promise.all(queries);
  const ranked = [...scoreById.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.min(30, topK * 3));

  if (ranked.length === 0) {
    return { chunks: [], searchedBooks: indexed.length, unindexedBooks, needsSync: hasShelfIndex && unsynced.length > 0 };
  }

  const ids = ranked.map(([id]) => id);
  const placeholders = ids.map(() => "?").join(",");
  // Defense in depth: re-verify user ownership and ready status in D1 so stale vectors can never surface.
  const rows = await env.DB.prepare(
    `SELECT c.id, c.book_id, b.title AS book_title, c.ordinal, c.chapter_index, c.chapter_title, c.chapter_href, c.char_start, c.char_end, c.text
     FROM chunks c JOIN books b ON b.id = c.book_id
     WHERE b.user_id = ?1 AND b.status = 'ready' AND c.id IN (${placeholders})`,
  )
    .bind(userId, ...ids)
    .all<HydratedRow>();

  const byId = new Map(rows.results.map((r) => [r.id, r]));
  const chunks: RetrievedChunk[] = [];
  for (const [id, score] of ranked) {
    const row = byId.get(id);
    if (!row || !allowedBookIds.has(row.book_id)) continue;
    chunks.push(toRetrievedChunk(row, score));
    if (chunks.length >= topK) break;
  }

  return {
    chunks,
    searchedBooks: indexed.length,
    unindexedBooks,
    needsSync: hasShelfIndex && unsynced.length > 0,
  };
}
