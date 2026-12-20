import test from "node:test";
import assert from "node:assert/strict";
import { SCHEMA_VERSION, DATABASE_MIGRATIONS, INITIAL_DATA } from "../src/storage/schema.js";

test("House schema version tracks the final migration and initial fallback marker", () => {
  assert.equal(DATABASE_MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
  assert.equal(INITIAL_DATA.find(item => item.table === "schema_version")?.data?.version, SCHEMA_VERSION);
});

test("human account timezone fields are additive and default to device-following mode", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.44.0");
  assert.ok(migration, "timezone preference migration exists");
  assert.equal(migration.transactional, true, "the column changes and migration version are committed atomically");
  assert.match(migration.up, /ALTER TABLE house_users ADD COLUMN time_zone TEXT/);
  assert.match(migration.up, /time_zone_mode TEXT NOT NULL DEFAULT 'auto'/);
  assert.match(migration.up, /CHECK\(time_zone_mode IN \('auto','manual'\)\)/);
});
