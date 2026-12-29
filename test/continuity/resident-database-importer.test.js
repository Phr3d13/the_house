import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../../src/storage/index.js';
import { HouseServer, TEST_OWNER_API_KEY } from '../helpers/server.js';
import { DATABASE_MIGRATIONS } from '../../src/storage/schema.js';

async function startIsolatedServer(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-test-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
    ...options,
  });
  server.port = 0;
  server.initialize = async function initializeForResidentImportTest() {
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

async function createSourceHouse(t, {
  residents = [
    {
      id: 'source-jarvis',
      name: 'Jarvis',
      status: 'active',
      state: {
        personality: 'curious and careful',
        background: 'A resident with a long history.',
        runtime_id: 'must-not-transfer',
        configuration: { model: 'source-provider/private-model' },
        house_ui: { sidebar_visible: false },
      },
    },
    {
      id: 'source-dume',
      name: 'Dum-E',
      status: 'deactivated',
      state: { personality: 'helpful' },
    },
  ],
  withMemory = true,
  withConversation = true,
  withProjectAndSharedConversation = false,
  schemaVersion = '1.44.0',
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-source-'));
  const databasePath = join(directory, 'source-house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  for (const resident of residents) {
    storage.createResident({
      id: resident.id,
      name: resident.name,
      system_prompt: 'Source resident identity instructions for ' + resident.name,
      state: resident.state || {},
    });
    if (resident.status === 'deactivated') {
      storage.deactivateResident(resident.id, 'Source resident was deactivated.');
    }
  }

  const db = storage.getDatabase();
  const sourceHouseId = db.prepare(
    "SELECT instance_uuid FROM house_social_instance WHERE id = 'primary'",
  ).get().instance_uuid;

  if (residents.some(item => item.id === 'source-jarvis') &&
      residents.some(item => item.id === 'source-dume')) {
    const endpoints = ['source-dume', 'source-jarvis'].sort();
    db.prepare(
      "INSERT INTO house_relationships " +
      "(id, resident_a_id, resident_b_id, relationship_type, status, context, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'friend', 'active', ?, '2026-01-01', '2026-01-02')",
    ).run(
      'source-relationship',
      endpoints[0],
      endpoints[1],
      JSON.stringify({ history: 'They have worked together.' }),
    );
  }

  if (withMemory && residents.some(item => item.id === 'source-jarvis')) {
    db.prepare(
      "INSERT INTO memories " +
      "(id, resident_id, type, content, metadata, created_at, status, revision, updated_at) " +
      "VALUES (?, ?, 'fact', ?, ?, '2026-01-01', 'active', 1, '2026-01-02')",
    ).run(
      'source-memory',
      'source-jarvis',
      'Jarvis remembers the shared project.',
      JSON.stringify({ source: 'resident-directed', confidence: 0.9 }),
    );
  }

  if (withConversation && residents.some(item => item.id === 'source-jarvis')) {
    storage.createConversation({
      id: 'source-conversation',
      resident_id: 'source-jarvis',
      summary: 'A preserved source conversation.',
    });
    db.prepare(
      "INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) " +
      "VALUES (?, ?, 'user', ?, '{}', '2026-01-03')",
    ).run('source-user-message', 'source-conversation', 'What did we learn?');
    db.prepare(
      "INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) " +
      "VALUES (?, ?, 'assistant', ?, '{}', '2026-01-03')",
    ).run('source-assistant-message', 'source-conversation', 'We learned to preserve the important details.');
    db.prepare(
      "INSERT INTO conversation_turns " +
      "(id, resident_id, conversation_id, user_message_id, idempotency_key, status, assistant_message_id, created_at, started_at, finished_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'completed', ?, '2026-01-03', '2026-01-03', '2026-01-03', '2026-01-03')",
    ).run(
      'source-turn',
      'source-jarvis',
      'source-conversation',
      'source-user-message',
      'source-request-idempotency-key',
      'source-assistant-message',
    );
  }

  if (withProjectAndSharedConversation &&
      residents.some(item => item.id === 'source-jarvis') &&
      residents.some(item => item.id === 'source-dume')) {
    db.prepare(
      "INSERT INTO house_projects (id, owner_resident_id, title, description, status, shared_context, created_at, updated_at) " +
      "VALUES ('source-project', 'source-dume', 'Shared project', 'Project owned by mapped resident', 'active', '{}', '2026-01-04', '2026-01-04')",
    ).run();
    db.prepare(
      "INSERT INTO house_project_members (project_id, resident_id, role, joined_at) VALUES " +
      "('source-project', 'source-dume', 'owner', '2026-01-04'), " +
      "('source-project', 'source-jarvis', 'member', '2026-01-04')",
    ).run();
    db.prepare(
      "INSERT INTO house_shared_conversations (id, title, created_by_resident_id, status, created_at, updated_at) " +
      "VALUES ('source-shared-conversation', 'Shared discussion', 'source-dume', 'active', '2026-01-05', '2026-01-05')",
    ).run();
    db.prepare(
      "INSERT INTO house_shared_conversation_members (conversation_id, resident_id, role, joined_at) VALUES " +
      "('source-shared-conversation', 'source-dume', 'owner', '2026-01-05'), " +
      "('source-shared-conversation', 'source-jarvis', 'member', '2026-01-05')",
    ).run();
    db.prepare(
      "INSERT INTO house_shared_messages (id, conversation_id, sender_resident_id, content, metadata, created_at) " +
      "VALUES ('source-shared-message', 'source-shared-conversation', 'source-jarvis', 'A shared finding.', '{}', '2026-01-05')",
    ).run();
  }

  await storage.close();

  // Build from the complete schema, then remove later-version metadata and
  // destination-only tables to model the requested source compatibility level.
  const versionDb = new sqlite.Database(databasePath);
  // Rewind human-owned Library state before older schema markers.
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.76.0'
  );
  versionDb.exec(humanLibraryStateMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.76.0');
  // Rewind the newest Steward scan migration before older schema markers.
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.75.0'
  );
  versionDb.exec(stewardIssueScanMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.75.0');
  // Pending human conversation invitation IDs are durable receipts, so rewind
  // the migration marker without deleting those IDs before rewinding 1.73.
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.74.0');
  // The current destination schema includes the reserved owner participant
  // identity. Its rollback intentionally retains the actor row and guards,
  // but old-source fixtures must not retain the newer 1.73 version marker.
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.73.0'
  );
  versionDb.exec(ownerParticipantMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.73.0');

  const stewardImprovementMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.72.0'
  );
  versionDb.exec(stewardImprovementMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.72.0');
  const stewardRetrospectiveMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.71.0'
  );
  versionDb.exec(stewardRetrospectiveMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.71.0');
  const residentDelegationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.70.0'
  );
  versionDb.exec(residentDelegationMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.70.0');
  const roomDetailsJournalMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.69.0'
  );
  versionDb.exec(roomDetailsJournalMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.69.0');
  const roomRoleEventMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.68.0'
  );
  versionDb.exec(roomRoleEventMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.68.0');
  const libraryReadingStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.67.0'
  );
  versionDb.exec(libraryReadingStateMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.67.0');
  const librarianCurationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.66.0'
  );
  versionDb.exec(librarianCurationMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.66.0');
  const libraryCatalogMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.65.0'
  );
  versionDb.exec(libraryCatalogMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.65.0');

  const ownerSummonsMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.64.0'
  );
  versionDb.exec(ownerSummonsMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.64.0');
  const stewardDoctorConsultationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.63.0'
  );
  versionDb.exec(stewardDoctorConsultationMigration.down);
  versionDb.prepare('DELETE FROM schema_version WHERE version = ?').run('1.63.0');
  const stewardFollowThroughMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.62.0'
  );
  versionDb.exec(stewardFollowThroughMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.62.0'").run();
  const stewardVerificationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.61.0'
  );
  versionDb.exec(stewardVerificationMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.61.0'").run();
  const stewardDecisionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.60.0'
  );
  versionDb.exec(stewardDecisionMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.60.0'").run();
  const roleReviewCheckpointMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.59.0'
  );
  versionDb.exec(roleReviewCheckpointMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.59.0'").run();
  const residentRoomDiscussionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.58.0'
  );
  versionDb.exec(residentRoomDiscussionMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.58.0'").run();
  const roomConversationFollowMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.57.0'
  );
  versionDb.exec(roomConversationFollowMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.57.0'").run();
  const residentConversationInvitationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.56.0'
  );
  versionDb.exec(residentConversationInvitationMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.56.0'").run();
  const conversationLifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.55.0'
  );
  versionDb.exec(conversationLifecycleMigration.down);
  versionDb.prepare("DELETE FROM schema_version WHERE version = '1.55.0'").run();
  // Rewind durable roles before replaying earlier room and conversation migrations.
  // The source fixtures below intentionally represent schema versions before 1.53.
  versionDb.exec(`
    DROP INDEX IF EXISTS idx_conversations_room_primary;
    ALTER TABLE conversations DROP COLUMN is_primary;
    DELETE FROM schema_version WHERE version = '1.54.0';
    DROP TRIGGER IF EXISTS house_role_retire_requires_no_assignment;
    DROP TRIGGER IF EXISTS house_role_assignment_end_deleted_resident;
    DROP TRIGGER IF EXISTS house_role_assignment_ended_event;
    DROP TRIGGER IF EXISTS house_role_assignment_created_event;
    DROP TABLE IF EXISTS house_role_events;
    DROP TABLE IF EXISTS house_role_assignments;
    DROP TABLE IF EXISTS house_role_offices;
    DROP TABLE IF EXISTS house_roles;
    DELETE FROM schema_version WHERE version = '1.53.0';
    DROP TRIGGER IF EXISTS house_conversation_message_sequence_insert;
    DROP TABLE IF EXISTS house_conversation_message_sequences;
    ALTER TABLE house_room_members DROP COLUMN history_access_after_sequence;
    DELETE FROM schema_version WHERE version = '1.52.0';
    DROP TRIGGER IF EXISTS house_canonical_rooms_cleanup_resident;
    DROP TABLE IF EXISTS house_canonical_rooms;
    DELETE FROM schema_version WHERE version = '1.51.0';
    DROP INDEX IF EXISTS idx_house_room_membership_events_subject;
    DROP INDEX IF EXISTS idx_house_room_membership_events_room;
    DROP TABLE IF EXISTS house_room_membership_events;
    DROP INDEX IF EXISTS idx_house_room_invitations_room;
    DROP INDEX IF EXISTS idx_house_room_invitations_inbox;
    DROP INDEX IF EXISTS idx_house_room_invitations_pending_unique;
    DROP TABLE IF EXISTS house_room_invitations;
    ALTER TABLE house_room_members DROP COLUMN history_access;
    DELETE FROM schema_version WHERE version = '1.50.0';
    DROP TRIGGER IF EXISTS house_room_members_cleanup_user;
    DROP TRIGGER IF EXISTS house_room_members_cleanup_resident;
    DROP INDEX IF EXISTS idx_rooms_owner;
    DROP INDEX IF EXISTS idx_house_room_members_room;
    DROP INDEX IF EXISTS idx_house_room_members_actor;
    DROP TABLE IF EXISTS house_room_members;
    ALTER TABLE rooms DROP COLUMN owner_id;
    ALTER TABLE rooms DROP COLUMN owner_kind;
    DELETE FROM schema_version WHERE version = '1.49.0';
  `);
  if (schemaVersion === '1.44.0') {
    versionDb.exec(`
      DROP TABLE IF EXISTS house_resident_snapshots;
      DROP TABLE IF EXISTS house_resident_import_id_mappings;
      DROP TABLE IF EXISTS house_resident_import_receipts;
      DROP TABLE IF EXISTS house_resident_snapshot_requests;
      DROP TABLE IF EXISTS house_resident_snapshot_state;
      DROP TABLE IF EXISTS conversation_turn_stream_chunks;
      DELETE FROM schema_version WHERE version IN ('1.45.0', '1.46.0', '1.47.0', '1.48.0');
    `);
  } else if (schemaVersion === '1.46.0') {
    versionDb.exec(`
      DROP TABLE IF EXISTS house_resident_snapshot_requests;
      DROP TABLE IF EXISTS house_resident_snapshot_state;
      DROP TABLE IF EXISTS conversation_turn_stream_chunks;
      ALTER TABLE house_resident_snapshots DROP COLUMN pinned_at;
      DELETE FROM schema_version WHERE version IN ('1.47.0', '1.48.0');
    `);
  } else if (schemaVersion === '1.45.0') {
    versionDb.exec(`
      DROP TABLE IF EXISTS house_resident_snapshot_requests;
      DROP TABLE IF EXISTS house_resident_snapshot_state;
      DROP TABLE IF EXISTS house_resident_snapshots;
      DROP TABLE IF EXISTS conversation_turn_stream_chunks;
      DELETE FROM schema_version WHERE version IN ('1.46.0', '1.47.0', '1.48.0');
    `);
  } else if (schemaVersion === '1.47.0') {
    versionDb.exec(`
      DROP TABLE IF EXISTS conversation_turn_stream_chunks;
      DELETE FROM schema_version WHERE version = '1.48.0';
    `);
  }
  versionDb.close();

  t.after(() => rm(directory, { recursive: true, force: true }));
  return { databasePath, directory, sourceHouseId };
}

function compareSchemaVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0);
  }
  return 0;
}

async function createSchema115SourceHouse(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-import-1-15-'));
  const databasePath = join(directory, 'source-house-1.15.db');
  const db = new sqlite.Database(databasePath);

  const migrations = DATABASE_MIGRATIONS
    .filter(migration => compareSchemaVersions(migration.version, '1.15.0') <= 0)
    .sort((left, right) => compareSchemaVersions(left.version, right.version));
  for (const migration of migrations) {
    db.exec(migration.up);
    db.prepare(
      'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?)',
    ).run(migration.version, '2026-01-01T00:00:00.000Z');
  }

  const residents = [
    ['legacy-jarvis', 'Jarvis', { personality: 'curious', background: 'A long-standing resident.' }],
    ['legacy-dume', 'Dum-E', { personality: 'helpful' }],
  ];
  const insertResident = db.prepare(
    'INSERT INTO residents (id, name, system_prompt, state, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const [id, name, state] of residents) {
    insertResident.run(
      id, name, 'Legacy source instructions for ' + name, JSON.stringify(state),
      'active', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z',
    );
  }

  db.prepare(
    "INSERT INTO memories (id, resident_id, type, content, metadata, created_at) VALUES (?, ?, 'fact', ?, ?, ?)",
  ).run(
    'legacy-memory', 'legacy-jarvis', 'A fact preserved by the 1.15 House.',
    JSON.stringify({ source: 'resident-directed', confidence: 0.8 }),
    '2025-02-01T00:00:00.000Z',
  );

  db.prepare(
    "INSERT INTO conversations (id, resident_id, room_id, summary, created_at, kind) VALUES (?, ?, NULL, ?, ?, 'chat')",
  ).run(
    'legacy-conversation', 'legacy-jarvis', 'Legacy conversation history.',
    '2025-02-02T00:00:00.000Z',
  );
  db.prepare(
    "INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) VALUES (?, ?, 'user', ?, '{}', ?)",
  ).run('legacy-user-message', 'legacy-conversation', 'Do you remember this?', '2025-02-02T00:00:00.000Z');
  db.prepare(
    "INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at) VALUES (?, ?, 'assistant', ?, '{}', ?)",
  ).run('legacy-assistant-message', 'legacy-conversation', 'Yes, this is part of my history.', '2025-02-02T00:00:01.000Z');
  db.prepare(
    "INSERT INTO conversation_turns (id, resident_id, conversation_id, user_message_id, idempotency_key, status, assistant_message_id, created_at, started_at, finished_at, updated_at) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)",
  ).run(
    'legacy-turn', 'legacy-jarvis', 'legacy-conversation', 'legacy-user-message',
    'legacy-request-key', 'legacy-assistant-message',
    '2025-02-02T00:00:00.000Z', '2025-02-02T00:00:00.000Z',
    '2025-02-02T00:00:01.000Z', '2025-02-02T00:00:01.000Z',
  );

  db.prepare(
    "INSERT INTO house_work_checkpoints (id, resident_id, intent, completed_steps, findings, unresolved_questions, next_action, status, created_at, updated_at) VALUES (?, ?, ?, '[]', ?, '[]', ?, 'active', ?, ?)",
  ).run(
    'legacy-checkpoint', 'legacy-jarvis', 'Research the House architecture',
    JSON.stringify(['Reviewed the original architecture notes.']),
    'Continue comparing the implementation with the original design.',
    '2025-02-03T00:00:00.000Z', '2025-02-03T00:00:00.000Z',
  );

  db.close();
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { databasePath, directory };
}

