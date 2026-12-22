import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PodcastResult, PodcastShareState, SharedPodcastPayload } from '../../shared/podcast';
import { sharedPodcastTokenFromPath } from '../../shared/podcast';
import type { SlidesResult } from '../../shared/slides';
import { grantCredits } from '../src/lib/billing';
import { podcastKey } from '../src/podcast/jobs';
import { key as slidesKey } from '../src/slides/jobs';
import { buildEpub, Client, makeEnv, mockFetch, resetDb } from './helpers';

function buildMpeg2Frames(frameCount: number, fillByte = 0x33): Uint8Array {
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

async function seedReadyPodcast(env: ReturnType<typeof makeEnv>['env'], userId: string, bookId: string, target = 'ch1.xhtml') {
  const slideOpId = `slides-op-${bookId}`;
  const podcastOpId = `podcast-op-${bookId}`;
  const now = Date.now();
  const slidesResult: SlidesResult = {
    title: '第一章 海上航路',
    theme: 'history',
    slides: [
      {
        layout: 'overview',
        title: '季风与航程',
        takeaway: '季风决定贸易往返节律。',
        items: [{ heading: '东亚航线', text: '冬季顺风南下，夏季北返。' }],
      },
      {
        layout: 'points',
        title: '港口账册',
        takeaway: '清单记录了茶叶与白银。',
        items: [{ heading: '档案细节', text: '关税记录保存完整。' }],
      },
    ],
    operationId: slideOpId,
    generatedAt: now,
  };
  await env.DB.prepare(
    "INSERT INTO chapter_slides (book_id, user_id, target, operation_id, attempt_id, status, total_parts, completed_parts, updated_at) VALUES (?, ?, ?, ?, 'att-s', 'ready', 1, 1, ?)",
  ).bind(bookId, userId, target, slideOpId, now).run();
  await env.BOOKS.put(
    slidesKey({ book_id: bookId, user_id: userId, target, operation_id: slideOpId, attempt_id: 'att-s', status: 'ready', total_parts: 1, completed_parts: 1, updated_at: now, part_started_at: null, error_code: null }, 'result'),
    JSON.stringify(slidesResult),
    { httpMetadata: { contentType: 'application/json' } },
  );
  await env.BOOKS.put(
    slidesKey({ book_id: bookId, user_id: userId, target, operation_id: slideOpId, attempt_id: 'att-s', status: 'ready', total_parts: 1, completed_parts: 1, updated_at: now, part_started_at: null, error_code: null }, 'source'),
    JSON.stringify({ title: '第一章 海上航路', text: '秘密正文仅限书主阅读' }),
    { httpMetadata: { contentType: 'application/json' } },
  );

  const audio = buildMpeg2Frames(8);
  const result: PodcastResult = {
    version: 2,
    title: '第一章 海上航路',
    language: 'zh',
    durationMs: 1920,
    turns: [
      { speaker: 'host', speakerName: '咪仔', voice: 'mizai_zh', text: '欢迎来到这一章的漫谈。', slideIndex: 0, focusItem: 0, startMs: 240, endMs: 960, cueAtMs: 240 },
      { speaker: 'guest', speakerName: '大一', voice: 'da_yi_zh', text: '季风和账册是两条关键线索。', slideIndex: 1, focusItem: 0, startMs: 1200, endMs: 1800, cueAtMs: 960 },
    ],
    deck: slidesResult,
    audioUrl: `/api/books/${bookId}/podcast/audio?target=${encodeURIComponent(target)}&op=${podcastOpId}`,
    generatedAt: now,
    operationId: podcastOpId,
  };
  const job = {
    book_id: bookId,
    user_id: userId,
    target,
    operation_id: podcastOpId,
    attempt_id: 'att-p',
    status: 'ready' as const,
    total_turns: 2,
    completed_turns: 2,
    updated_at: now,
    part_started_at: null,
    error_code: null,
  };
  await env.DB.prepare(
    "INSERT INTO chapter_podcasts (book_id, user_id, target, operation_id, attempt_id, status, total_turns, completed_turns, updated_at) VALUES (?, ?, ?, ?, 'att-p', 'ready', 2, 2, ?)",
  ).bind(bookId, userId, target, podcastOpId, now).run();
  await env.BOOKS.put(podcastKey(job, 'result.json'), JSON.stringify(result), { httpMetadata: { contentType: 'application/json' } });
  await env.BOOKS.put(podcastKey(job, 'audio.mp3'), audio, { httpMetadata: { contentType: 'audio/mpeg' } });
  await env.BOOKS.put(podcastKey(job, 'video'), new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]), { httpMetadata: { contentType: 'video/mp4' } });

  return { target, slideOpId, podcastOpId, audio };
}

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

