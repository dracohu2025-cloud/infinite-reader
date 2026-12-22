import type { PodcastResult, PodcastStage, PodcastState, PodcastTurn } from '../../../shared/podcast';
import type { SlidesResult } from '../../../shared/slides';
import { requireCredits } from '../lib/billing';
import { createCostMeter } from '../lib/costMeter';
import { HttpError } from '../lib/util';
import { key as slidesKey, readJob as readSlidesJob, type SlidesJob } from '../slides/jobs';
import {
  detectPodcastLanguage,
  generateDeckFromPodcast,
  generatePodcastScriptV2,
  parsePodcastDeck,
  parsePodcastScriptV2,
  polishAndExpandScriptV2,
  scriptNeedsExpand,
  softenTurnForTts,
  synthesizePodcastTurn,
  type PodcastDeckPayload,
  type PodcastScript,
} from './generate';
import { concatMp3SegmentsWithPauses } from './mp3';
import { loadChapterMaterialForPodcast } from './source';

export const PODCAST_STALE_AFTER = 10 * 60_000;

// Breath pauses injected cleanly via valid MPEG silent frames (zero FFmpeg required).
const LEAD_IN_PAUSE_MS = 250;
const SAME_GROUP_PAUSE_MS = 320;
const CROSS_GROUP_PAUSE_MS = 720;
const TAIL_PAUSE_MS = 600;
const SLIDE_FLIP_LEAD_MS = 520;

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
export const podcastAudioPath = (bookId: string, target: string, opId?: string) =>
  `/api/books/${encodeURIComponent(bookId)}/podcast/audio?target=${encodeURIComponent(target)}${opId ? `&op=${encodeURIComponent(opId)}` : ''}`;
export const podcastVideoPath = (bookId: string, target: string, opId?: string) =>
  `/api/books/${encodeURIComponent(bookId)}/podcast/video?target=${encodeURIComponent(target)}${opId ? `&op=${encodeURIComponent(opId)}` : ''}`;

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

async function detectRunningStage(env: PodcastEnv, job: PodcastJob): Promise<PodcastStage> {
  if (job.total_turns > 0) return 'audio';
  if (await env.BOOKS.head(podcastKey(job, 'script.json'))) return 'deck';
  if (await env.BOOKS.head(podcastKey(job, 'script-draft.json'))) return 'polish';
  return 'draft';
}