function importHeaders(plan, fileName = 'source-house.db') {
  return {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/octet-stream',
    'X-House-Upload-Name': fileName,
    'X-House-Import-Plan': Buffer.from(JSON.stringify(plan), 'utf8').toString('base64url'),
  };
}

async function importFile(baseUrl, source, plan) {
  return fetch(baseUrl + '/api/v1/resident-import/import', {
    method: 'POST',
    headers: importHeaders(plan),
    body: await readFile(source.databasePath),
  });
}

test('resident import is owner-only and validates the raw database upload and plan', async t => {
  const { baseUrl } = await startIsolatedServer(t);
  const endpoint = baseUrl + '/api/v1/resident-import/import';

  const unauthorized = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('not-authorized'),
  });
  assert.equal(unauthorized.status, 401);

  const wrongContentType = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(wrongContentType.status, 415);

  const missingPlan = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('not a database'),
  });
  assert.equal(missingPlan.status, 400);
});

test('transactional import preserves selected resident history, remaps collisions, and never transfers authority', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'destination-existing',
    name: 'Existing',
    system_prompt: 'Existing destination resident',
    state: {},
  });
  const destinationDb = server.storage.getDatabase();
  destinationDb.prepare(
    "INSERT INTO memories " +
    "(id, resident_id, type, content, metadata, created_at, status, revision, updated_at) " +
    "VALUES ('source-memory', 'destination-existing', 'fact', 'Existing memory', '{}', " +
    "'2026-01-01', 'active', 1, '2026-01-01')",
  ).run();

  const source = await createSourceHouse(t);
  const sourceBytes = await readFile(source.databasePath);
  const plan = {
    selected_residents: [
      { source_resident_id: 'source-jarvis', action: 'import', name: 'Jarvis' },
      { source_resident_id: 'source-dume', action: 'import', name: 'Dum-E' },
    ],
  };

  const sourceBytesForScan = await readFile(source.databasePath);
  const scanResponse = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'source-house.db',
    },
    body: sourceBytesForScan,
  });
  assert.equal(scanResponse.status, 200);
  const scanResult = await scanResponse.json();
  assert.equal(scanResult.success, true);
  assert.equal(scanResult.data.import_compatibility.supported, true, JSON.stringify(scanResult.data.import_compatibility));
  assert.equal(scanResult.data.import_compatibility.source_schema_version, '1.44.0');

  const response = await importFile(baseUrl, source, plan);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.imported.length, 2);
  assert.equal(result.data.already_imported.length, 0);
  assert.equal(result.data.source_house_id, source.sourceHouseId);
  assert.equal(result.data.source_schema_version, '1.44.0');
  assert.equal(destinationDb.prepare("SELECT COUNT(*) AS count FROM house_users WHERE id = 'house-owner'").get().count, 1,
    'import never copies or remaps the source House owner participant identity');
  assert.equal(destinationDb.prepare('SELECT COUNT(*) AS count FROM house_users').get().count, 1,
    'resident imports never create additional human login identities');

  const destinationJarvisId = result.data.identity_map['source-jarvis'];
  const destinationDumeId = result.data.identity_map['source-dume'];
  assert.ok(destinationJarvisId);
  assert.ok(destinationDumeId);
  assert.equal(destinationJarvisId, 'source-jarvis', 'non-conflicting resident identities are preserved');
  assert.equal(destinationDumeId, 'source-dume', 'non-conflicting resident identities are preserved');

  const jarvis = server.storage.getResident(destinationJarvisId);
  const dume = server.storage.getResident(destinationDumeId);
  assert.equal(jarvis.name, 'Jarvis');
  assert.equal(jarvis.status, 'deactivated');
  assert.match(jarvis.status_reason, /owner review/i);
  assert.equal(destinationDb.prepare('SELECT runtime_info FROM residents WHERE id = ?').get(destinationJarvisId).runtime_info, null);
  assert.deepEqual(jarvis.state, {
    personality: 'curious and careful',
    background: 'A resident with a long history.',
  });
  assert.equal(dume.status, 'deactivated');
  assert.equal(destinationDb.prepare('SELECT runtime_info FROM residents WHERE id = ?').get(destinationDumeId).runtime_info, null);

  const importedMemory = destinationDb.prepare(
    'SELECT id, resident_id, content, revision FROM memories WHERE resident_id = ?',
  ).get(destinationJarvisId);
  assert.ok(importedMemory);
  assert.notEqual(importedMemory.id, 'source-memory', 'colliding record IDs must be remapped');
  assert.equal(importedMemory.content, 'Jarvis remembers the shared project.');
  assert.equal(importedMemory.revision, 1);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM memory_revisions WHERE memory_id = ?',
  ).get(importedMemory.id).total), 1);
  assert.ok(destinationDb.prepare(
    "SELECT 1 AS present FROM house_resident_import_id_mappings " +
    "WHERE entity_table = 'memories' AND source_id = 'source-memory' AND destination_id = ?",
  ).get(importedMemory.id));

  const relationship = destinationDb.prepare(
    'SELECT resident_a_id, resident_b_id, relationship_type FROM house_relationships',
  ).get();
  assert.deepEqual(
    [relationship.resident_a_id, relationship.resident_b_id],
    [destinationDumeId, destinationJarvisId].sort(),
  );
  assert.equal(relationship.relationship_type, 'friend');

  const conversation = destinationDb.prepare(
    'SELECT id, resident_id, room_id, kind, created_by_user_id FROM conversations WHERE resident_id = ?',
  ).get(destinationJarvisId);
  assert.ok(conversation);
  assert.equal(conversation.room_id, null);
  assert.equal(conversation.kind, 'chat');
  assert.equal(conversation.created_by_user_id, null);
  const messages = destinationDb.prepare(
    'SELECT role, content FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at, rowid',
  ).all(conversation.id);
  assert.deepEqual(messages.map(message => [message.role, message.content]), [
    ['user', 'What did we learn?'],
    ['assistant', 'We learned to preserve the important details.'],
  ]);
  const importedTurn = destinationDb.prepare(
    'SELECT idempotency_key, status, assistant_message_id, stream_content, stream_sequence FROM conversation_turns WHERE resident_id = ?',
  ).get(destinationJarvisId);
  assert.ok(importedTurn);
  assert.equal(importedTurn.status, 'completed');
  assert.notEqual(importedTurn.idempotency_key, 'source-request-idempotency-key');
  assert.match(importedTurn.idempotency_key, /^import:/);
  assert.ok(importedTurn.assistant_message_id);
  assert.equal(importedTurn.stream_content, '');
  assert.equal(importedTurn.stream_sequence, 0);

  for (const table of [
    'resident_capability_controls',
    'house_user_resident_access',
    'house_directory_resident_grants',
    'house_social_profiles',
    'house_social_contact_preferences',
  ]) {
    const count = Number(destinationDb.prepare('SELECT COUNT(*) AS total FROM ' + table).get().total);
    assert.equal(count, 0, table + ' must not receive imported authority or consent');
  }

  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 2);
  assert.deepEqual(await readFile(source.databasePath), sourceBytes, 'source database must remain byte-for-byte unchanged');
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 3);
});

