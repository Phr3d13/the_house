/**
 * Canonical classification for unresolved resident capability side effects.
 *
 * A capability needs owner reconciliation only when its House turn is terminal,
 * execution crossed the durable boundary, and House could not establish a final
 * outcome. A failed mutation can still have partially changed House state, so
 * it remains reviewable unless execution is explicitly marked not_executed.
 * Reads and unapproved requests are not side effects. This module is shared by startup recovery, owner recovery, and
 * resident-facing checkpoint inspection so those surfaces cannot drift.
 */

import { getCapabilityExecutionPolicy } from './idempotency.js';

export const CAPABILITY_RECOVERY_TERMINAL_TURN_STATUSES = Object.freeze([
  'completed', 'failed', 'interrupted', 'cancelled',
]);

const RESOLVED_OWNER_DECISIONS = new Set([
  'confirmed_applied',
  'confirmed_not_applied',
]);
const READ_ONLY_LIST_ACTION_CAPABILITIES = new Set([
  'house_manage_intention',
  'house_manage_desire',
  'house_manage_interrupted_work',
]);

function readCallArguments(call) {
  if (call?.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)) {
    return call.arguments;
  }
  if (typeof call?.arguments === 'string') {
    try {
      const parsed = JSON.parse(call.arguments);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function readCallResult(call) {
  if (call?.result && typeof call.result === 'object' && !Array.isArray(call.result)) {
    return call.result;
  }
  if (typeof call?.result === 'string') {
    try {
      const parsed = JSON.parse(call.result);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function isCapabilityReadOnlyInvocation(call) {
  if (!call) return false;
  if (getCapabilityExecutionPolicy(call.capability)?.effect_class === 'read_only') return true;
  return READ_ONLY_LIST_ACTION_CAPABILITIES.has(call.capability) &&
    readCallArguments(call).action === 'list';
}

export function requiresCapabilityOutcomeReview(call, turnStatus) {
  if (!call || !CAPABILITY_RECOVERY_TERMINAL_TURN_STATUSES.includes(turnStatus)) return false;
  if (Boolean(call.awaiting_approval)) return false;
  if (readCallResult(call).not_executed === true) return false;
  if (!['executing', 'uncertain', 'failed'].includes(call.status)) return false;
  return !isCapabilityReadOnlyInvocation(call);
}

export function listResidentUnresolvedCapabilityOutcomes(storage, residentId) {
  if (typeof storage?.listResidentConversationTurns !== 'function' ||
      typeof storage?.listConversationTurnToolCalls !== 'function') return [];

  const outcomes = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const turns = storage.listResidentConversationTurns(residentId, {
      statuses: CAPABILITY_RECOVERY_TERMINAL_TURN_STATUSES,
      limit: pageSize,
      offset,
    }) || [];

    for (const turn of turns) {
      for (const call of storage.listConversationTurnToolCalls(turn.id) || []) {
        if (!requiresCapabilityOutcomeReview(call, turn.status)) continue;
        const latestReview = storage.listConversationTurnToolCallReviews?.(turn.id, call.call_id)?.at(-1) || null;
        if (RESOLVED_OWNER_DECISIONS.has(latestReview?.decision)) continue;

        outcomes.push({
          turn_id: turn.id,
          conversation_id: turn.conversation_id,
          turn_status: turn.status,
          call: {
            call_id: call.call_id,
            capability: call.capability,
            status: call.status,
            effect_class: getCapabilityExecutionPolicy(call.capability)?.effect_class || 'unknown',
            owner_review_required: true,
            owner_review_resolved: false,
            latest_owner_review: latestReview,
            arguments: call.arguments ?? {},
            result: call.result ?? null,
            error: call.error || null,
          },
        });
      }
    }

    if (turns.length < pageSize) break;
    offset += turns.length;
  }

  return outcomes;
}
