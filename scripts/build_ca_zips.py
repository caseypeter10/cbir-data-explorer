import geopandas as gpd
from pathlib import Path

SHAPEFILE = r"C:\Users\casey\Documents\zcta_source\tl_2024_us_zcta520\tl_2024_us_zcta520.shp"
OUTPUT = r"C:\Users\casey\Documents\zcta_source\ca-zips.geojson"

print("Reading shapefile (this takes a minute)...")
gdf = gpd.read_file(SHAPEFILE)
print(f"Total ZCTAs: {len(gdf)}")

# Reproject to WGS84
if gdf.crs.to_epsg() != 4326:
    gdf = gdf.to_crs(epsg=4326)

# Filter by zip range AND California bounding box (catches Hawaii edge cases)
gdf["zip_int"] = gdf["ZCTA5CE20"].astype(int)
gdf["lon"] = gdf.geometry.centroid.x
gdf["lat"] = gdf.geometry.centroid.y

ca_gdf = gdf[
    (gdf["zip_int"] >= 90001) & (gdf["zip_int"] <= 96162) &
    (gdf["lon"] >= -125) & (gdf["lon"] <= -114) &
    (gdf["lat"] >= 32) & (gdf["lat"] <= 43)
].copy()

print(f"After filter: {len(ca_gdf)} California ZCTAs")

# Simplify
ca_gdf["geometry"] = ca_gdf["geometry"].simplify(tolerance=0.001, preserve_topology=True)

# Trim columns
ca_gdf = ca_gdf[["ZCTA5CE20", "geometry"]].rename(columns={"ZCTA5CE20": "zip"})

ca_gdf.to_file(OUTPUT, driver="GeoJSON")
print(f"Done. Size: {Path(OUTPUT).stat().st_size / 1024:.0f} KB")