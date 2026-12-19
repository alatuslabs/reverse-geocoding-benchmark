# Regional reference suites: Massachusetts and New Zealand

This guide explains how to build versioned regional suites from authoritative public GIS datasets using the framework's built-in generators.

## Milestone 3: Massachusetts (MassGIS)

Massachusetts provides authoritative municipal boundaries and classified address points in the public domain, and connects directly to the Cambridge examples in the historical suite.

### Reference datasets

1. **Municipal boundaries:** [MassGIS Data: Municipalities](https://www.mass.gov/info-details/massgis-data-municipalities) (`TOWNSSURVEY_POLY`, reprojected to EPSG:4326 GeoJSON). Key fields: `TOWN`, `TOWN_ID`.
2. **Authoritative address points:** [MassGIS Master Address Data: Basic Address Points](https://www.mass.gov/info-details/massgis-data-master-address-data-basic-address-points) (reprojected to EPSG:4326 GeoJSON). Key fields: `FULL_NUM`, `STREET_NAME`, `COMMUNITY_NAME`, `POSTCODE`, `POINT_TYPE`.

Convert downloaded shapefiles or FileGDB layers to WGS 84 GeoJSON with GDAL (`ogr2ogr`):

```bash
ogr2ogr -f GeoJSON -t_srs EPSG:4326 massgis-municipalities.geojson TOWNSSURVEY_POLY.shp
ogr2ogr -f GeoJSON -t_srs EPSG:4326 massgis-addresses.geojson MAD_BASIC_ADDRESS_POINTS.gdb
```

### Generate the boundary transect suite

Generate paired points across municipal borders at 10, 25, 50, 100, 250, and 1,000 meters, excluding distances at or below a 5-meter positional uncertainty threshold:

```bash
bun run src/cli.ts generate-transects \
  --input massgis-municipalities.geojson \
  --out-dir suites/us-ma-transects \
  --suite-id us-ma-transects \
  --geography us-ma \
  --country US \
  --name-prop TOWN \
  --id-prop TOWN_ID \
  --source "MassGIS Municipalities (TOWNSSURVEY_POLY)" \
  --uncertainty 5 \
  --max-stations 50 \
  --seed 20261219
```

### Generate the address perturbation suite

Generate displaced coordinates at 0, 5, 10, 25, 50, and 100 meters while keeping building, entrance, and parcel centroids separated:

```bash
bun run src/cli.ts generate-perturbations \
  --input massgis-addresses.geojson \
  --out-dir suites/us-ma-addresses \
  --suite-id us-ma-addresses \
  --geography us-ma \
  --country US \
  --source "MassGIS Basic Address Points" \
  --max-points 100 \
  --seed 20261219
```

### Run and inspect in QGIS

Evaluate a self-hosted Nominatim instance, hosted geocoders, or the local polygon containment baseline, and export a GeoPackage:

```bash
bun run src/cli.ts run \
  --suite suites/us-ma-transects/suite.json \
  --polygons massgis-municipalities.geojson \
  --providers local-polygons \
  --out out/us-ma-transects-run.json \
  --export-gpkg out/us-ma-transects.gpkg
```

Open `massgis-municipalities.geojson` alongside `out/us-ma-transects.gpkg` in QGIS to inspect boundary-distance failures and displacement vectors.

## Milestone 4: New Zealand (LINZ)

To validate the framework against a non-US addressing system, use [LINZ Road, Address, and Places Data](https://www.linz.govt.nz/products-services/data/types-linz-data/road-address-and-places-data):

- Download the NZ Street Address layer (`nz-street-address`) and NZ Suburbs and Localities layer as EPSG:4326 GeoJSON from the LINZ Data Service.
- Run `generate-perturbations` with `--country NZ --geography nz --source "LINZ NZ Street Address"`. The generator already recognizes LINZ column names (`address_number`, `road_name`, `suburb_locality`, `town_city`).
