import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolExecutor } from '../src/tool/executor.js';
import { createOwnerPrincipal, createResidentPrincipal } from '../src/security/authorization.js';
import { ToolApprovalManager } from '../src/tool/tool-approval-manager.js';
import {
  RESIDENT_CAPABILITIES,
  RESIDENT_MUTATING_CAPABILITIES,
} from '../src/security/resident-capabilities.js';
import { getCapabilityExecutionPolicy } from '../src/tool/idempotency.js';

function createHarness({ approval = true, providerUncertain = false, legacyProviderUncertain = false, ownerPaused = true, providerCanReconcile = true } = {}) {
  const residentId = 'resident-recovery-investigator';
  const turn = {
    id: 'turn-recovery-source',
    resident_id: residentId,
    conversation_id: 'conversation-recovery',
    user_message_id: 'message-owner',
    assistant_message_id: 'message-assistant',
    status: 'interrupted',
    dispatch_state: 'settled',
    created_at: '2026-12-13T10:00:00.000Z',
    error: 'The resident turn ended before the capability result was recorded.',
  };
  const call = {
    turn_id: turn.id,
    call_id: 'call-uncertain-update',
    capability: 'house_manage_intention',
    arguments: { action: 'update', intention_id: 'intention-1', next_action: 'Inspect durable evidence' },
    status: 'uncertain',
    awaiting_approval: false,
    result: null,
    error: 'Execution outcome was not durably recorded',
  };
  const reviews = [];
  const activities = [];
  const settings = {
    enabled: true,
    lifecycle: {
      mode: 'asleep',
      phase: 'asleep',
      reason: 'capability_outcome_uncertain',
      owner_paused: ownerPaused,
      current_intention_id: 'intention-1',
      recovered_checkpoint_ids: [],
      intentions: [{
        id: 'intention-1',
        title: 'Investigate recovery',
        status: 'active',
        decisions: [],
      }],
      items: [{
        id: 'work-item-1',
        type: 'intention',
        status: 'failed',
        payload: { intention_id: 'intention-1' },
        result: { turn_id: turn.id },
      }],
    },
  };
  const checkpoint = {
    id: 'checkpoint-1',
    resident_id: residentId,
    work_item_id: 'work-item-1',
    source_turn_id: turn.id,
    source_event_ids: [turn.id],
    status: 'interrupted',
    intent: 'Investigate recovery',
    next_action: 'Inspect durable evidence',
  };
  const messageById = {
    'message-owner': { id: 'message-owner', role: 'user', content: 'Please investigate the old recovery backlog.' },
    'message-assistant': { id: 'message-assistant', role: 'assistant', content: 'I will inspect the interrupted operation.' },
  };
  const storage = {
    getResident: id => id === residentId ? { id, name: 'Jarvis II', status: 'active' } : null,
    isResidentCapabilityEnabled: () => true,
    addAgencyActivity: activity => activities.push(activity),
    getConversationTurn: id => id === turn.id ? structuredClone(turn) : null,
    getConversationMessage: id => structuredClone(messageById[id] || null),
    listResidentConversationTurns: (id, { statuses, limit = 1000, offset = 0 } = {}) =>
      id === residentId && (!statuses || statuses.includes(turn.status))
        ? [structuredClone(turn)].slice(offset, offset + limit) : [],
    listConversationTurnToolCalls: id => id === turn.id ? [structuredClone(call)] : [],
    getConversationTurnToolCall: (turnId, callId) =>
      turnId === turn.id && callId === call.call_id ? structuredClone(call) : null,
    listConversationTurnToolCallReviews: (turnId, callId) =>
      turnId === turn.id && callId === call.call_id ? structuredClone(reviews) : [],
    recordConversationTurnToolCallReview(input) {
      const review = {
        id: `review-${reviews.length + 1}`,
        ...structuredClone(input),
        reviewed_by: 'owner',
        created_at: new Date().toISOString(),
      };
      reviews.push(review);
      return structuredClone(review);
    },
    listWorkCheckpoints: id => id === residentId ? [structuredClone(checkpoint)] : [],
    getResidentAutonomySettings: () => structuredClone(settings),
    updateResidentAutonomySettings: (_id, value) => {
      Object.assign(settings, structuredClone(value));
      return structuredClone(settings);
    },
    listProviderAttempts: ({ turn_id } = {}) =>
      turn_id === turn.id && providerUncertain
        ? [{ turn_id: turn.id, request_id: 'request-uncertain', provider_id: 'ollama', model_id: 'qwen3-coder-next:latest', status: 'uncertain' }]
        : [],
    listProviderRecoveryReviews: () => [],
  };
  const workStack = {
    list: () => structuredClone(settings.lifecycle),
    async setMode(_id, mode, reason) {
      settings.lifecycle.mode = mode;
      settings.lifecycle.phase = mode === 'asleep' ? 'asleep' : 'considering';
      settings.lifecycle.reason = reason;
      return structuredClone(settings.lifecycle);
    },
  };
  const approvalRequests = [];
  const providerResolutionCalls = [];
  const providerRecoveryRecord = providerUncertain ? {
    turn_id: turn.id,
    turn_status: turn.status,
    dispatch_state: turn.dispatch_state,
    can_reconcile: providerCanReconcile && ownerPaused,
    attempts: [{
      request_id: 'request-uncertain',
      provider_id: 'ollama',
      model_id: 'qwen3-coder-next:latest',
      status: 'uncertain',
    }],
  } : legacyProviderUncertain ? {
    turn_id: turn.id,
    turn_status: turn.status,
    dispatch_state: turn.dispatch_state,
    can_reconcile: providerCanReconcile && ownerPaused,
    attempts: [],
    legacy_untracked_dispatch: true,
  } : null;
  const providerRecoveryInspector = async () => ({
    success: true,
    data: {
      owner_paused: ownerPaused,
      provider_outcomes: providerRecoveryRecord ? [structuredClone(providerRecoveryRecord)] : [],
    },
  });
  const providerRecoveryResolver = async (id, input) => {
    providerResolutionCalls.push({ resident_id: id, input: structuredClone(input) });
    return { success: true, data: { reviewed: true, ...structuredClone(input) } };
  };
  const approvalManager = {
    async request(input) {
      approvalRequests.push(structuredClone(input));
      return { approved: approval };
    },
  };
  const executor = new ToolExecutor({
    storage, workStack, approvalManager,
    providerRecoveryInspector, providerRecoveryResolver,
  });
  return {
    residentId, turn, call, storage, workStack, executor,
    reviews, activities, settings, approvalRequests, providerResolutionCalls,
  };
}

