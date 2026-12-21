import { useEffect, useState } from 'react'
import { formatDoubanRating, type DoubanCandidate, type DoubanRecord } from '../../../shared/douban'
import { api, ApiError } from '../api/http'
import { getLocale, t } from '../i18n'
import { useReader } from '../store/useReader'

const MATCH_LABELS: Record<string, string> = {
  exact_isbn: 'ISBN 精确匹配',
  source_print_edition: '对应纸质版',
  multi_volume_first: '多卷合集 · 书脊显示第一卷评分',
  work_verified: '作品与作者已核验',
  user_confirmed: '已手动确认版本',
}

function formatCount(count: number | null | undefined): string {
  if (typeof count !== 'number' || !Number.isFinite(count)) return ''
  return t('{0} 人评价', count.toLocaleString(getLocale()))
}

function formatTime(n: number | null | undefined): string {
  if (!n) return ''
  return new Date(n).toLocaleString(getLocale(), { hour12: false })
}

function DoubanSealPreview({ rating }: { rating: number }) {
  return (
    <span className="douban-seal-preview" aria-hidden="true">
      <span className="douban-seal-top">{t('豆')}</span>
      <span className="douban-seal-bottom">{formatDoubanRating(rating)}</span>
    </span>
  )
}

function CandidateRow({
  cand,
  busy,
  active,
  onPick,
}: {
  cand: DoubanCandidate
  busy: boolean
  active: boolean
  onPick: (subjectId: string) => void
}) {
  const meta = [cand.publisher, cand.pubDate, cand.translators.length ? t('译者：{0}', cand.translators.join(' / ')) : '', cand.isbn ? `ISBN ${cand.isbn}` : '']
    .filter(Boolean)
    .join(' · ')
  return (
    <div className={`douban-candidate${active ? ' is-active' : ''}`}>
      <div className="douban-candidate-main">
        <div className="douban-candidate-title">
          <a href={cand.url} target="_blank" rel="noopener noreferrer">{cand.title || cand.subjectId}</a>
          {cand.volumeLabel && <span className="book-info-source">{cand.volumeLabel}</span>}
          {cand.rating !== null ? (
            <strong className="douban-candidate-score">{formatDoubanRating(cand.rating)}</strong>
          ) : (
            <span className="book-info-muted">{t('暂无评分')}</span>
          )}
        </div>
        {meta && <small className="book-info-muted">{meta}</small>}
        {cand.ratingCount !== null && <small className="book-info-muted"> · {formatCount(cand.ratingCount)}</small>}
      </div>
      {!active && (
        <button type="button" disabled={busy} onClick={() => onPick(cand.subjectId)}>
          {t('确认此版本')}
        </button>
      )}
    </div>
  )
}

