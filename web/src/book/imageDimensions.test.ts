import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseImageDimensionsFromBytes } from './imageDimensions.ts'

test('parseImageDimensionsFromBytes reads PNG, GIF, JPEG (past EXIF), and WebP headers cleanly', () => {
  // PNG 1280x720
  const png = new Uint8Array(24)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  png.set([0x49, 0x48, 0x44, 0x52], 12)
  new DataView(png.buffer).setUint32(16, 1280, false)
  new DataView(png.buffer).setUint32(20, 720, false)
  assert.deepEqual(parseImageDimensionsFromBytes(png), { w: 1280, h: 720 })

  // GIF 320x240
  const gif = new Uint8Array(10)
  gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)
  new DataView(gif.buffer).setUint16(6, 320, true)
  new DataView(gif.buffer).setUint16(8, 240, true)
  assert.deepEqual(parseImageDimensionsFromBytes(gif), { w: 320, h: 240 })

  // JPEG with APP1 segment before SOF0 (4000x3000)
  const jpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, 0x00, 0x06, 0x45, 0x78, 0x69, 0x66,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  assert.deepEqual(parseImageDimensionsFromBytes(jpeg), { w: 4000, h: 3000 })

  // WebP VP8X (2048x1536)
  const webpX = new Uint8Array(30)
  webpX.set([0x52, 0x49, 0x46, 0x46], 0)
  webpX.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8)
  const wm1 = 2047, hm1 = 1535
  webpX[24] = wm1 & 0xff; webpX[25] = (wm1 >> 8) & 0xff; webpX[26] = (wm1 >> 16) & 0xff
  webpX[27] = hm1 & 0xff; webpX[28] = (hm1 >> 8) & 0xff; webpX[29] = (hm1 >> 16) & 0xff
  assert.deepEqual(parseImageDimensionsFromBytes(webpX), { w: 2048, h: 1536 })

  // WebP VP8L (800x600)
  const webpL = new Uint8Array(25)
  webpL.set([0x52, 0x49, 0x46, 0x46], 0)
  webpL.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 8)
  webpL[20] = 0x2f
  new DataView(webpL.buffer).setUint32(21, ((799) | (599 << 14)) >>> 0, true)
  assert.deepEqual(parseImageDimensionsFromBytes(webpL), { w: 800, h: 600 })

  // Unknown / truncated bytes return null
  assert.equal(parseImageDimensionsFromBytes(new Uint8Array([1, 2, 3, 4])), null)
  assert.equal(parseImageDimensionsFromBytes(new Uint8Array(32)), null)
})
