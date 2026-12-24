import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ResidentDatabaseScanError,
  scanHouseDatabaseFile,
} from '../../src/continuity/resident-database-scanner.js';
import { SCHEMA_VERSION } from '../../src/storage/schema.js';

async function createFixture(t, {
  schemaVersion = '1.44.0',
  schemaVersions = null,
  includeVersionTable = true,
  residents = [
    { id: 'resident-a', name: 'Dum-E', status: 'active' },
    { id: 'resident-b', name: 'U', status: 'deactivated' },
  ],
  includeRequiredColumns = true,
  wal = false,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-db-scanner-test-'));
  const databasePath = join(directory, 'source.sqlite');
  const db = new sqlite.Database(databasePath);
  t.after(async () => {
    try { db.close(); } catch {}
    await rm(directory, { recursive: true, force: true });
  });

  if (wal) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_autocheckpoint = 0');
  }

  const required = includeRequiredColumns
    ? 'system_prompt TEXT NOT NULL, state TEXT NOT NULL,'
    : 'state TEXT NOT NULL,';
  db.exec(`
    CREATE TABLE residents (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      ${required}
      status TEXT,
      created_at TEXT,
      updated_at TEXT
    );
  `);
  const insertResident = db.prepare(`
    INSERT INTO residents (id, name, ${includeRequiredColumns ? 'system_prompt, state,' : 'state,'} status, created_at, updated_at)
    VALUES (${includeRequiredColumns ? ':id, :name, :prompt, :state,' : ':id, :name, :state,'} :status, :created, :updated)
  `);
  for (const resident of residents) {
    insertResident.run({
      ':id': resident.id,
      ':name': resident.name,
      ...(includeRequiredColumns ? { ':prompt': 'private instructions', ':state': '{}' } : { ':state': '{}' }),
      ':status': resident.status,
      ':created': '2025-01-01T00:00:00.000Z',
      ':updated': '2025-01-02T00:00:00.000Z',
    });
  }

  if (includeVersionTable) {
    db.exec('CREATE TABLE schema_version (version TEXT PRIMARY KEY, applied_at TEXT)');
    const insertVersion = db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)');
    for (const version of schemaVersions || [schemaVersion]) insertVersion.run(version, '2025-01-01');
  }
  db.exec(`
    CREATE TABLE house_social_instance (id TEXT PRIMARY KEY, instance_uuid TEXT NOT NULL);
    INSERT INTO house_social_instance (id, instance_uuid) VALUES ('primary', 'source-house-uuid');
    CREATE TABLE memories (id TEXT PRIMARY KEY, resident_id TEXT NOT NULL, content TEXT);
    CREATE TABLE house_relationships (
      id TEXT PRIMARY KEY, resident_a_id TEXT NOT NULL, resident_b_id TEXT NOT NULL,
      relationship_type TEXT NOT NULL, status TEXT NOT NULL
    );
  `);
  if (residents.length >= 2) {
    db.prepare(`INSERT INTO house_relationships
      (id, resident_a_id, resident_b_id, relationship_type, status)
      VALUES ('source-relationship', ?, ?, 'friend', 'active')`)
      .run(residents[0].id, residents[1].id);
  }
  return { directory, databasePath, db };
}

async function sidecarBytes(databasePath) {
  const values = {};
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { values[suffix] = await readFile(databasePath + suffix); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return values;
}

function assertScanError(promise, code) {
  return assert.rejects(promise, error => {
    assert.ok(error instanceof ResidentDatabaseScanError);
    assert.equal(error.code, code);
    return true;
  });
}

test('read-only scan discovers residents, schema, source House identity, and available collections', async t => {
  const fixture = await createFixture(t);
  await fixture.db.close();

  const result = await scanHouseDatabaseFile(fixture.databasePath);
  assert.equal(result.schema.source_version, '1.44.0');
  assert.equal(result.schema.current_version, SCHEMA_VERSION);
  assert.equal(result.schema.compatibility, 'older');
  assert.equal(result.source_house_id, 'source-house-uuid');
  assert.equal(result.resident_count, 2);
  assert.deepEqual(result.residents.map(resident => [resident.id, resident.name, resident.status]), [
    ['resident-a', 'Dum-E', 'active'],
    ['resident-b', 'U', 'deactivated'],
  ]);
  assert.equal(result.collections.identity.complete, true);
  assert.deepEqual(result.collections.identity.missing, []);
  assert.equal(result.collections.memories.present.includes('memories'), true);
  assert.equal(result.collections.memories.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('missing')));
  assert.equal(Object.hasOwn(result.residents[0], 'system_prompt'), false);
  assert.equal(Object.hasOwn(result.residents[0], 'state'), false);
  assert.deepEqual(result.relationship_preview[0].related_residents.map(item => [
    item.resident_id, item.name, item.references[0].kind,
  ]), [['resident-b', 'U', 'relationship']]);
});

test('the source database bytes and its SQLite sidecars are not modified by a scan', async t => {
  const fixture = await createFixture(t);
  await fixture.db.close();

  const beforeDatabase = await readFile(fixture.databasePath);
  const beforeSidecars = await sidecarBytes(fixture.databasePath);
  await scanHouseDatabaseFile(fixture.databasePath);
  const afterDatabase = await readFile(fixture.databasePath);
  const afterSidecars = await sidecarBytes(fixture.databasePath);

  assert.deepEqual(afterDatabase, beforeDatabase);
  assert.deepEqual(Object.keys(afterSidecars).sort(), Object.keys(beforeSidecars).sort());
  for (const suffix of Object.keys(beforeSidecars)) {
    assert.deepEqual(afterSidecars[suffix], beforeSidecars[suffix], `${suffix} must remain unchanged`);
  }
});

