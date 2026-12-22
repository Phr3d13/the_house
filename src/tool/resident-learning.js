/**
 * Resident-scoped access to House's native capability journal and evidence-backed
 * learning records. Journal facts and resident interpretations remain distinct.
 */
import { randomUUID } from 'node:crypto';

const TOOL_STATUSES = new Set([
  'requested', 'executing', 'succeeded', 'failed', 'not_executed', 'uncertain',
]);
const TURN_STATUSES = new Set(['pending', 'running', 'completed', 'failed', 'interrupted', 'cancelled']);
const ASSESSMENTS = new Set(['helpful', 'partially_helpful', 'unhelpful', 'inconclusive']);
const SECRET_FIELD = /(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|authorization|cookie|credential|private[_-]?key)/i;

function markNotExecuted(error) {
  if (error && typeof error === 'object') error.not_executed = true;
  return error;
}

function requireStorage(storage) {
  if (!storage?.db?.prepare || typeof storage.getConversationTurnToolCall !== 'function') {
    throw markNotExecuted(new TypeError('Initialized House storage with the native tool journal is required'));
  }
}

function boundedText(value, maxLength = 2000) {
  if (typeof value !== 'string') return value;
  const scrubbed = value
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=:-]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '[REDACTED]')
    .replace(/([?&](?:token|access_token|api_key|key|password)=)[^&#\s]+/gi, '$1[REDACTED]');
  return scrubbed.length > maxLength
    ? { _house_value_truncated: true, preview: scrubbed.slice(0, maxLength) }
    : scrubbed;
}

function safeJournalValue(value, depth = 0) {
  if (typeof value === 'string') return boundedText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[nested value omitted: depth limit]';
  if (Array.isArray(value)) {
    const values = value.slice(0, 20).map(item => safeJournalValue(item, depth + 1));
    if (value.length > 20) values.push({ _house_items_omitted: value.length - 20 });
    return values;
  }
  const entries = Object.entries(value);
  const result = {};
  for (const [key, item] of entries.slice(0, 40)) {
    result[key] = SECRET_FIELD.test(key) ? '[REDACTED]' : safeJournalValue(item, depth + 1);
  }
  if (entries.length > 40) result._house_keys_omitted = entries.length - 40;
  return result;
}

function normalizeFilters(args = {}) {
  const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(args.limit, 50)) : 20;
  const offset = Number.isInteger(args.offset) ? Math.max(0, Math.min(args.offset, 1000000)) : 0;
  if (args.capability !== undefined &&
      (typeof args.capability !== 'string' || !args.capability.trim() || args.capability.length > 128)) {
    throw new TypeError('capability must be non-empty text of at most 128 characters');
  }
  if (args.status !== undefined && args.status !== 'awaiting_approval' && !TOOL_STATUSES.has(args.status)) {
    throw new TypeError('Unsupported native tool journal status filter');
  }
  if (args.turn_status !== undefined && !TURN_STATUSES.has(args.turn_status)) {
    throw new TypeError('Unsupported House turn status filter');
  }
  return { limit, offset, capability: args.capability?.trim() || null,
    status: args.status || null, turn_status: args.turn_status || null };
}

