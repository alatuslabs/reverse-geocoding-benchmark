import { haversineMeters } from './geometry.ts'
import type { AdminHierarchy, GeoPoint, NormalizedResponse } from './types.ts'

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
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function withDisplacement(
  query: GeoPoint | undefined,
  returned: GeoPoint | undefined
): { readonly returnedCoordinate?: GeoPoint; readonly displacementM?: number } {
  if (returned === undefined) return {}
  if (query === undefined) return { returnedCoordinate: returned }
  return {
    returnedCoordinate: returned,
    displacementM: Math.round(
      haversineMeters(
        query.latitude,
        query.longitude,
        returned.latitude,
        returned.longitude
      )
    )
  }
}

function buildAdminHierarchy(fields: {
  readonly admin1?: string | null
  readonly admin2?: string | null
  readonly admin3?: string | null
  readonly admin4?: string | null
  readonly sublocality?: string | null
}): AdminHierarchy | undefined {
  const out: {
    admin1?: string
    admin2?: string
    admin3?: string
    admin4?: string
    sublocality?: string
  } = {}
  if (fields.admin1) out.admin1 = fields.admin1
  if (fields.admin2) out.admin2 = fields.admin2
  if (fields.admin3) out.admin3 = fields.admin3
  if (fields.admin4) out.admin4 = fields.admin4
  if (fields.sublocality) out.sublocality = fields.sublocality
  return Object.keys(out).length > 0 ? out : undefined
}

function errorResponse(
  status: 'unavailable' | 'malformed',
  message: string,
  raw: unknown
): NormalizedResponse {
  return {
    status,
    countryCode: null,
    municipality: null,
    locality: null,
    error: message,
    raw
  }
}

function emptyResponse(raw: unknown, note?: string): NormalizedResponse {
  return {
    status: 'empty',
    countryCode: null,
    municipality: null,
    locality: null,
    ...(note !== undefined ? { note } : {}),
    raw
  }
}

function extractGeoJsonPoint(geometry: unknown): GeoPoint | undefined {
  if (!isRecord(geometry) || geometry.type !== 'Point') return undefined
  if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length < 2) {
    return undefined
  }
  const lon = asFiniteNumber(geometry.coordinates[0])
  const lat = asFiniteNumber(geometry.coordinates[1])
  if (lon === undefined || lat === undefined) return undefined
  return { latitude: lat, longitude: lon }
}

/**
 * Normalizes Nominatim and LocationIQ reverse JSON responses.
 * Only an explicit "Unable to geocode" error is treated as a validated empty
 * result. Other error messages are `unavailable`, and an empty `address: {}`
 * object is `malformed` so incomplete payloads never pass open-water checks.
 */
