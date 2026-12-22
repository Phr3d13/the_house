import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import {
  listResidentInterruptedWorkCheckpoints,
  reconcileOrphanedAutoResumeCheckpoints,
} from '../src/tool/interrupted-work-recovery.js';

async function createHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-work-recovery-'));
  const storage = new DatabaseStorage(join(directory, 'house.db'));
  await storage.initialize();
  const resident = storage.createResident({
    id: 'recovery-resident',
    name: 'Recovery Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'recovery-conversation',
    resident_id: resident.id,
  });
  const api = new HouseAPI(storage);
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { storage, resident, conversation, api, workStack: api.workStack };
}

async function createInterruptedWork(harness, {
  withUncertainCall = false,
  withFailedCall = false,
  suffix = '',
  providerOutcomeUncertain = false,
  legacyUntrackedProviderOutcome = false,
} = {}) {
  const { storage, resident, conversation, workStack } = harness;
  const turnMessageId = suffix ? `interrupted-work-turn-${suffix}` : 'interrupted-work-turn';
  const workItemId = suffix ? `original-work-item-${suffix}` : 'original-work-item';

  const queued = await workStack.enqueue(resident.id, {
    id: workItemId,
    type: 'intention',
    source_id: `original-work-source${suffix ? `-${suffix}` : ''}`,
    payload: {
      title: 'Investigate the durable work item',
      next_action: 'Verify whether the goal exists, then continue from the findings.',
      conversation_id: conversation.id,
    },
  });
  const claimed = await workStack.claimNext(resident.id);
  assert.equal(claimed.id, queued.item.id);

  // In production, the scheduler passes this exact active attempt key to the
  // turn coordinator as its idempotency key. Keep the integration fixture
  // faithful so checkpoint-to-turn attribution is exercised realistically.
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: turnMessageId, content: 'Investigate a durable work item' },
  });
  storage.startConversationTurn(turn.turn.id);

  if (withFailedCall) {
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'failed-call',
      capability: 'house_create_goal',
      arguments: { title: 'A goal whose creation failed' },
      status: 'requested',
    });
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'failed-call',
      capability: 'house_create_goal',
      status: 'executing',
    });
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'failed-call',
      capability: 'house_create_goal',
      status: 'failed',
      error: 'Simulated terminal capability failure',
    });
  }
  if (providerOutcomeUncertain && !legacyUntrackedProviderOutcome) {
    const requestId = `provider-attempt-${suffix || 'original'}`;
    storage.beginProviderAttempt({
      request_id: requestId,
      turn_id: turn.turn.id,
      resident_id: resident.id,
      provider_id: 'ollama',
      model_id: 'qwen3:4b-instruct',
    });
    storage.markProviderAttemptRunning(requestId);
  }
  if (withUncertainCall) {
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'uncertain-call',
      capability: 'house_create_goal',
      arguments: { title: 'Possibly created goal' },
      status: 'requested',
    });
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'uncertain-call',
      capability: 'house_create_goal',
      status: 'executing',
    });
    storage.recordConversationTurnToolCall({
      turn_id: turn.turn.id,
      call_id: 'uncertain-call',
      capability: 'house_create_goal',
      status: 'uncertain',
      error: 'Simulated interruption after execution began',
    });
  }
  if (providerOutcomeUncertain || legacyUntrackedProviderOutcome) {
    storage.interruptConversationTurnForRecovery(
      turn.turn.id,
      'Inference was interrupted, but backend cancellation could not be confirmed.',
    );
    if (legacyUntrackedProviderOutcome) {
      // Reproduce migrated pre-journal records. Fresh-schema turns default to
      // not_dispatched; historical uncertain turns were migrated as unknown.
      storage.db.prepare(
        "UPDATE conversation_turns SET dispatch_state = 'unknown' WHERE id = :id",
      ).run({ ':id': turn.turn.id });
    }
  } else {
    storage.failConversationTurn(turn.turn.id, 'Simulated interrupted work');
  }

  const settled = await workStack.settle(resident.id, claimed.id, claimed.lease_id, 'failed', {
    turn_id: turn.turn.id,
    error: 'Simulated interrupted work',
  });
  assert.equal(settled.success, true);
  const checkpoint = storage.getLatestWorkCheckpointForWorkItem(resident.id, claimed.id);
  assert.ok(checkpoint);
  assert.equal(checkpoint.status, 'interrupted');
  assert.equal(
    checkpoint.source_turn_id,
    turn.turn.id,
    'settling a lifecycle item must persist its exact originating turn on the checkpoint',
  );
  assert.equal(checkpoint.associated_attempt_key, claimed.active_attempt_key);
  return { turn: turn.turn, item: settled.item, checkpoint };
}

test('uncertain runtime outcomes terminalize the House turn and reconcile its journal/checkpoint atomically', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'uncertain-provider-turn',
    user_message: { id: 'uncertain-provider-turn', content: 'Run a bounded operation.' },
  });
  storage.startConversationTurn(created.turn.id);

  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'awaiting-approval',
    capability: 'house_create_goal', arguments: { title: 'Not dispatched' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'awaiting-approval',
    capability: 'house_create_goal', status: 'awaiting_approval',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'executing-call',
    capability: 'house_create_goal', arguments: { title: 'Possibly applied' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'executing-call',
    capability: 'house_create_goal', status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'succeeded-call',
    capability: 'house_update_checkpoint', arguments: { checkpoint_id: 'known-checkpoint' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'succeeded-call',
    capability: 'house_update_checkpoint', status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: created.turn.id, call_id: 'succeeded-call',
    capability: 'house_update_checkpoint', status: 'succeeded', result: { success: true },
  });

  const checkpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Verify the interrupted operation safely.',
    next_action: 'Check whether the goal exists before proceeding.',
    status: 'active',
    source_turn_id: created.turn.id,
  });

  const interrupted = storage.markConversationTurnUncertain(
    created.turn.id,
    'Inference was interrupted, but backend cancellation could not be confirmed',
  );
  assert.equal(interrupted.status, 'running');
  assert.equal(interrupted.finished_at, null);
  assert.match(interrupted.error, /backend cancellation could not be confirmed/);

  assert.equal(storage.getConversationTurnToolCall(created.turn.id, 'awaiting-approval').status, 'not_executed');
  assert.equal(storage.getConversationTurnToolCall(created.turn.id, 'awaiting-approval').awaiting_approval, 0);
  assert.equal(storage.getConversationTurnToolCall(created.turn.id, 'executing-call').status, 'uncertain');
  assert.equal(storage.getConversationTurnToolCall(created.turn.id, 'succeeded-call').status, 'succeeded');
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted');
  const safetyHold = storage.getResidentAutonomySettings(resident.id);
  assert.equal(safetyHold.lifecycle.mode, 'asleep');
  assert.equal(safetyHold.lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(safetyHold.last_status, 'blocked_uncertain');
  assert.equal(safetyHold.next_wake_at, null);

  const repeated = storage.markConversationTurnUncertain(created.turn.id, 'A later duplicate must not replace the original outcome.');
  assert.equal(repeated.status, 'running');
  assert.match(repeated.error, /backend cancellation could not be confirmed/);
  assert.doesNotMatch(repeated.error, /A later duplicate/);
});

test('durable provider attempts can be reconciled by a paused owner without rewriting provider facts', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-recovery-turn',
    user_message: { id: 'provider-recovery-turn', content: 'Run provider request' },
  });
  storage.startConversationTurn(created.turn.id);
  const timestamp = new Date().toISOString();
  const attempt = storage.beginProviderAttempt({
    request_id: 'provider-recovery-request',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  assert.equal(attempt.status, 'dispatching');
  assert.equal(storage.getConversationTurn(created.turn.id).dispatch_state, 'dispatching');
  storage.markProviderAttemptRunning(attempt.request_id);

  await workStack.setOwnerPaused(resident.id, true, 'owner_review');
  storage.recoverInterruptedConversationTurns();
  assert.equal(storage.getConversationTurn(created.turn.id).status, 'interrupted');
  assert.equal(storage.getProviderAttempt(attempt.request_id).status, 'uncertain');
  assert.equal(workStack.list(resident.id).reason, 'provider_outcome_uncertain');

  const recovery = await api.getResidentRuntimeRecovery(resident.id);
  assert.equal(recovery.data.available, true);
  assert.equal(recovery.data.provider_outcomes.length, 1);
  assert.equal(recovery.data.provider_outcomes[0].can_reconcile, true);

  const rejected = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    decision: 'confirmed_provider_idle',
    evidence_note: 'Provider appeared idle.',
  });
  assert.equal(rejected.success, false);
  assert.equal(rejected.code, 'PROVIDER_IDLE_CONFIRMATION_REQUIRED');

  const accepted = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I verified that the local provider was no longer processing this request.',
  });
  assert.equal(accepted.success, true);
  assert.equal(storage.getConversationTurn(created.turn.id).dispatch_state, 'settled');
  assert.equal(storage.getProviderAttempt(attempt.request_id).status, 'uncertain',
    'Provider telemetry remains historical; owner attestation is separately recorded.');
  assert.equal(workStack.list(resident.id).owner_paused, true);
  assert.equal(workStack.list(resident.id).reason, 'owner_reconciled_interrupted_work');
  assert.equal((await api.getResidentRuntimeRecovery(resident.id)).data.provider_outcomes.length, 0);
});


test('resident deletion preserves unresolved provider evidence until the exact request is confirmed idle', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-delete-guard-turn',
    user_message: { id: 'provider-delete-guard-user', content: 'Provider may still be active.' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.beginProviderAttempt({
    request_id: 'provider-delete-guard-request',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b',
  });
  storage.markProviderAttemptRunning('provider-delete-guard-request');
  storage.finishProviderAttempt({
    request_id: 'provider-delete-guard-request',
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
  });
  storage.interruptConversationTurnForRecovery(
    created.turn.id,
    'backend cancellation could not be confirmed',
  );
  await workStack.setOwnerPaused(resident.id, true, 'provider_outcome_uncertain');

  const rejected = await api.deleteResident(resident.id);
  assert.equal(rejected.success, false);
  assert.match(rejected.error, /provider request outcome/i);
  assert.ok(storage.getResident(resident.id), 'the resident identity must remain available for recovery');
  assert.equal(
    storage.countUnresolvedProviderModelAttempts({ provider_id: 'ollama', model_id: 'qwen3:4b' }),
    1,
  );
  assert.equal(storage.deleteResident(resident.id), false,
    'the storage boundary must refuse to cascade away uncertain provider evidence');

  storage.recordProviderRecoveryReview({
    resident_id: resident.id,
    turn_id: created.turn.id,
    request_id: 'provider-delete-guard-request',
    decision: 'confirmed_provider_idle',
    evidence_note: 'Verified the exact provider request is no longer active.',
  });

  const legacyTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-delete-guard-legacy-turn',
    user_message: { id: 'provider-delete-guard-legacy-user', content: 'Legacy provider execution may still be active.' },
  });
  storage.startConversationTurn(legacyTurn.turn.id);
  storage.markConversationTurnUncertain(
    legacyTurn.turn.id,
    'backend cancellation could not be confirmed',
  );
  storage.interruptConversationTurnForRecovery(
    legacyTurn.turn.id,
    'backend cancellation could not be confirmed',
  );
  assert.equal(storage.deleteResident(resident.id), false,
    'storage must preserve legacy untracked provider uncertainty too');
  const legacyDeleteRejected = await api.deleteResident(resident.id);
  assert.equal(legacyDeleteRejected.success, false);
  assert.match(legacyDeleteRejected.error, /legacy provider outcome/i);

  storage.recordProviderRecoveryReview({
    resident_id: resident.id,
    turn_id: legacyTurn.turn.id,
    request_id: null,
    decision: 'confirmed_provider_idle',
    evidence_note: 'Verified the legacy provider execution is no longer active.',
  });

  const deleted = await api.deleteResident(resident.id);
  assert.equal(deleted.success, true);
  assert.equal(storage.getResident(resident.id), null);
});

