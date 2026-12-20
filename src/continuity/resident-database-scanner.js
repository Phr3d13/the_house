import sqlite from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdtemp,
  rm,
  chmod,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
} from './resident-state-contract.js';
import { SCHEMA_VERSION } from '../storage/schema.js';

const SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm', '-journal']);
const REQUIRED_RESIDENT_COLUMNS = Object.freeze(['id', 'name', 'system_prompt', 'state']);
const DEFAULT_MAX_RESIDENTS = 1000;
const MAX_RESIDENTS_LIMIT = 10000;

export class ResidentDatabaseScanError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'ResidentDatabaseScanError';
    this.code = code;
    this.details = options.details || null;
  }
}

function scanError(code, message, details) {
  return new ResidentDatabaseScanError(code, message, { details });
}

function quoteIdentifier(value) {
  return '"' + String(value).replaceAll('"', '""') + '"';
}

function quotePragmaArgument(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function parseVersion(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) return null;
  return value.split('.').map(part => Number(part));
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function schemaCompatibility(version) {
  if (!version) return 'unknown';
  const comparison = compareVersions(version, SCHEMA_VERSION);
  if (comparison === null) return 'unknown';
  if (comparison === 0) return 'current';
  return comparison < 0 ? 'older' : 'newer';
}

function stamp(stats) {
  return {
    dev: String(stats.dev),
    ino: String(stats.ino),
    size: String(stats.size),
    mtimeNs: stats.mtimeNs === undefined ? String(Math.round(stats.mtimeMs * 1e6)) : String(stats.mtimeNs),
    mode: String(stats.mode),
  };
}

function sameStamp(left, right) {
  return left && right &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.mode === right.mode;
}

async function inspectRegularFile(filePath, { required = false } = {}) {
  try {
    const stats = await lstat(filePath, { bigint: true });
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw scanError('INVALID_SOURCE_FILE', 'The selected database and its SQLite sidecars must be regular files.');
    }
    return { exists: true, stamp: stamp(stats), sizeBytes: Number(stats.size) };
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return { exists: false, stamp: null, sizeBytes: 0 };
    if (error instanceof ResidentDatabaseScanError) throw error;
    if (error.code === 'ENOENT') {
      throw scanError('SOURCE_FILE_NOT_FOUND', 'The selected database file could not be found.');
    }
    throw scanError('SOURCE_FILE_UNREADABLE', 'The selected database file or a SQLite sidecar could not be inspected.');
  }
}

async function captureSourceFiles(databasePath) {
  const [database, wal, shm, journal] = await Promise.all([
    inspectRegularFile(databasePath, { required: true }),
    ...SIDECAR_SUFFIXES.map(suffix => inspectRegularFile(databasePath + suffix)),
  ]);
  if (journal.exists && journal.sizeBytes > 0) {
    throw scanError(
      'SOURCE_REQUIRES_CLEAN_SHUTDOWN',
      'The database has a non-empty rollback journal. Shut down the source House cleanly and select the database again.',
    );
  }
  return { database, wal, shm, journal };
}

function sourceFilesUnchanged(before, after) {
  return ['database', 'wal', 'shm', 'journal'].every(key => {
    const left = before[key];
    const right = after[key];
    return left.exists === right.exists &&
      (!left.exists || sameStamp(left.stamp, right.stamp));
  });
}

