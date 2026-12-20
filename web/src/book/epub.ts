import { t } from '../i18n/runtime.ts'
import JSZip from 'jszip'
import { resolveFootnotes } from './footnotes'
import { annotateChapterOpening, annotateLiteraryBlocks, literaryRole } from './typography'
import type { Align, Block, BlockKind, Chapter, Footnote, InlineImageHint, InlineQuoteStyle, InlineVerticalAlign, ParsedBook, TextRun, TocItem } from './types'

/* ----------------------------- path helpers ----------------------------- */

function dirname(p: string) {
  const i = p.lastIndexOf('/')
  return i < 0 ? '' : p.slice(0, i + 1)
}

function resolvePath(base: string, href: string) {
  const clean = decodeURIComponent(href.split('#')[0])
  if (!clean) return ''
  const parts = (clean.startsWith('/') ? clean.slice(1) : dirname(base) + clean).split('/')
  const out: string[] = []
  for (const p of parts) {
    if (p === '..') out.pop()
    else if (p !== '.' && p !== '') out.push(p)
  }
  return out.join('/')
}

function parseXml(text: string, type: DOMParserSupportedType = 'application/xml') {
  const doc = new DOMParser().parseFromString(text, type)
  return doc
}

function parseMarkup(text: string): Document {
  const xml = parseXml(text, 'application/xhtml+xml')
  if (xml.getElementsByTagName('parsererror').length === 0) return xml
  return parseXml(text, 'text/html')
}

const local = (el: Element) => (el.localName || el.tagName).toLowerCase()

function children(el: Element, name?: string) {
  return Array.from(el.children).filter((c) => !name || local(c) === name)
}

function descendants(el: Element | Document, name: string) {
  return Array.from(el.getElementsByTagNameNS('*', name))
}

/* ---------------------------- tiny CSS support --------------------------- */

interface RgbColor {
  r: number
  g: number
  b: number
}

interface CssProps {
  align?: Align
  italic?: boolean
  bold?: boolean
  smallcaps?: boolean
  noIndent?: boolean
  marginLeftInset?: boolean
  marginRightInset?: boolean
  paddingLeftInset?: boolean
  paddingRightInset?: boolean
  borderLeft?: boolean
  borderTopBottom?: boolean
  quoteFont?: boolean
  smallerFont?: boolean
  fontScale?: number
  fontPx?: number
  color?: RgbColor | 'reset'
  widthEm?: number
  heightEm?: number
  imageBlock?: boolean
  displayBlock?: boolean
  displayInline?: boolean
  floated?: boolean
  centeredAuto?: boolean
  valign?: InlineVerticalAlign
}

interface SelectorPart {
  tag?: string
  classes?: string[]
  id?: string
}

interface CssRule {
  parts: SelectorPart[]
  /** For each adjacent pair (parts[i], parts[i+1]), true requires direct child `>`. */
  direct: boolean[]
  spec: number
  order: number
  props: CssProps
}

const MAX_INLINE_IMAGE_EM = 2.8
const MAX_INLINE_IMAGE_PX = 64

function parseCssSize(value: string, defaultUnit = ''): { em?: number; block?: boolean; auto?: boolean } | null {
  const token = value.trim().toLowerCase()
  if (!token) return null
  if (token === 'auto') return { auto: true }
  const m = token.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(em|rem|ex|ch|pt|pc|px|mm|cm|in|%|vw|vh)?$/)
  if (!m) return null
  const n = parseFloat(m[1])
  const unit = m[2] || defaultUnit
  if (!(n > 0) || !unit) return null
  let px: number | undefined
  switch (unit) {
    case 'em':
    case 'rem':
      return n > MAX_INLINE_IMAGE_EM ? { block: true } : { em: n }
    case 'ex': {
      const em = n * 0.55
      return em > MAX_INLINE_IMAGE_EM ? { block: true } : { em }
    }
    case 'ch': {
      const em = n * 0.6
      return em > MAX_INLINE_IMAGE_EM ? { block: true } : { em }
    }
    case 'px': px = n; break
    case 'pt': px = n * (4 / 3); break
    case 'pc': px = n * 16; break
    case 'mm': px = n * (96 / 25.4); break
    case 'cm': px = n * (96 / 2.54); break
    case 'in': px = n * 96; break
    case '%':
    case 'vw':
    case 'vh':
      return n >= 20 ? { block: true } : null
    default:
      return null
  }
  return px > MAX_INLINE_IMAGE_PX ? { block: true } : { em: px / 16 }
}

function parseVerticalAlign(value: string): InlineVerticalAlign | undefined {
  const v = value.trim().toLowerCase()
  if (v === 'middle' || v === 'baseline' || v === 'text-bottom' || v === 'text-top' || v === 'sub' || v === 'super') return v
  if (v === 'bottom') return 'text-bottom'
  if (v === 'top') return 'text-top'
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:em|rem|ex|px|pt)$/.test(v)) return 'text-bottom'
  return undefined
}

