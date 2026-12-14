import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';
import { isResidentCapability } from '../src/security/resident-capabilities.js';
import { ResidentWorkStack } from '../src/agency/resident-work-stack.js';

function createHarness() {
  const settings = new Map();
  const activities = [];
  const checkpoints = new Map();
  const turns = new Map();
  const toolCalls = new Map();
  const toolCallReviews = new Map();
  const providerAttempts = new Map();
  const providerReviews = new Map();
  let checkpointSequence = 0;
  const storage = {
    getResident: id => ({ id, status: 'active' }),
    getWorkRun: id => ({ id, resident_id: 'resident-checkpoint-provenance' }),
    createWorkCheckpoint(input) {
      const checkpoint = { id: `checkpoint-${++checkpointSequence}`, ...structuredClone(input) };
      checkpoints.set(checkpoint.id, checkpoint);
      return structuredClone(checkpoint);
    },
    getWorkCheckpoint(id) { return structuredClone(checkpoints.get(id) || null); },
    listWorkCheckpoints(residentId, { status, limit = 100, offset = 0 } = {}) {
      return [...checkpoints.values()]
        .filter(item => item.resident_id === residentId && (!status || item.status === status))
        .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
        .slice(offset, offset + limit).map(item => structuredClone(item));
    },
    getConversationTurn(id) { return structuredClone(turns.get(id) || null); },
    getConversationTurnByIdempotencyKey(residentId, key) {
      return structuredClone([...turns.values()].find(turn =>
        turn.resident_id === residentId && turn.idempotency_key === key) || null);
    },
    listResidentConversationTurns(residentId, { statuses = null, limit = 500, offset = 0 } = {}) {
      return structuredClone([...turns.values()]
        .filter(turn => turn.resident_id === residentId && (!statuses || statuses.includes(turn.status)))
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
        .slice(offset, offset + limit));
    },
    listConversationTurnToolCalls(turnId) { return structuredClone(toolCalls.get(turnId) || []); },
    listConversationTurnToolCallReviews(turnId, callId) {
      return structuredClone(toolCallReviews.get(`${turnId}:${callId}`) || []);
    },
    listProviderAttempts({ turn_id } = {}) { return structuredClone(providerAttempts.get(turn_id) || []); },
    listProviderRecoveryReviews({ turn_id, request_id } = {}) {
      return structuredClone(providerReviews.get(`${turn_id}:${request_id ?? ''}`) || []);
    },
    getWorkCheckpointByAttempt(residentId, workItemId, attemptKey) {
      return structuredClone([...checkpoints.values()].find(item =>
        item.resident_id === residentId && item.work_item_id === workItemId &&
        item.active_attempt_key === attemptKey) || null);
    },
    updateWorkCheckpoint(id, updates) {
      const existing = checkpoints.get(id);
      if (!existing) return null;
      Object.assign(existing, structuredClone(updates));
      return structuredClone(existing);
    },
    getResidentAutonomySettings(id) {
      return settings.get(id) || {
        enabled: true,
        lifecycle: { mode: 'awake', reason: 'initial', desires: [], intentions: [], items: [] },
      };
    },
    updateResidentAutonomySettings(id, value) {
      settings.set(id, structuredClone(value));
      return this.getResidentAutonomySettings(id);
    },
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: value => activities.push(value),
  };
  const workStack = new ResidentWorkStack({ storage });
  const approvalRequests = [];
  const approvalManager = {
    async request(input) {
      approvalRequests.push(structuredClone(input));
      return { approved: true };
    },
  };
  const executor = new ToolExecutor({ storage, approvalManager });
  executor.workStack = workStack;
  return { storage, workStack, executor, activities, turns, toolCalls, toolCallReviews, providerAttempts, providerReviews, approvalRequests };
}


