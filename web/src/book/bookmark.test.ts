import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BOOKMARK_DESIGNS,
  BOOKMARK_ON_PAGE_ALPHA,
  BOOKMARK_PAGE_GHOST_ALPHA,
  BOOKMARK_RETURN_APPROACH_S,
  BOOKMARK_RETURN_DURATION_S,
  DEFAULT_BOOKMARK_HEAD_POS,
  bookmarkDeskZ,
  bookmarkEquals,
  bookmarkLeafForPage,
  bookmarkTuckedWorldPose,
  createBookmark,
  extractBookmarkFromState,
  isBookmarkOverOpenPages,
  normalizeBookmark,
  resolveBookmarkDrop,
  sampleBookmarkReturnPose,
  suggestedBookmarkDeskSpot,
} from './bookmark.ts'

test('bookmark normalization, validation, and state extraction', () => {
  assert.equal(normalizeBookmark(null), null)
  assert.equal(normalizeBookmark({ chapter: -1, start: 0 }), null)
  assert.equal(normalizeBookmark({ chapter: 0, start: 1.5 }), null)

  const bm = createBookmark({ chapter: 2, start: 140, pdfPage: 9 })
  assert.equal(bm.designId, 'crimson-sunbird')
  assert.equal(bm.placement, 'tucked')
  assert.equal(bm.edge, 'head')
  assert.equal(bm.edgePos, DEFAULT_BOOKMARK_HEAD_POS)
  assert.ok(bm.edgePos >= 0.06 && bm.edgePos <= 0.82)

  const restored = extractBookmarkFromState({ bookmark: { ...bm, edgePos: 2 } })
  assert.ok(restored)
  assert.equal(restored.edgePos, 0.82)
  assert.equal(restored.pdfPage, 9)
  assert.equal(bookmarkEquals(bm, { ...bm }), true)
  assert.equal(bookmarkEquals(bm, restored), false)
})

test('bookmark page-to-leaf mapping respects spread parity and rtl', () => {
  assert.deepEqual(bookmarkLeafForPage(0, 10), { leaf: 0, side: 1 })
  assert.deepEqual(bookmarkLeafForPage(1, 10), { leaf: 0, side: -1 })
  assert.deepEqual(bookmarkLeafForPage(4, 10), { leaf: 2, side: 1 })
  assert.deepEqual(bookmarkLeafForPage(4, 10, { settledTurned: 4 }), { leaf: 2, side: -1 })
  // RTL mirrors logical page order onto physical leaves.
  assert.deepEqual(bookmarkLeafForPage(0, 10, { rtl: true }), { leaf: 9, side: -1 })
  assert.deepEqual(bookmarkLeafForPage(5, 6, { singleSheet: true }), { leaf: 5, side: 1 })
})

test('drop resolver snaps near head and fore edges and leaves desk free elsewhere', () => {
  const geom = { W: 6.4, H: 9.2, groupX: 0 }
  const spine = resolveBookmarkDrop(0.55, 4.9, geom, true)
  assert.equal(spine.placement, 'tucked')
  if (spine.placement === 'tucked') {
    assert.equal(spine.edge, 'head')
    assert.equal(spine.side, 1)
    assert.ok(spine.edgePos <= 0.2)
  }

  const head = resolveBookmarkDrop(4.1, 4.9, geom, true)
  assert.equal(head.placement, 'tucked')
  if (head.placement === 'tucked') {
    assert.equal(head.edge, 'head')
    assert.equal(head.side, 1)
    assert.ok(Math.abs(head.edgePos - 4.1 / 6.4) < 0.01)
  }

  const leftFore = resolveBookmarkDrop(-6.8, 1.2, geom, true)
  assert.equal(leftFore.placement, 'tucked')
  if (leftFore.placement === 'tucked') {
    assert.equal(leftFore.edge, 'fore')
    assert.equal(leftFore.side, -1)
  }

  const desk = resolveBookmarkDrop(8.4, -0.5, geom, true)
  assert.deepEqual(desk, { placement: 'desk', x: 8.4, y: -0.5 })

  // Overlay pose drapes above the top sheet so the page-fade shader reveals the full card cleanly.
  const overlayGeom = { W: 6.4, H: 9.2, tb: 0.11, t: 0.015, N: 40, nL: 12, zh: 0.41, psi: Math.PI, groupX: 0 }
  const overlay = bookmarkTuckedWorldPose(createBookmark({ chapter: 0, start: 0 }), 12, overlayGeom, 0, { overlay: true })
  assert.ok(overlay.z > overlayGeom.tb + overlayGeom.t * (overlayGeom.N - overlayGeom.nL))
  assert.ok(BOOKMARK_PAGE_GHOST_ALPHA > 0.1 && BOOKMARK_PAGE_GHOST_ALPHA < 0.4)

  const spot = suggestedBookmarkDeskSpot(1, geom.W, geom.groupX)
  assert.deepEqual(resolveBookmarkDrop(spot.x, spot.y, geom, true), { placement: 'desk', x: spot.x, y: spot.y })

  const closedDrop = resolveBookmarkDrop(4.1, 4.9, geom, false)
  assert.deepEqual(closedDrop, { placement: 'desk', x: 4.1, y: 4.9 })
})

