# Reverse Geocoding Benchmark

An open framework for evaluating reverse geocoders against geographic reference data. Measure administrative boundary accuracy, locality assignment, street and address matching, positional address recovery, and behavior near borders and coastlines.

Run published test suites against hosted APIs, self-hosted geocoders, local polygon files, or imported results from your own spatial database. Replay archived runs offline with verified suite hashes, and export results to GeoJSON, CSV, or OGC GeoPackage for inspection in QGIS.

## Published suites

| Suite | Collection | Geography | Cases | Reference data |
| --- | --- | --- | ---: | --- |
| [`historical-2026-12`](suites/historical-2026-12/suite.json) | `adversarial` | Global (selected) | 26 | Hand-curated city boundary stress test |
| [`us-ma-metro-boston-transects`](suites/us-ma-metro-boston-transects/suite.json) | `adversarial` | Massachusetts (`us-ma`) | 22 | MassGIS Census 2020 Towns (`TOWN20`, `TOWN_ID`) |
| [`us-ma-cambridge-somerville-addresses`](suites/us-ma-cambridge-somerville-addresses/suite.json) | `adversarial` | Cambridge & Somerville, MA (`us-ma-cambridge-somerville`) | 24 | MassGIS Master Address Points (`BC`, `BEP`, `PC`) with committed [`source-extract.geojson`](suites/us-ma-cambridge-somerville-addresses/source-extract.geojson) |

## Tasks and design principles

Results are reported separately for each task, geography, and suite collection. This framework does not publish a universal leaderboard across mixed tasks.

| Task | Reference data | Primary metrics |
| --- | --- | --- |
| `country` | Versioned country geometry | Correct country, cross-border errors |
| `admin_hierarchy` | Official administrative polygons | Exact match plus per-level accuracy (`admin1`, `admin2`, `admin3`) |
| `municipality` | Municipal boundaries | Containment accuracy, measured boundary-distance breakdown |
| `locality` | Curated settlement references | Correct locality, hierarchy mismatch count |
| `postal_code` | Official postal records | Exact normalized match, abstention rate |
| `street` | Named road networks | Normalized street match within jurisdiction, displacement |
| `address` | Authoritative address points (0m) | Exact address, house-number mismatch rate, street-only abstentions |
| `address_recovery` | Perturbed address points (>0m) | Recovery of original address under positional noise |
| `water_uninhabited` | Land and water coverage | Validated-empty abstention accuracy, false-positive rate |

Every provider declares its supported tasks and request resolution (`nominatim` uses `zoom=10` for city tasks and excludes street and address tasks, while `nominatim-address` uses `zoom=18` for building resolution). Execution failures (`unavailable`), invalid payloads (`malformed`), and undeclared tasks (`unsupported`) stay separate from geographic accuracy and never pass open-water checks.

Wilson 95% confidence intervals are computed only for `representative` suites with a documented sampling design, never for `adversarial` or `regression` suites.

Read [docs/methodology.md](docs/methodology.md) for the full scoring specification, outcome definitions, and test-data design.

## Massachusetts results (2026-12-19)

Both Massachusetts suites were generated from official MassGIS REST FeatureServer layers (`arcgisserver.digital.mass.gov`), executed against live endpoints, and archived with full raw provider responses.

### 1. Metro Boston municipal boundary transects (`us-ma-metro-boston-transects`)

22 paired points at measured distances of 25, 100, and 250 meters across shared MassGIS municipal boundary segments of nonzero length (Boston, Brookline, Cambridge, and Somerville, with a 5m uncertainty filter). Replay offline from [`results/us-ma-metro-boston-transects-2026-12-19.json`](results/us-ma-metro-boston-transects-2026-12-19.json):

| Provider | Country (22) | Municipality (22) | 10-25m | 50-100m | 100-250m |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local GeoJSON Polygon Containment (MassGIS) | 22/22 (100.0%) | 22/22 (100.0%) | 8/8 | 8/8 | 6/6 |
| Photon | 22/22 (100.0%) | 20/22 (90.9%) | 6/8 | 8/8 | 6/6 |
| BigDataCloud (`city` field, v2.3.0 extraction) | 22/22 (100.0%) | 8/22 (36.4%) | 3/8 | 3/8 | 2/6 |