describe('podcast public sharing, strict isolation, and immediate revocation', () => {
  it('parses valid share tokens and rejects malformed paths', () => {
    const valid = 'A'.repeat(43);
    expect(sharedPodcastTokenFromPath(`/s/${valid}`)).toBe(valid);
    expect(sharedPodcastTokenFromPath(`/s/${valid}/`)).toBe(valid);
    expect(sharedPodcastTokenFromPath('/s/too-short')).toBeNull();
    expect(sharedPodcastTokenFromPath(`/s/${valid}/extra`)).toBeNull();
    expect(sharedPodcastTokenFromPath('/s/../secret')).toBeNull();
  });

  it('creates encrypted share links, isolates book content strictly, supports Range audio, and revokes immediately', async () => {
    const te = makeEnv();
    Object.assign(te.env, { PODCAST_ENABLED: 'true', FAL_KEY: 'fal-test', DEEPSEEK_API_KEY: 'ds-test' });
    const owner = new Client(te);
    const otherUser = new Client(te);
    const anon = new Client(te);
    const { user } = await owner.login('owner@example.com');
    await otherUser.login('other@example.com');

    const epub = buildEpub({
      title: '测试书籍《海上之书》',
      author: '保密作者名',
      ch1Topic: '第一章公开讨论的季风背景。',
      ch2Topic: '这段第二章正文绝对不能泄露给外部访客。',
    });
    const form = new FormData();
    form.set('file', new File([epub], 'secret-book.epub'));
    const up = await owner.fetch('/api/books', { method: 'POST', body: form });
    expect(up.status).toBe(202);
    const bookId = ((await up.json()) as { book: { id: string } }).book.id;
    await te.env.DB.prepare("UPDATE books SET status = 'ready' WHERE id = ?").bind(bookId).run();

    // Create a private note/annotation in the book to verify it never leaks.
    await te.env.DB.prepare(
      "INSERT INTO annotations (id, book_id, user_id, kind, color, anchor, text, created_at, updated_at) VALUES ('ann-secret-1', ?, ?, 'highlight', 'yellow', '{}', '私密划线内容', 1, 1)",
    ).bind(bookId, user.id).run();

    const { target, podcastOpId, audio } = await seedReadyPodcast(te.env, user.id, bookId);

    // Non-owner cannot view, create, or revoke share links.
    expect((await otherUser.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}`)).status).toBe(404);
    expect((await otherUser.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target } })).status).toBe(404);
    expect((await otherUser.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}`, { method: 'DELETE' })).status).toBe(404);

    // Initially not shared.
    const initial = (await (await owner.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}`)).json()) as PodcastShareState;
    expect(initial).toEqual({ shared: false });

    // Owner creates share link (idempotent on repeat POST).
    const createdRes = await owner.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target } });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as PodcastShareState;
    expect(created.shared).toBe(true);
    expect(created.path).toMatch(/^\/s\/[A-Za-z0-9_-]{32,128}$/);
    const token = sharedPodcastTokenFromPath(created.path!)!;

    const second = (await (await owner.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target } })).json()) as PodcastShareState;
    expect(second.path).toBe(created.path);

    const fetchedOwner = (await (await owner.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}&op=${podcastOpId}`)).json()) as PodcastShareState;
    expect(fetchedOwner.path).toBe(created.path);

    // Raw token must never be stored in plaintext inside D1.
    const dbRow = await te.env.DB.prepare('SELECT token_hash, token_enc FROM podcast_shares WHERE operation_id = ?').bind(podcastOpId).first<{ token_hash: string; token_enc: string }>();
    expect(dbRow).toBeTruthy();
    expect(dbRow!.token_hash).not.toBe(token);
    expect(dbRow!.token_enc).not.toContain(token);

    // Anonymous external visitor fetches the shared payload with strict headers & allowlisted fields only.
    const pubRes = await anon.fetch(`/api/shared/podcast/${token}`);
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers.get('cache-control')).toBe('private, no-store');
    expect(pubRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(pubRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(pubRes.headers.get('x-content-type-options')).toBe('nosniff');

    const rawText = await pubRes.text();
    expect(rawText).not.toContain(bookId);
    expect(rawText).not.toContain(user.id);
    expect(rawText).not.toContain(target);
    expect(rawText).not.toContain(podcastOpId);
    expect(rawText).not.toContain('secret-book.epub');
    expect(rawText).not.toContain('保密作者名');
    expect(rawText).not.toContain('第二章');
    expect(rawText).not.toContain('私密划线内容');
    expect(rawText).not.toContain('秘密正文仅限书主阅读');
    expect(rawText).not.toContain('mizai_zh');
    expect(rawText).not.toContain('/api/books/');

    const payload = JSON.parse(rawText) as SharedPodcastPayload;
    expect(Object.keys(payload).sort()).toEqual(['audioUrl', 'bookTitle', 'deck', 'durationMs', 'language', 'title', 'turns']);
    expect(Object.keys(payload.deck).sort()).toEqual(['slides', 'theme', 'title']);
    expect(payload.bookTitle).toBe('测试书籍《海上之书》');
    expect(payload.audioUrl).toBe(`/api/shared/podcast/${token}/audio`);

    // Anonymous visitor can stream full and partial (Range 206) audio only.
    const fullAudio = await anon.fetch(payload.audioUrl);
    expect(fullAudio.status).toBe(200);
    expect(fullAudio.headers.get('content-type')).toBe('audio/mpeg');
    expect(fullAudio.headers.get('cache-control')).toBe('private, no-store');
    expect(fullAudio.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(new Uint8Array(await fullAudio.arrayBuffer())).toEqual(audio);

    const rangeAudio = await anon.fetch(payload.audioUrl, { headers: { range: 'bytes=0-191' } });
    expect(rangeAudio.status).toBe(206);
    expect(rangeAudio.headers.get('content-range')).toBe(`bytes 0-191/${audio.byteLength}`);
    expect((await rangeAudio.arrayBuffer()).byteLength).toBe(192);

    // Video endpoint and all private /api/books/* endpoints remain inaccessible.
    expect((await anon.fetch(`/api/shared/podcast/${token}/video`)).status).toBe(404);
    expect((await anon.fetch('/api/shared/podcast/invalid')).status).toBe(404);
    expect((await anon.fetch(`/api/books/${bookId}`)).status).toBe(401);
    expect((await anon.fetch(`/api/books/${bookId}/file`)).status).toBe(401);
    expect((await anon.fetch(`/api/books/${bookId}/slides?target=${encodeURIComponent(target)}`)).status).toBe(401);
    expect((await anon.fetch(`/api/books/${bookId}/podcast?target=${encodeURIComponent(target)}`)).status).toBe(401);
    expect((await anon.fetch(`/api/books/${bookId}/podcast/audio?target=${encodeURIComponent(target)}`)).status).toBe(401);

    // HTML shell route /s/:token serves noindex, no-store, no-referrer (requires ASSETS binding in test env).
    const prevAssets = te.env.ASSETS;
    te.env.ASSETS = { fetch: async () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } }) } as unknown as Fetcher;
    try {
      const shellRes = await anon.fetch(`/s/${token}`);
      expect(shellRes.status).toBe(200);
      expect(shellRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(shellRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(shellRes.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      te.env.ASSETS = prevAssets;
    }

    // Secret rotation keeps existing public link alive while owner can rotate cleanly.
    const originalSecret = te.env.SESSION_SECRET;
    te.env.SESSION_SECRET = `rotated-${'0'.repeat(32)}`;
    const afterRotateMeta = await anon.fetch(`/api/shared/podcast/${token}`);
    expect(afterRotateMeta.status).toBe(200);
    const rotatedOwnerView = (await (await owner.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}`)).json()) as PodcastShareState;
    expect(rotatedOwnerView.shared).toBe(true);
    expect(rotatedOwnerView.path).toBeUndefined();
    const replaced = (await (await owner.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target, rotate: true } })).json()) as PodcastShareState;
    expect(replaced.path).toBeTruthy();
    expect(replaced.path).not.toBe(created.path);
    expect((await anon.fetch(`/api/shared/podcast/${token}`)).status).toBe(404);
    const newToken = sharedPodcastTokenFromPath(replaced.path!)!;
    expect((await anon.fetch(`/api/shared/podcast/${newToken}`)).status).toBe(200);
    te.env.SESSION_SECRET = originalSecret;

    // Revoking immediately kills both metadata and audio.
    const revokeRes = await owner.fetch(`/api/books/${bookId}/podcast/share?target=${encodeURIComponent(target)}`, { method: 'DELETE' });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ shared: false });
    const afterRevokeMeta = await anon.fetch(`/api/shared/podcast/${newToken}`);
    expect(afterRevokeMeta.status).toBe(404);
    expect(afterRevokeMeta.headers.get('cache-control')).toBe('private, no-store');
    expect(afterRevokeMeta.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect((await anon.fetch(`/api/shared/podcast/${newToken}/audio`)).status).toBe(404);
  });

  it('invalidates share links immediately on podcast regeneration and book deletion', async () => {
    const te = makeEnv();
    Object.assign(te.env, {
      PODCAST_ENABLED: 'true',
      FAL_KEY: 'fal-test',
      DEEPSEEK_API_KEY: 'ds-test',
      INDEX_QUEUE: { send: vi.fn(async () => undefined), sendBatch: vi.fn(async () => undefined) },
    });
    mockFetch({});
    const owner = new Client(te);
    const anon = new Client(te);
    const { user } = await owner.login('owner@example.com');
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'topup',
      credits: 1000,
      sourceRef: `test-share-regen-${user.id}`,
      expiresAt: null,
    });

    const form = new FormData();
    form.set('file', new File([buildEpub({ title: '重生成测试' })], 'regen.epub'));
    const up = await owner.fetch('/api/books', { method: 'POST', body: form });
    const bookId = ((await up.json()) as { book: { id: string } }).book.id;
    await te.env.DB.prepare("UPDATE books SET status = 'ready' WHERE id = ?").bind(bookId).run();

    const { target, podcastOpId } = await seedReadyPodcast(te.env, user.id, bookId);
    const share1 = (await (await owner.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target } })).json()) as PodcastShareState;
    const token1 = sharedPodcastTokenFromPath(share1.path!)!;
    expect((await anon.fetch(`/api/shared/podcast/${token1}`)).status).toBe(200);

    // Regenerating rotates operation_id and must invalidate and delete share1 cleanly.
    const regen = await owner.fetch(`/api/books/${bookId}/podcast`, {
      method: 'POST',
      json: { target, regenerate: true },
    });
    expect(regen.status).toBe(200);
    expect((await anon.fetch(`/api/shared/podcast/${token1}`)).status).toBe(404);
    expect(await te.env.DB.prepare('SELECT 1 FROM podcast_shares WHERE operation_id = ?').bind(podcastOpId).first()).toBeNull();

    // Mark the regenerated podcast ready again, share it, then mark book deleting & delete it.
    const nextJob = await te.env.DB.prepare('SELECT operation_id FROM chapter_podcasts WHERE book_id = ? AND user_id = ? AND target = ?').bind(bookId, user.id, target).first<{ operation_id: string }>();
    await te.env.DB.prepare("UPDATE chapter_podcasts SET status = 'ready', total_turns = 1, completed_turns = 1 WHERE operation_id = ?").bind(nextJob!.operation_id).run();
    await te.env.BOOKS.put(
      `users/${user.id}/books/${bookId}/podcasts/${nextJob!.operation_id}/result.json`,
      JSON.stringify({
        version: 2,
        title: '第一章 新版',
        language: 'zh',
        durationMs: 500,
        turns: [{ speaker: 'host', speakerName: '咪仔', voice: 'mizai_zh', text: '新内容', slideIndex: 0, startMs: 0, endMs: 500 }],
        deck: { title: '第一章 新版', theme: 'editorial', slides: [{ layout: 'overview', title: '新版', takeaway: '摘要', items: [{ heading: '要点', text: '内容' }] }], operationId: nextJob!.operation_id, generatedAt: Date.now() },
        audioUrl: '/ignored',
        generatedAt: Date.now(),
        operationId: nextJob!.operation_id,
      }),
      { httpMetadata: { contentType: 'application/json' } },
    );

    const share2 = (await (await owner.fetch(`/api/books/${bookId}/podcast/share`, { method: 'POST', json: { target } })).json()) as PodcastShareState;
    const token2 = sharedPodcastTokenFromPath(share2.path!)!;
    expect((await anon.fetch(`/api/shared/podcast/${token2}`)).status).toBe(200);

    // Setting status='deleting' must immediately block public access even before row deletion.
    await te.env.DB.prepare("UPDATE books SET status = 'deleting' WHERE id = ?").bind(bookId).run();
    expect((await anon.fetch(`/api/shared/podcast/${token2}`)).status).toBe(404);

    // Deleting the book row cascades and removes podcast_shares rows.
    await te.env.DB.prepare('DELETE FROM books WHERE id = ?').bind(bookId).run();
    expect(await te.env.DB.prepare('SELECT 1 FROM podcast_shares WHERE book_id = ?').bind(bookId).first()).toBeNull();
  });
});
