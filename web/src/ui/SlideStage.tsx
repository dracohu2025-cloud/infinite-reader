import { Fragment, useLayoutEffect, useRef } from 'react'
import type { ChapterSlide } from '../../../shared/slides'
import { t } from '../i18n'

/**
 * Pure presentational workspace (left outline + 16:9 slide stage supporting all 10 layouts).
 * Shared between the authenticated SlidesDialog and the isolated public /s/:token share page.
 */
export function SlideStage({
  slides,
  page,
  activeFocusItem,
  onSelectPage,
}: {
  slides: ChapterSlide[]
  page: number
  activeFocusItem: number | null
  onSelectPage: (index: number) => void
}) {
  const article = useRef<HTMLElement>(null)
  const slideCount = slides.length
  const safePage = slideCount > 0 ? Math.min(page, slideCount - 1) : 0
  const slide = slides[safePage]

  useLayoutEffect(() => {
    article.current?.scrollTo(0, 0)
  }, [safePage])

  if (!slide) return null

  const count = slide.items.length
  const itemsEl = (
    <div className={`slide-items${activeFocusItem !== null ? ' has-focus' : ''}`} data-count={count}>
      {slide.items.map((item, i) => {
        const isShortStat = slide.layout === 'stats' && [...item.heading.trim()].length <= 10
        return (
          <Fragment key={i}>
            {slide.layout === 'flow' && i > 0 && (
              <span className="slide-flow-arrow" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 8h10M9 4l4 4-4 4" />
                </svg>
              </span>
            )}
            <section className={`slide-item${activeFocusItem === i ? ' is-focused' : ''}${isShortStat ? ' is-stat-short' : ''}`}>
              <span className="slide-item-number" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
              <div className="slide-item-body"><h4>{item.heading}</h4><p>{item.text}</p></div>
            </section>
          </Fragment>
        )
      })}
      {slide.layout === 'comparison' && count === 2 && (
        <span className="slide-compare-vs" aria-hidden="true">⇄</span>
      )}
    </div>
  )

  return (
    <div className="slides-workspace">
      <nav className="slides-outline" aria-label={t('幻灯片目录')}>
        {slides.map((s, i) => (
          <button
            key={i}
            type="button"
            className={i === safePage ? 'active' : ''}
            aria-current={i === safePage ? 'step' : undefined}
            onClick={() => onSelectPage(i)}
          >
            <span>{String(i + 1).padStart(2, '0')}</span>
            <b>{s.title}</b>
          </button>
        ))}
      </nav>
      <div className="slides-stage">
        <article
          key={safePage}
          ref={article}
          className={`chapter-slide layout-${slide.layout}`}
          data-count={count}
          aria-label={t('第 {0} 页，共 {1} 页', safePage + 1, slideCount)}
          tabIndex={0}
        >
          <div className="slide-topline">
            <span>{t('章节精要')}</span>
            <span>{String(safePage + 1).padStart(2, '0')} / {String(slideCount).padStart(2, '0')}</span>
          </div>
          {slide.layout === 'spread' ? (
            <div className="slide-spread-grid">
              <div className="slide-spread-lead">
                <span className="slide-accent-rule" aria-hidden="true" />
                <h3>{slide.title}</h3>
                <p className="slide-takeaway">{slide.takeaway}</p>
              </div>
              {itemsEl}
            </div>
          ) : slide.layout === 'quote' ? (
            <div className="slide-quote-grid">
              <div className="slide-quote-panel">
                <span className="slide-quote-mark" aria-hidden="true">“</span>
                <blockquote className="slide-takeaway">{slide.takeaway}</blockquote>
                <span className="slide-accent-rule" aria-hidden="true" />
                <h3>{slide.title}</h3>
              </div>
              {itemsEl}
            </div>
          ) : slide.layout === 'hub' ? (
            <div className="slide-hub-grid" data-count={count}>
              <div className="slide-hub-center">
                <h3>{slide.title}</h3>
                <p className="slide-takeaway">{slide.takeaway}</p>
              </div>
              {itemsEl}
            </div>
          ) : (
            <>
              <h3>{slide.title}</h3>
              <p className="slide-takeaway">{slide.takeaway}</p>
              {itemsEl}
            </>
          )}
          <div className="slide-imprint">INFINITE READER</div>
        </article>
      </div>
    </div>
  )
}
