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
  uploadError?: string
}

export interface VideoFrameLabels {
  chapterTitle: string
  headerBrand: string
  eyebrow: string
  podcastBadge: string
  castLabel: string
  disclaimer: string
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

const BODY_FONT = `'Inter Variable', 'PingFang SC', 'Noto Sans SC Variable', 'Noto Sans SC', 'Microsoft YaHei', sans-serif`
const SERIF_FONT = `'Songti SC', 'Noto Serif SC Variable', 'Noto Serif SC', Georgia, serif`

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

// Logical 16:9 layout matching SlidesDialog + PodcastPlayer + slides.css proportions.
const VIEW_W = 1440
const VIEW_H = 810
const HEADER_H = 54
const FOOTER_H = 34
const BAR_H = 56
const TRANSCRIPT_H = 160
const WORKSPACE_Y = HEADER_H                                          // 54
const WORKSPACE_H = VIEW_H - HEADER_H - TRANSCRIPT_H - BAR_H - FOOTER_H // 506
const TRANSCRIPT_Y = WORKSPACE_Y + WORKSPACE_H                        // 560
const BAR_Y = TRANSCRIPT_Y + TRANSCRIPT_H                             // 720
const FOOTER_Y = BAR_Y + BAR_H                                        // 776
const OUTLINE_W = 210
const STAGE_X = OUTLINE_W
const STAGE_W = VIEW_W - OUTLINE_W                               // 1230
const STAGE_PAD_X = 20
const STAGE_PAD_Y = 14
const SLIDE_MAX_W = STAGE_W - STAGE_PAD_X * 2                    // 1190
const SLIDE_MAX_H = WORKSPACE_H - STAGE_PAD_Y * 2                // 454
const SLIDE_H = Math.min(SLIDE_MAX_H, (SLIDE_MAX_W * 9) / 16)    // 454
const SLIDE_W = (SLIDE_H * 16) / 9                               // 807.11
const SLIDE_X = STAGE_X + (STAGE_W - SLIDE_W) / 2                // ~421.44
const SLIDE_Y = WORKSPACE_Y + (WORKSPACE_H - SLIDE_H) / 2        // 72

// Internal slide coordinate space: 10px === 1cqw in slides.css.
const SLIDE_LOGICAL_W = 1000
const SLIDE_LOGICAL_H = 562.5

const FPS = 12
const CROSSFADE_MS = 320
const SCROLL_EASE_MS = 280
const SPEAKER_HOST_COLOR = '#3f763d'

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

function easeOutCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t))
  return 1 - (1 - c) ** 3
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function mixHex(a: string, b: string, ratioA: number): string {
  const pa = a.replace('#', '')
  const pb = b.replace('#', '')
  const ch = (i: number) => Math.round(
    parseInt(pa.slice(i, i + 2), 16) * ratioA + parseInt(pb.slice(i, i + 2), 16) * (1 - ratioA),
  )
  return `rgb(${ch(0)}, ${ch(2)}, ${ch(4)})`
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  if (rr <= 0) {
    ctx.rect(x, y, w, h)
    return
  }
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function drawTrackedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  spacing: number,
  align: 'left' | 'right' | 'center' = 'left',
) {
  if (spacing <= 0 || !text) {
    ctx.textAlign = align
    ctx.fillText(text, x, y)
    return
  }
  const chars = [...text]
  const widths = chars.map((ch) => ctx.measureText(ch).width)
  const total = widths.reduce((sum, w) => sum + w, 0) + spacing * Math.max(0, chars.length - 1)
  let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x
  ctx.textAlign = 'left'
  for (let i = 0; i < chars.length; i++) {
    ctx.fillText(chars[i]!, cx, y)
    cx += widths[i]! + spacing
  }
}

function truncateSingleLine(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || ctx.measureText(cleaned).width <= maxWidth) return cleaned
  const chars = [...cleaned]
  while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > maxWidth) {
    chars.pop()
  }
  return `${chars.join('')}…`
}

const NO_LINE_START_RE = /^[，。、；：！？）》】」』”’,.!?;:)\]}]/

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned || maxLines <= 0) return []
  const chars = [...cleaned]
  const lines: string[] = []
  let line = ''
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    const candidate = line + ch
    if (ctx.measureText(candidate).width > maxWidth && line.length > 0) {
      // Keep closing CJK/ASCII punctuation attached instead of orphaning it on a new line.
      if (NO_LINE_START_RE.test(ch)) {
        const lineChars = [...line]
        const prev = lineChars[lineChars.length - 1]
        if (prev && ctx.measureText(candidate).width <= maxWidth + ctx.measureText(ch).width * 0.6) {
          line = candidate
          continue
        }
        if (lineChars.length >= 2 && lines.length < maxLines - 1) {
          lineChars.pop()
          lines.push(lineChars.join('').trimEnd())
          line = prev! + ch
          continue
        }
        // Last line: attach or truncate cleanly with ellipsis.
        let last = line
        while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
          last = [...last].slice(0, -1).join('')
        }
        lines.push(`${last}…`)
        return lines
      }
      if (/[A-Za-z0-9]/.test(ch) && /[A-Za-z0-9]/.test(line[line.length - 1] ?? '')) {
        const sp = line.lastIndexOf(' ')
        if (sp > line.length * 0.45) {
          lines.push(line.slice(0, sp).trimEnd())
          line = line.slice(sp + 1) + ch
          if (lines.length === maxLines) {
            line = candidate
            break
          }
          continue
        }
      }
      lines.push(line.trimEnd())
      line = ch === ' ' ? '' : ch
      if (lines.length === maxLines) {
        if (line.length > 0) {
          let last = lines[maxLines - 1]!
          while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
            last = [...last].slice(0, -1).join('')
          }
          lines[maxLines - 1] = `${last}…`
        }
        return lines
      }
    } else {
      line = candidate
    }
  }
  if (lines.length < maxLines && line.trim()) {
    lines.push(line.trimEnd())
  }
  return lines
}

function drawTextLines(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  x: number,
  y: number,
  lineHeight: number,
  align: CanvasTextAlign = 'left',
): number {
  ctx.textAlign = align
  lines.forEach((line, idx) => ctx.fillText(line, x, y + idx * lineHeight))
  return lines.length * lineHeight
}

type CardVariant =
  | 'overview'
  | 'points'
  | 'spread'
  | 'quote'
  | 'numbered'
  | 'stats'
  | 'timeline'
  | 'flow'
  | 'comparison'
  | 'hub'

interface CardDrawOpts {
  focused: boolean
  hasFocus: boolean
  variant: CardVariant
  isLast?: boolean
  compareAlt?: boolean
}

