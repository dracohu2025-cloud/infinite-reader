import * as THREE from 'three'
import type { DeskId } from '../settings'

export interface CabinetTheme {
  woodBase: string
  woodDark: string
  woodLight: string
  backBase: string
  backDark: string
  trimColor: string
  brassColor: string
  ambientColor: string
  ambientIntensity: number
  keyColor: string
  keyIntensity: number
  galleryLightColor: string
  galleryLightIntensity: number
  rimColor: string
  rimIntensity: number
  roughness: number
  painted: boolean
}

const CABINET_THEMES: Record<DeskId, CabinetTheme> = {
  // Deep American black walnut library cabinet
  walnut: {
    woodBase: '#533928',
    woodDark: '#332015',
    woodLight: '#73533d',
    backBase: '#3c271b',
    backDark: '#291a11',
    trimColor: '#452e20',
    brassColor: '#dfb86e',
    ambientColor: '#f8ead8',
    ambientIntensity: 1.0,
    keyColor: '#fff1da',
    keyIntensity: 1.58,
    galleryLightColor: '#ffdfb0',
    galleryLightIntensity: 1.42,
    rimColor: '#cddced',
    rimIntensity: 0.45,
    roughness: 0.62,
    painted: false,
  },
  // Warm Scandinavian white oak / linen study
  ash: {
    woodBase: '#b89f7d',
    woodDark: '#967c5b',
    woodLight: '#ceb897',
    backBase: '#8e785c',
    backDark: '#735f46',
    trimColor: '#a68d6c',
    brassColor: '#b99352',
    ambientColor: '#fff9f0',
    ambientIntensity: 1.15,
    keyColor: '#fff6e8',
    keyIntensity: 1.4,
    galleryLightColor: '#ffe7c4',
    galleryLightIntensity: 0.9,
    rimColor: '#d9e6f2',
    rimIntensity: 0.5,
    roughness: 0.72,
    painted: false,
  },
  // Ebonized smoked charcoal oak
  ink: {
    woodBase: '#393f45',
    woodDark: '#252a2f',
    woodLight: '#4f575f',
    backBase: '#282e34',
    backDark: '#1b1f24',
    trimColor: '#30363c',
    brassColor: '#d9b571',
    ambientColor: '#ebf0f7',
    ambientIntensity: 1.02,
    keyColor: '#fff3e2',
    keyIntensity: 1.64,
    galleryLightColor: '#ffdfa8',
    galleryLightIntensity: 1.42,
    rimColor: '#bfd3e8',
    rimIntensity: 0.5,
    roughness: 0.66,
    painted: false,
  },
  // Classic British sage-green painted wood library with warm oak accents
  baize: {
    woodBase: '#5d7061',
    woodDark: '#425346',
    woodLight: '#738877',
    backBase: '#3f5043',
    backDark: '#2e3c32',
    trimColor: '#4e6052',
    brassColor: '#c8a35e',
    ambientColor: '#f7f4ea',
    ambientIntensity: 1.1,
    keyColor: '#fff6e4',
    keyIntensity: 1.45,
    galleryLightColor: '#ffe5ba',
    galleryLightIntensity: 0.95,
    rimColor: '#d8e5df',
    rimIntensity: 0.45,
    roughness: 0.74,
    painted: true,
  },
  // Honed pale limestone & bleached oak gallery shelf
  stone: {
    woodBase: '#c2bdb1',
    woodDark: '#a09b8f',
    woodLight: '#d5d1c6',
    backBase: '#979286',
    backDark: '#7c776c',
    trimColor: '#b2ada1',
    brassColor: '#ae8d56',
    ambientColor: '#fffcf7',
    ambientIntensity: 1.18,
    keyColor: '#fff8ed',
    keyIntensity: 1.38,
    galleryLightColor: '#ffe9c9',
    galleryLightIntensity: 0.85,
    rimColor: '#dce6ee',
    rimIntensity: 0.5,
    roughness: 0.78,
    painted: true,
  },
}

export function cabinetThemeForDesk(desk: DeskId): CabinetTheme {
  return CABINET_THEMES[desk] ?? CABINET_THEMES.walnut
}

