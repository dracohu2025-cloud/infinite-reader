import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BILLING_CATALOG,
  CREDITS_PER_PEAK_USD,
  MICRO_PER_CREDIT,
  SHELF_LIMITS,
  creditsToMicro,
  formatCredits,
  microToCredits,
  peakUsdToMicro,
} from '../../../shared/billing.ts'
import { onBillingError, toApiError } from './http.ts'

describe('shared billing catalog and helpers', () => {
  it('enforces monotonic anti-arbitrage credits-per-USD ordering from top-ups through annual plan', () => {
    const crPerUsd = (sku: keyof typeof BILLING_CATALOG) =>
      BILLING_CATALOG[sku].credits / (BILLING_CATALOG[sku].priceCents / 100)

    assert.ok(crPerUsd('topup_small') < crPerUsd('topup_large'))
    assert.ok(crPerUsd('topup_large') < crPerUsd('sub_monthly'))
    assert.ok(crPerUsd('sub_monthly') < crPerUsd('sub_quarterly'))
    assert.ok(crPerUsd('sub_quarterly') < crPerUsd('sub_annual'))
    assert.equal(SHELF_LIMITS.free.maxBooks, null)
    assert.equal(SHELF_LIMITS.pro.maxBooks, null)
    assert.equal(SHELF_LIMITS.free.maxStorageBytes, 5 * 1024 ** 3)
    assert.equal(SHELF_LIMITS.pro.maxStorageBytes, 5 * 1024 ** 3)
  })

  it('converts USD peak costs to integer micro-credits without float drift', () => {
    assert.equal(creditsToMicro(3200), 3200 * MICRO_PER_CREDIT)
    assert.equal(microToCredits(12_600), 12.6)
    assert.equal(peakUsdToMicro(1), CREDITS_PER_PEAK_USD * MICRO_PER_CREDIT)
    assert.equal(peakUsdToMicro(0), 0)
    assert.equal(peakUsdToMicro(-1), 0)
    assert.equal(formatCredits(0), '0')
    assert.equal(formatCredits(12.34), '12.3')
    assert.equal(formatCredits(38400.9), '38,400')
  })

  it('notifies billing error listeners on 402 insufficient_credits and ignores non-paywall errors', async () => {
    const seen: { status: number; code: string; required?: unknown }[] = []
    const unsub = onBillingError((err) => {
      seen.push({ status: err.status, code: err.code, required: err.extra?.requiredCredits })
    })
    try {
      const r402 = new Response(
        JSON.stringify({ error: { code: 'insufficient_credits', message: 'Not enough credits', requiredCredits: 10 } }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      )
      const err1 = await toApiError(r402)
      assert.equal(err1.status, 402)
      assert.equal(err1.code, 'insufficient_credits')

      const r403 = new Response(
        JSON.stringify({ error: { code: 'storage_limit_reached', message: 'Storage limit reached' } }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )
      await toApiError(r403)

      const r500 = new Response(JSON.stringify({ error: { code: 'internal_error', message: 'Boom' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
      await toApiError(r500)

      assert.deepEqual(seen, [
        { status: 402, code: 'insufficient_credits', required: 10 },
      ])
    } finally {
      unsub()
    }
  })
})
