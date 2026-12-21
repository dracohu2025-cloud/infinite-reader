import * as THREE from 'three'
import type { BookDimensions } from './bookMetrics'
import { formatDoubanRating, shouldShowDoubanSpineSeal, type DoubanSummary } from '../../../shared/douban'
import type { SpinePalette } from './spinePalette'

export interface SpineTextureBundle {
  map: THREE.CanvasTexture
  bumpMap: THREE.CanvasTexture
  roughnessMap: THREE.CanvasTexture
  metalness: number
  dispose(): void
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const ROTATE_VERTICAL_PUNCT = new Set([
  '（', '）', '(', ')', '《', '》', '〈', '〉', '「', '」', '『', '』', '【', '】', '[', ']',
  '—', '–', '―', '-', '…', '：', ':', '；', ';',
])

const CJK_SERIF = '"Noto Serif SC Variable", "Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", "EB Garamond Variable", Georgia, serif'
const LATIN_SERIF = '"EB Garamond Variable", "Iowan Old Style", Georgia, "Noto Serif SC", serif'

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

function seededRng(seed: number): () => number {
  let s = (seed || 1) >>> 0
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

function hasCjkText(text: string): boolean {
  return CJK_RE.test(text)
}

interface VerticalToken {
  text: string
  rotate: boolean
  punct?: boolean
}

function tokenizeVertical(raw: string): VerticalToken[] {
  const tokens: VerticalToken[] = []
  const chars = Array.from(raw.trim().replace(/\s+/g, ' '))
  let i = 0
  while (i < chars.length) {
    const ch = chars[i]
    if (ch === ' ') {
      i++
      continue
    }
    if (ROTATE_VERTICAL_PUNCT.has(ch)) {
      tokens.push({ text: ch, rotate: true, punct: true })
    } else if (/[A-Za-z0-9.&'+/]/.test(ch)) {
      let run = ch
      while (i + 1 < chars.length && /[A-Za-z0-9.&'+/]/.test(chars[i + 1])) {
        i++
        run += chars[i]
      }
      // 1-2 short digits/letters sit upright (tate-chu-yoko); longer Latin words rotate cleanly 90deg.
      if (run.length <= 2) {
        tokens.push({ text: run, rotate: false })
      } else {
        tokens.push({ text: run, rotate: true })
      }
    } else {
      tokens.push({ text: ch, rotate: false })
    }
    i++
  }
  return tokens
}

function splitCjkColumns(title: string, allowTwoColumns: boolean): { primary: string; secondary?: string } {
  const clean = title.trim().replace(/\s+/g, ' ')
  if (!allowTwoColumns) return { primary: clean }
  // Prefer splitting on explicit subtitle separators when present.
  const sepMatch = /^(.{2,16}?)(?:\s*[：:—–-]\s*|\s*（)(.+)$/.exec(clean)
  if (sepMatch) {
    const head = sepMatch[1].trim()
    const tail = clean.includes('（') && !sepMatch[2].startsWith('（') && clean.slice(head.length).trim().startsWith('（')
      ? `（${sepMatch[2].trim()}`
      : sepMatch[2].trim()
    if (head.length >= 2 && tail.length >= 2) {
      return { primary: head, secondary: tail }
    }
  }
  const chars = Array.from(clean)
  if (chars.length >= 13) {
    const mid = Math.ceil(chars.length * 0.54)
    return {
      primary: chars.slice(0, mid).join(''),
      secondary: chars.slice(mid).join(''),
    }
  }
  return { primary: clean }
}

function drawBindingSubstrate(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: SpinePalette,
  seed: number,
) {
  const rand = seededRng(seed)

  // Color base
  c.fillStyle = palette.base
  c.fillRect(0, 0, w, h)

  // Bump neutral mid-gray
  b.fillStyle = '#808080'
  b.fillRect(0, 0, w, h)

  // Roughness base: realistic matte cloth / morocco / uncoated cotton stock
  const baseRough = palette.finish === 'leather' ? 186 : palette.finish === 'cloth' ? 222 : 234
  r.fillStyle = `rgb(${baseRough},${baseRough},${baseRough})`
  r.fillRect(0, 0, w, h)

  // Subtle physical grain
  if (palette.finish === 'cloth') {
    c.save()
    b.save()
    for (let y = 0; y < h; y += 3) {
      const dark = rand() > 0.5
      c.fillStyle = dark ? 'rgba(0,0,0,0.042)' : 'rgba(255,255,255,0.032)'
      c.fillRect(0, y, w, 1)
      b.fillStyle = dark ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.12)'
      b.fillRect(0, y, w, 1)
    }
    for (let x = 0; x < w; x += 3) {
      const dark = rand() > 0.5
      c.fillStyle = dark ? 'rgba(0,0,0,0.036)' : 'rgba(255,255,255,0.026)'
      c.fillRect(x, 0, 1, h)
      b.fillStyle = dark ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.10)'
      b.fillRect(x, 0, 1, h)
    }
    c.restore()
    b.restore()
  } else if (palette.finish === 'leather') {
    const dots = Math.min(4800, Math.round((w * h) / 28))
    c.save()
    b.save()
    for (let i = 0; i < dots; i++) {
      const x = rand() * w
      const y = rand() * h
      const rad = 0.7 + rand() * 1.3
      const light = rand() > 0.48
      c.fillStyle = light ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.055)'
      c.fillRect(x, y, rad, rad)
      b.fillStyle = light ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.16)'
      b.fillRect(x, y, rad, rad)
    }
    c.restore()
    b.restore()
  } else {
    // Matte archival paper fibers
    const specks = Math.min(3600, Math.round((w * h) / 36))
    c.save()
    b.save()
    for (let i = 0; i < specks; i++) {
      const x = rand() * w
      const y = rand() * h
      const light = rand() > 0.52
      c.fillStyle = light ? 'rgba(255,255,255,0.035)' : 'rgba(35,28,20,0.038)'
      c.fillRect(x, y, 1, 1 + rand() * 2)
      b.fillStyle = light ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.07)'
      b.fillRect(x, y, 1, 2)
    }
    c.restore()
    b.restore()
  }

  // Soft cylindrical lighting & authentic French hinge grooves near the left/right edges
  const curveGrad = c.createLinearGradient(0, 0, w, 0)
  curveGrad.addColorStop(0, 'rgba(0,0,0,0.34)')
  curveGrad.addColorStop(0.08, 'rgba(0,0,0,0.10)')
  curveGrad.addColorStop(0.28, 'rgba(255,255,255,0.065)')
  curveGrad.addColorStop(0.54, 'rgba(255,255,255,0.015)')
  curveGrad.addColorStop(0.88, 'rgba(0,0,0,0.10)')
  curveGrad.addColorStop(1, 'rgba(0,0,0,0.38)')
  c.fillStyle = curveGrad
  c.fillRect(0, 0, w, h)

  // Subtle head & tail wear shading
  const vertGrad = c.createLinearGradient(0, 0, 0, h)
  vertGrad.addColorStop(0, 'rgba(0,0,0,0.22)')
  vertGrad.addColorStop(0.035, 'rgba(255,255,255,0.04)')
  vertGrad.addColorStop(0.08, 'rgba(0,0,0,0)')
  vertGrad.addColorStop(0.92, 'rgba(0,0,0,0)')
  vertGrad.addColorStop(0.965, 'rgba(0,0,0,0.08)')
  vertGrad.addColorStop(1, 'rgba(0,0,0,0.28)')
  c.fillStyle = vertGrad
  c.fillRect(0, 0, w, h)

  // French hinge creases in bump map
  const grooveInset = Math.max(4, Math.round(w * 0.055))
  for (const gx of [grooveInset, w - grooveInset]) {
    const gg = b.createLinearGradient(gx - 3, 0, gx + 3, 0)
    gg.addColorStop(0, 'rgba(128,128,128,0)')
    gg.addColorStop(0.5, 'rgba(42,42,42,0.75)')
    gg.addColorStop(1, 'rgba(128,128,128,0)')
    b.fillStyle = gg
    b.fillRect(gx - 3, 0, 6, h)
  }
}