export function normalizeOsmResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.error === 'string') {
    if (body.error.trim().toLowerCase() === 'unable to geocode') {
      return emptyResponse(body, body.error)
    }
    return errorResponse('unavailable', body.error, body)
  }
  const address = isRecord(body.address) ? body.address : null
  if (address === null) {
    return errorResponse('malformed', 'Missing address object in OSM response', body)
  }

  const municipality =
    asNonEmptyString(address.city) ??
    asNonEmptyString(address.town) ??
    asNonEmptyString(address.village) ??
    asNonEmptyString(address.municipality) ??
    asNonEmptyString(address.borough) ??
    asNonEmptyString(address.city_district) ??
    null
  const locality =
    asNonEmptyString(address.city) ??
    asNonEmptyString(address.town) ??
    asNonEmptyString(address.village) ??
    asNonEmptyString(address.hamlet) ??
    asNonEmptyString(address.suburb) ??
    asNonEmptyString(address.municipality) ??
    null
  const countryCode = asCountryCode(address.country_code)
  const postalCode = asNonEmptyString(address.postcode)
  const street =
    asNonEmptyString(address.road) ??
    asNonEmptyString(address.pedestrian) ??
    asNonEmptyString(address.footway) ??
    null
  const houseNumber = asNonEmptyString(address.house_number)
  const formattedAddress = asNonEmptyString(body.display_name)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(address.state) ?? asNonEmptyString(address.region),
    admin2: asNonEmptyString(address.county) ?? asNonEmptyString(address.state_district),
    admin3: asNonEmptyString(address.municipality),
    sublocality:
      asNonEmptyString(address.suburb) ??
      asNonEmptyString(address.neighbourhood) ??
      asNonEmptyString(address.city_district) ??
      asNonEmptyString(address.quarter)
  })

  if (
    countryCode === null &&
    municipality === null &&
    locality === null &&
    postalCode === null &&
    street === null &&
    houseNumber === null &&
    adminHierarchy === undefined
  ) {
    return errorResponse(
      'malformed',
      'Empty address object in OSM response without Unable to geocode',
      body
    )
  }

  const lat = asFiniteNumber(body.lat)
  const lon = asFiniteNumber(body.lon)
  const returned =
    lat !== undefined && lon !== undefined
      ? { latitude: lat, longitude: lon }
      : undefined

  const osmType = asNonEmptyString(body.osm_type)
  const osmId =
    typeof body.osm_id === 'number' || typeof body.osm_id === 'string'
      ? String(body.osm_id)
      : null
  const providerFeatureId =
    osmType !== null && osmId !== null ? `osm:${osmType}/${osmId}` : undefined
  const featureType =
    asNonEmptyString(body.addresstype) ?? asNonEmptyString(body.type) ?? undefined

  const displayName = asNonEmptyString(body.name)
  const note =
    displayName !== null && displayName !== locality
      ? `name: ${displayName}`
      : undefined

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...(formattedAddress !== null ? { formattedAddress } : {}),
    ...withDisplacement(query, returned),
    ...(featureType !== undefined ? { featureType } : {}),
    ...(providerFeatureId !== undefined ? { providerFeatureId } : {}),
    ...(note !== undefined ? { note } : {}),
    raw: body
  }
}

export function normalizePhotonResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.message === 'string' && !Array.isArray(body.features)) {
    return errorResponse('unavailable', body.message, body)
  }
  if (typeof body.error === 'string') {
    return errorResponse('unavailable', body.error, body)
  }
  if (body.type !== 'FeatureCollection' || !Array.isArray(body.features)) {
    return errorResponse(
      'malformed',
      'Expected GeoJSON FeatureCollection from Photon',
      body
    )
  }
  if (body.features.length === 0) {
    return emptyResponse(body)
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return errorResponse('malformed', 'Photon feature missing properties', body)
  }

  const props = first.properties
  const rawCity = asNonEmptyString(props.city)
  const name = asNonEmptyString(props.name)
  const osmValue = asNonEmptyString(props.osm_value)
  const isPlaceFeature =
    osmValue === 'city' || osmValue === 'town' || osmValue === 'village'
  const locality = rawCity ?? (isPlaceFeature ? name : null)
  const municipality = locality
  const countryCode = asCountryCode(props.countrycode)
  const postalCode = asNonEmptyString(props.postcode)
  const street = asNonEmptyString(props.street)
  const houseNumber = asNonEmptyString(props.housenumber)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(props.state),
    admin2: asNonEmptyString(props.county),
    sublocality:
      asNonEmptyString(props.district) ?? asNonEmptyString(props.locality)
  })

  const returned = extractGeoJsonPoint(first.geometry)
  const osmType = asNonEmptyString(props.osm_type)
  const osmId =
    typeof props.osm_id === 'number' || typeof props.osm_id === 'string'
      ? String(props.osm_id)
      : null
  const providerFeatureId =
    osmType !== null && osmId !== null ? `osm:${osmType}${osmId}` : undefined

  const noteParts: string[] = []
  if (rawCity === null && name !== null) {
    noteParts.push(`properties.name: ${name}`)
  }
  if (osmValue !== null) {
    noteParts.push(`osm_value: ${osmValue}`)
  }

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...withDisplacement(query, returned),
    ...(osmValue !== null ? { featureType: osmValue } : {}),
    ...(providerFeatureId !== undefined ? { providerFeatureId } : {}),
    ...(noteParts.length > 0 ? { note: noteParts.join(', ') } : {}),
    raw: body
  }
}

