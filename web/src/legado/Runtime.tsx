import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { registerMessages } from '../../../shared/i18n'
import messages from '../../../shared/messages.json?legado'
import { useReader } from '../store/useReader'
import { binding } from './books'
import { failure } from './client'
import { automatic, type Review } from './sync'
import Panel, { ResumePrompt } from './Panel'
import '../ui/txt.css'
import './legado.css'

registerMessages(messages)

const readingId = () => useReader.getState().current?.meta.id

export default function Runtime({ settings, close }: { settings: boolean; close(): void }) {
  const id = useReader(s => s.current?.meta.id)
  const novel = useReader(s => s.current?.parsed.textWindow?.novel)
  const hidden = useReader(s => s.immersive || !!s.scene?.phone)
  const [book, setBook] = useState('')
  const [manual, setManual] = useState(false)
  const [pending, setPending] = useState<Review>()
  const [warning, setWarning] = useState('')
  const alive = useRef(false)
  const open = settings || manual
  const pause = useRef(false)
  useEffect(() => { pause.current = open || !!pending }, [open, pending])
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!id || !novel) return
    let disposed = false, bound = false
    const offered = new Set<string>()
    const active = () => alive.current && !pause.current && localStorage.getItem('ir.legado.enabled') === '1'
    async function sync(checkRemote = false) {
      if (!id || !novel || !bound || !active()) return
      try {
        const offer = await automatic(id, novel, checkRemote, () => active() && (!checkRemote || !disposed))
        if (disposed || !active() || readingId() !== id || document.hidden) return
        setWarning('')
        if (!offer?.target) return
        // Never hold a book lock while waiting for the user, or repeat a
        // declined suggestion while this book remains open.
        const key = offer.target.chapter + '/' + offer.target.start
        if (offered.has(key)) return
        offered.add(key)
        pause.current = true
        setPending(offer)
      } catch (e) {
        if (!alive.current) return
        const msg = failure(e)
        if (!disposed) setWarning(msg)
        useReader.getState().say(msg)
      }
    }
    void binding(id).then(link => {
      if (disposed || !link) return
      bound = true
      setBook(id)
      void sync(true)
    }).catch(() => { if (!disposed) useReader.getState().say(t('legado.readFailed')) })
    const timer = window.setInterval(() => { if (!document.hidden) void sync() }, 300000)
    const visibility = () => void sync(!document.hidden)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      disposed = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
      if (readingId() !== id) void sync()
      setBook('')
      setWarning('')
      setManual(false)
      setPending(undefined)
    }
  }, [id, novel])
  return <>
    {pending && pending.id === id && !open && <ResumePrompt pending={pending} close={() => setPending(undefined)} />}
    {id && id === book && !hidden && <button className="legado-resume shelf-up" type="button" data-ui
      title={warning || t('legado.resume')} onClick={() => setManual(true)}>{t('legado.resume')}{warning && ' !'}</button>}
    {open && <Panel initial={manual ? book : undefined} close={() => {
      setManual(false)
      setWarning('')
      close()
    }} />}
  </>
}
