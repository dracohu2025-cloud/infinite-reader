export interface ImageDimensions {
  w: number
  h: number
}

const MAX_HEADER_BYTES = 262_144
const MAX_DIM = 65_536

const validDims = (w: number, h: number): ImageDimensions | null =>
  Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= MAX_DIM && h <= MAX_DIM ? { w, h } : null

/**
 * Parse natural pixel dimensions from PNG, GIF, JPEG, or WebP headers without
 * decoding full uncompressed RGBA pixels into memory.
 */
export function parseImageDimensionsFromBytes(bytes: Uint8Array): ImageDimensions | null {
  const len = bytes.length
  if (len < 10) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  // PNG: 8-byte signature + IHDR chunk (width @16, height @20, big-endian uint32)
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    return validDims(view.getUint32(16, false), view.getUint32(20, false))
  }

  // GIF87a / GIF89a (width @6, height @8, little-endian uint16)
  if (
    len >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return validDims(view.getUint16(6, true), view.getUint16(8, true))
  }

  // WebP: RIFF....WEBP
  if (
    len >= 25 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 &&
    bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38
  ) {
    const kind = bytes[15]
    if (kind === 0x58 /* 'X' */ && len >= 30) {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
      return validDims(w, h)
    }
    if (kind === 0x4c /* 'L' */ && len >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return validDims((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
    }
    if (kind === 0x20 /* ' ' */ && len >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return validDims(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff)
    }
    return null
  }

  // JPEG: SOI (FF D8) -> scan markers until SOF*
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 1 < len) {
      if (bytes[i] !== 0xff) {
        i++
        continue
      }
      while (i < len && bytes[i] === 0xff) i++
      if (i >= len) break
      const marker = bytes[i++]!
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) continue
      if (marker === 0xda /* SOS */) break
      if (i + 1 >= len) break
      const segLen = view.getUint16(i, false)
      if (segLen < 2 || i + segLen > len) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7 && i + 7 <= len) {
        const h = view.getUint16(i + 3, false)
        const w = view.getUint16(i + 5, false)
        return validDims(w, h)
      }
      i += segLen
    }
  }

  return null
}

export async function readImageDimensions(blob: Blob): Promise<ImageDimensions | null> {
  try {
    const head = new Uint8Array(await blob.slice(0, MAX_HEADER_BYTES).arrayBuffer())
    return parseImageDimensionsFromBytes(head)
  } catch {
    return null
  }
}
