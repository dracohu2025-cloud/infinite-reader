import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { PdfCropRef } from '../../../../shared/pdfCrop'
import type { ScanEnhanceMode } from '../../../../shared/pdfProfile'

const MAX_CROP_EDGE = 1600
const MIN_CROP_EDGE = 24
const PAD_RATIO = 0.004

function canvasToBlob(canvas: HTMLCanvasElement | OffscreenCanvas, mime: string, quality: number): Promise<Blob | null> {
  if ('convertToBlob' in canvas) {
    return canvas.convertToBlob({ type: mime, quality }).catch(() => null)
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality)
  })
}

function applyCleanPaper(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number) {
  const img = ctx.getImageData(0, 0, w, h)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i]!
    const g = d[i + 1]!
    const b = d[i + 2]!
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    if (lum > 205) {
      d[i] = 255
      d[i + 1] = 255
      d[i + 2] = 255
    } else {
      const stretch = (v: number) => Math.max(0, Math.min(255, Math.round(((v - 18) / 210) * 255)))
      d[i] = stretch(r)
      d[i + 1] = stretch(g)
      d[i + 2] = stretch(b)
    }
  }
  ctx.putImageData(img, 0, 0)
}

/**
 * Losslessly render a normalized `[x0, y0, x1, y1]` figure/diagram/map region directly from the
 * client-loaded PDF document into a crisp JPEG Blob (works for scans, embedded bitmaps, and vector charts).
 */
export async function renderPdfCropToBlob(
  pdf: PDFDocumentProxy,
  ref: PdfCropRef,
  opts: { scale?: number; scanEnhance?: ScanEnhanceMode } = {},
): Promise<Blob | null> {
  if (ref.pdfPage < 1 || ref.pdfPage > pdf.numPages) return null
  const pdfPage = await pdf.getPage(ref.pdfPage)
  try {
    const baseVp = pdfPage.getViewport({ scale: 1 })
    if (baseVp.width <= 0 || baseVp.height <= 0) return null

    const x0 = Math.max(0, ref.bbox[0] - PAD_RATIO)
    const y0 = Math.max(0, ref.bbox[1] - PAD_RATIO)
    const x1 = Math.min(1, ref.bbox[2] + PAD_RATIO)
    const y1 = Math.min(1, ref.bbox[3] + PAD_RATIO)
    const rawW = (x1 - x0) * baseVp.width
    const rawH = (y1 - y0) * baseVp.height
    if (rawW <= 2 || rawH <= 2) return null

    const requestedScale = opts.scale ?? 2.4
    const maxAllowedScale = MAX_CROP_EDGE / Math.max(rawW, rawH)
    const scale = Math.max(0.5, Math.min(requestedScale, maxAllowedScale, 4))

    const cropW = Math.max(MIN_CROP_EDGE, Math.round(rawW * scale))
    const cropH = Math.max(MIN_CROP_EDGE, Math.round(rawH * scale))
    const offsetX = -Math.round(x0 * baseVp.width * scale)
    const offsetY = -Math.round(y0 * baseVp.height * scale)

    const vp = pdfPage.getViewport({ scale, offsetX, offsetY })
    const canvas: HTMLCanvasElement | OffscreenCanvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(cropW, cropH)
        : Object.assign(document.createElement('canvas'), { width: cropW, height: cropH })

    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, cropW, cropH)

    await pdfPage.render({
      canvasContext: ctx as unknown as CanvasRenderingContext2D,
      viewport: vp,
      canvas: canvas as unknown as HTMLCanvasElement,
    }).promise

    if (opts.scanEnhance === 'clean_paper') {
      applyCleanPaper(ctx, cropW, cropH)
    }

    return await canvasToBlob(canvas, 'image/jpeg', 0.9)
  } catch {
    return null
  } finally {
    pdfPage.cleanup()
  }
}
