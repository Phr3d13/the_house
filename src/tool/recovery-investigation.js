/**
 * Resident-facing, read-only inspection of interrupted House capability outcomes.
 *
 * The investigator can inspect durable evidence owned by its own resident. It
 * cannot mutate recovery records. The companion resolution capability lives in
 * ToolExecutor and requires an explicit owner approval before writing a review.
 */
import {
  classifyCapabilityRecoveryAttempt,
  inspectTurnRecoveryAttempts,
} from './recovery-coordinator.js';
import { getCapabilityExecutionPolicy } from './idempotency.js';
import { listResidentUnresolvedCapabilityOutcomes } from './capability-recovery.js';

const TERMINAL_TURN_STATUSES = ['completed', 'failed', 'interrupted', 'cancelled'];
const PROVIDER_INSPECTION_TURN_STATUSES = ['running', ...TERMINAL_TURN_STATUSES];

function boundedValue(value, maxChars = 5000) {
  if (value === null || value === undefined) return null;
  let serialized;
  try { serialized = JSON.stringify(value); }
  catch { return { truncated: true, preview: String(value).slice(0, maxChars) }; }
  if (serialized.length <= maxChars) return value;
  return { truncated: true, preview: serialized.slice(0, maxChars) };
}

function getMessage(storage, id) {
  if (typeof id !== 'string' || !id || typeof storage?.getConversationMessage !== 'function') return null;
  const message = storage.getConversationMessage(id);
  if (!message) return null;
  return {
    id: message.id,
    role: message.role,
    created_at: message.created_at || null,
    content: typeof message.content === 'string' ? message.content.slice(0, 5000) : '',
    truncated: typeof message.content === 'string' && message.content.length > 5000,
  };
}

function listResidentTurns(storage, residentId, statuses) {
  if (typeof storage?.listResidentConversationTurns !== 'function') return [];
  const pageSize = 1000;
  const result = [];
  let offset = 0;
  while (true) {
    const page = storage.listResidentConversationTurns(residentId, {
      statuses, limit: pageSize, offset,
    }) || [];
    result.push(...page);
    if (page.length < pageSize) break;
    offset += page.length;
  }
  return result;
}

/**
 * Read the provider side of recovery for a resident. This is used only to keep
 * capability reviews from bypassing a separate unresolved provider barrier.
 */
export function listResidentUnresolvedProviderOutcomes(storage, residentId) {
  const turns = listResidentTurns(storage, residentId, PROVIDER_INSPECTION_TURN_STATUSES);
  const outcomes = [];
  for (const turn of turns) {
    const recovery = inspectTurnRecoveryAttempts(storage, turn, {
      includeCapabilities: false, includeProviders: true,
    });
    for (const entry of recovery.unresolvedProviderAttempts) {
      outcomes.push({
        turn_id: turn.id,
        turn_status: turn.status,
        dispatch_state: turn.dispatch_state || 'unknown',
        request_id: entry.attempt.request_id,
        provider_id: entry.attempt.provider_id,
        model_id: entry.attempt.model_id,
        status: entry.attempt.status,
        error_code: entry.attempt.error_code || null,
        started_at: entry.attempt.started_at || null,
        dispatched_at: entry.attempt.dispatched_at || null,
        finished_at: entry.attempt.finished_at || null,
        latest_owner_review: entry.latest_owner_review,
      });
    }
    if (recovery.legacyProviderUncertain) {
      outcomes.push({
        turn_id: turn.id,
        turn_status: turn.status,
        dispatch_state: turn.dispatch_state || 'unknown',
        request_id: null,
        provider_id: null,
        model_id: null,
        status: 'uncertain',
        error_code: 'legacy_untracked_dispatch',
        legacy_untracked_dispatch: true,
        latest_owner_review: recovery.legacyProviderReview,
      });
    }
  }
  return outcomes;
}

/**
 * List the resident-wide recovery backlog with exact identifiers for each
 * unresolved provider request and capability call. This is read-only and
 * intentionally returns the two identity types in separate collections.
 */
