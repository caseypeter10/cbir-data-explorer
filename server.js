const express = require("express");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const XLSX = require("xlsx");

// Load .env
try {
  const env = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  env.split("\n").forEach((line) => {
    const [key, ...val] = line.split("=");
    if (key && !key.startsWith("#") && key.trim()) {
      process.env[key.trim()] = val.join("=").trim();
    }
  });
} catch (e) {
  console.warn("No .env file found.");
}

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "change-me-please";
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const PRICE_ID = process.env.STRIPE_PRICE_ID;

// ── Constants ───────────────────────────────────────────────

const CLIMATE_COL = "DocumentData.cF2RMCH01aE.Section_A.A02_ClimateZone";

// All possible climate zone column names
const CLIMATE_COL_CANDIDATES = [
  "DocumentData.cF2RMCH01aE.Section_A.A02_ClimateZone",
  "DocumentData.cF2RPVB01E.Section_A.A03_ClimateZone",
  "DocumentData.cF2RPVB02E.Section_A.A03_ClimateZone",
  "CZ",
  "cz",
  "Climate Zone",
  "ClimateZone",
  "climate zone",
  "Climate_Zone",
];

function findClimateCol(columns) {
  for (const candidate of CLIMATE_COL_CANDIDATES) {
    if (columns.includes(candidate)) return candidate;
  }
  // Case-insensitive partial match
  for (const col of columns) {
    const lower = col.toLowerCase().trim();
    if (lower === "cz" || lower === "climate zone" || lower === "climatezone" || lower === "climate_zone") return col;
  }
  // Also check if any column ends with "ClimateZone" or "climatezone"
  for (const col of columns) {
    if (col.toLowerCase().endsWith("climatezone")) return col;
  }
  return null;
}
const MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DATE_COL_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

// ── Data helpers ────────────────────────────────────────────

const datasets = {};

function parseDate(val) {
  if (!val) return null;
  const d = new Date(val);
  return isNaN(d) ? null : d;
}

function findDateCol(rows) {
  if (!rows.length) return null;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    for (const col of Object.keys(rows[i])) {
      const val = String(rows[i][col] ?? "");
      if (DATE_COL_PATTERN.test(val)) return col;
    }
  }
  return null;
}

function filterRows(rows) {
  const dc = findDateCol(rows);
  if (!dc) return rows;
  return rows.filter((r) => {
    const d = parseDate(r[dc]);
    if (!d) return true;
    const y = d.getFullYear(), m = d.getMonth();
    if (y < 2024) return false;
    if (y === 2024 && m < 9) return false;
    return true;
  });
}

// Sheet visibility overrides
const SHEET_OVERRIDES = {
  "PLB02": ["Combined"],
  "PLB22": ["Combined"],
  "ENV20": ["Data"],
};

function getVisibleSheets(filename, allSheetNames) {
  for (const [key, allowed] of Object.entries(SHEET_OVERRIDES)) {
    if (filename.toUpperCase().includes(key.toUpperCase())) {
      return allSheetNames.filter((s) => allowed.includes(s));
    }
  }
  return allSheetNames;
}

