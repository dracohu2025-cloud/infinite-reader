export interface AtlasGeoLine {
  axis: 'lat' | 'lon'
  degree: number
  /** Perpendicular axis span [min, max] emphasized around local passage context. */
  focusSpan?: [number, number]
}

export interface AtlasPlace {
  id: string
  name: string
  modernName: string
  coordinates: [number, number]
  /** Location in the original, unrotated image. AI anchors are approximate. */
  imagePoint: [number, number] | null
  /** Present when this place is a latitude parallel or longitude meridian line. */
  line?: AtlasGeoLine
}

export interface BookMap {
  id: string
  title: string
  period: string
  number: string
  bounds: [[number, number], [number, number]]
  center: [number, number]
  image: { sha256: string; bytes: number }
  places: AtlasPlace[]
  recognition?: { model: string; unresolved: string[] }
}

export interface AtlasRecognition {
  status: 'recognized' | 'not_map' | 'uncertain'
  map: BookMap | null
  message: string
  model: string
  recognizedAt: number
  cached: boolean
}
