import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { requireAuth, type AppEnv } from '../auth';
import { enforceRateLimit, HttpError, newId, parseBody } from '../lib/util';
import { requireCredits } from '../lib/billing';
import { key, messageFor, readJob, readState } from '../slides/jobs';
import { parseSlides, parseSummary } from '../slides/generate';
import { detectPodcastLanguage, parsePodcastDeck, parsePodcastScriptV2, type PodcastScript } from '../podcast/generate';
import { podcastEnabled, podcastKey, podcastMessageFor, readPodcastJob, readPodcastState, type PodcastEnv } from '../podcast/jobs';
import { ownedBook } from './books';
export const slides = new Hono<AppEnv>();
slides.use('*', requireAuth);
slides.use('*', bodyLimit({ maxSize: 4096, onError: () => { throw new HttpError(413, 'too_large', 'Request too large'); } }));
const targetSchema = z.string().min(1).max(1500);
slides.get('/:id/slides-index', async c => {
  const book = await ownedBook(c, c.req.param('id'));
  const rows = await c.env.DB.prepare("SELECT target FROM chapter_slides WHERE book_id = ? AND user_id = ? AND status = 'ready'").bind(book.id, c.get('user').id).all<{ target: string }>();
  return c.json({ readyTargets: rows.results.map(r => r.target) });
});
slides.on(['GET', 'POST'], '/:id/slides', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const input = c.req.method === 'POST'
    ? await parseBody(c, z.object({ target: targetSchema, retry: z.boolean().default(false) }).strict())
    : { target: targetSchema.safeParse(c.req.query('target')).data, retry: false };
  if (!input.target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const target = input.target;
  const previous = await readJob(c.env, book.id, user, target), state = await readState(c.env, previous);
  if (c.req.method === 'GET' || state.status === 'ready' || state.status === 'running' || state.status === 'interrupted' || state.status === 'failed' && !input.retry) return c.json(state);
  if (!c.env.DEEPSEEK_API_KEY || !c.env.INDEX_QUEUE) throw new HttpError(503, 'slides_unavailable', 'AI service unavailable');
  await requireCredits(c.env, c.get('user'), 'chapter_slides');
  await enforceRateLimit(c.env.DB, `slides:minute:${user}`, 3, 60);
  await enforceRateLimit(c.env.DB, `slides:day:${user}`, 20, 86400);
  const attempt = newId(), started = Date.now();
  const claim = previous
    ? await c.env.DB.prepare("UPDATE chapter_slides SET status = 'running', attempt_id = ?, updated_at = ?, part_started_at = NULL, error_code = NULL WHERE operation_id = ? AND attempt_id = ? AND status = 'failed'").bind(attempt, started, previous.operation_id, previous.attempt_id).run()
    : await c.env.DB.prepare("INSERT OR IGNORE INTO chapter_slides (book_id, user_id, target, operation_id, attempt_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?)").bind(book.id, user, target, newId(), attempt, started).run();
  const job = await readJob(c.env, book.id, user, target);
  if (claim.meta.changes === 1 && job) {
    // Failed schema validation can be retried explicitly; valid paid checkpoints are always reused.
    if (previous?.status === 'failed') {
      const raw = await c.env.BOOKS.get(key(previous, `raw/${previous.completed_parts}`));
      if (raw) {
        try { const content = await raw.json<string>(); if (previous.completed_parts < previous.total_parts - 1) parseSummary(content); else parseSlides(content); }
        catch { await c.env.BOOKS.delete(key(previous, `raw/${previous.completed_parts}`)); }
      }
    }
    try { await c.env.INDEX_QUEUE.send(messageFor(job)); }
    catch { await c.env.DB.prepare("UPDATE chapter_slides SET status = 'failed', error_code = 'slides_queue' WHERE operation_id = ? AND attempt_id = ? AND part_started_at IS NULL").bind(job.operation_id, attempt).run(); }
  }
  return c.json(await readState(c.env, await readJob(c.env, book.id, user, target)));
});

