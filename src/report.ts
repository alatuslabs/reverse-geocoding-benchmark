import {
  CATEGORIES,
  type CoordinateCategory,
  type MetroVsLegalCase,
  type TestCoordinate
} from './coordinates.ts'
import type { LookupResult, ProviderSummary } from './scoring.ts'

export type MetroVsLegalReportRow = {
  readonly testCase: MetroVsLegalCase
  readonly outputs: Readonly<Record<string, LookupResult>>
}

export type BenchmarkSnapshot = {
  readonly generatedAt: string
  readonly coordinateCount: number
  readonly providers: readonly ProviderSummary[]
  readonly metroVsLegal?: readonly MetroVsLegalReportRow[]
}

const CATEGORY_LABELS: Readonly<Record<CoordinateCategory, string>> = {
  airport: 'Airports',
  borough: 'Boroughs',
  outer_neighborhood: 'Outer edges',
  border_river: 'Border rivers',
  adjacent_city: 'Adjacent cities',
  open_water: 'Open water'
}

function formatResultCell(result: LookupResult): string {
  if (result.error !== undefined) return `ERROR (${result.error})`
  if (result.city === null && result.countryCode === null) return '—'
  if (result.city === null) return `null (${result.countryCode})`
  return result.countryCode !== null
    ? `${result.city} (${result.countryCode})`
    : result.city
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

export function formatTerminalReport(snapshot: BenchmarkSnapshot): string {
  const lines: string[] = []
  lines.push(
    `Reverse Geocoding Benchmark (${snapshot.coordinateCount} coordinates, ${snapshot.generatedAt})`
  )
  lines.push('')

  const headers = [
    'Provider',
    'Score',
    'Acc %',
    ...CATEGORIES.map((category) => CATEGORY_LABELS[category])
  ]

  const rows = snapshot.providers.map((provider) => [
    provider.label,
    `${provider.passed}/${provider.total}`,
    `${provider.accuracyPct.toFixed(1)}%`,
    ...provider.byCategory.map((cat) => `${cat.passed}/${cat.total}`)
  ])

  const widths = headers.map((header, colIndex) =>
    Math.max(
      header.length,
      ...rows.map((row) => (row[colIndex] ?? '').length)
    )
  )

  lines.push(
    headers.map((header, index) => pad(header, widths[index] ?? 0)).join('  ')
  )
  lines.push(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of rows) {
    lines.push(
      row.map((cell, index) => pad(cell, widths[index] ?? 0)).join('  ')
    )
  }

  for (const provider of snapshot.providers) {
    const misses = provider.entries.filter((entry) => !entry.passed)
    if (misses.length === 0) continue
    lines.push('')
    lines.push(`Misses for ${provider.label} (${misses.length}):`)
    for (const miss of misses) {
      const note =
        miss.result.note !== undefined ? ` [${miss.result.note}]` : ''
      lines.push(
        `  - ${miss.coordinate.place}: ${miss.reason}${note}`
      )
    }
  }

  if (snapshot.metroVsLegal !== undefined && snapshot.metroVsLegal.length > 0) {
    lines.push('')
    lines.push('Supplementary metro-vs-legal cases (unscored):')
    for (const row of snapshot.metroVsLegal) {
      lines.push(
        `  ${row.testCase.place} (legal: ${row.testCase.legalMunicipality}, metro: ${row.testCase.metroCity}):`
      )
      for (const [providerId, output] of Object.entries(row.outputs)) {
        lines.push(`    - ${providerId}: ${formatResultCell(output)}`)
      }
    }
  }

  return lines.join('\n')
}

export function formatMarkdownReport(
  snapshot: BenchmarkSnapshot,
  coordinates: readonly TestCoordinate[]
): string {
  const lines: string[] = []
  lines.push(
    `| Provider | Score | Accuracy | ${CATEGORIES.map((c) => CATEGORY_LABELS[c]).join(' | ')} |`
  )
  lines.push(
    `| --- | ---: | ---: | ${CATEGORIES.map(() => '---:').join(' | ')} |`
  )
  for (const provider of snapshot.providers) {
    const categoryCells = provider.byCategory
      .map((cat) => `${cat.passed}/${cat.total}`)
      .join(' | ')
    lines.push(
      `| ${provider.label} | ${provider.passed}/${provider.total} | ${provider.accuracyPct.toFixed(1)}% | ${categoryCells} |`
    )
  }

  lines.push('')
  lines.push('### Per-coordinate results')
  lines.push('')
  const providerHeaders = snapshot.providers.map((p) => p.id).join(' | ')
  lines.push(`| Place | Expected | ${providerHeaders} |`)
  lines.push(
    `| --- | --- | ${snapshot.providers.map(() => '---').join(' | ')} |`
  )

  for (let i = 0; i < coordinates.length; i++) {
    const coord = coordinates[i]
    if (coord === undefined) continue
    const expected =
      coord.expectedCity !== null && coord.expectedCountry !== null
        ? `${coord.expectedCity} (${coord.expectedCountry})`
        : 'None'
    const cells = snapshot.providers.map((provider) => {
      const entry = provider.entries[i]
      if (entry === undefined) return '—'
      const marker = entry.passed ? '✓' : '✗'
      return `${marker} ${formatResultCell(entry.result)}`
    })
    lines.push(`| \`${coord.place}\` | ${expected} | ${cells.join(' | ')} |`)
  }

  return lines.join('\n')
}
