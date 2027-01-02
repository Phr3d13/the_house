import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../src/storage/index.js';
import { HouseAPI } from '../src/api/v1.js';
import { InferenceScheduler } from '../src/inference/inference-scheduler.js';
import { HouseTurnCoordinator } from '../src/turn/turn-coordinator.js';
import { DATABASE_MIGRATIONS } from '../src/storage/schema.js';

async function createFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'house-turns-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  await storage.initialize();
  storage.createResident({ id: 'resident-turn-test', name: 'Turn Test', system_prompt: 'Test resident', state: {} });
  storage.createConversation({ id: 'conversation-turn-test', resident_id: 'resident-turn-test' });
  t.after(async () => { await storage.close(); await rm(dir, { recursive: true, force: true }); });
  return storage;
}

test('room conversation attention work prompts contain real line breaks', async t => {
  const storage = await createFixture(t);
  const prompts = [];
  const runtime = {
    isInitialized: true,
    adapterId: 'test-adapter',
    activeSessions: new Map([['resident-turn-test', {}]]),
    async executeTurn(request) {
      prompts.push(request.input.content);
      return { content: 'There is nothing useful for me to add right now.' };
    },
  };
  const api = new HouseAPI(storage, {
    runtime,
    turnCoordinator: {
      async runTurn(_request, operation) {
        return operation({});
      },
    },
  });
  const result = await api.runAgencyCycle('resident-turn-test', {}, {
    idempotency_key: 'room-attention-prompt-newlines',
    source: 'autonomy',
    wake_reason: 'work:room_conversation_attention',
    work_item: {
      id: 'room-conversation-attention:follow-test:1',
      type: 'room_conversation_attention',
      payload: {
        candidate_id: 'follow-test',
        generation: 1,
        conversation_id: 'room-conversation-test',
        room_id: 'room-test',
        latest_message_id: 'room-message-test',
        message_count: 2,
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(
    'CONVERSATION ID: room-conversation-test\nROOM ID: room-test',
  ), 'room attention fields should be separated by actual line breaks');
  assert.doesNotMatch(prompts[0], /CONVERSATION ID: room-conversation-test\\nROOM ID: room-test/,
    'literal backslash-n sequences must not reach the resident prompt');
});

test('conversation turn persistence is atomic, idempotent, and terminally recorded', async (t) => {
  const storage = await createFixture(t);
  const input = {
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'client-turn-001',
    user_message: { id: 'user-turn-001', content: 'Hello', metadata: { source: 'test' } },
  };
  const first = storage.createConversationTurn(input);
  assert.equal(first.created, true);
  assert.equal(first.turn.status, 'pending');
  assert.equal(first.user_message.content, 'Hello');

  const retry = storage.createConversationTurn({
    ...input,
    user_message: { id: 'different-retry-id', content: 'Hello', metadata: { source: 'retry' } },
  });
  assert.equal(retry.created, false);
  assert.equal(retry.turn.id, first.turn.id);
  assert.equal(storage.listConversationMessages('conversation-turn-test').length, 1);

  assert.throws(() => storage.createConversationTurn({
    ...input, user_message: { id: 'different-content-id', content: 'Different payload' },
  }), /Idempotency key was already used/);

  const started = storage.startConversationTurn(first.turn.id);
  assert.equal(started.started, true);
  assert.equal(storage.startConversationTurn(first.turn.id).started, false);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 1);
  assert.deepEqual(
    storage.listActiveConversationTurns('conversation-turn-test').map(turn => turn.id),
    [first.turn.id],
  );

  const completed = storage.completeConversationTurn(first.turn.id, {
    id: 'assistant-turn-001', content: 'Hello back', metadata: { reply_to_message_id: 'user-turn-001' },
  });
  assert.equal(completed.turn.status, 'completed');
  assert.equal(completed.turn.assistant_message_id, 'assistant-turn-001');
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 2);
  assert.equal(storage.listConversationMessages('conversation-turn-test').length, 2);
  assert.equal(storage.getConversationTurn(first.turn.id).status, 'completed');
  assert.equal(storage.listConversationPartialTurns('conversation-turn-test').length, 0);
});

test('conversation idempotency rejects a different image attachment under the same key', async t => {
  const storage = await createFixture(t);
  const firstImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
  const sameImage = Buffer.from(firstImage);
  const differentImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03, 0x04]);
  const base = {
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'image-idempotency-key',
    user_message: { id: 'image-turn-first', content: 'Inspect this.' },
  };
  const first = storage.createConversationTurn({
    ...base,
    attachments: [{ id: 'attachment-first', mime_type: 'image/png', data: firstImage }],
  });
  const samePayloadRetry = storage.createConversationTurn({
    ...base,
    user_message: { id: 'image-turn-retry', content: 'Inspect this.' },
    attachments: [{ id: 'attachment-retry', mime_type: 'image/png', data: sameImage }],
  });
  assert.equal(samePayloadRetry.created, false);
  assert.equal(samePayloadRetry.turn.id, first.turn.id);
  assert.throws(() => storage.createConversationTurn({
    ...base,
    user_message: { id: 'image-turn-different', content: 'Inspect this.' },
    attachments: [{ id: 'attachment-different', mime_type: 'image/png', data: differentImage }],
  }), /different conversation turn or attachment set/);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 1);
});

test('oversized native tool results are journaled as bounded previews without stranding execution', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'oversized-tool-result',
    user_message: { id: 'oversized-tool-result-user', content: 'Read a large result' },
  });
  storage.startConversationTurn(created.turn.id);
  const call = {
    turn_id: created.turn.id,
    call_id: 'large-result-call',
    capability: 'house_workspace_read',
    arguments: { path: 'large-output.txt' },
  };
  storage.recordConversationTurnToolCall({ ...call, status: 'requested' });
  storage.recordConversationTurnToolCall({ ...call, status: 'executing' });
  const fullResult = { success: true, data: { content: 'x'.repeat(24000) } };
  const recorded = storage.recordConversationTurnToolCall({
    ...call,
    status: 'succeeded',
    result: fullResult,
  });

  assert.equal(recorded.status, 'succeeded');
  assert.equal(recorded.result._house_journal_truncated, true);
  assert.equal(recorded.result.success, true);
  assert.ok(recorded.result.original_length > 16384);
  assert.ok(recorded.result.preview.length > 0);
  assert.ok(JSON.stringify(recorded.result).length <= 16384);
  assert.throws(() => storage.recordConversationTurnToolCall({
    ...call,
    call_id: 'oversized-arguments-call',
    arguments: { content: 'x'.repeat(17000) },
    status: 'requested',
  }), /arguments exceed the 16KB limit/);
});

test('native tool journal records a conclusive pre-execution block after admission begins', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'not-executed-after-admission',
    user_message: { id: 'not-executed-after-admission-user', content: 'Run a capability' },
  });
  storage.startConversationTurn(created.turn.id);
  const call = {
    turn_id: created.turn.id,
    call_id: 'revoked-during-admission-call',
    capability: 'house_create_goal',
    arguments: { title: 'Must not be created' },
  };

  storage.recordConversationTurnToolCall({ ...call, status: 'requested' });
  storage.recordConversationTurnToolCall({ ...call, status: 'executing' });
  const outcome = {
    success: false,
    error: 'Resident capability has been revoked: house_create_goal',
    not_executed: true,
  };
  const recorded = storage.recordConversationTurnToolCall({
    ...call,
    status: 'not_executed',
    result: outcome,
    error: outcome.error,
  });

  assert.equal(recorded.status, 'not_executed');
  assert.equal(recorded.result.not_executed, true);
  assert.match(recorded.error, /revoked/);
  assert.throws(() => storage.recordConversationTurnToolCall({
    ...call,
    status: 'not_executed',
    result: outcome,
    error: outcome.error,
  }), /Invalid native tool journal transition/);
});

