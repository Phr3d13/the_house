import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasExplicitProviderOutcomeUncertainty,
  isLegacyProviderOutcomeUncertain,
} from '../src/inference/provider-outcome-classification.js';
import {
  classifyCapabilityRecoveryAttempt,
  classifyLegacyProviderRecoveryAttempt,
  classifyProviderRecoveryAttempt,
  classifyWorkAttemptTurnLookup,
  inspectTurnRecoveryAttempts,
  RECOVERY_ATTEMPT_CLASSIFICATIONS as CLASS,
  requiresCapabilityRecoveryReview,
} from '../src/tool/recovery-coordinator.js';

test('capability attempts distinguish execution, completion, repeatable reads, and unknown mutations', () => {
  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_create_goal',
    status: 'requested',
  }), CLASS.NOT_EXECUTED);

  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_create_goal',
    status: 'failed',
    result: { not_executed: true },
  }), CLASS.NOT_EXECUTED);

  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_create_goal',
    status: 'succeeded',
    result: { goal_id: 'goal-1' },
  }), CLASS.COMPLETED);

  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_list_goals',
    status: 'failed',
    error: 'Temporary read failure',
  }), CLASS.SAFE_TO_REPEAT);

  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_manage_intention',
    arguments: JSON.stringify({ action: 'list' }),
    status: 'uncertain',
  }), CLASS.SAFE_TO_REPEAT);

  assert.equal(classifyCapabilityRecoveryAttempt({
    capability: 'house_create_goal',
    status: 'failed',
    // Untrusted result hints must not substitute for owner evidence or a
    // registered read-after-write / compensation contract.
    result: {
      safe_to_repeat: true,
      verified: true,
      compensatable: true,
    },
  }), CLASS.UNKNOWN);
});

test('exact owner evidence resolves only the matching capability attempt', () => {
  const call = {
    capability: 'house_create_goal',
    status: 'uncertain',
    call_id: 'create-goal-1',
  };
  assert.equal(classifyCapabilityRecoveryAttempt(call, {
    decision: 'confirmed_applied',
  }), CLASS.COMPLETED);
  assert.equal(classifyCapabilityRecoveryAttempt(call, {
    decision: 'confirmed_not_applied',
  }), CLASS.NOT_EXECUTED);
  assert.equal(classifyCapabilityRecoveryAttempt(call, {
    decision: 'deferred',
  }), CLASS.UNKNOWN);
});

test('capability review is restricted to terminal turns and unresolved mutating execution', () => {
  const call = { capability: 'house_create_goal', status: 'failed' };
  assert.equal(requiresCapabilityRecoveryReview(call, 'running'), false);
  assert.equal(requiresCapabilityRecoveryReview({
    capability: 'house_list_goals', status: 'failed',
  }, 'interrupted'), false);
  assert.equal(requiresCapabilityRecoveryReview(call, 'interrupted'), true);
  assert.equal(requiresCapabilityRecoveryReview({
    capability: 'house_create_goal', status: 'future_unknown_state',
  }, 'interrupted'), true);
  assert.equal(requiresCapabilityRecoveryReview(call, 'interrupted', {
    decision: 'confirmed_not_applied',
  }), false);
});

test('provider attempt classification distinguishes terminal, idle, and uncertain outcomes', () => {
  assert.equal(classifyProviderRecoveryAttempt({ status: 'not_dispatched' }), CLASS.NOT_EXECUTED);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'completed' }), CLASS.COMPLETED);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'failed' }), CLASS.SAFE_TO_REPEAT);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'cancelled' }), CLASS.SAFE_TO_REPEAT);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'dispatching' }), CLASS.UNKNOWN);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'running' }), CLASS.UNKNOWN);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'uncertain' }), CLASS.UNKNOWN);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'future_unknown_state' }), CLASS.UNKNOWN);
  assert.equal(classifyProviderRecoveryAttempt({ status: 'uncertain' }, {
    decision: 'confirmed_provider_idle',
  }), CLASS.SAFE_TO_REPEAT);
});