async function createInterruptedCheckpoint(harness, residentId = 'resident-interrupted-work', { createTurn = true } = {}) {
  const { storage, workStack, turns } = harness;
  await workStack.enqueue(residentId, {
    id: 'interrupted-source-item',
    type: 'continuation',
    source_id: 'interrupted-source-event',
    payload: { title: 'Investigate a multi-step task', next_action: 'Inspect the last verified result.' },
  });
  const claimed = await workStack.claimNext(residentId);
  let turn = null;
  const error = createTurn ? 'A known failure after the provider stopped.' : 'The turn was never created.';
  if (createTurn) {
    turn = {
      id: 'interrupted-source-turn',
      resident_id: residentId,
      conversation_id: 'resident-autonomy-conversation',
      idempotency_key: claimed.active_attempt_key,
      status: 'failed',
      dispatch_state: 'settled',
      error,
    };
    turns.set(turn.id, turn);
  }
  await workStack.settle(residentId, claimed.id, claimed.lease_id, 'failed', {
    ...(turn ? { turn_id: turn.id } : {}), error,
  });
  const checkpoint = storage.listWorkCheckpoints(residentId, { status: 'interrupted', limit: 10 })[0];
  assert.ok(checkpoint, 'the failed work attempt should have an interrupted checkpoint');
  return { turn, checkpoint, item: workStack.list(residentId).items.find(item => item.id === claimed.id) };
}

test('interrupted-work resume requires owner approval while listing remains read-only', async () => {
  const harness = createHarness();
  const residentId = 'resident-resume-approval';
  const interrupted = await createInterruptedCheckpoint(harness, residentId);
  const principal = createResidentPrincipal(residentId);

  const listing = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    principal, null, { turn_id: 'turn-resume-review' },
  );
  assert.equal(listing.success, true);
  assert.equal(harness.approvalRequests.length, 0,
    'read-only inspection must not show an approval prompt');

  const resumed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: interrupted.checkpoint.id,
      note: 'Continue from the last verified checkpoint.',
    },
    principal, null, { turn_id: 'turn-resume-review' },
  );
  assert.equal(resumed.success, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.equal(harness.approvalRequests[0].toolName, 'house_manage_interrupted_work');
  assert.match(harness.approvalRequests[0].description, /NEW continuation/i);
});

test('resident decision and rest capabilities are registered and exposed through native tool definitions', () => {
  const { executor } = createHarness();
  assert.equal(isResidentCapability('house_manage_desire'), true);
  assert.equal(isResidentCapability('house_rest'), true);
  assert.equal(isResidentCapability('house_manage_interrupted_work'), true);
  const definitions = executor.getNativeToolDefinitions('resident-tools', [
    'house_manage_desire', 'house_rest', 'house_manage_interrupted_work',
  ]);
  assert.deepEqual(definitions.map(item => item.function.name), [
    'house_manage_interrupted_work', 'house_manage_desire', 'house_rest',
  ]);
  assert.deepEqual(definitions[0].function.parameters.properties.action.enum, ['list', 'resume']);
  assert.deepEqual(definitions[1].function.parameters.properties.action.enum, [
    'list', 'consider', 'decline', 'defer',
  ]);
});

test('resident rest is recorded against its turn and blocks further same-turn capabilities', async () => {
  const { workStack, executor, activities } = createHarness();
  const residentId = 'resident-rest-tool';
  const principal = createResidentPrincipal(residentId);

  const result = await executor.executeResidentCapability(
    residentId, 'house_rest', { reason: 'Nothing worthwhile remains right now.' },
    principal, null, { turn_id: 'turn-rest-tool' },
  );
  assert.equal(result.success, true);
  const lifecycle = workStack.list(residentId);
  assert.equal(lifecycle.mode, 'asleep');
  assert.equal(lifecycle.rest_kind, 'resident_choice');
  assert.equal(lifecycle.rest_source_turn_id, 'turn-rest-tool');
  assert.equal(activities.some(item => item.summary === 'Resident chose to rest'), true);

  await assert.rejects(
    executor.executeResidentCapability(
      residentId, 'house_manage_desire', { action: 'list' },
      principal, null, { turn_id: 'turn-rest-tool' },
    ),
    /already recorded an explicit rest choice/,
  );

  const laterTurn = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', { action: 'list' },
    principal, null, { turn_id: 'turn-later' },
  );
  assert.equal(laterTurn.success, true);
  assert.deepEqual(laterTurn.data.desires, []);
});


