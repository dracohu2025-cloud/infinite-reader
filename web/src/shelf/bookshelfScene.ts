import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import type { BookMeta } from '../book/types'
import type { DeskId } from '../settings'
import {
  BOOKEND_CLEARANCE,
  packBooksIntoShelves,
  SHELF_PLANK_THICKNESS,
  SHELF_ROW_PITCH,
  type PlacedBook,
  type ShelfLayoutResult,
} from './bookMetrics'
import {
  cabinetThemeForDesk,
  createCabinetMaterials,
  createSharedBookMaterials,
  type SharedBookMaterials,
  type WoodMaterialSet,
} from './shelfMaterials'
import { shouldShowDoubanSpineSeal } from '../../../shared/douban'
import { curatedSpinePalette, loadCoverAsset, type SpinePalette } from './spinePalette'
import { createCoverBoardTexture, createSpineTextures, type SpineTextureBundle } from './spineTexture'

export interface BookshelfSceneCallbacks {
  onHoverChange?: (bookId: string | null) => void
  onSelectChange?: (bookId: string | null) => void
  onOpenBook?: (bookId: string) => void
  onScrollChange?: (state: { progress: number; canScroll: boolean; currentRow: number; rowCount: number }) => void
  onContextLost?: () => void
}

export interface BookshelfDebugSnapshot {
  bookCount: number
  rowCount: number
  innerWidth: number
  scrollProgress: number
  hoveredId: string | null
  selectedId: string | null
  books: Array<{
    id: string
    title: string
    row: number
    x: number
    pages: number
    width: number
    height: number
    pull: number
    screenX: number
    screenY: number
    fromCover: boolean
    baseColor: string
  }>
}

interface BookVisual {
  placed: PlacedBook<BookMeta>
  group: THREE.Group
  pivot: THREE.Group
  hitMesh: THREE.Mesh
  spineMaterial: THREE.MeshStandardMaterial
  frontBoardMaterial: THREE.MeshStandardMaterial
  backBoardMaterial: THREE.MeshStandardMaterial
  headbandMaterials: [THREE.MeshStandardMaterial, THREE.MeshStandardMaterial]
  spineBundle: SpineTextureBundle | null
  frontTexture: THREE.Texture | null
  palette: SpinePalette
  baseX: number
  baseY: number
  baseZ: number
  bulge: number
  pull: number
  pullVel: number
  coverRequested: boolean
  spineBuilt: boolean
  ownedGeometries: THREE.BufferGeometry[]
}

const FOV = 33
const CABINET_DEPTH = 2.04
const BACK_Z = -1.04
const FRONT_LIP_Z = 1.0
const STILE_WIDTH = 0.24
const BOARD_THICKNESS = 0.022
const BOARD_OVERHANG = 0.032
const SPINE_FRONT_LINE = 0.72
const PULL_OUT_SLIDE = 0.28
const PULL_OUT_PITCH = 0.305
const HOVER_PEEK_LEVEL = 0.2
const SPRING_STIFFNESS = 195
const SPRING_DAMPING = 20

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

/** Create a smooth outward-curved hardcover spine shell with analytical vertex normals and [0..1] UVs. */
function createCurvedSpineGeometry(width: number, height: number, bulge: number, segments = 10): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry()
  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  const halfH = height / 2
  for (let i = 0; i <= segments; i++) {
    const u = i / segments
    const theta = (u - 0.5) * Math.PI
    const x = (u - 0.5) * width
    const z = Math.cos(theta) * bulge

    // Tangent along u: (width, 0, -PI * bulge * sin(theta)) -> outward normal toward +Z
    const nx = Math.PI * bulge * Math.sin(theta)
    const nz = width
    const len = Math.hypot(nx, nz) || 1

    // Bottom vertex (v = 0)
    positions.push(x, -halfH, z)
    normals.push(nx / len, 0, nz / len)
    uvs.push(u, 0)

    // Top vertex (v = 1)
    positions.push(x, halfH, z)
    normals.push(nx / len, 0, nz / len)
    uvs.push(u, 1)
  }

  for (let i = 0; i < segments; i++) {
    const b0 = i * 2
    const t0 = b0 + 1
    const b1 = (i + 1) * 2
    const t1 = b1 + 1
    indices.push(b0, b1, t1, b0, t1, t0)
  }

  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.setIndex(indices)
  return geo
}

export class BookshelfScene {
  private readonly host: HTMLElement
  private readonly callbacks: BookshelfSceneCallbacks
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera: THREE.PerspectiveCamera
  private readonly cabinetGroup = new THREE.Group()
  private readonly booksGroup = new THREE.Group()
  private readonly sharedBooks: SharedBookMaterials
  private cabinetMaterials: WoodMaterialSet
  private cabinetGeometries: THREE.BufferGeometry[] = []

  private ambientLight: THREE.HemisphereLight
  private keyLight: THREE.DirectionalLight
  private rimLight: THREE.DirectionalLight
  private galleryLightL: THREE.PointLight
  private galleryLightR: THREE.PointLight

  private desk: DeskId
  private books: BookMeta[] = []
  private showSpineDouban = true
  private layout: ShelfLayoutResult<BookMeta> | null = null
  private visuals: BookVisual[] = []
  private visualsById = new Map<string, BookVisual>()
  private hitMeshes: THREE.Mesh[] = []
  private pendingSpineQueue: BookVisual[] = []

  private width = 1
  private height = 1
  private innerWidth = 9.2
  private camDistance = 10.6
  private visibleHeight = 6.2
  private scrollY = 0
  private targetScrollY = 0
  private minScrollY = 0
  private maxScrollY = 0
  private scrollVelocity = 0

  private parallaxX = 0
  private parallaxY = 0
  private targetParallaxX = 0
  private targetParallaxY = 0
  private reducedMotion = false

