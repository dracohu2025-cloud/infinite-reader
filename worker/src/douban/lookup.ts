import { z } from 'zod';
import type { BookBibliography } from '../../../shared/bibliography';
import {
  DOUBAN_RESOLVER_VERSION,
  doubanSubjectUrl,
  extractDoubanSubjectIdFromSearchUrl,
  extractDoubanWorksUrl,
  type DoubanCandidate,
  type DoubanMatchKind,
  type DoubanRecord,
} from '../../../shared/douban';
import { startAiCall, type AiUsageContext } from '../lib/aiUsage';
import { normalizeIsbn } from '../pipeline/bibliography';

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const JUNK_CONTRIB_RE = /(calibre|epubsplit|epubor|ultimate|https?:\/\/|www\.|^unknown$|^administrator$|^etc\.?$)/i;
const NAT_PREFIX_RE = /^(?:[\[［（(][^\]］）)]{1,6}[\]］）)]\s*)+/;
const ZLIB_TAIL_RE = /\s*\([^)]*(?:z-lib|z-library|1lib\.sk)[^)]*\)\s*$/i;
const SERIES_PREFIX_RE = /^\[[^\]]{1,25}\]\s*/;
const PROMO_PAREN_RE = /[（(][^）)]*(?:权威|彩皮|TOP\s*250|录取通知书|必读书|修订|系列|微信读书|史家|出品|汗青堂|教育部|评论|揭开|海外汉学|神秘面纱|特别版)[^）)]*[）)]/gi;
const DIGITAL_PUBLISHERS_RE = /(微信读书|weread|kindle|amazon|多看|掌阅|得到|中信电子|浙版数媒|gutenberg|project gutenberg|smashwords)/i;

const CACHE_TTL_MATCHED_MS = 7 * 24 * 3600 * 1000;
const CACHE_TTL_NO_RATING_MS = 2 * 24 * 3600 * 1000;
const CACHE_TTL_NOT_FOUND_MS = 24 * 3600 * 1000;

export interface BookLookupInput {
  id: string;
  userId: string;
  title: string;
  author: string | null;
  language: string | null;
  filename: string | null;
  bibliography: BookBibliography | null;
}

export interface BookSearchProfile {
  cleanTitle: string;
  shortTitle: string;
  authors: string[];
  translators: string[];
  publishers: string[];
  validIsbns: string[];
  isCjk: boolean;
  digitalOnlyPublisher: boolean;
}

const searchResponseSchema = z.object({
  results: z.array(
    z.object({
      url: z.string(),
      title: z.string().default(''),
      summary: z.string().nullish(),
      snippet: z.string().nullish(),
      rerank_score: z.number().nullish(),
    }),
  ),
});

const fetchResponseSchema = z.object({
  url: z.string().optional(),
  title: z.string().nullish(),
  content: z.string().nullish(),
  markdown: z.string().nullish(),
});

