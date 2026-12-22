import {
  classifyWorkAttemptTurnLookup,
  RECOVERY_ATTEMPT_CLASSIFICATIONS,
} from './recovery-coordinator.js';

/**
 * Close only scheduler-generated resume-awake checkpoints whose exact attempt
 * is proven never to have created a House turn. This is an audited no-op
 * reconciliation, not a general-purpose checkpoint cleanup rule.
 */
export function reconcileOrphanedAutoResumeCheckpoints(storage, residentId, lifecycle, { onEffect = null } = {}) {
  if (!storage || typeof residentId !== 'string' || !residentId ||
      typeof storage.listWorkCheckpoints !== 'function' ||
      typeof storage.getConversationTurnByIdempotencyKey !== 'function' ||
      typeof storage.updateWorkCheckpoint !== 'function') return [];

  const items = Array.isArray(lifecycle?.items) ? lifecycle.items : [];
  const itemsById = new Map(items.map(item => [item?.id, item]));
  const candidates = [];
  const pageSize = 500;
  let offset = 0;

  while (true) {
    let page;
    try {
      page = storage.listWorkCheckpoints(residentId, {
        status: 'interrupted',
        limit: pageSize,
        offset,
        exclude_recovered: true,
        exclude_work_runs: true,
      });
    } catch {
      return [];
    }
    if (!Array.isArray(page) || page.length === 0) break;
    candidates.push(...page);
    if (page.length < pageSize) break;
    offset += page.length;
  }

  const reconciled = [];
  const noTurnAuditLine = 'House automatically closed this resume-awake checkpoint because its exact work attempt never created a House turn.';
  const laneBlockedAuditLine = 'House automatically closed this resume-awake checkpoint because its exact attempt was rejected by a quarantined provider/model lane before dispatch; no resident work or provider operation was executed.';
  const laneAdmissionErrors = new Set([
    'inference_provider_model_quarantined',
    'inference_provider_lane_state_unavailable',
  ]);

  for (const checkpoint of candidates) {
    if (!checkpoint || checkpoint.resident_id !== residentId ||
        checkpoint.status !== 'interrupted' ||
        checkpoint.work_run_id || checkpoint.recovery_continuation_id) {
      continue;
    }

    const item = itemsById.get(checkpoint.work_item_id);
    if (!item || item.type !== 'self_directed' ||
        typeof item.id !== 'string' || !item.id.startsWith('resume-awake:') ||
        item.source_id !== item.id || item.payload?.work_run_id ||
        item.payload?.reason !== 'resume_awake_lifecycle' ||
        !['failed', 'cancelled'].includes(item.status)) {
      continue;
    }

    const checkpointAttemptKey = checkpoint.associated_attempt_key ||
      checkpoint.active_attempt_key || null;
    const currentAttemptKey = item.active_attempt_key || item.last_attempt_key || null;
    if (!checkpointAttemptKey || !currentAttemptKey ||
        checkpointAttemptKey !== currentAttemptKey ||
        !isCheckpointCurrentWorkAttempt(checkpoint, item, null)) {
      continue;
    }

    let turn;
    try {
      turn = storage.getConversationTurnByIdempotencyKey(residentId, checkpointAttemptKey) || null;
    } catch {
      continue;
    }

    let laneAdmissionOnly = false;
    if (turn && checkpoint.source_turn_id === turn.id &&
        item.result?.turn_id === turn.id &&
        turn.resident_id === residentId &&
        turn.idempotency_key === checkpointAttemptKey &&
        turn.status === 'failed' &&
        item.status === 'failed' &&
        item.result?.status === 'failed' &&
        laneAdmissionErrors.has(item.result?.error_code) &&
        (item.result?.dispatch_state === undefined ||
          item.result.dispatch_state === 'not_dispatched') &&
        (!checkpoint.conversation_id || turn.conversation_id === checkpoint.conversation_id) &&
        typeof storage.listProviderAttempts === 'function' &&
        typeof storage.listConversationTurnToolCalls === 'function') {
      try {
        // This special case is narrower than generic turn recovery: the exact
        // broker error is only emitted before provider dispatch, and House
        // independently verifies that the turn has neither a provider attempt
        // nor a capability execution record before closing its synthetic wake.
        const providerAttempts = storage.listProviderAttempts({ turn_id: turn.id, limit: 1 });
        const toolCalls = storage.listConversationTurnToolCalls(turn.id);
        laneAdmissionOnly = Array.isArray(providerAttempts) && providerAttempts.length === 0 &&
          Array.isArray(toolCalls) && toolCalls.length === 0;
      } catch {
        laneAdmissionOnly = false;
      }
    }

    const sourceEventIds = Array.isArray(checkpoint.source_event_ids)
      ? checkpoint.source_event_ids.filter(value => typeof value === 'string' && value)
      : [];
    const expectedSourceIds = new Set([item.id, item.source_id].filter(
      value => typeof value === 'string' && value,
    ));
    if (laneAdmissionOnly) expectedSourceIds.add(turn.id);
    if (sourceEventIds.some(value => !expectedSourceIds.has(value))) continue;

    if (checkpoint.source_turn_id) {
      // A real turn is never automatically closed except for this exact,
      // verifiably pre-dispatch lane-admission refusal.
      if (!laneAdmissionOnly) continue;
    } else {
      const classification = classifyWorkAttemptTurnLookup({
        attemptKey: checkpointAttemptKey,
        lookupAvailable: true,
        turn,
      });
      if (classification !== RECOVERY_ATTEMPT_CLASSIFICATIONS.NOT_EXECUTED) continue;
    }

    const auditLine = laneAdmissionOnly ? laneBlockedAuditLine : noTurnAuditLine;
    const completedSteps = Array.isArray(checkpoint.completed_steps)
      ? checkpoint.completed_steps.slice() : [];
    if (!completedSteps.includes(auditLine)) completedSteps.push(auditLine);
    try {
      onEffect?.();
      const updated = storage.updateWorkCheckpoint(checkpoint.id, {
        status: 'abandoned',
        next_action: null,
        completed_steps: completedSteps,
      });
      if (updated) reconciled.push(checkpoint.id);
    } catch {
      // If durable closure fails, leave the interrupted checkpoint visible.
    }
  }
  return reconciled;
}

