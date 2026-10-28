// ============================================================================
//  California Building Industry Research Data Explorer — server.js
// ============================================================================
//
// WHAT THIS FILE DOES (high-level)
// --------------------------------
// This is a Node.js / Express web server that powers the data explorer. It
// has three primary jobs:
//
//   1. Serve the static front-end (index.html, app.html, *.geojson, etc.)
//      from the /public folder.
//
//   2. Expose JSON APIs the front-end calls to fetch data:
//        GET  /api/files          — list the available data tables
//        GET  /api/meta/:table    — describe a table (years, climate zones,
//                                   available filters, available counties /
//                                   cities, etc.)
//        POST /api/query          — run an aggregated query against the
//                                   underlying SQLite database with the
//                                   filters the user has selected
//        GET/POST/PUT/DELETE
//             /api/presets/...    — store and retrieve per-user saved
//                                   filter configurations
//        POST /api/cities/zips    — given a list of cities, return the zip
//                                   codes they imply (used by the City tab's
//                                   "copy zips" workflow)
//
//   3. Handle authentication and billing:
//        - Email/password registration with email verification
//        - Stripe Checkout for paid subscriptions
//        - Stripe Customer Portal for self-service plan changes
//        - Stripe webhook endpoint to react to subscription changes
//        - JWT cookies for stateless session management
//
// HOW DATA FLOWS (end-to-end)
// ---------------------------
// (a) On the user's machine, the front-end (public/app.html) renders the
//     UI and tracks the user's filter choices in JavaScript variables.
//
// (b) When the user clicks "Apply Filter", the browser POSTs to /api/query
//     with the chosen table name, filter object, split-by column, and time
//     grouping. (The browser also includes the JWT session cookie.)
//
// (c) This server validates the request (auth, tier, table whitelist),
//     translates the filter object into a SQL query against the SQLite
//     database (cheers_data.db), runs the query, and returns aggregated
//     COUNTS — never raw rows. This protects the underlying intellectual
//     property of the dataset and keeps responses small.
//
// (d) The browser receives the counts and renders them as a Chart.js chart.
//
// IMPORTANT DESIGN PRINCIPLES
// ---------------------------
//   * Server-side aggregation is non-negotiable. Raw rows MUST NEVER reach
//     the browser. Every query in this file produces grouped counts.
//
//   * Column whitelisting prevents SQL injection. The `splitBy` parameter
//     could be used as a SQL fragment, so it's checked against
//     SPLIT_BY_WHITELIST before being interpolated into a query. All user
//     values (zip codes, climate zones, etc.) are passed as parameters to
//     prepared statements, never concatenated into SQL.
//
//   * The SQLite database itself is downloaded from Dropbox at startup if
//     it's not already on disk. This means the server can boot on a fresh
//     container without bundling a 100+ MB file in the git repo.
//
//   * Filters are applied via mutually exclusive "tabs" on the front end.
//     A user can filter by Climate Zone OR County OR City OR Zip — but
//     not multiple at once. The server happily accepts whatever filter
//     object is sent; the front-end is what enforces exclusivity.
//
// EXTERNAL DEPENDENCIES
// ---------------------
//   * SQLite database (cheers_data.db) — provides all building compliance
//     data, downloaded from Dropbox if missing
//   * Stripe — handles subscription payments & the customer portal
//   * Resend — sends transactional emails (verification, password reset)
//   * Two JSON lookup files in /geo:
//       - zip-to-county.json — { "95814": "Sacramento County" }
//       - zip-to-city.json   — { "95814": ["Sacramento"] } (multiple
//         cities possible since cities can intersect zip boundaries)
//   * Two GeoJSON files in /public:
//       - ca-counties.geojson, ca-cities.geojson — for the front-end maps
//
// ============================================================================

// --- Module imports ---------------------------------------------------------
//  express        — HTTP server framework
//  cookieParser   — parses the JWT session cookie out of incoming requests
//  jsonwebtoken   — issues + verifies the session JWTs we put in cookies
//  crypto         — used for password hashing and token generation
//  better-sqlite3 — synchronous SQLite driver; faster and simpler than the
//                   async sqlite3 driver for this read-heavy workload
//  express-rate-limit — caps requests per IP to mitigate abuse

const express = require("express");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");

// Load environment variables from a local .env file if one exists.
// On Railway (production / staging) env vars come from the Railway dashboard
// instead, so the .env file isn't required there — hence the try/catch.

try {
  const env = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  env.split("\n").forEach((line) => {
    const [key, ...val] = line.split("=");
    if (key && !key.startsWith("#") && key.trim()) process.env[key.trim()] = val.join("=").trim();
  });
} catch (e) { console.warn("No .env file found."); }

// ----------------------------------------------------------------------------
//  Fontconfig setup for SVG rasterization
// ----------------------------------------------------------------------------
//
// When sharp rasterizes SVGs that contain text, the underlying renderer
// (librsvg via Pango) needs fontconfig to find usable fonts. Railway's
// container has no fontconfig config and no fonts in standard locations,
// so any text in our SVGs would render as tofu boxes (□).
//
// Fix: bundle a font file at assets/fonts/ in the repo, then write a
// minimal fontconfig file at startup that tells fontconfig to look there.
// The FONTCONFIG_FILE env var points fontconfig at our config; it picks
// up the bundled font and serves it to Pango when rendering SVG text.
(() => {
  try {
    const fontDir = path.join(__dirname, "assets", "fonts");
    if (!fs.existsSync(fontDir)) {
      console.warn(`Font directory not found at ${fontDir} — SVG text rasterization may produce tofu boxes`);
      return;
    }
    const fcDir = path.join(__dirname, "data", "fontconfig");
    if (!fs.existsSync(fcDir)) fs.mkdirSync(fcDir, { recursive: true });
    const fcConfigPath = path.join(fcDir, "fonts.conf");
    // Minimal fontconfig: bind <dir> to our bundled fonts, plus an alias
    // mapping common sans-serif names to "DejaVu Sans" so SVGs that ask
    // for Arial / Helvetica / sans-serif still find a usable font.
    const fcConfig = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${fontDir}</dir>
  <cachedir>${fcDir}/cache</cachedir>
  <alias><family>sans-serif</family><prefer><family>DejaVu Sans</family></prefer></alias>
  <alias><family>Arial</family><prefer><family>DejaVu Sans</family></prefer></alias>
  <alias><family>Helvetica</family><prefer><family>DejaVu Sans</family></prefer></alias>
  <alias><family>Liberation Sans</family><prefer><family>DejaVu Sans</family></prefer></alias>
</fontconfig>`;
    fs.writeFileSync(fcConfigPath, fcConfig);
    process.env.FONTCONFIG_FILE = fcConfigPath;
    process.env.FONTCONFIG_PATH = fcDir;
    console.log(`Fontconfig configured: FONTCONFIG_FILE=${fcConfigPath}, font dir=${fontDir}`);
  } catch (e) {
    console.warn("Failed to set up fontconfig:", e.message);
  }
})();

// ----------------------------------------------------------------------------
//  Service initialization
// ----------------------------------------------------------------------------

// Stripe SDK, scoped to this server's secret key. The key determines whether
// we're running in Stripe "test mode" or "live mode". Test keys start with
// sk_test_, live keys start with sk_live_. NEVER mix modes.
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const app = express();
// Railway sits behind a load balancer that forwards the original client IP
// in the X-Forwarded-For header. Trust the first proxy so express-rate-limit
// can rate-limit on the real client IP rather than the load balancer's.
app.set("trust proxy", 1);

const PORT = parseInt(process.env.PORT, 10) || 3000;

// ----------------------------------------------------------------------------
//  Required configuration constants
// ----------------------------------------------------------------------------

// JWT_SECRET is used to sign session cookies. If it ever leaks, an attacker
// could forge sessions for any user. We force the operator to set a strong
// random value at startup; the server refuses to start without it.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === "change-me-please" || JWT_SECRET.length < 20) {
  console.error("\nJWT_SECRET must be set to a random string of at least 20 characters.");
  console.error('Generate: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

// APP_URL is the externally-visible URL of the server. Used to build links
// in emails and to construct Stripe Checkout's success/cancel redirect URLs.
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

// Stripe price IDs identify which subscription plan to charge for. There is
// only one paid tier currently ("Pro") but the env var name is _PRO so we
// can later introduce a "free / restricted" tier without renaming things.
// Stripe price IDs. The application supports two paid plans (Quarterly and
// Annual). If the new per-plan vars aren't set yet, falls back to the legacy
// single price ID for backward compatibility during the migration.
const PRICE_ID = process.env.STRIPE_PRICE_ID;                          // legacy single-tier
const PRICE_ID_PRO = process.env.STRIPE_PRICE_ID_PRO;                  // legacy single-tier alias
const PRICE_ID_QUARTERLY = process.env.STRIPE_PRICE_QUARTERLY;         // new: quarterly plan
const PRICE_ID_ANNUAL = process.env.STRIPE_PRICE_ANNUAL;               // new: annual plan
// PLAN_CATALOG defines what's shown in the picker. Each entry maps a plan
// key (used in URLs and form values) to display info and the env-resolved
// Stripe price ID. Adding a new plan = adding an entry here and creating
// the corresponding Stripe product/price.
const PLAN_CATALOG = {
  quarterly: {
    label: "Quarterly",
    price: 750,
    period: "quarter",
    priceId: () => PRICE_ID_QUARTERLY || PRICE_ID_PRO || PRICE_ID,
    savings: null,
  },
  annual: {
    label: "Annual",
    price: 2750,
    period: "year",
    priceId: () => PRICE_ID_ANNUAL || PRICE_ID_PRO || PRICE_ID,
    savings: "Save $250",
  },
};
const DEFAULT_PLAN = "annual";

// Bumping TOS_VERSION forces the user to re-accept the Terms of Service the
// next time they log in. Stored on each user record as `tosVersion`.
const TOS_VERSION = "2026-06-09";

// Registration is open to any email address. The two constants below are
// retained for backward compatibility — when both are empty arrays, the
// allowlist check is effectively disabled (any non-empty email passes).
// To re-enable a closed beta later, add domains/addresses back to these.
const ALLOWED_EMAIL_DOMAINS = [];
const ALLOWED_EMAIL_ADDRESSES = [];

// Resend is the third-party email service that delivers verification and
// password-reset emails. EMAIL_FROM must be a verified sender domain in
// the Resend dashboard.
// Email provider configuration. The app supports either SendGrid or Resend.
// SendGrid takes precedence if its key is set — useful when migrating
// providers without removing the old env var. EMAIL_FROM must use an
// address/domain that's verified with whichever provider is active.
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY;
const EMAIL_FROM = process.env.EMAIL_FROM || "California Building Industry Research Data Explorer <noreply@consol.org>";

// ----------------------------------------------------------------------------
//  Database schema constants
// ----------------------------------------------------------------------------

// All compliance documents have a `signature_date` column (the date the
// document was signed by the contractor / verifier). This column is used
// for time filtering and time-grouping.
const DATE_COL = "signature_date";

// All tables also have a `climate_zone` column (California Energy Commission
// climate zones, 1-16, plus a few sub-zones).
const CLIMATE_COL = "climate_zone";

// Used to convert a numeric month (0-11) into a short string for chart axes.
const MN = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

// ----------------------------------------------------------------------------
//  Table-level metadata
// ----------------------------------------------------------------------------
//
// The data explorer presents a list of "data files" to the user. Each one
// corresponds to a specific SQLite table (e.g. the user picks "HVAC" and
// the server queries the `hvac` table). The constants below define what
// the user sees, in what order, and how each table is described.
//
// IMPORTANT: All three of these constants must agree on which tables are
// considered visible. VISIBLE_TABLES is the source of truth; the others
// just provide labels and descriptions for those tables.
// ----------------------------------------------------------------------------

// Maps internal table name → user-facing label shown in the file selector.
const TABLE_DISPLAY_NAMES = {
  hvac: "HVAC",
  fenestration: "Fenestration",
  blower_door: "Blower Door Test",
  insulation: "Insulation",
  water_heating_combined: "Water Heating",
  solar_pv: "Solar",
  battery: "Battery",
  all_electric: "Water Heating & HVAC",
};

// Y-axis label per table. Describes what each row of the table represents,
// so the chart reader knows what's being counted (homes vs. systems vs. installations).
const TABLE_Y_AXIS_LABELS = {
  hvac: "Number of HVAC systems",
  fenestration: "Number of homes",
  blower_door: "Number of homes",
  insulation: "Number of homes",
  water_heating_combined: "Number of water heaters",
  solar_pv: "Number of solar installations",
  battery: "Number of battery installations",
  all_electric: "Number of homes",
};

const TABLE_DESCRIPTIONS = {
  hvac: "The HVAC data shows the count of gas, heat pump and other electric (resistance) HVAC systems. Data regarding efficiency distributions (AFUE, HSPF2, SEER2), heating/cooling unit types, and cooling capacity is available.",
  fenestration: "Windows and sliding glass doors are all stored as windows in the compliance data. Data includes window counts, total area, U-Factor and SHGC distributions across climate zones.",
  blower_door: "The blower door test indicates how much air leakage occurs in a home. CFM50 represents the cubic feet per minute of air movement at 50 Pascals of pressure. Holding home size equal, a higher CFM50 value indicates that a home is less tightly sealed than a home with a lower value.",
  insulation: "Insulation data covers ceiling, wall, and slab insulation. Wall framing and insulation type counts are based on one row per home, showing the highest R-value wall assembly reported for that home. Homes with multiple wall assembly types are represented only by their best-insulated assembly.",
  water_heating_combined: "Water heaters are divided into 4 top level categories (heat pump, natural gas, other electric, and propane). The \"other electric\" category represents non-heat pump electric water heating solutions, such as electric resistance.",
  solar_pv: "Solar photovoltaic (PV) array data with system output in kW. Each size band in the distribution represents a 1 kW range.",
  battery: "Battery storage system data is shown with capacity in kWh. Note that battery storage systems have much lower market penetration than the products in other datasets. Some climate zones have minimal levels of data and many cities and zip codes will not have any data.",
  all_electric: "This section features counts of homes in which both the HVAC and water heating systems were installed. Mixed fuel homes have one major appliance (HVAC or water heating) fueled by gas and one powered by electricity.",
};

// VISIBLE_TABLES is the source of truth for which tables the user is allowed
// to see and query. Any table not in this list is invisible to the front-end
// even if it exists in the database. Order also controls display order in
// the file selector buttons.
const VISIBLE_TABLES = ["hvac","fenestration","blower_door","insulation","water_heating_combined","solar_pv","battery","all_electric"];

// ----------------------------------------------------------------------------
//  Split-By configuration (CRITICAL FOR SECURITY)
// ----------------------------------------------------------------------------
//
// "Split By" is the dropdown in the front-end that lets users pick a
// secondary attribute to break the chart into separate series. For example,
// in the HVAC table, splitting by "heating_unit_type" produces separate bars
// for heat pumps, gas furnaces, and electric resistance.
//
// SECURITY: The user's selected splitBy value is interpolated DIRECTLY into
// the SQL query (because column names cannot be parameterized). This makes
// it a SQL injection vector unless we strictly validate it. The whitelist
// below is the validation: a column name only reaches the SQL builder if
// it appears in this list for the requested table.
//
// Adding a new split-by option requires adding the column name here AND
// (typically) configuring how it should be displayed (COLUMN_DISPLAY_NAMES),
// optionally a value normalization rule (COLUMN_PATTERN_OVERRIDES or
// COLUMN_VALUE_OVERRIDES), and possibly a binning rule (BIN_OVERRIDES) if
// the column is numeric.
//
// Items prefixed with an underscore (e.g. _afue_distribution) aren't real
// columns — they're virtual options that map to a special-case query in
// EFFICIENCY_DISTRIBUTIONS below.
// ----------------------------------------------------------------------------
const SPLIT_BY_WHITELIST = {
  hvac: ["heating_unit_type","cooling_unit_type","nominal_cooling_capacity__tons","nominal_cooling_capacity__tons_detail","_afue_distribution","_hspf2_distribution","_seer2_distribution"],
  fenestration: ["window_count","total_window_area__sq_ft","avg_u_factor","avg_u_factor_detail","avg_shgc","avg_shgc_detail"],
  blower_door: ["cfm50_corrected"],
  insulation: ["ceiling_insulation_type","ceiling_framing","ceiling_max_r_value","wall_insulation_type","wall_framing","wall_max_r_value","slab_insulation_type","slab_max_r_value"],
  water_heating_combined: ["wh_type_detail","wh_category"],
  solar_pv: ["pv_system_output_kw__installed","pv_system_output_kw__installed_detail"],
  battery: ["battery_capacity_kwh__installed"],
  all_electric: ["all_electric"],
};

// Maps internal column name → user-facing label shown in the Split By
// dropdown and in the chart legend. When a column doesn't have an entry
// here, the raw column name is used as a fallback (rarely pretty).
const COLUMN_DISPLAY_NAMES = {
  heating_unit_type: "Heating Unit Type",
  cooling_unit_type: "Cooling Unit Type",
  nominal_cooling_capacity__tons: "Nominal Cooling Capacity (Tons)",
  nominal_cooling_capacity__tons_detail: "Nominal Cooling Capacity (Detail < 1.5 Tons)",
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
  all_electric: "Water Heating & HVAC",
};

// COLUMN_VALUE_OVERRIDES collapses messy raw values into a clean display set.
// The raw column has many distinct values (e.g. "FiberglassBlown",
// "FiberglassBatts", etc.) and we want to bucket them all into a single
// "Fiberglass" series. Values not matching any whitelist entry get bucketed
// as "Other".
const COLUMN_VALUE_OVERRIDES = {
  ceiling_insulation_type: ["SprayFoam","Fiberglass","Cellulose"],
  ceiling_framing: ["2x6 24InchOC","2x6 16InchOC","2x4 16InchOC","2x4 24InchOC","2x10 16InchOC","2x12 16InchOC"],
  wall_insulation_type: ["SprayFoam","Cellulose","Fiberglass"],
  wall_framing: ["2x6 16InchOC","2x4 16InchOC","2x6 24InchOC"],
};

// COLUMN_PATTERN_OVERRIDES is similar to VALUE_OVERRIDES but uses regex
// patterns instead of exact matches. Useful when the raw values follow a
// naming convention rather than being a fixed set. Values that don't match
// any pattern get NULL'd out (filtered from results entirely) — this is
// how we hide HVAC types we haven't categorized yet.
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

// Columns that should exclude rows where the value is empty/NULL. Without
// this, every chart would show a big "(empty)" series. Useful for fields
// that aren't always populated (e.g. slab_insulation_type — slab data is
// only present in homes that actually have a slab).
const EXCLUDE_EMPTY_COLS = ["slab_insulation_type","slab_max_r_value","wh_category","heating_unit_type","wh_type_detail"];

// Columns where rows with a literal 0 value should be excluded from the
// split-by. Different from EXCLUDE_EMPTY_COLS (which filters NULL/empty
// strings): these columns may have valid 0 values in the database (e.g.
// heating-only HVAC systems where cooling capacity is 0) but those rows
// don't represent actual cooling-system records and would distort the
// distribution.
const EXCLUDE_ZERO_COLS = ["nominal_cooling_capacity__tons"];

// COLUMN_ALIASES maps "_detail" virtual columns back to the real column.
// The detail columns let users see a finer breakdown of the same data
// (e.g. avg_u_factor shows broad bins, avg_u_factor_detail shows fine bins
// within the most common range). Both pull from the same underlying SQL
// column; the alias resolves the virtual name back to the real one.
const COLUMN_ALIASES = {
  avg_shgc_detail: "avg_shgc",
  avg_u_factor_detail: "avg_u_factor",
  pv_system_output_kw__installed_detail: "pv_system_output_kw__installed",
  nominal_cooling_capacity__tons_detail: "nominal_cooling_capacity__tons",
};

// ----------------------------------------------------------------------------
//  Numeric column binning rules
// ----------------------------------------------------------------------------
//
// For numeric columns (R-values, SHGC, kWh capacities, etc.), we don't want
// the raw value as a series key — that would produce one series per unique
// value, making the chart unreadable. Instead, we bin values into ranges.
//
// Each entry below defines explicit bin boundaries for one numeric column.
// If a column doesn't appear here, the binning logic in detectNumericAndBin()
// auto-generates bins using IQR-based outlier detection.
//
// `outlierMax` is the upper bound — anything above it gets bucketed into
// the final "X+" bin so the chart doesn't have a long sparse tail.
// ----------------------------------------------------------------------------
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
  ], outlierMax:999999, excludeBelow: true },
  battery_capacity_kwh__installed: { type:"custom", bins:[
    {label:"0-2",min:0,max:2},{label:"2-4",min:2,max:4},{label:"4-6",min:4,max:6},{label:"6-8",min:6,max:8},
    {label:"8-10",min:8,max:10},{label:"10-12",min:10,max:12},{label:"12-14",min:12,max:14},{label:"14-16",min:14,max:16},
    {label:"16+",min:16,max:999999}
  ], outlierMax:999999 },
  // Residential AC sizing is almost always 1.5 to 5 tons. Bin in 0.5-ton
  // increments through that band; lump anything 5+ together (light commercial
  // / oversized). The first bin starts at 0.0001 so heating-only systems
  // (capacity = 0) fall outside all bins and are excluded from the chart
  // entirely rather than skewing the cooling-system distribution.
  nominal_cooling_capacity__tons: { type:"custom", bins:[
    {label:"< 1.5",min:0.0001,max:1.5},
    {label:"1.5-2",min:1.5,max:2},{label:"2-2.5",min:2,max:2.5},{label:"2.5-3",min:2.5,max:3},
    {label:"3-3.5",min:3,max:3.5},{label:"3.5-4",min:3.5,max:4},{label:"4-4.5",min:4,max:4.5},
    {label:"4.5-5",min:4.5,max:5},
    {label:"5+",min:5,max:99999}
  ], outlierMax:99999 },
  // Detail variant: same data, but the "< 1.5" catch-all is split into three
  // 0.5-ton buckets so users can see the distribution of small systems.
  // Aliased back to the real column via COLUMN_ALIASES.
  nominal_cooling_capacity__tons_detail: { type:"custom", bins:[
    {label:"< 0.5",min:0.0001,max:0.5},
    {label:"0.5-1",min:0.5,max:1},
    {label:"1-1.5",min:1,max:1.5},
    {label:"1.5-2",min:1.5,max:2},{label:"2-2.5",min:2,max:2.5},{label:"2.5-3",min:2.5,max:3},
    {label:"3-3.5",min:3,max:3.5},{label:"3.5-4",min:3.5,max:4},{label:"4-4.5",min:4,max:4.5},
    {label:"4.5-5",min:4.5,max:5},
    {label:"5+",min:5,max:99999}
  ], outlierMax:99999 },
};

// ----------------------------------------------------------------------------
//  Efficiency-distribution virtual columns
// ----------------------------------------------------------------------------
//
// HVAC equipment efficiency is reported in different units depending on
// equipment type (AFUE for gas furnaces, HSPF/HSPF2 for heat pumps,
// SEER/SEER2 for air conditioners). Users want to see, for example, "what's
// the SEER2 distribution of newly installed AC units?"
//
// We can't just split by `cooling_efficiency_value` directly because that
// would mix SEER and SEER2 values (the units are different) and would mix
// in efficiency values from non-cooling equipment.
//
// Instead, the front-end exposes virtual options like "_seer2_distribution"
// in the Split By dropdown. When the user picks one, the buildQuery()
// function looks up its definition here and:
//
//   1. Filters rows to only those with the right efficiency_type
//      (e.g., where cooling_efficiency_type = 'SEER' or 'SEER2')
//   2. Computes the value with valueExpr (which handles unit conversion;
//      SEER × 0.95 ≈ SEER2 so they can be plotted on a common axis)
//   3. Bins the result into the customBins ranges
//
// The result is a chart with one efficiency-bin series per time period,
// computed entirely server-side.
// ----------------------------------------------------------------------------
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

// ============================================================================
//  Database lifecycle
// ============================================================================
//
// The SQLite database file is too large to bundle in git (~100MB+) so it
// gets downloaded from a Dropbox link on container boot. After download,
// the server opens it read-only — we never write to the database from the
// server; updates happen by re-extracting the database locally and bumping
// the DB_VERSION env var to force a re-download.
//
// On the first boot (or after a version bump), boot will be slow as the
// database downloads. Subsequent reboots reuse the on-disk file.
// ============================================================================

const DB_PATH = path.join(__dirname, "data", "cheers_data.db");
// We track which version of the database we've already downloaded by
// writing the DB_VERSION value to a small marker file. Compare to the
// current DB_VERSION env var to decide if we need to re-download.
const DB_VERSION_FILE = path.join(__dirname, "data", ".db_version");
const DB_DOWNLOAD_URL = "https://www.dropbox.com/scl/fi/lzbcqid08g22uu6tvt199/cheers_data.db?rlkey=r1gxb5eumds6x6na03e9zv9wc&dl=1";

// `db` is the better-sqlite3 connection object. Once initialized in
// initDatabase(), every SQL operation in this file goes through it.
let db;

// Downloads the SQLite file from Dropbox if (a) we don't have one yet,
// (b) the existing one is suspiciously small (< 1KB suggests a failed
// previous download), or (c) DB_VERSION has changed since last download.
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

// Opens the SQLite database and ensures any required SQL views exist.
//
// Two passes:
//
//   1. Briefly open with read-write so we can create/refresh the
//      `water_heating_combined` view. This view UNIONs together the two
//      separate water heating tables (`water_heating_design` from PLB02 forms
//      and `water_heating_hers` from PLB22 forms) into a single coherent
//      stream with normalized fuel-type buckets. The front-end queries this
//      view as if it were a regular table.
//
//      On Railway, the database file lives on a read-only mount (downloaded
//      to disk after volume mount). The read-write attempt fails with
//      "attempt to write a readonly database", which we silently ignore —
//      the view should already be present from a prior local run that
//      created it before the file was uploaded to Dropbox.
//
//   2. Re-open read-only for actual queries. Read-only mode is faster
//      (no write locks) and prevents the server from accidentally
//      modifying production data.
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

// ============================================================================
//  Geographic lookups
// ============================================================================
//
// To support filtering by county or city, we map each zip code to its
// county and city/cities at boot time. The lookup files live in /geo:
//
//   zip-to-county.json — { "95814": "Sacramento County" }
//                        Centroid-based, 1:1 (each zip is fully inside one
//                        county).
//
//   zip-to-city.json   — { "95814": ["Sacramento"] }
//                        Intersection-based, 1:N (a zip may straddle multiple
//                        city boundaries — e.g. a zip touching both Sacramento
//                        and West Sacramento appears in both arrays).
//
// We also build reverse indexes (countyToZips, cityToZips) so that filtering
// by "Sacramento County" can be efficiently translated to a list of zip
// codes for a SQL `WHERE zip IN (...)` clause.
//
// IMPORTANT: City filtering can DOUBLE-COUNT records when a zip straddles
// multiple selected cities. The front-end has a "Copy zips" workflow that
// gives users a way to switch to the Zip tab for de-duplicated counts.
// See /api/cities/zips for the supporting endpoint.
// ============================================================================

let zipToCounty = {};   // zip -> county name
let zipToCity = {};     // zip -> array of city names
let countyToZips = {};  // county name -> array of zip codes
let cityToZips = {};    // city name -> array of zip codes (reverse of zipToCity)

// ============================================================================
//  Activity events database
// ============================================================================
//
// We keep a small SQLite database (events.db) to record significant user
// actions. Used to answer questions like:
//   - How many users are active each week?
//   - Which data files / tabs are most popular?
//   - Where do users get stuck (queries returning 0 rows, error rates)?
//   - What happens before someone cancels?
//
// The events table has a flat schema. Event-specific data is stuffed into
// the JSON `payload` column, which keeps the schema simple while letting
// each event type carry whatever context is useful.
//
// Writes are designed to never break the user-facing request — every call
// to logEvent() is wrapped in try/catch, and a logging failure never
// propagates to the caller.
// ============================================================================

const EVENTS_DB_PATH = path.join(__dirname, "data", "events.db");
let eventsDb = null;

function initEventsDatabase() {
  try {
    eventsDb = new Database(EVENTS_DB_PATH);
    eventsDb.pragma("journal_mode = WAL");
    eventsDb.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,                -- ISO timestamp
      email TEXT,                      -- user email if known
      tier TEXT,                       -- pro / pro_test
      event TEXT NOT NULL,             -- event name (e.g. 'auth.login', 'query.run')
      payload TEXT,                    -- JSON-encoded extra context
      duration_ms INTEGER,             -- for events that have a duration
      success INTEGER,                 -- 0/1 boolean for events that can fail
      ip TEXT,                         -- request IP (best-effort)
      user_agent TEXT                  -- user-agent header
    )`);
    // Index on ts for time-range queries (the admin page filters by date)
    eventsDb.exec(`CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)`);
    eventsDb.exec(`CREATE INDEX IF NOT EXISTS idx_events_email ON events(email)`);
    eventsDb.exec(`CREATE INDEX IF NOT EXISTS idx_events_event ON events(event)`);
    console.log("Events database connected:", EVENTS_DB_PATH);
  } catch (e) {
    console.error("Failed to init events database:", e.message);
    eventsDb = null;
  }
}

