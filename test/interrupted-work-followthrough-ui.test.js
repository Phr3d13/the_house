import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isCheckpointAwaitingOwnerFollowThrough } from '../src/tool/interrupted-work-recovery.js';

const storageFor = turns => ({
  getConversationTurn: id => turns[id] || null,
});

const checkpoint = {
  id: 'checkpoint-1',
  work_item_id: 'work-1',
  associated_attempt_key: 'attempt-1',
};
const sourceWorkItem = {
  id: 'work-1',
  status: 'failed',
  active_attempt_key: 'attempt-1',
  last_attempt_key: 'attempt-1',
};

function ownerMessage(status = 'pending') {
  return {
    id: 'owner-message:turn-1',
    type: 'owner_message',
    status,
    source_id: 'turn-1',
    payload: {
      turn_id: 'turn-1',
      interrupted_work_item_id: 'work-1',
      interrupted_work_attempt_key: 'attempt-1',
    },
  };
}

function continuation(status = 'pending') {
  return {
    id: 'continuation:owner-turn:turn-1',
    type: 'continuation',
    status,
    payload: {
      reason: 'owner_turn_completed',
      turn_id: 'turn-1',
      interrupted_work_item_id: 'work-1',
      interrupted_work_attempt_key: 'attempt-1',
    },
  };
}

test('interrupted checkpoint is deferred while its matching owner message is in flight', () => {
  const lifecycle = { items: [sourceWorkItem, ownerMessage('claimed')] };
  const storage = storageFor({ 'turn-1': { id: 'turn-1', status: 'running' } });
  assert.equal(isCheckpointAwaitingOwnerFollowThrough(storage, lifecycle, checkpoint), true);
});

test('interrupted checkpoint stays deferred through the matching post-message continuation', () => {
  const lifecycle = { items: [sourceWorkItem, continuation('claimed')] };
  const storage = storageFor({ 'turn-1': { id: 'turn-1', status: 'completed' } });
  assert.equal(isCheckpointAwaitingOwnerFollowThrough(storage, lifecycle, checkpoint), true);
});

test('unrelated work, attempts, and failed owner turns do not suppress recovery', () => {
  const unrelated = ownerMessage('pending');
  unrelated.payload.interrupted_work_item_id = 'different-work';
  const mismatchedAttempt = ownerMessage('pending');
  mismatchedAttempt.payload.interrupted_work_attempt_key = 'attempt-2';
  const failedTurnItem = ownerMessage('pending');
  const lifecycle = { items: [sourceWorkItem, unrelated, mismatchedAttempt, failedTurnItem] };
  const storage = storageFor({ 'turn-1': { id: 'turn-1', status: 'failed' } });

  assert.equal(isCheckpointAwaitingOwnerFollowThrough(storage, lifecycle, checkpoint), false);
});

test('completed owner events, unrelated continuations, and missing turn records do not defer', () => {
  const completedOwnerEvent = ownerMessage('completed');
  const unrelatedContinuation = continuation('pending');
  unrelatedContinuation.payload.reason = 'other_continuation';
  const missingTurnContinuation = continuation('pending');
  missingTurnContinuation.payload.turn_id = 'missing-turn';
  const lifecycle = {
    items: [sourceWorkItem, completedOwnerEvent, unrelatedContinuation, missingTurnContinuation],
  };
  const storage = storageFor({
    'turn-1': { id: 'turn-1', status: 'completed' },
  });
  assert.equal(isCheckpointAwaitingOwnerFollowThrough(storage, lifecycle, checkpoint), false);
});

test('API deferral is attempt-specific and unresolved outcomes remain visible', async () => {
  const api = await readFile(new URL('../src/api/v1.js', import.meta.url), 'utf8');
  const listStart = api.indexOf('  listResidentWorkRecovery(residentId, query = {})');
  const listEnd = api.indexOf('\n  listResidentWorkRuns(', listStart);
  const method = api.slice(listStart, listEnd);

  assert.match(method, /hasUnresolvedSideEffectOutcomes/);
  assert.match(method, /providerOutcomes\.length > 0 \|\| capabilityOutcomes\.length > 0/);
  assert.match(method, /isCheckpointAwaitingOwnerFollowThrough\(this\.storage, lifecycle, checkpoint\)/);
  assert.match(method, /defer_display_until_owner_work_settles/);
  assert.match(api, /interruptedWorkItem\?\.payload\?\.interrupted_work_item_id/);
  assert.match(api, /interrupted_work_item_id: interruptedWorkItemId/);
  assert.match(api, /interrupted_work_attempt_key: ownerWorkItem\.payload\?\.interrupted_work_attempt_key \|\| null/);
});

test('server recovery UI omits only deferred checkpoint rows and retains full outcome grouping', async () => {
  const ui = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
  const start = ui.indexOf('function appendResidentWorkRecoveryControls(');
  const end = ui.indexOf('\nfunction appendLegacyProviderBatchReview(', start);
  const method = ui.slice(start, end);

  assert.match(method, /const allRecords = recovery\?\.items \|\| \[\]/);
  assert.match(method, /allRecords\.filter\(record => record\.defer_display_until_owner_work_settles !== true\)/);
  assert.match(method, /getStandaloneProviderOutcomes\(allRecords, providerOutcomes\)/);
  assert.match(method, /getStandaloneCapabilityOutcomes\(allRecords, capabilityOutcomes\)/);
});