test('resident desire capability records explicit decisions and permits read-only listing', async () => {
  const { workStack, executor } = createHarness();
  const residentId = 'resident-desire-tool';
  const principal = createResidentPrincipal(residentId);
  const added = await workStack.addDesire(residentId, { content: 'Explore a possible new interest' });

  const decision = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', {
      action: 'defer', desire_id: added.desire.id, note: 'Revisit when there is time',
    }, principal, null, { turn_id: 'turn-desire-decision' },
  );
  assert.equal(decision.success, true);
  assert.equal(decision.data.desire.status, 'deferred');
  assert.equal(decision.data.desire.decisions.at(-1).source, 'resident');
  assert.equal(decision.data.desire.decisions.at(-1).turn_id, 'turn-desire-decision');

  const listing = await executor.executeResidentCapability(
    residentId, 'house_manage_desire', { action: 'list' },
    principal, null, { turn_id: 'turn-desire-list' },
  );
  assert.equal(listing.success, true);
  assert.equal(listing.data.desires[0].id, added.desire.id);
});



test('resident can safely continue an interrupted checkpoint without replaying its original turn', async () => {
  const harness = createHarness();
  const residentId = 'resident-interrupted-work';
  const principal = createResidentPrincipal(residentId);
  const interrupted = await createInterruptedCheckpoint(harness, residentId);
  const siblingCheckpoint = harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    conversation_id: interrupted.checkpoint.conversation_id,
    intent: 'Resident-authored checkpoint for the same interrupted attempt',
    next_action: 'Continue from the resident-authored findings.',
    status: 'active',
    work_item_id: interrupted.item.id,
    source_turn_id: interrupted.turn.id,
    origin: 'resident_tool',
    created_by: 'resident',
  });

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    principal, null, { turn_id: 'resident-review-turn', agency_cycle: true },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.items.length, 1);
  assert.equal(listed.data.items[0].checkpoint.id, interrupted.checkpoint.id);
  assert.equal(listed.data.items[0].safe_to_resume, true);

  const resumed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: interrupted.checkpoint.id,
      note: 'Continue from the last verified checkpoint, not from the failed turn.',
    },
    principal, null, { turn_id: 'resident-review-turn', agency_cycle: true },
  );
  assert.equal(resumed.success, true);
  assert.equal(resumed.data.original_turn_replayed, false);
  assert.equal(resumed.data.previous_turn_id, interrupted.turn.id);
  assert.equal(resumed.data.work_item.type, 'continuation');
  assert.equal(resumed.data.work_item.payload.recovery_actor, 'resident');
  assert.equal(resumed.data.work_item.payload.recovery_checkpoint_id, interrupted.checkpoint.id);
  assert.equal(harness.storage.getConversationTurn(interrupted.turn.id).status, 'failed');
  assert.equal(harness.turns.size, 1, 'continuation queues new work without creating or replaying the original turn');
  assert.equal(harness.workStack.list(residentId).items.find(item => item.id === interrupted.item.id).status, 'failed');
  assert.equal(
    harness.storage.getWorkCheckpoint(interrupted.checkpoint.id).recovery_continuation_id,
    resumed.data.work_item.id,
    'Jarvis recovery must durably retire the source checkpoint from the actionable queue',
  );
  assert.equal(
    harness.storage.getWorkCheckpoint(siblingCheckpoint.id).recovery_continuation_id,
    resumed.data.work_item.id,
    'one continuation must retire every checkpoint snapshot for the same work attempt',
  );
  assert.equal(
    harness.storage.getWorkCheckpoint(siblingCheckpoint.id).status,
    'interrupted',
    'active sibling snapshots must not be left behind to become stale queue records',
  );

  const claimedContinuation = await harness.workStack.claimNext(residentId, { workItemId: resumed.data.work_item.id });
  const continuationCheckpoint = harness.storage.getWorkCheckpoint(claimedContinuation.checkpoint_id);
  assert.ok(continuationCheckpoint.source_event_ids.includes(interrupted.checkpoint.id));
  assert.ok(continuationCheckpoint.source_event_ids.includes(interrupted.turn.id));

  const repeated = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: interrupted.checkpoint.id,
    },
    principal, null, { turn_id: 'resident-review-turn-2', agency_cycle: true },
  );
  assert.equal(repeated.success, true);
  assert.equal(repeated.data.duplicate, true);
  assert.equal(
    harness.workStack.list(residentId).items.filter(item =>
      item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id).length,
    1,
  );
  const afterResume = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    principal, null, { turn_id: 'resident-review-turn-3', agency_cycle: true },
  );
  assert.equal(afterResume.success, true);
  assert.deepEqual(afterResume.data.items, [], 'the source checkpoint is no longer listed after continuation');
});