test('legacy provider classification requires explicit idle evidence when dispatch is uncertain', () => {
  const turn = {
    status: 'interrupted',
    dispatch_state: 'unknown',
    error: 'House restarted during inference',
  };
  assert.equal(hasExplicitProviderOutcomeUncertainty({
    status: 'running',
    dispatch_state: 'unknown',
    error: 'backend cancellation could not be confirmed',
  }), true);
  assert.equal(hasExplicitProviderOutcomeUncertainty({
    status: 'running',
    dispatch_state: 'unknown',
    error: null,
  }), false);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'completed',
    dispatch_state: 'unknown',
    error: null,
  }), false);
  assert.equal(isLegacyProviderOutcomeUncertain({
    status: 'failed',
    dispatch_state: 'unknown',
    error: 'A non-provider House failure',
  }), false);

  assert.equal(classifyLegacyProviderRecoveryAttempt(turn), CLASS.UNKNOWN);
  assert.equal(classifyLegacyProviderRecoveryAttempt(turn, {
    decision: 'confirmed_provider_idle',
  }), CLASS.SAFE_TO_REPEAT);
  assert.equal(classifyLegacyProviderRecoveryAttempt({
    status: 'completed',
    dispatch_state: 'unknown',
  }), null);
});

test('a missing House turn proves not-executed only after a successful exact-key lookup', () => {
  assert.equal(classifyWorkAttemptTurnLookup({
    attemptKey: 'attempt-1',
    lookupAvailable: true,
    turn: null,
  }), CLASS.NOT_EXECUTED);

  assert.equal(classifyWorkAttemptTurnLookup({
    attemptKey: 'attempt-1',
    lookupAvailable: false,
    turn: null,
  }), CLASS.UNKNOWN);

  assert.equal(classifyWorkAttemptTurnLookup({
    attemptKey: '',
    lookupAvailable: true,
    turn: null,
  }), CLASS.UNKNOWN);

  assert.equal(classifyWorkAttemptTurnLookup({
    attemptKey: 'attempt-1',
    lookupAvailable: true,
    turn: { id: 'turn-1' },
  }), CLASS.UNKNOWN);
});

test('shared turn inspection uses the same unresolved provider and capability evidence', () => {
  const turn = {
    id: 'turn-1',
    status: 'interrupted',
    dispatch_state: 'in_flight',
    error: 'Provider interruption',
  };
  const storage = {
    listConversationTurnToolCalls: () => [
      { call_id: 'uncertain-mutation', capability: 'house_create_goal', status: 'uncertain' },
      { call_id: 'failed-read', capability: 'house_list_goals', status: 'failed' },
      { call_id: 'not-run', capability: 'house_create_task', status: 'requested' },
    ],
    listConversationTurnToolCallReviews: (_turnId, callId) =>
      ['uncertain-mutation', 'failed-read'].includes(callId)
        ? [] : [{ decision: 'confirmed_not_applied' }],
    listProviderAttempts: () => [
      { request_id: 'request-1', status: 'running' },
    ],
    listProviderRecoveryReviews: () => [],
  };

  const inspected = inspectTurnRecoveryAttempts(storage, turn);
  assert.deepEqual(inspected.unresolvedToolCalls.map(entry => entry.call.call_id), [
    'uncertain-mutation',
  ]);
  assert.deepEqual(inspected.unresolvedProviderAttempts.map(entry => entry.attempt.request_id), [
    'request-1',
  ]);
  assert.equal(inspected.providerUncertain, true);
  assert.equal(inspected.capabilityAttempts[1].classification, CLASS.SAFE_TO_REPEAT);
  assert.equal(inspected.capabilityAttempts[2].classification, CLASS.NOT_EXECUTED);
});

test('owner review removes the exact item from shared unresolved evidence', () => {
  const turn = { id: 'turn-2', status: 'failed', dispatch_state: 'settled' };
  const storage = {
    listConversationTurnToolCalls: () => [
      { call_id: 'mutation-1', capability: 'house_create_goal', status: 'failed' },
    ],
    listConversationTurnToolCallReviews: () => [{ decision: 'confirmed_applied' }],
    listProviderAttempts: () => [],
    listProviderRecoveryReviews: () => [],
  };
  const inspected = inspectTurnRecoveryAttempts(storage, turn);
  assert.equal(inspected.unresolvedToolCalls.length, 0);
  assert.equal(inspected.providerUncertain, false);
});
