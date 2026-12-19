import {
  type BenchmarkCase,
  type BenchmarkTask,
  type CategoryBreakdown,
  type ConfidenceInterval,
  type DistanceBucketBreakdown,
  type EvaluationReport,
  type NormalizedResponse,
  type ProviderRunArchive,
  type ProviderTaskSummary,
  type RunArchive,
  SCHEMA_VERSION,
  SCORING_SPEC_VERSION,
  type ScoringProfile,
  type TaskScoreEntry
} from './types.ts'

/**
 * Explicit place-name equivalence groups used in municipality and locality
 * scoring. Keep this list narrow and documented in docs/methodology.md.
 */
export const CITY_EQUIVALENCES: readonly (readonly string[])[] = [
  ['New York City', 'New York', 'City of New York'],
  ['Frankfurt', 'Frankfurt am Main'],
  ['London', 'Greater London']
]

const STREET_ABBREVIATIONS: Readonly<Record<string, string>> = {
  st: 'street',
  str: 'street',
  ave: 'avenue',
  av: 'avenue',
  rd: 'road',
  blvd: 'boulevard',
  dr: 'drive',
  ln: 'lane',
  ct: 'court',
  pl: 'place',
  pkwy: 'parkway',
  sq: 'square',
  ter: 'terrace',
  hwy: 'highway',
  cir: 'circle',
  n: 'north',
  s: 'south',
  e: 'east',
  w: 'west'
}

const DISTANCE_BUCKETS: readonly {
  readonly label: string
  readonly minM: number
  readonly maxM: number | null
}[] = [
  { label: '0-10m', minM: 0, maxM: 10 },
  { label: '10-25m', minM: 10, maxM: 25 },
  { label: '25-50m', minM: 25, maxM: 50 },
  { label: '50-100m', minM: 50, maxM: 100 },
  { label: '100-250m', minM: 100, maxM: 250 },
  { label: '250-1000m', minM: 250, maxM: 1000 },
  { label: '>1000m', minM: 1000, maxM: null }
]

const WILSON_Z_95 = 1.959963984540054

export function normalizePlaceName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizePostalCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]+/g, '').trim()
}

export function normalizeStreetName(value: string): string {
  const cleaned = normalizePlaceName(value)
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') return ''
  return cleaned
    .split(' ')
    .map((token) => STREET_ABBREVIATIONS[token] ?? token)
    .join(' ')
}

export function normalizeHouseNumber(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

const EQUIVALENCE_LOOKUP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const group of CITY_EQUIVALENCES) {
    const canonical = group[0]
    if (canonical === undefined) continue
    const canonicalKey = normalizePlaceName(canonical)
    for (const alias of group) {
      map.set(normalizePlaceName(alias), canonicalKey)
    }
  }
  return map
})()

function canonicalCityKey(name: string): string {
  const normalized = normalizePlaceName(name)
  return EQUIVALENCE_LOOKUP.get(normalized) ?? normalized
}

export function citiesMatch(expected: string, actual: string): boolean {
  return canonicalCityKey(expected) === canonicalCityKey(actual)
}

export function wilsonInterval95(
  correct: number,
  evaluated: number
): ConfidenceInterval | null {
  if (evaluated <= 0) return null
  const z = WILSON_Z_95
  const z2 = z * z
  const p = correct / evaluated
  const denom = 1 + z2 / evaluated
  const center = (p + z2 / (2 * evaluated)) / denom
  const margin =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * evaluated)) / evaluated)) / denom
  return {
    lowerPct: Math.max(0, Math.round((center - margin) * 1000) / 10),
    upperPct: Math.min(100, Math.round((center + margin) * 1000) / 10),
    level: 0.95
  }
}

