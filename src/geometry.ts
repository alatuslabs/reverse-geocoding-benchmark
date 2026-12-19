import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { GeoPoint } from './types.ts'

const EARTH_RADIUS_M = 6_371_008.8
const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

export type Position2D = readonly [number, number]
export type LinearRing = readonly Position2D[]
export type PolygonCoords = readonly LinearRing[]
export type MultiPolygonCoords = readonly PolygonCoords[]

export type PolygonGeometry =
  | { readonly type: 'Polygon'; readonly coordinates: PolygonCoords }
  | { readonly type: 'MultiPolygon'; readonly coordinates: MultiPolygonCoords }

export type BoundingBox = {
  readonly minLon: number
  readonly minLat: number
  readonly maxLon: number
  readonly maxLat: number
}

export type NamedPolygonFeature = {
  readonly id: string
  readonly name: string
  readonly countryCode?: string
  readonly adminLevel?: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly geometry: PolygonGeometry
  readonly bbox: BoundingBox
}

export type AddressPointFeature = {
  readonly id: string
  readonly latitude: number
  readonly longitude: number
  readonly properties: Readonly<Record<string, unknown>>
}

export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLon = (lon2 - lon1) * DEG_TO_RAD
  const rLat1 = lat1 * DEG_TO_RAD
  const rLat2 = lat2 * DEG_TO_RAD
  const sinLat = Math.sin(dLat / 2)
  const sinLon = Math.sin(dLon / 2)
  const a = sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLon * sinLon
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)))
}

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  return haversineMeters(lat1, lon1, lat2, lon2) / 1000
}

export function destinationPoint(
  latitude: number,
  longitude: number,
  bearingDeg: number,
  distanceM: number
): GeoPoint {
  const angularDistance = distanceM / EARTH_RADIUS_M
  const bearing = bearingDeg * DEG_TO_RAD
  const lat1 = latitude * DEG_TO_RAD
  const lon1 = longitude * DEG_TO_RAD

  const sinLat1 = Math.sin(lat1)
  const cosLat1 = Math.cos(lat1)
  const sinAd = Math.sin(angularDistance)
  const cosAd = Math.cos(angularDistance)

  const lat2 = Math.asin(
    Math.max(-1, Math.min(1, sinLat1 * cosAd + cosLat1 * sinAd * Math.cos(bearing)))
  )
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(bearing) * sinAd * cosLat1,
      cosAd - sinLat1 * Math.sin(lat2)
    )

  const wrappedLon = ((((lon2 * RAD_TO_DEG) + 540) % 360) - 180)
  return {
    latitude: Number((lat2 * RAD_TO_DEG).toFixed(7)),
    longitude: Number(wrappedLon.toFixed(7))
  }
}

export function initialBearingDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const rLat1 = lat1 * DEG_TO_RAD
  const rLat2 = lat2 * DEG_TO_RAD
  const dLon = (lon2 - lon1) * DEG_TO_RAD
  const y = Math.sin(dLon) * Math.cos(rLat2)
  const x =
    Math.cos(rLat1) * Math.sin(rLat2) -
    Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon)
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360
}

export function computeGeometryBbox(geometry: PolygonGeometry): BoundingBox {
  let minLon = Number.POSITIVE_INFINITY
  let minLat = Number.POSITIVE_INFINITY
  let maxLon = Number.NEGATIVE_INFINITY
  let maxLat = Number.NEGATIVE_INFINITY

  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (const [lon, lat] of ring) {
        if (lon < minLon) minLon = lon
        if (lon > maxLon) maxLon = lon
        if (lat < minLat) minLat = lat
        if (lat > maxLat) maxLat = lat
      }
    }
  }

  return { minLon, minLat, maxLon, maxLat }
}

export function bboxContainsPoint(
  bbox: BoundingBox,
  longitude: number,
  latitude: number
): boolean {
  return (
    longitude >= bbox.minLon &&
    longitude <= bbox.maxLon &&
    latitude >= bbox.minLat &&
    latitude <= bbox.maxLat
  )
}

