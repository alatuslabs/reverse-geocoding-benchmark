import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  DEFAULT_PERTURBATION_DISTANCES_M,
  DEFAULT_TRANSECT_DISTANCES_M,
  generateAddressPerturbationCases,
  generateBoundaryTransectCases,
  writeGeneratedSuite
} from './generators.ts'
import {
  loadAddressPointFeatures,
  loadPolygonFeatures
} from './geometry.ts'
import {
  writeCsvExport,
  writeGeoJsonExport,
  writeGeoPackageExport
} from './gis.ts'
import {
  createProviderRegistry,
  ENV_GATED_PROVIDER_VARS,
  PUBLIC_DEMO_MAX_CASES,
  type ProviderDefinition,
  redactUrlSecrets
} from './providers.ts'
import { replayArchive } from './replay.ts'
import { formatMarkdownReport, formatTerminalReport } from './report.ts'
import { evaluateRunArchive } from './scoring.ts'
import {
  applyScoringProfile,
  isScoringProfile,
  listBuiltInSuites,
  resolveSuite
} from './suites.ts'
import {
  BENCHMARK_TASKS,
  type BenchmarkCase,
  type BenchmarkTask,
  type EvaluationReport,
  type NormalizedResponse,
  type ProviderExecutionRecord,
  type ProviderRunArchive,
  type RunArchive,
  SCHEMA_VERSION,
  SCORING_SPEC_VERSION,
  type ScoringProfile,
  type SuiteManifest
} from './types.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_SUITE_ID = 'historical-2026-12'
const DEFAULT_CACHE_DIR = resolve(REPO_ROOT, '.cache')
const TASK_SET = new Set<string>(BENCHMARK_TASKS)

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

function isBenchmarkTask(value: string): value is BenchmarkTask {
  return TASK_SET.has(value)
}

function parseTaskList(raw: string | undefined): BenchmarkTask[] | undefined {
  if (raw === undefined) return undefined
  const tasks: BenchmarkTask[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    if (!isBenchmarkTask(trimmed)) {
      throw new Error(
        `Unknown task "${trimmed}". Valid tasks: ${BENCHMARK_TASKS.join(', ')}`
      )
    }
    tasks.push(trimmed)
  }
  return tasks.length > 0 ? tasks : undefined
}

function parseNonNegativeNumberArg(
  raw: string | undefined,
  flagName: string
): number {
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`Invalid ${flagName} value "${raw ?? ''}"`)
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${flagName} value "${raw}"`)
  }
  return value
}

function parseNumberList(raw: string | undefined): number[] | undefined {
  if (raw === undefined) return undefined
  const numbers: number[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const val = Number(trimmed)
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(`Invalid distance "${trimmed}"`)
    }
    numbers.push(val)
  }
  return numbers.length > 0 ? numbers : undefined
}

function printHelp(): void {
  console.log(`Usage: bun run src/cli.ts <command> [options]

Commands:
  run                     Execute providers against a versioned suite (default if omitted)
  replay <archive.json>   Re-score an archived v2 RunArchive or legacy v1 snapshot offline
  export <archive.json>   Export an archived run to GeoJSON, GeoPackage (.gpkg), or CSV
  generate-transects      Generate paired boundary-transect cases from polygon GeoJSON
  generate-perturbations  Generate displaced address-point cases from address GeoJSON
  list-suites             List built-in versioned test suites
  list-providers          List registered providers and their declared task capabilities

Run options:
  --suite <id|path>          Suite ID, manifest JSON, or CSV (default: ${DEFAULT_SUITE_ID})
  --providers <list>         Comma-separated provider IDs (default: all registered)
  --tasks <list>             Filter evaluated tasks (country, admin_hierarchy, municipality,
                             locality, postal_code, street, address, address_recovery,
                             water_uninhabited)
  --scoring-profile <name>   authoritative | historical-2026-12 | tokyo-ward-sensitivity
  --geonames-file <path>     Pinned local GeoNames .txt or .zip file (records SHA-256)
  --polygons <path>          Local GeoJSON polygons for offline containment provider
  --polygons-country <code>  Default ISO country code for local-polygons provider
  --country-polygons <path>  Local country GeoJSON for country-polygon + GeoNames baseline
  --import <path>            Import JSON/JSONL records (PostGIS or custom geocoder output)
  --import-label <text>      Display label for imported provider
  --allow-public-bulk        Override the ${PUBLIC_DEMO_MAX_CASES}-case guard on public endpoints
  --out <path>               Write full versioned RunArchive JSON (includes raw responses)
  --export-geojson <path>    Export QGIS-ready GeoJSON FeatureCollection
  --export-gpkg <path>       Export OGC GeoPackage (.gpkg, Bun only)
  --export-csv <path>        Export flat per-case CSV
  --include-displacement     Include query->returned LineStrings in GeoJSON export
  --format <fmt>             table | markdown | json (default: table)
  --cache-dir <path>         Cache directory for GeoNames data (default: .cache)

