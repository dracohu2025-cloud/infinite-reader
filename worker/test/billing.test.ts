import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BILLING_CATALOG,
  CREDITS_PER_PEAK_USD,
  MICRO_PER_CREDIT,
  SHELF_LIMITS,
  creditsToMicro,
  microToCredits,
  peakUsdToMicro,
} from '../../shared/billing';
import { billablePeakUsd } from '../src/lib/costPricing';
import { getCreditBalance, grantCredits, settleAiUsageCredits } from '../src/lib/billing';
import { startAiCall } from '../src/lib/aiUsage';
import { hmacHex } from '../src/lib/util';
import { Client, buildEpub, makeEnv, mockFetch, resetDb, sseStream } from './helpers';

const WEBHOOK_SECRET = 'test-webhook-secret';

async function signWebhook(payload: string, secret = WEBHOOK_SECRET, tsSec = Math.floor(Date.now() / 1000)) {
  const sig = await hmacHex(secret, `${tsSec}.${payload}`);
  return `t=${tsSec},v1=${sig}`;
}

async function sendWebhook(client: Client, event: Record<string, unknown>, opts: { tsSec?: number; secret?: string; badSig?: boolean } = {}) {
  const raw = JSON.stringify(event);
  const header = opts.badSig ? 't=12345,v1=deadbeef' : await signWebhook(raw, opts.secret, opts.tsSec);
  return client.fetch('/api/billing/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': header, origin: 'https://evil.example' },
    body: raw,
  });
}

async function uploadBook(client: Client, title = 'Book') {
  const form = new FormData();
  form.set('file', new File([buildEpub({ title })], `${title}.epub`));
  return client.fetch('/api/books', { method: 'POST', body: form });
}

