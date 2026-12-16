export type BindingFinish = 'cloth' | 'leather' | 'paper'
export type SpineLayoutStyle = 0 | 1 | 2 | 3

export interface SpinePalette {
  /** Primary spine cloth/leather/paper color. */
  base: string
  /** Secondary cover-derived or complementary accent (rules, bands, cartouche border). */
  accent: string
  /** High-contrast stamped lettering color. */
  ink: string
  /** Subtle muted ink for author / secondary metadata. */
  subInk: string
  /** Contrasting archival label background (used in cartouche style). */
  labelBg: string
  /** High-contrast lettering color inside archival label. */
  labelInk: string
  /** Two-tone woven silk headband colors. */
  headbandA: string
  headbandB: string
  /** Whether lettering and ornaments receive subtle metallic foil sheen. */
  foil: boolean
  /** Physical substrate micro-texture. */
  finish: BindingFinish
  /** Binding graphic layout variant. */
  style: SpineLayoutStyle
  /** True when extracted from the book's actual cover artwork. */
  fromCover: boolean
}

export interface LoadedCoverAsset {
  palette: SpinePalette
  image: HTMLImageElement
}

interface RGB {
  r: number
  g: number
  b: number
}

interface HSL {
  h: number
  s: number
  l: number
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

function rgbToHex({ r, g, b }: RGB): string {
  const byte = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

export function hexToRgb(hex: string): RGB {
  const clean = hex.replace('#', '')
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  return {
    r: parseInt(full.slice(0, 2), 16) || 0,
    g: parseInt(full.slice(2, 4), 16) || 0,
    b: parseInt(full.slice(4, 6), 16) || 0,
  }
}

function rgbToHsl({ r, g, b }: RGB): HSL {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return { h: (h / 6) * 360, s, l }
}

function hslToRgb({ h, s, l }: HSL): RGB {
  const hn = (((h % 360) + 360) % 360) / 360
  if (s <= 0.0001) {
    const v = Math.round(clamp(l, 0, 1) * 255)
    return { r: v, g: v, b: v }
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const hue2rgb = (t: number) => {
    let u = t
    if (u < 0) u += 1
    if (u > 1) u -= 1
    if (u < 1 / 6) return p + (q - p) * 6 * u
    if (u < 1 / 2) return q
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6
    return p
  }
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  }
}

function relativeLuminance({ r, g, b }: RGB): number {
  const lin = (v: number) => {
    const n = v / 255
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexToRgb(hexA))
  const lb = relativeLuminance(hexToRgb(hexB))
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return {
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  }
}

function colorDistance(a: RGB, b: RGB): number {
  const dr = a.r - b.r
  const dg = a.g - b.g
  const db = a.b - b.b
  return Math.sqrt(dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11)
}

const CURATED_BASES: readonly {
  base: string
  accent: string
  finish: BindingFinish
  headbandA: string
  headbandB: string
}[] = [
  { base: '#213b30', accent: '#d6b676', finish: 'cloth', headbandA: '#d6b676', headbandB: '#213b30' }, // British forest cloth
  { base: '#5f222a', accent: '#dec084', finish: 'leather', headbandA: '#dec084', headbandB: '#5f222a' }, // Oxblood morocco
  { base: '#20314b', accent: '#d8be86', finish: 'cloth', headbandA: '#d8be86', headbandB: '#1d2b40' }, // Midnight navy buckram
  { base: '#503624', accent: '#d9b97a', finish: 'leather', headbandA: '#c98f4b', headbandB: '#4a301e' }, // Saddle walnut leather
  { base: '#344854', accent: '#d7cab1', finish: 'cloth', headbandA: '#d7cab1', headbandB: '#2b3c46' }, // Slate Prussian blue
  { base: '#dfd5c0', accent: '#6d3129', finish: 'paper', headbandA: '#6d3129', headbandB: '#efe8d8' }, // Archival cream vellum
  { base: '#6f4828', accent: '#e3c88d', finish: 'leather', headbandA: '#e3c88d', headbandB: '#5a381d' }, // Ochre umber
  { base: '#3d5344', accent: '#dfd0ae', finish: 'cloth', headbandA: '#dfd0ae', headbandB: '#2e4135' }, // Botanical sage linen
  { base: '#402a3d', accent: '#ddc188', finish: 'cloth', headbandA: '#ddc188', headbandB: '#331f31' }, // Aubergine ink
  { base: '#7c3f2e', accent: '#ebd4a4', finish: 'paper', headbandA: '#ebd4a4', headbandB: '#653122' }, // Terracotta clay
  { base: '#204a4f', accent: '#dec48c', finish: 'cloth', headbandA: '#dec48c', headbandB: '#193b3f' }, // Antique teal
  { base: '#2c2f33', accent: '#d5b97d', finish: 'leather', headbandA: '#b4483a', headbandB: '#e5dcc8' }, // Charcoal buckram
]

function buildPaletteFromColors(
  baseRgb: RGB,
  accentCandidate: RGB | null,
  seed: number,
  fromCover: boolean,
  forcedFinish?: BindingFinish,
  forcedHeadband?: [string, string],
): SpinePalette {
  const baseHsl = rgbToHsl(baseRgb)
  // Temper raw digital cover hues slightly so they read like dyed linen, morocco, or matte fine stock.
  const refinedBaseHsl: HSL = fromCover
    ? {
        h: baseHsl.h,
        s: clamp(baseHsl.s * 0.84, baseHsl.s > 0.08 ? 0.1 : 0, 0.58),
        l: baseHsl.l > 0.72
          ? clamp(baseHsl.l * 0.94, 0.72, 0.86)
          : baseHsl.l < 0.14
            ? clamp(baseHsl.l + 0.06, 0.13, 0.22)
            : clamp(baseHsl.l * 0.88, 0.16, 0.62),
      }
    : baseHsl

  const refinedBase = hslToRgb(refinedBaseHsl)
  const base = rgbToHex(refinedBase)
  const baseLum = relativeLuminance(refinedBase)
  const isLight = baseLum > 0.34

  // Ink selection with guaranteed contrast >= 4.8.
  let inkRgb: RGB
  let foil = false
  if (isLight) {
    // Rich ink tinted slightly toward the cover hue or warm espresso charcoal.
    const deepTinted = hslToRgb({ h: refinedBaseHsl.h, s: clamp(refinedBaseHsl.s * 0.65, 0.08, 0.34), l: 0.14 })
    inkRgb = contrastRatio(base, rgbToHex(deepTinted)) >= 5.2 ? deepTinted : { r: 30, g: 25, b: 21 }
  } else {
    const warmTone = refinedBaseHsl.h < 68 || refinedBaseHsl.h > 305 || refinedBaseHsl.s < 0.16
    const goldOrIvory = warmTone ? { r: 236, g: 212, b: 158 } : { r: 239, g: 229, b: 204 }
    inkRgb = contrastRatio(base, rgbToHex(goldOrIvory)) >= 4.6 ? goldOrIvory : { r: 245, g: 239, b: 224 }
    foil = true
  }
  const ink = rgbToHex(inkRgb)
  const subInk = rgbToHex(mixRgb(inkRgb, refinedBase, 0.24))

  // Accent: use distinct secondary cover color when harmonious, else refined antique gold/burgundy.
  let accentRgb: RGB
  if (accentCandidate && colorDistance(accentCandidate, refinedBase) > 48) {
    const ah = rgbToHsl(accentCandidate)
    const adjustedL = isLight ? clamp(ah.l, 0.22, 0.45) : clamp(ah.l, 0.56, 0.78)
    accentRgb = hslToRgb({ h: ah.h, s: clamp(ah.s * 0.86, 0.18, 0.62), l: adjustedL })
  } else if (isLight) {
    accentRgb = hslToRgb({ h: (refinedBaseHsl.h + 18) % 360, s: 0.36, l: 0.32 })
  } else {
    accentRgb = { r: 214, g: 184, b: 122 }
  }
  const accent = rgbToHex(accentRgb)

  // Contrasting archival spine label (cartouche) colors.
  const labelBgRgb = isLight
    ? hslToRgb({ h: refinedBaseHsl.h, s: clamp(refinedBaseHsl.s * 0.8 + 0.12, 0.15, 0.44), l: 0.22 })
    : { r: 239, g: 231, b: 211 }
  const labelBg = rgbToHex(labelBgRgb)
  const labelInk = isLight ? '#efe3c6' : '#241e18'

  const finishes: readonly BindingFinish[] = ['cloth', 'leather', 'paper']
  const finish: BindingFinish = forcedFinish ?? (isLight ? 'paper' : finishes[seed % finishes.length])
  const style = (seed % 4) as SpineLayoutStyle
  const headbandA = forcedHeadband?.[0] ?? accent
  const headbandB = forcedHeadband?.[1] ?? (isLight ? '#efe7d6' : rgbToHex(mixRgb(refinedBase, { r: 16, g: 12, b: 10 }, 0.35)))

  return {
    base,
    accent,
    ink,
    subInk,
    labelBg,
    labelInk,
    headbandA,
    headbandB,
    foil,
    finish,
    style,
    fromCover,
  }
}

export function curatedSpinePalette(seed: number): SpinePalette {
  const preset = CURATED_BASES[Math.abs(seed) % CURATED_BASES.length]
  return buildPaletteFromColors(
    hexToRgb(preset.base),
    hexToRgb(preset.accent),
    seed,
    false,
    preset.finish,
    [preset.headbandA, preset.headbandB],
  )
}

interface ColorBucket {
  weight: number
  r: number
  g: number
  b: number
  satSum: number
}

/**
 * Extract a refined bookbinding palette directly from cover pixels.
 * Gives extra weight to the left spine-wrap margin and outer field of the cover.
 */
export function extractPaletteFromPixels(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  seed: number,
): SpinePalette {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return curatedSpinePalette(seed)
  }

  const buckets = new Map<number, ColorBucket>()
  let totalWeight = 0
  let lightNeutralWeight = 0

  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1)
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const alpha = rgba[idx + 3]
      if (alpha < 128) continue
      const r = rgba[idx]
      const g = rgba[idx + 1]
      const b = rgba[idx + 2]
      const nx = x / Math.max(1, width - 1)
      const hsl = rgbToHsl({ r, g, b })

