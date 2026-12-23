export const MICRO_PER_CREDIT = 1000;
/** $1.00 of peak underlying AI cost = 3,000 Credits (baseline 1,000 Credits = $1.00 face value). */
export const CREDITS_PER_PEAK_USD = 3000;

export type BillingMode = 'off' | 'shadow' | 'enforce';
export type PlanCode = 'sub_monthly' | 'sub_quarterly' | 'sub_annual';
export type TopupCode = 'topup_small' | 'topup_large';
export type BillingSku = PlanCode | TopupCode;
export type PaymentChannel = 'card' | 'wallet';
export type BillableFeature =
  | 'ask'
  | 'ask_summary'
  | 'retrieval_embedding'
  | 'web_search'
  | 'atlas_primary'
  | 'atlas_fallback'
  | 'text_atlas'
  | 'mindmap'
  | 'highlight_mindmap'
  | 'chapter_slides'
  | 'chapter_podcast'
  | 'booklist'
  | 'pdf_ocr';

export interface SkuSpec {
  sku: BillingSku;
  kind: 'subscription' | 'topup';
  priceCents: number;
  credits: number;
  months: number;
  durationDays: number;
  creditsPerUsd: number;
}

export const BILLING_CATALOG: Readonly<Record<BillingSku, SkuSpec>> = {
  sub_monthly: {
    sku: 'sub_monthly',
    kind: 'subscription',
    priceCents: 499,
    credits: 3200,
    months: 1,
    durationDays: 31,
    creditsPerUsd: 641,
  },
  sub_quarterly: {
    sku: 'sub_quarterly',
    kind: 'subscription',
    priceCents: 1299,
    credits: 9600,
    months: 3,
    durationDays: 92,
    creditsPerUsd: 739,
  },
  sub_annual: {
    sku: 'sub_annual',
    kind: 'subscription',
    priceCents: 3999,
    credits: 38400,
    months: 12,
    durationDays: 366,
    creditsPerUsd: 960,
  },
  topup_small: {
    sku: 'topup_small',
    kind: 'topup',
    priceCents: 500,
    credits: 3000,
    months: 0,
    durationDays: 0,
    creditsPerUsd: 600,
  },
  topup_large: {
    sku: 'topup_large',
    kind: 'topup',
    priceCents: 1500,
    credits: 9300,
    months: 0,
    durationDays: 0,
    creditsPerUsd: 620,
  },
};

export const PLAN_SKUS: readonly PlanCode[] = ['sub_monthly', 'sub_quarterly', 'sub_annual'];
export const TOPUP_SKUS: readonly TopupCode[] = ['topup_small', 'topup_large'];

/** Uniform per-account cloud storage anti-abuse cap; book count is unlimited across all plans. */
export const SHELF_LIMITS = {
  free: { maxBooks: null as number | null, maxStorageBytes: 5 * 1024 * 1024 * 1024 },
  pro: { maxBooks: null as number | null, maxStorageBytes: 5 * 1024 * 1024 * 1024 },
} as const;

/** Minimum available credits required before admitting a new uncached paid AI request. */
export const FEATURE_ADMISSION_CREDITS: Readonly<Record<BillableFeature, number>> = {
  ask: 10,
  ask_summary: 1,
  retrieval_embedding: 1,
  web_search: 2,
  atlas_primary: 3,
  atlas_fallback: 3,
  text_atlas: 1,
  mindmap: 15,
  highlight_mindmap: 3,
  chapter_slides: 40,
  chapter_podcast: 160,
  booklist: 200,
  pdf_ocr: 1,
};

export const creditsToMicro = (credits: number): number => Math.round(credits * MICRO_PER_CREDIT);
export const microToCredits = (micro: number): number => micro / MICRO_PER_CREDIT;
export const peakUsdToMicro = (usd: number): number => {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  const raw = usd * (CREDITS_PER_PEAK_USD * MICRO_PER_CREDIT);
  const nearest = Math.round(raw);
  // Snap away IEEE-754 addition noise (e.g. 18612.000000000004) without swallowing real fractional charges.
  if (nearest > 0 && raw > nearest && raw - nearest <= nearest * 1e-12) return nearest;
  return Math.ceil(raw);
};

export function formatCredits(credits: number): string {
  if (!Number.isFinite(credits) || credits <= 0) return '0';
  if (credits >= 100) return Math.floor(credits).toLocaleString('en-US');
  return Number(credits.toFixed(1)).toLocaleString('en-US');
}

export interface BillingSubscriptionSummary {
  planCode: PlanCode;
  billingMode: 'stripe_subscription' | 'prepaid_pass';
  status: 'active' | 'past_due' | 'canceled' | 'expired';
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
}

export interface BillingStatus {
  mode: BillingMode;
  bypassed: boolean;
  stripeConfigured: boolean;
  walletEnabled: boolean;
  plan: 'free' | 'pro';
  canUseAi: boolean;
  hasCustomerPortal: boolean;
  activeCardPlan?: PlanCode | null;
  subscription: BillingSubscriptionSummary | null;
  credits: {
    total: number;
    subscription: number;
    topup: number;
    nextExpiryAt: number | null;
  };
  limits: {
    maxBooks: number | null;
    maxStorageBytes: number;
    usedBooks: number;
    usedStorageBytes: number;
  };
}

export interface BillingLedgerItem {
  id: string;
  deltaCredits: number;
  reason: 'grant_subscription' | 'grant_topup' | 'grant_admin' | 'ai_charge' | 'refund_clawback' | 'admin_adjust';
  feature: string | null;
  operationId: string | null;
  balanceAfterCredits: number;
  createdAt: number;
}
