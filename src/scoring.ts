import {
  type AddressCandidate,
  type AdminLevelBreakdown,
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
  type SuiteCollection,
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
  { label: '0m', minM: 0, maxM: 0 },
  { label: '>0-10m', minM: 0, maxM: 10 },
  { label: '10-25m', minM: 10, maxM: 25 },
  { label: '25-50m', minM: 25, maxM: 50 },
  { label: '50-100m', minM: 50, maxM: 100 },
  { label: '100-250m', minM: 100, maxM: 250 },
  { label: '250-1000m', minM: 250, maxM: 1000 },
  { label: '>1000m', minM: 1000, maxM: null }
]

const WILSON_Z_95 = 1.959963984540054
const ADMIN_LEVEL_KEYS = ['admin1', 'admin2', 'admin3'] as const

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
      return (
        (exp.street !== undefined && exp.street !== null) ||
        (exp.validAddresses !== undefined && exp.validAddresses.length > 0)
      )
    case 'address':
      return (
        (exp.validAddresses !== undefined && exp.validAddresses.length > 0) ||
        (exp.street !== undefined &&
          exp.street !== null &&
          exp.houseNumber !== undefined &&
          exp.houseNumber !== null)
      )
    case 'address_recovery':
      return (
        (exp.recoveryValidAddresses !== undefined &&
          exp.recoveryValidAddresses.length > 0) ||
        (exp.recoveryStreet !== undefined &&
          exp.recoveryStreet !== null &&
          exp.recoveryHouseNumber !== undefined &&
          exp.recoveryHouseNumber !== null)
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

function hasAnyGeographicField(response: NormalizedResponse): boolean {
  const admin = response.adminHierarchy
  const hasAdmin =
    admin !== undefined &&
    Boolean(
      admin.admin1 ||
        admin.admin2 ||
        admin.admin3 ||
        admin.admin4 ||
        admin.sublocality
    )
  return (
    response.countryCode !== null ||
    response.municipality !== null ||
    response.locality !== null ||
    Boolean(response.postalCode) ||
    Boolean(response.street) ||
    Boolean(response.houseNumber) ||
    Boolean(response.formattedAddress) ||
    hasAdmin
  )
}

function describeReturnedGeo(response: NormalizedResponse): string {
  const parts = [
    response.houseNumber && response.street
      ? `${response.houseNumber} ${response.street}`
      : response.street,
    response.municipality ?? response.locality,
    response.postalCode,
    response.countryCode
  ].filter(Boolean)
  if (parts.length > 0) return parts.join(', ')
  if (response.formattedAddress) return response.formattedAddress
  if (response.adminHierarchy?.admin1) return response.adminHierarchy.admin1
  return 'non-empty'
}

type JurisdictionCheckResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'mismatch'; readonly reason: string }
  | { readonly kind: 'missing'; readonly reason: string }

function checkJurisdiction(
  expectedCountry: string | null | undefined,
  expectedMunicipality: string | null | undefined,
  response: NormalizedResponse
): JurisdictionCheckResult {
  const expCountry = expectedCountry?.toUpperCase() ?? null
  const actCountry = response.countryCode?.toUpperCase() ?? null
  if (expCountry !== null) {
    if (actCountry === null) {
      return {
        kind: 'missing',
        reason: `Missing country code required to verify jurisdiction (expected ${expCountry})`
      }
    }
    if (actCountry !== expCountry) {
      return {
        kind: 'mismatch',
        reason: `Wrong country: expected ${expCountry}, got ${actCountry}`
      }
    }
  }
  const expMuni = expectedMunicipality ?? null
  const actMuni = response.municipality
  if (expMuni !== null) {
    if (actMuni === null) {
      return {
        kind: 'missing',
        reason: `Missing municipality required to verify jurisdiction (expected ${expMuni})`
      }
    }
    if (!citiesMatch(expMuni, actMuni)) {
      return {
        kind: 'mismatch',
        reason: `Wrong municipality: expected ${expMuni}, got ${actMuni}`
      }
    }
  }
  return { kind: 'ok' }
}

