import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recoverClaimedWorkItemAttempt,
  RECOVERY_ATTEMPT_CLASSIFICATIONS as CLASS,
} from '../src/tool/recovery-coordinator.js';

function makeItem(overrides = {}) {
  return {
    id: 'work-item-1',
    type: 'continuation',
    status: 'claimed',
    lease_id: 'lease-1',
    active_attempt_key: 'attempt-key-1',
    payload: { conversation_id: 'conversation-1' },
    ...overrides,
  };
}

function makeTurn(overrides = {}) {
  return {
    id: 'turn-1',
    resident_id: 'resident-1',
    conversation_id: 'conversation-1',
    idempotency_key: 'attempt-key-1',
    status: 'completed',
    dispatch_state: 'settled',
    error: null,
    ...overrides,
  };
}

function makeStorage({ turn = makeTurn(), calls = [], providerAttempts = [] } = {}) {
  return {
    getConversationTurnByIdempotencyKey: () => turn,
    listConversationTurnToolCalls: () => calls,
    listConversationTurnToolCallReviews: () => [],
    listProviderAttempts: () => providerAttempts,
    listProviderRecoveryReviews: () => [],
  };
}

test('shared settlement requeues only when the exact attempt lookup proves no House turn exists', async () => {
  const calls = [];
  const workStack = {
    async settle(...args) {
      calls.push(['settle', ...args]);
      return { success: true, item: { id: args[1], status: 'pending' } };
    },
    async settlePending(...args) {
      calls.push(['settlePending', ...args]);
      return { success: true };
    },
  };
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({ turn: null }),
    workStack,
    residentId: 'resident-1',
    item: makeItem(),
    expectedConversationId: 'conversation-1',
    workRunId: 'run-1',
  });

  assert.equal(result.action, 'requeued');
  assert.equal(result.classification, CLASS.NOT_EXECUTED);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'settle');
  assert.deepEqual(calls[0].slice(1, 5), [
    'resident-1', 'work-item-1', 'lease-1', 'pending',
  ]);
  assert.equal(calls[0][5].reason, 'worker_lease_expired_before_turn_creation');
  assert.equal(calls[0][5].work_run_id, 'run-1');
});

test('shared settlement completes a matching terminal turn and preserves attempt provenance', async () => {
  let captured = null;
  const workStack = {
    async settlePending(...args) {
      captured = args;
      return { success: true, item: { id: args[1], status: args[2] } };
    },
  };
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage(),
    workStack,
    residentId: 'resident-1',
    item: makeItem(),
    expectedConversationId: 'conversation-1',
    workRunId: 'run-1',
  });

  assert.equal(result.action, 'settled');
  assert.equal(result.classification, CLASS.COMPLETED);
  assert.equal(result.outcome, 'completed');
  assert.equal(captured[0], 'resident-1');
  assert.equal(captured[1], 'work-item-1');
  assert.equal(captured[2], 'completed');
  assert.equal(captured[3].turn_id, 'turn-1');
  assert.equal(captured[3].status, 'completed');
  assert.equal(captured[3].recovered_after_restart, true);
  assert.equal(captured[3].work_run_id, 'run-1');
});

test('shared settlement quarantines an uncertain capability side effect before further inference', async () => {
  let captured = null;
  const workStack = {
    async settlePending(...args) {
      captured = args;
      return { success: true };
    },
  };
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({
      turn: makeTurn({ status: 'interrupted' }),
      calls: [{
        call_id: 'mutating-call',
        capability: 'house_create_goal',
        status: 'uncertain',
      }],
    }),
    workStack,
    residentId: 'resident-1',
    item: makeItem(),
  });

  assert.equal(result.action, 'blocked');
  assert.equal(result.classification, CLASS.UNKNOWN);
  assert.equal(result.reason, 'capability_outcome_uncertain');
  assert.equal(result.recovery_kind, 'outcome_uncertain');
  assert.match(result.message, /capability side effect/);
  assert.equal(captured[2], 'failed');
  assert.equal(captured[3].turn_id, 'turn-1');
});

test('shared settlement quarantines an unresolved provider attempt', async () => {
  let captured = null;
  const workStack = {
    async settlePending(...args) {
      captured = args;
      return { success: true };
    },
  };
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({
      turn: makeTurn({ status: 'completed' }),
      providerAttempts: [{
        request_id: 'provider-request-1',
        status: 'running',
      }],
    }),
    workStack,
    residentId: 'resident-1',
    item: makeItem(),
  });

  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'provider_outcome_uncertain');
  assert.equal(result.recovery_kind, 'outcome_uncertain');
  assert.match(result.message, /provider outcome/);
  assert.equal(captured[2], 'failed');
});

test('shared settlement does not mutate a claim when attempt identity does not match', async () => {
  let settleCalls = 0;
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({
      turn: makeTurn({ resident_id: 'another-resident' }),
    }),
    workStack: {
      async settle() { settleCalls += 1; return { success: true }; },
      async settlePending() { settleCalls += 1; return { success: true }; },
    },
    residentId: 'resident-1',
    item: makeItem(),
  });

  assert.equal(result.action, 'blocked');
  assert.equal(result.classification, CLASS.UNKNOWN);
  assert.match(result.message, /outside its exact resident/);
  assert.equal(settleCalls, 0);
});

test('shared settlement preserves a claim while its exact worker is still active', async () => {
  let settleCalls = 0;
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({ turn: makeTurn({ status: 'running' }) }),
    workStack: {
      async settle() { settleCalls += 1; return { success: true }; },
      async settlePending() { settleCalls += 1; return { success: true }; },
    },
    residentId: 'resident-1',
    item: makeItem(),
    turnCoordinator: { getResidentStats: () => ({ active: 1, queued: 0 }) },
  });

  assert.equal(result.action, 'active');
  assert.equal(result.turn.id, 'turn-1');
  assert.equal(settleCalls, 0);
});

test('shared settlement blocks an orphaned running turn when no worker can be found', async () => {
  let settleCalls = 0;
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage({ turn: makeTurn({ status: 'running' }) }),
    workStack: {
      async settlePending() { settleCalls += 1; return { success: true }; },
    },
    residentId: 'resident-1',
    item: makeItem(),
    turnCoordinator: { getResidentStats: () => ({ active: 0, queued: 0 }) },
  });

  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'provider_outcome_uncertain');
  assert.equal(settleCalls, 0);
});

test('shared settlement blocks when idempotent settlement cannot be confirmed', async () => {
  const result = await recoverClaimedWorkItemAttempt({
    storage: makeStorage(),
    workStack: {
      async settlePending() {
        return { success: false, code: 'WORK_ITEM_NOT_SETTLEABLE' };
      },
    },
    residentId: 'resident-1',
    item: makeItem(),
  });

  assert.equal(result.action, 'blocked');
  assert.equal(result.reason, 'provider_outcome_uncertain');
  assert.match(result.message, /could not be reconciled/);
});