test('live capability outcomes settle journal calls provisionally closed by provider uncertainty', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'late-capability-outcome',
    user_message: { id: 'late-capability-outcome-user', content: 'Run a capability' },
  });
  storage.startConversationTurn(created.turn.id);

  const executingCall = {
    turn_id: created.turn.id,
    call_id: 'late-not-executed-call',
    capability: 'house_create_goal',
    arguments: { title: 'Must not be created' },
  };
  storage.recordConversationTurnToolCall({ ...executingCall, status: 'requested' });
  storage.recordConversationTurnToolCall({ ...executingCall, status: 'executing' });
  storage.markConversationTurnUncertain(created.turn.id, 'Provider cancellation was not confirmed');

  assert.equal(
    storage.getConversationTurnToolCall(created.turn.id, executingCall.call_id).status,
    'uncertain',
  );
  const notExecutedResult = {
    success: false,
    error: 'Turn cancellation was observed before the capability crossed its execution boundary.',
    not_executed: true,
  };
  const settledNotExecuted = storage.recordConversationTurnToolCall({
    ...executingCall,
    status: 'not_executed',
    result: notExecutedResult,
    error: notExecutedResult.error,
  });
  assert.equal(settledNotExecuted.status, 'not_executed');
  assert.deepEqual(settledNotExecuted.result, notExecutedResult);
  assert.equal(settledNotExecuted.error, notExecutedResult.error);

  const pendingCall = {
    ...executingCall,
    call_id: 'late-pending-not-executed-call',
    arguments: { title: 'Also must not be created' },
  };
  storage.recordConversationTurnToolCall({ ...pendingCall, status: 'requested' });
  storage.markConversationTurnUncertain(created.turn.id, 'Provider cancellation was not confirmed again');
  assert.equal(
    storage.getConversationTurnToolCall(created.turn.id, pendingCall.call_id).status,
    'not_executed',
  );
  const settledPending = storage.recordConversationTurnToolCall({
    ...pendingCall,
    status: 'not_executed',
    result: notExecutedResult,
    error: notExecutedResult.error,
  });
  assert.equal(settledPending.status, 'not_executed');
  assert.deepEqual(settledPending.result, notExecutedResult);
  assert.equal(settledPending.error, notExecutedResult.error);

  const completedCall = {
    ...executingCall,
    call_id: 'late-succeeded-call',
    arguments: { title: 'Created before the interruption was recognized' },
  };
  storage.recordConversationTurnToolCall({ ...completedCall, status: 'requested' });
  storage.recordConversationTurnToolCall({ ...completedCall, status: 'executing' });
  storage.markConversationTurnUncertain(created.turn.id, 'Provider cancellation was not confirmed a third time');
  const succeededResult = { success: true, data: { id: 'goal-created-before-interruption' } };
  const settledSucceeded = storage.recordConversationTurnToolCall({
    ...completedCall,
    status: 'succeeded',
    result: succeededResult,
  });
  assert.equal(settledSucceeded.status, 'succeeded');
  assert.deepEqual(settledSucceeded.result, succeededResult);
  assert.equal(settledSucceeded.error, null);
});

test('pending and running turns can be explicitly recovered as interrupted', async (t) => {
  const storage = await createFixture(t);
  const pending = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'pending-turn',
    user_message: { id: 'pending-user-message', content: 'Not started' },
  });
  const running = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'running-turn',
    user_message: { id: 'running-user-message', content: 'Interrupted while running' },
  });
  storage.startConversationTurn(running.turn.id);
  storage.markConversationTurnRuntimeStarting(running.turn.id);
  assert.equal(storage.recoverInterruptedConversationTurns(), 2);
  assert.equal(storage.getConversationTurn(pending.turn.id).status, 'interrupted');
  assert.equal(storage.getConversationTurn(running.turn.id).status, 'interrupted');
  assert.match(storage.getConversationTurn(running.turn.id).error, /Server restarted/);
  const safetyHold = storage.getResidentAutonomySettings('resident-turn-test');
  assert.equal(safetyHold.lifecycle.mode, 'asleep');
  assert.equal(safetyHold.lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(safetyHold.last_status, 'blocked_uncertain');
  assert.equal(safetyHold.next_wake_at, null);
  assert.equal(storage.recoverInterruptedConversationTurns(), 0);
});

test('running turns still in House admission recover without a provider safety hold', async t => {
  const storage = await createFixture(t);
  const running = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'queued-running-turn',
    user_message: { id: 'queued-running-user-message', content: 'Waiting for a House slot' },
  });
  storage.startConversationTurn(running.turn.id);

  assert.equal(storage.getConversationTurn(running.turn.id).dispatch_state, 'not_dispatched');
  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  const recovered = storage.getConversationTurn(running.turn.id);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.dispatch_state, 'not_dispatched');
  assert.notEqual(
    storage.getResidentAutonomySettings('resident-turn-test').lifecycle?.reason,
    'provider_outcome_uncertain',
  );
});

test('restart recovery marks active work checkpoints interrupted for affected conversations', async t => {
  const storage = await createFixture(t);
  const unrelated = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    intent: 'Unrelated resident-owned work',
    next_action: 'Continue independently.',
  });
  const turn = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'checkpoint-recovery-turn',
    user_message: { id: 'checkpoint-recovery-user', content: 'Continue this work' },
  });
  storage.startConversationTurn(turn.turn.id);
  const checkpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    source_turn_id: turn.turn.id,
    intent: 'Investigate the interrupted work',
    completed_steps: ['Read the relevant implementation'],
    findings: ['The recovery path did not update checkpoint status'],
    unresolved_questions: ['Does the next step remain safe?'],
    next_action: 'Resume by verifying the current implementation.',
  });

  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted');
  assert.equal(storage.getWorkCheckpoint(unrelated.id).status, 'active');
  assert.equal(storage.recoverInterruptedConversationTurns(), 0);
  assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted');
});

test('a failed turn remains durable and cannot be restarted by a retry', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'failed-turn',
    user_message: { id: 'failed-user-message', content: 'Fail safely' },
  });
  storage.startConversationTurn(created.turn.id);
  const failed = storage.failConversationTurn(created.turn.id, 'Runtime unavailable');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Runtime unavailable');
  assert.equal(storage.startConversationTurn(created.turn.id).started, false);
});

test('uncertain runtime outcomes remain unresolved until startup reconciliation', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'uncertain-restart-turn',
    user_message: { id: 'uncertain-restart-user', content: 'Runtime may still be processing' },
  });
  storage.startConversationTurn(created.turn.id);
  const exactTurnCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    source_turn_id: created.turn.id,
    intent: 'Exact source-turn checkpoint',
  });
  const exactAttemptCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    work_item_id: 'uncertain-attempt-work',
    active_attempt_key: created.turn.idempotency_key,
    intent: 'Exact active-attempt checkpoint',
  });
  const exactAssociatedAttemptCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    work_item_id: 'uncertain-associated-attempt-work',
    associated_attempt_key: created.turn.idempotency_key,
    intent: 'Exact associated-attempt checkpoint',
  });
  const legacySourceEventCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    source_event_ids: [created.turn.id],
    intent: 'Legacy exact source-event checkpoint',
  });
  const unrelatedCheckpoint = storage.createWorkCheckpoint({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    intent: 'Unrelated checkpoint in the same conversation',
  });
  const uncertain = storage.markConversationTurnUncertain(
    created.turn.id,
    'Stream disconnected; cancellation was not confirmed. Observed runtime run IDs: run-123.',
  );
  assert.equal(uncertain.status, 'running');
  assert.match(uncertain.error, /run-123/);
  for (const checkpoint of [
    exactTurnCheckpoint,
    exactAttemptCheckpoint,
    exactAssociatedAttemptCheckpoint,
    legacySourceEventCheckpoint,
  ]) {
    assert.equal(storage.getWorkCheckpoint(checkpoint.id).status, 'interrupted', checkpoint.intent);
  }
  assert.equal(
    storage.getWorkCheckpoint(unrelatedCheckpoint.id).status,
    'active',
    'uncertainty for one turn must not interrupt unrelated work in the same conversation',
  );
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 1);
  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  const recovered = storage.getConversationTurn(created.turn.id);
  assert.equal(recovered.status, 'interrupted');
  assert.match(recovered.error, /run-123/);
  const safetyHold = storage.getResidentAutonomySettings('resident-turn-test');
  assert.equal(safetyHold.lifecycle.reason, 'provider_outcome_uncertain');
  assert.equal(safetyHold.last_status, 'blocked_uncertain');
});


test('resident-scoped active turn lookup includes uncertain running turns', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'resident-active-uncertain',
    user_message: { id: 'resident-active-uncertain-message', content: 'Keep resident history' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.markConversationTurnUncertain(created.turn.id, 'Backend cancellation was not confirmed');
  const active = storage.listActiveConversationTurnsForResident('resident-turn-test');
  assert.equal(active.length, 1);
  assert.equal(active[0].id, created.turn.id);
  assert.equal(active[0].status, 'running');
  assert.match(active[0].error, /not confirmed/);
});

test('owner cancellation is scoped to the conversation and persists a cancelled terminal state', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'owner-cancel-turn',
    user_message: { id: 'owner-cancel-message', content: 'A long-running request' },
  });
  storage.startConversationTurn(created.turn.id);

  let cancellationCall = null;
  const events = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      async cancelResidentTurn(residentId, requestId) {
        cancellationCall = { residentId, requestId };
        return { cancelled: true, requestId };
      },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.cancelConversationTurn('conversation-turn-test', created.turn.id);
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'cancelled');
  assert.equal(result.data.turn.status, 'cancelled');
  assert.deepEqual(events.map(event => event.type), ['turn.cancelled']);
  assert.equal(events[0].source.kind, 'house');
  assert.deepEqual(cancellationCall, {
    residentId: 'resident-turn-test',
    requestId: created.turn.id,
  });
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0);
  assert.equal(storage.startConversationTurn(created.turn.id).started, false);
});

