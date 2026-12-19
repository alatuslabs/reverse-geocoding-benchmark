import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { loadCoordinates, loadMetroVsLegalCases } from './coordinates.ts'
import {
  generateAddressPerturbationCases,
  generateBoundaryTransectCases
} from './generators.ts'
import {
  extractZipEntry,
  findNearestPlace,
  haversineKm,
  parseGeoNamesTsv
} from './geonames.ts'
import {
  type AddressPointFeature,
  computeGeometryBbox,
  type NamedPolygonFeature,
  type PolygonGeometry,
  pointInGeometry
} from './geometry.ts'
import {
  buildGeoJsonFeatureCollection,
  formatResultsCsv,
  writeGeoPackageExport
} from './gis.ts'
import { replayArchive } from './replay.ts'
import {
  citiesMatch,
  normalizePlaceName,
  normalizeStreetName,
  scoreCaseForTask,
  summarizeProviderForTask,
  wilsonInterval95
} from './scoring.ts'
import { applyScoringProfile, resolveSuite } from './suites.ts'
import type { BenchmarkCase, ProviderRunArchive } from './types.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const TEMP_DIRS: string[] = []

afterEach(async () => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function buildStoredOrDeflateZip(
  fileName: string,
  payload: Uint8Array,
  deflate: boolean
): Uint8Array {
  const nameBytes = new TextEncoder().encode(fileName)
  const body = deflate ? new Uint8Array(deflateRawSync(payload)) : payload
  const method = deflate ? 8 : 0

  const localHeader = new Uint8Array(30 + nameBytes.length)
  const localView = new DataView(localHeader.buffer)
  localView.setUint32(0, 0x04034b50, true)
  localView.setUint16(4, 20, true)
  localView.setUint16(8, method, true)
  localView.setUint32(18, body.length, true)
  localView.setUint32(22, payload.length, true)
  localView.setUint16(26, nameBytes.length, true)
  localHeader.set(nameBytes, 30)

  const centralOffset = localHeader.length + body.length
  const centralHeader = new Uint8Array(46 + nameBytes.length)
  const centralView = new DataView(centralHeader.buffer)
  centralView.setUint32(0, 0x02014b50, true)
  centralView.setUint16(4, 20, true)
  centralView.setUint16(6, 20, true)
  centralView.setUint16(10, method, true)
  centralView.setUint32(20, body.length, true)
  centralView.setUint32(24, payload.length, true)
  centralView.setUint16(28, nameBytes.length, true)
  centralView.setUint32(42, 0, true)
  centralHeader.set(nameBytes, 46)

  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, 1, true)
  eocdView.setUint16(10, 1, true)
  eocdView.setUint32(12, centralHeader.length, true)
  eocdView.setUint32(16, centralOffset, true)

  const out = new Uint8Array(
    localHeader.length + body.length + centralHeader.length + eocd.length
  )
  out.set(localHeader, 0)
  out.set(body, localHeader.length)
  out.set(centralHeader, centralOffset)
  out.set(eocd, centralOffset + centralHeader.length)
  return out
}

