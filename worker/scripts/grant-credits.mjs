#!/usr/bin/env node
// Idempotently grant complimentary/support Credits to an account via Wrangler D1.
// Dry-run by default; pass --apply to execute.
//
// Example:
//   node worker/scripts/grant-credits.mjs --email user@example.com --credits 500 --ref promo-2026-12 --remote --apply
//   node worker/scripts/grant-credits.mjs --email user@example.com --credits 300 --ref ticket-42 --days 30 --local --apply
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};
const has = (name) => args.includes(`--${name}`);

const email = (flag('email') ?? '').trim().toLowerCase();
const creditsRaw = Number(flag('credits'));
const ref = (flag('ref') ?? '').trim();
const daysRaw = flag('days');
const days = daysRaw === null ? null : Number(daysRaw);
const remote = has('remote');
const local = has('local') || !remote;
const apply = has('apply');

if (!email || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/.test(email)) {
  console.error('Error: valid --email is required.');
  process.exit(1);
}
if (!Number.isSafeInteger(creditsRaw) || creditsRaw < 1 || creditsRaw > 1_000_000) {
  console.error('Error: --credits must be an integer between 1 and 1000000.');
  process.exit(1);
}
if (!/^[A-Za-z0-9:._-]{3,80}$/.test(ref)) {
  console.error('Error: --ref must match ^[A-Za-z0-9:._-]{3,80}$ (idempotency key suffix).');
  process.exit(1);
}
if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > 3650)) {
  console.error('Error: --days must be an integer between 1 and 3650.');
  process.exit(1);
}

const workerDir = path.resolve(import.meta.dirname, '..');
const targetFlag = remote ? '--remote' : '--local';

function d1Query(sql) {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', 'infinite-reader', targetFlag, '--json', '--command', sql],
    { cwd: workerDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const parsed = JSON.parse(out);
  return parsed[0]?.results ?? [];
}

const users = d1Query(`SELECT id, email FROM users WHERE lower(email) = '${email}' LIMIT 1;`);
if (users.length !== 1) {
  console.error(`Error: user not found for email ${email} (${remote ? 'remote' : 'local'} D1).`);
  process.exit(1);
}

const userId = users[0].id;
if (!/^[A-Za-z0-9_-]{8,128}$/.test(userId)) {
  console.error('Error: unexpected user id format.');
  process.exit(1);
}

const nowMs = Date.now();
const micro = creditsRaw * 1000;
const sourceRef = `admin:${ref}`;
const grantId = crypto.randomUUID();
const ledgerId = crypto.randomUUID();
const expiresAtSql = days === null ? 'NULL' : String(nowMs + days * 24 * 3600 * 1000);

console.log(JSON.stringify({
  target: remote ? 'remote' : 'local',
  apply,
  userId,
  email,
  credits: creditsRaw,
  micro,
  sourceRef,
  expiresAt: days === null ? null : new Date(nowMs + days * 24 * 3600 * 1000).toISOString(),
}, null, 2));

if (!apply) {
  console.log('\nDry run only. Re-run with --apply to execute.');
  process.exit(0);
}

const existing = d1Query(`SELECT id FROM credit_grants WHERE source_ref = '${sourceRef}' LIMIT 1;`);
if (existing.length > 0) {
  console.log(`Already granted (source_ref=${sourceRef}, grantId=${existing[0].id}). No changes made.`);
  process.exit(0);
}

const sql = [
  `INSERT OR IGNORE INTO credit_grants (id, user_id, kind, source_ref, initial_micro, remaining_micro, starts_at, expires_at, created_at) VALUES ('${grantId}', '${userId}', 'admin_grant', '${sourceRef}', ${micro}, ${micro}, ${nowMs}, ${expiresAtSql}, ${nowMs});`,
  `INSERT OR IGNORE INTO credit_ledger (id, user_id, delta_micro, reason, idempotency_key, balance_after_micro, settled_at, created_at) VALUES ('${ledgerId}', '${userId}', ${micro}, 'grant_admin', 'grant:${sourceRef}', COALESCE((SELECT SUM(remaining_micro) FROM credit_grants WHERE user_id = '${userId}' AND revoked_at IS NULL AND remaining_micro > 0 AND starts_at <= ${nowMs} AND (expires_at IS NULL OR expires_at > ${nowMs})), 0), ${nowMs}, ${nowMs});`,
].join(' ');

d1Query(sql);
const bal = d1Query(`SELECT COALESCE(SUM(remaining_micro), 0) AS total_micro FROM credit_grants WHERE user_id = '${userId}' AND revoked_at IS NULL AND remaining_micro > 0 AND starts_at <= ${nowMs} AND (expires_at IS NULL OR expires_at > ${nowMs});`);
console.log(`Granted +${creditsRaw} Credits (${sourceRef}). New balance: ${(bal[0]?.total_micro ?? 0) / 1000} Credits.`);
