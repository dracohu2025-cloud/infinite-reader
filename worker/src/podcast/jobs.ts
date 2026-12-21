import type { PodcastResult, PodcastState, PodcastTurn } from '../../../shared/podcast';
import type { SlidesResult } from '../../../shared/slides';
import { requireCredits } from '../lib/billing';
import { createCostMeter } from '../lib/costMeter';
import { HttpError } from '../lib/util';
import { key as slidesKey, readJob as readSlidesJob } from '../slides/jobs';
import { generatePodcastScript, parsePodcastScript, synthesizePodcastTurn, type PodcastScript } from './generate';
import { concatMp3Segments } from './mp3';

export const PODCAST_STALE_AFTER = 10 * 60_000;

export interface PodcastMessage {
  type: 'podcast';
  bookId: string;
  userId: string;
  target: string;
  operationId: string;
  attemptId: string;
  part: number;
}

export interface PodcastJob {
  book_id: string;
  user_id: string;
  target: string;
  operation_id: string;
  attempt_id: string;
  status: 'running' | 'ready' | 'failed';
  total_turns: number;
  completed_turns: number;
  updated_at: number;
  part_started_at: number | null;
  error_code: string | null;
}

export type PodcastEnv = Env & { FAL_KEY?: string; PODCAST_ENABLED?: string };

export function podcastEnabled(env: PodcastEnv): boolean {
  return env.PODCAST_ENABLED === 'true' && Boolean(env.FAL_KEY) && Boolean(env.DEEPSEEK_API_KEY);
}

export const podcastPrefix = (user: string, book: string) => `users/${user}/books/${book}/podcasts/`;
export const podcastKey = (job: PodcastJob, name: string) => `${podcastPrefix(job.user_id, job.book_id)}${job.operation_id}/${name}`;
export const podcastAudioPath = (bookId: string, target: string) => `/api/books/${encodeURIComponent(bookId)}/podcast/audio?target=${encodeURIComponent(target)}`;

export const readPodcastJob = (env: Env, book: string, user: string, target: string) =>
  env.DB.prepare('SELECT * FROM chapter_podcasts WHERE book_id = ? AND user_id = ? AND target = ?')
    .bind(book, user, target)
    .first<PodcastJob>();

export const podcastMessageFor = (job: PodcastJob): PodcastMessage => ({
  type: 'podcast',
  bookId: job.book_id,
  userId: job.user_id,
  target: job.target,
  operationId: job.operation_id,
  attemptId: job.attempt_id,
  part: job.total_turns ? job.completed_turns : -1,
});

export async function readPodcastState(env: PodcastEnv, job: PodcastJob | null): Promise<PodcastState> {
  const enabled = podcastEnabled(env);
  if (!job) return { status: 'missing', enabled };
  const saved = await env.BOOKS.get(podcastKey(job, 'result.json'));
  if (saved) {
    return {
      status: 'ready',
      completed: job.total_turns,
      total: job.total_turns,
      result: await saved.json<PodcastResult>(),
      enabled,
    };
  }
  return {
    status: job.status === 'running' && Date.now() - job.updated_at > PODCAST_STALE_AFTER ? 'interrupted' : job.status === 'ready' ? 'failed' : job.status,
    completed: job.completed_turns,
    total: job.total_turns,
    ...(job.error_code ? { errorCode: job.error_code } : {}),
    enabled,
  };
}

export async function deletePodcasts(bucket: R2Bucket, user: string, book: string) {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: podcastPrefix(user, book), cursor });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

const activeBook = (env: Env, job: PodcastJob) =>
  env.DB.prepare("SELECT id, user_id FROM books WHERE id = ? AND user_id = ? AND status != 'deleting'")
    .bind(job.book_id, job.user_id)
    .first<{ id: string; user_id: string }>();

async function saveObject(env: Env, job: PodcastJob, name: string, body: string | Uint8Array, contentType: string) {
  await env.BOOKS.put(podcastKey(job, name), body, { httpMetadata: { contentType } });
  if (!(await activeBook(env, job))) {
    await deletePodcasts(env.BOOKS, job.user_id, job.book_id);
    throw new HttpError(404, 'not_found', 'Book not found');
  }
}

