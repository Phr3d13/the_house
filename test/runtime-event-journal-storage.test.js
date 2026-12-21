import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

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
  assert.equal(storage.appendHouseRuntimeEvent(first), cursorOne,
    'an exact event retry returns its original cursor without creating a duplicate');
  assert.throws(() => storage.appendHouseRuntimeEvent({
    ...first, data: { prompt: 'different payload' },
  }), /Conflicting House event identity/);
  const cursorTwo = storage.appendHouseRuntimeEvent(second);
  assert.ok(cursorTwo > cursorOne);
  assert.deepEqual(storage.listHouseRuntimeEventsAfter(cursorOne).map(event => event.event_id), ['event-two']);
  assert.deepEqual(storage.getHouseRuntimeEventBounds(), {
    oldest_cursor: cursorOne, latest_cursor: cursorTwo,
  });
});