test('unconfirmed runtime cancellation leaves the durable turn running', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'owner-cancel-unconfirmed',
    user_message: { id: 'owner-cancel-unconfirmed-message', content: 'Do not falsely mark stopped' },
  });
  storage.startConversationTurn(created.turn.id);

  const api = new HouseAPI(storage, {
    runtime: {
      async cancelResidentTurn() {
        return { cancelled: false, reason: 'Backend did not confirm cancellation' };
      },
    },
  });
  const result = await api.cancelConversationTurn('conversation-turn-test', created.turn.id);
  assert.equal(result.success, false);
  assert.equal(storage.getConversationTurn(created.turn.id).status, 'running');
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 1);
});

test('owner cancellation cannot target a turn belonging to another conversation', async (t) => {
  const storage = await createFixture(t);
  const otherConversation = storage.createConversation({
    id: 'another-conversation',
    resident_id: 'resident-turn-test',
  });
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: otherConversation.id,
    idempotency_key: 'cross-conversation-cancel',
    user_message: { id: 'cross-conversation-cancel-message', content: 'Keep conversation boundaries' },
  });
  storage.startConversationTurn(created.turn.id);

  let runtimeCalled = false;
  const api = new HouseAPI(storage, {
    runtime: { async cancelResidentTurn() { runtimeCalled = true; return { cancelled: true }; } },
  });
  const result = await api.cancelConversationTurn('conversation-turn-test', created.turn.id);
  assert.equal(result.success, false);
  assert.equal(result.code, 'TURN_NOT_FOUND');
  assert.equal(runtimeCalled, false);
  assert.equal(storage.getConversationTurn(created.turn.id).status, 'running');
});


test('owner can cancel a pending turn without calling the runtime', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'owner-cancel-pending-turn',
    user_message: { id: 'owner-cancel-pending-message', content: 'Cancel before dispatch' },
  });

  let runtimeCalled = false;
  const events = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      async cancelResidentTurn() {
        runtimeCalled = true;
        return { cancelled: true };
      },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.cancelConversationTurn('conversation-turn-test', created.turn.id);
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'cancelled');
  assert.equal(result.data.turn.status, 'cancelled');
  assert.match(result.data.turn.error, /before runtime dispatch/);
  assert.deepEqual(events.map(event => event.type), ['turn.cancelled']);
  assert.equal(events[0].source.kind, 'house');
  assert.equal(runtimeCalled, false);
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0);
});


test('House API owns canonical turn lifecycle events around adapter execution', async (t) => {
  const storage = await createFixture(t);
  const events = [];
  let checkpointAtPublish = null;
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn(request) {
        await request.event_reporter('assistant.content.delta', { text: 'Hello back' });
        return { content: 'Hello back', adapter_metadata: { opaque: true } };
      },
    },
    eventBus: {
      async publish(event) {
        events.push(event);
        if (event.type === 'assistant.content.delta') {
          checkpointAtPublish = storage.getConversationTurn(event.turn_id).stream_content;
        }
      },
    },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Hello',
  }, { idempotency_key: 'house-event-lifecycle' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycleEvents = events;
  assert.equal(events.some(event => event.data?.timer_tick === true), false,
    'elapsed display updates must not create durable House heartbeat events');
  assert.deepEqual(lifecycleEvents.map(event => event.type), [
    'turn.started',
    'turn.progress',
    'turn.progress',
    'assistant.content.delta',
    'turn.completed',
  ]);
  assert.ok(events.every((event, index) => event.sequence === index + 1),
    'House lifecycle events must remain in the ordered turn event sequence');
  assert.equal(events[0].type, 'turn.started');
  assert.equal(events[0].data.user_message.id, result.data.user_message.id);
  assert.equal(events[0].data.user_message.content, 'Hello');
  const preparationProgress = events.find(event =>
    event.type === 'turn.progress' && event.data?.turn_status === 'running' &&
    event.data?.status === 'preparing_resident_runtime');
  assert.ok(preparationProgress, 'progress phase must remain distinct from canonical turn state');
  assert.equal(checkpointAtPublish, 'Hello back');
  const completedTurn = storage.getConversationTurn(result.data.turn.id);
  assert.equal(completedTurn.stream_content, '');
  assert.ok(completedTurn.started_at);
  assert.ok(completedTurn.finished_at);
  assert.equal(events.at(-1).data.assistant_message_id, completedTurn.assistant_message_id);
  assert.equal(events.at(-1).data.finished_at, completedTurn.finished_at);
  assert.ok(Number.isFinite(events.at(-1).data.elapsed_ms));
  const timing = api.getConversationState('conversation-turn-test').data.turn_timings
    .find(item => item.user_message_id === result.data.user_message.id);
  assert.equal(timing.status, 'completed');
  assert.equal(timing.assistant_message_id, completedTurn.assistant_message_id);
  assert.equal(timing.finished_at, completedTurn.finished_at);
  assert.ok(Number.isFinite(timing.elapsed_ms));
  assert.ok(events.every(event =>
    event.turn_id === result.data.turn.id &&
    event.resident_id === 'resident-turn-test' &&
    (event.type === 'assistant.content.delta' ? event.source.kind === 'runtime_adapter' : event.source.kind === 'house')
  ));
});


test('ordinary owner conversations do not enqueue autonomous follow-through without interrupted work', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', {
    ...current,
    enabled: true,
    next_wake_at: null,
  });
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        return { content: 'I handled the owner message in the direct conversation.' };
      },
    },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'A normal owner message with no active interrupted work.',
  }, { idempotency_key: 'owner-message-no-followthrough' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.items.some(item => item.type === 'owner_message'), false,
    'the direct owner conversation is already durable; do not add redundant lifecycle work');
  assert.equal(lifecycle.items.some(item =>
    item.type === 'continuation' && item.payload?.reason === 'owner_turn_completed'), false);
});

test('owner conversation preserves follow-through when it interrupts a claimed work slice', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', {
    ...current,
    enabled: true,
    next_wake_at: null,
  });
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        return { content: 'I have acknowledged the interruption and answered the owner.' };
      },
    },
  });
  const work = await api.workStack.enqueue('resident-turn-test', {
    id: 'active-resident-work',
    type: 'intention',
    payload: { title: 'Existing intention', next_action: 'Continue the existing task.' },
  });
  const claimed = await api.workStack.claimNext('resident-turn-test');
  assert.equal(claimed.id, work.item.id);

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please handle this before continuing your current task.',
  }, { idempotency_key: 'owner-message-interrupts-work' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  const ownerMessage = lifecycle.items.find(item => item.id === `owner-message:${result.data.turn.id}`);
  assert.ok(ownerMessage);
  assert.equal(ownerMessage.status, 'completed');
  const continuation = lifecycle.items.find(item =>
    item.id === `continuation:owner-turn:${result.data.turn.id}`);
  assert.ok(continuation);
  assert.equal(continuation.status, 'pending');
  assert.equal(continuation.payload.interrupted_work_item_id, claimed.id);
  assert.equal(continuation.payload.reason, 'owner_turn_completed');
});

test('a new owner message wakes a resident who was already in legacy resident rest', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', { ...current, enabled: true, next_wake_at: null });
  const wakeRequests = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() { return { content: 'I have heard you and answered.' }; },
    },
    humanInteractionRegistry: {
      hasActiveForResident: () => true,
    },
    autonomyScheduler: {
      // Model the scheduler deferring while a human chat lease is active.
      wakeResident(residentId, options) { wakeRequests.push({ residentId, options }); return false; },
    },
  });

  // Simulate a resident already persisted in the old open-ended rest shape:
  // asleep + resident_rest, without depending on a post-fix rest write.
  await api.workStack.setMode('resident-turn-test', 'asleep', 'resident_rest', { allowPending: true });
  assert.equal(api.workStack.list('resident-turn-test').mode, 'asleep');

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please reconsider staying asleep all the time.',
  }, { idempotency_key: 'wake-legacy-rest-owner-message', actor: { kind: 'owner' } });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.mode, 'awake', 'the new human message clears the pre-existing rest state');
  assert.equal(lifecycle.rest_kind, null);
  const wakeItem = lifecycle.items.find(item => item.id === `resident-message-wake:${result.data.turn.id}`);
  assert.ok(wakeItem, 'the wake survives after the direct conversation has completed');
  assert.equal(wakeItem.type, 'resident_message');
  assert.equal(wakeItem.status, 'pending');
  assert.equal(wakeItem.payload.turn_id, result.data.turn.id);
  assert.equal(wakeRequests.at(-1).options.externalEvent, true);
});