test('tucked pose peeks cleanly outside the head and folds smoothly with the left stack', () => {
  const d = BOOKMARK_DESIGNS['crimson-sunbird']
  const bm = createBookmark({ chapter: 0, start: 0 }, { edge: 'head', edgePos: 0.68 })
  const baseGeom = { W: 6.4, H: 9.2, tb: 0.11, t: 0.015, N: 40, nL: 12, zh: 0.41, psi: Math.PI, groupX: 0 }

  // Right stack leaf stays upright at x > 0 and protrudes beyond H/2 by peekHead.
  const rightRest = bookmarkTuckedWorldPose(bm, 18, baseGeom, 0)
  const rightHover = bookmarkTuckedWorldPose(bm, 18, baseGeom, 1)
  assert.equal(rightRest.side, 1)
  assert.equal(rightRest.rotY, 0)
  assert.ok(rightRest.x > 0)
  assert.ok(Math.abs(rightRest.y + d.height / 2 - (baseGeom.H / 2 + d.peekHead)) < 1e-4)
  assert.ok(Math.abs(rightHover.y - rightRest.y - d.hoverSlide) < 1e-4)
  assert.ok(rightRest.z >= baseGeom.tb + d.thickness / 2 && rightRest.z <= baseGeom.tb + baseGeom.t * baseGeom.N)

  // Left stack leaf lies on x < 0 when open, and folds cleanly across onto the closed right stack when psi = 0.
  const leftOpen = bookmarkTuckedWorldPose(bm, 4, baseGeom, 0)
  assert.equal(leftOpen.side, -1)
  assert.ok(leftOpen.x < 0)
  assert.ok(Math.abs(leftOpen.rotY) < 1e-6)

  const leftClosed = bookmarkTuckedWorldPose(bm, 4, { ...baseGeom, psi: 0, groupX: -3.241 }, 0)
  assert.ok(leftClosed.x > -3.241)
  assert.ok(Math.abs(leftClosed.rotY - Math.PI) < 1e-6)
  assert.ok(leftClosed.z > baseGeom.zh)

  // Default spine position never pokes past the left hardcover spine when closed.
  const defaultClosed = bookmarkTuckedWorldPose(createBookmark({ chapter: 0, start: 0 }), 4, { ...baseGeom, psi: 0, groupX: -3.241 }, 0)
  assert.ok(defaultClosed.x - d.width * 0.5 >= -3.241)
})