describe('historical suite integrity and scoring profiles', () => {
  test('loads versioned historical-2026-12 suite and enforces Tokyo ward overrides under strict-municipality', async () => {
    const legacyCoords = await loadCoordinates(
      resolve(REPO_ROOT, 'data/coordinates.csv')
    )
    expect(legacyCoords).toHaveLength(26)

    const metroCases = await loadMetroVsLegalCases(
      resolve(REPO_ROOT, 'data/metro-vs-legal.csv')
    )
    expect(metroCases.map((c) => c.place)).toEqual([
      'paris_cdg',
      'newark_ewr',
      'mit_cambridge'
    ])

    const suite = await resolveSuite('historical-2026-12', REPO_ROOT)
    expect(suite.cases).toHaveLength(26)
    expect(suite.casesSha256).toMatch(/^[0-9a-f]{64}$/)

    const strictCases = applyScoringProfile(
      suite.cases,
      suite.manifest,
      'strict-municipality'
    )
    const haneda = strictCases.find((c) => c.id === 'haneda')
    const shibuya = strictCases.find((c) => c.id === 'shibuya')
    expect(haneda?.expected.municipality).toBe('Ota')
    expect(haneda?.expected.locality).toBe('Tokyo')
    expect(shibuya?.expected.municipality).toBe('Shibuya')
    expect(shibuya?.expected.locality).toBe('Tokyo')
  })

  test('replays committed 2026-12-13 snapshot offline and shows strict-municipality ranking shift', async () => {
    const archivePath = resolve(REPO_ROOT, 'results/2026-12-13.json')

    const historicalReport = await replayArchive({
      archivePath,
      repoRoot: REPO_ROOT,
      scoringProfile: 'historical-2026-12'
    })
    const nomHistMuni = historicalReport.summaries.find(
      (s) => s.providerId === 'nominatim' && s.task === 'municipality'
    )
    const bdcHistMuni = historicalReport.summaries.find(
      (s) => s.providerId === 'bigdatacloud' && s.task === 'municipality'
    )
    expect(nomHistMuni?.correct).toBe(21)
    expect(bdcHistMuni?.correct).toBe(21)

    const strictReport = await replayArchive({
      archivePath,
      repoRoot: REPO_ROOT,
      scoringProfile: 'strict-municipality'
    })
    const nomStrictMuni = strictReport.summaries.find(
      (s) => s.providerId === 'nominatim' && s.task === 'municipality'
    )
    const photonStrictMuni = strictReport.summaries.find(
      (s) => s.providerId === 'photon' && s.task === 'municipality'
    )
    const bdcStrictMuni = strictReport.summaries.find(
      (s) => s.providerId === 'bigdatacloud' && s.task === 'municipality'
    )
    expect(nomStrictMuni?.correct).toBe(23)
    expect(nomStrictMuni?.accuracyPct).toBe(100)
    expect(photonStrictMuni?.correct).toBe(19)
    expect(bdcStrictMuni?.correct).toBe(19)
  })
})

describe('multi-task scoring engine', () => {
  test('normalizes place names and street abbreviations accurately', () => {
    expect(normalizePlaceName('Ciudad Juárez')).toBe('ciudad juarez')
    expect(normalizePlaceName('パリ')).toBe('パリ')
    expect(citiesMatch('New York City', 'New York')).toBe(true)
    expect(citiesMatch('London', 'Greater London')).toBe(true)
    expect(citiesMatch('Tokyo', 'Shibuya')).toBe(false)
    expect(normalizeStreetName('77 Mass. Ave.')).toBe('77 mass avenue')
    expect(normalizeStreetName('N Main St')).toBe('north main street')
  })

  test('separates unavailable, malformed, and unsupported outcomes from geographic accuracy', () => {
    const cases: BenchmarkCase[] = [
      {
        id: 'c1',
        latitude: 42.36,
        longitude: -71.09,
        category: 'address_building',
        collection: 'adversarial',
        expected: {
          countryCode: 'US',
          municipality: 'Cambridge',
          postalCode: '02139',
          street: 'Massachusetts Avenue',
          houseNumber: '77'
        },
        perturbationDistanceM: 10,
        notes: ''
      },
      {
        id: 'c2',
        latitude: 42.37,
        longitude: -71.11,
        category: 'address_building',
        collection: 'adversarial',
        expected: {
          countryCode: 'US',
          municipality: 'Cambridge',
          postalCode: '02138',
          street: 'Brattle Street',
          houseNumber: '42'
        },
        perturbationDistanceM: 25,
        notes: ''
      },
      {
        id: 'c3',
        latitude: 42.38,
        longitude: -71.12,
        category: 'address_building',
        collection: 'adversarial',
        expected: {
          countryCode: 'US',
          municipality: 'Cambridge',
          postalCode: '02140',
          street: 'Concord Avenue',
          houseNumber: '100'
        },
        perturbationDistanceM: 50,
        notes: ''
      }
    ]

    const run: ProviderRunArchive = {
      provider: {
        id: 'mock-geo',
        label: 'Mock Geocoder',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        supportedTasks: ['municipality', 'address'],
        algorithmNote: 'test'
      },
      records: [
        {
          caseId: 'c1',
          response: {
            status: 'ok',
            countryCode: 'US',
            municipality: 'Cambridge',
            locality: 'Cambridge',
            street: 'Massachusetts Ave',
            houseNumber: '77'
          }
        },
        {
          caseId: 'c2',
          response: {
            status: 'ok',
            countryCode: 'US',
            municipality: 'Cambridge',
            locality: 'Cambridge',
            street: 'Brattle St',
            houseNumber: '44'
          }
        },
        {
          caseId: 'c3',
          response: {
            status: 'unavailable',
            countryCode: null,
            municipality: null,
            locality: null,
            error: 'HTTP 503 Service Unavailable'
          }
        }
      ]
    }

    const addressSummary = summarizeProviderForTask(run, cases, 'address')
    expect(addressSummary.evaluated).toBe(2)
    expect(addressSummary.correct).toBe(1)
    expect(addressSummary.incorrect).toBe(1)
    expect(addressSummary.unavailable).toBe(1)
    expect(addressSummary.wrongBuildingCount).toBe(1)
    expect(addressSummary.accuracyPct).toBe(50)

    const postalSummary = summarizeProviderForTask(run, cases, 'postal_code')
    expect(postalSummary.supported).toBe(false)
    expect(postalSummary.unsupported).toBe(3)
    expect(postalSummary.evaluated).toBe(0)
    expect(postalSummary.accuracyPct).toBeNull()

    const ci = wilsonInterval95(23, 23)
    expect(ci).toEqual({ lowerPct: 85.7, upperPct: 100, level: 0.95 })
  })

  test('detects hierarchy mismatch when expected locality is returned under admin1/sublocality', () => {
    const item: BenchmarkCase = {
      id: 'cambridge_ma',
      latitude: 42.3736,
      longitude: -71.1097,
      category: 'adjacent_city',
      collection: 'adversarial',
      expected: { countryCode: 'US', municipality: 'Cambridge' },
      notes: ''
    }
    const entry = scoreCaseForTask(
      item,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Boston',
        locality: 'Boston',
        adminHierarchy: { sublocality: 'Cambridge' }
      },
      'municipality',
      true
    )
    expect(entry.outcome).toBe('incorrect')
    expect(entry.hierarchyMismatch).toBe(true)
  })
})