describe('billing & credits system', () => {
  let restoreFetch: (() => void) | undefined;

  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it('calculates deterministic peak USD and micro-credit conversions', () => {
    // 1M uncached input ($0.30) + 1M output ($1.20) on deepseek-flash = $1.50 peak -> 4,500 Credits
    const peak = billablePeakUsd({
      id: 'u1',
      operation_id: 'op1',
      book_id: null,
      feature: 'ask',
      provider: 'deepseek',
      requested_model: 'deepseek-chat',
      response_model: 'deepseek-flash',
      status: 'succeeded',
      started_at: Date.UTC(2026, 10, 15, 18, 0, 0), // off-peak Sunday, still billed at peak
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 0,
      input_characters: null,
      raw_usage: null,
    });
    expect(peak).toBeCloseTo(1.5, 6);
    expect(microToCredits(peakUsdToMicro(peak!))).toBe(1.5 * CREDITS_PER_PEAK_USD);

    // index_embedding is never billed to Credits
    expect(
      billablePeakUsd({
        id: 'u2',
        operation_id: 'op2',
        book_id: 'b1',
        feature: 'index_embedding',
        provider: 'cloudflare',
        requested_model: '@cf/baai/bge-m3',
        response_model: null,
        status: 'succeeded',
        started_at: Date.now(),
        input_tokens: 1000,
        output_tokens: 0,
        cached_input_tokens: null,
        input_characters: 2000,
        raw_usage: null,
      }),
    ).toBeNull();

    // Confirmed DeepSeek web search bills $0.00075 -> 2.25 Credits (2,250 micro)
    const searchPeak = billablePeakUsd({
      id: 'u3',
      operation_id: 'op3',
      book_id: 'b1',
      feature: 'web_search',
      provider: 'deepseek',
      requested_model: 'deepseek-search',
      response_model: null,
      status: 'succeeded',
      started_at: Date.now(),
      input_tokens: null,
      output_tokens: null,
      cached_input_tokens: null,
      input_characters: 10,
      http_status: 200,
      raw_usage: JSON.stringify({ search_requests: 1, search_billable_requests: 1 }),
    });
    expect(searchPeak).toBeCloseTo(0.00075, 8);
    expect(peakUsdToMicro(searchPeak!)).toBe(2250);
  });

  it('keeps self-hosted BILLING_MODE=off completely open without Stripe', async () => {
    const te = makeEnv({ BILLING_MODE: 'off' });
    const client = new Client(te);
    await client.login('selfhost@example.com');

    const status = await (await client.fetch('/api/billing/status')).json() as { mode: string; plan: string; canUseAi: boolean };
    expect(status.mode).toBe('off');
    expect(status.plan).toBe('pro');
    expect(status.canUseAi).toBe(true);

    const checkout = await client.fetch('/api/billing/checkout', {
      method: 'POST',
      json: { sku: 'sub_monthly', paymentChannel: 'card' },
    });
    expect(checkout.status).toBe(400);

    const up = await uploadBook(client, 'Open Book');
    expect(up.status).toBe(202);
    const { book } = (await up.json()) as { book: { id: string } };
    const st = (await (await client.fetch(`/api/books/${book.id}/status`)).json()) as { status: string; chunkCount: number; indexedChunks: number };
    expect(st.status).toBe('ready');
    expect(st.chunkCount).toBeGreaterThan(0);
    expect(st.indexedChunks).toBe(st.chunkCount);
  });

  it('enforces zero-token free tier: 3-book limit, skips BGE-M3 embedding, and locks all AI endpoints with 402', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      BOOKLIST_ENABLED: 'true',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      INDEX_QUEUE: { async send() {}, async sendBatch() {} },
    });
    // Use inline pipeline for parse/embed verification by omitting INDEX_QUEUE on a dedicated env first
    const teInline = makeEnv({
      BILLING_MODE: 'enforce',
      BOOKLIST_ENABLED: 'true',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    const client = new Client(teInline);
    const { user } = await client.login('free@example.com');

    const status = await (await client.fetch('/api/billing/status')).json() as {
      mode: string; plan: string; canUseAi: boolean; credits: { total: number }; limits: { maxBooks: number };
    };
    expect(status.mode).toBe('enforce');
    expect(status.plan).toBe('free');
    expect(status.canUseAi).toBe(false);
    expect(status.credits.total).toBe(0);
    expect(status.limits.maxBooks).toBe(SHELF_LIMITS.free.maxBooks);

    // Upload 3 books: all parse cleanly to ready with 0 index_embedding AI calls!
    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await uploadBook(client, `Free Book ${i}`);
      expect(res.status).toBe(202);
      const { book } = (await res.json()) as { book: { id: string } };
      ids.push(book.id);
    }

    const firstStatus = (await (await client.fetch(`/api/books/${ids[0]}/status`)).json()) as {
      status: string; chunkCount: number; indexedChunks: number;
    };
    expect(firstStatus.status).toBe('ready');
    expect(firstStatus.chunkCount).toBeGreaterThan(0);
    expect(firstStatus.indexedChunks).toBe(0);

    const embedCalls = await teInline.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ?1 AND feature = 'index_embedding'")
      .bind(user.id)
      .first<{ n: number }>();
    expect(embedCalls?.n).toBe(0);

    // 4th book is blocked by free shelf quota
    const fourth = await uploadBook(client, 'Free Book 4');
    expect(fourth.status).toBe(403);
    expect(((await fourth.json()) as { error: { code: string } }).error.code).toBe('book_limit_reached');

    // All token-consuming AI endpoints return 402 insufficient_credits without touching upstream fetch
    const mocked = mockFetch({});
    restoreFetch = mocked.restore;

    const askRes = await client.fetch('/api/ask', {
      method: 'POST',
      json: { bookId: ids[0], question: 'Summarize this book' },
    });
    expect(askRes.status).toBe(402);
    expect(((await askRes.json()) as { error: { code: string } }).error.code).toBe('insufficient_credits');

    const textAtlasRes = await client.fetch(`/api/books/${ids[0]}/text-atlas`, {
      method: 'POST',
      json: { text: 'The armies marched past ChangAn toward Luoyang.', confirmed: true },
    });
    expect(textAtlasRes.status).toBe(402);

    const imgAtlasRes = await client.fetch(`/api/books/${ids[0]}/atlas`, {
      method: 'POST',
      json: { path: 'OEBPS/images/cover.png' },
    });
    expect(imgAtlasRes.status).toBe(402);

    const mindmapRes = await client.fetch(`/api/books/${ids[0]}/mindmap`, {
      method: 'POST',
      json: { target: 'text/ch1.xhtml' },
    });
    expect(mindmapRes.status).toBe(402);

    // Slides and booklist need INDEX_QUEUE bound to pass 503 check and hit 402
    const clientQueued = new Client(te);
    clientQueued.cookie = client.cookie;
    const slidesRes = await clientQueued.fetch(`/api/books/${ids[0]}/slides`, {
      method: 'POST',
      json: { target: 'text/ch1.xhtml' },
    });
    expect(slidesRes.status).toBe(402);

    const booklistRes = await clientQueued.fetch(`/api/books/${ids[0]}/booklist`, {
      method: 'POST',
      json: {},
    });
    expect(booklistRes.status).toBe(402);

    expect(mocked.calls.length).toBe(0);
  });

  it('creates Stripe Checkout sessions for card subscriptions, Alipay/WeChat prepaid passes, and top-up packs', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WALLET_ENABLED: 'true',
    });
    const client = new Client(te);
    await client.login('buyer@example.com');

    const seenBodies: { path: string; body: string }[] = [];
    const mocked = mockFetch({
      'https://api.stripe.com/v1/customers': async (req) => {
        seenBodies.push({ path: '/customers', body: await req.text() });
        return Response.json({ id: 'cus_test_1' });
      },
      'https://api.stripe.com/v1/checkout/sessions': async (req) => {
        seenBodies.push({ path: '/checkout/sessions', body: await req.text() });
        return Response.json({ id: 'cs_test_1', url: 'https://checkout.stripe.test/session_1' });
      },
      'https://api.stripe.com/v1/billing_portal/sessions': async (req) => {
        seenBodies.push({ path: '/billing_portal/sessions', body: await req.text() });
        return Response.json({ url: 'https://billing.stripe.test/portal_1' });
      },
    });
    restoreFetch = mocked.restore;

    // 1. Card recurring annual subscription
    const r1 = await client.fetch('/api/billing/checkout', {
      method: 'POST',
      json: { sku: 'sub_annual', paymentChannel: 'card', returnPath: '/shelf' },
    });
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { url: string }).url).toBe('https://checkout.stripe.test/session_1');
    const cardSession = new URLSearchParams(seenBodies.at(-1)!.body);
    expect(cardSession.get('mode')).toBe('subscription');
    expect(cardSession.get('payment_method_types[0]')).toBe('card');
    expect(cardSession.get('line_items[0][price_data][unit_amount]')).toBe(String(BILLING_CATALOG.sub_annual.priceCents));
    expect(cardSession.get('metadata[billing_mode]')).toBe('stripe_subscription');

    // 2. Alipay / WeChat Pay prepaid quarterly pass
    const r2 = await client.fetch('/api/billing/checkout', {
      method: 'POST',
      json: { sku: 'sub_quarterly', paymentChannel: 'wallet', returnPath: '/shelf' },
    });
    expect(r2.status).toBe(200);
    const walletSession = new URLSearchParams(seenBodies.at(-1)!.body);
    expect(walletSession.get('mode')).toBe('payment');
    expect(walletSession.get('payment_method_types[0]')).toBe('alipay');
    expect(walletSession.get('payment_method_types[1]')).toBe('wechat_pay');
    expect(walletSession.get('payment_method_options[wechat_pay][client]')).toBe('web');
    expect(walletSession.get('metadata[billing_mode]')).toBe('prepaid_pass');
    expect(walletSession.get('line_items[0][price_data][product_data][name]')).toContain('Quarterly Pass');

    // 3. Top-up pack supports card + wallets
    const r3 = await client.fetch('/api/billing/checkout', {
      method: 'POST',
      json: { sku: 'topup_large', paymentChannel: 'card' },
    });
    expect(r3.status).toBe(200);
    const topupSession = new URLSearchParams(seenBodies.at(-1)!.body);
    expect(topupSession.get('mode')).toBe('payment');
    expect(topupSession.get('line_items[0][price_data][unit_amount]')).toBe('1500');
    expect(topupSession.get('payment_method_types[2]')).toBe('wechat_pay');

    // 4. Customer portal
    const r4 = await client.fetch('/api/billing/portal', { method: 'POST', json: { returnPath: '/shelf' } });
    expect(r4.status).toBe(200);
    expect(((await r4.json()) as { url: string }).url).toBe('https://billing.stripe.test/portal_1');
  });

  it('verifies webhooks, fulfills upfront annual & wallet passes idempotently, backfills embeddings, and handles refund clawback', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    const client = new Client(te);
    const { user } = await client.login('pro@example.com');

    // Upload a book while free -> skipped embedding (indexedChunks === 0)
    const up = await uploadBook(client, 'Deferred Embed Book');
    const { book } = (await up.json()) as { book: { id: string } };
    let bk = (await (await client.fetch(`/api/books/${book.id}/status`)).json()) as { status: string; chunkCount: number; indexedChunks: number };
    expect(bk.status).toBe('ready');
    expect(bk.indexedChunks).toBe(0);

    // Reject bad signature & stale timestamp
    const badRes = await sendWebhook(client, { id: 'evt_bad', type: 'invoice.paid', data: { object: {} } }, { badSig: true });
    expect(badRes.status).toBe(400);
    const staleRes = await sendWebhook(client, { id: 'evt_stale', type: 'invoice.paid', data: { object: {} } }, { tsSec: Math.floor(Date.now() / 1000) - 600 });
    expect(staleRes.status).toBe(400);

    // Valid invoice.paid for annual card subscription (note cross-origin Origin header must still pass webhook!)
    const nowSec = Math.floor(Date.now() / 1000);
    const annualEvent = {
      id: 'evt_inv_annual_1',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_annual_1',
          customer: 'cus_pro_1',
          subscription: 'sub_stripe_1',
          payment_intent: 'pi_annual_1',
          parent: { subscription_details: { subscription: 'sub_stripe_1', metadata: { user_id: user.id, plan_code: 'sub_annual' } } },
          lines: {
            data: [{ period: { start: nowSec, end: nowSec + 365 * 86400 }, price: { recurring: { interval: 'year', interval_count: 1 } } }],
          },
        },
      },
    };
    const w1 = await sendWebhook(client, annualEvent);
    expect(w1.status).toBe(200);

    // Duplicate delivery is strictly idempotent
    const w1Dup = await sendWebhook(client, annualEvent);
    expect(w1Dup.status).toBe(200);
    expect(((await w1Dup.json()) as { duplicate?: boolean }).duplicate).toBe(true);

    // Verify full 38,400 Credits upfront, Pro plan active, AND deferred book was automatically embedded!
    let status = await (await client.fetch('/api/billing/status')).json() as {
      plan: string; canUseAi: boolean; hasCustomerPortal: boolean;
      credits: { total: number; subscription: number; topup: number };
      limits: { maxBooks: number };
    };
    expect(status.plan).toBe('pro');
    expect(status.canUseAi).toBe(true);
    expect(status.hasCustomerPortal).toBe(true);
    expect(status.credits.total).toBe(38400);
    expect(status.credits.subscription).toBe(38400);
    expect(status.credits.topup).toBe(0);
    expect(status.limits.maxBooks).toBe(SHELF_LIMITS.pro.maxBooks);

    bk = (await (await client.fetch(`/api/books/${book.id}/status`)).json()) as { status: string; chunkCount: number; indexedChunks: number };
    expect(bk.status).toBe('ready');
    expect(bk.indexedChunks).toBe(bk.chunkCount);

    // Top-up via checkout.session.completed (Alipay/WeChat/Card)
    const topupEvent = {
      id: 'evt_topup_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_topup_1',
          customer: 'cus_pro_1',
          payment_intent: 'pi_topup_1',
          payment_status: 'paid',
          metadata: { user_id: user.id, sku: 'topup_small', billing_mode: 'topup' },
        },
      },
    };
    expect((await sendWebhook(client, topupEvent)).status).toBe(200);

    // Prepaid wallet quarterly pass via checkout.session.completed
    const passEvent = {
      id: 'evt_pass_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_pass_1',
          customer: 'cus_pro_1',
          payment_intent: 'pi_pass_1',
          payment_status: 'paid',
          metadata: { user_id: user.id, sku: 'sub_quarterly', billing_mode: 'prepaid_pass' },
        },
      },
    };
    expect((await sendWebhook(client, passEvent)).status).toBe(200);

    status = await (await client.fetch('/api/billing/status')).json() as typeof status;
    expect(status.credits.subscription).toBe(38400 + 9600);
    expect(status.credits.topup).toBe(3000);
    expect(status.credits.total).toBe(51000);

    // Refund the top-up pack -> revokes its 3,000 Credits cleanly
    const refundEvent = {
      id: 'evt_refund_1',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_topup_1',
          payment_intent: 'pi_topup_1',
        },
      },
    };
    expect((await sendWebhook(client, refundEvent)).status).toBe(200);

    status = await (await client.fetch('/api/billing/status')).json() as typeof status;
    expect(status.credits.topup).toBe(0);
    expect(status.credits.total).toBe(48000);

    const ledgerRes = (await (await client.fetch('/api/billing/ledger')).json()) as { items: { reason: string; deltaCredits: number }[] };
    expect(ledgerRes.items.some((i) => i.reason === 'refund_clawback' && i.deltaCredits === -3000)).toBe(true);
  });

  it('deducts Credits in FEFO order (expiring subscription before perpetual top-up) and settles live AI calls idempotently', async () => {
    const te = makeEnv({ BILLING_MODE: 'enforce' });
    const client = new Client(te);
    const { user } = await client.login('fefo@example.com');
    const t = Date.now();

    // Grant 10 Credits expiring in 5 days + 50 perpetual top-up Credits
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'subscription',
      sourceRef: 'sub:short',
      credits: 10,
      startsAt: t - 1000,
      expiresAt: t + 5 * 86400_000,
    });
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'topup',
      sourceRef: 'topup:1',
      credits: 50,
      startsAt: t - 1000,
      expiresAt: null,
    });

    // Simulate a real startAiCall whose peak cost = $0.006 -> 18 Credits (18,000 micro)
    // deepseek-flash: 10,000 uncached input ($0.003) + 2,500 output ($0.003) = $0.006 peak -> 18 Credits
    const call = await startAiCall(te.env, {
      operationId: 'op-fefo-1',
      userId: user.id,
      bookId: null,
      feature: 'ask',
      provider: 'deepseek',
      model: 'deepseek-chat',
    });
    call.http(200);
    call.observe({
      model: 'deepseek-flash',
      usage: { prompt_tokens: 10_000, completion_tokens: 2_500, prompt_cache_hit_tokens: 0 },
    });
    await call.finish({ status: 'succeeded' });

    // Should drain all 10 subscription Credits first, then 8 from perpetual top-up -> 42 top-up left
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(bal.subscriptionMicro).toBe(0);
    expect(bal.topupMicro).toBe(creditsToMicro(42));
    expect(bal.totalMicro).toBe(creditsToMicro(42));

    // Re-running settlement for the exact same ai_usage.id must be a strict no-op
    const retrySettle = await settleAiUsageCredits(te.env, {
      id: call.id,
      operation_id: 'op-fefo-1',
      user_id: user.id,
      book_id: null,
      feature: 'ask',
      provider: 'deepseek',
      requested_model: 'deepseek-chat',
      response_model: 'deepseek-flash',
      status: 'succeeded',
      started_at: t,
      input_tokens: 10_000,
      output_tokens: 2_500,
      cached_input_tokens: 0,
      input_characters: null,
      raw_usage: null,
    });
    expect(retrySettle.chargedMicro).toBe(0);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(42));
  });

  it('allows perpetual top-up Credits to keep working after subscription expires and supports shadow & bypass modes', async () => {
    const te = makeEnv({
      BILLING_MODE: 'enforce',
      BILLING_BYPASS_EMAILS: 'admin-bypass@example.com',
    });
    const client = new Client(te);
    const { user } = await client.login('expired@example.com');
    const past = Date.now() - 86400_000;

    // Expired subscription grant + perpetual top-up grant
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'subscription',
      sourceRef: 'sub:expired',
      credits: 3200,
      startsAt: past - 30 * 86400_000,
      expiresAt: past,
    });
    await grantCredits(te.env.DB, {
      userId: user.id,
      kind: 'topup',
      sourceRef: 'topup:keep',
      credits: 100,
      startsAt: past,
      expiresAt: null,
    });

    const st = (await (await client.fetch('/api/billing/status')).json()) as {
      plan: string; canUseAi: boolean; credits: { total: number; subscription: number; topup: number };
    };
    expect(st.plan).toBe('free');
    expect(st.canUseAi).toBe(true);
    expect(st.credits.subscription).toBe(0);
    expect(st.credits.topup).toBe(100);
    expect(st.credits.total).toBe(100);

    // Bypass email always gets Pro + unlimited access
    const adminClient = new Client(te);
    await adminClient.login('admin-bypass@example.com');
    const adminSt = (await (await adminClient.fetch('/api/billing/status')).json()) as { plan: string; canUseAi: boolean; bypassed: boolean };
    expect(adminSt.plan).toBe('pro');
    expect(adminSt.canUseAi).toBe(true);
    expect(adminSt.bypassed).toBe(true);

    // Shadow mode records credit_ledger without deducting grants or returning 402
    const teShadow = makeEnv({ BILLING_MODE: 'shadow' });
    const shadowClient = new Client(teShadow);
    const { user: shadowUser } = await shadowClient.login('shadow@example.com');
    const mocked = mockFetch({
      'https://llm.test/chat/completions': () => sseStream(['Hello!'], { prompt_tokens: 1000, completion_tokens: 500 }),
    });
    restoreFetch = mocked.restore;

    const call = await startAiCall(teShadow.env, {
      operationId: 'op-shadow-1',
      userId: shadowUser.id,
      bookId: null,
      feature: 'ask',
      provider: 'deepseek',
      model: 'deepseek-chat',
    });
    call.http(200);
    call.observe({ model: 'deepseek-flash', usage: { prompt_tokens: 10_000, completion_tokens: 1_000 } });
    await call.finish({ status: 'succeeded' });

    const shadowLedger = await teShadow.env.DB.prepare('SELECT delta_micro FROM credit_ledger WHERE user_id = ?1')
      .bind(shadowUser.id)
      .first<{ delta_micro: number }>();
    // 10k * 0.30/1M + 1k * 1.20/1M = $0.0042 -> 12.6 Credits = 12,600 micro
    expect(shadowLedger?.delta_micro).toBe(-12.6 * MICRO_PER_CREDIT);
  });
});
