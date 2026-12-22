import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { requireAuth, type AppEnv } from '../auth';
import { baseUrl, enforceRateLimit, HttpError, newId, parseBody } from '../lib/util';
import { requireCredits } from '../lib/billing';
import { key, messageFor, readJob, readState } from '../slides/jobs';
import { parseSlides, parseSummary } from '../slides/generate';
import { detectPodcastLanguage, parsePodcastDeck, parsePodcastScriptV2, type PodcastScript } from '../podcast/generate';
import { podcastEnabled, podcastKey, podcastMessageFor, podcastVideoPath, readPodcastJob, readPodcastState, type PodcastEnv } from '../podcast/jobs';
import { createOrGetPodcastShare, deletePodcastShareByOp, deletePodcastShareForChapter, readPodcastShareByOp, shareStateFromRow } from '../podcast/share';
import { ownedBook } from './books';
export const slides = new Hono<AppEnv>();
slides.use('*', requireAuth);
const jsonLimit = bodyLimit({ maxSize: 4096, onError: () => { throw new HttpError(413, 'too_large', 'Request too large'); } });
const targetSchema = z.string().min(1).max(1500);
const MAX_VIDEO_BYTES = 95 * 1024 * 1024;
const ALLOWED_VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);

function hasValidVideoMagic(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === 'video/mp4') {
    return bytes.byteLength >= 8
      && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70; // 'ftyp'
  }
  if (contentType === 'video/webm') {
    return bytes.byteLength >= 4
      && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3; // EBML
  }
  return false;
}

function safeVideoFilename(raw: string, ext: string): string {
  const cleaned = raw.replace(/[\r\n"\\/:*?<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'podcast';
  return `${cleaned}.${ext}`;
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
slides.get('/:id/slides-index', async c => {
  const book = await ownedBook(c, c.req.param('id'));
  const rows = await c.env.DB.prepare("SELECT target FROM chapter_slides WHERE book_id = ? AND user_id = ? AND status = 'ready'").bind(book.id, c.get('user').id).all<{ target: string }>();
  return c.json({ readyTargets: rows.results.map(r => r.target) });
});
slides.on(['GET', 'POST'], '/:id/slides', jsonLimit, async c => {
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

slides.on(['GET', 'POST'], '/:id/podcast', jsonLimit, async c => {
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
      // Invalidate any public share link bound to the superseded podcast operation immediately.
      await deletePodcastShareByOp(env.DB, previous.operation_id);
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
    return rangeResponse(obj, range, headers);
  }
  throw new HttpError(404, 'not_found', 'Podcast audio not found');
});

slides.put('/:id/podcast/video', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const target = targetSchema.safeParse(c.req.query('target')).data;
  if (!target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const job = await readPodcastJob(c.env, book.id, user, target);
  if (!job || job.status !== 'ready') throw new HttpError(404, 'not_found', 'Podcast not ready for video export');
  const op = c.req.query('op');
  if (op && op !== job.operation_id) throw new HttpError(409, 'podcast_changed', 'Podcast was regenerated; please reload.');
  const contentType = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!ALLOWED_VIDEO_TYPES.has(contentType)) throw new HttpError(415, 'unsupported_media_type', 'Only MP4 or WebM videos are accepted.');
  const lengthRaw = c.req.header('content-length');
  const declaredLen = lengthRaw ? Number(lengthRaw) : NaN;
  if (Number.isFinite(declaredLen) && (declaredLen < 16 || declaredLen > MAX_VIDEO_BYTES)) {
    throw new HttpError(413, 'too_large', 'Video exceeds maximum allowed size.');
  }
  await enforceRateLimit(c.env.DB, `podcast-video:day:${user}`, 30, 86400);
  const body = c.req.raw.body;
  if (!body) throw new HttpError(400, 'empty_body', 'Empty video body.');

  if (Number.isFinite(declaredLen) && typeof FixedLengthStream === 'function') {
    const reader = body.getReader();
    const peekChunks: Uint8Array[] = [];
    let peekLen = 0;
    while (peekLen < 12) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        peekChunks.push(value);
        peekLen += value.byteLength;
      }
    }
    const header = new Uint8Array(Math.min(12, peekLen));
    let off = 0;
    for (const chunk of peekChunks) {
      const take = Math.min(chunk.byteLength, header.byteLength - off);
      if (take > 0) header.set(chunk.subarray(0, take), off);
      off += take;
    }
    if (!hasValidVideoMagic(header, contentType)) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(400, 'invalid_video', 'Invalid video container header.');
    }
    const { readable, writable } = new FixedLengthStream(declaredLen);
    const pump = (async () => {
      const writer = writable.getWriter();
      let written = 0;
      try {
        for (const chunk of peekChunks) {
          written += chunk.byteLength;
          if (written > MAX_VIDEO_BYTES) throw new HttpError(413, 'too_large', 'Video exceeds maximum allowed size.');
          await writer.write(chunk);
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.byteLength) {
            written += value.byteLength;
            if (written > MAX_VIDEO_BYTES) throw new HttpError(413, 'too_large', 'Video exceeds maximum allowed size.');
            await writer.write(value);
          }
        }
        await writer.close();
      } catch (err) {
        await writer.abort(err).catch(() => undefined);
        throw err;
      }
    })();
    const [putRes] = await Promise.all([
      c.env.BOOKS.put(podcastKey(job, 'video'), readable, {
        httpMetadata: { contentType },
        customMetadata: { operationId: job.operation_id },
      }),
      pump,
    ]);
    return c.json({
      videoUrl: podcastVideoPath(book.id, target, job.operation_id),
      videoContentType: contentType as 'video/mp4' | 'video/webm',
      videoSizeBytes: putRes?.size ?? declaredLen,
    });
  }

  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (buf.byteLength < 16 || buf.byteLength > MAX_VIDEO_BYTES) {
    throw new HttpError(413, 'too_large', 'Video exceeds maximum allowed size.');
  }
  if (!hasValidVideoMagic(buf, contentType)) {
    throw new HttpError(400, 'invalid_video', 'Invalid video container header.');
  }
  await c.env.BOOKS.put(podcastKey(job, 'video'), buf, {
    httpMetadata: { contentType },
    customMetadata: { operationId: job.operation_id },
  });
  return c.json({
    videoUrl: podcastVideoPath(book.id, target, job.operation_id),
    videoContentType: contentType as 'video/mp4' | 'video/webm',
    videoSizeBytes: buf.byteLength,
  });
});

