import * as THREE from 'three'
import type { Annotation } from '../book/annotations'
import type { Paginated } from '../book/layout'
import { paintPageOverlays } from '../book/pageRender'
import { computePdfFitRect } from '../book/pdf/textNormalize'
import type { PdfBookSession } from '../book/pdf/session'
import type { PlaceHighlight } from '../book/placeHighlights'
import type { PageTextureProvider } from './pageTextures'

const BASE_MAX_LONG_EDGE = 1920
const LOD_MAX_LONG_EDGE = 3072
const LOD_ZOOM_THRESHOLD = 1.75
const EMPTY_IMAGES = new Map<string, ImageBitmap>()

const placeholder = (() => {
  const c = document.createElement('canvas')
  c.width = c.height = 4
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'
  g.fillRect(0, 0, 4, 4)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
})()

interface RenderJob {
  page: number
  prio: number
  highRes: boolean
}

/**
 * Apply non-destructive scan brightening (`clean_paper`): stretches yellowed/gray scan backgrounds
 * to pure white so paperMaterial blends them cleanly like fresh book ink on warm paper.
 */
function enhanceScannedCanvas(ctx: CanvasRenderingContext2D, width: number, height: number) {
  try {
    const img = ctx.getImageData(0, 0, width, height)
    const d = img.data
    // Estimate paper white-point from sampled luminance 85th percentile
    const samples: number[] = []
    const stride = Math.max(4, Math.floor((d.length / 4) / 2000)) * 4
    for (let i = 0; i < d.length; i += stride) {
      const lum = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!
      samples.push(lum)
    }
    samples.sort((a, b) => a - b)
    const whitePoint = Math.max(150, Math.min(248, samples[Math.floor(samples.length * 0.85)] ?? 235))
    const blackPoint = Math.min(whitePoint - 60, 28)
    const inv = 255 / Math.max(1, whitePoint - blackPoint)

    for (let i = 0; i < d.length; i += 4) {
      let r = (d[i]! - blackPoint) * inv
      let g = (d[i + 1]! - blackPoint) * inv
      let b = (d[i + 2]! - blackPoint) * inv
      // Snap near-white background gray cleanly to #fff
      if (r > 236 && g > 236 && b > 236) {
        r = g = b = 255
      }
      d[i] = Math.max(0, Math.min(255, r))
      d[i + 1] = Math.max(0, Math.min(255, g))
      d[i + 2] = Math.max(0, Math.min(255, b))
    }
    ctx.putImageData(img, 0, 0)
  } catch {
    /* ignore tainted or oversized canvas */
  }
}

/**
 * Fixed-layout PDF page texture provider for the 3D book engine.
 * Renders PDF pages asynchronously via pdf.js with spread cropping, LRU VRAM eviction,
 * dynamic zoom-settled LOD upgrades, optional scan brightening, and unified annotation overlays.
 */
export class PdfPageTextures implements PageTextureProvider {
  private cache = new Map<number, { tex: THREE.Texture; highRes: boolean }>()
  private wanted = new Set<number>()
  private marks: Annotation[] = []
  private placeMarks: PlaceHighlight[] = []
  private maxAniso = 8
  private pending = new Map<number, RenderJob>()
  private version = new Map<number, number>()
  private activeTask: { page: number; cancel: () => void } | null = null
  private focus = 0
  private zoom = 1
  private lodTimer = 0
  private disposed = false

  onTextureReady?: () => void
  onPageHydrated?: (page: number) => void

  private session: PdfBookSession
  private pag: Paginated
  private title: string
  private author: string
  private limit: number

  constructor(
    session: PdfBookSession,
    pag: Paginated,
    title: string,
    author: string,
    limit = 16,
  ) {
    this.session = session
    this.pag = pag
    this.title = title
    this.author = author
    this.limit = limit
  }

  get pageCount() {
    return this.pag.pages.length
  }

  setAnisotropy(n: number) {
    this.maxAniso = n
  }

  setMarks(marks: Annotation[], touched?: Set<number>) {
    this.marks = marks
    const pages = touched ?? new Set(this.cache.keys())
    for (const p of pages) {
      const entry = this.cache.get(p)
      if (entry) this.request(p, 0, entry.highRes)
    }
  }