function loadDataFiles() {
  const dataDir = path.join(__dirname, "data");
  if (!fs.existsSync(dataDir)) { fs.mkdirSync(dataDir); return; }

  const files = fs.readdirSync(dataDir).filter((f) => {
    const ext = path.extname(f).toLowerCase();
    return [".csv", ".xlsx", ".xls"].includes(ext) && !f.startsWith("~$");
  });

  files.forEach((filename) => {
    try {
      const filepath = path.join(dataDir, filename);
      const wb = XLSX.readFile(filepath, { cellDates: true });
      const sheets = {};

      const visibleSheets = getVisibleSheets(filename, wb.SheetNames);

      wb.SheetNames.forEach((sheetName) => {
        if (!visibleSheets.includes(sheetName)) {
          console.log(`    Sheet "${sheetName}": skipped (hidden)`);
          return;
        }
        const rawRows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: "", raw: false, dateNF: "yyyy-mm-dd" });

        // Clean headers
        let rows = rawRows.map((r) => {
          const c = {};
          Object.keys(r).forEach((k) => { c[k.trim()] = r[k]; });
          return c;
        });

        // Filter by date
        rows = filterRows(rows);

        const allColumns = rows.length > 0 ? Object.keys(rows[0]) : [];
        const dateCol = findDateCol(rows);
        const climateCol = findClimateCol(allColumns);

        // Detect which columns are non-numeric (useful for split-by) 
        // Keep: date col, climate col, and string/categorical columns
        // Drop: large numeric-only columns that aren't useful for grouping
        const keepCols = new Set();
        if (dateCol) keepCols.add(dateCol);
        if (climateCol) keepCols.add(climateCol);

        allColumns.forEach((col) => {
          // Always keep columns with short unique value counts (categorical)
          const sample = rows.slice(0, 500).map((r) => r[col]).filter((v) => v !== "" && v != null);
          const uniqueVals = new Set(sample);
          // Keep if it's categorical (fewer than 200 unique values in sample)
          // or if it's a known useful column (date, climate)
          if (uniqueVals.size <= 200 || keepCols.has(col)) {
            keepCols.add(col);
          }
          // Also keep numeric columns that might be useful for binned X-axis
          const numCount = sample.filter((v) => typeof v === "number" || (!isNaN(Number(v)) && v !== "")).length;
          if (sample.length > 0 && numCount / sample.length > 0.7) {
            keepCols.add(col);
          }
        });

        // Strip rows down to only kept columns
        if (keepCols.size < allColumns.length) {
          rows = rows.map((r) => {
            const slim = {};
            keepCols.forEach((col) => { slim[col] = r[col]; });
            return slim;
          });
          console.log(`    Sheet "${sheetName}": ${rows.length} rows, ${keepCols.size}/${allColumns.length} cols kept, date: ${dateCol || "(none)"}, climate: ${climateCol || "(none)"}`);
        } else {
          console.log(`    Sheet "${sheetName}": ${rows.length} rows, ${allColumns.length} cols, date: ${dateCol || "(none)"}, climate: ${climateCol || "(none)"}`);
        }

        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        sheets[sheetName] = { rows, columns, dateCol, climateCol };      });

      datasets[filename] = { sheets, sheetNames: visibleSheets };
      const totalRows = Object.values(sheets).reduce((sum, s) => sum + s.rows.length, 0);
      console.log(`  ${filename}: ${wb.SheetNames.length} sheet(s), ${totalRows} total rows`);
    } catch (err) {
      console.error(`  Failed to load ${filename}:`, err.message);
    }
  });
}

// ── User store ──────────────────────────────────────────────

const USERS_FILE = path.join(__dirname, "users.json");
function loadUsers() { try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); } catch (e) { return {}; } }
function saveUsers(users) { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }
function hashPassword(password, salt) {
  if (!salt) salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(password, salt, 10000, 64, "sha512").toString("hex");
  return { hash, salt };
}
function verifyPassword(password, stored) { const { hash } = hashPassword(password, stored.salt); return hash === stored.hash; }

// ── Middleware ───────────────────────────────────────────────

app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));

app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const sig = req.headers["stripe-signature"];
  const whSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let event;
  try { event = whSecret ? stripe.webhooks.constructEvent(req.body, sig, whSecret) : JSON.parse(req.body); }
  catch (err) { return res.status(400).send(`Webhook Error: ${err.message}`); }
  switch (event.type) {
    case "checkout.session.completed": console.log("New sub:", event.data.object.customer_email); break;
    case "customer.subscription.deleted": console.log("Sub cancelled:", event.data.object.id); break;
  }
  res.json({ received: true });
});

app.use(express.json());
app.use("/static", express.static(path.join(__dirname, "public")));

// ── Auth ────────────────────────────────────────────────────

function createToken(email, stripeCustomerId) { return jwt.sign({ email, stripeCustomerId }, JWT_SECRET, { expiresIn: "24h" }); }