function stampRule(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  x1: number,
  x2: number,
  y: number,
  thickness: number,
  color: string,
  foil: boolean,
) {
  c.fillStyle = 'rgba(0,0,0,0.26)'
  c.fillRect(x1, y + 1, x2 - x1, thickness)
  c.fillStyle = color
  c.fillRect(x1, y, x2 - x1, thickness)

  b.fillStyle = '#5a5a5a'
  b.fillRect(x1, y, x2 - x1, Math.max(1, thickness))
  if (foil) {
    r.fillStyle = 'rgb(74,74,74)'
    r.fillRect(x1, y, x2 - x1, Math.max(1.5, thickness))
  }
}

function drawRaisedHub(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  w: number,
  y: number,
  bandH: number,
  accent: string,
  foil: boolean,
) {
  const g = c.createLinearGradient(0, y - bandH, 0, y + bandH)
  g.addColorStop(0, 'rgba(0,0,0,0)')
  g.addColorStop(0.28, 'rgba(255,255,255,0.16)')
  g.addColorStop(0.55, 'rgba(255,255,255,0.06)')
  g.addColorStop(0.8, 'rgba(0,0,0,0.34)')
  g.addColorStop(1, 'rgba(0,0,0,0)')
  c.fillStyle = g
  c.fillRect(0, y - bandH, w, bandH * 2)

  const bg = b.createLinearGradient(0, y - bandH, 0, y + bandH)
  bg.addColorStop(0, 'rgba(128,128,128,0)')
  bg.addColorStop(0.45, 'rgba(235,235,235,0.95)')
  bg.addColorStop(0.65, 'rgba(200,200,200,0.85)')
  bg.addColorStop(0.9, 'rgba(72,72,72,0.55)')
  bg.addColorStop(1, 'rgba(128,128,128,0)')
  b.fillStyle = bg
  b.fillRect(0, y - bandH, w, bandH * 2)

  // Delicate blind/gold fillet flanking the raised rib
  stampRule(c, b, r, w * 0.08, w * 0.92, y - bandH * 0.92, 1.4, accent, foil)
  stampRule(c, b, r, w * 0.08, w * 0.92, y + bandH * 0.85, 1.4, accent, foil)
}

