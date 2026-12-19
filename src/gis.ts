import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type {
  BenchmarkCase,
  BenchmarkTask,
  EvaluationReport,
  NormalizedResponse,
  TaskScoreEntry
} from './types.ts'

export type FlatExportRow = {
  readonly case_id: string
  readonly provider_id: string
  readonly provider_label: string
  readonly latitude: number
  readonly longitude: number
  readonly category: string
  readonly collection: string
  readonly scoring_profile: string
  readonly response_status: string
  readonly expected_country: string | null
  readonly returned_country: string | null
  readonly country_outcome: string | null
  readonly expected_municipality: string | null
  readonly returned_municipality: string | null
  readonly municipality_outcome: string | null
  readonly expected_locality: string | null
  readonly returned_locality: string | null
  readonly locality_outcome: string | null
  readonly expected_postal_code: string | null
  readonly returned_postal_code: string | null
  readonly postal_code_outcome: string | null
  readonly expected_street: string | null
  readonly returned_street: string | null
  readonly street_outcome: string | null
  readonly expected_house_number: string | null
  readonly returned_house_number: string | null
  readonly address_outcome: string | null
  readonly address_recovery_outcome: string | null
  readonly water_outcome: string | null
  readonly admin_hierarchy_outcome: string | null
  readonly returned_admin1: string | null
  readonly returned_admin2: string | null
  readonly returned_admin3: string | null
  readonly returned_latitude: number | null
  readonly returned_longitude: number | null
  readonly displacement_m: number | null
  readonly boundary_distance_m: number | null
  readonly perturbation_distance_m: number | null
  readonly centroid_type: string | null
  readonly feature_type: string | null
  readonly provider_feature_id: string | null
  readonly latency_ms: number | null
  readonly reference_source: string | null
  readonly reference_id: string | null
  readonly failure_reasons: string | null
  readonly note: string | null
}

