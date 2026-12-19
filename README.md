# Reverse Geocoding Benchmark

This repository evaluates reverse geocoders against geographic reference data across country, administrative hierarchy, municipality, locality, postal code, street, address, address recovery, and open-water tasks.

Run the published suites against hosted APIs, self-hosted geocoders, local GeoJSON polygons, or imported query results from your own spatial database. You can replay archived runs offline with SHA-256 suite verification and export observations to GeoJSON, CSV, or OGC GeoPackage for inspection in QGIS.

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

Each provider declares its supported tasks and request resolution. For OpenStreetMap Nominatim and LocationIQ, `nominatim` and `locationiq` query `zoom=10` for city tasks and skip street and address tasks, while `nominatim-address` and `locationiq-address` query `zoom=18` for building resolution. Execution errors (`unavailable`), invalid JSON responses (`malformed`), and undeclared tasks (`unsupported`) stay outside `evaluated` accuracy and never pass open-water checks.

The runner computes Wilson 95% confidence intervals only for `representative` suites with a stated sampling design, not for `adversarial` or `regression` suites. Read [docs/methodology.md](docs/methodology.md) for the full scoring specification, extraction rules, and outcome definitions.

## Massachusetts results

On December 19, 2026, we generated two Massachusetts suites from official MassGIS ArcGIS FeatureServer layers at `arcgisserver.digital.mass.gov`, ran them against live endpoints, and archived the raw JSON responses.

### Metro Boston boundary transects

The [`us-ma-metro-boston-transects`](suites/us-ma-metro-boston-transects/suite.json) suite places 22 paired points at measured distances of 25, 100, and 250 meters across shared municipal boundary segments of nonzero length between Boston, Brookline, Cambridge, and Somerville, with a 5-meter uncertainty filter. Replay the archived run from [`results/us-ma-metro-boston-transects-2026-12-19.json`](results/us-ma-metro-boston-transects-2026-12-19.json):

| Provider | Country (22) | Municipality (22) | 10-25m | 50-100m | 100-250m |
| --- | ---: | ---: | ---: | ---: | ---: |
| Local GeoJSON Polygon Containment, MassGIS | 22/22 (100.0%) | 22/22 (100.0%) | 8/8 | 8/8 | 6/6 |
| Photon | 22/22 (100.0%) | 20/22 (90.9%) | 6/8 | 8/8 | 6/6 |
| BigDataCloud, `city` field, v2.3.0 | 22/22 (100.0%) | 8/22 (36.4%) | 3/8 | 3/8 | 2/6 |

Photon missed two 25-meter points, `boston__cambridge_1_cambridge_25m` and `boston__brookline_2_brookline_25m`, returning `Boston` on both, and matched all 100-meter and 250-meter points.

Under the v2.3.0 extraction rule, `municipality` maps to BigDataCloud's top-level `city` field and `locality` maps to `locality`. BigDataCloud returned `Boston` in `city` across all 22 transect points, producing 8 of 22 municipal matches and 14 hierarchy mismatches. All 14 non-Boston points carried the expected municipality in `locality`. Reading the finest `adminLevel: 8` entry from `localityInfo.administrative` instead raises BigDataCloud to 20 of 22 matches, missing only two 25-meter Boston-side points near the Cambridge and Brookline borders. Because BigDataCloud's free client endpoint echoes the query coordinates verbatim, the runner excludes it from displacement metrics and exported displacement lines.

Public OSM Nominatim returned HTTP 629 rate-limit responses during the December 19 regeneration and is omitted from this archive. Set `NOMINATIM_BASE_URL` to a self-hosted instance to include it.

### Cambridge and Somerville addresses

The [`us-ma-cambridge-somerville-addresses`](suites/us-ma-cambridge-somerville-addresses/suite.json) suite samples 12 distinct MassGIS Master Address Points across `BC` building centroids, `BEP` building entry points, and `PC` parcel centroids in Cambridge and Somerville. The generator groups 56 co-located records from [`source-extract.geojson`](suites/us-ma-cambridge-somerville-addresses/source-extract.geojson) before sampling so multi-number buildings keep all valid house numbers. The suite evaluates the 12 points at `0m` on `country`, `municipality`, `postal_code`, `street`, and `address`, and evaluates 12 displaced points at `25m` separately on `address_recovery`.

