import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  CURRENT_EXTRACTION_RULE_VERSION,
  getProviderExtractionRule,
  normalizeRawByProviderId
} from './normalize.ts'
import { evaluateRunArchive } from './scoring.ts'
import {
  applyScoringProfile,
  isScoringProfile,
  resolveSuite,
  sha256Hex
} from './suites.ts'
import {
  type AdminHierarchy,
  BENCHMARK_TASKS,
  type BenchmarkCase,
  type BenchmarkTask,
  type EvaluationReport,
  type GeoPoint,
  type LoadedSuite,
  type NormalizedResponse,
  type ProviderCapabilities,
  type ProviderExecutionRecord,
  type ProviderKind,
  type ProviderRunArchive,
  RESPONSE_STATUSES,
  type ResponseStatus,
  type RunArchive,
  SCHEMA_VERSION,
  SCORING_SPEC_VERSION,
  type ScoringProfile
} from './types.ts'

const TASK_SET = new Set<string>(BENCHMARK_TASKS)
const STATUS_SET = new Set<string>(RESPONSE_STATUSES)

function isBenchmarkTask(value: unknown): value is BenchmarkTask {
  return typeof value === 'string' && TASK_SET.has(value)
}

function isResponseStatus(value: unknown): value is ResponseStatus {
  return typeof value === 'string' && STATUS_SET.has(value)
}

function parseProviderKind(value: unknown): ProviderKind {
  if (
    value === 'offline' ||
    value === 'hosted' ||
    value === 'self_hosted' ||
    value === 'imported'
  ) {
    return value
  }
  return 'hosted'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

type ParsedField<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

const EMPTY_CONTRADICTION_FIELDS = [
  'countryCode',
  'municipality',
  'locality',
  'adminHierarchy',
  'postalCode',
  'street',
  'houseNumber',
  'formattedAddress',
  'returnedCoordinate',
  'displacementM',
  'distanceKm',
  'featureType',
  'providerFeatureId'
] as const

function isPresentNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

function parseOptionalString(
  value: unknown,
  fieldName: string
): ParsedField<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null }
  }
  if (typeof value !== 'string') {
    return {
      ok: false,
      error: `Archived response field "${fieldName}" must be a string or null`
    }
  }
  const trimmed = value.trim()
  return { ok: true, value: trimmed === '' ? null : trimmed }
}

function parseOptionalNonNegativeStringOrSafeInteger(
  value: unknown,
  fieldName: string
): ParsedField<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return { ok: true, value: trimmed === '' ? null : trimmed }
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { ok: true, value: String(value) }
  }
  return {
    ok: false,
    error: `Archived response field "${fieldName}" must be a string, non-negative safe integer, or null`
  }
}

function parseOptionalStringOrSafeInteger(
  value: unknown,
  fieldName: string
): ParsedField<string | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return { ok: true, value: trimmed === '' ? null : trimmed }
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { ok: true, value: String(value) }
  }
  return {
    ok: false,
    error: `Archived response field "${fieldName}" must be a string, safe integer, or null`
  }
}

function parseOptionalNonNegativeNumber(
  value: unknown,
  fieldName: string
): ParsedField<number | undefined> {
  if (value === undefined || value === null) {
    return { ok: true, value: undefined }
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return { ok: true, value }
  }
  return {
    ok: false,
    error: `Archived response field "${fieldName}" must be a non-negative finite number`
  }
}