function drawFleuron(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  foil: boolean,
) {
  const drawDiamond = (ctx: CanvasRenderingContext2D, fill: string, dy = 0) => {
    ctx.save()
    ctx.translate(cx, cy + dy)
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.moveTo(0, -size)
    ctx.lineTo(size * 0.72, 0)
    ctx.lineTo(0, size)
    ctx.lineTo(-size * 0.72, 0)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }
  drawDiamond(c, 'rgba(0,0,0,0.24)', 1.2)
  drawDiamond(c, color, 0)
  drawDiamond(b, '#555555', 0)
  if (foil) drawDiamond(r, 'rgb(74,74,74)', 0)
}

function drawStampedText(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  color: string,
  foil: boolean,
  alpha = 1,
) {
  c.save()
  c.font = font
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  // Subtle debossed edge depth so lettering reads as stamped into the spine rather than painted flat.
  c.globalAlpha = alpha * 0.32
  c.fillStyle = '#000000'
  c.fillText(text, x + 0.7, y + 1.1)
  c.globalAlpha = alpha
  c.fillStyle = color
  c.fillText(text, x, y)
  c.restore()

  b.save()
  b.font = font
  b.textAlign = 'center'
  b.textBaseline = 'middle'
  b.fillStyle = '#525252'
  b.fillText(text, x, y)
  b.restore()

  if (foil) {
    r.save()
    r.font = font
    r.textAlign = 'center'
    r.textBaseline = 'middle'
    r.fillStyle = 'rgb(68,68,68)'
    r.fillText(text, x, y)
    r.restore()
  }
}

function drawVerticalColumn(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  topY: number,
  maxHeight: number,
  maxFontSize: number,
  minFontSize: number,
  weight: number,
  color: string,
  foil: boolean,
  alpha = 1,
) {
  let tokens = tokenizeVertical(text)
  if (!tokens.length) return

  const measureTokensHeight = (list: VerticalToken[], size: number) => {
    c.font = `${weight} ${size}px ${CJK_SERIF}`
    let total = 0
    for (const tok of list) {
      if (tok.punct) total += size * 0.88
      else if (tok.rotate) total += c.measureText(tok.text).width + size * 0.22
      else total += size * 1.1
    }
    return total
  }

  let fontSize = maxFontSize
  while (fontSize > minFontSize && measureTokensHeight(tokens, fontSize) > maxHeight) {
    fontSize -= 1.5
  }

  // Ellipsize gracefully only if an exceptionally long title still exceeds the available vertical bay.
  if (measureTokensHeight(tokens, fontSize) > maxHeight && tokens.length > 2) {
    const trimmed = [...tokens]
    while (trimmed.length > 2 && measureTokensHeight([...trimmed, { text: '…', rotate: true, punct: true }], fontSize) > maxHeight) {
      trimmed.pop()
    }
    trimmed.push({ text: '…', rotate: true, punct: true })
    tokens = trimmed
  }

  const totalH = measureTokensHeight(tokens, fontSize)
  let cursorY = topY + Math.max(0, (maxHeight - totalH) / 2)
  const font = `${weight} ${fontSize}px ${CJK_SERIF}`
  c.font = font

  for (const tok of tokens) {
    if (tok.punct) {
      const step = fontSize * 0.88
      const midY = cursorY + step * 0.5
      for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.save()
      c.translate(centerX, midY); c.rotate(Math.PI / 2)
      b.translate(centerX, midY); b.rotate(Math.PI / 2)
      if (foil) { r.translate(centerX, midY); r.rotate(Math.PI / 2) }
      drawStampedText(c, b, r, tok.text, 0, 0, font, color, foil, alpha)
      for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.restore()
      cursorY += step
    } else if (tok.rotate) {
      const span = c.measureText(tok.text).width
      const midY = cursorY + span / 2
      for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.save()
      c.translate(centerX, midY); c.rotate(Math.PI / 2)
      b.translate(centerX, midY); b.rotate(Math.PI / 2)
      if (foil) { r.translate(centerX, midY); r.rotate(Math.PI / 2) }
      drawStampedText(c, b, r, tok.text, 0, 0, font, color, foil, alpha)
      for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.restore()
      cursorY += span + fontSize * 0.22
    } else {
      const step = fontSize * 1.1
      const subFont = tok.text.length > 1 ? `${weight} ${Math.round(fontSize * 0.78)}px ${CJK_SERIF}` : font
      drawStampedText(c, b, r, tok.text, centerX, cursorY + step * 0.5, subFont, color, foil, alpha)
      cursorY += step
    }
  }
}