test('provider recovery can settle one exact request without clearing other requests on the same turn', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-multi-request-turn',
    user_message: { id: 'provider-multi-request-user', content: 'Run provider work with retries' },
  });
  storage.startConversationTurn(created.turn.id);
  const timestamp = new Date().toISOString();
  const first = storage.beginProviderAttempt({
    request_id: 'provider-request-first',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  const second = storage.beginProviderAttempt({
    request_id: 'provider-request-second',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3-coder-next:latest',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  storage.markProviderAttemptRunning(first.request_id);
  storage.markProviderAttemptRunning(second.request_id);
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');
  storage.recoverInterruptedConversationTurns();

  const before = await api.getResidentRuntimeRecovery(resident.id);
  const record = before.data.provider_outcomes.find(item => item.turn_id === created.turn.id);
  assert.equal(record.attempts.length, 2);
  assert.deepEqual(record.attempts.map(item => item.request_id), [
    first.request_id, second.request_id,
  ]);

  const firstReview = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    request_id: first.request_id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I checked this exact provider request and independently verified it is no longer active.',
  });
  assert.equal(firstReview.success, true);
  assert.deepEqual(firstReview.data.reviewed_request_ids, [first.request_id]);
  assert.equal(firstReview.data.turn_provider_outcomes_remaining, 1);
  assert.equal(firstReview.data.provider_outcomes_remaining, 1);
  assert.notEqual(storage.getConversationTurn(created.turn.id).dispatch_state, 'settled',
    'one request review must not settle a turn containing a second unresolved provider request');
  assert.equal(storage.listProviderRecoveryReviews({
    turn_id: created.turn.id, request_id: first.request_id,
  }).length, 1);
  assert.equal(storage.listProviderRecoveryReviews({
    turn_id: created.turn.id, request_id: second.request_id,
  }).length, 0);

  const secondReview = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    request_id: second.request_id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I independently verified that this second provider request is no longer active.',
  });
  assert.equal(secondReview.success, true);
  assert.deepEqual(secondReview.data.reviewed_request_ids, [second.request_id]);
  assert.equal(secondReview.data.turn_provider_outcomes_remaining, 0);
  assert.equal(secondReview.data.provider_outcomes_remaining, 0);
  assert.equal(storage.getConversationTurn(created.turn.id).dispatch_state, 'settled');
  assert.equal(workStack.list(resident.id).owner_paused, true);
});

test('resident provider recovery excludes only its own active resolver turn from the quiescence check', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const providerTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-turn-before-resolver',
    user_message: { id: 'provider-turn-before-resolver-user', content: 'Old uncertain provider request' },
  });
  storage.startConversationTurn(providerTurn.turn.id);
  const attempt = storage.beginProviderAttempt({
    request_id: 'provider-request-before-resolver',
    turn_id: providerTurn.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3-coder-next:latest',
  });
  storage.markProviderAttemptRunning(attempt.request_id);
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');
  storage.recoverInterruptedConversationTurns();
  assert.equal(storage.getConversationTurn(providerTurn.turn.id).status, 'interrupted');

  // This is the live House turn in which Jarvis invokes the provider resolver.
  // It must not be mistaken for another outstanding provider execution.
  const resolverTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'active-provider-recovery-tool-turn',
    user_message: { id: 'active-provider-recovery-tool-user', content: 'Resolve the prior provider outcome' },
  });
  storage.startConversationTurn(resolverTurn.turn.id);
  api.runtime = {
    activeTurns: new Map([[resident.id, { turnId: resolverTurn.turn.id }]]),
  };
  let activeCount = 2;
  let queuedCount = 0;
  api.turnCoordinator = {
    getTurnExecutionPhase: turnId => turnId === resolverTurn.turn.id ? 'capability_execution' : null,
    getResidentStats: () => ({ active: activeCount, queued: queuedCount }),
  };

  const ordinaryOwnerInspection = await api.getResidentRuntimeRecovery(resident.id);
  assert.equal(ordinaryOwnerInspection.data.provider_outcomes[0].can_reconcile, false,
    'an active resident turn blocks provider recovery when it is not identified as the resolver turn');

  const withAnotherActiveTurn = await api.getResidentRuntimeRecovery(resident.id, {
    source_turn_id: resolverTurn.turn.id,
  });
  assert.equal(withAnotherActiveTurn.data.provider_outcomes[0].can_reconcile, false,
    'excluding the resolver turn must not hide a second active resident turn');

  activeCount = 1;
  queuedCount = 1;
  const withQueuedTurn = await api.getResidentRuntimeRecovery(resident.id, {
    source_turn_id: resolverTurn.turn.id,
  });
  assert.equal(withQueuedTurn.data.provider_outcomes[0].can_reconcile, false,
    'queued resident work still blocks provider recovery');

  queuedCount = 0;
  const residentToolInspection = await api.getResidentRuntimeRecovery(resident.id, {
    source_turn_id: resolverTurn.turn.id,
  });
  assert.equal(residentToolInspection.data.provider_outcomes[0].can_reconcile, true,
    'the exact current resolver turn is excluded from the active count');

  const review = {
    turn_id: providerTurn.turn.id,
    request_id: attempt.request_id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'The owner independently verified that this exact provider request is no longer active.',
  };
  const forgedContext = await api.reconcileResidentRuntimeRecovery(resident.id, {
    ...review, source_turn_id: resolverTurn.turn.id,
  });
  assert.equal(forgedContext.success, false,
    'source-turn context supplied in an HTTP-style body must not bypass the active-worker barrier');
  assert.equal(forgedContext.code, 'HOUSE_TURN_STILL_ACTIVE');

  const result = await api.reconcileResidentRuntimeRecovery(
    resident.id, review, { sourceTurnId: resolverTurn.turn.id },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.provider_outcomes_remaining, 0);
  assert.equal(storage.getConversationTurn(providerTurn.turn.id).dispatch_state, 'settled');
  assert.equal(storage.getConversationTurn(resolverTurn.turn.id).status, 'running',
    'settling provider recovery must not settle the active resolver turn');
  assert.equal(workStack.list(resident.id).owner_paused, true);
});

test('provider recovery rejects a mismatched request ID without recording an owner review', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'provider-request-scope-reject',
    user_message: { id: 'provider-request-scope-reject-user', content: 'Run provider work' },
  });
  storage.startConversationTurn(created.turn.id);
  const attempt = storage.beginProviderAttempt({
    request_id: 'provider-request-exact',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
  });
  storage.markProviderAttemptRunning(attempt.request_id);
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');
  storage.recoverInterruptedConversationTurns();

  const result = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    request_id: 'provider-request-not-this-one',
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'This request ID does not match the unresolved attempt.',
  });
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.equal(result.code, 'PROVIDER_REQUEST_NOT_FOUND');
  assert.equal(storage.listProviderRecoveryReviews({ turn_id: created.turn.id }).length, 0);
  assert.equal((await api.getResidentRuntimeRecovery(resident.id)).data.provider_outcomes.length, 1);
});

test('structural work-run recovery requires paused owner attestation and keeps the run paused', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, api, workStack } = harness;
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Recover a structurally uncertain work run',
    objective: 'Resume only after owner attestation and a fresh bounded slice.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    recovery_requires_owner_attestation: true,
    error: 'An expired lease has no durable attempt identity.',
  });
  await workStack.enqueue(resident.id, {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: { work_run_id: run.id, title: run.title, objective: run.objective },
  });
  const claimed = await workStack.claimNext(resident.id);
  const settings = storage.getResidentAutonomySettings(resident.id);
  const lifecycle = workStack.list(resident.id);
  const claim = lifecycle.items.find(item => item.id === claimed.id);
  claim.lease_expires_at = new Date(Date.now() - 1000).toISOString();
  storage.updateResidentAutonomySettings(resident.id, { ...settings, lifecycle });

  const withoutPause = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Checked the provider process.',
  });
  assert.equal(withoutPause.code, 'RESIDENT_NOT_PAUSED');

  await workStack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');
  api.turnCoordinator = { getResidentStats: () => ({ active: 1, queued: 0 }) };
  const active = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Checked the provider process.',
  });
  assert.equal(active.code, 'HOUSE_EXECUTION_STILL_ACTIVE');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');

  api.turnCoordinator = { getResidentStats: () => ({ active: 0, queued: 0 }) };
  const deferred = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'deferred',
    evidence_note: 'I cannot verify the provider state yet.',
  });
  assert.equal(deferred.success, true);
  assert.equal(deferred.data.hold_remains, true);
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');

  const missingConfirmation = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    evidence_note: 'I checked the provider process.',
  });
  assert.equal(missingConfirmation.code, 'PROVIDER_IDLE_CONFIRMATION_REQUIRED');

  const settlePending = workStack.settlePending.bind(workStack);
  workStack.settlePending = async (...args) => {
    const result = await settlePending(...args);
    await workStack.setMode(resident.id, 'asleep', 'owner_reconciled_work_run_recovery', { allowPending: true });
    await workStack.setOwnerPaused(resident.id, false, 'simulated_concurrent_unpause');
    const cleared = await workStack.setSystemPaused(resident.id, false);
    assert.equal(cleared.success, true);
    return result;
  };
  const unpausedDuringReview = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified the relevant provider process has stopped and no request remains active.',
  });
  assert.equal(unpausedDuringReview.code, 'RESIDENT_NOT_PAUSED');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  workStack.settlePending = settlePending;
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const reviewed = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified the relevant provider process has stopped and no request remains active.',
  });
  assert.equal(reviewed.success, true);
  assert.equal(reviewed.data.resume_required, true);
  assert.equal(reviewed.data.owner_paused, true);
  assert.equal(reviewed.data.run.status, 'paused');
  assert.equal(reviewed.data.run.recovery_requires_owner_attestation, false);
  assert.equal(storage.getWorkRun(run.id).status, 'paused');
  assert.equal(workStack.list(resident.id).owner_paused, true);
  assert.equal(workStack.list(resident.id).reason, 'owner_reconciled_work_run_recovery');
  assert.equal(workStack.list(resident.id).items.find(item => item.id === claimed.id).status, 'failed');
  const reviews = storage.listWorkRunRecoveryReviews({ resident_id: resident.id, run_id: run.id });
  assert.deepEqual(reviews.map(item => item.decision), ['deferred', 'confirmed_provider_idle']);
});


test('structural owner attestation settles its stale running House turn when no worker or provider dispatch remains', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, api, workStack } = harness;
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'stale-running-no-dispatch-turn',
    user_message: { id: 'stale-running-no-dispatch-turn-user', content: 'A turn record survived its worker.' },
  });
  storage.startConversationTurn(turn.turn.id);
  storage.db.prepare("UPDATE conversation_turns SET dispatch_state = 'not_dispatched' WHERE id = :id")
    .run({ ':id': turn.turn.id });
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Recover stale turn metadata',
    objective: 'Resolve only the durable stale running record, never replay the original turn.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    last_turn_id: turn.turn.id,
    recovery_requires_owner_attestation: true,
    error: 'House could not prove that the previous work slice settled.',
  });
  await workStack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const reviewed = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified no provider request was dispatched and no worker remains active.',
  });
  assert.equal(reviewed.success, true);
  assert.equal(reviewed.data.run.status, 'paused');
  const settledTurn = storage.getConversationTurn(turn.turn.id);
  assert.equal(settledTurn.status, 'interrupted');
  assert.equal(settledTurn.dispatch_state, 'settled');
  assert.match(settledTurn.error, /Verified no provider request was dispatched/);
});


test('structural work-run attestation cannot bypass unresolved turn-linked outcomes', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, api, workStack } = harness;
  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Do not bypass turn-linked recovery',
    objective: 'Resolve the exact provider outcome through the turn recovery path first.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    recovery_requires_owner_attestation: true,
    error: 'Multiple stale leases require structural review.',
  });
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'structural-review-unresolved-provider',
    user_message: { id: 'structural-review-unresolved-provider', content: 'Original provider request.' },
  });
  storage.startConversationTurn(turn.turn.id);
  const timestamp = new Date().toISOString();
  const attempt = storage.beginProviderAttempt({
    request_id: 'structural-review-unresolved-provider-request',
    turn_id: turn.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  storage.markProviderAttemptRunning(attempt.request_id);
  await workStack.setMode(resident.id, 'asleep', 'provider_outcome_uncertain', { allowPending: true });
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const result = await api.reconcileResidentWorkRunRecovery(resident.id, run.id, {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Reviewed the provider runtime.',
  });
  assert.equal(result.code, 'WORK_RUN_OUTCOMES_STILL_UNRESOLVED');
  assert.equal(storage.getWorkRun(run.id).status, 'blocked_uncertain');
  assert.equal(storage.getWorkRun(run.id).recovery_requires_owner_attestation, true);
});