const QUOTE_FONT_RE =
  /(?:^|[\s,"'])(?:st)?(?:kaiti|fangsong|wenkai|youyuan|lishu|xingkai)(?:sc|tc|jp|kr)?(?:_gb2312)?(?:$|[\s,"'])|dfkai|biaukai|fzkai|fzfangsong|lxgw\s*wenkai|楷体|楷书|标楷|仿宋|幼圆|隶书|行楷/i

const clampQuoteScale = (scale: number) => Math.round(Math.min(0.92, Math.max(0.76, scale)) * 100) / 100

const NAMED_COLORS: Record<string, RgbColor> = {
  black: { r: 0, g: 0, b: 0 },
  silver: { r: 192, g: 192, b: 192 },
  gray: { r: 128, g: 128, b: 128 },
  grey: { r: 128, g: 128, b: 128 },
  dimgray: { r: 105, g: 105, b: 105 },
  dimgrey: { r: 105, g: 105, b: 105 },
  slategray: { r: 112, g: 128, b: 144 },
  slategrey: { r: 112, g: 128, b: 144 },
  darkslategray: { r: 47, g: 79, b: 79 },
  darkslategrey: { r: 47, g: 79, b: 79 },
  white: { r: 255, g: 255, b: 255 },
  maroon: { r: 128, g: 0, b: 0 },
  darkred: { r: 139, g: 0, b: 0 },
  red: { r: 255, g: 0, b: 0 },
  firebrick: { r: 178, g: 34, b: 34 },
  crimson: { r: 220, g: 20, b: 60 },
  indianred: { r: 205, g: 92, b: 92 },
  brown: { r: 165, g: 42, b: 42 },
  sienna: { r: 160, g: 82, b: 45 },
  saddlebrown: { r: 139, g: 69, b: 19 },
  chocolate: { r: 210, g: 105, b: 30 },
  peru: { r: 205, g: 133, b: 63 },
  darkorange: { r: 255, g: 140, b: 0 },
  orange: { r: 255, g: 165, b: 0 },
  olive: { r: 128, g: 128, b: 0 },
  green: { r: 0, g: 128, b: 0 },
  darkgreen: { r: 0, g: 100, b: 0 },
  forestgreen: { r: 34, g: 139, b: 34 },
  seagreen: { r: 46, g: 139, b: 87 },
  teal: { r: 0, g: 128, b: 128 },
  navy: { r: 0, g: 0, b: 128 },
  darkblue: { r: 0, g: 0, b: 139 },
  midnightblue: { r: 25, g: 25, b: 112 },
  blue: { r: 0, g: 0, b: 255 },
  royalblue: { r: 65, g: 105, b: 225 },
  steelblue: { r: 70, g: 130, b: 180 },
  darkslateblue: { r: 72, g: 61, b: 139 },
  indigo: { r: 75, g: 0, b: 130 },
  purple: { r: 128, g: 0, b: 128 },
  darkmagenta: { r: 139, g: 0, b: 139 },
  blueviolet: { r: 138, g: 43, b: 226 },
}

function parseCssColor(value: string): RgbColor | 'reset' | undefined {
  const v = value.trim().toLowerCase()
  if (!v) return undefined
  if (v === 'inherit' || v === 'initial' || v === 'unset' || v === 'currentcolor') return 'reset'
  if (NAMED_COLORS[v]) return NAMED_COLORS[v]
  const hex = v.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/)
  if (hex) {
    const h = hex[1]
    if (h.length === 3 || h.length === 4) {
      if (h.length === 4 && parseInt(h[3] + h[3], 16) < 64) return undefined
      return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) }
    }
    if (h.length === 8 && parseInt(h.slice(6, 8), 16) < 64) return undefined
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }
  }
  const rgb = v.match(/^rgba?\(\s*([^)]+)\)$/)
  if (rgb) {
    const body = rgb[1].replace(/\s*\/\s*/, ',')
    const parts = body.includes(',') ? body.split(',') : body.trim().split(/\s+/)
    if (parts.length < 3 || parts.length > 4) return undefined
    if (parts[3] !== undefined) {
      const rawA = parts[3].trim()
      const a = rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA)
      if (!Number.isFinite(a) || a < 0.25) return undefined
    }
    const ch = parts.slice(0, 3).map((tok) => {
      const t = tok.trim()
      const n = t.endsWith('%') ? (parseFloat(t) / 100) * 255 : parseFloat(t)
      return Number.isFinite(n) ? Math.min(255, Math.max(0, Math.round(n))) : NaN
    })
    if (ch.some(Number.isNaN)) return undefined
    return { r: ch[0], g: ch[1], b: ch[2] }
  }
  return undefined
}

function toPaperInkColor(raw: RgbColor | 'reset' | undefined, baseColor?: RgbColor): string | undefined {
  if (!raw || raw === 'reset') return undefined
  if (baseColor && Math.max(Math.abs(raw.r - baseColor.r), Math.abs(raw.g - baseColor.g), Math.abs(raw.b - baseColor.b)) <= 8) {
    return undefined
  }
  let { r, g, b } = raw
  const maxC = Math.max(r, g, b)
  const minC = Math.min(r, g, b)
  // Default dark black/charcoal and near-white inks do not signal intentional annotation tint.
  if (maxC <= 64 && maxC - minC <= 18) return undefined
  if (minC >= 235 && maxC - minC <= 20) return undefined
  const perceptual = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  if (perceptual > 0.28) {
    const scale = 0.26 / perceptual
    r = Math.round(r * scale)
    g = Math.round(g * scale)
    b = Math.round(b * scale)
  }
  return '#' + [r, g, b].map((c) => Math.min(255, Math.max(0, c)).toString(16).padStart(2, '0')).join('')
}

function isPositiveInset(token: string) {
  const m = token.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))(em|rem|ex|ch|pt|pc|px|mm|cm|in|%)?$/i)
  if (!m || !m[2]) return false
  const n = parseFloat(m[1])
  if (!(n > 0)) return false
  switch (m[2].toLowerCase()) {
    case 'em':
    case 'rem': return n >= 0.5
    case 'ex':
    case 'ch': return n >= 0.8
    case 'pt': return n >= 5
    case 'pc': return n >= 0.4
    case 'px': return n >= 6
    case 'mm': return n >= 2
    case 'cm': return n >= 0.2
    case 'in': return n >= 0.08
    case '%': return n >= 2
    default: return false
  }
}

function isPositiveBorderWidth(token: string) {
  const m = token.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))(px|pt|pc|em|rem|mm|cm|in)?$/i)
  return Boolean(m && parseFloat(m[1]) > 0)
}

function isBorderVisible(value: string) {
  const tokens = value.split(/\s+/).filter(Boolean)
  if (!tokens.length || tokens.some((t) => t === 'none' || t === 'hidden')) return false
  return tokens.some((t) => /^(solid|dashed|dotted|double|groove|ridge|inset|outset|thin|medium|thick)$/i.test(t) || isPositiveBorderWidth(t))
}

function boxSides(value: string) {
  const parts = value.split(/\s+/).filter(Boolean)
  if (!parts.length || parts.length > 4) return null
  const [a, b = a, c = a, d = b] = parts
  return { top: a, right: b, bottom: c, left: d }
}

