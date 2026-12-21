import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PodcastState } from '../../shared/podcast';
import type { SlidesResult } from '../../shared/slides';
import { getCreditBalance, grantCredits } from '../src/lib/billing';
import { billablePeakUsd, priceAi } from '../src/lib/costPricing';
import { detectPodcastLanguage, parsePodcastScript } from '../src/podcast/generate';
import { handlePodcastMessage, podcastKey, readPodcastJob, type PodcastMessage } from '../src/podcast/jobs';
import { concatMp3Segments, parseMp3AudioFrames } from '../src/podcast/mp3';
import { parseSlidesPayload } from '../src/slides/generate';
import { key as slidesKey } from '../src/slides/jobs';
import { buildEpub, Client, makeEnv, mockFetch, resetDb } from './helpers';

/**
 * Build synthetic MPEG-2 Layer III frames (24000 Hz, 64 kbps, mono -> 192 bytes/frame, 576 samples = 24 ms).
 * Header bytes: 0xFF 0xF3 0x84 0xC0 -> sync + MPEG-2 + Layer III + no CRC + 64kbps(idx 8) + 24kHz(idx 1) + mono.
 */
function buildMpeg2Frames(frameCount: number, fillByte = 0x11): Uint8Array {
  const frameLen = 192;
  const out = new Uint8Array(frameCount * frameLen);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameLen;
    out[off] = 0xff;
    out[off + 1] = 0xf3;
    out[off + 2] = 0x84;
    out[off + 3] = 0xc0;
    out.fill(fillByte, off + 4, off + frameLen);
  }
  return out;
}

/** Build a synthetic MPEG-1 Layer III frame (44100 Hz, 128 kbps, stereo -> 417 bytes/frame, 1152 samples). */
function buildMpeg1Frames(frameCount: number): Uint8Array {
  const frameLen = 417;
  const out = new Uint8Array(frameCount * frameLen);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameLen;
    out[off] = 0xff;
    out[off + 1] = 0xfb;
    out[off + 2] = 0x90;
    out[off + 3] = 0x00;
    out.fill(0x22, off + 4, off + frameLen);
  }
  return out;
}

function wrapWithTags(rawFrames: Uint8Array, { id3v2 = false, xing = false, id3v1 = false } = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (id3v2) {
    // 10-byte header + 12-byte body (synchsafe size = 12)
    const hdr = new Uint8Array(22);
    hdr[0] = 0x49; hdr[1] = 0x44; hdr[2] = 0x33; // "ID3"
    hdr[3] = 0x03; hdr[9] = 12;
    parts.push(hdr);
  }
  if (xing) {
    const vbr = buildMpeg2Frames(1, 0x00);
    // MPEG-2 mono side info is 9 bytes -> Xing tag starts at offset 4 + 9 = 13.
    vbr[13] = 0x58; vbr[14] = 0x69; vbr[15] = 0x6e; vbr[16] = 0x67; // "Xing"
    parts.push(vbr);
  }
  parts.push(rawFrames);
  if (id3v1) {
    const tag = new Uint8Array(128);
    tag[0] = 0x54; tag[1] = 0x41; tag[2] = 0x47; // "TAG"
    parts.push(tag);
  }
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.byteLength; }
  return out;
}

const sampleSlides: SlidesResult = {
  title: '第一章 海上航路',
  theme: 'history',
  slides: [
    { layout: 'overview', title: '季风与贸易', takeaway: '航运节奏由季风决定。', items: [{ heading: '东亚航线', text: '商船顺风往返广州与长崎。' }] },
    { layout: 'points', title: '港口秩序', takeaway: '账册保存了商品流转。', items: [{ heading: '档案证据', text: '清单记录了茶叶、瓷器与白银。' }] },
  ],
  operationId: 'op-slides-1',
  generatedAt: Date.now(),
};

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

describe('mp3 frame parser and concatenator', () => {
  it('strips ID3v2, Xing VBR header, and ID3v1 tags and computes exact durations', () => {
    const raw = buildMpeg2Frames(10); // 10 * 24ms = 240ms
    const wrapped = wrapWithTags(raw, { id3v2: true, xing: true, id3v1: true });
    const parsed = parseMp3AudioFrames(wrapped);
    expect(parsed.frameCount).toBe(10);
    expect(parsed.sampleRate).toBe(24000);
    expect(parsed.durationMs).toBe(240);
    expect(parsed.frames.byteLength).toBe(raw.byteLength);
  });

  it('concatenates multiple segments losslessly with cumulative millisecond durations', () => {
    const segA = wrapWithTags(buildMpeg2Frames(5, 0xaa), { id3v2: true }); // 120ms
    const segB = wrapWithTags(buildMpeg2Frames(10, 0xbb), { xing: true, id3v1: true }); // 240ms
    const joined = concatMp3Segments([segA, segB]);
    expect(joined.durationsMs).toEqual([120, 240]);
    expect(joined.totalMs).toBe(360);
    expect(joined.audio.byteLength).toBe((5 + 10) * 192);
  });

  it('parses MPEG-1 Layer III durations accurately', () => {
    const raw = buildMpeg1Frames(10); // 10 * 1152 / 44100 = 261ms
    const parsed = parseMp3AudioFrames(raw);
    expect(parsed.frameCount).toBe(10);
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.durationMs).toBe(Math.round((10 * 1152 / 44100) * 1000));
  });
});

