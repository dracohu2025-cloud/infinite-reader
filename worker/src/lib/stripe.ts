import {
  BILLING_CATALOG,
  type BillingSku,
  type PaymentChannel,
  type PlanCode,
} from '../../../shared/billing';
import { getActiveStripeSubscription } from './billing';
import { primaryDatabase } from './readReplication';
import { HttpError, hmacHex, now, safeEqual } from './util';

const STRIPE_API = 'https://api.stripe.com/v1';

export function stripeConfigured(env: Pick<Env, 'STRIPE_SECRET_KEY'>): boolean {
  return Boolean(env.STRIPE_SECRET_KEY?.trim());
}

export function stripeWalletEnabled(env: Pick<Env, 'STRIPE_WALLET_ENABLED'>): boolean {
  return env.STRIPE_WALLET_ENABLED !== 'false';
}

function encodeForm(input: Record<string, unknown>, prefix = '', out: [string, string][] = []): [string, string][] {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    const field = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item !== undefined && item !== null) {
          if (typeof item === 'object') encodeForm(item as Record<string, unknown>, `${field}[${index}]`, out);
          else out.push([`${field}[${index}]`, String(item)]);
        }
      });
    } else if (typeof value === 'object') {
      encodeForm(value as Record<string, unknown>, field, out);
    } else {
      out.push([field, String(value)]);
    }
  }
  return out;
}

export async function stripeRequest<T>(
  env: Pick<Env, 'STRIPE_SECRET_KEY'>,
  method: 'GET' | 'POST',
  path: string,
  params?: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<T> {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new HttpError(503, 'billing_not_configured', 'Billing service is not configured.');

  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

  let url = `${STRIPE_API}${path}`;
  let body: string | undefined;
  if (params) {
    const encoded = new URLSearchParams(encodeForm(params)).toString();
    if (method === 'GET') url += encoded ? `?${encoded}` : '';
    else {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = encoded;
    }
  }

  let res: Response;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new HttpError(502, 'stripe_unreachable', 'Payment service is temporarily unavailable.');
  }
  if (!res.ok) {
    // Never forward raw Stripe error details to browsers.
    console.error(JSON.stringify({ message: 'stripe api error', path, status: res.status }));
    throw new HttpError(502, 'stripe_error', 'Payment request failed. Please try again shortly.');
  }
  return (await res.json()) as T;
}

export async function ensureStripeCustomer(
  env: Pick<Env, 'DB' | 'STRIPE_SECRET_KEY'>,
  user: { id: string; email: string; name?: string | null },
): Promise<string> {
  const primary = primaryDatabase(env.DB);
  const existing = await primary
    .prepare('SELECT stripe_customer_id FROM billing_customers WHERE user_id = ?1')
    .bind(user.id)
    .first<{ stripe_customer_id: string }>();
  if (existing?.stripe_customer_id) return existing.stripe_customer_id;

  const created = await stripeRequest<{ id: string }>(
    env,
    'POST',
    '/customers',
    {
      email: user.email,
      ...(user.name ? { name: user.name } : {}),
      metadata: { user_id: user.id },
    },
    `customer:${user.id}`,
  );
  await primary
    .prepare('INSERT OR IGNORE INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, ?2, ?3)')
    .bind(user.id, created.id, now())
    .run();
  const saved = await primary
    .prepare('SELECT stripe_customer_id FROM billing_customers WHERE user_id = ?1')
    .bind(user.id)
    .first<{ stripe_customer_id: string }>();
  return saved?.stripe_customer_id ?? created.id;
}

function configuredPriceId(env: Env, sku: BillingSku): string | null {
  const map: Record<BillingSku, string | undefined> = {
    sub_monthly: env.STRIPE_PRICE_MONTHLY,
    sub_quarterly: env.STRIPE_PRICE_QUARTERLY,
    sub_annual: env.STRIPE_PRICE_ANNUAL,
    topup_small: env.STRIPE_PRICE_TOPUP_SMALL,
    topup_large: env.STRIPE_PRICE_TOPUP_LARGE,
  };
  const val = map[sku]?.trim();
  return val ? val : null;
}

const SKU_NAMES: Record<BillingSku, { zh: string; en: string }> = {
  sub_monthly: { zh: 'Infinite Reader Pro 月订阅（3,200 Credits）', en: 'Infinite Reader Pro Monthly (3,200 Credits)' },
  sub_quarterly: { zh: 'Infinite Reader Pro 季订阅（9,600 Credits）', en: 'Infinite Reader Pro Quarterly (9,600 Credits)' },
  sub_annual: { zh: 'Infinite Reader Pro 年订阅（38,400 Credits）', en: 'Infinite Reader Pro Annual (38,400 Credits)' },
  topup_small: { zh: 'Infinite Reader Credits 补充包 · 3,000 Credits', en: 'Infinite Reader Top-up Pack (3,000 Credits)' },
  topup_large: { zh: 'Infinite Reader Credits 补充包 · 9,300 Credits', en: 'Infinite Reader Top-up Pack (9,300 Credits)' },
};

