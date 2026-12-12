import test from 'node:test'
import assert from 'node:assert/strict'
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec'
import { formatGeoLineDegree, frameTextAtlasPlaces, mergeTextMaps, type TextAtlasPlace, type TextAtlasResult } from '../../../shared/textAtlas.ts'
import { atlasStyle } from './mapStyle.ts'
import {
  buildGraticuleFeatureCollection,
  formatGeoLineBadge,
  GRATICULE_SOURCE,
  graticuleFocusTarget,
  graticuleLayers,
} from './graticule.ts'

function linePlace(overrides: Partial<TextAtlasPlace> = {}): TextAtlasPlace {
  return {
    id: 'geoline:lat:38',
    name: '三八线',
    modernName: '38°N',
    coordinates: [127.5, 38],
    imagePoint: null,
    source: 'Geographic Grid',
    featureCode: 'LAT',
    line: { axis: 'lat', degree: 38, focusSpan: [124.2, 129.6] },
    anchorCountries: ['KP', 'KR'],
    ...overrides,
  }
}

test('graticule style layers pass official MapLibre GL style validation on atlasStyle', () => {
  for (const locale of ['zh-CN', 'en']) {
    const base = atlasStyle('https://example.test', locale)
    const composed = {
      ...base,
      sources: {
        ...base.sources,
        [GRATICULE_SOURCE]: { type: 'geojson' as const, data: buildGraticuleFeatureCollection([linePlace()]) },
      },
      layers: [...base.layers, ...graticuleLayers()],
    }
    assert.deepEqual(validateStyleMin(composed), [])
  }
})

test('builds global dashed parallel, regional focus arc, and far-globe label features', () => {
  const fc = buildGraticuleFeatureCollection([linePlace()])
  const global = fc.features.find(f => f.properties.kind === 'global')
  const focus = fc.features.find(f => f.properties.kind === 'focus')
  const labels = fc.features.filter(f => f.properties.kind === 'label')

  assert.ok(global && global.geometry.type === 'LineString')
  assert.equal(global.geometry.coordinates[0]![0], -180)
  assert.equal(global.geometry.coordinates.at(-1)![0], 180)
  assert.ok(global.geometry.coordinates.every(([, lat]) => lat === 38))

  assert.ok(focus && focus.geometry.type === 'LineString')
  assert.equal(focus.geometry.coordinates[0]![0], 124.2)
  assert.equal(focus.geometry.coordinates.at(-1)![0], 129.6)

  assert.equal(labels.length, 3)
  assert.ok(labels.every(l => l.properties.label === '38°N'))
  // Quadrant labels stay >= 90 deg from the Korean primary marker at 127.5E.
  assert.ok(labels.every(l => l.geometry.type === 'Point' && Math.abs(l.geometry.coordinates[0]! - 127.5) >= 89))
})

test('splits antimeridian-crossing focus spans into monotonic MultiLineString segments', () => {
  const pacificParallel = linePlace({
    id: 'geoline:lat:30',
    name: '北纬30°',
    modernName: '30°N',
    coordinates: [-179, 30],
    line: { axis: 'lat', degree: 30, focusSpan: [175, 185] },
  })
  const fc = buildGraticuleFeatureCollection([pacificParallel])
  const focus = fc.features.find(f => f.properties.kind === 'focus')
  assert.ok(focus && focus.geometry.type === 'MultiLineString')
  assert.equal(focus.geometry.coordinates.length, 2)
  assert.equal(focus.geometry.coordinates[0]!.at(-1)![0], 180)
  assert.equal(focus.geometry.coordinates[1]![0]![0], -180)
})

