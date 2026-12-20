# Reverse Geocoding Benchmark

This repository evaluates reverse geocoders against geographic reference data across country, administrative hierarchy, municipality, locality, postal code, street, address, address recovery, and open-water tasks.

Run the published suites against hosted APIs, self-hosted geocoders, local GeoJSON polygons, or imported query results from a spatial database. Replay archived runs offline with SHA-256 suite verification, and export observations to GeoJSON, CSV, or OGC GeoPackage for QGIS.

## Published suites

| Suite | Collection | Geography | Cases | Reference data |
| --- | --- | --- | ---: | --- |
| [`historical-2026-12`](suites/historical-2026-12/suite.json) | `adversarial` | Global | 26 | Curated city boundary stress test |
| [`us-ma-metro-boston-transects`](suites/us-ma-metro-boston-transects/suite.json) | `adversarial` | Massachusetts | 22 | MassGIS Census 2020 Towns, `TOWN20` and `TOWN_ID` |
| [`us-ma-cambridge-somerville-addresses`](suites/us-ma-cambridge-somerville-addresses/suite.json) | `adversarial` | Cambridge and Somerville, MA | 24 | MassGIS Master Address Points with committed [`source-extract.geojson`](suites/us-ma-cambridge-somerville-addresses/source-extract.geojson) |

## Tasks and scoring rules

The runner reports each task, geography, and suite collection separately, with no combined leaderboard across mixed tasks.

| Task | Reference data | Primary metrics |
| --- | --- | --- |
| `country` | Country geometry | Correct country, cross-border errors |
| `admin_hierarchy` | Official administrative polygons | Full match and per-level accuracy for `admin1`, `admin2`, and `admin3` |
| `municipality` | Municipal boundaries | Containment accuracy, measured boundary-distance breakdown |
| `locality` | Curated settlement references | Correct locality, hierarchy mismatch count |
| `postal_code` | Official postal records | Exact normalized match, abstention rate |
| `street` | Named road networks | Normalized street match within jurisdiction, displacement |
| `address` | Reference address points at `0m` | Exact address, house-number mismatch rate, street-only abstentions |
| `address_recovery` | Displaced address points above `0m` | Recovery of the source address under coordinate offset |
| `water_uninhabited` | Land and water coverage | Validated-empty abstention accuracy, false-positive rate |

Each provider declares its supported tasks and request resolution. For OpenStreetMap Nominatim and LocationIQ, `nominatim` and `locationiq` query `zoom=10` for city tasks and skip street and address tasks, while `nominatim-address` and `locationiq-address` query `zoom=18` for building resolution. Execution errors, invalid JSON responses, and undeclared tasks map to `unavailable`, `malformed`, and `unsupported` outcomes outside `evaluated` accuracy and never pass open-water checks.

The runner computes Wilson 95% confidence intervals only for `representative` suites with a stated sampling design, not for `adversarial` or `regression` suites. Read [docs/methodology.md](docs/methodology.md) for the scoring specification, extraction rules, and outcome definitions.

## Massachusetts results

We generated both Massachusetts suites on December 19, 2026 from MassGIS ArcGIS FeatureServer layers at `arcgisserver.digital.mass.gov` and archived the raw JSON responses.

### Metro Boston boundary transects

The runner evaluates paired points at `25m`, `100m`, and `250m` across shared municipal borders between Boston, Brookline, Cambridge, and Somerville. Archived results live in [`results/us-ma-metro-boston-transects-2026-12-19.json`](results/us-ma-metro-boston-transects-2026-12-19.json):

| Provider | Country (22) | Municipality (22) | 10-25m | 50-100m | 100-250m |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local GeoJSON Polygon Containment, MassGIS | 22/22 (100.0%) | 22/22 (100.0%) | 8/8 | 8/8 | 6/6 |
| Photon | 22/22 (100.0%) | 20/22 (90.9%) | 6/8 | 8/8 | 6/6 |
| BigDataCloud, `city` field, v2.3.0 | 22/22 (100.0%) | 8/22 (36.4%) | 3/8 | 3/8 | 2/6 |