Replay offline from the `01:46Z` 24-case run in [`results/us-ma-cambridge-somerville-addresses-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-2026-12-19.json) and the `01:23Z` 12-point `0m` Nominatim capture in [`results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json`](results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json):

| Provider | Municipality (0m) | Postal code (0m) | Street (0m) | Address (0m) | House-num mismatch / Ambig / St-only (0m) | Address recovery (25m) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Photon, `01:46Z` archive | 11/12 (91.7%) | 10/12 (83.3%) | 10/12 (83.3%) | 4/12 (33.3%) | 5 / 0 / 1 | 0/12 (0.0%) |
| OSM Nominatim, `zoom=18`, `01:23Z` `0m` capture | 10/12 (83.3%) | 10/12 (83.3%) | 7/12 (58.3%) | 4/12 (33.3%) | 1 / 0 / 2 | n/a |
| OSM Nominatim, `zoom=18`, `01:46Z` rate-limited run | 4/4 (100.0%) | 3/4 (75.0%) | 3/4 (75.0%) | 2/4 (50.0%) | 0 / 0 / 1 | 0/3 (0.0%) |

The `01:23Z` Nominatim archive preserves an earlier capture on the same 12 `0m` coordinates. Co-located record grouping changed the `25m` displaced coordinates, so those earlier `25m` responses are omitted. During the `01:46Z` rerun, public Nominatim returned HTTP 629 `unavailable` responses on 8 of 12 `0m` cases and 9 of 12 `25m` cases.

Across all 12 `0m` points, Photon and Nominatim tie at 4 of 12 exact address matches with different error patterns. Photon returns a different house number on the matched street on 5 cases and omits the house number on 1 case. Nominatim omits the house number on 2 cases, `22 New St` and `6|6A Chester St`, and returns a different house number on 1 case, `14 Cameron Ave` for `10 Cameron Ave`. Because point-only address references do not include building footprints, a different house number on the matched street counts as a same-street house-number mismatch rather than a confirmed wrong building.

Four sampled points carry multiple valid MassGIS house numbers at one coordinate: `23|25 Vincent St`, `6|6A Chester St`, `41|43 Fifth St`, and `181|185 Washington St`. Grouping those records lets Nominatim's `23;25 Vincent Street` on `3619138_0m` pass as an exact match.

Border proximity and upstream OSM data also affect several cases. Parcel centroid `3617887_0m` at `1437 Cambridge St` sits 0.4 meters from the MassGIS Census 2020 municipal border and is flagged `boundary_sensitive=true` in `cases.csv`. Nominatim snaps across the border to Somerville on `3617887_0m` and on `3617249_0m`, 10.1 meters from the border, while Photon also snaps `3617249_0m` to Somerville. On `3620324_0m`, both providers return transposed OSM postcode `02318` for `02138` and `2 Prescott Street` for `391 Harvard Street`.

On the 12 displaced `25m` recovery queries, Photon returned a different house number on the source street on 4 cases, snapped to neighboring or cross-street addresses on 6 cases, returned cross street `Columbia Street` without a house number on `3627289_25m` for 11 `incorrect` results total, and returned Alewife Linear Park with no street or house number on `3621954_25m` for 1 `abstention`. Across Nominatim's 3 non-rate-limited `25m` queries in the `01:46Z` run, 2 snapped to cross-street addresses, `3 Boston Street` and `97;97-R Walden Street`, and `3620324_25m` returned `Harvard Street` without a house number.

## Historical 26-point suite

The [`historical-2026-12`](suites/historical-2026-12/suite.json) suite preserves the 26 edge-case coordinates in [`data/coordinates.csv`](data/coordinates.csv) and 3 supplementary metro-versus-legal coordinates in [`data/metro-vs-legal.csv`](data/metro-vs-legal.csv) from December 2026.

### Replayed results from `results/2026-12-13.json`

The original `historical-2026-12` profile expected `Tokyo` for `haneda` and `shibuya`. Under Japanese law, Tokyo's 23 special wards are independent municipalities, `Ota` and `Shibuya`. Rescoring the committed responses with `--scoring-profile tokyo-ward-sensitivity` changes only those two expectations, keeps the other 24 rows and London / Greater London equivalence fixed, and breaks the three-way tie among the public services:

| Provider | Country (23 land) | Municipality (`historical-2026-12`) | Municipality (`tokyo-ward-sensitivity`) | Water abstention (3 water) |
| --- | ---: | ---: | ---: | ---: |
| GeoNames `cities500` | 19/23 (82.6%) | 1/23 (4.3%) | 1/23 (4.3%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k) | 19/23 (82.6%) | 4/23 (17.4%) | 5/23 (21.7%) | 0/3 (3 false+) |
| GeoNames `cities500` (pop >= 15k, no PPLX) | 19/23 (82.6%) | 7/23 (30.4%) | 7/23 (30.4%) | 0/3 (3 false+) |
| OSM Nominatim (`zoom=10`) | 23/23 (100.0%) | 21/23 (91.3%) | 23/23 (100.0%) | 3/3 (0 false+) |
| Photon (`properties.city`) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |
| BigDataCloud (free client endpoint) | 23/23 (100.0%) | 21/23 (91.3%) | 19/23 (82.6%) | 3/3 (0 false+) |

Because `results/2026-12-13.json` stored a single extracted `city` string per provider, replaying both `municipality` and `locality` against that file compares that one string against two reference definitions rather than two distinct returned fields.

### Historical disclosures

The December 13, 2026 run downloaded GeoNames `cities500.zip` from its live URL without saving the archive or its digest. The companion article used an earlier November 2026 snapshot where unfiltered `cities500` scored 2 of 26 instead of 1 of 26, and its `cities15000` row filtered `cities500.txt` to `population >= 15,000` rather than loading GeoNames' separate `cities15000.zip` file. In v2, that baseline is named `cities500-pop15k`, and `--geonames-file <path>` records the SHA-256 digest of the extracted GeoNames text.

The legacy [`results/2026-12-13.json`](results/2026-12-13.json) file also stored only extracted `city` and `countryCode` fields, whereas v2 archives store both normalized fields and raw provider JSON for replay. Nominatim itself does not run pure polygon containment. Its [reverse documentation](https://nominatim.org/release-docs/latest/api/Reverse/) states that it selects the closest suitable OSM object at the requested zoom level.

In the December 2026 article, Onde City API scored 22 of 26 on `dataset-2026-12-08` under `historical-2026-12`, and 20 of 26 under `tokyo-ward-sensitivity` because it returned `Tokyo` at Haneda and Shibuya. Its raw responses were not saved in this repository. A later release, `dataset-2026-12-13`, matched all 26 rows after fixes informed by the suite, including `cambridge_ma` in `data/coordinates.csv`, while `mit_cambridge` in `data/metro-vs-legal.csv` also lies inside Cambridge according to [MassGIS Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities). That later run is a product regression check, not an independent evaluation.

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

## Next suites

Planned additions include a stratified statewide Massachusetts sample, a New Zealand address and road suite built from LINZ reference data, and multi-provider runs across additional regional datasets.

## License

Started by [Alatus Labs](https://alatus.dev). Licensed under [MIT](LICENSE).