test('completed House turns with uncertain provider attempts remain visible and reconcilable by the owner', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const created = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'completed-turn-uncertain-provider',
    user_message: { id: 'completed-turn-uncertain-provider-user', content: 'Run a bounded operation.' },
  });
  storage.startConversationTurn(created.turn.id);
  const timestamp = new Date().toISOString();
  const attempt = storage.beginProviderAttempt({
    request_id: 'completed-turn-uncertain-provider-request',
    turn_id: created.turn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
    started_at: timestamp,
    dispatched_at: timestamp,
  });
  storage.markProviderAttemptRunning(attempt.request_id);
  storage.finishProviderAttempt({
    request_id: attempt.request_id,
    status: 'uncertain',
    error_code: 'transport_outcome_uncertain',
    finished_at: timestamp,
  });
  const completed = storage.completeConversationTurn(created.turn.id, {
    id: 'completed-turn-uncertain-provider-assistant',
    content: 'The House turn completed, but provider telemetry remains uncertain.',
  });
  assert.equal(completed.turn.status, 'completed');
  assert.equal(storage.getProviderAttempt(attempt.request_id).status, 'uncertain');

  const run = storage.createWorkRun({
    resident_id: resident.id,
    conversation_id: conversation.id,
    title: 'Recover a completed but uncertain slice',
    objective: 'Do not resume until the provider outcome has been reviewed.',
    max_duration_ms: 60 * 60 * 1000,
  });
  storage.updateWorkRun(run.id, {
    status: 'blocked_uncertain',
    last_turn_id: created.turn.id,
    error: 'The previous slice has an unresolved provider outcome.',
  });
  await workStack.setMode(
    resident.id, 'asleep', 'provider_outcome_uncertain', { allowPending: true },
  );
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const visible = await api.getResidentRuntimeRecovery(resident.id);
  assert.equal(visible.success, true);
  assert.equal(visible.data.status, 'review_required');
  assert.equal(visible.data.provider_outcomes.length, 1);
  assert.equal(visible.data.provider_outcomes[0].turn_id, created.turn.id);
  assert.equal(visible.data.provider_outcomes[0].turn_status, 'completed');
  assert.equal(visible.data.provider_outcomes[0].attempts[0].request_id, attempt.request_id);
  assert.equal(visible.data.provider_outcomes[0].can_reconcile, true);

  const reconciled = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: created.turn.id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I verified the local provider is no longer processing this request.',
  });
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.data.provider_outcomes_remaining, 0);
  assert.equal(workStack.list(resident.id).reason, 'owner_reconciled_interrupted_work');
  assert.equal(workStack.list(resident.id).owner_paused, true);
  assert.equal(storage.getWorkRun(run.id).status, 'paused',
    'the work run becomes deliberately resumable after its provider hold is reconciled');
  assert.equal(storage.getProviderAttempt(attempt.request_id).status, 'uncertain',
    'owner evidence must not rewrite historical provider telemetry');
});

test('autonomy turn creation links its checkpoint before inference and records the turn ID', async t => {
  const harness = await createHarness(t);
  const queued = await harness.workStack.enqueue(harness.resident.id, {
    id: 'turn-linked-work',
    type: 'intention',
    source_id: 'turn-linked-source',
    payload: { title: 'Link the checkpoint to the turn', next_action: 'Continue safely.' },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpointBefore = harness.storage.getWorkCheckpoint(claimed.checkpoint_id);
  assert.equal(checkpointBefore.conversation_id, null);

  harness.api.runtime = { isInitialized: true };
  harness.api.addConversationMessage = async (conversationId, message, options) => {
    const created = harness.storage.createConversationTurn({
      resident_id: harness.resident.id,
      conversation_id: conversationId,
      idempotency_key: options.idempotency_key,
      user_message: { id: 'linked-turn-user', content: message.content },
    });
    harness.storage.startConversationTurn(created.turn.id);
    const completed = harness.storage.completeConversationTurn(created.turn.id, {
      id: 'linked-turn-assistant',
      content: 'Completed bounded test cycle.',
    });
    return { success: true, data: { status: 'completed', turn: completed.turn } };
  };

  const result = await harness.api.runAgencyCycle(
    harness.resident.id,
    {},
    {
      idempotency_key: 'linked-autonomy-turn',
      source: 'autonomy',
      work_item: claimed,
    },
  );
  assert.equal(result.success, true);
  const checkpointAfter = harness.storage.getWorkCheckpoint(claimed.checkpoint_id);
  assert.ok(checkpointAfter.conversation_id);
  assert.equal(checkpointAfter.conversation_id, result.data.conversation_id);
  assert.ok(checkpointAfter.source_event_ids.includes(result.data.turn.id));
});

test('work-run API accepts the configured 30-minute slice timeout', async t => {
  const harness = await createHarness(t);
  harness.api.runtime = { isInitialized: true };
  let receivedTimeout;
  harness.api.addConversationMessage = async (conversationId, message, options) => {
    receivedTimeout = options.runtime_options.timeout;
    const created = harness.storage.createConversationTurn({
      resident_id: harness.resident.id,
      conversation_id: conversationId,
      idempotency_key: options.idempotency_key,
      user_message: { id: 'work-run-timeout-user', content: message.content },
    });
    harness.storage.startConversationTurn(created.turn.id);
    const completed = harness.storage.completeConversationTurn(created.turn.id, {
      id: 'work-run-timeout-assistant',
      content: 'Completed bounded work-run test slice.',
    });
    return { success: true, data: { status: 'completed', turn: completed.turn } };
  };
  const result = await harness.api.runAgencyCycle(
    harness.resident.id,
    { timeout: 30 * 60 * 1000 },
    {
      idempotency_key: 'work-run-thirty-minute-timeout',
      source: 'work_run',
      work_item: {
        id: 'work-run-timeout-slice',
        type: 'work_run',
        payload: { work_run_id: 'work-run-timeout', objective: 'Exercise the maximum slice timeout.' },
      },
    },
  );
  assert.equal(result.success, true);
  assert.equal(receivedTimeout, 30 * 60 * 1000);
});

test('an owner pause during an active work-run slice survives post-turn bookkeeping', async t => {
  const harness = await createHarness(t);
  harness.api.runtime = { isInitialized: true };
  const run = harness.storage.createWorkRun({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    title: 'Pause race',
    objective: 'Verify an active-slice pause is durable.',
    max_duration_ms: 60 * 60 * 1000,
  });
  let createdTurn;
  harness.api.addConversationMessage = async (conversationId, message, options) => {
    const created = harness.storage.createConversationTurn({
      resident_id: harness.resident.id,
      conversation_id: conversationId,
      idempotency_key: options.idempotency_key,
      user_message: { id: 'pause-race-user', content: message.content },
    });
    harness.storage.startConversationTurn(created.turn.id);
    createdTurn = created.turn;
    // Simulate the owner pausing the run while its current slice is in flight.
    harness.storage.updateWorkRun(run.id, { status: 'paused', error: null });
    const completed = harness.storage.completeConversationTurn(created.turn.id, {
      id: 'pause-race-assistant',
      content: 'The active slice finished after the pause request.',
    });
    return { success: true, data: { status: 'completed', turn: completed.turn } };
  };

  const result = await harness.api.runAgencyCycle(
    harness.resident.id,
    { timeout: 30 * 60 * 1000 },
    {
      idempotency_key: 'work-run-pause-race',
      source: 'work_run',
      work_item: {
        id: `${run.id}:slice:1`,
        type: 'work_run',
        payload: { work_run_id: run.id, objective: run.objective },
      },
    },
  );

  assert.equal(result.success, true);
  const persisted = harness.storage.getWorkRun(run.id);
  assert.equal(persisted.status, 'paused', 'post-turn bookkeeping must not undo the owner pause');
  assert.equal(persisted.last_turn_id, createdTurn.id, 'the completed slice turn is still recorded');
});

test('work recovery is owner-paused, checkpoint-bound, and never replays the originating turn', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness);
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.success, true);
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].safe_to_continue, true);
  assert.equal(listed.data.items[0].turn.id, interrupted.turn.id);

  const siblingCheckpoint = harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Resident-authored checkpoint for the same interrupted attempt',
    next_action: 'Continue from the resident-authored checkpoint.',
    status: 'active',
    work_item_id: interrupted.item.id,
    associated_attempt_key: interrupted.item.active_attempt_key,
    source_turn_id: interrupted.turn.id,
    origin: 'resident_tool',
    created_by: 'resident',
  });
  const sourceTurnOnlySibling = harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Legacy checkpoint linked by exact source turn only',
    next_action: 'Continue from the same source turn.',
    status: 'active',
    work_item_id: interrupted.item.id,
    source_turn_id: interrupted.turn.id,
    origin: 'resident_tool',
    created_by: 'resident',
  });
  assert.equal(
    harness.api.listResidentWorkRecovery(harness.resident.id).data.items.length,
    1,
    'multiple checkpoint snapshots from one attempt must produce one actionable queue entry',
  );

  const continued = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'I reviewed the checkpoint and want a fresh continuation from its next action.' },
  );
  assert.equal(continued.success, true);
  assert.equal(continued.data.original_turn_replayed, false);
  assert.equal(continued.data.owner_paused, true);
  assert.equal(continued.data.run_once_authorized, true);
  assert.equal(continued.data.work_item.type, 'continuation');
  assert.equal(continued.data.work_item.payload.recovery_checkpoint_id, interrupted.checkpoint.id);
  assert.equal(continued.data.work_item.payload.recovery_from_turn_id, interrupted.turn.id);
  assert.equal(harness.storage.getConversationTurn(interrupted.turn.id).status, 'failed');
  assert.equal(harness.workStack.list(harness.resident.id).owner_paused, true);
  assert.equal(harness.workStack.list(harness.resident.id).owner_approved_work_item_id, continued.data.work_item.id);
  assert.equal(harness.workStack.list(harness.resident.id).items.find(item =>
    item.id === continued.data.work_item.id).status, 'pending');
  const recoveredCheckpoint = harness.storage.getWorkCheckpoint(interrupted.checkpoint.id);
  assert.equal(recoveredCheckpoint.recovery_continuation_id, continued.data.work_item.id);
  assert.ok(recoveredCheckpoint.recovered_at);
  assert.equal(
    harness.storage.getWorkCheckpoint(siblingCheckpoint.id).recovery_continuation_id,
    continued.data.work_item.id,
    'the owner recovery must retire every snapshot from the same work-item attempt',
  );
  assert.equal(
    harness.storage.getWorkCheckpoint(siblingCheckpoint.id).status,
    'interrupted',
    'an active sibling snapshot must be retired with the interrupted source attempt',
  );
  assert.equal(
    harness.storage.getWorkCheckpoint(sourceTurnOnlySibling.id).recovery_continuation_id,
    continued.data.work_item.id,
    'exact source-turn provenance must retire siblings even without an attempt-key field',
  );
  assert.equal(
    harness.storage.getWorkCheckpoint(sourceTurnOnlySibling.id).status,
    'interrupted',
  );
  assert.deepEqual(
    harness.api.listResidentWorkRecovery(harness.resident.id).data.items,
    [],
    'a checkpoint with a durable continuation is history, not another recovery queue item',
  );

  const repeated = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'A duplicate request must not enqueue a second continuation.' },
  );
  assert.equal(repeated.success, true);
  assert.equal(repeated.data.duplicate, true);
  assert.equal(repeated.data.run_once_authorized, true,
    'an idempotent repeat must preserve the existing one-shot authorization');
  assert.equal(
    harness.workStack.list(harness.resident.id).items.filter(item =>
      item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id).length,
    1,
  );
});