describe('slide theme & podcast script validation', () => {
  const validSlide = {
    layout: 'overview',
    title: 'Core Idea',
    takeaway: 'Keep it concise.',
    items: [{ heading: 'Point', text: 'Supported by the chapter.' }],
  };

  it('preserves valid themes and defaults missing theme to editorial', () => {
    expect(parseSlidesPayload(JSON.stringify({ theme: 'history', slides: [validSlide] })).theme).toBe('history');
    expect(parseSlidesPayload(JSON.stringify({ theme: 'science', slides: [validSlide] })).theme).toBe('science');
    expect(parseSlidesPayload(JSON.stringify({ slides: [validSlide] })).theme).toBe('editorial');
    expect(() => parseSlidesPayload(JSON.stringify({ theme: 'neon', slides: [validSlide] }))).toThrow();
  });

  it('detects language and assigns matching host/guest voices with monotonic slideIndex', () => {
    expect(detectPodcastLanguage('第一章 起源', sampleSlides.slides)).toBe('zh');
    expect(detectPodcastLanguage('Chapter One', [{ layout: 'overview', title: 'Origins', takeaway: 'A clear start.', items: [{ heading: 'Note', text: 'Context.' }] }])).toBe('en');

    const zhScript = parsePodcastScript(
      JSON.stringify({
        turns: [
          { speaker: 'host', slideIndex: 0, text: '哇，这章一上来就讲季风。' },
          { speaker: 'guest', slideIndex: 5, text: '对，古人其实特别懂看天吃饭。' },
          { speaker: 'host', slideIndex: 0, text: '那港口账册都记了啥？' },
          { speaker: 'guest', slideIndex: 1, text: '茶叶、瓷器还有白银，特别详细。' },
        ],
      }),
      '第一章 海上航路',
      'zh',
      2,
    );
    expect(zhScript.turns.map((t) => t.voice)).toEqual(['mizai_zh', 'da_yi_zh', 'mizai_zh', 'da_yi_zh']);
    // Out-of-range 5 clamps to 1, and subsequent 0 stays monotonically at 1.
    expect(zhScript.turns.map((t) => t.slideIndex)).toEqual([0, 1, 1, 1]);

    const enScript = parsePodcastScript(
      JSON.stringify({
        turns: [
          { speaker: 'host', slideIndex: 0, text: 'This chapter opens with monsoon winds.' },
          { speaker: 'guest', slideIndex: 0, text: 'Exactly, timing shaped every voyage.' },
          { speaker: 'host', slideIndex: 1, text: 'And port ledgers kept track?' },
          { speaker: 'guest', slideIndex: 1, text: 'Down to tea, porcelain, and silver.' },
        ],
      }),
      'Chapter One',
      'en',
      2,
    );
    expect(enScript.turns.map((t) => t.voice)).toEqual(['kayla_en', 'owen_en', 'kayla_en', 'owen_en']);
    expect(() => parsePodcastScript(JSON.stringify({ turns: [{ speaker: 'host', slideIndex: 0, text: 'Too short' }] }), 'T', 'en', 2)).toThrow();
    expect(() => parsePodcastScript('not-json', 'T', 'en', 2)).toThrow();
  });
});

describe('FAL Seed TTS v3 cost pricing and billing', () => {
  const baseRow = {
    id: 'ai-fal-1',
    operation_id: 'op-1',
    book_id: 'b-1',
    feature: 'chapter_podcast',
    provider: 'fal',
    requested_model: 'bytedance/seed-tts/v3',
    response_model: 'bytedance/seed-tts/v3',
    status: 'succeeded',
    started_at: Date.now(),
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    input_characters: 200,
    raw_usage: JSON.stringify({ fal_billable_units: 0.25 }),
  };

  it('prefers X-Fal-Billable-Units when available and falls back to input characters', () => {
    const reported = priceAi(baseRow);
    expect(reported.basis).toBe('reported');
    expect(reported.usd).toBeCloseTo(0.25 * 0.02, 8);
    expect(billablePeakUsd(baseRow)).toBeCloseTo(0.25 * 0.02, 8);

    const estimatedRow = { ...baseRow, raw_usage: '{}' };
    const estimated = priceAi(estimatedRow);
    expect(estimated.basis).toBe('estimated');
    expect(estimated.usd).toBeCloseTo(0.2 * 0.02, 8);
    expect(billablePeakUsd(estimatedRow)).toBeCloseTo(0.2 * 0.02, 8);
  });

  it('never bills started or failed FAL calls', () => {
    expect(billablePeakUsd({ ...baseRow, status: 'started' })).toBeNull();
    expect(priceAi({ ...baseRow, status: 'failed' }).usd).toBeNull();
    expect(billablePeakUsd({ ...baseRow, status: 'failed' })).toBeNull();
  });
});

