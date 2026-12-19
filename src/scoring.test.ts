import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { loadCoordinates, loadMetroVsLegalCases } from './coordinates.ts'
import {
  classifyCentroidType,
  generateAddressPerturbationCases,
  generateBoundaryTransectCases,
  writeGeneratedSuite
} from './generators.ts'
import {
  extractZipEntry,
  findNearestPlace,
  haversineKm,
  parseGeoNamesTsv
} from './geonames.ts'
import {
  computeGeometryBbox,
  loadAddressPointFeatures,
  loadPolygonFeatures,
  type NamedPolygonFeature,
  type PolygonGeometry,
  pointInGeometry
} from './geometry.ts'
import {
  buildGeoJsonFeatureCollection,
  formatResultsCsv,
  writeGeoPackageExport
} from './gis.ts'
import { createProviderRegistry } from './providers.ts'
import { replayArchive } from './replay.ts'
import { formatMarkdownReport, formatTerminalReport } from './report.ts'
import {
  citiesMatch,
  evaluateRunArchive,
  normalizePlaceName,
  normalizeStreetName,
  scoreCaseForTask,
  summarizeProviderForTask
} from './scoring.ts'
import {
  applyScoringProfile,
  loadSuiteFromManifest,
  resolveSuite
} from './suites.ts'
import {
  type BenchmarkCase,
  type ProviderCapabilities,
  type ProviderRunArchive,
  type RunArchive,
  SCORING_SPEC_VERSION
} from './types.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const TEMP_DIRS: string[] = []

afterEach(async () => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function buildStoredOrDeflateZip(
  fileName: string,
  payload: Uint8Array,
  deflate: boolean
): Uint8Array {
  const nameBytes = new TextEncoder().encode(fileName)
  const body = deflate ? new Uint8Array(deflateRawSync(payload)) : payload
  const method = deflate ? 8 : 0

  const localHeader = new Uint8Array(30 + nameBytes.length)
  const localView = new DataView(localHeader.buffer)
  localView.setUint32(0, 0x04034b50, true)
  localView.setUint16(4, 20, true)
  localView.setUint16(8, method, true)
  localView.setUint32(18, body.length, true)
  localView.setUint32(22, payload.length, true)
  localView.setUint16(26, nameBytes.length, true)
  localHeader.set(nameBytes, 30)

  const centralOffset = localHeader.length + body.length
  const centralHeader = new Uint8Array(46 + nameBytes.length)
  const centralView = new DataView(centralHeader.buffer)
  centralView.setUint32(0, 0x02014b50, true)
  centralView.setUint16(4, 20, true)
  centralView.setUint16(6, 20, true)
  centralView.setUint16(10, method, true)
  centralView.setUint32(20, body.length, true)
  centralView.setUint32(24, payload.length, true)
  centralView.setUint16(28, nameBytes.length, true)
  centralView.setUint32(42, 0, true)
  centralHeader.set(nameBytes, 46)

  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, 1, true)
  eocdView.setUint16(10, 1, true)
  eocdView.setUint32(12, centralHeader.length, true)
  eocdView.setUint32(16, centralOffset, true)

  const out = new Uint8Array(
    localHeader.length + body.length + centralHeader.length + eocd.length
  )
  out.set(localHeader, 0)
  out.set(body, localHeader.length)
  out.set(centralHeader, centralOffset)
  out.set(eocd, centralOffset + centralHeader.length)
  return out
}

