export interface PdfCropRef {
  /** 1-based physical PDF page number. */
  pdfPage: number
  /** Normalized [x0, y0, x1, y1] bounding box in [0, 1] relative to the physical PDF page (top-left origin). */
  bbox: [number, number, number, number]
}

const PDF_CROP_PREFIX = 'pdfcrop:'
const PDF_CROP_RE = /^pdfcrop:p(\d+):(\d+),(\d+),(\d+),(\d+)$/

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

/**
 * Encode a physical PDF page + normalized [x0, y0, x1, y1] bbox (0..1) into a compact,
 * URL-safe virtual asset ID resolved locally via pdf.js without storing duplicated crops in R2.
 */
export function encodePdfCropAssetId(pdfPage: number, bbox: readonly [number, number, number, number]): string {
  const p = Math.max(1, Math.floor(pdfPage))
  const x0 = Math.round(clampUnit(bbox[0]) * 1000)
  const y0 = Math.round(clampUnit(bbox[1]) * 1000)
  const x1 = Math.round(clampUnit(bbox[2]) * 1000)
  const y1 = Math.round(clampUnit(bbox[3]) * 1000)
  return `${PDF_CROP_PREFIX}p${p}:${Math.min(x0, x1)},${Math.min(y0, y1)},${Math.max(x0, x1)},${Math.max(y0, y1)}`
}

export function isPdfCropAssetId(assetId: string): boolean {
  return assetId.startsWith(PDF_CROP_PREFIX)
}

export function parsePdfCropAssetId(assetId: string): PdfCropRef | null {
  const m = PDF_CROP_RE.exec(assetId)
  if (!m) return null
  const pdfPage = Number(m[1])
  const x0 = Number(m[2]) / 1000
  const y0 = Number(m[3]) / 1000
  const x1 = Number(m[4]) / 1000
  const y1 = Number(m[5]) / 1000
  if (!Number.isInteger(pdfPage) || pdfPage < 1) return null
  if (x1 <= x0 || y1 <= y0 || x1 > 1 || y1 > 1) return null
  return { pdfPage, bbox: [x0, y0, x1, y1] }
}

/**
 * Map a normalized [x0, y0, x1, y1] bounding box from a split half-page (e.g. 2-up spread crop)
 * back into normalized coordinates on the original physical PDF page.
 */
export function mapSubCropBbox(
  localBbox: readonly [number, number, number, number],
  pageCrop?: readonly [number, number, number, number],
): [number, number, number, number] {
  const lx0 = clampUnit(Math.min(localBbox[0], localBbox[2]))
  const ly0 = clampUnit(Math.min(localBbox[1], localBbox[3]))
  const lx1 = clampUnit(Math.max(localBbox[0], localBbox[2]))
  const ly1 = clampUnit(Math.max(localBbox[1], localBbox[3]))
  if (!pageCrop) return [lx0, ly0, lx1, ly1]
  const [cx0, cy0, cx1, cy1] = pageCrop
  const cw = Math.max(0, cx1 - cx0)
  const ch = Math.max(0, cy1 - cy0)
  return [
    clampUnit(cx0 + lx0 * cw),
    clampUnit(cy0 + ly0 * ch),
    clampUnit(cx0 + lx1 * cw),
    clampUnit(cy0 + ly1 * ch),
  ]
}
