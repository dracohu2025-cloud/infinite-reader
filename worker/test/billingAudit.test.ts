// QA audit suite for the Stripe subscription + Credits billing system.
//
// Tests named "KNOWN DEFECT" use vitest's `it.fails`: they encode the CORRECT behaviour and are expected to fail
// against the current implementation. They keep the suite green while documenting the defect; once the defect is fixed
// the test will start passing, `it.fails` will flip red, and the marker should be removed.
// Tests named "CHARACTERIZATION" pin down current behaviour that is a deliberate design choice or an accepted limitation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_CATALOG,
  FEATURE_ADMISSION_CREDITS,
  SHELF_LIMITS,
  creditsToMicro,
  microToCredits,
  peakUsdToMicro,
  type BillableFeature,
  type PlanCode,
} from '../../shared/billing';
import { billablePeakUsd, type UsageRow } from '../src/lib/costPricing';
import {
  DAY_MS,
  activatePrepaidPass,
  assertShelfQuota,
  billingMode,
  canEmbedBooks,
  getBillingStatus,
  getCreditBalance,
  grantCredits,
  isBillingBypassed,
  listBillingLedger,
  requireCredits,
  revokeGrantsForPayment,
  settleAiUsageCredits,
} from '../src/lib/billing';
import { planCodeFromInterval, planCodeFromStripePrice, verifyStripeSignature } from '../src/lib/stripe';
import { startAiCall } from '../src/lib/aiUsage';
import { handleSlidesMessage, type SlidesMessage } from '../src/slides/jobs';
import { handleBookListMessage, type BookListMessage } from '../src/booklist/jobs';
import { HttpError, hmacHex } from '../src/lib/util';
import { Client, buildEpub, makeEnv, mockFetch, parseSse, resetDb, setupReaderAgent, sseStream, toolStream, type TestEnv } from './helpers';

const SECRET = 'test-audit-secret';
const HOUR = 3600_000;

// ---------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------
const enforceEnv = (extra: Record<string, unknown> = {}) =>
  makeEnv({ BILLING_MODE: 'enforce', STRIPE_SECRET_KEY: 'sk_test_audit', STRIPE_WEBHOOK_SECRET: SECRET, ...extra });

async function sign(raw: string, tsSec = Math.floor(Date.now() / 1000), secret = SECRET) {
  return `t=${tsSec},v1=${await hmacHex(secret, `${tsSec}.${raw}`)}`;
}

let evtSeq = 0;
const evt = (type: string, object: Record<string, unknown>, id = `evt_audit_${++evtSeq}_${Math.random().toString(36).slice(2, 8)}`) => ({
  id,
  type,
  data: { object },
});

async function post(client: Client, event: unknown, headers: Record<string, string> = {}, raw?: string) {
  const body = raw ?? JSON.stringify(event);
  return client.fetch('/api/billing/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': await sign(body), ...headers },
    body,
  });
}

const sec = (ms: number) => Math.floor(ms / 1000);

function invoicePaid(o: {
  id?: string;
  invoice: string;
  sub: string;
  customer: string;
  userId?: string;
  plan?: PlanCode;
  pi?: string | null;
  startMs: number;
  endMs: number;
  interval?: { interval: string; count: number };
  /** Stripe API 2025-03-31+ ("basil") layout: no payment_intent, price nested under pricing.price_details */
  basil?: boolean;
}) {
  const line: Record<string, unknown> = { period: { start: sec(o.startMs), end: sec(o.endMs) } };
  if (o.basil) line.pricing = { price_details: { price: 'price_unknown_basil' } };
  else if (o.interval) line.price = { recurring: { interval: o.interval.interval, interval_count: o.interval.count } };
  const obj: Record<string, unknown> = {
    id: o.invoice,
    customer: o.customer,
    ...(o.basil ? {} : { subscription: o.sub }),
    ...(o.pi === undefined || o.basil ? {} : { payment_intent: o.pi }),
    parent: {
      subscription_details: {
        subscription: o.sub,
        metadata: { ...(o.userId ? { user_id: o.userId } : {}), ...(o.plan ? { plan_code: o.plan } : {}) },
      },
    },
    lines: { data: [line] },
  };
  return evt('invoice.paid', obj, o.id);
}

const checkoutPaid = (o: { session: string; userId: string; sku: string; mode: 'topup' | 'prepaid_pass' | 'stripe_subscription'; pi?: string; customer?: string; status?: string; type?: string; id?: string }) =>
  evt(
    o.type ?? 'checkout.session.completed',
    {
      id: o.session,
      customer: o.customer ?? 'cus_audit',
      payment_intent: o.pi ?? `pi_${o.session}`,
      payment_status: o.status ?? 'paid',
      metadata: { user_id: o.userId, sku: o.sku, billing_mode: o.mode },
    },
    o.id,
  );

async function rows<T = Record<string, any>>(te: TestEnv, sql: string, ...binds: unknown[]) {
  return (await te.env.DB.prepare(sql).bind(...binds).all<T>()).results;
}
const ledgerRows = (te: TestEnv, userId: string) =>
  rows<{ delta_micro: number; reason: string; idempotency_key: string; balance_after_micro: number }>(
    te,
    'SELECT delta_micro, reason, idempotency_key, balance_after_micro FROM credit_ledger WHERE user_id = ?1 ORDER BY created_at, rowid',
    userId,
  );

