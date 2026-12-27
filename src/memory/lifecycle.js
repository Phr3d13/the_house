/**
 * Resident-owned memory lifecycle and knowledge relationships.
 * Evidence is checked against canonical House rows. Revisions are append-only.
 */
import { randomUUID } from 'node:crypto';

export const RESIDENT_MEMORY_NOT_FOUND_MESSAGE = 'Memory not found for this resident. Retrieve the exact full id with house_search_memories or house_list_memories before retrying.';

const MEMORY_TYPES = new Set(['fact', 'preference', 'goal', 'task', 'working_note', 'conversation_entry']);
const MEMORY_STATUSES = new Set(['active', 'disputed', 'archived', 'deleted', 'superseded']);
const MEMORY_RELATIONS = new Set([
  'supports', 'contradicts', 'derived_from', 'refines', 'supersedes',
  'related_to', 'part_of', 'caused_by', 'corroborates', 'expands',
]);

function dbOf(storage) {
  if (!storage?.db?.prepare || !storage?.db?.exec) throw new TypeError('Initialized House storage is required');
  return storage.db;
}

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}

function rollbackOrMarkNotExecuted(db, error) {
  let rollbackConfirmed = false;
  try {
    db.exec('ROLLBACK');
    rollbackConfirmed = true;
  } catch {}
  if (rollbackConfirmed) markNotExecuted(error);
  throw error;
}

function normalizedEvidenceIds(ids) {
  return [...new Set(Array.isArray(ids) ? ids : [])];
}

function sameTopLevelRecord(left, right) {
  if (!left || typeof left !== 'object' || Array.isArray(left) ||
      !right || typeof right !== 'object' || Array.isArray(right)) return false;
  const normalize = value => Object.fromEntries(
    Object.keys(value).sort().map(key => [key, value[key]]),
  );
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function assertExecutingMemoryLinkCall(storage, residentId, input, turnId, callId) {
  const turn = storage.getConversationTurn?.(turnId) || null;
  const call = storage.getConversationTurnToolCall?.(turnId, callId) || null;
  if (!turn || turn.resident_id !== residentId || !call ||
      call.capability !== 'house_link_memories' || call.status !== 'executing') {
    throw new Error('Memory-link effect receipt requires the exact executing native House call');
  }
  if (!sameTopLevelRecord(call.arguments, input)) {
    throw new Error('Memory-link effect receipt arguments do not match the exact journaled call');
  }
}

export function residentOwnsExperience(storage, residentId, experienceId) {
  if (typeof residentId !== 'string' || !residentId || typeof experienceId !== 'string') return false;
  const separator = experienceId.indexOf(':');
  if (separator <= 0 || separator === experienceId.length - 1) return false;
  const kind = experienceId.slice(0, separator);
  const sourceId = experienceId.slice(separator + 1);
  const db = dbOf(storage);
  if (kind === 'conversation') {
    return Boolean(db.prepare(
      "SELECT 1 FROM conversations c WHERE c.id = :source_id AND (" +
      "c.resident_id = :resident_id OR EXISTS (" +
      "SELECT 1 FROM house_conversation_participants p WHERE p.conversation_id = c.id " +
      "AND p.participant_kind = 'resident' AND p.participant_id = :resident_id AND p.status = 'accepted'))"
    ).get({ ':source_id': sourceId, ':resident_id': residentId }));
  }
  if (kind === 'message') {
    return Boolean(db.prepare(
      "SELECT 1 FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id " +
      "WHERE m.id = :source_id AND (c.resident_id = :resident_id OR EXISTS (" +
      "SELECT 1 FROM house_conversation_participants p WHERE p.conversation_id = c.id " +
      "AND p.participant_kind = 'resident' AND p.participant_id = :resident_id AND p.status = 'accepted'))"
    ).get({ ':source_id': sourceId, ':resident_id': residentId }));
  }
  if (kind === 'tool_call') {
    const separator = sourceId.indexOf('/');
    if (separator <= 0 || separator === sourceId.length - 1) return false;
    const turnId = sourceId.slice(0, separator);
    const callId = sourceId.slice(separator + 1);
    return Boolean(db.prepare(
      'SELECT 1 FROM conversation_turn_tool_calls c ' +
      'JOIN conversation_turns t ON t.id = c.turn_id ' +
      'WHERE c.turn_id = :turn_id AND c.call_id = :call_id AND t.resident_id = :resident_id'
    ).get({ ':turn_id': turnId, ':call_id': callId, ':resident_id': residentId }));
  }
  if (kind === 'activity') {
    return Boolean(db.prepare(
      'SELECT 1 FROM house_agency_activity WHERE id = :source_id AND resident_id = :resident_id'
    ).get({ ':source_id': sourceId, ':resident_id': residentId }));
  }
  if (kind === 'checkpoint') {
    return Boolean(db.prepare(
      'SELECT 1 FROM house_work_checkpoints WHERE id = :source_id AND resident_id = :resident_id'
    ).get({ ':source_id': sourceId, ':resident_id': residentId }));
  }
  return false;
}

export function validateResidentExperienceIds(storage, residentId, ids, { maxItems = 20 } = {}) {
  if (!Array.isArray(ids) || ids.length > maxItems ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 500)) {
    throw new TypeError('source_experience_ids must contain at most ' + maxItems + ' non-empty experience IDs (500 characters each)');
  }
  const normalized = normalizedEvidenceIds(ids);
  if (normalized.length !== ids.length) throw new TypeError('source_experience_ids must not contain duplicate IDs');
  const missing = normalized.filter(id => !residentOwnsExperience(storage, residentId, id));
  if (missing.length) {
    throw new Error('Experience evidence is missing or does not belong to this resident: ' + missing.slice(0, 3).join(', '));
  }
  return normalized;
}

