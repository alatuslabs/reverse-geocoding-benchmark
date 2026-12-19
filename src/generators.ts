import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  type AddressPointFeature,
  bboxesOverlap,
  destinationPoint,
  distanceToGeometryBoundaryMeters,
  haversineMeters,
  initialBearingDeg,
  type NamedPolygonFeature,
  pointInGeometry
} from './geometry.ts'
import type { BenchmarkCase, CentroidType, SuiteManifest } from './types.ts'

export const DEFAULT_TRANSECT_DISTANCES_M = [10, 25, 50, 100, 250, 1000] as const
export const DEFAULT_PERTURBATION_DISTANCES_M = [0, 5, 10, 25, 50, 100] as const

const SHARED_BOUNDARY_TOLERANCE_M = 0.5
const DISTANCE_MIN_RATIO = 0.85
const DISTANCE_MAX_RATIO = 1.15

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

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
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
  const minSegmentLengthM = options.minSegmentLengthM ?? 20
  const rng = createSeededRandom(options.seed ?? 20261219)

  const usableDistances = distances.filter((d) => d > uncertaintyM)
  if (usableDistances.length === 0) {
    throw new Error(
      `All requested transect distances are <= positionalUncertaintyM (${uncertaintyM}m)`
    )
  }

  const probeM = Math.max(1, Math.min(3, (usableDistances[0] ?? 10) / 3))
  const stations: CandidateBoundaryStation[] = []

  for (let i = 0; i < polygons.length; i++) {
    const polyA = polygons[i]
    if (polyA === undefined) continue
    const neighbors: NamedPolygonFeature[] = []
    for (let j = i + 1; j < polygons.length; j++) {
      const polyB = polygons[j]
      if (polyB === undefined) continue
      if (bboxesOverlap(polyA.bbox, polyB.bbox, 0.0005)) {
        neighbors.push(polyB)
      }
    }
    if (neighbors.length === 0) continue

    const rings =
      polyA.geometry.type === 'Polygon'
        ? [polyA.geometry.coordinates[0]]
        : polyA.geometry.coordinates.map((p) => p[0])

    for (const ring of rings) {
      if (ring === undefined) continue
      for (let k = 0; k < ring.length - 1; k++) {
        const p1 = ring[k]
        const p2 = ring[k + 1]
        if (p1 === undefined || p2 === undefined) continue
        const segLen = haversineMeters(p1[1], p1[0], p2[1], p2[0])
        if (segLen < minSegmentLengthM) continue

        const midLat = (p1[1] + p2[1]) / 2
        const midLon = (p1[0] + p2[0]) / 2
        const segBearing = initialBearingDeg(p1[1], p1[0], p2[1], p2[0])
        const leftBearing = (segBearing + 270) % 360
        const rightBearing = (segBearing + 90) % 360

        const leftProbe = destinationPoint(midLat, midLon, leftBearing, probeM)
        const rightProbe = destinationPoint(midLat, midLon, rightBearing, probeM)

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

        for (const polyB of neighbors) {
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
          // Verify genuine shared boundary: segment midpoint must touch polyB within tolerance.
          const gapM = distanceToGeometryBoundaryMeters(
            midLat,
            midLon,
            polyB.geometry
          )
          if (gapM > SHARED_BOUNDARY_TOLERANCE_M) {
            continue
          }
          stations.push({
            polyA,
            polyB,
            midLat,
            midLon,
            bearingToA,
            bearingToB
          })
          break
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

  const cases: BenchmarkCase[] = []
  let acceptedStations = 0
  const seenPairCounts = new Map<string, number>()

  for (const station of stations) {
    if (acceptedStations >= maxStations) break
    const pairKey = [slugify(station.polyA.name), slugify(station.polyB.name)]
      .sort()
      .join('__')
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
            other.id !== station.polyA.id &&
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
            other.id !== station.polyB.id &&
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
          id: `${pairId}_${slugify(station.polyA.name)}_${distanceM}m`,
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
          id: `${pairId}_${slugify(station.polyB.name)}_${distanceM}m`,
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
        'suburb_locality',
        'town_city',
        'municipality',
        'city'
      ]
  const postalKeys = options.postalCodeProperty
    ? [options.postalCodeProperty]
    : ['POSTCODE', 'ZIPCODE', 'ZIP', 'postcode', 'postal_code']
  const centroidKeys = options.centroidTypeProperty
    ? [options.centroidTypeProperty]
    : ['POINT_TYPE', 'CENTROID_TYPE', 'centroid_type', 'LOCATION_TYPE']

  const indices = points.map((_, idx) => idx)
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const a = indices[i]
    const b = indices[j]
    if (a !== undefined && b !== undefined) {
      indices[i] = b
      indices[j] = a
    }
  }

  const cases: BenchmarkCase[] = []
  const seenCoords = new Set<string>()
  let selected = 0

  for (const idx of indices) {
    if (selected >= maxSourcePoints) break
    const pt = points[idx]
    if (pt === undefined) continue

    const coordKey = `${pt.latitude.toFixed(6)},${pt.longitude.toFixed(6)}`
    if (seenCoords.has(coordKey)) continue

    const houseNumber = readProp(pt.properties, houseKeys)
    const street = readProp(pt.properties, streetKeys)
    if (houseNumber === null || street === null) continue

    seenCoords.add(coordKey)
    const municipality = readProp(pt.properties, muniKeys)
    const postalCode = readProp(pt.properties, postalKeys)
    const centroidType = classifyCentroidType(readProp(pt.properties, centroidKeys))
    const bearingDeg = Math.round(rng() * 360)
    const countryCode = options.defaultCountryCode?.toUpperCase()

    selected++
    for (const offsetM of distances) {
      const displaced =
        offsetM === 0
          ? { latitude: pt.latitude, longitude: pt.longitude }
          : destinationPoint(pt.latitude, pt.longitude, bearingDeg, offsetM)

      // 0m points carry authoritative ground truth (`address`, `street`, `postal_code`, `municipality`).
      // Displaced (>0m) points test `address_recovery` under positional noise without claiming
      // the displaced coordinate itself legally belongs to the original address or municipality.
      const expected =
        offsetM === 0
          ? {
              ...(countryCode !== undefined ? { countryCode } : {}),
              ...(municipality !== null ? { municipality } : {}),
              ...(postalCode !== null ? { postalCode } : {}),
              street,
              houseNumber,
              isWaterOrUninhabited: false
            }
          : {
              ...(countryCode !== undefined ? { recoveryCountryCode: countryCode } : {}),
              ...(municipality !== null ? { recoveryMunicipality: municipality } : {}),
              recoveryStreet: street,
              recoveryHouseNumber: houseNumber
            }

      cases.push({
        id: `${slugify(pt.id)}_${offsetM}m`,
        latitude: displaced.latitude,
        longitude: displaced.longitude,
        category: `address_${centroidType}`,
        collection: 'adversarial',
        expected,
        reference: {
          source: options.referenceSource,
          sourceId: pt.id,
          geometryType: 'Point'
        },
        perturbationDistanceM: offsetM,
        sourcePointId: pt.id,
        centroidType,
        notes:
          offsetM === 0
            ? `Authoritative ${centroidType} address point ${pt.id}`
            : `Perturbed ${offsetM}m at bearing ${bearingDeg}deg from ${centroidType} address point ${pt.id} (address recovery task)`
      })
    }
  }

  if (cases.length === 0) {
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
  'recovery_country',
  'recovery_municipality',
  'recovery_street',
  'recovery_house_number',
  'is_water_or_uninhabited',
  'reference_source',
  'reference_id',
  'reference_geometry_type',
  'positional_uncertainty_m',
  'boundary_distance_m',
  'boundary_pair_id',
  'perturbation_distance_m',
  'source_point_id',
  'centroid_type',
  'notes'
] as const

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
        item.expected.recoveryCountryCode,
        item.expected.recoveryMunicipality,
        item.expected.recoveryStreet,
        item.expected.recoveryHouseNumber,
        item.expected.isWaterOrUninhabited,
        item.reference?.source,
        item.reference?.sourceId,
        item.reference?.geometryType,
        item.reference?.positionalUncertaintyM,
        item.boundaryDistanceM,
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