const PASS_NAMES: Record<PlanCode, { zh: string; en: string }> = {
  sub_monthly: { zh: 'Infinite Reader Pro 月卡 · 30 天（3,200 Credits）', en: 'Infinite Reader Pro Monthly Pass · 30 days (3,200 Credits)' },
  sub_quarterly: { zh: 'Infinite Reader Pro 季卡 · 90 天（9,600 Credits）', en: 'Infinite Reader Pro Quarterly Pass · 90 days (9,600 Credits)' },
  sub_annual: { zh: 'Infinite Reader Pro 年卡 · 365 天（38,400 Credits）', en: 'Infinite Reader Pro Annual Pass · 365 days (38,400 Credits)' },
};

export async function createCheckoutSession(
  env: Env,
  user: { id: string; email: string; name?: string | null },
  opts: { sku: BillingSku; paymentChannel: PaymentChannel; origin: string; returnPath: string; locale: 'zh-CN' | 'en' },
): Promise<{ url: string; sessionId: string }> {
  const spec = BILLING_CATALOG[opts.sku];
  const walletOk = stripeWalletEnabled(env);
  if (spec.kind === 'subscription' && opts.paymentChannel === 'wallet' && !walletOk) {
    throw new HttpError(400, 'wallet_disabled', 'Alipay and WeChat Pay are not enabled on this deployment.');
  }

  const isRecurring = spec.kind === 'subscription' && opts.paymentChannel === 'card';
  if (isRecurring) {
    const existingSub = await getActiveStripeSubscription(primaryDatabase(env.DB), user.id);
    if (existingSub) {
      throw new HttpError(
        409,
        'already_subscribed',
        'You already have an active card subscription. Manage or switch your plan in the billing portal.',
      );
    }
  }
  const customerId = await ensureStripeCustomer(env, user);
  const billingMode = spec.kind === 'topup' ? 'topup' : isRecurring ? 'stripe_subscription' : 'prepaid_pass';

  const priceId = billingMode === 'prepaid_pass' ? null : configuredPriceId(env, opts.sku);
  const nameEntry = billingMode === 'prepaid_pass' && opts.sku in PASS_NAMES
    ? PASS_NAMES[opts.sku as PlanCode]
    : SKU_NAMES[opts.sku];
  const displayName = opts.locale === 'zh-CN' ? nameEntry.zh : nameEntry.en;

  const lineItem: Record<string, unknown> = priceId
    ? { price: priceId, quantity: 1 }
    : {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: spec.priceCents,
          product_data: { name: displayName },
          ...(isRecurring
            ? {
                recurring: {
                  interval: spec.months === 12 ? 'year' : 'month',
                  ...(spec.months === 3 ? { interval_count: 3 } : {}),
                },
              }
            : {}),
        },
      };

  const paymentMethodTypes = isRecurring
    ? ['card']
    : spec.kind === 'subscription'
      ? ['alipay', 'wechat_pay']
      : walletOk
        ? ['card', 'alipay', 'wechat_pay']
        : ['card'];

  const safePath = opts.returnPath.startsWith('/') && !opts.returnPath.startsWith('//') ? opts.returnPath : '/shelf';
  const joiner = safePath.includes('?') ? '&' : '?';

  const params: Record<string, unknown> = {
    mode: isRecurring ? 'subscription' : 'payment',
    customer: customerId,
    client_reference_id: user.id,
    payment_method_types: paymentMethodTypes,
    line_items: [lineItem],
    success_url: `${opts.origin}${safePath}${joiner}billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${opts.origin}${safePath}${joiner}billing=canceled`,
    locale: opts.locale === 'zh-CN' ? 'zh' : 'en',
    metadata: {
      user_id: user.id,
      sku: opts.sku,
      billing_mode: billingMode,
    },
  };

  if (paymentMethodTypes.includes('wechat_pay')) {
    params.payment_method_options = { wechat_pay: { client: 'web' } };
  }
  if (isRecurring) {
    params.subscription_data = {
      metadata: {
        user_id: user.id,
        plan_code: opts.sku,
      },
    };
  }

  const session = await stripeRequest<{ id: string; url?: string }>(env, 'POST', '/checkout/sessions', params);
  if (!session.url) throw new HttpError(502, 'stripe_error', 'Could not create checkout link.');
  return { url: session.url, sessionId: session.id };
}

