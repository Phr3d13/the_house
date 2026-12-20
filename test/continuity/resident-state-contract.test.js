import test from 'node:test';
import assert from 'node:assert/strict';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../../src/storage/schema.js';
import {
  RESIDENT_STATE_ARTIFACT_KINDS,
  RESIDENT_STATE_CONDITIONAL_REFERENCE_TABLES,
  RESIDENT_STATE_DESTINATION_ONLY_TABLES,
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_EXPORT_TABLES,
  RESIDENT_STATE_FORMAT,
  RESIDENT_STATE_FORMAT_VERSION,
  RESIDENT_STATE_OPERATIONAL_TABLES,
  RESIDENT_STATE_REFERENCE_POLICIES,
  RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES,
  RESIDENT_STATE_SNAPSHOT_STORAGE_TABLES,
  listResidentStateExportTables,
  listResidentStateSnapshotSourceTables,
} from '../../src/continuity/resident-state-contract.js';

const migrationSql = DATABASE_MIGRATIONS.map(migration =>
  typeof migration.up === 'string' ? migration.up : '',
).join('\n');

const declaredTables = new Set(
  [...migrationSql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\s*\(/gi)]
    .map(match => match[1]),
);

function assertUnique(values, label) {
  assert.equal(new Set(values).size, values.length, `${label} must not contain duplicate entries`);
}

test('resident-state envelope format has an explicit stable version and artifact kinds', () => {
  assert.equal(RESIDENT_STATE_FORMAT, 'the-house/resident-state');
  assert.equal(RESIDENT_STATE_FORMAT_VERSION, 1);
  assert.deepEqual(Object.values(RESIDENT_STATE_ARTIFACT_KINDS), [
    'resident_snapshot',
    'resident_export',
  ]);
});

test('resident export collections are unique, non-overlapping, and present in the current schema', () => {
  const collectionTables = Object.values(RESIDENT_STATE_EXPORT_COLLECTIONS).flat();
  assertUnique(collectionTables, 'Resident export collections');
  assert.deepEqual(RESIDENT_STATE_EXPORT_TABLES, collectionTables);
  assert.deepEqual(listResidentStateExportTables(), collectionTables);

  for (const table of collectionTables) {
    assert.ok(declaredTables.has(table), `Export table ${table} is not declared by schema migrations`);
  }
});

test('snapshot source inventory is unique and present in the current schema', () => {
  assertUnique(RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES, 'Snapshot source tables');
  assert.deepEqual(listResidentStateSnapshotSourceTables(), [...RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES]);

  for (const table of RESIDENT_STATE_SNAPSHOT_SOURCE_TABLES) {
    assert.ok(declaredTables.has(table), `Snapshot source table ${table} is not declared by schema migrations`);
  }
});

test('resident snapshot storage is a separate artifact and never enters the export allowlist', () => {
  assert.deepEqual(RESIDENT_STATE_SNAPSHOT_STORAGE_TABLES, [
    'house_resident_snapshots',
    'house_resident_snapshot_requests',
    'house_resident_snapshot_state',
  ]);
  for (const table of RESIDENT_STATE_SNAPSHOT_STORAGE_TABLES) {
    assert.ok(declaredTables.has(table), `Snapshot storage table ${table} is not declared by schema migrations`);
    assert.ok(!RESIDENT_STATE_EXPORT_TABLES.includes(table), 'Snapshot storage is not silently folded into resident exports');
  }
});

test('destination authority and operational journals never enter the resident export allowlist', () => {
  assertUnique(RESIDENT_STATE_DESTINATION_ONLY_TABLES, 'Destination-only tables');
  assertUnique(RESIDENT_STATE_OPERATIONAL_TABLES, 'Operational tables');
  assertUnique(RESIDENT_STATE_CONDITIONAL_REFERENCE_TABLES, 'Conditional reference tables');

  const exportSet = new Set(RESIDENT_STATE_EXPORT_TABLES);
  const nonPortableTables = [
    ...RESIDENT_STATE_DESTINATION_ONLY_TABLES,
    ...RESIDENT_STATE_OPERATIONAL_TABLES,
    ...RESIDENT_STATE_CONDITIONAL_REFERENCE_TABLES,
  ];
  assertUnique(nonPortableTables, 'Non-portable and conditional tables');
  for (const table of nonPortableTables) {
    assert.ok(!exportSet.has(table), `${table} must not be copied as portable resident state`);
    assert.ok(declaredTables.has(table), `Reviewed table ${table} is not declared by schema migrations`);
  }
});

test('reference policies cover the cross-House identity and permission boundaries', () => {
  for (const key of [
    'resident',
    'resident_pair',
    'project_owner',
    'shared_conversation_member',
    'house_user',
    'room',
    'source_event',
  ]) {
    assert.equal(typeof RESIDENT_STATE_REFERENCE_POLICIES[key], 'string');
    assert.ok(RESIDENT_STATE_REFERENCE_POLICIES[key].length > 0);
  }
});

test('manifest remains attached to the inspected House schema version', () => {
  assert.match(SCHEMA_VERSION, /^\d+\.\d+\.\d+$/);
  assert.ok(migrationSql.length > 0);
});