export function bboxesOverlap(
  a: BoundingBox,
  b: BoundingBox,
  toleranceDeg = 0
): boolean {
  return !(
    a.maxLon + toleranceDeg < b.minLon ||
    b.maxLon + toleranceDeg < a.minLon ||
    a.maxLat + toleranceDeg < b.minLat ||
    b.maxLat + toleranceDeg < a.minLat
  )
}

function pointInRing(
  longitude: number,
  latitude: number,
  ring: LinearRing
): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i]
    const pj = ring[j]
    if (pi === undefined || pj === undefined) continue
    const xi = pi[0]
    const yi = pi[1]
    const xj = pj[0]
    const yj = pj[1]

    const intersects =
      yi > latitude !== yj > latitude &&
      longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi
    if (intersects) {
      inside = !inside
    }
  }
  return inside
}

export function pointInPolygonCoords(
  longitude: number,
  latitude: number,
  polygon: PolygonCoords
): boolean {
  const outer = polygon[0]
  if (outer === undefined || !pointInRing(longitude, latitude, outer)) {
    return false
  }
  for (let holeIndex = 1; holeIndex < polygon.length; holeIndex++) {
    const hole = polygon[holeIndex]
    if (hole !== undefined && pointInRing(longitude, latitude, hole)) {
      return false
    }
  }
  return true
}

export function pointInGeometry(
  longitude: number,
  latitude: number,
  geometry: PolygonGeometry,
  bbox?: BoundingBox
): boolean {
  if (bbox !== undefined && !bboxContainsPoint(bbox, longitude, latitude)) {
    return false
  }
  if (geometry.type === 'Polygon') {
    return pointInPolygonCoords(longitude, latitude, geometry.coordinates)
  }
  return geometry.coordinates.some((polygon) =>
    pointInPolygonCoords(longitude, latitude, polygon)
  )
}

/**
 * Local equirectangular projection around the query point is accurate to < 0.1%
 * at boundary-transect distances (meters to tens of kilometers).
 */
export function distancePointToSegmentMeters(
  latitude: number,
  longitude: number,
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const cosLat = Math.cos(latitude * DEG_TO_RAD)
  const metersPerDegLat = EARTH_RADIUS_M * DEG_TO_RAD
  const metersPerDegLon = metersPerDegLat * cosLat

  const ax = (lon1 - longitude) * metersPerDegLon
  const ay = (lat1 - latitude) * metersPerDegLat
  const bx = (lon2 - longitude) * metersPerDegLon
  const by = (lat2 - latitude) * metersPerDegLat

  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) {
    return Math.hypot(ax, ay)
  }

  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq))
  const projX = ax + t * dx
  const projY = ay + t * dy
  return Math.hypot(projX, projY)
}

export function distanceToGeometryBoundaryMeters(
  latitude: number,
  longitude: number,
  geometry: PolygonGeometry
): number {
  let minDistance = Number.POSITIVE_INFINITY
  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates

  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i]
        const b = ring[i + 1]
        if (a === undefined || b === undefined) continue
        const dist = distancePointToSegmentMeters(
          latitude,
          longitude,
          a[1],
          a[0],
          b[1],
          b[0]
        )
        if (dist < minDistance) {
          minDistance = dist
        }
      }
    }
  }

  return minDistance
}

export type SharedBoundarySubsegment = {
  readonly startLat: number
  readonly startLon: number
  readonly endLat: number
  readonly endLon: number
  readonly midLat: number
  readonly midLon: number
  readonly lengthM: number
}

/**
 * Finds the longest sub-segment of edge (a -> b) that coincides with an edge of `other`
 * within `toleranceM` along its full overlap length. Rejects single-vertex point contacts
 * and gapped polygons.
 */
