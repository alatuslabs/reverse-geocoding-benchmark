import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { normalizeRawByProviderId } from './normalize.ts'
import { evaluateRunArchive } from './scoring.ts'
import {
  applyScoringProfile,
  isScoringProfile,
  resolveSuite,
  sha256Hex
} from './suites.ts'
import {
  BENCHMARK_TASKS,
  type BenchmarkCase,
  type BenchmarkTask,
  type EvaluationReport,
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

  for (const provRaw of providersRaw) {
    if (!isRecord(provRaw)) continue
    const id = asString(provRaw.id) ?? 'unknown'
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
  for (const item of rawRuns) {
    if (
      !isRecord(item) ||
      !isRecord(item.provider) ||
      !Array.isArray(item.records)
    ) {
      continue
    }
    const prov = item.provider
    const supportedTasks = Array.isArray(prov.supportedTasks)
      ? prov.supportedTasks.filter(isBenchmarkTask)
      : (['country', 'municipality', 'locality', 'water_uninhabited'] as const)
    const capabilities: ProviderCapabilities = {
      id: asString(prov.id) ?? 'unknown',
      label: asString(prov.label) ?? asString(prov.id) ?? 'unknown',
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
      supportedTasks,
      algorithmNote: asString(prov.algorithmNote) ?? ''
    }

    const records: ProviderExecutionRecord[] = []
    for (const recRaw of item.records) {
      if (!isRecord(recRaw) || !isRecord(recRaw.response)) continue
      const caseId = asString(recRaw.caseId)
      if (caseId === null) continue
      const r = recRaw.response
      const status: ResponseStatus = isResponseStatus(r.status)
        ? r.status
        : 'malformed'
      const countryCode = asString(r.countryCode)?.toUpperCase() ?? null
      const municipality = asString(r.municipality)
      const locality = asString(r.locality)
      const postalCode = asString(r.postalCode)
      const street = asString(r.street)
      const houseNumber = asString(r.houseNumber)
      const formattedAddress = asString(r.formattedAddress)
      const adminRaw = isRecord(r.adminHierarchy) ? r.adminHierarchy : undefined
      const admin1 = adminRaw !== undefined ? asString(adminRaw.admin1) : null
      const admin2 = adminRaw !== undefined ? asString(adminRaw.admin2) : null
      const admin3 = adminRaw !== undefined ? asString(adminRaw.admin3) : null
      const admin4 = adminRaw !== undefined ? asString(adminRaw.admin4) : null
      const sublocality =
        adminRaw !== undefined ? asString(adminRaw.sublocality) : null
      const hasAdmin =
        admin1 !== null ||
        admin2 !== null ||
        admin3 !== null ||
        admin4 !== null ||
        sublocality !== null
      const coordRaw = isRecord(r.returnedCoordinate)
        ? r.returnedCoordinate
        : undefined
      const retLat =
        coordRaw !== undefined ? asNumber(coordRaw.latitude) : undefined
      const retLon =
        coordRaw !== undefined ? asNumber(coordRaw.longitude) : undefined
      const displacementM = asNumber(r.displacementM)
      const distanceKm = asNumber(r.distanceKm)
      const featureType = asString(r.featureType)
      const providerFeatureId = asString(r.providerFeatureId)
      const note = asString(r.note)
      const error = asString(r.error)
      const latencyMs = asNumber(r.latencyMs)

      const hasContradictoryEmptyPayload =
        status === 'empty' &&
        (countryCode !== null ||
          municipality !== null ||
          locality !== null ||
          hasAdmin ||
          postalCode !== null ||
          street !== null ||
          houseNumber !== null ||
          formattedAddress !== null ||
          retLat !== undefined ||
          retLon !== undefined ||
          coordRaw !== undefined ||
          displacementM !== undefined ||
          distanceKm !== undefined ||
          featureType !== null ||
          providerFeatureId !== null)

      const response: NormalizedResponse = hasContradictoryEmptyPayload
        ? {
            status: 'malformed',
            countryCode: null,
            municipality: null,
            locality: null,
            error:
              'Archived record declared status "empty" alongside geographic, coordinate, or feature metadata',
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(r.raw !== undefined ? { raw: r.raw } : {})
          }
        : {
            status,
            countryCode,
            municipality,
            locality,
            ...(hasAdmin
              ? {
                  adminHierarchy: {
                    ...(admin1 !== null ? { admin1 } : {}),
                    ...(admin2 !== null ? { admin2 } : {}),
                    ...(admin3 !== null ? { admin3 } : {}),
                    ...(admin4 !== null ? { admin4 } : {}),
                    ...(sublocality !== null ? { sublocality } : {})
                  }
                }
              : {}),
            ...(postalCode !== null ? { postalCode } : {}),
            ...(street !== null ? { street } : {}),
            ...(houseNumber !== null ? { houseNumber } : {}),
            ...(formattedAddress !== null ? { formattedAddress } : {}),
            ...(retLat !== undefined && retLon !== undefined
              ? { returnedCoordinate: { latitude: retLat, longitude: retLon } }
              : {}),
            ...(r.coordinatesEchoed === true ? { coordinatesEchoed: true } : {}),
            ...(displacementM !== undefined ? { displacementM } : {}),
            ...(distanceKm !== undefined ? { distanceKm } : {}),
            ...(featureType !== null ? { featureType } : {}),
            ...(providerFeatureId !== null ? { providerFeatureId } : {}),
            ...(note !== null ? { note } : {}),
            ...(error !== null ? { error } : {}),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(r.raw !== undefined ? { raw: r.raw } : {})
          }
      records.push({ caseId, response })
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

export async function loadRunArchive(archivePath: string): Promise<{
  readonly archive: RunArchive
  readonly embeddedCases?: readonly BenchmarkCase[]
  readonly isLegacy: boolean
}> {
  const absPath = resolve(archivePath)
  const raw: unknown = JSON.parse(await readFile(absPath, 'utf8'))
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
    providerRuns = archive.providerRuns.map((run) => ({
      ...run,
      records: run.records.map((record) => {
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
    }))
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