test('recovery investigation tools are registered with read-only and mutation policies', () => {
  assert.ok(RESIDENT_CAPABILITIES.includes('house_list_recovery_operations'));
  assert.ok(RESIDENT_CAPABILITIES.includes('house_inspect_recovery_operation'));
  assert.ok(RESIDENT_CAPABILITIES.includes('house_resolve_recovery_operation'));
  assert.ok(RESIDENT_CAPABILITIES.includes('house_resolve_provider_outcome'));
  assert.ok(RESIDENT_MUTATING_CAPABILITIES.includes('house_resolve_recovery_operation'));
  assert.ok(RESIDENT_MUTATING_CAPABILITIES.includes('house_resolve_provider_outcome'));
  assert.equal(RESIDENT_MUTATING_CAPABILITIES.includes('house_list_recovery_operations'), false);
  assert.equal(RESIDENT_MUTATING_CAPABILITIES.includes('house_inspect_recovery_operation'), false);
  assert.equal(getCapabilityExecutionPolicy('house_list_recovery_operations')?.effect_class, 'read_only');
  assert.equal(getCapabilityExecutionPolicy('house_inspect_recovery_operation')?.effect_class, 'read_only');
  assert.equal(getCapabilityExecutionPolicy('house_resolve_recovery_operation')?.effect_class, 'house_mutation');
  assert.equal(getCapabilityExecutionPolicy('house_resolve_provider_outcome')?.effect_class, 'house_mutation');

  const harness = createHarness();
  const definitions = harness.executor.getNativeToolDefinitions(harness.residentId, [
    'house_list_recovery_operations', 'house_inspect_recovery_operation',
    'house_resolve_recovery_operation', 'house_resolve_provider_outcome',
  ]);
  assert.deepEqual(definitions.map(item => item.function.name), [
    'house_list_recovery_operations', 'house_inspect_recovery_operation',
    'house_resolve_recovery_operation', 'house_resolve_provider_outcome',
  ]);
});

