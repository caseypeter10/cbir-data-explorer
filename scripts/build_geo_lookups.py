"""
Build zip-to-county.json and zip-to-city.json lookup files for the CBIR Data Explorer.

Sources used:
  - HUD USPS ZIP-Tract crosswalk (alternative free source) is one option, but the
    cleanest free source is the Census Bureau's HUD/USPS-style file. Here we use
    the existing TIGER 2024 ZCTA shapefile (already on disk) and a spatial join
    against the TIGER county and place shapefiles.

This produces:
  data/zip-to-county.json — { "95814": "Sacramento County", ... }
  data/zip-to-city.json   — { "95814": "Sacramento", ... }

Each ZCTA is assigned to the county/city whose polygon contains the ZCTA's
centroid. ZCTAs with centroids outside any city polygon get no city entry
(unincorporated areas).

Required data files (download once, free from Census):
  1. tl_2024_us_zcta520.shp           — already have at zcta_source/
  2. tl_2024_06_county.shp            — California county boundaries
  3. tl_2024_06_place.shp             — California "places" (cities + CDPs)

Download URLs:
  https://www2.census.gov/geo/tiger/TIGER2024/COUNTY/tl_2024_us_county.zip
  https://www2.census.gov/geo/tiger/TIGER2024/PLACE/tl_2024_06_place.zip

Place these unzipped folders alongside the existing zcta_source folder, e.g.:
  C:\\Users\\casey\\Documents\\zcta_source\\tl_2024_us_county\\tl_2024_us_county.shp
  C:\\Users\\casey\\Documents\\zcta_source\\tl_2024_06_place\\tl_2024_06_place.shp

Usage:
  C:\\Users\\casey\\AppData\\Local\\Programs\\Python\\Python310\\python.exe build_geo_lookups.py
"""

import json
import geopandas as gpd
from pathlib import Path

# Adjust these to where the shapefiles are on your machine
ZCTA_SHP   = r"C:\Users\casey\Documents\zcta_source\tl_2024_us_zcta520\tl_2024_us_zcta520.shp"
COUNTY_SHP = r"C:\Users\casey\Documents\zcta_source\tl_2024_us_county\tl_2024_us_county.shp"
PLACE_SHP  = r"C:\Users\casey\Documents\zcta_source\tl_2024_06_place\tl_2024_06_place.shp"

OUT_COUNTY = r"C:\Users\casey\mch01-explorer\data\zip-to-county.json"
OUT_CITY   = r"C:\Users\casey\mch01-explorer\data\zip-to-city.json"

print("Loading ZCTA shapefile...")
zcta = gpd.read_file(ZCTA_SHP)
print(f"  Total ZCTAs: {len(zcta)}")

# Filter to California zips by range + bounding box (same approach as ca-zips build)
if zcta.crs.to_epsg() != 4326:
    zcta = zcta.to_crs(epsg=4326)
zcta["zip_int"] = zcta["ZCTA5CE20"].astype(int)
zcta["centroid"] = zcta.geometry.centroid
zcta["lon"] = zcta.centroid.x
zcta["lat"] = zcta.centroid.y
ca = zcta[
    (zcta["zip_int"] >= 90001) & (zcta["zip_int"] <= 96162) &
    (zcta["lon"] >= -125) & (zcta["lon"] <= -114) &
    (zcta["lat"] >= 32) & (zcta["lat"] <= 43)
].copy()
print(f"  California ZCTAs: {len(ca)}")

# Build a "centroid points" GeoDataFrame for fast spatial joins
ca_pts = ca[["ZCTA5CE20", "centroid"]].rename(columns={"centroid": "geometry"})
ca_pts = gpd.GeoDataFrame(ca_pts, geometry="geometry", crs="EPSG:4326")

print("\nLoading county shapefile (filtering to California)...")
counties = gpd.read_file(COUNTY_SHP)
# California state FIPS code is "06"
counties = counties[counties["STATEFP"] == "06"].copy()
if counties.crs.to_epsg() != 4326:
    counties = counties.to_crs(epsg=4326)
print(f"  California counties: {len(counties)}")

print("Joining ZCTAs to counties (centroid-in-polygon)...")
zcta_county = gpd.sjoin(
    ca_pts, counties[["NAMELSAD", "geometry"]],
    how="left", predicate="within",
).drop(columns=["index_right"])
zcta_county["county"] = zcta_county["NAMELSAD"]

zip_to_county = {}
unmatched_county = 0
for _, row in zcta_county.iterrows():
    z = row["ZCTA5CE20"]
    c = row["county"]
    if isinstance(c, str) and c:
        zip_to_county[z] = c
    else:
        unmatched_county += 1
print(f"  Matched: {len(zip_to_county)}  Unmatched: {unmatched_county}")

print("\nLoading place shapefile...")
places = gpd.read_file(PLACE_SHP)
if places.crs.to_epsg() != 4326:
    places = places.to_crs(epsg=4326)
# CLASSFP: C1 = active incorporated place. Other classes are CDPs etc.
# We'll keep all "places" so unincorporated communities still show up.
print(f"  Places: {len(places)}")

print("Joining ZCTAs to places (centroid-in-polygon)...")
zcta_place = gpd.sjoin(
    ca_pts, places[["NAME", "geometry"]],
    how="left", predicate="within",
).drop(columns=["index_right"])
zcta_place["city"] = zcta_place["NAME"]

zip_to_city = {}
unmatched_city = 0
for _, row in zcta_place.iterrows():
    z = row["ZCTA5CE20"]
    c = row["city"]
    if isinstance(c, str) and c:
        zip_to_city[z] = c
    else:
        unmatched_city += 1
print(f"  Matched: {len(zip_to_city)}  Unmatched (likely unincorporated): {unmatched_city}")

# Make sure output folder exists
Path(OUT_COUNTY).parent.mkdir(parents=True, exist_ok=True)

with open(OUT_COUNTY, "w", encoding="utf-8") as f:
    json.dump(zip_to_county, f, indent=0, sort_keys=True)
with open(OUT_CITY, "w", encoding="utf-8") as f:
    json.dump(zip_to_city, f, indent=0, sort_keys=True)

print(f"\nWrote {OUT_COUNTY} ({Path(OUT_COUNTY).stat().st_size / 1024:.0f} KB)")
print(f"Wrote {OUT_CITY} ({Path(OUT_CITY).stat().st_size / 1024:.0f} KB)")
print(f"\nUnique counties: {len(set(zip_to_county.values()))}")
print(f"Unique cities:   {len(set(zip_to_city.values()))}")