function verifyAuth(req, res, next) {
  const token = req.cookies.session;
  if (!token) return res.redirect("/login");
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch (e) { res.clearCookie("session"); return res.redirect("/login"); }
}

function verifyAuthAPI(req, res, next) {
  const token = req.cookies.session;
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch (e) { res.clearCookie("session"); return res.status(401).json({ error: "Session expired" }); }
}

async function checkActiveSubscription(email) {
  const customers = await stripe.customers.list({ email, limit: 1 });
  if (!customers.data.length) return { active: false, customerId: null };
  const customer = customers.data[0];
  const subs = await stripe.subscriptions.list({ customer: customer.id, status: "active", limit: 1 });
  if (subs.data.length > 0) return { active: true, customerId: customer.id };
  const trial = await stripe.subscriptions.list({ customer: customer.id, status: "trialing", limit: 1 });
  return { active: trial.data.length > 0, customerId: customer.id };
}

// ── API: File list ──────────────────────────────────────────

app.get("/api/files", verifyAuthAPI, (req, res) => {
  const result = {};
  Object.keys(datasets).forEach((f) => {
    const visible = getVisibleSheets(f, datasets[f].sheetNames);
    if (visible.length > 0) result[f] = visible;
  });
  res.json(result);
});

// ── API: Metadata ───────────────────────────────────────────

app.get("/api/meta/:filename", verifyAuthAPI, (req, res) => {
  const file = datasets[req.params.filename];
  if (!file) return res.status(404).json({ error: "File not found" });

  const sheetName = req.query.sheet || file.sheetNames[0];
  const ds = file.sheets[sheetName];
  if (!ds) return res.status(404).json({ error: "Sheet not found" });

  const columns = ds.columns;
  const dateCol = ds.dateCol;
  const climateCol = ds.climateCol;
  const hasDateCol = !!dateCol;
  const hasClimateCol = !!climateCol;

  // Detect numeric columns
  const numericCols = [];
  columns.forEach((col) => {
    const sample = ds.rows.slice(0, 100).map((r) => r[col]).filter((v) => v !== "" && v != null);
    const numCount = sample.filter((v) => typeof v === "number" || (!isNaN(Number(v)) && v !== "")).length;
    if (sample.length > 0 && numCount / sample.length > 0.7) numericCols.push(col);
  });

  // Extract years/months
  let years = [], monthsByYear = {};
  if (hasDateCol) {
    const ySet = new Set(), mByY = {};
    ds.rows.forEach((r) => {
      const d = parseDate(r[dateCol]);
      if (!d) return;
      const y = d.getFullYear(), m = d.getMonth();
      ySet.add(y);
      if (!mByY[y]) mByY[y] = new Set();
      mByY[y].add(m);
    });
    years = [...ySet].sort((a, b) => a - b);
    years.forEach((y) => { monthsByYear[y] = [...(mByY[y] || [])].sort((a, b) => a - b); });
  }

  // Extract climate zones
  let climateZones = [];
  if (hasClimateCol) {
    const czSet = new Set();
    ds.rows.forEach((r) => { const v = String(r[climateCol] ?? "").trim(); if (v) czSet.add(v); });
    climateZones = [...czSet].sort((a, b) => {
      const na = parseFloat(a), nb = parseFloat(b);
      if (!isNaN(na) && !isNaN(nb)) return na - nb;
      return a.localeCompare(b);
    });
  }

  res.json({ columns, numericCols, dateCol, totalRows: ds.rows.length, hasDateCol, hasClimateCol, years, monthsByYear, climateZones });
});

// ── API: Query ──────────────────────────────────────────────

