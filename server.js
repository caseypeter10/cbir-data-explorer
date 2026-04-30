const express = require("express");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const rateLimit = require("express-rate-limit");

try {
  const env = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  env.split("\n").forEach((line) => {
    const [key, ...val] = line.split("=");
    if (key && !key.startsWith("#") && key.trim()) process.env[key.trim()] = val.join("=").trim();
  });
} catch (e) { console.warn("No .env file found."); }

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const app = express();
app.set("trust proxy", 1);
const PORT = parseInt(process.env.PORT, 10) || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === "change-me-please" || JWT_SECRET.length < 20) {
  console.error("\nJWT_SECRET must be set to a random string of at least 20 characters.");
  console.error('Generate: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const PRICE_ID = process.env.STRIPE_PRICE_ID;
const PRICE_ID_PRO = process.env.STRIPE_PRICE_ID_PRO;
const TOS_VERSION = "2026-04-08";
const ALLOWED_EMAIL_DOMAINS = ["consol.org","cheers.org"];
const ALLOWED_EMAIL_ADDRESSES = ["casey.peter10@gmail.com"];
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const EMAIL_FROM = process.env.EMAIL_FROM || "California Building Industry Research Data Explorer <noreply@consol.org>";

const DATE_COL = "signature_date";
const CLIMATE_COL = "climate_zone";
const MN = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

const TABLE_DISPLAY_NAMES = {
  hvac: "HVAC",
  fenestration: "Fenestration",
  blower_door: "Blower Door Test",
  insulation: "Insulation",
  water_heating_combined: "Water Heating",
  solar_pv: "Solar",
  battery: "Battery",
  all_electric: "Hot Water & HVAC",
};

const TABLE_DESCRIPTIONS = {
  hvac: "The HVAC data shows the count of gas, heat pump and other electric (resistance) HVAC systems. Efficiency distributions (AFUE, HSPF2, SEER2) are available as split-by options.",
  fenestration: "Windows and sliding glass doors are all stored as windows in the Title 24 compliance database. Data includes window counts, total area, U-Factor and SHGC distributions across climate zones.",
  blower_door: "The blower door test indicates how much air leakage occurs in a home. Holding home size equal, a higher CFM50 value indicates that a home is less tightly sealed than a home with a lower value.",
  insulation: "Insulation data covers ceiling, wall, and slab insulation. R-value charts represent specific installed values, not ranges. For example, homes in the \"19\" column had R-19 cavity insulation installed. Wall framing and insulation type counts are based on exterior walls, not homes.",
  water_heating_combined: "Water heaters are divided into 4 top level categories (heat pump, natural gas, other electric, and propane). The \"other electric\" category represents non-heat pump electric water heating solutions, such as electric resistance.",
  solar_pv: "Solar photovoltaic (PV) array data with system output in kW. Each size band in the distribution represents a 1 kW range.",
  battery: "Battery storage system data with capacity in kWh. Not all climate zones have every size of battery represented.",
  all_electric: "The following data features counts of homes in which both the HVAC and hot water systems were installed between the beginning of Q4 2024 and the end of Q4 2025. Mixed fuel homes have one major appliance (HVAC or water heating) fueled by gas and one powered by electricity.",
};

const VISIBLE_TABLES = ["hvac","fenestration","blower_door","insulation","water_heating_combined","solar_pv","battery","all_electric"];

const SPLIT_BY_WHITELIST = {
  hvac: ["heating_unit_type","cooling_unit_type","_afue_distribution","_hspf2_distribution","_seer2_distribution"],
  fenestration: ["window_count","total_window_area__sq_ft","avg_u_factor","avg_u_factor_detail","avg_shgc","avg_shgc_detail"],
  blower_door: ["cfm50_corrected"],
  insulation: ["ceiling_insulation_type","ceiling_framing","ceiling_max_r_value","wall_insulation_type","wall_framing","wall_max_r_value","slab_insulation_type","slab_max_r_value"],
  water_heating_combined: ["wh_type_detail","wh_category"],
  solar_pv: ["pv_system_output_kw__installed","pv_system_output_kw__installed_detail"],
  battery: ["battery_capacity_kwh__installed"],
  all_electric: ["all_electric"],
};

const COLUMN_DISPLAY_NAMES = {
  heating_unit_type: "Heating Unit Type",
  cooling_unit_type: "Cooling Unit Type",
  _afue_distribution: "AFUE Distribution",
  _hspf2_distribution: "HSPF2 Distribution",
  _seer2_distribution: "SEER2 Distribution",
  window_count: "Window Count",
  total_window_area__sq_ft: "Total Window Area (sq ft)",
  avg_u_factor: "U-Factor",
  avg_u_factor_detail: "U-Factor (Detail 0.27-0.35)",
  avg_shgc: "SHGC",
  avg_shgc_detail: "SHGC (Detail 0.20-0.34)",
  cfm50_corrected: "CFM50",
  ceiling_insulation_type: "Ceiling Insulation Type",
  ceiling_framing: "Ceiling Framing",
  ceiling_max_r_value: "Ceiling R-Value",
  wall_insulation_type: "Wall Insulation Type",
  wall_framing: "Wall Framing",
  wall_max_r_value: "Wall R-Value",
  slab_insulation_type: "Slab Insulation Type",
  slab_max_r_value: "Slab R-Value",
  mass_wall_insulation_type: "Mass Wall Insulation Type",
  mass_wall_max_r_value: "Mass Wall R-Value",
  wh_category: "Water Heater Type",
  wh_type_detail: "Water Heater Type (Detailed)",
  pv_system_output_kw__installed: "System Output (kW)",
  pv_system_output_kw__installed_detail: "System Output (Detail 10-20 kW)",
  battery_capacity_kwh__installed: "Capacity - Installed (kWh)",
  battery_capacity_kwh_design: "Capacity - Design (kWh)",
  battery_control_installed: "Battery Control Type",
  all_electric: "Hot Water & HVAC",
};

const COLUMN_VALUE_OVERRIDES = {
  ceiling_insulation_type: ["SprayFoam","Fiberglass","Cellulose"],
  ceiling_framing: ["2x6 24InchOC","2x6 16InchOC","2x4 16InchOC","2x4 24InchOC","2x10 16InchOC","2x12 16InchOC"],
  wall_insulation_type: ["SprayFoam","Cellulose","Fiberglass"],
  wall_framing: ["2x6 16InchOC","2x4 16InchOC","2x6 24InchOC"],
};

const COLUMN_PATTERN_OVERRIDES = {
  heating_unit_type: [
    { pattern: /HeatPump|HP/i, label: "Heat Pump" },
    { pattern: /Furnace|Boiler|Hydronic/i, label: "Gas" },
    { pattern: /Electric/i, label: "Other Electric" },
  ],
  cooling_unit_type: [
    { pattern: /AC|SPVAC/i, label: "Air Conditioner" },
    { pattern: /HP|HeatPump|VCHP|PTHP|SPVHP/i, label: "Heat Pump" },
    { pattern: /NoCooling/i, label: "No Cooling" },
  ],
  all_electric: [
    { pattern: /^Yes$/i, label: "Dual Electric" },
    { pattern: /^No$/i, label: "Mixed Fuel / Gas Only" },
  ],
};

const EXCLUDE_EMPTY_COLS = ["slab_insulation_type","slab_max_r_value","wh_category","heating_unit_type","wh_type_detail"];

const COLUMN_ALIASES = {
  avg_shgc_detail: "avg_shgc",
  avg_u_factor_detail: "avg_u_factor",
  pv_system_output_kw__installed_detail: "pv_system_output_kw__installed",
};

const BIN_OVERRIDES = {
  avg_u_factor: { type:"custom", bins:[
    {label:"< 0.19",min:0,max:0.19},{label:"0.19-0.24",min:0.19,max:0.24},{label:"0.24-0.29",min:0.24,max:0.29},
    {label:"0.29-0.34",min:0.29,max:0.34},{label:"0.34-0.39",min:0.34,max:0.39},{label:"0.39-0.44",min:0.39,max:0.44},
    {label:"0.44-0.50",min:0.44,max:0.50},{label:"0.50+",min:0.50,max:10.0}
  ], outlierMax:10.0 },
  avg_u_factor_detail: { type:"custom", bins:[
    {label:"< 0.27",min:0,max:0.27},
    {label:"0.27-0.28",min:0.27,max:0.28},{label:"0.28-0.29",min:0.28,max:0.29},{label:"0.29-0.30",min:0.29,max:0.30},
    {label:"0.30-0.31",min:0.30,max:0.31},{label:"0.31-0.32",min:0.31,max:0.32},{label:"0.32-0.33",min:0.32,max:0.33},
    {label:"0.33-0.34",min:0.33,max:0.34},{label:"0.34-0.35",min:0.34,max:0.35},{label:"0.35+",min:0.35,max:10.0}
  ], outlierMax:10.0 },
  avg_shgc: { type:"custom", bins:[
    {label:"< 0.20",min:0,max:0.20},{label:"0.20-0.25",min:0.20,max:0.25},{label:"0.25-0.30",min:0.25,max:0.30},
    {label:"0.30-0.35",min:0.30,max:0.35},{label:"0.35-0.40",min:0.35,max:0.40},{label:"0.40-0.45",min:0.40,max:0.45},
    {label:"0.45-0.50",min:0.45,max:0.50},{label:"0.50+",min:0.50,max:1.0}
  ], outlierMax:1.0 },
  avg_shgc_detail: { type:"custom", bins:[
    {label:"< 0.20",min:0,max:0.20},
    {label:"0.20-0.22",min:0.20,max:0.22},{label:"0.22-0.24",min:0.22,max:0.24},{label:"0.24-0.26",min:0.24,max:0.26},{label:"0.26-0.28",min:0.26,max:0.28},
    {label:"0.28-0.30",min:0.28,max:0.30},{label:"0.30-0.32",min:0.30,max:0.32},{label:"0.32-0.34",min:0.32,max:0.34},
    {label:"0.34+",min:0.34,max:1.0}
  ], outlierMax:1.0 },
  window_count: { type:"custom", bins:[
    {label:"1-5",min:1,max:6},{label:"6-10",min:6,max:11},{label:"11-15",min:11,max:16},{label:"16-20",min:16,max:21},
    {label:"21-25",min:21,max:26},{label:"26-30",min:26,max:31},{label:"31-35",min:31,max:36},{label:"35+",min:36,max:99999}
  ], outlierMax:99999 },
  total_window_area__sq_ft: { type:"custom", bins:[
    {label:"0-100",min:0,max:100},{label:"100-200",min:100,max:200},{label:"200-300",min:200,max:300},{label:"300-400",min:300,max:400},
    {label:"400-500",min:400,max:500},{label:"500-600",min:500,max:600},{label:"600-700",min:600,max:700},{label:"700-800",min:700,max:800},
    {label:"800-900",min:800,max:900},{label:"900-1000",min:900,max:1000},{label:"1000+",min:1000,max:999999}
  ], outlierMax:999999 },
  cfm50_corrected: { type:"custom", bins:[
    {label:"0-250",min:0,max:250},{label:"250-500",min:250,max:500},{label:"500-750",min:500,max:750},{label:"750-1000",min:750,max:1000},
    {label:"1000-1250",min:1000,max:1250},{label:"1250-1500",min:1250,max:1500},{label:"1500-1750",min:1500,max:1750},
    {label:"1750-2000",min:1750,max:2000},{label:"2000+",min:2000,max:99999}
  ], outlierMax:99999 },
  ceiling_max_r_value: { type:"custom", bins:[
    {label:"< 20",min:0,max:20},{label:"20-25",min:20,max:25},{label:"25-30",min:25,max:30},{label:"30-35",min:30,max:35},
    {label:"35-40",min:35,max:40},{label:"40-45",min:40,max:45},{label:"45-50",min:45,max:50},{label:"50+",min:50,max:99999}
  ], outlierMax:99999 },
  wall_max_r_value: { type:"custom", bins:[
    {label:"0-4",min:0,max:4},{label:"4-8",min:4,max:8},{label:"8-12",min:8,max:12},{label:"12-16",min:12,max:16},
    {label:"16-18",min:16,max:18},{label:"18-20",min:18,max:20},{label:"20-22",min:20,max:22},{label:"22+",min:22,max:99999}
  ], outlierMax:99999 },
  pv_system_output_kw__installed: { type:"custom", bins:[
    {label:"0",min:0,max:0.001},{label:"0-1",min:0.001,max:1},{label:"1-2",min:1,max:2},{label:"2-3",min:2,max:3},{label:"3-4",min:3,max:4},{label:"4-5",min:4,max:5},
    {label:"5-6",min:5,max:6},{label:"6-7",min:6,max:7},{label:"7-8",min:7,max:8},{label:"8-9",min:8,max:9},{label:"9-10",min:9,max:10},
    {label:"10+",min:10,max:999999}
  ], outlierMax:999999 },
  pv_system_output_kw__installed_detail: { type:"custom", bins:[
    {label:"10-11",min:10,max:11},{label:"11-12",min:11,max:12},{label:"12-13",min:12,max:13},{label:"13-14",min:13,max:14},{label:"14-15",min:14,max:15},
    {label:"15-16",min:15,max:16},{label:"16-17",min:16,max:17},{label:"17-18",min:17,max:18},{label:"18-19",min:18,max:19},{label:"19-20",min:19,max:20},
    {label:"20+",min:20,max:999999}
  ], outlierMax:999999 },
  battery_capacity_kwh__installed: { type:"custom", bins:[
    {label:"0-2",min:0,max:2},{label:"2-4",min:2,max:4},{label:"4-6",min:4,max:6},{label:"6-8",min:6,max:8},
    {label:"8-10",min:8,max:10},{label:"10-12",min:10,max:12},{label:"12-14",min:12,max:14},{label:"14-16",min:14,max:16},
    {label:"16+",min:16,max:999999}
  ], outlierMax:999999 },
};

const EFFICIENCY_DISTRIBUTIONS = {
  _afue_distribution: {
    filterCol: "heating_efficiency_type",
    filterVal: "AFUE",
    valueExpr: "CAST(heating_efficiency_value AS REAL)",
    nullCheck: "heating_efficiency_value IS NOT NULL AND heating_efficiency_value != ''",
    maxValue: 100,
    customBins: [
      { label: "< 80", min: 0, max: 80 },
      { label: "80-82.5", min: 80, max: 82.5 },
      { label: "82.5-85", min: 82.5, max: 85 },
      { label: "85-87.5", min: 85, max: 87.5 },
      { label: "87.5-90", min: 87.5, max: 90 },
      { label: "90-92.5", min: 90, max: 92.5 },
      { label: "92.5-95", min: 92.5, max: 95 },
      { label: "95-97.5", min: 95, max: 97.5 },
      { label: "97.5-100", min: 97.5, max: 100 },
    ],
  },
  _hspf2_distribution: {
    filterCol: "heating_efficiency_type",
    filterVals: ["HSPF","HSPF2"],
    valueExpr: "CASE WHEN heating_efficiency_type = 'HSPF' THEN ROUND(CAST(heating_efficiency_value AS REAL) * 0.85, 2) ELSE CAST(heating_efficiency_value AS REAL) END",
    nullCheck: "heating_efficiency_value IS NOT NULL AND heating_efficiency_value != ''",
    minValue: 2.5,
    maxValue: 15,
    customBins: [
      { label: "< 7", min: 0, max: 7 },
      { label: "7-8", min: 7, max: 8 },
      { label: "8-9", min: 8, max: 9 },
      { label: "9-10", min: 9, max: 10 },
      { label: "10-11", min: 10, max: 11 },
      { label: "11+", min: 11, max: 100 },
    ],
  },
  _seer2_distribution: {
    filterCol: "cooling_efficiency_type",
    filterVals: ["SEER","SEER2"],
    valueExpr: "CASE WHEN cooling_efficiency_type = 'SEER' THEN ROUND(CAST(cooling_efficiency_value AS REAL) * 0.95, 2) ELSE CAST(cooling_efficiency_value AS REAL) END",
    nullCheck: "cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != ''",
    minValue: 10,
    maxValue: 30,
    customBins: [
      { label: "< 13", min: 0, max: 13 },
      { label: "13-14", min: 13, max: 14 },
      { label: "14-15", min: 14, max: 15 },
      { label: "15-16", min: 15, max: 16 },
      { label: "16-17", min: 16, max: 17 },
      { label: "17-18", min: 17, max: 18 },
      { label: "18-19", min: 18, max: 19 },
      { label: "19-20", min: 19, max: 20 },
      { label: "20+", min: 20, max: 100 },
    ],
  },
};

// ── Database ────────────────────────────────────────────────

const DB_PATH = path.join(__dirname, "data", "cheers_data.db");
const DB_VERSION_FILE = path.join(__dirname, "data", ".db_version");
const DB_DOWNLOAD_URL = "https://www.dropbox.com/scl/fi/lzbcqid08g22uu6tvt199/cheers_data.db?rlkey=r1gxb5eumds6x6na03e9zv9wc&dl=1";
let db;

async function downloadDatabase() {
  const wantVersion = process.env.DB_VERSION || "1";
  const haveVersion = fs.existsSync(DB_VERSION_FILE) ? fs.readFileSync(DB_VERSION_FILE, "utf8").trim() : "";
  const needsDownload = !fs.existsSync(DB_PATH) || fs.statSync(DB_PATH).size < 1000 || wantVersion !== haveVersion;

  if (!needsDownload) {
    console.log(`Database exists (version ${haveVersion}), skipping download.`);
    return;
  }
  if (wantVersion !== haveVersion && haveVersion) {
    console.log(`DB_VERSION changed (${haveVersion} -> ${wantVersion}), re-downloading...`);
  } else {
    console.log("Database not found. Downloading from Dropbox...");
  }
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);

  try {
    const res = await fetch(DB_DOWNLOAD_URL, { redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const fileStream = fs.createWriteStream(DB_PATH);
    const reader = res.body.getReader();
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(value);
      bytes += value.length;
      if (bytes % (10 * 1024 * 1024) < value.length) {
        console.log(`  Downloaded ${(bytes / 1024 / 1024).toFixed(0)} MB...`);
      }
    }
    fileStream.end();
    await new Promise((resolve) => fileStream.on("finish", resolve));
    console.log(`Database downloaded: ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    if (bytes < 10000) {
      console.error("Download too small. Removing.");
      fs.unlinkSync(DB_PATH);
    } else {
      fs.writeFileSync(DB_VERSION_FILE, wantVersion);
    }
  } catch (e) {
    console.error("Database download failed:", e.message);
    if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
  }
}

function initDatabase() {
  try {
    try {
      const dbRW = new Database(DB_PATH, { readonly: false });
      dbRW.exec("DROP VIEW IF EXISTS hvac_afue");
      dbRW.exec("DROP VIEW IF EXISTS hvac_hspf2");
      dbRW.exec("DROP VIEW IF EXISTS hvac_seer2");
      dbRW.exec("DROP VIEW IF EXISTS water_heating_combined");
      dbRW.exec(`CREATE VIEW water_heating_combined AS
        SELECT registration_number, registration_date, signature_date, climate_zone, zip,
          CASE WHEN wh_category IS NULL OR wh_category = '' THEN
            CASE WHEN fuel_source = 'WaterHeatingHP' THEN 'Heat Pump' ELSE 'Unknown' END
          ELSE wh_category END as wh_category,
          CASE
            WHEN fuel_source = 'WaterHeatingHP' OR wh_category = 'Heat Pump' THEN 'Heat Pump'
            WHEN fuel_source = 'NaturalGas' AND wh_category = 'Gas Tankless' THEN 'Natural Gas Tankless'
            WHEN fuel_source = 'NaturalGas' THEN 'Natural Gas Tanked'
            WHEN fuel_source IN ('Propane','PropaneGas') AND wh_category = 'Gas Tankless' THEN 'Propane Tankless'
            WHEN fuel_source IN ('Propane','PropaneGas') THEN 'Propane Tanked'
            WHEN fuel_source = 'Electricity' OR wh_category LIKE '%Electric%' OR wh_category = 'Resistance' THEN 'Other Electric'
            ELSE 'Unknown'
          END as wh_type_detail,
          fuel_source, 'Design (PLB02)' as form_type, source_file
        FROM water_heating_design
        UNION ALL
        SELECT registration_number, registration_date, signature_date, climate_zone, zip,
          CASE WHEN wh_category IS NULL OR wh_category = '' THEN
            CASE WHEN fuel_source = 'WaterHeatingHP' THEN 'Heat Pump' ELSE 'Unknown' END
          ELSE wh_category END as wh_category,
          CASE
            WHEN fuel_source = 'WaterHeatingHP' OR wh_category = 'Heat Pump' THEN 'Heat Pump'
            WHEN fuel_source = 'NaturalGas' AND wh_category = 'Gas Tankless' THEN 'Natural Gas Tankless'
            WHEN fuel_source = 'NaturalGas' THEN 'Natural Gas Tanked'
            WHEN fuel_source IN ('Propane','PropaneGas') AND wh_category = 'Gas Tankless' THEN 'Propane Tankless'
            WHEN fuel_source IN ('Propane','PropaneGas') THEN 'Propane Tanked'
            WHEN fuel_source = 'Electricity' OR wh_category LIKE '%Electric%' OR wh_category = 'Resistance' THEN 'Other Electric'
            ELSE 'Unknown'
          END as wh_type_detail,
          fuel_source, 'HERS (PLB22)' as form_type, source_file
        FROM water_heating_hers`);
      dbRW.close();
      console.log("Database views created/verified.");
    } catch (e) {
      console.warn("Note: DB read-only. Views must be pre-created with create-views.js");
    }
    db = new Database(DB_PATH, { readonly: true });
    db.pragma("journal_mode = WAL");
    console.log("Database connected (readonly):", DB_PATH);
  } catch (e) { console.error("Failed to open database:", e.message); }
}

// Geographic lookups (zip → county, zip → city)
let zipToCounty = {};
let zipToCity = {};
let countyToZips = {};
let cityToZips = {};

function loadGeoLookups() {
  try {
    const countyPath = path.join(__dirname, "geo", "zip-to-county.json");
    if (fs.existsSync(countyPath)) {
      zipToCounty = JSON.parse(fs.readFileSync(countyPath, "utf8"));
      countyToZips = {};
      Object.entries(zipToCounty).forEach(([zip, county]) => {
        if (!countyToZips[county]) countyToZips[county] = [];
        countyToZips[county].push(zip);
      });
      console.log(`Loaded ${Object.keys(zipToCounty).length} zip→county mappings (${Object.keys(countyToZips).length} counties)`);
    } else {
      console.warn("geo/zip-to-county.json not found. County filter will be unavailable.");
    }
    const cityPath = path.join(__dirname, "geo", "zip-to-city.json");
    if (fs.existsSync(cityPath)) {
      const raw = JSON.parse(fs.readFileSync(cityPath, "utf8"));
      // Support both formats:
      //   New format: { "95605": ["Sacramento","West Sacramento"], ... }
      //   Old format: { "95605": "West Sacramento", ... }
      // Internally store as the new format (zip -> array).
      zipToCity = {};
      Object.entries(raw).forEach(([zip, val]) => {
        if (Array.isArray(val)) zipToCity[zip] = val;
        else if (typeof val === "string" && val) zipToCity[zip] = [val];
      });
      cityToZips = {};
      let totalAssignments = 0;
      Object.entries(zipToCity).forEach(([zip, cities]) => {
        cities.forEach(city => {
          if (!cityToZips[city]) cityToZips[city] = [];
          cityToZips[city].push(zip);
          totalAssignments++;
        });
      });
      const multiCityZips = Object.values(zipToCity).filter(a => a.length > 1).length;
      console.log(`Loaded ${Object.keys(zipToCity).length} zip→city mappings (${Object.keys(cityToZips).length} cities, ${multiCityZips} zips touch multiple cities, ${totalAssignments} total assignments)`);
    } else {
      console.warn("geo/zip-to-city.json not found. City filter will be unavailable.");
    }
  } catch (e) {
    console.error("Error loading geo lookups:", e.message);
  }
}

// ── Security ────────────────────────────────────────────────

function validateColumn(t, c) { if (!c || c === "__none__") return false; const w = SPLIT_BY_WHITELIST[t]; return w ? w.includes(c) : false; }
function validateTable(t) { return VISIBLE_TABLES.includes(t); }
function escapeHtml(s) { return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"); }

// ── Helpers ─────────────────────────────────────────────────

function getTableMeta(tableName) {
  const whitelist = SPLIT_BY_WHITELIST[tableName] || [];
  const splitColumns = whitelist.map(c => ({ value: c, label: COLUMN_DISPLAY_NAMES[c] || c }));
  const allColumns = db.prepare(`PRAGMA table_info("${tableName}")`).all().map(c => c.name);
  const hasDateCol = allColumns.includes(DATE_COL);
  const hasClimateCol = allColumns.includes(CLIMATE_COL);
  let years = [], monthsByYear = {}, quartersByYear = {};
  if (hasDateCol) {
    const yr = db.prepare(`SELECT DISTINCT CAST(substr("${DATE_COL}",1,4) AS INTEGER) as y FROM "${tableName}" WHERE "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != '' AND (CAST(substr("${DATE_COL}",1,4) AS INTEGER) > 2024 OR (CAST(substr("${DATE_COL}",1,4) AS INTEGER) = 2024 AND CAST(substr("${DATE_COL}",6,2) AS INTEGER) >= 10)) ORDER BY y`).all();
    years = yr.map(r => r.y);
    years.forEach(y => {
      const dateFilter = y === 2024 ? ` AND CAST(substr("${DATE_COL}",6,2) AS INTEGER) >= 10` : '';
      const mr = db.prepare(`SELECT DISTINCT CAST(substr("${DATE_COL}",6,2) AS INTEGER)-1 as m FROM "${tableName}" WHERE CAST(substr("${DATE_COL}",1,4) AS INTEGER)=? AND "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != ''${dateFilter} ORDER BY m`).all(y);
      monthsByYear[y] = mr.map(r => r.m);
      const qr = db.prepare(`SELECT DISTINCT CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER) as q FROM "${tableName}" WHERE CAST(substr("${DATE_COL}",1,4) AS INTEGER)=? AND "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != '' AND CAST(substr("${DATE_COL}",6,2) AS INTEGER) BETWEEN 1 AND 12${dateFilter} ORDER BY q`).all(y);
      quartersByYear[y] = qr.map(r => r.q);
    });
  }
  let climateZones = [];
  if (hasClimateCol) {
    const cz = db.prepare(`SELECT DISTINCT "${CLIMATE_COL}" as cz FROM "${tableName}" WHERE "${CLIMATE_COL}" IS NOT NULL AND "${CLIMATE_COL}" != ''`).all();
    climateZones = cz.map(r => r.cz).sort((a,b) => { const na=parseFloat(a),nb=parseFloat(b); if(!isNaN(na)&&!isNaN(nb))return na-nb; return String(a).localeCompare(String(b)); });
  }
  const hasZipCol = allColumns.includes("zip");
  let availableZips = [];
  let availableCounties = [];
  let availableCities = [];
  if (hasZipCol) {
    const zr = db.prepare(`SELECT DISTINCT "zip" as z FROM "${tableName}" WHERE "zip" IS NOT NULL AND "zip" != ''`).all();
    availableZips = zr.map(r => String(r.z).padStart(5,"0")).sort();
    // Derive available counties and cities by intersecting with the lookups
    const counties = new Set();
    const cities = new Set();
    availableZips.forEach(z => {
      if (zipToCounty[z]) counties.add(zipToCounty[z]);
      const cs = zipToCity[z];
      if (Array.isArray(cs)) cs.forEach(c => cities.add(c));
    });
    availableCounties = [...counties].sort();
    availableCities = [...cities].sort();
  }
  const hasCountyData = availableCounties.length > 0;
  const hasCityData = availableCities.length > 0;
  let totalRows;
  if (hasDateCol) {
    totalRows = db.prepare(`SELECT COUNT(*) as c FROM "${tableName}" WHERE "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != '' AND (CAST(substr("${DATE_COL}",1,4) AS INTEGER) > 2024 OR (CAST(substr("${DATE_COL}",1,4) AS INTEGER) = 2024 AND CAST(substr("${DATE_COL}",6,2) AS INTEGER) >= 10))`).get().c;
  } else { totalRows = db.prepare(`SELECT COUNT(*) as c FROM "${tableName}"`).get().c; }
  return { splitColumns, totalRows, hasDateCol, hasClimateCol, hasZipCol, hasCountyData, hasCityData, years, monthsByYear, quartersByYear, climateZones, availableZips, availableCounties, availableCities, description: TABLE_DESCRIPTIONS[tableName] || "" };
}

function makeValueGroupExpr(colName, tableName) {
  const patterns = COLUMN_PATTERN_OVERRIDES[colName];
  if (patterns) {
    const tbl = tableName || "hvac";
    const dv = db.prepare(`SELECT DISTINCT "${colName}" as v FROM "${tbl}" WHERE "${colName}" IS NOT NULL AND "${colName}" != ''`).all().map(r=>r.v);
    const mapping = {};
    dv.forEach(v => { for (const p of patterns) { if (p.pattern.test(v)) { mapping[v] = p.label; break; } } });
    const cases = Object.entries(mapping).map(([v,l]) => `WHEN "${colName}" = '${v}' THEN '${l}'`).join("\n    ");
    return `CASE\n    ${cases}\n    ELSE NULL\n  END`;
  }
  const allowed = COLUMN_VALUE_OVERRIDES[colName];
  if (!allowed) return null;
  const cases = allowed.map(v => `WHEN "${colName}" = '${v}' THEN '${v}'`).join("\n    ");
  return `CASE\n    ${cases}\n    ELSE 'Other'\n  END`;
}

function detectNumericAndBin(tableName, colName) {
  if (!validateColumn(tableName, colName)) return { isNumeric: false };
  const override = BIN_OVERRIDES[colName];
  if (override) {
    if (override.type === "custom") return { isNumeric: true, custom: true, override };
    const binSize = (override.max - override.min) / override.bins;
    return { isNumeric: true, binSize, binMin: override.min, lowerFence: override.min, upperFence: override.max };
  }
  try {
    const sample = db.prepare(`SELECT "${colName}" as v FROM "${tableName}" WHERE "${colName}" IS NOT NULL AND "${colName}" != '' LIMIT 200`).all();
    const nc = sample.filter(r => !isNaN(Number(r.v)) && r.v !== "").length;
    if (sample.length === 0 || nc / sample.length <= 0.7) return { isNumeric: false };
  } catch (e) { return { isNumeric: false }; }
  try {
    const stats = db.prepare(`SELECT COUNT(*) as cnt FROM "${tableName}" WHERE "${colName}" IS NOT NULL AND "${colName}" != ''`).get();
    if (!stats || stats.cnt === 0) return { isNumeric: false };
    const q1r = db.prepare(`SELECT CAST("${colName}" AS REAL) as v FROM "${tableName}" WHERE "${colName}" IS NOT NULL AND "${colName}" != '' ORDER BY CAST("${colName}" AS REAL) LIMIT 1 OFFSET ${Math.floor(stats.cnt*0.25)}`).get();
    const q3r = db.prepare(`SELECT CAST("${colName}" AS REAL) as v FROM "${tableName}" WHERE "${colName}" IS NOT NULL AND "${colName}" != '' ORDER BY CAST("${colName}" AS REAL) LIMIT 1 OFFSET ${Math.floor(stats.cnt*0.75)}`).get();
    if (!q1r || !q3r) return { isNumeric: false };
    const iqr = q3r.v - q1r.v, lf = q1r.v - 3*iqr, uf = q3r.v + 3*iqr;
    const fenced = db.prepare(`SELECT MIN(CAST("${colName}" AS REAL)) as mn, MAX(CAST("${colName}" AS REAL)) as mx, COUNT(*) as cnt FROM "${tableName}" WHERE "${colName}" IS NOT NULL AND "${colName}" != '' AND CAST("${colName}" AS REAL) >= ? AND CAST("${colName}" AS REAL) <= ?`).get(lf, uf);
    if (!fenced || fenced.cnt === 0) return { isNumeric: false };
    let mn = fenced.mn, mx = fenced.mx, range = mx - mn;
    const numBins = Math.min(Math.max(Math.ceil(Math.log2(fenced.cnt)+1),5),10);
    let binSize = range / numBins;
    if (binSize > 0) {
      const mag = Math.pow(10, Math.floor(Math.log10(binSize))), res = binSize / mag;
      if (res <= 1.5) binSize = mag; else if (res <= 3.5) binSize = 2.5*mag; else if (res <= 7.5) binSize = 5*mag; else binSize = 10*mag;
      mn = Math.floor(mn/binSize)*binSize;
      while ((mx-mn)/binSize > 10) { binSize *= 2; mn = Math.floor(mn/binSize)*binSize; }
    }
    return { isNumeric: true, binSize, binMin: mn, lowerFence: lf, upperFence: uf };
  } catch (e) { return { isNumeric: false }; }
}

function makeCustomBinExpr(col, ov) {
  const first = ov.bins[0];
  const last = ov.bins[ov.bins.length-1];
  const cases = ov.bins.map(b => `WHEN CAST("${col}" AS REAL) >= ${b.min} AND CAST("${col}" AS REAL) < ${b.max} THEN '${b.label}'`).join("\n    ");
  const belowLabel = `< ${first.min}`;
  const aboveLabel = `${last.max}+`;
  return `CASE\n    WHEN CAST("${col}" AS REAL) < ${first.min} THEN '${belowLabel}'\n    ${cases}\n    WHEN CAST("${col}" AS REAL) >= ${last.min} AND CAST("${col}" AS REAL) <= ${last.max} THEN '${last.label}'\n    ELSE '${aboveLabel}'\n  END`;
}
function makeCustomBinSortExpr(col, ov) {
  const first = ov.bins[0];
  const last = ov.bins[ov.bins.length-1];
  const cases = ov.bins.map((b,i) => `WHEN CAST("${col}" AS REAL) >= ${b.min} AND CAST("${col}" AS REAL) < ${b.max} THEN ${i+1}`).join("\n    ");
  return `CASE\n    WHEN CAST("${col}" AS REAL) < ${first.min} THEN 0\n    ${cases}\n    WHEN CAST("${col}" AS REAL) >= ${last.min} AND CAST("${col}" AS REAL) <= ${last.max} THEN ${ov.bins.length}\n    ELSE ${ov.bins.length+1}\n  END`;
}
function makeBinExpr(col, bs, bm, lf, uf) {
  const fmt = Number.isInteger(bs) ? 0 : 2;
  return `CASE WHEN CAST("${col}" AS REAL) < ${lf} THEN '< ${lf}' WHEN CAST("${col}" AS REAL) > ${uf} THEN '${uf}+' ELSE CAST(ROUND(FLOOR((CAST("${col}" AS REAL)-${bm})/${bs})*${bs}+${bm},${fmt}) AS TEXT)||'-'||CAST(ROUND(FLOOR((CAST("${col}" AS REAL)-${bm})/${bs})*${bs}+${bm}+${bs},${fmt}) AS TEXT) END`;
}
function makeBinSortExpr(col, bs, bm, lf, uf) {
  return `CASE WHEN CAST("${col}" AS REAL)<${lf} THEN -1 WHEN CAST("${col}" AS REAL)>${uf} THEN 99999 ELSE FLOOR((CAST("${col}" AS REAL)-${bm})/${bs}) END`;
}

// ── Query builder ───────────────────────────────────────────

function buildQuery(tableName, filters, splitBy, timeGroup) {
  const VALID_TG = ["none","full","year","quarter","month","yearquarter","yearmonth"];
  if (timeGroup && !VALID_TG.includes(timeGroup)) timeGroup = "full";

  const conditions = [], params = [];
  const allCols = db.prepare(`PRAGMA table_info("${tableName}")`).all().map(c => c.name);

  if (allCols.includes(DATE_COL)) {
    conditions.push(`"${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != '' AND (CAST(substr("${DATE_COL}",1,4) AS INTEGER)>2024 OR (CAST(substr("${DATE_COL}",1,4) AS INTEGER)=2024 AND CAST(substr("${DATE_COL}",6,2) AS INTEGER)>=10))`);
  }
  if (tableName === "all_electric") conditions.push(`"all_electric" IN ('Yes','No')`);

  if (allCols.includes(CLIMATE_COL) && filters.climateZones && filters.climateZones.length > 0) {
    conditions.push(`"${CLIMATE_COL}" IN (${filters.climateZones.map(()=>"?").join(",")})`);
    params.push(...filters.climateZones);
  }
  if (allCols.includes("zip") && filters.zipCodes && filters.zipCodes.length > 0) {
    conditions.push(`"zip" IN (${filters.zipCodes.map(()=>"?").join(",")})`);
    params.push(...filters.zipCodes);
  }
  // County filter — translate to zip list via lookup
  if (allCols.includes("zip") && Array.isArray(filters.counties) && filters.counties.length > 0) {
    const zipsForCounties = [];
    filters.counties.forEach(c => { (countyToZips[c] || []).forEach(z => zipsForCounties.push(z)); });
    if (zipsForCounties.length > 0) {
      conditions.push(`"zip" IN (${zipsForCounties.map(()=>"?").join(",")})`);
      params.push(...zipsForCounties);
    } else {
      // Selected counties have no zips in the lookup → return no rows
      conditions.push(`1 = 0`);
    }
  }
  // City filter — translate to zip list via lookup
  if (allCols.includes("zip") && Array.isArray(filters.cities) && filters.cities.length > 0) {
    const zipsForCities = [];
    filters.cities.forEach(c => { (cityToZips[c] || []).forEach(z => zipsForCities.push(z)); });
    if (zipsForCities.length > 0) {
      conditions.push(`"zip" IN (${zipsForCities.map(()=>"?").join(",")})`);
      params.push(...zipsForCities);
    } else {
      conditions.push(`1 = 0`);
    }
  }
  if (allCols.includes(DATE_COL) && filters.years && filters.years.length > 0) {
    conditions.push(`CAST(substr("${DATE_COL}",1,4) AS INTEGER) IN (${filters.years.map(()=>"?").join(",")})`);
    params.push(...filters.years);
  }
  if (allCols.includes(DATE_COL) && filters.quarters && filters.quarters.length > 0) {
    conditions.push(`(${filters.quarters.map(()=>`CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)=?`).join(" OR ")})`);
    params.push(...filters.quarters);
  }
  if (allCols.includes(DATE_COL) && filters.yearQuarters && filters.yearQuarters.length > 0) {
    conditions.push(`(${filters.yearQuarters.map(()=>`(CAST(substr("${DATE_COL}",1,4) AS INTEGER)=? AND CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)=?)`).join(" OR ")})`);
    filters.yearQuarters.forEach(yq => { const [y,q] = yq.split("-Q"); params.push(parseInt(y),parseInt(q)); });
  }
  if (allCols.includes(DATE_COL) && filters.months && filters.months.length > 0) {
    conditions.push(`(${filters.months.map(()=>`(CAST(substr("${DATE_COL}",1,4) AS INTEGER)=? AND CAST(substr("${DATE_COL}",6,2) AS INTEGER)-1=?)`).join(" OR ")})`);
    filters.months.forEach(m => { const [y,mo] = m.split("-"); params.push(parseInt(y),parseInt(mo)); });
  }
  // Date range filter (ISO YYYY-MM-DD strings); ignore values before the cutoff
  const DATE_CUTOFF = "2024-10-01";
  if (allCols.includes(DATE_COL) && typeof filters.dateFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) {
    const from = filters.dateFrom < DATE_CUTOFF ? DATE_CUTOFF : filters.dateFrom;
    conditions.push(`substr("${DATE_COL}",1,10) >= ?`);
    params.push(from);
  }
  if (allCols.includes(DATE_COL) && typeof filters.dateTo === "string" && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) {
    conditions.push(`substr("${DATE_COL}",1,10) <= ?`);
    params.push(filters.dateTo);
  }

  const useTime = timeGroup && timeGroup !== "none" && timeGroup !== "full" && allCols.includes(DATE_COL);
  let groupExpr, sortExpr;
  if (useTime) {
    switch (timeGroup) {
      case "year": groupExpr=`substr("${DATE_COL}",1,4)`; sortExpr=groupExpr; break;
      case "quarter": groupExpr=`'Q'||CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)`; sortExpr=`CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0)`; break;
      case "month": groupExpr=`CASE CAST(substr("${DATE_COL}",6,2) AS INTEGER) WHEN 1 THEN 'Jan' WHEN 2 THEN 'Feb' WHEN 3 THEN 'Mar' WHEN 4 THEN 'Apr' WHEN 5 THEN 'May' WHEN 6 THEN 'Jun' WHEN 7 THEN 'Jul' WHEN 8 THEN 'Aug' WHEN 9 THEN 'Sep' WHEN 10 THEN 'Oct' WHEN 11 THEN 'Nov' WHEN 12 THEN 'Dec' END`; sortExpr=`substr("${DATE_COL}",6,2)`; break;
      case "yearquarter": groupExpr=`substr("${DATE_COL}",1,4)||' Q'||CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)`; sortExpr=`substr("${DATE_COL}",1,4)||'-'||CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)`; break;
      case "yearmonth": groupExpr=`substr("${DATE_COL}",1,7)`; sortExpr=groupExpr; break;
      default: groupExpr="'All'"; sortExpr="'0'";
    }
  } else { groupExpr="'All'"; sortExpr="'0'"; }

  if (useTime && (timeGroup === "quarter" || timeGroup === "yearquarter")) {
    conditions.push(`CAST(substr("${DATE_COL}",6,2) AS INTEGER) BETWEEN 1 AND 12`);
  }

  const useSplit = splitBy && splitBy !== "__none__" && validateColumn(tableName, splitBy);

  // ── EFFICIENCY DISTRIBUTIONS ──
  const effDist = useSplit ? EFFICIENCY_DISTRIBUTIONS[splitBy] : null;
  if (effDist) {
    if (effDist.filterVal) {
      conditions.push(`"${effDist.filterCol}"='${effDist.filterVal}'`);
    } else if (effDist.filterVals) {
      conditions.push(`"${effDist.filterCol}" IN (${effDist.filterVals.map(v=>`'${v}'`).join(",")})`);
    }
    conditions.push(effDist.nullCheck);
    if (effDist.minValue != null) {
      conditions.push(`(${effDist.valueExpr}) >= ${effDist.minValue}`);
    }
    if (effDist.maxValue != null) {
      conditions.push(`(${effDist.valueExpr}) <= ${effDist.maxValue}`);
    }

    const where = "WHERE " + conditions.join(" AND ");

    // ── Custom bins (explicit bin definitions) ──
    if (effDist.customBins) {
      const ve = effDist.valueExpr;
      const bins = effDist.customBins;
      const binCases = bins.map((b, i) => {
        if (i === bins.length - 1) {
          return `WHEN (${ve}) >= ${b.min} AND (${ve}) <= ${b.max} THEN '${b.label}'`;
        }
        return `WHEN (${ve}) >= ${b.min} AND (${ve}) < ${b.max} THEN '${b.label}'`;
      }).join("\n      ");
      const sortCases = bins.map((b, i) => {
        if (i === bins.length - 1) {
          return `WHEN (${ve}) >= ${b.min} AND (${ve}) <= ${b.max} THEN ${i}`;
        }
        return `WHEN (${ve}) >= ${b.min} AND (${ve}) < ${b.max} THEN ${i}`;
      }).join("\n      ");
      const binExpr = `CASE\n      ${binCases}\n      ELSE 'Other'\n    END`;
      const binSort = `CASE\n      ${sortCases}\n      ELSE ${bins.length}\n    END`;
      return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, ${binExpr} as series, ${binSort} as series_sort, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name, series ORDER BY sort_key, series_sort`, params, useSplit: true };
    }

    try {
      const range = db.prepare(`SELECT MIN(${effDist.valueExpr}) as mn, MAX(${effDist.valueExpr}) as mx, COUNT(*) as cnt FROM "${tableName}" ${where}`).all(...params)[0];
      if (range && range.cnt > 0 && range.mn !== null && range.mx !== null) {
        let mn, mx, binSize;
        if (effDist.fixedBinSize) {
          binSize = effDist.fixedBinSize;
          mn = effDist.minValue != null ? effDist.minValue : Math.floor(range.mn / binSize) * binSize;
          mx = effDist.maxValue != null ? effDist.maxValue : range.mx;
        } else {
          mn = range.mn; mx = range.mx;
          binSize = (mx - mn) / Math.min(10, Math.max(5, Math.ceil(Math.log2(range.cnt)+1)));
          if (binSize > 0) {
            const mag = Math.pow(10, Math.floor(Math.log10(binSize))), res = binSize/mag;
            if (res<=1.5) binSize=mag; else if (res<=3.5) binSize=2.5*mag; else if (res<=7.5) binSize=5*mag; else binSize=10*mag;
            mn = Math.floor(mn/binSize)*binSize;
            while ((mx-mn)/binSize > 10) { binSize*=2; mn=Math.floor(mn/binSize)*binSize; }
          } else { binSize=1; mn=Math.floor(range.mn); }
        }
        const fmt = Number.isInteger(binSize)?0:1;
        const binExpr = `CAST(ROUND(FLOOR((${effDist.valueExpr}-${mn})/${binSize})*${binSize}+${mn},${fmt}) AS TEXT)||'-'||CAST(ROUND(FLOOR((${effDist.valueExpr}-${mn})/${binSize})*${binSize}+${mn}+${binSize},${fmt}) AS TEXT)`;
        const binSort = `FLOOR((${effDist.valueExpr}-${mn})/${binSize})`;
        return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, ${binExpr} as series, ${binSort} as series_sort, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name, series ORDER BY sort_key, series_sort`, params, useSplit: true };
      }
    } catch (e) { console.error("Efficiency dist error:", e.message); }
    return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name ORDER BY sort_key`, params, useSplit: false };
  }

  // ── NORMAL SPLIT ──
  const realSplitBy = COLUMN_ALIASES[splitBy] || splitBy;
  if (useSplit && EXCLUDE_EMPTY_COLS.includes(realSplitBy)) conditions.push(`"${realSplitBy}" IS NOT NULL AND "${realSplitBy}" != ''`);
  const where = conditions.length > 0 ? "WHERE "+conditions.join(" AND ") : "";

  if (useSplit) {
    const splitBin = detectNumericAndBin(tableName, splitBy);
    let splitExpr, splitSortExpr;
    if (splitBin.isNumeric && splitBin.custom) { splitExpr=makeCustomBinExpr(realSplitBy,splitBin.override); splitSortExpr=makeCustomBinSortExpr(realSplitBy,splitBin.override); }
    else if (splitBin.isNumeric) { splitExpr=makeBinExpr(realSplitBy,splitBin.binSize,splitBin.binMin,splitBin.lowerFence,splitBin.upperFence); splitSortExpr=makeBinSortExpr(realSplitBy,splitBin.binSize,splitBin.binMin,splitBin.lowerFence,splitBin.upperFence); }
    else { const vg=makeValueGroupExpr(realSplitBy,tableName); if(vg){splitExpr=vg;splitSortExpr=vg;}else{splitExpr=`"${realSplitBy}"`;splitSortExpr=`"${realSplitBy}"`;} }
    const hasNullElse=makeValueGroupExpr(realSplitBy,tableName)&&COLUMN_PATTERN_OVERRIDES[realSplitBy];
    return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, ${splitExpr} as series, ${splitSortExpr} as series_sort, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name, series ${hasNullElse?"HAVING series IS NOT NULL":""} ORDER BY sort_key, series_sort`, params, useSplit: true };
  }
  return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name ORDER BY sort_key`, params, useSplit: false };
}

// ── User store ──────────────────────────────────────────────

const USERS_FILE = path.join(__dirname, "data", "users.json");
function loadUsers() { try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); } catch(e) { return {}; } }
function saveUsers(u) { fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 2)); }
function hashPassword(p, salt) { if(!salt)salt=crypto.randomBytes(16).toString("hex"); const hash=crypto.pbkdf2Sync(p,salt,10000,64,"sha512").toString("hex"); return {hash,salt}; }
function verifyPassword(p, stored) { return hashPassword(p,stored.salt).hash === stored.hash; }

// ── Email (Resend) ──────────────────────────────────────────

async function sendVerificationEmail(email, token) {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY not set. Skipping email to ${email}.`);
    console.warn(`  Verification URL: ${APP_URL}/verify?token=${token}`);
    return;
  }
  const verifyUrl = `${APP_URL}/verify?token=${token}`;
  const subject = "Verify your California Building Industry Research Data Explorer account";
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1a1a2e;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#6366f1">Verify your email address</h2>
    <p>Hi,</p>
    <p>Thanks for creating a California Building Industry Research Data Explorer account. Please confirm your email address by clicking the button below. After verification, you'll be directed to complete your subscription.</p>
    <p style="margin:28px 0"><a href="${verifyUrl}" style="background:#6366f1;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;display:inline-block">Verify Email</a></p>
    <p style="color:#6b7280;font-size:13px">Or copy this link into your browser:<br><span style="word-break:break-all">${verifyUrl}</span></p>
    <p style="color:#6b7280;font-size:13px">This link will expire in 24 hours. If you didn't create this account, you can ignore this email.</p>
    <hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0"/>
    <p style="color:#9ca3af;font-size:12px">California Building Industry Research &middot; consol.org</p>
  </body></html>`;
  const text = `Verify your California Building Industry Research Data Explorer account\n\nClick this link to confirm your email and continue to subscription:\n${verifyUrl}\n\nThis link will expire in 24 hours. If you didn't create this account, you can ignore this email.`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: EMAIL_FROM, to: [email], subject, html, text }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend API ${res.status}: ${body}`);
  }
  console.log(`Verification email sent to ${email}`);
}