// logEvent(req, eventName, payloadObj, opts)
// - req: Express request (used to extract user info, IP, user-agent)
// - eventName: short string like 'auth.login' or 'query.run'
// - payloadObj: arbitrary JSON-serializable object with event-specific context
// - opts.durationMs / opts.success: optional, for events with duration or
//   pass/fail outcome
//
// Never throws — logging must not break the user-facing flow.
function logEvent(req, eventName, payloadObj, opts) {
  if (!eventsDb) return;
  try {
    const o = opts || {};
    const email = (req && req.user && req.user.email) || null;
    const tier = (req && req.user && req.user.tier) || null;
    const ip = req ? (req.ip || (req.connection && req.connection.remoteAddress) || null) : null;
    const ua = req && req.headers ? (req.headers["user-agent"] || null) : null;
    const payload = payloadObj ? JSON.stringify(payloadObj) : null;
    eventsDb.prepare(`INSERT INTO events
      (ts, email, tier, event, payload, duration_ms, success, ip, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        new Date().toISOString(),
        email,
        tier,
        eventName,
        payload,
        typeof o.durationMs === "number" ? o.durationMs : null,
        typeof o.success === "boolean" ? (o.success ? 1 : 0) : null,
        ip,
        ua
      );
  } catch (e) {
    // Logging failures must never break the user. Log to stderr, move on.
    console.error("logEvent failed:", e.message);
  }
}

// ============================================================================
//  Chart-export job infrastructure (admin)
// ============================================================================
//
// The /admin page can request a bulk export: render a bar chart for every
// (data file × split-by attribute × time grouping) combination as a PNG,
// pack them into a ZIP, and serve the ZIP for download.
//
// This produces ~60 charts and takes 30+ seconds, so it runs as a
// background job rather than a synchronous request:
//
//   1. Admin clicks "Generate Charts" → POST /api/admin/charts/start
//      → server creates a job, returns { jobId }
//   2. Admin page polls GET /api/admin/charts/job/:id/status every 2s
//   3. When complete, status response includes downloadUrl
//   4. Admin clicks download → GET /api/admin/charts/job/:id/download
//   5. Job result is cleaned up automatically after 1 hour
//
// Jobs are stored in memory (a simple Map) — sufficient for this use case
// (admin-only, low-frequency, single-instance deployment). On restart
// any in-progress jobs are lost; admin retries.
//
// Dependencies (loaded lazily so a missing install only breaks this
// feature, not the whole server):
//   - chartjs-node-canvas: renders Chart.js charts to PNG buffers in Node
//   - archiver: streams ZIP files
// ============================================================================

const chartJobs = new Map(); // jobId -> { state, progress, total, error, zipPath, createdAt }
const CHART_JOB_TTL_MS = 60 * 60 * 1000; // 1 hour
const CHART_JOBS_DIR = path.join(__dirname, "data", "chart-jobs");

function ensureChartJobsDir() {
  try { if (!fs.existsSync(CHART_JOBS_DIR)) fs.mkdirSync(CHART_JOBS_DIR, { recursive: true }); }
  catch (e) { console.error("Failed to ensure chart-jobs dir:", e.message); }
}

// Periodic cleanup of expired chart jobs (runs every 10 minutes).
function pruneExpiredChartJobs() {
  const now = Date.now();
  for (const [id, job] of chartJobs.entries()) {
    if (now - job.createdAt > CHART_JOB_TTL_MS) {
      try { if (job.zipPath && fs.existsSync(job.zipPath)) fs.unlinkSync(job.zipPath); } catch (e) {}
      try { if (job.quarterlyDocxPath && fs.existsSync(job.quarterlyDocxPath)) fs.unlinkSync(job.quarterlyDocxPath); } catch (e) {}
      try { if (job.monthlyDocxPath && fs.existsSync(job.monthlyDocxPath)) fs.unlinkSync(job.monthlyDocxPath); } catch (e) {}
      chartJobs.delete(id);
    }
  }
}
setInterval(pruneExpiredChartJobs, 10 * 60 * 1000).unref?.();

// Files from jobs that crashed or were lost on restart are no longer tracked
// in chartJobs, so nothing else ever deletes them — they pile up and fill the
// disk (ENOSPC). Remove anything in the jobs dir that doesn't belong to a live
// job, plus the ZIPs / temp PNG folders of other jobs (docx kept for email).
function purgeChartJobFiles(currentJobId) {
  try {
    ensureChartJobsDir();
    for (const name of fs.readdirSync(CHART_JOBS_DIR)) {
      const id = name.split(/[_.]/)[0];
      const full = path.join(CHART_JOBS_DIR, name);
      const tracked = chartJobs.has(id);
      const isCurrent = id === currentJobId;
      if (isCurrent) continue;
      const isDocx = name.endsWith(".docx");
      if (!tracked || !isDocx) {
        try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
      }
    }
  } catch (e) { console.error("purgeChartJobFiles failed:", e.message); }
}
purgeChartJobFiles(null);

// Matches the front-end's COLORS array (app.html) so generated report
// charts look consistent with the web app's own charts, rather than the
// brighter/neon palette this used to have.
const CHART_COLORS = ["#82A467","#CB631C","#5C7A9C","#8E6E97","#A4825C","#6E8E58","#B97A45","#7E5C7C","#587890","#9B7340"];

// California has 16 climate zones. CHART_COLORS only has 10 muted colors —
// fine for typical 2-6 series charts, but repeats too soon across 16 stacked
// segments. This is a dedicated 16-color palette for climate-zone-sliced
// charts: pastel/muted like the rest of the app (not neon), but with enough
// hue variety — and adjacent zones deliberately alternating hue families —
// that neighboring stacked segments stay visually distinguishable.
const CLIMATE_ZONE_CHART_COLORS = ["#A9C7E0","#F4B8A0","#A8D5BA","#D8B4DE","#E8D6A0","#E3A6A1","#9FC6C6","#B8A9D9","#C9D9A6","#E6C7D9","#A6A6D9","#D9B896","#D6A6A6","#A6C9D0","#D9CBA0","#B7D9A8"];

// Sanitize a string for use in a filename (drop slashes, control chars, etc.)
function sanitizeFilename(s) {
  return String(s).replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 100);
}

// Escape a string for safe embedding in SVG / XML. SVG is XML, so we need
// to escape the same five characters as XML: < > & " '
function svgEscape(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Picks black or white text for legibility against a given hex background
// color, using a simple perceived-brightness formula. Needed because
// segment labels are drawn directly on top of the bar's fill color, and a
// pastel palette (light backgrounds) needs dark text where a saturated
// palette (dark backgrounds) needs white text — one fixed color doesn't
// work for both.
function contrastTextColor(hex) {
  const c = String(hex).replace("#", "");
  const r = parseInt(c.substr(0, 2), 16), g = parseInt(c.substr(2, 2), 16), b = parseInt(c.substr(4, 2), 16);
  const brightness = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return brightness > 0.6 ? "#1a1a2e" : "#ffffff";
}

// Render a stacked-bar chart as SVG markup.
//
// Inputs match the shape of what /api/query returns:
//   data:   [{ name, [seriesA]: count, [seriesB]: count, ... }]
//   series: ["seriesA", "seriesB", ...]
//
// The output is a complete <svg>...</svg> document that any browser or
// image viewer can render. This is a pure-string renderer — no native
// dependencies, no Canvas, no Chart.js.
function renderChartSvg(title, subtitle, result, mode, splitByLabel, yAxisLabel, colors) {
  const palette = colors || CHART_COLORS;
  const W = 1200, H = 730;
  const margin = { top: 90, right: 30, bottom: 140, left: 70 };
  const plotW = W - margin.left - margin.right;
  const plotH = H - margin.top - margin.bottom;
  const data = result.data || [];
  const series = result.series || [];
  const grouped = mode === "grouped";

  if (!data.length) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#FAFBFD">
<style>text{font-family:'DejaVu Sans','Liberation Sans','Arial',sans-serif;}</style>
  <text x="40" y="40" font-size="20" font-weight="700" fill="#1a1a2e">${svgEscape(title)}</text>
  <text x="40" y="62" font-size="11" fill="#6b7280">${svgEscape(subtitle)}</text>
  <text x="${W/2}" y="${H/2}" font-size="14" fill="#9ca3af" text-anchor="middle">No data available</text>
</svg>`;
  }

  // Compute the Y axis range. For stacked mode we want the max stacked
  // total per category. For grouped mode we want the max single value
  // across all bars (since series are side-by-side, not stacked).
  let maxValue = 0;
  data.forEach(d => {
    if (grouped) {
      series.forEach(s => {
        const v = Number(d[s] || 0);
        if (v > maxValue) maxValue = v;
      });
    } else {
      let t = 0;
      series.forEach(s => { t += Number(d[s] || 0); });
      if (t > maxValue) maxValue = t;
    }
  });
  if (maxValue === 0) maxValue = 1;

  // "Nice" Y axis: round up max to a clean number with 10% headroom so
  // the data label above the tallest bar doesn't crash into the top.
  const niceMax = (() => {
    const target = maxValue * 1.1;
    const exp = Math.floor(Math.log10(target));
    const mag = Math.pow(10, exp);
    const r = target / mag;
    let nice;
    if (r <= 1) nice = 1;
    else if (r <= 2) nice = 2;
    else if (r <= 2.5) nice = 2.5;
    else if (r <= 5) nice = 5;
    else nice = 10;
    return nice * mag;
  })();

  // Y axis ticks (5 evenly-spaced)
  const yTicks = 5;
  const yTickValues = [];
  for (let i = 0; i <= yTicks; i++) yTickValues.push((niceMax * i) / yTicks);

  // Bar layout differs between stacked and grouped modes.
  // Stacked: one bar per group, occupying ~70% of the group width.
  // Grouped: N small bars per group, with small gaps between them.
  const groupW = plotW / data.length;
  const stackedBarW = groupW * 0.7;
  const stackedBarGap = groupW * 0.3;
  const groupedInnerGap = 2; // pixels between bars in the same group
  const groupedOuterGap = groupW * 0.2;
  const groupedBarW = series.length > 0
    ? Math.max(2, (groupW - groupedOuterGap - groupedInnerGap * (series.length - 1)) / series.length)
    : groupW;

  const yToPx = v => margin.top + plotH - (v / niceMax) * plotH;
  const fmt = n => {
    n = Math.round(n);
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(n);
  };

  let svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="background:#FAFBFD">
<style>text{font-family:'DejaVu Sans','Liberation Sans','Arial',sans-serif;}</style>`;

  // Title and subtitle (left-aligned, presentation-grade)
  svg += `<text x="40" y="36" font-size="20" font-weight="700" fill="#1a1a2e">${svgEscape(title)}</text>`;
  svg += `<text x="40" y="58" font-size="11" fill="#6b7280">${svgEscape(subtitle)}</text>`;

  // Y axis gridlines + labels
  yTickValues.forEach(v => {
    const y = yToPx(v);
    svg += `<line x1="${margin.left}" x2="${margin.left + plotW}" y1="${y}" y2="${y}" stroke="#e5e7eb" stroke-width="1"/>`;
    svg += `<text x="${margin.left - 8}" y="${y + 4}" font-size="10" fill="#6b7280" text-anchor="end">${fmt(v)}</text>`;
  });

  // Y axis title (rotated 90 degrees, centered vertically along the plot area)
  if (yAxisLabel) {
    const yCx = 18;
    const yCy = margin.top + plotH / 2;
    svg += `<text x="${yCx}" y="${yCy}" font-size="12" fill="#1a1a2e" font-weight="600" text-anchor="middle" transform="rotate(-90 ${yCx} ${yCy})">${svgEscape(yAxisLabel)}</text>`;
  }

  // Render bars and data labels
  data.forEach((d, i) => {
    const groupX = margin.left + i * groupW;

    if (grouped) {
      // ── Grouped mode: side-by-side bars per series ──
      const innerStart = groupX + groupedOuterGap / 2;
      series.forEach((s, sIdx) => {
        const v = Number(d[s] || 0);
        if (v <= 0) return;
        const x = innerStart + sIdx * (groupedBarW + groupedInnerGap);
        const h = (v / niceMax) * plotH;
        const yTop = margin.top + plotH - h;
        const color = palette[sIdx % palette.length];
        svg += `<rect x="${x}" y="${yTop}" width="${groupedBarW}" height="${h}" fill="${color}"/>`;
        // Data label above the bar (only if the bar is wide enough to fit)
        if (groupedBarW >= 14) {
          const labelX = x + groupedBarW / 2;
          const labelY = yTop - 4;
          svg += `<text x="${labelX}" y="${labelY}" font-size="9" fill="#374151" text-anchor="middle" font-weight="600">${fmt(v)}</text>`;
        }
      });
    } else {
      // ── Stacked mode: a single column with stacked segments ──
      const x = groupX + stackedBarGap / 2;
      let yCursor = margin.top + plotH;
      let total = 0;
      series.forEach((s, sIdx) => {
        const v = Number(d[s] || 0);
        if (v <= 0) return;
        total += v;
        const h = (v / niceMax) * plotH;
        const yTop = yCursor - h;
        const color = palette[sIdx % palette.length];
        svg += `<rect x="${x}" y="${yTop}" width="${stackedBarW}" height="${h}" fill="${color}"/>`;
        // Per-segment data label (centered within the segment, only if
        // the segment is tall enough to fit the text without overflow)
        if (h >= 14) {
          const segLabelX = x + stackedBarW / 2;
          const segLabelY = yTop + h / 2 + 3;
          svg += `<text x="${segLabelX}" y="${segLabelY}" font-size="10" fill="${contrastTextColor(color)}" text-anchor="middle" font-weight="600">${fmt(v)}</text>`;
        }
        yCursor = yTop;
      });
      // Total label at the top of the column
      if (total > 0) {
        const totalLabelX = x + stackedBarW / 2;
        const totalLabelY = yCursor - 5;
        svg += `<text x="${totalLabelX}" y="${totalLabelY}" font-size="11" fill="#1a1a2e" text-anchor="middle" font-weight="700">${fmt(total)}</text>`;
      }
    }

    // X axis label (rotated 45deg if there are many bars)
    const xLabelX = groupX + groupW / 2;
    const xLabelY = margin.top + plotH + 18;
    let xLabelText = String(d.name == null ? "" : d.name);
    if (xLabelText.length > 20) xLabelText = xLabelText.slice(0, 18) + "…";
    if (data.length > 8) {
      svg += `<text x="${xLabelX}" y="${xLabelY}" font-size="10" fill="#374151" text-anchor="end" transform="rotate(-45 ${xLabelX} ${xLabelY})">${svgEscape(xLabelText)}</text>`;
    } else {
      svg += `<text x="${xLabelX}" y="${xLabelY}" font-size="11" fill="#374151" text-anchor="middle">${svgEscape(xLabelText)}</text>`;
    }
  });

  // Legend (only if multiple series)
  if (series.length > 1) {
    let lx = margin.left;
    let ly = H - 55;
    const maxLegendX = W - margin.right;
    // Legend title (the split-by column name) goes first, in bold, with a colon.
    // Helps the reader know WHAT the colors represent — e.g., "Window Count: [■] 10  [■] 12 ..."
    if (splitByLabel) {
      const labelText = `${splitByLabel}:`;
      svg += `<text x="${lx}" y="${ly + 10}" font-size="11" font-weight="700" fill="#1a1a2e">${svgEscape(labelText)}</text>`;
      lx += labelText.length * 7 + 12;
    }
    series.forEach((s, sIdx) => {
      const color = palette[sIdx % palette.length];
      const itemWidth = 30 + Math.max(70, String(s).length * 7);
      // Wrap to a new line if this item would exceed the plot's right edge.
      // Without wrapping, items get drawn off-screen beyond the SVG viewBox
      // and the reader never sees them — e.g., "10+" and "20+" on solar
      // distribution charts with many bins.
      if (lx + itemWidth > maxLegendX && lx > margin.left) {
        lx = margin.left;
        ly += 18;
      }
      svg += `<rect x="${lx}" y="${ly}" width="12" height="12" fill="${color}"/>`;
      svg += `<text x="${lx + 18}" y="${ly + 10}" font-size="11" fill="#1a1a2e">${svgEscape(s)}</text>`;
      lx += itemWidth;
    });
  }

  // Axis lines
  svg += `<line x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}" stroke="#9ca3af" stroke-width="1"/>`;
  svg += `<line x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${margin.top + plotH}" stroke="#9ca3af" stroke-width="1"/>`;

  svg += `</svg>`;
  return svg;
}

// Pretty-print a column name for chart titles. Falls back to the raw name.
function chartTitleForColumn(col) {
  return COLUMN_DISPLAY_NAMES[col] || col;
}

// Pretty-print a table name for filenames / titles.
function chartTitleForTable(t) {
  return TABLE_DISPLAY_NAMES[t] || t;
}

// ============================================================================
//  Word document (.docx) builder for embedded SVG charts
// ============================================================================
//
// A .docx file is a ZIP archive of XML files in the Open Office XML format.
// We build one manually so we don't take on any new dependencies — the
// existing `archiver` package handles the ZIP creation.
//
// We embed each chart's SVG using OOXML drawingML with the svgBlip extension.
// Word 2016 and newer renders these natively. Older Word and most LibreOffice
// versions may show a placeholder or nothing — the user has accepted this
// trade-off rather than rasterizing every chart to PNG (which would require
// native graphics dependencies we successfully avoided).
//
// Layout: charts are sized to fit two per row, multiple rows per page.
// Charts within the same residential attribute category are grouped under
// a category heading.
// ============================================================================

// Standard XML escaping for attribute and text content in docx XML.
function xmlEscape(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Build a single .docx Buffer containing a heading and a flow of charts,
// grouped by category. `entries` is an array of:
//   { categoryTitle, chartTitle, chartSubtitle, svg }
// Returns a Promise that resolves to a Buffer.
const PREPARED_FOR_MARKER = "__CBIR_PREPARED_FOR__";

// Returns a Buffer copy of the docx at `docxPath` with the cover's
// "Prepared for" line filled in with `email`.
async function personalizeDocx(docxPath, email) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(fs.readFileSync(docxPath));
  let xml = await zip.file("word/document.xml").async("string");
  xml = xml.split(PREPARED_FOR_MARKER).join(xmlEscape(email));
  zip.file("word/document.xml", xml);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function buildChartsDocx(documentTitle, entries, outPath) {
  const archiver = require("archiver");
  const stream = require("stream");

  // Group entries by categoryTitle, preserving the order the categories
  // first appeared in the input array.
  // Entries may also carry a sectionTitle (e.g. "Climate Zone 3"); each
  // section gets its own top-level heading with the categories nested under it.
  const byCategory = new Map();
  const catMeta = new Map(); // key → { section, category }
  for (const e of entries) {
    const key = `${e.sectionTitle || ""}\u0000${e.categoryTitle}`;
    if (!byCategory.has(key)) {
      byCategory.set(key, []);
      catMeta.set(key, { section: e.sectionTitle || null, category: e.categoryTitle });
    }
    byCategory.get(key).push(e);
  }

  // Assign figure numbers in render order. We need these for the TOC,
  // the figure captions, AND the bookmark anchors used by the hyperlinked
  // TOC. Each figure gets a unique bookmark name like "fig1", "fig2", etc.
  const figureMap = new Map(); // entry → { number, bookmarkName }
  let figureCounter = 0;
  for (const [, items] of byCategory) {
    for (const item of items) {
      figureCounter++;
      figureMap.set(item, { number: figureCounter, bookmarkName: `fig${figureCounter}` });
    }
  }
  const totalFigures = figureCounter;

  // EMUs (English Metric Units) — Word's internal length unit.
  // 914400 EMU per inch.
  const EMU_PER_INCH = 914400;
  const chartWidthEmu = Math.round(EMU_PER_INCH * 6.5);
  const chartHeightEmu = Math.round(EMU_PER_INCH * 6.5 * 7 / 12); // ≈ 3.79" — two charts fit per page

  // Load the CBIR/ConSol header logo. The file is bundled in
  // public/assets/cbir_header_logo.png — same logo used in the Q1 2026
  // CBIR source report. If it's missing for some reason (e.g., file
  // permissions on a fresh deploy), we degrade gracefully by skipping
  // the header rather than failing the whole docx build.
  let headerLogoPng = null;
  let headerLogoSize = null; // { widthEmu, heightEmu }
  try {
    const logoPath = path.join(__dirname, "public", "assets", "cbir_header_logo.png");
    headerLogoPng = fs.readFileSync(logoPath);
    // Logo is 903x200 px. Display in header at ~2.25" wide, preserving
    // aspect ratio. This matches roughly what the source report uses.
    const logoWidthInches = 2.25;
    const logoHeightInches = logoWidthInches * (200 / 903);
    headerLogoSize = {
      widthEmu: Math.round(EMU_PER_INCH * logoWidthInches),
      heightEmu: Math.round(EMU_PER_INCH * logoHeightInches),
    };
  } catch (e) {
    console.warn("Could not load header logo:", e.message);
  }

  // Load the California climate zone map. Same fallback behavior — if the
  // image is missing, we skip the section rather than fail the whole build.
  // The map is 732x745 px (essentially square). Display at 5.5" wide
  // centered on the page; with 0.75" margins on each side of a portrait
  // 8.5" page, that leaves room and reads comfortably.
  let climateZoneMapPng = null;
  let climateZoneMapSize = null;
  try {
    const mapPath = path.join(__dirname, "public", "assets", "climate_zone_map.png");
    climateZoneMapPng = fs.readFileSync(mapPath);
    const mapWidthInches = 5.5;
    const mapHeightInches = mapWidthInches * (745 / 732);
    climateZoneMapSize = {
      widthEmu: Math.round(EMU_PER_INCH * mapWidthInches),
      heightEmu: Math.round(EMU_PER_INCH * mapHeightInches),
    };
  } catch (e) {
    console.warn("Could not load climate zone map:", e.message);
  }

  // Build the document.xml body. Each chart is wrapped in a <w:drawing>
  // and references its own image relationship (rId).
  let bodyXml = "";

  // === Cover page ===
  // Dedicated first page: large title, generation date, author/contact.
  // The header logo appears on every page (including this one) via
  // header1.xml, so we don't need to add it inline here.
  // Lots of vertical space pushed before the title to center it visually
  // on the page.
  bodyXml += `<w:p><w:pPr><w:spacing w:before="3600" w:after="0"/></w:pPr></w:p>`;
  bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="240"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="72"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>California Building Industry Research (CBIR) Report</w:t></w:r></w:p>`;
  bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="120"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="32"/><w:color w:val="5CA9A1"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Statewide Residential New Construction Housing Data Attributes</w:t></w:r></w:p>`;
  // Compute the report's date-range window: the previous 15 months of data,
  // ending with the most recent complete month. E.g. if generated June 29 2026,
  // the range is "April 2025 – June 2026". Charts include the last 15 months
  // (monthly view) or last 5 quarters (quarterly view), so this label is an
  // accurate description for both report types.
  const _endDate = new Date();
  const _startDate = new Date(_endDate.getFullYear(), _endDate.getMonth() - 14, 1);
  const _monthFmt = d => d.toLocaleDateString("en-US", { year: "numeric", month: "long" });
  const dateRangeStr = `${_monthFmt(_startDate)} \u2013 ${_monthFmt(_endDate)}`;
  bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="480"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/><w:color w:val="666666"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Data range: ${xmlEscape(dateRangeStr)}</w:t></w:r></w:p>`;
  // Per-recipient line. The marker is swapped for the recipient's email by
  // personalizeDocx() when the file is emailed or downloaded.
  bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="480"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="26"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Prepared for: ${PREPARED_FOR_MARKER}</w:t></w:r></w:p>`;
  bodyXml += `<w:p><w:pPr><w:spacing w:before="2400" w:after="0"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="22"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Online Data Portal: cbir.consol.ws</w:t></w:r></w:p>`;
  bodyXml += `<w:p><w:pPr><w:spacing w:before="60" w:after="0"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="22"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Contact: cbir@consol.org</w:t></w:r></w:p>`;
  bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;

  // === Introduction ===
  bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="0" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="48"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Introduction</w:t></w:r></w:p>`;
  bodyXml += `<w:p><w:pPr><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>This report contains charts based on data extracted from California&#x2019;s Title 24 Building Energy Efficiency Standards compliance documents housed by a California Energy Commission approved energy code registry. The data contains key attributes of residential single family home construction covering the building envelope, mechanical equipment, windows, solar panels, and batteries. Figures are organized by data category, with each category prefaced by a brief description of what the data represents.</w:t></w:r></w:p>`;

  // === Climate Zone Map ===
  // Reference map of California's 16 climate zones. Several charts in
  // this report split data by climate zone, so a visual reference is
  // useful for interpreting the results. Only renders if the image
  // asset loaded successfully.
  if (climateZoneMapPng) {
    // Start on a fresh page so the heading, description, and map all
    // appear together. Without this, the heading often gets stranded at
    // the bottom of the Introduction page with the map pushed to the next.
    bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
    bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:keepNext/><w:spacing w:before="0" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="48"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Climate Zone Map</w:t></w:r></w:p>`;
    bodyXml += `<w:p><w:pPr><w:spacing w:after="200"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t xml:space="preserve">The following map shows California&#x2019;s 16 climate zones as defined by the California Energy Commission. The </w:t></w:r><w:hyperlink r:id="rIdCbirLink" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>CBIR</w:t></w:r></w:hyperlink><w:r><w:rPr><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t xml:space="preserve"> web application can aggregate and display data for climate zones, cities, or zip codes.</w:t></w:r></w:p>`;
    // Centered map image. Uses its own relationship ID (rIdClimateMap).
    bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="240"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>
      <wp:inline distT="0" distB="0" distL="0" distR="0">
        <wp:extent cx="${climateZoneMapSize.widthEmu}" cy="${climateZoneMapSize.heightEmu}"/>
        <wp:effectExtent l="0" t="0" r="0" b="0"/>
        <wp:docPr id="9100" name="Climate Zone Map" descr="California climate zones 1-16 map"/>
        <wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:pic>
              <pic:nvPicPr><pic:cNvPr id="9100" name="Climate Zone Map" descr="California climate zones 1-16 map"/><pic:cNvPicPr/></pic:nvPicPr>
              <pic:blipFill><a:blip r:embed="rIdClimateMap"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
              <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${climateZoneMapSize.widthEmu}" cy="${climateZoneMapSize.heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
            </pic:pic>
          </a:graphicData>
        </a:graphic>
      </wp:inline>
    </w:drawing></w:r></w:p>`;
    // Page break before TOC
    bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
  }

  // === Table of Contents (hyperlinked) ===
  // Heading 1 for the TOC. Each entry is wrapped in <w:hyperlink w:anchor="figN">
  // pointing to the bookmark at the matching figure's caption. Clicking
  // an entry in Word jumps to that figure (Ctrl+click in Word desktop,
  // click in Word Online and most other viewers).
  bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="240" w:after="200"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="48"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Table of Contents</w:t></w:r></w:p>`;

  let tocSection = null;
  for (const [catKey, items] of byCategory) {
    const { section: tocSec, category: categoryTitle } = catMeta.get(catKey);
    if (tocSec && tocSec !== tocSection) {
      tocSection = tocSec;
      bodyXml += `<w:p><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="40"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(tocSec)}</w:t></w:r></w:p>`;
    }
    bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:spacing w:before="240" w:after="100"/></w:pPr><w:r><w:rPr><w:sz w:val="32"/><w:color w:val="5CA9A1"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(categoryTitle)}</w:t></w:r></w:p>`;
    for (const item of items) {
      const fig = figureMap.get(item);
      // Hyperlink to internal anchor. Uses w:anchor (not w:id with relationship)
      // because it points within the same document. <w:rStyle val="Hyperlink"/>
      // applies the blue-underlined hyperlink appearance.
      bodyXml += `<w:p><w:pPr><w:spacing w:after="60"/><w:ind w:left="360"/></w:pPr><w:hyperlink w:anchor="${fig.bookmarkName}" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/><w:sz w:val="22"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Figure ${fig.number}. ${xmlEscape(item.chartTitle)}</w:t></w:r></w:hyperlink></w:p>`;
    }
  }

  // Page break between TOC and content
  bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;

  // === Content: charts grouped by category ===
  const relsXml = [];   // <Relationship> entries for image references in document.xml.rels
  let imageCounter = 0;
  const mediaFiles = []; // { name, content }
  let chartsOnCurrentPage = 0;
  // Bookmarks need unique numeric IDs (w:id), separate from name attribute
  let bookmarkIdCounter = 1000;

  let contentSection = null;
  let firstContentGroup = true;
  for (const [catKey, items] of byCategory) {
    const { section, category: categoryTitle } = catMeta.get(catKey);
    if (section && section !== contentSection) {
      contentSection = section;
      // Start each section on a fresh page (unless the page was just broken).
      if (!firstContentGroup) {
        bodyXml += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
      }
      bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:keepNext/><w:spacing w:before="240" w:after="200"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="56"/><w:color w:val="5CA9A1"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(section)}</w:t></w:r></w:p>`;
    }
    firstContentGroup = false;
    // Inside a section, categories drop to a sub-heading.
    bodyXml += section
      ? `<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:keepNext/><w:spacing w:before="240" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(categoryTitle)}</w:t></w:r></w:p>`
      : `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:keepNext/><w:spacing w:before="360" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="48"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(categoryTitle)}</w:t></w:r></w:p>`;

    const description = items[0] && items[0].categoryDescription;
    if (description) {
      bodyXml += `<w:p><w:pPr><w:keepNext/><w:spacing w:before="0" w:after="240"/></w:pPr><w:r><w:rPr><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>${xmlEscape(description)}</w:t></w:r></w:p>`;
    }

    for (const item of items) {
      const fig = figureMap.get(item);
      let pngRId = null;
      let svgRId = null;
      if (item.pngBuffer || item.pngPath) {
        imageCounter++;
        pngRId = `rIdImg${imageCounter}`;
        const pngFilename = `image${imageCounter}.png`;
        mediaFiles.push({ name: `word/media/${pngFilename}`, content: item.pngBuffer, filePath: item.pngPath });
        relsXml.push(`<Relationship Id="${pngRId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${pngFilename}"/>`);
      } else {
        imageCounter++;
        svgRId = `rIdImg${imageCounter}`;
        const svgFilename = `image${imageCounter}.svg`;
        mediaFiles.push({ name: `word/media/${svgFilename}`, content: item.svg });
        relsXml.push(`<Relationship Id="${svgRId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${svgFilename}"/>`);
      }

      const drawing = buildSvgDrawingXml(pngRId, svgRId, imageCounter, chartWidthEmu, chartHeightEmu, item.chartTitle);

      // Figure caption with bookmark anchor. The bookmark wraps the caption
      // text so clicking a TOC hyperlink jumps to this paragraph. Bookmark
      // IDs must be unique within the document (Word silently breaks
      // hyperlinks if you reuse IDs).
      const bmId = bookmarkIdCounter++;
      bodyXml += `<w:p><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="60"/></w:pPr><w:bookmarkStart w:id="${bmId}" w:name="${fig.bookmarkName}"/><w:r><w:rPr><w:b/><w:sz w:val="24"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr><w:t>Figure ${fig.number}. ${xmlEscape(item.chartTitle)}</w:t></w:r><w:bookmarkEnd w:id="${bmId}"/></w:p>`;
      bodyXml += `<w:p><w:pPr><w:spacing w:before="0" w:after="240"/></w:pPr><w:r>${drawing}</w:r></w:p>`;

      // No forced page breaks: charts flow naturally (captions are keepNext, so a
      // caption never separates from its chart) and two fit per page.
    }
  }

  // === Section properties — references the header on every page ===
  // <w:headerReference> tells Word to render header1.xml at the top of
  // every page in this section. The w:type="default" applies it to ALL
  // pages (not just first/even/odd). Top margin is bumped from 720 (0.5")
  // to 1440 (1.0") to make room for the header.
  const sectPrXml = headerLogoPng
    ? `<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader1"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="720" w:bottom="720" w:left="720" w:header="540" w:footer="720" w:gutter="0"/></w:sectPr>`
    : `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;

  // Compose the full document.xml
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
  xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main"
  xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"
  mc:Ignorable="w14 wp14"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing"
  xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
<w:body>${bodyXml}
${sectPrXml}
</w:body></w:document>`;

  // === Header XML (only built if logo loaded) ===
  // Header is a separate part inside the docx package. It references the
  // logo image via its own _rels file. Word stitches the header onto every
  // page in the section that references it via w:headerReference.
  const headerXml = headerLogoPng ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:p>
    <w:pPr>
      <w:spacing w:after="0"/>
      <w:jc w:val="right"/>
    </w:pPr>
    <w:r>
      <w:rPr><w:noProof/></w:rPr>
      <w:drawing>
        <wp:inline distT="0" distB="0" distL="0" distR="0">
          <wp:extent cx="${headerLogoSize.widthEmu}" cy="${headerLogoSize.heightEmu}"/>
          <wp:effectExtent l="0" t="0" r="0" b="0"/>
          <wp:docPr id="9000" name="Header Logo" descr="ConSol logo"/>
          <wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
          <a:graphic>
            <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:pic>
                <pic:nvPicPr><pic:cNvPr id="9000" name="Header Logo" descr="ConSol logo"/><pic:cNvPicPr/></pic:nvPicPr>
                <pic:blipFill>
                  <a:blip r:embed="rIdHeaderImg"/>
                  <a:stretch><a:fillRect/></a:stretch>
                </pic:blipFill>
                <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${headerLogoSize.widthEmu}" cy="${headerLogoSize.heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
              </pic:pic>
            </a:graphicData>
          </a:graphic>
        </wp:inline>
      </w:drawing>
    </w:r>
  </w:p>
</w:hdr>` : null;

  const headerRelsXml = headerLogoPng ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdHeaderImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/header_logo.png"/>
</Relationships>` : null;

  // word/_rels/document.xml.rels — references styles.xml, the header
  // (if any), the climate zone map (if any), the external CBIR link,
  // and each chart image
  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${headerLogoPng ? `
<Relationship Id="rIdHeader1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>` : ""}${climateZoneMapPng ? `
<Relationship Id="rIdClimateMap" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/climate_zone_map.png"/>` : ""}
<Relationship Id="rIdCbirLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://cbir.consol.ws" TargetMode="External"/>
${relsXml.join("\n")}
</Relationships>`;

  // _rels/.rels — top-level package relationships
  const packageRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  // [Content_Types].xml — declares MIME types. We need an Override for
  // the header part since it's a special content type.
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="svg" ContentType="image/svg+xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${headerLogoPng ? `
<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>` : ""}
</Types>`;

  // styles.xml — adds a Hyperlink character style so the TOC hyperlinks
  // appear blue and underlined like users expect from Word documents.
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults>
  <w:rPrDefault><w:rPr><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans" w:cs="DM Sans"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault>
  <w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="48"/><w:szCs w:val="48"/><w:color w:val="000000"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="480" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="48"/><w:szCs w:val="48"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:color w:val="5CA9A1"/><w:sz w:val="32"/><w:szCs w:val="32"/><w:rFonts w:ascii="DM Sans" w:hAnsi="DM Sans"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
</w:styles>`;

  return new Promise((resolve, reject) => {
    // With outPath, stream the docx straight to disk (resolves to outPath) so
    // hundreds of embedded charts never sit in memory. Without it, fall back
    // to the old behaviour and resolve to a Buffer.
    const chunks = [];
    const collector = outPath
      ? fs.createWriteStream(outPath)
      : new stream.Writable({ write(chunk, _enc, cb) { chunks.push(chunk); cb(); } });
    collector.on(outPath ? "close" : "finish", () => resolve(outPath || Buffer.concat(chunks)));
    collector.on("error", reject);

    const archive = archiver("zip", { zlib: { level: 6 } });
    archive.on("error", reject);
    archive.pipe(collector);

    archive.append(contentTypesXml, { name: "[Content_Types].xml" });
    archive.append(packageRelsXml,  { name: "_rels/.rels" });
    archive.append(documentXml,     { name: "word/document.xml" });
    archive.append(stylesXml,       { name: "word/styles.xml" });
    archive.append(docRelsXml,      { name: "word/_rels/document.xml.rels" });
    if (headerLogoPng) {
      archive.append(headerXml,     { name: "word/header1.xml" });
      archive.append(headerRelsXml, { name: "word/_rels/header1.xml.rels" });
      archive.append(headerLogoPng, { name: "word/media/header_logo.png" });
    }
    if (climateZoneMapPng) {
      archive.append(climateZoneMapPng, { name: "word/media/climate_zone_map.png" });
    }
    for (const m of mediaFiles) {
      // archive.file() opens the file lazily, so we never hold hundreds of fds/buffers.
      if (m.filePath) archive.file(m.filePath, { name: m.name });
      else archive.append(m.content, { name: m.name });
    }

    archive.finalize();
  });
}

// Build the OOXML drawing XML that embeds a PNG image. The structure
// is <w:drawing> → <wp:inline> → <a:graphic> → <pic:pic> → <a:blip>,
// referencing the image by its relationship ID.
function buildSvgDrawingXml(rIdPng, rIdSvg, picId, widthEmu, heightEmu, altText) {
  const safeAlt = xmlEscape(altText || "Chart");
  const rId = rIdPng || rIdSvg;
  return `<w:drawing>
  <wp:inline distT="0" distB="0" distL="0" distR="0">
    <wp:extent cx="${widthEmu}" cy="${heightEmu}"/>
    <wp:effectExtent l="0" t="0" r="0" b="0"/>
    <wp:docPr id="${picId}" name="Chart ${picId}" descr="${safeAlt}"/>
    <wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>
    <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
        <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:nvPicPr><pic:cNvPr id="${picId}" name="Chart ${picId}" descr="${safeAlt}"/><pic:cNvPicPr/></pic:nvPicPr>
          <pic:blipFill>
            <a:blip r:embed="${rId}"/>
            <a:stretch><a:fillRect/></a:stretch>
          </pic:blipFill>
          <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
        </pic:pic>
      </a:graphicData>
    </a:graphic>
  </wp:inline>
</w:drawing>`;
}

// Run the chart generation for a single job. This is the worker — it
// iterates every (table × attribute × time grouping) combination, renders
// each chart to an SVG file, streams them into a ZIP file on disk, and
// updates the job's progress along the way. Errors on individual charts
// don't fail the whole job; they're logged and the job continues.
async function runChartGenerationJob(jobId, req) {
  const job = chartJobs.get(jobId);
  if (!job) return;
  let archiver;
  try {
    archiver = require("archiver");
  } catch (e) {
    job.state = "error";
    job.error = "ZIP library not installed. Run: npm install archiver";
    return;
  }

  // sharp is used to rasterize each SVG to a PNG so the .docx files have
  // a fallback image that Teams, Outlook, and older Word can display.
  // If sharp isn't installed, the job continues without PNG fallbacks —
  // the SVGs still render in Word 2016+ but won't preview elsewhere.
  let sharp = null;
  let sharpLoadError = null;
  try {
    sharp = require("sharp");
    console.log(`[chart job ${jobId}] sharp loaded — PNG fallbacks will be generated`);
  } catch (e) {
    sharpLoadError = e.message;
    console.warn(`[chart job ${jobId}] sharp NOT available — Word docs will be SVG-only and won't preview in Teams/Outlook. Error: ${e.message}`);
  }
  if (sharp) { try { sharp.cache(false); sharp.concurrency(1); } catch (e) {} }
  purgeChartJobFiles(jobId);
  const pngDir = path.join(CHART_JOBS_DIR, `${jobId}_png`);
  fs.mkdirSync(pngDir, { recursive: true });
  let pngSeq = 0;
  job.hasPngFallback = !!sharp;
  job.sharpError = sharpLoadError;
  // Track how many charts actually got PNG fallbacks (for diagnostics)
  job.pngFallbackCount = 0;

  // Build the work list — every combination we need to render.
  const TIME_GROUPS = [
    { key: "yearquarter", label: "YearQuarter" },
  ];
  const work = [];
  for (const table of VISIBLE_TABLES) {
    try { db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get(); }
    catch (e) { continue; } // skip tables that don't exist
    const attrs = SPLIT_BY_WHITELIST[table] || [];
    if (!attrs.length) {
      // Even if no split-by, generate a "Total Counts" chart per time grouping
      for (const tg of TIME_GROUPS) {
        work.push({ table, splitBy: null, timeGroup: tg.key, timeLabel: tg.label });
      }
    } else {
      for (const attr of attrs) {
        for (const tg of TIME_GROUPS) {
          work.push({ table, splitBy: attr, timeGroup: tg.key, timeLabel: tg.label });
        }
      }
    }
  }

  // Per-climate-zone pass: repeat every chart for each zone (1-16) that has
  // data in the table. Order: statewide first, then zone 1..16, so the single
  // compiled .docx reads statewide → Climate Zone 1 → ... → Climate Zone 16.
  const zonesByTable = {};
  const allZones = new Set();
  for (const table of VISIBLE_TABLES) {
    try {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name);
      if (!cols.includes(CLIMATE_COL)) continue;
      const zs = db.prepare(`SELECT DISTINCT "${CLIMATE_COL}" AS cz FROM "${table}" WHERE "${CLIMATE_COL}" IS NOT NULL AND "${CLIMATE_COL}" != ''`).all()
        .map(r => String(r.cz).trim())
        .filter(z => /^\d{1,2}$/.test(z) && parseInt(z, 10) >= 1 && parseInt(z, 10) <= 16);
      zonesByTable[table] = new Set(zs);
      zs.forEach(z => allZones.add(z));
    } catch (e) { /* table missing — skipped above too */ }
  }
  const zoneList = [...allZones].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const statewideWork = work.slice();
  for (const z of zoneList) {
    for (const w of statewideWork) {
      if (zonesByTable[w.table] && zonesByTable[w.table].has(z)) {
        work.push({ ...w, climateZone: z });
      }
    }
  }
  job.total = work.length;

  // Initialize the ZIP output stream. Charts are rendered to SVG strings
  // (no native dependencies — see renderChartSvg above).
  const zipPath = path.join(CHART_JOBS_DIR, `${jobId}.zip`);
  const zipOut = fs.createWriteStream(zipPath);
  const archive = archiver("zip", { zlib: { level: 6 } });
  archive.pipe(zipOut);
  // Disk-write failures (e.g. ENOSPC) must fail the job, not crash the server.
  const failJob = (e) => {
    if (job.state === "error") return;
    console.error(`[chart job ${jobId}] stream error:`, e.message);
    job.state = "error";
    job.error = e.code === "ENOSPC" ? "Server disk is full — could not write the report files." : e.message;
  };
  zipOut.on("error", failJob);
  archive.on("error", failJob);

  // Collect chart entries for the two .docx files — one for monthly
  // charts, one for quarterly. Each entry carries the SVG plus enough
  // metadata for buildChartsDocx() to lay it out and group by category.
  const monthlyEntries = [];
  const quarterlyEntries = [];

  // Iterate and render each chart.
  for (const w of work) {
    if (job.state === "cancelled" || job.state === "error") break;
    try {
      const safeSplit = w.splitBy && validateColumn(w.table, w.splitBy) ? w.splitBy : null;
      const zoneFilters = w.climateZone ? { climateZones: [w.climateZone] } : {};
      const { sql, params, useSplit } = buildQuery(w.table, zoneFilters, safeSplit, w.timeGroup);
      const rows = db.prepare(sql).all(...params);
      let data, series;
      if (useSplit) {
        const buckets = {}, seriesSet = new Set();
        rows.forEach(r => {
          if (!buckets[r.name]) buckets[r.name] = { name: r.name, sort_key: r.sort_key };
          const sk = r.series || "(empty)";
          seriesSet.add(sk);
          buckets[r.name][sk] = r.cnt;
        });
        let sa = [...seriesSet];
        sa.sort((a,b)=>{
          if(a==="No Cooling")return-1;if(b==="No Cooling")return 1;
          if(a==="Other")return 1;if(b==="Other")return-1;
          if(a.endsWith("+")||a.startsWith(">"))return 1;
          if(b.endsWith("+")||b.startsWith(">"))return-1;
          if(a.startsWith("<"))return-1;if(b.startsWith("<"))return 1;
          const na=parseFloat(a),nb=parseFloat(b);
          if(!isNaN(na)&&!isNaN(nb))return na-nb;
          return a.localeCompare(b);
        });
        sa = sa.slice(0, 15);
        data = Object.values(buckets)
          .sort((a,b)=>String(a.sort_key).localeCompare(String(b.sort_key)))
          .map(b => { const e = { name: b.name }; sa.forEach(s => { e[s] = b[s] || 0; }); return e; });
        series = sa;
      } else {
        data = rows.map(r => ({ name: r.name, Count: r.cnt }));
        series = ["Count"];
      }

      // Cap the number of time buckets shown on the chart. The data array
      // is sorted chronologically (oldest → newest); slice(-N) keeps the
      // most recent N buckets.
      //   Quarterly charts: last 5 quarters
      //   Monthly charts:   last 15 months
      // Counts shown in each bar reflect ONLY the time periods displayed,
      // not all historical data. This keeps reports focused on recent
      // trends and prevents the x-axis from getting unmanageably wide
      // as the dataset grows over years.
      const timeLimit = w.timeGroup === "yearquarter" ? 5
                      : w.timeGroup === "yearmonth"   ? 15
                      : null;
      if (timeLimit && data.length > timeLimit) {
        data = data.slice(-timeLimit);
      }
      // Sparse zones (e.g. batteries) may have no rows — skip blank charts.
      if (w.climateZone && !data.length) { job.progress++; continue; }

      // Build a friendly chart title and subtitle
      const tableTitle = chartTitleForTable(w.table);
      const attrTitle = w.splitBy ? chartTitleForColumn(w.splitBy) : "Total Counts";
      const tgLabel = w.timeGroup === "yearquarter" ? "by Quarter" : "by Month";
      const zoneLabel = w.climateZone ? `Climate Zone ${w.climateZone}` : "All California climate zones";
      const title = w.climateZone ? `${tableTitle} — ${attrTitle} — ${zoneLabel}` : `${tableTitle} — ${attrTitle}`;
      const subtitle = `${tgLabel} | ${zoneLabel} | Source: California Building Industry Research`;

      // Quarterly charts use grouped bars (side-by-side per series).
      // Monthly charts use stacked bars (one column per month).
      const chartMode = w.timeGroup === "yearquarter" ? "grouped" : "stacked";
      const svg = renderChartSvg(title, subtitle, { data, series }, chartMode, w.splitBy ? attrTitle : "", TABLE_Y_AXIS_LABELS[w.table] || "Count");

      // File path inside the ZIP: {tableDisplayName}/{attrDisplayName} - {timeGroup}.svg
      const folder = sanitizeFilename(tableTitle);
      const fname = sanitizeFilename(`${attrTitle} - ${w.timeLabel}`) + ".svg";

      // If sharp is available, rasterize the SVG to PNG. The PNG goes
      // into the docx as a fallback image for environments that can't
      // render SVG inside docx (Teams web, Outlook web, older Word, etc).
      // Width 1600 keeps the PNG sharp at the docx's display size of
      // 7 inches (~228 dpi). Failures here log and skip — we'd rather
      // have a docx with SVG-only than abort the whole job.
      let pngPath = null;
      if (sharp) {
        try {
          // Written to disk (not kept in memory) — ~1000 charts of PNG data
          // was enough to exhaust RAM and crash the server (502s).
          pngPath = path.join(pngDir, `c${++pngSeq}.png`);
          await sharp(Buffer.from(svg)).resize({ width: 1400 }).png({ palette: true, quality: 90, compressionLevel: 9 }).toFile(pngPath);
          job.pngFallbackCount++;
        } catch (rasterErr) {
          pngPath = null;
          console.warn(`PNG rasterize failed for ${w.table}/${w.splitBy}:`, rasterErr.message);
        }
      }

      // Push the entry into the appropriate docx accumulator. The category
      // title is the residential attribute category (HVAC, Water Heating,
      // etc.); buildChartsDocx() groups consecutive entries with the same
      // category title under a heading. categoryDescription is the
      // descriptive paragraph for that category from TABLE_DESCRIPTIONS,
      // rendered once under each category heading in the output document.
      const entry = {
        categoryTitle: tableTitle,
        sectionTitle: w.climateZone ? `Climate Zone ${w.climateZone}` : "Statewide (All Climate Zones)",
        categoryDescription: TABLE_DESCRIPTIONS[w.table] || "",
        chartTitle: w.climateZone ? `${tableTitle} — ${attrTitle} — Climate Zone ${w.climateZone}` : `${tableTitle} — ${attrTitle}`,
        chartSubtitle: subtitle,
        svg: pngPath ? null : svg, // only keep SVG in memory if there's no PNG fallback
        pngPath,
      };
      if (w.timeGroup === "yearmonth") monthlyEntries.push(entry);
      else if (w.timeGroup === "yearquarter") quarterlyEntries.push(entry);

      job.progress++;
    } catch (e) {
      console.error(`Chart job ${jobId} failed at ${w.table}/${w.splitBy}/${w.timeGroup}:`, e.message);
      job.errors = (job.errors || []);
      job.errors.push({ table: w.table, splitBy: w.splitBy, timeGroup: w.timeGroup, error: e.message });
      job.progress++; // count it as done so progress still advances
    }
  }

  // Build the two compiled .docx files (monthly + quarterly) and add them
  // at the root of the ZIP alongside the per-category folders. Failures
  // here don't kill the job — the SVGs are still useful even if docx
  // generation has a problem.
  if (job.state === "error") {
    try { archive.abort(); } catch (e) {}
    try { fs.rmSync(pngDir, { recursive: true, force: true }); } catch (e) {}
    try { fs.unlinkSync(zipPath); } catch (e) {}
    return;
  }
  if (job.state !== "cancelled") {
    try {
      if (monthlyEntries.length) {
        const monthlyDocxPath = path.join(CHART_JOBS_DIR, `${jobId}_monthly.docx`);
        await buildChartsDocx("Monthly Charts — All Categories", monthlyEntries, monthlyDocxPath);
        archive.file(monthlyDocxPath, { name: "Monthly Charts.docx" });
        // Also save the monthly docx separately so the email-to-subscribers
        // feature can attach it. Monthly is sent every month; quarterly is
        // optional and admin-controlled.
        job.monthlyDocxPath = monthlyDocxPath;
      }
      if (quarterlyEntries.length) {
        const quarterlyDocxPath = path.join(CHART_JOBS_DIR, `${jobId}_quarterly.docx`);
        await buildChartsDocx("Quarterly Charts — All Categories", quarterlyEntries, quarterlyDocxPath);
        // Also save the quarterly docx separately so the email-to-subscribers
        // feature can attach it directly without extracting from the ZIP.
        // We track the path on the job record; latest-job-with-docx is what
        // /api/admin/email/send-monthly-report uses as the attachment.
        job.quarterlyDocxPath = quarterlyDocxPath;
      }
    } catch (e) {
      console.error("Chart job docx build failed:", e.message);
      job.errors = (job.errors || []);
      job.errors.push({ stage: "docx", error: e.message });
    }
  }

  // Drop references to all chart entries / work items so the GC can reclaim them.
  monthlyEntries.length = 0;
  quarterlyEntries.length = 0;
  work.length = 0;
  if (typeof global.gc === "function") { try { global.gc(); } catch (e) {} }

  // Finalize the ZIP — wait for it to fully flush to disk before marking the job complete.
  if (job.state === "error") return;
  await new Promise((resolve, reject) => {
    zipOut.on("close", resolve);
    zipOut.on("error", reject);
    archive.on("error", reject);
    archive.finalize();
  });

  try { fs.rmSync(pngDir, { recursive: true, force: true }); } catch (e) {}
  if (typeof global.gc === "function") { try { global.gc(); } catch (e) {} }
  job.state = "complete";
  job.zipPath = zipPath;
  logEvent(req, "admin.charts.complete", { jobId, total: job.total, errors: (job.errors || []).length });
}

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