test('desk height clears both the wooden desk and stacked book pages', () => {
  const geom = { W: 6.4, H: 9.2, tb: 0.11, t: 0.015, N: 40, nL: 12, groupX: 0, psi: Math.PI }
  const spot = suggestedBookmarkDeskSpot(1, geom.W, geom.groupX)
  const onDesk = bookmarkDeskZ(spot.x, spot.y, geom)
  const onPage = bookmarkDeskZ(3.2, 0, geom)
  const onClosed = bookmarkDeskZ(0.2, 0, { ...geom, psi: 0, groupX: -3.241 })
  assert.ok(onDesk < 0.05)
  assert.ok(onPage > geom.tb + geom.t * (geom.N - geom.nL))
  assert.ok(onClosed > geom.tb * 2 + geom.t * geom.N)

  // Thick-book spine gutter regression: a card centered at x=0 must clear BOTH curved outer stacks,
  // not sink to the deep gutter floor and get swallowed on its right/left halves.
  const dipProfile = (h: number, ax: number) => h - 0.62 * Math.max(0, h - 0.12) * Math.exp(-ax / 0.95)
  const thickGeom = { W: 6.4, H: 9.2, tb: 0.11, t: 0.006, N: 190, nL: 90, zh: 0.68, psi: Math.PI, groupX: 0, profile: dipProfile }
  const d = BOOKMARK_DESIGNS['crimson-sunbird']
  const rightOuterHeight = dipProfile(thickGeom.tb + thickGeom.t * (thickGeom.N - thickGeom.nL), d.width * 0.5)
  const gutterCenterZ = bookmarkDeskZ(0, -1, thickGeom)
  assert.ok(gutterCenterZ - d.thickness * 0.5 > rightOuterHeight, `expected ${gutterCenterZ - d.thickness * 0.5} > ${rightOuterHeight}`)

  const spineOverlay = bookmarkTuckedWorldPose(createBookmark({ chapter: 0, start: 0 }), 90, thickGeom, 0, { overlay: true })
  const overlayRightOuterHeight = dipProfile(thickGeom.tb + thickGeom.t * (thickGeom.N - thickGeom.nL), DEFAULT_BOOKMARK_HEAD_POS * thickGeom.W + d.width * 0.5)
  assert.ok(spineOverlay.z - d.thickness * 0.5 > overlayRightOuterHeight, `expected ${spineOverlay.z - d.thickness * 0.5} > ${overlayRightOuterHeight}`)

  assert.equal(isBookmarkOverOpenPages(0.5, -1, thickGeom), true)
  assert.equal(isBookmarkOverOpenPages(spot.x, spot.y, thickGeom), false)
  assert.ok(BOOKMARK_ON_PAGE_ALPHA > 0.15 && BOOKMARK_ON_PAGE_ALPHA < 0.4)
})

test('return animation flies above the head/fore edge before sliding cleanly into the slot', () => {
  const geom = { W: 6.4, H: 9.2, tb: 0.11, t: 0.015, N: 40, nL: 12, zh: 0.41, psi: Math.PI, groupX: 0 }
  const bm = createBookmark({ chapter: 0, start: 0 }, { placement: 'desk', x: 8.3, y: 0.15 })
  const slot = bookmarkTuckedWorldPose(bm, 12, geom, 0, { overlay: true })
  const from = { x: 8.3, y: 0.15, z: 0.03, rotZ: -0.065, rotY: 0, fadeAlpha: 1 }

  const start = sampleBookmarkReturnPose(from, slot, bm, 0, geom)
  assert.equal(start.done, false)
  assert.ok(Math.abs(start.x - from.x) < 1e-4)

  const hover = sampleBookmarkReturnPose(from, slot, bm, BOOKMARK_RETURN_APPROACH_S, geom)
  assert.equal(hover.done, false)
  assert.ok(Math.abs(hover.x - slot.x) < 1e-4)
  assert.ok(hover.y > geom.H * 0.5 + BOOKMARK_DESIGNS['crimson-sunbird'].height * 0.5)
  assert.equal(hover.fadeAlpha, 1)

  const end = sampleBookmarkReturnPose(from, slot, bm, BOOKMARK_RETURN_DURATION_S, geom)
  assert.equal(end.done, true)
  assert.ok(Math.abs(end.x - slot.x) < 1e-4)
  assert.ok(Math.abs(end.y - slot.y) < 1e-4)
  assert.ok(Math.abs(end.z - slot.z) < 1e-4)
  assert.ok(Math.abs(end.fadeAlpha - BOOKMARK_PAGE_GHOST_ALPHA) < 1e-4)

  // Fore-edge return hovers outside the fore edge along the horizontal axis.
  const foreBm = createBookmark({ chapter: 0, start: 0 }, { placement: 'desk', edge: 'fore', edgePos: 0.3 })
  const foreSlot = bookmarkTuckedWorldPose(foreBm, 12, geom, 0)
  const foreHover = sampleBookmarkReturnPose(from, foreSlot, foreBm, BOOKMARK_RETURN_APPROACH_S, geom)
  assert.ok(foreHover.x > geom.W + BOOKMARK_DESIGNS['crimson-sunbird'].height * 0.5)
  assert.ok(Math.abs(foreHover.y - foreSlot.y) < 1e-4)
})
