import { createHash, randomUUID } from 'node:crypto';
import { houseDebug } from '../diagnostics/debug-logger.js';
import { resolveCheckpointSourceTurn } from '../tool/interrupted-work-recovery.js';
import { MAX_RESIDENT_ACTIVE_TOOLS } from '../tool/native-tool-catalog.js';

/**
 * Durable resident work stack and lifecycle state.
 *
 * House owns this queue and its ordering. It is intentionally independent of
 * provider conversation history: owner messages, tool results, intentions and
 * wake signals survive process restarts without being injected into every prompt.
 */
const WORK_ITEM_POLICY = Object.freeze({
  owner_message: Object.freeze({ priority: 100, classification: 'external_request', wake: 'interrupt_rest' }),
  safety_event: Object.freeze({ priority: 95, classification: 'external_signal', wake: 'interrupt_rest' }),
  doctor_page: Object.freeze({ priority: 92, classification: 'external_signal', wake: 'interrupt_rest' }),
  doctor_consultation: Object.freeze({ priority: 92, classification: 'external_signal', wake: 'interrupt_rest' }),
  doctor_action: Object.freeze({ priority: 91, classification: 'external_signal', wake: 'interrupt_rest' }),
  steward_doctor_response: Object.freeze({ priority: 78, classification: 'evidence_review', wake: 'preserve_rest' }),
  steward_issue_review: Object.freeze({ priority: 88, classification: 'external_signal', wake: 'preserve_rest' }),
  steward_issue_decision: Object.freeze({ priority: 82, classification: 'evidence_review', wake: 'preserve_rest' }),
  steward_retrospective: Object.freeze({ priority: 76, classification: 'evidence_review', wake: 'preserve_rest' }),
  resident_delegation: Object.freeze({ priority: 72, classification: 'external_request', wake: 'preserve_rest' }),
  work_run: Object.freeze({ priority: 85, classification: 'owner_authorized_work', wake: 'interrupt_rest' }),
  tool_result: Object.freeze({ priority: 80, classification: 'evidence_only', wake: 'preserve_rest' }),
  memory_review: Object.freeze({ priority: 78, classification: 'evidence_review', wake: 'preserve_rest' }),
  resident_message: Object.freeze({ priority: 70, classification: 'external_request', wake: 'interrupt_rest' }),
  social_request: Object.freeze({ priority: 65, classification: 'external_request', wake: 'preserve_rest' }),
  room_conversation_invitation: Object.freeze({ priority: 65, classification: 'external_request', wake: 'preserve_rest' }),
  room_membership_invitation: Object.freeze({ priority: 65, classification: 'external_request', wake: 'preserve_rest' }),
  room_conversation_attention: Object.freeze({ priority: 55, classification: 'external_request', wake: 'preserve_rest' }),
  continuation: Object.freeze({ priority: 60, classification: 'continuation', wake: 'preserve_rest' }),
  intention: Object.freeze({ priority: 50, classification: 'resident_intention', wake: 'preserve_rest' }),
  desire: Object.freeze({ priority: 30, classification: 'desire_review', wake: 'preserve_rest' }),
  self_directed: Object.freeze({ priority: 10, classification: 'resident_initiated', wake: 'preserve_rest' }),
});
const PRIORITY = Object.freeze(Object.fromEntries(
  Object.entries(WORK_ITEM_POLICY).map(([type, policy]) => [type, policy.priority]),
));
const TERMINAL = new Set(['completed', 'cancelled', 'failed', 'superseded']);
const CLASSIFICATION = Object.freeze(Object.fromEntries(
  Object.entries(WORK_ITEM_POLICY).map(([type, policy]) => [type, policy.classification]),
));

export function getWorkItemPolicy(type) {
  return WORK_ITEM_POLICY[type] || null;
}

const MAX_ITEMS = 500;
const MAX_PAYLOAD_CHARS = 16000;

function notExecutedError(message) {
  const error = new Error(message);
  error.not_executed = true;
  return error;
}

function cleanText(value, max = MAX_PAYLOAD_CHARS) {
  return String(value ?? '').slice(0, max);
}

const DESIRE_STOP_WORDS = new Set([
  'a', 'about', 'after', 'again', 'also', 'an', 'and', 'are', 'as', 'at',
  'be', 'because', 'been', 'being', 'but', 'by', 'can', 'for', 'from', 'had',
  'has', 'have', 'how', 'i', 'in', 'into', 'is', 'it', 'its', 'may',
  'more', 'of', 'on', 'or', 'our', 'should', 'so', 'that', 'the', 'their',
  'then', 'there', 'these', 'this', 'those', 'to', 'too', 'we', 'what',
  'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would',
]);

function normalizedDesireText(value) {
  return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function desireTokens(value) {
  return new Set(normalizedDesireText(value).split(/\s+/)
    .filter(token => token.length > 1 && !DESIRE_STOP_WORDS.has(token)));
}

function sameUnderlyingDesire(left, right) {
  const normalizedLeft = normalizedDesireText(left);
  const normalizedRight = normalizedDesireText(right);
  if (normalizedLeft && normalizedLeft === normalizedRight) return true;
  const leftTokens = desireTokens(left);
  const rightTokens = desireTokens(right);
  if (leftTokens.size < 3 || rightTokens.size < 3) return false;
  let overlap = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) overlap += 1;
  const union = leftTokens.size + rightTokens.size - overlap;
  return overlap >= 3 && union > 0 && overlap / union >= 0.72;
}

function mergeIntentionEvidence(state, intention, sourceIds, now) {
  const related = Array.isArray(intention.related_experience_ids)
    ? intention.related_experience_ids.filter(value => typeof value === 'string')
    : [];
  const known = new Set(related);
  const newSourceIds = [...new Set(sourceIds.filter(value =>
    typeof value === 'string' && value.trim() && !known.has(value),
  ))];
  if (!newSourceIds.length) return { newSourceIds: [], reopened: false };

  intention.related_experience_ids = [...related, ...newSourceIds].slice(-100);
  intention.last_interest_reviewed_at = now.toISOString();

  const activeItems = state.items.filter(item =>
    item.type === 'intention' &&
    item.payload?.intention_id === intention.id &&
    ['pending', 'claimed'].includes(item.status),
  );
  for (const item of activeItems) {
    item.payload = {
      ...(item.payload || {}),
      source_ids: [...new Set([
        ...(Array.isArray(item.payload?.source_ids) ? item.payload.source_ids : []),
        ...newSourceIds,
      ])].slice(-20),
    };
    item.updated_at = now.toISOString();
  }

  const wasPaused = Boolean(intention.continuation_paused_at);
  if (!wasPaused) return { newSourceIds, reopened: false };

  // Fresh experience is a reason to reconsider a resident-owned interest.
  // It grants a new bounded opportunity, not an unlimited continuation.
  intention.stagnant_slices = 0;
  delete intention.continuation_paused_at;
  delete intention.continuation_pause_reason;
  intention.progress_evidence = [];

  if (activeItems.length === 0) {
    const digest = createHash('sha256')
      .update(`${intention.id}\0${[...newSourceIds].sort().join('\0')}`)
      .digest('hex').slice(0, 24);
    const workItemId = `intention-evidence:${intention.id}:${digest}`;
    if (!state.items.some(item => item.id === workItemId)) {
      state.items.push(normalizeItem({
        id: workItemId,
        type: 'intention',
        source_id: workItemId,
        payload: {
          intention_id: intention.id,
          title: intention.title,
          description: intention.description,
          next_action: intention.next_action,
          source_ids: newSourceIds.slice(-20),
          ...(intention.source_context || {}),
        },
      }, now));
    }
  }

  // Queue evidence during pauses/rest, but never revoke a human choice,
  // session cooldown, active action, or House safety hold.
  const canWake = !isResidentPaused(state) &&
    !state.rest_until &&
    state.rest_kind !== 'resident_choice' &&
    state.reason !== 'resident_rest' &&
    !state.current_action &&
    !activeItems.some(item => item.status === 'claimed');
  if (canWake) {
    if (state.mode === 'asleep' || state.phase === 'asleep') {
      state.mode = 'awake';
      state.phase = 'considering';
    }
    state.reason = 'new_intention_evidence';
  }

  return { newSourceIds, reopened: true };
}

function normalizeItem(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw notExecutedError('A work item must be an object');
  }
  const type = String(input.type || '');
  if (!Object.hasOwn(PRIORITY, type)) throw notExecutedError(`Unsupported work item type: ${type}`);
  const id = typeof input.id === 'string' && input.id.trim()
    ? input.id.trim()
    : `work:${randomUUID()}`;
  if (id.length > 200) throw notExecutedError('Work item ID must not exceed 200 characters');
  if (input.source_id !== undefined && input.source_id !== null &&
      (typeof input.source_id !== 'string' || input.source_id.length > 200)) {
    throw notExecutedError('Work item source ID must be a string no longer than 200 characters');
  }
  const payload = input.payload === undefined ? null : JSON.parse(JSON.stringify(input.payload));
  if (JSON.stringify(payload).length > MAX_PAYLOAD_CHARS) {
    throw notExecutedError(`Work item payload exceeds the ${MAX_PAYLOAD_CHARS}-character limit`);
  }
  return {
    id,
    type,
    classification: CLASSIFICATION[type] || 'unclassified',
    wake_policy: getWorkItemPolicy(type)?.wake || 'preserve_rest',
    priority: Number.isFinite(input.priority)
      ? Math.max(0, Math.min(100, Math.trunc(input.priority)))
      : PRIORITY[type],
    status: 'pending',
    payload,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    attempts: 0,
    active_attempt_key: null,
    last_attempt_key: null,
    available_at: typeof input.available_at === 'string' &&
      Number.isFinite(Date.parse(input.available_at)) ? input.available_at : null,
    lease_id: null,
    lease_expires_at: null,
    source_id: input.source_id || null,
  };
}

/**
 * Storage contract: getResidentAutonomySettings(id) and
 * updateResidentAutonomySettings(id, settings). The settings record is already
 * durable and resident-scoped, so this adds no schema migration.
 */
export const SYSTEM_PAUSE_REASONS = new Set([
  'provider_outcome_uncertain',
  'capability_outcome_uncertain',
]);

export function isResidentPaused(lifecycle) {
  return lifecycle?.owner_paused === true || lifecycle?.system_paused === true;
}

