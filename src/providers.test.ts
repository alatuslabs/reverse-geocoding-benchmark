import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeBigDataCloudResponse,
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

describe('provider registry and task capability declarations', () => {
  test('omits keyed providers when credentials are empty and declares task capabilities accurately', () => {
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
      'photon',
      'bigdatacloud'
    ])

    const withKeys = createProviderRegistry({
      cacheDir: '.cache',
      ondeApiKey: 'onde_sk_test',
      googleMapsApiKey: 'google-key',
      mapboxAccessToken: 'pk.mapbox',
      geoapifyApiKey: 'geoapify-key',
      locationIqApiKey: 'liq-key',
      hereApiKey: 'here-key',
      openCageApiKey: 'oc-key'
    })
    expect(withKeys.map((provider) => provider.capabilities.id)).toEqual([
      'cities500',
      'cities500-pop15k',
      '15k-no-pplx',
      'nominatim',
      'photon',
      'bigdatacloud',
      'onde',
      'google',
      'mapbox',
      'geoapify',
      'locationiq',
      'here',
      'opencage'
    ])

    const onde = getProvider(withKeys, 'onde')
    expect(onde.capabilities.supportedTasks).toEqual([
      'country',
      'municipality',
      'locality',
      'water_uninhabited'
    ])
    expect(onde.capabilities.supportedTasks).not.toContain('address')
    expect(onde.capabilities.supportedTasks).not.toContain('postal_code')
  })

  test('marks self-hosted Nominatim as batch-capable with zero artificial delay', () => {
    const localRegistry = createProviderRegistry({
      cacheDir: '.cache',
      nominatimBaseUrl: 'http://127.0.0.1:8080'
    })
    const nom = getProvider(localRegistry, 'nominatim')
    expect(nom.capabilities.kind).toBe('self_hosted')
    expect(nom.capabilities.deploymentScale).toBe('batch_capable')
    expect(nom.delayMs).toBe(0)
  })
})

describe('open-water error classification regression', () => {
  test('never turns Nominatim, Photon, or BigDataCloud API error payloads into passing open-water matches', () => {
    const nomErr = normalizeOsmResponse({ error: 'Rate limit exceeded' })
    expect(nomErr.status).toBe('unavailable')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, nomErr, 'water_uninhabited', true).outcome
    ).toBe('unavailable')

    const nomMalformed = normalizeOsmResponse({ place_id: 123 })
    expect(nomMalformed.status).toBe('malformed')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, nomMalformed, 'water_uninhabited', true)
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

    const bdcWater = normalizeBigDataCloudResponse({
      latitude: 30,
      longitude: -40,
      city: '',
      countryCode: '',
      locality: 'Atlantic Ocean'
    })
    expect(bdcWater.status).toBe('empty')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, bdcWater, 'water_uninhabited', true)
        .outcome
    ).toBe('correct')
  })
})

