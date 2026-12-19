import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import {
  findNearestPlace,
  type GeoNamesPlace,
  type LoadedGeoNamesDataset,
  loadGeoNamesDataset
} from './geonames.ts'
import {
  loadPolygonFeatures,
  type NamedPolygonFeature,
  pointInGeometry
} from './geometry.ts'
import {
  normalizeBigDataCloudResponse,
  normalizeGeoapifyResponse,
  normalizeGoogleResponse,
  normalizeImportedRecord,
  normalizeMapboxResponse,
  normalizeOndeResponse,
  normalizeOsmResponse,
  normalizePhotonResponse,
  redactUrlSecrets,
  sanitizeProviderPayload
} from './normalize.ts'
import type {
  BenchmarkTask,
  NormalizedResponse,
  ProviderCapabilities
} from './types.ts'

export { redactUrlSecrets, sanitizeProviderPayload }

export const BENCHMARK_USER_AGENT =
  'reverse-geocoding-benchmark/2.0 (https://github.com/alatuslabs/reverse-geocoding-benchmark)'

export const PUBLIC_DEMO_MAX_CASES = 30

const REQUEST_TIMEOUT_MS = 15_000
const NOMINATIM_DELAY_MS = 1_500
const PUBLIC_API_DELAY_MS = 250
const PAID_API_DELAY_MS = 250
const LOCATIONIQ_DELAY_MS = 600
const GEONAMES_MIN_POPULATION = 15_000

const PUBLIC_NOMINATIM_HOSTS = new Set(['nominatim.openstreetmap.org'])
const PUBLIC_PHOTON_HOSTS = new Set(['photon.komoot.io'])

const CITY_ONLY_TASKS: readonly BenchmarkTask[] = [
  'country',
  'municipality',
  'locality',
  'water_uninhabited'
]

const ADMIN_AND_CITY_TASKS: readonly BenchmarkTask[] = [
  'country',
  'admin_hierarchy',
  'municipality',
  'locality',
  'postal_code',
  'water_uninhabited'
]

const FULL_GEOCODER_TASKS: readonly BenchmarkTask[] = [
  'country',
  'admin_hierarchy',
  'municipality',
  'locality',
  'postal_code',
  'street',
  'address',
  'address_recovery',
  'water_uninhabited'
]

export const ENV_GATED_PROVIDER_VARS: Readonly<Record<string, string>> = {
  onde: 'ONDE_API_KEY',
  google: 'GOOGLE_MAPS_API_KEY',
  mapbox: 'MAPBOX_ACCESS_TOKEN',
  geoapify: 'GEOAPIFY_API_KEY',
  locationiq: 'LOCATIONIQ_API_KEY',
  'locationiq-address': 'LOCATIONIQ_API_KEY'
}

export type ProviderDefinition = {
  readonly capabilities: ProviderCapabilities
  readonly delayMs: number
  readonly getDatasetMeta?: () => Promise<
    Readonly<Record<string, string | number>> | undefined
  >
  readonly lookup: (
    latitude: number,
    longitude: number,
    caseId?: string
  ) => Promise<NormalizedResponse>
}

export type ProviderRegistryOptions = {
  readonly cacheDir: string
  readonly geonamesFile?: string
  readonly polygonsFile?: string
  readonly polygonsDefaultCountry?: string
  readonly countryPolygonsFile?: string
  readonly importFile?: string
  readonly importLabel?: string
  readonly nominatimBaseUrl?: string
  readonly photonBaseUrl?: string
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

function isPublicHost(urlString: string, publicHosts: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(urlString)
    return publicHosts.has(parsed.hostname.toLowerCase())
  } catch {
    return true
  }
}

