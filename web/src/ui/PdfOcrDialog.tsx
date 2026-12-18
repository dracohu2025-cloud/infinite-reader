import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatCredits } from '../../../shared/billing.ts'
import { parsePageRanges, type OcrScope, type PdfOcrEstimate, type PdfOcrState } from '../../../shared/pdfOcr.ts'
import { ApiError } from '../api/http'
import { ocrApi } from '../api/ocr'
import { t } from '../i18n'
import { getStorageMode, isLocalBookId } from '../storage'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
import { derivePdfOcrViewModel, reRunActionKey } from './pdfOcrPresentation'
import './pdf-ocr.css'

function ocrErrorText(code?: string | null): string {
  if (code === 'insufficient_credits') return t('Credits balance is insufficient. Please subscribe or purchase a credit pack.')
  if (code === 'ocr_unavailable') return t('PDF 识别服务暂不可用，请稍后重试。')
  if (code === 'ocr_rate_limited') return t('PDF 识别请求频率受限，请稍后续跑。')
  if (code === 'ocr_upstream' || code === 'ocr_timeout' || code === 'ocr_network' || code === 'ocr_invalid_response') {
    return t('PDF 识别上游返回异常，已完成批次已保留，可稍后续跑。')
  }
  return t('PDF 识别服务暂不可用，请稍后重试。')
}

export function PdfOcrDialog() {
  const open = useReader((s) => s.pdfOcrOpen)
  const current = useReader((s) => s.current)
  if (!open || !current || current.meta.format !== 'pdf') return null
  return <PdfOcrDialogInner key={current.meta.id} />
}