app.post("/api/query", verifyAuthAPI, (req, res) => {
  const start = Date.now();
  const { filename, sheet, filters, groupBy, splitBy, timeGroup } = req.body;

  const file = datasets[filename];
  if (!file) return res.status(404).json({ error: "File not found" });

  const sheetName = sheet || file.sheetNames[0];
  const ds = file.sheets[sheetName];
  if (!ds) return res.status(404).json({ error: "Sheet not found" });

  let rows = ds.rows;
  const dateCol = ds.dateCol;
  const climateCol = ds.climateCol;

  // ── Apply filters ──

  if (filters) {
    if (climateCol && filters.climateZones && filters.climateZones.length > 0) {
      const czSet = new Set(filters.climateZones);
      rows = rows.filter((r) => czSet.has(String(r[climateCol] ?? "").trim()));
    }
    if (dateCol && filters.years && filters.years.length > 0) {
      const ySet = new Set(filters.years);
      rows = rows.filter((r) => { const d = parseDate(r[dateCol]); return d && ySet.has(d.getFullYear()); });
    }
    if (dateCol && filters.quarters && filters.quarters.length > 0) {
      const qSet = new Set(filters.quarters);
      rows = rows.filter((r) => { const d = parseDate(r[dateCol]); return d && qSet.has(Math.floor(d.getMonth() / 3) + 1); });
    }
    if (dateCol && filters.months && filters.months.length > 0) {
      const mSet = new Set(filters.months);
      rows = rows.filter((r) => { const d = parseDate(r[dateCol]); return d && mSet.has(`${d.getFullYear()}-${d.getMonth()}`); });
    }
  }

  // ── Time key helpers ──

  function getTimeKey(d) {
    if (!d) return "No date";
    const y = d.getFullYear(), m = d.getMonth(), q = Math.floor(m / 3) + 1;
    switch (timeGroup) {
      case "year": return `${y}`;
      case "quarter": return `Q${q}`;
      case "month": return MN[m];
      case "yearquarter": return `${y} Q${q}`;
      case "yearmonth": return `${y}-${String(m + 1).padStart(2, "0")}`;
      default: return "";
    }
  }

  function getTimeSortKey(d) {
    if (!d) return "9999";
    const y = d.getFullYear(), m = d.getMonth(), q = Math.floor(m / 3) + 1;
    switch (timeGroup) {
      case "year": return `${y}`;
      case "quarter": return `${q}`;
      case "month": return `${String(m).padStart(2, "0")}`;
      case "yearquarter": return `${y}-${q}`;
      case "yearmonth": return `${y}-${String(m).padStart(2, "0")}`;
      default: return "";
    }
  }

  const useTime = timeGroup && timeGroup !== "none" && timeGroup !== "full" && !!dateCol;
  const useSplit = splitBy && splitBy !== "__none__";

  // ── Numeric binning ──

  // Column-specific bin overrides: { columnName: { min, max, bins } }
  const BIN_OVERRIDES = {
    "Table.DocumentData.cF2RENV01E.Section_A.TableFenestration.Row.A06_UFactor": { min: 0.1, max: 1, bins: 10 },
    "Table.DocumentData.cF2RENV01E.Section_A.TableFenestration.Row.A08_SHGC": { min: 0, max: 1, bins: 10 },
  };

  function detectAndBin(colName, maxBins) {
    // Check for column-specific override
    const override = BIN_OVERRIDES[colName];
    if (override) {
      const binSize = (override.max - override.min) / override.bins;
      return {
        isNumeric: true,
        binSize,
        binMin: override.min,
        lowerFence: override.min,
        upperFence: override.max,
      };
    }

    const sample = rows.slice(0, 200).map((r) => r[colName]).filter((v) => v !== "" && v != null);
    const numCount = sample.filter((v) => typeof v === "number" || (!isNaN(Number(v)) && v !== "")).length;
    const isNumeric = sample.length > 0 && numCount / sample.length > 0.7;
    if (!isNumeric) return { isNumeric: false };

    // Collect all numeric values
    const allVals = [];
    for (let i = 0; i < rows.length; i++) {
      const n = Number(rows[i][colName]);
      if (!isNaN(n)) allVals.push(n);
    }
    if (allVals.length === 0) return { isNumeric: false };

    // Sort for percentile calculation
    allVals.sort((a, b) => a - b);

    // IQR outlier detection
    const q1Idx = Math.floor(allVals.length * 0.25);
    const q3Idx = Math.floor(allVals.length * 0.75);
    const q1 = allVals[q1Idx];
    const q3 = allVals[q3Idx];
    const iqr = q3 - q1;
    const lowerFence = q1 - 3 * iqr;
    const upperFence = q3 + 3 * iqr;

    // Find range excluding outliers
    let mn = Infinity, mx = -Infinity, count = 0;
    for (let i = 0; i < allVals.length; i++) {
      if (allVals[i] >= lowerFence && allVals[i] <= upperFence) {
        if (allVals[i] < mn) mn = allVals[i];
        if (allVals[i] > mx) mx = allVals[i];
        count++;
      }
    }
    if (count === 0) return { isNumeric: false };

    const range = mx - mn;
    const numBins = Math.min(Math.max(Math.ceil(Math.log2(count) + 1), 5), Math.min(maxBins, 10));
    let binSize = range / numBins;

    if (binSize > 0) {
      const mag = Math.pow(10, Math.floor(Math.log10(binSize)));
      const residual = binSize / mag;
      if (residual <= 1.5) binSize = mag;
      else if (residual <= 3.5) binSize = 2.5 * mag;
      else if (residual <= 7.5) binSize = 5 * mag;
      else binSize = 10 * mag;
      mn = Math.floor(mn / binSize) * binSize;
      // Ensure we don't exceed 10 bins after nice-number rounding
      const actualRange = mx - mn;
      while (actualRange / binSize > 10) {
        binSize = binSize * 2;
        mn = Math.floor(mn / binSize) * binSize;
      }
    }

    return { isNumeric: true, binSize, binMin: mn, lowerFence, upperFence };
  }

  const groupBin = (!useTime && groupBy) ? detectAndBin(groupBy, 10) : { isNumeric: false };
  const splitBin = useSplit ? detectAndBin(splitBy, 10) : { isNumeric: false };

  function getBinLabel(val, bSize, bMin, lFence, uFence) {
    const n = Number(val);
    if (isNaN(n)) return String(val);
    if (lFence !== undefined && uFence !== undefined) {
      if (n < lFence || n > uFence) return "__outlier__";
    }
    const binStart = Math.floor((n - bMin) / bSize) * bSize + bMin;
    const binEnd = binStart + bSize;
    const fmt = (v) => Number.isInteger(bSize) ? Math.round(v).toString() : v.toFixed(1);
    return `${fmt(binStart)}-${fmt(binEnd)}`;
  }

  function getBinSortKey(val, bSize, bMin, lFence, uFence) {
    const n = Number(val);
    if (isNaN(n)) return "9999999";
    if (lFence !== undefined && uFence !== undefined) {
      if (n < lFence || n > uFence) return "9999998";
    }
    const binStart = Math.floor((n - bMin) / bSize) * bSize + bMin;
    return binStart.toFixed(6).padStart(15, "0");
  }

  // ── Aggregate ──

  const buckets = {};
  const splitVals = new Set();

  rows.forEach((row) => {
    let xKey, sortKey;

    if (useTime) {
      const d = parseDate(row[dateCol]);
      xKey = getTimeKey(d);
      sortKey = getTimeSortKey(d);
    } else if (groupBy) {
      if (groupBin.isNumeric && groupBin.binSize > 0) {
        xKey = getBinLabel(row[groupBy], groupBin.binSize, groupBin.binMin, groupBin.lowerFence, groupBin.upperFence);
        sortKey = getBinSortKey(row[groupBy], groupBin.binSize, groupBin.binMin, groupBin.lowerFence, groupBin.upperFence);
      } else {
        xKey = String(row[groupBy] ?? "");
        sortKey = xKey;
      }
    } else {
      xKey = "All";
      sortKey = "0";
    }

    let sKey;
    if (useSplit) {
      if (splitBin.isNumeric && splitBin.binSize > 0) {
        sKey = getBinLabel(row[splitBy], splitBin.binSize, splitBin.binMin, splitBin.lowerFence, splitBin.upperFence);
      } else {
        sKey = String(row[splitBy] ?? "(empty)");
      }
      splitVals.add(sKey);
    } else {
      sKey = "__all__";
    }

    if (!buckets[xKey]) buckets[xKey] = { _sort: sortKey };
    if (!buckets[xKey][sKey]) buckets[xKey][sKey] = 0;
    buckets[xKey][sKey]++;
  });

  // ── Build response ──

  let seriesArr;
  if (useSplit && splitBin.isNumeric) {
    seriesArr = [...splitVals].sort((a, b) => {
      const na = parseFloat(a), nb = parseFloat(b);
      if (!isNaN(na) && !isNaN(nb)) return na - nb;
      return a.localeCompare(b);
    }).slice(0, 15);
  } else {
    seriesArr = useSplit ? [...splitVals].sort().slice(0, 15) : ["__all__"];
  }

  const data = Object.entries(buckets)
    .sort((a, b) => a[1]._sort.localeCompare(b[1]._sort))
    .map(([name, bucket]) => {
      const entry = { name: name === "__outlier__" ? "Outliers" : name };
      seriesArr.forEach((s) => { entry[s === "__outlier__" ? "Outliers" : s] = bucket[s] || 0; });
      return entry;
    });

  // Rename outlier series
  const finalSeries = seriesArr.map((s) => {
    if (s === "__all__") return "Count";
    if (s === "__outlier__") return "Outliers";
    return s;
  });

  const elapsed = Date.now() - start;
  console.log(`  Query: ${sheetName} | ${rows.length} rows filtered | ${data.length} groups | ${elapsed}ms`);

  res.json({
    data: data.slice(0, 100),
    series: finalSeries,
    totalFiltered: rows.length,
  });
});

