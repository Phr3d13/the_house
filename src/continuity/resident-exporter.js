import { createHash, randomUUID } from 'node:crypto';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_FORMAT,
  RESIDENT_STATE_FORMAT_VERSION,
} from './resident-state-contract.js';
import { withStagedReadOnlyHouseDatabase } from './resident-database-scanner.js';

export const SUPPORTED_RESIDENT_EXPORT_SCHEMA_VERSIONS = Object.freeze([
  '1.44.0', '1.45.0', '1.46.0', '1.47.0',
]);

const SAFE_RESIDENT_STATE_KEYS = new Set([
  'personality', 'background', 'interests', 'preferences',
  'communication_style', 'values', 'identity', 'biography', 'bio', 'style',
]);
const SENSITIVE_KEY = /(?:__proto__|prototype|constructor|system.?prompt|api.?key|access.?token|refresh.?token|password|secret|credential|authorization|cookie|session|runtime.?id|worker.?token|endpoint|base.?url|filesystem|directory.?path)/i;
const MAX_SELECTED_RESIDENTS = 1000;
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024;

// Explicit projections mirror the import contract. Never serialize arbitrary rows.
const COLUMNS = Object.freeze({
  residents: ['id','name','system_prompt','state','created_at'],
  memories: ['id','resident_id','type','content','metadata','created_at','status','revision','updated_at'],
  memory_revisions: ['id','memory_id','resident_id','revision','type','content','metadata','status','change_kind','change_reason','evidence_ids','created_by','created_at'],
  memory_tags: ['id','resident_id','name','normalized_name','created_at'],
  memory_tag_assignments: ['resident_id','memory_id','tag_id','assigned_at'],
  memory_links: ['id','resident_id','source_memory_id','target_memory_id','relation','confidence','evidence_ids','notes','status','created_by','created_at','updated_at'],
  conversations: ['id','resident_id','summary','created_at','kind','updated_at'],
  conversation_messages: ['id','conversation_id','role','content','metadata','created_at'],
  conversation_turns: ['id','resident_id','conversation_id','user_message_id','status','error','assistant_message_id','created_at','started_at','finished_at','updated_at'],
  conversation_message_attachments: ['id','message_id','mime_type','byte_size','data','created_at'],
  house_conversation_participants: ['conversation_id','participant_kind','participant_id','role','joined_at','status'],
  house_goals: ['id','resident_id','title','description','status','priority','rationale','review_at','created_at','updated_at'],
  house_tasks: ['id','resident_id','goal_id','title','description','status','priority','due_at','next_action','provenance','created_at','updated_at'],
  house_projects: ['id','owner_resident_id','title','description','status','shared_context','created_at','updated_at'],
  house_project_members: ['project_id','resident_id','role','joined_at'],
  house_agency_activity: ['id','resident_id','goal_id','task_id','activity_type','status','summary','details','created_at'],
  house_work_runs: ['id','resident_id','conversation_id','title','objective','status','max_duration_ms','slice_timeout_ms','started_at','deadline_at','completed_slices','next_action','last_checkpoint_id','source_turn_id','last_turn_id','error','created_at','updated_at','finished_at','archived_at'],
  house_work_checkpoints: ['id','resident_id','goal_id','task_id','conversation_id','intent','completed_steps','findings','unresolved_questions','next_action','status','created_at','updated_at','work_item_id','checkpoint_version','source_event_ids','work_run_id','origin','created_by','source_turn_id'],
  house_work_run_interjections: ['id','run_id','resident_id','content','status','delivered_turn_id','created_at','delivered_at'],
  house_relationships: ['id','resident_a_id','resident_b_id','relationship_type','status','context','created_at','updated_at'],
  house_shared_conversations: ['id','title','created_by_resident_id','status','created_at','updated_at'],
  house_shared_conversation_members: ['conversation_id','resident_id','role','joined_at'],
  house_shared_messages: ['id','conversation_id','sender_resident_id','content','metadata','created_at'],
});