function buildRowIndex(report: EvaluationReport): {
  readonly rows: FlatExportRow[]
  readonly displacements: {
    readonly caseId: string
    readonly providerId: string
    readonly fromLon: number
    readonly fromLat: number
    readonly toLon: number
    readonly toLat: number
    readonly displacementM: number
  }[]
} {
  const seenProviderIds = new Set<string>()
  for (const run of report.providerRuns) {
    if (seenProviderIds.has(run.provider.id)) {
      throw new Error(
        `Duplicate provider ID "${run.provider.id}" in GIS export report`
      )
    }
    seenProviderIds.add(run.provider.id)
  }

  const caseById = new Map<string, BenchmarkCase>(
    report.cases.map((item) => [item.id, item])
  )

  const entryLookup = new Map<string, Map<BenchmarkTask, TaskScoreEntry>>()
  for (const summary of report.summaries) {
    for (const entry of summary.entries) {
      const key = `${summary.providerId}::${entry.caseId}`
      let taskMap = entryLookup.get(key)
      if (taskMap === undefined) {
        taskMap = new Map()
        entryLookup.set(key, taskMap)
      }
      taskMap.set(summary.task, entry)
    }
  }

  const rows: FlatExportRow[] = []
  const displacements: {
    readonly caseId: string
    readonly providerId: string
    readonly fromLon: number
    readonly fromLat: number
    readonly toLon: number
    readonly toLat: number
    readonly displacementM: number
  }[] = []

  for (const run of report.providerRuns) {
    const responseByCase = new Map<string, NormalizedResponse>(
      run.records.map((r) => [r.caseId, r.response])
    )
    for (const item of report.cases) {
      const response = responseByCase.get(item.id)
      const taskMap = entryLookup.get(`${run.provider.id}::${item.id}`)
      if (
        response === undefined &&
        (taskMap === undefined ||
          [...taskMap.values()].every((entry) => entry.outcome === 'unsupported'))
      ) {
        continue
      }
      const outcomeFor = (task: BenchmarkTask): string | null =>
        taskMap?.get(task)?.outcome ?? null

      const reasons: string[] = []
      if (taskMap !== undefined) {
        for (const [task, entry] of taskMap.entries()) {
          if (entry.reason !== null) {
            reasons.push(`${task}: ${entry.reason}`)
          }
        }
      }

      const echoed = response?.coordinatesEchoed === true
      const returnedCoord = echoed ? undefined : response?.returnedCoordinate
      const displacementM = echoed ? null : (response?.displacementM ?? null)

      rows.push({
        case_id: item.id,
        provider_id: run.provider.id,
        provider_label: run.provider.label,
        latitude: item.latitude,
        longitude: item.longitude,
        category: item.category,
        collection: item.collection,
        scoring_profile: report.scoringProfile,
        response_status: response?.status ?? 'untested',
        expected_country:
          item.expected.countryCode ?? item.expected.recoveryCountryCode ?? null,
        returned_country: response?.countryCode ?? null,
        country_outcome: outcomeFor('country'),
        expected_municipality:
          item.expected.municipality ?? item.expected.recoveryMunicipality ?? null,
        returned_municipality: response?.municipality ?? null,
        municipality_outcome: outcomeFor('municipality'),
        expected_locality: item.expected.locality ?? null,
        returned_locality: response?.locality ?? null,
        locality_outcome: outcomeFor('locality'),
        expected_postal_code: item.expected.postalCode ?? null,
        returned_postal_code: response?.postalCode ?? null,
        postal_code_outcome: outcomeFor('postal_code'),
        expected_street:
          item.expected.street ?? item.expected.recoveryStreet ?? null,
        returned_street: response?.street ?? null,
        street_outcome: outcomeFor('street'),
        expected_house_number:
          item.expected.houseNumber ?? item.expected.recoveryHouseNumber ?? null,
        returned_house_number: response?.houseNumber ?? null,
        address_outcome: outcomeFor('address'),
        address_recovery_outcome: outcomeFor('address_recovery'),
        water_outcome: outcomeFor('water_uninhabited'),
        admin_hierarchy_outcome: outcomeFor('admin_hierarchy'),
        returned_admin1: response?.adminHierarchy?.admin1 ?? null,
        returned_admin2: response?.adminHierarchy?.admin2 ?? null,
        returned_admin3: response?.adminHierarchy?.admin3 ?? null,
        returned_latitude: returnedCoord?.latitude ?? null,
        returned_longitude: returnedCoord?.longitude ?? null,
        displacement_m: displacementM,
        boundary_distance_m: item.boundaryDistanceM ?? null,
        perturbation_distance_m: item.perturbationDistanceM ?? null,
        centroid_type: item.centroidType ?? null,
        feature_type: response?.featureType ?? null,
        provider_feature_id: response?.providerFeatureId ?? null,
        latency_ms: response?.latencyMs ?? null,
        reference_source: item.reference?.source ?? null,
        reference_id: item.reference?.sourceId ?? null,
        failure_reasons: reasons.length > 0 ? reasons.join(' | ') : null,
        note: response?.note ?? response?.error ?? null
      })

      if (returnedCoord !== undefined && displacementM !== null) {
        const queryCase = caseById.get(item.id)
        if (queryCase !== undefined) {
          displacements.push({
            caseId: item.id,
            providerId: run.provider.id,
            fromLon: queryCase.longitude,
            fromLat: queryCase.latitude,
            toLon: returnedCoord.longitude,
            toLat: returnedCoord.latitude,
            displacementM
          })
        }
      }
    }
  }

  return { rows, displacements }
}