const MARINE_LOCALITY_RE =
  /^((north |south |east |west |central |equatorial )?(pacific|atlantic|indian|arctic|southern) ocean|(mediterranean|caribbean|arabian|baltic|tasman|coral|south china|east china|bering|red|black|north|norwegian|philippine|weddell|ross|sargasso) sea|english channel|international waters|high seas|offshore)$/i

const WATER_DESCRIPTION_RE =
  /\b(ocean|sea|body of water|international waters|high seas|strait|channel|gulf|bay)\b/i

const LAND_DESCRIPTION_RE =
  /\b(city|town|village|municipality|county|state|province|island|settlement|resort|borough)\b/i

function isBigDataCloudWaterPayload(
  body: Record<string, unknown>,
  locality: string | null
): boolean {
  if (locality === null) return true
  if (isRecord(body.localityInfo) && Array.isArray(body.localityInfo.informative)) {
    for (const item of body.localityInfo.informative) {
      if (!isRecord(item)) continue
      const name = asNonEmptyString(item.name)
      const desc = asNonEmptyString(item.description)
      if (
        name !== null &&
        name.toLowerCase() === locality.toLowerCase() &&
        desc !== null &&
        WATER_DESCRIPTION_RE.test(desc) &&
        !LAND_DESCRIPTION_RE.test(desc)
      ) {
        return true
      }
    }
  }
  return MARINE_LOCALITY_RE.test(locality.trim())
}

export function normalizeBigDataCloudResponse(
  body: unknown,
  _query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.status === 'number' && body.status !== 200) {
    const message =
      asNonEmptyString(body.description) ??
      asNonEmptyString(body.message) ??
      `BigDataCloud error ${body.status}`
    return errorResponse('unavailable', message, body)
  }
  if (typeof body.error === 'string' || isRecord(body.error)) {
    const message =
      typeof body.error === 'string'
        ? asNonEmptyString(body.error) ?? 'BigDataCloud API error'
        : asNonEmptyString(body.error.message) ??
          asNonEmptyString(body.error.description) ??
          'BigDataCloud API error'
    return errorResponse('unavailable', message, body)
  }
  if (typeof body.message === 'string') {
    return errorResponse(
      'unavailable',
      asNonEmptyString(body.message) ?? 'BigDataCloud API error',
      body
    )
  }
  if (typeof body.description === 'string') {
    return errorResponse(
      'unavailable',
      asNonEmptyString(body.description) ?? 'BigDataCloud API error',
      body
    )
  }
  if (
    typeof body.latitude !== 'number' ||
    typeof body.longitude !== 'number' ||
    !Number.isFinite(body.latitude) ||
    !Number.isFinite(body.longitude)
  ) {
    return errorResponse(
      'malformed',
      'BigDataCloud response missing numeric coordinates',
      body
    )
  }

  const city = asNonEmptyString(body.city)
  const locality = asNonEmptyString(body.locality)
  const countryCode = asCountryCode(body.countryCode)
  const countryName = asNonEmptyString(body.countryName)
  const postalCode = asNonEmptyString(body.postcode)
  const admin1 = asNonEmptyString(body.principalSubdivision)

  let admin2: string | null = null
  let admin3: string | null = null
  let maxAdmin8Order = Number.NEGATIVE_INFINITY
  let hasAdminEntries = false
  if (isRecord(body.localityInfo) && Array.isArray(body.localityInfo.administrative)) {
    for (const item of body.localityInfo.administrative) {
      if (!isRecord(item)) continue
      const name = asNonEmptyString(item.name)
      if (name !== null) hasAdminEntries = true
      if (item.adminLevel === 6 && admin2 === null) {
        admin2 = name
      }
      if (item.adminLevel === 8 && name !== null) {
        const order = asFiniteNumber(item.order) ?? 0
        if (order >= maxAdmin8Order) {
          maxAdmin8Order = order
          admin3 = name
        }
      }
    }
  }

  const adminHierarchy = buildAdminHierarchy({ admin1, admin2, admin3 })
  const note =
    locality !== null && locality !== city ? `locality: ${locality}` : undefined

  if (
    city === null &&
    countryCode === null &&
    countryName === null &&
    postalCode === null &&
    adminHierarchy === undefined &&
    !hasAdminEntries
  ) {
    const hasRecognizableEnvelope =
      typeof body.city === 'string' &&
      typeof body.countryCode === 'string' &&
      typeof body.locality === 'string' &&
      isRecord(body.localityInfo) &&
      Array.isArray(body.localityInfo.administrative) &&
      Array.isArray(body.localityInfo.informative)
    if (!hasRecognizableEnvelope) {
      return errorResponse(
        'malformed',
        'BigDataCloud response missing localityInfo schema fields',
        body
      )
    }
    if (isBigDataCloudWaterPayload(body, locality)) {
      return emptyResponse(body, note)
    }
  }

  // BigDataCloud's free reverse-geocode-client endpoint echoes the query coordinates verbatim
  // rather than returning a geocoded feature centroid; exclude them from displacement metrics.
  return {
    status: 'ok',
    countryCode,
    municipality: city,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    coordinatesEchoed: true,
    ...(note !== undefined ? { note } : {}),
    raw: body
  }
}

