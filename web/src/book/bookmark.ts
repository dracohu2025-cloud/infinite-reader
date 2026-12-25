export type BookmarkDesignId = 'crimson-sunbird'
export type BookmarkPlacement = 'tucked' | 'desk'
export type BookmarkEdge = 'head' | 'fore'

export interface BookmarkDesign {
  id: BookmarkDesignId
  latinName: string
  zhName: string
  enName: string
  /** World-space dimensions relative to BOOK (W=6.4, H=9.2). Matches 520×1118 crop. */
  width: number
  height: number
  thickness: number
  /** Length extending beyond the head (top) edge when tucked. */
  peekHead: number
  /** Length extending beyond the fore (outer) edge when tucked. */
  peekFore: number
  /** Extra outward slide distance on hover while tucked. */
  hoverSlide: number
}

export const BOOKMARK_DESIGNS: Readonly<Record<BookmarkDesignId, BookmarkDesign>> = {
  'crimson-sunbird': {
    id: 'crimson-sunbird',
    latinName: 'Aethopyga siparaja',
    zhName: '黄腰太阳鸟',
    enName: 'Crimson Sunbird',
    width: 2.08,
    height: 4.0,
    thickness: 0.024,
    peekHead: 1.46,
    peekFore: 1.15,
    hoverSlide: 0.42,
  },
}

export const DEFAULT_BOOKMARK_DESIGN: BookmarkDesignId = 'crimson-sunbird'
export const BOOKMARK_STATE_KEY = 'bookmark'

export interface Bookmark {
  designId: BookmarkDesignId
  /** Stable logical content anchor (chapter index + character offset). */
  chapter: number
  start: number
  /** Optional 1-based physical PDF page anchor for fixed-layout Original PDFs. */
  pdfPage?: number
  /** Whether tucked into the book edge (non-obstructing) or pulled out onto the page/desk. */
  placement: BookmarkPlacement
  /** Edge used when tucked ('head' = top edge, 'fore' = outer edge). */
  edge: BookmarkEdge
  /** Normalized position [0..1] along the tucked edge (0 = spine/top, 1 = outer/bottom). */
  edgePos: number
  /** World-space x, y, and subtle resting angle when pulled out (`placement === 'desk'`). */
  x: number
  y: number
  rot: number
  updatedAt: number
}

export interface BookmarkBookGeometry {
  W: number
  H: number
  tb: number
  t: number
  N: number
  nL: number
  zh: number
  psi: number
  groupX: number
  singlePage?: boolean
  desktopSingleSheet?: boolean
  profile?: (h: number, ax: number) => number
}