export function listResidentToolHistory(storage, residentId, args = {}) {
  requireStorage(storage);
  if (typeof residentId !== 'string' || !residentId.trim()) throw new TypeError('Resident ID is required');
  const { limit, offset, capability, status, turn_status } = normalizeFilters(args);
  const conditions = ['t.resident_id = :resident_id'];
  const params = { ':resident_id': residentId };
  if (capability) {
    conditions.push('c.capability = :capability');
    params[':capability'] = capability;
  }
  if (status === 'awaiting_approval') {
    conditions.push('c.awaiting_approval = 1');
  } else if (status === 'requested') {
    conditions.push("c.status = 'requested' AND c.awaiting_approval = 0");
  } else if (status) {
    conditions.push('c.status = :status');
    params[':status'] = status;
  }
  if (turn_status) {
    conditions.push('t.status = :turn_status');
    params[':turn_status'] = turn_status;
  }
  const where = conditions.join(' AND ');
  const total = Number(storage.db.prepare(
    'SELECT COUNT(*) AS total FROM conversation_turn_tool_calls c ' +
    'JOIN conversation_turns t ON t.id = c.turn_id WHERE ' + where
  ).get(params)?.total || 0);
  const rows = storage.db.prepare(
    `SELECT c.turn_id, c.call_id, c.capability,
            CASE WHEN c.awaiting_approval = 1 THEN 'awaiting_approval' ELSE c.status END AS status,
            c.created_at, c.started_at, c.finished_at,
            CASE WHEN c.started_at IS NOT NULL AND c.finished_at IS NOT NULL
              THEN MAX(0, CAST((julianday(c.finished_at) - julianday(c.started_at)) * 86400000 AS INTEGER))
              ELSE NULL END AS duration_ms,
            t.status AS turn_status, t.conversation_id, v.kind AS conversation_kind
       FROM conversation_turn_tool_calls c
       JOIN conversation_turns t ON t.id = c.turn_id
       LEFT JOIN conversations v ON v.id = t.conversation_id
      WHERE ${where}
      ORDER BY c.created_at DESC, c.rowid DESC
      LIMIT :limit OFFSET :offset`
  ).all({ ...params, ':limit': limit + 1, ':offset': offset });
  const hasMore = rows.length > limit;
  return {
    calls: rows.slice(0, limit),
    limit, offset, total,
    has_more: hasMore,
    next_offset: hasMore ? offset + limit : null,
    coverage: 'native_house_text_journal',
    note: 'This is the native House-text capability journal, not a complete history of legacy or activity-only tool paths. A recorded call is not proof that the larger task succeeded.',
    status_semantics: {
      requested: 'House recorded the call request; execution had not begun.',
      awaiting_approval: 'The call is waiting for approval; do not treat it as executed.',
      executing: 'The capability executor had started; a terminal turn may require forensic inspection.',
      succeeded: 'The capability executor returned success; this does not establish that its result was useful or that the task succeeded.',
      failed: 'The capability executor returned failure; this alone does not prove that no partial external effect occurred.',
      not_executed: 'House recorded that execution did not begin.',
      uncertain: 'House cannot establish the capability outcome from the journal.',
    },
  };
}

export function toolCallEvidenceId(turnId, callId) {
  if (typeof turnId !== 'string' || !turnId.trim() ||
      typeof callId !== 'string' || !callId.trim()) {
    throw new TypeError('A House turn ID and exact tool call ID are required');
  }
  return `tool_call:${turnId}/${callId}`;
}

export function readResidentToolCall(storage, residentId, turnId, callId) {
  requireStorage(storage);
  if (typeof turnId !== 'string' || !turnId.trim() ||
      typeof callId !== 'string' || !callId.trim()) {
    throw new TypeError('A House turn ID and exact tool call ID are required');
  }
  const turn = storage.getConversationTurn(turnId);
  if (!turn || turn.resident_id !== residentId) return null;
  const call = storage.getConversationTurnToolCall(turnId, callId);
  if (!call) return null;
  return {
    turn_id: turn.id,
    turn_status: turn.status,
    conversation_id: turn.conversation_id,
    call_id: call.call_id,
    capability: call.capability,
    status: call.awaiting_approval ? 'awaiting_approval' : call.status,
    created_at: call.created_at || null,
    started_at: call.started_at || null,
    finished_at: call.finished_at || null,
    duration_ms: call.started_at && call.finished_at
      ? Math.max(0, Date.parse(call.finished_at) - Date.parse(call.started_at))
      : null,
    arguments: safeJournalValue(call.arguments),
    result: safeJournalValue(call.result),
    error: safeJournalValue(call.error),
    journal_result_is_preview: call.result?._house_journal_truncated === true,
    evidence_id: toolCallEvidenceId(turnId, callId),
    evidence_source: 'House native capability journal',
    interpretation_guidance: [
      'The journal records what House observed at the capability boundary.',
      'A succeeded call means the executor returned success, not that the result was useful or the overall task was completed.',
      'A failed call does not by itself prove that no partial external effect occurred.',
      'A journal-truncated result is a preview, not the complete original payload.',
    ],
  };
}