function wrapLatinLines(ctx: CanvasRenderingContext2D, text: string, maxLen: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  if (maxLines <= 1) return [words.join(' ')]

  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const next = current ? `${current} ${word}` : word
    if (ctx.measureText(next).width <= maxLen || !current) {
      current = next
    } else {
      lines.push(current)
      current = word
      if (lines.length === maxLines - 1) break
    }
  }
  const usedWords = lines.join(' ').split(/\s+/).filter(Boolean).length
  const remainder = words.slice(usedWords).join(' ')
  if (remainder) lines.push(remainder)
  return lines.slice(0, maxLines)
}

function truncateLine(ctx: CanvasRenderingContext2D, text: string, maxLen: number): string {
  if (ctx.measureText(text).width <= maxLen) return text
  const chars = Array.from(text)
  while (chars.length > 2 && ctx.measureText(`${chars.join('').trimEnd()}…`).width > maxLen) {
    chars.pop()
  }
  return `${chars.join('').trimEnd()}…`
}

function drawLatinTitle(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  title: string,
  centerX: number,
  topY: number,
  maxHeight: number,
  usableWidth: number,
  color: string,
  foil: boolean,
) {
  const allowTwoLines = usableWidth >= 82 && title.trim().length > 18
  const maxLines = allowTwoLines ? 2 : 1
  let size = clamp(usableWidth * (allowTwoLines ? 0.42 : 0.62), 18, 56)
  const minSize = clamp(usableWidth * 0.28, 15, 24)
  let lines: string[] = []

  while (size >= minSize) {
    c.font = `560 ${size}px ${LATIN_SERIF}`
    const singleW = c.measureText(title).width
    if (singleW <= maxHeight) {
      lines = [title]
      break
    }
    if (maxLines === 2) {
      const wrapped = wrapLatinLines(c, title, maxHeight, 2)
      const fits = wrapped.every((line) => c.measureText(line).width <= maxHeight)
      if (fits && wrapped.length * size * 1.18 <= usableWidth) {
        lines = wrapped
        break
      }
    }
    size -= 1.5
  }

  if (!lines.length) {
    size = minSize
    c.font = `560 ${size}px ${LATIN_SERIF}`
    const wrapped = wrapLatinLines(c, title, maxHeight, maxLines)
    lines = wrapped.map((line) => truncateLine(c, line, maxHeight))
  }

  const font = `560 ${size}px ${LATIN_SERIF}`
  const centerY = topY + maxHeight / 2
  const linePitch = size * 1.16

  for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.save()
  c.translate(centerX, centerY); c.rotate(Math.PI / 2)
  b.translate(centerX, centerY); b.rotate(Math.PI / 2)
  if (foil) { r.translate(centerX, centerY); r.rotate(Math.PI / 2) }

  lines.forEach((line, idx) => {
    // Rotate +90deg maps local -Y to screen +X (right side = first line).
    const offsetY = ((lines.length - 1) / 2 - idx) * linePitch
    drawStampedText(c, b, r, line, 0, -offsetY, font, color, foil, 1)
  })

  for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.restore()
}

