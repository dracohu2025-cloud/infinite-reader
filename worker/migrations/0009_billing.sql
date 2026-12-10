-- Billing: Stripe customers, subscriptions/prepaid passes, FEFO credit grants, immutable ledger, and webhook idempotency.

CREATE TABLE billing_customers (
  user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL UNIQUE,
  created_at         INTEGER NOT NULL
);

CREATE TABLE subscriptions (
  id                         TEXT PRIMARY KEY,
  user_id                    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_code                  TEXT NOT NULL CHECK (plan_code IN ('sub_monthly', 'sub_quarterly', 'sub_annual')),
  billing_mode               TEXT NOT NULL CHECK (billing_mode IN ('stripe_subscription', 'prepaid_pass')),
  stripe_subscription_id     TEXT UNIQUE,
  stripe_checkout_session_id TEXT UNIQUE,
  status                     TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled', 'expired')),
  current_period_start       INTEGER NOT NULL,
  current_period_end         INTEGER NOT NULL,
  cancel_at_period_end       INTEGER NOT NULL DEFAULT 0,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);
CREATE INDEX idx_subscriptions_user ON subscriptions(user_id, current_period_end DESC);

-- Each grant is an explicit validity bucket consumed in FEFO order (expiring grants first, perpetual top-ups last).
-- Amounts are stored in integer micro-credits (1 Credit = 1,000 micro_credits) to avoid floating-point drift.
CREATE TABLE credit_grants (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('subscription', 'topup', 'admin_grant')),
  source_ref        TEXT NOT NULL UNIQUE,
  subscription_id   TEXT REFERENCES subscriptions(id) ON DELETE SET NULL,
  payment_intent_id TEXT,
  initial_micro     INTEGER NOT NULL CHECK (initial_micro >= 0),
  remaining_micro   INTEGER NOT NULL CHECK (remaining_micro >= 0),
  revoked_micro     INTEGER NOT NULL DEFAULT 0 CHECK (revoked_micro >= 0),
  starts_at         INTEGER NOT NULL,
  expires_at        INTEGER,
  revoked_at        INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX idx_credit_grants_user_active ON credit_grants(user_id, starts_at, expires_at);
CREATE INDEX idx_credit_grants_pi ON credit_grants(payment_intent_id);

CREATE TABLE credit_ledger (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta_micro         INTEGER NOT NULL,
  reason              TEXT NOT NULL CHECK (reason IN (
                        'grant_subscription', 'grant_topup', 'grant_admin',
                        'ai_charge', 'refund_clawback', 'admin_adjust'
                      )),
  idempotency_key     TEXT NOT NULL UNIQUE,
  ai_usage_id         TEXT,
  operation_id        TEXT,
  feature             TEXT,
  peak_cost_usd       REAL,
  balance_after_micro INTEGER NOT NULL,
  settled_at          INTEGER,
  created_at          INTEGER NOT NULL
);
CREATE INDEX idx_credit_ledger_user_time ON credit_ledger(user_id, created_at DESC, id DESC);

CREATE TABLE invoice_payments (
  invoice_id        TEXT PRIMARY KEY,
  payment_intent_id TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);

CREATE TABLE stripe_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('processing', 'processed', 'ignored', 'failed')),
  received_at  INTEGER NOT NULL,
  processed_at INTEGER,
  error        TEXT
);