function getMemory(storage, memoryId, residentId) {
  const db = dbOf(storage);
  const row = db.prepare(
    'SELECT id, resident_id, type, content, metadata, status, revision, ' +
    'datetime(created_at) AS created_at, datetime(updated_at) AS updated_at ' +
    'FROM memories WHERE id = :memory_id AND resident_id = :resident_id'
  ).get({ ':memory_id': memoryId, ':resident_id': residentId });
  if (!row) return null;
  let metadata = {};
  try { metadata = JSON.parse(row.metadata); } catch {}
  return { ...row, metadata, tags: listResidentMemoryTags(storage, residentId, memoryId) };
}

function appendRevision(db, memory, {
  revision, content, type, metadata, status, changeKind, reason, evidenceIds, createdBy,
}) {
  db.prepare(
    'INSERT INTO memory_revisions ' +
    '(id, memory_id, resident_id, revision, type, content, metadata, status, change_kind, change_reason, evidence_ids, created_by) ' +
    'VALUES (:id, :memory_id, :resident_id, :revision, :type, :content, :metadata, :status, :change_kind, :change_reason, :evidence_ids, :created_by)'
  ).run({
    ':id': randomUUID(), ':memory_id': memory.id, ':resident_id': memory.resident_id,
    ':revision': revision, ':type': type, ':content': content,
    ':metadata': JSON.stringify(metadata), ':status': status,
    ':change_kind': changeKind, ':change_reason': reason,
    ':evidence_ids': JSON.stringify(evidenceIds || []), ':created_by': createdBy,
  });
}

