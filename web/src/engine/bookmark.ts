import * as THREE from 'three'
import crimsonSunbirdUrl from '../assets/bookmarks/crimson-sunbird.webp'
import { BOOKMARK_DESIGNS, DEFAULT_BOOKMARK_DESIGN, type BookmarkDesignId } from '../book/bookmark'

const DESIGN_URLS: Record<BookmarkDesignId, string> = {
  'crimson-sunbird': crimsonSunbirdUrl,
}

const CORNER_RADIUS = 0.075
const TEX_W = 480
const TEX_H = 922

let cachedShadowTex: THREE.CanvasTexture | null = null
function getShadowTexture() {
  if (cachedShadowTex) return cachedShadowTex
  const w = 128
  const h = 224
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const g = c.getContext('2d')!
  g.clearRect(0, 0, w, h)
  g.filter = 'blur(11px)'
  g.fillStyle = '#000'
  g.beginPath()
  g.roundRect(18, 20, w - 36, h - 40, 10)
  g.fill()
  cachedShadowTex = new THREE.CanvasTexture(c)
  return cachedShadowTex
}

function drawCottonPaperBase(g: CanvasRenderingContext2D, w: number, h: number, seed = 41) {
  const grad = g.createLinearGradient(0, 0, w, h)
  grad.addColorStop(0, '#c8cfc0')
  grad.addColorStop(0.5, '#dfd4b8')
  grad.addColorStop(1, '#cbbba0')
  g.fillStyle = grad
  g.fillRect(0, 0, w, h)
  let s = seed >>> 0
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
  g.globalAlpha = 0.045
  for (let i = 0; i < 2000; i++) {
    g.fillStyle = rnd() > 0.48 ? '#fffdf8' : '#584733'
    g.fillRect(rnd() * w, rnd() * h, 1 + rnd() * 2, 1 + rnd() * 2)
  }
  g.globalAlpha = 1
}

function drawRectCardBorder(g: CanvasRenderingContext2D, w: number, h: number) {
  const r = Math.round(w * (CORNER_RADIUS / 2.08))
  // Soft bevel edge darkening around the full-bleed die-cut rectangle.
  g.save()
  g.strokeStyle = 'rgba(66, 52, 34, 0.24)'
  g.lineWidth = Math.max(4, w * 0.012)
  g.beginPath()
  g.roundRect(2, 2, w - 4, h - 4, r)
  g.stroke()

  // Delicate museum-plate hairline inset rule that frames the art without wasting space.
  const inset = Math.round(w * 0.026)
  g.strokeStyle = 'rgba(248, 240, 222, 0.42)'
  g.lineWidth = 1.4
  g.beginPath()
  g.roundRect(inset, inset, w - inset * 2, h - inset * 2, Math.max(4, r - inset * 0.5))
  g.stroke()
  g.restore()
}

function drawBackPlateLabel(g: CanvasRenderingContext2D, w: number, h: number, designId: BookmarkDesignId) {
  const design = BOOKMARK_DESIGNS[designId]
  const pillW = w * 0.62
  const pillH = h * 0.095
  const px = (w - pillW) / 2
  const py = h * 0.72
  g.save()
  g.fillStyle = 'rgba(244, 236, 220, 0.84)'
  g.strokeStyle = 'rgba(104, 80, 50, 0.34)'
  g.lineWidth = 1.2
  g.beginPath()
  g.roundRect(px, py, pillW, pillH, 8)
  g.fill()
  g.stroke()

  g.fillStyle = 'rgba(72, 54, 34, 0.84)'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.font = 'italic 23px "EB Garamond", Georgia, serif'
  g.fillText(design.latinName, w / 2, py + pillH * 0.38)
  g.fillStyle = 'rgba(78, 58, 38, 0.72)'
  g.font = '19px "Noto Serif SC", "Songti SC", serif'
  g.fillText(design.zhName, w / 2, py + pillH * 0.7)
  g.restore()
}

