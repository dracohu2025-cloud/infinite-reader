import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  BILLING_CATALOG,
  type BillingSku,
  type PlanCode,
} from '../../../shared/billing';
import { requestLocale } from '../../../shared/i18n';
import { requireAuth, type AppEnv } from '../auth';
import {
  DAY_MS,
  activatePrepaidPass,
  billingMode,
  getBillingStatus,
  grantCredits,
  listBillingLedger,
  parseLedgerCursor,
  revokeGrantsForPayment,
} from '../lib/billing';
import { primaryDatabase } from '../lib/readReplication';
import {
  createCheckoutSession,
  createPortalSession,
  fetchCheckoutSession,
  fetchInvoicePaymentIntent,
  fetchInvoicesByPaymentIntent,
  planCodeFromInterval,
  planCodeFromStripePrice,
  stripeConfigured,
  verifyStripeSignature,
} from '../lib/stripe';
import { HttpError, baseUrl, enforceRateLimit, newId, now, parseBody } from '../lib/util';
import { enqueueUnindexedBooks } from '../pipeline';

export const billing = new Hono<AppEnv>();
billing.use('*', requireAuth);

const skuSchema = z.enum(['sub_monthly', 'sub_quarterly', 'sub_annual', 'topup_small', 'topup_large']);
const channelSchema = z.enum(['card', 'wallet']).default('card');
const safePath = (p: string | undefined) => (p && p.startsWith('/') && !p.startsWith('//') && !p.includes('\\') ? p : '/shelf');

billing.get('/status', async (c) => {
  const status = await getBillingStatus(c.env, c.get('user'));
  return c.json(status);
});

billing.get('/ledger', async (c) => {
  const limitRaw = Number(c.req.query('limit') ?? 30);
  const beforeRaw = c.req.query('before');
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 30;
  const cursor = parseLedgerCursor(beforeRaw);
  const before = cursor ? (cursor.id ? `${cursor.ts}:${cursor.id}` : cursor.ts) : undefined;
  return c.json(await listBillingLedger(c.env.DB, c.get('user').id, { limit, before }));
});

const rejectTooLarge = () => {
  throw new HttpError(413, 'too_large', 'Request too large');
};

billing.post('/checkout', bodyLimit({ maxSize: 4096, onError: rejectTooLarge }), async (c) => {
  if (billingMode(c.env) === 'off') throw new HttpError(400, 'billing_disabled', 'Billing is not enabled on this deployment.');
  if (!stripeConfigured(c.env)) throw new HttpError(503, 'billing_not_configured', 'Billing service is not configured.');
  const user = c.get('user');
  await enforceRateLimit(primaryDatabase(c.env.DB), `billing:checkout:${user.id}`, 10, 60);
  const body = await parseBody(
    c,
    z.object({
      sku: skuSchema,
      paymentChannel: channelSchema,
      returnPath: z.string().max(300).optional(),
    }),
  );
  const session = await createCheckoutSession(c.env, user, {
    sku: body.sku as BillingSku,
    paymentChannel: body.paymentChannel,
    origin: baseUrl(c),
    returnPath: safePath(body.returnPath),
    locale: requestLocale(c.req.raw),
  });
  return c.json(session);
});

billing.post('/portal', bodyLimit({ maxSize: 4096, onError: rejectTooLarge }), async (c) => {
  if (!stripeConfigured(c.env)) throw new HttpError(503, 'billing_not_configured', 'Billing service is not configured.');
  const user = c.get('user');
  await enforceRateLimit(primaryDatabase(c.env.DB), `billing:portal:${user.id}`, 10, 60);
  const body = await parseBody(c, z.object({ returnPath: z.string().max(300).optional() }).optional());
  const returnUrl = `${baseUrl(c)}${safePath(body?.returnPath)}`;
  return c.json(await createPortalSession(c.env, user.id, returnUrl));
});

