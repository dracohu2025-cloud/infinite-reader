import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { CanonicalBlock, CanonicalDocV1 } from '../../../../shared/canonicalDoc'
import { parsePdfCropAssetId } from '../../../../shared/pdfCrop.ts'
import {
  buildLogicalPages,
  computeDominantAspect,
  pdfCanvasDimensions,
  spreadLeadingBlanks,
  type LogicalPageSpec,
} from '../../../../shared/pdfLayout'
import type { PdfPresentation, ReadingMode } from '../../../../shared/pdfProfile'
import { noteLayoutSignature, type Annotation } from '../annotations'
import { canonicalDocToParsedBook } from '../canonical'
import { DEFAULT_LAYOUT, type LayoutConfig, type Page, type Paginated } from '../layout'
import type { Chapter, ParsedBook, TocItem } from '../types'
import { buildLocalPdfReflowDoc, destroyPdfDocument, type PdfInspection } from './client'
import { renderPdfCropToBlob } from './crop'
import { buildOcrPageOverlay, canvasToOverlaySurface, extractPdfPageOverlay } from './textNormalize'

export class PdfBookSession {
  readonly pdf: PDFDocumentProxy
  readonly inspection: PdfInspection
  presentation: PdfPresentation
  readingMode: ReadingMode
  canonicalDoc: CanonicalDocV1 | null
  readonly coverBlob?: Blob
  readonly coverDataUrl?: string
  readonly coverBitmap?: ImageBitmap

  private specs: LogicalPageSpec[] = []
  private hydratedPages = new Map<number, Promise<void>>()
  private ocrBlocksByPage = new Map<number, CanonicalBlock[]>()
  private cropCache = new Map<string, Promise<Blob | null>>()
  private activePag: Paginated | null = null
  private activeParsed: ParsedBook | null = null
  private disposed = false

  constructor(opts: {
    pdf: PDFDocumentProxy
    inspection: PdfInspection
    presentation?: Partial<PdfPresentation>
    readingMode?: ReadingMode
    canonicalDoc?: CanonicalDocV1 | null
    coverBlob?: Blob
    coverDataUrl?: string
    coverBitmap?: ImageBitmap
  }) {
    this.pdf = opts.pdf
    this.inspection = opts.inspection
    this.presentation = {
      ...opts.inspection.profileResult.recommendedPresentation,
      ...opts.presentation,
    }
    this.readingMode = opts.readingMode ?? 'original'
    this.canonicalDoc = opts.canonicalDoc ?? null
    this.indexCanonicalDoc(this.canonicalDoc)
    this.coverBlob = opts.coverBlob
    this.coverDataUrl = opts.coverDataUrl
    this.coverBitmap = opts.coverBitmap
  }

  get logicalPages(): readonly LogicalPageSpec[] {
    return this.specs
  }

  get profile() {
    return this.inspection.profileResult.profile
  }

  get pdfMeta() {
    return this.inspection.profileResult.meta
  }

  private indexCanonicalDoc(doc: CanonicalDocV1 | null) {
    this.ocrBlocksByPage.clear()
    if (!doc) return
    for (const ch of doc.chapters) {
      for (const blk of ch.blocks) {
        if (!blk.sourcePage || !blk.sourceBbox || blk.kind === 'img' || blk.kind === 'hr' || !blk.text.trim()) continue
        const list = this.ocrBlocksByPage.get(blk.sourcePage) ?? []
        list.push(blk)
        this.ocrBlocksByPage.set(blk.sourcePage, list)
      }
    }
  }

  /** Whether attached OCR/canonical blocks carry sourceBbox coordinates for Original-mode selection overlays. */
  get hasOcrOverlayBoxes(): boolean {
    return this.ocrBlocksByPage.size > 0
  }

  /** Replace the active CanonicalDocV1 (e.g. after cloud OCR completes) and re-index OCR bbox overlays. */
  setCanonicalDoc(doc: CanonicalDocV1 | null) {
    this.canonicalDoc = doc
    this.indexCanonicalDoc(doc)
    // Allow already-rendered Original pages to re-hydrate with the fresh OCR transparent text layer.
    this.hydratedPages.clear()
  }