async function insertBooks(te: TestEnv, userId: string, n: number, sizeEach = 1000, status = 'ready') {
  const t = Date.now();
  const stmts = Array.from({ length: n }, (_, i) =>
    te.env.DB.prepare(
      `INSERT INTO books (id, user_id, title, size_bytes, file_key, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    ).bind(`seed-${userId}-${status}-${i}-${Math.random().toString(36).slice(2, 7)}`, userId, `Seed ${i}`, sizeEach, `users/${userId}/seed-${i}.epub`, status, t + i),
  );
  for (let i = 0; i < stmts.length; i += 50) await te.env.DB.batch(stmts.slice(i, i + 50));
}

async function uploadBook(client: Client, title = 'Book') {
  const form = new FormData();
  form.set('file', new File([buildEpub({ title })], `${title}.epub`));
  return client.fetch('/api/books', { method: 'POST', body: form });
}

let usageSeq = 0;
function usage(userId: string | null, over: Partial<UsageRow> = {}): UsageRow & { user_id: string | null } {
  return {
    id: `usage-${++usageSeq}-${Math.random().toString(36).slice(2, 8)}`,
    operation_id: `op-${usageSeq}`,
    user_id: userId,
    book_id: null,
    feature: 'ask',
    provider: 'deepseek',
    requested_model: 'deepseek-chat',
    response_model: 'deepseek-flash',
    status: 'succeeded',
    started_at: Date.now(),
    input_tokens: 10_000,
    output_tokens: 1_000,
    cached_input_tokens: 0,
    input_characters: null,
    raw_usage: null,
    ...over,
  };
}
const chargeOf = (row: UsageRow) => peakUsdToMicro(billablePeakUsd(row)!);

async function seedUser(te: TestEnv, email: string) {
  const client = new Client(te);
  const { user } = await client.login(email);
  return { client, user };
}

let restoreFetch: (() => void) | undefined;

beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});

// ---------------------------------------------------------------------------------------------------------------
// 1. Pricing & credits math
// ---------------------------------------------------------------------------------------------------------------
describe('pricing: billablePeakUsd & peakUsdToMicro', () => {
  const base = usage(null);

  it('returns null (never billed) for started / index_embedding / unknown usage, and does not throw on corrupt raw_usage', () => {
    expect(billablePeakUsd({ ...base, status: 'started' })).toBeNull();
    expect(billablePeakUsd({ ...base, feature: 'index_embedding', provider: 'cloudflare', requested_model: '@cf/baai/bge-m3', input_tokens: 5000 })).toBeNull();
    expect(billablePeakUsd({ ...base, input_tokens: null, output_tokens: null })).toBeNull(); // failed call, no usage
    expect(billablePeakUsd({ ...base, status: 'failed', input_tokens: null, output_tokens: null })).toBeNull();
    expect(billablePeakUsd({ ...base, raw_usage: '{not json' })).toBeCloseTo((10_000 * 0.3 + 1_000 * 1.2) / 1e6, 10);
    expect(billablePeakUsd({ ...base, provider: 'openai', requested_model: 'gpt', response_model: null })).toBeNull();
    expect(billablePeakUsd({ ...base, response_model: 'deepseek-mystery-9' , requested_model: 'deepseek-mystery-9' })).toBeNull();
  });

  it('rejects impossible token accounting instead of charging garbage (negative, NaN, cached > input)', () => {
    expect(billablePeakUsd({ ...base, input_tokens: -1 })).toBeNull();
    expect(billablePeakUsd({ ...base, output_tokens: Number.NaN })).toBeNull();
    expect(billablePeakUsd({ ...base, cached_input_tokens: 10_001 })).toBeNull();
  });

  it('bills failed/aborted calls that DID report usage (provider already charged us)', () => {
    expect(billablePeakUsd({ ...base, status: 'failed' })).toBeGreaterThan(0);
    expect(billablePeakUsd({ ...base, status: 'aborted' })).toBeGreaterThan(0);
  });

  it('applies cache-hit and pro-model rates and is independent of time of day (peak rate only)', () => {
    const flash = billablePeakUsd({ ...base, input_tokens: 1_000_000, cached_input_tokens: 1_000_000, output_tokens: 0 })!;
    expect(flash).toBeCloseTo(0.006, 9);
    const pro = billablePeakUsd({ ...base, response_model: 'deepseek-v4-pro', input_tokens: 1_000_000, output_tokens: 1_000_000, cached_input_tokens: 0 })!;
    expect(pro).toBeCloseTo(1.32 + 3.96, 9);
    const night = billablePeakUsd({ ...base, started_at: Date.UTC(2026, 10, 15, 18, 30) });
    const day = billablePeakUsd({ ...base, started_at: Date.UTC(2026, 10, 15, 4, 30) });
    expect(night).toBe(day);
  });

  it('web_search: only confirmed-200 single requests bill; provider failures / unconfirmed usage never bill', () => {
    const ws = (over: Partial<UsageRow>, raw: object) =>
      billablePeakUsd({ ...base, feature: 'web_search', requested_model: 'deepseek-search', response_model: null, input_tokens: null, output_tokens: null, http_status: 200, raw_usage: JSON.stringify(raw), ...over });
    expect(ws({}, { search_requests: 1, search_billable_requests: 1 })).toBeCloseTo(0.00075, 10);
    expect(ws({}, { search_requests: 1, search_billable_requests: 0 })).toBe(0);
    expect(ws({ http_status: 500 }, { search_requests: 1, search_billable_requests: 1 })).toBeNull();
    expect(ws({}, { search_requests: 2, search_billable_requests: 1 })).toBeNull();
    expect(ws({}, {})).toBeNull();
    expect(ws({ provider: 'cloudflare', requested_model: 'ceramic', http_status: 200 }, { search_requests: 1 })).toBeCloseTo(0.00025 * 1.05, 10);
    expect(ws({ provider: 'cloudflare', requested_model: 'ceramic', http_status: 429 }, { search_requests: 1 })).toBeNull();
    expect(ws({ provider: 'brave', requested_model: 'x' }, { search_requests: 1 })).toBeNull();
  });

  it('cloudflare neurons and bge-m3 retrieval embedding are priced; index_embedding stays free', () => {
    const neurons = billablePeakUsd({ ...base, provider: 'cloudflare', requested_model: '@cf/zai-org/glm-5.3-flash', response_model: null, raw_usage: JSON.stringify({ neurons: 1000 }) })!;
    expect(neurons).toBeCloseTo(0.011, 10);
    const retrieval = billablePeakUsd({ ...base, feature: 'retrieval_embedding', provider: 'cloudflare', requested_model: '@cf/baai/bge-m3', response_model: null, input_tokens: 1_000_000, output_tokens: 0 })!;
    expect(retrieval).toBeCloseTo(0.0118, 10);
    const fromChars = billablePeakUsd({ ...base, feature: 'retrieval_embedding', provider: 'cloudflare', requested_model: '@cf/baai/bge-m3', response_model: null, input_tokens: null, input_characters: 2_000_000 })!;
    expect(fromChars).toBeCloseTo(0.0118, 10);
  });

  it('peakUsdToMicro: $1 = 3,000 Credits, ceil never undercharges, invalid input is free', () => {
    expect(peakUsdToMicro(1)).toBe(3_000_000);
    expect(microToCredits(peakUsdToMicro(1))).toBe(3000);
    expect(peakUsdToMicro(1e-12)).toBe(1);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(peakUsdToMicro(bad)).toBe(0);
    // Never undercharge vs exact arithmetic (only ever up by float noise).
    for (let i = 0; i < 500; i++) {
      const miss = 137 * i + 11, out = 53 * i + 7;
      const usd = (miss * 0.3 + out * 1.2) / 1e6;
      const exact = Math.ceil((miss * 300 + out * 1200) * 3 / 1000);
      expect(peakUsdToMicro(usd)).toBeGreaterThanOrEqual(exact);
      expect(peakUsdToMicro(usd)).toBeLessThanOrEqual(exact + 1);
    }
  });

  it('peakUsdToMicro avoids IEEE-754 float noise overcharges (L1 fix)', () => {
    // 13,109 uncached + 5,350 cached + 1,866 output tokens on deepseek-flash.
    // Exact: (13109*0.30 + 5350*0.006 + 1866*1.20)/1e6 USD * 3e6 = 18,611.34.. -> must ceil to 18,612 micro.
    const row = usage(null, { input_tokens: 13_109 + 5_350, cached_input_tokens: 5_350, output_tokens: 1_866 });
    const exactMicro = Math.ceil(((13_109 * 300 + 5_350 * 6 + 1_866 * 1200) * 3) / 1000);
    expect(exactMicro).toBe(18_612);
    expect(chargeOf(row)).toBe(exactMicro);
  });

  it('FEATURE_ADMISSION_CREDITS: every threshold is a positive finite number', () => {
    for (const [feature, credits] of Object.entries(FEATURE_ADMISSION_CREDITS)) {
      expect(Number.isFinite(credits) && credits > 0, feature).toBe(true);
    }
  });
});

describe('mode / bypass parsing', () => {
  it('billingMode: case/space tolerant, unknown values fail OPEN to "off" (documented risk)', () => {
    expect(billingMode({ BILLING_MODE: 'enforce' })).toBe('enforce');
    expect(billingMode({ BILLING_MODE: '  ENFORCE ' })).toBe('enforce');
    expect(billingMode({ BILLING_MODE: 'Shadow' })).toBe('shadow');
    expect(billingMode({ BILLING_MODE: '' })).toBe('off');
    expect(billingMode({ BILLING_MODE: undefined as never })).toBe('off');
    // CHARACTERIZATION: a typo such as "enforced" silently disables the paywall.
    expect(billingMode({ BILLING_MODE: 'enforced' })).toBe('off');
  });

  it('isBillingBypassed: exact, case-insensitive, whitespace-tolerant; never matches substrings or empty input', () => {
    const env = { BILLING_BYPASS_EMAILS: ' Admin@Example.com , second@example.com ,, ' };
    expect(isBillingBypassed('admin@example.com', env)).toBe(true);
    expect(isBillingBypassed('  SECOND@example.com ', env)).toBe(true);
    expect(isBillingBypassed('min@example.com', env)).toBe(false);
    expect(isBillingBypassed('xadmin@example.com', env)).toBe(false);
    expect(isBillingBypassed('admin@example.com.evil.example', env)).toBe(false);
    expect(isBillingBypassed('', env)).toBe(false);
    expect(isBillingBypassed(null, env)).toBe(false);
    expect(isBillingBypassed(undefined, { BILLING_BYPASS_EMAILS: ',,' })).toBe(false);
    expect(isBillingBypassed('', { BILLING_BYPASS_EMAILS: ',,' })).toBe(false);
    expect(isBillingBypassed('a@b.c', {} as never)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Ledger & grants invariants
// ---------------------------------------------------------------------------------------------------------------
describe('grants & FEFO settlement', () => {
  it('grantCredits is idempotent per source_ref, rejects non-positive amounts, and writes one balanced ledger row', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'grant@example.com');
    const p = { userId: user.id, kind: 'topup' as const, sourceRef: 'cs:dup', credits: 25, expiresAt: null };
    const a = await grantCredits(te.env.DB, p);
    const b = await grantCredits(te.env.DB, p);
    expect(a.granted).toBe(true);
    expect(b.granted).toBe(false);
    expect(b.balanceMicro).toBe(creditsToMicro(25));
    expect((await grantCredits(te.env.DB, { ...p, sourceRef: 'cs:zero', credits: 0 })).granted).toBe(false);
    expect((await grantCredits(te.env.DB, { ...p, sourceRef: 'cs:neg', credits: -5 })).granted).toBe(false);
    expect((await grantCredits(te.env.DB, { ...p, sourceRef: 'cs:nan', credits: Number.NaN })).granted).toBe(false);
    const ledger = await ledgerRows(te, user.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ delta_micro: creditsToMicro(25), reason: 'grant_topup', idempotency_key: 'grant:cs:dup', balance_after_micro: creditsToMicro(25) });
  });

  it('drains the soonest-expiring subscription grants first, then later ones, then perpetual top-up (FEFO)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'fefo2@example.com');
    const t = Date.now();
    const g = (ref: string, credits: number, expiresAt: number | null, kind: 'subscription' | 'topup' = 'subscription') =>
      grantCredits(te.env.DB, { userId: user.id, kind, sourceRef: ref, credits, startsAt: t - 1000, expiresAt });
    await g('late', 10, t + 20 * DAY_MS);
    await g('perp', 10, null, 'topup');
    await g('soon', 10, t + 1 * DAY_MS);
    await g('mid', 10, t + 5 * DAY_MS);

    // ~25 credits of output tokens (1 flash output token = 3.6 micro-credits)
    const synthetic = usage(user.id, { input_tokens: 0, output_tokens: Math.round(25_000 / 3.6), cached_input_tokens: 0 });
    const charge = chargeOf(synthetic);
    const res = await settleAiUsageCredits(te.env, synthetic);
    expect(res.chargedMicro).toBe(charge);

    const remaining = Object.fromEntries(
      (await rows<{ source_ref: string; remaining_micro: number }>(te, 'SELECT source_ref, remaining_micro FROM credit_grants WHERE user_id = ?1', user.id)).map((r) => [r.source_ref, r.remaining_micro]),
    );
    // soon (10) fully drained, mid (10) fully drained, late loses the remainder, perpetual untouched
    expect(remaining.soon).toBe(0);
    expect(remaining.mid).toBe(0);
    expect(remaining.perp).toBe(creditsToMicro(10));
    expect(remaining.late).toBe(creditsToMicro(30) - charge);
    expect(remaining.late + remaining.perp).toBe((await getCreditBalance(te.env.DB, user.id)).totalMicro);
  });

  it('ignores future-dated, revoked and expired grants for both balance and deduction', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'windows@example.com');
    const t = Date.now();
    await grantCredits(te.env.DB, { userId: user.id, kind: 'subscription', sourceRef: 'future', credits: 100, startsAt: t + HOUR, expiresAt: t + DAY_MS });
    await grantCredits(te.env.DB, { userId: user.id, kind: 'subscription', sourceRef: 'expired', credits: 100, startsAt: t - 2 * DAY_MS, expiresAt: t - HOUR });
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'revoked', credits: 100, startsAt: t - HOUR, expiresAt: null });
    await te.env.DB.prepare("UPDATE credit_grants SET revoked_at = ?1 WHERE source_ref = 'revoked'").bind(t).run();
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(0);

    const r = await settleAiUsageCredits(te.env, usage(user.id));
    expect(r.chargedMicro).toBe(0); // nothing eligible to deduct
    const all = await rows<{ source_ref: string; remaining_micro: number }>(te, 'SELECT source_ref, remaining_micro FROM credit_grants WHERE user_id = ?1', user.id);
    for (const g of all) expect(g.remaining_micro).toBe(creditsToMicro(100));
    // Balance at a future instant sees the future grant and no longer sees expiring ones.
    expect((await getCreditBalance(te.env.DB, user.id, t + 2 * HOUR)).totalMicro).toBe(creditsToMicro(100));
  });

  it('never drives a balance negative: charge beyond balance is clamped and the ledger records the ACTUAL deduction', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'clamp@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'tiny', credits: 1, expiresAt: null });
    const big = usage(user.id, { input_tokens: 2_000_000, output_tokens: 1_000_000 });
    const res = await settleAiUsageCredits(te.env, big);
    expect(res.chargedMicro).toBe(creditsToMicro(1));
    expect(res.chargedMicro).toBeLessThan(chargeOf(big));
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(bal.totalMicro).toBe(0);
    const charge = (await ledgerRows(te, user.id)).find((l) => l.reason === 'ai_charge')!;
    expect(charge.delta_micro).toBe(-creditsToMicro(1));
    expect(charge.balance_after_micro).toBe(0);
  });

  it('ledger invariant: after many grants/charges/refunds, sum(ledger.delta) === remaining balance and every balance_after is non-negative', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'inv@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'subscription', sourceRef: 'inv:sub', paymentIntentId: 'pi_inv_sub', credits: 120, startsAt: Date.now() - 1000, expiresAt: Date.now() + 10 * DAY_MS });
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'inv:top', paymentIntentId: 'pi_inv_top', credits: 300, expiresAt: null });
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 40; i++) {
      await settleAiUsageCredits(te.env, usage(user.id, { input_tokens: Math.floor(rnd() * 200_000), output_tokens: Math.floor(rnd() * 60_000) }));
      if (i === 20) await revokeGrantsForPayment(te.env.DB, { paymentIntentId: 'pi_inv_top', clawbackKey: 'refund:ch_inv' });
    }
    const ledger = await ledgerRows(te, user.id);
    const sum = ledger.reduce((n, l) => n + l.delta_micro, 0);
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(sum).toBe(bal.totalMicro);
    expect(bal.totalMicro).toBeGreaterThanOrEqual(0);
    for (const l of ledger) expect(l.balance_after_micro).toBeGreaterThanOrEqual(0);
    expect(new Set(ledger.map((l) => l.idempotency_key)).size).toBe(ledger.length);
  });

  it('is concurrency-safe for realistic parallelism: 3 parallel distinct settlements deduct exactly the sum; one usage id settled 6x in parallel charges once', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'race@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'subscription', sourceRef: 'race:sub', credits: 400, startsAt: Date.now() - 1000, expiresAt: Date.now() + 5 * DAY_MS });
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'race:top', credits: 400, expiresAt: null });
    const start = (await getCreditBalance(te.env.DB, user.id)).totalMicro;

    const distinct = Array.from({ length: 3 }, (_, i) => usage(user.id, { input_tokens: 20_000 + i * 1000, output_tokens: 3000 }));
    const results = await Promise.all(distinct.map((r) => settleAiUsageCredits(te.env, r)));
    const expected = distinct.reduce((n, r) => n + chargeOf(r), 0);
    expect(results.reduce((n, r) => n + r.chargedMicro, 0)).toBe(expected);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(start - expected);

    const same = usage(user.id);
    const dupResults = await Promise.all(Array.from({ length: 6 }, () => settleAiUsageCredits(te.env, same)));
    expect(dupResults.filter((r) => r.chargedMicro > 0)).toHaveLength(1);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(start - expected - chargeOf(same));
    expect(await rows(te, 'SELECT 1 FROM credit_ledger WHERE idempotency_key = ?1', `ai:${same.id}`)).toHaveLength(1);
  });

  it('12 simultaneous settlements for one user collect 100% of owed micro-credits in FEFO order (M1 fix)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'race12@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'subscription', sourceRef: 'race12:sub', credits: 400, startsAt: Date.now() - 1000, expiresAt: Date.now() + 5 * DAY_MS });
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'race12:top', credits: 400, expiresAt: null });
    const start = (await getCreditBalance(te.env.DB, user.id)).totalMicro;
    const distinct = Array.from({ length: 12 }, (_, i) => usage(user.id, { input_tokens: 20_000 + i * 1000, output_tokens: 3000 }));
    const results = await Promise.all(distinct.map((r) => settleAiUsageCredits(te.env, r)));
    const expected = distinct.reduce((n, r) => n + chargeOf(r), 0);
    expect(results.reduce((n, r) => n + r.chargedMicro, 0)).toBe(expected);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(start - expected);
    // Subscription bucket (400 Cr) must be fully drained before touching the perpetual top-up (400 Cr).
    const subLeft = (await rows<{ remaining_micro: number }>(te, "SELECT remaining_micro FROM credit_grants WHERE source_ref = 'race12:sub'"))[0]!.remaining_micro;
    expect(subLeft).toBe(0);
  });

  it('mode matrix: off = no-op; shadow = ledger only, grants untouched; enforce+bypass = free; no user / unknown user / index_embedding / started = free', async () => {
    const teOff = makeEnv({ BILLING_MODE: 'off' });
    const teShadow = makeEnv({ BILLING_MODE: 'shadow' });
    const teEnforce = makeEnv({ BILLING_MODE: 'enforce', BILLING_BYPASS_EMAILS: 'vip@example.com' });
    const { user } = await seedUser(teEnforce, 'plain@example.com');
    const { user: vip } = await seedUser(teEnforce, 'vip@example.com');
    await grantCredits(teEnforce.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'm:1', credits: 100, expiresAt: null });
    await grantCredits(teEnforce.env.DB, { userId: vip.id, kind: 'topup', sourceRef: 'm:2', credits: 100, expiresAt: null });

    expect((await settleAiUsageCredits(teOff.env, usage(user.id))).chargedMicro).toBe(0);
    const shadowRow = usage(user.id);
    expect((await settleAiUsageCredits(teShadow.env, shadowRow)).chargedMicro).toBe(chargeOf(shadowRow));
    expect((await getCreditBalance(teEnforce.env.DB, user.id)).totalMicro).toBe(creditsToMicro(100)); // untouched in shadow
    expect((await ledgerRows(teEnforce, user.id)).filter((l) => l.reason === 'ai_charge')[0]?.delta_micro).toBe(-chargeOf(shadowRow));

    expect((await settleAiUsageCredits(teEnforce.env, usage(vip.id))).chargedMicro).toBe(0);
    expect((await ledgerRows(teEnforce, vip.id)).filter((l) => l.reason === 'ai_charge')).toHaveLength(0);
    expect((await settleAiUsageCredits(teEnforce.env, usage(null))).chargedMicro).toBe(0);
    expect((await settleAiUsageCredits(teEnforce.env, usage('ghost-user'))).chargedMicro).toBe(0);
    expect((await settleAiUsageCredits(teEnforce.env, usage(user.id, { feature: 'index_embedding' }))).chargedMicro).toBe(0);
    expect((await settleAiUsageCredits(teEnforce.env, usage(user.id, { status: 'started' }))).chargedMicro).toBe(0);
    expect((await settleAiUsageCredits(teEnforce.env, usage(user.id, { input_tokens: null, output_tokens: null }))).chargedMicro).toBe(0);
    expect((await getCreditBalance(teEnforce.env.DB, user.id)).totalMicro).toBe(creditsToMicro(100));
  });

  it('CHARACTERIZATION: shadow mode ALSO records charges for bypass accounts (only enforce skips bypass)', async () => {
    const te = makeEnv({ BILLING_MODE: 'shadow', BILLING_BYPASS_EMAILS: 'vip2@example.com' });
    const { user } = await seedUser(te, 'vip2@example.com');
    const row = usage(user.id);
    expect((await settleAiUsageCredits(te.env, row)).chargedMicro).toBe(chargeOf(row));
  });

  it('startAiCall -> finish settles via the real pipeline; a call that failed with no usage is free; finish twice charges once', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'pipeline@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'pl:1', credits: 500, expiresAt: null });
    const ctx = { operationId: 'op-pipe', userId: user.id, bookId: null, feature: 'ask' as const, provider: 'deepseek' as const, model: 'deepseek-chat' };

    const ok = await startAiCall(te.env, ctx);
    ok.http(200);
    ok.observe({ model: 'deepseek-flash', usage: { prompt_tokens: 10_000, completion_tokens: 1_000, prompt_cache_hit_tokens: 0 } });
    await Promise.all([ok.finish({ status: 'succeeded' }), ok.finish({ status: 'succeeded' })]);
    const afterOk = (await getCreditBalance(te.env.DB, user.id)).totalMicro;
    expect(afterOk).toBe(creditsToMicro(500) - peakUsdToMicro((10_000 * 0.3 + 1_000 * 1.2) / 1e6));

    const failed = await startAiCall(te.env, { ...ctx, operationId: 'op-fail' });
    failed.http(503);
    await failed.finish({ status: 'failed', errorCode: 'provider_down' });
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(afterOk);
    expect((await ledgerRows(te, user.id)).filter((l) => l.reason === 'ai_charge')).toHaveLength(1);
  });

  it('CHARACTERIZATION (Medium risk): when the ai_usage D1 update fails permanently the call is saved to R2 recovery but NEVER settled to credits', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'recovery@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'rec:1', credits: 100, expiresAt: null });
    const real = te.env.DB;
    const flaky = new Proxy(real, {
      get(target, key) {
        if (key === 'prepare') {
          return (sql: string) => {
            if (/^\s*UPDATE ai_usage/i.test(sql)) throw new Error('D1 unavailable');
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const call = await startAiCall({ ...te.env, DB: flaky } as never, { operationId: 'op-rec', userId: user.id, bookId: null, feature: 'ask', provider: 'deepseek', model: 'deepseek-chat' });
    call.observe({ model: 'deepseek-flash', usage: { prompt_tokens: 50_000, completion_tokens: 5_000 } });
    await call.finish({ status: 'succeeded' });
    expect(await te.env.BOOKS.head(`ai-usage-recovery/${call.id}.json`)).not.toBeNull();
    // No consumer settles recovery objects: usage the provider billed us for is never charged to the user.
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(100));
    expect((await ledgerRows(te, user.id)).filter((l) => l.reason === 'ai_charge')).toHaveLength(0);
  });

  it('a settlement that crashes or stalls before settling can be safely retried without losing the charge (M2 fix)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'crash@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'crash:1', credits: 100, expiresAt: null });
    const real = te.env.DB;
    const crashing = new Proxy(real, {
      get(target, key) {
        if (key === 'prepare') {
          return (sql: string) => {
            if (/UPDATE credit_grants/i.test(sql)) throw new Error('isolate evicted');
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, key, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const row = usage(user.id);
    await expect(settleAiUsageCredits({ ...te.env, DB: crashing } as never, row)).rejects.toThrow('isolate evicted');
    // Immediate retry succeeds cleanly.
    const retry = await settleAiUsageCredits(te.env, row);
    expect(retry.chargedMicro).toBe(chargeOf(row));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(100) - chargeOf(row));

    // Also test hard eviction: an unsettled claim (settled_at IS NULL) older than 60s is reclaimable.
    const staleRow = usage(user.id);
    await te.env.DB.prepare(
      `INSERT INTO credit_ledger (id, user_id, delta_micro, reason, idempotency_key, ai_usage_id, operation_id, feature, peak_cost_usd, balance_after_micro, settled_at, created_at)
       VALUES ('stale-claim', ?1, 0, 'ai_charge', ?2, ?3, ?4, 'ask', 0.01, 0, NULL, ?5)`,
    ).bind(user.id, `ai:${staleRow.id}`, staleRow.id, staleRow.operation_id, Date.now() - 120_000).run();
    const reclaimed = await settleAiUsageCredits(te.env, staleRow);
    expect(reclaimed.chargedMicro).toBe(chargeOf(staleRow));
  });
});

describe('revokeGrantsForPayment', () => {
  it('claws back only the UNSPENT remainder, is idempotent, and is isolated per user / payment', async () => {
    const te = enforceEnv();
    const a = await seedUser(te, 'a-refund@example.com');
    const b = await seedUser(te, 'b-refund@example.com');
    await grantCredits(te.env.DB, { userId: a.user.id, kind: 'topup', sourceRef: 'cs:a', paymentIntentId: 'pi_a', credits: 100, expiresAt: null });
    await grantCredits(te.env.DB, { userId: b.user.id, kind: 'topup', sourceRef: 'cs:b', paymentIntentId: 'pi_b', credits: 100, expiresAt: null });
    const spend = usage(a.user.id, { input_tokens: 20_000, output_tokens: 2_000 });
    await settleAiUsageCredits(te.env, spend);
    const left = creditsToMicro(100) - chargeOf(spend);

    const first = await revokeGrantsForPayment(te.env.DB, { paymentIntentId: 'pi_a', sourceRef: 'cs:a', clawbackKey: 'refund:ch_a' });
    expect(first.revokedMicro).toBe(left);
    const again = await revokeGrantsForPayment(te.env.DB, { paymentIntentId: 'pi_a', clawbackKey: 'refund:ch_a' });
    expect(again.revokedMicro).toBe(0);
    expect((await getCreditBalance(te.env.DB, a.user.id)).totalMicro).toBe(0);
    expect((await getCreditBalance(te.env.DB, b.user.id)).totalMicro).toBe(creditsToMicro(100)); // other user untouched
    expect((await revokeGrantsForPayment(te.env.DB, { clawbackKey: 'x' })).revokedMicro).toBe(0); // no identifiers -> no-op
    expect((await revokeGrantsForPayment(te.env.DB, { paymentIntentId: 'pi_unknown', clawbackKey: 'x' })).revokedMicro).toBe(0);
    const claw = (await ledgerRows(te, a.user.id)).filter((l) => l.reason === 'refund_clawback');
    expect(claw).toHaveLength(1);
    expect(claw[0].delta_micro).toBe(-left);
  });

  it('a fully-spent grant is revoked without a zero-value clawback ledger row (no phantom debt)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'spent@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'cs:spent', paymentIntentId: 'pi_spent', credits: 1, expiresAt: null });
    await settleAiUsageCredits(te.env, usage(user.id, { input_tokens: 2_000_000, output_tokens: 1_000_000 }));
    const r = await revokeGrantsForPayment(te.env.DB, { paymentIntentId: 'pi_spent', clawbackKey: 'refund:spent' });
    expect(r.revokedMicro).toBe(0);
    expect((await ledgerRows(te, user.id)).filter((l) => l.reason === 'refund_clawback')).toHaveLength(0);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(0);
  });
});

describe('requireCredits admission', () => {
  it('passes at exactly the threshold, fails one micro-credit below with a structured 402', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'edge@example.com');
    const need = FEATURE_ADMISSION_CREDITS.mindmap;
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'edge:1', credits: need - 0.001, expiresAt: null });
    const err = await requireCredits(te.env, user, 'mindmap').catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(402);
    expect(err.code).toBe('insufficient_credits');
    expect(err.extra).toMatchObject({ feature: 'mindmap', requiredCredits: need });
    expect(err.extra.availableCredits).toBeCloseTo(need - 0.001, 6);
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'edge:2', credits: 0.001, expiresAt: null });
    await expect(requireCredits(te.env, user, 'mindmap')).resolves.toBeUndefined();
  });

  it('every billable feature is gated at its own threshold; minCredits override and email lookup both work', async () => {
    const te = enforceEnv({ BILLING_BYPASS_EMAILS: 'bp@example.com' });
    const { user } = await seedUser(te, 'gate@example.com');
    const { user: bp } = await seedUser(te, 'bp@example.com');
    for (const feature of Object.keys(FEATURE_ADMISSION_CREDITS) as BillableFeature[]) {
      await expect(requireCredits(te.env, user, feature)).rejects.toMatchObject({ status: 402, code: 'insufficient_credits' });
      await expect(requireCredits(te.env, { id: bp.id }, feature)).resolves.toBeUndefined(); // bypass resolved via DB lookup
    }
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'gate:1', credits: 0.002, expiresAt: null });
    await expect(requireCredits(te.env, { id: user.id }, 'booklist', { minCredits: 0.001 })).resolves.toBeUndefined();
    await expect(requireCredits(te.env, { id: user.id }, 'booklist')).rejects.toMatchObject({ status: 402 });
  });

  it('off and shadow never block, even at zero balance', async () => {
    for (const mode of ['off', 'shadow']) {
      const te = makeEnv({ BILLING_MODE: mode });
      const { user } = await seedUser(te, `${mode}-gate@example.com`);
      for (const feature of Object.keys(FEATURE_ADMISSION_CREDITS) as BillableFeature[]) {
        await expect(requireCredits(te.env, user, feature)).resolves.toBeUndefined();
      }
    }
  });
});

describe('prepaid pass stacking', () => {
  it('stacks a second pass behind the first, is idempotent per checkout session, and restarts from now after expiry', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'pass@example.com');
    const p1 = await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_monthly', checkoutSessionId: 'cs_p1', paymentIntentId: 'pi_p1' });
    expect(p1.granted).toBe(true);
    expect(p1.periodEnd - p1.periodStart).toBe(31 * DAY_MS);

    const p1Again = await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_monthly', checkoutSessionId: 'cs_p1' });
    expect(p1Again).toMatchObject({ granted: false, periodStart: p1.periodStart, periodEnd: p1.periodEnd });

    const p2 = await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_quarterly', checkoutSessionId: 'cs_p2' });
    expect(p2.periodStart).toBe(p1.periodEnd);
    expect(p2.periodEnd).toBe(p1.periodEnd + 92 * DAY_MS);
    const bal = await getCreditBalance(te.env.DB, user.id);
    expect(bal.subscriptionMicro).toBe(creditsToMicro(3200 + 9600));
    expect(bal.nextExpiryAt).toBe(p1.periodEnd);

    // expire everything in the past -> a new pass starts "now"
    await te.env.DB.prepare('UPDATE subscriptions SET current_period_end = current_period_end - ?1, current_period_start = current_period_start - ?1').bind(200 * DAY_MS).run();
    const before = Date.now();
    const p3 = await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_annual', checkoutSessionId: 'cs_p3' });
    expect(p3.periodStart).toBeGreaterThanOrEqual(before);
    expect(p3.periodEnd - p3.periodStart).toBe(366 * DAY_MS);
  });

  it('stacks behind an active Stripe subscription and marks prepaid passes as non-renewing', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'stack-sub@example.com');
    const end = Date.now() + 10 * DAY_MS;
    await te.env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, plan_code, billing_mode, stripe_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES ('s1', ?1, 'sub_monthly', 'stripe_subscription', 'sub_x', 'active', ?2, ?3, 0, ?2, ?2)`,
    ).bind(user.id, Date.now() - 21 * DAY_MS, end).run();
    const pass = await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_monthly', checkoutSessionId: 'cs_after_sub' });
    expect(pass.periodStart).toBe(end);
    const row = await te.env.DB.prepare("SELECT cancel_at_period_end, billing_mode FROM subscriptions WHERE stripe_checkout_session_id = 'cs_after_sub'").first<{ cancel_at_period_end: number; billing_mode: string }>();
    expect(row).toEqual({ cancel_at_period_end: 1, billing_mode: 'prepaid_pass' });
  });
});

