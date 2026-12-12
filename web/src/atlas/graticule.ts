import type { Feature, FeatureCollection, LineString, MultiLineString, Point } from 'geojson'
import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl'
import { formatGeoLineDegree } from '../../../shared/textAtlas.ts'
import type { AtlasPlace } from './catalog'

export const GRATICULE_SOURCE = 'atlas-geo-lines'
export const GRATICULE_GLOBAL_LAYER = 'atlas-geo-lines-global'
export const GRATICULE_FOCUS_GLOW_LAYER = 'atlas-geo-lines-focus-glow'
export const GRATICULE_FOCUS_LAYER = 'atlas-geo-lines-focus'
export const GRATICULE_LABEL_LAYER = 'atlas-geo-lines-labels'
export const GRATICULE_HIT_LAYER = 'atlas-geo-lines-hit'

interface GraticuleProps {
  kind: 'global' | 'focus' | 'label'
  placeId: string
  axis: 'lat' | 'lon'
  degree: number
  label: string
}

export type GraticuleFeature = Feature<LineString | MultiLineString | Point, GraticuleProps>
export type GraticuleFeatureCollection = FeatureCollection<LineString | MultiLineString | Point, GraticuleProps>

const IS_SELECTED: ExpressionSpecification = ['==', ['get', 'placeId'], ['global-state', 'selectedGeoLine']]
const wrapLon = (x: number) => (x >= -180 && x <= 180 ? x : ((x + 180) % 360 + 360) % 360 - 180)
const clampLat = (y: number) => Math.max(-85, Math.min(85, y))

function sampleAxisArc(axis: 'lat' | 'lon', fixedDeg: number, min: number, max: number, step: number): [number, number][] {
  const coords: [number, number][] = []
  const span = max - min
  const count = Math.max(1, Math.ceil(span / step))
  for (let i = 0; i <= count; i++) {
    const v = i === count ? max : min + (span * i) / count
    coords.push(axis === 'lat' ? [v, clampLat(fixedDeg)] : [wrapLon(fixedDeg), clampLat(v)])
  }
  return coords
}

function buildFocusSegments(axis: 'lat' | 'lon', degree: number, span: readonly [number, number]): LineString | MultiLineString {
  if (axis === 'lon') {
    const south = clampLat(Math.min(span[0], span[1]))
    const north = clampLat(Math.max(span[0], span[1]))
    return { type: 'LineString', coordinates: sampleAxisArc('lon', degree, south, north, 1) }
  }
  const west = wrapLon(span[0])
  const width = Math.max(0.5, Math.min(359.99, span[1] - span[0]))
  const east = west + width
  if (east <= 180) {
    return { type: 'LineString', coordinates: sampleAxisArc('lat', degree, west, east, 1) }
  }
  // Split across the antimeridian so GeoJSON segments remain monotonic in [-180, 180].
  return {
    type: 'MultiLineString',
    coordinates: [
      sampleAxisArc('lat', degree, west, 180, 1),
      sampleAxisArc('lat', degree, -180, wrapLon(east), 1),
    ],
  }
}

/** Build GeoJSON features for global dashed circles, regional focus arcs, and far-globe labels. */
export function buildGraticuleFeatureCollection(places: readonly AtlasPlace[]): GraticuleFeatureCollection {
  const features: GraticuleFeature[] = []
  for (const place of places) {
    if (!place.line) continue
    const { axis, degree, focusSpan } = place.line
    const degreeLabel = formatGeoLineDegree(place.line)
    const baseProps = { placeId: place.id, axis, degree, label: degreeLabel }

    features.push({
      type: 'Feature',
      properties: { ...baseProps, kind: 'global' },
      geometry: {
        type: 'LineString',
        coordinates: axis === 'lat'
          ? sampleAxisArc('lat', degree, -180, 180, 2)
          : sampleAxisArc('lon', degree, -85, 85, 2),
      },
    })

    if (focusSpan) {
      features.push({
        type: 'Feature',
        properties: { ...baseProps, kind: 'focus' },
        geometry: buildFocusSegments(axis, degree, focusSpan),
      })
    }

    const labelPoints: [number, number][] = axis === 'lat'
      ? [90, 180, -90].map(offset => [wrapLon(place.coordinates[0] + offset), clampLat(degree)])
      : [-45, 0, 45]
          .filter(lat => Math.abs(lat - place.coordinates[1]) >= 28)
          .map(lat => [wrapLon(degree), lat])

    for (const coordinates of labelPoints) {
      features.push({
        type: 'Feature',
        properties: { ...baseProps, kind: 'label' },
        geometry: { type: 'Point', coordinates },
      })
    }
  }
  return { type: 'FeatureCollection', features }
}