slides.on(['GET', 'POST'], '/:id/podcast', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const env = c.env as PodcastEnv;
  const input = c.req.method === 'POST'
    ? await parseBody(c, z.object({ target: targetSchema, retry: z.boolean().default(false), regenerate: z.boolean().default(false) }).strict())
    : { target: targetSchema.safeParse(c.req.query('target')).data, retry: false, regenerate: false };
  if (!input.target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const target = input.target;
  const previous = await readPodcastJob(env, book.id, user, target);
  const state = await readPodcastState(env, previous);
  const wantsRegenerate = c.req.method === 'POST' && input.regenerate && (state.status === 'ready' || state.status === 'failed');
  if (
    c.req.method === 'GET'
    || state.status === 'running'
    || state.status === 'interrupted'
    || (state.status === 'ready' && !wantsRegenerate)
    || (state.status === 'failed' && !input.retry && !wantsRegenerate)
  ) {
    return c.json(state);
  }
  if (!podcastEnabled(env) || !env.INDEX_QUEUE) {
    throw new HttpError(503, 'podcast_unavailable', 'Podcast service unavailable');
  }
  // Ensure chapter source or ready slides exist before starting the podcast.
  const sJob = await readJob(env, book.id, user, target);
  const sResultObj = sJob ? await env.BOOKS.get(key(sJob, 'result')) : null;
  const sSourceObj = sJob && !sResultObj ? await env.BOOKS.get(key(sJob, 'source')) : null;
  if (!sJob || (!sResultObj && !sSourceObj)) {
    throw new HttpError(409, 'podcast_requires_slides', 'Generate chapter slides before creating the podcast.');
  }
  await requireCredits(env, c.get('user'), 'chapter_podcast');
  await enforceRateLimit(env.DB, `podcast:minute:${user}`, 3, 60);
  await enforceRateLimit(env.DB, `podcast:day:${user}`, 20, 86400);
  const attempt = newId(), started = Date.now();
  const nextOpId = wantsRegenerate ? newId() : undefined;
  const claim = previous
    ? wantsRegenerate
      ? await env.DB.prepare("UPDATE chapter_podcasts SET operation_id = ?, attempt_id = ?, status = 'running', total_turns = 0, completed_turns = 0, updated_at = ?, part_started_at = NULL, error_code = NULL WHERE operation_id = ? AND attempt_id = ? AND status IN ('ready', 'failed')").bind(nextOpId!, attempt, started, previous.operation_id, previous.attempt_id).run()
      : await env.DB.prepare("UPDATE chapter_podcasts SET status = 'running', attempt_id = ?, updated_at = ?, part_started_at = NULL, error_code = NULL WHERE operation_id = ? AND attempt_id = ? AND status = 'failed'").bind(attempt, started, previous.operation_id, previous.attempt_id).run()
    : await env.DB.prepare("INSERT OR IGNORE INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?)").bind(book.id, user, target, newId(), attempt, started).run();
  const job = await readPodcastJob(env, book.id, user, target);
  if (claim.meta.changes === 1 && job) {
    if (previous && wantsRegenerate && previous.operation_id !== job.operation_id) {
      // Drop superseded operation artifacts so regenerated episodes never leak storage.
      const oldPrefix = `users/${user}/books/${book.id}/podcasts/${previous.operation_id}/`;
      let cursor: string | undefined;
      do {
        const page = await env.BOOKS.list({ prefix: oldPrefix, cursor });
        if (page.objects.length) await env.BOOKS.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    } else if (previous?.status === 'failed' && !previous.total_turns) {
      const slideData = sResultObj
        ? await sResultObj.json<{ title: string; slides: Parameters<typeof detectPodcastLanguage>[1] }>()
        : { title: (await sSourceObj!.json<{ title?: string }>()).title || target, slides: [] };
      const lang = detectPodcastLanguage(slideData.title, slideData.slides);
      const raw = await env.BOOKS.get(podcastKey(previous, 'script-raw.json'));
      if (raw) {
        try { parsePodcastScriptV2(await raw.json<string>(), slideData.title, lang); }
        catch { await env.BOOKS.delete(podcastKey(previous, 'script-raw.json')); }
      }
      const expRaw = await env.BOOKS.get(podcastKey(previous, 'script-expanded-raw.json'));
      if (expRaw) {
        try { parsePodcastScriptV2(await expRaw.json<string>(), slideData.title, lang); }
        catch { await env.BOOKS.delete(podcastKey(previous, 'script-expanded-raw.json')); }
      }
      const deckRaw = await env.BOOKS.get(podcastKey(previous, 'deck-raw.json'));
      const scriptObj = deckRaw ? await env.BOOKS.get(podcastKey(previous, 'script.json')) : null;
      if (deckRaw && scriptObj) {
        try { parsePodcastDeck(await deckRaw.json<string>(), await scriptObj.json<PodcastScript>()); }
        catch { await env.BOOKS.delete(podcastKey(previous, 'deck-raw.json')); }
      }
    }
    try {
      await env.INDEX_QUEUE.send(podcastMessageFor(job));
    } catch {
      await env.DB.prepare("UPDATE chapter_podcasts SET status = 'failed', error_code = 'podcast_queue' WHERE operation_id = ? AND attempt_id = ? AND part_started_at IS NULL").bind(job.operation_id, attempt).run();
    }
  }
  return c.json(await readPodcastState(env, await readPodcastJob(env, book.id, user, target)));
});

slides.get('/:id/podcast/audio', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const target = targetSchema.safeParse(c.req.query('target')).data;
  if (!target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const job = await readPodcastJob(c.env, book.id, user, target);
  if (!job) throw new HttpError(404, 'not_found', 'Podcast audio not found');
  const op = c.req.query('op');
  if (op && op !== job.operation_id) throw new HttpError(404, 'not_found', 'Podcast audio not found');
  const range = c.req.header('range');
  const obj = await c.env.BOOKS.get(podcastKey(job, 'audio.mp3'), range ? { range: c.req.raw.headers } : undefined);
  if (!obj) throw new HttpError(404, 'not_found', 'Podcast audio not found');
  const headers = new Headers({
    'content-type': 'audio/mpeg',
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
    etag: obj.httpEtag,
  });
  if ('body' in obj && obj.body) {
    if (range && obj.range) {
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
  throw new HttpError(404, 'not_found', 'Podcast audio not found');
});