export async function createPortalSession(
  env: Pick<Env, 'DB' | 'STRIPE_SECRET_KEY' | 'STRIPE_PORTAL_CONFIGURATION'>,
  userId: string,
  returnUrl: string,
): Promise<{ url: string }> {
  const primary = primaryDatabase(env.DB);
  const row = await primary
    .prepare('SELECT stripe_customer_id FROM billing_customers WHERE user_id = ?1')
    .bind(userId)
    .first<{ stripe_customer_id: string }>();
  if (!row?.stripe_customer_id) {
    throw new HttpError(404, 'no_billing_account', 'No billing account found.');
  }
  const configuration = env.STRIPE_PORTAL_CONFIGURATION?.trim();
  const session = await stripeRequest<{ url?: string }>(env, 'POST', '/billing_portal/sessions', {
    customer: row.stripe_customer_id,
    return_url: returnUrl,
    ...(configuration ? { configuration } : {}),
  });
  if (!session.url) throw new HttpError(502, 'stripe_error', 'Could not open billing portal.');
  return { url: session.url };
}

/** Verify Stripe Webhook HMAC-SHA256 signature (`Stripe-Signature: t=...,v1=...`) with replay tolerance. */
export async function verifyStripeSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | undefined,
  toleranceSec = 300,
  nowMs = now(),
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1' && v) signatures.push(v);
  }
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts) || ts <= 0 || signatures.length === 0) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSec) return false;

  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  return signatures.some((sig) => safeEqual(sig, expected));
}

export function planCodeFromStripePrice(env: Env, priceId: string | null | undefined): PlanCode | null {
  if (!priceId) return null;
  if (env.STRIPE_PRICE_MONTHLY && priceId === env.STRIPE_PRICE_MONTHLY.trim()) return 'sub_monthly';
  if (env.STRIPE_PRICE_QUARTERLY && priceId === env.STRIPE_PRICE_QUARTERLY.trim()) return 'sub_quarterly';
  if (env.STRIPE_PRICE_ANNUAL && priceId === env.STRIPE_PRICE_ANNUAL.trim()) return 'sub_annual';
  return null;
}

function extractStripeId(val: unknown): string | null {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val && typeof val === 'object' && 'id' in val && typeof (val as { id?: unknown }).id === 'string') {
    const id = (val as { id: string }).id.trim();
    return id || null;
  }
  return null;
}

export async function fetchCheckoutSession(
  env: Pick<Env, 'STRIPE_SECRET_KEY'>,
  sessionId: string,
): Promise<Record<string, unknown>> {
  return await stripeRequest<Record<string, unknown>>(
    env,
    'GET',
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { expand: ['invoice'] },
  );
}

/** Look up an invoice's payment intent via Stripe API when webhook omits Invoice.payment_intent (2025-03-31.basil+). */
export async function fetchInvoicePaymentIntent(
  env: Pick<Env, 'STRIPE_SECRET_KEY'>,
  invoiceId: string,
): Promise<string | null> {
  const inv = await stripeRequest<{
    payment_intent?: unknown;
    payments?: { data?: Array<{ payment?: { type?: string; payment_intent?: unknown } }> };
  }>(env, 'GET', `/invoices/${encodeURIComponent(invoiceId)}`, { expand: ['payments'] });
  const direct = extractStripeId(inv.payment_intent);
  if (direct) return direct;
  for (const item of inv.payments?.data ?? []) {
    const pi = extractStripeId(item.payment?.payment_intent);
    if (pi) return pi;
  }
  return null;
}

/** Resolve invoice IDs associated with a PaymentIntent on Stripe API >= 2025-03-31.basil. */
export async function fetchInvoicesByPaymentIntent(
  env: Pick<Env, 'STRIPE_SECRET_KEY'>,
  paymentIntentId: string,
): Promise<string[]> {
  const res = await stripeRequest<{ data?: Array<{ invoice?: unknown }> }>(env, 'GET', '/invoice_payments', {
    payment: { type: 'payment_intent', payment_intent: paymentIntentId },
    limit: 10,
  });
  const ids: string[] = [];
  for (const item of res.data ?? []) {
    const id = extractStripeId(item.invoice);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function planCodeFromInterval(interval: string | undefined, intervalCount: number | undefined): PlanCode | null {
  if (interval === 'year') return 'sub_annual';
  if (interval === 'month' && intervalCount === 3) return 'sub_quarterly';
  if (interval === 'month' && (!intervalCount || intervalCount === 1)) return 'sub_monthly';
  return null;
}