/** Style layers for graticule parallels/meridians on the 3D MapLibre globe. */
export function graticuleLayers(): LayerSpecification[] {
  return [
    {
      id: GRATICULE_GLOBAL_LAYER,
      type: 'line',
      source: GRATICULE_SOURCE,
      filter: ['==', ['get', 'kind'], 'global'],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': ['case', IS_SELECTED, '#a3633f', '#6b4d3c'],
        'line-opacity': ['case', IS_SELECTED, 0.72, 0.34],
        'line-width': ['interpolate', ['linear'], ['zoom'], 1, 1.05, 6, 1.45, 12, 1.85],
        'line-dasharray': [4, 4],
      },
    },
    {
      id: GRATICULE_FOCUS_GLOW_LAYER,
      type: 'line',
      source: GRATICULE_SOURCE,
      filter: ['==', ['get', 'kind'], 'focus'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', IS_SELECTED, '#c97b4b', '#a3633f'],
        'line-opacity': ['case', IS_SELECTED, 0.32, 0.14],
        'line-width': ['interpolate', ['linear'], ['zoom'], 1, 4.5, 6, 6.5, 12, 9.5],
        'line-blur': 2.5,
      },
    },
    {
      id: GRATICULE_FOCUS_LAYER,
      type: 'line',
      source: GRATICULE_SOURCE,
      filter: ['==', ['get', 'kind'], 'focus'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', IS_SELECTED, '#a3633f', '#7e4d37'],
        'line-opacity': ['case', IS_SELECTED, 0.94, 0.74],
        'line-width': ['interpolate', ['linear'], ['zoom'], 1, 1.7, 6, 2.3, 12, 3.0],
      },
    },
    {
      id: GRATICULE_LABEL_LAYER,
      type: 'symbol',
      source: GRATICULE_SOURCE,
      filter: ['==', ['get', 'kind'], 'label'],
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['sans-serif'],
        'text-size': 10.5,
        'text-padding': 8,
        'text-allow-overlap': false,
        'text-pitch-alignment': 'viewport',
      },
      paint: {
        'text-color': ['case', IS_SELECTED, '#8c4e2e', '#6f4e3c'],
        'text-opacity': ['case', IS_SELECTED, 0.9, 0.65],
        'text-halo-color': '#f5f0e1',
        'text-halo-width': 1.5,
      },
    },
    {
      id: GRATICULE_HIT_LAYER,
      type: 'line',
      source: GRATICULE_SOURCE,
      filter: ['any', ['==', ['get', 'kind'], 'global'], ['==', ['get', 'kind'], 'focus']],
      paint: {
        'line-color': '#000000',
        'line-opacity': 0,
        'line-width': 18,
      },
    },
  ]
}

export type GraticuleCameraTarget =
  | { mode: 'bounds'; bounds: [[number, number], [number, number]]; options: { padding: number; maxZoom: number } }
  | { mode: 'fly'; center: [number, number]; zoom: number }

/** Compute camera framing for selecting a parallel or meridian on the globe. */
export function graticuleFocusTarget(place: Pick<AtlasPlace, 'coordinates' | 'line'>, compact: boolean): GraticuleCameraTarget {
  const line = place.line
  if (!line?.focusSpan) {
    return { mode: 'fly', center: [wrapLon(place.coordinates[0]), clampLat(place.coordinates[1])], zoom: 2.3 }
  }
  const [rawA, rawB] = line.focusSpan
  if (line.axis === 'lat') {
    const west = wrapLon(rawA)
    const width = Math.max(1, Math.min(359.99, rawB - rawA))
    const lat = clampLat(line.degree)
    return {
      mode: 'bounds',
      bounds: [[west, clampLat(lat - 1.2)], [west + width, clampLat(lat + 1.2)]],
      options: { padding: compact ? 36 : 72, maxZoom: compact ? 6.4 : 7.0 },
    }
  }
  const south = clampLat(Math.min(rawA, rawB))
  const north = clampLat(Math.max(rawA, rawB))
  const lon = wrapLon(line.degree)
  return {
    mode: 'bounds',
    bounds: [[wrapLon(lon - 1.2), south], [wrapLon(lon - 1.2) + 2.4, north]],
    options: { padding: compact ? 36 : 72, maxZoom: compact ? 6.4 : 7.0 },
  }
}

/** Format concise badge text for a graticule line marker without duplicating an already-present degree label. */
export function formatGeoLineBadge(place: Pick<AtlasPlace, 'name' | 'modernName'>): string {
  const nameNorm = place.name.replace(/\s+/g, '').toLowerCase()
  const modernNorm = place.modernName.replace(/\s+/g, '').toLowerCase()
  if (!modernNorm || nameNorm === modernNorm || nameNorm.includes(modernNorm)) return place.name
  return `${place.name} · ${place.modernName}`
}
