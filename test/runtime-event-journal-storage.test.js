import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseEventBus } from '../src/events/house-event-bus.js';

test('runtime event journal migration creates the table and supports ordered replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-runtime-events-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const columns = storage.getDatabase().prepare('PRAGMA table_info(house_runtime_events)').all();
  assert.ok(columns.some(column => column.name === 'cursor'));
  const first = {
    schema_version: 1, event_id: 'event-one', type: 'turn.started',
    turn_id: 'turn-one', resident_id: 'resident-one', data: { prompt: 'hello' },
  };
  const second = { ...first, event_id: 'event-two', type: 'assistant.content.delta', data: { text: 'world' } };
  const cursorOne = storage.appendHouseRuntimeEvent(first);
  const cursorTwo = storage.appendHouseRuntimeEvent(second);
  assert.ok(cursorTwo > cursorOne);
  assert.deepEqual(storage.listHouseRuntimeEventsAfter(cursorOne).map(event => event.event_id), ['event-two']);
  assert.deepEqual(storage.getHouseRuntimeEventBounds(), {
    oldest_cursor: cursorOne, latest_cursor: cursorTwo,
  });
});

test('journal retention preserves the latest terminal event until restart snapshot evaluation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-event-retention-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const residentId = 'retained-snapshot-resident';
  storage.createResident({
    id: residentId,
    name: 'Retention Resident',
    system_prompt: 'Test restart snapshot retention',
    state: {},
  });
  const terminalEvent = {
    schema_version: 1,
    event_id: 'retained-terminal-event',
    type: 'turn.completed',
    turn_id: 'retained-terminal-turn',
    resident_id: residentId,
    occurred_at: new Date().toISOString(),
    source: { kind: 'house', adapter_id: 'retention-test' },
    data: {},
  };
  const db = storage.getDatabase();
  db.prepare(`
    INSERT INTO house_runtime_events
      (cursor,event_id,turn_id,resident_id,event_scope,conversation_id,event_type,payload)
    VALUES (1,?,?,?,?,?,?,?)
  `).run(
    terminalEvent.event_id,
    terminalEvent.turn_id,
    residentId,
    'runtime',
    null,
    terminalEvent.type,
    JSON.stringify(terminalEvent),
  );
  db.prepare(`
    INSERT INTO house_runtime_events
      (cursor,event_id,turn_id,resident_id,event_scope,conversation_id,event_type,payload)
    VALUES (100001,'retention-noise-event','noise-turn','noise-resident','runtime',NULL,'turn.progress',?)
  `).run(JSON.stringify({
    schema_version: 1, event_id: 'retention-noise-event', type: 'turn.progress',
    turn_id: 'noise-turn', resident_id: 'noise-resident', data: {},
  }));

  storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: 'retention-trigger-event',
    type: 'turn.started',
    turn_id: 'retention-trigger-turn',
    resident_id: 'retention-trigger-resident',
    data: {},
  });

  assert.deepEqual(
    storage.listResidentSnapshotEventsNeedingReview().map(event => event.event_id),
    [terminalEvent.event_id],
    'the latest unreviewed terminal event remains available even after rolling retention',
  );

  storage.advanceResidentSnapshotEvaluationCursor(residentId, 1);
  storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: 'retention-second-trigger',
    type: 'turn.started',
    turn_id: 'retention-second-trigger-turn',
    resident_id: 'retention-trigger-resident',
    data: {},
  });
  assert.deepEqual(
    storage.getHouseRuntimeEventsByIds([terminalEvent.event_id], residentId),
    [],
    'the terminal event can be pruned after its snapshot cursor is evaluated',
  );
});