async function sendPasswordResetEmail(email, token) {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY not set. Skipping email to ${email}.`);
    console.warn(`  Reset URL: ${APP_URL}/reset-password?token=${token}`);
    return;
  }
  const resetUrl = `${APP_URL}/reset-password?token=${token}`;
  const subject = "Reset your California Building Industry Research Data Explorer password";
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1a1a2e;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#6366f1">Reset your password</h2>
    <p>Hi,</p>
    <p>We received a request to reset your California Building Industry Research Data Explorer password. Click the button below to choose a new password.</p>
    <p style="margin:28px 0"><a href="${resetUrl}" style="background:#6366f1;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;display:inline-block">Reset Password</a></p>
    <p style="color:#6b7280;font-size:13px">Or copy this link into your browser:<br><span style="word-break:break-all">${resetUrl}</span></p>
    <p style="color:#6b7280;font-size:13px">This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email&mdash;your password won't change.</p>
    <hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0"/>
    <p style="color:#9ca3af;font-size:12px">California Building Industry Research &middot; consol.org</p>
  </body></html>`;
  const text = `Reset your California Building Industry Research Data Explorer password\n\nClick this link to choose a new password:\n${resetUrl}\n\nThis link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email.`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: EMAIL_FROM, to: [email], subject, html, text }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend API ${res.status}: ${body}`);
  }
  console.log(`Password reset email sent to ${email}`);
}

// ── Middleware ───────────────────────────────────────────────

app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));
app.post("/webhook", express.raw({type:"application/json"}), async (req,res) => {
  let event;
  try {
    const whS=process.env.STRIPE_WEBHOOK_SECRET;
    event=whS?stripe.webhooks.constructEvent(req.body,req.headers["stripe-signature"],whS):JSON.parse(req.body);
  } catch(e){
    console.error("Webhook signature verification failed:",e.message);
    return res.status(400).send("Webhook Error");
  }

  try {
    if(event.type==="checkout.session.completed"){
      console.log("New sub:",event.data.object.customer_email);
    } else if(event.type==="customer.subscription.created" || event.type==="customer.subscription.updated" || event.type==="customer.subscription.deleted"){
      const sub=event.data.object;
      const customerId=sub.customer;
      // Find user by stripeCustomerId via Stripe (most reliable since we don't index users.json by customerId)
      const customer=await stripe.customers.retrieve(customerId);
      const email=(customer&&customer.email||"").toLowerCase();
      if(email){
        const users=loadUsers();
        if(users[email]){
          users[email].passwordVersion=(users[email].passwordVersion||0)+1;
          users[email].subscriptionUpdatedAt=new Date().toISOString();
          saveUsers(users);
          console.log(`Webhook ${event.type}: invalidated session for ${email} (sub status=${sub.status})`);
        } else {
          console.log(`Webhook ${event.type}: no local user for email ${email}`);
        }
      } else {
        console.log(`Webhook ${event.type}: customer ${customerId} has no email`);
      }
    }
  } catch(e){
    console.error("Error handling webhook event",event.type,":",e.message);
  }

  res.json({received:true});
});
app.use(express.json());
app.use("/static", express.static(path.join(__dirname,"public")));

function createToken(e,s,pv,tier){return jwt.sign({email:e,stripeCustomerId:s,pv:pv||0,tier:tier||"standard"},JWT_SECRET,{expiresIn:"24h"});}
function checkPasswordVersion(payload){const users=loadUsers();const u=users[payload.email];if(!u)return false;return(u.passwordVersion||0)===(payload.pv||0);}
function verifyAuth(req,res,next){const t=req.cookies.session;if(!t)return res.redirect("/login");try{const p=jwt.verify(t,JWT_SECRET);if(!checkPasswordVersion(p)){res.clearCookie("session");return res.redirect("/login?error=session-invalidated");}req.user=p;next();}catch(e){res.clearCookie("session");res.redirect("/login");}}
function verifyAuthAPI(req,res,next){const t=req.cookies.session;if(!t)return res.status(401).json({error:"Not authenticated"});try{const p=jwt.verify(t,JWT_SECRET);if(!checkPasswordVersion(p)){res.clearCookie("session");return res.status(401).json({error:"Session invalidated"});}req.user=p;next();}catch(e){res.clearCookie("session");res.status(401).json({error:"Session expired"});}}
async function checkActiveSubscription(email){
  const customers=await stripe.customers.list({email,limit:1});
  if(!customers.data.length)return{active:false,customerId:null,tier:null};
  const c=customers.data[0];
  const subs=await stripe.subscriptions.list({customer:c.id,status:"active",limit:1});
  if(subs.data.length>0){return{active:true,customerId:c.id,tier:"pro"};}
  const trial=await stripe.subscriptions.list({customer:c.id,status:"trialing",limit:1});
  if(trial.data.length>0){return{active:true,customerId:c.id,tier:"pro"};}
  return{active:false,customerId:c.id,tier:null};
}

function tierAllows(tier,feature){
  // All gated features require the Pro tier (the only paid tier currently).
  // A future "free" tier may exist that limits the underlying dataset rather than features.
  return tier==="pro";
}

function priceIdForTier(tier){
  // Only one paid tier exists. PRICE_ID_PRO is preferred; fall back to PRICE_ID for backward compat.
  return PRICE_ID_PRO||PRICE_ID;
}

const authLimiter=rateLimit({windowMs:15*60*1000,max:10,message:"Too many attempts.",standardHeaders:true,legacyHeaders:false});
const apiLimiter=rateLimit({windowMs:60*1000,max:120,message:{error:"Too many requests."},standardHeaders:true,legacyHeaders:false});

// ── API ─────────────────────────────────────────────────────

app.get("/api/files",verifyAuthAPI,apiLimiter,(req,res)=>{
  const result={};VISIBLE_TABLES.forEach(t=>{try{db.prepare(`SELECT 1 FROM "${t}" LIMIT 1`).get();result[t]=[TABLE_DISPLAY_NAMES[t]||t,TABLE_DESCRIPTIONS[t]||""];}catch(e){}});
  res.json(result);
});

app.get("/api/meta/:table",verifyAuthAPI,apiLimiter,(req,res)=>{
  if(!validateTable(req.params.table))return res.status(404).json({error:"Not found"});
  try{const m=getTableMeta(req.params.table);m.dateCol=DATE_COL;res.json(m);}catch(e){console.error("Meta error:",e.message);res.status(500).json({error:"Failed"});}
});

app.get("/api/me",verifyAuthAPI,apiLimiter,(req,res)=>{
  res.json({email:req.user.email,tier:req.user.tier||"standard"});
});

// Given a list of cities, return:
//   zips: deduplicated list of zip codes touching ANY of the cities
//   shared: zips that touch more than one of the SELECTED cities (potential
//           double-count contributors when running this filter as a city query)
//   overlapDetails: { zip: [city1, city2, ...] } for those shared zips
// Used by the City tab's "copy zips" button so users can paste into the Zip tab
// for de-double-counted analysis.
app.post("/api/cities/zips",verifyAuthAPI,apiLimiter,(req,res)=>{
  if(!tierAllows(req.user.tier||"standard","geo_filter")){
    return res.status(403).json({error:"Pro tier required.",upgradeRequired:true});
  }
  const cities=Array.isArray(req.body&&req.body.cities)?req.body.cities:[];
  if(!cities.length)return res.json({zips:[],shared:[],overlapDetails:{}});
  const selectedSet=new Set(cities);
  const zipSet=new Set();
  cities.forEach(c=>{(cityToZips[c]||[]).forEach(z=>zipSet.add(z));});
  const allZips=[...zipSet].sort();
  // For each zip, list which of the SELECTED cities it touches.
  const overlapDetails={};
  const shared=[];
  allZips.forEach(z=>{
    const touched=(zipToCity[z]||[]).filter(c=>selectedSet.has(c));
    if(touched.length>1){
      overlapDetails[z]=touched;
      shared.push(z);
    }
  });
  res.json({zips:allZips,shared,overlapDetails});
});

app.post("/api/query",verifyAuthAPI,apiLimiter,(req,res)=>{
  const start=Date.now();const{filename,filters,splitBy,timeGroup}=req.body;
  if(!validateTable(filename))return res.status(404).json({error:"Not found"});
  // Tier enforcement: zip code filter requires pro tier. Strip silently for safety.
  const userTier=req.user.tier||"standard";
  // Tier enforcement: zip/county/city filtering requires the Pro plan.
  if(filters&&!tierAllows(userTier,"geo_filter")){
    const usingGeo=(Array.isArray(filters.zipCodes)&&filters.zipCodes.length>0)||
                   (Array.isArray(filters.counties)&&filters.counties.length>0)||
                   (Array.isArray(filters.cities)&&filters.cities.length>0);
    if(usingGeo){
      return res.status(403).json({error:"Geographic filtering (zip / county / city) requires the Pro plan.",upgradeRequired:true});
    }
  }
  const safeSplit=(splitBy&&splitBy!=="__none__"&&validateColumn(filename,splitBy))?splitBy:null;
  try{
    const{sql,params,useSplit}=buildQuery(filename,filters||{},safeSplit,timeGroup);
    const rows=db.prepare(sql).all(...params);
    let data,series;
    if(useSplit){
      const buckets={},seriesSet=new Set();
      rows.forEach(r=>{if(!buckets[r.name])buckets[r.name]={name:r.name,sort_key:r.sort_key};const sk=r.series||"(empty)";seriesSet.add(sk);buckets[r.name][sk]=r.cnt;});
      let sa=[...seriesSet];
      sa.sort((a,b)=>{if(a==="Other")return 1;if(b==="Other")return-1;if(a.endsWith("+") || a.startsWith(">"))return 1;if(b.endsWith("+") || b.startsWith(">"))return-1;if(a.startsWith("<"))return-1;if(b.startsWith("<"))return 1;const na=parseFloat(a),nb=parseFloat(b);if(!isNaN(na)&&!isNaN(nb))return na-nb;return a.localeCompare(b);});
      sa=sa.slice(0,15);
      data=Object.values(buckets).sort((a,b)=>String(a.sort_key).localeCompare(String(b.sort_key))).map(b=>{const e={name:b.name};sa.forEach(s=>{e[s]=b[s]||0;});return e;});
      series=sa;
    }else{data=rows.map(r=>({name:r.name,Count:r.cnt}));series=["Count"];}
    const totalFiltered=data.reduce((s,d)=>s+series.reduce((x,k)=>x+(d[k]||0),0),0);
    console.log(`  Query: ${filename} | ${totalFiltered} rows | ${data.length} groups | ${Date.now()-start}ms`);
    const allBinLabels=useSplit?((()=>{const realSplit=COLUMN_ALIASES[safeSplit]||safeSplit;const binDef=BIN_OVERRIDES[safeSplit]||BIN_OVERRIDES[realSplit];return(binDef&&binDef.type==="custom"&&binDef.bins)?binDef.bins.map(b=>b.label):null;})()):null;
    res.json({data:data.slice(0,100),series,totalFiltered,allBinLabels});
  }catch(e){console.error("Query error:",e.message);res.status(500).json({error:"Query failed"});}
});

app.get("/health",(req,res)=>{res.status(200).send("OK");});

// ── Presets API (server-side, per user) ─────────────────────

const PRESET_NAME_RE=/^[\w\s\-.,'()\[\]&!?]{1,80}$/;
const MAX_PRESETS_PER_USER=200;

function getUserPresets(email){
  const users=loadUsers();
  const u=users[email];
  if(!u)return{};
  return u.presets||{};
}
function setUserPresets(email,presets){
  const users=loadUsers();
  if(!users[email])return false;
  users[email].presets=presets;
  saveUsers(users);
  return true;
}

// List presets (optionally for one table)
app.get("/api/presets",verifyAuthAPI,apiLimiter,(req,res)=>{
  const presets=getUserPresets(req.user.email);
  const table=req.query.table;
  if(table){return res.json(presets[table]||{});}
  res.json(presets);
});

// Create or replace one preset
app.put("/api/presets/:table/:name",verifyAuthAPI,apiLimiter,(req,res)=>{
  const{table,name}=req.params;
  if(!PRESET_NAME_RE.test(name))return res.status(400).json({error:"Invalid name"});
  if(!validateTable(table))return res.status(400).json({error:"Invalid table"});
  const body=req.body||{};
  // Validate body shape - keep only known fields
  const preset={
    appliedClimate:Array.isArray(body.appliedClimate)?body.appliedClimate.slice(0,50):[],
    appliedZips:Array.isArray(body.appliedZips)?body.appliedZips.slice(0,2000):[],
    appliedCounties:Array.isArray(body.appliedCounties)?body.appliedCounties.slice(0,100):[],
    appliedCities:Array.isArray(body.appliedCities)?body.appliedCities.slice(0,800):[],
    appliedYears:Array.isArray(body.appliedYears)?body.appliedYears.slice(0,20):[],
    appliedQuarters:Array.isArray(body.appliedQuarters)?body.appliedQuarters.slice(0,20):[],
    appliedYearQuarters:Array.isArray(body.appliedYearQuarters)?body.appliedYearQuarters.slice(0,80):[],
    appliedMonths:Array.isArray(body.appliedMonths)?body.appliedMonths.slice(0,200):[],
    appliedDateFrom:typeof body.appliedDateFrom==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(body.appliedDateFrom)?body.appliedDateFrom:"",
    appliedDateTo:typeof body.appliedDateTo==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(body.appliedDateTo)?body.appliedDateTo:"",
    timeMode:body.timeMode==="range"?"range":"quarters",
    chartType:typeof body.chartType==="string"?body.chartType.slice(0,20):"bar",
    timeGroup:typeof body.timeGroup==="string"?body.timeGroup.slice(0,20):"full",
    splitBy:typeof body.splitBy==="string"?body.splitBy.slice(0,80):"__none__",
    activeLocationTab:["climate","county","city","zip"].includes(body.activeLocationTab)?body.activeLocationTab:"climate",
    savedAt:new Date().toISOString(),
  };
  const all=getUserPresets(req.user.email);
  if(!all[table])all[table]={};
  // Enforce max presets
  const totalCount=Object.values(all).reduce((s,t)=>s+Object.keys(t).length,0);
  if(!all[table][name]&&totalCount>=MAX_PRESETS_PER_USER){
    return res.status(400).json({error:`You have reached the maximum of ${MAX_PRESETS_PER_USER} presets.`});
  }
  all[table][name]=preset;
  setUserPresets(req.user.email,all);
  res.json({ok:true,name,preset});
});

// Delete one preset
app.delete("/api/presets/:table/:name",verifyAuthAPI,apiLimiter,(req,res)=>{
  const{table,name}=req.params;
  const all=getUserPresets(req.user.email);
  if(all[table]&&all[table][name]){
    delete all[table][name];
    if(!Object.keys(all[table]).length)delete all[table];
    setUserPresets(req.user.email,all);
    return res.json({ok:true});
  }
  res.status(404).json({error:"Not found"});
});

// Rename a preset
app.post("/api/presets/:table/:name/rename",verifyAuthAPI,apiLimiter,(req,res)=>{
  const{table,name}=req.params;
  const newName=(req.body&&req.body.newName||"").trim();
  if(!PRESET_NAME_RE.test(newName))return res.status(400).json({error:"Invalid new name"});
  const all=getUserPresets(req.user.email);
  if(!all[table]||!all[table][name])return res.status(404).json({error:"Not found"});
  if(all[table][newName]&&newName!==name)return res.status(400).json({error:"Name already exists"});
  all[table][newName]=all[table][name];
  if(newName!==name)delete all[table][name];
  setUserPresets(req.user.email,all);
  res.json({ok:true});
});

// ── Auth routes ─────────────────────────────────────────────

app.get("/login",(req,res)=>{res.send(loginPage(req.query.error,req.query.success,req.query.email));});
app.post("/login",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase(),password=req.body.password||"";
  if(!email||!email.includes("@"))return res.redirect("/login?error=invalid-email");
  if(!password)return res.redirect("/login?error=missing-password&email="+encodeURIComponent(email));
  try{const users=loadUsers(),user=users[email];if(!user)return res.redirect("/login?error=no-account&email="+encodeURIComponent(email));
  if(!verifyPassword(password,user.password))return res.redirect("/login?error=wrong-password&email="+encodeURIComponent(email));
  if(user.emailVerified===false)return res.redirect("/login?error=not-verified&email="+encodeURIComponent(email));
  const{active,customerId,tier}=await checkActiveSubscription(email);
  if(active){res.cookie("session",createToken(email,customerId,user.passwordVersion||0,tier),{httpOnly:true,secure:process.env.NODE_ENV==="production",maxAge:86400000,sameSite:"lax"});return res.redirect("/");}
  return res.redirect("/login?error=no-subscription&email="+encodeURIComponent(email));
  }catch(e){console.error("Login error:",e.message);return res.redirect("/login?error=server-error");}
});
app.get("/register",(req,res)=>{res.send(registerPage(req.query.error,req.query.email));});
app.get("/tos",(req,res)=>{res.send(tosPage());});
app.get("/verify-sent",(req,res)=>{res.send(verifySentPage(req.query.email,req.query.resent));});
app.get("/verify",authLimiter,async(req,res)=>{
  const token=(req.query.token||"").trim();
  if(!token)return res.redirect("/login?error=bad-verify-link");
  const users=loadUsers();
  const entry=Object.entries(users).find(([,u])=>u.verifyToken===token);
  if(!entry)return res.redirect("/login?error=bad-verify-link");
  const[email,user]=entry;
  if(user.verifyExpiresAt&&new Date(user.verifyExpiresAt).getTime()<Date.now())return res.redirect("/verify-expired?email="+encodeURIComponent(email));
  user.emailVerified=true;
  user.emailVerifiedAt=new Date().toISOString();
  const pendingTier=user.pendingTier||"standard";
  delete user.verifyToken;
  delete user.verifyExpiresAt;
  delete user.pendingTier;
  saveUsers(users);
  try{
    const priceId=priceIdForTier(pendingTier);
    const session=await stripe.checkout.sessions.create({mode:"subscription",payment_method_types:["card"],customer_email:email,line_items:[{price:priceId,quantity:1}],success_url:`${APP_URL}/login?success=subscribed&email=${encodeURIComponent(email)}`,cancel_url:`${APP_URL}/login?error=checkout-cancelled&email=${encodeURIComponent(email)}`});
    res.redirect(303,session.url);
  }catch(e){console.error("Checkout after verify failed:",e.message);res.redirect("/login?error=checkout-failed&email="+encodeURIComponent(email));}
});
app.get("/verify-expired",(req,res)=>{res.send(verifyExpiredPage(req.query.email));});
app.post("/resend-verification",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase();
  const users=loadUsers();
  const user=users[email];
  if(!user||user.emailVerified)return res.redirect("/login?error=already-verified&email="+encodeURIComponent(email));
  const token=crypto.randomBytes(32).toString("hex");
  user.verifyToken=token;
  user.verifyExpiresAt=new Date(Date.now()+24*60*60*1000).toISOString();
  saveUsers(users);
  try{await sendVerificationEmail(email,token);}
  catch(e){console.error("Resend failed:",e.message);return res.redirect("/login?error=email-send-failed&email="+encodeURIComponent(email));}
  res.redirect("/verify-sent?resent=1&email="+encodeURIComponent(email));
});

// ── Password Reset ──────────────────────────────────────────
app.get("/forgot-password",(req,res)=>{res.send(forgotPasswordPage(req.query.error,req.query.sent,req.query.email));});
app.post("/forgot-password",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase();
  if(!email||!email.includes("@"))return res.redirect("/forgot-password?error=invalid-email");
  const users=loadUsers();
  const user=users[email];
  // Always show "sent" message regardless of whether the account exists, to avoid leaking which emails are registered.
  if(user&&user.emailVerified){
    const token=crypto.randomBytes(32).toString("hex");
    user.resetToken=token;
    user.resetExpiresAt=new Date(Date.now()+60*60*1000).toISOString();
    saveUsers(users);
    try{await sendPasswordResetEmail(email,token);}
    catch(e){console.error("Reset email failed:",e.message);}
  } else if (user && !user.emailVerified) {
    console.log(`Skipping password reset for unverified account: ${email}`);
  } else {
    console.log(`Password reset requested for unknown email: ${email}`);
  }
  res.redirect("/forgot-password?sent=1&email="+encodeURIComponent(email));
});
app.get("/reset-password",(req,res)=>{
  const token=(req.query.token||"").trim();
  if(!token)return res.redirect("/login?error=bad-reset-link");
  const users=loadUsers();
  const entry=Object.entries(users).find(([,u])=>u.resetToken===token);
  if(!entry)return res.redirect("/login?error=bad-reset-link");
  const[email,user]=entry;
  if(user.resetExpiresAt&&new Date(user.resetExpiresAt).getTime()<Date.now())return res.redirect("/forgot-password?error=expired&email="+encodeURIComponent(email));
  res.send(resetPasswordPage(token,req.query.error));
});
app.post("/reset-password",authLimiter,async(req,res)=>{
  const token=(req.body.token||"").trim();
  const password=req.body.password||"",confirm=req.body.confirm||"";
  if(!token)return res.redirect("/login?error=bad-reset-link");
  const users=loadUsers();
  const entry=Object.entries(users).find(([,u])=>u.resetToken===token);
  if(!entry)return res.redirect("/login?error=bad-reset-link");
  const[email,user]=entry;
  if(user.resetExpiresAt&&new Date(user.resetExpiresAt).getTime()<Date.now())return res.redirect("/forgot-password?error=expired&email="+encodeURIComponent(email));
  if(password.length<8)return res.redirect(`/reset-password?token=${encodeURIComponent(token)}&error=short-password`);
  if(password!==confirm)return res.redirect(`/reset-password?token=${encodeURIComponent(token)}&error=mismatch`);
  const{hash,salt}=hashPassword(password);
  user.password={hash,salt};
  user.passwordVersion=(user.passwordVersion||0)+1;
  user.passwordChangedAt=new Date().toISOString();
  delete user.resetToken;
  delete user.resetExpiresAt;
  saveUsers(users);
  res.redirect("/login?success=password-reset&email="+encodeURIComponent(email));
});
app.post("/register",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase(),password=req.body.password||"",confirm=req.body.confirm||"";
  const tosAccepted=req.body.accept_tos==="on"||req.body.accept_tos==="true"||req.body.accept_tos==="1";
  const chosenTier=req.body.tier==="pro"?"pro":"standard";
  if(!email||!email.includes("@"))return res.redirect("/register?error=invalid-email");
  const domain=email.split("@")[1]||"";
  const allowed=ALLOWED_EMAIL_DOMAINS.includes(domain)||ALLOWED_EMAIL_ADDRESSES.includes(email);
  if(!allowed)return res.redirect("/register?error=bad-domain&email="+encodeURIComponent(email));
  if(password.length<8)return res.redirect("/register?error=short-password&email="+encodeURIComponent(email));
  if(password!==confirm)return res.redirect("/register?error=mismatch&email="+encodeURIComponent(email));
  if(!tosAccepted)return res.redirect("/register?error=no-tos&email="+encodeURIComponent(email));
  const users=loadUsers();
  const existing=users[email];
  // If account exists and is already verified, tell them to log in
  if(existing&&existing.emailVerified)return res.redirect("/login?error=already-registered&email="+encodeURIComponent(email));
  // If account exists but unverified, overwrite password/TOS and resend verification
  const{hash,salt}=hashPassword(password);
  const now=new Date().toISOString();
  const token=crypto.randomBytes(32).toString("hex");
  users[email]={
    password:{hash,salt},
    created:existing?existing.created:now,
    tosAcceptedAt:now,
    tosVersion:TOS_VERSION,
    emailVerified:false,
    verifyToken:token,
    verifyExpiresAt:new Date(Date.now()+24*60*60*1000).toISOString(),
    pendingTier:chosenTier,
  };
  saveUsers(users);
  try{await sendVerificationEmail(email,token);}
  catch(e){console.error("Email send failed:",e.message);return res.redirect("/register?error=email-send-failed&email="+encodeURIComponent(email));}
  res.redirect("/verify-sent?email="+encodeURIComponent(email));
});
app.post("/create-checkout",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase();
  const tier=req.body.tier==="pro"?"pro":"standard";
  const priceId=priceIdForTier(tier);
  try{const session=await stripe.checkout.sessions.create({mode:"subscription",payment_method_types:["card"],customer_email:email,line_items:[{price:priceId,quantity:1}],success_url:`${APP_URL}/login?success=subscribed&email=${encodeURIComponent(email)}`,cancel_url:`${APP_URL}/login?error=checkout-cancelled&email=${encodeURIComponent(email)}`});res.redirect(303,session.url);}
  catch(e){res.redirect("/login?error=checkout-failed");}
});
app.get("/logout",(req,res)=>{res.clearCookie("session");res.redirect("/login");});
app.get("/manage",verifyAuth,async(req,res)=>{try{const ps=await stripe.billingPortal.sessions.create({customer:req.user.stripeCustomerId,return_url:`${APP_URL}/`});res.redirect(303,ps.url);}catch(e){res.redirect("/");}});
app.get("/explorer",verifyAuth,(req,res)=>{res.sendFile(path.join(__dirname,"public","app.html"));});
app.get("/help",verifyAuth,(req,res)=>{res.send(helpPage());});
app.get("/terms",verifyAuth,(req,res)=>{res.send(termsPage());});
app.get("/",verifyAuth,(req,res)=>{res.send(landingPage());});

// ── Pages ───────────────────────────────────────────────────

const PS=`:root{--bg:#fff;--bg-alt:#f8f9fb;--border:#e2e5ea;--text:#1a1a2e;--text-sec:#6b7280;--accent:#6366f1;--danger:#f43f5e;--success:#10b981}@media(prefers-color-scheme:dark){:root{--bg:#0f1117;--bg-alt:#1a1d27;--border:#2a2d3a;--text:#e5e7eb;--text-sec:#9ca3af}}*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}.card{max-width:420px;width:100%;background:var(--bg-alt);border:1px solid var(--border);border-radius:16px;padding:40px;text-align:center}.logo{width:56px;height:56px;border-radius:14px;background:linear-gradient(135deg,#6366f1,#8b5cf6);display:flex;align-items:center;justify-content:center;margin:0 auto 20px;color:#fff;font-weight:700;font-size:20px}h1{font-size:22px;margin-bottom:6px}.sub{color:var(--text-sec);font-size:14px;margin-bottom:24px}label{display:block;text-align:left;font-size:13px;font-weight:600;color:var(--text-sec);margin-bottom:4px}input[type=email],input[type=password]{width:100%;padding:10px 14px;border:1px solid var(--border);border-radius:8px;font-size:15px;background:var(--bg);color:var(--text);margin-bottom:16px}input:focus{outline:none;border-color:var(--accent)}.btn{display:block;width:100%;padding:12px;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer}.btn-primary{background:var(--accent);color:#fff}.btn-subscribe{background:var(--success);color:#fff;margin-top:10px}.msg{padding:12px;border-radius:8px;font-size:13px;margin-bottom:20px;text-align:left}.msg-error{background:#fef2f2;color:#dc2626;border:1px solid #fecaca}.msg-warn{background:#fffbeb;color:#92400e;border:1px solid #fcd34d}.msg-success{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}.divider{margin:20px 0;border-top:1px solid var(--border);position:relative}.divider span{position:absolute;top:-10px;left:50%;transform:translateX(-50%);background:var(--bg-alt);padding:0 12px;font-size:12px;color:var(--text-sec)}.footer{margin-top:24px;font-size:12px;color:var(--text-sec)}a{color:var(--accent);text-decoration:none}.pw-req{font-size:11px;color:var(--text-sec);text-align:left;margin-top:-12px;margin-bottom:16px}`;

function loginPage(error,success,email){
  email=escapeHtml(email||"");let msg="";
  if(success==="subscribed")msg='<div class="msg msg-success">Subscription activated! Log in below.</div>';
  else if(success==="password-reset")msg='<div class="msg msg-success">Password updated. Please log in with your new password.</div>';
  else if(error==="no-subscription")msg='<div class="msg msg-warn">No active subscription. Subscribe below.</div>';
  else if(error==="no-account")msg=`<div class="msg msg-warn">No account found. <a href="/register?email=${encodeURIComponent(email)}">Create one</a>.</div>`;
  else if(error==="wrong-password")msg='<div class="msg msg-error">Incorrect password.</div>';
  else if(error==="invalid-email")msg='<div class="msg msg-error">Enter a valid email.</div>';
  else if(error==="missing-password")msg='<div class="msg msg-error">Enter your password.</div>';
  else if(error==="already-registered")msg='<div class="msg msg-warn">Account exists. Log in below.</div>';
  else if(error==="checkout-cancelled")msg='<div class="msg msg-warn">Checkout cancelled.</div>';
  else if(error==="checkout-failed")msg='<div class="msg msg-error">Checkout failed. Please try again.</div>';
  else if(error==="not-verified")msg=`<div class="msg msg-warn">Please verify your email before logging in. <form method="POST" action="/resend-verification" style="display:inline;margin:0;padding:0"><input type="hidden" name="email" value="${email}"/><button type="submit" style="background:none;border:none;padding:0;color:var(--accent);cursor:pointer;text-decoration:underline;font:inherit">Resend verification email</button></form></div>`;
  else if(error==="bad-verify-link")msg='<div class="msg msg-error">Verification link is invalid or has already been used.</div>';
  else if(error==="bad-reset-link")msg='<div class="msg msg-error">Password reset link is invalid or has already been used.</div>';
  else if(error==="session-invalidated")msg='<div class="msg msg-warn">Your password was changed. Please log in again.</div>';
  else if(error==="already-verified")msg='<div class="msg msg-warn">Your email is already verified. Please log in.</div>';
  else if(error==="email-send-failed")msg='<div class="msg msg-error">We couldn\'t send the verification email. Please try again.</div>';
  else if(error)msg='<div class="msg msg-error">Something went wrong.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>California Building Industry Research Data Explorer</title><style>${PS} .forgot-link{display:block;text-align:right;font-size:12px;margin-top:-12px;margin-bottom:16px}</style></head><body><div class="card"><div class="logo">CB</div><h1>California Building Industry Research Data Explorer</h1><p class="sub">Log in to access the dashboard</p>${msg}<form method="POST" action="/login"><label>Email</label><input type="email" name="email" placeholder="you@company.com" value="${email}" required autofocus /><label>Password</label><input type="password" name="password" placeholder="Enter password" required /><a href="/forgot-password${email?"?email="+encodeURIComponent(email):""}" class="forgot-link">Forgot password?</a><button class="btn btn-primary">Log In</button></form>${error==="no-subscription"?`<div class="divider"><span>or</span></div><form method="POST" action="/create-checkout"><input type="hidden" name="email" value="${email}"/><button class="btn btn-subscribe">Subscribe</button></form>`:""}<div class="divider"><span>new here?</span></div><a href="/register${email?"?email="+encodeURIComponent(email):""}">Create an account</a><div class="footer">Active subscription required</div></div></body></html>`;
}

function registerPage(error,email){
  email=escapeHtml(email||"");let msg="";
  const allowedText=ALLOWED_EMAIL_DOMAINS.join(" or ");
  if(error==="invalid-email")msg='<div class="msg msg-error">Enter a valid email.</div>';
  else if(error==="bad-domain")msg=`<div class="msg msg-error">Registration is limited to ${allowedText} email addresses.</div>`;
  else if(error==="short-password")msg='<div class="msg msg-error">Password must be 8+ characters.</div>';
  else if(error==="mismatch")msg='<div class="msg msg-error">Passwords don\'t match.</div>';
  else if(error==="no-tos")msg='<div class="msg msg-error">You must accept the Terms of Service to continue.</div>';
  else if(error==="email-send-failed")msg='<div class="msg msg-error">We couldn\'t send the verification email. Please try again.</div>';
  const tierPicker=PRICE_ID_PRO?`
    <label style="margin-top:8px">Plan</label>
    <div class="tier-options">
      <label class="tier-card"><input type="radio" name="tier" value="standard" checked /><div class="tier-body"><div class="tier-name">Standard</div><div class="tier-desc">Full access to climate zone analysis</div></div></label>
      <label class="tier-card"><input type="radio" name="tier" value="pro" /><div class="tier-body"><div class="tier-name">Pro <span style="font-size:9px;font-weight:700;padding:1px 5px;border-radius:3px;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;letter-spacing:.04em;vertical-align:1px">UPGRADE</span></div><div class="tier-desc">Standard features plus zip-code filtering and map zoom</div></div></label>
    </div>`:"";
  const tierStyles=`.tier-options{display:flex;flex-direction:column;gap:8px;margin-bottom:16px} .tier-card{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;cursor:pointer;transition:border-color .15s,background .15s} .tier-card:has(input:checked){border-color:var(--accent);background:rgba(99,102,241,.06)} .tier-card input{margin-top:3px;flex-shrink:0} .tier-body{flex:1;text-align:left} .tier-name{font-weight:600;font-size:14px;margin-bottom:2px} .tier-desc{font-size:12px;color:var(--text-sec);line-height:1.4}`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>California Building Industry Research Data Explorer</title><style>${PS} .tos-row{display:flex;align-items:flex-start;gap:8px;text-align:left;font-size:13px;color:var(--text-sec);margin:0 0 16px 0;line-height:1.5} .tos-row input{margin-top:3px;flex-shrink:0} ${tierStyles}</style></head><body><div class="card"><div class="logo">CB</div><h1>Create Account</h1><p class="sub">Set up your account, then subscribe</p>${msg}<form method="POST" action="/register"><label>Email</label><input type="email" name="email" placeholder="you@${ALLOWED_EMAIL_DOMAINS[0]}" value="${email}" required autofocus /><div class="pw-req">Must be a ${allowedText} address</div><label>Password</label><input type="password" name="password" placeholder="Create password" required /><div class="pw-req">At least 8 characters</div><label>Confirm</label><input type="password" name="confirm" placeholder="Confirm password" required />${tierPicker}<label class="tos-row"><input type="checkbox" name="accept_tos" required /><span>I have read and agree to the <a href="/tos" target="_blank">Terms of Service</a>.</span></label><button class="btn btn-primary">Create Account and Subscribe</button></form><div class="divider"><span>have an account?</span></div><a href="/login${email?"?email="+encodeURIComponent(email):""}">Log in</a></div></body></html>`;
}

function verifySentPage(email,resent){
  email=escapeHtml(email||"");
  const resentMsg=resent?'<div class="msg msg-success">Verification email resent.</div>':'';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Check Your Email - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="card"><div class="logo">CB</div><h1>Check your email</h1><p class="sub">We sent a verification link to<br><strong style="color:var(--text)">${email||"your inbox"}</strong></p>${resentMsg}<p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Click the link in the email to verify your address. After verification, you'll be directed to complete your subscription. The link will expire in 24 hours.</p><p style="font-size:13px;color:var(--text-sec);margin-bottom:20px">Didn't receive it? Check your spam folder, or:</p><form method="POST" action="/resend-verification"><input type="hidden" name="email" value="${email}"/><button class="btn btn-primary">Resend Verification Email</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></body></html>`;
}

function verifyExpiredPage(email){
  email=escapeHtml(email||"");
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Link Expired - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="card"><div class="logo">CB</div><h1>Link expired</h1><p class="sub">This verification link has expired.</p><p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Verification links are valid for 24 hours. Click below to request a new one.</p><form method="POST" action="/resend-verification"><input type="hidden" name="email" value="${email}"/><button class="btn btn-primary">Send New Verification Email</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></body></html>`;
}

function forgotPasswordPage(error,sent,email){
  email=escapeHtml(email||"");
  if(sent==="1"){
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Check Your Email - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="card"><div class="logo">CB</div><h1>Check your email</h1><p class="sub">If an account exists for<br><strong style="color:var(--text)">${email||"that address"}</strong>,<br>we've sent a password reset link.</p><p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Click the link in the email to choose a new password. The link will expire in 1 hour. If you don't see the email, check your spam folder.</p><div class="divider"><span></span></div><a href="/login">Back to log in</a></div></body></html>`;
  }
  let msg="";
  if(error==="invalid-email")msg='<div class="msg msg-error">Enter a valid email.</div>';
  else if(error==="expired")msg='<div class="msg msg-warn">That reset link has expired. Request a new one below.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Forgot Password - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="card"><div class="logo">CB</div><h1>Forgot password?</h1><p class="sub">Enter your email and we'll send you a reset link</p>${msg}<form method="POST" action="/forgot-password"><label>Email</label><input type="email" name="email" placeholder="you@company.com" value="${email}" required autofocus /><button class="btn btn-primary">Send Reset Link</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></body></html>`;
}

function resetPasswordPage(token,error){
  const safeToken=escapeHtml(token||"");
  let msg="";
  if(error==="short-password")msg='<div class="msg msg-error">Password must be 8+ characters.</div>';
  else if(error==="mismatch")msg='<div class="msg msg-error">Passwords don\'t match.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Reset Password - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="card"><div class="logo">CB</div><h1>Choose a new password</h1><p class="sub">Enter your new password below</p>${msg}<form method="POST" action="/reset-password"><input type="hidden" name="token" value="${safeToken}"/><label>New password</label><input type="password" name="password" placeholder="Create new password" required autofocus /><div class="pw-req">At least 8 characters</div><label>Confirm</label><input type="password" name="confirm" placeholder="Confirm new password" required /><button class="btn btn-primary">Update Password</button></form><p style="font-size:12px;color:var(--text-sec);margin-top:16px;text-align:center">Updating your password will sign you out of all sessions.</p></div></body></html>`;
}

function tosPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Terms of Service - California Building Industry Research Data Explorer</title><style>${PS} body{display:block;padding:0} .tos-wrap{max-width:760px;margin:0 auto;padding:40px 24px 60px} .tos-wrap h1{font-size:26px;margin-bottom:4px;text-align:center} .tos-wrap .eff{font-size:13px;color:var(--text-sec);text-align:center;margin-bottom:32px} .tos-wrap h2{font-size:18px;margin-top:28px;margin-bottom:10px;color:var(--accent)} .tos-wrap h3{font-size:15px;margin-top:20px;margin-bottom:8px} .tos-wrap p{font-size:14px;color:var(--text-sec);line-height:1.7;margin-bottom:12px} .tos-wrap ul{margin:0 0 12px 20px;padding:0} .tos-wrap li{font-size:14px;color:var(--text-sec);line-height:1.7;margin-bottom:6px} .tos-wrap .back{display:inline-block;margin-bottom:20px;font-size:13px;color:var(--accent);text-decoration:none}</style></head><body><div class="tos-wrap"><a href="javascript:history.back()" class="back">&larr; Back</a><h1>California Building Industry Research Data Explorer — Terms of Service</h1><div class="eff">Effective Date: ${TOS_VERSION}</div><h2>1. Acceptance of Terms</h2><p>By accessing or using the California Building Industry Research Data Explorer web application (the &ldquo;Service&rdquo;), operated by the California Building Industry Research organization (&ldquo;consol.org,&rdquo; &ldquo;we,&rdquo; &ldquo;us,&rdquo; or &ldquo;our&rdquo;), you agree to be bound by these Terms of Service (&ldquo;Terms&rdquo;). If you do not agree to these Terms, you may not access or use the Service.</p><p>We reserve the right to modify these Terms at any time. Changes will be posted on this page with an updated effective date. Your continued use of the Service after any changes constitutes acceptance of the revised Terms.</p><h2>2. Description of Service</h2><p>The California Building Industry Research Data Explorer is a web-based platform that provides aggregated analysis and visualization of California CHEERS CF2R building energy compliance data. The Service covers domains including HVAC, fenestration, insulation, water heating, solar PV, battery storage, and all-electric analysis.</p><p>The Service is designed for building industry research purposes and presents only aggregated, server-side computed data. No raw or record-level compliance data is exposed to end users.</p><h2>3. Eligibility</h2><p>You must be at least 18 years of age to use this Service. By using the Service, you represent and warrant that you meet this age requirement and have the legal capacity to enter into these Terms.</p><h2>4. Account Registration and Security</h2><p>Access to the Service requires a registered account. You agree to:</p><ul><li>Provide accurate and complete registration information</li><li>Maintain the confidentiality of your account credentials</li><li>Accept responsibility for all activity under your account</li><li>Notify us promptly of any unauthorized use of your account</li></ul><p>We reserve the right to suspend or terminate accounts that violate these Terms or that we reasonably believe have been compromised.</p><h2>5. Subscription and Payment</h2><p>The Service operates on a subscription basis. Payments are processed through Stripe. By subscribing, you agree to the following:</p><ul><li>Subscription fees are billed in advance on a recurring basis according to the plan you select.</li><li>You authorize us to charge your designated payment method for all applicable fees.</li><li>Subscriptions renew automatically unless cancelled before the end of the current billing period.</li><li>Refunds are provided at our sole discretion and in accordance with applicable law.</li></ul><p>We reserve the right to change subscription pricing with at least 30 days&rsquo; notice. Price changes will take effect at the start of your next billing cycle following the notice period.</p><h2>6. Acceptable Use</h2><p>You agree to use the Service only for lawful purposes and in accordance with these Terms. You shall not:</p><ul><li>Attempt to access, extract, scrape, or reverse-engineer raw or record-level compliance data from the Service</li><li>Use automated tools, bots, or scripts to access the Service without our prior written consent</li><li>Interfere with or disrupt the Service, servers, or networks connected to the Service</li><li>Attempt to circumvent any security features or access controls</li><li>Share your account credentials with third parties or allow multiple individuals to use a single account</li><li>Use the Service to develop a competing product or service</li><li>Reproduce, redistribute, or commercially exploit any data, analysis, or visualizations from the Service without our prior written consent</li></ul><h2>7. Intellectual Property</h2><h3>7.1 Our Intellectual Property</h3><p>The Service, including its design, functionality, aggregation methodology, software, charts, visualizations, and all associated content, is owned by consol.org and protected by copyright, trade secret, and other intellectual property laws. These Terms do not grant you any ownership interest in the Service.</p><h3>7.2 Underlying Data</h3><p>The California CHEERS CF2R compliance data processed by the Service is derived from publicly regulated compliance records. Our proprietary interest lies in our extraction methodology, data processing pipeline, aggregation logic, and analytical presentation&mdash;not in the underlying public compliance data itself.</p><h3>7.3 Limited License</h3><p>Subject to your compliance with these Terms, we grant you a limited, non-exclusive, non-transferable, revocable license to access and use the Service for your internal research and business purposes. This license does not include the right to sublicense, resell, or distribute the Service or its outputs.</p><h2>8. Data Protection and Privacy</h2><p>We collect and process personal information in accordance with our Privacy Policy, which is incorporated into these Terms by reference. By using the Service, you consent to the collection and use of your information as described in the Privacy Policy.</p><p>We implement commercially reasonable security measures to protect your account information. However, no method of electronic transmission or storage is 100% secure, and we cannot guarantee absolute security.</p><h2>9. Disclaimer of Warranties</h2><p>THE SERVICE IS PROVIDED &ldquo;AS IS&rdquo; AND &ldquo;AS AVAILABLE&rdquo; WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY, AND NON-INFRINGEMENT.</p><p>We do not warrant that:</p><ul><li>The Service will be uninterrupted, timely, secure, or error-free</li><li>The data, analyses, or visualizations will be accurate, complete, or current</li><li>Any defects in the Service will be corrected</li></ul><p>The data presented through the Service is derived from third-party compliance records and is provided for informational and research purposes only. It should not be relied upon as the sole basis for building code compliance decisions.</p><h2>10. Limitation of Liability</h2><p>TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL CONSOL.ORG, ITS DIRECTORS, EMPLOYEES, PARTNERS, OR AFFILIATES BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, INCLUDING WITHOUT LIMITATION LOSS OF PROFITS, DATA, USE, OR GOODWILL, ARISING OUT OF OR IN CONNECTION WITH YOUR ACCESS TO OR USE OF (OR INABILITY TO USE) THE SERVICE.</p><p>OUR TOTAL AGGREGATE LIABILITY FOR ALL CLAIMS ARISING OUT OF OR RELATING TO THESE TERMS OR THE SERVICE SHALL NOT EXCEED THE AMOUNT YOU PAID TO US IN THE TWELVE (12) MONTHS PRECEDING THE EVENT GIVING RISE TO THE CLAIM.</p><h2>11. Indemnification</h2><p>You agree to indemnify, defend, and hold harmless consol.org and its officers, directors, employees, and agents from and against any and all claims, liabilities, damages, losses, costs, and expenses (including reasonable attorneys&rsquo; fees) arising out of or related to:</p><ul><li>Your use of or access to the Service</li><li>Your violation of these Terms</li><li>Your violation of any third-party rights</li><li>Any unauthorized use of your account</li></ul><h2>12. Termination</h2><p>We may suspend or terminate your access to the Service at any time, with or without cause, and with or without notice. Upon termination:</p><ul><li>Your license to use the Service will immediately cease</li><li>You must discontinue all use of the Service</li><li>We may delete your account and associated data after a reasonable retention period</li></ul><p>Sections 6 through 14 of these Terms shall survive termination.</p><h2>13. Governing Law and Dispute Resolution</h2><p>These Terms shall be governed by and construed in accordance with the laws of the State of California, without regard to its conflict-of-law principles.</p><p>Any dispute arising out of or relating to these Terms or the Service shall first be submitted to good-faith mediation. If mediation is unsuccessful, the dispute shall be resolved by binding arbitration administered in Sacramento County, California, in accordance with the rules of the American Arbitration Association. Each party shall bear its own costs of arbitration.</p><h2>14. General Provisions</h2><p><strong>Entire Agreement.</strong> These Terms, together with the Privacy Policy, constitute the entire agreement between you and consol.org regarding the Service and supersede all prior agreements and understandings.</p><p><strong>Severability.</strong> If any provision of these Terms is found to be unenforceable, the remaining provisions shall continue in full force and effect.</p><p><strong>Waiver.</strong> Our failure to enforce any provision of these Terms shall not constitute a waiver of that provision or any other provision.</p><p><strong>Assignment.</strong> You may not assign or transfer these Terms or any rights hereunder without our prior written consent. We may assign these Terms without restriction.</p><p><strong>Force Majeure.</strong> We shall not be liable for any failure or delay in performing our obligations where such failure or delay results from circumstances beyond our reasonable control.</p><h2>15. Contact Information</h2><p>If you have any questions about these Terms, please contact us at:</p><p><strong>California Building Industry Research (consol.org)</strong><br>Email: cbir@consol.org</p></div></body></html>`;
}

function landingPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>California Building Industry Research Data Explorer</title><style>${PS} .landing{max-width:600px;text-align:center} .landing h1{font-size:32px;margin-bottom:12px} .landing .sub{font-size:16px;margin-bottom:40px} .btn-explore{display:inline-block;padding:16px 40px;background:var(--accent);color:#fff;border-radius:10px;font-size:17px;font-weight:600;text-decoration:none;transition:opacity .15s} .btn-explore:hover{opacity:.9} .landing-links{margin-top:32px;display:flex;gap:16px;justify-content:center} .landing-links a{font-size:13px;color:var(--text-sec);text-decoration:none} .landing-links a:hover{color:var(--accent)}</style></head><body><div class="card landing"><div class="logo" style="width:72px;height:72px;border-radius:18px;font-size:26px;margin-bottom:28px">CB</div><h1>California Building Industry Research Data Explorer</h1><p class="sub">California Building Industry Research<br>Residential New Construction Energy Code Data</p><a href="/explorer" class="btn-explore">Begin Exploring Data</a><div class="landing-links"><a href="/manage">Manage Subscription</a><a href="/logout" style="color:var(--danger)">Log Out</a></div></div></body></html>`;
}