export function isCaseApplicableToTask(
  item: BenchmarkCase,
  task: BenchmarkTask
): boolean {
  const exp = item.expected
  switch (task) {
    case 'country':
      return exp.countryCode !== undefined && exp.countryCode !== null
    case 'municipality':
      return exp.municipality !== undefined && exp.municipality !== null
    case 'locality':
      return exp.locality !== undefined && exp.locality !== null
    case 'admin_hierarchy':
      return (
        exp.adminHierarchy !== undefined &&
        (Boolean(exp.adminHierarchy.admin1) ||
          Boolean(exp.adminHierarchy.admin2) ||
          Boolean(exp.adminHierarchy.admin3))
      )
    case 'postal_code':
      return exp.postalCode !== undefined && exp.postalCode !== null
    case 'street':
      return exp.street !== undefined && exp.street !== null
    case 'address':
      return (
        exp.street !== undefined &&
        exp.street !== null &&
        exp.houseNumber !== undefined &&
        exp.houseNumber !== null
      )
    case 'water_uninhabited':
      return exp.isWaterOrUninhabited === true
  }
}

function hierarchyContainsName(
  response: NormalizedResponse,
  expected: string
): boolean {
  const candidates = [
    response.municipality,
    response.locality,
    response.adminHierarchy?.admin1,
    response.adminHierarchy?.admin2,
    response.adminHierarchy?.admin3,
    response.adminHierarchy?.sublocality
  ]
  return candidates.some(
    (candidate) =>
      candidate !== undefined &&
      candidate !== null &&
      citiesMatch(expected, candidate)
  )
}

