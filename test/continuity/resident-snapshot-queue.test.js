import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../../src/storage/index.js';

async function createStorage(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-snapshot-queue-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    if (storage?.db) await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get storage() { return storage; },
    reopen: async () => {
      await storage.close();
      storage = new DatabaseStorage(databasePath);
      await storage.initialize();
      return storage;
    },
  };
}

function addResident(storage, id) {
  storage.createResident({ id, name: id, system_prompt: 'Snapshot queue fixture', state: {} });
}

function addTerminalEvent(storage, residentId, eventId, turnId = eventId) {
  return storage.appendHouseRuntimeEvent({
    schema_version: 1,
    event_id: eventId,
    type: 'turn.completed',
    turn_id: turnId,
    resident_id: residentId,
    data: {},
  });
}

function enqueue(storage, residentId, eventId, cursor, sourceRefs = {}) {
  return storage.queueResidentSnapshotRequest({
    resident_id: residentId,
    trigger_type: 'discovery',
    trigger_event_id: eventId,
    source_event_cursor: cursor,
    source_event_ids: [eventId],
    source_refs: sourceRefs,
    available_at: new Date(Date.now() - 1000).toISOString(),
  });
}

test('snapshot requests coalesce, persist, recover abandoned leases, and discard stale generations', async t => {
  const fixture = await createStorage(t);
  let storage = fixture.storage;
  addResident(storage, 'queue-resident');
  addResident(storage, 'other-resident');
  const firstConversation = storage.createConversation({
    id: 'queue-private-thread-one', resident_id: 'queue-resident',
  });
  const secondConversation = storage.createConversation({
    id: 'queue-private-thread-two', resident_id: 'queue-resident',
  });

  const firstCursor = addTerminalEvent(storage, 'queue-resident', 'queue-event-1');
  const first = enqueue(storage, 'queue-resident', 'queue-event-1', firstCursor, {
    conversation_ids: [firstConversation.id],
  });
  assert.equal(first.queued, true);
  assert.equal(first.reason, 'created');
  const secondCursor = addTerminalEvent(storage, 'queue-resident', 'queue-event-2');
  const second = enqueue(storage, 'queue-resident', 'queue-event-2', secondCursor, {
    conversation_ids: [secondConversation.id],
  });
  assert.equal(second.queued, true);
  assert.equal(second.reason, 'coalesced');
  assert.equal(second.request.id, first.request.id);
  assert.equal(second.request.generation, 2);
  assert.equal(second.request.source_event_cursor, secondCursor);
  assert.deepEqual(second.request.source_event_ids, ['queue-event-1', 'queue-event-2']);
  assert.deepEqual(second.request.source_refs.conversation_ids, [
    firstConversation.id, secondConversation.id,
  ], 'coalesced history retains provenance from both events');
  assert.deepEqual(second.request.trigger_source_refs.conversation_ids, [
    secondConversation.id,
  ], 'the active generation scope belongs only to the latest trigger');

  const otherCursor = addTerminalEvent(storage, 'other-resident', 'foreign-event');
  assert.throws(
    () => enqueue(storage, 'queue-resident', 'foreign-event', otherCursor),
    /resident-owned runtime event/,
  );

  const claimed = storage.claimNextResidentSnapshotRequest(new Date().toISOString());
  assert.ok(claimed);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.attempt_count, 1);

  storage = await fixture.reopen();
  assert.equal(storage.getResidentSnapshotRequest(first.request.id).status, 'running');
  assert.equal(storage.recoverRunningResidentSnapshotRequests(new Date().toISOString()), 1);
  const recovered = storage.getResidentSnapshotRequest(first.request.id);
  assert.equal(recovered.status, 'pending');
  assert.equal(recovered.lease_token, null);

  const secondClaim = storage.claimNextResidentSnapshotRequest(new Date().toISOString());
  assert.ok(secondClaim);
  const thirdCursor = addTerminalEvent(storage, 'queue-resident', 'queue-event-3');
  const coalescedDuringGeneration = enqueue(storage, 'queue-resident', 'queue-event-3', thirdCursor);
  assert.equal(coalescedDuringGeneration.request.generation, secondClaim.generation + 1);
  assert.equal(storage.settleResidentSnapshotRequest({
    request_id: secondClaim.id,
    lease_token: secondClaim.lease_token,
    generation: secondClaim.generation,
    outcome: 'completed',
    snapshot_id: 'stale-snapshot-id',
  }), true);
  const pending = storage.getResidentSnapshotRequest(secondClaim.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.generation, secondClaim.generation + 1);
  assert.equal(pending.attempt_count, 0);
  assert.equal(pending.source_event_cursor, thirdCursor);
});

test('startup reconciliation returns only the latest unevaluated terminal event per resident', async t => {
  const { storage } = await createStorage(t);
  addResident(storage, 'new-resident-after-migration');
  addTerminalEvent(storage, 'new-resident-after-migration', 'old-terminal-event');
  const latestCursor = addTerminalEvent(storage, 'new-resident-after-migration', 'latest-terminal-event');
  const events = storage.listResidentSnapshotEventsNeedingReview(100);
  assert.equal(events.length, 1, 'one latest event should be returned for a resident lacking an initialized cursor');
  assert.equal(events[0].event_id, 'latest-terminal-event');
  assert.equal(events[0].stream_cursor, latestCursor);
  storage.advanceResidentSnapshotEvaluationCursor('new-resident-after-migration', latestCursor);
  assert.deepEqual(storage.listResidentSnapshotEventsNeedingReview(100), []);
});
