import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PodcastState } from '../../shared/podcast';
import type { SlidesResult } from '../../shared/slides';
import { getCreditBalance, grantCredits } from '../src/lib/billing';
import { billablePeakUsd, priceAi } from '../src/lib/costPricing';
import {
  countSpokenLength,
  detectPodcastLanguage,
  parsePodcastDeck,
  parsePodcastScript,
  parsePodcastScriptV2,
  sanitizeTtsText,
  scriptNeedsExpand,
  stripAudioTags,
} from '../src/podcast/generate';
import { handlePodcastMessage, podcastKey, readPodcastJob, type PodcastMessage } from '../src/podcast/jobs';
import { buildSilenceFrames, concatMp3Segments, concatMp3SegmentsWithPauses, parseMp3AudioFrames } from '../src/podcast/mp3';
import { stripReferenceTail } from '../src/podcast/source';
import { parseSlidesPayload } from '../src/slides/generate';
import { handleSlidesMessage, key as slidesKey, type SlidesMessage } from '../src/slides/jobs';
import { buildEpub, Client, makeEnv, mockFetch, resetDb } from './helpers';

/**
 * Build synthetic MPEG-2 Layer III frames (24000 Hz, 64 kbps, mono -> 192 bytes/frame, 576 samples = 24 ms).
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
    const hdr = new Uint8Array(22);
    hdr[0] = 0x49; hdr[1] = 0x44; hdr[2] = 0x33;
    hdr[3] = 0x03; hdr[9] = 12;
    parts.push(hdr);
  }
  if (xing) {
    const vbr = buildMpeg2Frames(1, 0x00);
    vbr[13] = 0x58; vbr[14] = 0x69; vbr[15] = 0x6e; vbr[16] = 0x67;
    parts.push(vbr);
  }
  parts.push(rawFrames);
  if (id3v1) {
    const tag = new Uint8Array(128);
    tag[0] = 0x54; tag[1] = 0x41; tag[2] = 0x47;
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

function makeV2Turns(long = false) {
  const pad = long ? '这一段会把当时海员的真实细节、电台播音员的现场判断以及华盛顿白宫里每分钟都在变化的压力一一展开讲透，让听众像坐在现场一样感受历史的呼吸与转折。' : '';
  return [
    { speaker: 'host', group: 0, text: `[curious] 一九四一年十二月七号清晨，珍珠港不少人还蒙着枕头喝咖啡看漫画，以为天上的轰鸣又是演习呢。${pad}` },
    { speaker: 'guest', group: 0, text: `[thoughtful] 这种反差太强烈了，日常的松弛和战争的骤然降临几乎撞在同一个早晨，我们今天顺着现场、白宫和本土三条线展开聊。${pad}` },
    { speaker: 'host', group: 0, text: `没错，我们先看海面上短短十五分钟里发生了什么，然后再把镜头拉回华盛顿和收音机旁的普通美国家庭。${pad}` },
    { speaker: 'guest', group: 0, text: `这就像一张全章地图，听完开篇综述，后面每一个决定和误判都能严丝合缝地对上号了。${pad}` },
    { speaker: 'host', group: 1, text: `[serious] 八点十分第一批炸弹落下，亚利桑那号弹药库直接引爆，俄克拉何马号几分钟内倾覆，福特岛海面烧成一片火海。${pad}` },
    { speaker: 'guest', group: 1, text: `而且目击者居然说低空掠过的敌机飞行员还在招手大笑，那种荒诞感甚至让水兵一度以为自己在看战争片。${pad}` },
    { speaker: 'host', group: 1, text: `讲完港湾里的惨烈现场，接下来我们把视角切换到太平洋另一端的白宫，看看罗斯福接起电话的瞬间。${pad}` },
    { speaker: 'guest', group: 1, text: `对，真正考验领导力的往往不是愤怒，而是混乱信息涌进来时还能不能稳住大方向。${pad}` },
    { speaker: 'host', group: 2, text: `下午一点四十他接完诺克斯电话立刻批准戒严，又亲手把讲稿里的载入史册改成耻辱，但坚决不顺着内阁把德国扯进来。${pad}` },
    { speaker: 'guest', group: 2, text: `[chuckles] 这其实特别克制，先集中力量解决眼前的日本线，避免一开始就把国内舆论和战线拖得太散。${pad}` },
  ];
}

const v2Groups = [
  { heading: '开篇综述', summary: '从星期天清晨的误判切入，建立全章三条叙事主线。' },
  { heading: '港湾十五分钟', summary: '主力舰重创、低空突袭与目击者的荒诞感。' },
  { heading: '白宫与回响', summary: '罗斯福镇定应对、拒绝仓促牵连德国与本土反应。' },
];

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

describe('mp3 frame parser, silence generator, and concatenator', () => {
  it('strips ID3v2, Xing VBR header, and ID3v1 tags and computes exact durations', () => {
    const raw = buildMpeg2Frames(10);
    const wrapped = wrapWithTags(raw, { id3v2: true, xing: true, id3v1: true });
    const parsed = parseMp3AudioFrames(wrapped);
    expect(parsed.frameCount).toBe(10);
    expect(parsed.sampleRate).toBe(24000);
    expect(parsed.durationMs).toBe(240);
    expect(parsed.frames.byteLength).toBe(raw.byteLength);
  });

  it('concatenates segments losslessly with silent breath frames and accurate spans', () => {
    const silence = buildSilenceFrames(240);
    expect(silence.actualMs).toBe(240);
    expect(silence.bytes.byteLength).toBe(10 * 192);

    const segA = wrapWithTags(buildMpeg2Frames(5, 0xaa), { id3v2: true }); // 120ms
    const segB = wrapWithTags(buildMpeg2Frames(10, 0xbb), { xing: true, id3v1: true }); // 240ms
    const joined = concatMp3Segments([segA, segB]);
    expect(joined.durationsMs).toEqual([120, 240]);
    expect(joined.totalMs).toBe(360);

    const paused = concatMp3SegmentsWithPauses([segA, segB], [720, 600], { leadInMs: 240 });
    expect(paused.spans).toEqual([
      { startMs: 240, endMs: 360 },
      { startMs: 360 + 720, endMs: 360 + 720 + 240 },
    ]);
    expect(paused.totalMs).toBe(240 + 120 + 720 + 240 + 600);
    expect(parseMp3AudioFrames(paused.audio).durationMs).toBe(paused.totalMs);
  });

  it('parses MPEG-1 Layer III durations accurately', () => {
    const raw = buildMpeg1Frames(10);
    const parsed = parseMp3AudioFrames(raw);
    expect(parsed.frameCount).toBe(10);
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.durationMs).toBe(Math.round((10 * 1152 / 44100) * 1000));
  });
});

describe('reference tail stripping & TTS tag sanitization', () => {
  it('strips trailing English endnote clusters while keeping chapter prose intact', () => {
    const prose = '清晨的珍珠港仍旧一片宁静，海面上停泊着太平洋舰队的主力战舰，岸上的军人与家属正准备度过一个平静的星期天早晨。'.repeat(12);
    const refs = [
      'Leslie Le Fan account in LaForte and Marcello, eds., Remembering Pearl Harbor, p. 162.',
      'Ed Johann quoted in Van der Vat, Pearl Harbor: The Day of Infamy, p. 106.',
      'Shipfitter Louis Grabinski account in LaForte and Marcello, eds., Remembering Pearl Harbor, p. 66.',
      'Victor Kamont quoted in Prange, Goldstein, and Dillon, December 7, 1941, p. 230.',
    ].join('\n');
    const cleaned = stripReferenceTail(`${prose}\n\n${refs}`);
    expect(cleaned).toContain('清晨的珍珠港');
    expect(cleaned).not.toContain('Remembering Pearl Harbor');
    expect(cleaned).not.toContain('Grabinski');
  });

  it('keeps allowlisted English audio tags for TTS, strips disallowed/Chinese cues, and cleans captions', () => {
    const raw = '**[curious]** （笑）哇，[invalid_tag] 他居然说 (pause) [chuckles] 这是最棒的演习。';
    const tts = sanitizeTtsText(raw);
    expect(tts).toBe('[curious] 哇， 他居然说 [chuckles] 这是最棒的演习。');
    expect(stripAudioTags(tts)).toBe('哇， 他居然说 这是最棒的演习。');
  });
});

describe('slide theme, V2 script, and deck validation', () => {
  const validSlide = {
    layout: 'overview',
    title: 'Core Idea',
    takeaway: 'Keep it concise.',
    items: [{ heading: 'Point', text: 'Supported by the chapter.' }],
  };

  it('preserves valid themes and defaults missing theme to editorial', () => {
    expect(parseSlidesPayload(JSON.stringify({ theme: 'history', slides: [validSlide] })).theme).toBe('history');
    expect(parseSlidesPayload(JSON.stringify({ slides: [validSlide] })).theme).toBe('editorial');
    expect(() => parseSlidesPayload(JSON.stringify({ theme: 'neon', slides: [validSlide] }))).toThrow();
  });

  it('validates V1 helper and V2 script + expand threshold + deck focusItem clamping', () => {
    expect(detectPodcastLanguage('第一章 起源', sampleSlides.slides)).toBe('zh');
    expect(detectPodcastLanguage('Chapter One', 'Origins and narrative context.')).toBe('en');

    const v1 = parsePodcastScript(
      JSON.stringify({
        turns: [
          { speaker: 'host', slideIndex: 0, text: '欢迎来到这期节目。' },
          { speaker: 'guest', slideIndex: 5, text: '这章非常有意思。' },
          { speaker: 'host', slideIndex: 0, text: '那账册里记了什么？' },
          { speaker: 'guest', slideIndex: 1, text: '茶叶和白银都很详细。' },
        ],
      }),
      '第一章',
      'zh',
      2,
    );
    expect(v1.turns.map((t) => t.voice)).toEqual(['mizai_zh', 'da_yi_zh', 'mizai_zh', 'da_yi_zh']);
    expect(v1.turns.map((t) => t.slideIndex)).toEqual([0, 1, 1, 1]);

    const shortScript = parsePodcastScriptV2(JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(false) }), '第一章', 'zh');
    expect(shortScript.version).toBe(2);
    expect(scriptNeedsExpand(shortScript)).toBe(true);
    expect(shortScript.turns[0]!.text).not.toContain('[curious]');
    expect(shortScript.turns[0]!.ttsText).toContain('[curious]');

    const longScript = parsePodcastScriptV2(JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(true) }), '第一章', 'zh');
    expect(countSpokenLength(longScript.turns, 'zh')).toBeGreaterThanOrEqual(950);
    expect(scriptNeedsExpand(longScript)).toBe(false);

    const deck = parsePodcastDeck(
      JSON.stringify({
        theme: 'history',
        slides: v2Groups.map((g, i) => ({
          layout: i === 0 ? 'overview' : 'points',
          title: g.heading,
          takeaway: g.summary,
          items: [
            { heading: '要点一', text: '内容一' },
            { heading: '要点二', text: '内容二' },
          ],
        })),
        focusItems: [0, 3, null, 1, 0, 1, null, 0, 1, 0],
      }),
      shortScript,
    );
    // Out-of-range focusItem 3 clamps safely to 0.
    expect(deck.focusItems[1]).toBe(0);
    expect(deck.focusItems[2]).toBeNull();
    expect(deck.focusItems[3]).toBe(1);

    // Every editorial/infographic slide layout passes validation.
    const layouts = ['overview', 'points', 'spread', 'quote', 'numbered', 'stats', 'timeline', 'flow', 'comparison', 'hub'] as const;
    const variedDeck = parsePodcastDeck(
      JSON.stringify({
        theme: 'history',
        slides: layouts.map((layout, i) => ({
          layout,
          title: `页 ${i + 1}`,
          takeaway: '核心判断。',
          items: [{ heading: '要点', text: '详情。' }],
        })),
        focusItems: Array(shortScript.turns.length).fill(0),
      }),
      shortScript,
    );
    expect(variedDeck.slides.map((s) => s.layout)).toEqual([...layouts]);

    // Resilient V2 parsing avoids discarding paid drafts on minor LLM formatting quirks.
    const fencedScript = parsePodcastScriptV2(
      '```json\n' + JSON.stringify({
        theme: 'History',
        groups: [
          { heading: '开场', summary: '概览' },
          { heading: '收尾', summary: '总结' },
        ],
        turns: [
          { speaker: 'Host', group: '0', text: '欢迎来到今天的章节漫谈。' },
          { speaker: 'guest', group: 0, text: '对啊。' },
          { speaker: 'host', group: 0, text: '[curious]' }, // stripped empty -> skipped safely
          { speaker: 'host', group: 0, text: '让我们先看开篇的线索。' },
          { speaker: 'guest', group: 1, text: '这些细节非常值得留意。' },
          { speaker: 'host', group: 1, text: '下期我们继续聊下一章。' },
        ],
      }) + '\n```',
      '第一章',
      'zh',
    );
    expect(fencedScript.theme).toBe('history');
    expect(fencedScript.turns).toHaveLength(5);
    expect(fencedScript.turns[1]!.text).toBe('对啊。');
    expect(parsePodcastScriptV2(JSON.stringify({
      theme: null,
      groups: v2Groups,
      turns: makeV2Turns(false),
    }), '第一章', 'zh').theme).toBe('editorial');
    expect(() => parsePodcastScriptV2('{"broken":true}', '第一章', 'zh')).toThrow();

    const resilientDeck = parsePodcastDeck(
      '```json\n' + JSON.stringify({
        theme: 'UNKNOWN_THEME',
        extra: true,
        slides: [{ layout: 'overview', title: '标题', takeaway: '摘要', items: [{ heading: '要点', text: '说明', note: 'ignored' }] }],
        focusItems: ['0', 'bad', 99],
      }) + '\n```',
      fencedScript,
    );
    expect(resilientDeck.theme).toBe('history');
    expect(resilientDeck.focusItems.slice(0, 3)).toEqual([0, null, null]);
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

    const estimated = priceAi({ ...baseRow, raw_usage: '{}' });
    expect(estimated.basis).toBe('estimated');
    expect(estimated.usd).toBeCloseTo(0.2 * 0.02, 8);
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
  form.set('file', new File([buildEpub({ title: '燃烧的大洋' })], 'sea.epub'));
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
    await te.env.BOOKS.put(
      slidesKey(fakeJob, 'source'),
      JSON.stringify({ title: '第一章', parts: ['珍珠港清晨完整正文内容。'.repeat(200) + 'TAIL_MARKER_PRESENT'] }),
    );
  };
  const drain = async () => {
    for (let i = 0; messages.length && i < 30; i++) {
      const m = messages.shift()!;
      await handlePodcastMessage(te.env, m);
    }
    expect(messages).toHaveLength(0);
  };
  return { te, client, user, book, target, messages, seedSlides, drain };
}

describe('Podcast V2 API, full-chapter draft/expand/deck pipeline, voice tuning, regenerate, Range 206, and cleanup', () => {
  it('requires ready chapter slides before starting a podcast', async () => {
    const { client, book, target } = await seedBookAndSlides();
    const res = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('podcast_requires_slides');
  });

  it('runs draft -> expand -> 1:1 deck -> tuned Seed TTS v3 -> silent pauses -> regenerate -> Range 206 -> delete', async () => {
    const { te, client, user, book, target, seedSlides, drain } = await seedBookAndSlides({
      billingMode: 'enforce',
      credits: 400,
    });
    await seedSlides();

    const segs = Array.from({ length: 10 }, (_, i) => wrapWithTags(buildMpeg2Frames(5 + (i % 3), 0x10 + i), { id3v2: i === 0 }));
    const llmStages: string[] = [];
    const falBodies: Record<string, unknown>[] = [];
    let ttsCalls = 0;

    const mock = mockFetch({
      'https://llm.test/chat/completions': async (req) => {
        const body = (await req.clone().json()) as { messages: { role: string; content: string }[] };
        const sys = body.messages[0]!.content;
        const usr = body.messages[1]!.content;
        if (sys.includes('主笔编剧') || sys.includes('top-tier book podcast producer')) {
          llmStages.push('draft');
          // Verify full chapter text past 2,800 chars was passed!
          expect(usr).toContain('TAIL_MARKER_PRESENT');
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(false) }) } }],
            usage: { prompt_tokens: 900, completion_tokens: 600 },
          });
        }
        if (sys.includes('听感导演')) {
          llmStages.push('expand');
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(true) }) } }],
            usage: { prompt_tokens: 1200, completion_tokens: 1200 },
          });
        }
        llmStages.push('deck');
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                theme: 'history',
                slides: v2Groups.map((g, i) => ({
                  layout: i === 0 ? 'overview' : 'points',
                  title: g.heading,
                  takeaway: g.summary,
                  items: [
                    { heading: '卡片一', text: '详情一' },
                    { heading: '卡片二', text: '详情二' },
                  ],
                })),
                focusItems: [0, 1, null, 0, 1, 0, null, 1, 0, 1],
              }),
            },
          }],
          usage: { prompt_tokens: 800, completion_tokens: 400 },
        });
      },
      'https://fal.run/bytedance/seed-tts/v3': async (req) => {
        const idx = ttsCalls++;
        const payload = (await req.clone().json()) as Record<string, unknown>;
        falBodies.push(payload);
        expect(req.headers.get('authorization')).toBe('Key fal-test-key');
        expect(req.headers.get('x-fal-tags')).toContain('feature=chapter_podcast');
        return Response.json(
          { audio: { url: `https://v3.fal.media/files/turn-${idx}.mp3` } },
          { headers: { 'x-fal-request-id': `fal-req-${idx}`, 'x-fal-billable-units': '0.12' } },
        );
      },
      'https://v3.fal.media/files/': async (req) => {
        const idx = Number(req.url.match(/turn-(\d+)\.mp3/)![1]);
        return new Response(segs[idx % segs.length]!, { headers: { 'content-type': 'audio/mpeg' } });
      },
    });

    const startRes = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target } });
    expect(startRes.status).toBe(200);
    await drain();

    expect(llmStages).toEqual(['draft', 'expand', 'deck']);
    expect(ttsCalls).toBe(10);

    // Verify tuned voice parameters for Mizai (host) and Dayi (guest)!
    expect(falBodies[0]!.voice).toBe('mizai_zh');
    expect(falBodies[0]!.speed).toBe(0.92);
    expect(falBodies[0]!.volume).toBe(0.9);
    expect(falBodies[0]!.language).toBe('zh');
    expect(String(falBodies[0]!.voice_instruction)).toContain('Warm');
    expect(String(falBodies[0]!.text)).toContain('[curious]');

    expect(falBodies[1]!.voice).toBe('da_yi_zh');
    expect(falBodies[1]!.speed).toBe(0.9);
    expect(falBodies[1]!.volume).toBe(1.2);

    const ready = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(ready.status).toBe('ready');
    expect(ready.result?.version).toBe(2);
    expect(ready.result?.deck?.theme).toBe('history');
    expect(ready.result?.deck?.slides).toHaveLength(3);
    expect(ready.result?.turns[0]!.text).not.toContain('[curious]');
    expect(ready.result?.turns[0]!.focusItem).toBe(0);
    expect(ready.result?.audioUrl).toContain(`op=${ready.result!.operationId}`);
    // Verify cross-group slide flip leads startMs inside the breathing pause!
    const flipTurn = ready.result!.turns[4]!;
    expect(flipTurn.cueAtMs!).toBeLessThan(flipTurn.startMs);

    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(bal.totalMicro).toBeLessThan(400 * 1_000_000);

    // Full download & HTTP 206 Range streaming.
    const full = await client.fetch(ready.result!.audioUrl);
    expect(full.status).toBe(200);
    const fullLen = (await full.arrayBuffer()).byteLength;
    const partial = await client.fetch(ready.result!.audioUrl, { headers: { range: 'bytes=0-191' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-191/${fullLen}`);

    // Ownership isolation.
    const other = new Client(te);
    await other.login('other@example.com');
    expect((await other.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).status).toBe(404);
    expect((await other.fetch(ready.result!.audioUrl)).status).toBe(404);

    // Regenerate starts a fresh operation_id and purges old audio.
    const oldOp = ready.result!.operationId;
    const oldAudioUrl = ready.result!.audioUrl;
    const regen = await client.fetch(`/api/books/${book.id}/podcast`, { method: 'POST', json: { target, regenerate: true } });
    expect(regen.status).toBe(200);
    const regenState = (await regen.json()) as PodcastState;
    expect(regenState.status).toBe('running');
    const newJob = (await readPodcastJob(te.env, book.id, user.id, target))!;
    expect(newJob.operation_id).not.toBe(oldOp);
    expect((await client.fetch(oldAudioUrl)).status).toBe(404);

    // Finish regen & verify delete purges R2.
    await drain();
    const jobAfter = (await readPodcastJob(te.env, book.id, user.id, target))!;
    expect(await te.env.BOOKS.head(podcastKey(jobAfter, 'audio.mp3'))).not.toBeNull();
    expect((await client.fetch(`/api/books/${book.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await te.env.BOOKS.head(podcastKey(jobAfter, 'audio.mp3'))).toBeNull();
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

  it('auto-rewrites a turn flagged by FAL 422 content_policy_violation once, updates caption, and finishes cleanly', async () => {
    const { te, client, user, book, target, seedSlides, drain } = await seedBookAndSlides();
    await seedSlides();
    const opId = 'op-mod-422';
    const now = Date.now();
    const initialScript = {
      version: 2,
      title: '第一章',
      language: 'zh',
      theme: 'history',
      groups: [{ heading: '现场', summary: '突袭后的冲击' }],
      turns: [
        { speaker: 'host', speakerName: '咪仔', voice: 'mizai_zh', slideIndex: 0, text: '过于具象的血腥描写原文', ttsText: '过于具象的血腥描写原文' },
      ],
    };
    await te.env.DB.prepare(
      "INSERT INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, total_turns, completed_turns, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 0, ?)",
    )
      .bind(book.id, user.id, target, opId, 'att-mod-1', now)
      .run();
    const job = (await readPodcastJob(te.env, book.id, user.id, target))!;
    await te.env.BOOKS.put(podcastKey(job, 'script.json'), JSON.stringify(initialScript));

    const seg = buildMpeg2Frames(5, 0x33);
    let softenCalls = 0;
    const seenTexts: string[] = [];
    const mock = mockFetch({
      'https://fal.run/bytedance/seed-tts/v3': async (req) => {
        const payload = (await req.clone().json()) as { text: string };
        seenTexts.push(payload.text);
        if (payload.text.includes('血腥')) {
          return new Response(
            JSON.stringify({ detail: [{ type: 'content_policy_violation', categories: ['violence'], msg: 'flagged' }] }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        }
        return Response.json(
          { audio: { url: 'https://v3.fal.media/files/softened.mp3' } },
          { headers: { 'x-fal-request-id': 'fal-soft-1', 'x-fal-billable-units': '0.02' } },
        );
      },
      'https://v3.fal.media/files/': async () => new Response(seg, { headers: { 'content-type': 'audio/mpeg' } }),
      'https://llm.test/chat/completions': async () => {
        softenCalls++;
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '[serious] 幸存者的回忆格外沉重，海面上弥漫着硝烟与残骸。' }) } }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        });
      },
    });

    await handlePodcastMessage(te.env, {
      type: 'podcast', bookId: book.id, userId: user.id, target, operationId: opId, attemptId: 'att-mod-1', part: 0,
    });
    await drain();

    expect(softenCalls).toBe(1);
    expect(seenTexts).toEqual([
      '过于具象的血腥描写原文',
      '[serious] 幸存者的回忆格外沉重，海面上弥漫着硝烟与残骸。',
    ]);
    const ready = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(ready.status).toBe('ready');
    expect(ready.result?.turns[0]!.text).toBe('幸存者的回忆格外沉重，海面上弥漫着硝烟与残骸。');
    mock.restore();
  });

  it('escalates from restrained to abstract rewrite and stops cleanly after both fail', async () => {
    const { te, client, user, book, target, seedSlides } = await seedBookAndSlides();
    await seedSlides();
    const opId = 'op-mod-loop';
    const now = Date.now();
    await te.env.DB.prepare(
      "INSERT INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, total_turns, completed_turns, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 0, ?)",
    )
      .bind(book.id, user.id, target, opId, 'att-loop-1', now)
      .run();
    const job = (await readPodcastJob(te.env, book.id, user.id, target))!;
    await te.env.BOOKS.put(podcastKey(job, 'script.json'), JSON.stringify({
      version: 2, title: '第一章', language: 'zh', theme: 'history',
      groups: [{ heading: '现场', summary: '突袭' }],
      turns: [{ speaker: 'host', speakerName: '咪仔', voice: 'mizai_zh', slideIndex: 0, text: '仍然敏感的句子', ttsText: '仍然敏感的句子' }],
    }));
    await te.env.BOOKS.put(podcastKey(job, 'turn-0-softened.json'), JSON.stringify({ softenedAt: now }));
    await te.env.BOOKS.put(podcastKey(job, 'turn-0-softened-2.json'), JSON.stringify({ softenedAt: now }));

    const mock = mockFetch({
      'https://fal.run/bytedance/seed-tts/v3': async () => new Response(
        JSON.stringify({ detail: [{ type: 'content_policy_violation', categories: ['violence'] }] }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      ),
    });

    await handlePodcastMessage(te.env, {
      type: 'podcast', bookId: book.id, userId: user.id, target, operationId: opId, attemptId: 'att-loop-1', part: 0,
    });
    const failed = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toBe('podcast_tts_content_policy');
    mock.restore();
  });

  it('escalates to abstract rewrite when restrained rewrite still hits content_policy_violation', async () => {
    const { te, client, user, book, target, seedSlides, drain } = await seedBookAndSlides();
    await seedSlides();
    const opId = 'op-mod-escalate';
    const now = Date.now();
    await te.env.DB.prepare(
      "INSERT INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, total_turns, completed_turns, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 0, ?)",
    )
      .bind(book.id, user.id, target, opId, 'att-esc-1', now)
      .run();
    const job = (await readPodcastJob(te.env, book.id, user.id, target))!;
    await te.env.BOOKS.put(podcastKey(job, 'script.json'), JSON.stringify({
      version: 2, title: '第一章', language: 'zh', theme: 'history',
      groups: [{ heading: '现场', summary: '突袭' }],
      turns: [{ speaker: 'guest', speakerName: '大一', voice: 'da_yi_zh', slideIndex: 0, text: '初稿敏感句', ttsText: '初稿敏感句' }],
    }));

    const prompts: string[] = [];
    const seg = buildMpeg2Frames(5, 0x44);
    const mock = mockFetch({
      'https://fal.run/bytedance/seed-tts/v3': async (req) => {
        const payload = (await req.clone().json()) as { text: string };
        if (payload.text.includes('敏感') || payload.text.includes('腿连着脚')) {
          return new Response(
            JSON.stringify({ detail: [{ type: 'content_policy_violation', categories: ['violence'] }] }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        }
        return Response.json(
          { audio: { url: 'https://v3.fal.media/files/abstract.mp3' } },
          { headers: { 'x-fal-request-id': 'fal-abs-1', 'x-fal-billable-units': '0.02' } },
        );
      },
      'https://v3.fal.media/files/': async () => new Response(seg, { headers: { 'content-type': 'audio/mpeg' } }),
      'https://llm.test/chat/completions': async (req) => {
        const body = (await req.clone().json()) as { messages: { content: string }[] };
        prompts.push(body.messages[0]!.content);
        const text = prompts.length === 1
          ? '改写后仍然提到腿连着脚'
          : '那一刻给亲历者留下了难以磨灭的历史冲击。';
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        });
      },
    });

    await handlePodcastMessage(te.env, {
      type: 'podcast', bookId: book.id, userId: user.id, target, operationId: opId, attemptId: 'att-esc-1', part: 0,
    });
    await drain();

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('彻底改写为抽象');
    const ready = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(ready.status).toBe('ready');
    expect(ready.result?.turns[0]!.text).toBe('那一刻给亲历者留下了难以磨灭的历史冲击。');
    mock.restore();
  });

  it('delegates fresh chapter slides directly to Podcast-First V2 so only ONE unified PPT is synthesized', async () => {
    const te = makeEnv({
      PODCAST_ENABLED: 'true',
      FAL_KEY: 'fal-test-key',
      BILLING_MODE: 'enforce',
    });
    const queue: Array<SlidesMessage | PodcastMessage> = [];
    const client = new Client(te);
    const { user } = await client.login();
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', credits: 400, sourceRef: 'unified-topup', expiresAt: null });

    const form = new FormData();
    form.set('file', new File([buildEpub({ title: '统一管线测试' })], 'uni.epub'));
    const { book } = (await (await client.fetch('/api/books', { method: 'POST', body: form })).json()) as { book: { id: string } };
    Object.assign(te.env, {
      INDEX_QUEUE: {
        send: vi.fn(async (m: unknown) => { queue.push(m as SlidesMessage | PodcastMessage); }),
        sendBatch: vi.fn(async () => undefined),
      },
    });
    const target = 'OEBPS/text/ch1.xhtml';
    let standaloneSlidesCalls = 0;
    const deckCalls: number[] = [];
    const seg = buildMpeg2Frames(5, 0x55);

    const mock = mockFetch({
      'https://llm.test/chat/completions': async (req) => {
        const body = (await req.clone().json()) as { messages: { role: string; content: string }[] };
        const sys = body.messages[0]!.content;
        if (sys.includes('Compose an elegant, concise chapter slide deck')) {
          standaloneSlidesCalls++;
          throw new Error('Standalone PPT synthesis must NOT run when unified podcast is enabled');
        }
        if (sys.includes('主笔编剧') || sys.includes('top-tier book podcast producer')) {
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(true) }) } }],
            usage: { prompt_tokens: 500, completion_tokens: 800 },
          });
        }
        if (sys.includes('script director') || sys.includes('听感导演')) {
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ theme: 'history', groups: v2Groups, turns: makeV2Turns(true) }) } }],
            usage: { prompt_tokens: 500, completion_tokens: 800 },
          });
        }
        deckCalls.push(1);
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                theme: 'history',
                slides: v2Groups.map((g, i) => ({
                  layout: i === 0 ? 'overview' : 'points',
                  title: g.heading,
                  takeaway: g.summary,
                  items: [{ heading: '要点一', text: '内容一' }, { heading: '要点二', text: '内容二' }],
                })),
                focusItems: [0, 1, null, 0, 1, 0, null, 1, 0, 1],
              }),
            },
          }],
          usage: { prompt_tokens: 400, completion_tokens: 300 },
        });
      },
      'https://fal.run/bytedance/seed-tts/v3': async (_req) =>
        Response.json(
          { audio: { url: 'https://v3.fal.media/files/uni.mp3' } },
          { headers: { 'x-fal-request-id': 'fal-uni-1', 'x-fal-billable-units': '0.05' } },
        ),
      'https://v3.fal.media/files/': async () => new Response(seg, { headers: { 'content-type': 'audio/mpeg' } }),
    });

    const start = await client.fetch(`/api/books/${book.id}/slides`, { method: 'POST', json: { target } });
    expect(start.status).toBe(200);
    for (let i = 0; queue.length && i < 30; i++) {
      const msg = queue.shift()!;
      if (msg.type === 'slides') await handleSlidesMessage(te.env, msg);
      else await handlePodcastMessage(te.env, msg);
    }
    expect(queue).toHaveLength(0);
    expect(standaloneSlidesCalls).toBe(0);
    expect(deckCalls).toHaveLength(1);

    const slidesRes = (await (await client.fetch(`/api/books/${book.id}/slides?target=${encodeURIComponent(target)}`)).json()) as { status: string; errorCode?: string; result?: SlidesResult };
    const podRes = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(slidesRes, JSON.stringify(slidesRes)).toMatchObject({ status: 'ready' });
    expect(podRes, JSON.stringify(podRes)).toMatchObject({ status: 'ready' });
    expect(slidesRes.result?.theme).toBe('history');
    expect(slidesRes.result?.slides).toEqual(podRes.result?.deck?.slides);

    // Reject unsupported media type and invalid MP4 header magic bytes.
    const opId = podRes.result!.operationId;
    const videoEndpoint = `/api/books/${book.id}/podcast/video?target=${encodeURIComponent(target)}&op=${encodeURIComponent(opId)}`;
    const badType = await client.fetch(videoEndpoint, {
      method: 'PUT',
      headers: { 'content-type': 'video/x-msvideo' },
      body: new Uint8Array(64),
    });
    expect(badType.status).toBe(415);

    const badMagic = await client.fetch(videoEndpoint, {
      method: 'PUT',
      headers: { 'content-type': 'video/mp4' },
      body: new Uint8Array(64),
    });
    expect(badMagic.status).toBe(400);

    // Save a valid MP4 payload larger than sibling routes' bodyLimit caps (mindmaps 4 KB, atlas 40 KB)
    // and verify PodcastState exposes videoUrl.
    const fakeMp4Size = 128 * 1024;
    const fakeMp4 = new Uint8Array(fakeMp4Size);
    fakeMp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
    const up = await client.fetch(videoEndpoint, {
      method: 'PUT',
      headers: { 'content-type': 'video/mp4' },
      body: fakeMp4,
    });
    expect(up.status).toBe(200);
    const upJson = (await up.json()) as { videoUrl: string; videoContentType: string; videoSizeBytes: number };
    expect(upJson.videoContentType).toBe('video/mp4');
    expect(upJson.videoSizeBytes).toBe(fakeMp4Size);

    const podWithVideo = (await (await client.fetch(`/api/books/${book.id}/podcast?target=${encodeURIComponent(target)}`)).json()) as PodcastState;
    expect(podWithVideo.videoUrl).toBe(upJson.videoUrl);
    expect(podWithVideo.videoContentType).toBe('video/mp4');
    expect(podWithVideo.videoSizeBytes).toBe(fakeMp4Size);

    const dl = await client.fetch(`${upJson.videoUrl}&download=1&name=${encodeURIComponent('第一章')}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment;');
    expect(new Uint8Array(await dl.arrayBuffer()).byteLength).toBe(fakeMp4Size);

    const partial = await client.fetch(upJson.videoUrl, { headers: { range: 'bytes=0-11' } });
    expect(partial.status).toBe(206);
    expect(new Uint8Array(await partial.arrayBuffer()).byteLength).toBe(12);
    mock.restore();
  });
});
