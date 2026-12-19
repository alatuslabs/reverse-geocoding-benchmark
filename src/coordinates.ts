import { readFile } from 'node:fs/promises'

export const CATEGORIES = [
  'airport',
  'borough',
  'outer_neighborhood',
  'border_river',
  'adjacent_city',
  'open_water'
] as const

export type CoordinateCategory = (typeof CATEGORIES)[number]

export type TestCoordinate = {
  readonly place: string
  readonly latitude: number
  readonly longitude: number
  readonly expectedCity: string | null
  readonly expectedCountry: string | null
  readonly category: CoordinateCategory
  readonly notes: string
}

export type MetroVsLegalCase = {
  readonly place: string
  readonly latitude: number
  readonly longitude: number
  readonly legalMunicipality: string
  readonly metroCity: string
  readonly country: string
  readonly notes: string
}

const CATEGORY_SET = new Set<string>(CATEGORIES)

function isCategory(value: string): value is CoordinateCategory {
  return CATEGORY_SET.has(value)
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++
      }
      row.push(cell)
      if (row.some((value) => value.trim() !== '')) {
        rows.push(row)
      }
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }

  row.push(cell)
  if (row.some((value) => value.trim() !== '')) {
    rows.push(row)
  }

  return rows
}

function parseFiniteNumber(raw: string, label: string): number {
  if (raw.trim() === '') {
    throw new Error(`Invalid number for ${label}: "${raw}"`)
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid number for ${label}: "${raw}"`)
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

export async function loadCoordinates(
  csvPath: string
): Promise<TestCoordinate[]> {
  const text = await readFile(csvPath, 'utf8')
  const [headers, ...dataRows] = parseCsv(text)
  if (headers === undefined) {
    throw new Error(`Coordinate CSV is empty: ${csvPath}`)
  }

  const seenPlaces = new Set<string>()
  return dataRows.map((row, index) => {
    const place = requireColumn(row, headers, 'place', index)
    if (place === '') {
      throw new Error(`Row ${index + 2} has an empty place identifier`)
    }
    if (seenPlaces.has(place)) {
      throw new Error(`Duplicate place identifier: "${place}"`)
    }
    seenPlaces.add(place)

    const latitude = parseFiniteNumber(
      requireColumn(row, headers, 'latitude', index),
      `${place}.latitude`
    )
    const longitude = parseFiniteNumber(
      requireColumn(row, headers, 'longitude', index),
      `${place}.longitude`
    )
    if (latitude < -90 || latitude > 90) {
      throw new Error(`Latitude out of range for ${place}: ${latitude}`)
    }
    if (longitude < -180 || longitude > 180) {
      throw new Error(`Longitude out of range for ${place}: ${longitude}`)
    }

    const expectedCityRaw = requireColumn(row, headers, 'expected_city', index)
    const expectedCountryRaw = requireColumn(
      row,
      headers,
      'expected_country',
      index
    )
    const categoryRaw = requireColumn(row, headers, 'category', index)
    if (!isCategory(categoryRaw)) {
      throw new Error(`Unknown category for ${place}: "${categoryRaw}"`)
    }

    const expectedCity = expectedCityRaw === '' ? null : expectedCityRaw
    const expectedCountry =
      expectedCountryRaw === '' ? null : expectedCountryRaw.toUpperCase()

    if (
      (expectedCity === null) !== (expectedCountry === null) ||
      (categoryRaw === 'open_water' && expectedCity !== null)
    ) {
      throw new Error(`Inconsistent expected values for ${place}`)
    }

    return {
      place,
      latitude,
      longitude,
      expectedCity,
      expectedCountry,
      category: categoryRaw,
      notes: requireColumn(row, headers, 'notes', index)
    }
  })
}

export async function loadMetroVsLegalCases(
  csvPath: string
): Promise<MetroVsLegalCase[]> {
  const text = await readFile(csvPath, 'utf8')
  const [headers, ...dataRows] = parseCsv(text)
  if (headers === undefined) {
    throw new Error(`CSV is empty: ${csvPath}`)
  }

  return dataRows.map((row, index) => {
    const place = requireColumn(row, headers, 'place', index)
    return {
      place,
      latitude: parseFiniteNumber(
        requireColumn(row, headers, 'latitude', index),
        `${place}.latitude`
      ),
      longitude: parseFiniteNumber(
        requireColumn(row, headers, 'longitude', index),
        `${place}.longitude`
      ),
      legalMunicipality: requireColumn(
        row,
        headers,
        'legal_municipality',
        index
      ),
      metroCity: requireColumn(row, headers, 'metro_city', index),
      country: requireColumn(row, headers, 'country', index).toUpperCase(),
      notes: requireColumn(row, headers, 'notes', index)
    }
  })
}