describe('GIS exports (GeoJSON, CSV, GeoPackage)', () => {
  test('exports QGIS-ready GeoJSON, CSV, and valid OGC GeoPackage (.gpkg)', async () => {
    const report = await replayArchive({
      archivePath: resolve(REPO_ROOT, 'results/2026-12-13.json'),
      repoRoot: REPO_ROOT,
      scoringProfile: 'strict-municipality'
    })

    const geojson = buildGeoJsonFeatureCollection(report, {
      includeDisplacementLines: false
    })
    expect(geojson.type).toBe('FeatureCollection')
    expect(Array.isArray(geojson.features)).toBe(true)
    expect((geojson.features as unknown[]).length).toBe(26 * 6)

    const csv = formatResultsCsv(report)
    expect(csv.split('\n')[0]).toContain('municipality_outcome')
    expect(csv).toContain('haneda,nominatim,')

    const dir = await mkdtemp(join(tmpdir(), 'rgb-gpkg-'))
    TEMP_DIRS.push(dir)
    const gpkgPath = join(dir, 'results.gpkg')
    await writeGeoPackageExport(gpkgPath, report)

    const db = new Database(gpkgPath, { readonly: true })
    try {
      const appId = db.query('PRAGMA application_id').get() as {
        application_id: number
      }
      expect(appId.application_id).toBe(1196444487)

      const countRow = db
        .query('SELECT count(*) as n FROM benchmark_results')
        .get() as { n: number }
      expect(countRow.n).toBe(26 * 6)

      const sampleGeom = db
        .query('SELECT geom FROM benchmark_results LIMIT 1')
        .get() as { geom: Uint8Array }
      expect(sampleGeom.geom.byteLength).toBe(29)
      expect(sampleGeom.geom[0]).toBe(0x47) // 'G'
      expect(sampleGeom.geom[1]).toBe(0x50) // 'P'
    } finally {
      db.close()
    }
  })
})

