import type { AtlasGeoLine, AtlasPlace, BookMap } from './atlas'

export const TEXT_ATLAS_MAX_CHARS = 6000
export interface TextAtlasLocator {
  chapter: number
  start: number
  end: number
}
export type TextAtlasPlaceSource = 'GeoNames' | 'Natural Earth' | 'Geographic Grid'
export interface TextAtlasPlace extends AtlasPlace {
  source: TextAtlasPlaceSource
  sourceUrl?: string
  featureCode: string
  countryCode?: string
  historicalAlias?: boolean
  /** Optional country filter used when anchoring a regional parallel/meridian to companion places. */
  anchorCountries?: readonly string[]
}
export interface TextAtlasResult {
  /** Stable passage-cache identity, including results with no resolved places. */
  cacheId?: string
  status: 'ready' | 'uncertain'
  map: (Omit<BookMap, 'image' | 'places'> & { places: TextAtlasPlace[] }) | null
  unresolved: string[]
  createdAt: number
  cached: boolean
  /** Book-scoped removals apply to every passage, including older cached results. */
  excludedPlaceIds?: string[]
  /** Source-chapter offset ranges where this passage appeared in the book. */
  locators?: TextAtlasLocator[]
}

export function mergeTextLocators(
  existing: readonly TextAtlasLocator[] = [],
  incoming?: TextAtlasLocator,
): TextAtlasLocator[] | undefined {
  const list: TextAtlasLocator[] = []
  const seen = new Set<string>()
  for (const loc of [...existing, ...(incoming ? [incoming] : [])]) {
    const key = `${loc.chapter}:${loc.start}:${loc.end}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ chapter: loc.chapter, start: loc.start, end: loc.end })
    if (list.length >= 64) break
  }
  return list.length ? list : undefined
}

export function excludeTextPlaces(result: TextAtlasResult, ids: Iterable<string>): TextAtlasResult {
  const excluded = new Set([...(result.excludedPlaceIds ?? []), ...ids])
  const places = result.map?.places.filter(p => !excluded.has(p.id)) ?? []
  return { ...result, excludedPlaceIds: [...excluded], map: result.map && places.length
    ? { ...result.map, ...frameTextAtlasPlaces(places) } : null }
}

const wrapLon = (x: number) => (x >= -180 && x < 180 ? x : ((x + 180) % 360 + 360) % 360 - 180)
const clampLat = (y: number) => Math.max(-85, Math.min(85, y))

function shortestLonSpan(longitudes: readonly number[]): [number, number] {
  const xs = longitudes.map(x => (x + 360) % 360).sort((a, b) => a - b)
  let gap = -1, start = 0
  for (let i = 0; i < xs.length; i++) {
    const next = (i + 1) % xs.length, distance = xs[next]! + (next === 0 ? 360 : 0) - xs[i]!
    if (distance > gap) { gap = distance; start = next }
  }
  const west = wrapLon(xs[start]!)
  return [west, west + 360 - gap]
}

/** Fit the shortest longitude arc, including passages spanning the date line. */
export function textMapExtent(points: [number, number][]): Pick<BookMap, 'bounds' | 'center'> {
  const [west, east] = shortestLonSpan(points.map(p => p[0]))
  const ys = points.map(p => clampLat(p[1]))
  const south = Math.min(...ys), north = Math.max(...ys)
  const dx = Math.max(.08, (east - west) * .15), dy = Math.max(.06, (north - south) * .15)
  const left = wrapLon(west - dx), width = Math.min(359.99, east - west + 2 * dx)
  return { bounds: [[left, Math.max(-85, south - dy)], [left + width, Math.min(85, north + dy)]], center: [wrapLon((west + east) / 2), (south + north) / 2] }
}

function projectGeoLine(place: TextAtlasPlace, points: readonly TextAtlasPlace[]): TextAtlasPlace {
  if (!place.line) return place
  const line = place.line
  const eligible = place.anchorCountries?.length
    ? points.filter(p => p.countryCode && place.anchorCountries!.includes(p.countryCode))
    : points
  if (!eligible.length) return place
  if (line.axis === 'lat') {
    const [west, east] = shortestLonSpan(eligible.map(p => p.coordinates[0]))
    const span = east - west
    const centerLon = wrapLon((west + east) / 2)
    let focusSpan: [number, number] | undefined = line.focusSpan
    if (span <= 50) {
      const pad = Math.max(2.4, span * 0.45)
      const left = wrapLon(west - pad)
      focusSpan = [left, left + Math.min(359.99, span + 2 * pad)]
    }
    return {
      ...place,
      coordinates: [centerLon, line.degree],
      line: { ...line, ...(focusSpan ? { focusSpan } : {}) },
    }
  }
  const ys = eligible.map(p => clampLat(p.coordinates[1]))
  const south = Math.min(...ys), north = Math.max(...ys)
  const span = north - south
  const centerLat = (south + north) / 2
  const focusSpan: [number, number] | undefined = span <= 40
    ? [Math.max(-85, south - Math.max(2, span * 0.45)), Math.min(85, north + Math.max(2, span * 0.45))]
    : line.focusSpan
  return {
    ...place,
    coordinates: [line.degree, centerLat],
    line: { ...line, ...(focusSpan ? { focusSpan } : {}) },
  }
}

/** Format a latitude/longitude coordinate into compact cartographic degree notation (e.g. 38°N, 120°E, 0°). */
export function formatGeoLineDegree(line: Pick<AtlasGeoLine, 'axis' | 'degree'>): string {
  const rounded = Number(Math.abs(line.degree).toFixed(4))
  if (rounded === 0 || (line.axis === 'lon' && rounded === 180)) return `${rounded}°`
  const hemisphere = line.axis === 'lat'
    ? (line.degree >= 0 ? 'N' : 'S')
    : (line.degree >= 0 ? 'E' : 'W')
  return `${rounded}°${hemisphere}`
}

/** Project graticule line anchors onto companion point places and compute a sensible map viewport. */
export function frameTextAtlasPlaces(places: readonly TextAtlasPlace[]): Pick<NonNullable<TextAtlasResult['map']>, 'places' | 'bounds' | 'center'> {
  if (!places.length) return { places: [], bounds: [[-10, -10], [10, 10]], center: [0, 0] }
  const pointPlaces = places.filter(p => !p.line)
  const framed = places.map(p => projectGeoLine(p, pointPlaces))
  if (pointPlaces.length) {
    return { places: framed, ...textMapExtent(framed.map(p => p.coordinates)) }
  }
  const extentPoints: [number, number][] = []
  for (const place of framed) {
    const line = place.line!
    if (line.axis === 'lat') {
      const span = line.focusSpan ?? [wrapLon(place.coordinates[0] - 55), wrapLon(place.coordinates[0] - 55) + 110]
      const yPad = line.focusSpan ? 1.5 : 30
      extentPoints.push([span[0], clampLat(line.degree - yPad)], [wrapLon(span[1]), clampLat(line.degree + yPad)])
    } else {
      const span = line.focusSpan ?? [Math.max(-70, place.coordinates[1] - 40), Math.min(70, place.coordinates[1] + 40)]
      const xPad = line.focusSpan ? 1.5 : 48
      extentPoints.push([wrapLon(line.degree - xPad), span[0]], [wrapLon(line.degree + xPad), span[1]])
    }
  }
  return { places: framed, ...textMapExtent(extentPoints) }
}

/** Saved passage results are the source of truth; no shared read/modify/write can lose a place. */
export function mergeTextMaps(results: TextAtlasResult[], excludedPlaceIds: string[] = []): TextAtlasResult | null {
  const excluded = new Set([...excludedPlaceIds, ...results.flatMap(r => r.excludedPlaceIds ?? [])])
  const latest = new Map<string, TextAtlasResult>()
  for (const result of results) {
    const id = result.cacheId ?? result.map?.id
    if (id && (!latest.has(id) || result.createdAt >= latest.get(id)!.createdAt)) latest.set(id, result)
  }
  const ready = [...latest.values()].filter(r => r.status === 'ready' && r.map?.places.length)
    .sort((a, b) => a.createdAt - b.createdAt || a.map!.id.localeCompare(b.map!.id))
  const places = new Map<string, TextAtlasPlace>()
  for (const result of ready) for (const place of result.map!.places) if (!excluded.has(place.id)) places.set(place.id, place)
  if (!places.size) return null
  const all = [...places.values()]
  return {
    status: 'ready', cached: true, createdAt: ready[ready.length - 1]!.createdAt, unresolved: [], excludedPlaceIds: [...excluded],
    map: { id: 'text-book', title: '文字地点汇总', period: '', number: '',
      ...frameTextAtlasPlaces(all) },
  }
}
