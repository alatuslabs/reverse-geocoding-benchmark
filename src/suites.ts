import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { loadCoordinates, parseCsv } from './coordinates.ts'
import {
  type AddressCandidate,
  BENCHMARK_TASKS,
  type BenchmarkCase,
  type BenchmarkTask,
  CENTROID_TYPES,
  type CentroidType,
  type LoadedSuite,
  SCORING_PROFILES,
  type ScoringProfile,
  SUITE_COLLECTIONS,
  type SuiteCollection,
  type SuiteManifest,
  type SuiteOverride
} from './types.ts'

const TASK_SET = new Set<string>(BENCHMARK_TASKS)
const COLLECTION_SET = new Set<string>(SUITE_COLLECTIONS)
const CENTROID_SET = new Set<string>(CENTROID_TYPES)
const PROFILE_SET = new Set<string>(SCORING_PROFILES)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBenchmarkTask(value: string): value is BenchmarkTask {
  return TASK_SET.has(value)
}

function isSuiteCollection(value: string): value is SuiteCollection {
  return COLLECTION_SET.has(value)
}

function isCentroidType(value: string): value is CentroidType {
  return CENTROID_SET.has(value)
}

export function isScoringProfile(value: string): value is ScoringProfile {
  return PROFILE_SET.has(value)
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(',')}}`
}

export function computeReferenceConfigSha256(
  manifest: SuiteManifest,
  casesSha256: string
): string {
  return sha256Hex(
    canonicalJson({
      id: manifest.id,
      version: manifest.version,
      collection: manifest.collection,
      geography: manifest.geography,
      tasks: manifest.tasks,
      defaultScoringProfile: manifest.defaultScoringProfile,
      casesFormat: manifest.casesFormat,
      casesSha256,
      profileOverrides: manifest.profileOverrides ?? null
    })
  )
}

function parseAddressCandidates(
  rawList: string | null,
  fallbackHouse: string | null,
  fallbackStreet: string | null
): readonly AddressCandidate[] | undefined {
  if (rawList !== null) {
    const out: AddressCandidate[] = []
    for (const part of rawList.split('|')) {
      const trimmed = part.trim()
      if (trimmed === '') continue
      const sep = trimmed.indexOf('::')
      if (sep === -1) continue
      const houseNumber = trimmed.slice(0, sep).trim()
      const street = trimmed.slice(sep + 2).trim()
      if (houseNumber !== '' && street !== '') {
        out.push({ houseNumber, street })
      }
    }
    if (out.length > 0) return out
  }
  if (fallbackHouse !== null && fallbackStreet !== null && fallbackHouse.includes('|')) {
    const houses = fallbackHouse
      .split('|')
      .map((h) => h.trim())
      .filter((h) => h !== '')
    if (houses.length > 1) {
      return houses.map((houseNumber) => ({ houseNumber, street: fallbackStreet }))
    }
  }
  return undefined
}

function optionalColumn(
  row: readonly string[],
  headers: readonly string[],
  name: string
): string | null {
  const index = headers.indexOf(name)
  if (index === -1) return null
  const value = row[index]?.trim() ?? ''
  return value === '' ? null : value
}

function optionalNumber(
  row: readonly string[],
  headers: readonly string[],
  name: string,
  caseId: string
): number | undefined {
  const raw = optionalColumn(row, headers, name)
  if (raw === null) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid number for ${caseId}.${name}: "${raw}"`)
  }
  return value
}

function requireColumn(
  row: readonly string[],
  headers: readonly string[],
  name: string,
  rowIndex: number
): string {
  const index = headers.indexOf(name)
  if (index === -1) {
    throw new Error(`Missing required CSV column "${name}"`)
  }
  const value = row[index]
  if (value === undefined) {
    throw new Error(`Row ${rowIndex + 2} is missing column "${name}"`)
  }
  return value.trim()
}

