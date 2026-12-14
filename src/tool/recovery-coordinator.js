/**
 * Shared, evidence-first classification for interrupted House attempts.
 *
 * This module classifies individual durable operations, not whole conversations:
 * a provider request, capability invocation, or lifecycle attempt lookup. It
 * does not execute retries, settle work, or override run-level authorization.
 *
 * "safe_to_repeat" means a NEW operation may be admitted; it never authorizes
 * replaying an old provider request or capability invocation. Verification and
 * compensation remain reserved classifications until an operation-specific
 * read-after-write or allowlisted inverse contract exists.
 */
import { getCapabilityExecutionPolicy } from './idempotency.js';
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
const READ_ONLY_LIST_ACTION_CAPABILITIES = new Set([
  'house_manage_intention',
  'house_manage_desire',
  'house_manage_interrupted_work',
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

export function isCapabilityReadOnlyInvocation(call) {
  if (!call) return false;
  if (getCapabilityExecutionPolicy(call.capability)?.effect_class === 'read_only') return true;
  return READ_ONLY_LIST_ACTION_CAPABILITIES.has(call.capability) &&
    readRecord(call.arguments).action === 'list';
}

/**
 * Classify one durable capability invocation.
 *
 * An owner review is authoritative only for the exact journaled call. Model
 * text or arbitrary result fields cannot turn an uncertain mutation into a
 * repeatable operation.
 */
export function classifyCapabilityRecoveryAttempt(call, latestOwnerReview = null) {
  if (!call || typeof call !== 'object') return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;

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
  // Older builds omitted not_executed from this exact pre-execution policy
  // rejection. Recognize only that known message/code, never generic failures.
  if (getCapabilityExecutionPolicy(call.capability)?.effect_class === 'house_mutation' &&
      isAgencyActionLimitRejection(call)) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED;
  }
  if (isCapabilityReadOnlyInvocation(call)) {
    return RECOVERY_ATTEMPT_CLASSIFICATIONS.SAFE_TO_REPEAT;
  }

  // No currently registered House mutation has an operation-specific
  // verification or compensating-action contract. Keep all other outcomes
  // conservative until such a contract is added to the capability policy.
  return RECOVERY_ATTEMPT_CLASSIFICATIONS.UNKNOWN;
}

export function requiresCapabilityRecoveryReview(
  call,
  turnStatus,
  latestOwnerReview = null,
) {
  if (!call || !TERMINAL_TURN_STATUSES.has(turnStatus)) return false;
  // Any unrecognized mutating state remains reviewable. Known not-executed,
  // completed, and repeatable-read outcomes are filtered by the classifier.
  return classifyCapabilityRecoveryAttempt(call, latestOwnerReview) ===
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
        classification: classifyCapabilityRecoveryAttempt(call, latestOwnerReview),
      };
    });

  const unresolvedToolCalls = capabilityAttempts
    .filter(entry => requiresCapabilityRecoveryReview(
      entry.call, turn.status, entry.latest_owner_review,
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
