import { createHash, randomUUID } from 'node:crypto';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_EXPORT_TABLES,
  RESIDENT_STATE_FORMAT_VERSION,
} from './resident-state-contract.js';
import { withStagedReadOnlyHouseDatabase } from './resident-database-scanner.js';

const CURRENT_RESIDENT_IMPORT_SCHEMA_VERSIONS = Object.freeze(['1.44.0', '1.45.0', '1.46.0', '1.47.0', '1.48.0', '1.49.0', '1.50.0', '1.51.0', '1.52.0', '1.53.0', '1.54.0', '1.55.0', '1.56.0', '1.57.0', '1.58.0', '1.59.0', '1.60.0', '1.61.0', '1.62.0', '1.63.0', '1.64.0', '1.65.0', '1.66.0', '1.67.0', '1.68.0', '1.69.0', '1.70.0', '1.71.0', '1.72.0', '1.73.0', '1.74.0', '1.75.0', '1.76.0', '1.77.0']);

const LEGACY_1_15_REQUIRED_COLUMNS = Object.freeze({
  residents: ['id', 'name', 'system_prompt', 'state', 'created_at'],
  memories: ['id', 'resident_id', 'type', 'content', 'metadata', 'created_at'],
  conversations: ['id', 'resident_id', 'room_id', 'summary', 'created_at', 'kind'],
  conversation_messages: ['id', 'conversation_id', 'role', 'content', 'metadata', 'created_at'],
  conversation_turns: [
    'id', 'resident_id', 'conversation_id', 'user_message_id', 'idempotency_key',
    'status', 'error', 'assistant_message_id', 'created_at', 'started_at', 'finished_at', 'updated_at',
  ],
  conversation_message_attachments: ['id', 'message_id', 'mime_type', 'byte_size', 'data', 'created_at'],
  house_goals: ['id', 'resident_id', 'title', 'description', 'status', 'priority', 'rationale', 'review_at', 'created_at', 'updated_at'],
  house_tasks: ['id', 'resident_id', 'goal_id', 'title', 'description', 'status', 'priority', 'due_at', 'next_action', 'provenance', 'created_at', 'updated_at'],
  house_projects: ['id', 'owner_resident_id', 'title', 'description', 'status', 'shared_context', 'created_at', 'updated_at'],
  house_project_members: ['project_id', 'resident_id', 'role', 'joined_at'],
  house_agency_activity: ['id', 'resident_id', 'goal_id', 'task_id', 'activity_type', 'status', 'summary', 'details', 'created_at'],
  house_work_checkpoints: [
    'id', 'resident_id', 'goal_id', 'task_id', 'conversation_id', 'intent',
    'completed_steps', 'findings', 'unresolved_questions', 'next_action', 'status', 'created_at', 'updated_at',
  ],
  house_relationships: ['id', 'resident_a_id', 'resident_b_id', 'relationship_type', 'status', 'context', 'created_at', 'updated_at'],
  house_shared_conversations: ['id', 'title', 'created_by_resident_id', 'status', 'created_at', 'updated_at'],
  house_shared_conversation_members: ['conversation_id', 'resident_id', 'role', 'joined_at'],
  house_shared_messages: ['id', 'conversation_id', 'sender_resident_id', 'content', 'metadata', 'created_at'],
});

const LEGACY_RESIDENT_IMPORT_ADAPTERS = Object.freeze({
  '1.15.0': Object.freeze({
    optionalMissingTables: Object.freeze([
      'memory_revisions',
      'memory_tags',
      'memory_tag_assignments',
      'memory_links',
      'house_conversation_participants',
      'house_work_runs',
      'house_work_run_interjections',
    ]),
    requiredColumnsByTable: LEGACY_1_15_REQUIRED_COLUMNS,
  }),
});

export const SUPPORTED_RESIDENT_IMPORT_SCHEMA_VERSIONS = Object.freeze([
  ...Object.keys(LEGACY_RESIDENT_IMPORT_ADAPTERS),
  ...CURRENT_RESIDENT_IMPORT_SCHEMA_VERSIONS,
]);

export function getResidentImportSchemaAdapter(version) {
  const legacy = LEGACY_RESIDENT_IMPORT_ADAPTERS[version];
  if (legacy) return legacy;
  if (CURRENT_RESIDENT_IMPORT_SCHEMA_VERSIONS.includes(version)) {
    return { optionalMissingTables: [], requiredColumnsByTable: null };
  }
  return null;
}

const SAFE_RESIDENT_STATE_KEYS = new Set([
  'personality', 'background', 'interests', 'preferences',
  'communication_style', 'values', 'identity', 'biography', 'bio', 'style',
]);
const SENSITIVE_JSON_KEY = /(?:__proto__|prototype|constructor|system.?prompt|api.?key|access.?token|refresh.?token|password|secret|credential|authorization|cookie|session|runtime.?id|worker.?token|endpoint|base.?url|filesystem|directory.?path)/i;
const MAX_SELECTED_RESIDENTS = 1000;
const MAX_IMPORT_PLAN_BYTES = 128 * 1024;