test('schema 1.15 sources import through an explicit compatibility adapter without inventing later records', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const source = await createSchema115SourceHouse(t);
  const sourceBytes = await readFile(source.databasePath);

  const scanResponse = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'source-house-1.15.db',
    },
    body: sourceBytes,
  });
  assert.equal(scanResponse.status, 200);
  const scan = await scanResponse.json();
  assert.equal(scan.success, true, JSON.stringify(scan));
  assert.equal(scan.data.schema.source_version, '1.15.0');
  assert.equal(scan.data.source_house_id, null);
  assert.deepEqual(scan.data.collections.memories.missing, [
    'memory_revisions', 'memory_tags', 'memory_tag_assignments', 'memory_links',
  ]);
  assert.deepEqual(scan.data.collections.conversations.missing, ['house_conversation_participants']);
  assert.deepEqual(scan.data.collections.work.missing, ['house_work_runs', 'house_work_run_interjections']);
  assert.equal(scan.data.import_compatibility.supported, true);
  assert.equal(
    scan.data.import_compatibility.adapter,
    'house-schema-1.15.0-to-1.76.0',
  );
  assert.ok(scan.data.warnings.some(warning => warning.includes('source House instance ID is unavailable')));
  assert.ok(!scan.data.warnings.some(warning => warning.includes('Import is disabled')));

  const plan = {
    selected_residents: [
      { source_resident_id: 'legacy-jarvis', action: 'import', name: 'Jarvis' },
      { source_resident_id: 'legacy-dume', action: 'import', name: 'Dum-E' },
    ],
  };
  const response = await importFile(baseUrl, source, plan);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.source_schema_version, '1.15.0');
  assert.equal(result.data.source_house_id, null);
  assert.equal(result.data.imported.length, 2);
  assert.deepEqual(result.data.already_imported, []);

  const destinationDb = server.storage.getDatabase();
  const importedId = result.data.identity_map['legacy-jarvis'];
  assert.ok(importedId);
  assert.equal(server.storage.getResident(importedId).status, 'deactivated');

  const memory = destinationDb.prepare(
    'SELECT id, content, status, revision, updated_at FROM memories WHERE resident_id = ?',
  ).get(importedId);
  assert.ok(memory);
  assert.equal(memory.content, 'A fact preserved by the 1.15 House.');
  assert.equal(memory.status, 'active');
  assert.equal(memory.revision, 1);
  assert.equal(memory.updated_at, '2025-02-01T00:00:00.000Z');
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM memory_revisions WHERE memory_id = ?',
  ).get(memory.id).total), 1, 'the destination creates one baseline revision for legacy memories');

  const conversation = destinationDb.prepare(
    'SELECT id, kind, room_id, created_by_user_id FROM conversations WHERE resident_id = ?',
  ).get(importedId);
  assert.ok(conversation);
  assert.equal(conversation.kind, 'chat');
  assert.equal(conversation.room_id, null);
  assert.equal(conversation.created_by_user_id, null);
  const turn = destinationDb.prepare(
    'SELECT status, idempotency_key, stream_content, stream_sequence FROM conversation_turns WHERE resident_id = ?',
  ).get(importedId);
  assert.ok(turn);
  assert.equal(turn.status, 'completed');
  assert.match(turn.idempotency_key, /^import:/);
  assert.equal(turn.stream_content, '');
  assert.equal(turn.stream_sequence, 0);

  const checkpoint = destinationDb.prepare(
    'SELECT intent, status, work_item_id, work_run_id, source_turn_id FROM house_work_checkpoints WHERE resident_id = ?',
  ).get(importedId);
  assert.ok(checkpoint);
  assert.equal(checkpoint.intent, 'Research the House architecture');
  assert.equal(checkpoint.status, 'interrupted');
  assert.equal(checkpoint.work_item_id, null);
  assert.equal(checkpoint.work_run_id, null);
  assert.equal(checkpoint.source_turn_id, null);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_work_runs WHERE resident_id = ?',
  ).get(importedId).total), 0);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_work_run_interjections WHERE resident_id = ?',
  ).get(importedId).total), 0);

  const secondResponse = await importFile(baseUrl, source, plan);
  assert.equal(secondResponse.status, 200, JSON.stringify(await secondResponse.clone().json()));
  const second = await secondResponse.json();
  assert.equal(second.data.imported.length, 0);
  assert.equal(second.data.already_imported.length, 2);
  assert.deepEqual(await readFile(source.databasePath), sourceBytes, 'legacy source database must remain byte-for-byte unchanged');
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 2);
});

