import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../../src/storage/index.js';
import { DATABASE_MIGRATIONS, SCHEMA_VERSION } from '../../src/storage/schema.js';

async function createStorage(t, prefix = 'house-resident-snapshots-') {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage?.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    databasePath,
    storage,
    reopen: async () => {
      await storage.close();
      storage = new DatabaseStorage(databasePath);
      await storage.initialize();
      return storage;
    },
  };
}

function addResident(storage, id, name = id) {
  return storage.createResident({
    id,
    name,
    system_prompt: 'Snapshot storage fixture',
    state: {},
  });
}

function addEvent(storage, residentId, eventId, type = 'work.phase.completed') {
  return storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: eventId,
    type,
    turn_id: null,
    resident_id: residentId,
    data: { summary: type },
  });
}

function snapshotInput(residentId, eventId, cursor, overrides = {}) {
  return {
    resident_id: residentId,
    trigger_type: 'phase_complete',
    trigger_event_id: eventId,
    source_event_cursor: cursor,
    source_event_ids: [eventId],
    source_refs: {},
    payload: {
      objective: 'Complete the current implementation phase.',
      progress: 'The durable snapshot store is implemented.',
      milestones: ['Versioned snapshot contract defined.'],
      findings: ['Snapshots reference canonical House records.'],
      decisions: ['Automatic event triggers remain a later phase.'],
      approach: 'Persist semantic summaries separately from work checkpoints.',
      unresolved_questions: ['Which meaningful events should request generation?'],
      blockers: [],
      next_action: 'Wire snapshot requests into settled lifecycle boundaries.',
    },
    ...overrides,
  };
}

test('schema 1.47 extends the transactional resident snapshot store with durable lifecycle state', () => {
  assert.equal(SCHEMA_VERSION, '1.47.0');
  const baseMigration = DATABASE_MIGRATIONS.find(item => item.version === '1.46.0');
  const lifecycleMigration = DATABASE_MIGRATIONS.find(item => item.version === '1.47.0');
  assert.ok(baseMigration);
  assert.ok(lifecycleMigration);
  assert.equal(baseMigration.transactional, true);
  assert.equal(lifecycleMigration.transactional, true);
  assert.match(baseMigration.up, /CREATE TABLE house_resident_snapshots/);
  assert.match(baseMigration.up, /CHECK\(json_valid\(snapshot_payload\)/);
  assert.match(baseMigration.up, /idx_house_resident_snapshots_latest/);
  assert.match(baseMigration.up, /UNIQUE INDEX idx_house_resident_snapshots_trigger_event/);
  assert.match(lifecycleMigration.up, /ALTER TABLE house_resident_snapshots ADD COLUMN pinned_at TEXT/);
  assert.match(lifecycleMigration.up, /CREATE TABLE house_resident_snapshot_state/);
  assert.match(lifecycleMigration.up, /CREATE TABLE house_resident_snapshot_requests/);
  assert.match(lifecycleMigration.up, /trigger_source_refs TEXT NOT NULL DEFAULT '\{\}'/);
  assert.match(lifecycleMigration.down, /DROP TABLE IF EXISTS house_resident_snapshot_requests/);
  assert.match(lifecycleMigration.down, /INSERT INTO house_resident_snapshots_rollback/);
});

test('semantic resident snapshots persist across restart and remain separate from work checkpoints', async t => {
  const { storage, reopen } = await createStorage(t);
  addResident(storage, 'snapshot-resident');
  storage.createMemory({
    id: 'memory-snapshot-resident',
    resident_id: 'snapshot-resident',
    type: 'fact',
    content: 'Snapshot storage is separate from canonical memory.',
    metadata: {},
  });
  const cursor = addEvent(storage, 'snapshot-resident', 'snapshot-event-one');

  const created = storage.createResidentSnapshot(snapshotInput(
    'snapshot-resident', 'snapshot-event-one', cursor,
    { source_refs: { memory_ids: ['memory-snapshot-resident'] } },
  ));
  assert.equal(created.created, true);
  assert.equal(created.snapshot.snapshot_version, 1);
  assert.equal(created.snapshot.trigger_type, 'phase_complete');
  assert.equal(created.snapshot.source_event_cursor, cursor);
  assert.deepEqual(created.snapshot.source_event_ids, ['snapshot-event-one']);
  assert.deepEqual(created.snapshot.source_refs.memory_ids, ['memory-snapshot-resident']);
  assert.equal(created.snapshot.payload.next_action, 'Wire snapshot requests into settled lifecycle boundaries.');
  assert.equal(storage.getLatestResidentSnapshot('snapshot-resident').id, created.snapshot.id);
  assert.equal(storage.getWorkCheckpoint(created.snapshot.id), null);

  const reopened = await reopen();
  const restored = reopened.getResidentSnapshot(created.snapshot.id);
  assert.deepEqual(restored, created.snapshot);
  assert.equal(reopened.getLatestResidentSnapshot('snapshot-resident').content_hash, created.snapshot.content_hash);
  assert.deepEqual(reopened.listResidentSnapshots('snapshot-resident').map(item => item.id), [created.snapshot.id]);
});

test('replaying an identical trigger is idempotent and does not add another snapshot', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-idempotent-resident');
  const cursor = addEvent(storage, 'snapshot-idempotent-resident', 'snapshot-idempotent-event');
  const input = snapshotInput(
    'snapshot-idempotent-resident',
    'snapshot-idempotent-event',
    cursor,
  );

  const first = storage.createResidentSnapshot(input);
  storage.getDatabase().prepare('DELETE FROM house_runtime_events WHERE event_id = ?')
    .run('snapshot-idempotent-event');
  const replay = storage.createResidentSnapshot(input);
  assert.equal(first.created, true);
  assert.equal(replay.created, false, 'an identical retry remains idempotent after journal retention prunes its source event');
  assert.equal(replay.snapshot.id, first.snapshot.id);
  assert.equal(Number(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_snapshots WHERE resident_id = ?',
  ).get('snapshot-idempotent-resident').total), 1);
});

