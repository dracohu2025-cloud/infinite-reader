import type { PodcastResult, PodcastTurn } from '../../../shared/podcast'
import type { ChapterSlide, SlidesResult, SlideTheme } from '../../../shared/slides'

export interface RecordingProgress {
  phase: 'audio' | 'render' | 'upload'
  pct: number
}

export interface RecordedVideo {
  blob: Blob
  contentType: 'video/mp4' | 'video/webm'
  ext: 'mp4' | 'webm'
  sizeBytes: number
  savedVideoUrl?: string
  uploadFailed?: boolean
}

interface Palette {
  text: string
  muted: string
  hair: string
  stageBg: string
  chromeBg: string
  paperBg: string
  paperBorder: string
  heroBg: string
  heroText: string
  heroMuted: string
  heroTopline: string
  accent: string
  accentStrong: string
  itemBorder: string
  compareBg: string
  timelineLine: string
  timelineDot: string
  headingFont: string
}

const BODY_FONT = `'Inter Variable', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', sans-serif`
const SERIF_FONT = `'Songti SC', 'Noto Serif SC', Georgia, serif`

const PALETTES: Record<SlideTheme, Palette> = {
  editorial: {
    text: '#253d33', muted: '#69766c', hair: '#d7dacd',
    stageBg: '#e8e9e1', chromeBg: '#f5f4ed', paperBg: '#fbf9f1', paperBorder: '#deded1',
    heroBg: '#213e32', heroText: '#f4efd9', heroMuted: '#c2ceb9', heroTopline: '#b7bf99',
    accent: '#a18b55', accentStrong: '#3f763d', itemBorder: '#d9dece', compareBg: '#eff0e5',
    timelineLine: '#b6bea6', timelineDot: '#8b956f', headingFont: SERIF_FONT,
  },
  history: {
    text: '#38251e', muted: '#766052', hair: '#dfd1bd',
    stageBg: '#eae1d1', chromeBg: '#f6efe2', paperBg: '#fcf6e9', paperBorder: '#decbb0',
    heroBg: '#3d241c', heroText: '#f6ebd4', heroMuted: '#d1bda5', heroTopline: '#d3a67c',
    accent: '#9b3e2e', accentStrong: '#8d382a', itemBorder: '#e1d0b8', compareBg: '#f2e8d6',
    timelineLine: '#c7a98c', timelineDot: '#9b3e2e', headingFont: SERIF_FONT,
  },
  science: {
    text: '#1c2e3d', muted: '#5a6f80', hair: '#cdd8e1',
    stageBg: '#e2e9ef', chromeBg: '#f2f6f9', paperBg: '#fafcfe', paperBorder: '#cedbe6',
    heroBg: '#173044', heroText: '#eef5fa', heroMuted: '#b5cad9', heroTopline: '#89bfd1',
    accent: '#2d6f85', accentStrong: '#235e73', itemBorder: '#d4e0e9', compareBg: '#eaf1f6',
    timelineLine: '#9cb8c9', timelineDot: '#2d6f85', headingFont: BODY_FONT,
  },
  philosophy: {
    text: '#2e2433', muted: '#6e6073', hair: '#dad2de',
    stageBg: '#e9e4ec', chromeBg: '#f6f3f8', paperBg: '#fcfafd', paperBorder: '#d8cedd',
    heroBg: '#2c2033', heroText: '#f5eff7', heroMuted: '#c9bbd0', heroTopline: '#c2aacd',
    accent: '#6e5277', accentStrong: '#5a4263', itemBorder: '#ddd5e1', compareBg: '#f1ecf3',
    timelineLine: '#bbaac4', timelineDot: '#6e5277', headingFont: SERIF_FONT,
  },
  literature: {
    text: '#22352c', muted: '#647369', hair: '#d7dacd',
    stageBg: '#ebe9df', chromeBg: '#f7f4ec', paperBg: '#fdfaf2', paperBorder: '#dfd9c7',
    heroBg: '#274035', heroText: '#f7f1de', heroMuted: '#c5d1be', heroTopline: '#c6be94',
    accent: '#6c7a49', accentStrong: '#466841', itemBorder: '#dbd9c9', compareBg: '#f1efe4',
    timelineLine: '#b4b99d', timelineDot: '#6c7a49', headingFont: SERIF_FONT,
  },
}

const WIDTH = 1280
const HEIGHT = 720
const FPS = 12
const SUBTITLE_Y = 588
const SLIDE_X = 44
const SLIDE_Y = 20
const SLIDE_W = WIDTH - SLIDE_X * 2 // 1192
const SLIDE_H = SUBTITLE_Y - 38     // 550
const CROSSFADE_MS = 320

function findTurnIndex(turns: PodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    const boundary = next ? (next.cueAtMs ?? next.startMs) : Number.POSITIVE_INFINITY
    if (currentMs < boundary) return i
  }
  return turns.length - 1
}

function findCaptionIndex(turns: PodcastTurn[], currentMs: number): number {
  if (!turns.length) return -1
  for (let i = 0; i < turns.length; i++) {
    const next = turns[i + 1]
    if (currentMs < (next ? next.startMs : Number.POSITIVE_INFINITY)) return i
  }
  return turns.length - 1
}