slides.get('/:id/podcast/video', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const target = targetSchema.safeParse(c.req.query('target')).data;
  if (!target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const job = await readPodcastJob(c.env, book.id, user, target);
  if (!job) throw new HttpError(404, 'not_found', 'Podcast video not found');
  const op = c.req.query('op');
  if (op && op !== job.operation_id) throw new HttpError(404, 'not_found', 'Podcast video not found');
  const range = c.req.header('range');
  const obj = await c.env.BOOKS.get(podcastKey(job, 'video'), range ? { range: c.req.raw.headers } : undefined);
  if (!obj) throw new HttpError(404, 'not_found', 'Podcast video not found');
  const contentType = obj.httpMetadata?.contentType === 'video/webm' ? 'video/webm' : 'video/mp4';
  const ext = contentType === 'video/webm' ? 'webm' : 'mp4';
  const headers = new Headers({
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
    etag: obj.httpEtag,
  });
  if (c.req.query('download') === '1') {
    const rawName = c.req.query('name') || 'podcast';
    const fname = safeVideoFilename(rawName, ext);
    const asciiFallback = fname.replace(/[^\x20-\x7e]/g, '_');
    headers.set('content-disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  }
  if ('body' in obj && obj.body) {
    return rangeResponse(obj, range, headers);
  }
  throw new HttpError(404, 'not_found', 'Podcast video not found');
});

slides.get('/:id/podcast/share', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const target = targetSchema.safeParse(c.req.query('target')).data;
  if (!target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  const job = await readPodcastJob(c.env, book.id, user, target);
  if (!job || job.status !== 'ready') return c.json({ shared: false });
  const op = c.req.query('op');
  if (op && op !== job.operation_id) return c.json({ shared: false });
  const row = await readPodcastShareByOp(c.env.DB, job.operation_id, book.id, user, target);
  return c.json(await shareStateFromRow(c.env, baseUrl(c), row));
});

slides.post('/:id/podcast/share', jsonLimit, async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const input = await parseBody(c, z.object({ target: targetSchema, rotate: z.boolean().optional() }).strict());
  const job = await readPodcastJob(c.env, book.id, user, input.target);
  if (!job || job.status !== 'ready' || !(await c.env.BOOKS.head(podcastKey(job, 'result.json')))) {
    throw new HttpError(409, 'podcast_not_ready', 'Podcast is not ready to share.');
  }
  await enforceRateLimit(c.env.DB, `podcast-share:day:${user}`, 60, 86400);
  const state = await createOrGetPodcastShare(c.env, baseUrl(c), {
    operationId: job.operation_id,
    bookId: book.id,
    userId: user,
    target: input.target,
    forceNew: Boolean(input.rotate),
  });
  return c.json(state);
});

slides.delete('/:id/podcast/share', async c => {
  const book = await ownedBook(c, c.req.param('id')), user = c.get('user').id;
  const target = targetSchema.safeParse(c.req.query('target')).data;
  if (!target) throw new HttpError(400, 'invalid_target', 'Invalid navigation target');
  await deletePodcastShareForChapter(c.env.DB, book.id, user, target);
  return c.json({ shared: false });
});
