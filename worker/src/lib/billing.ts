import {
  BILLING_CATALOG,
  FEATURE_ADMISSION_CREDITS,
  SHELF_LIMITS,
  creditsToMicro,
  microToCredits,
  peakUsdToMicro,
  type BillableFeature,
  type BillingLedgerItem,
  type BillingMode,
  type BillingStatus,
  type BillingSubscriptionSummary,
  type PlanCode,
} from '../../../shared/billing';
import { billablePeakUsd, type UsageRow } from './costPricing';
import { primaryDatabase } from './readReplication';
import { HttpError, newId, now } from './util';

export const DAY_MS = 24 * 3600 * 1000;

export function billingMode(env: Pick<Env, 'BILLING_MODE'>): BillingMode {
  const raw = (env.BILLING_MODE ?? '').trim().toLowerCase();
  if (raw === 'enforce' || raw === 'shadow') return raw;
  return 'off';
}

export function isBillingBypassed(email: string | null | undefined, env: Partial<Pick<Env, 'BILLING_BYPASS_EMAILS'>>): boolean {
  const normalized = (email ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return (env.BILLING_BYPASS_EMAILS ?? '')
    .split(',')
    .some((entry) => entry.trim().toLowerCase() === normalized);
}

export function isBillingEnforceCanary(email: string | null | undefined, env: Partial<Pick<Env, 'BILLING_ENFORCE_EMAILS'>>): boolean {
  const normalized = (email ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return (env.BILLING_ENFORCE_EMAILS ?? '')
    .split(',')
    .some((entry) => entry.trim().toLowerCase() === normalized);
}

/** Resolve effective billing mode for a specific user (enables per-email enforce canary during shadow rollout). */
export function effectiveBillingMode(
  env: Pick<Env, 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  email?: string | null,
): BillingMode {
  const mode = billingMode(env);
  if (mode === 'shadow' && email && !isBillingBypassed(email, env) && isBillingEnforceCanary(email, env)) {
    return 'enforce';
  }
  return mode;
}

interface SubRow {
  id: string;
  user_id: string;
  plan_code: PlanCode;
  billing_mode: 'stripe_subscription' | 'prepaid_pass';
  stripe_subscription_id: string | null;
  stripe_checkout_session_id: string | null;
  status: 'active' | 'past_due' | 'canceled' | 'expired';
  current_period_start: number;
  current_period_end: number;
  cancel_at_period_end: number;
}

interface GrantRow {
  id: string;
  kind: 'subscription' | 'topup' | 'admin_grant';
  remaining_micro: number;
  expires_at: number | null;
  created_at: number;
}

export interface CreditBalance {
  totalMicro: number;
  subscriptionMicro: number;
  topupMicro: number;
  nextExpiryAt: number | null;
}

export async function getCreditBalance(db: D1Database, userId: string, at = now()): Promise<CreditBalance> {
  const primary = primaryDatabase(db);
  const rows = await primary
    .prepare(
      `SELECT kind, remaining_micro, expires_at
       FROM credit_grants
       WHERE user_id = ?1
         AND revoked_at IS NULL
         AND remaining_micro > 0
         AND starts_at <= ?2
         AND (expires_at IS NULL OR expires_at > ?2)`,
    )
    .bind(userId, at)
    .all<{ kind: string; remaining_micro: number; expires_at: number | null }>();

  let subscriptionMicro = 0;
  let topupMicro = 0;
  let nextExpiryAt: number | null = null;
  for (const r of rows.results) {
    if (r.expires_at === null) {
      topupMicro += r.remaining_micro;
    } else {
      subscriptionMicro += r.remaining_micro;
      if (nextExpiryAt === null || r.expires_at < nextExpiryAt) nextExpiryAt = r.expires_at;
    }
  }
  return {
    totalMicro: subscriptionMicro + topupMicro,
    subscriptionMicro,
    topupMicro,
    nextExpiryAt,
  };
}

export async function getActiveStripeSubscription(db: D1Database, userId: string, at = now()): Promise<SubRow | null> {
  const primary = primaryDatabase(db);
  return await primary
    .prepare(
      `SELECT * FROM subscriptions
       WHERE user_id = ?1 AND billing_mode = 'stripe_subscription' AND status IN ('active', 'past_due') AND current_period_end > ?2
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, current_period_end DESC
       LIMIT 1`,
    )
    .bind(userId, at)
    .first<SubRow>();
}

export async function getLatestSubscription(db: D1Database, userId: string, at = now()): Promise<SubRow | null> {
  const primary = primaryDatabase(db);
  const active = await primary
    .prepare(
      `SELECT * FROM subscriptions
       WHERE user_id = ?1 AND status IN ('active', 'past_due') AND current_period_end > ?2
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, current_period_end DESC
       LIMIT 1`,
    )
    .bind(userId, at)
    .first<SubRow>();
  if (active) return active;
  return await primary
    .prepare(`SELECT * FROM subscriptions WHERE user_id = ?1 ORDER BY current_period_end DESC, updated_at DESC LIMIT 1`)
    .bind(userId)
    .first<SubRow>();
}

function isSubscriptionActive(sub: SubRow | null, at: number): sub is SubRow {
  return !!sub && (sub.status === 'active' || sub.status === 'past_due') && sub.current_period_end > at;
}

function toSubSummary(sub: SubRow, at: number): BillingSubscriptionSummary {
  const effectiveStatus = (sub.status === 'active' || sub.status === 'past_due') && sub.current_period_end <= at ? 'expired' : sub.status;
  return {
    planCode: sub.plan_code,
    billingMode: sub.billing_mode,
    status: effectiveStatus,
    currentPeriodStart: sub.current_period_start,
    currentPeriodEnd: sub.current_period_end,
    cancelAtPeriodEnd: !!sub.cancel_at_period_end,
  };
}

export async function getBillingStatus(
  env: Pick<Env, 'DB' | 'BILLING_MODE' | 'STRIPE_SECRET_KEY' | 'STRIPE_WALLET_ENABLED'> &
    Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  user: { id: string; email: string },
  at = now(),
): Promise<BillingStatus> {
  const primary = primaryDatabase(env.DB);
  const mode = effectiveBillingMode(env, user.email);
  const bypassed = isBillingBypassed(user.email, env);
  const [sub, activeStripeSub, balance, usage, stripeCustomer, hasStripeSub] = await Promise.all([
    getLatestSubscription(primary, user.id, at),
    getActiveStripeSubscription(primary, user.id, at),
    getCreditBalance(primary, user.id, at),
    primary
      .prepare(`SELECT COUNT(*) AS books, COALESCE(SUM(size_bytes), 0) AS bytes FROM books WHERE user_id = ?1 AND status != 'deleting'`)
      .bind(user.id)
      .first<{ books: number; bytes: number }>(),
    primary
      .prepare('SELECT stripe_customer_id FROM billing_customers WHERE user_id = ?1')
      .bind(user.id)
      .first<{ stripe_customer_id: string }>(),
    primary
      .prepare("SELECT 1 AS x FROM subscriptions WHERE user_id = ?1 AND billing_mode = 'stripe_subscription' LIMIT 1")
      .bind(user.id)
      .first<{ x: number }>(),
  ]);

  const activeSub = isSubscriptionActive(sub, at);
  const plan: 'free' | 'pro' = mode === 'off' || bypassed || activeSub ? 'pro' : 'free';
  const limits = SHELF_LIMITS[plan];
  const hasStripeKey = Boolean(env.STRIPE_SECRET_KEY?.trim());

  return {
    mode,
    bypassed,
    stripeConfigured: hasStripeKey,
    walletEnabled: env.STRIPE_WALLET_ENABLED !== 'false',
    plan,
    canUseAi: mode !== 'enforce' || bypassed || balance.totalMicro > 0,
    hasCustomerPortal: Boolean(hasStripeKey && stripeCustomer?.stripe_customer_id && hasStripeSub),
    activeCardPlan: activeStripeSub?.plan_code ?? null,
    subscription: sub ? toSubSummary(sub, at) : null,
    credits: {
      total: microToCredits(balance.totalMicro),
      subscription: microToCredits(balance.subscriptionMicro),
      topup: microToCredits(balance.topupMicro),
      nextExpiryAt: balance.nextExpiryAt,
    },
    limits: {
      maxBooks: limits.maxBooks,
      maxStorageBytes: limits.maxStorageBytes,
      usedBooks: usage?.books ?? 0,
      usedStorageBytes: usage?.bytes ?? 0,
    },
  };
}

/** Whether newly uploaded books for this user should immediately run BGE-M3 embedding. */
export async function canEmbedBooks(
  env: Pick<Env, 'DB' | 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  userId: string,
  at = now(),
): Promise<boolean> {
  const globalMode = billingMode(env);
  if (globalMode === 'off') return true;
  if (globalMode === 'shadow' && !env.BILLING_ENFORCE_EMAILS?.trim()) return true;
  const primary = primaryDatabase(env.DB);
  const user = await primary.prepare('SELECT email FROM users WHERE id = ?1').bind(userId).first<{ email: string }>();
  if (effectiveBillingMode(env, user?.email) !== 'enforce') return true;
  if (isBillingBypassed(user?.email, env)) return true;
  const [sub, balance] = await Promise.all([
    getLatestSubscription(primary, userId, at),
    getCreditBalance(primary, userId, at),
  ]);
  return isSubscriptionActive(sub, at) || balance.totalMicro > 0;
}

export async function getShelfQuotaLimits(
  env: Pick<Env, 'DB' | 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  user: { id: string; email: string },
  at = now(),
): Promise<{ enforced: boolean; plan: 'free' | 'pro'; maxBooks: number | null; maxStorageBytes: number }> {
  if (effectiveBillingMode(env, user.email) !== 'enforce' || isBillingBypassed(user.email, env)) {
    return { enforced: false, plan: 'pro', ...SHELF_LIMITS.pro };
  }
  const primary = primaryDatabase(env.DB);
  const sub = await getLatestSubscription(primary, user.id, at);
  const plan: 'free' | 'pro' = isSubscriptionActive(sub, at) ? 'pro' : 'free';
  return { enforced: true, plan, ...SHELF_LIMITS[plan] };
}

export async function assertShelfQuota(
  env: Pick<Env, 'DB' | 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  user: { id: string; email: string },
  incomingBytes: number,
  at = now(),
): Promise<void> {
  const quota = await getShelfQuotaLimits(env, user, at);
  if (!quota.enforced) return;
  const primary = primaryDatabase(env.DB);
  const usage = await primary
    .prepare(`SELECT COUNT(*) AS books, COALESCE(SUM(size_bytes), 0) AS bytes FROM books WHERE user_id = ?1 AND status != 'deleting'`)
    .bind(user.id)
    .first<{ books: number; bytes: number }>();
  const usedBooks = usage?.books ?? 0;
  const usedBytes = usage?.bytes ?? 0;
  if (quota.maxBooks !== null && usedBooks + 1 > quota.maxBooks) {
    throw new HttpError(403, 'book_limit_reached', 'You have reached your bookshelf limit. Please delete older books to free up space.', {
      plan: quota.plan,
      usedBooks,
      maxBooks: quota.maxBooks,
      usedStorageBytes: usedBytes,
      maxStorageBytes: quota.maxStorageBytes,
    });
  }
  if (usedBytes + incomingBytes > quota.maxStorageBytes) {
    throw new HttpError(403, 'storage_limit_reached', 'You have reached the cloud storage limit. Please delete older books to free up space.', {
      plan: quota.plan,
      usedBooks,
      maxBooks: quota.maxBooks,
      usedStorageBytes: usedBytes,
      maxStorageBytes: quota.maxStorageBytes,
    });
  }
}

export async function requireCredits(
  env: Pick<Env, 'DB' | 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  user: { id: string; email?: string | null },
  feature: BillableFeature,
  opts: { minCredits?: number } = {},
): Promise<void> {
  const globalMode = billingMode(env);
  if (globalMode === 'off') return;
  if (globalMode === 'shadow' && !env.BILLING_ENFORCE_EMAILS?.trim()) return;
  const primary = primaryDatabase(env.DB);
  let email = user.email;
  if (email === undefined) {
    const row = await primary.prepare('SELECT email FROM users WHERE id = ?1').bind(user.id).first<{ email: string }>();
    email = row?.email ?? null;
  }
  if (effectiveBillingMode(env, email) !== 'enforce') return;
  if (isBillingBypassed(email, env)) return;

  const minCredits = opts.minCredits ?? FEATURE_ADMISSION_CREDITS[feature];
  const requiredMicro = creditsToMicro(minCredits);
  const balance = await getCreditBalance(primary, user.id);
  if (balance.totalMicro < requiredMicro || balance.totalMicro <= 0) {
    throw new HttpError(402, 'insufficient_credits', 'Credits balance is insufficient. Please subscribe or purchase a credit pack.', {
      feature,
      availableCredits: microToCredits(balance.totalMicro),
      requiredCredits: minCredits,
    });
  }
}

export interface GrantParams {
  userId: string;
  kind: 'subscription' | 'topup' | 'admin_grant';
  sourceRef: string;
  subscriptionId?: string | null;
  paymentIntentId?: string | null;
  credits: number;
  startsAt?: number;
  expiresAt: number | null;
}

/** Idempotently issue a credit grant and append its corresponding ledger entry. */
export async function grantCredits(
  db: D1Database,
  params: GrantParams,
): Promise<{ granted: boolean; grantId: string | null; balanceMicro: number }> {
  const primary = primaryDatabase(db);
  const t = now();
  const startsAt = params.startsAt ?? t;
  const micro = creditsToMicro(params.credits);
  if (micro <= 0) {
    const bal = await getCreditBalance(primary, params.userId, t);
    return { granted: false, grantId: null, balanceMicro: bal.totalMicro };
  }
  const grantId = newId();
  const inserted = await primary
    .prepare(
      `INSERT OR IGNORE INTO credit_grants
       (id, user_id, kind, source_ref, subscription_id, payment_intent_id, initial_micro, remaining_micro, starts_at, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9, ?10)`,
    )
    .bind(
      grantId,
      params.userId,
      params.kind,
      params.sourceRef,
      params.subscriptionId ?? null,
      params.paymentIntentId ?? null,
      micro,
      startsAt,
      params.expiresAt,
      t,
    )
    .run();

  const bal = await getCreditBalance(primary, params.userId, t);
  if (inserted.meta.changes !== 1) {
    return { granted: false, grantId: null, balanceMicro: bal.totalMicro };
  }

  const reason =
    params.kind === 'subscription' ? 'grant_subscription' : params.kind === 'topup' ? 'grant_topup' : 'grant_admin';
  await primary
    .prepare(
      `INSERT OR IGNORE INTO credit_ledger
       (id, user_id, delta_micro, reason, idempotency_key, balance_after_micro, settled_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    )
    .bind(newId(), params.userId, micro, reason, `grant:${params.sourceRef}`, bal.totalMicro, t)
    .run();

  return { granted: true, grantId, balanceMicro: bal.totalMicro };
}

const STALE_CLAIM_MS = 60_000;

/**
 * Settle an AI usage row into Credits in FEFO order.
 * Idempotent per ai_usage.id via credit_ledger.idempotency_key.
 */
export async function settleAiUsageCredits(
  env: Pick<Env, 'DB' | 'BILLING_MODE'> & Partial<Pick<Env, 'BILLING_BYPASS_EMAILS' | 'BILLING_ENFORCE_EMAILS'>>,
  row: UsageRow & { user_id: string | null },
): Promise<{ chargedMicro: number }> {
  const globalMode = billingMode(env);
  if (globalMode === 'off' || !row.user_id || row.feature === 'index_embedding' || row.feature === 'douban_lookup') return { chargedMicro: 0 };

  const peakUsd = billablePeakUsd(row);
  if (peakUsd === null || peakUsd <= 0) return { chargedMicro: 0 };
  const chargeMicro = peakUsdToMicro(peakUsd);
  if (chargeMicro <= 0) return { chargedMicro: 0 };

  const primary = primaryDatabase(env.DB);
  const userRow = await primary.prepare('SELECT email FROM users WHERE id = ?1').bind(row.user_id).first<{ email: string }>();
  if (!userRow) return { chargedMicro: 0 };
  const mode = effectiveBillingMode(env, userRow.email);
  if (mode === 'enforce' && isBillingBypassed(userRow.email, env)) return { chargedMicro: 0 };

  const idempotencyKey = `ai:${row.id}`;
  const t = now();

  if (mode === 'shadow') {
    const bal = await getCreditBalance(primary, row.user_id, t);
    const ins = await primary
      .prepare(
        `INSERT OR IGNORE INTO credit_ledger
         (id, user_id, delta_micro, reason, idempotency_key, ai_usage_id, operation_id, feature, peak_cost_usd, balance_after_micro, settled_at, created_at)
         VALUES (?1, ?2, ?3, 'ai_charge', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
      )
      .bind(newId(), row.user_id, -chargeMicro, idempotencyKey, row.id, row.operation_id, row.feature, peakUsd, bal.totalMicro, t)
      .run();
    return { chargedMicro: ins.meta.changes === 1 ? chargeMicro : 0 };
  }

  // Atomically claim settlement before touching credit_grants; unsettled stale/failed claims remain recoverable.
  const claim = await primary
    .prepare(
      `INSERT OR IGNORE INTO credit_ledger
       (id, user_id, delta_micro, reason, idempotency_key, ai_usage_id, operation_id, feature, peak_cost_usd, balance_after_micro, settled_at, created_at)
       VALUES (?1, ?2, 0, 'ai_charge', ?3, ?4, ?5, ?6, ?7, 0, NULL, ?8)`,
    )
    .bind(newId(), row.user_id, idempotencyKey, row.id, row.operation_id, row.feature, peakUsd, t)
    .run();
  if (claim.meta.changes !== 1) {
    const existing = await primary
      .prepare('SELECT settled_at, created_at FROM credit_ledger WHERE idempotency_key = ?1')
      .bind(idempotencyKey)
      .first<{ settled_at: number | null; created_at: number }>();
    if (!existing || existing.settled_at !== null || existing.created_at >= t - STALE_CLAIM_MS) {
      return { chargedMicro: 0 };
    }
    const reclaimed = await primary
      .prepare('UPDATE credit_ledger SET created_at = ?2 WHERE idempotency_key = ?1 AND settled_at IS NULL AND created_at < ?3')
      .bind(idempotencyKey, t, t - STALE_CLAIM_MS)
      .run();
    if (reclaimed.meta.changes !== 1) return { chargedMicro: 0 };
  }

  let remaining = chargeMicro;
  let deducted = 0;
  try {
    for (let round = 0; round < 24 && remaining > 0; round++) {
      const grants = await primary
        .prepare(
          `SELECT id, kind, remaining_micro, expires_at, created_at
           FROM credit_grants
           WHERE user_id = ?1
             AND revoked_at IS NULL
             AND remaining_micro > 0
             AND starts_at <= ?2
             AND (expires_at IS NULL OR expires_at > ?2)
           ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, created_at ASC`,
        )
        .bind(row.user_id, t)
        .all<GrantRow>();

      if (grants.results.length === 0) break;
      let conflicted = false;
      for (const grant of grants.results) {
        if (remaining <= 0) break;
        const take = Math.min(grant.remaining_micro, remaining);
        // SQLite evaluates remaining_micro >= take atomically under the write lock, avoiding N-way CAS stampedes.
        const updated = await primary
          .prepare(
            `UPDATE credit_grants
             SET remaining_micro = remaining_micro - ?1
             WHERE id = ?2
               AND revoked_at IS NULL
               AND remaining_micro >= ?1
               AND starts_at <= ?3
               AND (expires_at IS NULL OR expires_at > ?3)`,
          )
          .bind(take, grant.id, t)
          .run();
        if (updated.meta.changes === 1) {
          remaining -= take;
          deducted += take;
        } else {
          conflicted = true;
          break;
        }
      }
      if (!conflicted) break;
    }
  } catch (err) {
    if (deducted === 0) {
      await primary.prepare('DELETE FROM credit_ledger WHERE idempotency_key = ?1 AND settled_at IS NULL').bind(idempotencyKey).run().catch(() => undefined);
    } else {
      const bal = await getCreditBalance(primary, row.user_id, t).catch(() => ({ totalMicro: 0 }));
      await primary
        .prepare('UPDATE credit_ledger SET delta_micro = ?1, balance_after_micro = ?2, settled_at = ?3 WHERE idempotency_key = ?4')
        .bind(-deducted, bal.totalMicro, now(), idempotencyKey)
        .run()
        .catch(() => undefined);
    }
    throw err;
  }

  const finalBalance = await getCreditBalance(primary, row.user_id, t);
  await primary
    .prepare('UPDATE credit_ledger SET delta_micro = ?1, balance_after_micro = ?2, settled_at = ?3 WHERE idempotency_key = ?4')
    .bind(-deducted, finalBalance.totalMicro, now(), idempotencyKey)
    .run();
  return { chargedMicro: deducted };
}

/** Revoke unused credits (and on full refund/dispute, subscription access) tied to a Stripe payment. */
export async function revokeGrantsForPayment(
  db: D1Database,
  opts: { paymentIntentId?: string | null; sourceRef?: string | null; clawbackKey: string; fraction?: number },
): Promise<{ revokedMicro: number; matchedCount: number }> {
  const primary = primaryDatabase(db);
  const t = now();
  const fraction = opts.fraction === undefined ? 1 : opts.fraction;
  if (!Number.isFinite(fraction) || fraction <= 0) return { revokedMicro: 0, matchedCount: 0 };
  const full = fraction >= 1;

  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (opts.paymentIntentId) {
    binds.push(opts.paymentIntentId);
    clauses.push(`payment_intent_id = ?${binds.length}`);
  }
  if (opts.sourceRef) {
    binds.push(opts.sourceRef);
    clauses.push(`source_ref = ?${binds.length}`);
  }
  if (clauses.length === 0) return { revokedMicro: 0, matchedCount: 0 };

  const grants = await primary
    .prepare(
      `SELECT id, user_id, source_ref, subscription_id, initial_micro, remaining_micro, revoked_micro
       FROM credit_grants
       WHERE (${clauses.join(' OR ')}) AND revoked_at IS NULL`,
    )
    .bind(...binds)
    .all<{
      id: string;
      user_id: string;
      source_ref: string;
      subscription_id: string | null;
      initial_micro: number;
      remaining_micro: number;
      revoked_micro: number;
    }>();

  let totalRevoked = 0;
  for (const grant of grants.results) {
    let current: typeof grant | null = grant;
    for (let attempt = 0; attempt < 4 && current; attempt++) {
      const take = full
        ? current.remaining_micro
        : Math.min(current.remaining_micro, Math.max(0, Math.floor(current.initial_micro * fraction) - current.revoked_micro));

      const res = full
        ? await primary
            .prepare(
              `UPDATE credit_grants
               SET remaining_micro = 0, revoked_micro = revoked_micro + ?1, revoked_at = ?2
               WHERE id = ?3 AND remaining_micro = ?1 AND revoked_at IS NULL`,
            )
            .bind(current.remaining_micro, t, current.id)
            .run()
        : take > 0
          ? await primary
              .prepare(
                `UPDATE credit_grants
                 SET remaining_micro = remaining_micro - ?1, revoked_micro = revoked_micro + ?1
                 WHERE id = ?2 AND remaining_micro = ?3 AND revoked_micro = ?4 AND revoked_at IS NULL`,
              )
              .bind(take, current.id, current.remaining_micro, current.revoked_micro)
              .run()
          : { meta: { changes: 1 } };

      if (res.meta.changes === 1) {
        totalRevoked += take;
        if (take > 0) {
          const bal = await getCreditBalance(primary, current.user_id, t);
          await primary
            .prepare(
              `INSERT OR IGNORE INTO credit_ledger
               (id, user_id, delta_micro, reason, idempotency_key, balance_after_micro, settled_at, created_at)
               VALUES (?1, ?2, ?3, 'refund_clawback', ?4, ?5, ?6, ?6)`,
            )
            .bind(newId(), current.user_id, -take, `${opts.clawbackKey}:${current.id}`, bal.totalMicro, t)
            .run();
        }
        if (full) {
          if (current.subscription_id) {
            await primary
              .prepare(`UPDATE subscriptions SET status = 'canceled', updated_at = ?2 WHERE id = ?1 AND status IN ('active', 'past_due')`)
              .bind(current.subscription_id, t)
              .run();
          } else if (current.source_ref.startsWith('cs:')) {
            await primary
              .prepare(
                `UPDATE subscriptions SET status = 'canceled', updated_at = ?2
                 WHERE stripe_checkout_session_id = ?1 AND status IN ('active', 'past_due')`,
              )
              .bind(current.source_ref.slice(3), t)
              .run();
          }
        }
        break;
      }

      current = await primary
        .prepare(
          `SELECT id, user_id, source_ref, subscription_id, initial_micro, remaining_micro, revoked_micro
           FROM credit_grants WHERE id = ?1 AND revoked_at IS NULL`,
        )
        .bind(grant.id)
        .first<typeof grant>();
    }
  }
  return { revokedMicro: totalRevoked, matchedCount: grants.results.length };
}

/** Activate or extend a prepaid period pass (Alipay / WeChat Pay one-time purchase). */
export async function activatePrepaidPass(
  db: D1Database,
  opts: { userId: string; planCode: PlanCode; checkoutSessionId: string; paymentIntentId?: string | null },
): Promise<{ periodStart: number; periodEnd: number; granted: boolean }> {
  const primary = primaryDatabase(db);
  const spec = BILLING_CATALOG[opts.planCode];
  const t = now();
  const existing = await primary
    .prepare('SELECT id, current_period_start, current_period_end FROM subscriptions WHERE stripe_checkout_session_id = ?1')
    .bind(opts.checkoutSessionId)
    .first<{ id: string; current_period_start: number; current_period_end: number }>();
  if (existing) {
    return { periodStart: existing.current_period_start, periodEnd: existing.current_period_end, granted: false };
  }

  const active = await getLatestSubscription(primary, opts.userId, t);
  const baseStart = isSubscriptionActive(active, t) ? active.current_period_end : t;
  const periodEnd = baseStart + spec.durationDays * DAY_MS;

  const newSubId = newId();
  await primary
    .prepare(
      `INSERT OR IGNORE INTO subscriptions
       (id, user_id, plan_code, billing_mode, stripe_checkout_session_id, status, current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'prepaid_pass', ?4, 'active', ?5, ?6, 1, ?7, ?7)`,
    )
    .bind(newSubId, opts.userId, opts.planCode, opts.checkoutSessionId, baseStart, periodEnd, t)
    .run();

  const savedSub = await primary
    .prepare('SELECT id FROM subscriptions WHERE stripe_checkout_session_id = ?1')
    .bind(opts.checkoutSessionId)
    .first<{ id: string }>();

  // Grant credits immediately starting now, valid through the full stacked period end.
  const result = await grantCredits(primary, {
    userId: opts.userId,
    kind: 'subscription',
    sourceRef: `cs:${opts.checkoutSessionId}`,
    subscriptionId: savedSub?.id ?? newSubId,
    paymentIntentId: opts.paymentIntentId ?? null,
    credits: spec.credits,
    startsAt: t,
    expiresAt: periodEnd,
  });

  return { periodStart: baseStart, periodEnd, granted: result.granted };
}

export function parseLedgerCursor(before: number | string | undefined): { ts: number; id: string | null } | null {
  if (typeof before === 'number') {
    return Number.isSafeInteger(before) && before > 0 ? { ts: before, id: null } : null;
  }
  if (typeof before === 'string') {
    const trimmed = before.trim();
    const compound = /^(\d+):([^\s:]{1,128})$/.exec(trimmed);
    if (compound) {
      const ts = Number(compound[1]);
      if (Number.isSafeInteger(ts) && ts > 0) return { ts, id: compound[2]! };
      return null;
    }
    if (/^\d+$/.test(trimmed)) {
      const ts = Number(trimmed);
      return Number.isSafeInteger(ts) && ts > 0 ? { ts, id: null } : null;
    }
  }
  return null;
}

export async function listBillingLedger(
  db: D1Database,
  userId: string,
  opts: { limit?: number; before?: number | string } = {},
): Promise<{ items: BillingLedgerItem[]; nextBefore: string | null }> {
  const primary = primaryDatabase(db);
  const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
  const cursor = parseLedgerCursor(opts.before);
  type Row = {
    id: string;
    delta_micro: number;
    reason: BillingLedgerItem['reason'];
    feature: string | null;
    operation_id: string | null;
    balance_after_micro: number;
    created_at: number;
  };
  const rows = cursor?.id
    ? await primary
        .prepare(
          `SELECT id, delta_micro, reason, feature, operation_id, balance_after_micro, created_at
           FROM credit_ledger
           WHERE user_id = ?1 AND delta_micro != 0 AND settled_at IS NOT NULL
             AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
           ORDER BY created_at DESC, id DESC
           LIMIT ?4`,
        )
        .bind(userId, cursor.ts, cursor.id, limit + 1)
        .all<Row>()
    : cursor
      ? await primary
          .prepare(
            `SELECT id, delta_micro, reason, feature, operation_id, balance_after_micro, created_at
             FROM credit_ledger
             WHERE user_id = ?1 AND delta_micro != 0 AND settled_at IS NOT NULL AND created_at < ?2
             ORDER BY created_at DESC, id DESC
             LIMIT ?3`,
          )
          .bind(userId, cursor.ts, limit + 1)
          .all<Row>()
      : await primary
          .prepare(
            `SELECT id, delta_micro, reason, feature, operation_id, balance_after_micro, created_at
             FROM credit_ledger
             WHERE user_id = ?1 AND delta_micro != 0 AND settled_at IS NOT NULL
             ORDER BY created_at DESC, id DESC
             LIMIT ?2`,
          )
          .bind(userId, limit + 1)
          .all<Row>();

  const slice = rows.results.slice(0, limit);
  const hasMore = rows.results.length > limit;
  const last = slice.at(-1);
  return {
    items: slice.map((r) => ({
      id: r.id,
      deltaCredits: microToCredits(r.delta_micro),
      reason: r.reason,
      feature: r.feature,
      operationId: r.operation_id,
      balanceAfterCredits: microToCredits(r.balance_after_micro),
      createdAt: r.created_at,
    })),
    nextBefore: hasMore && last ? `${last.created_at}:${last.id}` : null,
  };
}