describe('provider request construction and structured normalization', () => {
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
    expect(requestedUrls[0]?.searchParams.get('longitude')).toBe('-118.4912')
    expect(requestedUrls[0]?.searchParams.get('latitude')).toBe('34.0195')

    expect(result).toMatchObject({
      status: 'ok',
      countryCode: 'US',
      municipality: 'Santa Monica',
      locality: 'Santa Monica',
      postalCode: '90401',
      street: 'Main St',
      houseNumber: '123',
      featureType: 'address',
      providerFeatureId: 'mbx-1',
      adminHierarchy: { admin1: 'California' }
    })

    const empty = await mapbox.lookup(30, -40)
    expect(empty.status).toBe('empty')
  })

  test('Google Maps extracts full hierarchy, postal_town fallback, ZERO_RESULTS, and API errors', async () => {
    let responseIndex = 0
    const responses = [
      jsonResponse({
        status: 'OK',
        results: [
          {
            place_id: 'ChIJ-1',
            types: ['street_address'],
            formatted_address: '77 Massachusetts Ave, Cambridge, MA 02139, USA',
            geometry: { location: { lat: 42.3601, lng: -71.0942 } },
            address_components: [
              { long_name: '77', short_name: '77', types: ['street_number'] },
              { long_name: 'Massachusetts Avenue', short_name: 'Massachusetts Ave', types: ['route'] },
              { long_name: 'Cambridge', short_name: 'Cambridge', types: ['locality'] },
              { long_name: 'Middlesex County', short_name: 'Middlesex County', types: ['administrative_area_level_2'] },
              { long_name: 'Massachusetts', short_name: 'MA', types: ['administrative_area_level_1'] },
              { long_name: '02139', short_name: '02139', types: ['postal_code'] },
              { long_name: 'United States', short_name: 'US', types: ['country'] }
            ]
          }
        ]
      }),
      jsonResponse({ status: 'ZERO_RESULTS', results: [] }),
      jsonResponse({
        status: 'REQUEST_DENIED',
        error_message: 'The provided API key is invalid.',
        results: []
      })
    ]

    stubFetch(() => {
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const google = getProvider(
      createProviderRegistry({ cacheDir: '.cache', googleMapsApiKey: 'g-key' }),
      'google'
    )

    expect(await google.lookup(42.3601, -71.0942)).toMatchObject({
      status: 'ok',
      countryCode: 'US',
      municipality: 'Cambridge',
      postalCode: '02139',
      street: 'Massachusetts Avenue',
      houseNumber: '77',
      providerFeatureId: 'ChIJ-1',
      adminHierarchy: {
        admin1: 'Massachusetts',
        admin2: 'Middlesex County'
      }
    })
    expect((await google.lookup(30, -40)).status).toBe('empty')
    expect(await google.lookup(30, -40)).toMatchObject({
      status: 'unavailable',
      error: 'The provided API key is invalid.'
    })
  })

  test('LocationIQ maps HTTP 404 Unable to geocode to empty and rejects non-empty 404 errors', async () => {
    let responseIndex = 0
    const responses = [
      jsonResponse({ error: 'Unable to geocode' }, 404),
      jsonResponse({ error: 'Endpoint not found' }, 404),
      jsonResponse({ error: 'Invalid key' }, 401)
    ]

    stubFetch(() => {
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const locationiq = getProvider(
      createProviderRegistry({ cacheDir: '.cache', locationIqApiKey: 'liq-key' }),
      'locationiq'
    )

    expect((await locationiq.lookup(30, -40)).status).toBe('empty')
    await expect(locationiq.lookup(30, -40)).rejects.toThrow('HTTP 404')
    await expect(locationiq.lookup(30, -40)).rejects.toThrow('HTTP 401')
  })

  test('HERE and OpenCage normalize structured address responses', async () => {
    let responseIndex = 0
    const responses = [
      jsonResponse({
        items: [
          {
            id: 'here:af:1',
            resultType: 'houseNumber',
            position: { lat: 42.3601, lng: -71.0942 },
            address: {
              label: '77 Massachusetts Ave, Cambridge, MA 02139',
              countryCode: 'US',
              state: 'Massachusetts',
              county: 'Middlesex',
              city: 'Cambridge',
              postalCode: '02139',
              street: 'Massachusetts Ave',
              houseNumber: '77'
            }
          }
        ]
      }),
      jsonResponse({
        status: { code: 200, message: 'OK' },
        results: [
          {
            formatted: '77 Massachusetts Ave, Cambridge, MA 02139',
            geometry: { lat: 42.3601, lng: -71.0942 },
            components: {
              _type: 'building',
              'ISO_3166-1_alpha-2': 'US',
              state: 'Massachusetts',
              county: 'Middlesex County',
              city: 'Cambridge',
              postcode: '02139',
              road: 'Massachusetts Avenue',
              house_number: '77'
            }
          }
        ]
      })
    ]

    stubFetch(() => {
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const registry = createProviderRegistry({
      cacheDir: '.cache',
      hereApiKey: 'h-key',
      openCageApiKey: 'oc-key'
    })

    const here = getProvider(registry, 'here')
    expect(await here.lookup(42.3601, -71.0942)).toMatchObject({
      status: 'ok',
      countryCode: 'US',
      municipality: 'Cambridge',
      street: 'Massachusetts Ave',
      houseNumber: '77',
      postalCode: '02139'
    })

    const opencage = getProvider(registry, 'opencage')
    expect(await opencage.lookup(42.3601, -71.0942)).toMatchObject({
      status: 'ok',
      countryCode: 'US',
      municipality: 'Cambridge',
      street: 'Massachusetts Avenue',
      houseNumber: '77',
      postalCode: '02139'
    })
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
            properties: { TOWN_ID: '49', TOWN: 'Cambridge', country_code: 'US' },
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
        JSON.stringify({
          caseId: 'ocean_point',
          status: 'empty'
        })
      ].join('\n')
    )

    const registry = createProviderRegistry({
      cacheDir: '.cache',
      polygonsFile: polygonsPath,
      importFile: importPath,
      importLabel: 'PostGIS MassGIS'
    })

    const localPoly = getProvider(registry, 'local-polygons')
    expect(await localPoly.lookup(42.3601, -71.0942)).toMatchObject({
      status: 'ok',
      municipality: 'Cambridge',
      countryCode: 'US',
      providerFeatureId: '49'
    })
    expect((await localPoly.lookup(42.30, -71.0942)).status).toBe('empty')

    const imported = getProvider(registry, 'imported')
    expect(await imported.lookup(42.3601, -71.0942, 'mit_cambridge')).toMatchObject({
      status: 'ok',
      municipality: 'Cambridge',
      countryCode: 'US',
      street: 'Massachusetts Ave',
      houseNumber: '77'
    })
    expect((await imported.lookup(30, -40, 'ocean_point')).status).toBe('empty')
    expect((await imported.lookup(30, -40, 'missing_case')).status).toBe('unavailable')
  })
})
