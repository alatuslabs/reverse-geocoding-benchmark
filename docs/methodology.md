# Methodology

This document defines how the framework models reverse geocoding tasks, classifies provider outcomes, versions extraction rules, and structures test suites.

## Independent tasks

Reverse geocoders serve different geographic use cases. A service built for city-level analytics should not be graded on house numbers, and an address geocoder should not lose points when a benchmark mixes municipal names with metropolitan names.

The runner scores nine tasks independently:

1. **`country`**: Exact match on ISO 3166-1 alpha-2 country code. Mismatches count as cross-border errors.
2. **`admin_hierarchy`**: Match on expected administrative levels (`admin1`, `admin2`, `admin3`). Summaries report both full-hierarchy match and per-level accuracy (`byAdminLevel`).
3. **`municipality`**: Match against the legal municipal jurisdiction at the coordinate. When cases include `boundary_distance_m`, summaries also group results by measured boundary distance.
4. **`locality`**: Match against the everyday or curated settlement name. If a provider returns the expected name in another hierarchy field (such as `admin1`, `admin3`, or `sublocality`), the entry sets `hierarchyMismatch: true`.
5. **`postal_code`**: Exact match after uppercasing and removal of spaces and hyphens.
6. **`street`**: Match after Unicode normalization and common English street-suffix expansion (`St` to `Street`, `Ave` to `Avenue`, `Rd` to `Road`).
7. **`address`**: Evaluated on exact authoritative address points (`0m`). Each case keeps all valid `(houseNumber, street)` pairs co-located at the reference coordinate (`expected_valid_addresses`). A response with one valid house number or a multi-number list where every number is valid at the reference point (such as `23;25` for a `{23, 25}` duplex) is `correct`. Partial multi-number overlaps and spanning ranges count as `ambiguousAddress` (`incorrect`, `wrongBuilding: false`). Non-matching house numbers on the expected street and jurisdiction count as same-street house-number mismatches. The scorer records them in the `wrongBuilding` and `wrongBuildingCount` v2 schema fields for compatibility. Those fields do not establish building-footprint identity and stay separate from street-only omissions (`abstention` with `streetMatched: true`).
8. **`address_recovery`**: Evaluated separately on perturbed coordinates (`>0m`) displaced from an authoritative address point. Measures how often a provider recovers the original address under positional noise without a claim that the displaced coordinate legally belongs to that address or municipality.
9. **`water_uninhabited`**: Passes only when the provider returns a validated `status: "empty"` and every geographic field is absent. Imported records require an explicit `status: "empty"`. The runner rejects imported or archived records as `malformed` when they declare `status: "empty"` with any geographic field, returned coordinate, or feature metadata (`featureType`, `providerFeatureId`). Records with no geographic fields and no status are `malformed`, and records with `status: "error"` or `"timeout"` are `unavailable`.

Uniform jurisdiction checks apply across tasks:

- When a case specifies an expected country code, `municipality`, `locality`, `admin_hierarchy`, `postal_code`, `street`, `address`, and `address_recovery` mark a conflicting country code as `incorrect` and an omitted country code as `abstention`.
- `street`, `address`, and `address_recovery` require `response.municipality` to match the expected municipality and never fall back to `response.locality`. A missing `municipality` is `abstention`, and a conflicting `municipality` is `incorrect`.

## Provider extraction rules and displacement metrics

Because reverse geocoders expose different administrative schemas, scores depend on the extraction mapping and the underlying data. Every provider declares a versioned `extractionRuleVersion` and `extractionRule` in its archived `ProviderCapabilities`:

| Provider | Primary extraction rule (`v2.3.0`) | Coordinates and displacement |
| --- | --- | --- |
| `nominatim` (`zoom=10`), `nominatim-address` (`zoom=18`), `locationiq` (`zoom=10`), `locationiq-address` (`zoom=18`) | `municipality` from `address.city\|town\|village\|municipality\|borough\|city_district`, `locality` from `address.city\|town\|village\|hamlet\|suburb\|municipality`, `street` from `address.road\|pedestrian\|footway`, `houseNumber` from `address.house_number` | Uses returned OSM feature `lat` and `lon` |
| `photon` | `municipality` and `locality` from `properties.city` (or `properties.name` when `osm_value` is `city\|town\|village`), `street` from `properties.street` (or `properties.name` when `type` is `street`), `houseNumber` from `properties.housenumber` | Uses returned GeoJSON feature coordinates |
| `bigdatacloud` | `municipality` from `city`, `locality` from `locality`, `admin1` from `principalSubdivision`, `admin2` from `adminLevel=6`, `admin3` from most-specific `adminLevel=8` | Free client endpoint echoes query coordinates verbatim. The runner marks it `coordinatesEchoed: true` and excludes it from displacement metrics and GIS vectors |
| `google` | Extracts all fields strictly from `results[0]` (never combines components across candidate entries): `municipality` from `locality\|postal_town\|administrative_area_level_3`, `locality` from `locality\|postal_town\|sublocality_level_1\|sublocality\|administrative_area_level_3`, `street` from `route`, `houseNumber` from `street_number`, `postalCode` from `postal_code` | Uses `results[0].geometry.location` |
| `mapbox` | `municipality` from `context.place.name` (or `properties.name` when `feature_type=place`), `locality` from `context.locality.name` with fallback to `municipality`, `street` from `context.street.name\|context.address.street_name` (or `properties.name` when `feature_type=street`), `houseNumber` from `context.address.address_number` | Uses `features[0].geometry.coordinates` |
| `geoapify` | `municipality` from `properties.city\|town\|village\|municipality`, `locality` from `properties.city\|town\|village\|suburb\|district\|municipality`, `street` from `properties.street`, `houseNumber` from `properties.housenumber` | Uses `features[0].geometry.coordinates` |
| `onde` | `municipality` and `locality` from `properties.name`, `countryCode` from `properties.country.code`, `admin1` from `properties.region.name` | Uses returned GeoJSON feature coordinates |