test('owner can one-shot authorize an existing pending recovery continuation without duplicating it', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, { suffix: 'legacy-pending-continuation' });
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');
  const continuationId = `owner-recovery:${interrupted.checkpoint.id}`;
  const queued = await harness.workStack.enqueue(harness.resident.id, {
    id: continuationId,
    type: 'continuation',
    source_id: continuationId,
    payload: {
      title: 'Legacy pending recovery continuation',
      next_action: 'Continue from the saved checkpoint.',
      recovery_checkpoint_id: interrupted.checkpoint.id,
      recovery_from_work_item_id: interrupted.item.id,
      recovery_from_turn_id: interrupted.turn.id,
      recovery_from_attempt_key: interrupted.item.active_attempt_key,
    },
  });
  assert.equal(queued.duplicate, false);
  harness.storage.markWorkCheckpointRecovered(
    harness.resident.id, interrupted.checkpoint.id, continuationId,
  );
  assert.equal(harness.workStack.list(harness.resident.id).owner_approved_work_item_id, null);

  const authorized = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'Authorize the already queued continuation exactly once.' },
  );

  assert.equal(authorized.success, true);
  assert.equal(authorized.data.duplicate, true);
  assert.equal(authorized.data.run_once_authorized, true);
  const lifecycle = harness.workStack.list(harness.resident.id);
  assert.equal(lifecycle.owner_approved_work_item_id, continuationId);
  assert.equal(lifecycle.owner_paused, true);
  assert.equal(lifecycle.items.filter(item =>
    item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id).length, 1);
});

test('owner can archive a settled interrupted checkpoint without inference and preserve its audit record', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness);
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].safe_to_archive, true);
  assert.deepEqual(listed.data.items[0].archive_blockers, []);

  const archived = await harness.api.archiveResidentWorkCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'This is a historical follow-through record. The useful result is preserved and no further attempt is needed.' },
  );
  assert.equal(archived.success, true);
  assert.equal(archived.data.archived_count, 1);
  assert.equal(archived.data.original_turn_replayed, false);
  assert.equal(archived.data.owner_paused, true);

  const persisted = harness.storage.getWorkCheckpoint(interrupted.checkpoint.id);
  assert.equal(persisted.status, 'abandoned');
  assert.equal(persisted.next_action, null);
  assert.ok(persisted.completed_steps.some(step => step.includes('This is a historical follow-through record')));
  assert.equal(harness.api.listResidentWorkRecovery(harness.resident.id).data.items.length, 0);
  assert.equal(harness.storage.getConversationTurn(interrupted.turn.id).status, 'failed');
  assert.equal(harness.workStack.list(harness.resident.id).owner_paused, true);
  const activity = harness.storage.listAgencyActivity(harness.resident.id, { limit: 10 })
    .find(item => item.summary === 'Owner closed an interrupted work checkpoint after review');
  assert.ok(activity);
});

test('checkpoint archival refuses unresolved provider or capability outcomes', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, {
    suffix: 'archive-blocked',
    withUncertainCall: true,
  });
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  const record = listed.data.items.find(item => item.checkpoint.id === interrupted.checkpoint.id);
  assert.equal(record.safe_to_archive, false);
  assert.match(record.archive_blockers.join(' '), /capability outcomes still need owner review/i);

  const archived = await harness.api.archiveResidentWorkCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'Do not close this while the operation is uncertain.' },
  );
  assert.equal(archived.success, false);
  assert.equal(archived.code, 'WORK_CHECKPOINT_NOT_ARCHIVABLE');
  assert.equal(harness.storage.getWorkCheckpoint(interrupted.checkpoint.id).status, 'interrupted');
  assert.equal(harness.api.listResidentWorkRecovery(harness.resident.id).data.items.length, 1);
});

test('checkpoint archival refuses an unresolved provider outcome', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, {
    suffix: 'archive-provider-blocked',
    providerOutcomeUncertain: true,
  });
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const record = harness.api.listResidentWorkRecovery(harness.resident.id).data.items
    .find(item => item.checkpoint.id === interrupted.checkpoint.id);
  assert.equal(record.safe_to_archive, false);
  assert.match(record.archive_blockers.join(' '), /provider outcome still needs reconciliation/i);

  const archived = await harness.api.archiveResidentWorkCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'The provider has not been verified idle; keep this checkpoint open.' },
  );
  assert.equal(archived.success, false);
  assert.equal(archived.code, 'WORK_CHECKPOINT_NOT_ARCHIVABLE');
  assert.equal(harness.storage.getWorkCheckpoint(interrupted.checkpoint.id).status, 'interrupted');
  assert.equal(harness.workStack.list(harness.resident.id).reason, 'provider_outcome_uncertain');
});

test('provider outcome uncertainty blocks checkpoint continuation even when the resident is owner-paused', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness);
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const assessment = harness.api.listResidentWorkRecovery(harness.resident.id).data.items[0];
  assert.equal(assessment.provider_outcome_uncertain, false);
  assert.equal(assessment.resident_provider_outcome_hold, true);
  assert.equal(assessment.turn.outcome_uncertain, false);
  assert.equal(assessment.safe_to_continue, false);
  assert.equal(assessment.can_review_tool_calls, false);
  assert.match(assessment.blockers.join(' '), /resident-wide provider safety hold/i);

  const continued = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'Do not continue while the provider outcome is uncertain.' },
  );
  assert.equal(continued.success, false);
  assert.equal(continued.code, 'WORK_RECOVERY_BLOCKED');
  assert.equal(
    harness.workStack.list(harness.resident.id).items.some(item =>
      item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id),
    false,
  );
  assert.equal(harness.workStack.list(harness.resident.id).owner_paused, true);
  assert.equal(harness.workStack.list(harness.resident.id).reason, 'provider_outcome_uncertain');
});

test('a reconciled checkpoint is not mislabeled uncertain while other provider outcomes keep the resident-wide hold active', async t => {
  const harness = await createHarness(t);
  const reviewed = await createInterruptedWork(harness, {
    suffix: 'reviewed',
    legacyUntrackedProviderOutcome: true,
  });
  await createInterruptedWork(harness, {
    suffix: 'still-pending',
    legacyUntrackedProviderOutcome: true,
  });
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const accepted = await harness.api.reconcileResidentRuntimeRecovery(harness.resident.id, {
    turn_id: reviewed.turn.id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified that the provider is no longer processing this request.',
  });
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.provider_outcomes_remaining, 1);

  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  const assessment = listed.data.items.find(item => item.checkpoint.id === reviewed.checkpoint.id);
  assert.ok(assessment);
  assert.equal(assessment.provider_recovery, null);
  assert.equal(assessment.provider_outcome_uncertain, false);
  assert.equal(assessment.resident_provider_outcome_hold, true);
  assert.equal(assessment.resident_provider_outcomes_remaining, 1);
  assert.equal(assessment.turn.outcome_uncertain, false);
  assert.equal(assessment.safe_to_continue, false);
  assert.match(assessment.blockers.join(' '), /1 other unresolved provider outcome remains/);
  assert.equal(listed.data.provider_outcomes.length, 1);

  const stillUnresolved = listed.data.items.find(item =>
    item.checkpoint.id !== reviewed.checkpoint.id &&
    item.provider_outcome_uncertain === true);
  assert.ok(stillUnresolved);
  assert.equal(stillUnresolved.turn.outcome_uncertain, true);
});

test('legacy provider outcomes can be bulk reconciled atomically without including journaled attempts', async t => {
  const harness = await createHarness(t);
  const records = [];
  for (const suffix of ['one', 'two', 'three']) {
    records.push(await createInterruptedWork(harness, {
      suffix,
      legacyUntrackedProviderOutcome: true,
    }));
  }
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const accepted = await harness.api.reconcileResidentLegacyProviderOutcomes(harness.resident.id, {
    turn_ids: records.map(record => record.turn.id),
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified that the local provider is idle and has no active inference requests.',
  });
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.resolved_count, 3);
  assert.equal(accepted.data.provider_outcomes_remaining, 0);
  assert.equal(harness.workStack.list(harness.resident.id).reason, 'owner_reconciled_interrupted_work');
  for (const record of records) {
    assert.equal(harness.storage.getConversationTurn(record.turn.id).dispatch_state, 'settled');
    const reviews = harness.storage.listProviderRecoveryReviews({
      turn_id: record.turn.id,
      request_id: null,
    });
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].decision, 'confirmed_provider_idle');
  }
});

test('legacy provider bulk reconciliation rejects mixed journaled turns without partial writes', async t => {
  const harness = await createHarness(t);
  const legacy = await createInterruptedWork(harness, {
    suffix: 'legacy',
    legacyUntrackedProviderOutcome: true,
  });
  const journaled = await createInterruptedWork(harness, {
    suffix: 'journaled',
    providerOutcomeUncertain: true,
  });
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const rejected = await harness.api.reconcileResidentLegacyProviderOutcomes(harness.resident.id, {
    turn_ids: [legacy.turn.id, journaled.turn.id],
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'Verified provider idle.',
  });
  assert.equal(rejected.success, false);
  assert.equal(rejected.code, 'LEGACY_PROVIDER_BATCH_MIXED');
  assert.equal(harness.storage.getConversationTurn(legacy.turn.id).dispatch_state, 'unknown');
  assert.equal(harness.storage.listProviderRecoveryReviews({
    turn_id: legacy.turn.id,
    request_id: null,
  }).length, 0);
});

test('owner capability reconciliation is unavailable until the originating turn is terminal', async t => {
  const harness = await createHarness(t);
  const created = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: 'review-active-turn',
    user_message: { id: 'review-active-turn', content: 'A still-running capability call' },
  });
  harness.storage.startConversationTurn(created.turn.id);
  harness.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id,
    call_id: 'review-active-call',
    capability: 'house_create_goal',
    arguments: { title: 'Possibly applied' },
    status: 'requested',
  });
  harness.storage.recordConversationTurnToolCall({
    turn_id: created.turn.id,
    call_id: 'review-active-call',
    capability: 'house_create_goal',
    status: 'executing',
  });

  const premature = await harness.api.recordConversationTurnToolCallReview(
    harness.conversation.id,
    created.turn.id,
    'review-active-call',
    { decision: 'confirmed_not_applied', evidence_note: 'Premature review must be rejected.' },
  );
  assert.equal(premature.success, false);
  assert.match(premature.error, /only after the originating House turn is terminal/i);

  harness.storage.failConversationTurn(created.turn.id, 'Simulated terminal failure');
  const terminal = await harness.api.recordConversationTurnToolCallReview(
    harness.conversation.id,
    created.turn.id,
    'review-active-call',
    { decision: 'confirmed_not_applied', evidence_note: 'I verified the goal was not created.' },
  );
  assert.equal(terminal.success, true);
  assert.equal(terminal.data.retry_authorized, false);
});

test('older unresolved provider and capability outcomes remain visible past the recovery page size', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  const oldTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'old-unresolved-turn',
    user_message: { id: 'old-unresolved-user', content: 'An older interrupted operation.' },
  }).turn;
  storage.startConversationTurn(oldTurn.id);
  storage.markConversationTurnRuntimeStarting(oldTurn.id);
  storage.recordConversationTurnToolCall({
    turn_id: oldTurn.id,
    call_id: 'old-uncertain-call',
    capability: 'house_create_goal',
    arguments: { title: 'Possibly created long ago' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: oldTurn.id,
    call_id: 'old-uncertain-call',
    capability: 'house_create_goal',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: oldTurn.id,
    call_id: 'old-uncertain-call',
    capability: 'house_create_goal',
    status: 'uncertain',
    error: 'The operation may have applied before the restart.',
  });
  storage.beginProviderAttempt({
    request_id: 'old-provider-request',
    turn_id: oldTurn.id,
    resident_id: resident.id,
    provider_id: 'ollama',
    model_id: 'qwen3:4b-instruct',
  });
  storage.interruptConversationTurnForRecovery(
    oldTurn.id,
    'House restarted while the provider request was unresolved.',
  );

  // Push the unresolved turn beyond the first 1,000 most-recent turns.
  for (let index = 0; index < 1001; index += 1) {
    const turn = storage.createConversationTurn({
      resident_id: resident.id,
      conversation_id: conversation.id,
      idempotency_key: `newer-terminal-turn-${index}`,
      user_message: {
        id: `newer-terminal-user-${index}`,
        content: 'A newer completed turn.',
      },
    }).turn;
    storage.startConversationTurn(turn.id);
    storage.completeConversationTurn(turn.id, {
      id: `newer-terminal-assistant-${index}`,
      content: 'Completed.',
    });
  }

  await workStack.setMode(
    resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const before = await api.getResidentRuntimeRecovery(resident.id);
  assert.equal(before.success, true);
  assert.ok(before.data.provider_outcomes.some(item => item.turn_id === oldTurn.id));

  const providerReview = await api.reconcileResidentRuntimeRecovery(resident.id, {
    turn_id: oldTurn.id,
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    evidence_note: 'I verified that the old Ollama request is no longer running.',
  });
  assert.equal(providerReview.success, true);
  assert.equal(providerReview.data.capability_outcomes_remaining, 1);
  assert.equal(providerReview.data.lifecycle.reason, 'capability_outcome_uncertain');

  const capabilityReview = await api.recordConversationTurnToolCallReview(
    conversation.id,
    oldTurn.id,
    'old-uncertain-call',
    {
      decision: 'confirmed_not_applied',
      evidence_note: 'I inspected the resident goals and confirmed it was not created.',
    },
  );
  assert.equal(capabilityReview.success, true);
  assert.equal(workStack.list(resident.id).reason, 'owner_reconciled_interrupted_work');
});