// ============================================================================
//  Per-table metadata
// ============================================================================
//
// getTableMeta() inspects a SQLite table at request time and tells the
// front-end what filters and split-by options are available for it. The
// front-end calls this exactly once each time the user picks a different
// data file. The output drives:
//
//   * The Split By dropdown options
//   * The list of selectable years and quarters in the Time Filter
//   * The list of climate zones / counties / cities in the Location Filter
//   * The "X rows" count shown above the chart
//
// Things to know:
//
//   * Years are filtered to Q4 2024 onward — the explicit business cutoff
//     for this dataset (see SQL conditions involving 2024 + month >= 10).
//
//   * `availableCounties` and `availableCities` are computed by joining the
//     table's distinct zip codes against the geo lookups. So if a county
//     has no construction in this table, it won't appear on the map.
//
//   * This function runs raw SQL using the table name interpolated into
//     a string. Safe because validateTable() restricts callers to names
//     in VISIBLE_TABLES — but if you ever expose getTableMeta() with a
//     different validator, audit this carefully.
// ----------------------------------------------------------------------------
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
  // When excludeBelow is set on the bin config, values below first.min emit
  // NULL instead of a "< X" bin label. Downstream aggregation drops NULL
  // series rows, so those records don't appear in the chart at all.
  // Used by e.g. the "Detail 10-20 kW" solar chart, which only wants to
  // show systems in the 10+ kW range and not include everything below.
  const belowClause = ov.excludeBelow
    ? `WHEN CAST("${col}" AS REAL) < ${first.min} THEN NULL`
    : `WHEN CAST("${col}" AS REAL) < ${first.min} THEN '${belowLabel}'`;
  return `CASE\n    ${belowClause}\n    ${cases}\n    WHEN CAST("${col}" AS REAL) >= ${last.min} AND CAST("${col}" AS REAL) <= ${last.max} THEN '${last.label}'\n    ELSE '${aboveLabel}'\n  END`;
}
function makeCustomBinSortExpr(col, ov) {
  const first = ov.bins[0];
  const last = ov.bins[ov.bins.length-1];
  const cases = ov.bins.map((b,i) => `WHEN CAST("${col}" AS REAL) >= ${b.min} AND CAST("${col}" AS REAL) < ${b.max} THEN ${i+1}`).join("\n    ");
  const belowClause = ov.excludeBelow
    ? `WHEN CAST("${col}" AS REAL) < ${first.min} THEN NULL`
    : `WHEN CAST("${col}" AS REAL) < ${first.min} THEN 0`;
  return `CASE\n    ${belowClause}\n    ${cases}\n    WHEN CAST("${col}" AS REAL) >= ${last.min} AND CAST("${col}" AS REAL) <= ${last.max} THEN ${ov.bins.length}\n    ELSE ${ov.bins.length+1}\n  END`;
}
function makeBinExpr(col, bs, bm, lf, uf) {
  const fmt = Number.isInteger(bs) ? 0 : 2;
  return `CASE WHEN CAST("${col}" AS REAL) < ${lf} THEN '< ${lf}' WHEN CAST("${col}" AS REAL) > ${uf} THEN '${uf}+' ELSE CAST(ROUND(FLOOR((CAST("${col}" AS REAL)-${bm})/${bs})*${bs}+${bm},${fmt}) AS TEXT)||'-'||CAST(ROUND(FLOOR((CAST("${col}" AS REAL)-${bm})/${bs})*${bs}+${bm}+${bs},${fmt}) AS TEXT) END`;
}
function makeBinSortExpr(col, bs, bm, lf, uf) {
  return `CASE WHEN CAST("${col}" AS REAL)<${lf} THEN -1 WHEN CAST("${col}" AS REAL)>${uf} THEN 99999 ELSE FLOOR((CAST("${col}" AS REAL)-${bm})/${bs}) END`;
}

// ============================================================================
//  Query builder — the heart of the app
// ============================================================================
//
// buildQuery() converts the user's filter state into a parameterized SQL
// query. This is the single most important function in the file: every
// chart the user sees results from exactly one call here.
//
// INPUTS:
//   tableName  — which SQLite table to query (already validated against
//                VISIBLE_TABLES by the caller)
//   filters    — an object with these optional fields:
//                  climateZones — array of zone codes (e.g. ["3","4"])
//                  zipCodes     — array of 5-digit zips
//                  counties     — array of full county names
//                  cities       — array of city names
//                  years        — array of years
//                  quarters     — array of quarter numbers (1-4)
//                  yearQuarters — array of "YYYY-Q#" strings
//                  months       — array of "YYYY-MM" strings
//                  dateFrom     — ISO date string (YYYY-MM-DD)
//                  dateTo       — ISO date string (YYYY-MM-DD)
//                  cfaMin/cfaMax — conditioned floor area range in sq ft (either/both;
//                                  matched via the home_cfa lookup table)
//   splitBy    — column name to break the chart into series (or "__none__")
//   timeGroup  — how to group rows along the time axis. One of:
//                  none / full     — no time grouping (single value)
//                  year            — group by year
//                  quarter         — group by quarter (Q1-Q4 only)
//                  month           — group by month
//                  yearquarter     — group by "YYYY Q#"
//                  yearmonth       — group by "YYYY-MM"
//
// OUTPUTS:
//   { sql, params, useSplit }
//
// HOW THE SQL TAKES SHAPE:
//
//   The query always returns rows of the shape:
//     name (the time-axis label) | sort_key | series (split-by label) |
//     series_sort | cnt (the count for this name+series combination)
//
//   When there's no split-by, the `series` columns are omitted and the
//   shape becomes: name | sort_key | cnt
//
//   The `name` is the time bucket: a year, a quarter, a "YYYY Q#" string,
//   or just "All" if timeGroup is "full" / "none".
//
//   The `series` is the split-by bucket: e.g. "Heat Pump", or "8-9" for
//   a numeric bin, or computed efficiency-distribution buckets.
//
//   `cnt` is the COUNT(*) of rows matching this combination after all
//   filters are applied.
//
// SECURITY NOTES:
//
//   * Every user value goes through prepared-statement parameters (?'s and
//     the params array). Values are NEVER concatenated into the SQL.
//
//   * Column names ARE concatenated (you can't parameterize column names
//     in SQL). The whitelist check above (validateColumn against
//     SPLIT_BY_WHITELIST) is the safeguard.
//
//   * `tableName` is also concatenated, but it's been validated against
//     VISIBLE_TABLES before this function is called.
// ============================================================================
// True if the home_cfa lookup table exists (cached once found; re-checked while missing).
let _homeCfaOk = false;
function hasHomeCfaTable() {
  if (_homeCfaOk) return true;
  try { _homeCfaOk = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='home_cfa'`).get(); }
  catch (e) { _homeCfaOk = false; }
  return _homeCfaOk;
}

function buildQuery(tableName, filters, splitBy, timeGroup) {
  // Time grouping is one of a fixed set of strings — anything unrecognized
  // falls back to "full" (no grouping) for safety.
  const VALID_TG = ["none","full","year","quarter","month","yearquarter","yearmonth"];
  if (timeGroup && !VALID_TG.includes(timeGroup)) timeGroup = "full";

  // We accumulate WHERE-clause fragments and parameter values in parallel
  // arrays. Every conditions[i] gets its parameters pushed at the same
  // step into params[]. The arrays are joined together at the end.
  const conditions = [], params = [];
  const allCols = db.prepare(`PRAGMA table_info("${tableName}")`).all().map(c => c.name);

  // BASE FILTER: business rule that data is only meaningful for documents
  // signed in or after Q4 2024. Older rows exist in the database but
  // shouldn't appear in user-facing charts.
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
  // Conditioned floor area (sq ft) filter. Matched through the one-row-per-home
  // home_cfa table (built from hvac at extraction) using an IN-subquery, so it
  // never duplicates rows for multi-system homes and needs no column qualification.
  // Homes with no HVAC floor-area record are excluded whenever this filter is on.
  {
    const cfaMin = (filters.cfaMin === "" || filters.cfaMin == null) ? NaN : Number(filters.cfaMin);
    const cfaMax = (filters.cfaMax === "" || filters.cfaMax == null) ? NaN : Number(filters.cfaMax);
    if (Number.isFinite(cfaMin) || Number.isFinite(cfaMax)) {
      const keyExpr = allCols.includes("registration_number") ? `substr("registration_number",1,23)`
                    : allCols.includes("home_key_23_char") ? `"home_key_23_char"` : null;
      if (!keyExpr) {
        conditions.push(`1 = 0`);
      } else if (!hasHomeCfaTable()) {
        console.warn("[cfa filter] home_cfa table missing — re-run the extractor to build it.");
        conditions.push(`1 = 0`);
      } else {
        const c = [];
        if (Number.isFinite(cfaMin)) { c.push(`cfa >= ?`); params.push(cfaMin); }
        if (Number.isFinite(cfaMax)) { c.push(`cfa <= ?`); params.push(cfaMax); }
        conditions.push(`${keyExpr} IN (SELECT home_key FROM home_cfa WHERE ${c.join(" AND ")})`);
      }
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
      case "yearmonth": groupExpr=`CASE CAST(substr("${DATE_COL}",6,2) AS INTEGER) WHEN 1 THEN 'Jan' WHEN 2 THEN 'Feb' WHEN 3 THEN 'Mar' WHEN 4 THEN 'Apr' WHEN 5 THEN 'May' WHEN 6 THEN 'Jun' WHEN 7 THEN 'Jul' WHEN 8 THEN 'Aug' WHEN 9 THEN 'Sep' WHEN 10 THEN 'Oct' WHEN 11 THEN 'Nov' WHEN 12 THEN 'Dec' END||' '||substr("${DATE_COL}",1,4)`; sortExpr=`substr("${DATE_COL}",1,7)`; break;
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
  if (useSplit && EXCLUDE_ZERO_COLS.includes(realSplitBy)) conditions.push(`CAST("${realSplitBy}" AS REAL) > 0`);
  const where = conditions.length > 0 ? "WHERE "+conditions.join(" AND ") : "";

  if (useSplit) {
    const splitBin = detectNumericAndBin(tableName, splitBy);
    let splitExpr, splitSortExpr;
    if (splitBin.isNumeric && splitBin.custom) { splitExpr=makeCustomBinExpr(realSplitBy,splitBin.override); splitSortExpr=makeCustomBinSortExpr(realSplitBy,splitBin.override); }
    else if (splitBin.isNumeric) { splitExpr=makeBinExpr(realSplitBy,splitBin.binSize,splitBin.binMin,splitBin.lowerFence,splitBin.upperFence); splitSortExpr=makeBinSortExpr(realSplitBy,splitBin.binSize,splitBin.binMin,splitBin.lowerFence,splitBin.upperFence); }
    else { const vg=makeValueGroupExpr(realSplitBy,tableName); if(vg){splitExpr=vg;splitSortExpr=vg;}else{splitExpr=`"${realSplitBy}"`;splitSortExpr=`"${realSplitBy}"`;} }
    const hasNullElse=(makeValueGroupExpr(realSplitBy,tableName)&&COLUMN_PATTERN_OVERRIDES[realSplitBy]) || (splitBin.isNumeric && splitBin.custom && (splitBin.override.excludeBelow || splitBin.override.excludeAbove));
    return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, ${splitExpr} as series, ${splitSortExpr} as series_sort, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name, series ${hasNullElse?"HAVING series IS NOT NULL":""} ORDER BY sort_key, series_sort`, params, useSplit: true };
  }
  return { sql: `SELECT ${groupExpr} as name, ${sortExpr} as sort_key, COUNT(*) as cnt FROM "${tableName}" ${where} GROUP BY name ORDER BY sort_key`, params, useSplit: false };
}

// ── User store ──────────────────────────────────────────────

const USERS_FILE = path.join(__dirname, "data", "users.json");
function loadUsers() { try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); } catch(e) { return {}; } }
function saveUsers(u) { fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 2)); }

// Ensure every user record has the emailPreferences object. Called once at
// startup to migrate existing accounts that predate this field. Idempotent:
// safe to call multiple times. Defaults are opt-IN to the monthly report
// because subscribers signed up for a data tool and would reasonably expect
// monthly data updates; they can opt out via the preferences page or the
// unsubscribe link in any monthly email.
function ensureEmailPreferences() {
  const users = loadUsers();
  let migrated = 0;
  for (const email of Object.keys(users)) {
    if (!users[email].emailPreferences || typeof users[email].emailPreferences !== "object") {
      users[email].emailPreferences = { monthlyReport: true, verificationEmails: true };
      migrated++;
    } else {
      if (typeof users[email].emailPreferences.monthlyReport === "undefined") {
        users[email].emailPreferences.monthlyReport = true;
        migrated++;
      }
      if (typeof users[email].emailPreferences.verificationEmails === "undefined") {
        users[email].emailPreferences.verificationEmails = true;
        migrated++;
      }
    }
  }
  if (migrated > 0) {
    saveUsers(users);
    console.log(`ensureEmailPreferences: backfilled emailPreferences on ${migrated} user(s)`);
  } else {
    console.log("ensureEmailPreferences: no migration needed");
  }
}
// Run the migration once at startup.
ensureEmailPreferences();

// Seed file path: this lives in the deployed image (committed to git), NOT
// on the persistent volume. The path is OUTSIDE /app/data on purpose —
// Railway's persistent volume is mounted at /app/data, which would overlay
// (hide) any file placed there during the build. By using /app/seed/, the
// file remains visible at runtime regardless of what's on the volume.
// On every startup, we merge any test accounts from this file into the
// volume's users.json if they're not already there.
const SEED_USERS_FILE = path.join(__dirname, "seed", "test-users.json");
function seedTestUsersIfPresent() {
  if (!fs.existsSync(SEED_USERS_FILE)) {
    console.log("No test-user seed file found, skipping seed step.");
    return;
  }
  let seed;
  try {
    seed = JSON.parse(fs.readFileSync(SEED_USERS_FILE, "utf8"));
  } catch (e) {
    console.error("Failed to parse test-users-seed.json:", e.message);
    return;
  }
  const users = loadUsers();
  let added = 0, skipped = 0;
  for (const [email, record] of Object.entries(seed)) {
    if (users[email]) {
      skipped++;
      continue;
    }
    // Only seed entries that have the test marker — extra safety to make
    // sure nobody accidentally puts a real user in the seed file.
    if (record.isTestAccount !== true) {
      console.warn(`Seed entry ${email} lacks isTestAccount:true, skipping`);
      continue;
    }
    users[email] = record;
    added++;
  }
  if (added > 0) {
    saveUsers(users);
    console.log(`Seeded ${added} test user(s) into users.json (${skipped} already present)`);
  } else {
    console.log(`Test-user seed: 0 added, ${skipped} already present`);
  }
}

// ── Password hashing ────────────────────────────────────────
//
// Hashes are stored as objects: { algo, hash, salt }. New accounts use
// scrypt (Node's built-in crypto.scrypt, memory-hard, modern). Older
// accounts may still have PBKDF2 hashes from before the algorithm upgrade
// — those keep working via the legacy verify path, and get transparently
// rehashed to scrypt on next successful login.
//
// Migration is silent and lazy: nobody has to reset their password, every
// active user moves to scrypt the next time they log in, dormant users
// stay on PBKDF2 until they log in (still safe to verify, just an older
// algorithm).
//
// scrypt parameters: N=2^15 (32768), r=8, p=1 — current sensible defaults
// per OWASP. Single hash takes ~100ms on a modern server, slow enough to
// frustrate brute-force attacks against a leaked users.json file.
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024; // 64MB — enough for above params

function hashPassword(p, salt) {
  if (!salt) salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(p, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  }).toString("hex");
  return { algo: "scrypt", hash, salt };
}

// Legacy PBKDF2 verify, kept around so existing accounts can still log in.
// Once they do, they get rehashed with scrypt and never use this path again.
function _verifyPbkdf2(p, stored) {
  const candidate = crypto.pbkdf2Sync(p, stored.salt, 10000, 64, "sha512").toString("hex");
  // timingSafeEqual to avoid leaking match length via response time
  const a = Buffer.from(candidate, "hex");
  const b = Buffer.from(stored.hash, "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function _verifyScrypt(p, stored) {
  const candidate = crypto.scryptSync(p, stored.salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  const b = Buffer.from(stored.hash, "hex");
  if (candidate.length !== b.length) return false;
  return crypto.timingSafeEqual(candidate, b);
}

// Verify a password against the stored hash. Returns true/false.
// Existing PBKDF2 hashes (algo === "pbkdf2" or missing algo field) are
// supported via the legacy verify path.
function verifyPassword(p, stored) {
  if (!stored || !stored.hash || !stored.salt) return false;
  // No algo field → legacy PBKDF2 record (predates the upgrade)
  const algo = stored.algo || "pbkdf2";
  if (algo === "scrypt") return _verifyScrypt(p, stored);
  if (algo === "pbkdf2") return _verifyPbkdf2(p, stored);
  // Unknown algo — refuse
  console.warn(`Unknown password algorithm: ${algo}`);
  return false;
}

// True when the stored hash uses an old algorithm and should be rehashed
// after a successful verify.
function needsRehash(stored) {
  if (!stored || !stored.algo) return true; // legacy records have no algo field
  return stored.algo !== "scrypt";
}

// ── Email (Resend) ──────────────────────────────────────────

// Parse EMAIL_FROM ("Name <addr@domain>" or just "addr@domain") into the
// {name, email} structure SendGrid wants. Resend accepts the raw string so
// this is only used for the SendGrid path. If parsing fails, falls back
// to treating the whole string as a bare email.
function parseEmailFrom(s) {
  if (!s) return { email: "", name: "" };
  const m = s.match(/^\s*(.+?)\s*<\s*([^>]+?)\s*>\s*$/);
  if (m) return { name: m[1].trim(), email: m[2].trim() };
  return { email: s.trim(), name: "" };
}

// sendEmail routes to whichever provider is configured. SendGrid first,
// then Resend, then a logged-warning fallback for local dev where neither
// is set. Returns nothing on success; throws on API failure so callers can
// log and respond appropriately.
async function sendEmail({ to, subject, html, text }) {
  // Logged-only fallback when no provider is configured (local development,
  // CI, broken env). Don't fail registration just because email isn't set up.
  if (!SENDGRID_API_KEY && !RESEND_API_KEY) {
    console.warn(`No email provider configured. Skipping email to ${to}.`);
    console.warn(`  Subject: ${subject}`);
    console.warn(`  Body (text):\n${text}`);
    return;
  }

  // SendGrid path — prefer when both keys are set, since this is the
  // current production provider and Resend is being phased out.
  if (SENDGRID_API_KEY) {
    const from = parseEmailFrom(EMAIL_FROM);
    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${SENDGRID_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: from.name ? { email: from.email, name: from.name } : { email: from.email },
        subject,
        content: [
          { type: "text/plain", value: text },
          { type: "text/html", value: html },
        ],
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`SendGrid API ${res.status}: ${body}`);
    }
    console.log(`Email sent to ${to} via SendGrid (subject: ${subject})`);
    return;
  }

  // Resend path — preserved for backward compatibility with the older
  // setup. Same payload shape as before so previously-working accounts
  // keep working unchanged.
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html, text }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend API ${res.status}: ${body}`);
  }
  console.log(`Email sent to ${to} via Resend (subject: ${subject})`);
}

async function sendVerificationEmail(email, token) {
  const verifyUrl = `${APP_URL}/verify?token=${token}`;
  const subject = "Verify your California Building Industry Research Data Explorer account";
  // Anti-harassment escape hatch: someone who never requested this account
  // (their email was entered into the registration form by a third party)
  // needs a way to make it stop without needing to log in -- they may never
  // intend to have an account at all. The token is scoped to the
  // "verificationEmails" preference only (see signEmailPrefToken), so
  // clicking it can't affect billing or password-reset emails, and it can
  // only be obtained by whoever actually received this message.
  const stopUrl = `${APP_URL}/email-prefs/unsubscribe?token=${signEmailPrefToken(email, "verificationEmails")}`;
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1a1a2e;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#1F193D">Verify your email address</h2>
    <p>Hi,</p>
    <p>Thanks for creating a California Building Industry Research Data Explorer account. Please confirm your email address by clicking the button below. After verification, you'll be directed to complete your subscription.</p>
    <p style="margin:28px 0"><a href="${verifyUrl}" style="background:#82A467;color:#1F193D;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;display:inline-block">Verify Email</a></p>
    <p style="color:#6b7280;font-size:13px">Or copy this link into your browser:<br><span style="word-break:break-all">${verifyUrl}</span></p>
    <p style="color:#6b7280;font-size:13px">This link will expire in 24 hours. If you didn't create this account, you can ignore this email.</p>
    <p style="color:#6b7280;font-size:13px">Getting these repeatedly without signing up? <a href="${stopUrl}" style="color:#1F193D">Stop these emails</a>.</p>
    <hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0"/>
    <p style="color:#9ca3af;font-size:12px">California Building Industry Research &middot; consol.org</p>
  </body></html>`;
  const text = `Verify your California Building Industry Research Data Explorer account\n\nClick this link to confirm your email and continue to subscription:\n${verifyUrl}\n\nThis link will expire in 24 hours. If you didn't create this account, you can ignore this email.\n\nGetting these repeatedly without signing up? Stop these emails: ${stopUrl}`;
  await sendEmail({ to: email, subject, html, text });
}

async function sendPasswordResetEmail(email, token) {
  const resetUrl = `${APP_URL}/reset-password?token=${token}`;
  const subject = "Reset your California Building Industry Research Data Explorer password";
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1a1a2e;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#1F193D">Reset your password</h2>
    <p>Hi,</p>
    <p>We received a request to reset your California Building Industry Research Data Explorer password. Click the button below to choose a new password.</p>
    <p style="margin:28px 0"><a href="${resetUrl}" style="background:#82A467;color:#1F193D;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;display:inline-block">Reset Password</a></p>
    <p style="color:#6b7280;font-size:13px">Or copy this link into your browser:<br><span style="word-break:break-all">${resetUrl}</span></p>
    <p style="color:#6b7280;font-size:13px">This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email&mdash;your password won't change.</p>
    <hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0"/>
    <p style="color:#9ca3af;font-size:12px">California Building Industry Research &middot; consol.org</p>
  </body></html>`;
  const text = `Reset your California Building Industry Research Data Explorer password\n\nClick this link to choose a new password:\n${resetUrl}\n\nThis link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this email.`;
  await sendEmail({ to: email, subject, html, text });
}

// Transactional email sent when a user completes their first subscription
// signup. Welcomes them, links to the site, briefly describes what the tool
// contains, and confirms the amount charged and renewal date. This is a
// transactional message under CAN-SPAM (a direct response to the user's
// signup action), so it does NOT include an unsubscribe link.
//
// planLabel: human-readable plan name ("Quarterly" / "Annual")
// amountCharged: dollars charged (integer), e.g. 750 or 2500
// renewalDate: JavaScript Date of when the next charge will occur
async function sendWelcomeEmail(email, planLabel, amountCharged, renewalDate, invoiceUrl) {
  const formattedDate = renewalDate.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const amountStr = `$${Number(amountCharged).toLocaleString()}`;
  const subject = `Welcome to the CBIR Data Explorer`;
  const accountUrl = `${APP_URL}/account`;

  // The Stripe-hosted invoice link gives the user a permanent URL to view
  // and download their official invoice/receipt. We include it directly
  // in the welcome email so they don't have to wait on Stripe's own email
  // (which may or may not be enabled in the account's email settings).
  const invoiceBlockHtml = invoiceUrl
    ? `<p style="margin:6px 0 0 0;font-size:13px;color:#4B5563"><a href="${escapeHtml(invoiceUrl)}" style="color:#1F193D;font-weight:600">View &amp; download your invoice &rarr;</a></p>`
    : `<p style="margin:6px 0 0 0;font-size:13px;color:#4B5563">Plan: ${escapeHtml(planLabel)}. Stripe will send you a separate official receipt for your initial payment.</p>`;
  const invoiceBlockText = invoiceUrl
    ? `View & download your invoice: ${invoiceUrl}`
    : `Plan: ${planLabel}\n\nStripe will send you a separate official receipt for your initial payment.`;

  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1F193D;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#1F193D">Welcome to the CBIR Data Explorer</h2>
    <p>Thanks for subscribing. Your account is active and ready to use.</p>
    <p style="margin:24px 0"><a href="${APP_URL}" style="background:#82A467;color:#1F193D;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;display:inline-block">Open the Data Explorer</a></p>

    <h3 style="color:#1F193D;margin-top:32px;font-size:16px">What's inside</h3>
    <p style="font-size:14px;line-height:1.6">The CBIR Data Explorer is California's data portal for residential energy code compliance, drawing directly from CHEERS submissions. You can:</p>
    <ul style="font-size:14px;line-height:1.7">
      <li>Explore data regarding HVAC, fenestration, water heating, solar PV, batteries, insulation, blower door, and all-electric installations</li>
      <li>Filter spatially by zip codes, cities, counties or climate zones</li>
      <li>Compare trends across quarters and months</li>
    </ul>
    <p style="font-size:14px;line-height:1.6">All data is California-wide, refreshed monthly from authoritative sources.</p>

    <h3 style="color:#1F193D;margin-top:32px;font-size:16px">Your subscription</h3>
    <div style="background:rgba(130,164,103,.12);border-left:3px solid #82A467;padding:14px 16px;margin:14px 0;border-radius:4px">
      <p style="margin:0;font-size:15px"><strong>Your next charge: ${amountStr} on ${formattedDate}</strong></p>
      <p style="margin:6px 0 0 0;font-size:13px;color:#4B5563">Plan: ${escapeHtml(planLabel)}</p>
      ${invoiceBlockHtml}
    </div>
    <p style="font-size:13px;line-height:1.6;color:#4B5563">To manage billing, update your payment method, or cancel anytime, visit <a href="${accountUrl}" style="color:#1F193D">Account &rarr; Billing &amp; Subscription</a>.</p>

    <h3 style="color:#1F193D;margin-top:32px;font-size:16px">Need help?</h3>
    <p style="font-size:14px;line-height:1.6">Just reply to this email and we'll get back to you. The Help / FAQ section inside the app also covers the most common questions about navigating the data.</p>

    <hr style="border:none;border-top:1px solid #B8C3CE;margin:32px 0 16px 0"/>
    <p style="color:#9ca3af;font-size:12px;margin:0">California Building Industry Research<br>1610 R Street, Suite 200<br>Sacramento, CA 95811</p>
  </body></html>`;

  const text = `Welcome to the CBIR Data Explorer.

Thanks for subscribing. Your account is active and ready to use.

Open the Data Explorer: ${APP_URL}

WHAT'S INSIDE

The CBIR Data Explorer is California's data portal for residential energy code compliance, drawing directly from CHEERS submissions. You can:

- Explore data regarding HVAC, fenestration, water heating, solar PV, batteries, insulation, blower door, and all-electric installations
- Filter spatially by zip codes, cities, counties or climate zones
- Compare trends across quarters and months

All data is California-wide, refreshed monthly from authoritative sources.

YOUR SUBSCRIPTION

Your next charge: ${amountStr} on ${formattedDate}
Plan: ${planLabel}

${invoiceBlockText}

To manage billing, update your payment method, or cancel anytime, visit Account → Billing & Subscription at ${accountUrl}.

NEED HELP?

Just reply to this email and we'll get back to you. The Help / FAQ section inside the app also covers the most common questions about navigating the data.

—
California Building Industry Research
1610 R Street, Suite 200
Sacramento, CA 95811`;

  await sendEmail({ to: email, subject, html, text });
}