Replay / Export options:
  --suite <id|path>          Locate or override suite manifest used for scoring
  --scoring-profile <name>   Override archived scoring profile
  --tasks <list>             Override archived evaluated tasks
  --renormalize              Re-run current normalizers over stored raw provider responses
  --allow-suite-mismatch     Allow replay even if suite version or SHA-256 differs
  --export-geojson <path>    Export QGIS-ready GeoJSON
  --export-gpkg <path>       Export OGC GeoPackage (.gpkg, Bun only)
  --export-csv <path>        Export flat CSV
  --format <fmt>             table | markdown | json (default: table)

Generator options:
  --input <path>             Input GeoJSON FeatureCollection
  --out-dir <path>           Output directory for generated suite.json + cases.csv
  --suite-id <id>            Generated suite ID
  --geography <label>        Geography tag (e.g. us-ma)
  --source <text>            Reference dataset attribution
  --country <code>           Default ISO 3166-1 alpha-2 country code (e.g. US, NZ)
  --distances <list>         Comma-separated distances in meters
  --uncertainty <m>          Exclude transect distances <= reference uncertainty (m)
  --max-stations <n>         Max boundary transect stations (default: 25)
  --max-points <n>           Max address source points (default: 50)
  --municipalities <path>    Optional municipality polygon GeoJSON to measure boundary distance and flag boundary-sensitive address points
  --seed <n>                 Deterministic PRNG seed (default: 20261219)