export interface BookmarkWorldPose {
  x: number
  y: number
  z: number
  rotZ: number
  rotY: number
  /** Whether the bookmark rides inside the resting stack (under upper leaves) vs flat in the open. */
  tucked: boolean
  /** Physical side (-1 = left stack, 1 = right stack). */
  side: 1 | -1
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

export const MIN_BOOKMARK_HEAD_POS = 0.2
export const MAX_BOOKMARK_HEAD_POS = 0.82
export const DEFAULT_BOOKMARK_HEAD_POS = 0.205
/** Resting opacity for the lower portion of the bookmark draped over active page text. */
export const BOOKMARK_PAGE_GHOST_ALPHA = 0.15
/** Resting opacity when the user manually places the bookmark anywhere over an open spread. */
export const BOOKMARK_ON_PAGE_ALPHA = 0.24

/**
 * Sample the highest point of both curved page stacks beneath the horizontal span of the card
 * so a flat rigid bookmark never clips into thick books around the spine gutter dip.
 */
function maxStackSurfaceUnderCard(
  worldX: number,
  worldY: number,
  cardSpanX: number,
  cardSpanY: number,
  geom: Pick<BookmarkBookGeometry, 'W' | 'H' | 'tb' | 't' | 'N' | 'nL' | 'groupX' | 'psi' | 'profile'>,
): number | null {
  const zFn = geom.profile ?? ((h: number) => h)
  const bx = worldX - geom.groupX
  const halfX = cardSpanX * 0.5
  const halfY = cardSpanY * 0.5
  const isClosed = geom.psi < Math.PI * 0.45
  if (isClosed) {
    const overClosed = bx + halfX > -0.1 && bx - halfX < geom.W + 0.1 && Math.abs(worldY) < geom.H / 2 + halfY
    if (!overClosed) return null
    return geom.tb * 2 + geom.t * geom.N
  }
  if (Math.abs(worldY) >= geom.H / 2 + halfY || bx + halfX <= -geom.W - 0.1 || bx - halfX >= geom.W + 0.1) {
    return null
  }
  const minBx = bx - halfX
  const maxBx = bx + halfX
  let highest = 0
  let found = false
  // Page height rises monotonically away from the spine gutter, so checking the outermost overlapped X
  // on each stack bounds the entire curved surface beneath the bookmark.
  if (maxBx > 0) {
    const rightOuter = clamp(maxBx, 0, geom.W)
    highest = Math.max(highest, zFn(geom.tb + geom.t * (geom.N - geom.nL), rightOuter))
    found = true
  }
  if (minBx < 0) {
    const leftOuter = clamp(-minBx, 0, geom.W)
    highest = Math.max(highest, zFn(geom.tb + geom.t * geom.nL, leftOuter))
    found = true
  }
  return found ? highest : null
}

/** Whether a flat-placed bookmark overlaps the visible open pages (rather than sitting off on the desk). */
export function isBookmarkOverOpenPages(
  worldX: number,
  worldY: number,
  geom: Pick<BookmarkBookGeometry, 'W' | 'H' | 'groupX' | 'psi'>,
  designId: BookmarkDesignId = DEFAULT_BOOKMARK_DESIGN,
): boolean {
  if (geom.psi < Math.PI * 0.85) return false
  const d = BOOKMARK_DESIGNS[designId]
  const bx = worldX - geom.groupX
  return Math.abs(bx) < geom.W + d.width * 0.35 && Math.abs(worldY) < geom.H * 0.5 + d.height * 0.25
}

export function clampEdgePos(edge: BookmarkEdge, pos: number): number {
  if (!Number.isFinite(pos)) return edge === 'head' ? DEFAULT_BOOKMARK_HEAD_POS : 0.24
  return edge === 'head' ? clamp(pos, MIN_BOOKMARK_HEAD_POS, MAX_BOOKMARK_HEAD_POS) : clamp(pos, 0.16, 0.84)
}

/** Whether the bookmark's exact logical page is currently face-up on the open spread. */
export function isBookmarkPageVisible(
  bookmarkPage: number | null,
  visiblePages: { left: number; right: number },
): boolean {
  if (bookmarkPage === null || bookmarkPage < 0) return false
  return bookmarkPage === visiblePages.left || bookmarkPage === visiblePages.right
}

export function createBookmark(anchor: { chapter: number; start: number; pdfPage?: number }, opts?: Partial<Pick<Bookmark, 'edge' | 'edgePos' | 'placement' | 'x' | 'y' | 'rot' | 'designId'>>): Bookmark {
  const edge = opts?.edge === 'fore' ? 'fore' : 'head'
  return {
    designId: opts?.designId && opts.designId in BOOKMARK_DESIGNS ? opts.designId : DEFAULT_BOOKMARK_DESIGN,
    chapter: Math.max(0, Math.trunc(anchor.chapter)),
    start: Math.max(0, Math.trunc(anchor.start)),
    ...(typeof anchor.pdfPage === 'number' && Number.isInteger(anchor.pdfPage) && anchor.pdfPage >= 1 ? { pdfPage: anchor.pdfPage } : {}),
    placement: opts?.placement === 'desk' ? 'desk' : 'tucked',
    edge,
    edgePos: clampEdgePos(edge, opts?.edgePos ?? (edge === 'head' ? DEFAULT_BOOKMARK_HEAD_POS : 0.24)),
    x: Number.isFinite(opts?.x) ? opts!.x! : 8.32,
    y: Number.isFinite(opts?.y) ? opts!.y! : 0.15,
    rot: Number.isFinite(opts?.rot) ? clamp(opts!.rot!, -Math.PI, Math.PI) : -0.065,
    updatedAt: Date.now(),
  }
}

export function normalizeBookmark(raw: unknown): Bookmark | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.chapter !== 'number' || !Number.isInteger(r.chapter) || r.chapter < 0) return null
  if (typeof r.start !== 'number' || !Number.isInteger(r.start) || r.start < 0) return null
  const designId: BookmarkDesignId = typeof r.designId === 'string' && r.designId in BOOKMARK_DESIGNS
    ? r.designId as BookmarkDesignId
    : DEFAULT_BOOKMARK_DESIGN
  const edge: BookmarkEdge = r.edge === 'fore' ? 'fore' : 'head'
  const placement: BookmarkPlacement = r.placement === 'desk' ? 'desk' : 'tucked'
  const pdfPage = typeof r.pdfPage === 'number' && Number.isInteger(r.pdfPage) && r.pdfPage >= 1 ? r.pdfPage : undefined
  return {
    designId,
    chapter: r.chapter,
    start: r.start,
    ...(pdfPage !== undefined ? { pdfPage } : {}),
    placement,
    edge,
    edgePos: clampEdgePos(edge, typeof r.edgePos === 'number' ? r.edgePos : edge === 'head' ? DEFAULT_BOOKMARK_HEAD_POS : 0.24),
    x: typeof r.x === 'number' && Number.isFinite(r.x) ? r.x : 8.15,
    y: typeof r.y === 'number' && Number.isFinite(r.y) ? r.y : 0.2,
    rot: typeof r.rot === 'number' && Number.isFinite(r.rot) ? clamp(r.rot, -Math.PI, Math.PI) : -0.06,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
  }
}