export function findSharedBoundarySubsegment(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  other: PolygonGeometry,
  toleranceM: number,
  minOverlapM: number
): SharedBoundarySubsegment | null {
  const refLat = (lat1 + lat2) / 2
  const refLon = (lon1 + lon2) / 2
  const cosLat = Math.cos(refLat * DEG_TO_RAD)
  const metersPerDegLat = EARTH_RADIUS_M * DEG_TO_RAD
  const metersPerDegLon = metersPerDegLat * cosLat

  const toLocal = (lat: number, lon: number): [number, number] => [
    (lon - refLon) * metersPerDegLon,
    (lat - refLat) * metersPerDegLat
  ]

  const [ax, ay] = toLocal(lat1, lon1)
  const [bx, by] = toLocal(lat2, lon2)
  const dx = bx - ax
  const dy = by - ay
  const segLen = Math.hypot(dx, dy)
  if (segLen < minOverlapM) return null

  const ux = dx / segLen
  const uy = dy / segLen

  let best: SharedBoundarySubsegment | null = null
  const polygons =
    other.type === 'Polygon' ? [other.coordinates] : other.coordinates

  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (let i = 0; i < ring.length - 1; i++) {
        const c = ring[i]
        const d = ring[i + 1]
        if (c === undefined || d === undefined) continue
        const [cx, cy] = toLocal(c[1], c[0])
        const [dx2, dy2] = toLocal(d[1], d[0])
        const tc = (cx - ax) * ux + (cy - ay) * uy
        const td = (dx2 - ax) * ux + (dy2 - ay) * uy
        const t0 = Math.max(0, Math.min(tc, td))
        const t1 = Math.min(segLen, Math.max(tc, td))
        const overlapLen = t1 - t0
        if (overlapLen < minOverlapM) continue

        // Verify both endpoints of the overlapping sub-segment lie within toleranceM of edge (c -> d).
        const startRatio = t0 / segLen
        const endRatio = t1 / segLen
        const sLat = lat1 + (lat2 - lat1) * startRatio
        const sLon = lon1 + (lon2 - lon1) * startRatio
        const eLat = lat1 + (lat2 - lat1) * endRatio
        const eLon = lon1 + (lon2 - lon1) * endRatio

        const startDist = distancePointToSegmentMeters(
          sLat,
          sLon,
          c[1],
          c[0],
          d[1],
          d[0]
        )
        if (startDist > toleranceM) continue

        const endDist = distancePointToSegmentMeters(
          eLat,
          eLon,
          c[1],
          c[0],
          d[1],
          d[0]
        )
        if (endDist > toleranceM) continue

        if (best === null || overlapLen > best.lengthM) {
          best = {
            startLat: sLat,
            startLon: sLon,
            endLat: eLat,
            endLon: eLon,
            midLat: (sLat + eLat) / 2,
            midLon: (sLon + eLon) / 2,
            lengthM: overlapLen
          }
        }
      }
    }
  }

  return best
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function serializeCanonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonicalJson(item)).join(',')}]`
  }
  if (!isRecord(value)) {
    return JSON.stringify(value)
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${serializeCanonicalJson(value[k])}`)
    .join(',')}}`
}

function canonicalContentHash(value: unknown): string {
  return createHash('sha256')
    .update(serializeCanonicalJson(value))
    .digest('hex')
    .slice(0, 12)
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

const DEFAULT_POLYGON_ID_KEYS = [
  'TOWN_ID',
  'GEOID20',
  'GEOID',
  'id',
  'ID',
  'ISO_A2',
  'code'
] as const

const ADDRESS_ID_KEYS = [
  'ADDR_PT_ID',
  'MASTER_ADDRESS_ID',
  'ADDRESS_ID',
  'SITE_ID',
  'address_id',
  'id',
  'ID'
] as const

function unsafeGeoJsonIdError(
  value: string | number,
  geojsonPath: string
): Error {
  return new Error(
    `Unsafe numeric GeoJSON feature identifier (${value}) in ${geojsonPath}: identifiers outside JavaScript safe integer range (-9007199254740991..9007199254740991) or non-integers must be strings`
  )
}

function parseGeoJsonText(text: string, geojsonPath: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid JSON in ${geojsonPath}: ${detail}`)
  }
}