- Photon missed two 25m points (`boston__cambridge_1_cambridge_25m` and `boston__brookline_2_brookline_25m`, both returned as `Boston`) and matched all 100m and 250m points.
- **BigDataCloud extraction-rule sensitivity.** Under the default v2.3.0 rule (`municipality = city`, `locality = locality` distinct), the BigDataCloud `city` field reports `Boston` across all 22 transect points (`8/22` matches, `14` hierarchy mismatches). All 14 non-Boston points contain the expected municipality in `locality`. Extracting the most-specific `adminLevel: 8` entry from `localityInfo.administrative` yields **20/22** matches (missing only two 25m Boston-side points near the Cambridge and Brookline borders). The BigDataCloud free endpoint echoes the query coordinates verbatim, so the runner excludes it from displacement metrics and GIS vectors.
- Public OSM Nominatim returned HTTP 629 (rate-limit cooldown) during the 2026-12-19 regeneration and is omitted from this archive. Run against a self-hosted Nominatim instance (`NOMINATIM_BASE_URL`) to include it.

### 2. Cambridge and Somerville authoritative addresses and 25m recovery (`us-ma-cambridge-somerville-addresses`)

This suite contains 12 distinct MassGIS Master Address Points (`BC` building centroids, `BEP` building entry points, and `PC` parcel centroids across Cambridge and Somerville). They are grouped from 56 co-located records in [`source-extract.geojson`](suites/us-ma-cambridge-somerville-addresses/source-extract.geojson) so multi-number buildings retain all valid house numbers. The suite evaluates these 12 points at 0m on authoritative tasks (`country`, `municipality`, `postal_code`, `street`, `address`), plus 12 displaced points at 25m evaluated separately on `address_recovery`.

Replay offline from the `01:46Z` full 24-case run ([`results/us-ma-cambridge-somerville-addresses-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-2026-12-19.json)) and the `01:23Z` complete 12-point `0m` Nominatim capture preserved from before co-located grouping changed the `25m` displaced coordinates ([`results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json)):

| Provider | Municipality (0m) | Postal code (0m) | Street (0m) | Address (0m) | House-num mismatch / Ambig / St-only (0m) | Address recovery (25m) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Photon (`01:46Z` archive) | 11/12 (91.7%) | 10/12 (83.3%) | 10/12 (83.3%) | 4/12 (33.3%) | 5 / 0 / 1 | 0/12 (0.0%) |
| OSM Nominatim (`zoom=18`, `01:23Z` `0m` capture)\* | 10/12 (83.3%) | 10/12 (83.3%) | 7/12 (58.3%) | 4/12 (33.3%) | 1 / 0 / 2 | n/a |
| OSM Nominatim (`zoom=18`, `01:46Z` rate-limited run)\*\* | 4/4 (100.0%) | 3/4 (75.0%) | 3/4 (75.0%) | 2/4 (50.0%) | 0 / 0 / 1 | 0/3 (0.0%) |

\* Preserved from the `2026-12-19T01:23:01Z` capture on the identical 12 authoritative `0m` coordinates (`25m` displaced coordinates changed after co-located record grouping and are omitted from that archive).

\*\* During the `01:46Z` rerun, public Nominatim returned HTTP 629 (`unavailable`) on 8 of 12 `0m` cases and 9 of 12 `25m` cases. Unavailable responses stay separate from evaluated accuracy.

Observed failure modes and reference notes in the archived responses:

- **Contrasting `0m` failure modes across all 12 points.** Both Photon and Nominatim tie at `4/12 (33.3%)` exact address matches. Photon returns a different house number on the matched street on 5 cases and abstains to the street on 1 case. Nominatim abstains to the street on 2 cases (`22 New St` and `6|6A Chester St`) and returns a different house number on the matched street on 1 case (`14 Cameron Ave` for `10 Cameron Ave`). Nominatim also snaps across the municipal border to Somerville on `3617887_0m` (`0.4m` from the boundary) and `3617249_0m` (`10.1m` from the boundary). Because point-only address references lack building footprints, a different house number on the matched street establishes a same-street house-number mismatch rather than a confirmed wrong building.
- **Multi-address grouping.** Four sampled buildings carry multiple valid MassGIS house numbers at identical coordinates (`23|25 Vincent St`, `6|6A Chester St`, `41|43 Fifth St`, `181|185 Washington St`). Nominatim's `23;25 Vincent Street` (`3619138_0m`) passes as an exact match rather than a house-number mismatch.
- **Boundary-sensitive reference point.** Parcel centroid `3617887_0m` (`1437 Cambridge St`) lies **0.4m** from the MassGIS Census 2020 municipal boundary and has `boundary_sensitive=true` in `cases.csv`.
- **OSM data and snapping errors.** Both providers returned transposed OSM postcode `02318` for `02138` and `2 Prescott Street` for `391 Harvard Street` (`3620324_0m`). Photon snapped `3617249_0m` (`PC`, 10.1m from the border) to Somerville. On the 12 displaced `25m` recovery queries, Photon returned a different house number on the original street on 4 cases, snapped to addresses on neighboring or cross streets on 6 cases, returned cross street `Columbia Street` without a house number on `3627289_25m` (11 `incorrect` total), and abstained with no street or house number on `3621954_25m` (Alewife Linear Park, 1 `abstention`). Across Nominatim's 3 non-rate-limited `25m` queries in the `01:46Z` run, 2 snapped to cross-street addresses (`3 Boston Street` and `97;97-R Walden Street`) and `3620324_25m` returned `Harvard Street` without a house number.