describe('historical suite integrity, replay fidelity, and sensitivity profile', () => {
  test('replays archived v2 config faithfully and rejects missing or hash-mismatched suites', async () => {
    const suite = await resolveSuite('historical-2026-12', REPO_ROOT)
    const dir = await mkdtemp(join(tmpdir(), 'rgb-replay-'))
    TEMP_DIRS.push(dir)

    const archive: RunArchive = {
      schemaVersion: '2.0.0',
      generatedAt: '2026-12-19T00:00:00.000Z',
      scoringProfile: 'tokyo-ward-sensitivity',
      scoringSpecVersion: SCORING_SPEC_VERSION,
      evaluatedTasks: ['municipality'],
      suite: {
        id: suite.manifest.id,
        version: suite.manifest.version,
        collection: suite.manifest.collection,
        geography: suite.manifest.geography,
        manifestSha256: suite.manifestSha256,
        casesSha256: suite.casesSha256,
        referenceConfigSha256: suite.referenceConfigSha256,
        caseCount: suite.cases.length,
        tasks: suite.manifest.tasks
      },
      providerRuns: [
        {
          provider: {
            id: 'imported',
            label: 'Imported Tokyo wards',
            kind: 'imported',
            deploymentScale: 'local',
            configVersion: '2.0.0',
            supportedTasks: ['municipality'],
            algorithmNote: 'test'
          },
          records: [
            {
              caseId: 'haneda',
              response: {
                status: 'ok',
                countryCode: 'JP',
                municipality: 'Ota',
                locality: 'Ota'
              }
            },
            {
              caseId: 'shibuya',
              response: {
                status: 'ok',
                countryCode: 'JP',
                municipality: 'Shibuya',
                locality: 'Shibuya'
              }
            }
          ]
        }
      ]
    }

    const archivePath = join(dir, 'run.json')
    await writeFile(archivePath, JSON.stringify(archive))

    const replayed = await replayArchive({ archivePath, repoRoot: REPO_ROOT })
    expect(replayed.scoringProfile).toBe('tokyo-ward-sensitivity')
    expect(replayed.tasks).toEqual(['municipality'])
    const muniSummary = replayed.summaries[0]
    expect(muniSummary?.correct).toBe(2)

    const tamperedPath = join(dir, 'tampered.json')
    await writeFile(
      tamperedPath,
      JSON.stringify({
        ...archive,
        suite: { ...archive.suite, casesSha256: 'deadbeef'.repeat(8) }
      })
    )
    await expect(
      replayArchive({ archivePath: tamperedPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('SHA-256 mismatch')

    const missingSuitePath = join(dir, 'missing-suite.json')
    await writeFile(
      missingSuitePath,
      JSON.stringify({
        ...archive,
        suite: { ...archive.suite, id: 'nonexistent-suite' }
      })
    )
    await expect(
      replayArchive({ archivePath: missingSuitePath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('failed to resolve suite')

    // Removing profileOverrides from a copy of suite.json while preserving CSV and version
    // must fail BOTH referenceConfigSha256 verification and unavailable profile validation.
    const tamperedManifestPath = join(dir, 'suite.json')
    const { profileOverrides: _removed, ...strippedManifest } = suite.manifest
    await writeFile(
      tamperedManifestPath,
      JSON.stringify({
        ...strippedManifest,
        casesFile: suite.casesPath
      })
    )
    await expect(
      replayArchive({
        archivePath,
        repoRoot: REPO_ROOT,
        suiteRef: tamperedManifestPath
      })
    ).rejects.toThrow('Reference config SHA-256 mismatch')

    await expect(
      replayArchive({
        archivePath,
        repoRoot: REPO_ROOT,
        suiteRef: tamperedManifestPath,
        allowSuiteMismatch: true
      })
    ).rejects.toThrow('is not available for suite')

    // Scoring spec version drift must fail replay unless explicitly overridden.
    const oldSpecPath = join(dir, 'old-spec.json')
    await writeFile(
      oldSpecPath,
      JSON.stringify({ ...archive, scoringSpecVersion: '1.0.0' })
    )
    await expect(
      replayArchive({ archivePath: oldSpecPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Scoring spec version mismatch')

    // Legacy v1 fallback must refuse non-default profiles when suite cannot be resolved.
    await expect(
      replayArchive({
        archivePath: resolve(REPO_ROOT, 'results/2026-12-13.json'),
        repoRoot: dir,
        scoringProfile: 'tokyo-ward-sensitivity'
      })
    ).rejects.toThrow('Cannot apply scoring profile "tokyo-ward-sensitivity"')
  })

  test('replays committed 2026-12-13 snapshot under tokyo-ward-sensitivity without misleading CIs', async () => {
    const legacyCoords = await loadCoordinates(
      resolve(REPO_ROOT, 'data/coordinates.csv')
    )
    expect(legacyCoords).toHaveLength(26)

    const metroCases = await loadMetroVsLegalCases(
      resolve(REPO_ROOT, 'data/metro-vs-legal.csv')
    )
    expect(metroCases.map((c) => c.place)).toEqual([
      'paris_cdg',
      'newark_ewr',
      'mit_cambridge'
    ])

    const suite = await resolveSuite('historical-2026-12', REPO_ROOT)
    const sensitiveCases = applyScoringProfile(
      suite.cases,
      suite.manifest,
      'tokyo-ward-sensitivity'
    )
    expect(sensitiveCases.find((c) => c.id === 'haneda')?.expected.municipality).toBe('Ota')
    expect(sensitiveCases.find((c) => c.id === 'shibuya')?.expected.municipality).toBe('Shibuya')

    const sensitivityReport = await replayArchive({
      archivePath: resolve(REPO_ROOT, 'results/2026-12-13.json'),
      repoRoot: REPO_ROOT,
      scoringProfile: 'tokyo-ward-sensitivity'
    })
    const nomMuni = sensitivityReport.summaries.find(
      (s) => s.providerId === 'nominatim' && s.task === 'municipality'
    )
    const bdcMuni = sensitivityReport.summaries.find(
      (s) => s.providerId === 'bigdatacloud' && s.task === 'municipality'
    )
    expect(nomMuni?.correct).toBe(23)
    expect(nomMuni?.wilsonCi95).toBeNull()
    expect(bdcMuni?.correct).toBe(19)
  })

  test('replays committed Massachusetts MassGIS archives with verified SHA-256 and exact results', async () => {
    const transects = await replayArchive({
      archivePath: resolve(
        REPO_ROOT,
        'results/us-ma-metro-boston-transects-2026-12-19.json'
      ),
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    expect(transects.scoringProfile).toBe('authoritative')
    expect(
      transects.summaries.find(
        (s) => s.providerId === 'local-polygons' && s.task === 'municipality'
      )?.correct
    ).toBe(22)
    expect(
      transects.summaries.find(
        (s) => s.providerId === 'photon' && s.task === 'municipality'
      )?.correct
    ).toBe(20)
    const bdcMuni = transects.summaries.find(
      (s) => s.providerId === 'bigdatacloud' && s.task === 'municipality'
    )
    expect(bdcMuni?.correct).toBe(8)
    expect(bdcMuni?.hierarchyMismatchCount).toBe(14)
    expect(bdcMuni?.medianDisplacementM).toBeNull()

    const addressesPath = resolve(
      REPO_ROOT,
      'results/us-ma-cambridge-somerville-addresses-2026-12-19.json'
    )
    const addresses = await replayArchive({
      archivePath: addressesPath,
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    // Nominatim returned 23;25 Vincent Street on 3619138_0m, which passes multi-address matching;
    // remaining 8 0m cases were HTTP 629 unavailable and separated from evaluated accuracy.
    expect(
      addresses.summaries.find(
        (s) => s.providerId === 'nominatim-address' && s.task === 'address'
      )
    ).toMatchObject({
      evaluated: 4,
      correct: 2,
      wrongBuildingCount: 0,
      ambiguousAddressCount: 0,
      streetOnlyAbstentionCount: 1,
      unavailable: 8
    })
    expect(
      addresses.summaries.find(
        (s) => s.providerId === 'photon' && s.task === 'address'
      )
    ).toMatchObject({
      evaluated: 12,
      correct: 4,
      wrongBuildingCount: 5,
      ambiguousAddressCount: 0,
      streetOnlyAbstentionCount: 1,
      unavailable: 0
    })
    expect(
      addresses.summaries.find(
        (s) => s.providerId === 'photon' && s.task === 'address_recovery'
      )
    ).toMatchObject({
      evaluated: 12,
      correct: 0,
      incorrect: 11,
      abstention: 1
    })

    const storedAddresses = await replayArchive({
      archivePath: addressesPath,
      repoRoot: REPO_ROOT
    })
    expect(
      storedAddresses.summaries.find(
        (s) => s.providerId === 'photon' && s.task === 'address_recovery'
      )
    ).toMatchObject({
      evaluated: 12,
      correct: 0,
      incorrect: 11,
      abstention: 1
    })

    const preservedNominatim0m = await replayArchive({
      archivePath: resolve(
        REPO_ROOT,
        'results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json'
      ),
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    expect(preservedNominatim0m.tasks).toEqual([
      'country',
      'municipality',
      'postal_code',
      'street',
      'address'
    ])
    expect(
      preservedNominatim0m.summaries.find(
        (s) => s.providerId === 'nominatim-address' && s.task === 'municipality'
      )?.correct
    ).toBe(10)
    expect(
      preservedNominatim0m.summaries.find(
        (s) => s.providerId === 'nominatim-address' && s.task === 'postal_code'
      )?.correct
    ).toBe(10)
    expect(
      preservedNominatim0m.summaries.find(
        (s) => s.providerId === 'nominatim-address' && s.task === 'street'
      )?.correct
    ).toBe(7)
    expect(
      preservedNominatim0m.summaries.find(
        (s) => s.providerId === 'nominatim-address' && s.task === 'address'
      )
    ).toMatchObject({
      evaluated: 12,
      correct: 4,
      wrongBuildingCount: 1,
      ambiguousAddressCount: 0,
      streetOnlyAbstentionCount: 2,
      unavailable: 0
    })
  })

  test('rejects replay when manifestSha256 drifts via referenceSources despite unchanged cases and referenceConfigSha256', async () => {
    const suite = await resolveSuite(
      'us-ma-cambridge-somerville-addresses',
      REPO_ROOT
    )
    const dir = await mkdtemp(join(tmpdir(), 'rgb-manifest-sha-'))
    TEMP_DIRS.push(dir)

    await writeFile(join(dir, suite.manifest.casesFile), await readFile(suite.casesPath, 'utf8'))
    const modifiedManifestPath = join(dir, 'suite.json')
    await writeFile(
      modifiedManifestPath,
      JSON.stringify({
        ...suite.manifest,
        referenceSources: ['Modified vintage']
      })
    )

    await expect(
      replayArchive({
        archivePath: resolve(
          REPO_ROOT,
          'results/us-ma-cambridge-somerville-addresses-2026-12-19.json'
        ),
        repoRoot: REPO_ROOT,
        suiteRef: modifiedManifestPath
      })
    ).rejects.toThrow('Suite manifest SHA-256 mismatch')
  })

  test('renormalizes imported raw records and downgrades contradictory archived empty records during replay', async () => {
    const suite = await resolveSuite('historical-2026-12', REPO_ROOT)
    const dir = await mkdtemp(join(tmpdir(), 'rgb-replay-imported-'))
    TEMP_DIRS.push(dir)

    const baseArchive: Omit<RunArchive, 'providerRuns'> = {
      schemaVersion: '2.0.0',
      generatedAt: '2026-12-19T00:00:00.000Z',
      scoringProfile: 'historical-2026-12',
      scoringSpecVersion: SCORING_SPEC_VERSION,
      evaluatedTasks: ['water_uninhabited'],
      suite: {
        id: suite.manifest.id,
        version: suite.manifest.version,
        collection: suite.manifest.collection,
        geography: suite.manifest.geography,
        manifestSha256: suite.manifestSha256,
        casesSha256: suite.casesSha256,
        referenceConfigSha256: suite.referenceConfigSha256,
        caseCount: suite.cases.length,
        tasks: suite.manifest.tasks
      }
    }

    const importedProvider: ProviderCapabilities = {
      id: 'imported',
      label: 'Imported test run',
      kind: 'imported',
      deploymentScale: 'local',
      configVersion: '2.0.0',
      supportedTasks: ['water_uninhabited'],
      algorithmNote: 'test'
    }

    const renormalizeArchive: RunArchive = {
      ...baseArchive,
      providerRuns: [
        {
          provider: importedProvider,
          records: [
            {
              caseId: 'mid_atlantic',
              response: {
                status: 'empty',
                countryCode: null,
                municipality: null,
                locality: null,
                raw: {
                  caseId: 'mid_atlantic',
                  municipality: 'Boston',
                  countryCode: 'US'
                }
              }
            }
          ]
        }
      ]
    }
    const renormalizePath = join(dir, 'imported-renormalize.json')
    await writeFile(renormalizePath, JSON.stringify(renormalizeArchive))

    const renormalized = await replayArchive({
      archivePath: renormalizePath,
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    expect(
      renormalized.summaries.find(
        (s) => s.providerId === 'imported' && s.task === 'water_uninhabited'
      )
    ).toMatchObject({
      evaluated: 1,
      falsePositive: 1,
      correct: 0,
      malformed: 0
    })

    const contradictoryArchive: RunArchive = {
      ...baseArchive,
      providerRuns: [
        {
          provider: importedProvider,
          records: [
            {
              caseId: 'mid_atlantic',
              response: {
                status: 'empty',
                countryCode: null,
                municipality: null,
                locality: null,
                returnedCoordinate: { latitude: 42.36, longitude: -71.06 },
                featureType: 'city',
                providerFeatureId: 'city_1'
              }
            }
          ]
        }
      ]
    }
    const contradictoryPath = join(dir, 'contradictory-empty.json')
    await writeFile(contradictoryPath, JSON.stringify(contradictoryArchive))

    const storedContradictory = await replayArchive({
      archivePath: contradictoryPath,
      repoRoot: REPO_ROOT
    })
    expect(
      storedContradictory.summaries.find(
        (s) => s.providerId === 'imported' && s.task === 'water_uninhabited'
      )
    ).toMatchObject({
      evaluated: 0,
      malformed: 1,
      correct: 0,
      falsePositive: 0
    })

    const numericEmptyPayloads: readonly {
      readonly label: string
      readonly extra: Readonly<Record<string, unknown>>
    }[] = [
      { label: 'numeric-house-number', extra: { houseNumber: 181 } },
      { label: 'numeric-postal-code', extra: { postalCode: 90401 } },
      { label: 'numeric-provider-feature-id', extra: { providerFeatureId: 123 } },
      { label: 'numeric-municipality', extra: { municipality: 123 } }
    ]

    for (const variant of numericEmptyPayloads) {
      const variantPath = join(dir, `contradictory-${variant.label}.json`)
      await writeFile(
        variantPath,
        JSON.stringify({
          ...baseArchive,
          providerRuns: [
            {
              provider: importedProvider,
              records: [
                {
                  caseId: 'mid_atlantic',
                  response: {
                    status: 'empty',
                    countryCode: null,
                    municipality: null,
                    locality: null,
                    ...variant.extra
                  }
                }
              ]
            }
          ]
        })
      )
      const replayedVariant = await replayArchive({
        archivePath: variantPath,
        repoRoot: REPO_ROOT
      })
      expect(
        replayedVariant.summaries.find(
          (s) => s.providerId === 'imported' && s.task === 'water_uninhabited'
        )
      ).toMatchObject({
        evaluated: 0,
        malformed: 1,
        correct: 0,
        falsePositive: 0
      })
      expect(
        replayedVariant.providerRuns[0]?.records[0]?.response.error
      ).toBeTruthy()
    }

    const numericOkPath = join(dir, 'numeric-ok-fields.json')
    await writeFile(
      numericOkPath,
      JSON.stringify({
        ...baseArchive,
        evaluatedTasks: ['municipality'],
        providerRuns: [
          {
            provider: { ...importedProvider, supportedTasks: ['municipality'] },
            records: [
              {
                caseId: 'haneda',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  postalCode: 90401,
                  houseNumber: 181,
                  providerFeatureId: 123
                }
              },
              {
                caseId: 'shibuya',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 123,
                  locality: 'Santa Monica'
                }
              },
              {
                caseId: 'paris_cdg',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  houseNumber: -1
                }
              },
              {
                caseId: 'newark_ewr',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  houseNumber: ['181']
                }
              },
              {
                caseId: 'mit_cambridge',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  returnedCoordinate: 'invalid'
                }
              },
              {
                caseId: 9007199254740991,
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  providerFeatureId: 9007199254740991
                }
              },
              {
                caseId: 'unsafe_feature_id',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  providerFeatureId: 9007199254740992
                }
              },
              {
                caseId: 'unsafe_house_number',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  houseNumber: 9007199254740992
                }
              },
              {
                caseId: 'float_postal_code',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Santa Monica',
                  locality: 'Santa Monica',
                  postalCode: 90401.5
                }
              }
            ]
          }
        ]
      })
    )
    const numericOkReport = await replayArchive({
      archivePath: numericOkPath,
      repoRoot: REPO_ROOT
    })
    const parsedRecords = numericOkReport.providerRuns[0]?.records ?? []
    expect(parsedRecords.find((r) => r.caseId === 'haneda')?.response).toMatchObject({
      status: 'ok',
      postalCode: '90401',
      houseNumber: '181',
      providerFeatureId: '123'
    })
    expect(
      parsedRecords.find((r) => r.caseId === '9007199254740991')?.response
    ).toMatchObject({
      status: 'ok',
      providerFeatureId: '9007199254740991'
    })
    for (const invalidCaseId of [
      'shibuya',
      'paris_cdg',
      'newark_ewr',
      'mit_cambridge'
    ]) {
      const rec = parsedRecords.find((r) => r.caseId === invalidCaseId)
      expect(rec?.response.status).toBe('malformed')
      expect(rec?.response.error).toBeTruthy()
    }
    expect(
      parsedRecords.find((r) => r.caseId === 'unsafe_feature_id')?.response
    ).toMatchObject({
      status: 'malformed',
      error:
        'Archived response field "providerFeatureId" must be a string, safe integer, or null'
    })
    expect(
      parsedRecords.find((r) => r.caseId === 'unsafe_house_number')?.response
    ).toMatchObject({
      status: 'malformed',
      error:
        'Archived response field "houseNumber" must be a string, non-negative safe integer, or null'
    })
    expect(
      parsedRecords.find((r) => r.caseId === 'float_postal_code')?.response
    ).toMatchObject({
      status: 'malformed',
      error:
        'Archived response field "postalCode" must be a string, non-negative safe integer, or null'
    })

    const unsafeCaseIdPath = join(dir, 'unsafe-case-id.json')
    await writeFile(
      unsafeCaseIdPath,
      JSON.stringify({
        ...baseArchive,
        evaluatedTasks: ['municipality'],
        providerRuns: [
          {
            provider: { ...importedProvider, supportedTasks: ['municipality'] },
            records: [
              {
                caseId: 9007199254740992,
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Boston',
                  locality: 'Boston'
                }
              }
            ]
          }
        ]
      })
    )
    await expect(
      replayArchive({ archivePath: unsafeCaseIdPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow(
      'Unsafe numeric caseId (9007199254740992) in archived provider "imported": identifiers outside JavaScript safe integer range must be strings'
    )

    const duplicateCaseIdPath = join(dir, 'duplicate-case-id.json')
    await writeFile(
      duplicateCaseIdPath,
      JSON.stringify({
        ...baseArchive,
        evaluatedTasks: ['municipality'],
        providerRuns: [
          {
            provider: { ...importedProvider, supportedTasks: ['municipality'] },
            records: [
              {
                caseId: 42,
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Boston',
                  locality: 'Boston'
                }
              },
              {
                caseId: '42',
                response: {
                  status: 'ok',
                  countryCode: 'US',
                  municipality: 'Cambridge',
                  locality: 'Cambridge'
                }
              }
            ]
          }
        ]
      })
    )
    await expect(
      replayArchive({ archivePath: duplicateCaseIdPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Duplicate caseId "42" in archived provider "imported"')
  })

  test('preserves archived v2.2.0 provenance and surfaces effective v2.3.0 extraction rule on renormalized Photon replay', async () => {
    const suite = await resolveSuite(
      'us-ma-cambridge-somerville-addresses',
      REPO_ROOT
    )
    const dir = await mkdtemp(join(tmpdir(), 'rgb-replay-provenance-'))
    TEMP_DIRS.push(dir)

    const archivedPhotonRule =
      'municipality=properties.city (or properties.name when osm_value=city|town|village); locality=municipality; street=properties.street; houseNumber=properties.housenumber'

    const v220Archive: RunArchive = {
      schemaVersion: '2.0.0',
      generatedAt: '2026-12-18T00:00:00.000Z',
      scoringProfile: 'authoritative',
      scoringSpecVersion: '2.2.0',
      evaluatedTasks: ['address_recovery'],
      suite: {
        id: suite.manifest.id,
        version: suite.manifest.version,
        collection: suite.manifest.collection,
        geography: suite.manifest.geography,
        manifestSha256: suite.manifestSha256,
        casesSha256: suite.casesSha256,
        referenceConfigSha256: suite.referenceConfigSha256,
        caseCount: suite.cases.length,
        tasks: suite.manifest.tasks
      },
      providerRuns: [
        {
          provider: {
            id: 'photon',
            label: 'Photon (public)',
            kind: 'hosted',
            deploymentScale: 'small_sample_only',
            configVersion: '2.0.0',
            extractionRuleVersion: '2.2.0',
            extractionRule: archivedPhotonRule,
            supportedTasks: ['street', 'address', 'address_recovery'],
            algorithmNote: 'test'
          },
          records: [
            {
              caseId: '3627289_25m',
              response: {
                status: 'ok',
                countryCode: 'US',
                municipality: 'Cambridge',
                locality: 'Cambridge',
                postalCode: '02139',
                raw: {
                  type: 'FeatureCollection',
                  features: [
                    {
                      type: 'Feature',
                      properties: {
                        osm_type: 'W',
                        osm_id: 507869712,
                        osm_key: 'highway',
                        osm_value: 'secondary',
                        type: 'street',
                        name: 'Columbia Street',
                        city: 'Cambridge',
                        state: 'Massachusetts',
                        postcode: '02139',
                        countrycode: 'US'
                      },
                      geometry: {
                        type: 'Point',
                        coordinates: [-71.0986559, 42.3655878]
                      }
                    }
                  ]
                }
              }
            }
          ]
        },
        {
          provider: {
            id: 'cities500',
            label: 'GeoNames cities500',
            kind: 'offline',
            deploymentScale: 'local',
            configVersion: '2.0.0',
            supportedTasks: ['country', 'municipality', 'locality'],
            algorithmNote: 'offline nearest-neighbor'
          },
          records: [
            {
              caseId: '3627289_25m',
              response: {
                status: 'ok',
                countryCode: 'US',
                municipality: 'Cambridge',
                locality: 'Cambridge'
              }
            }
          ]
        }
      ]
    }

    const archivePath = join(dir, 'photon-v220.json')
    await writeFile(archivePath, JSON.stringify(v220Archive))

    const renormalizedReport = await replayArchive({
      archivePath,
      repoRoot: REPO_ROOT,
      allowSuiteMismatch: true,
      renormalizeRaw: true
    })

    const photonRun = renormalizedReport.providerRuns.find(
      (run) => run.provider.id === 'photon'
    )
    expect(photonRun?.records[0]?.response.street).toBe('Columbia Street')
    expect(photonRun?.provider.extractionRuleVersion).toBe('2.2.0')
    expect(photonRun?.provider.extractionRule).toBe(archivedPhotonRule)
    expect(photonRun?.provider.renormalized).toBe(true)
    expect(photonRun?.provider.effectiveExtractionRuleVersion).toBe('2.3.0')
    expect(photonRun?.provider.effectiveExtractionRule).toContain(
      '(or properties.name when type=street)'
    )

    const offlineRun = renormalizedReport.providerRuns.find(
      (run) => run.provider.id === 'cities500'
    )
    expect(offlineRun?.provider.renormalized).toBeUndefined()
    expect(offlineRun?.provider.effectiveExtractionRuleVersion).toBeUndefined()
    expect(offlineRun?.provider.effectiveExtractionRule).toBeUndefined()

    const terminal = formatTerminalReport(renormalizedReport)
    expect(terminal).toContain(
      'Renormalized providers (archived provenance -> effective extraction rule):'
    )
    expect(terminal).toContain(
      `  - photon: archived 2.2.0 (${archivedPhotonRule}) -> effective 2.3.0 (${photonRun?.provider.effectiveExtractionRule})`
    )
    expect(terminal).not.toContain('  - cities500:')

    const markdown = formatMarkdownReport(renormalizedReport)
    expect(markdown).toContain('- **Renormalized extraction rules:**')
    expect(markdown).toContain(
      `  - \`photon\`: archived \`2.2.0\` (\`${archivedPhotonRule}\`) -> effective \`2.3.0\` (\`${photonRun?.provider.effectiveExtractionRule}\`)`
    )
    expect(markdown).not.toContain('  - `cities500`:')

    const storedReport = await replayArchive({
      archivePath,
      repoRoot: REPO_ROOT,
      allowSuiteMismatch: true
    })
    const storedPhoton = storedReport.providerRuns.find(
      (run) => run.provider.id === 'photon'
    )
    expect(storedPhoton?.records[0]?.response.street).toBeUndefined()
    expect(storedPhoton?.provider.renormalized).toBeUndefined()
    expect(formatTerminalReport(storedReport)).not.toContain(
      'Renormalized providers'
    )
    expect(formatMarkdownReport(storedReport)).not.toContain(
      'Renormalized extraction rules'
    )
  })

  test('rejects blank latitude or longitude cells in v2 and historical CSVs instead of coercing to zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-blank-coords-'))
    TEMP_DIRS.push(dir)

    const v2CsvPath = join(dir, 'cases.csv')
    await writeFile(v2CsvPath, 'id,latitude,longitude\nc1,,10\n')
    const v2ManifestPath = join(dir, 'suite.json')
    await writeFile(
      v2ManifestPath,
      JSON.stringify({
        id: 'blank-coord-test',
        version: '1.0.0',
        title: 'Blank coordinate test',
        description: 'Rejects blank coordinates',
        collection: 'adversarial',
        geography: 'test',
        tasks: ['country'],
        defaultScoringProfile: 'authoritative',
        casesFile: 'cases.csv',
        casesFormat: 'v2-csv',
        referenceSources: ['synthetic']
      })
    )
    await expect(loadSuiteFromManifest(v2ManifestPath)).rejects.toThrow(
      'Invalid coordinates for case "c1"'
    )

    const histCsvPath = join(dir, 'historical.csv')
    await writeFile(
      histCsvPath,
      'place,latitude,longitude,expected_city,expected_country,category,notes\np1,,10,Boston,US,adjacent_city,\n'
    )
    await expect(loadCoordinates(histCsvPath)).rejects.toThrow(
      'Invalid number for p1.latitude'
    )
  })
})

describe('address scoring, admin levels, and confidence interval gating', () => {
  test('rejects wrong-jurisdiction addresses and separates street-only abstentions from wrong buildings', () => {
    const item: BenchmarkCase = {
      id: 'cambridge_15_main',
      latitude: 42.36,
      longitude: -71.09,
      category: 'address_building',
      collection: 'adversarial',
      expected: {
        countryCode: 'US',
        municipality: 'Cambridge',
        street: 'Main Street',
        houseNumber: '15'
      },
      notes: ''
    }

    const wrongJurisdiction = scoreCaseForTask(
      item,
      {
        status: 'ok',
        countryCode: 'CA',
        municipality: 'Toronto',
        locality: 'Toronto',
        street: 'Main St',
        houseNumber: '15'
      },
      'address',
      true
    )
    expect(wrongJurisdiction.outcome).toBe('incorrect')
    expect(wrongJurisdiction.reason).toContain('Wrong country')

    const streetOnly = scoreCaseForTask(
      item,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Main St',
        houseNumber: null
      },
      'address',
      true
    )
    expect(streetOnly.outcome).toBe('abstention')
    expect(streetOnly.streetMatched).toBe(true)
    expect(streetOnly.wrongBuilding).toBe(false)

    const wrongBuilding = scoreCaseForTask(
      item,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Main St',
        houseNumber: '17'
      },
      'address',
      true
    )
    expect(wrongBuilding.outcome).toBe('incorrect')
    expect(wrongBuilding.wrongBuilding).toBe(true)
    expect(wrongBuilding.reason).toBe(
      'Correct street (Main Street), house-number mismatch: expected 15, got 17'
    )

    // Missing required jurisdiction must produce abstention, not pass.
    const missingJurisdictionAddr = scoreCaseForTask(
      {
        ...item,
        expected: { ...item.expected, postalCode: '02139' }
      },
      {
        status: 'ok',
        countryCode: null,
        municipality: null,
        locality: null,
        postalCode: '02139',
        street: 'Main St',
        houseNumber: '15'
      },
      'address',
      true
    )
    expect(missingJurisdictionAddr.outcome).toBe('abstention')

    const missingJurisdictionStreet = scoreCaseForTask(
      item,
      {
        status: 'ok',
        countryCode: null,
        municipality: null,
        locality: null,
        street: 'Main St'
      },
      'street',
      true
    )
    expect(missingJurisdictionStreet.outcome).toBe('abstention')

    const missingJurisdictionPostal = scoreCaseForTask(
      {
        ...item,
        expected: { ...item.expected, postalCode: '02139' }
      },
      {
        status: 'ok',
        countryCode: null,
        municipality: null,
        locality: null,
        postalCode: '02139'
      },
      'postal_code',
      true
    )
    expect(missingJurisdictionPostal.outcome).toBe('abstention')

    // Locality-only response (municipality: null) must abstain on municipality, street, address, and address_recovery.
    const localityOnlyResponse = {
      status: 'ok' as const,
      countryCode: 'US',
      municipality: null,
      locality: 'Cambridge',
      street: 'Main St',
      houseNumber: '15'
    }
    const recoveryItem: BenchmarkCase = {
      ...item,
      expected: {
        ...item.expected,
        recoveryCountryCode: 'US',
        recoveryMunicipality: 'Cambridge',
        recoveryStreet: 'Main Street',
        recoveryHouseNumber: '15'
      }
    }
    const localityOnlyMuni = scoreCaseForTask(
      item,
      localityOnlyResponse,
      'municipality',
      true
    )
    expect(localityOnlyMuni.outcome).toBe('abstention')
    expect(localityOnlyMuni.reason).toBe(
      'Missing municipality: expected Cambridge, got null'
    )
    for (const task of ['street', 'address', 'address_recovery'] as const) {
      const scored = scoreCaseForTask(
        recoveryItem,
        localityOnlyResponse,
        task,
        true
      )
      expect(scored.outcome).toBe('abstention')
      expect(scored.reason).toBe(
        'Missing municipality required to verify jurisdiction (expected Cambridge)'
      )
    }

    // Missing or conflicting countryCode must produce abstention / incorrect on municipality, locality, and admin_hierarchy.
    const countryGatedCase: BenchmarkCase = {
      id: 'country_gated',
      latitude: 42.36,
      longitude: -71.09,
      category: 'general',
      collection: 'adversarial',
      expected: {
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        adminHierarchy: {
          admin1: 'Massachusetts',
          admin2: 'Middlesex County'
        }
      },
      notes: ''
    }
    const missingCountryResp = {
      status: 'ok' as const,
      countryCode: null,
      municipality: 'Cambridge',
      locality: 'Cambridge',
      adminHierarchy: {
        admin1: 'Massachusetts',
        admin2: 'Middlesex County'
      }
    }
    const wrongCountryResp = {
      status: 'ok' as const,
      countryCode: 'CA',
      municipality: 'Cambridge',
      locality: 'Cambridge',
      adminHierarchy: {
        admin1: 'Massachusetts',
        admin2: 'Middlesex County'
      }
    }

    for (const task of ['municipality', 'locality'] as const) {
      const missing = scoreCaseForTask(
        countryGatedCase,
        missingCountryResp,
        task,
        true
      )
      expect(missing.outcome).toBe('abstention')
      expect(missing.reason).toBe(
        'Missing country code required to verify jurisdiction (expected US)'
      )

      const mismatch = scoreCaseForTask(
        countryGatedCase,
        wrongCountryResp,
        task,
        true
      )
      expect(mismatch.outcome).toBe('incorrect')
      expect(mismatch.expectedValue).toBe('Cambridge (US)')
      expect(mismatch.actualValue).toBe('Cambridge (CA)')
      expect(mismatch.reason).toBe('Wrong country: expected US, got CA')
    }

    const adminMissingCountry = scoreCaseForTask(
      countryGatedCase,
      missingCountryResp,
      'admin_hierarchy',
      true
    )
    expect(adminMissingCountry.outcome).toBe('abstention')
    expect(adminMissingCountry.levelResults).toBeUndefined()
    expect(adminMissingCountry.reason).toBe(
      'Missing country code required to verify jurisdiction (expected US)'
    )

    const adminWrongCountry = scoreCaseForTask(
      countryGatedCase,
      wrongCountryResp,
      'admin_hierarchy',
      true
    )
    expect(adminWrongCountry.outcome).toBe('incorrect')
    expect(adminWrongCountry.levelResults).toBeUndefined()
    expect(adminWrongCountry.reason).toBe('Wrong country: expected US, got CA')
  })

  test('scores multi-number reference points accurately and distinguishes ambiguous matches from wrong buildings', () => {
    const duplexCase: BenchmarkCase = {
      id: 'vincent_duplex',
      latitude: 42.3878,
      longitude: -71.1257,
      category: 'address_building',
      collection: 'adversarial',
      expected: {
        countryCode: 'US',
        municipality: 'Cambridge',
        street: 'VINCENT STREET',
        houseNumber: '23|25',
        validAddresses: [
          { houseNumber: '23', street: 'VINCENT STREET' },
          { houseNumber: '25', street: 'VINCENT STREET' }
        ]
      },
      notes: ''
    }

    const bothNumbers = scoreCaseForTask(
      duplexCase,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Vincent Street',
        houseNumber: '23;25'
      },
      'address',
      true
    )
    expect(bothNumbers.outcome).toBe('correct')
    expect(bothNumbers.wrongBuilding).toBe(false)
    expect(bothNumbers.ambiguousAddress).toBe(false)

    const partialOverlap = scoreCaseForTask(
      duplexCase,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Vincent Street',
        houseNumber: '23;29'
      },
      'address',
      true
    )
    expect(partialOverlap.outcome).toBe('incorrect')
    expect(partialOverlap.ambiguousAddress).toBe(true)
    expect(partialOverlap.wrongBuilding).toBe(false)

    const numericRange = scoreCaseForTask(
      duplexCase,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Vincent Street',
        houseNumber: '21-25'
      },
      'address',
      true
    )
    expect(numericRange.outcome).toBe('incorrect')
    expect(numericRange.ambiguousAddress).toBe(true)
    expect(numericRange.wrongBuilding).toBe(false)
    expect(numericRange.reason).toBe(
      'Ambiguous house-number range: got "21-25" spanning valid number(s) 23, 25 (expected 23 / 25)'
    )

    const wrongBldg = scoreCaseForTask(
      duplexCase,
      {
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        street: 'Vincent Street',
        houseNumber: '29'
      },
      'address',
      true
    )
    expect(wrongBldg.outcome).toBe('incorrect')
    expect(wrongBldg.wrongBuilding).toBe(true)
    expect(wrongBldg.ambiguousAddress).toBe(false)
  })

  test('computes per-level admin_hierarchy breakdown and limits Wilson CIs to representative suites', () => {
    const cases: BenchmarkCase[] = [
      {
        id: 'a1',
        latitude: 42.36,
        longitude: -71.09,
        category: 'general',
        collection: 'representative',
        expected: {
          adminHierarchy: {
            admin1: 'Massachusetts',
            admin2: 'Middlesex County',
            admin3: 'Cambridge'
          }
        },
        notes: ''
      }
    ]
    const run: ProviderRunArchive = {
      provider: {
        id: 'mock',
        label: 'Mock',
        kind: 'hosted',
        deploymentScale: 'batch_capable',
        configVersion: '2.0.0',
        supportedTasks: ['admin_hierarchy'],
        algorithmNote: 'test'
      },
      records: [
        {
          caseId: 'a1',
          response: {
            status: 'ok',
            countryCode: 'US',
            municipality: 'Cambridge',
            locality: 'Cambridge',
            adminHierarchy: {
              admin1: 'Massachusetts',
              admin2: 'Suffolk County',
              admin3: 'Cambridge'
            }
          }
        }
      ]
    }

    const repSummary = summarizeProviderForTask(
      run,
      cases,
      'admin_hierarchy',
      'representative'
    )
    expect(repSummary.wilsonCi95).not.toBeNull()
    expect(repSummary.byAdminLevel).toEqual([
      { level: 'admin1', evaluated: 1, correct: 1, accuracyPct: 100 },
      { level: 'admin2', evaluated: 1, correct: 0, accuracyPct: 0 },
      { level: 'admin3', evaluated: 1, correct: 1, accuracyPct: 100 }
    ])

    const advSummary = summarizeProviderForTask(
      run,
      cases,
      'admin_hierarchy',
      'adversarial'
    )
    expect(advSummary.wilsonCi95).toBeNull()
  })

  test('normalizes place names and street abbreviations accurately', () => {
    expect(normalizePlaceName('Ciudad Juárez')).toBe('ciudad juarez')
    expect(normalizePlaceName('パリ')).toBe('パリ')
    expect(citiesMatch('New York City', 'New York')).toBe(true)
    expect(citiesMatch('Tokyo', 'Shibuya')).toBe(false)
    expect(normalizeStreetName('N Main St.')).toBe('north main street')
  })
})

describe('boundary transects and authentic MassGIS address perturbation', () => {
  test('rejects polygons separated by a gap and records actual measured boundary distances', () => {
    // Two polygons separated by a ~4m gap along longitude (-71.10000 vs -71.09995)
    const gapPolyA: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.14, 42.35],
          [-71.10, 42.35],
          [-71.10, 42.39],
          [-71.14, 42.39],
          [-71.14, 42.35]
        ]
      ]
    }
    const gapPolyB: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.09995, 42.35],
          [-71.06, 42.35],
          [-71.06, 42.39],
          [-71.09995, 42.39],
          [-71.09995, 42.35]
        ]
      ]
    }
    const gappedPolygons: NamedPolygonFeature[] = [
      {
        id: 'A',
        name: 'WestTown',
        countryCode: 'US',
        properties: {},
        geometry: gapPolyA,
        bbox: computeGeometryBbox(gapPolyA)
      },
      {
        id: 'B',
        name: 'EastTown',
        countryCode: 'US',
        properties: {},
        geometry: gapPolyB,
        bbox: computeGeometryBbox(gapPolyB)
      }
    ]

    expect(() =>
      generateBoundaryTransectCases(gappedPolygons, {
        suiteId: 'gapped',
        suiteVersion: '1.0.0',
        geography: 'test',
        referenceSource: 'Synthetic gap test',
        distancesM: [10, 25],
        positionalUncertaintyM: 7
      })
    ).toThrow('Generated 0 boundary transect cases')

    // Genuinely touching polygons sharing longitude -71.10
    const touchingB: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.10, 42.35],
          [-71.06, 42.35],
          [-71.06, 42.39],
          [-71.10, 42.39],
          [-71.10, 42.35]
        ]
      ]
    }
    const touchingPolygons: NamedPolygonFeature[] = [
      gappedPolygons[0]!,
      {
        id: 'B',
        name: 'EastTown',
        countryCode: 'US',
        properties: {},
        geometry: touchingB,
        bbox: computeGeometryBbox(touchingB)
      }
    ]

    const cases = generateBoundaryTransectCases(touchingPolygons, {
      suiteId: 'touching',
      suiteVersion: '1.0.0',
      geography: 'test',
      referenceSource: 'Synthetic touching test',
      distancesM: [10, 25, 100],
      positionalUncertaintyM: 15,
      maxStations: 1,
      seed: 42
    })
    expect(cases).toHaveLength(4)
    for (const item of cases) {
      expect(item.boundaryDistanceM).toBeGreaterThan(15)
      if (item.expected.municipality === 'WestTown') {
        expect(pointInGeometry(item.longitude, item.latitude, gapPolyA)).toBe(true)
      } else {
        expect(pointInGeometry(item.longitude, item.latitude, touchingB)).toBe(true)
      }
    }

    // Two polygons touching at a single vertex (-71.10, 42.37) must generate 0 cases in either order.
    const vertexA: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.14, 42.35],
          [-71.10, 42.35],
          [-71.10, 42.37],
          [-71.14, 42.37],
          [-71.14, 42.35]
        ]
      ]
    }
    const vertexB: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-71.10, 42.37],
          [-71.06, 42.37],
          [-71.06, 42.39],
          [-71.10, 42.39],
          [-71.10, 42.37]
        ]
      ]
    }
    const vertexPair: NamedPolygonFeature[] = [
      {
        id: 'VA',
        name: 'SouthWest',
        countryCode: 'US',
        properties: {},
        geometry: vertexA,
        bbox: computeGeometryBbox(vertexA)
      },
      {
        id: 'VB',
        name: 'NorthEast',
        countryCode: 'US',
        properties: {},
        geometry: vertexB,
        bbox: computeGeometryBbox(vertexB)
      }
    ]
    expect(() =>
      generateBoundaryTransectCases(vertexPair, {
        suiteId: 'vertex-contact',
        suiteVersion: '1.0.0',
        geography: 'test',
        referenceSource: 'Single-vertex contact',
        distancesM: [25],
        seed: 1
      })
    ).toThrow('Generated 0 boundary transect cases')
    expect(() =>
      generateBoundaryTransectCases([...vertexPair].reverse(), {
        suiteId: 'vertex-contact-rev',
        suiteVersion: '1.0.0',
        geography: 'test',
        referenceSource: 'Single-vertex contact reversed',
        distancesM: [25],
        seed: 1
      })
    ).toThrow('Generated 0 boundary transect cases')
  })

  test('discovers enclave interior hole-ring boundaries identically in either polygon order', () => {
    const holeRing: readonly (readonly [number, number])[] = [
      [-122.24, 37.82],
      [-122.22, 37.82],
      [-122.22, 37.83],
      [-122.24, 37.83],
      [-122.24, 37.82]
    ]
    const oaklandGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [-122.28, 37.79],
          [-122.18, 37.79],
          [-122.18, 37.86],
          [-122.28, 37.86],
          [-122.28, 37.79]
        ],
        holeRing
      ]
    }
    const piedmontGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [holeRing]
    }
    const oakland: NamedPolygonFeature = {
      id: 'oak',
      name: 'Oakland',
      countryCode: 'US',
      properties: {},
      geometry: oaklandGeom,
      bbox: computeGeometryBbox(oaklandGeom)
    }
    const piedmont: NamedPolygonFeature = {
      id: 'pie',
      name: 'Piedmont',
      countryCode: 'US',
      properties: {},
      geometry: piedmontGeom,
      bbox: computeGeometryBbox(piedmontGeom)
    }

    const opts = {
      suiteId: 'enclave-test',
      suiteVersion: '1.0.0',
      geography: 'us-ca',
      referenceSource: 'Synthetic enclave test',
      distancesM: [25, 100],
      maxStations: 4,
      seed: 7
    }
    const forward = generateBoundaryTransectCases([oakland, piedmont], opts)
    const reversed = generateBoundaryTransectCases([piedmont, oakland], opts)
    expect(forward.length).toBeGreaterThan(0)
    expect(reversed).toEqual(forward)
    for (const item of forward) {
      if (item.expected.municipality === 'Oakland') {
        expect(pointInGeometry(item.longitude, item.latitude, oaklandGeom)).toBe(true)
        expect(pointInGeometry(item.longitude, item.latitude, piedmontGeom)).toBe(false)
      } else {
        expect(item.expected.municipality).toBe('Piedmont')
        expect(pointInGeometry(item.longitude, item.latitude, piedmontGeom)).toBe(true)
        expect(pointInGeometry(item.longitude, item.latitude, oaklandGeom)).toBe(false)
      }
    }
  })

  test('groups co-located multi-address records deterministically regardless of input record order', async () => {
    const extractPath = resolve(
      REPO_ROOT,
      'suites/us-ma-cambridge-somerville-addresses/source-extract.geojson'
    )
    const points = await loadAddressPointFeatures(extractPath)
    const forward = generateAddressPerturbationCases(points, {
      suiteId: 'order-check',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'MassGIS',
      distancesM: [0, 25],
      maxSourcePoints: 12,
      defaultCountryCode: 'US',
      seed: 20261219
    })
    const reversed = generateAddressPerturbationCases([...points].reverse(), {
      suiteId: 'order-check',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'MassGIS',
      distancesM: [0, 25],
      maxSourcePoints: 12,
      defaultCountryCode: 'US',
      seed: 20261219
    })
    expect(reversed).toEqual(forward)

    const chester = forward.find(
      (c) => c.perturbationDistanceM === 0 && c.expected.street === 'CHESTER STREET'
    )
    expect(chester?.expected.validAddresses?.map((a) => a.houseNumber)).toEqual([
      '6',
      '6A'
    ])
  })

  test('rejects conflicting co-located groups, canonicalizes mixed centroid/sub-1e-6 records, and prioritizes LINZ town_city', () => {
    const conflictingMuniPoints = [
      {
        id: 'm1',
        latitude: 42.375,
        longitude: -71.105,
        properties: {
          FULL_NUM: '10',
          STREETNAME: 'Main St',
          GEOGRAPHIC_TOWN: 'CAMBRIDGE',
          POSTCODE: '02138'
        }
      },
      {
        id: 'm2',
        latitude: 42.375,
        longitude: -71.105,
        properties: {
          FULL_NUM: '10',
          STREETNAME: 'Main St',
          GEOGRAPHIC_TOWN: 'SOMERVILLE',
          POSTCODE: '02138'
        }
      }
    ]
    expect(() =>
      generateAddressPerturbationCases(conflictingMuniPoints, {
        suiteId: 'conflict-muni',
        suiteVersion: '1.0.0',
        geography: 'us-ma',
        referenceSource: 'Conflict test',
        distancesM: [0]
      })
    ).toThrow(
      'Generated 0 address perturbation cases: rejected 1 co-located coordinate group(s) with conflicting municipality or postal code values'
    )

    const conflictingPostalPoints = [
      {
        id: 'p1',
        latitude: 42.376,
        longitude: -71.106,
        properties: {
          FULL_NUM: '20',
          STREETNAME: 'Oak St',
          GEOGRAPHIC_TOWN: 'CAMBRIDGE',
          POSTCODE: '02138'
        }
      },
      {
        id: 'p2',
        latitude: 42.376,
        longitude: -71.106,
        properties: {
          FULL_NUM: '20',
          STREETNAME: 'Oak St',
          GEOGRAPHIC_TOWN: 'CAMBRIDGE',
          POSTCODE: '02143'
        }
      }
    ]
    expect(() =>
      generateAddressPerturbationCases(conflictingPostalPoints, {
        suiteId: 'conflict-postal',
        suiteVersion: '1.0.0',
        geography: 'us-ma',
        referenceSource: 'Conflict test',
        distancesM: [0]
      })
    ).toThrow(
      'Generated 0 address perturbation cases: rejected 1 co-located coordinate group(s) with conflicting municipality or postal code values'
    )

    // Mixed BC/BEP codes, sub-1e-6 coordinate differences, and differing street casing must canonicalize identically in both orders.
    const mixedPoints = [
      {
        id: 'rec_b',
        latitude: 42.3700004,
        longitude: -71.1000004,
        properties: {
          FULL_NUM: '15',
          STREETNAME: 'Main Street',
          GEOGRAPHIC_TOWN: 'CAMBRIDGE',
          POSTCODE: '02139',
          POINT_TYPE: 'BC'
        }
      },
      {
        id: 'rec_a',
        latitude: 42.3700001,
        longitude: -71.1000001,
        properties: {
          FULL_NUM: '15',
          STREETNAME: 'MAIN STREET',
          GEOGRAPHIC_TOWN: 'CAMBRIDGE',
          POSTCODE: '02139',
          POINT_TYPE: 'BEP'
        }
      }
    ]
    const mixedOpts = {
      suiteId: 'mixed-canon',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'Mixed canonicalization test',
      distancesM: [0],
      defaultCountryCode: 'US',
      seed: 1
    }
    const mixedForward = generateAddressPerturbationCases(mixedPoints, mixedOpts)
    const mixedReversed = generateAddressPerturbationCases(
      [...mixedPoints].reverse(),
      mixedOpts
    )
    expect(mixedReversed).toEqual(mixedForward)
    expect(mixedForward).toHaveLength(1)
    expect(mixedForward[0]?.centroidType).toBe('entrance')
    expect(mixedForward[0]?.latitude).toBe(42.3700001)
    expect(mixedForward[0]?.longitude).toBe(-71.1000001)
    expect(mixedForward[0]?.expected.street).toBe('Main Street')

    // LINZ New Zealand urban records prioritize town_city over suburb_locality, falling back when town_city is empty.
    const linzPoints = [
      {
        id: 'nz_urban',
        latitude: -41.2924,
        longitude: 174.7787,
        properties: {
          address_number: '100',
          road_name: 'Cuba Street',
          suburb_locality: 'Te Aro',
          town_city: 'Wellington'
        }
      },
      {
        id: 'nz_rural',
        latitude: -41.35,
        longitude: 174.82,
        properties: {
          address_number: '5',
          road_name: 'Coast Road',
          suburb_locality: 'Te Aro',
          town_city: ''
        }
      }
    ]
    const linzCases = generateAddressPerturbationCases(linzPoints, {
      suiteId: 'nz-linz',
      suiteVersion: '1.0.0',
      geography: 'nz',
      referenceSource: 'LINZ',
      distancesM: [0],
      defaultCountryCode: 'NZ',
      seed: 1
    })
    expect(linzCases.find((c) => c.sourcePointId === 'nz_urban')?.expected.municipality).toBe(
      'Wellington'
    )
    expect(linzCases.find((c) => c.sourcePointId === 'nz_rural')?.expected.municipality).toBe(
      'Te Aro'
    )
  })

  test('ingests authentic MassGIS Basic Address Points and MAD FeatureServer schemas with BC/BEP/PC codes', async () => {
    expect(classifyCentroidType('BC')).toBe('building')
    expect(classifyCentroidType('BEP')).toBe('entrance')
    expect(classifyCentroidType('PC')).toBe('parcel')

    const basicPoints = await loadAddressPointFeatures(
      resolve(REPO_ROOT, 'tests/fixtures/massgis-basic-extract.geojson')
    )
    expect(basicPoints).toHaveLength(6)
    expect(basicPoints[0]?.id).not.toMatch(/^addr_/)

    const basicCases = generateAddressPerturbationCases(basicPoints, {
      suiteId: 'ma-basic-test',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'MassGIS Basic Address Points',
      distancesM: [0, 25],
      maxSourcePoints: 6,
      defaultCountryCode: 'US',
      seed: 1
    })
    expect(basicCases).toHaveLength(12)
    expect(basicCases.filter((c) => c.centroidType === 'building')).toHaveLength(4)
    expect(basicCases.filter((c) => c.centroidType === 'entrance')).toHaveLength(4)
    expect(basicCases.filter((c) => c.centroidType === 'parcel')).toHaveLength(4)

    // 0m cases carry authoritative expectations; 25m cases carry recovery expectations only.
    const exact = basicCases.filter((c) => c.perturbationDistanceM === 0)
    const perturbed = basicCases.filter((c) => c.perturbationDistanceM === 25)
    expect(exact.every((c) => c.expected.street !== undefined && c.expected.recoveryStreet === undefined)).toBe(true)
    expect(perturbed.every((c) => c.expected.recoveryStreet !== undefined && c.expected.street === undefined)).toBe(true)

    const madPoints = await loadAddressPointFeatures(
      resolve(REPO_ROOT, 'tests/fixtures/massgis-mad-extract.geojson')
    )
    const madCases = generateAddressPerturbationCases(madPoints, {
      suiteId: 'ma-mad-test',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'MassGIS Master Address Points',
      distancesM: [0],
      maxSourcePoints: 6,
      defaultCountryCode: 'US',
      seed: 1
    })
    expect(madCases).toHaveLength(6)

    expect(() =>
      generateAddressPerturbationCases(
        [{ id: 'bad', latitude: 42.36, longitude: -71.09, properties: {} }],
        {
          suiteId: 'empty',
          suiteVersion: '1.0.0',
          geography: 'us-ma',
          referenceSource: 'Empty test'
        }
      )
    ).toThrow('Generated 0 address perturbation cases')
  })

  test('emits unique non-Latin boundary transect case IDs that round-trip through suite loading', async () => {
    const westGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [139.66, 35.66],
          [139.7, 35.66],
          [139.7, 35.7],
          [139.66, 35.7],
          [139.66, 35.66]
        ]
      ]
    }
    const eastGeom: PolygonGeometry = {
      type: 'Polygon',
      coordinates: [
        [
          [139.7, 35.66],
          [139.74, 35.66],
          [139.74, 35.7],
          [139.7, 35.7],
          [139.7, 35.66]
        ]
      ]
    }

    const dir = await mkdtemp(join(tmpdir(), 'rgb-nonlatin-transects-'))
    TEMP_DIRS.push(dir)

    const numericIdPolygons: NamedPolygonFeature[] = [
      {
        id: '13113',
        name: '渋谷区',
        countryCode: 'JP',
        properties: {},
        geometry: westGeom,
        bbox: computeGeometryBbox(westGeom)
      },
      {
        id: '13104',
        name: '新宿区',
        countryCode: 'JP',
        properties: {},
        geometry: eastGeom,
        bbox: computeGeometryBbox(eastGeom)
      }
    ]
    const numericCases = generateBoundaryTransectCases(numericIdPolygons, {
      suiteId: 'jp-tokyo-numeric',
      suiteVersion: '1.0.0',
      geography: 'jp-tokyo',
      referenceSource: 'Synthetic Tokyo wards',
      distancesM: [25],
      maxStations: 1,
      seed: 42,
      defaultCountryCode: 'JP'
    })
    const { manifestPath: numManifestPath } = await writeGeneratedSuite(
      join(dir, 'numeric'),
      {
        id: 'jp-tokyo-numeric',
        version: '1.0.0',
        title: 'Tokyo numeric IDs',
        description: 'Non-Latin polygons with ASCII IDs',
        collection: 'adversarial',
        geography: 'jp-tokyo',
        tasks: ['country', 'municipality'],
        defaultScoringProfile: 'authoritative',
        casesFile: 'cases.csv',
        casesFormat: 'v2-csv',
        referenceSources: ['Synthetic Tokyo wards']
      },
      numericCases
    )
    const loadedNumeric = await loadSuiteFromManifest(numManifestPath)
    expect(loadedNumeric.cases).toHaveLength(2)
    expect(
      loadedNumeric.cases.find((c) => c.expected.municipality === '渋谷区')?.id
    ).toBe('13104__13113_1_13113_25m')
    expect(
      loadedNumeric.cases.find((c) => c.expected.municipality === '新宿区')?.id
    ).toBe('13104__13113_1_13104_25m')

    const unicodeIdPolygons: NamedPolygonFeature[] = [
      {
        id: '渋谷',
        name: '渋谷区',
        countryCode: 'JP',
        properties: {},
        geometry: westGeom,
        bbox: computeGeometryBbox(westGeom)
      },
      {
        id: '新宿',
        name: '新宿区',
        countryCode: 'JP',
        properties: {},
        geometry: eastGeom,
        bbox: computeGeometryBbox(eastGeom)
      }
    ]
    const unicodeCases = generateBoundaryTransectCases(unicodeIdPolygons, {
      suiteId: 'jp-tokyo-unicode',
      suiteVersion: '1.0.0',
      geography: 'jp-tokyo',
      referenceSource: 'Synthetic Tokyo wards',
      distancesM: [25],
      maxStations: 1,
      seed: 42,
      defaultCountryCode: 'JP'
    })
    const { manifestPath: uniManifestPath } = await writeGeneratedSuite(
      join(dir, 'unicode'),
      {
        id: 'jp-tokyo-unicode',
        version: '1.0.0',
        title: 'Tokyo Unicode IDs',
        description: 'Non-Latin polygons with Unicode IDs',
        collection: 'adversarial',
        geography: 'jp-tokyo',
        tasks: ['country', 'municipality'],
        defaultScoringProfile: 'authoritative',
        casesFile: 'cases.csv',
        casesFormat: 'v2-csv',
        referenceSources: ['Synthetic Tokyo wards']
      },
      unicodeCases
    )
    const loadedUnicode = await loadSuiteFromManifest(uniManifestPath)
    expect(loadedUnicode.cases).toHaveLength(2)
    expect(
      loadedUnicode.cases.find((c) => c.expected.municipality === '渋谷区')?.id
    ).toBe('新宿__渋谷_1_渋谷_25m')
    expect(
      loadedUnicode.cases.find((c) => c.expected.municipality === '新宿区')?.id
    ).toBe('新宿__渋谷_1_新宿_25m')
  })

  test('reads RFC 7946 feature-level id and content-hashes id-less address points invariantly to feature order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-rfc7946-'))
    TEMP_DIRS.push(dir)

    const topLevelFeatures = [
      {
        type: 'Feature',
        id: 'feat_1',
        geometry: { type: 'Point', coordinates: [-71.101, 42.371] },
        properties: { house_number: '11', street: 'Main St', city: 'Cambridge' }
      },
      {
        type: 'Feature',
        id: 'feat_2',
        geometry: { type: 'Point', coordinates: [-71.102, 42.372] },
        properties: { house_number: '12', street: 'Main St', city: 'Cambridge' }
      },
      {
        type: 'Feature',
        id: 'feat_3',
        geometry: { type: 'Point', coordinates: [-71.103, 42.373] },
        properties: { house_number: '13', street: 'Main St', city: 'Cambridge' }
      },
      {
        type: 'Feature',
        id: 'feat_4',
        geometry: { type: 'Point', coordinates: [-71.104, 42.374] },
        properties: { house_number: '14', street: 'Main St', city: 'Cambridge' }
      }
    ]
    const fwdPath = join(dir, 'fwd.geojson')
    const revPath = join(dir, 'rev.geojson')
    await writeFile(
      fwdPath,
      JSON.stringify({ type: 'FeatureCollection', features: topLevelFeatures })
    )
    await writeFile(
      revPath,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [...topLevelFeatures].reverse()
      })
    )

    const genOpts = {
      suiteId: 'rfc7946-order',
      suiteVersion: '1.0.0',
      geography: 'us-ma',
      referenceSource: 'Synthetic RFC 7946',
      distancesM: [0],
      maxSourcePoints: 1,
      seed: 20261219
    }
    const fwdCases = generateAddressPerturbationCases(
      await loadAddressPointFeatures(fwdPath),
      genOpts
    )
    const revCases = generateAddressPerturbationCases(
      await loadAddressPointFeatures(revPath),
      genOpts
    )
    expect(revCases).toEqual(fwdCases)
    expect(fwdCases).toHaveLength(1)
    expect(fwdCases[0]?.sourcePointId).toMatch(/^feat_[1-4]$/)

    const noIdFeatures = [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-71.111, 42.381] },
        properties: { house_number: '21', street: 'Oak St', city: 'Cambridge' }
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [-71.112, 42.382] },
        properties: { house_number: '22', street: 'Oak St', city: 'Cambridge' }
      }
    ]
    const noIdFwdPath = join(dir, 'noid-fwd.geojson')
    const noIdRevPath = join(dir, 'noid-rev.geojson')
    await writeFile(
      noIdFwdPath,
      JSON.stringify({ type: 'FeatureCollection', features: noIdFeatures })
    )
    await writeFile(
      noIdRevPath,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [...noIdFeatures].reverse()
      })
    )
    const noIdFwdCases = generateAddressPerturbationCases(
      await loadAddressPointFeatures(noIdFwdPath),
      genOpts
    )
    const noIdRevCases = generateAddressPerturbationCases(
      await loadAddressPointFeatures(noIdRevPath),
      genOpts
    )
    expect(noIdRevCases).toEqual(noIdFwdCases)
    expect(noIdFwdCases).toHaveLength(1)
    expect(noIdFwdCases[0]?.sourcePointId).toMatch(/^addr_[0-9a-f]{12}$/)
  })

  test('accepts safe integer GeoJSON IDs and rejects unsafe numeric IDs in point and polygon loaders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-geojson-safe-id-'))
    TEMP_DIRS.push(dir)

    const safePointsPath = join(dir, 'safe-points.geojson')
    await writeFile(
      safePointsPath,
      '{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740991,"geometry":{"type":"Point","coordinates":[-71.101,42.371]},"properties":{"house_number":"11","street":"Main St","city":"Cambridge"}},{"type":"Feature","geometry":{"type":"Point","coordinates":[-71.102,42.372]},"properties":{"ADDR_PT_ID":9007199254740991,"house_number":"12","street":"Main St","city":"Cambridge"}}]}'
    )
    const safePoints = await loadAddressPointFeatures(safePointsPath)
    expect(safePoints.map((p) => p.id)).toEqual([
      '9007199254740991',
      '9007199254740991'
    ])

    const unsafePointCases: readonly {
      readonly file: string
      readonly json: string
      readonly expectedError: string
    }[] = [
      {
        file: 'unsafe-feature-id-992.geojson',
        json: '{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740992,"geometry":{"type":"Point","coordinates":[-71.101,42.371]},"properties":{"house_number":"11","street":"Main St","city":"Cambridge"}}]}',
        expectedError: 'Unsafe numeric GeoJSON feature identifier (9007199254740992)'
      },
      {
        file: 'unsafe-feature-id-993.geojson',
        json: '{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740993,"geometry":{"type":"Point","coordinates":[-71.102,42.372]},"properties":{"house_number":"12","street":"Main St","city":"Cambridge"}}]}',
        expectedError: 'Unsafe numeric GeoJSON feature identifier (9007199254740993)'
      },
      {
        file: 'unsafe-prop-id-float.geojson',
        json: '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[-71.103,42.373]},"properties":{"ADDR_PT_ID":12.5,"house_number":"13","street":"Main St","city":"Cambridge"}}]}',
        expectedError: 'Unsafe numeric GeoJSON feature identifier (12.5)'
      }
    ]
    for (const tc of unsafePointCases) {
      const p = join(dir, tc.file)
      await writeFile(p, tc.json)
      await expect(loadAddressPointFeatures(p)).rejects.toThrow(
        `${tc.expectedError} in ${p}`
      )
    }

    const square =
      '[[-71.14,42.35],[-71.10,42.35],[-71.10,42.39],[-71.14,42.39],[-71.14,42.35]]'
    const safePolygonsPath = join(dir, 'safe-polygons.geojson')
    await writeFile(
      safePolygonsPath,
      `{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740991,"geometry":{"type":"Polygon","coordinates":[${square}]},"properties":{"TOWN":"Cambridge"}},{"type":"Feature","geometry":{"type":"Polygon","coordinates":[${square}]},"properties":{"TOWN":"Somerville","TOWN_ID":9007199254740991}}]}`
    )
    const safePolygons = await loadPolygonFeatures(safePolygonsPath)
    expect(safePolygons.map((p) => p.id)).toEqual([
      '9007199254740991',
      '9007199254740991'
    ])

    const unsafePolygonCases: readonly {
      readonly file: string
      readonly json: string
      readonly expectedError: string
    }[] = [
      {
        file: 'unsafe-poly-feature-id.geojson',
        json: `{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740992,"geometry":{"type":"Polygon","coordinates":[${square}]},"properties":{"TOWN":"Cambridge"}}]}`,
        expectedError: 'Unsafe numeric GeoJSON feature identifier (9007199254740992)'
      },
      {
        file: 'unsafe-poly-town-id.geojson',
        json: `{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Polygon","coordinates":[${square}]},"properties":{"TOWN":"Somerville","TOWN_ID":9007199254740993}}]}`,
        expectedError: 'Unsafe numeric GeoJSON feature identifier (9007199254740993)'
      }
    ]
    for (const tc of unsafePolygonCases) {
      const p = join(dir, tc.file)
      await writeFile(p, tc.json)
      await expect(loadPolygonFeatures(p)).rejects.toThrow(
        `${tc.expectedError} in ${p}`
      )
    }
  })

  test('rejects point-only, empty, and malformed polygon GeoJSON files with offending paths while returning empty outside valid coverage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rgb-polygon-empty-'))
    TEMP_DIRS.push(dir)

    const pointOnlyPath = resolve(
      REPO_ROOT,
      'suites/us-ma-cambridge-somerville-addresses/source-extract.geojson'
    )
    await expect(loadPolygonFeatures(pointOnlyPath)).rejects.toThrow(
      `No usable named Polygon or MultiPolygon features found in ${pointOnlyPath}`
    )
    const pointOnlyRegistry = createProviderRegistry({
      cacheDir: '.cache',
      polygonsFile: pointOnlyPath
    })
    const pointOnlyProvider = pointOnlyRegistry.find(
      (provider) => provider.capabilities.id === 'local-polygons'
    )
    expect(pointOnlyProvider).toBeDefined()
    if (pointOnlyProvider !== undefined) {
      await expect(pointOnlyProvider.lookup(30, -40)).rejects.toThrow(
        `No usable named Polygon or MultiPolygon features found in ${pointOnlyPath}`
      )
    }

    const emptyPath = join(dir, 'empty.geojson')
    await writeFile(
      emptyPath,
      JSON.stringify({ type: 'FeatureCollection', features: [] })
    )
    await expect(loadPolygonFeatures(emptyPath)).rejects.toThrow(
      `No usable named Polygon or MultiPolygon features found in ${emptyPath}`
    )

    const badJsonPath = join(dir, 'malformed.geojson')
    await writeFile(badJsonPath, '{"type": "FeatureCollection", "features": [')
    await expect(loadPolygonFeatures(badJsonPath)).rejects.toThrow(badJsonPath)
    await expect(loadAddressPointFeatures(badJsonPath)).rejects.toThrow(
      badJsonPath
    )

    const validPolygonPath = join(dir, 'cambridge.geojson')
    await writeFile(
      validPolygonPath,
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            id: 'cambridge_1',
            geometry: {
              type: 'Polygon',
              coordinates: [
                [
                  [-71.14, 42.35],
                  [-71.1, 42.35],
                  [-71.1, 42.39],
                  [-71.14, 42.39],
                  [-71.14, 42.35]
                ]
              ]
            },
            properties: { TOWN: 'Cambridge' }
          }
        ]
      })
    )
    const validRegistry = createProviderRegistry({
      cacheDir: '.cache',
      polygonsFile: validPolygonPath,
      polygonsDefaultCountry: 'US'
    })
    const localPolygons = validRegistry.find(
      (provider) => provider.capabilities.id === 'local-polygons'
    )
    expect(localPolygons).toBeDefined()
    if (localPolygons !== undefined) {
      expect(await localPolygons.lookup(42.37, -71.12)).toMatchObject({
        status: 'ok',
        countryCode: 'US',
        municipality: 'Cambridge',
        locality: 'Cambridge',
        providerFeatureId: 'cambridge_1'
      })
      expect(await localPolygons.lookup(30, -40)).toEqual({
        status: 'empty',
        countryCode: null,
        municipality: null,
        locality: null
      })
    }
  })
})