test('resident recovery does not manufacture a continuation when the originating turn was never created', async () => {
  const harness = createHarness();
  const residentId = 'resident-no-origin-turn';
  const interrupted = await createInterruptedCheckpoint(harness, residentId, { createTurn: false });

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.items[0].safe_to_resume, false);
  assert.match(listed.data.items[0].blockers.join(' '), /originating House turn is missing/i);

  const resumed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: interrupted.checkpoint.id,
    },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(resumed.success, false);
  assert.equal(resumed.not_executed, true,
    'a safety precondition rejection before enqueue is known not to have changed the work stack');
  assert.match(resumed.error, /originating House turn is missing/i);
  assert.equal(harness.workStack.list(residentId).items.some(item =>
    item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id), false);
});

test('resident recovery refuses interrupted work with an unresolved capability side effect', async () => {
  const harness = createHarness();
  const residentId = 'resident-uncertain-capability';
  const interrupted = await createInterruptedCheckpoint(harness, residentId);
  harness.toolCalls.set(interrupted.turn.id, [
    {
      call_id: 'uncertain-write',
      capability: 'house_workspace_write',
      status: 'uncertain',
      awaiting_approval: false,
    },
    {
      call_id: 'failed-write',
      capability: 'house_create_goal',
      status: 'failed',
      awaiting_approval: false,
    },
    {
      call_id: 'uncertain-read',
      capability: 'house_workspace_search',
      status: 'uncertain',
      awaiting_approval: false,
    },
    {
      call_id: 'pending-write',
      capability: 'house_create_goal',
      status: 'requested',
      awaiting_approval: true,
    },
  ]);

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.items[0].safe_to_resume, false);
  assert.match(listed.data.items[0].blockers.join(' '), /owner evidence/i);
  const calls = listed.data.items[0].tool_calls;
  for (const callId of ['uncertain-read', 'pending-write']) {
    const call = calls.find(entry => entry.call_id === callId);
    assert.ok(call);
    assert.equal(call.owner_review_required, false, `${callId} is not an unresolved mutating execution`);
    assert.equal(call.owner_review_resolved, true);
  }
  assert.equal(calls.find(entry => entry.call_id === 'uncertain-write').owner_review_required, true);
  assert.equal(calls.find(entry => entry.call_id === 'failed-write').owner_review_required, true);

  const resumed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: interrupted.checkpoint.id,
    },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(resumed.success, false);
  assert.match(resumed.error, /owner evidence/i);
  assert.equal(harness.workStack.list(residentId).items.some(item =>
    item.payload?.recovery_checkpoint_id === interrupted.checkpoint.id), false);
});

