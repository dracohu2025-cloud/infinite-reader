import { MIME, type Novel } from '../book/novel'
import { fingerprint, identifyNovel } from '../book/novelIndex'
import { t } from '../i18n'
import { estimateTxtPages } from '../shelf/bookMetrics'
import { localBookStorage, storage } from '../storage'
import { useReader } from '../store/useReader'
import { send, problem } from './client'
import { beginning, locate, type Link, type PhoneBook, type Position } from './position'

export async function binding(id: string) {
  if (!id.startsWith('bk_txt_')) return
  const state = await storage.getBookState?.(id)
  return (state?.legado ?? undefined) as Link | undefined
}
// A second tab may have changed the link since the dialog opened.
export async function checkBinding(id: string, previous?: Link) {
  if (JSON.stringify(await binding(id)) !== JSON.stringify(previous)) throw problem(t('legado.changedLocal'))
}
export function saveLink(id: string, link: Link | null) {
  return storage.putBookState!(id, { legado: link })
}
export async function existing(id: string) {
  const blob = id.startsWith('bk_txt_') && await storage.getBookFile(id)
  if (!blob || blob.type !== MIME) throw problem(t('legado.selectTxt'))
  const novel: Novel = JSON.parse(await blob.text())
  return novel
}
export async function setPosition(id: string, novel: Novel, at: Position) {
  const part = novel.parts[at.chapter]
  const fraction = at.start / Math.max(1, part.title.length + 1 + part.body.length)
  await storage.updateBook(id, { txtPosition: at, lastPercent: Math.round(100 * (at.chapter + fraction) / novel.parts.length) })
  await useReader.getState().refreshLibrary()
}
export async function importPhone(item: PhoneBook, hidden: boolean, signal: AbortSignal,
  onProgress: (done: number, total: number) => void) {
  const { key, name, author } = item
  const book = { key, name, author }
  const toc = await send({ action: 'getChapters', key })
  const parts: Novel['parts'] = new Array(toc.length)
  let next = 0, done = 0, size = 0, failed = false
  async function load() {
    try {
      while (!failed && next < toc.length) {
        signal.throwIfAborted()
        const index = next++
        const part = await send({ action: 'getChapter', key, index })
        if (part.index !== index || part.title !== toc[index].title || typeof part.body !== 'string') throw Error('mismatch')
        signal.throwIfAborted()
        size += part.title.length + part.body.length
        if (size > 64 * 1024 ** 2) throw problem(t('legado.tooLarge'))
        parts[index] = part
        onProgress(++done, parts.length)
      }
    } catch (e) { failed = true; throw e }
  }
  onProgress(0, parts.length)
  await Promise.all(Array.from({ length: Math.min(4, toc.length) }, load))
  signal.throwIfAborted()
  const novel: Novel = { version: 1, name, author, parts }
  const bytes = new TextEncoder().encode(JSON.stringify(novel))
  const id = 'bk_txt_' + await fingerprint(bytes.buffer)
  const blob = new Blob([bytes], { type: MIME })
  identifyNovel(novel, bytes.buffer)
  await navigator.locks.request('legado:' + id, async () => {
    signal.throwIfAborted()
    if ((await localBookStorage.listBooks()).some(b => b.id === id)) {
      throw problem(t('legado.duplicate'))
    }
    const { value } = await send({ action: 'readProgress', book, source: 'phone' })
    const link: Link = { book, hidden, raw: true, base: value, auto: false }
    let at = beginning
    let compatible = true
    try { if (value) at = locate(novel, link, value) } catch { compatible = false }
    signal.throwIfAborted()
    await localBookStorage.saveBook({ id, title: name, author, language: 'zh-CN', format: 'txt',
      chapterCount: parts.length, addedAt: Date.now(), size: blob.size, filename: name + '.txt',
      txtEncoding: 'UTF-8', txtPosition: at, estimatedPages: estimateTxtPages(parts),
      lastPercent: Math.round(100 * at.chapter / parts.length) }, blob)
    await saveLink(id, link)
    if (!compatible) useReader.getState().say(t('legado.paused'))
  })
  await useReader.getState().refreshLibrary()
  return () => useReader.getState().openFromLibrary(id, { imported: { blob, novel } })
}