function isSafeJsonIntegerToken(token: string): boolean {
  if (/^-?(?:0|[1-9]\d*)$/.test(token)) {
    const parsed = BigInt(token)
    return parsed >= MIN_SAFE_BIGINT && parsed <= MAX_SAFE_BIGINT
  }
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)
  if (match === null) return false
  const sign = match[1] ?? ''
  const intPart = match[2] ?? ''
  const fracPart = match[3] ?? ''
  const expRaw = match[4]
  const exp = expRaw !== undefined ? Number(expRaw) : 0
  if (!Number.isSafeInteger(exp)) return false
  const trimmedLeading = `${intPart}${fracPart}`.replace(/^0+/, '')
  if (trimmedLeading === '') return true
  const netExp = exp - fracPart.length
  if (netExp < 0) {
    const shift = -netExp
    if (shift >= trimmedLeading.length) return false
    const tail = trimmedLeading.slice(trimmedLeading.length - shift)
    if (/[^0]/.test(tail)) return false
    const intDigits = trimmedLeading.slice(0, trimmedLeading.length - shift)
    const parsed = BigInt(`${sign}${intDigits}`)
    return parsed >= MIN_SAFE_BIGINT && parsed <= MAX_SAFE_BIGINT
  }
  if (trimmedLeading.length + netExp > 16) return false
  const parsed = BigInt(`${sign}${trimmedLeading}${'0'.repeat(netExp)}`)
  return parsed >= MIN_SAFE_BIGINT && parsed <= MAX_SAFE_BIGINT
}

function assertNoUnsafeNumericGeoJsonIds(
  text: string,
  propertyIdKeys: ReadonlySet<string>,
  geojsonPath: string
): void {
  let pos = 0
  const len = text.length

  const skipWs = (): void => {
    while (pos < len) {
      const code = text.charCodeAt(pos)
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        pos++
      } else {
        break
      }
    }
  }

  const readStringToken = (): string => {
    const start = pos
    pos++
    while (pos < len) {
      const ch = text.charCodeAt(pos)
      if (ch === 0x5c) {
        pos += 2
      } else if (ch === 0x22) {
        pos++
        const parsed: unknown = JSON.parse(text.slice(start, pos))
        return typeof parsed === 'string' ? parsed : ''
      } else {
        pos++
      }
    }
    return ''
  }

  const readNumberToken = (): string => {
    const start = pos
    while (pos < len) {
      const ch = text.charCodeAt(pos)
      if (
        (ch >= 0x30 && ch <= 0x39) ||
        ch === 0x2d ||
        ch === 0x2b ||
        ch === 0x2e ||
        ch === 0x65 ||
        ch === 0x45
      ) {
        pos++
      } else {
        break
      }
    }
    return text.slice(start, pos)
  }

  const skipValue = (): void => {
    let depth = 0
    while (pos < len) {
      skipWs()
      if (pos >= len) return
      const ch = text.charCodeAt(pos)
      if (ch === 0x22) {
        readStringToken()
        if (depth === 0) return
      } else if (ch === 0x7b || ch === 0x5b) {
        depth++
        pos++
      } else if (ch === 0x7d || ch === 0x5d) {
        depth--
        pos++
        if (depth <= 0) return
      } else if (depth === 0) {
        while (pos < len) {
          const c = text.charCodeAt(pos)
          if (
            c === 0x2c ||
            c === 0x7d ||
            c === 0x5d ||
            c === 0x20 ||
            c === 0x09 ||
            c === 0x0a ||
            c === 0x0d
          ) {
            break
          }
          pos++
        }
        return
      } else {
        pos++
      }
    }
  }

  const checkNumericIdValue = (): void => {
    skipWs()
    if (pos >= len) return
    const ch = text.charCodeAt(pos)
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const token = readNumberToken()
      if (!isSafeJsonIntegerToken(token)) {
        throw unsafeGeoJsonIdError(token, geojsonPath)
      }
      return
    }
    skipValue()
  }

  const scanPropertiesObject = (): void => {
    skipWs()
    if (pos >= len || text.charCodeAt(pos) !== 0x7b) {
      skipValue()
      return
    }
    pos++
    while (pos < len) {
      skipWs()
      if (text.charCodeAt(pos) === 0x7d) {
        pos++
        return
      }
      const key = readStringToken()
      skipWs()
      if (text.charCodeAt(pos) === 0x3a) pos++
      if (propertyIdKeys.has(key)) {
        checkNumericIdValue()
      } else {
        skipValue()
      }
      skipWs()
      if (text.charCodeAt(pos) === 0x2c) pos++
    }
  }

  const scanFeatureObject = (): void => {
    skipWs()
    if (pos >= len || text.charCodeAt(pos) !== 0x7b) {
      skipValue()
      return
    }
    pos++
    while (pos < len) {
      skipWs()
      if (text.charCodeAt(pos) === 0x7d) {
        pos++
        return
      }
      const key = readStringToken()
      skipWs()
      if (text.charCodeAt(pos) === 0x3a) pos++
      if (key === 'id') {
        checkNumericIdValue()
      } else if (key === 'properties') {
        scanPropertiesObject()
      } else {
        skipValue()
      }
      skipWs()
      if (text.charCodeAt(pos) === 0x2c) pos++
    }
  }

  const scanFeaturesArray = (): void => {
    skipWs()
    if (pos >= len || text.charCodeAt(pos) !== 0x5b) {
      skipValue()
      return
    }
    pos++
    while (pos < len) {
      skipWs()
      if (text.charCodeAt(pos) === 0x5d) {
        pos++
        return
      }
      scanFeatureObject()
      skipWs()
      if (text.charCodeAt(pos) === 0x2c) pos++
    }
  }

  skipWs()
  if (pos >= len || text.charCodeAt(pos) !== 0x7b) return
  pos++
  while (pos < len) {
    skipWs()
    if (text.charCodeAt(pos) === 0x7d) return
    const key = readStringToken()
    skipWs()
    if (text.charCodeAt(pos) === 0x3a) pos++
    if (key === 'features') {
      scanFeaturesArray()
    } else {
      skipValue()
    }
    skipWs()
    if (text.charCodeAt(pos) === 0x2c) pos++
  }
}

