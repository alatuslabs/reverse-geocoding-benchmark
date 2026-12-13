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
const ONDE_DELAY_MS = 250
const GEONAMES_MIN_POPULATION = 15_000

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
  readonly userAgent?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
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

function parseNominatimResponse(body: unknown): LookupResult {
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
        return parseNominatimResponse(body)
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

  if (options.ondeApiKey !== undefined && options.ondeApiKey.trim() !== '') {
    const apiKey = options.ondeApiKey.trim()
    providers.push({
      id: 'onde',
      label: 'Onde City API',
      kind: 'boundary',
      delayMs: ONDE_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('/v1/cities/reverse', ondeBaseUrl)
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('longitude', String(lon))
        const body = await fetchJson(url.toString(), {
          Authorization: `Bearer ${apiKey}`,
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return parseOndeResponse(body)
      }
    })
  }

  return providers
}
