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
import {
  isCapabilityReadOnlyInvocation as isCapabilityReadOnlyInvocationFromCoordinator,
  requiresCapabilityRecoveryReview,
} from './recovery-coordinator.js';

export const CAPABILITY_RECOVERY_TERMINAL_TURN_STATUSES = Object.freeze([
  'completed', 'failed', 'interrupted', 'cancelled',
]);

export function isCapabilityReadOnlyInvocation(call) {
  return isCapabilityReadOnlyInvocationFromCoordinator(call);
}

export function requiresCapabilityOutcomeReview(
  call, turnStatus, latestOwnerReview = null, context = {},
) {
  return requiresCapabilityRecoveryReview(call, turnStatus, latestOwnerReview, context);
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
        const latestReview = storage.listConversationTurnToolCallReviews?.(turn.id, call.call_id)?.at(-1) || null;
        if (!requiresCapabilityRecoveryReview(
          call, turn.status, latestReview, { storage, turn },
        )) continue;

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