test('resident recovery exposes unresolved side effects not attached to a checkpoint', async () => {
  const harness = createHarness();
  const residentId = 'resident-unlinked-capability';
  await createInterruptedCheckpoint(harness, residentId);

  const orphanTurn = {
    id: 'orphan-uncertain-turn',
    resident_id: residentId,
    conversation_id: 'resident-autonomy-conversation',
    status: 'interrupted',
    dispatch_state: 'settled',
    created_at: '2026-12-13T10:00:00.000Z',
  };
  harness.turns.set(orphanTurn.id, orphanTurn);
  harness.toolCalls.set(orphanTurn.id, [
    {
      call_id: 'orphan-uncertain-write',
      capability: 'house_create_goal',
      status: 'uncertain',
      awaiting_approval: false,
      arguments: { title: 'Possibly created from a separate turn' },
    },
    {
      call_id: 'orphan-failed-write',
      capability: 'house_create_goal',
      status: 'failed',
      awaiting_approval: false,
    },
    {
      call_id: 'orphan-uncertain-read',
      capability: 'house_workspace_search',
      status: 'uncertain',
      awaiting_approval: false,
    },
    {
      call_id: 'orphan-failed-list',
      capability: 'house_manage_interrupted_work',
      arguments: { action: 'list' },
      status: 'failed',
      awaiting_approval: false,
    },
  ]);
  await harness.workStack.setMode(
    residentId, 'asleep', 'capability_outcome_uncertain', { allowPending: true },
  );

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.items[0].resident_capability_outcome_hold, true);
  assert.equal(listed.data.items[0].resident_capability_outcomes_remaining, 2);
  assert.match(listed.data.items[0].blockers.join(' '), /2 other capability outcomes need owner review/i);
  assert.equal(listed.data.items[0].safe_to_resume, false);
  assert.equal(listed.data.standalone_capability_outcomes_remaining, 2);
  assert.equal(listed.data.standalone_capability_outcomes.length, 2);
  assert.deepEqual(
    listed.data.standalone_capability_outcomes.map(item => item.call.call_id).sort(),
    ['orphan-failed-write', 'orphan-uncertain-write'],
  );
  assert.ok(listed.data.standalone_capability_outcomes.every(item =>
    item.turn_id === orphanTurn.id && item.call.owner_review_required));
});

test('resident recovery does not treat a live capability execution as interrupted work', async () => {
  const harness = createHarness();
  const residentId = 'resident-live-capability';
  const interrupted = await createInterruptedCheckpoint(harness, residentId);
  interrupted.turn.status = 'running';
  harness.turns.set(interrupted.turn.id, interrupted.turn);
  harness.toolCalls.set(interrupted.turn.id, [{
    call_id: 'active-write',
    capability: 'house_workspace_write',
    status: 'executing',
    awaiting_approval: false,
  }]);

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(listed.success, true);
  assert.equal(listed.data.items[0].safe_to_resume, false);
  assert.match(listed.data.items[0].blockers.join(' '), /has not reached a terminal state/i);
  assert.equal(listed.data.items[0].tool_calls[0].owner_review_required, false);
});