const NAV_STYLES = `.nav{max-width:1200px;margin:0 auto;padding:16px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px} .nav-left{display:flex;align-items:center;gap:12px} .nav-logo{width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,#6366f1,#8b5cf6);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:14px} .nav-title{font-size:16px;font-weight:700} .nav-btn{padding:8px 16px;border-radius:8px;border:1px solid var(--border);background:var(--bg-alt);color:var(--text);font-size:13px;font-weight:500;text-decoration:none;display:inline-flex;align-items:center;gap:4px} .nav-btn:hover{border-color:var(--accent)} .nav-btn-danger{color:var(--danger)}`;

const NAV_HTML = `<div class="nav"><div class="nav-left"><div class="nav-logo">CB</div><div class="nav-title">California Building Industry Research Data Explorer</div></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><a href="/" class="nav-btn">Home</a><a href="/explorer" class="nav-btn">Explorer</a><a href="/terms" class="nav-btn">Key Terms</a><a href="/help" class="nav-btn">Help / FAQ</a><a href="/manage" class="nav-btn">Manage Subscription</a><a href="/logout" class="nav-btn nav-btn-danger">Log Out</a></div></div>`;

function helpPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Help / FAQ - California Building Industry Research Data Explorer</title><style>${PS} ${NAV_STYLES} body{display:block;padding:0} .help-wrap{max-width:760px;margin:0 auto;padding:20px 20px 40px} .help-wrap h1{font-size:24px;margin-bottom:20px;text-align:center} .help-wrap h2{font-size:16px;margin-top:28px;margin-bottom:8px;color:var(--accent)} .help-wrap h3{font-size:14px;margin-top:16px;margin-bottom:6px;color:var(--text)} .help-wrap p{font-size:14px;color:var(--text-sec);line-height:1.7;margin-bottom:12px} .help-wrap ul{margin:8px 0 14px 22px;padding:0} .help-wrap li{font-size:14px;color:var(--text-sec);line-height:1.7;margin-bottom:6px} .help-wrap strong{color:var(--text)}</style></head><body>${NAV_HTML}<div class="help-wrap">
<h1>Help / FAQ</h1>

