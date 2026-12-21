import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  BILLING_CATALOG,
  PLAN_SKUS,
  TOPUP_SKUS,
  formatCredits,
  type BillingLedgerItem,
  type BillingSku,
  type PaymentChannel,
  type PlanCode,
  type TopupCode,
} from '../../../shared/billing'
import { billingApi } from '../api/billing'
import { getLocale, t } from '../i18n'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
import './billing.css'

const USD_TO_CNY_REF = 7.2

function usd(cents: number) {
  return '$' + (cents / 100).toFixed(2)
}

function approxCny(cents: number) {
  return '¥' + Math.round((cents / 100) * USD_TO_CNY_REF)
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' })
}

function formatDateTime(ts: number) {
  return new Date(ts).toLocaleString(getLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

const PLAN_LABELS: Record<PlanCode, string> = {
  sub_monthly: 'Monthly',
  sub_quarterly: 'Quarterly',
  sub_annual: 'Annual',
}

const PASS_LABELS: Record<PlanCode, string> = {
  sub_monthly: 'Monthly Pass',
  sub_quarterly: 'Quarterly Pass',
  sub_annual: 'Annual Pass',
}

const PLAN_UNITS: Record<PlanCode, string> = {
  sub_monthly: '/ mo',
  sub_quarterly: '/ qtr',
  sub_annual: '/ yr',
}

const PASS_UNITS: Record<PlanCode, string> = {
  sub_monthly: '/ 30 days',
  sub_quarterly: '/ 90 days',
  sub_annual: '/ 365 days',
}

const TOPUP_LABELS: Record<TopupCode, string> = {
  topup_small: 'Starter Pack',
  topup_large: 'Value Pack',
}

const FEATURE_NAMES: Record<string, string> = {
  ask: 'AI 问答',
  ask_summary: '对话历史摘要',
  retrieval_embedding: '检索向量化',
  web_search: '外部搜索',
  atlas_primary: '地图识别',
  atlas_fallback: '地图识别 · 备用模型',
  text_atlas: '阅读地图',
  mindmap: '章节思维导图',
  highlight_mindmap: '划线思维导图',
  chapter_slides: '章节幻灯片',
  chapter_podcast: '章节播客',
  booklist: '提取书单',
  pdf_ocr: 'PDF OCR 识别',
}

function ledgerLabel(item: BillingLedgerItem) {
  if (item.reason === 'grant_subscription') return t('Subscription Credits granted')
  if (item.reason === 'grant_topup') return t('Top-up Pack Credits')
  if (item.reason === 'grant_admin') return t('Admin Credit grant')
  if (item.reason === 'refund_clawback') return t('Refund credit reversal')
  if (item.reason === 'admin_adjust') return t('Account balance adjustment')
  return t(FEATURE_NAMES[item.feature ?? ''] ?? 'AI usage')
}

export function BillingDialog() {
  const open = useReader((s) => s.billingOpen)
  const session = useReader((s) => s.session)
  const userKey = session.status === 'user' ? session.user.id : session.status
  return open ? <BillingDialogInner key={userKey} /> : null
}

function BillingDialogInner() {
  const tab = useReader((s) => s.billingTab)
  const notice = useReader((s) => s.billingNotice)
  const billing = useReader((s) => s.billing)
  const scene = useReader((s) => s.scene)
  const closeBilling = useReader((s) => s.closeBilling)
  const openBilling = useReader((s) => s.openBilling)

  const dialog = useRef<HTMLDialogElement>(null)
  const [channel, setChannel] = useState<PaymentChannel>('card')
  const [busySku, setBusySku] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ledger, setLedger] = useState<BillingLedgerItem[]>([])
  const [ledgerCursor, setLedgerCursor] = useState<string | number | null>(null)
  const [ledgerLoading, setLedgerLoading] = useState(false)
  const [ledgerLoaded, setLedgerLoaded] = useState(false)

  useLayoutEffect(() => {
    const el = dialog.current
    if (!el) return
    const previous = document.activeElement as HTMLElement | null
    scene?.suspendInteraction(true)
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
      scene?.suspendInteraction(false)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [scene])

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusySku(null)
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  useEffect(() => {
    if (tab !== 'history') return
    const controller = new AbortController()
    let active = true
    void (async () => {
      await Promise.resolve()
      if (!active || controller.signal.aborted) return
      setLedgerLoading(true)
      try {
        const res = await billingApi.ledger({ limit: 30 }, controller.signal)
        if (!active || controller.signal.aborted) return
        setLedger(res.items)
        setLedgerCursor(res.nextBefore)
        setLedgerLoaded(true)
      } catch {
        if (active && !controller.signal.aborted) setError(t('Could not load usage history.'))
      } finally {
        if (active && !controller.signal.aborted) setLedgerLoading(false)
      }
    })()
    return () => { active = false; controller.abort() }
  }, [tab])

  const locale = getLocale()
  const isZh = locale === 'zh-CN'
  const walletEnabled = billing?.walletEnabled ?? true
  const stripeReady = billing?.stripeConfigured ?? false
  const effectiveChannel: PaymentChannel = walletEnabled ? channel : 'card'
  const activeCardPlan =
    billing?.activeCardPlan ??
    (billing?.subscription?.billingMode === 'stripe_subscription' &&
    (billing.subscription.status === 'active' || billing.subscription.status === 'past_due')
      ? billing.subscription.planCode
      : null)
  const hasActiveCardSub = Boolean(activeCardPlan)

  const startCheckout = async (sku: BillingSku, paymentChannel: PaymentChannel) => {
    if (busySku) return
    setBusySku(sku)
    setError(null)
    try {
      const { url } = await billingApi.checkout({
        sku,
        paymentChannel,
        returnPath: location.pathname || '/shelf',
      })
      location.assign(url)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not start checkout. Please try again.'))
      setBusySku(null)
    }
  }

  const openPortal = async () => {
    if (busySku) return
    setBusySku('portal')
    setError(null)
    try {
      const { url } = await billingApi.portal(location.pathname || '/shelf')
      location.assign(url)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not open billing portal.'))
      setBusySku(null)
    }
  }

  const loadMoreLedger = async () => {
    if (!ledgerCursor || ledgerLoading) return
    setLedgerLoading(true)
    try {
      const res = await billingApi.ledger({ limit: 30, before: ledgerCursor })
      setLedger((prev) => [...prev, ...res.items])
      setLedgerCursor(res.nextBefore)
    } catch {
      setError(t('Could not load usage history.'))
    } finally {
      setLedgerLoading(false)
    }
  }

  const usedMb = billing ? (billing.limits.usedStorageBytes / (1024 * 1024)).toFixed(1) : '0'
  const maxGb = billing ? (billing.limits.maxStorageBytes / (1024 * 1024 * 1024)).toFixed(0) : '5'

  return (
    <dialog
      ref={dialog}
      className="billing-dialog"
      data-ui
      aria-labelledby="billing-title"
      onCancel={(e) => {
        e.preventDefault()
        closeBilling()
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return
        const r = e.currentTarget.getBoundingClientRect()
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeBilling()
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header className="billing-header">
        <div className="billing-heading">
          <h2 id="billing-title">{t('Subscription & Credits')}</h2>
          <p>{t('Subscribe or buy Credits to unlock AI reading tools and automatic cloud indexing.')}</p>
        </div>
        <button type="button" className="ib" aria-label={t('Close')} title={t('Close')} onClick={closeBilling}>
          <Icon.close size={18} />
        </button>
      </header>

      {billing && (
        <section className="billing-summary" aria-label={t('Account balance summary')}>
          <div className="billing-stat">
            <span className="billing-stat-label">{t('Current plan')}</span>
            <div className="billing-stat-val">
              <span className={`billing-pill${billing.plan === 'pro' ? ' pro' : ''}`}>
                {billing.plan === 'pro' ? t('Pro') : t('Free')}
              </span>
            </div>
            <span className="billing-stat-sub">
              {billing.subscription && billing.subscription.status === 'active'
                ? billing.subscription.cancelAtPeriodEnd
                  ? t('Active until {0}', formatDate(billing.subscription.currentPeriodEnd))
                  : t('Renews on {0}', formatDate(billing.subscription.currentPeriodEnd))
                : billing.subscription?.status === 'past_due'
                  ? t('Payment past due — please update your payment method in billing portal.')
                  : billing.bypassed
                    ? t('Complimentary access')
                    : billing.canUseAi
                      ? t('Top-up Credits active · AI tools unlocked')
                      : t('AI tools are locked on the Free plan')}
            </span>
          </div>

          <div className="billing-stat">
            <span className="billing-stat-label">{t('Available Credits')}</span>
            <div className="billing-stat-val">
              <span>{formatCredits(billing.credits.total)}</span>
              <span className="billing-price-unit">{t('Credits')}</span>
            </div>
            <span className="billing-stat-sub">
              {t('Plan: {0} · Top-up: {1}', formatCredits(billing.credits.subscription), formatCredits(billing.credits.topup))}
            </span>
          </div>

          <div className="billing-stat">
            <span className="billing-stat-label">{t('Cloud bookshelf')}</span>
            <div className="billing-stat-val">
              <span>
                {billing.limits.maxBooks != null
                  ? t('{0} / {1} books', billing.limits.usedBooks, billing.limits.maxBooks)
                  : t('{0} books', billing.limits.usedBooks)}
              </span>
            </div>
            <span className="billing-stat-sub">{t('{0} MB used · {1} GB limit', usedMb, maxGb)}</span>
          </div>
        </section>
      )}

      {notice && <div className="billing-notice" role="status">{notice}</div>}
      {error && <div className="billing-error" role="alert">{error}</div>}
      {billing && !stripeReady && (
        <div className="billing-notice" role="status">
          {t('Online checkout is not configured yet on this deployment.')}
        </div>
      )}

      <div className="billing-tabs" role="tablist" aria-label={t('Billing sections')}>
        <button
          type="button"
          role="tab"
          className="billing-tab"
          aria-selected={tab === 'plans'}
          onClick={() => openBilling({ tab: 'plans', notice })}
        >
          {t('Pro plans')}
        </button>
        <button
          type="button"
          role="tab"
          className="billing-tab"
          aria-selected={tab === 'topup'}
          onClick={() => openBilling({ tab: 'topup', notice })}
        >
          {t('Credit top-up packs')}
        </button>
        <button
          type="button"
          role="tab"
          className="billing-tab"
          aria-selected={tab === 'history'}
          onClick={() => openBilling({ tab: 'history', notice })}
        >
          {t('Usage & billing')}
        </button>
      </div>

      <div className="billing-body">
        {tab === 'plans' && (
          <>
            {walletEnabled && (
              <div className="billing-channel">
                <div className="billing-channel-group" role="group" aria-label={t('Payment method')}>
                  <button
                    type="button"
                    className="billing-channel-btn"
                    aria-pressed={effectiveChannel === 'card'}
                    onClick={() => setChannel('card')}
                  >
                    {t('Card / Apple Pay')}
                  </button>
                  <button
                    type="button"
                    className="billing-channel-btn"
                    aria-pressed={effectiveChannel === 'wallet'}
                    onClick={() => setChannel('wallet')}
                  >
                    {t('Alipay / WeChat Pay')}
                  </button>
                </div>
                <span className="billing-channel-hint">
                  {effectiveChannel === 'card'
                    ? t('Auto-renews at period end; cancel anytime in billing portal.')
                    : t('One-time prepaid pass; no automatic renewal.')}
                </span>
              </div>
            )}

            <div className="billing-cards">
              {PLAN_SKUS.map((sku) => {
                const spec = BILLING_CATALOG[sku]
                const featured = sku === 'sub_annual'
                const badge = sku === 'sub_annual' ? t('Best value · +50%') : sku === 'sub_quarterly' ? t('+15% more Credits') : null
                return (
                  <article key={sku} className={`billing-card${featured ? ' featured' : ''}`}>
                    <div className="billing-card-head">
                      <span className="billing-card-name">
                        {t(effectiveChannel === 'wallet' ? PASS_LABELS[sku] : PLAN_LABELS[sku])}
                      </span>
                      {badge && <span className="billing-card-badge">{badge}</span>}
                    </div>
                    <div className="billing-price-row">
                      <span className="billing-price">{usd(spec.priceCents)}</span>
                      <span className="billing-price-unit">
                        {t(effectiveChannel === 'wallet' ? PASS_UNITS[sku] : PLAN_UNITS[sku])}
                      </span>
                    </div>
                    <div className="billing-credits-line">
                      {t('{0} Credits upfront', spec.credits.toLocaleString('en-US'))}
                    </div>
                    <div className="billing-card-meta">
                      {isZh
                        ? t('约 {0} · 每 $1 得 {1} Credits · 周期内自由使用', approxCny(spec.priceCents), spec.creditsPerUsd)
                        : t('{0} Credits per $1 · Full period granted upfront', spec.creditsPerUsd)}
                    </div>
                    <button
                      type="button"
                      className={`btn${featured ? ' primary' : ''}`}
                      disabled={
                        !stripeReady ||
                        !!busySku ||
                        (effectiveChannel === 'card' && activeCardPlan === sku)
                      }
                      onClick={() =>
                        void (effectiveChannel === 'card' && hasActiveCardSub
                          ? openPortal()
                          : startCheckout(sku, effectiveChannel))
                      }
                    >
                      {busySku === sku || (effectiveChannel === 'card' && hasActiveCardSub && busySku === 'portal')
                        ? t('Redirecting…')
                        : effectiveChannel === 'card' && hasActiveCardSub
                          ? activeCardPlan === sku
                            ? t('Current plan')
                            : t('Switch in portal')
                          : effectiveChannel === 'wallet'
                            ? t('Buy pass')
                            : t('Subscribe')}
                    </button>
                  </article>
                )
              })}
            </div>

            <p className="billing-footnote">
              {t('Rough guide: 3,200 Credits covers ~300+ AI questions or ~60+ chapter mind maps/slides. Billed in USD; live FX rates apply at checkout.')}
            </p>
            <p className="billing-footnote">
              {t('Pro includes upfront period Credits, automatic cloud indexing, AI reading companion, web search, reading atlas, mind maps, chapter slides, and book list extraction. Full-period Credits arrive immediately and expire at the end of the billing period. Cached results always cost 0 Credits.')}
            </p>
          </>
        )}

        {tab === 'topup' && (
          <>
            <div className="billing-cards two">
              {TOPUP_SKUS.map((sku) => {
                const spec = BILLING_CATALOG[sku]
                const featured = sku === 'topup_large'
                return (
                  <article key={sku} className={`billing-card${featured ? ' featured' : ''}`}>
                    <div className="billing-card-head">
                      <span className="billing-card-name">{t(TOPUP_LABELS[sku])}</span>
                      <span className="billing-card-badge">{t('Never expires')}</span>
                    </div>
                    <div className="billing-price-row">
                      <span className="billing-price">{usd(spec.priceCents)}</span>
                      <span className="billing-price-unit">{t('one-time')}</span>
                    </div>
                    <div className="billing-credits-line">
                      {t('{0} Credits', spec.credits.toLocaleString('en-US'))}
                    </div>
                    <div className="billing-card-meta">
                      {walletEnabled
                        ? isZh
                          ? t('约 {0} · 每 $1 得 {1} Credits · 支持银行卡、支付宝与微信支付', approxCny(spec.priceCents), spec.creditsPerUsd)
                          : t('{0} Credits per $1 · Card, Alipay & WeChat Pay supported', spec.creditsPerUsd)
                        : isZh
                          ? t('约 {0} · 每 $1 得 {1} Credits · 支持银行卡支付', approxCny(spec.priceCents), spec.creditsPerUsd)
                          : t('{0} Credits per $1 · Card supported', spec.creditsPerUsd)}
                    </div>
                    <button
                      type="button"
                      className={`btn${featured ? ' primary' : ''}`}
                      disabled={!stripeReady || !!busySku}
                      onClick={() => void startCheckout(sku, 'card')}
                    >
                      {busySku === sku ? t('Redirecting…') : t('Buy Credits')}
                    </button>
                  </article>
                )
              })}
            </div>

            <p className="billing-footnote">
              {t('Subscription Credits are always consumed before top-up Credits. Top-up Credits never expire and remain usable even after a subscription ends.')}
            </p>
          </>
        )}

        {tab === 'history' && (
          <>
            {billing?.hasCustomerPortal && (
              <div className="billing-portal-row">
                <div>
                  <strong>{t('Automatic renewal & invoices')}</strong>
                  <p>{t('Update your card, download invoices, or cancel renewal in Stripe.')}</p>
                </div>
                <button type="button" className="btn" disabled={!!busySku} onClick={() => void openPortal()}>
                  {busySku === 'portal' ? t('Opening…') : t('Manage billing')}
                </button>
              </div>
            )}

            {ledgerLoading && !ledgerLoaded && <p className="billing-footnote">{t('Loading…')}</p>}
            {ledgerLoaded && ledger.length === 0 && (
              <p className="billing-footnote">{t('No credit activity yet.')}</p>
            )}
            {ledger.length > 0 && (
              <ul className="billing-ledger">
                {ledger.map((item) => {
                  const positive = item.deltaCredits > 0
                  return (
                    <li key={item.id}>
                      <div className="billing-ledger-info">
                        <span>{ledgerLabel(item)}</span>
                        <small>{formatDateTime(item.createdAt)}</small>
                      </div>
                      <div className={`billing-ledger-amt ${positive ? 'plus' : 'minus'}`}>
                        <strong>
                          {positive ? '+' : '-'}
                          {formatCredits(Math.abs(item.deltaCredits))} {t('Credits')}
                        </strong>
                        <small>{t('Balance: {0}', formatCredits(item.balanceAfterCredits))}</small>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {ledgerCursor !== null && (
              <button type="button" className="btn small" disabled={ledgerLoading} onClick={() => void loadMoreLedger()}>
                {ledgerLoading ? t('Loading…') : t('Load more')}
              </button>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
