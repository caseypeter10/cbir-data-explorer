"""
Build geo lookup files AND simplified GeoJSON files for the
California Building Industry Research Data Explorer.

Outputs (relative to project root):
  geo/zip-to-county.json           — { "95814": "Sacramento County", ... }
                                     One county per zip (centroid-based).
  geo/zip-to-city.json             — { "95814": ["Sacramento"],
                                       "95605": ["West Sacramento","Sacramento"], ... }
                                     One or more cities per zip (intersection-based).
                                     A zip is mapped to every city whose polygon
                                     intersects the zip's polygon. This means a zip
                                     straddling a city boundary appears under all
                                     cities it touches; totals can include double-
                                     counting when multiple cities are selected.
  public/ca-counties.geojson       — 58 California county polygons (for County map)
  public/ca-cities.geojson         — ~480 city / place polygons    (for City map)

Required input shapefiles:
  C:\\Users\\casey\\Documents\\zcta_source\\tl_2024_us_zcta520\\tl_2024_us_zcta520.shp
  C:\\Users\\casey\\Documents\\zcta_source\\tl_2024_us_county\\tl_2024_us_county.shp
  C:\\Users\\casey\\Documents\\zcta_source\\tl_2024_06_place\\tl_2024_06_place.shp

Usage:
  C:\\Users\\casey\\AppData\\Local\\Programs\\Python\\Python310\\python.exe build_geo_lookups.py
"""

import json
import geopandas as gpd
from pathlib import Path

ZCTA_SHP   = r"C:\Users\casey\Documents\zcta_source\tl_2024_us_zcta520\tl_2024_us_zcta520.shp"
COUNTY_SHP = r"C:\Users\casey\Documents\zcta_source\tl_2024_us_county\tl_2024_us_county.shp"
PLACE_SHP  = r"C:\Users\casey\Documents\zcta_source\tl_2024_06_place\tl_2024_06_place.shp"

PROJECT_ROOT = r"C:\Users\casey\mch01-explorer"
OUT_COUNTY_LOOKUP = Path(PROJECT_ROOT) / "geo"    / "zip-to-county.json"
OUT_CITY_LOOKUP   = Path(PROJECT_ROOT) / "geo"    / "zip-to-city.json"
OUT_COUNTY_GEO    = Path(PROJECT_ROOT) / "public" / "ca-counties.geojson"
OUT_CITY_GEO      = Path(PROJECT_ROOT) / "public" / "ca-cities.geojson"

COUNTY_TOLERANCE = 0.001
CITY_TOLERANCE   = 0.0005

# ── Load ZCTAs and filter to CA ─────────────────────────────

print("Loading ZCTA shapefile...")
zcta = gpd.read_file(ZCTA_SHP)
print(f"  Total ZCTAs: {len(zcta)}")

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

# Centroid points for the county lookup (centroid-based)
ca_pts = ca[["ZCTA5CE20", "centroid"]].rename(columns={"centroid": "geometry"})
ca_pts = gpd.GeoDataFrame(ca_pts, geometry="geometry", crs="EPSG:4326")

# Polygon copy for the city lookup (intersection-based)
ca_polys = ca[["ZCTA5CE20", "geometry"]].copy()
ca_polys = gpd.GeoDataFrame(ca_polys, geometry="geometry", crs="EPSG:4326")

# ── Counties: centroid-based, one county per zip ────────────

print("\nLoading county shapefile (filtering to California)...")
counties = gpd.read_file(COUNTY_SHP)
counties = counties[counties["STATEFP"] == "06"].copy()
if counties.crs.to_epsg() != 4326:
    counties = counties.to_crs(epsg=4326)
print(f"  California counties: {len(counties)}")

print("Building zip→county lookup (centroid-based)...")
zcta_county = gpd.sjoin(
    ca_pts, counties[["NAMELSAD", "geometry"]],
    how="left", predicate="within",
).drop(columns=["index_right"])

zip_to_county = {}
unmatched = 0
for _, row in zcta_county.iterrows():
    z = row["ZCTA5CE20"]
    c = row["NAMELSAD"]
    if isinstance(c, str) and c:
        zip_to_county[z] = c
    else:
        unmatched += 1