export function extractBookmarkFromState(state: Record<string, unknown> | null | undefined): Bookmark | null {
  if (!state || typeof state !== 'object') return null
  return normalizeBookmark(state[BOOKMARK_STATE_KEY])
}

export function bookmarkEquals(a: Bookmark | null, b: Bookmark | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.designId === b.designId
    && a.chapter === b.chapter
    && a.start === b.start
    && a.pdfPage === b.pdfPage
    && a.placement === b.placement
    && a.edge === b.edge
    && Math.abs(a.edgePos - b.edgePos) < 1e-4
    && Math.abs(a.x - b.x) < 1e-3
    && Math.abs(a.y - b.y) < 1e-3
    && Math.abs(a.rot - b.rot) < 1e-4
}

/** Map a logical page index to its physical leaf index and resting side when open. */
export function bookmarkLeafForPage(
  pageIndex: number,
  leafCount: number,
  options: { singleSheet?: boolean; rtl?: boolean; settledTurned?: number } = {},
): { leaf: number; side: 1 | -1 } {
  const maxLeaf = Math.max(0, leafCount - 1)
  const clampedPage = Math.max(0, Math.trunc(pageIndex))
  if (options.singleSheet) {
    return { leaf: clamp(clampedPage, 0, maxLeaf), side: 1 }
  }
  const logicalMaxPage = Math.max(0, leafCount * 2 - 1)
  const logicalPage = clamp(clampedPage, 0, logicalMaxPage)
  const physicalPage = options.rtl ? logicalMaxPage - logicalPage : logicalPage
  const leaf = clamp(Math.floor(physicalPage / 2), 0, maxLeaf)
  if (typeof options.settledTurned === 'number') {
    return { leaf, side: leaf < options.settledTurned ? -1 : 1 }
  }
  return { leaf, side: physicalPage % 2 === 1 ? -1 : 1 }
}

/**
 * Determine a resting desk spot beside the book spread so a single click or pull-out
 * always places the bird card clearly off the printed text.
 */
export function suggestedBookmarkDeskSpot(side: 1 | -1, bookW: number, bookGroupX = 0, designId: BookmarkDesignId = DEFAULT_BOOKMARK_DESIGN): { x: number; y: number; rot: number } {
  const d = BOOKMARK_DESIGNS[designId]
  return {
    x: bookGroupX + side * (bookW + d.width * 0.98),
    y: 0.15,
    rot: side === 1 ? -0.065 : 0.065,
  }
}

/**
 * Decide whether a dropped bookmark snaps back tucked into the head/fore edge of the open book
 * or rests flat wherever the user released it (desk or page margin).
 */