  private hoveredId: string | null = null
  private selectedId: string | null = null
  private pinnedId: string | null = null

  private pointerDown: { id: number; x: number; y: number; lastY: number; lastTime: number; moved: boolean; type: string } | null = null
  private raycaster = new THREE.Raycaster()
  private pointerNdc = new THREE.Vector2()

  private rafId = 0
  private lastFrameTime = 0
  private disposed = false
  private contextLost = false
  private buildVersion = 0
  private resizeObserver: ResizeObserver
  private lastScrollNotify = -1
  private maxAnisotropy: number

  constructor(host: HTMLElement, desk: DeskId, callbacks: BookshelfSceneCallbacks = {}) {
    this.host = host
    this.desk = desk
    this.callbacks = callbacks
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      powerPreference: 'default',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.02
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap

    const canvas = this.renderer.domElement
    canvas.className = 'bookshelf3d-canvas'
    canvas.style.display = 'block'
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    host.appendChild(canvas)

    this.maxAnisotropy = this.renderer.capabilities.getMaxAnisotropy()
    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.2, 80)

    this.sharedBooks = createSharedBookMaterials(this.maxAnisotropy)
    this.cabinetMaterials = createCabinetMaterials(desk, this.maxAnisotropy)

    // Warm gallery lighting rig (travels smoothly with scrollY so every shelf row looks museum-lit)
    const theme = cabinetThemeForDesk(desk)
    this.ambientLight = new THREE.HemisphereLight(theme.ambientColor, '#221810', theme.ambientIntensity)
    this.scene.add(this.ambientLight)

    this.keyLight = new THREE.DirectionalLight(theme.keyColor, theme.keyIntensity)
    this.keyLight.castShadow = true
    const shadowSize = window.innerWidth <= 720 ? 1024 : 2048
    this.keyLight.shadow.mapSize.set(shadowSize, shadowSize)
    this.keyLight.shadow.bias = -0.00045
    this.keyLight.shadow.normalBias = 0.018
    this.keyLight.shadow.camera.near = 1
    this.keyLight.shadow.camera.far = 30
    this.keyLight.shadow.camera.left = -8.5
    this.keyLight.shadow.camera.right = 8.5
    this.keyLight.shadow.camera.top = 7.5
    this.keyLight.shadow.camera.bottom = -7.5
    this.scene.add(this.keyLight)
    this.scene.add(this.keyLight.target)

    this.rimLight = new THREE.DirectionalLight(theme.rimColor, theme.rimIntensity)
    this.scene.add(this.rimLight)

    this.galleryLightL = new THREE.PointLight(theme.galleryLightColor, theme.galleryLightIntensity, 16, 1.4)
    this.galleryLightR = new THREE.PointLight(theme.galleryLightColor, theme.galleryLightIntensity, 16, 1.4)
    this.scene.add(this.galleryLightL, this.galleryLightR)

    this.scene.add(this.cabinetGroup, this.booksGroup)

