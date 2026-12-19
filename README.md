# Reverse Geocoding Benchmark

An open framework for evaluating reverse geocoders against geographic reference data. Measure administrative boundary accuracy, locality assignment, street and address matching, and behavior near borders and coastlines.

Run published test suites against hosted APIs, self-hosted geocoders, local polygon files, or imported results from your own spatial database. Replay archived runs offline when scoring rules change, and export results to GeoJSON or GeoPackage for inspection in QGIS.

Current published results in this repository cover **a 26-coordinate stress test for city-level reverse geocoding** (`suites/historical-2026-12`). Regional municipal and address suites built from official MassGIS and LINZ datasets are next on the roadmap.

## Tasks and design principles

Results are reported separately for each task, geography, and suite collection. This framework does not publish a universal leaderboard across mixed tasks.

| Task | Reference data | Primary metrics |
| --- | --- | --- |
| `country` | Versioned country geometry | Correct country, cross-border errors |
| `admin_hierarchy` | Official administrative polygons | Accuracy across administrative levels |
| `municipality` | Municipal boundaries | Containment accuracy, boundary-distance breakdown |
| `locality` | Curated settlement references | Correct locality, hierarchy mismatch count |
| `postal_code` | Official postal records | Exact normalized match, abstention rate |
| `street` | Named road networks | Normalized street match, displacement in meters |
| `address` | Authoritative address points | Exact address, wrong-building rate, perturbation curve |
| `water_uninhabited` | Land and water coverage | Abstention accuracy, false-positive rate |

Every provider declares its supported tasks. Execution failures (`unavailable`), invalid payloads (`malformed`), and undeclared tasks (`unsupported`) stay separate from geographic accuracy and never pass open-water checks.

Read [docs/methodology.md](docs/methodology.md) for the full scoring specification, outcome definitions, and test-data design.

## Historical suite (`historical-2026-12`)

[`suites/historical-2026-12/suite.json`](suites/historical-2026-12/suite.json) preserves the original 26 hand-selected edge-case coordinates ([`data/coordinates.csv`](data/coordinates.csv)) and 3 supplementary metro-vs-legal coordinates ([`data/metro-vs-legal.csv`](data/metro-vs-legal.csv)) from December 2026.

All 26 coordinates were selected to expose specific geometry failure modes. Aggregate percentages on this suite do not represent random global traffic.

### Replayed results from `results/2026-12-13.json`

You can reproduce both tables below offline from the committed snapshot without network calls.

#### Municipality task: historical expectations vs. strict legal municipalities

In the original December 2026 ground truth (`historical-2026-12`), `haneda` and `shibuya` expected `Tokyo`. Under Japanese law, Tokyo's 23 special wards are independent municipalities (`Ota` and `Shibuya`). Rescoring the same committed responses with `--scoring-profile strict-municipality` changes the ranking of the three public services:

| Provider | Country (23 land) | Municipality (`historical-2026-12`) | Municipality (`strict-municipality`) | Water abstention (3 water) |
| --- | ---: | ---: | ---: | ---: |
| GeoNames `cities500` | 19/23 (82.6%) | 1/23 (4.3%) | 1/23 (4.3%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k) | 19/23 (82.6%) | 4/23 (17.4%) | 5/23 (21.7%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k, no PPLX) | 19/23 (82.6%) | 7/23 (30.4%) | 7/23 (30.4%) | 0/3 (3 false+) |
| OSM Nominatim (`zoom=10`) | 23/23 (100.0%) | 21/23 (91.3%) | 23/23 (100.0%) | 3/3 (0 false+) |
| Photon (`properties.city`) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |
| BigDataCloud (free client endpoint) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |

On the `locality` task (everyday city name `Tokyo` for `haneda` and `shibuya`), Nominatim, Photon, and BigDataCloud each score 21/23 (91.3%).

### Historical evidence gaps and disclosures