function parseOptionalAdminHierarchy(
  value: unknown
): ParsedField<AdminHierarchy | undefined> {
  if (value === undefined || value === null) {
    return { ok: true, value: undefined }
  }
  if (!isRecord(value)) {
    return {
      ok: false,
      error: 'Archived response field "adminHierarchy" must be an object'
    }
  }
  const admin1 = parseOptionalString(value.admin1, 'adminHierarchy.admin1')
  if (!admin1.ok) return admin1
  const admin2 = parseOptionalString(value.admin2, 'adminHierarchy.admin2')
  if (!admin2.ok) return admin2
  const admin3 = parseOptionalString(value.admin3, 'adminHierarchy.admin3')
  if (!admin3.ok) return admin3
  const admin4 = parseOptionalString(value.admin4, 'adminHierarchy.admin4')
  if (!admin4.ok) return admin4
  const sublocality = parseOptionalString(
    value.sublocality,
    'adminHierarchy.sublocality'
  )
  if (!sublocality.ok) return sublocality

  const out: {
    admin1?: string
    admin2?: string
    admin3?: string
    admin4?: string
    sublocality?: string
  } = {}
  if (admin1.value !== null) out.admin1 = admin1.value
  if (admin2.value !== null) out.admin2 = admin2.value
  if (admin3.value !== null) out.admin3 = admin3.value
  if (admin4.value !== null) out.admin4 = admin4.value
  if (sublocality.value !== null) out.sublocality = sublocality.value
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined }
}

function parseOptionalCoordinate(
  value: unknown
): ParsedField<GeoPoint | undefined> {
  if (value === undefined || value === null) {
    return { ok: true, value: undefined }
  }
  if (!isRecord(value)) {
    return {
      ok: false,
      error:
        'Archived response field "returnedCoordinate" must be an object with finite latitude and longitude'
    }
  }
  const lat = asNumber(value.latitude)
  const lon = asNumber(value.longitude)
  if (
    lat === undefined ||
    lon === undefined ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return {
      ok: false,
      error:
        'Archived response field "returnedCoordinate" must contain valid latitude (-90..90) and longitude (-180..180)'
    }
  }
  return { ok: true, value: { latitude: lat, longitude: lon } }
}

function malformedArchivedResponse(
  error: string,
  latencyMs: number | undefined,
  raw: unknown
): NormalizedResponse {
  return {
    status: 'malformed',
    countryCode: null,
    municipality: null,
    locality: null,
    error,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(raw !== undefined ? { raw } : {})
  }
}

