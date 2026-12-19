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
 * Only "Unable to geocode" is treated as a legitimate empty result; any other
 * error message is classified as `unavailable` so API faults cannot pass
 * open-water cases.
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
    asNonEmptyString(address.municipality) ??
    asNonEmptyString(address.city) ??
    asNonEmptyString(address.town) ??
    asNonEmptyString(address.village) ??
    null
  const locality =
    asNonEmptyString(address.city) ??
    asNonEmptyString(address.town) ??
    asNonEmptyString(address.village) ??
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
      asNonEmptyString(address.city_district)
  })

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

  if (countryCode === null && municipality === null && locality === null) {
    return emptyResponse(body, note)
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

export function normalizeBigDataCloudResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.status === 'number' && body.status >= 400) {
    const message =
      asNonEmptyString(body.description) ?? `BigDataCloud error ${body.status}`
    return errorResponse('unavailable', message, body)
  }
  if (typeof body.description === 'string' && typeof body.latitude !== 'number') {
    return errorResponse('unavailable', body.description, body)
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
  const postalCode = asNonEmptyString(body.postcode)
  const admin1 = asNonEmptyString(body.principalSubdivision)

  let admin2: string | null = null
  if (isRecord(body.localityInfo) && Array.isArray(body.localityInfo.administrative)) {
    for (const item of body.localityInfo.administrative) {
      if (!isRecord(item)) continue
      if (item.adminLevel === 6 && admin2 === null) {
        admin2 = asNonEmptyString(item.name)
      }
    }
  }

  const note =
    locality !== null && locality !== city ? `locality: ${locality}` : undefined

  if (city === null && countryCode === null) {
    return emptyResponse(body, note)
  }

  const adminHierarchy = buildAdminHierarchy({ admin1, admin2 })
  return {
    status: 'ok',
    countryCode,
    municipality: city,
    locality: city ?? locality,
    ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
    ...(postalCode !== null ? { postalCode } : {}),
    ...withDisplacement(query, {
      latitude: body.latitude,
      longitude: body.longitude
    }),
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
  const admin1 = asNonEmptyString(props.region)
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

  let locality: string | null = null
  let postalTown: string | null = null
  let admin1: string | null = null
  let admin2: string | null = null
  let admin3: string | null = null
  let sublocality: string | null = null
  let countryCode: string | null = null
  let postalCode: string | null = null
  let street: string | null = null
  let houseNumber: string | null = null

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
      if (admin1 === null && types.includes('administrative_area_level_1')) {
        admin1 = asNonEmptyString(component.long_name)
      }
      if (admin2 === null && types.includes('administrative_area_level_2')) {
        admin2 = asNonEmptyString(component.long_name)
      }
      if (admin3 === null && types.includes('administrative_area_level_3')) {
        admin3 = asNonEmptyString(component.long_name)
      }
      if (
        sublocality === null &&
        (types.includes('sublocality_level_1') || types.includes('sublocality'))
      ) {
        sublocality = asNonEmptyString(component.long_name)
      }
      if (countryCode === null && types.includes('country')) {
        countryCode = asCountryCode(component.short_name)
      }
      if (postalCode === null && types.includes('postal_code')) {
        postalCode = asNonEmptyString(component.long_name)
      }
      if (street === null && types.includes('route')) {
        street = asNonEmptyString(component.long_name)
      }
      if (houseNumber === null && types.includes('street_number')) {
        houseNumber = asNonEmptyString(component.long_name)
      }
    }
  }

  const top = isRecord(body.results[0]) ? body.results[0] : null
  const formattedAddress = top !== null ? asNonEmptyString(top.formatted_address) : null
  const providerFeatureId = top !== null ? asNonEmptyString(top.place_id) : null
  const topTypes =
    top !== null && Array.isArray(top.types)
      ? top.types.filter((t): t is string => typeof t === 'string')
      : []
  const featureType = topTypes[0]
  let returned: GeoPoint | undefined
  if (top !== null && isRecord(top.geometry) && isRecord(top.geometry.location)) {
    const lat = asFiniteNumber(top.geometry.location.lat)
    const lng = asFiniteNumber(top.geometry.location.lng)
    if (lat !== undefined && lng !== undefined) {
      returned = { latitude: lat, longitude: lng }
    }
  }

  const city = locality ?? postalTown
  const adminHierarchy = buildAdminHierarchy({
    admin1,
    admin2,
    admin3,
    sublocality
  })

  return {
    status: 'ok',
    countryCode,
    municipality: city,
    locality: city,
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
    municipality ??
    (localityCtx !== null ? asNonEmptyString(localityCtx.name) : null)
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
  const municipality =
    asNonEmptyString(props.municipality) ??
    asNonEmptyString(props.city) ??
    asNonEmptyString(props.town) ??
    asNonEmptyString(props.village) ??
    null
  const locality =
    asNonEmptyString(props.city) ??
    asNonEmptyString(props.town) ??
    asNonEmptyString(props.village) ??
    asNonEmptyString(props.municipality) ??
    null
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
    sublocality: asNonEmptyString(props.suburb) ?? asNonEmptyString(props.district)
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

export function normalizeHereResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (typeof body.error === 'string' || typeof body.title === 'string') {
    if (!Array.isArray(body.items)) {
      const msg =
        asNonEmptyString(body.error_description) ??
        asNonEmptyString(body.cause) ??
        asNonEmptyString(body.title) ??
        asNonEmptyString(body.error) ??
        'HERE API error'
      return errorResponse('unavailable', msg, body)
    }
  }
  if (!Array.isArray(body.items)) {
    return errorResponse('malformed', 'Missing items array in HERE response', body)
  }
  if (body.items.length === 0) {
    return emptyResponse(body)
  }
  const first = body.items[0]
  if (!isRecord(first) || !isRecord(first.address)) {
    return errorResponse('malformed', 'HERE item missing address', body)
  }

  const addr = first.address
  const city = asNonEmptyString(addr.city)
  const countryCodeAlpha2 =
    asCountryCode(addr.countryCode)?.length === 2
      ? asCountryCode(addr.countryCode)
      : null
  const postalCode = asNonEmptyString(addr.postalCode)
  const street = asNonEmptyString(addr.street)
  const houseNumber = asNonEmptyString(addr.houseNumber)
  const formattedAddress = asNonEmptyString(addr.label)
  const featureType = asNonEmptyString(first.resultType)
  const providerFeatureId = asNonEmptyString(first.id)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(addr.state),
    admin2: asNonEmptyString(addr.county),
    sublocality: asNonEmptyString(addr.district)
  })

  let returned: GeoPoint | undefined
  if (isRecord(first.position)) {
    const lat = asFiniteNumber(first.position.lat)
    const lng = asFiniteNumber(first.position.lng)
    if (lat !== undefined && lng !== undefined) {
      returned = { latitude: lat, longitude: lng }
    }
  }

  const note =
    countryCodeAlpha2 === null && asNonEmptyString(addr.countryCode) !== null
      ? `countryCode_iso3: ${String(addr.countryCode)}`
      : undefined

  return {
    status: 'ok',
    countryCode: countryCodeAlpha2,
    municipality: city,
    locality: city,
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

export function normalizeOpenCageResponse(
  body: unknown,
  query?: GeoPoint
): NormalizedResponse {
  if (!isRecord(body)) {
    return errorResponse('malformed', 'Unexpected JSON shape', body)
  }
  if (isRecord(body.status) && typeof body.status.code === 'number' && body.status.code >= 400) {
    return errorResponse(
      'unavailable',
      asNonEmptyString(body.status.message) ?? `OpenCage error ${body.status.code}`,
      body
    )
  }
  if (!Array.isArray(body.results)) {
    return errorResponse('malformed', 'Missing results array in OpenCage response', body)
  }
  if (body.results.length === 0) {
    return emptyResponse(body)
  }
  const first = body.results[0]
  if (!isRecord(first) || !isRecord(first.components)) {
    return errorResponse('malformed', 'OpenCage result missing components', body)
  }

  const comp = first.components
  const countryCode =
    asCountryCode(comp['ISO_3166-1_alpha-2']) ??
    asCountryCode(comp.country_code)
  const municipality =
    asNonEmptyString(comp.municipality) ??
    asNonEmptyString(comp.city) ??
    asNonEmptyString(comp.town) ??
    asNonEmptyString(comp.village) ??
    null
  const locality =
    asNonEmptyString(comp.city) ??
    asNonEmptyString(comp.town) ??
    asNonEmptyString(comp.village) ??
    asNonEmptyString(comp.municipality) ??
    null
  const postalCode = asNonEmptyString(comp.postcode)
  const street = asNonEmptyString(comp.road)
  const houseNumber = asNonEmptyString(comp.house_number)
  const formattedAddress = asNonEmptyString(first.formatted)
  const featureType = asNonEmptyString(comp._type)
  const adminHierarchy = buildAdminHierarchy({
    admin1: asNonEmptyString(comp.state),
    admin2: asNonEmptyString(comp.county),
    sublocality: asNonEmptyString(comp.suburb) ?? asNonEmptyString(comp.neighbourhood)
  })

  let returned: GeoPoint | undefined
  if (isRecord(first.geometry)) {
    const lat = asFiniteNumber(first.geometry.lat)
    const lng = asFiniteNumber(first.geometry.lng)
    if (lat !== undefined && lng !== undefined) {
      returned = { latitude: lat, longitude: lng }
    }
  }

  if (countryCode === null && municipality === null && locality === null) {
    return emptyResponse(body, featureType ? `_type: ${featureType}` : undefined)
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
    ...(featureType !== null ? { featureType } : {}),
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

  const rawStatus = asNonEmptyString(record.status)
  if (
    rawStatus === 'unavailable' ||
    rawStatus === 'malformed' ||
    rawStatus === 'unsupported'
  ) {
    return {
      status: rawStatus,
      countryCode: null,
      municipality: null,
      locality: null,
      ...(asNonEmptyString(record.note) !== null
        ? { note: asNonEmptyString(record.note) ?? undefined }
        : {}),
      raw: record
    }
  }

  const countryCode =
    asCountryCode(record.countryCode) ?? asCountryCode(record.country_code)
  const municipality =
    asNonEmptyString(record.municipality) ??
    asNonEmptyString(record.city) ??
    null
  const locality =
    asNonEmptyString(record.locality) ??
    asNonEmptyString(record.city) ??
    municipality
  const postalCode =
    asNonEmptyString(record.postalCode) ?? asNonEmptyString(record.postal_code)
  const street = asNonEmptyString(record.street)
  const houseNumber =
    asNonEmptyString(record.houseNumber) ??
    asNonEmptyString(record.house_number)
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

  const isEmpty =
    rawStatus === 'empty' ||
    (countryCode === null &&
      municipality === null &&
      locality === null &&
      postalCode === null &&
      street === null &&
      houseNumber === null)

  if (isEmpty) {
    return emptyResponse(record, asNonEmptyString(record.note) ?? undefined)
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
    case 'locationiq':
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
    case 'here':
      return normalizeHereResponse(raw, query)
    case 'opencage':
      return normalizeOpenCageResponse(raw, query)
    default:
      return null
  }
}