// ── Auth routes ─────────────────────────────────────────────

app.get("/login", (req, res) => { res.send(loginPage(req.query.error, req.query.success, req.query.email)); });

app.post("/login", async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  if (!email || !email.includes("@")) return res.redirect("/login?error=invalid-email");
  if (!password) return res.redirect("/login?error=missing-password&email=" + encodeURIComponent(email));
  try {
    const users = loadUsers();
    const user = users[email];
    if (!user) return res.redirect("/login?error=no-account&email=" + encodeURIComponent(email));
    if (!verifyPassword(password, user.password)) return res.redirect("/login?error=wrong-password&email=" + encodeURIComponent(email));
    const { active, customerId } = await checkActiveSubscription(email);
    if (active) {
      const token = createToken(email, customerId);
      res.cookie("session", token, { httpOnly: true, secure: process.env.NODE_ENV === "production", maxAge: 86400000, sameSite: "lax" });
      return res.redirect("/");
    }
    return res.redirect("/login?error=no-subscription&email=" + encodeURIComponent(email));
  } catch (err) {
    console.error("Login error:", err.message);
    return res.redirect("/login?error=server-error");
  }
});

app.get("/register", (req, res) => { res.send(registerPage(req.query.error, req.query.email)); });

app.post("/register", async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  const confirm = req.body.confirm || "";
  if (!email || !email.includes("@")) return res.redirect("/register?error=invalid-email");
  if (password.length < 8) return res.redirect("/register?error=short-password&email=" + encodeURIComponent(email));
  if (password !== confirm) return res.redirect("/register?error=mismatch&email=" + encodeURIComponent(email));
  const users = loadUsers();
  if (users[email]) return res.redirect("/login?error=already-registered&email=" + encodeURIComponent(email));
  const { hash, salt } = hashPassword(password);
  users[email] = { password: { hash, salt }, created: new Date().toISOString() };
  saveUsers(users);
  console.log("New user:", email);
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "subscription", payment_method_types: ["card"], customer_email: email,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      success_url: `${APP_URL}/login?success=subscribed&email=${encodeURIComponent(email)}`,
      cancel_url: `${APP_URL}/login?error=checkout-cancelled&email=${encodeURIComponent(email)}`,
    });
    res.redirect(303, session.url);
  } catch (err) {
    console.error("Checkout error:", err.message);
    res.redirect("/login?error=checkout-failed");
  }
});