function parseDecls(body: string): CssProps {
  const props: CssProps = {}
  for (const decl of body.split(';')) {
    const colon = decl.indexOf(':')
    if (colon < 0) continue
    const k = decl.slice(0, colon).trim().toLowerCase()
    const v = decl.slice(colon + 1).replace(/\s*!important\s*$/i, '').trim().toLowerCase()
    if (!k || !v) continue
    if (k === 'text-align') {
      if (v === 'center' || v === 'right' || v === 'left' || v === 'justify') props.align = v
    } else if (k === 'font-style') props.italic = v === 'italic' || v === 'oblique'
    else if (k === 'font-weight') props.bold = v === 'bold' || parseInt(v, 10) >= 600
    else if (k === 'font-variant') props.smallcaps = v.includes('small-caps')
    else if (k === 'text-indent') props.noIndent = /^0/.test(v)
    else if (k === 'font-family') props.quoteFont = QUOTE_FONT_RE.test(v)
    else if (k === 'color') {
      const col = parseCssColor(v)
      if (col) props.color = col
    } else if (k === 'font-size') {
      if (v === 'smaller' || v === 'small') {
        props.smallerFont = true
        props.fontScale = 0.86
        props.fontPx = undefined
      } else if (v === 'x-small' || v === 'xx-small') {
        props.smallerFont = true
        props.fontScale = 0.8
        props.fontPx = undefined
      } else if (/^(?:medium|normal|larger|x?-?large|xx-large)$/.test(v)) {
        props.smallerFont = false
        props.fontScale = undefined
        props.fontPx = undefined
      } else {
        const m = v.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(em|rem|%|px|pt)$/)
        if (m) {
          const n = parseFloat(m[1])
          const unit = m[2]
          if (unit === '%') {
            props.smallerFont = n >= 55 && n <= 96
            props.fontScale = props.smallerFont ? clampQuoteScale(n / 100) : undefined
            props.fontPx = undefined
          } else if (unit === 'em' || unit === 'rem') {
            props.smallerFont = n >= 0.55 && n <= 0.96
            props.fontScale = props.smallerFont ? clampQuoteScale(n) : undefined
            props.fontPx = n > 0.96 ? n * 16 : undefined
          } else {
            props.smallerFont = undefined
            props.fontScale = undefined
            props.fontPx = n > 0 ? (unit === 'pt' ? n * (4 / 3) : n) : undefined
          }
        } else {
          props.smallerFont = false
          props.fontScale = undefined
          props.fontPx = undefined
        }
      }
    } else if (k === 'margin') {
      const sides = boxSides(v)
      if (sides) {
        props.marginLeftInset = isPositiveInset(sides.left)
        props.marginRightInset = isPositiveInset(sides.right)
        props.centeredAuto = sides.left === 'auto' && sides.right === 'auto'
      }
    } else if (k === 'margin-left') {
      props.marginLeftInset = isPositiveInset(v)
      if (v !== 'auto') props.centeredAuto = false
    } else if (k === 'margin-right') {
      props.marginRightInset = isPositiveInset(v)
      if (v !== 'auto') props.centeredAuto = false
    } else if (k === 'padding') {
      const sides = boxSides(v)
      if (sides) {
        props.paddingLeftInset = isPositiveInset(sides.left)
        props.paddingRightInset = isPositiveInset(sides.right)
      }
    } else if (k === 'padding-left') props.paddingLeftInset = isPositiveInset(v)
    else if (k === 'padding-right') props.paddingRightInset = isPositiveInset(v)
    else if (k === 'border') {
      const vis = isBorderVisible(v)
      props.borderLeft = vis
      props.borderTopBottom = vis
    } else if (k === 'border-top' || k === 'border-bottom') {
      if (isBorderVisible(v)) props.borderTopBottom = true
    } else if (k === 'border-left' || k === 'border-left-style') {
      props.borderLeft = isBorderVisible(v)
    } else if (k === 'border-left-width') {
      props.borderLeft = isPositiveBorderWidth(v) || /^(thin|medium|thick)$/.test(v)
    } else if (k === 'border-width') {
      const sides = boxSides(v)
      if (sides) {
        const left = isPositiveBorderWidth(sides.left) || /^(thin|medium|thick)$/.test(sides.left)
        const tb = isPositiveBorderWidth(sides.top) || isPositiveBorderWidth(sides.bottom) ||
          /^(thin|medium|thick)$/.test(sides.top) || /^(thin|medium|thick)$/.test(sides.bottom)
        props.borderLeft = left
        if (tb) props.borderTopBottom = true
      }
    } else if (k === 'width' || k === 'height') {
      const dim = parseCssSize(v)
      if (dim?.auto) {
        if (k === 'width') props.widthEm = undefined
        else props.heightEm = undefined
        props.imageBlock = false
      } else if (dim?.block) {
        props.imageBlock = true
        if (k === 'width') props.widthEm = undefined
        else props.heightEm = undefined
      } else if (dim?.em) {
        if (k === 'width') props.widthEm = dim.em
        else props.heightEm = dim.em
        props.imageBlock = false
      }
    } else if (k === 'max-width' || k === 'max-height') {
      const dim = parseCssSize(v)
      // `max-width: 100%` is a generic responsive guard in EPUB stylesheets, not a block-figure signal.
      if (dim?.em) {
        if (k === 'max-width') props.widthEm = props.widthEm ? Math.min(props.widthEm, dim.em) : dim.em
        else props.heightEm = props.heightEm ? Math.min(props.heightEm, dim.em) : dim.em
      }
    } else if (k === 'display') {
      if (v === 'block') { props.displayBlock = true; props.displayInline = false }
      else if (v === 'inline' || v === 'inline-block') { props.displayInline = true; props.displayBlock = false; props.centeredAuto = false }
    } else if (k === 'float') {
      props.floated = v === 'left' || v === 'right'
    } else if (k === 'vertical-align') {
      const valign = parseVerticalAlign(v)
      if (valign) props.valign = valign
    }
  }
  return props
}

