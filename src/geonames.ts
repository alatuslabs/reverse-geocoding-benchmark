import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { LookupResult } from './scoring.ts'

export const GEONAMES_CITIES500_URL =
  'https://download.geonames.org/export/dump/cities500.zip'

const EARTH_RADIUS_KM = 6371.0088
const DEG_TO_RAD = Math.PI / 180
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIR_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const COMPRESSION_STORED = 0
const COMPRESSION_DEFLATE = 8

export type GeoNamesPlace = {
  readonly name: string
  readonly latitude: number
  readonly longitude: number
  readonly featureCode: string
  readonly countryCode: string
  readonly population: number
}

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLon = (lon2 - lon1) * DEG_TO_RAD
  const rLat1 = lat1 * DEG_TO_RAD
  const rLat2 = lat2 * DEG_TO_RAD
  const sinLat = Math.sin(dLat / 2)
  const sinLon = Math.sin(dLon / 2)
  const a = sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLon * sinLon
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)))
}

/**
 * Extracts a single named entry from a standard ZIP archive using the
 * Central Directory so archives with streaming data descriptors work cleanly.
 */
export function extractZipEntry(archive: Uint8Array, targetName: string): Uint8Array {
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength
  )
  const decoder = new TextDecoder('utf-8')

  const minEocdOffset = Math.max(0, archive.byteLength - 65557)
  let eocdOffset = -1
  for (let offset = archive.byteLength - 22; offset >= minEocdOffset; offset--) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found')
  }

  const entryCount = view.getUint16(eocdOffset + 10, true)
  const centralDirOffset = view.getUint32(eocdOffset + 16, true)

  let cursor = centralDirOffset
  for (let index = 0; index < entryCount; index++) {
    if (view.getUint32(cursor, true) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error('Invalid ZIP archive: bad Central Directory header')
    }
    const compressionMethod = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const fileNameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)

    const fileName = decoder.decode(
      archive.subarray(cursor + 46, cursor + 46 + fileNameLength)
    )

    if (fileName === targetName) {
      if (view.getUint32(localHeaderOffset, true) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`Invalid ZIP local header for ${targetName}`)
      }
      const localNameLength = view.getUint16(localHeaderOffset + 26, true)
      const localExtraLength = view.getUint16(localHeaderOffset + 28, true)
      const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength
      const compressed = archive.subarray(dataStart, dataStart + compressedSize)

      if (compressionMethod === COMPRESSION_STORED) {
        return compressed
      }
      if (compressionMethod === COMPRESSION_DEFLATE) {
        return new Uint8Array(inflateRawSync(compressed))
      }
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for ${targetName}`
      )
    }

    cursor += 46 + fileNameLength + extraLength + commentLength
  }

  throw new Error(`Entry "${targetName}" not found in ZIP archive`)
}

export function parseGeoNamesTsv(text: string): GeoNamesPlace[] {
  const places: GeoNamesPlace[] = []
  const lines = text.split('\n')

  for (const line of lines) {
    if (line === '') continue
    const cols = line.split('\t')
    const name = cols[1]
    const latRaw = cols[4]
    const lonRaw = cols[5]
    const featureCode = cols[7]
    const countryCode = cols[8]
    const popRaw = cols[14]

    if (
      name === undefined ||
      latRaw === undefined ||
      lonRaw === undefined ||
      featureCode === undefined ||
      countryCode === undefined ||
      popRaw === undefined
    ) {
      continue
    }

    const latitude = Number(latRaw)
    const longitude = Number(lonRaw)
    const population = Number(popRaw)
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      continue
    }

    places.push({
      name,
      latitude,
      longitude,
      featureCode,
      countryCode,
      population: Number.isFinite(population) ? population : 0
    })
  }

  return places
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function loadGeoNamesPlaces(
  cacheDir: string,
  userAgent: string
): Promise<readonly GeoNamesPlace[]> {
  const txtPath = join(cacheDir, 'cities500.txt')
  if (await fileExists(txtPath)) {
    return parseGeoNamesTsv(await readFile(txtPath, 'utf8'))
  }

  const zipPath = join(cacheDir, 'cities500.zip')
  let archiveBytes: Uint8Array
  if (await fileExists(zipPath)) {
    archiveBytes = new Uint8Array(await readFile(zipPath))
  } else {
    await mkdir(cacheDir, { recursive: true })
    const response = await fetch(GEONAMES_CITIES500_URL, {
      headers: { 'User-Agent': userAgent }
    })
    if (!response.ok) {
      throw new Error(
        `Failed to download GeoNames cities500.zip: HTTP ${response.status}`
      )
    }
    archiveBytes = new Uint8Array(await response.arrayBuffer())
    await writeFile(zipPath, archiveBytes)
  }

  const extracted = extractZipEntry(archiveBytes, 'cities500.txt')
  await writeFile(txtPath, extracted)
  return parseGeoNamesTsv(new TextDecoder('utf-8').decode(extracted))
}

export function findNearestPlace(
  places: readonly GeoNamesPlace[],
  latitude: number,
  longitude: number
): LookupResult {
  let best: GeoNamesPlace | undefined
  let bestDistance = Number.POSITIVE_INFINITY

  for (const place of places) {
    const distance = haversineKm(
      latitude,
      longitude,
      place.latitude,
      place.longitude
    )
    if (distance < bestDistance) {
      bestDistance = distance
      best = place
    }
  }

  if (best === undefined) {
    return { city: null, countryCode: null }
  }

  return {
    city: best.name,
    countryCode: best.countryCode,
    distanceKm: Math.round(bestDistance * 10) / 10,
    note: `${best.featureCode}, pop ${best.population.toLocaleString('en-US')}`
  }
}