function seededRng(seed: number): () => number {
  let s = (seed || 1) >>> 0
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
}

export interface WoodMaterialSet {
  plankMaterial: THREE.MeshStandardMaterial
  stileMaterial: THREE.MeshStandardMaterial
  backMaterial: THREE.MeshStandardMaterial
  brassMaterial: THREE.MeshStandardMaterial
  glowStripMaterial: THREE.MeshBasicMaterial
  dispose(): void
}

function createWoodGrainCanvas(
  baseHex: string,
  darkHex: string,
  lightHex: string,
  vertical: boolean,
  painted: boolean,
  grooves: boolean,
  seed: number,
): { color: HTMLCanvasElement; bump: HTMLCanvasElement } {
  const W = 512
  const H = 512
  const color = document.createElement('canvas')
  color.width = W
  color.height = H
  const c = color.getContext('2d')!

  const bump = document.createElement('canvas')
  bump.width = W
  bump.height = H
  const b = bump.getContext('2d')!

  const rand = seededRng(seed)
  c.fillStyle = baseHex
  c.fillRect(0, 0, W, H)
  b.fillStyle = '#808080'
  b.fillRect(0, 0, W, H)

  const grainAlpha = painted ? 0.055 : 0.14
  const streakCount = painted ? 180 : 340

  c.save()
  b.save()
  if (vertical) {
    c.translate(W / 2, H / 2); c.rotate(Math.PI / 2); c.translate(-W / 2, -H / 2)
    b.translate(W / 2, H / 2); b.rotate(Math.PI / 2); b.translate(-W / 2, -H / 2)
  }

  // Flowing hardwood cathedral & ribbon grain
  for (let i = 0; i < streakCount; i++) {
    const y = rand() * H
    const thickness = 1 + rand() * (painted ? 2.5 : 4.2)
    const amp = 1.5 + rand() * 5.5
    const freq = 0.008 + rand() * 0.016
    const phase = rand() * Math.PI * 2
    const isDark = rand() > 0.36
    c.strokeStyle = isDark ? darkHex : lightHex
    c.globalAlpha = grainAlpha * (0.45 + rand() * 0.8)
    c.lineWidth = thickness
    c.beginPath()
    for (let x = 0; x <= W; x += 16) {
      const yy = y + Math.sin(x * freq + phase) * amp
      if (x === 0) c.moveTo(x, yy)
      else c.lineTo(x, yy)
    }
    c.stroke()

    b.strokeStyle = isDark ? 'rgba(60,60,60,0.22)' : 'rgba(195,195,195,0.16)'
    b.lineWidth = Math.max(1, thickness * 0.7)
    b.stroke()
  }

  // Fine wood pores
  const pores = painted ? 900 : 2400
  c.globalAlpha = painted ? 0.04 : 0.1
  for (let i = 0; i < pores; i++) {
    const x = rand() * W
    const y = rand() * H
    const len = 6 + rand() * 24
    c.fillStyle = rand() > 0.4 ? darkHex : lightHex
    c.fillRect(x, y, len, 1)
    b.fillStyle = 'rgba(50,50,50,0.18)'
    b.fillRect(x, y, len, 1)
  }
  c.restore()
  b.restore()

  // Recessed vertical beadboard/tongue-and-groove paneling on the cabinet back wall
  if (grooves) {
    const panels = 6
    const step = W / panels
    for (let i = 0; i < panels; i++) {
      const x = Math.round(i * step)
      const g = c.createLinearGradient(x - 5, 0, x + 5, 0)
      g.addColorStop(0, 'rgba(0,0,0,0)')
      g.addColorStop(0.45, 'rgba(0,0,0,0.45)')
      g.addColorStop(0.6, 'rgba(255,255,255,0.08)')
      g.addColorStop(1, 'rgba(0,0,0,0)')
      c.fillStyle = g
      c.fillRect(x - 5, 0, 10, H)

      const bg = b.createLinearGradient(x - 5, 0, x + 5, 0)
      bg.addColorStop(0, 'rgba(128,128,128,0)')
      bg.addColorStop(0.5, 'rgba(28,28,28,0.92)')
      bg.addColorStop(1, 'rgba(128,128,128,0)')
      b.fillStyle = bg
      b.fillRect(x - 5, 0, 10, H)
    }
  }

  return { color, bump }
}