function measureCardHeight(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  w: number,
  item: { heading: string; text: string },
  variant: 'spread' | 'quote',
): number {
  const padX = variant === 'spread' ? 13 : 16
  const padY = variant === 'spread' ? 12.5 : 14.5
  const numColW = 19
  const gap = 11
  const bodyW = Math.max(40, w - padX * 2 - numColW - gap)
  ctx.font = `600 16px ${BODY_FONT}`
  const headLines = wrapText(ctx, item.heading, bodyW, 2)
  const headH = Math.max(1, headLines.length) * 22
  ctx.font = `400 12.5px ${BODY_FONT}`
  const bodyLines = wrapText(ctx, item.text, bodyW, 4)
  const bodyH = Math.max(1, bodyLines.length) * 19.75
  void p
  return Math.max(66, padY * 2 + headH + 4.5 + bodyH)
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
  opts: CardDrawOpts,
) {
  const { focused, hasFocus, variant, isLast = false, compareAlt = false } = opts
  const numLabel = String(index + 1).padStart(2, '0')
  ctx.save()
  if (hasFocus && !focused) ctx.globalAlpha = 0.46

  const radius = variant === 'spread' ? 8 : 10
  const isDark = variant === 'overview'
  const isInlineNum = variant === 'spread' || variant === 'quote'

  // Background fill & borders faithful to slides.css.
  if (variant === 'spread') {
    if (focused) {
      ctx.save()
      roundRect(ctx, x, y, w, h, radius)
      ctx.fillStyle = mixHex(p.accent, p.paperBg, 0.1)
      ctx.fill()
      ctx.clip()
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y, 3, h)
      ctx.restore()
    } else if (!isLast) {
      ctx.fillStyle = p.itemBorder
      ctx.fillRect(x, y + h - 1, w, 1)
    }
  } else if (variant === 'numbered') {
    ctx.save()
    roundRect(ctx, x, y, w, h, radius)
    if (focused) {
      ctx.fillStyle = mixHex(p.accent, p.paperBg, 0.1)
      ctx.fill()
    }
    ctx.clip()
    ctx.fillStyle = focused ? p.accent : p.itemBorder
    ctx.fillRect(x, y, w, focused ? 2 : 1)
    if (focused) {
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y, 3, h)
    }
    ctx.restore()
  } else if (variant === 'timeline') {
    if (focused) {
      ctx.save()
      roundRect(ctx, x, y, w, h, radius)
      ctx.fillStyle = mixHex(p.accent, p.paperBg, 0.09)
      ctx.fill()
      ctx.save()
      ctx.clip()
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y + h - 3, w, 3)
      ctx.restore()
      ctx.strokeStyle = mixHex(p.accent, p.itemBorder, 0.45)
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.restore()
    }
  } else {
    const fill = isDark
      ? (focused ? 'rgba(255, 255, 255, 0.102)' : 'rgba(255, 255, 255, 0.047)')
      : focused
        ? mixHex(p.accent, p.paperBg, variant === 'stats' ? 0.12 : 0.11)
        : variant === 'stats' || variant === 'flow' || (variant === 'comparison' && !compareAlt)
          ? p.compareBg
          : variant === 'comparison' && compareAlt
            ? mixHex(p.accent, p.paperBg, 0.09)
            : mixHex(p.compareBg, p.paperBg, 0.38)

    const borderColor = isDark
      ? (focused ? p.heroTopline : 'rgba(255, 255, 255, 0.11)')
      : focused
        ? mixHex(p.accent, p.itemBorder, 0.55)
        : variant === 'comparison' && compareAlt
          ? mixHex(p.accent, p.itemBorder, 0.32)
          : p.itemBorder

    ctx.save()
    roundRect(ctx, x, y, w, h, radius)
    ctx.fillStyle = fill
    ctx.fill()
    ctx.save()
    ctx.clip()

    if (variant === 'overview') {
      ctx.fillStyle = focused ? p.heroTopline : hexWithAlpha(p.heroTopline, 0.62)
      ctx.fillRect(x, y, w, 2)
    } else if (variant === 'points') {
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y, w, 2)
    } else if (variant === 'stats') {
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y, w, 3)
    } else if (variant === 'hub') {
      ctx.fillStyle = focused ? p.accent : p.itemBorder
      ctx.fillRect(x, y, w, 2)
    } else if (variant === 'flow') {
      ctx.fillStyle = p.accent
      ctx.fillRect(x, y, 3, h)
    } else if (variant === 'quote') {
      ctx.fillStyle = focused ? p.accent : p.itemBorder
      ctx.fillRect(x, y, focused ? 3 : 2, h)
    }

    if (focused && variant !== 'flow' && variant !== 'quote') {
      ctx.fillStyle = isDark ? p.heroTopline : p.accent
      ctx.fillRect(x, y, 3, h)
    }
    ctx.restore()

    ctx.strokeStyle = borderColor
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.restore()
  }

  // Content layout inside card.
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  if (isInlineNum) {
    const padX = variant === 'spread' ? 13 : 16
    const padY = variant === 'spread' ? 12.5 : 14.5
    const numColW = 19
    const gap = 11
    const bodyX = x + padX + numColW + gap
    const bodyW = Math.max(40, w - padX * 2 - numColW - gap)

    ctx.font = `500 11px ${BODY_FONT}`
    ctx.fillStyle = p.accent
    ctx.fillText(numLabel, x + padX, y + padY + 2)

    let cy = y + padY
    ctx.font = `600 16px ${BODY_FONT}`
    ctx.fillStyle = p.text
    const headLines = wrapText(ctx, item.heading, bodyW, 2)
    cy += drawTextLines(ctx, headLines, bodyX, cy, 22) + 4.5

    const bodyLH = 19.75
    const maxBodyLines = Math.max(1, Math.min(4, Math.floor(Math.max(bodyLH, y + h - cy - padY + 2) / bodyLH)))
    ctx.font = `400 12.5px ${BODY_FONT}`
    ctx.fillStyle = p.muted
    drawTextLines(ctx, wrapText(ctx, item.text, bodyW, maxBodyLines), bodyX, cy, bodyLH)
  } else {
    const padX = variant === 'numbered' ? 12 : variant === 'timeline' ? 11 : variant === 'comparison' ? 22 : variant === 'overview' ? 18 : variant === 'stats' ? 19 : 16
    const padY = variant === 'timeline' ? 22 : variant === 'overview' ? 18 : variant === 'stats' ? 22 : variant === 'comparison' ? 22 : variant === 'flow' ? 18 : variant === 'numbered' ? 12 : 14
    const innerW = Math.max(40, w - padX * 2)
    let cy = y + padY

    // Pre-measure heading and body so centered cards (stats, comparison, hub) shift the whole stack together.
    const isShortStat = variant === 'stats' && [...item.heading.trim()].length <= 10
    const headFontSize = variant === 'stats' ? (isShortStat ? 36 : 22) : 16
    const headLH = Math.round(headFontSize * (variant === 'stats' ? 1.24 : 1.38))
    const numBlockH = variant === 'numbered' ? 49 : variant === 'flow' ? 32 : variant === 'overview' ? 22 : variant === 'timeline' ? 18 : variant === 'stats' ? 0 : 18
    ctx.font = `600 ${headFontSize}px ${variant === 'stats' ? p.headingFont : BODY_FONT}`
    const headLines = wrapText(ctx, item.heading, innerW, 2)

    const bodyFontSize = 12.5
    const bodyLH = 19.75
    const headBlockH = headLines.length * headLH + (variant === 'stats' ? 14.5 : 4.5)
    const maxBodyLines = Math.max(1, Math.min(5, Math.floor(Math.max(bodyLH, h - padY * 2 - numBlockH - headBlockH) / bodyLH)))
    ctx.font = `400 ${bodyFontSize}px ${BODY_FONT}`
    const bodyLines = wrapText(ctx, item.text, innerW, maxBodyLines)
    const totalContentH = numBlockH + headBlockH + bodyLines.length * bodyLH

    if (variant === 'stats' || variant === 'comparison' || variant === 'hub') {
      const free = h - padY * 2 - totalContentH
      if (free > 4) cy += free * 0.48
    }

    if (variant === 'numbered') {
      ctx.font = `300 44px ${p.headingFont}`
      ctx.fillStyle = hexWithAlpha(p.accent, 0.82)
      ctx.fillText(numLabel, x + padX, cy - 3)
      cy += 49
    } else if (variant === 'flow') {
      const r = 12
      const cx = x + padX + r
      const cyCenter = cy + r
      ctx.beginPath()
      ctx.arc(cx, cyCenter, r, 0, Math.PI * 2)
      ctx.fillStyle = p.heroBg
      ctx.fill()
      ctx.font = `600 10.5px ${BODY_FONT}`
      ctx.fillStyle = p.heroText
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(numLabel, cx, cyCenter + 0.5)
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      cy += r * 2 + 8
    } else if (variant === 'overview') {
      ctx.font = `500 13.5px ${p.headingFont}`
      ctx.fillStyle = p.heroTopline
      drawTrackedText(ctx, numLabel, x + padX, cy, 1.0, 'left')
      cy += 22
    } else if (variant === 'timeline') {
      ctx.font = `500 10.5px ${BODY_FONT}`
      ctx.fillStyle = p.accent
      drawTrackedText(ctx, numLabel, x + padX, cy, 1.2, 'left')
      cy += 18
    } else if (variant !== 'stats') {
      ctx.font = `500 11px ${BODY_FONT}`
      ctx.fillStyle = p.accent
      ctx.fillText(numLabel, x + padX, cy)
      cy += 18
    }

    ctx.font = `600 ${headFontSize}px ${variant === 'stats' ? p.headingFont : BODY_FONT}`
    ctx.fillStyle = isDark ? p.heroText : variant === 'stats' ? p.accentStrong : p.text
    cy += drawTextLines(ctx, headLines, x + padX, cy, headLH)

    if (variant === 'stats') {
      cy += 7
      ctx.fillStyle = p.itemBorder
      ctx.fillRect(x + padX, cy, innerW, 1)
      cy += 7.5
    } else {
      cy += 4.5
    }

    ctx.font = `400 ${bodyFontSize}px ${BODY_FONT}`
    ctx.fillStyle = isDark ? p.heroMuted : p.muted
    drawTextLines(ctx, bodyLines, x + padX, cy, bodyLH)
  }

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
  variant: CardVariant,
) {
  const n = items.length
  if (!n) return
  const hasFocus = focusItem !== null
  const colGap = variant === 'numbered' ? 26 : variant === 'comparison' ? 22 : 18
  const rowGap = variant === 'numbered' ? 20 : 14

  if (n === 1) {
    const ch = Math.min(h, 195)
    const cy = y + Math.max(0, h - ch)
    drawCard(ctx, p, x, cy, w, ch, items[0]!, 0, { focused: focusItem === 0, hasFocus, variant })
    return
  }
  if (n === 2) {
    const cw = (w - colGap) / 2
    const ch = Math.min(h, variant === 'comparison' ? 228 : 196)
    const cy = y + Math.max(0, h - ch)
    drawCard(ctx, p, x, cy, cw, ch, items[0]!, 0, { focused: focusItem === 0, hasFocus, variant })
    drawCard(ctx, p, x + cw + colGap, cy, cw, ch, items[1]!, 1, {
      focused: focusItem === 1,
      hasFocus,
      variant,
      compareAlt: variant === 'comparison',
    })
    if (variant === 'comparison') {
      ctx.save()
      ctx.shadowColor = 'rgba(0,0,0,0.08)'
      ctx.shadowBlur = 10
      ctx.shadowOffsetY = 3
      ctx.beginPath()
      ctx.arc(x + w / 2, cy + ch / 2, 16, 0, Math.PI * 2)
      ctx.fillStyle = p.paperBg
      ctx.fill()
      ctx.restore()
      ctx.save()
      ctx.beginPath()
      ctx.arc(x + w / 2, cy + ch / 2, 16, 0, Math.PI * 2)
      ctx.strokeStyle = p.accent
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.font = `500 13.5px ${BODY_FONT}`
      ctx.fillStyle = p.accent
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('⇄', x + w / 2, cy + ch / 2 + 0.5)
      ctx.restore()
    }
    return
  }
  if (n === 3) {
    const cw = (w - colGap * 2) / 3
    const ch = Math.min(h, variant === 'overview' ? 174 : variant === 'stats' ? 206 : 182)
    const cy = y + Math.max(0, h - ch)
    items.forEach((it, i) => {
      drawCard(ctx, p, x + i * (cw + colGap), cy, cw, ch, it, i, { focused: focusItem === i, hasFocus, variant })
    })
    return
  }
  const cw = (w - colGap) / 2
  const ch = Math.min((h - rowGap) / 2, 154)
  const totalH = ch * 2 + rowGap
  const sy = y + Math.max(0, h - totalH)
  items.slice(0, 4).forEach((it, i) => {
    const col = i % 2
    const row = Math.floor(i / 2)
    drawCard(ctx, p, x + col * (cw + colGap), sy + row * (ch + rowGap), cw, ch, it, i, {
      focused: focusItem === i,
      hasFocus,
      variant,
    })
  })
}