export class ResidentWorkStack {
  constructor({ storage, now = () => new Date(), leaseMs = 120000, onChange = null } = {}) {
    if (!storage?.getResidentAutonomySettings || !storage?.updateResidentAutonomySettings) {
      throw new TypeError('ResidentWorkStack requires House autonomy settings storage');
    }
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000) {
      throw new TypeError('leaseMs must be at least 1000ms');
    }
    this.storage = storage;
    this.now = now;
    this.leaseMs = leaseMs;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    this.systemPauseHandler = null;
    this.tails = new Map();
  }

  #serialize(residentId, operation) {
    const previous = this.tails.get(residentId) || Promise.resolve();
    const current = previous.then(operation, operation);
    const tracked = current.catch(() => {});
    this.tails.set(residentId, tracked);
    return current.finally(() => {
      if (this.tails.get(residentId) === tracked) this.tails.delete(residentId);
    });
  }

  #read(residentId) {
    const settings = this.storage.getResidentAutonomySettings(residentId) || {};
    // Work on an isolated snapshot. Storage adapters may return live object
    // references; mutating nested arrays before #write validates capacity would
    // otherwise leak rejected enqueue operations into durable state.
    const stored = settings.lifecycle && typeof settings.lifecycle === 'object'
      ? JSON.parse(JSON.stringify(settings.lifecycle)) : {};
    // Older builds stored House safety holds in owner_paused. Migrate that
    // attribution on read without changing the underlying pause gate.
    const legacySystemPause = stored.owner_paused === true && SYSTEM_PAUSE_REASONS.has(stored.owner_pause_reason);
    const inferredSystemPause = SYSTEM_PAUSE_REASONS.has(stored.reason);
    const systemPauseAt = typeof stored.system_paused_at === 'string' ? stored.system_paused_at
      : legacySystemPause ? (stored.owner_paused_at || stored.changed_at || null)
        : inferredSystemPause ? (stored.changed_at || null) : null;
    const systemPauseReason = typeof stored.system_pause_reason === 'string' ? stored.system_pause_reason
      : legacySystemPause ? stored.owner_pause_reason : inferredSystemPause ? stored.reason : null;
    const systemPauseId = typeof stored.last_system_pause_id === 'string' ? stored.last_system_pause_id
      : (legacySystemPause || inferredSystemPause) ? `system-pause:${residentId}:legacy:${systemPauseAt || 'unknown'}` : null;
    return {
      settings,
      state: {
        ...stored,
        mode: stored.mode === 'asleep' ? 'asleep' : 'awake',
        phase: ['asleep', 'considering', 'acting', 'reviewing', 'saving_memory', 'dreaming'].includes(stored.phase)
          ? stored.phase : (stored.mode === 'asleep' ? 'asleep' : 'considering'),
        current_action: stored.current_action && typeof stored.current_action === 'object'
          ? stored.current_action : null,
        current_intention_id: typeof stored.current_intention_id === 'string' ? stored.current_intention_id : null,
        reason: cleanText(stored.reason || 'initial', 500),
        session_slices: Number.isInteger(stored.session_slices) ? Math.max(0, stored.session_slices) : 0,
        last_session_slices: Number.isInteger(stored.last_session_slices) ? Math.max(0, stored.last_session_slices) : 0,
        session_started_at: typeof stored.session_started_at === 'string' ? stored.session_started_at : null,
        last_session_started_at: typeof stored.last_session_started_at === 'string' ? stored.last_session_started_at : null,
        last_session_ended_at: typeof stored.last_session_ended_at === 'string' ? stored.last_session_ended_at : null,
        session_id: typeof stored.session_id === 'string' ? stored.session_id : null,
        last_session_id: typeof stored.last_session_id === 'string' ? stored.last_session_id : null,
        rest_until: typeof stored.rest_until === 'string' ? stored.rest_until : null,
        rest_kind: typeof stored.rest_kind === 'string' ? stored.rest_kind : null,
        rest_source_turn_id: typeof stored.rest_source_turn_id === 'string' ? stored.rest_source_turn_id : null,
        owner_paused: stored.owner_paused === true && !legacySystemPause,
        owner_pause_reason: !legacySystemPause && typeof stored.owner_pause_reason === 'string' ? stored.owner_pause_reason : null,
        owner_paused_at: !legacySystemPause && typeof stored.owner_paused_at === 'string' ? stored.owner_paused_at : null,
        system_paused: stored.system_paused === true || legacySystemPause || inferredSystemPause,
        system_pause_reason: systemPauseReason,
        system_paused_at: systemPauseAt,
        last_system_pause_id: systemPauseId,
        last_system_pause_at: typeof stored.last_system_pause_at === 'string' ? stored.last_system_pause_at : systemPauseAt,
        last_system_pause_reason: typeof stored.last_system_pause_reason === 'string' ? stored.last_system_pause_reason : systemPauseReason,
        owner_approved_work_item_id: typeof stored.owner_approved_work_item_id === 'string' ? stored.owner_approved_work_item_id : null,
        recovered_checkpoint_ids: Array.isArray(stored.recovered_checkpoint_ids) ? stored.recovered_checkpoint_ids.filter(value => typeof value === 'string').slice(-1000) : [],
        desires: Array.isArray(stored.desires) ? stored.desires : [],
        intentions: Array.isArray(stored.intentions) ? stored.intentions : [],
        tool_bench: {
          tools: Array.isArray(stored.tool_bench?.tools)
            ? [...new Set(stored.tool_bench.tools.filter(name =>
              typeof name === 'string' && /^house_[a-z0-9_]{1,120}$/.test(name),
            ))].slice(0, 100)
            : [],
        },
        // Derive classification for legacy lifecycle items written before
        // this field existed; the work type remains the authoritative source.
        items: Array.isArray(stored.items) ? stored.items.map(item => ({
          ...item,
          classification: CLASSIFICATION[item.type] || 'unclassified',
          wake_policy: getWorkItemPolicy(item.type)?.wake || 'preserve_rest',
        })) : [],
      },
    };
  }

  #write(residentId, settings, state) {
    // Provider cancellation uncertainty is a hard lifecycle barrier, not an
    // ordinary rest state. Preserve it across every work-stack mutation so a
    // queue insertion, resident tool update, or administrative write cannot
    // accidentally wake the resident before a dedicated reconciliation flow
    // has established that the prior provider generation is safe.
    const previousLifecycle = settings.lifecycle && typeof settings.lifecycle === 'object'
      ? settings.lifecycle : null;
    const uncertaintyReasons=['provider_outcome_uncertain','capability_outcome_uncertain'];
    const previousHold=uncertaintyReasons.includes(previousLifecycle?.reason);
    const requestedHold=uncertaintyReasons.includes(state.reason);
    const reviewedHoldReasons = new Set([
      'owner_reconciled_interrupted_work',
      'owner_reconciled_work_run_recovery',
    ]);
    if((previousHold||requestedHold)&&!reviewedHoldReasons.has(state.reason)){
      state.mode='asleep';state.phase='asleep';state.current_action=null;state.current_intention_id=null;
      state.reason=requestedHold?state.reason:previousLifecycle.reason;
      state.rest_until=null;state.rest_kind=null;state.rest_source_turn_id=null;
      state.session_slices=0;state.session_started_at=null;state.session_id=null;
    }

    const items = Array.isArray(state.items) ? state.items : [];
    const nonTerminalItems = items.filter(item => !TERMINAL.has(item.status));
    if (nonTerminalItems.length > MAX_ITEMS) {
      throw new Error(`Resident work stack is full (${MAX_ITEMS} non-terminal items); House will not discard pending or claimed work`);
    }
    const terminalItems = items.filter(item => TERMINAL.has(item.status));
    const terminalCapacity = MAX_ITEMS - nonTerminalItems.length;
    const retainedTerminal = terminalCapacity > 0 ? terminalItems.slice(-terminalCapacity) : [];
    const retainedTerminalIds = new Set(retainedTerminal.map(item => item.id));
    const boundedItems = items.filter(item =>
      !TERMINAL.has(item.status) || retainedTerminalIds.has(item.id)
    );
    // The one-shot owner authorization is valid only while its exact recovery
    // continuation remains durably pending or claimed. Never let a stale
    // authorization keep the scheduler bypass open after cancellation,
    // settlement, pruning, or another lifecycle mutation.
    if (state.owner_approved_work_item_id &&
        !boundedItems.some(item =>
          item.id === state.owner_approved_work_item_id &&
          item.type === 'continuation' &&
          typeof item.payload?.recovery_checkpoint_id === 'string' &&
          ['pending', 'claimed'].includes(item.status))) {
      state.owner_approved_work_item_id = null;
    }
    const next = {
      ...settings,
      lifecycle: {
        version: 1,
        mode: state.mode === 'asleep' ? 'asleep' : 'awake',
        phase: ['asleep', 'considering', 'acting', 'reviewing', 'saving_memory', 'dreaming'].includes(state.phase)
          ? state.phase : (state.mode === 'asleep' ? 'asleep' : 'considering'),
        current_action: state.current_action && typeof state.current_action === 'object'
          ? JSON.parse(JSON.stringify(state.current_action)) : null,
        current_intention_id: typeof state.current_intention_id === 'string' ? state.current_intention_id : null,
        reason: cleanText(state.reason, 500),
        session_slices: Number.isInteger(state.session_slices) ? Math.max(0, state.session_slices) : 0,
        last_session_slices: Number.isInteger(state.last_session_slices) ? Math.max(0, state.last_session_slices) : 0,
        session_started_at: typeof state.session_started_at === 'string' ? state.session_started_at : null,
        last_session_started_at: typeof state.last_session_started_at === 'string' ? state.last_session_started_at : null,
        last_session_ended_at: typeof state.last_session_ended_at === 'string' ? state.last_session_ended_at : null,
        session_id: typeof state.session_id === 'string' ? state.session_id : null,
        last_session_id: typeof state.last_session_id === 'string' ? state.last_session_id : null,
        rest_until: typeof state.rest_until === 'string' ? state.rest_until : null,
        rest_kind: typeof state.rest_kind === 'string' ? state.rest_kind : null,
        rest_source_turn_id: typeof state.rest_source_turn_id === 'string' ? state.rest_source_turn_id : null,
        owner_paused: state.owner_paused === true,
        owner_pause_reason: typeof state.owner_pause_reason === 'string' ? state.owner_pause_reason : null,
        owner_paused_at: typeof state.owner_paused_at === 'string' ? state.owner_paused_at : null,
        system_paused: state.system_paused === true,
        system_pause_reason: typeof state.system_pause_reason === 'string' ? state.system_pause_reason : null,
        system_paused_at: typeof state.system_paused_at === 'string' ? state.system_paused_at : null,
        last_system_pause_id: typeof state.last_system_pause_id === 'string' ? state.last_system_pause_id : null,
        last_system_pause_at: typeof state.last_system_pause_at === 'string' ? state.last_system_pause_at : null,
        last_system_pause_reason: typeof state.last_system_pause_reason === 'string' ? state.last_system_pause_reason : null,
        owner_approved_work_item_id: typeof state.owner_approved_work_item_id === 'string' ? state.owner_approved_work_item_id : null,
        recovered_checkpoint_ids: Array.isArray(state.recovered_checkpoint_ids) ? state.recovered_checkpoint_ids.filter(value => typeof value === 'string').slice(-1000) : [],
        changed_at: this.now().toISOString(),
        desires: Array.isArray(state.desires) ? state.desires.slice(-100) : [],
        intentions: Array.isArray(state.intentions) ? state.intentions.slice(-100) : [],
        tool_bench: {
          tools: Array.isArray(state.tool_bench?.tools)
            ? [...new Set(state.tool_bench.tools.filter(name =>
              typeof name === 'string' && /^house_[a-z0-9_]{1,120}$/.test(name),
            ))].slice(0, 100)
            : [],
        },
        items: boundedItems,
      },
    };
    this.storage.updateResidentAutonomySettings(residentId, next);
    // Lifecycle notifications are an observation channel, never part of the
    // durable write's success condition. A disconnected UI cannot roll back
    // resident state or fail a work-stack operation.
    if (this.onChange) {
      try { this.onChange(residentId, JSON.parse(JSON.stringify(next.lifecycle))); }
      catch { /* observers must not affect durable lifecycle writes */ }
    }
    return next.lifecycle;
  }

  #syncWorkCheckpoint(residentId, item, state, status = 'active', knownExisting = undefined) {
    const intention = item.type === 'intention'
      ? state.intentions.find(entry => entry.id === item.payload?.intention_id) : null;
    if (intention?.status === 'completed') status = 'completed';
    else if (intention?.status === 'abandoned') status = 'abandoned';
    const attemptKey = item.active_attempt_key || item.last_attempt_key;
    if (typeof this.storage.getWorkCheckpointByAttempt !== 'function' ||
        typeof this.storage.createWorkCheckpoint !== 'function' ||
        typeof this.storage.updateWorkCheckpoint !== 'function' ||
        !attemptKey) return null;

    const existing = knownExisting === undefined
      ? this.storage.getWorkCheckpointByAttempt(residentId, item.id, attemptKey)
      : knownExisting;
    // Keep previously attached provenance (especially the exact House turn
    // ID) while merging stable work-item sources. Reconciliation is monotonic.
    const sourceEventIds = [...new Set([
      ...(Array.isArray(existing?.source_event_ids) ? existing.source_event_ids : []),
      item.source_id,
      ...(Array.isArray(item.payload?.source_ids) ? item.payload.source_ids : []),
      item.payload?.turn_id,
      item.result?.turn_id,
      item.payload?.recovery_checkpoint_id,
      item.payload?.recovery_from_turn_id,
      item.payload?.message_id,
      item.payload?.assistant_message_id,
      item.payload?.work_run_id,
      intention?.source_desire_id,
    ].filter(value => typeof value === 'string' && value.trim()))].slice(-20);
    const intent = cleanText(
      item.payload?.title || item.payload?.content || item.payload?.reason ||
      item.payload?.next_action || `Continue ${item.type.replaceAll('_', ' ')} work`,
      2000,
    );
    const nextAction = status === 'completed' || status === 'abandoned'
      ? null
      : cleanText(item.result?.next_action || item.payload?.next_action || intent, 2000);
    const completedSteps = [...new Set([
      ...(Array.isArray(existing?.completed_steps) ? existing.completed_steps : []),
      ...(Array.isArray(item.result?.completed_steps) ? item.result.completed_steps : []),
    ].filter(value => typeof value === 'string' && value.trim()).map(value => value.trim().slice(0, 500)))].slice(-100);
    const completionNote = `House recorded work item ${item.id} as completed.`;
    if (status === 'completed' && !completedSteps.includes(completionNote)) {
      completedSteps.push(completionNote);
    }
    // At claim time, item.result still describes the previous attempt.
    // Do not copy its turn ID onto a newly claimed attempt. The current turn
    // is attached when settlement records the current result.
    const sourceTurnId = item.status === 'claimed'
      ? existing?.source_turn_id || null
      : item.result?.turn_id || item.payload?.turn_id || existing?.source_turn_id || null;
    const provenance = {
      intent,
      session_id: state.session_id || state.last_session_id || null,
      attempt_number: item.attempts,
      checkpoint_version: 1,
      source_event_ids: sourceEventIds,
      source_turn_id: sourceTurnId,
      work_run_id: typeof item.payload?.work_run_id === 'string' ? item.payload.work_run_id : null,
      completed_steps: completedSteps,
      status,
      next_action: nextAction,
    };
    if (existing) {
      const unchanged = existing.intent === provenance.intent &&
        existing.status === provenance.status &&
        existing.session_id === provenance.session_id &&
        existing.attempt_number === provenance.attempt_number &&
        existing.next_action === provenance.next_action &&
        existing.source_turn_id === provenance.source_turn_id &&
        JSON.stringify(existing.source_event_ids || []) === JSON.stringify(provenance.source_event_ids) &&
        JSON.stringify(existing.completed_steps || []) === JSON.stringify(provenance.completed_steps);
      return unchanged ? existing : this.storage.updateWorkCheckpoint(existing.id, provenance);
    }
    const ownedReference = (field, getter) => {
      const id = item.payload?.[field];
      if (typeof id !== 'string' || typeof this.storage[getter] !== 'function') return null;
      return this.storage[getter](id)?.resident_id === residentId ? id : null;
    };
    return this.storage.createWorkCheckpoint({
      resident_id: residentId,
      intent,
      goal_id: ownedReference('goal_id', 'getGoal'),
      task_id: ownedReference('task_id', 'getTask'),
      conversation_id: ownedReference('conversation_id', 'getConversation'),
      work_item_id: item.id,
      work_run_id: typeof item.payload?.work_run_id === 'string' ? item.payload.work_run_id : null,
      active_attempt_key: attemptKey,
      associated_attempt_key: attemptKey,
      origin: 'house_work_stack',
      created_by: 'house',
      source_turn_id: item.result?.turn_id || item.payload?.turn_id || null,
      ...provenance,
    });
  }

  #markRecoveryCheckpoint(residentId, checkpointId, continuationWorkItemId) {
    if (typeof this.storage.markWorkCheckpointRecovered === 'function') {
      return this.storage.markWorkCheckpointRecovered(
        residentId, checkpointId, continuationWorkItemId,
      );
    }
    const checkpoint = this.storage.getWorkCheckpoint?.(checkpointId);
    if (!checkpoint || checkpoint.resident_id !== residentId) return null;
    if (checkpoint.recovery_continuation_id &&
        checkpoint.recovery_continuation_id !== continuationWorkItemId) {
      throw new Error('Checkpoint is already linked to another recovery continuation');
    }
    if (!checkpoint.recovery_continuation_id && checkpoint.status !== 'interrupted') return null;
    const attemptKey = checkpoint.associated_attempt_key || checkpoint.active_attempt_key || null;
    const sourceTurnId = checkpoint.source_turn_id || null;
    const hasExactProvenance = attemptKey || sourceTurnId;
    const related = checkpoint.work_item_id && hasExactProvenance &&
      typeof this.storage.listWorkCheckpoints === 'function'
      ? this.storage.listWorkCheckpoints(residentId, { limit: 1000 })
        .filter(candidate => ['active', 'interrupted'].includes(candidate.status) &&
          candidate.work_item_id === checkpoint.work_item_id &&
          ((attemptKey && (candidate.active_attempt_key === attemptKey ||
            candidate.associated_attempt_key === attemptKey)) ||
            (sourceTurnId && (
              candidate.source_turn_id === sourceTurnId ||
              candidate.source_event_ids?.includes(sourceTurnId)
            ))))
      : [checkpoint];
    let updated = null;
    for (const candidate of related) {
      if (candidate.recovery_continuation_id &&
          candidate.recovery_continuation_id !== continuationWorkItemId) continue;
      const result = this.storage.updateWorkCheckpoint?.(candidate.id, {
        status: 'interrupted',
        recovery_continuation_id: continuationWorkItemId,
        recovered_at: candidate.recovered_at || this.now().toISOString(),
      }) || null;
      if (candidate.id === checkpointId) updated = result;
    }
    return updated;
  }

  enqueue(residentId, input) {
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const item = normalizeItem(input, this.now());
      const wasAsleep = state.mode === 'asleep';
      const residentPaused = isResidentPaused(state);
      const restSourceTurnId = state.rest_source_turn_id;
      const restEcho = wasAsleep && state.rest_kind === 'resident_choice' && restSourceTurnId && (
        item.payload?.turn_id === restSourceTurnId ||
        item.payload?.source_turn_id === restSourceTurnId ||
        item.source_id === restSourceTurnId ||
        item.source_id === `owner-turn:${restSourceTurnId}`
      );
      if (item.type === 'steward_issue_review' && item.source_id) {
        const activeReview = state.items.find(existing =>
          existing.type === 'steward_issue_review' &&
          existing.source_id === item.source_id &&
          !TERMINAL.has(existing.status)
        );
        if (activeReview) {
          const previousPayload = activeReview.payload && typeof activeReview.payload === 'object'
            ? activeReview.payload : {};
          const incomingPayload = item.payload && typeof item.payload === 'object'
            ? item.payload : {};
          const previousCursor = Number.isSafeInteger(previousPayload.through_cursor)
            ? previousPayload.through_cursor : 0;
          const incomingCursor = Number.isSafeInteger(incomingPayload.through_cursor)
            ? incomingPayload.through_cursor : 0;
          const refs = new Map();
          for (const ref of [
            ...(Array.isArray(previousPayload.issue_refs) ? previousPayload.issue_refs : []),
            ...(Array.isArray(incomingPayload.issue_refs) ? incomingPayload.issue_refs : []),
          ]) {
            if (!ref || typeof ref.issue_id !== 'string' || !ref.issue_id) continue;
            const existing = refs.get(ref.issue_id);
            if (!existing || (Number(ref.event_cursor) || 0) >= (Number(existing.event_cursor) || 0)) {
              refs.set(ref.issue_id, ref);
            }
          }
          activeReview.payload = {
            ...previousPayload,
            ...incomingPayload,
            through_cursor: Math.max(previousCursor, incomingCursor),
            through_event_id: incomingCursor >= previousCursor
              ? incomingPayload.through_event_id || previousPayload.through_event_id || null
              : previousPayload.through_event_id || null,
            issue_refs: [...refs.values()].sort((a, b) =>
              (Number(a.event_cursor) || 0) - (Number(b.event_cursor) || 0)
            ).slice(-50),
          };
          activeReview.updated_at = this.now().toISOString();
          this.#write(residentId, settings, state);
          return { item: activeReview, duplicate: true, coalesced: true, state };
        }
      }
      const duplicate = state.items.find(existing =>
        existing.id === item.id ||
        (item.type !== 'work_run' && existing.type !== 'work_run' &&
          item.source_id && !TERMINAL.has(existing.status) &&
          (existing.source_id === item.source_id || existing.payload?.source_ids?.includes(item.source_id))),
      );
      if (duplicate) return { item: duplicate, duplicate: true, state };
      const policy = getWorkItemPolicy(item.type);
      const mayInterruptRest = policy?.wake === 'interrupt_rest';
      const providerOutcomeUncertain = ['provider_outcome_uncertain','capability_outcome_uncertain'].includes(state.reason);
      const shouldWake = !providerOutcomeUncertain && (!wasAsleep || mayInterruptRest);

      if (item.type === 'continuation') {
        const queuedContinuation = state.items.find(existing =>
          existing.type === 'continuation' && existing.status === 'pending',
        );
        if (queuedContinuation) {
          const previousPayload = queuedContinuation.payload && typeof queuedContinuation.payload === 'object'
            ? queuedContinuation.payload : {};
          const incomingPayload = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const sourceIds = [...new Set([
            queuedContinuation.source_id,
            ...(Array.isArray(previousPayload.source_ids) ? previousPayload.source_ids : []),
            item.source_id,
            ...(Array.isArray(incomingPayload.source_ids) ? incomingPayload.source_ids : []),
          ].filter(value => typeof value === 'string' && value.trim()))].slice(-20);
          queuedContinuation.payload = {
            ...previousPayload,
            ...incomingPayload,
            source_ids: sourceIds,
          };
          // Keep the original source_id stable for idempotency; the complete
          // merged provenance lives in payload.source_ids.
          queuedContinuation.source_id = queuedContinuation.source_id || item.source_id;
          queuedContinuation.updated_at = this.now().toISOString();
          if (wasAsleep && shouldWake && !restEcho) {
            state.session_slices = 0;
            state.session_started_at = null;
            state.session_id = null;
          }
          if (!restEcho && !residentPaused && shouldWake) {
            state.rest_until = null;
            state.rest_kind = null;
            state.rest_source_turn_id = null;
            state.mode = 'awake';
            state.phase = 'considering';
            state.current_action = null;
            state.reason = 'continuation_coalesced';
          }
          this.#write(residentId, settings, state);
          return { item: queuedContinuation, duplicate: true, coalesced: true, state };
        }
      }
      state.items.push(item);
      const hasActiveClaim = !wasAsleep && state.items.some(existing => existing.status === 'claimed');
      if (!residentPaused && ((wasAsleep && shouldWake && !restEcho) || (mayInterruptRest && !hasActiveClaim && !restEcho))) {
        state.session_slices = 0;
        state.session_started_at = null;
        state.session_id = null;
      }
      if (residentPaused) {
        // Owner and House safety pauses are admission gates, not resident rest.
        // Preserve the lifecycle reason and all queued work until resume is safe.
      } else if (restEcho) {
        // A continuation generated by the same owner turn that requested rest
        // is not a new wake signal. Keep it queued without undoing that choice.
        state.mode = 'asleep';
        state.phase = 'asleep';
        state.current_action = null;
        state.reason = 'resident_rest';
      } else if (shouldWake) {
        state.rest_until = null;
        state.rest_kind = null;
        state.rest_source_turn_id = null;
        state.mode = 'awake';
        state.phase = hasActiveClaim ? 'acting' : 'considering';
        if (!hasActiveClaim) state.current_action = null;
        if (!hasActiveClaim) state.reason = item.type === 'owner_message' ? 'owner_message' : 'work_enqueued';
      }
      this.#write(residentId, settings, state);
      houseDebug.log('work_stack', 'item_enqueued', { resident_id: residentId, work_item_id: item.id, type: item.type, priority: item.priority });
      return { item, duplicate: false, state };
    });
  }

  enqueueRecovery(residentId, { checkpointId, originalWorkItemId, item: input } = {}) {
    if (typeof checkpointId !== 'string' || !checkpointId.trim()) {
      throw new TypeError('A checkpoint ID is required for owner recovery');
    }
    if (typeof originalWorkItemId !== 'string' || !originalWorkItemId.trim()) {
      throw new TypeError('The originating work item ID is required for owner recovery');
    }
    if (input?.type !== 'continuation' || input?.payload?.recovery_checkpoint_id !== checkpointId) {
      throw new TypeError('Owner recovery must enqueue a continuation explicitly linked to its checkpoint');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (['provider_outcome_uncertain','capability_outcome_uncertain'].includes(state.reason)) {
        return { success: false, code: state.reason === 'capability_outcome_uncertain' ? 'CAPABILITY_OUTCOME_UNCERTAIN' : 'PROVIDER_OUTCOME_UNCERTAIN', state };
      }
      if (state.owner_paused !== true || state.system_paused === true) {
        return { success: false, code: state.system_paused ? 'SYSTEM_PAUSED' : 'OWNER_PAUSE_REQUIRED' };
      }
      if (state.owner_approved_work_item_id) {
        return { success: false, code: 'RECOVERY_SINGLE_STEP_BUSY', state };
      }
      const sourceCheckpoint = this.storage.getWorkCheckpoint?.(checkpointId) || null;
      const existingContinuation = state.items.find(entry =>
        entry.payload?.recovery_checkpoint_id === checkpointId) ||
        (sourceCheckpoint?.recovery_continuation_id
          ? state.items.find(entry => entry.id === sourceCheckpoint.recovery_continuation_id)
          : null) || null;
      if (state.recovered_checkpoint_ids.includes(checkpointId) ||
          sourceCheckpoint?.recovery_continuation_id || existingContinuation) {
        const continuationId = existingContinuation?.id || sourceCheckpoint?.recovery_continuation_id;
        if (continuationId) {
          try { this.#markRecoveryCheckpoint(residentId, checkpointId, continuationId); }
          catch (error) {
            houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
              resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
            });
          }
        }
        if (existingContinuation?.status === 'pending' &&
            existingContinuation.type === 'continuation' &&
            existingContinuation.payload?.recovery_checkpoint_id === checkpointId) {
          state.owner_approved_work_item_id = existingContinuation.id;
          this.#write(residentId, settings, state);
        }
        return {
          success: true, duplicate: true, item: existingContinuation,
          run_once_authorized: state.owner_approved_work_item_id === existingContinuation?.id,
          state,
        };
      }
      const original = state.items.find(entry => entry.id === originalWorkItemId);
      if (!original) return { success: false, code: 'WORK_ITEM_NOT_FOUND' };
      if (original.status === 'claimed') return { success: false, code: 'WORK_ITEM_STILL_CLAIMED' };
      if (!['pending', 'failed', 'cancelled'].includes(original.status)) {
        return { success: false, code: 'WORK_ITEM_NOT_RECOVERABLE' };
      }
      const next = normalizeItem(input, this.now());
      const existingById = state.items.find(entry => entry.id === next.id) || null;
      if (existingById) {
        if (existingById.payload?.recovery_checkpoint_id !== checkpointId) {
          return { success: false, code: 'RECOVERY_WORK_ITEM_ID_COLLISION', state };
        }
        state.recovered_checkpoint_ids.push(checkpointId);
        state.recovered_checkpoint_ids = [...new Set(state.recovered_checkpoint_ids)].slice(-1000);
        if (existingById.status === 'pending' && existingById.type === 'continuation' &&
            existingById.payload?.recovery_checkpoint_id === checkpointId) {
          state.owner_approved_work_item_id = existingById.id;
        }
        this.#write(residentId, settings, state);
        try { this.#markRecoveryCheckpoint(residentId, checkpointId, existingById.id); }
        catch (error) {
          houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
            resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
          });
        }
        return { success: true, duplicate: true, item: existingById,
          run_once_authorized: state.owner_approved_work_item_id === existingById.id, state };
      }
      if (original.status === 'pending') {
        original.status = 'cancelled';
        original.available_at = null;
        original.lease_id = null;
        original.lease_expires_at = null;
        original.result = {
          reason: 'owner_approved_checkpoint_continuation',
          checkpoint_id: checkpointId,
        };
        original.updated_at = this.now().toISOString();
      }
      // Recovery continuations are deliberately not coalesced with unrelated
      // pending continuations: their checkpoint and owner evidence must remain
      // an individually auditable work item.
      state.items.push(next);
      state.owner_approved_work_item_id = next.id;
      state.recovered_checkpoint_ids.push(checkpointId);
      state.recovered_checkpoint_ids = [...new Set(state.recovered_checkpoint_ids)].slice(-1000);
      this.#write(residentId, settings, state);
      try { this.#markRecoveryCheckpoint(residentId, checkpointId, next.id); }
      catch (error) {
        houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
          resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
        });
      }
      if (original.status === 'cancelled' && (original.active_attempt_key || original.last_attempt_key)) {
        try { this.#syncWorkCheckpoint(residentId, original, state, 'interrupted'); }
        catch (error) {
          houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
            resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
          });
        }
      }
      houseDebug.log('work_stack', 'checkpoint_recovery_enqueued', {
        resident_id: residentId, checkpoint_id: checkpointId,
        original_work_item_id: originalWorkItemId, new_work_item_id: next.id,
      });
      return { success: true, duplicate: false, item: JSON.parse(JSON.stringify(next)),
        run_once_authorized: state.owner_approved_work_item_id === next.id, state };
    });
  }

  enqueueResidentRecovery(residentId, { checkpointId, originalWorkItemId, item: input } = {}) {
    if (typeof checkpointId !== 'string' || !checkpointId.trim()) {
      throw notExecutedError('A checkpoint ID is required for resident recovery');
    }
    if (typeof originalWorkItemId !== 'string' || !originalWorkItemId.trim()) {
      throw notExecutedError('The originating work item ID is required for resident recovery');
    }
    if (input?.type !== 'continuation' || input?.payload?.recovery_checkpoint_id !== checkpointId ||
        input?.payload?.recovery_actor !== 'resident') {
      throw notExecutedError('Resident recovery must enqueue a continuation explicitly linked to its checkpoint');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (['provider_outcome_uncertain', 'capability_outcome_uncertain'].includes(state.reason)) {
        return { success: false, code: state.reason === 'capability_outcome_uncertain'
          ? 'CAPABILITY_OUTCOME_UNCERTAIN' : 'PROVIDER_OUTCOME_UNCERTAIN', state };
      }
      if (isResidentPaused(state)) return { success: false, code: 'OWNER_PAUSED', state };
      const checkpoint = this.storage.getWorkCheckpoint?.(checkpointId);
      const existingContinuation = state.items.find(entry =>
        entry.payload?.recovery_checkpoint_id === checkpointId) ||
        (checkpoint?.recovery_continuation_id
          ? state.items.find(entry => entry.id === checkpoint.recovery_continuation_id)
          : null) || null;
      if (state.recovered_checkpoint_ids.includes(checkpointId) ||
          checkpoint?.recovery_continuation_id || existingContinuation) {
        const continuationId = existingContinuation?.id || checkpoint?.recovery_continuation_id;
        if (continuationId) {
          try { this.#markRecoveryCheckpoint(residentId, checkpointId, continuationId); }
          catch (error) {
            houseDebug.log('work_stack', 'resident_recovery_checkpoint_sync_deferred', {
              resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
            });
          }
        }
        return { success: true, duplicate: true, item: existingContinuation, state };
      }
      if (!checkpoint || checkpoint.resident_id !== residentId ||
          checkpoint.status !== 'interrupted' || checkpoint.work_item_id !== originalWorkItemId) {
        return { success: false, code: 'CHECKPOINT_NOT_RECOVERABLE' };
      }
      const original = state.items.find(entry => entry.id === originalWorkItemId);
      if (!original) return { success: false, code: 'WORK_ITEM_NOT_FOUND' };
      if (original.status === 'claimed') return { success: false, code: 'WORK_ITEM_STILL_CLAIMED' };
      if (!['pending', 'failed', 'cancelled'].includes(original.status)) {
        return { success: false, code: 'WORK_ITEM_NOT_RECOVERABLE' };
      }
      const next = normalizeItem(input, this.now());
      const existingById = state.items.find(entry => entry.id === next.id) || null;
      if (existingById) {
        if (existingById.payload?.recovery_checkpoint_id !== checkpointId) {
          return { success: false, code: 'RECOVERY_WORK_ITEM_ID_COLLISION', state };
        }
        state.recovered_checkpoint_ids.push(checkpointId);
        state.recovered_checkpoint_ids = [...new Set(state.recovered_checkpoint_ids)].slice(-1000);
        this.#write(residentId, settings, state);
        try { this.#markRecoveryCheckpoint(residentId, checkpointId, existingById.id); }
        catch (error) {
          houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
            resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
          });
        }
        return { success: true, duplicate: true, item: existingById, state };
      }
      if (original.status === 'pending') {
        original.status = 'cancelled';
        original.available_at = null;
        original.lease_id = null;
        original.lease_expires_at = null;
        original.result = {
          reason: 'resident_approved_checkpoint_continuation',
          checkpoint_id: checkpointId,
        };
        original.updated_at = this.now().toISOString();
      }
      state.items.push(next);
      state.recovered_checkpoint_ids.push(checkpointId);
      state.recovered_checkpoint_ids = [...new Set(state.recovered_checkpoint_ids)].slice(-1000);
      this.#write(residentId, settings, state);
      try { this.#markRecoveryCheckpoint(residentId, checkpointId, next.id); }
      catch (error) {
        houseDebug.log('work_stack', 'resident_recovery_checkpoint_sync_deferred', {
          resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
        });
      }
      if (original.status === 'cancelled' && (original.active_attempt_key || original.last_attempt_key)) {
        try { this.#syncWorkCheckpoint(residentId, original, state, 'interrupted'); }
        catch (error) {
          houseDebug.log('work_stack', 'resident_recovery_checkpoint_sync_deferred', {
            resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
          });
        }
      }
      houseDebug.log('work_stack', 'resident_checkpoint_recovery_enqueued', {
        resident_id: residentId, checkpoint_id: checkpointId,
        original_work_item_id: originalWorkItemId, new_work_item_id: next.id,
      });
      return { success: true, duplicate: false, item: JSON.parse(JSON.stringify(next)), state };
    });
  }

  claimNext(residentId, { leaseMs = this.leaseMs, workItemId = null, ownerApprovedWorkItemId = null } = {}) {
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (['provider_outcome_uncertain','capability_outcome_uncertain'].includes(state.reason)) return null;
      const now = this.now();
      const nowMs = now.getTime();
      for (const item of state.items) {
        if (item.status === 'claimed' && (!Number.isFinite(Date.parse(item.lease_expires_at)) || Date.parse(item.lease_expires_at) <= nowMs)) {
          item.status = 'pending';
          item.lease_id = null;
          item.lease_expires_at = null;
          item.updated_at = now.toISOString();
        }
      }
      const allowPausedRecoveryClaim = state.owner_paused === true && state.system_paused !== true &&
        typeof ownerApprovedWorkItemId === 'string' &&
        ownerApprovedWorkItemId === state.owner_approved_work_item_id &&
        workItemId === ownerApprovedWorkItemId &&
        state.items.some(item => item.id === ownerApprovedWorkItemId &&
          item.status === 'pending' && item.type === 'continuation' &&
          typeof item.payload?.recovery_checkpoint_id === 'string');
      if (isResidentPaused(state) && !allowPausedRecoveryClaim) {
        this.#write(residentId, settings, state);
        return null;
      }
      const next = state.items
        .filter(item => {
          if (workItemId !== null && item.id !== workItemId) return false;
          if (item.status !== 'pending' || !item.available_at) return item.status === 'pending';
          const availableAt = Date.parse(item.available_at);
          return !Number.isFinite(availableAt) || availableAt <= nowMs;
        })
        .sort((a, b) => b.priority - a.priority ||
          Date.parse(a.created_at) - Date.parse(b.created_at))[0];
      if (!next) {
        this.#write(residentId, settings, state);
        return null;
      }
      next.status = 'claimed';
      next.available_at = null;
      if (!state.session_started_at) state.session_started_at = now.toISOString();
      if (!state.session_id) state.session_id = `session:${randomUUID()}`;
      // Claiming an interrupt-rest work item is the durable wake transition.
      // Clear the prior rest metadata as well as its mode so later scheduler
      // ticks do not mistake this active slice for a still-resting resident.
      state.rest_until = null;
      state.rest_kind = null;
      state.rest_source_turn_id = null;
      state.mode = 'awake';
      state.phase = 'acting';
      state.current_action = {
        work_item_id: next.id,
        type: next.type,
        summary: cleanText(next.payload?.next_action || next.payload?.title ||
          next.payload?.content || next.payload?.capability || next.type, 500),
        intention_id: typeof next.payload?.intention_id === 'string' ? next.payload.intention_id : null,
        started_at: now.toISOString(),
      };
      state.current_intention_id = typeof next.payload?.intention_id === 'string'
        ? next.payload.intention_id : state.current_intention_id;
      next.attempts += 1;
      // Keep the same idempotency identity when a claimed item is recovered
      // after a crash. A new key is minted only after House has observed a
      // safe, completed failure and explicitly scheduled another attempt.
      if (typeof next.active_attempt_key !== 'string' || !/^lifecycle:[a-f0-9]{64}$/.test(next.active_attempt_key)) {
        const digest = createHash('sha256')
          .update(`${residentId}\0${next.id}\0${next.attempts}`)
          .digest('hex');
        next.active_attempt_key = `lifecycle:${digest}`;
      }
      next.lease_id = `lease:${randomUUID()}`;
      next.lease_expires_at = new Date(nowMs + leaseMs).toISOString();
      next.updated_at = now.toISOString();
      this.#write(residentId, settings, state);
      // Persist the claim first. If checkpoint creation then fails or the
      // process exits, the same active_attempt_key recovers the missing record.
      const checkpoint = this.#syncWorkCheckpoint(residentId, next, state, 'active');
      if (checkpoint && next.checkpoint_id !== checkpoint.id) {
        next.checkpoint_id = checkpoint.id;
        this.#write(residentId, settings, state);
      }
      houseDebug.log('work_stack', 'item_claimed', {
        resident_id: residentId, work_item_id: next.id, checkpoint_id: checkpoint?.id || null,
        session_id: state.session_id, type: next.type, attempt: next.attempts,
        lease_expires_at: next.lease_expires_at,
      });
      return JSON.parse(JSON.stringify(next));
    });
  }

  renewClaim(residentId, itemId, leaseId, { leaseMs = this.leaseMs } = {}) {
    if (typeof itemId !== 'string' || !itemId.trim() ||
        typeof leaseId !== 'string' || !leaseId.trim()) {
      throw new TypeError('Work-item lease renewal requires exact item and lease IDs');
    }
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000) {
      throw new TypeError('Work-item lease duration must be at least 1000ms');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const item = state.items.find(entry => entry.id === itemId);
      const now = this.now();
      const expiresAt = Date.parse(item?.lease_expires_at || '');
      if (!item || item.status !== 'claimed' || item.lease_id !== leaseId ||
          !Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return null;
      item.lease_expires_at = new Date(now.getTime() + leaseMs).toISOString();
      item.updated_at = now.toISOString();
      this.#write(residentId, settings, state);
      return JSON.parse(JSON.stringify(item));
    });
  }

  settle(residentId, itemId, leaseId, outcome = 'completed', details = {}) {
    if (!['completed', 'pending', 'cancelled', 'failed'].includes(outcome)) {
      throw new TypeError('Unsupported work item outcome');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const item = state.items.find(entry => entry.id === itemId);
      if (!item || item.status !== 'claimed' || item.lease_id !== leaseId) {
        return { success: false, code: 'STALE_WORK_LEASE' };
      }
      item.status = outcome;
      item.available_at = outcome === 'pending' && typeof details?.retry_after_at === 'string'
        ? details.retry_after_at : null;
      if (outcome === 'pending' && item.available_at) {
        // This is a deliberate retry after a known-safe provider failure.
        // Retain the previous key so a restart can reconcile its checkpoint;
        // the next claim receives a fresh active idempotency key.
        item.last_attempt_key = item.active_attempt_key;
        item.active_attempt_key = null;
      }
      if (item.type === 'desire' && item.payload?.desire_id) {
        const desire = state.desires.find(entry => entry.id === item.payload.desire_id);
        if (desire) {
          // Completing the bounded work item means the interest was reviewed,
          // not necessarily that the resident chose to adopt it. A cancelled
          // attempt may be House shutdown/owner cancellation and is never
          // interpreted as the resident declining the underlying desire.
          if (outcome === 'completed' && desire.status === 'active') {
            desire.status = 'considered';
            desire.considered_at = this.now().toISOString();
          } else if (outcome === 'failed') {
            desire.status = 'stalled';
            desire.settled_at = this.now().toISOString();
          } else if (outcome === 'cancelled' && desire.status === 'active') {
            desire.last_attempt_cancelled_at = this.now().toISOString();
          }
        }
      }
      if (details && typeof details === 'object') {
        const serialized = JSON.stringify(details);
        item.result = serialized.length <= MAX_PAYLOAD_CHARS
          ? JSON.parse(serialized)
          : { truncated: true, preview: serialized.slice(0, MAX_PAYLOAD_CHARS - 100) };
      } else {
        item.result = null;
      }
      item.updated_at = this.now().toISOString();
      item.lease_id = null;
      item.lease_expires_at = null;
      if (state.owner_approved_work_item_id === itemId) {
        state.owner_approved_work_item_id = null;
      }
      state.phase = state.mode === 'asleep' ? 'asleep' : 'reviewing';
      state.current_action = null;
      if (item.type === 'intention' && item.payload?.intention_id) {
        const intention = state.intentions.find(entry => entry.id === item.payload.intention_id);
        state.current_intention_id = state.mode === 'asleep'
          ? null : intention?.status === 'active' ? intention.id : null;
      }
      this.#write(residentId, settings, state);
      const checkpointStatus = details?.checkpoint_status === 'yielded' ? 'yielded'
        : outcome === 'completed' ? 'completed'
          : outcome === 'pending' && item.active_attempt_key ? 'active' : 'interrupted';
      const checkpoint = this.#syncWorkCheckpoint(residentId, item, state, checkpointStatus);
      if (checkpoint && item.checkpoint_id !== checkpoint.id) {
        item.checkpoint_id = checkpoint.id;
        this.#write(residentId, settings, state);
      }
      houseDebug.log('work_stack', 'item_settled', {
        resident_id: residentId, work_item_id: item.id, checkpoint_id: checkpoint?.id || null,
        type: item.type, outcome,
      });
      return { success: true, item: JSON.parse(JSON.stringify(item)) };
    });
  }

  settlePending(residentId, itemId, outcome = 'completed', details = {}) {
    if (!['completed', 'cancelled', 'superseded', 'failed'].includes(outcome)) {
      throw new TypeError('Unsupported pending work item outcome');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const item = state.items.find(entry => entry.id === itemId);
      if (!item || !['pending', 'claimed'].includes(item.status)) {
        return { success: false, code: 'WORK_ITEM_NOT_SETTLEABLE' };
      }
      item.status = outcome;
      const serialized = JSON.stringify(details ?? null);
      item.result = serialized.length <= MAX_PAYLOAD_CHARS
        ? JSON.parse(serialized)
        : { truncated: true, preview: serialized.slice(0, MAX_PAYLOAD_CHARS - 100) };
      item.updated_at = this.now().toISOString();
      item.lease_id = null;
      item.lease_expires_at = null;
      this.#write(residentId, settings, state);
      if (item.active_attempt_key || item.last_attempt_key) {
        const checkpointStatus = outcome === 'completed' ? 'completed'
          : outcome === 'superseded' ? 'abandoned' : 'interrupted';
        const checkpoint = this.#syncWorkCheckpoint(residentId, item, state, checkpointStatus);
        if (checkpoint && item.checkpoint_id !== checkpoint.id) {
          item.checkpoint_id = checkpoint.id;
          this.#write(residentId, settings, state);
        }
      }
      return { success: true, item: JSON.parse(JSON.stringify(item)) };
    });
  }

  setMode(residentId, mode, reason = mode, options = {}) {
    if (!['awake', 'asleep'].includes(mode)) throw new TypeError('Lifecycle mode must be awake or asleep');
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Lifecycle mode options must be an object');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (mode === 'awake' && isResidentPaused(state)) {
        const code = SYSTEM_PAUSE_REASONS.has(state.reason)
          ? (state.reason === 'capability_outcome_uncertain' ? 'CAPABILITY_OUTCOME_UNCERTAIN' : 'PROVIDER_OUTCOME_UNCERTAIN')
          : state.system_paused ? 'SYSTEM_PAUSED' : 'OWNER_PAUSED';
        return { success: false, code, state: JSON.parse(JSON.stringify(state)) };
      }
      if (mode === 'asleep' && options.allowPending !== true && state.items.some(item =>
        ['pending', 'claimed'].includes(item.status))) {
        return { success: false, code: 'WORK_REMAINS_PENDING', state };
      }
      if (mode === 'asleep') {
        state.last_session_slices = state.session_slices || 0;
        state.last_session_started_at = state.session_started_at;
        state.last_session_ended_at = this.now().toISOString();
        state.last_session_id = state.session_id;
        state.session_id = null;
        state.session_slices = 0;
        state.session_started_at = null;
        state.rest_until = typeof options.restUntil === 'string' ? options.restUntil : null;
        state.rest_kind = options.residentChoice === true ? 'resident_choice' :
          (state.rest_until ? 'session_limit' : null);
        state.rest_source_turn_id = options.residentChoice === true &&
          typeof options.restSourceTurnId === 'string' ? options.restSourceTurnId : null;
      } else {
        if (state.mode === 'asleep') {
          // A fresh wake starts a fresh bounded session. Pending work remains
          // durable and is not discarded by the transition.
          state.session_slices = 0;
          state.session_started_at = null;
          state.session_id = null;
        }
        state.rest_until = null;
        state.rest_kind = null;
        state.rest_source_turn_id = null;
      }
      state.mode = mode;
      state.phase = mode === 'asleep' ? 'asleep' : 'considering';
      if (mode === 'asleep') {
        state.current_action = null;
        state.current_intention_id = null;
      }
      state.reason = reason;
      const systemPauseStarted = mode === 'asleep' && SYSTEM_PAUSE_REASONS.has(reason) &&
        (state.system_paused !== true || state.system_pause_reason !== reason);
      if (systemPauseStarted) {
        const pausedAt = this.now().toISOString();
        state.system_paused = true;
        state.system_pause_reason = reason;
        state.system_paused_at = pausedAt;
        state.last_system_pause_at = pausedAt;
        state.last_system_pause_reason = reason;
        state.last_system_pause_id = `system-pause:${residentId}:${pausedAt}`;
      }
      // Commit the lifecycle transition first. If checkpoint updates fail,
      // scheduler reconciliation can finish them from the durable asleep state.
      this.#write(residentId, settings, state);
      if (systemPauseStarted && this.systemPauseHandler) {
        try {
          await this.systemPauseHandler(residentId, {
            incident_id: state.last_system_pause_id,
            pause_reason: state.last_system_pause_reason,
            paused_at: state.last_system_pause_at,
          });
        } catch (error) {
          // Safety state is durable even if confidential Doctor dispatch is unavailable.
          houseDebug.log('work_stack', 'system_pause_doctor_dispatch_failed', {
            resident_id: residentId, reason, error: error?.message || String(error),
          });
        }
      }
      if (mode === 'asleep' && state.last_session_id &&
          typeof this.storage.listWorkCheckpoints === 'function' &&
          typeof this.storage.updateWorkCheckpoint === 'function') {
        for (const checkpoint of this.storage.listWorkCheckpoints(residentId, { status: 'active', limit: 500 })) {
          if (checkpoint.session_id === state.last_session_id) {
            this.storage.updateWorkCheckpoint(checkpoint.id, { status: 'interrupted' });
          }
        }
      }
      houseDebug.log('work_stack', 'mode_changed', { resident_id: residentId, mode, phase: state.phase, rest_until: state.rest_until });
      return { success: true, state };
    });
  }

  setSystemPauseHandler(handler) {
    this.systemPauseHandler = typeof handler === 'function' ? handler : null;
  }

  setSystemPaused(residentId, paused) {
    if (typeof paused !== 'boolean') throw new TypeError('System pause state must be a boolean');
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (!paused && SYSTEM_PAUSE_REASONS.has(state.reason)) return { success: false, code: 'SYSTEM_SAFETY_HOLD_ACTIVE', state };
      state.system_paused = paused;
      if (paused) {
        state.system_pause_reason = state.system_pause_reason || state.reason || 'system_pause';
        state.system_paused_at = state.system_paused_at || this.now().toISOString();
      } else {
        state.system_pause_reason = null;
        state.system_paused_at = null;
      }
      this.#write(residentId, settings, state);
      houseDebug.log('work_stack', paused ? 'system_pause_enabled' : 'system_pause_cleared', {
        resident_id: residentId, reason: paused ? state.system_pause_reason : null,
      });
      return { success: true, state: JSON.parse(JSON.stringify(state)) };
    });
  }

  setOwnerPaused(residentId, paused, reason = 'owner_request') {
    if (typeof paused !== 'boolean') throw new TypeError('Owner pause state must be a boolean');
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      state.owner_paused = paused;
      state.owner_pause_reason = paused ? cleanText(reason, 500) : null;
      state.owner_paused_at = paused ? this.now().toISOString() : null;
      // Keep resident lifecycle reason/mode intact; owner pause is orthogonal state.
      this.#write(residentId, settings, state);
      houseDebug.log('work_stack', paused ? 'owner_pause_enabled' : 'owner_pause_cleared', {
        resident_id: residentId, reason: paused ? state.owner_pause_reason : null,
      });
      return { success: true, state: JSON.parse(JSON.stringify(state)) };
    });
  }

  recordSlice(residentId) {
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (state.mode === 'asleep' && state.rest_kind === 'resident_choice') {
        // The rest tool can run before the scheduler records completion of
        // the slice that invoked it. Attribute that final slice to the closed
        // session rather than starting a phantom session while asleep.
        state.last_session_slices = (Number.isInteger(state.last_session_slices)
          ? state.last_session_slices : 0) + 1;
      } else {
        state.session_slices = (Number.isInteger(state.session_slices) ? state.session_slices : 0) + 1;
      }
      this.#write(residentId, settings, state);
      return state.mode === 'asleep' ? state.last_session_slices : state.session_slices;
    });
  }

  enqueueMemoryReview(residentId, { source_id, reason = 'new_experience', payload = null } = {}) {
    if (typeof source_id !== 'string' || !source_id.trim()) {
      throw new TypeError('A memory review requires a source_id');
    }
    return this.enqueue(residentId, {
      id: `memory-review:${source_id}`,
      type: 'memory_review',
      source_id,
      payload: { reason: cleanText(reason, 200), ...(payload === null ? {} : { event: payload }) },
    });
  }

  addDesire(residentId, desire) {
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const text = cleanText(desire?.content, 2000).trim();
      if (!text) throw new TypeError('A desire needs content');
      const sourceIds = [...new Set((Array.isArray(desire.source_ids) ? desire.source_ids : [])
        .filter(value => typeof value === 'string'))].slice(0, 20);
      const existing = state.desires.find(item => sameUnderlyingDesire(item.content, text));
      const now = this.now();
      if (existing) {
        // A paraphrase of an old interest is still the same interest, even
        // after it was declined or fulfilled. Preserve that decision while
        // attaching the new evidence instead of silently resurrecting it.
        existing.source_ids = [...new Set([
          ...(Array.isArray(existing.source_ids) ? existing.source_ids : []),
          ...sourceIds,
        ])].slice(-20);
        existing.last_seen_at = now.toISOString();
        existing.seen_count = Math.max(1, Number(existing.seen_count) || 1) + 1;
        if (!['declined', 'fulfilled'].includes(existing.status)) {
          const linkedIntention = state.intentions.find(intention =>
            intention.status === 'active' &&
            (intention.id === existing.intention_id || intention.source_desire_id === existing.id),
          );
          if (linkedIntention) {
            mergeIntentionEvidence(state, linkedIntention, sourceIds, now);
          }
        }
        this.#write(residentId, settings, state);
        return {
          desire: existing,
          duplicate: true,
          duplicate_reason: existing.status === 'declined' || existing.status === 'fulfilled'
            ? 'closed_interest' : 'existing_interest',
        };
      }
      const existingIntention = state.intentions.find(intention =>
        intention.status === 'active' &&
        [intention.title, intention.description, intention.next_action]
          .some(value => sameUnderlyingDesire(value, text)),
      );
      if (existingIntention) {
        existingIntention.stagnant_slices = Number.isSafeInteger(existingIntention.stagnant_slices)
          ? existingIntention.stagnant_slices : 0;
        mergeIntentionEvidence(state, existingIntention, sourceIds, now);
        this.#write(residentId, settings, state);
        return {
          desire: null,
          intention: JSON.parse(JSON.stringify(existingIntention)),
          duplicate: true,
          duplicate_reason: 'active_intention',
        };
      }
      const item = {
        id: desire.id || `desire:${randomUUID()}`,
        content: text,
        source_ids: sourceIds,
        status: 'active',
        created_at: now.toISOString(),
      };
      state.desires.push(item);
      // A new idea may wake a resident who is simply idle. It is not an
      // external interrupt and must never erase session accounting, override
      // a timed cooldown, or revoke a resident's explicit choice to rest.
      const canAdmitDesire = !isResidentPaused(state) &&
        !state.rest_until && state.rest_kind !== 'resident_choice' &&
        state.reason !== 'resident_rest' && !state.current_action;
      if (canAdmitDesire) {
        // New ideas may move an idle/initial resident into its first useful
        // turn, or wake an otherwise sleeping resident. Do not alter an
        // in-flight action, session counters, or an active rest boundary.
        if (state.mode === 'asleep' || state.phase === 'asleep') {
          state.mode = 'awake';
          state.phase = 'considering';
        }
        state.reason = 'new_desire';
      }
      state.items.push(normalizeItem({
        id: `desire-work:${item.id}`,
        type: 'desire',
        payload: { desire_id: item.id, content: item.content, source_ids: sourceIds },
        source_id: item.id,
      }, now));
      this.#write(residentId, settings, state);
      return { desire: item, duplicate: false };
    });
  }


  manageDesire(residentId, input = {}) {
    const action = input.action;
    if (!['list', 'consider', 'decline', 'defer'].includes(action)) {
      throw notExecutedError('Desire action must be list, consider, decline, or defer');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (action === 'list') {
        return { desires: JSON.parse(JSON.stringify(state.desires)) };
      }
      const id = typeof input.desire_id === 'string' ? input.desire_id.trim() : '';
      const desire = id ? state.desires.find(item => item.id === id) : null;
      if (!desire) throw notExecutedError('Desire not found for this resident');
      if (desire.status === 'declined' || desire.status === 'fulfilled') {
        throw notExecutedError(`A ${desire.status} desire cannot be changed by this action`);
      }
      const linkedIntention = desire.intention_id
        ? state.intentions.find(item => item.id === desire.intention_id && item.status === 'active') : null;
      if (linkedIntention && ['decline', 'defer'].includes(action)) {
        throw notExecutedError('Abandon or complete the active intention before changing its underlying desire');
      }
      if (action === 'defer' && input.defer_until !== undefined &&
          (typeof input.defer_until !== 'string' || !Number.isFinite(Date.parse(input.defer_until)))) {
        throw notExecutedError('defer_until must be a valid ISO-8601 date/time');
      }
      const now = this.now().toISOString();
      desire.updated_at = now;
      desire.decision_note = cleanText(input.note, 1000).trim() || null;
      desire.decisions = [...(Array.isArray(desire.decisions) ? desire.decisions : []), {
        action, source: 'resident', at: now,
        turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null,
        note: desire.decision_note,
      }].slice(-20);
      if (action === 'consider') {
        if (desire.status !== 'pursued') desire.status = 'considered';
        desire.considered_at = now;
      } else if (action === 'decline') {
        desire.status = 'declined';
        desire.declined_at = now;
      } else {
        desire.status = 'deferred';
        desire.deferred_at = now;
        desire.defer_until = typeof input.defer_until === 'string'
          ? new Date(input.defer_until).toISOString() : null;
      }
      if (action !== 'defer') desire.defer_until = null;
      for (const item of state.items) {
        if (item.type === 'desire' && item.payload?.desire_id === desire.id &&
            item.status === 'pending') {
          item.status = 'superseded';
          item.updated_at = now;
        }
      }
      this.#write(residentId, settings, state);
      return { desire: JSON.parse(JSON.stringify(desire)), duplicate: false };
    });
  }

  recordIntentionSliceOutcome(residentId, intentionId, {
    progressed = false, progressEvidence = [], newExperienceEvidence = false, workItemId = null,
  } = {}) {
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const intention = state.intentions.find(item =>
        item.id === intentionId && item.status === 'active',
      );
      if (!intention) return { intention: null, paused: false };

      const now = this.now().toISOString();
      const priorEvidence = Array.isArray(intention.progress_evidence)
        ? intention.progress_evidence.filter(value => typeof value === 'string').slice(-40)
        : [];
      const candidates = Array.isArray(progressEvidence)
        ? [...new Set(progressEvidence.map(value => cleanText(value, 500).trim()).filter(Boolean))]
        : [];
      const novelEvidence = [];
      for (const candidate of candidates) {
        if (priorEvidence.some(value => sameUnderlyingDesire(value, candidate)) ||
            novelEvidence.some(value => sameUnderlyingDesire(value, candidate))) continue;
        novelEvidence.push(candidate);
      }
      const madeProgress = progressed === true || newExperienceEvidence === true ||
        novelEvidence.length > 0;
      if (madeProgress) {
        intention.progress_evidence = [...priorEvidence, ...novelEvidence].slice(-40);
        intention.stagnant_slices = 0;
        intention.last_progress_at = now;
        intention.last_progress_work_item_id = workItemId;
        delete intention.continuation_paused_at;
        delete intention.continuation_pause_reason;
      } else {
        intention.stagnant_slices = Math.min(100,
          (Number.isSafeInteger(intention.stagnant_slices) ? intention.stagnant_slices : 0) + 1);
        intention.last_stagnant_at = now;
        intention.last_stagnant_work_item_id = workItemId;
        if (intention.stagnant_slices >= 2) {
          intention.continuation_paused_at = now;
          intention.continuation_pause_reason = 'no_verified_progress';
          for (const item of state.items) {
            if (item.type === 'intention' && item.payload?.intention_id === intention.id &&
                item.status === 'pending') {
              item.status = 'superseded';
              item.lease_id = null;
              item.lease_expires_at = null;
              item.updated_at = now;
            }
          }
        }
      }
      intention.updated_at = now;
      this.#write(residentId, settings, state);
      return {
        intention: JSON.parse(JSON.stringify(intention)),
        paused: Boolean(intention.continuation_paused_at),
        progressed: madeProgress,
      };
    });
  }

  setPhase(residentId, phase, details = {}) {
    if (!['asleep', 'considering', 'acting', 'reviewing', 'saving_memory', 'dreaming'].includes(phase)) {
      throw new TypeError('Unsupported resident lifecycle phase');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      state.phase = phase;
      if (phase === 'asleep') {
        state.mode = 'asleep';
        state.current_action = null;
      } else if (phase !== 'dreaming') {
        state.mode = 'awake';
      }
      if (details && typeof details === 'object' &&
          typeof details.intention_id === 'string') {
        state.current_intention_id = details.intention_id;
      }
      if (details && typeof details === 'object' &&
          typeof details.reason === 'string') {
        state.reason = cleanText(details.reason, 500);
      }
      this.#write(residentId, settings, state);
      return JSON.parse(JSON.stringify(state));
    });
  }

  manageIntention(residentId, input = {}) {
    const action = input.action;
    if (!['create', 'update', 'complete', 'abandon', 'list'].includes(action)) {
      throw notExecutedError('Intention action must be create, update, complete, abandon, or list');
    }
    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      if (action === 'list') {
        const statusFilter = input.status ?? 'active';
        const includeHistory = input.include_history ?? false;
        const limit = input.limit ?? 20;
        const offset = input.offset ?? 0;
        if (!['active', 'completed', 'abandoned', 'all'].includes(statusFilter)) {
          throw notExecutedError('Intention list status must be active, completed, abandoned, or all');
        }
        if (typeof includeHistory !== 'boolean') {
          throw notExecutedError('Intention list include_history must be a boolean');
        }
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
          throw notExecutedError('Intention list limit must be an integer between 1 and 50');
        }
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
          throw notExecutedError('Intention list offset must be an integer between 0 and 1000000');
        }

        const matching = state.intentions.filter(intention =>
          statusFilter === 'all' || intention.status === statusFilter,
        );
        const total = matching.length;
        const intentions = matching.slice(offset, offset + limit).map(intention => {
          const record = {
            id: intention.id,
            title: intention.title,
            description: intention.description,
            next_action: intention.next_action,
            source_desire_id: intention.source_desire_id ?? null,
            status: intention.status,
            created_at: intention.created_at,
            updated_at: intention.updated_at,
            completed_at: intention.completed_at ?? null,
            stagnant_slices: Number.isSafeInteger(intention.stagnant_slices)
              ? intention.stagnant_slices : 0,
            continuation_paused: Boolean(intention.continuation_paused_at),
            continuation_pause_reason: intention.continuation_pause_reason || null,
          };
          if (includeHistory) {
            record.source_context = intention.source_context
              ? JSON.parse(JSON.stringify(intention.source_context)) : null;
            record.decisions = Array.isArray(intention.decisions)
              ? JSON.parse(JSON.stringify(intention.decisions)) : [];
          }
          return record;
        });
        const hasMore = offset + intentions.length < total;
        return {
          intentions,
          status_filter: statusFilter,
          total,
          offset,
          limit,
          has_more: hasMore,
          next_offset: hasMore ? offset + intentions.length : null,
        };
      }
      const now = this.now();
      const id = typeof input.intention_id === 'string' ? input.intention_id.trim() : '';
      let intention = id ? state.intentions.find(item => item.id === id) : null;
      if (action === 'create') {
        const title = cleanText(input.title, 240).trim();
        if (!title) throw notExecutedError('An intention requires a title');
        const duplicate = state.intentions.find(item =>
          item.status === 'active' && item.title.toLowerCase() === title.toLowerCase());
        if (duplicate) return { intention: JSON.parse(JSON.stringify(duplicate)), duplicate: true };
        const sourceDesire = typeof input.source_desire_id === 'string'
          ? state.desires.find(item => item.id === input.source_desire_id) : null;
        if (input.source_desire_id && (!sourceDesire || ['declined', 'fulfilled'].includes(sourceDesire.status))) {
          throw notExecutedError('The source desire is unavailable or was explicitly declined');
        }
        if (sourceDesire?.status === 'pursued' && sourceDesire.intention_id &&
            state.intentions.some(item => item.id === sourceDesire.intention_id && item.status === 'active')) {
          throw notExecutedError('The source desire already has an active intention');
        }
        intention = {
          id: `intention:${randomUUID()}`,
          title,
          description: cleanText(input.description, 2000).trim(),
          next_action: cleanText(input.next_action, 1000).trim(),
          source_desire_id: typeof input.source_desire_id === 'string' ? input.source_desire_id : null,
          source_context: input.source_context && typeof input.source_context === 'object'
            ? {
                turn_id: cleanText(input.source_context.turn_id, 200) || null,
                conversation_id: cleanText(input.source_context.conversation_id, 200) || null,
                message_id: cleanText(input.source_context.message_id, 200) || null,
                assistant_message_id: cleanText(input.source_context.assistant_message_id, 200) || null,
                owner_message: cleanText(input.source_context.owner_message, 6000) || null,
                assistant_response: cleanText(input.source_context.assistant_response, 6000) || null,
                has_images: input.source_context.has_images === true,
                origin_kind: ['accepted_owner_request', 'resident_intention', 'owner_authorized_work_run']
                  .includes(input.source_context.origin_kind)
                  ? input.source_context.origin_kind : 'resident_intention',
                accepted_at: cleanText(input.source_context.accepted_at, 40) || null,
                source_message_created_at: cleanText(input.source_context.source_message_created_at, 40) || null,
                source_speaker_kind: ['owner', 'user', 'resident'].includes(input.source_context.source_speaker_kind)
                  ? input.source_context.source_speaker_kind : null,
                work_run_id: cleanText(input.source_context.work_run_id, 200) || null,
              } : null,
          status: 'active',
          stagnant_slices: 0,
          related_experience_ids: Array.isArray(sourceDesire?.source_ids)
            ? [...new Set(sourceDesire.source_ids.filter(value => typeof value === 'string'))].slice(-100)
            : [],
          progress_evidence: [],
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          completed_at: null,
          decisions: [{ action: 'create', source: 'resident', at: now.toISOString(),
            turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null }],
        };
        state.intentions.push(intention);
        if (intention.source_desire_id) {
          const sourceDesire = state.desires.find(item => item.id === intention.source_desire_id);
          if (['active', 'considered', 'deferred', 'pursued'].includes(sourceDesire.status)) {
            if (sourceDesire.intention_id && sourceDesire.intention_id !== intention.id) {
              sourceDesire.last_intention_id = sourceDesire.intention_id;
            }
            sourceDesire.status = 'pursued';
            sourceDesire.intention_id = intention.id;
            sourceDesire.pursued_at = now.toISOString();
            sourceDesire.updated_at = now.toISOString();
            sourceDesire.decisions = [...(Array.isArray(sourceDesire.decisions) ? sourceDesire.decisions : []), {
              action: 'pursue', source: 'resident', at: now.toISOString(),
              turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null,
              intention_id: intention.id,
            }].slice(-20);
            for (const workItem of state.items) {
              if (workItem.type === 'desire' && workItem.payload?.desire_id === sourceDesire.id &&
                  workItem.status === 'pending') {
                workItem.status = 'superseded';
                workItem.updated_at = now.toISOString();
              }
            }
          }
        }
        if (state.mode === 'asleep') {
          state.session_slices = 0;
          state.session_started_at = null;
          state.session_id = null;
        }
        state.rest_until = null;
        state.rest_kind = null;
        state.rest_source_turn_id = null;
        state.current_intention_id = intention.id;
        state.mode = 'awake';
        state.phase = 'considering';
        state.reason = 'new_intention';
        state.items.push(normalizeItem({
          id: `intention-work:${intention.id}`,
          type: 'intention',
          source_id: intention.id,
          payload: {
            intention_id: intention.id,
            title: intention.title,
            description: intention.description,
            next_action: intention.next_action,
            source_ids: (intention.related_experience_ids || []).slice(-20),
            ...(intention.source_context || {}),
          },
        }, now));
      } else {
        if (!intention || intention.status !== 'active') {
          throw notExecutedError('Active intention not found for this resident');
        }
        if (action === 'update') {
          const nextTitle = input.title !== undefined
            ? cleanText(input.title, 240).trim() : intention.title;
          const nextDescription = input.description !== undefined
            ? cleanText(input.description, 2000).trim() : intention.description;
          const nextAction = input.next_action !== undefined
            ? cleanText(input.next_action, 1000).trim() : intention.next_action;
          if (!nextTitle) throw notExecutedError('An intention title cannot be empty');
          const changedFields = [
            [intention.title, nextTitle],
            [intention.description, nextDescription],
            [intention.next_action, nextAction],
          ].filter(([before, after]) => before !== after);
          const materialDirectionChanged = changedFields.some(([before, after]) =>
            !sameUnderlyingDesire(before, after),
          );
          if (!materialDirectionChanged) {
            return {
              intention: JSON.parse(JSON.stringify(intention)),
              duplicate: true,
              unchanged: true,
              semantic_noop: true,
            };
          }
          const wasContinuationPaused = Boolean(intention.continuation_paused_at);
          intention.title = nextTitle;
          intention.description = nextDescription;
          intention.next_action = nextAction;
          // A material re-plan clears a pause, but edits during an active
          // continuation cannot keep resetting the no-progress counter.
          if (wasContinuationPaused) {
            intention.stagnant_slices = 0;
            intention.progress_evidence = [];
            delete intention.continuation_paused_at;
            delete intention.continuation_pause_reason;
          }
          intention.updated_at = now.toISOString();
          intention.decisions = [...(Array.isArray(intention.decisions) ? intention.decisions : []), {
            action: 'update', source: 'resident', at: now.toISOString(),
            turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null,
          }].slice(-20);
          const queuedIntention = state.items.find(item =>
            item.type === 'intention' && item.payload?.intention_id === intention.id &&
            item.status === 'pending');
          const updatedPayload = {
            intention_id: intention.id,
            title: intention.title,
            description: intention.description,
            next_action: intention.next_action,
            source_ids: (intention.related_experience_ids || []).slice(-20),
            ...(intention.source_context || {}),
          };
          if (queuedIntention) {
            queuedIntention.payload = updatedPayload;
            queuedIntention.updated_at = now.toISOString();
          } else {
            const activeIntention = state.items.find(item =>
              item.type === 'intention' && item.payload?.intention_id === intention.id &&
              item.status === 'claimed');
            if (activeIntention) {
              activeIntention.payload = updatedPayload;
              activeIntention.updated_at = now.toISOString();
            } else {
              state.items.push(normalizeItem({
                id: `intention-update:${intention.id}:${now.getTime()}`,
                type: 'intention',
                source_id: `intention-update:${intention.id}:${now.getTime()}`,
                payload: updatedPayload,
              }, now));
            }
          }
          state.rest_until = null;
          state.rest_kind = null;
          state.rest_source_turn_id = null;
          state.mode = 'awake';
          state.phase = 'considering';
        } else {
          intention.status = action === 'complete' ? 'completed' : 'abandoned';
          intention.completed_at = now.toISOString();
          intention.updated_at = now.toISOString();
          intention.decisions = [...(Array.isArray(intention.decisions) ? intention.decisions : []), {
            action, source: 'resident', at: now.toISOString(),
            turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null,
          }].slice(-20);
          if (intention.source_desire_id) {
            const sourceDesire = state.desires.find(item => item.id === intention.source_desire_id);
            if (sourceDesire && sourceDesire.status === 'pursued' && sourceDesire.intention_id === intention.id) {
              sourceDesire.last_intention_id = intention.id;
              sourceDesire.intention_id = null;
              sourceDesire.updated_at = now.toISOString();
              if (action === 'complete') {
                sourceDesire.status = 'fulfilled';
                sourceDesire.fulfilled_at = now.toISOString();
              } else {
                sourceDesire.status = 'considered';
                sourceDesire.considered_at = now.toISOString();
                sourceDesire.pursuit_ended_at = now.toISOString();
              }
              sourceDesire.decisions = [...(Array.isArray(sourceDesire.decisions) ? sourceDesire.decisions : []), {
                action: action === 'complete' ? 'pursuit_completed' : 'pursuit_abandoned',
                source: 'resident', at: now.toISOString(),
                turn_id: typeof input.decision_turn_id === 'string' ? input.decision_turn_id : null,
                intention_id: intention.id,
              }].slice(-20);
            }
          }
          if (state.current_intention_id === intention.id) state.current_intention_id = null;
          for (const item of state.items) {
            if (item.type === 'intention' && item.payload?.intention_id === intention.id &&
                item.status === 'pending') {
              item.status = 'superseded';
              item.lease_id = null;
              item.lease_expires_at = null;
              item.updated_at = now.toISOString();
            }
          }
        }
      }
      // Persist the authoritative intention/work state before mirroring it
      // into checkpoints. A failed checkpoint write is then recoverable from
      // this durable state by reconcileCheckpoints().
      this.#write(residentId, settings, state);
      if (action !== 'create' && typeof this.storage.getLatestWorkCheckpointForWorkItem === 'function' &&
          typeof this.storage.updateWorkCheckpoint === 'function') {
        const relatedItems = state.items.filter(item =>
          item.type === 'intention' && item.payload?.intention_id === intention.id,
        );
        for (const workItem of relatedItems) {
          const checkpoint = this.storage.getLatestWorkCheckpointForWorkItem(residentId, workItem.id);
          if (!checkpoint || !['active', 'interrupted'].includes(checkpoint.status)) continue;
          if (action === 'update') {
            this.storage.updateWorkCheckpoint(checkpoint.id, {
              intent: intention.title,
              next_action: intention.next_action || checkpoint.next_action,
            });
          } else {
            this.storage.updateWorkCheckpoint(checkpoint.id, {
              status: action === 'complete' ? 'completed' : 'abandoned',
              next_action: null,
            });
          }
        }
      }
      return { intention: JSON.parse(JSON.stringify(intention)), duplicate: false };
    });
  }

  reconcileCheckpoints(residentId) {
    return this.#serialize(residentId, async () => {
      if (typeof this.storage.getWorkCheckpointByAttempt !== 'function') return 0;
      const { state } = this.#read(residentId);
      let reconciled = 0;
      for (const item of state.items) {
        const checkpointId = item?.payload?.recovery_checkpoint_id;
        if (typeof checkpointId !== 'string' || !checkpointId) continue;
        const checkpoint = this.storage.getWorkCheckpoint?.(checkpointId);
        if (checkpoint?.resident_id !== residentId ||
            (checkpoint.status !== 'interrupted' && !checkpoint.recovery_continuation_id) ||
            (checkpoint.recovery_continuation_id &&
              checkpoint.recovery_continuation_id !== item.id)) continue;
        try {
          this.#markRecoveryCheckpoint(residentId, checkpointId, item.id);
          reconciled += 1;
        } catch (error) {
          houseDebug.log('work_stack', 'recovery_checkpoint_sync_deferred', {
            resident_id: residentId, checkpoint_id: checkpointId, error: error.message,
          });
        }
      }
      const activeCheckpoints = typeof this.storage.listWorkCheckpoints === 'function'
        ? this.storage.listWorkCheckpoints(residentId, { status: 'active', limit: 1000 })
        : [];
      const checkpointKey = (workItemId, attemptKey) => JSON.stringify([workItemId, attemptKey]);
      const activeByAttempt = new Map(activeCheckpoints
        .filter(checkpoint => checkpoint.work_item_id && checkpoint.active_attempt_key)
        .map(checkpoint => [
          checkpointKey(checkpoint.work_item_id, checkpoint.active_attempt_key),
          checkpoint,
        ]));
      const retainedAttempts = new Set();
      let lifecycleChanged = false;

      for (const item of state.items) {
        const attemptKey = item.active_attempt_key || item.last_attempt_key;
        if (!attemptKey) continue;
        const key = checkpointKey(item.id, attemptKey);
        retainedAttempts.add(key);
        let status = item.status === 'completed' ? 'completed'
          : item.status === 'superseded' ? 'abandoned'
          : state.mode === 'asleep' ? 'interrupted'
          : item.status === 'claimed' || (item.status === 'pending' && item.active_attempt_key)
            ? 'active' : 'interrupted';

        let existing = activeByAttempt.get(key) || null;
        const mayNeedMissingCheckpoint = item.status === 'claimed' ||
          (item.status === 'pending' && item.active_attempt_key);
        if (!existing && mayNeedMissingCheckpoint) {
          existing = this.storage.getWorkCheckpointByAttempt(residentId, item.id, attemptKey);
        }
        if (!existing && !mayNeedMissingCheckpoint) continue;

        // A server restart can mark the checkpoint interrupted while the
        // durable work item still carries an unexpired claim. Do not reactivate
        // that checkpoint merely because the lease has not expired yet: the
        // originating House turn is already terminal and must be reviewed.
        const linkedTurn = resolveCheckpointSourceTurn(
          this.storage, residentId, existing, item,
        );
        if (linkedTurn) {
          const sourceEventIds = [...new Set([
            ...(existing.source_event_ids || []), linkedTurn.id,
          ])].slice(-20);
          if (existing.source_turn_id !== linkedTurn.id ||
              JSON.stringify(existing.source_event_ids || []) !== JSON.stringify(sourceEventIds)) {
            existing = this.storage.updateWorkCheckpoint(existing.id, {
              source_turn_id: linkedTurn.id,
              source_event_ids: sourceEventIds,
            });
          }
          if (['failed', 'cancelled', 'interrupted'].includes(linkedTurn.status)) {
            status = 'interrupted';
          } else if (linkedTurn.status === 'completed') {
            status = 'completed';
          }
        }

        const prior = existing ? {
          status: existing.status,
          intent: existing.intent,
          session_id: existing.session_id,
          attempt_number: existing.attempt_number,
          next_action: existing.next_action,
          source_turn_id: existing.source_turn_id || null,
          source_event_ids: existing.source_event_ids || [],
          completed_steps: existing.completed_steps || [],
        } : null;
        const checkpoint = this.#syncWorkCheckpoint(residentId, item, state, status, existing);
        if (checkpoint && item.checkpoint_id !== checkpoint.id) {
          item.checkpoint_id = checkpoint.id;
          lifecycleChanged = true;
        }
        if (checkpoint && (!prior ||
            prior.status !== checkpoint.status ||
            prior.intent !== checkpoint.intent ||
            prior.session_id !== checkpoint.session_id ||
            prior.attempt_number !== checkpoint.attempt_number ||
            prior.next_action !== checkpoint.next_action ||
            prior.source_turn_id !== (checkpoint.source_turn_id || null) ||
            JSON.stringify(prior.source_event_ids) !== JSON.stringify(checkpoint.source_event_ids || []) ||
            JSON.stringify(prior.completed_steps) !== JSON.stringify(checkpoint.completed_steps || []))) {
          reconciled += 1;
        }
      }

      // A terminal work item can eventually be pruned from the bounded JSON
      // queue. If its checkpoint is still active, its exact outcome can no
      // longer be proven; preserve that uncertainty as interrupted.
      if (typeof this.storage.updateWorkCheckpoint === 'function') {
        for (const checkpoint of activeCheckpoints) {
          if (!checkpoint.work_item_id || !checkpoint.active_attempt_key) continue;
          if (retainedAttempts.has(checkpointKey(
            checkpoint.work_item_id, checkpoint.active_attempt_key,
          ))) continue;
          this.storage.updateWorkCheckpoint(checkpoint.id, { status: 'interrupted' });
          reconciled += 1;
        }
      }
      if (lifecycleChanged) this.#write(residentId, this.#read(residentId).settings, state);
      return reconciled;
    });
  }

  getAdmissionPriority(residentId, now = this.now()) {
    const { state } = this.#read(residentId);
    if (isResidentPaused(state)) return -1;
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    return state.items.reduce((highest, item) => {
      // Sleeping residents are only admission candidates for a work class
      // explicitly allowed to interrupt rest. Other queued work stays durable
      // but must not jump ahead of work that can actually be admitted.
      if (state.mode === 'asleep' && getWorkItemPolicy(item.type)?.wake !== 'interrupt_rest') {
        return highest;
      }
      if (item.status === 'pending') {
        if (item.available_at) {
          const availableAt = Date.parse(item.available_at);
          if (Number.isFinite(availableAt) && availableAt > nowMs) return highest;
        }
        return Math.max(highest, item.priority || 0);
      }
      if (item.status === 'claimed') {
        const expiresAt = Date.parse(item.lease_expires_at || '');
        if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
          return Math.max(highest, item.priority || 0);
        }
      }
      return highest;
    }, 0);
  }

  /** Return the resident's durable tool inventory. Schemas and permissions are never stored here. */
  getToolBench(residentId) {
    const { state } = this.#read(residentId);
    return JSON.parse(JSON.stringify(state.tool_bench));
  }

  /**
   * Change the resident's persistent tool inventory. Store names only: every
   * turn must rehydrate schemas from the resident's current capability grants.
   */
  updateToolBench(residentId, { action, tools = [] } = {}) {
    if (!['pick_up', 'put_down', 'put_down_all'].includes(action)) {
      throw notExecutedError('Tool bench action must be pick_up, put_down, or put_down_all');
    }
    if (!Array.isArray(tools) || tools.length > MAX_RESIDENT_ACTIVE_TOOLS ||
        tools.some(name => typeof name !== 'string' || !/^house_[a-z0-9_]{1,120}$/.test(name))) {
      throw notExecutedError(`Tool bench tools must be an array of up to ${MAX_RESIDENT_ACTIVE_TOOLS} exact House capability names`);
    }
    const requested = [...new Set(tools)];
    if (action === 'pick_up' && requested.length === 0) {
      throw notExecutedError('Tool bench pick_up requires at least one exact tool name');
    }
    if (action === 'put_down' && requested.length === 0) {
      throw notExecutedError('Tool bench put_down requires at least one exact tool name');
    }

    return this.#serialize(residentId, async () => {
      const { settings, state } = this.#read(residentId);
      const current = new Set(state.tool_bench.tools);
      const added = [];
      const removed = [];
      if (action === 'pick_up') {
        for (const name of requested) {
          if (current.has(name)) continue;
          if (current.size >= MAX_RESIDENT_ACTIVE_TOOLS) {
            throw notExecutedError(`Resident tool inventory is full (${MAX_RESIDENT_ACTIVE_TOOLS} tools); the catalog uses one additional inference slot. Put down tools before picking up more`);
          }
          current.add(name);
          added.push(name);
        }
      } else if (action === 'put_down') {
        for (const name of requested) {
          if (current.delete(name)) removed.push(name);
        }
      } else {
        removed.push(...current);
        current.clear();
      }
      state.tool_bench = { tools: [...current] };
      this.#write(residentId, settings, state);
      houseDebug.log('tool_bench', 'inventory_changed', {
        resident_id: residentId, action, added, removed, tool_count: current.size,
      });
      return { success: true, action, added, removed, tools: [...current], tool_count: current.size };
    });
  }
  list(residentId) {
    const { state } = this.#read(residentId);
    return JSON.parse(JSON.stringify(state));
  }
}

export const RESIDENT_WORK_PRIORITY = PRIORITY;