export function normalizeOndeResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.error === 'string' || isRecord(body.error)) {
    const message =
      typeof body.error === 'string'
        ? body.error
        : asNonEmptyString(body.error.message) ?? 'Onde API error'
    return errorResponse('unavailable', message, body)
  }
  if (!Array.isArray(body.features)) {
    return errorResponse('malformed', 'Missing features array in Onde response', body)
  }
  if (body.features.length === 0) {
    return emptyResponse(body)
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return errorResponse('malformed', 'Onde feature missing properties', body)
  }

  const props = first.properties
  const name = asNonEmptyString(props.name)
  const country = isRecord(props.country) ? props.country : null
  const countryCode =
    country !== null ? asCountryCode(country.code) : null
  const region = isRecord(props.region) ? props.region : null
  const admin1 =
    region !== null
      ? asNonEmptyString(region.name)
      : asNonEmptyString(props.region)
  const distanceKm = asFiniteNumber(props.distanceKm)
  const featureId = asNonEmptyString(props.id) ?? asNonEmptyString(first.id)
  const returned = extractGeoJsonPoint(first.geometry)
  const adminHierarchy = buildAdminHierarchy({ admin1 })

  return {
    status: 'ok',
    countryCode,
    municipality: name,
    locality: name,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...withDisplacement(query, returned),
    ...(distanceKm !== undefined ? { distanceKm } : {}),
    featureType: 'city',
    ...(featureId !== null ? { providerFeatureId: featureId } : {}),
    raw: body
  }
}

/**
 * Normalizes Google Maps Geocoding reverse responses.
 * All fields are extracted strictly from the top candidate (`results[0]`) so
 * components from different candidates are never combined across jurisdictions
 * or addresses.
 */
