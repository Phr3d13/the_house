/**
 * Validated semantic continuity snapshot payloads.
 *
 * Snapshots are concise, factual continuity aids. Their schema deliberately
 * has no field for private reasoning, chain-of-thought, credentials, or runtime
 * configuration. Canonical memories, conversations, and work records remain
 * the source of truth.
 */

export const RESIDENT_SNAPSHOT_VERSION = 1;
export const RESIDENT_SNAPSHOT_MAX_BYTES = 64 * 1024;

export const RESIDENT_SNAPSHOT_TRIGGER_TYPES = Object.freeze([
  'decision',
  'discovery',
  'phase_complete',
  'objective_change',
  'blocker',
  'work_slice_complete',
  'interruption',
  'yield',
  'manual',
  'recovery',
]);

const PAYLOAD_FIELDS = Object.freeze({
  objective: { kind: 'text', maxLength: 2000 },
  progress: { kind: 'text', maxLength: 6000 },
  milestones: { kind: 'list', maxItems: 50, maxLength: 1200 },
  findings: { kind: 'list', maxItems: 50, maxLength: 1200 },
  decisions: { kind: 'list', maxItems: 50, maxLength: 1200 },
  approach: { kind: 'text', maxLength: 4000 },
  unresolved_questions: { kind: 'list', maxItems: 50, maxLength: 1200 },
  blockers: { kind: 'list', maxItems: 50, maxLength: 1200 },
  next_action: { kind: 'text', maxLength: 2000 },
});

const SOURCE_REF_FIELDS = Object.freeze([
  'memory_ids',
  'conversation_ids',
  'message_ids',
  'turn_ids',
  'work_run_ids',
  'checkpoint_ids',
  'goal_ids',
  'task_ids',
  'project_ids',
]);

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeText(value, field, maxLength, { optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return null;
  if (typeof value !== 'string') {
    throw new TypeError('Snapshot ' + field + ' must be a string' + (optional ? ' or null' : ''));
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new RangeError('Snapshot ' + field + ' exceeds ' + maxLength + ' characters');
  }
  return normalized || (optional ? null : '');
}

function normalizeStringList(value, field, maxItems, maxLength) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new TypeError('Snapshot ' + field + ' must be an array with at most ' + maxItems + ' entries');
  }
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const normalized = normalizeText(item, field + ' entry', maxLength);
    if (!normalized) throw new TypeError('Snapshot ' + field + ' cannot contain blank entries');
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function normalizeResidentSnapshotPayload(value) {
  if (!isRecord(value)) throw new TypeError('A resident snapshot payload object is required');
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(PAYLOAD_FIELDS, key)) {
      throw new TypeError('Unsupported resident snapshot field: ' + key);
    }
  }

  const payload = {};
  for (const [field, descriptor] of Object.entries(PAYLOAD_FIELDS)) {
    if (descriptor.kind === 'list') {
      payload[field] = normalizeStringList(
        value[field], field, descriptor.maxItems, descriptor.maxLength,
      );
    } else {
      payload[field] = normalizeText(value[field], field, descriptor.maxLength, { optional: true });
    }
  }

  const hasContent = Object.values(payload).some(item =>
    Array.isArray(item) ? item.length > 0 : typeof item === 'string' && item.length > 0,
  );
  if (!hasContent) throw new TypeError('A resident snapshot must contain meaningful continuity information');
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > RESIDENT_SNAPSHOT_MAX_BYTES) {
    throw new RangeError('Resident snapshot payload exceeds the 64 KiB limit');
  }
  return payload;
}

export function normalizeResidentSnapshotSourceRefs(value = {}) {
  if (!isRecord(value)) throw new TypeError('Resident snapshot source references must be an object');
  for (const key of Object.keys(value)) {
    if (!SOURCE_REF_FIELDS.includes(key)) {
      throw new TypeError('Unsupported resident snapshot source reference: ' + key);
    }
  }
  const result = {};
  for (const field of SOURCE_REF_FIELDS) {
    const entries = value[field] ?? [];
    if (!Array.isArray(entries) || entries.length > 256) {
      throw new TypeError('Resident snapshot ' + field + ' must contain at most 256 IDs');
    }
    const seen = new Set();
    result[field] = [];
    for (const item of entries) {
      if (typeof item !== 'string' || !item.trim() || item.length > 256) {
        throw new TypeError('Resident snapshot ' + field + ' contains an invalid ID');
      }
      const id = item.trim();
      if (!seen.has(id)) {
        seen.add(id);
        result[field].push(id);
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 32 * 1024) {
    throw new RangeError('Resident snapshot source references exceed the 32 KiB limit');
  }
  return result;
}

export function normalizeResidentSnapshotInput(input) {
  if (!isRecord(input)) throw new TypeError('A resident snapshot record is required');
  const allowedFields = new Set([
    'resident_id', 'trigger_type', 'trigger_event_id', 'source_event_cursor',
    'source_event_ids', 'source_refs', 'payload',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedFields.has(key)) throw new TypeError('Unsupported resident snapshot record field: ' + key);
  }
  if (typeof input.resident_id !== 'string' || !input.resident_id.trim() || input.resident_id.length > 256) {
    throw new TypeError('A resident ID is required for a snapshot');
  }
  if (!RESIDENT_SNAPSHOT_TRIGGER_TYPES.includes(input.trigger_type)) {
    throw new TypeError('Unsupported resident snapshot trigger type');
  }
  const sourceEventCursor = input.source_event_cursor ?? 0;
  if (!Number.isSafeInteger(sourceEventCursor) || sourceEventCursor < 0) {
    throw new TypeError('Resident snapshot source event cursor must be a non-negative safe integer');
  }

  const sourceEventIds = normalizeStringList(
    input.source_event_ids, 'source_event_ids', 256, 256,
  );
  const triggerEventId = input.trigger_event_id == null
    ? null
    : normalizeText(input.trigger_event_id, 'trigger_event_id', 256);
  if (triggerEventId === '') throw new TypeError('Snapshot trigger_event_id cannot be blank');
  if (triggerEventId && !sourceEventIds.includes(triggerEventId)) {
    throw new TypeError('The trigger event ID must be included in source_event_ids');
  }

  return {
    resident_id: input.resident_id.trim(),
    snapshot_version: RESIDENT_SNAPSHOT_VERSION,
    trigger_type: input.trigger_type,
    trigger_event_id: triggerEventId,
    source_event_cursor: sourceEventCursor,
    source_event_ids: sourceEventIds,
    source_refs: normalizeResidentSnapshotSourceRefs(input.source_refs),
    payload: normalizeResidentSnapshotPayload(input.payload),
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalize(value[key]),
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function canonicalResidentSnapshotJson(value) {
  return canonicalize(value);
}
