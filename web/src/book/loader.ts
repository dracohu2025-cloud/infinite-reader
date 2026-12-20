import { detectBookFormat } from '../../../shared/pdfProfile.ts'
import type { PdfPresentation, ReadingMode } from '../../../shared/pdfProfile.ts'
import { t } from '../i18n/runtime.ts'
import { loadPrefs } from '../settings'
import { ensureBookFonts, readerFontFamily, quoteFontFamily } from './fonts'
import '@fontsource-variable/eb-garamond'
import '@fontsource-variable/eb-garamond/wght-italic.css'
import '@fontsource-variable/caveat'
import '@fontsource-variable/inter'
import { makeCover } from '../engine/cover'
import { identifyBookMap, type BookMap } from '../atlas/catalog'
import type { LoadedBook } from '../engine/scene'
import { decodeBoundedBitmap } from './bitmapPool'
import { parseEpub } from './epub'
import { DEFAULT_LAYOUT, paginate, type LayoutConfig } from './layout'
import type { PdfBookSession } from './pdf/session'
import type { ParsedBook } from './types'

export async function ensureFonts() {
  await Promise.allSettled([
    document.fonts.load('440 22px "EB Garamond Variable"'),
    document.fonts.load('italic 440 22px "EB Garamond Variable"'),
    document.fonts.load('660 22px "EB Garamond Variable"'),
    document.fonts.load('italic 660 22px "EB Garamond Variable"'),
    document.fonts.load('600 40px "Caveat Variable"'),
    document.fonts.load('440 14px "Inter Variable"'),
  ])
}

export interface Prepared {
  parsed: ParsedBook
  loaded: Omit<LoadedBook, 'id' | 'turned'>
  coverDataUrl?: string
  coverBlob?: Blob
  pdfSession?: PdfBookSession
  readingMode?: ReadingMode
}

export interface PrepareBookOptions {
  filename?: string
  password?: string
  phone?: boolean
  viewportW?: number
  viewportH?: number
  presentation?: Partial<PdfPresentation>
}

async function blobToDataUrl(b: Blob) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result as string)
    r.onerror = reject
    r.readAsDataURL(b)
  })
}

async function thumb(blob: Blob) {
  const bmp = await decodeBoundedBitmap(blob, 440)
  if (!bmp) return undefined
  const s = 220 / Math.max(bmp.width, bmp.height)
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(bmp.width * s))
  c.height = Math.max(1, Math.round(bmp.height * s))
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height)
  bmp.close()
  return c.toDataURL('image/jpeg', 0.8)
}

async function sniffFormat(data: Blob | ArrayBuffer, filename?: string) {
  let head: Uint8Array
  if (data instanceof Blob) {
    head = new Uint8Array(await data.slice(0, 1024).arrayBuffer())
  } else {
    head = new Uint8Array(data, 0, Math.min(data.byteLength, 1024))
  }
  return detectBookFormat(head, filename, data instanceof Blob ? data.type : undefined)
}

