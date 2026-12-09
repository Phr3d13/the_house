/**
 * Letta approval-conflict continuation state.
 *
 * This state machine contains only the adapter-specific stream recovery
 * protocol. It does not own House turn completion, deadlines, or cancellation.
 */
export function createLettaApprovalRecoveryState() {
  let recovering = false;
  let sawActivity = false;
  let idleStatusCount = 0;
  let complete = false;

  return Object.freeze({
    get recovering() { return recovering; },
    get complete() { return complete; },

    observeTerminalOutcome(outcome) {
      if (outcome?.kind === 'approval_recovery') {
        recovering = true;
        idleStatusCount = 0;
        return 'recover';
      }
      complete = true;
      return 'terminal';
    },

    observeEvent({ type, status, hasAssistantContent = false } = {}) {
      if (!recovering || complete) return false;
      if (type === 'loop_status' && status === 'WAITING_ON_INPUT') {
        idleStatusCount += 1;
        // The first idle status may have been queued before approval resumed.
        if (sawActivity || idleStatusCount >= 2) {
          complete = true;
          return true;
        }
        return false;
      }
      if (hasAssistantContent || type === 'reasoning' || type === 'tool_call' ||
          type === 'tool_result' || type === 'stream_event') {
        sawActivity = true;
      }
      return false;
    },

    finishStreamRound({ approvalConflictSeenThisRound = false } = {}) {
      if (complete) return 'complete';
      if (approvalConflictSeenThisRound) return 'continue';
      if (recovering) {
        // The resumed stream ended without another result/status. This is the
        // established SDK recovery contract: there are no more turn events.
        complete = true;
        return 'complete';
      }
      return 'stop';
    },
  });
}
