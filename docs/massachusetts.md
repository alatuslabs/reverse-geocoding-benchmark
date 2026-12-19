# Regional reference suites: Massachusetts and New Zealand

This guide documents how the committed Massachusetts suites were built from official MassGIS REST services and how to generate larger regional suites from downloaded MassGIS or LINZ layers.

## Massachusetts (MassGIS)

Two initial Massachusetts suites are committed in this repository along with their 2026-12-19 archived runs:

- [`suites/us-ma-metro-boston-transects/`](../suites/us-ma-metro-boston-transects/suite.json) (`22` cases) and [`results/us-ma-metro-boston-transects-2026-12-19.json`](../results/us-ma-metro-boston-transects-2026-12-19.json)
- [`suites/us-ma-cambridge-addresses/`](../suites/us-ma-cambridge-addresses/suite.json) (`24` cases) and [`results/us-ma-cambridge-addresses-2026-12-19.json`](../results/us-ma-cambridge-addresses-2026-12-19.json)

### Official MassGIS sources and field schemas

1. **Municipal boundaries:** [MassGIS Data: Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities) (`TOWNSSURVEY_POLY` shapefile with `TOWN` and `TOWN_ID`) or the live MassGIS ArcGIS FeatureServer `AGOL/Census2020_Towns/FeatureServer/2` (`TOWN20`, `TOWN_ID`, `GEOID20`).
2. **Master Address Data:** [MassGIS Basic Address Points](https://www.mass.gov/info-details/massgis-data-master-address-data-basic-address-points) shapefile/FileGDB (`ADDR_PT_ID`, `FULL_NUM`, `STREETNAME`, `COMMUNITY_NAME`, `POSTCODE`, `POINT_TYPE`) or the live FeatureServer `AGOL/MassGIS_Master_Address_Points/FeatureServer/0` (`MASTER_ADDRESS_ID`, `FULL_NUMBER_STANDARDIZED`, `STREET_NAME`, `GEOGRAPHIC_TOWN`, `COMMUNITY_NAME`, `POSTCODE`, `POINT_TYPE`).

Both address schemas use the same `POINT_TYPE` placement codes, which the generator maps automatically:

- `BC` maps to `building` (building centroid)
- `BEP` maps to `entrance` (building entry point)
- `PC` maps to `parcel` (parcel centroid)

### Reproducing the MassGIS FeatureServer extracts

Fetch WGS 84 GeoJSON directly from MassGIS ArcGIS Server:

```bash
curl -fsSL \
  "https://arcgisserver.digital.mass.gov/arcgisserver/rest/services/AGOL/Census2020_Towns/FeatureServer/2/query?where=TOWN20+IN+(%27CAMBRIDGE%27,%27BOSTON%27,%27SOMERVILLE%27,%27BROOKLINE%27,%27WATERTOWN%27)&outFields=TOWN20,TOWN_ID,GEOID20,COUNTY20&outSR=4326&f=geojson" \
  -o towns.geojson
```

Generate the boundary transect suite (5m uncertainty filter, measured boundary distances):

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

Generate the authoritative address (`0m`) and recovery (`25m`) suite from a Basic Address Points or Master Address Points GeoJSON extract:

```bash
bun run src/cli.ts generate-perturbations \
  --input massgis-addresses.geojson \
  --out-dir suites/us-ma-cambridge-addresses \
  --suite-id us-ma-cambridge-addresses \
  --geography us-ma \
  --country US \
  --source "MassGIS Master Address Points" \
  --distances 0,25 \
  --max-points 12 \
  --seed 20261219
```

### Replaying and exporting for QGIS

```bash
bun run src/cli.ts replay results/us-ma-metro-boston-transects-2026-12-19.json --renormalize
bun run src/cli.ts export results/us-ma-cambridge-addresses-2026-12-19.json \
  --export-gpkg out/cambridge-addresses.gpkg \
  --export-geojson out/cambridge-addresses.geojson \
  --include-displacement
```

Open `towns.geojson` alongside `out/cambridge-addresses.gpkg` in QGIS to inspect `benchmark_results` points and `displacement_vectors` lines.

## Milestone 4: New Zealand (LINZ)

To validate the framework against a non-US addressing system, use [LINZ Road, Address, and Places Data](https://www.linz.govt.nz/products-services/data/types-linz-data/road-address-and-places-data):

- Export the NZ Street Address layer (`nz-street-address`) and NZ Suburbs and Localities layer as EPSG:4326 GeoJSON from the LINZ Data Service.
- Run `generate-perturbations` with `--country NZ --geography nz --source "LINZ NZ Street Address"`. The generator reads LINZ column names (`address_id`, `address_number`, `road_name`, `suburb_locality`, `town_city`).