test('resident recovery inventory lists exact capability and provider identifiers without writes', async () => {
  const harness = createHarness({ providerUncertain: true });
  const before = structuredClone(harness.settings);
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_list_recovery_operations',
    {},
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, true);
  assert.equal(result.data.capability_outcome_count, 1);
  assert.equal(result.data.provider_outcome_count, 1);
  assert.equal(result.data.total_unresolved_count, 2);
  assert.equal(result.data.capability_outcomes[0].turn_id, harness.turn.id);
  assert.equal(result.data.capability_outcomes[0].call_id, harness.call.call_id);
  assert.equal(result.data.capability_outcomes[0].resolution_tool, 'house_resolve_recovery_operation');
  assert.equal(result.data.provider_outcomes[0].turn_id, harness.turn.id);
  assert.equal(result.data.provider_outcomes[0].request_id, 'request-uncertain');
  assert.equal(result.data.provider_outcomes[0].resolution_tool, 'house_resolve_provider_outcome');
  assert.equal(result.data.truncated.capability_outcomes, false);
  assert.equal(result.data.truncated.provider_outcomes, false);
  assert.match(result.data.note, /never substitute one identifier type for another/i);
  assert.equal(harness.approvalRequests.length, 0);
  assert.equal(harness.providerResolutionCalls.length, 0);
  assert.deepEqual(harness.settings, before);
});

test('read-only recovery inspection returns turn, call, conversation, checkpoint, lifecycle, and provider evidence without approval', async () => {
  const harness = createHarness({ providerUncertain: true });
  const before = structuredClone(harness.settings);
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_inspect_recovery_operation',
    { turn_id: harness.turn.id, call_id: harness.call.call_id },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, true);
  assert.equal(result.data.turn.id, harness.turn.id);
  assert.equal(result.data.capability_calls[0].call_id, harness.call.call_id);
  assert.equal(result.data.capability_calls[0].recovery_classification, 'unknown');
  assert.equal(result.data.conversation.owner_message.content, 'Please investigate the old recovery backlog.');
  assert.equal(result.data.related_checkpoints[0].id, 'checkpoint-1');
  assert.equal(result.data.related_intentions[0].id, 'intention-1');
  assert.equal(result.data.lifecycle_state.owner_paused, true);
  assert.equal(result.data.resident_recovery_overview.unresolved_capability_outcome_count, 1);
  assert.equal(result.data.resident_recovery_overview.unresolved_capability_outcomes[0].call_id, harness.call.call_id);
  assert.equal(result.data.resident_recovery_overview.unresolved_provider_outcome_count, 1);
  assert.equal(result.data.resident_recovery_overview.unresolved_provider_outcomes[0].request_id, 'request-uncertain');
  assert.deepEqual(result.data.provider_resolution_targets, [{
    target_type: 'provider_request',
    turn_id: harness.turn.id,
    request_id: 'request-uncertain',
    provider_id: 'ollama',
    model_id: 'qwen3-coder-next:latest',
    status: 'uncertain',
    error_code: null,
    resolution_tool: 'house_resolve_provider_outcome',
    instruction: 'Pass this exact request_id as a separate property, even when its text happens to equal turn_id. It is never a capability call_id.',
  }]);
  assert.equal(harness.approvalRequests.length, 0);
  assert.deepEqual(harness.reviews, []);
  assert.deepEqual(harness.settings, before);
});

