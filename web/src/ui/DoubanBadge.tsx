import { formatDoubanRating, type DoubanSummary } from '../../../shared/douban'
import { doubanTooltip, safeDoubanHref } from './doubanFormat'

/** Geometric「豆」mark matching the 3D spine Canvas seal across every OS/font. */
function DouGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="4.5" y="3.5" width="15" height="2.4" rx="1" fill="currentColor" />
      <rect x="6.2" y="8.2" width="11.6" height="6.1" rx="0.9" fill="none" stroke="currentColor" strokeWidth="2.3" />
      <path d="M9.2 15.2 L7.8 19.4 M14.8 15.2 L16.2 19.4" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
      <rect x="2.8" y="18.6" width="18.4" height="2.4" rx="1" fill="currentColor" />
    </svg>
  )
}

/** Circular retro botanical-green & warm-paper seal for spacious cover cards. */
export function DoubanCoverSeal({ douban }: { douban: DoubanSummary & { rating: number } }) {
  const label = doubanTooltip(douban)
  return (
    <span className="shelf-douban-seal" title={label} aria-label={label}>
      <span className="shelf-douban-seal-top">
        <DouGlyph size={13} />
      </span>
      <span className="shelf-douban-seal-bottom">
        {formatDoubanRating(douban.rating)}
      </span>
    </span>
  )
}

/** Compact split-tone rating pill (real link to Douban when canonical subject ID exists). */
export function DoubanCompactPill({ douban }: { douban: DoubanSummary & { rating: number } }) {
  const label = doubanTooltip(douban)
  const href = safeDoubanHref(douban)
  const content = (
    <>
      <span className="shelf-douban-pill-cap">
        <DouGlyph size={10} />
      </span>
      <span className="shelf-douban-pill-score">
        {formatDoubanRating(douban.rating)}
      </span>
    </>
  )
  if (href) {
    return (
      <a
        className="shelf-douban-pill is-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={label}
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
      >
        {content}
      </a>
    )
  }
  return (
    <span className="shelf-douban-pill" title={label} aria-label={label}>
      {content}
    </span>
  )
}
