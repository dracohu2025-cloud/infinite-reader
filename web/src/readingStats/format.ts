import { getLocale, t } from '../i18n'

export function formatDurationParts(seconds: number): { hours: number; minutes: number } {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60)
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 }
}

/** Compact pill formatting, e.g. "11h 42m" / "45 分钟". */
export function formatDurationShort(seconds: number): string {
  const totalSec = Math.max(0, Math.floor(seconds))
  if (totalSec < 60) return t('不足 1 分钟')
  const { hours, minutes } = formatDurationParts(totalSec)
  if (hours === 0) return t('{0} 分钟', minutes)
  if (minutes === 0) return t('{0}h', hours)
  return t('{0}h {1}m', hours, minutes)
}

/** Full literary reading duration, e.g. "11 小时 42 分钟" / "45 分钟". */
export function formatDurationLong(seconds: number): string {
  const totalSec = Math.max(0, Math.floor(seconds))
  if (totalSec === 0) return t('0 分钟')
  if (totalSec < 60) return t('不足 1 分钟')
  const { hours, minutes } = formatDurationParts(totalSec)
  if (hours === 0) return t('{0} 分钟', minutes)
  if (minutes === 0) return t('{0} 小时', hours)
  return t('{0} 小时 {1} 分钟', hours, minutes)
}

export function formatDeltaLabel(currentSeconds: number, prevSeconds: number): string {
  if (prevSeconds <= 0) return t('上月未记录')
  const diffMin = Math.round((currentSeconds - prevSeconds) / 60)
  if (Math.abs(diffMin) < 1) return t('与上月持平')
  const abs = Math.abs(diffMin)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  const span = h === 0 ? t('{0}m', m) : m === 0 ? t('{0}h', h) : t('{0}h {1}m', h, m)
  return diffMin > 0 ? t('较上月 +{0}', span) : t('较上月 -{0}', span)
}

export function formatMonthHeading(month: string): string {
  const [y, m] = month.split('-').map(Number)
  if (!y || !m) return month
  if (getLocale() === 'zh-CN') return `${y} 年 ${m} 月`
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  })
}

export function formatDayHeading(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  if (!y || !m || !d) return day
  if (getLocale() === 'zh-CN') return `${m} 月 ${d} 日`
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

export function heatmapLevel(seconds: number): 0 | 1 | 2 | 3 | 4 {
  const min = seconds / 60
  if (min <= 0) return 0
  if (min <= 20) return 1
  if (min <= 40) return 2
  if (min <= 60) return 3
  return 4
}
