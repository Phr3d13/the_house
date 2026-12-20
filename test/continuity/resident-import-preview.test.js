import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from '../helpers/server.js';

async function startIsolatedServer(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-preview-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
    ...options,
  });
  server.port = 0;
  server.initialize = async function initializeForResidentImportPreviewTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => {
    server.runtime = null;
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

async function createSourceDatabase(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-source-'));
  const databasePath = join(directory, 'source-house.db');
  const db = new sqlite.Database(databasePath);
  db.exec(`
    CREATE TABLE residents (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      system_prompt TEXT NOT NULL,
      state TEXT NOT NULL,
      status TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE schema_version (version TEXT PRIMARY KEY, applied_at TEXT);
    INSERT INTO schema_version (version, applied_at) VALUES ('1.44.0', '2026-12-01');
    CREATE TABLE house_social_instance (id TEXT PRIMARY KEY, instance_uuid TEXT NOT NULL);
    INSERT INTO house_social_instance (id, instance_uuid) VALUES ('primary', 'source-house-instance');
    CREATE TABLE house_relationships (
      id TEXT PRIMARY KEY,
      resident_a_id TEXT NOT NULL,
      resident_b_id TEXT NOT NULL,
      relationship_type TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);
  const insert = db.prepare(`
    INSERT INTO residents (id, name, system_prompt, state, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('same-id', 'Different Name', 'private source prompt', '{}', 'active', '2026-01-01', '2026-01-02');
  insert.run('source-jarvis', 'Jarvis', 'private source prompt', '{}', 'active', '2026-01-01', '2026-01-02');
  insert.run('source-dume', 'Dum-E', 'private source prompt', '{}', 'deactivated', '2026-01-01', '2026-01-02');
  db.prepare(`
    INSERT INTO house_relationships
      (id, resident_a_id, resident_b_id, relationship_type, status)
    VALUES ('source-link', 'source-jarvis', 'source-dume', 'friend', 'active')
  `).run();
  db.close();
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { databasePath, directory };
}

test('resident database scan is owner-only and requires a binary upload', async t => {
  const { baseUrl } = await startIsolatedServer(t);
  const endpoint = baseUrl + '/api/v1/resident-import/scan';

  const unauthorized = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('not-authorized'),
  });
  assert.equal(unauthorized.status, 401);

  const wrongContentType = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'not a binary upload' }),
  });
  assert.equal(wrongContentType.status, 415);
});

test('owner scan preview reports ID/name conflicts and source relationship context without importing', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'same-id',
    name: 'Existing Identity',
    system_prompt: 'Destination prompt must remain unchanged',
    state: {},
  });
  server.storage.createResident({
    id: 'destination-jarvis',
    name: 'Jarvis',
    system_prompt: 'Existing Jarvis prompt',
    state: {},
  });

  const source = await createSourceDatabase(t);
  const before = await readFile(source.databasePath);
  const response = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'old-house.db',
    },
    body: before,
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.source_file_name, 'old-house.db');
  assert.equal(result.data.source_house_id, 'source-house-instance');
  assert.equal(result.data.resident_count, 3);

  const byId = new Map(result.data.residents.map(resident => [resident.id, resident]));
  assert.equal(byId.get('same-id').conflicts.exact_id_match.name, 'Existing Identity');
  assert.equal(byId.get('same-id').suggested_action, 'identity_conflict');
  assert.equal(byId.get('source-jarvis').conflicts.same_name_matches[0].id, 'destination-jarvis');
  assert.equal(byId.get('source-jarvis').suggested_action, 'import_alongside_rename');
  assert.equal(byId.get('source-dume').suggested_action, 'import');
  assert.equal(Object.hasOwn(byId.get('source-jarvis'), 'system_prompt'), false);
  assert.equal(Object.hasOwn(byId.get('source-jarvis'), 'state'), false);

  const jarvisRelationships = result.data.relationship_preview.find(item => item.resident_id === 'source-jarvis');
  assert.equal(jarvisRelationships.related_residents[0].name, 'Dum-E');
  assert.equal(jarvisRelationships.related_residents[0].references[0].kind, 'relationship');
  assert.deepEqual(
    jarvisRelationships.related_residents[0].destination_matches.same_name_matches,
    [],
  );

  const after = await readFile(source.databasePath);
  assert.deepEqual(after, before, 'the uploaded source database must remain unchanged');

  assert.equal(server.storage.getResident('same-id').system_prompt, 'Destination prompt must remain unchanged');
  assert.equal(server.storage.getResident('destination-jarvis').system_prompt, 'Existing Jarvis prompt');
  const destinationResidents = server.storage.listResidents({ page: 1, perPage: 200 }).data;
  assert.equal(destinationResidents.length, 2, 'preview must not create destination residents');
});

test('invalid uploaded SQLite files return a scan error and are not imported', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const response = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'not-a-database.db',
    },
    body: Buffer.from('this is not SQLite'),
  });
  assert.equal(response.status, 422);
  const result = await response.json();
  assert.equal(result.success, false);
  assert.equal(result.code, 'INVALID_SQLITE_DATABASE');
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 0);
});
