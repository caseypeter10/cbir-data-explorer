const db = require('better-sqlite3')('data/cheers_data.db');

console.log('Total HVAC rows:', db.prepare("SELECT COUNT(*) as c FROM hvac").get().c);

console.log('\nSEER/SEER2 rows (no date filter):');
console.log(db.prepare("SELECT COUNT(*) as c FROM hvac WHERE cooling_efficiency_type IN ('SEER','SEER2') AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != ''").get().c);

console.log('\nSEER/SEER2 rows (with date filter Oct 2024+):');
console.log(db.prepare("SELECT COUNT(*) as c FROM hvac WHERE cooling_efficiency_type IN ('SEER','SEER2') AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != '' AND (signature_date IS NULL OR signature_date = '' OR CAST(substr(signature_date,1,4) AS INTEGER) > 2024 OR (CAST(substr(signature_date,1,4) AS INTEGER) = 2024 AND CAST(substr(signature_date,6,2) AS INTEGER) >= 10))").get().c);

console.log('\nSEER/SEER2 with maxValue <= 20 check:');
console.log(db.prepare("SELECT COUNT(*) as c FROM hvac WHERE cooling_efficiency_type IN ('SEER','SEER2') AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != '' AND (signature_date IS NULL OR signature_date = '' OR CAST(substr(signature_date,1,4) AS INTEGER) > 2024 OR (CAST(substr(signature_date,1,4) AS INTEGER) = 2024 AND CAST(substr(signature_date,6,2) AS INTEGER) >= 10)) AND (CASE WHEN cooling_efficiency_type = 'SEER' THEN ROUND(CAST(cooling_efficiency_value AS REAL) * 0.95, 2) ELSE CAST(cooling_efficiency_value AS REAL) END) <= 20").get().c);

console.log('\nSEER/SEER2 without maxValue check:');
console.log(db.prepare("SELECT COUNT(*) as c FROM hvac WHERE cooling_efficiency_type IN ('SEER','SEER2') AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != '' AND (signature_date IS NULL OR signature_date = '' OR CAST(substr(signature_date,1,4) AS INTEGER) > 2024 OR (CAST(substr(signature_date,1,4) AS INTEGER) = 2024 AND CAST(substr(signature_date,6,2) AS INTEGER) >= 10))").get().c);

console.log('\nValue range:');
console.log(db.prepare("SELECT MIN(CAST(cooling_efficiency_value AS REAL)) as mn, MAX(CAST(cooling_efficiency_value AS REAL)) as mx FROM hvac WHERE cooling_efficiency_type IN ('SEER','SEER2') AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != ''").get());