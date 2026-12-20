export const SCHEMA_VERSION = '2.0.0'
export const SCORING_SPEC_VERSION = '2.3.0'

export const BENCHMARK_TASKS = [
  'country',
  'admin_hierarchy',
  'municipality',
  'locality',
  'postal_code',
  'street',
  'address',
  'address_recovery',
  'water_uninhabited'
] as const

export type BenchmarkTask = (typeof BENCHMARK_TASKS)[number]

export const SUITE_COLLECTIONS = [
  'representative',
  'adversarial',
  'regression'
] as const

export type SuiteCollection = (typeof SUITE_COLLECTIONS)[number]

export const RESPONSE_STATUSES = [
  'ok',
  'empty',
  'unavailable',
  'malformed',
  'unsupported'
] as const

export type ResponseStatus = (typeof RESPONSE_STATUSES)[number]

export const TASK_OUTCOMES = [
  'correct',
  'incorrect',
  'abstention',
  'false_positive',
  'unsupported',
  'unavailable',
  'malformed'
] as const

export type TaskOutcome = (typeof TASK_OUTCOMES)[number]

export const CENTROID_TYPES = [
  'building',
  'entrance',
  'parcel',
  'unknown'
] as const

export type CentroidType = (typeof CENTROID_TYPES)[number]

export const SCORING_PROFILES = [
  'authoritative',
  'historical-2026-12',
  'tokyo-ward-sensitivity'
] as const

export type ScoringProfile = (typeof SCORING_PROFILES)[number]

export const HISTORICAL_CATEGORIES = [
  'airport',
  'borough',
  'outer_neighborhood',
  'border_river',
  'adjacent_city',
  'open_water'
] as const

export type CoordinateCategory = (typeof HISTORICAL_CATEGORIES)[number] | string

export type GeoPoint = {
  readonly latitude: number
  readonly longitude: number
}

export type ReferenceProvenance = {
  readonly source: string
  readonly sourceId?: string
  readonly geometryType?: string
  readonly positionalUncertaintyM?: number
}

export type AdminHierarchy = {
  readonly admin1?: string | null
  readonly admin2?: string | null
  readonly admin3?: string | null
  readonly admin4?: string | null
  readonly sublocality?: string | null
}

export type AddressCandidate = {
  readonly houseNumber: string
  readonly street: string
}

export type CaseExpectations = {
  readonly countryCode?: string | null
  readonly municipality?: string | null
  readonly locality?: string | null
  readonly adminHierarchy?: AdminHierarchy
  readonly postalCode?: string | null
  readonly street?: string | null
  readonly houseNumber?: string | null
  /** All valid (houseNumber, street) combinations at this exact reference location. */
  readonly validAddresses?: readonly AddressCandidate[]
  readonly recoveryCountryCode?: string | null
  readonly recoveryMunicipality?: string | null
  readonly recoveryStreet?: string | null
  readonly recoveryHouseNumber?: string | null
  readonly recoveryValidAddresses?: readonly AddressCandidate[]
  readonly isWaterOrUninhabited?: boolean
}

export type BenchmarkCase = {
  readonly id: string
  readonly latitude: number
  readonly longitude: number
  readonly category: CoordinateCategory
  readonly collection: SuiteCollection
  readonly expected: CaseExpectations
  readonly reference?: ReferenceProvenance
  readonly boundaryDistanceM?: number
  readonly boundarySensitive?: boolean
  readonly boundaryPairId?: string
  readonly perturbationDistanceM?: number
  readonly sourcePointId?: string
  readonly centroidType?: CentroidType
  readonly notes: string
}

export type SuiteOverride = {
  readonly municipality?: string | null
  readonly locality?: string | null
  readonly countryCode?: string | null
  readonly referenceSource?: string
  readonly note?: string
}

export type SuiteManifest = {
  readonly id: string
  readonly version: string
  readonly title: string
  readonly description: string
  readonly collection: SuiteCollection
  readonly geography: string
  readonly tasks: readonly BenchmarkTask[]
  readonly defaultScoringProfile: ScoringProfile
  readonly casesFile: string
  readonly casesFormat: 'v2-csv' | 'historical-csv'
  readonly supplementaryFile?: string
  readonly referenceSources: readonly string[]
  readonly profileOverrides?: Readonly<
    Partial<Record<ScoringProfile, Readonly<Record<string, SuiteOverride>>>>
  >
  readonly caveats?: readonly string[]
}

export type LoadedSuite = {
  readonly manifest: SuiteManifest
  readonly manifestPath: string
  readonly manifestSha256: string
  readonly casesPath: string
  readonly casesSha256: string
  readonly referenceConfigSha256: string
  readonly cases: readonly BenchmarkCase[]
}

export type ProviderKind = 'offline' | 'hosted' | 'self_hosted' | 'imported'

export type DeploymentScale = 'local' | 'small_sample_only' | 'batch_capable'

export type ProviderCapabilities = {
  readonly id: string
  readonly label: string
  readonly kind: ProviderKind
  readonly deploymentScale: DeploymentScale
  readonly configVersion: string
  readonly extractionRuleVersion?: string
  readonly extractionRule?: string
  readonly renormalized?: boolean
  readonly effectiveExtractionRuleVersion?: string
  readonly effectiveExtractionRule?: string
  readonly supportedTasks: readonly BenchmarkTask[]
  readonly algorithmNote: string
}