describe('listBillingLedger', () => {
  it('is per-user, hides zero-delta claim rows, orders newest-first and caps the page size', async () => {
    const te = enforceEnv();
    const a = await seedUser(te, 'la@example.com');
    const b = await seedUser(te, 'lb@example.com');
    for (let i = 0; i < 5; i++) await grantCredits(te.env.DB, { userId: a.user.id, kind: 'topup', sourceRef: `la:${i}`, credits: 10 + i, expiresAt: null });
    await grantCredits(te.env.DB, { userId: b.user.id, kind: 'topup', sourceRef: 'lb:1', credits: 7, expiresAt: null });
    await te.env.DB.prepare("INSERT INTO credit_ledger (id, user_id, delta_micro, reason, idempotency_key, balance_after_micro, created_at) VALUES ('zero', ?1, 0, 'ai_charge', 'ai:zero', 0, ?2)").bind(a.user.id, Date.now()).run();
    const page = await listBillingLedger(te.env.DB, a.user.id, { limit: 1000 });
    expect(page.items).toHaveLength(5);
    expect(page.items.every((i) => i.deltaCredits > 0)).toBe(true);
    expect(page.nextBefore).toBeNull();
    const small = await listBillingLedger(te.env.DB, a.user.id, { limit: 2 });
    expect(small.items).toHaveLength(2);
    expect(small.nextBefore).not.toBeNull();
    expect((await listBillingLedger(te.env.DB, b.user.id)).items).toHaveLength(1);
  });

  it('compound cursor pagination visits every ledger row sharing a created_at millisecond without skipping (M6 fix)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'paging@example.com');
    const t = Date.now();
    for (const id of ['r1', 'r2', 'r3']) {
      await te.env.DB.prepare("INSERT INTO credit_ledger (id, user_id, delta_micro, reason, idempotency_key, balance_after_micro, settled_at, created_at) VALUES (?1, ?2, 1000, 'grant_topup', ?3, 1000, ?4, ?4)")
        .bind(id, user.id, `k:${id}`, t).run();
    }
    const p1 = await listBillingLedger(te.env.DB, user.id, { limit: 2 });
    expect(p1.items).toHaveLength(2);
    const p2 = await listBillingLedger(te.env.DB, user.id, { limit: 2, before: p1.nextBefore! });
    const seen = new Set([...p1.items, ...p2.items].map((i) => i.id));
    expect(seen.size).toBe(3);
    expect(p2.nextBefore).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Billing status, shelf limits, lazy embedding
// ---------------------------------------------------------------------------------------------------------------
describe('billing status', () => {
  it('reports expired subscriptions as "expired" / free even when the row still says active', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'stale@example.com');
    await te.env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, plan_code, billing_mode, stripe_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES ('stale1', ?1, 'sub_monthly', 'stripe_subscription', 'sub_stale', 'active', ?2, ?3, 0, ?2, ?2)`,
    ).bind(user.id, Date.now() - 40 * DAY_MS, Date.now() - 9 * DAY_MS).run();
    const st = await getBillingStatus(te.env, user);
    expect(st.plan).toBe('free');
    expect(st.subscription?.status).toBe('expired');
    expect(st.limits.maxBooks).toBe(SHELF_LIMITS.free.maxBooks);
  });

  it('hasCustomerPortal requires Stripe key + customer + a recurring Stripe subscription (not a prepaid pass)', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'portal-flag@example.com');
    await te.env.DB.prepare("INSERT INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, 'cus_flag', ?2)").bind(user.id, Date.now()).run();
    await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_monthly', checkoutSessionId: 'cs_flag' });
    expect((await getBillingStatus(te.env, user)).hasCustomerPortal).toBe(false);
    await te.env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, plan_code, billing_mode, stripe_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES ('rec1', ?1, 'sub_monthly', 'stripe_subscription', 'sub_flag', 'active', ?2, ?3, 0, ?2, ?2)`,
    ).bind(user.id, Date.now(), Date.now() + DAY_MS).run();
    expect((await getBillingStatus(te.env, user)).hasCustomerPortal).toBe(true);
    expect((await getBillingStatus({ ...te.env, STRIPE_SECRET_KEY: '' } as never, user)).hasCustomerPortal).toBe(false);
  });

  it('walletEnabled is false only for the literal "false"; off mode always reports pro and canUseAi', async () => {
    const te = makeEnv({ BILLING_MODE: 'off', STRIPE_WALLET_ENABLED: 'false' });
    const { user } = await seedUser(te, 'walletflag@example.com');
    const off = await getBillingStatus(te.env, user);
    expect(off).toMatchObject({ walletEnabled: false, plan: 'pro', canUseAi: true, stripeConfigured: false });
    expect((await getBillingStatus({ ...te.env, STRIPE_WALLET_ENABLED: 'FALSE' } as never, user)).walletEnabled).toBe(true);
    expect((await getBillingStatus({ ...te.env, STRIPE_WALLET_ENABLED: undefined } as never, user)).walletEnabled).toBe(true);
  });

  it('shadow mode never locks AI, even though the status payload shows the free shelf limits', async () => {
    const te = makeEnv({ BILLING_MODE: 'shadow' });
    const { user } = await seedUser(te, 'shadowst@example.com');
    const st = await getBillingStatus(te.env, user);
    expect(st).toMatchObject({ mode: 'shadow', canUseAi: true, plan: 'free' });
  });
});

describe('shelf quota (free vs pro) and lazy embedding', () => {
  it('free: 100 MB boundary is inclusive (used+incoming == max passes, +1 byte fails) and the error carries usage details', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'storage@example.com');
    await insertBooks(te, user.id, 1, 40 * 1024 * 1024);
    const max = SHELF_LIMITS.free.maxStorageBytes;
    await expect(assertShelfQuota(te.env, user, max - 40 * 1024 * 1024)).resolves.toBeUndefined();
    const err = await assertShelfQuota(te.env, user, max - 40 * 1024 * 1024 + 1).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'storage_limit_reached' });
    expect(err.extra).toMatchObject({ plan: 'free', usedBooks: 1, maxBooks: 3, usedStorageBytes: 40 * 1024 * 1024, maxStorageBytes: max });
  });

  it('pro: 200-book cap and 5 GB cap are enforced, rows in "deleting" state do not count', async () => {
    const te = enforceEnv();
    const { user } = await seedUser(te, 'pro-cap@example.com');
    await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_annual', checkoutSessionId: 'cs_cap' });
    await insertBooks(te, user.id, 199, 10);
    await expect(assertShelfQuota(te.env, user, 10)).resolves.toBeUndefined(); // 200th book fits
    await insertBooks(te, user.id, 1, 10);
    const err = await assertShelfQuota(te.env, user, 10).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'book_limit_reached' });
    expect(err.extra).toMatchObject({ plan: 'pro', usedBooks: 200, maxBooks: 200 });
    await insertBooks(te, user.id, 5, 10, 'deleting');
    expect((await assertShelfQuota(te.env, user, 10).catch((e) => e)).extra.usedBooks).toBe(200);

    await te.env.DB.prepare('DELETE FROM books WHERE user_id = ?1').bind(user.id).run();
    await insertBooks(te, user.id, 1, SHELF_LIMITS.pro.maxStorageBytes - 5);
    await expect(assertShelfQuota(te.env, user, 5)).resolves.toBeUndefined();
    await expect(assertShelfQuota(te.env, user, 6)).rejects.toMatchObject({ status: 403, code: 'storage_limit_reached' });
  });

  it('off / shadow never enforce shelf limits; bypass accounts skip every limit', async () => {
    for (const mode of ['off', 'shadow']) {
      const te = makeEnv({ BILLING_MODE: mode });
      const { user } = await seedUser(te, `${mode}-shelf@example.com`);
      await insertBooks(te, user.id, 10, 1000);
      await expect(assertShelfQuota(te.env, user, SHELF_LIMITS.pro.maxStorageBytes * 2)).resolves.toBeUndefined();
    }
    const te = enforceEnv({ BILLING_BYPASS_EMAILS: 'vip-shelf@example.com' });
    const { user } = await seedUser(te, 'vip-shelf@example.com');
    await insertBooks(te, user.id, 5, 1000);
    // CHARACTERIZATION (Low): bypass skips even the Pro caps although /status advertises Pro limits.
    await expect(assertShelfQuota(te.env, user, SHELF_LIMITS.pro.maxStorageBytes * 2)).resolves.toBeUndefined();
    expect((await getBillingStatus(te.env, user)).limits.maxStorageBytes).toBe(SHELF_LIMITS.pro.maxStorageBytes);
  });

  it('expired Pro user with >3 books keeps read access, is blocked from new uploads until back under the free cap', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'lapsed@example.com');
    await insertBooks(te, user.id, 5, 1000);
    const list = (await (await client.fetch('/api/books')).json()) as { books?: unknown[] } | unknown[];
    const count = Array.isArray(list) ? list.length : list.books?.length;
    expect(count).toBe(5);

    let res = await uploadBook(client, 'Blocked 1');
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('book_limit_reached');

    await te.env.DB.prepare("DELETE FROM books WHERE id IN (SELECT id FROM books WHERE user_id = ?1 LIMIT 2)").bind(user.id).run(); // 3 left
    expect((await uploadBook(client, 'Blocked 2')).status).toBe(403);
    await te.env.DB.prepare("DELETE FROM books WHERE id IN (SELECT id FROM books WHERE user_id = ?1 LIMIT 1)").bind(user.id).run(); // 2 left
    res = await uploadBook(client, 'Allowed');
    expect(res.status).toBe(202);
  });

  it('parallel uploads cannot bypass the shelf cap (atomic quota insert, M7 fix)', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'upload-race@example.com');
    await uploadBook(client, 'seed-a');
    await uploadBook(client, 'seed-b');
    const results = await Promise.all(['c', 'd', 'e', 'f'].map((t) => uploadBook(client, t)));
    const accepted = results.filter((r) => r.status === 202).length;
    const rejected = results.filter((r) => r.status === 403).length;
    const total = (await te.env.DB.prepare('SELECT COUNT(*) AS n FROM books').first<{ n: number }>())!.n;
    expect(accepted).toBe(1);
    expect(rejected).toBe(3);
    expect(total).toBe(SHELF_LIMITS.free.maxBooks);
  });

  it('CHARACTERIZATION: a top-up-only user (no subscription) keeps FREE shelf limits but DOES get embeddings', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'topup-only@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'to:1', credits: 50, expiresAt: null });
    expect(await canEmbedBooks(te.env, user.id)).toBe(true);
    const st = (await (await client.fetch('/api/billing/status')).json()) as { plan: string; limits: { maxBooks: number } };
    expect(st).toMatchObject({ plan: 'free', limits: { maxBooks: 3 } });
    const up = await uploadBook(client, 'Topup Book');
    const { book } = (await up.json()) as { book: { id: string } };
    const s = (await (await client.fetch(`/api/books/${book.id}/status`)).json()) as { status: string; chunkCount: number; indexedChunks: number };
    expect(s.indexedChunks).toBe(s.chunkCount);
    expect(s.chunkCount).toBeGreaterThan(0);
  });

  it('canEmbedBooks: off/shadow always true; enforce true for active sub, positive credits or bypass; false otherwise', async () => {
    const teOff = makeEnv({ BILLING_MODE: 'off' });
    expect(await canEmbedBooks(teOff.env, 'anyone')).toBe(true);
    const te = enforceEnv({ BILLING_BYPASS_EMAILS: 'vip-embed@example.com' });
    const free = await seedUser(te, 'free-embed@example.com');
    const vip = await seedUser(te, 'vip-embed@example.com');
    const sub = await seedUser(te, 'sub-embed@example.com');
    expect(await canEmbedBooks(te.env, free.user.id)).toBe(false);
    expect(await canEmbedBooks(te.env, vip.user.id)).toBe(true);
    await activatePrepaidPass(te.env.DB, { userId: sub.user.id, planCode: 'sub_monthly', checkoutSessionId: 'cs_embed' });
    expect(await canEmbedBooks(te.env, sub.user.id)).toBe(true);
    expect(await canEmbedBooks(te.env, 'ghost')).toBe(false);
  });

  it('free-tier reindex stays in the zero-token lane: ready, 0 indexed chunks, no embedding AI calls', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'reindex-free@example.com');
    const { book } = (await (await uploadBook(client, 'Reindex Me')).json()) as { book: { id: string } };
    const r = await client.fetch(`/api/books/${book.id}/reindex`, { method: 'POST' });
    expect(r.status).toBe(202);
    const s = (await (await client.fetch(`/api/books/${book.id}/status`)).json()) as { status: string; chunkCount: number; indexedChunks: number };
    expect(s).toMatchObject({ status: 'ready', indexedChunks: 0 });
    expect(s.chunkCount).toBeGreaterThan(0);
    const n = await te.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ?1").bind(user.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect(te.vectorize.store.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Gated routes: cached outputs stay free, uncached are locked, modes behave