test('checkpoint cards wait on unrelated capability reviews without duplicating owner attention', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack, api } = harness;
  await createInterruptedWork(harness, { suffix: 'checkpoint-waits' });

  const otherTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'unlinked-uncertain-mutation',
    user_message: {
      id: 'unlinked-uncertain-mutation-user',
      content: 'A separate mutating operation may have changed House state.',
    },
  }).turn;
  storage.startConversationTurn(otherTurn.id);
  storage.db.prepare(
    "UPDATE conversation_turns SET dispatch_state = 'settled' WHERE id = :id",
  ).run({ ':id': otherTurn.id });
  storage.recordConversationTurnToolCall({
    turn_id: otherTurn.id,
    call_id: 'unlinked-uncertain-call',
    capability: 'house_create_goal',
    arguments: { title: 'A possibly created goal' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: otherTurn.id,
    call_id: 'unlinked-uncertain-call',
    capability: 'house_create_goal',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: otherTurn.id,
    call_id: 'unlinked-uncertain-call',
    capability: 'house_create_goal',
    status: 'uncertain',
    error: 'The operation may have applied.',
  });
  storage.failConversationTurn(otherTurn.id, 'The mutating operation outcome is uncertain');

  await workStack.setMode(
    resident.id, 'asleep', 'capability_outcome_uncertain', { allowPending: true },
  );
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const recovery = api.listResidentWorkRecovery(resident.id);
  assert.equal(recovery.success, true);
  assert.equal(recovery.data.items.length, 1);
  const checkpoint = recovery.data.items[0];
  assert.equal(checkpoint.tool_calls.length, 0);
  assert.equal(checkpoint.resident_capability_outcome_hold, true);
  assert.equal(checkpoint.resident_capability_outcomes_remaining, 1);
  assert.match(checkpoint.blockers.join(' '), /1 other capability outcome needs owner review/i);
  assert.equal(checkpoint.safe_to_continue, false);
  assert.equal(recovery.data.capability_outcomes.length, 1);
  assert.equal(recovery.data.capability_outcomes[0].turn_id, otherTurn.id);
});

test('read-only failures and unexecuted approvals do not create capability recovery holds', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, api, workStack } = harness;

  const readTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'failed-read-only-turn',
    user_message: { id: 'failed-read-only-user', content: 'A read-only operation failed.' },
  }).turn;
  storage.startConversationTurn(readTurn.id);
  storage.recordConversationTurnToolCall({
    turn_id: readTurn.id,
    call_id: 'failed-search',
    capability: 'house_search_memories',
    arguments: { query: 'test' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readTurn.id,
    call_id: 'failed-search',
    capability: 'house_search_memories',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readTurn.id,
    call_id: 'failed-search',
    capability: 'house_search_memories',
    status: 'failed',
    error: 'Simulated read failure',
  });
  storage.failConversationTurn(readTurn.id, 'Read-only test turn failed');

  const readOnlyListTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'failed-read-only-list-turn',
    user_message: { id: 'failed-read-only-list-user', content: 'A read-only list action failed.' },
  }).turn;
  storage.startConversationTurn(readOnlyListTurn.id);
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'failed-list-action',
    capability: 'house_manage_interrupted_work',
    arguments: { action: 'list' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'failed-list-action',
    capability: 'house_manage_interrupted_work',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'failed-list-action',
    capability: 'house_manage_interrupted_work',
    status: 'failed',
    error: 'Simulated list failure',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'known-not-executed',
    capability: 'house_create_goal',
    arguments: { title: 'A goal that never began' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'known-not-executed',
    capability: 'house_create_goal',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: readOnlyListTurn.id,
    call_id: 'known-not-executed',
    capability: 'house_create_goal',
    status: 'failed',
    result: { not_executed: true },
    error: 'The operation was rejected before its side-effect boundary.',
  });
  storage.failConversationTurn(readOnlyListTurn.id, 'Read-only list action failed');

  const approvalTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'unexecuted-approval-turn',
    user_message: { id: 'unexecuted-approval-user', content: 'A mutation waited for approval.' },
  }).turn;
  storage.startConversationTurn(approvalTurn.id);
  storage.recordConversationTurnToolCall({
    turn_id: approvalTurn.id,
    call_id: 'pending-mutation',
    capability: 'house_create_goal',
    arguments: { title: 'Not created' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: approvalTurn.id,
    call_id: 'pending-mutation',
    capability: 'house_create_goal',
    status: 'awaiting_approval',
  });
  storage.failConversationTurn(approvalTurn.id, 'Owner approval was never granted');

  const activeTurn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'active-capability-turn',
    user_message: { id: 'active-capability-user', content: 'A mutating capability is still running.' },
  }).turn;
  storage.startConversationTurn(activeTurn.id);
  storage.db.prepare(
    "UPDATE conversation_turns SET dispatch_state = 'settled' WHERE id = :id",
  ).run({ ':id': activeTurn.id });
  storage.recordConversationTurnToolCall({
    turn_id: activeTurn.id,
    call_id: 'active-mutation',
    capability: 'house_create_goal',
    arguments: { title: 'Still executing' },
    status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: activeTurn.id,
    call_id: 'active-mutation',
    capability: 'house_create_goal',
    status: 'executing',
  });

  await workStack.setMode(resident.id, 'asleep', 'capability_outcome_uncertain', { allowPending: true });
  await workStack.setOwnerPaused(resident.id, true, 'owner_review');

  const recovery = api.listResidentWorkRecovery(resident.id);
  assert.deepEqual(recovery.data.capability_outcomes, []);

  await api.refreshResidentOutcomeHolds();
  assert.equal(workStack.list(resident.id).reason, 'owner_reconciled_interrupted_work');
});

test('restart preserves a hold for a failed mutating capability with an unknown side effect', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack } = harness;
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'restart-terminal-failure-turn',
    user_message: { id: 'restart-terminal-failure-user', content: 'A mutation returned a known failure.' },
  }).turn;
  storage.startConversationTurn(turn.id);
  storage.db.prepare(
    "UPDATE conversation_turns SET dispatch_state = 'settled' WHERE id = :id",
  ).run({ ':id': turn.id });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'known-failure', capability: 'house_create_goal',
    arguments: { title: 'Not created' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'known-failure', capability: 'house_create_goal',
    status: 'executing',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'known-failure', capability: 'house_create_goal',
    status: 'failed', error: 'The capability returned a terminal failure.',
  });

  storage.recoverInterruptedConversationTurns();

  assert.equal(storage.getConversationTurn(turn.id).status, 'interrupted');
  assert.equal(
    storage.getConversationTurnToolCall(turn.id, 'known-failure').status,
    'failed',
  );
  assert.equal(workStack.list(resident.id).reason, 'capability_outcome_uncertain');
  const recovery = harness.api.listResidentWorkRecovery(resident.id);
  assert.equal(recovery.data.capability_outcomes.length, 1);
  assert.equal(recovery.data.capability_outcomes[0].call.status, 'failed');
});

test('restart preserves a hold for a mutating capability whose execution was uncertain', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, workStack } = harness;
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'restart-uncertain-capability-turn',
    user_message: { id: 'restart-uncertain-capability-user', content: 'A mutation may have run.' },
  }).turn;
  storage.startConversationTurn(turn.id);
  storage.db.prepare(
    "UPDATE conversation_turns SET dispatch_state = 'settled' WHERE id = :id",
  ).run({ ':id': turn.id });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'uncertain-mutation', capability: 'house_create_goal',
    arguments: { title: 'Possibly created' }, status: 'requested',
  });
  storage.recordConversationTurnToolCall({
    turn_id: turn.id, call_id: 'uncertain-mutation', capability: 'house_create_goal',
    status: 'executing',
  });

  storage.recoverInterruptedConversationTurns();

  assert.equal(storage.getConversationTurn(turn.id).status, 'interrupted');
  assert.equal(
    storage.getConversationTurnToolCall(turn.id, 'uncertain-mutation').status,
    'uncertain',
  );
  assert.equal(workStack.list(resident.id).reason, 'capability_outcome_uncertain');
});

test('work recovery exposes unresolved capability outcomes with owner-review details', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, { withUncertainCall: true, withFailedCall: true });
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const before = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(before.success, true);
  assert.equal(before.data.capability_outcomes.length, 2);
  const outcome = before.data.capability_outcomes.find(item => item.call.call_id === 'uncertain-call');
  assert.ok(outcome);
  assert.equal(outcome.turn_id, interrupted.turn.id);
  assert.equal(outcome.conversation_id, harness.conversation.id);
  assert.equal(outcome.call.capability, 'house_create_goal');
  assert.equal(outcome.call.status, 'uncertain');
  assert.deepEqual(outcome.call.arguments, { title: 'Possibly created goal' });
  assert.equal(outcome.call.error, 'Simulated interruption after execution began');
  assert.equal(outcome.can_review_tool_calls, true);
  const failedCall = before.data.items[0].tool_calls.find(call => call.call_id === 'failed-call');
  assert.ok(failedCall);
  assert.equal(failedCall.status, 'failed');
  assert.equal(failedCall.owner_review_required, true);
  assert.equal(failedCall.owner_review_resolved, false);
  assert.ok(before.data.capability_outcomes.some(item =>
    item.call.call_id === 'failed-call' && item.call.owner_review_required));

  const review = await harness.api.recordConversationTurnToolCallReview(
    harness.conversation.id,
    interrupted.turn.id,
    'uncertain-call',
    {
      decision: 'confirmed_not_applied',
      evidence_note: 'I checked the resident goal list and confirmed the goal was not created.',
    },
  );
  assert.equal(review.success, true);

  const failedCallReview = await harness.api.recordConversationTurnToolCallReview(
    harness.conversation.id,
    interrupted.turn.id,
    'failed-call',
    {
      decision: 'confirmed_not_applied',
      evidence_note: 'I verified this failed test mutation did not change House state.',
    },
  );
  assert.equal(failedCallReview.success, true);

  const after = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.deepEqual(after.data.capability_outcomes, []);
  assert.equal(after.data.items[0].safe_to_continue, true);
});

test('capability review is blocked while the provider outcome is uncertain', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, { withUncertainCall: true });
  await harness.workStack.setMode(
    harness.resident.id,
    'asleep',
    'provider_outcome_uncertain',
    { allowPending: true },
  );

  const review = await harness.api.recordConversationTurnToolCallReview(
    harness.conversation.id,
    interrupted.turn.id,
    'uncertain-call',
    {
      decision: 'confirmed_not_applied',
      evidence_note: 'The provider outcome has not been reconciled.',
    },
  );
  assert.equal(review.success, false);
  assert.match(review.error, /provider outcome is confirmed idle/i);
  assert.deepEqual(
    harness.storage.listConversationTurnToolCallReviews(interrupted.turn.id, 'uncertain-call'),
    [],
  );
});

