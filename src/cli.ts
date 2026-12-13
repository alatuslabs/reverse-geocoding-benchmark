import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  loadCoordinates,
  loadMetroVsLegalCases,
  type TestCoordinate
} from './coordinates.ts'
import {
  createProviderRegistry,
  ENV_GATED_PROVIDER_VARS,
  type ProviderDefinition
} from './providers.ts'
import {
  type BenchmarkSnapshot,
  formatMarkdownReport,
  formatTerminalReport,
  type MetroVsLegalReportRow
} from './report.ts'
import {
  type LookupResult,
  type ScoredEntry,
  scoreResult,
  summarizeProvider
} from './scoring.ts'

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')
const DEFAULT_COORDINATES_PATH = resolve(REPO_ROOT, 'data/coordinates.csv')
const DEFAULT_METRO_PATH = resolve(REPO_ROOT, 'data/metro-vs-legal.csv')
const DEFAULT_CACHE_DIR = resolve(REPO_ROOT, '.cache')

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

function printHelp(): void {
  console.log(`Usage: bun run src/cli.ts [options]

Options:
  --providers <list>     Comma-separated provider IDs (default: all available)
                         Offline:  cities500, cities15000, 15k-no-pplx
                         Public:   nominatim, photon, bigdatacloud
                         Keyed:    onde, google, mapbox, geoapify, locationiq
  --coordinates <path>   Path to coordinates CSV (default: data/coordinates.csv)
  --metro-vs-legal       Also run supplementary unscored cases (data/metro-vs-legal.csv)
  --format <fmt>         Output format: table | markdown | json (default: table)
  --out <path>           Write full JSON snapshot to a file
  --cache-dir <path>     Cache directory for GeoNames data (default: .cache)
  --help                 Show this help message

Environment:
  ONDE_API_KEY           Secret key for Onde City API ("onde")
  ONDE_BASE_URL          Override Onde API base URL (default: https://api.onde.earth)
  GOOGLE_MAPS_API_KEY    API key for Google Maps Geocoding API ("google")
  MAPBOX_ACCESS_TOKEN    Access token for Mapbox Geocoding API v6 ("mapbox")
  GEOAPIFY_API_KEY       API key for Geoapify Reverse Geocoding API ("geoapify")
  LOCATIONIQ_API_KEY     API key for LocationIQ Reverse Geocoding API ("locationiq")`)
}

async function runProvider(
  provider: ProviderDefinition,
  coordinates: readonly TestCoordinate[]
): Promise<ScoredEntry[]> {
  const entries: ScoredEntry[] = []
  for (let index = 0; index < coordinates.length; index++) {
    const coord = coordinates[index]
    if (coord === undefined) continue
    if (index > 0 && provider.delayMs > 0) {
      await sleep(provider.delayMs)
    }
    let result: LookupResult
    try {
      result = await provider.lookup(coord.latitude, coord.longitude)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result = { city: null, countryCode: null, error: message }
    }
    entries.push(scoreResult(coord, result))
  }
  return entries
}

async function runMetroVsLegal(
  providers: readonly ProviderDefinition[],
  csvPath: string
): Promise<MetroVsLegalReportRow[]> {
  const cases = await loadMetroVsLegalCases(csvPath)
  const rows: MetroVsLegalReportRow[] = []

  for (let caseIndex = 0; caseIndex < cases.length; caseIndex++) {
    const testCase = cases[caseIndex]
    if (testCase === undefined) continue
    const outputs: Record<string, LookupResult> = {}
    for (const provider of providers) {
      if (provider.delayMs > 0) {
        await sleep(provider.delayMs)
      }
      try {
        outputs[provider.id] = await provider.lookup(
          testCase.latitude,
          testCase.longitude
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        outputs[provider.id] = { city: null, countryCode: null, error: message }
      }
    }
    rows.push({ testCase, outputs })
  }

  return rows
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      providers: { type: 'string' },
      coordinates: { type: 'string' },
      'metro-vs-legal': { type: 'boolean', default: false },
      format: { type: 'string', default: 'table' },
      out: { type: 'string' },
      'cache-dir': { type: 'string' },
      help: { type: 'boolean', default: false }
    }
  })

  if (values.help) {
    printHelp()
    return
  }

  const format = values.format
  if (format !== 'table' && format !== 'markdown' && format !== 'json') {
    throw new Error(
      `Unsupported --format "${format}". Expected table, markdown, or json.`
    )
  }

  const coordinatesPath = resolve(
    values.coordinates ?? DEFAULT_COORDINATES_PATH
  )
  const cacheDir = resolve(values['cache-dir'] ?? DEFAULT_CACHE_DIR)
  const coordinates = await loadCoordinates(coordinatesPath)

  const registry = createProviderRegistry({
    cacheDir,
    ondeApiKey: process.env.ONDE_API_KEY,
    ondeBaseUrl: process.env.ONDE_BASE_URL,
    googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY,
    mapboxAccessToken: process.env.MAPBOX_ACCESS_TOKEN,
    geoapifyApiKey: process.env.GEOAPIFY_API_KEY,
    locationIqApiKey: process.env.LOCATIONIQ_API_KEY
  })

  let selectedProviders: readonly ProviderDefinition[]
  if (values.providers !== undefined) {
    const requestedIds = values.providers
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '')
    const byId = new Map(registry.map((provider) => [provider.id, provider]))
    const resolved: ProviderDefinition[] = []
    for (const id of requestedIds) {
      const provider = byId.get(id)
      if (provider === undefined) {
        const envVar = ENV_GATED_PROVIDER_VARS[id]
        const extra =
          envVar !== undefined
            ? ` (set ${envVar} to enable the ${id} provider)`
            : ''
        throw new Error(`Unknown or unavailable provider "${id}"${extra}`)
      }
      resolved.push(provider)
    }
    selectedProviders = resolved
  } else {
    selectedProviders = registry
  }

  const summaries = []
  for (const provider of selectedProviders) {
    process.stderr.write(`Running ${provider.label}...\n`)
    const entries = await runProvider(provider, coordinates)
    summaries.push(
      summarizeProvider(provider.id, provider.label, provider.kind, entries)
    )
  }

  let metroVsLegal: MetroVsLegalReportRow[] | undefined
  if (values['metro-vs-legal']) {
    process.stderr.write('Running supplementary metro-vs-legal cases...\n')
    metroVsLegal = await runMetroVsLegal(selectedProviders, DEFAULT_METRO_PATH)
  }

  const snapshot: BenchmarkSnapshot = {
    generatedAt: new Date().toISOString(),
    coordinateCount: coordinates.length,
    providers: summaries,
    ...(metroVsLegal !== undefined ? { metroVsLegal } : {})
  }

  if (values.out !== undefined) {
    const outPath = resolve(values.out)
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    process.stderr.write(`Wrote snapshot to ${outPath}\n`)
  }

  if (format === 'json') {
    console.log(JSON.stringify(snapshot, null, 2))
  } else if (format === 'markdown') {
    console.log(formatMarkdownReport(snapshot, coordinates))
  } else {
    console.log(formatTerminalReport(snapshot))
  }
}

await main()