export function resolveBookmarkDrop(
  worldX: number,
  worldY: number,
  geom: Pick<BookmarkBookGeometry, 'W' | 'H' | 'groupX' | 'desktopSingleSheet'>,
  isOpen: boolean,
  designId: BookmarkDesignId = DEFAULT_BOOKMARK_DESIGN,
): { placement: 'tucked'; edge: BookmarkEdge; edgePos: number; side: 1 | -1 } | { placement: 'desk'; x: number; y: number } {
  if (!isOpen) return { placement: 'desk', x: worldX, y: worldY }
  void designId
  const bx = worldX - geom.groupX
  const halfH = geom.H / 2
  const side: 1 | -1 = geom.desktopSingleSheet ? 1 : (bx >= 0 ? 1 : -1)
  const ax = geom.desktopSingleSheet ? bx : Math.abs(bx)
  const nearHead = worldY >= halfH - 1.05 && worldY <= halfH + 1.25 && ax >= 0 && ax <= geom.W + 0.35
  if (nearHead) {
    return {
      placement: 'tucked',
      edge: 'head',
      edgePos: clampEdgePos('head', ax / geom.W),
      side,
    }
  }
  const nearFore = ax >= geom.W - 1.1 && ax <= geom.W + 0.85 && Math.abs(worldY) <= halfH + 0.25
  if (nearFore) {
    return {
      placement: 'tucked',
      edge: 'fore',
      edgePos: clampEdgePos('fore', (halfH - worldY) / geom.H),
      side,
    }
  }
  return { placement: 'desk', x: worldX, y: worldY }
}

/**
 * Compute the 3D world pose of a tucked bookmark tucked under its owning leaf,
 * smoothly following the left cover/stack hinge during opening and closing.
 */
export function bookmarkTuckedWorldPose(
  bookmark: Bookmark,
  leaf: number,
  geom: BookmarkBookGeometry,
  hoverAmount = 0,
  opts?: { overlay?: boolean },
): BookmarkWorldPose {
  const d = BOOKMARK_DESIGNS[bookmark.designId]
  const maxLeaf = Math.max(0, geom.N - 1)
  const k = clamp(leaf, 0, maxLeaf)
  const onLeft = !geom.singlePage && k < geom.nL
  const side: 1 | -1 = onLeft ? -1 : 1
  const halfH = geom.H / 2
  const slide = clamp(hoverAmount, 0, 1) * d.hoverSlide
  const baseHalf = d.height / 2
  const zFn = geom.profile ?? ((h: number) => h)
  const halfThickness = d.thickness * 0.5

  // Local coordinates relative to right stack (onLeft=false) or leftContent (onLeft=true).
  let lx: number
  let ly: number
  let localRotZ: number
  let ax: number
  if (bookmark.edge === 'fore') {
    const pos = clampEdgePos('fore', bookmark.edgePos)
    const protrusion = d.peekFore + slide
    ax = Math.max(0, geom.W + protrusion - baseHalf)
    lx = side * ax
    ly = halfH - pos * geom.H
    // With rotY = -Math.PI on the left stack, localRotZ = -Math.PI/2 points local +Y outward on both stacks.
    localRotZ = -Math.PI / 2
  } else {
    const pos = clampEdgePos('head', bookmark.edgePos)
    const protrusion = d.peekHead + slide
    ax = pos * geom.W
    // Keep the card inside the hardcover spine edge when the book is closing or closed.
    if (geom.psi < Math.PI * 0.85) {
      const closedBlend = clamp((Math.PI * 0.85 - geom.psi) / (Math.PI * 0.5), 0, 1)
      const safeAx = Math.max(ax, d.width * 0.5 + 0.06)
      ax += (safeAx - ax) * closedBlend
    }
    lx = side * ax
    ly = halfH + protrusion - baseHalf
    localRotZ = 0
  }

  // When draped visibly over the active spread (`overlay`), clear the highest curved stack surface
  // beneath the ENTIRE card width so thick books never clip the outer edge at the spine gutter.
  const rawHeight = onLeft
    ? geom.tb + geom.t * (k + 1)
    : geom.tb + geom.t * (geom.N - k)
  const surfaceZ = zFn(rawHeight, ax)
  if (opts?.overlay) {
    const worldX = geom.groupX + lx
    const spanX = bookmark.edge === 'fore' ? d.height : d.width
    const spanY = bookmark.edge === 'fore' ? d.width : d.height
    const maxUnder = maxStackSurfaceUnderCard(worldX, ly, spanX, spanY, geom) ?? surfaceZ
    return {
      x: worldX,
      y: ly,
      z: Math.max(surfaceZ, maxUnder) + halfThickness + 0.024,
      rotZ: localRotZ,
      rotY: onLeft ? -Math.PI : 0,
      tucked: true,
      side,
    }
  }
  // Keep ample clearance below the covering leaf mesh so its beveled edge never z-fights through paper.
  const clearance = 0.028
  const minZ = geom.tb + halfThickness + 0.002
  const maxZ = geom.tb + geom.t * geom.N - halfThickness - 0.024
  const lz = clamp(surfaceZ - halfThickness - clearance, minZ, Math.max(minZ, maxZ))

  if (!onLeft) {
    return {
      x: geom.groupX + lx,
      y: ly,
      z: lz,
      rotZ: localRotZ,
      rotY: 0,
      tucked: true,
      side: 1,
    }
  }

  // Left stack is mounted on leftContent (shifted by -zh) inside leftPivot (shifted by +zh, rotated by theta=pi-psi).
  // A leaf turned onto the left stack flipped by -pi around the spine, so its back face faces up when open
  // (`rotY = -pi`) and folds back face-up (`rotY = 0`) when the front cover closes (`theta = pi`).
  const theta = Math.PI - geom.psi
  const relZ = lz - geom.zh
  const cos = Math.cos(theta)
  const sin = Math.sin(theta)
  return {
    x: geom.groupX + lx * cos + relZ * sin,
    y: ly,
    z: geom.zh - lx * sin + relZ * cos,
    rotZ: localRotZ,
    rotY: -Math.PI + theta,
    tucked: true,
    side: -1,
  }
}

