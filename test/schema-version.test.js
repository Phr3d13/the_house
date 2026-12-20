import test from "node:test";
import assert from "node:assert/strict";
import { SCHEMA_VERSION, DATABASE_MIGRATIONS, INITIAL_DATA } from "../src/storage/schema.js";

test("House schema version tracks the final migration and initial fallback marker", () => {
  assert.equal(DATABASE_MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
  assert.equal(INITIAL_DATA.find(item => item.table === "schema_version")?.data?.version, SCHEMA_VERSION);
});

test("migration registry contains no sparse entries", () => {
  assert.equal(
    Object.keys(DATABASE_MIGRATIONS).length,
    DATABASE_MIGRATIONS.length,
    "migration registry must not contain missing array indices",
  );
  assert.ok(
    Array.from(DATABASE_MIGRATIONS).every(migration => migration && typeof migration.version === "string"),
    "every migration entry must be a versioned migration object",
  );
});

test("human account timezone fields are additive and default to device-following mode", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.44.0");
  assert.ok(migration, "timezone preference migration exists");
  assert.equal(migration.transactional, true, "the column changes and migration version are committed atomically");
  assert.match(migration.up, /ALTER TABLE house_users ADD COLUMN time_zone TEXT/);
  assert.match(migration.up, /time_zone_mode TEXT NOT NULL DEFAULT 'auto'/);
  assert.match(migration.up, /CHECK\(time_zone_mode IN \('auto','manual'\)\)/);
});


test("resident import receipts are created by an atomic 1.45 migration", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.45.0");
  assert.ok(migration, "resident import receipt migration exists");
  assert.equal(migration.transactional, true, "receipt tables and schema version are committed atomically");
  assert.match(migration.up, /CREATE TABLE house_resident_import_receipts/);
  assert.match(migration.up, /CREATE TABLE house_resident_import_id_mappings/);
  assert.match(migration.up, /UNIQUE\(receipt_id, entity_table, source_id\)/);
  assert.match(migration.up, /FOREIGN KEY \(destination_resident_id\) REFERENCES residents\(id\) ON DELETE CASCADE/);
  assert.match(migration.down, /DROP TABLE IF EXISTS house_resident_import_id_mappings/);
  assert.match(migration.down, /DROP TABLE IF EXISTS house_resident_import_receipts/);
});