export function buildGeoJsonFeatureCollection(
  report: EvaluationReport,
  options: { readonly includeDisplacementLines?: boolean } = {}
): Record<string, unknown> {
  const { rows, displacements } = buildRowIndex(report)
  const features: Record<string, unknown>[] = rows.map((row) => ({
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: [row.longitude, row.latitude]
    },
    properties: {
      layer: 'query_result',
      ...row
    }
  }))

  if (options.includeDisplacementLines === true) {
    for (const line of displacements) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [
            [line.fromLon, line.fromLat],
            [line.toLon, line.toLat]
          ]
        },
        properties: {
          layer: 'displacement',
          case_id: line.caseId,
          provider_id: line.providerId,
          displacement_m: line.displacementM
        }
      })
    }
  }

  return {
    type: 'FeatureCollection',
    name: `${report.suite.id}_${report.scoringProfile}`,
    metadata: {
      schemaVersion: report.schemaVersion,
      scoringSpecVersion: report.scoringSpecVersion,
      scoringProfile: report.scoringProfile,
      suiteId: report.suite.id,
      suiteVersion: report.suite.version,
      evaluatedAt: report.evaluatedAt
    },
    features
  }
}

export async function writeGeoJsonExport(
  outPath: string,
  report: EvaluationReport,
  options: { readonly includeDisplacementLines?: boolean } = {}
): Promise<void> {
  const absPath = resolve(outPath)
  await mkdir(dirname(absPath), { recursive: true })
  const fc = buildGeoJsonFeatureCollection(report, options)
  await writeFile(absPath, `${JSON.stringify(fc, null, 2)}\n`, 'utf8')
}

