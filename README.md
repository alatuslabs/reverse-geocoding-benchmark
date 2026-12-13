# Reverse Geocoding Benchmark

A reproducible test-coordinate suite and zero-dependency runner comparing offline GeoNames nearest-neighbor lookups against boundary-aware reverse geocoders across 26 boundary-geometry failure cases: city-limit airports, megacity boroughs, outer neighborhoods, international border rivers, independent adjacent cities, and open water.

This is a targeted stress test of edge-case geometry, not a random sample of global traffic. On an ordinary coordinate near the center of a standalone city, a local nearest-neighbor index works fine. Paired with the write-up [Nearest-neighbor reverse geocoding vs city boundaries](https://onde.earth/blog/nearest-neighbor-reverse-geocoding).

## Results (2026-12-13)

Raw output for the six open and offline baselines is recorded in [`results/2026-12-13.json`](results/2026-12-13.json). The Onde City API row comes from the `dataset-2026-12-08` baseline run (running `onde` via the CLI requires `ONDE_API_KEY`).

| Provider | Score | Accuracy | Airports | Boroughs | Outer edges | Border rivers | Adjacent cities | Open water |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| GeoNames `cities500`¹ | 1/26 | 3.8% | 0/5 | 0/5 | 0/4 | 0/5 | 1/4 | 0/3 |
| GeoNames `cities15000` | 4/26 | 15.4% | 0/5 | 0/5 | 0/4 | 0/5 | 4/4 | 0/3 |
| GeoNames `15k, no PPLX` | 7/26 | 26.9% | 0/5 | 2/5 | 1/4 | 0/5 | 4/4 | 0/3 |
| Onde City API (`dataset-2026-12-08`)² | 22/26 | 84.6% | 4/5 | 5/5 | 4/4 | 4/5 | 3/4 | 2/3 |
| OSM Nominatim (`zoom=10`)³ | 24/26 | 92.3% | 4/5 | 4/5 | 4/4 | 5/5 | 4/4 | 3/3 |
| Photon (`properties.city`)⁴ | 24/26 | 92.3% | 4/5 | 5/5 | 4/4 | 5/5 | 3/4 | 3/3 |
| BigDataCloud (free city API)⁵ | 24/26 | 92.3% | 5/5 | 5/5 | 4/4 | 5/5 | 2/4 | 3/3 |

Offline nearest-neighbor lookups on GeoNames score 1/26 to 7/26, while boundary-aware providers score 22/26 to 24/26 on the initial baseline. The later release `dataset-2026-12-13` of Onde City API matches all 26 coordinates, but the table keeps `dataset-2026-12-08` as the baseline. The public OSM Nominatim server limits clients to 1 request per second and returns Tokyo wards instead of Tokyo. BigDataCloud returns the larger metro in `city` for adjacent independent cities such as Santa Monica and Cambridge.

1. **GeoNames `cities500` snapshot drift:** GeoNames updates `cities500.zip` daily. On the November 2026 snapshot used in the blog post (237,125 places), unfiltered `cities500` scored `2/26` (matching Santa Monica and Potsdam). On November 27, 2026, GeoNames updated `Südliche Innenstadt` (`PPLX`, population 7,899) inside Potsdam, dropping live `cities500` (237,791 places on 2026-12-13) to `1/26`.
2. **Onde City API baseline and follow-up release:** On `dataset-2026-12-08`, the API missed `ohare` (`Des Plaines`), `woodlands_sg` (`Johor Bahru`, MY), `cambridge_ma` (`Boston`), and `english_channel` (`Selsey`, GB). The follow-up release `dataset-2026-12-13` matches all 26 rows in `data/coordinates.csv`, while neighboring points beside a larger metro such as `mit_cambridge` (`42.3601, -71.0942`) still resolve to `Boston`. We keep `dataset-2026-12-08` as the baseline row so we do not grade fixes shipped after writing the test set.
3. **OSM Nominatim:** Misses `haneda` (`Ota`) and `shibuya` (`Shibuya`) because Tokyo's 23 special wards are mapped as independent municipalities. Returns `Greater London` for `heathrow` and `canary_wharf`, which counts as a match under the equivalence rules below (`22/26` without that equivalence).
4. **Photon:** Misses `ohare` (`Jefferson Township`, an Illinois civil township on `osm_value: service`) and `santa_monica` (`properties.city` is `null` because the returned `osm_value: city` feature places `"Santa Monica"` in `properties.name`). Falling back to `properties.city ?? properties.name` on `osm_value === "city"` lifts Photon to `25/26`.
5. **BigDataCloud:** Misses `santa_monica` (`Los Angeles`) and `cambridge_ma` (`Boston`) in `city` while keeping the local municipality in `locality`. On open water, `city` and `countryCode` are empty while `locality` holds strings such as `"Atlantic Ocean"` and `"English offshore region"`.

### Legal boundary vs everyday city (unscored)

Results from [`data/metro-vs-legal.csv`](data/metro-vs-legal.csv) on 2026-12-13 (Onde City API checked on `dataset-2026-12-13`):

| Place | Legal municipality | Metro city | `cities500` | Nominatim | Photon | BigDataCloud | Onde City API |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `paris_cdg` | Roissy-en-France | Paris | Roissy-en-France | Roissy-en-France | Roissy-en-France | Roissy-en-France | Paris |
| `newark_ewr` | Newark | New York City | Elizabeth | Newark | Newark | Newark | New York City |
| `mit_cambridge` | Cambridge | Boston | Cambridgeport | Cambridge | Cambridge | Boston | Boston |

## Quick start

Zero runtime dependencies. Works with [Bun](https://bun.sh) or Node.js 22.6+ (native TypeScript execution).

Run the offline GeoNames baselines only (downloads and caches `cities500.zip` in `.cache/`):

```bash
bun run src/cli.ts --providers cities500,cities15000,15k-no-pplx
```

With Node.js 22.6+:

```bash
node src/cli.ts --providers cities500,cities15000,15k-no-pplx
```

Run all public providers (includes a 1.1 s delay between Nominatim requests per its usage policy, about 1 minute total):

```bash
bun run src/cli.ts --metro-vs-legal
```

Set the environment variable of a keyed provider to include it in a run: `ONDE_API_KEY`, `GOOGLE_MAPS_API_KEY`, `MAPBOX_ACCESS_TOKEN`, `GEOAPIFY_API_KEY`, or `LOCATIONIQ_API_KEY`.

```bash
ONDE_API_KEY=onde_sk_... bun run src/cli.ts --metro-vs-legal
GOOGLE_MAPS_API_KEY=... MAPBOX_ACCESS_TOKEN=... bun run src/cli.ts --providers google,mapbox
```

Output Markdown or save a JSON snapshot:

```bash
bun run src/cli.ts --format markdown --out results/custom-run.json
```

Run unit tests and type checking:

```bash
bun install
bun run typecheck
bun test
```

## Test coordinates

[`data/coordinates.csv`](data/coordinates.csv) holds 26 unambiguous coordinates split across six geometry categories:

| Category | Count | What it tests |
| --- | ---: | --- |
| Airports | 5 | Major airports inside municipal limits (`LHR`, `FRA`, `ORD`, `HND`, `SIN`) |
| Boroughs | 5 | Districts and wards inside megacities (Shibuya, Brooklyn, Canary Wharf, Charlottenburg, Montmartre) |
| Outer edges | 4 | Peripheral neighborhoods closer to a neighboring town's center (Venice Beach, La Jolla, Staten Island, Spandau) |
| Border rivers | 5 | Riverfronts and straits opposite a closer foreign city (Windsor, Basel, Ciudad Juárez, Strasbourg, Woodlands) |
| Adjacent cities | 4 | Independent cities beside a larger metro (Santa Monica, Cambridge MA, Yokohama, Potsdam) |
| Open water | 3 | Ocean and offshore points that should return no city and no country |

[`data/metro-vs-legal.csv`](data/metro-vs-legal.csv) holds three supplementary unscored cases where strict legal boundaries and everyday city names disagree (`paris_cdg`, `newark_ewr`, and `mit_cambridge`).

## Methodology and scoring

- **Ground truth:** Each land coordinate in [`data/coordinates.csv`](data/coordinates.csv) is scored against the legal city and ISO 3166-1 alpha-2 country code at that point. Open-water coordinates (`expected_city` and `expected_country` empty) pass only when both the returned city and country code are empty.
- **Name normalization:** Trim whitespace, lowercase, NFC-normalize, and strip combining marks on Latin letters only (so `Ciudad Juarez` matches `Ciudad Juárez` without altering non-Latin scripts).
- **Documented equivalences** (defined in [`src/scoring.ts`](src/scoring.ts)):
  - `New York City` = `New York` = `City of New York`
  - `Frankfurt` = `Frankfurt am Main`
  - `London` = `Greater London`

### Provider extraction rules

Defined in [`src/geonames.ts`](src/geonames.ts) and [`src/providers.ts`](src/providers.ts):

| Provider | Query or filter | Extracted fields |
| --- | --- | --- |
| GeoNames baselines | Spherical Haversine nearest neighbor over `cities500.txt` (`cities500`, `population >= 15000`, `population >= 15000 && featureCode !== 'PPLX'`) | `name`, `countryCode` |
| OSM Nominatim | `zoom=10&accept-language=en&format=jsonv2` | `address.city ?? town ?? village ?? municipality`, `address.country_code` |
| Photon | `lang=en` | `features[0].properties.city`, `countrycode` |
| BigDataCloud | `localityLanguage=en` | `city`, `countryCode` |
| Onde City API | `/v1/cities/reverse` | `features[0].properties.name`, `country.code` |
| Google Maps Geocoding | `language=en` (`GOOGLE_MAPS_API_KEY`) | `locality` or `postal_town` (`long_name`), `country` (`short_name`) |
| Mapbox Geocoding v6 | `language=en&limit=1` (`MAPBOX_ACCESS_TOKEN`) | `context.place.name` (or `name` when `feature_type` is `place`), `context.country.country_code` |
| Geoapify Reverse Geocoding | `lang=en&format=geojson&limit=1` (`GEOAPIFY_API_KEY`) | `properties.city ?? town ?? village ?? municipality`, `country_code` |
| LocationIQ | `zoom=10&accept-language=en&addressdetails=1` (`LOCATIONIQ_API_KEY`) | `address.city ?? town ?? village ?? municipality`, `address.country_code` |

The runner activates Google Maps, Mapbox, Geoapify, and LocationIQ only when you set their environment variables. The results table does not include scores for these optional providers.

## Contributing

Pull requests are welcome:

- **Add a provider:** Implement a `ProviderDefinition` in [`src/providers.ts`](src/providers.ts) with polite rate limiting and strict response parsing. Providers that require an API key should activate only when their environment variable is set.
- **Propose coordinates:** Add unambiguous coordinates with a clear category and rationale to [`data/coordinates.csv`](data/coordinates.csv), or legal-vs-metro cases to [`data/metro-vs-legal.csv`](data/metro-vs-legal.csv), and run `bun test` to validate the CSV schema.

## About

Maintained by [Alatus Labs](https://alatus.dev), the team behind [Onde](https://onde.earth).

## License

[MIT](LICENSE)