async function fetchJsonTimed(
  url: string,
  headers: Readonly<Record<string, string>>,
  secrets?: readonly string[]
): Promise<{ readonly body: unknown; readonly latencyMs: number }> {
  const started = performance.now()
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const latencyMs = Math.round(performance.now() - started)
    if (!response.ok) {
      throw new Error(
        redactUrlSecrets(
          `HTTP ${response.status} ${response.statusText}`.trim(),
          secrets
        )
      )
    }
    const rawJson: unknown = await response.json()
    return { body: sanitizeProviderPayload(rawJson, secrets), latencyMs }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(redactUrlSecrets(message, secrets))
  }
}

function attachLatency(
  result: NormalizedResponse,
  latencyMs: number
): NormalizedResponse {
  return { ...result, latencyMs }
}

function makeGeoNamesProviders(
  loadDataset: () => Promise<LoadedGeoNamesDataset>,
  countryPolygons?: () => Promise<readonly NamedPolygonFeature[]>
): ProviderDefinition[] {
  let cached15k: readonly GeoNamesPlace[] | undefined
  let cached15kNoPplx: readonly GeoNamesPlace[] | undefined

  const datasetMeta = async () => {
    const ds = await loadDataset()
    return {
      sourcePath: basename(ds.sourcePath),
      sha256: ds.sha256,
      placeCount: ds.places.length,
      pinned: ds.isPinnedFile ? 'yes' : 'no'
    }
  }

  const providers: ProviderDefinition[] = [
    {
      capabilities: {
        id: 'cities500',
        label: 'GeoNames cities500',
        kind: 'offline',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'Spherical Haversine nearest centroid over GeoNames cities500.txt (no polygons, no distance cap).'
      },
      delayMs: 0,
      getDatasetMeta: datasetMeta,
      lookup: async (lat, lon) =>
        findNearestPlace((await loadDataset()).places, lat, lon)
    },
    {
      capabilities: {
        id: 'cities500-pop15k',
        label: 'GeoNames cities500 (pop >= 15k)',
        kind: 'offline',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'Spherical Haversine nearest centroid over cities500.txt filtered to population >= 15,000.'
      },
      delayMs: 0,
      getDatasetMeta: datasetMeta,
      lookup: async (lat, lon) => {
        if (cached15k === undefined) {
          cached15k = (await loadDataset()).places.filter(
            (place) => place.population >= GEONAMES_MIN_POPULATION
          )
        }
        return findNearestPlace(cached15k, lat, lon)
      }
    },
    {
      capabilities: {
        id: '15k-no-pplx',
        label: 'GeoNames cities500 (pop >= 15k, no PPLX)',
        kind: 'offline',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'Spherical Haversine nearest centroid over cities500.txt filtered to population >= 15,000 and feature_code != PPLX.'
      },
      delayMs: 0,
      getDatasetMeta: datasetMeta,
      lookup: async (lat, lon) => {
        if (cached15kNoPplx === undefined) {
          cached15kNoPplx = (await loadDataset()).places.filter(
            (place) =>
              place.population >= GEONAMES_MIN_POPULATION &&
              place.featureCode !== 'PPLX'
          )
        }
        return findNearestPlace(cached15kNoPplx, lat, lon)
      }
    }
  ]

  if (countryPolygons !== undefined) {
    providers.push({
      capabilities: {
        id: 'country-poly-geonames',
        label: 'Country polygon + GeoNames (15k, no PPLX)',
        kind: 'offline',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'Containment check against user-supplied country polygons before nearest-centroid lookup within the matched country.'
      },
      delayMs: 0,
      getDatasetMeta: datasetMeta,
      lookup: async (lat, lon) => {
        const polygons = await countryPolygons()
        const matched = polygons.find((poly) =>
          pointInGeometry(lon, lat, poly.geometry, poly.bbox)
        )
        if (matched === undefined) {
          return {
            status: 'empty',
            countryCode: null,
            municipality: null,
            locality: null,
            note: 'Outside supplied country polygons'
          }
        }
        const countryCode = matched.countryCode ?? matched.id.toUpperCase()
        if (cached15kNoPplx === undefined) {
          cached15kNoPplx = (await loadDataset()).places.filter(
            (place) =>
              place.population >= GEONAMES_MIN_POPULATION &&
              place.featureCode !== 'PPLX'
          )
        }
        return findNearestPlace(cached15kNoPplx, lat, lon, countryCode)
      }
    })
  }

  return providers
}