BigDataCloud returns `Boston` in `city` across the metro transect while placing non-Boston towns in `locality` and in `localityInfo.administrative` at `adminLevel: 8`. Reading `adminLevel: 8` resolves the outer offsets and misses only at `25m` on the Boston side, opposite Photon's `25m` misses on the Cambridge and Brookline sides. Because BigDataCloud's free client endpoint echoes query coordinates verbatim, the runner excludes it from displacement metrics and exported displacement lines.

Public OSM Nominatim hit HTTP 629 rate limits during the December 19 run, so this archive omits it. Set `NOMINATIM_BASE_URL` to evaluate a self-hosted instance.

### Cambridge and Somerville addresses

This suite samples MassGIS Master Address Points across building centroids, building entry points, and parcel centroids in Cambridge and Somerville. The generator groups co-located records before sampling so multi-number buildings keep all valid house numbers. The runner scores exact `0m` coordinates on address tasks and scores `25m` offsets separately on `address_recovery`. Archived runs live in [`results/us-ma-cambridge-somerville-addresses-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-2026-12-19.json) and [`results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json):

| Provider | Municipality (0m) | Postal code (0m) | Street (0m) | Address (0m) | House-num mismatch / Ambig / St-only (0m) | Address recovery (25m) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Photon, `01:46Z` archive | 11/12 (91.7%) | 10/12 (83.3%) | 10/12 (83.3%) | 4/12 (33.3%) | 5 / 0 / 1 | 0/12 (0.0%) |
| OSM Nominatim, `zoom=18`, `01:23Z` `0m` capture | 10/12 (83.3%) | 10/12 (83.3%) | 7/12 (58.3%) | 4/12 (33.3%) | 1 / 0 / 2 | n/a |
| OSM Nominatim, `zoom=18`, `01:46Z` rate-limited run | 4/4 (100.0%) | 3/4 (75.0%) | 3/4 (75.0%) | 2/4 (50.0%) | 0 / 0 / 1 | 0/3 (0.0%) |

The `01:23Z` archive preserves an earlier complete Nominatim capture on the `0m` coordinates before co-located grouping updated the `25m` offsets. Public Nominatim hit HTTP 629 rate limits partway through the `01:46Z` rerun.

Because point-only address references include no building footprints, a different house number on the matched street counts as a same-street house-number mismatch rather than a confirmed wrong building. Other misses come from street-only responses, border-adjacent points that snap into Somerville, upstream OSM address errors, and `25m` offsets that hit nearby streets or parks.

## Historical city suite

The [`historical-2026-12`](suites/historical-2026-12/suite.json) suite preserves the curated boundary stress cases in [`data/coordinates.csv`](data/coordinates.csv) and the supplementary metro-versus-legal cases in [`data/metro-vs-legal.csv`](data/metro-vs-legal.csv).

The default `historical-2026-12` profile expects `Tokyo` at `haneda` and `shibuya`. Rescoring [`results/2026-12-13.json`](results/2026-12-13.json) with `--scoring-profile tokyo-ward-sensitivity` expects the legal special wards `Ota` and `Shibuya` instead while keeping all other expectations and name equivalences unchanged:

| Provider | Country (23 land) | Municipality (`historical-2026-12`) | Municipality (`tokyo-ward-sensitivity`) | Water abstention (3 water) |
| --- | ---: | ---: | ---: | ---: |
| GeoNames `cities500` | 19/23 (82.6%) | 1/23 (4.3%) | 1/23 (4.3%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k) | 19/23 (82.6%) | 4/23 (17.4%) | 5/23 (21.7%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k, no PPLX) | 19/23 (82.6%) | 7/23 (30.4%) | 7/23 (30.4%) | 0/3 (3 false+) |
| OSM Nominatim (`zoom=10`) | 23/23 (100.0%) | 21/23 (91.3%) | 23/23 (100.0%) | 3/3 (0 false+) |
| Photon (`properties.city`) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |
| BigDataCloud (free client endpoint) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |

Because `results/2026-12-13.json` stored one extracted `city` string per provider, replaying `municipality` and `locality` against that file compares the same string against two reference definitions rather than two distinct returned fields.

### Historical disclosures

