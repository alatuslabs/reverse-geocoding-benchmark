import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  type AddressPointFeature,
  bboxesOverlap,
  destinationPoint,
  distanceToGeometryBoundaryMeters,
  findSharedBoundarySubsegment,
  haversineMeters,
  initialBearingDeg,
  type NamedPolygonFeature,
  pointInGeometry
} from './geometry.ts'
import {
  citiesMatch,
  normalizeHouseNumber,
  normalizePostalCode,
  normalizeStreetName
} from './scoring.ts'
import { canonicalJson, sha256Hex } from './suites.ts'
import type {
  AddressCandidate,
  BenchmarkCase,
  CentroidType,
  SuiteManifest
} from './types.ts'

export const DEFAULT_TRANSECT_DISTANCES_M = [10, 25, 50, 100, 250, 1000] as const
export const DEFAULT_PERTURBATION_DISTANCES_M = [0, 5, 10, 25, 50, 100] as const

const SHARED_BOUNDARY_TOLERANCE_M = 0.5
const MIN_SHARED_BOUNDARY_LENGTH_M = 2
const DEFAULT_BOUNDARY_SENSITIVE_THRESHOLD_M = 5
const DISTANCE_MIN_RATIO = 0.85
const DISTANCE_MAX_RATIO = 1.15
const CENTROID_TYPE_PRIORITY: Readonly<Record<CentroidType, number>> = {
  entrance: 0,
  building: 1,
  parcel: 2,
  unknown: 3
}

/** Deterministic seeded PRNG (Mulberry32) so generated suites are reproducible. */
function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function escapeCsvCell(value: string | number | boolean | undefined | null): string {
  if (value === undefined || value === null) return ''
  const str = String(value)
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function asciiSlug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function unicodeSlug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
}

function buildPolygonSlugMap(
  polygons: readonly NamedPolygonFeature[]
): ReadonlyMap<NamedPolygonFeature, string> {
  const nameAsciiCounts = new Map<string, number>()
  const idAsciiCounts = new Map<string, number>()
  for (const poly of polygons) {
    const nameAscii = asciiSlug(poly.name)
    if (nameAscii !== '') {
      nameAsciiCounts.set(nameAscii, (nameAsciiCounts.get(nameAscii) ?? 0) + 1)
    }
    const idAscii = asciiSlug(poly.id)
    if (idAscii !== '') {
      idAsciiCounts.set(idAscii, (idAsciiCounts.get(idAscii) ?? 0) + 1)
    }
  }

  const usedSlugs = new Set<string>()
  const slugMap = new Map<NamedPolygonFeature, string>()
  for (const poly of polygons) {
    const nameAscii = asciiSlug(poly.name)
    let assigned: string
    if (
      nameAscii !== '' &&
      nameAsciiCounts.get(nameAscii) === 1 &&
      !usedSlugs.has(nameAscii)
    ) {
      assigned = nameAscii
    } else {
      const idAscii = asciiSlug(poly.id)
      if (
        idAscii !== '' &&
        idAsciiCounts.get(idAscii) === 1 &&
        !usedSlugs.has(idAscii)
      ) {
        assigned = idAscii
      } else {
        const uni = unicodeSlug(poly.id) || unicodeSlug(poly.name)
        if (uni !== '' && !usedSlugs.has(uni)) {
          assigned = uni
        } else {
          assigned = `${uni || 'poly'}_${sha256Hex(canonicalJson({ id: poly.id, name: poly.name, geometry: poly.geometry })).slice(0, 8)}`
        }
      }
    }
    usedSlugs.add(assigned)
    slugMap.set(poly, assigned)
  }

  return slugMap
}

export type TransectGenerationOptions = {
  readonly suiteId: string
  readonly suiteVersion: string
  readonly geography: string
  readonly referenceSource: string
  readonly distancesM?: readonly number[]
  readonly positionalUncertaintyM?: number
  readonly maxStations?: number
  readonly minSegmentLengthM?: number
  readonly seed?: number
  readonly defaultCountryCode?: string
}

