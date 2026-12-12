import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';

test('work checkpoints persist work-attempt and source-event provenance across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-checkpoint-provenance-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  storage.createResident({
    id: 'checkpoint-resident',
    name: 'Checkpoint Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: 'checkpoint-resident',
    intent: 'Investigate durable attempt recovery',
    work_item_id: 'work-item-1',
    active_attempt_key: 'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    session_id: 'session:one',
    attempt_number: 2,
    source_event_ids: ['event-1', 'event-2'],
    next_action: 'Verify restart behavior',
  });

  assert.equal(checkpoint.work_item_id, 'work-item-1');
  assert.equal(checkpoint.attempt_number, 2);
  assert.equal(checkpoint.checkpoint_version, 1);
  assert.deepEqual(checkpoint.source_event_ids, ['event-1', 'event-2']);
  assert.equal(storage.getWorkCheckpointByAttempt(
    'checkpoint-resident',
    'work-item-1',
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ).id, checkpoint.id);
  assert.equal(storage.getLatestWorkCheckpointForWorkItem(
    'checkpoint-resident', 'work-item-1',
  ).id, checkpoint.id);

  assert.throws(() => storage.createWorkCheckpoint({
    resident_id: 'checkpoint-resident',
    intent: 'Duplicate attempt',
    work_item_id: 'work-item-1',
    active_attempt_key: 'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }));

  storage.updateWorkCheckpoint(checkpoint.id, {
    status: 'interrupted',
    session_id: 'session:two',
    attempt_number: 3,
    source_event_ids: ['event-1', 'event-2', 'event-3'],
  });
  const updated = storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(updated.status, 'interrupted');
  assert.equal(updated.session_id, 'session:two');
  assert.equal(updated.attempt_number, 3);
  assert.deepEqual(updated.source_event_ids, ['event-1', 'event-2', 'event-3']);

  await storage.close();
  storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const reopened = storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(reopened.work_item_id, 'work-item-1');
  assert.equal(reopened.active_attempt_key,
    'lifecycle:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(reopened.status, 'interrupted');
  assert.deepEqual(reopened.source_event_ids, ['event-1', 'event-2', 'event-3']);
});