function createBookmarkTextures(designId: BookmarkDesignId, onReady?: () => void): { frontTex: THREE.CanvasTexture; backTex: THREE.CanvasTexture } {
  const fc = document.createElement('canvas')
  fc.width = TEX_W
  fc.height = TEX_H
  const fg = fc.getContext('2d')!
  drawCottonPaperBase(fg, TEX_W, TEX_H, 41)
  drawRectCardBorder(fg, TEX_W, TEX_H)
  const frontTex = new THREE.CanvasTexture(fc)
  frontTex.colorSpace = THREE.SRGBColorSpace
  frontTex.anisotropy = 8

  const bc = document.createElement('canvas')
  bc.width = TEX_W
  bc.height = TEX_H
  const bg = bc.getContext('2d')!
  drawCottonPaperBase(bg, TEX_W, TEX_H, 83)
  drawRectCardBorder(bg, TEX_W, TEX_H)
  drawBackPlateLabel(bg, TEX_W, TEX_H, designId)
  const backTex = new THREE.CanvasTexture(bc)
  backTex.colorSpace = THREE.SRGBColorSpace
  backTex.anisotropy = 8

  const img = new Image()
  img.decoding = 'async'
  img.onload = () => {
    // Front: crisp full-bleed artwork with subtle inset museum border.
    fg.clearRect(0, 0, TEX_W, TEX_H)
    fg.drawImage(img, 0, 0, TEX_W, TEX_H)
    drawRectCardBorder(fg, TEX_W, TEX_H)
    frontTex.needsUpdate = true

    // Back: full-bleed matching botanical artwork (slightly softened) so the peeking edge is rich
    // even when folded from the left stack on a closed book, paired with a small museum plate label.
    bg.clearRect(0, 0, TEX_W, TEX_H)
    bg.drawImage(img, 0, 0, TEX_W, TEX_H)
    bg.fillStyle = 'rgba(232, 222, 200, 0.14)'
    bg.fillRect(0, 0, TEX_W, TEX_H)
    drawRectCardBorder(bg, TEX_W, TEX_H)
    drawBackPlateLabel(bg, TEX_W, TEX_H, designId)
    backTex.needsUpdate = true

    onReady?.()
  }
  img.src = DESIGN_URLS[designId]
  return { frontTex, backTex }
}

function buildRoundedCardGeometry(width: number, height: number, thickness: number): THREE.BufferGeometry {
  const bevel = 0.004
  const hw = width * 0.5 - bevel
  const hh = height * 0.5 - bevel
  const r = Math.min(CORNER_RADIUS, hw * 0.25, hh * 0.25)
  const shape = new THREE.Shape()
  shape.moveTo(-hw + r, -hh)
  shape.lineTo(hw - r, -hh)
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r)
  shape.lineTo(hw, hh - r)
  shape.quadraticCurveTo(hw, hh, hw - r, hh)
  shape.lineTo(-hw + r, hh)
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r)
  shape.lineTo(-hw, -hh + r)
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh)

  const coreDepth = Math.max(0.006, thickness - bevel * 2)
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: coreDepth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 14,
  })
  // Center along z so the card sits symmetrically around local z=0.
  geo.translate(0, 0, -coreDepth * 0.5)

  // Remap front (+z) and back (-z) cap UVs cleanly into [0, 1] edge-to-edge.
  const pos = geo.attributes.position as THREE.BufferAttribute
  const nor = geo.attributes.normal as THREE.BufferAttribute
  const uv = geo.attributes.uv as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) {
    const nz = nor.getZ(i)
    if (Math.abs(nz) < 0.25) continue
    const u = pos.getX(i) / width + 0.5
    const v = pos.getY(i) / height + 0.5
    uv.setXY(i, nz > 0 ? u : 1 - u, v)
  }
  uv.needsUpdate = true

  // Split cap triangles into two groups (front +z => mat 0, back -z => mat 1) and keep sides => mat 2.
  const nonIndexed = geo.index ? geo.toNonIndexed() : geo
  if (nonIndexed !== geo) geo.dispose()
  const p = nonIndexed.attributes.position as THREE.BufferAttribute
  const n = nonIndexed.attributes.normal as THREE.BufferAttribute
  const u = nonIndexed.attributes.uv as THREE.BufferAttribute
  const buckets: [number[], number[], number[]] = [[], [], []]
  const uBuckets: [number[], number[], number[]] = [[], [], []]
  const nBuckets: [number[], number[], number[]] = [[], [], []]
  for (let i = 0; i < p.count; i += 3) {
    const avgNz = (n.getZ(i) + n.getZ(i + 1) + n.getZ(i + 2)) / 3
    const groupIdx = avgNz > 0.7 ? 0 : avgNz < -0.7 ? 1 : 2
    for (let k = 0; k < 3; k++) {
      const idx = i + k
      buckets[groupIdx].push(p.getX(idx), p.getY(idx), p.getZ(idx))
      nBuckets[groupIdx].push(n.getX(idx), n.getY(idx), n.getZ(idx))
      uBuckets[groupIdx].push(u.getX(idx), u.getY(idx))
    }
  }
  const finalGeo = new THREE.BufferGeometry()
  finalGeo.setAttribute('position', new THREE.Float32BufferAttribute([...buckets[0], ...buckets[1], ...buckets[2]], 3))
  finalGeo.setAttribute('normal', new THREE.Float32BufferAttribute([...nBuckets[0], ...nBuckets[1], ...nBuckets[2]], 3))
  finalGeo.setAttribute('uv', new THREE.Float32BufferAttribute([...uBuckets[0], ...uBuckets[1], ...uBuckets[2]], 2))
  let offset = 0
  for (let g = 0; g < 3; g++) {
    const count = buckets[g].length / 3
    if (count > 0) finalGeo.addGroup(offset, count, g)
    offset += count
  }
  finalGeo.computeBoundingSphere()
  nonIndexed.dispose()
  return finalGeo
}