async function loadImportedMap(
  importPath: string
): Promise<ReadonlyMap<string, unknown>> {
  const text = await readFile(resolve(importPath), 'utf8')
  const trimmed = text.trim()
  const map = new Map<string, unknown>()
  if (trimmed === '') return map

  const readKey = (item: Record<string, unknown>): string | null =>
    typeof item.caseId === 'string'
      ? item.caseId
      : typeof item.id === 'string'
        ? item.id
        : typeof item.place === 'string'
          ? item.place
          : null

  let parsedSingle: unknown
  let isSingleJson = false
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      parsedSingle = JSON.parse(trimmed)
      isSingleJson = true
    } catch {
      isSingleJson = false
    }
  }

  if (isSingleJson) {
    if (Array.isArray(parsedSingle)) {
      for (const item of parsedSingle) {
        if (!isRecord(item)) continue
        const key = readKey(item)
        if (key !== null) map.set(key, item)
      }
      return map
    }
    if (isRecord(parsedSingle)) {
      const singleKey = readKey(parsedSingle)
      if (singleKey !== null) {
        map.set(singleKey, parsedSingle)
        return map
      }
      for (const [key, value] of Object.entries(parsedSingle)) {
        map.set(key, value)
      }
      return map
    }
  }

  for (const line of trimmed.split('\n')) {
    const clean = line.trim()
    if (clean === '') continue
    const item: unknown = JSON.parse(clean)
    if (!isRecord(item)) continue
    const key = readKey(item)
    if (key !== null) map.set(key, item)
  }

  return map
}

function makeNominatimProvider(options: {
  readonly id: string
  readonly zoom: number
  readonly baseUrl: string
  readonly isLocal: boolean
  readonly userAgent: string
}): ProviderDefinition {
  const isAddress = options.zoom >= 18
  return {
    capabilities: {
      id: options.id,
      label: options.isLocal
        ? `OSM Nominatim (self-hosted, zoom=${options.zoom})`
        : `OSM Nominatim (public, zoom=${options.zoom})`,
      kind: options.isLocal ? 'self_hosted' : 'hosted',
      deploymentScale: options.isLocal ? 'batch_capable' : 'small_sample_only',
      configVersion: `2.0.0-zoom${options.zoom}`,
      extractionRuleVersion: '2.3.0',
      extractionRule:
        'municipality=address.city|town|village|municipality|borough|city_district; locality=address.city|town|village|hamlet|suburb|municipality; street=address.road|pedestrian|footway; houseNumber=address.house_number',
      supportedTasks: isAddress ? FULL_GEOCODER_TASKS : ADMIN_AND_CITY_TASKS,
      algorithmNote: isAddress
        ? `Closest suitable OSM object at building resolution (zoom=${options.zoom}).`
        : `Closest suitable OSM object at city resolution (zoom=${options.zoom}; does not support street or address tasks).`
    },
    delayMs: options.isLocal ? 0 : NOMINATIM_DELAY_MS,
    lookup: async (lat, lon) => {
      const url = new URL('/reverse', options.baseUrl)
      url.searchParams.set('format', 'jsonv2')
      url.searchParams.set('zoom', String(options.zoom))
      url.searchParams.set('accept-language', 'en')
      url.searchParams.set('lat', String(lat))
      url.searchParams.set('lon', String(lon))
      const { body, latencyMs } = await fetchJsonTimed(url.toString(), {
        'User-Agent': options.userAgent,
        Accept: 'application/json'
      })
      return attachLatency(
        normalizeOsmResponse(body, { latitude: lat, longitude: lon }),
        latencyMs
      )
    }
  }
}