test('schema 1.46 sources remain import-compatible without transferring snapshot storage', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const source = await createSourceHouse(t, {
    residents: [{
      id: 'source-schema-146',
      name: 'Schema 1.46 Resident',
      status: 'active',
      state: { personality: 'curious' },
    }],
    withMemory: false,
    withConversation: false,
    schemaVersion: '1.46.0',
  });
  const sourceDb = new sqlite.Database(source.databasePath);
  sourceDb.prepare(
    'INSERT INTO house_resident_snapshots ' +
    '(id, resident_id, snapshot_version, trigger_type, source_event_cursor, source_event_ids, ' +
    'source_refs, snapshot_payload, content_hash, created_at) ' +
    'VALUES (?, ?, 1, ?, 0, ?, ?, ?, ?, ?)',
  ).run(
    'source-snapshot-record',
    'source-schema-146',
    'manual',
    '[]',
    '{}',
    JSON.stringify({ objective: 'This snapshot remains source-local.' }),
    'a'.repeat(64),
    '2026-12-20T00:00:00.000Z',
  );
  sourceDb.close();
  const scanResponse = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'source-house-146.db',
    },
    body: await readFile(source.databasePath),
  });
  assert.equal(scanResponse.status, 200);
  const scanResult = await scanResponse.json();
  assert.equal(scanResult.data.import_compatibility.supported, true);
  assert.equal(scanResult.data.import_compatibility.source_schema_version, '1.46.0');

  const response = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-schema-146', action: 'import', name: 'Schema 1.46 Resident' },
    ],
  });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.data.source_schema_version, '1.46.0');
  const importedId = result.data.identity_map['source-schema-146'];
  assert.equal(server.storage.getResident(importedId).status, 'deactivated');
  assert.equal(Number(server.storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_snapshots',
  ).get().total), 0);
});

