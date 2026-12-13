import {
  CATEGORIES,
  type CoordinateCategory,
  type TestCoordinate
} from './coordinates.ts'

export type LookupResult = {
  readonly city: string | null
  readonly countryCode: string | null
  readonly note?: string
  readonly distanceKm?: number
  readonly error?: string
}

export type ScoredEntry = {
  readonly coordinate: TestCoordinate
  readonly result: LookupResult
  readonly passed: boolean
  readonly reason: string | null
}

export type CategorySummary = {
  readonly category: CoordinateCategory
  readonly passed: number
  readonly total: number
}

export type ProviderSummary = {
  readonly id: string
  readonly label: string
  readonly kind: 'offline' | 'boundary'
  readonly passed: number
  readonly total: number
  readonly accuracyPct: number
  readonly byCategory: readonly CategorySummary[]
  readonly entries: readonly ScoredEntry[]
}

/**
 * Explicit city-name equivalence groups used in scoring.
 * Keep this list narrow and documented in README.md.
 */
export const CITY_EQUIVALENCES: readonly (readonly string[])[] = [
  ['New York City', 'New York', 'City of New York'],
  ['Frankfurt', 'Frankfurt am Main'],
  ['London', 'Greater London']
]

export function normalizeCityName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

const EQUIVALENCE_LOOKUP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const group of CITY_EQUIVALENCES) {
    const canonical = group[0]
    if (canonical === undefined) continue
    const canonicalKey = normalizeCityName(canonical)
    for (const alias of group) {
      map.set(normalizeCityName(alias), canonicalKey)
    }
  }
  return map
})()

function canonicalCityKey(name: string): string {
  const normalized = normalizeCityName(name)
  return EQUIVALENCE_LOOKUP.get(normalized) ?? normalized
}

export function citiesMatch(expected: string, actual: string): boolean {
  return canonicalCityKey(expected) === canonicalCityKey(actual)
}

export function scoreResult(
  coordinate: TestCoordinate,
  result: LookupResult
): ScoredEntry {
  if (result.error !== undefined) {
    return {
      coordinate,
      result,
      passed: false,
      reason: `Request error: ${result.error}`
    }
  }

  const actualCity = result.city?.trim() || null
  const actualCountry = result.countryCode?.trim().toUpperCase() || null

  if (
    coordinate.expectedCity === null &&
    coordinate.expectedCountry === null
  ) {
    const passed = actualCity === null && actualCountry === null
    return {
      coordinate,
      result,
      passed,
      reason: passed
        ? null
        : `Expected empty open-water result, got ${actualCity ?? 'null'} (${actualCountry ?? 'null'})`
    }
  }

  if (
    coordinate.expectedCountry !== null &&
    actualCountry !== coordinate.expectedCountry
  ) {
    return {
      coordinate,
      result,
      passed: false,
      reason: `Wrong country: expected ${coordinate.expectedCountry}, got ${actualCountry ?? 'null'}`
    }
  }

  if (coordinate.expectedCity !== null) {
    if (actualCity === null) {
      return {
        coordinate,
        result,
        passed: false,
        reason: `Missing city: expected ${coordinate.expectedCity}, got null`
      }
    }
    if (!citiesMatch(coordinate.expectedCity, actualCity)) {
      return {
        coordinate,
        result,
        passed: false,
        reason: `Expected ${coordinate.expectedCity}, got ${actualCity}`
      }
    }
  }

  return {
    coordinate,
    result,
    passed: true,
    reason: null
  }
}

export function summarizeProvider(
  id: string,
  label: string,
  kind: 'offline' | 'boundary',
  entries: readonly ScoredEntry[]
): ProviderSummary {
  const total = entries.length
  const passed = entries.filter((entry) => entry.passed).length
  const byCategory: CategorySummary[] = CATEGORIES.map((category) => {
    const subset = entries.filter(
      (entry) => entry.coordinate.category === category
    )
    return {
      category,
      passed: subset.filter((entry) => entry.passed).length,
      total: subset.length
    }
  })

  return {
    id,
    label,
    kind,
    passed,
    total,
    accuracyPct: total === 0 ? 0 : Math.round((passed / total) * 1000) / 10,
    byCategory,
    entries
  }
}