test('a human-user message also wakes a previously resting shared resident', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', { ...current, enabled: true });
  storage.isHouseUserAuthorizedForConversation = () => true;
  storage.isHouseUserGrantedResident = () => true;
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() { return { content: 'I have replied to the shared user.' }; },
    },
  });
  await api.workStack.setMode('resident-turn-test', 'asleep', 'resident_rest', { allowPending: true });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Could you stay available after this conversation?',
  }, {
    idempotency_key: 'wake-legacy-rest-shared-user',
    actor: { kind: 'user', subjectId: 'shared-user-1' },
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.mode, 'awake');
  assert.ok(lifecycle.items.some(item =>
    item.id === `resident-message-wake:${result.data.turn.id}` &&
    item.type === 'resident_message' && item.status === 'pending'));
});


test('a failed human reply still wakes a previously resting resident without overriding safety holds', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', { ...current, enabled: true });
  const wakeRequests = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() { throw new Error('Transient response failure'); },
    },
    autonomyScheduler: {
      wakeResident(residentId, options) { wakeRequests.push({ residentId, options }); return true; },
    },
  });
  await api.workStack.setMode('resident-turn-test', 'asleep', 'resident_rest', { allowPending: true });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please come back and continue participating.',
  }, { idempotency_key: 'wake-after-failed-owner-reply', actor: { kind: 'owner' } });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'failed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.mode, 'awake');
  assert.ok(lifecycle.items.some(item =>
    item.id === `resident-message-wake:${result.data.turn.id}` &&
    item.type === 'resident_message' && item.status === 'pending' &&
    item.payload.response_status === 'failed'));
  assert.equal(wakeRequests.at(-1).options.externalEvent, true);
});


test('a rest choice made during the current human turn is not undone by that same message', async t => {
  const storage = await createFixture(t);
  const current = storage.getResidentAutonomySettings('resident-turn-test');
  storage.updateResidentAutonomySettings('resident-turn-test', { ...current, enabled: true });
  const wakeRequests = [];
  let api;
  api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn(request) {
        await api.workStack.setMode('resident-turn-test', 'asleep', 'resident_rest', {
          allowPending: true,
          residentChoice: true,
          restSourceTurnId: request.turn_id,
        });
        return { content: 'I have answered, and I am choosing to rest now.' };
      },
    },
    autonomyScheduler: {
      wakeResident(residentId, options) { wakeRequests.push({ residentId, options }); return false; },
    },
  });
  await api.workStack.setMode('resident-turn-test', 'awake', 'test_awake');

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please take a look at this.',
  }, { idempotency_key: 'same-turn-rest-does-not-echo-wake', actor: { kind: 'owner' } });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.rest_source_turn_id, result.data.turn.id);
  assert.equal(lifecycle.items.some(item => item.type === 'resident_message'), false,
    'the same message must not create a second wake after the resident chose rest');
  assert.equal(wakeRequests.length, 1, 'turn completion still reaches the scheduler');
  assert.equal(wakeRequests.at(-1).options.sourceTurnId, result.data.turn.id);
  assert.equal(wakeRequests.at(-1).options.turnCompleted, true);
  assert.equal(wakeRequests.at(-1).options.externalEvent, undefined,
    'the completion boundary must not become an external wake that undoes this turn\'s rest choice');
});


test('House publishes authoritative terminal elapsed time without durable timer heartbeats', async (t) => {
  const storage = await createFixture(t);
  const events = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        await new Promise(resolve => setTimeout(resolve, 1100));
        return { content: 'Delayed response' };
      },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please take a moment',
  }, { idempotency_key: 'house-turn-timer-heartbeat' });

  assert.equal(result.data.status, 'completed');
  assert.equal(events.some(event => event.data?.timer_tick === true), false,
    'elapsed display updates must not create durable heartbeat events');
  const terminal = events.find(event => event.type === 'turn.completed');
  assert.equal(terminal.data.status, 'completed');
  assert.ok(terminal.data.finished_at);
  assert.ok(Number.isFinite(terminal.data.elapsed_ms));
});


test('House API emits a terminal failure event only after persisting the failed turn', async (t) => {
  const storage = await createFixture(t);
  const events = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        throw new Error('Backend rejected the turn');
      },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Please fail predictably',
  }, { idempotency_key: 'house-event-failure' });

  assert.equal(result.data.status, 'failed');
  assert.deepEqual(events.map(event => event.type), [
    'turn.started',
    'turn.progress',
    'turn.progress',
    'turn.failed',
  ]);
  assert.equal(events[3].data.error, 'Backend rejected the turn');
  assert.deepEqual(events.map(event => event.sequence), [1, 2, 3, 4]);
  assert.ok(events.every(event => event.source.kind === 'house'));
});


test('House emits a failed lifecycle when no runtime is attached', async (t) => {
  const storage = await createFixture(t);
  const events = [];
  const api = new HouseAPI(storage, {
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'There is no runtime',
  }, { idempotency_key: 'house-no-runtime' });

  assert.equal(result.data.status, 'failed');
  assert.deepEqual(events.map(event => event.type), ['turn.started', 'turn.failed']);
  assert.equal(events[1].data.error, 'No runtime is currently attached');
  assert.ok(events.every(event => event.source.kind === 'house'));
});


test('House API executes adapter turns through House-owned resident and inference admission', async (t) => {
  const storage = await createFixture(t);
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let received;
  const api = new HouseAPI(storage, {
    turnCoordinator: coordinator,
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn(request) {
        received = request;
        request.execution_context.markDispatched();
        return { content: 'Coordinated response' };
      },
    },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Use House turn coordination',
  }, { idempotency_key: 'house-coordinator-integration' });

  assert.equal(result.data.status, 'completed');
  assert.equal(received.turn_id, result.data.turn.id);
  assert.equal(received.execution_context.inferenceAdmitted, true);
  assert.equal(typeof received.execution_context.signal?.aborted, 'boolean');
  assert.equal(typeof received.execution_context.markDispatched, 'function');
  assert.deepEqual(coordinator.getStats(), { closed: false, active: 0, queued: 0, residents: 0 });
  assert.equal(scheduler.getStats().active, 0);
});


test('House cancellation aborts an admitted turn before the adapter dispatch boundary', async (t) => {
  const storage = await createFixture(t);
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let executionContext;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const api = new HouseAPI(storage, {
    turnCoordinator: coordinator,
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn(request) {
        executionContext = request.execution_context;
        entered();
        await new Promise((resolve, reject) => {
          if (executionContext.signal.aborted) {
            const error = new Error('Cancelled before adapter dispatch');
            error.houseRuntimeCancelled = true;
            reject(error);
            return;
          }
          executionContext.signal.addEventListener('abort', () => {
            const error = new Error('Cancelled before adapter dispatch');
            error.houseRuntimeCancelled = true;
            reject(error);
          }, { once: true });
        });
        executionContext.markDispatched();
        return { content: 'Must not be reached' };
      },
    },
  });

  const turnPromise = api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Cancel before provider dispatch',
  }, { idempotency_key: 'cancel-before-dispatch' });
  await enteredPromise;
  const [turn] = storage.listActiveConversationTurns('conversation-turn-test');
  assert.ok(turn);
  const cancellation = await api.cancelConversationTurn('conversation-turn-test', turn.id);
  assert.equal(cancellation.success, true);
  assert.equal(cancellation.data.status, 'cancelled');
  assert.equal(executionContext.signal.aborted, true);

  const response = await turnPromise;
  assert.equal(response.data.status, 'cancelled');
  assert.deepEqual(coordinator.getStats(), { closed: false, active: 0, queued: 0, residents: 0 });
  assert.equal(scheduler.getStats().active, 0);
});


test('resident deactivation cancels queued House turns before runtime detachment', async (t) => {
  const storage = await createFixture(t);
  const scheduler = new InferenceScheduler({ maxConcurrent: 1 });
  const coordinator = new HouseTurnCoordinator({ inferenceScheduler: scheduler });
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  let detachedWithUnresolvedTurns = null;
  const runtime = {
    adapterId: 'test-adapter',
    activeSessions: new Map([['resident-turn-test', {}]]),
    async executeTurn(request) {
      entered();
      await new Promise((resolve, reject) => {
        request.execution_context.signal.addEventListener('abort', () => {
          const error = new Error('Deactivated before dispatch');
          error.houseRuntimeCancelled = true;
          reject(error);
        }, { once: true });
      });
      request.execution_context.markDispatched();
      return { content: 'Must not dispatch' };
    },
    async deleteResident(residentId) {
      detachedWithUnresolvedTurns = storage.listActiveConversationTurnsForResident(residentId).length;
      this.activeSessions.delete(residentId);
    },
  };
  const api = new HouseAPI(storage, { runtime, turnCoordinator: coordinator });

  const turnPromise = api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'This turn should be cancelled by deactivation',
  }, { idempotency_key: 'deactivate-with-queued-turn' });
  await enteredPromise;

  const deactivated = await api.deactivateResident('resident-turn-test');
  assert.equal(deactivated.success, true);
  const turnResult = await turnPromise;
  assert.equal(turnResult.data.status, 'cancelled');
  assert.equal(detachedWithUnresolvedTurns, 0);
  assert.equal(storage.getResident('resident-turn-test').status, 'deactivated');
  assert.deepEqual(coordinator.getStats(), { closed: false, active: 0, queued: 0, residents: 0 });
});