export function scoreCaseForTask(
  item: BenchmarkCase,
  response: NormalizedResponse,
  task: BenchmarkTask,
  supported: boolean
): TaskScoreEntry {
  if (!supported || response.status === 'unsupported') {
    return {
      caseId: item.id,
      task,
      outcome: 'unsupported',
      expectedValue: expectedDisplayValue(item, task),
      actualValue: null,
      reason: 'Provider does not declare support for this task'
    }
  }

  if (response.status === 'unavailable') {
    return {
      caseId: item.id,
      task,
      outcome: 'unavailable',
      expectedValue: expectedDisplayValue(item, task),
      actualValue: null,
      reason: response.error ?? 'Provider unavailable'
    }
  }

  if (response.status === 'malformed') {
    return {
      caseId: item.id,
      task,
      outcome: 'malformed',
      expectedValue: expectedDisplayValue(item, task),
      actualValue: null,
      reason: response.error ?? 'Malformed provider response'
    }
  }

  const exp = item.expected
  const displacement =
    response.displacementM !== undefined
      ? { displacementM: response.displacementM }
      : {}

  switch (task) {
    case 'water_uninhabited': {
      const actualCity = response.municipality ?? response.locality
      const actualCountry = response.countryCode
      if (
        response.status === 'empty' ||
        (actualCity === null && actualCountry === null)
      ) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: null,
          actualValue: null,
          reason: null
        }
      }
      const actualStr =
        actualCity !== null && actualCountry !== null
          ? `${actualCity} (${actualCountry})`
          : (actualCity ?? actualCountry)
      return {
        caseId: item.id,
        task,
        outcome: 'false_positive',
        expectedValue: null,
        actualValue: actualStr,
        reason: `Expected empty open-water/uninhabited result, got ${actualStr ?? 'non-empty'}`,
        ...displacement
      }
    }

    case 'country': {
      const expected = exp.countryCode?.toUpperCase() ?? null
      const actual = response.countryCode?.toUpperCase() ?? null
      if (actual === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: null,
          reason: `Abstained (missing country; expected ${expected ?? 'null'})`
        }
      }
      if (expected !== null && actual === expected) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: expected,
          actualValue: actual,
          reason: null,
          ...displacement
        }
      }
      return {
        caseId: item.id,
        task,
        outcome: 'incorrect',
        expectedValue: expected,
        actualValue: actual,
        reason: `Cross-border mismatch: expected ${expected ?? 'null'}, got ${actual}`,
        ...displacement
      }
    }

    case 'municipality': {
      const expected = exp.municipality ?? null
      const expectedCountry = exp.countryCode?.toUpperCase() ?? null
      const actual = response.municipality
      const actualCountry = response.countryCode?.toUpperCase() ?? null

      if (actual === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: null,
          reason: `Missing municipality: expected ${expected ?? 'null'}, got null`
        }
      }
      if (
        expectedCountry !== null &&
        actualCountry !== null &&
        actualCountry !== expectedCountry
      ) {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: `${expected ?? ''} (${expectedCountry})`.trim(),
          actualValue: `${actual} (${actualCountry})`,
          reason: `Wrong country: expected ${expectedCountry}, got ${actualCountry}`,
          ...displacement
        }
      }
      if (expected !== null && citiesMatch(expected, actual)) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: expected,
          actualValue: actual,
          reason: null,
          ...displacement
        }
      }
      const hierarchyMismatch =
        expected !== null && hierarchyContainsName(response, expected)
      return {
        caseId: item.id,
        task,
        outcome: 'incorrect',
        expectedValue: expected,
        actualValue: actual,
        reason: `Expected municipality ${expected ?? 'null'}, got ${actual}`,
        ...(hierarchyMismatch ? { hierarchyMismatch: true } : {}),
        ...displacement
      }
    }

    case 'locality': {
      const expected = exp.locality ?? null
      const expectedCountry = exp.countryCode?.toUpperCase() ?? null
      const actual = response.locality ?? response.municipality
      const actualCountry = response.countryCode?.toUpperCase() ?? null

      if (actual === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: null,
          reason: `Missing locality: expected ${expected ?? 'null'}, got null`
        }
      }
      if (
        expectedCountry !== null &&
        actualCountry !== null &&
        actualCountry !== expectedCountry
      ) {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: `${expected ?? ''} (${expectedCountry})`.trim(),
          actualValue: `${actual} (${actualCountry})`,
          reason: `Wrong country: expected ${expectedCountry}, got ${actualCountry}`,
          ...displacement
        }
      }
      if (expected !== null && citiesMatch(expected, actual)) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: expected,
          actualValue: actual,
          reason: null,
          ...displacement
        }
      }
      const hierarchyMismatch =
        expected !== null && hierarchyContainsName(response, expected)
      return {
        caseId: item.id,
        task,
        outcome: 'incorrect',
        expectedValue: expected,
        actualValue: actual,
        reason: `Expected locality ${expected ?? 'null'}, got ${actual}`,
        ...(hierarchyMismatch ? { hierarchyMismatch: true } : {}),
        ...displacement
      }
    }

    case 'admin_hierarchy': {
      const expectedLevels: Array<[string, string]> = []
      if (exp.adminHierarchy?.admin1) {
        expectedLevels.push(['admin1', exp.adminHierarchy.admin1])
      }
      if (exp.adminHierarchy?.admin2) {
        expectedLevels.push(['admin2', exp.adminHierarchy.admin2])
      }
      if (exp.adminHierarchy?.admin3) {
        expectedLevels.push(['admin3', exp.adminHierarchy.admin3])
      }

      const actualMap: Record<string, string | null | undefined> = {
        admin1: response.adminHierarchy?.admin1,
        admin2: response.adminHierarchy?.admin2,
        admin3: response.adminHierarchy?.admin3
      }
      const actualPairs = expectedLevels.map(
        ([k]) => `${k}=${actualMap[k] ?? 'null'}`
      )
      const expectedPairs = expectedLevels.map(([k, v]) => `${k}=${v}`)
      const anyReturned = expectedLevels.some(
        ([k]) => actualMap[k] !== undefined && actualMap[k] !== null
      )
      if (!anyReturned) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expectedPairs.join(', '),
          actualValue: null,
          reason: 'Provider returned no administrative hierarchy fields'
        }
      }

      const mismatches: string[] = []
      for (const [level, expectedVal] of expectedLevels) {
        const actualVal = actualMap[level]
        if (
          actualVal === undefined ||
          actualVal === null ||
          !citiesMatch(expectedVal, actualVal)
        ) {
          mismatches.push(
            `${level}: expected ${expectedVal}, got ${actualVal ?? 'null'}`
          )
        }
      }

      return {
        caseId: item.id,
        task,
        outcome: mismatches.length === 0 ? 'correct' : 'incorrect',
        expectedValue: expectedPairs.join(', '),
        actualValue: actualPairs.join(', '),
        reason: mismatches.length === 0 ? null : mismatches.join('; '),
        ...displacement
      }
    }

    case 'postal_code': {
      const expected = exp.postalCode ?? null
      const actual = response.postalCode ?? null
      if (actual === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: null,
          reason: `Missing postal code: expected ${expected ?? 'null'}`
        }
      }
      const matched =
        expected !== null &&
        normalizePostalCode(expected) === normalizePostalCode(actual)
      return {
        caseId: item.id,
        task,
        outcome: matched ? 'correct' : 'incorrect',
        expectedValue: expected,
        actualValue: actual,
        reason: matched
          ? null
          : `Expected postal code ${expected ?? 'null'}, got ${actual}`,
        ...displacement
      }
    }

    case 'street': {
      const expected = exp.street ?? null
      const actual = response.street ?? null
      if (actual === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: null,
          reason: `Missing street: expected ${expected ?? 'null'}`
        }
      }
      const matched =
        expected !== null &&
        normalizeStreetName(expected) === normalizeStreetName(actual)
      return {
        caseId: item.id,
        task,
        outcome: matched ? 'correct' : 'incorrect',
        expectedValue: expected,
        actualValue: actual,
        reason: matched
          ? null
          : `Expected street ${expected ?? 'null'}, got ${actual}`,
        streetMatched: matched,
        ...displacement
      }
    }

    case 'address': {
      const expectedStreet = exp.street ?? ''
      const expectedHouse = exp.houseNumber ?? ''
      const expectedLabel = `${expectedHouse} ${expectedStreet}`.trim()
      const actualStreet = response.street ?? null
      const actualHouse = response.houseNumber ?? null

      if (actualStreet === null && actualHouse === null) {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expectedLabel,
          actualValue: null,
          reason: `Missing address: expected ${expectedLabel}`
        }
      }

      const actualLabel = [actualHouse, actualStreet].filter(Boolean).join(' ')
      const streetMatched =
        actualStreet !== null &&
        normalizeStreetName(expectedStreet) === normalizeStreetName(actualStreet)
      const houseMatched =
        actualHouse !== null &&
        normalizeHouseNumber(expectedHouse) === normalizeHouseNumber(actualHouse)

      if (streetMatched && houseMatched) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: expectedLabel,
          actualValue: actualLabel,
          reason: null,
          streetMatched: true,
          ...displacement
        }
      }

      if (streetMatched && !houseMatched) {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: expectedLabel,
          actualValue: actualLabel,
          reason: `Correct street (${expectedStreet}), wrong building: expected ${expectedHouse}, got ${actualHouse ?? 'null'}`,
          streetMatched: true,
          ...displacement
        }
      }

      return {
        caseId: item.id,
        task,
        outcome: 'incorrect',
        expectedValue: expectedLabel,
        actualValue: actualLabel,
        reason: `Expected address ${expectedLabel}, got ${actualLabel}`,
        streetMatched: false,
        ...displacement
      }
    }
  }
}

