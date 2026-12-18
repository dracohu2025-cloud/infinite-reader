import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { useReader, type PdfPasswordPrompt } from '../store/useReader'
import './pdf-controls.css'

function PdfPasswordModal({
  prompt,
  onSubmit,
  onCancel,
}: {
  prompt: PdfPasswordPrompt
  onSubmit: (password: string) => void
  onCancel: () => void
}) {
  const [password, setPassword] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    requestAnimationFrame(() => inputRef.current?.focus())
    return () => {
      if (el.open) el.close()
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="pdf-password-dialog"
      data-ui
      onCancel={(e) => {
        e.preventDefault()
        onCancel()
      }}
    >
      <h2>{t('此 PDF 受密码保护')}</h2>
      <p>{t('请输入打开密码以在本地内存中临时解密阅读（不会上传或明文保存密码）。')}</p>
      {prompt.incorrect && <p className="pdf-pw-err" role="alert">{t('密码不正确，请重新输入。')}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!password) return
          onSubmit(password)
        }}
      >
        <input
          ref={inputRef}
          type="password"
          autoComplete="off"
          value={password}
          placeholder={t('输入 PDF 打开密码')}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <div className="pdf-password-actions">
          <button type="button" onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button type="submit" disabled={!password}>
            {t('解锁并打开')}
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function PdfPasswordDialog() {
  const prompt = useReader((s) => s.pdfPasswordPrompt)
  const submitPdfPassword = useReader((s) => s.submitPdfPassword)
  const cancelPdfPassword = useReader((s) => s.cancelPdfPassword)

  if (!prompt) return null
  return (
    <PdfPasswordModal
      key={`${prompt.name ?? ''}:${prompt.blob.size}:${prompt.incorrect ? '1' : '0'}`}
      prompt={prompt}
      onSubmit={(pw) => void submitPdfPassword(pw)}
      onCancel={() => cancelPdfPassword()}
    />
  )
}