async function seedBookAndSlides(opts: { billingMode?: 'off' | 'enforce'; credits?: number } = {}) {
  const te = makeEnv({
    PODCAST_ENABLED: 'true',
    FAL_KEY: 'fal-test-key',
    BILLING_MODE: opts.billingMode ?? 'off',
  });
  const messages: PodcastMessage[] = [];
  const client = new Client(te);
  const { user } = await client.login();
  if (opts.credits) {
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'topup',
      credits: opts.credits,
      sourceRef: `test-topup-${user.id}`,
      expiresAt: null,
    });
  }
  const form = new FormData();
  form.set('file', new File([buildEpub({ title: '海上航路' })], 'sea.epub'));
  const { book } = (await (await client.fetch('/api/books', { method: 'POST', body: form })).json()) as { book: { id: string } };
  Object.assign(te.env, {
    INDEX_QUEUE: {
      send: vi.fn(async (m: unknown) => { messages.push(m as PodcastMessage); }),
      sendBatch: vi.fn(async () => undefined),
    },
  });
  const target = 'OEBPS/text/ch1.xhtml';
  const seedSlides = async () => {
    const sOp = 'op-slides-1';
    const now = Date.now();
    await te.env.DB.prepare(
      "INSERT INTO chapter_slides (book_id, user_id, target, operation_id, attempt_id, status, total_parts, completed_parts, updated_at) VALUES (?, ?, ?, ?, ?, 'ready', 1, 1, ?)",
    )
      .bind(book.id, user.id, target, sOp, 'att-s1', now)
      .run();
    const fakeJob = {
      book_id: book.id, user_id: user.id, target, operation_id: sOp, attempt_id: 'att-s1',
      status: 'ready' as const, total_parts: 1, completed_parts: 1, updated_at: now, part_started_at: null, error_code: null,
    };
    await te.env.BOOKS.put(slidesKey(fakeJob, 'result'), JSON.stringify(sampleSlides));
  };
  const drain = async () => {
    for (let i = 0; messages.length && i < 20; i++) {
      const m = messages.shift()!;
      await handlePodcastMessage(te.env, m);
    }
    expect(messages).toHaveLength(0);
  };
  return { te, client, user, book, target, messages, seedSlides, drain };
}