export function listResidentRecoveryOperations(storage, residentId, { limit = 50 } = {}) {
  const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
  const capabilityOutcomes = listResidentUnresolvedCapabilityOutcomes(storage, residentId);
  const providerOutcomes = listResidentUnresolvedProviderOutcomes(storage, residentId);
  const lifecycle = storage.getResidentAutonomySettings?.(residentId)?.lifecycle || {};
  return {
    resident_id: residentId,
    owner_paused: lifecycle.owner_paused === true,
    lifecycle_reason: lifecycle.reason || null,
    capability_outcome_count: capabilityOutcomes.length,
    provider_outcome_count: providerOutcomes.length,
    total_unresolved_count: capabilityOutcomes.length + providerOutcomes.length,
    capability_outcomes: capabilityOutcomes.slice(0, boundedLimit).map(outcome => ({
      turn_id: outcome.turn_id,
      conversation_id: outcome.conversation_id,
      turn_status: outcome.turn_status,
      call_id: outcome.call.call_id,
      capability: outcome.call.capability,
      status: outcome.call.status,
      effect_class: outcome.call.effect_class,
      arguments: boundedValue(outcome.call.arguments, 2500),
      result: boundedValue(outcome.call.result, 2500),
      error: typeof outcome.call.error === 'string' ? outcome.call.error.slice(0, 1500) : null,
      latest_owner_review: outcome.call.latest_owner_review,
      resolution_tool: 'house_resolve_recovery_operation',
      resolution_arguments: {
        turn_id: outcome.turn_id,
        call_id: outcome.call.call_id,
      },
    })),
    provider_outcomes: providerOutcomes.slice(0, boundedLimit).map(outcome => ({
      turn_id: outcome.turn_id,
      turn_status: outcome.turn_status,
      dispatch_state: outcome.dispatch_state,
      request_id: outcome.request_id,
      provider_id: outcome.provider_id || null,
      model_id: outcome.model_id || null,
      status: outcome.status || 'uncertain',
      error_code: outcome.error_code || null,
      legacy_untracked_dispatch: outcome.legacy_untracked_dispatch === true,
      latest_owner_review: outcome.latest_owner_review,
      resolution_tool: 'house_resolve_provider_outcome',
      request_id_instruction: outcome.legacy_untracked_dispatch
        ? 'Omit request_id for this legacy untracked provider dispatch.'
        : 'Pass this exact request_id; it is not a turn_id or capability call_id.',
    })),
    truncated: {
      capability_outcomes: capabilityOutcomes.length > boundedLimit,
      provider_outcomes: providerOutcomes.length > boundedLimit,
    },
    note: 'This list is read-only. Use the exact ID pairs shown: capability outcomes require (turn_id, call_id); provider outcomes require (turn_id, request_id). The two string values can coincidentally be identical; still pass them in their separate named fields. Never substitute one identifier type for another. Inspect individual operations before proposing resolution. Missing evidence is not proof that an operation did not happen.',
  };
}

/**
 * Inspect one terminal resident turn, optionally narrowed to a single call.
 * Returned evidence is bounded and no method that writes House state is used.
 */