function resolveValidAddresses(
  explicit: readonly AddressCandidate[] | undefined,
  fallbackHouse: string | null | undefined,
  fallbackStreet: string | null | undefined
): readonly AddressCandidate[] {
  if (explicit !== undefined && explicit.length > 0) {
    return explicit
  }
  if (fallbackHouse && fallbackStreet) {
    const houses = fallbackHouse
      .split('|')
      .map((h) => h.trim())
      .filter((h) => h !== '')
    if (houses.length > 0) {
      return houses.map((houseNumber) => ({ houseNumber, street: fallbackStreet }))
    }
  }
  return []
}

function formatValidAddressSet(candidates: readonly AddressCandidate[]): string {
  if (candidates.length === 0) return ''
  const byStreet = new Map<string, string[]>()
  for (const cand of candidates) {
    const list = byStreet.get(cand.street) ?? []
    list.push(cand.houseNumber)
    byStreet.set(cand.street, list)
  }
  return [...byStreet.entries()]
    .map(([street, houses]) => `${houses.join('/')} ${street}`)
    .join(' | ')
}

type HouseMatchEvaluation =
  | { readonly kind: 'exact' }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | { readonly kind: 'wrong_building' }

function evaluateHouseNumberMatch(
  actualHouse: string,
  validHouseNumbers: readonly string[]
): HouseMatchEvaluation {
  const validSet = new Set(validHouseNumbers.map(normalizeHouseNumber))
  const normalizedActual = normalizeHouseNumber(actualHouse)
  if (validSet.has(normalizedActual)) {
    return { kind: 'exact' }
  }

  // Handle multi-number strings returned by OSM/geocoders such as "23;25", "23, 25", or "23/25".
  const discreteTokens = actualHouse
    .split(/[;,/&]+/)
    .map(normalizeHouseNumber)
    .filter((token) => token !== '')
  if (discreteTokens.length > 1) {
    const matched = discreteTokens.filter((token) => validSet.has(token))
    if (matched.length === discreteTokens.length) {
      return { kind: 'exact' }
    }
    if (matched.length > 0) {
      return {
        kind: 'ambiguous',
        reason: `Ambiguous multi-number address: got "${actualHouse}" (matches ${matched.join(', ')} but includes unlisted numbers; expected ${validHouseNumbers.join(' / ')})`
      }
    }
    return { kind: 'wrong_building' }
  }

  // Handle numeric ranges such as "21-25" that span one or more valid house numbers.
  const rangeMatch = /^(\d+)-(\d+)$/.exec(normalizedActual)
  if (rangeMatch !== null) {
    const start = Number(rangeMatch[1])
    const end = Number(rangeMatch[2])
    if (Number.isInteger(start) && Number.isInteger(end) && start < end && end - start <= 20) {
      const validInts = validHouseNumbers
        .map((h) => (/^\d+$/.test(normalizeHouseNumber(h)) ? Number(normalizeHouseNumber(h)) : null))
        .filter((n): n is number => n !== null)
      const inRange = validInts.filter((n) => n >= start && n <= end)
      if (inRange.length > 0) {
        return {
          kind: 'ambiguous',
          reason: `Ambiguous house-number range: got "${actualHouse}" spanning valid number(s) ${inRange.join(', ')} (expected ${validHouseNumbers.join(' / ')})`
        }
      }
    }
  }

  return { kind: 'wrong_building' }
}

