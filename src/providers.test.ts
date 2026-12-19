import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  CURRENT_EXTRACTION_RULE_VERSION,
  getProviderExtractionRule,
  normalizeBigDataCloudResponse,
  normalizeGeoapifyResponse,
  normalizeGoogleResponse,
  normalizeImportedRecord,
  normalizeMapboxResponse,
  normalizeOndeResponse,
  normalizeOsmResponse,
  normalizePhotonResponse,
  normalizeRawByProviderId
} from './normalize.ts'
import {
  createProviderRegistry,
  type ProviderDefinition,
  redactUrlSecrets
} from './providers.ts'
import { scoreCaseForTask } from './scoring.ts'
import { loadSuiteFromManifest } from './suites.ts'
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

  test('BigDataCloud rejects bare coordinates, coordinate-bearing errors, and coastal settlements as open water', () => {
    const coordsOnly = normalizeBigDataCloudResponse({
      latitude: 30,
      longitude: -40
    })
    expect(coordsOnly.status).toBe('malformed')
    expect(coordsOnly.error).toBe(
      'BigDataCloud response missing localityInfo schema fields'
    )
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, coordsOnly, 'water_uninhabited', true)
        .outcome
    ).toBe('malformed')

    const descError = normalizeBigDataCloudResponse({
      latitude: 30,
      longitude: -40,
      description: 'Rate limit exceeded'
    })
    expect(descError.status).toBe('unavailable')
    expect(descError.error).toBe('Rate limit exceeded')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, descError, 'water_uninhabited', true)
        .outcome
    ).toBe('unavailable')

    const quotaError = normalizeBigDataCloudResponse({
      latitude: 30,
      longitude: -40,
      error: 'Quota exceeded'
    })
    expect(quotaError.status).toBe('unavailable')
    expect(quotaError.error).toBe('Quota exceeded')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, quotaError, 'water_uninhabited', true)
        .outcome
    ).toBe('unavailable')

    const oceanCity = normalizeBigDataCloudResponse({
      latitude: 38.33,
      longitude: -75.08,
      city: '',
      countryCode: '',
      locality: 'Ocean City',
      postcode: '',
      localityInfo: { administrative: [], informative: [] }
    })
    expect(oceanCity.status).toBe('ok')
    expect(oceanCity.locality).toBe('Ocean City')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, oceanCity, 'water_uninhabited', true)
        .outcome
    ).toBe('false_positive')
  })

  test('rejects contradictory imported status "empty" records carrying coordinates or feature metadata', () => {
    const contradictoryPayloads: readonly Record<string, unknown>[] = [
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        returnedLatitude: 42.36,
        returnedLongitude: -71.06,
        featureType: 'city',
        providerFeatureId: 'city_42'
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        returnedLatitude: 42.36
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        featureType: 'city'
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        providerFeatureId: 'city_42'
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        houseNumber: 181
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        postalCode: 90401
      },
      {
        caseId: 'mid_atlantic',
        status: 'empty',
        providerFeatureId: 123
      }
    ]

    for (const payload of contradictoryPayloads) {
      const normalized = normalizeImportedRecord(payload)
      expect(normalized.status).toBe('malformed')
      expect(normalized.error).toBe(
        'Imported record declared status "empty" while also returning geographic, coordinate, or feature metadata fields'
      )
      expect(
        scoreCaseForTask(OPEN_WATER_CASE, normalized, 'water_uninhabited', true)
          .outcome
      ).toBe('malformed')
    }
  })

  test('normalizeRawByProviderId dispatches imported provider IDs and custom providerKind "imported"', () => {
    const rawImported = {
      caseId: 'mid_atlantic',
      municipality: 'Boston',
      countryCode: 'US'
    }

    const byId = normalizeRawByProviderId('imported', rawImported)
    expect(byId).not.toBeNull()
    if (byId === null) {
      throw new Error('Expected imported provider ID to normalize')
    }
    expect(byId.status).toBe('ok')
    expect(byId.municipality).toBe('Boston')
    expect(byId.countryCode).toBe('US')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, byId, 'water_uninhabited', true).outcome
    ).toBe('false_positive')

    const byKind = normalizeRawByProviderId(
      'postgis-custom',
      rawImported,
      undefined,
      undefined,
      'imported'
    )
    expect(byKind).not.toBeNull()
    if (byKind === null) {
      throw new Error('Expected custom imported provider kind to normalize')
    }
    expect(byKind.status).toBe('ok')
    expect(byKind.municipality).toBe('Boston')
    expect(byKind.countryCode).toBe('US')
    expect(
      scoreCaseForTask(OPEN_WATER_CASE, byKind, 'water_uninhabited', true).outcome
    ).toBe('false_positive')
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

  test('Google normalizer isolates jurisdiction fields strictly to results[0]', () => {
    const normalized = normalizeGoogleResponse({
      status: 'OK',
      results: [
        {
          place_id: 'somerville-route',
          types: ['route'],
          formatted_address: 'Broadway, Somerville, MA, USA',
          address_components: [
            { long_name: 'Broadway', short_name: 'Broadway', types: ['route'] },
            {
              long_name: 'Massachusetts',
              short_name: 'MA',
              types: ['administrative_area_level_1']
            },
            { long_name: 'United States', short_name: 'US', types: ['country'] }
          ]
        },
        {
          place_id: 'cambridge-fallback',
          types: ['locality'],
          formatted_address: 'Cambridge, MA, USA',
          address_components: [
            { long_name: 'Cambridge', short_name: 'Cambridge', types: ['locality'] },
            {
              long_name: 'Middlesex County',
              short_name: 'Middlesex County',
              types: ['administrative_area_level_2']
            },
            { long_name: 'United States', short_name: 'US', types: ['country'] }
          ]
        }
      ]
    })

    expect(normalized.status).toBe('ok')
    expect(normalized.municipality).toBeNull()
    expect(normalized.locality).toBeNull()
    expect(normalized.adminHierarchy).toEqual({ admin1: 'Massachusetts' })
    expect(normalized.countryCode).toBe('US')
  })

  test('OSM normalizer prioritizes city over municipality and hamlet/suburb over municipality for locality', () => {
    const cityPreferred = normalizeOsmResponse({
      address: {
        city: 'Cambridge',
        municipality: 'Greater Cambridge',
        suburb: 'East Cambridge',
        country_code: 'us'
      }
    })
    expect(cityPreferred.municipality).toBe('Cambridge')
    expect(cityPreferred.locality).toBe('Cambridge')
    expect(cityPreferred.adminHierarchy).toEqual({
      admin3: 'Greater Cambridge',
      sublocality: 'East Cambridge'
    })

    const hamletLocality = normalizeOsmResponse({
      address: {
        municipality: 'Township',
        hamlet: 'Oakdale',
        country_code: 'us'
      }
    })
    expect(hamletLocality.municipality).toBe('Township')
    expect(hamletLocality.locality).toBe('Oakdale')
  })

  test('Mapbox normalizer prioritizes context.locality.name over context.place.name for locality', () => {
    const normalized = normalizeMapboxResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-71.1319, 42.3539] },
          properties: {
            mapbox_id: 'mbx-allston',
            feature_type: 'address',
            context: {
              place: { name: 'Boston' },
              locality: { name: 'Allston' },
              region: { name: 'Massachusetts' },
              country: { country_code: 'us' }
            }
          }
        }
      ]
    })

    expect(normalized.municipality).toBe('Boston')
    expect(normalized.locality).toBe('Allston')
    expect(normalized.adminHierarchy).toEqual({
      admin1: 'Massachusetts',
      sublocality: 'Allston'
    })
  })

  test('Onde normalizer extracts admin1 from properties.region.name object', () => {
    const normalized = normalizeOndeResponse({
      features: [
        {
          type: 'Feature',
          id: 'city_1',
          geometry: { type: 'Point', coordinates: [-83.01654, 42.30008] },
          properties: {
            name: 'Windsor',
            region: { isoCode: 'CA-ON', name: 'Ontario' },
            country: { code: 'CA', name: 'Canada' },
            distanceKm: 2.8
          }
        }
      ]
    })

    expect(normalized.status).toBe('ok')
    expect(normalized.municipality).toBe('Windsor')
    expect(normalized.locality).toBe('Windsor')
    expect(normalized.countryCode).toBe('CA')
    expect(normalized.adminHierarchy).toEqual({ admin1: 'Ontario' })
    expect(normalized.providerFeatureId).toBe('city_1')
  })

  test('Geoapify normalizer prioritizes city over municipality and suburb over municipality for locality', () => {
    const cityPreferred = normalizeGeoapifyResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-71.08, 42.37] },
          properties: {
            city: 'Cambridge',
            municipality: 'Middlesex',
            suburb: 'East Cambridge',
            street: 'Main St',
            housenumber: '10',
            country_code: 'us'
          }
        }
      ]
    })
    expect(cityPreferred.municipality).toBe('Cambridge')
    expect(cityPreferred.locality).toBe('Cambridge')
    expect(cityPreferred.street).toBe('Main St')
    expect(cityPreferred.houseNumber).toBe('10')
    expect(cityPreferred.countryCode).toBe('US')
    expect(cityPreferred.adminHierarchy).toEqual({
      admin3: 'Middlesex',
      sublocality: 'East Cambridge'
    })

    const suburbLocality = normalizeGeoapifyResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-71.08, 42.37] },
          properties: {
            municipality: 'Township',
            suburb: 'Village',
            country_code: 'us'
          }
        }
      ]
    })
    expect(suburbLocality.municipality).toBe('Township')
    expect(suburbLocality.locality).toBe('Village')
  })

  test('Photon normalizer extracts properties.name as street only when properties.type is "street"', () => {
    const streetFeature = normalizePhotonResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-71.0986, 42.3656] },
          properties: {
            osm_type: 'W',
            osm_id: 507869712,
            osm_key: 'highway',
            osm_value: 'secondary',
            type: 'street',
            name: 'Columbia Street',
            city: 'Cambridge',
            postcode: '02139',
            countrycode: 'US'
          }
        }
      ]
    })
    expect(streetFeature.status).toBe('ok')
    expect(streetFeature.street).toBe('Columbia Street')
    expect(streetFeature.municipality).toBe('Cambridge')
    expect(streetFeature.countryCode).toBe('US')

    const parkFeature = normalizePhotonResponse({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-71.1292, 42.3977] },
          properties: {
            osm_type: 'R',
            osm_id: 12441578,
            osm_key: 'leisure',
            osm_value: 'park',
            type: 'other',
            name: 'Alewife Linear Park',
            city: 'Cambridge',
            countrycode: 'US'
          }
        }
      ]
    })
    expect(parkFeature.status).toBe('ok')
    expect(parkFeature.street).toBeUndefined()
    expect(parkFeature.municipality).toBe('Cambridge')
    expect(parkFeature.countryCode).toBe('US')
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
    expect(imported.capabilities.label).toBe('Imported (postgis.jsonl)')
    expect(await imported.lookup(42.3601, -71.0942, 'mit_cambridge')).toMatchObject({
      status: 'ok',
      municipality: 'Cambridge',
      countryCode: 'US',
      street: 'Massachusetts Ave',
      houseNumber: '77'
    })
    expect((await imported.lookup(30, -40, 'ocean_point')).status).toBe('empty')
  })

  test('imported records normalize numeric houseNumber, postalCode, providerFeatureId, and numeric caseId without dropping addresses', async () => {
    const suitePath = resolve(
      import.meta.dir,
      '../suites/us-ma-cambridge-somerville-addresses/suite.json'
    )
    const suite = await loadSuiteFromManifest(suitePath)
    const zeroMeterCases = suite.cases.filter(
      (item) => item.perturbationDistanceM === 0
    )
    expect(zeroMeterCases).toHaveLength(12)

    const dir = await mkdtemp(join(tmpdir(), 'rgb-imported-numeric-'))
    TEMP_DIRS.push(dir)

    const stringRecords: Record<string, unknown>[] = []
    const numericRecords: Record<string, unknown>[] = []
    const bareNumericPostalRecords: Record<string, unknown>[] = []
    const numericKeyedRecords: Record<string, unknown>[] = []

    for (const [index, item] of zeroMeterCases.entries()) {
      const candidate = item.expected.validAddresses?.[0]
      if (candidate === undefined) {
        throw new Error(`Expected valid address candidate for ${item.id}`)
      }
      const numericHouse = Number(candidate.houseNumber)
      if (!Number.isInteger(numericHouse)) {
        throw new Error(
          `Expected integer house number for ${item.id}, got "${candidate.houseNumber}"`
        )
      }
      const expectedPostal = item.expected.postalCode
      if (expectedPostal === undefined) {
        throw new Error(`Expected postal code for ${item.id}`)
      }
      const bareNumericPostal = Number(expectedPostal)
      if (!Number.isSafeInteger(bareNumericPostal)) {
        throw new Error(
          `Expected integer postal code for ${item.id}, got "${expectedPostal}"`
        )
      }

      stringRecords.push({
        caseId: item.id,
        countryCode: item.expected.countryCode,
        municipality: item.expected.municipality,
        postalCode: expectedPostal,
        street: candidate.street,
        houseNumber: candidate.houseNumber,
        providerFeatureId: String(index + 1)
      })
      numericRecords.push({
        caseId: item.id,
        countryCode: item.expected.countryCode,
        municipality: item.expected.municipality,
        postalCode: expectedPostal,
        street: candidate.street,
        houseNumber: numericHouse,
        providerFeatureId: index + 1
      })
      bareNumericPostalRecords.push({
        caseId: item.id,
        countryCode: item.expected.countryCode,
        municipality: item.expected.municipality,
        postalCode: bareNumericPostal,
        street: candidate.street,
        houseNumber: numericHouse,
        providerFeatureId: index + 1
      })
      numericKeyedRecords.push({
        caseId: 3627289 + index,
        countryCode: item.expected.countryCode,
        municipality: item.expected.municipality,
        postalCode: 90401,
        street: candidate.street,
        houseNumber: numericHouse,
        providerFeatureId: 3627289 + index
      })
    }

    const stringImportPath = join(dir, 'ma-string.json')
    const numericImportPath = join(dir, 'ma-numeric.json')
    const bareNumericPostalImportPath = join(dir, 'ma-bare-numeric-postal.json')
    const numericKeyJsonlPath = join(dir, 'ma-numeric-keys.jsonl')
    await writeFile(stringImportPath, JSON.stringify(stringRecords))
    await writeFile(numericImportPath, JSON.stringify(numericRecords))
    await writeFile(
      bareNumericPostalImportPath,
      JSON.stringify(bareNumericPostalRecords)
    )
    await writeFile(
      numericKeyJsonlPath,
      numericKeyedRecords.map((row) => JSON.stringify(row)).join('\n')
    )

    const stringProvider = getProvider(
      createProviderRegistry({ cacheDir: '.cache', importFile: stringImportPath }),
      'imported'
    )
    const numericProvider = getProvider(
      createProviderRegistry({ cacheDir: '.cache', importFile: numericImportPath }),
      'imported'
    )
    const bareNumericPostalProvider = getProvider(
      createProviderRegistry({
        cacheDir: '.cache',
        importFile: bareNumericPostalImportPath
      }),
      'imported'
    )
    const numericKeyProvider = getProvider(
      createProviderRegistry({
        cacheDir: '.cache',
        importFile: numericKeyJsonlPath
      }),
      'imported'
    )

    expect(numericProvider.capabilities.extractionRuleVersion).toBe(
      CURRENT_EXTRACTION_RULE_VERSION
    )
    expect(numericProvider.capabilities.extractionRule).toBe(
      getProviderExtractionRule('imported', 'imported')
    )

    let stringAddressCorrect = 0
    let stringAddressAbstentions = 0
    let numericAddressCorrect = 0
    let numericAddressAbstentions = 0
    let numericPostalCorrect = 0
    let bareNumericPostalCorrect = 0
    let bareNumericPostalIncorrect = 0

    for (const [index, item] of zeroMeterCases.entries()) {
      const expectedHouse = item.expected.validAddresses?.[0]?.houseNumber
      const stringRes = await stringProvider.lookup(
        item.latitude,
        item.longitude,
        item.id
      )
      const numericRes = await numericProvider.lookup(
        item.latitude,
        item.longitude,
        item.id
      )
      const bareNumericPostalRes = await bareNumericPostalProvider.lookup(
        item.latitude,
        item.longitude,
        item.id
      )

      expect(stringRes.status).toBe('ok')
      expect(numericRes.status).toBe('ok')
      expect(bareNumericPostalRes.status).toBe('ok')
      expect(numericRes.houseNumber).toBe(expectedHouse)
      expect(numericRes.postalCode).toBe(item.expected.postalCode)
      expect(numericRes.providerFeatureId).toBe(String(index + 1))
      expect(bareNumericPostalRes.postalCode).toBe(
        String(Number(item.expected.postalCode))
      )

      const stringAddressScore = scoreCaseForTask(item, stringRes, 'address', true)
      const numericAddressScore = scoreCaseForTask(item, numericRes, 'address', true)
      const numericPostalScore = scoreCaseForTask(
        item,
        numericRes,
        'postal_code',
        true
      )
      const bareNumericPostalScore = scoreCaseForTask(
        item,
        bareNumericPostalRes,
        'postal_code',
        true
      )
      if (stringAddressScore.outcome === 'correct') stringAddressCorrect += 1
      if (stringAddressScore.outcome === 'abstention') {
        stringAddressAbstentions += 1
      }
      if (numericAddressScore.outcome === 'correct') numericAddressCorrect += 1
      if (numericAddressScore.outcome === 'abstention') {
        numericAddressAbstentions += 1
      }
      if (numericPostalScore.outcome === 'correct') numericPostalCorrect += 1
      if (bareNumericPostalScore.outcome === 'correct') {
        bareNumericPostalCorrect += 1
      }
      if (bareNumericPostalScore.outcome === 'incorrect') {
        bareNumericPostalIncorrect += 1
      }
    }

    expect(stringAddressCorrect).toBe(12)
    expect(stringAddressAbstentions).toBe(0)
    expect(numericAddressCorrect).toBe(12)
    expect(numericAddressAbstentions).toBe(0)
    expect(numericPostalCorrect).toBe(12)
    expect(bareNumericPostalCorrect).toBe(0)
    expect(bareNumericPostalIncorrect).toBe(12)

    const nonLeadingZeroPostalCase: BenchmarkCase = {
      id: 'santa_monica_postal',
      latitude: 34.0195,
      longitude: -118.4912,
      category: 'address_entrance',
      collection: 'adversarial',
      expected: {
        countryCode: 'US',
        municipality: 'Santa Monica',
        postalCode: '90401'
      },
      reference: { source: 'test' },
      notes: ''
    }
    const nonLeadingZeroRes = normalizeImportedRecord({
      countryCode: 'US',
      municipality: 'Santa Monica',
      postalCode: 90401
    })
    expect(nonLeadingZeroRes.status).toBe('ok')
    expect(nonLeadingZeroRes.postalCode).toBe('90401')
    expect(
      scoreCaseForTask(nonLeadingZeroPostalCase, nonLeadingZeroRes, 'postal_code', true)
        .outcome
    ).toBe('correct')

    const firstCase = zeroMeterCases[0]
    if (firstCase === undefined) {
      throw new Error('Expected first 0m MassGIS case')
    }
    const firstNumericKeyRes = await numericKeyProvider.lookup(
      firstCase.latitude,
      firstCase.longitude,
      '3627289'
    )
    expect(firstNumericKeyRes.status).toBe('ok')
    expect(firstNumericKeyRes.houseNumber).toBe('181')
    expect(firstNumericKeyRes.postalCode).toBe('90401')
    expect(firstNumericKeyRes.providerFeatureId).toBe('3627289')
  })

  test('rejects unsafe 64-bit numeric identifiers and duplicate normalized keys on imported files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-imported-id-safety-'))
    TEMP_DIRS.push(dir)

    const largeIdCases: readonly BenchmarkCase[] = [
      {
        id: '9007199254740992',
        latitude: 42.3736,
        longitude: -71.1097,
        category: 'municipality',
        collection: 'adversarial',
        expected: {
          countryCode: 'US',
          municipality: 'Cambridge'
        },
        reference: { source: 'test' },
        notes: ''
      },
      {
        id: '9007199254740993',
        latitude: 42.3876,
        longitude: -71.0995,
        category: 'municipality',
        collection: 'adversarial',
        expected: {
          countryCode: 'US',
          municipality: 'Somerville'
        },
        reference: { source: 'test' },
        notes: ''
      }
    ]

    const stringIdsPath = join(dir, 'large-ids-string.jsonl')
    await writeFile(
      stringIdsPath,
      [
        '{"caseId":"9007199254740992","municipality":"Cambridge","countryCode":"US"}',
        '{"caseId":"9007199254740993","municipality":"Somerville","countryCode":"US"}'
      ].join('\n')
    )
    const stringIdsProvider = getProvider(
      createProviderRegistry({ cacheDir: '.cache', importFile: stringIdsPath }),
      'imported'
    )
    await stringIdsProvider.prepare?.()
    let stringCorrect = 0
    for (const item of largeIdCases) {
      const res = await stringIdsProvider.lookup(
        item.latitude,
        item.longitude,
        item.id
      )
      expect(res.status).toBe('ok')
      if (scoreCaseForTask(item, res, 'municipality', true).outcome === 'correct') {
        stringCorrect += 1
      }
    }
    expect(stringCorrect).toBe(2)

    const numericForwardJsonPath = join(dir, 'large-ids-forward.json')
    const numericReverseJsonPath = join(dir, 'large-ids-reverse.json')
    const numericForwardJsonlPath = join(dir, 'large-ids-forward.jsonl')
    const numericReverseJsonlPath = join(dir, 'large-ids-reverse.jsonl')
    const recA =
      '{"caseId":9007199254740992,"municipality":"Cambridge","countryCode":"US"}'
    const recB =
      '{"caseId":9007199254740993,"municipality":"Somerville","countryCode":"US"}'

    await writeFile(numericForwardJsonPath, `[${recA},${recB}]`)
    await writeFile(numericReverseJsonPath, `[${recB},${recA}]`)
    await writeFile(numericForwardJsonlPath, `${recA}\n${recB}\n`)
    await writeFile(numericReverseJsonlPath, `${recB}\n${recA}\n`)

    for (const invalidPath of [
      numericForwardJsonPath,
      numericReverseJsonPath,
      numericForwardJsonlPath,
      numericReverseJsonlPath
    ]) {
      const provider = getProvider(
        createProviderRegistry({ cacheDir: '.cache', importFile: invalidPath }),
        'imported'
      )
      await expect(provider.prepare?.()).rejects.toThrow(
        'Unsafe numeric imported identifier'
      )
      await expect(
        provider.lookup(42.3736, -71.1097, '9007199254740992')
      ).rejects.toThrow('Unsafe numeric imported identifier')
    }

    const cliSuiteManifestPath = join(dir, 'suite.json')
    const cliSuiteCasesPath = join(dir, 'cases.csv')
    await writeFile(
      cliSuiteManifestPath,
      JSON.stringify({
        id: 'large-id-regression',
        version: '1.0.0',
        title: 'Large ID regression',
        description: 'Two-case suite for 64-bit numeric ID rejection.',
        collection: 'adversarial',
        geography: 'us-ma',
        tasks: ['country', 'municipality'],
        defaultScoringProfile: 'authoritative',
        casesFile: 'cases.csv',
        casesFormat: 'v2-csv',
        referenceSources: ['test']
      })
    )
    await writeFile(
      cliSuiteCasesPath,
      [
        'id,latitude,longitude,category,collection,expected_country,expected_municipality,reference_source',
        '9007199254740992,42.3736,-71.1097,municipality,adversarial,US,Cambridge,test',
        '9007199254740993,42.3876,-71.0995,municipality,adversarial,US,Somerville,test'
      ].join('\n')
    )

    const cliProc = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, 'cli.ts'),
        'run',
        '--suite',
        cliSuiteManifestPath,
        '--providers',
        'imported',
        '--import',
        numericForwardJsonlPath,
        '--format',
        'json'
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    )
    const cliStdout = cliProc.stdout.toString()
    const cliStderr = cliProc.stderr.toString()
    expect(cliProc.exitCode).not.toBe(0)
    expect(cliStderr).toContain('Unsafe numeric imported identifier')
    expect(cliStdout).not.toContain('unavailable')

    const duplicateCases: readonly {
      readonly filename: string
      readonly content: string
      readonly expectedError: string
    }[] = [
      {
        filename: 'dup-num-string-array.json',
        content:
          '[{"caseId":42,"municipality":"Cambridge","countryCode":"US"},{"caseId":"42","municipality":"Somerville","countryCode":"US"}]',
        expectedError: 'Duplicate imported case identifier "42"'
      },
      {
        filename: 'dup-num-string.jsonl',
        content: [
          '{"caseId":42,"municipality":"Cambridge","countryCode":"US"}',
          '{"caseId":"42","municipality":"Somerville","countryCode":"US"}'
        ].join('\n'),
        expectedError: 'Duplicate imported case identifier "42"'
      },
      {
        filename: 'dup-padded.json',
        content:
          '[{"caseId":"case_1","municipality":"Cambridge","countryCode":"US"},{"caseId":" case_1 ","municipality":"Somerville","countryCode":"US"}]',
        expectedError: 'Duplicate imported case identifier "case_1"'
      },
      {
        filename: 'dup-raw-object-keys.json',
        content:
          '{"case_1":{"municipality":"Cambridge","countryCode":"US"},"case_1":{"municipality":"Somerville","countryCode":"US"}}',
        expectedError: 'Duplicate JSON property key "case_1" in imported results'
      },
      {
        filename: 'non-integer-token.json',
        content:
          '[{"caseId":12.0,"municipality":"Cambridge","countryCode":"US"}]',
        expectedError: 'Unsafe numeric imported identifier'
      },
      {
        filename: 'scientific-token.json',
        content:
          '[{"caseId":1e5,"municipality":"Cambridge","countryCode":"US"}]',
        expectedError: 'Unsafe numeric imported identifier'
      }
    ]

    for (const dup of duplicateCases) {
      const filePath = join(dir, dup.filename)
      await writeFile(filePath, dup.content)
      const provider = getProvider(
        createProviderRegistry({ cacheDir: '.cache', importFile: filePath }),
        'imported'
      )
      await expect(provider.prepare?.()).rejects.toThrow(dup.expectedError)
    }

    const safeMaxPath = join(dir, 'safe-max-integer.json')
    await writeFile(
      safeMaxPath,
      '[{"caseId":9007199254740991,"municipality":"Cambridge","countryCode":"US"}]'
    )
    const safeMaxProvider = getProvider(
      createProviderRegistry({ cacheDir: '.cache', importFile: safeMaxPath }),
      'imported'
    )
    await safeMaxProvider.prepare?.()
    const safeMaxRes = await safeMaxProvider.lookup(
      42.3736,
      -71.1097,
      String(Number.MAX_SAFE_INTEGER)
    )
    expect(safeMaxRes.status).toBe('ok')
    expect(safeMaxRes.municipality).toBe('Cambridge')
  })

  test('rejects invalid field types and incomplete coordinates on imported records as malformed', () => {
    const invalidCases: readonly {
      readonly payload: Record<string, unknown>
      readonly expectedError: string
    }[] = [
      {
        payload: { municipality: 123, countryCode: 'US' },
        expectedError: 'Imported record field "municipality" must be a string'
      },
      {
        payload: {
          houseNumber: -5,
          street: 'Main St',
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "houseNumber" must be a string or non-negative safe integer'
      },
      {
        payload: {
          houseNumber: ['181'],
          street: 'Main St',
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "houseNumber" must be a string or non-negative safe integer'
      },
      {
        payload: {
          houseNumber: '181',
          house_number: -1,
          street: 'Main St',
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "house_number" must be a string or non-negative safe integer'
      },
      {
        payload: {
          houseNumber: 9007199254740992,
          street: 'Main St',
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "houseNumber" must be a string or non-negative safe integer'
      },
      {
        payload: {
          providerFeatureId: 9007199254740992,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "providerFeatureId" must be a string or safe integer'
      },
      {
        payload: {
          providerFeatureId: 12.5,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "providerFeatureId" must be a string or safe integer'
      },
      {
        payload: {
          returnedLatitude: 'north',
          returnedLongitude: -71.09,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "returnedLatitude" must be a finite number'
      },
      {
        payload: {
          returnedLatitude: 42.36,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record must provide both returnedLatitude and returnedLongitude when returning coordinates'
      },
      {
        payload: {
          status: 200,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError: 'Imported record field "status" must be a string'
      },
      {
        payload: {
          returnedLatitude: 95,
          returnedLongitude: -71.09,
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "returnedLatitude" must be between -90 and 90'
      },
      {
        payload: {
          returnedCoordinate: { latitude: 42.36 },
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "returnedCoordinate" must provide both latitude and longitude'
      },
      {
        payload: {
          adminHierarchy: { admin1: 42 },
          municipality: 'Cambridge',
          countryCode: 'US'
        },
        expectedError:
          'Imported record field "adminHierarchy.admin1" must be a string'
      }
    ]

    for (const { payload, expectedError } of invalidCases) {
      const result = normalizeImportedRecord(payload)
      expect(result.status).toBe('malformed')
      expect(result.error).toBe(expectedError)
    }
  })

  test('redacts URL API secrets in helper and fetch failures and strips directory paths from dataset metadata', async () => {
    expect(
      redactUrlSecrets(
        'GET https://maps.googleapis.com/maps/api/geocode/json?latlng=42,-71&key=gsecret123'
      )
    ).toBe(
      'GET https://maps.googleapis.com/maps/api/geocode/json?latlng=42,-71&key=[REDACTED]'
    )
    expect(
      redactUrlSecrets(
        'GET https://api.geoapify.com/v1/geocode/reverse?apiKey=geosecret456&lat=42'
      )
    ).toBe(
      'GET https://api.geoapify.com/v1/geocode/reverse?apiKey=[REDACTED]&lat=42'
    )
    expect(
      redactUrlSecrets(
        'GET https://api.mapbox.com/search/geocode/v6/reverse?access_token=pk.mbxsecret789&language=en'
      )
    ).toBe(
      'GET https://api.mapbox.com/search/geocode/v6/reverse?access_token=[REDACTED]&language=en'
    )

    stubFetch((url) => {
      throw new Error(`network failure for ${url.toString()}`)
    })
    const keyedRegistry = createProviderRegistry({
      cacheDir: '.cache',
      googleMapsApiKey: 'gsecret123',
      locationIqApiKey: 'liqsecret999'
    })
    await expect(
      getProvider(keyedRegistry, 'google').lookup(42.36, -71.09)
    ).rejects.toThrow('key=[REDACTED]')
    await expect(
      getProvider(keyedRegistry, 'locationiq').lookup(42.36, -71.09)
    ).rejects.toThrow('key=[REDACTED]')

    const dir = await mkdtemp(join(tmpdir(), 'rgb-geonames-privacy-'))
    TEMP_DIRS.push(dir)
    const pinnedPath = join(dir, 'cities500.txt')
    await writeFile(
      pinnedPath,
      '4931972\tCambridge\tCambridge\t\t42.3751\t-71.10561\tP\tPPL\tUS\t\tMA\t017\t\t\t118403\t12\t12\tAmerica/New_York\t2024-01-01\n'
    )
    const offlineRegistry = createProviderRegistry({
      cacheDir: '.cache',
      geonamesFile: pinnedPath
    })
    const cities500 = getProvider(offlineRegistry, 'cities500')
    const meta = await cities500.getDatasetMeta?.()
    expect(meta?.sourcePath).toBe('cities500.txt')
    expect(String(meta?.sourcePath)).not.toContain(dir)
  })

  test('redacts URL query secrets, Bearer tokens, and bare API keys from HTTP 200 JSON error payloads in both error and raw', async () => {
    const secrets = {
      google: 'AIzaDummyGoogleSecret999',
      geoapify: 'geoDummySecret456',
      locationiq: 'liqDummySecret789',
      onde: 'onde_sk_dummySecret321'
    } as const

    stubFetch((url) => {
      if (url.hostname === 'maps.googleapis.com') {
        return jsonResponse({
          status: 'REQUEST_DENIED',
          error_message: `Invalid request ${url.toString()}`,
          details: {
            echoedKey: secrets.google,
            encodedUrl: encodeURIComponent(url.toString())
          }
        })
      }
      if (url.hostname === 'api.geoapify.com') {
        return jsonResponse({
          error: 'Unauthorized',
          message: `Invalid apiKey in ${url.toString()}`,
          meta: { credentials: [secrets.geoapify] }
        })
      }
      if (url.hostname === 'us1.locationiq.com') {
        return jsonResponse({
          error: `Invalid key for ${url.toString()}`,
          debug: { provided: secrets.locationiq }
        })
      }
      if (url.hostname === 'api.onde.earth') {
        return jsonResponse({
          error: {
            message: `Rejected Authorization: Bearer ${secrets.onde} for ${url.toString()}&key=${secrets.onde}`,
            context: { apiKey: secrets.onde }
          }
        })
      }
      throw new Error(`Unexpected host ${url.hostname}`)
    })

    const registry = createProviderRegistry({
      cacheDir: '.cache',
      googleMapsApiKey: secrets.google,
      geoapifyApiKey: secrets.geoapify,
      locationIqApiKey: secrets.locationiq,
      ondeApiKey: secrets.onde
    })

    const cases: readonly {
      readonly id: keyof typeof secrets
      readonly secret: string
    }[] = [
      { id: 'google', secret: secrets.google },
      { id: 'geoapify', secret: secrets.geoapify },
      { id: 'locationiq', secret: secrets.locationiq },
      { id: 'onde', secret: secrets.onde }
    ]

    for (const { id, secret } of cases) {
      const result = await getProvider(registry, id).lookup(42.36, -71.09)
      expect(result.status).toBe('unavailable')
      expect(result.error).toContain('[REDACTED]')
      expect(result.error).not.toContain(secret)
      const serializedRaw = JSON.stringify(result.raw)
      expect(serializedRaw).toContain('[REDACTED]')
      expect(serializedRaw).not.toContain(secret)
    }

    const directGoogle = normalizeGoogleResponse({
      status: 'REQUEST_DENIED',
      error_message:
        'Invalid request https://maps.googleapis.com/maps/api/geocode/json?latlng=42,-71&key=AIzaDirectSecret111',
      nested: {
        encoded:
          'https%3A%2F%2Fmaps.googleapis.com%2Fgeocode%3Fkey%3DAIzaDirectSecret111%26latlng%3D42',
        auth: 'Bearer directBearerTok222'
      }
    })
    expect(directGoogle.status).toBe('unavailable')
    expect(directGoogle.error).toBe(
      'Invalid request https://maps.googleapis.com/maps/api/geocode/json?latlng=42,-71&key=[REDACTED]'
    )
    expect(directGoogle.raw).toEqual({
      status: 'REQUEST_DENIED',
      error_message:
        'Invalid request https://maps.googleapis.com/maps/api/geocode/json?latlng=42,-71&key=[REDACTED]',
      nested: {
        encoded:
          'https%3A%2F%2Fmaps.googleapis.com%2Fgeocode%3Fkey%3D[REDACTED]%26latlng%3D42',
        auth: 'Bearer [REDACTED]'
      }
    })
  })
})

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

describe('CLI preflight validation, duplicate provider rejection, and runtime outages', () => {
  test('preflights all selected providers before hosted lookups, rejects duplicate or empty --providers, and keeps runtime outages unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-cli-preflight-'))
    TEMP_DIRS.push(dir)

    const suiteManifestPath = join(dir, 'suite.json')
    const suiteCasesPath = join(dir, 'cases.csv')
    await writeFile(
      suiteManifestPath,
      JSON.stringify({
        id: 'preflight-regression',
        version: '1.0.0',
        title: 'Preflight regression',
        description: 'Two-case suite for CLI preflight and outage tests.',
        collection: 'adversarial',
        geography: 'us-ma',
        tasks: ['country', 'municipality'],
        defaultScoringProfile: 'authoritative',
        casesFile: 'cases.csv',
        casesFormat: 'v2-csv',
        referenceSources: ['test']
      })
    )
    await writeFile(
      suiteCasesPath,
      [
        'id,latitude,longitude,category,collection,expected_country,expected_municipality,reference_source',
        'case_1,42.3736,-71.1097,municipality,adversarial,US,Cambridge,test',
        'case_2,42.3876,-71.0995,municipality,adversarial,US,Somerville,test'
      ].join('\n')
    )

    const preloadPath = join(dir, 'mock-fetch-preload.ts')
    await writeFile(
      preloadPath,
      [
        "import { appendFileSync } from 'node:fs'",
        'const logPath = process.env.RGB_MOCK_FETCH_LOG',
        'const mode = process.env.RGB_MOCK_FETCH_MODE ?? "ok"',
        'globalThis.fetch = Object.assign(',
        '  async (input: string | URL | Request): Promise<Response> => {',
        '    const url =',
        '      typeof input === "string"',
        '        ? input',
        '        : input instanceof URL',
        '          ? input.toString()',
        '          : input.url',
        '    if (logPath !== undefined && logPath !== "") {',
        '      appendFileSync(logPath, `${url}\\n`, "utf8")',
        '    }',
        '    if (mode === "outage") {',
        '      throw new Error("Simulated upstream outage")',
        '    }',
        '    return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), {',
        '      status: 200,',
        '      headers: { "Content-Type": "application/json" }',
        '    })',
        '  },',
        '  { preconnect: globalThis.fetch.preconnect }',
        ')'
      ].join('\n')
    )

    const duplicateImportPath = join(dir, 'duplicate.jsonl')
    await writeFile(
      duplicateImportPath,
      [
        '{"caseId":"case_1","municipality":"Cambridge","countryCode":"US"}',
        '{"caseId":"case_1","municipality":"Somerville","countryCode":"US"}'
      ].join('\n')
    )

    const missingGeoNamesPath = join(dir, 'missing-geonames.txt')
    const emptyGeoNamesPath = join(dir, 'empty-geonames.txt')
    await writeFile(emptyGeoNamesPath, 'not a valid geonames tsv\n')

    const missingPolygonsPath = join(dir, 'missing-polygons.geojson')
    const malformedPolygonsPath = join(dir, 'malformed-polygons.geojson')
    await writeFile(malformedPolygonsPath, '{not valid json')

    const unsafeIdPolygonsPath = join(dir, 'unsafe-64bit-id.geojson')
    await writeFile(
      unsafeIdPolygonsPath,
      '{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740993,"properties":{"NAME":"Cambridge"},"geometry":{"type":"Polygon","coordinates":[[[-71.16,42.35],[-71.06,42.35],[-71.06,42.40],[-71.16,42.40],[-71.16,42.35]]]}}]}'
    )

    const missingCountryPolygonsPath = join(dir, 'missing-country-polygons.geojson')
    const emptyCacheDir = join(dir, 'empty-cache')

    const runCli = async (
      name: string,
      extraArgs: readonly string[],
      mode: 'ok' | 'outage' = 'ok'
    ) => {
      const fetchLogPath = join(dir, `${name}.fetch.log`)
      const outPath = join(dir, `${name}.archive.json`)
      const proc = Bun.spawnSync(
        [
          process.execPath,
          '--preload',
          preloadPath,
          resolve(import.meta.dir, 'cli.ts'),
          'run',
          '--suite',
          suiteManifestPath,
          '--cache-dir',
          emptyCacheDir,
          '--out',
          outPath,
          '--format',
          'json',
          ...extraArgs
        ],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            RGB_MOCK_FETCH_LOG: fetchLogPath,
            RGB_MOCK_FETCH_MODE: mode
          }
        }
      )
      const fetchCalls = existsSync(fetchLogPath)
        ? (await readFile(fetchLogPath, 'utf8'))
            .split('\n')
            .filter((line) => line !== '')
        : []
      return {
        exitCode: proc.exitCode,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
        outPath,
        fetchCalls
      }
    }

    const preflightRejections: readonly {
      readonly name: string
      readonly args: readonly string[]
      readonly expectedStderr: readonly string[]
    }[] = [
      {
        name: 'photon-then-bad-import',
        args: ['--providers', 'photon,imported', '--import', duplicateImportPath],
        expectedStderr: [
          'Duplicate imported case identifier "case_1"',
          duplicateImportPath
        ]
      },
      {
        name: 'unpinned-geonames-then-bad-import',
        args: ['--providers', 'cities500,imported', '--import', duplicateImportPath],
        expectedStderr: [
          'Duplicate imported case identifier "case_1"',
          duplicateImportPath
        ]
      },
      {
        name: 'photon-then-missing-geonames',
        args: [
          '--providers',
          'photon,cities500',
          '--geonames-file',
          missingGeoNamesPath
        ],
        expectedStderr: [missingGeoNamesPath]
      },
      {
        name: 'photon-then-empty-geonames',
        args: [
          '--providers',
          'photon,cities500',
          '--geonames-file',
          emptyGeoNamesPath
        ],
        expectedStderr: ['No usable GeoNames places found', emptyGeoNamesPath]
      },
      {
        name: 'photon-then-missing-country-polygons',
        args: [
          '--providers',
          'photon,country-poly-geonames',
          '--country-polygons',
          missingCountryPolygonsPath
        ],
        expectedStderr: [missingCountryPolygonsPath]
      },
      {
        name: 'local-polygons-missing',
        args: ['--providers', 'local-polygons', '--polygons', missingPolygonsPath],
        expectedStderr: [missingPolygonsPath]
      },
      {
        name: 'local-polygons-malformed',
        args: ['--providers', 'local-polygons', '--polygons', malformedPolygonsPath],
        expectedStderr: [malformedPolygonsPath]
      },
      {
        name: 'local-polygons-unsafe-64bit-id',
        args: ['--providers', 'local-polygons', '--polygons', unsafeIdPolygonsPath],
        expectedStderr: [
          'Unsafe numeric GeoJSON feature identifier',
          unsafeIdPolygonsPath
        ]
      },
      {
        name: 'duplicate-provider-exact',
        args: ['--providers', 'photon,photon'],
        expectedStderr: [
          'Duplicate provider "photon" in --providers (photon,photon)'
        ]
      },
      {
        name: 'duplicate-provider-alias',
        args: ['--providers', 'cities15000,cities500-pop15k'],
        expectedStderr: [
          'Duplicate provider "cities500-pop15k" in --providers (cities15000,cities500-pop15k)'
        ]
      },
      {
        name: 'empty-providers',
        args: ['--providers', ' , '],
        expectedStderr: ['No providers specified in --providers']
      }
    ]

    for (const scenario of preflightRejections) {
      const result = await runCli(scenario.name, scenario.args)
      expect(result.exitCode).not.toBe(0)
      expect(result.fetchCalls).toEqual([])
      expect(existsSync(result.outPath)).toBe(false)
      expect(result.stdout).not.toContain('unavailable')
      for (const expectedText of scenario.expectedStderr) {
        expect(result.stderr).toContain(expectedText)
      }
    }

    const outage = await runCli('photon-outage', ['--providers', 'photon'], 'outage')
    expect(outage.exitCode).toBe(0)
    expect(outage.fetchCalls).toHaveLength(2)
    expect(existsSync(outage.outPath)).toBe(true)

    const archiveJson: unknown = JSON.parse(await readFile(outage.outPath, 'utf8'))
    expect(isPlainRecord(archiveJson)).toBe(true)
    if (!isPlainRecord(archiveJson) || !Array.isArray(archiveJson.providerRuns)) {
      throw new Error('Expected providerRuns array in outage archive')
    }
    expect(archiveJson.providerRuns).toHaveLength(1)
    const firstRun = archiveJson.providerRuns[0]
    if (!isPlainRecord(firstRun) || !Array.isArray(firstRun.records)) {
      throw new Error('Expected records array in outage provider run')
    }
    expect(firstRun.records).toHaveLength(2)
    for (const record of firstRun.records) {
      expect(isPlainRecord(record)).toBe(true)
      if (!isPlainRecord(record) || !isPlainRecord(record.response)) {
        throw new Error('Expected response object in outage record')
      }
      expect(record.response.status).toBe('unavailable')
      expect(record.response.error).toContain('Simulated upstream outage')
    }

    const reportJson: unknown = JSON.parse(outage.stdout)
    expect(isPlainRecord(reportJson)).toBe(true)
    if (!isPlainRecord(reportJson) || !Array.isArray(reportJson.summaries)) {
      throw new Error('Expected summaries array in outage JSON report')
    }
    expect(reportJson.summaries).toHaveLength(2)
    for (const summary of reportJson.summaries) {
      expect(isPlainRecord(summary)).toBe(true)
      if (!isPlainRecord(summary)) continue
      expect(summary.evaluated).toBe(0)
      expect(summary.unavailable).toBe(2)
    }
  })
})