test('the isolated scan copy includes committed WAL content without modifying source files', async t => {
  const fixture = await createFixture(t, { wal: true, residents: [
    { id: 'wal-resident', name: 'WAL Resident', status: 'active' },
  ] });
  fixture.db.prepare('INSERT INTO memories (id, resident_id, content) VALUES (?, ?, ?)').run(
    'wal-memory', 'wal-resident', 'Committed content in WAL',
  );

  const beforeDatabase = await readFile(fixture.databasePath);
  const beforeSidecars = await sidecarBytes(fixture.databasePath);
  assert.ok(beforeSidecars['-wal']?.length > 0, 'fixture should have a non-empty WAL sidecar');

  const result = await scanHouseDatabaseFile(fixture.databasePath);
  const afterDatabase = await readFile(fixture.databasePath);
  const afterSidecars = await sidecarBytes(fixture.databasePath);

  assert.equal(result.schema.included_wal_sidecar, true);
  assert.ok(result.schema.wal_size_bytes > 0);
  assert.equal(result.collections.memories.present.includes('memories'), true);
  assert.deepEqual(afterDatabase, beforeDatabase);
  assert.deepEqual(Object.keys(afterSidecars).sort(), Object.keys(beforeSidecars).sort());
  for (const suffix of Object.keys(beforeSidecars)) {
    assert.deepEqual(afterSidecars[suffix], beforeSidecars[suffix], `${suffix} must remain unchanged`);
  }
});

test('older and unversioned House databases remain discoverable but are marked for compatibility review', async t => {
  const older = await createFixture(t, { schemaVersion: '1.12.0' });
  await older.db.close();
  const oldResult = await scanHouseDatabaseFile(older.databasePath);
  assert.equal(oldResult.schema.compatibility, 'older');
  assert.ok(oldResult.warnings.some(warning => warning.includes('compatibility adapter')));

  const unversioned = await createFixture(t, { includeVersionTable: false });
  await unversioned.db.close();
  const unversionedResult = await scanHouseDatabaseFile(unversioned.databasePath);
  assert.equal(unversionedResult.schema.compatibility, 'unversioned');
  assert.equal(unversionedResult.resident_count, 2);
});

test('schema version detection uses semantic version ordering instead of row or string ordering', async t => {
  const fixture = await createFixture(t, { schemaVersions: ['1.9.0', '1.12.0', '1.44.0', '1.20.0'] });
  await fixture.db.close();
  const result = await scanHouseDatabaseFile(fixture.databasePath);
  assert.equal(result.schema.source_version, '1.44.0');
  assert.equal(result.schema.compatibility, 'older');
});

test('future schema versions are discoverable but never represented as verified compatible', async t => {
  const fixture = await createFixture(t, { schemaVersion: '9.0.0' });
  await fixture.db.close();
  const result = await scanHouseDatabaseFile(fixture.databasePath);
  assert.equal(result.schema.compatibility, 'newer');
  assert.ok(result.warnings.some(warning => warning.includes('newer than this House build')));
});

test('non-House SQLite databases and incomplete resident identity schemas fail closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-db-invalid-'));
  const unrelatedPath = join(directory, 'unrelated.sqlite');
  const unrelated = new sqlite.Database(unrelatedPath);
  unrelated.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, content TEXT)');
  unrelated.close();

  const invalidPath = join(directory, 'not-sqlite.bin');
  await writeFile(invalidPath, Buffer.from('not a SQLite database'));

  const incompletePath = join(directory, 'incomplete.sqlite');
  const incomplete = new sqlite.Database(incompletePath);
  incomplete.exec('CREATE TABLE residents (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL)');
  incomplete.close();

  t.after(() => rm(directory, { recursive: true, force: true }));
  await assertScanError(scanHouseDatabaseFile(unrelatedPath), 'NOT_A_HOUSE_DATABASE');
  await assertScanError(scanHouseDatabaseFile(invalidPath), 'INVALID_SQLITE_DATABASE');
  await assertScanError(scanHouseDatabaseFile(incompletePath), 'UNSUPPORTED_RESIDENT_SCHEMA');
});

test('a non-empty rollback journal requires clean source shutdown', async t => {
  const fixture = await createFixture(t);
  await fixture.db.close();
  await writeFile(fixture.databasePath + '-journal', Buffer.from([1, 2, 3, 4]));
  await assertScanError(scanHouseDatabaseFile(fixture.databasePath), 'SOURCE_REQUIRES_CLEAN_SHUTDOWN');
});

test('resident listing is bounded and reports truncation', async t => {
  const fixture = await createFixture(t, { residents: [
    { id: 'resident-a', name: 'A', status: 'active' },
    { id: 'resident-b', name: 'B', status: 'active' },
    { id: 'resident-c', name: 'C', status: 'active' },
  ] });
  await fixture.db.close();

  const result = await scanHouseDatabaseFile(fixture.databasePath, { maxResidents: 2 });
  assert.equal(result.resident_count, 3);
  assert.equal(result.residents.length, 2);
  assert.equal(result.residents_truncated, true);
});

test('scanner validates paths and resident-list bounds', async t => {
  await assertScanError(scanHouseDatabaseFile(join(tmpdir(), 'missing-house-db.sqlite')), 'SOURCE_FILE_NOT_FOUND');
  await assertScanError(scanHouseDatabaseFile(':memory:'), 'INVALID_SOURCE_PATH');
  await assert.rejects(
    scanHouseDatabaseFile(join(tmpdir(), 'missing-house-db.sqlite'), { maxResidents: 0 }),
    /maxResidents/,
  );
});
