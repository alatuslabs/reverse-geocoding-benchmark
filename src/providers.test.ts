import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeBigDataCloudResponse,
  normalizeGoogleResponse,
  normalizeImportedRecord,
  normalizeOsmResponse,
  normalizePhotonResponse
} from './normalize.ts'
import { createProviderRegistry, type ProviderDefinition } from './providers.ts'
import { scoreCaseForTask } from './scoring.ts'
import type { BenchmarkCase } from './types.ts'

const ORIGINAL_FETCH = globalThis.fetch
const TEMP_DIRS: string[] = []

afterEach(async () => {
  globalThis.fetch = ORIGINAL_FETCH
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function stubFetch(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>
): void {
  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    return handler(new URL(rawUrl), init)
  }
  globalThis.fetch = Object.assign(mockFetch, {
    preconnect: ORIGINAL_FETCH.preconnect
  })
}

function getProvider(
  providers: readonly ProviderDefinition[],
  id: string
): ProviderDefinition {
  const provider = providers.find((item) => item.capabilities.id === id)
  if (provider === undefined) {
    throw new Error(`Expected provider "${id}" to be registered`)
  }
  return provider
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

const OPEN_WATER_CASE: BenchmarkCase = {
  id: 'mid_atlantic',
  latitude: 30,
  longitude: -40,
  category: 'open_water',
  collection: 'adversarial',
  expected: {
    countryCode: null,
    municipality: null,
    locality: null,
    isWaterOrUninhabited: true
  },
  notes: ''
}

describe('provider registry, resolution separation, and public host detection', () => {
  test('omits keyed providers when empty and splits city (zoom=10) from address (zoom=18) providers', () => {
    const publicOnly = createProviderRegistry({
      cacheDir: '.cache',
      ondeApiKey: '   ',
      googleMapsApiKey: '',
      mapboxAccessToken: undefined
    })
    expect(publicOnly.map((provider) => provider.capabilities.id)).toEqual([
      'cities500',
      'cities500-pop15k',
      '15k-no-pplx',
      'nominatim',
      'nominatim-address',
      'photon',
      'bigdatacloud'
    ])

    const nomCity = getProvider(publicOnly, 'nominatim')
    expect(nomCity.capabilities.configVersion).toBe('2.0.0-zoom10')
    expect(nomCity.capabilities.supportedTasks).not.toContain('street')
    expect(nomCity.capabilities.supportedTasks).not.toContain('address')

    const nomAddr = getProvider(publicOnly, 'nominatim-address')
    expect(nomAddr.capabilities.configVersion).toBe('2.0.0-zoom18')
    expect(nomAddr.capabilities.supportedTasks).toContain('street')
    expect(nomAddr.capabilities.supportedTasks).toContain('address')
    expect(nomAddr.capabilities.supportedTasks).toContain('address_recovery')

    const withKeys = createProviderRegistry({
      cacheDir: '.cache',
      ondeApiKey: 'onde_sk_test',
      googleMapsApiKey: 'google-key',
      mapboxAccessToken: 'pk.mapbox',
      geoapifyApiKey: 'geoapify-key',
      locationIqApiKey: 'liq-key'
    })
    const liqCity = getProvider(withKeys, 'locationiq')
    const liqAddr = getProvider(withKeys, 'locationiq-address')
    expect(liqCity.capabilities.supportedTasks).not.toContain('address')
    expect(liqAddr.capabilities.supportedTasks).toContain('address')

    const onde = getProvider(withKeys, 'onde')
    expect(onde.capabilities.supportedTasks).toEqual([
      'country',
      'municipality',
      'locality',
      'water_uninhabited'
    ])
  })

  test('treats public Nominatim URL with trailing slash as public and localhost as self-hosted', () => {
    const trailingSlash = createProviderRegistry({
      cacheDir: '.cache',
      nominatimBaseUrl: 'https://nominatim.openstreetmap.org/'
    })
    const pubNom = getProvider(trailingSlash, 'nominatim')
    expect(pubNom.capabilities.kind).toBe('hosted')
    expect(pubNom.capabilities.deploymentScale).toBe('small_sample_only')
    expect(pubNom.delayMs).toBeGreaterThan(0)

    const local = createProviderRegistry({
      cacheDir: '.cache',
      nominatimBaseUrl: 'http://127.0.0.1:8080/'
    })
    const localNom = getProvider(local, 'nominatim')
    expect(localNom.capabilities.kind).toBe('self_hosted')
    expect(localNom.capabilities.deploymentScale).toBe('batch_capable')
    expect(localNom.delayMs).toBe(0)
  })
})

describe('open-water false-pass regressions', () => {
  test('never passes open water on API errors, empty OSM address objects, or street-only imported records', () => {
    const nomErr = normalizeOsmResponse({ error: 'Rate limit exceeded' })
    expect(nomErr.status).toBe('unavailable')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, nomErr, 'water_uninhabited', true).outcome
    ).toBe('unavailable')

    const nomEmptyAddr = normalizeOsmResponse({ address: {} })
    expect(nomEmptyAddr.status).toBe('malformed')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, nomEmptyAddr, 'water_uninhabited', true)
        .outcome
    ).toBe('malformed')

    const nomWater = normalizeOsmResponse({ error: 'Unable to geocode' })
    expect(nomWater.status).toBe('empty')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, nomWater, 'water_uninhabited', true)
        .outcome
    ).toBe('correct')

    const photonErr = normalizePhotonResponse({ message: 'Service overloaded' })
    expect(photonErr.status).toBe('unavailable')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, photonErr, 'water_uninhabited', true)
        .outcome
    ).toBe('unavailable')

    const bdcErr = normalizeBigDataCloudResponse({
      status: 403,
      description: 'API key suspended'
    })
    expect(bdcErr.status).toBe('unavailable')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, bdcErr, 'water_uninhabited', true).outcome
    ).toBe('unavailable')

    const streetOnlyImported = normalizeImportedRecord({
      street: 'Main St',
      houseNumber: '15'
    })
    expect(streetOnlyImported.status).toBe('ok')
    expect(
      scoreCaseForTask(
        OPEN_WATER_CASE,
        streetOnlyImported,
        'water_uninhabited',
        true
      ).outcome
    ).toBe('false_positive')

    const caseIdOnlyImported = normalizeImportedRecord({ caseId: 'mid_atlantic' })
    expect(caseIdOnlyImported.status).toBe('malformed')
    expect(
      scoreCaseForTask(
        OPEN_WATER_CASE,
        caseIdOnlyImported,
        'water_uninhabited',
        true
      ).outcome
    ).toBe('malformed')

    const errorStatusImported = normalizeImportedRecord({
      caseId: 'mid_atlantic',
      status: 'error',
      message: 'timeout'
    })
    expect(errorStatusImported.status).toBe('unavailable')
    expect(
      scoreCaseForTask(
        OPEN_WATER_CASE,
        errorStatusImported,
        'water_uninhabited',
        true
      ).outcome
    ).toBe('unavailable')

    const bdcLocalityPostcode = normalizeBigDataCloudResponse({
      latitude: 42.37,
      longitude: -71.08,
      city: '',
      countryCode: '',
      locality: 'Cambridge',
      postcode: '02138'
    })
    expect(bdcLocalityPostcode.status).toBe('ok')
    expect(bdcLocalityPostcode.locality).toBe('Cambridge')
    expect(bdcLocalityPostcode.postalCode).toBe('02138')
    expect(
      scoreCaseForTask(
        OPEN_WATER_CASE,
        bdcLocalityPostcode,
        'water_uninhabited',
        true
      ).outcome
    ).toBe('false_positive')

    const bdcOcean = normalizeBigDataCloudResponse({
      latitude: 30,
      longitude: -40,
      city: '',
      countryCode: '',
      locality: 'Atlantic Ocean',
      postcode: '',
      localityInfo: { administrative: [], informative: [] }
    })
    expect(bdcOcean.status).toBe('empty')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, bdcOcean, 'water_uninhabited', true)
        .outcome
    ).toBe('correct')
  })

  test('BigDataCloud preserves distinct city, locality, and adminLevel 8 while excluding echoed query coordinates from displacement', () => {
    const normalized = normalizeBigDataCloudResponse(
      {
        latitude: 42.3732454,
        longitude: -71.0878087,
        countryCode: 'US',
        principalSubdivision: 'Massachusetts',
        city: 'Boston',
        locality: 'Cambridge',
        postcode: '02141',
        localityInfo: {
          administrative: [
            { name: 'United States of America', adminLevel: 2, order: 2 },
            { name: 'Massachusetts', adminLevel: 4, order: 6 },
            { name: 'Boston', adminLevel: 8, order: 7 },
            { name: 'Middlesex County', adminLevel: 6, order: 8 },
            { name: 'Cambridge', adminLevel: 8, order: 11 }
          ]
        }
      },
      { latitude: 42.3732454, longitude: -71.0878087 }
    )

    expect(normalized.status).toBe('ok')
    expect(normalized.municipality).toBe('Boston')
    expect(normalized.locality).toBe('Cambridge')
    expect(normalized.adminHierarchy).toEqual({
      admin1: 'Massachusetts',
      admin2: 'Middlesex County',
      admin3: 'Cambridge'
    })
    expect(normalized.coordinatesEchoed).toBe(true)
    expect(normalized.returnedCoordinate).toBeUndefined()
    expect(normalized.displacementM).toBeUndefined()
  })
})

