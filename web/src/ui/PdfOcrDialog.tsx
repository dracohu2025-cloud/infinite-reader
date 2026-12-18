import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatCredits } from '../../../shared/billing.ts'
import { parsePageRanges, type OcrScope, type PdfOcrEstimate, type PdfOcrState } from '../../../shared/pdfOcr.ts'
import { ApiError } from '../api/http'
import { ocrApi } from '../api/ocr'
import { t } from '../i18n'
import { getStorageMode, isLocalBookId } from '../storage'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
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
  const [scope, setScope] = useState<OcrScope>(defaultScope)
  const [ranges, setRanges] = useState('')
  const [splitSpread, setSplitSpread] = useState(spreadDetected)
  const [jobState, setJobState] = useState<PdfOcrState | null>(null)
  const [estimate, setEstimate] = useState<PdfOcrEstimate | null>(null)
  const [loadingEstimate, setLoadingEstimate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)

  const rangesValid = scope !== 'ranges' || (pageCount > 0 && parsePageRanges(ranges, pageCount) !== null)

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
        if (next.status === 'ready' || (next.status === 'failed' && next.errorCode === 'insufficient_credits')) {
          void useReader.getState().refreshBilling()
        }
        if (next.status === 'running') {
          timer = setTimeout(() => void poll(), 3500)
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

  // Refresh live Credits estimate whenever scope / ranges / splitSpread changes.
  useEffect(() => {
    if (!isCloudBook || !rangesValid) return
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
  }, [bookId, isCloudBook, scope, ranges, splitSpread, rangesValid, refreshTick])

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

  const running = jobState?.status === 'running'
  const paused = jobState?.status === 'canceled' || jobState?.status === 'failed' || jobState?.status === 'interrupted'
  const ready = jobState?.status === 'ready' || Boolean(current.meta.hasOcrDoc)
  const canResumeJob = Boolean(
    paused && jobState && jobState.completedBatches < jobState.totalBatches,
  )
  const noMissingTarget = scope === 'missing_only' && missingPages.length === 0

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
          <span className="pdf-ocr-eyebrow">{t('PDF OCR 识别')}</span>
          <h2 id="pdf-ocr-title">{current.meta.title || t('Untitled')}</h2>
          <p className="pdf-ocr-desc">
            {t('通过云端文档识别引擎提取扫描/乱码正文、表格、公式与插图，并重建可重排书页与 AI 检索索引。')}
          </p>
        </div>
        <button type="button" className="ib" aria-label={t('关闭 OCR 面板')} onClick={closePdfOcr}>
          <Icon.close size={18} />
        </button>
      </header>

      <div className="pdf-ocr-body">
        {!isCloudBook && (
          <div className="pdf-ocr-banner info" role="status">
            {t('云端 OCR 需要登录并将该 PDF 上传至云书架。本地模式仍可免费原版翻阅，以及对数字原生 PDF 进行本地免费重排。')}
          </div>
        )}

        {isCloudBook && estimate && !estimate.configured && (
          <div className="pdf-ocr-banner error" role="alert">
            {t('当前部署尚未配置云端 OCR 服务密钥。')}
          </div>
        )}

        {error && (
          <div className="pdf-ocr-banner error" role="alert">
            {error}
          </div>
        )}

        {isCloudBook && running && jobState && (
          <div className="pdf-ocr-progress" role="status" aria-live="polite">
            <p>
              {t(
                '正在后台识别 · 第 {0} / {1} 页（批次 {2}/{3}）',
                jobState.completedPages,
                jobState.totalPages,
                Math.min(jobState.totalBatches, jobState.completedBatches + 1),
                jobState.totalBatches,
              )}
            </p>
            <progress value={jobState.completedPages} max={Math.max(1, jobState.totalPages)} />
            <small>
              {t('已消耗 {0} Credits', formatCredits(jobState.chargedCredits))} ·{' '}
              {t('可关闭此窗口，识别会在云端后台继续并自动保存进度。')}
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

        {isCloudBook && ready && !running && (
          <div className="pdf-ocr-banner success" role="status">
            <div>
              {jobState && jobState.totalPages > 0
                ? t('识别已完成！共处理 {0} 页，已重建重排正文与 AI 检索索引。', jobState.totalPages)
                : t('OCR 识别已完成')}
            </div>
            <div className="pdf-ocr-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn primary"
                onClick={() => void applyCompletedPdfOcr(bookId)}
              >
                {t('切换到重排视图')}
              </button>
            </div>
          </div>
        )}

        {isCloudBook && paused && jobState && (
          <div className="pdf-ocr-banner error" role="alert">
            <div>
              {jobState.status === 'canceled'
                ? t('识别已暂停，已完成 {0} / {1} 页；后续续跑将复用已完成批次。', jobState.completedPages, jobState.totalPages)
                : `${t('识别未完成（已完成 {0} / {1} 页）。', jobState.completedPages, jobState.totalPages)} ${ocrErrorText(jobState.errorCode)}`}
            </div>
          </div>
        )}

        {isCloudBook && !running && (
          <>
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
                  <span>{t('全书识别')}</span>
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
                  <span>{t('仅缺字/扫描页')}</span>
                  <small>{missingPages.length > 0 ? t('共 {0} 页', missingPages.length) : t('未检测到缺字或扫描页。')}</small>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={scope === 'ranges'}
                  className={'pdf-ocr-scope-btn' + (scope === 'ranges' ? ' on' : '')}
                  onClick={() => setScope('ranges')}
                >
                  <span>{t('自定义页码')}</span>
                  <small>1-20, 45</small>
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
                <small style={{ color: '#8a2720' }}>{t('页码范围格式无效或超出本书总页数。')}</small>
              )}
            </div>

            <label className="pdf-ocr-check">
              <input
                type="checkbox"
                checked={splitSpread}
                onChange={(e) => setSplitSpread(e.target.checked)}
              />
              <span>
                <strong>{t('送检前拆分双页拼扫')}</strong>
                <small>
                  {t('将双页合并扫描的横向页面沿中缝裁成左右单页再识别，避免两页跨栏混读（按拆后单页计费）。')}
                </small>
              </span>
            </label>

            {estimate && !noMissingTarget && rangesValid && (
              <div className="pdf-ocr-card">
                <div className="pdf-ocr-metric">
                  <span>{t('待识别物理页')}</span>
                  <strong>{t('共 {0} 页', estimate.pageCount)}</strong>
                  {estimate.splitSpread && (
                    <small>
                      {t('预计计费页数')}: {estimate.billedPages}
                    </small>
                  )}
                </div>
                <div className="pdf-ocr-metric">
                  <span>{t('预计消耗')}</span>
                  <strong>
                    {loadingEstimate ? t('Loading…') : `${formatCredits(estimate.estimatedCredits)} ${t('Credits')}`}
                  </strong>
                  <small>{t('每页 {0} Credits', formatCredits(estimate.creditsPerPage))}</small>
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

            <div className="pdf-ocr-actions">
              <button type="button" className="btn" onClick={closePdfOcr}>
                {t('Close')}
              </button>
              {aiLocked ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    closePdfOcr()
                    openBilling({ tab: billing?.plan === 'pro' ? 'topup' : 'plans' })
                  }}
                >
                  {billing?.plan === 'pro' ? t('Buy Credits') : t('Subscribe to unlock')}
                </button>
              ) : estimate && estimate.billingEnforced && !estimate.affordable ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    closePdfOcr()
                    openBilling({ tab: billing?.plan === 'pro' ? 'topup' : 'plans' })
                  }}
                >
                  {billing?.plan === 'pro' ? t('Buy Credits') : t('Get more Credits')}
                </button>
              ) : (
                <>
                  {canResumeJob && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || !estimate?.configured}
                      onClick={() => void startOrResume(true)}
                    >
                      {busy ? t('正在启动识别…') : t('继续识别（已完成页不重复扣费）')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={canResumeJob ? 'btn' : 'btn primary'}
                    disabled={
                      busy ||
                      noMissingTarget ||
                      !rangesValid ||
                      (scope === 'ranges' && !ranges.trim()) ||
                      (estimate !== null && !estimate.configured)
                    }
                    onClick={() => void startOrResume(false)}
                  >
                    {busy ? t('正在启动识别…') : ready || canResumeJob ? t('重新全量识别') : t('开始识别')}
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