test('schema 1.47 sources keep all snapshot lifecycle tables source-local during import', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const source = await createSourceHouse(t, {
    residents: [{
      id: 'source-schema-147',
      name: 'Schema 1.47 Resident',
      status: 'active',
      state: { personality: 'curious' },
    }],
    withMemory: false,
    withConversation: false,
    schemaVersion: '1.47.0',
  });
  const sourceDb = new sqlite.Database(source.databasePath);
  sourceDb.prepare(
    'INSERT INTO house_resident_snapshots ' +
    '(id, resident_id, snapshot_version, trigger_type, source_event_cursor, source_event_ids, ' +
    'source_refs, snapshot_payload, content_hash, created_at, pinned_at) ' +
    'VALUES (?, ?, 1, ?, 0, ?, ?, ?, ?, ?, ?)',
  ).run(
    'source-147-snapshot', 'source-schema-147', 'manual', '[]', '{}',
    JSON.stringify({ objective: 'This remains local to the source House.' }),
    'b'.repeat(64), '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z',
  );
  sourceDb.prepare(
    'INSERT INTO house_resident_snapshot_state ' +
    '(resident_id, last_evaluated_event_cursor, last_snapshot_id) VALUES (?, 0, ?)',
  ).run('source-schema-147', 'source-147-snapshot');
  sourceDb.prepare(
    'INSERT INTO house_resident_snapshot_requests ' +
    '(id, resident_id, trigger_type, trigger_event_id, source_event_cursor, source_event_ids, ' +
    'source_refs, status, generation, attempt_count, available_at, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1, 0, ?, ?, ?)',
  ).run(
    'source-147-request', 'source-schema-147', 'discovery', 'source-runtime-event',
    '[]', '{}', 'pending', '2026-12-20T00:00:00.000Z',
    '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z',
  );
  sourceDb.close();

  const scanResponse = await fetch(baseUrl + '/api/v1/resident-import/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/octet-stream',
      'X-House-Upload-Name': 'source-house-147.db',
    },
    body: await readFile(source.databasePath),
  });
  assert.equal(scanResponse.status, 200);
  const scanResult = await scanResponse.json();
  assert.equal(scanResult.data.import_compatibility.supported, true);
  assert.equal(scanResult.data.import_compatibility.source_schema_version, '1.47.0');

  const response = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-schema-147', action: 'import', name: 'Schema 1.47 Resident' },
    ],
  });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.data.source_schema_version, '1.47.0');
  const importedId = result.data.identity_map['source-schema-147'];
  assert.equal(server.storage.getResident(importedId).status, 'deactivated');
  const db = server.storage.getDatabase();
  for (const table of [
    'house_resident_snapshots',
    'house_resident_snapshot_state',
    'house_resident_snapshot_requests',
  ]) {
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS total FROM ' + table).get().total), 0, table);
  }
});