export function DoubanInfoSection({ bookId, ready }: { bookId: string; ready: boolean }) {
  const patchBookDouban = useReader((s) => s.patchBookDouban)
  const [record, setRecord] = useState<DoubanRecord | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showManual, setShowManual] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [reloadSeq, setReloadSeq] = useState(0)

  const syncSummary = (next: DoubanRecord | null) => {
    setRecord(next)
    patchBookDouban(
      bookId,
      next
        ? {
            status: next.status,
            subjectId: next.subjectId,
            url: next.url,
            rating: next.rating,
            ratingCount: next.ratingCount,
            matchKind: next.matchKind,
            volumeLabel: next.volumeLabel,
            fetchedAt: next.fetchedAt,
          }
        : null,
    )
  }

  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let polls = 0
    const path = `/books/${encodeURIComponent(bookId)}/douban`

    const load = async () => {
      try {
        const res = await api<{ douban: DoubanRecord | null }>(path, { signal: controller.signal })
        if (disposed) return
        setLoading(false)
        syncSummary(res.douban)
        if (res.douban?.status === 'pending' && ++polls < 18 && !document.hidden) {
          timer = setTimeout(() => void load(), 3000)
        }
      } catch (err) {
        if (disposed) return
        setLoading(false)
        if (!(err instanceof ApiError && err.status === 404)) {
          setError(t('暂时无法读取豆瓣评分信息。'))
        }
      }
    }
    void load()
    return () => {
      disposed = true
      controller.abort()
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, reloadSeq])

  const triggerLookup = async (force: boolean) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ douban: DoubanRecord | null }>(`/books/${encodeURIComponent(bookId)}/douban`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force }),
      })
      syncSummary(res.douban)
      if (res.douban?.status === 'pending') setReloadSeq((n) => n + 1)
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? t('请求较频繁，请稍后再试。')
          : t('暂无法发起豆瓣评分查询，请稍后再试。'),
      )
    } finally {
      setBusy(false)
    }
  }

  const confirmEntry = async (payload: { subjectId?: string; url?: string }) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ douban: DoubanRecord }>(`/books/${encodeURIComponent(bookId)}/douban/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      syncSummary(res.douban)
      setShowManual(false)
      setUrlInput('')
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 400
          ? t('请输入有效的豆瓣图书链接（book.douban.com/subject/数字/）。')
          : t('无法读取该豆瓣条目，请稍后重试。'),
      )
    } finally {
      setBusy(false)
    }
  }

  const clearBinding = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api(`/books/${encodeURIComponent(bookId)}/douban`, { method: 'DELETE' })
      syncSummary(null)
    } catch {
      setError(t('暂时无法清除关联，请稍后重试。'))
    } finally {
      setBusy(false)
    }
  }

  const hasMatched = record && (record.status === 'matched' || record.status === 'no_rating') && record.subjectId

  return (
    <section className="book-info-douban" aria-label={t('豆瓣评分')}>
      <div className="douban-header">
        <h3>{t('豆瓣评分')}</h3>
        {record?.fetchedAt && (
          <small className="book-info-muted">{t('查询于 {0}', formatTime(record.fetchedAt))}</small>
        )}
      </div>

      {loading ? (
        <p className="book-info-muted">{t('正在读取豆瓣评分…')}</p>
      ) : hasMatched ? (
        <div className="douban-card">
          {record.rating !== null ? (
            <DoubanSealPreview rating={record.rating} />
          ) : (
            <span className="douban-seal-preview is-empty" aria-hidden="true">
              <span className="douban-seal-top">{t('豆')}</span>
              <span className="douban-seal-bottom">—</span>
            </span>
          )}
          <div className="douban-card-body">
            <div className="douban-card-title">
              {record.rating !== null ? (
                <>
                  <strong>{t('豆瓣 {0}', formatDoubanRating(record.rating))}</strong>
                  {record.ratingCount !== null && <span className="book-info-muted">{formatCount(record.ratingCount)}</span>}
                </>
              ) : (
                <strong>{t('已关联条目 · 暂无评分')}</strong>
              )}
              {record.matchKind && <span className="book-info-source">{t(MATCH_LABELS[record.matchKind] ?? record.matchKind)}</span>}
            </div>
            <div className="douban-card-meta book-info-muted">
              {[record.title, record.publisher, record.pubDate, record.isbn ? `ISBN ${record.isbn}` : ''].filter(Boolean).join(' · ')}
            </div>
            <div className="book-info-actions">
              {record.url && (
                <a className="douban-link-btn" href={record.url} target="_blank" rel="noopener noreferrer">
                  {t('前往豆瓣')} ↗
                </a>
              )}
              <button type="button" disabled={busy} onClick={() => void triggerLookup(true)}>
                {t('刷新评分')}
              </button>
              <button type="button" disabled={busy} onClick={() => setShowManual((v) => !v)}>
                {t('版本有误？')}
              </button>
            </div>
          </div>
        </div>
      ) : record?.status === 'pending' ? (
        <div className="douban-empty-row">
          <span className="book-info-muted">{t('正在后台确认豆瓣评分…')}</span>
          <button type="button" disabled={busy} onClick={() => setReloadSeq((n) => n + 1)}>
            {t('检查状态')}
          </button>
        </div>
      ) : record?.status === 'needs_confirm' ? (
        <div className="douban-needs-confirm">
          <p className="book-info-muted">{t('找到多个可能版本或出版信息存在差异，请手动确认：')}</p>
          {record.candidates.length > 0 && (
            <div className="douban-candidates">
              {record.candidates.map((cand) => (
                <CandidateRow
                  key={cand.subjectId}
                  cand={cand}
                  busy={busy}
                  active={false}
                  onPick={(id) => void confirmEntry({ subjectId: id })}
                />
              ))}
            </div>
          )}
          <div className="book-info-actions">
            {record.worksUrl && (
              <a className="douban-link-btn" href={record.worksUrl} target="_blank" rel="noopener noreferrer">
                {t('查看豆瓣全部版本')} ↗
              </a>
            )}
            <button type="button" disabled={busy} onClick={() => setShowManual((v) => !v)}>
              {t('粘贴豆瓣链接')}
            </button>
            <button type="button" disabled={busy} onClick={() => void triggerLookup(true)}>
              {t('重新查询')}
            </button>
          </div>
        </div>
      ) : (
        <div className="douban-empty-row">
          <span className="book-info-muted">
            {record?.status === 'not_found'
              ? t('未找到匹配的豆瓣条目。')
              : record?.status === 'unavailable'
                ? t('上次豆瓣评分查询未完成，可重试。')
                : ready
                  ? t('尚未查询豆瓣评分。')
                  : t('书籍解析完成后会自动查询豆瓣评分。')}
          </span>
          {ready && (
            <div className="book-info-actions">
              <button type="button" disabled={busy} onClick={() => void triggerLookup(true)}>
                {t('查询豆瓣评分')}
              </button>
              <button type="button" disabled={busy} onClick={() => setShowManual((v) => !v)}>
                {t('粘贴豆瓣链接')}
              </button>
            </div>
          )}
        </div>
      )}

      {record && record.volumes.length > 1 && (
        <div className="douban-volumes">
          <small className="book-info-muted">{t('检测到多卷合集（书脊显示第一卷评分）：')}</small>
          {record.volumes.map((vol) => (
            <CandidateRow
              key={vol.subjectId}
              cand={vol}
              busy={busy}
              active={vol.subjectId === record.subjectId}
              onPick={(id) => void confirmEntry({ subjectId: id })}
            />
          ))}
        </div>
      )}

      {showManual && (
        <form
          className="douban-manual-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!urlInput.trim()) return
            void confirmEntry({ url: urlInput.trim() })
          }}
        >
          <input
            type="text"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://book.douban.com/subject/1007305/"
            aria-label={t('豆瓣图书链接')}
          />
          <button type="submit" disabled={busy || !urlInput.trim()}>
            {t('绑定')}
          </button>
          {hasMatched && (
            <button type="button" disabled={busy} onClick={() => void clearBinding()}>
              {t('清除关联')}
            </button>
          )}
        </form>
      )}

      {error && <p className="book-info-error" role="alert">{error}</p>}
    </section>
  )
}