Environment:
  NOMINATIM_BASE_URL         Self-hosted Nominatim URL (default: public server)
  PHOTON_BASE_URL            Self-hosted Photon URL (default: public server)
  ONDE_API_KEY               Onde City API key ("onde")
  ONDE_BASE_URL              Override Onde API base URL
  GOOGLE_MAPS_API_KEY        Google Maps Geocoding key ("google")
  MAPBOX_ACCESS_TOKEN        Mapbox Geocoding v6 token ("mapbox")
  GEOAPIFY_API_KEY           Geoapify key ("geoapify")
  LOCATIONIQ_API_KEY         LocationIQ key ("locationiq", "locationiq-address")`)
}

async function emitExports(
  report: EvaluationReport,
  options: {
    readonly geojson?: string
    readonly gpkg?: string
    readonly csv?: string
    readonly includeDisplacement?: boolean
  }
): Promise<void> {
  if (options.geojson !== undefined) {
    await writeGeoJsonExport(options.geojson, report, {
      includeDisplacementLines: options.includeDisplacement === true
    })
    process.stderr.write(`Wrote GeoJSON export to ${resolve(options.geojson)}\n`)
  }
  if (options.gpkg !== undefined) {
    await writeGeoPackageExport(options.gpkg, report)
    process.stderr.write(`Wrote GeoPackage export to ${resolve(options.gpkg)}\n`)
  }
  if (options.csv !== undefined) {
    await writeCsvExport(options.csv, report)
    process.stderr.write(`Wrote CSV export to ${resolve(options.csv)}\n`)
  }
}

function printReport(report: EvaluationReport, format: string): void {
  if (format === 'json') {
    console.log(JSON.stringify(report, null, 2))
  } else if (format === 'markdown') {
    console.log(formatMarkdownReport(report))
  } else {
    console.log(formatTerminalReport(report))
  }
}

async function executeProvider(
  provider: ProviderDefinition,
  cases: readonly BenchmarkCase[]
): Promise<ProviderRunArchive> {
  if (provider.prepare !== undefined) {
    await provider.prepare()
  }
  const records: ProviderExecutionRecord[] = []
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index]
    if (item === undefined) continue
    if (index > 0 && provider.delayMs > 0) {
      await sleep(provider.delayMs)
    }
    let response: NormalizedResponse
    try {
      response = await provider.lookup(item.latitude, item.longitude, item.id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      response = {
        status: 'unavailable',
        countryCode: null,
        municipality: null,
        locality: null,
        error: redactUrlSecrets(message)
      }
    }
    records.push({ caseId: item.id, response })
  }

  const datasetMeta =
    provider.getDatasetMeta !== undefined
      ? await provider.getDatasetMeta()
      : undefined

  return {
    provider: provider.capabilities,
    ...(datasetMeta !== undefined ? { datasetMeta } : {}),
    records
  }
}

async function handleRun(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      suite: { type: 'string' },
      coordinates: { type: 'string' },
      providers: { type: 'string' },
      tasks: { type: 'string' },
      'scoring-profile': { type: 'string' },
      'geonames-file': { type: 'string' },
      polygons: { type: 'string' },
      'polygons-country': { type: 'string' },
      'country-polygons': { type: 'string' },
      import: { type: 'string' },
      'import-label': { type: 'string' },
      'allow-public-bulk': { type: 'boolean', default: false },
      format: { type: 'string', default: 'table' },
      out: { type: 'string' },
      'export-geojson': { type: 'string' },
      'export-gpkg': { type: 'string' },
      'export-csv': { type: 'string' },
      'include-displacement': { type: 'boolean', default: false },
      'cache-dir': { type: 'string' },
      help: { type: 'boolean', default: false }
    }
  })

  if (values.help) {
    printHelp()
    return
  }

  const format = values.format ?? 'table'
  if (format !== 'table' && format !== 'markdown' && format !== 'json') {
    throw new Error(
      `Unsupported --format "${format}". Expected table, markdown, or json.`
    )
  }

  const suiteRef = values.suite ?? values.coordinates ?? DEFAULT_SUITE_ID
  const loadedSuite = await resolveSuite(suiteRef, REPO_ROOT)

  const profileRaw = values['scoring-profile']
  if (profileRaw !== undefined && !isScoringProfile(profileRaw)) {
    throw new Error(
      `Unknown --scoring-profile "${profileRaw}". Expected authoritative, historical-2026-12, or tokyo-ward-sensitivity.`
    )
  }
  const scoringProfile: ScoringProfile =
    profileRaw ?? loadedSuite.manifest.defaultScoringProfile
  const cases = applyScoringProfile(
    loadedSuite.cases,
    loadedSuite.manifest,
    scoringProfile
  )

  const requestedTasks = parseTaskList(values.tasks) ?? loadedSuite.manifest.tasks
  const cacheDir = resolve(values['cache-dir'] ?? DEFAULT_CACHE_DIR)

  const registry = createProviderRegistry({
    cacheDir,
    geonamesFile: values['geonames-file'],
    polygonsFile: values.polygons,
    polygonsDefaultCountry: values['polygons-country'],
    countryPolygonsFile: values['country-polygons'],
    importFile: values.import,
    importLabel: values['import-label'],
    nominatimBaseUrl: process.env.NOMINATIM_BASE_URL,
    photonBaseUrl: process.env.PHOTON_BASE_URL,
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
    if (requestedIds.length === 0) {
      throw new Error('No providers specified in --providers')
    }
    const byId = new Map(
      registry.map((provider) => [provider.capabilities.id, provider])
    )
    const resolved: ProviderDefinition[] = []
    const seenProviderIds = new Set<string>()
    for (const id of requestedIds) {
      const alias = id === 'cities15000' ? 'cities500-pop15k' : id
      const provider = byId.get(alias)
      if (provider === undefined) {
        const envVar = ENV_GATED_PROVIDER_VARS[id]
        const extra =
          envVar !== undefined
            ? ` (set ${envVar} to enable the ${id} provider)`
            : ''
        throw new Error(`Unknown or unavailable provider "${id}"${extra}`)
      }
      if (seenProviderIds.has(provider.capabilities.id)) {
        throw new Error(
          `Duplicate provider "${provider.capabilities.id}" in --providers (${values.providers}); each provider ID may only be selected once per run`
        )
      }
      seenProviderIds.add(provider.capabilities.id)
      resolved.push(provider)
    }
    selectedProviders = resolved
  } else {
    selectedProviders = registry
  }

  if (cases.length > PUBLIC_DEMO_MAX_CASES && !values['allow-public-bulk']) {
    const blocked = selectedProviders.filter(
      (p) => p.capabilities.deploymentScale === 'small_sample_only'
    )
    if (blocked.length > 0) {
      const names = blocked.map((p) => p.capabilities.id).join(', ')
      throw new Error(
        `Refusing to send ${cases.length} requests to public small-sample endpoint(s): ${names}. ` +
          `Public Nominatim excludes systematic batch queries and BigDataCloud's free client endpoint targets live device locations. ` +
          `Use self-hosted URLs (NOMINATIM_BASE_URL / PHOTON_BASE_URL), local/batch providers, or pass --allow-public-bulk.`
      )
    }
  }

  for (const provider of selectedProviders) {
    if (provider.prepare !== undefined) {
      await provider.prepare()
    }
  }

  const providerRuns: ProviderRunArchive[] = []
  for (const provider of selectedProviders) {
    process.stderr.write(`Running ${provider.capabilities.label}...\n`)
    providerRuns.push(await executeProvider(provider, cases))
  }

  const archive: RunArchive = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    scoringProfile,
    scoringSpecVersion: SCORING_SPEC_VERSION,
    evaluatedTasks: [...requestedTasks],
    suite: {
      id: loadedSuite.manifest.id,
      version: loadedSuite.manifest.version,
      collection: loadedSuite.manifest.collection,
      geography: loadedSuite.manifest.geography,
      manifestSha256: loadedSuite.manifestSha256,
      casesSha256: loadedSuite.casesSha256,
      referenceConfigSha256: loadedSuite.referenceConfigSha256,
      caseCount: cases.length,
      tasks: [...loadedSuite.manifest.tasks]
    },
    providerRuns
  }

  if (values.out !== undefined) {
    const outPath = resolve(values.out)
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, `${JSON.stringify(archive, null, 2)}\n`, 'utf8')
    process.stderr.write(`Wrote run archive to ${outPath}\n`)
  }

  const report = evaluateRunArchive(archive, cases, requestedTasks, scoringProfile)
  await emitExports(report, {
    geojson: values['export-geojson'],
    gpkg: values['export-gpkg'],
    csv: values['export-csv'],
    includeDisplacement: values['include-displacement']
  })
  printReport(report, format)
}