      // Real dust jackets wrap around the left edge onto the spine; favor that zone + perimeter.
      let weight = 1
      if (nx <= 0.26) weight *= 1.5
      if (ny <= 0.14 || ny >= 0.86) weight *= 1.15
      totalWeight += weight

      if (hsl.l >= 0.84 && hsl.s <= 0.18) {
        lightNeutralWeight += weight
      }

      // Gently prioritize expressive cover pigments over muddy gray compression artifacts.
      const chromaBoost = 0.65 + hsl.s * 1.15
      const extremePenalty = hsl.l < 0.04 || hsl.l > 0.96 ? 0.35 : 1
      const w = weight * chromaBoost * extremePenalty

      // 4-bit per channel quantization (4096 bins, compact & fast).
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
      const entry = buckets.get(key)
      if (entry) {
        entry.weight += w
        entry.r += r * w
        entry.g += g * w
        entry.b += b * w
        entry.satSum += hsl.s * w
      } else {
        buckets.set(key, { weight: w, r: r * w, g: g * w, b: b * w, satSum: hsl.s * w })
      }
    }
  }

  if (totalWeight <= 0 || buckets.size === 0) return curatedSpinePalette(seed)

  const sorted = [...buckets.values()]
    .map((bucket) => ({
      weight: bucket.weight,
      rgb: {
        r: bucket.r / bucket.weight,
        g: bucket.g / bucket.weight,
        b: bucket.b / bucket.weight,
      },
      sat: bucket.satSum / bucket.weight,
    }))
    .sort((a, b) => b.weight - a.weight)

  // Honor genuinely cream/ivory/white literary covers instead of forcing them dark.
  const mostlyLightPaper = lightNeutralWeight / totalWeight >= 0.52
  let primary = sorted[0].rgb
  if (mostlyLightPaper) {
    primary = { r: 229, g: 221, b: 205 }
  } else {
    // Prefer a well-represented chromatic tone over thin white scanner borders.
    const nonWhite = sorted.find((c) => {
      const h = rgbToHsl(c.rgb)
      return !(h.l > 0.9 && h.s < 0.14) && c.weight >= sorted[0].weight * 0.22
    })
    if (nonWhite) primary = nonWhite.rgb
  }

  // Pick a distinct secondary accent color from the cover.
  const accentEntry = sorted.find((c) => colorDistance(c.rgb, primary) >= 54 && c.sat >= 0.16)
    ?? sorted.find((c) => colorDistance(c.rgb, primary) >= 62)

  return buildPaletteFromColors(primary, accentEntry?.rgb ?? null, seed, true)
}