function parseV2Response(r: Record<string, unknown>): NormalizedResponse {
  const latencyMs = asNumber(r.latencyMs)
  const note = asString(r.note)
  const error = asString(r.error)

  if (!isResponseStatus(r.status)) {
    return malformedArchivedResponse(
      error ?? `Archived record has invalid status "${String(r.status)}"`,
      latencyMs,
      r.raw
    )
  }

  const status: ResponseStatus = r.status

  if (
    status === 'empty' &&
    EMPTY_CONTRADICTION_FIELDS.some((field) =>
      isPresentNonEmptyValue(r[field])
    )
  ) {
    return malformedArchivedResponse(
      'Archived record declared status "empty" alongside geographic, coordinate, or feature metadata',
      latencyMs,
      r.raw
    )
  }

  const countryCode = parseOptionalString(r.countryCode, 'countryCode')
  if (!countryCode.ok) {
    return malformedArchivedResponse(countryCode.error, latencyMs, r.raw)
  }
  const municipality = parseOptionalString(r.municipality, 'municipality')
  if (!municipality.ok) {
    return malformedArchivedResponse(municipality.error, latencyMs, r.raw)
  }
  const locality = parseOptionalString(r.locality, 'locality')
  if (!locality.ok) {
    return malformedArchivedResponse(locality.error, latencyMs, r.raw)
  }
  const postalCode = parseOptionalNonNegativeStringOrSafeInteger(
    r.postalCode,
    'postalCode'
  )
  if (!postalCode.ok) {
    return malformedArchivedResponse(postalCode.error, latencyMs, r.raw)
  }
  const street = parseOptionalString(r.street, 'street')
  if (!street.ok) {
    return malformedArchivedResponse(street.error, latencyMs, r.raw)
  }
  const houseNumber = parseOptionalNonNegativeStringOrSafeInteger(
    r.houseNumber,
    'houseNumber'
  )
  if (!houseNumber.ok) {
    return malformedArchivedResponse(houseNumber.error, latencyMs, r.raw)
  }
  const formattedAddress = parseOptionalString(
    r.formattedAddress,
    'formattedAddress'
  )
  if (!formattedAddress.ok) {
    return malformedArchivedResponse(formattedAddress.error, latencyMs, r.raw)
  }
  const adminHierarchy = parseOptionalAdminHierarchy(r.adminHierarchy)
  if (!adminHierarchy.ok) {
    return malformedArchivedResponse(adminHierarchy.error, latencyMs, r.raw)
  }
  const returnedCoordinate = parseOptionalCoordinate(r.returnedCoordinate)
  if (!returnedCoordinate.ok) {
    return malformedArchivedResponse(returnedCoordinate.error, latencyMs, r.raw)
  }
  const displacementM = parseOptionalNonNegativeNumber(
    r.displacementM,
    'displacementM'
  )
  if (!displacementM.ok) {
    return malformedArchivedResponse(displacementM.error, latencyMs, r.raw)
  }
  const distanceKm = parseOptionalNonNegativeNumber(r.distanceKm, 'distanceKm')
  if (!distanceKm.ok) {
    return malformedArchivedResponse(distanceKm.error, latencyMs, r.raw)
  }
  const featureType = parseOptionalString(r.featureType, 'featureType')
  if (!featureType.ok) {
    return malformedArchivedResponse(featureType.error, latencyMs, r.raw)
  }
  const providerFeatureId = parseOptionalStringOrSafeInteger(
    r.providerFeatureId,
    'providerFeatureId'
  )
  if (!providerFeatureId.ok) {
    return malformedArchivedResponse(providerFeatureId.error, latencyMs, r.raw)
  }
  if (
    r.coordinatesEchoed !== undefined &&
    r.coordinatesEchoed !== null &&
    typeof r.coordinatesEchoed !== 'boolean'
  ) {
    return malformedArchivedResponse(
      'Archived response field "coordinatesEchoed" must be a boolean',
      latencyMs,
      r.raw
    )
  }

  return {
    status,
    countryCode:
      countryCode.value !== null ? countryCode.value.toUpperCase() : null,
    municipality: municipality.value,
    locality: locality.value,
    ...(adminHierarchy.value !== undefined
      ? { adminHierarchy: adminHierarchy.value }
      : {}),
    ...(postalCode.value !== null ? { postalCode: postalCode.value } : {}),
    ...(street.value !== null ? { street: street.value } : {}),
    ...(houseNumber.value !== null ? { houseNumber: houseNumber.value } : {}),
    ...(formattedAddress.value !== null
      ? { formattedAddress: formattedAddress.value }
      : {}),
    ...(returnedCoordinate.value !== undefined
      ? { returnedCoordinate: returnedCoordinate.value }
      : {}),
    ...(r.coordinatesEchoed === true ? { coordinatesEchoed: true } : {}),
    ...(displacementM.value !== undefined
      ? { displacementM: displacementM.value }
      : {}),
    ...(distanceKm.value !== undefined ? { distanceKm: distanceKm.value } : {}),
    ...(featureType.value !== null ? { featureType: featureType.value } : {}),
    ...(providerFeatureId.value !== null
      ? { providerFeatureId: providerFeatureId.value }
      : {}),
    ...(note !== null ? { note } : {}),
    ...(error !== null ? { error } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(r.raw !== undefined ? { raw: r.raw } : {})
  }
}

const LEGACY_PROVIDER_TASKS: Readonly<Record<string, readonly BenchmarkTask[]>> = {
  cities500: ['country', 'municipality', 'locality', 'water_uninhabited'],
  cities15000: ['country', 'municipality', 'locality', 'water_uninhabited'],
  'cities500-pop15k': ['country', 'municipality', 'locality', 'water_uninhabited'],
  '15k-no-pplx': ['country', 'municipality', 'locality', 'water_uninhabited'],
  onde: ['country', 'municipality', 'locality', 'water_uninhabited'],
  bigdatacloud: [
    'country',
    'admin_hierarchy',
    'municipality',
    'locality',
    'postal_code',
    'water_uninhabited'
  ],
  nominatim: [
    'country',
    'admin_hierarchy',
    'municipality',
    'locality',
    'postal_code',
    'water_uninhabited'
  ],
  photon: [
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
}

function convertLegacyV1Snapshot(raw: Record<string, unknown>): {
  readonly archive: RunArchive
  readonly embeddedCases: BenchmarkCase[]
  readonly isLegacy: true
} {
  const generatedAt = asString(raw.generatedAt) ?? new Date(0).toISOString()
  const providersRaw = Array.isArray(raw.providers) ? raw.providers : []
  const caseMap = new Map<string, BenchmarkCase>()
  const providerRuns: ProviderRunArchive[] = []
  const seenProviderIds = new Set<string>()

  for (const provRaw of providersRaw) {
    if (!isRecord(provRaw)) continue
    const rawId = asString(provRaw.id)
    if (rawId === null) {
      throw new Error('Legacy archive provider entry is missing a valid id')
    }
    const id = rawId
    const canonicalId = id === 'cities15000' ? 'cities500-pop15k' : id
    if (seenProviderIds.has(canonicalId)) {
      throw new Error(
        `Duplicate provider ID "${id}" in legacy archive; each provider may only appear once per archive`
      )
    }
    seenProviderIds.add(canonicalId)
    const label = asString(provRaw.label) ?? id
    const kind = provRaw.kind === 'offline' ? 'offline' : 'hosted'
    const entriesRaw = Array.isArray(provRaw.entries) ? provRaw.entries : []

    const capabilities: ProviderCapabilities = {
      id,
      label,
      kind,
      deploymentScale: kind === 'offline' ? 'local' : 'small_sample_only',
      configVersion: '1.0.0-legacy',
      supportedTasks: LEGACY_PROVIDER_TASKS[id] ?? [
        'country',
        'municipality',
        'locality',
        'water_uninhabited'
      ],
      algorithmNote: 'Replayed from legacy v1 snapshot (extracted fields only).'
    }

    const records: ProviderExecutionRecord[] = []
    for (const entryRaw of entriesRaw) {
      if (!isRecord(entryRaw)) continue
      const coordRaw = isRecord(entryRaw.coordinate) ? entryRaw.coordinate : null
      const resultRaw = isRecord(entryRaw.result) ? entryRaw.result : null
      if (coordRaw === null || resultRaw === null) continue

      const caseId = asString(coordRaw.place)
      const latitude = asNumber(coordRaw.latitude)
      const longitude = asNumber(coordRaw.longitude)
      if (caseId === null || latitude === undefined || longitude === undefined) {
        continue
      }

      if (!caseMap.has(caseId)) {
        const category = asString(coordRaw.category) ?? 'general'
        const expectedCity = asString(coordRaw.expectedCity)
        const expectedCountry =
          asString(coordRaw.expectedCountry)?.toUpperCase() ?? null
        const isWater = category === 'open_water'
        caseMap.set(caseId, {
          id: caseId,
          latitude,
          longitude,
          category,
          collection: 'adversarial',
          expected: isWater
            ? {
                countryCode: null,
                municipality: null,
                locality: null,
                isWaterOrUninhabited: true
              }
            : {
                countryCode: expectedCountry,
                municipality: expectedCity,
                locality: expectedCity,
                isWaterOrUninhabited: false
              },
          notes: asString(coordRaw.notes) ?? ''
        })
      }

      const city = asString(resultRaw.city)
      const countryCode = asString(resultRaw.countryCode)?.toUpperCase() ?? null
      const note = asString(resultRaw.note)
      const error = asString(resultRaw.error)
      const distanceKm = asNumber(resultRaw.distanceKm)

      let response: NormalizedResponse
      if (error !== null) {
        response = {
          status: 'unavailable',
          countryCode: null,
          municipality: null,
          locality: null,
          error,
          ...(note !== null ? { note } : {})
        }
      } else if (city === null && countryCode === null) {
        response = {
          status: 'empty',
          countryCode: null,
          municipality: null,
          locality: null,
          ...(note !== null ? { note } : {})
        }
      } else {
        response = {
          status: 'ok',
          countryCode,
          municipality: city,
          locality: city,
          ...(distanceKm !== undefined
            ? { distanceKm, displacementM: Math.round(distanceKm * 1000) }
            : {}),
          ...(note !== null ? { note } : {})
        }
      }

      records.push({ caseId, response })
    }

    providerRuns.push({ provider: capabilities, records })
  }

  const embeddedCases = [...caseMap.values()]
  const legacyTasks: readonly BenchmarkTask[] = [
    'country',
    'municipality',
    'locality',
    'water_uninhabited'
  ]
  const archive: RunArchive = {
    schemaVersion: '1.0.0-legacy',
    generatedAt,
    scoringProfile: 'historical-2026-12',
    scoringSpecVersion: '1.0.0-legacy',
    evaluatedTasks: legacyTasks,
    suite: {
      id: 'historical-2026-12',
      version: '1.0.0',
      collection: 'adversarial',
      geography: 'global-selected',
      casesSha256: sha256Hex(JSON.stringify(embeddedCases)),
      caseCount: embeddedCases.length,
      tasks: legacyTasks
    },
    providerRuns
  }

  return { archive, embeddedCases, isLegacy: true }
}

function isV2RunArchive(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.schemaVersion === 'string' &&
    raw.schemaVersion.startsWith('2.') &&
    Array.isArray(raw.providerRuns) &&
    isRecord(raw.suite)
  )
}

function parseV2ProviderRuns(
  rawRuns: readonly unknown[]
): ProviderRunArchive[] {
  const runs: ProviderRunArchive[] = []
  const seenProviderIds = new Set<string>()
  for (const item of rawRuns) {
    if (
      !isRecord(item) ||
      !isRecord(item.provider) ||
      !Array.isArray(item.records)
    ) {
      continue
    }
    const prov = item.provider
    const rawProviderId = asString(prov.id)
    if (rawProviderId === null) {
      throw new Error('Archived provider run is missing a valid provider.id')
    }
    const supportedTasks = Array.isArray(prov.supportedTasks)
      ? prov.supportedTasks.filter(isBenchmarkTask)
      : (['country', 'municipality', 'locality', 'water_uninhabited'] as const)
    const capabilities: ProviderCapabilities = {
      id: rawProviderId,
      label: asString(prov.label) ?? rawProviderId,
      kind: parseProviderKind(prov.kind),
      deploymentScale:
        prov.deploymentScale === 'local' ||
        prov.deploymentScale === 'batch_capable'
          ? prov.deploymentScale
          : 'small_sample_only',
      configVersion: asString(prov.configVersion) ?? '2.0.0',
      ...(asString(prov.extractionRuleVersion) !== null
        ? { extractionRuleVersion: asString(prov.extractionRuleVersion) ?? undefined }
        : {}),
      ...(asString(prov.extractionRule) !== null
        ? { extractionRule: asString(prov.extractionRule) ?? undefined }
        : {}),
      ...(prov.renormalized === true ? { renormalized: true } : {}),
      ...(asString(prov.effectiveExtractionRuleVersion) !== null
        ? {
            effectiveExtractionRuleVersion:
              asString(prov.effectiveExtractionRuleVersion) ?? undefined
          }
        : {}),
      ...(asString(prov.effectiveExtractionRule) !== null
        ? {
            effectiveExtractionRule:
              asString(prov.effectiveExtractionRule) ?? undefined
          }
        : {}),
      supportedTasks,
      algorithmNote: asString(prov.algorithmNote) ?? ''
    }
    if (seenProviderIds.has(capabilities.id)) {
      throw new Error(
        `Duplicate provider ID "${capabilities.id}" in run archive; each provider may only appear once per archive`
      )
    }
    seenProviderIds.add(capabilities.id)

    const records: ProviderExecutionRecord[] = []
    const seenCaseIds = new Set<string>()
    for (const recRaw of item.records) {
      if (!isRecord(recRaw) || !isRecord(recRaw.response)) continue
      let caseId: string | null = null
      if (typeof recRaw.caseId === 'string') {
        const trimmed = recRaw.caseId.trim()
        caseId = trimmed === '' ? null : trimmed
      } else if (typeof recRaw.caseId === 'number') {
        if (!Number.isSafeInteger(recRaw.caseId)) {
          throw new Error(
            `Unsafe numeric caseId (${recRaw.caseId}) in archived provider "${capabilities.id}": identifiers outside JavaScript safe integer range must be strings`
          )
        }
        caseId = String(recRaw.caseId)
      }
      if (caseId === null) continue
      if (seenCaseIds.has(caseId)) {
        throw new Error(
          `Duplicate caseId "${caseId}" in archived provider "${capabilities.id}"`
        )
      }
      seenCaseIds.add(caseId)
      records.push({ caseId, response: parseV2Response(recRaw.response) })
    }

    const datasetMeta: Record<string, string | number> | undefined = isRecord(
      item.datasetMeta
    )
      ? Object.fromEntries(
          Object.entries(item.datasetMeta).filter(
            (entry): entry is [string, string | number] =>
              typeof entry[1] === 'string' || typeof entry[1] === 'number'
          )
        )
      : undefined

    runs.push({
      provider: capabilities,
      ...(datasetMeta !== undefined ? { datasetMeta } : {}),
      records
    })
  }
  return runs
}

function withArchivePath(error: unknown, absPath: string): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes(absPath)) {
    return error instanceof Error ? error : new Error(message)
  }
  return new Error(`${message} (${absPath})`)
}