billing.post('/sync-session', bodyLimit({ maxSize: 4096, onError: rejectTooLarge }), async (c) => {
  if (billingMode(c.env) === 'off') throw new HttpError(400, 'billing_disabled', 'Billing is not enabled on this deployment.');
  if (!stripeConfigured(c.env)) throw new HttpError(503, 'billing_not_configured', 'Billing service is not configured.');
  const user = c.get('user');
  const db = primaryDatabase(c.env.DB);
  await enforceRateLimit(db, `billing:sync:${user.id}`, 15, 60);
  const body = await parseBody(
    c,
    z.object({ sessionId: z.string().regex(/^cs_[A-Za-z0-9_]{8,128}$/) }).strict(),
  );

  const sessionObj = await fetchCheckoutSession(c.env, body.sessionId);
  const meta = rec(sessionObj.metadata);
  const sessionUserId = str(meta.user_id) ?? str(sessionObj.client_reference_id);
  if (!sessionUserId || sessionUserId !== user.id) {
    throw new HttpError(404, 'not_found', 'Checkout session not found.');
  }

  const paymentStatus = str(sessionObj.payment_status);
  const t = now();
  let syncStatus: 'synced' | 'pending' = 'pending';
  if (paymentStatus === 'paid') {
    const mode = str(sessionObj.mode);
    const sku = str(meta.sku);
    if (mode === 'subscription') {
      const expandedInvoice = rec(sessionObj.invoice);
      if (str(expandedInvoice.id) && str(expandedInvoice.status) === 'paid') {
        const res = await fulfillPaidInvoice(c.env, db, c.executionCtx, expandedInvoice, t, {
          fallbackUserId: user.id,
          fallbackPlanCode: isPlanCode(sku) ? sku : null,
          fallbackSubId: str(sessionObj.subscription),
        });
        if (res === 'processed') syncStatus = 'synced';
      }
    } else {
      const res = await fulfillPaidCheckoutSession(c.env, db, c.executionCtx, sessionObj, t);
      if (res === 'processed') syncStatus = 'synced';
    }
  }

  return c.json({
    status: syncStatus,
    billing: await getBillingStatus(c.env, user),
  });
});

// ---- Stripe Webhook (mounted before originCheck & requireAuth) ------------

export const billingWebhook = new Hono<AppEnv>();