function parseGeoJsonIdentifierValue(
  value: unknown,
  geojsonPath: string
): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim()
  }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      return String(value)
    }
    throw unsafeGeoJsonIdError(value, geojsonPath)
  }
  return undefined
}

function readFeatureLevelId(
  item: Readonly<Record<string, unknown>>,
  geojsonPath: string
): string | undefined {
  return parseGeoJsonIdentifierValue(item.id, geojsonPath)
}

function readIdProperty(
  props: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  geojsonPath: string
): string | undefined {
  for (const key of keys) {
    const id = parseGeoJsonIdentifierValue(props[key], geojsonPath)
    if (id !== undefined) {
      return id
    }
  }
  return undefined
}

function parsePosition(value: unknown): Position2D | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const lon = value[0]
  const lat = value[1]
  if (
    typeof lon !== 'number' ||
    typeof lat !== 'number' ||
    !Number.isFinite(lon) ||
    !Number.isFinite(lat)
  ) {
    return null
  }
  return [lon, lat]
}

function parseRing(value: unknown): LinearRing | null {
  if (!Array.isArray(value) || value.length < 4) return null
  const positions: Position2D[] = []
  for (const item of value) {
    const pos = parsePosition(item)
    if (pos === null) return null
    positions.push(pos)
  }
  return positions
}

function parsePolygonGeometry(value: unknown): PolygonGeometry | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  if (value.type === 'Polygon') {
    if (!Array.isArray(value.coordinates)) return null
    const rings: LinearRing[] = []
    for (const ringRaw of value.coordinates) {
      const ring = parseRing(ringRaw)
      if (ring === null) return null
      rings.push(ring)
    }
    return rings.length > 0 ? { type: 'Polygon', coordinates: rings } : null
  }
  if (value.type === 'MultiPolygon') {
    if (!Array.isArray(value.coordinates)) return null
    const polygons: PolygonCoords[] = []
    for (const polyRaw of value.coordinates) {
      if (!Array.isArray(polyRaw)) return null
      const rings: LinearRing[] = []
      for (const ringRaw of polyRaw) {
        const ring = parseRing(ringRaw)
        if (ring === null) return null
        rings.push(ring)
      }
      if (rings.length > 0) polygons.push(rings)
    }
    return polygons.length > 0
      ? { type: 'MultiPolygon', coordinates: polygons }
      : null
  }
  return null
}

