import {
  findNearestPlace,
  type GeoNamesPlace,
  loadGeoNamesPlaces
} from './geonames.ts'
import type { LookupResult } from './scoring.ts'

export const BENCHMARK_USER_AGENT =
  'reverse-geocoding-benchmark/1.0 (https://github.com/alatuslabs/reverse-geocoding-benchmark)'

const REQUEST_TIMEOUT_MS = 15_000
const NOMINATIM_DELAY_MS = 1_100
const PUBLIC_API_DELAY_MS = 250
const PAID_API_DELAY_MS = 250
const LOCATIONIQ_DELAY_MS = 600
const GEONAMES_MIN_POPULATION = 15_000

export const ENV_GATED_PROVIDER_VARS: Readonly<Record<string, string>> = {
  onde: 'ONDE_API_KEY',
  google: 'GOOGLE_MAPS_API_KEY',
  mapbox: 'MAPBOX_ACCESS_TOKEN',
  geoapify: 'GEOAPIFY_API_KEY',
  locationiq: 'LOCATIONIQ_API_KEY'
}

export type ProviderDefinition = {
  readonly id: string
  readonly label: string
  readonly kind: 'offline' | 'boundary'
  readonly delayMs: number
  readonly lookup: (
    latitude: number,
    longitude: number
  ) => Promise<LookupResult>
}

export type ProviderRegistryOptions = {
  readonly cacheDir: string
  readonly ondeApiKey?: string
  readonly ondeBaseUrl?: string
  readonly googleMapsApiKey?: string
  readonly mapboxAccessToken?: string
  readonly geoapifyApiKey?: string
  readonly locationIqApiKey?: string
  readonly userAgent?: string
}

function trimNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function asCountryCode(value: unknown): string | null {
  const code = asNonEmptyString(value)
  return code === null ? null : code.toUpperCase()
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

async function fetchJson(
  url: string,
  headers: Readonly<Record<string, string>>
): Promise<unknown> {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  }
  return response.json()
}

function makeGeoNamesProviders(
  loadPlaces: () => Promise<readonly GeoNamesPlace[]>
): ProviderDefinition[] {
  let cached15k: readonly GeoNamesPlace[] | undefined
  let cached15kNoPplx: readonly GeoNamesPlace[] | undefined

  return [
    {
      id: 'cities500',
      label: 'GeoNames cities500',
      kind: 'offline',
      delayMs: 0,
      lookup: async (lat, lon) =>
        findNearestPlace(await loadPlaces(), lat, lon)
    },
    {
      id: 'cities15000',
      label: 'GeoNames cities15000',
      kind: 'offline',
      delayMs: 0,
      lookup: async (lat, lon) => {
        if (cached15k === undefined) {
          cached15k = (await loadPlaces()).filter(
            (place) => place.population >= GEONAMES_MIN_POPULATION
          )
        }
        return findNearestPlace(cached15k, lat, lon)
      }
    },
    {
      id: '15k-no-pplx',
      label: 'GeoNames 15k, no PPLX',
      kind: 'offline',
      delayMs: 0,
      lookup: async (lat, lon) => {
        if (cached15kNoPplx === undefined) {
          cached15kNoPplx = (await loadPlaces()).filter(
            (place) =>
              place.population >= GEONAMES_MIN_POPULATION &&
              place.featureCode !== 'PPLX'
          )
        }
        return findNearestPlace(cached15kNoPplx, lat, lon)
      }
    }
  ]
}