// Transactional email sent when a user cancels their subscription via the
// Stripe Customer Portal (the only self-service cancel path). Confirms the
// cancellation and tells the user the exact date their access will end —
// which is the current_period_end on the cancelled subscription. Per the
// refund policy, they retain access through that date and won't be charged
// again. This is a transactional message under CAN-SPAM (a direct response
// to the user's action), so it does NOT include an unsubscribe link.
async function sendCancellationConfirmationEmail(email, periodEndDate) {
  // periodEndDate is a Date object representing when their access ends.
  const formatted = periodEndDate.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const subject = `Your CBIR Data Explorer subscription has been cancelled`;
  const accountUrl = `${APP_URL}/account`;
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#1F193D;max-width:560px;margin:0 auto;padding:24px">
    <h2 style="color:#1F193D">Your subscription has been cancelled</h2>
    <p>Hi,</p>
    <p>This email confirms that your California Building Industry Research Data Explorer subscription has been cancelled. You will not be charged again.</p>
    <div style="background:rgba(130,164,103,.12);border-left:3px solid #82A467;padding:14px 16px;margin:18px 0;border-radius:4px">
      <p style="margin:0;font-size:15px"><strong>You retain access through ${formatted}.</strong></p>
      <p style="margin:6px 0 0 0;font-size:13px;color:#4B5563">After that date, your account will be deactivated and you'll be redirected to a "subscribe" page if you try to log in.</p>
    </div>
    <p style="font-size:14px"><strong>Changed your mind?</strong> You can reactivate before ${formatted} by:</p>
    <ol style="font-size:14px;line-height:1.7">
      <li>Logging in at <a href="${APP_URL}" style="color:#1F193D">${APP_URL.replace(/^https?:\/\//, "")}</a></li>
      <li>Visiting <a href="${accountUrl}" style="color:#1F193D">Account &rarr; Billing &amp; Subscription</a></li>
      <li>Clicking "Don't cancel subscription" in the Stripe billing portal</li>
    </ol>
    <p style="font-size:14px">If you cancelled by mistake or have questions, just reply to this email.</p>
    <p style="font-size:14px;margin-top:24px">Thank you for being a subscriber.</p>
    <hr style="border:none;border-top:1px solid #B8C3CE;margin:24px 0"/>
    <p style="color:#9ca3af;font-size:12px">California Building Industry Research<br>1610 R Street, Suite 200<br>Sacramento, CA 95811</p>
  </body></html>`;
  const text = `Your CBIR Data Explorer subscription has been cancelled.

You will not be charged again. You retain access through ${formatted}. After that date, your account will be deactivated.

Changed your mind? You can reactivate before ${formatted}:
1. Log in at ${APP_URL}
2. Visit Account → Billing & Subscription (${accountUrl})
3. Click "Don't cancel subscription" in the Stripe billing portal

If you cancelled by mistake or have questions, just reply to this email.

Thank you for being a subscriber.

—
California Building Industry Research
1610 R Street, Suite 200
Sacramento, CA 95811`;
  await sendEmail({ to: email, subject, html, text });
}

// ── Middleware ───────────────────────────────────────────────

// Helmet sets a suite of HTTP security headers on every response: HSTS,
// X-Frame-Options (clickjacking defense), X-Content-Type-Options (MIME
// sniffing defense), Referrer-Policy, and a Content-Security-Policy.
//
// The CSP allows inline <script> and <style> blocks because the app
// heavily uses them. This weakens script-injection defense somewhat —
// the primary defense remains output escaping (escapeHtml) on every
// user-supplied value rendered to HTML. CSP is a backstop, not the
// front line.
//
// External origins we explicitly allow:
//   - https://js.stripe.com (Stripe Checkout / Customer Portal)
//   - https://cdnjs.cloudflare.com (Leaflet for the map)
//   - https://unpkg.com (Leaflet, alt CDN)
//   - https://*.tile.openstreetmap.org (map tile imagery)
//   - https://api.stripe.com (XHR to Stripe API from frontend, if needed)
//   - https://challenges.cloudflare.com (Turnstile CAPTCHA on /register —
//     needs script-src for the widget script, frame-src since Turnstile
//     renders in an iframe, and connect-src for its own verification calls)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'",
        "'unsafe-inline'",
        "https://js.stripe.com",
        "https://cdnjs.cloudflare.com",
        "https://unpkg.com",
        "https://challenges.cloudflare.com",
      ],
      styleSrc: [
        "'self'",
        "'unsafe-inline'",
        "https://cdnjs.cloudflare.com",
        "https://unpkg.com",
      ],
      imgSrc: [
        "'self'",
        "data:",
        "https://*.tile.openstreetmap.org",
        "https://unpkg.com",
        "https://cdnjs.cloudflare.com",
      ],
      connectSrc: ["'self'", "https://api.stripe.com", "https://challenges.cloudflare.com"],
      fontSrc: ["'self'", "data:"],
      frameSrc: ["'self'", "https://js.stripe.com", "https://hooks.stripe.com", "https://challenges.cloudflare.com"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      // formAction defaults to 'self' in helmet's CSP, which blocks form
      // submissions that ultimately navigate cross-origin — including 303
      // redirects to Stripe Checkout and the Customer Portal. Allow both
      // Stripe destinations so the subscribe and manage-subscription flows
      // work end-to-end without the browser blocking the redirect.
      formAction: [
        "'self'",
        "https://checkout.stripe.com",
        "https://billing.stripe.com",
      ],
    },
  },
  // crossOriginEmbedderPolicy off — strict COEP breaks loading third-party
  // resources (Stripe, map tiles, CDN scripts) without explicit CORP headers
  // on those resources, which we can't control.
  crossOriginEmbedderPolicy: false,
  // crossOriginResourcePolicy off — would block third-party embeds of our
  // public-facing pages if we ever wanted that. Default same-origin is fine
  // for now, but disable to avoid surprises.
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));

// ============================================================================
//  Stripe webhook
// ============================================================================
//
// Stripe POSTs subscription-lifecycle events here. We use them to keep
// our user records in sync with Stripe, especially for tier changes that
// happen via the Customer Portal.
//
// The webhook URL must be registered in the Stripe dashboard under
// Developers → Webhooks (or "Event Destinations" in the newer UI).
// Stripe signs each request, and we verify the signature using
// STRIPE_WEBHOOK_SECRET. Without that secret, anyone could POST to this
// endpoint and impersonate Stripe.
//
// Note express.raw — we need the raw request body (not parsed JSON)
// because the signature is computed over the raw bytes.
//
// Events we handle:
//   checkout.session.completed       — new subscription created via Checkout
//   customer.subscription.created/updated/deleted — any subscription change
//
// On a subscription change, we bump the user's passwordVersion. This
// invalidates their existing JWT, forcing them to log in again — and that
// fresh login will pick up the new tier. Without this, the user's tier
// would be stale until their JWT expires (up to 24 hours).
// ============================================================================
// ----------------------------------------------------------------------------
//  Stripe webhook
// ----------------------------------------------------------------------------
//
// Stripe POSTs subscription-lifecycle events here. We use them to keep
// our user records in sync with Stripe — specifically, to invalidate
// existing sessions when a user's subscription changes.
//
// Critical security points:
//   - Signatures are verified using STRIPE_WEBHOOK_SECRET. Without that
//     env var set, the handler refuses to process anything (fail loud
//     rather than silently accepting forged events).
//   - This handler is NOT the source of truth for access. Access decisions
//     query Stripe directly via checkActiveSubscription() at login. The
//     webhook only invalidates sessions and logs events.
//   - Duplicate events (Stripe retries) are detected by event ID and
//     skipped. We keep a small in-memory ring of recent IDs.
//
// Idempotency cache: Stripe re-sends events that didn't get a 200 within
// 5 seconds, and may retry over 3 days. The cache prevents processing
// the same event twice. It's in-memory (cleared on restart) which is
// acceptable since:
//   - Most retries arrive within minutes
//   - Even processing twice is mostly harmless (bumps passwordVersion
//     once more, logs one duplicate event)
const recentWebhookEventIds = new Set();
const RECENT_EVENT_CAPACITY = 1000;
function recordWebhookEvent(id) {
  if (!id) return;
  recentWebhookEventIds.add(id);
  if (recentWebhookEventIds.size > RECENT_EVENT_CAPACITY) {
    // Drop the oldest entries (Set iteration is insertion-ordered)
    const toRemove = recentWebhookEventIds.size - RECENT_EVENT_CAPACITY;
    let i = 0;
    for (const k of recentWebhookEventIds) {
      if (i++ >= toRemove) break;
      recentWebhookEventIds.delete(k);
    }
  }
}

app.post("/webhook", express.raw({type:"application/json"}), async (req,res) => {
  const whS = process.env.STRIPE_WEBHOOK_SECRET;

  // Refuse to process webhooks at all if the secret isn't configured.
  // The previous behavior fell back to JSON.parse() with no signature
  // check, which would have accepted forged events from anyone who knows
  // the webhook URL.
  if (!whS) {
    console.error("Webhook received but STRIPE_WEBHOOK_SECRET is not set — refusing to process. Configure the env var to enable webhook handling.");
    return res.status(503).send("Webhook handling not configured");
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      whS,
    );
  } catch(e){
    console.error("Webhook signature verification failed:",e.message);
    return res.status(400).send("Webhook Error");
  }

  // Idempotency: skip events we've already processed. Return 200 so Stripe
  // stops retrying.
  if (event.id && recentWebhookEventIds.has(event.id)) {
    console.log(`Webhook duplicate, skipping: ${event.id} (${event.type})`);
    return res.json({received:true,duplicate:true});
  }

  // Process the event. If anything throws inside this block, we return
  // 500 so Stripe retries — for subscription-related events that matter,
  // having Stripe re-deliver is better than silently dropping.
  try {
    if(event.type==="checkout.session.completed"){
      const obj=event.data.object;
      console.log("New sub:",obj.customer_email);
      logEvent({user:{email:(obj.customer_email||"").toLowerCase()}},"subscription.created",{
        amount_total:obj.amount_total,
        currency:obj.currency,
      },{success:true});
    } else if(event.type==="customer.subscription.created" || event.type==="customer.subscription.updated" || event.type==="customer.subscription.deleted"){
      const sub=event.data.object;
      const customerId=sub.customer;
      // Find user by stripeCustomerId via Stripe (most reliable since we don't index users.json by customerId)
      const customer=await stripe.customers.retrieve(customerId);
      // Note: deleted customers still have an email field. We treat any
      // returned email as the canonical address for this lookup.
      const email=(customer&&customer.email||"").toLowerCase();
      if(email){
        const users=loadUsers();
        if(users[email]){
          // Only invalidate the user's sessions when the subscription
          // actually ends (deleted). Updates from cancel-at-period-end,
          // payment method changes, or plan switches keep the session
          // alive so the user doesn't get logged out mid-action. The
          // login flow still re-checks Stripe subscription status on
          // next login, so security isn't compromised — we just avoid
          // the surprise logout on benign changes.
          if(event.type==="customer.subscription.deleted"){
            users[email].passwordVersion=(users[email].passwordVersion||0)+1;
            console.log(`Webhook ${event.type}: invalidated session for ${email} (sub status=${sub.status})`);
          } else {
            console.log(`Webhook ${event.type}: recorded sub change for ${email} (sub status=${sub.status}, cancel_at_period_end=${sub.cancel_at_period_end}); session preserved`);
          }
          users[email].subscriptionUpdatedAt=new Date().toISOString();
          saveUsers(users);
          logEvent({user:{email}},"subscription.changed",{
            stripeEventType:event.type,
            status:sub.status,
            cancel_at_period_end:sub.cancel_at_period_end,
          },{success:true});

          // Detect "user just cancelled at period end" — Stripe sends an
          // `updated` event where cancel_at_period_end transitions from
          // false to true. The previous_attributes payload tells us what
          // changed; if cancel_at_period_end was explicitly false before
          // and is true now, this is a fresh cancellation and we send the
          // confirmation email. We check previous_attributes specifically
          // so we don't re-send on subsequent updates to an
          // already-cancelling subscription (e.g., payment method change
          // on a subscription that's pending cancellation).
          const prev = event.data.previous_attributes || {};
          const justCancelled = event.type==="customer.subscription.updated"
            && sub.cancel_at_period_end === true
            && prev.cancel_at_period_end === false;
          if (justCancelled && sub.current_period_end) {
            try {
              const endDate = new Date(sub.current_period_end * 1000);
              await sendCancellationConfirmationEmail(email, endDate);
              console.log(`Webhook ${event.type}: sent cancellation confirmation to ${email} (access until ${endDate.toISOString()})`);
              logEvent({user:{email}},"subscription.cancellation-email.sent",{
                periodEnd: endDate.toISOString(),
              },{success:true});
            } catch (mailErr) {
              // Email send failure shouldn't fail the webhook — Stripe
              // would retry, and we don't want to keep re-running the
              // whole webhook just because the email service is down.
              console.error(`Failed to send cancellation email to ${email}:`, mailErr.message);
              logEvent({user:{email}},"subscription.cancellation-email.sent",{
                error: mailErr.message,
              },{success:false});
            }
          }

          // Detect "user just signed up" — Stripe sends `subscription.created`
          // right after a successful first checkout. We send the welcome
          // email here rather than in the checkout.session.completed handler
          // because the subscription object carries the data we need (price,
          // current_period_end).
          //
          // Defensive: in practice we've observed Stripe sometimes emitting
          // `subscription.updated` (status=active) without an accompanying
          // `subscription.created`. So we also fire the welcome email on
          // the FIRST `subscription.updated` that has `status=active` if
          // we haven't already sent one — guarded by `welcomeEmailSentAt`
          // on the user record so we don't send duplicates.
          const isCreated = event.type === "customer.subscription.created";
          const isFirstActiveUpdate = event.type === "customer.subscription.updated"
            && sub.status === "active"
            && !users[email].welcomeEmailSentAt;
          if ((isCreated || isFirstActiveUpdate) && sub.current_period_end && !users[email].welcomeEmailSentAt) {
            try {
              const item = sub.items && sub.items.data && sub.items.data[0];
              const priceId = item && item.price && item.price.id;
              // Identify which plan was purchased by matching the price ID
              // against PLAN_CATALOG. Falls back to the price's nickname or
              // a generic label if no match (e.g., for legacy/test prices).
              let planLabel = "Subscription";
              let planAmount = item && item.price && item.price.unit_amount
                ? Math.round(item.price.unit_amount / 100) : null;
              for (const [, p] of Object.entries(PLAN_CATALOG)) {
                if (p.priceId() === priceId) {
                  planLabel = p.label;
                  // Prefer Stripe's actual charged amount, but fall back to
                  // PLAN_CATALOG's known price if Stripe didn't expand the
                  // price object.
                  if (planAmount === null) planAmount = p.price;
                  break;
                }
              }
              if (planAmount === null) planAmount = 0;
              const renewalDate = new Date(sub.current_period_end * 1000);

              // Fetch the Stripe-hosted invoice URL for this subscription's
              // most recent invoice. We pass it to the welcome email so the
              // user can view/download their official invoice/receipt.
              // Falls back gracefully if the API call fails — welcome email
              // still goes out without the link.
              let invoiceUrl = "";
              try {
                if (sub.latest_invoice) {
                  const invoiceId = typeof sub.latest_invoice === "string"
                    ? sub.latest_invoice : sub.latest_invoice.id;
                  if (invoiceId) {
                    const invoice = await stripe.invoices.retrieve(invoiceId);
                    invoiceUrl = invoice.hosted_invoice_url || "";
                  }
                }
              } catch (invErr) {
                console.warn(`Could not fetch invoice URL for ${email}:`, invErr.message);
              }

              await sendWelcomeEmail(email, planLabel, planAmount, renewalDate, invoiceUrl);
              // Mark welcome as sent BEFORE re-saving so concurrent webhooks
              // don't both fire. Re-load to be safe in case any prior await
              // staled the in-memory copy.
              const freshUsers = loadUsers();
              if (freshUsers[email]) {
                freshUsers[email].welcomeEmailSentAt = new Date().toISOString();
                saveUsers(freshUsers);
              }
              console.log(`Webhook ${event.type}: sent welcome email to ${email} (plan=${planLabel}, amount=$${planAmount}, renews=${renewalDate.toISOString()})`);
              logEvent({user:{email}},"subscription.welcome-email.sent",{
                plan: planLabel,
                amount: planAmount,
                renewalDate: renewalDate.toISOString(),
                trigger: event.type,
              },{success:true});
            } catch (mailErr) {
              console.error(`Failed to send welcome email to ${email}:`, mailErr.message);
              logEvent({user:{email}},"subscription.welcome-email.sent",{
                error: mailErr.message,
              },{success:false});
            }
          }
        } else {
          console.log(`Webhook ${event.type}: no local user for email ${email}`);
        }
      } else {
        console.log(`Webhook ${event.type}: customer ${customerId} has no email`);
      }
    }
    // Successfully processed — record so we skip duplicates on retry.
    recordWebhookEvent(event.id);
    res.json({received:true});
  } catch(e){
    // Don't record the event ID — we want Stripe to retry on transient
    // failures (DB write errors, network blips talking to Stripe, etc.).
    console.error("Error handling webhook event",event.type,event.id,":",e.message);
    res.status(500).json({error:"Internal error processing webhook",eventId:event.id});
  }
});
app.use(express.json());
app.use("/static", express.static(path.join(__dirname,"public")));

// ============================================================================
//  Authentication & sessions
// ============================================================================
//
// Sessions are JWTs stored in HTTP-only cookies named "session". Each JWT
// contains:
//   email             — used to look up the user record
//   stripeCustomerId  — used by /manage to open the Customer Portal
//   pv                — password version (incremented on password change
//                       or on subscription change via webhook). If the
//                       JWT's pv doesn't match the user's current pv, the
//                       session is rejected and they have to log in again.
//                       This is how we force a re-auth when subscription
//                       state changes.
//   tier              — "pro" (only paid tier) or "pro_test" (test-account bypass).
//                       Standard tier no longer exists; users without an active
//                       Pro subscription can't log in.
//
// JWTs expire after 24 hours. There's no server-side session store —
// everything needed to identify the user is in the cookie.
// ============================================================================

// Issues a fresh JWT. Called at login time and never anywhere else.
function createToken(e,s,pv,tier){return jwt.sign({email:e,stripeCustomerId:s,pv:pv||0,tier:tier||"pro"},JWT_SECRET,{expiresIn:"24h"});}

// Cookie options for the session cookie. The `secure` flag must be set in
// production so cookies never travel over plain HTTP. We treat the cookie
// as production-secure when EITHER NODE_ENV=production OR APP_URL starts
// with https:// — this way, a Railway deploy whose NODE_ENV env var got
// cleared still issues secure cookies because APP_URL is the public https
// URL of the server.
function sessionCookieOptions() {
  const secure = process.env.NODE_ENV === "production" || (APP_URL || "").startsWith("https://");
  return {
    httpOnly: true,
    secure,
    maxAge: 86400000,
    sameSite: "lax",
  };
}

// Verifies the JWT's password version matches what's currently stored.
// If we bumped the user's passwordVersion (e.g., after a Stripe webhook
// fires), this will return false and force a re-login.
function checkPasswordVersion(payload){const users=loadUsers();const u=users[payload.email];if(!u)return false;return(u.passwordVersion||0)===(payload.pv||0);}

// Middleware for HTML pages. On auth failure, redirects to /login.
function verifyAuth(req,res,next){const t=req.cookies.session;if(!t)return res.redirect("/login");try{const p=jwt.verify(t,JWT_SECRET);if(!checkPasswordVersion(p)){res.clearCookie("session");return res.redirect("/login?error=session-invalidated");}req.user=p;next();}catch(e){res.clearCookie("session");res.redirect("/login");}}

// Middleware for API endpoints. On auth failure, returns 401 JSON. The
// front-end's api() helper notices 401 responses and redirects to /login.
function verifyAuthAPI(req,res,next){const t=req.cookies.session;if(!t)return res.status(401).json({error:"Not authenticated"});try{const p=jwt.verify(t,JWT_SECRET);if(!checkPasswordVersion(p)){res.clearCookie("session");return res.status(401).json({error:"Session invalidated"});}req.user=p;next();}catch(e){res.clearCookie("session");res.status(401).json({error:"Session expired"});}}

// Looks up a customer in Stripe by email and returns:
//   active     — true if they have any active or trialing subscription
//   customerId — Stripe customer ID (used to open the customer portal)
//   tier       — "pro" if subscribed, null otherwise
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
  // "pro_test" is the tier assigned to bypass-flagged test accounts and grants
  // the same feature access as real Pro for testing purposes.
  return tier==="pro"||tier==="pro_test";
}

function priceIdForTier(tier){
  // Only one paid tier exists. PRICE_ID_PRO is preferred; fall back to PRICE_ID for backward compat.
  return PRICE_ID_PRO||PRICE_ID;
}

// Resolve a plan key from URL/form input. Falls back to DEFAULT_PLAN if the
// input is missing or not a known plan. Defensive against any external string
// being passed straight to Stripe.
function resolvePlan(planKey){
  if (planKey && PLAN_CATALOG[planKey]) return planKey;
  return DEFAULT_PLAN;
}

// Validate a customer-entered promo code against Stripe. Returns the
// promotion_code's Stripe ID (a "promo_xxx" string suitable for passing to
// Checkout's discounts array) if valid, or null with a reason if not.
// Performs a strict lookup: the code must exist, be active, not be expired,
// not have been redeemed already (since these are one-use codes), and the
// underlying coupon must still be valid.
async function validatePromoCode(rawCode){
  if (!rawCode || typeof rawCode !== "string") return { ok: false, reason: "empty" };
  const code = rawCode.trim();
  if (!code) return { ok: false, reason: "empty" };
  if (code.length > 80) return { ok: false, reason: "too-long" };
  if (!stripe) return { ok: false, reason: "stripe-unavailable" };

  try {
    // promotionCodes.list with a code= filter looks up the specific code string.
    // Limit to 1 because codes are unique. active:true filters out disabled codes.
    const result = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    if (!result.data || result.data.length === 0) {
      return { ok: false, reason: "not-found" };
    }
    const pc = result.data[0];
    // For one-time-use codes, max_redemptions is 1 and times_redeemed should be 0.
    if (pc.max_redemptions && pc.times_redeemed >= pc.max_redemptions) {
      return { ok: false, reason: "already-redeemed" };
    }
    if (pc.expires_at && pc.expires_at * 1000 < Date.now()) {
      return { ok: false, reason: "expired" };
    }
    return { ok: true, promotionCodeId: pc.id, coupon: pc.coupon };
  } catch (e) {
    console.error("Promo code validation failed:", e.message);
    return { ok: false, reason: "lookup-error" };
  }
}

// ----------------------------------------------------------------------------
//  Admin access control
// ----------------------------------------------------------------------------
// ADMIN_EMAILS is a comma-separated list of email addresses allowed to access
// /admin pages and endpoints. Email comparison is lowercase, trimmed.
// Setting an admin email is intentionally a deploy-time action (env var)
// rather than a runtime toggle — there's no UI for granting admin access.
// ----------------------------------------------------------------------------
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

// ----------------------------------------------------------------------------
//  Cloudflare Turnstile — CAPTCHA on /register to block bot-driven bulk
//  signups. TURNSTILE_SITE_KEY is public (rendered in the page HTML);
//  TURNSTILE_SECRET_KEY is private and only used server-side to verify.
//  Both come from the Cloudflare dashboard (Turnstile > add a site).
//  If TURNSTILE_SECRET_KEY isn't set, verification is skipped entirely
//  (registration still works, just unprotected) — this is deliberate so
//  local/dev environments without Turnstile keys configured don't break,
//  but it means production MUST have this env var set for the protection
//  to actually be active.
// ----------------------------------------------------------------------------
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || "";
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "";

async function verifyTurnstileToken(token, ip) {
  if (!TURNSTILE_SECRET_KEY) return true; // not configured — see note above
  if (!token) return false;
  try {
    const params = new URLSearchParams();
    params.append("secret", TURNSTILE_SECRET_KEY);
    params.append("response", token);
    if (ip) params.append("remoteip", ip);
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params,
    });
    const data = await resp.json();
    return !!data.success;
  } catch (e) {
    console.error("Turnstile verification request failed:", e.message);
    return false; // fail closed — a broken verify call should not let bots through
  }
}

function isAdmin(req) {
  const email = req && req.user && req.user.email ? String(req.user.email).toLowerCase() : "";
  return !!email && ADMIN_EMAILS.includes(email);
}

// Same check but takes an email string directly. Used during the login
// flow before req.user exists (we use the form-supplied email to decide
// whether to grant the admin Pro bypass).
function isAdminEmail(email) {
  return !!email && ADMIN_EMAILS.includes(String(email).toLowerCase());
}

// Middleware for admin HTML pages
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(403).send("Forbidden");
  next();
}

// Middleware for admin API endpoints
function requireAdminAPI(req, res, next) {
  if (!isAdmin(req)) return res.status(403).json({ error: "Forbidden" });
  next();
}

// Rate limiters can be bypassed entirely by setting DISABLE_RATE_LIMITS=true
// in the environment. Useful for development/testing environments where
// rapid iteration would otherwise constantly trigger the limits. Do NOT
// set this on production — the limiters are real abuse protection.
const RATE_LIMITS_DISABLED = process.env.DISABLE_RATE_LIMITS === "true";
function makeRateLimiter(opts){
  if (RATE_LIMITS_DISABLED) {
    // No-op middleware when rate limits are disabled.
    return (req, res, next) => next();
  }
  return rateLimit(opts);
}
// authLimiter protects auth endpoints (login, register, forgot-password,
// resend-verification) against brute-force and abuse. 30 per 15 minutes
// is enough to absorb legitimate retries and developer testing without
// being trivially defeated by attackers.
const authLimiter=makeRateLimiter({windowMs:15*60*1000,max:30,message:"Too many attempts.",standardHeaders:true,legacyHeaders:false});
// registerLimiter is dedicated to /register specifically, separate from the
// shared authLimiter above. authLimiter's 30/15min is already per-IP
// (express-rate-limit's default keyGenerator uses req.ip — nothing
// account-based about it), but that cap is shared across login,
// forgot-password, and reset-password too, so it's far too generous
// specifically for account-creation abuse (bot signup farms churning
// through disposable emails). 5 signups per hour per IP is enough for any
// real person creating an account (even a shared office IP registering a
// few accounts) while meaningfully throttling bulk fake-account creation.
const registerLimiter=makeRateLimiter({windowMs:60*60*1000,max:5,message:"Too many registration attempts. Please try again later.",standardHeaders:true,legacyHeaders:false});
// tokenLimiter is for routes where access is already protected by a one-time
// token (e.g. /verify, /choose-plan, /create-checkout). The token IS the
// security, so we don't need the aggressive 30-per-15-min limit. 60 requests
// per 5 minutes prevents DDoS but otherwise stays out of the way.
const tokenLimiter=makeRateLimiter({windowMs:5*60*1000,max:60,message:"Too many attempts.",standardHeaders:true,legacyHeaders:false});
const apiLimiter=makeRateLimiter({windowMs:60*1000,max:120,message:{error:"Too many requests."},standardHeaders:true,legacyHeaders:false});

// ============================================================================
//  HTTP API endpoints
// ============================================================================
//
// All endpoints under /api require authentication (verifyAuthAPI middleware)
// and rate limiting (apiLimiter, currently 120 req/min per IP).
//
// Endpoints exposed here:
//   GET  /api/files           — list available data tables
//   GET  /api/meta/:table     — metadata for a specific table
//   GET  /api/me              — current user's email + tier
//   POST /api/cities/zips     — translate selected cities → list of zip codes
//   POST /api/query           — run a filtered/aggregated query (THE BIG ONE)
//   GET  /api/presets         — list user's saved presets
//   PUT  /api/presets/:t/:n   — save/replace a preset
//   DELETE /api/presets/:t/:n — delete a preset
//   POST /api/presets/:t/:n/rename — rename a preset
// ============================================================================

// /api/files — used by the front-end on initial page load to populate the
// row of file selector buttons. Returns a map of:
//   tableName -> [displayName, description]
// We test each visible table by running a trivial SELECT to confirm it
// actually exists in the database, in case some tables are missing for
// any reason. Tables that fail the test are silently dropped.
app.get("/api/files",verifyAuthAPI,apiLimiter,(req,res)=>{
  const result={};VISIBLE_TABLES.forEach(t=>{try{db.prepare(`SELECT 1 FROM "${t}" LIMIT 1`).get();result[t]=[TABLE_DISPLAY_NAMES[t]||t,TABLE_DESCRIPTIONS[t]||""];}catch(e){}});
  res.json(result);
});

// /api/meta/:table — returns the metadata blob from getTableMeta(). The
// front-end calls this once per file selection to populate Time Filter
// chips, Location Filter options, and the Split By dropdown.
app.get("/api/meta/:table",verifyAuthAPI,apiLimiter,(req,res)=>{
  if(!validateTable(req.params.table))return res.status(404).json({error:"Not found"});
  try{const m=getTableMeta(req.params.table);m.dateCol=DATE_COL;res.json(m);}catch(e){console.error("Meta error:",e.message);res.status(500).json({error:"Failed"});}
});

// /api/me — minimal endpoint for the front-end to learn which tier the
// current user is on. The tier is encoded in the JWT (req.user.tier) which
// was set at login time based on Stripe subscription status.
app.get("/api/me",verifyAuthAPI,apiLimiter,(req,res)=>{
  // pro_test (test-account bypass) is reported to the client as just "pro"
  // so the frontend's feature gates don't need to know about it. The real
  // tier is still in the JWT and visible in server logs. The default of "pro"
  // covers any session where the tier claim is missing — Pro is the only
  // active tier.
  const rawTier=req.user.tier||"pro";
  const clientTier=rawTier==="pro_test"?"pro":rawTier;
  res.json({email:req.user.email,tier:clientTier,isAdmin:isAdmin(req)});
});

// Given a list of cities, return:
//   zips: deduplicated list of zip codes touching ANY of the cities
//   shared: zips that touch more than one of the SELECTED cities (potential
//           double-count contributors when running this filter as a city query)
//   overlapDetails: { zip: [city1, city2, ...] } for those shared zips
// Used by the City tab's "copy zips" button so users can paste into the Zip tab
// for de-double-counted analysis.
app.post("/api/cities/zips",verifyAuthAPI,apiLimiter,(req,res)=>{
  if(!tierAllows(req.user.tier||"pro","geo_filter")){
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

// /api/query — THE main data endpoint. Every chart the user sees comes
// from a call to this endpoint.
//
// Request body:
//   filename   — table name (validated against VISIBLE_TABLES)
//   filters    — see buildQuery() for the field-by-field schema
//   splitBy    — column name from SPLIT_BY_WHITELIST, or "__none__"
//   timeGroup  — "year", "quarter", "yearquarter", "yearmonth", or "full"
//
// Response body:
//   data           — array of { name, [series_name1]: count, [series_name2]: count, ... }
//   series         — array of series labels (used to build the chart legend)
//   totalFiltered  — sum of all counts (the "X rows" indicator)
//   allBinLabels   — full list of bin labels for numeric columns, used by
//                    the front-end's "show empty bins" toggle
app.post("/api/query",verifyAuthAPI,apiLimiter,(req,res)=>{
  const start=Date.now();const{filename,filters,splitBy,timeGroup}=req.body;
  if(!validateTable(filename)){
    logEvent(req,"query.invalid",{filename},{success:false});
    return res.status(404).json({error:"Not found"});
  }
  // Tier enforcement: zip code filter requires pro tier. Strip silently for safety.
  const userTier=req.user.tier||"pro";
  // Tier enforcement: zip/county/city filtering requires the Pro plan.
  if(filters&&!tierAllows(userTier,"geo_filter")){
    const usingGeo=(Array.isArray(filters.zipCodes)&&filters.zipCodes.length>0)||
                   (Array.isArray(filters.counties)&&filters.counties.length>0)||
                   (Array.isArray(filters.cities)&&filters.cities.length>0);
    if(usingGeo){
      logEvent(req,"query.tier_blocked",{filename,reason:"geo_filter"},{success:false});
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
      sa.sort((a,b)=>{if(a==="No Cooling")return-1;if(b==="No Cooling")return 1;if(a==="Other")return 1;if(b==="Other")return-1;if(a.endsWith("+") || a.startsWith(">"))return 1;if(b.endsWith("+") || b.startsWith(">"))return-1;if(a.startsWith("<"))return-1;if(b.startsWith("<"))return 1;const na=parseFloat(a),nb=parseFloat(b);if(!isNaN(na)&&!isNaN(nb))return na-nb;return a.localeCompare(b);});
      sa=sa.slice(0,15);
      data=Object.values(buckets).sort((a,b)=>String(a.sort_key).localeCompare(String(b.sort_key))).map(b=>{const e={name:b.name};sa.forEach(s=>{e[s]=b[s]||0;});return e;});
      series=sa;
    }else{data=rows.map(r=>({name:r.name,Count:r.cnt}));series=["Count"];}
    // Aggregate total across all per-series cells. Displayed in the chart header.
    const totalFiltered=data.reduce((s,d)=>s+series.reduce((x,k)=>x+(typeof d[k]==="number"?d[k]:0),0),0);
    const durationMs=Date.now()-start;
    console.log(`  Query: ${filename} | ${totalFiltered} rows | ${data.length} groups | ${durationMs}ms`);
    // Log usage of this query. Truncate filter arrays to lengths only — we
    // don't want to log every zip code in a 500-zip selection. The exact
    // filter contents aren't useful at this granularity; counts are.
    logEvent(req,"query.run",{
      table:filename,
      splitBy:safeSplit,
      timeGroup:timeGroup||"full",
      activeLocationTab:(()=>{
        if(filters){
          if(Array.isArray(filters.zipCodes)&&filters.zipCodes.length>0)return "zip";
          if(Array.isArray(filters.counties)&&filters.counties.length>0)return "county";
          if(Array.isArray(filters.cities)&&filters.cities.length>0)return "city";
        }
        return "climate";
      })(),
      filterCounts:{
        climateZones:filters&&filters.climateZones?filters.climateZones.length:0,
        zipCodes:filters&&filters.zipCodes?filters.zipCodes.length:0,
        counties:filters&&filters.counties?filters.counties.length:0,
        cities:filters&&filters.cities?filters.cities.length:0,
        years:filters&&filters.years?filters.years.length:0,
        quarters:filters&&filters.quarters?filters.quarters.length:0,
      },
      hasDateRange:!!(filters&&(filters.dateFrom||filters.dateTo)),
      hasCfaRange:!!(filters&&(filters.cfaMin||filters.cfaMax)),
      totalRows:totalFiltered,
      groups:data.length,
    },{durationMs,success:true});
    // Special event for empty-result queries — strong confusion signal
    if(totalFiltered===0){
      logEvent(req,"query.empty",{table:filename,splitBy:safeSplit},{durationMs,success:true});
    }
    const allBinLabels=useSplit?((()=>{const realSplit=COLUMN_ALIASES[safeSplit]||safeSplit;const binDef=BIN_OVERRIDES[safeSplit]||BIN_OVERRIDES[realSplit];return(binDef&&binDef.type==="custom"&&binDef.bins)?binDef.bins.map(b=>b.label):null;})()):null;
    res.json({data:data.slice(0,100),series,totalFiltered,allBinLabels});
  }catch(e){
    console.error("Query error:",e.message);
    logEvent(req,"error.5xx",{table:filename,error:e.message,endpoint:"/api/query"},{success:false});
    res.status(500).json({error:"Query failed"});
  }
});

// ============================================================================
//  Admin API endpoints
// ============================================================================
//
// All admin endpoints require:
//   1. Authentication (verifyAuthAPI)
//   2. Admin allowlist membership (requireAdminAPI)
//
// Endpoints:
//   GET    /api/admin/stats              — basic dashboard counts
//   GET    /api/admin/events?range=...   — JSON list of events (preview)
//   GET    /api/admin/events/download    — CSV download of events
//   DELETE /api/admin/events             — delete all events
// ============================================================================

// Convert a `range` query param into an ISO timestamp (the lower bound for
// event ts). Supported values: "week", "30days", "all".
function rangeToSinceISO(range) {
  const now = Date.now();
  if (range === "week") return new Date(now - 7 * 86400 * 1000).toISOString();
  if (range === "30days") return new Date(now - 30 * 86400 * 1000).toISOString();
  return null; // "all" or unrecognized → no lower bound
}

// Lightweight summary for the admin dashboard.
app.get("/api/admin/stats", verifyAuthAPI, requireAdminAPI, apiLimiter, (req, res) => {
  if (!eventsDb) return res.json({ error: "Events database not available." });
  try {
    const now = Date.now();
    const day = new Date(now - 86400 * 1000).toISOString();
    const week = new Date(now - 7 * 86400 * 1000).toISOString();
    const month = new Date(now - 30 * 86400 * 1000).toISOString();
    const total = eventsDb.prepare("SELECT COUNT(*) AS c FROM events").get().c;
    const totalUsers = eventsDb.prepare("SELECT COUNT(DISTINCT email) AS c FROM events WHERE email IS NOT NULL").get().c;
    const dau = eventsDb.prepare("SELECT COUNT(DISTINCT email) AS c FROM events WHERE ts >= ? AND email IS NOT NULL").get(day).c;
    const wau = eventsDb.prepare("SELECT COUNT(DISTINCT email) AS c FROM events WHERE ts >= ? AND email IS NOT NULL").get(week).c;
    const mau = eventsDb.prepare("SELECT COUNT(DISTINCT email) AS c FROM events WHERE ts >= ? AND email IS NOT NULL").get(month).c;
    const eventsToday = eventsDb.prepare("SELECT COUNT(*) AS c FROM events WHERE ts >= ?").get(day).c;
    const eventsWeek = eventsDb.prepare("SELECT COUNT(*) AS c FROM events WHERE ts >= ?").get(week).c;
    // Top events in last 7 days
    const topEvents = eventsDb.prepare(`SELECT event, COUNT(*) AS c FROM events
      WHERE ts >= ? GROUP BY event ORDER BY c DESC LIMIT 10`).all(week);
    // Top tables / files queried in last 7 days (parsed from payload JSON)
    const queryRows = eventsDb.prepare(`SELECT payload FROM events
      WHERE event = 'query.run' AND ts >= ?`).all(week);
    const tableCounts = {};
    queryRows.forEach(r => {
      try {
        const p = JSON.parse(r.payload || "{}");
        if (p.table) tableCounts[p.table] = (tableCounts[p.table] || 0) + 1;
      } catch (e) {}
    });
    const topTables = Object.entries(tableCounts).map(([k, v]) => ({ table: k, c: v }))
      .sort((a, b) => b.c - a.c).slice(0, 8);
    // Recent errors
    const recentErrors = eventsDb.prepare(`SELECT ts, email, event, payload FROM events
      WHERE event LIKE 'error.%' OR success = 0 ORDER BY ts DESC LIMIT 20`).all();
    res.json({ total, totalUsers, dau, wau, mau, eventsToday, eventsWeek, topEvents, topTables, recentErrors });
  } catch (e) {
    console.error("admin/stats error:", e.message);
    res.status(500).json({ error: "Failed to load stats" });
  }
});

// Returns up to N most recent events for preview in the admin UI.
app.get("/api/admin/events", verifyAuthAPI, requireAdminAPI, apiLimiter, (req, res) => {
  if (!eventsDb) return res.json({ events: [] });
  try {
    const range = String(req.query.range || "week");
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
    const since = rangeToSinceISO(range);
    let rows;
    if (since) {
      rows = eventsDb.prepare(`SELECT * FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT ?`).all(since, limit);
    } else {
      rows = eventsDb.prepare(`SELECT * FROM events ORDER BY ts DESC LIMIT ?`).all(limit);
    }
    res.json({ events: rows, count: rows.length });
  } catch (e) {
    console.error("admin/events error:", e.message);
    res.status(500).json({ error: "Failed to load events" });
  }
});

// Download events as CSV for the requested range.
//
// Designed to stream — for tens of thousands of rows we want to write to
// the response chunk-by-chunk rather than building a massive string in
// memory. better-sqlite3's iterate() returns a synchronous iterator we can
// loop over while writing.
app.get("/api/admin/events/download", verifyAuth, requireAdmin, (req, res) => {
  if (!eventsDb) return res.status(500).send("Events database not available.");
  const range = String(req.query.range || "all");
  const since = rangeToSinceISO(range);
  const stamp = new Date().toISOString().slice(0, 10);
  const fname = `cbir-events-${range}-${stamp}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
  // Header row
  res.write("id,timestamp,email,tier,event,duration_ms,success,ip,user_agent,payload\n");
  const escapeCsv = v => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (s.includes(",") || s.includes("\"") || s.includes("\n") || s.includes("\r")) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };
  let stmt;
  if (since) {
    stmt = eventsDb.prepare(`SELECT * FROM events WHERE ts >= ? ORDER BY ts ASC`);
  } else {
    stmt = eventsDb.prepare(`SELECT * FROM events ORDER BY ts ASC`);
  }
  const it = since ? stmt.iterate(since) : stmt.iterate();
  let count = 0;
  for (const r of it) {
    res.write([
      r.id,
      escapeCsv(r.ts),
      escapeCsv(r.email),
      escapeCsv(r.tier),
      escapeCsv(r.event),
      r.duration_ms == null ? "" : r.duration_ms,
      r.success == null ? "" : r.success,
      escapeCsv(r.ip),
      escapeCsv(r.user_agent),
      escapeCsv(r.payload),
    ].join(",") + "\n");
    count++;
  }
  // Log this download itself as an event
  logEvent(req, "admin.events.download", { range, count });
  res.end();
});