  /** Synchronously update marks during an in-flight hydration callback without cancelling or re-queuing the active page. */
  syncMarksWithoutRepaint(marks: Annotation[]) {
    this.marks = marks
  }

  /** Re-queue visible and cached PDF pages after a canonical OCR overlay attaches asynchronously. */
  invalidatePages(visiblePages: readonly number[] = []) {
    const visible = new Set(visiblePages.filter((p) => p >= 0 && p < this.pag.pages.length))
    for (const p of visible) {
      const entry = this.cache.get(p)
      this.request(p, 0, entry?.highRes ?? false)
    }
    for (const [p, entry] of this.cache) {
      if (!visible.has(p)) this.request(p, 1, entry.highRes)
    }
  }

  setPlaceMarks(placeMarks: PlaceHighlight[], touched?: Set<number>) {
    this.placeMarks = placeMarks
    const pages = touched ?? new Set(this.cache.keys())
    for (const p of pages) {
      const entry = this.cache.get(p)
      if (entry) this.request(p, 0, entry.highRes)
    }
  }

  /** Upgrade visible 1-2 pages to high-DPI LOD once desktop zoom settles above 1.75x. */
  setZoom(zoom: number, visiblePages: readonly number[]) {
    this.zoom = zoom
    window.clearTimeout(this.lodTimer)
    if (zoom < LOD_ZOOM_THRESHOLD) return
    this.lodTimer = window.setTimeout(() => {
      if (this.disposed || this.zoom < LOD_ZOOM_THRESHOLD) return
      for (const p of visiblePages) {
        if (p < 0 || p >= this.pag.pages.length) continue
        const entry = this.cache.get(p)
        if (!entry || !entry.highRes) this.request(p, 0, true)
      }
    }, 240)
  }

  primeSpread(turned: number) {
    this.focus = 2 * turned
    this.prefetchAround(turned, 2, 1)
  }

  get(index: number): THREE.Texture {
    const entry = this.cache.get(index)
    if (entry) {
      this.cache.delete(index)
      this.cache.set(index, entry)
      return entry.tex
    }
    if (index >= 0 && index < this.pag.pages.length && !this.wanted.has(index)) {
      this.wanted.add(index)
      this.request(index, 0, false)
    }
    return placeholder
  }

  prefetchAround(turned: number, span = 4, dir = 0) {
    this.focus = 2 * turned
    // Cancel in-flight render if user jumped far away from it.
    if (this.activeTask && Math.abs(this.activeTask.page - this.focus) > 6) {
      this.activeTask.cancel()
    }
    for (let d = 0; d <= span; d++) {
      const order = dir >= 0 ? [turned + d, turned - 1 - d] : [turned - 1 - d, turned + d]
      for (const leaf of d === 0 ? [turned - 1, turned] : order) {
        if (leaf < 0) continue
        for (const p of [2 * leaf, 2 * leaf + 1]) {
          if (p >= this.pag.pages.length || this.cache.has(p) || this.wanted.has(p)) continue
          this.wanted.add(p)
          this.request(p, d <= 1 ? 0 : 1, false)
        }
      }
    }
  }

  private request(page: number, prio: number, highRes: boolean) {
    this.version.set(page, (this.version.get(page) ?? 0) + 1)
    const cur = this.pending.get(page)
    if (!cur || prio < cur.prio || (highRes && !cur.highRes)) {
      this.pending.set(page, { page, prio, highRes: highRes || Boolean(cur?.highRes) })
    }
    void this.pump()
  }

  private takeNext(): RenderJob | undefined {
    let best: RenderJob | undefined
    let bestScore = Infinity
    for (const j of this.pending.values()) {
      const score = j.prio * 100000 + Math.abs(j.page - this.focus)
      if (score < bestScore) {
        best = j
        bestScore = score
      }
    }
    if (!best) return undefined
    this.pending.delete(best.page)
    return best
  }

