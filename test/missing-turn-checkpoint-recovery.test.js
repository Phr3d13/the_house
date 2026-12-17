import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

async function setup(t, suffix) {
  const directory = await mkdtemp(join(tmpdir(), 'house-orphan-checkpoint-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const resident = storage.createResident({
    id: `orphan-checkpoint-${suffix}`,
    name: 'Orphan Checkpoint Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const workStack = new ResidentWorkStack({ storage });
  const queued = await workStack.enqueue(resident.id, {
    id: `orphan-work-item-${suffix}`,
    type: 'intention',
    source_id: `orphan-work-source-${suffix}`,
    payload: {
      title: 'A bounded task whose first attempt never created a House turn',
      next_action: 'Continue with a fresh bounded attempt.',
    },
  });
  const claimed = await workStack.claimNext(resident.id);
  assert.equal(claimed.id, queued.item.id);
  const settled = await workStack.settle(
    resident.id,
    claimed.id,
    claimed.lease_id,
    'failed',
    { error: 'Simulated worker failure before House turn creation' },
  );
  assert.equal(settled.success, true);
  await workStack.setOwnerPaused(resident.id, true, 'owner_recovery_test');
  const checkpoint = storage.createWorkCheckpoint({
    id: `orphan-checkpoint-record-${suffix}`,
    resident_id: resident.id,
    intent: 'Checkpoint whose exact work attempt never created a House turn',
    next_action: 'Continue with a fresh bounded attempt.',
    status: 'interrupted',
    work_item_id: claimed.id,
    associated_attempt_key: claimed.active_attempt_key,
    active_attempt_key: claimed.active_attempt_key,
    origin: 'house_work_stack',
    created_by: 'house',
  });
  return { storage, resident, workStack, checkpoint, api: new HouseAPI(storage, { workStack }) };
}

test('owner can continue a checkpoint when its exact attempt proves no House turn was ever created', async t => {
  const harness = await setup(t, 'continue');
  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.success, true);
  assert.equal(listed.data.items.length, 1);
  const record = listed.data.items[0];
  assert.equal(record.source_turn_missing_proven_not_executed, true);
  assert.equal(record.safe_to_continue, true);
  assert.ok(!record.blockers.includes('The originating House turn is missing and its exact attempt could not be proven never-created.'));

  // The normal owner UI path no longer requires a free-text justification.
  const continued = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    harness.checkpoint.id,
    {},
  );
  assert.equal(continued.success, true);
  assert.equal(continued.data.source_turn_missing_proven_not_executed, true);
  assert.equal(continued.data.previous_turn_id, null);
  assert.equal(continued.data.work_item.payload.recovery_from_turn_id, null);
  assert.equal(
    continued.data.work_item.payload.recovery_owner_note,
    'Owner continued this checkpoint from the recovery panel.',
  );
  assert.equal(continued.data.original_turn_replayed, false);
  assert.equal(continued.data.owner_paused, true);
  assert.equal(harness.workStack.list(harness.resident.id).owner_paused, true);
});

test('owner can close a checkpoint with no originating turn when the exact attempt is proven not executed', async t => {
  const harness = await setup(t, 'archive');
  const closed = await harness.api.archiveResidentWorkCheckpoint(
    harness.resident.id,
    harness.checkpoint.id,
    {},
  );
  assert.equal(closed.success, true);
  assert.equal(closed.data.archived_count, 1);
  assert.equal(closed.data.original_turn_replayed, false);
  const updated = harness.storage.getWorkCheckpoint(harness.checkpoint.id);
  assert.equal(updated.status, 'abandoned');
  assert.ok(updated.completed_steps.some(line => line.includes('Owner closed this interrupted checkpoint')));
});

test('a missing source turn is not treated as proof when the exact attempt lookup is unavailable', async t => {
  const harness = await setup(t, 'unknown');
  // The adapter has no exact idempotency lookup. A missing turn is
  // therefore unknown, not proof that the attempt never started.
  harness.storage.getConversationTurnByIdempotencyKey = undefined;
  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.success, true);
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].source_turn_missing_proven_not_executed, false);
  assert.equal(listed.data.items[0].safe_to_continue, false);
  assert.equal(listed.data.items[0].safe_to_archive, false);
});


test('a throwing exact attempt lookup remains unknown and does not break recovery listing', async t => {
  const harness = await setup(t, 'lookup-error');
  harness.storage.getConversationTurnByIdempotencyKey = () => {
    throw new Error('Simulated exact lookup outage');
  };
  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.success, true);
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].source_turn_missing_proven_not_executed, false);
  assert.equal(listed.data.items[0].safe_to_continue, false);
  assert.equal(listed.data.items[0].safe_to_archive, false);
});