/**
 * Returns actionable interrupted checkpoints for the generic recovery flow.
 *
 * Work-run checkpoints have their own owner/resident workflow, and a checkpoint
 * already used to create a continuation is historical evidence, not pending
 * recovery work. Keep this policy shared by the owner API and resident tool.
 */
export function listResidentInterruptedWorkCheckpoints(
  storage,
  residentId,
  lifecycle,
  { limit = 20, offset = 0 } = {},
) {
  if (typeof storage?.listWorkCheckpoints !== 'function') return [];

  const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 20;
  const boundedOffset = Number.isInteger(offset) ? Math.max(0, Math.min(offset, 1_000_000)) : 0;
  const end = boundedOffset + boundedLimit;
  const recoveredIds = new Set(
    Array.isArray(lifecycle?.recovered_checkpoint_ids)
      ? lifecycle.recovered_checkpoint_ids.filter(value => typeof value === 'string')
      : [],
  );
  const items = Array.isArray(lifecycle?.items) ? lifecycle.items : [];
  const workItemsById = new Map(items.map(item => [item.id, item]));
  const continuationCheckpointIds = new Set(items
    .map(item => item?.payload?.recovery_checkpoint_id)
    .filter(value => typeof value === 'string' && value));
  const continuationAttemptKeys = new Set(items
    .map(item => {
      const payload = item?.payload || {};
      return payload.recovery_from_work_item_id && payload.recovery_from_attempt_key
        ? JSON.stringify([payload.recovery_from_work_item_id, payload.recovery_from_attempt_key])
        : null;
    })
    .filter(Boolean));
  const continuationTurnKeys = new Set(items
    .map(item => {
      const payload = item?.payload || {};
      return payload.recovery_from_work_item_id && payload.recovery_from_turn_id
        ? JSON.stringify([payload.recovery_from_work_item_id, payload.recovery_from_turn_id])
        : null;
    })
    .filter(Boolean));
  const results = [];
  const seenAttemptKeys = new Set();
  const pageSize = 500;
  let rawOffset = 0;

  while (results.length < end) {
    const page = storage.listWorkCheckpoints(residentId, {
      status: 'interrupted',
      limit: pageSize,
      offset: rawOffset,
      exclude_recovered: true,
      exclude_work_runs: true,
    });
    if (!Array.isArray(page) || page.length === 0) break;

    for (const checkpoint of page) {
      if (!checkpoint || typeof checkpoint.id !== 'string' || !checkpoint.work_item_id) continue;
      if (checkpoint.recovery_continuation_id ||
          recoveredIds.has(checkpoint.id) ||
          continuationCheckpointIds.has(checkpoint.id)) continue;

      const sourceItem = workItemsById.get(checkpoint.work_item_id);
      if (!sourceItem) continue;
      const sourceTurn = resolveCheckpointSourceTurn(
        storage, residentId, checkpoint, sourceItem,
      );
      const sourceTurnTerminal = Boolean(sourceTurn &&
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(sourceTurn.status));
      // A restart may terminalize the exact linked turn before the claimed
      // work-stack lease is settled. Keep its interrupted checkpoint visible
      // for owner review; the assessment still marks the active claim unsafe.
      // Completed/superseded items and pruned items remain excluded.
      if (!['failed', 'cancelled', 'pending'].includes(sourceItem.status) &&
          !(sourceItem.status === 'claimed' && sourceTurnTerminal)) continue;

      const workRunId = checkpoint.work_run_id ||
        sourceItem.payload?.work_run_id ||
        (sourceItem.type === 'work_run' ? sourceItem.source_id : null);
      if (workRunId) continue;
      // A single work item may have several attempts after known-safe retries.
      // Only its currently retained attempt can be continued; older interrupted
      // snapshots are historical and must not re-enter the recovery queue.
      if (!isCheckpointCurrentWorkAttempt(checkpoint, sourceItem, sourceTurn)) continue;
      const currentAttemptKey = sourceItem.active_attempt_key ||
        sourceItem.last_attempt_key || null;
      const attemptKeyForCheckpoint = checkpoint.associated_attempt_key ||
        checkpoint.active_attempt_key || sourceTurn?.idempotency_key ||
        currentAttemptKey || null;
      if (checkpoint.work_item_id && attemptKeyForCheckpoint &&
          continuationAttemptKeys.has(JSON.stringify([checkpoint.work_item_id, attemptKeyForCheckpoint]))) continue;
      if (sourceTurn &&
          continuationTurnKeys.has(JSON.stringify([checkpoint.work_item_id, sourceTurn.id]))) continue;

      // House and the resident may each save a checkpoint for the same
      // work-item attempt. They are alternate snapshots of one interrupted
      // unit of work, not separate queue entries. listWorkCheckpoints is
      // newest-first, so preserve the freshest snapshot for this attempt.
      const attemptIdentity = attemptKeyForCheckpoint
        ? JSON.stringify([checkpoint.work_item_id, attemptKeyForCheckpoint])
        : sourceTurn
          ? JSON.stringify([checkpoint.work_item_id, sourceTurn.id])
          : null;
      if (attemptIdentity && seenAttemptKeys.has(attemptIdentity)) continue;
      if (attemptIdentity) seenAttemptKeys.add(attemptIdentity);

      results.push(checkpoint);
      if (results.length >= end) return results.slice(boundedOffset, end);
    }

    if (page.length < pageSize) break;
    rawOffset += page.length;
  }

  return results.slice(boundedOffset, end);
}