function expectedDisplayValue(
  item: BenchmarkCase,
  task: BenchmarkTask
): string | null {
  const exp = item.expected
  switch (task) {
    case 'country':
      return exp.countryCode ?? null
    case 'municipality':
      return exp.municipality ?? null
    case 'locality':
      return exp.locality ?? null
    case 'admin_hierarchy':
      return [
        exp.adminHierarchy?.admin1,
        exp.adminHierarchy?.admin2,
        exp.adminHierarchy?.admin3
      ]
        .filter(Boolean)
        .join(' / ') || null
    case 'postal_code':
      return exp.postalCode ?? null
    case 'street':
      return exp.street ?? null
    case 'address':
      return [exp.houseNumber, exp.street].filter(Boolean).join(' ') || null
    case 'water_uninhabited':
      return null
  }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const midVal = sorted[mid]
  const prevVal = sorted[mid - 1]
  if (midVal === undefined) return null
  if (sorted.length % 2 === 1) return Math.round(midVal * 10) / 10
  return prevVal !== undefined
    ? Math.round(((prevVal + midVal) / 2) * 10) / 10
    : Math.round(midVal * 10) / 10
}

function buildDistanceBuckets(
  items: readonly {
    readonly distanceM: number
    readonly entry: TaskScoreEntry
  }[]
): DistanceBucketBreakdown[] {
  if (items.length === 0) return []
  const buckets: DistanceBucketBreakdown[] = []

  for (const spec of DISTANCE_BUCKETS) {
    const subset = items.filter(({ distanceM }) => {
      const aboveMin = spec.minM === 0 ? distanceM >= 0 : distanceM > spec.minM
      const belowMax = spec.maxM === null ? true : distanceM <= spec.maxM
      return aboveMin && belowMax
    })
    if (subset.length === 0) continue
    let evaluated = 0
    let correct = 0
    let abstention = 0
    let wrongBuilding = 0
    for (const { entry } of subset) {
      if (
        entry.outcome === 'correct' ||
        entry.outcome === 'incorrect' ||
        entry.outcome === 'abstention' ||
        entry.outcome === 'false_positive'
      ) {
        evaluated++
      }
      if (entry.outcome === 'correct') correct++
      if (entry.outcome === 'abstention') abstention++
      if (entry.outcome === 'incorrect' && entry.streetMatched === true) {
        wrongBuilding++
      }
    }
    buckets.push({
      bucketLabel: spec.label,
      minM: spec.minM,
      maxM: spec.maxM,
      evaluated,
      correct,
      abstention,
      wrongBuilding,
      accuracyPct:
        evaluated === 0 ? null : Math.round((correct / evaluated) * 1000) / 10
    })
  }

  return buckets
}