// Delete every row from the events table.
// (Frontend confirms via modal before issuing the request.)
app.delete("/api/admin/events", verifyAuthAPI, requireAdminAPI, (req, res) => {
  if (!eventsDb) return res.status(500).json({ error: "Events database not available." });
  try {
    const before = eventsDb.prepare("SELECT COUNT(*) AS c FROM events").get().c;
    eventsDb.prepare("DELETE FROM events").run();
    eventsDb.exec("VACUUM");
    // Log the delete itself (will be the first event in the new log)
    logEvent(req, "admin.events.deleteAll", { deletedCount: before });
    res.json({ ok: true, deletedCount: before });
  } catch (e) {
    console.error("admin/events DELETE error:", e.message);
    res.status(500).json({ error: "Failed to delete events" });
  }
});

// ----------------------------------------------------------------------------
//  Chart export endpoints
// ----------------------------------------------------------------------------
//
// POST /api/admin/charts/start
//   Kicks off a new chart-generation job. Returns { jobId } immediately;
//   the actual rendering happens in the background.
//
// GET /api/admin/charts/job/:id/status
//   Returns the current state of a job: { state, progress, total, errors }.
//   The admin page polls this every couple seconds.
//
// GET /api/admin/charts/job/:id/download
//   Streams the ZIP file. Only works after the job's state is "complete".
//
// DELETE /api/admin/charts/job/:id
//   Cancels and cleans up a job. Optional — jobs auto-clean after 1 hour.
// ----------------------------------------------------------------------------

app.post("/api/admin/charts/start", verifyAuthAPI, requireAdminAPI, (req, res) => {
  ensureChartJobsDir();
  // Refuse if there's already an in-progress job (one at a time).
  for (const job of chartJobs.values()) {
    if (job.state === "running") {
      return res.status(409).json({ error: "A chart export is already in progress.", jobId: job.id });
    }
  }
  const jobId = crypto.randomBytes(8).toString("hex");
  const job = {
    id: jobId,
    state: "running",
    progress: 0,
    total: 0,
    errors: [],
    zipPath: null,
    createdAt: Date.now(),
  };
  chartJobs.set(jobId, job);
  logEvent(req, "admin.charts.start", { jobId });
  // Kick off the worker in the background; don't await it.
  runChartGenerationJob(jobId, req).catch(e => {
    console.error("Chart job error:", e);
    job.state = "error";
    job.error = e.message;
  });
  res.json({ jobId });
});

app.get("/api/admin/charts/job/:id/status", verifyAuthAPI, requireAdminAPI, (req, res) => {
  const job = chartJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found." });
  res.json({
    state: job.state,
    progress: job.progress,
    total: job.total,
    errors: job.errors || [],
    error: job.error || null,
    hasPngFallback: !!job.hasPngFallback,
    pngFallbackCount: job.pngFallbackCount || 0,
    sharpError: job.sharpError || null,
    downloadUrl: job.state === "complete" ? `/api/admin/charts/job/${job.id}/download` : null,
  });
});

app.get("/api/admin/charts/job/:id/download", verifyAuth, requireAdmin, async (req, res) => {
  const job = chartJobs.get(req.params.id);
  if (!job) return res.status(404).send("Job not found.");
  if (job.state !== "complete") return res.status(409).send("Job is not yet complete.");
  if (!job.quarterlyDocxPath || !fs.existsSync(job.quarterlyDocxPath)) return res.status(404).send("Report no longer available.");
  const stamp = new Date().toISOString().slice(0, 10);
  const fname = `CBIR_Quarterly_Charts_${stamp}.docx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
  try {
    res.send(await personalizeDocx(job.quarterlyDocxPath, req.user.email));
  } catch (e) {
    console.error("Personalize download failed:", e.message);
    return res.status(500).send("Failed to prepare report.");
  }
  logEvent(req, "admin.charts.download", { jobId: job.id });
});

app.delete("/api/admin/charts/job/:id", verifyAuthAPI, requireAdminAPI, (req, res) => {
  const job = chartJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found." });
  if (job.state === "running") job.state = "cancelled";
  try { if (job.zipPath && fs.existsSync(job.zipPath)) fs.unlinkSync(job.zipPath); } catch (e) {}
  try { if (job.quarterlyDocxPath && fs.existsSync(job.quarterlyDocxPath)) fs.unlinkSync(job.quarterlyDocxPath); } catch (e) {}
      try { if (job.monthlyDocxPath && fs.existsSync(job.monthlyDocxPath)) fs.unlinkSync(job.monthlyDocxPath); } catch (e) {}
  chartJobs.delete(req.params.id);
  res.json({ ok: true });
});

// ============================================================================
//  Total Construction Activity by Quarter (admin, single ad-hoc chart)
// ============================================================================
//
// A single stacked-bar chart: one bar per quarter, full bar height is
// statewide activity, each stacked segment is one climate zone.
//
// "Activity" here specifically means number of homes, not systems, water
// heaters, or installations — so the basis table is restricted to the
// home-level categories (fenestration, blower_door, insulation,
// all_electric; per TABLE_Y_AXIS_LABELS === "Number of homes"). Among
// those, this picks whichever currently has the most climate-zone-complete
// rows (best coverage for slicing by CZ) and uses its row count as the
// activity count. Re-evaluated on every request since which table is most
// complete can shift as new monthly data lands.
//
// climate_zone is not in any table's SPLIT_BY_WHITELIST (it's a fixed
// reporting dimension here, not a user-selectable split-by), so this
// uses its own dedicated query rather than buildQuery().

function pickMostCompleteTableForActivity() {
  // Restricted to tables that are genuinely one-row-per-home (per
  // TABLE_Y_AXIS_LABELS), so "activity" here means homes, not systems,
  // water heaters, or installations. Excludes hvac (systems),
  // water_heating_combined (water heaters), solar_pv and battery
  // (installations) — a home can have more than one of any of those,
  // which would double-count activity.
  const HOME_LEVEL_TABLES = VISIBLE_TABLES.filter(t => TABLE_Y_AXIS_LABELS[t] === "Number of homes");
  let best = null;
  for (const table of HOME_LEVEL_TABLES) {
    let allCols;
    try { allCols = db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name); }
    catch (e) { continue; }
    if (!allCols.includes(DATE_COL) || !allCols.includes(CLIMATE_COL)) continue;
    let row;
    try {
      row = db.prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN "${CLIMATE_COL}" IS NOT NULL AND TRIM("${CLIMATE_COL}") != '' THEN 1 ELSE 0 END) AS withCZ
        FROM "${table}"
        WHERE "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != ''
          AND (CAST(substr("${DATE_COL}",1,4) AS INTEGER)>2024 OR (CAST(substr("${DATE_COL}",1,4) AS INTEGER)=2024 AND CAST(substr("${DATE_COL}",6,2) AS INTEGER)>=10))
      `).get();
    } catch (e) { continue; }
    if (!row) continue;
    if (!best || row.withCZ > best.withCZ) best = { table, total: row.total, withCZ: row.withCZ };
  }
  return best;
}

function buildConstructionActivityQuery(tableName) {
  const yqExpr = `substr("${DATE_COL}",1,4)||' Q'||CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)`;
  const sortExpr = `substr("${DATE_COL}",1,4)||'-'||CAST(CEIL(CAST(substr("${DATE_COL}",6,2) AS REAL)/3.0) AS INTEGER)`;
  const rows = db.prepare(`
    SELECT ${yqExpr} AS name, ${sortExpr} AS sort_key, TRIM("${CLIMATE_COL}") AS series, COUNT(*) AS cnt
    FROM "${tableName}"
    WHERE "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != ''
      AND (CAST(substr("${DATE_COL}",1,4) AS INTEGER)>2024 OR (CAST(substr("${DATE_COL}",1,4) AS INTEGER)=2024 AND CAST(substr("${DATE_COL}",6,2) AS INTEGER)>=10))
      AND CAST(substr("${DATE_COL}",6,2) AS INTEGER) BETWEEN 1 AND 12
      AND "${CLIMATE_COL}" IS NOT NULL AND TRIM("${CLIMATE_COL}") != ''
    GROUP BY name, series
    ORDER BY sort_key
  `).all();

  const buckets = {}, seriesSet = new Set();
  rows.forEach(r => {
    if (!buckets[r.name]) buckets[r.name] = { name: r.name, sort_key: r.sort_key };
    seriesSet.add(r.series);
    buckets[r.name][r.series] = r.cnt;
  });
  // Climate zones are numeric strings ("1".."16") — sort numerically (not
  // alphabetically) so segment/legend order is CZ1→CZ16, not CZ1, CZ10,
  // CZ11, CZ2... Rows with no climate zone are excluded upstream (in the
  // query's WHERE clause), so there's no catch-all bucket here.
  const series = [...seriesSet].sort((a, b) => {
    const na = parseFloat(a), nb = parseFloat(b);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b));
  });
  const data = Object.values(buckets)
    .sort((a, b) => String(a.sort_key).localeCompare(String(b.sort_key)))
    .map(b => { const e = { name: b.name }; series.forEach(s => { e[s] = b[s] || 0; }); return e; });
  return { data, series };
}

app.get("/api/admin/charts/construction-activity", verifyAuth, requireAdmin, (req, res) => {
  try {
    const best = pickMostCompleteTableForActivity();
    if (!best) return res.status(500).send("No category has both a signature date and climate zone column.");
    const { data, series } = buildConstructionActivityQuery(best.table);
    // Keep the chart readable — last 8 quarters, oldest→newest already.
    const trimmed = data.length > 8 ? data.slice(-8) : data;
    // series is sorted ascending by zone number, and renderChartSvg's stacked
    // mode draws series[0] first (bottom) and stacks upward, so the last
    // series ends up on top. State that explicitly using the actual lowest/
    // highest zone present, rather than assuming every zone 1-16 exists in
    // the data.
    const bottomZone = series[0], topZone = series[series.length - 1];
    const splitByLabel = series.length > 1
      ? `Climate Zone — stacked bottom (CZ${bottomZone}) to top (CZ${topZone})`
      : "Climate Zone";
    const svg = renderChartSvg(
      "Total Construction Activity by Quarter",
      "",
      { data: trimmed, series },
      "stacked",
      splitByLabel,
      "Total Activity (Records)",
      CLIMATE_ZONE_CHART_COLORS
    );
    logEvent(req, "admin.charts.construction-activity", { basisTable: best.table, withCZ: best.withCZ, total: best.total });
    res.set("Content-Type", "image/svg+xml");
    res.set("Content-Disposition", 'attachment; filename="construction_activity_by_quarter.svg"');
    res.send(svg);
  } catch (e) {
    console.error("construction-activity chart error:", e.message);
    res.status(500).send("Failed to generate chart: " + e.message);
  }
});

// ============================================================
// Monthly Report Email — admin-triggered bulk send
// ============================================================
// Same job-tracking pattern as the chart export. Admin POSTs to
// /api/admin/email/start with the chart job ID to use as the attachment
// (must be a completed job with a quarterly docx). The send runs in the
// background; admin polls /api/admin/email/job/:id/status for progress.
//
// Test mode: pass testMode=true to send only to req.user.email, useful
// for previewing the email content before the real blast.

const emailJobs = new Map(); // jobId -> { state, progress, total, errors, recipients, createdAt }
const EMAIL_JOB_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function pruneExpiredEmailJobs() {
  const now = Date.now();
  for (const [id, job] of emailJobs.entries()) {
    if (now - job.createdAt > EMAIL_JOB_TTL_MS) emailJobs.delete(id);
  }
}
setInterval(pruneExpiredEmailJobs, 10 * 60 * 1000).unref?.();

// Query Stripe for the email addresses of all active and trialing subscribers.
// Done as a single bulk operation rather than per-user lookups — for 200
// subscribers, that's 2 API calls (1 page each for active + trialing) rather
// than 200 per-email checks.
async function listActiveSubscriberEmails() {
  const emails = new Set();
  for (const status of ["active", "trialing"]) {
    let starting_after;
    for (let i = 0; i < 100; i++) { // safety cap: 100 pages * 100 = 10,000
      const opts = { status, limit: 100, expand: ["data.customer"] };
      if (starting_after) opts.starting_after = starting_after;
      const page = await stripe.subscriptions.list(opts);
      for (const sub of page.data) {
        const c = sub.customer;
        if (c && typeof c === "object" && c.email) {
          emails.add(c.email.toLowerCase());
        }
      }
      if (!page.has_more) break;
      starting_after = page.data[page.data.length - 1].id;
    }
  }
  return [...emails];
}

// Build the HTML+text body of a monthly report email for a specific
// recipient. Includes the CAN-SPAM compliant footer with the unsubscribe
// link signed for THIS recipient (so the link is single-use per user).
function buildMonthlyReportEmail(recipientEmail, customIntro){
  const unsubToken = signEmailPrefToken(recipientEmail, "monthlyReport");
  const unsubUrl = `${APP_URL}/email-prefs/unsubscribe?token=${encodeURIComponent(unsubToken)}`;
  const prefsUrl = `${APP_URL}/account/preferences`;
  const introBlock = customIntro && customIntro.trim()
    ? customIntro.trim()
    : `The CBIR Data Explorer monthly report is attached. It contains charts for every current data category and split-by attribute, sourced from the latest CHEERS CF2R compliance data.

You can also explore interactive versions of these charts at https://cbir.consol.ws.`;

  const text = `${introBlock}

If you have questions about the data or the report, reply to this email.

—
California Building Industry Research Data Explorer

----------------------------------------------------------------
You're receiving this monthly report because you have an active
CBIR Data Explorer subscription.

Unsubscribe from monthly reports: ${unsubUrl}
Manage email preferences: ${prefsUrl}

California Building Industry Research
1610 R Street, Suite 200
Sacramento, CA 95811
`;

  const html = `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1F193D;max-width:600px;margin:0 auto;padding:24px">
<div style="white-space:pre-line">${escapeHtml(introBlock)}</div>
<p>If you have questions about the data or the report, reply to this email.</p>
<p style="color:#4B5563">&mdash;<br>California Building Industry Research Data Explorer</p>
<hr style="border:none;border-top:1px solid #B8C3CE;margin:24px 0">
<div style="font-size:11px;color:#6B7280;line-height:1.7">
  <p style="margin:0 0 8px 0">You're receiving this monthly report because you have an active CBIR Data Explorer subscription.</p>
  <p style="margin:0 0 8px 0">
    <a href="${unsubUrl}" style="color:#1F193D;text-decoration:underline">Unsubscribe from monthly reports</a>
    &nbsp;&middot;&nbsp;
    <a href="${prefsUrl}" style="color:#1F193D;text-decoration:underline">Manage email preferences</a>
  </p>
  <p style="margin:8px 0 0 0">
    California Building Industry Research<br>
    1610 R Street, Suite 200<br>
    Sacramento, CA 95811
  </p>
</div>
</body></html>`;

  return { text, html };
}

// Send a single monthly report email with one or more docx attachments.
// Uses SendGrid directly (rather than the existing sendEmail() helper)
// because we need to attach binary files, which the helper doesn't support.
//
// attachments: Array of { path, filename } objects. At least one is required.
// Monthly emails always include the Monthly Charts docx; the Quarterly
// Charts docx is added only on quarterly-boundary months (Jan/Apr/Jul/Oct)
// or whenever the admin explicitly checks the "Include Quarterly" box.
async function sendMonthlyReportEmail(recipientEmail, subject, customIntro, attachments) {
  if (!process.env.SENDGRID_API_KEY) {
    throw new Error("SENDGRID_API_KEY is not configured");
  }
  if (!attachments || !attachments.length) {
    throw new Error("At least one attachment is required");
  }
  // Validate all attachment files exist before starting the API call.
  for (const a of attachments) {
    if (!fs.existsSync(a.path)) {
      throw new Error(`Attachment file not found: ${a.path}`);
    }
  }
  const { text, html } = buildMonthlyReportEmail(recipientEmail, customIntro);
  const fromAddr = process.env.EMAIL_FROM || "cbir@consol.org";
  const sgAttachments = attachments.map(a => ({
    content: fs.readFileSync(a.path).toString("base64"),
    filename: a.filename,
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    disposition: "attachment",
  }));
  const body = {
    personalizations: [{ to: [{ email: recipientEmail }] }],
    from: parseFromAddress(fromAddr),
    subject,
    content: [
      { type: "text/plain", value: text },
      { type: "text/html",  value: html  },
    ],
    attachments: sgAttachments,
    tracking_settings: { click_tracking: { enable: false } },
  };
  const resp = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.SENDGRID_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`SendGrid API ${resp.status}: ${errText}`);
  }
}

// Parse "Display Name <email@x>" or plain "email@x" into SendGrid's format.
function parseFromAddress(s) {
  const m = String(s).trim().match(/^(.+?)\s*<\s*([^>\s]+)\s*>$/);
  if (m) return { email: m[2], name: m[1] };
  return { email: String(s).trim() };
}

// POST /api/admin/email/start-monthly-report
// Body: { chartJobId, subject, intro (optional), testMode (optional bool), includeQuarterly (optional bool) }
app.post("/api/admin/email/start-monthly-report", verifyAuthAPI, requireAdminAPI, async (req, res) => {
  const { chartJobId, subject, intro } = req.body || {};
  const testMode = !!(req.body && req.body.testMode);
  // Quarterly attachment is opt-in. The admin UI auto-suggests including
  // it on Jan/Apr/Jul/Oct (months after a quarter ends), but the admin
  // can override either way per send.
  const includeQuarterly = !!(req.body && req.body.includeQuarterly);

  // Validate inputs.
  if (!chartJobId) return res.status(400).json({ error: "chartJobId is required" });
  if (!subject || typeof subject !== "string" || !subject.trim()) {
    return res.status(400).json({ error: "subject is required" });
  }
  const chartJob = chartJobs.get(chartJobId);
  if (!chartJob) return res.status(404).json({ error: "Chart job not found" });
  if (chartJob.state !== "complete") return res.status(409).json({ error: "Chart job is not complete" });
  // Monthly docx is mandatory — every monthly email needs it.
  // Charts export now only produces the quarterly docx, so it is the main attachment.
  const mainDocPath = (chartJob.monthlyDocxPath && fs.existsSync(chartJob.monthlyDocxPath))
    ? chartJob.monthlyDocxPath : chartJob.quarterlyDocxPath;
  const mainIsQuarterly = mainDocPath === chartJob.quarterlyDocxPath;
  if (!mainDocPath || !fs.existsSync(mainDocPath)) {
    return res.status(409).json({ error: "Chart job has no docx to attach. Generate a fresh chart export." });
  }

  // Build the attachments list. Date stamp goes in the filename so
  // subscribers can tell which month/quarter they're looking at without
  // opening the doc.
  const stamp = new Date().toISOString().slice(0, 10);
  const attachments = [
    { path: mainDocPath, filename: mainIsQuarterly ? `CBIR_Quarterly_Charts_${stamp}.docx` : `CBIR_Monthly_Charts_${stamp}.docx` },
  ];
  if (includeQuarterly && !mainIsQuarterly && chartJob.quarterlyDocxPath && fs.existsSync(chartJob.quarterlyDocxPath)) {
    attachments.push({ path: chartJob.quarterlyDocxPath, filename: `CBIR_Quarterly_Charts_${stamp}.docx` });
  }

  // Don't start a second send while one is in progress.
  for (const j of emailJobs.values()) {
    if (j.state === "running") {
      return res.status(409).json({ error: "Another email send is already in progress.", jobId: j.id });
    }
  }

  // Build the recipient list.
  let recipients;
  try {
    if (testMode) {
      // Test mode: only to the requesting admin.
      recipients = [req.user.email];
    } else {
      // Real send: active Stripe subscribers whose emailPreferences.monthlyReport is not false.
      const subscriberEmails = await listActiveSubscriberEmails();
      const users = loadUsers();
      recipients = subscriberEmails.filter(email => {
        const u = users[email];
        // Require: user record exists AND email verified AND not opted out.
        if (!u) return false;
        if (!u.emailVerified) return false;
        if (u.emailPreferences && u.emailPreferences.monthlyReport === false) return false;
        return true;
      });
    }
  } catch (e) {
    console.error("Failed to build recipient list:", e);
    return res.status(500).json({ error: `Failed to build recipient list: ${e.message}` });
  }

  if (recipients.length === 0) {
    return res.status(400).json({ error: "No eligible recipients found." });
  }

  const jobId = crypto.randomBytes(8).toString("hex");
  const job = {
    id: jobId,
    state: "running",
    progress: 0,
    total: recipients.length,
    errors: [],
    testMode,
    createdAt: Date.now(),
    subject: subject.trim(),
    includeQuarterly,
  };
  emailJobs.set(jobId, job);
  logEvent(req, "admin.email.start-monthly-report", { jobId, total: recipients.length, testMode, includeQuarterly });

  // Run the send in the background. Don't await.
  (async () => {
    for (const recipient of recipients) {
      if (job.state === "cancelled") break;
      try {
        // Personalized copy of each docx for this recipient.
        const tmpFiles = [];
        try {
          const personal = [];
          for (const a of attachments) {
            const buf = await personalizeDocx(a.path, recipient);
            const tmp = path.join(CHART_JOBS_DIR, `${jobId}_${crypto.randomBytes(6).toString("hex")}.docx`);
            fs.writeFileSync(tmp, buf);
            tmpFiles.push(tmp);
            personal.push({ path: tmp, filename: a.filename });
          }
          await sendMonthlyReportEmail(recipient, subject.trim(), intro, personal);
        } finally {
          for (const t of tmpFiles) { try { fs.unlinkSync(t); } catch (e) {} }
        }
        logEvent({user:{email:recipient}}, "email.monthly-report.send", { jobId, includeQuarterly }, { success: true });
      } catch (e) {
        console.error(`Failed to send to ${recipient}:`, e.message);
        job.errors.push({ recipient, error: e.message });
        logEvent({user:{email:recipient}}, "email.monthly-report.send", { jobId, error: e.message }, { success: false });
      }
      job.progress++;
      // Throttle: 10 emails per second (well under SendGrid's limits).
      await new Promise(r => setTimeout(r, 100));
    }
    job.state = "complete";
  })().catch(e => {
    console.error("Email job error:", e);
    job.state = "error";
    job.error = e.message;
  });

  res.json({ jobId, total: recipients.length });
});

// GET /api/admin/email/job/:id/status
app.get("/api/admin/email/job/:id/status", verifyAuthAPI, requireAdminAPI, (req, res) => {
  const job = emailJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found." });
  res.json({
    state: job.state,
    progress: job.progress,
    total: job.total,
    errors: job.errors,
    error: job.error || null,
    testMode: job.testMode,
    subject: job.subject,
  });
});

// =====================================================
// getDataFreshness — staleness check before email send
// =====================================================
//
// Compares the database's most recent signature_date against what we
// would expect given today's date. Two staleness checks are made:
//
//   monthlyStale:    true if the latest month present in the data is NOT
//                    the calendar month immediately before "now". E.g.,
//                    on April 15 we expect data for March; if the latest
//                    month is February, monthlyStale = true.
//
//   quarterlyStale:  true if the latest complete quarter present in the
//                    data is NOT the calendar quarter immediately before
//                    "now". E.g., on April 15 we expect Q1 (Jan-Mar);
//                    if the latest quarter present is Q4 of the prior
//                    year, quarterlyStale = true.
//
// "Present in the data" means the maximum signature_date across all
// VISIBLE_TABLES. We use the max across tables (not per-table) because
// the latest data refresh updates all of them together — if any single
// table has data through March, the data refresh ran for March.
//
// This is a check, not a hard block. The admin sees the result and
// chooses whether to proceed.
function getDataFreshness() {
  // Find the latest signature_date across all visible tables.
  let latestDate = null;
  for (const table of VISIBLE_TABLES) {
    try {
      const row = db.prepare(`SELECT MAX(substr("${DATE_COL}", 1, 10)) AS d FROM "${table}" WHERE "${DATE_COL}" IS NOT NULL AND "${DATE_COL}" != ''`).get();
      if (row && row.d && (!latestDate || row.d > latestDate)) {
        latestDate = row.d;
      }
    } catch (e) {
      // Table doesn't exist or query failed; skip silently
    }
  }
  if (!latestDate) {
    return { hasData: false };
  }
  // Parse YYYY-MM-DD into year/month numbers
  const dataYear = parseInt(latestDate.slice(0, 4), 10);
  const dataMonth = parseInt(latestDate.slice(5, 7), 10); // 1-12
  const dataQuarter = Math.ceil(dataMonth / 3); // 1-4

  // What month/quarter SHOULD the data cover, given today?
  const now = new Date();
  const nowYear = now.getFullYear();
  const nowMonth = now.getMonth() + 1; // 1-12
  // Expected latest month = month immediately before current.
  // If current is January, expected is December of previous year.
  let expectedYear = nowYear;
  let expectedMonth = nowMonth - 1;
  if (expectedMonth === 0) { expectedMonth = 12; expectedYear = nowYear - 1; }
  // Expected latest quarter = quarter immediately before current.
  // If current quarter is 1, expected is Q4 of previous year.
  const nowQuarter = Math.ceil(nowMonth / 3); // 1-4
  let expectedQuarterYear = nowYear;
  let expectedQuarter = nowQuarter - 1;
  if (expectedQuarter === 0) { expectedQuarter = 4; expectedQuarterYear = nowYear - 1; }

  // Compare. A simple lexical comparison of year+month strings works
  // because they sort chronologically.
  const dataYM = `${dataYear}-${String(dataMonth).padStart(2, "0")}`;
  const expectedYM = `${expectedYear}-${String(expectedMonth).padStart(2, "0")}`;
  const monthlyStale = dataYM < expectedYM;

  const dataYQ = `${dataYear}-Q${dataQuarter}`;
  const expectedYQ = `${expectedQuarterYear}-Q${expectedQuarter}`;
  // Quarterly comparison needs to account for year+quarter together;
  // compare numerically.
  const dataQRank = dataYear * 4 + dataQuarter;
  const expectedQRank = expectedQuarterYear * 4 + expectedQuarter;
  const quarterlyStale = dataQRank < expectedQRank;

  return {
    hasData: true,
    latestDate,
    dataLatestMonth: dataYM,
    dataLatestQuarter: dataYQ,
    expectedLatestMonth: expectedYM,
    expectedLatestQuarter: expectedYQ,
    monthlyStale,
    quarterlyStale,
  };
}