test('assistant stream checkpoints survive refresh and remain visible after an interrupted turn', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'durable-stream-checkpoint',
    user_message: { id: 'durable-stream-user', content: 'Keep the streamed response' },
  });
  storage.startConversationTurn(created.turn.id);

  assert.equal(storage.appendConversationTurnStreamDelta(created.turn.id, 2, 'First '), true);
  assert.equal(storage.appendConversationTurnStreamDelta(created.turn.id, 3, 'second'), true);
  assert.equal(storage.appendConversationTurnStreamDelta(created.turn.id, 3, 'second'), false);
  assert.equal(storage.appendConversationTurnStreamDelta(created.turn.id, 1, 'out of order'), false);

  const rawTurn = storage.getDatabase().prepare(
    'SELECT stream_content, stream_sequence FROM conversation_turns WHERE id = ?'
  ).get(created.turn.id);
  assert.equal(rawTurn.stream_content, '',
    'new output is not concatenated into the growing legacy TEXT field');
  assert.equal(rawTurn.stream_sequence, 0,
    'per-delta persistence does not rewrite the parent turn row');
  assert.equal(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS count FROM conversation_turn_stream_chunks WHERE turn_id = ?'
  ).get(created.turn.id).count, 2,
  'each accepted delta is independently durable');

  const active = storage.listActiveConversationTurns('conversation-turn-test')[0];
  assert.equal(active.stream_content, 'First second');
  assert.equal(active.stream_sequence, 3);

  const api = new HouseAPI(storage);
  const liveSnapshot = api.getConversationState('conversation-turn-test').data;
  assert.equal(liveSnapshot.active_turns[0].stream_content, 'First second');
  assert.equal(liveSnapshot.active_turns[0].stream_sequence, 3);

  assert.equal(storage.recoverInterruptedConversationTurns(), 1);
  const recoveredSnapshot = api.getConversationState('conversation-turn-test').data;
  assert.equal(recoveredSnapshot.active_turns.length, 0);
  assert.equal(recoveredSnapshot.partial_turns.length, 1);
  assert.equal(recoveredSnapshot.partial_turns[0].status, 'interrupted');
  assert.equal(recoveredSnapshot.partial_turns[0].stream_content, 'First second');
  assert.equal(recoveredSnapshot.partial_turns[0].stream_sequence, 3);
});


test('schema 1.48 migrates legacy partial stream content without losing it', async t => {
  const storage = await createFixture(t);
  const databasePath = storage.databasePath;
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'legacy-stream-migration',
    user_message: { id: 'legacy-stream-user', content: 'Preserve pre-migration output' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.getDatabase().prepare(
    'UPDATE conversation_turns SET stream_content = ?, stream_sequence = ? WHERE id = ?'
  ).run('Previously persisted partial output', 4, created.turn.id);

  // Recreate the pre-1.48 layout: the migration has not yet been recorded and
  // the append-only chunk table does not exist. Rewind later migrations first
  // so initialization replays the complete forward chain.
  // Rewind resident Reader lifecycle before replaying the older migration chain.
  const residentReaderLifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.77.0'
  );
  storage.getDatabase().exec(residentReaderLifecycleMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.77.0');
  // Rewind the human-owned Library tables before earlier durable migrations.
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.76.0'
  );
  storage.getDatabase().exec(humanLibraryStateMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.76.0');
  // Rewind the newest Steward scan migration before earlier durable migrations.
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.75.0'
  );
  storage.getDatabase().exec(stewardIssueScanMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.75.0');
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.74.0');
  // Rewind the linked owner identity marker first. Its down migration retains
  // the reserved row and guards, and its up migration is intentionally replay-safe.
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.73.0'
  );
  storage.getDatabase().exec(ownerParticipantMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.73.0');

  // Rewind the current resident discussion and follow schemas before earlier fixtures.
  // Rewind the newest membership journal format before replaying earlier migrations.
  const stewardImprovementMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.72.0'
  );
  storage.getDatabase().exec(stewardImprovementMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.72.0');
  const stewardRetrospectiveMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.71.0'
  );
  storage.getDatabase().exec(stewardRetrospectiveMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.71.0');
  const residentDelegationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.70.0'
  );
  storage.getDatabase().exec(residentDelegationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.70.0');
  const roomDetailsJournalMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.69.0'
  );
  storage.getDatabase().exec(roomDetailsJournalMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.69.0');
  const roomRoleEventMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.68.0'
  );
  storage.getDatabase().exec(roomRoleEventMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.68.0');
  const libraryReadingStateMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.67.0'
  );
  storage.getDatabase().exec(libraryReadingStateMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.67.0');
  const librarianCurationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.66.0'
  );
  storage.getDatabase().exec(librarianCurationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.66.0');
  const libraryCatalogMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.65.0'
  );
  storage.getDatabase().exec(libraryCatalogMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.65.0');
  const ownerSummonsMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.64.0'
  );
  storage.getDatabase().exec(ownerSummonsMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.64.0');
  const stewardDoctorConsultationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.63.0'
  );
  storage.getDatabase().exec(stewardDoctorConsultationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.63.0');
  const stewardFollowThroughMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.62.0'
  );
  storage.getDatabase().exec(stewardFollowThroughMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.62.0');
  const stewardVerificationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.61.0'
  );
  storage.getDatabase().exec(stewardVerificationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.61.0');
  const stewardDecisionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.60.0'
  );
  storage.getDatabase().exec(stewardDecisionMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.60.0');
  const roleReviewCheckpointMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.59.0'
  );
  storage.getDatabase().exec(roleReviewCheckpointMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.59.0');
  const residentRoomDiscussionMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.58.0'
  );
  storage.getDatabase().exec(residentRoomDiscussionMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.58.0');
  const roomConversationFollowMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.57.0'
  );
  storage.getDatabase().exec(roomConversationFollowMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.57.0');
  const residentInvitationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.56.0'
  );
  storage.getDatabase().exec(residentInvitationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.56.0');
  const lifecycleMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.55.0'
  );
  storage.getDatabase().exec(lifecycleMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.55.0');
  const primaryConversationMigration = DATABASE_MIGRATIONS.find(
    migration => migration.version === '1.54.0'
  );
  storage.getDatabase().exec(primaryConversationMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.54.0');
  storage.getDatabase().exec('DROP TABLE conversation_turn_stream_chunks');
  const rolesMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.53.0');
  storage.getDatabase().exec(rolesMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.53.0');
  const roomHistoryMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.52.0');
  storage.getDatabase().exec(roomHistoryMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.52.0');
  const canonicalRoomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.51.0');
  storage.getDatabase().exec(canonicalRoomMigration.down);
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version = ?').run('1.51.0');
  const invitationMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.50.0');
  storage.getDatabase().exec(invitationMigration.down);
  storage.getDatabase().exec('ALTER TABLE house_room_members DROP COLUMN history_access;');
  const roomMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.49.0');
  storage.getDatabase().exec(roomMigration.down);
  storage.getDatabase().exec('ALTER TABLE rooms DROP COLUMN owner_id; ALTER TABLE rooms DROP COLUMN owner_kind;');
  storage.getDatabase().prepare('DELETE FROM schema_version WHERE version IN (?, ?, ?)').run('1.48.0', '1.49.0', '1.50.0');
  await storage.close();

  const migrated = new DatabaseStorage(databasePath);
  await migrated.initialize();
  try {
    const restored = migrated.getConversationTurn(created.turn.id);
    assert.equal(restored.stream_content, 'Previously persisted partial output');
    assert.equal(restored.stream_sequence, 4);
    assert.equal(migrated.getDatabase().prepare(
      'SELECT stream_content FROM conversation_turns WHERE id = ?'
    ).get(created.turn.id).stream_content, '',
    'migration moves legacy content into its first durable chunk');
    assert.equal(migrated.getDatabase().prepare(
      'SELECT COUNT(*) AS count FROM conversation_turn_stream_chunks WHERE turn_id = ?'
    ).get(created.turn.id).count, 1);

    assert.equal(migrated.appendConversationTurnStreamDelta(
      created.turn.id, 5, ' plus new output',
    ), true);
    const continued = migrated.getConversationTurn(created.turn.id);
    assert.equal(continued.stream_content,
      'Previously persisted partial output plus new output');
    assert.equal(continued.stream_sequence, 5);
  } finally {
    await migrated.close();
  }
});


test('completed turns transfer streamed output to the canonical message before releasing chunks', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'completed-stream-chunk-cleanup',
    user_message: { id: 'completed-stream-user', content: 'Finish the streamed response' },
  });
  storage.startConversationTurn(created.turn.id);
  assert.equal(storage.appendConversationTurnStreamDelta(created.turn.id, 2, 'Streamed draft'), true);

  const completed = storage.completeConversationTurn(created.turn.id, {
    id: 'completed-stream-assistant',
    content: 'The complete canonical answer.',
  });

  assert.equal(completed.assistant_message.content, 'The complete canonical answer.');
  assert.equal(completed.turn.stream_content, '');
  assert.equal(storage.getDatabase().prepare(
    'SELECT COUNT(*) AS count FROM conversation_turn_stream_chunks WHERE turn_id = ?'
  ).get(created.turn.id).count, 0,
  'temporary chunks are deleted only after the canonical assistant message is committed');
});


test('failed turns expose their last durable assistant output in conversation snapshots', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'failed-stream-checkpoint',
    user_message: { id: 'failed-stream-user', content: 'Keep output on failure' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.appendConversationTurnStreamDelta(created.turn.id, 2, 'Partial answer');
  storage.failConversationTurn(created.turn.id, 'Provider disconnected');

  const snapshot = new HouseAPI(storage).getConversationState('conversation-turn-test').data;
  assert.equal(snapshot.partial_turns.length, 1);
  assert.equal(snapshot.partial_turns[0].status, 'failed');
  assert.equal(snapshot.partial_turns[0].stream_content, 'Partial answer');
  assert.equal(snapshot.partial_turns[0].error, 'Provider disconnected');
});


test('House does not broadcast assistant text when its durable checkpoint write fails', async (t) => {
  const storage = await createFixture(t);
  storage.appendConversationTurnStreamDelta = () => {
    throw new Error('simulated database write failure');
  };
  const events = [];
  const api = new HouseAPI(storage, {
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn(request) {
        await request.event_reporter('assistant.content.delta', { text: 'Uncheckpointed text' });
        return { content: 'Uncheckpointed text' };
      },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Test checkpoint failure',
  }, { idempotency_key: 'stream-checkpoint-failure' });

  assert.equal(result.data.status, 'failed');
  assert.match(result.data.error, /could not durably checkpoint assistant output/i);
  assert.deepEqual(events.map(event => event.type), [
    'turn.started',
    'turn.progress',
    'turn.progress',
    'turn.failed',
  ]);
  assert.equal(events.some(event => event.data?.text === 'Uncheckpointed text'), false);
});


test('conversation state includes durable tool-use records for the matching turn', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'durable-tool-history',
    user_message: { id: 'durable-tool-history-user', content: 'Check the House clock' },
  });
  storage.startConversationTurn(created.turn.id);
  const call = {
    turn_id: created.turn.id,
    call_id: 'durable-clock-call',
    capability: 'house_datetime',
    arguments: {},
  };
  storage.recordConversationTurnToolCall({ ...call, status: 'requested' });
  storage.recordConversationTurnToolCall({ ...call, status: 'executing' });
  storage.recordConversationTurnToolCall({
    ...call,
    status: 'succeeded',
    result: { success: true, data: { datetime: '2026-12-10T12:00:00Z' } },
  });
  storage.completeConversationTurn(created.turn.id, {
    id: 'durable-tool-history-assistant',
    content: 'It is noon.',
  });

  const api = new HouseAPI(storage);
  const state = api.getConversationState('conversation-turn-test');
  assert.equal(state.success, true);
  assert.equal(state.data.tool_calls.length, 1);
  assert.deepEqual(state.data.tool_calls[0], {
    turn_id: created.turn.id,
    resident_id: 'resident-turn-test',
    user_message_id: 'durable-tool-history-user',
    call_id: 'durable-clock-call',
    capability: 'house_datetime',
    status: 'succeeded',
    error: null,
    created_at: state.data.tool_calls[0].created_at,
  });
  assert.equal(state.data.tool_calls[0].arguments, undefined);
  assert.equal(state.data.tool_calls[0].result, undefined);
});