function readStringProperty(
  props: Readonly<Record<string, unknown>>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = props[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  }
  return undefined
}

export type PolygonLoadOptions = {
  readonly nameProperty?: string
  readonly idProperty?: string
  readonly countryProperty?: string
  readonly defaultCountryCode?: string
}

export async function loadPolygonFeatures(
  geojsonPath: string,
  options: PolygonLoadOptions = {}
): Promise<NamedPolygonFeature[]> {
  const text = await readFile(geojsonPath, 'utf8')
  const raw = parseGeoJsonText(text, geojsonPath)
  if (!isRecord(raw) || raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
    throw new Error(`Expected GeoJSON FeatureCollection in ${geojsonPath}`)
  }

  const nameKeys = options.nameProperty
    ? [options.nameProperty]
    : [
        'TOWN',
        'TOWN20',
        'NAME',
        'name',
        'MUNICIPALITY',
        'municipality',
        'ISO_A2',
        'ADMIN'
      ]
  const idKeys = options.idProperty
    ? [options.idProperty]
    : DEFAULT_POLYGON_ID_KEYS
  const countryKeys = options.countryProperty
    ? [options.countryProperty]
    : ['country_code', 'COUNTRY_CODE', 'ISO_A2', 'iso_a2']

  assertNoUnsafeNumericGeoJsonIds(text, new Set(idKeys), geojsonPath)

  const features: NamedPolygonFeature[] = []
  for (const item of raw.features) {
    if (!isRecord(item)) continue
    const geometry = parsePolygonGeometry(item.geometry)
    if (geometry === null) continue
    const props = isRecord(item.properties) ? item.properties : {}
    const name = readStringProperty(props, nameKeys)
    if (name === undefined) continue
    const id =
      readIdProperty(props, idKeys, geojsonPath) ??
      readFeatureLevelId(item, geojsonPath) ??
      `feature_${canonicalContentHash({ name, geometry })}`
    const countryRaw =
      readStringProperty(props, countryKeys) ?? options.defaultCountryCode
    const countryCode = countryRaw?.toUpperCase()

    features.push({
      id,
      name,
      ...(countryCode !== undefined ? { countryCode } : {}),
      properties: props,
      geometry,
      bbox: computeGeometryBbox(geometry)
    })
  }

  if (features.length === 0) {
    throw new Error(
      `No usable named Polygon or MultiPolygon features found in ${geojsonPath}`
    )
  }

  return features
}

export async function loadAddressPointFeatures(
  geojsonPath: string
): Promise<AddressPointFeature[]> {
  const text = await readFile(geojsonPath, 'utf8')
  const raw = parseGeoJsonText(text, geojsonPath)
  if (!isRecord(raw) || raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
    throw new Error(`Expected GeoJSON FeatureCollection in ${geojsonPath}`)
  }

  assertNoUnsafeNumericGeoJsonIds(text, new Set(ADDRESS_ID_KEYS), geojsonPath)

  const features: AddressPointFeature[] = []
  for (const item of raw.features) {
    if (!isRecord(item) || !isRecord(item.geometry)) continue
    if (item.geometry.type !== 'Point') continue
    const pos = parsePosition(item.geometry.coordinates)
    if (pos === null) continue
    const props = isRecord(item.properties) ? item.properties : {}
    const id =
      readIdProperty(props, ADDRESS_ID_KEYS, geojsonPath) ??
      readFeatureLevelId(item, geojsonPath) ??
      `addr_${canonicalContentHash({ coordinates: pos, properties: props })}`
    features.push({
      id,
      longitude: pos[0],
      latitude: pos[1],
      properties: props
    })
  }

  return features
}