function parseSelectorPart(token: string): SelectorPart | null {
  let rest = token.trim()
  if (!rest) return null
  let tag: string | undefined
  const tagMatch = rest.match(/^[a-z][a-z0-9]*/i)
  if (tagMatch) {
    tag = tagMatch[0].toLowerCase()
    rest = rest.slice(tagMatch[0].length)
  }
  let id: string | undefined
  let classes: string[] | undefined
  while (rest) {
    const sub = rest.match(/^([.#])([\w-]+)/)
    if (!sub) return null
    if (sub[1] === '#') id = sub[2]
    else (classes ??= []).push(sub[2])
    rest = rest.slice(sub[0].length)
  }
  if (!tag && !classes?.length && !id) return null
  return { tag, classes, id }
}

function matchPart(el: Element, part: SelectorPart): boolean {
  if (part.tag && local(el) !== part.tag) return false
  if (part.id && el.getAttribute('id') !== part.id) return false
  if (part.classes?.length) {
    const classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean)
    if (part.classes.some((c) => !classes.includes(c))) return false
  }
  return true
}

function matchRule(el: Element, rule: CssRule): boolean {
  const last = rule.parts.length - 1
  if (!matchPart(el, rule.parts[last])) return false
  if (last === 0) return true
  let cur: Element | null = el.parentElement
  for (let i = last - 1; i >= 0; i--) {
    const part = rule.parts[i]
    if (rule.direct[i]) {
      if (!cur || !matchPart(cur, part)) return false
      cur = cur.parentElement
    } else {
      while (cur && !matchPart(cur, part)) cur = cur.parentElement
      if (!cur) return false
      cur = cur.parentElement
    }
  }
  return true
}

function parseCss(css: string): CssRule[] {
  const rules: CssRule[] = []
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const re = /([^{}@]+)\{([^}]*)\}/g
  let m: RegExpExecArray | null
  let order = 0
  while ((m = re.exec(clean))) {
    const props = parseDecls(m[2])
    if (!Object.keys(props).length) continue
    for (const rawSel of m[1].split(',')) {
      const normalized = rawSel.trim().replace(/\s*>\s*/g, ' > ')
      if (!normalized) continue
      const tokens = normalized.split(/\s+/)
      const parts: SelectorPart[] = []
      const direct: boolean[] = []
      let valid = true
      let pendingDirect = false
      for (const tok of tokens) {
        if (tok === '>') {
          if (!parts.length || pendingDirect) { valid = false; break }
          pendingDirect = true
          continue
        }
        const part = parseSelectorPart(tok)
        if (!part) { valid = false; break }
        if (parts.length) direct.push(pendingDirect)
        parts.push(part)
        pendingDirect = false
      }
      if (!valid || pendingDirect || !parts.length) continue
      const spec = parts.reduce((sum, p) => sum + (p.id ? 10000 : 0) + (p.classes?.length ?? 0) * 100 + (p.tag ? 1 : 0), 0)
      rules.push({ parts, direct, spec, order: order++, props })
    }
  }
  return rules
}

function styleFor(el: Element, rules: CssRule[]): CssProps {
  const out: CssProps = {}
  const tagName = local(el)
  if (tagName === 'small') {
    out.smallerFont = true
    out.fontScale = 0.86
  } else if (tagName === 'font') {
    const fc = el.getAttribute('color')
    if (fc) {
      const col = parseCssColor(fc)
      if (col) out.color = col
    }
    const face = el.getAttribute('face')
    if (face && QUOTE_FONT_RE.test(face)) out.quoteFont = true
    const fsz = el.getAttribute('size')?.trim()
    if (fsz === '-1' || fsz === '-2' || fsz === '1' || fsz === '2') {
      out.smallerFont = true
      out.fontScale = fsz === '-2' || fsz === '1' ? 0.8 : 0.86
    }
  }
  let blockSpec = -1
  const apply = (props: CssProps, spec: number) => {
    Object.assign(out, props)
    if (props.displayBlock || props.centeredAuto) blockSpec = spec
    else if (
      blockSpec >= 0 &&
      spec > blockSpec &&
      ((props.widthEm !== undefined && props.widthEm <= MAX_INLINE_IMAGE_EM) ||
        (props.heightEm !== undefined && props.heightEm <= MAX_INLINE_IMAGE_EM))
    ) {
      // A higher-specificity rule setting glyph dimensions (e.g. `.zy { width: 1em }`)
      // overrides a generic `img { display: block; margin: auto }` reset even without `display: inline`.
      out.displayBlock = false
      out.centeredAuto = false
    }
  }
  const matched = rules.filter((r) => matchRule(el, r))
  matched.sort((a, b) => a.spec - b.spec || a.order - b.order)
  for (const r of matched) apply(r.props, r.spec)
  const inline = el.getAttribute('style')
  if (inline) apply(parseDecls(inline), Number.POSITIVE_INFINITY)
  const align = el.getAttribute('align')?.toLowerCase()
  if (align === 'center' || align === 'right' || align === 'left' || align === 'justify') out.align = align
  return out
}

/* --------------------------- markup -> blocks ---------------------------- */

interface InlineStyle {
  footnote?: Footnote
  inlineQuote?: InlineQuoteStyle
  bold?: boolean
  italic?: boolean
  sup?: boolean
  mono?: boolean
  smallcaps?: boolean
}

function inlineQuoteEqual(a?: InlineQuoteStyle, b?: InlineQuoteStyle): boolean {
  return Boolean(a) === Boolean(b) && a?.color === b?.color && a?.scale === b?.scale && Boolean(a?.quoteFont) === Boolean(b?.quoteFont)
}

const BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'hr', 'table',
  'tr', 'section', 'article', 'header', 'footer', 'figure', 'figcaption', 'aside', 'dl', 'dt', 'dd',
  'nav', 'body', 'tbody', 'thead', 'tfoot', 'td', 'th', 'main', 'address',
])
const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'meta', 'link', 'noscript', 'svg_defs'])

interface Ctx {
  basePath: string
  rules: CssRule[]
  footnotes?: WeakMap<Element, Footnote>
  definitions?: WeakMap<Element, string>
}

const CJK_CH = /[\u2e80-\u9fff\uac00-\ud7ff\uf900-\ufaff\uff00-\uffef]/u

/** Source line breaks collapse to a space, which must not appear between ideographs. */
function rewriteRun(run: TextRun, re: RegExp, replace: (...args: any[]) => string) {
  const edits: { start: number; end: number; length: number }[] = []
  const original = run.text
  run.text = original.replace(re, (...args) => {
    const replacement = replace(...args)
    const start = args[args.length - 2] as number
    edits.push({ start, end: start + args[0].length, length: replacement.length })
    return replacement
  })
  if (run.breaks) run.breaks = run.breaks.map((offset) => {
    let delta = 0
    for (const edit of edits) {
      if (offset <= edit.start) break
      if (offset < edit.end) return edit.start + delta + Math.min(offset - edit.start, edit.length)
      delta += edit.length - (edit.end - edit.start)
    }
    return offset + delta
  })
}

function squeezeCjkSpaces(b: Block) {
  let prevTail = ''
  for (const r of b.runs) {
    rewriteRun(r, /(\S) +(?=\S)/gu, (m, a: string, off: number, whole: string) => (CJK_CH.test(a) && CJK_CH.test(whole[off + m.length]) ? a : m))
    if (r.text.startsWith(' ') && prevTail && CJK_CH.test(prevTail) && CJK_CH.test(r.text[1] || '')) rewriteRun(r, /^ /, () => '')
    prevTail = r.text.slice(-1)
  }
}

const EXCLUDED_SEMANTIC_ROLES = /\b(?:toc|landmarks|page-list|footnotes?|endnotes?|rearnote|note|copyright-page|cover|titlepage|colophon|index|glossary|bibliography)\b/i
const EXCLUDED_QUOTE_CLASSES = /\b(?:toc|landmarks|page-list|footnotes?|endnotes?|rearnote|copyright-page|cover|titlepage|colophon|index|glossary|bibliography)\b/i
const NON_QUOTE_DESCENDANTS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'img', 'image', 'svg', 'table', 'ul', 'ol', 'nav', 'blockquote', 'figure', 'pre',
])

function elementSemantics(el: Element) {
  return {
    type: el.getAttribute('epub:type') || el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '',
    role: el.getAttribute('role') || '',
    cls: el.getAttribute('class') || '',
  }
}

function isExcludedFromCssQuote(el: Element) {
  const { type, role, cls } = elementSemantics(el)
  return EXCLUDED_SEMANTIC_ROLES.test(`${type} ${role}`) || EXCLUDED_QUOTE_CLASSES.test(cls)
}

const COMMENTARY_CLASSES_RE =
  /\b(?:pizhu|jiazhu|meipi|cepi|jiapi|zhipi|qiapi|comment|commentary|annotation|gloss|inline-quote)\b/i
const NON_COMMENTARY_CLASSES_RE =
  /\b(?:caption|figcaption|footer|copyright|noteref|footnote-mark|footnote|endnote|dropcap|initial)\b/i