function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function mixHex(a: string, b: string, ratioA: number): string {
  const pa = a.replace('#', ''), pb = b.replace('#', '')
  const ch = (i: number) => Math.round(parseInt(pa.slice(i, i + 2), 16) * ratioA + parseInt(pb.slice(i, i + 2), 16) * (1 - ratioA))
  return `rgb(${ch(0)}, ${ch(2)}, ${ch(4)})`
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return []
  const chars = [...cleaned]
  const lines: string[] = []
  let line = ''
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    const candidate = line + ch
    if (ctx.measureText(candidate).width > maxWidth && line.length > 0) {
      // Avoid breaking right in the middle of an ASCII word when possible.
      if (/[A-Za-z0-9]/.test(ch) && /[A-Za-z0-9]/.test(line[line.length - 1] ?? '')) {
        const sp = line.lastIndexOf(' ')
        if (sp > line.length * 0.45) {
          lines.push(line.slice(0, sp).trimEnd())
          line = line.slice(sp + 1) + ch
          if (lines.length === maxLines - 1) {
            // Remaining text will be truncated cleanly on last line.
          }
          continue
        }
      }
      lines.push(line.trimEnd())
      line = ch === ' ' ? '' : ch
      if (lines.length === maxLines) break
    } else {
      line = candidate
    }
  }
  if (lines.length < maxLines && line.trim()) {
    lines.push(line.trimEnd())
  } else if (lines.length === maxLines && line.length > 0) {
    let last = lines[maxLines - 1]!
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
      last = [...last].slice(0, -1).join('')
    }
    lines[maxLines - 1] = `${last}…`
  }
  return lines
}

function drawTextLines(ctx: CanvasRenderingContext2D, lines: string[], x: number, y: number, lineHeight: number, align: CanvasTextAlign = 'left'): number {
  ctx.textAlign = align
  lines.forEach((line, idx) => ctx.fillText(line, x, y + idx * lineHeight))
  return lines.length * lineHeight
}

function drawCard(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  x: number,
  y: number,
  w: number,
  h: number,
  item: { heading: string; text: string },
  index: number,
  opts: {
    focused: boolean
    hasFocus: boolean
    dark?: boolean
    mode?: 'default' | 'numbered' | 'stats' | 'flow' | 'compare' | 'timeline'
    compareAlt?: boolean
  },
) {
  const { focused, hasFocus, dark = false, mode = 'default', compareAlt = false } = opts
  ctx.save()
  if (hasFocus && !focused) ctx.globalAlpha = 0.45

  // Background fill & border
  const bg = dark
    ? (focused ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.055)')
    : focused
      ? mixHex(p.accent, p.paperBg, 0.11)
      : mode === 'stats' || mode === 'flow' || (mode === 'compare' && !compareAlt)
        ? p.compareBg
        : mode === 'compare' && compareAlt
          ? mixHex(p.accent, p.paperBg, 0.09)
          : mode === 'numbered' || mode === 'timeline'
            ? (focused ? mixHex(p.accent, p.paperBg, 0.1) : 'rgba(0,0,0,0)')
            : mixHex(p.compareBg, p.paperBg, 0.38)

  roundRect(ctx, x, y, w, h, 10)
  if (bg !== 'rgba(0,0,0,0)') {
    ctx.fillStyle = bg
    ctx.fill()
  }
  if (mode !== 'numbered' && mode !== 'timeline' || focused) {
    ctx.strokeStyle = dark
      ? (focused ? p.heroTopline : 'rgba(255,255,255,0.14)')
      : focused
        ? mixHex(p.accent, p.itemBorder, 0.6)
        : mode === 'compare' && compareAlt
          ? mixHex(p.accent, p.itemBorder, 0.35)
          : p.itemBorder
    ctx.lineWidth = 1
    ctx.stroke()
  }

  // Top accent hairline for card varieties
  if (mode === 'default' || mode === 'stats' || mode === 'numbered' || dark) {
    ctx.fillStyle = dark
      ? (focused ? p.heroTopline : hexWithAlpha(p.heroTopline, 0.6))
      : focused
        ? p.accent
        : mode === 'stats' ? p.accent : mode === 'numbered' ? p.itemBorder : mixHex(p.accent, p.itemBorder, 0.8)
    ctx.fillRect(x + (mode === 'numbered' ? 4 : 0), y, w - (mode === 'numbered' ? 8 : 0), mode === 'stats' ? 3 : 2)
  }

  // Focus left bar
  if (focused && mode !== 'timeline') {
    ctx.fillStyle = dark ? p.heroTopline : p.accent
    ctx.fillRect(x, y + 4, 4, h - 8)
  } else if (mode === 'flow') {
    ctx.fillStyle = p.accent
    ctx.fillRect(x, y, 3, h)
  }

  const padX = mode === 'numbered' ? 14 : 22
  const innerW = w - padX * 2
  let cy = y + (mode === 'timeline' ? 28 : 22)
  ctx.textBaseline = 'top'

  if (mode === 'numbered') {
    ctx.font = `300 42px ${p.headingFont}`
    ctx.fillStyle = hexWithAlpha(p.accent, 0.85)
    ctx.fillText(String(index + 1).padStart(2, '0'), x + padX, cy - 6)
    cy += 48
  } else if (mode === 'flow') {
    ctx.beginPath()
    ctx.arc(x + padX + 12, cy + 12, 12, 0, Math.PI * 2)
    ctx.fillStyle = p.heroBg
    ctx.fill()
    ctx.font = `600 12px ${BODY_FONT}`
    ctx.fillStyle = p.heroText
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(index + 1).padStart(2, '0'), x + padX + 12, cy + 12.5)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    cy += 36
  } else if (mode !== 'stats') {
    ctx.font = `500 13px ${dark ? p.headingFont : BODY_FONT}`
    ctx.fillStyle = dark ? p.heroTopline : p.accent
    ctx.fillText(String(index + 1).padStart(2, '0'), x + padX, cy)
    cy += 24
  }

  // Heading
  const isShortStat = mode === 'stats' && [...item.heading.trim()].length <= 10
  const headFontSize = mode === 'stats' ? (isShortStat ? 38 : 24) : h < 120 ? 18 : 20
  ctx.font = `600 ${headFontSize}px ${mode === 'stats' ? p.headingFont : BODY_FONT}`
  ctx.fillStyle = dark ? p.heroText : mode === 'stats' ? p.accentStrong : p.text
  const headLines = wrapText(ctx, item.heading, innerW, 2)
  cy += drawTextLines(ctx, headLines, x + padX, cy, Math.round(headFontSize * 1.3)) + (mode === 'stats' ? 12 : 8)

  if (mode === 'stats') {
    ctx.fillStyle = p.itemBorder
    ctx.fillRect(x + padX, cy - 5, innerW, 1)
    cy += 8
  }

  // Body
  const bodyFontSize = h < 120 ? 14 : 15
  const bodyLH = Math.round(bodyFontSize * 1.56)
  const remainingH = Math.max(bodyLH, y + h - cy - 16)
  const maxBodyLines = Math.max(1, Math.min(5, Math.floor(remainingH / bodyLH)))
  ctx.font = `400 ${bodyFontSize}px ${BODY_FONT}`
  ctx.fillStyle = dark ? p.heroMuted : p.muted
  const bodyLines = wrapText(ctx, item.text, innerW, maxBodyLines)
  drawTextLines(ctx, bodyLines, x + padX, cy, bodyLH)

  ctx.restore()
}

