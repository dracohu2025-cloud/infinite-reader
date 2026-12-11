// QA audit tests for the Subscription + Credits billing front-end contract.
// Covers: wire contract of billingApi, the 402/403 error interceptor, shared helpers,
// doc <-> catalog drift, and i18n key parity for every billing-touched UI file.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import {
  BILLING_CATALOG,
  CREDITS_PER_PEAK_USD,
  FEATURE_ADMISSION_CREDITS,
  MICRO_PER_CREDIT,
  PLAN_SKUS,
  SHELF_LIMITS,
  TOPUP_SKUS,
  creditsToMicro,
  formatCredits,
  microToCredits,
  peakUsdToMicro,
  type BillingSku,
} from '../../../shared/billing.ts'
import { ApiError, api, onBillingError, toApiError } from './http.ts'
import { billingApi, formatBillingNotice } from './billing.ts'
import { isLocalBookId } from '../storage/mode.ts'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Call { url: string; init?: RequestInit }
function stubFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const call = { url, init }
    calls.push(call)
    return handler(call)
  })
  return calls
}

afterEach(() => mock.restoreAll())

describe('billingApi wire contract', () => {
  it('status() GETs /api/billing/status with credentials', async () => {
    const calls = stubFetch(() => jsonResponse(200, { mode: 'enforce' }))
    const res = await billingApi.status()
    assert.deepEqual(res, { mode: 'enforce' } as never)
    assert.equal(calls[0].url, '/api/billing/status')
    assert.equal(calls[0].init?.credentials, 'include')
  })

  it('ledger() builds a minimal query string and omits falsy cursor/limit; supports compound cursors', async () => {
    const calls = stubFetch(() => jsonResponse(200, { items: [], nextBefore: null }))
    await billingApi.ledger()
    await billingApi.ledger({ limit: 30 })
    await billingApi.ledger({ limit: 30, before: 1_700_000_000_000 })
    await billingApi.ledger({ limit: 30, before: '1700000000000:row_2' })
    await billingApi.ledger({ before: 0 })
    assert.deepEqual(calls.map((c) => c.url), [
      '/api/billing/ledger',
      '/api/billing/ledger?limit=30',
      '/api/billing/ledger?limit=30&before=1700000000000',
      '/api/billing/ledger?limit=30&before=1700000000000%3Arow_2',
      '/api/billing/ledger',
    ])
  })

  it('checkout() POSTs only sku/paymentChannel/returnPath as JSON', async () => {
    const calls = stubFetch(() => jsonResponse(200, { url: 'https://checkout.stripe.test/x', sessionId: 'cs_1' }))
    const res = await billingApi.checkout({ sku: 'sub_annual', paymentChannel: 'wallet', returnPath: '/shelf' })
    assert.equal(res.url, 'https://checkout.stripe.test/x')
    assert.equal(calls[0].url, '/api/billing/checkout')
    assert.equal(calls[0].init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { sku: 'sub_annual', paymentChannel: 'wallet', returnPath: '/shelf' })
    assert.equal(new Headers(calls[0].init?.headers).get('content-type'), 'application/json')
  })

  it('portal() POSTs a JSON body even when no returnPath is supplied', async () => {
    const calls = stubFetch(() => jsonResponse(200, { url: 'https://billing.stripe.test/p' }))
    await billingApi.portal()
    assert.equal(calls[0].url, '/api/billing/portal')
    assert.equal(calls[0].init?.method, 'POST')
    // JSON.stringify drops undefined -> "{}", which the Worker's optional schema accepts.
    assert.equal(String(calls[0].init?.body), '{}')
    await billingApi.portal('/shelf')
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { returnPath: '/shelf' })
  })

  it('syncSession() POSTs { sessionId } to /api/billing/sync-session', async () => {
    const calls = stubFetch(() => jsonResponse(200, { status: 'synced', billing: { mode: 'shadow' } }))
    const res = await billingApi.syncSession('cs_test_12345678')
    assert.equal(res.status, 'synced')
    assert.equal(calls[0].url, '/api/billing/sync-session')
    assert.equal(calls[0].init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { sessionId: 'cs_test_12345678' })
  })
})