function convertChapter(doc: Document, ctx: Ctx): Block[] {
  const blocks: Block[] = []
  let cur: Block | null = null
  let pendingIds: string[] = []
  let activeLiterary: Block['literary']
  let activeDefinition: string | undefined
  let nextGroup = 0
  let activeFlow: number | undefined
  let nextFlow = 0

  const body = descendants(doc, 'body')[0] || doc.documentElement
  const bodyCss = styleFor(body, ctx.rules)
  const baseParagraphCss = ctx.rules.reduce<CssProps>(
    (acc, r) => (r.parts.length === 1 && r.parts[0].tag === 'p' && !r.parts[0].classes?.length && !r.parts[0].id ? Object.assign(acc, r.props) : acc),
    {},
  )
  const bodyUsesQuoteFont = Boolean(baseParagraphCss.quoteFont ?? bodyCss.quoteFont)
  const baseFontPx = baseParagraphCss.fontPx ?? bodyCss.fontPx ?? 16
  const baseColor =
    baseParagraphCss.color && baseParagraphCss.color !== 'reset'
      ? baseParagraphCss.color
      : bodyCss.color && bodyCss.color !== 'reset'
        ? bodyCss.color
        : undefined
  const isSmallerSize = (css: CssProps): { smaller: boolean; scale?: number } => {
    if (css.smallerFont) return { smaller: true, scale: css.fontScale }
    if (css.fontPx && css.fontPx >= 8 && css.fontPx <= baseFontPx * 0.94) {
      return { smaller: true, scale: clampQuoteScale(css.fontPx / baseFontPx) }
    }
    return { smaller: false }
  }
  const hasStyledQuoteText = (css: CssProps) =>
    Boolean((css.quoteFont && !bodyUsesQuoteFont) || isSmallerSize(css).smaller || css.italic)

  const isCssQuoteBlock = (el: Element, css: CssProps): boolean => {
    const tag = local(el)
    if (tag !== 'div' && tag !== 'aside' && tag !== 'p') return false
    if (isExcludedFromCssQuote(el)) return false
    if (!el.textContent?.trim()) return false

    const hasLeftBorder = Boolean(css.borderLeft && !css.borderTopBottom)
    const insetLeft = Boolean(css.marginLeftInset || css.paddingLeftInset)
    const insetRight = Boolean(css.marginRightInset || css.paddingRightInset)

    if (tag === 'p') {
      if (hasLeftBorder) return true
      if (!insetLeft || !hasStyledQuoteText(css)) return false
      return css.align !== 'center' || Boolean(css.quoteFont && !bodyUsesQuoteFont)
    }

    for (const d of Array.from(el.getElementsByTagName('*'))) {
      const dt = local(d)
      if (NON_QUOTE_DESCENDANTS.has(dt) || ctx.definitions?.has(d) || isExcludedFromCssQuote(d)) return false
      const ds = elementSemantics(d)
      if (literaryRole(dt, ds.type, ds.role, ds.cls)) return false
    }
    if (hasLeftBorder) return true
    if (!insetLeft) return false
    if (hasStyledQuoteText(css)) return true
    if (!insetRight) return false

    const pEls = Array.from(el.getElementsByTagName('*')).filter((d) => local(d) === 'p' && d.textContent?.trim())
    if (!pEls.length) return false
    const pCssList = pEls.map((p) => styleFor(p, ctx.rules))
    if (!pCssList.some(hasStyledQuoteText)) return false
    let trailingRight = pCssList.length
    while (trailingRight > 0 && pCssList[trailingRight - 1].align === 'right') trailingRight--
    return trailingRight > 0 && pCssList.slice(0, trailingRight).every(hasStyledQuoteText)
  }

  const begin = (kind: BlockKind, extra: Partial<Block> = {}) => {
    flush()
    cur = { kind, flowId: activeFlow, footnoteDefinition: activeDefinition, runs: [], text: '', start: 0, literary: activeLiterary ? { ...activeLiterary } : undefined, ...extra }
    if (pendingIds.length) {
      cur.ids = pendingIds
      pendingIds = []
    }
    return cur
  }

  function flush() {
    const b = cur as Block | null
    cur = null
    if (!b) return
    if (b.kind !== 'img' && b.kind !== 'hr') {
      // trim whitespace at both ends
      while (b.runs.length && /^\s*$/.test(b.runs[0].text)) b.runs.shift()
      if (b.runs.length) rewriteRun(b.runs[0], /^\s+/, () => '')
      while (b.runs.length && /^\s*$/.test(b.runs[b.runs.length - 1].text)) b.runs.pop()
      if (b.runs.length) {
        const last = b.runs[b.runs.length - 1]
        rewriteRun(last, /\s+$/, () => '')
      }
      if (!b.runs.length && b.kind !== 'pre') {
        if (b.ids) pendingIds.push(...b.ids)
        return
      }
      if (b.kind !== 'pre') squeezeCjkSpaces(b)
      b.text = b.runs.map((r) => r.text).join('')
    }
    blocks.push(b)
  }

  const pushText = (text: string, st: InlineStyle, kind: BlockKind, align?: Align, noIndent?: boolean) => {
    const pre = kind === 'pre'
    let t = pre ? text : text.replace(/[\s\u00a0]+/g, (m) => (m.includes('\u00a0') && m.length === 1 ? '\u00a0' : ' '))
    if (!t) return
    if (!cur) {
      if (!pre && /^\s*$/.test(t)) return
      begin(kind, { align, noIndent })
    }
    const b = cur as Block
    if (!pre && b.runs.length === 0) t = t.replace(/^\s+/, '')
    const prev = b.runs[b.runs.length - 1]
    if (!pre && prev && prev.text.endsWith(' ') && t.startsWith(' ')) t = t.slice(1)
    if (!t) return
    const run: TextRun = { text: t }
    if (st.footnote) run.footnote = st.footnote
    if (st.inlineQuote) run.inlineQuote = st.inlineQuote
    if (st.bold) run.bold = true
    if (st.italic) run.italic = true
    if (st.sup) run.sup = true
    if (st.mono) run.mono = true
    if (st.smallcaps) run.smallcaps = true
    if (
      prev &&
      prev.footnote === run.footnote &&
      inlineQuoteEqual(prev.inlineQuote, run.inlineQuote) &&
      !!prev.bold === !!run.bold &&
      !!prev.italic === !!run.italic &&
      !!prev.sup === !!run.sup &&
      !!prev.mono === !!run.mono &&
      !!prev.smallcaps === !!run.smallcaps
    ) {
      prev.text += run.text
    } else b.runs.push(run)
  }

  const imageFrom = (el: Element): string | null => {
    const src =
      el.getAttribute('src') ||
      el.getAttribute('href') ||
      el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      el.getAttribute('xlink:href')
    return src ? resolvePath(ctx.basePath, src) : null
  }

  const adjacentMeaningful = (node: Node, dir: -1 | 1): Node | null => {
    let curNode: Node = node
    for (;;) {
      let sib = dir < 0 ? curNode.previousSibling : curNode.nextSibling
      while (sib) {
        if (sib.nodeType === 3) {
          if (sib.nodeValue && /\S/.test(sib.nodeValue)) return sib
        } else if (sib.nodeType === 1) {
          if (!SKIP_TAGS.has(local(sib as Element))) return sib
        }
        sib = dir < 0 ? sib.previousSibling : sib.nextSibling
      }
      const parent: Element | null = curNode.parentElement
      if (!parent || BLOCK_TAGS.has(local(parent))) return null
      curNode = parent
    }
  }

  const startsOrEndsWithBreak = (node: Node, dir: -1 | 1): boolean => {
    const adj = adjacentMeaningful(node, dir)
    if (!adj) return false
    if (adj.nodeType === 1) return local(adj as Element) === 'br'
    return false
  }

  const nextHasLeadingSpace = (el: Element): boolean => {
    let curNode: Node = el
    for (;;) {
      let sib = curNode.nextSibling
      while (sib) {
        if (sib.nodeType === 3) {
          const v = sib.nodeValue || ''
          if (!v) { sib = sib.nextSibling; continue }
          return /^\s/.test(v)
        }
        if (sib.nodeType === 1) {
          const tagName = local(sib as Element)
          if (SKIP_TAGS.has(tagName)) { sib = sib.nextSibling; continue }
          if (tagName === 'br' || BLOCK_TAGS.has(tagName)) return false
          const text = sib.textContent || ''
          if (text) return /^\s/.test(text)
        }
        sib = sib.nextSibling
      }
      const parent: Element | null = curNode.parentElement
      if (!parent || BLOCK_TAGS.has(local(parent))) return false
      curNode = parent
    }
  }

  const applyHtmlDims = (el: Element, props: CssProps) => {
    const w = el.getAttribute('width')
    const h = el.getAttribute('height')
    if (w) {
      const d = parseCssSize(w, 'px')
      if (d?.block) { props.imageBlock = true; props.widthEm = undefined }
      else if (d?.em) { props.widthEm = d.em; props.imageBlock = false }
    }
    if (h) {
      const d = parseCssSize(h, 'px')
      if (d?.block) { props.imageBlock = true; props.heightEm = undefined }
      else if (d?.em) { props.heightEm = d.em; props.imageBlock = false }
    }
  }

  const imageHintFor = (el: Element, tag: string, css: CssProps): InlineImageHint => {
    const eff: CssProps = {}
    if (tag === 'image' && el.parentElement && local(el.parentElement) === 'svg') {
      applyHtmlDims(el.parentElement, eff)
      Object.assign(eff, styleFor(el.parentElement, ctx.rules))
    }
    applyHtmlDims(el, eff)
    Object.assign(eff, css)
    const block = Boolean(eff.displayBlock || eff.floated || (!eff.displayInline && eff.centeredAuto) || eff.imageBlock)
    const inline = !block && (eff.widthEm !== undefined || eff.heightEm !== undefined)
    const hint: InlineImageHint = {}
    if (inline) hint.inline = true
    if (block) hint.block = true
    if (!block && eff.widthEm !== undefined) hint.widthEm = eff.widthEm
    if (!block && eff.heightEm !== undefined) hint.heightEm = eff.heightEm
    if (eff.valign) hint.valign = eff.valign
    if (startsOrEndsWithBreak(el, -1) || startsOrEndsWithBreak(el, 1)) hint.isolated = true
    const prevRunText = cur?.runs.at(-1)?.text ?? ''
    if (prevRunText && /[ \t\u00a0]$/.test(prevRunText)) hint.spaceBefore = true
    if (nextHasLeadingSpace(el)) hint.spaceAfter = true
    return hint
  }

  function walk(...args: Parameters<typeof walkNode>) {
    const previous = activeDefinition
    const previousFlow = activeFlow
    const node = args[0]
    if (node.nodeType === 1) activeDefinition = ctx.definitions?.get(node as Element) ?? previous
    if (node.nodeType === 1 && /^(p|li|h[1-6]|pre|blockquote)$/.test(local(node as Element))) activeFlow = ++nextFlow
    try { walkNode(...args) } finally { activeDefinition = previous; activeFlow = previousFlow }
  }

  function walkNode(
    node: Node,
    st: InlineStyle,
    kind: BlockKind,
    align: Align | undefined,
    noIndent: boolean | undefined,
    listCounter: { n: number; ordered: boolean } | null,
  ) {
    if (node.nodeType === 3) {
      pushText(node.nodeValue || '', st, kind, align, noIndent)
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = local(el)
    if (SKIP_TAGS.has(tag)) return
    const css = styleFor(el, ctx.rules)
    const id = el.getAttribute('id')
    if (id) {
      if (cur) (cur.ids ||= []).push(id)
      else pendingIds.push(id)
    }

    if (tag === 'img' || tag === 'image') {
      const path = imageFrom(el)
      if (path) {
        const hint = imageHintFor(el, tag, css)
        const inlineQuote = st.inlineQuote && !hint.block && !hint.isolated ? st.inlineQuote : undefined
        begin('img', {
          img: {
            path,
            alt: el.getAttribute('alt') || '',
            footnote: st.footnote,
            ...hint,
            ...(inlineQuote ? { inlineQuote } : {}),
          },
          align: 'center',
        })
        flush()
      }
      return
    }
    if (tag === 'br') {
      if (cur) {
        pushText('\n', st, kind, align, noIndent)
        const run = (cur as Block).runs.at(-1)
        if (run) (run.breaks ||= []).push(run.text.length)
      }
      return
    }
    if (tag === 'hr') {
      begin('hr')
      flush()
      return
    }

    const nextSt: InlineStyle = { ...st }
    const footnote = ctx.footnotes?.get(el)
    if (footnote) nextSt.footnote = footnote
    if (tag === 'b' || tag === 'strong' || /^h[1-6]$/.test(tag) === false && css.bold) nextSt.bold = true
    if (tag === 'i' || tag === 'em' || tag === 'cite' || tag === 'dfn' || tag === 'var' || css.italic) nextSt.italic = true
    if (css.italic === false && tag !== 'i' && tag !== 'em') nextSt.italic = false
    if (tag === 'sup') nextSt.sup = true
    // Legacy EPUBs wrap quoted prose in <tt> for a contrasting typeface. Let the
    // reader's font choice win there, while explicit code keeps its monospace semantics.
    const quotedProse = kind === 'quote' || activeLiterary?.role === 'quote'
    if (tag === 'pre' || tag === 'code' || tag === 'kbd' || tag === 'samp' || (tag === 'tt' && !quotedProse)) nextSt.mono = true
    if (css.smallcaps) nextSt.smallcaps = true

    const resolveInlineQuote = (targetKind: BlockKind, isBlock: boolean, blockCls: string): InlineQuoteStyle | undefined => {
      if (activeDefinition || targetKind === 'pre' || /^h[1-6]$/.test(targetKind)) return undefined
      if (nextSt.footnote || tag === 'sup' || tag === 'sub' || css.valign === 'super' || css.valign === 'sub' || css.floated) {
        return st.inlineQuote
      }
      if (isBlock && (targetKind === 'quote' || activeLiterary)) return st.inlineQuote
      if (NON_COMMENTARY_CLASSES_RE.test(blockCls) || tag === 'figcaption' || el.closest('figure, figcaption') || isExcludedFromCssQuote(el)) {
        return st.inlineQuote
      }
      if (isBlock) {
        if (tag !== 'p' && tag !== 'li' && tag !== 'div' && tag !== 'aside') return st.inlineQuote
        if (css.align === 'center' || css.align === 'right') return st.inlineQuote
      }
      const isLink = !isBlock && tag === 'a' && el.hasAttribute('href')
      const inkColor = isLink ? undefined : toPaperInkColor(css.color, baseColor)
      const hasQuoteFont = Boolean(css.quoteFont && !bodyUsesQuoteFont)
      const smallerInfo = isLink ? { smaller: false } : isSmallerSize(css)
      const hasSmaller = isBlock ? Boolean(smallerInfo.smaller && !baseParagraphCss.smallerFont) : Boolean(smallerInfo.smaller)
      const explicitInline = (!isBlock && tag === 'q') || COMMENTARY_CLASSES_RE.test(blockCls)
      if (explicitInline || inkColor || hasQuoteFont || hasSmaller) {
        const color = inkColor ?? st.inlineQuote?.color
        const scale = smallerInfo.scale ?? st.inlineQuote?.scale ?? 0.88
        return { ...(color ? { color } : {}), scale, quoteFont: true }
      }
      return st.inlineQuote
    }

    if (BLOCK_TAGS.has(tag)) {
      flush()
      const inherited = activeLiterary
      const { type, role, cls } = elementSemantics(el)
      const semanticRole = literaryRole(tag, type, role, cls)
        ?? (!inherited && !activeDefinition && isCssQuoteBlock(el, css) ? 'quote' : undefined)
      if (semanticRole) activeLiterary = { role: semanticRole, group: inherited?.group ?? ++nextGroup }
      else if (tag === 'footer' && inherited) activeLiterary = { ...inherited, role: 'attribution' }
      let k: BlockKind = kind
      let counter = listCounter
      let al = css.align ?? align
      if (/^h[1-3]$/.test(tag)) {
        k = tag as BlockKind
        al = css.align ?? 'center'
      } else if (/^h[4-6]$/.test(tag)) {
        k = 'h3'
        al = css.align ?? 'center'
      } else if (tag === 'blockquote' || semanticRole === 'quote') k = 'quote'
      else if (tag === 'pre') k = 'pre'
      else if (tag === 'ul' || tag === 'ol') {
        counter = { n: 0, ordered: tag === 'ol' }
        flush()
      } else if (tag === 'li') {
        k = 'li'
        flush()
      }
      nextSt.inlineQuote = resolveInlineQuote(k, true, cls)
      const noInd = css.noIndent ?? noIndent
      flush()
      if (tag === 'li' && counter) {
        counter.n++
        begin('li', { marker: counter.ordered ? `${counter.n}.` : '•', align: al })
      } else if (['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'dt', 'dd', 'figcaption', 'td', 'th'].includes(tag)) {
        begin(k, { align: al, noIndent: noInd })
      }
      for (const c of Array.from(el.childNodes)) walk(c, nextSt, k, al, noInd, counter)
      flush()
      activeLiterary = inherited
      return
    }
    nextSt.inlineQuote = resolveInlineQuote(kind, false, el.getAttribute('class') || '')
    for (const c of Array.from(el.childNodes)) walk(c, nextSt, kind, css.align ?? align, noIndent, listCounter)
  }

  walk(body, {}, 'p', undefined, undefined, null)
  flush()

  // compute offsets & fold id lists
  let off = 0
  for (const b of blocks) {
    b.start = off
    off += b.text.length + 1
  }
  annotateLiteraryBlocks(blocks)
  annotateChapterOpening(blocks)
  return blocks
}

/* ------------------------------ main parser ------------------------------ */

export async function parseEpub(data: Blob | ArrayBuffer): Promise<ParsedBook> {
  const zip = await JSZip.loadAsync(data)
  const readText = async (path: string) => {
    const f = zip.file(path) || zip.file(decodeURIComponent(path))
    return f ? f.async('string') : null
  }

  const containerXml = await readText('META-INF/container.xml')
  if (!containerXml) throw new Error(t("Not a valid EPUB: missing container.xml"))
  const container = parseXml(containerXml)
  const rootfile = descendants(container, 'rootfile')[0]?.getAttribute('full-path')
  if (!rootfile) throw new Error(t("Not a valid EPUB: no rootfile"))
  const opfText = await readText(rootfile)
  if (!opfText) throw new Error(t("Not a valid EPUB: OPF missing"))
  const opf = parseXml(opfText)
  const opfPath = rootfile

  const metaText = (name: string) => descendants(opf, name)[0]?.textContent?.trim() || ''
  const title = metaText('title') || 'Untitled'
  const author = descendants(opf, 'creator').map((e) => e.textContent?.trim()).filter(Boolean).join(', ')
  const language = metaText('language') || 'en'

  interface Item { id: string; href: string; path: string; type: string; props: string }
  const manifest = new Map<string, Item>()
  for (const it of descendants(opf, 'item')) {
    const href = it.getAttribute('href') || ''
    manifest.set(it.getAttribute('id') || '', {
      id: it.getAttribute('id') || '',
      href,
      path: resolvePath(opfPath, href),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    })
  }
  const spineEl = descendants(opf, 'spine')[0]
  const spineItems = spineEl
    ? children(spineEl, 'itemref')
        .map((r) => manifest.get(r.getAttribute('idref') || ''))
        .filter((x): x is Item => !!x && /x?html|xml/.test(x.type))
    : []

  // cover
  let coverItem = Array.from(manifest.values()).find((i) => i.props.includes('cover-image'))
  if (!coverItem) {
    const meta = descendants(opf, 'meta').find((m) => m.getAttribute('name') === 'cover')
    if (meta) coverItem = manifest.get(meta.getAttribute('content') || '')
  }
  if (!coverItem) coverItem = Array.from(manifest.values()).find((i) => /image/.test(i.type) && /cover/i.test(i.id + i.href))
  let cover: Blob | undefined
  if (coverItem) {
    const f = zip.file(coverItem.path)
    if (f) cover = new Blob([await f.async('arraybuffer')], { type: coverItem.type || 'image/jpeg' })
  }

  // Cache markup, including note documents outside the spine.
  const documents = new Map<string, Document | null>()
  const markupPaths = new Set(Array.from(manifest.values()).filter(i => /x?html|xml/.test(i.type)).map(i => i.path))
  const readDocument = async (path: string) => {
    if (!markupPaths.has(path)) return null
    if (!documents.has(path)) {
      const source = await readText(path)
      documents.set(path, source ? parseMarkup(source) : null)
    }
    return documents.get(path) ?? null
  }

  // Resolve every spine reference first, including references to an earlier spine document.
  const definitions = new WeakMap<Element, string>()
  const references = new Map<string, WeakMap<Element, Footnote>>()
  for (const item of spineItems) {
    const doc = await readDocument(item.path)
    if (doc) references.set(item.path, await resolveFootnotes(doc, item.path, resolvePath, readDocument, definitions))
  }
  // Plain-text footnote definitions are now extracted; drop non-spine DOMs before chapter conversion.
  const spinePaths = new Set(spineItems.map((i) => i.path))
  for (const path of documents.keys()) {
    if (!spinePaths.has(path)) documents.delete(path)
  }

  // chapters
  const chapters: Chapter[] = []
  const hrefToChapter = new Map<string, number>()
  const cssCache = new Map<string, CssRule[]>()
  for (const item of spineItems) {
    const doc = await readDocument(item.path)
    if (!doc) continue
    let rules: CssRule[] = []
    for (const l of descendants(doc, 'link')) {
      const href = l.getAttribute('href')
      if (!href || !/stylesheet/i.test(l.getAttribute('rel') || '')) continue
      const p = resolvePath(item.path, href)
      if (!cssCache.has(p)) cssCache.set(p, parseCss((await readText(p)) || ''))
      rules = rules.concat(cssCache.get(p)!)
    }
    for (const s of descendants(doc, 'style')) rules = rules.concat(parseCss(s.textContent || ''))
    const original = convertChapter(doc, { basePath: item.path, rules })
    const footnotes = references.get(item.path)
    const annotated = convertChapter(doc, { basePath: item.path, rules, footnotes, definitions })
    // Release parsed DOM incrementally so large multi-hundred-chapter EPUBs do not retain every tree in RAM.
    documents.delete(item.path)
    // Adding link metadata must never move saved marks or indexed citation offsets.
    const blocks = original.length === annotated.length && original.every((b, i) => b.text === annotated[i].text && b.start === annotated[i].start) ? annotated : original
    if (!blocks.length) continue
    const last = blocks[blocks.length - 1]
    const idx = chapters.length
    chapters.push({
      index: idx,
      href: item.path,
      title: '',
      blocks,
      textLength: last.start + last.text.length,
    })
    hrefToChapter.set(item.path, idx)
  }
  if (!chapters.length) throw new Error(t("This EPUB has no readable text"))
  // Hide definitions only when an actual, visible reference survived conversion.
  const reachable = new Set(chapters.flatMap(c => c.blocks.filter(b => !b.footnoteDefinition).flatMap(b => [
    ...b.runs.flatMap(r => r.footnote ? [r.footnote.id] : []),
    ...(b.img?.footnote ? [b.img.footnote.id] : []),
  ])))
  for (const c of chapters) for (const b of c.blocks) {
    if (b.footnoteDefinition && !reachable.has(b.footnoteDefinition)) delete b.footnoteDefinition
  }

  // table of contents
  const toc: TocItem[] = []
  const navItem = Array.from(manifest.values()).find((i) => i.props.includes('nav'))
  const ncxItem = (spineEl && manifest.get(spineEl.getAttribute('toc') || '')) || Array.from(manifest.values()).find((i) => i.type.includes('ncx'))
  const addToc = (label: string, href: string, level: number, from: string) => {
    const path = resolvePath(from, href)
    const ch = hrefToChapter.get(path)
    if (ch === undefined) return
    const frag = href.includes('#') ? href.split('#')[1] : ''
    let block: number | undefined
    if (frag) {
      const bi = chapters[ch].blocks.findIndex((b) => b.ids?.includes(frag))
      if (bi > 0) block = bi
    }
    let anchor = frag
    try { anchor = decodeURIComponent(frag) } catch { /* preserve malformed publisher escapes */ }
    toc.push({ href: path + (anchor ? '#' + anchor : ''), title: label.replace(/\s+/g, ' ').trim(), chapter: ch, block, level })
  }
  if (navItem) {
    const t = await readText(navItem.path)
    if (t) {
      const nav = parseMarkup(t)
      const navEl = descendants(nav, 'nav').find((n) => (n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '').includes('toc')) || descendants(nav, 'nav')[0]
      const walkList = (ol: Element, level: number) => {
        for (const li of children(ol, 'li')) {
          const a = children(li, 'a')[0] || children(li, 'span')[0]
          if (a?.getAttribute('href')) addToc(a.textContent || '', a.getAttribute('href')!, level, navItem.path)
          for (const sub of children(li, 'ol')) walkList(sub, level + 1)
        }
      }
      const ol = navEl && children(navEl, 'ol')[0]
      if (ol) walkList(ol, 0)
    }
  }
  if (!toc.length && ncxItem) {
    const t = await readText(ncxItem.path)
    if (t) {
      const ncx = parseXml(t)
      const walkPoints = (parent: Element, level: number) => {
        for (const np of children(parent, 'navpoint')) {
          const label = children(np, 'navlabel')[0]?.textContent || ''
          const src = children(np, 'content')[0]?.getAttribute('src')
          if (src) addToc(label, src, level, ncxItem.path)
          walkPoints(np, level + 1)
        }
      }
      const map = descendants(ncx, 'navMap')[0]
      if (map) walkPoints(map, 0)
    }
  }
  if (!toc.length) {
    chapters.forEach((c, i) => {
      const h = c.blocks.find((b) => b.kind.startsWith('h'))
      toc.push({ title: h?.text.replace(/\s+/g, ' ') || `Section ${i + 1}`, chapter: i, level: 0, href: c.href })
    })
  }
  for (const t of toc) {
    const ch = chapters[t.chapter]
    if (!ch.title) ch.title = t.title
  }
  chapters.forEach((c, i) => {
    if (!c.title) c.title = c.blocks.find((b) => b.kind.startsWith('h'))?.text || `Section ${i + 1}`
  })

  return {
    meta: { title, author, language },
    chapters,
    toc,
    cover,
    async getImage(path: string) {
      const f = zip.file(path) || zip.file(decodeURIComponent(path))
      if (!f) return null
      const buf = await f.async('arraybuffer')
      const ext = path.split('.').pop()?.toLowerCase() || ''
      const type = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'svg' ? 'image/svg+xml' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
      return new Blob([buf], { type })
    },
  }
}