test('uncertain mutating calls block continuation until owner evidence resolves them', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness, { withUncertainCall: true });
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const before = harness.api.listResidentWorkRecovery(harness.resident.id).data.items[0];
  assert.equal(before.safe_to_continue, false);
  assert.equal(before.can_review_tool_calls, true);
  assert.match(before.blockers.join(' '), /capability calls still require owner reconciliation/i);

  const blocked = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'I want to continue after checking the journal.' },
  );
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'WORK_RECOVERY_BLOCKED');

  const review = harness.storage.recordConversationTurnToolCallReview({
    turn_id: interrupted.turn.id,
    call_id: 'uncertain-call',
    decision: 'confirmed_not_applied',
    evidence_note: 'I checked the resident goal list and confirmed the goal was not created.',
    external_reference: 'owner-inspection-001',
  });
  assert.equal(review.decision, 'confirmed_not_applied');

  const after = harness.api.listResidentWorkRecovery(harness.resident.id).data.items[0];
  assert.equal(after.safe_to_continue, true);
  assert.equal(after.tool_calls[0].owner_review_resolved, true);

  const continued = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'The possible side effect was checked and confirmed absent; continue from the checkpoint.' },
  );
  assert.equal(continued.success, true);
  assert.deepEqual(
    continued.data.work_item.payload.recovery_tool_outcomes[0].owner_review,
    {
      decision: 'confirmed_not_applied',
      evidence_note: 'I checked the resident goal list and confirmed the goal was not created.',
      external_reference: 'owner-inspection-001',
    },
  );
  assert.equal(harness.storage.getConversationTurnToolCall(interrupted.turn.id, 'uncertain-call').status, 'uncertain');
});

test('checkpoint continuation atomically supersedes pending work without dropping the checkpoint', async t => {
  const harness = await createHarness(t);
  const queued = await harness.workStack.enqueue(harness.resident.id, {
    id: 'pending-recovery-work',
    type: 'intention',
    source_id: 'pending-recovery-source',
    payload: {
      title: 'Continue pending work safely',
      next_action: 'Verify the last completed step before proceeding.',
      conversation_id: harness.conversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const turn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'pending-recovery-turn', content: 'A work turn that was interrupted' },
  });
  harness.storage.startConversationTurn(turn.turn.id);
  harness.storage.failConversationTurn(turn.turn.id, 'Interrupted before work settlement');
  await harness.workStack.settle(harness.resident.id, claimed.id, claimed.lease_id, 'pending', {
    turn_id: turn.turn.id,
    error: 'Interrupted before work settlement',
  });
  await harness.workStack.setMode(harness.resident.id, 'asleep', 'interrupted', { allowPending: true });
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');
  const checkpoint = harness.storage.getLatestWorkCheckpointForWorkItem(
    harness.resident.id,
    queued.item.id,
  );
  assert.equal(checkpoint.status, 'interrupted');

  const continued = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    checkpoint.id,
    { owner_note: 'I reviewed the interrupted attempt and am continuing from its checkpoint.' },
  );
  assert.equal(continued.success, true);
  const state = harness.workStack.list(harness.resident.id);
  assert.equal(state.items.find(item => item.id === queued.item.id).status, 'cancelled');
  assert.equal(state.items.find(item => item.id === continued.data.work_item.id).status, 'pending');
  assert.equal(state.owner_paused, true);
});

test('restart reconciliation does not reactivate a checkpoint whose linked turn is terminal', async t => {
  const harness = await createHarness(t);
  const queued = await harness.workStack.enqueue(harness.resident.id, {
    id: 'restart-claimed-work',
    type: 'intention',
    source_id: 'restart-claimed-source',
    payload: {
      title: 'Recover after process restart',
      next_action: 'Inspect the interrupted checkpoint.',
      conversation_id: harness.conversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpoint = harness.storage.getWorkCheckpoint(claimed.checkpoint_id);
  assert.equal(checkpoint.status, 'active');
  assert.equal(checkpoint.conversation_id, harness.conversation.id);

  const turn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'restart-linked-turn', content: 'A turn interrupted by restart' },
  });
  harness.storage.startConversationTurn(turn.turn.id);
  harness.storage.failConversationTurn(turn.turn.id, 'Simulated restart interruption');
  assert.equal(harness.storage.getWorkCheckpoint(checkpoint.id).status, 'active');

  await harness.workStack.reconcileCheckpoints(harness.resident.id);
  assert.equal(
    harness.storage.getWorkCheckpoint(checkpoint.id).status,
    'interrupted',
    'reconciliation must preserve the terminal turn outcome while its work lease remains claimed',
  );
  assert.equal(
    harness.api.listResidentWorkRecovery(harness.resident.id).data.items.length,
    1,
    'the interrupted checkpoint must remain visible for owner review',
  );
});

test('work recovery refuses active turns, claimed leases, and unpaused residents', async t => {
  const harness = await createHarness(t);
  const interrupted = await createInterruptedWork(harness);
  const unpaused = harness.api.listResidentWorkRecovery(harness.resident.id).data.items[0];
  assert.equal(unpaused.safe_to_continue, false);
  assert.match(unpaused.blockers.join(' '), /Pause the resident/i);

  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');
  const lifecycle = harness.workStack.list(harness.resident.id);
  const item = lifecycle.items.find(entry => entry.id === interrupted.item.id);
  item.status = 'claimed';
  item.lease_id = 'lease:still-active';
  item.lease_expires_at = new Date(Date.now() + 60_000).toISOString();
  harness.storage.updateResidentAutonomySettings(harness.resident.id, {
    ...harness.storage.getResidentAutonomySettings(harness.resident.id),
    lifecycle,
  });
  const claimed = harness.api.listResidentWorkRecovery(harness.resident.id).data.items[0];
  assert.equal(claimed.safe_to_continue, false);
  assert.match(claimed.blockers.join(' '), /active lease/i);
});


async function createCrashHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-recovery-crash-'));
  const databasePath = join(directory, 'house.db');
  let storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  const resident = storage.createResident({
    id: 'crash-resident',
    name: 'Crash Resident',
    system_prompt: 'Crash-boundary test resident',
    state: {},
  });
  const conversation = storage.createConversation({
    id: 'crash-conversation',
    resident_id: resident.id,
  });
  const harness = {
    directory,
    databasePath,
    resident,
    conversation,
    storage,
    api: new HouseAPI(storage),
    get workStack() { return this.api.workStack; },
    async reopen() {
      await storage.close();
      storage = new DatabaseStorage(databasePath);
      await storage.initialize();
      this.storage = storage;
      this.api = new HouseAPI(storage);
      return this;
    },
  };
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return harness;
}

test('checkpoint reconciliation never adopts an unrelated later turn in the same conversation', async t => {
  const harness = await createCrashHarness(t);
  await harness.workStack.enqueue(harness.resident.id, {
    id: 'unlinked-attempt-work',
    type: 'intention',
    source_id: 'unlinked-attempt-source',
    payload: {
      title: 'Attempt with no turn yet',
      next_action: 'Continue only after its own turn is found.',
      conversation_id: harness.conversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpoint = harness.storage.getWorkCheckpoint(claimed.checkpoint_id);
  assert.equal(checkpoint.conversation_id, harness.conversation.id);

  // A later unrelated turn must not be mistaken for the claimed work attempt.
  const unrelated = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: 'unrelated-later-turn',
    user_message: { id: 'unrelated-later-turn', content: 'Unrelated later work' },
  });
  harness.storage.startConversationTurn(unrelated.turn.id);
  harness.storage.failConversationTurn(unrelated.turn.id, 'Unrelated turn failed');

  await harness.workStack.reconcileCheckpoints(harness.resident.id);
  const reconciled = harness.storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(reconciled.status, 'active');
  assert.equal(reconciled.source_event_ids.includes(unrelated.turn.id), false);
});

test('restart reconciliation attaches the exact turn created before checkpoint turn-ID persistence', async t => {
  const harness = await createCrashHarness(t);
  await harness.workStack.enqueue(harness.resident.id, {
    id: 'turn-created-before-link-work',
    type: 'intention',
    source_id: 'turn-created-before-link-source',
    payload: {
      title: 'Recover exact turn provenance',
      next_action: 'Resume from the interrupted turn.',
      conversation_id: harness.conversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpoint = harness.storage.getWorkCheckpoint(claimed.checkpoint_id);
  const turn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'attempt-turn-user', content: 'The attempt turn was created.' },
  });
  harness.storage.startConversationTurn(turn.turn.id);
  harness.storage.failConversationTurn(turn.turn.id, 'Simulated process exit after turn creation');

  await harness.reopen();
  await harness.workStack.reconcileCheckpoints(harness.resident.id);
  const recovered = harness.storage.getWorkCheckpoint(checkpoint.id);
  assert.equal(recovered.status, 'interrupted');
  assert.ok(recovered.source_event_ids.includes(turn.turn.id));
  assert.equal(
    harness.storage.getConversationTurnByIdempotencyKey(harness.resident.id, claimed.active_attempt_key).id,
    turn.turn.id,
  );
});

test('restart reconciliation completes checkpoint after work settlement commits but checkpoint write fails', async t => {
  const harness = await createCrashHarness(t);
  await harness.workStack.enqueue(harness.resident.id, {
    id: 'settlement-boundary-work',
    type: 'intention',
    source_id: 'settlement-boundary-source',
    payload: { title: 'Settle exactly once', next_action: 'No duplicate execution.' },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpointId = claimed.checkpoint_id;
  const originalUpdate = harness.storage.updateWorkCheckpoint.bind(harness.storage);
  let failOnce = true;
  harness.storage.updateWorkCheckpoint = (id, updates) => {
    if (failOnce && id === checkpointId && updates.status === 'completed') {
      failOnce = false;
      throw new Error('Injected crash after work-stack settlement commit');
    }
    return originalUpdate(id, updates);
  };

  await assert.rejects(
    harness.workStack.settle(harness.resident.id, claimed.id, claimed.lease_id, 'completed', {
      turn_id: 'settlement-boundary-turn',
      status: 'completed',
    }),
    /Injected crash/,
  );
  assert.equal(harness.workStack.list(harness.resident.id).items.find(item => item.id === claimed.id).status, 'completed');
  assert.equal(harness.storage.getWorkCheckpoint(checkpointId).status, 'active');

  await harness.reopen();
  await harness.workStack.reconcileCheckpoints(harness.resident.id);
  assert.equal(harness.storage.getWorkCheckpoint(checkpointId).status, 'completed');
  assert.equal(harness.storage.listWorkCheckpoints(harness.resident.id, { limit: 100 }).length, 1);
});

test('owner continuation remains exactly-once when the response is lost after durable enqueue', async t => {
  const harness = await createCrashHarness(t);
  const interrupted = await createInterruptedWork(harness);
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const enqueueRecovery = harness.workStack.enqueueRecovery.bind(harness.workStack);
  let injected = false;
  harness.workStack.enqueueRecovery = async (...args) => {
    const result = await enqueueRecovery(...args);
    if (!injected) {
      injected = true;
      throw new Error('Injected process exit after continuation commit');
    }
    return result;
  };
  await assert.rejects(
    harness.api.continueResidentWorkFromCheckpoint(harness.resident.id, interrupted.checkpoint.id, {
      owner_note: 'Reviewed after interruption; continue once from the checkpoint.',
    }),
    /Injected process exit/,
  );

  await harness.reopen();
  const retried = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    interrupted.checkpoint.id,
    { owner_note: 'Retry the lost response without duplicating the continuation.' },
  );
  assert.equal(retried.success, true);
  assert.equal(retried.data.duplicate, true);
  const state = harness.workStack.list(harness.resident.id);
  assert.equal(state.items.filter(item =>
    item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id).length, 1);
  assert.ok(state.recovered_checkpoint_ids.includes(interrupted.checkpoint.id));
});


test('completed attempt turn is reused after restart instead of rerunning inference before work settlement', async t => {
  const harness = await createCrashHarness(t);
  const autonomyConversation = harness.storage.createConversation({
    id: 'crash-autonomy-conversation',
    resident_id: harness.resident.id,
    kind: 'autonomy',
  });
  harness.storage.updateResidentAutonomySettings(harness.resident.id, {
    ...harness.storage.getResidentAutonomySettings(harness.resident.id),
    enabled: true,
    conversation_id: autonomyConversation.id,
  });
  await harness.workStack.enqueue(harness.resident.id, {
    id: 'completed-turn-unsettled-work',
    type: 'intention',
    source_id: 'completed-turn-unsettled-source',
    payload: {
      title: 'Do not repeat completed inference',
      next_action: 'Settle the already completed attempt.',
      conversation_id: autonomyConversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const checkpointId = claimed.checkpoint_id;
  const created = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: autonomyConversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'completed-attempt-user', content: 'Original bounded work attempt.' },
  });
  harness.storage.startConversationTurn(created.turn.id);
  harness.storage.completeConversationTurn(created.turn.id, {
    id: 'completed-attempt-assistant',
    content: 'The original attempt completed before the scheduler settled its work item.',
  });

  let inferenceCalls = 0;
  harness.api.runtime = {
    isInitialized: true,
    async executeTurn() {
      inferenceCalls += 1;
      return { content: 'This must never be generated.' };
    },
  };
  const resumed = await harness.api.runAgencyCycle(harness.resident.id, { timeout: 1000 }, {
    idempotency_key: claimed.active_attempt_key,
    source: 'autonomy',
    work_item: claimed,
  });
  assert.equal(resumed.success, true);
  assert.equal(resumed.data.status, 'completed');
  assert.equal(resumed.data.turn.id, created.turn.id);
  assert.equal(inferenceCalls, 0, 'the existing completed turn must satisfy the attempt');

  const settled = await harness.workStack.settle(
    harness.resident.id, claimed.id, claimed.lease_id, 'completed',
    { turn_id: created.turn.id, status: 'completed' },
  );
  assert.equal(settled.success, true);
  assert.equal(harness.storage.getWorkCheckpoint(checkpointId).status, 'completed');
  assert.equal(harness.storage.getWorkCheckpoint(checkpointId).source_event_ids.includes(created.turn.id), true);
});


test('work-run interjections remain pending when a turn never reaches provider dispatch', async t => {
  const cases = [
    { name: 'not-dispatched', dispatchState: 'not_dispatched', turnStatus: 'cancelled', accepted: false },
    { name: 'accepted-then-failed', dispatchState: 'accepted', turnStatus: 'failed', accepted: true },
  ];

  for (const scenario of cases) {
    // Storage permits one work run per resident. Use an isolated resident
    // for each dispatch outcome so both cases exercise the real constraint.
    const harness = await createHarness(t);
    harness.api.runtime = { isInitialized: true };
    const run = harness.storage.createWorkRun({
      resident_id: harness.resident.id,
      conversation_id: harness.conversation.id,
      title: `Interjection dispatch ${scenario.name}`,
      objective: 'Verify owner guidance is consumed only after provider dispatch.',
      max_duration_ms: 60 * 60 * 1000,
    });
    const accepted = await harness.api.interjectResidentWorkRun(
      harness.resident.id,
      run.id,
      { content: `Guidance for ${scenario.name}` },
    );
    assert.equal(accepted.success, true);
    const [pending] = harness.storage.listPendingWorkRunInterjections(run.id);
    assert.ok(pending);

    harness.api.addConversationMessage = async (_conversationId, _message, options) => {
      const created = harness.storage.createConversationTurn({
        resident_id: harness.resident.id,
        conversation_id: harness.conversation.id,
        idempotency_key: options.idempotency_key,
        user_message: { id: `interjection-${scenario.name}-user`, content: 'Bounded slice' },
      });
      if (scenario.turnStatus === 'cancelled') {
        harness.storage.cancelConversationTurn(created.turn.id, 'Cancelled before provider dispatch.');
      } else {
        harness.storage.startConversationTurn(created.turn.id);
        harness.storage.failConversationTurn(created.turn.id, 'Provider failed after accepting the request.');
      }
      const turn = harness.storage.getConversationTurn(created.turn.id);
      return {
        success: true,
        data: {
          status: turn.status,
          turn,
          dispatch_state: scenario.dispatchState,
        },
      };
    };

    const result = await harness.api.runAgencyCycle(
      harness.resident.id,
      { timeout: 60_000 },
      {
        idempotency_key: `interjection-dispatch-${scenario.name}`,
        source: 'work_run',
        work_item: {
          id: `${run.id}:slice:1`,
          type: 'work_run',
          payload: {
            work_run_id: run.id,
            objective: run.objective,
            owner_interjections: [pending],
          },
        },
      },
    );
    assert.equal(result.success, true);
    const persisted = harness.storage.db.prepare(
      'SELECT status, delivered_turn_id FROM house_work_run_interjections WHERE id = :id',
    ).get({ ':id': pending.id });

    if (scenario.accepted) {
      assert.equal(persisted.status, 'delivered',
        'provider acceptance consumes guidance even if the turn later fails');
      assert.equal(persisted.delivered_turn_id, result.data.turn.id);
      assert.deepEqual(harness.storage.listPendingWorkRunInterjections(run.id), []);
    } else {
      assert.equal(persisted.status, 'pending',
        'a pre-dispatch cancellation must not consume owner guidance');
      assert.equal(persisted.delivered_turn_id, null);
      assert.equal(harness.storage.listPendingWorkRunInterjections(run.id)[0].id, pending.id);
    }
  }
});

test('owner interjections are durable and delivered to the next work-run slice', async t => {
  const harness = await createHarness(t);
  const run = harness.storage.createWorkRun({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    title: 'Investigate work-run continuity',
    objective: 'Trace the work-run scheduler and checkpoints.',
    max_duration_ms: 2 * 60 * 60 * 1000,
  });

  const accepted = await harness.api.interjectResidentWorkRun(
    harness.resident.id,
    run.id,
    { content: 'Please also inspect how recovery handles duplicate tool calls.' },
  );
  assert.equal(accepted.success, true);
  assert.equal(accepted.data.delivery, 'next_slice_boundary');
  assert.equal(accepted.data.current_slice, 'allowed_to_finish');
  const [pending] = harness.storage.listPendingWorkRunInterjections(run.id);
  assert.equal(pending.content, 'Please also inspect how recovery handles duplicate tool calls.');

  const turn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: 'interjection-delivery-turn',
    user_message: { id: 'interjection-delivery-turn', content: 'A bounded work slice' },
  });
  harness.storage.startConversationTurn(turn.turn.id);
  assert.equal(harness.storage.markWorkRunInterjectionsDelivered(
    run.id, [pending.id], turn.turn.id,
  ), 1);
  assert.deepEqual(harness.storage.listPendingWorkRunInterjections(run.id), []);
  const delivered = harness.storage.db.prepare(
    'SELECT status, delivered_turn_id FROM house_work_run_interjections WHERE id = :id',
  ).get({ ':id': pending.id });
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.delivered_turn_id, turn.turn.id);

  const rejected = await harness.api.interjectResidentWorkRun(
    harness.resident.id,
    run.id,
    { content: 'x'.repeat(2001) },
  );
  assert.equal(rejected.success, false);
});