print(f"  Matched: {len(zip_to_county)}  Unmatched: {unmatched}")

print("Simplifying county polygons for the map...")
counties_geo = counties[["NAMELSAD", "geometry"]].copy()
counties_geo["geometry"] = counties_geo["geometry"].simplify(COUNTY_TOLERANCE, preserve_topology=True)
counties_geo = counties_geo.rename(columns={"NAMELSAD": "name"})

# ── Cities: intersection-based, MULTIPLE cities per zip ─────

print("\nLoading place shapefile...")
places = gpd.read_file(PLACE_SHP)
if places.crs.to_epsg() != 4326:
    places = places.to_crs(epsg=4326)
print(f"  Places: {len(places)}")

print("Building zip→city lookup (intersection-based, allows multiple cities per zip)...")
# Use intersects, not within. Each ZCTA polygon is checked against each place polygon.
# A zip that overlaps three cities will appear in three rows here.
zcta_place = gpd.sjoin(
    ca_polys, places[["NAME", "geometry"]],
    how="left", predicate="intersects",
).drop(columns=["index_right"])

zip_to_cities = {}  # zip -> set of city names
for _, row in zcta_place.iterrows():
    z = row["ZCTA5CE20"]
    c = row["NAME"]
    if isinstance(c, str) and c:
        zip_to_cities.setdefault(z, set()).add(c)

# Convert sets to sorted lists for stable JSON output
zip_to_city_lists = {z: sorted(list(s)) for z, s in zip_to_cities.items()}

multi_city_zips = sum(1 for v in zip_to_city_lists.values() if len(v) > 1)
total_assignments = sum(len(v) for v in zip_to_city_lists.values())
unmatched = len(ca) - len(zip_to_city_lists)
print(f"  Zips with at least one city: {len(zip_to_city_lists)}")
print(f"  Zips that touch multiple cities: {multi_city_zips}")
print(f"  Total zip-city assignments: {total_assignments}")
print(f"  Unmatched (likely fully unincorporated): {unmatched}")

print("Simplifying city polygons for the map...")
cities_geo = places[["NAME", "geometry"]].copy()
cities_geo["geometry"] = cities_geo["geometry"].simplify(CITY_TOLERANCE, preserve_topology=True)
cities_geo = cities_geo.rename(columns={"NAME": "name"})

# ── Write outputs ───────────────────────────────────────────

OUT_COUNTY_LOOKUP.parent.mkdir(parents=True, exist_ok=True)
OUT_CITY_LOOKUP.parent.mkdir(parents=True, exist_ok=True)
OUT_COUNTY_GEO.parent.mkdir(parents=True, exist_ok=True)
OUT_CITY_GEO.parent.mkdir(parents=True, exist_ok=True)

with open(OUT_COUNTY_LOOKUP, "w", encoding="utf-8") as f:
    json.dump(zip_to_county, f, indent=0, sort_keys=True)
with open(OUT_CITY_LOOKUP, "w", encoding="utf-8") as f:
    json.dump(zip_to_city_lists, f, indent=0, sort_keys=True)

if OUT_COUNTY_GEO.exists():
    OUT_COUNTY_GEO.unlink()
counties_geo.to_file(OUT_COUNTY_GEO, driver="GeoJSON")

if OUT_CITY_GEO.exists():
    OUT_CITY_GEO.unlink()
cities_geo.to_file(OUT_CITY_GEO, driver="GeoJSON")

print(f"\nWrote {OUT_COUNTY_LOOKUP} ({OUT_COUNTY_LOOKUP.stat().st_size / 1024:.0f} KB)")
print(f"Wrote {OUT_CITY_LOOKUP}   ({OUT_CITY_LOOKUP.stat().st_size / 1024:.0f} KB)")
print(f"Wrote {OUT_COUNTY_GEO}    ({OUT_COUNTY_GEO.stat().st_size / 1024:.0f} KB)")
print(f"Wrote {OUT_CITY_GEO}      ({OUT_CITY_GEO.stat().st_size / 1024:.0f} KB)")

print(f"\nUnique counties: {len(set(zip_to_county.values()))}")
all_cities = set()
for cs in zip_to_city_lists.values():
    all_cities.update(cs)
print(f"Unique cities:   {len(all_cities)}")