describe('billing error interceptor', () => {
  it('fires for 402 with any code, and for the 403 shelf-limit codes', async () => {
    const seen: string[] = []
    const off = onBillingError((e) => seen.push(`${e.status}:${e.code}`))
    try {
      await toApiError(jsonResponse(402, { error: { code: 'insufficient_credits', message: 'x' } }))
      await toApiError(jsonResponse(402, { error: { code: 'something_new', message: 'x' } }))
      await toApiError(new Response('not json', { status: 402 }))
      await toApiError(jsonResponse(403, { error: { code: 'book_limit_reached', message: 'x' } }))
      await toApiError(jsonResponse(403, { error: { code: 'storage_limit_reached', message: 'x' } }))
      assert.deepEqual(seen, [
        '402:insufficient_credits',
        '402:something_new',
        '402:http_402',
        '403:book_limit_reached',
        '403:storage_limit_reached',
      ])
    } finally {
      off()
    }
  })

  it('does NOT fire for unrelated errors (401/403 bad_origin/404/429/500/502)', async () => {
    const seen: string[] = []
    const off = onBillingError((e) => seen.push(e.code))
    try {
      for (const [status, code] of [[401, 'unauthorized'], [403, 'bad_origin'], [403, 'forbidden'], [404, 'not_found'], [429, 'rate_limited'], [500, 'internal_error'], [502, 'stripe_error']] as const) {
        await toApiError(jsonResponse(status, { error: { code, message: 'x' } }))
      }
      assert.deepEqual(seen, [])
    } finally {
      off()
    }
  })

  it('exposes the server error envelope as ApiError.extra (feature / availableCredits / requiredCredits)', async () => {
    const err = await toApiError(jsonResponse(402, {
      error: { code: 'insufficient_credits', message: 'Low', feature: 'mindmap', availableCredits: 4.5, requiredCredits: 15 },
    }))
    assert.ok(err instanceof ApiError)
    assert.equal(err.extra?.feature, 'mindmap')
    assert.equal(err.extra?.availableCredits, 4.5)
    assert.equal(err.extra?.requiredCredits, 15)
    // Non-JSON bodies must not crash and leave extra undefined.
    assert.equal((await toApiError(new Response('<html>', { status: 402 }))).extra, undefined)
  })

  it('isolates listeners: a throwing listener never blocks others, unsubscribe stops delivery', async () => {
    const a: string[] = []
    const offBad = onBillingError(() => { throw new Error('listener exploded') })
    const offGood = onBillingError((e) => a.push(e.code))
    await toApiError(jsonResponse(402, { error: { code: 'insufficient_credits', message: 'x' } }))
    assert.deepEqual(a, ['insufficient_credits'])
    offGood()
    await toApiError(jsonResponse(402, { error: { code: 'insufficient_credits', message: 'x' } }))
    assert.deepEqual(a, ['insufficient_credits'])
    offBad()
  })

  it('api() rejects with ApiError AND notifies listeners exactly once per failed request', async () => {
    const hits: number[] = []
    const off = onBillingError((e) => hits.push(e.status))
    stubFetch(() => jsonResponse(402, { error: { code: 'insufficient_credits', message: 'Need credits' } }))
    try {
      await assert.rejects(api('/ask'), (e: unknown) => e instanceof ApiError && e.status === 402 && e.code === 'insufficient_credits')
      assert.deepEqual(hits, [402])
    } finally {
      off()
    }
  })

  it('a billing endpoint that itself fails with 5xx/Stripe errors does not pop the paywall (no dialog loop)', async () => {
    const hits: number[] = []
    const off = onBillingError((e) => hits.push(e.status))
    stubFetch(() => jsonResponse(502, { error: { code: 'stripe_error', message: 'Payment request failed.' } }))
    try {
      await assert.rejects(billingApi.checkout({ sku: 'topup_small', paymentChannel: 'card' }))
      assert.deepEqual(hits, [])
    } finally {
      off()
    }
  })
})