export function normalizeGoogleResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body) || typeof body.status !== 'string') {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (body.status === 'ZERO_RESULTS') {
    return emptyResponse(body)
  }
  if (body.status !== 'OK') {
    return errorResponse(
      'unavailable',
      asNonEmptyString(body.error_message) ?? body.status,
      body
    )
  }
  if (!Array.isArray(body.results)) {
    return errorResponse('malformed', 'Missing results array in Google response', body)
  }
  if (body.results.length === 0) {
    return emptyResponse(body)
  }

  const top = isRecord(body.results[0]) ? body.results[0] : null
  if (top === null || !Array.isArray(top.address_components)) {
    return errorResponse('malformed', 'Google top result missing address_components', body)
  }

  let street: string | null = null
  let houseNumber: string | null = null
  let postalCode: string | null = null
  let locality: string | null = null
  let postalTown: string | null = null
  let admin1: string | null = null
  let admin2: string | null = null
  let admin3: string | null = null
  let sublocalityLevel1: string | null = null
  let sublocalityGeneric: string | null = null
  let countryCode: string | null = null

  for (const component of top.address_components) {
    if (!isRecord(component) || !Array.isArray(component.types)) continue
    const types = component.types.filter(
      (type): type is string => typeof type === 'string'
    )
    if (street === null && types.includes('route')) {
      street = asNonEmptyString(component.long_name)
    }
    if (houseNumber === null && types.includes('street_number')) {
      houseNumber = asNonEmptyString(component.long_name)
    }
    if (postalCode === null && types.includes('postal_code')) {
      postalCode = asNonEmptyString(component.long_name)
    }
    if (locality === null && types.includes('locality')) {
      locality = asNonEmptyString(component.long_name)
    }
    if (postalTown === null && types.includes('postal_town')) {
      postalTown = asNonEmptyString(component.long_name)
    }
    if (admin1 === null && types.includes('administrative_area_level_1')) {
      admin1 = asNonEmptyString(component.long_name)
    }
    if (admin2 === null && types.includes('administrative_area_level_2')) {
      admin2 = asNonEmptyString(component.long_name)
    }
    if (admin3 === null && types.includes('administrative_area_level_3')) {
      admin3 = asNonEmptyString(component.long_name)
    }
    if (sublocalityLevel1 === null && types.includes('sublocality_level_1')) {
      sublocalityLevel1 = asNonEmptyString(component.long_name)
    }
    if (sublocalityGeneric === null && types.includes('sublocality')) {
      sublocalityGeneric = asNonEmptyString(component.long_name)
    }
    if (countryCode === null && types.includes('country')) {
      countryCode = asCountryCode(component.short_name)
    }
  }

  const sublocality = sublocalityLevel1 ?? sublocalityGeneric
  const formattedAddress = asNonEmptyString(top.formatted_address)
  const providerFeatureId = asNonEmptyString(top.place_id)
  const topTypes = Array.isArray(top.types)
    ? top.types.filter((t): t is string => typeof t === 'string')
    : []
  const featureType = topTypes[0]
  let returned: GeoPoint | undefined
  if (isRecord(top.geometry) && isRecord(top.geometry.location)) {
    const lat = asFiniteNumber(top.geometry.location.lat)
    const lng = asFiniteNumber(top.geometry.location.lng)
    if (lat !== undefined && lng !== undefined) {
      returned = { latitude: lat, longitude: lng }
    }
  }

  const municipality = locality ?? postalTown ?? admin3
  const localityValue = locality ?? postalTown ?? sublocality ?? admin3
  const adminHierarchy = buildAdminHierarchy({
    admin1,
    admin2,
    admin3,
    sublocality
  })

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality: localityValue,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...(formattedAddress !== null ? { formattedAddress } : {}),
    ...withDisplacement(query, returned),
    ...(featureType !== undefined ? { featureType } : {}),
    ...(providerFeatureId !== null ? { providerFeatureId } : {}),
    raw: body
  }
}

export function normalizeMapboxResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.message === 'string' && !Array.isArray(body.features)) {
    return errorResponse('unavailable', body.message, body)
  }
  if (!Array.isArray(body.features)) {
    return errorResponse('malformed', 'Missing features array in Mapbox response', body)
  }
  if (body.features.length === 0) {
    return emptyResponse(body)
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return errorResponse('malformed', 'Mapbox feature missing properties', body)
  }

  const props = first.properties
  const context = isRecord(props.context) ? props.context : null
  const getCtx = (key: string): Record<string, unknown> | null =>
    context !== null && isRecord(context[key]) ? context[key] : null

  const place = getCtx('place')
  const localityCtx = getCtx('locality')
  const region = getCtx('region')
  const district = getCtx('district')
  const country = getCtx('country')
  const postcode = getCtx('postcode')
  const streetCtx = getCtx('street')
  const addressCtx = getCtx('address')

  const featureType = asNonEmptyString(props.feature_type)
  const municipality =
    (place !== null ? asNonEmptyString(place.name) : null) ??
    (featureType === 'place' ? asNonEmptyString(props.name) : null)
  const locality =
    (localityCtx !== null ? asNonEmptyString(localityCtx.name) : null) ??
    municipality
  const countryCode =
    (country !== null ? asCountryCode(country.country_code) : null) ??
    (featureType === 'country' ? asCountryCode(props.country_code) : null)
  const postalCode =
    (postcode !== null ? asNonEmptyString(postcode.name) : null) ??
    (featureType === 'postcode' ? asNonEmptyString(props.name) : null)
  const street =
    (streetCtx !== null ? asNonEmptyString(streetCtx.name) : null) ??
    (addressCtx !== null ? asNonEmptyString(addressCtx.street_name) : null) ??
    (featureType === 'street' ? asNonEmptyString(props.name) : null)
  const houseNumber =
    addressCtx !== null ? asNonEmptyString(addressCtx.address_number) : null
  const formattedAddress = asNonEmptyString(props.full_address)
  const providerFeatureId =
    asNonEmptyString(props.mapbox_id) ?? asNonEmptyString(first.id)
  const returned = extractGeoJsonPoint(first.geometry)
  const adminHierarchy = buildAdminHierarchy({
    admin1: region !== null ? asNonEmptyString(region.name) : null,
    admin2: district !== null ? asNonEmptyString(district.name) : null,
    sublocality:
      localityCtx !== null ? asNonEmptyString(localityCtx.name) : null
  })

  const note =
    municipality === null && featureType !== null
      ? `feature_type: ${featureType}`
      : undefined

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...(formattedAddress !== null ? { formattedAddress } : {}),
    ...withDisplacement(query, returned),
    ...(featureType !== null ? { featureType } : {}),
    ...(providerFeatureId !== null ? { providerFeatureId } : {}),
    ...(note !== undefined ? { note } : {}),
    raw: body
  }
}