export async function readPodcastState(env: PodcastEnv, job: PodcastJob | null): Promise<PodcastState> {
  const enabled = podcastEnabled(env);
  if (!job) return { status: 'missing', enabled };
  const saved = await env.BOOKS.get(podcastKey(job, 'result.json'));
  if (saved) {
    const videoHead = await env.BOOKS.head(podcastKey(job, 'video'));
    const rawCt = videoHead?.httpMetadata?.contentType;
    const videoContentType = rawCt === 'video/webm' ? 'video/webm' : rawCt === 'video/mp4' ? 'video/mp4' : undefined;
    return {
      status: 'ready',
      completed: job.total_turns,
      total: job.total_turns,
      result: await saved.json<PodcastResult>(),
      ...(videoHead && videoContentType
        ? {
            videoUrl: podcastVideoPath(job.book_id, job.target, job.operation_id),
            videoContentType,
            videoSizeBytes: videoHead.size,
          }
        : {}),
      enabled,
    };
  }
  const status = job.status === 'running' && Date.now() - job.updated_at > PODCAST_STALE_AFTER
    ? 'interrupted'
    : job.status === 'ready'
      ? 'failed'
      : job.status;
  const stage = status === 'running' ? await detectRunningStage(env, job) : undefined;
  return {
    status,
    ...(stage ? { stage } : {}),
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

async function loadSlidesSourceContext(env: Env, job: PodcastJob): Promise<{ sJob: SlidesJob; fallbackSlides: SlidesResult | null; title: string }> {
  const sJob = await readSlidesJob(env, job.book_id, job.user_id, job.target);
  if (!sJob) throw new HttpError(409, 'podcast_requires_slides', 'Generate chapter slides before creating the podcast.');
  const saved = await env.BOOKS.get(slidesKey(sJob, 'result'));
  if (saved) {
    const slides = await saved.json<SlidesResult>();
    return { sJob, fallbackSlides: slides, title: slides.title };
  }
  const srcObj = await env.BOOKS.get(slidesKey(sJob, 'source'));
  if (!srcObj) throw new HttpError(409, 'podcast_requires_slides', 'Wait for chapter slides to finish before creating the podcast.');
  const src = await srcObj.json<{ title?: string }>();
  return { sJob, fallbackSlides: null, title: src.title || job.target };
}

async function syncDeckToChapterSlides(env: Env, job: PodcastJob, title: string, deck: PodcastDeckPayload) {
  const sJob = await readSlidesJob(env, job.book_id, job.user_id, job.target);
  if (!sJob) return;
  const now = Date.now();
  const slidesResult: SlidesResult = {
    title,
    theme: deck.theme,
    slides: deck.slides,
    operationId: job.operation_id,
    generatedAt: now,
  };
  await env.BOOKS.put(slidesKey(sJob, 'result'), JSON.stringify(slidesResult), { httpMetadata: { contentType: 'application/json' } });
  await env.DB.prepare(
    "UPDATE chapter_slides SET status = 'ready', completed_parts = total_parts, part_started_at = NULL, error_code = NULL, updated_at = ? WHERE operation_id = ?",
  )
    .bind(now, sJob.operation_id)
    .run();
}

async function touchRunning(env: Env, job: PodcastJob) {
  await env.DB.prepare(
    "UPDATE chapter_podcasts SET part_started_at = NULL, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running'",
  )
    .bind(Date.now(), job.operation_id, job.attempt_id)
    .run();
}

async function processPodcast(env: PodcastEnv, job: PodcastJob, message: PodcastMessage) {
  if (!(await activeBook(env, job))) return;

  // Phase -1 (Podcast-First V2): draft -> optional expand/polish -> 1:1 reverse-anchored deck.
  // Each LLM call is checkpointed and re-enqueued individually to stay well inside Worker limits.
  if (!job.total_turns) {
    const existingScriptObj = await env.BOOKS.get(podcastKey(job, 'script.json'));
    let script: PodcastScript;

    if (!existingScriptObj) {
      const draftObj = await env.BOOKS.get(podcastKey(job, 'script-draft.json'));
      if (!draftObj) {
        // Step 1a: Full-chapter (or complete summaries) V2 script draft.
        const { sJob, fallbackSlides, title: fallbackTitle } = await loadSlidesSourceContext(env, job);
        const material = await loadChapterMaterialForPodcast(env, sJob, fallbackTitle);
        const fallbackMaterial = material.text
          || (fallbackSlides
            ? fallbackSlides.slides.map((s) => `${s.title}\n${s.takeaway}\n${s.items.map((it) => `${it.heading}: ${it.text}`).join('\n')}`).join('\n\n')
            : '');
        const lang = detectPodcastLanguage(material.title, fallbackMaterial);

        const rawObj = await env.BOOKS.get(podcastKey(job, 'script-raw.json'));
        let draft: PodcastScript;
        if (rawObj) {
          draft = parsePodcastScriptV2(await rawObj.json<string>(), material.title, lang);
        } else {
          await requireCredits(env, { id: job.user_id }, 'chapter_podcast', { minCredits: 0.001 });
          const claim = await env.DB.prepare(
            "UPDATE chapter_podcasts SET part_started_at = ?, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND total_turns = 0 AND part_started_at IS NULL",
          )
            .bind(Date.now(), Date.now(), job.operation_id, job.attempt_id)
            .run();
          if (claim.meta.changes !== 1) return;
          draft = await generatePodcastScriptV2(
            env,
            { title: material.title, material: fallbackMaterial, mode: material.text ? material.mode : 'summaries', language: lang },
            { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id },
            (raw) => saveObject(env, job, 'script-raw.json', JSON.stringify(raw), 'application/json'),
          );
        }
        await saveObject(env, job, 'script-draft.json', JSON.stringify(draft), 'application/json');
        await touchRunning(env, job);
        await advance(env, job);
        return;
      }

      // Step 1b: Quality gate — automatically expand/polish if draft came out too short (< 950 zh chars / < 450 en words).
      const draft = await draftObj.json<PodcastScript>();
      if (scriptNeedsExpand(draft)) {
        const expRawObj = await env.BOOKS.get(podcastKey(job, 'script-expanded-raw.json'));
        if (expRawObj) {
          script = parsePodcastScriptV2(await expRawObj.json<string>(), draft.title, draft.language);
        } else {
          const { sJob, title: fallbackTitle } = await loadSlidesSourceContext(env, job);
          const material = await loadChapterMaterialForPodcast(env, sJob, fallbackTitle);
          await requireCredits(env, { id: job.user_id }, 'chapter_podcast', { minCredits: 0.001 });
          const claim = await env.DB.prepare(
            "UPDATE chapter_podcasts SET part_started_at = ?, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND total_turns = 0 AND part_started_at IS NULL",
          )
            .bind(Date.now(), Date.now(), job.operation_id, job.attempt_id)
            .run();
          if (claim.meta.changes !== 1) return;
          script = await polishAndExpandScriptV2(
            env,
            draft,
            material.text,
            { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id },
            (raw) => saveObject(env, job, 'script-expanded-raw.json', JSON.stringify(raw), 'application/json'),
          );
        }
      } else {
        script = draft;
      }
      await saveObject(env, job, 'script.json', JSON.stringify(script), 'application/json');
      await touchRunning(env, job);
      await advance(env, job);
      return;
    }

    script = await existingScriptObj.json<PodcastScript>();

    // Step 1c: Reverse-anchor a 1:1 themed HTML slide deck directly from the finalized script groups.
    const existingDeckObj = await env.BOOKS.get(podcastKey(job, 'deck.json'));
    if (!existingDeckObj && script.groups?.length) {
      const deckRawObj = await env.BOOKS.get(podcastKey(job, 'deck-raw.json'));
      let deck: PodcastDeckPayload;
      if (deckRawObj) {
        deck = parsePodcastDeck(await deckRawObj.json<string>(), script);
      } else {
        await requireCredits(env, { id: job.user_id }, 'chapter_podcast', { minCredits: 0.001 });
        const claim = await env.DB.prepare(
          "UPDATE chapter_podcasts SET part_started_at = ?, updated_at = ? WHERE operation_id = ? AND attempt_id = ? AND status = 'running' AND total_turns = 0 AND part_started_at IS NULL",
        )
          .bind(Date.now(), Date.now(), job.operation_id, job.attempt_id)
          .run();
        if (claim.meta.changes !== 1) return;
        deck = await generateDeckFromPodcast(
          env,
          script,
          { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id },
          (raw) => saveObject(env, job, 'deck-raw.json', JSON.stringify(raw), 'application/json'),
        );
      }
      await saveObject(env, job, 'deck.json', JSON.stringify(deck), 'application/json');
      // Make this single unified deck canonical for the chapter right away (even before audio synthesis finishes).
      await syncDeckToChapterSlides(env, job, script.title, deck);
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
      let bytes: Uint8Array | undefined;
      const aiCtx = { operationId: job.operation_id, userId: job.user_id, bookId: job.book_id };
      const attemptSoften = async (level: 'restrained' | 'abstract', marker: string) => {
        const rewritten = await softenTurnForTts(env, script.turns[turnIdx]!, script.language, aiCtx, level);
        script.turns[turnIdx] = rewritten;
        await saveObject(env, job, marker, JSON.stringify({ level, softenedAt: Date.now() }), 'application/json');
        await saveObject(env, job, 'script.json', JSON.stringify(script), 'application/json');
        return synthesizePodcastTurn(env, rewritten, script.language, aiCtx);
      };
      try {
        bytes = await synthesizePodcastTurn(env, script.turns[turnIdx]!, script.language, aiCtx);
      } catch (err) {
        if (!(err instanceof HttpError && err.code === 'podcast_tts_content_policy')) throw err;
        // Up to two escalating rewrites (restrained -> abstract) per turn when TTS flags graphic wording.
        const m1 = `turn-${turnIdx}-softened.json`;
        const m2 = `turn-${turnIdx}-softened-2.json`;
        if (!(await env.BOOKS.head(podcastKey(job, m1)))) {
          try {
            bytes = await attemptSoften('restrained', m1);
          } catch (err2) {
            if (!(err2 instanceof HttpError && err2.code === 'podcast_tts_content_policy')) throw err2;
            bytes = await attemptSoften('abstract', m2);
          }
        } else if (!(await env.BOOKS.head(podcastKey(job, m2)))) {
          bytes = await attemptSoften('abstract', m2);
        } else {
          throw err;
        }
      }
      await saveObject(env, job, turnFile, bytes!, 'audio/mpeg');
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

  // Step 3: Losslessly concatenate turns with natural silent breath frames + slide flip lead cues!
  const segments: Uint8Array[] = [];
  for (let i = 0; i < script.turns.length; i++) {
    const seg = await env.BOOKS.get(podcastKey(job, `turn-${i}.mp3`));
    if (!seg) throw new HttpError(500, 'podcast_segment_missing', 'Podcast audio segment missing.');
    segments.push(new Uint8Array(await seg.arrayBuffer()));
  }

  const pausesAfterMs = script.turns.map((t, i) => {
    const next = script.turns[i + 1];
    if (!next) return TAIL_PAUSE_MS;
    return next.slideIndex !== t.slideIndex ? CROSS_GROUP_PAUSE_MS : SAME_GROUP_PAUSE_MS;
  });

  const joined = concatMp3SegmentsWithPauses(segments, pausesAfterMs, { leadInMs: LEAD_IN_PAUSE_MS });
  const deckObj = await env.BOOKS.get(podcastKey(job, 'deck.json'));
  const deckPayload = deckObj ? await deckObj.json<PodcastDeckPayload>() : null;
  const maxSlideIdx = deckPayload ? Math.max(0, deckPayload.slides.length - 1) : Number.MAX_SAFE_INTEGER;

  const turns: PodcastTurn[] = script.turns.map((t, i) => {
    const span = joined.spans[i] ?? { startMs: 0, endMs: 0 };
    const prev = script.turns[i - 1];
    const isSlideChange = i > 0 && t.slideIndex !== prev!.slideIndex;
    const clampedSlide = Math.min(Math.max(0, t.slideIndex), maxSlideIdx);
    const focusItem = deckPayload ? (deckPayload.focusItems[i] ?? null) : undefined;
    return {
      speaker: t.speaker,
      speakerName: t.speakerName,
      voice: t.voice,
      text: t.text,
      slideIndex: clampedSlide,
      ...(focusItem !== undefined ? { focusItem } : {}),
      startMs: span.startMs,
      endMs: span.endMs,
      // Flip slides gently inside the breathing pause BEFORE the new section starts speaking.
      cueAtMs: isSlideChange ? Math.max(0, span.startMs - SLIDE_FLIP_LEAD_MS) : span.startMs,
    };
  });

  const deck: SlidesResult | undefined = deckPayload
    ? {
        title: script.title,
        theme: deckPayload.theme,
        slides: deckPayload.slides,
        operationId: job.operation_id,
        generatedAt: Date.now(),
      }
    : undefined;

  await saveObject(env, job, 'audio.mp3', joined.audio, 'audio/mpeg');
  const result: PodcastResult = {
    version: script.version === 2 ? 2 : 1,
    title: script.title,
    language: script.language,
    durationMs: joined.totalMs,
    turns,
    ...(deck ? { deck } : {}),
    audioUrl: podcastAudioPath(job.book_id, job.target, job.operation_id),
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
    const sJob = await readSlidesJob(env, job.book_id, job.user_id, job.target);
    if (sJob && sJob.status === 'running' && !(await env.BOOKS.head(slidesKey(sJob, 'result')))) {
      await env.DB.prepare(
        "UPDATE chapter_slides SET status = 'failed', error_code = ?, part_started_at = NULL, updated_at = ? WHERE operation_id = ? AND status = 'running'",
      )
        .bind(error.code, Date.now(), sJob.operation_id)
        .run();
    }
  } finally {
    await meter.finish(job.user_id, job.book_id, '章节播客后台任务', started, status);
  }
}