app.post("/create-checkout", async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "subscription", payment_method_types: ["card"], customer_email: email,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      success_url: `${APP_URL}/login?success=subscribed&email=${encodeURIComponent(email)}`,
      cancel_url: `${APP_URL}/login?error=checkout-cancelled&email=${encodeURIComponent(email)}`,
    });
    res.redirect(303, session.url);
  } catch (err) {
    console.error("Checkout error:", err.message);
    res.redirect("/login?error=checkout-failed");
  }
});

app.get("/logout", (req, res) => { res.clearCookie("session"); res.redirect("/login"); });

app.get("/manage", verifyAuth, async (req, res) => {
  try {
    const ps = await stripe.billingPortal.sessions.create({ customer: req.user.stripeCustomerId, return_url: `${APP_URL}/` });
    res.redirect(303, ps.url);
  } catch (err) { res.redirect("/"); }
});

// Health check endpoint (Railway uses this)
app.get("/health", (req, res) => { res.status(200).send("OK"); });

app.get("/", verifyAuth, (req, res) => { res.sendFile(path.join(__dirname, "public", "app.html")); });

// ── Page templates ──────────────────────────────────────────

const PAGE_STYLES = `
  :root{--bg:#fff;--bg-alt:#f8f9fb;--border:#e2e5ea;--text:#1a1a2e;--text-sec:#6b7280;--accent:#6366f1;--danger:#f43f5e;--success:#10b981;--warn:#f59e0b}
  @media(prefers-color-scheme:dark){:root{--bg:#0f1117;--bg-alt:#1a1d27;--border:#2a2d3a;--text:#e5e7eb;--text-sec:#9ca3af}}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{max-width:420px;width:100%;background:var(--bg-alt);border:1px solid var(--border);border-radius:16px;padding:40px;text-align:center}
  .logo{width:56px;height:56px;border-radius:14px;background:linear-gradient(135deg,#6366f1,#8b5cf6);display:flex;align-items:center;justify-content:center;margin:0 auto 20px;color:#fff;font-weight:700;font-size:20px}
  h1{font-size:22px;margin-bottom:6px}
  .sub{color:var(--text-sec);font-size:14px;margin-bottom:24px}
  label{display:block;text-align:left;font-size:13px;font-weight:600;color:var(--text-sec);margin-bottom:4px}
  input[type=email],input[type=password]{width:100%;padding:10px 14px;border:1px solid var(--border);border-radius:8px;font-size:15px;background:var(--bg);color:var(--text);margin-bottom:16px}
  input:focus{outline:none;border-color:var(--accent)}
  .btn{display:block;width:100%;padding:12px;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;transition:all .15s}
  .btn-primary{background:var(--accent);color:#fff}.btn-primary:hover{opacity:.9}
  .btn-subscribe{background:var(--success);color:#fff;margin-top:10px}.btn-subscribe:hover{opacity:.9}
  .msg{padding:12px;border-radius:8px;font-size:13px;margin-bottom:20px;text-align:left}
  .msg-error{background:#fef2f2;color:#dc2626;border:1px solid #fecaca}
  .msg-warn{background:#fffbeb;color:#92400e;border:1px solid #fcd34d}
  .msg-success{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}
  .divider{margin:20px 0;border-top:1px solid var(--border);position:relative}
  .divider span{position:absolute;top:-10px;left:50%;transform:translateX(-50%);background:var(--bg-alt);padding:0 12px;font-size:12px;color:var(--text-sec)}
  .footer{margin-top:24px;font-size:12px;color:var(--text-sec)}
  a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
  .pw-req{font-size:11px;color:var(--text-sec);text-align:left;margin-top:-12px;margin-bottom:16px}
`;