async function advance(env: Env, job: PodcastJob) {
  const current = await readPodcastJob(env, job.book_id, job.user_id, job.target);
  if (current?.status === 'running' && current.attempt_id === job.attempt_id) {
    await env.INDEX_QUEUE.send(podcastMessageFor(current));
  }
}

async function loadSlidesForPodcast(env: Env, job: PodcastJob): Promise<{ slides: SlidesResult; excerpt?: string }> {
  const sJob = await readSlidesJob(env, job.book_id, job.user_id, job.target);
  if (!sJob) throw new HttpError(409, 'podcast_requires_slides', 'Generate chapter slides before creating the podcast.');
  const saved = await env.BOOKS.get(slidesKey(sJob, 'result'));
  if (!saved) throw new HttpError(409, 'podcast_requires_slides', 'Wait for chapter slides to finish before creating the podcast.');
  const slides = await saved.json<SlidesResult>();
  let excerpt: string | undefined;
  try {
    const srcObj = await env.BOOKS.get(slidesKey(sJob, 'source'));
    if (srcObj) {
      const src = await srcObj.json<{ parts?: string[] }>();
      if (src.parts?.length) excerpt = src.parts[0]!.slice(0, 2800);
    }
  } catch { /* optional enrichment */ }
  return { slides, excerpt };
}