const TABLE_COLUMNS = Object.freeze({
  residents: ['id', 'name', 'system_prompt', 'state', 'created_at'],
  memories: ['id', 'resident_id', 'type', 'content', 'metadata', 'created_at', 'status', 'revision', 'updated_at'],
  memory_revisions: ['id', 'memory_id', 'resident_id', 'revision', 'type', 'content', 'metadata', 'status', 'change_kind', 'change_reason', 'evidence_ids', 'created_by', 'created_at'],
  memory_tags: ['id', 'resident_id', 'name', 'normalized_name', 'created_at'],
  memory_tag_assignments: ['resident_id', 'memory_id', 'tag_id', 'assigned_at'],
  memory_links: ['id', 'resident_id', 'source_memory_id', 'target_memory_id', 'relation', 'confidence', 'evidence_ids', 'notes', 'status', 'created_by', 'created_at', 'updated_at'],
  conversations: ['id', 'resident_id', 'room_id', 'summary', 'created_at', 'kind', 'created_by_user_id', 'updated_at'],
  conversation_messages: ['id', 'conversation_id', 'role', 'content', 'metadata', 'created_at'],
  conversation_turns: ['id', 'resident_id', 'conversation_id', 'user_message_id', 'idempotency_key', 'status', 'error', 'assistant_message_id', 'created_at', 'started_at', 'finished_at', 'updated_at', 'stream_content', 'stream_sequence'],
  conversation_message_attachments: ['id', 'message_id', 'mime_type', 'byte_size', 'data', 'created_at'],
  house_conversation_participants: ['conversation_id', 'participant_kind', 'participant_id', 'role', 'joined_at', 'last_read_at', 'status'],
  house_goals: ['id', 'resident_id', 'title', 'description', 'status', 'priority', 'rationale', 'review_at', 'created_at', 'updated_at'],
  house_tasks: ['id', 'resident_id', 'goal_id', 'title', 'description', 'status', 'priority', 'due_at', 'next_action', 'provenance', 'created_at', 'updated_at'],
  house_projects: ['id', 'owner_resident_id', 'title', 'description', 'status', 'shared_context', 'created_at', 'updated_at'],
  house_project_members: ['project_id', 'resident_id', 'role', 'joined_at'],
  house_agency_activity: ['id', 'resident_id', 'goal_id', 'task_id', 'activity_type', 'status', 'summary', 'details', 'created_at'],
  house_work_runs: ['id', 'resident_id', 'conversation_id', 'source_turn_id', 'title', 'objective', 'status', 'max_duration_ms', 'slice_timeout_ms', 'started_at', 'deadline_at', 'completed_slices', 'next_action', 'last_turn_id', 'last_checkpoint_id', 'error', 'created_at', 'updated_at', 'finished_at', 'archived_at', 'archived_by'],
  house_work_checkpoints: ['id', 'resident_id', 'goal_id', 'task_id', 'conversation_id', 'intent', 'completed_steps', 'findings', 'unresolved_questions', 'next_action', 'status', 'created_at', 'updated_at', 'work_item_id', 'active_attempt_key', 'session_id', 'attempt_number', 'checkpoint_version', 'source_event_ids', 'work_run_id', 'origin', 'created_by', 'source_turn_id', 'associated_attempt_key', 'recovery_continuation_id', 'recovered_at'],
  house_work_run_interjections: ['id', 'run_id', 'resident_id', 'content', 'status', 'delivered_turn_id', 'created_at', 'delivered_at'],
  house_relationships: ['id', 'resident_a_id', 'resident_b_id', 'relationship_type', 'status', 'context', 'created_at', 'updated_at'],
  house_shared_conversations: ['id', 'title', 'created_by_resident_id', 'status', 'created_at', 'updated_at'],
  house_shared_conversation_members: ['conversation_id', 'resident_id', 'role', 'joined_at'],
  house_shared_messages: ['id', 'conversation_id', 'sender_resident_id', 'content', 'metadata', 'created_at'],
});

export class ResidentDatabaseImportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'ResidentDatabaseImportError';
    this.code = code;
    this.details = options.details || null;
  }
}

function fail(code, message, details = null) {
  throw new ResidentDatabaseImportError(code, message, { details });
}

function quoteIdentifier(value) {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

function listTables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all().map(row => String(row.name).toLowerCase()));
}

function listColumns(db, tableName) {
  return new Set(db.prepare('PRAGMA table_info(' + quoteIdentifier(tableName) + ')')
    .all().map(row => String(row.name)));
}

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function sanitizeJsonValue(value, depth = 0) {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.slice(0, 5000).map(item => sanitizeJsonValue(item, depth + 1));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') return value.slice(0, 100_000);
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  const output = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_JSON_KEY.test(key)) continue;
    output[key] = sanitizeJsonValue(item, depth + 1);
  }
  return output;
}

function sanitizedJsonString(value, fallback = {}) {
  return JSON.stringify(sanitizeJsonValue(parseJson(value, fallback)));
}

function projectResidentState(value) {
  const parsed = parseJson(value, {});
  const result = {};
  for (const key of SAFE_RESIDENT_STATE_KEYS) {
    if (Object.hasOwn(parsed, key)) result[key] = sanitizeJsonValue(parsed[key]);
  }
  return JSON.stringify(result);
}

function fingerprintResident(row) {
  const material = JSON.stringify([row.id, row.name, row.system_prompt, row.state, row.created_at || null]);
  return createHash('sha256').update(material).digest('hex');
}

function tableExists(tableNames, table) {
  const wanted = String(table).toLowerCase();
  if (tableNames instanceof Set) return tableNames.has(wanted);
  if (Array.isArray(tableNames)) {
    return tableNames.some(name => typeof name === 'string' && name.toLowerCase() === wanted);
  }
  return false;
}

function sourceRow(db, tableNames, table, where, values, columns = TABLE_COLUMNS[table]) {
  if (!tableExists(tableNames, table)) return null;
  const actualColumns = listColumns(db, table);
  if (!actualColumns.has('id')) return null;
  const selected = columns.filter(column => actualColumns.has(column));
  if (!selected.includes('id')) return null;
  return db.prepare(
    'SELECT ' + selected.map(quoteIdentifier).join(', ') +
    ' FROM ' + quoteIdentifier(table) + ' WHERE ' + where,
  ).get(...values) || null;
}

function *sourceRows(db, tableNames, table, where, values, columns = TABLE_COLUMNS[table]) {
  if (!tableExists(tableNames, table)) return;
  const actualColumns = listColumns(db, table);
  const selected = columns.filter(column => actualColumns.has(column));
  if (!selected.length) return;
  const statement = db.prepare(
    'SELECT ' + selected.map(quoteIdentifier).join(', ') +
    ' FROM ' + quoteIdentifier(table) + ' WHERE ' + where,
  );
  yield * statement.iterate(...values);
}

function buildPlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_IMPORT_PLAN', 'A resident import selection is required.');
  }
  const selected = input.selected_residents;
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > MAX_SELECTED_RESIDENTS) {
    fail('INVALID_IMPORT_SELECTION', 'Select between 1 and ' + MAX_SELECTED_RESIDENTS + ' source residents.');
  }
  const seen = new Set();
  const residents = [];
  for (const entry of selected) {
    if (!entry || typeof entry !== 'object' ||
        typeof entry.source_resident_id !== 'string' ||
        !entry.source_resident_id.trim() || entry.source_resident_id.length > 256) {
      fail('INVALID_IMPORT_SELECTION', 'The selected resident list contains an invalid source identity.');
    }
    if (seen.has(entry.source_resident_id)) fail('INVALID_IMPORT_SELECTION', 'A source resident was selected more than once.');
    seen.add(entry.source_resident_id);
    const action = String(entry.action || 'import');
    if (!['import', 'import_alongside', 'import_as_new', 'skip'].includes(action)) {
      fail('INVALID_IMPORT_ACTION', 'A selected resident has an unsupported duplicate-handling action.');
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (action !== 'skip' && (!name || name.length > 100)) {
      fail('INVALID_IMPORT_NAME', 'Imported resident names must contain 1 to 100 characters.');
    }
    residents.push({ sourceId: entry.source_resident_id, action, name });
  }
  const mappingsInput = input.resident_mappings && typeof input.resident_mappings === 'object' &&
    !Array.isArray(input.resident_mappings) ? input.resident_mappings : {};
  const mappings = new Map();
  for (const [sourceId, destinationId] of Object.entries(mappingsInput)) {
    if (!sourceId || sourceId.length > 256 || typeof destinationId !== 'string' ||
        !destinationId.trim() || destinationId.length > 256) {
      fail('INVALID_RESIDENT_MAPPING', 'A related-resident mapping is invalid.');
    }
    mappings.set(sourceId, destinationId);
  }
  return { residents, mappings };
}

function insertFactory(destinationDb, destinationColumns) {
  const cache = new Map();
  return (table, row, { ignoreConflict = false } = {}) => {
    const columns = Object.keys(row).filter(column =>
      destinationColumns.get(table)?.has(column) && row[column] !== undefined,
    );
    if (!columns.length) return false;
    const key = table + '|' + columns.join(',');
    let statement = cache.get(key);
    if (!statement) {
      const sql = 'INSERT INTO ' + quoteIdentifier(table) +
        ' (' + columns.map(quoteIdentifier).join(', ') + ')' +
        ' VALUES (' + columns.map(() => '?').join(', ') + ')' +
        (ignoreConflict ? ' ON CONFLICT DO NOTHING' : '');
      statement = destinationDb.prepare(sql);
      cache.set(key, statement);
    }
    statement.run(...columns.map(column => row[column]));
    return true;
  };
}

function nowIso() {
  return new Date().toISOString();
}

function assertForeignKeyClean(db) {
  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length) {
    fail('SOURCE_FOREIGN_KEY_VIOLATIONS', 'The source database contains ' +
      violations.length + ' foreign-key violation(s); nothing was imported.', {
      violation_count: violations.length,
      examples: violations.slice(0, 10),
    });
  }
}

function hasTable(tables, table) {
  return tableExists(tables, table);
}

/**
 * Import a selected batch from an isolated source DB into the live destination.
 * One destination transaction covers the whole selection: any failure rolls
 * back all residents and their related records.
 */