test('completed legacy turns with migration-default unknown dispatch are not listed as uncertain providers', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation, api } = harness;

  const completed = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'legacy-completed-turn',
    user_message: { id: 'legacy-completed-turn', content: 'A completed historical turn.' },
  });
  storage.startConversationTurn(completed.turn.id);
  storage.completeConversationTurn(completed.turn.id, {
    id: 'legacy-completed-assistant',
    content: 'Completed successfully.',
  });

  const failedUncertain = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: 'legacy-failed-uncertain-turn',
    user_message: { id: 'legacy-failed-uncertain-turn', content: 'An interrupted historical turn.' },
  });
  storage.startConversationTurn(failedUncertain.turn.id);
  storage.failConversationTurn(
    failedUncertain.turn.id,
    'Inference was interrupted, but backend cancellation could not be confirmed',
  );

  const result = api.listResidentWorkRecovery(resident.id);
  assert.equal(result.success, true);
  assert.equal(
    result.data.provider_outcomes.some(record => record.turn_id === completed.turn.id),
    false,
    'a completed House turn is not a live provider uncertainty just because its old dispatch field defaults to unknown',
  );
  assert.equal(
    result.data.provider_outcomes.some(record => record.turn_id === failedUncertain.turn.id),
    true,
    'an explicit legacy backend-cancellation uncertainty remains visible for owner review',
  );
});


test('generic owner recovery excludes work-run checkpoints handled by long-running-work controls', async t => {
  const harness = await createHarness(t);
  const run = harness.storage.createWorkRun({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    title: 'A separately managed work run',
    objective: 'This checkpoint belongs to a work run and should not appear in generic interrupted work.',
    max_duration_ms: 60 * 60 * 1000,
  });
  await harness.workStack.enqueue(harness.resident.id, {
    id: `${run.id}:slice:1`,
    type: 'work_run',
    source_id: run.id,
    payload: {
      work_run_id: run.id,
      title: run.title,
      objective: run.objective,
      conversation_id: harness.conversation.id,
    },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  const turn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: claimed.active_attempt_key,
    user_message: { id: 'work-run-recovery-turn', content: 'A bounded work-run slice.' },
  }).turn;
  harness.storage.startConversationTurn(turn.id);
  harness.storage.failConversationTurn(turn.id, 'Simulated interrupted work-run slice');
  const settled = await harness.workStack.settle(
    harness.resident.id,
    claimed.id,
    claimed.lease_id,
    'failed',
    { turn_id: turn.id, error: 'Simulated interrupted work-run slice' },
  );
  assert.equal(settled.success, true);
  const checkpoint = harness.storage.getWorkCheckpoint(settled.item.checkpoint_id);
  assert.equal(checkpoint.status, 'interrupted');
  assert.equal(checkpoint.work_run_id, run.id);

  const genericRecovery = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.deepEqual(genericRecovery.data.items, []);
  assert.equal(
    harness.api.listResidentWorkRuns(harness.resident.id).data.runs.some(item => item.id === run.id),
    true,
    'the separate work-run workflow must continue to own this recovery case',
  );
});


test('owner recovery listing excludes completed, claimed, and pruned source items', async t => {
  const harness = await createHarness(t);
  const recoverable = await createInterruptedWork(harness);

  await harness.workStack.enqueue(harness.resident.id, {
    id: 'owner-completed-source-item',
    type: 'continuation',
    payload: { title: 'Already completed work' },
  });
  const completedClaim = await harness.workStack.claimNext(harness.resident.id);
  const completed = await harness.workStack.settle(
    harness.resident.id,
    completedClaim.id,
    completedClaim.lease_id,
    'completed',
    { turn_id: 'owner-completed-source-turn' },
  );
  assert.equal(completed.success, true);
  harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Stale interrupted copy of completed work',
    status: 'interrupted',
    work_item_id: completedClaim.id,
    associated_attempt_key: completedClaim.active_attempt_key,
  });

  await harness.workStack.enqueue(harness.resident.id, {
    id: 'owner-claimed-source-item',
    type: 'continuation',
    payload: { title: 'Work whose claim is still active' },
  });
  const claimed = await harness.workStack.claimNext(harness.resident.id);
  harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Stale interrupted copy of a claimed item',
    status: 'interrupted',
    work_item_id: claimed.id,
    associated_attempt_key: claimed.active_attempt_key,
  });

  harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Orphaned checkpoint whose source item was pruned',
    status: 'interrupted',
    work_item_id: 'owner-pruned-source-item',
  });

  const listed = harness.api.listResidentWorkRecovery(harness.resident.id);
  assert.equal(listed.success, true);
  assert.deepEqual(
    listed.data.items.map(item => item.checkpoint.id),
    [recoverable.checkpoint.id],
    'owner recovery should list only checkpoints whose source work item is recoverable',
  );
});


test('recovery selector keeps only the latest work-item attempt and ignores scheduled retries', () => {
  const residentId = 'retry-attempt-resident';
  const conversationId = 'retry-attempt-conversation';
  const turns = new Map([
    ['old-turn', {
      id: 'old-turn', resident_id: residentId, conversation_id: conversationId,
      idempotency_key: 'attempt-1', status: 'failed',
    }],
    ['latest-turn', {
      id: 'latest-turn', resident_id: residentId, conversation_id: conversationId,
      idempotency_key: 'attempt-2', status: 'failed',
    }],
  ]);
  const checkpoints = [
    {
      id: 'latest-checkpoint', resident_id: residentId,
      conversation_id: conversationId, work_item_id: 'retry-work-item',
      associated_attempt_key: 'attempt-2', source_turn_id: 'latest-turn',
      status: 'interrupted',
    },
    {
      id: 'old-checkpoint', resident_id: residentId,
      conversation_id: conversationId, work_item_id: 'retry-work-item',
      associated_attempt_key: 'attempt-1', source_turn_id: 'old-turn',
      status: 'interrupted',
    },
  ];
  const storage = {
    listWorkCheckpoints: () => checkpoints,
    getConversationTurn: id => turns.get(id) || null,
    getConversationTurnByIdempotencyKey: (_residentId, key) =>
      [...turns.values()].find(turn => turn.idempotency_key === key) || null,
  };
  const failedLifecycle = {
    recovered_checkpoint_ids: [],
    items: [{
      id: 'retry-work-item', status: 'failed',
      active_attempt_key: 'attempt-2', last_attempt_key: 'attempt-1',
    }],
  };
  const latestOnly = listResidentInterruptedWorkCheckpoints(
    storage, residentId, failedLifecycle,
  );
  assert.deepEqual(latestOnly.map(checkpoint => checkpoint.id), ['latest-checkpoint']);

  const scheduledRetry = listResidentInterruptedWorkCheckpoints(
    storage,
    residentId,
    {
      recovered_checkpoint_ids: [],
      items: [{
        id: 'retry-work-item', status: 'pending',
        active_attempt_key: null, last_attempt_key: 'attempt-1',
        available_at: '2026-12-13T10:00:00.000Z',
      }],
    },
  );
  assert.deepEqual(scheduledRetry, [], 'a scheduled safe retry is not an interrupted-work recovery candidate');
});