function renderSlideContent(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  slide: ChapterSlide,
  slideIndex: number,
  slideCount: number,
  focusItem: number | null,
  eyebrow: string,
) {
  const isHero = slide.layout === 'overview'
  const W = SLIDE_LOGICAL_W
  const H = SLIDE_LOGICAL_H

  // Background fill matching .chapter-slide / .layout-overview.
  ctx.fillStyle = isHero ? p.heroBg : p.paperBg
  ctx.fillRect(0, 0, W, H)

  if (isHero) {
    const g1 = ctx.createRadialGradient(W * 0.88, H * 0.12, 10, W * 0.88, H * 0.12, W * 0.56)
    g1.addColorStop(0, hexWithAlpha(p.heroTopline, 0.16))
    g1.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = g1
    ctx.fillRect(0, 0, W, H)
    const g2 = ctx.createRadialGradient(W * 0.08, H * 0.92, 10, W * 0.08, H * 0.92, W * 0.48)
    g2.addColorStop(0, 'rgba(0,0,0,0.18)')
    g2.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = g2
    ctx.fillRect(0, 0, W, H)
  }

  // Top accent rule (.chapter-slide::before).
  const ruleColor = isHero ? p.heroTopline : p.accent
  const topGrad = ctx.createLinearGradient(0, 0, W, 0)
  topGrad.addColorStop(0, ruleColor)
  topGrad.addColorStop(1, hexWithAlpha(ruleColor, 0.28))
  ctx.fillStyle = topGrad
  ctx.fillRect(0, 0, W, isHero ? 4 : 3)

  const padX = 40
  const innerX = padX
  const innerW = W - padX * 2 // 920

  // Topline (.slide-topline).
  ctx.textBaseline = 'top'
  ctx.font = `500 10.5px ${BODY_FONT}`
  ctx.fillStyle = isHero ? p.heroTopline : p.muted
  drawTrackedText(ctx, eyebrow, innerX, 32, 1.7, 'left')
  drawTrackedText(
    ctx,
    `${String(slideIndex + 1).padStart(2, '0')} / ${String(slideCount).padStart(2, '0')}`,
    innerX + innerW,
    32,
    1.5,
    'right',
  )

  const contentTop = 64
  const contentBottom = H - 40
  const contentH = contentBottom - contentTop
  const hasFocus = focusItem !== null

  if (slide.layout === 'spread') {
    const gap = 34
    const leftW = Math.round((innerW - gap) * (0.82 / 2))
    const rightX = innerX + leftW + gap
    const rightW = innerW - leftW - gap

    // Measure left lead & right items so both columns stay centered cleanly like slides.css.
    const itemGap = 11
    const itemHeights = slide.items.map((it) => measureCardHeight(ctx, p, rightW, it, 'spread'))
    const rightTotalH = itemHeights.reduce((a, b) => a + b, 0) + itemGap * Math.max(0, slide.items.length - 1)
    const maxLeadH = Math.max(rightTotalH, 230)
    const rightStartY = contentTop + Math.max(0, (contentH - rightTotalH) / 2)

    ctx.font = `500 32px ${p.headingFont}`
    const titleLines = wrapText(ctx, slide.title, leftW - 22, 3)
    ctx.font = `400 14.5px ${BODY_FONT}`
    const takeLines = wrapText(ctx, slide.takeaway, leftW - 22, 4)
    const leadH = 2 + 14 + titleLines.length * 42 + 14 + takeLines.length * 23.2
    let ly = contentTop + Math.max(0, (contentH - leadH) / 2)

    ctx.fillStyle = hexWithAlpha(p.accent, 0.85)
    ctx.fillRect(innerX, ly, 34, 2)
    ly += 16
    ctx.font = `500 32px ${p.headingFont}`
    ctx.fillStyle = p.text
    ly += drawTextLines(ctx, titleLines, innerX, ly, 42) + 14
    ctx.font = `400 14.5px ${BODY_FONT}`
    ctx.fillStyle = p.muted
    drawTextLines(ctx, takeLines, innerX, ly, 23.2)

    // Vertical hairline between left lead and right items (.slide-spread-lead border-right).
    const divH = Math.min(contentH - 36, Math.max(leadH + 34, Math.min(maxLeadH, rightTotalH)))
    const divY = contentTop + (contentH - divH) / 2
    ctx.fillStyle = p.itemBorder
    ctx.fillRect(innerX + leftW, divY, 1, divH)

    let iy = rightStartY
    slide.items.forEach((it, i) => {
      const ih = itemHeights[i]!
      drawCard(ctx, p, rightX, iy, rightW, ih, it, i, {
        focused: focusItem === i,
        hasFocus,
        variant: 'spread',
        isLast: i === slide.items.length - 1,
      })
      iy += ih + itemGap
    })
  } else if (slide.layout === 'quote') {
    const gap = 28
    const leftW = Math.round((innerW - gap) * (0.92 / 2))
    const rightX = innerX + leftW + gap
    const rightW = innerW - leftW - gap
    const py = contentTop + 6
    const ph = contentH - 12

    ctx.save()
    roundRect(ctx, innerX, py, leftW, ph, 12)
    ctx.fillStyle = p.heroBg
    ctx.fill()
    ctx.clip()
    const qg = ctx.createRadialGradient(innerX + leftW * 0.15, py + ph * 0.1, 10, innerX + leftW * 0.15, py + ph * 0.1, leftW * 0.9)
    qg.addColorStop(0, hexWithAlpha(p.heroTopline, 0.18))
    qg.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = qg
    ctx.fillRect(innerX, py, leftW, ph)
    ctx.restore()

    const qPad = 28
    ctx.font = `400 20.5px ${p.headingFont}`
    const qLines = wrapText(ctx, slide.takeaway, leftW - qPad * 2, 5)
    ctx.font = `500 14px ${p.headingFont}`
    const qtLines = wrapText(ctx, slide.title, leftW - qPad * 2, 2)
    const qContentH = 56 + qLines.length * 31.8 + 18 + 2 + 12 + qtLines.length * 20
    let qy = py + Math.max(qPad, (ph - qContentH) / 2)

    ctx.font = `400 80px Georgia, 'Songti SC', serif`
    ctx.fillStyle = hexWithAlpha(p.heroTopline, 0.45)
    ctx.fillText('“', innerX + qPad - 4, qy - 16)
    qy += 56
    ctx.font = `400 20.5px ${p.headingFont}`
    ctx.fillStyle = p.heroText
    qy += drawTextLines(ctx, qLines, innerX + qPad, qy, 31.8) + 18
    ctx.fillStyle = hexWithAlpha(p.heroTopline, 0.85)
    ctx.fillRect(innerX + qPad, qy, 34, 2)
    qy += 14
    ctx.font = `500 14px ${p.headingFont}`
    ctx.fillStyle = p.heroTopline
    drawTextLines(ctx, qtLines, innerX + qPad, qy, 20)

    const itemGap = 12
    const itemHeights = slide.items.map((it) => measureCardHeight(ctx, p, rightW, it, 'quote'))
    const totalH = itemHeights.reduce((a, b) => a + b, 0) + itemGap * Math.max(0, slide.items.length - 1)
    let iy = py + Math.max(0, (ph - totalH) / 2)
    slide.items.forEach((it, i) => {
      const ih = itemHeights[i]!
      drawCard(ctx, p, rightX, iy, rightW, ih, it, i, {
        focused: focusItem === i,
        hasFocus,
        variant: 'quote',
      })
      iy += ih + itemGap
    })
  } else if (slide.layout === 'hub') {
    const n = slide.items.length
    const gap = 18
    if (n === 1 || n === 3) {
      const centerH = 132
      const cardsH = Math.min(contentH - centerH - 22, 224)
      const totalH = centerH + 18 + cardsH
      const sy = contentTop + Math.max(0, (contentH - totalH) / 2)

      ctx.save()
      roundRect(ctx, innerX, sy, innerW, centerH, 14)
      ctx.fillStyle = p.heroBg
      ctx.fill()
      ctx.save()
      ctx.clip()
      const hg = ctx.createRadialGradient(innerX + innerW / 2, sy + centerH * 0.18, 10, innerX + innerW / 2, sy + centerH * 0.18, innerW * 0.55)
      hg.addColorStop(0, hexWithAlpha(p.heroTopline, 0.18))
      hg.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = hg
      ctx.fillRect(innerX, sy, innerW, centerH)
      ctx.restore()
      ctx.strokeStyle = mixHex(p.heroTopline, p.heroBg, 0.35)
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.restore()

      ctx.font = `500 24px ${p.headingFont}`
      ctx.fillStyle = p.heroText
      ctx.textAlign = 'center'
      ctx.fillText(truncateSingleLine(ctx, slide.title, innerW - 80), innerX + innerW / 2, sy + 28)
      ctx.font = `400 13px ${BODY_FONT}`
      ctx.fillStyle = p.heroMuted
      drawTextLines(ctx, wrapText(ctx, slide.takeaway, innerW - 120, 2), innerX + innerW / 2, sy + 68, 20, 'center')
      ctx.textAlign = 'left'

      drawGridCards(ctx, p, slide.items, innerX, sy + centerH + 18, innerW, cardsH, focusItem, 'hub')
    } else {
      const colW = (innerW - gap * 2) / 3
      const cx = innerX + colW + gap
      const boxY = contentTop + 14
      const boxH = contentH - 28

      ctx.save()
      roundRect(ctx, cx, boxY, colW, boxH, 14)
      ctx.fillStyle = p.heroBg
      ctx.fill()
      ctx.save()
      ctx.clip()
      const hg = ctx.createRadialGradient(cx + colW / 2, boxY + boxH * 0.18, 10, cx + colW / 2, boxY + boxH * 0.18, colW * 0.9)
      hg.addColorStop(0, hexWithAlpha(p.heroTopline, 0.18))
      hg.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = hg
      ctx.fillRect(cx, boxY, colW, boxH)
      ctx.restore()
      ctx.strokeStyle = mixHex(p.heroTopline, p.heroBg, 0.35)
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.restore()

      ctx.font = `500 23.5px ${p.headingFont}`
      const tLines = wrapText(ctx, slide.title, colW - 48, 3)
      ctx.font = `400 12.5px ${BODY_FONT}`
      const tkLines = wrapText(ctx, slide.takeaway, colW - 48, 4)
      const hContent = tLines.length * 31 + 10 + tkLines.length * 20
      let hy = boxY + Math.max(24, (boxH - hContent) / 2)
      ctx.font = `500 23.5px ${p.headingFont}`
      ctx.fillStyle = p.heroText
      hy += drawTextLines(ctx, tLines, cx + colW / 2, hy, 31, 'center') + 10
      ctx.font = `400 12.5px ${BODY_FONT}`
      ctx.fillStyle = p.heroMuted
      drawTextLines(ctx, tkLines, cx + colW / 2, hy, 20, 'center')
      ctx.textAlign = 'left'

      if (n === 2) {
        drawCard(ctx, p, innerX, boxY, colW, boxH, slide.items[0]!, 0, { focused: focusItem === 0, hasFocus, variant: 'hub' })
        drawCard(ctx, p, innerX + (colW + gap) * 2, boxY, colW, boxH, slide.items[1]!, 1, { focused: focusItem === 1, hasFocus, variant: 'hub' })
      } else {
        const rh = (boxH - gap) / 2
        const coords: [number, number][] = [
          [innerX, boxY],
          [innerX + (colW + gap) * 2, boxY],
          [innerX, boxY + rh + gap],
          [innerX + (colW + gap) * 2, boxY + rh + gap],
        ]
        slide.items.slice(0, 4).forEach((it, i) => {
          const [sx, sy] = coords[i]!
          drawCard(ctx, p, sx, sy, colW, rh, it, i, { focused: focusItem === i, hasFocus, variant: 'hub' })
        })
      }
    }
  } else {
    // Top-title layouts: overview, points, numbered, stats, timeline, flow, comparison.
    const titleSize = isHero ? 38 : 31
    const titleLH = Math.round(titleSize * 1.3)
    ctx.font = `500 ${titleSize}px ${p.headingFont}`
    ctx.fillStyle = isHero ? p.heroText : p.text
    const titleLines = wrapText(ctx, slide.title, innerW, 2)
    let cy = contentTop + drawTextLines(ctx, titleLines, innerX, contentTop, titleLH) + (isHero ? 13 : 10.5)

    ctx.font = `400 15px ${BODY_FONT}`
    ctx.fillStyle = isHero ? p.heroMuted : p.muted
    const takeLines = wrapText(ctx, slide.takeaway, innerW - 40, 2)
    cy += drawTextLines(ctx, takeLines, innerX, cy, 24) + 18

    const gridH = Math.max(150, contentBottom - cy)
    if (slide.layout === 'timeline') {
      const n = slide.items.length
      const gap = 18
      const cw = (innerW - gap * Math.max(0, n - 1)) / Math.max(1, n)
      const ch = Math.min(gridH - 14, 210)
      const ty = cy + Math.max(0, gridH - ch - 14)
      const trackY = ty + 6.5
      if (n > 1) {
        const lg = ctx.createLinearGradient(innerX + 14, trackY, innerX + innerW - 14, trackY)
        lg.addColorStop(0, p.timelineLine)
        lg.addColorStop(1, hexWithAlpha(p.timelineLine, 0.55))
        ctx.fillStyle = lg
        ctx.fillRect(innerX + 14, trackY - 1, innerW - 28, 2)
      }
      slide.items.forEach((it, i) => {
        const ix = innerX + i * (cw + gap)
        ctx.beginPath()
        ctx.arc(ix + 17.5, trackY, 6.5, 0, Math.PI * 2)
        ctx.fillStyle = p.timelineDot
        ctx.fill()
        ctx.strokeStyle = p.paperBg
        ctx.lineWidth = 3
        ctx.stroke()
        ctx.beginPath()
        ctx.arc(ix + 17.5, trackY, 8, 0, Math.PI * 2)
        ctx.strokeStyle = p.timelineLine
        ctx.lineWidth = 1
        ctx.stroke()
        drawCard(ctx, p, ix, ty + 14, cw, ch, it, i, { focused: focusItem === i, hasFocus, variant: 'timeline' })
      })
    } else if (slide.layout === 'flow') {
      const n = slide.items.length
      const arrowW = 28
      const cw = (innerW - arrowW * Math.max(0, n - 1)) / Math.max(1, n)
      const ch = Math.min(gridH, 212)
      const fy = cy + Math.max(0, gridH - ch)
      slide.items.forEach((it, i) => {
        const ix = innerX + i * (cw + arrowW)
        drawCard(ctx, p, ix, fy, cw, ch, it, i, { focused: focusItem === i, hasFocus, variant: 'flow' })
        if (i < n - 1) {
          ctx.save()
          ctx.strokeStyle = hexWithAlpha(p.accent, hasFocus ? 0.35 : 0.75)
          ctx.lineWidth = 1.8
          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'
          const ax = ix + cw + 6.5
          const ay = fy + ch / 2
          ctx.beginPath()
          ctx.moveTo(ax, ay)
          ctx.lineTo(ax + 15, ay)
          ctx.moveTo(ax + 10, ay - 5)
          ctx.lineTo(ax + 15, ay)
          ctx.lineTo(ax + 10, ay + 5)
          ctx.stroke()
          ctx.restore()
        }
      })
    } else {
      const variant: CardVariant = slide.layout === 'overview'
        ? 'overview'
        : slide.layout === 'numbered'
          ? 'numbered'
          : slide.layout === 'stats'
            ? 'stats'
            : slide.layout === 'comparison'
              ? 'comparison'
              : 'points'
      drawGridCards(ctx, p, slide.items, innerX, cy, innerW, gridH, focusItem, variant)
    }
  }

  // Slide imprint (.slide-imprint).
  ctx.textBaseline = 'bottom'
  ctx.textAlign = 'left'
  ctx.font = `500 9.5px ${BODY_FONT}`
  ctx.fillStyle = isHero ? hexWithAlpha(p.heroTopline, 0.7) : hexWithAlpha(p.muted, 0.62)
  drawTrackedText(ctx, 'INFINITE READER', innerX, H - 16, 2.1, 'left')

  // Slide outer border.
  ctx.strokeStyle = isHero ? p.heroBg : p.paperBorder
  ctx.lineWidth = 1
  ctx.strokeRect(0.5, 0.5, W - 1, H - 1)
}