function makeLocationIqProvider(options: {
  readonly id: string
  readonly zoom: number
  readonly apiKey: string
  readonly userAgent: string
}): ProviderDefinition {
  const isAddress = options.zoom >= 18
  return {
    capabilities: {
      id: options.id,
      label: `LocationIQ (zoom=${options.zoom})`,
      kind: 'hosted',
      deploymentScale: 'batch_capable',
      configVersion: `2.0.0-zoom${options.zoom}`,
      extractionRuleVersion: '2.3.0',
      extractionRule:
        'OSM Nominatim-compatible mapping: municipality=address.city|town|village|municipality|borough|city_district; locality=address.city|town|village|hamlet|suburb|municipality; street=address.road|pedestrian|footway; houseNumber=address.house_number',
      supportedTasks: isAddress ? FULL_GEOCODER_TASKS : ADMIN_AND_CITY_TASKS,
      algorithmNote: isAddress
        ? `Hosted Nominatim-compatible reverse endpoint at building resolution (zoom=${options.zoom}).`
        : `Hosted Nominatim-compatible reverse endpoint at city resolution (zoom=${options.zoom}; does not support street or address tasks).`
    },
    delayMs: LOCATIONIQ_DELAY_MS,
    lookup: async (lat, lon) => {
      const secrets = [options.apiKey]
      const url = new URL('https://us1.locationiq.com/v1/reverse')
      url.searchParams.set('key', options.apiKey)
      url.searchParams.set('lat', String(lat))
      url.searchParams.set('lon', String(lon))
      url.searchParams.set('format', 'json')
      url.searchParams.set('zoom', String(options.zoom))
      url.searchParams.set('accept-language', 'en')
      url.searchParams.set('addressdetails', '1')
      const started = performance.now()
      try {
        const response = await fetch(url.toString(), {
          headers: {
            'User-Agent': options.userAgent,
            Accept: 'application/json'
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        const latencyMs = Math.round(performance.now() - started)
        if (response.status === 404) {
          const rawBody: unknown = await response.json().catch(() => null)
          const body = sanitizeProviderPayload(rawBody, secrets)
          if (
            isRecord(body) &&
            typeof body.error === 'string' &&
            body.error.trim().toLowerCase() === 'unable to geocode'
          ) {
            return attachLatency(
              normalizeOsmResponse(
                body,
                { latitude: lat, longitude: lon },
                secrets
              ),
              latencyMs
            )
          }
          throw new Error(
            redactUrlSecrets(
              `HTTP ${response.status} ${response.statusText}`.trim(),
              secrets
            )
          )
        }
        if (!response.ok) {
          throw new Error(
            redactUrlSecrets(
              `HTTP ${response.status} ${response.statusText}`.trim(),
              secrets
            )
          )
        }
        const rawJson: unknown = await response.json()
        const body = sanitizeProviderPayload(rawJson, secrets)
        return attachLatency(
          normalizeOsmResponse(
            body,
            { latitude: lat, longitude: lon },
            secrets
          ),
          latencyMs
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(redactUrlSecrets(message, secrets))
      }
    }
  }
}

export function createProviderRegistry(
  options: ProviderRegistryOptions
): readonly ProviderDefinition[] {
  const userAgent = options.userAgent ?? BENCHMARK_USER_AGENT
  const ondeBaseUrl = trimNonEmpty(options.ondeBaseUrl) ?? 'https://api.onde.earth'
  const nominatimBaseUrl =
    trimNonEmpty(options.nominatimBaseUrl) ??
    'https://nominatim.openstreetmap.org'
  const photonBaseUrl =
    trimNonEmpty(options.photonBaseUrl) ?? 'https://photon.komoot.io'

  const isLocalNominatim = !isPublicHost(nominatimBaseUrl, PUBLIC_NOMINATIM_HOSTS)
  const isLocalPhoton = !isPublicHost(photonBaseUrl, PUBLIC_PHOTON_HOSTS)

  let datasetPromise: Promise<LoadedGeoNamesDataset> | undefined
  const loadDataset = () => {
    datasetPromise ??= loadGeoNamesDataset({
      cacheDir: options.cacheDir,
      userAgent,
      pinnedFile: trimNonEmpty(options.geonamesFile)
    })
    return datasetPromise
  }

  let countryPolygonsPromise: Promise<readonly NamedPolygonFeature[]> | undefined
  const countryPolygonsPath = trimNonEmpty(options.countryPolygonsFile)
  const loadCountryPolygons =
    countryPolygonsPath !== undefined
      ? () => {
          countryPolygonsPromise ??= loadPolygonFeatures(countryPolygonsPath)
          return countryPolygonsPromise
        }
      : undefined

  const providers: ProviderDefinition[] = [
    ...makeGeoNamesProviders(loadDataset, loadCountryPolygons),
    makeNominatimProvider({
      id: 'nominatim',
      zoom: 10,
      baseUrl: nominatimBaseUrl,
      isLocal: isLocalNominatim,
      userAgent
    }),
    makeNominatimProvider({
      id: 'nominatim-address',
      zoom: 18,
      baseUrl: nominatimBaseUrl,
      isLocal: isLocalNominatim,
      userAgent
    }),
    {
      capabilities: {
        id: 'photon',
        label: isLocalPhoton ? 'Photon (self-hosted)' : 'Photon (public)',
        kind: isLocalPhoton ? 'self_hosted' : 'hosted',
        deploymentScale: isLocalPhoton ? 'batch_capable' : 'small_sample_only',
        configVersion: '2.0.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'municipality=properties.city (or properties.name when osm_value=city|town|village); locality=municipality; street=properties.street (or properties.name when type=street); houseNumber=properties.housenumber',
        supportedTasks: FULL_GEOCODER_TASKS,
        algorithmNote:
          'OSM-derived search index returning nearest indexed feature; city features store name in properties.name.'
      },
      delayMs: isLocalPhoton ? 0 : PUBLIC_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL('/reverse', photonBaseUrl)
        url.searchParams.set('lang', 'en')
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        const { body, latencyMs } = await fetchJsonTimed(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return attachLatency(
          normalizePhotonResponse(body, { latitude: lat, longitude: lon }),
          latencyMs
        )
      }
    },
    {
      capabilities: {
        id: 'bigdatacloud',
        label: 'BigDataCloud (free client endpoint)',
        kind: 'hosted',
        deploymentScale: 'small_sample_only',
        configVersion: '2.1.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'municipality=city; locality=locality (distinct); admin1=principalSubdivision; admin2=administrative[adminLevel=6]; admin3=most-specific administrative[adminLevel=8]; echoed query coordinates excluded from displacement',
        supportedTasks: ADMIN_AND_CITY_TASKS,
        algorithmNote:
          'Client-side administrative locality lookup intended for current device location; top-level city field often reports metro city while locality and localityInfo.administrative hold finer municipalities.'
      },
      delayMs: PUBLIC_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const url = new URL(
          'https://api.bigdatacloud.net/data/reverse-geocode-client'
        )
        url.searchParams.set('localityLanguage', 'en')
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('longitude', String(lon))
        const { body, latencyMs } = await fetchJsonTimed(url.toString(), {
          'User-Agent': userAgent,
          Accept: 'application/json'
        })
        return attachLatency(
          normalizeBigDataCloudResponse(body, { latitude: lat, longitude: lon }),
          latencyMs
        )
      }
    }
  ]

  const polygonsFile = trimNonEmpty(options.polygonsFile)
  if (polygonsFile !== undefined) {
    let loadedPolygons: Promise<readonly NamedPolygonFeature[]> | undefined
    const getPolygons = () => {
      loadedPolygons ??= loadPolygonFeatures(polygonsFile, {
        defaultCountryCode: trimNonEmpty(options.polygonsDefaultCountry)
      })
      return loadedPolygons
    }
    providers.push({
      capabilities: {
        id: 'local-polygons',
        label: 'Local GeoJSON Polygon Containment',
        kind: 'offline',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'Exact point-in-polygon containment against user-supplied GeoJSON boundaries.'
      },
      delayMs: 0,
      lookup: async (lat, lon) => {
        const features = await getPolygons()
        const matched = features.find((feature) =>
          pointInGeometry(lon, lat, feature.geometry, feature.bbox)
        )
        if (matched === undefined) {
          return {
            status: 'empty',
            countryCode: null,
            municipality: null,
            locality: null
          }
        }
        return {
          status: 'ok',
          countryCode: matched.countryCode ?? null,
          municipality: matched.name,
          locality: matched.name,
          featureType: 'polygon',
          providerFeatureId: matched.id
        }
      }
    })
  }

  const importFile = trimNonEmpty(options.importFile)
  if (importFile !== undefined) {
    let loadedImports: Promise<ReadonlyMap<string, unknown>> | undefined
    const getImports = () => {
      loadedImports ??= loadImportedMap(importFile)
      return loadedImports
    }
    providers.push({
      capabilities: {
        id: 'imported',
        label:
          trimNonEmpty(options.importLabel) ?? `Imported (${basename(importFile)})`,
        kind: 'imported',
        deploymentScale: 'local',
        configVersion: '2.0.0',
        supportedTasks: FULL_GEOCODER_TASKS,
        algorithmNote:
          'User-imported results from PostGIS, a local geocoder, or pre-captured responses.'
      },
      delayMs: 0,
      lookup: async (lat, lon, caseId) => {
        const records = await getImports()
        if (caseId === undefined || !records.has(caseId)) {
          return {
            status: 'unavailable',
            countryCode: null,
            municipality: null,
            locality: null,
            error: `No imported record for case "${caseId ?? 'unknown'}"`
          }
        }
        return normalizeImportedRecord(records.get(caseId), {
          latitude: lat,
          longitude: lon
        })
      }
    })
  }

  const ondeApiKey = trimNonEmpty(options.ondeApiKey)
  if (ondeApiKey !== undefined) {
    providers.push({
      capabilities: {
        id: 'onde',
        label: 'Onde City API',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'municipality=properties.name; locality=properties.name; countryCode=properties.country.code; admin1=properties.region.name',
        supportedTasks: CITY_ONLY_TASKS,
        algorithmNote:
          'City-level reverse lookup; does not support postal code, street, or address tasks.'
      },
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const secrets = [ondeApiKey]
        const url = new URL('/v1/cities/reverse', ondeBaseUrl)
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('longitude', String(lon))
        const { body, latencyMs } = await fetchJsonTimed(
          url.toString(),
          {
            Authorization: `Bearer ${ondeApiKey}`,
            'User-Agent': userAgent,
            Accept: 'application/json'
          },
          secrets
        )
        return attachLatency(
          normalizeOndeResponse(
            body,
            { latitude: lat, longitude: lon },
            secrets
          ),
          latencyMs
        )
      }
    })
  }

  const googleMapsApiKey = trimNonEmpty(options.googleMapsApiKey)
  if (googleMapsApiKey !== undefined) {
    providers.push({
      capabilities: {
        id: 'google',
        label: 'Google Maps Geocoding',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'results[0] only: municipality=locality|postal_town|administrative_area_level_3; locality=locality|postal_town|sublocality_level_1|sublocality|administrative_area_level_3; street=route; houseNumber=street_number; postalCode=postal_code',
        supportedTasks: FULL_GEOCODER_TASKS,
        algorithmNote: 'Google Maps Geocoding API reverse lookup.'
      },
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const secrets = [googleMapsApiKey]
        const url = new URL('https://maps.googleapis.com/maps/api/geocode/json')
        url.searchParams.set('latlng', `${lat},${lon}`)
        url.searchParams.set('language', 'en')
        url.searchParams.set('key', googleMapsApiKey)
        const { body, latencyMs } = await fetchJsonTimed(
          url.toString(),
          {
            'User-Agent': userAgent,
            Accept: 'application/json'
          },
          secrets
        )
        return attachLatency(
          normalizeGoogleResponse(
            body,
            { latitude: lat, longitude: lon },
            secrets
          ),
          latencyMs
        )
      }
    })
  }

  const mapboxAccessToken = trimNonEmpty(options.mapboxAccessToken)
  if (mapboxAccessToken !== undefined) {
    providers.push({
      capabilities: {
        id: 'mapbox',
        label: 'Mapbox Geocoding v6',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'municipality=context.place.name|properties.name[feature_type=place]; locality=context.locality.name|municipality; street=context.street.name|context.address.street_name|properties.name[feature_type=street]; houseNumber=context.address.address_number',
        supportedTasks: FULL_GEOCODER_TASKS,
        algorithmNote:
          'Mapbox Geocoding v6 reverse endpoint (omits limit when types is unset per API constraints).'
      },
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const secrets = [mapboxAccessToken]
        const url = new URL('https://api.mapbox.com/search/geocode/v6/reverse')
        url.searchParams.set('longitude', String(lon))
        url.searchParams.set('latitude', String(lat))
        url.searchParams.set('language', 'en')
        url.searchParams.set('access_token', mapboxAccessToken)
        const { body, latencyMs } = await fetchJsonTimed(
          url.toString(),
          {
            'User-Agent': userAgent,
            Accept: 'application/json'
          },
          secrets
        )
        return attachLatency(
          normalizeMapboxResponse(
            body,
            { latitude: lat, longitude: lon },
            secrets
          ),
          latencyMs
        )
      }
    })
  }

  const geoapifyApiKey = trimNonEmpty(options.geoapifyApiKey)
  if (geoapifyApiKey !== undefined) {
    providers.push({
      capabilities: {
        id: 'geoapify',
        label: 'Geoapify Reverse Geocoding',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        extractionRuleVersion: '2.3.0',
        extractionRule:
          'municipality=properties.city|town|village|municipality; locality=properties.city|town|village|suburb|district|municipality; street=properties.street; houseNumber=properties.housenumber',
        supportedTasks: FULL_GEOCODER_TASKS,
        algorithmNote: 'Geoapify GeoJSON reverse geocoding endpoint.'
      },
      delayMs: PAID_API_DELAY_MS,
      lookup: async (lat, lon) => {
        const secrets = [geoapifyApiKey]
        const url = new URL('https://api.geoapify.com/v1/geocode/reverse')
        url.searchParams.set('lat', String(lat))
        url.searchParams.set('lon', String(lon))
        url.searchParams.set('lang', 'en')
        url.searchParams.set('format', 'geojson')
        url.searchParams.set('limit', '1')
        url.searchParams.set('apiKey', geoapifyApiKey)
        const { body, latencyMs } = await fetchJsonTimed(
          url.toString(),
          {
            'User-Agent': userAgent,
            Accept: 'application/json'
          },
          secrets
        )
        return attachLatency(
          normalizeGeoapifyResponse(
            body,
            { latitude: lat, longitude: lon },
            secrets
          ),
          latencyMs
        )
      }
    })
  }

  const locationIqApiKey = trimNonEmpty(options.locationIqApiKey)
  if (locationIqApiKey !== undefined) {
    providers.push(
      makeLocationIqProvider({
        id: 'locationiq',
        zoom: 10,
        apiKey: locationIqApiKey,
        userAgent
      }),
      makeLocationIqProvider({
        id: 'locationiq-address',
        zoom: 18,
        apiKey: locationIqApiKey,
        userAgent
      })
    )
  }

  return providers
}