test('resident recovery respects owner pause and provider uncertainty holds', async () => {
  const pausedHarness = createHarness();
  const pausedResidentId = 'resident-owner-paused-recovery';
  const paused = await createInterruptedCheckpoint(pausedHarness, pausedResidentId);
  await pausedHarness.workStack.setOwnerPaused(pausedResidentId, true, 'owner_review');
  const pausedResult = await pausedHarness.executor.executeResidentCapability(
    pausedResidentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: paused.checkpoint.id,
    },
    createResidentPrincipal(pausedResidentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(pausedResult.success, false);
  assert.match(pausedResult.error, /owner has paused/i);

  const uncertainHarness = createHarness();
  const uncertainResidentId = 'resident-provider-uncertain-recovery';
  const uncertain = await createInterruptedCheckpoint(uncertainHarness, uncertainResidentId);
  await uncertainHarness.workStack.setMode(
    uncertainResidentId, 'asleep', 'provider_outcome_uncertain', { allowPending: true },
  );
  const uncertainResult = await uncertainHarness.executor.executeResidentCapability(
    uncertainResidentId, 'house_manage_interrupted_work', {
      action: 'resume', checkpoint_id: uncertain.checkpoint.id,
    },
    createResidentPrincipal(uncertainResidentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(uncertainResult.success, false);
  assert.match(uncertainResult.error, /provider outcome is uncertain/i);
});

test('resident-created checkpoints inherit only the exact active lifecycle attempt provenance', async () => {
  const { workStack, executor } = createHarness();
  const residentId = 'resident-checkpoint-provenance';
  const principal = createResidentPrincipal(residentId);
  await workStack.enqueue(residentId, {
    id: 'work-item-provenance',
    type: 'work_run',
    source_id: 'work-run-source',
    payload: { work_run_id: 'work-run-provenance', objective: 'Investigate provenance' },
  });
  const claimed = await workStack.claimNext(residentId);
  assert.equal(claimed.status, 'claimed');
  const result = await executor.executeResidentCapability(
    residentId, 'house_create_checkpoint',
    { intent: 'Resident findings from this slice', findings: ['A verified finding'] },
    principal, null,
    { turn_id: 'turn-provenance', conversation_id: 'conversation-provenance', lifecycle_work_item: claimed },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.origin, 'resident_tool');
  assert.equal(result.data.created_by, 'resident');
  assert.equal(result.data.source_turn_id, 'turn-provenance');
  assert.equal(result.data.conversation_id, 'conversation-provenance');
  assert.equal(result.data.work_item_id, claimed.id);
  assert.equal(result.data.work_run_id, 'work-run-provenance');
  assert.equal(result.data.associated_attempt_key, claimed.active_attempt_key);
  assert.equal(result.data.active_attempt_key, undefined);
  assert.equal(result.data.attempt_number, claimed.attempts);
  assert.equal(result.data.session_id, workStack.list(residentId).session_id);
  assert.deepEqual(result.data.source_event_ids, ['turn-provenance']);
});

test('resident-created checkpoints outside lifecycle work remain independent but retain source turn', async () => {
  const { executor } = createHarness();
  const residentId = 'resident-independent-checkpoint';
  const result = await executor.executeResidentCapability(
    residentId, 'house_create_checkpoint', { intent: 'Independent owner-chat note' },
    createResidentPrincipal(residentId), null,
    { turn_id: 'turn-independent', conversation_id: 'conversation-independent' },
  );
  assert.equal(result.success, true);
  assert.equal(result.data.origin, 'resident_tool');
  assert.equal(result.data.created_by, 'resident');
  assert.equal(result.data.source_turn_id, 'turn-independent');
  assert.equal(result.data.conversation_id, 'conversation-independent');
  assert.equal(result.data.work_item_id, undefined);
  assert.equal(result.data.work_run_id, undefined);
});


test('resident interrupted-work listing excludes checkpoints managed by work runs', async () => {
  const harness = createHarness();
  const residentId = 'resident-work-run-checkpoint-list';
  await harness.workStack.enqueue(residentId, {
    id: 'work-run-source-item',
    type: 'work_run',
    source_id: 'work-run-source',
    payload: {
      work_run_id: 'work-run-checkpoint-list',
      title: 'A bounded slice of a long-running objective',
      objective: 'Keep this recovery in the dedicated work-run workflow.',
    },
  });
  const claimed = await harness.workStack.claimNext(residentId);
  const turn = {
    id: 'work-run-source-turn',
    resident_id: residentId,
    conversation_id: 'resident-autonomy-conversation',
    idempotency_key: claimed.active_attempt_key,
    status: 'failed',
    dispatch_state: 'settled',
    error: 'The bounded work-run slice was interrupted.',
  };
  harness.turns.set(turn.id, turn);
  await harness.workStack.settle(residentId, claimed.id, claimed.lease_id, 'failed', {
    turn_id: turn.id,
    error: turn.error,
  });
  const checkpoint = harness.storage.listWorkCheckpoints(residentId, {
    status: 'interrupted', limit: 10,
  })[0];
  assert.ok(checkpoint);
  assert.equal(checkpoint.work_run_id, 'work-run-checkpoint-list');

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    createResidentPrincipal(residentId), null, { turn_id: 'resident-review-turn' },
  );
  assert.equal(listed.success, true);
  assert.deepEqual(listed.data.items, []);
});


test('resident interrupted-work listing excludes completed, claimed, and orphaned source items', async () => {
  const harness = createHarness();
  const residentId = 'resident-stale-interrupted-checkpoints';
  const principal = createResidentPrincipal(residentId);
  const recoverable = await createInterruptedCheckpoint(harness, residentId);

  await harness.workStack.enqueue(residentId, {
    id: 'completed-source-item',
    type: 'continuation',
    payload: { title: 'Already completed work' },
  });
  const completedClaim = await harness.workStack.claimNext(residentId);
  const completed = await harness.workStack.settle(
    residentId,
    completedClaim.id,
    completedClaim.lease_id,
    'completed',
    { turn_id: 'completed-source-turn' },
  );
  assert.equal(completed.success, true);
  harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    conversation_id: 'resident-autonomy-conversation',
    intent: 'Stale interrupted copy of completed work',
    status: 'interrupted',
    work_item_id: completedClaim.id,
    active_attempt_key: completedClaim.active_attempt_key,
    associated_attempt_key: completedClaim.active_attempt_key,
  });

  await harness.workStack.enqueue(residentId, {
    id: 'still-claimed-source-item',
    type: 'continuation',
    payload: { title: 'Work whose lease is still active' },
  });
  const claimed = await harness.workStack.claimNext(residentId);
  harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    conversation_id: 'resident-autonomy-conversation',
    intent: 'Stale interrupted copy of claimed work',
    status: 'interrupted',
    work_item_id: claimed.id,
    active_attempt_key: claimed.active_attempt_key,
    associated_attempt_key: claimed.active_attempt_key,
  });

  harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    conversation_id: 'resident-autonomy-conversation',
    intent: 'Orphaned checkpoint whose source item was pruned',
    status: 'interrupted',
    work_item_id: 'missing-pruned-source-item',
  });

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    principal, null, { turn_id: 'resident-stale-checkpoint-review' },
  );
  assert.equal(listed.success, true);
  assert.deepEqual(
    listed.data.items.map(item => item.checkpoint.id),
    [recoverable.checkpoint.id],
    'only a failed/cancelled/pending source item with an actionable checkpoint belongs in this queue',
  );
});


