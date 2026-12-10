import type { BillingLedgerItem, BillingSku, BillingStatus, PaymentChannel } from '../../../shared/billing'
import { api, jsonBody } from './http.ts'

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
