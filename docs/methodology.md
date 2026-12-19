# Methodology

This document defines how the framework models reverse geocoding tasks, classifies provider outcomes, versions extraction rules, and structures test suites.

## Independent tasks

Reverse geocoders serve different geographic use cases. A service built for city-level analytics should not be graded on house numbers, and an address geocoder should not lose points when a benchmark mixes municipal names with metropolitan names.

The runner scores nine tasks independently:

1. **`country`**: Exact match on ISO 3166-1 alpha-2 country code. Mismatches are counted as cross-border errors.
2. **`admin_hierarchy`**: Match on expected administrative levels (`admin1`, `admin2`, `admin3`). Summaries report both full-hierarchy match and per-level accuracy (`byAdminLevel`).
3. **`municipality`**: Match against the legal municipal jurisdiction at the coordinate. When cases include `boundary_distance_m`, results are also grouped by measured boundary distance.
4. **`locality`**: Match against the everyday or curated settlement name. If a provider returns the expected name in another hierarchy field (such as `admin1`, `admin3`, or `sublocality`), the entry sets `hierarchyMismatch: true`.
5. **`postal_code`**: Exact match after uppercasing and removing spaces and hyphens. When a case expects a country code, returning a conflicting country is `incorrect` and omitting the country code is `abstention`.
6. **`street`**: Match after Unicode normalization and common English street-suffix expansion (`St` to `Street`, `Ave` to `Avenue`, `Rd` to `Road`). Requires matching expected country and municipality; conflicting jurisdiction is `incorrect` and missing jurisdiction is `abstention`.
7. **`address`**: Evaluated on exact authoritative address points (`0m`). Preserves all valid `(houseNumber, street)` combinations co-located at the reference coordinate (`expected_valid_addresses`). Requires matching expected country and municipality (missing jurisdiction is `abstention`, conflicting jurisdiction is `incorrect`). Returning one valid house number or a multi-number list where every number is valid at the reference point (such as `23;25` for a `{23, 25}` duplex) is `correct`. Partial multi-number overlaps and spanning ranges are counted as `ambiguousAddress` (`incorrect`, `wrongBuilding: false`), distinct from genuinely wrong buildings (`wrongBuilding: true`) and street-only omissions (`abstention` with `streetMatched: true`).
8. **`address_recovery`**: Evaluated separately on perturbed coordinates (`>0m`) displaced from an authoritative address point. Measures how often a provider recovers the original address under positional noise without claiming the displaced coordinate legally belongs to that address or municipality.
9. **`water_uninhabited`**: Passes only when the provider returns a validated `status: "empty"` and every geographic field is absent. Imported records require an explicit `status: "empty"`; records with no geographic fields and no status are `malformed`, and records with `status: "error"` or `"timeout"` are `unavailable`.

## Provider extraction rules and displacement metrics

Because reverse geocoders expose different administrative schemas, scores depend on the extraction mapping as well as the underlying data. Every provider declares a versioned `extractionRuleVersion` and `extractionRule` in its archived `ProviderCapabilities`:

| Provider | Primary extraction rule (`v2.1.0`) | Coordinates & displacement |
| --- | --- | --- |
| `nominatim` (`zoom=10`), `nominatim-address` (`zoom=18`) | `municipality` from `address.city\|town\|village\|municipality\|borough\|city_district\|state`; `locality` from `address.city\|town\|village\|hamlet\|suburb`; `street` from `address.road`; `houseNumber` from `address.house_number` | Uses returned OSM feature `lat`/`lon` |
| `photon` | `municipality` from `properties.city` (or `properties.name` when `osm_value` is `city\|town\|village`); `street` from `properties.street`; `houseNumber` from `properties.housenumber` | Uses returned GeoJSON feature coordinates |
| `bigdatacloud` | Preserves distinct entities: `municipality` from `city`, `locality` from `locality`, `admin1` from `principalSubdivision`, `admin2` from `adminLevel=6`, `admin3` from most-specific `adminLevel=8` | Free client endpoint echoes query coordinates verbatim; marked `coordinatesEchoed: true` and excluded from displacement metrics and GIS vectors |
| `google` | Extracts `street_number`, `route`, and `postal_code` strictly from `results[0]`; `municipality` from `locality\|postal_town\|administrative_area_level_2\|administrative_area_level_1` | Uses `results[0].geometry.location` |
| `mapbox` | `municipality` from `context.place.name`; `locality` from `context.locality.name\|context.place.name`; `street` from `context.street.name`; `houseNumber` from `context.address.address_number` | Uses `features[0].geometry.coordinates` |
| `geoapify` | `municipality` from `properties.city\|town\|village\|municipality\|county`; `street` from `properties.street`; `houseNumber` from `properties.housenumber` | Uses `features[0].geometry.coordinates` |
| `onde` | `municipality` and `locality` from `properties.name`; `countryCode` from `properties.country.code`; `admin1` from `properties.region.name` | Uses returned GeoJSON feature coordinates |

When a provider (or the legacy `results/2026-12-13.json` snapshot) exposes only one city label, comparing its `municipality` and `locality` scores evaluates that single label against two reference definitions rather than two independent returned entities.

## Outcome separation

Each scored case receives one of seven outcomes:

| Outcome | Counted in `evaluated`? | Meaning |
| --- | --- | --- |
| `correct` | Yes | Response satisfies the task expectation |
| `incorrect` | Yes | Response is valid but returns the wrong geographic value |
| `abstention` | Yes | Provider returned an empty result or omitted a required field or jurisdiction |
| `false_positive` | Yes | Provider returned any geographic value for a water or uninhabited case |
| `unsupported` | No | Provider does not declare support for this task |
| `unavailable` | No | Network failure, timeout, HTTP error, or API error payload |
| `malformed` | No | Response did not match the provider's expected JSON schema |

Accuracy is always `correct / evaluated`. Separating `unavailable` and `malformed` from `evaluated` prevents outages or rate limits from lowering geographic accuracy or passing open-water cases.

Wilson 95% score confidence intervals are computed only when `suite.collection === "representative"`. Adversarial stress cases and correlated multi-offset perturbations have no defined probability sampling design, so confidence intervals are omitted for `adversarial` and `regression` suites.

## Suite collections and scoring profiles

Suites declare one of three collection types in `suite.json`:

- **`representative`**: Points drawn by a documented sampling design, stratified by geography and settlement density.
- **`adversarial`**: Hand-selected or generated geometry stress cases, including `historical-2026-12`, boundary transects, and address perturbations.
- **`regression`**: Cases covering previously observed failures for a specific product or dataset release.

Scoring profiles:

- **`authoritative`**: Uses the suite's reference-backed expectations directly (default for MassGIS and future official suites).
- **`historical-2026-12`**: Preserves the original December 2026 expectations for the 26-point suite.
- **`tokyo-ward-sensitivity`**: Changes only `haneda` (`Ota`) and `shibuya` (`Shibuya`) on `historical-2026-12` as a sensitivity check, while retaining the remaining 24 rows and London/Greater London equivalence.

Requesting a profile that is neither the suite's `defaultScoringProfile` nor declared in its `profileOverrides` fails explicitly.

Once a benchmark suite guides fixes to a geocoder, treat subsequent runs of that geocoder on the same suite as regression checks rather than independent evaluations.

## Boundary transects

The `generate-transects` command sorts input polygons canonically and creates paired test points on opposite sides of shared polygon boundaries at configurable nominal offsets (default: 10, 25, 50, 100, 250, and 1,000 meters).

For each candidate boundary edge:

1. Find the longest overlapping sub-segment shared with a neighboring polygon edge within 0.5 meters along both endpoints, requiring nonzero shared length (`>= minSegmentLengthM`, floored at 2m). Single-vertex contacts and gapped polygons are rejected regardless of input polygon order.
2. Skip any requested offset less than or equal to `--uncertainty`.
3. Verify with point-in-polygon containment that each point falls strictly inside its target polygon and outside every other polygon in the dataset.
4. Measure the actual distance from each point to its polygon boundary with `distanceToGeometryBoundaryMeters`. Reject points whose measured distance is not within 85% to 115% of the nominal offset or does not exceed `--uncertainty`, and record the measured distance in `boundary_distance_m`.

## Address perturbation

The `generate-perturbations` command groups all valid authoritative address records by coordinate before sampling, retains every valid `(houseNumber, street)` combination at each location, sorts groups canonically so input record order cannot change output, classifies placement metadata (`BC` building centroid, `BEP` building entry point, `PC` parcel centroid), optionally measures distance to municipal boundaries (`--municipalities`) and flags points within 5m as `boundary_sensitive`, and emits:

- Exact `0m` cases carrying `expected_*` and `expected_valid_addresses` columns for `address`, `street`, `postal_code`, `municipality`, and `country`.
- Displaced `>0m` cases carrying `recovery_*` and `recovery_valid_addresses` columns for the separate `address_recovery` task.

## Reproducibility and verified replay

Every v2 run archive (`--out`) records:

- `schemaVersion`, `scoringSpecVersion`, `scoringProfile`, `evaluatedTasks`, and `generatedAt`
- `suite.id`, `suite.version`, `suite.casesSha256`, `suite.manifestSha256`, and `suite.referenceConfigSha256` (digest covering the suite manifest, profile overrides, and cases CSV)
- Provider capabilities, configuration version, `extractionRuleVersion`, `extractionRule`, and dataset metadata (including the SHA-256 digest of extracted GeoNames text)
- Both normalized responses and raw provider JSON payloads

Running `bun run src/cli.ts replay <archive.json>` reproduces the archived `scoringProfile` and `evaluatedTasks` by default, verifies `scoringSpecVersion`, suite version, `casesSha256`, and `referenceConfigSha256`, and fails explicitly if the suite manifest, overrides, cases CSV, or scoring spec changed (unless `--allow-suite-mismatch` is passed). Legacy v1 archives fail explicitly if a non-default profile is requested without resolving the suite manifest.

## Name normalization and equivalences

Place names are NFC-normalized, lowercased, stripped of combining marks on Latin letters only (so `Ciudad Juárez` matches `Ciudad Juarez` without altering non-Latin scripts), and whitespace-collapsed.

Documented equivalence groups in `src/scoring.ts`:

- `New York City` = `New York` = `City of New York`
- `Frankfurt` = `Frankfurt am Main`
- `London` = `Greater London`