export type NormalizedResponse = {
  readonly status: ResponseStatus
  readonly countryCode: string | null
  readonly municipality: string | null
  readonly locality: string | null
  readonly adminHierarchy?: AdminHierarchy
  readonly postalCode?: string | null
  readonly street?: string | null
  readonly houseNumber?: string | null
  readonly formattedAddress?: string | null
  readonly returnedCoordinate?: GeoPoint
  readonly coordinatesEchoed?: boolean
  readonly displacementM?: number
  readonly distanceKm?: number
  readonly featureType?: string
  readonly providerFeatureId?: string
  readonly note?: string
  readonly error?: string
  readonly latencyMs?: number
  readonly raw?: unknown
}

export type ProviderExecutionRecord = {
  readonly caseId: string
  readonly response: NormalizedResponse
}

export type ProviderRunArchive = {
  readonly provider: ProviderCapabilities
  readonly datasetMeta?: Readonly<Record<string, string | number>>
  readonly records: readonly ProviderExecutionRecord[]
}

export type RunArchive = {
  readonly schemaVersion: string
  readonly generatedAt: string
  readonly scoringProfile: ScoringProfile
  readonly scoringSpecVersion: string
  readonly evaluatedTasks: readonly BenchmarkTask[]
  readonly suite: {
    readonly id: string
    readonly version: string
    readonly collection: SuiteCollection
    readonly geography: string
    readonly manifestSha256?: string
    readonly casesSha256: string
    readonly referenceConfigSha256?: string
    readonly caseCount: number
    readonly tasks: readonly BenchmarkTask[]
  }
  readonly providerRuns: readonly ProviderRunArchive[]
}

export type TaskScoreEntry = {
  readonly caseId: string
  readonly task: BenchmarkTask
  readonly outcome: TaskOutcome
  readonly expectedValue: string | null
  readonly actualValue: string | null
  readonly reason: string | null
  readonly displacementM?: number
  readonly streetMatched?: boolean
  /** True when street matched but house number did not; point-only address references do not establish building-footprint identity. */
  readonly wrongBuilding?: boolean
  readonly ambiguousAddress?: boolean
  readonly hierarchyMismatch?: boolean
  readonly levelResults?: Readonly<Record<'admin1' | 'admin2' | 'admin3', boolean>>
}

export type ConfidenceInterval = {
  readonly lowerPct: number
  readonly upperPct: number
  readonly level: number
}

export type CategoryBreakdown = {
  readonly category: string
  readonly evaluated: number
  readonly correct: number
  readonly incorrect: number
  readonly abstention: number
  readonly falsePositive: number
  readonly unavailable: number
  readonly malformed: number
  readonly accuracyPct: number | null
}

export type AdminLevelBreakdown = {
  readonly level: 'admin1' | 'admin2' | 'admin3'
  readonly evaluated: number
  readonly correct: number
  readonly accuracyPct: number | null
}

export type DistanceBucketBreakdown = {
  readonly bucketLabel: string
  readonly minM: number
  readonly maxM: number | null
  readonly evaluated: number
  readonly correct: number
  readonly abstention: number
  /** Same-street house-number mismatches in this bucket (point-only address references do not establish building-footprint identity). */
  readonly wrongBuilding: number
  readonly accuracyPct: number | null
}

export type ProviderTaskSummary = {
  readonly providerId: string
  readonly providerLabel: string
  readonly providerKind: ProviderKind
  readonly task: BenchmarkTask
  readonly supported: boolean
  readonly totalApplicable: number
  readonly evaluated: number
  readonly correct: number
  readonly incorrect: number
  readonly abstention: number
  readonly falsePositive: number
  readonly unsupported: number
  readonly unavailable: number
  readonly malformed: number
  readonly accuracyPct: number | null
  /** Computed only for representative suites with a documented sampling design. */
  readonly wilsonCi95: ConfidenceInterval | null
  readonly crossBorderErrors: number
  /** Same-street house-number mismatches (point-only address references do not establish building-footprint identity). */
  readonly wrongBuildingCount: number
  readonly ambiguousAddressCount: number
  readonly streetOnlyAbstentionCount: number
  readonly hierarchyMismatchCount: number
  readonly medianDisplacementM: number | null
  readonly byCategory: readonly CategoryBreakdown[]
  readonly byAdminLevel: readonly AdminLevelBreakdown[]
  readonly byBoundaryDistance: readonly DistanceBucketBreakdown[]
  readonly byPerturbationDistance: readonly DistanceBucketBreakdown[]
  readonly entries: readonly TaskScoreEntry[]
}

export type EvaluationReport = {
  readonly schemaVersion: string
  readonly scoringSpecVersion: string
  readonly scoringProfile: ScoringProfile
  readonly evaluatedAt: string
  readonly suite: RunArchive['suite']
  readonly cases: readonly BenchmarkCase[]
  readonly tasks: readonly BenchmarkTask[]
  readonly summaries: readonly ProviderTaskSummary[]
  readonly providerRuns: readonly ProviderRunArchive[]
}