export function createCabinetMaterials(desk: DeskId, maxAnisotropy: number): WoodMaterialSet {
  const theme = cabinetThemeForDesk(desk)
  const aniso = Math.min(8, maxAnisotropy)
  const textures: THREE.Texture[] = []

  const makeTex = (canvas: HTMLCanvasElement, srgb: boolean, repeatX: number, repeatY: number) => {
    const tex = new THREE.CanvasTexture(canvas)
    if (srgb) tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.repeat.set(repeatX, repeatY)
    tex.anisotropy = aniso
    tex.needsUpdate = true
    textures.push(tex)
    return tex
  }

  const plankCanvases = createWoodGrainCanvas(theme.woodBase, theme.woodDark, theme.woodLight, false, theme.painted, false, 101)
  const plankMaterial = new THREE.MeshStandardMaterial({
    map: makeTex(plankCanvases.color, true, 3, 1),
    bumpMap: makeTex(plankCanvases.bump, false, 3, 1),
    bumpScale: theme.painted ? 0.012 : 0.024,
    roughness: theme.roughness,
    metalness: 0.04,
  })

  const stileCanvases = createWoodGrainCanvas(theme.trimColor, theme.woodDark, theme.woodLight, true, theme.painted, false, 202)
  const stileMaterial = new THREE.MeshStandardMaterial({
    map: makeTex(stileCanvases.color, true, 1, 3),
    bumpMap: makeTex(stileCanvases.bump, false, 1, 3),
    bumpScale: theme.painted ? 0.012 : 0.022,
    roughness: theme.roughness + 0.03,
    metalness: 0.03,
  })

  const backCanvases = createWoodGrainCanvas(theme.backBase, theme.backDark, theme.woodBase, true, theme.painted, true, 303)
  const backMaterial = new THREE.MeshStandardMaterial({
    map: makeTex(backCanvases.color, true, 2.5, 2.5),
    bumpMap: makeTex(backCanvases.bump, false, 2.5, 2.5),
    bumpScale: 0.04,
    roughness: Math.min(0.95, theme.roughness + 0.16),
    metalness: 0.02,
  })

  const brassMaterial = new THREE.MeshStandardMaterial({
    color: new THREE.Color(theme.brassColor),
    emissive: new THREE.Color('#2a1d06'),
    emissiveIntensity: 0.14,
    roughness: 0.26,
    metalness: 0.74,
  })

  const glowStripMaterial = new THREE.MeshBasicMaterial({
    color: new THREE.Color('#ffebc4'),
    transparent: true,
    opacity: 0.72,
  })

  return {
    plankMaterial,
    stileMaterial,
    backMaterial,
    brassMaterial,
    glowStripMaterial,
    dispose() {
      for (const tex of textures) tex.dispose()
      plankMaterial.dispose()
      stileMaterial.dispose()
      backMaterial.dispose()
      brassMaterial.dispose()
      glowStripMaterial.dispose()
    },
  }
}

export interface SharedBookMaterials {
  pageTopMaterial: THREE.MeshStandardMaterial
  pageForeMaterial: THREE.MeshStandardMaterial
  shadowMaterial: THREE.MeshBasicMaterial
  ribbonMaterial: THREE.MeshStandardMaterial
  dispose(): void
}