function drawGridCards(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  items: ChapterSlide['items'],
  x: number,
  y: number,
  w: number,
  h: number,
  focusItem: number | null,
  opts: { dark?: boolean; mode?: 'default' | 'numbered' | 'stats' | 'compare' } = {},
) {
  const n = items.length
  const gap = 20
  const hasFocus = focusItem !== null
  if (n === 1) {
    drawCard(ctx, p, x, y, w, Math.min(h, 210), items[0]!, 0, { focused: focusItem === 0, hasFocus, ...opts })
    return
  }
  if (n === 2) {
    const cw = (w - gap) / 2
    const ch = Math.min(h, opts.mode === 'compare' ? 250 : 215)
    const cy = y + (opts.mode === 'compare' ? Math.max(0, (h - ch) / 2) : 0)
    drawCard(ctx, p, x, cy, cw, ch, items[0]!, 0, { focused: focusItem === 0, hasFocus, ...opts })
    drawCard(ctx, p, x + cw + gap, cy, cw, ch, items[1]!, 1, { focused: focusItem === 1, hasFocus, compareAlt: opts.mode === 'compare', ...opts })
    if (opts.mode === 'compare') {
      ctx.save()
      ctx.beginPath()
      ctx.arc(x + w / 2, cy + ch / 2, 20, 0, Math.PI * 2)
      ctx.fillStyle = p.paperBg
      ctx.fill()
      ctx.strokeStyle = p.accent
      ctx.lineWidth = 1.5
      ctx.stroke()
      ctx.font = `500 18px ${BODY_FONT}`
      ctx.fillStyle = p.accent
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('⇄', x + w / 2, cy + ch / 2 + 1)
      ctx.restore()
    }
    return
  }
  if (n === 3) {
    const cw = (w - gap * 2) / 3
    const ch = Math.min(h, 235)
    items.forEach((it, i) => {
      drawCard(ctx, p, x + i * (cw + gap), y, cw, ch, it, i, { focused: focusItem === i, hasFocus, ...opts })
    })
    return
  }
  const cw = (w - gap) / 2
  const ch = (h - gap) / 2
  items.slice(0, 4).forEach((it, i) => {
    const col = i % 2, row = Math.floor(i / 2)
    drawCard(ctx, p, x + col * (cw + gap), y + row * (ch + gap), cw, ch, it, i, { focused: focusItem === i, hasFocus, ...opts })
  })
}

