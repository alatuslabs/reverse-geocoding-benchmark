# Methodology

This document defines how the framework models reverse geocoding tasks, classifies provider outcomes, and structures test suites.

## Independent tasks

Reverse geocoders serve different geographic use cases. A service built for city-level analytics should not be graded on house numbers, and an address geocoder should not lose points when a benchmark mixes municipal names with metropolitan names.

The runner scores eight tasks independently:

1. **`country`**: Exact match on ISO 3166-1 alpha-2 country code. Mismatches are counted as cross-border errors.
2. **`admin_hierarchy`**: Exact normalized match on expected administrative levels (`admin1`, `admin2`, `admin3`).
3. **`municipality`**: Match against the legal municipal jurisdiction at the coordinate. When cases include `boundary_distance_m`, results are also grouped by distance from the boundary.
4. **`locality`**: Match against the everyday or curated settlement name. If a provider returns the expected name in another hierarchy field (such as `admin1` or `sublocality`), the entry sets `hierarchyMismatch: true`.
5. **`postal_code`**: Exact match after uppercasing and removing spaces and hyphens.
6. **`street`**: Match after Unicode normalization and common English street-suffix expansion (`St` to `Street`, `Ave` to `Avenue`, `Rd` to `Road`).
7. **`address`**: Requires both house number and street match. Entries that match the street but miss the house number are counted separately as wrong-building errors (`wrongBuildingCount`). When cases include `perturbation_distance_m`, results are grouped by offset bucket.
8. **`water_uninhabited`**: Passes only when the provider returns a legitimate empty result (`status: "empty"` or null place and country). Returning a place or country is counted as `false_positive`.

## Outcome separation

Each scored case receives one of seven outcomes:

| Outcome | Counted in `evaluated`? | Meaning |
| --- | --- | --- |
| `correct` | Yes | Response satisfies the task expectation |
| `incorrect` | Yes | Response is valid but returns the wrong geographic value |
| `abstention` | Yes | Provider returned an empty result or omitted the required field |
| `false_positive` | Yes | Provider returned a place or country for a water or uninhabited case |
| `unsupported` | No | Provider does not declare support for this task |
| `unavailable` | No | Network failure, timeout, HTTP error, or API error payload |
| `malformed` | No | Response did not match the provider's expected JSON schema |

Accuracy is always `correct / evaluated`. Separating `unavailable` and `malformed` from `evaluated` prevents outages or rate limits from lowering geographic accuracy or passing open-water cases.

For every task with `evaluated > 0`, the scorer computes a 95% Wilson score confidence interval. Interpret those intervals strictly within the suite's sampling design: confidence intervals on an adversarial suite measure precision over that stress set, not over global traffic.

## Suite collections

Suites declare one of three collection types in `suite.json`:

- **`representative`**: Points drawn by a documented sampling design, stratified by geography and settlement density.
- **`adversarial`**: Hand-selected or generated geometry stress cases, including `historical-2026-12`, boundary transects, and address perturbations.
- **`regression`**: Cases covering previously observed failures for a specific product or dataset release.

Once a benchmark suite guides fixes to a geocoder, treat subsequent runs of that geocoder on the same suite as regression checks rather than independent evaluations.

## Boundary transects

The `generate-transects` command creates paired test points on opposite sides of shared polygon boundaries at configurable offsets (default: 10, 25, 50, 100, 250, and 1,000 meters).

For each candidate boundary segment:

1. Compute the segment midpoint and perpendicular bearings into each adjacent polygon.
2. Skip any requested distance less than or equal to `--uncertainty` so reference geometry error does not exceed the tested offset.
3. Verify with point-in-polygon containment that each generated point falls strictly inside its target polygon and outside the neighboring polygon.

This measures the exact distance at which a geocoder transitions between jurisdictions across river borders, narrow corridors, enclaves, and conurbations.

## Address perturbation

The `generate-perturbations` command starts from authoritative address points and generates displaced query coordinates at configurable offsets (default: 0, 5, 10, 25, 50, and 100 meters) along deterministic seeded bearings.

Building centroids, building entrances, and parcel centroids are tagged separately in `centroid_type` (`building`, `entrance`, `parcel`, `unknown`) because their positional semantics differ.

## Reproducibility and replay

Every v2 run archive (`--out`) records:

- `schemaVersion` and `generatedAt`
- `suite.id`, `suite.version`, and the SHA-256 digest of the suite CSV (`casesSha256`)
- Provider capabilities, configuration version, and dataset metadata (including the SHA-256 digest of the GeoNames file when offline GeoNames providers run)
- Both normalized responses and raw provider JSON payloads

Run `bun run src/cli.ts replay <archive.json>` to evaluate an archived run under a different scoring profile or task filter without making network requests. Pass `--renormalize` to re-run updated provider normalizers over the stored raw payloads.

## Name normalization and equivalences

Place names are NFC-normalized, lowercased, stripped of combining marks on Latin letters only (so `Ciudad Juárez` matches `Ciudad Juarez` without altering non-Latin scripts), and whitespace-collapsed.

Documented equivalence groups in `src/scoring.ts`:

- `New York City` = `New York` = `City of New York`
- `Frankfurt` = `Frankfurt am Main`
- `London` = `Greater London`