/** Shared ivory paper-block textures, contact shadow plane material, and silk bookmark ribbon material. */
export function createSharedBookMaterials(maxAnisotropy: number): SharedBookMaterials {
  const aniso = Math.min(4, maxAnisotropy)
  const textures: THREE.Texture[] = []

  const buildPageEdge = (horizontal: boolean, seed: number) => {
    const W = 256
    const H = 256
    const canvas = document.createElement('canvas')
    canvas.width = W
    canvas.height = H
    const c = canvas.getContext('2d')!
    const bump = document.createElement('canvas')
    bump.width = W
    bump.height = H
    const b = bump.getContext('2d')!

    const rand = seededRng(seed)
    c.fillStyle = '#ede5d2'
    c.fillRect(0, 0, W, H)
    b.fillStyle = '#808080'
    b.fillRect(0, 0, W, H)

    // Fine layered paper leaves
    for (let i = 0; i < W; i += 2) {
      const shade = rand()
      const fill = shade > 0.65 ? 'rgba(130,108,76,0.16)' : shade < 0.25 ? 'rgba(255,252,244,0.28)' : 'rgba(160,140,108,0.08)'
      c.fillStyle = fill
      b.fillStyle = shade > 0.5 ? 'rgba(65,65,65,0.28)' : 'rgba(185,185,185,0.22)'
      if (horizontal) {
        c.fillRect(0, i, W, 1)
        b.fillRect(0, i, W, 1)
      } else {
        c.fillRect(i, 0, 1, H)
        b.fillRect(i, 0, 1, H)
      }
    }

    // Subtle age darkening near outer borders
    const edgeGrad = horizontal
      ? c.createLinearGradient(0, 0, W, 0)
      : c.createLinearGradient(0, 0, 0, H)
    edgeGrad.addColorStop(0, 'rgba(90,72,48,0.18)')
    edgeGrad.addColorStop(0.12, 'rgba(90,72,48,0)')
    edgeGrad.addColorStop(0.88, 'rgba(90,72,48,0)')
    edgeGrad.addColorStop(1, 'rgba(90,72,48,0.2)')
    c.fillStyle = edgeGrad
    c.fillRect(0, 0, W, H)

    const map = new THREE.CanvasTexture(canvas)
    map.colorSpace = THREE.SRGBColorSpace
    map.anisotropy = aniso
    map.needsUpdate = true
    const bumpMap = new THREE.CanvasTexture(bump)
    bumpMap.anisotropy = aniso
    bumpMap.needsUpdate = true
    textures.push(map, bumpMap)
    return { map, bumpMap }
  }

  const topTex = buildPageEdge(false, 404)
  const foreTex = buildPageEdge(false, 505)

  const pageTopMaterial = new THREE.MeshStandardMaterial({
    map: topTex.map,
    bumpMap: topTex.bumpMap,
    bumpScale: 0.015,
    roughness: 0.88,
    metalness: 0.02,
  })
  const pageForeMaterial = new THREE.MeshStandardMaterial({
    map: foreTex.map,
    bumpMap: foreTex.bumpMap,
    bumpScale: 0.018,
    roughness: 0.9,
    metalness: 0.01,
  })

  // Soft rectangular contact shadow texture beneath each book
  const shCanvas = document.createElement('canvas')
  shCanvas.width = 64
  shCanvas.height = 64
  const sc = shCanvas.getContext('2d')!
  const sg = sc.createRadialGradient(32, 32, 8, 32, 32, 31)
  sg.addColorStop(0, 'rgba(8,5,2,0.58)')
  sg.addColorStop(0.68, 'rgba(8,5,2,0.34)')
  sg.addColorStop(1, 'rgba(8,5,2,0)')
  sc.fillStyle = sg
  sc.fillRect(0, 0, 64, 64)
  const shadowTex = new THREE.CanvasTexture(shCanvas)
  shadowTex.needsUpdate = true
  textures.push(shadowTex)

  const shadowMaterial = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    depthWrite: false,
  })

  const ribbonMaterial = new THREE.MeshStandardMaterial({
    color: new THREE.Color('#8e292b'),
    roughness: 0.52,
    metalness: 0.12,
    side: THREE.DoubleSide,
  })

  return {
    pageTopMaterial,
    pageForeMaterial,
    shadowMaterial,
    ribbonMaterial,
    dispose() {
      for (const tex of textures) tex.dispose()
      pageTopMaterial.dispose()
      pageForeMaterial.dispose()
      shadowMaterial.dispose()
      ribbonMaterial.dispose()
    },
  }
}
