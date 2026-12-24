import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  localDayKey,
  localMonthKey,
  monthBounds,
  shiftMonth,
  type ReadingStatsMonthResponse,
} from '../../../shared/readingStats'
import { getLocale, t } from '../i18n'
import { readingStatsApi } from '../readingStats/api'
import {
  formatDayHeading,
  formatDeltaLabel,
  formatDurationLong,
  formatMonthHeading,
  heatmapLevel,
} from '../readingStats/format'
import {
  overlayPendingOnMonth,
  readLocalReadingMonth,
  readPendingReadingEvents,
} from '../readingStats/localStore'
import { drainPendingReadingEvents, flushReadingStats } from '../readingStats/runtime'
import { sampleKeyFromBookId } from '../shelf/samples'
import { DESK_SURFACES } from '../settings'
import { getStorageMode } from '../storage'
import { useReader } from '../store/useReader'
import { Icon } from './icons'
import './reading-stats.css'

type ChartMode = 'calendar' | 'bar'

const BAR_COLORS = ['var(--rs-bar-1)', 'var(--rs-bar-2)', 'var(--rs-bar-3)', 'var(--rs-bar-4)']
const DOW_LABELS = ['一', '二', '三', '四', '五', '六', '日']
const DOW_LABELS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export function ReadingStatsDialog() {
  const open = useReader((s) => s.readingStatsOpen)
  const session = useReader((s) => s.session)
  const userKey = session.status === 'user' ? session.user.id : session.status
  return open ? <ReadingStatsDialogInner key={userKey} /> : null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function ReadingStatsDialogInner() {
  const session = useReader((s) => s.session)
  const desk = useReader((s) => s.desk)
  const scene = useReader((s) => s.scene)
  const closeReadingStats = useReader((s) => s.closeReadingStats)
  const openFromLibrary = useReader((s) => s.openFromLibrary)
  const openSample = useReader((s) => s.openSample)

  const currentMonth = useMemo(() => localMonthKey(), [])
  const todayDay = useMemo(() => localDayKey(), [])
  const [month, setMonth] = useState(currentMonth)
  const [chartMode, setChartMode] = useState<ChartMode>('calendar')
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [data, setData] = useState<ReadingStatsMonthResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)

  const isCloud = session.status === 'user' && getStorageMode() === 'api'
  const userId = session.status === 'user' ? session.user.id : null
  const pale = DESK_SURFACES.find((s) => s.id === desk)?.pale

  useLayoutEffect(() => {
    const el = dialogRef.current
    if (!el) return
    const prev = document.activeElement as HTMLElement | null
    scene?.suspendInteraction(true)
    if (!el.open) el.showModal()
    closeBtnRef.current?.focus({ preventScroll: true })
    return () => {
      if (el.open) el.close()
      scene?.suspendInteraction(false)
      if (prev?.isConnected) prev.focus({ preventScroll: true })
    }
  }, [scene])

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void (async () => {
      await Promise.resolve()
      if (!active || controller.signal.aborted) return
      setLoading(true)
      setError(null)
      flushReadingStats(false)

      if (!isCloud || !userId) {
        const local = readLocalReadingMonth(month)
        if (!active || controller.signal.aborted) return
        setData(local)
        setSelectedDay(local.days.at(-1)?.day ?? null)
        setLoading(false)
        return
      }

      try {
        await drainPendingReadingEvents(userId)
        const server = await readingStatsApi.month(month, new Date().getTimezoneOffset(), controller.signal)
        if (!active || controller.signal.aborted) return
        const merged = overlayPendingOnMonth(server, readPendingReadingEvents(userId))
        setData(merged)
        setSelectedDay((prev) => {
          if (prev && prev.startsWith(month)) return prev
          return merged.days.at(-1)?.day ?? null
        })
      } catch {
        if (!active || controller.signal.aborted) return
        // Fall back to any locally pending unsynced events if offline.
        const fallback = overlayPendingOnMonth(
          {
            month,
            totalSeconds: 0,
            prevMonthSeconds: 0,
            readingDays: 0,
            longestDaySeconds: 0,
            bookCount: 0,
            days: [],
            books: [],
            highlightsCount: 0,
            notesCount: 0,
          },
          readPendingReadingEvents(userId),
        )
        setData(fallback)
        setError(t('暂时无法加载云端阅读统计，仅显示本机待同步记录。'))
      } finally {
        if (active && !controller.signal.aborted) setLoading(false)
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [isCloud, month, userId])

  const bounds = useMemo(() => monthBounds(month), [month])
  const firstDow = useMemo(() => (new Date(Date.UTC(bounds.year, bounds.monthIndex, 1)).getUTCDay() + 6) % 7, [bounds])
  const dayLookup = useMemo(() => {
    const map = new Map<string, ReadingStatsMonthResponse['days'][number]>()
    for (const d of data?.days ?? []) map.set(d.day, d)
    return map
  }, [data])

  const activeDayKey = selectedDay && selectedDay.startsWith(month) ? selectedDay : data?.days.at(-1)?.day ?? null
  const activeDay = activeDayKey ? dayLookup.get(activeDayKey) : undefined
  const avgDaySeconds = data && data.readingDays > 0 ? Math.round(data.totalSeconds / data.readingDays) : 0
  const maxPeakSeconds = Math.max(3600, data?.longestDaySeconds ?? 0)
  const isChinese = getLocale() === 'zh-CN'
  const dowLabels = isChinese ? DOW_LABELS : DOW_LABELS_EN

  return (
    <dialog
      ref={dialogRef}
      className="reading-stats-dialog"
      data-ui
      data-pale={pale ? '' : undefined}
      aria-labelledby="reading-stats-title"
      onCancel={(e) => {
        e.preventDefault()
        closeReadingStats()
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) closeReadingStats()
      }}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header className="rs-header">
        <div>
          <span className="rs-eyebrow">{t('阅读统计')}</span>
          <h2 id="reading-stats-title">{t('阅读足迹')}</h2>
        </div>
        <div className="rs-header-actions">
          <div className="rs-month-nav" role="group" aria-label={t('切换月份')}>
            <button
              type="button"
              className="rs-nav-btn"
              aria-label={t('上个月')}
              onClick={() => setMonth((m) => shiftMonth(m, -1))}
            >
              <Icon.left size={14} />
            </button>
            <span className="rs-month-label">{formatMonthHeading(month)}</span>
            <button
              type="button"
              className="rs-nav-btn"
              aria-label={t('下个月')}
              disabled={month >= currentMonth}
              onClick={() => setMonth((m) => shiftMonth(m, 1))}
            >
              <Icon.right size={14} />
            </button>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="rs-close-btn"
            aria-label={t('关闭阅读统计')}
            onClick={closeReadingStats}
          >
            <Icon.close size={15} />
          </button>
        </div>
      </header>

      <div className="rs-body">
        {error && <p className="rs-error" role="alert">{error}</p>}
        {loading && !data ? (
          <p className="rs-status" role="status">{t('正在读取阅读统计…')}</p>
        ) : data && data.totalSeconds === 0 ? (
          <div className="rs-empty">
            <div className="rs-empty-grid" aria-hidden="true">
              {Array.from({ length: 14 }, (_, i) => (
                <span key={i} className={i === 10 ? 'is-lit' : undefined} />
              ))}
            </div>
            <strong>{t('本月尚未留下阅读足迹')}</strong>
            <p>{t('翻开任意一本书并停留阅读 1 分钟，这里就会慢慢记录下你每天的阅读时间。没有打卡考核，随时读都很好。')}</p>
          </div>
        ) : data ? (
          <>
            <div className="rs-kpis">
              <div className="rs-kpi">
                <div className="rs-kpi-label">{t('本月阅读')}</div>
                <div className="rs-kpi-val">{formatDurationLong(data.totalSeconds)}</div>
                <div className="rs-kpi-sub">{formatDeltaLabel(data.totalSeconds, data.prevMonthSeconds)}</div>
              </div>
              <div className="rs-kpi">
                <div className="rs-kpi-label">{t('阅读天数')}</div>
                <div className="rs-kpi-val">{t('{0} 天', data.readingDays)}</div>
                <div className="rs-kpi-sub">{t('阅读日均 {0}', formatDurationLong(avgDaySeconds))}</div>
              </div>
              <div className="rs-kpi">
                <div className="rs-kpi-label">{t('翻阅书籍')}</div>
                <div className="rs-kpi-val">{t('{0} 本', data.bookCount)}</div>
                <div className="rs-kpi-sub">{t('最长单日 {0}', formatDurationLong(data.longestDaySeconds))}</div>
              </div>
            </div>

            <div className="rs-viz-head">
              <div className="rs-viz-left">
                <h3 className="rs-section-title">{t('每日阅读节奏')}</h3>
                <div className="rs-seg" role="group" aria-label={t('图表形态')}>
                  <button
                    type="button"
                    aria-pressed={chartMode === 'calendar'}
                    onClick={() => setChartMode('calendar')}
                  >
                    {t('月历热力格')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={chartMode === 'bar'}
                    onClick={() => setChartMode('bar')}
                  >
                    {t('每日柱状图')}
                  </button>
                </div>
              </div>
              {chartMode === 'calendar' && (
                <div className="rs-legend" aria-hidden="true">
                  <span>{t('少')}</span>
                  <i data-lv="0" />
                  <i data-lv="1" />
                  <i data-lv="2" />
                  <i data-lv="3" />
                  <i data-lv="4" />
                  <span>{t('多 (60m+)')}</span>
                </div>
              )}
            </div>

            {chartMode === 'calendar' ? (
              <div>
                <div className="rs-cal-dow" aria-hidden="true">
                  {dowLabels.map((lbl) => <span key={lbl}>{lbl}</span>)}
                </div>
                <div className="rs-cal-grid">
                  {Array.from({ length: firstDow }, (_, i) => (
                    <div key={`pad-${i}`} className="rs-cal-cell is-empty" aria-hidden="true" />
                  ))}
                  {Array.from({ length: bounds.daysInMonth }, (_, i) => {
                    const dayNum = i + 1
                    const dayKey = `${month}-${pad2(dayNum)}`
                    const entry = dayLookup.get(dayKey)
                    const sec = entry?.totalSeconds ?? 0
                    const min = sec > 0 ? Math.max(1, Math.round(sec / 60)) : 0
                    const future = dayKey > todayDay
                    const selected = dayKey === activeDayKey
                    return (
                      <button
                        key={dayKey}
                        type="button"
                        className={`rs-cal-cell${future ? ' is-future' : ''}`}
                        data-lv={String(heatmapLevel(sec))}
                        data-selected={selected ? 'true' : 'false'}
                        disabled={future}
                        aria-label={`${formatDayHeading(dayKey)} · ${sec > 0 ? formatDurationLong(sec) : t('未记录阅读')}`}
                        onClick={() => setSelectedDay(dayKey)}
                      >
                        <span className="d">{dayNum}</span>
                        <span className="m">{min > 0 ? `${min}m` : ''}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="rs-bars" role="group" aria-label={t('每日柱状图')}>
                {Array.from({ length: bounds.daysInMonth }, (_, i) => {
                  const dayNum = i + 1
                  const dayKey = `${month}-${pad2(dayNum)}`
                  const entry = dayLookup.get(dayKey)
                  const sec = entry?.totalSeconds ?? 0
                  const future = dayKey > todayDay
                  const selected = dayKey === activeDayKey
                  const pct = sec > 0 ? Math.max(6, Math.round((sec / maxPeakSeconds) * 100)) : 2
                  const showLabel = dayNum === 1 || dayNum % 5 === 0 || dayNum === bounds.daysInMonth
                  return (
                    <button
                      key={dayKey}
                      type="button"
                      className="rs-bar-col"
                      data-selected={selected ? 'true' : 'false'}
                      disabled={future}
                      title={`${formatDayHeading(dayKey)} · ${sec > 0 ? formatDurationLong(sec) : t('未记录阅读')}`}
                      aria-label={`${formatDayHeading(dayKey)} · ${sec > 0 ? formatDurationLong(sec) : t('未记录阅读')}`}
                      onClick={() => setSelectedDay(dayKey)}
                    >
                      <span className={`rs-bar-fill${sec > 0 ? '' : ' is-zero'}`} style={{ height: `${pct}%` }} />
                      {showLabel && <span className="rs-bar-label">{dayNum}</span>}
                    </button>
                  )
                })}
              </div>
            )}

            {activeDayKey && (
              <div className="rs-day-detail">
                <div>
                  <strong>{formatDayHeading(activeDayKey)}</strong>
                  <span> · {activeDay ? formatDurationLong(activeDay.totalSeconds) : t('未记录阅读')}</span>
                </div>
                <span className="rs-day-books">
                  {activeDay && activeDay.books.length > 0
                    ? activeDay.books
                        .map((b) => t('《{0}》{1}', b.title, formatDurationLong(b.seconds)))
                        .join(' · ')
                    : t('点击任意有记录的日期查看各书分布')}
                </span>
              </div>
            )}

            {data.books.length > 0 && (
              <section className="rs-books" aria-label={t('本月阅读分布')}>
                <h3 className="rs-section-title">{t('本月阅读分布')}</h3>
                {data.books.map((book, idx) => {
                  const pct = Math.max(0, Math.min(100, Math.round(book.share * 100)))
                  const color = BAR_COLORS[idx % BAR_COLORS.length]
                  return (
                    <div key={book.bookId} className="rs-book-row">
                      <div className="rs-book-top">
                        {book.bookExists ? (
                          <button
                            type="button"
                            className="rs-book-title rs-book-title-btn"
                            title={book.title}
                            onClick={() => {
                              closeReadingStats()
                              const sampleKey = sampleKeyFromBookId(book.bookId)
                              if (sampleKey) void openSample(sampleKey)
                              else void openFromLibrary(book.bookId)
                            }}
                          >
                            {book.title}
                          </button>
                        ) : (
                          <span className="rs-book-title" title={book.title}>{book.title}</span>
                        )}
                        <span className="rs-book-meta">
                          {formatDurationLong(book.seconds)} · {pct}%
                        </span>
                      </div>
                      <div className="rs-book-track" aria-hidden="true">
                        <div className="rs-book-fill" style={{ width: `${pct}%`, background: color }} />
                      </div>
                    </div>
                  )
                })}
              </section>
            )}
          </>
        ) : null}

        <footer className="rs-footer">
          <span>
            {data && isCloud
              ? t('本月新增 {0} 条划线 · {1} 条笔记', data.highlightsCount, data.notesCount)
              : t('本地阅读统计仅保存在当前设备')}
          </span>
          <span>{t('仅统计前台活跃翻页阅读时间')}</span>
        </footer>
      </div>
    </dialog>
  )
}