function scoreAddressMatch(options: {
  readonly caseId: string
  readonly task: 'address' | 'address_recovery'
  readonly validAddresses: readonly AddressCandidate[]
  readonly expectedMunicipality?: string | null
  readonly expectedCountry?: string | null
  readonly response: NormalizedResponse
}): TaskScoreEntry {
  const {
    caseId,
    task,
    validAddresses,
    expectedMunicipality,
    expectedCountry,
    response
  } = options
  const expectedLabel = formatValidAddressSet(validAddresses)
  const actualStreet = response.street ?? null
  const actualHouse = response.houseNumber ?? null
  const displacement =
    response.coordinatesEchoed !== true && response.displacementM !== undefined
      ? { displacementM: response.displacementM }
      : {}

  if (actualStreet === null && actualHouse === null) {
    return {
      caseId,
      task,
      outcome: 'abstention',
      expectedValue: expectedLabel,
      actualValue: null,
      reason: `Missing address: expected ${expectedLabel}`
    }
  }

  const actualLabel = [actualHouse, actualStreet].filter(Boolean).join(' ')
  const jurisdiction = checkJurisdiction(
    expectedCountry,
    expectedMunicipality,
    response
  )
  if (jurisdiction.kind === 'missing') {
    return {
      caseId,
      task,
      outcome: 'abstention',
      expectedValue: expectedLabel,
      actualValue: describeReturnedGeo(response),
      reason: jurisdiction.reason,
      streetMatched: false,
      wrongBuilding: false,
      ambiguousAddress: false,
      ...displacement
    }
  }
  if (jurisdiction.kind === 'mismatch') {
    return {
      caseId,
      task,
      outcome: 'incorrect',
      expectedValue: expectedLabel,
      actualValue: describeReturnedGeo(response),
      reason: jurisdiction.reason,
      streetMatched: false,
      wrongBuilding: false,
      ambiguousAddress: false,
      ...displacement
    }
  }

  const matchingStreetCandidates =
    actualStreet === null
      ? []
      : validAddresses.filter(
          (cand) =>
            normalizeStreetName(cand.street) === normalizeStreetName(actualStreet)
        )
  const streetMatched = matchingStreetCandidates.length > 0

  if (streetMatched && actualHouse === null) {
    const matchedStreetName = matchingStreetCandidates[0]?.street ?? actualStreet ?? ''
    return {
      caseId,
      task,
      outcome: 'abstention',
      expectedValue: expectedLabel,
      actualValue: actualLabel,
      reason: `Street matched (${matchedStreetName}), but house number was omitted`,
      streetMatched: true,
      wrongBuilding: false,
      ambiguousAddress: false,
      ...displacement
    }
  }

  if (streetMatched && actualHouse !== null) {
    const validHouses = matchingStreetCandidates.map((c) => c.houseNumber)
    const evalResult = evaluateHouseNumberMatch(actualHouse, validHouses)
    if (evalResult.kind === 'exact') {
      return {
        caseId,
        task,
        outcome: 'correct',
        expectedValue: expectedLabel,
        actualValue: actualLabel,
        reason: null,
        streetMatched: true,
        wrongBuilding: false,
        ambiguousAddress: false,
        ...displacement
      }
    }
    if (evalResult.kind === 'ambiguous') {
      return {
        caseId,
        task,
        outcome: 'incorrect',
        expectedValue: expectedLabel,
        actualValue: actualLabel,
        reason: evalResult.reason,
        streetMatched: true,
        wrongBuilding: false,
        ambiguousAddress: true,
        ...displacement
      }
    }
    const matchedStreetName = matchingStreetCandidates[0]?.street ?? actualStreet ?? ''
    return {
      caseId,
      task,
      outcome: 'incorrect',
      expectedValue: expectedLabel,
      actualValue: actualLabel,
      reason: `Correct street (${matchedStreetName}), house-number mismatch: expected ${validHouses.join(' / ')}, got ${actualHouse}`,
      streetMatched: true,
      wrongBuilding: true,
      ambiguousAddress: false,
      ...displacement
    }
  }

  return {
    caseId,
    task,
    outcome: 'incorrect',
    expectedValue: expectedLabel,
    actualValue: actualLabel,
    reason: `Expected address ${expectedLabel}, got ${actualLabel}`,
    streetMatched: false,
    wrongBuilding: false,
    ambiguousAddress: false,
    ...displacement
  }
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
    response.coordinatesEchoed !== true && response.displacementM !== undefined
      ? { displacementM: response.displacementM }
      : {}

  switch (task) {
    case 'water_uninhabited': {
      if (response.status === 'empty' && !hasAnyGeographicField(response)) {
        return {
          caseId: item.id,
          task,
          outcome: 'correct',
          expectedValue: null,
          actualValue: null,
          reason: null
        }
      }
      const actualStr = describeReturnedGeo(response)
      return {
        caseId: item.id,
        task,
        outcome: 'false_positive',
        expectedValue: null,
        actualValue: actualStr,
        reason: `Expected validated empty open-water/uninhabited result, got ${actualStr}`,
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
      const countryCheck = checkJurisdiction(exp.countryCode, null, response)
      if (countryCheck.kind === 'missing') {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: `${expected ?? ''} (${expectedCountry ?? 'null'})`.trim(),
          actualValue: `${actual} (country: null)`,
          reason: countryCheck.reason,
          ...displacement
        }
      }
      if (countryCheck.kind === 'mismatch') {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: `${expected ?? ''} (${expectedCountry ?? 'null'})`.trim(),
          actualValue: `${actual} (${actualCountry ?? 'null'})`,
          reason: countryCheck.reason,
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
      const countryCheck = checkJurisdiction(exp.countryCode, null, response)
      if (countryCheck.kind === 'missing') {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: `${expected ?? ''} (${expectedCountry ?? 'null'})`.trim(),
          actualValue: `${actual} (country: null)`,
          reason: countryCheck.reason,
          ...displacement
        }
      }
      if (countryCheck.kind === 'mismatch') {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: `${expected ?? ''} (${expectedCountry ?? 'null'})`.trim(),
          actualValue: `${actual} (${actualCountry ?? 'null'})`,
          reason: countryCheck.reason,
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
      const expectedLevels: Array<['admin1' | 'admin2' | 'admin3', string]> = []
      if (exp.adminHierarchy?.admin1) {
        expectedLevels.push(['admin1', exp.adminHierarchy.admin1])
      }
      if (exp.adminHierarchy?.admin2) {
        expectedLevels.push(['admin2', exp.adminHierarchy.admin2])
      }
      if (exp.adminHierarchy?.admin3) {
        expectedLevels.push(['admin3', exp.adminHierarchy.admin3])
      }

      const actualMap: Record<'admin1' | 'admin2' | 'admin3', string | null | undefined> = {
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
      const countryCheck = checkJurisdiction(exp.countryCode, null, response)
      if (countryCheck.kind === 'missing') {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expectedPairs.join(', '),
          actualValue: `${actualPairs.join(', ')} (country: null)`,
          reason: countryCheck.reason,
          ...displacement
        }
      }
      if (countryCheck.kind === 'mismatch') {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: expectedPairs.join(', '),
          actualValue: `${actualPairs.join(', ')} (${response.countryCode?.toUpperCase() ?? 'null'})`,
          reason: countryCheck.reason,
          ...displacement
        }
      }

      const mismatches: string[] = []
      const levelResults: Partial<Record<'admin1' | 'admin2' | 'admin3', boolean>> = {}
      for (const [level, expectedVal] of expectedLevels) {
        const actualVal = actualMap[level]
        const ok =
          actualVal !== undefined &&
          actualVal !== null &&
          citiesMatch(expectedVal, actualVal)
        levelResults[level] = ok
        if (!ok) {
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
        levelResults: levelResults as Record<'admin1' | 'admin2' | 'admin3', boolean>,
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
      const jurisdiction = checkJurisdiction(exp.countryCode, null, response)
      if (jurisdiction.kind === 'missing') {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: `${actual} (country: null)`,
          reason: jurisdiction.reason,
          ...displacement
        }
      }
      if (jurisdiction.kind === 'mismatch') {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: expected,
          actualValue: `${actual} (${response.countryCode ?? 'null'})`,
          reason: jurisdiction.reason,
          ...displacement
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
      const validStreets =
        exp.validAddresses !== undefined && exp.validAddresses.length > 0
          ? [...new Set(exp.validAddresses.map((c) => c.street))]
          : exp.street
            ? [exp.street]
            : []
      const expected = validStreets.join(' | ') || null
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
      const jurisdiction = checkJurisdiction(
        exp.countryCode,
        exp.municipality,
        response
      )
      if (jurisdiction.kind === 'missing') {
        return {
          caseId: item.id,
          task,
          outcome: 'abstention',
          expectedValue: expected,
          actualValue: describeReturnedGeo(response),
          reason: jurisdiction.reason,
          streetMatched: false,
          ...displacement
        }
      }
      if (jurisdiction.kind === 'mismatch') {
        return {
          caseId: item.id,
          task,
          outcome: 'incorrect',
          expectedValue: expected,
          actualValue: describeReturnedGeo(response),
          reason: jurisdiction.reason,
          streetMatched: false,
          ...displacement
        }
      }
      const matched = validStreets.some(
        (candidate) =>
          normalizeStreetName(candidate) === normalizeStreetName(actual)
      )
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

    case 'address':
      return scoreAddressMatch({
        caseId: item.id,
        task: 'address',
        validAddresses: resolveValidAddresses(
          exp.validAddresses,
          exp.houseNumber,
          exp.street
        ),
        expectedMunicipality: exp.municipality,
        expectedCountry: exp.countryCode,
        response
      })

    case 'address_recovery':
      return scoreAddressMatch({
        caseId: item.id,
        task: 'address_recovery',
        validAddresses: resolveValidAddresses(
          exp.recoveryValidAddresses,
          exp.recoveryHouseNumber,
          exp.recoveryStreet
        ),
        expectedMunicipality: exp.recoveryMunicipality,
        expectedCountry: exp.recoveryCountryCode,
        response
      })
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
    case 'street': {
      const streets =
        exp.validAddresses !== undefined && exp.validAddresses.length > 0
          ? [...new Set(exp.validAddresses.map((c) => c.street))]
          : exp.street
            ? [exp.street]
            : []
      return streets.join(' | ') || null
    }
    case 'address':
      return (
        formatValidAddressSet(
          resolveValidAddresses(exp.validAddresses, exp.houseNumber, exp.street)
        ) || null
      )
    case 'address_recovery':
      return (
        formatValidAddressSet(
          resolveValidAddresses(
            exp.recoveryValidAddresses,
            exp.recoveryHouseNumber,
            exp.recoveryStreet
          )
        ) || null
      )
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
      if (spec.minM === 0 && spec.maxM === 0) return distanceM === 0
      const aboveMin = distanceM > spec.minM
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
      if (entry.wrongBuilding === true) wrongBuilding++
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

function buildAdminLevelBreakdowns(
  applicableCases: readonly BenchmarkCase[],
  entries: readonly TaskScoreEntry[]
): AdminLevelBreakdown[] {
  const entryById = new Map(entries.map((e) => [e.caseId, e]))
  const breakdowns: AdminLevelBreakdown[] = []

  for (const level of ADMIN_LEVEL_KEYS) {
    let evaluated = 0
    let correct = 0
    for (const item of applicableCases) {
      if (!item.expected.adminHierarchy?.[level]) continue
      const entry = entryById.get(item.id)
      if (entry === undefined) continue
      if (
        entry.outcome === 'unsupported' ||
        entry.outcome === 'unavailable' ||
        entry.outcome === 'malformed'
      ) {
        continue
      }
      evaluated++
      if (entry.levelResults?.[level] === true) {
        correct++
      }
    }
    if (evaluated > 0) {
      breakdowns.push({
        level,
        evaluated,
        correct,
        accuracyPct: Math.round((correct / evaluated) * 1000) / 10
      })
    }
  }

  return breakdowns
}

export function summarizeProviderForTask(
  run: ProviderRunArchive,
  cases: readonly BenchmarkCase[],
  task: BenchmarkTask,
  collection: SuiteCollection = 'adversarial'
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
  let ambiguousAddressCount = 0
  let streetOnlyAbstentionCount = 0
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
        if (entry.wrongBuilding === true) wrongBuildingCount++
        if (entry.ambiguousAddress === true) ambiguousAddressCount++
        if (entry.hierarchyMismatch === true) hierarchyMismatchCount++
        break
      case 'abstention':
        abstention++
        if (
          (task === 'address' || task === 'address_recovery') &&
          entry.streetMatched === true
        ) {
          streetOnlyAbstentionCount++
        }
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
    wilsonCi95:
      collection === 'representative'
        ? wilsonInterval95(correct, evaluated)
        : null,
    crossBorderErrors,
    wrongBuildingCount,
    ambiguousAddressCount,
    streetOnlyAbstentionCount,
    hierarchyMismatchCount,
    medianDisplacementM: median(displacements),
    byCategory,
    byAdminLevel:
      task === 'admin_hierarchy'
        ? buildAdminLevelBreakdowns(applicableCases, entries)
        : [],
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
  const seenProviderIds = new Set<string>()
  for (const run of archive.providerRuns) {
    if (seenProviderIds.has(run.provider.id)) {
      throw new Error(
        `Duplicate provider ID "${run.provider.id}" in evaluation archive`
      )
    }
    seenProviderIds.add(run.provider.id)
  }

  const activeTasks = tasks.filter((task) =>
    cases.some((item) => isCaseApplicableToTask(item, task))
  )

  const summaries: ProviderTaskSummary[] = []
  for (const task of activeTasks) {
    for (const run of archive.providerRuns) {
      summaries.push(
        summarizeProviderForTask(run, cases, task, archive.suite.collection)
      )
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