// ---------------------------------------------------------------------------------------------------------------
describe('route gating by mode', () => {
  async function bookFor(client: Client) {
    const { book } = (await (await uploadBook(client, 'Gate Book')).json()) as { book: { id: string } };
    return book.id;
  }

  it('enforce + zero credits: cached mind map and chat history remain readable; uncached/failed-retry generation is 402; GET never 402s', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'cached@example.com');
    const bookId = await bookFor(client);
    const cached = { tree: { id: 'root', label: 'Root', children: [] }, title: 'Saved', model: 'm', generatedAt: 1, operationId: 'op-cached' };
    await te.env.DB.prepare("INSERT INTO mindmaps (user_id, book_id, target, operation_id, status, started_at, result) VALUES (?1, ?2, 'text/ch1.xhtml', 'op-cached', 'ready', ?3, ?4)")
      .bind(user.id, bookId, Date.now(), JSON.stringify(cached)).run();
    await te.env.DB.prepare("INSERT INTO mindmaps (user_id, book_id, target, operation_id, status, started_at) VALUES (?1, ?2, 'text/ch2.xhtml', 'op-failed', 'failed', ?3)")
      .bind(user.id, bookId, Date.now() - HOUR).run();

    const mocked = mockFetch({});
    restoreFetch = mocked.restore;

    const get = await client.fetch(`/api/books/${bookId}/mindmap?target=${encodeURIComponent('text/ch1.xhtml')}`);
    expect(get.status).toBe(200);
    expect(((await get.json()) as { status: string; cached?: boolean })).toMatchObject({ status: 'ready', cached: true });

    const postCached = await client.fetch(`/api/books/${bookId}/mindmap`, { method: 'POST', json: { target: 'text/ch1.xhtml' } });
    expect(postCached.status).toBe(200); // cache hit is free even with 0 credits
    expect(((await postCached.json()) as { status: string }).status).toBe('ready');

    const getMissing = await client.fetch(`/api/books/${bookId}/mindmap?target=${encodeURIComponent('text/never.xhtml')}`);
    expect(getMissing.status).toBe(200);
    expect(((await getMissing.json()) as { status: string }).status).toBe('missing');

    const postFailedNoRetry = await client.fetch(`/api/books/${bookId}/mindmap`, { method: 'POST', json: { target: 'text/ch2.xhtml' } });
    expect(postFailedNoRetry.status).toBe(200); // returns the failed state without spending anything
    const postRetry = await client.fetch(`/api/books/${bookId}/mindmap`, { method: 'POST', json: { target: 'text/ch2.xhtml', retry: true } });
    expect(postRetry.status).toBe(402);
    const body = (await postRetry.json()) as { error: { code: string; feature: string; requiredCredits: number; availableCredits: number } };
    expect(body.error).toMatchObject({ code: 'insufficient_credits', feature: 'mindmap', requiredCredits: FEATURE_ADMISSION_CREDITS.mindmap, availableCredits: 0 });
    const postNew = await client.fetch(`/api/books/${bookId}/mindmap`, { method: 'POST', json: { target: 'text/new.xhtml' } });
    expect(postNew.status).toBe(402);

    const chat = await client.fetch(`/api/books/${bookId}/chat`);
    expect(chat.status).toBe(200);
    for (const path of ['slides', 'booklist']) {
      const r = await client.fetch(`/api/books/${bookId}/${path}?target=text/ch1.xhtml`);
      expect(r.status, path).not.toBe(402);
    }
    expect(mocked.calls).toHaveLength(0); // zero upstream calls
  });

  it('402 body is the exact envelope the web client relies on (code, message, feature, availableCredits, requiredCredits)', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'envelope@example.com');
    const bookId = await bookFor(client);
    const res = await client.fetch('/api/ask', { method: 'POST', json: { bookId, question: 'hi' } });
    expect(res.status).toBe(402);
    const { error } = (await res.json()) as { error: Record<string, unknown> };
    expect(Object.keys(error).sort()).toEqual(['availableCredits', 'code', 'feature', 'message', 'requiredCredits']);
    expect(error).toMatchObject({ code: 'insufficient_credits', feature: 'ask', availableCredits: 0, requiredCredits: FEATURE_ADMISSION_CREDITS.ask });
  });

  it('shadow and off modes never return 402 from any gated endpoint at zero balance', async () => {
    for (const mode of ['shadow', 'off']) {
      const te = makeEnv({ BILLING_MODE: mode, BOOKLIST_ENABLED: 'true', INDEX_QUEUE: { async send() {}, async sendBatch() {} } });
      const { client } = await seedUser(te, `${mode}-route@example.com`);
      const bookId = await bookFor(client);
      const mocked = mockFetch({ 'https://llm.test': () => new Response('{}', { status: 500 }) });
      restoreFetch = mocked.restore;
      for (const [path, json] of [
        ['mindmap', { target: 'text/ch1.xhtml' }],
        ['slides', { target: 'text/ch1.xhtml' }],
        ['booklist', {}],
        ['text-atlas', { text: 'The armies marched toward Luoyang.', confirmed: true }],
      ] as const) {
        const r = await client.fetch(`/api/books/${bookId}/${path}`, { method: 'POST', json });
        expect(r.status, `${mode}:${path}`).not.toBe(402);
      }
      const ask = await client.fetch('/api/ask', { method: 'POST', json: { bookId, question: 'hello' } });
      expect(ask.status, `${mode}:ask`).not.toBe(402);
      restoreFetch();
      restoreFetch = undefined;
    }
  });

  it('a user with credits passes admission for gated endpoints (402 is not sticky)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'funded@example.com');
    const bookId = await bookFor(client);
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'funded:1', credits: 500, expiresAt: null });
    const mocked = mockFetch({ 'https://llm.test': () => new Response('{}', { status: 500 }) });
    restoreFetch = mocked.restore;
    const r = await client.fetch(`/api/books/${bookId}/mindmap`, { method: 'POST', json: { target: 'text/ch1.xhtml' } });
    expect(r.status).not.toBe(402);
    const ask = await client.fetch('/api/ask', { method: 'POST', json: { bookId, question: 'hello' } });
    expect(ask.status).not.toBe(402);
  });

  it('billing routes require a session; ledger/status are scoped to the caller', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    for (const [method, path] of [['GET', '/api/billing/status'], ['GET', '/api/billing/ledger'], ['POST', '/api/billing/checkout'], ['POST', '/api/billing/portal']] as const) {
      const r = await anon.fetch(path, { method, ...(method === 'POST' ? { json: {} } : {}) });
      expect(r.status, path).toBe(401);
    }
    const a = await seedUser(te, 'scope-a@example.com');
    const b = await seedUser(te, 'scope-b@example.com');
    await grantCredits(te.env.DB, { userId: a.user.id, kind: 'topup', sourceRef: 'scope:a', credits: 77, expiresAt: null });
    expect(((await (await a.client.fetch('/api/billing/status')).json()) as { credits: { total: number } }).credits.total).toBe(77);
    expect(((await (await b.client.fetch('/api/billing/status')).json()) as { credits: { total: number } }).credits.total).toBe(0);
    expect(((await (await b.client.fetch('/api/billing/ledger')).json()) as { items: unknown[] }).items).toHaveLength(0);
  });

  it('ledger endpoint sanitises limit/before query parameters', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'ledger-q@example.com');
    for (let i = 0; i < 4; i++) await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: `lq:${i}`, credits: 1 + i, expiresAt: null });
    const get = async (qs: string) => (await (await client.fetch(`/api/billing/ledger${qs}`)).json()) as { items: unknown[]; nextBefore: number | null };
    expect((await get('?limit=2')).items).toHaveLength(2);
    expect((await get('?limit=0')).items).toHaveLength(1); // clamped to 1
    expect((await get('?limit=-9')).items).toHaveLength(1);
    expect((await get('?limit=99999')).items).toHaveLength(4); // clamped to 100
    expect((await get('?limit=abc')).items).toHaveLength(4); // falls back to default 30
    expect((await get('?before=notanumber')).items).toHaveLength(4);
    expect((await get('?before=-5')).items).toHaveLength(4);
    expect((await get('?before=1')).items).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Stripe signature verification (unit)
