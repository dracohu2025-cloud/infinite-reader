import { readImageDimensions } from './imageDimensions.ts'

export const MAX_EPUB_IMAGE_LONG_EDGE = 1600

export function clampImageDimensions(w: number, h: number, maxLongEdge = MAX_EPUB_IMAGE_LONG_EDGE): { w: number; h: number } | null {
  const longEdge = Math.max(w, h)
  if (!Number.isFinite(longEdge) || longEdge <= maxLongEdge) return null
  const scale = maxLongEdge / longEdge
  return {
    w: Math.max(1, Math.round(w * scale)),
    h: Math.max(1, Math.round(h * scale)),
  }
}

/**
 * Decode a Blob into an ImageBitmap bounded to `maxLongEdge` pixels so high-resolution
 * EPUB illustrations cannot exhaust renderer RAM / VRAM (`STATUS_BREAKPOINT`).
 */
export async function decodeBoundedBitmap(blob: Blob, maxLongEdge = MAX_EPUB_IMAGE_LONG_EDGE): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== 'function') return null
  const dims = await readImageDimensions(blob)
  const target = dims ? clampImageDimensions(dims.w, dims.h, maxLongEdge) : null

  if (target) {
    try {
      return await createImageBitmap(blob, {
        resizeWidth: target.w,
        resizeHeight: target.h,
        resizeQuality: 'high',
      })
    } catch {
      /* fall through to full decode + resize */
    }
  }

  let bmp: ImageBitmap
  try {
    bmp = await createImageBitmap(blob)
  } catch {
    return null
  }
  const fallbackTarget = clampImageDimensions(bmp.width, bmp.height, maxLongEdge)
  if (!fallbackTarget) return bmp
  try {
    const resized = await createImageBitmap(bmp, {
      resizeWidth: fallbackTarget.w,
      resizeHeight: fallbackTarget.h,
      resizeQuality: 'high',
    })
    bmp.close()
    return resized
  } catch {
    return bmp
  }
}