function drawLatinAuthor(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  author: string,
  centerX: number,
  topY: number,
  maxHeight: number,
  usableWidth: number,
  color: string,
  foil: boolean,
) {
  const clean = author.trim()
  if (!clean) return

  // On thick collector volumes, a crisp horizontal surname/author mark near the tail looks classic.
  if (usableWidth >= 104 && clean.length <= 14) {
    let size = clamp(usableWidth * 0.16, 13, 21)
    c.font = `500 ${size}px ${LATIN_SERIF}`
    while (size > 11 && c.measureText(clean.toUpperCase()).width > usableWidth * 0.94) {
      size -= 1
      c.font = `500 ${size}px ${LATIN_SERIF}`
    }
    const label = truncateLine(c, clean.toUpperCase(), usableWidth * 0.94)
    drawStampedText(c, b, r, label, centerX, topY + maxHeight * 0.5, `500 ${size}px ${LATIN_SERIF}`, color, foil, 0.84)
    return
  }

  let size = clamp(usableWidth * 0.34, 13, 24)
  c.font = `italic 460 ${size}px ${LATIN_SERIF}`
  while (size > 12 && c.measureText(clean).width > maxHeight) {
    size -= 1
    c.font = `italic 460 ${size}px ${LATIN_SERIF}`
  }
  const label = truncateLine(c, clean, maxHeight)
  const centerY = topY + maxHeight / 2

  for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.save()
  c.translate(centerX, centerY); c.rotate(Math.PI / 2)
  b.translate(centerX, centerY); b.rotate(Math.PI / 2)
  if (foil) { r.translate(centerX, centerY); r.rotate(Math.PI / 2) }
  drawStampedText(c, b, r, label, 0, 0, `italic 460 ${size}px ${LATIN_SERIF}`, color, foil, 0.82)
  for (const ctx of [c, b, ...(foil ? [r] : [])]) ctx.restore()
}

/**
 * Render an archival circular Douban rating seal on the lower spine:
 * upper muted botanical green semicircle with a crisp geometric「豆」,
 * lower warm cream paper semicircle with the bold tabular rating numeral.
 * Drawn across color, bump, and roughness maps so it reads as matte adhered paper.
 */
function drawDoubanSpineSeal(
  c: CanvasRenderingContext2D,
  b: CanvasRenderingContext2D,
  r: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  rating: number,
  seed: number,
) {
  const splitY = cy - radius * 0.08
  const rand = seededRng(seed ^ 0x4d4f5531)

  // Soft adhered paper drop shadow on the spine cloth/leather.
  c.save()
  c.fillStyle = 'rgba(0, 0, 0, 0.30)'
  c.beginPath()
  c.arc(cx + 1.5, cy + 2.2, radius + 0.6, 0, Math.PI * 2)
  c.fill()
  c.restore()

  // Clipped circular face: muted vintage Douban green top (46%) + warm archival paper bottom (54%).
  c.save()
  c.beginPath()
  c.arc(cx, cy, radius, 0, Math.PI * 2)
  c.clip()

  const greenGrad = c.createLinearGradient(0, cy - radius, 0, splitY)
  greenGrad.addColorStop(0, '#4c8949')
  greenGrad.addColorStop(1, '#396d38')
  c.fillStyle = greenGrad
  c.fillRect(cx - radius, cy - radius, radius * 2, splitY - (cy - radius) + 1)

  const paperGrad = c.createLinearGradient(0, splitY, 0, cy + radius)
  paperGrad.addColorStop(0, '#f4ede0')
  paperGrad.addColorStop(1, '#e6dcc8')
  c.fillStyle = paperGrad
  c.fillRect(cx - radius, splitY, radius * 2, cy + radius - splitY + 1)

  // Delicate matte paper grain so the seal harmonizes with cloth/leather textures.
  const speckCount = Math.round(radius * 2.2)
  for (let i = 0; i < speckCount; i++) {
    const px = cx + (rand() - 0.5) * radius * 2
    const py = cy + (rand() - 0.5) * radius * 2
    const alpha = 0.025 + rand() * 0.035
    c.fillStyle = rand() > 0.5 ? `rgba(255,250,240,${alpha})` : `rgba(24,28,22,${alpha})`
    c.fillRect(px, py, 1.2, 1.2)
  }

  // Crisp printed split line between green top and warm paper bottom.
  c.fillStyle = 'rgba(30, 48, 29, 0.28)'
  c.fillRect(cx - radius, splitY - 0.6, radius * 2, 1.2)

  // Geometric crisp「豆」glyph (font-independent across platforms).
  const gw = radius * 0.72
  const gh = radius * 0.58
  const gy = cy - radius * 0.78
  const stroke = Math.max(2.2, radius * 0.105)
  c.fillStyle = '#f8f5ec'
  c.strokeStyle = '#f8f5ec'
  c.lineWidth = stroke
  c.lineJoin = 'round'
  c.lineCap = 'round'
  // Top bar
  c.fillRect(cx - gw * 0.44, gy, gw * 0.88, stroke)
  // Hollow box (口)
  const boxY = gy + gh * 0.24
  const boxH = gh * 0.31
  const boxW = gw * 0.68
  c.strokeRect(cx - boxW / 2, boxY, boxW, boxH)
  // Two angled legs connecting 口 to bottom bar
  const legTopY = boxY + boxH + stroke * 0.35
  const legBotY = gy + gh * 0.86
  c.beginPath()
  c.moveTo(cx - boxW * 0.26, legTopY)
  c.lineTo(cx - boxW * 0.36, legBotY)
  c.moveTo(cx + boxW * 0.26, legTopY)
  c.lineTo(cx + boxW * 0.36, legBotY)
  c.stroke()
  // Bottom bar
  c.fillRect(cx - gw * 0.54, legBotY, gw * 1.08, stroke)

  // Rating numeral centered in the lower warm paper semicircle.
  const scoreText = formatDoubanRating(rating)
  const fontSize = Math.round(clamp(radius * 0.64, 18, 36))
  c.fillStyle = '#1e251e'
  c.font = `700 ${fontSize}px "Inter Variable", "Inter", system-ui, -apple-system, sans-serif`
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  c.fillText(scoreText, cx, cy + radius * 0.40)

  c.restore()

  // Crisp subtle paper rim so the seal separates cleanly even on dark forest/charcoal spines.
  c.save()
  c.strokeStyle = 'rgba(242, 235, 220, 0.78)'
  c.lineWidth = Math.max(1.2, radius * 0.036)
  c.beginPath()
  c.arc(cx, cy, radius - 0.6, 0, Math.PI * 2)
  c.stroke()
  c.strokeStyle = 'rgba(26, 36, 24, 0.32)'
  c.lineWidth = 0.8
  c.beginPath()
  c.arc(cx, cy, radius + 0.3, 0, Math.PI * 2)
  c.stroke()
  c.restore()

  // Raised matte paper disk in bump & roughness maps.
  b.save()
  b.fillStyle = '#b8b8b8'
  b.beginPath()
  b.arc(cx, cy, radius, 0, Math.PI * 2)
  b.fill()
  b.strokeStyle = '#6c6c6c'
  b.lineWidth = 2
  b.stroke()
  b.restore()

  r.save()
  r.fillStyle = 'rgb(230,230,230)'
  r.beginPath()
  r.arc(cx, cy, radius, 0, Math.PI * 2)
  r.fill()
  r.restore()
}