export async function loadRunArchive(archivePath: string): Promise<{
  readonly archive: RunArchive
  readonly embeddedCases?: readonly BenchmarkCase[]
  readonly isLegacy: boolean
}> {
  const absPath = resolve(archivePath)
  try {
    const text = await readFile(absPath, 'utf8')
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Invalid archive JSON in ${absPath}: ${detail}`)
    }
    if (!isRecord(raw)) {
      throw new Error(`Invalid archive JSON: ${absPath}`)
    }

    if (isV2RunArchive(raw)) {
      const suiteRaw = raw.suite
      if (!isRecord(suiteRaw)) {
        throw new Error(`Missing suite metadata in ${absPath}`)
      }
      const providerRunsRaw = raw.providerRuns
      if (!Array.isArray(providerRunsRaw)) {
        throw new Error(`Missing providerRuns array in ${absPath}`)
      }
      const suiteTasks = Array.isArray(suiteRaw.tasks)
        ? suiteRaw.tasks.filter(isBenchmarkTask)
        : (['country', 'municipality', 'locality', 'water_uninhabited'] as const)
      const evaluatedTasks = Array.isArray(raw.evaluatedTasks)
        ? raw.evaluatedTasks.filter(isBenchmarkTask)
        : suiteTasks
      const profileRaw = asString(raw.scoringProfile)
      if (profileRaw === null || !isScoringProfile(profileRaw)) {
        throw new Error(
          `Archive ${absPath} is missing a valid scoringProfile (got "${String(raw.scoringProfile)}")`
        )
      }
      const scoringSpecVersion = asString(raw.scoringSpecVersion)
      if (scoringSpecVersion === null) {
        throw new Error(
          `Archive ${absPath} is missing scoringSpecVersion`
        )
      }

      const archive: RunArchive = {
        schemaVersion: String(raw.schemaVersion),
        generatedAt: asString(raw.generatedAt) ?? new Date(0).toISOString(),
        scoringProfile: profileRaw,
        scoringSpecVersion,
        evaluatedTasks,
        suite: {
          id: asString(suiteRaw.id) ?? 'unknown',
          version: asString(suiteRaw.version) ?? '1.0.0',
          collection:
            suiteRaw.collection === 'representative' ||
            suiteRaw.collection === 'regression'
              ? suiteRaw.collection
              : 'adversarial',
          geography: asString(suiteRaw.geography) ?? 'unknown',
          ...(asString(suiteRaw.manifestSha256) !== null
            ? { manifestSha256: asString(suiteRaw.manifestSha256) ?? undefined }
            : {}),
          casesSha256: asString(suiteRaw.casesSha256) ?? '',
          ...(asString(suiteRaw.referenceConfigSha256) !== null
            ? {
                referenceConfigSha256:
                  asString(suiteRaw.referenceConfigSha256) ?? undefined
              }
            : {}),
          caseCount: asNumber(suiteRaw.caseCount) ?? 0,
          tasks: suiteTasks
        },
        providerRuns: parseV2ProviderRuns(providerRunsRaw)
      }
      return { archive, isLegacy: false }
    }

    if (Array.isArray(raw.providers)) {
      return convertLegacyV1Snapshot(raw)
    }

    throw new Error(
      `Unrecognized archive format in ${absPath} (expected v2 RunArchive or v1 snapshot)`
    )
  } catch (error) {
    throw withArchivePath(error, absPath)
  }
}

export async function replayArchive(options: {
  readonly archivePath: string
  readonly repoRoot: string
  readonly suiteRef?: string
  readonly scoringProfile?: ScoringProfile
  readonly tasks?: readonly BenchmarkTask[]
  readonly renormalizeRaw?: boolean
  readonly allowSuiteMismatch?: boolean
}): Promise<EvaluationReport> {
  const { archive, embeddedCases, isLegacy } = await loadRunArchive(
    options.archivePath
  )

  const suiteRef = options.suiteRef ?? archive.suite.id
  const effectiveProfile: ScoringProfile =
    options.scoringProfile ?? archive.scoringProfile
  const activeTasks = options.tasks ?? archive.evaluatedTasks

  let cases: readonly BenchmarkCase[]
  let loadedSuite: LoadedSuite | undefined
  if (isLegacy) {
    try {
      loadedSuite = await resolveSuite(suiteRef, options.repoRoot)
    } catch {
      loadedSuite = undefined
    }
    if (loadedSuite !== undefined) {
      cases = applyScoringProfile(
        loadedSuite.cases,
        loadedSuite.manifest,
        effectiveProfile
      )
    } else {
      if (effectiveProfile !== 'historical-2026-12') {
        throw new Error(
          `Cannot apply scoring profile "${effectiveProfile}" to legacy archive ${options.archivePath}: failed to resolve suite "${suiteRef}". Pass --suite <path/to/suite.json> to load profile overrides.`
        )
      }
      if (embeddedCases === undefined) {
        throw new Error(
          `Could not resolve suite "${suiteRef}" for legacy archive ${options.archivePath}`
        )
      }
      cases = embeddedCases
    }
  } else {
    try {
      loadedSuite = await resolveSuite(suiteRef, options.repoRoot)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Cannot replay archive ${options.archivePath}: failed to resolve suite "${suiteRef}" (${message}). Pass --suite <path/to/suite.json> to locate the reference suite.`
      )
    }

    if (options.allowSuiteMismatch !== true) {
      if (archive.scoringSpecVersion !== SCORING_SPEC_VERSION) {
        throw new Error(
          `Scoring spec version mismatch for archive ${options.archivePath}: archive recorded ${archive.scoringSpecVersion}, current runner is ${SCORING_SPEC_VERSION}. Pass --allow-suite-mismatch to re-score under the current specification.`
        )
      }
      if (loadedSuite.manifest.version !== archive.suite.version) {
        throw new Error(
          `Suite version mismatch for "${loadedSuite.manifest.id}": archive recorded ${archive.suite.version}, resolved ${loadedSuite.manifest.version}. Pass --allow-suite-mismatch to override.`
        )
      }
      if (archive.suite.casesSha256 === '') {
        throw new Error(
          `Archive ${options.archivePath} is missing suite.casesSha256 and cannot be verified. Pass --allow-suite-mismatch to override.`
        )
      }
      if (loadedSuite.casesSha256 !== archive.suite.casesSha256) {
        throw new Error(
          `Suite cases SHA-256 mismatch for "${loadedSuite.manifest.id}": archive recorded ${archive.suite.casesSha256.slice(0, 12)}, resolved ${loadedSuite.casesSha256.slice(0, 12)}. Pass --allow-suite-mismatch to override.`
        )
      }
      const recordedRefHash = archive.suite.referenceConfigSha256 ?? ''
      if (recordedRefHash === '') {
        throw new Error(
          `Archive ${options.archivePath} is missing suite.referenceConfigSha256 (manifest + overrides + cases digest) and cannot verify profile overrides. Pass --allow-suite-mismatch to override.`
        )
      }
      if (loadedSuite.referenceConfigSha256 !== recordedRefHash) {
        throw new Error(
          `Reference config SHA-256 mismatch for "${loadedSuite.manifest.id}": archive recorded ${recordedRefHash.slice(0, 12)}, resolved ${loadedSuite.referenceConfigSha256.slice(0, 12)} (suite manifest or scoring overrides changed). Pass --allow-suite-mismatch to override.`
        )
      }
      const recordedManifestHash = archive.suite.manifestSha256 ?? ''
      if (recordedManifestHash === '') {
        throw new Error(
          `Archive ${options.archivePath} is missing suite.manifestSha256 and cannot verify manifest provenance. Pass --allow-suite-mismatch to override.`
        )
      }
      if (loadedSuite.manifestSha256 !== recordedManifestHash) {
        throw new Error(
          `Suite manifest SHA-256 mismatch for "${loadedSuite.manifest.id}": archive recorded ${recordedManifestHash.slice(0, 12)}, resolved ${loadedSuite.manifestSha256.slice(0, 12)} (suite manifest or referenceSources changed). Pass --allow-suite-mismatch to override.`
        )
      }
    }

    cases = applyScoringProfile(
      loadedSuite.cases,
      loadedSuite.manifest,
      effectiveProfile
    )
  }

  const caseById = new Map(cases.map((item) => [item.id, item]))
  let providerRuns = archive.providerRuns

  if (options.renormalizeRaw === true) {
    providerRuns = archive.providerRuns.map((run) => {
      let didRenormalize = false
      const records = run.records.map((record) => {
        if (record.response.raw === undefined) return record
        const item = caseById.get(record.caseId)
        const query =
          item !== undefined
            ? { latitude: item.latitude, longitude: item.longitude }
            : undefined
        const renormalized = normalizeRawByProviderId(
          run.provider.id,
          record.response.raw,
          query,
          undefined,
          run.provider.kind
        )
        if (renormalized === null) return record
        didRenormalize = true
        return {
          caseId: record.caseId,
          response: {
            ...renormalized,
            ...(record.response.latencyMs !== undefined
              ? { latencyMs: record.response.latencyMs }
              : {})
          }
        }
      })

      if (!didRenormalize) {
        return run
      }

      const effectiveRule = getProviderExtractionRule(
        run.provider.id,
        run.provider.kind
      )
      return {
        ...run,
        provider: {
          ...run.provider,
          renormalized: true,
          effectiveExtractionRuleVersion: CURRENT_EXTRACTION_RULE_VERSION,
          ...(effectiveRule !== undefined
            ? { effectiveExtractionRule: effectiveRule }
            : {})
        },
        records
      }
    })
  }

  const effectiveSuite: RunArchive['suite'] =
    loadedSuite !== undefined
      ? {
          id: loadedSuite.manifest.id,
          version: loadedSuite.manifest.version,
          collection: loadedSuite.manifest.collection,
          geography: loadedSuite.manifest.geography,
          manifestSha256: loadedSuite.manifestSha256,
          casesSha256: loadedSuite.casesSha256,
          referenceConfigSha256: loadedSuite.referenceConfigSha256,
          caseCount: cases.length,
          tasks: loadedSuite.manifest.tasks
        }
      : archive.suite

  return evaluateRunArchive(
    { ...archive, schemaVersion: SCHEMA_VERSION, suite: effectiveSuite, providerRuns },
    cases,
    activeTasks,
    effectiveProfile
  )
}