export function reviseResidentMemory(storage, residentId, memoryId, updates = {}, {
  reason, createdBy = 'resident',
} = {}) {
  let db;
  let existing;
  let content;
  let type;
  let evidenceIds;
  let metadata;
  let revision;
  try {
    db = dbOf(storage);
    existing = getMemory(storage, memoryId, residentId);
    if (!existing) throw new Error(RESIDENT_MEMORY_NOT_FOUND_MESSAGE);
    if (['deleted', 'superseded'].includes(existing.status)) {
      throw new Error('A ' + existing.status + ' memory cannot be revised; restore or create a new memory instead');
    }
    content = updates.content === undefined ? existing.content : String(updates.content).trim();
    type = updates.type === undefined ? existing.type : updates.type;
    if (!content || content.length > 12000) throw new TypeError('Memory content must contain 1-12000 characters');
    if (!MEMORY_TYPES.has(type)) throw new TypeError('Unsupported House memory type');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
      throw new TypeError('A correction reason of 1-2000 characters is required');
    }
    evidenceIds = updates.source_experience_ids === undefined
      ? normalizedEvidenceIds(existing.metadata?.source_experience_ids || existing.metadata?.source_ids || [])
      : validateResidentExperienceIds(storage, residentId, updates.source_experience_ids);
    metadata = {
      ...existing.metadata,
      ...(updates.metadata && typeof updates.metadata === 'object' && !Array.isArray(updates.metadata) ? updates.metadata : {}),
      ...(updates.source_experience_ids === undefined ? {} : { source_experience_ids: evidenceIds }),
      last_change_reason: reason.trim(),
    };
    revision = Number(existing.revision || 1) + 1;
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    appendRevision(db, existing, {
      revision, content, type, metadata, status: existing.status,
      changeKind: 'updated', reason: reason.trim(), evidenceIds, createdBy,
    });
    db.prepare(
      'UPDATE memories SET content = :content, type = :type, metadata = :metadata, ' +
      'revision = :revision, updated_at = CURRENT_TIMESTAMP ' +
      'WHERE id = :memory_id AND resident_id = :resident_id'
    ).run({
      ':content': content, ':type': type, ':metadata': JSON.stringify(metadata),
      ':revision': revision, ':memory_id': memoryId, ':resident_id': residentId,
    });
    db.exec('COMMIT');
  } catch (error) {
    rollbackOrMarkNotExecuted(db, error);
  }
  return getMemory(storage, memoryId, residentId);
}

function setMemoryStatusInTransaction(db, memory, status, reason, createdBy) {
  if (!MEMORY_STATUSES.has(status)) throw new TypeError('Unsupported memory status');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
    throw new TypeError('A lifecycle reason of 1-2000 characters is required');
  }
  const revision = Number(memory.revision || 1) + 1;
  const metadata = { ...memory.metadata, last_change_reason: reason.trim() };
  const evidenceIds = normalizedEvidenceIds(memory.metadata?.source_experience_ids || memory.metadata?.source_ids || []);
  appendRevision(db, memory, {
    revision, content: memory.content, type: memory.type, metadata, status,
    changeKind: 'status_changed', reason: reason.trim(), evidenceIds, createdBy,
  });
  db.prepare(
    'UPDATE memories SET status = :status, metadata = :metadata, revision = :revision, updated_at = CURRENT_TIMESTAMP ' +
    'WHERE id = :memory_id AND resident_id = :resident_id'
  ).run({
    ':status': status, ':metadata': JSON.stringify(metadata), ':revision': revision,
    ':memory_id': memory.id, ':resident_id': memory.resident_id,
  });
}

export function setResidentMemoryStatus(storage, residentId, memoryId, status, reason, {
  createdBy = 'resident',
} = {}) {
  let db;
  let existing;
  try {
    db = dbOf(storage);
    existing = getMemory(storage, memoryId, residentId);
    if (!existing) throw new Error(RESIDENT_MEMORY_NOT_FOUND_MESSAGE);
    // Preserve the pre-existing idempotent no-op: an unchanged status needs
    // neither a new revision nor a lifecycle reason.
    if (existing.status === status) return existing;
    if (!MEMORY_STATUSES.has(status)) throw new TypeError('Unsupported memory status');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
      throw new TypeError('A lifecycle reason of 1-2000 characters is required');
    }
    if (existing.status === 'superseded' && status !== 'superseded') {
      throw new Error('A superseded memory cannot be restored while its superseding relationship remains in place');
    }
    if (existing.status === 'deleted' && status !== 'active') throw new Error('Deleted memory must be restored before another lifecycle change');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    setMemoryStatusInTransaction(db, existing, status, reason, createdBy);
    db.exec('COMMIT');
  } catch (error) {
    rollbackOrMarkNotExecuted(db, error);
  }
  return getMemory(storage, memoryId, residentId);
}

export function getResidentMemoryHistory(storage, residentId, memoryId) {
  const db = dbOf(storage);
  if (!getMemory(storage, memoryId, residentId)) return null;
  return db.prepare(
    'SELECT id, memory_id, revision, type, content, metadata, status, change_kind, ' +
    'change_reason, evidence_ids, created_by, datetime(created_at) AS created_at ' +
    'FROM memory_revisions WHERE memory_id = :memory_id AND resident_id = :resident_id ' +
    'ORDER BY revision DESC LIMIT 100'
  ).all({ ':memory_id': memoryId, ':resident_id': residentId }).map(row => ({
    ...row, metadata: JSON.parse(row.metadata), evidence_ids: JSON.parse(row.evidence_ids),
  }));
}

