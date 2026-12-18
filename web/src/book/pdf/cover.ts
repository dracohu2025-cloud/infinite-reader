import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { LogicalPageSpec } from '../../../../shared/pdfLayout'
import { computePdfFitRect } from './textNormalize'

export interface RenderedPdfCover {
  coverBlob?: Blob
  coverDataUrl?: string
  coverBitmap?: ImageBitmap
}

/**
 * Render logical page 0 of a PDF (respecting spread crop when applicable) into:
 * - a crisp 3D hardcover ImageBitmap (640x920 scale)
 * - a compact JPEG Blob + data URL (<= 128 KB) for shelf cards and cloud PUT /api/books/:id/cover.
 */
export async function renderPdfCover(
  pdf: PDFDocumentProxy,
  firstSpec?: LogicalPageSpec,
): Promise<RenderedPdfCover> {
  if (typeof document === 'undefined' || pdf.numPages < 1) return {}
  const pageNum = firstSpec?.pdfPage ?? 1
  const crop: [number, number, number, number] = firstSpec?.crop ?? [0, 0, 1, 1]

  const page = await pdf.getPage(pageNum)
  try {
    const vp1 = page.getViewport({ scale: 1 })
    const cropW = Math.max(1, (crop[2] - crop[0]) * vp1.width)
    const cropH = Math.max(1, (crop[3] - crop[1]) * vp1.height)
    const coverW = 480
    const coverH = Math.max(240, Math.min(760, Math.round((coverW * cropH) / cropW)))
    const fit = computePdfFitRect(vp1.width, vp1.height, crop, coverW, coverH)

    const canvas = document.createElement('canvas')
    canvas.width = coverW
    canvas.height = coverH
    const ctx = canvas.getContext('2d')
    if (!ctx) return {}
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, coverW, coverH)

    const renderVp = page.getViewport({
      scale: fit.scale,
      offsetX: fit.dx - fit.cropX * fit.scale,
      offsetY: fit.dy - fit.cropY * fit.scale,
    })
    await page.render({ canvas, canvasContext: ctx, viewport: renderVp }).promise

    let coverBitmap: ImageBitmap | undefined
    try {
      coverBitmap = await createImageBitmap(canvas)
    } catch {
      coverBitmap = undefined
    }

    // Thumbnail (<= 220px long side, JPEG 0.82 -> typically 8-20 KB, well under 128 KB server cap)
    const thumbScale = 220 / Math.max(coverW, coverH)
    const tc = document.createElement('canvas')
    tc.width = Math.max(1, Math.round(coverW * thumbScale))
    tc.height = Math.max(1, Math.round(coverH * thumbScale))
    tc.getContext('2d')?.drawImage(canvas, 0, 0, tc.width, tc.height)

    const coverDataUrl = tc.toDataURL('image/jpeg', 0.82)
    const coverBlob = await new Promise<Blob | undefined>((resolve) => {
      tc.toBlob((blob) => resolve(blob ?? undefined), 'image/jpeg', 0.82)
    })

    return { coverBlob, coverDataUrl, coverBitmap }
  } finally {
    page.cleanup()
  }
}