// ---------------------------------------------------------------------------------------------------------------
describe('verifyStripeSignature', () => {
  const body = '{"id":"evt_1"}';
  const nowMs = 1_800_000_000_000;
  const ts = nowMs / 1000;
  const good = async (t = ts, secret = SECRET, payload = body) => `t=${t},v1=${await hmacHex(secret, `${t}.${payload}`)}`;

  it('accepts a correct signature and exactly the ±300 s replay window edges', async () => {
    expect(await verifyStripeSignature(SECRET, body, await good(), 300, nowMs)).toBe(true);
    expect(await verifyStripeSignature(SECRET, body, await good(ts - 300), 300, nowMs)).toBe(true);
    expect(await verifyStripeSignature(SECRET, body, await good(ts + 300), 300, nowMs)).toBe(true);
  });

  it('rejects stale/future timestamps, tampered body, wrong secret, and malformed headers', async () => {
    expect(await verifyStripeSignature(SECRET, body, await good(ts - 301), 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, await good(ts + 301), 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body + ' ', await good(), 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, await good(ts, 'other-test-secret'), 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, undefined, 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, '', 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature('', body, await good(), 300, nowMs)).toBe(false);
    for (const h of ['garbage', 't=,v1=abc', `t=${ts}`, `t=${ts},v1=`, `t=abc,v1=${'a'.repeat(64)}`, `t=0,v1=${'a'.repeat(64)}`, `t=-5,v1=${'a'.repeat(64)}`, `t=${ts}.5,v1=${'a'.repeat(64)}`, `v1=${'a'.repeat(64)}`]) {
      expect(await verifyStripeSignature(SECRET, body, h, 300, nowMs), h).toBe(false);
    }
  });

  it('only v1 signatures count: v0-only is rejected; any one valid v1 among several passes; truncated / uppercase digests do not', async () => {
    const mac = await hmacHex(SECRET, `${ts}.${body}`);
    expect(await verifyStripeSignature(SECRET, body, `t=${ts},v0=${mac}`, 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, `t=${ts},v1=${'0'.repeat(64)},v1=${mac}`, 300, nowMs)).toBe(true);
    expect(await verifyStripeSignature(SECRET, body, `t=${ts},v1=${mac.slice(0, 63)}`, 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, `t=${ts},v1=${mac.slice(0, 32)}`, 300, nowMs)).toBe(false);
    expect(await verifyStripeSignature(SECRET, body, `t=${ts},v1=${mac.toUpperCase()}`, 300, nowMs)).toBe(false);
  });

  it('signs the RAW body: reserialised JSON with identical meaning but different bytes is rejected', async () => {
    const header = await good();
    expect(await verifyStripeSignature(SECRET, '{"id": "evt_1"}', header, 300, nowMs)).toBe(false);
  });
});

describe('plan code resolution helpers', () => {
  it('planCodeFromInterval maps Stripe intervals and refuses unknown combos', () => {
    expect(planCodeFromInterval('year', 1)).toBe('sub_annual');
    expect(planCodeFromInterval('month', 3)).toBe('sub_quarterly');
    expect(planCodeFromInterval('month', 1)).toBe('sub_monthly');
    expect(planCodeFromInterval('month', undefined)).toBe('sub_monthly');
    expect(planCodeFromInterval('month', 6)).toBeNull();
    expect(planCodeFromInterval('week', 1)).toBeNull();
    expect(planCodeFromInterval(undefined, undefined)).toBeNull();
  });

  it('planCodeFromStripePrice maps only configured prices (empty config never matches an empty/unknown id)', () => {
    const env = { STRIPE_PRICE_MONTHLY: ' price_m ', STRIPE_PRICE_QUARTERLY: 'price_q', STRIPE_PRICE_ANNUAL: '' } as never;
    expect(planCodeFromStripePrice(env, 'price_m')).toBe('sub_monthly');
    expect(planCodeFromStripePrice(env, 'price_q')).toBe('sub_quarterly');
    expect(planCodeFromStripePrice(env, '')).toBeNull();
    expect(planCodeFromStripePrice(env, null)).toBeNull();
    expect(planCodeFromStripePrice(env, 'price_unknown')).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Webhook HTTP surface
// ---------------------------------------------------------------------------------------------------------------
describe('webhook endpoint', () => {
  it('works without cookies / with a foreign Origin (mounted before originCheck) and sets hardening headers', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    const res = await post(anon, evt('ping.unknown', {}), { origin: 'https://evil.example' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('503 when STRIPE_WEBHOOK_SECRET is unset (never accepts unsigned events); GET is not a webhook', async () => {
    const te = makeEnv({ BILLING_MODE: 'enforce', STRIPE_WEBHOOK_SECRET: '' });
    const anon = new Client(te);
    const res = await post(anon, evt('invoice.paid', {}));
    expect(res.status).toBe(503);
    expect((await anon.fetch('/api/billing/webhook')).status).toBe(401); // falls through to the auth-protected billing router
    expect((await rows(te, 'SELECT 1 FROM stripe_events')).length).toBe(0);
  });

  it('rejects missing/invalid/stale/future/wrong-secret signatures with 400 and records nothing', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    const ev = JSON.stringify(evt('invoice.paid', {}, 'evt_sigtest'));
    const now = Math.floor(Date.now() / 1000);
    const cases: Record<string, string | undefined> = {
      missing: undefined,
      garbage: 'nope',
      stale: await sign(ev, now - 301),
      future: await sign(ev, now + 301),
      wrongSecret: await sign(ev, now, 'other-test-secret'),
      tampered: (await sign(ev + ' ')),
    };
    for (const [name, header] of Object.entries(cases)) {
      const res = await anon.fetch('/api/billing/webhook', { method: 'POST', headers: header ? { 'stripe-signature': header, 'content-type': 'application/json' } : { 'content-type': 'application/json' }, body: ev });
      expect(res.status, name).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code, name).toBe('invalid_signature');
    }
    expect((await rows(te, 'SELECT 1 FROM stripe_events')).length).toBe(0);
  });

  it('validly-signed but malformed payloads: bad JSON, missing id/type', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    const bad = await post(anon, null, {}, '{not json');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_json');
    const noId = await post(anon, { type: 'invoice.paid', data: { object: {} } });
    expect(noId.status).toBe(400);
    const noType = await post(anon, { id: 'evt_x', data: { object: {} } });
    expect(noType.status).toBe(400);
    expect((await rows(te, 'SELECT 1 FROM stripe_events')).length).toBe(0);
  });

  it('oversized webhook / checkout bodies return 413 too_large (L2 fix)', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'big@example.com');
    const big = await post(client, null, {}, JSON.stringify({ id: 'evt_big', type: 'x', pad: 'a'.repeat(300 * 1024) }));
    expect(big.status).toBe(413);
    expect(((await big.json()) as { error: { code: string } }).error.code).toBe('too_large');
    const bigCheckout = await client.fetch('/api/billing/checkout', { method: 'POST', body: 'x'.repeat(5000), headers: { 'content-type': 'application/json' } });
    expect(bigCheckout.status).toBe(413);
    expect(((await bigCheckout.json()) as { error: { code: string } }).error.code).toBe('too_large');
  });

  it('unknown event types are acknowledged (200) and stored as "ignored"; replay returns duplicate', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    const e = evt('customer.created', { id: 'cus_1' }, 'evt_unknown_1');
    const r1 = await post(anon, e);
    expect(await r1.json()).toMatchObject({ received: true, status: 'ignored' });
    const r2 = await post(anon, e);
    expect(await r2.json()).toMatchObject({ received: true, duplicate: true });
    expect((await rows<{ status: string }>(te, "SELECT status FROM stripe_events WHERE id = 'evt_unknown_1'"))[0].status).toBe('ignored');
  });

  it('a previously FAILED event is re-claimed and processed on Stripe retry', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'retry@example.com');
    const e = checkoutPaid({ session: 'cs_retry', userId: user.id, sku: 'topup_small', mode: 'topup', id: 'evt_retry' });
    await te.env.DB.prepare("INSERT INTO stripe_events (id, type, status, received_at, error) VALUES ('evt_retry', 'checkout.session.completed', 'failed', ?1, 'boom')").bind(Date.now() - HOUR).run();
    const res = await post(client, e);
    expect(await res.json()).toMatchObject({ status: 'processed' });
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));
    const ev = (await rows<{ status: string; error: string | null }>(te, "SELECT status, error FROM stripe_events WHERE id = 'evt_retry'"))[0];
    expect(ev).toEqual({ status: 'processed', error: null });
  });

  it('stale "processing" Stripe events older than 2 minutes are re-claimed on retry while fresh duplicates are ignored (M3 fix)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'stuck@example.com');
    const e = checkoutPaid({ session: 'cs_stuck', userId: user.id, sku: 'topup_large', mode: 'topup', id: 'evt_stuck' });
    await te.env.DB.prepare("INSERT INTO stripe_events (id, type, status, received_at) VALUES ('evt_stuck', 'checkout.session.completed', 'processing', ?1)").bind(Date.now() - 2 * HOUR).run();
    const res = await post(client, e);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'processed' });
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(9300));

    // A fresh in-flight "processing" row (< 2 min old) must still deduplicate.
    const eFresh = checkoutPaid({ session: 'cs_fresh', userId: user.id, sku: 'topup_small', mode: 'topup', id: 'evt_fresh_proc' });
    await te.env.DB.prepare("INSERT INTO stripe_events (id, type, status, received_at) VALUES ('evt_fresh_proc', 'checkout.session.completed', 'processing', ?1)").bind(Date.now() - 10_000).run();
    const freshRes = await post(client, eFresh);
    expect(await freshRes.json()).toMatchObject({ received: true, duplicate: true });
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(9300));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 7. Webhook lifecycle
// ---------------------------------------------------------------------------------------------------------------
describe('webhook lifecycle: checkout.session.*', () => {
  it('top-up fulfils once even when completed + async_payment_succeeded both arrive (different event ids, same session)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'both@example.com');
    const a = checkoutPaid({ session: 'cs_both', userId: user.id, sku: 'topup_small', mode: 'topup' });
    const b = checkoutPaid({ session: 'cs_both', userId: user.id, sku: 'topup_small', mode: 'topup', type: 'checkout.session.async_payment_succeeded' });
    expect(((await (await post(client, a)).json()) as { status: string }).status).toBe('processed');
    expect(((await (await post(client, b)).json()) as { status: string }).status).toBe('processed');
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));
    expect((await rows(te, 'SELECT 1 FROM credit_grants WHERE user_id = ?1', user.id)).length).toBe(1);
    expect((await ledgerRows(te, user.id)).filter((l) => l.reason === 'grant_topup')).toHaveLength(1);
  });

  it('delayed wallet payment: unpaid completion grants nothing, async_payment_succeeded grants; async_payment_failed is ignored', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'wallet@example.com');
    const unpaid = await post(client, checkoutPaid({ session: 'cs_wallet', userId: user.id, sku: 'sub_monthly', mode: 'prepaid_pass', status: 'unpaid' }));
    expect(((await unpaid.json()) as { status: string }).status).toBe('ignored');
    expect((await getBillingStatus(te.env, user)).plan).toBe('free');
    const failed = await post(client, evt('checkout.session.async_payment_failed', { id: 'cs_wallet', metadata: { user_id: user.id, sku: 'sub_monthly', billing_mode: 'prepaid_pass' }, payment_status: 'unpaid' }));
    expect(((await failed.json()) as { status: string }).status).toBe('ignored');
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(0);

    const ok = await post(client, checkoutPaid({ session: 'cs_wallet', userId: user.id, sku: 'sub_monthly', mode: 'prepaid_pass', type: 'checkout.session.async_payment_succeeded' }));
    expect(((await ok.json()) as { status: string }).status).toBe('processed');
    const st = await getBillingStatus(te.env, user);
    expect(st.plan).toBe('pro');
    expect(st.credits.subscription).toBe(3200);
    expect(st.subscription).toMatchObject({ planCode: 'sub_monthly', billingMode: 'prepaid_pass', status: 'active', cancelAtPeriodEnd: true });
  });

  it('prepaid pass: duplicate completion for the same session does not extend the period or re-grant', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'passdup@example.com');
    await post(client, checkoutPaid({ session: 'cs_pd', userId: user.id, sku: 'sub_quarterly', mode: 'prepaid_pass' }));
    const first = await getBillingStatus(te.env, user);
    await post(client, checkoutPaid({ session: 'cs_pd', userId: user.id, sku: 'sub_quarterly', mode: 'prepaid_pass', type: 'checkout.session.async_payment_succeeded' }));
    const second = await getBillingStatus(te.env, user);
    expect(second.subscription?.currentPeriodEnd).toBe(first.subscription?.currentPeriodEnd);
    expect(second.credits.total).toBe(9600);
    expect((await rows(te, 'SELECT 1 FROM subscriptions WHERE user_id = ?1', user.id)).length).toBe(1);
  });

  it('concurrent duplicate deliveries of the SAME event and concurrent completed+async events for one session grant exactly once', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'conc-hook@example.com');
    const same = checkoutPaid({ session: 'cs_conc1', userId: user.id, sku: 'topup_small', mode: 'topup', id: 'evt_conc_same' });
    await Promise.all(Array.from({ length: 4 }, () => post(client, same)));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));

    const pass = (type: string) => checkoutPaid({ session: 'cs_conc_pass', userId: user.id, sku: 'sub_monthly', mode: 'prepaid_pass', type });
    await Promise.all([post(client, pass('checkout.session.completed')), post(client, pass('checkout.session.async_payment_succeeded'))]);
    expect((await rows(te, 'SELECT 1 FROM subscriptions WHERE user_id = ?1', user.id)).length).toBe(1);
    expect((await rows(te, "SELECT 1 FROM credit_grants WHERE source_ref = 'cs:cs_conc_pass'")).length).toBe(1);
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000 + 3200));
  });

  it('ignores events for unknown users, unknown skus, missing session/customer, and recurring (subscription-mode) sessions', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'ign@example.com');
    const cases = [
      checkoutPaid({ session: 'cs_ghost', userId: 'ghost-user', sku: 'topup_small', mode: 'topup' }),
      checkoutPaid({ session: 'cs_badsku', userId: user.id, sku: 'topup_huge', mode: 'topup' }),
      checkoutPaid({ session: 'cs_rec', userId: user.id, sku: 'sub_annual', mode: 'stripe_subscription' }),
      evt('checkout.session.completed', { customer: 'cus_x', payment_status: 'paid', metadata: { user_id: user.id, sku: 'topup_small', billing_mode: 'topup' } }), // no session id
    ];
    for (const c of cases) expect(((await (await post(client, c)).json()) as { status: string }).status).toBe('ignored');
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(0);
    expect((await rows(te, 'SELECT 1 FROM billing_customers WHERE stripe_customer_id = ?1', 'cus_audit')).length).toBe(1); // only the valid-user case records the customer link
  });

  it('metadata is the only trust anchor: an event cannot credit a different user than the signed metadata names', async () => {
    const te = enforceEnv();
    const a = await seedUser(te, 'victim@example.com');
    const b = await seedUser(te, 'beneficiary@example.com');
    await post(b.client, checkoutPaid({ session: 'cs_who', userId: b.user.id, sku: 'topup_small', mode: 'topup' }));
    expect((await getCreditBalance(te.env.DB, a.user.id)).totalMicro).toBe(0);
    expect((await getCreditBalance(te.env.DB, b.user.id)).totalMicro).toBe(creditsToMicro(3000));
  });

  it('falls back to client_reference_id / customer mapping when metadata.user_id is absent', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'cref@example.com');
    await te.env.DB.prepare("INSERT INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, 'cus_cref', ?2)").bind(user.id, Date.now()).run();
    await post(client, evt('checkout.session.completed', { id: 'cs_cref1', client_reference_id: user.id, customer: 'cus_cref', payment_status: 'paid', payment_intent: 'pi_cref1', metadata: { sku: 'topup_small', billing_mode: 'topup' } }));
    await post(client, evt('checkout.session.completed', { id: 'cs_cref2', customer: 'cus_cref', payment_status: 'paid', payment_intent: 'pi_cref2', metadata: { sku: 'topup_small', billing_mode: 'topup' } }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(6000));
  });

  it('a top-up / pass purchase backfills embeddings for books uploaded on the free plan, once', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'backfill@example.com');
    const ids: string[] = [];
    for (const title of ['BF1', 'BF2']) ids.push(((await (await uploadBook(client, title)).json()) as { book: { id: string } }).book.id);
    expect((await rows(te, 'SELECT indexed_chunks FROM books WHERE user_id = ?1', user.id)).every((r) => r.indexed_chunks === 0)).toBe(true);
    await post(client, checkoutPaid({ session: 'cs_bf', userId: user.id, sku: 'topup_small', mode: 'topup' }));
    const after = await rows<{ chunk_count: number; indexed_chunks: number; status: string }>(te, 'SELECT chunk_count, indexed_chunks, status FROM books WHERE user_id = ?1', user.id);
    for (const b of after) {
      expect(b.status).toBe('ready');
      expect(b.indexed_chunks).toBe(b.chunk_count);
    }
    const calls1 = (await te.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE user_id IS NOT NULL OR feature = 'index_embedding'").first<{ n: number }>())!.n;
    await post(client, checkoutPaid({ session: 'cs_bf2', userId: user.id, sku: 'topup_small', mode: 'topup' }));
    const calls2 = (await te.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE user_id IS NOT NULL OR feature = 'index_embedding'").first<{ n: number }>())!.n;
    expect(calls2).toBe(calls1); // nothing left to backfill -> no extra embedding spend
    expect(ids).toHaveLength(2);
  });
});

