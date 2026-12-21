import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookBibliography } from '../../shared/bibliography';
import {
  extractDoubanSubjectIdFromSearchUrl,
  extractDoubanWorksUrl,
  parseDoubanSubjectId,
  shouldShowDoubanSpineSeal,
} from '../../shared/douban';
import { buildSearchProfile, parseDoubanSubjectMarkdown, resolveBookDouban } from '../src/douban/lookup';
import { billablePeakUsd, priceAi } from '../src/lib/costPricing';
import { Client, makeEnv, resetDb } from './helpers';

const bib = (overrides: Partial<BookBibliography> = {}): BookBibliography => ({
  schemaVersion: 1,
  extractorVersion: 1,
  format: 'epub',
  extractedAt: 1000,
  titles: [],
  contributors: [],
  publishers: [],
  dates: [],
  languages: [],
  descriptions: [],
  subjects: [],
  rights: [],
  editions: [],
  identifiers: [],
  raw: [],
  warnings: [],
  ...overrides,
});

const src = { kind: 'opf' as const, path: 'content.opf', field: 'test', index: 0 };

beforeEach(async () => {
  await resetDb();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('douban URL & seal helpers', () => {
  it('strictly accepts only numeric book.douban.com subject links', () => {
    expect(parseDoubanSubjectId('https://book.douban.com/subject/1007305/')).toBe('1007305');
    expect(parseDoubanSubjectId('https://book.douban.com/subject/34988830/?from_id=1004841')).toBe('34988830');
    expect(parseDoubanSubjectId('27591495')).toBe('27591495');
    expect(parseDoubanSubjectId('https://evil.example/subject/1007305/')).toBeNull();
    expect(parseDoubanSubjectId('https://movie.douban.com/subject/1007305/')).toBeNull();
    expect(parseDoubanSubjectId('https://book.douban.com/people/foo/')).toBeNull();
  });

  it('extracts subject IDs from /subject/, subpages, and /annotation/ URLs', () => {
    expect(extractDoubanSubjectIdFromSearchUrl('https://book.douban.com/subject/34988830/?from_id=1#1')).toEqual({
      subjectId: '34988830', exactPage: true, source: 'subject',
    });
    expect(extractDoubanSubjectIdFromSearchUrl('https://book.douban.com/subject/1007305/offers?offer_id=10')).toEqual({
      subjectId: '1007305', exactPage: false, source: 'subject',
    });
    expect(extractDoubanSubjectIdFromSearchUrl('https://book.douban.com/people/abc/annotation/35668915/#1')).toEqual({
      subjectId: '35668915', exactPage: false, source: 'annotation',
    });
    expect(extractDoubanWorksUrl('https://book.douban.com/works/1010842?order=time')).toBe('https://book.douban.com/works/1010842');
  });

  it('shows spine seal only for matched positive ratings', () => {
    expect(shouldShowDoubanSpineSeal({ status: 'matched', subjectId: '1', url: null, rating: 8.5, ratingCount: 10, matchKind: 'exact_isbn', volumeLabel: null, fetchedAt: 1 })).toBe(true);
    expect(shouldShowDoubanSpineSeal({ status: 'needs_confirm', subjectId: null, url: null, rating: 8.5, ratingCount: 10, matchKind: null, volumeLabel: null, fetchedAt: 1 })).toBe(false);
    expect(shouldShowDoubanSpineSeal({ status: 'no_rating', subjectId: '1', url: null, rating: null, ratingCount: 0, matchKind: 'exact_isbn', volumeLabel: null, fetchedAt: 1 })).toBe(false);
    expect(shouldShowDoubanSpineSeal(null)).toBe(false);
  });
});

describe('douban profile & markdown parsing', () => {
  it('cleans promo slogans, bogus contributors, and recovers filename metadata', () => {
    const profile = buildSearchProfile({
      id: 'b1', userId: 'u1', title: '理查德·布劳提根', author: 'Administrator', language: 'en',
      filename: '布劳提根诗选 (理查德·布劳提根) (z-library.sk, 1lib.sk, z-lib.sk).epub',
      bibliography: bib({
        titles: [{ value: '理查德·布劳提根', source: src }],
        contributors: [
          { name: 'Administrator', roles: ['aut'], sortAs: null, source: src },
          { name: 'calibre (5.2.0)', roles: ['bkp'], sortAs: null, source: src },
        ],
      }),
    });
    expect(profile.shortTitle).toBe('布劳提根诗选');
    expect(profile.authors).toEqual(['理查德·布劳提根']);
    expect(profile.isCjk).toBe(true);
  });

  it('parses rated, unrated, and multi-volume Douban markdown cleanly', () => {
    const rated = parseDoubanSubjectMarkdown('26427189', `#  抗日战争\n##  第一卷 1937年7月-1938年8月\n作者: 王树增\n出版社: 人民文学出版社\n出版时间: 2015-7\nISBN: 9787020110032\n### 豆瓣评分\n评分: 8.9 (1436 人评价)\n`);
    expect(rated.rating).toBe(8.9);
    expect(rated.ratingCount).toBe(1436);
    expect(rated.isbn).toBe('9787020110032');
    expect(rated.volumeLabel).toBe('第一卷');
    expect(rated.noRating).toBe(false);

    const unrated = parseDoubanSubjectMarkdown('37383174', `#  五四运动史\n作者: [美] 周策纵\n译者: 陈永明 / 张静\n出版社: 四川人民出版社\n出版时间: 2025-5\nISBN: 9787220113383\n### 豆瓣评分\n评分:   \n☆☆☆☆☆ 0.0 / 5 星\n`);
    expect(unrated.rating).toBeNull();
    expect(unrated.noRating).toBe(true);
    expect(unrated.translators).toEqual(['陈永明', '张静']);
  });
});

describe('douban resolution, caching, and platform-absorbed billing', () => {
  it('resolves exact ISBN, caches publicly across users, and never charges Credits', async () => {
    const te = makeEnv({ BILLING_MODE: 'enforce', DEEPSEEK_API_KEY: 'test-key', DOUBAN_ENABLED: 'true' } as Partial<Env>);
    const c1 = new Client(te);
    const { user: u1 } = await c1.login('one@example.com');
    const c2 = new Client(te);
    const { user: u2 } = await c2.login('two@example.com');
    const ts = Date.now();
    await te.env.DB.prepare("INSERT INTO books (id, user_id, title, size_bytes, file_key, status, created_at, updated_at) VALUES ('b1', ?, '红楼梦', 100, 'k1', 'ready', ?, ?), ('b2', ?, '红楼梦', 100, 'k2', 'ready', ?, ?)").bind(u1.id, ts, ts, u2.id, ts, ts).run();
    let searchCalls = 0;
    let fetchCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/v1/tools/search')) {
        searchCalls++;
        return Response.json({ results: [{ url: 'https://book.douban.com/subject/1007305/offers?offer_id=1', title: '红楼梦', summary: '', snippet: '', rerank_score: 1.3 }] });
      }
      if (target.endsWith('/v1/tools/fetch')) {
        fetchCalls++;
        return Response.json({ title: '红楼梦', content: `# 红楼梦\n作者: 曹雪芹\n出版社: 人民文学出版社\n出版时间: 1982-3\nISBN: 9787020002207\n### 豆瓣评分\n评分: 9.7 (473088 人评价)\n` });
      }
      throw new Error(`unexpected fetch ${target}`);
    }));

    const bookBib = bib({
      titles: [{ value: '红楼梦', source: src }],
      contributors: [{ name: '曹雪芹', roles: ['aut'], sortAs: null, source: src }],
      publishers: [{ value: '人民文学出版社', source: src }],
      identifiers: [{ raw: '9787020002207', scheme: 'ISBN', normalized: '9787020002207', valid: true, relation: 'publication', primary: true, source: src }],
    });

    const first = await resolveBookDouban(te.env, { id: 'b1', userId: u1.id, title: '红楼梦', author: '曹雪芹', language: 'zh', filename: null, bibliography: bookBib }, 'op-1');
    expect(first.status).toBe('matched');
    expect(first.subjectId).toBe('1007305');
    expect(first.rating).toBe(9.7);
    expect(searchCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    const second = await resolveBookDouban(te.env, { id: 'b2', userId: u2.id, title: '红楼梦', author: '曹雪芹', language: 'zh', filename: null, bibliography: bookBib }, 'op-2');
    expect(second.status).toBe('matched');
    expect(second.rating).toBe(9.7);
    expect(searchCalls).toBe(1); // Shared ISBN cache hit
    expect(fetchCalls).toBe(1);

    const rows = await te.env.DB.prepare("SELECT * FROM ai_usage WHERE feature = 'douban_lookup'").all<any>();
    expect(rows.results).toHaveLength(2);
    for (const row of rows.results) {
      expect(billablePeakUsd(row)).toBeNull(); // Platform-absorbed
      const priced = priceAi(row);
      expect(priced.usd).toBeCloseTo(0.00075, 6);
      expect(priced.label).toBe('豆瓣评分确认');
    }
    const ledger = await te.env.DB.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE feature = 'douban_lookup'").first<{ n: number }>();
    expect(ledger?.n).toBe(0);
  });

  it('rescues Chinese editions via /annotation/ and avoids wrong-language or wrong-publisher auto-matches', async () => {
    const te = makeEnv({ DEEPSEEK_API_KEY: 'test-key', DOUBAN_ENABLED: 'true' } as Partial<Env>);
    const c = new Client(te);
    const { user: u } = await c.login('lang@example.com');
    const ts = Date.now();
    await te.env.DB.prepare("INSERT INTO books (id, user_id, title, size_bytes, file_key, status, created_at, updated_at) VALUES ('l1', ?, '草坪的复仇', 100, 'kl', 'ready', ?, ?), ('h1', ?, '红楼梦', 100, 'kh', 'ready', ?, ?)").bind(u.id, ts, ts, u.id, ts, ts).run();
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/v1/tools/search')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (String(body.query).includes('草坪的复仇')) {
          return Response.json({
            results: [
              { url: 'https://book.douban.com/subject/26614674/', title: 'Revenge of the Lawn', rerank_score: 1.5 },
              { url: 'https://book.douban.com/people/x/annotation/35668915/', title: '对《草坪的复仇》的笔记', rerank_score: 1.2 },
            ],
          });
        }
        return Response.json({
          results: [{ url: 'https://book.douban.com/subject/3918458/', title: '红楼梦', rerank_score: 1.0 }],
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.url === 'https://book.douban.com/subject/35668915/') {
        return Response.json({ title: '草坪的复仇', content: `# 草坪的复仇\n作者: 理查德·布劳提根\n出版社: 广西师范大学出版社\n出版时间: 2022-1\nISBN: 9787559843661\n评分: 7.8 (12048 人评价)` });
      }
      if (body.url === 'https://book.douban.com/subject/26614674/') {
        return Response.json({ title: 'Revenge of the Lawn', content: `# Revenge of the Lawn\n作者: Richard Brautigan\n出版社: Simon & Schuster\n评分: 8.8 (46 人评价)` });
      }
      return Response.json({ title: '红楼梦', content: `# 红楼梦\n作者: 曹雪芹\n出版社: 学苑出版社\n出版时间: 1998\n评分: ` });
    }));

    const lawn = await resolveBookDouban(te.env, { id: 'l1', userId: u.id, title: '草坪的复仇', author: '理查德·布劳提根', language: 'zh', filename: null, bibliography: bib() }, 'op-l');
    expect(lawn.status).toBe('matched');
    expect(lawn.subjectId).toBe('35668915');
    expect(lawn.rating).toBe(7.8);

    const hlm = await resolveBookDouban(
      te.env,
      { id: 'h1', userId: u.id, title: '红楼梦', author: '曹雪芹', language: 'zh', filename: null, bibliography: bib({ publishers: [{ value: '人民文学出版社', source: src }] }) },
      'op-h',
    );
    expect(hlm.status).toBe('needs_confirm');
    expect(hlm.rating).toBeNull();
    expect(hlm.candidates[0]?.subjectId).toBe('3918458');
  });

  it('supports owner-only confirm/clear API without mutating shared cache and blocks invalid URLs', async () => {
    const te = makeEnv({ DEEPSEEK_API_KEY: 'test-key', DOUBAN_ENABLED: 'true' } as Partial<Env>);
    const client = new Client(te);
    const { user: owner } = await client.login('owner@example.com');
    const otherClient = new Client(te);
    await otherClient.login('other@example.com');
    const t = Date.now();
    await te.env.DB.prepare("INSERT INTO books (id, user_id, title, size_bytes, file_key, status, created_at, updated_at) VALUES ('b-api', ?, 'Test', 100, 'k', 'ready', ?, ?)").bind(owner.id, t, t).run();
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ title: '康熙的红票', content: `# 康熙的红票\n作者: 孙立天\n出版社: 商务印书馆\n出版时间: 2024-3\nISBN: 9787100234245\n评分: 9.2 (20898 人评价)` }),
    ));

    const bad = await client.fetch('/api/books/b-api/douban/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil.example/subject/36794613/' }),
    });
    expect(bad.status).toBe(400);

    const ok = await client.fetch('/api/books/b-api/douban/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://book.douban.com/subject/36794613/' }),
    });
    expect(ok.status).toBe(200);
    const body = await ok.json<any>();
    expect(body.douban.status).toBe('matched');
    expect(body.douban.rating).toBe(9.2);
    expect(body.douban.confirmedByUser).toBe(true);

    // Manual confirmation must NOT pollute shared ISBN cache.
    const cache = await te.env.DB.prepare('SELECT COUNT(*) AS n FROM douban_isbn_cache').first<{ n: number }>();
    expect(cache?.n).toBe(0);

    // Shelf list exposes lightweight summary.
    const list = await (await client.fetch('/api/books')).json<any>();
    expect(list.books[0].douban.rating).toBe(9.2);
    expect(list.books[0].douban.subjectId).toBe('36794613');

    // Other user cannot read or mutate.
    expect((await otherClient.fetch('/api/books/b-api/douban')).status).toBe(404);
    expect((await otherClient.fetch('/api/books/b-api/douban', { method: 'DELETE' })).status).toBe(404);

    // Owner clears link cleanly.
    expect((await client.fetch('/api/books/b-api/douban', { method: 'DELETE' })).status).toBe(200);
    const after = await (await client.fetch('/api/books/b-api/douban')).json<any>();
    expect(after.douban).toBeNull();
  });
});
