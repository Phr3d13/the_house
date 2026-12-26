import { randomUUID } from 'node:crypto';

const DELEGATION_STATUSES = new Set([
  'requested', 'accepted', 'needs_clarification', 'in_progress',
  'declined', 'returned', 'cancelled',
]);
const TERMINAL_STATUSES = new Set(['declined', 'returned', 'cancelled']);
const MAX_PAGE_SIZE = 100;

function boundedText(value, label, { min = 1, max, optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string') throw new TypeError(`${label} must be text`);
  const text = value.trim();
  if (text.length < min || text.length > max) {
    throw new TypeError(`${label} must contain ${min} to ${max} characters`);
  }
  return text;
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function summaryText(value, maxLength = 180) {
  const text = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() : '';
  return text.length > maxLength ? text.slice(0, maxLength - 1).trimEnd() + '…' : text;
}

/**
 * House-owned resident-to-resident delegation records.
 *
 * Delegation is a task contract, not a shared transcript. Each participant
 * sees only the task they requested or received, and each resident continues
 * to act with their own identity, model, grants, memory, and workspace.
 */
export class ResidentDelegationService {
  constructor(storage, { now = () => new Date(), createId = randomUUID } = {}) {
    if (!storage?.db?.prepare || typeof storage.getResident !== 'function' ||
        typeof storage.isResidentCapabilityEnabled !== 'function') {
      throw new TypeError('ResidentDelegationService requires initialized House storage');
    }
    this.storage = storage;
    this.now = now;
    this.createId = createId;
  }

  #timestamp() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError('Delegation clock returned an invalid time');
    return date.toISOString();
  }

  #resident(residentId, capability = true) {
    if (typeof residentId !== 'string' || !residentId.trim()) {
      throw new TypeError('A resident ID is required');
    }
    const resident = this.storage.getResident(residentId);
    if (!resident || resident.id !== residentId || resident.status !== 'active') {
      throw new Error('The resident is not active or no longer exists');
    }
    if (capability && this.storage.isResidentCapabilityEnabled(residentId, 'house_resident_collaboration') !== true) {
      throw new Error('The resident does not have the owner-granted house_resident_collaboration capability');
    }
    return resident;
  }

  #map(row) {
    if (!row) return null;
    return {
      id: row.id,
      requester_resident_id: row.requester_resident_id,
      recipient_resident_id: row.recipient_resident_id,
      objective: row.objective,
      expected_deliverable: row.expected_deliverable,
      request_context: row.request_context || '',
      status: row.status,
      outcome: row.outcome || null,
      progress: row.progress_text || '',
      clarification: row.clarification_text || '',
      result: row.result_text || '',
      result_references: parseJson(row.result_references_json || '[]', []),
      originating_conversation_id: row.originating_conversation_id,
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      accepted_at: row.accepted_at || null,
      returned_at: row.returned_at || null,
      version: Number(row.version || 1),
    };
  }

  #getRow(delegationId) {
    if (typeof delegationId !== 'string' || !delegationId.trim()) {
      throw new TypeError('An exact delegation ID is required');
    }
    return this.storage.db.prepare(
      'SELECT * FROM house_resident_delegations WHERE id = :id',
    ).get({ ':id': delegationId }) || null;
  }

  #assertParticipant(row, residentId) {
    if (!row || ![row.requester_resident_id, row.recipient_resident_id].includes(residentId)) {
      throw new Error('Delegation not found');
    }
    this.#resident(residentId);
    return row;
  }

  #appendEvent(delegationId, actorResidentId, eventType, details = {}) {
    const serialized = JSON.stringify(details);
    if (serialized.length > 18000) throw new TypeError('Delegation event details exceed the storage limit');
    this.storage.db.prepare(`
      INSERT INTO house_resident_delegation_events
        (id, delegation_id, actor_resident_id, event_type, details_json, created_at)
      VALUES (:id, :delegation_id, :actor_id, :event_type, :details, :created_at)
    `).run({
      ':id': this.createId(),
      ':delegation_id': delegationId,
      ':actor_id': actorResidentId,
      ':event_type': eventType,
      ':details': serialized,
      ':created_at': this.#timestamp(),
    });
  }

  #events(delegationId, limit = 100) {
    return this.storage.db.prepare(`
      SELECT id, actor_resident_id, event_type, details_json, created_at
      FROM house_resident_delegation_events
      WHERE delegation_id = :id
      ORDER BY created_at ASC, id ASC
      LIMIT :limit
    `).all({ ':id': delegationId, ':limit': limit }).map(row => ({
      id: row.id,
      actor_resident_id: row.actor_resident_id,
      event_type: row.event_type,
      details: parseJson(row.details_json, {}),
      created_at: row.created_at,
    }));
  }

  #transaction(operation) {
    this.storage.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.storage.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.storage.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  #detail(row) {
    const delegation = this.#map(row);
    return delegation ? { ...delegation, events: this.#events(row.id) } : null;
  }

  createRequest(requesterId, input = {}, provenance = {}) {
    const requester = this.#resident(requesterId);
    const recipientId = boundedText(input.recipient_resident_id, 'recipient_resident_id', { max: 200 });
    const objective = boundedText(input.objective, 'objective', { max: 4000 });
    const expectedDeliverable = boundedText(input.expected_deliverable, 'expected_deliverable', { max: 1500 });
    const requestContext = boundedText(input.request_context ?? '', 'request_context', {
      min: 0, max: 8000, optional: false,
    });
    if (recipientId === requesterId) throw new TypeError('A resident cannot delegate work to itself');
    const recipient = this.#resident(recipientId);
    if (typeof provenance.turn_id !== 'string' || !provenance.turn_id.trim() ||
        typeof provenance.call_id !== 'string' || !provenance.call_id.trim() ||
        typeof provenance.conversation_id !== 'string' || !provenance.conversation_id.trim()) {
      throw new TypeError('Delegation creation requires exact originating conversation, turn, and tool-call provenance');
    }
    const conversation = this.storage.getConversation?.(provenance.conversation_id);
    if (!conversation || conversation.resident_id !== requesterId ||
        conversation.kind !== 'autonomy' || conversation.room_id != null ||
        provenance.agency_cycle !== true) {
      throw new Error('Delegation requests may be created only from the requester resident’s own private autonomy work turn');
    }

    return this.#transaction(() => {
      const prior = this.storage.db.prepare(`
        SELECT * FROM house_resident_delegations
        WHERE requester_resident_id = :requester
          AND originating_turn_id = :turn_id
          AND originating_call_id = :call_id
      `).get({
        ':requester': requesterId,
        ':turn_id': provenance.turn_id,
        ':call_id': provenance.call_id,
      });
      if (prior) {
        const same = prior.recipient_resident_id === recipientId &&
          prior.objective === objective &&
          prior.expected_deliverable === expectedDeliverable &&
          prior.request_context === requestContext;
        if (!same) throw new Error('This originating turn/tool-call already created a different delegation request');
        return { ...this.#detail(prior), duplicate: true };
      }

      const activeForRequester = this.storage.db.prepare(`
        SELECT COUNT(*) AS count FROM house_resident_delegations
        WHERE requester_resident_id = :id
          AND status IN ('requested','accepted','needs_clarification','in_progress')
      `).get({ ':id': requesterId }).count;
      const activeForRecipient = this.storage.db.prepare(`
        SELECT COUNT(*) AS count FROM house_resident_delegations
        WHERE recipient_resident_id = :id
          AND status IN ('requested','accepted','needs_clarification','in_progress')
      `).get({ ':id': recipientId }).count;
      if (activeForRequester >= 20 || activeForRecipient >= 20) {
        throw new Error('A resident may have at most 20 active delegation requests at a time');
      }

      const id = this.createId();
      const now = this.#timestamp();
      this.storage.db.prepare(`
        INSERT INTO house_resident_delegations (
          id, requester_resident_id, recipient_resident_id, objective,
          expected_deliverable, request_context, status, originating_conversation_id,
          originating_turn_id, originating_call_id, created_at, updated_at
        ) VALUES (
          :id, :requester, :recipient, :objective,
          :deliverable, :context, 'requested', :conversation,
          :turn_id, :call_id, :now, :now
        )
      `).run({
        ':id': id,
        ':requester': requesterId,
        ':recipient': recipientId,
        ':objective': objective,
        ':deliverable': expectedDeliverable,
        ':context': requestContext,
        ':conversation': provenance.conversation_id,
        ':turn_id': provenance.turn_id,
        ':call_id': provenance.call_id,
        ':now': now,
      });
      this.#appendEvent(id, requester.id, 'requested', {
        recipient_resident_id: recipient.id,
        objective,
        expected_deliverable: expectedDeliverable,
        request_context: requestContext,
      });
      return { ...this.#detail(this.#getRow(id)), duplicate: false };
    });
  }

  listDispatchCandidates({ limit = 500 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new TypeError('Delegation reconciliation limit is invalid');
    }
    const rows = this.storage.db.prepare(`
      SELECT * FROM house_resident_delegations
      WHERE status IN ('requested','accepted','needs_clarification','in_progress','declined','returned')
      ORDER BY updated_at ASC, id ASC
      LIMIT :limit
    `).all({ ':limit': limit });
    return rows.map(row => {
      if (row.status === 'requested') {
        return {
          id: row.id, version: Number(row.version || 1),
          target_resident_id: row.recipient_resident_id, phase: 'request',
        };
      }
      if (row.status === 'accepted' || row.status === 'in_progress') {
        return {
          id: row.id, version: Number(row.version || 1),
          target_resident_id: row.recipient_resident_id, phase: 'continue',
        };
      }
      return {
        id: row.id, version: Number(row.version || 1),
        target_resident_id: row.requester_resident_id, phase: 'update',
      };
    });
  }

  #ownerResidentExists(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim()) {
      throw new TypeError('A resident ID is required');
    }
    const resident = this.storage.getResident(residentId);
    if (!resident || resident.id !== residentId) throw new Error('Resident not found');
    return resident;
  }

  #ownerSummary(row) {
    return {
      id: row.id,
      requester_resident_id: row.requester_resident_id,
      recipient_resident_id: row.recipient_resident_id,
      objective_summary: summaryText(row.objective),
      status: row.status,
      outcome: row.outcome || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      accepted_at: row.accepted_at || null,
      returned_at: row.returned_at || null,
      version: Number(row.version || 1),
    };
  }

  /**
   * Owner-only oversight projection. Keep the collection response deliberately
   * small; bounded context, full results, references, and event history are
   * available only through the explicit inspectForOwner detail request.
   */
  listForOwner(residentId, { direction = 'all', status = 'all', limit = 50, offset = 0 } = {}) {
    this.#ownerResidentExists(residentId);
    if (!['incoming', 'outgoing', 'all'].includes(direction)) throw new TypeError('Delegation direction is invalid');
    if (status !== 'all' && !DELEGATION_STATUSES.has(status)) throw new TypeError('Delegation status is invalid');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Delegation pagination is invalid');
    }
    const clauses = [];
    const params = { ':resident': residentId, ':limit': limit, ':offset': offset };
    if (direction === 'incoming') clauses.push('recipient_resident_id = :resident');
    else if (direction === 'outgoing') clauses.push('requester_resident_id = :resident');
    else clauses.push('(requester_resident_id = :resident OR recipient_resident_id = :resident)');
    if (status !== 'all') {
      clauses.push('status = :status');
      params[':status'] = status;
    }
    const sql = 'SELECT * FROM house_resident_delegations WHERE ' + clauses.join(' AND ') +
      ' ORDER BY updated_at DESC, id DESC LIMIT :limit OFFSET :offset';
    return this.storage.db.prepare(sql).all(params).map(row => this.#ownerSummary(row));
  }

  inspectForOwner(residentId, delegationId) {
    this.#ownerResidentExists(residentId);
    const row = this.#getRow(delegationId);
    if (!row || ![row.requester_resident_id, row.recipient_resident_id].includes(residentId)) {
      throw new Error('Delegation not found');
    }
    return this.#detail(row);
  }

  list(residentId, { direction = 'all', status = 'all', limit = 50, offset = 0 } = {}) {
    this.#resident(residentId);
    if (!['incoming', 'outgoing', 'all'].includes(direction)) throw new TypeError('Delegation direction is invalid');
    if (status !== 'all' && !DELEGATION_STATUSES.has(status)) throw new TypeError('Delegation status is invalid');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Delegation pagination is invalid');
    }
    const clauses = [];
    const params = { ':resident': residentId, ':limit': limit, ':offset': offset };
    if (direction === 'incoming') clauses.push('recipient_resident_id = :resident');
    else if (direction === 'outgoing') clauses.push('requester_resident_id = :resident');
    else clauses.push('(requester_resident_id = :resident OR recipient_resident_id = :resident)');
    if (status !== 'all') {
      clauses.push('status = :status');
      params[':status'] = status;
    }
    const rows = this.storage.db.prepare(`
      SELECT * FROM house_resident_delegations
      WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all(params);
    return rows.map(row => this.#map(row));
  }

  inspect(residentId, delegationId) {
    this.#resident(residentId);
    const row = this.#assertParticipant(this.#getRow(delegationId), residentId);
    return this.#detail(row);
  }

  isParticipant(residentId, delegationId) {
    try {
      const row = this.#getRow(delegationId);
      if (!row || ![row.requester_resident_id, row.recipient_resident_id].includes(residentId)) return false;
      this.#resident(residentId);
      return true;
    } catch {
      return false;
    }
  }

  recordWorkItem(residentId, delegationId, workItemId, phase) {
    this.#resident(residentId);
    const row = this.#assertParticipant(this.#getRow(delegationId), residentId);
    if (typeof workItemId !== 'string' || !workItemId.trim() || workItemId.length > 200 ||
        !['request', 'continue', 'clarification', 'update'].includes(phase)) {
      throw new TypeError('A bounded delegation work-item ID and phase are required');
    }
    const prior = this.storage.db.prepare(`
      SELECT id FROM house_resident_delegation_events
      WHERE delegation_id = :delegation_id AND event_type = 'work_item_queued'
        AND json_extract(details_json, '$.work_item_id') = :work_item_id
      LIMIT 1
    `).get({ ':delegation_id': row.id, ':work_item_id': workItemId });
    if (prior) return { recorded: false, duplicate: true };
    this.#appendEvent(row.id, residentId, 'work_item_queued', {
      work_item_id: workItemId,
      phase,
    });
    return { recorded: true, duplicate: false };
  }

  recordCheckpoint(residentId, delegationId, workItemId, checkpointId, turnId = null) {
    this.#resident(residentId);
    const row = this.#assertParticipant(this.#getRow(delegationId), residentId);
    if (typeof workItemId !== 'string' || !workItemId.trim() ||
        typeof checkpointId !== 'string' || !checkpointId.trim()) return false;
    const checkpoint = this.storage.getWorkCheckpoint?.(checkpointId);
    if (!checkpoint || checkpoint.resident_id !== residentId ||
        checkpoint.work_item_id !== workItemId) return false;
    const prior = this.storage.db.prepare(`
      SELECT id FROM house_resident_delegation_events
      WHERE delegation_id = :delegation_id AND event_type = 'checkpoint_saved'
        AND json_extract(details_json, '$.checkpoint_id') = :checkpoint_id
      LIMIT 1
    `).get({ ':delegation_id': row.id, ':checkpoint_id': checkpointId });
    if (prior) return false;
    this.#appendEvent(row.id, residentId, 'checkpoint_saved', {
      work_item_id: workItemId,
      checkpoint_id: checkpointId,
      turn_id: typeof turnId === 'string' ? turnId : null,
    });
    return true;
  }

  canWorkOn(residentId, delegationId, phase = 'request') {
    try {
      this.#resident(residentId);
      const row = this.#getRow(delegationId);
      if (!row) return false;
      if (row.recipient_resident_id === residentId) {
        return (phase === 'request' && row.status === 'requested') ||
          (['clarification', 'continue'].includes(phase) && ['accepted', 'in_progress'].includes(row.status));
      }
      if (row.requester_resident_id === residentId) {
        return phase === 'update' &&
          ['in_progress', 'needs_clarification', 'declined', 'returned', 'cancelled'].includes(row.status);
      }
      return false;
    } catch {
      return false;
    }
  }

  #update(row, actorId, { status = row.status, outcome = row.outcome, progress = row.progress_text,
    clarification = row.clarification_text, result = row.result_text, resultReferences = null,
    eventType, details = {}, acceptedAt = row.accepted_at, returnedAt = row.returned_at } = {}) {
    const now = this.#timestamp();
    const referencesJson = resultReferences === null
      ? row.result_references_json || '[]'
      : JSON.stringify(resultReferences);
    this.storage.db.prepare(`
      UPDATE house_resident_delegations SET
        status = :status, outcome = :outcome, progress_text = :progress,
        clarification_text = :clarification, result_text = :result,
        result_references_json = :references, accepted_at = :accepted_at,
        returned_at = :returned_at, updated_at = :updated_at, version = version + 1
      WHERE id = :id AND version = :version
    `).run({
      ':status': status,
      ':outcome': outcome || null,
      ':progress': progress || null,
      ':clarification': clarification || null,
      ':result': result || null,
      ':references': referencesJson,
      ':accepted_at': acceptedAt || null,
      ':returned_at': returnedAt || null,
      ':updated_at': now,
      ':id': row.id,
      ':version': Number(row.version || 1),
    });
    const updated = this.#getRow(row.id);
    if (Number(updated.version) === Number(row.version || 1)) {
      throw new Error('Delegation changed concurrently; refresh it before retrying');
    }
    this.#appendEvent(row.id, actorId, eventType, details);
    return this.#detail(updated);
  }

  respond(recipientId, delegationId, decision, response = '') {
    this.#resident(recipientId);
    if (!['accept', 'decline', 'needs_clarification'].includes(decision)) {
      throw new TypeError('Delegation decision must be accept, decline, or needs_clarification');
    }
    const text = decision === 'needs_clarification'
      ? boundedText(response, 'clarification question', { max: 2000 })
      : boundedText(response, 'response note', { min: 0, max: 2000 });
    return this.#transaction(() => {
      const row = this.#assertParticipant(this.#getRow(delegationId), recipientId);
      if (row.recipient_resident_id !== recipientId) throw new Error('Only the delegated resident may respond to this request');
      if (!['requested', 'needs_clarification'].includes(row.status)) {
        throw new Error('This delegation is no longer awaiting a recipient decision');
      }
      if (decision === 'needs_clarification') {
        return this.#update(row, recipientId, {
          status: 'needs_clarification',
          clarification: text,
          eventType: 'clarification_requested',
          details: { question: text },
        });
      }
      if (decision === 'decline') {
        return this.#update(row, recipientId, {
          status: 'declined',
          eventType: 'declined',
          details: { response: text },
        });
      }
      return this.#update(row, recipientId, {
        status: 'accepted',
        acceptedAt: this.#timestamp(),
        eventType: 'accepted',
        details: { response: text },
      });
    });
  }

  clarify(requesterId, delegationId, clarification) {
    this.#resident(requesterId);
    const text = boundedText(clarification, 'clarification', { max: 4000 });
    return this.#transaction(() => {
      const row = this.#assertParticipant(this.#getRow(delegationId), requesterId);
      if (row.requester_resident_id !== requesterId || row.status !== 'needs_clarification') {
        throw new Error('Only the requester may clarify a delegation that is awaiting clarification');
      }
      return this.#update(row, requesterId, {
        status: 'accepted',
        acceptedAt: row.accepted_at || this.#timestamp(),
        clarification: text,
        eventType: 'clarification_provided',
        details: { clarification: text },
      });
    });
  }

  updateProgress(recipientId, delegationId, progress) {
    this.#resident(recipientId);
    const text = boundedText(progress, 'progress update', { max: 2500 });
    return this.#transaction(() => {
      const row = this.#assertParticipant(this.#getRow(delegationId), recipientId);
      if (row.recipient_resident_id !== recipientId ||
          !['accepted', 'in_progress'].includes(row.status)) {
        throw new Error('Only an accepted delegated resident may report progress');
      }
      return this.#update(row, recipientId, {
        status: 'in_progress',
        progress: text,
        eventType: 'progress_updated',
        details: { progress: text },
      });
    });
  }

  returnResult(recipientId, delegationId, { outcome, result, references = [] } = {}) {
    this.#resident(recipientId);
    if (!['completed', 'failed'].includes(outcome)) throw new TypeError('Delegation outcome must be completed or failed');
    const summary = boundedText(result, 'result summary', { max: 8000 });
    if (!Array.isArray(references) || references.length > 12 ||
        references.some(item => typeof item !== 'string' || !item.trim() || item.length > 500)) {
      throw new TypeError('Result references must be up to 12 non-empty strings of at most 500 characters');
    }
    return this.#transaction(() => {
      const row = this.#assertParticipant(this.#getRow(delegationId), recipientId);
      if (row.recipient_resident_id !== recipientId ||
          !['accepted', 'in_progress'].includes(row.status)) {
        throw new Error('Only an accepted delegated resident may return a result');
      }
      return this.#update(row, recipientId, {
        status: 'returned',
        outcome,
        result: summary,
        resultReferences: references,
        returnedAt: this.#timestamp(),
        eventType: 'result_returned',
        details: { outcome, result: summary, references },
      });
    });
  }

  cancel(requesterId, delegationId, reason = '') {
    this.#resident(requesterId);
    const note = boundedText(reason, 'cancellation reason', { min: 0, max: 1000 });
    return this.#transaction(() => {
      const row = this.#assertParticipant(this.#getRow(delegationId), requesterId);
      if (row.requester_resident_id !== requesterId || TERMINAL_STATUSES.has(row.status)) {
        throw new Error('Only the requester may cancel a non-terminal delegation');
      }
      return this.#update(row, requesterId, {
        status: 'cancelled',
        eventType: 'cancelled',
        details: { reason: note },
      });
    });
  }
}