describe('boundary transect and address perturbation generators', () => {
  test('generates paired transect points strictly inside each adjacent polygon and filters by uncertainty', () => {
    const polyAGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.14, 42.35],
          [-71.10, 42.35],
          [-71.10, 42.39],
          [-71.14, 42.39],
          [-71.14, 42.35]
        ]
      ]
    }
    const polyBGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.10, 42.35],
          [-71.06, 42.35],
          [-71.06, 42.39],
          [-71.10, 42.39],
          [-71.10, 42.35]
        ]
      ]
    }
    const polygons: NamedPolygonFeature[] = [
      {
        id: '49',
        name: 'Cambridge',
        countryCode: 'US',
        properties: {},
        geometry: polyAGeom,
        bbox: computeGeometryBbox(polyAGeom)
      },
      {
        id: '35',
        name: 'Boston',
        countryCode: 'US',
        properties: {},
        geometry: polyBGeom,
        bbox: computeGeometryBbox(polyBGeom)
      }
    ]

    const cases = generateBoundaryTransectCases(polygons, {
      suiteId: 'ma-transects',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'Synthetic adjacent test polygons',
      distancesM: [10, 25, 100, 500],
      positionalUncertaintyM: 15,
      maxStations: 2,
      seed: 42
    })

    // 10m excluded because 10 <= 15m uncertainty; remaining 3 distances * 2 sides = 6 cases
    expect(cases).toHaveLength(6)
    expect(cases.every((c) => (c.boundaryDistanceM ?? 0) > 15)).toBe(true)

    for (const item of cases) {
      if (item.expected.municipality === 'Cambridge') {
        expect(pointInGeometry(item.longitude, item.latitude, polyAGeom)).toBe(true)
        expect(pointInGeometry(item.longitude, item.latitude, polyBGeom)).toBe(false)
      } else {
        expect(item.expected.municipality).toBe('Boston')
        expect(pointInGeometry(item.longitude, item.latitude, polyBGeom)).toBe(true)
        expect(pointInGeometry(item.longitude, item.latitude, polyAGeom)).toBe(false)
      }
    }
  })

  test('generates address perturbation suites preserving centroidType separation', () => {
    const points: AddressPointFeature[] = [
      {
        id: 'MA_1',
        latitude: 42.3601,
        longitude: -71.0942,
        properties: {
          FULL_NUM: '77',
          STREET_NAME: 'Massachusetts Ave',
          COMMUNITY_NAME: 'Cambridge',
          POSTCODE: '02139',
          POINT_TYPE: 'ROOFTOP'
        }
      },
      {
        id: 'MA_2',
        latitude: 42.3736,
        longitude: -71.1097,
        properties: {
          FULL_NUM: '1',
          STREET_NAME: 'Harvard Yard',
          COMMUNITY_NAME: 'Cambridge',
          POSTCODE: '02138',
          POINT_TYPE: 'PARCEL_CENTROID'
        }
      }
    ]

    const cases = generateAddressPerturbationCases(points, {
      suiteId: 'ma-addr',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'MassGIS Basic Address Points',
      distancesM: [0, 25],
      maxSourcePoints: 2,
      defaultCountryCode: 'US',
      seed: 7
    })

    expect(cases).toHaveLength(4)
    expect(cases.filter((c) => c.centroidType === 'building')).toHaveLength(2)
    expect(cases.filter((c) => c.centroidType === 'parcel')).toHaveLength(2)
    expect(cases.filter((c) => c.perturbationDistanceM === 0)).toHaveLength(2)
  })
})

describe('GeoNames utilities', () => {
  test('extracts deflated entries from ZIP archives', () => {
    const sample = new TextEncoder().encode('hello geonames\n')
    const zip = buildStoredOrDeflateZip('cities500.txt', sample, true)
    const extracted = extractZipEntry(zip, 'cities500.txt')
    expect(new TextDecoder().decode(extracted.bytes)).toBe('hello geonames\n')
  })

  test('computes spherical Haversine distances and nearest centroid with country filter', () => {
    const km = haversineKm(42.3174, -83.0419, 42.33143, -83.04575)
    expect(km).toBeGreaterThan(1.5)
    expect(km).toBeLessThan(1.7)

    const tsv = [
      '4990729\tDetroit\tDetroit\t\t42.33143\t-83.04575\tP\tPPLA2\tUS\t\tMI\t\t\t\t639111\t183\t183\tAmerica/Detroit\t2024-01-01',
      '6182962\tWindsor\tWindsor\t\t42.30008\t-83.01654\tP\tPPL\tCA\t\t08\t\t\t\t229660\t180\t180\tAmerica/Toronto\t2024-01-01'
    ].join('\n')
    const places = parseGeoNamesTsv(tsv)
    expect(places).toHaveLength(2)

    const unfiltered = findNearestPlace(places, 42.3174, -83.0419)
    expect(unfiltered.municipality).toBe('Detroit')
    expect(unfiltered.countryCode).toBe('US')

    const countryFiltered = findNearestPlace(places, 42.3174, -83.0419, 'CA')
    expect(countryFiltered.municipality).toBe('Windsor')
    expect(countryFiltered.countryCode).toBe('CA')
  })
})
