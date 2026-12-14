import { useSyncExternalStore } from 'react'
import type { Annotation } from '../book/annotations'
import { flushAnnotation, getAnnotationSaveState, getStorageMode, isLocalBookId, storage, subscribeAnnotationSaves } from '../storage'
import { useReader } from '../store/useReader'
import { t } from '../i18n'

export function NoteSaveStatus({ annotation }: { annotation: Annotation }) {
  const status = useSyncExternalStore(subscribeAnnotationSaves, () => getAnnotationSaveState(annotation.id, annotation.bookId))
  const online = useReader((s) => s.online)
  const cloud = getStorageMode() === 'api' && !isLocalBookId(annotation.bookId)
  const label = status === 'saving' ? (cloud ? t("正在自动同步…") : t("正在自动保存…"))
    : status === 'error' ? (cloud ? (online ? t("未同步，请重试") : t("已保存在本机，联网后将自动同步")) : t("保存失败，请重试"))
    : cloud ? t("已自动保存到云端") : t("已自动保存到此设备")
  return <div className="note-save-state" data-save-state={status}>
    <span role="status" aria-live="polite">{label}</span>
    {status === 'error' && <button type="button" onClick={() => {
      void storage.putAnnotation(annotation).then(() => flushAnnotation(annotation.id, annotation.bookId))
    }}>{t("重试")}</button>}
  </div>
}