export async function importResidentsFromHouseDatabaseFile(sourcePath, destinationDb, inputPlan) {
  if (!destinationDb || typeof destinationDb.exec !== 'function' || typeof destinationDb.prepare !== 'function') {
    fail('DESTINATION_STORAGE_UNAVAILABLE', 'The destination House database is unavailable.');
  }
  const planBytes = Buffer.byteLength(JSON.stringify(inputPlan ?? null), 'utf8');
  if (planBytes > MAX_IMPORT_PLAN_BYTES) fail('IMPORT_PLAN_TOO_LARGE', 'The resident import selection is too large.');
  const plan = buildPlan(inputPlan);

  return withStagedReadOnlyHouseDatabase(sourcePath, async source => {
    if (!source.integrity?.ok) fail('SOURCE_INTEGRITY_FAILED', 'SQLite integrity checks must pass before residents can be imported.');
    const schemaAdapter = getResidentImportSchemaAdapter(source.schemaVersion);
    if (!schemaAdapter) {
      fail('UNSUPPORTED_SOURCE_SCHEMA', 'This importer supports House schemas ' + SUPPORTED_RESIDENT_IMPORT_SCHEMA_VERSIONS.join(', ') + ' only. No data was imported.', {
        source_schema_version: source.schemaVersion || null,
        supported_versions: SUPPORTED_RESIDENT_IMPORT_SCHEMA_VERSIONS,
      });
    }
    if (!hasTable(source.tableNames, 'residents')) fail('NOT_A_HOUSE_DATABASE', 'The source database has no residents table.');
    const optionalMissingTables = new Set(schemaAdapter.optionalMissingTables);
    const missingExportTables = RESIDENT_STATE_EXPORT_TABLES.filter(table =>
      !hasTable(source.tableNames, table) && !optionalMissingTables.has(table),
    );
    if (missingExportTables.length) {
      fail('SOURCE_EXPORT_COLLECTIONS_INCOMPLETE', 'The source schema is missing resident export tables not covered by its explicit compatibility adapter; nothing was imported.', {
        missing_tables: missingExportTables,
        source_schema_version: source.schemaVersion,
        tolerated_missing_tables: schemaAdapter.optionalMissingTables,
      });
    }
    const missingSourceColumns = [];
    const requiredColumnsByTable = schemaAdapter.requiredColumnsByTable || TABLE_COLUMNS;
    for (const [table, requiredColumns] of Object.entries(requiredColumnsByTable)) {
      if (!hasTable(source.tableNames, table) && optionalMissingTables.has(table)) continue;
      const actualColumns = listColumns(source.db, table);
      for (const column of requiredColumns) {
        if (!actualColumns.has(column)) missingSourceColumns.push({ table, column });
      }
    }
    if (missingSourceColumns.length) {
      fail('SOURCE_EXPORT_COLUMNS_INCOMPLETE', 'The source export tables do not match the supported House schema; nothing was imported.', {
        missing_columns: missingSourceColumns.slice(0, 50),
        missing_column_count: missingSourceColumns.length,
      });
    }
    assertForeignKeyClean(source.db);

    const destTables = listTables(destinationDb);
    const destinationColumns = new Map();
    const allTables = [
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.identity,
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.memories,
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.conversations,
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.planning,
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.work,
      ...RESIDENT_STATE_EXPORT_COLLECTIONS.relationships,
      'house_resident_import_receipts',
      'house_resident_import_id_mappings',
    ];
    for (const table of allTables) {
      if (destTables.has(table.toLowerCase())) destinationColumns.set(table, listColumns(destinationDb, table));
    }
    if (!destTables.has('house_resident_import_receipts') ||
        !destTables.has('house_resident_import_id_mappings')) {
      fail('IMPORT_RECEIPT_SCHEMA_MISSING', 'The destination House must be upgraded before resident imports can be committed.');
    }

    const insert = insertFactory(destinationDb, destinationColumns);
    const time = nowIso();
    const batchId = randomUUID();
    const residentMap = new Map();
    const imported = [];
    const alreadyImported = [];
    const skipped = [];
    const residentRows = new Map();
    const identityMap = Object.create(null);
    const recordCounts = {};
    const recordIdMap = new Map();

    const destinationResidentExists = id => Boolean(destinationDb.prepare(
      'SELECT 1 AS present FROM residents WHERE id = ?',
    ).get(id));
    const mapKey = (table, sourceId) => table + '\u0000' + String(sourceId);

    function mapResident(sourceId, destinationId) {
      residentMap.set(sourceId, destinationId);
      identityMap[sourceId] = destinationId;
    }
    function mapRecordId(table, sourceId, owners = []) {
      if (sourceId === null || sourceId === undefined) return null;
      const key = mapKey(table, sourceId);
      let entry = recordIdMap.get(key);
      if (!entry) {
        let destinationId = String(sourceId);
        if (destinationColumns.get(table)?.has('id') &&
            destinationDb.prepare('SELECT 1 AS present FROM ' + quoteIdentifier(table) + ' WHERE id = ?').get(destinationId)) {
          destinationId = randomUUID();
        }
        entry = { table, sourceId: String(sourceId), destinationId, owners: new Set() };
        recordIdMap.set(key, entry);
      }
      for (const owner of owners) if (owner) entry.owners.add(owner);
      return entry.destinationId;
    }
    function mappedResident(sourceId) {
      return residentMap.get(sourceId) || null;
    }
    function mappedRecord(table, sourceId) {
      if (sourceId === null || sourceId === undefined) return null;
      return recordIdMap.get(mapKey(table, sourceId))?.destinationId || null;
    }
    function loadPriorRecordMappings(receipt, sourceResidentId) {
      for (const mapping of destinationDb.prepare(
        'SELECT entity_table, source_id, destination_id ' +
        'FROM house_resident_import_id_mappings WHERE receipt_id = ?',
      ).all(receipt.id)) {
        const key = mapKey(mapping.entity_table, mapping.source_id);
        const existing = recordIdMap.get(key);
        if (existing && existing.destinationId !== mapping.destination_id) {
          fail('IMPORT_MAPPING_CONFLICT', 'Prior import receipts contain conflicting record ID mappings.', {
            entity_table: mapping.entity_table,
            source_id: mapping.source_id,
          });
        }
        const entry = existing || {
          table: mapping.entity_table,
          sourceId: mapping.source_id,
          destinationId: mapping.destination_id,
          owners: new Set(),
        };
        entry.owners.add(sourceResidentId);
        recordIdMap.set(key, entry);
      }
    }
    function importRowsForResident(table, ownerColumn, ownerId, transform, options) {
      let count = 0;
      for (const row of sourceRows(source.db, source.tableNames, table,
        quoteIdentifier(ownerColumn) + ' = ?', [ownerId])) {
        const transformed = transform(row, ownerId);
        if (transformed && insert(table, transformed, options)) count += 1;
      }
      recordCounts[table] = (recordCounts[table] || 0) + count;
      return count;
    }

    destinationDb.exec('BEGIN IMMEDIATE');
    try {
      destinationDb.exec('PRAGMA defer_foreign_keys = ON');

      // An owner-approved related-resident mapping is a reference only; it
      // never imports that resident's identity, memories, conversations, or grants.
      for (const [sourceId, destinationId] of plan.mappings) {
        if (plan.residents.some(item => item.sourceId === sourceId && item.action !== 'skip')) {
          fail('AMBIGUOUS_RESIDENT_MAPPING', 'A source resident cannot be both imported and mapped to an existing destination resident.', { source_resident_id: sourceId });
        }
        if (!sourceRow(source.db, source.tableNames, 'residents', 'id = ?', [sourceId],
          ['id', 'name', 'system_prompt', 'state', 'created_at'])) {
          fail('MAPPED_SOURCE_RESIDENT_NOT_FOUND', 'A mapped source resident no longer exists.', { source_resident_id: sourceId });
        }
        if (!destinationResidentExists(destinationId)) {
          fail('MAPPED_RESIDENT_NOT_FOUND', 'A mapped destination resident no longer exists.', {
            source_resident_id: sourceId,
            destination_resident_id: destinationId,
          });
        }
        const mappedSourceResident = sourceRow(source.db, source.tableNames, 'residents',
          'id = ?', [sourceId], ['id', 'name', 'system_prompt', 'state', 'created_at']);
        if (!mappedSourceResident) {
          fail('MAPPED_SOURCE_RESIDENT_NOT_FOUND', 'A mapped source resident no longer exists.', { source_resident_id: sourceId });
        }
        const mappedFingerprint = fingerprintResident(mappedSourceResident);
        const priorReceipt = source.sourceHouseId
          ? destinationDb.prepare(
              'SELECT id, destination_resident_id FROM house_resident_import_receipts ' +
              'WHERE source_house_instance_id = ? AND source_resident_id = ? LIMIT 1',
            ).get(source.sourceHouseId, sourceId)
          : destinationDb.prepare(
              'SELECT id, destination_resident_id FROM house_resident_import_receipts ' +
              'WHERE source_house_instance_id IS NULL AND source_resident_id = ? ' +
              'AND source_resident_fingerprint = ? LIMIT 1',
            ).get(sourceId, mappedFingerprint);
        if (priorReceipt && priorReceipt.destination_resident_id !== destinationId) {
          fail('MAPPED_RESIDENT_RECEIPT_CONFLICT', 'This source resident was already imported with a different destination identity. Map it to the recorded resident instead.', {
            source_resident_id: sourceId,
            recorded_destination_resident_id: priorReceipt.destination_resident_id,
            requested_destination_resident_id: destinationId,
          });
        }
        mapResident(sourceId, destinationId);
        if (priorReceipt) loadPriorRecordMappings(priorReceipt, sourceId);
      }

      // Resolve identity decisions before writing dependent rows.
      for (const choice of plan.residents) {
        const row = sourceRow(source.db, source.tableNames, 'residents', 'id = ?', [choice.sourceId],
          ['id', 'name', 'system_prompt', 'state', 'created_at']);
        if (!row) fail('SOURCE_RESIDENT_NOT_FOUND', 'A selected resident no longer exists in the source database.', { source_resident_id: choice.sourceId });
        residentRows.set(choice.sourceId, row);
        if (choice.action === 'skip') {
          skipped.push({ source_resident_id: choice.sourceId, name: row.name, status: 'skipped' });
          continue;
        }
        const fingerprint = fingerprintResident(row);
        const receipt = source.sourceHouseId
          ? destinationDb.prepare(
              'SELECT id, destination_resident_id FROM house_resident_import_receipts ' +
              'WHERE source_house_instance_id = ? AND source_resident_id = ? LIMIT 1',
            ).get(source.sourceHouseId, choice.sourceId)
          : destinationDb.prepare(
              'SELECT id, destination_resident_id FROM house_resident_import_receipts ' +
              'WHERE source_house_instance_id IS NULL AND source_resident_id = ? ' +
              'AND source_resident_fingerprint = ? LIMIT 1',
            ).get(choice.sourceId, fingerprint);
        if (receipt) {
          if (!destinationResidentExists(receipt.destination_resident_id)) {
            fail('IMPORT_RECEIPT_TARGET_MISSING', 'An earlier import receipt points to a destination resident that no longer exists.', {
              source_resident_id: choice.sourceId,
              destination_resident_id: receipt.destination_resident_id,
            });
          }
          mapResident(choice.sourceId, receipt.destination_resident_id);
          // Rehydrate every record mapping recorded by the prior receipt. This
          // lets a later batch reuse shared projects/conversations created by
          // an earlier partial selection from the same source House.
          loadPriorRecordMappings(receipt, choice.sourceId);
          alreadyImported.push({
            source_resident_id: choice.sourceId,
            destination_resident_id: receipt.destination_resident_id,
            name: row.name,
            status: 'already_imported',
          });
          continue;
        }
        const exactIdExists = destinationResidentExists(choice.sourceId);
        if (exactIdExists && choice.action !== 'import_as_new') {
          fail('RESIDENT_ID_CONFLICT', 'A source resident ID already exists in this House. Choose the explicit “Import as a separate resident with a new ID” option.', {
            source_resident_id: choice.sourceId,
          });
        }
        let destinationId = choice.action === 'import_as_new' ? randomUUID() : choice.sourceId;
        while (destinationResidentExists(destinationId)) destinationId = randomUUID();
        mapResident(choice.sourceId, destinationId);
        imported.push({
          sourceId: choice.sourceId,
          destinationId,
          name: choice.name,
          fingerprint,
          sourceRow: row,
        });
      }

      if (imported.length === 0) {
        destinationDb.exec('COMMIT');
        return {
          batch_id: batchId,
          source_house_id: source.sourceHouseId,
          source_schema_version: source.schemaVersion,
          imported: [],
          already_imported: alreadyImported,
          skipped,
          identity_map: identityMap,
          record_counts: {},
        };
      }

      // Create new identity rows deactivated and without runtime/provider state.
      for (const entry of imported) {
        const sourceIdentity = entry.sourceRow;
        insert('residents', {
          id: entry.destinationId,
          name: entry.name,
          system_prompt: sourceIdentity.system_prompt,
          state: projectResidentState(sourceIdentity.state),
          status: 'deactivated',
          status_reason: 'Imported from another House; owner review is required before activation.',
          status_updated_at: time,
          created_at: sourceIdentity.created_at || time,
          updated_at: time,
          shutdown_lock: 0,
          shutdown_ready: 0,
          shutdown_at: null,
          last_heartbeat: null,
          crash_recovery: 0,
          runtime_info: null,
        });
        recordCounts.residents = (recordCounts.residents || 0) + 1;
        const residentEntry = {
          table: 'residents',
          sourceId: entry.sourceId,
          destinationId: entry.destinationId,
          owners: new Set([entry.sourceId]),
        };
        recordIdMap.set(mapKey('residents', entry.sourceId), residentEntry);
      }

      // Goals, tasks, and owner projects precede their dependent records.
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_goals', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('house_goals', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
        }));
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_tasks', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('house_tasks', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
          goal_id: mappedRecord('house_goals', row.goal_id),
          provenance: sanitizedJsonString(row.provenance),
        }));
      }
      const projectSourceIds = new Set();
      for (const ownerId of imported.map(item => item.sourceId)) {
        for (const row of sourceRows(source.db, source.tableNames, 'house_projects',
          'owner_resident_id = ?', [ownerId])) projectSourceIds.add(row.id);
        // A selected resident may be a member of a project whose owner is
        // explicitly mapped to an existing destination resident.
        for (const member of sourceRows(source.db, source.tableNames, 'house_project_members',
          'resident_id = ?', [ownerId])) {
          const project = sourceRow(source.db, source.tableNames, 'house_projects',
            'id = ?', [member.project_id]);
          if (project && mappedResident(project.owner_resident_id)) projectSourceIds.add(project.id);
        }
      }
      for (const projectSourceId of projectSourceIds) {
        const project = sourceRow(source.db, source.tableNames, 'house_projects',
          'id = ?', [projectSourceId]);
        const destinationOwnerId = mappedResident(project?.owner_resident_id);
        if (!project || !destinationOwnerId) continue;
        const members = [...sourceRows(source.db, source.tableNames, 'house_project_members',
          'project_id = ?', [projectSourceId])];
        const mappedMemberSourceIds = members
          .filter(member => mappedResident(member.resident_id))
          .map(member => member.resident_id);
        const destinationProjectId = mapRecordId(
          'house_projects',
          projectSourceId,
          [project.owner_resident_id, ...mappedMemberSourceIds],
        );
        if (!destinationDb.prepare('SELECT 1 AS present FROM house_projects WHERE id = ?').get(destinationProjectId)) {
          insert('house_projects', {
            ...project,
            id: destinationProjectId,
            owner_resident_id: destinationOwnerId,
            shared_context: sanitizedJsonString(project.shared_context),
          });
          recordCounts.house_projects = (recordCounts.house_projects || 0) + 1;
        }
        for (const member of members) {
          const residentId = mappedResident(member.resident_id);
          if (!residentId) continue;
          insert('house_project_members', {
            project_id: destinationProjectId,
            resident_id: residentId,
            role: member.role,
            joined_at: member.joined_at,
          }, { ignoreConflict: true });
          recordCounts.house_project_members = (recordCounts.house_project_members || 0) + 1;
        }
      }

      // Conversations become destination-local chat history. Source rooms and
      // human user account ownership/memberships are deliberately omitted.
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('conversations', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('conversations', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
          room_id: null,
          // Preserve whether this was a user-facing chat or internal autonomy
          // history; both remain inert after the resident is deactivated.
          kind: row.kind === 'autonomy' ? 'autonomy' : 'chat',
          created_by_user_id: null,
          updated_at: row.updated_at || row.created_at || time,
        }));
      }
      const conversationSourceIds = [...recordIdMap.entries()]
        .filter(([key]) => key.startsWith('conversations\u0000'))
        .map(([, value]) => value.sourceId);
      for (const conversationSourceId of conversationSourceIds) {
        const destinationConversationId = mappedRecord('conversations', conversationSourceId);
        const owners = [...recordIdMap.get(mapKey('conversations', conversationSourceId)).owners];
        for (const row of sourceRows(source.db, source.tableNames, 'conversation_messages',
          'conversation_id = ?', [conversationSourceId])) {
          if (row.role === 'system') continue;
          insert('conversation_messages', {
            ...row,
            id: mapRecordId('conversation_messages', row.id, owners),
            conversation_id: destinationConversationId,
            metadata: row.metadata ? sanitizedJsonString(row.metadata, null) : null,
          });
          recordCounts.conversation_messages = (recordCounts.conversation_messages || 0) + 1;
        }
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('conversation_turns', 'resident_id', ownerId, row => {
          const userMessageId = mappedRecord('conversation_messages', row.user_message_id);
          if (!userMessageId) return null;
          const active = ['pending', 'running'].includes(row.status);
          const destinationTurnId = mapRecordId('conversation_turns', row.id, [ownerId]);
          return {
            ...row,
            id: destinationTurnId,
            // Request idempotency is operational state, not portable history.
            idempotency_key: 'import:' + randomUUID(),
            // Streaming output belongs to a completed source request. It is
            // not a live destination stream and must never be resumed.
            stream_content: '',
            stream_sequence: 0,
            resident_id: mappedResident(ownerId),
            conversation_id: mappedRecord('conversations', row.conversation_id),
            user_message_id: userMessageId,
            assistant_message_id: mappedRecord('conversation_messages', row.assistant_message_id),
            status: active ? 'interrupted' : row.status,
            error: active
              ? 'Source turn was active during import and is preserved as historical interrupted work.'
              : row.error,
            finished_at: active ? (row.finished_at || time) : row.finished_at,
            updated_at: row.updated_at || row.created_at || time,
          };
        });
      }
      const importedConversationIds = [...recordIdMap.entries()]
        .filter(([key]) => key.startsWith('conversations\u0000'))
        .map(([, value]) => value.sourceId);
      for (const conversationSourceId of importedConversationIds) {
        const destinationConversationId = mappedRecord('conversations', conversationSourceId);
        const owners = [...recordIdMap.get(mapKey('conversations', conversationSourceId)).owners];
        for (const row of sourceRows(source.db, source.tableNames, 'conversation_message_attachments',
          'message_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?)', [conversationSourceId])) {
          const messageId = mappedRecord('conversation_messages', row.message_id);
          if (!messageId) continue;
          insert('conversation_message_attachments', {
            ...row,
            id: mapRecordId('conversation_message_attachments', row.id, owners),
            message_id: messageId,
          });
          recordCounts.conversation_message_attachments = (recordCounts.conversation_message_attachments || 0) + 1;
        }
        const sourceConversation = sourceRow(source.db, source.tableNames, 'conversations',
          'id = ?', [conversationSourceId]);
        if (sourceConversation?.kind !== 'autonomy') {
          for (const row of sourceRows(source.db, source.tableNames, 'house_conversation_participants',
            'conversation_id = ?', [conversationSourceId])) {
            if (row.participant_kind !== 'resident') continue;
          if (row.status && row.status !== 'accepted') continue;
          const participantId = mappedResident(row.participant_id);
          if (!participantId) continue;
          insert('house_conversation_participants', {
            conversation_id: destinationConversationId,
            participant_kind: 'resident',
            participant_id: participantId,
            role: row.role === 'owner' ? 'owner' : 'member',
            joined_at: row.joined_at || time,
            last_read_at: null,
            status: 'accepted',
            }, { ignoreConflict: true });
            recordCounts.house_conversation_participants = (recordCounts.house_conversation_participants || 0) + 1;
          }
        }
      }

      // Preserve the memory graph and revision history. The destination memory
      // trigger emits a temporary revision which is removed after source
      // revisions have been restored.
      const memoryRestore = [];
      for (const ownerId of imported.map(item => item.sourceId)) {
        for (const row of sourceRows(source.db, source.tableNames, 'memories',
          'resident_id = ?', [ownerId])) {
          const destinationMemoryId = mapRecordId('memories', row.id, [ownerId]);
          const sourceRevision = Math.max(1, Number(row.revision) || 1);
          let maxSourceRevision = 0;
          if (hasTable(source.tableNames, 'memory_revisions')) {
            maxSourceRevision = Number(source.db.prepare(
              'SELECT COALESCE(MAX(revision), 0) AS revision FROM memory_revisions WHERE memory_id = ?',
            ).get(row.id)?.revision) || 0;
          }
          const transientRevision = hasTable(source.tableNames, 'memory_revisions') && maxSourceRevision > 0
            ? Math.max(sourceRevision, maxSourceRevision) + 1
            : sourceRevision;
          insert('memories', {
            ...row,
            id: destinationMemoryId,
            resident_id: mappedResident(ownerId),
            metadata: sanitizedJsonString(row.metadata),
            revision: transientRevision,
            updated_at: row.updated_at || row.created_at || time,
          });
          recordCounts.memories = (recordCounts.memories || 0) + 1;
          memoryRestore.push({
            destinationId: destinationMemoryId,
            sourceRevision,
            transientRevision,
            hasHistory: maxSourceRevision > 0,
          });
        }
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('memory_revisions', 'resident_id', ownerId, row => {
          const memoryId = mappedRecord('memories', row.memory_id);
          if (!memoryId) return null;
          return {
            ...row,
            id: mapRecordId('memory_revisions', row.id, [ownerId]),
            memory_id: memoryId,
            resident_id: mappedResident(ownerId),
            metadata: sanitizedJsonString(row.metadata),
            evidence_ids: sanitizedJsonString(row.evidence_ids, []),
          };
        });
      }
      for (const memory of memoryRestore) {
        if (memory.hasHistory) {
          destinationDb.prepare(
            'DELETE FROM memory_revisions WHERE memory_id = ? AND revision = ?',
          ).run(memory.destinationId, memory.transientRevision);
          destinationDb.prepare(
            'UPDATE memories SET revision = ? WHERE id = ?',
          ).run(memory.sourceRevision, memory.destinationId);
        }
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('memory_tags', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('memory_tags', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
        }));
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('memory_tag_assignments', 'resident_id', ownerId, row => {
          const memoryId = mappedRecord('memories', row.memory_id);
          const tagId = mappedRecord('memory_tags', row.tag_id);
          if (!memoryId || !tagId) return null;
          return { ...row, resident_id: mappedResident(ownerId), memory_id: memoryId, tag_id: tagId };
        }, { ignoreConflict: true });
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('memory_links', 'resident_id', ownerId, row => {
          const sourceMemoryId = mappedRecord('memories', row.source_memory_id);
          const targetMemoryId = mappedRecord('memories', row.target_memory_id);
          if (!sourceMemoryId || !targetMemoryId || sourceMemoryId === targetMemoryId) return null;
          return {
            ...row,
            id: mapRecordId('memory_links', row.id, [ownerId]),
            resident_id: mappedResident(ownerId),
            source_memory_id: sourceMemoryId,
            target_memory_id: targetMemoryId,
            evidence_ids: sanitizedJsonString(row.evidence_ids, []),
          };
        }, { ignoreConflict: true });
      }

      // Work records are history only. Active runs are cancelled, active
      // checkpoints interrupted, and pending interjections are not replayed.
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_work_runs', 'resident_id', ownerId, row => {
          const active = ['queued', 'running', 'paused', 'blocked_uncertain'].includes(row.status);
          return {
            ...row,
            id: mapRecordId('house_work_runs', row.id, [ownerId]),
            resident_id: mappedResident(ownerId),
            conversation_id: mappedRecord('conversations', row.conversation_id),
            source_turn_id: mappedRecord('conversation_turns', row.source_turn_id),
            last_turn_id: mappedRecord('conversation_turns', row.last_turn_id),
            last_checkpoint_id: null,
            status: active ? 'cancelled' : row.status,
            error: active
              ? 'Imported as historical work; owner review is required before creating new work.'
              : row.error,
            deadline_at: row.deadline_at || time,
            finished_at: active ? (row.finished_at || time) : row.finished_at,
          };
        });
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_work_checkpoints', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('house_work_checkpoints', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
          goal_id: mappedRecord('house_goals', row.goal_id),
          task_id: mappedRecord('house_tasks', row.task_id),
          conversation_id: mappedRecord('conversations', row.conversation_id),
          work_run_id: mappedRecord('house_work_runs', row.work_run_id),
          source_turn_id: mappedRecord('conversation_turns', row.source_turn_id),
          status: row.status === 'active' ? 'interrupted' : row.status,
          work_item_id: null,
          active_attempt_key: null,
          session_id: null,
          attempt_number: null,
          source_event_ids: '[]',
          associated_attempt_key: null,
          recovery_continuation_id: null,
          recovered_at: null,
        }));
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_work_run_interjections', 'resident_id', ownerId, row => {
          if (row.status !== 'delivered') return null;
          const runId = mappedRecord('house_work_runs', row.run_id);
          if (!runId) return null;
          return {
            ...row,
            id: mapRecordId('house_work_run_interjections', row.id, [ownerId]),
            run_id: runId,
            resident_id: mappedResident(ownerId),
            delivered_turn_id: mappedRecord('conversation_turns', row.delivered_turn_id),
          };
        });
      }
      for (const ownerId of imported.map(item => item.sourceId)) {
        for (const row of sourceRows(source.db, source.tableNames, 'house_work_runs',
          'resident_id = ?', [ownerId])) {
          const destinationRunId = mappedRecord('house_work_runs', row.id);
          const checkpointId = mappedRecord('house_work_checkpoints', row.last_checkpoint_id);
          if (destinationRunId && checkpointId) {
            destinationDb.prepare('UPDATE house_work_runs SET last_checkpoint_id = ? WHERE id = ?')
              .run(checkpointId, destinationRunId);
          }
        }
      }

      for (const ownerId of imported.map(item => item.sourceId)) {
        importRowsForResident('house_agency_activity', 'resident_id', ownerId, row => ({
          ...row,
          id: mapRecordId('house_agency_activity', row.id, [ownerId]),
          resident_id: mappedResident(ownerId),
          goal_id: mappedRecord('house_goals', row.goal_id),
          task_id: mappedRecord('house_tasks', row.task_id),
          details: sanitizedJsonString(row.details),
        }));
      }

      // Import a relationship only when both endpoints are selected or mapped.
      if (hasTable(source.tableNames, 'house_relationships')) {
        for (const row of sourceRows(source.db, source.tableNames, 'house_relationships',
          'resident_a_id IN (' + imported.map(() => '?').join(',') + ') OR resident_b_id IN (' + imported.map(() => '?').join(',') + ')',
          [...imported.map(item => item.sourceId), ...imported.map(item => item.sourceId)])) {
          const a = mappedResident(row.resident_a_id);
          const b = mappedResident(row.resident_b_id);
          if (!a || !b || a === b) continue;
          const [residentA, residentB] = [a, b].sort();
          const existing = destinationDb.prepare(
            'SELECT 1 AS present FROM house_relationships WHERE resident_a_id = ? AND resident_b_id = ?',
          ).get(residentA, residentB);
          if (existing) continue;
          insert('house_relationships', {
            ...row,
            id: mapRecordId('house_relationships', row.id, [row.resident_a_id, row.resident_b_id]),
            resident_a_id: residentA,
            resident_b_id: residentB,
            context: sanitizedJsonString(row.context),
          });
          recordCounts.house_relationships = (recordCounts.house_relationships || 0) + 1;
        }
      }

      // Shared resident conversations require a mapped creator. Human accounts,
      // social profiles, contact preferences, and consent tables are excluded.
      const sharedSourceIds = new Set();
      if (hasTable(source.tableNames, 'house_shared_conversations')) {
        for (const ownerId of imported.map(item => item.sourceId)) {
          for (const row of sourceRows(source.db, source.tableNames, 'house_shared_conversations',
            'created_by_resident_id = ?', [ownerId])) sharedSourceIds.add(row.id);
          // Also include shared conversations with an imported member when
          // their creator has an explicit destination identity mapping.
          for (const member of sourceRows(source.db, source.tableNames, 'house_shared_conversation_members',
            'resident_id = ?', [ownerId])) sharedSourceIds.add(member.conversation_id);
        }
      }
      for (const sharedSourceId of sharedSourceIds) {
        const row = sourceRow(source.db, source.tableNames, 'house_shared_conversations', 'id = ?', [sharedSourceId]);
        const creator = mappedResident(row?.created_by_resident_id);
        if (!row || !creator) continue;
        const members = [...sourceRows(source.db, source.tableNames, 'house_shared_conversation_members',
          'conversation_id = ?', [sharedSourceId])];
        const mappedMemberSourceIds = members
          .filter(member => mappedResident(member.resident_id))
          .map(member => member.resident_id);
        const destinationConversationId = mapRecordId(
          'house_shared_conversations',
          row.id,
          [row.created_by_resident_id, ...mappedMemberSourceIds],
        );
        if (!destinationDb.prepare('SELECT 1 AS present FROM house_shared_conversations WHERE id = ?').get(destinationConversationId)) {
          insert('house_shared_conversations', {
            ...row,
            id: destinationConversationId,
            created_by_resident_id: creator,
          });
          recordCounts.house_shared_conversations = (recordCounts.house_shared_conversations || 0) + 1;
        }
        for (const member of members) {
          const residentId = mappedResident(member.resident_id);
          if (!residentId) continue;
          insert('house_shared_conversation_members', {
            conversation_id: destinationConversationId,
            resident_id: residentId,
            role: member.role,
            joined_at: member.joined_at,
          }, { ignoreConflict: true });
          recordCounts.house_shared_conversation_members = (recordCounts.house_shared_conversation_members || 0) + 1;
        }
        for (const message of sourceRows(source.db, source.tableNames, 'house_shared_messages',
          'conversation_id = ?', [sharedSourceId])) {
          const sender = mappedResident(message.sender_resident_id);
          if (!sender) continue;
          insert('house_shared_messages', {
            ...message,
            id: mapRecordId('house_shared_messages', message.id, [message.sender_resident_id]),
            conversation_id: destinationConversationId,
            sender_resident_id: sender,
            metadata: sanitizedJsonString(message.metadata),
          }, { ignoreConflict: true });
          recordCounts.house_shared_messages = (recordCounts.house_shared_messages || 0) + 1;
        }
      }

      const violations = destinationDb.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) {
        fail('IMPORT_FOREIGN_KEY_VIOLATIONS', 'The import would leave ' + violations.length +
          ' destination foreign-key violation(s); the entire batch has been rolled back.', {
          violation_count: violations.length,
          examples: violations.slice(0, 10),
        });
      }

      const receiptIds = new Map();
      for (const entry of imported) {
        const receiptId = randomUUID();
        destinationDb.prepare(
          'INSERT INTO house_resident_import_receipts ' +
          '(id, batch_id, source_house_instance_id, source_schema_version, source_resident_id, ' +
          'source_resident_fingerprint, destination_resident_id, format_version, imported_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          receiptId, batchId, source.sourceHouseId, source.schemaVersion,
          entry.sourceId, entry.fingerprint, entry.destinationId,
          RESIDENT_STATE_FORMAT_VERSION, time,
        );
        receiptIds.set(entry.sourceId, receiptId);
      }
      for (const entry of recordIdMap.values()) {
        for (const ownerSourceId of entry.owners) {
          const receiptId = receiptIds.get(ownerSourceId);
          if (!receiptId) continue;
          destinationDb.prepare(
            'INSERT INTO house_resident_import_id_mappings ' +
            '(id, receipt_id, entity_table, source_id, destination_id) VALUES (?, ?, ?, ?, ?)',
          ).run(randomUUID(), receiptId, entry.table, entry.sourceId, entry.destinationId);
        }
      }

      destinationDb.exec('COMMIT');
      return {
        batch_id: batchId,
        source_house_id: source.sourceHouseId,
        source_schema_version: source.schemaVersion,
        imported: imported.map(entry => ({
          source_resident_id: entry.sourceId,
          destination_resident_id: entry.destinationId,
          name: entry.name,
          status: 'imported_deactivated',
        })),
        already_imported: alreadyImported,
        skipped,
        identity_map: identityMap,
        record_counts: recordCounts,
      };
    } catch (error) {
      try { destinationDb.exec('ROLLBACK'); } catch {}
      throw error;
    }
  });
}