async function handleReplayOrExport(
  command: 'replay' | 'export',
  argv: readonly string[]
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      suite: { type: 'string' },
      'scoring-profile': { type: 'string' },
      tasks: { type: 'string' },
      renormalize: { type: 'boolean', default: false },
      'allow-suite-mismatch': { type: 'boolean', default: false },
      format: { type: 'string', default: 'table' },
      'export-geojson': { type: 'string' },
      'export-gpkg': { type: 'string' },
      'export-csv': { type: 'string' },
      'include-displacement': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    }
  })

  if (values.help) {
    printHelp()
    return
  }

  const archivePath = positionals[0]
  if (archivePath === undefined) {
    throw new Error(`Usage: bun run src/cli.ts ${command} <archive.json> [options]`)
  }

  const profileRaw = values['scoring-profile']
  if (profileRaw !== undefined && !isScoringProfile(profileRaw)) {
    throw new Error(
      `Unknown --scoring-profile "${profileRaw}". Expected authoritative, historical-2026-12, or tokyo-ward-sensitivity.`
    )
  }

  const report = await replayArchive({
    archivePath,
    repoRoot: REPO_ROOT,
    suiteRef: values.suite,
    scoringProfile: profileRaw,
    tasks: parseTaskList(values.tasks),
    renormalizeRaw: values.renormalize,
    allowSuiteMismatch: values['allow-suite-mismatch']
  })

  await emitExports(report, {
    geojson: values['export-geojson'],
    gpkg: values['export-gpkg'],
    csv: values['export-csv'],
    includeDisplacement: values['include-displacement']
  })

  if (command === 'replay') {
    printReport(report, values.format ?? 'table')
  }
}