async function processPodcast(env: PodcastEnv, job: PodcastJob, message: PodcastMessage) {
  if (!(await activeBook(env, job))) return;

  // Step 1: Generate script aligned to slides[] and persist before synthesizing audio.
  if (!job.total_turns) {
    const existingScript = await env.BOOKS.get(podcastKey(job, 'script.json'));
    let script: PodcastScript;
    if (existingScript) {
      script = await existingScript.json<PodcastScript>();
    } else {
      const { slides, excerpt } = await loadSlidesForPodcast(env, job);
      const rawObj = await env.BOOKS.get(podcastKey(job, 'script-raw.json'));
      if (rawObj) {
        const raw = await rawObj.json<string>();
        const lang = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(slides.title + slides.slides.map((s) => s.title).join('')) ? 'zh' : 'en';
        script = parsePodcastScript(raw, slides.title, lang, slides.slides.length);
      } else {
        await requireCredits(env, { id: job.user_id }, 'chapter_podcast', { minCredits: 0.001 });
        const claim = await env.DB.prepare(
          "UPDATE chapter_podcasts SET part_started_at = ?, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND total_turns = 0 AND part_started_at IS NULL",
        )
          .bind(Date.now(), Date.now(), job.operation_id, job.attempt_id)
          .run();
        if (claim.meta.changes !== 1) return;
        script = await generatePodcastScript(
          env,
          { title: slides.title, slides: slides.slides, excerpt },
          { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id },
          (raw) => saveObject(env, job, 'script-raw.json', JSON.stringify(raw), 'application/json'),
        );
      }
      await saveObject(env, job, 'script.json', JSON.stringify(script), 'application/json');
    }
    await env.DB.prepare(
      "UPDATE chapter_podcasts SET total_turns = ?, completed_turns = 0, part_started_at = NULL, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND total_turns = 0 AND status = 'running'",
    )
      .bind(script.turns.length, Date.now(), job.operation_id, job.attempt_id)
      .run();
    await advance(env, job);
    return;
  }

  if (message.part < job.completed_turns) {
    await advance(env, job);
    return;
  }
  if (message.part !== job.completed_turns) return;

  const scriptObj = await env.BOOKS.get(podcastKey(job, 'script.json'));
  if (!scriptObj) throw new HttpError(500, 'podcast_script_missing', 'Podcast script missing.');
  const script = await scriptObj.json<PodcastScript>();
  const turnIdx = job.completed_turns;

  // Step 2: Synthesize one turn per queue message (checkpointed in R2 so retries never re-bill completed turns).
  if (turnIdx < script.turns.length) {
    const turnFile = `turn-${turnIdx}.mp3`;
    const existingAudio = await env.BOOKS.get(podcastKey(job, turnFile));
    if (!existingAudio) {
      await requireCredits(env, { id: job.user_id }, 'chapter_podcast', { minCredits: 0.001 });
      const claim = await env.DB.prepare(
        "UPDATE chapter_podcasts SET part_started_at = ?, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND completed_turns = ? AND part_started_at IS NULL",
      )
        .bind(Date.now(), Date.now(), job.operation_id, job.attempt_id, turnIdx)
        .run();
      if (claim.meta.changes !== 1) return;
      const bytes = await synthesizePodcastTurn(
        env,
        script.turns[turnIdx]!,
        script.language,
        { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id },
      );
      await saveObject(env, job, turnFile, bytes, 'audio/mpeg');
    }
    const nextDone = turnIdx + 1;
    if (nextDone < script.turns.length) {
      await env.DB.prepare(
        "UPDATE chapter_podcasts SET completed_turns = ?, part_started_at = NULL, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND completed_turns = ?",
      )
        .bind(nextDone, Date.now(), job.operation_id, job.attempt_id, turnIdx)
        .run();
      await advance(env, job);
      return;
    }
  }

  // Step 3: Losslessly concatenate all turn MP3s and record exact millisecond timestamps for slide auto-flip!
  const segments: Uint8Array[] = [];
  for (let i = 0; i < script.turns.length; i++) {
    const seg = await env.BOOKS.get(podcastKey(job, `turn-${i}.mp3`));
    if (!seg) throw new HttpError(500, 'podcast_segment_missing', 'Podcast audio segment missing.');
    segments.push(new Uint8Array(await seg.arrayBuffer()));
  }
  const joined = concatMp3Segments(segments);
  let cursorMs = 0;
  const turns: PodcastTurn[] = script.turns.map((t, i) => {
    const dur = joined.durationsMs[i] ?? 0;
    const startMs = cursorMs;
    const endMs = cursorMs + dur;
    cursorMs = endMs;
    return { ...t, startMs, endMs };
  });

  await saveObject(env, job, 'audio.mp3', joined.audio, 'audio/mpeg');
  const result: PodcastResult = {
    title: script.title,
    language: script.language,
    durationMs: joined.totalMs,
    turns,
    audioUrl: podcastAudioPath(job.book_id, job.target),
    generatedAt: Date.now(),
    operationId: job.operation_id,
  };
  await saveObject(env, job, 'result.json', JSON.stringify(result), 'application/json');
  await env.DB.prepare(
    "UPDATE chapter_podcasts SET status = 'ready', completed_turns = total_turns, part_started_at = NULL, updated_at = ?, error_code = NULL WHERE operation_id = ? AND attempt_id = ? AND status = 'running'",
  )
    .bind(Date.now(), job.operation_id, job.attempt_id)
    .run();
}

export async function handlePodcastMessage(input: PodcastEnv, message: PodcastMessage) {
  if (!podcastEnabled(input)) {
    await input.DB.prepare(
      "UPDATE chapter_podcasts SET status = 'failed', error_code = 'podcast_disabled', updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running'",
    )
      .bind(Date.now(), message.operationId, message.attemptId)
      .run();
    return;
  }
  const meter = createCostMeter(input);
  const env = meter.env as PodcastEnv;
  const job = await readPodcastJob(env, message.bookId, message.userId, message.target);
  if (!job || job.status !== 'running' || job.operation_id !== message.operationId || job.attempt_id !== message.attemptId) return;
  const started = Date.now();
  let status = 'succeeded';
  try {
    await processPodcast(env, job, message);
  } catch (error) {
    status = 'failed';
    if (!(error instanceof HttpError)) throw error;
    await env.DB.prepare(
      "UPDATE chapter_podcasts SET status = 'failed', error_code = ?, part_started_at = NULL, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running'",
    )
      .bind(error.code, Date.now(), job.operation_id, job.attempt_id)
      .run();
  } finally {
    await meter.finish(job.user_id, job.book_id, '章节播客后台任务', started, status);
  }
}