test('snapshot storage rejects foreign, missing, and future source-event references', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-owner-a');
  addResident(storage, 'snapshot-owner-b');
  const eventA = addEvent(storage, 'snapshot-owner-a', 'snapshot-owner-a-event');
  const eventB = addEvent(storage, 'snapshot-owner-b', 'snapshot-owner-b-event');

  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-owner-b', 'snapshot-owner-a-event', eventA,
  )), /another resident/);
  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-owner-a', 'missing-snapshot-event', eventB,
  )), /must exist in the House event journal/);
  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-owner-b', 'snapshot-owner-b-event', eventA,
  )), /behind one of its source events/);
  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-owner-b', 'snapshot-owner-b-event', eventB + 1,
  )), /ahead of the House event journal/);
  assert.equal(Number(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_snapshots',
  ).get().total), 0);
});

test('snapshot cursor cannot regress and source events cannot be replayed with different content', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-cursor-resident');
  const firstCursor = addEvent(storage, 'snapshot-cursor-resident', 'snapshot-cursor-event-one');
  const secondCursor = addEvent(storage, 'snapshot-cursor-resident', 'snapshot-cursor-event-two');

  const first = storage.createResidentSnapshot(snapshotInput(
    'snapshot-cursor-resident', 'snapshot-cursor-event-one', firstCursor,
  ));
  const second = storage.createResidentSnapshot(snapshotInput(
    'snapshot-cursor-resident',
    'snapshot-cursor-event-two',
    secondCursor,
    { payload: { objective: 'Continue', progress: 'A later phase has completed.' } },
  ));
  assert.equal(second.created, true);
  assert.ok(second.snapshot.source_event_cursor > first.snapshot.source_event_cursor);

  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-cursor-resident',
    'snapshot-cursor-event-one',
    firstCursor,
    { payload: { objective: 'Different content from a stale event.' } },
  )), /cannot move its source event cursor backwards/);
  assert.throws(() => storage.createResidentSnapshot(snapshotInput(
    'snapshot-cursor-resident',
    'snapshot-cursor-event-two',
    secondCursor,
    { payload: { objective: 'Conflicting trigger payload.' } },
  )), /already produced a different continuity snapshot/);
  assert.deepEqual(storage.listResidentSnapshots('snapshot-cursor-resident', { limit: 1 })
    .map(item => item.id), [second.snapshot.id]);
  assert.equal(Number(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_snapshots WHERE resident_id = ?',
  ).get('snapshot-cursor-resident').total), 2);
});