export function summarizeProviderForTask(
  run: ProviderRunArchive,
  cases: readonly BenchmarkCase[],
  task: BenchmarkTask
): ProviderTaskSummary {
  const supported = run.provider.supportedTasks.includes(task)
  const applicableCases = cases.filter((item) => isCaseApplicableToTask(item, task))
  const responseByCaseId = new Map(
    run.records.map((record) => [record.caseId, record.response])
  )

  const entries: TaskScoreEntry[] = []
  const caseById = new Map(applicableCases.map((item) => [item.id, item]))

  for (const item of applicableCases) {
    const response: NormalizedResponse = responseByCaseId.get(item.id) ?? {
      status: 'unavailable',
      countryCode: null,
      municipality: null,
      locality: null,
      error: 'Missing execution record for case'
    }
    entries.push(scoreCaseForTask(item, response, task, supported))
  }

  let correct = 0
  let incorrect = 0
  let abstention = 0
  let falsePositive = 0
  let unsupported = 0
  let unavailable = 0
  let malformed = 0
  let crossBorderErrors = 0
  let wrongBuildingCount = 0
  let hierarchyMismatchCount = 0
  const displacements: number[] = []

  for (const entry of entries) {
    switch (entry.outcome) {
      case 'correct':
        correct++
        break
      case 'incorrect':
        incorrect++
        if (task === 'country') crossBorderErrors++
        if (task === 'address' && entry.streetMatched === true) {
          wrongBuildingCount++
        }
        if (entry.hierarchyMismatch === true) hierarchyMismatchCount++
        break
      case 'abstention':
        abstention++
        break
      case 'false_positive':
        falsePositive++
        break
      case 'unsupported':
        unsupported++
        break
      case 'unavailable':
        unavailable++
        break
      case 'malformed':
        malformed++
        break
    }
    if (entry.displacementM !== undefined) {
      displacements.push(entry.displacementM)
    }
  }

  const evaluated = correct + incorrect + abstention + falsePositive
  const accuracyPct =
    evaluated === 0 ? null : Math.round((correct / evaluated) * 1000) / 10

  const categoryOrder = [...new Set(applicableCases.map((item) => item.category))]
  const byCategory: CategoryBreakdown[] = categoryOrder.map((category) => {
    const catEntries = entries.filter(
      (entry) => caseById.get(entry.caseId)?.category === category
    )
    const cCorrect = catEntries.filter((e) => e.outcome === 'correct').length
    const cIncorrect = catEntries.filter((e) => e.outcome === 'incorrect').length
    const cAbstention = catEntries.filter((e) => e.outcome === 'abstention').length
    const cFalsePos = catEntries.filter((e) => e.outcome === 'false_positive').length
    const cUnavail = catEntries.filter((e) => e.outcome === 'unavailable').length
    const cMalformed = catEntries.filter((e) => e.outcome === 'malformed').length
    const cEval = cCorrect + cIncorrect + cAbstention + cFalsePos
    return {
      category,
      evaluated: cEval,
      correct: cCorrect,
      incorrect: cIncorrect,
      abstention: cAbstention,
      falsePositive: cFalsePos,
      unavailable: cUnavail,
      malformed: cMalformed,
      accuracyPct:
        cEval === 0 ? null : Math.round((cCorrect / cEval) * 1000) / 10
    }
  })

  const boundaryItems = entries
    .map((entry) => {
      const dist = caseById.get(entry.caseId)?.boundaryDistanceM
      return dist !== undefined ? { distanceM: dist, entry } : null
    })
    .filter((item): item is { distanceM: number; entry: TaskScoreEntry } => item !== null)

  const perturbationItems = entries
    .map((entry) => {
      const dist = caseById.get(entry.caseId)?.perturbationDistanceM
      return dist !== undefined ? { distanceM: dist, entry } : null
    })
    .filter((item): item is { distanceM: number; entry: TaskScoreEntry } => item !== null)

  return {
    providerId: run.provider.id,
    providerLabel: run.provider.label,
    providerKind: run.provider.kind,
    task,
    supported,
    totalApplicable: applicableCases.length,
    evaluated,
    correct,
    incorrect,
    abstention,
    falsePositive,
    unsupported,
    unavailable,
    malformed,
    accuracyPct,
    wilsonCi95: wilsonInterval95(correct, evaluated),
    crossBorderErrors,
    wrongBuildingCount,
    hierarchyMismatchCount,
    medianDisplacementM: median(displacements),
    byCategory,
    byBoundaryDistance: buildDistanceBuckets(boundaryItems),
    byPerturbationDistance: buildDistanceBuckets(perturbationItems),
    entries
  }
}

export function evaluateRunArchive(
  archive: RunArchive,
  cases: readonly BenchmarkCase[],
  tasks: readonly BenchmarkTask[],
  scoringProfile: ScoringProfile
): EvaluationReport {
  const activeTasks = tasks.filter((task) =>
    cases.some((item) => isCaseApplicableToTask(item, task))
  )

  const summaries: ProviderTaskSummary[] = []
  for (const task of activeTasks) {
    for (const run of archive.providerRuns) {
      summaries.push(summarizeProviderForTask(run, cases, task))
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    scoringSpecVersion: SCORING_SPEC_VERSION,
    scoringProfile,
    evaluatedAt: new Date().toISOString(),
    suite: archive.suite,
    cases,
    tasks: activeTasks,
    summaries,
    providerRuns: archive.providerRuns
  }
}