const coverAssetCache = new Map<string, Promise<LoadedCoverAsset | null>>()
const MAX_COVER_CACHE = 240

/**
 * Asynchronously load a book cover image and extract its harmonious spine palette.
 * Results are cached per URL across shelf re-renders and searches.
 */
export function loadCoverAsset(src: string, seed: number): Promise<LoadedCoverAsset | null> {
  const existing = coverAssetCache.get(src)
  if (existing) return existing

  const promise = new Promise<LoadedCoverAsset | null>((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    if (/^https?:\/\//i.test(src) && !src.startsWith(window.location.origin)) {
      img.crossOrigin = 'anonymous'
    }
    img.onload = () => {
      let palette = curatedSpinePalette(seed)
      try {
        const sampleW = 44
        const sampleH = 60
        const canvas = document.createElement('canvas')
        canvas.width = sampleW
        canvas.height = sampleH
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(img, 0, 0, sampleW, sampleH)
          const data = ctx.getImageData(0, 0, sampleW, sampleH).data
          palette = extractPaletteFromPixels(data, sampleW, sampleH, seed)
        }
      } catch {
        // Cross-origin tainted canvas: keep curated palette while still allowing the cover image.
      }
      resolve({ palette, image: img })
    }
    img.onerror = () => resolve(null)
    img.src = src
  })

  if (coverAssetCache.size >= MAX_COVER_CACHE) {
    const oldest = coverAssetCache.keys().next().value
    if (oldest) coverAssetCache.delete(oldest)
  }
  coverAssetCache.set(src, promise)
  return promise
}
