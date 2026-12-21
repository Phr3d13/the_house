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
  assert.deepEqual(duplicate, [{ persisted: true, stream_cursor: 3 }]);
  assert.equal(storage.listActiveConversationTurns(conversation.id)[0].stream_content, 'first second');

  storage.failConversationTurn(created.turn.id, 'Provider disconnected');
  const partial = storage.listConversationPartialTurns(conversation.id)[0];
  assert.equal(partial.stream_content, 'first second',
    'append-only chunks remain visible after a failed turn for restart recovery');
});

