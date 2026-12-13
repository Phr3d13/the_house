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
const ACTIVE_PROVIDER_ATTEMPT_STATUSES = new Set([
  'dispatching', 'running', 'uncertain',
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
  if (!['executing', 'uncertain', 'failed'].includes(call.status)) return false;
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
    ACTIVE_PROVIDER_ATTEMPT_STATUSES.has(entry.attempt.status) &&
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