The December 13, 2026 run downloaded live GeoNames `cities500.zip` without saving the archive or its digest, so daily GeoNames updates shifted unfiltered `cities500` relative to the November 2026 snapshot in the companion article. That run's `cities15000` row also filtered `cities500.txt` by population rather than loading GeoNames' separate `cities15000.zip` file. In v2, that baseline is named `cities500-pop15k`, and `--geonames-file <path>` records the SHA-256 digest of the extracted text.

The legacy [`results/2026-12-13.json`](results/2026-12-13.json) file stored only extracted `city` and `countryCode` fields, whereas v2 archives store both normalized fields and raw provider JSON for replay. Nominatim itself does not run pure polygon containment. Its [reverse documentation](https://nominatim.org/release-docs/latest/api/Reverse/) states that it selects the closest suitable OSM object at the requested zoom level.

Raw responses for Onde City API on `dataset-2026-12-08` are not archived in `results/2026-12-13.json`, so the replay table omits that service. Later runs on `dataset-2026-12-13` include fixes informed by this suite and count only as product regression checks.

## Quick start

The runner has no runtime dependencies and runs on [Bun](https://bun.sh) 1.2+ or Node.js 22.6+. GeoPackage `.gpkg` export requires Bun.

### Replay archived runs

Replay a v2 archive with its saved scoring profile, task list, and SHA-256 suite checks:

```bash
bun run src/cli.ts replay results/us-ma-metro-boston-transects-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json --renormalize
```

Replay the December 2026 archive under the Tokyo ward sensitivity profile:

```bash
bun run src/cli.ts replay results/2026-12-13.json --scoring-profile tokyo-ward-sensitivity
```

### Export results for QGIS

Export GeoJSON, CSV, or an OGC GeoPackage containing `benchmark_results` points and `displacement_vectors` lines:

```bash
bun run src/cli.ts export results/us-ma-cambridge-somerville-addresses-2026-12-19.json \
  --export-geojson out/cambridge-somerville-addresses.geojson \
  --export-gpkg out/cambridge-somerville-addresses.gpkg \
  --export-csv out/cambridge-somerville-addresses.csv \
  --include-displacement
```

Open `out/cambridge-somerville-addresses.gpkg` in QGIS and filter by `address_outcome = 'incorrect'` or `municipality_outcome = 'incorrect'` to inspect failures and displacement lines against reference boundaries.

### Run providers

Run the offline GeoNames baselines against a local GeoNames file:

```bash
bun run src/cli.ts run \
  --suite historical-2026-12 \
  --providers cities500,cities500-pop15k,15k-no-pplx \
  --geonames-file /path/to/cities500.zip \
  --out out/run-archive.json
```

Evaluate a local GeoJSON polygon layer or imported PostGIS results formatted as `{ "caseId": "...", "municipality": "...", "countryCode": "..." }`:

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

PostGIS exports must serialize 64-bit `bigint` identifiers outside JavaScript's safe integer range, `-9007199254740991` to `9007199254740991`, and postal codes with leading zeros such as `02138` as JSON strings. The runner rejects unsafe numeric identifiers and duplicate case keys, and it does not guess missing leading zeros.

Run hosted or self-hosted providers by setting `NOMINATIM_BASE_URL`, `PHOTON_BASE_URL`, `GOOGLE_MAPS_API_KEY`, `MAPBOX_ACCESS_TOKEN`, `GEOAPIFY_API_KEY`, `LOCATIONIQ_API_KEY`, or `ONDE_API_KEY`. Use `nominatim` and `locationiq` for city suites at `zoom=10`, and `nominatim-address` and `locationiq-address` for street and address suites at `zoom=18`.

Note: The runner blocks runs above 30 cases against public `nominatim.openstreetmap.org`, `photon.komoot.io`, and `api.bigdatacloud.net` unless you set a self-hosted base URL or pass `--allow-public-bulk`.

### Generate suites and run tests

See [docs/massachusetts.md](docs/massachusetts.md) for the MassGIS and LINZ generator commands.

```bash
bun run src/cli.ts list-suites
bun run src/cli.ts list-providers
bun install
bun run typecheck
bun test
```

## License

Started by [Alatus Labs](https://alatus.dev). Licensed under [MIT](LICENSE).