function cleanTitle(raw: string): string {
  return raw
    .replace(ZLIB_TAIL_RE, '')
    .replace(SERIES_PREFIX_RE, '')
    .replace(PROMO_PAREN_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortTitle(raw: string): string {
  const cleaned = cleanTitle(raw);
  const main = cleaned.split(/[：:=]/, 1)[0]?.trim() ?? '';
  return main.length >= 2 ? main : cleaned;
}

function cleanPerson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || JUNK_CONTRIB_RE.test(trimmed)) return '';
  const noNat = trimmed.replace(NAT_PREFIX_RE, '').replace(/\s*[（(][A-Za-z .'\-]+[）)]\s*$/, '').replace(/\s+/g, ' ').trim();
  if (!noNat || JUNK_CONTRIB_RE.test(noNat)) return '';
  return noNat;
}

function splitFirstAuthorToken(raw: string): string {
  // Handle "克劳迪亚·米勒-埃贝林，[德]克里斯蒂安·拉奇" or "白惠天 袁晓辉 司晓"
  const first = raw.split(/[，,、/；;]/, 1)[0]?.trim() ?? '';
  const cleaned = cleanPerson(first);
  if (!cleaned) return '';
  if (CJK_RE.test(cleaned)) return cleaned.split(/\s+/, 1)[0] ?? cleaned;
  // For Latin names, use the surname or full short name (up to 3 words).
  const words = cleaned.split(/\s+/).filter(Boolean);
  return words.length > 2 ? words.at(-1)! : cleaned;
}

function parseFilenameFallback(filename: string | null): { title: string; author: string } {
  if (!filename) return { title: '', author: '' };
  const base = filename
    .replace(/\.(?:epub|pdf)$/i, '')
    .replace(ZLIB_TAIL_RE, '')
    .replace(SERIES_PREFIX_RE, '')
    .trim();
  const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(base);
  if (m) {
    const tPart = cleanTitle(m[1]!);
    const aPart = m[2]!.replace(/\s*(?:著|译|等|etc\.?).*$/i, '').trim();
    return { title: tPart, author: splitFirstAuthorToken(aPart) };
  }
  return { title: cleanTitle(base), author: '' };
}

function normalizeCmp(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•・:：\-—–_'"“”‘’《》〈〉()（）[\]【】［］.,，。!！?？/\\|]+/g, '');
}

function normalizePublisher(s: string): string {
  return normalizeCmp(s.replace(/^[^：:]{1,6}[：:]/, '').replace(/(?:出版社|出版集团|出版公司|有限公司|公司|北京|上海|天津|重庆|西安|成都|杭州|南京)$/g, ''));
}

export function buildSearchProfile(book: BookLookupInput): BookSearchProfile {
  const bib = book.bibliography;
  const validIsbns: string[] = [];
  const seenIsbn = new Set<string>();
  for (const ident of bib?.identifiers ?? []) {
    if (ident.valid === true && ident.normalized && !seenIsbn.has(ident.normalized)) {
      seenIsbn.add(ident.normalized);
      validIsbns.push(ident.normalized);
    }
  }

  const bibTitles = (bib?.titles ?? []).map((t) => t.value).filter(Boolean);
  let titleRaw = bibTitles[0] ?? book.title ?? '';
  let cleaned = cleanTitle(titleRaw);
  let main = shortTitle(titleRaw);

  const authors: string[] = [];
  const translators: string[] = [];
  for (const c of bib?.contributors ?? []) {
    const name = cleanPerson(c.name);
    if (!name) continue;
    const roles = (c.roles ?? []).map((r) => r.toLowerCase().split(/[/:#]/).at(-1) ?? r);
    if (roles.some((r) => r === 'trl' || r === 'translator')) {
      if (!translators.includes(name)) translators.push(name);
    } else if (roles.length === 0 || roles.some((r) => r === 'aut' || r === 'author')) {
      if (!authors.includes(name)) authors.push(name);
    }
  }
  if (!authors.length && book.author) {
    const name = cleanPerson(book.author);
    if (name) authors.push(name);
  }

  const publishers: string[] = [];
  for (const p of bib?.publishers ?? []) {
    const pv = p.value.replace(/^[^：:]{1,6}[：:]/, '').trim();
    if (pv && !publishers.includes(pv)) publishers.push(pv);
  }

  // Fallback to filename when bibliography title/author is missing or corrupted (e.g. author="Administrator" or title===author).
  const fb = parseFilenameFallback(book.filename);
  const firstAuthor = authors[0] ?? fb.author;
  const badTitle = !main || (firstAuthor && normalizeCmp(main) === normalizeCmp(firstAuthor));
  if (badTitle || !authors.length) {
    if (badTitle && fb.title) {
      titleRaw = fb.title;
      cleaned = cleanTitle(fb.title);
      main = shortTitle(fb.title);
    }
    if (!authors.length && fb.author) authors.push(fb.author);
  }

  const langHint = (book.language ?? bib?.languages?.[0]?.value ?? '').toLowerCase();
  const isCjk = /^(?:zh|ja|ko)/.test(langHint) || CJK_RE.test(main);
  const digitalOnlyPublisher =
    publishers.length > 0 && publishers.every((p) => DIGITAL_PUBLISHERS_RE.test(p));

  return { cleanTitle: cleaned, shortTitle: main, authors, translators, publishers, validIsbns, isCjk, digitalOnlyPublisher };
}

function detectVolumeLabel(text: string): string | null {
  const m = /(第[一二三四五六七八九十\d]+[卷册部]|[上中下][卷册部])/.exec(text);
  return m ? m[1]! : null;
}

export function parseDoubanSubjectMarkdown(subjectId: string, markdown: string, fallbackTitle?: string | null): DoubanCandidate {
  const titleMatch = /^#\s+(.+)$/m.exec(markdown);
  const subtitleMatch = /^##\s+(?!内容简介|作者简介|目录|短评|书评|创作者)(.+)$/m.exec(markdown);
  const title = (titleMatch?.[1] ?? fallbackTitle ?? '').trim();
  const subtitle = subtitleMatch?.[1]?.trim() || null;

  const field = (label: string): string | null => {
    const m = new RegExp(`^${label}\\s*[:：]\\s*(.+?)\\s*$`, 'm').exec(markdown);
    return m ? m[1]!.replace(/\s+/g, ' ').trim() : null;
  };
  const splitList = (val: string | null) =>
    val ? val.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean) : [];

  const authors = splitList(field('作者'));
  const translators = splitList(field('译者'));
  const publisher = field('出版社');
  const pubDate = field('出版时间') ?? field('出版年');
  const rawIsbn = field('ISBN');
  const isbn = rawIsbn ? normalizeIsbn(rawIsbn) ?? rawIsbn.replace(/[\s-]/g, '') : null;

  let rating: number | null = null;
  let ratingCount: number | null = null;
  const ratingMatch = /评分\s*[:：]\s*(\d+\.\d|\d)(?:\s*\(\s*([\d,]+)\s*人评价\s*\))?/.exec(markdown);
  if (ratingMatch) {
    const val = Number(ratingMatch[1]);
    if (Number.isFinite(val) && val > 0 && val <= 10) rating = val;
    if (ratingMatch[2]) {
      const cnt = Number(ratingMatch[2].replace(/,/g, ''));
      if (Number.isFinite(cnt) && cnt >= 0) ratingCount = cnt;
    }
  }
  if (ratingCount === null) {
    const countMatch = /([\d,]+)\s*人评价/.exec(markdown);
    if (countMatch) {
      const cnt = Number(countMatch[1]!.replace(/,/g, ''));
      if (Number.isFinite(cnt) && cnt >= 0) ratingCount = cnt;
    }
  }
  const noRating = rating === null;
  const volumeLabel = detectVolumeLabel(`${title} ${subtitle ?? ''}`);

  return {
    subjectId,
    url: doubanSubjectUrl(subjectId),
    title,
    subtitle,
    authors,
    translators,
    publisher,
    pubDate,
    isbn,
    rating,
    ratingCount,
    noRating,
    volumeLabel,
  };
}

interface SearchHit {
  url: string;
  title: string;
  summary: string;
  snippet: string;
  rerankScore: number;
}

async function deepseekSearch(env: Env, context: AiUsageContext, query: string, count = 5): Promise<SearchHit[]> {
  const q = query.trim().slice(0, 300);
  if (!q) return [];
  const call = await startAiCall(env, {
    ...context,
    feature: 'douban_lookup',
    provider: 'deepseek',
    model: 'deepseek-search',
    inputCharacters: [...q].length,
  });
  try {
    call.observe({ usage: { search_attempts: 1 } });
    const res = await fetch(`${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/v1/tools/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, count, need_content: false }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'manual',
    });
    call.http(res.status);
    const requestId = res.headers.get('x-request-id') ?? res.headers.get('request-id');
    if (requestId) call.observe({ id: requestId });
    if (!res.ok) {
      call.observe({ usage: { search_requests: 0, search_billable_requests: 0 } });
      await call.finish({ status: 'failed', errorCode: `http_${res.status}` });
      throw new Error(`douban_search_http_${res.status}`);
    }
    const parsed = searchResponseSchema.parse(await res.json());
    call.observe({ usage: { search_requests: 1, search_billable_requests: parsed.results.length ? 1 : 0 } });
    await call.finish({ status: 'succeeded' });
    return parsed.results.map((r) => ({
      url: r.url,
      title: r.title,
      summary: r.summary ?? '',
      snippet: r.snippet ?? '',
      rerankScore: r.rerank_score ?? 0,
    }));
  } catch (err) {
    await call.finish({ status: 'failed', errorCode: err instanceof Error ? err.message.slice(0, 64) : 'douban_search_failed' }).catch(() => undefined);
    throw err;
  }
}

export async function deepseekFetchSubject(env: Env, context: AiUsageContext, subjectId: string): Promise<DoubanCandidate | null> {
  if (!/^\d{4,12}$/.test(subjectId)) return null;
  const targetUrl = doubanSubjectUrl(subjectId);
  const call = await startAiCall(env, {
    ...context,
    feature: 'douban_lookup',
    provider: 'deepseek',
    model: 'deepseek-fetch',
    inputCharacters: targetUrl.length,
  });
  try {
    call.observe({ usage: { search_attempts: 1 } });
    const res = await fetch(`${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/v1/tools/fetch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: targetUrl }),
      signal: AbortSignal.timeout(25_000),
      redirect: 'manual',
    });
    call.http(res.status);
    const requestId = res.headers.get('x-request-id') ?? res.headers.get('request-id');
    if (requestId) call.observe({ id: requestId });
    if (res.status === 404) {
      call.observe({ usage: { search_requests: 0, search_billable_requests: 0 } });
      await call.finish({ status: 'succeeded' });
      return null;
    }
    if (!res.ok) {
      call.observe({ usage: { search_requests: 0, search_billable_requests: 0 } });
      await call.finish({ status: 'failed', errorCode: `http_${res.status}` });
      throw new Error(`douban_fetch_http_${res.status}`);
    }
    const parsed = fetchResponseSchema.parse(await res.json());
    const content = (parsed.content || parsed.markdown || '').trim();
    call.observe({ usage: { search_requests: 1, search_billable_requests: content ? 1 : 0 } });
    await call.finish({ status: 'succeeded' });
    if (!content) return null;
    return parseDoubanSubjectMarkdown(subjectId, content, parsed.title);
  } catch (err) {
    await call.finish({ status: 'failed', errorCode: err instanceof Error ? err.message.slice(0, 64) : 'douban_fetch_failed' }).catch(() => undefined);
    throw err;
  }
}

interface CandidateSeed {
  subjectId: string;
  exactPage: boolean;
  source: 'subject' | 'annotation';
  isbnMentioned: boolean;
  titleScore: number;
  rerankScore: number;
  title: string;
}

function collectCandidateSeeds(hits: SearchHit[], profile: BookSearchProfile): { seeds: CandidateSeed[]; worksUrl: string | null } {
  const byId = new Map<string, CandidateSeed>();
  let worksUrl: string | null = null;
  const targetTitle = normalizeCmp(profile.shortTitle);
  for (const hit of hits) {
    if (!worksUrl) worksUrl = extractDoubanWorksUrl(hit.url);
    const parsed = extractDoubanSubjectIdFromSearchUrl(hit.url);
    if (!parsed) continue;
    const blob = `${hit.title} ${hit.summary} ${hit.snippet}`;
    const compactDigits = blob.replace(/[\s-]/g, '');
    const isbnMentioned = profile.validIsbns.some((isbn) => compactDigits.includes(isbn));
    const normTitle = normalizeCmp(hit.title);
    const titleScore = targetTitle && normTitle.includes(targetTitle) ? 2 : profile.isCjk && CJK_RE.test(hit.title) ? 1 : 0;
    const prev = byId.get(parsed.subjectId);
    const next: CandidateSeed = {
      subjectId: parsed.subjectId,
      exactPage: parsed.exactPage || Boolean(prev?.exactPage),
      source: parsed.source === 'subject' || prev?.source === 'subject' ? 'subject' : 'annotation',
      isbnMentioned: isbnMentioned || Boolean(prev?.isbnMentioned),
      titleScore: Math.max(titleScore, prev?.titleScore ?? 0),
      rerankScore: Math.max(hit.rerankScore, prev?.rerankScore ?? 0),
      title: parsed.source === 'subject' ? hit.title : (prev?.title ?? hit.title),
    };
    byId.set(parsed.subjectId, next);
  }
  const seeds = [...byId.values()].sort((a, b) => {
    if (a.isbnMentioned !== b.isbnMentioned) return b.isbnMentioned ? 1 : -1;
    if (a.titleScore !== b.titleScore) return b.titleScore - a.titleScore;
    if (a.source !== b.source) return a.source === 'subject' ? -1 : 1;
    if (a.exactPage !== b.exactPage) return b.exactPage ? -1 : 1;
    return b.rerankScore - a.rerankScore;
  });
  return { seeds, worksUrl };
}

function titleMatchesProfile(candidate: DoubanCandidate, profile: BookSearchProfile): boolean {
  const cMain = normalizeCmp(`${candidate.title}${candidate.subtitle ?? ''}`);
  const pShort = normalizeCmp(profile.shortTitle);
  const pClean = normalizeCmp(profile.cleanTitle);
  if (!cMain || !pShort) return false;
  if (profile.isCjk && !CJK_RE.test(candidate.title)) return false;
  if (cMain.includes(pShort) || normalizeCmp(candidate.title).includes(pShort)) return true;
  if (pClean && (cMain.includes(pClean) || pClean.includes(normalizeCmp(candidate.title)))) return true;
  // Handle English anthologies where punctuation/leading possessive differs.
  if (!profile.isCjk && pShort.length >= 16) {
    const tokens = profile.shortTitle.toLowerCase().split(/\W+/).filter((w) => w.length >= 4);
    const hits = tokens.filter((w) => cMain.includes(w));
    return tokens.length > 0 && hits.length >= Math.ceil(tokens.length * 0.6);
  }
  return false;
}

function authorMatchesProfile(candidate: DoubanCandidate, profile: BookSearchProfile): boolean {
  if (!profile.authors.length || !candidate.authors.length) return true;
  const cNorm = normalizeCmp(candidate.authors.join(' '));
  return profile.authors.some((a) => {
    const token = normalizeCmp(splitFirstAuthorToken(a));
    return token.length >= 2 && (cNorm.includes(token) || token.includes(cNorm));
  });
}

function publisherMatchesProfile(candidate: DoubanCandidate, profile: BookSearchProfile): 'match' | 'conflict' | 'unknown' {
  if (!profile.publishers.length || profile.digitalOnlyPublisher || !candidate.publisher) return 'unknown';
  const cPub = normalizePublisher(candidate.publisher);
  if (!cPub) return 'unknown';
  for (const p of profile.publishers) {
    const pPub = normalizePublisher(p);
    if (!pPub) continue;
    if (cPub.includes(pPub) || pPub.includes(cPub)) return 'match';
  }
  return 'conflict';
}

async function readIsbnCache(env: Env, isbn: string): Promise<{ status: 'matched' | 'no_rating' | 'not_found'; candidate: DoubanCandidate | null; fetchedAt: number } | null> {
  const row = await env.DB.prepare('SELECT status, data_json, fetched_at, expires_at FROM douban_isbn_cache WHERE isbn = ?1')
    .bind(isbn)
    .first<{ status: 'matched' | 'no_rating' | 'not_found'; data_json: string; fetched_at: number; expires_at: number }>();
  if (!row || row.expires_at < Date.now()) return null;
  try {
    const candidate = row.status === 'not_found' ? null : (JSON.parse(row.data_json) as DoubanCandidate);
    return { status: row.status, candidate, fetchedAt: row.fetched_at };
  } catch {
    return null;
  }
}

async function writeIsbnCache(env: Env, isbn: string, candidate: DoubanCandidate | null, fetchedAt: number) {
  const status = !candidate ? 'not_found' : candidate.noRating ? 'no_rating' : 'matched';
  const ttl = status === 'matched' ? CACHE_TTL_MATCHED_MS : status === 'no_rating' ? CACHE_TTL_NO_RATING_MS : CACHE_TTL_NOT_FOUND_MS;
  await env.DB.prepare(
    `INSERT INTO douban_isbn_cache (isbn, subject_id, data_json, status, fetched_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(isbn) DO UPDATE SET
       subject_id = excluded.subject_id,
       data_json = excluded.data_json,
       status = excluded.status,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at`,
  )
    .bind(isbn, candidate?.subjectId ?? '', candidate ? JSON.stringify(candidate) : '{}', status, fetchedAt, fetchedAt + ttl)
    .run();
}

async function resolveByIsbn(
  env: Env,
  context: AiUsageContext,
  isbn: string,
  profile: BookSearchProfile,
  bypassCache: boolean,
): Promise<{ candidate: DoubanCandidate | null; fetchedAt: number }> {
  if (!bypassCache) {
    const cached = await readIsbnCache(env, isbn);
    if (cached) return { candidate: cached.candidate, fetchedAt: cached.fetchedAt };
  }
  const hits = await deepseekSearch(env, context, `site:book.douban.com ${isbn}`, 5);
  const { seeds } = collectCandidateSeeds(hits, { ...profile, validIsbns: [isbn] });
  const nowTs = Date.now();
  for (const seed of seeds.slice(0, 2)) {
    const fetched = await deepseekFetchSubject(env, context, seed.subjectId);
    if (fetched && fetched.isbn && fetched.isbn === isbn) {
      await writeIsbnCache(env, isbn, fetched, nowTs);
      return { candidate: fetched, fetchedAt: nowTs };
    }
  }
  await writeIsbnCache(env, isbn, null, nowTs);
  return { candidate: null, fetchedAt: nowTs };
}

function recordFromMatched(
  candidate: DoubanCandidate,
  matchKind: DoubanMatchKind,
  fetchedAt: number,
  extras: { volumes?: DoubanCandidate[]; candidates?: DoubanCandidate[]; worksUrl?: string | null; confirmedByUser?: boolean } = {},
): DoubanRecord {
  const status = candidate.rating !== null ? 'matched' : 'no_rating';
  return {
    status,
    subjectId: candidate.subjectId,
    url: candidate.url,
    rating: candidate.rating,
    ratingCount: candidate.ratingCount,
    matchKind,
    volumeLabel: candidate.volumeLabel ?? null,
    fetchedAt,
    title: candidate.title || null,
    publisher: candidate.publisher,
    pubDate: candidate.pubDate,
    isbn: candidate.isbn,
    translators: candidate.translators,
    candidates: extras.candidates ?? [candidate],
    volumes: extras.volumes ?? [],
    worksUrl: extras.worksUrl ?? null,
    attemptedAt: fetchedAt,
    error: null,
    confirmedByUser: Boolean(extras.confirmedByUser),
    resolverVersion: DOUBAN_RESOLVER_VERSION,
  };
}

export async function resolveBookDouban(
  env: Env,
  book: BookLookupInput,
  operationId: string,
  options: { bypassCache?: boolean } = {},
): Promise<DoubanRecord> {
  const profile = buildSearchProfile(book);
  const context: AiUsageContext = { operationId, userId: book.userId, bookId: book.id };
  const nowTs = Date.now();

  if (!profile.shortTitle && !profile.validIsbns.length) {
    return {
      status: 'not_found',
      subjectId: null,
      url: null,
      rating: null,
      ratingCount: null,
      matchKind: null,
      volumeLabel: null,
      fetchedAt: null,
      title: null,
      publisher: null,
      pubDate: null,
      isbn: null,
      translators: [],
      candidates: [],
      volumes: [],
      worksUrl: null,
      attemptedAt: nowTs,
      error: null,
      confirmedByUser: false,
      resolverVersion: DOUBAN_RESOLVER_VERSION,
    };
  }

  // Stage 1: Valid ISBN exact lookup (supports multi-volume sets up to 3 ISBNs; Vol 1 drives the spine seal).
  if (profile.validIsbns.length > 0) {
    const isMultiVol = profile.validIsbns.length > 1;
    const isbnsToCheck = profile.validIsbns.slice(0, 3);
    const resolvedVolumes: DoubanCandidate[] = [];
    let primaryFetchedAt = nowTs;
    for (let i = 0; i < isbnsToCheck.length; i++) {
      const { candidate, fetchedAt } = await resolveByIsbn(env, context, isbnsToCheck[i]!, profile, Boolean(options.bypassCache));
      if (candidate) {
        if (i === 0) primaryFetchedAt = fetchedAt;
        if (isMultiVol && !candidate.volumeLabel) {
          candidate.volumeLabel = `第 ${i + 1} 卷`;
        }
        resolvedVolumes.push(candidate);
      } else if (i === 0) {
        break; // Primary ISBN didn't resolve — fall through to title/author search below.
      }
    }
    if (resolvedVolumes.length > 0) {
      const first = resolvedVolumes[0]!;
      const matchKind: DoubanMatchKind = isMultiVol ? 'multi_volume_first' : 'exact_isbn';
      if (isMultiVol && !first.volumeLabel) first.volumeLabel = '第 1 卷';
      first.matchReason = isMultiVol ? 'multi_volume_isbn' : 'exact_isbn';
      return recordFromMatched(first, matchKind, primaryFetchedAt, {
        volumes: isMultiVol ? resolvedVolumes : [],
        candidates: resolvedVolumes,
      });
    }
  }

  // Stage 2: Title + author search (with annotation/<sid> & /works/<wid> recovery).
  const authorToken = profile.authors[0] ? splitFirstAuthorToken(profile.authors[0]) : '';
  const quotedTitle = profile.shortTitle.length <= 32 ? `"${profile.shortTitle}"` : profile.shortTitle;
  const q1 = `site:book.douban.com ${quotedTitle} ${authorToken}`.trim();
  const hits1 = await deepseekSearch(env, context, q1, 5);
  let { seeds, worksUrl } = collectCandidateSeeds(hits1, profile);

  if (seeds.length === 0) {
    const q2 = `${profile.shortTitle.slice(0, 60)} ${authorToken} 豆瓣评分`.trim();
    const hits2 = await deepseekSearch(env, context, q2, 5);
    const second = collectCandidateSeeds(hits2, profile);
    seeds = second.seeds;
    worksUrl = worksUrl ?? second.worksUrl;
  }

  // Fetch up to 3 promising unique subjects to verify title, language, author, and publisher.
  const fetchedCandidates: DoubanCandidate[] = [];
  for (const seed of seeds.slice(0, 3)) {
    const cand = await deepseekFetchSubject(env, context, seed.subjectId);
    if (!cand || !cand.title) continue;
    if (profile.isCjk && !CJK_RE.test(cand.title)) continue;
    if (!titleMatchesProfile(cand, profile)) continue;
    if (!authorMatchesProfile(cand, profile)) continue;
    fetchedCandidates.push(cand);
    // Stop early when we already have a strong publisher-matched edition.
    if (publisherMatchesProfile(cand, profile) === 'match' && cand.rating !== null) break;
  }

  if (fetchedCandidates.length === 0) {
    return {
      status: worksUrl ? 'needs_confirm' : 'not_found',
      subjectId: null,
      url: null,
      rating: null,
      ratingCount: null,
      matchKind: null,
      volumeLabel: null,
      fetchedAt: nowTs,
      title: null,
      publisher: null,
      pubDate: null,
      isbn: null,
      translators: [],
      candidates: [],
      volumes: [],
      worksUrl,
      attemptedAt: nowTs,
      error: null,
      confirmedByUser: false,
      resolverVersion: DOUBAN_RESOLVER_VERSION,
    };
  }

  const pubMatched = fetchedCandidates.filter((c) => publisherMatchesProfile(c, profile) === 'match');
  const pubConflicts = fetchedCandidates.filter((c) => publisherMatchesProfile(c, profile) === 'conflict');

  // Auto-match case 1: exact print publisher match and unique winner.
  if (pubMatched.length === 1 && pubMatched[0]!.rating !== null) {
    pubMatched[0]!.matchReason = 'publisher_verified';
    return recordFromMatched(pubMatched[0]!, 'work_verified', nowTs, { candidates: fetchedCandidates, worksUrl });
  }

  // Auto-match case 2: digital-only source (e.g. 微信读书) → corresponding print edition.
  if (profile.digitalOnlyPublisher && fetchedCandidates.length === 1 && fetchedCandidates[0]!.rating !== null) {
    fetchedCandidates[0]!.matchReason = 'source_print_edition';
    return recordFromMatched(fetchedCandidates[0]!, 'source_print_edition', nowTs, { candidates: fetchedCandidates, worksUrl });
  }

  // Auto-match case 3: no publisher info in file, no /works/ ambiguity, single unambiguous rated edition.
  if (
    !profile.publishers.length &&
    !worksUrl &&
    fetchedCandidates.length === 1 &&
    fetchedCandidates[0]!.rating !== null
  ) {
    fetchedCandidates[0]!.matchReason = 'work_verified';
    return recordFromMatched(fetchedCandidates[0]!, 'work_verified', nowTs, { candidates: fetchedCandidates });
  }

  // Conservative fallback: never guess when publisher conflicts, multiple editions exist, or no rating exists.
  const ordered = [
    ...pubMatched,
    ...fetchedCandidates.filter((c) => !pubMatched.includes(c) && !pubConflicts.includes(c)),
    ...pubConflicts,
  ];
  return {
    status: 'needs_confirm',
    subjectId: null,
    url: null,
    rating: null,
    ratingCount: null,
    matchKind: null,
    volumeLabel: null,
    fetchedAt: nowTs,
    title: null,
    publisher: null,
    pubDate: null,
    isbn: null,
    translators: [],
    candidates: ordered,
    volumes: [],
    worksUrl,
    attemptedAt: nowTs,
    error: null,
    confirmedByUser: false,
    resolverVersion: DOUBAN_RESOLVER_VERSION,
  };
}