type CandidateBoundaryStation = {
  readonly polyA: NamedPolygonFeature
  readonly polyB: NamedPolygonFeature
  readonly midLat: number
  readonly midLon: number
  readonly bearingToA: number
  readonly bearingToB: number
}

export function generateBoundaryTransectCases(
  polygons: readonly NamedPolygonFeature[],
  options: TransectGenerationOptions
): BenchmarkCase[] {
  const distances = options.distancesM ?? DEFAULT_TRANSECT_DISTANCES_M
  const uncertaintyM = options.positionalUncertaintyM ?? 0
  const maxStations = options.maxStations ?? 25
  const minSegmentLengthM = Math.max(
    MIN_SHARED_BOUNDARY_LENGTH_M,
    options.minSegmentLengthM ?? 20
  )
  const rng = createSeededRandom(options.seed ?? 20261219)

  // Canonicalize polygon order so input ordering cannot change adjacency or station selection.
  const orderedPolygons = [...polygons].sort((a, b) => {
    const byName = a.name.localeCompare(b.name)
    if (byName !== 0) return byName
    return a.id.localeCompare(b.id)
  })

  const usableDistances = distances.filter((d) => d > uncertaintyM)
  if (usableDistances.length === 0) {
    throw new Error(
      `All requested transect distances are <= positionalUncertaintyM (${uncertaintyM}m)`
    )
  }

  const probeM = Math.max(1, Math.min(3, (usableDistances[0] ?? 10) / 3))
  const stations: CandidateBoundaryStation[] = []

  for (let i = 0; i < orderedPolygons.length; i++) {
    const polyA = orderedPolygons[i]
    if (polyA === undefined) continue
    const neighbors: NamedPolygonFeature[] = []
    for (let j = i + 1; j < orderedPolygons.length; j++) {
      const polyB = orderedPolygons[j]
      if (polyB === undefined) continue
      if (bboxesOverlap(polyA.bbox, polyB.bbox, 0.0005)) {
        neighbors.push(polyB)
      }
    }
    if (neighbors.length === 0) continue

    const rings =
      polyA.geometry.type === 'Polygon'
        ? [...polyA.geometry.coordinates]
        : [
            ...polyA.geometry.coordinates.map((p) => p[0]),
            ...polyA.geometry.coordinates.flatMap((p) => p.slice(1))
          ]

    for (const ring of rings) {
      if (ring === undefined) continue
      for (let k = 0; k < ring.length - 1; k++) {
        const p1 = ring[k]
        const p2 = ring[k + 1]
        if (p1 === undefined || p2 === undefined) continue
        const segLen = haversineMeters(p1[1], p1[0], p2[1], p2[0])
        if (segLen < minSegmentLengthM) continue

        for (const polyB of neighbors) {
          // Require a shared boundary sub-segment of nonzero length (>= minSegmentLengthM)
          // within toleranceM along both endpoints, rejecting point contacts and gapped polygons.
          const shared = findSharedBoundarySubsegment(
            p1[1],
            p1[0],
            p2[1],
            p2[0],
            polyB.geometry,
            SHARED_BOUNDARY_TOLERANCE_M,
            minSegmentLengthM
          )
          if (shared === null) continue

          const segBearing = initialBearingDeg(
            shared.startLat,
            shared.startLon,
            shared.endLat,
            shared.endLon
          )
          const leftBearing = (segBearing + 270) % 360
          const rightBearing = (segBearing + 90) % 360

          const leftProbe = destinationPoint(
            shared.midLat,
            shared.midLon,
            leftBearing,
            probeM
          )
          const rightProbe = destinationPoint(
            shared.midLat,
            shared.midLon,
            rightBearing,
            probeM
          )

          const leftInA = pointInGeometry(
            leftProbe.longitude,
            leftProbe.latitude,
            polyA.geometry,
            polyA.bbox
          )
          const rightInA = pointInGeometry(
            rightProbe.longitude,
            rightProbe.latitude,
            polyA.geometry,
            polyA.bbox
          )
          if (leftInA === rightInA) continue

          const outsideProbe = leftInA ? rightProbe : leftProbe
          const bearingToA = leftInA ? leftBearing : rightBearing
          const bearingToB = leftInA ? rightBearing : leftBearing

          if (
            !pointInGeometry(
              outsideProbe.longitude,
              outsideProbe.latitude,
              polyB.geometry,
              polyB.bbox
            )
          ) {
            continue
          }

          stations.push({
            polyA,
            polyB,
            midLat: shared.midLat,
            midLon: shared.midLon,
            bearingToA,
            bearingToB
          })
        }
      }
    }
  }

  for (let i = stations.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = stations[i]
    const swap = stations[j]
    if (tmp !== undefined && swap !== undefined) {
      stations[i] = swap
      stations[j] = tmp
    }
  }

  const slugMap = buildPolygonSlugMap(orderedPolygons)
  const cases: BenchmarkCase[] = []
  let acceptedStations = 0
  const seenPairCounts = new Map<string, number>()

  for (const station of stations) {
    if (acceptedStations >= maxStations) break
    const slugA = slugMap.get(station.polyA) ?? 'poly'
    const slugB = slugMap.get(station.polyB) ?? 'poly'
    const pairKey = [slugA, slugB].sort().join('__')
    const pairIdx = (seenPairCounts.get(pairKey) ?? 0) + 1
    const pairId = `${pairKey}_${pairIdx}`

    const pairCases: BenchmarkCase[] = []
    for (const distanceM of usableDistances) {
      const ptA = destinationPoint(
        station.midLat,
        station.midLon,
        station.bearingToA,
        distanceM
      )
      const ptB = destinationPoint(
        station.midLat,
        station.midLon,
        station.bearingToB,
        distanceM
      )

      const inOnlyA =
        pointInGeometry(
          ptA.longitude,
          ptA.latitude,
          station.polyA.geometry,
          station.polyA.bbox
        ) &&
        !polygons.some(
          (other) =>
            other !== station.polyA &&
            pointInGeometry(ptA.longitude, ptA.latitude, other.geometry, other.bbox)
        )
      const inOnlyB =
        pointInGeometry(
          ptB.longitude,
          ptB.latitude,
          station.polyB.geometry,
          station.polyB.bbox
        ) &&
        !polygons.some(
          (other) =>
            other !== station.polyB &&
            pointInGeometry(ptB.longitude, ptB.latitude, other.geometry, other.bbox)
        )
      if (!inOnlyA || !inOnlyB) continue

      const actualDistA = distanceToGeometryBoundaryMeters(
        ptA.latitude,
        ptA.longitude,
        station.polyA.geometry
      )
      const actualDistB = distanceToGeometryBoundaryMeters(
        ptB.latitude,
        ptB.longitude,
        station.polyB.geometry
      )

      const validDistA =
        actualDistA > uncertaintyM &&
        actualDistA >= distanceM * DISTANCE_MIN_RATIO &&
        actualDistA <= distanceM * DISTANCE_MAX_RATIO
      const validDistB =
        actualDistB > uncertaintyM &&
        actualDistB >= distanceM * DISTANCE_MIN_RATIO &&
        actualDistB <= distanceM * DISTANCE_MAX_RATIO
      if (!validDistA || !validDistB) continue

      const measuredA = Math.round(actualDistA * 10) / 10
      const measuredB = Math.round(actualDistB * 10) / 10
      const countryA =
        station.polyA.countryCode ?? options.defaultCountryCode ?? undefined
      const countryB =
        station.polyB.countryCode ?? options.defaultCountryCode ?? undefined

      pairCases.push(
        {
          id: `${pairId}_${slugA}_${distanceM}m`,
          latitude: ptA.latitude,
          longitude: ptA.longitude,
          category: 'boundary_transect',
          collection: 'adversarial',
          expected: {
            ...(countryA !== undefined ? { countryCode: countryA } : {}),
            municipality: station.polyA.name,
            isWaterOrUninhabited: false
          },
          reference: {
            source: options.referenceSource,
            sourceId: station.polyA.id,
            geometryType: station.polyA.geometry.type,
            ...(uncertaintyM > 0 ? { positionalUncertaintyM: uncertaintyM } : {})
          },
          boundaryDistanceM: measuredA,
          boundaryPairId: pairId,
          notes: `Measured ${measuredA}m (nominal ${distanceM}m) inside ${station.polyA.name} across shared boundary with ${station.polyB.name}`
        },
        {
          id: `${pairId}_${slugB}_${distanceM}m`,
          latitude: ptB.latitude,
          longitude: ptB.longitude,
          category: 'boundary_transect',
          collection: 'adversarial',
          expected: {
            ...(countryB !== undefined ? { countryCode: countryB } : {}),
            municipality: station.polyB.name,
            isWaterOrUninhabited: false
          },
          reference: {
            source: options.referenceSource,
            sourceId: station.polyB.id,
            geometryType: station.polyB.geometry.type,
            ...(uncertaintyM > 0 ? { positionalUncertaintyM: uncertaintyM } : {})
          },
          boundaryDistanceM: measuredB,
          boundaryPairId: pairId,
          notes: `Measured ${measuredB}m (nominal ${distanceM}m) inside ${station.polyB.name} across shared boundary with ${station.polyA.name}`
        }
      )
    }

    if (pairCases.length > 0) {
      seenPairCounts.set(pairKey, pairIdx)
      acceptedStations++
      cases.push(...pairCases)
    }
  }

  if (cases.length === 0) {
    throw new Error(
      `Generated 0 boundary transect cases from ${polygons.length} polygons (no adjacent polygons satisfied shared-boundary tolerance <= ${SHARED_BOUNDARY_TOLERANCE_M}m and uncertainty > ${uncertaintyM}m)`
    )
  }

  return cases
}