interface TranscriptRowLayout {
  turn: PodcastTurn
  index: number
  y: number
  h: number
  lines: string[]
  metaText: string
}

interface TranscriptLayout {
  rows: TranscriptRowLayout[]
  totalH: number
  speakerW: number
  metaW: number
  textX: number
  textW: number
  padX: number
  innerY: number
  viewH: number
}

function layoutTranscript(
  ctx: CanvasRenderingContext2D,
  turns: PodcastTurn[],
  slideCount: number,
): TranscriptLayout {
  const padX = 26
  const padTop = 8
  const rowPadX = 10
  const rowPadY = 7
  const rowGap = 4
  const colGap = 8
  const lineH = 18.5
  const innerY = TRANSCRIPT_Y + 1 + padTop
  const viewH = TRANSCRIPT_H - 2 - padTop * 2

  ctx.font = `600 10.5px ${BODY_FONT}`
  let speakerW = 38
  for (const turn of turns) {
    speakerW = Math.max(speakerW, Math.ceil(ctx.measureText(turn.speakerName).width) + 4)
  }
  ctx.font = `400 10px ${BODY_FONT}`
  let metaW = 48
  const metas = turns.map((turn) => {
    const label = `P${Math.min(slideCount, turn.slideIndex + 1)}  ${formatClock(turn.startMs)}`
    metaW = Math.max(metaW, Math.ceil(ctx.measureText(label).width) + 2)
    return label
  })

  const rowW = VIEW_W - padX * 2
  const textX = padX + rowPadX + speakerW + colGap
  const textW = Math.max(200, rowW - rowPadX * 2 - speakerW - colGap * 2 - metaW)

  const rows: TranscriptRowLayout[] = []
  let y = 0
  turns.forEach((turn, index) => {
    ctx.font = `500 11.2px ${BODY_FONT}`
    const lines = wrapText(ctx, turn.text, textW, 4)
    const h = Math.max(32.5, rowPadY * 2 + Math.max(1, lines.length) * lineH)
    rows.push({ turn, index, y, h, lines, metaText: metas[index]! })
    y += h + rowGap
  })
  const totalH = Math.max(0, y - rowGap)
  return { rows, totalH, speakerW, metaW, textX, textW, padX, innerY, viewH }
}

