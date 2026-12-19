# Methodology

This document defines how the framework models reverse geocoding tasks, classifies provider outcomes, and structures test suites.

## Independent tasks

Reverse geocoders serve different geographic use cases. A service built for city-level analytics should not be graded on house numbers, and an address geocoder should not lose points when a benchmark mixes municipal names with metropolitan names.

The runner scores nine tasks independently:

1. **`country`**: Exact match on ISO 3166-1 alpha-2 country code. Mismatches are counted as cross-border errors.
2. **`admin_hierarchy`**: Match on expected administrative levels (`admin1`, `admin2`, `admin3`). Summaries report both full-hierarchy match and per-level accuracy (`byAdminLevel`).
3. **`municipality`**: Match against the legal municipal jurisdiction at the coordinate. When cases include `boundary_distance_m`, results are also grouped by measured boundary distance.
4. **`locality`**: Match against the everyday or curated settlement name. If a provider returns the expected name in another hierarchy field (such as `admin1` or `sublocality`), the entry sets `hierarchyMismatch: true`.
5. **`postal_code`**: Exact match after uppercasing and removing spaces and hyphens, within the expected country.
6. **`street`**: Match after Unicode normalization and common English street-suffix expansion (`St` to `Street`, `Ave` to `Avenue`, `Rd` to `Road`), verified against expected country and municipality.
7. **`address`**: Evaluated on exact authoritative address points (`0m`). Requires house number, street, municipality, and country match. Wrong house number on the right street counts as `wrongBuilding` (`incorrect`), while returning the right street with no house number counts as street-only `abstention` (`streetOnlyAbstentionCount`).
8. **`address_recovery`**: Evaluated separately on perturbed coordinates (`>0m`) displaced from an authoritative address point. Measures how often a provider recovers the original address under positional noise without claiming the displaced coordinate legally belongs to that address or municipality.
9. **`water_uninhabited`**: Passes only when the provider returns `status: "empty"` and every geographic field is absent. Returning any street, postcode, municipality, locality, or country is counted as `false_positive`.

## Municipality vs. locality fields

Some providers expose separate fields (for example OSM `address.municipality` vs. `address.city`, or BigDataCloud `city` vs. `locality`). Other providers and the legacy `results/2026-12-13.json` snapshot expose only one city label, which normalizers map into both `municipality` and `locality`. When a provider returns one label, comparing its `municipality` and `locality` scores evaluates that single label against two reference definitions rather than two independent returned entities.

## Outcome separation

Each scored case receives one of seven outcomes:

| Outcome | Counted in `evaluated`? | Meaning |
| --- | --- | --- |
| `correct` | Yes | Response satisfies the task expectation |
| `incorrect` | Yes | Response is valid but returns the wrong geographic value |
| `abstention` | Yes | Provider returned an empty result or omitted the required field |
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

Once a benchmark suite guides fixes to a geocoder, treat subsequent runs of that geocoder on the same suite as regression checks rather than independent evaluations.

## Boundary transects

The `generate-transects` command creates paired test points on opposite sides of genuinely shared polygon boundaries at configurable nominal offsets (default: 10, 25, 50, 100, 250, and 1,000 meters).

For each candidate boundary segment:

1. Verify that the segment midpoint lies within 0.5 meters of the neighboring polygon's boundary so polygons separated by a gap are rejected.
2. Skip any requested offset less than or equal to `--uncertainty`.
3. Verify with point-in-polygon containment that each point falls strictly inside its target polygon and outside every other polygon in the dataset.
4. Measure the actual distance from each point to its polygon boundary with `distanceToGeometryBoundaryMeters`. Reject points whose measured distance is not within 85% to 115% of the nominal offset or does not exceed `--uncertainty`, and record the measured distance in `boundary_distance_m`.

## Address perturbation

The `generate-perturbations` command starts from authoritative address points, deduplicates identical coordinates, classifies placement metadata (`BC` building centroid, `BEP` building entry point, `PC` parcel centroid), and emits:

- Exact `0m` cases carrying `expected_*` columns for `address`, `street`, `postal_code`, `municipality`, and `country`.
- Displaced `>0m` cases carrying `recovery_*` columns for the separate `address_recovery` task.

## Reproducibility and verified replay

Every v2 run archive (`--out`) records:

- `schemaVersion`, `scoringSpecVersion`, `scoringProfile`, `evaluatedTasks`, and `generatedAt`
- `suite.id`, `suite.version`, and the SHA-256 digest of the suite CSV (`casesSha256`)
- Provider capabilities, configuration version (such as `2.0.0-zoom10` vs. `2.0.0-zoom18`), and dataset metadata (including GeoNames SHA-256 digest)
- Both normalized responses and raw provider JSON payloads

Running `bun run src/cli.ts replay <archive.json>` reproduces the archived `scoringProfile` and `evaluatedTasks` by default, verifies the resolved suite version and SHA-256 hash, and fails explicitly if the suite is missing or modified (unless `--allow-suite-mismatch` is passed). Pass `--renormalize` to re-run updated normalizers over the stored raw payloads.

## Name normalization and equivalences

Place names are NFC-normalized, lowercased, stripped of combining marks on Latin letters only (so `Ciudad Juárez` matches `Ciudad Juarez` without altering non-Latin scripts), and whitespace-collapsed.

Documented equivalence groups in `src/scoring.ts`:

- `New York City` = `New York` = `City of New York`
- `Frankfurt` = `Frankfurt am Main`
- `London` = `Greater London`
