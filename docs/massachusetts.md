# Regional reference suites: Massachusetts and New Zealand

This guide documents how the committed Massachusetts suites were built from official MassGIS REST services and how to regenerate them byte-for-byte.

## Massachusetts (MassGIS)

Two initial Massachusetts suites are committed in this repository along with their 2026-12-19 archived runs:

- [`suites/us-ma-metro-boston-transects/`](../suites/us-ma-metro-boston-transects/suite.json) (`22` cases) and [`results/us-ma-metro-boston-transects-2026-12-19.json`](../results/us-ma-metro-boston-transects-2026-12-19.json)
- [`suites/us-ma-cambridge-somerville-addresses/`](../suites/us-ma-cambridge-somerville-addresses/suite.json) (`24` cases, with committed [`source-extract.geojson`](../suites/us-ma-cambridge-somerville-addresses/source-extract.geojson)), [`results/us-ma-cambridge-somerville-addresses-2026-12-19.json`](../results/us-ma-cambridge-somerville-addresses-2026-12-19.json) (`01:46Z` 24-case run), and [`results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json`](../results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json) (`01:23Z` complete 12-point `0m` Nominatim capture)

### Official MassGIS sources and field schemas

1. **Municipal boundaries:** [MassGIS Data: Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities) (`TOWNSSURVEY_POLY` shapefile with `TOWN` and `TOWN_ID`) or the live MassGIS ArcGIS FeatureServer `AGOL/Census2020_Towns/FeatureServer/2` (`TOWN20`, `TOWN_ID`, `GEOID20`).
2. **Master Address Data:** [MassGIS Basic Address Points](https://www.mass.gov/info-details/massgis-data-master-address-data-basic-address-points) shapefile/FileGDB (`ADDR_PT_ID`, `ADDR_NUM`, `STREETNAME`, `TOWN`, `ZIPCODE`, `POINT_TYPE`) or the live FeatureServer `AGOL/MassGIS_Master_Address_Points/FeatureServer/0` (`MASTER_ADDRESS_ID`, `CENTROID_ID`, `FULL_NUMBER_STANDARDIZED`, `STREET_NAME`, `GEOGRAPHIC_TOWN`, `COMMUNITY_NAME`, `POSTCODE`, `POINT_TYPE`).

Both address schemas use the same `POINT_TYPE` placement codes, which the generator maps automatically:

- `BC` maps to `building` (building centroid)
- `BEP` maps to `entrance` (building entry point)
- `PC` maps to `parcel` (parcel centroid)

### Reproducing the MassGIS FeatureServer extracts

Fetch WGS 84 municipal boundary polygons directly from MassGIS ArcGIS Server:

```bash
curl -fsSL \
  "https://arcgisserver.digital.mass.gov/arcgisserver/rest/services/AGOL/Census2020_Towns/FeatureServer/2/query?where=TOWN20+IN+(%27CAMBRIDGE%27,%27BOSTON%27,%27SOMERVILLE%27,%27BROOKLINE%27,%27WATERTOWN%27)&outFields=TOWN20,TOWN_ID,GEOID20,COUNTY20&outSR=4326&f=geojson" \
  -o towns.geojson
```

Generate the boundary transect suite (5m uncertainty filter, shared boundary segments of nonzero length, measured boundary distances):

```bash
bun run src/cli.ts generate-transects \
  --input towns.geojson \
  --out-dir suites/us-ma-metro-boston-transects \
  --suite-id us-ma-metro-boston-transects \
  --geography us-ma \
  --country US \
  --name-prop TOWN20 \
  --id-prop TOWN_ID \
  --source "MassGIS Census 2020 Towns (arcgisserver.digital.mass.gov/AGOL/Census2020_Towns/FeatureServer/2)" \
  --distances 25,100,250 \
  --uncertainty 5 \
  --max-stations 4 \
  --seed 20261219
```

Fetch all 56 MassGIS Master Address Points records sharing the 12 sampled `CENTROID_ID`s (including every co-located unit and duplex house number at each coordinate, ordered by `MASTER_ADDRESS_ID ASC`). The exact snapshot retrieved on 2026-12-19 is committed at [`suites/us-ma-cambridge-somerville-addresses/source-extract.geojson`](../suites/us-ma-cambridge-somerville-addresses/source-extract.geojson):

```bash
curl -fsSL \
  "https://arcgisserver.digital.mass.gov/arcgisserver/rest/services/AGOL/MassGIS_Master_Address_Points/FeatureServer/0/query?where=CENTROID_ID+IN+(%27M_229599_904189%27,%27M_230504_905326%27,%27M_230818_904211%27,%27M_230852_904550%27,%27M_230902_904816%27,%27M_231808_902475%27,%27M_232755_902723%27,%27M_233040_901756%27,%27M_233436_902710%27,%27M_233688_903355%27,%27M_234325_902447%27,%27M_234443_902055%27)&outFields=MASTER_ADDRESS_ID,CENTROID_ID,FULL_NUMBER_STANDARDIZED,STREET_NAME,GEOGRAPHIC_TOWN,COMMUNITY_NAME,POSTCODE,COUNTY,STATE,POINT_TYPE&orderByFields=MASTER_ADDRESS_ID+ASC&outSR=4326&f=geojson" \
  -o suites/us-ma-cambridge-somerville-addresses/source-extract.geojson
```

Generate the authoritative address (`0m`) and recovery (`25m`) suite. The command groups co-located house numbers before sampling and measures distance to Census 2020 municipal boundaries:

```bash
bun run src/cli.ts generate-perturbations \
  --input suites/us-ma-cambridge-somerville-addresses/source-extract.geojson \
  --out-dir suites/us-ma-cambridge-somerville-addresses \
  --suite-id us-ma-cambridge-somerville-addresses \
  --geography us-ma-cambridge-somerville \
  --country US \
  --source "MassGIS Master Address Points (arcgisserver.digital.mass.gov/AGOL/MassGIS_Master_Address_Points/FeatureServer/0)" \
  --municipalities towns.geojson \
  --muni-name-prop TOWN20 \
  --muni-id-prop TOWN_ID \
  --distances 0,25 \
  --max-points 12 \
  --seed 20261219
```

Because `generate-perturbations` groups records by coordinate and sorts groups canonically before seeded sampling, reversing or permuting feature order in `source-extract.geojson` reproduces the exact same CSV.

### Replaying and exporting for QGIS

```bash
bun run src/cli.ts replay results/us-ma-metro-boston-transects-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-2026-12-19.json --renormalize
bun run src/cli.ts replay results/us-ma-cambridge-somerville-addresses-nominatim-0m-2026-12-19.json --renormalize
bun run src/cli.ts export results/us-ma-cambridge-somerville-addresses-2026-12-19.json \
  --export-gpkg out/cambridge-somerville-addresses.gpkg \
  --export-geojson out/cambridge-somerville-addresses.geojson \
  --include-displacement
```

Open `towns.geojson` alongside `out/cambridge-somerville-addresses.gpkg` in QGIS to inspect `benchmark_results` points and `displacement_vectors` lines.

## Milestone 4: New Zealand (LINZ)

To validate the framework against a non-US addressing system, use [LINZ Road, Address, and Places Data](https://www.linz.govt.nz/products-services/data/types-linz-data/road-address-and-places-data):

- Export the NZ Street Address layer (`nz-street-address`) and NZ Suburbs and Localities layer as EPSG:4326 GeoJSON from the LINZ Data Service.
- Run `generate-perturbations` with `--country NZ --geography nz --source "LINZ NZ Street Address"`. The generator reads LINZ column names (`address_id`, `address_number`, `road_name`, `suburb_locality`, `town_city`), and `town_city` takes precedence over `suburb_locality`.