test('Jarvis cannot directly resume an obsolete checkpoint from an earlier retry attempt', async () => {
  const harness = createHarness();
  const residentId = 'resident-obsolete-attempt';
  const principal = createResidentPrincipal(residentId);
  const latest = await createInterruptedCheckpoint(harness, residentId);
  const oldTurn = {
    id: 'older-retry-turn',
    resident_id: residentId,
    conversation_id: latest.turn.conversation_id,
    idempotency_key: 'older-retry-attempt',
    status: 'failed',
    dispatch_state: 'settled',
    error: 'An earlier retry attempt failed.',
  };
  harness.turns.set(oldTurn.id, oldTurn);
  const oldCheckpoint = harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    conversation_id: oldTurn.conversation_id,
    intent: 'Obsolete earlier-attempt checkpoint',
    next_action: 'This must not be resumed.',
    status: 'interrupted',
    work_item_id: latest.item.id,
    active_attempt_key: oldTurn.idempotency_key,
    associated_attempt_key: oldTurn.idempotency_key,
    source_turn_id: oldTurn.id,
  });

  const listed = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', { action: 'list' },
    principal, null, { turn_id: 'obsolete-attempt-review-list' },
  );
  assert.equal(listed.success, true);
  assert.deepEqual(
    listed.data.items.map(item => item.checkpoint.id),
    [latest.checkpoint.id],
    'Jarvis lists only the latest attempt',
  );

  const result = await harness.executor.executeResidentCapability(
    residentId, 'house_manage_interrupted_work', {
      action: 'resume',
      checkpoint_id: oldCheckpoint.id,
      note: 'Do not resume an obsolete attempt.',
    },
    principal, null, { turn_id: 'obsolete-attempt-review-resume' },
  );
  assert.equal(result.success, false);
  assert.match(result.error, /newer work-item attempt/i);
  assert.equal(
    harness.workStack.list(residentId).items.some(item =>
      item.payload?.recovery_checkpoint_id === oldCheckpoint.id),
    false,
  );
});