/**
 * Generate aspect-true editorial spine textures (albedo, bump, roughness) for one physical volume.
 * Canvas width scales proportionally to the book's physical spine thickness so typography never stretches.
 */
export function createSpineTextures(
  title: string,
  author: string,
  dims: BookDimensions,
  palette: SpinePalette,
  maxAnisotropy: number,
  highRes = true,
  douban?: DoubanSummary | null,
): SpineTextureBundle {
  const H = highRes ? 896 : 640
  // Curved spine arc is slightly wider (~1.08x) than chord width.
  const arcRatio = (dims.width * 1.08) / dims.height
  const W = Math.round(clamp(H * arcRatio, highRes ? 96 : 72, highRes ? 336 : 240))
  const showSeal = shouldShowDoubanSpineSeal(douban)
  const sealRadius = W < 118 ? clamp(W * 0.42, 30, 44) : clamp(W * 0.34, 32, highRes ? 52 : 38)
  const sealCenterY = H * 0.884

  const colorCanvas = document.createElement('canvas')
  colorCanvas.width = W
  colorCanvas.height = H
  const c = colorCanvas.getContext('2d')!

  const bumpCanvas = document.createElement('canvas')
  bumpCanvas.width = W
  bumpCanvas.height = H
  const b = bumpCanvas.getContext('2d')!

  const roughCanvas = document.createElement('canvas')
  roughCanvas.width = W
  roughCanvas.height = H
  const r = roughCanvas.getContext('2d')!

  drawBindingSubstrate(c, b, r, W, H, palette, dims.seed)

  // Choose binding layout suited to the book's actual spine width.
  const style = dims.width >= 0.42 && palette.style === 3
    ? 3 // Raised collector bands look best on substantial volumes
    : palette.style === 3
      ? 0
      : palette.style

  const marginX = Math.max(10, Math.round(W * 0.13))
  const usableW = W - marginX * 2
  const ruleX1 = marginX * 0.65
  const ruleX2 = W - marginX * 0.65

  let titleTop = H * 0.12
  let titleHeight = H * (showSeal ? 0.50 : 0.56)
  let authorTop = H * (showSeal ? 0.672 : 0.74)
  let authorHeight = H * (showSeal ? 0.132 : 0.155)
  let titleColor = palette.ink
  let titleFoil = palette.foil

  if (style === 0) {
    // Classic Gilded Cloth: refined double rules top & bottom
    stampRule(c, b, r, ruleX1, ruleX2, H * 0.052, 2.2, palette.accent, palette.foil)
    stampRule(c, b, r, ruleX1, ruleX2, H * 0.064, 1.2, palette.accent, palette.foil)
    stampRule(c, b, r, ruleX1, ruleX2, H * (showSeal ? 0.96 : 0.928), 1.2, palette.accent, palette.foil)
    stampRule(c, b, r, ruleX1, ruleX2, H * (showSeal ? 0.972 : 0.94), 2.2, palette.accent, palette.foil)
    drawFleuron(c, b, r, W / 2, H * (showSeal ? 0.646 : 0.71), clamp(W * 0.042, 3.2, 6.5), palette.accent, palette.foil)
  } else if (style === 1) {
    // Archival Cartouche: contrasting inset spine bookplate label
    const padX = Math.max(8, Math.round(W * 0.1))
    const boxY = Math.round(H * 0.105)
    const boxH = Math.round(H * (showSeal ? 0.515 : 0.575))
    c.save()
    c.fillStyle = 'rgba(0,0,0,0.22)'
    c.fillRect(padX + 1.5, boxY + 2, W - padX * 2, boxH)
    c.fillStyle = palette.labelBg
    c.fillRect(padX, boxY, W - padX * 2, boxH)
    // Subtle paper grain inside label
    c.strokeStyle = palette.accent
    c.lineWidth = 1.6
    c.strokeRect(padX + 4, boxY + 5, W - padX * 2 - 8, boxH - 10)
    c.restore()

    b.fillStyle = '#929292'
    b.fillRect(padX, boxY, W - padX * 2, boxH)
    b.strokeStyle = '#525252'
    b.lineWidth = 2
    b.strokeRect(padX, boxY, W - padX * 2, boxH)

    r.fillStyle = 'rgb(228,228,228)'
    r.fillRect(padX, boxY, W - padX * 2, boxH)

    stampRule(c, b, r, ruleX1, ruleX2, H * 0.056, 1.6, palette.accent, palette.foil)
    stampRule(c, b, r, ruleX1, ruleX2, H * (showSeal ? 0.962 : 0.935), 1.6, palette.accent, palette.foil)
    titleTop = boxY + 24
    titleHeight = boxH - 48
    authorTop = H * (showSeal ? 0.668 : 0.735)
    authorHeight = H * (showSeal ? 0.132 : 0.16)
    titleColor = palette.labelInk
    titleFoil = false
  } else if (style === 2) {
    // Editorial Accent Band: cover's secondary color wraps gracefully across head & tail
    c.save()
    c.globalAlpha = 0.24
    c.fillStyle = palette.accent
    c.fillRect(0, 0, W, H * 0.088)
    c.fillRect(0, H * (showSeal ? 0.95 : 0.918), W, H * (showSeal ? 0.05 : 0.082))
    c.restore()
    stampRule(c, b, r, 0, W, H * 0.088, 2.0, palette.accent, palette.foil)
    stampRule(c, b, r, 0, W, H * (showSeal ? 0.95 : 0.916), 2.0, palette.accent, palette.foil)
    stampRule(c, b, r, W * 0.34, W * 0.66, H * (showSeal ? 0.65 : 0.715), 1.4, palette.accent, palette.foil)
    titleTop = H * 0.135
    titleHeight = H * (showSeal ? 0.485 : 0.545)
  } else {
    // Collector's Raised Bands (thick hardcovers): authentic leather hub ribs
    const hubH = Math.max(6, Math.round(H * 0.0085))
    const hubs = showSeal ? [0.095, 0.22, 0.655, 0.802] : [0.095, 0.22, 0.715, 0.875]
    for (const frac of hubs) {
      drawRaisedHub(c, b, r, W, H * frac, hubH, palette.accent, palette.foil)
    }
    titleTop = H * 0.245
    titleHeight = H * (showSeal ? 0.39 : 0.445)
    authorTop = H * (showSeal ? 0.676 : 0.74)
    authorHeight = H * (showSeal ? 0.105 : 0.115)
  }

  // Subtle publisher colophon geometric dot near tail (yields to the Douban seal when present)
  if (!showSeal) {
    drawFleuron(c, b, r, W / 2, H * 0.964, clamp(W * 0.028, 2.2, 4.5), palette.accent, palette.foil)
  }

  const displayTitle = (title || 'Untitled').trim()
  const displayAuthor = (author || '').trim()
  const cjkTitle = hasCjkText(displayTitle)

  if (cjkTitle) {
    const allowTwo = usableW >= 112 && Array.from(displayTitle).length >= 9
    const { primary, secondary } = splitCjkColumns(displayTitle, allowTwo)
    if (secondary) {
      // Traditional right-to-left dual vertical columns: primary title on the right, subtitle on the left.
      const colOffset = usableW * 0.21
      const rightX = W / 2 + colOffset
      const leftX = W / 2 - colOffset
      drawVerticalColumn(
        c, b, r, primary, rightX, titleTop, titleHeight,
        clamp(usableW * 0.36, 22, 46), 15, 600, titleColor, titleFoil, 1,
      )
      drawVerticalColumn(
        c, b, r, secondary, leftX, titleTop + titleHeight * 0.04, titleHeight * 0.92,
        clamp(usableW * 0.28, 18, 34), 13, 460, titleColor, titleFoil, 0.86,
      )
    } else {
      drawVerticalColumn(
        c, b, r, primary, W / 2, titleTop, titleHeight,
        clamp(usableW * 0.56, 22, 54), 15, 600, titleColor, titleFoil, 1,
      )
    }
  } else {
    drawLatinTitle(c, b, r, displayTitle, W / 2, titleTop, titleHeight, usableW, titleColor, titleFoil)
  }

  if (displayAuthor) {
    if (hasCjkText(displayAuthor)) {
      drawVerticalColumn(
        c, b, r, displayAuthor, W / 2, authorTop, authorHeight,
        clamp(usableW * 0.34, 15, 28), 13, 480, palette.subInk, palette.foil, 0.9,
      )
    } else {
      drawLatinAuthor(c, b, r, displayAuthor, W / 2, authorTop, authorHeight, usableW, palette.subInk, palette.foil)
    }
  }

  if (showSeal) {
    drawDoubanSpineSeal(c, b, r, W / 2, sealCenterY, sealRadius, douban.rating, dims.seed)
  }

  const aniso = Math.min(8, maxAnisotropy)
  const map = new THREE.CanvasTexture(colorCanvas)
  map.colorSpace = THREE.SRGBColorSpace
  map.anisotropy = aniso
  map.needsUpdate = true

  const bumpMap = new THREE.CanvasTexture(bumpCanvas)
  bumpMap.anisotropy = Math.min(4, aniso)
  bumpMap.needsUpdate = true

  const roughnessMap = new THREE.CanvasTexture(roughCanvas)
  roughnessMap.anisotropy = Math.min(4, aniso)
  roughnessMap.needsUpdate = true

  return {
    map,
    bumpMap,
    roughnessMap,
    metalness: palette.foil ? 0.28 : 0.04,
    dispose() {
      map.dispose()
      bumpMap.dispose()
      roughnessMap.dispose()
    },
  }
}

