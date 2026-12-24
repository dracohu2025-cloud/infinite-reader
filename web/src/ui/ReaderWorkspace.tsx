import { DeskView } from './DeskView'
import { PdfScanNotice } from './PdfControls'
import { Toolbar } from './Toolbar'
import { PhoneBookmark } from './PhoneBookmark'
import { LibraryDrawer, TocDrawer } from './Drawers'
import { MarkPopover, NoteEditor, SelectionPopover } from './Popovers'
import { AskPanel } from './AskPanel'
import { useScreenWakeLock } from './useScreenWakeLock'
import { useReadingStatsTracker } from '../readingStats/runtime'
import { isLocalBookId } from '../storage'
import { useReader } from '../store/useReader'
import { useRef, useState } from 'react'
import type { AtlasDockHandle } from './AtlasDock'
import { TextAtlasDialog } from './TextAtlasDialog'
import { mergeTextLocators, TEXT_ATLAS_MAX_CHARS, type TextAtlasLocator, type TextAtlasResult } from '../../../shared/textAtlas'
import { t } from '../i18n'

/** Loaded on the first book open, never needed to browse the shelf. */
export default function ReaderWorkspace() {
  const panel = useReader(s => s.panel)
  const session = useReader(s => s.session)
  const current = useReader(s => s.current)
  const loading = useReader(s => s.loading)
  const showLogin = useReader(s => s.showLogin)
  const screenAwakeMinutes = useReader(s => s.screenAwakeMinutes)
  const scene = useReader(s => s.scene)
  useScreenWakeLock(!!current && !loading && !showLogin, screenAwakeMinutes)
  const readingActive = !!current && !loading && !showLogin
  const isLocalCurrent = !current || isLocalBookId(current.meta.id) || session.status !== 'user'
  useReadingStatsTracker({
    active: readingActive,
    bookId: current?.meta.id ?? null,
    bookTitle: current?.meta.title ?? '',
    isLocal: isLocalCurrent,
    userId: session.status === 'user' ? session.user.id : null,
  })
  const owner = `${current?.meta.id ?? ''}:${session.status === 'user' ? session.user.id : session.status}`
  const [textMap, setTextMap] = useState<{ owner: string; text: string; locator?: TextAtlasLocator } | null>(null)
  const [savedTextMap, setSavedTextMap] = useState<{ owner: string; results: TextAtlasResult[] } | null>(null)
  const [excluded, setExcluded] = useState<{ owner: string; ids: string[] } | null>(null)
  const atlasDock = useRef<AtlasDockHandle>(null)
  const excludedPlaceIds = excluded?.owner === owner ? excluded.ids : undefined
  const isCurrentOwner = () => {
    const state = useReader.getState()
    return state.current?.meta.id === current?.meta.id && state.session.status === 'user' && session.status === 'user' && state.session.user.id === session.user.id
  }
  const placeDeleted = (id: string) => {
    if (isCurrentOwner()) setExcluded(previous => ({ owner, ids: [...new Set([...(previous?.owner === owner ? previous.ids : []), id])] }))
  }
  const openTextMap = (text: string, locator?: TextAtlasLocator) => {
    if (!current?.meta.status || session.status !== 'user') { useReader.getState().say(t('请登录并打开已上传的书籍，再生成阅读地图。')); return }
    if (text.trim().length < 2 || text.trim().length > TEXT_ATLAS_MAX_CHARS) { useReader.getState().say(t('请选择 2 至 6000 字的原文。')); return }
    setTextMap({ owner, text: text.trim(), locator })
    useReader.getState().setPopover(null)
  }
  return <>
    <DeskView excludedPlaceIds={excludedPlaceIds} recentTextMaps={savedTextMap?.owner === owner ? savedTextMap.results : undefined}
      atlasDockRef={atlasDock} onPlaceDeleted={placeDeleted} />
    <PdfScanNotice />
    <PhoneBookmark />
    <Toolbar />
    {panel === 'library' && <LibraryDrawer />}
    {panel === 'toc' && <TocDrawer />}
    <SelectionPopover onTextMap={openTextMap} />
    <MarkPopover key={owner} onTextMap={openTextMap} />
    {textMap?.owner === owner && current && <TextAtlasDialog key={owner + ':' + textMap.text} bookId={current.meta.id} text={textMap.text} locator={textMap.locator} scene={scene}
      excludedPlaceIds={excludedPlaceIds}
      onRecognized={(result, present) => {
        if (!isCurrentOwner()) return false
        const id = result.cacheId ?? result.map?.id
        const prevList = savedTextMap?.owner === owner ? savedTextMap.results : []
        const prior = id ? prevList.find(r => (r.cacheId ?? r.map?.id) === id) : undefined
        const mergedLocators = mergeTextLocators([...(prior?.locators ?? []), ...(result.locators ?? [])], textMap.locator)
        const stored = mergedLocators ? { ...result, locators: mergedLocators } : result
        setSavedTextMap(previous => {
          const currentList = previous?.owner === owner ? previous.results : []
          return { owner, results: [...currentList.filter(r => (r.cacheId ?? r.map?.id) !== id), stored] }
        })
        return present && !!atlasDock.current?.presentTextResult(stored)
      }} onClose={() => setTextMap(null)} />}
    <NoteEditor />
    <AskPanel />
  </>
}
