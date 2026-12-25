/**
 * Shared, evidence-first classification for interrupted House attempts.
 *
 * This module classifies individual durable operations, not whole conversations:
 * a provider request, capability invocation, or lifecycle attempt lookup. It
 * does not execute retries, settle work, or override run-level authorization.
 *
 * "safe_to_repeat" means a NEW operation may be admitted; it never authorizes
 * replaying an old provider request or capability invocation. Local mutation
 * verification is enabled only for capabilities with exact durable evidence;
 * every other mutation remains UNKNOWN until its own contract is registered.
 */
import { getCapabilityExecutionPolicy, isReadOnlyCapabilityAction } from './idempotency.js';
import { isLegacyProviderOutcomeUncertain } from '../inference/provider-outcome-classification.js';
import { isAgencyActionLimitRejection } from './action-limit.js';

export const RECOVERY_ATTEMPT_CLASSIFICATIONS = Object.freeze({
  NOT_EXECUTED: 'not_executed',
  COMPLETED: 'completed',
  SAFE_TO_REPEAT: 'safe_to_repeat',
  VERIFIABLE: 'verifiable',
  COMPENSATABLE: 'compensatable',
  UNKNOWN: 'unknown',
});

const TERMINAL_TURN_STATUSES = new Set([
  'completed', 'failed', 'interrupted', 'cancelled',
]);

