import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  loadCoordinates,
  loadMetroVsLegalCases,
  type TestCoordinate
} from './coordinates.ts'
import {
  extractZipEntry,
  findNearestPlace,
  haversineKm,
  parseGeoNamesTsv
} from './geonames.ts'
import {
  citiesMatch,
  normalizeCityName,
  scoreResult,
  summarizeProvider
} from './scoring.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')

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

describe('data CSV integrity', () => {
  test('loads all 26 canonical benchmark coordinates with valid fields', async () => {
    const coords = await loadCoordinates(
      resolve(REPO_ROOT, 'data/coordinates.csv')
    )
    expect(coords).toHaveLength(26)
    expect(coords.filter((c) => c.category === 'open_water')).toHaveLength(3)
    expect(coords.filter((c) => c.expectedCity === null)).toHaveLength(3)
  })

  test('loads supplementary metro-vs-legal cases', async () => {
    const cases = await loadMetroVsLegalCases(
      resolve(REPO_ROOT, 'data/metro-vs-legal.csv')
    )
    expect(cases.map((c) => c.place)).toEqual([
      'paris_cdg',
      'newark_ewr',
      'mit_cambridge'
    ])
  })
})

describe('scoring rubric', () => {
  test('normalizes Latin accents while preserving non-Latin scripts', () => {
    expect(normalizeCityName('Ciudad Juárez')).toBe('ciudad juarez')
    expect(normalizeCityName('  New   York  ')).toBe('new york')
    expect(normalizeCityName('パリ')).toBe('パリ')
  })

  test('applies documented city equivalence groups only', () => {
    expect(citiesMatch('New York City', 'New York')).toBe(true)
    expect(citiesMatch('Frankfurt', 'Frankfurt am Main')).toBe(true)
    expect(citiesMatch('London', 'Greater London')).toBe(true)
    expect(citiesMatch('Tokyo', 'Shibuya')).toBe(false)
    expect(citiesMatch('Los Angeles', 'Santa Monica')).toBe(false)
  })

  test('scores land matches, country mismatches, and open water strictly', () => {
    const windsor: TestCoordinate = {
      place: 'windsor',
      latitude: 42.3174,
      longitude: -83.0419,
      expectedCity: 'Windsor',
      expectedCountry: 'CA',
      category: 'border_river',
      notes: ''
    }
    expect(
      scoreResult(windsor, { city: 'Windsor', countryCode: 'CA' }).passed
    ).toBe(true)
    expect(
      scoreResult(windsor, { city: 'Detroit', countryCode: 'US' })
    ).toMatchObject({
      passed: false,
      reason: 'Wrong country: expected CA, got US'
    })

    const ocean: TestCoordinate = {
      place: 'mid_atlantic',
      latitude: 30,
      longitude: -40,
      expectedCity: null,
      expectedCountry: null,
      category: 'open_water',
      notes: ''
    }
    expect(scoreResult(ocean, { city: null, countryCode: null }).passed).toBe(
      true
    )
    expect(
      scoreResult(ocean, { city: 'Selsey', countryCode: 'GB' }).passed
    ).toBe(false)
    expect(
      scoreResult(ocean, { city: null, countryCode: 'GB' }).passed
    ).toBe(false)
  })

  test('aggregates provider accuracy by category', () => {
    const coord: TestCoordinate = {
      place: 'heathrow',
      latitude: 51.47,
      longitude: -0.4543,
      expectedCity: 'London',
      expectedCountry: 'GB',
      category: 'airport',
      notes: ''
    }
    const summary = summarizeProvider('test', 'Test', 'boundary', [
      scoreResult(coord, { city: 'Greater London', countryCode: 'GB' })
    ])
    expect(summary.passed).toBe(1)
    expect(summary.accuracyPct).toBe(100)
    expect(
      summary.byCategory.find((cat) => cat.category === 'airport')
    ).toEqual({ category: 'airport', passed: 1, total: 1 })
  })
})

describe('GeoNames utilities', () => {
  test('extracts deflated entries from ZIP archives', () => {
    const sample = new TextEncoder().encode('hello geonames\n')
    const zip = buildStoredOrDeflateZip('cities500.txt', sample, true)
    const extracted = extractZipEntry(zip, 'cities500.txt')
    expect(new TextDecoder().decode(extracted)).toBe('hello geonames\n')
  })

  test('computes spherical Haversine distances accurately', () => {
    // Windsor riverfront (42.3174, -83.0419) to Detroit centroid (42.33143, -83.04575) ~ 1.6 km
    const km = haversineKm(42.3174, -83.0419, 42.33143, -83.04575)
    expect(km).toBeGreaterThan(1.5)
    expect(km).toBeLessThan(1.7)
  })

  test('parses GeoNames TSV rows and finds nearest centroid', () => {
    const tsv = [
      '4990729\tDetroit\tDetroit\t\t42.33143\t-83.04575\tP\tPPLA2\tUS\t\tMI\t\t\t\t639111\t183\t183\tAmerica/Detroit\t2024-01-01',
      '6182962\tWindsor\tWindsor\t\t42.30008\t-83.01654\tP\tPPL\tCA\t\t08\t\t\t\t229660\t180\t180\tAmerica/Toronto\t2024-01-01'
    ].join('\n')
    const places = parseGeoNamesTsv(tsv)
    expect(places).toHaveLength(2)
    const nearest = findNearestPlace(places, 42.3174, -83.0419)
    expect(nearest.city).toBe('Detroit')
    expect(nearest.countryCode).toBe('US')
  })
})
