import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import type { CanonicalDocV1 } from '../../shared/canonicalDoc';
import { microToCredits } from '../../shared/billing';
import type { PdfOcrEstimate, PdfOcrState } from '../../shared/pdfOcr';
import { getCreditBalance, grantCredits } from '../src/lib/billing';
import { billablePeakUsd, priceAi } from '../src/lib/costPricing';
import { assembleOcrCanonicalDoc, parseDeepSeekTaggedPage, parseSimpleHtmlTable } from '../src/ocr/assemble';
import { handlePdfOcrMessage, mintSignedOcrSourceUrl, ocrAssetKey, ocrBatchKey, readOcrJob, type PdfOcrMessage } from '../src/ocr/jobs';
import { buildOcrBatchPdf } from '../src/ocr/pdfSplit';
import { Client, buildPdf, makeEnv, mockFetch, resetDb } from './helpers';

// Minimal valid 1x1 JPEG bytes (magic FF D8 FF ... FF D9, length >= 12)
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

async function createMultiPagePdf(pageDims: { w: number; h: number }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const d of pageDims) {
    doc.addPage([d.w, d.h]);
  }
  return doc.save();
}

describe('Phase 2 PDF OCR assembler & spread splitter', () => {
  it('strips running headers/footers/watermarks, preserves Traditional Chinese, stitches paragraphs, parses tables/math/footnotes/images, and builds hybrid docs', () => {
    const pages = [
      {
        pdfPage: 1,
        markdown: [
          '史記精華 1',
          '僅供試讀 某某圖書館',
          '# 第一章 導論',
          '',
          '太史公曰：維我華夏歷史悠遠，其所記載皆有本末[^1]，故後世學者莫不推重而',
          '',
          '[^1]: 見《史記·太史公自序》。',
          '- 1 -',
        ].join('\n'),
        images: [],
      },
      {
        pdfPage: 2,
        markdown: [
          '史記精華 2',
          '僅供試讀 某某圖書館',
          '詳加考證。',
          '',
          '## 數據對照表',
          '',
          '| 年代 | 事件 |',
          '| --- | --- |',
          '| 前104年 | 太初曆頒行 |',
          '| 前91年 | 史記成書 |',
          '',
          '$$E = mc^2 + \\frac{\\alpha}{\\beta}$$',
          '',
          '![疆域圖](img-0.jpeg)',
          '',
          '- 2 -',
        ].join('\n'),
        images: [{ sourceId: 'img-0.jpeg', assetId: 'p2-0-img0.jpg', width: 400, height: 300 }],
      },
      {
        pdfPage: 3,
        markdown: [
          '史記精華 3',
          '僅供試讀 某某圖書館',
          '# 第二章 結語',
          '',
          'This paragraph ends with a hyphen-',
          '- 3 -',
        ].join('\n'),
        images: [],
      },
      {
        pdfPage: 4,
        markdown: [
          '史記精華 4',
          '僅供試讀 某某圖書館',
          'ated English word across pages.',
          '- 4 -',
        ].join('\n'),
        images: [],
      },
    ];

    const doc = assembleOcrCanonicalDoc({
      pages,
      meta: { title: '史記選讀', author: '司馬遷', language: 'zh-Hant', pageCount: 4 },
    });

    expect(doc.source).toBe('pdf_ocr');
    expect(doc.chapters.length).toBe(2);
    expect(doc.chapters[0]!.title).toBe('第一章 導論');
    expect(doc.chapters[1]!.title).toBe('第二章 結語');

    const ch0Text = doc.chapters[0]!.blocks.map((b) => b.text).join('\n');
    // Running headers, page numbers, and repeating watermarks stripped
    expect(ch0Text).not.toContain('史記精華');
    expect(ch0Text).not.toContain('僅供試讀');
    expect(ch0Text).not.toContain('- 1 -');
    // Traditional Chinese preserved verbatim + cross-page paragraph stitched
    expect(ch0Text).toContain('莫不推重而詳加考證。');
    // Footnote resolved on run
    const stitchedPara = doc.chapters[0]!.blocks.find((b) => b.kind === 'p');
    expect(stitchedPara?.runs?.some((r) => r.footnoteId === '1' && r.footnoteText?.includes('太史公自序'))).toBe(true);
    // Table, math, and image preserved as structured blocks
    const tbl = doc.chapters[0]!.blocks.find((b) => b.kind === 'table');
    expect(tbl?.table?.headers).toEqual(['年代', '事件']);
    expect(tbl?.table?.rows).toHaveLength(2);
    const math = doc.chapters[0]!.blocks.find((b) => b.kind === 'math');
    expect(math?.math?.latex).toContain('\\frac{\\alpha}{\\beta}');
    const img = doc.chapters[0]!.blocks.find((b) => b.kind === 'img');
    expect(img?.img?.assetId).toBe('p2-0-img0.jpg');
    // English hyphenation across page 3 -> 4 stitched cleanly
    const ch1Para = doc.chapters[1]!.blocks.find((b) => b.kind === 'p');
    expect(ch1Para?.text).toContain('hyphenated English word across pages.');
    // Nested TOC built with h2 under h1
    expect(doc.toc.some((item) => item.title === '數據對照表' && item.level === 1)).toBe(true);
  });

  it('merges OCR pages with existing text-layer pages for Case 3 hybrid PDFs', () => {
    const existingTextDoc: CanonicalDocV1 = {
      schemaVersion: 1,
      source: 'pdf_text',
      meta: { title: 'Hybrid Doc', author: null, language: 'en', pageCount: 3 },
      toc: [],
      chapters: [
        {
          index: 0,
          href: 'chapter-0',
          title: 'Hybrid Doc',
          sourcePageRange: [1, 3],
          blocks: [
            { kind: 'p', text: 'Digital page one content.', sourcePage: 1, origin: 'text_layer' },
            { kind: 'p', text: 'Digital page three content.', sourcePage: 3, origin: 'text_layer' },
          ],
        },
      ],
    };

    const merged = assembleOcrCanonicalDoc({
      pages: [{ pdfPage: 2, markdown: 'OCR rescued page two content.', images: [] }],
      existingTextDoc,
      ocrPages: [2],
      meta: { title: 'Hybrid Doc', author: null, language: 'en', pageCount: 3 },
    });

    expect(merged.source).toBe('pdf_hybrid');
    const allTexts = merged.chapters.flatMap((c) => c.blocks.map((b) => ({ page: b.sourcePage, text: b.text, origin: b.origin })));
    expect(allTexts).toEqual([
      { page: 1, text: 'Digital page one content.', origin: 'text_layer' },
      { page: 2, text: 'OCR rescued page two content.', origin: 'ocr' },
      { page: 3, text: 'Digital page three content.', origin: 'text_layer' },
    ]);
  });

  it('splits wide 2-up spread pages into 2 single halves while keeping single-width covers intact', async () => {
    const pdf = await createMultiPagePdf([
      { w: 400, h: 600 }, // Cover (single width)
      { w: 900, h: 600 }, // 2-up spread (w/h = 1.5 >= 1.18)
    ]);

    const ltr = await buildOcrBatchPdf(pdf, [1, 2], { splitSpread: true, readingDirection: 'ltr' });
    expect(ltr.pageMap).toEqual([
      { pdfPage: 1 },
      { pdfPage: 2, subIndex: 0, sourceCrop: [0, 0, 0.5, 1] },
      { pdfPage: 2, subIndex: 1, sourceCrop: [0.5, 0, 1, 1] },
    ]);
    const outDoc = await PDFDocument.load(ltr.bytes);
    expect(outDoc.getPageCount()).toBe(3);
    expect(outDoc.getPage(0).getCropBox().width).toBeCloseTo(400, 1);
    expect(outDoc.getPage(1).getCropBox()).toMatchObject({ x: 0, width: 450, height: 600 });
    expect(outDoc.getPage(2).getCropBox()).toMatchObject({ x: 450, width: 450, height: 600 });

    const rtl = await buildOcrBatchPdf(pdf, [2], { splitSpread: true, readingDirection: 'rtl' });
    expect(rtl.pageMap).toEqual([
      { pdfPage: 2, subIndex: 0, sourceCrop: [0.5, 0, 1, 1] },
      { pdfPage: 2, subIndex: 1, sourceCrop: [0, 0, 0.5, 1] },
    ]);
    const rtlDoc = await PDFDocument.load(rtl.bytes);
    expect(rtlDoc.getPage(0).getCropBox()).toMatchObject({ x: 450, width: 450, height: 600 });
    expect(rtlDoc.getPage(1).getCropBox()).toMatchObject({ x: 0, width: 450, height: 600 });
  });

  it('prices DeepSeek OCR and Mistral OCR 3/4 usage deterministically for cost display and Credits billing', () => {
    const deepseekRow = {
      id: 'ocr-ds-1',
      operation_id: 'op-ds-1',
      book_id: 'bk-1',
      feature: 'pdf_ocr',
      provider: 'deepseek',
      requested_model: 'deepseek-ocr',
      response_model: 'deepseek-ocr',
      status: 'succeeded',
      started_at: Date.now(),
      input_tokens: null,
      output_tokens: null,
      cached_input_tokens: null,
      input_characters: null,
      raw_usage: JSON.stringify({ ocr_billed_pages: 1000 }),
    };
    expect(billablePeakUsd(deepseekRow)).toBeCloseTo(0.225, 6);
    const dsPriced = priceAi(deepseekRow);
    expect(dsPriced.basis).toBe('reported');
    expect(dsPriced.usd).toBeCloseTo(0.225, 6);
    expect(dsPriced.parts[0]?.unit).toContain('$0.225');

    const mistral3Row = {
      ...deepseekRow,
      id: 'ocr-m3-1',
      provider: 'mistral',
      requested_model: 'mistral-ocr-2512',
      response_model: 'mistral-ocr-2512',
      raw_usage: JSON.stringify({ ocr_billed_pages: 10 }),
    };
    expect(billablePeakUsd(mistral3Row)).toBeCloseTo(0.02, 6);
    expect(priceAi(mistral3Row).usd).toBeCloseTo(0.02, 6);

    const mistral4Row = {
      ...mistral3Row,
      id: 'ocr-m4-1',
      requested_model: 'mistral-ocr-latest',
      response_model: 'mistral-ocr-latest',
    };
    expect(billablePeakUsd(mistral4Row)).toBeCloseTo(0.04, 6);
  });

  it('parses DeepSeek rich_layout_recognition ref/box tags, strips headers/footers, converts HTML tables, and emits pdfcrop image refs with spread coordinate mapping', () => {
    const tagged = [
      '<｜ref｜>Header<｜/ref｜><｜box｜>[[50, 20, 950, 50]]<｜/box｜>史記通鑑',
      '<｜ref｜>Title<｜/ref｜><｜box｜>[[100, 80, 900, 140]]<｜/box｜>第一章 絲綢之路',
      '<｜ref｜>Image<｜/ref｜><｜box｜>[[200, 180, 800, 540]]<｜/box｜>',
      '<｜ref｜>Image_Caption<｜/ref｜><｜box｜>[[200, 550, 800, 590]]<｜/box｜>圖 1 河西走廊示意圖',
      '<｜ref｜>Table<｜/ref｜><｜box｜>[[80, 610, 920, 760]]<｜/box｜><table><tr><th>朝代</th><th>路線 &amp; 關隘</th></tr><tr><td>西漢</td><td>玉門關</td></tr></table>',
      '<｜ref｜>Equation<｜/ref｜><｜box｜>[[150, 780, 850, 840]]<｜/box｜>$$d = v \\cdot t$$',
      '<｜ref｜>Footer<｜/ref｜><｜box｜>[[450, 950, 550, 980]]<｜/box｜>- 12 -',
    ].join('\n');

    // Simulate a right-half crop of a 2-up spread (`[0.5, 0, 1, 1]`)
    const blocks = parseDeepSeekTaggedPage(tagged, 5, [0.5, 0, 1, 1]);
    expect(blocks.some((b) => b.text.includes('史記通鑑'))).toBe(false);
    expect(blocks.some((b) => b.text.includes('- 12 -'))).toBe(false);
    expect(blocks[0]).toMatchObject({ kind: 'h1', text: '第一章 絲綢之路', sourcePage: 5 });

    const imgBlk = blocks.find((b) => b.kind === 'img');
    expect(imgBlk?.img?.assetId).toBe('pdfcrop:p5:600,180,900,540');
    expect(imgBlk?.img?.alt).toBe('圖 1 河西走廊示意圖');

    const tblBlk = blocks.find((b) => b.kind === 'table');
    expect(tblBlk?.table?.headers).toEqual(['朝代', '路線 & 關隘']);
    expect(tblBlk?.table?.rows).toEqual([['西漢', '玉門關']]);

    const mathBlk = blocks.find((b) => b.kind === 'math');
    expect(mathBlk?.math?.latex).toBe('d = v \\cdot t');

    const htmlTbl = parseSimpleHtmlTable('<table><tr><th colspan="2">Summary</th></tr><tr><td>A</td><td>B</td></tr></table>');
    expect(htmlTbl).toEqual({ headers: ['Summary', ''], rows: [['A', 'B']] });
  });
});