describe('shared billing helpers', () => {
  it('formatCredits handles NaN/Infinity/negative/rounding boundaries', () => {
    assert.equal(formatCredits(NaN), '0')
    assert.equal(formatCredits(Infinity), '0')
    assert.equal(formatCredits(-5), '0')
    assert.equal(formatCredits(0), '0')
    assert.equal(formatCredits(99.94), '99.9')
    assert.equal(formatCredits(99.96), '100')
    assert.equal(formatCredits(100), '100')
    assert.equal(formatCredits(100.99), '100') // floors above 100: never overstates the balance
    assert.equal(formatCredits(51_000), '51,000')
    assert.equal(formatCredits(1_234_567.8), '1,234,567')
  })

  it('creditsToMicro/microToCredits round-trip is exact for every catalog amount and fractional micro values', () => {
    for (const spec of Object.values(BILLING_CATALOG)) {
      assert.equal(microToCredits(creditsToMicro(spec.credits)), spec.credits)
      assert.ok(Number.isInteger(creditsToMicro(spec.credits)))
    }
    assert.equal(creditsToMicro(0.001), 1)
    assert.equal(creditsToMicro(12.6), 12_600)
    assert.equal(microToCredits(1), 0.001)
  })

  it('peakUsdToMicro: $1 == 3,000 Credits, non-finite and non-positive inputs charge nothing, output is always an integer', () => {
    assert.equal(CREDITS_PER_PEAK_USD, 3000)
    assert.equal(MICRO_PER_CREDIT, 1000)
    assert.equal(peakUsdToMicro(1), 3_000_000)
    assert.equal(microToCredits(peakUsdToMicro(1)), 3000)
    for (const bad of [0, -0, -1, NaN, Infinity, -Infinity]) assert.equal(peakUsdToMicro(bad), 0)
    for (const usd of [1e-12, 1e-9, 0.00075, 0.0042, 0.123456789, 17.31, 1e6]) {
      const micro = peakUsdToMicro(usd)
      assert.ok(Number.isInteger(micro) && micro >= 1, `usd=${usd} -> ${micro}`)
    }
    // monotonic non-decreasing
    let prev = 0
    for (let i = 1; i <= 2000; i++) {
      const micro = peakUsdToMicro(i * 0.000137)
      assert.ok(micro >= prev)
      prev = micro
    }
  })

  it('catalog: strictly monotonic credits-per-USD (anti-arbitrage) and creditsPerUsd label matches real ratio', () => {
    const order: BillingSku[] = ['topup_small', 'topup_large', 'sub_monthly', 'sub_quarterly', 'sub_annual']
    const ratio = (sku: BillingSku) => BILLING_CATALOG[sku].credits / (BILLING_CATALOG[sku].priceCents / 100)
    for (let i = 1; i < order.length; i++) assert.ok(ratio(order[i - 1]) < ratio(order[i]), `${order[i - 1]} !< ${order[i]}`)
    for (const sku of order) {
      const spec = BILLING_CATALOG[sku]
      assert.equal(spec.sku, sku)
      assert.ok(Number.isInteger(spec.priceCents) && Number.isInteger(spec.credits))
      assert.ok(Math.abs(spec.creditsPerUsd - ratio(sku)) < 1, `${sku}: label ${spec.creditsPerUsd} vs ${ratio(sku)}`)
    }
    // Every credit sold is backed by >= its peak-cost: 3,000 credits = $1 upstream. Worst-case margin check.
    for (const sku of order) {
      const upstreamUsd = BILLING_CATALOG[sku].credits / CREDITS_PER_PEAK_USD
      assert.ok(upstreamUsd < BILLING_CATALOG[sku].priceCents / 100, `${sku} would lose money at full utilisation`)
    }
  })

  it('catalog: subscription periods and kinds are internally consistent', () => {
    assert.deepEqual([...PLAN_SKUS], ['sub_monthly', 'sub_quarterly', 'sub_annual'])
    assert.deepEqual([...TOPUP_SKUS], ['topup_small', 'topup_large'])
    for (const sku of PLAN_SKUS) {
      const s = BILLING_CATALOG[sku]
      assert.equal(s.kind, 'subscription')
      assert.ok(s.durationDays >= s.months * 28 && s.durationDays <= s.months * 31 + 1, `${sku} duration ${s.durationDays}`)
    }
    for (const sku of TOPUP_SKUS) {
      const s = BILLING_CATALOG[sku]
      assert.equal(s.kind, 'topup')
      assert.equal(s.durationDays, 0)
      assert.equal(s.months, 0)
    }
    assert.ok(SHELF_LIMITS.pro.maxBooks > SHELF_LIMITS.free.maxBooks)
    assert.ok(SHELF_LIMITS.pro.maxStorageBytes > SHELF_LIMITS.free.maxStorageBytes)
    assert.equal(SHELF_LIMITS.free.maxStorageBytes, 100 * 1024 * 1024)
    assert.equal(SHELF_LIMITS.pro.maxStorageBytes, 5 * 1024 ** 3)
  })

  it('every AI feature priced by the Worker has a positive admission threshold (no feature admitted for free in enforce mode)', () => {
    const labels = read('worker/src/lib/costPricing.ts').match(/FEATURE_LABELS[^=]*=\s*\{([^}]*)\}/)?.[1] ?? ''
    const features = [...labels.matchAll(/(\w+):\s*'/g)].map((m) => m[1]).filter((f) => f !== 'index_embedding')
    assert.ok(features.length >= 10, `parsed features: ${features.join(',')}`)
    for (const f of features) {
      const credits = (FEATURE_ADMISSION_CREDITS as Record<string, number>)[f]
      assert.ok(typeof credits === 'number' && credits > 0, `missing admission threshold for ${f}`)
    }
  })
})

describe('docs/billing.md <-> shared catalog drift', () => {
  it('every SKU row in the documentation table matches BILLING_CATALOG price and credits', () => {
    const doc = read('docs/billing.md')
    const rows = [...doc.matchAll(/^\|\s*`(sub_\w+|topup_\w+)`\s*\|\s*`\$([\d.]+)[^`]*`\s*\|\s*`([\d,]+)`/gm)]
    assert.equal(rows.length, 5, 'expected 5 SKU rows in docs/billing.md')
    for (const [, sku, usd, credits] of rows) {
      const spec = BILLING_CATALOG[sku as BillingSku]
      assert.ok(spec, `unknown sku ${sku}`)
      assert.equal(Math.round(Number(usd) * 100), spec.priceCents, `${sku} price`)
      assert.equal(Number(credits.replace(/,/g, '')), spec.credits, `${sku} credits`)
    }
    assert.match(doc, /3,000 Credits/)
    assert.match(doc, /Up to 3 books \/ 100 MB/)
    assert.match(doc, /200 books \/ 5 GB/)
  })

  it('the Stripe webhook event list in docs is exactly what the handler implements', () => {
    const doc = read('docs/billing.md')
    const documented = [...doc.matchAll(/^\s*-\s*`((?:checkout|invoice|invoice_payment|customer|charge)\.[\w.]+)`/gm)].map((m) => m[1]).sort()
    const src = read('worker/src/routes/billing.ts')
    const handled = [...new Set([...src.matchAll(/'((?:checkout|invoice|invoice_payment|customer|charge)\.[\w.]+)'/g)].map((m) => m[1]))].sort()
    assert.deepEqual(documented, handled)
  })
})

describe('i18n parity for billing UI', () => {
  const messages = JSON.parse(read('shared/messages.json')) as Record<string, [string, string]>
  const files = [
    'web/src/ui/BillingDialog.tsx',
    'web/src/ui/Login.tsx',
    'web/src/ui/AskPanel.tsx',
    'web/src/ui/AtlasDialog.tsx',
    'web/src/ui/TextAtlasDialog.tsx',
    'web/src/ui/MindmapDialog.tsx',
    'web/src/ui/SlidesDialog.tsx',
    'web/src/ui/BookListPanel.tsx',
    'web/src/ui/Shelf.tsx',
    'web/src/api/billing.ts',
    'web/src/store/useReader.ts',
  ]
  // Pre-existing (present at HEAD, unrelated to billing) zh-only keys with no catalog entry.
  const PRE_EXISTING_UNTRANSLATED = new Set(['取消', '所选原文'])
  const literalT = /\bt\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g

  it('every literal t("...") key in a billing-touched file exists in shared/messages.json', () => {
    const missing: string[] = []
    for (const file of files) {
      const src = read(file)
      for (const m of src.matchAll(literalT)) {
        const key = m[2].replace(/\\(['"\\])/g, '$1')
        if (key.includes('${')) continue
        if (!(key in messages) && !PRE_EXISTING_UNTRANSLATED.has(key)) missing.push(`${file}: ${key}`)
      }
    }
    assert.deepEqual(missing, [])
  })

  it('dynamic labels in BillingDialog (plan/topup/feature names) resolve to catalog entries', () => {
    const src = read('web/src/ui/BillingDialog.tsx')
    const block = (name: string) => src.match(new RegExp(`const ${name}[^=]*=\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    const values = ['PLAN_LABELS', 'PASS_LABELS', 'PLAN_UNITS', 'PASS_UNITS', 'TOPUP_LABELS', 'FEATURE_NAMES'].flatMap((name) => {
      const found = [...block(name).matchAll(/:\s*'([^']*)'/g)].map((m) => m[1])
      assert.ok(found.length > 0, `could not parse ${name}`)
      return found
    })
    const missing = values.filter((v) => !(v in messages))
    assert.deepEqual(missing, [])
    // Every feature the server can charge must have a human label in the ledger view.
    const featureKeys = [...block('FEATURE_NAMES').matchAll(/(\w+):\s*'/g)].map((m) => m[1])
    for (const f of Object.keys(FEATURE_ADMISSION_CREDITS)) assert.ok(featureKeys.includes(f), `ledger label missing for ${f}`)
    assert.ok('AI usage' in messages, 'fallback ledger label must be translated')
  })

  it('every billing message has non-empty zh and en strings with matching {n} placeholders', () => {
    const billingKeys = Object.keys(messages).slice(-120).filter((k) => /Credits|Subscribe|billing|plan|Pro\b|checkout/i.test(k))
    assert.ok(billingKeys.length > 20)
    for (const key of billingKeys) {
      const [zh, en] = messages[key]
      assert.ok(zh.trim() && en.trim(), key)
      const ph = (s: string) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort().join(',')
      assert.equal(ph(zh), ph(en), `placeholder mismatch: ${key}`)
    }
  })
})

describe('UI wiring contract (source-level guards; no DOM harness exists in this repo)', () => {
  const lockGuard = /mode === 'enforce' && !(?:st\.)?billing\.canUseAi/

  it('every AI surface (Ask, Atlas, Text Atlas, Mind map, Slides, Book list) has a locked state that opens the billing dialog', () => {
    for (const file of ['AskPanel', 'AtlasDialog', 'TextAtlasDialog', 'MindmapDialog', 'SlidesDialog', 'BookListPanel']) {
      const src = read(`web/src/ui/${file}.tsx`)
      assert.match(src, lockGuard, `${file}: missing enforce-mode lock guard`)
      assert.match(src, /openBilling\(/, `${file}: lock state must open the billing dialog`)
      assert.match(src, /refreshBilling\(\)/, `${file}: must refresh the balance after a paid action`)
    }
  })

  it('locked UI only triggers in enforce mode (off/shadow stay fully usable) and never blocks cached reads', () => {
    for (const file of ['AskPanel', 'AtlasDialog', 'TextAtlasDialog', 'MindmapDialog', 'SlidesDialog', 'BookListPanel']) {
      const src = read(`web/src/ui/${file}.tsx`)
      assert.ok(!/billing\.canUseAi\b/.test(src.replace(/mode === 'enforce' && !(?:st\.)?billing\.canUseAi/g, '')), `${file}: canUseAi must always be paired with the enforce-mode check`)
    }
    // Mind map / slides only pre-check when the target is missing or an explicit retry, so ready (cached) results open freely.
    for (const file of ['MindmapDialog', 'SlidesDialog']) {
      const src = read(`web/src/ui/${file}.tsx`)
      assert.match(src, /first && \(\w+\.status === 'missing'/, `${file}: lock pre-check must be limited to uncached targets`)
    }
  })

  it('store: interceptor routes 402 to the right tab, logout wipes billing state, checkout-return params are stripped, off-mode hides UI', () => {
    const store = read('web/src/store/useReader.ts')
    assert.match(store, /onBillingError\(\(err\) => \{[\s\S]*?session\.status !== 'user'\) return[\s\S]*?err\.code === 'insufficient_credits' && st\.billing\?\.plan === 'pro' \? 'topup' : 'plans'/)
    assert.match(store, /set\(\{ session: \{ status: 'anon' \}, billing: null, billingOpen: false, billingNotice: null/)
    assert.match(store, /params\.delete\('billing'\)[\s\S]*?params\.delete\('session_id'\)/)
    assert.match(store, /refreshBilling\(\) \{\s*if \(get\(\)\.session\.status !== 'user' \|\| getStorageMode\(\) !== 'api'\)/)
    const login = read('web/src/ui/Login.tsx')
    assert.equal((login.match(/billing\.mode !== 'off'/g) ?? []).length, 2, 'both account-menu billing entries must be hidden when billing is off')
    assert.match(read('web/src/App.tsx'), /<BillingDialog \/>/)
  })

  it('BillingDialog: wallet toggle is hidden when wallets are disabled and checkout only ever receives a catalog SKU', () => {
    const src = read('web/src/ui/BillingDialog.tsx')
    assert.match(src, /const effectiveChannel: PaymentChannel = walletEnabled \? channel : 'card'/)
    assert.match(src, /\{walletEnabled && \(\s*<div className="billing-channel">/)
    assert.match(src, /PLAN_SKUS\.map/)
    assert.match(src, /TOPUP_SKUS\.map/)
    assert.match(src, /startCheckout\(sku, 'card'\)/, 'top-ups must always use the card channel param (wallets are offered by Stripe itself)')
    assert.match(src, /hasActiveCardSub/, 'must guard against accidental duplicate card subscriptions')
    assert.match(src, /disabled=\{!stripeReady \|\| !!busySku\}/)
    assert.match(src, /location\.assign\(url\)/)
  })

  it('async background dialogs surface insufficient_credits cleanly', () => {
    assert.match(read('web/src/ui/SlidesDialog.tsx'), /errorCode === 'insufficient_credits'/)
    const bookListSrc = read('web/src/ui/BookListPanel.tsx')
    assert.match(bookListSrc, /code === 'insufficient_credits'/)
    assert.match(bookListSrc, /FEATURE_ADMISSION_CREDITS\.booklist/)
    assert.match(bookListSrc, /e instanceof ApiError && e\.code === 'insufficient_credits'/)
  })

  it('formatBillingNotice surfaces required/available credits for >=1 credit admission failures', () => {
    const admissionErr = new ApiError(402, 'insufficient_credits', 'Credits balance is insufficient.', undefined, {
      code: 'insufficient_credits',
      feature: 'booklist',
      requiredCredits: 200,
      availableCredits: 45,
    })
    const notice = formatBillingNotice(admissionErr)
    assert.match(notice, /200/)
    assert.match(notice, /45/)

    const midStreamErr = new ApiError(402, 'insufficient_credits', 'Fallback message', undefined, {
      code: 'insufficient_credits',
      feature: 'booklist',
      requiredCredits: 0.001,
      availableCredits: 0,
    })
    assert.equal(formatBillingNotice(midStreamErr), 'Fallback message')

    const quotaErr = new ApiError(403, 'book_limit_reached', 'Shelf limit reached')
    assert.equal(formatBillingNotice(quotaErr), 'Shelf limit reached')
  })

  it('Shelf distinguishes expired Pro users from never-Pro over-quota free users', () => {
    const shelfSrc = read('web/src/ui/Shelf.tsx')
    assert.match(shelfSrc, /Boolean\(billing\?\.subscription\)/)
    assert.match(shelfSrc, /Your library exceeds the Free plan limit/)
    assert.match(shelfSrc, /Subscribe to Pro/)
  })

  it('sample books always stay device-local and never upload or consume cloud shelf quota', () => {
    assert.equal(isLocalBookId('bk_abc123'), true)
    assert.equal(isLocalBookId('550e8400-e29b-41d4-a716-446655440000'), false)
    const storeSrc = read('web/src/store/useReader.ts')
    assert.match(storeSrc, /const keepLocal = Boolean\(opts\?\.sample \|\| \(knownId && isLocalBookId\(knownId\)\)\)/)
    assert.match(storeSrc, /const targetStorage = keepLocal \? localBookStorage : storage/)
    const storageSrc = read('web/src/storage/index.ts')
    assert.match(storageSrc, /getBookFile: \(id\) => \(isLocalBookId\(id\) \? local : active\(\)\)\.getBookFile\(id\)/)
    assert.match(storageSrc, /updateBook: \(id, p\) => \(isLocalBookId\(id\) \? local : active\(\)\)\.updateBook\(id, p\)/)
    assert.match(storageSrc, /listAnnotations: \(b\) => \(isLocalBookId\(b\) \? local : active\(\)\)\.listAnnotations\(b\)/)
    assert.match(read('web/src/ui/AskPanel.tsx'), /const canAsk = session\.status === 'user' && getStorageMode\(\) === 'api' && isUploadedBook/)
    assert.match(read('web/src/ui/DeskView.tsx'), /getStorageMode\(\) === 'api' && Boolean\(current\.meta\.status\)/)
  })
})