export function inspectResidentRecoveryOperation(storage, residentId, {
  turn_id: turnId,
  call_id: callId = null,
} = {}) {
  if (typeof turnId !== 'string' || !turnId.trim()) {
    throw new TypeError('A House turn ID is required');
  }
  if (callId !== null && (typeof callId !== 'string' || !callId.trim())) {
    throw new TypeError('A capability call ID must be non-empty text when supplied');
  }
  const turn = storage?.getConversationTurn?.(turnId) || null;
  if (!turn || turn.resident_id !== residentId) return null;

  const allCalls = storage.listConversationTurnToolCalls?.(turn.id) || [];
  const selectedCalls = callId === null
    ? allCalls
    : allCalls.filter(call => call.call_id === callId);
  if (callId !== null && selectedCalls.length === 0) return null;

  const calls = selectedCalls.slice(0, 20).map(call => {
    const latestReview = storage.listConversationTurnToolCallReviews?.(
      turn.id, call.call_id,
    )?.at(-1) || null;
    const policy = getCapabilityExecutionPolicy(call.capability);
    return {
      call_id: call.call_id,
      capability: call.capability,
      effect_class: policy?.effect_class || 'unknown',
      recovery_contract: policy?.recovery_contract || null,
      status: call.status,
      awaiting_approval: call.awaiting_approval === true || call.awaiting_approval === 1,
      arguments: boundedValue(call.arguments, 3500),
      result: boundedValue(call.result, 3500),
      error: typeof call.error === 'string' ? call.error.slice(0, 2000) : null,
      latest_owner_review: latestReview,
      recovery_classification: classifyCapabilityRecoveryAttempt(
        call, latestReview, { storage, turn },
      ),
    };
  });

  const lifecycle = storage.getResidentAutonomySettings?.(residentId)?.lifecycle || {};
  const callArgs = selectedCalls.map(call => call.arguments || {});
  const checkpointIds = new Set(callArgs
    .filter(args => typeof args.checkpoint_id === 'string')
    .map(args => args.checkpoint_id));
  const intentionIds = new Set(callArgs
    .filter(args => typeof args.intention_id === 'string')
    .map(args => args.intention_id));
  const intentionTitles = new Set(callArgs
    .filter(args => typeof args.title === 'string')
    .map(args => args.title.trim().toLowerCase()).filter(Boolean));

  const checkpoints = typeof storage.listWorkCheckpoints === 'function'
    ? storage.listWorkCheckpoints(residentId, { limit: 1000, offset: 0 }) || []
    : [];
  const relatedCheckpoints = checkpoints.filter(checkpoint =>
    checkpointIds.has(checkpoint.id) ||
    checkpoint.source_turn_id === turn.id ||
    (Array.isArray(checkpoint.source_event_ids) && checkpoint.source_event_ids.includes(turn.id))
  ).slice(0, 30);
  for (const checkpoint of relatedCheckpoints) checkpointIds.add(checkpoint.id);

  const items = (Array.isArray(lifecycle.items) ? lifecycle.items : []).filter(item =>
    checkpointIds.has(item.payload?.recovery_checkpoint_id) ||
    checkpointIds.has(item.checkpoint_id) ||
    item.payload?.recovery_from_turn_id === turn.id ||
    item.result?.turn_id === turn.id ||
    relatedCheckpoints.some(checkpoint => checkpoint.work_item_id === item.id)
  ).slice(0, 30);

  const intentions = (Array.isArray(lifecycle.intentions) ? lifecycle.intentions : []).filter(intention =>
    intentionIds.has(intention.id) ||
    intentionTitles.has(String(intention.title || '').trim().toLowerCase()) ||
    (Array.isArray(intention.decisions) && intention.decisions.some(decision =>
      decision?.turn_id === turn.id
    ))
  ).slice(0, 30);

  const providerAttempts = storage.listProviderAttempts?.({
    turn_id: turn.id, limit: 100,
  }) || [];
  const providers = providerAttempts.map(attempt => ({
    ...attempt,
    latest_owner_review: storage.listProviderRecoveryReviews?.({
      turn_id: turn.id, request_id: attempt.request_id,
    })?.at(-1) || null,
  }));
  const residentProviderOutcomes = listResidentUnresolvedProviderOutcomes(storage, residentId);
  const allResidentCapabilityOutcomes = listResidentUnresolvedCapabilityOutcomes(storage, residentId);
  const totalResidentCapabilityOutcomes = allResidentCapabilityOutcomes.length;
  const residentCapabilityOutcomes = allResidentCapabilityOutcomes
    .slice(0, 50)
    .map(outcome => ({
      turn_id: outcome.turn_id,
      conversation_id: outcome.conversation_id,
      turn_status: outcome.turn_status,
      call_id: outcome.call.call_id,
      capability: outcome.call.capability,
      status: outcome.call.status,
      arguments: boundedValue(outcome.call.arguments, 2500),
      result: boundedValue(outcome.call.result, 2500),
      error: typeof outcome.call.error === 'string' ? outcome.call.error.slice(0, 1500) : null,
      latest_owner_review: outcome.call.latest_owner_review,
    }));
  const truncated = {
    tool_calls: callId === null && allCalls.length > calls.length || selectedCalls.length > calls.length,
    checkpoints: checkpoints.length >= 1000,
    lifecycle_items: (lifecycle.items || []).length > items.length,
    intentions: (lifecycle.intentions || []).length > intentions.length,
  };

  return {
    resident_id: residentId,
    turn: {
      id: turn.id,
      conversation_id: turn.conversation_id,
      status: turn.status,
      dispatch_state: turn.dispatch_state || 'unknown',
      created_at: turn.created_at || null,
      started_at: turn.started_at || null,
      finished_at: turn.finished_at || null,
      error: typeof turn.error === 'string' ? turn.error.slice(0, 3000) : null,
      user_message_id: turn.user_message_id || null,
      assistant_message_id: turn.assistant_message_id || null,
    },
    conversation: {
      owner_message: getMessage(storage, turn.user_message_id),
      assistant_message: getMessage(storage, turn.assistant_message_id),
    },
    capability_calls: calls,
    related_checkpoints: relatedCheckpoints.map(checkpoint => boundedValue(checkpoint, 5000)),
    related_lifecycle_items: items.map(item => boundedValue(item, 5000)),
    related_intentions: intentions.map(intention => boundedValue(intention, 5000)),
    lifecycle_state: {
      mode: lifecycle.mode || null,
      phase: lifecycle.phase || null,
      reason: lifecycle.reason || null,
      owner_paused: lifecycle.owner_paused === true,
      current_intention_id: lifecycle.current_intention_id || null,
      recovered_checkpoint_ids: [...checkpointIds].filter(id =>
        (lifecycle.recovered_checkpoint_ids || []).includes(id)
      ),
    },
    provider_attempts: providers,
    provider_resolution_targets: residentProviderOutcomes
      .filter(outcome => outcome.turn_id === turn.id)
      .map(outcome => ({
        target_type: outcome.legacy_untracked_dispatch ? 'legacy_untracked_dispatch' : 'provider_request',
        turn_id: outcome.turn_id,
        request_id: outcome.request_id,
        provider_id: outcome.provider_id || null,
        model_id: outcome.model_id || null,
        status: outcome.status || 'uncertain',
        error_code: outcome.error_code || null,
        resolution_tool: 'house_resolve_provider_outcome',
        instruction: outcome.legacy_untracked_dispatch
          ? 'Omit request_id. This is a legacy provider dispatch with no request-level journal.'
          : 'Pass this exact request_id as a separate property, even when its text happens to equal turn_id. It is never a capability call_id.',
      })),
    legacy_provider_review: providerAttempts.length === 0
      ? storage.listProviderRecoveryReviews?.({ turn_id: turn.id, request_id: null })?.at(-1) || null
      : null,
    resident_recovery_overview: {
      unresolved_capability_outcome_count: totalResidentCapabilityOutcomes,
      unresolved_capability_outcomes: residentCapabilityOutcomes,
      unresolved_provider_outcome_count: residentProviderOutcomes.length,
      unresolved_provider_outcomes: residentProviderOutcomes.slice(0, 50),
      truncated: {
        capability_outcomes: totalResidentCapabilityOutcomes > residentCapabilityOutcomes.length,
        provider_outcomes: residentProviderOutcomes.length > 50,
      },
      note: 'Provider uncertainty is a separate resident-wide safety barrier. Resolve it with house_resolve_provider_outcome, not house_resolve_recovery_operation. The provider request_id is distinct from both turn_id and capability call_id. Never infer provider idle from a lease expiry, an absent response, or missing local process evidence; confirmed_provider_idle requires direct owner verification.',
    },
    truncated,
    note: 'This inspection is read-only. A model assessment is not an authoritative outcome; any recovery decision must use the owner-approved resolution capability.',
  };
}