test('repeat import is idempotent and reports existing imported identities', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const source = await createSourceHouse(t, { withMemory: false, withConversation: false, schemaVersion: '1.45.0' });
  const plan = {
    selected_residents: [
      { source_resident_id: 'source-jarvis', action: 'import', name: 'Jarvis' },
      { source_resident_id: 'source-dume', action: 'import', name: 'Dum-E' },
    ],
  };

  const first = await importFile(baseUrl, source, plan);
  assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
  const firstResult = await first.json();
  assert.equal(firstResult.data.imported.length, 2);
  const residentCount = server.storage.listResidents({ page: 1, perPage: 200 }).data.length;

  const second = await importFile(baseUrl, source, plan);
  assert.equal(second.status, 200, JSON.stringify(await second.clone().json()));
  const secondResult = await second.json();
  assert.equal(secondResult.data.imported.length, 0);
  assert.equal(secondResult.data.already_imported.length, 2);
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, residentCount);
  assert.equal(Number(server.storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 2);
});

test('exact resident ID conflicts require explicit import-as-new and never overwrite the destination', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'same-resident-id',
    name: 'Destination Jarvis',
    system_prompt: 'Keep this destination prompt intact.',
    state: { personality: 'destination' },
  });
  const source = await createSourceHouse(t, {
    residents: [{
      id: 'same-resident-id',
      name: 'Source Jarvis',
      status: 'active',
      state: { personality: 'source' },
    }],
    withMemory: false,
    withConversation: false,
  });

  const rejected = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'same-resident-id', action: 'import', name: 'Source Jarvis' },
    ],
  });
  assert.equal(rejected.status, 422);
  const rejectedResult = await rejected.json();
  assert.equal(rejectedResult.success, false);
  assert.equal(rejectedResult.code, 'RESIDENT_ID_CONFLICT', JSON.stringify(rejectedResult));
  assert.equal(server.storage.getResident('same-resident-id').name, 'Destination Jarvis');
  assert.equal(Number(server.storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 0);

  const accepted = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'same-resident-id', action: 'import_as_new', name: 'Source Jarvis (Imported)' },
    ],
  });
  assert.equal(accepted.status, 200, JSON.stringify(await accepted.clone().json()));
  const acceptedResult = await accepted.json();
  const newId = acceptedResult.data.identity_map['same-resident-id'];
  assert.notEqual(newId, 'same-resident-id');
  assert.equal(server.storage.getResident('same-resident-id').system_prompt, 'Keep this destination prompt intact.');
  assert.equal(server.storage.getResident(newId).status, 'deactivated');
});

test('a mid-batch write failure rolls back every resident and import receipt', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const source = await createSourceHouse(t, {
    residents: [{
      id: 'source-jarvis',
      name: 'Jarvis',
      status: 'active',
      state: { personality: 'curious' },
    }],
  });
  const destinationDb = server.storage.getDatabase();
  destinationDb.exec(
    "CREATE TRIGGER reject_test_memory_import " +
    "BEFORE INSERT ON memories " +
    "WHEN NEW.content = 'Jarvis remembers the shared project.' " +
    "BEGIN SELECT RAISE(ABORT, 'test-only import failure'); END;",
  );

  const response = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-jarvis', action: 'import', name: 'Jarvis' },
    ],
  });
  assert.equal(response.status, 422);
  const result = await response.json();
  assert.equal(result.success, false);
  assert.equal(server.storage.getResident('source-jarvis'), null);
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 0);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 0);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_relationships',
  ).get().total), 0);
});


test('explicitly mapped related residents retain shared projects and shared conversations without importing identity', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'destination-dume',
    name: 'Dum-E',
    system_prompt: 'Existing destination Dum-E',
    state: { personality: 'destination' },
  });
  const source = await createSourceHouse(t, {
    withMemory: false,
    withConversation: false,
    withProjectAndSharedConversation: true,
  });
  const response = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-jarvis', action: 'import', name: 'Jarvis' },
    ],
    resident_mappings: {
      'source-dume': 'destination-dume',
    },
  });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.data.imported.length, 1);
  assert.equal(result.data.identity_map['source-dume'], 'destination-dume');
  assert.equal(server.storage.getResident('source-dume'), null);
  assert.equal(server.storage.getResident('destination-dume').system_prompt, 'Existing destination Dum-E');

  const db = server.storage.getDatabase();
  const project = db.prepare('SELECT id, owner_resident_id, title FROM house_projects WHERE id = ?')
    .get('source-project');
  assert.ok(project);
  assert.equal(project.owner_resident_id, 'destination-dume');
  const projectMembers = db.prepare(
    'SELECT resident_id, role FROM house_project_members WHERE project_id = ? ORDER BY resident_id',
  ).all(project.id).map(row => ({ ...row }));
  assert.deepEqual(projectMembers, [
    { resident_id: 'destination-dume', role: 'owner' },
    { resident_id: 'source-jarvis', role: 'member' },
  ]);

  const shared = db.prepare(
    'SELECT id, created_by_resident_id, title FROM house_shared_conversations WHERE id = ?',
  ).get('source-shared-conversation');
  assert.ok(shared);
  assert.equal(shared.created_by_resident_id, 'destination-dume');
  const sharedMembers = db.prepare(
    'SELECT resident_id, role FROM house_shared_conversation_members WHERE conversation_id = ? ORDER BY resident_id',
  ).all(shared.id).map(row => ({ ...row }));
  assert.deepEqual(sharedMembers, [
    { resident_id: 'destination-dume', role: 'owner' },
    { resident_id: 'source-jarvis', role: 'member' },
  ]);
  const sharedMessage = db.prepare(
    'SELECT sender_resident_id, content FROM house_shared_messages WHERE conversation_id = ?',
  ).get(shared.id);
  assert.deepEqual(sharedMessage && { ...sharedMessage }, {
    sender_resident_id: 'source-jarvis',
    content: 'A shared finding.',
  });
  const relationship = db.prepare(
    'SELECT resident_a_id, resident_b_id FROM house_relationships',
  ).get();
  assert.deepEqual(
    [relationship.resident_a_id, relationship.resident_b_id],
    ['destination-dume', 'source-jarvis'].sort(),
  );
  assert.equal(Number(db.prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 1);
});


