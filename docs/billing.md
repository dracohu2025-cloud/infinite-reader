# Subscription & Credits Billing (Stripe)

Infinite Reader supports a hybrid **Subscription + Credits Top-up Pack** monetization model powered by Stripe and Cloudflare D1. Self-hosted and open-source deployments default to `BILLING_MODE="off"`, requiring zero Stripe configuration.

## Plans & Credit Standard

- **Credit conversion**: `$1.00` of peak upstream AI cost = **`3,000 Credits`** (stored internally as integer `micro_credits`, where `1 Credit = 1,000 micro_credits`).
- **Peak-rate normalization**: Deductions always use deterministic peak list rates from `worker/src/lib/costPricing.ts` (`billablePeakUsd`), avoiding time-of-day price swings.
- **Zero-credit actions**: Cached results (saved maps, mind maps, slides, book lists, chat history), `index_embedding` for active subscribers, and upstream failures without confirmed usage cost `0 Credits`.

| SKU | Price (USD) | Credits | Delivery & Expiry |
| --- | --- | --- | --- |
| Free | `$0` | `0` | Unlimited book count (5 GB storage cap); uploads skip BGE-M3 embedding (0 tokens); all AI tools locked |
| `sub_monthly` | `$4.99 / mo` | `3,200` | Full period granted upfront; expires at period end |
| `sub_quarterly` | `$12.99 / qtr` | `9,600` | Full period granted upfront; expires at period end |
| `sub_annual` | `$39.99 / yr` | `38,400` | Full period granted upfront; expires at period end |
| `topup_small` | `$5.00` | `3,000` | One-time; never expires |
| `topup_large` | `$15.00` | `9,300` | One-time; never expires |

All accounts share an **unlimited book count** (subject to a 5 GB per-account cloud storage anti-abuse cap). Active Pro plans and positive Credits balances automatically backfill BGE-M3 embeddings for books uploaded while on the Free plan.

## Payment Channels

- **Card / Apple Pay / Google Pay**: Stripe Checkout `mode: "subscription"` (auto-renewing, managed via Stripe Customer Portal).
- **Alipay / WeChat Pay**: Stripe Checkout `mode: "payment"` prepaid passes (`1 / 3 / 12` months stacked on any active end date; requires enabling Alipay & WeChat Pay in Stripe Dashboard and `STRIPE_WALLET_ENABLED="true"`).
- **Top-up Packs**: One-time `mode: "payment"` supporting cards, Alipay, and WeChat Pay.

## Architecture & Consistency

- **D1 migration**: `worker/migrations/0009_billing.sql` (`billing_customers`, `subscriptions`, `credit_grants`, `credit_ledger`, `stripe_events`).
- **FEFO consumption**: `settleAiUsageCredits()` in `worker/src/lib/billing.ts` drains expiring subscription grants before perpetual top-up grants using optimistic compare-and-set updates and unique `ai:<ai_usage_id>` ledger idempotency keys.
- **Primary database routing**: All billing queries, admission checks, and settlements read/write `primaryDatabase(env.DB)` directly.
- **Webhook security**: `POST /api/billing/webhook` is mounted before browser `originCheck`, verifies HMAC-SHA256 `Stripe-Signature` with a 5-minute replay window, and deduplicates events in `stripe_events` plus `credit_grants.source_ref`.

## Rollout Modes & Deployment

1. Apply D1 migration before deploying the Worker:
   ```bash
   cd worker
   npm run db:migrate:remote
   ```
2. Configure Worker secrets (never commit keys):
   ```bash
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   npx wrangler secret put BILLING_BYPASS_EMAILS   # optional comma-separated bypass list
   npx wrangler secret put BILLING_ENFORCE_EMAILS  # optional canary emails enforced while BILLING_MODE="shadow"
   ```
3. Optional: create matching recurring/one-time Prices in Stripe Dashboard and set `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_QUARTERLY`, `STRIPE_PRICE_ANNUAL`, `STRIPE_PRICE_TOPUP_SMALL`, `STRIPE_PRICE_TOPUP_LARGE` in `worker/wrangler.jsonc` (when omitted, Stripe Checkout uses inline `price_data` automatically). On multi-product Stripe accounts, you can also create a dedicated Customer Portal configuration (`bpc_...`) with plan switching enabled and set `STRIPE_PORTAL_CONFIGURATION` in `worker/wrangler.jsonc`.
4. Register the webhook endpoint `https://ereader.space/api/billing/webhook` in Stripe Dashboard with events:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `invoice.paid`
   - `invoice_payment.paid`
   - `invoice.payment_failed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `charge.refunded`
   - `charge.dispute.created`
   > Note: `invoice_payment.paid` (plus `/v1/invoices/:id?expand[]=payments` and `/v1/invoice_payments` fallbacks) ensures refunds and disputes link back to subscription grants even on Stripe API `>= 2025-03-31.basil` where `Invoice.payment_intent` and `Charge.invoice` were removed. Upon redirect from Stripe Checkout (`?billing=success&session_id=...`), the client also calls `POST /api/billing/sync-session` to fulfill paid sessions immediately without waiting on webhook latency (sharing the same idempotent `cs:` / `inv:` keys).
5. Staged activation via `BILLING_MODE` in `worker/wrangler.jsonc`:
   - `off` — disabled (open-source default).
   - `shadow` — settles real Credits into `credit_ledger` for auditing without blocking requests (accounts listed in `BILLING_ENFORCE_EMAILS` experience full `enforce` behavior for live canary verification).
   - `enforce` — full enforcement (402 paywall, 5 GB storage safety cap, lazy free-tier embedding). You may also set `BOOKLIST_ENABLED="true"` once `enforce` is live.

## Operator Credits Tool

To issue idempotent complimentary or support Credits via Wrangler D1 (dry-run by default; pass `--apply` to commit):

```bash
node worker/scripts/grant-credits.mjs --email user@example.com --credits 500 --ref support-2026-12 --remote --apply
```