describe('provider request construction and structured normalization', () => {
  test('Google normalizer never combines route and street_number across different result candidates', () => {
    const normalized = normalizeGoogleResponse({
      status: 'OK',
      results: [
        {
          place_id: 'route-only',
          types: ['route'],
          formatted_address: 'Main St, Cambridge, MA, USA',
          address_components: [
            { long_name: 'Main Street', short_name: 'Main St', types: ['route'] },
            { long_name: 'Cambridge', short_name: 'Cambridge', types: ['locality'] },
            { long_name: 'United States', short_name: 'US', types: ['country'] }
          ]
        },
        {
          place_id: 'other-building',
          types: ['street_address'],
          formatted_address: '15 Elm St, Cambridge, MA, USA',
          address_components: [
            { long_name: '15', short_name: '15', types: ['street_number'] },
            { long_name: 'Elm Street', short_name: 'Elm St', types: ['route'] },
            { long_name: 'Cambridge', short_name: 'Cambridge', types: ['locality'] },
            { long_name: 'United States', short_name: 'US', types: ['country'] }
          ]
        }
      ]
    })

    expect(normalized.street).toBe('Main Street')
    expect(normalized.houseNumber).toBeUndefined()
    expect(normalized.municipality).toBe('Cambridge')
    expect(normalized.countryCode).toBe('US')
  })

  test('Mapbox v6 omits limit when types is unspecified and preserves structured hierarchy', async () => {
    const requestedUrls: URL[] = []
    let responseIndex = 0
    const responses = [
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-118.4912, 34.0195] },
            properties: {
              mapbox_id: 'mbx-1',
              feature_type: 'address',
              name: '123 Main St',
              full_address: '123 Main St, Santa Monica, CA 90401',
              context: {
                address: { address_number: '123', street_name: 'Main St' },
                street: { name: 'Main St' },
                postcode: { name: '90401' },
                place: { name: 'Santa Monica' },
                region: { name: 'California' },
                country: { country_code: 'us' }
              }
            }
          }
        ]
      }),
      jsonResponse({ type: 'FeatureCollection', features: [] })
    ]

    stubFetch((url) => {
      requestedUrls.push(url)
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const mapbox = getProvider(
      createProviderRegistry({ cacheDir: '.cache', mapboxAccessToken: 'pk.tok' }),
      'mapbox'
    )

    const result = await mapbox.lookup(34.0195, -118.4912)
    expect(requestedUrls[0]?.pathname).toBe('/search/geocode/v6/reverse')
    expect(requestedUrls[0]?.searchParams.get('limit')).toBeNull()
    expect(result).toMatchObject({
      status: 'ok',
      countryCode: 'US',
      municipality: 'Santa Monica',
      postalCode: '90401',
      street: 'Main St',
      houseNumber: '123'
    })
    expect((await mapbox.lookup(30, -40)).status).toBe('empty')
  })

  test('Nominatim and LocationIQ send zoom=10 on city config and zoom=18 on address config', async () => {
    const requestedUrls: URL[] = []
    stubFetch((url) => {
      requestedUrls.push(url)
      return jsonResponse({
        address: {
          house_number: '228',
          road: 'Hurley Street',
          city: 'Cambridge',
          country_code: 'us'
        }
      })
    })

    const registry = createProviderRegistry({
      cacheDir: '.cache',
      nominatimBaseUrl: 'http://127.0.0.1:8080',
      locationIqApiKey: 'liq-key'
    })

    await getProvider(registry, 'nominatim').lookup(42.3682, -71.0818)
    await getProvider(registry, 'nominatim-address').lookup(42.3682, -71.0818)
    await getProvider(registry, 'locationiq').lookup(42.3682, -71.0818)
    await getProvider(registry, 'locationiq-address').lookup(42.3682, -71.0818)

    expect(requestedUrls.map((u) => u.searchParams.get('zoom'))).toEqual([
      '10',
      '18',
      '10',
      '18'
    ])
  })

  test('local GeoJSON polygon containment and imported JSONL providers score offline results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-providers-'))
    TEMP_DIRS.push(dir)

    const polygonsPath = join(dir, 'municipalities.geojson')
    await writeFile(
      polygonsPath,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: { TOWN_ID: '49', TOWN20: 'CAMBRIDGE' },
            geometry: {
              type: 'Polygon',
              coordinates: [
                [
                  [-71.16, 42.35],
                  [-71.06, 42.35],
                  [-71.06, 42.40],
                  [-71.16, 42.40],
                  [-71.16, 42.35]
                ]
              ]
            }
          }
        ]
      })
    )

    const importPath = join(dir, 'postgis.jsonl')
    await writeFile(
      importPath,
      [
        JSON.stringify({
          caseId: 'mit_cambridge',
          municipality: 'Cambridge',
          countryCode: 'US',
          street: 'Massachusetts Ave',
          houseNumber: '77'
        }),
        JSON.stringify({ caseId: 'ocean_point', status: 'empty' })
      ].join('\n')
    )

    const registry = createProviderRegistry({
      cacheDir: '.cache',
      polygonsFile: polygonsPath,
      polygonsDefaultCountry: 'US',
      importFile: importPath
    })

    const localPoly = getProvider(registry, 'local-polygons')
    expect(await localPoly.lookup(42.3601, -71.0942)).toMatchObject({
      status: 'ok',
      municipality: 'CAMBRIDGE',
      countryCode: 'US',
      providerFeatureId: '49'
    })

    const imported = getProvider(registry, 'imported')
    expect(await imported.lookup(42.3601, -71.0942, 'mit_cambridge')).toMatchObject({
      status: 'ok',
      municipality: 'Cambridge',
      countryCode: 'US',
      street: 'Massachusetts Ave',
      houseNumber: '77'
    })
    expect((await imported.lookup(30, -40, 'ocean_point')).status).toBe('empty')
  })
})