function renderSlideLayer(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  slide: ChapterSlide,
  slideIndex: number,
  slideCount: number,
  focusItem: number | null,
  eyebrow: string,
) {
  // Stage matte
  ctx.fillStyle = p.stageBg
  ctx.fillRect(0, 0, WIDTH, SUBTITLE_Y)

  // Slide card with soft drop shadow
  ctx.save()
  ctx.shadowColor = 'rgba(20, 26, 22, 0.14)'
  ctx.shadowBlur = 24
  ctx.shadowOffsetY = 8
  roundRect(ctx, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H, 4)
  ctx.fillStyle = slide.layout === 'overview' ? p.heroBg : p.paperBg
  ctx.fill()
  ctx.restore()

  ctx.save()
  roundRect(ctx, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H, 4)
  ctx.clip()

  if (slide.layout === 'overview') {
    const g1 = ctx.createRadialGradient(SLIDE_X + SLIDE_W * 0.88, SLIDE_Y + SLIDE_H * 0.14, 20, SLIDE_X + SLIDE_W * 0.88, SLIDE_Y + SLIDE_H * 0.14, 540)
    g1.addColorStop(0, hexWithAlpha(p.heroTopline, 0.18))
    g1.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = g1
    ctx.fillRect(SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H)
  }

  // Top accent rule
  const ruleColor = slide.layout === 'overview' ? p.heroTopline : p.accent
  const topGrad = ctx.createLinearGradient(SLIDE_X, SLIDE_Y, SLIDE_X + SLIDE_W, SLIDE_Y)
  topGrad.addColorStop(0, ruleColor)
  topGrad.addColorStop(1, hexWithAlpha(ruleColor, 0.25))
  ctx.fillStyle = topGrad
  ctx.fillRect(SLIDE_X, SLIDE_Y, SLIDE_W, slide.layout === 'overview' ? 4 : 3)

  // Card border
  roundRect(ctx, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H, 4)
  ctx.strokeStyle = slide.layout === 'overview' ? p.heroBg : p.paperBorder
  ctx.lineWidth = 1
  ctx.stroke()

  const padX = 52
  const innerX = SLIDE_X + padX
  const innerW = SLIDE_W - padX * 2

  // Topline
  ctx.textBaseline = 'top'
  ctx.font = `500 12px ${BODY_FONT}`
  ctx.fillStyle = slide.layout === 'overview' ? p.heroTopline : p.muted
  ctx.textAlign = 'left'
  ctx.fillText(eyebrow, innerX, SLIDE_Y + 30)
  ctx.textAlign = 'right'
  ctx.fillText(`${String(slideIndex + 1).padStart(2, '0')} / ${String(slideCount).padStart(2, '0')}`, innerX + innerW, SLIDE_Y + 30)
  ctx.textAlign = 'left'

  const contentTop = SLIDE_Y + 64
  const contentBottom = SLIDE_Y + SLIDE_H - 42
  const contentH = contentBottom - contentTop
  const hasFocus = focusItem !== null

  if (slide.layout === 'spread') {
    const leftW = Math.round(innerW * 0.39)
    const rightX = innerX + leftW + 44
    const rightW = innerW - leftW - 44

    ctx.fillStyle = p.accent
    ctx.fillRect(innerX, contentTop + 56, 38, 2)
    ctx.font = `500 38px ${p.headingFont}`
    ctx.fillStyle = p.text
    const tLines = wrapText(ctx, slide.title, leftW - 12, 3)
    const th = drawTextLines(ctx, tLines, innerX, contentTop + 78, 50)
    ctx.font = `400 17px ${BODY_FONT}`
    ctx.fillStyle = p.muted
    drawTextLines(ctx, wrapText(ctx, slide.takeaway, leftW - 12, 4), innerX, contentTop + 94 + th, 28)

    ctx.fillStyle = p.itemBorder
    ctx.fillRect(innerX + leftW + 18, contentTop + 16, 1, contentH - 24)

    const n = slide.items.length
    const gap = 14
    const ch = Math.min(130, (contentH - gap * Math.max(0, n - 1)) / Math.max(1, n))
    const startY = contentTop + Math.max(0, (contentH - (ch * n + gap * (n - 1))) / 2)
    slide.items.forEach((it, i) => {
      drawCard(ctx, p, rightX, startY + i * (ch + gap), rightW, ch, it, i, { focused: focusItem === i, hasFocus })
    })
  } else if (slide.layout === 'quote') {
    const leftW = Math.round(innerW * 0.44)
    const rightX = innerX + leftW + 32
    const rightW = innerW - leftW - 32
    const py = contentTop + 8
    const ph = contentH - 16

    roundRect(ctx, innerX, py, leftW, ph, 12)
    ctx.fillStyle = p.heroBg
    ctx.fill()
    ctx.font = `400 92px Georgia, serif`
    ctx.fillStyle = hexWithAlpha(p.heroTopline, 0.42)
    ctx.fillText('“', innerX + 34, py + 12)
    ctx.font = `400 24px ${p.headingFont}`
    ctx.fillStyle = p.heroText
    const qLines = wrapText(ctx, slide.takeaway, leftW - 68, 5)
    const qh = drawTextLines(ctx, qLines, innerX + 34, py + 106, 38)
    ctx.fillStyle = p.heroTopline
    ctx.fillRect(innerX + 34, Math.min(py + ph - 72, py + 124 + qh), 36, 2)
    ctx.font = `500 17px ${p.headingFont}`
    ctx.fillStyle = p.heroTopline
    drawTextLines(ctx, wrapText(ctx, slide.title, leftW - 68, 2), innerX + 34, Math.min(py + ph - 54, py + 142 + qh), 24)

    const n = slide.items.length
    const gap = 14
    const ch = Math.min(130, (ph - gap * Math.max(0, n - 1)) / Math.max(1, n))
    const startY = py + Math.max(0, (ph - (ch * n + gap * (n - 1))) / 2)
    slide.items.forEach((it, i) => {
      drawCard(ctx, p, rightX, startY + i * (ch + gap), rightW, ch, it, i, { focused: focusItem === i, hasFocus })
    })
  } else if (slide.layout === 'hub') {
    const n = slide.items.length
    const gap = 20
    if (n === 3 || n === 1) {
      const centerH = 152
      roundRect(ctx, innerX, contentTop + 8, innerW, centerH, 14)
      ctx.fillStyle = p.heroBg
      ctx.fill()
      ctx.strokeStyle = hexWithAlpha(p.heroTopline, 0.4)
      ctx.stroke()
      ctx.font = `500 32px ${p.headingFont}`
      ctx.fillStyle = p.heroText
      ctx.textAlign = 'center'
      ctx.fillText(wrapText(ctx, slide.title, innerW - 100, 1)[0] ?? '', innerX + innerW / 2, contentTop + 34)
      ctx.font = `400 16px ${BODY_FONT}`
      ctx.fillStyle = p.heroMuted
      drawTextLines(ctx, wrapText(ctx, slide.takeaway, innerW - 160, 2), innerX + innerW / 2, contentTop + 84, 24, 'center')
      ctx.textAlign = 'left'
      drawGridCards(ctx, p, slide.items, innerX, contentTop + centerH + 34, innerW, contentH - centerH - 42, focusItem)
    } else {
      const colW = (innerW - gap * 2) / 3
      const cx = innerX + colW + gap
      roundRect(ctx, cx, contentTop + 14, colW, contentH - 28, 14)
      ctx.fillStyle = p.heroBg
      ctx.fill()
      ctx.strokeStyle = hexWithAlpha(p.heroTopline, 0.4)
      ctx.stroke()
      ctx.textAlign = 'center'
      ctx.font = `500 28px ${p.headingFont}`
      ctx.fillStyle = p.heroText
      const th = drawTextLines(ctx, wrapText(ctx, slide.title, colW - 52, 3), cx + colW / 2, contentTop + 94, 38, 'center')
      ctx.font = `400 15px ${BODY_FONT}`
      ctx.fillStyle = p.heroMuted
      drawTextLines(ctx, wrapText(ctx, slide.takeaway, colW - 56, 4), cx + colW / 2, contentTop + 114 + th, 24, 'center')
      ctx.textAlign = 'left'

      if (n === 2) {
        drawCard(ctx, p, innerX, contentTop + 76, colW, 240, slide.items[0]!, 0, { focused: focusItem === 0, hasFocus })
        drawCard(ctx, p, innerX + (colW + gap) * 2, contentTop + 76, colW, 240, slide.items[1]!, 1, { focused: focusItem === 1, hasFocus })
      } else {
        const rh = (contentH - 28 - gap) / 2
        const coords: [number, number][] = [
          [innerX, contentTop + 14],
          [innerX + (colW + gap) * 2, contentTop + 14],
          [innerX, contentTop + 14 + rh + gap],
          [innerX + (colW + gap) * 2, contentTop + 14 + rh + gap],
        ]
        slide.items.slice(0, 4).forEach((it, i) => {
          const [sx, sy] = coords[i]!
          drawCard(ctx, p, sx, sy, colW, rh, it, i, { focused: focusItem === i, hasFocus })
        })
      }
    }
  } else {
    // Standard top-title layouts: overview, points, numbered, stats, timeline, flow, comparison
    const isHero = slide.layout === 'overview'
    ctx.font = `500 ${isHero ? 42 : 36}px ${p.headingFont}`
    ctx.fillStyle = isHero ? p.heroText : p.text
    const titleLines = wrapText(ctx, slide.title, innerW, 2)
    let cy = contentTop + drawTextLines(ctx, titleLines, innerX, contentTop, isHero ? 54 : 46) + 12

    ctx.font = `400 18px ${BODY_FONT}`
    ctx.fillStyle = isHero ? p.heroMuted : p.muted
    const takeLines = wrapText(ctx, slide.takeaway, innerW - 60, 2)
    cy += drawTextLines(ctx, takeLines, innerX, cy, 28) + 22

    const gridH = Math.max(150, contentBottom - cy)
    if (slide.layout === 'timeline') {
      const n = slide.items.length
      const gap = 22
      const cw = (innerW - gap * Math.max(0, n - 1)) / Math.max(1, n)
      const trackY = cy + 20
      if (n > 1) {
        ctx.fillStyle = p.timelineLine
        ctx.fillRect(innerX + 16, trackY, innerW - 32, 2)
      }
      slide.items.forEach((it, i) => {
        const ix = innerX + i * (cw + gap)
        ctx.beginPath()
        ctx.arc(ix + 16, trackY + 1, 7, 0, Math.PI * 2)
        ctx.fillStyle = p.timelineDot
        ctx.fill()
        ctx.strokeStyle = p.paperBg
        ctx.lineWidth = 3
        ctx.stroke()
        drawCard(ctx, p, ix, cy + 28, cw, Math.min(gridH - 30, 220), it, i, { focused: focusItem === i, hasFocus, mode: 'timeline' })
      })
    } else if (slide.layout === 'flow') {
      const n = slide.items.length
      const arrowW = 30
      const cw = (innerW - arrowW * Math.max(0, n - 1)) / Math.max(1, n)
      const ch = Math.min(gridH, 230)
      const fy = cy + Math.max(0, (gridH - ch) / 2 - 8)
      slide.items.forEach((it, i) => {
        const ix = innerX + i * (cw + arrowW)
        drawCard(ctx, p, ix, fy, cw, ch, it, i, { focused: focusItem === i, hasFocus, mode: 'flow' })
        if (i < n - 1) {
          ctx.save()
          ctx.strokeStyle = hexWithAlpha(p.accent, hasFocus ? 0.35 : 0.78)
          ctx.lineWidth = 2
          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'
          const ax = ix + cw + 7
          const ay = fy + ch / 2
          ctx.beginPath()
          ctx.moveTo(ax, ay)
          ctx.lineTo(ax + 16, ay)
          ctx.moveTo(ax + 11, ay - 5)
          ctx.lineTo(ax + 16, ay)
          ctx.lineTo(ax + 11, ay + 5)
          ctx.stroke()
          ctx.restore()
        }
      })
    } else {
      const mode = slide.layout === 'numbered'
        ? 'numbered'
        : slide.layout === 'stats'
          ? 'stats'
          : slide.layout === 'comparison'
            ? 'compare'
            : 'default'
      drawGridCards(ctx, p, slide.items, innerX, cy, innerW, gridH, focusItem, { dark: isHero, mode })
    }
  }

  // Imprint
  ctx.textBaseline = 'bottom'
  ctx.textAlign = 'left'
  ctx.font = `500 9px ${BODY_FONT}`
  ctx.fillStyle = slide.layout === 'overview' ? hexWithAlpha(p.heroTopline, 0.75) : hexWithAlpha(p.muted, 0.6)
  ctx.fillText('INFINITE READER', innerX, SLIDE_Y + SLIDE_H - 18)

  ctx.restore()
}