function escapeCsvCell(value: string | number | null): string {
  if (value === null) return ''
  const str = String(value)
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

const FLAT_EXPORT_HEADERS: readonly (keyof FlatExportRow)[] = [
  'case_id',
  'provider_id',
  'provider_label',
  'latitude',
  'longitude',
  'category',
  'collection',
  'scoring_profile',
  'response_status',
  'expected_country',
  'returned_country',
  'country_outcome',
  'expected_municipality',
  'returned_municipality',
  'municipality_outcome',
  'expected_locality',
  'returned_locality',
  'locality_outcome',
  'expected_postal_code',
  'returned_postal_code',
  'postal_code_outcome',
  'expected_street',
  'returned_street',
  'street_outcome',
  'expected_house_number',
  'returned_house_number',
  'address_outcome',
  'address_recovery_outcome',
  'water_outcome',
  'admin_hierarchy_outcome',
  'returned_admin1',
  'returned_admin2',
  'returned_admin3',
  'returned_latitude',
  'returned_longitude',
  'displacement_m',
  'boundary_distance_m',
  'perturbation_distance_m',
  'centroid_type',
  'feature_type',
  'provider_feature_id',
  'latency_ms',
  'reference_source',
  'reference_id',
  'failure_reasons',
  'note'
]

export function formatResultsCsv(report: EvaluationReport): string {
  const { rows } = buildRowIndex(report)
  if (rows.length === 0) return ''
  const lines = [FLAT_EXPORT_HEADERS.join(',')]
  for (const row of rows) {
    lines.push(FLAT_EXPORT_HEADERS.map((h) => escapeCsvCell(row[h])).join(','))
  }
  return `${lines.join('\n')}\n`
}

export async function writeCsvExport(
  outPath: string,
  report: EvaluationReport
): Promise<void> {
  const absPath = resolve(outPath)
  await mkdir(dirname(absPath), { recursive: true })
  await writeFile(absPath, formatResultsCsv(report), 'utf8')
}

/**
 * Encodes an OGC GeoPackage StandardBinary Point (EPSG:4326, little-endian WKB).
 */
export function encodeGpkgPoint(longitude: number, latitude: number): Uint8Array {
  const buf = new ArrayBuffer(29)
  const view = new DataView(buf)
  view.setUint8(0, 0x47) // 'G'
  view.setUint8(1, 0x50) // 'P'
  view.setUint8(2, 0x00) // version 0
  view.setUint8(3, 0x01) // flags: little-endian, no envelope
  view.setInt32(4, 4326, true) // srs_id
  view.setUint8(8, 0x01) // WKB NDR (little-endian)
  view.setUint32(9, 1, true) // WKB Point
  view.setFloat64(13, longitude, true)
  view.setFloat64(21, latitude, true)
  return new Uint8Array(buf)
}

/**
 * Encodes an OGC GeoPackage StandardBinary 2-vertex LineString (EPSG:4326).
 */
export function encodeGpkgLineString(
  fromLon: number,
  fromLat: number,
  toLon: number,
  toLat: number
): Uint8Array {
  const buf = new ArrayBuffer(49)
  const view = new DataView(buf)
  view.setUint8(0, 0x47) // 'G'
  view.setUint8(1, 0x50) // 'P'
  view.setUint8(2, 0x00)
  view.setUint8(3, 0x01)
  view.setInt32(4, 4326, true)
  view.setUint8(8, 0x01) // WKB NDR
  view.setUint32(9, 2, true) // WKB LineString
  view.setUint32(13, 2, true) // numPoints = 2
  view.setFloat64(17, fromLon, true)
  view.setFloat64(25, fromLat, true)
  view.setFloat64(33, toLon, true)
  view.setFloat64(41, toLat, true)
  return new Uint8Array(buf)
}

const WGS84_WKT =
  'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],AUTHORITY["EPSG","4326"]]'

/**
 * Writes an OGC GeoPackage 1.3 (.gpkg) atomically via a temporary sibling file
 * so a failed write never destroys an existing GeoPackage.
 */
export async function writeGeoPackageExport(
  outPath: string,
  report: EvaluationReport
): Promise<void> {
  if (typeof Bun === 'undefined') {
    throw new Error(
      'GeoPackage (.gpkg) export requires Bun (uses built-in bun:sqlite). Use --export-geojson on Node.js.'
    )
  }

  const { Database } = await import('bun:sqlite')
  const absPath = resolve(outPath)
  await mkdir(dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`

  const { rows, displacements } = buildRowIndex(report)
  const db = new Database(tmpPath)

  try {
    db.exec('PRAGMA application_id = 1196444487;') // 'GPKG'
    db.exec('PRAGMA user_version = 10300;') // GeoPackage 1.3.0

    db.exec(`
      CREATE TABLE gpkg_spatial_ref_sys (
        srs_name TEXT NOT NULL,
        srs_id INTEGER NOT NULL PRIMARY KEY,
        organization TEXT NOT NULL,
        organization_coordsys_id INTEGER NOT NULL,
        definition TEXT NOT NULL,
        description TEXT
      );
      CREATE TABLE gpkg_contents (
        table_name TEXT NOT NULL PRIMARY KEY,
        data_type TEXT NOT NULL,
        identifier TEXT UNIQUE,
        description TEXT DEFAULT '',
        last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        min_x DOUBLE,
        min_y DOUBLE,
        max_x DOUBLE,
        max_y DOUBLE,
        srs_id INTEGER,
        CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
      );
      CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL,
        column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL,
        srs_id INTEGER NOT NULL,
        z TINYINT NOT NULL,
        m TINYINT NOT NULL,
        CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
        CONSTRAINT uk_gc_table_name UNIQUE (table_name),
        CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
        CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
      );
    `)

    const insertSrs = db.prepare(
      'INSERT INTO gpkg_spatial_ref_sys (srs_name, srs_id, organization, organization_coordsys_id, definition, description) VALUES (?, ?, ?, ?, ?, ?)'
    )
    insertSrs.run(
      'Undefined cartesian SRS',
      -1,
      'NONE',
      -1,
      'undefined',
      'undefined cartesian coordinate reference system'
    )
    insertSrs.run(
      'Undefined geographic SRS',
      0,
      'NONE',
      0,
      'undefined',
      'undefined geographic coordinate reference system'
    )
    insertSrs.run(
      'WGS 84 geodetic',
      4326,
      'EPSG',
      4326,
      WGS84_WKT,
      'longitude/latitude coordinates in decimal degrees on the WGS 84 spheroid'
    )

    db.exec(`
      CREATE TABLE benchmark_results (
        fid INTEGER PRIMARY KEY AUTOINCREMENT,
        geom BLOB NOT NULL,
        case_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_label TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        category TEXT NOT NULL,
        collection TEXT NOT NULL,
        scoring_profile TEXT NOT NULL,
        response_status TEXT NOT NULL,
        expected_country TEXT,
        returned_country TEXT,
        country_outcome TEXT,
        expected_municipality TEXT,
        returned_municipality TEXT,
        municipality_outcome TEXT,
        expected_locality TEXT,
        returned_locality TEXT,
        locality_outcome TEXT,
        expected_postal_code TEXT,
        returned_postal_code TEXT,
        postal_code_outcome TEXT,
        expected_street TEXT,
        returned_street TEXT,
        street_outcome TEXT,
        expected_house_number TEXT,
        returned_house_number TEXT,
        address_outcome TEXT,
        address_recovery_outcome TEXT,
        water_outcome TEXT,
        admin_hierarchy_outcome TEXT,
        returned_admin1 TEXT,
        returned_admin2 TEXT,
        returned_admin3 TEXT,
        returned_latitude REAL,
        returned_longitude REAL,
        displacement_m REAL,
        boundary_distance_m REAL,
        perturbation_distance_m REAL,
        centroid_type TEXT,
        feature_type TEXT,
        provider_feature_id TEXT,
        latency_ms INTEGER,
        reference_source TEXT,
        reference_id TEXT,
        failure_reasons TEXT,
        note TEXT
      );
    `)

    const insertRow = db.prepare(`
      INSERT INTO benchmark_results (
        geom, case_id, provider_id, provider_label, latitude, longitude,
        category, collection, scoring_profile, response_status,
        expected_country, returned_country, country_outcome,
        expected_municipality, returned_municipality, municipality_outcome,
        expected_locality, returned_locality, locality_outcome,
        expected_postal_code, returned_postal_code, postal_code_outcome,
        expected_street, returned_street, street_outcome,
        expected_house_number, returned_house_number, address_outcome,
        address_recovery_outcome, water_outcome, admin_hierarchy_outcome,
        returned_admin1, returned_admin2, returned_admin3,
        returned_latitude, returned_longitude, displacement_m,
        boundary_distance_m, perturbation_distance_m, centroid_type,
        feature_type, provider_feature_id, latency_ms,
        reference_source, reference_id, failure_reasons, note
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?
      )
    `)

    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY

    const tx = db.transaction(() => {
      for (const row of rows) {
        if (row.longitude < minX) minX = row.longitude
        if (row.longitude > maxX) maxX = row.longitude
        if (row.latitude < minY) minY = row.latitude
        if (row.latitude > maxY) maxY = row.latitude

        insertRow.run(
          encodeGpkgPoint(row.longitude, row.latitude),
          row.case_id,
          row.provider_id,
          row.provider_label,
          row.latitude,
          row.longitude,
          row.category,
          row.collection,
          row.scoring_profile,
          row.response_status,
          row.expected_country,
          row.returned_country,
          row.country_outcome,
          row.expected_municipality,
          row.returned_municipality,
          row.municipality_outcome,
          row.expected_locality,
          row.returned_locality,
          row.locality_outcome,
          row.expected_postal_code,
          row.returned_postal_code,
          row.postal_code_outcome,
          row.expected_street,
          row.returned_street,
          row.street_outcome,
          row.expected_house_number,
          row.returned_house_number,
          row.address_outcome,
          row.address_recovery_outcome,
          row.water_outcome,
          row.admin_hierarchy_outcome,
          row.returned_admin1,
          row.returned_admin2,
          row.returned_admin3,
          row.returned_latitude,
          row.returned_longitude,
          row.displacement_m,
          row.boundary_distance_m,
          row.perturbation_distance_m,
          row.centroid_type,
          row.feature_type,
          row.provider_feature_id,
          row.latency_ms,
          row.reference_source,
          row.reference_id,
          row.failure_reasons,
          row.note
        )
      }
    })
    tx()

    const safeMinX = Number.isFinite(minX) ? minX : -180
    const safeMinY = Number.isFinite(minY) ? minY : -90
    const safeMaxX = Number.isFinite(maxX) ? maxX : 180
    const safeMaxY = Number.isFinite(maxY) ? maxY : 90

    db.prepare(
      'INSERT INTO gpkg_contents (table_name, data_type, identifier, description, min_x, min_y, max_x, max_y, srs_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'benchmark_results',
      'features',
      'benchmark_results',
      `Reverse geocoding evaluation results (${report.suite.id}, profile ${report.scoringProfile})`,
      safeMinX,
      safeMinY,
      safeMaxX,
      safeMaxY,
      4326
    )

    db.prepare(
      'INSERT INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m) VALUES (?, ?, ?, ?, 0, 0)'
    ).run('benchmark_results', 'geom', 'POINT', 4326)

    if (displacements.length > 0) {
      db.exec(`
        CREATE TABLE displacement_vectors (
          fid INTEGER PRIMARY KEY AUTOINCREMENT,
          geom BLOB NOT NULL,
          case_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          displacement_m REAL NOT NULL
        );
      `)
      const insertLine = db.prepare(
        'INSERT INTO displacement_vectors (geom, case_id, provider_id, displacement_m) VALUES (?, ?, ?, ?)'
      )
      let dispMinX = Number.POSITIVE_INFINITY
      let dispMinY = Number.POSITIVE_INFINITY
      let dispMaxX = Number.NEGATIVE_INFINITY
      let dispMaxY = Number.NEGATIVE_INFINITY

      const lineTx = db.transaction(() => {
        for (const d of displacements) {
          if (d.fromLon < dispMinX) dispMinX = d.fromLon
          if (d.fromLon > dispMaxX) dispMaxX = d.fromLon
          if (d.toLon < dispMinX) dispMinX = d.toLon
          if (d.toLon > dispMaxX) dispMaxX = d.toLon
          if (d.fromLat < dispMinY) dispMinY = d.fromLat
          if (d.fromLat > dispMaxY) dispMaxY = d.fromLat
          if (d.toLat < dispMinY) dispMinY = d.toLat
          if (d.toLat > dispMaxY) dispMaxY = d.toLat

          insertLine.run(
            encodeGpkgLineString(d.fromLon, d.fromLat, d.toLon, d.toLat),
            d.caseId,
            d.providerId,
            d.displacementM
          )
        }
      })
      lineTx()

      const safeDispMinX = Number.isFinite(dispMinX) ? dispMinX : safeMinX
      const safeDispMinY = Number.isFinite(dispMinY) ? dispMinY : safeMinY
      const safeDispMaxX = Number.isFinite(dispMaxX) ? dispMaxX : safeMaxX
      const safeDispMaxY = Number.isFinite(dispMaxY) ? dispMaxY : safeMaxY

      db.prepare(
        'INSERT INTO gpkg_contents (table_name, data_type, identifier, description, min_x, min_y, max_x, max_y, srs_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'displacement_vectors',
        'features',
        'displacement_vectors',
        'Line vectors from query coordinate to returned feature coordinate',
        safeDispMinX,
        safeDispMinY,
        safeDispMaxX,
        safeDispMaxY,
        4326
      )
      db.prepare(
        'INSERT INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m) VALUES (?, ?, ?, ?, 0, 0)'
      ).run('displacement_vectors', 'geom', 'LINESTRING', 4326)
    }

    db.close()
    await rename(tmpPath, absPath)
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore secondary close error
    }
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}
