import { useEffect, useRef, useState } from 'react'
import { needsOcrProfile } from '../../../shared/pdfProfile.ts'
import { t } from '../i18n'
import { useReader } from '../store/useReader'
import './pdf-controls.css'

export function PdfControls({ openMenu, onOpenChange }: { openMenu: boolean; onOpenChange: (open: boolean) => void }) {
  const current = useReader((s) => s.current)
  const pdfJumpHistory = useReader((s) => s.pdfJumpHistory)
  const setPdfReadingMode = useReader((s) => s.setPdfReadingMode)
  const updatePdfPresentation = useReader((s) => s.updatePdfPresentation)
  const jumpToPdfLabel = useReader((s) => s.jumpToPdfLabel)
  const jumpBackPdf = useReader((s) => s.jumpBackPdf)
  const openPdfOcr = useReader((s) => s.openPdfOcr)
  const say = useReader((s) => s.say)

  const ref = useRef<HTMLDivElement>(null)
  const [pageInput, setPageInput] = useState('')

  useEffect(() => {
    if (!openMenu) return
    const away = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOpenChange(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onOpenChange(false)
    }
    window.addEventListener('pointerdown', away)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('pointerdown', away)
      window.removeEventListener('keydown', esc)
    }
  }, [openMenu, onOpenChange])

  if (!current || current.meta.format !== 'pdf' || !current.pdfSession) return null

  const session = current.pdfSession
  const mode = current.readingMode ?? 'original'
  const pres = current.pdfPresentation ?? session.presentation
  const profile = session.profile
  const needsOcr = needsOcrProfile(profile)
  const hasOcrDoc = Boolean(current.meta.hasOcrDoc || session.canonicalDoc?.source === 'pdf_ocr' || session.canonicalDoc?.source === 'pdf_hybrid')
  const canReflow = session.canReflow || hasOcrDoc

  const profileHint =
    profile === 'scanned_with_ocr_layer'
      ? t('检测到旧版内置隐藏 OCR 层，可能存在错字或划词漂移。')
      : profile === 'digital_garbled'
        ? t('检测到 PDF 文本层编码异常，建议通过 OCR 识别重建正文。')
        : profile === 'scanned_image'
          ? t('检测到扫描版 PDF，当前可直接原版翻阅；也可启动云端 OCR 识别重排。')
          : profile === 'hybrid'
            ? t('检测到混合型 PDF（含 {0} 页缺字/扫描页），其余数字页已支持划词与重排。', session.pdfMeta.missingTextPages.length)
            : null

  return (
    <div className="pdf-ctrl-wrap" ref={ref}>
      {pdfJumpHistory.length > 0 && mode === 'original' && (
        <button
          type="button"
          className="pdf-pill pdf-back-btn"
          title={t('返回跳转前页')}
          onClick={() => jumpBackPdf()}
        >
          ↩
        </button>
      )}
      <button
        type="button"
        className={'pdf-pill' + (openMenu ? ' on' : '')}
        aria-expanded={openMenu}
        aria-haspopup="dialog"
        title={t('PDF 版式与视图设置')}
        onClick={() => onOpenChange(!openMenu)}
      >
        <span>{t('PDF')}</span>
        <span className="pdf-pill-tag">{mode === 'reflow' ? t('重排') : t('原版')}</span>
      </button>

      {openMenu && (
        <div className="pdf-pop" data-ui role="dialog" aria-label={t('PDF 版式与视图设置')} onMouseDown={(e) => e.stopPropagation()}>
          <div className="pdf-pop-head">
            <span>{t('PDF 视图与版式')}</span>
            <span className="pdf-pop-pages">{t('共 {0} 页', session.inspection.pageCount)}</span>
          </div>

          <div className="pdf-row">
            <label>{t('阅读模式')}</label>
            <div className="pdf-seg">
              <button type="button" className={mode === 'original' ? 'on' : ''} onClick={() => void setPdfReadingMode('original')}>
                {t('原版保真')}
              </button>
              <button
                type="button"
                className={mode === 'reflow' ? 'on' : ''}
                disabled={!canReflow}
                title={canReflow ? t('基于文本层免费重排') : t('扫描版需先完成 OCR 识别')}
                onClick={() => void setPdfReadingMode('reflow')}
              >
                {t('智能重排')}
              </button>
            </div>
          </div>

          {mode === 'original' && (
            <>
              <div className="pdf-row">
                <label>{t('翻页方向')}</label>
                <div className="pdf-seg">
                  <button type="button" className={pres.readingDirection === 'ltr' ? 'on' : ''} onClick={() => void updatePdfPresentation({ readingDirection: 'ltr' })}>
                    {t('左开 (LTR)')}
                  </button>
                  <button type="button" className={pres.readingDirection === 'rtl' ? 'on' : ''} onClick={() => void updatePdfPresentation({ readingDirection: 'rtl' })}>
                    {t('右开 (RTL)')}
                  </button>
                </div>
              </div>

              <div className="pdf-row">
                <label>{t('拼扫拆页')}</label>
                <div className="pdf-seg">
                  <button type="button" className={pres.pageSplit === 'auto' ? 'on' : ''} onClick={() => void updatePdfPresentation({ pageSplit: 'auto' })}>
                    {t('自动')}
                  </button>
                  <button type="button" className={pres.pageSplit === 'none' ? 'on' : ''} onClick={() => void updatePdfPresentation({ pageSplit: 'none' })}>
                    {t('不拆')}
                  </button>
                  <button type="button" className={pres.pageSplit === 'spread_ltr' ? 'on' : ''} onClick={() => void updatePdfPresentation({ pageSplit: 'spread_ltr' })}>
                    {t('左→右')}
                  </button>
                  <button type="button" className={pres.pageSplit === 'spread_rtl' ? 'on' : ''} onClick={() => void updatePdfPresentation({ pageSplit: 'spread_rtl' })}>
                    {t('右→左')}
                  </button>
                </div>
              </div>

              <div className="pdf-row">
                <label>{t('对开排布')}</label>
                <div className="pdf-seg">
                  <button type="button" className={pres.spreadParity === 'cover_right' ? 'on' : ''} onClick={() => void updatePdfPresentation({ spreadParity: 'cover_right' })}>
                    {t('封面在右')}
                  </button>
                  <button type="button" className={pres.spreadParity === 'paired' ? 'on' : ''} onClick={() => void updatePdfPresentation({ spreadParity: 'paired' })}>
                    {t('首页成对')}
                  </button>
                  <button type="button" className={pres.spreadParity === 'single_sheet' ? 'on' : ''} onClick={() => void updatePdfPresentation({ spreadParity: 'single_sheet' })}>
                    {t('单页展示')}
                  </button>
                </div>
              </div>

              <div className="pdf-row">
                <label>{t('扫描纸面')}</label>
                <div className="pdf-seg">
                  <button type="button" className={pres.scanEnhance === 'off' ? 'on' : ''} onClick={() => void updatePdfPresentation({ scanEnhance: 'off' })}>
                    {t('原片')}
                  </button>
                  <button type="button" className={pres.scanEnhance === 'clean_paper' ? 'on' : ''} onClick={() => void updatePdfPresentation({ scanEnhance: 'clean_paper' })}>
                    {t('去灰提亮')}
                  </button>
                </div>
              </div>

              <form
                className="pdf-jump-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!jumpToPdfLabel(pageInput)) {
                    say(t('未找到对应页码'))
                  } else {
                    setPageInput('')
                    onOpenChange(false)
                  }
                }}
              >
                <input
                  type="text"
                  value={pageInput}
                  placeholder={t('输入页码或罗马页标，如 42 / xii')}
                  onChange={(e) => setPageInput(e.target.value)}
                  onKeyDown={(e) => e.stopPropagation()}
                />
                <button type="submit">{t('跳转')}</button>
              </form>
            </>
          )}

          {needsOcr && profileHint && !hasOcrDoc && <p className="pdf-hint">{profileHint}</p>}

          <button
            type="button"
            className={'pdf-ocr-cta' + (needsOcr && !hasOcrDoc ? ' primary' : '')}
            onClick={() => {
              onOpenChange(false)
              openPdfOcr()
            }}
          >
            {hasOcrDoc
              ? t('管理 / 查看 OCR')
              : profile === 'hybrid' && session.pdfMeta.missingTextPages.length > 0
                ? t('定向补扫缺字页 ({0} 页)', session.pdfMeta.missingTextPages.length)
                : needsOcr
                  ? t('云端 OCR 识别重排')
                  : t('AI 精排 / OCR 识别')}
          </button>
        </div>
      )}
    </div>
  )
}