test('snapshot metadata, source references, and trigger links are validated before writing', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-validation-resident');
  const cursor = addEvent(storage, 'snapshot-validation-resident', 'snapshot-validation-event');

  assert.throws(() => storage.createResidentSnapshot({
    ...snapshotInput('snapshot-validation-resident', 'snapshot-validation-event', cursor),
    payload: {
      objective: 'Continue',
      chain_of_thought: 'Do not store this.',
    },
  }), /Unsupported resident snapshot field/);
  assert.throws(() => storage.createResidentSnapshot({
    ...snapshotInput('snapshot-validation-resident', 'snapshot-validation-event', cursor),
    source_refs: { directory_paths: ['/private'] },
  }), /Unsupported resident snapshot source reference/);
  assert.throws(() => storage.createResidentSnapshot({
    ...snapshotInput('snapshot-validation-resident', 'snapshot-validation-event', cursor),
    trigger_event_id: 'not-in-source-events',
  }), /must be included in source_event_ids/);
  assert.throws(() => storage.createResidentSnapshot({
    ...snapshotInput('resident-does-not-exist', 'snapshot-validation-event', cursor),
  }), /resident.*does not exist/);
  assert.equal(Number(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS total FROM house_resident_snapshots',
  ).get().total), 0);
});

test('snapshot source references must resolve to records owned by the resident', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-reference-owner');
  addResident(storage, 'snapshot-reference-other');

  storage.createMemory({
    id: 'snapshot-owner-memory',
    resident_id: 'snapshot-reference-owner',
    type: 'fact',
    content: 'Owned memory',
    metadata: {},
  });
  storage.createMemory({
    id: 'snapshot-other-memory',
    resident_id: 'snapshot-reference-other',
    type: 'fact',
    content: 'Foreign memory',
    metadata: {},
  });

  const ownerConversation = storage.createConversation({
    id: 'snapshot-owner-conversation',
    resident_id: 'snapshot-reference-owner',
    summary: 'Owner conversation',
  });
  const otherConversation = storage.createConversation({
    id: 'snapshot-other-conversation',
    resident_id: 'snapshot-reference-other',
    summary: 'Other conversation',
  });
  storage.createConversationMessage({
    id: 'snapshot-other-message',
    conversation_id: otherConversation.id,
    role: 'user',
    content: 'Foreign transcript',
  });

  storage.getDatabase().prepare(
    'INSERT INTO house_projects (id, owner_resident_id, title) VALUES (?, ?, ?)',
  ).run('snapshot-shared-project', 'snapshot-reference-other', 'Shared project');
  storage.getDatabase().prepare(
    'INSERT INTO house_project_members (project_id, resident_id, role) VALUES (?, ?, ?)',
  ).run('snapshot-shared-project', 'snapshot-reference-owner', 'member');

  const cursor = addEvent(storage, 'snapshot-reference-owner', 'snapshot-reference-event');
  const base = snapshotInput(
    'snapshot-reference-owner',
    'snapshot-reference-event',
    cursor,
  );

  assert.throws(() => storage.createResidentSnapshot({
    ...base,
    source_refs: { memory_ids: ['snapshot-other-memory'] },
  }), /memory_ids contains a missing record or a record not owned/);
  assert.throws(() => storage.createResidentSnapshot({
    ...base,
    source_refs: { conversation_ids: [otherConversation.id] },
  }), /conversation_ids contains a missing record or a record not owned/);
  assert.throws(() => storage.createResidentSnapshot({
    ...base,
    source_refs: { message_ids: ['snapshot-other-message'] },
  }), /message_ids contains a missing record or a record not owned/);

  const created = storage.createResidentSnapshot({
    ...base,
    source_refs: {
      memory_ids: ['snapshot-owner-memory'],
      conversation_ids: [ownerConversation.id],
      project_ids: ['snapshot-shared-project'],
    },
  });
  assert.equal(created.created, true);
  assert.deepEqual(created.snapshot.source_refs.memory_ids, ['snapshot-owner-memory']);
  assert.deepEqual(created.snapshot.source_refs.project_ids, ['snapshot-shared-project']);
});