## Historical suite (`historical-2026-12`)

[`suites/historical-2026-12/suite.json`](suites/historical-2026-12/suite.json) preserves the original 26 hand-selected edge-case coordinates ([`data/coordinates.csv`](data/coordinates.csv)) and 3 supplementary metro-vs-legal coordinates ([`data/metro-vs-legal.csv`](data/metro-vs-legal.csv)) from December 2026.

### Replayed results from `results/2026-12-13.json`

The December 2026 ground truth (`historical-2026-12`) expected `Tokyo` for `haneda` and `shibuya`. Under Japanese law, Tokyo's 23 special wards are independent municipalities (`Ota` and `Shibuya`). Rescoring the same committed responses with `--scoring-profile tokyo-ward-sensitivity` changes only those two Tokyo expectations (retaining the other 24 historical rows and London/Greater London equivalence) and flips the ranking of the three public services:

| Provider | Country (23 land) | Municipality (`historical-2026-12`) | Municipality (`tokyo-ward-sensitivity`) | Water abstention (3 water) |
| --- | ---: | ---: | ---: | ---: |
| GeoNames `cities500` | 19/23 (82.6%) | 1/23 (4.3%) | 1/23 (4.3%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k) | 19/23 (82.6%) | 4/23 (17.4%) | 5/23 (21.7%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k, no PPLX) | 19/23 (82.6%) | 7/23 (30.4%) | 7/23 (30.4%) | 0/3 (3 false+) |
| OSM Nominatim (`zoom=10`) | 23/23 (100.0%) | 21/23 (91.3%) | 23/23 (100.0%) | 3/3 (0 false+) |
| Photon (`properties.city`) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |
| BigDataCloud (free client endpoint) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |

Note: Because `results/2026-12-13.json` archived a single `city` field per provider, replaying both `municipality` and `locality` against that file evaluates the same label against two reference definitions rather than two independent returned entities.

### Historical evidence gaps and disclosures

