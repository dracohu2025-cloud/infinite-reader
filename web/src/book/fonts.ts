import { t } from '../i18n/runtime.ts'
import { noteFontIdOf, type NoteFontId } from './noteFontCatalog'
import type { Annotation } from './annotations'
import { READER_FONTS, fontAssetsFromCss, fontRangeIntersects, type FontAsset, type ReaderFontId, type QuoteFontId } from './fontCatalog'
import { isSourceQuote } from './typography'
import type { ParsedBook } from './types'
import { SERIF_STACK, clearMeasureCache } from './layout'
import { createFontDownloadCache, fetchFontBytes } from './fontDownloads'
import { isBrowserOnline } from '../storage/offlineSession'
import { warmServiceWorkerUrls } from '../pwa/register'

export interface FontLoadOptions {
  /** While offline, retain cached subsets and fall back to system glyphs instead of blocking reading/notes. */
  allowOfflineFallback?: boolean
}

const cssLoaders = {
  'noto-serif': () => import('@fontsource-variable/noto-serif-sc/index.css?inline'),
  'noto-sans': () => import('@fontsource-variable/noto-sans-sc/index.css?inline'),
  'wenkai': () => import('../assets/wenkai/500.css?inline'),
  'ma-shan-zheng': () => import('@fontsource/ma-shan-zheng/index.css?inline'),
  'long-cang': () => import('@fontsource/long-cang/index.css?inline'),
  'zhi-mang-xing': () => import('@fontsource/zhi-mang-xing/index.css?inline'),
  'caveat': () => import('@fontsource-variable/caveat/index.css?inline'),
  'xiaowei': () => import('@fontsource/zcool-xiaowei/index.css?inline'),
}
const loadFace = createFontDownloadCache<FontAsset>(async (url, asset) => {
  let bytes: ArrayBuffer
  try { bytes = await fetchFontBytes(url) }
  catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error(t("字体加载超时，请检查网络后重试。"))
    throw new Error(t("字体资源不可用，请重试。"), { cause: error })
  }
  const face = new FontFace(asset.family!, bytes, { weight: asset.weight, style: asset.style, unicodeRange: asset.range })
  await face.load()
  document.fonts.add(face)
})

export function readerFontFamily(id: ReaderFontId) {
  return id === 'classic' ? SERIF_STACK : `"${READER_FONTS.find((f) => f.id === id)!.family}", ${SERIF_STACK}`
}

export function quoteFontFamily(id: QuoteFontId) {
  return id === 'inherit' ? undefined : readerFontFamily(id)
}

async function ensureQuoteFont(id: QuoteFontId, book: ParsedBook, opts?: FontLoadOptions): Promise<FontAsset[]> {
  if (id === 'inherit') return []
  const parts: string[] = []
  for (const ch of book.chapters) {
    for (const b of ch.blocks) {
      if (isSourceQuote(b)) {
        parts.push(b.text)
        continue
      }
      for (const r of b.runs) {
        if (r.inlineQuote && r.text) parts.push(r.text)
      }
    }
  }
  const text = parts.join('')
  return text ? ensureReaderFont(id, text, opts) : []
}

/** Load only the chosen face and subsets needed by this book, before measuring any text. */
export async function ensureReaderFont(id: ReaderFontId, text: string, opts?: FontLoadOptions): Promise<FontAsset[]> {
  return id === 'classic' ? [] : ensureFont(id, text, opts)
}

async function ensureFont(id: keyof typeof cssLoaders, text: string, opts?: FontLoadOptions): Promise<FontAsset[]> {
  const offlineFallback = Boolean(opts?.allowOfflineFallback && !isBrowserOnline())
  // Only the stylesheet import has a total deadline. A large Chinese book can need
  // many subsets: downloads have independent deadlines and a bounded shared queue.
  let timer: ReturnType<typeof setTimeout> | undefined
  let css: string
  try {
    css = await Promise.race([
      cssLoaders[id]().then(module => module.default),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(t("字体加载超时，请检查网络后重试。"))), 30_000)
      }),
    ])
  } catch (error) {
    if (offlineFallback) return []
    if (!isBrowserOnline()) throw new Error(t("当前处于离线状态，该字体尚未缓存到本地。"), { cause: error })
    throw error
  } finally { clearTimeout(timer) }
  const codepoints = [...new Set(Array.from(text + '0123456789 Read on the desk 在桌面上阅读').map((c) => c.codePointAt(0)!))]
  const assets = fontAssetsFromCss(css).filter((asset) => fontRangeIntersects(asset.range, codepoints))
  if (!assets.length || assets.some((asset) => !asset.url || !asset.family)) throw new Error(t("字体资源不可用，请重试。"))
  if (offlineFallback) {
    const settled = await Promise.allSettled(assets.map(asset => loadFace(asset.url, asset)))
    const loaded = assets.filter((_, index) => settled[index]?.status === 'fulfilled')
    if (loaded.length) clearMeasureCache()
    return loaded
  }
  try {
    await Promise.all(assets.map(asset => loadFace(asset.url, asset)))
  } catch (error) {
    if (!isBrowserOnline()) throw new Error(t("当前处于离线状态，该字体尚未缓存到本地。"), { cause: error })
    throw error
  }
  clearMeasureCache()
  const urlsToWarm = assets.map((asset) => asset.url)
  if (typeof performance !== 'undefined' && typeof location !== 'undefined') {
    for (const entry of performance.getEntriesByType('resource')) {
      if (entry.name.startsWith(location.origin + '/assets/') && entry.name.includes(id) && entry.name.endsWith('.js')) {
        urlsToWarm.push(entry.name)
      }
    }
  }
  warmServiceWorkerUrls(urlsToWarm)
  return assets
}

/** Fonts and Unicode subsets must reach both the measuring canvas and page workers. */
export async function ensureInlineNoteFont(value: NoteFontId, text: string, opts?: FontLoadOptions): Promise<FontAsset[]> {
  const id = noteFontIdOf(value)
  if (id === 'inherit') return []
  const assets = await ensureFont(id, text + t("写下你的想法…"), opts)
  if (id === 'caveat') assets.push(...await ensureReaderFont('wenkai', text + t("写下你的想法…"), opts))
  return assets
}

export async function ensureInlineNoteFonts(annotations: readonly Annotation[], opts?: FontLoadOptions): Promise<FontAsset[]> {
  const groups = new Map<NoteFontId, string[]>()
  for (const { note } of annotations) if (note) {
    const id = noteFontIdOf(note.font)
    if (id === 'inherit') continue
    const texts = groups.get(id) ?? []
    texts.push(note.text, ...(note.tags ?? []))
    groups.set(id, texts)
  }
  const assets = (await Promise.all([...groups].map(([id, texts]) => ensureInlineNoteFont(id, texts.join(' '), opts)))).flat()
  return [...new Map(assets.map(asset => [asset.url, asset])).values()]
}

export async function ensureBookFonts(
  reader: ReaderFontId,
  text: string,
  annotations: readonly Annotation[],
  quote?: { id: QuoteFontId; book: ParsedBook },
  opts?: FontLoadOptions,
): Promise<FontAsset[]> {
  const assets = (await Promise.all([
    ensureReaderFont(reader, text, opts),
    ensureInlineNoteFonts(annotations, opts),
    quote ? ensureQuoteFont(quote.id, quote.book, opts) : [],
  ])).flat()
  return [...new Map(assets.map(asset => [asset.url, asset])).values()]
}