describe('Phase 2 PDF OCR end-to-end Worker API, Queue, Credits & Resume', () => {
  async function uploadScannedPdf(client: Client, pageCount = 2) {
    const pdfBytes = await createMultiPagePdf(Array.from({ length: pageCount }, () => ({ w: 595, h: 842 })));
    const form = new FormData();
    form.set('file', new File([pdfBytes], 'scanned.pdf', { type: 'application/pdf' }));
    const res = await client.fetch('/api/books', { method: 'POST', body: form });
    expect(res.status).toBe(202);
    const { book } = (await res.json()) as { book: { id: string } };
    return book.id;
  }

  it('uses DeepSeek OCR API by default with DEEPSEEK_API_KEY, parses ref/box pdfcrop images, and bills $0.225/1k pages', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      OCR_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'ds-test-key',
      DEEPSEEK_BASE_URL: 'https://llm.test',
    });
    const client = new Client(te);
    const { user } = await client.login('ds-ocr@example.test');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'ds_ocr_seed', credits: 100, expiresAt: null });

    const bookId = await uploadScannedPdf(client, 2);
    const queueMessages: PdfOcrMessage[] = [];
    const embedMessages: unknown[] = [];
    Object.assign(te.env, {
      INDEX_QUEUE: {
        send: vi.fn(async (m: PdfOcrMessage) => { queueMessages.push(m); }),
        sendBatch: vi.fn(async (batch: { body: unknown }[]) => { embedMessages.push(...batch.map((b) => b.body)); }),
      },
    });

    // Estimate: 2 pages * $0.225/1000 * 3000 = 1.35 Credits
    const est = (await (await client.fetch(`/api/books/${bookId}/ocr/estimate?scope=all`)).json()) as PdfOcrEstimate;
    expect(est.provider).toBe('deepseek');
    expect(est.model).toBe('deepseek-ocr');
    expect(est.configured).toBe(true);
    expect(est.creditsPerPage).toBeCloseTo(0.675, 4);
    expect(est.estimatedCredits).toBeCloseTo(1.35, 4);

    const mocked = mockFetch({
      'https://llm.test/v1/tools/ocr': async (req) => {
        expect(req.headers.get('authorization')).toBe('Bearer ds-test-key');
        const form = await req.formData();
        expect([...form.keys()].sort()).toEqual(['file', 'purpose']);
        expect(form.get('purpose')).toBe('rich_layout_recognition');
        const uploaded = form.get('file');
        expect(uploaded instanceof File).toBe(true);
        // Simulate DeepSeek's leading stream-keeping newlines before JSON payload
        const payload = JSON.stringify({
          id: 'ocr-ds-req-1',
          object: 'ocr.result',
          created: 1700000000,
          purpose: 'rich_layout_recognition',
          page_count: 2,
          pages: [
            {
              index: 0,
              text: [
                '<｜ref｜>Header<｜/ref｜><｜box｜>[[50, 10, 950, 40]]<｜/box｜>Running Header',
                '<｜ref｜>Title<｜/ref｜><｜box｜>[[100, 80, 900, 140]]<｜/box｜>Chapter 1 Atlas',
                '<｜ref｜>Image<｜/ref｜><｜box｜>[[120, 220, 880, 680]]<｜/box｜>',
                '<｜ref｜>Image_Caption<｜/ref｜><｜box｜>[[120, 690, 880, 730]]<｜/box｜>Fig 1. Ancient Coastline',
              ].join('\n'),
              finish_reason: 'stop',
            },
            {
              index: 1,
              text: '<｜ref｜>Text<｜/ref｜><｜box｜>[[80, 100, 920, 400]]<｜/box｜>Body text recognized by DeepSeek OCR.',
              finish_reason: 'stop',
            },
          ],
        });
        return new Response(`\n\n\n${payload}`, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const startRes = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all' } });
    expect(startRes.status).toBe(202);
    while (queueMessages.length > 0) {
      await handlePdfOcrMessage(te.env, queueMessages.shift()!);
    }
    expect(mocked.calls).toHaveLength(1);

    const doc = (await (await client.fetch(`/api/books/${bookId}/doc`)).json()) as CanonicalDocV1;
    expect(doc.source).toBe('pdf_ocr');
    const blocks = doc.chapters.flatMap((c) => c.blocks);
    expect(blocks.some((b) => b.text.includes('Running Header'))).toBe(false);
    const img = blocks.find((b) => b.kind === 'img');
    expect(img?.img?.assetId).toBe('pdfcrop:p1:120,220,880,680');
    expect(img?.img?.alt).toBe('Fig 1. Ancient Coastline');
    expect(blocks.some((b) => b.text.includes('Body text recognized by DeepSeek OCR.'))).toBe(true);

    // Exact Credits deduction: 100 - 1.35 = 98.65 Credits
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(microToCredits(bal.totalMicro)).toBeCloseTo(98.65, 4);
    expect(embedMessages.length).toBeGreaterThan(0);
  });

  it('runs Mistral estimate -> start -> batch OCR -> image asset serving -> finalize -> Credits billing -> delete cleanup', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      OCR_PROVIDER: 'mistral',
      MISTRAL_API_KEY: 'mistral-test-key',
      MISTRAL_BASE_URL: 'https://mistral.test',
      MISTRAL_OCR_MODEL: 'mistral-ocr-2512',
    });
    const client = new Client(te);
    const { user } = await client.login('ocr-reader@example.test');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'ocr_seed', credits: 100, expiresAt: null });

    const bookId = await uploadScannedPdf(client, 2);

    const queueMessages: PdfOcrMessage[] = [];
    const embedMessages: unknown[] = [];
    Object.assign(te.env, {
      INDEX_QUEUE: {
        send: vi.fn(async (m: PdfOcrMessage) => { queueMessages.push(m); }),
        sendBatch: vi.fn(async (batch: { body: unknown }[]) => { embedMessages.push(...batch.map((b) => b.body)); }),
      },
    });

    // 1. Estimate cost: 2 pages * 6 Credits = 12 Credits
    const estRes = await client.fetch(`/api/books/${bookId}/ocr/estimate?scope=all`);
    expect(estRes.status).toBe(200);
    const est = (await estRes.json()) as PdfOcrEstimate;
    expect(est.configured).toBe(true);
    expect(est.pageCount).toBe(2);
    expect(est.billedPages).toBe(2);
    expect(est.creditsPerPage).toBe(6);
    expect(est.estimatedCredits).toBe(12);
    expect(est.affordable).toBe(true);

    // 2. Mock Mistral OCR endpoint
    const mocked = mockFetch({
      'https://mistral.test/v1/ocr': async (req) => {
        expect(req.headers.get('authorization')).toBe('Bearer mistral-test-key');
        const body = (await req.json()) as { model: string; include_image_base64: boolean };
        expect(body.model).toBe('mistral-ocr-2512');
        expect(body.include_image_base64).toBe(true);
        return Response.json({
          id: 'ocr-req-1',
          model: 'mistral-ocr-2512',
          pages: [
            {
              index: 0,
              markdown: '# Chapter 1\n\nScanned text from page one.\n\n![Map](fig-0.jpeg)',
              images: [{ id: 'fig-0.jpeg', top_left_x: 10, top_left_y: 20, bottom_right_x: 110, bottom_right_y: 120, image_base64: TINY_JPEG_B64 }],
              dimensions: { width: 595, height: 842, dpi: 150 },
            },
            {
              index: 1,
              markdown: 'Scanned text from page two with formula:\n\n$$a^2 + b^2 = c^2$$',
              images: [],
              dimensions: { width: 595, height: 842, dpi: 150 },
            },
          ],
          usage_info: { pages_processed: 2 },
        });
      },
    });

    // 3. Start OCR job
    const startRes = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all' } });
    expect(startRes.status).toBe(202);
    expect(queueMessages).toHaveLength(1);

    // 4. Process queued batch + finalize
    while (queueMessages.length > 0) {
      const m = queueMessages.shift()!;
      await handlePdfOcrMessage(te.env, m);
    }
    expect(mocked.calls).toHaveLength(1);

    // 5. Verify final OCR job status & book keeps defaultView='original' with ocr_doc_key
    const statusRes = await client.fetch(`/api/books/${bookId}/ocr`);
    const state = (await statusRes.json()) as PdfOcrState;
    expect(state.status).toBe('ready');
    expect(state.completedPages).toBe(2);
    expect(state.chargedCredits).toBe(12);
    expect(state.hasOcrDoc).toBe(true);

    const listRes = await client.fetch('/api/books');
    const listData = (await listRes.json()) as { books: Array<{ id: string; defaultView?: string; hasOcrDoc?: boolean }> };
    const updatedBook = listData.books.find((b) => b.id === bookId);
    expect(updatedBook?.hasOcrDoc).toBe(true);
    expect(updatedBook?.defaultView).toBe('original');

    const docRes = await client.fetch(`/api/books/${bookId}/doc`);
    expect(docRes.status).toBe(200);
    const doc = (await docRes.json()) as CanonicalDocV1;
    expect(doc.source).toBe('pdf_ocr');
    const imgBlock = doc.chapters.flatMap((c) => c.blocks).find((b) => b.kind === 'img');
    expect(imgBlock?.img?.assetId).toBeTruthy();

    // 6. Verify OCR image asset is served and path traversal is rejected
    const assetRes = await client.fetch(`/api/books/${bookId}/doc/assets/${encodeURIComponent(imgBlock!.img!.assetId)}`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toBe('image/jpeg');
    const badAsset = await client.fetch(`/api/books/${bookId}/doc/assets/..%2Fsecret`);
    expect(badAsset.status).toBe(400);

    // 7. Verify Credits deducted accurately: 100 - 12 = 88 Credits
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(microToCredits(bal.totalMicro)).toBe(88);
    expect(embedMessages.length).toBeGreaterThan(0);

    // 8. Verify DELETE book cleans up ocr.v1.json, batch checkpoints, and doc/assets/*
    const delRes = await client.fetch(`/api/books/${bookId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const leftover = await env.BOOKS.list({ prefix: `users/${user.id}/books/${bookId}/` });
    expect(leftover.objects).toHaveLength(0);
  });

  it('cancels after batch 0 and resumes without double-calling or double-billing batch 0', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      OCR_PROVIDER: 'mistral',
      MISTRAL_API_KEY: 'mistral-test-key',
      MISTRAL_BASE_URL: 'https://mistral.test',
      MISTRAL_OCR_MODEL: 'mistral-ocr-2512',
    });
    const client = new Client(te);
    const { user } = await client.login('resume@example.test');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'resume_seed', credits: 300, expiresAt: null });

    // 20 pages -> 2 batches (16 + 4)
    const bookId = await uploadScannedPdf(client, 20);
    const queueMessages: PdfOcrMessage[] = [];
    Object.assign(te.env, {
      INDEX_QUEUE: {
        send: vi.fn(async (m: PdfOcrMessage) => { queueMessages.push(m); }),
        sendBatch: vi.fn(async () => undefined),
      },
    });

    let callCount = 0;
    mockFetch({
      'https://mistral.test/v1/ocr': async () => {
        callCount++;
        const pagesInCall = callCount === 1 ? 16 : 4;
        return Response.json({
          id: `req-${callCount}`,
          model: 'mistral-ocr-2512',
          pages: Array.from({ length: pagesInCall }, (_, i) => ({
            index: i,
            markdown: `Batch ${callCount} page ${i + 1} content.`,
            images: [],
          })),
          usage_info: { pages_processed: pagesInCall },
        });
      },
    });

    const startRes = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all' } });
    expect(startRes.status).toBe(202);

    // Run batch 0 only
    const b0 = queueMessages.shift()!;
    await handlePdfOcrMessage(te.env, b0);
    expect(callCount).toBe(1);
    expect(queueMessages).toHaveLength(1); // batch 1 queued

    // User cancels before batch 1 executes
    const cancelRes = await client.fetch(`/api/books/${bookId}/ocr/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as PdfOcrState).status).toBe('canceled');

    // Old queued batch 1 delivery is ignored because status !== running
    const staleB1 = queueMessages.shift()!;
    await handlePdfOcrMessage(te.env, staleB1);
    expect(callCount).toBe(1);

    // Verify batch 0 checkpoint exists in R2
    const jobBeforeResume = await readOcrJob(te.env, bookId);
    expect(jobBeforeResume?.completed_batches).toBe(1);
    expect(await env.BOOKS.get(ocrBatchKey(jobBeforeResume!, 0))).not.toBeNull();

    // Resume job: should start from batch 1 (NOT re-call batch 0!)
    const resumeRes = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all', resume: true } });
    expect(resumeRes.status).toBe(202);
    while (queueMessages.length > 0) {
      await handlePdfOcrMessage(te.env, queueMessages.shift()!);
    }

    expect(callCount).toBe(2);
    const finalState = (await (await client.fetch(`/api/books/${bookId}/ocr`)).json()) as PdfOcrState;
    expect(finalState.status).toBe('ready');
    expect(finalState.completedPages).toBe(20);
    // Total billed = (16 + 4) * 6 = 120 Credits -> remaining = 180 Credits
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(microToCredits(bal.totalMicro)).toBe(180);
  });

  it('enforces Credits admission (402) and supports hybrid missing_only OCR', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      OCR_PROVIDER: 'mistral',
      MISTRAL_API_KEY: 'mistral-test-key',
      MISTRAL_BASE_URL: 'https://mistral.test',
      MISTRAL_OCR_MODEL: 'mistral-ocr-2512',
    });
    const client = new Client(te);
    const { user } = await client.login('hybrid@example.test');

    // Upload a digital PDF (page 1 has text, page 2 is blank scanned page -> hybrid PDF)
    const pdfBytes = buildPdf({
      title: 'Hybrid Book',
      pages: [
        { lines: [{ text: 'Digital text on page one that is clean and readable for testing hybrid OCR.', size: 12, x: 50, y: 700 }] },
        { lines: [] },
      ],
    });
    const form = new FormData();
    form.set('file', new File([pdfBytes], 'hybrid.pdf', { type: 'application/pdf' }));
    const { book } = (await (await client.fetch('/api/books', { method: 'POST', body: form })).json()) as { book: { id: string } };
    const bookId = book.id;

    // Without Credits, POST /ocr must reject with 402 insufficient_credits
    const denied = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all' } });
    expect(denied.status).toBe(402);
    expect(await denied.json()).toMatchObject({ error: { code: 'insufficient_credits', feature: 'pdf_ocr' } });

    // Seed hybrid metadata & text-layer doc to exercise end-to-end scope=missing_only merge
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'hybrid_seed', credits: 50, expiresAt: null });
    const textDocKey = `users/${user.id}/books/${bookId}/doc/text-layer.v1.json`;
    const existingDoc: CanonicalDocV1 = {
      schemaVersion: 1,
      source: 'pdf_text',
      meta: { title: 'Hybrid Book', author: null, language: 'en', pageCount: 2 },
      toc: [],
      chapters: [
        {
          index: 0,
          href: 'chapter-0',
          title: 'Hybrid Book',
          sourcePageRange: [1, 2],
          blocks: [{ kind: 'p', text: 'Original digital page one.', sourcePage: 1, origin: 'text_layer' }],
        },
      ],
    };
    await env.BOOKS.put(textDocKey, JSON.stringify(existingDoc), { httpMetadata: { contentType: 'application/json' } });
    await te.env.DB.prepare(
      `UPDATE books SET page_count = 2, pdf_profile = 'hybrid', text_doc_key = ?2,
         pdf_meta = ?3 WHERE id = ?1`,
    )
      .bind(bookId, textDocKey, JSON.stringify({ writingMode: 'horizontal', readingDirection: 'ltr', spreadScanned: false, hasOutline: false, hasPageLabels: false, missingTextPages: [2] }))
      .run();

    const hybridMsgs: PdfOcrMessage[] = [];
    Object.assign(te.env, {
      PUBLIC_BASE_URL: 'https://ereader.space',
      INDEX_QUEUE: {
        send: vi.fn(async (m: PdfOcrMessage) => { hybridMsgs.push(m); }),
        sendBatch: vi.fn(async () => undefined),
      },
    });

    // Estimate defaults to missing_only (only page 2 -> 6 Credits instead of 12)
    const hybEst = (await (await client.fetch(`/api/books/${bookId}/ocr/estimate`)).json()) as PdfOcrEstimate;
    expect(hybEst.scope).toBe('missing_only');
    expect(hybEst.targetPages).toEqual([2]);
    expect(hybEst.estimatedCredits).toBe(6);

    const okStart = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'missing_only' } });
    expect(okStart.status).toBe(202);

    const job = (await readOcrJob(te.env, bookId))!;
    const signedUrl = await mintSignedOcrSourceUrl(te.env, job);
    expect(signedUrl).toContain(`/api/ocr-source/${bookId}?token=`);

    const urlObj = new URL(signedUrl!);
    const validFetch = await client.fetch(`${urlObj.pathname}${urlObj.search}`, {
      headers: { range: 'bytes=0-15' },
    });
    expect(validFetch.status).toBe(206);
    expect((await validFetch.text()).startsWith('%PDF-')).toBe(true);

    // Tampered token rejected
    const badFetch = await client.fetch(`${urlObj.pathname}?token=forged.sig`);
    expect(badFetch.status).toBe(403);

    // Run the hybrid missing_only batch via signed URL!
    mockFetch({
      'https://mistral.test/v1/ocr': async (req) => {
        const body = (await req.json()) as { document: { document_url: string }; pages?: number[] };
        expect(body.document.document_url).toContain(`/api/ocr-source/${bookId}?token=`);
        expect(body.pages).toEqual([1]); // 0-based index for physical page 2
        return Response.json({
          id: 'hyb-req-1',
          model: 'mistral-ocr-2512',
          pages: [{ index: 1, markdown: 'Rescued scanned page two text.', images: [] }],
          usage_info: { pages_processed: 1 },
        });
      },
    });
    while (hybridMsgs.length > 0) {
      await handlePdfOcrMessage(te.env, hybridMsgs.shift()!);
    }
    const mergedDoc = (await (await client.fetch(`/api/books/${bookId}/doc`)).json()) as CanonicalDocV1;
    expect(mergedDoc.source).toBe('pdf_hybrid');
    const blocks = mergedDoc.chapters.flatMap((c) => c.blocks);
    expect(blocks.some((b) => b.sourcePage === 1 && b.text === 'Original digital page one.' && b.origin === 'text_layer')).toBe(true);
    expect(blocks.some((b) => b.sourcePage === 2 && b.text === 'Rescued scanned page two text.' && b.origin === 'ocr')).toBe(true);

    // Completed job -> previously valid signed token is immediately rejected
    const afterReady = await client.fetch(`${urlObj.pathname}${urlObj.search}`);
    expect(afterReady.status).toBe(403);
  });

  it('rejects OCR when the configured provider API key is missing', async () => {
    const te = makeEnv({ BILLING_MODE: 'off', OCR_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: '' });
    const client = new Client(te);
    await client.login('nokey@example.test');
    const bookId = await uploadScannedPdf(client, 1);

    const est = (await (await client.fetch(`/api/books/${bookId}/ocr/estimate`)).json()) as PdfOcrEstimate;
    expect(est.configured).toBe(false);

    const start = await client.fetch(`/api/books/${bookId}/ocr`, { method: 'POST', json: { scope: 'all' } });
    expect(start.status).toBe(503);
    expect(await start.json()).toMatchObject({ error: { code: 'ocr_unavailable' } });
  });
});

// Keep unused helper import referenced cleanly
void ocrAssetKey;