/**
 * Refresh only the resident-wide uncertainty hold after an owner-approved
 * capability review. Provider uncertainty always takes precedence, and the
 * owner's independent pause flag is never cleared here.
 */
export async function refreshResidentRecoveryHold(storage, workStack, residentId) {
  const providers = listResidentUnresolvedProviderOutcomes(storage, residentId);
  const capabilities = listResidentUnresolvedCapabilityOutcomes(storage, residentId);
  const lifecycle = workStack?.list?.(residentId);
  if (!lifecycle) return { provider_outcomes: providers, capability_outcomes: capabilities };

  const targetReason = providers.length ? 'provider_outcome_uncertain'
    : capabilities.length ? 'capability_outcome_uncertain' : null;
  if (targetReason && lifecycle.reason !== targetReason) {
    await workStack.setMode(residentId, 'asleep', targetReason, { allowPending: true });
  } else if (!targetReason &&
      ['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason)) {
    await workStack.setMode(residentId, 'asleep', 'owner_reconciled_interrupted_work', { allowPending: true });
  }

  const settings = storage.getResidentAutonomySettings?.(residentId) || {};
  if (targetReason ||
      ['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(lifecycle.reason)) {
    storage.updateResidentAutonomySettings?.(residentId, {
      ...settings,
      next_wake_at: null,
      last_status: targetReason ? 'blocked_uncertain' : 'owner_reconciled_interrupted_work',
      last_error: targetReason === 'provider_outcome_uncertain'
        ? 'Provider idle confirmation is still required.'
        : targetReason === 'capability_outcome_uncertain'
          ? 'Interrupted capability outcomes still require owner evidence.' : null,
    });
  }

  const providerTurns = new Set(providers.map(item => item.turn_id));
  const capabilityTurns = new Set(capabilities.map(item => item.turn_id));
  let workRunsPaused = 0;
  for (const run of storage.listWorkRuns?.(residentId, { limit: 500 }) || []) {
    if (run.status === 'blocked_uncertain' &&
        run.recovery_requires_owner_attestation !== true &&
        run.last_turn_id &&
        !providerTurns.has(run.last_turn_id) && !capabilityTurns.has(run.last_turn_id)) {
      storage.updateWorkRun?.(run.id, {
        status: 'paused',
        error: 'Interrupted slice reconciled. Resume this work run deliberately when ready.',
      });
      workRunsPaused += 1;
    }
  }
  return {
    provider_outcomes: providers,
    capability_outcomes: capabilities,
    reason: targetReason,
    work_runs_paused: workRunsPaused,
  };
}