async function stageConsistentCopy(sourcePath) {
  const before = await captureSourceFiles(sourcePath);
  const stagingDirectory = await mkdtemp(path.join(tmpdir(), 'house-resident-db-scan-'));
  const stagedPath = path.join(stagingDirectory, 'source.sqlite');

  try {
    if (process.platform !== 'win32') await chmod(stagingDirectory, 0o700);
    try {
      await copyFile(sourcePath, stagedPath);
      if (before.wal.exists) await copyFile(sourcePath + '-wal', stagedPath + '-wal');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw scanError('SOURCE_CHANGED_DURING_SCAN', 'A source database file disappeared while it was being copied. Shut down the source House and try again.');
      }
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        throw scanError('SOURCE_FILE_UNREADABLE', 'The source database or WAL sidecar could not be read.');
      }
      throw error;
    }

    const after = await captureSourceFiles(sourcePath);
    if (!sourceFilesUnchanged(before, after)) {
      throw scanError(
        'SOURCE_CHANGED_DURING_SCAN',
        'The selected database changed while it was being copied. Shut down the source House and try again.',
      );
    }

    if (process.platform !== 'win32') {
      await chmod(stagedPath, 0o600);
      for (const suffix of ['-wal']) {
        try {
          await chmod(stagedPath + suffix, 0o600);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }

    return { stagingDirectory, stagedPath, sourceBytes: before.database.sizeBytes,
      walBytes: before.wal.sizeBytes, hasWal: before.wal.exists };
  } catch (error) {
    try { await rm(stagingDirectory, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

function listTables(db) {
  return db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name COLLATE NOCASE
  `).all().map(row => row.name);
}

function listColumns(db, tableName) {
  return db.prepare(`PRAGMA table_info(${quotePragmaArgument(tableName)})`)
    .all().map(row => row.name);
}

function findTable(tableNames, wanted) {
  const lookup = new Map(tableNames.map(name => [name.toLowerCase(), name]));
  return lookup.get(wanted.toLowerCase()) || null;
}

function findColumn(columns, wanted) {
  const lookup = new Map(columns.map(name => [name.toLowerCase(), name]));
  return lookup.get(wanted.toLowerCase()) || null;
}

function readSchemaVersion(db, tableNames) {
  const table = findTable(tableNames, 'schema_version');
  if (!table) return { version: null, status: 'unversioned' };
  const columns = listColumns(db, table);
  const versionColumn = findColumn(columns, 'version');
  if (!versionColumn) return { version: null, status: 'unknown' };

  const versions = db.prepare(
    `SELECT ${quoteIdentifier(versionColumn)} AS version FROM ${quoteIdentifier(table)}`,
  ).all()
    .map(row => row.version)
    .filter(version => parseVersion(version));

  if (versions.length === 0) return { version: null, status: 'unknown' };
  const latest = versions.reduce((current, candidate) =>
    compareVersions(candidate, current) > 0 ? candidate : current,
  );
  return { version: latest, status: schemaCompatibility(latest) };
}

function readSourceHouseId(db, tableNames) {
  const table = findTable(tableNames, 'house_social_instance');
  if (!table) return null;
  const columns = listColumns(db, table);
  const instanceColumn = findColumn(columns, 'instance_uuid');
  if (!instanceColumn) return null;
  const row = db.prepare(
    `SELECT ${quoteIdentifier(instanceColumn)} AS instance_uuid FROM ${quoteIdentifier(table)} LIMIT 1`,
  ).get();
  return typeof row?.instance_uuid === 'string' && row.instance_uuid.trim()
    ? row.instance_uuid.trim()
    : null;
}

function readResidents(db, tableName, columns, maxResidents) {
  const idColumn = findColumn(columns, 'id');
  const nameColumn = findColumn(columns, 'name');
  const statusColumn = findColumn(columns, 'status');
  const createdColumn = findColumn(columns, 'created_at');
  const updatedColumn = findColumn(columns, 'updated_at');

  const projection = [
    `${quoteIdentifier(idColumn)} AS id`,
    `${quoteIdentifier(nameColumn)} AS name`,
    statusColumn ? `${quoteIdentifier(statusColumn)} AS status` : 'NULL AS status',
    createdColumn ? `${quoteIdentifier(createdColumn)} AS created_at` : 'NULL AS created_at',
    updatedColumn ? `${quoteIdentifier(updatedColumn)} AS updated_at` : 'NULL AS updated_at',
  ];
  const table = quoteIdentifier(tableName);
  const count = Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total);
  const residents = db.prepare(`
    SELECT ${projection.join(', ')}
    FROM ${table}
    ORDER BY ${quoteIdentifier(nameColumn)} COLLATE NOCASE, ${quoteIdentifier(idColumn)}
    LIMIT :limit
  `).all({ ':limit': maxResidents });

  for (const resident of residents) {
    if (typeof resident.id !== 'string' || !resident.id.trim() ||
        typeof resident.name !== 'string' || !resident.name.trim()) {
      throw scanError('INVALID_RESIDENT_RECORD', 'The source contains a resident with a missing or invalid identity.');
    }
  }
  return { count, residents, truncated: count > residents.length };
}

function readCollectionAvailability(tableNames) {
  const normalized = new Set(tableNames.map(name => name.toLowerCase()));
  return Object.fromEntries(Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS).map(([collection, tables]) => {
    const present = tables.filter(table => normalized.has(table.toLowerCase()));
    const missing = tables.filter(table => !normalized.has(table.toLowerCase()));
    return [collection, { present, missing, complete: missing.length === 0 }];
  }));
}

function isInvalidSqliteFileError(error) {
  const message = String(error?.message || '').toLowerCase();
  return ['err_sqlite_notadb', 'sqlite_notadb'].includes(String(error?.code || '').toLowerCase()) ||
    message.includes('file is not a database') ||
    message.includes('database disk image is malformed');
}


function readResidentRelationshipPreview(db, tableNames, residents, perResidentLimit = 100) {
  const sourceNames = new Map(residents.map(resident => [resident.id, resident.name]));
  const result = new Map(residents.map(resident => [resident.id, new Map()]));
  const addReference = (ownerId, otherId, kind, label, recordId = null) => {
    if (!ownerId || !otherId || ownerId === otherId || !result.has(ownerId)) return;
    let entry = result.get(ownerId).get(otherId);
    if (!entry) {
      entry = { resident_id: otherId, name: sourceNames.get(otherId) || null, references: [] };
      result.get(ownerId).set(otherId, entry);
    }
    if (!entry.references.some(reference => reference.kind === kind && reference.record_id === recordId)) {
      entry.references.push({ kind, label, record_id: recordId });
    }
  };

  const residentTable = findTable(tableNames, 'residents');
  const residentColumns = residentTable ? listColumns(db, residentTable) : [];
  const residentIdColumn = findColumn(residentColumns, 'id');
  const residentNameColumn = findColumn(residentColumns, 'name');
  const lookupResidentName = residentIdColumn && residentNameColumn
    ? db.prepare(`SELECT ${quoteIdentifier(residentNameColumn)} AS name FROM ${quoteIdentifier(residentTable)} WHERE ${quoteIdentifier(residentIdColumn)} = ?`)
    : null;

  const addWithName = (ownerId, otherId, kind, label, recordId = null) => {
    addReference(ownerId, otherId, kind, label, recordId);
    const entry = result.get(ownerId)?.get(otherId);
    if (entry && !entry.name && lookupResidentName) {
      const row = lookupResidentName.get(otherId);
      if (typeof row?.name === 'string') entry.name = row.name;
    }
  };

  const relationshipTable = findTable(tableNames, 'house_relationships');
  if (relationshipTable) {
    const columns = listColumns(db, relationshipTable);
    const aColumn = findColumn(columns, 'resident_a_id');
    const bColumn = findColumn(columns, 'resident_b_id');
    const typeColumn = findColumn(columns, 'relationship_type');
    const statusColumn = findColumn(columns, 'status');
    if (aColumn && bColumn) {
      const statement = db.prepare(`
        SELECT ${quoteIdentifier(aColumn)} AS resident_a_id,
               ${quoteIdentifier(bColumn)} AS resident_b_id,
               ${typeColumn ? quoteIdentifier(typeColumn) : "'relationship'"} AS relationship_type,
               ${statusColumn ? quoteIdentifier(statusColumn) : 'NULL'} AS status
        FROM ${quoteIdentifier(relationshipTable)}
        WHERE ${quoteIdentifier(aColumn)} = ? OR ${quoteIdentifier(bColumn)} = ?
        LIMIT ?
      `);
      for (const resident of residents) {
        for (const row of statement.all(resident.id, resident.id, perResidentLimit + 1)) {
          const otherId = row.resident_a_id === resident.id ? row.resident_b_id : row.resident_a_id;
          const label = [row.relationship_type, row.status].filter(Boolean).join(' · ');
          addWithName(resident.id, otherId, 'relationship', label || 'Resident relationship');
        }
      }
    }
  }

  const projectsTable = findTable(tableNames, 'house_project_members');
  const projectTable = findTable(tableNames, 'house_projects');
  if (projectsTable && projectTable) {
    const memberColumns = listColumns(db, projectsTable);
    const projectColumns = listColumns(db, projectTable);
    const memberProject = findColumn(memberColumns, 'project_id');
    const memberResident = findColumn(memberColumns, 'resident_id');
    const projectId = findColumn(projectColumns, 'id');
    const projectTitle = findColumn(projectColumns, 'title');
    if (memberProject && memberResident && projectId) {
      const statement = db.prepare(`
        SELECT other.${quoteIdentifier(memberResident)} AS other_resident_id,
               ${projectTitle ? `project.${quoteIdentifier(projectTitle)}` : "'Shared project'"} AS project_title,
               own.${quoteIdentifier(memberProject)} AS project_id
        FROM ${quoteIdentifier(projectsTable)} AS own
        JOIN ${quoteIdentifier(projectsTable)} AS other
          ON other.${quoteIdentifier(memberProject)} = own.${quoteIdentifier(memberProject)}
        JOIN ${quoteIdentifier(projectTable)} AS project
          ON project.${quoteIdentifier(projectId)} = own.${quoteIdentifier(memberProject)}
        WHERE own.${quoteIdentifier(memberResident)} = ?
          AND other.${quoteIdentifier(memberResident)} <> ?
        LIMIT ?
      `);
      for (const resident of residents) {
        for (const row of statement.all(resident.id, resident.id, perResidentLimit + 1)) {
          addWithName(resident.id, row.other_resident_id, 'shared_project',
            row.project_title || 'Shared project', row.project_id || null);
        }
      }
    }
  }

  const sharedMembersTable = findTable(tableNames, 'house_shared_conversation_members');
  const sharedConversationsTable = findTable(tableNames, 'house_shared_conversations');
  if (sharedMembersTable && sharedConversationsTable) {
    const memberColumns = listColumns(db, sharedMembersTable);
    const conversationColumns = listColumns(db, sharedConversationsTable);
    const memberConversation = findColumn(memberColumns, 'conversation_id');
    const memberResident = findColumn(memberColumns, 'resident_id');
    const conversationId = findColumn(conversationColumns, 'id');
    const conversationTitle = findColumn(conversationColumns, 'title');
    if (memberConversation && memberResident && conversationId) {
      const statement = db.prepare(`
        SELECT other.${quoteIdentifier(memberResident)} AS other_resident_id,
               ${conversationTitle ? `conversation.${quoteIdentifier(conversationTitle)}` : "'Shared conversation'"} AS conversation_title,
               own.${quoteIdentifier(memberConversation)} AS conversation_id
        FROM ${quoteIdentifier(sharedMembersTable)} AS own
        JOIN ${quoteIdentifier(sharedMembersTable)} AS other
          ON other.${quoteIdentifier(memberConversation)} = own.${quoteIdentifier(memberConversation)}
        JOIN ${quoteIdentifier(sharedConversationsTable)} AS conversation
          ON conversation.${quoteIdentifier(conversationId)} = own.${quoteIdentifier(memberConversation)}
        WHERE own.${quoteIdentifier(memberResident)} = ?
          AND other.${quoteIdentifier(memberResident)} <> ?
        LIMIT ?
      `);
      for (const resident of residents) {
        for (const row of statement.all(resident.id, resident.id, perResidentLimit + 1)) {
          addWithName(resident.id, row.other_resident_id, 'shared_conversation',
            row.conversation_title || 'Shared conversation', row.conversation_id || null);
        }
      }
    }
  }

  return residents.map(resident => {
    const references = [...(result.get(resident.id)?.values() || [])]
      .map(entry => ({ ...entry, references: entry.references.slice(0, perResidentLimit) }))
      .sort((left, right) => String(left.name || left.resident_id).localeCompare(String(right.name || right.resident_id)));
    return {
      resident_id: resident.id,
      related_residents: references.slice(0, perResidentLimit),
      truncated: references.length > perResidentLimit,
    };
  });
}

function readIntegrity(db) {
  const rows = db.prepare('PRAGMA quick_check(1)').all();
  const results = rows.map(row => String(Object.values(row)[0] ?? 'unknown'));
  return {
    ok: results.length === 1 && results[0].toLowerCase() === 'ok',
    results,
  };
}

/**
 * Run a read-only operation against an isolated, consistent staged copy.
 * The source file is never opened by SQLite and the staged copy is always
 * removed after the callback settles.
 */
export async function withStagedReadOnlyHouseDatabase(databasePath, callback) {
  if (typeof databasePath !== 'string' || !databasePath.trim() || databasePath === ':memory:') {
    throw scanError('INVALID_SOURCE_PATH', 'A filesystem path to a House SQLite database is required.');
  }
  if (typeof callback !== 'function') throw new TypeError('A staged database callback is required');
  const resolvedPath = path.resolve(databasePath);
  const initial = await inspectRegularFile(resolvedPath, { required: true });
  if (!initial.exists) throw scanError('SOURCE_FILE_NOT_FOUND', 'The selected database file could not be found.');

  let staged;
  let db;
  let callbackStarted = false;
  try {
    staged = await stageConsistentCopy(resolvedPath);
    try {
      db = new sqlite.Database(staged.stagedPath, { readOnly: true, timeout: 1000 });
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA trusted_schema = OFF');
      db.prepare('PRAGMA schema_version').get();
      db.exec('BEGIN');
    } catch (error) {
      throw scanError('INVALID_SQLITE_DATABASE', 'The selected file could not be opened as a consistent SQLite database.', {
        sqliteCode: error.code || null,
      });
    }
    const tableNames = listTables(db);
    const version = readSchemaVersion(db, tableNames);
    const sourceHouseId = readSourceHouseId(db, tableNames);
    const integrity = readIntegrity(db);
    callbackStarted = true;
    return await callback({
      db,
      tableNames,
      schemaVersion: version.version,
      schemaCompatibility: version.status,
      sourceHouseId,
      integrity,
      staged: {
        hasWal: staged.hasWal,
        sourceBytes: staged.sourceBytes,
        walBytes: staged.walBytes,
      },
    });
  } catch (error) {
    if (callbackStarted || error instanceof ResidentDatabaseScanError || error instanceof TypeError) throw error;
    if (isInvalidSqliteFileError(error)) {
      throw scanError('INVALID_SQLITE_DATABASE', 'The selected file is not a readable SQLite database.');
    }
    throw scanError('STAGED_DATABASE_OPERATION_FAILED', 'The source database operation could not be completed safely.', {
      causeCode: error.code || null,
    });
  } finally {
    if (db) {
      try { db.exec('ROLLBACK'); } catch {}
      try { db.close(); } catch {}
    }
    if (staged?.stagingDirectory) {
      try { await rm(staged.stagingDirectory, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * Inspect a staged House SQLite database without initializing House storage.
 *
 * The supplied file is never opened by SQLite. Its main file and WAL
 * companion are copied into a private temporary directory; SQLite rebuilds
 * the transient SHM index in that directory. The staged copy
 * is opened read-only and removed after inspection. A non-empty rollback
 * journal or changing source files fail closed.
 *
 * This is discovery only. It does not migrate, import, or modify either DB.
 */
export async function scanHouseDatabaseFile(databasePath, {
  maxResidents = DEFAULT_MAX_RESIDENTS,
} = {}) {
  if (typeof databasePath !== 'string' || !databasePath.trim() || databasePath === ':memory:') {
    throw scanError('INVALID_SOURCE_PATH', 'A filesystem path to a House SQLite database is required.');
  }
  if (!Number.isInteger(maxResidents) || maxResidents < 1 || maxResidents > MAX_RESIDENTS_LIMIT) {
    throw new TypeError(`maxResidents must be an integer between 1 and ${MAX_RESIDENTS_LIMIT}`);
  }

  const resolvedPath = path.resolve(databasePath);
  const initial = await inspectRegularFile(resolvedPath, { required: true });
  if (!initial.exists) {
    throw scanError('SOURCE_FILE_NOT_FOUND', 'The selected database file could not be found.');
  }

  let staged;
  let db;
  try {
    staged = await stageConsistentCopy(resolvedPath);
    try {
      db = new sqlite.Database(staged.stagedPath, { readOnly: true, timeout: 1000 });
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA trusted_schema = OFF');
      // Force SQLite to read the database header/schema here. Some invalid
      // files otherwise fail only on the first sqlite_master query below.
      db.prepare('PRAGMA schema_version').get();
      db.exec('BEGIN');
    } catch (error) {
      throw scanError('INVALID_SQLITE_DATABASE', 'The selected file could not be opened as a consistent SQLite database.', {
        sqliteCode: error.code || null,
      });
    }

    const tableNames = listTables(db);
    const residentsTable = findTable(tableNames, 'residents');
    if (!residentsTable) {
      throw scanError('NOT_A_HOUSE_DATABASE', 'The selected SQLite database does not contain a House residents table.');
    }

    const residentColumns = listColumns(db, residentsTable);
    const missingResidentColumns = REQUIRED_RESIDENT_COLUMNS.filter(column =>
      !findColumn(residentColumns, column),
    );
    if (missingResidentColumns.length > 0) {
      throw scanError(
        'UNSUPPORTED_RESIDENT_SCHEMA',
        'The source contains a residents table, but it does not have the required House identity fields.',
        { missingColumns: missingResidentColumns },
      );
    }

    const version = readSchemaVersion(db, tableNames);
    const sourceHouseId = readSourceHouseId(db, tableNames);
    const residentInventory = readResidents(db, residentsTable, residentColumns, maxResidents);
    const integrity = readIntegrity(db);
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode || 'unknown';
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get()?.version || null;
    const collections = readCollectionAvailability(tableNames);
    const relationshipPreview = readResidentRelationshipPreview(db, tableNames, residentInventory.residents);

    const warnings = [];
    if (version.status === 'unversioned') {
      warnings.push('The source has no schema_version table. Resident discovery succeeded, but import compatibility is unverified.');
    } else if (version.status === 'unknown') {
      warnings.push('The source schema version could not be determined. Resident discovery succeeded, but import compatibility is unverified.');
    } else if (version.status === 'older') {
      warnings.push(`The source schema (${version.version}) is older than this House build (${SCHEMA_VERSION}); an explicit compatibility adapter is required before import.`);
    } else if (version.status === 'newer') {
      warnings.push(`The source schema (${version.version}) is newer than this House build (${SCHEMA_VERSION}); compatibility is unverified.`);
    }
    if (!sourceHouseId) {
      warnings.push('The source House instance ID is unavailable. Duplicate-import detection will need owner review.');
    }
    if (staged.hasWal) {
      warnings.push('A WAL sidecar was included in the isolated scan copy. For the most reliable handoff, cleanly shut down the source House before copying its database.');
    }
    if (!integrity.ok) {
      warnings.push('SQLite quick_check reported integrity concerns. Do not import from this source until it has been repaired or independently verified.');
    }
    if (residentInventory.truncated) {
      warnings.push(`Only the first ${residentInventory.residents.length} of ${residentInventory.count} residents are shown; increase maxResidents to inspect the full list.`);
    }
    for (const [name, availability] of Object.entries(collections)) {
      if (availability.missing.length > 0) {
        warnings.push(`The source is missing ${availability.missing.length} table(s) from the ${name} collection; older-schema compatibility may be required.`);
      }
    }

    return {
      scan_id: randomUUID(),
      scanned_at: new Date().toISOString(),
      source_file_name: path.basename(resolvedPath),
      source_file_size_bytes: staged.sourceBytes,
      source_house_id: sourceHouseId,
      schema: {
        source_version: version.version,
        current_version: SCHEMA_VERSION,
        compatibility: version.status,
        sqlite_version: sqliteVersion,
        journal_mode: journalMode,
        integrity,
        table_count: tableNames.length,
        included_wal_sidecar: staged.hasWal,
        wal_size_bytes: staged.walBytes,
      },
      resident_count: residentInventory.count,
      residents: residentInventory.residents,
      residents_truncated: residentInventory.truncated,
      relationship_preview: relationshipPreview,
      collections,
      warnings,
    };
  } catch (error) {
    if (error instanceof ResidentDatabaseScanError || error instanceof TypeError) throw error;
    if (isInvalidSqliteFileError(error)) {
      throw scanError('INVALID_SQLITE_DATABASE', 'The selected file is not a readable SQLite database.');
    }
    throw scanError('SCAN_FAILED', 'The source database could not be scanned safely.', {
      causeCode: error.code || null,
    });
  } finally {
    if (db) {
      try { db.exec('ROLLBACK'); } catch {}
      try { db.close(); } catch {}
    }
    if (staged?.stagingDirectory) {
      try {
        await rm(staged.stagingDirectory, { recursive: true, force: true });
      } catch {
        // Cleanup failure must not hide the scan result or its primary error.
      }
    }
  }
}