export type PerturbationGenerationOptions = {
  readonly suiteId: string
  readonly suiteVersion: string
  readonly geography: string
  readonly referenceSource: string
  readonly distancesM?: readonly number[]
  readonly maxSourcePoints?: number
  readonly seed?: number
  readonly defaultCountryCode?: string
  readonly houseNumberProperty?: string
  readonly streetProperty?: string
  readonly municipalityProperty?: string
  readonly postalCodeProperty?: string
  readonly centroidTypeProperty?: string
  readonly municipalities?: readonly NamedPolygonFeature[]
  readonly boundarySensitiveThresholdM?: number
}

function readProp(
  props: Readonly<Record<string, unknown>>,
  candidates: readonly string[]
): string | null {
  for (const key of candidates) {
    const val = props[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return null
}

/**
 * Classifies authoritative address point placement codes.
 * Supports MassGIS Basic Address Points / MAD POINT_TYPE codes:
 * BC (building centroid), BEP (building entry point), PC (parcel centroid).
 */
export function classifyCentroidType(raw: string | null): CentroidType {
  if (raw === null) return 'unknown'
  const lower = raw.trim().toLowerCase()
  if (lower === 'bc') return 'building'
  if (lower === 'bep') return 'entrance'
  if (lower === 'pc') return 'parcel'
  if (
    lower.includes('entrance') ||
    lower.includes('entry') ||
    lower.includes('door') ||
    lower.includes('access')
  ) {
    return 'entrance'
  }
  if (
    lower.includes('rooftop') ||
    lower.includes('build') ||
    lower.includes('struct')
  ) {
    return 'building'
  }
  if (
    lower.includes('parcel') ||
    lower.includes('lot') ||
    lower.includes('property')
  ) {
    return 'parcel'
  }
  return 'unknown'
}

export function generateAddressPerturbationCases(
  points: readonly AddressPointFeature[],
  options: PerturbationGenerationOptions
): BenchmarkCase[] {
  const distances = options.distancesM ?? DEFAULT_PERTURBATION_DISTANCES_M
  const maxSourcePoints = options.maxSourcePoints ?? 50
  const rng = createSeededRandom(options.seed ?? 20261219)

  const houseKeys = options.houseNumberProperty
    ? [options.houseNumberProperty]
    : [
        'FULL_NUM',
        'FULL_NUMBER_STANDARDIZED',
        'ADDR_NUM',
        'ADDRESS_NUMBER',
        'address_number',
        'house_number',
        'HOUSENUM'
      ]
  const streetKeys = options.streetProperty
    ? [options.streetProperty]
    : [
        'STREETNAME',
        'STREET_NAME',
        'FULL_STREET',
        'road_name',
        'street',
        'STREET'
      ]
  const muniKeys = options.municipalityProperty
    ? [options.municipalityProperty]
    : [
        'GEOGRAPHIC_TOWN',
        'COMMUNITY_NAME',
        'TOWN',
        'town_city',
        'suburb_locality',
        'municipality',
        'city'
      ]
  const postalKeys = options.postalCodeProperty
    ? [options.postalCodeProperty]
    : ['POSTCODE', 'ZIPCODE', 'ZIP', 'postcode', 'postal_code']
  const centroidKeys = options.centroidTypeProperty
    ? [options.centroidTypeProperty]
    : ['POINT_TYPE', 'CENTROID_TYPE', 'centroid_type', 'LOCATION_TYPE']

  const boundaryThresholdM =
    options.boundarySensitiveThresholdM ?? DEFAULT_BOUNDARY_SENSITIVE_THRESHOLD_M

  // Group all valid address records by reference coordinate BEFORE sampling so
  // multi-number buildings/parcels retain every valid address and output is
  // invariant to input record ordering.
  type ExtractedAddressRecord = {
    readonly id: string
    readonly latitude: number
    readonly longitude: number
    readonly coordKey: string
    readonly houseNumber: string
    readonly street: string
    readonly municipality: string | null
    readonly postalCode: string | null
    readonly centroidType: CentroidType
  }

  const rawGroups = new Map<string, ExtractedAddressRecord[]>()
  for (const pt of points) {
    const houseNumber = readProp(pt.properties, houseKeys)
    const street = readProp(pt.properties, streetKeys)
    if (houseNumber === null || street === null) continue

    const coordKey = `${pt.latitude.toFixed(6)},${pt.longitude.toFixed(6)}`
    const record: ExtractedAddressRecord = {
      id: pt.id,
      latitude: pt.latitude,
      longitude: pt.longitude,
      coordKey,
      houseNumber,
      street,
      municipality: readProp(pt.properties, muniKeys),
      postalCode: readProp(pt.properties, postalKeys),
      centroidType: classifyCentroidType(readProp(pt.properties, centroidKeys))
    }
    const existing = rawGroups.get(coordKey)
    if (existing === undefined) {
      rawGroups.set(coordKey, [record])
    } else {
      existing.push(record)
    }
  }

  let conflictedGroupCount = 0
  const canonicalGroups = [...rawGroups.entries()]
    .flatMap(([coordKey, rawRecords]) => {
      const records = [...rawRecords].sort((a, b) => {
        const byId = a.id.localeCompare(b.id)
        if (byId !== 0) return byId
        if (a.latitude !== b.latitude) return a.latitude - b.latitude
        if (a.longitude !== b.longitude) return a.longitude - b.longitude
        const byStreet = a.street.localeCompare(b.street)
        if (byStreet !== 0) return byStreet
        return a.houseNumber.localeCompare(b.houseNumber, undefined, {
          numeric: true
        })
      })
      const first = records[0]
      if (first === undefined) return []

      const nonNullMunis = records
        .map((r) => r.municipality)
        .filter((m): m is string => m !== null)
      let hasMuniConflict = false
      for (let i = 0; i < nonNullMunis.length && !hasMuniConflict; i++) {
        const m1 = nonNullMunis[i]
        if (m1 === undefined) continue
        for (let j = i + 1; j < nonNullMunis.length; j++) {
          const m2 = nonNullMunis[j]
          if (m2 !== undefined && !citiesMatch(m1, m2)) {
            hasMuniConflict = true
            break
          }
        }
      }

      const nonNullPostals = records
        .map((r) => r.postalCode)
        .filter((p): p is string => p !== null)
      const normalizedPostals = new Set(nonNullPostals.map(normalizePostalCode))
      if (hasMuniConflict || normalizedPostals.size > 1) {
        conflictedGroupCount++
        return []
      }

      const sourceIds = [...new Set(records.map((r) => r.id))].sort((a, b) =>
        a.localeCompare(b)
      )
      const municipality =
        nonNullMunis.length > 0
          ? ([...nonNullMunis].sort((a, b) => a.localeCompare(b))[0] ?? null)
          : null
      const postalCode =
        nonNullPostals.length > 0
          ? ([...nonNullPostals].sort((a, b) => a.localeCompare(b))[0] ?? null)
          : null
      const centroidType = records.reduce<CentroidType>(
        (best, rec) =>
          CENTROID_TYPE_PRIORITY[rec.centroidType] < CENTROID_TYPE_PRIORITY[best]
            ? rec.centroidType
            : best,
        'unknown'
      )

      const addressByKey = new Map<string, AddressCandidate>()
      for (const rec of records) {
        const addrKey = `${normalizeStreetName(rec.street)}::${normalizeHouseNumber(rec.houseNumber)}`
        const existingAddr = addressByKey.get(addrKey)
        if (existingAddr === undefined) {
          addressByKey.set(addrKey, {
            houseNumber: rec.houseNumber,
            street: rec.street
          })
        } else {
          const byHouse = rec.houseNumber.localeCompare(existingAddr.houseNumber)
          if (
            byHouse < 0 ||
            (byHouse === 0 && rec.street.localeCompare(existingAddr.street) < 0)
          ) {
            addressByKey.set(addrKey, {
              houseNumber: rec.houseNumber,
              street: rec.street
            })
          }
        }
      }

      const validAddresses = [...addressByKey.values()].sort((a, b) => {
        const byStreet = a.street.localeCompare(b.street)
        if (byStreet !== 0) return byStreet
        return a.houseNumber.localeCompare(b.houseNumber, undefined, {
          numeric: true
        })
      })

      return [
        {
          primaryId: sourceIds[0] ?? coordKey,
          sourceIds,
          coordKey,
          latitude: first.latitude,
          longitude: first.longitude,
          validAddresses,
          municipality,
          postalCode,
          centroidType
        }
      ]
    })
    .sort((a, b) => {
      const byId = a.primaryId.localeCompare(b.primaryId)
      if (byId !== 0) return byId
      return a.coordKey.localeCompare(b.coordKey)
    })

  for (let i = canonicalGroups.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const a = canonicalGroups[i]
    const b = canonicalGroups[j]
    if (a !== undefined && b !== undefined) {
      canonicalGroups[i] = b
      canonicalGroups[j] = a
    }
  }

  const cases: BenchmarkCase[] = []
  const selectedGroups = canonicalGroups.slice(0, maxSourcePoints)
  const asciiIdCounts = new Map<string, number>()
  const unicodeIdCounts = new Map<string, number>()
  for (const group of selectedGroups) {
    const aSlug = asciiSlug(group.primaryId)
    if (aSlug !== '') {
      asciiIdCounts.set(aSlug, (asciiIdCounts.get(aSlug) ?? 0) + 1)
    }
    const uSlug = unicodeSlug(group.primaryId)
    if (uSlug !== '') {
      unicodeIdCounts.set(uSlug, (unicodeIdCounts.get(uSlug) ?? 0) + 1)
    }
  }

  for (const group of selectedGroups) {
    const aSlug = asciiSlug(group.primaryId)
    const uSlug = unicodeSlug(group.primaryId)
    const groupSlug =
      aSlug !== '' && asciiIdCounts.get(aSlug) === 1
        ? aSlug
        : uSlug !== '' && unicodeIdCounts.get(uSlug) === 1
          ? uSlug
          : `${uSlug || 'addr'}_${sha256Hex(group.coordKey).slice(0, 8)}`
    const bearingDeg = Math.round(rng() * 360)
    const countryCode = options.defaultCountryCode?.toUpperCase()
    const primaryAddr = group.validAddresses[0]
    if (primaryAddr === undefined) continue

    const uniqueStreets = [...new Set(group.validAddresses.map((c) => c.street))]
    const primaryStreet = primaryAddr.street
    const houseSummary =
      uniqueStreets.length === 1
        ? group.validAddresses.map((c) => c.houseNumber).join('|')
        : primaryAddr.houseNumber

    // Measure distance to municipal boundary when reference polygons are supplied.
    let boundaryDistanceM: number | undefined
    let boundarySensitive = false
    if (options.municipalities !== undefined && options.municipalities.length > 0) {
      const containing = options.municipalities.find((poly) =>
        pointInGeometry(group.longitude, group.latitude, poly.geometry, poly.bbox)
      )
      const matchingMuni =
        containing ??
        (group.municipality !== null
          ? options.municipalities.find((poly) =>
              citiesMatch(group.municipality ?? '', poly.name)
            )
          : undefined)
      if (matchingMuni !== undefined) {
        const dist = distanceToGeometryBoundaryMeters(
          group.latitude,
          group.longitude,
          matchingMuni.geometry
        )
        boundaryDistanceM = Math.round(dist * 10) / 10
        boundarySensitive = boundaryDistanceM <= boundaryThresholdM
      }
    }

    const multiNote =
      group.validAddresses.length > 1
        ? ` (valid addresses at point: ${group.validAddresses.map((c) => `${c.houseNumber} ${c.street}`).join(' | ')})`
        : ''
    const boundaryNote = boundarySensitive
      ? ` [boundary-sensitive: ${boundaryDistanceM}m from municipal boundary]`
      : ''

    for (const offsetM of distances) {
      const displaced =
        offsetM === 0
          ? { latitude: group.latitude, longitude: group.longitude }
          : destinationPoint(group.latitude, group.longitude, bearingDeg, offsetM)

      // 0m points carry authoritative ground truth (`address`, `street`, `postal_code`, `municipality`).
      // Displaced (>0m) points test `address_recovery` under positional noise without claiming
      // the displaced coordinate itself legally belongs to the original address or municipality.
      const expected =
        offsetM === 0
          ? {
              ...(countryCode !== undefined ? { countryCode } : {}),
              ...(group.municipality !== null
                ? { municipality: group.municipality }
                : {}),
              ...(group.postalCode !== null
                ? { postalCode: group.postalCode }
                : {}),
              street: primaryStreet,
              houseNumber: houseSummary,
              validAddresses: group.validAddresses,
              isWaterOrUninhabited: false
            }
          : {
              ...(countryCode !== undefined
                ? { recoveryCountryCode: countryCode }
                : {}),
              ...(group.municipality !== null
                ? { recoveryMunicipality: group.municipality }
                : {}),
              recoveryStreet: primaryStreet,
              recoveryHouseNumber: houseSummary,
              recoveryValidAddresses: group.validAddresses
            }

      cases.push({
        id: `${groupSlug}_${offsetM}m`,
        latitude: displaced.latitude,
        longitude: displaced.longitude,
        category: `address_${group.centroidType}`,
        collection: 'adversarial',
        expected,
        reference: {
          source: options.referenceSource,
          sourceId: group.sourceIds.join('|'),
          geometryType: 'Point'
        },
        ...(offsetM === 0 && boundaryDistanceM !== undefined
          ? { boundaryDistanceM }
          : {}),
        ...(offsetM === 0 && boundarySensitive ? { boundarySensitive: true } : {}),
        perturbationDistanceM: offsetM,
        sourcePointId: group.primaryId,
        centroidType: group.centroidType,
        notes:
          offsetM === 0
            ? `Authoritative ${group.centroidType} address point ${group.primaryId}${multiNote}${boundaryNote}`
            : `Perturbed ${offsetM}m at bearing ${bearingDeg}deg from ${group.centroidType} address point ${group.primaryId} (address recovery task)${multiNote}`
      })
    }
  }

  if (cases.length === 0) {
    if (conflictedGroupCount > 0) {
      throw new Error(
        `Generated 0 address perturbation cases: rejected ${conflictedGroupCount} co-located coordinate group(s) with conflicting municipality or postal code values`
      )
    }
    throw new Error(
      `Generated 0 address perturbation cases from ${points.length} input points. Check house-number and street field names.`
    )
  }

  return cases
}

const V2_CSV_HEADERS = [
  'id',
  'latitude',
  'longitude',
  'category',
  'collection',
  'expected_country',
  'expected_municipality',
  'expected_locality',
  'expected_admin1',
  'expected_admin2',
  'expected_admin3',
  'expected_postal_code',
  'expected_street',
  'expected_house_number',
  'expected_valid_addresses',
  'recovery_country',
  'recovery_municipality',
  'recovery_street',
  'recovery_house_number',
  'recovery_valid_addresses',
  'is_water_or_uninhabited',
  'reference_source',
  'reference_id',
  'reference_geometry_type',
  'positional_uncertainty_m',
  'boundary_distance_m',
  'boundary_sensitive',
  'boundary_pair_id',
  'perturbation_distance_m',
  'source_point_id',
  'centroid_type',
  'notes'
] as const

function serializeAddressCandidates(
  candidates: readonly AddressCandidate[] | undefined
): string | undefined {
  if (candidates === undefined || candidates.length === 0) return undefined
  return candidates.map((c) => `${c.houseNumber}::${c.street}`).join('|')
}

export function serializeV2CasesCsv(cases: readonly BenchmarkCase[]): string {
  const lines: string[] = [V2_CSV_HEADERS.join(',')]
  for (const item of cases) {
    lines.push(
      [
        item.id,
        item.latitude,
        item.longitude,
        item.category,
        item.collection,
        item.expected.countryCode,
        item.expected.municipality,
        item.expected.locality,
        item.expected.adminHierarchy?.admin1,
        item.expected.adminHierarchy?.admin2,
        item.expected.adminHierarchy?.admin3,
        item.expected.postalCode,
        item.expected.street,
        item.expected.houseNumber,
        serializeAddressCandidates(item.expected.validAddresses),
        item.expected.recoveryCountryCode,
        item.expected.recoveryMunicipality,
        item.expected.recoveryStreet,
        item.expected.recoveryHouseNumber,
        serializeAddressCandidates(item.expected.recoveryValidAddresses),
        item.expected.isWaterOrUninhabited,
        item.reference?.source,
        item.reference?.sourceId,
        item.reference?.geometryType,
        item.reference?.positionalUncertaintyM,
        item.boundaryDistanceM,
        item.boundarySensitive,
        item.boundaryPairId,
        item.perturbationDistanceM,
        item.sourcePointId,
        item.centroidType,
        item.notes
      ]
        .map(escapeCsvCell)
        .join(',')
    )
  }
  return `${lines.join('\n')}\n`
}

export async function writeGeneratedSuite(
  outDir: string,
  manifest: SuiteManifest,
  cases: readonly BenchmarkCase[]
): Promise<{ readonly manifestPath: string; readonly casesPath: string }> {
  if (cases.length === 0) {
    throw new Error(`Refusing to write empty suite "${manifest.id}"`)
  }
  const absDir = resolve(outDir)
  await mkdir(absDir, { recursive: true })
  const manifestPath = join(absDir, 'suite.json')
  const casesPath = join(absDir, manifest.casesFile)
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await writeFile(casesPath, serializeV2CasesCsv(cases), 'utf8')
  return { manifestPath, casesPath }
}