function targetScrollForRow(layout: TranscriptLayout, activeIdx: number): number {
  const maxScroll = Math.max(0, layout.totalH - layout.viewH)
  if (maxScroll === 0 || activeIdx < 0 || activeIdx >= layout.rows.length) return 0
  const row = layout.rows[activeIdx]!
  const centered = row.y + row.h / 2 - layout.viewH / 2
  return Math.max(0, Math.min(maxScroll, centered))
}

function renderChromeBase(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  labels: VideoFrameLabels,
) {
  // Stage background.
  ctx.fillStyle = p.stageBg
  ctx.fillRect(0, 0, VIEW_W, VIEW_H)

  // Header (.slides-header).
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(0, 0, VIEW_W, HEADER_H)
  ctx.fillStyle = p.hair
  ctx.fillRect(0, HEADER_H - 1, VIEW_W, 1)

  ctx.textBaseline = 'top'
  ctx.font = `400 10px ${BODY_FONT}`
  ctx.fillStyle = p.muted
  drawTrackedText(ctx, labels.headerBrand, 28, 12, 1.8, 'left')

  ctx.font = `500 16px ${BODY_FONT}`
  ctx.fillStyle = p.text
  ctx.textAlign = 'left'
  ctx.fillText(truncateSingleLine(ctx, labels.chapterTitle, VIEW_W - 64), 28, 28)

  // Sidebar right hairline (.slides-outline border-right).
  ctx.fillStyle = p.hair
  ctx.fillRect(OUTLINE_W - 1, WORKSPACE_Y, 1, WORKSPACE_H)

  // Transcript region background + borders (.podcast-transcript).
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(0, TRANSCRIPT_Y, VIEW_W, TRANSCRIPT_H)
  ctx.fillStyle = p.hair
  ctx.fillRect(0, TRANSCRIPT_Y, VIEW_W, 1)
  ctx.fillRect(0, TRANSCRIPT_Y + TRANSCRIPT_H - 1, VIEW_W, 1)

  // Podcast bar background (.podcast-bar).
  ctx.fillStyle = p.paperBg
  ctx.fillRect(0, BAR_Y, VIEW_W, BAR_H)

  // Static circular play/pause badge on left of podcast bar.
  const btnX = 30 + 17
  const btnY = BAR_Y + BAR_H / 2
  ctx.beginPath()
  ctx.arc(btnX, btnY, 17, 0, Math.PI * 2)
  ctx.fillStyle = p.heroBg
  ctx.fill()
  ctx.fillStyle = p.heroText
  roundRect(ctx, btnX - 5.2, btnY - 5.8, 3.2, 11.6, 0.9)
  ctx.fill()
  roundRect(ctx, btnX + 2.0, btnY - 5.8, 3.2, 11.6, 0.9)
  ctx.fill()

  // Static badge + cast label row.
  const infoX = 78
  const rowY = BAR_Y + 9
  ctx.font = `500 11px ${BODY_FONT}`
  const badgeTextW = ctx.measureText(labels.podcastBadge).width
  const badgeW = badgeTextW + 14
  roundRect(ctx, infoX, rowY, badgeW, 18, 9)
  ctx.fillStyle = p.compareBg
  ctx.fill()
  ctx.strokeStyle = p.hair
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = p.text
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(labels.podcastBadge, infoX + badgeW / 2, rowY + 9.5)

  ctx.textAlign = 'left'
  ctx.fillStyle = p.muted
  ctx.font = `400 11px ${BODY_FONT}`
  ctx.fillText(labels.castLabel, infoX + badgeW + 8, rowY + 9.5)

  // Footer (.slides-footer).
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(0, FOOTER_Y, VIEW_W, FOOTER_H)
  ctx.fillStyle = p.hair
  ctx.fillRect(0, FOOTER_Y, VIEW_W, 1)

  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  ctx.font = `400 11px ${BODY_FONT}`
  ctx.fillStyle = p.muted
  ctx.fillText(labels.disclaimer, VIEW_W - 30, FOOTER_Y + FOOTER_H / 2 + 0.5)
}