function readRecord(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sameTopLevelRecord(left, right) {
  if (!left || typeof left !== 'object' || Array.isArray(left) ||
      !right || typeof right !== 'object' || Array.isArray(right)) return false;
  const normalize = value => Object.fromEntries(
    Object.keys(value).sort().map(key => [key, value[key]]),
  );
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

export function isCapabilityReadOnlyInvocation(call) {
  if (!call) return false;
  if (getCapabilityExecutionPolicy(call.capability)?.effect_class === 'read_only') return true;
  return isReadOnlyCapabilityAction(call.capability, readRecord(call.arguments));
}

function getResidentLifecycle(storage, residentId) {
  if (typeof storage?.getResidentAutonomySettings !== 'function' ||
      typeof residentId !== 'string' || !residentId) return null;
  try {
    return storage.getResidentAutonomySettings(residentId)?.lifecycle || null;
  } catch {
    return null;
  }
}

function hasResidentDecision(record, action, turnId) {
  return Array.isArray(record?.decisions) && record.decisions.some(decision =>
    decision?.source === 'resident' &&
    decision.action === action &&
    decision.turn_id === turnId
  );
}

/**
 * Verify only mutations whose durable House records contain exact provenance.
 * A null result means this capability has no verifier here; UNKNOWN is returned
 * when a known verifier cannot obtain sufficient evidence.
 */
export function classifyDurableHouseMutationOutcome(storage, turn, call) {
  if (!storage || !turn || typeof turn.id !== 'string' ||
      typeof turn.resident_id !== 'string' || !call) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }

  const args = readRecord(call.arguments);

  if (call.capability === 'house_steward' && args.action === 'complete_review') {
    if (typeof args.role_id !== 'string' || !args.role_id.trim() ||
        !Array.isArray(args.reviewed_event_ids) ||
        !Number.isSafeInteger(args.reviewed_through_cursor) ||
        !Number.isSafeInteger(args.expected_revision) ||
        typeof storage.getRole !== 'function' ||
        typeof storage.getRoleReviewCheckpoint !== 'function') {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let checkpoint;
    try {
      const role = storage.getRole(args.role_id);
      if (!role || !['steward', 'house-steward'].includes(role.slug)) {
        return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
      }
      checkpoint = storage.getRoleReviewCheckpoint(role.id);
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (checkpoint.reviewed_through_cursor === args.reviewed_through_cursor &&
        checkpoint.reviewed_through_event_id ===
          (args.reviewed_through_event_id ?? null)) {
      // The transactional checkpoint itself proves that this exact batch (or
      // an equivalent earlier acknowledgement) committed.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
    }
    if (checkpoint.revision === args.expected_revision &&
        checkpoint.reviewed_through_cursor < args.reviewed_through_cursor) {
      // The exact precondition remains intact, so the atomic checkpoint write
      // did not commit. No replay or owner review is needed.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }

  if (call.capability === 'house_steward' && args.action === 'execute_follow_through') {
    if (typeof args.role_id !== 'string' || !args.role_id.trim() ||
        typeof args.decision_id !== 'string' || !args.decision_id.trim() ||
        args.runbook_id !== 'prune_expired_disposable_space_scratch' ||
        typeof turn?.id !== 'string' || !turn.id.trim() ||
        typeof call.call_id !== 'string' || !call.call_id.trim() ||
        typeof storage.getRoleStewardFollowThroughByInvocation !== 'function' ||
        typeof storage.getHouseMaintenanceRunBySource !== 'function') {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let receipt;
    try {
      receipt = storage.getRoleStewardFollowThroughByInvocation(
        args.role_id, turn.id, call.call_id,
      );
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (!receipt) return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    if (receipt.decision_id !== args.decision_id || receipt.runbook_id !== args.runbook_id) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let execution;
    try {
      execution = storage.getHouseMaintenanceRunBySource(receipt.source);
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (execution?.state === 'not_started') {
      // MaintenanceRunbooks journals the start before it mutates scratch files.
      // Without that event, the cleanup procedure provably did not begin.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    }
    if (execution?.state === 'settled') {
      // A terminal success or failure event means the operation ran. Never
      // repeat it merely because its original tool response was lost.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }

  if (call.capability === 'house_steward' && args.action === 'record_decision') {
    if (typeof args.role_id !== 'string' || !args.role_id.trim() ||
        typeof turn?.id !== 'string' || !turn.id.trim() ||
        typeof call.call_id !== 'string' || !call.call_id.trim() ||
        typeof storage.getRoleStewardDecisionByInvocation !== 'function') {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let decision;
    try {
      decision = storage.getRoleStewardDecisionByInvocation(
        args.role_id, turn.id, call.call_id,
      );
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (!decision) {
      // The unique (role, turn, call) receipt is written in the same SQLite
      // transaction as the decision. A successful lookup with no row proves
      // this exact write did not commit; it does not authorize replay of any
      // other operation from the original turn.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    }
    const expected = {
      issue_id: args.issue_id,
      issue_revision: args.issue_revision,
      source_event_ids: [...(Array.isArray(args.source_event_ids) ? args.source_event_ids : [])].sort(),
      decision: args.decision,
      rationale: typeof args.rationale === 'string' ? args.rationale.trim() : args.rationale,
      authority_basis: typeof args.authority_basis === 'string' ? args.authority_basis.trim() : args.authority_basis,
      planned_action: typeof args.planned_action === 'string' ? args.planned_action.trim() : args.planned_action,
    };
    const actual = {
      issue_id: decision.issue_id,
      issue_revision: decision.issue_revision,
      source_event_ids: [...decision.source_event_ids].sort(),
      decision: decision.decision,
      rationale: decision.rationale,
      authority_basis: decision.authority_basis,
      planned_action: decision.planned_action,
    };
    return sameTopLevelRecord(expected, actual)
      ? RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED
      : RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }

  if (call.capability === 'house_manage_intention') {
    if (!['create', 'update', 'complete', 'abandon'].includes(args.action)) return null;
    const lifecycle = getResidentLifecycle(storage, turn.resident_id);
    if (!Array.isArray(lifecycle?.intentions)) return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;

    if (args.action === 'create') {
      const created = lifecycle.intentions.find(intention =>
        hasResidentDecision(intention, 'create', turn.id)
      );
      if (created) return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;

      // An already-active intention with the same normalized title is a
      // successful deduplicated no-op in manageIntention().
      const title = typeof args.title === 'string' ? args.title.trim().toLowerCase() : '';
      if (title && lifecycle.intentions.some(intention =>
        intention.status === 'active' &&
        typeof intention.title === 'string' &&
        intention.title.trim().toLowerCase() === title
      )) {
        return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
      }
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }

    const intention = lifecycle.intentions.find(item => item.id === args.intention_id);
    if (!intention || !hasResidentDecision(intention, args.action, turn.id)) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (args.action === 'complete' && intention.status !== 'completed') {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (args.action === 'abandon' && intention.status !== 'abandoned') {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  }

  if (call.capability === 'house_manage_interrupted_work') {
    if (args.action !== 'resume' || typeof args.checkpoint_id !== 'string' ||
        !args.checkpoint_id.trim()) return null;

    let checkpoint;
    try {
      checkpoint = storage.getWorkCheckpoint?.(args.checkpoint_id) || null;
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (!checkpoint || checkpoint.resident_id !== turn.resident_id) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    const lifecycle = getResidentLifecycle(storage, turn.resident_id);
    if (!Array.isArray(lifecycle?.items) ||
        !Array.isArray(lifecycle?.recovered_checkpoint_ids)) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }

    const queuedContinuation = lifecycle.items.some(item =>
      item?.payload?.recovery_checkpoint_id === checkpoint.id
    );
    const recoveredMarker = lifecycle.recovered_checkpoint_ids.includes(checkpoint.id);
    const checkpointLink = typeof checkpoint.recovery_continuation_id === 'string' &&
      checkpoint.recovery_continuation_id.length > 0;
    if (queuedContinuation || recoveredMarker || checkpointLink) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
    }

    // enqueueResidentRecovery persists the queue entry and recovered marker
    // together before attempting the secondary checkpoint mirror. With a
    // readable authoritative lifecycle and an unchanged interrupted checkpoint,
    // absence of all three records proves that this resume did not take effect.
    if (checkpoint.status === 'interrupted' &&
        !queuedContinuation && !recoveredMarker && !checkpointLink) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }

  if (call.capability === 'house_update_checkpoint') {
    if (typeof call.call_id !== 'string' || !call.call_id) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let receipt;
    try {
      receipt = storage.getConversationTurnToolCallEffectReceipt?.(turn.id, call.call_id) || null;
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (!receipt ||
        receipt.turn_id !== turn.id ||
        receipt.call_id !== call.call_id ||
        receipt.resident_id !== turn.resident_id ||
        receipt.capability !== 'house_update_checkpoint' ||
        receipt.effect_type !== 'checkpoint_update' ||
        receipt.target_id !== args.checkpoint_id) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  }

  if (call.capability === 'house_link_memories') {
    if (typeof call.call_id !== 'string' || !call.call_id) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    let receipt;
    try {
      receipt = storage.getMemoryLinkToolCallEffectReceipt?.(turn.id, call.call_id) || null;
    } catch {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    if (!receipt) return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    const effect = readRecord(receipt.effect);
    if (receipt.turn_id !== turn.id ||
        receipt.call_id !== call.call_id ||
        receipt.resident_id !== turn.resident_id ||
        receipt.capability !== 'house_link_memories' ||
        typeof receipt.link_id !== 'string' || !receipt.link_id ||
        effect.link_id !== receipt.link_id ||
        !sameTopLevelRecord(effect.requested_arguments, args)) {
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
    }
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  }

  return null;
}

export function classifyCapabilityRecoveryAttempt(call, latestOwnerReview = null, context = {}) {
  if (!call || typeof call !== 'object') return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;

  // An atomic House receipt is stronger than a contradictory later assertion:
  // it proves this exact memory-link call committed its database transaction.
  if (call.capability === 'house_link_memories' &&
      classifyDurableHouseMutationOutcome(context.storage, context.turn, call) ===
        RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  }

  if (latestOwnerReview?.decision === 'confirmed_applied') {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  }
  if (latestOwnerReview?.decision === 'confirmed_not_applied') {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
  }

  const result = readRecord(call.result);
  if (call.awaiting_approval === true ||
      result.not_executed === true ||
      ['requested', 'awaiting_approval', 'not_executed'].includes(call.status)) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
  }

  if (call.status === 'succeeded') return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
  // Tool-catalog actions are idempotent House configuration updates. A retry
  // may safely reapply pickup/put-down even if the journal write was interrupted.
  if (getCapabilityExecutionPolicy(call.capability)?.repeatability === 'idempotent_configuration') {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
  }
  // Older builds omitted not_executed from this exact pre-execution policy
  // rejection. Recognize only that known message/code, never generic failures.
  if (getCapabilityExecutionPolicy(call.capability)?.effect_class === 'house_mutation' &&
      isAgencyActionLimitRejection(call)) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
  }
  if (isCapabilityReadOnlyInvocation(call)) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
  }

  const durableClassification = classifyDurableHouseMutationOutcome(
    context.storage, context.turn, call,
  );
  if (durableClassification) return durableClassification;

  // Other House mutations remain conservative until their own exact
  // read-after-write or compensation contract is registered.
  return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
}

export function requiresCapabilityRecoveryReview(
  call,
  turnStatus,
  latestOwnerReview = null,
  context = {},
) {
  if (!call || !TERMINAL_TURN_STATUSES.has(turnStatus)) return false;
  // Any unrecognized mutating state remains reviewable. Known not-executed,
  // completed, and repeatable-read outcomes are filtered by the classifier.
  return classifyCapabilityRecoveryAttempt(call, latestOwnerReview, context) ===
    RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
}

/**
 * Classify a provider request without confusing lane-idleness with successful
 * completion. A confirmed-idle review permits a fresh request, never replay of
 * the original request ID.
 */
export function classifyProviderRecoveryAttempt(attempt, latestOwnerReview = null) {
  if (!attempt || typeof attempt !== 'object') return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  if (latestOwnerReview?.decision === 'confirmed_provider_idle') {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
  }

  switch (attempt.status) {
    case 'completed':
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED;
    case 'not_dispatched':
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
    case 'failed':
    case 'cancelled':
      // finishProviderAttempt is written only after the adapter reaches a
      // terminal outcome. This permits a later, distinct request.
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
    case 'dispatching':
    case 'running':
    case 'uncertain':
    default:
      return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }
}

export function classifyLegacyProviderRecoveryAttempt(turn, latestOwnerReview = null) {
  if (!isLegacyProviderOutcomeUncertain(turn)) return null;
  if (latestOwnerReview?.decision === 'confirmed_provider_idle') {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
  }
  return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
}

/**
 * Inspect the provider and capability journals for one terminal House turn.
 * Both ordinary stale-work recovery and work-run recovery consume this same
 * evidence so their uncertainty decisions cannot drift.
 */
export function inspectTurnRecoveryAttempts(storage, turn, options = {}) {
  if (!storage || !turn || typeof turn.id !== 'string') {
    return {
      capabilityAttempts: [],
      providerAttempts: [],
      unresolvedToolCalls: [],
      unresolvedProviderAttempts: [],
      providerUncertain: false,
      legacyProviderUncertain: false,
      legacyProviderReview: null,
    };
  }

  const includeCapabilities = options.includeCapabilities !== false;
  const includeProviders = options.includeProviders !== false;
  const capabilityAttempts = (includeCapabilities
    ? storage.listConversationTurnToolCalls?.(turn.id) || []
    : [])
    .map(call => {
      const latestOwnerReview = storage.listConversationTurnToolCallReviews?.(
        turn.id, call.call_id,
      )?.at(-1) || null;
      return {
        call,
        latest_owner_review: latestOwnerReview,
        classification: classifyCapabilityRecoveryAttempt(call, latestOwnerReview, { storage, turn }),
      };
    });

  const unresolvedToolCalls = capabilityAttempts
    .filter(entry => requiresCapabilityRecoveryReview(
      entry.call, turn.status, entry.latest_owner_review, { storage, turn },
    ));

  const providerAttempts = (includeProviders ? storage.listProviderAttempts?.({
    turn_id: turn.id, limit: 500,
  }) || [] : []).map(attempt => {
    const latestOwnerReview = storage.listProviderRecoveryReviews?.({
      turn_id: turn.id, request_id: attempt.request_id,
    })?.at(-1) || null;
    return {
      attempt,
      latest_owner_review: latestOwnerReview,
      classification: classifyProviderRecoveryAttempt(attempt, latestOwnerReview),
    };
  });

  const unresolvedProviderAttempts = providerAttempts.filter(entry =>
    entry.classification === RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
  );

  const legacyProviderReview = includeProviders && providerAttempts.length === 0
    ? storage.listProviderRecoveryReviews?.({
        turn_id: turn.id, request_id: null,
      })?.at(-1) || null
    : null;
  const legacyClassification = includeProviders && providerAttempts.length === 0
    ? classifyLegacyProviderRecoveryAttempt(turn, legacyProviderReview)
    : null;
  const legacyProviderUncertain = legacyClassification ===
    RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;

  return {
    capabilityAttempts,
    providerAttempts,
    unresolvedToolCalls,
    unresolvedProviderAttempts,
    providerUncertain: unresolvedProviderAttempts.length > 0 || legacyProviderUncertain,
    legacyProviderUncertain,
    legacyProviderReview,
  };
}

/**
 * A missing turn proves an attempt never crossed House's durable turn-creation
 * boundary only when the exact key was queried successfully. Missing identity
 * or an unavailable lookup must remain unknown.
 */
export function classifyWorkAttemptTurnLookup({ attemptKey, lookupAvailable, turn } = {}) {
  if (typeof attemptKey !== 'string' || !attemptKey.trim() || lookupAvailable !== true) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
  }
  return turn == null
    ? RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED
    : RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
}


/**
 * Reconcile one expired claimed work item against its exact durable House turn.
 *
 * This is the shared attempt-level settlement primitive used by ordinary
 * resident work and long-running work runs. Callers retain ownership of their
 * outer lifecycle policy (run deadlines, pause/resume, authorization, and
 * owner-attestation requirements).
 *
 * The operation is restart-safe: it never replays a provider request or
 * capability call. It either requeues an attempt proven not to have created a
 * House turn, settles a terminal turn using its durable journals, or returns a
 * blocker without guessing.
 */
export async function recoverClaimedWorkItemAttempt({
  storage,
  workStack,
  residentId,
  item,
  turnCoordinator = null,
  expectedConversationId = null,
  workRunId = null,
} = {}) {
  const attemptKey = item?.active_attempt_key || item?.last_attempt_key || null;
  const blocked = (
    message,
    reason = 'provider_outcome_uncertain',
    turn = null,
    recoveryKind = 'structural',
  ) => ({
    action: 'blocked',
    classification: RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
    recovery_kind: recoveryKind,
    reason,
    message,
    turn,
  });

  if (typeof residentId !== 'string' || !residentId.trim() ||
      typeof item?.id !== 'string' || !item.id.trim()) {
    return blocked('The expired work claim is missing its resident or work-item identity.');
  }
  if (typeof attemptKey !== 'string' || !attemptKey.trim()) {
    return blocked('An expired work lease has no durable attempt identity; House cannot prove which attempt it belongs to.');
  }
  if (typeof storage?.getConversationTurnByIdempotencyKey !== 'function') {
    return blocked('The storage adapter cannot verify the expired work attempt identity.');
  }

  let turn;
  try {
    turn = storage.getConversationTurnByIdempotencyKey(residentId, attemptKey) || null;
  } catch (error) {
    return blocked(
      `The exact work-attempt lookup failed; House cannot prove whether the attempt reached provider dispatch: ${error.message}`,
    );
  }

  const lookupClassification = classifyWorkAttemptTurnLookup({
    attemptKey,
    lookupAvailable: true,
    turn,
  });
  if (lookupClassification === RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED) {
    if (typeof workStack?.settle !== 'function' ||
        typeof item.lease_id !== 'string' || !item.lease_id) {
      return blocked('The expired work claim has no valid lease handle for safe requeue.');
    }
    let settled;
    try {
      settled = await workStack.settle(
        residentId, item.id, item.lease_id, 'pending', {
          reason: 'worker_lease_expired_before_turn_creation',
          recovered_after_restart: true,
          ...(workRunId ? { work_run_id: workRunId } : {}),
        },
      );
    } catch (error) {
      return blocked(`The not-executed work attempt could not be returned to the queue: ${error.message}`);
    }
    if (!settled?.success) {
      return blocked(
        'An expired work lease could not be safely returned to the queue.',
      );
    }
    return {
      action: 'requeued',
      classification: RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED,
      turn: null,
      settlement: settled,
    };
  }

  if (!turn) {
    // Defensive: a successful lookup that cannot resolve its exact key should
    // never be treated as proof the operation did not execute.
    return blocked('The exact work-attempt lookup returned an inconclusive result.');
  }

  if (turn.resident_id !== residentId ||
      turn.idempotency_key !== attemptKey ||
      (expectedConversationId && turn.conversation_id !== expectedConversationId)) {
    return blocked(
      'The expired work lease resolved to a turn outside its exact resident, conversation, or attempt identity.',
      'provider_outcome_uncertain',
      turn,
    );
  }

  if (turn.status === 'running' || turn.status === 'queued') {
    const stats = turnCoordinator?.getResidentStats?.(residentId);
    if ((stats?.active || 0) > 0 || (stats?.queued || 0) > 0) {
      return {
        action: 'active',
        classification: RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN,
        turn,
      };
    }
    return blocked(
      'The last work turn is still recorded as active, but House cannot find its worker after restart.',
      'provider_outcome_uncertain',
      turn,
    );
  }

  if (!TERMINAL_TURN_STATUSES.has(turn.status)) {
    return blocked(
      `The work-attempt turn has an unknown lifecycle state (${turn.status || 'missing'}); owner review is required before further inference.`,
      'provider_outcome_uncertain',
      turn,
    );
  }

  const outcomes = inspectTurnRecoveryAttempts(storage, turn);
  if (outcomes.unresolvedToolCalls.length || outcomes.providerUncertain) {
    const reason = outcomes.providerUncertain
      ? 'provider_outcome_uncertain' : 'capability_outcome_uncertain';
    const message = outcomes.providerUncertain
      ? 'The interrupted work turn has an unresolved provider outcome; owner confirmation is required before further inference.'
      : `The interrupted work turn has ${outcomes.unresolvedToolCalls.length} capability side effect(s) requiring owner evidence before further inference.`;
    if (typeof workStack?.settlePending === 'function') {
      try {
        const settlement = await workStack.settlePending(
          residentId, item.id, 'failed', {
            turn_id: turn.id,
            status: turn.status,
            error: message,
            recovered_after_restart: true,
            ...(workRunId ? { work_run_id: workRunId } : {}),
          },
        );
        if (!settlement?.success) {
          return blocked(
            `${message} The corresponding work item could not be settled.`,
            reason,
            turn,
          );
        }
      } catch (error) {
        return blocked(`${message} Work-item settlement failed: ${error.message}`, reason, turn);
      }
    }
    return blocked(message, reason, turn, 'outcome_uncertain');
  }

  const outcome = turn.status === 'completed' ? 'completed'
    : turn.status === 'cancelled' ? 'cancelled' : 'failed';
  if (typeof workStack?.settlePending !== 'function') {
    return blocked(
      'The terminal work turn is known, but durable work-item settlement is unavailable.',
      'provider_outcome_uncertain',
      turn,
    );
  }

  let settlement;
  try {
    settlement = await workStack.settlePending(
      residentId, item.id, outcome, {
        turn_id: turn.id,
        status: turn.status,
        error: turn.error || null,
        recovered_after_restart: true,
        ...(workRunId ? { work_run_id: workRunId } : {}),
      },
    );
  } catch (error) {
    return blocked(
      `The terminal work turn could not be reconciled with its claimed work item: ${error.message}`,
      'provider_outcome_uncertain',
      turn,
    );
  }
  if (!settlement?.success) {
    return blocked(
      'The terminal work turn could not be reconciled with its stale lifecycle claim.',
      'provider_outcome_uncertain',
      turn,
    );
  }

  return {
    action: 'settled',
    classification: turn.status === 'completed'
      ? RECOVERY_ATTEMPT_CLASSIFICATIONS.COMPLETED
      : RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT,
    outcome,
    turn,
    settlement,
  };
}