- **GeoNames download drift:** The committed 2026-12-13 run downloaded GeoNames `cities500.zip` from its live URL without archiving the file or its hash. The companion article used an earlier November 2026 snapshot where unfiltered `cities500` scored 2/26 instead of 1/26. Use `--geonames-file <path>` in v2 to pin a local archive and record its SHA-256 digest.
- **GeoNames filter naming:** The historical `cities15000` row filtered `cities500.txt` to `population >= 15,000` instead of loading GeoNames' separate `cities15000.zip` dump. In v2, this provider ID is `cities500-pop15k`.
- **Extracted fields in v1 archive:** [`results/2026-12-13.json`](results/2026-12-13.json) stored extracted `city` and `countryCode` fields rather than raw HTTP responses. Runs created with v2 store full structured responses and raw provider payloads for replay.
- **Algorithm differences:** Nominatim does not perform pure polygon containment. Its [reverse documentation](https://nominatim.org/release-docs/latest/api/Reverse/) specifies that it finds the closest suitable OSM object at the requested zoom level.
- **Cambridge consistency:** Both `cambridge_ma` (scored in `data/coordinates.csv`) and `mit_cambridge` (unscored in `data/metro-vs-legal.csv`) lie inside Cambridge according to [MassGIS Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities).
- **Onde historical baseline vs. regression:** In the December 2026 article, Onde City API scored 22/26 on `dataset-2026-12-08` under `historical-2026-12` (20/26 under `strict-municipality`, because it returned `Tokyo` at Haneda and Shibuya), and its raw responses were not archived in this repository. A later release (`dataset-2026-12-13`) matched all 26 historical rows after fixes informed by the suite. That later run is a product regression check, not an independent evaluation.

## Quick start

Zero runtime dependencies. Requires [Bun](https://bun.sh) 1.2+ or Node.js 22.6+ (GeoPackage `.gpkg` export requires Bun).

### 1. Replay archived results offline

Re-score the historical archive under strict legal municipality rules without making API calls:

```bash
bun run src/cli.ts replay results/2026-12-13.json --scoring-profile strict-municipality
```

### 2. Export results for QGIS

Export GeoJSON with per-task outcomes and failure reasons, or export an OGC GeoPackage (`.gpkg`):

```bash
bun run src/cli.ts export results/2026-12-13.json \
  --scoring-profile strict-municipality \
  --export-geojson out/historical.geojson \
  --export-gpkg out/historical.gpkg \
  --export-csv out/historical.csv
```

Open `out/historical.gpkg` or `out/historical.geojson` in QGIS, then filter by `country_outcome = 'incorrect'` or `municipality_outcome = 'incorrect'` to inspect failures against reference boundaries.

### 3. Run providers against a suite

Run offline GeoNames baselines against a pinned local GeoNames dump:

```bash
bun run src/cli.ts run \
  --suite historical-2026-12 \
  --providers cities500,cities500-pop15k,15k-no-pplx \
  --geonames-file /path/to/cities500.zip \
  --out out/run-archive.json
```

Evaluate a local GeoJSON boundary file or a country-polygon-prefiltered GeoNames baseline:

```bash
bun run src/cli.ts run \
  --suite historical-2026-12 \
  --polygons /path/to/municipalities.geojson \
  --providers local-polygons
```

Evaluate your own PostGIS query or local geocoder by importing a JSON or JSONL file (`{ "caseId": "...", "municipality": "...", "countryCode": "..." }`):

```bash
bun run src/cli.ts run \
  --suite historical-2026-12 \
  --import /path/to/postgis-results.jsonl \
  --import-label "PostGIS local" \
  --providers imported
```

Run hosted or self-hosted providers by setting environment variables (`NOMINATIM_BASE_URL`, `PHOTON_BASE_URL`, `GOOGLE_MAPS_API_KEY`, `MAPBOX_ACCESS_TOKEN`, `GEOAPIFY_API_KEY`, `LOCATIONIQ_API_KEY`, `HERE_API_KEY`, `OPENCAGE_API_KEY`, `ONDE_API_KEY`):

```bash
NOMINATIM_BASE_URL=http://127.0.0.1:8080 bun run src/cli.ts run \
  --suite suites/us-ma-transects/suite.json \
  --providers nominatim \
  --out out/ma-nominatim.json
```

Note: The runner blocks runs above 30 cases against public `nominatim.openstreetmap.org` and `api.bigdatacloud.net` unless you configure a self-hosted base URL or pass `--allow-public-bulk`.

### 4. Generate boundary transect and address perturbation suites

Generate paired points on both sides of shared polygon boundaries at 10, 25, 50, 100, 250, and 1,000 meters:

```bash
bun run src/cli.ts generate-transects \
  --input /path/to/massgis-municipalities.geojson \
  --out-dir suites/us-ma-transects \
  --suite-id us-ma-transects \
  --geography us-ma \
  --country US \
  --source "MassGIS Municipalities" \
  --uncertainty 5
```

Generate displaced address-point cases while keeping building, entrance, and parcel centroids separate:

```bash
bun run src/cli.ts generate-perturbations \
  --input /path/to/massgis-addresses.geojson \
  --out-dir suites/us-ma-addresses \
  --suite-id us-ma-addresses \
  --geography us-ma \
  --country US \
  --source "MassGIS Basic Address Points"
```

See [docs/massachusetts.md](docs/massachusetts.md) for the complete MassGIS and LINZ preparation workflow.

### 5. List suites, list providers, and run tests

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
| 2. Evaluation framework | Independent task scoring, versioned suites, offline replay, GIS exports, and transect/perturbation generators | Complete |
| 3. Massachusetts suite | Municipal containment, boundary transects, and address perturbation built from MassGIS reference data | Ready for data ingestion (see [docs/massachusetts.md](docs/massachusetts.md)) |
| 4. New Zealand suite | Address and road evaluation built from LINZ reference data to validate a second addressing system | Planned |
| 5. Global expansion | Additional regional authoritative suites, stratified representative samples, and versioned multi-provider snapshots | Planned |

## Contributing

Pull requests are welcome for:

- Authoritative regional suites with documented reference geometry sources and positional uncertainty metadata.
- Additional provider normalizers in `src/normalize.ts` and `src/providers.ts` with declared task capabilities.
- Scoring improvements and regression tests.

## Maintenance and license

Started by [Alatus Labs](https://alatus.dev). Licensed under [MIT](LICENSE).