export function normalizeGeoapifyResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.error === 'string' || typeof body.message === 'string') {
    if (!Array.isArray(body.features)) {
      const msg =
        asNonEmptyString(body.message) ??
        asNonEmptyString(body.error) ??
        'Geoapify API error'
      return errorResponse('unavailable', msg, body)
    }
  }
  if (!Array.isArray(body.features)) {
    return errorResponse('malformed', 'Missing features array in Geoapify response', body)
  }
  if (body.features.length === 0) {
    return emptyResponse(body)
  }
  const first = body.features[0]
  if (!isRecord(first) || !isRecord(first.properties)) {
    return errorResponse('malformed', 'Geoapify feature missing properties', body)
  }

  const props = first.properties
  const city = asNonEmptyString(props.city)
  const town = asNonEmptyString(props.town)
  const village = asNonEmptyString(props.village)
  const rawMunicipality = asNonEmptyString(props.municipality)
  const suburb = asNonEmptyString(props.suburb)
  const district = asNonEmptyString(props.district)

  const municipality = city ?? town ?? village ?? rawMunicipality ?? null
  const locality =
    city ?? town ?? village ?? suburb ?? district ?? rawMunicipality ?? null
  const countryCode = asCountryCode(props.country_code)
  const postalCode = asNonEmptyString(props.postcode)
  const street = asNonEmptyString(props.street)
  const houseNumber = asNonEmptyString(props.housenumber)
  const formattedAddress = asNonEmptyString(props.formatted)
  const resultType = asNonEmptyString(props.result_type)
  const providerFeatureId = asNonEmptyString(props.place_id)
  const returned = extractGeoJsonPoint(first.geometry)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(props.state),
    admin2: asNonEmptyString(props.county),
    admin3: rawMunicipality,
    sublocality: suburb ?? district
  })

  const note =
    locality === null && resultType !== null
      ? `result_type: ${resultType}`
      : undefined

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...(formattedAddress !== null ? { formattedAddress } : {}),
    ...withDisplacement(query, returned),
    ...(resultType !== null ? { featureType: resultType } : {}),
    ...(providerFeatureId !== null ? { providerFeatureId } : {}),
    ...(note !== undefined ? { note } : {}),
    raw: body
  }
}