  /** Whether Case 1.5 free text-layer reflow or Phase 2 OCR reflow can be used. */
  get canReflow(): boolean {
    if (this.canonicalDoc && this.canonicalDoc.chapters.length > 0) return true
    const p = this.profile
    return p === 'digital_good' || p === 'hybrid' || p === 'slide_landscape'
  }

  /** Build the fixed-layout Original PDF Paginated & ParsedBook shell for the current presentation. */
  buildOriginalView(
    opts: {
      phone: boolean
      viewportW?: number
      viewportH?: number
      fallbackTitle?: string
      fallbackAuthor?: string
      annotations?: readonly Annotation[]
    },
  ): { parsed: ParsedBook; pag: Paginated } {
    this.hydratedPages.clear()
    this.specs = buildLogicalPages(this.inspection.dimensions, {
      pageSplit: this.presentation.pageSplit,
      readingDirection: this.presentation.readingDirection,
      autoSpreadDetected: this.inspection.profileResult.meta.spreadScanned,
    })

    const aspect = computeDominantAspect(this.specs)
    const desktopSingleSheet = !opts.phone && this.presentation.spreadParity === 'single_sheet'
    const singlePage = opts.phone || desktopSingleSheet

    let pageW: number
    let pageH: number
    if (opts.phone && opts.viewportW && opts.viewportH) {
      pageW = Math.max(320, Math.round(opts.viewportW))
      pageH = Math.max(420, Math.round(opts.viewportH))
    } else {
      const baseW = desktopSingleSheet && aspect > 1 ? 840 : 640
      const dim = pdfCanvasDimensions(aspect, baseW)
      pageW = dim.pageW
      pageH = dim.pageH
    }

    const cfg: LayoutConfig = {
      ...DEFAULT_LAYOUT,
      singlePage,
      pageW,
      pageH,
      marginTop: 0,
      marginBottom: 0,
      marginInner: 0,
      marginOuter: 0,
    }

    const leading = spreadLeadingBlanks(this.presentation.spreadParity, singlePage)
    const title = this.inspection.title || opts.fallbackTitle || 'Untitled'
    const author = this.inspection.author || opts.fallbackAuthor || ''

    // Build outline title lookup by physical PDF page
    const sortedOutline = [...this.inspection.outline].sort((a, b) => a.pageNumber - b.pageNumber)
    const headingForPdfPage = (pdfPage: number) => {
      let current = title
      for (const o of sortedOutline) {
        if (o.pageNumber <= pdfPage) current = o.title
        else break
      }
      return current
    }

    const chapters: Chapter[] = this.specs.map((spec, i) => ({
      index: i,
      href: `page/${spec.pdfPage}`,
      title: headingForPdfPage(spec.pdfPage),
      blocks: [],
      textLength: 0,
    }))

    const pages: Page[] = []
    for (let b = 0; b < leading; b++) {
      pages.push({
        index: pages.length,
        chapter: 0,
        chapterTitle: '',
        lines: [],
        images: [],
        rules: [],
        start: 0,
        end: 0,
        chapterStart: false,
        blank: true,
        special: 'blank',
        label: '',
        fixedLayout: true,
      })
    }

    const chapterFirstPage: number[] = []
    for (let i = 0; i < this.specs.length; i++) {
      const spec = this.specs[i]!
      const pageIndex = pages.length
      chapterFirstPage.push(pageIndex)
      pages.push({
        index: pageIndex,
        chapter: i,
        chapterTitle: chapters[i]!.title,
        lines: [],
        images: [],
        rules: [],
        start: 0,
        end: 0,
        chapterStart: i === 0,
        label: spec.printedLabel ?? String(spec.pdfPage),
        fixedLayout: true,
        pdfSpec: spec,
      })
    }

    if (!singlePage && pages.length % 2 === 1) {
      pages.push({
        index: pages.length,
        chapter: Math.max(0, this.specs.length - 1),
        chapterTitle: '',
        lines: [],
        images: [],
        rules: [],
        start: 0,
        end: 0,
        chapterStart: false,
        blank: true,
        special: 'blank',
        label: '',
        fixedLayout: true,
      })
    }

    const toc: TocItem[] = this.inspection.outline.map((o) => {
      const logicalIdx = this.logicalIndexForPdfPage(o.pageNumber)
      return {
        title: o.title,
        href: `page/${o.pageNumber}`,
        chapter: logicalIdx,
        level: o.level,
        sourcePage: o.pageNumber,
      }
    })

    const parsed: ParsedBook = {
      meta: {
        title,
        author,
        language: this.inspection.language || '',
        format: 'pdf',
        pageCount: this.inspection.pageCount,
        pdfProfile: this.profile,
        pdfMeta: this.pdfMeta,
        defaultView: this.readingMode,
      },
      chapters,
      toc,
      cover: this.coverBlob,
      getImage: async () => null,
    }

    const showThrough =
      this.profile === 'image_heavy' || this.profile === 'slide_landscape'
        ? 0.02
        : this.profile === 'scanned_image' || this.profile === 'scanned_with_ocr_layer'
          ? 0.05
          : 0.1

    const pag: Paginated = {
      noteSignature: noteLayoutSignature(opts.annotations ?? []),
      pages,
      config: cfg,
      chapterFirstPage,
      pageForOffset: (chapter) => chapterFirstPage[Math.max(0, Math.min(chapterFirstPage.length - 1, chapter))] ?? 0,
      fixedLayout: true,
      rtl: !singlePage && this.presentation.readingDirection === 'rtl',
      desktopSingleSheet,
      showThrough,
    }

    this.activeParsed = parsed
    this.activePag = pag
    return { parsed, pag }
  }