test('computes meridian geometry, camera targets, badge text, and degree formatting cleanly', () => {
  const meridian = linePlace({
    id: 'geoline:lon:0',
    name: '本初子午线',
    modernName: '0°',
    coordinates: [0, 35],
    line: { axis: 'lon', degree: 0 },
  })
  const fc = buildGraticuleFeatureCollection([meridian])
  const global = fc.features.find(f => f.properties.kind === 'global')
  assert.ok(global && global.geometry.type === 'LineString')
  assert.equal(global.geometry.coordinates[0]![1], -85)
  assert.equal(global.geometry.coordinates.at(-1)![1], 85)
  assert.equal(fc.features.some(f => f.properties.kind === 'focus'), false)

  assert.deepEqual(graticuleFocusTarget(meridian, false), { mode: 'fly', center: [0, 35], zoom: 2.3 })
  const koreaTarget = graticuleFocusTarget(linePlace(), true)
  assert.equal(koreaTarget.mode, 'bounds')
  if (koreaTarget.mode === 'bounds') {
    assert.ok(koreaTarget.bounds[0][0] >= 124 && koreaTarget.bounds[1][0] <= 130)
    assert.equal(koreaTarget.options.maxZoom, 6.4)
  }

  assert.equal(formatGeoLineBadge({ name: '三八线', modernName: '38°N' }), '三八线 · 38°N')
  assert.equal(formatGeoLineBadge({ name: '38°N', modernName: '38°N' }), '38°N')
  assert.equal(formatGeoLineDegree({ axis: 'lat', degree: -23.436 }), '23.436°S')
  assert.equal(formatGeoLineDegree({ axis: 'lon', degree: 120 }), '120°E')
  assert.equal(formatGeoLineDegree({ axis: 'lat', degree: 0 }), '0°')
})

test('frameTextAtlasPlaces and mergeTextMaps project parallel anchors onto matching regional points without widening bounds across oceans', () => {
  const line = linePlace({ coordinates: [127, 38], line: { axis: 'lat', degree: 38, focusSpan: [124.2, 129.6] } })
  const towns: TextAtlasPlace[] = [
    { id: 'geonames:1', name: '永平', modernName: 'Yongp’yŏng', coordinates: [127.2, 38.01], imagePoint: null, source: 'GeoNames', sourceUrl: 'https://www.geonames.org/1/', featureCode: 'PPL', countryCode: 'KR' },
    { id: 'geonames:2', name: '华川', modernName: 'Hwacheon', coordinates: [127.71, 38.11], imagePoint: null, source: 'GeoNames', sourceUrl: 'https://www.geonames.org/2/', featureCode: 'PPL', countryCode: 'KR' },
    { id: 'geonames:3', name: '杨口', modernName: 'Yanggu', coordinates: [127.99, 38.1], imagePoint: null, source: 'GeoNames', sourceUrl: 'https://www.geonames.org/3/', featureCode: 'PPL', countryCode: 'KR' },
  ]
  const washington: TextAtlasPlace = {
    id: 'geonames:4140963', name: '华盛顿', modernName: 'Washington', coordinates: [-77.036, 38.895], imagePoint: null,
    source: 'GeoNames', sourceUrl: 'https://www.geonames.org/4140963/', featureCode: 'PPLC', countryCode: 'US',
  }

  const regional = frameTextAtlasPlaces([...towns, line])
  const framedLine = regional.places.find(p => p.id === 'geoline:lat:38')!
  assert.ok(Math.abs(framedLine.coordinates[0] - 127.595) < 0.05)
  assert.equal(framedLine.coordinates[1], 38)
  assert.ok(regional.bounds[1][0] - regional.bounds[0][0] < 2)

  // A distant non-Korean city must not drag 三八线 away from Korea.
  const framedWithUs = frameTextAtlasPlaces([washington, line])
  assert.equal(framedWithUs.places.find(p => p.id === 'geoline:lat:38')!.coordinates[0], 127)

  const standalone: TextAtlasResult = {
    cacheId: 'text-1', status: 'ready', unresolved: [], createdAt: 1, cached: false,
    map: { id: 'text-1', title: '赤道', period: '', number: '', places: [linePlace({ id: 'geoline:lat:0', name: '赤道', modernName: '0°', coordinates: [0, 0], line: { axis: 'lat', degree: 0 }, anchorCountries: undefined })], bounds: [[-10, -10], [10, 10]], center: [0, 0] },
  }
  const merged = mergeTextMaps([standalone])!
  assert.ok(merged.map!.bounds[1][0] - merged.map!.bounds[0][0] > 90)
})