<h2>What is the California Building Industry Research Data Explorer?</h2>
<p>The California Building Industry Research Data Explorer is a web-based platform that provides aggregated analysis and visualization of California CHEERS CF2R building energy compliance data. It covers HVAC systems, fenestration, insulation, water heating, solar PV, battery storage, and all-electric analysis for residential single family new construction.</p>

<h2>What time period does the data cover?</h2>
<p>The data spans from Q4 2024 onward, based on the signature date of compliance documents filed with a California Energy Commission approved registry.</p>

<h2>How do I use the filters?</h2>
<p>Select a data file (e.g., HVAC, Water Heating) to load its chart. The page has three filter areas:</p>
<ul>
<li><strong>Time Filter</strong> (left column) &mdash; narrow the chart by year, quarter, or month.</li>
<li><strong>Location Filter</strong> (right column) &mdash; narrow by climate zone or by specific zip codes (see below).</li>
<li><strong>Chart controls</strong> (above the chart) &mdash; choose chart type, time grouping, and how to split the data.</li>
</ul>
<p>Time and Location each have their own <strong>Apply Filter</strong> button. Changes you make won't affect the chart until you click Apply.</p>

<h2>Location Filter: Climate Zone vs. Zip Code</h2>
<p>The Location Filter has two tabs. Only one of these can be active at a time &mdash; applying one will reset the other.</p>