export interface BookmarkObjectPose {
  x: number
  y: number
  z: number
  rotZ: number
  rotY: number
  tucked: boolean
  /** Optional card-local Y cutoff; fragments below it are discarded while tucked inside the stack. */
  clipLocalY?: number
  /** Optional card-local Y boundary where the bookmark enters the active page and begins fading. */
  fadeLocalY?: number
  /** Target opacity below fadeLocalY (1 = solid card, ~0.22 = translucent over page text). */
  fadeAlpha?: number
}

/**
 * Physical 3D rectangular cotton-paper bird bookmark with slightly rounded beveled corners,
 * full-bleed two-sided museum botanical artwork, hover slide, drag lift, and contact shadow.
 */
export class BookmarkObject {
  readonly group = new THREE.Group()
  readonly mesh: THREE.Mesh
  readonly shadow: THREE.Mesh
  readonly designId: BookmarkDesignId
  private geo: THREE.BufferGeometry
  private frontMat: THREE.MeshStandardMaterial
  private backMat: THREE.MeshStandardMaterial
  private edgeMat: THREE.MeshStandardMaterial
  private frontTex: THREE.CanvasTexture
  private backTex: THREE.CanvasTexture
  private shadowMat: THREE.MeshBasicMaterial
  private clipUniform = { value: -100 }
  private fadeYUniform = { value: -100 }
  private fadeAlphaUniform = { value: 1 }
  private curFadeAlpha = 1

  pose: BookmarkObjectPose = { x: 0, y: 0, z: 0.05, rotZ: 0, rotY: 0, tucked: true }
  target: BookmarkObjectPose = { x: 0, y: 0, z: 0.05, rotZ: 0, rotY: 0, tucked: true }
  held = false
  lift = 0
  liftTarget = 0
  hover = 0
  hoverTarget = 0
  private initialized = false