test('House refuses to dispatch a claimed work-run turn after the owner pauses it', async t => {
  const storage = await createFixture(t);
  const run = storage.createWorkRun({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    title: 'Paused before dispatch',
    objective: 'This slice must not reach the runtime after an owner pause.',
    max_duration_ms: 60 * 60 * 1000,
    slice_timeout_ms: 600000,
  });
  storage.updateWorkRun(run.id, { status: 'paused' });
  const api = new HouseAPI(storage);
  const result = await api.addConversationMessage(
    'conversation-turn-test',
    { role: 'user', content: 'Begin a slice that was paused before dispatch.' },
    {
      idempotency_key: 'paused-work-run-before-dispatch',
      runtime_options: { work_run_id: run.id },
    },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.status, 'cancelled');
  assert.equal(result.data.work_run_not_runnable, true);
  assert.equal(storage.getWorkRun(run.id).status, 'paused');
  assert.equal(storage.getConversationTurn(result.data.turn.id).status, 'cancelled');
});
test('live autonomous provider attempts do not block a human prompt before cooperative yield', async t => {
  const storage = await createFixture(t);
  const activeTurn = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'live-autonomy-provider-turn',
    user_message: { id: 'live-autonomy-provider-user', content: 'An autonomous slice is working.' },
  });
  storage.startConversationTurn(activeTurn.turn.id);
  storage.markConversationTurnRuntimeStarting?.(activeTurn.turn.id);
  storage.beginProviderAttempt({
    request_id: 'live-autonomy-provider-request',
    turn_id: activeTurn.turn.id,
    resident_id: 'resident-turn-test',
    provider_id: 'ollama',
    model_id: 'test-model',
  });
  storage.markProviderAttemptRunning('live-autonomy-provider-request');

  const yieldRequests = [];
  const runtime = {
    adapterId: 'test-adapter',
    activeSessions: new Map([['resident-turn-test', {}]]),
    activeTurns: new Map(),
    async executeTurn() {
      return { content: 'I have your message.' };
    },
  };
  const turnCoordinator = {
    getTurnExecutionPhase(turnId) {
      return turnId === activeTurn.turn.id ? 'dispatched' : null;
    },
    getResidentStats() {
      return { active: 1, queued: 0, turn_ids: [activeTurn.turn.id] };
    },
    requestCooperativeYield(residentId, reason) {
      yieldRequests.push({ residentId, reason });
      return true;
    },
    async runTurn(_request, operation) {
      return operation({});
    },
  };
  const api = new HouseAPI(storage, { runtime, turnCoordinator });

  const initialRecovery = await api.getResidentRuntimeRecovery('resident-turn-test');
  assert.equal(initialRecovery.data.status, 'clear');
  assert.deepEqual(initialRecovery.data.provider_outcomes, [],
    'a running provider request owned by a live House turn is not an interrupted recovery case');

  const message = await api.addConversationMessage('conversation-turn-test', {
    id: 'human-message-during-autonomy',
    role: 'user',
    content: 'Jarvis, please pause your autonomous work and talk to me.',
  }, { idempotency_key: 'human-message-during-autonomy-key' });

  assert.equal(message.success, true,
    'the live autonomous request must not trip the interrupted-outcome gate');
  assert.equal(message.data.status, 'completed');
  assert.equal(message.data.assistant_message.content, 'I have your message.');
  assert.deepEqual(yieldRequests, [{
    residentId: 'resident-turn-test',
    reason: 'human_interaction',
  }], 'the accepted human message should request a cooperative yield');
  assert.equal(storage.getProviderAttempt('live-autonomy-provider-request').status, 'running',
    'the in-flight autonomous provider attempt remains recorded while it settles');

  storage.finishProviderAttempt({
    request_id: 'live-autonomy-provider-request',
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
  });
  storage.markConversationTurnUncertain(
    activeTurn.turn.id,
    'Inference was interrupted, but backend cancellation could not be confirmed',
  );
  const uncertainRecovery = await api.getResidentRuntimeRecovery('resident-turn-test');
  assert.equal(uncertainRecovery.data.status, 'review_required');
  assert.equal(uncertainRecovery.data.provider_outcomes.length, 1,
    'explicit cancellation uncertainty must remain a hard recovery barrier');
  assert.equal(uncertainRecovery.data.provider_outcomes[0].attempts[0].status, 'uncertain');
});