<h3>Climate Zone tab</h3>
<p>Click any of the 16 California climate zones on the map (or click the chips below the map) to toggle its selection. Selected zones appear in purple. Use <strong>Select all</strong> to choose every zone, or <strong>Clear</strong> to start over. Click <strong>Apply Filter</strong> to update the chart.</p>

<h3>Zip Code tab</h3>
<p>The Zip Code tab lets you focus on one or more specific California zip codes. There are two ways to select zip codes:</p>
<ul>
<li><strong>Type a zip code</strong> in the input box and click <strong>Add</strong> (or press Enter). The map will zoom to that zip code and add it to your selection.</li>
<li><strong>Click directly on the map</strong>. Each zip code is shown as a polygon. Click an unselected zip to add it; click a selected one to remove it. Hover to see the zip code in a tooltip.</li>
</ul>
<p>Zip codes are color-coded:</p>
<ul>
<li><strong>Purple</strong> &mdash; currently selected.</li>
<li><strong>Light gray</strong> &mdash; available (has data for this dataset). Clickable.</li>
<li><strong>Faint gray</strong> &mdash; no data for this dataset. Not selectable, but you can still zoom to it via the input box.</li>
</ul>
<p>Use <strong>Reset view</strong> to zoom the map back to all of California. The selected zips appear as removable chips below the map. Click <strong>Apply Filter</strong> to update the chart.</p>