/** Smooth desk elevation above either the wooden table or the highest curved page stack underneath the card. */
export function bookmarkDeskZ(
  worldX: number,
  worldY: number,
  geom: Pick<BookmarkBookGeometry, 'W' | 'H' | 'tb' | 't' | 'N' | 'nL' | 'groupX' | 'psi' | 'profile'>,
  designId: BookmarkDesignId = DEFAULT_BOOKMARK_DESIGN,
): number {
  const d = BOOKMARK_DESIGNS[designId]
  const highest = maxStackSurfaceUnderCard(worldX, worldY, d.width, d.height, geom)
  if (highest !== null) return highest + d.thickness * 0.5 + 0.024
  return d.thickness * 0.5 + 0.014
}

export const BOOKMARK_RETURN_APPROACH_S = 0.28
export const BOOKMARK_RETURN_SLIDE_S = 0.28
export const BOOKMARK_RETURN_HOLD_S = 0.06
export const BOOKMARK_RETURN_DURATION_S = BOOKMARK_RETURN_APPROACH_S + BOOKMARK_RETURN_SLIDE_S + BOOKMARK_RETURN_HOLD_S

export const BOOKMARK_LAY_MOVE_S = 0.36
export const BOOKMARK_LAY_HOLD_S = 0.1
export const BOOKMARK_LAY_DURATION_S = BOOKMARK_LAY_MOVE_S + BOOKMARK_LAY_HOLD_S

export type BookmarkReturnMode = 'lay' | 'seam'

export interface BookmarkReturnSample {
  x: number
  y: number
  z: number
  rotZ: number
  rotY: number
  tucked: boolean
  lift: number
  clipLocalY: number
  fadeLocalY: number
  fadeAlpha: number
  done: boolean
}

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2)

function shortestAngleDiff(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2)
  if (d > Math.PI) d -= Math.PI * 2
  if (d < -Math.PI) d += Math.PI * 2
  return d
}

/**
 * Sample the return-to-book animation played before turning or closing while the card is pulled out:
 * - `mode: 'lay'` (bookmark belongs to the currently open spread): arcs smoothly from the desk/page
 *   and lays directly ON TOP of the open page (solid & unclipped), ready for the page to flip over with it.
 * - `mode: 'seam'` (bookmark belongs to a buried stack page): flies above the stack edge and slides
 *   cleanly into the closed page seam.
 */
