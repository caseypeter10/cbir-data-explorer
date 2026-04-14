const Database = require("better-sqlite3");
const db = new Database("data/cheers_data.db");

db.exec(`DROP VIEW IF EXISTS water_heating_combined`);
db.exec(`CREATE VIEW water_heating_combined AS
  SELECT registration_number, registration_date, signature_date, climate_zone, zip,
    CASE
      WHEN wh_category IS NULL OR wh_category = '' THEN
        CASE WHEN fuel_source = 'WaterHeatingHP' THEN 'Heat Pump' ELSE 'Unknown' END
      ELSE wh_category
    END as wh_category,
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
    CASE
      WHEN wh_category IS NULL OR wh_category = '' THEN
        CASE WHEN fuel_source = 'WaterHeatingHP' THEN 'Heat Pump' ELSE 'Unknown' END
      ELSE wh_category
    END as wh_category,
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
  FROM water_heating_hers
`);
console.log("Created: water_heating_combined");

db.exec(`DROP VIEW IF EXISTS hvac_afue`);
db.exec(`CREATE VIEW hvac_afue AS
  SELECT registration_number, registration_date, signature_date, climate_zone, zip,
    conditioned_floor_area, hvac_system_name, hvac_system_type,
    heating_unit_type, cooling_unit_type,
    heating_efficiency_type, CAST(heating_efficiency_value AS REAL) as efficiency_value,
    source_file
  FROM hvac
  WHERE heating_efficiency_type = 'AFUE'
  AND heating_efficiency_value IS NOT NULL AND heating_efficiency_value != ''
`);
console.log("Created: hvac_afue");

db.exec(`DROP VIEW IF EXISTS hvac_hspf2`);
db.exec(`CREATE VIEW hvac_hspf2 AS
  SELECT registration_number, registration_date, signature_date, climate_zone, zip,
    conditioned_floor_area, hvac_system_name, hvac_system_type,
    heating_unit_type, cooling_unit_type,
    'HSPF2' as heating_efficiency_type,
    CASE
      WHEN heating_efficiency_type = 'HSPF' THEN ROUND(CAST(heating_efficiency_value AS REAL) * 0.85, 2)
      ELSE CAST(heating_efficiency_value AS REAL)
    END as efficiency_value,
    source_file
  FROM hvac
  WHERE heating_efficiency_type IN ('HSPF', 'HSPF2')
  AND heating_efficiency_value IS NOT NULL AND heating_efficiency_value != ''
`);
console.log("Created: hvac_hspf2");

db.exec(`DROP VIEW IF EXISTS hvac_seer2`);
db.exec(`CREATE VIEW hvac_seer2 AS
  SELECT registration_number, registration_date, signature_date, climate_zone, zip,
    conditioned_floor_area, hvac_system_name, hvac_system_type,
    heating_unit_type, cooling_unit_type,
    'SEER2' as cooling_efficiency_type,
    CASE
      WHEN cooling_efficiency_type = 'SEER' THEN ROUND(CAST(cooling_efficiency_value AS REAL) * 0.95, 2)
      ELSE CAST(cooling_efficiency_value AS REAL)
    END as efficiency_value,
    source_file
  FROM hvac
  WHERE cooling_efficiency_type IN ('SEER', 'SEER2')
  AND cooling_efficiency_value IS NOT NULL AND cooling_efficiency_value != ''
`);
console.log("Created: hvac_seer2");

console.log("\nAll views created successfully.");
db.close();