function renderSubtitleBar(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  turn: PodcastTurn | undefined,
  currentMs: number,
  durationMs: number,
  slideMarkers: number[],
) {
  const barH = HEIGHT - SUBTITLE_Y // 132px
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(0, SUBTITLE_Y, WIDTH, barH)

  // Hairline top border + progress track
  ctx.fillStyle = p.hair
  ctx.fillRect(0, SUBTITLE_Y, WIDTH, 4)
  const pct = durationMs > 0 ? Math.min(1, Math.max(0, currentMs / durationMs)) : 0
  ctx.fillStyle = p.accentStrong
  ctx.fillRect(0, SUBTITLE_Y, WIDTH * pct, 4)
  // Slide marker ticks
  ctx.fillStyle = hexWithAlpha(p.paperBg, 0.85)
  for (const mPct of slideMarkers) {
    ctx.fillRect(Math.round(WIDTH * mPct) - 1, SUBTITLE_Y, 2, 4)
  }

  if (turn) {
    // Speaker pill
    const pillX = 48
    const pillY = SUBTITLE_Y + 26
    const pillColor = turn.speaker === 'host' ? '#3f763d' : p.accent
    ctx.font = `600 14px ${BODY_FONT}`
    const pillTextW = ctx.measureText(turn.speakerName).width
    const pillW = Math.max(58, pillTextW + 24)
    roundRect(ctx, pillX, pillY, pillW, 28, 14)
    ctx.fillStyle = hexWithAlpha(pillColor, 0.14)
    ctx.fill()
    ctx.strokeStyle = hexWithAlpha(pillColor, 0.4)
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = pillColor
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(turn.speakerName, pillX + pillW / 2, pillY + 14.5)

    // Clock top-right
    ctx.textAlign = 'right'
    ctx.font = `500 13px ${BODY_FONT}`
    ctx.fillStyle = p.muted
    ctx.fillText(`${formatClock(currentMs)} / ${formatClock(durationMs)}`, WIDTH - 48, pillY + 14.5)

    // Subtitle lines
    const subX = pillX + pillW + 20
    const subW = WIDTH - subX - 150
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.font = `400 18px ${BODY_FONT}`
    ctx.fillStyle = p.text
    const lines = wrapText(ctx, turn.text, subW, 3)
    const lh = 27
    const startY = SUBTITLE_Y + (lines.length === 1 ? 28 : lines.length === 2 ? 23 : 18)
    drawTextLines(ctx, lines, subX, startY, lh)
  }
}