describe('webhook lifecycle: subscriptions (invoice.* / customer.subscription.*)', () => {
  const T = () => Date.now();

  it('initial invoice.paid creates the subscription, links the customer, grants the full period; renewal adds a fresh grant and advances the period', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'life@example.com');
    const s0 = T() - 1000, e0 = T() + 30 * DAY_MS;
    const first = await post(client, invoicePaid({ invoice: 'in_1', sub: 'sub_life', customer: 'cus_life', userId: user.id, plan: 'sub_monthly', pi: 'pi_in1', startMs: s0, endMs: e0 }));
    expect(((await first.json()) as { status: string }).status).toBe('processed');
    let st = await getBillingStatus(te.env, user);
    expect(st).toMatchObject({ plan: 'pro', hasCustomerPortal: true });
    expect(st.credits.subscription).toBe(3200);
    expect(st.subscription).toMatchObject({ planCode: 'sub_monthly', billingMode: 'stripe_subscription', status: 'active', cancelAtPeriodEnd: false });
    expect(st.subscription?.currentPeriodEnd).toBe(sec(e0) * 1000);
    expect((await rows(te, "SELECT stripe_customer_id FROM billing_customers WHERE user_id = ?1", user.id))[0].stripe_customer_id).toBe('cus_life');

    // spend a bit, then renew
    await settleAiUsageCredits(te.env, usage(user.id, { input_tokens: 100_000, output_tokens: 10_000 }));
    const spentBalance = (await getCreditBalance(te.env.DB, user.id)).totalMicro;
    const e1 = e0 + 30 * DAY_MS;
    await post(client, invoicePaid({ invoice: 'in_2', sub: 'sub_life', customer: 'cus_life', userId: user.id, plan: 'sub_monthly', pi: 'pi_in2', startMs: e0, endMs: e1 }));
    // Renewal period starts in the future from the old period's end, but the grant is usable immediately (min(now, periodStart)).
    expect((await rows(te, 'SELECT 1 FROM subscriptions WHERE user_id = ?1', user.id)).length).toBe(1);
    st = await getBillingStatus(te.env, user);
    expect(st.subscription?.currentPeriodEnd).toBe(sec(e1) * 1000);
    expect(st.credits.total).toBe(microToCredits(spentBalance) + 3200);
    // duplicate invoice (different event id) is a no-op
    await post(client, invoicePaid({ invoice: 'in_2', sub: 'sub_life', customer: 'cus_life', userId: user.id, plan: 'sub_monthly', startMs: e0, endMs: e1 }));
    expect((await getBillingStatus(te.env, user)).credits.total).toBe(microToCredits(spentBalance) + 3200);
    expect((await rows(te, "SELECT 1 FROM credit_grants WHERE user_id = ?1 AND kind = 'subscription'", user.id)).length).toBe(2);
  });

  it('plan is resolved from metadata, then configured price id, then interval; basil-style payloads (no payment_intent / subscription fields) still fulfil', async () => {
    const te = enforceEnv({ STRIPE_PRICE_QUARTERLY: 'price_basil_q' });
    const { client, user } = await seedUser(te, 'plans@example.com');
    const start = T(), end = T() + 92 * DAY_MS;
    // interval only (no metadata plan)
    await post(client, invoicePaid({ invoice: 'in_int', sub: 'sub_int', customer: 'cus_plans', userId: user.id, startMs: start, endMs: end, interval: { interval: 'month', count: 3 } }));
    expect((await getBillingStatus(te.env, user)).subscription?.planCode).toBe('sub_quarterly');
    expect((await getBillingStatus(te.env, user)).credits.subscription).toBe(9600);
    // basil payload for a fresh user with only price mapping
    const u2 = await seedUser(te, 'plans2@example.com');
    const te2 = te; // same env
    await te2.env.DB.prepare("INSERT INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, 'cus_plans2', ?2)").bind(u2.user.id, T()).run();
    await post(u2.client, evt('invoice.paid', {
      id: 'in_basil', customer: 'cus_plans2',
      parent: { subscription_details: { subscription: 'sub_basil', metadata: {} } },
      lines: { data: [{ period: { start: sec(start), end: sec(end) }, pricing: { price_details: { price: 'price_basil_q' } } }] },
    }));
    const st2 = await getBillingStatus(te.env, u2.user);
    expect(st2.subscription).toMatchObject({ planCode: 'sub_quarterly', billingMode: 'stripe_subscription' });
    expect(st2.credits.subscription).toBe(9600);
  });

  it('missing/zero period data falls back to the catalog duration instead of granting an already-expired period', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'noperiod@example.com');
    await post(client, evt('invoice.paid', {
      id: 'in_np', customer: 'cus_np', subscription: 'sub_np', payment_intent: 'pi_np',
      parent: { subscription_details: { subscription: 'sub_np', metadata: { user_id: user.id, plan_code: 'sub_annual' } } },
      lines: { data: [{ period: { start: 0, end: 0 } }] },
    }));
    const st = await getBillingStatus(te.env, user);
    expect(st.plan).toBe('pro');
    expect(st.subscription!.currentPeriodEnd - Date.now()).toBeGreaterThan(365 * DAY_MS - HOUR);
  });

  it('ignores invoices with no subscription, unknown plan, or unknown user', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'inv-ign@example.com');
    const base = { id: 'in_x', customer: 'cus_ign', subscription: 'sub_ign', lines: { data: [{ period: { start: sec(T()), end: sec(T() + DAY_MS) } }] } };
    const out = [
      evt('invoice.paid', { ...base, subscription: undefined }), // one-off invoice
      evt('invoice.paid', { ...base, id: 'in_y', parent: { subscription_details: { subscription: 'sub_ign', metadata: { user_id: user.id } } } }), // no plan
      evt('invoice.paid', { ...base, id: 'in_z', parent: { subscription_details: { subscription: 'sub_ign', metadata: { user_id: 'ghost', plan_code: 'sub_monthly' } } } }),
    ];
    for (const o of out) expect(((await (await post(client, o)).json()) as { status: string }).status).toBe('ignored');
    expect((await getBillingStatus(te.env, user)).plan).toBe('free');
  });

  it('invoice.payment_failed => past_due (Pro retained until the paid period ends, then free); unknown sub => ignored', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'pastdue@example.com');
    const end = T() + 20 * DAY_MS;
    await post(client, invoicePaid({ invoice: 'in_pd', sub: 'sub_pd', customer: 'cus_pd', userId: user.id, plan: 'sub_monthly', pi: 'pi_pd', startMs: T() - 10 * DAY_MS, endMs: end }));
    await post(client, evt('invoice.payment_failed', { id: 'in_pd2', subscription: 'sub_pd' }));
    let st = await getBillingStatus(te.env, user);
    expect(st.subscription?.status).toBe('past_due');
    expect(st.plan).toBe('pro');
    await te.env.DB.prepare("UPDATE subscriptions SET current_period_end = ?1 WHERE stripe_subscription_id = 'sub_pd'").bind(T() - 1000).run();
    st = await getBillingStatus(te.env, user);
    expect(st.plan).toBe('free');
    expect(st.subscription?.status).toBe('expired');
    const unknown = await post(client, evt('invoice.payment_failed', { id: 'in_u', subscription: 'sub_nope' }));
    expect(((await unknown.json()) as { status: string }).status).toBe('processed'); // UPDATE matched 0 rows; harmless
    const noSub = await post(client, evt('invoice.payment_failed', { id: 'in_v' }));
    expect(((await noSub.json()) as { status: string }).status).toBe('ignored');
  });

  it('customer.subscription.updated maps Stripe status & cancel_at_period_end; deleted => canceled (credits survive until their expiry)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'subupd@example.com');
    const start = T() - DAY_MS, end = T() + 29 * DAY_MS;
    await post(client, invoicePaid({ invoice: 'in_su', sub: 'sub_su', customer: 'cus_su', userId: user.id, plan: 'sub_monthly', pi: 'pi_su', startMs: start, endMs: end }));

    await post(client, evt('customer.subscription.updated', { id: 'sub_su', status: 'active', cancel_at_period_end: true, current_period_start: sec(start), current_period_end: sec(end) }));
    let st = await getBillingStatus(te.env, user);
    expect(st.subscription).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
    expect(st.plan).toBe('pro');

    await post(client, evt('customer.subscription.updated', { id: 'sub_su', status: 'unpaid', cancel_at_period_end: false, current_period_end: sec(end) }));
    expect((await getBillingStatus(te.env, user)).subscription?.status).toBe('past_due');

    await post(client, evt('customer.subscription.updated', { id: 'sub_su', status: 'incomplete_expired', cancel_at_period_end: false }));
    st = await getBillingStatus(te.env, user);
    expect(st.subscription?.status).toBe('expired');
    expect(st.plan).toBe('free');

    await post(client, evt('customer.subscription.updated', { id: 'sub_su', status: 'trialing', items: { data: [{ current_period_start: sec(start), current_period_end: sec(end) }] } }));
    expect((await getBillingStatus(te.env, user)).plan).toBe('pro'); // item-level period (2025+ API) is honoured

    await post(client, evt('customer.subscription.deleted', { id: 'sub_su', status: 'canceled' }));
    st = await getBillingStatus(te.env, user);
    expect(st.subscription?.status).toBe('canceled');
    expect(st.plan).toBe('free');
    expect(st.canUseAi).toBe(true); // paid credits are not clawed back by cancellation
    expect(st.credits.subscription).toBe(3200);

    const unknown = await post(client, evt('customer.subscription.updated', { id: 'sub_unknown', status: 'active' }));
    expect(((await unknown.json()) as { status: string }).status).toBe('ignored');
  });

  it('portal plan switch resolves new price/interval ahead of stale subscription metadata and proration lines', async () => {
    const te = enforceEnv({ STRIPE_PRICE_MONTHLY: 'price_m', STRIPE_PRICE_ANNUAL: 'price_a' });
    const { client, user } = await seedUser(te, 'portal-switch@example.com');
    const t0 = T(), tMonth = t0 + 31 * DAY_MS, tYear = t0 + 366 * DAY_MS;

    await post(client, invoicePaid({ invoice: 'in_sw_1', sub: 'sub_sw', customer: 'cus_sw', userId: user.id, plan: 'sub_monthly', pi: 'pi_sw_1', startMs: t0, endMs: tMonth }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3200));

    // Switch to annual in Customer Portal: Stripe keeps old subscription.metadata.plan_code='sub_monthly' and places proration lines first.
    await post(
      client,
      evt('invoice.paid', {
        id: 'in_sw_2',
        customer: 'cus_sw',
        payment_intent: 'pi_sw_2',
        parent: { subscription_details: { subscription: 'sub_sw', metadata: { user_id: user.id, plan_code: 'sub_monthly' } } },
        lines: {
          data: [
            { amount: -400, proration: true, price: { id: 'price_m', recurring: { interval: 'month', interval_count: 1 } }, period: { start: sec(t0), end: sec(tMonth) } },
            { amount: 3999, proration: false, pricing: { price_details: { price: 'price_a' } }, period: { start: sec(t0), end: sec(tYear) } },
          ],
        },
      }),
    );

    let st = await getBillingStatus(te.env, user);
    expect(st.subscription?.planCode).toBe('sub_annual');
    expect(st.activeCardPlan).toBe('sub_annual');
    expect(st.credits.subscription).toBe(3200 + 38400);

    // customer.subscription.updated updates plan_code and cancel_at (flexible portal cancellation timestamp)
    await post(
      client,
      evt('customer.subscription.updated', {
        id: 'sub_sw',
        status: 'active',
        cancel_at_period_end: false,
        cancel_at: sec(tYear),
        items: { data: [{ price: { id: 'price_m', recurring: { interval: 'month', interval_count: 1 } }, current_period_start: sec(t0), current_period_end: sec(tYear) }] },
      }),
    );
    st = await getBillingStatus(te.env, user);
    expect(st.subscription).toMatchObject({ planCode: 'sub_monthly', cancelAtPeriodEnd: true });
  });

  it('out-of-order older invoice.paid cannot roll back a newer subscription period (M5 fix)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'ooo@example.com');
    const e0 = T() + 5 * DAY_MS, e1 = e0 + 30 * DAY_MS;
    await post(client, invoicePaid({ invoice: 'in_new', sub: 'sub_ooo', customer: 'cus_ooo', userId: user.id, plan: 'sub_annual', pi: 'pi_new', startMs: e0, endMs: e1 }));
    // Stripe does not guarantee ordering: the older invoice's event is delivered afterwards.
    await post(client, invoicePaid({ invoice: 'in_old', sub: 'sub_ooo', customer: 'cus_ooo', userId: user.id, plan: 'sub_monthly', pi: 'pi_old', startMs: e0 - 30 * DAY_MS, endMs: e0 }));
    const st = await getBillingStatus(te.env, user);
    expect(st.subscription?.currentPeriodEnd).toBe(sec(e1) * 1000);
    expect(st.subscription?.planCode).toBe('sub_annual');
  });
});

describe('webhook lifecycle: refunds & disputes', () => {
  async function paidTopup(te: TestEnv, client: Client, userId: string, session: string, pi: string) {
    await post(client, checkoutPaid({ session, userId, sku: 'topup_small', mode: 'topup', pi }));
  }

  it('charge.refunded / charge.dispute.created revoke exactly that payment, leave other grants, and are replay-safe', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'refund@example.com');
    await paidTopup(te, client, user.id, 'cs_r1', 'pi_r1');
    await paidTopup(te, client, user.id, 'cs_r2', 'pi_r2');
    await paidTopup(te, client, user.id, 'cs_r3', 'pi_r3');
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(9000));

    await post(client, evt('charge.refunded', { id: 'ch_r1', payment_intent: 'pi_r1', amount: 500, amount_refunded: 500, refunded: true }));
    await post(client, evt('charge.dispute.created', { id: 'dp_r2', charge: 'ch_r2', payment_intent: 'pi_r2' }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));
    // replay with fresh event ids is a no-op
    await post(client, evt('charge.refunded', { id: 'ch_r1', payment_intent: 'pi_r1', amount: 500, amount_refunded: 500 }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));
    const claws = (await ledgerRows(te, user.id)).filter((l) => l.reason === 'refund_clawback');
    expect(claws).toHaveLength(2);
    expect(new Set(claws.map((c) => c.idempotency_key.split(':')[0]))).toEqual(new Set(['refund', 'dispute']));
    // an unrelated charge does nothing
    await post(client, evt('charge.refunded', { id: 'ch_other', payment_intent: 'pi_nobody', amount: 100, amount_refunded: 100 }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3000));
  });

  it('subscription refund resolves through charge.invoice => grant source_ref even when the grant has no payment_intent', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'subrefund@example.com');
    await post(client, invoicePaid({ invoice: 'in_sr', sub: 'sub_sr', customer: 'cus_sr', userId: user.id, plan: 'sub_monthly', startMs: T0(), endMs: T0() + 31 * DAY_MS, basil: true }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(creditsToMicro(3200));
    const grant = (await rows<{ payment_intent_id: string | null }>(te, "SELECT payment_intent_id FROM credit_grants WHERE source_ref = 'inv:in_sr'"))[0];
    expect(grant.payment_intent_id).toBeNull();
    await post(client, evt('charge.refunded', { id: 'ch_sr', invoice: 'in_sr', amount: 499, amount_refunded: 499 }));
    expect((await getCreditBalance(te.env.DB, user.id)).totalMicro).toBe(0);
  });

  it('Stripe API >= 2025-03-31.basil: links invoice <-> payment_intent via invoice_payment.paid (both delivery orders) and Stripe API fallback so refunds/disputes claw back credits (H1 fix)', async () => {
    const te = enforceEnv();
    // Order 1: invoice.paid then invoice_payment.paid, followed by dispute
    const a = await seedUser(te, 'basil-1@example.com');
    await post(a.client, invoicePaid({ invoice: 'in_basil_1', sub: 'sub_b1', customer: 'cus_b1', userId: a.user.id, plan: 'sub_monthly', startMs: T0(), endMs: T0() + 31 * DAY_MS, basil: true }));
    await post(a.client, evt('invoice_payment.paid', { id: 'inpay_1', invoice: 'in_basil_1', payment: { type: 'payment_intent', payment_intent: 'pi_basil_1' } }));
    expect((await getCreditBalance(te.env.DB, a.user.id)).totalMicro).toBe(creditsToMicro(3200));
    await post(a.client, evt('charge.dispute.created', { id: 'dp_basil_1', charge: 'ch_b1', payment_intent: 'pi_basil_1' }));
    expect((await getCreditBalance(te.env.DB, a.user.id)).totalMicro).toBe(0);
    expect((await getBillingStatus(te.env, a.user)).plan).toBe('free');

    // Order 2: invoice_payment.paid arrives BEFORE invoice.paid, followed by refund without Charge.invoice
    const b = await seedUser(te, 'basil-2@example.com');
    await post(b.client, evt('invoice_payment.paid', { id: 'inpay_2', invoice: 'in_basil_2', payment: { type: 'payment_intent', payment_intent: 'pi_basil_2' } }));
    await post(b.client, invoicePaid({ invoice: 'in_basil_2', sub: 'sub_b2', customer: 'cus_b2', userId: b.user.id, plan: 'sub_monthly', startMs: T0(), endMs: T0() + 31 * DAY_MS, basil: true }));
    expect((await getCreditBalance(te.env.DB, b.user.id)).totalMicro).toBe(creditsToMicro(3200));
    await post(b.client, evt('charge.refunded', { id: 'ch_b2', payment_intent: 'pi_basil_2', amount: 499, amount_refunded: 499, refunded: true }));
    expect((await getCreditBalance(te.env.DB, b.user.id)).totalMicro).toBe(0);

    // Order 3: neither invoice_payment.paid nor Charge.invoice arrived -> resolves via /v1/invoice_payments API fallback
    const c = await seedUser(te, 'basil-3@example.com');
    await post(c.client, invoicePaid({ invoice: 'in_basil_3', sub: 'sub_b3', customer: 'cus_b3', userId: c.user.id, plan: 'sub_monthly', startMs: T0(), endMs: T0() + 31 * DAY_MS, basil: true }));
    const mocked = mockFetch({
      'https://api.stripe.com/v1/invoice_payments': () => Response.json({ data: [{ invoice: 'in_basil_3' }] }),
    });
    restoreFetch = mocked.restore;
    await post(c.client, evt('charge.refunded', { id: 'ch_b3', payment_intent: 'pi_basil_3', amount: 499, amount_refunded: 499, refunded: true }));
    expect((await getCreditBalance(te.env.DB, c.user.id)).totalMicro).toBe(0);
    expect(mocked.calls.some((req) => req.url.includes('/v1/invoice_payments'))).toBe(true);

    // Order 4: transient Stripe 5xx during /v1/invoice_payments fallback must return 500 so Stripe retries instead of marking processed
    const d = await seedUser(te, 'basil-4@example.com');
    await post(d.client, invoicePaid({ invoice: 'in_basil_4', sub: 'sub_b4', customer: 'cus_b4', userId: d.user.id, plan: 'sub_monthly', startMs: T0(), endMs: T0() + 31 * DAY_MS, basil: true }));
    mocked.restore();
    const failFetch = mockFetch({
      'https://api.stripe.com/v1/invoice_payments': () => new Response('upstream error', { status: 500 }),
    });
    restoreFetch = failFetch.restore;
    const retryRes = await post(d.client, evt('charge.refunded', { id: 'ch_b4', payment_intent: 'pi_basil_4', amount: 499, amount_refunded: 499, refunded: true }));
    expect(retryRes.status).toBe(500);
    expect((await getCreditBalance(te.env.DB, d.user.id)).totalMicro).toBe(creditsToMicro(3200));
  });

  it('full refund / dispute claws back credits AND cancels the linked Pro subscription entitlement, including prepaid passes (M9 fix)', async () => {
    const te = enforceEnv();
    const a = await seedUser(te, 'refund-sub@example.com');
    await post(a.client, invoicePaid({ invoice: 'in_re', sub: 'sub_re', customer: 'cus_re', userId: a.user.id, plan: 'sub_annual', pi: 'pi_re', startMs: T0(), endMs: T0() + 366 * DAY_MS }));
    await insertBooks(te, a.user.id, 4, 1000);
    await post(a.client, evt('charge.refunded', { id: 'ch_re', payment_intent: 'pi_re', amount: 3999, amount_refunded: 3999, refunded: true }));
    const stA = await getBillingStatus(te.env, a.user);
    expect(stA.credits.total).toBe(0);
    expect(stA.plan).toBe('free');
    expect(stA.subscription?.status).toBe('canceled');
    // Existing books remain readable even after entitlement revocation.
    expect((await a.client.fetch('/api/books')).status).toBe(200);

    // Also applies to prepaid passes (Alipay / WeChat Pay) on full refund or dispute.
    const b = await seedUser(te, 'refund-pass@example.com');
    await post(b.client, checkoutPaid({ session: 'cs_rp', userId: b.user.id, sku: 'sub_quarterly', mode: 'prepaid_pass', pi: 'pi_rp' }));
    expect((await getBillingStatus(te.env, b.user)).plan).toBe('pro');
    await post(b.client, evt('charge.dispute.created', { id: 'dp_rp', charge: 'ch_rp', payment_intent: 'pi_rp' }));
    const stB = await getBillingStatus(te.env, b.user);
    expect(stB.credits.total).toBe(0);
    expect(stB.plan).toBe('free');
    expect(stB.subscription?.status).toBe('canceled');
  });

  it('partial refunds claw back proportionally, support incremental refunds, and keep remaining credits & Pro active until fully refunded (M4 fix)', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'partial@example.com');
    await paidTopup(te, client, user.id, 'cs_part', 'pi_part');
    // $1 of $5 pack refunded (20% = 600 credits clawed back, 2400 left)
    await post(client, evt('charge.refunded', { id: 'ch_part', payment_intent: 'pi_part', amount: 500, amount_refunded: 100, refunded: false }));
    expect(microToCredits((await getCreditBalance(te.env.DB, user.id)).totalMicro)).toBe(2400);

    // Duplicate delivery at same amount_refunded with a new event id is idempotent.
    await post(client, evt('charge.refunded', { id: 'ch_part', payment_intent: 'pi_part', amount: 500, amount_refunded: 100, refunded: false }));
    expect(microToCredits((await getCreditBalance(te.env.DB, user.id)).totalMicro)).toBe(2400);

    // Second incremental partial refund bringing total refunded to $2.50 / $5.00 (50% = 1500 total -> 900 more clawed back, 1500 left)
    await post(client, evt('charge.refunded', { id: 'ch_part', payment_intent: 'pi_part', amount: 500, amount_refunded: 250, refunded: false }));
    expect(microToCredits((await getCreditBalance(te.env.DB, user.id)).totalMicro)).toBe(1500);

    // Final full refund takes the remainder and revokes the grant.
    await post(client, evt('charge.refunded', { id: 'ch_part', payment_intent: 'pi_part', amount: 500, amount_refunded: 500, refunded: true }));
    expect(microToCredits((await getCreditBalance(te.env.DB, user.id)).totalMicro)).toBe(0);
  });
});