export function listResidentMemoryTags(storage, residentId, memoryId = null) {
  const db = dbOf(storage);
  if (memoryId) {
    return db.prepare(
      'SELECT t.id, t.name FROM memory_tags t JOIN memory_tag_assignments a ON a.tag_id = t.id ' +
      'WHERE a.resident_id = :resident_id AND a.memory_id = :memory_id ORDER BY t.normalized_name'
    ).all({ ':resident_id': residentId, ':memory_id': memoryId }).map(row => row.name);
  }
  return db.prepare(
    'SELECT t.id, t.name, COUNT(a.memory_id) AS memory_count ' +
    'FROM memory_tags t LEFT JOIN memory_tag_assignments a ON a.tag_id = t.id ' +
    'WHERE t.resident_id = :resident_id GROUP BY t.id ORDER BY t.normalized_name'
  ).all({ ':resident_id': residentId });
}

export function manageResidentMemoryTags(storage, residentId, memoryId, action, tags = []) {
  let db;
  let memory;
  let normalized;
  try {
    db = dbOf(storage);
    memory = getMemory(storage, memoryId, residentId);
    if (!memory) throw new Error(RESIDENT_MEMORY_NOT_FOUND_MESSAGE);
    if (!['add', 'remove', 'list'].includes(action)) throw new TypeError('Tag action must be add, remove, or list');
    if (action === 'list') return listResidentMemoryTags(storage, residentId, memoryId);
    if (!Array.isArray(tags) || tags.length < 1 || tags.length > 20) throw new TypeError('Supply 1-20 tags');
    normalized = [...new Set(tags.map(tag => {
      if (typeof tag !== 'string') throw new TypeError('Tags must be strings');
      const name = tag.trim().toLocaleLowerCase().normalize('NFKC');
      if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name)) throw new TypeError('Tags must be 1-40 characters using letters, numbers, dots, underscores, or hyphens');
      return name;
    }))];
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    for (const name of normalized) {
      if (action === 'add') {
        db.prepare(
          'INSERT OR IGNORE INTO memory_tags (id, resident_id, name, normalized_name) VALUES (:id, :resident_id, :name, :normalized)'
        ).run({ ':id': randomUUID(), ':resident_id': residentId, ':name': name, ':normalized': name });
        db.prepare(
          'INSERT OR IGNORE INTO memory_tag_assignments (resident_id, memory_id, tag_id) ' +
          'SELECT :resident_id, :memory_id, id FROM memory_tags WHERE resident_id = :resident_id AND normalized_name = :normalized'
        ).run({ ':resident_id': residentId, ':memory_id': memoryId, ':normalized': name });
      } else {
        db.prepare(
          'DELETE FROM memory_tag_assignments WHERE resident_id = :resident_id AND memory_id = :memory_id ' +
          'AND tag_id IN (SELECT id FROM memory_tags WHERE resident_id = :resident_id AND normalized_name = :normalized)'
        ).run({ ':resident_id': residentId, ':memory_id': memoryId, ':normalized': name });
        db.prepare(
          'DELETE FROM memory_tags WHERE resident_id = :resident_id AND normalized_name = :normalized ' +
          'AND NOT EXISTS (SELECT 1 FROM memory_tag_assignments a WHERE a.tag_id = memory_tags.id)'
        ).run({ ':resident_id': residentId, ':normalized': name });
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    rollbackOrMarkNotExecuted(db, error);
  }
  return listResidentMemoryTags(storage, residentId, memoryId);
}