test('owner cannot directly continue an obsolete checkpoint from an earlier retry attempt', async t => {
  const harness = await createHarness(t);
  const latest = await createInterruptedWork(harness);
  await harness.workStack.setOwnerPaused(harness.resident.id, true, 'owner_review');

  const oldTurn = harness.storage.createConversationTurn({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    idempotency_key: 'older-work-attempt-key',
    user_message: { id: 'older-attempt-user', content: 'An older attempt of the same work item.' },
  }).turn;
  harness.storage.startConversationTurn(oldTurn.id);
  harness.storage.failConversationTurn(oldTurn.id, 'An earlier attempt failed safely');

  const oldCheckpoint = harness.storage.createWorkCheckpoint({
    resident_id: harness.resident.id,
    conversation_id: harness.conversation.id,
    intent: 'Obsolete checkpoint from the first attempt',
    next_action: 'This must not be continued.',
    status: 'interrupted',
    work_item_id: latest.item.id,
    active_attempt_key: 'older-work-attempt-key',
    associated_attempt_key: 'older-work-attempt-key',
    source_turn_id: oldTurn.id,
  });
  const before = harness.workStack.list(harness.resident.id).items.length;
  const result = await harness.api.continueResidentWorkFromCheckpoint(
    harness.resident.id,
    oldCheckpoint.id,
    { owner_note: 'Do not continue an older attempt.' },
  );

  assert.equal(result.success, false);
  assert.equal(result.code, 'WORK_RECOVERY_BLOCKED');
  assert.ok(result.data.blockers.some(message => /newer work-item attempt/i.test(message)));
  assert.equal(harness.workStack.list(harness.resident.id).items.length, before);
});


test('scheduler-generated resume-awake checkpoints close only when their exact attempt created no turn', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation } = harness;
  const autoAttemptKey = 'lifecycle:recovery-resident:resume-awake:attempt:1';
  const autoWorkItem = {
    id: 'resume-awake:recovery-resident:2026-12-15T23:23:26.016Z',
    type: 'self_directed',
    source_id: 'resume-awake:recovery-resident:2026-12-15T23:23:26.016Z',
    status: 'failed',
    active_attempt_key: autoAttemptKey,
    last_attempt_key: autoAttemptKey,
    payload: { reason: 'resume_awake_lifecycle' },
  };
  const autoCheckpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Resume awake resident lifecycle',
    next_action: 'Continue the resident after House restart.',
    status: 'interrupted',
    work_item_id: autoWorkItem.id,
    active_attempt_key: autoAttemptKey,
    associated_attempt_key: autoAttemptKey,
    source_event_ids: [autoWorkItem.id],
  });

  const ordinaryAttemptKey = 'lifecycle:recovery-resident:ordinary:attempt:1';
  const ordinaryWorkItem = {
    id: 'self-directed:resident-requested-work',
    type: 'self_directed',
    status: 'failed',
    active_attempt_key: ordinaryAttemptKey,
    last_attempt_key: ordinaryAttemptKey,
    payload: { reason: 'resident_requested_work' },
  };
  const ordinaryCheckpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Preserve ordinary interrupted work',
    next_action: 'Review the work before continuing.',
    status: 'interrupted',
    work_item_id: ordinaryWorkItem.id,
    active_attempt_key: ordinaryAttemptKey,
    associated_attempt_key: ordinaryAttemptKey,
    source_event_ids: [],
  });

  const lifecycle = {
    mode: 'awake',
    items: [autoWorkItem, ordinaryWorkItem],
    recovered_checkpoint_ids: [],
  };
  const closed = reconcileOrphanedAutoResumeCheckpoints(storage, resident.id, lifecycle);

  assert.deepEqual(closed, [autoCheckpoint.id]);
  const closedCheckpoint = storage.getWorkCheckpoint(autoCheckpoint.id);
  assert.equal(closedCheckpoint.status, 'abandoned');
  assert.equal(closedCheckpoint.next_action, null);
  assert.ok(closedCheckpoint.completed_steps.some(step =>
    step.includes('exact work attempt never created a House turn')
  ));
  assert.equal(storage.getWorkCheckpoint(ordinaryCheckpoint.id).status, 'interrupted');

  const visible = listResidentInterruptedWorkCheckpoints(storage, resident.id, lifecycle);
  assert.deepEqual(visible.map(checkpoint => checkpoint.id), [ordinaryCheckpoint.id]);
});

test('owner recovery listing reconciles a real orphaned resume-awake work item', async t => {
  const harness = await createHarness(t);
  const { storage, resident, api, workStack } = harness;
  const autoId = 'resume-awake:recovery-resident:2026-12-15T23:26:00.000Z';
  const ordinaryId = 'self-directed:resident-requested-work';
  await workStack.enqueue(resident.id, {
    id: autoId,
    type: 'self_directed',
    source_id: autoId,
    priority: 5,
    payload: { reason: 'resume_awake_lifecycle' },
  });
  await workStack.enqueue(resident.id, {
    id: ordinaryId,
    type: 'self_directed',
    source_id: ordinaryId,
    priority: 3,
    payload: { reason: 'resident_requested_work' },
  });

  const autoClaim = await workStack.claimNext(resident.id);
  assert.equal(autoClaim.id, autoId);
  await workStack.settle(resident.id, autoClaim.id, autoClaim.lease_id, 'failed', {
    error: 'The scheduler attempt ended before a House turn was created.',
  });
  const ordinaryClaim = await workStack.claimNext(resident.id);
  assert.equal(ordinaryClaim.id, ordinaryId);
  await workStack.settle(resident.id, ordinaryClaim.id, ordinaryClaim.lease_id, 'failed', {
    error: 'Ordinary resident work was interrupted.',
  });

  const autoCheckpoint = storage.getLatestWorkCheckpointForWorkItem(resident.id, autoId);
  const ordinaryCheckpoint = storage.getLatestWorkCheckpointForWorkItem(resident.id, ordinaryId);
  assert.equal(autoCheckpoint.status, 'interrupted');
  assert.deepEqual(autoCheckpoint.source_event_ids, [autoId]);
  assert.equal(autoCheckpoint.source_turn_id, null);
  assert.equal(ordinaryCheckpoint.status, 'interrupted');

  const recovery = api.listResidentWorkRecovery(resident.id);
  assert.equal(recovery.success, true);
  assert.deepEqual(recovery.data.items.map(item => item.checkpoint.id), [ordinaryCheckpoint.id]);
  assert.equal(storage.getWorkCheckpoint(autoCheckpoint.id).status, 'abandoned');
  assert.equal(storage.getWorkCheckpoint(ordinaryCheckpoint.id).status, 'interrupted');
});

test('orphaned resume-awake checkpoints remain reviewable when their exact turn exists or provenance is ambiguous', async t => {
  const harness = await createHarness(t);
  const { storage, resident, conversation } = harness;
  const attemptKey = 'lifecycle:recovery-resident:resume-awake:attempt:with-turn';
  const workItem = {
    id: 'resume-awake:recovery-resident:2026-12-15T23:24:00.000Z',
    type: 'self_directed',
    source_id: 'resume-awake:recovery-resident:2026-12-15T23:24:00.000Z',
    status: 'failed',
    active_attempt_key: attemptKey,
    last_attempt_key: attemptKey,
    payload: { reason: 'resume_awake_lifecycle' },
  };
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Keep a real originating turn visible',
    next_action: 'Wait for its real outcome.',
    status: 'interrupted',
    work_item_id: workItem.id,
    active_attempt_key: attemptKey,
    associated_attempt_key: attemptKey,
    source_event_ids: [],
  });
  const turn = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: attemptKey,
    user_message: { id: 'resume-awake-turn-user-message', content: 'A real turn exists.' },
  });

  const ambiguousAttemptKey = 'lifecycle:recovery-resident:resume-awake:attempt:ambiguous';
  const ambiguousItem = {
    id: 'resume-awake:recovery-resident:2026-12-15T23:25:00.000Z',
    type: 'self_directed',
    source_id: 'resume-awake:recovery-resident:2026-12-15T23:25:00.000Z',
    status: 'failed',
    active_attempt_key: ambiguousAttemptKey,
    last_attempt_key: ambiguousAttemptKey,
    payload: { reason: 'resume_awake_lifecycle' },
  };
  const ambiguousCheckpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Preserve checkpoint with unexplained source provenance',
    next_action: 'Review the original work.',
    status: 'interrupted',
    work_item_id: ambiguousItem.id,
    active_attempt_key: ambiguousAttemptKey,
    associated_attempt_key: ambiguousAttemptKey,
    source_event_ids: [ambiguousItem.id, 'conversation:unverified-source'],
  });
  const quarantinedAttemptKey = 'lifecycle:recovery-resident:resume-awake:attempt:lane-quarantined';
  const quarantinedItem = {
    id: 'resume-awake:recovery-resident:2026-12-15T23:27:00.000Z',
    type: 'self_directed',
    source_id: 'resume-awake:recovery-resident:2026-12-15T23:27:00.000Z',
    status: 'failed',
    active_attempt_key: quarantinedAttemptKey,
    last_attempt_key: quarantinedAttemptKey,
    payload: { reason: 'resume_awake_lifecycle' },
  };
  const quarantinedTurnResult = storage.createConversationTurn({
    resident_id: resident.id,
    conversation_id: conversation.id,
    idempotency_key: quarantinedAttemptKey,
    user_message: { id: 'resume-awake-lane-user-message', content: 'The provider lane was quarantined before dispatch.' },
  });
  const quarantinedTurn = storage.failConversationTurn(
    quarantinedTurnResult.turn.id,
    'This provider/model lane is isolated because a previous inference outcome is uncertain.',
  );
  quarantinedItem.result = {
    turn_id: quarantinedTurn.id,
    status: 'failed',
    error_code: 'inference_provider_model_quarantined',
    dispatch_state: 'not_dispatched',
  };
  const quarantinedCheckpoint = storage.createWorkCheckpoint({
    resident_id: resident.id,
    conversation_id: conversation.id,
    intent: 'Resume the resident after its provider lane becomes available',
    next_action: 'Retry the resident wake when the provider/model lane is available.',
    status: 'interrupted',
    work_item_id: quarantinedItem.id,
    active_attempt_key: quarantinedAttemptKey,
    associated_attempt_key: quarantinedAttemptKey,
    source_turn_id: quarantinedTurn.id,
    source_event_ids: [quarantinedItem.id, quarantinedTurn.id],
  });

  const lifecycle = {
    mode: 'awake',
    items: [workItem, ambiguousItem, quarantinedItem],
    recovered_checkpoint_ids: [],
  };

  assert.deepEqual(
    reconcileOrphanedAutoResumeCheckpoints(storage, resident.id, lifecycle),
    [quarantinedCheckpoint.id],
  );
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted');
  assert.equal(storage.getConversationTurn(turn.turn.id).status, 'pending');
  assert.equal(storage.getWorkCheckpoint(quarantinedCheckpoint.id).status, 'abandoned');
  assert.match(storage.getWorkCheckpoint(quarantinedCheckpoint.id).completed_steps.join(' '), /quarantined provider\/model lane before dispatch/);
  assert.equal(storage.getConversationTurn(quarantinedTurn.id).status, 'failed',
    'checkpoint cleanup never changes the original turn or clears its global provider-lane quarantine');
  assert.deepEqual(storage.listProviderAttempts({ turn_id: quarantinedTurn.id }), []);
  assert.equal(storage.getWorkCheckpoint(ambiguousCheckpoint.id).status, 'interrupted');
});