<p>Switching between tabs and applying a different filter will replace the previous one. For example, if you have climate zones selected and then apply a zip code filter, the climate zones reset to "all".</p>

<h2>Saving and loading presets</h2>
<p>If you regularly come back to the same combination of filters &mdash; for example, "all of Southern California in 2025, split by heat pump type" &mdash; you can save it as a preset.</p>
<p>The Presets bar appears above the chart. To save:</p>
<ul>
<li>Configure the dataset, location filter, time filter, chart type, time grouping, and split-by exactly how you want them.</li>
<li>Click <strong>Save current</strong>, give it a name (up to 60 characters), and click OK.</li>
<li>The preset appears in the dropdown.</li>
</ul>
<p>To load a saved preset, choose its name from the <strong>Load saved preset</strong> dropdown. The whole chart configuration is restored instantly &mdash; including which location tab was active, the chart type, and any split-by choice.</p>
<p>To rename or delete presets, click <strong>Manage</strong>. Presets are saved per dataset, so HVAC presets and Insulation presets are kept separately.</p>
<p>Presets are stored on the server tied to your account, so they're available on any device you log in from.</p>

<h2>What does "Split By" do?</h2>
<p>The Split By dropdown breaks the chart into multiple series by a secondary attribute. For example, splitting HVAC data by "Heating Unit Type" shows separate bars for heat pumps, gas furnaces, and other electric systems within each time period.</p>