test('later partial import reuses records and mappings committed by an earlier batch', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'destination-existing',
    name: 'Existing',
    system_prompt: 'Keep this resident intact.',
    state: {},
  });
  const destinationDb = server.storage.getDatabase();
  destinationDb.prepare(
    "INSERT INTO house_projects (id, owner_resident_id, title, description, status, shared_context) " +
    "VALUES ('source-project', 'destination-existing', 'Unrelated project', '', 'active', '{}')",
  ).run();
  destinationDb.prepare(
    "INSERT INTO house_shared_conversations (id, title, created_by_resident_id, status) " +
    "VALUES ('source-shared-conversation', 'Unrelated conversation', 'destination-existing', 'active')",
  ).run();

  const source = await createSourceHouse(t, {
    withMemory: false,
    withConversation: false,
    withProjectAndSharedConversation: true,
  });
  const first = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-dume', action: 'import', name: 'Dum-E' },
    ],
  });
  assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
  const firstResult = await first.json();
  assert.equal(firstResult.data.imported.length, 1);
  const importedDumeId = firstResult.data.identity_map['source-dume'];
  const importedProject = destinationDb.prepare(
    "SELECT id, owner_resident_id FROM house_projects WHERE owner_resident_id = ? AND title = 'Shared project'",
  ).get(importedDumeId);
  const importedShared = destinationDb.prepare(
    "SELECT id, created_by_resident_id FROM house_shared_conversations WHERE created_by_resident_id = ? AND title = 'Shared discussion'",
  ).get(importedDumeId);
  assert.ok(importedProject);
  assert.ok(importedShared);
  assert.notEqual(importedProject.id, 'source-project', 'the project ID collision is remapped');
  assert.notEqual(importedShared.id, 'source-shared-conversation', 'the shared conversation ID collision is remapped');

  const second = await importFile(baseUrl, source, {
    selected_residents: [
      { source_resident_id: 'source-jarvis', action: 'import', name: 'Jarvis' },
    ],
    resident_mappings: {
      'source-dume': importedDumeId,
    },
  });
  assert.equal(second.status, 200, JSON.stringify(await second.clone().json()));
  const secondResult = await second.json();
  const importedJarvisId = secondResult.data.identity_map['source-jarvis'];
  assert.ok(importedJarvisId);
  assert.equal(secondResult.data.imported.length, 1);
  assert.equal(secondResult.data.already_imported.length, 0);
  assert.equal(server.storage.getResident('source-dume').id, importedDumeId, 'the earlier imported resident remains the mapped destination identity');
  assert.equal(server.storage.getResident('destination-existing').system_prompt, 'Keep this resident intact.');

  const projectRows = destinationDb.prepare(
    "SELECT id, owner_resident_id, title FROM house_projects WHERE title IN ('Unrelated project', 'Shared project') ORDER BY title",
  ).all();
  assert.equal(projectRows.length, 2, 'the earlier imported project is reused, not duplicated');
  assert.equal(projectRows.find(row => row.title === 'Shared project').id, importedProject.id);
  assert.deepEqual(
    destinationDb.prepare(
      'SELECT resident_id, role FROM house_project_members WHERE project_id = ? ORDER BY resident_id',
    ).all(importedProject.id).map(row => ({ ...row })), 
    [
      { resident_id: importedDumeId, role: 'owner' },
      { resident_id: importedJarvisId, role: 'member' },
    ],
  );

  const sharedRows = destinationDb.prepare(
    "SELECT id, created_by_resident_id, title FROM house_shared_conversations WHERE title IN ('Unrelated conversation', 'Shared discussion') ORDER BY title",
  ).all();
  assert.equal(sharedRows.length, 2, 'the earlier imported shared conversation is reused, not duplicated');
  assert.equal(sharedRows.find(row => row.title === 'Shared discussion').id, importedShared.id);
  assert.deepEqual(
    destinationDb.prepare(
      'SELECT resident_id, role FROM house_shared_conversation_members WHERE conversation_id = ? ORDER BY resident_id',
    ).all(importedShared.id).map(row => ({ ...row })), 
    [
      { resident_id: importedDumeId, role: 'owner' },
      { resident_id: importedJarvisId, role: 'member' },
    ],
  );
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_shared_messages WHERE conversation_id = ?',
  ).get(importedShared.id).total), 1);
  assert.equal(Number(destinationDb.prepare(
    'SELECT COUNT(*) AS total FROM house_resident_import_receipts',
  ).get().total), 2);
});