function parseOsmAddressResponse(body: unknown): LookupResult {
  if (!isRecord(body)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  if (typeof body.error === 'string') {
    return { city: null, countryCode: null, note: body.error }
  }
  const address = isRecord(body.address) ? body.address : null
  if (address === null) {
    return { city: null, countryCode: null }
  }
  const city =
    asNonEmptyString(address.city) ??
    asNonEmptyString(address.town) ??
    asNonEmptyString(address.village) ??
    asNonEmptyString(address.municipality) ??
    null
  const countryCode =
    asNonEmptyString(address.country_code)?.toUpperCase() ?? null
  const displayName = asNonEmptyString(body.name)
  const note =
    displayName !== null && displayName !== city
      ? `name: ${displayName}`
      : undefined
  return { city, countryCode, ...(note !== undefined ? { note } : {}) }
}

function parsePhotonResponse(body: unknown): LookupResult {
  if (!isRecord(body) || !Array.isArray(body.features)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return { city: null, countryCode: null }
  }
  const props = first.properties
  const city = asNonEmptyString(props.city)
  const countryCode =
    asNonEmptyString(props.countrycode)?.toUpperCase() ?? null
  const name = asNonEmptyString(props.name)
  const osmValue = asNonEmptyString(props.osm_value)
  const noteParts: string[] = []
  if (city === null && name !== null) {
    noteParts.push(`properties.name: ${name}`)
  }
  if (osmValue !== null) {
    noteParts.push(`osm_value: ${osmValue}`)
  }
  return {
    city,
    countryCode,
    ...(noteParts.length > 0 ? { note: noteParts.join(', ') } : {})
  }
}

function parseBigDataCloudResponse(body: unknown): LookupResult {
  if (!isRecord(body)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  const city = asNonEmptyString(body.city)
  const countryCode =
    asNonEmptyString(body.countryCode)?.toUpperCase() ?? null
  const locality = asNonEmptyString(body.locality)
  const note =
    locality !== null && locality !== city ? `locality: ${locality}` : undefined
  return { city, countryCode, ...(note !== undefined ? { note } : {}) }
}

function parseOndeResponse(body: unknown): LookupResult {
  if (!isRecord(body) || !Array.isArray(body.features)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return { city: null, countryCode: null }
  }
  const props = first.properties
  const city = asNonEmptyString(props.name)
  const country = isRecord(props.country) ? props.country : null
  const countryCode =
    country !== null
      ? asNonEmptyString(country.code)?.toUpperCase() ?? null
      : null
  const distanceKm = asFiniteNumber(props.distanceKm)
  return {
    city,
    countryCode,
    ...(distanceKm !== undefined ? { distanceKm } : {})
  }
}

function parseGoogleResponse(body: unknown): LookupResult {
  if (!isRecord(body) || typeof body.status !== 'string') {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  if (body.status === 'ZERO_RESULTS') {
    return { city: null, countryCode: null }
  }
  if (body.status !== 'OK') {
    return {
      city: null,
      countryCode: null,
      error: asNonEmptyString(body.error_message) ?? body.status
    }
  }
  if (!Array.isArray(body.results)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }

  let locality: string | null = null
  let postalTown: string | null = null
  let countryCode: string | null = null

  for (const item of body.results) {
    if (!isRecord(item) || !Array.isArray(item.address_components)) continue
    for (const component of item.address_components) {
      if (!isRecord(component) || !Array.isArray(component.types)) continue
      const types = component.types.filter(
        (type): type is string => typeof type === 'string'
      )
      if (locality === null && types.includes('locality')) {
        locality = asNonEmptyString(component.long_name)
      }
      if (postalTown === null && types.includes('postal_town')) {
        postalTown = asNonEmptyString(component.long_name)
      }
      if (countryCode === null && types.includes('country')) {
        countryCode = asCountryCode(component.short_name)
      }
    }
  }

  return { city: locality ?? postalTown, countryCode }
}

function parseMapboxResponse(body: unknown): LookupResult {
  if (!isRecord(body) || !Array.isArray(body.features)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return { city: null, countryCode: null }
  }
  const props = first.properties
  const context = isRecord(props.context) ? props.context : null
  const place =
    context !== null && isRecord(context.place) ? context.place : null
  const country =
    context !== null && isRecord(context.country) ? context.country : null
  const featureType = asNonEmptyString(props.feature_type)

  const city =
    (place !== null ? asNonEmptyString(place.name) : null) ??
    (featureType === 'place' ? asNonEmptyString(props.name) : null)
  const countryCodeFromContext =
    country !== null ? asCountryCode(country.country_code) : null
  const countryCode =
    countryCodeFromContext ??
    (featureType === 'country' ? asCountryCode(props.country_code) : null)

  const note =
    city === null && featureType !== null
      ? `feature_type: ${featureType}`
      : undefined
  return { city, countryCode, ...(note !== undefined ? { note } : {}) }
}

function parseGeoapifyResponse(body: unknown): LookupResult {
  if (!isRecord(body) || !Array.isArray(body.features)) {
    return { city: null, countryCode: null, error: 'Unexpected JSON shape' }
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return { city: null, countryCode: null }
  }
  const props = first.properties
  const city =
    asNonEmptyString(props.city) ??
    asNonEmptyString(props.town) ??
    asNonEmptyString(props.village) ??
    asNonEmptyString(props.municipality) ??
    null
  const countryCode = asCountryCode(props.country_code)
  const resultType = asNonEmptyString(props.result_type)
  const note =
    city === null && resultType !== null
      ? `result_type: ${resultType}`
      : undefined
  return { city, countryCode, ...(note !== undefined ? { note } : {}) }
}

export function createProviderRegistry(
  options: ProviderRegistryOptions
): readonly ProviderDefinition[] {
  const userAgent = options.userAgent ?? BENCHMARK_USER_AGENT
  const ondeBaseUrl = options.ondeBaseUrl ?? 'https://api.onde.earth'

  let placesPromise: Promise<readonly GeoNamesPlace[]> | undefined
  const loadPlaces = () => {
    placesPromise ??= loadGeoNamesPlaces(options.cacheDir, userAgent)
    return placesPromise
  }

  const providers: ProviderDefinition[] = [
    ...makeGeoNamesProviders(loadPlaces),
    {
      id: 'nominatim',
      label: 'OSM Nominatim (zoom=10)',
      kind: 'boundary',
      delayMs: NOMINATIM_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://nominatim.openstreetmap.org/reverse')
        url.searchParams.set('format', 'jsonv2')
        url.searchParams.set('zoom', '10')
        url.searchParams.set('accept-language', 'en')
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseOsmAddressResponse(body)
      }
    },
    {
      id: 'photon',
      label: 'Photon (properties.city)',
      kind: 'boundary',
      delayMs: PUBLIC_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://photon.komoot.io/reverse')
        url.searchParams.set('lang', 'en')
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parsePhotonResponse(body)
      }
    },
    {
      id: 'bigdatacloud',
      label: 'BigDataCloud (free city API)',
      kind: 'boundary',
      delayMs: PUBLIC_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL(
          'https://api.bigdatacloud.net/data/reverse-geocode-client'
        )
        url.searchParams.set('localityLanguage', 'en')
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('longitude', String(lon))
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseBigDataCloudResponse(body)
      }
    }
  ]

  const ondeApiKey = trimNonEmpty(options.ondeApiKey)
  if (ondeApiKey !== undefined) {
    providers.push({
      id: 'onde',
      label: 'Onde City API',
      kind: 'boundary',
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('/v1/cities/reverse', ondeBaseUrl)
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('longitude', String(lon))
        const body = await fetchJson(url.toString(), {
          Authorization: `Bearer ${ondeApiKey}`,
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseOndeResponse(body)
      }
    })
  }

  const googleMapsApiKey = trimNonEmpty(options.googleMapsApiKey)
  if (googleMapsApiKey !== undefined) {
    providers.push({
      id: 'google',
      label: 'Google Maps Geocoding',
      kind: 'boundary',
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://maps.googleapis.com/maps/api/geocode/json')
        url.searchParams.set('latlng', `${lat},${lon}`)
        url.searchParams.set('language', 'en')
        url.searchParams.set('key', googleMapsApiKey)
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseGoogleResponse(body)
      }
    })
  }

  const mapboxAccessToken = trimNonEmpty(options.mapboxAccessToken)
  if (mapboxAccessToken !== undefined) {
    providers.push({
      id: 'mapbox',
      label: 'Mapbox Geocoding v6',
      kind: 'boundary',
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://api.mapbox.com/search/geocode/v6/reverse')
        url.searchParams.set('longitude', String(lon))
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('language', 'en')
        url.searchParams.set('limit', '1')
        url.searchParams.set('access_token', mapboxAccessToken)
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseMapboxResponse(body)
      }
    })
  }

  const geoapifyApiKey = trimNonEmpty(options.geoapifyApiKey)
  if (geoapifyApiKey !== undefined) {
    providers.push({
      id: 'geoapify',
      label: 'Geoapify Reverse Geocoding',
      kind: 'boundary',
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://api.geoapify.com/v1/geocode/reverse')
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        url.searchParams.set('lang', 'en')
        url.searchParams.set('format', 'geojson')
        url.searchParams.set('limit', '1')
        url.searchParams.set('apiKey', geoapifyApiKey)
        const body = await fetchJson(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseGeoapifyResponse(body)
      }
    })
  }

  const locationIqApiKey = trimNonEmpty(options.locationIqApiKey)
  if (locationIqApiKey !== undefined) {
    providers.push({
      id: 'locationiq',
      label: 'LocationIQ (zoom=10)',
      kind: 'boundary',
      delayMs: LOCATIONIQ_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('https://us1.locationiq.com/v1/reverse')
        url.searchParams.set('key', locationIqApiKey)
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        url.searchParams.set('format', 'json')
        url.searchParams.set('zoom', '10')
        url.searchParams.set('accept-language', 'en')
        url.searchParams.set('addressdetails', '1')
        const response = await fetch(url.toString(), {
          headers: {
            'User-Agent': userAgent,
            Accept: 'application/json'
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        if (response.status === 404) {
          const body: unknown = await response.json().catch(() => null)
          if (isRecord(body) && typeof body.error === 'string') {
            return { city: null, countryCode: null, note: body.error }
          }
          throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
        }
        return parseOsmAddressResponse(await response.json())
      }
    })
  }

  return providers
}