function loginPage(error, success, email) {
  email = email || "";
  let msg = "";
  if (success === "subscribed") msg = '<div class="msg msg-success">Subscription activated! Log in below.</div>';
  else if (error === "no-subscription") msg = '<div class="msg msg-warn">No active subscription found. Subscribe below to get access.</div>';
  else if (error === "no-account") msg = `<div class="msg msg-warn">No account found. <a href="/register?email=${encodeURIComponent(email)}">Create an account</a> to get started.</div>`;
  else if (error === "wrong-password") msg = '<div class="msg msg-error">Incorrect password.</div>';
  else if (error === "invalid-email") msg = '<div class="msg msg-error">Please enter a valid email.</div>';
  else if (error === "missing-password") msg = '<div class="msg msg-error">Please enter your password.</div>';
  else if (error === "already-registered") msg = '<div class="msg msg-warn">Account already exists. Log in below.</div>';
  else if (error === "checkout-cancelled") msg = '<div class="msg msg-warn">Checkout cancelled.</div>';
  else if (error === "server-error" || error === "checkout-failed") msg = '<div class="msg msg-error">Something went wrong. Please try again.</div>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>CBIR Data Explorer - Login</title><style>${PAGE_STYLES}</style></head><body>
<div class="card"><div class="logo">DE</div><h1>CBIR Data Explorer</h1><p class="sub">Log in to access the dashboard</p>${msg}
<form method="POST" action="/login"><label for="email">Email Address</label><input type="email" name="email" id="email" placeholder="you@company.com" value="${email}" required autofocus /><label for="password">Password</label><input type="password" name="password" id="password" placeholder="Enter your password" required /><button type="submit" class="btn btn-primary">Log In</button></form>
${error === "no-subscription" ? `<div class="divider"><span>or</span></div><form method="POST" action="/create-checkout"><input type="hidden" name="email" value="${email}" /><button type="submit" class="btn btn-subscribe">Subscribe - Get Access</button></form>` : ""}
<div class="divider"><span>new here?</span></div><a href="/register${email ? "?email=" + encodeURIComponent(email) : ""}">Create an account</a>
<div class="footer">Access requires an active subscription</div></div></body></html>`;
}

function registerPage(error, email) {
  email = email || "";
  let msg = "";
  if (error === "invalid-email") msg = '<div class="msg msg-error">Please enter a valid email.</div>';
  else if (error === "short-password") msg = '<div class="msg msg-error">Password must be at least 8 characters.</div>';
  else if (error === "mismatch") msg = '<div class="msg msg-error">Passwords don\'t match.</div>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>CBIR Data Explorer - Create Account</title><style>${PAGE_STYLES}</style></head><body>
<div class="card"><div class="logo">DE</div><h1>Create Account</h1><p class="sub">Set up your account, then subscribe</p>${msg}
<form method="POST" action="/register"><label for="email">Email Address</label><input type="email" name="email" id="email" placeholder="you@company.com" value="${email}" required autofocus /><label for="password">Password</label><input type="password" name="password" id="password" placeholder="Create a password" required /><div class="pw-req">Must be at least 8 characters</div><label for="confirm">Confirm Password</label><input type="password" name="confirm" id="confirm" placeholder="Confirm your password" required /><button type="submit" class="btn btn-primary">Create Account and Subscribe</button></form>
<div class="divider"><span>already have an account?</span></div><a href="/login${email ? "?email=" + encodeURIComponent(email) : ""}">Log in</a>
<div class="footer">You will be taken to checkout after creating your account</div></div></body></html>`;
}

// ── Start ───────────────────────────────────────────────────

console.log("\nLoading data files...");
loadDataFiles();

app.listen(PORT, "0.0.0.0", () => {
  console.log(`\nData Explorer running at ${APP_URL}`);
  console.log(`${Object.keys(datasets).length} data files loaded`);
  console.log(`${Object.keys(loadUsers()).length} registered users\n`);
  if (!PRICE_ID || PRICE_ID.includes("xxxx")) console.log("STRIPE_PRICE_ID not set. Run: node setup-stripe.js\n");
});