/**
 * Whether a checkpoint describes the latest still-recoverable attempt on its
 * source work item. The same check must guard direct resume requests as well
 * as list output so callers cannot bypass the queue's filtering.
 */
export function isCheckpointCurrentWorkAttempt(checkpoint, sourceItem, sourceTurn = null) {
  if (!checkpoint || !sourceItem) return false;
  if (sourceItem.status === 'pending' && sourceItem.available_at) return false;
  const currentAttemptKey = sourceItem.active_attempt_key ||
    sourceItem.last_attempt_key || null;
  const checkpointAttemptKey = checkpoint.associated_attempt_key ||
    checkpoint.active_attempt_key || sourceTurn?.idempotency_key || null;
  return !currentAttemptKey || !checkpointAttemptKey ||
    currentAttemptKey === checkpointAttemptKey;
}

/**
 * Resolve the turn that actually produced a lifecycle checkpoint.
 *
 * Prefer explicit turn provenance, then the exact work-attempt idempotency key.
 * Older checkpoints sometimes have only source_event_ids; use that fallback
 * only when it identifies one unambiguous turn for this resident/conversation.
 */
export function resolveCheckpointSourceTurn(storage, residentId, checkpoint, item = null) {
  if (!storage || typeof residentId !== 'string' || !checkpoint) return null;
  const belongsToCheckpoint = turn => Boolean(
    turn &&
    turn.resident_id === residentId &&
    (!checkpoint.conversation_id || turn.conversation_id === checkpoint.conversation_id),
  );
  const attemptKey = checkpoint.associated_attempt_key ||
    checkpoint.active_attempt_key || item?.active_attempt_key || item?.last_attempt_key || null;
  const explicitTurnIds = [
    checkpoint.source_turn_id,
    item?.result?.turn_id,
    item?.payload?.turn_id,
  ].filter((value, index, values) =>
    typeof value === 'string' && value.trim() && values.indexOf(value) === index);

  // A turn ID copied from a previous work-item result is not authoritative
  // when this checkpoint belongs to a different exact attempt. Resolve by the
  // attempt key first, and accept explicit/legacy turn IDs only when they
  // agree with that key (or no attempt key exists).
  for (const turnId of explicitTurnIds) {
    let turn;
    try {
      turn = storage.getConversationTurn?.(turnId) || null;
    } catch {
      // Storage lookup failure is unknown, never evidence that a turn is absent.
      return null;
    }
    if (belongsToCheckpoint(turn) &&
        (!attemptKey || turn.idempotency_key === attemptKey)) return turn;
  }

  if (typeof attemptKey === 'string' && attemptKey.trim() &&
      typeof storage.getConversationTurnByIdempotencyKey === 'function') {
    let turn;
    try {
      turn = storage.getConversationTurnByIdempotencyKey(residentId, attemptKey) || null;
    } catch {
      return null;
    }
    if (belongsToCheckpoint(turn) && turn.idempotency_key === attemptKey) return turn;
  }

  const sourceEventTurnIds = [...new Set(
    (Array.isArray(checkpoint.source_event_ids) ? checkpoint.source_event_ids : [])
      .filter(value => typeof value === 'string' && value.trim()),
  )];
  const sourceTurnCandidates = [];
  for (const turnId of sourceEventTurnIds) {
    let candidate;
    try {
      candidate = storage.getConversationTurn?.(turnId) || null;
    } catch {
      return null;
    }
    if (belongsToCheckpoint(candidate) &&
        (!attemptKey || candidate.idempotency_key === attemptKey)) {
      sourceTurnCandidates.push(candidate);
    }
  }
  return sourceTurnCandidates.length === 1 ? sourceTurnCandidates[0] : null;
}