function PdfOcrDialogInner() {
  const current = useReader((s) => s.current)!
  const session = useReader((s) => s.session)
  const billing = useReader((s) => s.billing)
  const scene = useReader((s) => s.scene)
  const closePdfOcr = useReader((s) => s.closePdfOcr)
  const openBilling = useReader((s) => s.openBilling)
  const applyCompletedPdfOcr = useReader((s) => s.applyCompletedPdfOcr)

  const bookId = current.meta.id
  const pdfSession = current.pdfSession
  const pageCount = pdfSession?.inspection.pageCount ?? current.meta.pageCount ?? 0
  const missingPages = pdfSession?.pdfMeta.missingTextPages ?? current.meta.pdfMeta?.missingTextPages ?? []
  const spreadDetected = Boolean(pdfSession?.pdfMeta.spreadScanned ?? current.meta.pdfMeta?.spreadScanned)
  const isCloudBook = session.status === 'user' && getStorageMode() === 'api' && !isLocalBookId(bookId)
  const aiLocked = billing?.mode === 'enforce' && !billing.canUseAi

  const defaultScope: OcrScope =
    (pdfSession?.profile ?? current.meta.pdfProfile) === 'hybrid' && missingPages.length > 0
      ? 'missing_only'
      : 'all'

  const dialog = useRef<HTMLDialogElement>(null)
  const wasRunningRef = useRef(false)
  const [scope, setScope] = useState<OcrScope>(defaultScope)
  const [ranges, setRanges] = useState('')
  const [splitSpread, setSplitSpread] = useState(spreadDetected)
  const [reOcrOpen, setReOcrOpen] = useState(false)
  const [jobState, setJobState] = useState<PdfOcrState | null>(null)
  const [estimate, setEstimate] = useState<PdfOcrEstimate | null>(null)
  const [loadingEstimate, setLoadingEstimate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)

  const rangesValid = scope !== 'ranges' || (pageCount > 0 && parsePageRanges(ranges, pageCount) !== null)
  const needsBillingAction = Boolean(aiLocked || (estimate?.billingEnforced && !estimate.affordable))
  const vm = derivePdfOcrViewModel({
    isCloudBook,
    jobState,
    hasOcrDoc: Boolean(current.meta.hasOcrDoc),
    reOcrOpen,
    scope,
    needsBillingAction,
  })
  const noMissingTarget = scope === 'missing_only' && missingPages.length === 0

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

  // Poll OCR job status while dialog is open and job is running.
  useEffect(() => {
    if (!isCloudBook) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let reading = false

    const poll = async () => {
      if (controller.signal.aborted || reading || document.hidden) return
      reading = true
      clearTimeout(timer)
      try {
        const next = await ocrApi.status(bookId, controller.signal)
        if (controller.signal.aborted) return
        setJobState(next)
        if (next.status === 'running') {
          wasRunningRef.current = true
          timer = setTimeout(() => void poll(), 3500)
        } else {
          const finishedNow = wasRunningRef.current && next.status === 'ready'
          wasRunningRef.current = false
          if (finishedNow) {
            void useReader.getState().applyCompletedPdfOcr(bookId, { closeDialog: false, quiet: true })
          }
          if (next.status === 'ready' || (next.status === 'failed' && next.errorCode === 'insufficient_credits')) {
            void useReader.getState().refreshBilling()
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : t('Network error'))
        }
      } finally {
        reading = false
      }
    }

    void poll()
    const onWake = () => void poll()
    window.addEventListener('focus', onWake)
    document.addEventListener('visibilitychange', onWake)
    return () => {
      controller.abort()
      clearTimeout(timer)
      window.removeEventListener('focus', onWake)
      document.removeEventListener('visibilitychange', onWake)
    }
  }, [bookId, isCloudBook, refreshTick])

  // Fetch live estimate only when setup / re-OCR controls are visible and range syntax is valid.
  useEffect(() => {
    if (!isCloudBook || !vm.showReOcrControls || !rangesValid) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setLoadingEstimate(true)
      void ocrApi
        .estimate(
          bookId,
          { scope, ...(scope === 'ranges' ? { ranges } : {}), splitSpread },
          controller.signal,
        )
        .then((est) => {
          if (controller.signal.aborted) return
          setEstimate(est)
          setError(null)
        })
        .catch((err) => {
          if (controller.signal.aborted) return
          setEstimate(null)
          if (err instanceof ApiError) setError(err.message)
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoadingEstimate(false)
        })
    }, scope === 'ranges' ? 280 : 0)

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [bookId, isCloudBook, vm.showReOcrControls, scope, ranges, splitSpread, rangesValid, refreshTick])

  const startOrResume = async (resume: boolean) => {
    if (busy || !isCloudBook) return
    if (!resume && !rangesValid) {
      setError(t('页码范围格式无效或超出本书总页数。'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const next = await ocrApi.start(bookId, {
        scope,
        ...(scope === 'ranges' ? { ranges } : {}),
        splitSpread,
        resume,
      })
      setJobState(next)
      if (next.status === 'running') setReOcrOpen(false)
      setRefreshTick((n) => n + 1)
    } catch (err) {
      if (err instanceof ApiError && err.code === 'insufficient_credits') {
        void useReader.getState().refreshBilling()
      } else {
        setError(err instanceof Error ? err.message : t('Network error'))
      }
    } finally {
      setBusy(false)
    }
  }

  const cancelJob = async () => {
    if (stopping || !isCloudBook) return
    setStopping(true)
    setError(null)
    try {
      const next = await ocrApi.cancel(bookId)
      setJobState(next)
      setRefreshTick((n) => n + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Network error'))
    } finally {
      setStopping(false)
    }
  }

  const openBillingFromDialog = () => {
    closePdfOcr()
    openBilling({ tab: billing?.plan === 'pro' ? 'topup' : 'plans' })
  }

  const startDisabled =
    busy ||
    noMissingTarget ||
    !rangesValid ||
    (scope === 'ranges' && !ranges.trim()) ||
    (estimate !== null && !estimate.configured)

  const renderControls = () => (
    <>
      {estimate && !estimate.configured && (
        <div className="pdf-ocr-banner error" role="alert">
          {t('当前部署尚未配置云端 OCR 服务密钥。')}
        </div>
      )}

      <div className="pdf-ocr-section">
        <span className="pdf-ocr-label">{t('识别范围')}</span>
        <div className="pdf-ocr-scopes" role="radiogroup" aria-label={t('识别范围')}>
          <button
            type="button"
            role="radio"
            aria-checked={scope === 'all'}
            className={'pdf-ocr-scope-btn' + (scope === 'all' ? ' on' : '')}
            onClick={() => setScope('all')}
          >
            <span>{t('识别全书')}</span>
            <small>{t('共 {0} 页', pageCount)}</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={scope === 'missing_only'}
            className={'pdf-ocr-scope-btn' + (scope === 'missing_only' ? ' on' : '')}
            disabled={missingPages.length === 0}
            onClick={() => setScope('missing_only')}
          >
            <span>{t('仅扫描/无字页')}</span>
            <small>{missingPages.length > 0 ? t('共 {0} 页', missingPages.length) : t('全部页已有文字')}</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={scope === 'ranges'}
            className={'pdf-ocr-scope-btn' + (scope === 'ranges' ? ' on' : '')}
            onClick={() => setScope('ranges')}
          >
            <span>{t('指定页码')}</span>
            <small>{t('如 1-20, 45')}</small>
          </button>
        </div>

        {scope === 'ranges' && (
          <input
            type="text"
            className="pdf-ocr-range-input"
            value={ranges}
            placeholder={t('输入页码范围，例如 1-20, 45, 60-75')}
            onChange={(e) => setRanges(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
        )}
        {scope === 'ranges' && ranges.trim().length > 0 && !rangesValid && (
          <small className="pdf-ocr-field-error">{t('页码范围格式无效或超出本书总页数。')}</small>
        )}
      </div>

      <label className="pdf-ocr-check">
        <input
          type="checkbox"
          checked={splitSpread}
          onChange={(e) => setSplitSpread(e.target.checked)}
        />
        <span>
          <strong>{t('自动拆分双页拼扫')}</strong>
          <small>
            {t('如果 PDF 是左右两页合拍在一张宽图里，会先从中缝裁成单页再识别，避免文字跨页混读（按拆开后的页数计费）。')}
          </small>
        </span>
      </label>

      {estimate && !noMissingTarget && rangesValid && (
        <div className="pdf-ocr-card">
          <div className="pdf-ocr-metric">
            <span>{t('识别页数')}</span>
            <strong>{t('共 {0} 页', estimate.pageCount)}</strong>
            {estimate.splitSpread && estimate.billedPages !== estimate.pageCount && (
              <small>{t('双页拆分后按 {0} 页计费', estimate.billedPages)}</small>
            )}
          </div>
          <div className="pdf-ocr-metric">
            <span>{t('预计费用')}</span>
            <strong>
              {loadingEstimate ? t('Loading…') : t('约 {0} Credits', formatCredits(estimate.estimatedCredits))}
            </strong>
            <small>{t('约 {0} Credits / 页', formatCredits(estimate.creditsPerPage))}</small>
          </div>
          {estimate.billingEnforced && (
            <div className="pdf-ocr-metric">
              <span>{t('当前余额')}</span>
              <strong>
                {formatCredits(estimate.balanceCredits)} {t('Credits')}
              </strong>
            </div>
          )}
        </div>
      )}

      {estimate && estimate.billingEnforced && !estimate.affordable && (
        <div className="pdf-ocr-banner info" role="status">
          {t('余额不足以完成本次全部页数，可先充值或缩小页码范围。')}
        </div>
      )}
    </>
  )

  return (
    <dialog
      ref={dialog}
      className="pdf-ocr-dialog"
      data-ui
      aria-labelledby="pdf-ocr-title"
      onCancel={(e) => {
        e.preventDefault()
        closePdfOcr()
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return
        const r = e.currentTarget.getBoundingClientRect()
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closePdfOcr()
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header className="pdf-ocr-header">
        <div>
          <span className="pdf-ocr-eyebrow">{t('PDF 文字识别')}</span>
          <h2 id="pdf-ocr-title">{current.meta.title || t('Untitled')}</h2>
          <p className="pdf-ocr-desc">
            {vm.phase === 'ready'
              ? t('文字识别已完成，原版书页现已支持划词高亮、记笔记与 AI 问答。')
              : t('将扫描或乱码 PDF 识别为清晰文字，完成后可直接在原版书页上划词、记笔记和向 AI 提问。')}
          </p>
        </div>
        <button type="button" className="ib" aria-label={t('关闭 OCR 面板')} onClick={closePdfOcr}>
          <Icon.close size={18} />
        </button>
      </header>

      <div className="pdf-ocr-body">
        {vm.phase === 'unauthenticated' && (
          <>
            <div className="pdf-ocr-banner info" role="status">
              {t('云端 OCR 需要登录并将该 PDF 上传至云书架。本地模式仍可免费原版翻阅，数字原生 PDF 可直接划词。')}
            </div>
            <div className="pdf-ocr-actions">
              <button type="button" className="btn" onClick={closePdfOcr}>
                {t('Close')}
              </button>
            </div>
          </>
        )}

        {error && (
          <div className="pdf-ocr-banner error" role="alert">
            {error}
          </div>
        )}

        {vm.phase === 'running' && jobState && (
          <div className="pdf-ocr-progress" role="status" aria-live="polite">
            <p>
              {t(
                '正在识别文字 · 第 {0} / {1} 页（第 {2}/{3} 批）',
                jobState.completedPages,
                jobState.totalPages,
                Math.min(jobState.totalBatches, jobState.completedBatches + 1),
                jobState.totalBatches,
              )}
            </p>
            <progress value={jobState.completedPages} max={Math.max(1, jobState.totalPages)} />
            <small>
              {t('已消耗 {0} Credits', formatCredits(jobState.chargedCredits))} ·{' '}
              {t('可先关闭此窗口，识别会在后台继续。')}
            </small>
            <div className="pdf-ocr-actions">
              <button type="button" className="btn" onClick={() => setRefreshTick((n) => n + 1)}>
                {t('刷新状态')}
              </button>
              <button type="button" className="btn" disabled={stopping} onClick={() => void cancelJob()}>
                {stopping ? t('正在停止…') : t('停止任务')}
              </button>
            </div>
          </div>
        )}

        {vm.phase === 'ready' && (
          <>
            <div className="pdf-ocr-summary-card" role="status">
              <div className="pdf-ocr-summary-head">
                <span className="pdf-ocr-summary-badge" aria-hidden>
                  <Icon.checkCircle size={18} />
                </span>
                <div>
                  <strong>{t('文字识别已完成')}</strong>
                  <p>
                    {jobState && jobState.totalPages > 0
                      ? t('已提取全书 {0} 页文字，现可直接在原版书页上划词高亮、记笔记与向 AI 提问。', jobState.totalPages)
                      : t('全书文字已就绪，现可直接在原版书页上划词高亮、记笔记与向 AI 提问。')}
                  </p>
                </div>
              </div>
              {jobState && (jobState.totalPages > 0 || jobState.chargedCredits > 0) && (
                <div className="pdf-ocr-summary-stats">
                  {jobState.totalPages > 0 && (
                    <div className="pdf-ocr-metric">
                      <span>{t('已识别页数')}</span>
                      <strong>{t('共 {0} 页', jobState.totalPages)}</strong>
                      {jobState.splitSpread && <small>{t('已自动拆为单页')}</small>}
                    </div>
                  )}
                  {jobState.chargedCredits > 0 && (
                    <div className="pdf-ocr-metric">
                      <span>{t('实际消耗')}</span>
                      <strong>
                        {formatCredits(jobState.chargedCredits)} {t('Credits')}
                      </strong>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="pdf-ocr-reocr-wrap">
              <button
                type="button"
                className="pdf-ocr-reocr-toggle"
                aria-expanded={reOcrOpen}
                onClick={() => setReOcrOpen((open) => !open)}
              >
                <span>
                  <strong>{t('需要重新识别或补扫部分页码？')}</strong>
                  <small>{t('仅在发现漏字、漏页或跨栏错乱时需要重跑；重新识别会按所选页数重新计费。')}</small>
                </span>
                <span className="pdf-ocr-reocr-chevron" aria-hidden>
                  {reOcrOpen ? <Icon.up size={16} /> : <Icon.right size={16} />}
                </span>
              </button>

              {reOcrOpen && (
                <div className="pdf-ocr-reocr-panel">
                  {renderControls()}
                  <div className="pdf-ocr-reocr-actions">
                    {needsBillingAction ? (
                      <button type="button" className="btn" onClick={openBillingFromDialog}>
                        {aiLocked
                          ? billing?.plan === 'pro' ? t('Buy Credits') : t('Subscribe to unlock')
                          : billing?.plan === 'pro' ? t('Buy Credits') : t('Get more Credits')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        disabled={startDisabled}
                        onClick={() => void startOrResume(false)}
                      >
                        {busy ? t('正在启动识别…') : t(reRunActionKey(scope, false))}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="pdf-ocr-actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  if (!current.meta.hasOcrDoc || !pdfSession?.canonicalDoc) {
                    void applyCompletedPdfOcr(bookId)
                  } else {
                    closePdfOcr()
                  }
                }}
              >
                {t('继续阅读')}
              </button>
            </div>
          </>
        )}

        {vm.phase === 'setup' && (
          <>
            {vm.paused && jobState && (
              <div className="pdf-ocr-banner error" role="alert">
                {jobState.status === 'canceled'
                  ? t('识别已暂停，已完成 {0} / {1} 页。继续识别将自动跳过已完成页，不重复扣费。', jobState.completedPages, jobState.totalPages)
                  : `${t('识别未完成（已完成 {0} / {1} 页）。', jobState.completedPages, jobState.totalPages)} ${ocrErrorText(jobState.errorCode)}`}
              </div>
            )}

            {renderControls()}

            <div className="pdf-ocr-actions">
              <button type="button" className="btn" onClick={closePdfOcr}>
                {t('Close')}
              </button>
              {vm.primaryAction === 'billing' ? (
                <button type="button" className="btn primary" onClick={openBillingFromDialog}>
                  {aiLocked
                    ? billing?.plan === 'pro' ? t('Buy Credits') : t('Subscribe to unlock')
                    : billing?.plan === 'pro' ? t('Buy Credits') : t('Get more Credits')}
                </button>
              ) : (
                <>
                  {vm.canResumeJob && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || !estimate?.configured}
                      onClick={() => void startOrResume(true)}
                    >
                      {busy ? t('正在启动识别…') : t('继续未完识别（不重复扣费）')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={vm.highlightStartButton ? 'btn primary' : 'btn'}
                    disabled={startDisabled}
                    onClick={() => void startOrResume(false)}
                  >
                    {busy ? t('正在启动识别…') : vm.canResumeJob || vm.ready ? t(reRunActionKey(scope, vm.canResumeJob)) : t('开始识别')}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </dialog>
  )
}