  /** Lazily extract text layer & links for one fixed-layout Page index and hydrate ParsedBook chapter text. */
  async ensurePageText(
    pageIndex: number,
    renderCtx?: { pdfPage?: PDFPageProxy; canvas?: HTMLCanvasElement; scale?: number },
  ): Promise<boolean> {
    if (this.disposed || !this.activePag || !this.activeParsed) return false
    const page = this.activePag.pages[pageIndex]
    if (!page || page.special || !page.pdfSpec) return false
    const existing = this.hydratedPages.get(pageIndex)
    if (existing) {
      await existing
      return false
    }

    const task = (async () => {
      const ownPage = !renderCtx?.pdfPage
      const pdfPage = renderCtx?.pdfPage ?? (await this.pdf.getPage(page.pdfSpec!.pdfPage))
      try {
        const nativeNorm = await extractPdfPageOverlay(
          this.pdf,
          pdfPage,
          page.pdfSpec!,
          this.activePag!.config.pageW,
          this.activePag!.config.pageH,
          this.presentation.writingMode,
        )
        const ocrBlocks = this.ocrBlocksByPage.get(page.pdfSpec!.pdfPage)
        const preferOcrOverlay = Boolean(
          ocrBlocks &&
            ocrBlocks.length > 0 &&
            (this.profile === 'scanned_image' ||
              this.profile === 'scanned_with_ocr_layer' ||
              this.profile === 'digital_garbled' ||
              nativeNorm.text.trim().length < 12),
        )
        let norm = nativeNorm
        if (preferOcrOverlay && ocrBlocks) {
          const vp1 = pdfPage.getViewport({ scale: 1 })
          const surface =
            renderCtx?.canvas && renderCtx.scale ? canvasToOverlaySurface(renderCtx.canvas, renderCtx.scale) : null
          const ocrNorm = buildOcrPageOverlay(
            ocrBlocks,
            page.pdfSpec!,
            vp1.width,
            vp1.height,
            this.activePag!.config.pageW,
            this.activePag!.config.pageH,
            nativeNorm.links,
            surface,
          )
          if (ocrNorm.lines.length > 0) norm = ocrNorm
        }
        if (this.disposed) return
        page.lines = norm.lines
        page.pdfLinks = norm.links
        page.start = 0
        page.end = norm.text.length

        const ch = this.activeParsed?.chapters[page.chapter]
        if (ch) {
          ch.blocks = norm.text
            ? [{ kind: 'p', runs: [{ text: norm.text }], text: norm.text, start: 0, sourcePage: page.pdfSpec!.pdfPage }]
            : []
          ch.textLength = norm.text.length
        }
      } finally {
        if (ownPage) pdfPage.cleanup()
      }
    })()

    this.hydratedPages.set(pageIndex, task)
    await task
    return true
  }

