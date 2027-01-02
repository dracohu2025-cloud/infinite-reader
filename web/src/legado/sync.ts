import type { Novel } from '../book/novel'
import { t } from '../i18n'
import { useReader } from '../store/useReader'
import { binding, checkBinding, saveLink, setPosition } from './books'
import { send, problem } from './client'
import { beginning, decide, encode, equal, locate, same, type Link, type Position, type Snapshot } from './position'

export type Review = { id: string; novel: Novel; link: Link; local: Position; remote: Snapshot; target?: Position }
export const currentPosition = (id: string) =>
  useReader.getState().library.find(b => b.id === id)?.txtPosition ?? beginning

export async function review(id: string, novel: Novel, link: Link): Promise<Review> {
  const local = currentPosition(id)
  encode(novel, link, local)
  const remote = await send({ action: 'readProgress', book: link.book, source: 'auto' })
  const target = remote.value ? locate(novel, link, remote.value) : undefined
  return { id, novel, link, local, remote, target }
}
async function apply(r: Review, action: 'push' | 'pull' | 'same', active: () => boolean) {
  const { id, novel, link, remote, target, local } = r
  const check = () => {
    if (!active() || !same(currentPosition(id), local) || !useReader.getState().library.some(b => b.id === id))
      throw problem(t('legado.changedLocal'))
  }
  check()
  let saved = remote.value
  if (action === 'push') {
    const value = encode(novel, link, local)
    // Keep an explicit rewind newer than the progress it replaces.
    value.durChapterTime = Math.max(value.durChapterTime, (saved?.durChapterTime || 0) + 1)
    saved = (await send({ action: 'writeProgress', source: remote.source, book: link.book, expected: saved, value })).value
    check()
  } else if (action === 'pull' && target) {
    const state = useReader.getState()
    if (state.current?.meta.id === id) {
      await state.seekTxt(target)
      if (!same(currentPosition(id), target)) throw problem(t('legado.changedLocal'))
    } else await setPosition(id, novel, target)
  }
  if (!active()) return
  await saveLink(id, { ...link, base: saved })
}

export const exclusive = <T>(id: string, task: () => Promise<T>) => navigator.locks.request('legado:' + id, task)
export function resolveReview(r: Review, action: 'pull' | 'push', active: () => boolean, previous?: Link) {
  return exclusive(r.id, async () => {
    await checkBinding(r.id, previous)
    if (!active()) return
    if (action === 'pull') {
      const now = await send({ action: 'readProgress', book: r.link.book, source: r.remote.source })
      if (!equal(now.value, r.remote.value, r.remote.source)) throw problem(t('legado.changedRemote'))
    }
    return apply(r, action, active)
  })
}
export function automatic(id: string, novel: Novel, checkRemote: boolean, active: () => boolean) {
  return exclusive(id, async () => {
    const link = await binding(id)
    if (!link?.auto || !active()) return
    const local = currentPosition(id)
    if (!checkRemote && link.base && (same(local, locate(novel, link, link.base)) ||
      decide(encode(novel, link, local), link.base) === 'same')) return
    const r = await review(id, novel, link)
    if (!active() || !same(currentPosition(id), r.local)) return
    // Some TXT paragraph indents map multiple phone offsets to the same text.
    const action = r.target && same(r.local, r.target) ? 'same' :
      decide(encode(novel, link, r.local), r.remote.value)
    if (action === 'ask') return r
    if (action === 'same' && link.base && decide(link.base, r.remote.value) === 'same') return
    if (action === 'push') {
      // The extension owns write permission. Checking it does not contact the phone or WebDAV.
      const status = await send({ action: 'getStatus' })
      if (!status.writable || !active() || !same(currentPosition(id), r.local)) return
    }
    await apply(r, action, active)
  })
}
