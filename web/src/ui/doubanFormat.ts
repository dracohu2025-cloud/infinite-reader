import { doubanSubjectUrl, formatDoubanRating, parseDoubanSubjectId, type DoubanSummary } from '../../../shared/douban'
import { getLocale, t } from '../i18n'

/** Strictly derive a canonical https://book.douban.com/subject/<id>/ link, never trusting arbitrary URLs. */
export function safeDoubanHref(douban?: DoubanSummary | null): string | null {
  if (!douban) return null
  const sid = parseDoubanSubjectId(douban.subjectId ?? douban.url ?? '')
  return sid ? doubanSubjectUrl(sid) : null
}

export function doubanTooltip(douban: DoubanSummary & { rating: number }): string {
  const parts = [t('豆瓣 {0}', formatDoubanRating(douban.rating))]
  if (typeof douban.ratingCount === 'number' && Number.isFinite(douban.ratingCount)) {
    parts.push(t('{0} 人评价', douban.ratingCount.toLocaleString(getLocale())))
  }
  if (douban.volumeLabel) parts.push(douban.volumeLabel)
  return parts.join(' · ')
}