test('checkpoint argument validation is recorded as not executed before the write boundary', async () => {
  const harness = createHarness();
  const residentId = 'resident-checkpoint-preflight';
  const checkpoint = harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    intent: 'Keep the original checkpoint unchanged.',
    completed_steps: ['Verified first step'],
  });

  const rejected = await harness.executor.executeResidentCapability(
    residentId,
    'house_update_checkpoint',
    {
      checkpoint_id: checkpoint.id,
      completed_steps: 'This should have been an array',
    },
    createResidentPrincipal(residentId),
    null,
    { turn_id: 'checkpoint-preflight-turn' },
  );

  assert.equal(rejected.success, false);
  assert.equal(rejected.not_executed, true);
  assert.match(rejected.error, /completed_steps must be an array/i);
  assert.deepEqual(
    harness.storage.getWorkCheckpoint(checkpoint.id).completed_steps,
    ['Verified first step'],
    'validation must reject the operation before changing persisted checkpoint state',
  );
});

test('missing active intentions are recorded as not executed', async () => {
  const harness = createHarness();
  const residentId = 'resident-intention-preflight';

  const rejected = await harness.executor.executeResidentCapability(
    residentId,
    'house_manage_intention',
    { action: 'complete', intention_id: 'intention:does-not-exist' },
    createResidentPrincipal(residentId),
    null,
    { turn_id: 'intention-preflight-turn', agency_cycle: true },
  );

  assert.equal(rejected.success, false);
  assert.equal(rejected.not_executed, true);
  assert.match(rejected.error, /Active intention not found/i);
  assert.deepEqual(harness.workStack.list(residentId).intentions, [],
    'a rejected operation must not create or complete an intention');
});

test('checkpoint failures after the write boundary remain reviewable', async () => {
  const harness = createHarness();
  const residentId = 'resident-checkpoint-uncertain';
  const checkpoint = harness.storage.createWorkCheckpoint({
    resident_id: residentId,
    intent: 'A checkpoint whose write outcome is unknown.',
    completed_steps: [],
  });
  harness.storage.updateWorkCheckpoint = () => {
    throw new Error('Storage failed during checkpoint update');
  };

  const failed = await harness.executor.executeResidentCapability(
    residentId,
    'house_update_checkpoint',
    { checkpoint_id: checkpoint.id, completed_steps: ['Validated input'] },
    createResidentPrincipal(residentId),
    null,
    { turn_id: 'checkpoint-uncertain-turn' },
  );

  assert.equal(failed.success, false);
  assert.equal(failed.not_executed, undefined,
    'a failure after entering the storage write path must remain conservatively uncertain');
  assert.match(failed.error, /Storage failed during checkpoint update/);
});