/**
 * Whether a specific interrupted checkpoint is temporarily superseded by the
 * owner's in-flight message and its post-message autonomy continuation.
 *
 * The owner message captures the exact claimed work item and attempt it
 * arrived during. Only that checkpoint is deferred, and only while the
 * matching owner_message or owner_turn_completed continuation is pending.
 * Failed owner turns and failed continuations do not suppress recovery.
 */
export function isCheckpointAwaitingOwnerFollowThrough(storage, lifecycle, checkpoint) {
  if (!storage || !checkpoint || typeof checkpoint.work_item_id !== 'string') return false;
  const items = Array.isArray(lifecycle?.items) ? lifecycle.items : [];
  const sourceItem = items.find(item => item?.id === checkpoint.work_item_id) || null;

  return items.some(item => {
    if (!['pending', 'claimed'].includes(item?.status)) return false;
    const payload = item.payload || {};
    if (payload.interrupted_work_item_id !== checkpoint.work_item_id) return false;

    const expectedAttemptKey = payload.interrupted_work_attempt_key || null;
    if (expectedAttemptKey) {
      const checkpointAttemptKey = checkpoint.associated_attempt_key ||
        checkpoint.active_attempt_key || sourceItem?.active_attempt_key ||
        sourceItem?.last_attempt_key || null;
      if (!checkpointAttemptKey || checkpointAttemptKey !== expectedAttemptKey) return false;
    }

    const turnId = typeof payload.turn_id === 'string' && payload.turn_id
      ? payload.turn_id
      : item.type === 'owner_message' ? item.source_id : null;
    if (!turnId) return false;
    const turn = storage.getConversationTurn?.(turnId) || null;
    if (!turn) return false;

    if (item.type === 'owner_message') {
      // The durable owner turn may still be queued/running, or may have
      // completed just before startup reconciliation creates its continuation.
      return ['pending', 'queued', 'running', 'completed'].includes(turn.status);
    }

    return item.type === 'continuation' &&
      payload.reason === 'owner_turn_completed' &&
      turn.status === 'completed';
  });
}