  constructor(designId: BookmarkDesignId = DEFAULT_BOOKMARK_DESIGN, onTextureReady?: () => void) {
    this.designId = designId
    const design = BOOKMARK_DESIGNS[designId]
    this.geo = buildRoundedCardGeometry(design.width, design.height, design.thickness)
    const { frontTex, backTex } = createBookmarkTextures(designId, onTextureReady)
    this.frontTex = frontTex
    this.backTex = backTex
    const applyClip = (mat: THREE.MeshStandardMaterial, key: string) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uClipLocalY = this.clipUniform
        shader.uniforms.uFadeLocalY = this.fadeYUniform
        shader.uniforms.uFadeAlpha = this.fadeAlphaUniform
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nvarying float vCardLocalY;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCardLocalY = position.y;')
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying float vCardLocalY;\nuniform float uClipLocalY;\nuniform float uFadeLocalY;\nuniform float uFadeAlpha;')
          .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vCardLocalY < uClipLocalY) discard;')
          .replace('#include <alphatest_fragment>', '#include <alphatest_fragment>\nif (uFadeAlpha < 0.999) {\n  // Wide single smoothstep feather across the top margin down into text lines (no hard cut).\n  float _bmFade = smoothstep(uFadeLocalY + 0.12, uFadeLocalY - 1.75, vCardLocalY);\n  diffuseColor.a *= mix(1.0, uFadeAlpha, _bmFade);\n}')
      }
      mat.customProgramCacheKey = () => `bookmark-clip-v3-${key}`
      return mat
    }
    this.frontMat = applyClip(new THREE.MeshStandardMaterial({
      map: this.frontTex,
      roughness: 0.9,
      metalness: 0,
      transparent: true,
    }), 'front')
    this.backMat = applyClip(new THREE.MeshStandardMaterial({
      map: this.backTex,
      roughness: 0.92,
      metalness: 0,
      transparent: true,
    }), 'back')
    this.edgeMat = applyClip(new THREE.MeshStandardMaterial({
      color: '#c9bba0',
      roughness: 0.95,
      metalness: 0,
      transparent: true,
    }), 'edge')
    this.mesh = new THREE.Mesh(this.geo, [this.frontMat, this.backMat, this.edgeMat])
    this.mesh.name = 'bird-bookmark'
    this.mesh.renderOrder = 2
    this.mesh.castShadow = true
    this.mesh.receiveShadow = true
    this.mesh.userData.bookmark = true

    const shadowGeo = new THREE.PlaneGeometry(design.width * 1.24, design.height * 1.15)
    this.shadowMat = new THREE.MeshBasicMaterial({
      map: getShadowTexture(),
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    })
    this.shadow = new THREE.Mesh(shadowGeo, this.shadowMat)
    this.shadow.visible = false
    this.group.add(this.mesh)
    this.group.visible = false
  }

  get fadeAlpha(): number {
    return this.curFadeAlpha
  }

  setTarget(pose: BookmarkObjectPose, instant = false) {
    this.target = { ...pose }
    if (instant || !this.initialized) {
      this.pose = { ...pose }
      this.curFadeAlpha = pose.fadeAlpha ?? 1
      this.initialized = true
      this.apply()
    }
  }

  /** Apply an exact externally sampled animation frame (e.g. the return-to-slot sequence). */
  setPoseImmediate(pose: BookmarkObjectPose, lift: number) {
    this.pose = { ...pose }
    this.target = { ...pose }
    this.curFadeAlpha = pose.fadeAlpha ?? 1
    this.lift = lift
    this.liftTarget = lift
    this.hover = 0
    this.hoverTarget = 0
    this.initialized = true
    this.apply()
  }

  setVisible(visible: boolean) {
    this.group.visible = visible
    this.shadow.visible = visible && !this.pose.tucked
    if (!visible) this.initialized = false
  }

  get animating(): boolean {
    if (!this.group.visible) return false
    const dx = Math.abs(this.target.x - this.pose.x)
    const dy = Math.abs(this.target.y - this.pose.y)
    const dz = Math.abs(this.target.z - this.pose.z)
    const dr = Math.abs(this.target.rotZ - this.pose.rotZ) + Math.abs(this.target.rotY - this.pose.rotY)
    const dl = Math.abs(this.liftTarget - this.lift)
    const dh = Math.abs(this.hoverTarget - this.hover)
    const da = Math.abs((this.target.fadeAlpha ?? 1) - this.curFadeAlpha)
    return dx > 0.002 || dy > 0.002 || dz > 0.001 || dr > 0.001 || dl > 0.004 || dh > 0.004 || da > 0.005
  }

  update(dt: number) {
    const rate = this.held ? 26 : 11
    const a = 1 - Math.exp(-dt * rate)
    const la = 1 - Math.exp(-dt * (this.held ? 18 : 12))
    const ha = 1 - Math.exp(-dt * 12)
    this.pose.x += (this.target.x - this.pose.x) * a
    this.pose.y += (this.target.y - this.pose.y) * a
    this.pose.z += (this.target.z - this.pose.z) * a
    this.pose.rotZ += (this.target.rotZ - this.pose.rotZ) * a
    this.pose.rotY += (this.target.rotY - this.pose.rotY) * a
    this.pose.tucked = this.target.tucked
    this.pose.clipLocalY = this.target.clipLocalY
    this.pose.fadeLocalY = this.target.fadeLocalY
    this.pose.fadeAlpha = this.target.fadeAlpha
    const targetAlpha = this.held ? 1 : (this.target.fadeAlpha ?? 1)
    this.curFadeAlpha += (targetAlpha - this.curFadeAlpha) * (1 - Math.exp(-dt * 12))
    if (Math.abs(targetAlpha - this.curFadeAlpha) <= 0.005) this.curFadeAlpha = targetAlpha
    this.lift += (this.liftTarget - this.lift) * la
    this.hover += (this.hoverTarget - this.hover) * ha
    if (Math.abs(this.target.x - this.pose.x) <= 0.002) this.pose.x = this.target.x
    if (Math.abs(this.target.y - this.pose.y) <= 0.002) this.pose.y = this.target.y
    if (Math.abs(this.target.z - this.pose.z) <= 0.001) this.pose.z = this.target.z
    if (Math.abs(this.target.rotZ - this.pose.rotZ) <= 0.001) this.pose.rotZ = this.target.rotZ
    if (Math.abs(this.target.rotY - this.pose.rotY) <= 0.001) this.pose.rotY = this.target.rotY
    if (Math.abs(this.liftTarget - this.lift) <= 0.004) this.lift = this.liftTarget
    if (Math.abs(this.hoverTarget - this.hover) <= 0.004) this.hover = this.hoverTarget
    this.apply()
  }

  private apply() {
    const liftZ = this.lift * 0.42
    // Apply hinge rotation (Y) outside the flat card orientation (Z) so fore-edge bookmarks fold accurately.
    this.group.position.set(this.pose.x, this.pose.y, this.pose.z + liftZ)
    this.group.rotation.set(0, this.pose.rotY, 0)
    this.mesh.rotation.set(0, 0, this.pose.rotZ)
    const settledInSlot = this.pose.tucked && !this.held
      && Math.abs(this.target.x - this.pose.x) < 0.08
      && Math.abs(this.target.y - this.pose.y) < 0.08
    this.clipUniform.value = settledInSlot && typeof this.pose.clipLocalY === 'number'
      ? this.pose.clipLocalY
      : -100
    const fadeActive = !this.held && typeof this.pose.fadeLocalY === 'number' && this.curFadeAlpha < 0.995
    this.fadeYUniform.value = typeof this.pose.fadeLocalY === 'number' ? this.pose.fadeLocalY : -100
    this.fadeAlphaUniform.value = this.held ? 1 : this.curFadeAlpha
    // Disable depth writes while translucent over text so blending stays smooth; keep solid mode writing depth.
    const writeDepth = !fadeActive
    this.frontMat.depthWrite = writeDepth
    this.backMat.depthWrite = writeDepth
    this.edgeMat.depthWrite = writeDepth
    this.mesh.castShadow = !fadeActive

    const showShadow = this.group.visible && !fadeActive && (!this.pose.tucked || this.lift > 0.05)
    this.shadow.visible = showShadow
    if (showShadow) {
      const shScale = 1 + this.lift * 0.1
      this.shadow.position.set(
        this.pose.x + 0.04 + this.lift * 0.22,
        this.pose.y - 0.05 - this.lift * 0.26,
        Math.max(0.004, this.pose.z - 0.016),
      )
      this.shadow.rotation.set(0, 0, this.pose.rotZ)
      this.shadow.scale.set(shScale, shScale, 1)
      this.shadowMat.opacity = Math.max(0.12, 0.34 - this.lift * 0.16)
    }
  }

  dispose() {
    this.geo.dispose()
    this.frontMat.dispose()
    this.backMat.dispose()
    this.edgeMat.dispose()
    this.frontTex.dispose()
    this.backTex.dispose()
    this.shadow.geometry.dispose()
    this.shadowMat.dispose()
  }
}