// GET /api/admin/email/data-freshness
// Returns whether the database's latest data is fresh enough for the
// monthly and/or quarterly send. The admin UI calls this before showing
// the send dialog so the admin sees a warning if data is stale before
// they bother filling out subject/intro.
app.get("/api/admin/email/data-freshness", verifyAuthAPI, requireAdminAPI, (req, res) => {
  try {
    const result = getDataFreshness();
    res.json(result);
  } catch (e) {
    console.error("getDataFreshness failed:", e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/admin/email/preview-recipients
// Returns the list of recipients that would receive the email right now,
// without actually sending. Useful for the admin to verify the audience
// before pressing send.
app.get("/api/admin/email/preview-recipients", verifyAuthAPI, requireAdminAPI, async (req, res) => {
  try {
    const subscriberEmails = await listActiveSubscriberEmails();
    const users = loadUsers();
    const eligible = [];
    const ineligible = [];
    for (const email of subscriberEmails) {
      const u = users[email];
      if (!u) { ineligible.push({ email, reason: "no user record" }); continue; }
      if (!u.emailVerified) { ineligible.push({ email, reason: "email not verified" }); continue; }
      if (u.emailPreferences && u.emailPreferences.monthlyReport === false) {
        ineligible.push({ email, reason: "opted out" });
        continue;
      }
      eligible.push(email);
    }
    res.json({ eligible, ineligible, eligibleCount: eligible.length, ineligibleCount: ineligible.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/admin/email/job/:id", verifyAuthAPI, requireAdminAPI, (req, res) => {
  const job = emailJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found." });
  if (job.state === "running") job.state = "cancelled";
  emailJobs.delete(req.params.id);
  res.json({ ok: true });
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
  if(!email||!email.includes("@")){logEvent(req,"auth.failed",{reason:"invalid-email",email},{success:false});return res.redirect("/login?error=invalid-email");}
  if(!password){logEvent(req,"auth.failed",{reason:"missing-password",email},{success:false});return res.redirect("/login?error=missing-password&email="+encodeURIComponent(email));}
  try{const users=loadUsers(),user=users[email];if(!user){logEvent(req,"auth.failed",{reason:"no-account",email},{success:false});return res.redirect("/login?error=no-account&email="+encodeURIComponent(email));}
  if(!verifyPassword(password,user.password)){logEvent(req,"auth.failed",{reason:"wrong-password",email},{success:false});return res.redirect("/login?error=wrong-password&email="+encodeURIComponent(email));}
  // Lazy password-hash migration: if this user's hash uses an older
  // algorithm (e.g., the legacy PBKDF2 format), rehash with the current
  // algorithm (scrypt) and persist. Failures are logged but don't block
  // login — they'll get another chance next time.
  if(needsRehash(user.password)){
    try{
      user.password=hashPassword(password);
      users[email]=user;
      saveUsers(users);
      console.log(`Migrated password hash for ${email} to scrypt`);
    }catch(e){
      console.error(`Failed to migrate password hash for ${email}:`,e.message);
    }
  }
  if(user.emailVerified===false){logEvent(req,"auth.failed",{reason:"not-verified",email},{success:false});return res.redirect("/login?error=not-verified&email="+encodeURIComponent(email));}
  // Test-account bypass: accounts manually flagged with isTestAccount: true
  // AND using the reserved test email domain skip the Stripe subscription
  // check entirely. The double check (flag + domain) is intentional defense
  // in depth — even if the flag somehow got set on a real user, the domain
  // restriction blocks the bypass. The bypass never grants admin; admin is
  // determined separately via ADMIN_EMAILS. Test logins are logged as a
  // distinct event so they're easy to spot in admin audit views.
  if(user.isTestAccount===true&&email.endsWith("@cbir-test.local")){
    const testTier="pro_test";
    res.cookie("session",createToken(email,null,user.passwordVersion||0,testTier),sessionCookieOptions());
    logEvent({...req,user:{email,tier:testTier}},"auth.test_account_login",{tier:testTier},{success:true});
    return res.redirect("/");
  }
  // Admin bypass: any email on ADMIN_EMAILS gets Pro tier regardless of
  // Stripe subscription status. Lets admins log in even if their Stripe
  // subscription lapses, and ensures admins always have full feature
  // access. The bypass is keyed on the ADMIN_EMAILS env var, so revoking
  // admin in that var also revokes this bypass at next deploy.
  if(isAdminEmail(email)){
    // Best-effort: still fetch their Stripe customer ID so /manage works,
    // but don't fail login if Stripe is down or they have no customer.
    let customerId=null;
    try{
      const sub=await checkActiveSubscription(email);
      customerId=sub.customerId;
    }catch(e){
      console.warn("Stripe lookup failed for admin",email,":",e.message);
    }
    res.cookie("session",createToken(email,customerId,user.passwordVersion||0,"pro"),sessionCookieOptions());
    logEvent({...req,user:{email,tier:"pro"}},"auth.admin_login",{tier:"pro"},{success:true});
    return res.redirect("/");
  }
  const{active,customerId,tier}=await checkActiveSubscription(email);
  if(active){
    res.cookie("session",createToken(email,customerId,user.passwordVersion||0,tier),sessionCookieOptions());
    // Synthesize a req.user-like for logging since the login response is what creates the session
    logEvent({...req,user:{email,tier}},"auth.login",{tier},{success:true});
    return res.redirect("/");
  }
  logEvent(req,"auth.failed",{reason:"no-subscription",email},{success:false});
  return res.redirect("/login?error=no-subscription&email="+encodeURIComponent(email));
  }catch(e){console.error("Login error:",e.message);logEvent(req,"auth.failed",{reason:"server-error",email,error:e.message},{success:false});return res.redirect("/login?error=server-error");}
});
app.get("/register",(req,res)=>{res.send(registerPage(req.query.error,req.query.email));});
app.get("/tos",(req,res)=>{res.send(tosPage());});
// Standalone refund policy page. Same content as TOS Section 5.2/5.3, exposed
// at a dedicated URL so it can be linked from footers, the checkout button,
// and shared in support emails without sending users to the full TOS.
app.get("/refund-policy",(req,res)=>{res.send(refundPolicyPage());});

// =================================================================
// Email preferences: unsubscribe tokens and user-facing preferences
// =================================================================
//
// signEmailPrefToken() creates a single-purpose JWT that authorizes
// modifying a specific preference for a specific user. Tokens are
// long-lived (1 year) because users routinely click unsubscribe links
// from emails months after they were sent. Each token encodes the
// email and the preference key — modifying one key requires its own
// token, so a compromised unsubscribe token can't be repurposed to
// (e.g.) toggle billing notifications.
function signEmailPrefToken(email, prefKey){
  return jwt.sign(
    { sub: email.toLowerCase(), prefKey, purpose: "email-pref" },
    JWT_SECRET,
    { expiresIn: "365d" }
  );
}
function verifyEmailPrefToken(token){
  try {
    const p = jwt.verify(token, JWT_SECRET);
    if (p.purpose !== "email-pref") return null;
    if (!p.sub || !p.prefKey) return null;
    return { email: p.sub, prefKey: p.prefKey };
  } catch(e) {
    return null;
  }
}

// GET /email-prefs/unsubscribe?token=...
// Single-click unsubscribe. No login required (the token IS the auth).
// Shows a confirmation page after the change is applied so users have
// feedback that the action worked. Idempotent — clicking multiple
// times has no additional effect.
app.get("/email-prefs/unsubscribe", tokenLimiter, (req, res) => {
  const token = (req.query.token || "").trim();
  const decoded = verifyEmailPrefToken(token);
  if (!decoded) {
    return res.status(400).send(emailPrefStatusPage({
      ok: false,
      title: "Invalid unsubscribe link",
      message: "This unsubscribe link is invalid or expired. If you'd like to manage your email preferences, please log in and visit /account/preferences."
    }));
  }
  const users = loadUsers();
  const user = users[decoded.email];
  if (!user) {
    // Account no longer exists; treat as already-unsubscribed for the user's
    // sake. Don't reveal whether the email is in our system.
    return res.send(emailPrefStatusPage({
      ok: true,
      title: "Unsubscribed",
      message: "You will no longer receive monthly reports."
    }));
  }
  if (!user.emailPreferences) user.emailPreferences = {};
  user.emailPreferences[decoded.prefKey] = false;
  user.emailPreferences.unsubscribedAt = new Date().toISOString();
  saveUsers(users);
  logEvent({user:{email:decoded.email}}, "email.unsubscribe", { prefKey: decoded.prefKey }, { success: true });
  // verificationEmails is a special case: the recipient may not have (or
  // want) an account, so there's no "log in and visit your preferences
  // page" to point them to, and the account may be permanently stuck
  // unverified until support intervenes. Password resets and billing
  // emails are unaffected either way.
  const message = decoded.prefKey === "verificationEmails"
    ? "You will no longer receive verification emails for this address. If someone was repeatedly signing you up without your consent, this should stop it. Password reset and billing emails are unaffected. If you'd like to register for an account in the future, contact cbir@consol.org to have this lifted."
    : `You will no longer receive ${prefKeyDisplayName(decoded.prefKey)}. You'll still receive essential account emails (verification, password resets, billing). To re-enable, log in and visit your preferences page.`;
  res.send(emailPrefStatusPage({
    ok: true,
    title: "Unsubscribed",
    message
  }));
});

function prefKeyDisplayName(key){
  if (key === "monthlyReport") return "monthly report emails";
  if (key === "verificationEmails") return "verification emails";
  return "those emails";
}

// GET /account/preferences — logged-in user preferences page
app.get("/account/preferences", verifyAuth, (req, res) => {
  const users = loadUsers();
  const user = users[req.user.email];
  if (!user) return res.redirect("/login");
  const prefs = user.emailPreferences || { monthlyReport: true };
  res.send(emailPreferencesPage(req.user.email, prefs, req.query.saved === "1"));
});

// POST /account/preferences — save changes
app.post("/account/preferences", verifyAuth, (req, res) => {
  const users = loadUsers();
  const user = users[req.user.email];
  if (!user) return res.redirect("/login");
  if (!user.emailPreferences) user.emailPreferences = {};
  // Form fields are checkboxes — "on" if checked, missing if not.
  // Boolean conversion: only "on" / "true" / "1" count as true.
  const monthlyReport = ["on","true","1"].includes(String(req.body.monthly_report || "").toLowerCase());
  user.emailPreferences.monthlyReport = monthlyReport;
  saveUsers(users);
  logEvent(req, "email.preferences.update", { monthlyReport }, { success: true });
  res.redirect("/account/preferences?saved=1");
});

// ============= email-pref related page templates =============

function emailPrefStatusPage({ ok, title, message }){
  const color = ok ? "var(--accent-active)" : "var(--danger)";
  // Show two buttons on success: a primary "Back to log in" and a secondary
  // "Re-enable" link to the preferences page (requires login). On error, just
  // the Back to log in button.
  const buttons = ok
    ? `<a href="/account/preferences" class="btn btn-primary" style="text-decoration:none;display:inline-block;margin-right:8px">Re-enable in preferences</a><a href="/login" style="display:inline-block;padding:11px 18px;border:1px solid var(--border);border-radius:6px;text-decoration:none;color:var(--text)">Back to log in</a>`
    : `<a href="/login" class="btn btn-primary" style="text-decoration:none;display:inline-block">Back to log in</a>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${escapeHtml(title)} &mdash; California Building Industry Research Data Explorer</title><style>${PS}.status-card{text-align:center}.status-icon{font-size:36px;color:${color};margin-bottom:12px}.status-title{font-size:22px;font-weight:700;color:var(--text);margin:0 0 12px 0}.status-body{font-size:14px;color:var(--text-sec);line-height:1.6;margin-bottom:18px}</style></head><body><div class="card status-card"><div class="status-icon">${ok ? "&#x2713;" : "&#x2715;"}</div><div class="status-title">${escapeHtml(title)}</div><div class="status-body">${escapeHtml(message)}</div>${buttons}</div></body></html>`;
}

function emailPreferencesPage(email, prefs, justSaved){
  const monthlyChecked = prefs.monthlyReport === false ? "" : "checked";
  const savedBanner = justSaved ? '<div class="msg msg-success">Preferences saved.</div>' : '';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Email Preferences &mdash; California Building Industry Research Data Explorer</title><style>${PS}.pref-row{display:flex;align-items:flex-start;gap:10px;margin:14px 0;padding:12px;background:rgba(31,25,61,.04);border-radius:6px}.pref-row input[type=checkbox]{margin-top:3px;flex-shrink:0;width:18px;height:18px;accent-color:var(--accent-active)}.pref-row-content{flex:1;text-align:left}.pref-row-title{font-weight:600;color:var(--text);font-size:14px;margin-bottom:3px}.pref-row-desc{font-size:12px;color:var(--text-sec);line-height:1.5}.always-on{opacity:.6}.always-on-badge{display:inline-block;font-size:10px;background:var(--accent-active);color:#fff;padding:2px 6px;border-radius:3px;margin-left:6px;text-transform:uppercase;letter-spacing:.03em;vertical-align:middle}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Email Preferences</h1><p class="sub">Manage which emails you receive at ${escapeHtml(email)}</p>${savedBanner}<form method="POST" action="/account/preferences">

  <div class="pref-row">
    <input type="checkbox" name="monthly_report" id="monthly_report" ${monthlyChecked} />
    <div class="pref-row-content">
      <label for="monthly_report" class="pref-row-title">Monthly data report</label>
      <div class="pref-row-desc">A bulk chart export delivered around the start of each month, showing trends across all available data categories. Sent only while your subscription is active.</div>
    </div>
  </div>

  <div class="pref-row always-on">
    <input type="checkbox" checked disabled />
    <div class="pref-row-content">
      <span class="pref-row-title">Account &amp; billing emails<span class="always-on-badge">Required</span></span>
      <div class="pref-row-desc">Verification, password reset, payment receipts, subscription changes. These can't be turned off while your subscription is active.</div>
    </div>
  </div>

  <button class="btn btn-primary" style="margin-top:18px">Save preferences</button>
</form>
<div class="divider"><span></span></div>
<a href="/account">Back to account</a>
</div></div></body></html>`;
}
app.get("/verify-sent",(req,res)=>{res.send(verifySentPage(req.query.email,req.query.resent));});

// =====================================================
// /checkout-success — auto-login after Stripe Checkout
// =====================================================
//
// Stripe redirects here after a successful checkout with ?session_id={ID}.
// We verify the session with Stripe (server-to-server, so we don't trust
// the URL alone), confirm payment succeeded, identify the customer, then
// issue a session cookie and redirect them straight into the app.
//
// The verification with Stripe is what makes this safe. The session_id is
// generated by Stripe and only valid if it corresponds to a real, paid
// checkout. We never trust query-string data alone to grant access.
//
// On any failure (missing session_id, invalid session, unpaid, no matching
// user account, etc.), we fall back gracefully to the login page with the
// success banner, so the user can manually log in.
app.get("/checkout-success", tokenLimiter, async (req, res) => {
  const sessionId = (req.query.session_id || "").trim();
  if (!sessionId) {
    return res.redirect("/login?success=subscribed");
  }

  let session;
  try {
    // Retrieve the session from Stripe with customer expansion so we have
    // their email even if the customer object hasn't been linked locally yet
    // (e.g., the webhook hasn't processed `checkout.session.completed`).
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["customer"],
    });
  } catch (e) {
    console.error(`/checkout-success: failed to retrieve session ${sessionId}:`, e.message);
    return res.redirect("/login?success=subscribed");
  }

  // The session must be paid AND tied to a subscription mode. Anything else
  // and we don't auto-login — fall back to the manual login banner.
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
    console.log(`/checkout-success: session ${sessionId} payment_status=${session.payment_status}; not auto-logging in`);
    return res.redirect("/login?success=subscribed");
  }

  // Extract the email from the session. Customer-details is most reliable
  // (set by Stripe at checkout); we also fall back to the expanded customer
  // object's email as a secondary source.
  const email = (
    (session.customer_details && session.customer_details.email) ||
    (session.customer && session.customer.email) ||
    ""
  ).toLowerCase().trim();

  if (!email) {
    console.error(`/checkout-success: session ${sessionId} has no email`);
    return res.redirect("/login?success=subscribed");
  }

  const customerId = (typeof session.customer === "object" && session.customer)
    ? session.customer.id
    : session.customer;
  if (!customerId) {
    console.error(`/checkout-success: session ${sessionId} has no customer ID`);
    return res.redirect("/login?success=subscribed");
  }

  // Find the matching local user record. The user MUST already exist
  // because our flow requires registration + email verification BEFORE
  // checkout. If somehow we don't find them, fail gracefully.
  const users = loadUsers();
  if (!users[email]) {
    console.error(`/checkout-success: no local user for ${email} (session ${sessionId})`);
    return res.redirect("/login?success=subscribed");
  }

  // Optimistically link stripeCustomerId to the user record so the session
  // we issue has the right customer ID in its JWT. The webhook may also
  // do this independently (idempotent — same value either way).
  users[email].stripeCustomerId = customerId;
  users[email].subscriptionUpdatedAt = new Date().toISOString();
  saveUsers(users);

  const passwordVersion = users[email].passwordVersion || 0;
  res.cookie("session", createToken(email, customerId, passwordVersion, "pro"), sessionCookieOptions());

  logEvent({ user: { email } }, "checkout.auto-login", {
    sessionId,
    customerId,
  }, { success: true });

  console.log(`/checkout-success: auto-logged-in ${email} after checkout session ${sessionId}`);
  // Send them straight into the app, not to /login.
  res.redirect("/");
});

app.get("/verify",tokenLimiter,async(req,res)=>{
  const token=(req.query.token||"").trim();
  if(!token)return res.redirect("/login?error=bad-verify-link");
  const users=loadUsers();
  const entry=Object.entries(users).find(([,u])=>u.verifyToken===token);
  if(!entry)return res.redirect("/login?error=bad-verify-link");
  const[email,user]=entry;
  if(user.verifyExpiresAt&&new Date(user.verifyExpiresAt).getTime()<Date.now())return res.redirect("/verify-expired?email="+encodeURIComponent(email));
  user.emailVerified=true;
  user.emailVerifiedAt=new Date().toISOString();
  // Mint a one-time plan-selection token. Lives for 30 minutes from email
  // verification — long enough for the user to read the plan options without
  // creating an indefinite token that could be reused later.
  const planToken=crypto.randomBytes(32).toString("hex");
  user.planSelectionToken=planToken;
  user.planSelectionExpiresAt=new Date(Date.now()+30*60*1000).toISOString();
  delete user.verifyToken;
  delete user.verifyExpiresAt;
  delete user.pendingTier;
  saveUsers(users);
  logEvent(req,"auth.verify",{email},{success:true});
  res.redirect(`/choose-plan?token=${planToken}`);
});
app.get("/verify-expired",(req,res)=>{res.send(verifyExpiredPage(req.query.email));});

// Helper: look up a user by their planSelectionToken. Returns null if the
// token is missing, unknown, or expired. Centralizes the lookup so both
// the GET (render the page) and POST (open Checkout) paths use the same
// validation logic.
function findUserByPlanToken(token){
  if(!token||typeof token!=="string")return null;
  const users=loadUsers();
  const entry=Object.entries(users).find(([,u])=>u.planSelectionToken===token);
  if(!entry)return null;
  const[email,user]=entry;
  if(user.planSelectionExpiresAt&&new Date(user.planSelectionExpiresAt).getTime()<Date.now())return null;
  return{email,user};
}

// GET /choose-plan — renders the plan-selection page. Reached via the
// redirect from /verify after a successful email verification. Requires
// a valid planSelectionToken in the query string.
app.get("/choose-plan",(req,res)=>{
  const token=(req.query.token||"").trim();
  const lookup=findUserByPlanToken(token);
  if(!lookup)return res.redirect("/login?error=bad-plan-link");
  res.send(choosePlanPage(req.query.error,req.query.plan,req.query.promo,token,lookup.email));
});

// POST /choose-plan — handles the plan-selection form submission. Validates
// the token, validates the promo code (if any), creates a Stripe Checkout
// session, and redirects the user there. On success the planSelectionToken
// is consumed (deleted) so it can't be reused.
app.post("/choose-plan",tokenLimiter,async(req,res)=>{
  const token=(req.body.token||"").trim();
  const lookup=findUserByPlanToken(token);
  if(!lookup)return res.redirect("/login?error=bad-plan-link");
  const{email,user}=lookup;
  const planKey=resolvePlan(req.body.plan);
  const promoCode=(req.body.promo_code||"").trim();
  // Validate promo code if provided. Bad codes bounce back to the form
  // with the user's plan + code preserved so they can fix it.
  if(promoCode){
    const v=await validatePromoCode(promoCode);
    if(!v.ok&&v.reason!=="lookup-error"&&v.reason!=="stripe-unavailable"){
      return res.redirect(`/choose-plan?token=${encodeURIComponent(token)}&error=bad-promo&plan=${encodeURIComponent(planKey)}&promo=${encodeURIComponent(promoCode)}`);
    }
  }
  try{
    const priceId=PLAN_CATALOG[planKey].priceId();
    const sessionArgs={
      mode:"subscription",
      payment_method_types:["card"],
      customer_email:email,
      line_items:[{price:priceId,quantity:1}],
      success_url:`${APP_URL}/checkout-success?session_id={CHECKOUT_SESSION_ID}`,
      // Cancel returns the user to the plan picker WITH their token still
      // valid, so they can pick a different plan / change promo code.
      // The token expires naturally via planSelectionExpiresAt.
      cancel_url:`${APP_URL}/choose-plan?token=${encodeURIComponent(token)}&plan=${encodeURIComponent(planKey)}${promoCode?"&promo="+encodeURIComponent(promoCode):""}`,
      custom_text:{
        submit:{message:`Subscriptions are non-refundable. See our [Refund Policy](${APP_URL}/refund-policy) for details.`}
      },
    };
    if(promoCode){
      const v=await validatePromoCode(promoCode);
      if(v.ok)sessionArgs.discounts=[{promotion_code:v.promotionCodeId}];
      else sessionArgs.allow_promotion_codes=true;
    }else{
      sessionArgs.allow_promotion_codes=true;
    }
    const session=await stripe.checkout.sessions.create(sessionArgs);
    // NOTE: Token is NOT consumed here. Stripe Checkout may bounce the user
    // back via cancel_url and they need to pick again. The token expires
    // on its own when planSelectionExpiresAt is reached, so we don't leak
    // it indefinitely.
    logEvent(req,"checkout.create",{email,plan:planKey,hasPromoCode:!!promoCode},{success:true});
    res.redirect(303,session.url);
  }catch(e){
    console.error("Checkout from choose-plan failed:",e.message);
    res.redirect(`/choose-plan?token=${encodeURIComponent(token)}&error=checkout-failed&plan=${encodeURIComponent(planKey)}${promoCode?"&promo="+encodeURIComponent(promoCode):""}`);
  }
});
app.post("/resend-verification",authLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase();
  const users=loadUsers();
  const user=users[email];
  if(!user||user.emailVerified)return res.redirect("/login?error=already-verified&email="+encodeURIComponent(email));
  // If this address opted out of verification emails (via the "Stop these
  // emails" link -- almost certainly someone being harassed by repeated
  // registration attempts that aren't theirs), silently skip sending but
  // still show the normal "sent" page. Responding identically either way
  // prevents using this endpoint as an oracle to probe which addresses are
  // suppressed.
  if(user.emailPreferences && user.emailPreferences.verificationEmails === false){
    logEvent(req,"auth.resend-verification.suppressed",{email},{success:true});
    return res.redirect("/verify-sent?resent=1&email="+encodeURIComponent(email));
  }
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
  user.password=hashPassword(password);
  user.passwordVersion=(user.passwordVersion||0)+1;
  user.passwordChangedAt=new Date().toISOString();
  delete user.resetToken;
  delete user.resetExpiresAt;
  saveUsers(users);
  res.redirect("/login?success=password-reset&email="+encodeURIComponent(email));
});
app.post("/register",registerLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase(),password=req.body.password||"",confirm=req.body.confirm||"";
  const tosAccepted=req.body.accept_tos==="on"||req.body.accept_tos==="true"||req.body.accept_tos==="1";
  // Helper that preserves the email when redirecting back on validation
  // errors. Plan and promo code are no longer captured here — they're
  // collected after email verification on /choose-plan.
  const back = (err) => `/register?error=${err}&email=${encodeURIComponent(email)}`;
  const captchaOk = await verifyTurnstileToken(req.body["cf-turnstile-response"], req.ip);
  if(!captchaOk) return res.redirect(back("captcha-failed"));
  if(!email||!email.includes("@"))return res.redirect("/register?error=invalid-email");
  const domain=email.split("@")[1]||"";
  // If the allowlist is empty, registration is open to any email. Otherwise
  // the email must match either an allowed domain or be in the explicit list.
  const allowlistInUse = ALLOWED_EMAIL_DOMAINS.length > 0 || ALLOWED_EMAIL_ADDRESSES.length > 0;
  const allowed = !allowlistInUse || ALLOWED_EMAIL_DOMAINS.includes(domain) || ALLOWED_EMAIL_ADDRESSES.includes(email);
  if(!allowed)return res.redirect(back("bad-domain"));
  if(password.length<8)return res.redirect(back("short-password"));
  if(password!==confirm)return res.redirect(back("mismatch"));
  if(!tosAccepted)return res.redirect(back("no-tos"));
  const users=loadUsers();
  const existing=users[email];
  // If account exists and is already verified, tell them to log in
  if(existing&&existing.emailVerified)return res.redirect("/login?error=already-registered&email="+encodeURIComponent(email));
  // If account exists but unverified, overwrite password/TOS and resend verification
  const now=new Date().toISOString();
  const token=crypto.randomBytes(32).toString("hex");
  // Carry forward an existing opt-out so repeated /register submissions for
  // an address that already asked to stop verification emails (see
  // "Stop these emails" link in sendVerificationEmail) can't re-enable it.
  const verificationSuppressed = !!(existing && existing.emailPreferences && existing.emailPreferences.verificationEmails === false);
  users[email]={
    password:hashPassword(password),
    created:existing?existing.created:now,
    tosAcceptedAt:now,
    tosVersion:TOS_VERSION,
    emailVerified:false,
    verifyToken:token,
    verifyExpiresAt:new Date(Date.now()+24*60*60*1000).toISOString(),
    pendingTier:"pro",
    // Email preferences: monthlyReport defaults to true so new subscribers
    // get the monthly bulk export sent to them. verificationEmails defaults
    // to true (send normally) but can be permanently opted out via the
    // "Stop these emails" link -- an anti-harassment measure for people
    // whose address is being repeatedly entered into this form by someone
    // else. Password reset and billing emails are NOT controlled by this --
    // those always go through regardless of preferences, per CAN-SPAM
    // (transactional/relationship messages are exempt from opt-out rules).
    // Existing users get this field backfilled by ensureEmailPreferences()
    // on the first read of their record.
    emailPreferences:existing&&existing.emailPreferences ? existing.emailPreferences : { monthlyReport: true, verificationEmails: true },
  };
  saveUsers(users);
  // If this address opted out, skip the send but respond identically to a
  // normal registration so the endpoint can't be used to probe which
  // addresses are suppressed.
  if(!verificationSuppressed){
    try{await sendVerificationEmail(email,token);}
    catch(e){console.error("Email send failed:",e.message);return res.redirect(back("email-send-failed"));}
  } else {
    logEvent(req,"auth.register.verification-suppressed",{email},{success:true});
  }
  logEvent(req,"auth.register",{email},{success:true});
  res.redirect("/verify-sent?email="+encodeURIComponent(email));
});
// Subscribe button on the no-subscription login state. Instead of creating
// a Stripe Checkout session straight off, we mint a plan-selection token
// and redirect the user to the plan picker, so they can choose between
// Quarterly and Annual (and optionally enter a promo code) before going
// to Stripe. The token expires in 30 minutes — same lifetime as the one
// minted by /verify-email.
app.post("/create-checkout",tokenLimiter,async(req,res)=>{
  const email=(req.body.email||"").trim().toLowerCase();
  const users=loadUsers();
  if(!users[email]){
    // Email not registered — bounce to register page rather than silently failing
    return res.redirect("/register?email="+encodeURIComponent(email));
  }
  try {
    const planToken=crypto.randomBytes(32).toString("hex");
    users[email].planSelectionToken=planToken;
    users[email].planSelectionExpiresAt=new Date(Date.now()+30*60*1000).toISOString();
    saveUsers(users);
    logEvent(req,"auth.subscribe-redirect",{email},{success:true});
    res.redirect(`/choose-plan?token=${planToken}`);
  } catch(e) {
    console.error("Subscribe redirect failed:",e.message);
    res.redirect("/login?error=no-subscription&email="+encodeURIComponent(email));
  }
});
app.get("/logout",(req,res)=>{
  // Best-effort: try to read the session cookie to log who logged out
  try {
    const t = req.cookies && req.cookies.session;
    if (t) {
      const p = jwt.verify(t, JWT_SECRET);
      logEvent({...req, user: p}, "auth.logout", {});
    }
  } catch(e){}
  res.clearCookie("session");
  res.redirect("/login");
});
// Account hub: shows the user options for what they can manage about their
// account. Two sections: Billing (opens Stripe Customer Portal) and Email
// Preferences (in-app toggle for monthly report). Old /manage URL redirects
// here for backwards compatibility with any external links or bookmarks.
app.get("/manage", verifyAuth, (req, res) => res.redirect("/account"));

app.get("/account", verifyAuth, (req, res) => {
  logEvent(req, "page.visit", { page: "account" });
  const users = loadUsers();
  const user = users[req.user.email];
  const prefs = (user && user.emailPreferences) || { monthlyReport: true };
  const hasBilling = !!req.user.stripeCustomerId;
  res.send(accountHubPage(req.user.email, prefs, hasBilling));
});

// Billing section: opens the Stripe Customer Portal (or shows a helpful
// fallback for accounts without a Stripe customer ID — typically admin/test
// accounts that bypassed the payment flow).
app.get("/account/billing", verifyAuth, async (req, res) => {
  if (!req.user.stripeCustomerId) {
    console.log(`/account/billing: no Stripe customer for ${req.user.email} (likely test account)`);
    return res.redirect("/account?billing-unavailable=1");
  }
  try {
    const ps = await stripe.billingPortal.sessions.create({
      customer: req.user.stripeCustomerId,
      return_url: `${APP_URL}/account`,
    });
    res.redirect(303, ps.url);
  } catch (e) {
    console.error(`/account/billing: failed to open Customer Portal for ${req.user.email}:`, e.message);
    res.redirect("/account?billing-error=1");
  }
});

// Change password (logged-in users). Requires the current password as a
// confirmation step. On success bumps passwordVersion to invalidate all
// existing sessions (including this one), then redirects the user back to
// /login with a success message. Mirrors the security model of
// /reset-password but doesn't require an emailed token because the user
// has already proven possession of the current password.
app.get("/account/password", verifyAuth, (req, res) => {
  logEvent(req, "page.visit", { page: "change-password" });
  res.send(changePasswordPage(req.user.email, req.query.error));
});

app.post("/account/password", verifyAuth, authLimiter, (req, res) => {
  const current = req.body.current || "";
  const password = req.body.password || "";
  const confirm = req.body.confirm || "";
  const users = loadUsers();
  const user = users[req.user.email];
  if (!user) {
    // Shouldn't happen since verifyAuth passed; defensive guard
    return res.redirect("/login?error=session-invalidated");
  }
  if (!verifyPassword(current, user.password)) {
    logEvent(req, "auth.password-change", { reason: "wrong-current" }, { success: false });
    return res.redirect("/account/password?error=wrong-current");
  }
  if (password.length < 8) {
    return res.redirect("/account/password?error=short-password");
  }
  if (password !== confirm) {
    return res.redirect("/account/password?error=mismatch");
  }
  if (verifyPassword(password, user.password)) {
    // New password identical to current — reject so the user knows it didn't
    // actually rotate. Also avoids a confusing "you've been signed out" UX
    // when nothing meaningfully changed.
    return res.redirect("/account/password?error=same-password");
  }
  user.password = hashPassword(password);
  user.passwordVersion = (user.passwordVersion || 0) + 1;
  user.passwordChangedAt = new Date().toISOString();
  saveUsers(users);
  logEvent(req, "auth.password-change", { email: req.user.email }, { success: true });
  // Clear the session cookie so the user is signed out immediately. The
  // passwordVersion bump above already invalidates the JWT server-side via
  // checkPasswordVersion, but clearing the cookie improves the UX (no stale
  // session error on the next request).
  res.clearCookie("session");
  res.redirect("/login?success=password-changed&email=" + encodeURIComponent(req.user.email));
});
app.get("/explorer",verifyAuth,(req,res)=>{logEvent(req,"page.visit",{page:"explorer"});res.sendFile(path.join(__dirname,"public","app.html"));});
app.get("/help",verifyAuth,(req,res)=>{logEvent(req,"page.visit",{page:"help"});res.send(helpPage(req));});
app.get("/terms",verifyAuth,(req,res)=>{logEvent(req,"page.visit",{page:"terms"});res.send(termsPage(req));});
app.get("/admin",verifyAuth,requireAdmin,(req,res)=>{logEvent(req,"page.visit",{page:"admin"});res.send(adminPage(req));});
app.get("/",verifyAuth,(req,res)=>{logEvent(req,"page.visit",{page:"home"});res.send(landingPage());});

// ----------------------------------------------------------------------------
//  Catch-all error handler
// ----------------------------------------------------------------------------
//
// Any error thrown from a route handler (or passed via next(err)) lands here.
// Without an explicit handler, Express's default exposes the error message and
// stack trace to the client when NODE_ENV != "production". We want a strictly
// generic response in every environment so we don't accidentally leak internals.
// The actual error is still logged to the console (and Railway captures it).
app.use((err, req, res, next) => {
  console.error(`Unhandled error on ${req.method} ${req.path}:`, err && err.stack || err);
  if (res.headersSent) return next(err);
  // For JSON requests respond with JSON; otherwise plain text. Match what the
  // route would have returned on success so callers don't need to handle two
  // shapes.
  const wantsJson = (req.headers.accept || "").includes("application/json") || req.path.startsWith("/api/");
  if (wantsJson) {
    res.status(500).json({ error: "Internal server error" });
  } else {
    res.status(500).type("text").send("Internal server error");
  }
});

// ── Pages ───────────────────────────────────────────────────

// THEME_CSS is the contents of public/theme.css read at startup. Both the
// explorer page (which loads /static/theme.css via <link>) and the
// server-rendered pages (which inline this string) get their color variables
// from the same file. Edit public/theme.css to change colors site-wide.
//
// Fallback: if the file is unreadable at startup (shouldn't happen, but the
// container filesystem occasionally surprises), use an inline copy of the
// current palette so the server still boots and pages still render.
let THEME_CSS;
try {
  THEME_CSS = fs.readFileSync(path.join(__dirname, "public", "theme.css"), "utf8");
} catch (e) {
  console.warn("theme.css not readable; using fallback palette");
  THEME_CSS = `:root{--bg:#1F193D;--bg-alt:#CB631C;--border:#8A4310;--text:#FFFFFF;--text-sec:#FFF1E0;--text-on-bg:#FFFFFF;--accent:#82A467;--accent-light:rgba(130,164,103,.28);--accent-text:#1F193D;--danger:#7A1F1F;--success:#82A467;--warning:#FFE082;--surface-inset:rgba(31,25,61,.18);--bg-chart:#FFFFFF}`;
}

const PS=`${THEME_CSS}*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:#fff;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}.card{max-width:420px;width:100%;background:var(--bg-alt);border:2px solid var(--border);border-radius:16px;padding:40px;text-align:center;color:var(--text)}.auth-wrap{display:flex;flex-direction:column;align-items:center;gap:18px}.logo{display:block;max-height:72px;width:auto;border-radius:14px}.logo-large{max-height:108px}h1{font-size:22px;margin-bottom:6px;color:var(--text)}.sub{color:var(--text-sec);font-size:14px;margin-bottom:24px}label{display:block;text-align:left;font-size:13px;font-weight:600;color:var(--text-sec);margin-bottom:4px}input[type=email],input[type=password]{width:100%;padding:10px 14px;border:1px solid var(--border);border-radius:8px;font-size:15px;background:#fff;color:#1F193D;margin-bottom:16px}input:focus{outline:none;border-color:var(--accent)}.btn{display:block;width:100%;padding:12px;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer}.btn-primary{background:var(--accent);color:var(--accent-text)}.btn-subscribe{background:#FFE082;color:#1F193D;margin-top:10px}.msg{padding:12px;border-radius:8px;font-size:13px;margin-bottom:20px;text-align:left}.msg-error{background:#7A1F1F;color:#fff;border:1px solid #5A1414}.msg-warn{background:#FFE082;color:#7A4E0E;border:1px solid #D8A85B}.msg-success{background:#82A467;color:#1F193D;border:1px solid #6e8e58}.divider{margin:20px 0;border-top:1px solid var(--border);position:relative}.divider span{position:absolute;top:-10px;left:50%;transform:translateX(-50%);background:var(--bg-alt);padding:0 12px;font-size:12px;color:var(--text-sec)}.footer{margin-top:24px;font-size:12px;color:var(--text-sec)}a{color:#1F193D;text-decoration:underline;font-weight:600}a:hover{color:var(--accent-active)}.pw-req{font-size:11px;color:var(--text-sec);text-align:left;margin-top:-12px;margin-bottom:16px}`;

function loginPage(error,success,email){
  email=escapeHtml(email||"");let msg="";
  if(success==="subscribed")msg='<div class="msg msg-success">Subscription activated! Log in below.</div>';
  else if(success==="password-reset")msg='<div class="msg msg-success">Password updated. Please log in with your new password.</div>';
  else if(success==="password-changed")msg='<div class="msg msg-success">Password changed. Please log in with your new password.</div>';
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
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>California Building Industry Research Data Explorer</title><style>${PS} .forgot-link{display:block;text-align:right;font-size:12px;margin-top:-12px;margin-bottom:16px}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>California Building Industry Research Data Explorer</h1><p class="sub">Log in to access the dashboard</p>${msg}<form method="POST" action="/login"><label>Email</label><input type="email" name="email" placeholder="you@company.com" value="${email}" required autofocus /><label>Password</label><input type="password" name="password" placeholder="Enter password" required /><a href="/forgot-password${email?"?email="+encodeURIComponent(email):""}" class="forgot-link">Forgot password?</a><button class="btn btn-primary">Log In</button></form>${error==="no-subscription"?`<div class="divider"><span>or</span></div><form method="POST" action="/create-checkout"><input type="hidden" name="email" value="${email}"/><button class="btn btn-subscribe">Subscribe</button></form>`:""}<div class="divider"><span>new here?</span></div><a href="/register${email?"?email="+encodeURIComponent(email):""}">Create an account</a><div class="policy-reminder">Create an account to select a plan and unlock full access.</div><div class="footer">Active subscription required</div></div></div></body></html>`;
}

function registerPage(error, email){
  email = escapeHtml(email||"");
  // When the allowlist is non-empty, the page tells users which domains are
  // accepted. When it's empty (current state — open signups), we skip those
  // hints entirely.
  const allowlistInUse = ALLOWED_EMAIL_DOMAINS.length > 0 || ALLOWED_EMAIL_ADDRESSES.length > 0;
  const allowedText = ALLOWED_EMAIL_DOMAINS.join(" or ");
  const emailPlaceholder = allowlistInUse ? `you@${ALLOWED_EMAIL_DOMAINS[0]}` : "you@example.com";
  let msg = "";
  if (error==="invalid-email") msg = '<div class="msg msg-error">Enter a valid email.</div>';
  else if (error==="bad-domain") msg = allowlistInUse
    ? `<div class="msg msg-error">Registration is limited to ${allowedText} email addresses.</div>`
    : '<div class="msg msg-error">That email isn\'t valid. Please try a different one.</div>';
  else if (error==="short-password") msg = '<div class="msg msg-error">Password must be 8+ characters.</div>';
  else if (error==="mismatch") msg = '<div class="msg msg-error">Passwords don\'t match.</div>';
  else if (error==="no-tos") msg = '<div class="msg msg-error">You must accept the Terms of Service to continue.</div>';
  else if (error==="email-send-failed") msg = '<div class="msg msg-error">We couldn\'t send the verification email. Please try again.</div>';
  else if (error==="captcha-failed") msg = '<div class="msg msg-error">CAPTCHA verification failed. Please try again.</div>';

  const styles = `
    ${PS}
    .tos-row{display:flex;align-items:flex-start;gap:8px;text-align:left;font-size:13px;color:var(--text-sec);margin:0 0 16px 0;line-height:1.5} .tos-row input{margin-top:3px;flex-shrink:0}
    .policy-reminder{font-size:11px;color:var(--text-sec);text-align:center;margin:0 0 12px 0;line-height:1.5}
    .policy-reminder a{color:var(--accent);text-decoration:underline}
  `;

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Create Account &mdash; California Building Industry Research Data Explorer</title><style>${styles}</style>${TURNSTILE_SITE_KEY?'<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>':""}</head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Create Account</h1><p class="sub">Create your account, then choose a plan</p>${msg}<form method="POST" action="/register">
  <label>Email</label><input type="email" name="email" placeholder="${emailPlaceholder}" value="${email}" required ${email?"":"autofocus"} />
  ${allowlistInUse ? `<div class="pw-req">Must be a ${allowedText} address</div>` : ""}
  <label>Password</label><input type="password" name="password" placeholder="Create password" required />
  <div class="pw-req">At least 8 characters</div>
  <label>Confirm</label><input type="password" name="confirm" placeholder="Confirm password" required />

  <label class="tos-row"><input type="checkbox" name="accept_tos" required /><span>I have read and agree to the <a href="/tos" target="_blank">Terms of Service</a>.</span></label>

  <div class="policy-reminder">Subscriptions auto-renew. No refunds. See <a href="/refund-policy" target="_blank">refund policy</a>.</div>

  ${TURNSTILE_SITE_KEY?`<div class="cf-turnstile" data-sitekey="${TURNSTILE_SITE_KEY}" style="margin-bottom:16px"></div>`:""}

  <button class="btn btn-primary">Create Account</button>
  <div class="policy-reminder">After creating your account, you'll select a plan to unlock full access.</div>
</form>
<div class="divider"><span>have an account?</span></div><a href="/login${email?"?email="+encodeURIComponent(email):""}">Log in</a>
</div>
</div></body></html>`;
}

// Plan-selection page shown after email verification. The user reaches this
// page via a one-time planSelectionToken passed in the URL — they're not yet
// "logged in" in the session sense, but the token proves they just verified
// their email, so we can let them choose a plan and open Checkout.
function choosePlanPage(error, planParam, promoParam, token, email){
  const selectedPlan = resolvePlan(planParam);
  const promoValue = escapeHtml(promoParam||"");
  const emailDisplay = escapeHtml(email||"");
  const tokenAttr = escapeHtml(token||"");
  let msg = "";
  if (error === "bad-promo") msg = '<div class="msg msg-error">That promo code isn\'t valid. Check it and try again, or leave it blank.</div>';
  else if (error === "bad-token") msg = '<div class="msg msg-error">This plan-selection link has expired. Please log in to continue.</div>';
  else if (error === "checkout-failed") msg = '<div class="msg msg-error">We couldn\'t open Stripe Checkout. Please try again.</div>';

  // Render plan cards (same pattern as before).
  const planCards = Object.entries(PLAN_CATALOG).map(([key, p]) => {
    const checked = key === selectedPlan ? "checked" : "";
    const savings = p.savings ? `<div class="plan-savings">${p.savings}</div>` : "";
    // Embed plan details as data-* attributes so the JS that updates the
    // "selected plan" summary line below the cards has everything it needs
    // without re-encoding the catalog client-side.
    return `
      <label class="plan-card ${key===selectedPlan?"plan-card-selected":""}" data-plan="${key}" data-label="${p.label}" data-price="${p.price}" data-period="${p.period}" data-savings="${p.savings||""}">
        <input type="radio" name="plan" value="${key}" ${checked} />
        <div class="plan-check" aria-hidden="true">&#x2713;</div>
        <div class="plan-card-body">
          <div class="plan-label">${p.label}</div>
          <div class="plan-price">$${p.price.toLocaleString()}<span class="plan-period">/${p.period}</span></div>
          ${savings}
        </div>
      </label>`;
  }).join("");

  const promoExpanded = !!promoValue || error === "bad-promo";

  const styles = `
    ${PS}
    .card{max-width:520px}
    .plan-cards{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:8px 0 12px 0}
    .plan-card{position:relative;display:block;cursor:pointer;border:2px solid var(--border);border-radius:10px;padding:14px 12px;text-align:center;background:#fff;color:#1F193D;transition:border-color .15s,background .15s,box-shadow .15s,transform .15s}
    .plan-card:hover{border-color:var(--accent);transform:translateY(-1px)}
    .plan-card input{position:absolute;opacity:0;pointer-events:none}
    /* Selected state: thick sage border, soft sage fill, subtle ring shadow,
       and a checkmark badge in the corner. Strong enough that the chosen
       card is unmistakable at a glance. */
    .plan-card-selected{border-color:var(--accent-active);background:rgba(130,164,103,.18);box-shadow:0 0 0 3px rgba(130,164,103,.20)}
    /* Checkmark badge: hidden on unselected cards, shown on selected. */
    .plan-check{position:absolute;top:8px;right:8px;width:22px;height:22px;border-radius:50%;background:var(--accent-active);color:#fff;font-size:14px;line-height:22px;text-align:center;font-weight:700;opacity:0;transform:scale(.6);transition:opacity .15s,transform .15s}
    .plan-card-selected .plan-check{opacity:1;transform:scale(1)}
    .plan-label{font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#4B5563;margin-bottom:4px}
    .plan-card-selected .plan-label{color:var(--accent-active)}
    .plan-price{font-size:22px;font-weight:700;color:#1F193D}
    .plan-period{font-size:13px;font-weight:500;color:#6B7280;margin-left:2px}
    .plan-savings{font-size:12px;color:#6e8e58;font-weight:600;margin-top:4px}
    /* Selected-plan summary line — appears between the cards and the promo
       code section so users always see what they're about to pay. */
    .selected-summary{text-align:center;font-size:14px;color:var(--text-sec);margin:0 0 18px 0;padding:10px 12px;background:rgba(130,164,103,.10);border-radius:8px;border:1px solid rgba(130,164,103,.30)}
    .selected-summary strong{color:var(--text);font-weight:600}
    .selected-summary .selected-saving{display:block;font-size:12px;color:#6e8e58;margin-top:3px;font-weight:600}
    .promo-toggle{display:block;font-size:13px;color:var(--accent);background:none;border:none;cursor:pointer;text-align:left;padding:0;margin-bottom:6px;text-decoration:underline}
    .promo-area{margin-bottom:16px;text-align:left}
    .promo-area.collapsed .promo-input-wrap{display:none}
    .promo-help{font-size:11px;color:var(--text-sec);margin-top:4px}
    .promo-area input[type=text]{width:100%;padding:9px 12px;border:1px solid var(--border);border-radius:6px;font-size:14px;background:#fff;color:#1F193D;font-family:monospace;text-transform:uppercase}
    .promo-area input[type=text]::placeholder{text-transform:none;font-family:inherit}
    .verified-banner{font-size:13px;color:var(--text-sec);text-align:center;margin:0 0 18px 0;padding:8px 12px;background:rgba(130,164,103,.15);border-radius:6px}
    .verified-banner strong{color:var(--text)}
    .policy-reminder{font-size:11px;color:var(--text-sec);text-align:center;margin:0 0 12px 0;line-height:1.5}
    .policy-reminder a{color:var(--accent);text-decoration:underline}
  `;

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Choose Your Plan &mdash; California Building Industry Research Data Explorer</title><style>${styles}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Choose Your Plan</h1><p class="sub">You're almost in — pick a subscription to complete signup</p>
${emailDisplay ? `<div class="verified-banner">Email verified for <strong>${emailDisplay}</strong></div>` : ""}
${msg}
<form method="POST" action="/choose-plan">
  <input type="hidden" name="token" value="${tokenAttr}" />

  <div class="plan-cards">${planCards}</div>

  <!-- Dynamic summary of the currently-selected plan. Updated by JS as the
       user clicks between cards. Initial content matches the default plan. -->
  <div class="selected-summary" id="selected-summary" aria-live="polite">
    <span id="selected-summary-text"></span>
  </div>

  <div class="promo-area ${promoExpanded?"":"collapsed"}" id="promo-area">
    <button type="button" class="promo-toggle" id="promo-toggle">${promoExpanded?"&minus; Hide promo code":"+ Have a promo code?"}</button>
    <div class="promo-input-wrap">
      <input type="text" name="promo_code" id="promo-code" value="${promoValue}" placeholder="Enter promo code" maxlength="80" autocomplete="off" />
    </div>
  </div>

  <div class="policy-reminder">Subscriptions auto-renew. No refunds. See <a href="/refund-policy" target="_blank">refund policy</a>.</div>

  <button class="btn btn-primary">Continue to Checkout</button>
</form>
</div>
<script>
  // updateSummary() reads the currently-selected plan card's data-* attrs
  // and rewrites the summary line. Called once at page load and again each
  // time the user clicks a different card.
  function updateSummary(card) {
    const text = document.getElementById('selected-summary-text');
    if (!text || !card) return;
    const label = card.dataset.label || '';
    const price = parseInt(card.dataset.price, 10) || 0;
    const period = card.dataset.period || '';
    const savings = card.dataset.savings || '';
    const priceStr = '$' + price.toLocaleString();
    const periodStr = period === 'year' ? 'per year' : (period === 'quarter' ? 'every 3 months' : 'per ' + period);
    let html = 'Selected: <strong>' + label + '</strong> &mdash; ' + priceStr + ' ' + periodStr;
    if (savings) {
      html += '<span class="selected-saving">' + savings + '</span>';
    }
    text.innerHTML = html;
  }

  document.querySelectorAll('.plan-card').forEach(card => {
    card.addEventListener('click', e => {
      if (e.target.tagName === 'INPUT') return;
      const input = card.querySelector('input[type=radio]');
      if (input) input.checked = true;
      document.querySelectorAll('.plan-card').forEach(c => c.classList.remove('plan-card-selected'));
      card.classList.add('plan-card-selected');
      updateSummary(card);
    });
  });

  // Initialize the summary line on page load to match the default selection.
  const initial = document.querySelector('.plan-card-selected') || document.querySelector('.plan-card');
  if (initial) updateSummary(initial);

  const promoToggle = document.getElementById('promo-toggle');
  const promoArea = document.getElementById('promo-area');
  if (promoToggle && promoArea) {
    promoToggle.addEventListener('click', () => {
      const willCollapse = !promoArea.classList.contains('collapsed');
      promoArea.classList.toggle('collapsed');
      promoToggle.innerHTML = willCollapse ? '+ Have a promo code?' : '\u2212 Hide promo code';
      if (!willCollapse) {
        const input = document.getElementById('promo-code');
        if (input) input.focus();
      }
    });
  }
</script>
</div></body></html>`;
}

function verifySentPage(email,resent){
  email=escapeHtml(email||"");
  const resentMsg=resent?'<div class="msg msg-success">Verification email resent.</div>':'';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Check Your Email - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Check your email</h1><p class="sub">We sent a verification link to<br><strong style="color:var(--text)">${email||"your inbox"}</strong></p>${resentMsg}<p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Click the link in the email to verify your address. After verification, you'll be directed to complete your subscription. The link will expire in 24 hours.</p><p style="font-size:13px;color:var(--text-sec);margin-bottom:20px">Didn't receive it? Check your spam folder, or:</p><form method="POST" action="/resend-verification"><input type="hidden" name="email" value="${email}"/><button class="btn btn-primary">Resend Verification Email</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></div></body></html>`;
}

function verifyExpiredPage(email){
  email=escapeHtml(email||"");
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Link Expired - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Link expired</h1><p class="sub">This verification link has expired.</p><p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Verification links are valid for 24 hours. Click below to request a new one.</p><form method="POST" action="/resend-verification"><input type="hidden" name="email" value="${email}"/><button class="btn btn-primary">Send New Verification Email</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></div></body></html>`;
}

function forgotPasswordPage(error,sent,email){
  email=escapeHtml(email||"");
  if(sent==="1"){
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Check Your Email - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Check your email</h1><p class="sub">If an account exists for<br><strong style="color:var(--text)">${email||"that address"}</strong>,<br>we've sent a password reset link.</p><p style="font-size:13px;color:var(--text-sec);line-height:1.6;margin-bottom:20px">Click the link in the email to choose a new password. The link will expire in 1 hour. If you don't see the email, check your spam folder.</p><div class="divider"><span></span></div><a href="/login">Back to log in</a></div></div></body></html>`;
  }
  let msg="";
  if(error==="invalid-email")msg='<div class="msg msg-error">Enter a valid email.</div>';
  else if(error==="expired")msg='<div class="msg msg-warn">That reset link has expired. Request a new one below.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Forgot Password - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Forgot password?</h1><p class="sub">Enter your email and we'll send you a reset link</p>${msg}<form method="POST" action="/forgot-password"><label>Email</label><input type="email" name="email" placeholder="you@company.com" value="${email}" required autofocus /><button class="btn btn-primary">Send Reset Link</button></form><div class="divider"><span>or</span></div><a href="/login">Back to log in</a></div></div></body></html>`;
}

function resetPasswordPage(token,error){
  const safeToken=escapeHtml(token||"");
  let msg="";
  if(error==="short-password")msg='<div class="msg msg-error">Password must be 8+ characters.</div>';
  else if(error==="mismatch")msg='<div class="msg msg-error">Passwords don\'t match.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Reset Password - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Choose a new password</h1><p class="sub">Enter your new password below</p>${msg}<form method="POST" action="/reset-password"><input type="hidden" name="token" value="${safeToken}"/><label>New password</label><input type="password" name="password" placeholder="Create new password" required autofocus /><div class="pw-req">At least 8 characters</div><label>Confirm</label><input type="password" name="confirm" placeholder="Confirm new password" required /><button class="btn btn-primary">Update Password</button></form><p style="font-size:12px;color:var(--text-sec);margin-top:16px;text-align:center">Updating your password will sign you out of all sessions.</p></div></div></body></html>`;
}

function changePasswordPage(email, error){
  // Page shown to logged-in users who want to change their password. Requires
  // their current password as a confirmation step (analogous to sudo) plus
  // a new password and a confirmation field.
  let msg = "";
  if(error === "wrong-current") msg = '<div class="msg msg-error">Current password is incorrect.</div>';
  else if(error === "short-password") msg = '<div class="msg msg-error">New password must be 8+ characters.</div>';
  else if(error === "mismatch") msg = '<div class="msg msg-error">New passwords don\'t match.</div>';
  else if(error === "same-password") msg = '<div class="msg msg-error">New password must be different from current password.</div>';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Change Password - California Building Industry Research Data Explorer</title><style>${PS}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Change password</h1><p class="sub">Signed in as <strong>${escapeHtml(email)}</strong></p>${msg}<form method="POST" action="/account/password"><label>Current password</label><input type="password" name="current" placeholder="Enter current password" required autofocus /><label>New password</label><input type="password" name="password" placeholder="Create new password" required /><div class="pw-req">At least 8 characters</div><label>Confirm new password</label><input type="password" name="confirm" placeholder="Confirm new password" required /><button class="btn btn-primary">Update Password</button></form><p style="font-size:12px;color:var(--text-sec);margin-top:16px;text-align:center">Changing your password will sign you out of all sessions.</p><div class="divider"><span>or</span></div><a href="/account">Back to account</a></div></div></body></html>`;
}

function tosPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Terms of Service - California Building Industry Research Data Explorer</title><style>${PS} body{display:block;padding:0} .tos-wrap{max-width:760px;margin:0 auto;padding:40px 24px 60px;color:#fff} .tos-wrap h1{font-size:26px;margin-bottom:4px;text-align:center;color:#fff} .tos-wrap .eff{font-size:13px;color:#cfd3da;text-align:center;margin-bottom:32px} .tos-wrap h2{font-size:18px;margin-top:28px;margin-bottom:10px;color:var(--accent)} .tos-wrap h3{font-size:15px;margin-top:20px;margin-bottom:8px;color:#fff} .tos-wrap p{font-size:14px;color:#fff;line-height:1.7;margin-bottom:12px} .tos-wrap ul{margin:0 0 12px 20px;padding:0} .tos-wrap li{font-size:14px;color:#fff;line-height:1.7;margin-bottom:6px} .tos-wrap .back{display:inline-block;margin-bottom:20px;font-size:13px;color:var(--accent);text-decoration:none} .tos-wrap a{color:#FFE082;font-weight:600}</style></head><body><div class="tos-wrap"><a href="/" class="back" onclick="if(window.history.length>1){window.history.back();return false;}">&larr; Back</a><h1>California Building Industry Research Data Explorer — Terms of Service</h1><div class="eff">Effective Date: ${TOS_VERSION}</div><h2>1. Acceptance of Terms</h2><p>By accessing or using the California Building Industry Research Data Explorer web application (the &ldquo;Service&rdquo;), operated by the California Building Industry Research organization (&ldquo;consol.org,&rdquo; &ldquo;we,&rdquo; &ldquo;us,&rdquo; or &ldquo;our&rdquo;), you agree to be bound by these Terms of Service (&ldquo;Terms&rdquo;). If you do not agree to these Terms, you may not access or use the Service.</p><p>We reserve the right to modify these Terms at any time. Changes will be posted on this page with an updated effective date. Your continued use of the Service after any changes constitutes acceptance of the revised Terms.</p><h2>2. Description of Service</h2><p>The California Building Industry Research Data Explorer is a web-based platform that provides aggregated analysis and visualization of California CHEERS CF2R building energy compliance data. The Service covers domains including HVAC, fenestration, insulation, water heating, solar PV, battery storage, and all-electric analysis.</p><p>The Service is designed for building industry research purposes and presents only aggregated, server-side computed data. No raw or record-level compliance data is exposed to end users.</p><h2>3. Eligibility</h2><p>You must be at least 18 years of age to use this Service. By using the Service, you represent and warrant that you meet this age requirement and have the legal capacity to enter into these Terms.</p><h2>4. Account Registration and Security</h2><p>Access to the Service requires a registered account. You agree to:</p><ul><li>Provide accurate and complete registration information</li><li>Maintain the confidentiality of your account credentials</li><li>Accept responsibility for all activity under your account</li><li>Notify us promptly of any unauthorized use of your account</li></ul><p>We reserve the right to suspend or terminate accounts that violate these Terms or that we reasonably believe have been compromised.</p><h2>5. Subscription, Cancellation, and Refunds</h2><p>The Service operates on a subscription basis. Payments are processed through Stripe.</p><h3>5.1 Billing</h3><ul><li>Subscription fees are billed in advance on a recurring basis according to the plan you select (Quarterly or Annual).</li><li>You authorize us to charge your designated payment method for all applicable fees.</li><li>Subscriptions renew automatically at the end of each billing period unless cancelled.</li><li>We reserve the right to change subscription pricing with at least 30 days&rsquo; notice. Price changes will take effect at the start of your next billing cycle following the notice period.</li></ul><h3>5.2 Cancellation</h3><ul><li>You may cancel your subscription at any time through the &ldquo;Manage Subscription&rdquo; page within your account.</li><li>Cancellation takes effect at the end of your current billing period. You will retain access to the Service through that date.</li><li>Your subscription will not renew, and you will not be charged for any subsequent billing period.</li><li>We do not offer immediate cancellation with refund of unused time.</li></ul><h3>5.3 Refunds</h3><ul><li>All subscription fees are non-refundable.</li><li>We do not provide pro-rated refunds for unused portions of a billing period, refunds for early cancellation, or refunds for unused features.</li><li>Exceptions may be made at our sole discretion in cases of significant technical issues that prevented you from accessing the Service.</li><li>For questions about your subscription or to request consideration of an exception, contact cbir@consol.org.</li></ul><h2>6. Acceptable Use</h2><p>You agree to use the Service only for lawful purposes and in accordance with these Terms. You shall not:</p><ul><li>Attempt to access, extract, scrape, or reverse-engineer raw or record-level compliance data from the Service</li><li>Use automated tools, bots, or scripts to access the Service without our prior written consent</li><li>Interfere with or disrupt the Service, servers, or networks connected to the Service</li><li>Attempt to circumvent any security features or access controls</li><li>Share your account credentials with third parties or allow multiple individuals to use a single account</li><li>Use the Service to develop a competing product or service</li><li>Reproduce, redistribute, or commercially exploit any data, analysis, or visualizations from the Service without our prior written consent</li></ul><h2>7. Intellectual Property</h2><h3>7.1 Our Intellectual Property</h3><p>The Service, including its design, functionality, aggregation methodology, software, charts, visualizations, and all associated content, is owned by consol.org and protected by copyright, trade secret, and other intellectual property laws. These Terms do not grant you any ownership interest in the Service.</p><h3>7.2 Underlying Data</h3><p>The California CHEERS CF2R compliance data processed by the Service is derived from publicly regulated compliance records. Our proprietary interest lies in our extraction methodology, data processing pipeline, aggregation logic, and analytical presentation&mdash;not in the underlying public compliance data itself.</p><h3>7.3 Limited License</h3><p>Subject to your compliance with these Terms, we grant you a limited, non-exclusive, non-transferable, revocable license to access and use the Service for your internal research and business purposes. This license does not include the right to sublicense, resell, or distribute the Service or its outputs.</p><h2>8. Data Protection and Privacy</h2><p>We collect and process personal information in accordance with our Privacy Policy, which is incorporated into these Terms by reference. By using the Service, you consent to the collection and use of your information as described in the Privacy Policy.</p><p>We implement commercially reasonable security measures to protect your account information. However, no method of electronic transmission or storage is 100% secure, and we cannot guarantee absolute security.</p><h2>9. Disclaimer of Warranties</h2><p>THE SERVICE IS PROVIDED &ldquo;AS IS&rdquo; AND &ldquo;AS AVAILABLE&rdquo; WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY, AND NON-INFRINGEMENT.</p><p>We do not warrant that:</p><ul><li>The Service will be uninterrupted, timely, secure, or error-free</li><li>The data, analyses, or visualizations will be accurate, complete, or current</li><li>Any defects in the Service will be corrected</li></ul><p>The data presented through the Service is derived from third-party compliance records and is provided for informational and research purposes only. It should not be relied upon as the sole basis for building code compliance decisions.</p><h2>10. Limitation of Liability</h2><p>TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL CONSOL.ORG, ITS DIRECTORS, EMPLOYEES, PARTNERS, OR AFFILIATES BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, INCLUDING WITHOUT LIMITATION LOSS OF PROFITS, DATA, USE, OR GOODWILL, ARISING OUT OF OR IN CONNECTION WITH YOUR ACCESS TO OR USE OF (OR INABILITY TO USE) THE SERVICE.</p><p>OUR TOTAL AGGREGATE LIABILITY FOR ALL CLAIMS ARISING OUT OF OR RELATING TO THESE TERMS OR THE SERVICE SHALL NOT EXCEED THE AMOUNT YOU PAID TO US IN THE TWELVE (12) MONTHS PRECEDING THE EVENT GIVING RISE TO THE CLAIM.</p><h2>11. Indemnification</h2><p>You agree to indemnify, defend, and hold harmless consol.org and its officers, directors, employees, and agents from and against any and all claims, liabilities, damages, losses, costs, and expenses (including reasonable attorneys&rsquo; fees) arising out of or related to:</p><ul><li>Your use of or access to the Service</li><li>Your violation of these Terms</li><li>Your violation of any third-party rights</li><li>Any unauthorized use of your account</li></ul><h2>12. Termination</h2><p>We may suspend or terminate your access to the Service at any time, with or without cause, and with or without notice. Upon termination:</p><ul><li>Your license to use the Service will immediately cease</li><li>You must discontinue all use of the Service</li><li>We may delete your account and associated data after a reasonable retention period</li></ul><p>Sections 6 through 14 of these Terms shall survive termination.</p><h2>13. Governing Law and Dispute Resolution</h2><p>These Terms shall be governed by and construed in accordance with the laws of the State of California, without regard to its conflict-of-law principles.</p><p>Any dispute arising out of or relating to these Terms or the Service shall first be submitted to good-faith mediation. If mediation is unsuccessful, the dispute shall be resolved by binding arbitration administered in Sacramento County, California, in accordance with the rules of the American Arbitration Association. Each party shall bear its own costs of arbitration.</p><h2>14. General Provisions</h2><p><strong>Entire Agreement.</strong> These Terms, together with the Privacy Policy, constitute the entire agreement between you and consol.org regarding the Service and supersede all prior agreements and understandings.</p><p><strong>Severability.</strong> If any provision of these Terms is found to be unenforceable, the remaining provisions shall continue in full force and effect.</p><p><strong>Waiver.</strong> Our failure to enforce any provision of these Terms shall not constitute a waiver of that provision or any other provision.</p><p><strong>Assignment.</strong> You may not assign or transfer these Terms or any rights hereunder without our prior written consent. We may assign these Terms without restriction.</p><p><strong>Force Majeure.</strong> We shall not be liable for any failure or delay in performing our obligations where such failure or delay results from circumstances beyond our reasonable control.</p><h2>15. Contact Information</h2><p>If you have any questions about these Terms, please contact us at:</p><p><strong>California Building Industry Research (consol.org)</strong><br>Email: cbir@consol.org</p></div></body></html>`;
}

function refundPolicyPage(){
  // Mirrors Sections 5.2 and 5.3 of the Terms of Service. Linked from
  // footers and the registration page so customers can read the policy
  // without scrolling through the full TOS. The full TOS at /tos remains
  // authoritative.
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Cancellation and Refund Policy &mdash; California Building Industry Research Data Explorer</title><style>${PS} body{display:block;padding:0} .tos-wrap{max-width:760px;margin:0 auto;padding:40px 24px 60px;color:#fff} .tos-wrap h1{font-size:26px;margin-bottom:4px;text-align:center;color:#fff} .tos-wrap .eff{font-size:13px;color:#cfd3da;text-align:center;margin-bottom:32px} .tos-wrap h2{font-size:18px;margin-top:28px;margin-bottom:10px;color:var(--accent)} .tos-wrap p{font-size:14px;color:#fff;line-height:1.7;margin-bottom:12px} .tos-wrap ul{margin:0 0 12px 20px;padding:0} .tos-wrap li{font-size:14px;color:#fff;line-height:1.7;margin-bottom:6px} .tos-wrap .back{display:inline-block;margin-bottom:20px;font-size:13px;color:var(--accent);text-decoration:none} .tos-wrap a{color:#FFE082;font-weight:600}</style></head><body><div class="tos-wrap"><a href="/" class="back" onclick="if(window.history.length>1){window.history.back();return false;}">&larr; Back</a><h1>Cancellation and Refund Policy</h1><div class="eff">Effective: ${TOS_VERSION}</div><h2>Cancellation</h2><ul><li>You may cancel your subscription at any time through the &ldquo;Manage Subscription&rdquo; page within your account.</li><li>Cancellation takes effect at the end of your current billing period. You will retain access to the Service through that date.</li><li>Your subscription will not renew, and you will not be charged for any subsequent billing period.</li><li>We do not offer immediate cancellation with refund of unused time.</li></ul><h2>Refunds</h2><ul><li>All subscription fees are non-refundable.</li><li>We do not provide pro-rated refunds for unused portions of a billing period, refunds for early cancellation, or refunds for unused features.</li><li>Exceptions may be made at our sole discretion in cases of significant technical issues that prevented you from accessing the Service.</li></ul><h2>Contact</h2><p>For questions about your subscription or to request consideration of an exception, contact <a href="mailto:cbir@consol.org">cbir@consol.org</a>.</p><p>For the complete Terms of Service, see the <a href="/tos">Terms of Service</a> page.</p></div></body></html>`;
}

function accountHubPage(email, prefs, hasBilling){
  // Render the account hub: two card-style options laid out in a single
  // column. Each card describes what's behind it so the user can pick
  // without surprises. The Billing card behaves differently depending on
  // whether the user has a Stripe customer ID (admin/test accounts don't).
  const monthlyReportEnabled = prefs.monthlyReport !== false;
  const prefsStatus = monthlyReportEnabled
    ? `<span class="acct-status acct-status-on">Monthly report: on</span>`
    : `<span class="acct-status acct-status-off">Monthly report: off</span>`;
  const billingBody = hasBilling
    ? `<div class="acct-card-desc">Update your payment method, view past invoices, or cancel your subscription. Opens the secure Stripe billing portal.</div><a href="/account/billing" class="acct-card-action">Manage Billing &rarr;</a>`
    : `<div class="acct-card-desc">Billing isn't available for this account because it has no associated Stripe customer (e.g., admin or test account).</div><span class="acct-card-action acct-card-action-disabled">Manage Billing (unavailable)</span>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Account &mdash; California Building Industry Research Data Explorer</title><style>${PS}.card{max-width:560px}.acct-email{font-size:13px;color:var(--text-sec);text-align:center;margin:0 0 20px 0}.acct-email strong{color:var(--text)}.acct-card{background:rgba(31,25,61,.04);border:1px solid var(--border);border-radius:8px;padding:18px;margin-bottom:14px;text-align:left;transition:border-color .15s}.acct-card:hover{border-color:var(--accent)}.acct-card-title{font-size:16px;font-weight:600;color:var(--text);margin:0 0 6px 0;display:flex;align-items:center;justify-content:space-between}.acct-card-desc{font-size:13px;color:var(--text-sec);line-height:1.5;margin-bottom:12px}.acct-card-action{display:inline-block;font-size:14px;font-weight:600;color:var(--accent-active);text-decoration:none}.acct-card-action:hover{text-decoration:underline}.acct-card-action-disabled{color:var(--text-sec);font-style:italic;font-weight:400;cursor:not-allowed}.acct-status{display:inline-block;font-size:11px;font-weight:600;padding:3px 8px;border-radius:10px;text-transform:uppercase;letter-spacing:.04em}.acct-status-on{background:rgba(130,164,103,.20);color:#5a7644}.acct-status-off{background:rgba(31,25,61,.08);color:var(--text-sec)}.back-link{display:block;text-align:center;margin-top:18px;font-size:13px}</style></head><body><div class="auth-wrap"><img class="logo" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card"><h1>Account</h1><div class="acct-email">Signed in as <strong>${escapeHtml(email)}</strong></div>

<div class="acct-card">
  <div class="acct-card-title">Billing &amp; Subscription</div>
  ${billingBody}
</div>

<div class="acct-card">
  <div class="acct-card-title">Email Preferences ${prefsStatus}</div>
  <div class="acct-card-desc">Choose whether you receive the monthly data report email. Account and billing emails (verification, password reset, receipts) are always sent.</div>
  <a href="/account/preferences" class="acct-card-action">Manage Email Preferences &rarr;</a>
</div>

<div class="acct-card">
  <div class="acct-card-title">Change Password</div>
  <div class="acct-card-desc">Update your account password. You'll be signed out of all sessions and need to sign in again with your new password.</div>
  <a href="/account/password" class="acct-card-action">Change Password &rarr;</a>
</div>

<a href="/" class="back-link">Back to home</a>
</div></div></body></html>`;
}

function landingPage(){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>California Building Industry Research Data Explorer</title><style>${PS} .landing{max-width:600px;text-align:center} .landing h1{font-size:32px;margin-bottom:12px} .landing .sub{font-size:16px;margin-bottom:40px} .btn-explore{display:inline-block;padding:16px 40px;background:var(--accent);color:#fff;border-radius:10px;font-size:17px;font-weight:600;text-decoration:none;transition:opacity .15s} .btn-explore:hover{opacity:.9} .landing-links{margin-top:32px;display:flex;gap:16px;justify-content:center} .landing-links a{font-size:13px;color:var(--text-sec);text-decoration:none} .landing-links a:hover{color:var(--accent)}</style></head><body><div class="auth-wrap"><img class="logo logo-large" src="/static/assets/cbir_logo.png" alt="CBIR" /><div class="card landing"><h1>California Building Industry Research Data Explorer</h1><p class="sub">California Building Industry Research<br>Single Family Residential New Construction Energy Code Data</p><a href="/explorer" class="btn-explore">Begin Exploring Data</a><div class="landing-links"><a href="/account">Account</a><a href="/logout" style="color:var(--danger)">Log Out</a></div></div></div></body></html>`;
}

const NAV_STYLES = `.nav{max-width:1200px;margin:0 auto;padding:16px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;color:#fff} .nav-left{display:flex;align-items:center;gap:12px} .nav-logo{display:block;max-height:36px;width:auto} .nav-title{font-size:16px;font-weight:700;color:#fff} .nav-btn{padding:8px 16px;border-radius:8px;border:1.5px solid var(--accent-active);background:var(--accent);color:var(--accent-text);font-size:13px;font-weight:600;text-decoration:none;display:inline-flex;align-items:center;gap:4px;transition:background .15s,color .15s} .nav-btn:hover{background:var(--accent-active);color:var(--accent-active-text)} .nav-btn-danger{background:#7A1F1F;border-color:#5A1414;color:#fff} .nav-btn-danger:hover{background:#5A1414;color:#fff} .nav-btn-admin{background:var(--accent-active);border-color:var(--accent-active);color:var(--accent-active-text)}`;

// Generates the top nav HTML. The Admin link is only included if the
// current user is in ADMIN_EMAILS — non-admin users never see the link.
function navHtml(req) {
  const adminLink = isAdmin(req)
    ? `<a href="/admin" class="nav-btn nav-btn-admin">Admin</a>`
    : "";
  return `<div class="nav"><div class="nav-left"><img class="nav-logo" src="/static/assets/cbir_logo_nav.svg" alt="CBIR" /><div class="nav-title">California Building Industry Research Data Explorer</div></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><a href="/" class="nav-btn">Home</a><a href="/explorer" class="nav-btn">Explorer</a><a href="/terms" class="nav-btn">Key Terms</a><a href="/help" class="nav-btn">Help / FAQ</a>${adminLink}<a href="/account" class="nav-btn">Account</a><a href="/logout" class="nav-btn nav-btn-danger">Log Out</a></div></div>`;
}

// Backward-compat alias for any code paths that referenced the old constant.
const NAV_HTML = navHtml({});

function helpPage(req){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Help / FAQ - California Building Industry Research Data Explorer</title><style>${PS} ${NAV_STYLES} body{display:block;padding:0} .help-wrap{max-width:760px;margin:0 auto;padding:20px 20px 40px;color:#fff} .help-wrap h1{font-size:24px;margin-bottom:20px;text-align:center;color:#fff} .help-wrap h2{font-size:16px;margin-top:28px;margin-bottom:8px;color:#A8C98C} .help-wrap h3{font-size:14px;margin-top:16px;margin-bottom:6px;color:#fff} .help-wrap p{font-size:14px;color:#E5E7EB;line-height:1.7;margin-bottom:12px} .help-wrap ul{margin:8px 0 14px 22px;padding:0} .help-wrap li{font-size:14px;color:#E5E7EB;line-height:1.7;margin-bottom:6px} .help-wrap strong{color:#fff}</style></head><body>${navHtml(req)}<div class="help-wrap">
<h1>Help / FAQ</h1>

<h2>What is the California Building Industry Research Data Explorer?</h2>
<p>The California Building Industry Research Data Explorer is a web-based platform that provides aggregated analysis and visualization of California CHEERS CF2R building energy compliance data. It covers HVAC systems, fenestration, insulation, water heating, solar PV, battery storage, and all-electric analysis for residential single family new construction.</p>

<h2>What time period does the data cover?</h2>
<p>The data spans from Q4 2024 onward, based on the signature date of compliance documents filed with a California Energy Commission approved registry.</p>

<h2>How do I use the filters?</h2>
<p>Select a residential attribute category (e.g., HVAC, Water Heating) to load its chart. The page has three filter areas:</p>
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

function termsPage(req){
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Key Terms - California Building Industry Research Data Explorer</title><style>${PS} ${NAV_STYLES} body{display:block;padding:0} .terms-wrap{max-width:700px;margin:0 auto;padding:20px 20px 40px;color:#fff} .terms-wrap h1{font-size:24px;margin-bottom:8px;text-align:center;color:#fff} .terms-wrap .intro{font-size:13px;color:#D1D5DB;text-align:center;margin-bottom:24px} .terms-wrap dl{margin:0} .terms-wrap dt{font-size:15px;font-weight:600;margin-top:16px;padding-top:16px;border-top:1px solid rgba(255,255,255,.2);color:#fff} .terms-wrap dt:first-of-type{border-top:none;padding-top:0;margin-top:0} .terms-wrap dd{font-size:14px;color:#E5E7EB;line-height:1.7;margin:4px 0 0 0}</style></head><body>${navHtml(req)}<div class="terms-wrap"><h1>Key Terms</h1><p class="intro">Definitions of acronyms and technical terms used in the Data Explorer.</p><dl><dt>AFUE — Annual Fuel Utilization Efficiency</dt><dd>A measure of how efficiently a gas furnace converts fuel to heat over the course of a year. Expressed as a percentage; higher values indicate greater efficiency. For example, a 95 AFUE furnace converts 95% of its fuel into usable heat.</dd><dt>Blower Door Test</dt><dd>A diagnostic test used to measure the airtightness of a building envelope. A calibrated fan is mounted in an exterior doorway and depressurizes the home to 50 Pascals, while instruments measure the resulting airflow in cubic feet per minute (CFM50). A lower CFM50 reading indicates a tighter home with less air leakage.</dd><dt>CFA — Conditioned Floor Area</dt><dd>The total floor area in square feet of a home that is heated or cooled by the HVAC system. Does not include unconditioned spaces such as garages or unheated storage areas.</dd><dt>CFM50 — Cubic Feet per Minute at 50 Pascals</dt><dd>A measurement of air leakage in a home, obtained through a blower door test. The test pressurizes the home to 50 Pascals and measures how much air escapes. Lower values indicate a tighter, more energy-efficient building envelope.</dd><dt>CF2R — Compliance Form 2R</dt><dd>California Title 24 compliance documentation forms used for residential buildings. Each form type covers a specific building system (e.g., HVAC, water heating, envelope).</dd><dt>CHEERS — California Home Energy Efficiency Rating Services</dt><dd>A California Energy Commission approved registry that houses building energy compliance documents for new residential construction.</dd><dt>DHW — Domestic Hot Water</dt><dd>The hot water system used in a home for bathing, cooking, cleaning, and other household purposes. In the context of this tool, DHW refers to the water heating system type and fuel source.</dd><dt>HSPF2 — Heating Seasonal Performance Factor 2</dt><dd>A measure of the heating efficiency of a heat pump over an entire heating season. Higher values indicate greater efficiency. HSPF2 is the updated metric under the 2023 federal testing standard; older HSPF values are converted to HSPF2 by multiplying by 0.85.</dd><dt>HVAC — Heating, Ventilation, and Air Conditioning</dt><dd>The mechanical systems responsible for heating, cooling, and ventilating a home. In this tool, HVAC data includes system type (heat pump, gas furnace, electric resistance), heating efficiency (AFUE, HSPF2), and cooling efficiency (SEER2).</dd><dt>kW — Kilowatt</dt><dd>A unit of electrical power equal to 1,000 watts. Used in this tool to describe the rated output capacity of solar photovoltaic (PV) arrays.</dd><dt>kWh — Kilowatt-hour</dt><dd>A unit of energy equal to one kilowatt of power sustained for one hour. Used in this tool to describe the storage capacity of battery systems.</dd><dt>PV — Photovoltaic</dt><dd>A technology that converts sunlight directly into electricity using semiconductor materials. Solar PV arrays are the solar panel systems installed on residential rooftops.</dd><dt>R-Value</dt><dd>A measure of thermal resistance used to rate insulation effectiveness. Higher R-values indicate better insulating performance. Used for ceiling, wall, and slab insulation in this tool.</dd><dt>SEER2 — Seasonal Energy Efficiency Ratio 2</dt><dd>A measure of the cooling efficiency of an air conditioner or heat pump over an entire cooling season. Higher values indicate greater efficiency. SEER2 is the updated metric under the 2023 federal testing standard; older SEER values are converted to SEER2 by multiplying by 0.95.</dd><dt>SHGC — Solar Heat Gain Coefficient</dt><dd>A measure of how much solar radiation passes through a window or sliding glass door. Expressed as a value between 0 and 1; lower values mean less solar heat enters the home. In hot climates, lower SHGC values are preferred to reduce cooling loads.</dd><dt>U-Factor</dt><dd>A measure of how well a window or sliding glass door insulates. Expressed in BTU/(hr·ft²·°F); lower values indicate better insulating performance. U-Factor measures total heat transfer including conduction, convection, and radiation through the glazing assembly.</dd><dt>UEF — Uniform Energy Factor</dt><dd>A measure of water heater energy efficiency that accounts for standby losses, cycling losses, and recovery efficiency. Higher values indicate greater efficiency. UEF replaced the older Energy Factor (EF) metric.</dd></dl></div></body></html>`;
}

// ============================================================================
//  Admin page
// ============================================================================
//
// Server-rendered admin dashboard with three sections:
//   1. At-a-glance stats (active users, totals, recent errors)
//   2. Logs management — three Download buttons (week / 30days / all) and
//      a red Delete All button with a confirmation modal
//   3. Recent events preview table (last 50)
//
// All data is fetched after page load via /api/admin/stats and rendered
// client-side. The download buttons are anchor tags pointing at
// /api/admin/events/download with a `range` query param — the browser
// downloads the CSV directly as a file.
// ============================================================================
function adminPage(req){
  const adminCSS = `
    .admin-wrap{max-width:1100px;margin:0 auto;padding:20px}
    .admin-wrap h1{font-size:26px;margin-bottom:6px}
    .admin-wrap .sub{color:var(--text-sec);font-size:13px;margin-bottom:24px}
    .stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:28px}
    .stat-card{background:var(--bg-alt);border:1px solid var(--border);border-radius:10px;padding:14px}
    .stat-card .label{font-size:11px;color:var(--text-sec);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px}
    .stat-card .value{font-size:24px;font-weight:700;color:var(--text)}
    .panel{background:var(--bg-alt);border:1px solid var(--border);border-radius:10px;padding:18px;margin-bottom:20px}
    .panel h2{font-size:16px;margin-bottom:12px;color:var(--accent)}
    .panel-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
    .btn{display:inline-flex;align-items:center;gap:6px;padding:9px 16px;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;border:1px solid var(--border);background:var(--bg);color:var(--text);cursor:pointer}
    .btn:hover{border-color:var(--accent)}
    .btn-primary{background:var(--accent);color:#fff;border-color:var(--accent)}
    .btn-primary:hover{opacity:.92}
    .btn-danger{background:#dc2626;color:#fff;border-color:#dc2626}
    .btn-danger:hover{background:#b91c1c;border-color:#b91c1c}
    table.events{width:100%;border-collapse:collapse;font-size:12px}
    table.events th,table.events td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}
    table.events th{color:var(--text-sec);font-weight:600;text-transform:uppercase;font-size:10px;letter-spacing:.5px}
    table.events td.payload{font-family:monospace;font-size:11px;color:var(--text-sec);max-width:380px;word-break:break-word}
    .top-list{list-style:none;padding:0;margin:0}
    .top-list li{display:flex;justify-content:space-between;padding:6px 0;font-size:13px;border-bottom:1px solid var(--border)}
    .top-list li:last-child{border-bottom:none}
    .top-list .label{color:var(--text)}
    .top-list .count{color:var(--text-sec);font-variant-numeric:tabular-nums}
    .modal-backdrop{position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:1000}
    .modal-backdrop.hidden{display:none}
    .modal{background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:24px;max-width:440px;width:90%;box-shadow:0 12px 40px rgba(0,0,0,.3)}
    .modal h3{font-size:18px;margin-bottom:10px;color:var(--danger)}
    .modal p{font-size:14px;color:var(--text-sec);line-height:1.6;margin-bottom:16px}
    .modal .actions{display:flex;gap:10px;justify-content:flex-end}
    .empty{padding:14px;text-align:center;color:var(--text-sec);font-size:13px}
    .columns{display:grid;grid-template-columns:1fr 1fr;gap:18px}
    @media(max-width:720px){.columns{grid-template-columns:1fr}}
  `;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Admin - California Building Industry Research Data Explorer</title><style>${PS} ${NAV_STYLES} body{display:block;padding:0} ${adminCSS}</style></head><body>${navHtml(req)}
<div class="admin-wrap">
  <h1>Admin Dashboard</h1>
  <p class="sub">Activity logs, usage stats, and system health.</p>

  <div class="stats-grid" id="stats-grid">
    <div class="stat-card"><div class="label">Loading...</div><div class="value">—</div></div>
  </div>

  <div class="panel">
    <h2>Activity logs</h2>
    <p style="font-size:13px;color:var(--text-sec);margin-bottom:14px">Download CSV files of activity events. Past Week and Past 30 Days cover events with timestamps in those windows; All exports the entire log table.</p>
    <div class="panel-row">
      <a href="/api/admin/events/download?range=week" class="btn btn-primary">Download · Past Week</a>
      <a href="/api/admin/events/download?range=30days" class="btn btn-primary">Download · Past 30 Days</a>
      <a href="/api/admin/events/download?range=all" class="btn btn-primary">Download · All</a>
      <div style="flex:1"></div>
      <button id="delete-btn" class="btn btn-danger">Delete All Logs</button>
    </div>
  </div>

  <div class="panel">
    <h2>Bulk chart export</h2>
    <p style="font-size:13px;color:var(--text-sec);margin-bottom:14px">Generate a bar chart for every (residential attribute category × attribute) combination, in two time groupings (Year-Quarter and Year-Month). Generates a bar chart for every (residential attribute category × attribute) combination by quarter, for statewide totals and then each of the 16 California climate zones. The download is a single Word document (Quarterly Charts.docx) with one section per area; charts are embedded as high-resolution images so previews work in Teams, Outlook, Word desktop, and Word Online. Generation runs in the background and typically takes several minutes.</p>
    <div class="panel-row">
      <button id="charts-start-btn" class="btn btn-primary">Generate Charts</button>
      <a id="charts-download-btn" class="btn btn-primary hidden" style="display:none">Download ZIP</a>
      <button id="charts-cancel-btn" class="btn btn-danger hidden" style="display:none">Cancel</button>
      <div style="flex:1"></div>
      <span id="charts-status" style="font-size:13px;color:var(--text-sec)"></span>
    </div>
    <div id="charts-progress-wrap" class="hidden" style="margin-top:12px">
      <div style="height:8px;background:var(--border);border-radius:4px;overflow:hidden">
        <div id="charts-progress-bar" style="height:100%;width:0%;background:var(--accent);transition:width .25s ease"></div>
      </div>
    </div>
  </div>

  <div class="panel">
    <h2>Total construction activity by climate zone</h2>
    <p style="font-size:13px;color:var(--text-sec);margin-bottom:14px">Generates a single stacked bar chart — one bar per quarter, full bar height is statewide activity, each stacked segment is one climate zone. Automatically picks whichever of the home-level categories (Fenestration, Blower Door, Insulation, All-Electric) currently has the most climate-zone-complete records as the basis, so activity here always means number of homes — not HVAC systems, water heaters, or installations, which can be more than one per home. The chart's subtitle names which category was used and how complete it was. Downloads instantly as an SVG.</p>
    <div class="panel-row">
      <a href="/api/admin/charts/construction-activity" class="btn btn-primary">Generate Chart</a>
    </div>
  </div>

  <div class="panel">
    <h2>Monthly Report Email</h2>
    <p style="font-size:13px;color:var(--text-sec);margin-bottom:14px">
      Send the Quarterly Charts document from the most recent chart export to all active paying subscribers (who have not opted out).
      Each email includes a CAN-SPAM compliant footer with a single-click unsubscribe link.
      <strong>Generate Charts first</strong> — the most recently completed chart job is what gets attached.
    </p>
    <div class="panel-row">
      <button id="email-preview-btn" class="btn btn-primary">Preview Recipients</button>
      <button id="email-test-btn" class="btn btn-primary" disabled>Send Test to Me</button>
      <button id="email-send-btn" class="btn btn-danger" disabled>Send to All Subscribers</button>
      <button id="email-cancel-btn" class="btn btn-danger hidden" style="display:none">Cancel</button>
      <div style="flex:1"></div>
      <span id="email-status" style="font-size:13px;color:var(--text-sec)"></span>
    </div>
    <div id="email-progress-wrap" class="hidden" style="margin-top:12px">
      <div style="height:8px;background:var(--border);border-radius:4px;overflow:hidden">
        <div id="email-progress-bar" style="height:100%;width:0%;background:var(--accent);transition:width .25s ease"></div>
      </div>
    </div>
    <div id="email-recipients" style="margin-top:12px;font-size:12px;color:var(--text-sec)"></div>
  </div>

  <div class="columns">
    <div class="panel">
      <h2>Top events (past 7 days)</h2>
      <ul class="top-list" id="top-events"><li><span class="label">Loading...</span></li></ul>
    </div>
    <div class="panel">
      <h2>Top categories queried (past 7 days)</h2>
      <ul class="top-list" id="top-tables"><li><span class="label">Loading...</span></li></ul>
    </div>
  </div>

  <div class="panel">
    <h2>Recent events</h2>
    <p style="font-size:12px;color:var(--text-sec);margin-bottom:10px">Most recent 50 events from the past 7 days.</p>
    <div id="events-table-wrap"><div class="empty">Loading...</div></div>
  </div>
</div>

<div id="confirm-modal" class="modal-backdrop hidden">
  <div class="modal">
    <h3>Delete all activity logs?</h3>
    <p>This will permanently remove every event from the database. This action cannot be undone. Are you sure?</p>
    <div class="actions">
      <button id="confirm-cancel" class="btn">Cancel</button>
      <button id="confirm-delete" class="btn btn-danger">Yes, Delete All</button>
    </div>
  </div>
</div>

<script>
const $=id=>document.getElementById(id);
function escHtml(s){if(s===null||s===undefined)return"";return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");}

async function loadStats(){
  try {
    const r = await fetch("/api/admin/stats");
    if (!r.ok) throw new Error(r.statusText);
    const s = await r.json();
    const cards = [
      ["Total events", s.total],
      ["Total users seen", s.totalUsers],
      ["Active today", s.dau],
      ["Active this week", s.wau],
      ["Active this month", s.mau],
      ["Events today", s.eventsToday],
    ];
    $("stats-grid").innerHTML = cards.map(([l,v]) =>
      '<div class="stat-card"><div class="label">' + escHtml(l) + '</div><div class="value">' + (v==null?"—":Number(v).toLocaleString()) + '</div></div>'
    ).join("");
    if (s.topEvents && s.topEvents.length) {
      $("top-events").innerHTML = s.topEvents.map(e =>
        '<li><span class="label">' + escHtml(e.event) + '</span><span class="count">' + Number(e.c).toLocaleString() + '</span></li>'
      ).join("");
    } else {
      $("top-events").innerHTML = '<li><span class="label" style="color:var(--text-sec)">No events yet</span></li>';
    }
    if (s.topTables && s.topTables.length) {
      $("top-tables").innerHTML = s.topTables.map(e =>
        '<li><span class="label">' + escHtml(e.table) + '</span><span class="count">' + Number(e.c).toLocaleString() + '</span></li>'
      ).join("");
    } else {
      $("top-tables").innerHTML = '<li><span class="label" style="color:var(--text-sec)">No queries yet</span></li>';
    }
  } catch (e) {
    $("stats-grid").innerHTML = '<div class="stat-card"><div class="label">Error</div><div class="value" style="font-size:13px;color:var(--danger)">' + escHtml(e.message) + '</div></div>';
  }
}

async function loadEvents(){
  try {
    const r = await fetch("/api/admin/events?range=week&limit=50");
    if (!r.ok) throw new Error(r.statusText);
    const data = await r.json();
    const events = data.events || [];
    const wrap = $("events-table-wrap");
    if (!events.length) { wrap.innerHTML = '<div class="empty">No events in the past 7 days.</div>'; return; }
    const rows = events.map(e => {
      const ts = e.ts ? e.ts.replace("T", " ").replace("Z", "").slice(0, 19) : "";
      let payload = e.payload || "";
      if (payload.length > 200) payload = payload.slice(0, 200) + "…";
      return '<tr>' +
        '<td>' + escHtml(ts) + '</td>' +
        '<td>' + escHtml(e.email || "") + '</td>' +
        '<td>' + escHtml(e.event || "") + '</td>' +
        '<td>' + (e.duration_ms == null ? "" : e.duration_ms + "ms") + '</td>' +
        '<td class="payload">' + escHtml(payload) + '</td>' +
        '</tr>';
    }).join("");
    wrap.innerHTML = '<table class="events"><thead><tr>' +
      '<th>Time</th><th>User</th><th>Event</th><th>Dur</th><th>Payload</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>';
  } catch (e) {
    $("events-table-wrap").innerHTML = '<div class="empty" style="color:var(--danger)">Error: ' + escHtml(e.message) + '</div>';
  }
}

$("delete-btn").onclick = () => $("confirm-modal").classList.remove("hidden");
$("confirm-cancel").onclick = () => $("confirm-modal").classList.add("hidden");
$("confirm-modal").onclick = (e) => { if (e.target === $("confirm-modal")) $("confirm-modal").classList.add("hidden"); };
$("confirm-delete").onclick = async () => {
  const btn = $("confirm-delete");
  btn.disabled = true; btn.textContent = "Deleting...";
  try {
    const r = await fetch("/api/admin/events", { method: "DELETE" });
    const data = await r.json();
    if (!r.ok || data.error) throw new Error(data.error || r.statusText);
    $("confirm-modal").classList.add("hidden");
    btn.disabled = false; btn.textContent = "Yes, Delete All";
    alert("Deleted " + (data.deletedCount || 0) + " events.");
    loadStats(); loadEvents();
  } catch (e) {
    btn.disabled = false; btn.textContent = "Yes, Delete All";
    alert("Delete failed: " + e.message);
  }
};

// ── Bulk chart export ──
//
// Click Generate → POST /start, get jobId, begin polling every 2s.
// Polling reads progress until state === "complete" or "error".
// On complete, swap UI to show the Download button.

let chartsCurrentJobId = null;
let chartsPollTimer = null;

function chartsSetState(state, message) {
  const startBtn = $("charts-start-btn");
  const dlBtn = $("charts-download-btn");
  const cancelBtn = $("charts-cancel-btn");
  const status = $("charts-status");
  const progressWrap = $("charts-progress-wrap");
  startBtn.classList.toggle("hidden", state === "running" || state === "complete");
  startBtn.style.display = (state === "running" || state === "complete") ? "none" : "";
  dlBtn.classList.toggle("hidden", state !== "complete");
  dlBtn.style.display = state === "complete" ? "" : "none";
  cancelBtn.classList.toggle("hidden", state !== "running");
  cancelBtn.style.display = state === "running" ? "" : "none";
  progressWrap.classList.toggle("hidden", state !== "running");
  if (status) status.textContent = message || "";
}

async function chartsPoll() {
  if (!chartsCurrentJobId) return;
  try {
    const r = await fetch("/api/admin/charts/job/" + chartsCurrentJobId + "/status");
    if (!r.ok) {
      // Job vanished. Reset.
      chartsCurrentJobId = null;
      chartsSetState("idle", "");
      return;
    }
    const s = await r.json();
    const pct = s.total > 0 ? Math.round((s.progress / s.total) * 100) : 0;
    if (s.state === "running") {
      $("charts-progress-bar").style.width = pct + "%";
      chartsSetState("running",
        s.total > 0
          ? ("Generating chart " + s.progress + " of " + s.total + " (" + pct + "%)…")
          : "Preparing…");
      chartsPollTimer = setTimeout(chartsPoll, 2000);
    } else if (s.state === "complete") {
      const dl = $("charts-download-btn");
      dl.href = s.downloadUrl;
      dl.textContent = "Download ZIP";
      const errMsg = (s.errors && s.errors.length) ? (" (" + s.errors.length + " chart" + (s.errors.length===1?"":"s") + " skipped due to errors)") : "";
      // PNG fallback diagnostic — let the admin know whether Teams/Outlook will preview correctly.
      let pngMsg = "";
      if (s.hasPngFallback) {
        pngMsg = " PNG fallbacks generated for " + (s.pngFallbackCount || 0) + " charts (Word docs will preview in Teams/Outlook).";
      } else {
        pngMsg = " WARNING: image library not loaded — Word docs may not preview in Teams/Outlook." + (s.sharpError ? " (Reason: " + s.sharpError + ")" : "");
      }
      chartsSetState("complete", "Generated " + s.progress + " of " + s.total + " charts" + errMsg + "." + pngMsg);
      chartsCurrentJobId = null;
    } else if (s.state === "error") {
      chartsSetState("idle", "Failed: " + (s.error || "unknown error"));
      chartsCurrentJobId = null;
    } else if (s.state === "cancelled") {
      chartsSetState("idle", "Cancelled.");
      chartsCurrentJobId = null;
    }
  } catch (e) {
    console.error("Chart poll error:", e);
    chartsPollTimer = setTimeout(chartsPoll, 4000);
  }
}

$("charts-start-btn").onclick = async () => {
  chartsSetState("running", "Starting…");
  $("charts-progress-bar").style.width = "0%";
  try {
    const r = await fetch("/api/admin/charts/start", { method: "POST" });
    const data = await r.json();
    if (!r.ok || data.error) throw new Error(data.error || r.statusText);
    chartsCurrentJobId = data.jobId;
    if (chartsPollTimer) clearTimeout(chartsPollTimer);
    chartsPoll();
  } catch (e) {
    chartsSetState("idle", "Failed to start: " + e.message);
  }
};

$("charts-cancel-btn").onclick = async () => {
  if (!chartsCurrentJobId) return;
  if (!confirm("Cancel chart generation? In-progress charts will be discarded.")) return;
  try {
    await fetch("/api/admin/charts/job/" + chartsCurrentJobId, { method: "DELETE" });
  } catch (e) {}
  if (chartsPollTimer) clearTimeout(chartsPollTimer);
  chartsCurrentJobId = null;
  chartsSetState("idle", "Cancelled.");
};

// ─── Monthly Report Email ───────────────────────────────────────────────
// State machine mirrors the chart-generation panel: idle / running / complete.
// The "Send Test to Me" and "Send to All" buttons stay disabled until a
// chart export has completed in this session (we need its job ID to attach
// the docx).
let emailLatestChartJobId = null; // set when a chart job completes
let emailCurrentJobId = null;
let emailPollTimer = null;

function emailSetState(state, msg) {
  $("email-status").textContent = msg || "";
  const wrap = $("email-progress-wrap");
  if (state === "running") {
    wrap.classList.remove("hidden");
    wrap.style.display = "";
    $("email-cancel-btn").classList.remove("hidden");
    $("email-cancel-btn").style.display = "";
    $("email-preview-btn").disabled = true;
    $("email-test-btn").disabled = true;
    $("email-send-btn").disabled = true;
  } else {
    wrap.classList.add("hidden");
    wrap.style.display = "none";
    $("email-cancel-btn").classList.add("hidden");
    $("email-cancel-btn").style.display = "none";
    $("email-preview-btn").disabled = false;
    // Enable the send buttons only if we have a chart job to attach
    const ready = !!emailLatestChartJobId;
    $("email-test-btn").disabled = !ready;
    $("email-send-btn").disabled = !ready;
  }
}

// Watch the chart-job state so we know when a chart export completes
// and store the job ID for the email send.
const _origChartsSetState = chartsSetState;
chartsSetState = function(state, msg) {
  _origChartsSetState(state, msg);
  if (state === "complete" && chartsCurrentJobId) {
    emailLatestChartJobId = chartsCurrentJobId;
    emailSetState("idle", "Latest chart export ready to send.");
  }
};

async function emailPoll() {
  if (!emailCurrentJobId) return;
  try {
    const r = await fetch("/api/admin/email/job/" + emailCurrentJobId + "/status");
    if (!r.ok) {
      emailSetState("idle", "Failed to fetch status.");
      emailCurrentJobId = null;
      return;
    }
    const s = await r.json();
    if (s.state === "running") {
      const pct = s.total ? Math.round((s.progress / s.total) * 100) : 0;
      $("email-progress-bar").style.width = pct + "%";
      emailSetState("running", "Sending " + s.progress + " of " + s.total + " (" + pct + "%)" + (s.errors && s.errors.length ? " — " + s.errors.length + " errors" : ""));
      emailPollTimer = setTimeout(emailPoll, 2000);
    } else if (s.state === "complete") {
      const successCount = s.total - (s.errors ? s.errors.length : 0);
      const summary = "Sent " + successCount + " of " + s.total + (s.errors && s.errors.length ? " — " + s.errors.length + " failed" : "");
      emailSetState("idle", summary);
      if (s.errors && s.errors.length) {
        $("email-recipients").innerHTML = "<strong>Errors:</strong><br>" +
          s.errors.slice(0, 10).map(e => escHtml(e.recipient) + ": " + escHtml(e.error)).join("<br>") +
          (s.errors.length > 10 ? "<br>... and " + (s.errors.length - 10) + " more" : "");
      }
      emailCurrentJobId = null;
    } else if (s.state === "error") {
      emailSetState("idle", "Failed: " + (s.error || "unknown"));
      emailCurrentJobId = null;
    } else if (s.state === "cancelled") {
      emailSetState("idle", "Cancelled.");
      emailCurrentJobId = null;
    }
  } catch (e) {
    emailPollTimer = setTimeout(emailPoll, 4000);
  }
}

$("email-preview-btn").onclick = async () => {
  $("email-recipients").innerHTML = "Loading...";
  try {
    const r = await fetch("/api/admin/email/preview-recipients");
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.statusText);
    let html = "<strong>" + data.eligibleCount + "</strong> eligible recipients";
    if (data.ineligibleCount) {
      html += " (" + data.ineligibleCount + " ineligible: " + data.ineligible.map(i => i.reason).filter((v,i,a)=>a.indexOf(v)===i).join(", ") + ")";
    }
    if (data.eligible.length) {
      const sample = data.eligible.slice(0, 5).join(", ");
      const more = data.eligible.length > 5 ? " ... and " + (data.eligible.length - 5) + " more" : "";
      html += "<br><span style='font-size:11px'>" + escHtml(sample) + escHtml(more) + "</span>";
    }
    $("email-recipients").innerHTML = html;
  } catch (e) {
    $("email-recipients").innerHTML = "<span style='color:var(--danger)'>" + escHtml(e.message) + "</span>";
  }
};

async function startEmailSend(testMode) {
  if (!emailLatestChartJobId) {
    alert("Generate a chart export first — the latest one is what gets attached.");
    return;
  }

  // Check data freshness BEFORE prompting for subject/intro, so the admin
  // sees the warning early and can abort without typing everything first.
  let freshness = null;
  try {
    const fr = await fetch("/api/admin/email/data-freshness");
    if (fr.ok) freshness = await fr.json();
  } catch (e) {
    console.warn("Could not check data freshness:", e);
    // If the check fails we don't block the send. Worst case the admin
    // proceeds without a warning. Reporting the failure isn't worth
    // blocking a legitimate send for.
  }

  const subjectDefault = "CBIR Monthly Report — " + new Date().toLocaleString("en-US", { month: "long", year: "numeric" });
  const subject = prompt("Email subject:", subjectDefault);
  if (!subject) return;
  const introDefault = "";
  const intro = prompt("Optional custom intro paragraph (leave blank for default):", introDefault);
  // intro = null means cancelled. Empty string means use default.
  if (intro === null) return;
  // Quarterly attachment: pre-suggest TRUE when we're in the month after
  // a quarter ends (Jan, Apr, Jul, Oct), FALSE otherwise. The admin can
  // override either way per send. JS getMonth() returns 0=Jan, 3=Apr,
  // 6=Jul, 9=Oct.
  const m = new Date().getMonth();
  const isQuarterlyMonth = (m === 0 || m === 3 || m === 6 || m === 9);
  const quarterlyPrompt = isQuarterlyMonth
    ? "It's " + new Date().toLocaleString("en-US", { month: "long" }) + " \u2014 a new quarter just ended. Include the Quarterly Charts docx as a second attachment?\\n\\nClick OK to include Quarterly + Monthly. Click Cancel to send Monthly only."
    : "It's " + new Date().toLocaleString("en-US", { month: "long" }) + " \u2014 no new quarter to report. Send Monthly only?\\n\\nClick OK for Monthly only. Click Cancel to also include the Quarterly Charts docx anyway.";
  const quarterlyAnswer = confirm(quarterlyPrompt);
  // For Jan/Apr/Jul/Oct: OK=include quarterly, Cancel=monthly only
  // For other months: OK=monthly only, Cancel=include quarterly (admin override)
  const includeQuarterly = isQuarterlyMonth ? quarterlyAnswer : !quarterlyAnswer;
  const attachmentSummary = includeQuarterly
    ? "Attachments: Monthly + Quarterly Charts"
    : "Attachments: Monthly Charts only";

  // Now that we know what the admin wants to send, surface the staleness
  // warnings that are relevant to THIS particular send. Monthly is always
  // included, so monthlyStale always matters. Quarterly only matters if
  // they're including it.
  if (freshness && freshness.hasData) {
    const warnings = [];
    if (freshness.monthlyStale) {
      warnings.push("\u26A0 MONTHLY DATA IS STALE\\n" +
        "Expected data through " + freshness.expectedLatestMonth + ", but database only has data through " + freshness.dataLatestMonth + ".\\n" +
        "The Monthly Charts attachment may be missing the most recent month.");
    }
    if (includeQuarterly && freshness.quarterlyStale) {
      warnings.push("\u26A0 QUARTERLY DATA IS STALE\\n" +
        "Expected data through " + freshness.expectedLatestQuarter + ", but database only has data through " + freshness.dataLatestQuarter + ".\\n" +
        "The Quarterly Charts attachment may be missing the most recent quarter.");
    }
    if (warnings.length) {
      const proceed = confirm(warnings.join("\\n\\n") + "\\n\\nProceed with the send anyway?");
      if (!proceed) return;
    }
  }

  const confirmMsg = testMode
    ? "Send a test email (to you only) with subject:\\n\\n" + subject + "\\n\\n" + attachmentSummary + "\\n\\nProceed?"
    : "Send the monthly report to ALL active subscribers with subject:\\n\\n" + subject + "\\n\\n" + attachmentSummary + "\\n\\nThis cannot be undone. Proceed?";
  if (!confirm(confirmMsg)) return;
  emailSetState("running", testMode ? "Sending test..." : "Starting send...");
  $("email-progress-bar").style.width = "0%";
  try {
    const r = await fetch("/api/admin/email/start-monthly-report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chartJobId: emailLatestChartJobId, subject, intro, testMode, includeQuarterly }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.statusText);
    emailCurrentJobId = data.jobId;
    if (emailPollTimer) clearTimeout(emailPollTimer);
    emailPoll();
  } catch (e) {
    emailSetState("idle", "Failed: " + e.message);
  }
}

$("email-test-btn").onclick = () => startEmailSend(true);
$("email-send-btn").onclick = () => startEmailSend(false);

$("email-cancel-btn").onclick = async () => {
  if (!emailCurrentJobId) return;
  if (!confirm("Cancel the in-progress send? Emails already sent will not be recalled.")) return;
  try {
    await fetch("/api/admin/email/job/" + emailCurrentJobId, { method: "DELETE" });
  } catch (e) {}
  if (emailPollTimer) clearTimeout(emailPollTimer);
  emailCurrentJobId = null;
  emailSetState("idle", "Cancelled.");
};

emailSetState("idle", "Generate a chart export to enable.");

loadStats();
loadEvents();
</script>
</body></html>`;
}

// ============================================================================
//  Server startup
// ============================================================================
//
// Boot sequence:
//   1. Download the SQLite database from Dropbox if missing or out of date
//   2. Open the SQLite database and create / refresh the
//      water_heating_combined view
//   3. Load the zip→county and zip→city geographic lookups from /geo
//   4. Start listening on PORT (3000 locally; supplied by Railway in prod)
//
// The async wrapper exists because downloadDatabase() returns a promise.
// Express's app.listen() is synchronous but everything around it can be
// async without trouble.
// ============================================================================

(async () => {
  await downloadDatabase();
  initDatabase();
  loadGeoLookups();
  initEventsDatabase();
  seedTestUsersIfPresent();
  app.listen(PORT,"0.0.0.0",()=>{
    console.log(`\nCalifornia Building Industry Research Data Explorer running at ${APP_URL}`);
    console.log(`Database: ${DB_PATH}`);
    VISIBLE_TABLES.forEach(t=>{try{const c=db.prepare(`SELECT COUNT(*) as c FROM "${t}"`).get().c;console.log(`  ${TABLE_DISPLAY_NAMES[t]||t}: ${c.toLocaleString()} rows`);}catch(e){console.log(`  ${t}: not found`);}});
    console.log(`${Object.keys(loadUsers()).length} registered users\n`);
    if(!PRICE_ID||PRICE_ID.includes("xxxx"))console.log("STRIPE_PRICE_ID not set.\n");
  });
})();