export function recordResidentToolLearning(storage, residentId, args = {}, provenance = {}) {
  requireStorage(storage);
  if (typeof args.turn_id !== 'string' || !args.turn_id.trim() ||
      typeof args.call_id !== 'string' || !args.call_id.trim()) {
    throw markNotExecuted(new TypeError('An exact turn_id and call_id are required'));
  }
  if (!ASSESSMENTS.has(args.assessment)) {
    throw markNotExecuted(new TypeError('assessment must be helpful, partially_helpful, unhelpful, or inconclusive'));
  }
  const context = typeof args.context === 'string' ? args.context.trim() : '';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const takeaway = typeof args.takeaway === 'string' ? args.takeaway.trim() : '';
  if (!context || context.length > 1000) throw markNotExecuted(new TypeError('context must contain 1-1000 characters'));
  if (!reason || reason.length > 2000) throw markNotExecuted(new TypeError('reason must contain 1-2000 characters'));
  if (!takeaway || takeaway.length > 2000) throw markNotExecuted(new TypeError('takeaway must contain 1-2000 characters'));

  let detail;
  try { detail = readResidentToolCall(storage, residentId, args.turn_id, args.call_id); }
  catch (error) { throw markNotExecuted(error); }
  if (!detail) throw markNotExecuted(new Error('The exact native tool call was not found in this resident\'s own turn history'));
  if (detail.status === 'executing') throw markNotExecuted(new Error('Do not assess a tool call while it is still executing'));
  if (!['succeeded', 'failed'].includes(detail.status) && args.assessment !== 'inconclusive') {
    throw markNotExecuted(new Error('A non-terminal, not-executed, or uncertain call may only receive an inconclusive assessment'));
  }
  const evidenceId = detail.evidence_id;
  const db = storage.db;
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) { throw markNotExecuted(error); }
  try {
    const existing = db.prepare(
      `SELECT id, type, content, metadata, status, revision,
              datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
         FROM memories m
        WHERE m.resident_id = :resident_id
          AND json_extract(m.metadata, '$.source') = 'resident-tool-learning'
          AND m.status = 'active'
          AND EXISTS (
            SELECT 1 FROM json_each(m.metadata, '$.source_experience_ids') source
            WHERE source.value = :evidence_id
          )
        ORDER BY m.created_at DESC LIMIT 1`
    ).get({ ':resident_id': residentId, ':evidence_id': evidenceId });
    if (existing) {
      db.exec('COMMIT');
      return {
        saved: false,
        duplicate: true,
        memory: { ...existing, metadata: JSON.parse(existing.metadata) },
        note: 'An active assessment for this exact call already exists. Update, dispute, or archive it before recording a replacement.',
      };
    }

    const recordedAt = new Date().toISOString();
    const content = `Tool-learning assessment (${args.assessment}) for ${detail.capability}: ${takeaway}`;
    const memory = storage.createMemory({
      id: randomUUID(),
      resident_id: residentId,
      type: 'working_note',
      content,
      metadata: {
        source: 'resident-tool-learning',
        knowledge_kind: 'tool_strategy',
        epistemic_status: 'resident_assessment',
        assessment: args.assessment,
        capability: detail.capability,
        journal_status: detail.status,
        turn_id: detail.turn_id,
        call_id: detail.call_id,
        context,
        reason,
        takeaway,
        source_experience_ids: [evidenceId],
        recorded_at: recordedAt,
        version: 1,
        ...(typeof provenance.conversation_id === 'string' ? { conversation_id: provenance.conversation_id } : {}),
      },
    });
    db.exec('COMMIT');
    return {
      saved: true,
      duplicate: false,
      memory,
      evidence_id: evidenceId,
      note: 'This is a resident-authored assessment linked to a House journal record, not a House-verified judgment of task quality.',
    };
  } catch (error) {
    let rollbackConfirmed = false;
    try { db.exec('ROLLBACK'); rollbackConfirmed = true; } catch {}
    if (rollbackConfirmed) markNotExecuted(error);
    throw error;
  }
}