function parseV2CasesCsv(
  text: string,
  defaultCollection: SuiteCollection
): BenchmarkCase[] {
  const [headers, ...dataRows] = parseCsv(text)
  if (headers === undefined) {
    throw new Error('Suite CSV is empty')
  }

  const seen = new Set<string>()
  return dataRows.map((row, index) => {
    const id = requireColumn(row, headers, 'id', index)
    if (id === '') {
      throw new Error(`Row ${index + 2} has an empty id`)
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate case id "${id}"`)
    }
    seen.add(id)

    const latRaw = requireColumn(row, headers, 'latitude', index)
    const lonRaw = requireColumn(row, headers, 'longitude', index)
    if (latRaw === '' || lonRaw === '') {
      throw new Error(`Invalid coordinates for case "${id}"`)
    }
    const latitude = Number(latRaw)
    const longitude = Number(lonRaw)
    if (
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      throw new Error(`Invalid coordinates for case "${id}"`)
    }

    const collectionRaw = optionalColumn(row, headers, 'collection')
    const collection: SuiteCollection =
      collectionRaw !== null && isSuiteCollection(collectionRaw)
        ? collectionRaw
        : defaultCollection

    const countryCode = optionalColumn(
      row,
      headers,
      'expected_country'
    )?.toUpperCase()
    const municipality = optionalColumn(row, headers, 'expected_municipality')
    const locality = optionalColumn(row, headers, 'expected_locality')
    const admin1 = optionalColumn(row, headers, 'expected_admin1')
    const admin2 = optionalColumn(row, headers, 'expected_admin2')
    const admin3 = optionalColumn(row, headers, 'expected_admin3')
    const postalCode = optionalColumn(row, headers, 'expected_postal_code')
    const street = optionalColumn(row, headers, 'expected_street')
    const houseNumber = optionalColumn(row, headers, 'expected_house_number')
    const validAddresses = parseAddressCandidates(
      optionalColumn(row, headers, 'expected_valid_addresses'),
      houseNumber,
      street
    )
    const recoveryCountryCode = optionalColumn(
      row,
      headers,
      'recovery_country'
    )?.toUpperCase()
    const recoveryMunicipality = optionalColumn(
      row,
      headers,
      'recovery_municipality'
    )
    const recoveryStreet = optionalColumn(row, headers, 'recovery_street')
    const recoveryHouseNumber = optionalColumn(
      row,
      headers,
      'recovery_house_number'
    )
    const recoveryValidAddresses = parseAddressCandidates(
      optionalColumn(row, headers, 'recovery_valid_addresses'),
      recoveryHouseNumber,
      recoveryStreet
    )
    const waterRaw = optionalColumn(row, headers, 'is_water_or_uninhabited')
    const isWaterOrUninhabited =
      waterRaw === 'true' || waterRaw === '1'
        ? true
        : waterRaw === 'false' || waterRaw === '0'
          ? false
          : undefined

    const refSource = optionalColumn(row, headers, 'reference_source')
    const refId = optionalColumn(row, headers, 'reference_id')
    const refGeomType = optionalColumn(row, headers, 'reference_geometry_type')
    const refUncertainty = optionalNumber(
      row,
      headers,
      'positional_uncertainty_m',
      id
    )

    const centroidRaw = optionalColumn(row, headers, 'centroid_type')
    let centroidType: CentroidType | undefined
    if (centroidRaw !== null) {
      if (!isCentroidType(centroidRaw)) {
        throw new Error(`Invalid centroid_type "${centroidRaw}" for case "${id}"`)
      }
      centroidType = centroidRaw
    }

    const adminHierarchy =
      admin1 !== null || admin2 !== null || admin3 !== null
        ? {
            ...(admin1 !== null ? { admin1 } : {}),
            ...(admin2 !== null ? { admin2 } : {}),
            ...(admin3 !== null ? { admin3 } : {})
          }
        : undefined

    const boundaryDistanceM = optionalNumber(
      row,
      headers,
      'boundary_distance_m',
      id
    )
    const boundarySensitiveRaw = optionalColumn(row, headers, 'boundary_sensitive')
    const boundarySensitive =
      boundarySensitiveRaw === 'true' || boundarySensitiveRaw === '1'
        ? true
        : boundarySensitiveRaw === 'false' || boundarySensitiveRaw === '0'
          ? false
          : undefined
    const boundaryPairId = optionalColumn(row, headers, 'boundary_pair_id')
    const perturbationDistanceM = optionalNumber(
      row,
      headers,
      'perturbation_distance_m',
      id
    )
    const sourcePointId = optionalColumn(row, headers, 'source_point_id')

    return {
      id,
      latitude,
      longitude,
      category: optionalColumn(row, headers, 'category') ?? 'general',
      collection,
      expected: {
        ...(countryCode !== undefined ? { countryCode } : {}),
        ...(municipality !== null ? { municipality } : {}),
        ...(locality !== null ? { locality } : {}),
        ...(adminHierarchy !== undefined ? { adminHierarchy } : {}),
        ...(postalCode !== null ? { postalCode } : {}),
        ...(street !== null ? { street } : {}),
        ...(houseNumber !== null ? { houseNumber } : {}),
        ...(validAddresses !== undefined ? { validAddresses } : {}),
        ...(recoveryCountryCode !== undefined ? { recoveryCountryCode } : {}),
        ...(recoveryMunicipality !== null ? { recoveryMunicipality } : {}),
        ...(recoveryStreet !== null ? { recoveryStreet } : {}),
        ...(recoveryHouseNumber !== null ? { recoveryHouseNumber } : {}),
        ...(recoveryValidAddresses !== undefined ? { recoveryValidAddresses } : {}),
        ...(isWaterOrUninhabited !== undefined ? { isWaterOrUninhabited } : {})
      },
      ...(refSource !== null
        ? {
            reference: {
              source: refSource,
              ...(refId !== null ? { sourceId: refId } : {}),
              ...(refGeomType !== null ? { geometryType: refGeomType } : {}),
              ...(refUncertainty !== undefined
                ? { positionalUncertaintyM: refUncertainty }
                : {})
            }
          }
        : {}),
      ...(boundaryDistanceM !== undefined ? { boundaryDistanceM } : {}),
      ...(boundarySensitive !== undefined ? { boundarySensitive } : {}),
      ...(boundaryPairId !== null ? { boundaryPairId } : {}),
      ...(perturbationDistanceM !== undefined ? { perturbationDistanceM } : {}),
      ...(sourcePointId !== null ? { sourcePointId } : {}),
      ...(centroidType !== undefined ? { centroidType } : {}),
      notes: optionalColumn(row, headers, 'notes') ?? ''
    }
  })
}

export function isProfileAvailableForSuite(
  manifest: SuiteManifest,
  profile: ScoringProfile
): boolean {
  if (profile === manifest.defaultScoringProfile) return true
  const overrides = manifest.profileOverrides?.[profile]
  return overrides !== undefined && Object.keys(overrides).length > 0
}

export function applyScoringProfile(
  cases: readonly BenchmarkCase[],
  manifest: SuiteManifest,
  profile: ScoringProfile
): BenchmarkCase[] {
  if (!isProfileAvailableForSuite(manifest, profile)) {
    const available = [
      manifest.defaultScoringProfile,
      ...Object.keys(manifest.profileOverrides ?? {}).filter(
        (key) => key !== manifest.defaultScoringProfile
      )
    ]
    throw new Error(
      `Scoring profile "${profile}" is not available for suite "${manifest.id}" (available: ${available.join(', ')})`
    )
  }
  const overrides = manifest.profileOverrides?.[profile]
  if (overrides === undefined) {
    return [...cases]
  }
  return cases.map((item) => {
    const override = overrides[item.id]
    if (override === undefined) return item
    return {
      ...item,
      expected: {
        ...item.expected,
        ...(override.municipality !== undefined
          ? { municipality: override.municipality }
          : {}),
        ...(override.locality !== undefined
          ? { locality: override.locality }
          : {}),
        ...(override.countryCode !== undefined
          ? { countryCode: override.countryCode }
          : {})
      },
      ...(override.referenceSource !== undefined
        ? {
            reference: {
              ...item.reference,
              source: override.referenceSource
            }
          }
        : {}),
      notes:
        override.note !== undefined
          ? `${item.notes} [${profile}: ${override.note}]`.trim()
          : item.notes
    }
  })
}

function parseOverridesMap(
  raw: unknown
): Record<string, SuiteOverride> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, SuiteOverride> = {}
  for (const [caseId, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue
    out[caseId] = {
      ...(typeof entry.municipality === 'string' || entry.municipality === null
        ? { municipality: entry.municipality }
        : {}),
      ...(typeof entry.locality === 'string' || entry.locality === null
        ? { locality: entry.locality }
        : {}),
      ...(typeof entry.countryCode === 'string' || entry.countryCode === null
        ? { countryCode: entry.countryCode }
        : {}),
      ...(typeof entry.referenceSource === 'string'
        ? { referenceSource: entry.referenceSource }
        : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {})
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function validateManifest(raw: unknown, manifestPath: string): SuiteManifest {
  if (!isRecord(raw)) {
    throw new Error(`Invalid suite manifest JSON: ${manifestPath}`)
  }
  const requireStr = (key: string): string => {
    const val = raw[key]
    if (typeof val !== 'string' || val.trim() === '') {
      throw new Error(`Suite manifest ${manifestPath} missing string "${key}"`)
    }
    return val.trim()
  }

  const collectionRaw = requireStr('collection')
  if (!isSuiteCollection(collectionRaw)) {
    throw new Error(`Invalid collection "${collectionRaw}" in ${manifestPath}`)
  }

  const profileRaw = requireStr('defaultScoringProfile')
  if (!isScoringProfile(profileRaw)) {
    throw new Error(
      `Invalid defaultScoringProfile "${profileRaw}" in ${manifestPath}`
    )
  }

  const casesFormat = requireStr('casesFormat')
  if (casesFormat !== 'v2-csv' && casesFormat !== 'historical-csv') {
    throw new Error(`Invalid casesFormat "${casesFormat}" in ${manifestPath}`)
  }

  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    throw new Error(`Suite manifest ${manifestPath} must list at least one task`)
  }
  const tasks: BenchmarkTask[] = []
  for (const item of raw.tasks) {
    if (typeof item !== 'string' || !isBenchmarkTask(item)) {
      throw new Error(`Unknown task "${String(item)}" in ${manifestPath}`)
    }
    tasks.push(item)
  }

  const referenceSources = Array.isArray(raw.referenceSources)
    ? raw.referenceSources.filter((s): s is string => typeof s === 'string')
    : []
  const caveats = Array.isArray(raw.caveats)
    ? raw.caveats.filter((s): s is string => typeof s === 'string')
    : undefined

  let profileOverrides:
    | Partial<Record<ScoringProfile, Record<string, SuiteOverride>>>
    | undefined
  if (isRecord(raw.profileOverrides)) {
    const map: Partial<Record<ScoringProfile, Record<string, SuiteOverride>>> = {}
    for (const [profileKey, groupRaw] of Object.entries(raw.profileOverrides)) {
      if (!isScoringProfile(profileKey)) continue
      const parsed = parseOverridesMap(groupRaw)
      if (parsed !== undefined) {
        map[profileKey] = parsed
      }
    }
    if (Object.keys(map).length > 0) {
      profileOverrides = map
    }
  }

  return {
    id: requireStr('id'),
    version: requireStr('version'),
    title: requireStr('title'),
    description: requireStr('description'),
    collection: collectionRaw,
    geography: requireStr('geography'),
    tasks,
    defaultScoringProfile: profileRaw,
    casesFile: requireStr('casesFile'),
    casesFormat,
    ...(typeof raw.supplementaryFile === 'string'
      ? { supplementaryFile: raw.supplementaryFile }
      : {}),
    referenceSources,
    ...(profileOverrides !== undefined ? { profileOverrides } : {}),
    ...(caveats !== undefined ? { caveats } : {})
  }
}

export async function loadSuiteFromManifest(
  manifestPath: string
): Promise<LoadedSuite> {
  const absManifest = resolve(manifestPath)
  const raw: unknown = JSON.parse(await readFile(absManifest, 'utf8'))
  const manifest = validateManifest(raw, absManifest)
  const casesPath = resolve(dirname(absManifest), manifest.casesFile)
  const casesBytes = await readFile(casesPath, 'utf8')
  const casesSha256 = sha256Hex(casesBytes)

  let cases: BenchmarkCase[]
  if (manifest.casesFormat === 'historical-csv') {
    const legacy = await loadCoordinates(casesPath)
    cases = legacy.map((coord) => {
      const isWater = coord.category === 'open_water'
      return {
        id: coord.place,
        latitude: coord.latitude,
        longitude: coord.longitude,
        category: coord.category,
        collection: manifest.collection,
        expected: isWater
          ? {
              countryCode: null,
              municipality: null,
              locality: null,
              isWaterOrUninhabited: true
            }
          : {
              countryCode: coord.expectedCountry,
              municipality: coord.expectedCity,
              locality: coord.expectedCity,
              isWaterOrUninhabited: false
            },
        notes: coord.notes
      }
    })
  } else {
    cases = parseV2CasesCsv(casesBytes, manifest.collection)
  }

  const manifestSha256 = sha256Hex(canonicalJson(manifest))
  const referenceConfigSha256 = computeReferenceConfigSha256(
    manifest,
    casesSha256
  )

  return {
    manifest,
    manifestPath: absManifest,
    manifestSha256,
    casesPath,
    casesSha256,
    referenceConfigSha256,
    cases
  }
}

export async function loadLegacyCsvAsSuite(csvPath: string): Promise<LoadedSuite> {
  const absPath = resolve(csvPath)
  const casesBytes = await readFile(absPath, 'utf8')
  const legacy = await loadCoordinates(absPath)
  const manifest: SuiteManifest = {
    id: 'custom-csv',
    version: '1.0.0',
    title: 'Custom coordinate CSV',
    description: `Loaded directly from ${csvPath}`,
    collection: 'adversarial',
    geography: 'custom',
    tasks: ['country', 'municipality', 'locality', 'water_uninhabited'],
    defaultScoringProfile: 'historical-2026-12',
    casesFile: absPath,
    casesFormat: 'historical-csv',
    referenceSources: []
  }

  const cases: BenchmarkCase[] = legacy.map((coord) => {
    const isWater = coord.category === 'open_water'
    return {
      id: coord.place,
      latitude: coord.latitude,
      longitude: coord.longitude,
      category: coord.category,
      collection: 'adversarial',
      expected: isWater
        ? {
            countryCode: null,
            municipality: null,
            locality: null,
            isWaterOrUninhabited: true
          }
        : {
            countryCode: coord.expectedCountry,
            municipality: coord.expectedCity,
            locality: coord.expectedCity,
            isWaterOrUninhabited: false
          },
      notes: coord.notes
    }
  })

  const casesSha256 = sha256Hex(casesBytes)
  const manifestSha256 = sha256Hex(canonicalJson(manifest))
  const referenceConfigSha256 = computeReferenceConfigSha256(
    manifest,
    casesSha256
  )

  return {
    manifest,
    manifestPath: absPath,
    manifestSha256,
    casesPath: absPath,
    casesSha256,
    referenceConfigSha256,
    cases
  }
}

export async function listBuiltInSuites(
  repoRoot: string
): Promise<SuiteManifest[]> {
  const suitesDir = join(repoRoot, 'suites')
  let entries: string[]
  try {
    entries = await readdir(suitesDir)
  } catch {
    return []
  }
  const manifests: SuiteManifest[] = []
  for (const name of entries.sort()) {
    const manifestPath = join(suitesDir, name, 'suite.json')
    try {
      const loaded = await loadSuiteFromManifest(manifestPath)
      manifests.push(loaded.manifest)
    } catch {
      // Skip non-suite directories
    }
  }
  return manifests
}

export async function resolveSuite(
  suiteRef: string,
  repoRoot: string
): Promise<LoadedSuite> {
  if (suiteRef.endsWith('.json')) {
    return loadSuiteFromManifest(suiteRef)
  }
  if (suiteRef.endsWith('.csv')) {
    return loadLegacyCsvAsSuite(suiteRef)
  }
  const manifestPath = join(repoRoot, 'suites', suiteRef, 'suite.json')
  return loadSuiteFromManifest(manifestPath)
}