export class ResidentExportError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ResidentExportError';
    this.code = code;
    this.details = details;
  }
}
function fail(code, message, details) { throw new ResidentExportError(code, message, details); }
function quote(value) { return '"' + String(value).replaceAll('"', '""') + '"'; }
function tableSet(names) { return new Set(names.map(name => name.toLowerCase())); }
function columnsFor(db, table) {
  return new Set(db.prepare('PRAGMA table_info(' + quote(table) + ')').all().map(row => row.name));
}
function rows(db, table, where, params, allowedColumns = COLUMNS[table]) {
  const actual = columnsFor(db, table);
  const selected = allowedColumns.filter(column => actual.has(column));
  if (!selected.length) return [];
  return db.prepare('SELECT ' + selected.map(quote).join(', ') + ' FROM ' + quote(table) + ' WHERE ' + where)
    .all(...params);
}
function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}
function sanitize(value, depth = 0) {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.slice(0, 5000).map(item => sanitize(item, depth + 1));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') return value.slice(0, 100000);
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  const out = Object.create(null);
  for (const [key, item] of Object.entries(value)) if (!SENSITIVE_KEY.test(key)) out[key] = sanitize(item, depth + 1);
  return out;
}
function sanitizeJson(value, fallback = {}) {
  return JSON.stringify(sanitize(typeof value === 'string' ? parseObject(value) : (value ?? fallback)));
}
function projectResident(row) {
  const state = parseObject(row.state);
  const safeState = {};
  for (const key of SAFE_RESIDENT_STATE_KEYS) if (Object.hasOwn(state, key)) safeState[key] = sanitize(state[key]);
  return { id: row.id, name: row.name, system_prompt: row.system_prompt, state: JSON.stringify(safeState), created_at: row.created_at };
}
function addRows(target, source, ids, ownerColumn) {
  if (!ids.size) return;
  const list = [...ids];
  const marks = list.map(() => '?').join(',');
  target.push(...rows(source, target.table, quote(ownerColumn) + ' IN (' + marks + ')', list));
}
function uniqueRows(items, key) {
  const seen = new Set();
  return items.filter(item => { const id = key(item); if (seen.has(id)) return false; seen.add(id); return true; });
}

/**
 * Build the portable, typed resident export payload from a read-only staged
 * House database. Binary attachment bytes are returned separately as assets;
 * the manifest contains only SHA-256 references to those assets.
 */