export function sampleBookmarkReturnPose(
  from: { x: number; y: number; z: number; rotZ: number; rotY: number; fadeAlpha: number },
  slot: BookmarkWorldPose,
  bookmark: Pick<Bookmark, 'designId' | 'edge'>,
  elapsedS: number,
  geom: Pick<BookmarkBookGeometry, 'W' | 'H'> & { groupX?: number; clearZ?: number },
  mode: BookmarkReturnMode = 'seam',
): BookmarkReturnSample {
  const startAlpha = clamp(from.fadeAlpha, 0, 1)
  const dRotZ = shortestAngleDiff(from.rotZ, slot.rotZ)
  const dRotY = shortestAngleDiff(from.rotY, slot.rotY)

  if (mode === 'lay') {
    const clearZ = Math.max(slot.z, geom.clearZ ?? from.z)
    if (elapsedS <= BOOKMARK_LAY_MOVE_S) {
      const t = easeInOutCubic(clamp(elapsedS / BOOKMARK_LAY_MOVE_S, 0, 1))
      const arc = Math.sin(t * Math.PI) * 0.42
      const baseZ = from.z + (slot.z - from.z) * t
      return {
        x: from.x + (slot.x - from.x) * t,
        y: from.y + (slot.y - from.y) * t,
        z: Math.max(baseZ, clearZ * Math.sin(t * Math.PI) * 0.35 + baseZ) + arc,
        rotZ: from.rotZ + dRotZ * t,
        rotY: from.rotY + dRotY * t,
        tucked: false,
        lift: 0.55 * Math.sin(t * Math.PI),
        clipLocalY: -100,
        fadeLocalY: -100,
        fadeAlpha: startAlpha + (1 - startAlpha) * Math.min(1, t * 1.4),
        done: false,
      }
    }
    return {
      x: slot.x,
      y: slot.y,
      z: slot.z,
      rotZ: slot.rotZ,
      rotY: slot.rotY,
      tucked: true,
      lift: 0,
      clipLocalY: -100,
      fadeLocalY: -100,
      fadeAlpha: 1,
      done: elapsedS >= BOOKMARK_LAY_DURATION_S,
    }
  }

  const d = BOOKMARK_DESIGNS[bookmark.designId]
  const halfH = d.height * 0.5
  const peek = bookmark.edge === 'fore' ? d.peekFore : d.peekHead
  const pageTopLocalY = halfH - peek
  const groupX = geom.groupX ?? 0
  // Stage-1 hover target: cleanly outside the book edge, lined up with the insertion slot.
  const clearOffset = halfH + 0.02
  const hoverX = bookmark.edge === 'fore' ? groupX + slot.side * (geom.W + clearOffset) : slot.x
  const hoverY = bookmark.edge === 'fore' ? slot.y : geom.H * 0.5 + clearOffset
  const hoverZ = Math.max(slot.z + 0.08, (geom.clearZ ?? from.z) + 0.04)

  if (elapsedS <= BOOKMARK_RETURN_APPROACH_S) {
    const t = easeOutCubic(clamp(elapsedS / BOOKMARK_RETURN_APPROACH_S, 0, 1))
    // Slight upward arc while swinging over the page/desk toward the slot opening.
    const arc = Math.sin(t * Math.PI) * 0.34
    return {
      x: from.x + (hoverX - from.x) * t,
      y: from.y + (hoverY - from.y) * t,
      z: from.z + (hoverZ - from.z) * t + arc,
      rotZ: from.rotZ + dRotZ * t,
      rotY: from.rotY + dRotY * t,
      tucked: false,
      lift: 0.5 * Math.sin(t * Math.PI),
      clipLocalY: -100,
      fadeLocalY: -100,
      fadeAlpha: startAlpha + (1 - startAlpha) * t,
      done: false,
    }
  }

  if (elapsedS <= BOOKMARK_RETURN_APPROACH_S + BOOKMARK_RETURN_SLIDE_S) {
    const t = easeInOutCubic(clamp((elapsedS - BOOKMARK_RETURN_APPROACH_S) / BOOKMARK_RETURN_SLIDE_S, 0, 1))
    const x = hoverX + (slot.x - hoverX) * t
    const y = hoverY + (slot.y - hoverY) * t
    const z = hoverZ + (slot.z - hoverZ) * t
    // Dynamically clip along the physical page edge as the card slides inside the seam.
    const seamClip = bookmark.edge === 'fore'
      ? geom.W - Math.abs(x - groupX) - 0.015
      : geom.H * 0.5 - y - 0.015
    return {
      x,
      y,
      z,
      rotZ: slot.rotZ,
      rotY: slot.rotY,
      tucked: true,
      lift: 0,
      clipLocalY: seamClip,
      fadeLocalY: -100,
      fadeAlpha: 1,
      done: false,
    }
  }

  return {
    x: slot.x,
    y: slot.y,
    z: slot.z,
    rotZ: slot.rotZ,
    rotY: slot.rotY,
    tucked: true,
    lift: 0,
    clipLocalY: pageTopLocalY - 0.02,
    fadeLocalY: -100,
    fadeAlpha: 1,
    done: elapsedS >= BOOKMARK_RETURN_DURATION_S,
  }
}