    this.attachEvents(canvas)
    this.resizeObserver = new ResizeObserver(() => this.handleResize())
    this.resizeObserver.observe(host)
    this.handleResize()
  }

  private attachEvents(canvas: HTMLCanvasElement) {
    canvas.addEventListener('wheel', this.onWheel, { passive: false })
    canvas.addEventListener('pointerdown', this.onPointerDown)
    canvas.addEventListener('pointermove', this.onPointerMove)
    canvas.addEventListener('pointerup', this.onPointerUp)
    canvas.addEventListener('pointercancel', this.onPointerCancel)
    canvas.addEventListener('pointerleave', this.onPointerLeave)
    canvas.addEventListener('webglcontextlost', this.onContextLost)
  }

  private detachEvents(canvas: HTMLCanvasElement) {
    canvas.removeEventListener('wheel', this.onWheel)
    canvas.removeEventListener('pointerdown', this.onPointerDown)
    canvas.removeEventListener('pointermove', this.onPointerMove)
    canvas.removeEventListener('pointerup', this.onPointerUp)
    canvas.removeEventListener('pointercancel', this.onPointerCancel)
    canvas.removeEventListener('pointerleave', this.onPointerLeave)
    canvas.removeEventListener('webglcontextlost', this.onContextLost)
  }

  private onContextLost = (event: Event) => {
    if (this.disposed) return
    event.preventDefault()
    this.contextLost = true
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.callbacks.onContextLost?.()
  }

  setDesk(desk: DeskId) {
    if (this.desk === desk || this.disposed) return
    this.desk = desk
    const prev = this.cabinetMaterials
    this.cabinetMaterials = createCabinetMaterials(desk, this.maxAnisotropy)
    const theme = cabinetThemeForDesk(desk)
    this.ambientLight.color.set(theme.ambientColor)
    this.ambientLight.intensity = theme.ambientIntensity
    this.keyLight.color.set(theme.keyColor)
    this.keyLight.intensity = theme.keyIntensity
    this.rimLight.color.set(theme.rimColor)
    this.rimLight.intensity = theme.rimIntensity
    this.galleryLightL.color.set(theme.galleryLightColor)
    this.galleryLightL.intensity = theme.galleryLightIntensity
    this.galleryLightR.color.set(theme.galleryLightColor)
    this.galleryLightR.intensity = theme.galleryLightIntensity
    this.rebuildCabinet()
    prev.dispose()
    this.requestRender()
  }

  setBooks(books: BookMeta[]) {
    if (this.disposed) return
    this.books = books
    this.rebuildAll()
  }

  setShowSpineDouban(show: boolean) {
    const next = !!show
    if (this.disposed || this.showSpineDouban === next) return
    this.showSpineDouban = next
    let changed = false
    for (const visual of this.visuals) {
      if (shouldShowDoubanSpineSeal(visual.placed.book.douban)) {
        visual.spineBuilt = false
        if (!this.pendingSpineQueue.includes(visual)) this.pendingSpineQueue.push(visual)
        changed = true
      }
    }
    if (changed) this.requestRender()
  }

  setPinnedId(id: string | null) {
    if (this.pinnedId === id) return
    this.pinnedId = id
    this.requestRender()
  }

  setSelectedId(id: string | null) {
    if (this.selectedId === id) return
    this.selectedId = id
    this.callbacks.onSelectChange?.(id)
    if (id) this.scrollToBook(id)
    this.requestRender()
  }

  scrollToProgress(progress: number) {
    const p = clamp(progress, 0, 1)
    this.targetScrollY = this.minScrollY + (this.maxScrollY - this.minScrollY) * p
    this.scrollVelocity = 0
    this.requestRender()
  }

  scrollToBook(bookId: string) {
    const visual = this.visualsById.get(bookId)
    if (!visual || !this.layout) return
    const rowCenterY = visual.placed.shelfY + 1.24
    const target = clamp(rowCenterY, this.maxScrollY, this.minScrollY)
    this.targetScrollY = target
    this.scrollVelocity = 0
    this.requestRender()
  }

  getBookOrder(): string[] {
    return this.visuals.map((v) => v.placed.book.id)
  }

  getBookMetrics(bookId: string) {
    return this.visualsById.get(bookId)?.placed.dims ?? null
  }

  getDebugSnapshot(): BookshelfDebugSnapshot {
    const span = Math.abs(this.minScrollY - this.maxScrollY)
    const progress = span > 0.001 ? clamp((this.minScrollY - this.scrollY) / span, 0, 1) : 0
    this.camera.updateMatrixWorld()
    const rect = this.renderer.domElement.getBoundingClientRect()
    const proj = new THREE.Vector3()
    return {
      bookCount: this.visuals.length,
      rowCount: this.layout?.rows.length ?? 0,
      innerWidth: Number(this.innerWidth.toFixed(3)),
      scrollProgress: Number(progress.toFixed(3)),
      hoveredId: this.hoveredId,
      selectedId: this.selectedId,
      books: this.visuals.map((v) => {
        const pitch = v.pivot.rotation.x
        const midH = v.placed.dims.height * 0.52
        proj.set(
          v.group.position.x,
          v.group.position.y + midH * Math.cos(pitch),
          v.group.position.z + midH * Math.sin(pitch) + v.bulge,
        )
        proj.project(this.camera)
        const screenX = rect.left + ((proj.x + 1) / 2) * rect.width
        const screenY = rect.top + ((1 - proj.y) / 2) * rect.height
        return {
          id: v.placed.book.id,
          title: v.placed.book.title,
          row: v.placed.row,
          x: Number(v.placed.x.toFixed(3)),
          pages: v.placed.dims.pages,
          width: Number(v.placed.dims.width.toFixed(3)),
          height: Number(v.placed.dims.height.toFixed(3)),
          pull: Number(v.pull.toFixed(3)),
          screenX: Math.round(screenX),
          screenY: Math.round(screenY),
          fromCover: v.palette.fromCover,
          baseColor: v.palette.base,
        }
      }),
    }
  }

  private computeViewportGeometry(w: number, h: number) {
    const aspect = Math.max(0.45, w / Math.max(1, h))
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(FOV / 2))
    // Keep ~2 full shelves comfortably visible on desktop; frame cleanly on narrow phones without side clipping.
    const desiredVisibleH = aspect < 0.85 ? 5.95 : aspect < 1.25 ? 6.05 : 6.18
    const minCabinetOuter = 3.6
    const rawVisibleW = desiredVisibleH * aspect
    const visibleH = rawVisibleW < minCabinetOuter + 0.16
      ? (minCabinetOuter + 0.16) / aspect
      : desiredVisibleH
    const visibleW = visibleH * aspect
    const innerW = clamp(visibleW - (STILE_WIDTH * 2 + 0.42), 3.1, 10.6)
    const distFromSpine = (visibleH / 2) / tanHalfFov
    return {
      aspect,
      visibleH,
      innerW,
      camDist: distFromSpine + SPINE_FRONT_LINE,
    }
  }

  private handleResize() {
    if (this.disposed) return
    const rect = this.host.getBoundingClientRect()
    const w = Math.max(1, Math.round(rect.width))
    const h = Math.max(1, Math.round(rect.height))
    if (w === this.width && h === this.height && this.layout) return
    this.width = w
    this.height = h
    this.renderer.setSize(w, h, false)
    const geom = this.computeViewportGeometry(w, h)
    this.camera.aspect = geom.aspect
    this.camera.updateProjectionMatrix()
    this.visibleHeight = geom.visibleH
    this.camDistance = geom.camDist
    const widthChanged = Math.abs(geom.innerW - this.innerWidth) > 0.22
    this.innerWidth = geom.innerW
    if (!this.layout || widthChanged) {
      this.rebuildAll()
    } else {
      this.updateScrollBounds()
      this.requestRender()
    }
  }

  private clearBooks() {
    for (const v of this.visuals) {
      v.spineBundle?.dispose()
      v.frontTexture?.dispose()
      v.spineMaterial.dispose()
      v.frontBoardMaterial.dispose()
      v.backBoardMaterial.dispose()
      v.headbandMaterials[0].dispose()
      v.headbandMaterials[1].dispose()
      for (const geo of v.ownedGeometries) geo.dispose()
    }
    this.booksGroup.clear()
    this.visuals = []
    this.visualsById.clear()
    this.hitMeshes = []
    this.pendingSpineQueue = []
  }

  private clearCabinet() {
    this.cabinetGroup.clear()
    for (const geo of this.cabinetGeometries) geo.dispose()
    this.cabinetGeometries = []
  }

  private rebuildAll() {
    this.buildVersion++
    const version = this.buildVersion
    this.clearBooks()

    const minRows = Math.max(2, Math.floor(this.visibleHeight / SHELF_ROW_PITCH))
    this.layout = packBooksIntoShelves(this.books, this.innerWidth, { minRows })
    this.rebuildCabinet()

    const highRes = this.books.length <= 72 && window.innerWidth > 540
    const syncBudget = 24

    for (let i = 0; i < this.layout.books.length; i++) {
      const placed = this.layout.books[i]
      const visual = this.createBookVisual(placed)
      this.visuals.push(visual)
      this.visualsById.set(placed.book.id, visual)
      this.hitMeshes.push(visual.hitMesh)
      this.booksGroup.add(visual.group)

      if (i < syncBudget) {
        this.buildBookSpineTexture(visual, highRes)
      } else {
        this.pendingSpineQueue.push(visual)
      }
    }

    // Preserve active selection if the book is still in the filtered list
    if (this.hoveredId && !this.visualsById.has(this.hoveredId)) {
      this.hoveredId = null
      this.callbacks.onHoverChange?.(null)
    }
    if (this.selectedId && !this.visualsById.has(this.selectedId)) {
      this.selectedId = null
      this.callbacks.onSelectChange?.(null)
    }

    this.updateScrollBounds(true)
    this.hydrateCovers(version, highRes)
    this.requestRender()
  }

  private rebuildCabinet() {
    this.clearCabinet()
    if (!this.layout) return

    const { rows, innerWidth } = this.layout
    const outerWidth = innerWidth + STILE_WIDTH * 2
    const topShelfY = SHELF_ROW_PITCH
    const bottomPlankY = rows[rows.length - 1].y - SHELF_PLANK_THICKNESS
    const plinthHeight = 0.24
    const corniceHeight = 0.22
    const totalHeight = topShelfY + corniceHeight - (bottomPlankY - plinthHeight)
    const centerY = (topShelfY + corniceHeight + bottomPlankY - plinthHeight) / 2

    const own = <T extends THREE.BufferGeometry>(g: T) => {
      this.cabinetGeometries.push(g)
      return g
    }

    // 1. Recessed tongue-and-groove vertical back wall
    const backGeo = own(new THREE.BoxGeometry(outerWidth - 0.04, totalHeight - 0.06, 0.08))
    const backMesh = new THREE.Mesh(backGeo, this.cabinetMaterials.backMaterial)
    backMesh.position.set(0, centerY, BACK_Z - 0.04)
    backMesh.receiveShadow = true
    this.cabinetGroup.add(backMesh)

    // 2. Left & right thick cabinet side panels + chamfered front stiles
    const sideGeo = own(new THREE.BoxGeometry(STILE_WIDTH, totalHeight, CABINET_DEPTH))
    for (const sign of [-1, 1] as const) {
      const side = new THREE.Mesh(sideGeo, this.cabinetMaterials.stileMaterial)
      side.position.set(sign * (innerWidth / 2 + STILE_WIDTH / 2), centerY, (BACK_Z + FRONT_LIP_Z) / 2)
      side.castShadow = true
      side.receiveShadow = true
      this.cabinetGroup.add(side)
    }

    // 3. Top stepped architectural crown cornice
    const crownGeo = own(new RoundedBoxGeometry(outerWidth + 0.14, corniceHeight, CABINET_DEPTH + 0.12, 2, 0.028))
    const crown = new THREE.Mesh(crownGeo, this.cabinetMaterials.plankMaterial)
    crown.position.set(0, topShelfY + corniceHeight / 2, (BACK_Z + FRONT_LIP_Z) / 2 + 0.04)
    crown.castShadow = true
    crown.receiveShadow = true
    this.cabinetGroup.add(crown)

    // 4. Bottom plinth molding base
    const plinthGeo = own(new RoundedBoxGeometry(outerWidth + 0.08, plinthHeight, CABINET_DEPTH + 0.06, 2, 0.022))
    const plinth = new THREE.Mesh(plinthGeo, this.cabinetMaterials.plankMaterial)
    plinth.position.set(0, bottomPlankY - plinthHeight / 2, (BACK_Z + FRONT_LIP_Z) / 2 + 0.02)
    plinth.receiveShadow = true
    this.cabinetGroup.add(plinth)

    // 5. Shelf planks (one overhead cap + one per row) with subtle recessed under-shelf warm light strip
    const plankGeo = own(new RoundedBoxGeometry(innerWidth + 0.04, SHELF_PLANK_THICKNESS, CABINET_DEPTH, 2, 0.022))
    const lipGeo = own(new RoundedBoxGeometry(innerWidth + 0.02, 0.055, 0.06, 2, 0.012))
    const stripGeo = own(new THREE.PlaneGeometry(innerWidth - 0.36, 0.028))
    const brassTrackGeo = own(new THREE.BoxGeometry(innerWidth - 0.32, 0.012, 0.042))

    const addShelfPlank = (surfaceY: number, withLightUnderneath: boolean) => {
      const plank = new THREE.Mesh(plankGeo, this.cabinetMaterials.plankMaterial)
      plank.position.set(0, surfaceY - SHELF_PLANK_THICKNESS / 2, (BACK_Z + FRONT_LIP_Z) / 2)
      plank.castShadow = true
      plank.receiveShadow = true
      this.cabinetGroup.add(plank)

      // Subtle architectural front bullnose / reveal molding
      const lip = new THREE.Mesh(lipGeo, this.cabinetMaterials.stileMaterial)
      lip.position.set(0, surfaceY - SHELF_PLANK_THICKNESS + 0.028, FRONT_LIP_Z - 0.01)
      lip.receiveShadow = true
      this.cabinetGroup.add(lip)

      if (withLightUnderneath) {
        const track = new THREE.Mesh(brassTrackGeo, this.cabinetMaterials.brassMaterial)
        track.position.set(0, surfaceY - SHELF_PLANK_THICKNESS - 0.005, FRONT_LIP_Z - 0.16)
        this.cabinetGroup.add(track)

        const strip = new THREE.Mesh(stripGeo, this.cabinetMaterials.glowStripMaterial)
        strip.rotation.x = Math.PI / 2
        strip.position.set(0, surfaceY - SHELF_PLANK_THICKNESS - 0.012, FRONT_LIP_Z - 0.16)
        this.cabinetGroup.add(strip)
      }
    }

    addShelfPlank(topShelfY, true)
    for (let i = 0; i < rows.length; i++) {
      addShelfPlank(rows[i].y, i < rows.length - 1)
    }

    // 6. Brushed antique brass L-shaped bookends on partially filled rows
    const endVerticalGeo = own(new RoundedBoxGeometry(0.044, 1.38, 1.04, 2, 0.01))
    const endAccentGeo = own(new RoundedBoxGeometry(0.064, 0.24, 1.06, 2, 0.01))
    const endFootGeo = own(new RoundedBoxGeometry(0.38, 0.032, 1.04, 2, 0.008))
    const endFinialGeo = own(new THREE.CylinderGeometry(0.028, 0.028, 1.04, 12))
    endFinialGeo.rotateX(Math.PI / 2)

    for (const row of rows) {
      if (!row.books.length || row.trailingSpace < BOOKEND_CLEARANCE) continue
      const endGroup = new THREE.Group()
      const upright = new THREE.Mesh(endVerticalGeo, this.cabinetMaterials.brassMaterial)
      upright.position.set(0.022, 0.69, 0)
      upright.castShadow = true
      upright.receiveShadow = true
      const collar = new THREE.Mesh(endAccentGeo, this.cabinetMaterials.brassMaterial)
      collar.position.set(0.028, 0.13, 0)
      const foot = new THREE.Mesh(endFootGeo, this.cabinetMaterials.brassMaterial)
      foot.position.set(0.19, 0.016, 0)
      foot.receiveShadow = true
      const rail = new THREE.Mesh(endFinialGeo, this.cabinetMaterials.brassMaterial)
      rail.position.set(0.022, 1.38, 0)
      endGroup.add(upright, collar, foot, rail)
      endGroup.position.set(row.contentRight + 0.024, row.y, SPINE_FRONT_LINE - 0.58)
      this.cabinetGroup.add(endGroup)
    }
  }

  private createBookVisual(placed: PlacedBook<BookMeta>): BookVisual {
    const { dims, book, x, shelfY } = placed
    const palette = curatedSpinePalette(dims.seed)
    const ownedGeometries: THREE.BufferGeometry[] = []
    const own = <T extends THREE.BufferGeometry>(g: T) => {
      ownedGeometries.push(g)
      return g
    }

    const group = new THREE.Group()
    const pivot = new THREE.Group()
    group.add(pivot)

    const w = dims.width
    const h = dims.height
    const d = dims.depth
    const bulge = clamp(w * 0.16, 0.024, 0.082)
    const boardDepth = Math.max(0.6, d - bulge)
    const pageW = Math.max(0.04, w - BOARD_THICKNESS * 2)
    const pageH = Math.max(0.5, h - BOARD_OVERHANG * 2)
    const pageD = Math.max(0.5, boardDepth - BOARD_OVERHANG)

    // Pivot origin (0, 0, 0) sits right at the bottom-front spine edge resting on the shelf plank.
    // Tilting +rotation.x around this hinge leans the top of the spine naturally forward toward the reader.
    const centerY = h / 2
    const centerZ = -boardDepth / 2

    // 1. Curved spine mesh (facing +Z, hinged at z = 0)
    const spineGeo = own(createCurvedSpineGeometry(w, h, bulge, 10))
    const spineMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#ffffff'),
      roughness: 0.85,
      metalness: palette.foil ? 0.28 : 0.04,
      bumpScale: 0.018,
    })
    const spineMesh = new THREE.Mesh(spineGeo, spineMaterial)
    spineMesh.position.set(0, centerY, 0)
    spineMesh.castShadow = true
    spineMesh.receiveShadow = true
    pivot.add(spineMesh)

    // 2. Front cover board (+X face, right side when spine faces viewer) & back cover board (-X face)
    const boardGeo = own(new THREE.BoxGeometry(BOARD_THICKNESS, h, boardDepth))
    const boardColor = new THREE.Color(palette.base)
    const frontBoardMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#ffffff'),
      roughness: palette.finish === 'leather' ? 0.68 : 0.84,
      metalness: 0.04,
    })
    const backBoardMaterial = new THREE.MeshStandardMaterial({
      color: boardColor,
      roughness: palette.finish === 'leather' ? 0.68 : 0.86,
      metalness: 0.04,
    })

    // Assign front cover artwork specifically to the outward +X face (material index 0 in BoxGeometry)
    const frontFaceMaterials = [
      frontBoardMaterial,
      backBoardMaterial,
      backBoardMaterial,
      backBoardMaterial,
      backBoardMaterial,
      backBoardMaterial,
    ]
    const frontBoard = new THREE.Mesh(boardGeo, frontFaceMaterials)
    frontBoard.position.set(w / 2 - BOARD_THICKNESS / 2, centerY, centerZ)
    frontBoard.castShadow = true
    frontBoard.receiveShadow = true
    pivot.add(frontBoard)

    const backBoard = new THREE.Mesh(boardGeo, backBoardMaterial)
    backBoard.position.set(-w / 2 + BOARD_THICKNESS / 2, centerY, centerZ)
    backBoard.castShadow = true
    backBoard.receiveShadow = true
    pivot.add(backBoard)

    // 3. Recessed cream ivory page block (visible from top, bottom, and back fore-edge)
    const pageGeo = own(new THREE.BoxGeometry(pageW, pageH, pageD))
    const pageMaterials = [
      this.sharedBooks.pageForeMaterial,
      this.sharedBooks.pageForeMaterial,
      this.sharedBooks.pageTopMaterial,
      this.sharedBooks.pageTopMaterial,
      this.sharedBooks.pageForeMaterial,
      this.sharedBooks.pageForeMaterial,
    ]
    const pageMesh = new THREE.Mesh(pageGeo, pageMaterials)
    pageMesh.position.set(0, centerY, centerZ + BOARD_OVERHANG / 2)
    pageMesh.castShadow = true
    pageMesh.receiveShadow = true
    pivot.add(pageMesh)

    // 4. Woven two-tone silk headband & tailband tucked inside the curved spine ends
    const bandGeo = own(new THREE.CylinderGeometry(bulge * 0.88, bulge * 0.88, 0.022, 8, 1, false, -Math.PI / 2, Math.PI))
    bandGeo.scale((pageW * 0.48) / Math.max(0.01, bulge * 0.88), 1, 0.92)
    const bandMatA = new THREE.MeshStandardMaterial({ color: new THREE.Color(palette.headbandA), roughness: 0.72, metalness: 0.1 })
    const bandMatB = new THREE.MeshStandardMaterial({ color: new THREE.Color(palette.headbandB), roughness: 0.76, metalness: 0.06 })
    const headband = new THREE.Mesh(bandGeo, bandMatA)
    headband.position.set(0, h - BOARD_OVERHANG - 0.008, -0.006)
    const tailband = new THREE.Mesh(bandGeo, bandMatB)
    tailband.position.set(0, BOARD_OVERHANG + 0.008, -0.006)
    pivot.add(headband, tailband)

    // 5. Subtle silk bookmark ribbon peeking from the bottom edge for books currently in progress
    if (typeof book.lastPercent === 'number' && book.lastPercent > 0) {
      const ribbonGeo = own(new THREE.PlaneGeometry(Math.min(0.055, pageW * 0.34), 0.14))
      const ribbon = new THREE.Mesh(ribbonGeo, this.sharedBooks.ribbonMaterial)
      ribbon.position.set(0, 0.032, bulge * 0.65)
      ribbon.rotation.x = -0.35
      pivot.add(ribbon)
    }

    // 6. Grounded contact shadow stays flat on the wooden shelf while the book tilts forward
    const shadowGeo = own(new THREE.PlaneGeometry(w + 0.09, d + 0.12))
    shadowGeo.rotateX(-Math.PI / 2)
    const shadowMesh = new THREE.Mesh(shadowGeo, this.sharedBooks.shadowMaterial)
    shadowMesh.position.set(0, 0.003, centerZ + bulge * 0.22)
    group.add(shadowMesh)

    // 7. Invisible bounding hit-box follows the tilting book for accurate pointer picking
    const hitGeo = own(new THREE.BoxGeometry(w + 0.012, h, d + 0.02))
    const hitMesh = new THREE.Mesh(hitGeo, this.invisibleHitMaterial)
    hitMesh.position.set(0, centerY, centerZ + bulge * 0.4)
    hitMesh.userData.bookId = book.id
    pivot.add(hitMesh)

    const baseZ = SPINE_FRONT_LINE + dims.zOffset - bulge
    group.position.set(x, shelfY, baseZ)

    const frontTex = createCoverBoardTexture(null, palette, this.maxAnisotropy)
    frontBoardMaterial.map = frontTex

    return {
      placed,
      group,
      pivot,
      hitMesh,
      spineMaterial,
      frontBoardMaterial,
      backBoardMaterial,
      headbandMaterials: [bandMatA, bandMatB],
      spineBundle: null,
      frontTexture: frontTex,
      palette,
      baseX: x,
      baseY: shelfY,
      baseZ,
      bulge,
      pull: 0,
      pullVel: 0,
      coverRequested: false,
      spineBuilt: false,
      ownedGeometries,
    }
  }

  private readonly invisibleHitMaterial = new THREE.MeshBasicMaterial({ visible: false })

  private buildBookSpineTexture(visual: BookVisual, highRes: boolean) {
    const { book, dims } = visual.placed
    const prev = visual.spineBundle
    const bundle = createSpineTextures(book.title, book.author, dims, visual.palette, this.maxAnisotropy, highRes, this.showSpineDouban ? book.douban : null)
    visual.spineBundle = bundle
    visual.spineMaterial.map = bundle.map
    visual.spineMaterial.bumpMap = bundle.bumpMap
    visual.spineMaterial.roughnessMap = bundle.roughnessMap
    visual.spineMaterial.metalness = bundle.metalness
    visual.spineMaterial.needsUpdate = true
    visual.spineBuilt = true
    prev?.dispose()
  }

  private hydrateCovers(version: number, highRes: boolean) {
    const withCovers = this.visuals.filter((v) => Boolean(v.placed.book.coverDataUrl))
    if (!withCovers.length) return

    let cursor = 0
    const concurrency = 6
    const pump = () => {
      if (this.disposed || version !== this.buildVersion) return
      while (cursor < withCovers.length) {
        const visual = withCovers[cursor++]
        const src = visual.placed.book.coverDataUrl
        if (!src || visual.coverRequested) continue
        visual.coverRequested = true
        void loadCoverAsset(src, visual.placed.dims.seed).then((asset) => {
          if (this.disposed || version !== this.buildVersion || !asset) return
          visual.palette = asset.palette
          visual.backBoardMaterial.color.set(asset.palette.base)
          visual.headbandMaterials[0].color.set(asset.palette.headbandA)
          visual.headbandMaterials[1].color.set(asset.palette.headbandB)

          const prevFront = visual.frontTexture
          const nextFront = createCoverBoardTexture(asset.image, asset.palette, this.maxAnisotropy)
          visual.frontTexture = nextFront
          visual.frontBoardMaterial.map = nextFront
          visual.frontBoardMaterial.needsUpdate = true
          prevFront?.dispose()

          this.buildBookSpineTexture(visual, highRes)
          this.requestRender()
        }).finally(() => {
          if (!this.disposed && version === this.buildVersion && cursor < withCovers.length) {
            pump()
          }
        })
        return
      }
    }

    for (let i = 0; i < Math.min(concurrency, withCovers.length); i++) pump()
  }

  private updateScrollBounds(reset = false) {
    if (!this.layout) return
    const rows = this.layout.rows
    const topContent = rows[0].y + SHELF_ROW_PITCH + 0.12
    const bottomContent = rows[rows.length - 1].y - SHELF_PLANK_THICKNESS - 0.16
    const totalContentH = topContent - bottomContent

    if (totalContentH <= this.visibleHeight + 0.25) {
      const mid = (topContent + bottomContent) / 2
      this.minScrollY = mid
      this.maxScrollY = mid
    } else {
      this.minScrollY = topContent - this.visibleHeight / 2
      this.maxScrollY = bottomContent + this.visibleHeight / 2
    }

    if (reset) {
      this.scrollY = this.minScrollY
      this.targetScrollY = this.minScrollY
      this.scrollVelocity = 0
    } else {
      this.scrollY = clamp(this.scrollY, this.maxScrollY, this.minScrollY)
      this.targetScrollY = clamp(this.targetScrollY, this.maxScrollY, this.minScrollY)
    }
    this.notifyScroll(true)
  }

  private notifyScroll(force = false) {
    if (!this.layout) return
    const span = Math.abs(this.minScrollY - this.maxScrollY)
    const canScroll = span > 0.08
    const progress = canScroll ? clamp((this.minScrollY - this.scrollY) / span, 0, 1) : 0
    if (!force && Math.abs(progress - this.lastScrollNotify) < 0.004) return
    this.lastScrollNotify = progress
    const rowCount = this.layout.rows.length
    const approxRow = clamp(Math.round(-this.scrollY / SHELF_ROW_PITCH) + 1, 1, rowCount)
    this.callbacks.onScrollChange?.({ progress, canScroll, currentRow: approxRow, rowCount })
  }

  private pickBookAt(clientX: number, clientY: number): string | null {
    if (!this.hitMeshes.length) return null
    const rect = this.renderer.domElement.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1
    this.raycaster.setFromCamera(this.pointerNdc, this.camera)
    const hits = this.raycaster.intersectObjects(this.hitMeshes, false)
    if (!hits.length) return null
    const id = hits[0].object.userData.bookId
    return typeof id === 'string' ? id : null
  }

  private onWheel = (event: WheelEvent) => {
    const span = Math.abs(this.minScrollY - this.maxScrollY)
    if (span <= 0.08) return
    event.preventDefault()
    event.stopPropagation()
    const scale = event.deltaMode === 1 ? 26 : event.deltaMode === 2 ? this.height * 0.85 : 1
    const deltaUnits = (event.deltaY * scale * this.visibleHeight) / Math.max(260, this.height)
    this.targetScrollY = clamp(this.targetScrollY - deltaUnits, this.maxScrollY, this.minScrollY)
    this.scrollVelocity = 0
    this.requestRender()
  }

  private onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    this.pointerDown = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      lastY: event.clientY,
      lastTime: performance.now(),
      moved: false,
      type: event.pointerType,
    }
    this.scrollVelocity = 0
    try {
      this.renderer.domElement.setPointerCapture(event.pointerId)
    } catch {
      /* Synthetic pointer events may not support capture. */
    }
  }

  private onPointerMove = (event: PointerEvent) => {
    const rect = this.renderer.domElement.getBoundingClientRect()
    if (!this.reducedMotion && event.pointerType === 'mouse' && rect.width > 0 && rect.height > 0) {
      const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1
      const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1
      this.targetParallaxX = clamp(nx * 0.24, -0.24, 0.24)
      this.targetParallaxY = clamp(-ny * 0.11, -0.11, 0.11)
      this.requestRender()
    }

    if (this.pointerDown && this.pointerDown.id === event.pointerId) {
      const totalDist = Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y)
      if (totalDist > 7) this.pointerDown.moved = true
      if (this.pointerDown.moved && Math.abs(this.minScrollY - this.maxScrollY) > 0.08) {
        const now = performance.now()
        const dyPx = event.clientY - this.pointerDown.lastY
        const dt = Math.max(8, now - this.pointerDown.lastTime)
        const dyUnits = (dyPx * this.visibleHeight) / Math.max(260, this.height)
        this.targetScrollY = clamp(this.targetScrollY + dyUnits, this.maxScrollY, this.minScrollY)
        this.scrollY = this.targetScrollY
        this.scrollVelocity = (dyUnits / dt) * 1000
        this.pointerDown.lastY = event.clientY
        this.pointerDown.lastTime = now
        this.requestRender()
      }
      return
    }

    if (event.pointerType === 'mouse') {
      const picked = this.pickBookAt(event.clientX, event.clientY)
      if (picked !== this.hoveredId) {
        this.hoveredId = picked
        this.renderer.domElement.style.cursor = picked ? 'pointer' : 'default'
        this.callbacks.onHoverChange?.(picked)
        this.requestRender()
      }
    }
  }

  private onPointerUp = (event: PointerEvent) => {
    const down = this.pointerDown
    this.pointerDown = null
    try {
      if (this.renderer.domElement.hasPointerCapture(event.pointerId)) {
        this.renderer.domElement.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* Ignore release errors. */
    }
    if (!down || down.id !== event.pointerId) return
    if (down.moved) {
      // Continue gentle touch momentum decay
      if (Math.abs(this.scrollVelocity) > 0.15) this.requestRender()
      return
    }

    const picked = this.pickBookAt(event.clientX, event.clientY)
    if (!picked) {
      if (this.selectedId !== null) {
        this.selectedId = null
        this.callbacks.onSelectChange?.(null)
        this.requestRender()
      }
      return
    }
    // First click pinches and draws the book out for inspection; second click on the same book opens it.
    if (this.selectedId === picked) {
      this.callbacks.onOpenBook?.(picked)
    } else {
      this.selectedId = picked
      this.callbacks.onSelectChange?.(picked)
      this.requestRender()
    }
  }

  private onPointerCancel = () => {
    this.pointerDown = null
  }

  private onPointerLeave = () => {
    this.targetParallaxX = 0
    this.targetParallaxY = 0
    if (this.hoveredId !== null) {
      this.hoveredId = null
      this.renderer.domElement.style.cursor = 'default'
      this.callbacks.onHoverChange?.(null)
    }
    this.requestRender()
  }

  private requestRender() {
    if (this.disposed || this.contextLost || this.rafId) return
    this.lastFrameTime = performance.now()
    this.rafId = requestAnimationFrame(this.tick)
  }

  private tick = (now: number) => {
    this.rafId = 0
    if (this.disposed || this.contextLost) return

    const dt = clamp((now - this.lastFrameTime) / 1000, 0.004, 0.05)
    this.lastFrameTime = now

    let needsMore = false

    // 1. Progressive off-screen spine texture generation (6 books per frame, zero jank on huge shelves)
    if (this.pendingSpineQueue.length > 0) {
      const highRes = this.books.length <= 72 && window.innerWidth > 540
      const batch = this.pendingSpineQueue.splice(0, 6)
      for (const visual of batch) {
        if (!visual.spineBuilt) this.buildBookSpineTexture(visual, highRes)
      }
      if (this.pendingSpineQueue.length > 0) needsMore = true
    }

    // 2. Smooth vertical scroll inertia & damping
    if (!this.pointerDown && Math.abs(this.scrollVelocity) > 0.08) {
      this.targetScrollY = clamp(this.targetScrollY + this.scrollVelocity * dt, this.maxScrollY, this.minScrollY)
      this.scrollVelocity *= Math.exp(-7.5 * dt)
      if (this.targetScrollY === this.minScrollY || this.targetScrollY === this.maxScrollY) {
        this.scrollVelocity = 0
      }
      needsMore = true
    }

    const scrollEase = 1 - Math.exp(-12 * dt)
    const scrollDelta = this.targetScrollY - this.scrollY
    if (Math.abs(scrollDelta) > 0.0012) {
      this.scrollY += scrollDelta * scrollEase
      needsMore = true
    } else {
      this.scrollY = this.targetScrollY
    }
    this.notifyScroll()

    // 3. Subtle study parallax
    const parallaxEase = 1 - Math.exp(-6.5 * dt)
    if (Math.abs(this.targetParallaxX - this.parallaxX) > 0.0008 || Math.abs(this.targetParallaxY - this.parallaxY) > 0.0008) {
      this.parallaxX += (this.targetParallaxX - this.parallaxX) * parallaxEase
      this.parallaxY += (this.targetParallaxY - this.parallaxY) * parallaxEase
      needsMore = true
    } else {
      this.parallaxX = this.targetParallaxX
      this.parallaxY = this.targetParallaxY
    }

    // 4. Tactile 2nd-order spring top-edge pinch tilt (pivots cleanly on bottom-front spine edge)
    const pinchedId = this.selectedId ?? this.pinnedId

    for (const v of this.visuals) {
      const id = v.placed.book.id
      const targetPull = id === pinchedId ? 1 : id === this.hoveredId ? HOVER_PEEK_LEVEL : 0

      if (this.reducedMotion) {
        v.pull = targetPull
        v.pullVel = 0
      } else {
        const diff = targetPull - v.pull
        if (Math.abs(diff) > 0.001 || Math.abs(v.pullVel) > 0.004) {
          // Under-damped spring reproduces the crisp, weighty tilt of hooking a finger over the spine top.
          const accel = SPRING_STIFFNESS * diff - SPRING_DAMPING * v.pullVel
          v.pullVel += accel * dt
          v.pull = clamp(v.pull + v.pullVel * dt, -0.02, 1.12)
          needsMore = true
        } else {
          v.pull = targetPull
          v.pullVel = 0
        }
      }

      const p = Math.max(0, v.pull)
      v.group.position.set(v.baseX, v.baseY, v.baseZ + PULL_OUT_SLIDE * p)
      v.pivot.rotation.set(PULL_OUT_PITCH * p, 0, 0)
    }

    // 5. Camera & traveling gallery lighting rig
    // Slight elevated view (+0.48 Y above look target) reveals cream paper tops & book depth naturally.
    this.camera.position.set(this.parallaxX, this.scrollY + 0.48 + this.parallaxY, this.camDistance)
    this.camera.lookAt(this.parallaxX * 0.16, this.scrollY - 0.04, 0)

    this.keyLight.position.set(-3.4, this.scrollY + 6.4, 8.6)
    this.keyLight.target.position.set(0, this.scrollY - 0.4, 0)
    this.keyLight.target.updateMatrixWorld()

    this.rimLight.position.set(6.5, this.scrollY + 2.2, 4.2)

    const spanX = Math.max(1.8, this.innerWidth * 0.28)
    this.galleryLightL.position.set(-spanX, this.scrollY + 1.85, 2.35)
    this.galleryLightR.position.set(spanX, this.scrollY - 1.1, 2.35)

    this.renderer.render(this.scene, this.camera)

    if (needsMore) {
      this.rafId = requestAnimationFrame(this.tick)
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.resizeObserver.disconnect()
    this.detachEvents(this.renderer.domElement)
    this.clearBooks()
    this.clearCabinet()
    this.cabinetMaterials.dispose()
    this.sharedBooks.dispose()
    this.invisibleHitMaterial.dispose()
    this.renderer.dispose()
    this.renderer.forceContextLoss()
    this.renderer.domElement.remove()
  }
}