function T0() {
  return Date.now() - 1000;
}

// ---------------------------------------------------------------------------------------------------------------
// 8. Checkout & portal
// ---------------------------------------------------------------------------------------------------------------
describe('checkout & portal routes', () => {
  function stripeMock(over: { customers?: () => Response; sessions?: (req: Request) => Response | Promise<Response>; portal?: (req: Request) => Response | Promise<Response> } = {}) {
    const bodies: { path: string; body: URLSearchParams; headers: Headers }[] = [];
    const m = mockFetch({
      'https://api.stripe.com/v1/customers': async (req) => {
        bodies.push({ path: 'customers', body: new URLSearchParams(await req.clone().text()), headers: req.headers });
        return over.customers?.() ?? Response.json({ id: 'cus_audit_1' });
      },
      'https://api.stripe.com/v1/checkout/sessions': async (req) => {
        bodies.push({ path: 'sessions', body: new URLSearchParams(await req.clone().text()), headers: req.headers });
        return over.sessions ? over.sessions(req) : Response.json({ id: 'cs_audit_1', url: 'https://checkout.stripe.test/s' });
      },
      'https://api.stripe.com/v1/billing_portal/sessions': async (req) => {
        bodies.push({ path: 'portal', body: new URLSearchParams(await req.clone().text()), headers: req.headers });
        return over.portal ? over.portal(req) : Response.json({ url: 'https://billing.stripe.test/p' });
      },
    });
    restoreFetch = m.restore;
    return { bodies, ...m };
  }
  const checkout = (client: Client, json: unknown, headers: Record<string, string> = {}) => client.fetch('/api/billing/checkout', { method: 'POST', json, headers });

  it('input validation: unknown sku/channel/missing body/oversized returnPath => 400; server ignores client-supplied user ids', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'val@example.com');
    const mocked = stripeMock();
    for (const body of [{ sku: 'sub_weekly' }, { sku: 'sub_annual', paymentChannel: 'bitcoin' }, {}, { sku: 'topup_small', returnPath: 'x'.repeat(301) }, { sku: 42 }]) {
      expect((await checkout(client, body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect((await client.fetch('/api/billing/checkout', { method: 'POST', body: '{nope', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    expect(mocked.calls).toHaveLength(0);

    const ok = await checkout(client, { sku: 'topup_small', userId: 'someone-else', metadata: { user_id: 'someone-else' }, customer: 'cus_evil', price: 'price_free' });
    expect(ok.status).toBe(200);
    const sent = mocked.bodies.find((b) => b.path === 'sessions')!.body;
    expect(sent.get('metadata[user_id]')).toBe(user.id);
    expect(sent.get('client_reference_id')).toBe(user.id);
    expect(sent.get('customer')).toBe('cus_audit_1');
    expect(sent.get('line_items[0][price_data][unit_amount]')).toBe(String(BILLING_CATALOG.topup_small.priceCents));
    expect(sent.get('line_items[0][price]')).toBeNull();
    expect(sent.get('line_items[0][quantity]')).toBe('1');
  });

  it('rejects cross-origin POSTs (CSRF) and works in shadow mode; off => 400 billing_disabled; no key => 503', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'csrf@example.com');
    const mocked = stripeMock();
    const evil = await checkout(client, { sku: 'topup_small' }, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(mocked.calls).toHaveLength(0);

    const shadow = makeEnv({ BILLING_MODE: 'shadow', STRIPE_SECRET_KEY: 'sk_test_audit' });
    const sc = await seedUser(shadow, 'shadow-co@example.com');
    expect((await checkout(sc.client, { sku: 'topup_small' })).status).toBe(200);

    const off = makeEnv({ BILLING_MODE: 'off', STRIPE_SECRET_KEY: 'sk_test_audit' });
    const oc = await seedUser(off, 'off-co@example.com');
    const offRes = await checkout(oc.client, { sku: 'topup_small' });
    expect(offRes.status).toBe(400);
    expect(((await offRes.json()) as { error: { code: string } }).error.code).toBe('billing_disabled');

    const nokey = makeEnv({ BILLING_MODE: 'enforce' });
    const nc = await seedUser(nokey, 'nokey@example.com');
    const nk = await checkout(nc.client, { sku: 'topup_small' });
    expect(nk.status).toBe(503);
    expect(((await nk.json()) as { error: { code: string } }).error.code).toBe('billing_not_configured');
  });

  it('checkout parameters per SKU/channel: mode, payment methods, recurring interval, success/cancel URLs bound to our origin', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'params@example.com');
    const mocked = stripeMock();
    const last = () => mocked.bodies.filter((b) => b.path === 'sessions').at(-1)!.body;

    await checkout(client, { sku: 'sub_monthly', paymentChannel: 'card' });
    expect(last().get('mode')).toBe('subscription');
    expect(last().get('line_items[0][price_data][recurring][interval]')).toBe('month');
    expect(last().get('line_items[0][price_data][recurring][interval_count]')).toBeNull();
    expect(last().get('subscription_data[metadata][user_id]')).not.toBeNull();
    expect(last().get('subscription_data[metadata][plan_code]')).toBe('sub_monthly');
    expect(last().get('metadata[billing_mode]')).toBe('stripe_subscription');

    await checkout(client, { sku: 'sub_quarterly', paymentChannel: 'card' });
    expect(last().get('line_items[0][price_data][recurring][interval]')).toBe('month');
    expect(last().get('line_items[0][price_data][recurring][interval_count]')).toBe('3');

    await checkout(client, { sku: 'sub_annual', paymentChannel: 'card' });
    expect(last().get('line_items[0][price_data][recurring][interval]')).toBe('year');

    await checkout(client, { sku: 'sub_annual', paymentChannel: 'wallet' });
    expect(last().get('mode')).toBe('payment');
    expect(last().get('line_items[0][price_data][recurring][interval]')).toBeNull(); // prepaid pass is NOT recurring
    expect(last().get('subscription_data[metadata][user_id]')).toBeNull();
    expect(last().get('payment_method_types[0]')).toBe('alipay');
    expect(last().get('payment_method_types[2]')).toBeNull();
    expect(last().get('metadata[billing_mode]')).toBe('prepaid_pass');

    await checkout(client, { sku: 'topup_small', paymentChannel: 'wallet' });
    expect(last().getAll('payment_method_types[0]')).toEqual(['card']);
    expect(last().get('payment_method_types[1]')).toBe('alipay');
    expect(last().get('metadata[billing_mode]')).toBe('topup');
    expect(last().get('success_url')).toBe('https://reader.test/shelf?billing=success&session_id={CHECKOUT_SESSION_ID}');
    expect(last().get('cancel_url')).toBe('https://reader.test/shelf?billing=canceled');
  });

  it('open-redirect safe: any hostile returnPath collapses to /shelf and every redirect URL stays on our origin (also with PUBLIC_BASE_URL)', async () => {
    const te = enforceEnv({ PUBLIC_BASE_URL: 'https://ereader.example/' });
    const { client } = await seedUser(te, 'redir@example.com');
    const mocked = stripeMock();
    const hostile = ['//evil.com/x', 'https://evil.com', 'http://evil.com', '\\\\evil.com', '/\\evil.com', 'javascript:alert(1)', '', 'evil.com', '///evil.com', '/..//evil.com'];
    for (const returnPath of hostile) {
      const res = await checkout(client, { sku: 'topup_small', returnPath });
      expect(res.status, returnPath).toBe(200);
      const body = mocked.bodies.filter((b) => b.path === 'sessions').at(-1)!.body;
      for (const key of ['success_url', 'cancel_url']) {
        const u = new URL(body.get(key)!.replace('{CHECKOUT_SESSION_ID}', 'cs'));
        expect(u.origin, `${returnPath} -> ${key}`).toBe('https://ereader.example');
      }
    }
    // legit relative paths (incl. query strings) are preserved, joined with the correct separator
    const other = await seedUser(te, 'redir2@example.com'); // fresh rate-limit bucket (10/min per user)
    await checkout(other.client, { sku: 'topup_small', returnPath: '/books/abc?x=1' });
    const s = mocked.bodies.filter((b) => b.path === 'sessions').at(-1)!.body;
    expect(s.get('success_url')).toBe('https://ereader.example/books/abc?x=1&billing=success&session_id={CHECKOUT_SESSION_ID}');
  });

  it('wallet disabled: subscription wallet checkout => 400 wallet_disabled; top-ups fall back to card only', async () => {
    const te = enforceEnv({ STRIPE_WALLET_ENABLED: 'false' });
    const { client } = await seedUser(te, 'nowallet@example.com');
    const mocked = stripeMock();
    const r = await checkout(client, { sku: 'sub_monthly', paymentChannel: 'wallet' });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('wallet_disabled');
    expect(await (await checkout(client, { sku: 'topup_large', paymentChannel: 'card' })).json()).toMatchObject({ url: expect.any(String) });
    const body = mocked.bodies.filter((b) => b.path === 'sessions').at(-1)!.body;
    expect(body.get('payment_method_types[0]')).toBe('card');
    expect(body.get('payment_method_types[1]')).toBeNull();
    expect(body.get('payment_method_options[wechat_pay][client]')).toBeNull();
  });

  it('configured Stripe Price ids are used for card subscriptions and top-ups, never for prepaid passes', async () => {
    const te = enforceEnv({ STRIPE_PRICE_MONTHLY: 'price_m', STRIPE_PRICE_TOPUP_SMALL: ' price_t ' });
    const { client } = await seedUser(te, 'prices@example.com');
    const mocked = stripeMock();
    const last = () => mocked.bodies.filter((b) => b.path === 'sessions').at(-1)!.body;
    await checkout(client, { sku: 'sub_monthly', paymentChannel: 'card' });
    expect(last().get('line_items[0][price]')).toBe('price_m');
    expect(last().get('line_items[0][price_data][unit_amount]')).toBeNull();
    await checkout(client, { sku: 'sub_monthly', paymentChannel: 'wallet' });
    expect(last().get('line_items[0][price]')).toBeNull();
    expect(last().get('line_items[0][price_data][unit_amount]')).toBe('499');
    await checkout(client, { sku: 'topup_small', paymentChannel: 'card' });
    expect(last().get('line_items[0][price]')).toBe('price_t');
  });

  it('creates the Stripe customer once per user (idempotency key, metadata) and authenticates upstream with the secret key only', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'cust@example.com');
    const mocked = stripeMock();
    await checkout(client, { sku: 'topup_small' });
    await checkout(client, { sku: 'topup_large' });
    const customerCalls = mocked.bodies.filter((b) => b.path === 'customers');
    expect(customerCalls).toHaveLength(1);
    expect(customerCalls[0].body.get('metadata[user_id]')).toBe(user.id);
    expect(customerCalls[0].body.get('email')).toBe('cust@example.com');
    expect(customerCalls[0].headers.get('idempotency-key')).toBe(`customer:${user.id}`);
    expect(customerCalls[0].headers.get('authorization')).toBe('Bearer sk_test_audit');
    // never leaks the secret to the browser
    const res = await checkout(client, { sku: 'topup_small' });
    expect(await res.text()).not.toContain('sk_test_audit');
  });

  it('upstream failures are masked: Stripe 4xx/5xx => 502 stripe_error without upstream detail; network error => 502; missing url => 502', async () => {
    const te = enforceEnv();
    const { client } = await seedUser(te, 'fail@example.com');
    let mode: 'http' | 'nourl' | 'net' = 'http';
    const m = mockFetch({
      'https://api.stripe.com/v1/customers': () => Response.json({ id: 'cus_f' }),
      'https://api.stripe.com/v1/checkout/sessions': () => {
        if (mode === 'net') throw new TypeError('connection reset by sk_test_audit');
        if (mode === 'nourl') return Response.json({ id: 'cs_f' });
        return new Response(JSON.stringify({ error: { message: 'Invalid API Key provided: sk_test_audit', secret: 'leak' } }), { status: 401 });
      },
    });
    restoreFetch = m.restore;
    for (const [mm, code] of [['http', 'stripe_error'], ['nourl', 'stripe_error'], ['net', 'stripe_unreachable']] as const) {
      mode = mm;
      const res = await checkout(client, { sku: 'topup_small' });
      expect(res.status, mm).toBe(502);
      const text = await res.text();
      expect(JSON.parse(text).error.code, mm).toBe(code);
      expect(text, mm).not.toMatch(/sk_test|leak|Invalid API Key|connection reset/);
    }
  });

  it('rate-limits checkout creation to 10/min per user and keeps limits per-user', async () => {
    const fixedNow = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const te = enforceEnv();
      const a = await seedUser(te, 'rl-a@example.com');
      const b = await seedUser(te, 'rl-b@example.com');
      stripeMock();
      for (let i = 0; i < 10; i++) expect((await checkout(a.client, { sku: 'topup_small' })).status, `#${i}`).toBe(200);
      expect((await checkout(a.client, { sku: 'topup_small' })).status).toBe(429);
      expect((await checkout(b.client, { sku: 'topup_small' })).status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('portal: 404 without a Stripe customer, uses ONLY the caller\'s own customer id, return_url stays on-origin, empty body accepted', async () => {
    const te = enforceEnv();
    const a = await seedUser(te, 'portal-a@example.com');
    const b = await seedUser(te, 'portal-b@example.com');
    const mocked = stripeMock();
    await te.env.DB.prepare("INSERT INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, 'cus_portal_a', ?2)").bind(a.user.id, Date.now()).run();

    const none = await b.client.fetch('/api/billing/portal', { method: 'POST', json: { customer: 'cus_portal_a' } });
    expect(none.status).toBe(404);
    expect(mocked.bodies.filter((x) => x.path === 'portal')).toHaveLength(0);

    const ok = await a.client.fetch('/api/billing/portal', { method: 'POST', json: { returnPath: '//evil.com', customer: 'cus_portal_b' } });
    expect(ok.status).toBe(200);
    const sent = mocked.bodies.find((x) => x.path === 'portal')!.body;
    expect(sent.get('customer')).toBe('cus_portal_a');
    expect(sent.get('return_url')).toBe('https://reader.test/shelf');
    expect(sent.get('configuration')).toBeNull();

    const scopedTe = enforceEnv({ STRIPE_PORTAL_CONFIGURATION: 'bpc_reader_scoped' });
    const scoped = await seedUser(scopedTe, 'portal-scoped@example.com');
    await scopedTe.env.DB.prepare("INSERT INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, 'cus_portal_scoped', ?2)")
      .bind(scoped.user.id, Date.now())
      .run();
    expect((await scoped.client.fetch('/api/billing/portal', { method: 'POST', json: {} })).status).toBe(200);
    expect(mocked.bodies.at(-1)!.body.get('configuration')).toBe('bpc_reader_scoped');

    const empty = await a.client.fetch('/api/billing/portal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '' });
    expect([200, 400]).toContain(empty.status); // CHARACTERIZATION: bodyless POST is tolerated or cleanly rejected, never a 500
    expect(empty.status).not.toBe(500);
    expect((await a.client.fetch('/api/billing/portal', { method: 'POST', json: {}, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('prevents duplicate active recurring card subscriptions (409 already_subscribed) while allowing wallet stacking & top-ups', async () => {
    const te = enforceEnv();
    const { client, user } = await seedUser(te, 'dup-sub@example.com');
    stripeMock();
    await te.env.DB.prepare(
      `INSERT INTO subscriptions (id, user_id, plan_code, billing_mode, stripe_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES ('sub_active_1', ?1, 'sub_monthly', 'stripe_subscription', 'sub_stripe_1', 'active', ?2, ?3, 0, ?2, ?2)`,
    ).bind(user.id, Date.now() - DAY_MS, Date.now() + 20 * DAY_MS).run();

    const dupCard = await checkout(client, { sku: 'sub_annual', paymentChannel: 'card' });
    expect(dupCard.status).toBe(409);
    expect(((await dupCard.json()) as { error: { code: string } }).error.code).toBe('already_subscribed');

    // Wallet prepaid passes and top-ups remain purchasable.
    expect((await checkout(client, { sku: 'sub_annual', paymentChannel: 'wallet' })).status).toBe(200);
    expect((await checkout(client, { sku: 'topup_small', paymentChannel: 'card' })).status).toBe(200);

    // Stacked prepaid pass extending beyond the card subscription must NOT bypass the duplicate card subscription guard or clear activeCardPlan.
    await activatePrepaidPass(te.env.DB, { userId: user.id, planCode: 'sub_quarterly', checkoutSessionId: 'cs_stacked_pass', paymentIntentId: 'pi_stacked' });
    const stackedStatus = await getBillingStatus(te.env, user);
    expect(stackedStatus.subscription?.billingMode).toBe('prepaid_pass');
    expect(stackedStatus.activeCardPlan).toBe('sub_monthly');
    expect((await checkout(client, { sku: 'sub_annual', paymentChannel: 'card' })).status).toBe(409);

    // Once canceled/expired, card subscription checkout is allowed again.
    await te.env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_active_1'").run();
    expect((await checkout(client, { sku: 'sub_annual', paymentChannel: 'card' })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 9. Async queue jobs & ReaderAgent DO mid-stream credit enforcement
// ---------------------------------------------------------------------------------------------------------------
describe('queue jobs & ReaderAgent DO credit gating', () => {
  it('slides & booklist queue jobs enforce requireCredits per part without retrying indefinitely', async () => {
    const te = enforceEnv({ BOOKLIST_ENABLED: 'true' });
    const slidesMsgs: SlidesMessage[] = [];
    const booklistMsgs: BookListMessage[] = [];
    Object.assign(te.env, {
      INDEX_QUEUE: {
        async send(m: SlidesMessage | BookListMessage) {
          if (m.type === 'slides') slidesMsgs.push(m);
          else if (m.type === 'booklist') booklistMsgs.push(m);
        },
        async sendBatch() {},
      },
    });
    const { client, user } = await seedUser(te, 'queue-gate@example.com');
    await grantCredits(te.env.DB, { userId: user.id, kind: 'topup', sourceRef: 'qg:1', credits: 250, expiresAt: null });
    const { book } = (await (await uploadBook(client, 'Queue Gate')).json()) as { book: { id: string } };

    // Start both jobs while funded (passes initial POST admission & prepares sources).
    const sStart = await client.fetch(`/api/books/${book.id}/slides`, { method: 'POST', json: { target: 'OEBPS/text/ch1.xhtml' } });
    expect(sStart.status).toBe(200);
    const bStart = await client.fetch(`/api/books/${book.id}/booklist`, { method: 'POST', json: {} });
    expect(bStart.status).toBe(200);

    // Step 1 prepares source (no AI call yet), queues part 0.
    await handleSlidesMessage(te.env, slidesMsgs.shift()!);
    await handleBookListMessage(te.env, booklistMsgs.shift()!);
    expect(slidesMsgs).toHaveLength(1);
    expect(booklistMsgs).toHaveLength(1);

    // Drain user credits to 0 before part 0 executes.
    await te.env.DB.prepare('UPDATE credit_grants SET remaining_micro = 0 WHERE user_id = ?1').bind(user.id).run();
    const mocked = mockFetch({});
    restoreFetch = mocked.restore;

    // Queue consumer catches 402 HttpError cleanly, marks jobs failed with insufficient_credits, and makes zero LLM calls.
    await handleSlidesMessage(te.env, slidesMsgs.shift()!);
    await handleBookListMessage(te.env, booklistMsgs.shift()!);
    expect(mocked.calls).toHaveLength(0);

    const sState = (await (await client.fetch(`/api/books/${book.id}/slides?target=OEBPS/text/ch1.xhtml`)).json()) as { status: string; errorCode?: string };
    const bState = (await (await client.fetch(`/api/books/${book.id}/booklist`)).json()) as { status: string; errorCode?: string };
    expect(sState).toMatchObject({ status: 'failed', errorCode: 'insufficient_credits' });
    expect(bState).toMatchObject({ status: 'failed', errorCode: 'insufficient_credits' });
  });

  it('ReaderAgent DO aborts mid-stream with insufficient_credits when a tool-call turn exhausts the user balance', async () => {
    const { te, client, scope, bookId } = await setupReaderAgent({ BILLING_MODE: 'enforce' });
    // Grant 11 Credits: enough to admit /api/ask (threshold 10), exhausted by the first model call (36 Credits).
    await grantCredits(te.env.DB, { userId: scope.userId, kind: 'topup', sourceRef: 'do:1', credits: 11, expiresAt: null });

    let llmCalls = 0;
    const mocked = mockFetch({
      'https://llm.test/chat/completions': () => {
        llmCalls++;
        if (llmCalls === 1) {
          // 10,000 output tokens on deepseek-flash = $0.012 = 36 Credits -> depletes all 11 Credits.
          const enc = new TextEncoder();
          const lines = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'read_book_passage', arguments: '{"chapter":0,"start":0}' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10_000 } })}\n\n`,
            'data: [DONE]\n\n',
          ];
          return new Response(
            new ReadableStream({
              start(c) {
                for (const l of lines) c.enqueue(enc.encode(l));
                c.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return sseStream(['Should never be reached']);
      },
    });
    restoreFetch = mocked.restore;

    const res = await client.fetch('/api/ask', { method: 'POST', json: { bookId, question: 'Explain chapter 1', operationId: 'op-mid-exhaust' } });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(llmCalls).toBe(1);
    expect((await getCreditBalance(te.env.DB, scope.userId)).totalMicro).toBe(0);
    expect(events.some((e) => e.event === 'error' && e.data?.code === 'insufficient_credits')).toBe(true);
  });

  it('ReaderAgent DO blocks search_book embedding call when balance is exhausted after model turn 1', async () => {
    const { te, client, scope, bookId } = await setupReaderAgent({ BILLING_MODE: 'enforce' });
    await grantCredits(te.env.DB, { userId: scope.userId, kind: 'topup', sourceRef: 'do:sb1', credits: 11, expiresAt: null });

    let llmCalls = 0;
    const mocked = mockFetch({
      'https://llm.test/chat/completions': () => {
        llmCalls++;
        if (llmCalls === 1) {
          const enc = new TextEncoder();
          const lines = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't_sb', type: 'function', function: { name: 'search_book', arguments: '{"query":"chapter summary"}' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10_000 } })}\n\n`,
            'data: [DONE]\n\n',
          ];
          return new Response(
            new ReadableStream({
              start(c) {
                for (const l of lines) c.enqueue(enc.encode(l));
                c.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return sseStream(['Should never be reached']);
      },
    });
    restoreFetch = mocked.restore;

    const res = await client.fetch('/api/ask', { method: 'POST', json: { bookId, question: 'Search for themes', operationId: 'op-sb-exhaust' } });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(llmCalls).toBe(1);
    const embRows = await rows(te, "SELECT id FROM ai_usage WHERE operation_id = 'op-sb-exhaust' AND feature = 'retrieval_embedding'");
    expect(embRows).toHaveLength(0);
    expect(events.some((e) => e.event === 'error' && e.data?.code === 'insufficient_credits')).toBe(true);
  });

  it('POST /api/billing/sync-session fulfils paid topup, prepaid pass, and subscription sessions idempotently and enforces ownership', async () => {
    const te = enforceEnv({ STRIPE_PRICE_ANNUAL: 'price_sync_annual' });
    const a = await seedUser(te, 'sync-a@example.com');
    const b = await seedUser(te, 'sync-b@example.com');
    const nowSec = Math.floor(Date.now() / 1000);
    const sessions: Record<string, Record<string, unknown>> = {
      cs_test_topup_0001: {
        id: 'cs_test_topup_0001',
        mode: 'payment',
        payment_status: 'paid',
        customer: 'cus_sync_a',
        payment_intent: 'pi_sync_topup_1',
        metadata: { user_id: a.user.id, sku: 'topup_small', billing_mode: 'topup' },
      },
      cs_test_pending_0002: {
        id: 'cs_test_pending_0002',
        mode: 'payment',
        payment_status: 'unpaid',
        customer: 'cus_sync_a',
        metadata: { user_id: a.user.id, sku: 'sub_monthly', billing_mode: 'prepaid_pass' },
      },
      cs_test_sub_0003: {
        id: 'cs_test_sub_0003',
        mode: 'subscription',
        payment_status: 'paid',
        customer: 'cus_sync_a',
        subscription: 'sub_sync_annual_1',
        metadata: { user_id: a.user.id, sku: 'sub_annual', billing_mode: 'stripe_subscription' },
        invoice: {
          id: 'in_sync_annual_1',
          status: 'paid',
          customer: 'cus_sync_a',
          subscription: 'sub_sync_annual_1',
          payment_intent: 'pi_sync_sub_1',
          lines: {
            data: [
              {
                proration: false,
                pricing: { price_details: { price: 'price_sync_annual' } },
                period: { start: nowSec, end: nowSec + 365 * 86400 },
              },
            ],
          },
        },
      },
    };
    const mocked = mockFetch({
      'https://api.stripe.com/v1/checkout/sessions/': (req) => {
        const id = new URL(req.url).pathname.split('/').pop()!;
        const found = sessions[id];
        return found ? Response.json(found) : new Response('not found', { status: 404 });
      },
    });
    restoreFetch = mocked.restore;

    // Cross-user attempt rejected with 404 and zero credits granted to B.
    const stolen = await b.client.fetch('/api/billing/sync-session', { method: 'POST', json: { sessionId: 'cs_test_topup_0001' } });
    expect(stolen.status).toBe(404);
    expect((await getCreditBalance(te.env.DB, b.user.id)).totalMicro).toBe(0);

    // Invalid sessionId rejected with 400.
    expect((await a.client.fetch('/api/billing/sync-session', { method: 'POST', json: { sessionId: 'bad_id' } })).status).toBe(400);

    // Unpaid / delayed session returns pending and grants nothing.
    const pending = await a.client.fetch('/api/billing/sync-session', { method: 'POST', json: { sessionId: 'cs_test_pending_0002' } });
    expect(pending.status).toBe(200);
    expect(((await pending.json()) as { status: string; billing: { credits: { total: number } } })).toMatchObject({ status: 'pending', billing: { credits: { total: 0 } } });

    // Paid top-up syncs immediately, and repeating sync + webhook does NOT double-credit.
    const topupRes = await a.client.fetch('/api/billing/sync-session', { method: 'POST', json: { sessionId: 'cs_test_topup_0001' } });
    expect(topupRes.status).toBe(200);
    expect(((await topupRes.json()) as { status: string; billing: { credits: { topup: number } } })).toMatchObject({ status: 'synced', billing: { credits: { topup: 3000 } } });
    await post(a.client, checkoutPaid({ session: 'cs_test_topup_0001', userId: a.user.id, sku: 'topup_small', mode: 'topup', pi: 'pi_sync_topup_1', customer: 'cus_sync_a' }));
    expect((await getCreditBalance(te.env.DB, a.user.id)).topupMicro).toBe(creditsToMicro(3000));

    // Paid subscription syncs immediately from expanded invoice, and subsequent invoice.paid webhook is idempotent.
    const subRes = await a.client.fetch('/api/billing/sync-session', { method: 'POST', json: { sessionId: 'cs_test_sub_0003' } });
    expect(subRes.status).toBe(200);
    const subBody = (await subRes.json()) as { status: string; billing: { plan: string; credits: { subscription: number; total: number } } };
    expect(subBody).toMatchObject({ status: 'synced', billing: { plan: 'pro', credits: { subscription: 38400, total: 41400 } } });
    await post(a.client, invoicePaid({ invoice: 'in_sync_annual_1', sub: 'sub_sync_annual_1', customer: 'cus_sync_a', userId: a.user.id, plan: 'sub_annual', pi: 'pi_sync_sub_1', startMs: nowSec * 1000, endMs: (nowSec + 365 * 86400) * 1000 }));
    expect((await getCreditBalance(te.env.DB, a.user.id)).subscriptionMicro).toBe(creditsToMicro(38400));
  });

  it('BILLING_ENFORCE_EMAILS enables per-account enforce canary during shadow rollout while keeping other users unblocked', async () => {
    const te = makeEnv({
      BILLING_MODE: 'shadow',
      BILLING_ENFORCE_EMAILS: 'Canary@Example.com',
      BILLING_BYPASS_EMAILS: 'bypass@example.com',
      STRIPE_SECRET_KEY: 'sk_test_audit',
    });
    const canary = await seedUser(te, 'canary@example.com');
    const regular = await seedUser(te, 'regular@example.com');
    const bypass = await seedUser(te, 'bypass@example.com');

    expect((await getBillingStatus(te.env, canary.user)).mode).toBe('enforce');
    expect((await getBillingStatus(te.env, regular.user)).mode).toBe('shadow');
    expect((await getBillingStatus(te.env, bypass.user)).mode).toBe('shadow');

    // Canary is blocked by requireCredits and Free shelf quota; regular user in shadow is not.
    await expect(requireCredits(te.env, canary.user, 'ask')).rejects.toMatchObject({ status: 402, code: 'insufficient_credits' });
    await expect(requireCredits(te.env, regular.user, 'ask')).resolves.toBeUndefined();
    expect(await canEmbedBooks(te.env, canary.user.id)).toBe(false);
    expect(await canEmbedBooks(te.env, regular.user.id)).toBe(true);

    // Canary settles FEFO against credit_grants; regular user only writes shadow ledger.
    await grantCredits(te.env.DB, { userId: canary.user.id, kind: 'topup', sourceRef: 'can:1', credits: 100, expiresAt: null });
    await grantCredits(te.env.DB, { userId: regular.user.id, kind: 'topup', sourceRef: 'reg:1', credits: 100, expiresAt: null });
    const rowC = usage(canary.user.id, { input_tokens: 100_000, output_tokens: 10_000 });
    const rowR = usage(regular.user.id, { input_tokens: 100_000, output_tokens: 10_000 });
    await settleAiUsageCredits(te.env, rowC);
    await settleAiUsageCredits(te.env, rowR);
    expect((await getCreditBalance(te.env.DB, canary.user.id)).totalMicro).toBeLessThan(creditsToMicro(100));
    expect((await getCreditBalance(te.env.DB, regular.user.id)).totalMicro).toBe(creditsToMicro(100));
  });

  it('legal disclosures (/terms and /privacy) document Subscriptions, Credits, Stripe processing and refund/dispute rules in EN and ZH', async () => {
    const te = enforceEnv();
    const anon = new Client(te);
    const termsEn = await (await anon.fetch('/terms')).text();
    const termsZh = await (await anon.fetch('/terms?lang=zh-CN')).text();
    const privacyEn = await (await anon.fetch('/privacy')).text();
    const privacyZh = await (await anon.fetch('/privacy?lang=zh-CN')).text();

    for (const s of ['2026-12-10', 'Paid plans, Credits, renewals and refunds', '3,000 Credits = $1.00', 'Stripe', 'chargeback']) {
      expect(termsEn).toContain(s);
    }
    for (const s of ['2026-12-10', '付费方案、Credits、续费与退款', '3,000 Credits', 'Stripe', 'chargeback']) {
      expect(termsZh).toContain(s);
    }
    for (const s of ['December 10, 2026', 'Billing and subscription records', 'Stripe']) {
      expect(privacyEn).toContain(s);
    }
    for (const s of ['2026 年 12 月 10 日', '账单与订阅记录', 'Stripe']) {
      expect(privacyZh).toContain(s);
    }
  });
});