describe('podcast API, queue checkpoints, billing, range streaming, and cleanup', () => {
  it('requires ready chapter slides before starting a podcast', async () => {
    const { client, book, target } = await seedBookAndSlides();
    const res = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target } });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('podcast_requires_slides');
  });

  it('generates script + turns, concats MP3 with timestamps, bills credits, supports Range 206, enforces ownership, and cleans up on delete', async () => {
    const { te, client, user, book, target, seedSlides, drain } = await seedBookAndSlides({
      billingMode: 'enforce',
      credits: 200,
    });
    await seedSlides();

    const segs = [
      wrapWithTags(buildMpeg2Frames(5, 0x10), { id3v2: true }), // 120ms
      wrapWithTags(buildMpeg2Frames(8, 0x20), { xing: true }),  // 192ms
      wrapWithTags(buildMpeg2Frames(6, 0x30), { id3v1: true }), // 144ms
      wrapWithTags(buildMpeg2Frames(7, 0x40)),                  // 168ms
    ];
    let ttsCalls = 0;
    const mock = mockFetch({
      'https://llm.test/chat/completions': async () => Response.json({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              turns: [
                { speaker: 'host', slideIndex: 0, text: '欢迎来到这期节目，我们聊聊季风。' },
                { speaker: 'guest', slideIndex: 0, text: '对，船队都是卡着季风窗口出海的。' },
                { speaker: 'host', slideIndex: 1, text: '那港口账册具体记录了些什么？' },
                { speaker: 'guest', slideIndex: 1, text: '茶叶瓷器和白银，一笔一笔都清清楚楚。' },
              ],
            }),
          },
        }],
        usage: { prompt_tokens: 400, completion_tokens: 180 },
      }),
      'https://fal.run/bytedance/seed-tts/v3': async (req) => {
        const idx = ttsCalls++;
        expect(req.headers.get('authorization')).toBe('Key fal-test-key');
        expect(req.headers.get('x-fal-tags')).toContain('feature=chapter_podcast');
        return Response.json(
          { audio: { url: `https://v3.fal.media/files/turn-${idx}.mp3` } },
          {
            headers: {
              'x-fal-request-id': `fal-req-${idx}`,
              'x-fal-billable-units': '0.1',
            },
          },
        );
      },
      'https://v3.fal.media/files/': async (req) => {
        const idx = Number(req.url.match(/turn-(\d+)\.mp3/)![1]);
        return new Response(segs[idx]!, { headers: { 'content-type': 'audio/mpeg' } });
      },
    });

    const startRes = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target } });
    expect(startRes.status).toBe(200);
    expect(((await startRes.json()) as PodcastState).status).toBe('running');

    await drain();

    expect(ttsCalls).toBe(4);
    const ready = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(ready.status).toBe('ready');
    expect(ready.result?.language).toBe('zh');
    expect(ready.result?.durationMs).toBe(120 + 192 + 144 + 168);
    expect(ready.result?.turns.map((t) => [t.startMs, t.endMs, t.slideIndex])).toEqual([
      [0, 120, 0],
      [120, 312, 0],
      [312, 456, 1],
      [456, 624, 1],
    ]);

    // Verify FAL request IDs + billable units logged and Credits debited under enforce mode.
    const falRows = await te.env.DB.prepare(
      "SELECT provider_request_id, raw_usage, status FROM ai_usage WHERE provider = 'fal' AND user_id = ? ORDER BY started_at",
    )
      .bind(user.id)
      .all<{ provider_request_id: string; raw_usage: string; status: string }>();
    expect(falRows.results).toHaveLength(4);
    expect(falRows.results.every((r) => r.status === 'succeeded' && r.provider_request_id?.startsWith('fal-req-'))).toBe(true);
    expect(JSON.parse(falRows.results[0]!.raw_usage).fal_billable_units).toBe(0.1);
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(bal.totalMicro).toBeLessThan(200 * 1_000_000);

    // Full audio download & HTTP 206 Range streaming.
    const full = await client.fetch(ready.result!.audioUrl);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const fullBytes = new Uint8Array(await full.arrayBuffer());
    expect(fullBytes.byteLength).toBe((5 + 8 + 6 + 7) * 192);

    const partial = await client.fetch(ready.result!.audioUrl, { headers: { range: 'bytes=0-191' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-191/${fullBytes.byteLength}`);
    expect(partial.headers.get('content-length')).toBe('192');
    expect((await partial.arrayBuffer()).byteLength).toBe(192);

    // Ownership isolation for another user.
    const other = new Client(te);
    await other.login('other@example.com');
    expect((await other.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).status).toBe(404);
    expect((await other.fetch(ready.result!.audioUrl)).status).toBe(404);

    // Deleting the book purges podcasts/ objects in R2.
    const job = (await readPodcastJob(te.env, book.id, user.id, target))!;
    expect(await te.env.BOOKS.head(podcastKey(job, 'audio.mp3'))).not.toBeNull();
    const del = await client.fetch(`/api/books/${book.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await te.env.BOOKS.head(podcastKey(job, 'audio.mp3'))).toBeNull();
    expect(await te.env.BOOKS.head(podcastKey(job, 'result.json'))).toBeNull();
    mock.restore();
  });

  it('clears corrupt script-raw.json checkpoint when user explicitly retries a failed script', async () => {
    const { te, client, user, book, target, seedSlides } = await seedBookAndSlides();
    await seedSlides();
    const opId = 'op-bad-script';
    const now = Date.now();
    await te.env.DB.prepare(
      "INSERT INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, total_turns, completed_turns, updated_at, error_code) VALUES (?, ?, ?, ?, ?, 'failed', 0, 0, ?, 'podcast_script_invalid')",
    )
      .bind(book.id, user.id, target, opId, 'att-1', now)
      .run();
    const fakeJob = {
      book_id: book.id, user_id: user.id, target, operation_id: opId, attempt_id: 'att-1',
      status: 'failed' as const, total_turns: 0, completed_turns: 0, updated_at: now, part_started_at: null, error_code: 'podcast_script_invalid',
    };
    await te.env.BOOKS.put(podcastKey(fakeJob, 'script-raw.json'), JSON.stringify('{"broken":true}'));

    const res = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target, retry: true } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as PodcastState).status).toBe('running');
    expect(await te.env.BOOKS.head(podcastKey(fakeJob, 'script-raw.json'))).toBeNull();
  });
});
