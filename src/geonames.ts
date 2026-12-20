import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { haversineKm, haversineMeters } from './geometry.ts'
import { sha256Hex } from './suites.ts'
import type { NormalizedResponse } from './types.ts'

export { haversineKm }

export const GEONAMES_CITIES500_URL =
  'https://download.geonames.org/export/dump/cities500.zip'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIR_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const COMPRESSION_STORED = 0
const COMPRESSION_DEFLATE = 8

export type GeoNamesPlace = {
  readonly id: string
  readonly name: string
  readonly latitude: number
  readonly longitude: number
  readonly featureCode: string
  readonly countryCode: string
  readonly population: number
}

export type LoadedGeoNamesDataset = {
  readonly places: readonly GeoNamesPlace[]
  readonly sourcePath: string
  readonly sha256: string
  readonly isPinnedFile: boolean
}

/**
 * Extracts a single named entry from a standard ZIP archive using the
 * Central Directory so archives with streaming data descriptors work cleanly.
 */
export function extractZipEntry(
  archive: Uint8Array,
  targetName?: string
): { readonly name: string; readonly bytes: Uint8Array } {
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

    const matches =
      targetName !== undefined
        ? fileName === targetName
        : fileName.endsWith('.txt') && !fileName.startsWith('readme')

    if (matches) {
      if (view.getUint32(localHeaderOffset, true) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error(`Invalid ZIP local header for ${fileName}`)
      }
      const localNameLength = view.getUint16(localHeaderOffset + 26, true)
      const localExtraLength = view.getUint16(localHeaderOffset + 28, true)
      const dataStart =
        localHeaderOffset + 30 + localNameLength + localExtraLength
      const compressed = archive.subarray(dataStart, dataStart + compressedSize)

      if (compressionMethod === COMPRESSION_STORED) {
        return { name: fileName, bytes: compressed }
      }
      if (compressionMethod === COMPRESSION_DEFLATE) {
        return {
          name: fileName,
          bytes: new Uint8Array(inflateRawSync(compressed))
        }
      }
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for ${fileName}`
      )
    }

    cursor += 46 + fileNameLength + extraLength + commentLength
  }

  throw new Error(
    `Entry "${targetName ?? '*.txt'}" not found in ZIP archive`
  )
}

export function parseGeoNamesTsv(text: string): GeoNamesPlace[] {
  const places: GeoNamesPlace[] = []
  const lines = text.split('\n')

  for (const line of lines) {
    if (line === '') continue
    const cols = line.split('\t')
    const id = cols[0]
    const name = cols[1]
    const latRaw = cols[4]
    const lonRaw = cols[5]
    const featureCode = cols[7]
    const countryCode = cols[8]
    const popRaw = cols[14]

    if (
      id === undefined ||
      name === undefined ||
      latRaw === undefined ||
      lonRaw === undefined ||
      featureCode === undefined ||
      countryCode === undefined ||
      popRaw === undefined
    ) {
      continue
    }

    if (latRaw.trim() === '' || lonRaw.trim() === '') {
      continue
    }

    const latitude = Number(latRaw)
    const longitude = Number(lonRaw)
    const population = popRaw.trim() === '' ? 0 : Number(popRaw)
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      continue
    }

    places.push({
      id,
      name,
      latitude,
      longitude,
      featureCode,
      countryCode: countryCode.toUpperCase(),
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

export async function loadGeoNamesDataset(options: {
  readonly cacheDir: string
  readonly userAgent: string
  readonly pinnedFile?: string
}): Promise<LoadedGeoNamesDataset> {
  if (options.pinnedFile !== undefined) {
    const absPath = resolve(options.pinnedFile)
    try {
      const rawBytes = new Uint8Array(await readFile(absPath))
      const textBytes = absPath.endsWith('.zip')
        ? extractZipEntry(rawBytes).bytes
        : rawBytes
      const text = new TextDecoder('utf-8').decode(textBytes)
      const places = parseGeoNamesTsv(text)
      if (places.length === 0) {
        throw new Error(`No usable GeoNames places found in ${absPath}`)
      }
      return {
        places,
        sourcePath: absPath,
        sha256: sha256Hex(textBytes),
        isPinnedFile: true
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes(absPath)) {
        throw error
      }
      throw new Error(`${message} (${absPath})`)
    }
  }

  const txtPath = join(options.cacheDir, 'cities500.txt')
  if (await fileExists(txtPath)) {
    const bytes = new Uint8Array(await readFile(txtPath))
    return {
      places: parseGeoNamesTsv(new TextDecoder('utf-8').decode(bytes)),
      sourcePath: txtPath,
      sha256: sha256Hex(bytes),
      isPinnedFile: false
    }
  }

  const zipPath = join(options.cacheDir, 'cities500.zip')
  let archiveBytes: Uint8Array
  if (await fileExists(zipPath)) {
    archiveBytes = new Uint8Array(await readFile(zipPath))
  } else {
    await mkdir(options.cacheDir, { recursive: true })
    const response = await fetch(GEONAMES_CITIES500_URL, {
      headers: { 'User-Agent': options.userAgent }
    })
    if (!response.ok) {
      throw new Error(
        `Failed to download GeoNames cities500.zip: HTTP ${response.status}`
      )
    }
    archiveBytes = new Uint8Array(await response.arrayBuffer())
    await writeFile(zipPath, archiveBytes)
  }

  const extracted = extractZipEntry(archiveBytes, 'cities500.txt').bytes
  await writeFile(txtPath, extracted)
  return {
    places: parseGeoNamesTsv(new TextDecoder('utf-8').decode(extracted)),
    sourcePath: txtPath,
    sha256: sha256Hex(extracted),
    isPinnedFile: false
  }
}

export function findNearestPlace(
  places: readonly GeoNamesPlace[],
  latitude: number,
  longitude: number,
  filterCountryCode?: string
): NormalizedResponse {
  let best: GeoNamesPlace | undefined
  let bestDistanceM = Number.POSITIVE_INFINITY
  const targetCountry = filterCountryCode?.toUpperCase()

  for (const place of places) {
    if (targetCountry !== undefined && place.countryCode !== targetCountry) {
      continue
    }
    const distanceM = haversineMeters(
      latitude,
      longitude,
      place.latitude,
      place.longitude
    )
    if (distanceM < bestDistanceM) {
      bestDistanceM = distanceM
      best = place
    }
  }

  if (best === undefined) {
    return {
      status: 'empty',
      countryCode: null,
      municipality: null,
      locality: null
    }
  }

  return {
    status: 'ok',
    countryCode: best.countryCode,
    municipality: best.name,
    locality: best.name,
    returnedCoordinate: {
      latitude: best.latitude,
      longitude: best.longitude
    },
    displacementM: Math.round(bestDistanceM),
    distanceKm: Math.round((bestDistanceM / 1000) * 10) / 10,
    featureType: best.featureCode,
    providerFeatureId: `geonames:${best.id}`,
    note: `${best.featureCode}, pop ${best.population.toLocaleString('en-US')}`
  }
}
