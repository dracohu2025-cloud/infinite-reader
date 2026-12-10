import {
  formatCredits,
  type BillingLedgerItem,
  type BillingSku,
  type BillingStatus,
  type PaymentChannel,
} from '../../../shared/billing.ts'
import { t } from '../i18n/runtime.ts'
import { ApiError, api, jsonBody } from './http.ts'

export function formatBillingNotice(err: ApiError): string {
  if (err.code === 'insufficient_credits') {
    const req = typeof err.extra?.requiredCredits === 'number' ? err.extra.requiredCredits : NaN
    const avail = typeof err.extra?.availableCredits === 'number' ? err.extra.availableCredits : NaN
    if (Number.isFinite(req) && req >= 1 && Number.isFinite(avail) && avail >= 0) {
      return t(
        'This action requires at least {0} Credits (current balance: {1} Credits). Please subscribe or purchase a credit pack.',
        formatCredits(req),
        formatCredits(avail),
      )
    }
  }
  return err.message
}

export const billingApi = {
  status: (signal?: AbortSignal) => api<BillingStatus>('/billing/status', { signal }),
  ledger: (opts: { limit?: number; before?: number | string } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (opts.limit) params.set('limit', String(opts.limit))
    if (opts.before) params.set('before', String(opts.before))
    const qs = params.toString()
    return api<{ items: BillingLedgerItem[]; nextBefore: string | number | null }>(`/billing/ledger${qs ? '?' + qs : ''}`, { signal })
  },
  checkout: (body: { sku: BillingSku; paymentChannel: PaymentChannel; returnPath?: string }) =>
    api<{ url: string; sessionId: string }>('/billing/checkout', { method: 'POST', body: jsonBody(body) }),
  portal: (returnPath?: string) =>
    api<{ url: string }>('/billing/portal', { method: 'POST', body: jsonBody({ returnPath }) }),
  syncSession: (sessionId: string) =>
    api<{ status: 'synced' | 'pending'; billing: BillingStatus }>('/billing/sync-session', {
      method: 'POST',
      body: jsonBody({ sessionId }),
    }),
}