  private async pump() {
    if (this.disposed || this.activeTask) return
    const job = this.takeNext()
    if (!job) return
    const pg = this.pag.pages[job.page]
    if (!pg) {
      void this.pump()
      return
    }
    const ver = this.version.get(job.page) ?? 0

    let cancelled = false
    let cancelRender: (() => void) | null = null
    this.activeTask = {
      page: job.page,
      cancel: () => {
        cancelled = true
        cancelRender?.()
      },
    }

    try {
      const cfg = this.pag.config
      const maxEdge = job.highRes ? LOD_MAX_LONG_EDGE : BASE_MAX_LONG_EDGE
      const scale = Math.min(job.highRes ? 3.5 : 2, maxEdge / Math.max(cfg.pageW, cfg.pageH))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(4, Math.round(cfg.pageW * scale))
      canvas.height = Math.max(4, Math.round(cfg.pageH * scale))
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)

      if (!pg.special && pg.pdfSpec) {
        const pdfPage = await this.session.pdf.getPage(pg.pdfSpec.pdfPage)
        try {
          if (cancelled || this.disposed) return
          const vp1 = pdfPage.getViewport({ scale: 1 })
          const fit = computePdfFitRect(vp1.width, vp1.height, pg.pdfSpec.crop, cfg.pageW, cfg.pageH)
          const renderVp = pdfPage.getViewport({
            scale: fit.scale * scale,
            offsetX: (fit.dx - fit.cropX * fit.scale) * scale,
            offsetY: (fit.dy - fit.cropY * fit.scale) * scale,
          })
          const task = pdfPage.render({ canvas, canvasContext: ctx, viewport: renderVp })
          cancelRender = () => {
            try { task.cancel() } catch { /* ignore */ }
          }
          await task.promise
          if (cancelled || this.disposed) return

          if (this.session.presentation.scanEnhance === 'clean_paper') {
            enhanceScannedCanvas(ctx, canvas.width, canvas.height)
          }

          // Hydrate text layer AFTER rendering so OCR overlays can lock directly onto the rendered ink rows.
          const hydratedNow = await this.session.ensurePageText(job.page, { pdfPage, canvas, scale })
          if (hydratedNow && !this.disposed) this.onPageHydrated?.(job.page)
          if (cancelled || this.disposed) return

          // Composite highlights, underlines, judou, text-atlas place washes, and margin note badges.
          ctx.save()
          ctx.scale(scale, scale)
          paintPageOverlays(ctx, pg, {
            cfg,
            scale,
            bookTitle: this.title,
            author: this.author,
            marks: this.marks,
            placeMarks: this.placeMarks,
            images: EMPTY_IMAGES,
          })
          ctx.restore()
        } finally {
          pdfPage.cleanup()
        }
      }

      if (!cancelled && !this.disposed && ver === (this.version.get(job.page) ?? 0)) {
        this.finish(job.page, canvas, job.highRes)
      }
    } catch {
      // Cancelled renders throw RenderingCancelledException; ignore cleanly.
    } finally {
      this.activeTask = null
      if (!this.disposed && this.pending.size > 0) void this.pump()
    }
  }

  private finish(page: number, canvas: HTMLCanvasElement, highRes: boolean) {
    const existing = this.cache.get(page)
    if (existing) {
      existing.tex.image = canvas
      existing.tex.flipY = true
      existing.tex.needsUpdate = true
      existing.highRes = highRes
    } else {
      const tex = new THREE.Texture(canvas)
      tex.flipY = true
      tex.colorSpace = THREE.SRGBColorSpace
      tex.anisotropy = this.maxAniso
      tex.generateMipmaps = true
      tex.minFilter = THREE.LinearMipmapLinearFilter
      tex.needsUpdate = true
      this.cache.set(page, { tex, highRes })
      this.wanted.delete(page)
      this.evict()
    }
    this.onTextureReady?.()
  }

  private evict() {
    while (this.cache.size > this.limit) {
      let victim: number | undefined
      let far = -1
      for (const k of this.cache.keys()) {
        const d = Math.abs(k - this.focus)
        if (d > far) {
          far = d
          victim = k
        }
      }
      if (victim === undefined || far < 4) return
      const entry = this.cache.get(victim)!
      entry.tex.dispose()
      this.cache.delete(victim)
    }
  }

  dispose() {
    this.disposed = true
    window.clearTimeout(this.lodTimer)
    this.activeTask?.cancel()
    this.activeTask = null
    this.pending.clear()
    for (const entry of this.cache.values()) entry.tex.dispose()
    this.cache.clear()
  }
}
