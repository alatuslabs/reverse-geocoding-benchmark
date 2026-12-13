import { afterEach, describe, expect, test } from 'bun:test'
import { createProviderRegistry, type ProviderDefinition } from './providers.ts'

const ORIGINAL_FETCH = globalThis.fetch

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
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
  const provider = providers.find((item) => item.id === id)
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

describe('provider registry gating', () => {
  test('omits keyed providers when credentials are empty and registers them when provided', () => {
    const publicOnly = createProviderRegistry({
      cacheDir: '.cache',
      ondeApiKey: '   ',
      googleMapsApiKey: '',
      mapboxAccessToken: undefined
    })
    expect(publicOnly.map((provider) => provider.id)).toEqual([
      'cities500',
      'cities15000',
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
      locationIqApiKey: 'liq-key'
    })
    expect(withKeys.map((provider) => provider.id)).toEqual([
      'cities500',
      'cities15000',
      '15k-no-pplx',
      'nominatim',
      'photon',
      'bigdatacloud',
      'onde',
      'google',
      'mapbox',
      'geoapify',
      'locationiq'
    ])
  })
})

describe('keyed provider lookups', () => {
  test('Google Maps extracts locality, falls back to postal_town, handles ZERO_RESULTS, and surfaces API errors', async () => {
    const requestedUrls: URL[] = []
    let responseIndex = 0
    const responses = [
      jsonResponse({
        status: 'OK',
        results: [
          {
            address_components: [
              { long_name: 'Windsor', short_name: 'Windsor', types: ['locality', 'political'] },
              { long_name: 'Canada', short_name: 'CA', types: ['country', 'political'] }
            ]
          }
        ]
      }),
      jsonResponse({
        status: 'OK',
        results: [
          {
            address_components: [
              { long_name: 'London', short_name: 'London', types: ['postal_town'] },
              { long_name: 'United Kingdom', short_name: 'GB', types: ['country', 'political'] }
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

    stubFetch((url) => {
      requestedUrls.push(url)
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const google = getProvider(
      createProviderRegistry({ cacheDir: '.cache', googleMapsApiKey: 'g-key' }),
      'google'
    )

    expect(await google.lookup(42.3174, -83.0419)).toEqual({
      city: 'Windsor',
      countryCode: 'CA'
    })
    expect(requestedUrls[0]?.origin).toBe('https://maps.googleapis.com')
    expect(requestedUrls[0]?.searchParams.get('latlng')).toBe('42.3174,-83.0419')
    expect(requestedUrls[0]?.searchParams.get('language')).toBe('en')
    expect(requestedUrls[0]?.searchParams.get('key')).toBe('g-key')

    expect(await google.lookup(51.47, -0.4543)).toEqual({
      city: 'London',
      countryCode: 'GB'
    })
    expect(await google.lookup(30, -40)).toEqual({
      city: null,
      countryCode: null
    })
    expect(await google.lookup(30, -40)).toEqual({
      city: null,
      countryCode: null,
      error: 'The provided API key is invalid.'
    })
  })

  test('Mapbox v6 sends longitude/latitude, extracts context.place or place feature name, and handles empty features', async () => {
    const requestedUrls: URL[] = []
    let responseIndex = 0
    const responses = [
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              feature_type: 'address',
              name: '123 Main St',
              context: {
                place: { name: 'Santa Monica' },
                country: { country_code: 'us' }
              }
            }
          }
        ]
      }),
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              feature_type: 'place',
              name: 'Singapore',
              context: {
                country: { country_code: 'SG' }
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

    expect(await mapbox.lookup(34.0195, -118.4912)).toEqual({
      city: 'Santa Monica',
      countryCode: 'US'
    })
    expect(requestedUrls[0]?.pathname).toBe('/search/geocode/v6/reverse')
    expect(requestedUrls[0]?.searchParams.get('longitude')).toBe('-118.4912')
    expect(requestedUrls[0]?.searchParams.get('latitude')).toBe('34.0195')
    expect(requestedUrls[0]?.searchParams.get('access_token')).toBe('pk.tok')

    expect(await mapbox.lookup(1.3644, 103.9915)).toEqual({
      city: 'Singapore',
      countryCode: 'SG'
    })
    expect(await mapbox.lookup(30, -40)).toEqual({
      city: null,
      countryCode: null
    })
  })

  test('Geoapify requests geojson, extracts city or town fallback, and handles empty features', async () => {
    const requestedUrls: URL[] = []
    let responseIndex = 0
    const responses = [
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              city: 'Paris',
              country_code: 'fr',
              result_type: 'building'
            }
          }
        ]
      }),
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {
              town: 'Potsdam',
              country_code: 'de',
              result_type: 'postcode'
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

    const geoapify = getProvider(
      createProviderRegistry({ cacheDir: '.cache', geoapifyApiKey: 'geo-key' }),
      'geoapify'
    )

    expect(await geoapify.lookup(48.8867, 2.3431)).toEqual({
      city: 'Paris',
      countryCode: 'FR'
    })
    expect(requestedUrls[0]?.pathname).toBe('/v1/geocode/reverse')
    expect(requestedUrls[0]?.searchParams.get('format')).toBe('geojson')
    expect(requestedUrls[0]?.searchParams.get('apiKey')).toBe('geo-key')

    expect(await geoapify.lookup(52.3906, 13.0645)).toEqual({
      city: 'Potsdam',
      countryCode: 'DE'
    })
    expect(await geoapify.lookup(30, -40)).toEqual({
      city: null,
      countryCode: null
    })
  })

  test('LocationIQ extracts address fields, maps HTTP 404 open-water responses to null, and throws on auth errors', async () => {
    const requestedUrls: URL[] = []
    let responseIndex = 0
    const responses = [
      jsonResponse({
        address: {
          city: 'Strasbourg',
          country_code: 'fr'
        }
      }),
      jsonResponse({ error: 'Unable to geocode' }, 404),
      jsonResponse({ error: 'Invalid key' }, 401)
    ]

    stubFetch((url) => {
      requestedUrls.push(url)
      const next = responses[responseIndex++]
      if (next === undefined) throw new Error('Unexpected fetch call')
      return next
    })

    const locationiq = getProvider(
      createProviderRegistry({ cacheDir: '.cache', locationIqApiKey: 'liq-key' }),
      'locationiq'
    )

    expect(await locationiq.lookup(48.5734, 7.7989)).toEqual({
      city: 'Strasbourg',
      countryCode: 'FR'
    })
    expect(requestedUrls[0]?.origin).toBe('https://us1.locationiq.com')
    expect(requestedUrls[0]?.searchParams.get('zoom')).toBe('10')
    expect(requestedUrls[0]?.searchParams.get('addressdetails')).toBe('1')
    expect(requestedUrls[0]?.searchParams.get('key')).toBe('liq-key')

    expect(await locationiq.lookup(30, -40)).toEqual({
      city: null,
      countryCode: null,
      note: 'Unable to geocode'
    })
    await expect(locationiq.lookup(30, -40)).rejects.toThrow('HTTP 401')
  })
})