export function normalizeImportedRecord(
  record: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(record)) {
    return errorResponse('malformed', 'Imported record must be an object', record)
  }
  const error = asNonEmptyString(record.error)
  if (error !== null) {
    return errorResponse('unavailable', error, record)
  }

  const rawStatus = asNonEmptyString(record.status)?.toLowerCase() ?? null
  if (
    rawStatus === 'error' ||
    rawStatus === 'timeout' ||
    rawStatus === 'unavailable'
  ) {
    return errorResponse(
      'unavailable',
      asNonEmptyString(record.message) ??
        asNonEmptyString(record.note) ??
        `Imported record reported status "${rawStatus}"`,
      record
    )
  }
  if (rawStatus === 'malformed') {
    return errorResponse(
      'malformed',
      asNonEmptyString(record.message) ??
        asNonEmptyString(record.note) ??
        'Imported record marked malformed',
      record
    )
  }
  if (rawStatus === 'unsupported') {
    return {
      status: 'unsupported',
      countryCode: null,
      municipality: null,
      locality: null,
      ...(asNonEmptyString(record.note) !== null
        ? { note: asNonEmptyString(record.note) ?? undefined }
        : {}),
      raw: record
    }
  }
  if (rawStatus !== null && rawStatus !== 'ok' && rawStatus !== 'empty') {
    return errorResponse(
      'malformed',
      `Unrecognized imported record status "${rawStatus}"`,
      record
    )
  }

  const countryCode =
    asCountryCode(record.countryCode) ?? asCountryCode(record.country_code)
  const rawCity = asNonEmptyString(record.city)
  const rawMuni = asNonEmptyString(record.municipality)
  const rawLoc = asNonEmptyString(record.locality)
  const municipality = rawMuni ?? rawCity ?? null
  const locality = rawLoc ?? rawCity ?? null
  const postalCode =
    asNonEmptyString(record.postalCode) ?? asNonEmptyString(record.postal_code)
  const street = asNonEmptyString(record.street)
  const houseNumber =
    asNonEmptyString(record.houseNumber) ??
    asNonEmptyString(record.house_number)
  const formattedAddress =
    asNonEmptyString(record.formattedAddress) ??
    asNonEmptyString(record.formatted_address)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(record.admin1),
    admin2: asNonEmptyString(record.admin2),
    admin3: asNonEmptyString(record.admin3),
    sublocality: asNonEmptyString(record.sublocality)
  })

  const retLat = asFiniteNumber(record.returnedLatitude ?? record.returned_lat)
  const retLon = asFiniteNumber(record.returnedLongitude ?? record.returned_lon)
  const returned =
    retLat !== undefined && retLon !== undefined
      ? { latitude: retLat, longitude: retLon }
      : undefined

  const hasAnyGeoField =
    countryCode !== null ||
    municipality !== null ||
    locality !== null ||
    postalCode !== null ||
    street !== null ||
    houseNumber !== null ||
    formattedAddress !== null ||
    adminHierarchy !== undefined

  if (rawStatus === 'empty') {
    if (hasAnyGeoField) {
      return errorResponse(
        'malformed',
        'Imported record declared status "empty" while also returning geographic fields',
        record
      )
    }
    return emptyResponse(record, asNonEmptyString(record.note) ?? undefined)
  }

  if (!hasAnyGeoField) {
    return errorResponse(
      'malformed',
      'Imported record has no geographic fields and no explicit status: "empty"',
      record
    )
  }

  return {
    status: 'ok',
    countryCode,
    municipality,
    locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...(street !== null ? { street } : {}),
    ...(houseNumber !== null ? { houseNumber } : {}),
    ...(formattedAddress !== null ? { formattedAddress } : {}),
    ...withDisplacement(query, returned),
    ...(asNonEmptyString(record.featureType) !== null
      ? { featureType: asNonEmptyString(record.featureType) ?? undefined }
      : {}),
    ...(asNonEmptyString(record.providerFeatureId) !== null
      ? {
          providerFeatureId:
            asNonEmptyString(record.providerFeatureId) ?? undefined
        }
      : {}),
    ...(asNonEmptyString(record.note) !== null
      ? { note: asNonEmptyString(record.note) ?? undefined }
      : {}),
    raw: record
  }
}

export function normalizeRawByProviderId(
  providerId: string,
  raw: unknown,
  query?: GeoPoint
): NormalizedResponse | null {
  switch (providerId) {
    case 'nominatim':
    case 'nominatim-address':
    case 'locationiq':
    case 'locationiq-address':
      return normalizeOsmResponse(raw, query)
    case 'photon':
      return normalizePhotonResponse(raw, query)
    case 'bigdatacloud':
      return normalizeBigDataCloudResponse(raw, query)
    case 'onde':
      return normalizeOndeResponse(raw, query)
    case 'google':
      return normalizeGoogleResponse(raw, query)
    case 'mapbox':
      return normalizeMapboxResponse(raw, query)
    case 'geoapify':
      return normalizeGeoapifyResponse(raw, query)
    default:
      return null
  }
}