test('recovery resolution writes nothing when the owner denies the approval request', async () => {
  const harness = createHarness({ approval: false });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_recovery_operation',
    {
      turn_id: harness.turn.id,
      call_id: harness.call.call_id,
      decision: 'confirmed_not_applied',
      evidence_note: 'Inspection found no matching intention decision record.',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.equal(harness.approvalRequests[0].toolName, 'house_resolve_recovery_operation');
  assert.match(harness.approvalRequests[0].description, /owner-approved recovery decision/i);
  assert.deepEqual(harness.reviews, []);
  assert.equal(harness.settings.lifecycle.reason, 'capability_outcome_uncertain');
});

test('approved recovery resolution records an owner review, refreshes only the capability hold, and preserves owner pause', async () => {
  const harness = createHarness({ approval: true });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_recovery_operation',
    {
      turn_id: harness.turn.id,
      call_id: harness.call.call_id,
      decision: 'confirmed_applied',
      evidence_note: 'The exact intention contains the durable resident decision for this turn.',
      external_reference: 'inspection:turn-recovery-source/call-uncertain-update',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.equal(harness.reviews.length, 1);
  assert.equal(harness.reviews[0].reviewed_by, 'owner');
  assert.equal(harness.reviews[0].decision, 'confirmed_applied');
  assert.equal(result.data.journal_status_unchanged, true);
  assert.equal(result.data.retry_authorized, false);
  assert.equal(result.data.capability_outcomes_remaining, 0);
  assert.equal(harness.settings.lifecycle.reason, 'owner_reconciled_interrupted_work');
  assert.equal(harness.settings.lifecycle.owner_paused, true);
});

test('provider outcome resolution requires exact provider request identity and owner approval', async () => {
  const harness = createHarness({ approval: true, providerUncertain: true });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_provider_outcome',
    {
      turn_id: harness.turn.id,
      request_id: 'request-uncertain',
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'I independently verified that the local Ollama generation is no longer active.',
      external_reference: 'owner-observation:process-and-provider-check',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.equal(harness.approvalRequests[0].toolName, 'house_resolve_provider_outcome');
  assert.match(harness.approvalRequests[0].description, /provider request request-uncertain/i);
  assert.match(harness.approvalRequests[0].description, /YOU independently attest/i);
  assert.equal(harness.providerResolutionCalls.length, 1);
  assert.equal(harness.providerResolutionCalls[0].resident_id, harness.residentId);
  assert.equal(harness.providerResolutionCalls[0].input.turn_id, harness.turn.id);
  assert.equal(harness.providerResolutionCalls[0].input.request_id, 'request-uncertain');
  assert.equal(harness.providerResolutionCalls[0].input.call_id, undefined,
    'provider resolution must never require or substitute a capability call ID');
  assert.equal(harness.settings.lifecycle.owner_paused, true,
    'provider recovery must not clear the independent owner pause');
});

test('provider outcome resolution is blocked before approval when the request ID is missing or confused with a turn ID', async () => {
  for (const requestId of [undefined, 'turn-recovery-source']) {
    const harness = createHarness({ approval: true, providerUncertain: true });
    const args = {
      turn_id: harness.turn.id,
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'I independently verified provider idle.',
      ...(requestId !== undefined ? { request_id: requestId } : {}),
    };
    const result = await harness.executor.executeResidentCapability(
      harness.residentId,
      'house_resolve_provider_outcome',
      args,
      createResidentPrincipal(harness.residentId),
    );
    assert.equal(result.success, false);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /request_id/i);
    assert.equal(harness.approvalRequests.length, 0);
    assert.equal(harness.providerResolutionCalls.length, 0);
  }
});

test('provider idle resolution requires an explicit owner attestation and remains blocked while execution is active', async () => {
  const missingAttestation = createHarness({ approval: true, providerUncertain: true });
  const missing = await missingAttestation.executor.executeResidentCapability(
    missingAttestation.residentId,
    'house_resolve_provider_outcome',
    {
      turn_id: missingAttestation.turn.id,
      request_id: 'request-uncertain',
      decision: 'confirmed_provider_idle',
      evidence_note: 'The model believes the provider is idle.',
    },
    createResidentPrincipal(missingAttestation.residentId),
  );
  assert.equal(missing.success, false);
  assert.match(missing.error, /explicit owner attestation/i);
  assert.equal(missingAttestation.approvalRequests.length, 0);

  const active = createHarness({ approval: true, providerUncertain: true, providerCanReconcile: false });
  const blocked = await active.executor.executeResidentCapability(
    active.residentId,
    'house_resolve_provider_outcome',
    {
      turn_id: active.turn.id,
      request_id: 'request-uncertain',
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'Awaiting House execution to settle.',
    },
    createResidentPrincipal(active.residentId),
  );
  assert.equal(blocked.success, false);
  assert.match(blocked.error, /still active or queued/i);
  assert.equal(active.approvalRequests.length, 0);
  assert.equal(active.providerResolutionCalls.length, 0);
});

test('legacy provider recovery omits request_id and is still owner-approved', async () => {
  const harness = createHarness({ approval: true, legacyProviderUncertain: true });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_provider_outcome',
    {
      turn_id: harness.turn.id,
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'I independently verified that no request-level provider work remains.',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.match(harness.approvalRequests[0].description, /legacy untracked dispatch/i);
  assert.equal(harness.providerResolutionCalls.length, 1);
  assert.equal(harness.providerResolutionCalls[0].input.request_id, null);
});

test('provider recovery denial writes no review and does not call the provider resolver', async () => {
  const harness = createHarness({ approval: false, providerUncertain: true });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_provider_outcome',
    {
      turn_id: harness.turn.id,
      request_id: 'request-uncertain',
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'Owner has not verified the provider is idle.',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.equal(harness.approvalRequests.length, 1);
  assert.equal(harness.providerResolutionCalls.length, 0);
});

test('provider and capability recovery attestations cannot inherit or create session-wide tool grants', async () => {
  for (const capability of [
    'house_resolve_recovery_operation',
    'house_resolve_provider_outcome',
  ]) {
    const providerUncertain = capability === 'house_resolve_provider_outcome';
    const harness = createHarness({ providerUncertain });
    const manager = new ToolApprovalManager({ storage: harness.storage, timeoutMs: 5000 });
    const sessionId = 'conversation-recovery';

    // Seed the exact kind of session grant that ordinary resident tools may use.
    const seed = manager.request({
      residentId: harness.residentId,
      toolName: capability,
      sessionId,
      arguments: { previous: 'approved for this session' },
    });
    const [seedPending] = manager.listPending();
    assert.equal(manager.decide(
      seedPending.id, { decision: 'approve_session' }, createOwnerPrincipal(),
    ).success, true);
    assert.equal((await seed).sessionApproved, true);

    const executor = new ToolExecutor({
      storage: harness.storage,
      workStack: harness.workStack,
      approvalManager: manager,
      providerRecoveryInspector: async () => ({
        success: true,
        data: {
          owner_paused: true,
          provider_outcomes: providerUncertain ? [{
            turn_id: harness.turn.id,
            can_reconcile: true,
            attempts: [{
              request_id: 'request-uncertain',
              provider_id: 'ollama',
              model_id: 'qwen3-coder-next:latest',
              status: 'uncertain',
            }],
          }] : [],
        },
      }),
      providerRecoveryResolver: async (_residentId, input) => ({
        success: true, data: { reviewed_request_id: input.request_id || null },
      }),
    });
    const args = providerUncertain ? {
      turn_id: harness.turn.id,
      request_id: 'request-uncertain',
      decision: 'confirmed_provider_idle',
      confirmation: 'I_VERIFIED_PROVIDER_IDLE',
      evidence_note: 'I independently verified the provider is no longer processing this request.',
    } : {
      turn_id: harness.turn.id,
      call_id: harness.call.call_id,
      decision: 'confirmed_not_applied',
      evidence_note: 'The exact House records prove this operation did not take effect.',
    };
    const invocation = executor.executeResidentCapability(
      harness.residentId,
      capability,
      args,
      createResidentPrincipal(harness.residentId),
      null,
      { turn_id: 'current-recovery-tool-turn', conversation_id: sessionId },
    );
    // Provider preflight is asynchronous (it reads House runtime recovery
    // state), so let it finish before asserting that the approval wall opened.
    await new Promise(resolve => setImmediate(resolve));
    const pending = manager.listPending().find(item => item.tool_name === capability);
    assert.ok(pending, `${capability} must still request approval despite a prior session grant`);
    assert.equal(pending.session_id, null,
      'recovery attestations must not be bound to a session-grant scope');
    assert.equal(manager.decide(
      pending.id, { decision: 'approve_session' }, createOwnerPrincipal(),
    ).success, false,
    'one-shot recovery approval cannot be converted into a session grant');

    assert.equal(manager.decide(
      pending.id, { decision: 'approve' }, createOwnerPrincipal(),
    ).success, true);
    const result = await invocation;
    assert.equal(result.success, true);
  }
});

test('recovery resolution cannot bypass a separate unresolved provider outcome', async () => {
  const harness = createHarness({ approval: true, providerUncertain: true });
  const result = await harness.executor.executeResidentCapability(
    harness.residentId,
    'house_resolve_recovery_operation',
    {
      turn_id: harness.turn.id,
      call_id: harness.call.call_id,
      decision: 'confirmed_applied',
      evidence_note: 'The capability record is being reviewed independently.',
    },
    createResidentPrincipal(harness.residentId),
  );

  assert.equal(harness.approvalRequests.length, 0,
    'House should reject a provider-blocked recovery resolution before prompting for approval');
  assert.equal(result.success, false);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /provider-outcome uncertainty/i);
  assert.deepEqual(harness.reviews, []);
});