interface StripeEventPayload {
  id?: string;
  type?: string;
  data?: { object?: Record<string, unknown> };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function isPlanCode(v: string | null): v is PlanCode {
  return v === 'sub_monthly' || v === 'sub_quarterly' || v === 'sub_annual';
}

function isBillingSku(v: string | null): v is BillingSku {
  return v !== null && v in BILLING_CATALOG;
}

async function resolveUserIdByCustomer(db: D1Database, customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const row = await db
    .prepare('SELECT user_id FROM billing_customers WHERE stripe_customer_id = ?1')
    .bind(customerId)
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

async function userExists(db: D1Database, userId: string): Promise<boolean> {
  return Boolean(await db.prepare('SELECT id FROM users WHERE id = ?1').bind(userId).first());
}

function isProrationLine(line: Record<string, unknown>): boolean {
  if (line.proration === true) return true;
  const parent = rec(line.parent);
  if (rec(parent.invoice_item_details).proration === true) return true;
  if (rec(parent.subscription_item_details).proration === true) return true;
  const amt = num(line.amount);
  return amt !== null && amt < 0;
}

function pickSubscriptionLine(lines: unknown[]): Record<string, unknown> {
  const parsed = lines.map((l) => rec(l));
  const nonProration = parsed.filter((l) => !isProrationLine(l));
  const pool = nonProration.length > 0 ? nonProration : parsed;
  return pool.find((l) => Boolean(l.price || rec(l.pricing).price_details || l.plan)) ?? pool[0] ?? {};
}

function mapStripeSubStatus(raw: string | null): 'active' | 'past_due' | 'canceled' | 'expired' {
  if (raw === 'active' || raw === 'trialing') return 'active';
  if (raw === 'past_due' || raw === 'unpaid') return 'past_due';
  if (raw === 'canceled') return 'canceled';
  return 'expired';
}

async function fulfillPaidCheckoutSession(
  env: Env,
  db: D1Database,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  obj: Record<string, unknown>,
  t: number,
): Promise<'processed' | 'ignored'> {
  const paymentStatus = str(obj.payment_status);
  const sessionId = str(obj.id);
  const customerId = str(obj.customer);
  const paymentIntentId = str(obj.payment_intent);
  const meta = rec(obj.metadata);
  const sku = str(meta.sku);
  const mode = str(meta.billing_mode);
  let userId = str(meta.user_id) ?? str(obj.client_reference_id);
  if (!userId && customerId) userId = await resolveUserIdByCustomer(db, customerId);

  if (userId && customerId && (await userExists(db, userId))) {
    await db
      .prepare('INSERT OR IGNORE INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, ?2, ?3)')
      .bind(userId, customerId, t)
      .run();
  }

  if (!sessionId || !userId || !isBillingSku(sku) || paymentStatus !== 'paid' || !(await userExists(db, userId))) {
    return 'ignored';
  }
  if (mode === 'topup' || BILLING_CATALOG[sku].kind === 'topup') {
    const spec = BILLING_CATALOG[sku];
    await grantCredits(db, {
      userId,
      kind: 'topup',
      sourceRef: `cs:${sessionId}`,
      paymentIntentId,
      credits: spec.credits,
      startsAt: t,
      expiresAt: null,
    });
    await enqueueUnindexedBooks(env, ctx, userId);
    return 'processed';
  }
  if (mode === 'prepaid_pass' && isPlanCode(sku)) {
    await activatePrepaidPass(db, {
      userId,
      planCode: sku,
      checkoutSessionId: sessionId,
      paymentIntentId,
    });
    await enqueueUnindexedBooks(env, ctx, userId);
    return 'processed';
  }
  // Recurring card subscriptions are fulfilled by invoice.paid so renewals share one idempotent path.
  return 'ignored';
}

async function fulfillPaidInvoice(
  env: Env,
  db: D1Database,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  obj: Record<string, unknown>,
  t: number,
  fallbacks: { fallbackUserId?: string | null; fallbackPlanCode?: PlanCode | null; fallbackSubId?: string | null } = {},
): Promise<'processed' | 'ignored'> {
  const invoiceId = str(obj.id);
  const customerId = str(obj.customer);
  let paymentIntentId = str(obj.payment_intent);
  const paymentsList = Array.isArray(rec(obj.payments).data) ? (rec(obj.payments).data as unknown[]) : [];
  if (!paymentIntentId) {
    for (const p of paymentsList) {
      const pi = str(rec(rec(p).payment).payment_intent);
      if (pi) {
        paymentIntentId = pi;
        break;
      }
    }
  }
  const parent = rec(obj.parent);
  const parentSub = rec(parent.subscription_details);
  const legacySubDetails = rec(obj.subscription_details);
  const stripeSubId = str(obj.subscription) ?? str(parentSub.subscription) ?? fallbacks.fallbackSubId ?? null;
  const lines = Array.isArray(rec(obj.lines).data) ? (rec(obj.lines).data as unknown[]) : [];
  const primaryLine = pickSubscriptionLine(lines);
  const lineMeta = rec(primaryLine.metadata);
  const subMeta = { ...lineMeta, ...rec(legacySubDetails.metadata), ...rec(parentSub.metadata) };

  if (!invoiceId || !stripeSubId) return 'ignored';

  let userId = str(subMeta.user_id) ?? fallbacks.fallbackUserId ?? (await resolveUserIdByCustomer(db, customerId));
  if (!userId) {
    const existingSub = await db
      .prepare('SELECT user_id FROM subscriptions WHERE stripe_subscription_id = ?1')
      .bind(stripeSubId)
      .first<{ user_id: string }>();
    userId = existingSub?.user_id ?? null;
  }

  const priceObj = rec(primaryLine.price ?? rec(primaryLine.pricing).price_details);
  const priceId = str(priceObj.id) ?? str(priceObj.price);
  const recurring = rec(priceObj.recurring ?? primaryLine.plan);
  const rawPlan = str(subMeta.plan_code);
  const planCode: PlanCode | null =
    planCodeFromStripePrice(env, priceId) ??
    planCodeFromInterval(str(recurring.interval) ?? undefined, num(recurring.interval_count) ?? undefined) ??
    (isPlanCode(rawPlan) ? rawPlan : null) ??
    fallbacks.fallbackPlanCode ??
    null;

  if (!userId || !planCode || !(await userExists(db, userId))) return 'ignored';

  if (!paymentIntentId) {
    const linked = await db
      .prepare('SELECT payment_intent_id FROM invoice_payments WHERE invoice_id = ?1')
      .bind(invoiceId)
      .first<{ payment_intent_id: string }>();
    paymentIntentId = linked?.payment_intent_id ?? null;
  }
  const amountPaid = num(obj.amount_paid);
  if (!paymentIntentId && stripeConfigured(env) && amountPaid !== null && amountPaid > 0) {
    paymentIntentId = await fetchInvoicePaymentIntent(env, invoiceId).catch(() => null);
    if (paymentIntentId) {
      await db
        .prepare('INSERT OR IGNORE INTO invoice_payments (invoice_id, payment_intent_id, created_at) VALUES (?1, ?2, ?3)')
        .bind(invoiceId, paymentIntentId, t)
        .run();
    }
  }

  const spec = BILLING_CATALOG[planCode];
  const period = rec(primaryLine.period);
  const pStartSec = num(period.start);
  const pEndSec = num(period.end);
  const periodStart = pStartSec ? pStartSec * 1000 : t;
  const periodEnd = pEndSec && pEndSec * 1000 > periodStart ? pEndSec * 1000 : periodStart + spec.durationDays * DAY_MS;

  if (customerId) {
    await db
      .prepare('INSERT OR IGNORE INTO billing_customers (user_id, stripe_customer_id, created_at) VALUES (?1, ?2, ?3)')
      .bind(userId, customerId, t)
      .run();
  }

  const existing = await db
    .prepare('SELECT id FROM subscriptions WHERE stripe_subscription_id = ?1')
    .bind(stripeSubId)
    .first<{ id: string }>();
  let subRowId: string;
  if (existing) {
    subRowId = existing.id;
    // Guard against out-of-order older invoices rolling back a newer subscription period.
    await db
      .prepare(
        `UPDATE subscriptions
         SET plan_code = CASE WHEN ?4 >= current_period_end THEN ?2 ELSE plan_code END,
             status = CASE WHEN ?4 >= current_period_end THEN 'active' ELSE status END,
             current_period_start = CASE WHEN ?4 >= current_period_end THEN ?3 ELSE current_period_start END,
             current_period_end = MAX(current_period_end, ?4),
             updated_at = ?5
         WHERE id = ?1`,
      )
      .bind(existing.id, planCode, periodStart, periodEnd, t)
      .run();
  } else {
    const insertedId = newId();
    await db
      .prepare(
        `INSERT OR IGNORE INTO subscriptions
         (id, user_id, plan_code, billing_mode, stripe_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'stripe_subscription', ?4, 'active', ?5, ?6, 0, ?7, ?7)`,
      )
      .bind(insertedId, userId, planCode, stripeSubId, periodStart, periodEnd, t)
      .run();
    const saved = await db
      .prepare('SELECT id FROM subscriptions WHERE stripe_subscription_id = ?1')
      .bind(stripeSubId)
      .first<{ id: string }>();
    subRowId = saved?.id ?? insertedId;
  }

  await grantCredits(db, {
    userId,
    kind: 'subscription',
    sourceRef: `inv:${invoiceId}`,
    subscriptionId: subRowId,
    paymentIntentId,
    credits: spec.credits,
    startsAt: Math.min(t, periodStart),
    expiresAt: periodEnd,
  });
  await enqueueUnindexedBooks(env, ctx, userId);
  return 'processed';
}

billingWebhook.post('/', bodyLimit({ maxSize: 256 * 1024, onError: rejectTooLarge }), async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) throw new HttpError(503, 'billing_not_configured', 'Webhook secret is not configured.');

  const rawBody = await c.req.text();
  const sig = c.req.header('stripe-signature');
  if (!(await verifyStripeSignature(secret, rawBody, sig))) {
    throw new HttpError(400, 'invalid_signature', 'Invalid webhook signature.');
  }

  let event: StripeEventPayload;
  try {
    event = JSON.parse(rawBody) as StripeEventPayload;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Malformed webhook payload.');
  }
  const eventId = str(event.id);
  const eventType = str(event.type);
  const obj = rec(event.data?.object);
  if (!eventId || !eventType) throw new HttpError(400, 'invalid_request', 'Missing Stripe event id or type.');

  const db = primaryDatabase(c.env.DB);
  const t = now();
  const inserted = await db
    .prepare(`INSERT OR IGNORE INTO stripe_events (id, type, status, received_at) VALUES (?1, ?2, 'processing', ?3)`)
    .bind(eventId, eventType, t)
    .run();

  if (inserted.meta.changes !== 1) {
    const existing = await db.prepare('SELECT status, received_at FROM stripe_events WHERE id = ?1').bind(eventId).first<{ status: string; received_at: number }>();
    if (existing?.status === 'processed' || existing?.status === 'ignored') {
      return c.json({ received: true, duplicate: true });
    }
    const staleBefore = t - 120_000;
    const reclaim = await db
      .prepare(
        `UPDATE stripe_events
         SET status = 'processing', received_at = ?2, error = NULL
         WHERE id = ?1 AND (status = 'failed' OR (status = 'processing' AND received_at < ?3))`,
      )
      .bind(eventId, t, staleBefore)
      .run();
    if (reclaim.meta.changes !== 1) {
      return c.json({ received: true, duplicate: true });
    }
  }

  let finalStatus: 'processed' | 'ignored' = 'processed';
  try {
    if (eventType === 'checkout.session.completed' || eventType === 'checkout.session.async_payment_succeeded') {
      finalStatus = await fulfillPaidCheckoutSession(c.env, db, c.executionCtx, obj, t);
    } else if (eventType === 'invoice.paid') {
      finalStatus = await fulfillPaidInvoice(c.env, db, c.executionCtx, obj, t);
    } else if (eventType === 'invoice_payment.paid') {
      const invoiceId = str(obj.invoice);
      const paymentIntentId = str(rec(obj.payment).payment_intent);
      if (invoiceId && paymentIntentId) {
        await db
          .prepare('INSERT OR IGNORE INTO invoice_payments (invoice_id, payment_intent_id, created_at) VALUES (?1, ?2, ?3)')
          .bind(invoiceId, paymentIntentId, t)
          .run();
        await db
          .prepare('UPDATE credit_grants SET payment_intent_id = ?1 WHERE source_ref = ?2 AND payment_intent_id IS NULL')
          .bind(paymentIntentId, `inv:${invoiceId}`)
          .run();
      } else {
        finalStatus = 'ignored';
      }
    } else if (eventType === 'invoice.payment_failed') {
      const parentSub = rec(rec(obj.parent).subscription_details);
      const stripeSubId = str(obj.subscription) ?? str(parentSub.subscription);
      if (stripeSubId) {
        await db
          .prepare(`UPDATE subscriptions SET status = 'past_due', updated_at = ?2 WHERE stripe_subscription_id = ?1`)
          .bind(stripeSubId, t)
          .run();
      } else {
        finalStatus = 'ignored';
      }
    } else if (eventType === 'customer.subscription.updated' || eventType === 'customer.subscription.deleted') {
      const stripeSubId = str(obj.id);
      if (!stripeSubId) {
        finalStatus = 'ignored';
      } else {
        const status = eventType === 'customer.subscription.deleted' ? 'canceled' : mapStripeSubStatus(str(obj.status));
        const cancelAt = num(obj.cancel_at);
        const cancelAtEnd = obj.cancel_at_period_end || (cancelAt !== null && cancelAt > 0) ? 1 : 0;
        const items = Array.isArray(rec(obj.items).data) ? (rec(obj.items).data as unknown[]) : [];
        const firstItem = rec(items[0]);
        const itemPrice = rec(firstItem.price ?? firstItem.plan);
        const itemPriceId = str(itemPrice.id) ?? str(itemPrice.price);
        const itemRecurring = rec(itemPrice.recurring ?? firstItem.plan);
        const updatedPlan =
          planCodeFromStripePrice(c.env, itemPriceId) ??
          planCodeFromInterval(str(itemRecurring.interval) ?? undefined, num(itemRecurring.interval_count) ?? undefined);
        const pStartSec = num(obj.current_period_start) ?? num(firstItem.current_period_start);
        const pEndSec = num(obj.current_period_end) ?? num(firstItem.current_period_end);

        const existing = await db
          .prepare('SELECT id, plan_code, current_period_start, current_period_end FROM subscriptions WHERE stripe_subscription_id = ?1')
          .bind(stripeSubId)
          .first<{ id: string; plan_code: PlanCode; current_period_start: number; current_period_end: number }>();
        if (existing) {
          await db
            .prepare(
              `UPDATE subscriptions
               SET plan_code = ?2, status = ?3, cancel_at_period_end = ?4, current_period_start = ?5, current_period_end = ?6, updated_at = ?7
               WHERE id = ?1`,
            )
            .bind(
              existing.id,
              updatedPlan ?? existing.plan_code,
              status,
              cancelAtEnd,
              pStartSec ? pStartSec * 1000 : existing.current_period_start,
              pEndSec ? pEndSec * 1000 : existing.current_period_end,
              t,
            )
            .run();
        } else {
          finalStatus = 'ignored';
        }
      }
    } else if (eventType === 'charge.refunded' || eventType === 'charge.dispute.created') {
      const chargeId = str(obj.id) ?? eventId;
      const paymentIntentId = str(obj.payment_intent);
      const invoiceId = str(obj.invoice);
      const isDispute = eventType === 'charge.dispute.created';
      const amount = num(obj.amount);
      const amountRefunded = num(obj.amount_refunded);
      const isFull =
        isDispute ||
        obj.refunded === true ||
        amount === null ||
        amountRefunded === null ||
        amount <= 0 ||
        amountRefunded >= amount;
      const fraction = isFull ? 1 : Math.max(0, Math.min(1, amountRefunded / amount));
      const clawbackKey = isDispute
        ? `dispute:${chargeId}`
        : isFull
          ? `refund:${chargeId}`
          : `refund:${chargeId}:${amountRefunded}`;

      const firstPass = await revokeGrantsForPayment(db, {
        paymentIntentId,
        sourceRef: invoiceId ? `inv:${invoiceId}` : null,
        clawbackKey,
        fraction,
      });

      if (firstPass.matchedCount === 0 && !invoiceId && paymentIntentId && stripeConfigured(c.env)) {
        // On Stripe API >= 2025-03-31.basil, Charge.invoice is omitted; resolve via /v1/invoice_payments if needed.
        const unlinked = await db
          .prepare(`SELECT 1 AS x FROM credit_grants WHERE kind = 'subscription' AND payment_intent_id IS NULL AND revoked_at IS NULL LIMIT 1`)
          .first<{ x: number }>();
        if (unlinked) {
          const invoiceIds = await fetchInvoicesByPaymentIntent(c.env, paymentIntentId);
          for (const invId of invoiceIds) {
            await db
              .prepare('UPDATE credit_grants SET payment_intent_id = ?1 WHERE source_ref = ?2 AND payment_intent_id IS NULL')
              .bind(paymentIntentId, `inv:${invId}`)
              .run();
            await revokeGrantsForPayment(db, {
              sourceRef: `inv:${invId}`,
              clawbackKey,
              fraction,
            });
          }
        }
      }
    } else {
      finalStatus = 'ignored';
    }

    await db
      .prepare('UPDATE stripe_events SET status = ?2, processed_at = ?3 WHERE id = ?1')
      .bind(eventId, finalStatus, now())
      .run();
    return c.json({ received: true, status: finalStatus });
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 400) : 'webhook_processing_error';
    await db
      .prepare(`UPDATE stripe_events SET status = 'failed', error = ?2, processed_at = ?3 WHERE id = ?1`)
      .bind(eventId, msg, now())
      .run();
    console.error(JSON.stringify({ message: 'stripe webhook failed', eventId, eventType, error: msg }));
    throw new HttpError(500, 'webhook_failed', 'Webhook processing failed.');
  }
});