test('provider-unconfirmed cancellation interrupts the House turn, pauses the resident, and blocks new prompts', async (t) => {
  const storage = await createFixture(t);
  const created = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'owner-cancel-provider-uncertain',
    user_message: { id: 'owner-cancel-provider-uncertain-message', content: 'Stop this response safely' },
  });
  storage.startConversationTurn(created.turn.id);
  storage.beginProviderAttempt({
    request_id: 'provider-request-unconfirmed',
    turn_id: created.turn.id,
    resident_id: 'resident-turn-test',
    provider_id: 'ollama',
    model_id: 'test-model',
  });
  storage.finishProviderAttempt({
    request_id: 'provider-request-unconfirmed',
    status: 'uncertain',
    error_code: 'inference_cancellation_unconfirmed',
  });

  const api = new HouseAPI(storage, {
    runtime: {
      async cancelResidentTurn() {
        return { cancelled: true, backend_confirmed: false, outcome_uncertain: true };
      },
    },
  });

  const stopped = await api.cancelConversationTurn('conversation-turn-test', created.turn.id);
  assert.equal(stopped.success, true);
  assert.equal(stopped.data.cancelled, true);
  assert.equal(stopped.data.outcome_uncertain, true);
  assert.equal(stopped.data.status, 'interrupted');
  assert.equal(storage.getConversationTurn(created.turn.id).status, 'interrupted');
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0,
    'a locally drained turn must no longer be presented as a running chat turn');

  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.owner_paused, false, 'provider uncertainty is not an owner-initiated pause');
  assert.equal(lifecycle.system_paused, true, 'provider uncertainty creates a House safety hold');
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');

  const recovery = await api.getResidentRuntimeRecovery('resident-turn-test');
  assert.equal(recovery.data.status, 'review_required');
  assert.equal(recovery.data.provider_outcomes.length, 1);
  assert.equal(recovery.data.provider_outcomes[0].turn_id, created.turn.id);
  assert.equal(recovery.data.provider_outcomes[0].can_reconcile, true,
    'the drained, owner-paused turn should be ready for explicit provider review');

  const nextMessage = await api.addConversationMessage('conversation-turn-test', {
    id: 'blocked-follow-up-message',
    idempotency_key: 'blocked-follow-up-key',
    role: 'user',
    content: 'Continue from here',
  });
  assert.equal(nextMessage.success, false);
  assert.equal(nextMessage.code, 'PROVIDER_OUTCOME_UNCERTAIN');
  assert.match(nextMessage.error, /Recovery panel/);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 1,
    'a blocked follow-up must not be persisted or dispatched');

  const reconciled = await api.reconcileResidentRuntimeRecovery('resident-turn-test', {
    decision: 'confirmed_provider_idle',
    confirmation: 'I_VERIFIED_PROVIDER_IDLE',
    turn_id: created.turn.id,
    request_id: 'provider-request-unconfirmed',
    evidence_note: 'Verified that the provider is no longer processing the exact request.',
  });
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.data.lifecycle.owner_paused, false);
  assert.equal(reconciled.data.lifecycle.system_paused, true,
    'reconciliation resolves the provider outcome but does not silently resume the resident');
  const stillPausedMessage = await api.addConversationMessage('conversation-turn-test', {
    id: 'blocked-after-reconciliation-message',
    idempotency_key: 'blocked-after-reconciliation-key',
    role: 'user',
    content: 'Continue after review.',
  });
  assert.equal(stillPausedMessage.success, false);
  assert.equal(stillPausedMessage.code, 'SYSTEM_PAUSED');
  assert.match(stillPausedMessage.error, /Select Resume/);
  assert.equal(storage.countConversationMessages('conversation-turn-test'), 1);
});


test('House retains the terminal event emitter until post-completion lifecycle work settles', async (t) => {
  const storage = await createFixture(t);
  storage.updateResidentAutonomySettings('resident-turn-test', { enabled: true });
  const events = [];
  const workStack = {
    async enqueue(_residentId, item) {
      return { item: { ...item, id: item.id } };
    },
    async settlePending() {
      // Model the real lifecycle bookkeeping that can continue after the
      // conversation turn is committed as completed.
      await new Promise(resolve => setTimeout(resolve, 1200));
    },
  };
  const api = new HouseAPI(storage, {
    workStack,
    runtime: {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() { return { content: 'A complete response after a lifecycle delay.' }; },
    },
    eventBus: { async publish(event) { events.push(event); } },
  });

  const result = await api.addConversationMessage('conversation-turn-test', {
    role: 'user',
    content: 'Finish, then settle lifecycle work.',
  }, { idempotency_key: 'terminal-emitter-post-completion-race' });

  assert.equal(result.data.status, 'completed');
  const terminalEvents = events.filter(event =>
    ['turn.completed', 'turn.failed', 'turn.cancelled'].includes(event.type));
  assert.equal(terminalEvents.length, 1,
    'the elapsed heartbeat may stop after the durable turn completes, but must not unregister its terminal event emitter');
  assert.equal(terminalEvents[0].type, 'turn.completed');
  assert.equal(terminalEvents[0].data.turn_status, 'completed');
  assert.ok(terminalEvents[0].data.finished_at);
  assert.equal(api.turnEventEmitters.has(result.data.turn.id), false,
    'the explicit terminal event should perform final emitter cleanup');
});


