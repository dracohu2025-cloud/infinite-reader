import { Hono } from 'hono';
import { SHARED_PODCAST_TOKEN_RE, type PodcastResult, type SharedPodcastPayload } from '../../../shared/podcast';
import type { SlidesResult } from '../../../shared/slides';
import type { AppEnv } from '../auth';
import { clientIp, enforceRateLimit, HttpError, sha256Hex } from '../lib/util';
import { podcastPrefix } from '../podcast/jobs';
import { resolveActiveSharedPodcast } from '../podcast/share';
import { key as slidesKey, readJob as readSlidesJob } from '../slides/jobs';

export const sharedPodcast = new Hono<AppEnv>();

const SHARED_SECURITY_HEADERS = {
  'cache-control': 'private, no-store',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
} as const;

function applySharedHeaders(headers: Headers) {
  for (const [k, v] of Object.entries(SHARED_SECURITY_HEADERS)) headers.set(k, v);
}

function validToken(raw: string): string {
  if (!SHARED_PODCAST_TOKEN_RE.test(raw)) {
    throw new HttpError(404, 'not_found', 'Share link not found or revoked');
  }
  return raw;
}

function rangeResponse(obj: R2ObjectBody, rangeHeader: string | undefined, headers: Headers): Response {
  if (rangeHeader && obj.range) {
    const off = 'offset' in obj.range
      ? (obj.range.offset ?? 0)
      : 'suffix' in obj.range
        ? Math.max(0, obj.size - obj.range.suffix)
        : 0;
    const len = 'length' in obj.range && obj.range.length !== undefined ? obj.range.length : obj.size - off;
    headers.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
    headers.set('content-length', String(len));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { headers });
}

sharedPodcast.use('*', async (c, next) => {
  await next();
  applySharedHeaders(c.res.headers);
});

sharedPodcast.get('/:token', async (c) => {
  const token = validToken(c.req.param('token'));
  const ipHash = await sha256Hex(clientIp(c));
  await enforceRateLimit(c.env.DB, `shared-podcast:meta:${ipHash}`, 60, 60);

  const row = await resolveActiveSharedPodcast(c.env.DB, token);
  if (!row) throw new HttpError(404, 'not_found', 'Share link not found or revoked');

  const resultKey = `${podcastPrefix(row.user_id, row.book_id)}${row.operation_id}/result.json`;
  const saved = await c.env.BOOKS.get(resultKey);
  if (!saved) throw new HttpError(404, 'not_found', 'Share link not found or revoked');
  const result = await saved.json<PodcastResult>();

  let deck: SlidesResult | null = result.deck ?? null;
  if (!deck) {
    const sJob = await readSlidesJob(c.env, row.book_id, row.user_id, row.target);
    const sObj = sJob ? await c.env.BOOKS.get(slidesKey(sJob, 'result')) : null;
    if (sObj) deck = await sObj.json<SlidesResult>();
  }
  if (!deck || !deck.slides.length) {
    throw new HttpError(404, 'not_found', 'Share link not found or revoked');
  }

  // Strictly project allowlisted fields so internal identifiers and other book data can never leak.
  const payload: SharedPodcastPayload = {
    title: result.title,
    bookTitle: row.book_title,
    language: result.language === 'en' ? 'en' : 'zh',
    durationMs: result.durationMs,
    turns: result.turns.map((turn) => ({
      speaker: turn.speaker,
      speakerName: turn.speakerName,
      text: turn.text,
      slideIndex: turn.slideIndex,
      ...(typeof turn.focusItem === 'number' || turn.focusItem === null ? { focusItem: turn.focusItem } : {}),
      startMs: turn.startMs,
      endMs: turn.endMs,
      ...(typeof turn.cueAtMs === 'number' ? { cueAtMs: turn.cueAtMs } : {}),
    })),
    deck: {
      title: deck.title,
      ...(deck.theme ? { theme: deck.theme } : {}),
      slides: deck.slides.map((s) => ({
        layout: s.layout,
        title: s.title,
        takeaway: s.takeaway,
        items: s.items.map((item) => ({ heading: item.heading, text: item.text })),
      })),
    },
    audioUrl: `/api/shared/podcast/${encodeURIComponent(token)}/audio`,
  };
  return c.json(payload, 200, SHARED_SECURITY_HEADERS);
});

sharedPodcast.get('/:token/audio', async (c) => {
  const token = validToken(c.req.param('token'));
  const ipHash = await sha256Hex(clientIp(c));
  await enforceRateLimit(c.env.DB, `shared-podcast:audio:${ipHash}`, 240, 60);

  const row = await resolveActiveSharedPodcast(c.env.DB, token);
  if (!row) throw new HttpError(404, 'not_found', 'Share link not found or revoked');

  const audioKey = `${podcastPrefix(row.user_id, row.book_id)}${row.operation_id}/audio.mp3`;
  const range = c.req.header('range');
  const obj = await c.env.BOOKS.get(audioKey, range ? { range: c.req.raw.headers } : undefined);
  if (!obj || !('body' in obj) || !obj.body) {
    throw new HttpError(404, 'not_found', 'Share link not found or revoked');
  }
  const headers = new Headers({
    'content-type': 'audio/mpeg',
    'accept-ranges': 'bytes',
  });
  applySharedHeaders(headers);
  return rangeResponse(obj, range, headers);
});