async function pickEncoderConfigs(): Promise<{
  format: 'mp4' | 'webm'
  contentType: 'video/mp4' | 'video/webm'
  videoConfig: VideoEncoderConfig
  audioConfig: AudioEncoderConfig
  muxVideoCodec: 'avc' | 'vp9' | 'vp8'
  muxAudioCodec: 'aac' | 'opus'
} | null> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') return null

  // 1. Prefer universally compatible MP4 (H.264 + AAC).
  for (const vc of ['avc1.4d0028', 'avc1.420028', 'avc1.42001f']) {
    const vConf: VideoEncoderConfig = {
      codec: vc, width: WIDTH, height: HEIGHT, bitrate: 1_200_000, framerate: FPS,
      avc: { format: 'avc' },
    }
    try {
      const vSup = await VideoEncoder.isConfigSupported(vConf)
      if (!vSup.supported) continue
      for (const sr of [48000, 44100]) {
        for (const ch of [1, 2]) {
          const aConf: AudioEncoderConfig = { codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: ch, bitrate: 96_000 }
          const aSup = await AudioEncoder.isConfigSupported(aConf)
          if (aSup.supported) {
            return { format: 'mp4', contentType: 'video/mp4', videoConfig: vSup.config ?? vConf, audioConfig: aSup.config ?? aConf, muxVideoCodec: 'avc', muxAudioCodec: 'aac' }
          }
        }
      }
    } catch { /* try next codec */ }
  }

  // 2. Fallback to WebM (VP9/VP8 + Opus) when AAC encoding is unavailable (e.g. Linux Chrome / Firefox).
  for (const [vc, muxV] of [['vp09.00.10.08', 'vp9'], ['vp8', 'vp8']] as const) {
    const vConf: VideoEncoderConfig = { codec: vc, width: WIDTH, height: HEIGHT, bitrate: 1_200_000, framerate: FPS }
    try {
      const vSup = await VideoEncoder.isConfigSupported(vConf)
      if (!vSup.supported) continue
      for (const ch of [1, 2]) {
        const aConf: AudioEncoderConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, bitrate: 96_000 }
        const aSup = await AudioEncoder.isConfigSupported(aConf)
        if (aSup.supported) {
          return { format: 'webm', contentType: 'video/webm', videoConfig: vSup.config ?? vConf, audioConfig: aSup.config ?? aConf, muxVideoCodec: muxV, muxAudioCodec: 'opus' }
        }
      }
    } catch { /* try next codec */ }
  }

  return null
}