test('legacy partial stream text is migrated into append-only chunks on upgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-stream-chunk-upgrade-'));
  const databasePath = join(dir, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage?.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const residentId = 'legacy-stream-resident';
  storage.createResident({
    id: residentId,
    name: 'Legacy Stream Resident',
    system_prompt: 'Test legacy stream migration',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'legacy-stream-conversation',
    resident_id: residentId,
    summary: null,
  });
  const created = storage.createConversationTurn({
    resident_id: residentId,
    conversation_id: conversation.id,
    idempotency_key: 'legacy-stream-upgrade',
    user_message: { id: 'legacy-stream-user', content: 'Continue a partial response' },
  });
  assert.equal(storage.startConversationTurn(created.turn.id).started, true);
  storage.getDatabase().prepare(`
    UPDATE conversation_turns
    SET stream_content = ?, stream_sequence = 7
    WHERE id = ?
  `).run('Legacy partial response', created.turn.id);

  // Recreate a pre-1.48 database: the old text column contains the checkpoint,
  // the new chunk table/version record do not yet exist.
  storage.getDatabase().exec('DROP TABLE conversation_turn_stream_chunks');
  storage.getDatabase().prepare(
    "DELETE FROM schema_version WHERE version = '1.48.0'",
  ).run();
  await storage.close();

  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const migrated = storage.getConversationTurn(created.turn.id);
  assert.equal(migrated.stream_content, 'Legacy partial response');
  assert.equal(migrated.stream_sequence, 7);
  const chunk = storage.getDatabase().prepare(
    'SELECT sequence, content FROM conversation_turn_stream_chunks WHERE turn_id = ?',
  ).get(created.turn.id);
  assert.deepEqual(chunk, { sequence: 7, content: 'Legacy partial response' });

  storage.failConversationTurn(created.turn.id, 'Restarted during generation');
  assert.equal(
    storage.listConversationPartialTurns(conversation.id)[0].stream_content,
    'Legacy partial response',
    'legacy output remains visible after migration and interruption',
  );
});

test('event batches commit ordered replay records and append-only stream chunks atomically', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-runtime-event-batches-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  const residentId = 'batch-resident';
  storage.createResident({
    id: residentId,
    name: 'Batch Resident',
    system_prompt: 'Test stream persistence',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'batch-conversation',
    resident_id: residentId,
    summary: null,
  });
  const created = storage.createConversationTurn({
    resident_id: residentId,
    conversation_id: conversation.id,
    idempotency_key: 'batch-stream-turn',
    user_message: { id: 'batch-user-message', content: 'Write a streamed answer' },
  });
  assert.equal(storage.startConversationTurn(created.turn.id).started, true);

  const events = [
    {
      schema_version: 1, event_id: 'batch-turn-started', type: 'turn.started',
      turn_id: created.turn.id, resident_id: residentId, sequence: 1, data: {},
    },
    {
      schema_version: 1, event_id: 'batch-delta-one', type: 'assistant.content.delta',
      turn_id: created.turn.id, resident_id: residentId, sequence: 2, data: { text: 'first ' },
    },
    {
      schema_version: 1, event_id: 'batch-delta-two', type: 'assistant.content.delta',
      turn_id: created.turn.id, resident_id: residentId, sequence: 3, data: { text: 'second' },
    },
  ];
  const bus = new HouseEventBus({ storage });
  const delivered = [];
  bus.subscribe(value => delivered.push(value));
  assert.equal(bus.persistsAssistantStreamDeltas, true);
  const persisted = await Promise.all(events.map(item => bus.publish(item)));
  assert.deepEqual(persisted.map(item => item.stream_cursor), [1, 2, 3]);
  assert.deepEqual(delivered.map(item => item.event_id), events.map(item => item.event_id));
  assert.deepEqual(delivered.map(item => item.stream_cursor), [1, 2, 3]);
  assert.deepEqual(
    storage.listHouseRuntimeEventsAfter(0).map(item => item.event_id),
    events.map(item => item.event_id),
  );

  const active = storage.listActiveConversationTurns(conversation.id)[0];
  assert.equal(active.stream_content, 'first second');
  assert.equal(active.stream_sequence, 3);
  assert.equal(storage.getConversationTurn(created.turn.id).stream_content, 'first second');

  const duplicate = storage.appendHouseEventsBatch([events[2]]);
  assert.deepEqual(duplicate, [{ persisted: false, stream_cursor: 3 }],
    'an already-journaled assistant delta is not broadcast a second time');
  assert.equal(storage.listActiveConversationTurns(conversation.id)[0].stream_content, 'first second');

  storage.failConversationTurn(created.turn.id, 'Provider disconnected');
  const partial = storage.listConversationPartialTurns(conversation.id)[0];
  assert.equal(partial.stream_content, 'first second',
    'append-only chunks remain visible after a failed turn for restart recovery');
});