async function handleGenerateTransects(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      input: { type: 'string' },
      'out-dir': { type: 'string' },
      'suite-id': { type: 'string' },
      geography: { type: 'string', default: 'custom' },
      source: { type: 'string', default: 'User-supplied polygon GeoJSON' },
      country: { type: 'string' },
      'name-prop': { type: 'string' },
      'id-prop': { type: 'string' },
      distances: { type: 'string' },
      uncertainty: { type: 'string', default: '0' },
      'max-stations': { type: 'string', default: '25' },
      seed: { type: 'string', default: '20261219' },
      help: { type: 'boolean', default: false }
    }
  })

  if (values.help || values.input === undefined || values['out-dir'] === undefined) {
    printHelp()
    if (!values.help) {
      throw new Error('generate-transects requires --input and --out-dir')
    }
    return
  }

  const polygons = await loadPolygonFeatures(values.input, {
    nameProperty: values['name-prop'],
    idProperty: values['id-prop'],
    defaultCountryCode: values.country
  })

  const suiteId = values['suite-id'] ?? `transects-${values.geography}`
  const distances = parseNumberList(values.distances) ?? [
    ...DEFAULT_TRANSECT_DISTANCES_M
  ]
  const cases = generateBoundaryTransectCases(polygons, {
    suiteId,
    suiteVersion: '1.0.0',
    geography: values.geography ?? 'custom',
    referenceSource: values.source ?? 'User-supplied polygon GeoJSON',
    distancesM: distances,
    positionalUncertaintyM: parseNonNegativeNumberArg(
      values.uncertainty ?? '0',
      '--uncertainty'
    ),
    maxStations: parseNonNegativeNumberArg(
      values['max-stations'] ?? '25',
      '--max-stations'
    ),
    seed: parseNonNegativeNumberArg(values.seed ?? '20261219', '--seed'),
    defaultCountryCode: values.country
  })

  const manifest: SuiteManifest = {
    id: suiteId,
    version: '1.0.0',
    title: `Boundary transects (${values.geography ?? 'custom'})`,
    description: `Paired points generated across shared administrative boundaries (nominal distances: ${distances.join(', ')}m, recorded as measured boundary distances).`,
    collection: 'adversarial',
    geography: values.geography ?? 'custom',
    tasks: values.country ? ['country', 'municipality'] : ['municipality'],
    defaultScoringProfile: 'authoritative',
    casesFile: 'cases.csv',
    casesFormat: 'v2-csv',
    referenceSources: [values.source ?? 'User-supplied polygon GeoJSON']
  }

  const { manifestPath, casesPath } = await writeGeneratedSuite(
    values['out-dir'],
    manifest,
    cases
  )
  console.log(
    `Generated ${cases.length} transect cases across ${polygons.length} polygons.\nManifest: ${manifestPath}\nCases: ${casesPath}`
  )
}