function renderOutlineRegion(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  slides: ChapterSlide[],
  activeIdx: number,
) {
  ctx.fillStyle = p.stageBg
  ctx.fillRect(0, WORKSPACE_Y, OUTLINE_W - 1, WORKSPACE_H)

  const padX = 12
  const padY = 18
  const itemW = OUTLINE_W - 1 - padX * 2
  const itemGap = 6
  const numColW = 16
  const textGap = 10
  const innerPadX = 12
  const innerPadY = 11.5
  const lineH = 19

  ctx.font = `400 12px ${BODY_FONT}`
  const rows = slides.map((s, i) => {
    const titleLines = wrapText(ctx, s.title, itemW - innerPadX * 2 - numColW - textGap, 2)
    const h = Math.max(42, innerPadY * 2 + Math.max(1, titleLines.length) * lineH)
    return { i, titleLines, h }
  })
  const totalH = rows.reduce((sum, r) => sum + r.h, 0) + itemGap * Math.max(0, rows.length - 1)
  const viewH = WORKSPACE_H - padY * 2

  let scrollY = 0
  if (totalH > viewH) {
    let acc = 0
    for (let i = 0; i < activeIdx && i < rows.length; i++) acc += rows[i]!.h + itemGap
    const activeH = rows[activeIdx]?.h ?? 42
    scrollY = Math.max(0, Math.min(totalH - viewH, acc + activeH / 2 - viewH / 2))
  }

  ctx.save()
  ctx.beginPath()
  ctx.rect(0, WORKSPACE_Y, OUTLINE_W - 1, WORKSPACE_H)
  ctx.clip()

  let cy = WORKSPACE_Y + padY - scrollY
  for (const r of rows) {
    const isActive = r.i === activeIdx
    if (cy + r.h >= WORKSPACE_Y && cy <= WORKSPACE_Y + WORKSPACE_H) {
      if (isActive) {
        roundRect(ctx, padX, cy, itemW, r.h, 6)
        ctx.fillStyle = p.paperBg
        ctx.fill()
        ctx.strokeStyle = p.hair
        ctx.lineWidth = 1
        ctx.stroke()
      }
      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      ctx.font = `400 10px ${BODY_FONT}`
      ctx.fillStyle = isActive ? p.text : p.muted
      ctx.fillText(String(r.i + 1).padStart(2, '0'), padX + innerPadX, cy + innerPadY + 3.5)

      ctx.font = `400 12px ${BODY_FONT}`
      ctx.fillStyle = isActive ? p.text : p.muted
      drawTextLines(ctx, r.titleLines, padX + innerPadX + numColW + textGap, cy + innerPadY, lineH)
    }
    cy += r.h + itemGap
  }

  ctx.restore()
}

function renderTranscriptRegion(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  layout: TranscriptLayout,
  activeIdx: number,
  scrollY: number,
) {
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(0, TRANSCRIPT_Y + 1, VIEW_W, TRANSCRIPT_H - 2)

  ctx.save()
  ctx.beginPath()
  ctx.rect(0, TRANSCRIPT_Y + 1, VIEW_W, TRANSCRIPT_H - 2)
  ctx.clip()

  const rowW = VIEW_W - layout.padX * 2
  const rowPadX = 10
  const rowPadY = 7
  const lineH = 18.5

  for (const row of layout.rows) {
    const ry = layout.innerY + row.y - scrollY
    if (ry + row.h < TRANSCRIPT_Y || ry > TRANSCRIPT_Y + TRANSCRIPT_H) continue
    const isActive = row.index === activeIdx

    if (isActive) {
      roundRect(ctx, layout.padX, ry, rowW, row.h, 8)
      ctx.fillStyle = p.paperBg
      ctx.fill()
      ctx.strokeStyle = p.hair
      ctx.lineWidth = 1
      ctx.stroke()
    }

    ctx.textBaseline = 'top'
    ctx.textAlign = 'left'
    ctx.font = `600 10.5px ${BODY_FONT}`
    ctx.fillStyle = row.turn.speaker === 'host' ? SPEAKER_HOST_COLOR : p.accent
    ctx.fillText(row.turn.speakerName, layout.padX + rowPadX, ry + rowPadY + 2.5)

    ctx.font = `${isActive ? 500 : 400} 11.2px ${BODY_FONT}`
    ctx.fillStyle = isActive ? p.text : p.muted
    drawTextLines(ctx, row.lines, layout.textX, ry + rowPadY, lineH)

    ctx.textAlign = 'right'
    ctx.font = `400 10px ${BODY_FONT}`
    ctx.fillStyle = p.muted
    ctx.fillText(row.metaText, layout.padX + rowW - rowPadX, ry + rowPadY + 3)
  }

  // Subtle edge fades when scrolled so partially visible lines look refined.
  const maxScroll = Math.max(0, layout.totalH - layout.viewH)
  if (scrollY > 2) {
    const topFade = ctx.createLinearGradient(0, TRANSCRIPT_Y + 1, 0, TRANSCRIPT_Y + 19)
    topFade.addColorStop(0, p.chromeBg)
    topFade.addColorStop(1, hexWithAlpha(p.chromeBg, 0))
    ctx.fillStyle = topFade
    ctx.fillRect(0, TRANSCRIPT_Y + 1, VIEW_W, 18)
  }
  if (scrollY < maxScroll - 2) {
    const botFade = ctx.createLinearGradient(0, TRANSCRIPT_Y + TRANSCRIPT_H - 19, 0, TRANSCRIPT_Y + TRANSCRIPT_H - 1)
    botFade.addColorStop(0, hexWithAlpha(p.chromeBg, 0))
    botFade.addColorStop(1, p.chromeBg)
    ctx.fillStyle = botFade
    ctx.fillRect(0, TRANSCRIPT_Y + TRANSCRIPT_H - 19, VIEW_W, 18)
  }

  // Subtle scrollbar thumb on far right.
  if (maxScroll > 0) {
    const trackX = VIEW_W - 10
    const trackY = TRANSCRIPT_Y + 10
    const trackH = TRANSCRIPT_H - 20
    const thumbH = Math.max(24, (layout.viewH / layout.totalH) * trackH)
    const thumbY = trackY + (scrollY / maxScroll) * (trackH - thumbH)
    roundRect(ctx, trackX, thumbY, 4, thumbH, 2)
    ctx.fillStyle = hexWithAlpha(p.muted, 0.28)
    ctx.fill()
  }

  ctx.restore()
}