async function preparePdfBook(
  data: Blob | ArrayBuffer,
  cfg: LayoutConfig,
  opts: PrepareBookOptions,
  onProgress?: (p: number, label: string) => void,
): Promise<Prepared> {
  onProgress?.(0.06, t('Opening PDF'))
  await ensureFonts()
  const [{ openPdfDocument, inspectPdfDocument, destroyPdfDocument }, { renderPdfCover }, { PdfBookSession }] = await Promise.all([
    import('./pdf/client'),
    import('./pdf/cover'),
    import('./pdf/session'),
  ])

  const pdf = await openPdfDocument(data, { password: opts.password })
  try {
    onProgress?.(0.28, t('Analyzing PDF layout'))
    const inspection = await inspectPdfDocument(pdf)

    const session = new PdfBookSession({
      pdf,
      inspection,
      presentation: opts.presentation,
      readingMode: 'original',
    })

    const fallbackTitle = opts.filename?.replace(/\.pdf$/i, '').trim() || t('Untitled')
    const { parsed, pag } = session.buildOriginalView({
      phone: Boolean(opts.phone),
      viewportW: opts.viewportW,
      viewportH: opts.viewportH,
      fallbackTitle,
    })

    onProgress?.(0.75, t('Binding'))
    const renderedCover = await renderPdfCover(pdf, session.logicalPages[0]).catch(() => ({}))
    const coverBitmap = 'coverBitmap' in renderedCover ? renderedCover.coverBitmap : undefined
    const coverDataUrl = 'coverDataUrl' in renderedCover ? renderedCover.coverDataUrl : undefined
    const coverBlob = 'coverBlob' in renderedCover ? renderedCover.coverBlob : undefined

    const cover = makeCover(parsed.meta.title, parsed.meta.author, coverBitmap ?? null, cfg.family)
    if (coverBitmap) coverBitmap.close()
    onProgress?.(1, t('Ready'))

    return {
      parsed,
      coverDataUrl,
      coverBlob,
      pdfSession: session,
      readingMode: 'original',
      loaded: {
        title: parsed.meta.title,
        author: parsed.meta.author,
        pag,
        images: new Map(),
        cover,
        maps: new Map(),
        pdfSession: session,
      },
    }
  } catch (err) {
    void destroyPdfDocument(pdf)
    throw err
  }
}

export async function prepareBook(
  data: Blob | ArrayBuffer,
  cfg: LayoutConfig = DEFAULT_LAYOUT,
  onProgress?: (p: number, label: string) => void,
  opts: PrepareBookOptions = {},
): Promise<Prepared> {
  const format = await sniffFormat(data, opts.filename)
  if (format === 'pdf') {
    return preparePdfBook(data, cfg, opts, onProgress)
  }

  onProgress?.(0.02, t("Opening EPUB"))
  await ensureFonts()
  const parsed = await parseEpub(data)
  const { readerFont: fontId, quoteFont } = loadPrefs()
  onProgress?.(0.15, t("Loading typeface"))
  const fonts = await ensureBookFonts(fontId, parsed.chapters.map((ch) => ch.blocks.map((b) => b.text).join('')).join('') + parsed.meta.title + parsed.meta.author, [], { id: quoteFont, book: parsed }, { allowOfflineFallback: true })
  cfg = { ...cfg, family: readerFontFamily(fontId), quoteFamily: quoteFontFamily(quoteFont) }
  onProgress?.(0.2, t("Typesetting"))
  const pag = await paginate(parsed, cfg, (p) => onProgress?.(0.2 + p * 0.65, t("Typesetting")))
  pag.fonts = fonts
  onProgress?.(0.88, t("Binding"))
  // Decode page images lazily inside PageTextures with a bounded LRU cache so large photo EPUBs stay well within memory limits.
  const images = new Map<string, ImageBitmap>()
  const maps = new Map<string, BookMap>()
  const paths = new Set<string>()
  for (const ch of parsed.chapters) for (const b of ch.blocks) if (b.img) paths.add(b.img.path)
  for (const p of paths) {
    const blob = await parsed.getImage(p)
    if (!blob) continue
    try {
      const map = await identifyBookMap(blob)
      if (map) maps.set(p, map)
    } catch {
      /* skip */
    }
  }
  let coverBmp: ImageBitmap | null = null
  let coverDataUrl: string | undefined
  if (parsed.cover) {
    try {
      coverBmp = await decodeBoundedBitmap(parsed.cover, 1600)
      coverDataUrl = coverBmp ? await thumb(parsed.cover) : await blobToDataUrl(parsed.cover).catch(() => undefined)
    } catch {
      coverDataUrl = await blobToDataUrl(parsed.cover).catch(() => undefined)
    }
  }
  const cover = makeCover(parsed.meta.title, parsed.meta.author, coverBmp, cfg.family)
  coverBmp?.close()
  onProgress?.(1, t("Ready"))
  return {
    parsed,
    coverDataUrl,
    readingMode: 'reflow',
    loaded: { title: parsed.meta.title, author: parsed.meta.author, pag, images, getImage: parsed.getImage, cover, maps },
  }
}