export function createResidentMemoryLink(storage, residentId, input = {}, {
  createdBy = 'resident',
  turnId = null,
  callId = null,
} = {}) {
  const db = dbOf(storage);
  const hasReceiptContext = turnId !== null || callId !== null;
  if (hasReceiptContext &&
      (typeof turnId !== 'string' || !turnId.trim() ||
       typeof callId !== 'string' || !callId.trim())) {
    throw markNotExecuted(new TypeError('Both the native House turn ID and tool call ID are required for a memory-link receipt'));
  }

  if (hasReceiptContext) {
    if (typeof storage.getMemoryLinkToolCallEffectReceipt !== 'function') {
      throw markNotExecuted(new Error('House cannot safely link memories without a durable native-call effect receipt'));
    }
    const priorReceipt = storage.getMemoryLinkToolCallEffectReceipt(turnId, callId);
    if (priorReceipt) {
      if (priorReceipt.resident_id !== residentId ||
          priorReceipt.capability !== 'house_link_memories' ||
          !sameTopLevelRecord(priorReceipt.effect?.requested_arguments, input) ||
          priorReceipt.link_id !== priorReceipt.effect?.link_id) {
        throw markNotExecuted(new Error('This native memory-link call already has a different durable effect receipt'));
      }
      return listResidentMemoryLinks(storage, residentId, input.source_memory_id);
    }
  }

  const sourceId = input.source_memory_id;
  const targetId = input.target_memory_id;
  const relation = input.relation;
  let source;
  let target;
  let evidenceIds;
  let notes;
  let confidence;
  try {
    if (typeof sourceId !== 'string' || typeof targetId !== 'string' || sourceId === targetId) {
      throw new TypeError('Two different memory IDs are required');
    }
    if (!MEMORY_RELATIONS.has(relation)) throw new TypeError('Unsupported memory relationship');
    source = getMemory(storage, sourceId, residentId);
    target = getMemory(storage, targetId, residentId);
    if (!source || !target) throw new Error('Both memories must exist and belong to this resident');
    evidenceIds = input.evidence_ids === undefined
      ? [] : validateResidentExperienceIds(storage, residentId, input.evidence_ids);
    const evidenceRequired = new Set(['supports', 'contradicts', 'derived_from', 'refines', 'supersedes', 'caused_by', 'corroborates']);
    if (evidenceRequired.has(relation) && evidenceIds.length === 0) {
      throw new TypeError('This relationship type requires at least one verified resident-owned experience evidence ID');
    }
    notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : '';
    confidence = input.confidence === undefined ? 1 : Number(input.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new TypeError('Confidence must be between 0 and 1');
    }
    if (hasReceiptContext) assertExecutingMemoryLinkCall(storage, residentId, input, turnId, callId);
  } catch (error) {
    throw markNotExecuted(error);
  }

  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    // Recheck both the journal identity and resident-owned records under the
    // same write lock as the link and receipt.
    if (hasReceiptContext) assertExecutingMemoryLinkCall(storage, residentId, input, turnId, callId);
    source = getMemory(storage, sourceId, residentId);
    target = getMemory(storage, targetId, residentId);
    if (!source || !target) throw new Error('Both memories must exist and belong to this resident');

    const inserted = db.prepare(
      'INSERT OR IGNORE INTO memory_links ' +
      '(id, resident_id, source_memory_id, target_memory_id, relation, confidence, evidence_ids, notes, created_by) ' +
      'VALUES (:id, :resident_id, :source_id, :target_id, :relation, :confidence, :evidence, :notes, :created_by)'
    ).run({
      ':id': randomUUID(), ':resident_id': residentId, ':source_id': sourceId, ':target_id': targetId,
      ':relation': relation, ':confidence': confidence, ':evidence': JSON.stringify(evidenceIds),
      ':notes': notes, ':created_by': createdBy,
    });
    if (relation === 'supersedes' && target.status !== 'superseded') {
      setMemoryStatusInTransaction(db, target, 'superseded', notes || ('Superseded by memory ' + sourceId), createdBy);
    }

    if (hasReceiptContext) {
      const link = db.prepare(
        'SELECT id FROM memory_links WHERE resident_id = :resident_id AND ' +
        'source_memory_id = :source_id AND target_memory_id = :target_id AND relation = :relation'
      ).get({
        ':resident_id': residentId, ':source_id': sourceId,
        ':target_id': targetId, ':relation': relation,
      });
      if (!link) throw new Error('Memory-link transaction did not produce a durable relationship record');
      const effect = {
        version: 1,
        link_id: link.id,
        requested_arguments: { ...input },
        inserted: Number(inserted.changes) > 0,
      };
      db.prepare(
        'INSERT INTO house_memory_link_effect_receipts ' +
        '(turn_id, call_id, resident_id, capability, link_id, effect_json) ' +
        'VALUES (:turn_id, :call_id, :resident_id, \'house_link_memories\', :link_id, :effect_json)'
      ).run({
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
        ':link_id': link.id,
        ':effect_json': JSON.stringify(effect),
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    let rollbackConfirmed = false;
    try {
      db.exec('ROLLBACK');
      rollbackConfirmed = true;
    } catch {}
    if (rollbackConfirmed) markNotExecuted(error);
    throw error;
  }
  return listResidentMemoryLinks(storage, residentId, sourceId);
}

export function listResidentMemoryLinks(storage, residentId, memoryId = null) {
  const db = dbOf(storage);
  const where = memoryId ? 'AND (l.source_memory_id = :memory_id OR l.target_memory_id = :memory_id)' : '';
  const params = memoryId ? { ':resident_id': residentId, ':memory_id': memoryId } : { ':resident_id': residentId };
  return db.prepare(
    'SELECT l.id, l.source_memory_id, l.target_memory_id, l.relation, l.confidence, ' +
    'l.evidence_ids, l.notes, l.status, l.created_by, datetime(l.created_at) AS created_at, ' +
    's.content AS source_content, s.status AS source_status, ' +
    't.content AS target_content, t.status AS target_status ' +
    'FROM memory_links l JOIN memories s ON s.id = l.source_memory_id ' +
    'JOIN memories t ON t.id = l.target_memory_id ' +
    'WHERE l.resident_id = :resident_id ' + where +
    ' ORDER BY l.created_at DESC LIMIT 500'
  ).all(params).map(row => ({ ...row, evidence_ids: JSON.parse(row.evidence_ids) }));
}


export function getMemoryDreamingCursor(storage, residentId) {
  return dbOf(storage).prepare(
    'SELECT resident_id, last_event_at, last_event_id, datetime(updated_at) AS updated_at ' +
    'FROM memory_dreaming_cursors WHERE resident_id = :resident_id'
  ).get({ ':resident_id': residentId }) || null;
}

export function startMemoryDreamingRun(storage, {
  id, residentId, trigger, events = [],
} = {}) {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('Dreaming run ID is required');
  if (!['manual', 'scheduled'].includes(trigger)) throw new TypeError('Unsupported Dreaming trigger');
  const ordered = Array.isArray(events) ? events : [];
  const first = ordered[0] || null;
  const last = ordered.at(-1) || null;
  dbOf(storage).prepare(
    'INSERT INTO memory_dreaming_runs ' +
    '(id, resident_id, trigger, status, source_count, first_event_at, last_event_at, last_event_id) ' +
    'VALUES (:id, :resident_id, :trigger, :status, :source_count, :first_event_at, :last_event_at, :last_event_id)'
  ).run({
    ':id': id, ':resident_id': residentId, ':trigger': trigger, ':status': 'started',
    ':source_count': ordered.length, ':first_event_at': first?.occurred_at || null,
    ':last_event_at': last?.occurred_at || null, ':last_event_id': last?.id || null,
  });
  return { id, resident_id: residentId, trigger, status: 'started', source_count: ordered.length };
}

export function finishMemoryDreamingRun(storage, {
  id, residentId, status, events = [], stageResults = [], error = null, timelineTruncated = false,
} = {}) {
  if (!['completed', 'partial', 'failed', 'cancelled'].includes(status)) {
    throw new TypeError('Unsupported Dreaming run outcome');
  }
  const db = dbOf(storage);
  const ordered = Array.isArray(events) ? events : [];
  const last = ordered.at(-1) || null;
  const stages = JSON.stringify({
    stages: Array.isArray(stageResults) ? stageResults : [],
    timeline_truncated: Boolean(timelineTruncated),
  });
  db.exec('BEGIN IMMEDIATE');
  try {
    const update = db.prepare(
      'UPDATE memory_dreaming_runs SET status = :status, stage_results = :stages, error = :error, ' +
      'finished_at = CURRENT_TIMESTAMP WHERE id = :id AND resident_id = :resident_id AND status = :started'
    ).run({
      ':status': status, ':stages': stages,
      ':error': typeof error === 'string' && error.trim() ? error.slice(0, 4000) : null,
      ':id': id, ':resident_id': residentId, ':started': 'started',
    });
    if (Number(update.changes) !== 1) throw new Error('Dreaming run was not in the started state');
    if (status === 'completed' && last?.occurred_at && last?.id) {
      db.prepare(
        'INSERT INTO memory_dreaming_cursors (resident_id, last_event_at, last_event_id, updated_at) ' +
        'VALUES (:resident_id, :event_at, :event_id, CURRENT_TIMESTAMP) ' +
        'ON CONFLICT(resident_id) DO UPDATE SET ' +
        'last_event_at = excluded.last_event_at, last_event_id = excluded.last_event_id, updated_at = CURRENT_TIMESTAMP ' +
        'WHERE excluded.last_event_at > memory_dreaming_cursors.last_event_at OR ' +
        '(excluded.last_event_at = memory_dreaming_cursors.last_event_at AND excluded.last_event_id > memory_dreaming_cursors.last_event_id)'
      ).run({
        ':resident_id': residentId, ':event_at': last.occurred_at, ':event_id': last.id,
      });
    }
    db.exec('COMMIT');
  } catch (cause) {
    try { db.exec('ROLLBACK'); } catch {}
    throw cause;
  }
  return db.prepare(
    'SELECT id, resident_id, trigger, status, source_count, first_event_at, last_event_at, last_event_id, ' +
    'stage_results, error, datetime(started_at) AS started_at, datetime(finished_at) AS finished_at ' +
    'FROM memory_dreaming_runs WHERE id = :id AND resident_id = :resident_id'
  ).get({ ':id': id, ':resident_id': residentId });
}

export function listMemoryDreamingRuns(storage, residentId, limit = 20) {
  const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 20;
  return dbOf(storage).prepare(
    'SELECT id, trigger, status, source_count, first_event_at, last_event_at, last_event_id, ' +
    'stage_results, error, datetime(started_at) AS started_at, datetime(finished_at) AS finished_at ' +
    'FROM memory_dreaming_runs WHERE resident_id = :resident_id ' +
    'ORDER BY started_at DESC LIMIT :limit'
  ).all({ ':resident_id': residentId, ':limit': safeLimit }).map(row => ({
    ...row,
    stage_results: JSON.parse(row.stage_results),
  }));
}


export function retractResidentMemoryLink(storage, residentId, linkId, reason, {
  createdBy = 'resident',
} = {}) {
  let db;
  let link;
  try {
    if (typeof linkId !== 'string' || !linkId.trim()) throw new TypeError('link_id is required');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
      throw new TypeError('A relationship retraction reason of 1-2000 characters is required');
    }
    db = dbOf(storage);
    link = db.prepare(
      'SELECT * FROM memory_links WHERE id = :id AND resident_id = :resident_id'
    ).get({ ':id': linkId, ':resident_id': residentId });
    if (!link) throw new Error('Memory relationship not found');
    if (link.status === 'retracted') return listResidentMemoryLinks(storage, residentId, link.source_memory_id);
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw markNotExecuted(error);
  }
  try {
    const nextNotes = [link.notes, 'Retracted: ' + reason.trim()].filter(Boolean).join('\n').slice(0, 4000);
    db.prepare(
      'UPDATE memory_links SET status = :status, notes = :notes, updated_at = CURRENT_TIMESTAMP ' +
      'WHERE id = :id AND resident_id = :resident_id AND status = :current_status'
    ).run({
      ':status': 'retracted', ':notes': nextNotes,
      ':id': linkId, ':resident_id': residentId, ':current_status': link.status,
    });
    if (link.relation === 'supersedes') {
      const stillSuperseded = db.prepare(
        "SELECT 1 FROM memory_links WHERE resident_id = :resident_id " +
        "AND target_memory_id = :target_id AND relation = 'supersedes' AND status = 'active' LIMIT 1"
      ).get({ ':resident_id': residentId, ':target_id': link.target_memory_id });
      if (!stillSuperseded) {
        const target = getMemory(storage, link.target_memory_id, residentId);
        if (target?.status === 'superseded') {
          setMemoryStatusInTransaction(
            db, target, 'active',
            'The active superseding relationship was retracted: ' + reason.trim(),
            createdBy,
          );
        }
      }
    }
    db.exec('COMMIT');
  } catch (cause) {
    rollbackOrMarkNotExecuted(db, cause);
  }
  return listResidentMemoryLinks(storage, residentId, link.source_memory_id);
}

export const MEMORY_RELATION_TYPES = Object.freeze([...MEMORY_RELATIONS]);