  /** Ensure we have a CanonicalDocV1 for Case 1.5 / Phase 2 reflow reading. */
  async ensureCanonicalDoc(
    opts: {
      fetchCloudDoc?: () => Promise<CanonicalDocV1 | null>
      forceRefresh?: boolean
      onProgress?: (p: number) => void
    } = {},
  ): Promise<CanonicalDocV1 | null> {
    if (!opts.forceRefresh && this.canonicalDoc && this.canonicalDoc.chapters.length > 0) return this.canonicalDoc
    if (opts.fetchCloudDoc) {
      try {
        const cloud = await opts.fetchCloudDoc()
        if (cloud && cloud.chapters.length > 0) {
          this.setCanonicalDoc(cloud)
          return cloud
        }
      } catch {
        /* fall back to local extraction */
      }
    }
    if (this.canonicalDoc && this.canonicalDoc.chapters.length > 0) return this.canonicalDoc
    if (!this.canReflow) return null
    const localDoc = await buildLocalPdfReflowDoc(this.pdf, this.inspection, opts.onProgress)
    if (localDoc.chapters.length > 0) {
      this.setCanonicalDoc(localDoc)
      return localDoc
    }
    return null
  }

  buildReflowParsedBook(
    fallbackTitle?: string,
    fallbackAuthor?: string,
    getAsset?: (assetId: string) => Promise<Blob | null>,
  ): ParsedBook | null {
    if (!this.canonicalDoc) return null
    const resolveAsset = (assetId: string): Promise<Blob | null> => {
      const cropRef = parsePdfCropAssetId(assetId)
      if (cropRef) {
        const cacheKey = `${assetId}:${this.presentation.scanEnhance}`
        const cached = this.cropCache.get(cacheKey)
        if (cached) return cached
        const task = renderPdfCropToBlob(this.pdf, cropRef, {
          scanEnhance: this.presentation.scanEnhance,
        })
        this.cropCache.set(cacheKey, task)
        return task
      }
      return getAsset ? getAsset(assetId) : Promise.resolve(null)
    }
    return canonicalDocToParsedBook(this.canonicalDoc, {
      fallbackTitle: this.inspection.title || fallbackTitle,
      fallbackAuthor: this.inspection.author || fallbackAuthor,
      cover: this.coverBlob,
      getAsset: resolveAsset,
    })
  }

  logicalIndexForPdfPage(pdfPage: number): number {
    const idx = this.specs.findIndex((s) => s.pdfPage >= pdfPage)
    return idx >= 0 ? idx : Math.max(0, this.specs.length - 1)
  }

  pageIndexForPdfPage(pdfPage: number): number {
    if (!this.activePag) return 0
    const idx = this.activePag.pages.findIndex((p) => !p.special && p.pdfSpec && p.pdfSpec.pdfPage >= pdfPage)
    return idx >= 0 ? idx : Math.max(0, this.activePag.pages.length - 1)
  }

  /** Resolve a user-entered printed page label (e.g. "xii", "42") OR physical page number to a Page index. */
  pageIndexForLabelOrNumber(query: string): number | null {
    if (!this.activePag) return null
    const q = query.trim().toLowerCase()
    if (!q) return null
    const byLabel = this.activePag.pages.findIndex(
      (p) => !p.special && p.pdfSpec?.printedLabel && p.pdfSpec.printedLabel.trim().toLowerCase() === q,
    )
    if (byLabel >= 0) return byLabel
    const num = Number(q)
    if (Number.isInteger(num) && num >= 1 && num <= this.inspection.pageCount) {
      return this.pageIndexForPdfPage(num)
    }
    return null
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.hydratedPages.clear()
    this.cropCache.clear()
    this.coverBitmap?.close()
    void destroyPdfDocument(this.pdf)
  }
}