function renderDynamicProgressAndPage(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  currentMs: number,
  durationMs: number,
  slideMarkers: number[],
  slideIdx: number,
  slideCount: number,
) {
  // Scrub bar + clock area (y: BAR_Y + 32 .. BAR_Y + BAR_H).
  const scrubY = BAR_Y + 32
  const scrubH = BAR_H - 32
  ctx.fillStyle = p.paperBg
  ctx.fillRect(74, scrubY, VIEW_W - 74, scrubH)

  const clockText = `${formatClock(currentMs)} / ${formatClock(durationMs)}`
  ctx.font = `400 11px ${BODY_FONT}`
  const maxClockText = `${formatClock(durationMs)} / ${formatClock(durationMs)}`
  const clockW = Math.ceil(ctx.measureText(maxClockText).width) + 4
  const clockX = VIEW_W - 30
  const trackX = 78
  const trackW = Math.max(80, clockX - clockW - 12 - trackX)
  const trackCy = BAR_Y + 42

  // Rail.
  roundRect(ctx, trackX, trackCy - 2, trackW, 4, 2)
  ctx.fillStyle = hexWithAlpha(p.muted, 0.24)
  ctx.fill()

  // Progress fill.
  const pct = durationMs > 0 ? Math.min(1, Math.max(0, currentMs / durationMs)) : 0
  if (pct > 0) {
    roundRect(ctx, trackX, trackCy - 2, Math.max(4, trackW * pct), 4, 2)
    ctx.fillStyle = p.accentStrong
    ctx.fill()
  }

  // Slide marker ticks.
  ctx.fillStyle = hexWithAlpha(p.accent, 0.72)
  for (const mPct of slideMarkers) {
    roundRect(ctx, trackX + trackW * mPct - 1, trackCy - 4, 2, 8, 1)
    ctx.fill()
  }

  // Playhead knob.
  const knobX = trackX + trackW * pct
  ctx.beginPath()
  ctx.arc(knobX, trackCy, 6.2, 0, Math.PI * 2)
  ctx.fillStyle = p.accentStrong
  ctx.fill()
  ctx.strokeStyle = p.paperBg
  ctx.lineWidth = 1.4
  ctx.stroke()

  // Time clock.
  ctx.fillStyle = p.muted
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  ctx.fillText(clockText, clockX, trackCy + 0.5)

  // Footer center page indicator.
  const centerW = 120
  ctx.fillStyle = p.chromeBg
  ctx.fillRect(VIEW_W / 2 - centerW / 2, FOOTER_Y + 1, centerW, FOOTER_H - 1)
  ctx.fillStyle = p.muted
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `400 12.5px ${BODY_FONT}`
  ctx.fillText(`${slideIdx + 1} / ${slideCount}`, VIEW_W / 2, FOOTER_Y + FOOTER_H / 2 + 0.5)
}

export interface PodcastFrameRenderer {
  canvas: HTMLCanvasElement
  renderAt: (currentMs: number) => void
}

/**
 * Pure Canvas 2D renderer mirroring SlidesDialog + PodcastPlayer + slides.css.
 * Caches static chrome, outline, slide layers, and transcript layout for fast offline export.
 */
export function createPodcastFrameRenderer(opts: {
  outWidth: number
  outHeight: number
  podcast: PodcastResult
  deck: SlidesResult
  durationMs: number
  labels: VideoFrameLabels
}): PodcastFrameRenderer {
  const { outWidth, outHeight, podcast, deck, durationMs, labels } = opts
  const scale = outWidth / VIEW_W
  const theme: SlideTheme = deck.theme ?? 'editorial'
  const palette = PALETTES[theme] ?? PALETTES.editorial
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

  const makeScaledCanvas = (w = outWidth, h = outHeight) => {
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    return c
  }

  // Output canvas (scaled to outWidth x outHeight).
  const frameCanvas = makeScaledCanvas(outWidth, outHeight)
  const frameCtx = frameCanvas.getContext('2d')!
  frameCtx.scale(scale, scale)

  // Static chrome base layer (header + borders + podcast bar shell + footer shell).
  const chromeCanvas = makeScaledCanvas(outWidth, outHeight)
  const chromeCtx = chromeCanvas.getContext('2d')!
  chromeCtx.scale(scale, scale)
  renderChromeBase(chromeCtx, palette, labels)

  // Slide canvases at exact output pixel resolution for razor-sharp text.
  const slidePxW = Math.max(1, Math.round(SLIDE_W * scale))
  const slidePxH = Math.max(1, Math.round(SLIDE_H * scale))
  const currSlideCanvas = makeScaledCanvas(slidePxW, slidePxH)
  const prevSlideCanvas = makeScaledCanvas(slidePxW, slidePxH)
  const currSlideCtx = currSlideCanvas.getContext('2d')!
  const prevSlideCtx = prevSlideCanvas.getContext('2d')!

  // Pre-measure transcript layout once.
  const measureCtx = document.createElement('canvas').getContext('2d')!
  const transcriptLayout = layoutTranscript(measureCtx, turns, slides.length)

  // Seed initial chrome onto frameCanvas.
  frameCtx.drawImage(chromeCanvas, 0, 0, VIEW_W, VIEW_H)

  let cachedOutlineIdx = -1
  let cachedSlideKey = ''
  let lastSlideIdx = -1
  let fadeStartMs = -CROSSFADE_MS * 2

  let lastCapIdx = -999
  let scrollFrom = 0
  let scrollTo = 0
  let scrollStartMs = -SCROLL_EASE_MS * 2
  let lastRenderedTranscriptKey = ''

  const renderAt = (currentMs: number) => {
    const cueIdx = findTurnIndex(turns, currentMs)
    const capIdx = findCaptionIndex(turns, currentMs)
    const cueTurn = cueIdx >= 0 ? turns[cueIdx] : undefined
    const capTurn = capIdx >= 0 ? turns[capIdx] : undefined
    const slideIdx = Math.min(Math.max(0, cueTurn?.slideIndex ?? 0), Math.max(0, slides.length - 1))
    const slide = slides[slideIdx]
    const focusItem = typeof capTurn?.focusItem === 'number' && capTurn.slideIndex === slideIdx ? capTurn.focusItem : null

    // 1. Left outline (re-draw only when active slide changes).
    if (slideIdx !== cachedOutlineIdx) {
      renderOutlineRegion(frameCtx, palette, slides, slideIdx)
      cachedOutlineIdx = slideIdx
    }

    // 2. Slide layer (re-render only when slideIdx or focusItem changes).
    if (slide) {
      const slideKey = `${slideIdx}:${focusItem ?? 'none'}`
      if (slideKey !== cachedSlideKey) {
        if (lastSlideIdx !== -1 && slideIdx !== lastSlideIdx) {
          prevSlideCtx.clearRect(0, 0, slidePxW, slidePxH)
          prevSlideCtx.drawImage(currSlideCanvas, 0, 0)
          fadeStartMs = currentMs
        }
        currSlideCtx.save()
        currSlideCtx.setTransform(slidePxW / SLIDE_LOGICAL_W, 0, 0, slidePxH / SLIDE_LOGICAL_H, 0, 0)
        renderSlideContent(currSlideCtx, palette, slide, slideIdx, slides.length, focusItem, labels.eyebrow)
        currSlideCtx.restore()
        cachedSlideKey = slideKey
        lastSlideIdx = slideIdx
      }

      // Clip strictly to the stage pane so the slide drop shadow can never bleed onto the transcript panel.
      frameCtx.save()
      frameCtx.beginPath()
      frameCtx.rect(STAGE_X, WORKSPACE_Y, STAGE_W, WORKSPACE_H)
      frameCtx.clip()

      frameCtx.fillStyle = palette.stageBg
      frameCtx.fillRect(STAGE_X, WORKSPACE_Y, STAGE_W, WORKSPACE_H)
      frameCtx.save()
      frameCtx.shadowColor = 'rgba(38, 56, 45, 0.14)'
      frameCtx.shadowBlur = 24
      frameCtx.shadowOffsetY = 8
      frameCtx.fillStyle = slide.layout === 'overview' ? palette.heroBg : palette.paperBg
      frameCtx.fillRect(SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H)
      frameCtx.restore()

      const fadeProgress = Math.min(1, (currentMs - fadeStartMs) / CROSSFADE_MS)
      if (fadeProgress < 1) {
        frameCtx.globalAlpha = 1
        frameCtx.drawImage(prevSlideCanvas, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H)
        frameCtx.globalAlpha = fadeProgress
        frameCtx.drawImage(currSlideCanvas, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H)
        frameCtx.globalAlpha = 1
      } else {
        frameCtx.drawImage(currSlideCanvas, SLIDE_X, SLIDE_Y, SLIDE_W, SLIDE_H)
      }
      frameCtx.restore()
    }

    // 3. Multi-line scrollable transcript panel.
    const nextScrollTarget = targetScrollForRow(transcriptLayout, capIdx)
    if (capIdx !== lastCapIdx) {
      if (lastCapIdx === -999) {
        // First rendered frame: jump straight to initial scroll target.
        scrollFrom = nextScrollTarget
        scrollTo = nextScrollTarget
        scrollStartMs = currentMs - SCROLL_EASE_MS
      } else {
        const curProgress = easeOutCubic((currentMs - scrollStartMs) / SCROLL_EASE_MS)
        scrollFrom = scrollFrom + (scrollTo - scrollFrom) * curProgress
        scrollTo = nextScrollTarget
        scrollStartMs = currentMs
      }
      lastCapIdx = capIdx
    }
    const scrollProgress = easeOutCubic((currentMs - scrollStartMs) / SCROLL_EASE_MS)
    const scrollY = scrollFrom + (scrollTo - scrollFrom) * scrollProgress
    const transcriptKey = `${capIdx}:${Math.round(scrollY * 4)}`
    if (transcriptKey !== lastRenderedTranscriptKey) {
      renderTranscriptRegion(frameCtx, palette, transcriptLayout, capIdx, scrollY)
      lastRenderedTranscriptKey = transcriptKey
    }

    // 4. Progress bar, clock, and footer page counter.
    renderDynamicProgressAndPage(frameCtx, palette, currentMs, durationMs, slideMarkers, slideIdx, slides.length)
  }

  return { canvas: frameCanvas, renderAt }
}