/** Generate a matching hardcover front board texture from a loaded cover image or cloth fallback. */
export function createCoverBoardTexture(
  image: HTMLImageElement | null,
  palette: SpinePalette,
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const W = 256
  const H = 384
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const c = canvas.getContext('2d')!

  if (image && image.naturalWidth > 0 && image.naturalHeight > 0) {
    const scale = Math.max(W / image.naturalWidth, H / image.naturalHeight)
    const dw = image.naturalWidth * scale
    const dh = image.naturalHeight * scale
    c.drawImage(image, (W - dw) / 2, (H - dh) / 2, dw, dh)
    // Subtle hardcover hinge groove on the spine edge
    const groove = c.createLinearGradient(0, 0, 24, 0)
    groove.addColorStop(0, 'rgba(0,0,0,0.34)')
    groove.addColorStop(0.35, 'rgba(0,0,0,0.14)')
    groove.addColorStop(0.55, 'rgba(255,255,255,0.08)')
    groove.addColorStop(1, 'rgba(0,0,0,0)')
    c.fillStyle = groove
    c.fillRect(0, 0, 24, H)
  } else {
    c.fillStyle = palette.base
    c.fillRect(0, 0, W, H)
    const grad = c.createRadialGradient(W * 0.35, H * 0.3, 18, W * 0.5, H * 0.5, H * 0.72)
    grad.addColorStop(0, 'rgba(255,255,255,0.08)')
    grad.addColorStop(1, 'rgba(0,0,0,0.28)')
    c.fillStyle = grad
    c.fillRect(0, 0, W, H)
    c.strokeStyle = palette.accent
    c.globalAlpha = 0.5
    c.lineWidth = 2
    c.strokeRect(24, 26, W - 44, H - 52)
    c.globalAlpha = 1
  }

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = Math.min(4, maxAnisotropy)
  tex.needsUpdate = true
  return tex
}