<h2>How do I download a chart?</h2>
<p>Click the download button (arrow icon) to the right of the chart controls. This saves the current chart as a PNG image file.</p>

<h2>What are the chart types?</h2>
<p>Bar charts show counts or distributions across categories. Line charts show trends over time. Pie charts show proportional breakdowns for a single time period.</p>

<h2>Why do some climate zones or zip codes have no data?</h2>
<p>Not all climate zones or zip codes have residential new construction activity in every quarter. If a region shows no data for a selected time period, it means no compliance documents were filed there during that period.</p>

<h2>What does "Full Timespan" mean?</h2>
<p>Full Timespan aggregates all data across the selected time period into a single group, without breaking it down by quarter or month. This is useful for seeing overall distributions.</p>

<h2>Contact</h2>
<p>For questions or support, contact <strong>cbir@consol.org</strong></p>

</div></body></html>`;
}

function termsPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Key Terms - California Building Industry Research Data Explorer</title><style>${PS} ${NAV_STYLES} body{display:block;padding:0} .terms-wrap{max-width:700px;margin:0 auto;padding:20px 20px 40px} .terms-wrap h1{font-size:24px;margin-bottom:8px;text-align:center} .terms-wrap .intro{font-size:13px;color:var(--text-sec);text-align:center;margin-bottom:24px} .terms-wrap dl{margin:0} .terms-wrap dt{font-size:15px;font-weight:600;margin-top:16px;padding-top:16px;border-top:1px solid var(--border)} .terms-wrap dt:first-of-type{border-top:none;padding-top:0;margin-top:0} .terms-wrap dd{font-size:14px;color:var(--text-sec);line-height:1.7;margin:4px 0 0 0}</style></head><body>${NAV_HTML}<div class="terms-wrap"><h1>Key Terms</h1><p class="intro">Definitions of acronyms and technical terms used in the Data Explorer.</p><dl><dt>AFUE — Annual Fuel Utilization Efficiency</dt><dd>A measure of how efficiently a gas furnace converts fuel to heat over the course of a year. Expressed as a percentage; higher values indicate greater efficiency. For example, a 95 AFUE furnace converts 95% of its fuel into usable heat.</dd><dt>Blower Door Test</dt><dd>A diagnostic test used to measure the airtightness of a building envelope. A calibrated fan is mounted in an exterior doorway and depressurizes the home to 50 Pascals, while instruments measure the resulting airflow in cubic feet per minute (CFM50). A lower CFM50 reading indicates a tighter home with less air leakage.</dd><dt>CFA — Conditioned Floor Area</dt><dd>The total floor area in square feet of a home that is heated or cooled by the HVAC system. Does not include unconditioned spaces such as garages or unheated storage areas.</dd><dt>CFM50 — Cubic Feet per Minute at 50 Pascals</dt><dd>A measurement of air leakage in a home, obtained through a blower door test. The test pressurizes the home to 50 Pascals and measures how much air escapes. Lower values indicate a tighter, more energy-efficient building envelope.</dd><dt>CF2R — Compliance Form 2R</dt><dd>California Title 24 compliance documentation forms used for residential buildings. Each form type covers a specific building system (e.g., HVAC, water heating, envelope).</dd><dt>CHEERS — California Home Energy Efficiency Rating Services</dt><dd>A California Energy Commission approved registry that houses building energy compliance documents for new residential construction.</dd><dt>DHW — Domestic Hot Water</dt><dd>The hot water system used in a home for bathing, cooking, cleaning, and other household purposes. In the context of this tool, DHW refers to the water heating system type and fuel source.</dd><dt>HSPF2 — Heating Seasonal Performance Factor 2</dt><dd>A measure of the heating efficiency of a heat pump over an entire heating season. Higher values indicate greater efficiency. HSPF2 is the updated metric under the 2023 federal testing standard; older HSPF values are converted to HSPF2 by multiplying by 0.85.</dd><dt>HVAC — Heating, Ventilation, and Air Conditioning</dt><dd>The mechanical systems responsible for heating, cooling, and ventilating a home. In this tool, HVAC data includes system type (heat pump, gas furnace, electric resistance), heating efficiency (AFUE, HSPF2), and cooling efficiency (SEER2).</dd><dt>kW — Kilowatt</dt><dd>A unit of electrical power equal to 1,000 watts. Used in this tool to describe the rated output capacity of solar photovoltaic (PV) arrays.</dd><dt>kWh — Kilowatt-hour</dt><dd>A unit of energy equal to one kilowatt of power sustained for one hour. Used in this tool to describe the storage capacity of battery systems.</dd><dt>PV — Photovoltaic</dt><dd>A technology that converts sunlight directly into electricity using semiconductor materials. Solar PV arrays are the solar panel systems installed on residential rooftops.</dd><dt>R-Value</dt><dd>A measure of thermal resistance used to rate insulation effectiveness. Higher R-values indicate better insulating performance. Used for ceiling, wall, and slab insulation in this tool.</dd><dt>SEER2 — Seasonal Energy Efficiency Ratio 2</dt><dd>A measure of the cooling efficiency of an air conditioner or heat pump over an entire cooling season. Higher values indicate greater efficiency. SEER2 is the updated metric under the 2023 federal testing standard; older SEER values are converted to SEER2 by multiplying by 0.95.</dd><dt>SHGC — Solar Heat Gain Coefficient</dt><dd>A measure of how much solar radiation passes through a window or sliding glass door. Expressed as a value between 0 and 1; lower values mean less solar heat enters the home. In hot climates, lower SHGC values are preferred to reduce cooling loads.</dd><dt>U-Factor</dt><dd>A measure of how well a window or sliding glass door insulates. Expressed in BTU/(hr·ft²·°F); lower values indicate better insulating performance. U-Factor measures total heat transfer including conduction, convection, and radiation through the glazing assembly.</dd><dt>UEF — Uniform Energy Factor</dt><dd>A measure of water heater energy efficiency that accounts for standby losses, cycling losses, and recovery efficiency. Higher values indicate greater efficiency. UEF replaced the older Energy Factor (EF) metric.</dd></dl></div></body></html>`;
}

// ── Start ───────────────────────────────────────────────────

(async () => {
  await downloadDatabase();
  initDatabase();
  loadGeoLookups();
  app.listen(PORT,"0.0.0.0",()=>{
    console.log(`\nCalifornia Building Industry Research Data Explorer running at ${APP_URL}`);
    console.log(`Database: ${DB_PATH}`);
    VISIBLE_TABLES.forEach(t=>{try{const c=db.prepare(`SELECT COUNT(*) as c FROM "${t}"`).get().c;console.log(`  ${TABLE_DISPLAY_NAMES[t]||t}: ${c.toLocaleString()} rows`);}catch(e){console.log(`  ${t}: not found`);}});
    console.log(`${Object.keys(loadUsers()).length} registered users\n`);
    if(!PRICE_ID||PRICE_ID.includes("xxxx"))console.log("STRIPE_PRICE_ID not set.\n");
  });
})();