test('snapshot lists are bounded and empty or unknown resident lookups are safe', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'snapshot-list-resident');
  assert.equal(storage.getResidentSnapshot(''), null);
  assert.equal(storage.getLatestResidentSnapshot(''), null);
  assert.deepEqual(storage.listResidentSnapshots('missing-resident'), []);
  assert.deepEqual(storage.listResidentSnapshots('snapshot-list-resident', { limit: 0 }), []);
});


test('snapshot retention keeps twenty automatic snapshots and preserves manual snapshots', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'retention-resident');
  let latestCursor = 0;
  for (let index = 0; index < 22; index += 1) {
    const eventId = 'retention-auto-' + index;
    latestCursor = addEvent(storage, 'retention-resident', eventId);
    storage.createResidentSnapshot(snapshotInput(
      'retention-resident', eventId, latestCursor,
      { payload: { objective: 'Automatic snapshot ' + index } },
    ));
  }
  const manualEventId = 'retention-manual';
  latestCursor = addEvent(storage, 'retention-resident', manualEventId);
  const manual = storage.createResidentSnapshot(snapshotInput(
    'retention-resident', manualEventId, latestCursor,
    { trigger_type: 'manual', payload: { objective: 'Pinned manual snapshot' } },
  ));
  assert.equal(manual.snapshot.pinned, true);
  const retained = storage.listResidentSnapshots('retention-resident', { limit: 100 });
  assert.equal(retained.length, 21);
  assert.equal(retained.filter(item => item.pinned).length, 1);
  assert.equal(retained.some(item => item.id === manual.snapshot.id), true);
  assert.equal(retained.filter(item => !item.pinned).length, 20);
});

test('conversation-scoped snapshot reads revalidate references after source deletion', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'scoped-snapshot-resident');
  const conversation = storage.createConversation({
    resident_id: 'scoped-snapshot-resident',
    summary: 'A single private continuity thread.',
  });
  const message = storage.createConversationMessage({
    conversation_id: conversation.id,
    role: 'assistant',
    content: 'A verified project finding.',
  });
  const eventId = 'scoped-snapshot-event';
  const cursor = addEvent(storage, 'scoped-snapshot-resident', eventId);
  const snapshot = storage.createResidentSnapshot(snapshotInput(
    'scoped-snapshot-resident', eventId, cursor,
    {
      source_refs: {
        conversation_ids: [conversation.id],
        message_ids: [message.id],
      },
      payload: { objective: 'Preserve this conversation-specific finding.' },
    },
  ));
  assert.ok(storage.getApplicableResidentSnapshot(
    'scoped-snapshot-resident', { conversation_id: conversation.id },
  ));
  assert.equal(storage.getApplicableResidentSnapshot(
    'scoped-snapshot-resident', { conversation_id: 'another-conversation' },
  ), null);

  storage.db.prepare('DELETE FROM conversation_messages WHERE id = ?').run(message.id);
  assert.equal(storage.getApplicableResidentSnapshot(
    'scoped-snapshot-resident', { conversation_id: conversation.id },
  ), null, 'a conversation ID alone must not preserve a snapshot whose supporting message was deleted');
  assert.deepEqual(
    storage.filterResidentSnapshotReferences('scoped-snapshot-resident', snapshot.snapshot.source_refs).message_ids,
    [],
  );

  storage.deleteConversation(conversation.id);
  assert.equal(storage.getApplicableResidentSnapshot(
    'scoped-snapshot-resident', { conversation_id: conversation.id },
  ), null, 'a historical pointer must not survive deletion of its source conversation');
  assert.deepEqual(
    storage.filterResidentSnapshotReferences('scoped-snapshot-resident', snapshot.snapshot.source_refs).conversation_ids,
    [],
  );
});