async function handleGeneratePerturbations(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      input: { type: 'string' },
      'out-dir': { type: 'string' },
      'suite-id': { type: 'string' },
      geography: { type: 'string', default: 'custom' },
      source: { type: 'string', default: 'User-supplied address point GeoJSON' },
      country: { type: 'string' },
      distances: { type: 'string' },
      'max-points': { type: 'string', default: '50' },
      municipalities: { type: 'string' },
      'muni-name-prop': { type: 'string' },
      'muni-id-prop': { type: 'string' },
      seed: { type: 'string', default: '20261219' },
      help: { type: 'boolean', default: false }
    }
  })

  if (values.help || values.input === undefined || values['out-dir'] === undefined) {
    printHelp()
    if (!values.help) {
      throw new Error('generate-perturbations requires --input and --out-dir')
    }
    return
  }

  const points = await loadAddressPointFeatures(values.input)
  const municipalities =
    values.municipalities !== undefined
      ? await loadPolygonFeatures(values.municipalities, {
          nameProperty: values['muni-name-prop'],
          idProperty: values['muni-id-prop'],
          defaultCountryCode: values.country
        })
      : undefined
  const suiteId = values['suite-id'] ?? `address-perturbation-${values.geography}`
  const distances = parseNumberList(values.distances) ?? [
    ...DEFAULT_PERTURBATION_DISTANCES_M
  ]

  const cases = generateAddressPerturbationCases(points, {
    suiteId,
    suiteVersion: '1.0.0',
    geography: values.geography ?? 'custom',
    referenceSource: values.source ?? 'User-supplied address point GeoJSON',
    distancesM: distances,
    maxSourcePoints: parseNonNegativeNumberArg(
      values['max-points'] ?? '50',
      '--max-points'
    ),
    seed: parseNonNegativeNumberArg(values.seed ?? '20261219', '--seed'),
    defaultCountryCode: values.country,
    municipalities
  })

  const tasks: BenchmarkTask[] = []
  if (distances.includes(0)) {
    if (values.country) tasks.push('country')
    tasks.push('municipality', 'postal_code', 'street', 'address')
  }
  if (distances.some((d) => d > 0)) {
    tasks.push('address_recovery')
  }

  const manifest: SuiteManifest = {
    id: suiteId,
    version: '1.0.0',
    title: `Authoritative addresses and positional recovery (${values.geography ?? 'custom'})`,
    description: `Exact address points (0m) scored on authoritative tasks plus displaced points (${distances.filter((d) => d > 0).join(', ')}m) scored separately on address_recovery.`,
    collection: 'adversarial',
    geography: values.geography ?? 'custom',
    tasks,
    defaultScoringProfile: 'authoritative',
    casesFile: 'cases.csv',
    casesFormat: 'v2-csv',
    referenceSources: [values.source ?? 'User-supplied address point GeoJSON']
  }

  const { manifestPath, casesPath } = await writeGeneratedSuite(
    values['out-dir'],
    manifest,
    cases
  )
  console.log(
    `Generated ${cases.length} cases from ${points.length} address points.\nManifest: ${manifestPath}\nCases: ${casesPath}`
  )
}

async function handleListSuites(): Promise<void> {
  const suites = await listBuiltInSuites(REPO_ROOT)
  for (const suite of suites) {
    console.log(
      `${suite.id}@${suite.version} [${suite.collection}, ${suite.geography}]: ${suite.title}`
    )
    console.log(`  tasks: ${suite.tasks.join(', ')}`)
    console.log(`  default profile: ${suite.defaultScoringProfile}`)
  }
}

function handleListProviders(): void {
  const registry = createProviderRegistry({
    cacheDir: DEFAULT_CACHE_DIR,
    ondeApiKey: process.env.ONDE_API_KEY,
    googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY,
    mapboxAccessToken: process.env.MAPBOX_ACCESS_TOKEN,
    geoapifyApiKey: process.env.GEOAPIFY_API_KEY,
    locationIqApiKey: process.env.LOCATIONIQ_API_KEY
  })
  for (const provider of registry) {
    const cap = provider.capabilities
    console.log(
      `${cap.id} (${cap.kind}, ${cap.deploymentScale}): ${cap.label}`
    )
    console.log(`  tasks: ${cap.supportedTasks.join(', ')}`)
    if (cap.extractionRule !== undefined) {
      console.log(
        `  extraction (${cap.extractionRuleVersion ?? cap.configVersion}): ${cap.extractionRule}`
      )
    }
    console.log(`  notes: ${cap.algorithmNote}`)
  }
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2)
  const first = rawArgs[0]

  if (first === undefined || first.startsWith('-')) {
    await handleRun(rawArgs)
    return
  }

  switch (first) {
    case 'run':
      await handleRun(rawArgs.slice(1))
      return
    case 'replay':
      await handleReplayOrExport('replay', rawArgs.slice(1))
      return
    case 'export':
      await handleReplayOrExport('export', rawArgs.slice(1))
      return
    case 'generate-transects':
      await handleGenerateTransects(rawArgs.slice(1))
      return
    case 'generate-perturbations':
      await handleGeneratePerturbations(rawArgs.slice(1))
      return
    case 'list-suites':
      await handleListSuites()
      return
    case 'list-providers':
      handleListProviders()
      return
    case 'help':
    case '--help':
    case '-h':
      printHelp()
      return
    default:
      throw new Error(`Unknown command "${first}". Run with --help for usage.`)
  }
}

await main()