describe('GIS exports (GeoJSON, CSV, atomic GeoPackage)', () => {
  test('exports QGIS-ready GeoJSON, CSV, and valid OGC GeoPackage without clobbering existing file on failure', async () => {
    const report = await replayArchive({
      archivePath: resolve(REPO_ROOT, 'results/2026-12-13.json'),
      repoRoot: REPO_ROOT,
      scoringProfile: 'tokyo-ward-sensitivity'
    })

    const geojson = buildGeoJsonFeatureCollection(report)
    expect(geojson.type).toBe('FeatureCollection')
    expect((geojson.features as unknown[]).length).toBe(26 * 6)

    const csv = formatResultsCsv(report)
    expect(csv.split('\n')[0]).toContain('address_recovery_outcome')
    expect(csv.split('\n')[0]).toContain('returned_admin3')

    const dir = await mkdtemp(join(tmpdir(), 'rgb-gpkg-'))
    TEMP_DIRS.push(dir)
    const gpkgPath = join(dir, 'results.gpkg')
    await writeGeoPackageExport(gpkgPath, report)

    const db = new Database(gpkgPath, { readonly: true })
    try {
      const appId = db.query('PRAGMA application_id').get() as {
        application_id: number
      }
      expect(appId.application_id).toBe(1196444487)
      const countRow = db
        .query('SELECT count(*) as n FROM benchmark_results')
        .get() as { n: number }
      expect(countRow.n).toBe(26 * 6)
    } finally {
      db.close()
    }

    // Verify sentinel file survives and temp sibling is cleaned up when SQLite row insertion fails.
    const sentinel = join(dir, 'existing.gpkg')
    await writeFile(sentinel, 'preserve-me')
    const firstCase = report.cases[0]
    expect(firstCase).toBeDefined()
    if (firstCase !== undefined) {
      const brokenReport = {
        ...report,
        cases: [
          { ...firstCase, latitude: Number.NaN },
          ...report.cases.slice(1)
        ]
      }
      await expect(writeGeoPackageExport(sentinel, brokenReport)).rejects.toThrow(
        'NOT NULL constraint failed: benchmark_results.latitude'
      )
    }
    expect(await readFile(sentinel, 'utf8')).toBe('preserve-me')
    const dirEntries = await readdir(dir)
    expect(dirEntries.filter((name) => name.includes('.tmp-'))).toEqual([])

    // Verify displacement_vectors layer extent covers returned endpoints outside query-point bbox.
    const dispReport = await replayArchive({
      archivePath: resolve(
        REPO_ROOT,
        'results/us-ma-metro-boston-transects-2026-12-19.json'
      ),
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    const dispGpkgPath = join(dir, 'transects.gpkg')
    await writeGeoPackageExport(dispGpkgPath, dispReport)
    const dispDb = new Database(dispGpkgPath, { readonly: true })
    try {
      const bounds = dispDb
        .query(
          "SELECT min_x, min_y, max_x, max_y FROM gpkg_contents WHERE table_name = 'displacement_vectors'"
        )
        .get() as {
        min_x: number
        min_y: number
        max_x: number
        max_y: number
      }
      for (const run of dispReport.providerRuns) {
        for (const rec of run.records) {
          if (rec.response.coordinatesEchoed === true) continue
          const c = rec.response.returnedCoordinate
          if (c === undefined) continue
          expect(c.longitude).toBeGreaterThanOrEqual(bounds.min_x)
          expect(c.longitude).toBeLessThanOrEqual(bounds.max_x)
          expect(c.latitude).toBeGreaterThanOrEqual(bounds.min_y)
          expect(c.latitude).toBeLessThanOrEqual(bounds.max_y)
        }
      }
      // BigDataCloud echoes query coordinates and must not emit displacement vectors.
      const bdcLines = dispDb
        .query(
          "SELECT count(*) as n FROM displacement_vectors WHERE provider_id = 'bigdatacloud'"
        )
        .get() as { n: number }
      expect(bdcLines.n).toBe(0)
    } finally {
      dispDb.close()
    }
  })

  test('omits uncaptured 25m rows on nominatim-0m GIS exports while preserving all 48 recorded rows on full address archive', async () => {
    const nom0mReport = await replayArchive({
      archivePath: resolve(
        REPO_ROOT,
        'results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json'
      ),
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    const nom0mGeoJson = buildGeoJsonFeatureCollection(nom0mReport)
    const nom0mFeatures = Array.isArray(nom0mGeoJson.features)
      ? nom0mGeoJson.features
      : []
    expect(nom0mFeatures).toHaveLength(12)
    for (const feature of nom0mFeatures) {
      expect(typeof feature).toBe('object')
      expect(feature).not.toBeNull()
      const props =
        typeof feature === 'object' &&
        feature !== null &&
        'properties' in feature &&
        typeof feature.properties === 'object' &&
        feature.properties !== null
          ? feature.properties
          : null
      expect(props).not.toBeNull()
      if (props !== null && 'case_id' in props && 'response_status' in props) {
        expect(String(props.case_id)).toEndWith('_0m')
        expect(props.response_status).not.toBe('unavailable')
      }
    }

    const nom0mCsvLines = formatResultsCsv(nom0mReport)
      .split('\n')
      .filter((line) => line.trim() !== '')
    expect(nom0mCsvLines).toHaveLength(13)

    const dir = await mkdtemp(join(tmpdir(), 'rgb-gis-uncaptured-'))
    TEMP_DIRS.push(dir)
    const nom0mGpkgPath = join(dir, 'nominatim-0m.gpkg')
    await writeGeoPackageExport(nom0mGpkgPath, nom0mReport)
    const nom0mDb = new Database(nom0mGpkgPath, { readonly: true })
    try {
      const countRow = nom0mDb
        .query('SELECT count(*) as n FROM benchmark_results')
        .get()
      expect(countRow).toEqual({ n: 12 })
    } finally {
      nom0mDb.close()
    }

    const fullReport = await replayArchive({
      archivePath: resolve(
        REPO_ROOT,
        'results/us-ma-cambridge-somerville-addresses-2026-12-19.json'
      ),
      repoRoot: REPO_ROOT,
      renormalizeRaw: true
    })
    const fullGeoJson = buildGeoJsonFeatureCollection(fullReport)
    const fullFeatures = Array.isArray(fullGeoJson.features)
      ? fullGeoJson.features
      : []
    expect(fullFeatures).toHaveLength(48)
  })

  test('rejects duplicate provider IDs on replay, evaluation, and GIS exports while keeping distinct providers isolated', async () => {
    const suite = await resolveSuite('us-ma-metro-boston-transects', REPO_ROOT)
    const bostonCase = suite.cases.find(
      (item) => item.id === 'boston__cambridge_1_boston_25m'
    )
    const cambridgeCase = suite.cases.find(
      (item) => item.id === 'boston__cambridge_1_cambridge_25m'
    )
    expect(bostonCase).toBeDefined()
    expect(cambridgeCase).toBeDefined()
    if (bostonCase === undefined || cambridgeCase === undefined) return
    const selectedCases = [bostonCase, cambridgeCase]

    const dir = await mkdtemp(join(tmpdir(), 'rgb-dup-provider-'))
    TEMP_DIRS.push(dir)

    const photonCapabilities: ProviderCapabilities = {
      id: 'photon',
      label: 'Photon (Komoot)',
      kind: 'hosted',
      deploymentScale: 'small_sample_only',
      configVersion: '2.0.0',
      supportedTasks: ['municipality'],
      algorithmNote: 'Synthetic Photon run'
    }
    const importedCapabilities: ProviderCapabilities = {
      id: 'imported',
      label: 'Imported (local)',
      kind: 'imported',
      deploymentScale: 'local',
      configVersion: '2.0.0',
      supportedTasks: ['municipality'],
      algorithmNote: 'Synthetic imported run'
    }

    const bostonResponse = {
      status: 'ok' as const,
      countryCode: 'US',
      municipality: 'Boston',
      locality: 'Boston'
    }
    const cambridgeResponse = {
      status: 'ok' as const,
      countryCode: 'US',
      municipality: 'Cambridge',
      locality: 'Cambridge'
    }

    const photonRunA: ProviderRunArchive = {
      provider: photonCapabilities,
      records: [
        { caseId: bostonCase.id, response: bostonResponse },
        { caseId: cambridgeCase.id, response: bostonResponse }
      ]
    }
    const photonRunB: ProviderRunArchive = {
      provider: { ...photonCapabilities, label: 'Photon (duplicate)' },
      records: [
        { caseId: bostonCase.id, response: cambridgeResponse },
        { caseId: cambridgeCase.id, response: cambridgeResponse }
      ]
    }
    const importedRun: ProviderRunArchive = {
      provider: importedCapabilities,
      records: [
        { caseId: bostonCase.id, response: cambridgeResponse },
        { caseId: cambridgeCase.id, response: cambridgeResponse }
      ]
    }

    const baseSuiteMeta: RunArchive['suite'] = {
      id: suite.manifest.id,
      version: suite.manifest.version,
      collection: suite.manifest.collection,
      geography: suite.manifest.geography,
      manifestSha256: suite.manifestSha256,
      casesSha256: suite.casesSha256,
      referenceConfigSha256: suite.referenceConfigSha256,
      caseCount: suite.cases.length,
      tasks: ['municipality']
    }

    const duplicateArchive: RunArchive = {
      schemaVersion: '2.0.0',
      generatedAt: '2026-12-19T00:00:00.000Z',
      scoringProfile: 'authoritative',
      scoringSpecVersion: SCORING_SPEC_VERSION,
      evaluatedTasks: ['municipality'],
      suite: baseSuiteMeta,
      providerRuns: [photonRunA, photonRunB]
    }

    const duplicateV2Path = join(dir, 'duplicate-v2.json')
    await writeFile(duplicateV2Path, JSON.stringify(duplicateArchive))
    await expect(
      replayArchive({ archivePath: duplicateV2Path, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Duplicate provider ID "photon"')
    await expect(
      replayArchive({ archivePath: duplicateV2Path, repoRoot: REPO_ROOT })
    ).rejects.toThrow(duplicateV2Path)

    const missingIdV2Path = join(dir, 'missing-id-v2.json')
    await writeFile(
      missingIdV2Path,
      JSON.stringify({
        ...duplicateArchive,
        providerRuns: [{ ...photonRunA, provider: { ...photonCapabilities, id: '   ' } }]
      })
    )
    await expect(
      replayArchive({ archivePath: missingIdV2Path, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Archived provider run is missing a valid provider.id')

    const duplicateLegacyPath = join(dir, 'duplicate-legacy.json')
    await writeFile(
      duplicateLegacyPath,
      JSON.stringify({
        generatedAt: '2026-12-13T00:00:00.000Z',
        providers: [
          { id: 'photon', label: 'Photon A', kind: 'hosted', entries: [] },
          { id: 'photon', label: 'Photon B', kind: 'hosted', entries: [] }
        ]
      })
    )
    await expect(
      replayArchive({ archivePath: duplicateLegacyPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Duplicate provider ID "photon"')
    await expect(
      replayArchive({ archivePath: duplicateLegacyPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow(duplicateLegacyPath)

    const aliasLegacyPath = join(dir, 'alias-legacy.json')
    await writeFile(
      aliasLegacyPath,
      JSON.stringify({
        generatedAt: '2026-12-13T00:00:00.000Z',
        providers: [
          { id: 'cities15000', label: 'GeoNames 15k', kind: 'offline', entries: [] },
          { id: 'cities500-pop15k', label: 'GeoNames 500 >=15k', kind: 'offline', entries: [] }
        ]
      })
    )
    await expect(
      replayArchive({ archivePath: aliasLegacyPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Duplicate provider ID "cities500-pop15k"')

    const missingIdLegacyPath = join(dir, 'missing-id-legacy.json')
    await writeFile(
      missingIdLegacyPath,
      JSON.stringify({
        generatedAt: '2026-12-13T00:00:00.000Z',
        providers: [{ id: '', label: 'Missing', kind: 'hosted', entries: [] }]
      })
    )
    await expect(
      replayArchive({ archivePath: missingIdLegacyPath, repoRoot: REPO_ROOT })
    ).rejects.toThrow('Legacy archive provider entry is missing a valid id')

    expect(() =>
      evaluateRunArchive(
        duplicateArchive,
        selectedCases,
        ['municipality'],
        'authoritative'
      )
    ).toThrow('Duplicate provider ID "photon"')

    const distinctArchive: RunArchive = {
      ...duplicateArchive,
      providerRuns: [photonRunA, importedRun]
    }
    const distinctReport = evaluateRunArchive(
      distinctArchive,
      selectedCases,
      ['municipality'],
      'authoritative'
    )

    const duplicateReport = {
      ...distinctReport,
      providerRuns: [photonRunA, photonRunB]
    }
    expect(() => formatResultsCsv(duplicateReport)).toThrow(
      'Duplicate provider ID "photon"'
    )
    expect(() => buildGeoJsonFeatureCollection(duplicateReport)).toThrow(
      'Duplicate provider ID "photon"'
    )
    const rejectedGpkgPath = join(dir, 'rejected.gpkg')
    await expect(
      writeGeoPackageExport(rejectedGpkgPath, duplicateReport)
    ).rejects.toThrow('Duplicate provider ID "photon"')

    const expectedKeyOutcomes = new Map<
      string,
      { readonly returned: string; readonly outcome: string }
    >([
      [
        `photon::${bostonCase.id}`,
        { returned: 'Boston', outcome: 'correct' }
      ],
      [
        `photon::${cambridgeCase.id}`,
        { returned: 'Boston', outcome: 'incorrect' }
      ],
      [
        `imported::${bostonCase.id}`,
        { returned: 'Cambridge', outcome: 'incorrect' }
      ],
      [
        `imported::${cambridgeCase.id}`,
        { returned: 'Cambridge', outcome: 'correct' }
      ]
    ])

    const csvLines = formatResultsCsv(distinctReport)
      .split('\n')
      .filter((line) => line.trim() !== '')
    expect(csvLines).toHaveLength(5)
    const headers = (csvLines[0] ?? '').split(',')
    const caseIdx = headers.indexOf('case_id')
    const providerIdx = headers.indexOf('provider_id')
    const returnedIdx = headers.indexOf('returned_municipality')
    const outcomeIdx = headers.indexOf('municipality_outcome')
    const seenCsvKeys = new Set<string>()
    for (const line of csvLines.slice(1)) {
      const cells = line.split(',')
      const key = `${cells[providerIdx] ?? ''}::${cells[caseIdx] ?? ''}`
      seenCsvKeys.add(key)
      const expected = expectedKeyOutcomes.get(key)
      expect(expected).toBeDefined()
      if (expected !== undefined) {
        expect({
          returned: cells[returnedIdx],
          outcome: cells[outcomeIdx]
        }).toEqual(expected)
      }
    }
    expect(seenCsvKeys.size).toBe(4)

    const geojson = buildGeoJsonFeatureCollection(distinctReport)
    const features = Array.isArray(geojson.features) ? geojson.features : []
    expect(features).toHaveLength(4)
    const seenGeoJsonKeys = new Set<string>()
    for (const feature of features) {
      if (
        typeof feature !== 'object' ||
        feature === null ||
        !('properties' in feature) ||
        typeof feature.properties !== 'object' ||
        feature.properties === null
      ) {
        throw new Error('Expected GeoJSON feature properties object')
      }
      const props = feature.properties
      const providerId =
        'provider_id' in props ? String(props.provider_id) : ''
      const caseId = 'case_id' in props ? String(props.case_id) : ''
      const returned =
        'returned_municipality' in props
          ? String(props.returned_municipality)
          : ''
      const outcome =
        'municipality_outcome' in props
          ? String(props.municipality_outcome)
          : ''
      const key = `${providerId}::${caseId}`
      seenGeoJsonKeys.add(key)
      const expected = expectedKeyOutcomes.get(key)
      expect(expected).toBeDefined()
      if (expected !== undefined) {
        expect({ returned, outcome }).toEqual(expected)
      }
    }
    expect(seenGeoJsonKeys.size).toBe(4)

    const validGpkgPath = join(dir, 'distinct.gpkg')
    await writeGeoPackageExport(validGpkgPath, distinctReport)
    const db = new Database(validGpkgPath, { readonly: true })
    try {
      const rows = db
        .query(
          'SELECT provider_id, case_id, returned_municipality, municipality_outcome FROM benchmark_results'
        )
        .all()
      expect(rows).toHaveLength(4)
      const seenGpkgKeys = new Set<string>()
      for (const row of rows) {
        if (typeof row !== 'object' || row === null) {
          throw new Error('Expected SQLite row object')
        }
        const providerId =
          'provider_id' in row ? String(row.provider_id) : ''
        const caseId = 'case_id' in row ? String(row.case_id) : ''
        const returned =
          'returned_municipality' in row
            ? String(row.returned_municipality)
            : ''
        const outcome =
          'municipality_outcome' in row
            ? String(row.municipality_outcome)
            : ''
        const key = `${providerId}::${caseId}`
        seenGpkgKeys.add(key)
        const expected = expectedKeyOutcomes.get(key)
        expect(expected).toBeDefined()
        if (expected !== undefined) {
          expect({ returned, outcome }).toEqual(expected)
        }
      }
      expect(seenGpkgKeys.size).toBe(4)
    } finally {
      db.close()
    }
  })
})

describe('GeoNames utilities', () => {
  test('extracts deflated entries from ZIP archives and computes Haversine nearest place', () => {
    const sample = new TextEncoder().encode('hello geonames\n')
    const zip = buildStoredOrDeflateZip('cities500.txt', sample, true)
    const extracted = extractZipEntry(zip, 'cities500.txt')
    expect(new TextDecoder().decode(extracted.bytes)).toBe('hello geonames\n')

    // Spherical Haversine distance on mean Earth radius 6,371.0088 km.
    const km = haversineKm(42.3174, -83.0419, 42.33143, -83.04575)
    expect(km).toBeCloseTo(1.592, 2)

    const tsv = [
      '4990729\tDetroit\tDetroit\t\t42.33143\t-83.04575\tP\tPPLA2\tUS\t\tMI\t\t\t\t639111\t183\t183\tAmerica/Detroit\t2024-01-01',
      '6182962\tWindsor\tWindsor\t\t42.30008\t-83.01654\tP\tPPL\tCA\t\t08\t\t\t\t229660\t180\t180\tAmerica/Toronto\t2024-01-01'
    ].join('\n')
    const places = parseGeoNamesTsv(tsv)
    expect(findNearestPlace(places, 42.3174, -83.0419).municipality).toBe('Detroit')
    expect(findNearestPlace(places, 42.3174, -83.0419, 'CA').municipality).toBe('Windsor')
  })
})