async function decodeAndResampleAudio(audioUrl: string, targetRate: number, targetChannels: number, signal?: AbortSignal): Promise<AudioBuffer> {
  const res = await fetch(audioUrl, { credentials: 'include', signal })
  if (!res.ok) throw new Error('podcast_audio_fetch_failed')
  const raw = await res.arrayBuffer()
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AudioCtx()
  let decoded: AudioBuffer
  try {
    decoded = await ctx.decodeAudioData(raw)
  } finally {
    await ctx.close().catch(() => undefined)
  }
  if (decoded.sampleRate === targetRate && decoded.numberOfChannels === targetChannels) return decoded
  const length = Math.ceil(decoded.duration * targetRate)
  const offline = new OfflineAudioContext(targetChannels, Math.max(1, length), targetRate)
  const src = offline.createBufferSource()
  src.buffer = decoded
  src.connect(offline.destination)
  src.start()
  return offline.startRendering()
}

export async function exportPodcastVideo(opts: {
  bookId: string
  target: string
  podcast: PodcastResult
  deck: SlidesResult
  eyebrow?: string
  signal?: AbortSignal
  onProgress?: (p: RecordingProgress) => void
}): Promise<RecordedVideo> {
  const { bookId, target, podcast, deck, eyebrow = 'CHAPTER BRIEF', signal, onProgress } = opts
  const picked = await pickEncoderConfigs()
  if (!picked) throw new Error('video_export_unsupported')

  onProgress?.({ phase: 'audio', pct: 2 })
  await document.fonts?.ready.catch(() => undefined)
  const audioBuffer = await decodeAndResampleAudio(
    podcast.audioUrl,
    picked.audioConfig.sampleRate,
    picked.audioConfig.numberOfChannels,
    signal,
  )
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const theme: SlideTheme = deck.theme ?? 'editorial'
  const palette = PALETTES[theme] ?? PALETTES.editorial
  const durationMs = Math.max(podcast.durationMs, Math.round(audioBuffer.duration * 1000))
  const turns = podcast.turns
  const slides = deck.slides
  const slideMarkers: number[] = []
  const seenSlides = new Set<number>()
  for (const turn of turns) {
    if (turn.slideIndex > 0 && !seenSlides.has(turn.slideIndex)) {
      seenSlides.add(turn.slideIndex)
      slideMarkers.push(Math.min(0.99, Math.max(0.01, (turn.cueAtMs ?? turn.startMs) / durationMs)))
    }
  }

  let finishMux: () => ArrayBuffer
  let addVideoChunk: (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => void
  let addAudioChunk: (chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => void

  if (picked.format === 'mp4') {
    const { ArrayBufferTarget, Muxer } = await import('mp4-muxer')
    const targetBuf = new ArrayBufferTarget()
    const muxer = new Muxer({
      target: targetBuf,
      fastStart: 'in-memory',
      video: { codec: 'avc', width: WIDTH, height: HEIGHT },
      audio: { codec: 'aac', sampleRate: picked.audioConfig.sampleRate, numberOfChannels: picked.audioConfig.numberOfChannels },
    })
    addVideoChunk = (chunk, meta) => muxer.addVideoChunk(chunk, meta)
    addAudioChunk = (chunk, meta) => muxer.addAudioChunk(chunk, meta)
    finishMux = () => { muxer.finalize(); return targetBuf.buffer }
  } else {
    const { ArrayBufferTarget, Muxer } = await import('webm-muxer')
    const targetBuf = new ArrayBufferTarget()
    const muxer = new Muxer({
      target: targetBuf,
      video: { codec: picked.muxVideoCodec === 'vp9' ? 'V_VP9' : 'V_VP8', width: WIDTH, height: HEIGHT },
      audio: { codec: 'A_OPUS', sampleRate: picked.audioConfig.sampleRate, numberOfChannels: picked.audioConfig.numberOfChannels },
    })
    addVideoChunk = (chunk, meta) => muxer.addVideoChunk(chunk, meta)
    addAudioChunk = (chunk, meta) => muxer.addAudioChunk(chunk, meta)
    finishMux = () => { muxer.finalize(); return targetBuf.buffer }
  }

  let encodeError: Error | null = null
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => addVideoChunk(chunk, meta),
    error: (err) => { encodeError = err },
  })
  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => addAudioChunk(chunk, meta),
    error: (err) => { encodeError = err },
  })

  try {
    videoEncoder.configure(picked.videoConfig)
    audioEncoder.configure(picked.audioConfig)

    // 1. Encode full audio stream cleanly (takes ~0.3–1s offline).
    const sampleRate = audioBuffer.sampleRate
    const channels = audioBuffer.numberOfChannels
    const totalSamples = audioBuffer.length
    const chunkSize = 1024
    const planar = new Float32Array(chunkSize * channels)
    for (let offset = 0; offset < totalSamples; offset += chunkSize) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (encodeError) throw encodeError
      const frames = Math.min(chunkSize, totalSamples - offset)
      const data = frames === chunkSize ? planar : new Float32Array(frames * channels)
      for (let ch = 0; ch < channels; ch++) {
        data.set(audioBuffer.getChannelData(ch).subarray(offset, offset + frames), ch * frames)
      }
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels: channels,
        timestamp: Math.round((offset / sampleRate) * 1_000_000),
        data,
      })
      audioEncoder.encode(audioData)
      audioData.close()
      if (audioEncoder.encodeQueueSize > 24) {
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    await audioEncoder.flush()
    onProgress?.({ phase: 'render', pct: 8 })

    // 2. Render & encode video frames with cached slide layers for massive speedups.
    const makeCanvas = () => {
      const c = document.createElement('canvas')
      c.width = WIDTH
      c.height = HEIGHT
      return c
    }
    const currCanvas = makeCanvas()
    const prevCanvas = makeCanvas()
    const frameCanvas = makeCanvas()
    const currCtx = currCanvas.getContext('2d')!
    const prevCtx = prevCanvas.getContext('2d')!
    const frameCtx = frameCanvas.getContext('2d')!

    const totalFrames = Math.max(1, Math.ceil((durationMs / 1000) * FPS))
    const frameDurationUs = Math.round(1_000_000 / FPS)
    let cachedSlideKey = ''
    let lastSlideIdx = -1
    let fadeStartMs = -CROSSFADE_MS * 2

    for (let f = 0; f < totalFrames; f++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (encodeError) throw encodeError
      const currentMs = (f / FPS) * 1000
      const cueIdx = findTurnIndex(turns, currentMs)
      const capIdx = findCaptionIndex(turns, currentMs)
      const cueTurn = cueIdx >= 0 ? turns[cueIdx] : undefined
      const capTurn = capIdx >= 0 ? turns[capIdx] : undefined
      const slideIdx = Math.min(Math.max(0, cueTurn?.slideIndex ?? 0), slides.length - 1)
      const slide = slides[slideIdx]!
      const focusItem = typeof capTurn?.focusItem === 'number' && capTurn.slideIndex === slideIdx ? capTurn.focusItem : null
      const slideKey = `${slideIdx}:${focusItem ?? 'none'}`

      if (slideKey !== cachedSlideKey) {
        if (lastSlideIdx !== -1 && slideIdx !== lastSlideIdx) {
          prevCtx.drawImage(currCanvas, 0, 0)
          fadeStartMs = currentMs
        }
        renderSlideLayer(currCtx, palette, slide, slideIdx, slides.length, focusItem, eyebrow)
        cachedSlideKey = slideKey
        lastSlideIdx = slideIdx
      }

      const fadeProgress = Math.min(1, (currentMs - fadeStartMs) / CROSSFADE_MS)
      if (fadeProgress < 1) {
        frameCtx.globalAlpha = 1
        frameCtx.drawImage(prevCanvas, 0, 0, WIDTH, SUBTITLE_Y, 0, 0, WIDTH, SUBTITLE_Y)
        frameCtx.globalAlpha = fadeProgress
        frameCtx.drawImage(currCanvas, 0, 0, WIDTH, SUBTITLE_Y, 0, 0, WIDTH, SUBTITLE_Y)
        frameCtx.globalAlpha = 1
      } else {
        frameCtx.drawImage(currCanvas, 0, 0, WIDTH, SUBTITLE_Y, 0, 0, WIDTH, SUBTITLE_Y)
      }
      renderSubtitleBar(frameCtx, palette, capTurn, currentMs, durationMs, slideMarkers)

      const frame = new VideoFrame(frameCanvas, {
        timestamp: f * frameDurationUs,
        duration: frameDurationUs,
      })
      videoEncoder.encode(frame, { keyFrame: f % (FPS * 2) === 0 })
      frame.close()

      while (videoEncoder.encodeQueueSize > 8) {
        await new Promise((r) => setTimeout(r, 0))
      }
      if (f % 18 === 0 || f === totalFrames - 1) {
        onProgress?.({ phase: 'render', pct: 8 + Math.round(((f + 1) / totalFrames) * 82) })
        await new Promise((r) => setTimeout(r, 0))
      }
    }

    await videoEncoder.flush()
  } finally {
    if (videoEncoder.state !== 'closed') videoEncoder.close()
    if (audioEncoder.state !== 'closed') audioEncoder.close()
  }

  const buffer = finishMux()
  const blob = new Blob([buffer], { type: picked.contentType })

  // 3. Auto-save the rendered video to R2; fall back cleanly to local download if upload fails.
  onProgress?.({ phase: 'upload', pct: 94 })
  let savedVideoUrl: string | undefined
  let uploadFailed = false
  try {
    const uploadUrl = `/api/books/${encodeURIComponent(bookId)}/podcast/video?target=${encodeURIComponent(target)}&op=${encodeURIComponent(podcast.operationId)}`
    const upRes = await fetch(uploadUrl, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': picked.contentType },
      body: blob,
      signal,
    })
    if (!upRes.ok) throw new Error(`upload_http_${upRes.status}`)
    const saved = (await upRes.json()) as { videoUrl?: string }
    savedVideoUrl = saved.videoUrl
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err
    uploadFailed = true
  }
  onProgress?.({ phase: 'upload', pct: 100 })

  return {
    blob,
    contentType: picked.contentType,
    ext: picked.format,
    sizeBytes: blob.size,
    savedVideoUrl,
    uploadFailed,
  }
}
