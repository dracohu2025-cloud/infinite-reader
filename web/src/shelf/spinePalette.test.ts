import assert from 'node:assert/strict'
import test from 'node:test'
import { contrastRatio, curatedSpinePalette, extractPaletteFromPixels, hexToRgb } from './spinePalette.ts'

function solidPixels(w: number, h: number, r: number, g: number, b: number, accent?: [number, number, number]) {
  const data = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const useAccent = accent && x > w * 0.65 && y > h * 0.25 && y < h * 0.75
      data[i] = useAccent ? accent[0] : r
      data[i + 1] = useAccent ? accent[1] : g
      data[i + 2] = useAccent ? accent[2] : b
      data[i + 3] = 255
    }
  }
  return data
}

test('curatedSpinePalette guarantees legible ink contrast across all presets', () => {
  for (let seed = 0; seed < 24; seed++) {
    const p = curatedSpinePalette(seed)
    assert.ok(contrastRatio(p.base, p.ink) >= 4.5, `low contrast for preset ${seed}: ${p.base} vs ${p.ink}`)
    assert.ok(contrastRatio(p.labelBg, p.labelInk) >= 4.5, `low label contrast for preset ${seed}`)
  }
})

test('extractPaletteFromPixels preserves cover hue and ensures readable ink', () => {
  // Deep teal cover with warm coral accent.
  const teal = extractPaletteFromPixels(solidPixels(24, 32, 22, 96, 108, [215, 112, 74]), 24, 32, 7)
  assert.equal(teal.fromCover, true)
  const tealRgb = hexToRgb(teal.base)
  assert.ok(tealRgb.b > tealRgb.r && tealRgb.g > tealRgb.r, `expected teal base, got ${teal.base}`)
  assert.ok(contrastRatio(teal.base, teal.ink) >= 4.5)
  assert.equal(teal.foil, true)

  // Pale cream literary cover stays light with dark ink.
  const cream = extractPaletteFromPixels(solidPixels(24, 32, 245, 241, 231, [140, 42, 34]), 24, 32, 9)
  assert.equal(cream.fromCover, true)
  const creamRgb = hexToRgb(cream.base)
  assert.ok(creamRgb.r > 190 && creamRgb.g > 180 && creamRgb.b > 165, `expected light paper base, got ${cream.base}`)
  assert.ok(contrastRatio(cream.base, cream.ink) >= 4.8)
  assert.equal(cream.foil, false)
})