For `--import`, JSON and JSONL records accept strings or safe integers (`-9007199254740991` to `9007199254740991`) for `caseId` (`id`, `place`) and `providerFeatureId`. They also accept strings or non-negative safe integers for `houseNumber` and `postalCode`. Export 64-bit identifiers outside the JavaScript safe integer range (such as large PostGIS `bigint` or OSM IDs) as strings. Export postal codes with leading zeros (such as `02138` in Massachusetts) or letters as strings, because the runner does not guess omitted leading zeros. The runner rejects unsafe numeric identifiers and duplicate normalized case keys. It marks invalid field types and contradictory `status: "empty"` payloads as `malformed`.

For `bigdatacloud`, an open-water `empty` status requires a complete `localityInfo` response envelope with no error fields, no country or administrative entries, and one of three conditions: an empty `locality`, a water-body `informative` entry, or an exact marine region name. Coastal settlements such as `Ocean City` never pass open-water checks.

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

The `generate-transects` command sorts input polygons canonically and creates paired test points on opposite sides of shared polygon boundaries at configurable nominal offsets (default: 10, 25, 50, 100, 250, and 1,000 meters). It checks both outer rings and interior hole rings so enclave municipal boundaries generate paired transects regardless of polygon order.

For each candidate boundary edge:

1. Find the longest overlapping sub-segment shared with a neighboring polygon edge within 0.5 meters along both endpoints. The shared length must be nonzero (`>= minSegmentLengthM`, floored at 2m). The generator rejects single-vertex contacts and gapped polygons regardless of input polygon order.
2. Skip any requested offset less than or equal to `--uncertainty`.
3. Verify with point-in-polygon containment that each point falls strictly inside its target polygon and outside every other polygon in the dataset.
4. Measure the actual distance from each point to its polygon boundary with `distanceToGeometryBoundaryMeters`. Reject points whose measured distance is not within 85% to 115% of the nominal offset or does not exceed `--uncertainty`. Record the measured distance in `boundary_distance_m`.

## Address perturbation

The `generate-perturbations` command groups all valid authoritative address records by coordinate before sampling. It retains every valid `(houseNumber, street)` combination at each location and sorts groups canonically so input record order cannot change output.

The generator rejects co-located groups that have conflicting municipalities or conflicting postal codes rather than merging them. It selects `centroidType` and coordinates canonically independent of input record order. For LINZ inputs, `town_city` takes precedence over `suburb_locality`.

The generator classifies placement metadata (`BC` building centroid, `BEP` building entry point, `PC` parcel centroid). When `--municipalities` is passed, it measures distance to municipal boundaries and flags points within 5m as `boundary_sensitive`. It emits two sets of cases:

- Exact `0m` cases with `expected_*` and `expected_valid_addresses` columns for `address`, `street`, `postal_code`, `municipality`, and `country`.
- Displaced `>0m` cases with `recovery_*` and `recovery_valid_addresses` columns for the separate `address_recovery` task.

## Reproducibility and verified replay

Every v2 run archive (`--out`) records:

- `schemaVersion`, `scoringSpecVersion`, `scoringProfile`, `evaluatedTasks`, and `generatedAt`
- `suite.id`, `suite.version`, `suite.casesSha256`, `suite.manifestSha256`, and `suite.referenceConfigSha256` (digest covering the suite manifest, profile overrides, and cases CSV)
- Provider capabilities, configuration version, `extractionRuleVersion`, `extractionRule`, and dataset metadata (including the SHA-256 digest of extracted GeoNames text)
- Both normalized responses and raw provider JSON payloads

Running `bun run src/cli.ts replay <archive.json>` reproduces the archived `scoringProfile` and `evaluatedTasks` by default. It verifies `scoringSpecVersion`, suite version, `manifestSha256`, `casesSha256`, and `referenceConfigSha256`, and it fails if the suite manifest, overrides, cases CSV, or scoring spec changed (unless you pass `--allow-suite-mismatch`). The `--renormalize` flag re-runs the current normalizers over stored `raw` payloads across all hosted, self-hosted, and `imported` provider runs. Each renormalized provider run keeps its archived `extractionRuleVersion` and `extractionRule` as provenance and records `renormalized: true`, `effectiveExtractionRuleVersion`, and `effectiveExtractionRule`. Legacy v1 archives fail explicitly if you request a non-default profile without a resolved suite manifest.

GeoJSON, CSV, and GeoPackage exports emit rows only for recorded or evaluated observations and omit uncaptured suite cases.

## Name normalization and equivalences

Place names are NFC-normalized, lowercased, stripped of combining marks on Latin letters only (so `Ciudad Juárez` matches `Ciudad Juarez` without altering non-Latin scripts), and whitespace-collapsed.

Documented equivalence groups in `src/scoring.ts`:

- `New York City` = `New York` = `City of New York`
- `Frankfurt` = `Frankfurt am Main`
- `London` = `Greater London`