test('runtime uncertainty settles the local turn as interrupted and preserves the provider safety hold', async t => {
  const storage = await createFixture(t);
  const runtime = {
    adapterId: 'test-adapter',
    activeSessions: new Map([['resident-turn-test', {}]]),
    async executeTurn(request) {
      storage.beginProviderAttempt({
        request_id: 'generic-catch-provider-attempt',
        turn_id: request.turn_id,
        resident_id: request.resident_id,
        provider_id: 'ollama',
        model_id: 'test-model',
        started_at: new Date().toISOString(),
        dispatched_at: new Date().toISOString(),
      });
      storage.markProviderAttemptRunning('generic-catch-provider-attempt');
      storage.finishProviderAttempt({
        request_id: 'generic-catch-provider-attempt',
        status: 'uncertain',
        error_code: 'inference_cancellation_unconfirmed',
      });
      const error = new Error('Ollama stream ended locally but backend idle cannot be confirmed');
      error.houseRuntimeOutcomeUncertain = true;
      error.houseRuntimeProviderOutcomeUncertain = true;
      error.runtimeRunIds = ['generic-catch-provider-attempt'];
      throw error;
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage('conversation-turn-test', {
    id: 'generic-catch-user-message',
    role: 'user',
    content: 'Continue after an uncertain provider operation.',
  }, { idempotency_key: 'generic-catch-uncertain-turn' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'interrupted');
  assert.equal(result.data.outcome_uncertain, true);
  const turn = storage.getConversationTurn(result.data.turn.id);
  assert.equal(turn.status, 'interrupted');
  assert.equal(storage.listActiveConversationTurns('conversation-turn-test').length, 0);

  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.owner_paused, false);
  assert.equal(lifecycle.system_paused, true);
  assert.equal(lifecycle.reason, 'provider_outcome_uncertain');

  const recovery = await api.getResidentRuntimeRecovery('resident-turn-test');
  assert.equal(recovery.data.status, 'review_required');
  assert.equal(recovery.data.provider_outcomes.length, 1);
  assert.equal(recovery.data.provider_outcomes[0].turn_id, result.data.turn.id);
  assert.equal(recovery.data.provider_outcomes[0].attempts.length, 1);
  assert.equal(recovery.data.provider_outcomes[0].attempts[0].request_id, 'generic-catch-provider-attempt');

  const nextMessage = await api.addConversationMessage('conversation-turn-test', {
    id: 'generic-catch-follow-up',
    role: 'user',
    content: 'Do not dispatch until provider recovery is reviewed.',
  }, { idempotency_key: 'generic-catch-follow-up-key' });
  assert.equal(nextMessage.success, false);
  assert.equal(nextMessage.code, 'PROVIDER_OUTCOME_UNCERTAIN');
});


test('human-interjection yields persist the complete visible partial response once', async t => {
  const storage = await createFixture(t);
  const partialResponse = 'Visible answer content before the interjection. '.repeat(180);
  assert.ok(partialResponse.length > 6000);
  const checkpoint = {
    progress_text: partialResponse,
    completed_capabilities: [
      { name: 'house_workspace_read', call_id: 'read-before-yield', status: 'succeeded' },
    ],
    tool_call_count: 1,
    inference_invocations: 2,
  };
  const runtime = {
    adapterId: 'test-adapter',
    activeSessions: new Map([['resident-turn-test', {}]]),
    async executeTurn() {
      const error = new Error('Yield for a human interjection');
      error.houseCooperativeYield = true;
      error.houseCooperativeYieldReason = 'human_interjection';
      error.houseCooperativeYieldCheckpoint = checkpoint;
      throw error;
    },
  };
  const api = new HouseAPI(storage, { runtime });
  const result = await api.addConversationMessage('conversation-turn-test', {
    id: 'persist-partial-before-interjection',
    role: 'user',
    content: 'Please inspect the relevant code.',
  }, { idempotency_key: 'persist-partial-before-interjection-key' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'yielded');
  assert.equal(result.data.assistant_message.content, partialResponse);
  assert.equal(result.data.assistant_message.metadata.checkpoint.progress_text, undefined,
    'the message content is canonical; checkpoint metadata should not duplicate it');
  assert.deepEqual(result.data.assistant_message.metadata.checkpoint.completed_capabilities,
    checkpoint.completed_capabilities);
});

test('targeted interjection preserves the complete partial response in the next turn context', async t => {
  const storage = await createFixture(t);
  const originalTurn = storage.createConversationTurn({
    resident_id: 'resident-turn-test',
    conversation_id: 'conversation-turn-test',
    idempotency_key: 'interjection-continuity-original',
    user_message: {
      id: 'interjection-continuity-original-prompt',
      content: 'Please explain the system and trace the relevant implementation.',
    },
  });
  storage.startConversationTurn(originalTurn.turn.id);
  const partialResponse = 'Visible progress from the original response. '.repeat(180);
  assert.ok(partialResponse.length > 6000);
  let resumedRequest = null;
  const runtime = {
    adapterId: 'test-adapter',
    requiresHouseContext: true,
    activeSessions: new Map([['resident-turn-test', {}]]),
    async interjectResidentTurn(residentId, turnId) {
      assert.equal(residentId, 'resident-turn-test');
      assert.equal(turnId, originalTurn.turn.id);
      storage.completeConversationTurn(turnId, {
        id: 'interjection-continuity-partial',
        content: partialResponse,
        metadata: {
          source: 'house_cooperative_yield',
          yielded_for_human_interaction: true,
          yielded_for_interjection: true,
          checkpoint: {
            completed_capabilities: [
              { name: 'house_workspace_read', call_id: 'completed-read-1', status: 'succeeded' },
            ],
            tool_call_count: 1,
            inference_invocations: 2,
          },
        },
      });
      return { interrupted: true, backend_confirmed: true, outcome_uncertain: false };
    },
    async executeTurn(request) {
      resumedRequest = request;
      return { content: 'I understand the correction.' };
    },
  };
  const turnCoordinator = {
    requestCooperativeYieldForTurn: () => true,
    waitForTurn: async () => true,
    async runTurn(_request, operation) { return operation({}); },
  };
  const api = new HouseAPI(storage, { runtime, turnCoordinator });
  const result = await api.addConversationMessage('conversation-turn-test', {
    id: 'interjection-continuity-human-message',
    role: 'user',
    content: 'Wait, check the timestamp normalization before continuing.',
    metadata: {
      source: 'owner_interjection',
      interjection_after_turn_id: originalTurn.turn.id,
    },
  }, { idempotency_key: 'interjection-continuity-human-message-key' });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'completed');
  assert.ok(resumedRequest, 'the interjection should start the next ordinary conversation turn');
  assert.match(resumedRequest.input.content, /check the timestamp normalization/i);
  const history = resumedRequest.house_context.conversation_history;
  assert.deepEqual(history.map(message => message.id), [
    'interjection-continuity-original-prompt',
    'interjection-continuity-partial',
  ]);
  const interrupted = history[1];
  assert.equal(interrupted.content, partialResponse,
    'the complete partial response must survive persistence and context budgeting');
  assert.deepEqual(interrupted.interruption, {
    kind: 'human_interjection',
    state: 'unfinished',
    completed_capabilities: [
      { name: 'house_workspace_read', call_id: 'completed-read-1', status: 'succeeded' },
    ],
    tool_call_count: 1,
    inference_invocations: 2,
  });
  assert.equal(storage.getConversationMessage('interjection-continuity-partial').content, partialResponse);
});

test('an autonomy slice yields before inference if a human lease appears during runtime preparation', async t => {
  const storage = await createFixture(t);
  let leaseActive = true;
  let providerCalls = 0;
  const runtime = {
    adapterId: 'test-adapter',
    activeSessions: {
      has(residentId) {
        assert.equal(residentId, 'resident-turn-test');
        return true;
      },
      get() { return {}; },
    },
    async executeTurn() {
      providerCalls += 1;
      return { content: 'This provider call should never happen.' };
    },
  };
  const api = new HouseAPI(storage, {
    runtime,
    turnCoordinator: {
      requestCooperativeYield: () => false,
      isCooperativeYieldRequested: () => false,
    },
    humanInteractionRegistry: {
      hasActiveForResident: residentId => residentId === 'resident-turn-test' && leaseActive,
    },
  });
  storage.updateResidentAutonomySettings('resident-turn-test', {
    ...storage.getResidentAutonomySettings('resident-turn-test'),
    enabled: true,
  });
  await api.workStack.enqueue('resident-turn-test', {
    id: 'pre-dispatch-yield-work',
    type: 'continuation',
    payload: { next_action: 'Resume the same objective after the owner interaction.' },
  });
  const claimedWork = await api.workStack.claimNext('resident-turn-test');

  const result = await api.addConversationMessage('conversation-turn-test', {
    id: 'pre-dispatch-yield-user',
    role: 'user',
    content: 'This is a House-owned autonomy slice.',
  }, {
    idempotency_key: 'pre-dispatch-yield-turn',
    runtime_options: {
      agencyCycle: true,
      lifecycleWorkItem: claimedWork,
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.data.status, 'yielded');
  assert.equal(result.data.yielded, true);
  assert.equal(result.data.yield_checkpoint.next_action,
    'Resume the same objective after the owner interaction.');
  assert.equal(providerCalls, 0, 'no new inference should start after the attention lease wins the race');
  assert.equal(storage.getConversationTurn(result.data.turn.id).status, 'completed');
  const lifecycle = api.workStack.list('resident-turn-test');
  assert.equal(lifecycle.items.find(item => item.id === claimedWork.id).status, 'claimed');
  assert.equal(lifecycle.items.some(item => item.type === 'owner_message'), false,
    'the original claimed work is parked; no duplicate synthetic follow-through is queued');
});


test('turn.uncertain does not create an elapsed heartbeat timer', async t => {
  const storage = await createFixture(t);
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeIntervals = new Set();
  globalThis.setInterval = (callback, delay, ...args) => {
    const handle = { callback, delay, args, unref() {} };
    activeIntervals.add(handle);
    return handle;
  };
  globalThis.clearInterval = handle => activeIntervals.delete(handle);
  try {
    const runtime = {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        const error = new Error('Provider outcome is uncertain');
        error.houseRuntimeOutcomeUncertain = true;
        error.houseRuntimeProviderOutcomeUncertain = true;
        throw error;
      },
    };
    const events = [];
    const api = new HouseAPI(storage, {
      runtime,
      eventBus: { async publish(event) { events.push(event); } },
    });
    const result = await api.addConversationMessage('conversation-turn-test', {
      role: 'user',
      content: 'Trigger an uncertain local turn.',
    }, { idempotency_key: 'uncertain-turn-cleans-elapsed-pulse' });

    assert.equal(result.data.status, 'interrupted');
    assert.ok(events.some(event => event.type === 'turn.uncertain'));
    assert.equal(activeIntervals.size, 0,
      'House must not create a periodic timer interval for elapsed-time display');
    assert.equal(api.turnEventEmitters.size, 0,
      'the terminal uncertainty event must release its registered emitter');
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('House creates no elapsed timer and preserves terminal events during shutdown sweep', async t => {
  const storage = await createFixture(t);
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeIntervals = new Set();
  globalThis.setInterval = (callback, delay, ...args) => {
    const handle = { callback, delay, args, unref() {} };
    activeIntervals.add(handle);
    return handle;
  };
  globalThis.clearInterval = handle => activeIntervals.delete(handle);
  try {
    let finishRuntime;
    const runtime = {
      adapterId: 'test-adapter',
      activeSessions: new Map([['resident-turn-test', {}]]),
      async executeTurn() {
        await new Promise(resolve => { finishRuntime = resolve; });
        return { content: 'The turn finished after the timer sweep.' };
      },
    };
    const events = [];
    const api = new HouseAPI(storage, {
      runtime,
      eventBus: { async publish(event) { events.push(event); } },
    });
    const pending = api.addConversationMessage('conversation-turn-test', {
      role: 'user',
      content: 'Exercise the shutdown timer sweep.',
    }, { idempotency_key: 'shutdown-stops-turn-timer' });

    for (let attempt = 0; attempt < 100 && typeof finishRuntime !== 'function'; attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(typeof finishRuntime, 'function', 'the admitted runtime turn should reach its controlled wait');
    assert.equal(activeIntervals.size, 0, 'turn.started must not establish a durable elapsed-time pulse');
    assert.equal(api.stopTurnEventTimers(), 0, 'there are no per-turn server timers to stop');
    assert.equal(api.turnEventEmitters.size, 1,
      'the shutdown sweep must not remove the emitter needed for the terminal event');

    finishRuntime();
    const result = await pending;
    assert.equal(result.data.status, 'completed');
    assert.ok(events.some(event => event.type === 'turn.completed'));
    assert.equal(api.turnEventEmitters.size, 0);
    assert.equal(activeIntervals.size, 0);
    await storage.close();
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});