interface EncoderPick {
  format: 'mp4' | 'webm'
  contentType: 'video/mp4' | 'video/webm'
  width: number
  height: number
  videoConfig: VideoEncoderConfig
  audioConfig: AudioEncoderConfig
  muxVideoCodec: 'avc' | 'vp9' | 'vp8'
  muxAudioCodec: 'aac' | 'opus'
}

async function pickEncoderConfigs(): Promise<EncoderPick | null> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') return null

  // Prefer 1080p MP4 so sidebar, transcript, and slide body text stay crisp after H.264 chroma subsampling.
  // Static-heavy slides at variable ~600 kbps stay compact (~10-20 MB for a 6-min chapter).
  const tiers: { width: number; height: number; bitrate: number; avc: string[]; vp9: string }[] = [
    { width: 1920, height: 1080, bitrate: 600_000, avc: ['avc1.4d0028', 'avc1.420028'], vp9: 'vp09.00.40.08' },
    { width: 1280, height: 720, bitrate: 380_000, avc: ['avc1.4d0028', 'avc1.420028', 'avc1.42001f'], vp9: 'vp09.00.31.08' },
  ]

  for (const tier of tiers) {
    for (const vc of tier.avc) {
      for (const bitrateMode of ['variable', undefined] as const) {
        const vConf: VideoEncoderConfig = {
          codec: vc, width: tier.width, height: tier.height, bitrate: tier.bitrate, framerate: FPS,
          ...(bitrateMode ? { bitrateMode } : {}),
          avc: { format: 'avc' },
        }
        try {
          const vSup = await VideoEncoder.isConfigSupported(vConf)
          if (!vSup.supported) continue
          for (const sr of [48000, 44100]) {
            for (const ch of [1, 2]) {
              const aConf: AudioEncoderConfig = { codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: ch, bitrate: ch === 1 ? 64_000 : 96_000 }
              const aSup = await AudioEncoder.isConfigSupported(aConf)
              if (aSup.supported) {
                return {
                  format: 'mp4',
                  contentType: 'video/mp4',
                  width: tier.width,
                  height: tier.height,
                  videoConfig: vSup.config ?? vConf,
                  audioConfig: aSup.config ?? aConf,
                  muxVideoCodec: 'avc',
                  muxAudioCodec: 'aac',
                }
              }
            }
          }
        } catch { /* try next codec */ }
      }
    }
  }

  for (const tier of tiers) {
    for (const [vc, muxV] of [[tier.vp9, 'vp9'], ['vp8', 'vp8']] as const) {
      for (const bitrateMode of ['variable', undefined] as const) {
        const vConf: VideoEncoderConfig = {
          codec: vc, width: tier.width, height: tier.height, bitrate: tier.bitrate, framerate: FPS,
          ...(bitrateMode ? { bitrateMode } : {}),
        }
        try {
          const vSup = await VideoEncoder.isConfigSupported(vConf)
          if (!vSup.supported) continue
          for (const ch of [1, 2]) {
            const aConf: AudioEncoderConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, bitrate: ch === 1 ? 64_000 : 96_000 }
            const aSup = await AudioEncoder.isConfigSupported(aConf)
            if (aSup.supported) {
              return {
                format: 'webm',
                contentType: 'video/webm',
                width: tier.width,
                height: tier.height,
                videoConfig: vSup.config ?? vConf,
                audioConfig: aSup.config ?? aConf,
                muxVideoCodec: muxV,
                muxAudioCodec: 'opus',
              }
            }
          }
        } catch { /* try next codec */ }
      }
    }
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
  chapterTitle?: string
  headerBrand?: string
  eyebrow?: string
  podcastBadge?: string
  castLabel?: string
  disclaimer?: string
  signal?: AbortSignal
  onProgress?: (p: RecordingProgress) => void
}): Promise<RecordedVideo> {
  const {
    bookId,
    target,
    podcast,
    deck,
    chapterTitle = deck.title || '',
    headerBrand = 'INFINITE · CHAPTER SLIDES & PODCAST',
    eyebrow = 'CHAPTER BRIEF',
    podcastBadge = 'Chapter podcast',
    castLabel = podcast.language === 'en' ? 'Kayla · Owen' : 'Mizai · Dayi',
    disclaimer = 'AI summary · Read alongside the original.',
    signal,
    onProgress,
  } = opts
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

  const durationMs = Math.max(podcast.durationMs, Math.round(audioBuffer.duration * 1000))

  let finishMux: () => ArrayBuffer
  let addVideoChunk: (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => void
  let addAudioChunk: (chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => void

  if (picked.format === 'mp4') {
    const { ArrayBufferTarget, Muxer } = await import('mp4-muxer')
    const targetBuf = new ArrayBufferTarget()
    const muxer = new Muxer({
      target: targetBuf,
      fastStart: 'in-memory',
      video: { codec: 'avc', width: picked.width, height: picked.height },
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
      video: { codec: picked.muxVideoCodec === 'vp9' ? 'V_VP9' : 'V_VP8', width: picked.width, height: picked.height },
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

    // 1. Encode full audio stream cleanly.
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

    // 2. Render & encode frames matching the live slides + podcast dialog.
    const renderer = createPodcastFrameRenderer({
      outWidth: picked.width,
      outHeight: picked.height,
      podcast,
      deck,
      durationMs,
      labels: { chapterTitle, headerBrand, eyebrow, podcastBadge, castLabel, disclaimer },
    })

    const totalFrames = Math.max(1, Math.ceil((durationMs / 1000) * FPS))
    const frameDurationUs = Math.round(1_000_000 / FPS)

    for (let f = 0; f < totalFrames; f++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (encodeError) throw encodeError
      const currentMs = (f / FPS) * 1000
      renderer.renderAt(currentMs)

      const frame = new VideoFrame(renderer.canvas, {
        timestamp: f * frameDurationUs,
        duration: frameDurationUs,
      })
      videoEncoder.encode(frame, { keyFrame: f % (FPS * 5) === 0 })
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
  let uploadError: string | undefined
  try {
    const uploadUrl = `/api/books/${encodeURIComponent(bookId)}/podcast/video?target=${encodeURIComponent(target)}&op=${encodeURIComponent(podcast.operationId)}`
    const upRes = await fetch(uploadUrl, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': picked.contentType },
      body: blob,
      signal,
    })
    if (!upRes.ok) {
      let code = ''
      try {
        const errJson = (await upRes.json()) as { error?: { code?: string } }
        code = errJson?.error?.code ?? ''
      } catch { /* ignore non-JSON body */ }
      throw new Error(`HTTP ${upRes.status}${code ? ` ${code}` : ''}`)
    }
    const saved = (await upRes.json()) as { videoUrl?: string }
    savedVideoUrl = saved.videoUrl
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err
    uploadFailed = true
    uploadError = err instanceof Error ? err.message : 'upload_error'
    console.warn('podcast video upload failed', { sizeBytes: blob.size, contentType: picked.contentType, error: uploadError })
  }
  onProgress?.({ phase: 'upload', pct: 100 })

  return {
    blob,
    contentType: picked.contentType,
    ext: picked.format,
    sizeBytes: blob.size,
    savedVideoUrl,
    uploadFailed,
    uploadError,
  }
}