export async function exportResidentsFromHouseDatabaseFile(databasePath, selectedResidentIds) {
  if (!Array.isArray(selectedResidentIds) || selectedResidentIds.length < 1 ||
      selectedResidentIds.length > MAX_SELECTED_RESIDENTS ||
      selectedResidentIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 256) ||
      new Set(selectedResidentIds).size !== selectedResidentIds.length) {
    fail('INVALID_EXPORT_SELECTION', 'Select between 1 and 1000 unique resident IDs.');
  }
  const selected = new Set(selectedResidentIds);
  return withStagedReadOnlyHouseDatabase(databasePath, async source => {
    if (!source.integrity?.ok) fail('SOURCE_INTEGRITY_FAILED', 'SQLite integrity checks must pass before residents can be exported.');
    if (!SUPPORTED_RESIDENT_EXPORT_SCHEMA_VERSIONS.includes(source.schemaVersion)) {
      fail('UNSUPPORTED_SOURCE_SCHEMA', 'This exporter supports House schemas ' + SUPPORTED_RESIDENT_EXPORT_SCHEMA_VERSIONS.join(', ') + '.', {
        source_schema_version: source.schemaVersion || null,
      });
    }
    const present = tableSet(source.tableNames);
    const missingTables = Object.values(RESIDENT_STATE_EXPORT_COLLECTIONS).flat().filter(table => !present.has(table.toLowerCase()));
    if (missingTables.length) fail('SOURCE_EXPORT_COLLECTIONS_INCOMPLETE', 'The source database is missing required resident export collections.', { missing_tables: missingTables });

    const residents = rows(source.db, 'residents', 'id IN (' + [...selected].map(() => '?').join(',') + ')', [...selected]);
    if (residents.length !== selected.size) {
      const found = new Set(residents.map(row => row.id));
      fail('EXPORT_RESIDENT_NOT_FOUND', 'One or more selected residents no longer exist.', { missing_resident_ids: [...selected].filter(id => !found.has(id)) });
    }
    const residentIds = new Set(residents.map(row => row.id));
    const collections = Object.fromEntries(Object.keys(RESIDENT_STATE_EXPORT_COLLECTIONS).map(name => [name, {}]));
    const result = {};
    for (const table of Object.values(RESIDENT_STATE_EXPORT_COLLECTIONS).flat()) result[table] = [];
    result.residents = residents.map(projectResident);

    const residentOwned = [
      'memories','memory_revisions','memory_tags','memory_tag_assignments','memory_links',
      'house_goals','house_tasks','house_agency_activity','house_work_runs','house_work_checkpoints','house_work_run_interjections',
    ];
    for (const table of residentOwned) {
      const col = columnsFor(source.db, table);
      const owner = col.has('resident_id') ? 'resident_id' : null;
      if (owner) result[table] = rows(source.db, table, quote(owner) + ' IN (' + [...residentIds].map(() => '?').join(',') + ')' + (table === 'house_work_run_interjections' ? ' AND status = ?' : ''), table === 'house_work_run_interjections' ? [...residentIds, 'delivered'] : [...residentIds]);
    }

    // Projects travel only when their owner is selected; membership is restricted
    // to selected residents, so an unselected resident's identity is not disclosed.
    result.house_projects = rows(source.db, 'house_projects',
      'owner_resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')', [...residentIds]);
    const projectIds = new Set(result.house_projects.map(row => row.id));
    if (projectIds.size) result.house_project_members = rows(source.db, 'house_project_members',
      'project_id IN (' + [...projectIds].map(() => '?').join(',') + ') AND resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')',
      [...projectIds, ...residentIds]);

    // Conversation transcripts are included only for selected residents. System
    // messages and human account identities are intentionally omitted.
    result.conversations = rows(source.db, 'conversations',
      'resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')', [...residentIds])
      .map(row => ({ id: row.id, resident_id: row.resident_id, summary: row.summary, created_at: row.created_at, kind: row.kind === 'autonomy' ? 'autonomy' : 'chat', updated_at: row.updated_at }));
    const conversationIds = new Set(result.conversations.map(row => row.id));
    if (conversationIds.size) {
      result.conversation_messages = rows(source.db, 'conversation_messages',
        'conversation_id IN (' + [...conversationIds].map(() => '?').join(',') + ') AND role <> ?', [...conversationIds, 'system'])
        .map(row => ({ ...row, metadata: row.metadata ? sanitizeJson(row.metadata, null) : null }));
      result.conversation_turns = rows(source.db, 'conversation_turns',
        'conversation_id IN (' + [...conversationIds].map(() => '?').join(',') + ')', [...conversationIds])
        .map(row => ({ id: row.id, resident_id: row.resident_id, conversation_id: row.conversation_id, user_message_id: row.user_message_id, status: ['pending','running'].includes(row.status) ? 'interrupted' : row.status, error: ['pending','running'].includes(row.status) ? 'Source turn was active during export; preserved as historical interrupted work.' : row.error, assistant_message_id: row.assistant_message_id, created_at: row.created_at, started_at: row.started_at, finished_at: row.finished_at, updated_at: row.updated_at }));
      const messageIds = new Set(result.conversation_messages.map(row => row.id));
      if (messageIds.size) result.conversation_message_attachments = rows(source.db, 'conversation_message_attachments',
        'message_id IN (' + [...messageIds].map(() => '?').join(',') + ')', [...messageIds]);
      result.house_conversation_participants = rows(source.db, 'house_conversation_participants',
        'conversation_id IN (' + [...conversationIds].map(() => '?').join(',') + ') AND participant_kind = ? AND participant_id IN (' + [...residentIds].map(() => '?').join(',') + ')',
        [...conversationIds, 'resident', ...residentIds]);
    }

    result.house_relationships = rows(source.db, 'house_relationships',
      'resident_a_id IN (' + [...residentIds].map(() => '?').join(',') + ') AND resident_b_id IN (' + [...residentIds].map(() => '?').join(',') + ')',
      [...residentIds, ...residentIds]);
    const memberSharedRows = rows(source.db, 'house_shared_conversation_members',
      'resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')', [...residentIds]);
    const sharedCandidateIds = new Set(memberSharedRows.map(row => row.conversation_id));
    result.house_shared_conversations = rows(source.db, 'house_shared_conversations',
      'created_by_resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')' +
      (sharedCandidateIds.size ? ' OR id IN (' + [...sharedCandidateIds].map(() => '?').join(',') + ')' : ''),
      [...residentIds, ...sharedCandidateIds]);
    const sharedIds = new Set(result.house_shared_conversations.map(row => row.id));
    if (sharedIds.size) {
      result.house_shared_conversation_members = rows(source.db, 'house_shared_conversation_members',
        'conversation_id IN (' + [...sharedIds].map(() => '?').join(',') + ') AND resident_id IN (' + [...residentIds].map(() => '?').join(',') + ')',
        [...sharedIds, ...residentIds]);
      result.house_shared_messages = rows(source.db, 'house_shared_messages',
        'conversation_id IN (' + [...sharedIds].map(() => '?').join(',') + ')', [...sharedIds]);
    }

    result.house_work_runs = result.house_work_runs.map(row => {
      const active = ['queued', 'running', 'paused', 'blocked_uncertain'].includes(row.status);
      return {
        ...row,
        status: active ? 'cancelled' : row.status,
        error: active ? 'Source work was active during export; preserved as historical work requiring owner review.' : row.error,
        finished_at: active ? (row.finished_at || new Date().toISOString()) : row.finished_at,
      };
    });
    result.house_work_checkpoints = result.house_work_checkpoints.map(row => ({
      ...row,
      status: row.status === 'active' ? 'interrupted' : row.status,
      source_event_ids: '[]',
    }));

    // Sanitize JSON-bearing fields and strip operational turn state.
    for (const table of ['memories','memory_revisions','memory_links','house_tasks','house_projects','house_work_checkpoints','house_shared_messages']) {
      result[table] = result[table].map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
        ['metadata','evidence_ids','provenance','shared_context','findings','completed_steps','unresolved_questions','source_event_ids'].includes(key) && value != null
          ? [key, sanitizeJson(value, Array.isArray(value) ? [] : {})] : [key, value])));
    }

    const assets = {};
    let assetBytes = 0;
    result.conversation_message_attachments = result.conversation_message_attachments.map(row => {
      const raw = row.data == null ? Buffer.alloc(0) : Buffer.from(row.data);
      assetBytes += raw.length;
      if (assetBytes > MAX_PACKAGE_BYTES) fail('EXPORT_TOO_LARGE', 'The selected residents’ attachments exceed the 2 GiB export limit.');
      const digest = createHash('sha256').update(raw).digest('hex');
      if (!Object.hasOwn(assets, digest)) assets[digest] = raw;
      return { id: row.id, message_id: row.message_id, mime_type: row.mime_type, byte_size: raw.length, sha256: digest, created_at: row.created_at };
    });

    for (const [collection, tables] of Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS)) {
      for (const table of tables) {
        collections[collection][table] = result[table];
      }
    }
    const recordCounts = Object.fromEntries(Object.entries(result).map(([table, records]) => [table, records.length]));
    const manifest = {
      format: RESIDENT_STATE_FORMAT,
      format_version: RESIDENT_STATE_FORMAT_VERSION,
      artifact_kind: 'resident_export',
      artifact_id: randomUUID(),
      created_at: new Date().toISOString(),
      source: { house_instance_id: source.sourceHouseId, schema_version: source.schemaVersion },
      residents: residents.map(({ id, name, created_at }) => ({ id, name, created_at })),
      collections,
      assets: Object.keys(assets).sort().map(sha256 => ({ sha256, byte_size: assets[sha256].length })),
      record_counts: recordCounts,
    };
    return { manifest, assets, asset_bytes: assetBytes };
  });
}