- **GeoNames download drift:** The committed 2026-12-13 run downloaded GeoNames `cities500.zip` from its live URL without archiving the file or its hash. The companion article used an earlier November 2026 snapshot where unfiltered `cities500` scored 2/26 instead of 1/26. Use `--geonames-file <path>` in v2 to supply a local GeoNames file and record the SHA-256 digest of the extracted text.
- **GeoNames filter naming:** The historical `cities15000` row filtered `cities500.txt` to `population >= 15,000` instead of loading GeoNames' separate `cities15000.zip` dump. In v2, this provider ID is `cities500-pop15k`.
- **Extracted fields in v1 archive:** [`results/2026-12-13.json`](results/2026-12-13.json) stored extracted `city` and `countryCode` fields rather than raw HTTP responses. Runs created with v2 store full structured responses and raw provider payloads for replay.
- **Algorithm differences:** Nominatim does not perform pure polygon containment. Its [reverse documentation](https://nominatim.org/release-docs/latest/api/Reverse/) specifies that it finds the closest suitable OSM object at the requested zoom level.
- **Cambridge consistency:** Both `cambridge_ma` (scored in `data/coordinates.csv`) and `mit_cambridge` (unscored in `data/metro-vs-legal.csv`) lie inside Cambridge according to [MassGIS Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities).
- **Onde historical baseline vs. regression:** In the December 2026 article, Onde City API scored 22/26 on `dataset-2026-12-08` under `historical-2026-12` (20/26 under `tokyo-ward-sensitivity`, because it returned `Tokyo` at Haneda and Shibuya), and its raw responses were not archived in this repository. A later release (`dataset-2026-12-13`) matched all 26 historical rows after fixes informed by the suite. That later run is a product regression check, not an independent evaluation.

## Quick start

Zero runtime dependencies. Requires [Bun](https://bun.sh) 1.2+ or Node.js 22.6+ (GeoPackage `.gpkg` export requires Bun).

### 1. Replay archived runs offline

Replay a v2 archive using its exact archived scoring profile, task list, and SHA-256 suite verification:

```bash
bun run src/cli.ts replay results/us-ma-metro-boston-transects-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json --renormalize
```

Replay the historical December 2026 archive under the Tokyo ward sensitivity profile:

```bash
bun run src/cli.ts replay results/2026-12-13.json --scoring-profile tokyo-ward-sensitivity
```

### 2. Export results for QGIS

Export GeoJSON, flat CSV, or an atomic OGC GeoPackage (`.gpkg`) containing both `benchmark_results` points and `displacement_vectors` lines:

```bash
bun run src/cli.ts export results/us-ma-cambridge-somerville-addresses-2026-12-19.json \
  --export-geojson out/cambridge-somerville-addresses.geojson \
  --export-gpkg out/cambridge-somerville-addresses.gpkg \
  --export-csv out/cambridge-somerville-addresses.csv \
  --include-displacement
```

Open `out/cambridge-somerville-addresses.gpkg` in QGIS and filter by `address_outcome = 'incorrect'` or `municipality_outcome = 'incorrect'` to inspect failures and displacement vectors against reference boundaries.

### 3. Run providers against a suite

Run offline GeoNames baselines against a pinned local GeoNames dump:

```bash
bun run src/cli.ts run \
  --suite historical-2026-12 \
  --providers cities500,cities500-pop15k,15k-no-pplx \
  --geonames-file /path/to/cities500.zip \
  --out out/run-archive.json
```

Evaluate a local GeoJSON boundary file or imported PostGIS results (`{ "caseId": "...", "municipality": "...", "countryCode": "..." }`):

```bash
bun run src/cli.ts run \
  --suite us-ma-metro-boston-transects \
  --polygons /path/to/towns.geojson \
  --polygons-country US \
  --providers local-polygons
```

```bash
bun run src/cli.ts run \
  --suite us-ma-cambridge-somerville-addresses \
  --import /path/to/postgis-results.jsonl \
  --import-label "PostGIS local" \
  --providers imported
```

PostGIS exports must serialize 64-bit `bigint` identifiers outside JavaScript's safe integer range (`-9007199254740991` to `9007199254740991`) and postal codes with leading zeros (such as `02138`) as JSON strings. The runner rejects unsafe numeric identifiers and duplicate case keys, and it does not guess missing leading zeros.

Run hosted or self-hosted providers by setting environment variables (`NOMINATIM_BASE_URL`, `PHOTON_BASE_URL`, `GOOGLE_MAPS_API_KEY`, `MAPBOX_ACCESS_TOKEN`, `GEOAPIFY_API_KEY`, `LOCATIONIQ_API_KEY`, `ONDE_API_KEY`). Use `nominatim` / `locationiq` (`zoom=10`) for city suites and `nominatim-address` / `locationiq-address` (`zoom=18`) for street and address suites.

Note: The runner blocks runs above 30 cases against public `nominatim.openstreetmap.org`, `photon.komoot.io`, and `api.bigdatacloud.net` unless you configure a self-hosted base URL or pass `--allow-public-bulk`.

### 4. Generate suites and run tests

See [docs/massachusetts.md](docs/massachusetts.md) for the exact MassGIS and LINZ generator commands.

```bash
bun run src/cli.ts list-suites
bun run src/cli.ts list-providers
bun install
bun run typecheck
bun test
```

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| 1. Historical suite | Preserve the 26-coordinate stress test, correct terminology, and document evidence gaps | Complete |
| 2. Evaluation framework | Independent task scoring, verified offline replay, atomic GeoPackage/GeoJSON exports, and transect/perturbation generators | Complete (validated on MassGIS data) |
| 3. Massachusetts suite | Initial Metro Boston boundary transects (22 cases) and Cambridge address/recovery suite (24 cases) with archived runs | Initial suites published, statewide representative sample next |
| 4. New Zealand suite | Address and road evaluation built from LINZ reference data to validate a second addressing system | Planned |
| 5. Expansion | Additional regional authoritative suites, stratified representative samples, and verified multi-provider runs | Planned |

## Maintenance and license

Started by [Alatus Labs](https://alatus.dev). Licensed under [MIT](LICENSE).
