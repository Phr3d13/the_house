/**
 * Database Storage Layer
 * SQLite database with resident identity persistence using Node 26 built-in node:sqlite
 */

import sqlite from 'node:sqlite';
import path from 'path';
import fs from 'fs/promises';
import { hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { SCHEMA_VERSION, DATABASE_MIGRATIONS, INITIAL_DATA } from './schema.js';
import { createPairedBackup } from './paired-backups.js';
import { MAX_LIBRARY_SCAN_ITEMS } from '../library/limits.js';
import { isResidentCapability, RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT } from '../security/resident-capabilities.js';
import { requiresCapabilityOutcomeReview } from '../tool/capability-recovery.js';
import { resolveHouseTimeZone } from '../context/temporal-context.js';
import {
  canonicalResidentSnapshotJson,
  normalizeResidentSnapshotInput,
  normalizeResidentSnapshotSourceRefs,
} from '../continuity/resident-snapshot-contract.js';

// SQLite keeps the page cache in RAM up to this ceiling; it does not preallocate it.
// The mmap limit is a cap, not a reservation, and lets the OS page cache serve reads.
const SQLITE_CACHE_SIZE_KIB = 256 * 1024;
const SQLITE_MMAP_SIZE_BYTES = 1024 * 1024 * 1024;

// Helper function to create UUIDs
function createId() {
  return uuidv7();
}

function mapWorkRun(row) {
  return row ? {
    ...row,
    recovery_requires_owner_attestation: Number(row.recovery_requires_owner_attestation) === 1,
    archived: Boolean(row.archived_at),
  } : null;
}

function mapResidentSnapshotRequest(row) {
  if (!row) return null;
  return {
    ...row,
    source_event_cursor: Number(row.source_event_cursor),
    source_event_ids: JSON.parse(row.source_event_ids),
    source_refs: JSON.parse(row.source_refs),
    trigger_source_refs: row.trigger_source_refs
      ? JSON.parse(row.trigger_source_refs) : JSON.parse(row.source_refs),
    generation: Number(row.generation),
    attempt_count: Number(row.attempt_count),
  };
}

function mapLibraryReadingProgress(row) {
  if (!row) return null;
  const sourceChanged = row.source_fingerprint !== row.current_source_fingerprint;
  const progress = { ...row };
  delete progress.source_fingerprint;
  delete progress.current_source_fingerprint;
  return {
    ...progress,
    position: sourceChanged ? 0 : Number(row.position),
    status: sourceChanged ? 'in_progress' : (row.status || 'in_progress'),
    source_changed: sourceChanged,
    reached_end_at: sourceChanged ? null : (row.reached_end_at || null),
    completed_at: sourceChanged ? null : (row.completed_at || null),
  };
}

function mapResidentSnapshot(row) {
  if (!row) return null;
  return {
    ...row,
    snapshot_version: Number(row.snapshot_version),
    source_event_cursor: Number(row.source_event_cursor),
    source_event_ids: JSON.parse(row.source_event_ids),
    source_refs: JSON.parse(row.source_refs),
    payload: JSON.parse(row.snapshot_payload),
    pinned: Boolean(row.pinned_at),
    pinned_at: row.pinned_at || null,
  };
}

function mapConversationTurnRow(row) {
  if (!row) return null;
  const {
    stream_chunks_content: chunkContent = '',
    stream_chunks_sequence: chunkSequence = 0,
    ...turn
  } = row;
  return {
    ...turn,
    stream_content: (typeof turn.stream_content === 'string' ? turn.stream_content : '') +
      (typeof chunkContent === 'string' ? chunkContent : ''),
    stream_sequence: Math.max(Number(turn.stream_sequence) || 0, Number(chunkSequence) || 0),
  };
}

function conversationTurnStreamChunkProjection(alias = 'turn') {
  return `
    COALESCE((
      SELECT group_concat(content, '' ORDER BY sequence)
      FROM conversation_turn_stream_chunks
      WHERE turn_id = ${alias}.id
    ), '') AS stream_chunks_content,
    COALESCE((
      SELECT MAX(sequence)
      FROM conversation_turn_stream_chunks
      WHERE turn_id = ${alias}.id
    ), 0) AS stream_chunks_sequence
  `;
}

function snapshotReferenceLookups() {
  return {
    memory_ids: 'SELECT id FROM memories WHERE resident_id = ? AND id IN (__IDS__)',
    conversation_ids: 'SELECT id FROM conversations WHERE resident_id = ? AND id IN (__IDS__)',
    message_ids: 'SELECT message.id FROM conversation_messages message JOIN conversations conversation ON conversation.id = message.conversation_id WHERE conversation.resident_id = ? AND message.id IN (__IDS__)',
    turn_ids: 'SELECT id FROM conversation_turns WHERE resident_id = ? AND id IN (__IDS__)',
    work_run_ids: 'SELECT id FROM house_work_runs WHERE resident_id = ? AND id IN (__IDS__)',
    checkpoint_ids: 'SELECT id FROM house_work_checkpoints WHERE resident_id = ? AND id IN (__IDS__)',
    goal_ids: 'SELECT id FROM house_goals WHERE resident_id = ? AND id IN (__IDS__)',
    task_ids: 'SELECT id FROM house_tasks WHERE resident_id = ? AND id IN (__IDS__)',
    project_ids: 'SELECT project.id FROM house_projects project WHERE project.id IN (__IDS__) AND (project.owner_resident_id = ? OR EXISTS (SELECT 1 FROM house_project_members member WHERE member.project_id = project.id AND member.resident_id = ?))',
  };
}

function filterResidentSnapshotReferenceOwnership(db, residentId, sourceRefs) {
  const valid = {};
  const lookups = snapshotReferenceLookups();
  for (const [field, ids] of Object.entries(sourceRefs)) {
    if (!ids.length) {
      valid[field] = [];
      continue;
    }
    const placeholders = ids.map(() => '?').join(', ');
    const sql = lookups[field].replace('__IDS__', placeholders);
    const parameters = field === 'project_ids'
      ? [...ids, residentId, residentId]
      : [residentId, ...ids];
    const found = new Set(db.prepare(sql).all(...parameters).map(row => row.id));
    valid[field] = ids.filter(id => found.has(id));
  }
  return valid;
}

function validateResidentSnapshotReferenceOwnership(db, residentId, sourceRefs) {
  const valid = filterResidentSnapshotReferenceOwnership(db, residentId, sourceRefs);
  for (const [field, ids] of Object.entries(sourceRefs)) {
    if (valid[field].length !== ids.length) {
      throw new Error('Snapshot source reference ' + field + ' contains a missing record or a record not owned by this resident');
    }
  }
}

function serializeToolJournalResult(result, maxLength = 16384) {
  const serialized = JSON.stringify(result);
  if (serialized.length <= maxLength) return serialized;

  const summary = {
    _house_journal_truncated: true,
    original_length: serialized.length,
    ...(result && typeof result === 'object' && typeof result.success === 'boolean'
      ? { success: result.success } : {}),
    ...(result && typeof result === 'object' && typeof result.error === 'string'
      ? { error: result.error.slice(0, 500) } : {}),
  };
  let low = 0;
  let high = serialized.length;
  let best = JSON.stringify({ ...summary, preview: '' });
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({ ...summary, preview: serialized.slice(0, middle) });
    if (candidate.length <= maxLength) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

export class DatabaseStorage {
  /**
   * @param {string} databasePath - Path to SQLite database file
   */
  constructor(databasePath = './data/house.db') {
    this.databasePath = databasePath;
    this.db = null;
    this.initialized = false;
    this.serverInstance = null;
    this.instanceLeaseOwnerId = null;
    this.processIdentity = null;
  }

  async #readProcessIdentity(pid) {
    try {
      const [stat, bootId] = await Promise.all([
        fs.readFile(`/proc/${pid}/stat`, 'utf8'),
        fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      let machineId;
      try {
        machineId = (await fs.readFile('/etc/machine-id', 'utf8')).trim();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        machineId = (await fs.readFile('/var/lib/dbus/machine-id', 'utf8')).trim();
      }
      if (!machineId) throw new Error('Linux machine identity is unavailable');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen < 0) throw new Error('Unable to parse Linux process identity');
      const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
      const startTicks = fields[19];
      if (!startTicks) throw new Error('Linux process start time is unavailable');
      return { hostname: hostname(), machineId, bootId: bootId.trim(), pid, processStartTicks: startTicks };
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  }

  async #acquireInstanceLease() {
    this.processIdentity = await this.#readProcessIdentity(process.pid);
    if (!this.processIdentity) {
      throw new Error('Cannot establish this House process identity; database ownership was not acquired');
    }
    const ownerId = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Bootstrap before migrations so concurrent first-start processes also
      // serialize migration and initial-data writes through this same lease.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS house_instance_lease (
          id TEXT PRIMARY KEY NOT NULL DEFAULT 'primary' CHECK(id = 'primary'),
          owner_id TEXT NOT NULL,
          hostname TEXT NOT NULL,
          machine_id TEXT NOT NULL,
          boot_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          process_start_ticks TEXT NOT NULL,
          acquired_at TEXT NOT NULL
        )
      `);
      const current = this.db.prepare(
        "SELECT * FROM house_instance_lease WHERE id = 'primary'"
      ).get();

      if (current) {
        if (current.machine_id !== this.processIdentity.machineId) {
          throw new Error(
            `House database is owned by a different machine (host "${current.hostname}", PID ${current.pid}); refusing takeover because remote process death cannot be verified. SQLite databases must be owned from one machine.`
          );
        }

        let priorProcessIsAlive = false;
        if (current.boot_id === this.processIdentity.bootId) {
          const priorIdentity = await this.#readProcessIdentity(current.pid);
          priorProcessIsAlive = Boolean(
            priorIdentity && priorIdentity.processStartTicks === String(current.process_start_ticks)
          );
        }

        if (priorProcessIsAlive) {
          throw new Error(
            `House database is already owned by live process ${current.pid} on ${current.hostname} (owner ${current.owner_id}). Stop that server before starting another instance.`
          );
        }

        // Same host, but the recorded process no longer exists (or the host
        // rebooted). A PID match alone is never sufficient: start ticks and
        // boot identity protect against PID reuse.
        this.db.prepare("DELETE FROM house_instance_lease WHERE id = 'primary'").run();
      }

      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO house_instance_lease
          (id, owner_id, hostname, machine_id, boot_id, pid, process_start_ticks, acquired_at)
        VALUES ('primary', :owner_id, :hostname, :machine_id, :boot_id, :pid, :start_ticks, :now)
      `).run({
        ':owner_id': ownerId,
        ':hostname': this.processIdentity.hostname,
        ':machine_id': this.processIdentity.machineId,
        ':boot_id': this.processIdentity.bootId,
        ':pid': process.pid,
        ':start_ticks': this.processIdentity.processStartTicks,
        ':now': now,
      });
      this.db.exec('COMMIT');
      this.instanceLeaseOwnerId = ownerId;
      return this.getInstanceLease();
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getInstanceLease() {
    if (!this.db) return null;
    return this.db.prepare("SELECT * FROM house_instance_lease WHERE id = 'primary'").get() || null;
  }

  async releaseInstanceLease() {
    if (!this.db || !this.instanceLeaseOwnerId) return false;
    const result = this.db.prepare(
      "DELETE FROM house_instance_lease WHERE id = 'primary' AND owner_id = :owner_id"
    ).run({ ':owner_id': this.instanceLeaseOwnerId });
    this.instanceLeaseOwnerId = null;
    return result.changes === 1;
  }

  /**
   * Set the server instance reference (for runtime integration access)
   * @param {Object} server - Server instance
   */
  setServerInstance(server) {
    this.serverInstance = server;
  }

  /**
   * Get the server instance reference
   * @returns {Object|null} Server instance or null
   */
  getServerInstance() {
    return this.serverInstance;
  }

  /**
   * Get the database connection (for advanced operations)
   */
  getDatabase() {
    return this.db;
  }

  /**
   * Configure this connection to use available RAM for database working data.
   * Keep FULL synchronous durability; TRUNCATE changes only rollback-journal cleanup.
   */
  #configureDatabasePerformance() {
    this.db.exec(`PRAGMA cache_size = -${SQLITE_CACHE_SIZE_KIB}`);
    this.db.exec('PRAGMA temp_store = MEMORY');
    this.db.exec('PRAGMA synchronous = FULL');

    // mmap_size is connection-local and caps memory-mapped database reads. It
    // does not reserve this amount of physical memory.
    if (this.databasePath !== ':memory:') {
      this.db.exec(`PRAGMA mmap_size = ${SQLITE_MMAP_SIZE_BYTES}`);

      // Acquire the exclusive House database lease before changing the
      // persistent journal mode. If another SQLite reader temporarily prevents
      // the switch, retain SQLite's existing safe journal mode and
      // report the fallback rather than making House unavailable.
      try {
        const result = this.db.prepare('PRAGMA journal_mode = TRUNCATE').get();
        const mode = String(result?.journal_mode || '').toLowerCase();
        if (mode !== 'truncate') {
          console.warn(
            `[House storage] Could not enable TRUNCATE journaling (SQLite kept journal_mode=${mode || 'unknown'}); continuing with the existing journal mode.`,
          );
        }
      } catch (error) {
        console.warn(
          `[House storage] Could not enable TRUNCATE journaling; continuing with the existing journal mode: ${error.message}`,
        );
      }
    }
  }

  /**
   * Initialize the database connection and run migrations
   */
  async initialize() {
    if (this.initialized) return;

    // Ensure data directory exists
    const dataDir = path.dirname(this.databasePath);
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });

    // Connect to database. Apply private file permissions as soon as SQLite
    // confirms the file is open, before any House records are written.
    // Windows ACLs are inherited from the containing directory and are not
    // controlled by POSIX chmod bits.
    // node:sqlite's Database constructor opens the connection
    // synchronously. It does not accept the callback used by the separate
    // sqlite3 package; wrapping it in a callback Promise leaves startup
    // permanently pending because that callback is never invoked.
    this.db = new sqlite.Database(this.databasePath);
    if (process.platform !== 'win32' && this.databasePath !== ':memory:') {
      await fs.chmod(this.databasePath, 0o600);
      // Existing WAL/journal sidecars can survive an unclean prior shutdown.
      // Secure them before migrations or recovery code reads their contents.
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          await fs.chmod(`${this.databasePath}${suffix}`, 0o600);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      // The installation lease must be the first schema mutation. If
      // schema_version were created before the lease, two simultaneous first
      // starts could both mutate the database before exclusive ownership.
      await this.#acquireInstanceLease();
      this.#configureDatabasePerformance();
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_version (
          version TEXT PRIMARY KEY,
          applied_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this.db.exec(`CREATE TABLE IF NOT EXISTS house_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value)), updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
      await this.#runMigrations();

      // Every database receives one immutable House social instance identity.
      // It is created once, under the database's exclusive instance lease.
      this.db.prepare(`
        INSERT OR IGNORE INTO house_social_instance (id, instance_uuid)
        VALUES ('primary', :instance_uuid)
      `).run({ ':instance_uuid': randomUUID() });

      const existingVersion = this.db.prepare('SELECT version FROM schema_version LIMIT 1').get();
      if (!existingVersion || !existingVersion.version) this.#insertInitialData();

      // Reconcile canonical community and resident rooms under the exclusive
      // database lease on every startup. Unresolved legacy rooms are never
      // inferred from names, participants, or old resident membership rows.
      this.ensureCanonicalRooms();
      this.ensureRoleOffices();

      // Safe only after exclusive process ownership has been established.
      const staleResidents = this.getStaleResidents(300);
      if (staleResidents.length > 0) {
        console.warn(`Found ${staleResidents.length} resident(s) with stale heartbeats - marking for crash recovery`);
        for (const resident of staleResidents) this.setCrashRecovery(resident.id, true);
      }

      // Conversation-turn recovery is coordinated by HouseServer only after
      // the runtime adapter has initialized successfully. Acquiring a DB lease
      // alone does not prove that a prior backend run is no longer executing.
      this.initialized = true;
    } catch (error) {
      try { await this.releaseInstanceLease(); } catch {}
      try { this.db.close(); } catch {}
      this.db = null;
      throw error;
    }
  }

  /**
   * Close the database connection
   */
  async close() {
    if (this.db) {
      // Flush while still holding ownership. Release is the final DB mutation,
      // so a new server cannot enter while this instance is still checkpointing.
      try {
        this.db.exec('PRAGMA wal_checkpoint(FULL)');
      } catch (e) {
        console.error('WAL checkpoint error:', e.message);
      }
      try {
        await this.releaseInstanceLease();
      } catch (error) {
        // Closing the connection still allows a later owner to prove that
        // this process is gone and reclaim the stale lease safely.
        console.error('Database lease release error:', error.message);
      }
      this.db.close();
      this.db = null;
      this.initialized = false;
    }
  }

  /**
   * Run database migrations
   */
  async #runMigrations() {
    // Check current version
    // schema_version retains one row per applied migration. Several
    // migrations can share the same SQLite-second applied_at timestamp, so
    // ordering by applied_at alone can select an older version and rerun DDL.
    // Compare all recorded versions semantically instead of relying on row order.
    const recordedVersions = this.db.prepare(
      'SELECT version FROM schema_version'
    ).all().map(row => row.version).filter(version => typeof version === 'string');

    const currentVersion = recordedVersions.reduce(
      (latest, version) => !latest || this.#compareVersions(version, latest) > 0
        ? version
        : latest,
      null
    );

    const migrations = DATABASE_MIGRATIONS.filter(
      (m) => !currentVersion || this.#compareVersions(m.version, currentVersion) > 0
    );

    // Existing installations get a complete pre-migration recovery point.
    // The database lease is already held, but residents and runtime work have
    // not been admitted yet; createPairedBackup uses this exact SQLite
    // connection and copies the entire Spaces tree before any schema changes.
    const hasExistingResidentTable = Boolean(this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'residents'"
    ).get());
    if (migrations.length > 0 && hasExistingResidentTable) {
      try {
        const backup = await createPairedBackup({
          databasePath: this.databasePath,
          spacesPath: path.join(path.dirname(this.databasePath), 'spaces'),
          backupRoot: path.join(path.dirname(this.databasePath), 'backups'),
          sourceDb: this.db,
          allowLeaseOwner: true,
          reason: 'pre-migration',
        });
        console.info('[House storage] Created pre-migration paired backup:', backup.backup_path);
      } catch (error) {
        throw new Error('House migration stopped because the required paired database + Spaces backup could not be verified', {
          cause: error,
        });
      }
    }

    for (const migration of migrations) {
      let columnsExist = false;
      
      // Check if columns already exist before adding for known migrations
      if (migration.version === '1.1.0') {
        // Check if shutdown_lock column exists using table_info
        const columnCheck = this.db.prepare(
          "PRAGMA table_info(residents)"
        ).all();
        
        columnsExist = columnCheck.some(col => col.name === 'shutdown_lock');
        
        if (!columnsExist) {
          // Column doesn't exist, run migration
          this.db.exec(migration.up);
        } else {
          // Column exists, just update schema version
          this.db.prepare(
            'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
          ).run({ ':version': migration.version });
        }
      } else if (migration.transactional === true) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db.exec(migration.up);
          const violations = this.db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) {
            throw new Error(
              `Migration ${migration.version} would leave ${violations.length} foreign-key violation(s)`,
            );
          }
          this.db.prepare(
            'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
          ).run({ ':version': migration.version });
          this.db.exec('COMMIT');
        } catch (error) {
          try { this.db.exec('ROLLBACK'); } catch { /* no active transaction */ }
          throw error;
        }
        continue;
      } else if (migration.requiresForeignKeysOff === true) {
        // This migration rebuilds a parent table referenced by work checkpoints.
        // Disable enforcement before the transaction, then validate all
        // relationships before committing the rebuilt parent table.
        this.db.exec('PRAGMA foreign_keys = OFF');
        try {
          this.db.exec('BEGIN IMMEDIATE');
          this.db.exec(migration.up);
          const violations = this.db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) {
            throw new Error(
              `Migration ${migration.version} would leave ${violations.length} foreign-key violation(s)`,
            );
          }
          this.db.prepare(
            'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
          ).run({ ':version': migration.version });
          this.db.exec('COMMIT');
        } catch (error) {
          try { this.db.exec('ROLLBACK'); } catch { /* no active transaction */ }
          throw error;
        } finally {
          this.db.exec('PRAGMA foreign_keys = ON');
        }
        continue;
      } else if (migration.version === '1.22.0') {
        // A prior startup may have applied one or both columns before failing
        // to record the migration version. Reconcile each schema element
        // independently so startup safely resumes from a partially applied
        // migration instead of failing on duplicate columns.
        const columnCheck = this.db.prepare(
          "PRAGMA table_info(conversation_turns)"
        ).all();
        const columnNames = new Set(columnCheck.map(col => col.name));

        if (!columnNames.has('stream_content')) {
          this.db.exec("ALTER TABLE conversation_turns ADD COLUMN stream_content TEXT NOT NULL DEFAULT ''");
        }
        if (!columnNames.has('stream_sequence')) {
          this.db.exec('ALTER TABLE conversation_turns ADD COLUMN stream_sequence INTEGER NOT NULL DEFAULT 0');
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_conversation_turns_partial_stream
          ON conversation_turns(conversation_id, status, updated_at)
        `);
        this.db.prepare(
          'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
        ).run({ ':version': migration.version });
        columnsExist = true;
      } else if (migration.version === '1.2.0') {
        // Check if runtime_info column exists
        const columnCheck = this.db.prepare(
          "PRAGMA table_info(residents)"
        ).all();
        
        columnsExist = columnCheck.some(col => col.name === 'runtime_info');
        
        if (!columnsExist) {
          // Column doesn't exist, run migration
          this.db.exec(migration.up);
        } else {
          // Column exists, just update schema version
          this.db.prepare(
            'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
          ).run({ ':version': migration.version });
        }
      } else {
        this.db.exec(migration.up);
      }

      // Update version tracking (except when we already did it above)
      if ((migration.version !== '1.1.0' || !columnsExist) && (migration.version !== '1.2.0' || !columnsExist)) {
        this.db.prepare(
          'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
        ).run({ ':version': migration.version });
      }
    }
  }

  /**
   * Compare two version strings
   */
  #compareVersions(v1, v2) {
    const parts1 = v1.split('.').map(Number);
    const parts2 = v2.split('.').map(Number);

    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
      const num1 = parts1[i] || 0;
      const num2 = parts2[i] || 0;

      if (num1 > num2) return 1;
      if (num1 < num2) return -1;
    }

    return 0;
  }

  /**
   * Insert initial data into the database
   */
  #insertInitialData() {
    this.db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)')
      .run({ ':version': SCHEMA_VERSION });
  }

  // ==================== House Social Identity ====================

  getHouseSocialInstance() {
    return this.db.prepare(`
      SELECT instance_uuid, datetime(created_at) AS created_at
      FROM house_social_instance WHERE id = 'primary'
    `).get() || null;
  }

  // ==================== House Configuration ====================
  getHouseSettings() {
    const rows = this.db.prepare('SELECT key, value FROM house_settings').all();
    const settings = {};
    for (const row of rows) { try { settings[row.key] = JSON.parse(row.value); } catch {} }
    return {
      default_model: settings.default_model || 'ollama/qwen3:0.6b',
      owner_display_name: settings.owner_display_name || 'Owner',
    };
  }
  updateHouseSettings(updates = {}) {
    for (const key of ['default_model', 'owner_display_name']) if (updates[key] !== undefined)
      this.db.prepare(`INSERT INTO house_settings (key, value, updated_at) VALUES (:key, :value, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
      .run({ ':key': key, ':value': JSON.stringify(updates[key]) });
    return this.getHouseSettings();
  }

  // Resident autonomy configuration is House-owned and defaults OFF. Keeping
  // it in the existing key/value settings table avoids coupling it to Letta.
  getResidentAutonomySettings(residentId) {
    const row = this.db.prepare(
      'SELECT value FROM house_settings WHERE key = :key'
    ).get({ ':key': `resident_autonomy:${residentId}` });
    let stored = {};
    try { stored = row ? JSON.parse(row.value) : {}; } catch {}
    // Persist timeout policy migrations rather than only presenting a
    // computed value. Otherwise old defaults reappear on every read and remain
    // in storage indefinitely.
    let timeoutPolicyChanged = false;
    if (row && stored.timeout_ms === 60000 && (stored.timeout_policy_version ?? 0) < 2) {
      stored = { ...stored, timeout_ms: 180000, timeout_policy_version: 2 };
      timeoutPolicyChanged = true;
    }
    if (row && stored.timeout_ms === 180000 && (stored.timeout_policy_version ?? 0) < 3) {
      stored = { ...stored, timeout_ms: 600000, timeout_policy_version: 3 };
      timeoutPolicyChanged = true;
    }
    if (row && stored.timeout_ms === 600000 && (stored.timeout_policy_version ?? 0) < 4) {
      stored = { ...stored, timeout_ms: 1800000, timeout_policy_version: 4 };
      timeoutPolicyChanged = true;
    }
    if (row && stored.timeout_policy_version !== 5) {
      const maxTimeout = 12 * 60 * 60 * 1000;
      const softTimeout = Number.isSafeInteger(stored.timeout_ms) && stored.timeout_ms >= 1000
        ? Math.min(maxTimeout, stored.timeout_ms) : 1800000;
      const defaultExtendedTimeout = Math.min(maxTimeout, Math.max(60 * 60 * 1000, softTimeout + 30 * 60 * 1000));
      const extendedTimeout = Number.isSafeInteger(stored.extended_timeout_ms)
        ? Math.min(maxTimeout, Math.max(softTimeout, stored.extended_timeout_ms))
        : defaultExtendedTimeout;
      const defaultHardTimeout = Math.min(maxTimeout, Math.max(2 * 60 * 60 * 1000, extendedTimeout + 60 * 60 * 1000));
      const hardTimeout = Number.isSafeInteger(stored.hard_timeout_ms)
        ? Math.min(maxTimeout, Math.max(extendedTimeout, stored.hard_timeout_ms))
        : defaultHardTimeout;
      stored = {
        ...stored,
        timeout_ms: softTimeout,
        extended_timeout_ms: extendedTimeout,
        hard_timeout_ms: hardTimeout,
        timeout_policy_version: 5,
      };
      timeoutPolicyChanged = true;
    }
    if (row && timeoutPolicyChanged) {
      this.db.prepare(`UPDATE house_settings
        SET value = :value, updated_at = CURRENT_TIMESTAMP
        WHERE key = :key`).run({
          ':key': 'resident_autonomy:' + residentId,
          ':value': JSON.stringify(stored),
        });
    }
    return {
      enabled: false,
      interval_minutes: 360,
      timeout_ms: stored.timeout_ms ?? 1800000,
      extended_timeout_ms: stored.extended_timeout_ms ?? 3600000,
      hard_timeout_ms: stored.hard_timeout_ms ?? 7200000,
      timeout_policy_version: 5,
      last_wake_at: null,
      next_wake_at: null,
      last_status: null,
      last_error: null,
      last_dreamed_at: null,
      last_dream_attempted_at: null,
      last_dream_status: null,
      last_dream_trigger: null,
      last_dream_error: null,
      last_dream_experience_count: 0,
      last_dream_memory_count: 0,
      last_dream_desire_count: 0,
      last_dream_desire_error: null,
      ...stored,
    };
  }

  updateResidentAutonomySettings(residentId, settings) {
    if (typeof residentId !== 'string' || !residentId) {
      throw new TypeError('Resident ID is required for autonomy settings');
    }
    this.db.prepare(`INSERT INTO house_settings (key, value, updated_at)
      VALUES (:key, :value, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
      .run({
        ':key': `resident_autonomy:${residentId}`,
        ':value': JSON.stringify(settings),
      });
    return this.getResidentAutonomySettings(residentId);
  }

  // ==================== Resident CRUD Operations ====================

  /**
   * Create a new resident
   * @param {Object} resident - Resident data
   * @param {string} resident.name - Resident name
   * @param {string} resident.system_prompt - System prompt for runtime initialization
   * @param {Object} resident.state - Resident state (JSON object)
   * @returns {Object} Created resident
   */
  createResident(resident) {
    const { id, name, system_prompt, state } = resident;

    // State is already a JSON string from the schema transform, so use it directly
    const stateValue = typeof state === 'string' ? state : JSON.stringify(state);

    this.db.prepare(
      `INSERT INTO residents (id, name, system_prompt, state, created_at, updated_at)
       VALUES (:id, :name, :system_prompt, :state, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run({
      ':id': id,
      ':name': name,
      ':system_prompt': system_prompt,
      ':state': stateValue,
    });

    try {
      this.ensureResidentRoom(id);
    } catch (error) {
      // Do not leave a partially created identity without its required home.
      this.db.prepare('DELETE FROM residents WHERE id = :id').run({ ':id': id });
      throw error;
    }

    return this.getResident(id);
  }

  /**
   * Retrieve a resident by ID
   * @param {string} id - Resident ID
   * @returns {Object|null} Resident or null if not found
   */
  getResident(id) {
    const row = this.db.prepare(
      `SELECT id, name, system_prompt, state, status, status_reason, status_updated_at,
               runtime_info, datetime(created_at) as created_at, datetime(updated_at) as updated_at
       FROM residents WHERE id = :id`
    ).get({ ':id': id });

    if (!row) return null;

    let parsedState;
    if (typeof row.state === 'string') {
      try {
        parsedState = JSON.parse(row.state);
      } catch (e) {
        parsedState = row.state;
      }
    } else {
      parsedState = row.state;
    }

    let parsedRuntimeInfo;
    if (row.runtime_info) {
      try {
        parsedRuntimeInfo = JSON.parse(row.runtime_info);
      } catch (e) {
        parsedRuntimeInfo = row.runtime_info;
      }
    }

    return {
      ...row,
      state: parsedState,
      runtime_info: parsedRuntimeInfo,
    };
  }

  /**
   * List all residents
   * @param {Object} options - Query options
   * @param {number} options.page - Page number
   * @param {number} options.perPage - Items per page
   * @param {string} options.status - Filter by status (active/deactivated)
   * @returns {Object} Paginated residents
   */
  listResidents(options = {}) {
    const { page = 1, perPage = 20, status } = options;
    const offset = (page - 1) * perPage;

    // Get total count
    let total = 0;
    if (status) {
      total = this.db.prepare('SELECT COUNT(*) as total FROM residents WHERE status = :status')
        .get({ ':status': status }).total;
    } else {
      total = this.db.prepare('SELECT COUNT(*) as total FROM residents').get().total;
    }

    // Get paginated residents
    const params = {
      ':limit': perPage,
      ':offset': offset,
    };
    if (status) {
      params[':status'] = status;
    }

    const rows = this.db.prepare(
      `SELECT id, name, system_prompt, state, status, status_reason, status_updated_at,
               runtime_info, datetime(created_at) as created_at, datetime(updated_at) as updated_at
       FROM residents ${status ? 'WHERE status = :status' : ''}
       ORDER BY created_at DESC, rowid DESC
       LIMIT :limit OFFSET :offset`
    ).all(params);

    return {
      data: rows.map((row) => {
        let parsedState;
        if (typeof row.state === 'string') {
          try {
            parsedState = JSON.parse(row.state);
          } catch (e) {
            parsedState = row.state;
          }
        } else {
          parsedState = row.state;
        }

        let parsedRuntimeInfo;
        if (row.runtime_info) {
          try {
            parsedRuntimeInfo = JSON.parse(row.runtime_info);
          } catch (e) {
            parsedRuntimeInfo = row.runtime_info;
          }
        }

        return {
          ...row,
          state: parsedState,
          runtime_info: parsedRuntimeInfo,
        };
      }),
      pagination: {
        page,
        per_page: perPage,
        total,
        total_pages: Math.ceil(total / perPage),
      },
    };
  }

  /**
   * Update a resident
   * @param {string} id - Resident ID
   * @param {Object} updates - Updates to apply
   * @returns {Object|null} Updated resident or null if not found
   */
  updateResident(id, updates) {
    const existing = this.getResident(id);
    if (!existing) return null;

    const { name, system_prompt, state, status, status_reason, runtime_info } = updates;

    // Build dynamic update query
    const fields = [];
    const params = { ':id': id };

    if (name !== undefined) {
      fields.push('name = :name');
      params[':name'] = name;
    }

    if (system_prompt !== undefined) {
      fields.push('system_prompt = :system_prompt');
      params[':system_prompt'] = system_prompt;
    }

    if (state !== undefined) {
      fields.push('state = :state');
      // State is already a JSON string from the schema transform
      params[':state'] = typeof state === 'string' ? state : JSON.stringify(state);
    }

    if (status !== undefined) {
      fields.push('status = :status');
      params[':status'] = status;
    }

    if (status_reason !== undefined) {
      fields.push('status_reason = :status_reason');
      params[':status_reason'] = status_reason;
    }

    if (runtime_info !== undefined) {
      fields.push('runtime_info = :runtime_info');
      params[':runtime_info'] = typeof runtime_info === 'string' ? runtime_info : JSON.stringify(runtime_info);
    }

    fields.push('updated_at = CURRENT_TIMESTAMP');

    this.db.prepare(`UPDATE residents SET ${fields.join(', ')} WHERE id = :id`).run(params);

    return this.getResident(id);
  }

  /**
   * Reactivate a previously deactivated resident.
   * Runtime recovery is lazy and uses the House-owned runtime association
   * when the resident next starts a turn.
   */
  activateResident(id) {
    const existing = this.getResident(id);
    if (!existing) return null;
    return this.updateResident(id, {
      status: 'active',
      status_reason: null,
    });
  }

  /**
   * Deactivate a resident
   * @param {string} id - Resident ID
   * @param {string} reason - Reason for deactivation
   * @returns {Object|null} Updated resident or null if not found
   */
  deactivateResident(id, reason = null) {
    return this.updateResident(id, {
      status: 'deactivated',
      status_reason: reason,
    });
  }

  /**
   * Delete a resident
   * @param {string} id - Resident ID
   * @returns {boolean} True if deleted; false if not found or provider recovery is unresolved
   */
  deleteResident(id) {
    const existing = this.getResident(id);
    if (!existing) return false;

    // Do not cascade away the only durable evidence of a provider operation
    // that may still be executing. The owner must confirm the exact request is
    // idle before a resident and its recovery history can be deleted.
    if (this.countUnresolvedProviderAttemptsForResident(id) > 0) return false;

    this.db.prepare('DELETE FROM residents WHERE id = :id').run({ ':id': id });
    return true;
  }

  // ==================== Room Operations ====================

  getCanonicalRoom(purpose, ownerKind, ownerId) {
    if (!['common', 'resident_home'].includes(purpose) ||
        !['house', 'resident'].includes(ownerKind) ||
        typeof ownerId !== 'string' || !ownerId) return null;
    return this.db.prepare(
      'SELECT rooms.id, rooms.name, rooms.description, rooms.type, rooms.owner_kind, rooms.owner_id, ' +
      'canonical.purpose AS canonical_purpose, ' +
      "strftime('%Y-%m-%dT%H:%M:%SZ', rooms.created_at) AS created_at, " +
      "strftime('%Y-%m-%dT%H:%M:%SZ', rooms.updated_at) AS updated_at " +
      'FROM house_canonical_rooms canonical JOIN rooms ON rooms.id = canonical.room_id ' +
      'WHERE canonical.purpose = :purpose AND canonical.owner_kind = :owner_kind AND canonical.owner_id = :owner_id'
    ).get({ ':purpose': purpose, ':owner_kind': ownerKind, ':owner_id': ownerId }) || null;
  }

  isCanonicalRoom(roomId) {
    return Boolean(typeof roomId === 'string' && this.db.prepare(
      'SELECT 1 FROM house_canonical_rooms WHERE room_id = :room_id'
    ).get({ ':room_id': roomId }));
  }

  isCanonicalHouseRoom(roomId) {
    return Boolean(typeof roomId === 'string' && this.db.prepare(
      "SELECT 1 FROM house_canonical_rooms WHERE room_id = :room_id AND purpose = 'common' AND owner_kind = 'house' AND owner_id = 'house-owner'"
    ).get({ ':room_id': roomId }));
  }

  isRoomAccessibleToActor(roomId, actorKind, actorId) {
    if (!['user', 'resident'].includes(actorKind) ||
        typeof actorId !== 'string' || !actorId.trim() ||
        !this.getRoom(roomId)) return false;
    if (actorKind === 'user') {
      const user = this.getHouseUser(actorId);
      if (!user || user.status !== 'active') return false;
    } else {
      const resident = this.getResident(actorId);
      if (!resident || (resident.status && resident.status !== 'active')) return false;
    }
    return this.isCanonicalHouseRoom(roomId) ||
      this.isRoomOwner(roomId, actorKind, actorId) ||
      this.isRoomMemberForActor(roomId, actorKind, actorId);
  }

  getRoomConversationHistoryAccess(conversationId, actorKind, actorId) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) return { allowed: false, after_sequence: null };
    if (!conversation.room_id) {
      return { allowed: true, history_access: 'all_history', after_sequence: null };
    }
    if (!this.isRoomAccessibleToActor(conversation.room_id, actorKind, actorId)) {
      return { allowed: false, after_sequence: null };
    }
    const membership = this.getRoomMemberForActor(conversation.room_id, actorKind, actorId);
    let afterSequence = membership?.history_access === 'from_acceptance'
      ? Math.max(0, Number(membership.history_access_after_sequence) || 0)
      : null;

    // Room membership does not imply participation in every conversation.
    // When an individual is admitted to a thread later, start their visible
    // history at that conversation acceptance boundary as well.
    if (['user', 'resident'].includes(actorKind)) {
      const participant = this.db.prepare(`
        SELECT joined_after_sequence, joined_at
        FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = :actor_kind AND participant_id = :actor_id
          AND status = 'accepted'
      `).get({
        ':conversation_id': conversationId,
        ':actor_kind': actorKind,
        ':actor_id': actorId,
      });
      // Only an explicitly persisted sequence is precise enough to enforce.
      // joined_at uses SQLite's second-resolution timestamp, so deriving a
      // cursor from it can hide messages posted later in that same second for
      // participants who were accepted when the conversation was created.
      if (participant && participant.joined_after_sequence !== null &&
          participant.joined_after_sequence !== undefined) {
        const boundary = Math.max(0, Number(participant.joined_after_sequence) || 0);
        afterSequence = afterSequence === null ? boundary : Math.max(afterSequence, boundary);
      }
    }

    return {
      allowed: true,
      history_access: membership?.history_access || 'all_history',
      after_sequence: afterSequence,
    };
  }

  #ensureCanonicalRoom(purpose, ownerKind, ownerId, { name, type, description }) {
    const current = this.getCanonicalRoom(purpose, ownerKind, ownerId);
    if (current) return current;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const raced = this.getCanonicalRoom(purpose, ownerKind, ownerId);
      if (raced) {
        this.db.exec('COMMIT');
        return raced;
      }

      // Adoption is limited to explicit ownership metadata. Legacy records
      // remain untouched and are never guessed to be canonical.
      const candidate = purpose === 'common'
        ? this.db.prepare("SELECT id FROM rooms WHERE type = 'commons' AND owner_kind = 'house' AND owner_id = 'house-owner' ORDER BY created_at ASC, rowid ASC LIMIT 1").get()
        : this.db.prepare("SELECT id FROM rooms WHERE type = 'private' AND owner_kind = 'resident' AND owner_id = :owner_id ORDER BY created_at ASC, rowid ASC LIMIT 1").get({ ':owner_id': ownerId });
      const roomId = candidate?.id || createId();
      if (!candidate) {
        this.db.prepare(
          'INSERT INTO rooms (id, name, description, type, owner_kind, owner_id, created_at, updated_at) ' +
          'VALUES (:id, :name, :description, :type, :owner_kind, :owner_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'
        ).run({
          ':id': roomId, ':name': name, ':description': description,
          ':type': type, ':owner_kind': ownerKind, ':owner_id': ownerId,
        });
      }

      if (purpose === 'resident_home') {
        this.db.prepare(
          "INSERT INTO house_room_members (room_id, member_kind, member_id, role, history_access, joined_at) " +
          "VALUES (:room_id, 'resident', :owner_id, 'admin', 'all_history', CURRENT_TIMESTAMP) " +
          "ON CONFLICT(room_id, member_kind, member_id) DO UPDATE SET role = 'admin', history_access = 'all_history'"
        ).run({ ':room_id': roomId, ':owner_id': ownerId });
      }

      this.db.prepare(
        'INSERT INTO house_canonical_rooms (purpose, owner_kind, owner_id, room_id, created_at) ' +
        'VALUES (:purpose, :owner_kind, :owner_id, :room_id, CURRENT_TIMESTAMP)'
      ).run({
        ':purpose': purpose, ':owner_kind': ownerKind, ':owner_id': ownerId, ':room_id': roomId,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getCanonicalRoom(purpose, ownerKind, ownerId);
  }

  ensureCanonicalHouseRoom() {
    return this.#ensureCanonicalRoom('common', 'house', 'house-owner', {
      name: 'Common Room',
      type: 'commons',
      description: 'The shared community room for authorized members of this House.',
    });
  }

  ensureResidentRoom(residentId) {
    const resident = this.getResident(residentId);
    if (!resident) throw new Error('Cannot provision a Resident Room for an unknown resident');
    return this.#ensureCanonicalRoom('resident_home', 'resident', residentId, {
      name: `${resident.name}'s Room`,
      type: 'private',
      description: `Private conversational home for ${resident.name}.`,
    });
  }

  ensureCanonicalRooms() {
    const commonRoom = this.ensureCanonicalHouseRoom();
    const residents = this.db.prepare('SELECT id FROM residents ORDER BY created_at ASC, id ASC').all();
    const residentRooms = residents.map(resident => this.ensureResidentRoom(resident.id));
    return { common_room: commonRoom, resident_rooms: residentRooms };
  }


  // ==================== Durable Role and Appointment Operations ====================

  #recordRoleEvent({ roleId, eventType, actorKind = 'owner', actorId, subjectResidentId = null, details = {} }) {
    this.db.prepare('INSERT INTO house_role_events (id, role_id, event_type, actor_kind, actor_id, subject_resident_id, details, created_at) VALUES (:id, :role_id, :event_type, :actor_kind, :actor_id, :subject_resident_id, :details, CURRENT_TIMESTAMP)')
      .run({
        ':id': createId(), ':role_id': roleId, ':event_type': eventType,
        ':actor_kind': actorKind, ':actor_id': actorId,
        ':subject_resident_id': subjectResidentId, ':details': JSON.stringify(details),
      });
  }

  isRoleOfficeRoom(roomId) {
    if (typeof roomId !== 'string' || !roomId) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM house_role_offices WHERE room_id = :room_id').get({ ':room_id': roomId }));
  }

  getRoleOffice(roleId) {
    const row = this.db.prepare('SELECT role_id, room_id, datetime(created_at) AS created_at FROM house_role_offices WHERE role_id = :role_id')
      .get({ ':role_id': roleId });
    return row ? { ...row, room: this.getRoom(row.room_id) } : null;
  }

  getCurrentRoleAssignment(roleId) {
    return this.db.prepare('SELECT id, role_id, resident_id, assigned_by_kind, assigned_by_id, datetime(assigned_at) AS assigned_at FROM house_role_assignments WHERE role_id = :role_id AND ended_at IS NULL')
      .get({ ':role_id': roleId }) || null;
  }

  getRoleAssignment(assignmentId) {
    return this.db.prepare('SELECT id, role_id, resident_id, assigned_by_kind, assigned_by_id, datetime(assigned_at) AS assigned_at, datetime(ended_at) AS ended_at, ended_by_kind, ended_by_id, end_reason FROM house_role_assignments WHERE id = :id')
      .get({ ':id': assignmentId }) || null;
  }

  getRole(roleId) {
    const role = this.db.prepare('SELECT id, slug, name, description, charter, status, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at, datetime(retired_at) AS retired_at FROM house_roles WHERE id = :id')
      .get({ ':id': roleId });
    if (!role) return null;
    return { ...role, office: this.getRoleOffice(roleId), current_assignment: this.getCurrentRoleAssignment(roleId) };
  }

  listRoles({ includeRetired = false } = {}) {
    const rows = this.db.prepare('SELECT id FROM house_roles ' +
      (includeRetired ? '' : "WHERE status = 'active' ") +
      'ORDER BY name COLLATE NOCASE ASC, id ASC').all();
    return rows.map(row => this.getRole(row.id));
  }

  listRoleAssignments(roleId, { limit = 100, offset = 0 } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Role assignment pagination is invalid');
    }
    return this.db.prepare('SELECT id, role_id, resident_id, assigned_by_kind, assigned_by_id, datetime(assigned_at) AS assigned_at, datetime(ended_at) AS ended_at, ended_by_kind, ended_by_id, end_reason FROM house_role_assignments WHERE role_id = :role_id ORDER BY assigned_at DESC, id DESC LIMIT :limit OFFSET :offset')
      .all({ ':role_id': roleId, ':limit': limit, ':offset': offset });
  }

  listRoleEvents(roleId, { limit = 100, offset = 0 } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Role event pagination is invalid');
    }
    return this.db.prepare('SELECT id, role_id, event_type, actor_kind, actor_id, subject_resident_id, details, datetime(created_at) AS created_at FROM house_role_events WHERE role_id = :role_id ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset')
      .all({ ':role_id': roleId, ':limit': limit, ':offset': offset })
      .map(event => ({ ...event, details: JSON.parse(event.details) }));
  }

  ensureRoleOffices() {
    const roles = this.db.prepare('SELECT id, name FROM house_roles ORDER BY created_at, id').all();
    for (const role of roles) {
      if (this.getRoleOffice(role.id)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const existing = this.db.prepare("SELECT id FROM rooms WHERE owner_kind = 'role' AND owner_id = :role_id AND type = 'private' ORDER BY created_at, rowid LIMIT 1")
          .get({ ':role_id': role.id });
        const roomId = existing?.id || createId();
        if (!existing) {
          this.db.prepare("INSERT INTO rooms (id, name, description, type, owner_kind, owner_id, created_at, updated_at) VALUES (:id, :name, :description, 'private', 'role', :role_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
            .run({
              ':id': roomId, ':name': role.name + ' Office',
              ':description': 'Private institutional office for the ' + role.name + ' role.',
              ':role_id': role.id,
            });
        }
        this.db.prepare('INSERT INTO house_role_offices (role_id, room_id, created_at) VALUES (:role_id, :room_id, CURRENT_TIMESTAMP)')
          .run({ ':role_id': role.id, ':room_id': roomId });
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    return this.db.prepare('SELECT COUNT(*) AS total FROM house_role_offices').get().total;
  }

  createRole(role) {
    const id = role.id || createId();
    const slug = typeof role.slug === 'string' ? role.slug.trim().toLowerCase() : '';
    const name = typeof role.name === 'string' ? role.name.trim() : '';
    const description = typeof role.description === 'string' ? role.description.trim() : '';
    const charter = typeof role.charter === 'string' ? role.charter.trim() : '';
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) {
      throw Object.assign(new TypeError('Role slug must contain lowercase letters, numbers, and single hyphen separators'), { code: 'INVALID_ROLE_SLUG' });
    }
    if (!name || name.length > 100) {
      throw Object.assign(new TypeError('Role name is required and must be at most 100 characters'), { code: 'INVALID_ROLE_NAME' });
    }
    if (description.length > 1000 || charter.length > 20000) {
      throw Object.assign(new RangeError('Role description or charter exceeds its size limit'), { code: 'ROLE_TEXT_TOO_LONG' });
    }
    const actorId = role.created_by_id || 'house-owner';
    const roomId = createId();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("INSERT INTO house_roles (id, slug, name, description, charter, status, created_at, updated_at) VALUES (:id, :slug, :name, :description, :charter, 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
        .run({
          ':id': id, ':slug': slug, ':name': name,
          ':description': description || null, ':charter': charter || null,
        });
      this.db.prepare("INSERT INTO rooms (id, name, description, type, owner_kind, owner_id, created_at, updated_at) VALUES (:id, :name, :description, 'private', 'role', :role_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
        .run({
          ':id': roomId, ':name': name + ' Office',
          ':description': 'Private institutional office for the ' + name + ' role.',
          ':role_id': id,
        });
      this.db.prepare('INSERT INTO house_role_offices (role_id, room_id, created_at) VALUES (:role_id, :room_id, CURRENT_TIMESTAMP)')
        .run({ ':role_id': id, ':room_id': roomId });
      this.#recordRoleEvent({ roleId: id, eventType: 'role_created', actorId, details: { slug } });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' || error?.errcode === 2067 ||
          /UNIQUE constraint failed/i.test(error?.message || '')) {
        throw Object.assign(new Error('A role with this slug already exists'), { code: 'ROLE_SLUG_CONFLICT' });
      }
      throw error;
    }
    return this.getRole(id);
  }

  updateRole(roleId, updates = {}, actorId = 'house-owner') {
    const existing = this.getRole(roleId);
    if (!existing) throw Object.assign(new Error('Role not found'), { code: 'ROLE_NOT_FOUND' });
    if (existing.status !== 'active') throw Object.assign(new Error('A retired role cannot be edited'), { code: 'ROLE_RETIRED' });
    const allowed = ['name', 'description', 'charter'];
    const keys = Object.keys(updates);
    if (!keys.length || keys.some(key => !allowed.includes(key))) {
      throw Object.assign(new TypeError('Only name, description, and charter may be updated'), { code: 'INVALID_ROLE_UPDATE' });
    }
    const next = {};
    for (const key of allowed) {
      if (!Object.hasOwn(updates, key)) continue;
      if (updates[key] !== null && typeof updates[key] !== 'string') {
        throw Object.assign(new TypeError('Role ' + key + ' must be a string or null'), { code: 'INVALID_ROLE_UPDATE' });
      }
      const value = typeof updates[key] === 'string' ? updates[key].trim() : '';
      const max = key === 'name' ? 100 : key === 'description' ? 1000 : 20000;
      if ((key === 'name' && !value) || value.length > max) {
        throw Object.assign(new TypeError('Role ' + key + ' is empty or exceeds its size limit'), { code: 'INVALID_ROLE_UPDATE' });
      }
      next[key] = value || null;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE house_roles SET name = :name, description = :description, charter = :charter, updated_at = CURRENT_TIMESTAMP WHERE id = :id')
        .run({
          ':id': roleId,
          ':name': Object.hasOwn(next, 'name') ? next.name : existing.name,
          ':description': Object.hasOwn(next, 'description') ? next.description : existing.description,
          ':charter': Object.hasOwn(next, 'charter') ? next.charter : existing.charter,
        });
      if (Object.hasOwn(next, 'name') && existing.office?.room_id) {
        this.db.prepare('UPDATE rooms SET name = :name, description = :description, updated_at = CURRENT_TIMESTAMP WHERE id = :id')
          .run({ ':id': existing.office.room_id, ':name': next.name + ' Office', ':description': 'Private institutional office for the ' + next.name + ' role.' });
      }
      this.#recordRoleEvent({ roleId, eventType: 'role_updated', actorId, details: { fields: Object.keys(next) } });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getRole(roleId);
  }

  retireRole(roleId, actorId = 'house-owner') {
    const existing = this.getRole(roleId);
    if (!existing) throw Object.assign(new Error('Role not found'), { code: 'ROLE_NOT_FOUND' });
    if (existing.status === 'retired') return existing;
    if (existing.current_assignment) {
      throw Object.assign(new Error('End the current assignment before retiring this role'), { code: 'ROLE_HAS_ACTIVE_ASSIGNMENT' });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE house_roles SET status = 'retired', retired_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :id AND status = 'active'")
        .run({ ':id': roleId });
      this.#recordRoleEvent({ roleId, eventType: 'role_retired', actorId });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getRole(roleId);
  }

  assignResidentToRole(roleId, residentId, actorId = 'house-owner') {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.db.prepare('SELECT id, status FROM house_roles WHERE id = :id').get({ ':id': roleId });
      if (!role) throw Object.assign(new Error('Role not found'), { code: 'ROLE_NOT_FOUND' });
      if (role.status !== 'active') throw Object.assign(new Error('A retired role cannot receive an assignment'), { code: 'ROLE_RETIRED' });
      const resident = this.getResident(residentId);
      if (!resident || resident.status !== 'active') {
        throw Object.assign(new Error('An active resident is required for a role assignment'), { code: 'RESIDENT_NOT_FOUND' });
      }
      const current = this.getCurrentRoleAssignment(roleId);
      if (current) {
        if (current.resident_id === residentId) {
          this.db.exec('COMMIT');
          return { assignment: current, already_assigned: true };
        }
        throw Object.assign(new Error('End the current role assignment before appointing another resident'), { code: 'ROLE_ALREADY_ASSIGNED' });
      }
      const office = this.db.prepare('SELECT room_id FROM house_role_offices WHERE role_id = :role_id').get({ ':role_id': roleId });
      if (!office) throw Object.assign(new Error('Role office is unavailable'), { code: 'ROLE_OFFICE_UNAVAILABLE' });
      const previous = this.getRoomMemberForActor(office.room_id, 'resident', residentId);
      const assignmentId = createId();
      this.db.prepare("INSERT INTO house_role_assignments (id, role_id, resident_id, assigned_by_kind, assigned_by_id, assigned_at, membership_was_present, previous_member_role, previous_history_access, previous_history_access_after_sequence, previous_member_joined_at) VALUES (:id, :role_id, :resident_id, 'owner', :actor_id, CURRENT_TIMESTAMP, :was_present, :previous_role, :previous_history, :previous_sequence, :previous_joined)")
        .run({
          ':id': assignmentId, ':role_id': roleId, ':resident_id': residentId, ':actor_id': actorId,
          ':was_present': previous ? 1 : 0,
          ':previous_role': previous?.role || null,
          ':previous_history': previous?.history_access || null,
          ':previous_sequence': previous?.history_access_after_sequence ?? null,
          ':previous_joined': previous?.joined_at || null,
        });
      this.db.prepare("INSERT INTO house_room_members (room_id, member_kind, member_id, role, history_access, history_access_after_sequence, joined_at) VALUES (:room_id, 'resident', :resident_id, 'admin', 'all_history', NULL, CURRENT_TIMESTAMP) ON CONFLICT(room_id, member_kind, member_id) DO UPDATE SET role = 'admin', history_access = 'all_history', history_access_after_sequence = NULL")
        .run({ ':room_id': office.room_id, ':resident_id': residentId });
      this.db.exec('COMMIT');
      return { assignment: this.getRoleAssignment(assignmentId), already_assigned: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  endCurrentRoleAssignment(roleId, actorId = 'house-owner', reason = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.db.prepare('SELECT id FROM house_roles WHERE id = :id').get({ ':id': roleId });
      if (!role) throw Object.assign(new Error('Role not found'), { code: 'ROLE_NOT_FOUND' });
      const assignment = this.db.prepare('SELECT * FROM house_role_assignments WHERE role_id = :role_id AND ended_at IS NULL')
        .get({ ':role_id': roleId });
      if (!assignment) throw Object.assign(new Error('The role has no active assignment'), { code: 'ROLE_ASSIGNMENT_NOT_ACTIVE' });
      const office = this.db.prepare('SELECT room_id FROM house_role_offices WHERE role_id = :role_id').get({ ':role_id': roleId });
      if (!office) throw Object.assign(new Error('Role office is unavailable'), { code: 'ROLE_OFFICE_UNAVAILABLE' });
      const ended = this.db.prepare("UPDATE house_role_assignments SET ended_at = CURRENT_TIMESTAMP, ended_by_kind = 'owner', ended_by_id = :actor_id, end_reason = :reason WHERE id = :id AND ended_at IS NULL")
        .run({ ':id': assignment.id, ':actor_id': actorId, ':reason': reason });
      if (Number(ended.changes) !== 1) throw Object.assign(new Error('The role assignment changed during the request'), { code: 'ROLE_ASSIGNMENT_CONFLICT' });
      if (assignment.membership_was_present === 1) {
        this.db.prepare("INSERT INTO house_room_members (room_id, member_kind, member_id, role, history_access, history_access_after_sequence, joined_at) VALUES (:room_id, 'resident', :resident_id, :member_role, :history_access, :sequence, :joined_at) ON CONFLICT(room_id, member_kind, member_id) DO UPDATE SET role = excluded.role, history_access = excluded.history_access, history_access_after_sequence = excluded.history_access_after_sequence, joined_at = excluded.joined_at")
          .run({
            ':room_id': office.room_id, ':resident_id': assignment.resident_id,
            ':member_role': assignment.previous_member_role,
            ':history_access': assignment.previous_history_access,
            ':sequence': assignment.previous_history_access_after_sequence,
            ':joined_at': assignment.previous_member_joined_at || assignment.assigned_at,
          });
      } else {
        this.db.prepare("DELETE FROM house_room_members WHERE room_id = :room_id AND member_kind = 'resident' AND member_id = :resident_id")
          .run({ ':room_id': office.room_id, ':resident_id': assignment.resident_id });
      }
      this.db.exec('COMMIT');
      return this.getRoleAssignment(assignment.id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }


  // ==================== Owner-supplied House Library Catalog ====================

  getLibrarySource() {
    return this.db.prepare(
      "SELECT id, root_path, configured_by_id, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_library_sources WHERE id = 'primary'",
    ).get() || null;
  }

  setLibrarySource({ root_path: rootPath, configured_by_id: configuredById = 'house-owner' } = {}) {
    if (typeof rootPath !== 'string' || !rootPath.trim() || rootPath.length > 4096) {
      throw new TypeError('A canonical Library root path is required');
    }
    if (typeof configuredById !== 'string' || !configuredById.trim() || configuredById.length > 200) {
      throw new TypeError('A Library configuration actor is required');
    }
    this.db.prepare(`
      INSERT INTO house_library_sources (id, root_path, configured_by_id, created_at, updated_at)
      VALUES ('primary', :root_path, :configured_by_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        root_path = excluded.root_path,
        configured_by_id = excluded.configured_by_id,
        updated_at = CURRENT_TIMESTAMP
    `).run({ ':root_path': rootPath, ':configured_by_id': configuredById });
    return this.getLibrarySource();
  }

  getLibraryScan(scanId) {
    const row = this.db.prepare(
      'SELECT id, source_root, status, started_at, completed_at, item_count, summary_json, error, datetime(created_at) AS created_at FROM house_library_scans WHERE id = :id',
    ).get({ ':id': scanId });
    if (!row) return null;
    return { ...row, summary: JSON.parse(row.summary_json), summary_json: undefined };
  }

  recordLibraryScan({
    id,
    source_root: sourceRoot,
    status,
    started_at: startedAt,
    completed_at: completedAt,
    items = [],
    summary = {},
    error = null,
  } = {}) {
    if (typeof id !== 'string' || !id.trim() || id.length > 100 ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() || sourceRoot.length > 4096 ||
        !['completed', 'failed'].includes(status) ||
        typeof startedAt !== 'string' || !startedAt.trim() ||
        typeof completedAt !== 'string' || !completedAt.trim() ||
        !Array.isArray(items) || items.length > MAX_LIBRARY_SCAN_ITEMS ||
        !summary || typeof summary !== 'object' || Array.isArray(summary)) {
      throw new TypeError('Library scan record is invalid');
    }
    const summaryJson = JSON.stringify(summary);
    if (summaryJson.length > 8000) throw new RangeError('Library scan summary is too large');
    if (error !== null && (typeof error !== 'string' || error.length > 1000)) {
      throw new TypeError('Library scan error must be at most 1000 characters');
    }
    if (status === 'failed' && items.length !== 0) {
      throw new TypeError('A failed Library scan cannot publish a partial catalog');
    }

    // A unique unchanged fingerprint can bridge a first Calibre import where
    // House saw the book before Calibre identities were attached. Do not steal
    // an item whose old path is still present in this scan.
    const scannedPaths = new Set(items
      .map(item => item?.source_relative_path)
      .filter(value => typeof value === 'string'));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO house_library_scans (
          id, source_root, status, started_at, completed_at, item_count,
          summary_json, error
        ) VALUES (
          :id, :source_root, :status, :started_at, :completed_at, :item_count,
          :summary_json, :error
        )
      `).run({
        ':id': id,
        ':source_root': sourceRoot,
        ':status': status,
        ':started_at': startedAt,
        ':completed_at': completedAt,
        ':item_count': items.length,
        ':summary_json': summaryJson,
        ':error': error,
      });

      if (status === 'completed') {
        for (const item of items) {
          const relativePath = item?.source_relative_path;
          const segments = typeof relativePath === 'string' ? relativePath.split('/') : [];
          if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 1024 ||
              relativePath.startsWith('/') || relativePath.includes('\\') ||
              segments.some(segment => !segment || segment === '.' || segment === '..') ||
              typeof item.source_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(item.source_fingerprint) ||
              !['epub', 'txt', 'mobi'].includes(item.format) ||
              !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 0 ||
              typeof item.modified_at !== 'string' || !item.modified_at.trim() ||
              typeof item.title !== 'string' || !item.title.trim() || item.title.length > 500) {
            throw new TypeError('Library catalog item is invalid');
          }
          const metadataLimits = {
            creator: 500,
            language: 64,
            series: 500,
            description: 12000,
          };
          for (const [field, limit] of Object.entries(metadataLimits)) {
            const value = item[field] ?? null;
            if (value !== null && (typeof value !== 'string' || value.length > limit)) {
              throw new TypeError(`Library ${field} metadata is invalid`);
            }
          }
          const identifiers = item.identifiers ?? [];
          if (!Array.isArray(identifiers) || identifiers.length > 20 ||
              identifiers.some(value => typeof value !== 'string' || !value.trim() || value.length > 300)) {
            throw new TypeError('Library identifiers are invalid');
          }
          const metadataOrigin = item.metadata_origin ?? 'filename';
          const metadataProvenance = item.metadata_provenance ?? {};
          if (!['filename', 'embedded', 'owner'].includes(metadataOrigin) ||
              !metadataProvenance || typeof metadataProvenance !== 'object' ||
              Array.isArray(metadataProvenance) ||
              JSON.stringify(metadataProvenance).length > 4000) {
            throw new TypeError('Library metadata provenance is invalid');
          }
          const incomingCalibreIdentity = metadataProvenance.calibre;
          const hasCalibreIdentity = incomingCalibreIdentity &&
            typeof incomingCalibreIdentity.library_uuid === 'string' &&
            incomingCalibreIdentity.library_uuid.trim() &&
            typeof incomingCalibreIdentity.format === 'string' &&
            incomingCalibreIdentity.format === item.format &&
            (typeof incomingCalibreIdentity.book_uuid === 'string' &&
              incomingCalibreIdentity.book_uuid.trim() ||
              Number.isSafeInteger(incomingCalibreIdentity.book_id));

          const pathExisting = this.db.prepare(
            'SELECT id, source_relative_path, source_fingerprint, metadata_origin, metadata_provenance_json ' +
            'FROM house_library_items WHERE source_root = :source_root AND source_relative_path = :relative_path',
          ).get({ ':source_root': sourceRoot, ':relative_path': relativePath });

          let existing = null;
          if (hasCalibreIdentity) {
            const identityMatches = this.db.prepare(
              'SELECT id, source_relative_path, source_fingerprint, metadata_origin, metadata_provenance_json ' +
              'FROM house_library_items WHERE source_root = :source_root ' +
              "AND json_extract(metadata_provenance_json, '$.calibre.library_uuid') = :library_uuid " +
              "AND json_extract(metadata_provenance_json, '$.calibre.format') = :format " +
              "AND ((:book_uuid IS NOT NULL AND json_extract(metadata_provenance_json, '$.calibre.book_uuid') = :book_uuid) " +
              "OR (:book_uuid IS NULL AND json_extract(metadata_provenance_json, '$.calibre.book_id') = :book_id))",
            ).all({
              ':source_root': sourceRoot,
              ':library_uuid': incomingCalibreIdentity.library_uuid,
              ':format': incomingCalibreIdentity.format,
              ':book_uuid': incomingCalibreIdentity.book_uuid || null,
              ':book_id': incomingCalibreIdentity.book_id ?? null,
            });
            if (identityMatches.length > 1) {
              throw Object.assign(new Error(
                'Multiple House catalog entries claim the same Calibre book and format identity',
              ), { code: 'LIBRARY_CALIBRE_IDENTITY_AMBIGUOUS' });
            }
            if (identityMatches.length === 1) {
              existing = identityMatches[0];
              if (pathExisting && pathExisting.id !== existing.id) {
                throw Object.assign(new Error(
                  'A Calibre folder change collides with another Library catalog path; the scan was left unapplied',
                ), { code: 'LIBRARY_CALIBRE_PATH_CONFLICT' });
              }
            }
          }

          if (!existing) existing = pathExisting;

          if (existing && hasCalibreIdentity) {
            let storedProvenance = {};
            try { storedProvenance = JSON.parse(existing.metadata_provenance_json || '{}'); } catch {}
            const storedIdentity = storedProvenance.calibre;
            if (storedIdentity &&
                (storedIdentity.library_uuid !== incomingCalibreIdentity.library_uuid ||
                 storedIdentity.format !== incomingCalibreIdentity.format ||
                 (storedIdentity.book_uuid && incomingCalibreIdentity.book_uuid
                   ? storedIdentity.book_uuid !== incomingCalibreIdentity.book_uuid
                   : storedIdentity.book_id !== incomingCalibreIdentity.book_id))) {
              throw Object.assign(new Error(
                'The Calibre database assigns a different book identity to an existing Library path; the scan was left unapplied',
              ), { code: 'LIBRARY_CALIBRE_PATH_CONFLICT' });
            }
          }

          if (!existing && hasCalibreIdentity) {
            const fingerprintMatches = this.db.prepare(
              'SELECT id, source_relative_path, source_fingerprint, metadata_origin, metadata_provenance_json ' +
              'FROM house_library_items WHERE source_root = :source_root ' +
              'AND source_fingerprint = :fingerprint AND format = :format',
            ).all({
              ':source_root': sourceRoot,
              ':fingerprint': item.source_fingerprint,
              ':format': item.format,
            }).filter(candidate => {
              if (scannedPaths.has(candidate.source_relative_path)) return false;
              let provenance = {};
              try { provenance = JSON.parse(candidate.metadata_provenance_json || '{}'); } catch {}
              if (provenance.calibre) return false;
              return true;
            });
            if (fingerprintMatches.length === 1) existing = fingerprintMatches[0];
          }

          const conversionStatus = item.format === 'mobi' ? 'pending' : 'not_required';
          if (!existing) {
            this.db.prepare(`
              INSERT INTO house_library_items (
                id, source_root, source_relative_path, source_fingerprint, format,
                size_bytes, source_modified_at, title, creator, language, series,
                description, identifiers_json, metadata_origin, metadata_provenance_json,
                availability, conversion_status, last_seen_scan_id,
                first_seen_at, last_seen_at, updated_at
              ) VALUES (
                :id, :source_root, :relative_path, :fingerprint, :format,
                :size_bytes, :modified_at, :title, :creator, :language, :series,
                :description, :identifiers_json, :metadata_origin, :metadata_provenance,
                'present', :conversion_status, :scan_id,
                CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
              )
            `).run({
              ':id': createId(),
              ':source_root': sourceRoot,
              ':relative_path': relativePath,
              ':fingerprint': item.source_fingerprint,
              ':format': item.format,
              ':size_bytes': item.size_bytes,
              ':modified_at': item.modified_at,
              ':title': item.title,
              ':creator': item.creator ?? null,
              ':language': item.language ?? null,
              ':series': item.series ?? null,
              ':description': item.description ?? null,
              ':identifiers_json': JSON.stringify(identifiers),
              ':metadata_origin': metadataOrigin,
              ':metadata_provenance': JSON.stringify(metadataProvenance),
              ':conversion_status': conversionStatus,
              ':scan_id': id,
            });
            continue;
          }

          const changed = existing.source_fingerprint !== item.source_fingerprint;
          let persistedMetadataProvenance = metadataProvenance;
          if (existing.metadata_origin === 'owner') {
            let ownerProvenance = {};
            try { ownerProvenance = JSON.parse(existing.metadata_provenance_json || '{}'); } catch {}
            persistedMetadataProvenance = hasCalibreIdentity
              ? { ...ownerProvenance, calibre: incomingCalibreIdentity }
              : ownerProvenance;
          }
          this.db.prepare(`
            UPDATE house_library_items SET
              source_relative_path = :relative_path,
              source_fingerprint = :fingerprint,
              format = :format,
              size_bytes = :size_bytes,
              source_modified_at = :modified_at,
              title = CASE WHEN metadata_origin = 'owner' THEN title ELSE :title END,
              creator = CASE WHEN metadata_origin = 'owner' THEN creator ELSE :creator END,
              language = CASE WHEN metadata_origin = 'owner' THEN language ELSE :language END,
              series = CASE WHEN metadata_origin = 'owner' THEN series ELSE :series END,
              description = CASE WHEN metadata_origin = 'owner' THEN description ELSE :description END,
              identifiers_json = CASE WHEN metadata_origin = 'owner' THEN identifiers_json ELSE :identifiers_json END,
              metadata_origin = CASE WHEN metadata_origin = 'owner' THEN metadata_origin ELSE :metadata_origin END,
              metadata_provenance_json = :metadata_provenance,
              availability = 'present',
              conversion_status = CASE WHEN :changed = 1 THEN :conversion_status ELSE conversion_status END,
              cover_cache_key = CASE WHEN :changed = 1 THEN NULL ELSE cover_cache_key END,
              last_seen_scan_id = :scan_id,
              last_seen_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = :id
          `).run({
            ':id': existing.id,
            ':relative_path': relativePath,
            ':fingerprint': item.source_fingerprint,
            ':format': item.format,
            ':size_bytes': item.size_bytes,
            ':modified_at': item.modified_at,
            ':title': item.title,
            ':creator': item.creator ?? null,
            ':language': item.language ?? null,
            ':series': item.series ?? null,
            ':description': item.description ?? null,
            ':identifiers_json': JSON.stringify(identifiers),
            ':metadata_origin': metadataOrigin,
            ':metadata_provenance': JSON.stringify(persistedMetadataProvenance),
            ':changed': changed ? 1 : 0,
            ':conversion_status': conversionStatus,
            ':scan_id': id,
          });
        }

        // Only a fully completed traversal can declare formerly present items
        // missing. Failed/partial scans preserve the last known-good catalog.
        this.db.prepare(`
          UPDATE house_library_items SET
            availability = 'missing',
            cover_cache_key = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE source_root = :source_root
            AND availability = 'present'
            AND (last_seen_scan_id IS NULL OR last_seen_scan_id <> :scan_id)
        `).run({ ':source_root': sourceRoot, ':scan_id': id });
      }

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getLibraryScan(id);
  }

  getLibrarySummary(sourceRoot) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw new TypeError('A Library source root is required');
    }
    const totals = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN availability = 'present' THEN 1 ELSE 0 END) AS present,
        SUM(CASE WHEN availability = 'missing' THEN 1 ELSE 0 END) AS missing,
        SUM(CASE WHEN conversion_status = 'pending' THEN 1 ELSE 0 END) AS conversion_pending,
        SUM(CASE WHEN conversion_status = 'failed' THEN 1 ELSE 0 END) AS conversion_failed
      FROM house_library_items WHERE source_root = :source_root
    `).get({ ':source_root': sourceRoot });
    const byFormat = this.db.prepare(`
      SELECT format, COUNT(*) AS total,
        SUM(CASE WHEN availability = 'present' THEN 1 ELSE 0 END) AS present,
        SUM(CASE WHEN availability = 'missing' THEN 1 ELSE 0 END) AS missing
      FROM house_library_items
      WHERE source_root = :source_root
      GROUP BY format ORDER BY format
    `).all({ ':source_root': sourceRoot });
    return {
      total: Number(totals.total || 0),
      present: Number(totals.present || 0),
      missing: Number(totals.missing || 0),
      conversion_pending: Number(totals.conversion_pending || 0),
      conversion_failed: Number(totals.conversion_failed || 0),
      by_format: byFormat.map(item => ({
        format: item.format,
        total: Number(item.total || 0),
        present: Number(item.present || 0),
        missing: Number(item.missing || 0),
      })),
    };
  }


  setLibraryCoverCacheKey({
    source_root: sourceRoot,
    item_id: itemId,
    source_fingerprint: sourceFingerprint,
    cover_cache_key: coverCacheKey,
  } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(sourceFingerprint) ||
        typeof coverCacheKey !== 'string' ||
        !/^[a-f0-9]{64}\.[a-f0-9]{64}\.(?:jpg|png)$/.test(coverCacheKey)) {
      throw new TypeError('Library cover cache reference is invalid');
    }
    const result = this.db.prepare(`
      UPDATE house_library_items SET
        cover_cache_key = :cover_cache_key,
        updated_at = CURRENT_TIMESTAMP
      WHERE source_root = :source_root AND id = :item_id
        AND source_fingerprint = :source_fingerprint
        AND format IN ('epub','mobi') AND availability = 'present'
    `).run({
      ':cover_cache_key': coverCacheKey,
      ':source_root': sourceRoot,
      ':item_id': itemId,
      ':source_fingerprint': sourceFingerprint,
    });
    if (result.changes !== 1) {
      throw Object.assign(new Error('The Library source changed before its cover cache reference could be recorded'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }
    return this.getLibraryItem(sourceRoot, itemId);
  }

  listLibraryCoverCacheKeys(sourceRoot) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() || sourceRoot.length > 4096) {
      throw new TypeError('A Library source root is required to list cover cache references');
    }
    return this.db.prepare(
      'SELECT cover_cache_key FROM house_library_items WHERE source_root = :source_root AND cover_cache_key IS NOT NULL',
    ).all({ ':source_root': sourceRoot }).map(row => row.cover_cache_key)
      .filter(value => typeof value === 'string' && /^[a-f0-9]{64}\.[a-f0-9]{64}\.(?:jpg|png)$/.test(value));
  }

  listLibraryItems(sourceRoot, { limit = 50, offset = 0 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library catalog query is invalid');
    }
    return this.db.prepare(`
      SELECT id, source_relative_path, source_fingerprint, format, size_bytes,
        source_modified_at, title, creator, language, series, description,
        identifiers_json, metadata_origin, metadata_provenance_json,
        availability, conversion_status, cover_cache_key, curated_shelf,
        datetime(first_seen_at) AS first_seen_at,
        datetime(last_seen_at) AS last_seen_at,
        datetime(updated_at) AS updated_at
      FROM house_library_items
      WHERE source_root = :source_root
      ORDER BY source_relative_path COLLATE NOCASE, id
      LIMIT :limit OFFSET :offset
    `).all({ ':source_root': sourceRoot, ':limit': limit, ':offset': offset })
      .map(item => ({
        ...item,
        identifiers: JSON.parse(item.identifiers_json),
        metadata_provenance: JSON.parse(item.metadata_provenance_json),
        identifiers_json: undefined,
        metadata_provenance_json: undefined,
      }));
  }


  listLibraryReaderItems(sourceRoot, { limit = 50, offset = 0 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library reader catalog query is invalid');
    }
    return this.db.prepare(`
      SELECT id, source_relative_path, format, size_bytes, source_modified_at,
        title, creator, language, series, description, availability, conversion_status,
        cover_cache_key, curated_shelf
      FROM house_library_items
      WHERE source_root = :source_root AND availability = 'present'
      ORDER BY title COLLATE NOCASE, source_relative_path COLLATE NOCASE, id
      LIMIT :limit OFFSET :offset
    `).all({ ':source_root': sourceRoot, ':limit': limit, ':offset': offset });
  }

  listLibraryScans(sourceRoot, { limit = 10 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Library scan history query is invalid');
    }
    return this.db.prepare(`
      SELECT id, status, started_at, completed_at, item_count,
        summary_json, error, datetime(created_at) AS created_at
      FROM house_library_scans
      WHERE source_root = :source_root
      ORDER BY created_at DESC, id DESC
      LIMIT :limit
    `).all({ ':source_root': sourceRoot, ':limit': limit })
      .map(scan => ({
        ...scan,
        summary: JSON.parse(scan.summary_json),
        summary_json: undefined,
      }));
  }


  getLibraryItem(sourceRoot, itemId) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof itemId !== 'string' || !itemId.trim()) {
      throw new TypeError('Library source root and item ID are required');
    }
    const item = this.db.prepare(`
      SELECT id, source_relative_path, source_fingerprint, format, size_bytes,
        source_modified_at, title, creator, language, series, description,
        identifiers_json, metadata_origin, metadata_provenance_json,
        availability, conversion_status, cover_cache_key, curated_shelf,
        datetime(first_seen_at) AS first_seen_at,
        datetime(last_seen_at) AS last_seen_at,
        datetime(updated_at) AS updated_at
      FROM house_library_items
      WHERE source_root = :source_root AND id = :id
    `).get({ ':source_root': sourceRoot, ':id': itemId });
    if (!item) return null;
    return {
      ...item,
      identifiers: JSON.parse(item.identifiers_json),
      metadata_provenance: JSON.parse(item.metadata_provenance_json),
      identifiers_json: undefined,
      metadata_provenance_json: undefined,
    };
  }

  setLibraryConversionStatus({
    source_root: sourceRoot,
    item_id: itemId,
    source_fingerprint: sourceFingerprint,
    status,
  } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(sourceFingerprint) ||
        !['ready', 'failed'].includes(status)) {
      throw new TypeError('Library conversion status update is invalid');
    }
    const result = this.db.prepare(`
      UPDATE house_library_items SET
        conversion_status = :status,
        updated_at = CURRENT_TIMESTAMP
      WHERE source_root = :source_root AND id = :item_id
        AND source_fingerprint = :source_fingerprint
        AND format = 'mobi' AND availability = 'present'
    `).run({
      ':status': status,
      ':source_root': sourceRoot,
      ':item_id': itemId,
      ':source_fingerprint': sourceFingerprint,
    });
    if (result.changes !== 1) {
      throw Object.assign(new Error('The MOBI source changed before its conversion status could be recorded'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }
    return this.getLibraryItem(sourceRoot, itemId);
  }

  findLibraryItemsByTitleTerms(sourceRoot, { terms, limit = 100 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Array.isArray(terms) || terms.length < 1 || terms.length > 50 ||
        terms.some(term => typeof term !== 'string' || term.trim().length < 2 || term.length > 64) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Library title lookup parameters are invalid');
    }
    const normalizedTerms = [...new Set(terms.map(term => term.trim().toLocaleLowerCase('en-US')))];
    const predicates = normalizedTerms.map((_, index) => `instr(lower(title), :term_${index}) > 0`);
    const bindings = { ':source_root': sourceRoot, ':limit': limit };
    normalizedTerms.forEach((term, index) => { bindings[`:term_${index}`] = term; });
    return this.db.prepare(`
      SELECT id, title, creator, format
      FROM house_library_items
      WHERE source_root = :source_root AND availability = 'present'
        AND (${predicates.join(' OR ')})
      ORDER BY title COLLATE NOCASE, source_relative_path COLLATE NOCASE, id
      LIMIT :limit
    `).all(bindings);
  }

  searchLibraryItems(sourceRoot, { query, limit = 25, offset = 0 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof query !== 'string' || query.trim().length < 2 || query.length > 200 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library search parameters are invalid');
    }
    const term = query.trim().toLocaleLowerCase('en-US');
    const where = `
      source_root = :source_root AND availability = 'present' AND (
        instr(lower(title), :term) > 0 OR
        instr(lower(coalesce(creator, '')), :term) > 0 OR
        instr(lower(coalesce(series, '')), :term) > 0 OR
        instr(lower(coalesce(description, '')), :term) > 0 OR
        instr(lower(source_relative_path), :term) > 0 OR
        instr(lower(coalesce(curated_shelf, '')), :term) > 0
      )
    `;
    const total = this.db.prepare(
      'SELECT COUNT(*) AS total FROM house_library_items WHERE ' + where,
    ).get({ ':source_root': sourceRoot, ':term': term }).total;
    const items = this.db.prepare(`
      SELECT id, source_relative_path, source_fingerprint, format, size_bytes,
        source_modified_at, title, creator, language, series, description,
        identifiers_json, metadata_origin, metadata_provenance_json,
        availability, conversion_status, cover_cache_key, curated_shelf,
        datetime(first_seen_at) AS first_seen_at,
        datetime(last_seen_at) AS last_seen_at,
        datetime(updated_at) AS updated_at
      FROM house_library_items WHERE ${where}
      ORDER BY title COLLATE NOCASE, source_relative_path COLLATE NOCASE, id
      LIMIT :limit OFFSET :offset
    `).all({
      ':source_root': sourceRoot, ':term': term, ':limit': limit, ':offset': offset,
    }).map(item => ({
      ...item,
      identifiers: JSON.parse(item.identifiers_json),
      metadata_provenance: JSON.parse(item.metadata_provenance_json),
      identifiers_json: undefined,
      metadata_provenance_json: undefined,
    }));
    return { query: query.trim(), total, items, limit, offset, has_more: offset + items.length < total };
  }

  listLibraryShelves(sourceRoot, { limit = 50, offset = 0 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library shelf pagination is invalid');
    }
    const rows = this.db.prepare(`
      SELECT source_relative_path, curated_shelf, availability
      FROM house_library_items WHERE source_root = :source_root
    `).all({ ':source_root': sourceRoot });
    const shelves = new Map();
    for (const row of rows) {
      if (row.availability !== 'present') continue;
      const folderShelf = row.source_relative_path.split('/').slice(0, -1).join('/') || 'Unfiled';
      const name = row.curated_shelf || folderShelf;
      const current = shelves.get(name) || { name, present_count: 0 };
      current.present_count += 1;
      shelves.set(name, current);
    }
    const ordered = [...shelves.values()].sort((a, b) => a.name.localeCompare(b.name));
    return {
      shelves: ordered.slice(offset, offset + limit),
      total: ordered.length,
      limit,
      offset,
      has_more: offset + limit < ordered.length,
    };
  }

  listLibraryDuplicateGroups(sourceRoot, { limit = 50 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Library duplicate query is invalid');
    }
    const groups = this.db.prepare(`
      SELECT source_fingerprint, COUNT(*) AS item_count
      FROM house_library_items
      WHERE source_root = :source_root AND availability = 'present'
      GROUP BY source_fingerprint HAVING COUNT(*) > 1
      ORDER BY item_count DESC, source_fingerprint
      LIMIT :limit
    `).all({ ':source_root': sourceRoot, ':limit': limit });
    return groups.map(group => ({
      source_fingerprint: group.source_fingerprint,
      item_count: Number(group.item_count),
      items: this.db.prepare(`
        SELECT id, source_relative_path, format, size_bytes, title
        FROM house_library_items
        WHERE source_root = :source_root
          AND availability = 'present'
          AND source_fingerprint = :fingerprint
        ORDER BY source_relative_path COLLATE NOCASE, id
      `).all({
        ':source_root': sourceRoot, ':fingerprint': group.source_fingerprint,
      }),
    }));
  }

  updateLibraryItemMetadata({
    source_root: sourceRoot,
    item_id: itemId,
    updates = {},
    actor_kind: actorKind = 'resident',
    actor_id: actorId,
  } = {}) {
    const allowed = new Set(['title', 'creator', 'language', 'series', 'description', 'identifiers']);
    if (!sourceRoot || !itemId || !updates || typeof updates !== 'object' ||
        Array.isArray(updates) || !Object.keys(updates).length ||
        Object.keys(updates).some(key => !allowed.has(key)) ||
        !['owner', 'resident'].includes(actorKind) ||
        typeof actorId !== 'string' || !actorId.trim() || actorId.length > 200) {
      throw new TypeError('Library metadata update is invalid');
    }
    const stringLimits = {
      title: 500, creator: 500, language: 64, series: 500, description: 12000,
    };
    const normalized = {};
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'identifiers') {
        if (!Array.isArray(value) || value.length > 20 ||
            value.some(item => typeof item !== 'string' || !item.trim() || item.length > 300)) {
          throw new TypeError('Library identifiers must be up to 20 non-empty strings of at most 300 characters');
        }
        normalized.identifiers_json = JSON.stringify([...new Set(value.map(item => item.trim()))]);
      } else {
        if (value !== null && (typeof value !== 'string' ||
            value.length > stringLimits[key] || (key === 'title' && !value.trim()))) {
          throw new TypeError(`Library ${key} metadata is invalid`);
        }
        normalized[key] = value === null ? null : value.trim();
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getLibraryItem(sourceRoot, itemId);
      if (!existing) throw Object.assign(new Error('Library catalog item was not found'), { code: 'LIBRARY_ITEM_NOT_FOUND' });
      const columns = Object.keys(normalized);
      const assignments = columns.map(key => `${key === 'identifiers_json' ? key : key} = :${key}`).join(', ');
      const params = { ':source_root': sourceRoot, ':id': itemId };
      for (const [key, value] of Object.entries(normalized)) params[':' + key] = value;

      const previousProvenance = existing.metadata_provenance || {};
      const provenance = {
        ...previousProvenance,
        actor_kind: actorKind,
        actor_id: actorId,
        updated_fields: columns.map(key => key === 'identifiers_json' ? 'identifiers' : key),
        updated_at: new Date().toISOString(),
      };
      const updateSql = `
        UPDATE house_library_items SET
          ${assignments},
          metadata_origin = 'owner',
          metadata_provenance_json = :provenance,
          updated_at = CURRENT_TIMESTAMP
        WHERE source_root = :source_root AND id = :id
      `;
      params[':provenance'] = JSON.stringify(provenance);
      this.db.prepare(updateSql).run(params);
      this.db.prepare(`
        INSERT INTO house_library_metadata_events (
          id, item_id, source_root, event_type, actor_kind, actor_id, event_data_json
        ) VALUES (:id, :item_id, :source_root, 'metadata_updated', :actor_kind, :actor_id, :event_data)
      `).run({
        ':id': createId(), ':item_id': itemId, ':source_root': sourceRoot,
        ':actor_kind': actorKind, ':actor_id': actorId,
        ':event_data': JSON.stringify({ updated_fields: provenance.updated_fields, values: normalized }),
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getLibraryItem(sourceRoot, itemId);
  }

  curateLibraryItemShelf({
    source_root: sourceRoot,
    item_id: itemId,
    curated_shelf: curatedShelf,
    actor_kind: actorKind = 'resident',
    actor_id: actorId,
  } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        (curatedShelf !== null && (typeof curatedShelf !== 'string' ||
          !curatedShelf.trim() || curatedShelf.length > 250)) ||
        !['owner', 'resident'].includes(actorKind) ||
        typeof actorId !== 'string' || !actorId.trim() || actorId.length > 200) {
      throw new TypeError('Library shelf curation is invalid');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getLibraryItem(sourceRoot, itemId);
      if (!existing) throw Object.assign(new Error('Library catalog item was not found'), { code: 'LIBRARY_ITEM_NOT_FOUND' });
      const shelf = curatedShelf === null ? null : curatedShelf.trim();
      const prior = existing.metadata_provenance || {};
      const provenance = {
        ...prior,
        actor_kind: actorKind,
        actor_id: actorId,
        shelf_curated_at: new Date().toISOString(),
      };
      this.db.prepare(`
        UPDATE house_library_items SET
          curated_shelf = :shelf,
          metadata_origin = 'owner',
          metadata_provenance_json = :provenance,
          updated_at = CURRENT_TIMESTAMP
        WHERE source_root = :source_root AND id = :id
      `).run({
        ':shelf': shelf, ':provenance': JSON.stringify(provenance),
        ':source_root': sourceRoot, ':id': itemId,
      });
      this.db.prepare(`
        INSERT INTO house_library_metadata_events (
          id, item_id, source_root, event_type, actor_kind, actor_id, event_data_json
        ) VALUES (:id, :item_id, :source_root, 'shelf_curated', :actor_kind, :actor_id, :event_data)
      `).run({
        ':id': createId(), ':item_id': itemId, ':source_root': sourceRoot,
        ':actor_kind': actorKind, ':actor_id': actorId,
        ':event_data': JSON.stringify({ curated_shelf: shelf }),
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getLibraryItem(sourceRoot, itemId);
  }

  listLibraryMetadataEvents(sourceRoot, itemId, { limit = 50 } = {}) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Library metadata history query is invalid');
    }
    return this.db.prepare(`
      SELECT id, event_type, actor_kind, actor_id, event_data_json,
        datetime(created_at) AS created_at
      FROM house_library_metadata_events
      WHERE source_root = :source_root AND item_id = :item_id
      ORDER BY created_at DESC, id DESC
      LIMIT :limit
    `).all({ ':source_root': sourceRoot, ':item_id': itemId, ':limit': limit })
      .map(event => ({
        ...event,
        event_data: JSON.parse(event.event_data_json),
        event_data_json: undefined,
      }));
  }



  // ==================== Resident-private House Library reading state ====================

  getLibraryReadingProgress(residentId, itemId, sourceRoot) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw new TypeError('A resident ID, Library item ID, and current source root are required');
    }
    const row = this.db.prepare(`
      SELECT progress.resident_id, progress.item_id, progress.position,
        progress.status, progress.source_fingerprint,
        datetime(progress.reached_end_at) AS reached_end_at,
        datetime(progress.completed_at) AS completed_at,
        datetime(progress.updated_at) AS updated_at,
        item.source_fingerprint AS current_source_fingerprint,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_reading_progress progress
      JOIN house_library_items item ON item.id = progress.item_id
      WHERE progress.resident_id = :resident_id AND progress.item_id = :item_id
        AND item.source_root = :source_root
    `).get({ ':resident_id': residentId, ':item_id': itemId, ':source_root': sourceRoot });
    return mapLibraryReadingProgress(row);
  }

  setLibraryReadingProgress({
    resident_id: residentId,
    item_id: itemId,
    source_root: sourceRoot,
    source_fingerprint: sourceFingerprint = null,
    position,
    status = 'in_progress',
    reached_end: reachedEnd = false,
  } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(position) || position < 0 || position > 1_000_000_000 ||
        !['in_progress', 'reached_end', 'completed'].includes(status) ||
        typeof reachedEnd !== 'boolean' ||
        (sourceFingerprint !== null &&
          (typeof sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(sourceFingerprint)))) {
      throw new TypeError('Library reading progress is invalid');
    }
    const item = this.db.prepare(
      "SELECT id, source_fingerprint FROM house_library_items WHERE id = :item_id AND source_root = :source_root AND availability = 'present'",
    ).get({ ':item_id': itemId, ':source_root': sourceRoot });
    if (!item) throw Object.assign(new Error('The requested Library item is not currently available'), {
      code: 'LIBRARY_ITEM_NOT_FOUND',
    });
    const effectiveFingerprint = sourceFingerprint ?? item.source_fingerprint;
    const hasReachedEnd = reachedEnd || status === 'reached_end';
    if (effectiveFingerprint !== item.source_fingerprint) {
      throw Object.assign(new Error('The Library item changed before reading progress could be saved'), {
        code: 'LIBRARY_SOURCE_CHANGED',
      });
    }
    this.db.prepare(`
      INSERT INTO house_library_reading_progress
        (resident_id, item_id, position, status, source_fingerprint, reached_end_at, completed_at, updated_at)
      VALUES (
        :resident_id, :item_id, :position, :status, :source_fingerprint,
        CASE WHEN :reached_end = 1 THEN CURRENT_TIMESTAMP ELSE NULL END,
        CASE WHEN :status = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT(resident_id, item_id) DO UPDATE SET
        position = excluded.position,
        status = excluded.status,
        reached_end_at = CASE
          WHEN :reached_end = 1 THEN COALESCE(
            CASE WHEN excluded.source_fingerprint = house_library_reading_progress.source_fingerprint
              THEN house_library_reading_progress.reached_end_at ELSE NULL END,
            CURRENT_TIMESTAMP
          )
          WHEN excluded.source_fingerprint = house_library_reading_progress.source_fingerprint
            THEN house_library_reading_progress.reached_end_at
          ELSE NULL
        END,
        completed_at = CASE
          WHEN excluded.status = 'completed' THEN COALESCE(
            CASE WHEN excluded.source_fingerprint = house_library_reading_progress.source_fingerprint
              THEN house_library_reading_progress.completed_at ELSE NULL END,
            CURRENT_TIMESTAMP
          )
          ELSE NULL
        END,
        source_fingerprint = excluded.source_fingerprint,
        updated_at = CURRENT_TIMESTAMP
    `).run({
      ':resident_id': residentId,
      ':item_id': itemId,
      ':position': position,
      ':status': status,
      ':reached_end': hasReachedEnd ? 1 : 0,
      ':source_fingerprint': effectiveFingerprint,
    });
    return this.getLibraryReadingProgress(residentId, itemId, sourceRoot);
  }

  listLibraryReadingProgress(residentId, { source_root: sourceRoot, limit = 50, offset = 0 } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library reading progress query is invalid');
    }
    return this.db.prepare(`
      SELECT progress.item_id, progress.position, progress.status,
        progress.source_fingerprint,
        datetime(progress.reached_end_at) AS reached_end_at,
        datetime(progress.completed_at) AS completed_at,
        datetime(progress.updated_at) AS updated_at,
        item.source_fingerprint AS current_source_fingerprint,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_reading_progress progress
      JOIN house_library_items item ON item.id = progress.item_id
      WHERE progress.resident_id = :resident_id AND item.source_root = :source_root
      ORDER BY progress.updated_at DESC, progress.item_id
      LIMIT :limit OFFSET :offset
    `).all({ ':resident_id': residentId, ':source_root': sourceRoot, ':limit': limit, ':offset': offset })
      .map(mapLibraryReadingProgress);
  }

  listLibraryBookmarks(residentId, { source_root: sourceRoot, item_id: itemId = null, limit = 50, offset = 0 } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        (itemId !== null && (typeof itemId !== 'string' || !itemId.trim())) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('Library bookmark query is invalid');
    }
    const filter = itemId === null ? '' : ' AND bookmark.item_id = :item_id';
    return this.db.prepare(`
      SELECT bookmark.id, bookmark.item_id, bookmark.position, bookmark.label,
        datetime(bookmark.created_at) AS created_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_bookmarks bookmark
      JOIN house_library_items item ON item.id = bookmark.item_id
      WHERE bookmark.resident_id = :resident_id AND item.source_root = :source_root${filter}
      ORDER BY bookmark.created_at DESC, bookmark.id
      LIMIT :limit OFFSET :offset
    `).all({
      ':resident_id': residentId,
      ':source_root': sourceRoot,
      ...(itemId === null ? {} : { ':item_id': itemId }),
      ':limit': limit,
      ':offset': offset,
    }).map(row => ({ ...row, position: Number(row.position) }));
  }

  saveLibraryBookmark({ resident_id: residentId, item_id: itemId, source_root: sourceRoot, position, label = '' } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(position) || position < 0 || position > 1_000_000_000 ||
        typeof label !== 'string' || label.length > 250) {
      throw new TypeError('Library bookmark is invalid');
    }
    const item = this.db.prepare(
      "SELECT id FROM house_library_items WHERE id = :item_id AND source_root = :source_root AND availability = 'present'",
    ).get({ ':item_id': itemId, ':source_root': sourceRoot });
    if (!item) throw Object.assign(new Error('The requested Library item is not currently available'), {
      code: 'LIBRARY_ITEM_NOT_FOUND',
    });
    this.db.prepare(`
      INSERT INTO house_library_bookmarks (id, resident_id, item_id, position, label)
      VALUES (:id, :resident_id, :item_id, :position, :label)
      ON CONFLICT(resident_id, item_id, position, label) DO NOTHING
    `).run({
      ':id': createId(), ':resident_id': residentId, ':item_id': itemId,
      ':position': position, ':label': label,
    });
    const row = this.db.prepare(`
      SELECT bookmark.id, bookmark.item_id, bookmark.position, bookmark.label,
        datetime(bookmark.created_at) AS created_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_bookmarks bookmark
      JOIN house_library_items item ON item.id = bookmark.item_id
      WHERE bookmark.resident_id = :resident_id
        AND bookmark.item_id = :item_id
        AND bookmark.position = :position
        AND bookmark.label = :label
        AND item.source_root = :source_root
    `).get({
      ':resident_id': residentId, ':item_id': itemId, ':source_root': sourceRoot,
      ':position': position, ':label': label,
    });
    return row ? { ...row, position: Number(row.position) } : null;
  }

  deleteLibraryBookmark(residentId, bookmarkId, sourceRoot) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        typeof bookmarkId !== 'string' || !bookmarkId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw new TypeError('A resident ID, bookmark ID, and current source root are required');
    }
    const result = this.db.prepare(
      'DELETE FROM house_library_bookmarks WHERE resident_id = :resident_id AND id = :id AND item_id IN (SELECT id FROM house_library_items WHERE source_root = :source_root)',
    ).run({ ':resident_id': residentId, ':id': bookmarkId, ':source_root': sourceRoot });
    return { deleted: Number(result.changes) > 0 };
  }


  // ==================== Human-owned House Library reading state ====================

  getUserLibraryReadingProgress(userId, itemId, sourceRoot) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw new TypeError('A House user ID, Library item ID, and current source root are required');
    }
    const row = this.db.prepare(`
      SELECT progress.user_id, progress.item_id, progress.position,
        datetime(progress.updated_at) AS updated_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_user_reading_progress progress
      JOIN house_library_items item ON item.id = progress.item_id
      WHERE progress.user_id = :user_id AND progress.item_id = :item_id
        AND item.source_root = :source_root
    `).get({ ':user_id': userId, ':item_id': itemId, ':source_root': sourceRoot });
    return row ? { ...row, position: Number(row.position) } : null;
  }

  setUserLibraryReadingProgress({ user_id: userId, item_id: itemId, source_root: sourceRoot, position } = {}) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(position) || position < 0 || position > 1_000_000_000) {
      throw new TypeError('House user Library reading progress is invalid');
    }
    const item = this.db.prepare(
      "SELECT id FROM house_library_items WHERE id = :item_id AND source_root = :source_root AND availability = 'present'",
    ).get({ ':item_id': itemId, ':source_root': sourceRoot });
    if (!item) throw Object.assign(new Error('The requested Library item is not currently available'), {
      code: 'LIBRARY_ITEM_NOT_FOUND',
    });
    this.db.prepare(`
      INSERT INTO house_library_user_reading_progress (user_id, item_id, position, updated_at)
      VALUES (:user_id, :item_id, :position, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id, item_id) DO UPDATE SET
        position = excluded.position, updated_at = CURRENT_TIMESTAMP
    `).run({
      ':user_id': userId, ':item_id': itemId, ':position': position,
    });
    return this.getUserLibraryReadingProgress(userId, itemId, sourceRoot);
  }

  listUserLibraryReadingProgress(userId, { source_root: sourceRoot, limit = 50, offset = 0 } = {}) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('House user Library reading progress query is invalid');
    }
    return this.db.prepare(`
      SELECT progress.item_id, progress.position,
        datetime(progress.updated_at) AS updated_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_user_reading_progress progress
      JOIN house_library_items item ON item.id = progress.item_id
      WHERE progress.user_id = :user_id AND item.source_root = :source_root
      ORDER BY progress.updated_at DESC, progress.item_id
      LIMIT :limit OFFSET :offset
    `).all({ ':user_id': userId, ':source_root': sourceRoot, ':limit': limit, ':offset': offset })
      .map(row => ({ ...row, position: Number(row.position) }));
  }

  listUserLibraryBookmarks(userId, { source_root: sourceRoot, item_id: itemId = null, limit = 50, offset = 0 } = {}) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        (itemId !== null && (typeof itemId !== 'string' || !itemId.trim())) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      throw new TypeError('House user Library bookmark query is invalid');
    }
    const filter = itemId === null ? '' : ' AND bookmark.item_id = :item_id';
    return this.db.prepare(`
      SELECT bookmark.id, bookmark.item_id, bookmark.position, bookmark.label,
        datetime(bookmark.created_at) AS created_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_user_bookmarks bookmark
      JOIN house_library_items item ON item.id = bookmark.item_id
      WHERE bookmark.user_id = :user_id AND item.source_root = :source_root${filter}
      ORDER BY bookmark.created_at DESC, bookmark.id
      LIMIT :limit OFFSET :offset
    `).all({
      ':user_id': userId,
      ':source_root': sourceRoot,
      ...(itemId === null ? {} : { ':item_id': itemId }),
      ':limit': limit,
      ':offset': offset,
    }).map(row => ({ ...row, position: Number(row.position) }));
  }

  saveUserLibraryBookmark({ user_id: userId, item_id: itemId, source_root: sourceRoot, position, label = '' } = {}) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof itemId !== 'string' || !itemId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim() ||
        !Number.isSafeInteger(position) || position < 0 || position > 1_000_000_000 ||
        typeof label !== 'string' || label.length > 250) {
      throw new TypeError('House user Library bookmark is invalid');
    }
    const item = this.db.prepare(
      "SELECT id FROM house_library_items WHERE id = :item_id AND source_root = :source_root AND availability = 'present'",
    ).get({ ':item_id': itemId, ':source_root': sourceRoot });
    if (!item) throw Object.assign(new Error('The requested Library item is not currently available'), {
      code: 'LIBRARY_ITEM_NOT_FOUND',
    });
    this.db.prepare(`
      INSERT INTO house_library_user_bookmarks (id, user_id, item_id, position, label)
      VALUES (:id, :user_id, :item_id, :position, :label)
      ON CONFLICT(user_id, item_id, position, label) DO NOTHING
    `).run({
      ':id': createId(), ':user_id': userId, ':item_id': itemId,
      ':position': position, ':label': label,
    });
    const row = this.db.prepare(`
      SELECT bookmark.id, bookmark.item_id, bookmark.position, bookmark.label,
        datetime(bookmark.created_at) AS created_at,
        item.title, item.creator, item.format, item.availability, item.curated_shelf
      FROM house_library_user_bookmarks bookmark
      JOIN house_library_items item ON item.id = bookmark.item_id
      WHERE bookmark.user_id = :user_id
        AND bookmark.item_id = :item_id
        AND bookmark.position = :position
        AND bookmark.label = :label
        AND item.source_root = :source_root
    `).get({
      ':user_id': userId, ':item_id': itemId, ':source_root': sourceRoot,
      ':position': position, ':label': label,
    });
    return row ? { ...row, position: Number(row.position) } : null;
  }

  deleteUserLibraryBookmark(userId, bookmarkId, sourceRoot) {
    if (typeof userId !== 'string' || !userId.trim() ||
        typeof bookmarkId !== 'string' || !bookmarkId.trim() ||
        typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw new TypeError('A House user ID, bookmark ID, and current source root are required');
    }
    const result = this.db.prepare(
      'DELETE FROM house_library_user_bookmarks WHERE user_id = :user_id AND id = :id AND item_id IN (SELECT id FROM house_library_items WHERE source_root = :source_root)',
    ).run({ ':user_id': userId, ':id': bookmarkId, ':source_root': sourceRoot });
    return { deleted: Number(result.changes) > 0 };
  }

  createRoom(room) {
    const { id, name, type, description } = room;
    const ownerKind = room.owner_kind || 'house';
    const ownerId = room.owner_id ?? (ownerKind === 'house' ? 'house-owner' : null);
    if (!['house', 'user', 'resident'].includes(ownerKind)) {
      throw new TypeError(ownerKind === 'role'
        ? 'Role-owned rooms are provisioned only through the role lifecycle'
        : 'Room owner kind must be house, user, or resident');
    }
    if (ownerKind === 'house' && ownerId !== 'house-owner') throw new TypeError('House-owned rooms must use the canonical House owner');
    if (ownerKind !== 'house' && (typeof ownerId !== 'string' || !ownerId.trim())) throw new TypeError('A room owner ID is required');
    if (ownerKind === 'user') {
      const owner = this.getHouseUser(ownerId);
      if (!owner || owner.status !== 'active') throw new Error('Room owner user was not found or is disabled');
    }
    if (ownerKind === 'resident' && !this.getResident(ownerId)) throw new Error('Room owner resident was not found');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (type === 'commons' && this.db.prepare("SELECT 1 FROM house_canonical_rooms WHERE purpose = 'common' AND owner_kind = 'house' AND owner_id = 'house-owner'").get()) {
        throw new Error('The canonical Common Room already exists; additional Commons rooms are not permitted');
      }
      this.db.prepare(`INSERT INTO rooms
        (id, name, type, description, owner_kind, owner_id, created_at, updated_at)
        VALUES (:id, :name, :type, :description, :owner_kind, :owner_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
        .run({
          ':id': id, ':name': name, ':type': type, ':description': description || null,
          ':owner_kind': ownerKind, ':owner_id': ownerId,
        });
      if (ownerKind === 'user' || ownerKind === 'resident') {
        this.db.prepare(`INSERT INTO house_room_members
          (room_id, member_kind, member_id, role, joined_at)
          VALUES (:room_id, :member_kind, :member_id, 'admin', CURRENT_TIMESTAMP)`)
          .run({ ':room_id': id, ':member_kind': ownerKind, ':member_id': ownerId });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getRoom(id);
  }

  getRoom(id) {
    return this.db.prepare(`SELECT id, name, description, type, owner_kind, owner_id,
      (SELECT purpose FROM house_canonical_rooms canonical WHERE canonical.room_id = rooms.id) AS canonical_purpose,
      strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as created_at,
      strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) as updated_at
      FROM rooms WHERE id = :id`).get({ ':id': id }) || null;
  }

  updateRoomDetailsByActor(roomId, actorKind, actorId, changes = {}) {
    const allowedFields = new Set(['name', 'description']);
    const keys = changes && typeof changes === 'object' && !Array.isArray(changes)
      ? Object.keys(changes) : [];
    if (actorKind !== 'user' || typeof actorId !== 'string' || !actorId ||
        !keys.length || keys.some(key => !allowedFields.has(key))) {
      return { outcome: 'invalid' };
    }
    let name;
    let description;
    if (Object.hasOwn(changes, 'name')) {
      if (typeof changes.name !== 'string') return { outcome: 'invalid' };
      name = changes.name.trim();
      if (name.length < 2 || name.length > 80) return { outcome: 'invalid' };
    }
    if (Object.hasOwn(changes, 'description')) {
      if (typeof changes.description !== 'string' || changes.description.length > 500) {
        return { outcome: 'invalid' };
      }
      description = changes.description.trim() || null;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const room = this.getRoom(roomId);
      const actor = this.getHouseUser(actorId);
      if (!room || room.owner_kind !== 'user' || !['private', 'shared'].includes(room.type) ||
          room.canonical_purpose || this.isRoleOfficeRoom(roomId) ||
          !actor || actor.status !== 'active' ||
          !this.canManageRoomForActor(roomId, 'user', actorId)) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      const nextName = name ?? room.name;
      const nextDescription = description !== undefined ? description : (room.description || null);
      const previousDescription = room.description || null;
      if (nextName === room.name && nextDescription === previousDescription) {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', room };
      }

      this.db.prepare(`UPDATE rooms SET name = :name, description = :description,
        updated_at = CURRENT_TIMESTAMP WHERE id = :id`)
        .run({ ':name': nextName, ':description': nextDescription, ':id': roomId });
      const updated = this.getRoom(roomId);
      this.#recordRoomMembershipEvent({
        roomId,
        eventType: 'room_details_updated',
        actorKind: 'user',
        actorId,
        subjectKind: 'user',
        subjectId: actorId,
        details: {
          previous_name: room.name,
          name: updated.name,
          previous_description: previousDescription,
          description: updated.description || null,
        },
      });
      this.db.exec('COMMIT');
      return { outcome: 'updated', room: updated };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listRooms(type = null) {
    const params = type ? { ':type': type } : {};
    const whereClause = type ? 'WHERE type = :type' : '';
    return this.db.prepare(`SELECT id, name, description, type, owner_kind, owner_id,
      (SELECT purpose FROM house_canonical_rooms canonical WHERE canonical.room_id = rooms.id) AS canonical_purpose,
      strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as created_at,
      strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) as updated_at
      FROM rooms ${whereClause} ORDER BY created_at DESC`).all(params);
  }

  /**
   * Delete a room. Foreign-key cascades remove its typed and legacy memberships.
   */
  deleteRoom(id) {
    const existing = this.getRoom(id);
    if (!existing || this.isCanonicalRoom(id) || this.isRoleOfficeRoom(id)) return false;
    this.db.prepare('DELETE FROM rooms WHERE id = :id').run({ ':id': id });
    return true;
  }

  listRoomsForActor(memberKind, memberId, type = null) {
    if (!['user', 'resident'].includes(memberKind) || typeof memberId !== 'string' || !memberId) return [];
    const params = { ':kind': memberKind, ':member_id': memberId };
    if (type) params[':type'] = type;
    return this.db.prepare(`SELECT id, name, description, type, owner_kind, owner_id,
      (SELECT purpose FROM house_canonical_rooms canonical WHERE canonical.room_id = rooms.id) AS canonical_purpose,
      strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as created_at,
      strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) as updated_at
      FROM rooms
      WHERE ${type ? 'type = :type AND ' : ''}
        (EXISTS (SELECT 1 FROM house_canonical_rooms canonical WHERE canonical.room_id = rooms.id AND canonical.purpose = 'common')
         OR (owner_kind = :kind AND owner_id = :member_id)
         OR EXISTS (SELECT 1 FROM house_room_members member
           WHERE member.room_id = rooms.id AND member.member_kind = :kind
             AND member.member_id = :member_id))
      ORDER BY created_at DESC`).all(params);
  }

  /**
   * List independent chat streams inside a room for an actor who has both
   * room access and accepted participation in each returned conversation.
   * Room membership alone never reveals conversation membership.
   */
  listRoomConversations(roomId, actorKind, actorId, options = {}) {
    const ownerMode = actorKind === 'owner' && this.isCanonicalHouseRoom(roomId);
    if (!ownerMode && (
      !['user', 'resident'].includes(actorKind) ||
      !this.isRoomAccessibleToActor(roomId, actorKind, actorId)
    )) return null;

    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 100, 1), 200);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    return this.db.prepare(`
      SELECT c.id, c.resident_id, c.room_id, c.summary, c.title, c.is_primary,
        datetime(c.archived_at) AS archived_at,
        datetime(c.created_at) AS created_at,
        datetime(COALESCE(c.updated_at, c.created_at)) AS updated_at,
        CASE WHEN :actor_kind = 'user' THEN (
          SELECT COUNT(*)
          FROM conversation_messages message
          WHERE message.conversation_id = c.id
            AND datetime(message.created_at) >
              COALESCE(datetime(actor_participant.last_read_at), datetime(c.created_at))
            AND NOT EXISTS (
              SELECT 1
              FROM house_room_members history
              WHERE history.room_id = c.room_id
                AND history.member_kind = 'user'
                AND history.member_id = :actor_id
                AND history.history_access = 'from_acceptance'
                AND EXISTS (
                  SELECT 1
                  FROM house_conversation_message_sequences sequence
                  WHERE sequence.message_id = message.id
                    AND sequence.sequence <= COALESCE(history.history_access_after_sequence, 0)
                )
            )
            AND NOT (
              message.role = 'user'
              AND json_extract(message.metadata, '$.sender.kind') = 'user'
              AND json_extract(message.metadata, '$.sender.id') = :actor_id
            )
        ) ELSE 0 END AS unread_count
      FROM conversations c
      LEFT JOIN house_conversation_participants actor_participant
        ON actor_participant.conversation_id = c.id
       AND actor_participant.participant_kind = :actor_kind
       AND actor_participant.participant_id = :actor_id
       AND actor_participant.status = 'accepted'
      WHERE c.room_id = :room_id
        AND c.kind = 'chat'
        AND (:include_archived = 1 OR c.archived_at IS NULL)
        AND (
          :owner_mode = 1
          OR actor_participant.conversation_id IS NOT NULL
          OR (
            :actor_kind = 'resident'
            AND (
              c.resident_id = :actor_id
              OR EXISTS (
                SELECT 1
                FROM house_role_assignments assignment
                JOIN house_role_offices office ON office.role_id = assignment.role_id
                WHERE assignment.resident_id = :actor_id
                  AND assignment.ended_at IS NULL
                  AND office.room_id = c.room_id
                  AND NOT EXISTS (
                    SELECT 1
                    FROM house_conversation_participants prior
                    WHERE prior.conversation_id = c.id
                      AND prior.participant_kind = 'resident'
                      AND prior.participant_id = :actor_id
                  )
              )
            )
          )
        )
      ORDER BY c.is_primary DESC, COALESCE(c.updated_at, c.created_at) DESC, c.id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':room_id': roomId,
      ':actor_kind': actorKind,
      ':actor_id': actorId || '',
      ':owner_mode': ownerMode ? 1 : 0,
      ':include_archived': options.includeArchived === true ? 1 : 0,
      ':limit': limit,
      ':offset': offset,
    }).map(conversation => ({
      ...conversation,
      is_primary: Number(conversation.is_primary) === 1,
      is_archived: Boolean(conversation.archived_at),
    }));
  }

  /**
   * Promote a room chat stream to the room's primary conversation.
   * This changes room metadata only; conversation participation remains separate.
   */

  listResidentRoomConversations(residentId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return [];
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 100);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    const activeFollows = new Set(this.db.prepare(`
      SELECT conversation_id FROM house_room_conversation_follows
      WHERE resident_id = :resident_id AND unfollowed_at IS NULL
    `).all({ ':resident_id': residentId }).map(row => row.conversation_id));
    const conversations = [];
    const rooms = this.listRoomsForActor('resident', residentId).slice(0, 500);
    for (const room of rooms) {
      const streams = this.listRoomConversations(room.id, 'resident', residentId, {
        limit: 200, offset: 0,
      }) || [];
      for (const stream of streams) {
        if (stream.archived_at) continue;
        conversations.push({
          conversation_id: stream.id, resident_id: residentId,
          room_id: room.id, room_name: room.name, title: stream.title || null,
          is_primary: stream.is_primary === true || Number(stream.is_primary) === 1,
          created_at: stream.created_at, updated_at: stream.updated_at,
          is_following: activeFollows.has(stream.id),
        });
      }
    }
    conversations.sort((left, right) =>
      (Date.parse(right.updated_at || right.created_at || '') || 0) -
      (Date.parse(left.updated_at || left.created_at || '') || 0) ||
      left.conversation_id.localeCompare(right.conversation_id));
    return conversations.slice(offset, offset + limit);
  }


  listResidentAccessibleRooms(residentId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return [];
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 100);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    return this.listRoomsForActor('resident', residentId)
      .slice(offset, offset + limit)
      .map(room => ({
        room_id: room.id,
        name: room.name,
        type: room.type,
        owner_kind: room.owner_kind,
        owner_id: room.owner_id,
        canonical_purpose: room.canonical_purpose || null,
      }));
  }

  listResidentRoomConversationMembers(residentId, roomId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return null;
    if (typeof roomId !== 'string' || !roomId.trim() ||
        !this.isRoomAccessibleToActor(roomId, 'resident', residentId)) return null;

    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 100);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    const room = this.getRoom(roomId);
    if (!room) return null;
    const canonical = this.db.prepare(
      'SELECT purpose FROM house_canonical_rooms WHERE room_id = :room_id'
    ).get({ ':room_id': roomId });
    let residentMembers;
    let userMembers;
    if (canonical?.purpose === 'common') {
      // Common Room access is House-wide rather than represented by one
      // membership row per actor. Expose only active public identities.
      residentMembers = this.db.prepare(`
        SELECT id AS resident_id, name, 'member' AS role
        FROM residents
        WHERE status = 'active'
      `).all();
      userMembers = this.db.prepare(`
        SELECT id AS user_id, display_name AS name, 'member' AS role
        FROM house_users
        WHERE status = 'active'
      `).all();
    } else {
      residentMembers = this.db.prepare(`
        SELECT resident.id AS resident_id, resident.name, member.role
        FROM house_room_members member
        JOIN residents resident ON resident.id = member.member_id
        WHERE member.room_id = :room_id AND member.member_kind = 'resident'
          AND resident.status = 'active'
      `).all({ ':room_id': roomId });
      userMembers = this.db.prepare(`
        SELECT user.id AS user_id, user.display_name AS name, member.role
        FROM house_room_members member
        JOIN house_users user ON user.id = member.member_id
        WHERE member.room_id = :room_id AND member.member_kind = 'user'
          AND user.status = 'active'
      `).all({ ':room_id': roomId });

      if (room.owner_kind === 'resident' && room.owner_id) {
        const owner = this.getResident(room.owner_id);
        if (owner && (!owner.status || owner.status === 'active')) {
          const existing = residentMembers.find(item => item.resident_id === owner.id);
          if (existing) existing.role = 'owner';
          else residentMembers.push({ resident_id: owner.id, name: owner.name, role: 'owner' });
        }
      } else if (room.owner_kind === 'user' && room.owner_id) {
        const owner = this.getHouseUser(room.owner_id);
        if (owner?.status === 'active') {
          const existing = userMembers.find(item => item.user_id === owner.id);
          if (existing) existing.role = 'owner';
          else userMembers.push({ user_id: owner.id, name: owner.display_name, role: 'owner' });
        }
      }
    }
    const members = [
      ...userMembers.map(item => ({
        member_kind: 'user', member_id: item.user_id, user_id: item.user_id,
        name: item.name, role: item.role,
      })),
      ...residentMembers.map(item => ({
        member_kind: 'resident', member_id: item.resident_id, resident_id: item.resident_id,
        name: item.name, role: item.role,
      })),
    ].sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) ||
      left.member_kind.localeCompare(right.member_kind) ||
      left.member_id.localeCompare(right.member_id));
    return {
      room_id: roomId,
      members: members.slice(offset, offset + limit).map(item => ({
        ...item,
        is_room_owner: item.role === 'owner',
      })),
    };
  }


  /**
   * Create a room discussion from the resident's own internal autonomy turn.
   * Invitees remain pending until each resident accepts. The room origin and
   * invitation IDs are durable, House-local, and idempotent per turn/tool call.
   */
  createResidentRoomConversation(residentId, input = {}) {
    const {
      room_id: roomId,
      title,
      summary = '',
      invite_resident_ids: inviteeIds = [],
      originating_turn_id: turnId,
      originating_call_id: callId,
      source_conversation_id: sourceConversationId,
      source_message_id: sourceMessageId,
      source_work_item_id: sourceWorkItemId = null,
      source_work_item_type: sourceWorkItemType = null,
    } = input;

    if (typeof roomId !== 'string' || !roomId.trim() || roomId.length > 200 ||
        typeof title !== 'string' || !title.trim() || title.trim().length > 100 ||
        typeof summary !== 'string' || summary.length > 500 ||
        !Array.isArray(inviteeIds) || inviteeIds.length < 1 || inviteeIds.length > 8 ||
        inviteeIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(inviteeIds).size !== inviteeIds.length ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200 ||
        typeof sourceConversationId !== 'string' || !sourceConversationId.trim() ||
        typeof sourceMessageId !== 'string' || !sourceMessageId.trim()) {
      throw new TypeError('A room, title, 1-8 distinct resident invitees, and exact autonomy turn/tool-call provenance are required');
    }
    if (sourceWorkItemId !== null &&
        (typeof sourceWorkItemId !== 'string' || !sourceWorkItemId.trim() || sourceWorkItemId.length > 200)) {
      throw new TypeError('Source work item ID must be non-empty text no longer than 200 characters');
    }
    if (sourceWorkItemType !== null &&
        (typeof sourceWorkItemType !== 'string' || !sourceWorkItemType.trim() || sourceWorkItemType.length > 80)) {
      throw new TypeError('Source work item type must be non-empty text no longer than 80 characters');
    }

    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active')) return null;
    const canonicalInviteeIds = [...inviteeIds].sort();
    const payloadHash = createHash('sha256').update(JSON.stringify({
      room_id: roomId,
      title: title.trim(),
      summary: summary.trim(),
      invite_resident_ids: canonicalInviteeIds,
    })).digest('hex');
    const conversationId = 'resident-room-discussion:' + createHash('sha256')
      .update(turnId + '\\0' + callId).digest('hex');

    let transactionOpen = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;

      const currentResident = this.getResident(residentId);
      if (!currentResident || (currentResident.status && currentResident.status !== 'active') ||
          this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true ||
          !this.isRoomAccessibleToActor(roomId, 'resident', residentId)) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      const sourceConversation = this.getConversation(sourceConversationId);
      const sourceMessage = this.getConversationMessage(sourceMessageId);
      const originTurn = this.db.prepare(`
        SELECT id, resident_id, conversation_id, user_message_id, status
        FROM conversation_turns WHERE id = :turn_id
      `).get({ ':turn_id': turnId });
      if (!sourceConversation || sourceConversation.kind !== 'autonomy' ||
          sourceConversation.resident_id !== residentId ||
          !sourceMessage || sourceMessage.conversation_id !== sourceConversationId ||
          sourceMessage.role !== 'user' ||
          !originTurn || originTurn.resident_id !== residentId ||
          originTurn.conversation_id !== sourceConversationId ||
          originTurn.user_message_id !== sourceMessageId) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      const existingOrigin = this.db.prepare(`
        SELECT conversation_id, creator_resident_id, payload_hash, invitation_ids_json
        FROM house_room_conversation_origins
        WHERE originating_turn_id = :turn_id AND originating_call_id = :call_id
      `).get({ ':turn_id': turnId, ':call_id': callId });
      if (existingOrigin) {
        if (existingOrigin.conversation_id !== conversationId ||
            existingOrigin.creator_resident_id !== residentId ||
            existingOrigin.payload_hash !== payloadHash) {
          throw new Error('This autonomy tool call already created a different room discussion');
        }
        const existingConversation = this.getConversation(conversationId);
        if (!existingConversation) throw new Error('The room discussion created by this tool call no longer exists');
        const originalInvitations = JSON.parse(existingOrigin.invitation_ids_json);
        const participants = this.getConversationParticipants(conversationId);
        const invitations = [];
        const events = [];
        for (const original of originalInvitations) {
          const participant = this.db.prepare(`
            SELECT status, invitation_id FROM house_conversation_participants
            WHERE conversation_id = :conversation_id
              AND participant_kind = 'resident' AND participant_id = :resident_id
          `).get({
            ':conversation_id': conversationId,
            ':resident_id': original.resident_id,
          });
          const status = participant?.invitation_id === original.invitation_id
            ? participant.status : 'superseded';
          invitations.push({
            invitation_id: original.invitation_id,
            resident_id: original.resident_id,
            status,
          });
          if (status === 'pending') {
            const eventRecord = this.db.prepare(
              'SELECT payload FROM house_runtime_events WHERE event_id = :event_id'
            ).get({ ':event_id': `room-conversation-invitation:${original.invitation_id}` });
            if (!eventRecord?.payload) {
              throw new Error('A pending resident room invitation is missing its durable House event');
            }
            events.push(JSON.parse(eventRecord.payload));
          }
        }
        const result = {
          created: false, conversation: existingConversation,
          participants, invitations, events,
        };
        this.db.exec('COMMIT');
        transactionOpen = false;
        return result;
      }
      if (originTurn.status !== 'running') {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }
      if (this.db.prepare('SELECT 1 FROM conversations WHERE id = :id').get({ ':id': conversationId })) {
        throw new Error('The deterministic room discussion ID is already occupied');
      }

      const invitees = canonicalInviteeIds.map(inviteeId => {
        const invitee = this.getResident(inviteeId);
        if (inviteeId === residentId || !invitee ||
            (invitee.status && invitee.status !== 'active') ||
            !this.isRoomAccessibleToActor(roomId, 'resident', inviteeId)) {
          return null;
        }
        return invitee;
      });
      if (invitees.some(item => !item)) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      const isPrimary = !this.db.prepare(`
        SELECT 1 FROM conversations
        WHERE room_id = :room_id AND kind = 'chat' AND is_primary = 1 AND archived_at IS NULL
      `).get({ ':room_id': roomId });
      this.db.prepare(`
        INSERT INTO conversations
          (id, resident_id, room_id, summary, kind, created_by_user_id, title, is_primary,
            created_at, updated_at)
        VALUES (:id, :resident_id, :room_id, :summary, 'chat', NULL, :title, :is_primary,
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run({
        ':id': conversationId,
        ':resident_id': residentId,
        ':room_id': roomId,
        ':summary': summary.trim() || null,
        ':title': title.trim(),
        ':is_primary': isPrimary ? 1 : 0,
      });

      this.db.prepare(`
        INSERT INTO house_conversation_participants
          (conversation_id, participant_kind, participant_id, role, status)
        VALUES (:conversation_id, 'resident', :resident_id, 'owner', 'accepted')
      `).run({ ':conversation_id': conversationId, ':resident_id': residentId });

      const insertInvitee = this.db.prepare(`
        INSERT INTO house_conversation_participants
          (conversation_id, participant_kind, participant_id, role, status,
            invited_by_resident_id, invitation_id)
        VALUES (:conversation_id, 'resident', :resident_id, 'member', 'pending',
          :inviter_id, :invitation_id)
      `);
      const insertInvitationEvent = this.db.prepare(`
        INSERT INTO house_room_conversation_participant_events
          (id, room_id, conversation_id, invitation_id, event_type,
            actor_kind, actor_id, subject_kind, subject_id)
        VALUES (:id, :room_id, :conversation_id, :invitation_id, 'invitation_created',
          'resident', :actor_id, 'resident', :subject_id)
      `);
      const invitations = canonicalInviteeIds.map(inviteeId => {
        const invitationId = createId();
        insertInvitee.run({
          ':conversation_id': conversationId,
          ':resident_id': inviteeId,
          ':inviter_id': residentId,
          ':invitation_id': invitationId,
        });
        insertInvitationEvent.run({
          ':id': createId(),
          ':room_id': roomId,
          ':conversation_id': conversationId,
          ':invitation_id': invitationId,
          ':actor_id': residentId,
          ':subject_id': inviteeId,
        });
        return { invitation_id: invitationId, resident_id: inviteeId, status: 'pending' };
      });
      const invitationEvents = invitations.map(invitation => ({
        schema_version: 1,
        scope: 'runtime',
        event_id: `room-conversation-invitation:${invitation.invitation_id}`,
        turn_id: null,
        resident_id: invitation.resident_id,
        conversation_id: conversationId,
        type: 'room.conversation_invitation.created',
        occurred_at: new Date().toISOString(),
        source: { kind: 'house', adapter_id: 'resident-room-discussion-creation' },
        data: {
          invitation_id: invitation.invitation_id,
          conversation_id: conversationId,
          room_id: roomId,
          actor: { kind: 'resident', id: residentId },
          target: { kind: 'resident', id: invitation.resident_id },
        },
      }));
      // Keep invitation admission durable in the same transaction as the
      // discussion and invitation rows. A restart can now reconcile a missed
      // live publication without relying on an API retry.
      for (const event of invitationEvents) this.appendHouseRuntimeEvent(event);

      this.db.prepare(`
        INSERT INTO house_room_conversation_origins
          (conversation_id, room_id, creator_resident_id, originating_turn_id,
            originating_call_id, source_conversation_id, source_message_id,
            source_work_item_id, source_work_item_type, trigger_type,
            invitation_ids_json, payload_hash)
        VALUES (:conversation_id, :room_id, :creator_resident_id, :turn_id,
            :call_id, :source_conversation_id, :source_message_id,
            :source_work_item_id, :source_work_item_type, 'autonomy_opportunity',
            :invitation_ids_json, :payload_hash)
      `).run({
        ':conversation_id': conversationId,
        ':room_id': roomId,
        ':creator_resident_id': residentId,
        ':turn_id': turnId,
        ':call_id': callId,
        ':source_conversation_id': sourceConversationId,
        ':source_message_id': sourceMessageId,
        ':source_work_item_id': sourceWorkItemId,
        ':source_work_item_type': sourceWorkItemType,
        ':invitation_ids_json': JSON.stringify(invitations.map(item => ({
          invitation_id: item.invitation_id, resident_id: item.resident_id,
        }))),
        ':payload_hash': payloadHash,
      });

      // Starting a discussion is an explicit decision to keep it on the
      // creator's own attention agenda. Invitees make a separate follow choice
      // after accepting; acceptance alone does not opt them into future pings.
      this.db.prepare(`
        INSERT INTO house_room_conversation_follows
          (id, resident_id, conversation_id, after_sequence)
        VALUES (:id, :resident_id, :conversation_id, 0)
      `).run({
        ':id': createId(), ':resident_id': residentId, ':conversation_id': conversationId,
      });

      const conversation = this.getConversation(conversationId);
      const participants = this.getConversationParticipants(conversationId);
      this.db.exec('COMMIT');
      transactionOpen = false;
      return { created: true, conversation, participants, invitations, events: invitationEvents };
    } catch (error) {
      if (transactionOpen) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listResidentRoomConversationFollows(residentId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return [];
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 100);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    const rows = this.db.prepare(`
      SELECT follow.id AS follow_id, follow.conversation_id, conversation.room_id,
        room.name AS room_name, conversation.title,
        datetime(follow.followed_at) AS followed_at,
        COALESCE(attention.message_count, 0) AS pending_message_count,
        COALESCE(attention.generation, 0) AS generation,
        COALESCE(attention.queued_generation, 0) AS queued_generation
      FROM house_room_conversation_follows follow
      JOIN conversations conversation ON conversation.id = follow.conversation_id
      JOIN rooms room ON room.id = conversation.room_id
      LEFT JOIN house_room_conversation_attention attention ON attention.follow_id = follow.id
      WHERE follow.resident_id = :resident_id AND follow.unfollowed_at IS NULL
        AND conversation.kind = 'chat' AND conversation.archived_at IS NULL
      ORDER BY datetime(follow.followed_at) DESC, follow.id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':resident_id': residentId, ':limit': limit, ':offset': offset });
    return rows.filter(row =>
      this.isResidentAuthorizedForConversation(residentId, row.conversation_id),
    ).map(row => ({
      ...row, pending_message_count: Number(row.pending_message_count),
      has_pending_attention: Number(row.generation) > Number(row.queued_generation),
    }));
  }

  followRoomConversation(residentId, conversationId) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const conversation = this.db.prepare(`
        SELECT id, room_id, kind, archived_at FROM conversations WHERE id = :conversation_id
      `).get({ ':conversation_id': conversationId });
      if (!conversation || conversation.kind !== 'chat' || !conversation.room_id ||
          conversation.archived_at ||
          !this.isResidentAuthorizedForConversation(residentId, conversationId)) {
        this.db.exec('COMMIT'); return null;
      }
      const existing = this.db.prepare(`
        SELECT id, after_sequence, datetime(followed_at) AS followed_at
        FROM house_room_conversation_follows
        WHERE resident_id = :resident_id AND conversation_id = :conversation_id
          AND unfollowed_at IS NULL
      `).get({ ':resident_id': residentId, ':conversation_id': conversationId });
      if (existing) {
        this.db.exec('COMMIT');
        return {
          follow_id: existing.id, resident_id: residentId, conversation_id: conversationId,
          after_sequence: Number(existing.after_sequence), followed_at: existing.followed_at,
          following: true, changed: false,
        };
      }
      const afterSequence = Number(this.db.prepare(`
        SELECT COALESCE(MAX(sequence.sequence), 0) AS sequence
        FROM conversation_messages message
        JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
        WHERE message.conversation_id = :conversation_id
      `).get({ ':conversation_id': conversationId })?.sequence || 0);
      const followId = createId();
      this.db.prepare(`
        INSERT INTO house_room_conversation_follows
          (id, resident_id, conversation_id, after_sequence)
        VALUES (:id, :resident_id, :conversation_id, :after_sequence)
      `).run({
        ':id': followId, ':resident_id': residentId,
        ':conversation_id': conversationId, ':after_sequence': afterSequence,
      });
      const followedAt = this.db.prepare(
        'SELECT datetime(followed_at) AS followed_at FROM house_room_conversation_follows WHERE id = :id'
      ).get({ ':id': followId })?.followed_at || null;
      this.db.exec('COMMIT');
      return {
        follow_id: followId, resident_id: residentId, conversation_id: conversationId,
        after_sequence: afterSequence, followed_at: followedAt,
        following: true, changed: true,
      };
    } catch (error) {
      this.db.exec('ROLLBACK'); throw error;
    }
  }

  unfollowRoomConversation(residentId, conversationId) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare(`
        SELECT id FROM house_room_conversation_follows
        WHERE resident_id = :resident_id AND conversation_id = :conversation_id
          AND unfollowed_at IS NULL
      `).get({ ':resident_id': residentId, ':conversation_id': conversationId });
      if (!existing) {
        this.db.exec('COMMIT');
        return { resident_id: residentId, conversation_id: conversationId, following: false, changed: false };
      }
      this.db.prepare(`
        UPDATE house_room_conversation_follows SET unfollowed_at = CURRENT_TIMESTAMP
        WHERE id = :id AND unfollowed_at IS NULL
      `).run({ ':id': existing.id });
      this.db.prepare('DELETE FROM house_room_conversation_attention WHERE follow_id = :follow_id')
        .run({ ':follow_id': existing.id });
      this.db.exec('COMMIT');
      return {
        follow_id: existing.id, resident_id: residentId,
        conversation_id: conversationId, following: false, changed: true,
      };
    } catch (error) {
      this.db.exec('ROLLBACK'); throw error;
    }
  }

  readResidentRoomConversationMessages(residentId, conversationId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return null;
    const conversation = this.db.prepare(`
      SELECT id, room_id, kind, resident_id, created_at, archived_at
      FROM conversations WHERE id = :conversation_id
    `).get({ ':conversation_id': conversationId });
    if (!conversation || conversation.kind !== 'chat' || !conversation.room_id ||
        !this.isResidentAuthorizedForConversation(residentId, conversationId)) return null;

    let afterSequence = 0;
    const participant = this.db.prepare(`
      SELECT joined_after_sequence, joined_at
      FROM house_conversation_participants
      WHERE conversation_id = :conversation_id
        AND participant_kind = 'resident' AND participant_id = :resident_id
        AND status = 'accepted'
    `).get({ ':conversation_id': conversationId, ':resident_id': residentId });
    if (participant) {
      // Accepted participants created with a conversation may have no explicit
      // joined_after_sequence. Treat that as the start of the thread rather
      // than deriving a boundary from joined_at: SQLite stores joined_at and
      // message timestamps at second resolution, which can hide messages
      // posted later in that same second. Later invitees have an explicit
      // sequence boundary persisted when they accept.
      if (participant.joined_after_sequence !== null &&
          participant.joined_after_sequence !== undefined) {
        afterSequence = Math.max(afterSequence, Number(participant.joined_after_sequence) || 0);
      }
    } else {
      // Role-office holders may have implicit conversation access without an
      // explicit participant row. Preserve their assignment-time history gate.
      const assignment = this.db.prepare(`
        SELECT assignment.assigned_at
        FROM house_role_assignments assignment
        JOIN house_role_offices office ON office.role_id = assignment.role_id
        WHERE assignment.resident_id = :resident_id
          AND assignment.ended_at IS NULL AND office.room_id = :room_id
        ORDER BY datetime(assignment.assigned_at) DESC LIMIT 1
      `).get({ ':resident_id': residentId, ':room_id': conversation.room_id });
      const joinedAt = assignment?.assigned_at || conversation.created_at;
      if (joinedAt) {
        afterSequence = Number(this.db.prepare(`
          SELECT COALESCE(MAX(sequence.sequence), 0) AS sequence
          FROM conversation_messages message
          JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
          WHERE message.conversation_id = :conversation_id
            AND datetime(message.created_at) <= datetime(:joined_at)
        `).get({ ':conversation_id': conversationId, ':joined_at': joinedAt })?.sequence || 0);
      }
    }
    const roomHistory = this.getRoomConversationHistoryAccess(conversationId, 'resident', residentId);
    if (!roomHistory?.allowed) return null;
    if (Number.isSafeInteger(roomHistory.after_sequence) && roomHistory.after_sequence >= 0) {
      afterSequence = Math.max(afterSequence, roomHistory.after_sequence);
    }
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 50, 1), 100);
    const anchoredMessageId = typeof options.latest_message_id === 'string' &&
      options.latest_message_id.trim() ? options.latest_message_id.trim() : null;
    const offset = anchoredMessageId ? 0 : Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    let throughSequence = null;
    if (anchoredMessageId) {
      const anchor = this.db.prepare(`
        SELECT sequence.sequence
        FROM conversation_messages message
        JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
        WHERE message.id = :message_id AND message.conversation_id = :conversation_id
          AND message.role IN ('user', 'assistant')
      `).get({ ':message_id': anchoredMessageId, ':conversation_id': conversationId });
      if (!anchor || Number(anchor.sequence) <= afterSequence) return null;
      throughSequence = Number(anchor.sequence);
    }
    // Attention reviews need the newest context ending at the message that
    // triggered them. Ordinary transcript reads retain their historical
    // oldest-first paging behavior.
    const sequenceCeiling = throughSequence === null ? '' : 'AND sequence.sequence <= :through_sequence';
    const sequenceOrder = throughSequence === null ? 'ASC' : 'DESC';
    const query = `
      SELECT message.id, message.role, message.content,
        datetime(message.created_at) AS created_at, sequence.sequence
      FROM conversation_messages message
      JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
      WHERE message.conversation_id = :conversation_id
        AND message.role IN ('user', 'assistant')
        AND sequence.sequence > :after_sequence
        ${sequenceCeiling}
        AND NOT (CASE WHEN json_valid(message.metadata) THEN
          (COALESCE(json_extract(message.metadata, '$.dreaming_lifecycle'), 0) = 1 OR
           (json_extract(message.metadata, '$.source') = 'house-snapshot' AND
            COALESCE(json_extract(message.metadata, '$.snapshot_lifecycle'), 0) = 1))
          ELSE 0 END)
      ORDER BY sequence.sequence ${sequenceOrder} LIMIT :limit OFFSET :offset
    `;
    const messages = this.db.prepare(query).all({
      ':conversation_id': conversationId, ':after_sequence': afterSequence,
      ...(throughSequence === null ? {} : { ':through_sequence': throughSequence }),
      ':limit': limit, ':offset': offset,
    }).map(({ sequence: _sequence, ...message }) => message);
    if (throughSequence !== null) messages.reverse();
    return {
      conversation_id: conversationId, room_id: conversation.room_id,
      after_sequence: afterSequence,
      ...(anchoredMessageId ? { latest_message_id: anchoredMessageId } : {}),
      messages,
    };
  }

  listPendingRoomConversationAttention(residentId, options = {}) {
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return [];
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 100, 1), 200);
    const rows = this.db.prepare(`
      SELECT follow.id AS follow_id, follow.conversation_id,
        conversation.room_id, attention.latest_message_id,
        attention.latest_message_sequence, attention.generation,
        attention.queued_generation, attention.message_count
      FROM house_room_conversation_attention attention
      JOIN house_room_conversation_follows follow ON follow.id = attention.follow_id
      JOIN conversations conversation ON conversation.id = follow.conversation_id
      WHERE follow.resident_id = :resident_id AND follow.unfollowed_at IS NULL
        AND conversation.kind = 'chat' AND conversation.archived_at IS NULL
        AND attention.generation > attention.queued_generation
      ORDER BY datetime(attention.updated_at) ASC, follow.id ASC LIMIT :limit
    `).all({ ':resident_id': residentId, ':limit': limit });
    return rows.filter(row =>
      this.isResidentAuthorizedForConversation(residentId, row.conversation_id),
    ).map(row => ({
      ...row, generation: Number(row.generation),
      queued_generation: Number(row.queued_generation),
      message_count: Number(row.message_count),
      latest_message_sequence: Number(row.latest_message_sequence),
    }));
  }

  markRoomConversationAttentionQueued(followId, generation) {
    if (typeof followId !== 'string' || !followId.trim() ||
        !Number.isSafeInteger(generation) || generation < 1) return false;
    const result = this.db.prepare(`
      UPDATE house_room_conversation_attention
      SET queued_generation = :generation, message_count = 0, updated_at = CURRENT_TIMESTAMP
      WHERE follow_id = :follow_id AND generation = :generation
        AND queued_generation < :generation
    `).run({ ':follow_id': followId, ':generation': generation });
    return Number(result.changes) === 1;
  }

  getRoomConversationAttentionCandidate(residentId, followId, generation) {
    if (typeof followId !== 'string' || !followId.trim() ||
        !Number.isSafeInteger(generation) || generation < 1) return null;
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active') ||
        this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) return null;
    const row = this.db.prepare(`
      SELECT follow.id AS follow_id, follow.conversation_id,
        conversation.room_id, attention.latest_message_id,
        attention.latest_message_sequence, attention.generation,
        attention.queued_generation, attention.message_count
      FROM house_room_conversation_attention attention
      JOIN house_room_conversation_follows follow ON follow.id = attention.follow_id
      JOIN conversations conversation ON conversation.id = follow.conversation_id
      WHERE follow.id = :follow_id AND follow.resident_id = :resident_id
        AND follow.unfollowed_at IS NULL AND conversation.kind = 'chat'
        AND conversation.archived_at IS NULL
        AND attention.generation = :generation
        AND attention.queued_generation >= :generation
    `).get({
      ':follow_id': followId, ':resident_id': residentId, ':generation': generation,
    });
    if (!row || !this.isResidentAuthorizedForConversation(residentId, row.conversation_id)) return null;
    return {
      ...row, generation: Number(row.generation),
      queued_generation: Number(row.queued_generation),
      message_count: Number(row.message_count),
      latest_message_sequence: Number(row.latest_message_sequence),
    };
  }


  /**
   * Persist one resident-authored contribution to an accepted room chat.
   * The contribution is attached to the exact running House turn/tool call
   * that produced it; it is not a new user prompt or a nested inference turn.
   */
  createResidentRoomConversationMessage(residentId, conversationId, input = {}) {
    const resident = this.getResident(residentId);
    const {
      id, content, originating_turn_id: turnId,
      originating_call_id: callId,
      originating_conversation_id: sourceConversationId,
      originating_message_id: sourceMessageId,
      agency_cycle: agencyCycle = false,
    } = input;

    if (typeof id !== 'string' || !id.trim() || id.length > 200 ||
        typeof content !== 'string' || !content.trim() || content.length > 8000 ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200 ||
        typeof sourceConversationId !== 'string' || !sourceConversationId.trim() ||
        typeof sourceMessageId !== 'string' || !sourceMessageId.trim()) {
      throw new TypeError('A bounded message and exact originating House turn/tool-call provenance are required');
    }
    if (!resident || (resident.status && resident.status !== 'active')) return null;

    let transactionOpen = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      const currentResident = this.getResident(residentId);
      if (!currentResident || (currentResident.status && currentResident.status !== 'active') ||
          this.isResidentCapabilityEnabled(residentId, 'house_room_conversations') !== true) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }
      const conversation = this.db.prepare(`
        SELECT id, room_id, kind, archived_at
        FROM conversations WHERE id = :conversation_id
      `).get({ ':conversation_id': conversationId });
      if (!conversation || conversation.kind !== 'chat' || !conversation.room_id ||
          conversation.archived_at ||
          !this.isResidentAuthorizedForConversation(residentId, conversationId)) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      const originTurn = this.db.prepare(`
        SELECT id, resident_id, conversation_id, user_message_id, status
        FROM conversation_turns WHERE id = :turn_id
      `).get({ ':turn_id': turnId });
      if (!originTurn || originTurn.resident_id !== residentId ||
          originTurn.conversation_id !== sourceConversationId ||
          sourceConversationId === conversationId ||
          originTurn.user_message_id !== sourceMessageId) {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      // Do not publish private source-conversation/message IDs into the shared
      // room transcript. The exact turn/call pair is sufficient attribution.
      const metadata = {
        source: 'house_room_conversation_contribution',
        sender: {
          kind: 'resident',
          id: residentId,
          display_name: currentResident.name || 'House resident',
        },
        origin: {
          kind: 'resident_turn_tool_call',
          turn_id: turnId,
          call_id: callId,
          agency_cycle: agencyCycle === true,
        },
      };

      const existing = this.db.prepare(`
        SELECT id, conversation_id, role, content, metadata
        FROM conversation_messages WHERE id = :id
      `).get({ ':id': id });
      if (existing) {
        let existingMetadata = null;
        try {
          existingMetadata = typeof existing.metadata === 'string'
            ? JSON.parse(existing.metadata) : existing.metadata;
        } catch { existingMetadata = null; }
        const existingOrigin = existingMetadata?.origin;
        const sameCall = existing.conversation_id === conversationId &&
          existing.role === 'assistant' && existing.content === content &&
          existingMetadata?.source === metadata.source &&
          existingMetadata?.sender?.kind === 'resident' &&
          existingMetadata?.sender?.id === residentId &&
          existingOrigin?.kind === 'resident_turn_tool_call' &&
          existingOrigin?.turn_id === turnId &&
          existingOrigin?.call_id === callId &&
          existingOrigin?.agency_cycle === (agencyCycle === true);
        if (!sameCall) {
          throw new Error('This room contribution ID is already used by a different message or originating tool call');
        }
        const message = this.getConversationMessage(id);
        this.db.exec('COMMIT');
        transactionOpen = false;
        return { created: false, message };
      }

      // New writes must originate from the resident's current executing turn.
      // A completed/interrupted turn may only retrieve its exact prior write.
      if (originTurn.status !== 'running') {
        this.db.exec('COMMIT');
        transactionOpen = false;
        return null;
      }

      this.db.prepare(`
        INSERT INTO conversation_messages
          (id, conversation_id, role, content, metadata, created_at)
        VALUES (:id, :conversation_id, 'assistant', :content, :metadata, CURRENT_TIMESTAMP)
      `).run({
        ':id': id,
        ':conversation_id': conversationId,
        ':content': content,
        ':metadata': JSON.stringify(metadata),
      });
      this.db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = :id')
        .run({ ':id': conversationId });

      const messageSequence = Number(this.db.prepare(`
        SELECT sequence FROM house_conversation_message_sequences WHERE message_id = :message_id
      `).get({ ':message_id': id })?.sequence || 0);
      if (messageSequence < 1) {
        throw new Error('Resident room message sequence could not be assigned');
      }

      // Backfill accepted participants in legacy threads that predate default
      // attention subscriptions. Preserve any prior follow history, including
      // an explicit unfollow, and do not replay older messages.
      const acceptedResidents = this.db.prepare(`
        SELECT participant_id
        FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND status = 'accepted'
        UNION
        SELECT resident_id AS participant_id
        FROM conversations
        WHERE id = :conversation_id AND room_id IS NOT NULL
      `).all({ ':conversation_id': conversationId });
      const hasFollowHistory = this.db.prepare(`
        SELECT 1
        FROM house_room_conversation_follows
        WHERE resident_id = :resident_id AND conversation_id = :conversation_id
        LIMIT 1
      `);
      const insertLegacyFollow = this.db.prepare(`
        INSERT INTO house_room_conversation_follows
          (id, resident_id, conversation_id, after_sequence)
        VALUES (:id, :resident_id, :conversation_id, :after_sequence)
      `);
      for (const participant of acceptedResidents) {
        const participantId = participant.participant_id;
        if (hasFollowHistory.get({
          ':resident_id': participantId,
          ':conversation_id': conversationId,
        }) || !this.isResidentAuthorizedForConversation(participantId, conversationId)) continue;
        insertLegacyFollow.run({
          ':id': createId(),
          ':resident_id': participantId,
          ':conversation_id': conversationId,
          ':after_sequence': Math.max(0, messageSequence - 1),
        });
      }

      // A resident contribution is a real conversation message. Give every
      // other active follower a metadata-only attention opportunity; never
      // notify the author about their own post or start inference here.
      const follows = this.db.prepare(`
        SELECT id, resident_id, after_sequence
        FROM house_room_conversation_follows
        WHERE conversation_id = :conversation_id AND unfollowed_at IS NULL
          AND resident_id != :author_resident_id
      `).all({
        ':conversation_id': conversationId,
        ':author_resident_id': residentId,
      });
      const upsertAttention = this.db.prepare(`
        INSERT INTO house_room_conversation_attention
          (follow_id, latest_message_id, latest_message_sequence,
            generation, queued_generation, message_count)
        VALUES (:follow_id, :message_id, :message_sequence, 1, 0, 1)
        ON CONFLICT(follow_id) DO UPDATE SET
          latest_message_id = excluded.latest_message_id,
          latest_message_sequence = excluded.latest_message_sequence,
          generation = house_room_conversation_attention.generation + 1,
          message_count = house_room_conversation_attention.message_count + 1,
          updated_at = CURRENT_TIMESTAMP
      `);
      for (const follow of follows) {
        if (messageSequence <= Number(follow.after_sequence || 0) ||
            !this.isResidentAuthorizedForConversation(follow.resident_id, conversationId)) continue;
        upsertAttention.run({
          ':follow_id': follow.id,
          ':message_id': id,
          ':message_sequence': messageSequence,
        });
      }

      const message = this.getConversationMessage(id);
      this.db.exec('COMMIT');
      transactionOpen = false;
      return { created: true, message };
    } catch (error) {
      if (transactionOpen) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setRoomPrimaryConversation(roomId, conversationId, actorKind, actorId) {
    const canManage = actorKind === 'owner'
      ? this.isCanonicalHouseRoom(roomId)
      : this.canManageRoomForActor(roomId, actorKind, actorId);
    if (!canManage) return null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT id FROM conversations
        WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
          AND archived_at IS NULL
      `).get({ ':conversation_id': conversationId, ':room_id': roomId });
      if (!target) {
        this.db.exec('COMMIT');
        return null;
      }

      this.db.prepare(`
        UPDATE conversations SET is_primary = 0
        WHERE room_id = :room_id AND kind = 'chat' AND is_primary = 1
      `).run({ ':room_id': roomId });
      const changed = this.db.prepare(`
        UPDATE conversations SET is_primary = 1
        WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
      `).run({ ':conversation_id': conversationId, ':room_id': roomId });
      if (Number(changed.changes) !== 1) throw new Error('Primary room conversation could not be updated');

      this.db.exec('COMMIT');
      return { room_id: roomId, conversation_id: conversationId, is_primary: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Read the lifecycle journal for one room chat. Authorization is enforced by
   * the API before this query; the storage layer still constrains the lookup to
   * the exact room/conversation pair and bounds pagination.
   */
  listRoomConversationEvents(roomId, conversationId, { limit = 100, offset = 0, includeTitles = true } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return null;
    const exists = this.db.prepare(`
      SELECT 1 FROM conversations
      WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
    `).get({ ':conversation_id': conversationId, ':room_id': roomId });
    if (!exists) return null;
    return this.db.prepare(`
      SELECT id, room_id, conversation_id, event_type, actor_kind, actor_id,
        previous_title, title, datetime(created_at) AS created_at
      FROM house_room_conversation_events
      WHERE room_id = :room_id AND conversation_id = :conversation_id
      ORDER BY datetime(created_at) DESC, rowid DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':room_id': roomId, ':conversation_id': conversationId,
      ':limit': limit, ':offset': offset,
    }).map(event => ({
      ...event,
      previous_title: includeTitles ? event.previous_title : null,
      title: includeTitles ? event.title : null,
      titles_redacted: !includeTitles,
    }));
  }

  _recordRoomConversationEvent({ roomId, conversationId, eventType, actorKind, actorId, previousTitle = null, title = null }) {
    this.db.prepare(`
      INSERT INTO house_room_conversation_events
        (id, room_id, conversation_id, event_type, actor_kind, actor_id, previous_title, title)
      VALUES (:id, :room_id, :conversation_id, :event_type, :actor_kind, :actor_id, :previous_title, :title)
    `).run({
      ':id': createId(), ':room_id': roomId, ':conversation_id': conversationId,
      ':event_type': eventType, ':actor_kind': actorKind, ':actor_id': actorId,
      ':previous_title': previousTitle, ':title': title,
    });
  }

  renameRoomConversation(roomId, conversationId, title, actorKind, actorId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT id, title, archived_at FROM conversations
        WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
      `).get({ ':conversation_id': conversationId, ':room_id': roomId });
      if (!target) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (target.archived_at) {
        this.db.exec('COMMIT');
        return { outcome: 'archived', conversation: this.getConversation(conversationId) };
      }
      if (target.title === title) {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', conversation: this.getConversation(conversationId) };
      }
      this.db.prepare(`
        UPDATE conversations SET title = :title, updated_at = CURRENT_TIMESTAMP
        WHERE id = :conversation_id
      `).run({ ':title': title, ':conversation_id': conversationId });
      this._recordRoomConversationEvent({
        roomId, conversationId, eventType: 'renamed', actorKind, actorId,
        previousTitle: target.title, title,
      });
      this.db.exec('COMMIT');
      return { outcome: 'renamed', conversation: this.getConversation(conversationId) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  archiveRoomConversation(roomId, conversationId, actorKind, actorId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT id, title, is_primary, archived_at FROM conversations
        WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
      `).get({ ':conversation_id': conversationId, ':room_id': roomId });
      if (!target) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (target.archived_at) {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', conversation: this.getConversation(conversationId) };
      }
      const activeTurn = this.db.prepare(`
        SELECT id FROM conversation_turns
        WHERE conversation_id = :conversation_id AND status IN ('pending','running')
        LIMIT 1
      `).get({ ':conversation_id': conversationId });
      if (activeTurn) {
        this.db.exec('COMMIT');
        return { outcome: 'active_turns', active_turn_id: activeTurn.id };
      }

      this.db.prepare(`
        UPDATE conversations
        SET archived_at = CURRENT_TIMESTAMP, archived_by_kind = :actor_kind,
            archived_by_id = :actor_id, is_primary = 0, updated_at = CURRENT_TIMESTAMP
        WHERE id = :conversation_id
      `).run({
        ':actor_kind': actorKind, ':actor_id': actorId, ':conversation_id': conversationId,
      });
      let primaryConversationId = null;
      if (Number(target.is_primary) === 1) {
        const replacement = this.db.prepare(`
          SELECT id FROM conversations
          WHERE room_id = :room_id AND kind = 'chat' AND archived_at IS NULL
            AND id != :conversation_id
          ORDER BY datetime(created_at), id
          LIMIT 1
        `).get({ ':room_id': roomId, ':conversation_id': conversationId });
        if (replacement) {
          this.db.prepare('UPDATE conversations SET is_primary = 1 WHERE id = :id')
            .run({ ':id': replacement.id });
          primaryConversationId = replacement.id;
        }
      }
      this._recordRoomConversationEvent({
        roomId, conversationId, eventType: 'archived', actorKind, actorId,
        previousTitle: target.title, title: target.title,
      });
      this.db.exec('COMMIT');
      return {
        outcome: 'archived',
        conversation: this.getConversation(conversationId),
        primary_conversation_id: primaryConversationId,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  restoreRoomConversation(roomId, conversationId, actorKind, actorId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db.prepare(`
        SELECT id, title, archived_at FROM conversations
        WHERE id = :conversation_id AND room_id = :room_id AND kind = 'chat'
      `).get({ ':conversation_id': conversationId, ':room_id': roomId });
      if (!target) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (!target.archived_at) {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', conversation: this.getConversation(conversationId) };
      }
      this.db.prepare(`
        UPDATE conversations
        SET archived_at = NULL, archived_by_kind = NULL, archived_by_id = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = :conversation_id
      `).run({ ':conversation_id': conversationId });
      const hasPrimary = this.db.prepare(`
        SELECT 1 FROM conversations
        WHERE room_id = :room_id AND kind = 'chat' AND is_primary = 1 AND archived_at IS NULL
      `).get({ ':room_id': roomId });
      if (!hasPrimary) {
        this.db.prepare('UPDATE conversations SET is_primary = 1 WHERE id = :id')
          .run({ ':id': conversationId });
      }
      this._recordRoomConversationEvent({
        roomId, conversationId, eventType: 'restored', actorKind, actorId,
        previousTitle: target.title, title: target.title,
      });
      this.db.exec('COMMIT');
      return { outcome: 'restored', conversation: this.getConversation(conversationId) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  isRoomOwner(roomId, ownerKind, ownerId) {
    if (!['user', 'resident'].includes(ownerKind) || typeof ownerId !== 'string') return false;
    return Boolean(this.db.prepare(
      'SELECT 1 FROM rooms WHERE id = :room_id AND owner_kind = :kind AND owner_id = :owner_id'
    ).get({ ':room_id': roomId, ':kind': ownerKind, ':owner_id': ownerId }));
  }

  isRoomMemberForActor(roomId, memberKind, memberId) {
    if (!['user', 'resident'].includes(memberKind) || typeof memberId !== 'string') return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM house_room_members
      WHERE room_id = :room_id AND member_kind = :kind AND member_id = :member_id`)
      .get({ ':room_id': roomId, ':kind': memberKind, ':member_id': memberId }));
  }

  canActorAccessRoom(roomId, memberKind, memberId) {
    const room = this.getRoom(roomId);
    return Boolean(room && ['user', 'resident'].includes(memberKind) &&
      (this.isCanonicalHouseRoom(roomId) || this.isRoomOwner(roomId, memberKind, memberId) ||
       this.isRoomMemberForActor(roomId, memberKind, memberId)));
  }

  // ==================== Memory Operations ====================

  /**
   * Create a new memory
   * @param {Object} memory - Memory data
   * @param {string} memory.resident_id - Resident ID
   * @param {string} memory.type - Memory type
   * @param {string} memory.content - Memory content
   * @param {Object} memory.metadata - Memory metadata (JSON object)
   * @returns {Object} Created memory
   */
  createMemory(memory) {
    const { id, resident_id, type, content, metadata } = memory;

    this.db.prepare(
      `INSERT INTO memories (id, resident_id, type, content, metadata, created_at)
       VALUES (:id, :resident_id, :type, :content, :metadata, CURRENT_TIMESTAMP)`
    ).run({
      ':id': id,
      ':resident_id': resident_id,
      ':type': type,
      ':content': content,
      ':metadata': typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
    });

    return this.getMemory(id);
  }

  /**
   * Retrieve a memory by ID
   * @param {string} id - Memory ID
   * @returns {Object|null} Memory or null if not found
   */
  getMemory(id) {
    const row = this.db.prepare(
      `SELECT id, resident_id, type, content, metadata, status, revision,
        datetime(created_at) as created_at, datetime(updated_at) as updated_at,
        (SELECT json_group_array(t.name) FROM memory_tags t
          JOIN memory_tag_assignments a ON a.tag_id = t.id
          WHERE a.memory_id = memories.id AND a.resident_id = memories.resident_id) AS tags_json
       FROM memories WHERE id = :id`
    ).get({ ':id': id });

    if (!row) return null;

    return {
      ...row,
      metadata: JSON.parse(row.metadata),
      tags: row.tags_json ? JSON.parse(row.tags_json) : [],
    };
  }

  /**
   * Retrieve a memory only when it belongs to the supplied resident.
   * This is the required storage primitive for resident-scoped callers.
   */
  getMemoryForResident(id, residentId) {
    const row = this.db.prepare(
      `SELECT id, resident_id, type, content, metadata, status, revision,
        datetime(created_at) as created_at, datetime(updated_at) as updated_at,
        (SELECT json_group_array(t.name) FROM memory_tags t
          JOIN memory_tag_assignments a ON a.tag_id = t.id
          WHERE a.memory_id = memories.id AND a.resident_id = memories.resident_id) AS tags_json
       FROM memories WHERE id = :id AND resident_id = :resident_id`
    ).get({ ':id': id, ':resident_id': residentId });
    if (!row) return null;
    return { ...row, metadata: JSON.parse(row.metadata), tags: row.tags_json ? JSON.parse(row.tags_json) : [] };
  }

  /**
   * List memories for a resident
   * @param {string} resident_id - Resident ID
   * @param {Object} options - Query options
   * @param {string} options.type - Filter by memory type
   * @param {number} options.limit - Limit results
   * @param {number} options.offset - Offset for pagination
   * @returns {Object[]} Memories
   */
  listMemories(resident_id, options = {}) {
    const { type, search, status = null, limit = 50, offset = 0 } = options;
    const conditions = ['resident_id = :resident_id'];
    const params = { ':resident_id': resident_id, ':limit': limit, ':offset': offset };
    if (status && status !== 'all') {
      const requested = String(status).split(',').filter(value =>
        ['active', 'disputed', 'archived', 'deleted', 'superseded'].includes(value));
      if (!requested.length) throw new TypeError('Invalid memory status filter');
      conditions.push('status IN (' + requested.map((_, index) => ':status' + index).join(', ') + ')');
      requested.forEach((value, index) => { params[':status' + index] = value; });
    } else if (!status) {
      conditions.push("status IN ('active','disputed')");
    }
    if (type) { conditions.push('type = :type'); params[':type'] = type; }
    if (typeof search === 'string' && search.trim()) {
      // Literal matching: '%' and '_' in user queries are not wildcards.
      conditions.push('(instr(lower(content), lower(:search)) > 0 OR instr(lower(metadata), lower(:search)) > 0 OR EXISTS (' +
        'SELECT 1 FROM memory_tags t JOIN memory_tag_assignments a ON a.tag_id = t.id ' +
        'WHERE a.memory_id = memories.id AND a.resident_id = memories.resident_id ' +
        'AND instr(lower(t.name), lower(:search)) > 0))');
      params[':search'] = search.trim();
    }
    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const rows = this.db.prepare(
      `SELECT id, resident_id, type, content, metadata, status, revision,
         datetime(created_at) as created_at, datetime(updated_at) as updated_at,
         (SELECT json_group_array(t.name) FROM memory_tags t
           JOIN memory_tag_assignments a ON a.tag_id = t.id
           WHERE a.memory_id = memories.id AND a.resident_id = memories.resident_id) AS tags_json
       FROM memories
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT :limit OFFSET :offset`
    ).all(params);

    return rows.map((row) => ({
      ...row,
      metadata: JSON.parse(row.metadata),
      tags: row.tags_json ? JSON.parse(row.tags_json) : [],
    }));
  }

  /**
   * Delete a memory
   * @param {string} id - Memory ID
   * @returns {boolean} True if deleted, false if not found
   */
  deleteMemory(id) {
    const existing = this.getMemory(id);
    if (!existing) return false;

    this.db.prepare('DELETE FROM memories WHERE id = :id').run({ ':id': id });
    return true;
  }

  /**
   * Delete a memory only when it belongs to the supplied resident.
   * The single conditional DELETE avoids a read/delete ownership race.
   */
  deleteMemoryForResident(id, residentId) {
    const result = this.db.prepare(
      'DELETE FROM memories WHERE id = :id AND resident_id = :resident_id'
    ).run({ ':id': id, ':resident_id': residentId });
    return Number(result.changes) === 1;
  }


  // ==================== Human User Identity and Access ====================

  createHouseUser(input = {}) {
    const loginName = typeof input.login_name === 'string' ? input.login_name.trim() : '';
    const displayName = typeof input.display_name === 'string' ? input.display_name.trim() : '';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,39}$/.test(loginName)) {
      throw new TypeError('Login name must be 2-40 characters using letters, numbers, dots, underscores, or hyphens');
    }
    if (!displayName || displayName.length > 80) throw new TypeError('Display name must contain 1-80 characters');
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_users (id, login_name, display_name)
      VALUES (:id, :login_name, :display_name)
    `).run({ ':id': id, ':login_name': loginName, ':display_name': displayName });
    return this.getHouseUser(id);
  }

  getHouseUser(id) {
    const row = this.db.prepare(`
      SELECT id, login_name, display_name, status, time_zone, time_zone_mode,
        datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
      FROM house_users WHERE id = :id
    `).get({ ':id': id });
    return row ? { ...row, is_owner_participant: row.id === 'house-owner' } : null;
  }

  // Account-management listings intentionally exclude the linked owner
  // participant. That identity is a participant, not a separately managed or
  // independently authenticatable House user account.
  listHouseUsers() {
    return this.db.prepare(`
      SELECT id, login_name, display_name, status, time_zone, time_zone_mode,
        datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
      FROM house_users
      WHERE id <> 'house-owner'
      ORDER BY login_name COLLATE NOCASE
    `).all();
  }

  // Room rosters and invitee pickers need all human participants, including
  // the linked owner persona. Never expose its internal sentinel login name.
  listHouseParticipantUsers() {
    return this.db.prepare(`
      SELECT id,
        CASE WHEN id = 'house-owner' THEN NULL ELSE login_name END AS login_name,
        display_name, status, time_zone, time_zone_mode,
        datetime(created_at) AS created_at, datetime(updated_at) AS updated_at
      FROM house_users ORDER BY display_name COLLATE NOCASE, id
    `).all().map(row => ({
      ...row,
      is_owner_participant: row.id === 'house-owner',
    }));
  }

  listEligibleHouseUsersForResidents(residentIds = [], excludeUserId = null) {
    const ids = [...new Set(Array.isArray(residentIds) ? residentIds : [])];
    if (!ids.length || ids.some(id => typeof id !== 'string' || !this.getResident(id))) return [];
    return this.listHouseUsers()
      .filter(user => user.status === 'active' && user.id !== excludeUserId &&
        ids.every(residentId => this.isHouseUserGrantedResident(user.id, residentId)))
      .map(({ id, login_name, display_name }) => ({ id, login_name, display_name }));
  }

  setHouseUserTimeZone(userId, timeZone, mode = 'manual') {
    if (!['auto', 'manual'].includes(mode)) {
      throw new TypeError('Time-zone mode must be auto or manual');
    }
    if (typeof timeZone !== 'string' || !timeZone.trim()) {
      throw new TypeError('A valid IANA time-zone identifier is required');
    }
    const resolvedTimeZone = resolveHouseTimeZone(timeZone);
    const result = this.db.prepare(`
      UPDATE house_users
      SET time_zone = :time_zone, time_zone_mode = :time_zone_mode, updated_at = CURRENT_TIMESTAMP
      WHERE id = :id
    `).run({ ':id': userId, ':time_zone': resolvedTimeZone, ':time_zone_mode': mode });
    return Number(result.changes) === 1 ? this.getHouseUser(userId) : null;
  }

  setHouseUserStatus(userId, status) {
    if (!['active', 'disabled'].includes(status)) throw new TypeError('User status must be active or disabled');
    const current = this.getHouseUser(userId);
    if (current?.is_owner_participant) {
      throw new Error('The linked owner participant cannot be disabled as a user account');
    }
    const result = this.db.prepare(`
      UPDATE house_users SET status = :status, updated_at = CURRENT_TIMESTAMP WHERE id = :id
    `).run({ ':id': userId, ':status': status });
    return Number(result.changes) === 1 ? this.getHouseUser(userId) : null;
  }

  createHouseUserApiKey({ user_id, key_hash, key_prefix, label = 'Primary key', id } = {}) {
    const user = this.getHouseUser(user_id);
    if (!user) throw new Error('House user not found');
    if (user.is_owner_participant) throw new Error('The linked owner participant cannot have a separate user API key');
    if (typeof key_hash !== 'string' || !/^[a-f0-9]{64}$/.test(key_hash)) throw new TypeError('A SHA-256 API key verifier is required');
    if (typeof key_prefix !== 'string' || !key_prefix.startsWith('house_user_')) throw new TypeError('A valid API key prefix is required');
    const normalizedLabel = typeof label === 'string' ? label.trim().slice(0, 60) : '';
    const keyId = id || createId();
    this.db.prepare(`
      INSERT INTO house_user_api_keys (id, user_id, label, key_hash, key_prefix)
      VALUES (:id, :user_id, :label, :key_hash, :key_prefix)
    `).run({
      ':id': keyId, ':user_id': user_id, ':label': normalizedLabel || 'Primary key',
      ':key_hash': key_hash, ':key_prefix': key_prefix,
    });
    return this.listHouseUserApiKeys(user_id).find(key => key.id === keyId) || null;
  }

  authenticateHouseUserApiKey(key) {
    if (typeof key !== 'string' || !key.startsWith('house_user_')) return null;
    const keyHash = createHash('sha256').update(key, 'utf8').digest('hex');
    const row = this.db.prepare(`
      SELECT u.id, u.login_name, u.display_name, u.status, u.time_zone, u.time_zone_mode, k.id AS key_id
      FROM house_user_api_keys k
      JOIN house_users u ON u.id = k.user_id
      WHERE k.key_hash = :key_hash AND k.revoked_at IS NULL
        AND u.status = 'active' AND u.id <> 'house-owner'
    `).get({ ':key_hash': keyHash });
    if (!row) return null;
    this.db.prepare('UPDATE house_user_api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': row.key_id });
    const { key_id, status, ...user } = row;
    return user;
  }

  listHouseUserApiKeys(userId) {
    return this.db.prepare(`
      SELECT id, user_id, label, key_prefix,
        datetime(created_at) AS created_at,
        CASE WHEN last_used_at IS NULL THEN NULL ELSE datetime(last_used_at) END AS last_used_at,
        CASE WHEN revoked_at IS NULL THEN NULL ELSE datetime(revoked_at) END AS revoked_at
      FROM house_user_api_keys WHERE user_id = :user_id ORDER BY created_at DESC
    `).all({ ':user_id': userId });
  }

  revokeHouseUserApiKey(userId, keyId) {
    const result = this.db.prepare(`
      UPDATE house_user_api_keys SET revoked_at = CURRENT_TIMESTAMP
      WHERE id = :key_id AND user_id = :user_id AND revoked_at IS NULL
    `).run({ ':key_id': keyId, ':user_id': userId });
    return Number(result.changes) === 1;
  }

  grantHouseUserResidentAccess(userId, residentId, grantedBy = 'owner') {
    const user = this.getHouseUser(userId);
    if (!user) throw new Error('House user not found');
    if (user.is_owner_participant) {
      throw new Error('The owner participant cannot receive resident-home access grants');
    }
    if (!this.getResident(residentId)) throw new Error('Resident not found');
    this.db.prepare(`
      INSERT OR IGNORE INTO house_user_resident_access (user_id, resident_id, granted_by)
      VALUES (:user_id, :resident_id, :granted_by)
    `).run({ ':user_id': userId, ':resident_id': residentId, ':granted_by': grantedBy });
    return this.isHouseUserGrantedResident(userId, residentId);
  }

  revokeHouseUserResidentAccess(userId, residentId) {
    const result = this.db.prepare(`
      DELETE FROM house_user_resident_access WHERE user_id = :user_id AND resident_id = :resident_id
    `).run({ ':user_id': userId, ':resident_id': residentId });
    return Number(result.changes) === 1;
  }

  isHouseUserGrantedResident(userId, residentId) {
    if (this.getHouseUser(userId)?.is_owner_participant) return false;
    return Boolean(this.db.prepare(`
      SELECT 1 FROM house_user_resident_access
      WHERE user_id = :user_id AND resident_id = :resident_id
    `).get({ ':user_id': userId, ':resident_id': residentId }));
  }

  listHouseUserResidentAccess(userId) {
    if (this.getHouseUser(userId)?.is_owner_participant) return [];
    return this.db.prepare(`
      SELECT a.resident_id, r.name AS resident_name, datetime(a.granted_at) AS granted_at, a.granted_by
      FROM house_user_resident_access a
      JOIN residents r ON r.id = a.resident_id
      WHERE a.user_id = :user_id ORDER BY r.name COLLATE NOCASE
    `).all({ ':user_id': userId });
  }

  listResidentsForHouseUser(userId, options = {}) {
    if (this.getHouseUser(userId)?.is_owner_participant) return [];
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 200, 1), 500);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    return this.db.prepare(`
      SELECT r.id, r.name, r.status, r.created_at, r.updated_at
      FROM residents r
      JOIN house_user_resident_access a ON a.resident_id = r.id
      WHERE a.user_id = :user_id
      ORDER BY r.name COLLATE NOCASE
      LIMIT :limit OFFSET :offset
    `).all({ ':user_id': userId, ':limit': limit, ':offset': offset });
  }

  // ==================== Typed Conversation Participation ====================

  addConversationParticipant(conversationId, participantKind, participantId, role = 'member') {
    if (!['user', 'resident'].includes(participantKind)) throw new TypeError('Conversation participant kind must be user or resident');
    if (!['owner', 'member'].includes(role)) throw new TypeError('Conversation participant role must be owner or member');
    const targetConversation = this.getConversation(conversationId);
    if (!targetConversation || targetConversation.kind === 'social_direct') {
      throw new Error('Social direct membership is immutable through home-chat operations');
    }
    if (participantKind === 'user' && !this.getHouseUser(participantId)) throw new Error('House user not found');
    if (participantKind === 'resident' && !this.getResident(participantId)) throw new Error('Resident not found');
    const conversation = this.getConversation(conversationId);
    if (!conversation) throw new Error('Conversation not found');
    if (conversation.kind === 'autonomy') {
      throw new Error('Internal autonomy conversations cannot have additional participants');
    }
    if (conversation.is_archived) throw new Error('Archived conversations cannot accept new participants');
    if (conversation.room_id &&
        !this.isRoomAccessibleToActor(conversation.room_id, participantKind, participantId)) {
      throw new Error('Conversation participants must already have access to the containing room');
    }
    this.db.prepare(`
      INSERT INTO house_conversation_participants
        (conversation_id, participant_kind, participant_id, role)
      VALUES (:conversation_id, :kind, :participant_id, :role)
      ON CONFLICT(conversation_id, participant_kind, participant_id)
      DO UPDATE SET role = excluded.role
    `).run({
      ':conversation_id': conversationId, ':kind': participantKind,
      ':participant_id': participantId, ':role': role,
    });
    return this.getConversationParticipants(conversationId);
  }

  inviteHouseUserToConversation(conversationId, inviterUserId, inviteeUserId, { owner = false } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Resolve the persisted kind because getConversation() intentionally
      // omits it for ordinary chat records to preserve the public response shape.
      const conversation = this.db.prepare(
        'SELECT kind, room_id, archived_at FROM conversations WHERE id = :conversation_id'
      ).get({ ':conversation_id': conversationId });
      if (!conversation || conversation.kind !== 'chat') throw new Error('Conversation not found');
      if (conversation.archived_at) throw new Error('Archived conversations cannot accept new invitations');
      if (typeof inviteeUserId !== 'string' || !inviteeUserId.trim()) {
        throw new TypeError('An invited House user is required');
      }
      if (conversation.room_id &&
          !this.isRoomAccessibleToActor(conversation.room_id, 'user', inviteeUserId)) {
        throw new Error('The invitee must first be admitted to the containing room');
      }
      const invitee = this.getHouseUser(inviteeUserId);
      if (!invitee || invitee.status !== 'active') throw new Error('Invited user was not found or is disabled');

      // A validated House owner may invite a user even though the owner is not
      // represented as a human conversation participant. Normal user invites
      // still require accepted membership in the conversation.
      if (!owner && (!inviterUserId || !this.isHouseUserAuthorizedForConversation(inviterUserId, conversationId))) {
        throw new Error('Inviter is not an active member of this conversation');
      }
      const residentIds = this.db.prepare(`
        SELECT participant_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND status = 'accepted'
      `).all({ ':conversation_id': conversationId }).map(row => row.participant_id);
      if (!residentIds.length || (!conversation.room_id &&
          residentIds.some(id => !this.isHouseUserGrantedResident(inviteeUserId, id)))) {
        throw new Error('Invited user must have grants for every resident in the conversation');
      }

      const existing = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :invitee_id
      `).get({ ':conversation_id': conversationId, ':invitee_id': inviteeUserId });
      if (existing?.status === 'accepted') {
        this.db.exec('COMMIT');
        return { invited: false, reason: 'already_member', conversation_id: conversationId };
      }
      if (existing?.status === 'pending') {
        this.db.exec('COMMIT');
        return {
          invited: false, reason: 'invitation_pending',
          invitation_id: existing.invitation_id || null,
          conversation_id: conversationId,
        };
      }

      const invitationId = createId();
      this.db.prepare(`
        INSERT INTO house_conversation_participants
          (conversation_id, participant_kind, participant_id, role, status,
            invited_by_user_id, invitation_id)
        VALUES (:conversation_id, 'user', :invitee_id, 'member', 'pending',
          :inviter_id, :invitation_id)
        ON CONFLICT(conversation_id, participant_kind, participant_id)
        DO UPDATE SET status = 'pending', invited_by_user_id = excluded.invited_by_user_id,
          invited_by_resident_id = NULL, invitation_id = excluded.invitation_id
        WHERE house_conversation_participants.status = 'declined'
      `).run({
        ':conversation_id': conversationId, ':invitee_id': inviteeUserId,
        ':inviter_id': inviterUserId, ':invitation_id': invitationId,
      });
      const persisted = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :invitee_id
      `).get({ ':conversation_id': conversationId, ':invitee_id': inviteeUserId });
      if (persisted?.status !== 'pending' || persisted.invitation_id !== invitationId) {
        throw new Error('Human conversation invitation could not be persisted');
      }
      const participants = this.getConversationParticipants(conversationId);
      this.db.exec('COMMIT');
      return {
        invited: true, invitation_id: invitationId,
        conversation_id: conversationId, status: 'pending', participants,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #getPendingUserConversationInvitation(conversationId, userId) {
    if (typeof conversationId !== 'string' || !conversationId ||
        typeof userId !== 'string' || !userId) return null;
    const user = this.getHouseUser(userId);
    if (!user || user.status !== 'active') return null;
    const invitation = this.db.prepare(`
      SELECT p.invitation_id, p.status, c.kind, c.room_id, c.archived_at
      FROM house_conversation_participants p
      JOIN conversations c ON c.id = p.conversation_id
      WHERE p.conversation_id = :conversation_id
        AND p.participant_kind = 'user' AND p.participant_id = :user_id
        AND p.status = 'pending'
    `).get({ ':conversation_id': conversationId, ':user_id': userId });
    if (!invitation || invitation.kind !== 'chat' || invitation.archived_at) return null;
    if (invitation.room_id &&
        !this.isRoomAccessibleToActor(invitation.room_id, 'user', userId)) return null;
    const residentIds = this.db.prepare(`
      SELECT participant_id FROM house_conversation_participants
      WHERE conversation_id = :conversation_id
        AND participant_kind = 'resident' AND status = 'accepted'
    `).all({ ':conversation_id': conversationId }).map(row => row.participant_id);
    if (!residentIds.length || (!invitation.room_id &&
        residentIds.some(id => !this.isHouseUserGrantedResident(userId, id)))) return null;
    return invitation;
  }

  acceptConversationInvitation(conversationId, userId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invitation = this.#getPendingUserConversationInvitation(conversationId, userId);
      if (!invitation) {
        this.db.exec('COMMIT');
        return null;
      }
      const result = this.db.prepare(`
        UPDATE house_conversation_participants
        SET status = 'accepted',
          joined_at = CURRENT_TIMESTAMP,
          joined_after_sequence = COALESCE((
            SELECT MAX(sequence.sequence)
            FROM conversation_messages message
            JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
            WHERE message.conversation_id = :conversation_id
          ), 0)
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :user_id
          AND status = 'pending' AND invitation_id IS :invitation_id
      `).run({
        ':conversation_id': conversationId, ':user_id': userId,
        ':invitation_id': invitation.invitation_id || null,
      });
      if (Number(result.changes) !== 1) {
        this.db.exec('COMMIT');
        return null;
      }
      const participants = this.getConversationParticipants(conversationId);
      this.db.exec('COMMIT');
      return participants;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  declineConversationInvitation(conversationId, userId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invitation = this.#getPendingUserConversationInvitation(conversationId, userId);
      if (!invitation) {
        this.db.exec('COMMIT');
        return null;
      }
      const result = this.db.prepare(`
        UPDATE house_conversation_participants SET status = 'declined'
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :user_id
          AND status = 'pending' AND invitation_id IS :invitation_id
      `).run({
        ':conversation_id': conversationId, ':user_id': userId,
        ':invitation_id': invitation.invitation_id || null,
      });
      if (Number(result.changes) !== 1) {
        this.db.exec('COMMIT');
        return null;
      }
      const participants = this.getConversationParticipants(conversationId);
      this.db.exec('COMMIT');
      return participants;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listPendingConversationInvitations(userId) {
    const user = this.getHouseUser(userId);
    if (!user || user.status !== 'active') return [];
    return this.db.prepare(`
      SELECT p.invitation_id, c.id AS conversation_id, c.resident_id, c.room_id, c.summary,
        datetime(c.created_at) AS created_at,
        CASE WHEN p.invited_by_resident_id IS NOT NULL THEN 'resident'
          WHEN p.invited_by_user_id IS NOT NULL THEN 'user' ELSE 'house' END AS invited_by_kind,
        COALESCE(inviter.display_name, resident_inviter.name, 'House owner') AS invited_by_name
      FROM house_conversation_participants p
      JOIN conversations c ON c.id = p.conversation_id
      JOIN house_users invitee ON invitee.id = p.participant_id AND invitee.status = 'active'
      LEFT JOIN house_users inviter ON inviter.id = p.invited_by_user_id
      LEFT JOIN residents resident_inviter ON resident_inviter.id = p.invited_by_resident_id
      WHERE p.participant_kind = 'user' AND p.participant_id = :user_id
        AND p.status = 'pending' AND c.kind = 'chat' AND c.archived_at IS NULL
        AND (
          (
            c.room_id IS NOT NULL
            AND (
              EXISTS (
                SELECT 1 FROM house_room_members member
                WHERE member.room_id = c.room_id
                  AND member.member_kind = 'user' AND member.member_id = :user_id
              )
              OR EXISTS (
                SELECT 1 FROM rooms room
                WHERE room.id = c.room_id
                  AND room.owner_kind = 'user' AND room.owner_id = :user_id
              )
              OR EXISTS (
                SELECT 1 FROM house_canonical_rooms canonical
                WHERE canonical.room_id = c.room_id AND canonical.purpose = 'common'
              )
            )
          )
          OR (
            c.room_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM house_conversation_participants resident
              WHERE resident.conversation_id = c.id AND resident.participant_kind = 'resident'
                AND resident.status = 'accepted'
                AND NOT EXISTS (
                  SELECT 1 FROM house_user_resident_access access
                  WHERE access.user_id = :user_id AND access.resident_id = resident.participant_id
                )
            )
          )
        )
      ORDER BY c.created_at DESC
    `).all({ ':user_id': userId });
  }

  inviteResidentToRoomConversation(conversationId, inviterUserId, inviteeResidentId) {
    if (typeof inviterUserId !== 'string' || !inviterUserId ||
        typeof inviteeResidentId !== 'string' || !inviteeResidentId) {
      throw new TypeError('A human inviter and resident invitee are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const conversation = this.db.prepare(`
        SELECT id, resident_id, room_id, kind, archived_at
        FROM conversations WHERE id = :conversation_id
      `).get({ ':conversation_id': conversationId });
      if (!conversation || conversation.kind !== 'chat' || !conversation.room_id) {
        throw Object.assign(new Error('Only room chat conversations can invite resident participants'), { code: 'CONVERSATION_NOT_FOUND' });
      }
      if (conversation.archived_at) {
        throw Object.assign(new Error('Archived conversations cannot accept new invitations'), { code: 'CONVERSATION_ARCHIVED' });
      }
      const inviter = this.getHouseUser(inviterUserId);
      if (!inviter || inviter.status !== 'active') {
        throw Object.assign(new Error('The inviting House user is not active'), { code: 'INVITER_NOT_FOUND' });
      }
      const invitee = this.getResident(inviteeResidentId);
      if (!invitee || (invitee.status && invitee.status !== 'active')) {
        throw Object.assign(new Error('The invited resident is not active'), { code: 'INVITEE_NOT_FOUND' });
      }
      if (!this.isRoomAccessibleToActor(conversation.room_id, 'resident', inviteeResidentId)) {
        throw Object.assign(new Error('The resident must already have access to the containing room'), { code: 'ROOM_MEMBERSHIP_REQUIRED' });
      }

      const acceptedOwner = this.db.prepare(`
        SELECT 1 FROM house_conversation_participants
        WHERE conversation_id = :conversation_id AND participant_kind = 'user'
          AND participant_id = :user_id AND status = 'accepted' AND role = 'owner'
      `).get({ ':conversation_id': conversationId, ':user_id': inviterUserId });
      const roomManager = this.canManageRoomForActor(conversation.room_id, 'user', inviterUserId);
      if (!acceptedOwner && !roomManager) {
        throw Object.assign(new Error('The inviter must own the conversation or manage its room'), { code: 'CONVERSATION_MANAGE_REQUIRED' });
      }

      if (this.isConversationParticipant(conversationId, 'resident', inviteeResidentId)) {
        this.db.exec('COMMIT');
        return { invited: false, reason: 'already_member', conversation_id: conversationId, resident_id: inviteeResidentId };
      }
      const existing = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND participant_id = :resident_id
      `).get({ ':conversation_id': conversationId, ':resident_id': inviteeResidentId });
      if (existing?.status === 'pending') {
        this.db.exec('COMMIT');
        return { invited: false, reason: 'invitation_pending', invitation_id: existing.invitation_id };
      }

      const invitationId = createId();
      this.db.prepare(`
        INSERT INTO house_conversation_participants
          (conversation_id, participant_kind, participant_id, role, status,
            joined_at, invited_by_user_id, invitation_id)
        VALUES (:conversation_id, 'resident', :resident_id, 'member', 'pending',
          CURRENT_TIMESTAMP, :inviter_id, :invitation_id)
        ON CONFLICT(conversation_id, participant_kind, participant_id)
        DO UPDATE SET role = 'member', status = 'pending', joined_at = CURRENT_TIMESTAMP,
          invited_by_user_id = excluded.invited_by_user_id, invited_by_resident_id = NULL,
          invitation_id = excluded.invitation_id
        WHERE house_conversation_participants.status = 'declined'
      `).run({
        ':conversation_id': conversationId, ':resident_id': inviteeResidentId,
        ':inviter_id': inviterUserId, ':invitation_id': invitationId,
      });
      const persisted = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND participant_id = :resident_id
      `).get({ ':conversation_id': conversationId, ':resident_id': inviteeResidentId });
      if (persisted?.status !== 'pending' || persisted.invitation_id !== invitationId) {
        throw new Error('Resident conversation invitation could not be persisted');
      }

      this.db.prepare(`
        INSERT INTO house_room_conversation_participant_events
          (id, room_id, conversation_id, invitation_id, event_type,
            actor_kind, actor_id, subject_kind, subject_id)
        VALUES (:id, :room_id, :conversation_id, :invitation_id, 'invitation_created',
          'user', :actor_id, 'resident', :subject_id)
      `).run({
        ':id': createId(), ':room_id': conversation.room_id, ':conversation_id': conversationId,
        ':invitation_id': invitationId, ':actor_id': inviterUserId, ':subject_id': inviteeResidentId,
      });
      this.db.exec('COMMIT');
      return {
        invited: true, invitation_id: invitationId, conversation_id: conversationId,
        room_id: conversation.room_id, resident_id: inviteeResidentId, status: 'pending',
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  inviteUserToResidentRoomConversation(conversationId, inviterResidentId, inviteeUserId) {
    if (typeof conversationId !== 'string' || !conversationId.trim() ||
        typeof inviterResidentId !== 'string' || !inviterResidentId.trim() ||
        typeof inviteeUserId !== 'string' || !inviteeUserId.trim()) {
      throw new TypeError('A resident conversation owner and human room member are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const conversation = this.db.prepare(`
        SELECT id, room_id, kind, archived_at
        FROM conversations WHERE id = :conversation_id
      `).get({ ':conversation_id': conversationId });
      if (!conversation || conversation.kind !== 'chat' || !conversation.room_id) {
        throw Object.assign(new Error('Only room chat conversations can invite human participants'), { code: 'CONVERSATION_NOT_FOUND' });
      }
      if (conversation.archived_at) {
        throw Object.assign(new Error('Archived conversations cannot accept new invitations'), { code: 'CONVERSATION_ARCHIVED' });
      }

      const inviter = this.getResident(inviterResidentId);
      if (!inviter || (inviter.status && inviter.status !== 'active') ||
          this.isResidentCapabilityEnabled(inviterResidentId, 'house_room_conversations') !== true ||
          !this.isRoomAccessibleToActor(conversation.room_id, 'resident', inviterResidentId)) {
        throw Object.assign(new Error('The inviting resident is not active, no longer belongs to the room, or lacks the room-conversations capability'), { code: 'INVITER_NOT_AUTHORIZED' });
      }
      const invitee = this.getHouseUser(inviteeUserId);
      if (!invitee || invitee.status !== 'active') {
        throw Object.assign(new Error('The invited human House member is not active'), { code: 'INVITEE_NOT_FOUND' });
      }
      if (!this.isRoomAccessibleToActor(conversation.room_id, 'user', inviteeUserId)) {
        throw Object.assign(new Error('The human invitee must already be admitted to the containing room'), { code: 'ROOM_MEMBERSHIP_REQUIRED' });
      }

      const acceptedOwner = this.db.prepare(`
        SELECT 1 FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND participant_id = :resident_id
          AND status = 'accepted' AND role = 'owner'
      `).get({ ':conversation_id': conversationId, ':resident_id': inviterResidentId });
      const origin = this.db.prepare(`
        SELECT 1 FROM house_room_conversation_origins
        WHERE conversation_id = :conversation_id AND creator_resident_id = :resident_id
      `).get({ ':conversation_id': conversationId, ':resident_id': inviterResidentId });
      if (!acceptedOwner || !origin) {
        throw Object.assign(new Error('Only the resident who created this discussion may invite human room members'), { code: 'CONVERSATION_MANAGE_REQUIRED' });
      }

      const existing = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :user_id
      `).get({ ':conversation_id': conversationId, ':user_id': inviteeUserId });
      if (existing?.status === 'accepted') {
        this.db.exec('COMMIT');
        return { invited: false, reason: 'already_member', conversation_id: conversationId, user_id: inviteeUserId };
      }
      if (existing?.status === 'pending') {
        this.db.exec('COMMIT');
        return {
          invited: false, reason: 'invitation_pending',
          invitation_id: existing.invitation_id || null,
          conversation_id: conversationId, user_id: inviteeUserId,
        };
      }

      const invitationId = createId();
      this.db.prepare(`
        INSERT INTO house_conversation_participants
          (conversation_id, participant_kind, participant_id, role, status,
            joined_at, invited_by_user_id, invited_by_resident_id, invitation_id,
            joined_after_sequence)
        VALUES (:conversation_id, 'user', :user_id, 'member', 'pending',
          CURRENT_TIMESTAMP, NULL, :inviter_id, :invitation_id, NULL)
        ON CONFLICT(conversation_id, participant_kind, participant_id)
        DO UPDATE SET role = 'member', status = 'pending', joined_at = CURRENT_TIMESTAMP,
          invited_by_user_id = NULL, invited_by_resident_id = excluded.invited_by_resident_id,
          invitation_id = excluded.invitation_id, joined_after_sequence = NULL
        WHERE house_conversation_participants.status = 'declined'
      `).run({
        ':conversation_id': conversationId, ':user_id': inviteeUserId,
        ':inviter_id': inviterResidentId, ':invitation_id': invitationId,
      });
      const persisted = this.db.prepare(`
        SELECT status, invitation_id FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'user' AND participant_id = :user_id
      `).get({ ':conversation_id': conversationId, ':user_id': inviteeUserId });
      if (persisted?.status !== 'pending' || persisted.invitation_id !== invitationId) {
        throw new Error('Human room-conversation invitation could not be persisted');
      }

      this.db.exec('COMMIT');
      return {
        invited: true, invitation_id: invitationId, conversation_id: conversationId,
        room_id: conversation.room_id, user_id: inviteeUserId,
        invited_by_kind: 'resident', invited_by_name: inviter.name, status: 'pending',
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getPendingRoomConversationInvitation(invitationId, residentId) {
    if (typeof invitationId !== 'string' || !invitationId ||
        typeof residentId !== 'string' || !residentId) return null;
    const row = this.db.prepare(`
      SELECT p.invitation_id, p.conversation_id, p.participant_id AS resident_id,
        c.room_id, c.title, room.name AS room_name,
        p.invited_by_user_id, p.invited_by_resident_id,
        CASE WHEN p.invited_by_resident_id IS NOT NULL THEN 'resident'
          WHEN p.invited_by_user_id IS NOT NULL THEN 'user' ELSE 'house' END AS invited_by_kind,
        COALESCE(inviter.display_name, resident_inviter.name, 'House user') AS invited_by_name,
        datetime(p.joined_at) AS invited_at
      FROM house_conversation_participants p
      JOIN conversations c ON c.id = p.conversation_id
      JOIN rooms room ON room.id = c.room_id
      LEFT JOIN house_users inviter ON inviter.id = p.invited_by_user_id
      LEFT JOIN residents resident_inviter ON resident_inviter.id = p.invited_by_resident_id
      WHERE p.invitation_id = :invitation_id
        AND p.participant_kind = 'resident' AND p.participant_id = :resident_id
        AND p.status = 'pending' AND c.kind = 'chat' AND c.archived_at IS NULL
    `).get({ ':invitation_id': invitationId, ':resident_id': residentId });
    if (!row || !this.isRoomAccessibleToActor(row.room_id, 'resident', residentId)) return null;
    return row;
  }

  listPendingRoomConversationInvitations(residentId, { limit = 50, offset = 0 } = {}) {
    if (typeof residentId !== 'string' || !residentId ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return [];
    const resident = this.getResident(residentId);
    if (!resident || (resident.status && resident.status !== 'active')) return [];
    const rows = this.db.prepare(`
      SELECT p.invitation_id, p.conversation_id, p.participant_id AS resident_id,
        c.room_id, c.title, room.name AS room_name,
        p.invited_by_user_id, p.invited_by_resident_id,
        CASE WHEN p.invited_by_resident_id IS NOT NULL THEN 'resident'
          WHEN p.invited_by_user_id IS NOT NULL THEN 'user' ELSE 'house' END AS invited_by_kind,
        COALESCE(inviter.display_name, resident_inviter.name, 'House user') AS invited_by_name,
        datetime(p.joined_at) AS invited_at
      FROM house_conversation_participants p
      JOIN conversations c ON c.id = p.conversation_id
      JOIN rooms room ON room.id = c.room_id
      LEFT JOIN house_users inviter ON inviter.id = p.invited_by_user_id
      LEFT JOIN residents resident_inviter ON resident_inviter.id = p.invited_by_resident_id
      WHERE p.participant_kind = 'resident' AND p.participant_id = :resident_id
        AND p.status = 'pending' AND p.invitation_id IS NOT NULL
        AND c.kind = 'chat' AND c.archived_at IS NULL
        AND (
          EXISTS (SELECT 1 FROM house_canonical_rooms canonical
            WHERE canonical.room_id = c.room_id AND canonical.purpose = 'common')
          OR EXISTS (SELECT 1 FROM rooms owned
            WHERE owned.id = c.room_id AND owned.owner_kind = 'resident' AND owned.owner_id = :resident_id)
          OR EXISTS (SELECT 1 FROM house_room_members member
            WHERE member.room_id = c.room_id AND member.member_kind = 'resident'
              AND member.member_id = :resident_id)
        )
      ORDER BY datetime(p.joined_at) DESC, p.invitation_id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':resident_id': residentId, ':limit': limit, ':offset': offset });
    return rows;
  }

  respondToRoomConversationInvitation(invitationId, residentId, decision) {
    if (!['accept', 'decline'].includes(decision)) {
      throw new TypeError('Invitation decision must be accept or decline');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invitation = this.db.prepare(`
        SELECT p.invitation_id, p.conversation_id, p.status, c.room_id, c.kind, c.archived_at
        FROM house_conversation_participants p
        JOIN conversations c ON c.id = p.conversation_id
        WHERE p.invitation_id = :invitation_id
          AND p.participant_kind = 'resident' AND p.participant_id = :resident_id
      `).get({ ':invitation_id': invitationId, ':resident_id': residentId });
      const resident = this.getResident(residentId);
      if (!invitation || invitation.status !== 'pending' || invitation.kind !== 'chat' ||
          !invitation.room_id || invitation.archived_at ||
          !resident || (resident.status && resident.status !== 'active') ||
          !this.isRoomAccessibleToActor(invitation.room_id, 'resident', residentId)) {
        this.db.exec('COMMIT');
        return null;
      }

      const nextStatus = decision === 'accept' ? 'accepted' : 'declined';
      const result = this.db.prepare(`
        UPDATE house_conversation_participants
        SET status = :status,
          joined_at = CASE WHEN :status = 'accepted' THEN CURRENT_TIMESTAMP ELSE joined_at END,
          joined_after_sequence = CASE WHEN :status = 'accepted' THEN COALESCE((
            SELECT MAX(sequence.sequence)
            FROM conversation_messages message
            JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
            WHERE message.conversation_id = (
              SELECT participant.conversation_id
              FROM house_conversation_participants participant
              WHERE participant.invitation_id = :invitation_id
                AND participant.participant_kind = 'resident'
                AND participant.participant_id = :resident_id
            )
          ), 0) ELSE joined_after_sequence END
        WHERE invitation_id = :invitation_id
          AND participant_kind = 'resident' AND participant_id = :resident_id
          AND status = 'pending'
      `).run({
        ':status': nextStatus, ':invitation_id': invitationId, ':resident_id': residentId,
      });
      if (Number(result.changes) !== 1) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db.prepare(`
        INSERT INTO house_room_conversation_participant_events
          (id, room_id, conversation_id, invitation_id, event_type,
            actor_kind, actor_id, subject_kind, subject_id)
        VALUES (:id, :room_id, :conversation_id, :invitation_id, :event_type,
          'resident', :actor_id, 'resident', :subject_id)
      `).run({
        ':id': createId(), ':room_id': invitation.room_id,
        ':conversation_id': invitation.conversation_id, ':invitation_id': invitationId,
        ':event_type': decision === 'accept' ? 'invitation_accepted' : 'invitation_declined',
        ':actor_id': residentId, ':subject_id': residentId,
      });
      if (decision === 'accept') {
        const followHistory = this.db.prepare(`
          SELECT 1 FROM house_room_conversation_follows
          WHERE resident_id = :resident_id AND conversation_id = :conversation_id
          LIMIT 1
        `).get({ ':resident_id': residentId, ':conversation_id': invitation.conversation_id });
        if (!followHistory) {
          const joinBoundary = this.db.prepare(`
            SELECT joined_after_sequence
            FROM house_conversation_participants
            WHERE invitation_id = :invitation_id
              AND participant_kind = 'resident' AND participant_id = :resident_id
          `).get({ ':invitation_id': invitationId, ':resident_id': residentId });
          this.db.prepare(`
            INSERT INTO house_room_conversation_follows
              (id, resident_id, conversation_id, after_sequence)
            VALUES (:id, :resident_id, :conversation_id, :after_sequence)
          `).run({
            ':id': createId(),
            ':resident_id': residentId,
            ':conversation_id': invitation.conversation_id,
            ':after_sequence': Math.max(0, Number(joinBoundary?.joined_after_sequence) || 0),
          });
        }
      }
      this.db.exec('COMMIT');
      return {
        invitation_id: invitationId, conversation_id: invitation.conversation_id,
        room_id: invitation.room_id, resident_id: residentId, status: nextStatus,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  removeConversationParticipant(conversationId, participantKind, participantId) {
    if (!['user', 'resident'].includes(participantKind)) return false;
    const conversation = this.getConversation(conversationId);
    if (!conversation || conversation.kind === 'social_direct') return false;
    const result = this.db.prepare(`
      DELETE FROM house_conversation_participants
      WHERE conversation_id = :conversation_id
        AND participant_kind = :kind AND participant_id = :participant_id AND role != 'owner'
    `).run({
      ':conversation_id': conversationId, ':kind': participantKind, ':participant_id': participantId,
    });
    return Number(result.changes) === 1;
  }

  isConversationParticipant(conversationId, participantKind, participantId) {
    if (!['user', 'resident'].includes(participantKind)) return false;
    const conversation = this.getConversation(conversationId);
    if (!conversation) return false;
    if (conversation.room_id && !['social_direct', 'autonomy'].includes(conversation.kind) &&
        !this.isRoomAccessibleToActor(conversation.room_id, participantKind, participantId)) {
      return false;
    }
    if (conversation.kind === 'autonomy') {
      return participantKind === 'resident' && conversation.resident_id === participantId;
    }
    if (conversation.kind === 'social_direct') {
      return Boolean(this.db.prepare(`
        SELECT 1 FROM house_social_direct_pairs d
        JOIN house_conversation_participants p
          ON p.conversation_id = d.conversation_id
         AND p.participant_kind = :kind AND p.participant_id = :participant_id
         AND p.status = 'accepted'
        WHERE d.conversation_id = :conversation_id
          AND ((d.pair_first_kind = :kind AND d.pair_first_id = :participant_id)
            OR (d.pair_second_kind = :kind AND d.pair_second_id = :participant_id))
      `).get({
        ':conversation_id': conversationId, ':kind': participantKind, ':participant_id': participantId,
      }));
    }
    const explicit = this.db.prepare(`
      SELECT 1 FROM house_conversation_participants
      WHERE conversation_id = :conversation_id
        AND participant_kind = :kind AND participant_id = :participant_id
        AND status = 'accepted'
    `).get({
      ':conversation_id': conversationId, ':kind': participantKind, ':participant_id': participantId,
    });
    // A current appointment is institutional participation in conversations
    // held by that role's office. A pre-existing pending/declined participant
    // record is respected and is never overridden by role assignment.
    const roleOfficeAssignment = participantKind === 'resident' && conversation.room_id &&
      this.db.prepare(`
        SELECT 1
        FROM house_role_assignments assignment
        JOIN house_role_offices office ON office.role_id = assignment.role_id
        WHERE assignment.resident_id = :resident_id
          AND assignment.ended_at IS NULL
          AND office.room_id = :room_id
          AND NOT EXISTS (
            SELECT 1 FROM house_conversation_participants prior
            WHERE prior.conversation_id = :conversation_id
              AND prior.participant_kind = 'resident'
              AND prior.participant_id = :resident_id
          )
      `).get({
        ':conversation_id': conversationId,
        ':room_id': conversation.room_id,
        ':resident_id': participantId,
      });
    return Boolean(explicit) || Boolean(roleOfficeAssignment) ||
      (participantKind === 'resident' && conversation.resident_id === participantId);
  }

  isResidentAuthorizedForConversation(residentId, conversationId) {
    return this.isConversationParticipant(conversationId, 'resident', residentId);
  }

  getConversationParticipants(conversationId) {
    return this.db.prepare(`
      SELECT p.participant_kind, p.participant_id, p.role, p.status,
        datetime(p.joined_at) AS joined_at,
        CASE WHEN p.last_read_at IS NULL THEN NULL ELSE datetime(p.last_read_at) END AS last_read_at,
        CASE
          WHEN p.participant_kind = 'user' THEN (SELECT display_name FROM house_users WHERE id = p.participant_id)
          ELSE (SELECT name FROM residents WHERE id = p.participant_id)
        END AS display_name
      FROM house_conversation_participants p
      WHERE p.conversation_id = :conversation_id
      UNION ALL
      SELECT 'resident' AS participant_kind, assignment.resident_id AS participant_id,
        'member' AS role, 'accepted' AS status,
        datetime(assignment.assigned_at) AS joined_at, NULL AS last_read_at,
        resident.name AS display_name
      FROM house_role_assignments assignment
      JOIN house_role_offices office ON office.role_id = assignment.role_id
      JOIN conversations conversation ON conversation.room_id = office.room_id
      JOIN residents resident ON resident.id = assignment.resident_id
      WHERE conversation.id = :conversation_id AND assignment.ended_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM house_conversation_participants existing
          WHERE existing.conversation_id = :conversation_id
            AND existing.participant_kind = 'resident'
            AND existing.participant_id = assignment.resident_id
        )
      ORDER BY joined_at, participant_kind, participant_id
    `).all({ ':conversation_id': conversationId });
  }

  listConversationsForHouseUser(userId, options = {}) {
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 100, 1), 200);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    return this.db.prepare(`
      SELECT c.id, c.resident_id, c.room_id, c.summary,
        datetime(c.created_at) AS created_at,
        datetime(COALESCE(c.updated_at, c.created_at)) AS updated_at,
        (SELECT COUNT(*) FROM conversation_messages m
          WHERE m.conversation_id = c.id
            AND datetime(m.created_at) > COALESCE(datetime(p.last_read_at), datetime(c.created_at))
            AND NOT EXISTS (
              SELECT 1 FROM house_room_members history
              WHERE history.room_id = c.room_id AND history.member_kind = 'user'
                AND history.member_id = :user_id AND history.history_access = 'from_acceptance'
                AND EXISTS (
                  SELECT 1 FROM house_conversation_message_sequences message_sequence
                  WHERE message_sequence.message_id = m.id
                    AND message_sequence.sequence <= COALESCE(history.history_access_after_sequence, 0)
                )
            )
            AND NOT (
              m.role = 'user' AND json_extract(m.metadata, '$.sender.kind') = 'user'
              AND json_extract(m.metadata, '$.sender.id') = :user_id
            )
        ) AS unread_count
      FROM conversations c
      JOIN house_conversation_participants p
        ON p.conversation_id = c.id
       AND p.participant_kind = 'user'
       AND p.participant_id = :user_id
       AND p.status = 'accepted'
      WHERE c.kind = 'chat'
        AND (
          c.room_id IS NULL
          OR EXISTS (SELECT 1 FROM house_room_members member
            WHERE member.room_id = c.room_id AND member.member_kind = 'user' AND member.member_id = :user_id)
          OR EXISTS (SELECT 1 FROM rooms room
            WHERE room.id = c.room_id AND room.owner_kind = 'user' AND room.owner_id = :user_id)
          OR EXISTS (SELECT 1 FROM house_canonical_rooms canonical
            WHERE canonical.room_id = c.room_id AND canonical.purpose = 'common')
        )
        AND (
          c.room_id IS NOT NULL
          OR NOT EXISTS (
            SELECT 1 FROM house_conversation_participants resident
            WHERE resident.conversation_id = c.id AND resident.participant_kind = 'resident'
              AND NOT EXISTS (
                SELECT 1 FROM house_user_resident_access access
                WHERE access.user_id = :user_id AND access.resident_id = resident.participant_id
              )
          )
        )
      ORDER BY COALESCE(c.updated_at, c.created_at) DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':user_id': userId, ':limit': limit, ':offset': offset });
  }

  listConversationsForHouseUserAndResident(userId, residentId, options = {}) {
    const hasResidentGrant = this.isHouseUserGrantedResident(userId, residentId);
    const limit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 100, 1), 200);
    const offset = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
    return this.db.prepare(`
      SELECT c.id, c.resident_id, c.room_id, c.summary,
        datetime(c.created_at) AS created_at,
        datetime(COALESCE(c.updated_at, c.created_at)) AS updated_at,
        (SELECT COUNT(*) FROM conversation_messages m
          WHERE m.conversation_id = c.id
            AND datetime(m.created_at) > COALESCE(datetime(human.last_read_at), datetime(c.created_at))
            AND NOT EXISTS (
              SELECT 1 FROM house_room_members history
              JOIN house_conversation_message_sequences history_sequence
                ON history_sequence.message_id = m.id
              WHERE history.room_id = c.room_id AND history.member_kind = 'user'
                AND history.member_id = :user_id AND history.history_access = 'from_acceptance'
                AND history_sequence.sequence <= COALESCE(history.history_access_after_sequence, 0)
            )
            AND NOT (
              m.role = 'user' AND json_extract(m.metadata, '$.sender.kind') = 'user'
              AND json_extract(m.metadata, '$.sender.id') = :user_id
            )
        ) AS unread_count
      FROM conversations c
      JOIN house_conversation_participants human
        ON human.conversation_id = c.id
       AND human.participant_kind = 'user'
       AND human.participant_id = :user_id
       AND human.status = 'accepted'
      JOIN house_conversation_participants resident
        ON resident.conversation_id = c.id
       AND resident.participant_kind = 'resident'
       AND resident.participant_id = :resident_id
       AND resident.status = 'accepted'
      WHERE c.kind = 'chat'
        AND (
          (c.room_id IS NULL AND :has_resident_grant = 1)
          OR (c.room_id IS NOT NULL AND (
            EXISTS (SELECT 1 FROM house_room_members room_member
              WHERE room_member.room_id = c.room_id
                AND room_member.member_kind = 'user' AND room_member.member_id = :user_id)
            OR EXISTS (SELECT 1 FROM rooms owned_room
              WHERE owned_room.id = c.room_id
                AND owned_room.owner_kind = 'user' AND owned_room.owner_id = :user_id)
            OR EXISTS (SELECT 1 FROM house_canonical_rooms canonical
              WHERE canonical.room_id = c.room_id AND canonical.purpose = 'common')
          ))
        )
        AND (
          c.room_id IS NOT NULL
          OR NOT EXISTS (
            SELECT 1 FROM house_conversation_participants member
            WHERE member.conversation_id = c.id AND member.participant_kind = 'resident'
              AND NOT EXISTS (
                SELECT 1 FROM house_user_resident_access access
                WHERE access.user_id = :user_id AND access.resident_id = member.participant_id
              )
          )
        )
      ORDER BY COALESCE(c.updated_at, c.created_at) DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':user_id': userId, ':resident_id': residentId, ':limit': limit, ':offset': offset,
      ':has_resident_grant': hasResidentGrant ? 1 : 0,
    });
  }

  isHouseUserAuthorizedForConversation(userId, conversationId) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) return false;
    if (conversation.room_id && !['social_direct', 'autonomy'].includes(conversation.kind) &&
        !this.isRoomAccessibleToActor(conversation.room_id, 'user', userId)) return false;
    return Boolean(this.db.prepare(`
      SELECT 1
      FROM conversations c
      JOIN house_conversation_participants human
        ON human.conversation_id = c.id
       AND human.participant_kind = 'user'
       AND human.participant_id = :user_id
       AND human.status = 'accepted'
      WHERE c.id = :conversation_id
        AND (
          (c.kind = 'social_direct' AND EXISTS (
            SELECT 1 FROM house_social_direct_pairs d
            WHERE d.conversation_id = c.id
              AND ((d.pair_first_kind = 'user' AND d.pair_first_id = :user_id)
                OR (d.pair_second_kind = 'user' AND d.pair_second_id = :user_id))
          ))
          OR (c.kind = 'chat' AND (
            c.room_id IS NOT NULL
            OR NOT EXISTS (
              SELECT 1 FROM house_conversation_participants resident
              WHERE resident.conversation_id = c.id
                AND resident.participant_kind = 'resident'
                AND NOT EXISTS (
                  SELECT 1 FROM house_user_resident_access access
                  WHERE access.user_id = :user_id AND access.resident_id = resident.participant_id
                )
            )
          ))
        )
    `).get({ ':user_id': userId, ':conversation_id': conversationId }));
  }

  markConversationRead(conversationId, participantKind, participantId) {
    if (!this.isConversationParticipant(conversationId, participantKind, participantId)) return false;
    const result = this.db.prepare(`
      UPDATE house_conversation_participants SET last_read_at = CURRENT_TIMESTAMP
      WHERE conversation_id = :conversation_id
        AND participant_kind = :kind AND participant_id = :participant_id
    `).run({
      ':conversation_id': conversationId, ':kind': participantKind, ':participant_id': participantId,
    });
    return Number(result.changes) === 1;
  }

  // ==================== Conversation Operations ====================

  /**
   * Create a new conversation
   * @param {Object} conversation - Conversation data
   * @param {string} conversation.resident_id - Resident ID
   * @param {string} conversation.room_id - Room ID (optional)
   * @param {string} conversation.summary - Conversation summary (optional)
   * @returns {Object} Created conversation
   */
  createConversation(conversation) {
    const {
      id, resident_id, room_id, summary, kind = 'chat', created_by_user_id = null,
      participant_user_ids = [], participant_resident_ids = [],
    } = conversation;
    if (!['chat', 'autonomy'].includes(kind)) throw new TypeError('Conversation kind must be chat or autonomy');
    if (!resident_id || !this.getResident(resident_id)) throw new Error('A valid primary resident is required');
    if (created_by_user_id && !this.getHouseUser(created_by_user_id)) throw new Error('Conversation creator user was not found');
    const conversationId = id || createId();
    const userIds = [...new Set([...(created_by_user_id ? [created_by_user_id] : []), ...participant_user_ids])];
    const residentIds = [...new Set([resident_id, ...participant_resident_ids])];
    if (kind === 'autonomy' &&
        (created_by_user_id || participant_user_ids.length || participant_resident_ids.length || room_id)) {
      throw new Error('Internal autonomy conversations cannot have human, group, or room participants');
    }
    if (room_id) {
      if (!this.getRoom(room_id)) throw new Error('Conversation room was not found');
      if (userIds.some(userId => !this.isRoomAccessibleToActor(room_id, 'user', userId))) {
        throw new Error('Every human conversation participant must already have room access');
      }
      if (residentIds.some(memberId => !this.isRoomAccessibleToActor(room_id, 'resident', memberId))) {
        throw new Error('Every resident conversation participant must already have room access');
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const isPrimary = Boolean(room_id && kind === 'chat' && !this.db.prepare(
        `SELECT 1 FROM conversations
         WHERE room_id = :room_id AND kind = 'chat' AND is_primary = 1 AND archived_at IS NULL`
      ).get({ ':room_id': room_id }));
      this.db.prepare(
        `INSERT INTO conversations
          (id, resident_id, room_id, summary, kind, created_by_user_id, title, is_primary, created_at, updated_at)
         VALUES (:id, :resident_id, :room_id, :summary, :kind, :created_by_user_id, :title, :is_primary, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      ).run({
        ':id': conversationId, ':resident_id': resident_id, ':room_id': room_id || null,
        ':summary': summary || null, ':kind': kind, ':created_by_user_id': created_by_user_id,
        ':title': typeof conversation.title === 'string' && conversation.title.trim() ? conversation.title.trim() : null,
        ':is_primary': isPrimary ? 1 : 0,
      });
      if (kind === 'chat') {
        const addParticipant = this.db.prepare(`
          INSERT INTO house_conversation_participants
            (conversation_id, participant_kind, participant_id, role, status, invited_by_user_id)
          VALUES (:conversation_id, :kind, :participant_id, :role, :status, :invited_by)
        `);
        for (const userId of userIds) {
          const user = this.getHouseUser(userId);
          if (!user || user.status !== 'active') throw new Error('Conversation user participant was not found or is disabled');
          addParticipant.run({
            ':conversation_id': conversationId, ':kind': 'user', ':participant_id': userId,
            ':role': userId === created_by_user_id ? 'owner' : 'member',
            ':status': userId === created_by_user_id ? 'accepted' : 'pending',
            ':invited_by': userId === created_by_user_id ? null : created_by_user_id,
          });
        }
        for (const memberResidentId of residentIds) {
          if (!this.getResident(memberResidentId)) throw new Error('Conversation resident participant was not found');
          addParticipant.run({
            ':conversation_id': conversationId, ':kind': 'resident', ':participant_id': memberResidentId,
            ':role': 'member', ':status': 'accepted', ':invited_by': created_by_user_id,
          });
        }

        // Every resident explicitly included in this room conversation is
        // an accepted participant, not merely an invitee. Keep each of their
        // attention agendas connected to the thread. Residents invited later
        // still accept and follow separately.
        if (room_id) {
          const insertFollow = this.db.prepare(`
            INSERT INTO house_room_conversation_follows
              (id, resident_id, conversation_id, after_sequence)
            VALUES (:id, :resident_id, :conversation_id, 0)
          `);
          for (const memberResidentId of residentIds) {
            insertFollow.run({
              ':id': createId(),
              ':resident_id': memberResidentId,
              ':conversation_id': conversationId,
            });
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getConversation(conversationId);
  }

  /**
   * Retrieve a conversation by ID
   * @param {string} id - Conversation ID
   * @returns {Object|null} Conversation or null if not found
   */
  getConversation(id) {
    const row = this.db.prepare(
      `SELECT id, resident_id, room_id, summary, title, kind, is_primary,
         datetime(archived_at) as archived_at, datetime(created_at) as created_at
       FROM conversations WHERE id = :id`
    ).get({ ':id': id });

    if (!row) return null;
    // Preserve the historical chat object shape for existing callers.
    if (row.kind === 'chat') {
      const { kind, ...conversation } = row;
      return {
        ...conversation,
        is_primary: Number(conversation.is_primary) === 1,
        is_archived: Boolean(conversation.archived_at),
      };
    }
    return row;
  }

  /**
   * List conversations for a resident
   * @param {string} resident_id - Resident ID
   * @returns {Object[]} Conversations
   */
  listConversations(resident_id, options = {}) {
    const includeAutonomy = options?.includeAutonomy === true;
    const params = {
      ':resident_id': resident_id,
      ':include_autonomy': includeAutonomy ? 1 : 0,
    };
    let cursorClause = '';
    const hasCursor = typeof options?.after_occurred_at === 'string' &&
      Number.isFinite(Date.parse(options.after_occurred_at));
    if (hasCursor) {
      params[':after_occurred_at'] = options.after_occurred_at;
      const messageCursor = typeof options.after_event_id === 'string' &&
        options.after_event_id.startsWith('message:');
      const hasMessageSequence = messageCursor &&
        Number.isSafeInteger(options.after_message_sequence) && options.after_message_sequence >= 0;
      if (messageCursor) {
        const laterMessageClause = hasMessageSequence
          ? (params[':after_message_sequence'] = options.after_message_sequence,
            "EXISTS (SELECT 1 FROM conversation_messages message " +
            "JOIN house_conversation_message_sequences message_sequence ON message_sequence.message_id = message.id " +
            "WHERE message.conversation_id = conversations.id AND (" +
            "datetime(message.created_at) > datetime(:after_occurred_at) OR " +
            "(datetime(message.created_at) = datetime(:after_occurred_at) " +
            "AND message_sequence.sequence > :after_message_sequence)))")
          : "EXISTS (SELECT 1 FROM conversation_messages message " +
            "WHERE message.conversation_id = conversations.id " +
            "AND datetime(message.created_at) > datetime(:after_occurred_at))";
        // Conversation summaries sort after same-second messages. Also retain
        // older conversations that contain messages beyond this message cursor.
        cursorClause = " AND (datetime(created_at) > datetime(:after_occurred_at) OR " +
          "datetime(created_at) = datetime(:after_occurred_at) OR " + laterMessageClause + ")";
      } else if (typeof options.after_event_id === 'string' && options.after_event_id) {
        params[':after_event_id'] = options.after_event_id;
        const laterMessageClause =
          "EXISTS (SELECT 1 FROM conversation_messages message " +
          "WHERE message.conversation_id = conversations.id " +
          "AND datetime(message.created_at) > datetime(:after_occurred_at))";
        cursorClause = " AND ((datetime(created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(created_at) = datetime(:after_occurred_at) AND ('conversation:' || id) > :after_event_id)) " +
          "OR " + laterMessageClause + ")";
      } else {
        const laterMessageClause =
          "EXISTS (SELECT 1 FROM conversation_messages message " +
          "WHERE message.conversation_id = conversations.id " +
          "AND datetime(message.created_at) > datetime(:after_occurred_at))";
        cursorClause = " AND (datetime(created_at) > datetime(:after_occurred_at) OR " +
          laterMessageClause + ")";
      }
    }
    let pagination = '';
    if (options?.limit !== undefined) {
      params[':limit'] = Math.min(Math.max(Number.parseInt(options.limit, 10) || 100, 1), 1000);
      params[':offset'] = Math.max(Number.parseInt(options.offset, 10) || 0, 0);
      pagination = ' LIMIT :limit OFFSET :offset';
    }
    const order = hasCursor ? " ORDER BY created_at ASC, ('conversation:' || id) ASC" : ' ORDER BY created_at DESC';
    const rows = this.db.prepare(
      `SELECT id, resident_id, room_id, summary, kind, datetime(created_at) as created_at
       FROM conversations
       WHERE (
           resident_id = :resident_id
           OR EXISTS (
             SELECT 1 FROM house_role_assignments assignment
             JOIN house_role_offices office ON office.role_id = assignment.role_id
             WHERE assignment.resident_id = :resident_id
               AND assignment.ended_at IS NULL
               AND office.room_id = conversations.room_id
           )
         )
         AND (:include_autonomy = 1 OR kind = 'chat')
         AND (
           room_id IS NULL
           OR EXISTS (SELECT 1 FROM house_room_members member
             WHERE member.room_id = conversations.room_id
               AND member.member_kind = 'resident' AND member.member_id = :resident_id)
           OR EXISTS (SELECT 1 FROM rooms room
             WHERE room.id = conversations.room_id
               AND room.owner_kind = 'resident' AND room.owner_id = :resident_id)
           OR EXISTS (SELECT 1 FROM house_canonical_rooms canonical
             WHERE canonical.room_id = conversations.room_id AND canonical.purpose = 'common')
         )` + cursorClause + order + pagination
    ).all(params);
    // Keep normal chat records backward-compatible while allowing internal
    // autonomy conversations to be identified by House-owned callers.
    return rows.map(row => {
      if (row.kind === 'chat') {
        const { kind, ...conversation } = row;
        return conversation;
      }
      return row;
    });
  }

  // ==================== Typed Room Member Operations ====================

  addRoomMemberForActor(roomId, memberKind, memberId, role = 'member', historyAccess = 'all_history') {
    if (!['user', 'resident'].includes(memberKind)) throw new TypeError('Room member kind must be user or resident');
    if (!['member', 'admin'].includes(role)) throw new TypeError('Room member role must be member or admin');
    if (!['from_acceptance', 'all_history'].includes(historyAccess)) throw new TypeError('Invalid room history access');
    if (!this.getRoom(roomId)) throw new Error('Room not found');
    if (memberKind === 'user') {
      const user = this.getHouseUser(memberId);
      if (!user || user.status !== 'active') throw new Error('Room member user was not found or is disabled');
    } else if (!this.getResident(memberId)) throw new Error('Room member resident was not found');
    this.db.prepare(`INSERT INTO house_room_members
      (room_id, member_kind, member_id, role, history_access, history_access_after_sequence, joined_at)
      VALUES (:room_id, :member_kind, :member_id, :role, :history_access,
        CASE WHEN :history_access = 'from_acceptance' THEN (
          SELECT COALESCE(MAX(sequence.sequence), 0)
          FROM conversations conversation
          JOIN conversation_messages message ON message.conversation_id = conversation.id
          JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
          WHERE conversation.room_id = :room_id
        ) ELSE NULL END,
        CURRENT_TIMESTAMP)
      ON CONFLICT(room_id, member_kind, member_id) DO UPDATE SET
        role = excluded.role, history_access = excluded.history_access,
        history_access_after_sequence = excluded.history_access_after_sequence`)
      .run({
        ':room_id': roomId, ':member_kind': memberKind, ':member_id': memberId,
        ':role': role, ':history_access': historyAccess,
      });
    return this.getRoomMemberForActor(roomId, memberKind, memberId);
  }

  /**
   * House Admin can explicitly enroll its linked human participant as a
   * manager of a House-owned invite-only space. This does not transfer room
   * ownership. New memberships begin at the grant point; an existing
   * membership keeps its established history boundary.
   */
  grantLinkedOwnerParticipantRoomManager(roomId, actorId) {
    if (actorId !== 'house-owner') return { outcome: 'not_found' };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const room = this.getRoom(roomId);
      const linkedUser = this.getHouseUser('house-owner');
      if (!room || room.owner_kind !== 'house' || room.owner_id !== 'house-owner' ||
          !['private', 'shared'].includes(room.type) || this.isCanonicalRoom(roomId) ||
          this.isRoleOfficeRoom(roomId) || !linkedUser || linkedUser.status !== 'active') {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }

      const previous = this.getRoomMemberForActor(roomId, 'user', 'house-owner');
      if (previous?.role === 'admin') {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', membership: previous };
      }

      if (previous) {
        this.db.prepare(`UPDATE house_room_members
          SET role = 'admin'
          WHERE room_id = :room_id AND member_kind = 'user' AND member_id = 'house-owner'`)
          .run({ ':room_id': roomId });
      } else {
        this.db.prepare(`INSERT INTO house_room_members
          (room_id, member_kind, member_id, role, history_access, history_access_after_sequence, joined_at)
          VALUES (:room_id, 'user', 'house-owner', 'admin', 'from_acceptance', (
            SELECT COALESCE(MAX(sequence.sequence), 0)
            FROM conversations conversation
            JOIN conversation_messages message ON message.conversation_id = conversation.id
            JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
            WHERE conversation.room_id = :room_id
          ), CURRENT_TIMESTAMP)`)
          .run({ ':room_id': roomId });
      }

      this.#recordRoomMembershipEvent({
        roomId,
        eventType: 'member_role_changed',
        actorKind: 'owner',
        actorId,
        subjectKind: 'user',
        subjectId: 'house-owner',
        details: {
          previous_role: previous?.role || null,
          role: 'admin',
          membership_created: !previous,
          history_access: previous?.history_access || 'from_acceptance',
          reason: 'linked_owner_participant_manager_access_granted',
        },
      });
      const membership = this.getRoomMemberForActor(roomId, 'user', 'house-owner');
      this.db.exec('COMMIT');
      return { outcome: previous ? 'updated' : 'added', membership };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getRoomMemberForActor(roomId, memberKind, memberId) {
    if (!['user', 'resident'].includes(memberKind)) return null;
    return this.db.prepare(`SELECT room_id, member_kind, member_id, role, history_access,
      history_access_after_sequence, datetime(joined_at) as joined_at
      FROM house_room_members
      WHERE room_id = :room_id AND member_kind = :member_kind AND member_id = :member_id`)
      .get({ ':room_id': roomId, ':member_kind': memberKind, ':member_id': memberId }) || null;
  }

  // Compatibility wrappers for the original resident-only storage API.
  addRoomMember(room_id, resident_id, role = 'member') {
    const member = this.addRoomMemberForActor(room_id, 'resident', resident_id, role);
    return member ? { ...member, resident_id } : null;
  }

  getRoomMember(room_id, resident_id) {
    const member = this.getRoomMemberForActor(room_id, 'resident', resident_id);
    return member ? { ...member, resident_id } : null;
  }

  listRoomMembers(room_id) {
    return this.db.prepare(`SELECT room_id, member_kind, member_id, role, history_access, datetime(joined_at) as joined_at
      FROM house_room_members WHERE room_id = :room_id
      ORDER BY joined_at, member_kind, member_id`).all({ ':room_id': room_id }).map(member => ({
        ...member,
        ...(member.member_kind === 'resident' ? { resident_id: member.member_id } : { user_id: member.member_id }),
      }));
  }

  removeRoomMemberForActor(roomId, memberKind, memberId) {
    if (!['user', 'resident'].includes(memberKind)) return false;
    if (memberKind === 'resident' && this.db.prepare('SELECT 1 FROM house_role_assignments assignment JOIN house_role_offices office ON office.role_id = assignment.role_id WHERE office.room_id = :room_id AND assignment.resident_id = :resident_id AND assignment.ended_at IS NULL').get({ ':room_id': roomId, ':resident_id': memberId })) return false;
    const result = this.db.prepare(`DELETE FROM house_room_members
      WHERE room_id = :room_id AND member_kind = :member_kind AND member_id = :member_id`)
      .run({ ':room_id': roomId, ':member_kind': memberKind, ':member_id': memberId });
    return Number(result.changes) === 1;
  }

  removeRoomMember(room_id, resident_id) {
    return this.removeRoomMemberForActor(room_id, 'resident', resident_id);
  }

  canManageRoomForActor(roomId, actorKind, actorId) {
    if (!['user', 'resident'].includes(actorKind) || typeof actorId !== 'string' || !actorId) return false;
    if (actorKind === 'user') {
      const actor = this.getHouseUser(actorId);
      if (!actor || actor.status !== 'active') return false;
    } else {
      const actor = this.getResident(actorId);
      if (!actor || actor.status !== 'active') return false;
    }
    return Boolean(this.isRoomOwner(roomId, actorKind, actorId) ||
      this.db.prepare(`SELECT 1 FROM house_room_members WHERE room_id = :room_id
        AND member_kind = :kind AND member_id = :id AND role = 'admin'`)
        .get({ ':room_id': roomId, ':kind': actorKind, ':id': actorId }));
  }

  #recordRoomMembershipEvent({ roomId, invitationId = null, eventType, actorKind, actorId, subjectKind, subjectId, details = {} }) {
    this.db.prepare(`INSERT INTO house_room_membership_events
      (id, room_id, invitation_id, event_type, actor_kind, actor_id, subject_kind, subject_id, details, created_at)
      VALUES (:id, :room_id, :invitation_id, :event_type, :actor_kind, :actor_id,
        :subject_kind, :subject_id, :details, CURRENT_TIMESTAMP)`)
      .run({
        ':id': createId(), ':room_id': roomId, ':invitation_id': invitationId,
        ':event_type': eventType, ':actor_kind': actorKind, ':actor_id': actorId,
        ':subject_kind': subjectKind, ':subject_id': subjectId, ':details': JSON.stringify(details),
      });
  }

  expireRoomInvitations(roomId = null) {
    const params = {};
    const filter = roomId ? ' AND room_id = :room_id' : '';
    if (roomId) params[':room_id'] = roomId;
    const expired = this.db.prepare(`SELECT id, room_id, invitee_kind, invitee_id
      FROM house_room_invitations WHERE status = 'pending'
        AND datetime(expires_at) <= datetime('now')${filter}`).all(params);
    if (!expired.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const invitation of expired) {
        const changed = this.db.prepare(`UPDATE house_room_invitations SET status = 'expired',
          updated_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP
          WHERE id = :id AND status = 'pending'`).run({ ':id': invitation.id });
        if (Number(changed.changes) === 1) this.#recordRoomMembershipEvent({
          roomId: invitation.room_id, invitationId: invitation.id,
          eventType: 'invitation_expired', actorKind: 'system', actorId: 'house-system',
          subjectKind: invitation.invitee_kind, subjectId: invitation.invitee_id,
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return expired.length;
  }

  createRoomInvitation({
    room_id: roomId, inviter_kind: inviterKind, inviter_id: inviterId,
    invitee_kind: inviteeKind, invitee_id: inviteeId,
    history_access: historyAccess = 'from_acceptance', expires_at: expiresAt = null,
  }) {
    if (!['user', 'resident'].includes(inviterKind) || !['user', 'resident'].includes(inviteeKind)) {
      throw new TypeError('Room invitations require typed user or resident actors');
    }
    if (typeof inviterId !== 'string' || !inviterId.trim() ||
        typeof inviteeId !== 'string' || !inviteeId.trim()) throw new TypeError('Room invitation actor IDs are required');
    if (!['from_acceptance', 'all_history'].includes(historyAccess)) {
      throw new TypeError('Room history access must be from_acceptance or all_history');
    }
    if (inviterKind === inviteeKind && inviterId === inviteeId) throw new TypeError('An actor cannot invite itself to a room');
    if (!this.getRoom(roomId)) throw Object.assign(new Error('Room not found'), { code: 'ROOM_NOT_FOUND' });
    if (!this.canManageRoomForActor(roomId, inviterKind, inviterId)) {
      throw Object.assign(new Error('Room owner or administrator membership is required'), { code: 'ROOM_MANAGE_REQUIRED' });
    }
    if (inviteeKind === 'user') {
      const user = this.getHouseUser(inviteeId);
      if (!user || user.status !== 'active') throw Object.assign(new Error('Active invitee user was not found'), { code: 'INVITEE_NOT_FOUND' });
    } else {
      const resident = this.getResident(inviteeId);
      if (!resident || (resident.status && resident.status !== 'active')) {
        throw Object.assign(new Error('Invited resident was not found or is not active'), { code: 'INVITEE_NOT_FOUND' });
      }
    }
    if (this.isRoomMemberForActor(roomId, inviteeKind, inviteeId)) {
      throw Object.assign(new Error('The invitee is already a room member'), { code: 'ALREADY_MEMBER' });
    }
    this.expireRoomInvitations(roomId);
    const existing = this.db.prepare(`SELECT id FROM house_room_invitations
      WHERE room_id = :room_id AND invitee_kind = :kind AND invitee_id = :id AND status = 'pending'`)
      .get({ ':room_id': roomId, ':kind': inviteeKind, ':id': inviteeId });
    if (existing) throw Object.assign(new Error('A pending invitation already exists for this actor'), { code: 'INVITATION_PENDING' });
    const expires = expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    if (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= Date.now()) throw new TypeError('Room invitation expiry must be a future timestamp');
    const invitationId = createId();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.getRoom(roomId)) throw Object.assign(new Error('Room not found'), { code: 'ROOM_NOT_FOUND' });
      if (!this.canManageRoomForActor(roomId, inviterKind, inviterId)) {
        throw Object.assign(new Error('Room owner or administrator membership is required'), { code: 'ROOM_MANAGE_REQUIRED' });
      }
      if (this.isRoomMemberForActor(roomId, inviteeKind, inviteeId)) {
        throw Object.assign(new Error('The invitee is already a room member'), { code: 'ALREADY_MEMBER' });
      }
      const pendingWithinLock = this.db.prepare(`SELECT id FROM house_room_invitations
        WHERE room_id = :room_id AND invitee_kind = :kind AND invitee_id = :id AND status = 'pending'`)
        .get({ ':room_id': roomId, ':kind': inviteeKind, ':id': inviteeId });
      if (pendingWithinLock) {
        throw Object.assign(new Error('A pending invitation already exists for this actor'), { code: 'INVITATION_PENDING' });
      }
      this.db.prepare(`INSERT INTO house_room_invitations
        (id, room_id, inviter_kind, inviter_id, invitee_kind, invitee_id,
          history_access, expires_at, status, created_at, updated_at)
        VALUES (:id, :room_id, :inviter_kind, :inviter_id, :invitee_kind, :invitee_id,
          :history_access, :expires_at, 'pending', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
        .run({
          ':id': invitationId, ':room_id': roomId, ':inviter_kind': inviterKind, ':inviter_id': inviterId,
          ':invitee_kind': inviteeKind, ':invitee_id': inviteeId,
          ':history_access': historyAccess, ':expires_at': expires,
        });
      this.#recordRoomMembershipEvent({
        roomId, invitationId, eventType: 'invitation_created',
        actorKind: inviterKind, actorId: inviterId,
        subjectKind: inviteeKind, subjectId: inviteeId,
        details: { history_access: historyAccess, expires_at: expires },
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' || error?.errcode === 2067 ||
          /UNIQUE constraint failed/i.test(error?.message || '')) {
        throw Object.assign(new Error('A pending invitation already exists for this actor'), { code: 'INVITATION_PENDING' });
      }
      throw error;
    }
    return this.getRoomInvitation(invitationId);
  }

  getRoomInvitation(invitationId) {
    return this.db.prepare(`SELECT id, room_id, inviter_kind, inviter_id, invitee_kind, invitee_id,
      status, history_access, datetime(expires_at) AS expires_at,
      datetime(created_at) AS created_at, datetime(updated_at) AS updated_at,
      datetime(responded_at) AS responded_at
      FROM house_room_invitations WHERE id = :id`).get({ ':id': invitationId }) || null;
  }

  listRoomInvitationsForActor(actorKind, actorId) {
    if (!['user', 'resident'].includes(actorKind) || typeof actorId !== 'string' || !actorId) return [];
    this.expireRoomInvitations();
    return this.db.prepare(`SELECT invitation.id, invitation.room_id, room.name AS room_name,
      room.type AS room_type, invitation.inviter_kind, invitation.inviter_id,
      CASE invitation.inviter_kind WHEN 'user' THEN inviter_user.display_name
        WHEN 'resident' THEN inviter_resident.name END AS inviter_display_name,
      invitation.invitee_kind, invitation.invitee_id, invitation.status,
      invitation.history_access, datetime(invitation.expires_at) AS expires_at,
      datetime(invitation.created_at) AS created_at
      FROM house_room_invitations invitation
      JOIN rooms room ON room.id = invitation.room_id
      LEFT JOIN house_users inviter_user
        ON invitation.inviter_kind = 'user' AND inviter_user.id = invitation.inviter_id
      LEFT JOIN residents inviter_resident
        ON invitation.inviter_kind = 'resident' AND inviter_resident.id = invitation.inviter_id
      WHERE invitation.invitee_kind = :kind AND invitation.invitee_id = :id
        AND invitation.status = 'pending'
      ORDER BY invitation.created_at DESC, invitation.id DESC`)
      .all({ ':kind': actorKind, ':id': actorId });
  }

  listRoomInvitationsForRoom(roomId, actorKind, actorId, { status = 'pending', limit = 50, offset = 0 } = {}) {
    const statuses = new Set(['pending', 'accepted', 'declined', 'withdrawn', 'expired', 'cancelled', 'all']);
    if (!this.canManageRoomForActor(roomId, actorKind, actorId) ||
        !statuses.has(status) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return null;
    this.expireRoomInvitations(roomId);
    const statusClause = status === 'all' ? '' : ' AND invitation.status = :status';
    const params = { ':room_id': roomId, ':limit': limit, ':offset': offset };
    if (status !== 'all') params[':status'] = status;
    return this.db.prepare(`
      SELECT invitation.id, invitation.room_id, invitation.inviter_kind, invitation.inviter_id,
        CASE invitation.inviter_kind WHEN 'user' THEN inviter_user.display_name
          WHEN 'resident' THEN inviter_resident.name END AS inviter_display_name,
        invitation.invitee_kind, invitation.invitee_id,
        CASE invitation.invitee_kind WHEN 'user' THEN invitee_user.display_name
          WHEN 'resident' THEN invitee_resident.name END AS invitee_display_name,
        invitation.status, invitation.history_access,
        datetime(invitation.expires_at) AS expires_at,
        datetime(invitation.created_at) AS created_at,
        datetime(invitation.responded_at) AS responded_at
      FROM house_room_invitations invitation
      LEFT JOIN house_users inviter_user
        ON invitation.inviter_kind = 'user' AND inviter_user.id = invitation.inviter_id
      LEFT JOIN residents inviter_resident
        ON invitation.inviter_kind = 'resident' AND inviter_resident.id = invitation.inviter_id
      LEFT JOIN house_users invitee_user
        ON invitation.invitee_kind = 'user' AND invitee_user.id = invitation.invitee_id
      LEFT JOIN residents invitee_resident
        ON invitation.invitee_kind = 'resident' AND invitee_resident.id = invitation.invitee_id
      WHERE invitation.room_id = :room_id${statusClause}
      ORDER BY invitation.created_at DESC, invitation.id DESC
      LIMIT :limit OFFSET :offset
    `).all(params);
  }

  respondToRoomInvitation(invitationId, actorKind, actorId, decision) {
    if (!['user', 'resident'].includes(actorKind) || !['accept', 'decline'].includes(decision)) {
      throw new TypeError('A typed invitee and accept or decline decision are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invitation = this.getRoomInvitation(invitationId);
      if (!invitation || invitation.invitee_kind !== actorKind || invitation.invitee_id !== actorId) {
        this.db.exec('COMMIT'); return { outcome: 'not_found' };
      }
      if (invitation.status !== 'pending') {
        this.db.exec('COMMIT'); return { outcome: 'not_pending', invitation };
      }
      const expired = this.db.prepare(`SELECT CASE WHEN datetime(:expires_at) <= datetime('now')
        THEN 1 ELSE 0 END AS expired`).get({ ':expires_at': invitation.expires_at }).expired === 1;
      if (expired) {
        this.db.prepare(`UPDATE house_room_invitations SET status = 'expired',
          updated_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP WHERE id = :id`)
          .run({ ':id': invitationId });
        this.#recordRoomMembershipEvent({
          roomId: invitation.room_id, invitationId,
          eventType: 'invitation_expired', actorKind: 'system', actorId: 'house-system',
          subjectKind: actorKind, subjectId: actorId,
        });
        this.db.exec('COMMIT'); return { outcome: 'expired' };
      }
      if (decision === 'accept') {
        if (actorKind === 'user') {
          const user = this.getHouseUser(actorId);
          if (!user || user.status !== 'active') { this.db.exec('COMMIT'); return { outcome: 'not_found' }; }
        } else {
          const resident = this.getResident(actorId);
          if (!resident || (resident.status && resident.status !== 'active')) {
            this.db.exec('COMMIT'); return { outcome: 'not_found' };
          }
        }
        if (this.isRoomMemberForActor(invitation.room_id, actorKind, actorId)) {
          this.db.prepare(`UPDATE house_room_invitations SET status = 'cancelled',
            updated_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP WHERE id = :id`)
            .run({ ':id': invitationId });
          this.#recordRoomMembershipEvent({
            roomId: invitation.room_id, invitationId,
            eventType: 'invitation_cancelled', actorKind: 'system', actorId: 'house-system',
            subjectKind: actorKind, subjectId: actorId, details: { reason: 'already_member' },
          });
          this.db.exec('COMMIT'); return { outcome: 'already_member' };
        }
        this.db.prepare(`INSERT INTO house_room_members
          (room_id, member_kind, member_id, role, history_access, history_access_after_sequence, joined_at)
          VALUES (:room_id, :kind, :id, 'member', :history_access,
            CASE WHEN :history_access = 'from_acceptance' THEN (
              SELECT COALESCE(MAX(sequence.sequence), 0)
              FROM conversations conversation
              JOIN conversation_messages message ON message.conversation_id = conversation.id
              JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
              WHERE conversation.room_id = :room_id
            ) ELSE NULL END,
            CURRENT_TIMESTAMP)`)
          .run({
            ':room_id': invitation.room_id, ':kind': actorKind, ':id': actorId,
            ':history_access': invitation.history_access,
          });
      }
      const nextStatus = decision === 'accept' ? 'accepted' : 'declined';
      this.db.prepare(`UPDATE house_room_invitations SET status = :status,
        updated_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP
        WHERE id = :id AND status = 'pending'`).run({ ':status': nextStatus, ':id': invitationId });
      this.#recordRoomMembershipEvent({
        roomId: invitation.room_id, invitationId,
        eventType: decision === 'accept' ? 'invitation_accepted' : 'invitation_declined',
        actorKind, actorId, subjectKind: actorKind, subjectId: actorId,
        details: { history_access: invitation.history_access },
      });
      this.db.exec('COMMIT');
      return { outcome: nextStatus, invitation: this.getRoomInvitation(invitationId) };
    } catch (error) {
      this.db.exec('ROLLBACK'); throw error;
    }
  }

  withdrawRoomInvitation(invitationId, actorKind, actorId) {
    if (!['user', 'resident', 'owner'].includes(actorKind) || typeof actorId !== 'string' || !actorId) {
      throw new TypeError('A typed invitation manager is required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const invitation = this.getRoomInvitation(invitationId);
      if (!invitation) { this.db.exec('COMMIT'); return { outcome: 'not_found' }; }
      const isInviter = invitation.inviter_kind === actorKind && invitation.inviter_id === actorId;
      const isManager = actorKind === 'owner' ? actorId === 'house-owner'
        : this.canManageRoomForActor(invitation.room_id, actorKind, actorId);
      if (!isInviter && !isManager) { this.db.exec('COMMIT'); return { outcome: 'not_found' }; }
      if (invitation.status !== 'pending') { this.db.exec('COMMIT'); return { outcome: 'not_pending' }; }
      this.db.prepare(`UPDATE house_room_invitations SET status = 'withdrawn',
        updated_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP
        WHERE id = :id AND status = 'pending'`).run({ ':id': invitationId });
      this.#recordRoomMembershipEvent({
        roomId: invitation.room_id, invitationId, eventType: 'invitation_withdrawn',
        actorKind, actorId, subjectKind: invitation.invitee_kind, subjectId: invitation.invitee_id,
      });
      this.db.exec('COMMIT');
      return { outcome: 'withdrawn', invitation: this.getRoomInvitation(invitationId) };
    } catch (error) {
      this.db.exec('ROLLBACK'); throw error;
    }
  }

  setRoomMemberRoleByOwner(roomId, memberKind, memberId, ownerKind, ownerId, role) {
    if (memberKind !== 'user' || ownerKind !== 'user' ||
        !['member', 'admin'].includes(role) ||
        typeof ownerId !== 'string' || !ownerId ||
        typeof memberId !== 'string' || !memberId) {
      throw new TypeError('A human room owner, human member, and valid room role are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const room = this.getRoom(roomId);
      const owner = this.getHouseUser(ownerId);
      if (!room || !owner || owner.status !== 'active' ||
          room.owner_kind !== ownerKind || room.owner_id !== ownerId) {
        this.db.exec('COMMIT');
        return { outcome: 'owner_required' };
      }
      if (room.owner_kind === memberKind && room.owner_id === memberId) {
        this.db.exec('COMMIT');
        return { outcome: 'owner_protected' };
      }
      const previous = this.getRoomMemberForActor(roomId, memberKind, memberId);
      if (!previous) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (previous.role === role) {
        this.db.exec('COMMIT');
        return { outcome: 'unchanged', membership: previous };
      }
      this.db.prepare(`UPDATE house_room_members SET role = :role
        WHERE room_id = :room_id AND member_kind = :member_kind AND member_id = :member_id`)
        .run({
          ':role': role, ':room_id': roomId, ':member_kind': memberKind, ':member_id': memberId,
        });
      this.#recordRoomMembershipEvent({
        roomId, eventType: 'member_role_changed',
        actorKind: ownerKind, actorId: ownerId, subjectKind: memberKind, subjectId: memberId,
        details: { previous_role: previous.role, role },
      });
      const membership = this.getRoomMemberForActor(roomId, memberKind, memberId);
      this.db.exec('COMMIT');
      return { outcome: 'updated', membership };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  removeRoomMemberByActor(roomId, subjectKind, subjectId, actorKind, actorId) {
    if (!['user', 'resident'].includes(subjectKind) ||
        !['user', 'resident'].includes(actorKind) || typeof actorId !== 'string' || !actorId) {
      throw new TypeError('Typed room member and actor identities are required');
    }
    const isSelf = subjectKind === actorKind && subjectId === actorId;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const room = this.getRoom(roomId);
      if (!room || (!isSelf && !this.canManageRoomForActor(roomId, actorKind, actorId))) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (room.owner_kind === subjectKind && room.owner_id === subjectId) {
        this.db.exec('COMMIT');
        return { outcome: 'owner_cannot_leave' };
      }
      const targetMembership = this.getRoomMemberForActor(roomId, subjectKind, subjectId);
      const actorOwnsRoom = room.owner_kind === actorKind && room.owner_id === actorId;
      if (!isSelf && targetMembership?.role === 'admin' && !actorOwnsRoom) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      const removed = this.removeRoomMemberForActor(roomId, subjectKind, subjectId);
      if (!removed) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      this.#recordRoomMembershipEvent({
        roomId, eventType: isSelf ? 'member_left' : 'member_removed',
        actorKind, actorId, subjectKind, subjectId,
      });
      this.db.exec('COMMIT');
      return { outcome: isSelf ? 'left' : 'removed' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listRoomMembershipEvents(roomId, actorKind, actorId, { limit = 100, offset = 0 } = {}) {
    if (!this.canManageRoomForActor(roomId, actorKind, actorId) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) return null;
    return this.db.prepare(`SELECT id, room_id, invitation_id, event_type,
      actor_kind, actor_id, subject_kind, subject_id, details,
      datetime(created_at) AS created_at
      FROM house_room_membership_events WHERE room_id = :room_id
      ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset`)
      .all({ ':room_id': roomId, ':limit': limit, ':offset': offset })
      .map(event => ({ ...event, details: JSON.parse(event.details) }));
  }

  // ==================== Conversation Message Operations ====================

  /**
   * Create a new conversation message
   * @param {Object} message - Message data
   * @param {string} message.id - Message ID
   * @param {string} message.conversation_id - Conversation ID
   * @param {string} message.role - Message role (user, assistant, system, tool)
   * @param {string} message.content - Message content
   * @param {Object} message.metadata - Message metadata (optional)
   * @returns {Object} Created message
   */
  createConversationMessage(message) {
    const { id, conversation_id, role, content, metadata } = message;
    const conversation = this.getConversation(conversation_id);
    if (conversation?.is_archived) throw new Error('Archived conversations are read-only');

    // Generate ID if not provided
    const messageId = id || createId();

    this.db.prepare(
      `INSERT INTO conversation_messages (id, conversation_id, role, content, metadata, created_at)
       VALUES (:id, :conversation_id, :role, :content, :metadata, CURRENT_TIMESTAMP)`
    ).run({
      ':id': messageId,
      ':conversation_id': conversation_id,
      ':role': role,
      ':content': content,
      ':metadata': metadata ? (typeof metadata === 'string' ? metadata : JSON.stringify(metadata)) : null,
    });
    this.db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': conversation_id });

    return this.getConversationMessage(messageId);
  }

  
  /**
   * Persist a human-authored room post without creating a resident turn.
   * Followed residents receive metadata-only attention candidates in the same
   * transaction as the message; the autonomy scheduler decides when to act.
   */
  createHumanRoomConversationMessage({ conversation_id, message, attachments = [] }) {
    if (typeof conversation_id !== 'string' || !conversation_id.trim() ||
        !message?.id || typeof message.content !== 'string' || message.role !== 'user') {
      throw new TypeError('A room conversation and user message are required');
    }
    let metadata = message.metadata || {};
    if (typeof metadata === 'string') metadata = JSON.parse(metadata);
    if (!['user', 'owner'].includes(metadata?.sender?.kind) ||
        typeof metadata.sender.id !== 'string' || !metadata.sender.id.trim()) {
      throw new TypeError('A room post must have an authenticated human sender');
    }
    const conversation = this.getConversation(conversation_id);
    if (!conversation || !conversation.room_id) {
      throw new Error('Human room messages require a room chat conversation');
    }
    if (!Array.isArray(attachments)) throw new TypeError('Message attachments must be an array');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getConversationMessage(message.id);
      if (existing) {
        const storedAttachments = this.db.prepare(`
          SELECT mime_type, byte_size, data
          FROM conversation_message_attachments
          WHERE message_id = :message_id
          ORDER BY created_at ASC, rowid ASC
        `).all({ ':message_id': message.id });
        const sameAttachments = storedAttachments.length === attachments.length &&
          storedAttachments.every((stored, index) => {
            const incoming = attachments[index];
            return Boolean(incoming) &&
              stored.mime_type === incoming.mime_type &&
              stored.byte_size === incoming.data?.length &&
              Buffer.compare(Buffer.from(stored.data), Buffer.from(incoming.data)) === 0;
          });
        if (existing.conversation_id !== conversation_id || existing.role !== 'user' ||
            existing.content !== message.content ||
            existing.metadata?.sender?.kind !== metadata.sender.kind ||
            existing.metadata?.sender?.id !== metadata.sender.id ||
            !sameAttachments) {
          throw new Error('Idempotency key was already used for a different room message');
        }
        this.db.exec('COMMIT');
        return { created: false, message: existing };
      }

      const currentConversation = this.db.prepare(
        'SELECT archived_at FROM conversations WHERE id = :conversation_id'
      ).get({ ':conversation_id': conversation_id });
      if (!currentConversation || currentConversation.archived_at) {
        throw new Error('Archived conversations are read-only');
      }

      this.db.prepare(`
        INSERT INTO conversation_messages
          (id, conversation_id, role, content, metadata, created_at)
        VALUES (:id, :conversation_id, 'user', :content, :metadata, CURRENT_TIMESTAMP)
      `).run({
        ':id': message.id,
        ':conversation_id': conversation_id,
        ':content': message.content,
        ':metadata': JSON.stringify(metadata),
      });

      if (attachments.length) {
        const insertAttachment = this.db.prepare(`
          INSERT INTO conversation_message_attachments
            (id, message_id, mime_type, byte_size, data)
          VALUES (:id, :message_id, :mime_type, :byte_size, :data)
        `);
        for (const attachment of attachments) {
          insertAttachment.run({
            ':id': attachment.id || createId(),
            ':message_id': message.id,
            ':mime_type': attachment.mime_type,
            ':byte_size': attachment.data.length,
            ':data': attachment.data,
          });
        }
      }

      this.db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = :id')
        .run({ ':id': conversation_id });

      const messageSequence = Number(this.db.prepare(`
        SELECT sequence FROM house_conversation_message_sequences WHERE message_id = :message_id
      `).get({ ':message_id': message.id })?.sequence || 0);
      if (messageSequence < 1) {
        throw new Error('Room message sequence could not be assigned');
      }

      // Backfill human-created legacy threads for every accepted resident
      // participant. Existing follow history (including an explicit unfollow)
      // is authoritative and must never be silently recreated.
      const acceptedResidents = this.db.prepare(`
        SELECT participant_id
        FROM house_conversation_participants
        WHERE conversation_id = :conversation_id
          AND participant_kind = 'resident' AND status = 'accepted'
        UNION
        SELECT resident_id AS participant_id
        FROM conversations
        WHERE id = :conversation_id AND room_id IS NOT NULL
      `).all({ ':conversation_id': conversation_id });
      const hasFollowHistory = this.db.prepare(`
        SELECT 1
        FROM house_room_conversation_follows
        WHERE resident_id = :resident_id AND conversation_id = :conversation_id
        LIMIT 1
      `);
      const insertLegacyFollow = this.db.prepare(`
        INSERT INTO house_room_conversation_follows
          (id, resident_id, conversation_id, after_sequence)
        VALUES (:id, :resident_id, :conversation_id, :after_sequence)
      `);
      for (const participant of acceptedResidents) {
        const participantId = participant.participant_id;
        if (hasFollowHistory.get({
          ':resident_id': participantId,
          ':conversation_id': conversation_id,
        }) || !this.isResidentAuthorizedForConversation(participantId, conversation_id)) continue;
        insertLegacyFollow.run({
          ':id': createId(),
          ':resident_id': participantId,
          ':conversation_id': conversation_id,
          ':after_sequence': Math.max(0, messageSequence - 1),
        });
      }

      const follows = this.db.prepare(`
        SELECT id, resident_id, after_sequence
        FROM house_room_conversation_follows
        WHERE conversation_id = :conversation_id AND unfollowed_at IS NULL
      `).all({ ':conversation_id': conversation_id });
      const upsertAttention = this.db.prepare(`
        INSERT INTO house_room_conversation_attention
          (follow_id, latest_message_id, latest_message_sequence,
            generation, queued_generation, message_count)
        VALUES (:follow_id, :message_id, :message_sequence, 1, 0, 1)
        ON CONFLICT(follow_id) DO UPDATE SET
          latest_message_id = excluded.latest_message_id,
          latest_message_sequence = excluded.latest_message_sequence,
          generation = house_room_conversation_attention.generation + 1,
          message_count = house_room_conversation_attention.message_count + 1,
          updated_at = CURRENT_TIMESTAMP
      `);
      for (const follow of follows) {
        if (messageSequence <= Number(follow.after_sequence || 0) ||
            !this.isResidentAuthorizedForConversation(follow.resident_id, conversation_id)) continue;
        upsertAttention.run({
          ':follow_id': follow.id,
          ':message_id': message.id,
          ':message_sequence': messageSequence,
        });
      }

      this.db.exec('COMMIT');
      return { created: true, message: this.getConversationMessage(message.id) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Retrieve a conversation message by ID
   * @param {string} id - Message ID
   * @returns {Object|null} Message or null if not found
   */
  listConversationMessageAttachments(messageId) {
    return this.db.prepare(`
      SELECT id, message_id, mime_type, byte_size, datetime(created_at) as created_at
      FROM conversation_message_attachments
      WHERE message_id = :message_id
      ORDER BY created_at ASC, rowid ASC
    `).all({ ':message_id': messageId });
  }

  getConversationAttachment(conversationId, messageId, attachmentId, options = {}) {
    const afterSequence = Number.isSafeInteger(options.after_sequence) && options.after_sequence >= 0
      ? options.after_sequence : null;
    return this.db.prepare(`
      SELECT a.id, a.message_id, a.mime_type, a.byte_size, a.data
      FROM conversation_message_attachments a
      JOIN conversation_messages m ON m.id = a.message_id
      JOIN house_conversation_message_sequences history ON history.message_id = m.id
      WHERE a.id = :attachment_id
        AND a.message_id = :message_id
        AND m.conversation_id = :conversation_id
        AND (:after_sequence IS NULL OR history.sequence > :after_sequence)
    `).get({
      ':attachment_id': attachmentId,
      ':message_id': messageId,
      ':conversation_id': conversationId,
      ':after_sequence': afterSequence,
    }) || null;
  }

  getConversationMessage(id) {
    const row = this.db.prepare(
      `SELECT id, conversation_id, role, content, metadata, datetime(created_at) as created_at
       FROM conversation_messages WHERE id = :id`
    ).get({ ':id': id });

    if (!row) return null;

    return {
      ...row,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      attachments: this.listConversationMessageAttachments(id),
    };
  }

  getConversationMessageSequence(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const row = this.db.prepare(
      'SELECT sequence FROM house_conversation_message_sequences WHERE message_id = :message_id'
    ).get({ ':message_id': id });
    const sequence = row ? Number(row.sequence) : null;
    return Number.isSafeInteger(sequence) ? sequence : null;
  }

  /**
   * List messages for a conversation
   * @param {string} conversation_id - Conversation ID
   * @param {Object} options - Query options
   * @param {number} options.limit - Limit results
   * @param {number} options.offset - Offset for pagination
   * @returns {Object[]} Messages
   */
  listConversationMessages(conversation_id, options = {}) {
    const { limit = 50, offset = 0 } = options;
    const params = { ':conversation_id': conversation_id, ':limit': limit, ':offset': offset };
    const cursorClauses = [];
    if (Number.isSafeInteger(options.after_sequence) && options.after_sequence >= 0) {
      params[':after_sequence'] = options.after_sequence;
      cursorClauses.push(`EXISTS (SELECT 1 FROM house_conversation_message_sequences history
        WHERE history.message_id = conversation_messages.id AND history.sequence > :after_sequence)`);
    }
    if (typeof options.before_message_id === 'string' && options.before_message_id) {
      params[':before_message_id'] = options.before_message_id;
      cursorClauses.push('conversation_messages.rowid < (SELECT conversation_messages.rowid FROM conversation_messages WHERE conversation_messages.id = :before_message_id AND conversation_messages.conversation_id = :conversation_id)');
    }
    const hasAfterMessageCursor = typeof options.after_message_id === 'string' && options.after_message_id;
    if (hasAfterMessageCursor) {
      params[':after_message_id'] = options.after_message_id;
      cursorClauses.push('conversation_messages.rowid > (SELECT conversation_messages.rowid FROM conversation_messages WHERE conversation_messages.id = :after_message_id AND conversation_messages.conversation_id = :conversation_id)');
    }
    const orderByRowid = options.order_by_rowid === true || hasAfterMessageCursor;
    const hasCursor = typeof options.after_occurred_at === 'string' &&
      Number.isFinite(Date.parse(options.after_occurred_at));
    const hasAfterMessageSequence = Number.isSafeInteger(options.after_message_sequence) &&
      options.after_message_sequence >= 0;
    if (hasCursor) {
      params[':after_occurred_at'] = options.after_occurred_at;
      if (hasAfterMessageSequence) {
        params[':after_message_sequence'] = options.after_message_sequence;
        cursorClauses.push("(datetime(conversation_messages.created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(conversation_messages.created_at) = datetime(:after_occurred_at) AND EXISTS (" +
          "SELECT 1 FROM house_conversation_message_sequences cursor_sequence " +
          "WHERE cursor_sequence.message_id = conversation_messages.id " +
          "AND cursor_sequence.sequence > :after_message_sequence)))");
      } else if (typeof options.after_event_id === 'string' && options.after_event_id) {
        params[':after_event_id'] = options.after_event_id;
        cursorClauses.push("(datetime(conversation_messages.created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(conversation_messages.created_at) = datetime(:after_occurred_at) AND ('message:' || conversation_messages.id) > :after_event_id))");
      } else {
        cursorClauses.push('datetime(conversation_messages.created_at) > datetime(:after_occurred_at)');
      }
    }
    const cursorClause = cursorClauses.length ? ' AND ' + cursorClauses.join(' AND ') : '';
    const lifecycleClause = options.excludeDreamingLifecycle === true
      ? " AND NOT (CASE WHEN json_valid(metadata) THEN " +
        "(COALESCE(json_extract(metadata, '$.dreaming_lifecycle'), 0) = 1 OR " +
        "(json_extract(metadata, '$.source') = 'house-snapshot' AND " +
        "COALESCE(json_extract(metadata, '$.snapshot_lifecycle'), 0) = 1)) ELSE 0 END)"
      : '';
    const order = orderByRowid
      ? ' ORDER BY conversation_messages.rowid ASC'
      : ' ORDER BY conversation_messages.created_at ASC, sequence.sequence ASC';
    return this.db.prepare(
      `SELECT conversation_messages.id, conversation_messages.conversation_id,
         conversation_messages.role, conversation_messages.content, conversation_messages.metadata,
         datetime(conversation_messages.created_at) as created_at,
         sequence.sequence AS sequence
       FROM conversation_messages
       LEFT JOIN house_conversation_message_sequences sequence
         ON sequence.message_id = conversation_messages.id
       WHERE conversation_messages.conversation_id = :conversation_id` + cursorClause +
       lifecycleClause + order + ' LIMIT :limit OFFSET :offset'
    ).all(params).map(row => ({
      ...row,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      attachments: this.listConversationMessageAttachments(row.id),
    }));
  }

  countConversationMessages(conversation_id, options = {}) {
    const params = { ':conversation_id': conversation_id };
    const cursorClauses = [];
    if (Number.isSafeInteger(options.after_sequence) && options.after_sequence >= 0) {
      params[':after_sequence'] = options.after_sequence;
      cursorClauses.push(`EXISTS (SELECT 1 FROM house_conversation_message_sequences history
        WHERE history.message_id = conversation_messages.id AND history.sequence > :after_sequence)`);
    }
    if (typeof options.before_message_id === 'string' && options.before_message_id) {
      params[':before_message_id'] = options.before_message_id;
      cursorClauses.push('rowid < (SELECT rowid FROM conversation_messages WHERE id = :before_message_id AND conversation_id = :conversation_id)');
    }
    if (typeof options.after_message_id === 'string' && options.after_message_id) {
      params[':after_message_id'] = options.after_message_id;
      cursorClauses.push('rowid > (SELECT rowid FROM conversation_messages WHERE id = :after_message_id AND conversation_id = :conversation_id)');
    }
    if (typeof options.after_occurred_at === 'string' && Number.isFinite(Date.parse(options.after_occurred_at))) {
      params[':after_occurred_at'] = options.after_occurred_at;
      if (Number.isSafeInteger(options.after_message_sequence) && options.after_message_sequence >= 0) {
        params[':after_message_sequence'] = options.after_message_sequence;
        cursorClauses.push("(datetime(created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(created_at) = datetime(:after_occurred_at) AND EXISTS (" +
          "SELECT 1 FROM house_conversation_message_sequences cursor_sequence " +
          "WHERE cursor_sequence.message_id = conversation_messages.id " +
          "AND cursor_sequence.sequence > :after_message_sequence)))");
      } else if (typeof options.after_event_id === 'string' && options.after_event_id) {
        params[':after_event_id'] = options.after_event_id;
        cursorClauses.push("(datetime(created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(created_at) = datetime(:after_occurred_at) AND ('message:' || id) > :after_event_id))");
      } else {
        cursorClauses.push('datetime(created_at) > datetime(:after_occurred_at)');
      }
    }
    const cursorClause = cursorClauses.length ? ' AND ' + cursorClauses.join(' AND ') : '';
    const lifecycleClause = options.excludeDreamingLifecycle === true
      ? " AND NOT (CASE WHEN json_valid(metadata) THEN " +
        "(COALESCE(json_extract(metadata, '$.dreaming_lifecycle'), 0) = 1 OR " +
        "(json_extract(metadata, '$.source') = 'house-snapshot' AND " +
        "COALESCE(json_extract(metadata, '$.snapshot_lifecycle'), 0) = 1)) ELSE 0 END)"
      : '';
    const row = this.db.prepare(
      'SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = :conversation_id' + cursorClause + lifecycleClause
    ).get(params);
    return Number(row?.count || 0);
  }

  /**
   * Delete a conversation
   * @param {string} id - Conversation ID
   * @returns {boolean} True if deleted, false if not found
   */
  deleteConversation(id) {
    const existing = this.getConversation(id);
    if (!existing) return false;

    this.db.prepare('DELETE FROM conversations WHERE id = :id').run({ ':id': id });
    return true;
  }


  // ==================== Persistent Inference Telemetry ====================

  recordInferenceInvocation(input = {}) {
    const requiredText = (value, field) => {
      if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new TypeError(`Inference invocation ${field} must be a non-empty string of at most 512 characters`);
      return value;
    };
    const optionalText = (value, field, maxLength = 120) => {
      if (value === null || value === undefined) return null;
      if (typeof value !== 'string' || value.length > maxLength || !/^[A-Za-z0-9_.:-]+$/.test(value)) throw new TypeError(`Inference invocation ${field} must be a bounded identifier`);
      return value;
    };
    const optionalCount = (value, field) => {
      if (value === null || value === undefined) return null;
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Inference invocation ${field} must be a non-negative safe integer`);
      return value;
    };
    const optionalDuration = (value, field) => {
      if (value === null || value === undefined) return null;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError(`Inference invocation ${field} must be a non-negative finite number`);
      return value;
    };
    const timestamp = (value, field) => {
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new TypeError(`Inference invocation ${field} must be a valid timestamp`);
      return new Date(value).toISOString();
    };
    const status = input.status;
    if (!['completed', 'failed', 'cancelled', 'uncertain', 'not_dispatched'].includes(status)) throw new TypeError('Inference invocation status is unsupported');
    const startedAt = timestamp(input.started_at, 'started_at');
    const finishedAt = timestamp(input.finished_at, 'finished_at');
    const dispatchedAt = input.dispatched_at == null ? null : timestamp(input.dispatched_at, 'dispatched_at');
    const firstContentAt = input.first_content_at == null ? null : timestamp(input.first_content_at, 'first_content_at');
    const wallDuration = optionalDuration(input.wall_duration_ms, 'wall_duration_ms');
    if (wallDuration === null) throw new TypeError('Inference invocation wall_duration_ms is required');
    const row = {
      request_id: requiredText(input.request_id, 'request_id'),
      turn_id: requiredText(input.turn_id, 'turn_id'),
      resident_id: requiredText(input.resident_id, 'resident_id'),
      provider_id: requiredText(input.provider_id, 'provider_id'),
      model_id: requiredText(input.model_id, 'model_id'),
      status,
      finish_reason: optionalText(input.finish_reason, 'finish_reason'),
      error_code: optionalText(input.error_code, 'error_code'),
      input_tokens: optionalCount(input.input_tokens, 'input_tokens'),
      output_tokens: optionalCount(input.output_tokens, 'output_tokens'),
      total_tokens: optionalCount(input.total_tokens, 'total_tokens'),
      cached_input_tokens: optionalCount(input.cached_input_tokens, 'cached_input_tokens'),
      cache_write_tokens: optionalCount(input.cache_write_tokens, 'cache_write_tokens'),
      reasoning_tokens: optionalCount(input.reasoning_tokens, 'reasoning_tokens'),
      provider_duration_ms: optionalDuration(input.provider_duration_ms, 'provider_duration_ms'),
      wall_duration_ms: wallDuration,
      time_to_first_content_ms: optionalDuration(input.time_to_first_content_ms, 'time_to_first_content_ms'),
      started_at: startedAt, dispatched_at: dispatchedAt,
      first_content_at: firstContentAt, finished_at: finishedAt,
    };
    this.db.prepare(`
      INSERT INTO inference_invocations (
        request_id, turn_id, resident_id, provider_id, model_id, status,
        finish_reason, error_code, input_tokens, output_tokens, total_tokens,
        cached_input_tokens, cache_write_tokens, reasoning_tokens,
        provider_duration_ms, wall_duration_ms, time_to_first_content_ms,
        started_at, dispatched_at, first_content_at, finished_at
      ) VALUES (
        :request_id, :turn_id, :resident_id, :provider_id, :model_id, :status,
        :finish_reason, :error_code, :input_tokens, :output_tokens, :total_tokens,
        :cached_input_tokens, :cache_write_tokens, :reasoning_tokens,
        :provider_duration_ms, :wall_duration_ms, :time_to_first_content_ms,
        :started_at, :dispatched_at, :first_content_at, :finished_at
      )
      ON CONFLICT(request_id) DO UPDATE SET
        turn_id = excluded.turn_id, resident_id = excluded.resident_id,
        provider_id = excluded.provider_id, model_id = excluded.model_id,
        status = excluded.status, finish_reason = excluded.finish_reason,
        error_code = excluded.error_code, input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens, total_tokens = excluded.total_tokens,
        cached_input_tokens = excluded.cached_input_tokens, cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens, provider_duration_ms = excluded.provider_duration_ms,
        wall_duration_ms = excluded.wall_duration_ms, time_to_first_content_ms = excluded.time_to_first_content_ms,
        started_at = excluded.started_at, dispatched_at = excluded.dispatched_at,
        first_content_at = excluded.first_content_at, finished_at = excluded.finished_at
    `).run(Object.fromEntries(Object.entries(row).map(([key, value]) => [`:${key}`, value])));
    return this.getInferenceInvocation(row.request_id);
  }

  beginProviderAttempt(input = {}) {
    for (const field of ['request_id','turn_id','resident_id','provider_id','model_id']) {
      if (typeof input[field] !== 'string' || !input[field].trim()) throw new TypeError(`Provider attempt ${field} is required`);
    }
    const startedAt = input.started_at || new Date().toISOString();
    const dispatchedAt = input.dispatched_at || startedAt;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.getConversationTurn(input.turn_id);
      if (!turn || turn.resident_id !== input.resident_id || turn.status !== 'running') throw new Error('Provider attempt must belong to the resident\'s running House turn');
      this.db.prepare(`
        INSERT INTO house_provider_attempts
          (request_id,turn_id,resident_id,provider_id,model_id,status,started_at,dispatched_at)
        VALUES (:request_id,:turn_id,:resident_id,:provider_id,:model_id,'dispatching',:started_at,:dispatched_at)
      `).run({
        ':request_id':input.request_id,':turn_id':input.turn_id,':resident_id':input.resident_id,
        ':provider_id':input.provider_id,':model_id':input.model_id,':started_at':startedAt,':dispatched_at':dispatchedAt,
      });
      this.db.prepare(`
        UPDATE conversation_turns SET dispatch_state='dispatching',
          last_inference_request_id=:request_id, updated_at=CURRENT_TIMESTAMP
        WHERE id=:turn_id AND status='running'
      `).run({':request_id':input.request_id,':turn_id':input.turn_id});
      this.db.exec('COMMIT');
      return this.getProviderAttempt(input.request_id);
    } catch(error) { try{this.db.exec('ROLLBACK');}catch{} throw error; }
  }

  markProviderAttemptRunning(requestId) {
    const attempt=this.getProviderAttempt(requestId);
    if(!attempt) throw new Error('Provider attempt was not durably recorded before dispatch');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE house_provider_attempts SET status='running' WHERE request_id=:request_id AND status='dispatching'").run({':request_id':requestId});
      this.db.prepare("UPDATE conversation_turns SET dispatch_state='in_flight',updated_at=CURRENT_TIMESTAMP WHERE id=:turn_id AND last_inference_request_id=:request_id AND status='running'").run({':turn_id':attempt.turn_id,':request_id':requestId});
      this.db.exec('COMMIT');
      return this.getProviderAttempt(requestId);
    } catch(error) { try{this.db.exec('ROLLBACK');}catch{} throw error; }
  }

  finishProviderAttempt(input = {}) {
    if(!['completed','failed','cancelled','uncertain','not_dispatched'].includes(input.status))throw new TypeError('Provider attempt terminal status is unsupported');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result=this.db.prepare(`
        UPDATE house_provider_attempts SET status=:status,error_code=:error_code,
          wall_duration_ms=:wall_duration_ms,finished_at=:finished_at
        WHERE request_id=:request_id AND status IN ('dispatching','running')
      `).run({
        ':request_id':input.request_id,':status':input.status,':error_code':input.error_code||null,
        ':wall_duration_ms':Number.isFinite(input.wall_duration_ms)?Math.max(0,input.wall_duration_ms):null,
        ':finished_at':input.finished_at||new Date().toISOString(),
      });
      if(Number(result.changes)!==1){
        const current=this.getProviderAttempt(input.request_id);
        if(!current||current.status!==input.status)throw new Error('Provider attempt could not be finalized');
      }
      const attempt=this.getProviderAttempt(input.request_id);
      this.db.prepare("UPDATE conversation_turns SET dispatch_state='settled',updated_at=CURRENT_TIMESTAMP WHERE id=:turn_id AND last_inference_request_id=:request_id")
        .run({':turn_id':attempt.turn_id,':request_id':input.request_id});
      this.db.exec('COMMIT');
      return this.getProviderAttempt(input.request_id);
    } catch(error) {try{this.db.exec('ROLLBACK');}catch{}throw error;}
  }

  confirmProviderAttemptBackendIdle(requestId) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 512) {
      throw new TypeError('Provider request ID must be non-empty text of at most 512 characters');
    }
    const confirmedAt = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getProviderAttempt(requestId);
      if (!current) throw new Error('Provider attempt was not found for late idle confirmation');
      if (current.status === 'cancelled' && current.error_code === 'backend_idle_confirmed') {
        this.db.exec('COMMIT');
        return current;
      }
      if (!['dispatching', 'running', 'uncertain'].includes(current.status)) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db.prepare(`
        UPDATE house_provider_attempts
        SET status='cancelled', error_code='backend_idle_confirmed', finished_at=:confirmed_at
        WHERE request_id=:request_id AND status IN ('dispatching','running','uncertain')
      `).run({ ':request_id': requestId, ':confirmed_at': confirmedAt });
      this.db.prepare(`
        UPDATE conversation_turns SET dispatch_state='settled', updated_at=CURRENT_TIMESTAMP
        WHERE id=:turn_id AND last_inference_request_id=:request_id
      `).run({ ':turn_id': current.turn_id, ':request_id': requestId });
      this.db.prepare(`
        UPDATE inference_invocations
        SET status='cancelled', error_code='backend_idle_confirmed', finished_at=:confirmed_at
        WHERE request_id=:request_id AND status='uncertain'
      `).run({ ':request_id': requestId, ':confirmed_at': confirmedAt });
      this.db.exec('COMMIT');
      return this.getProviderAttempt(requestId);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getProviderAttempt(requestId) {
    return this.db.prepare('SELECT * FROM house_provider_attempts WHERE request_id=:request_id').get({':request_id':requestId})||null;
  }

  listProviderAttempts({resident_id=null,turn_id=null,limit=500}={}) {
    const conditions=[];const params={};
    for(const [field,value] of Object.entries({resident_id,turn_id})){
      if(value===null||value===undefined)continue;
      if(typeof value!=='string'||!value.trim())throw new TypeError(`Provider attempt filter ${field} is invalid`);
      conditions.push(`${field} = :${field}`);params[`:${field}`]=value;
    }
    const boundedLimit=Number.isInteger(limit)?Math.max(1,Math.min(limit,2000)):500;
    return this.db.prepare(`SELECT * FROM house_provider_attempts ${conditions.length?`WHERE ${conditions.join(' AND ')}`:''} ORDER BY started_at ASC,rowid ASC LIMIT :limit`)
      .all({...params,':limit':boundedLimit});
  }

  listUnresolvedProviderAttempts({after_rowid=0,limit=500}={}) {
    if(!Number.isSafeInteger(after_rowid)||after_rowid<0) {
      throw new TypeError('Provider-attempt cursor must be a non-negative safe integer');
    }
    const boundedLimit=Number.isInteger(limit)?Math.max(1,Math.min(limit,2000)):500;
    return this.db.prepare(`
      SELECT p.*, p.rowid AS journal_rowid
      FROM house_provider_attempts p
      WHERE p.rowid > :after_rowid
        AND (
          p.status='uncertain'
          OR (
            p.status IN ('dispatching','running')
            AND NOT EXISTS (
              SELECT 1 FROM conversation_turns t
              WHERE t.id=p.turn_id AND t.status='running'
            )
          )
        )
        AND COALESCE((
          SELECT r.decision
          FROM house_provider_recovery_reviews r
          WHERE r.request_id=p.request_id
          ORDER BY r.created_at DESC,r.rowid DESC
          LIMIT 1
        ),'') <> 'confirmed_provider_idle'
      ORDER BY p.rowid ASC
      LIMIT :limit
    `).all({':after_rowid':after_rowid,':limit':boundedLimit});
  }

  /**
   * Count unresolved provider executions owned by one resident. Unlike the
   * lane query, deletion must also block ordinary dispatching/running attempts;
   * deleting a resident cascades their provider evidence and must never erase it.
   */
  countUnresolvedProviderAttemptsForResident(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim() || residentId.length > 256) {
      throw new TypeError('Provider recovery resident ID must be non-empty text of at most 256 characters');
    }
    const row=this.db.prepare(`
      SELECT
        (
          SELECT COUNT(*)
          FROM house_provider_attempts p
          WHERE p.resident_id=:resident_id
            AND p.status IN ('dispatching','running','uncertain')
            AND COALESCE((
              SELECT r.decision
              FROM house_provider_recovery_reviews r
              WHERE r.request_id=p.request_id
              ORDER BY r.created_at DESC,r.rowid DESC
              LIMIT 1
            ),'') <> 'confirmed_provider_idle'
        )
        +
        (
          SELECT COUNT(*)
          FROM conversation_turns t
          WHERE t.resident_id=:resident_id
            AND t.status <> 'completed'
            AND NOT EXISTS (
              SELECT 1 FROM house_provider_attempts p
              WHERE p.turn_id=t.id
            )
            AND (
              lower(COALESCE(t.error,'')) LIKE '%backend cancellation could not be confirmed%'
              OR lower(COALESCE(t.error,'')) LIKE '%provider outcome remains uncertain%'
              OR lower(COALESCE(t.error,'')) LIKE '%inference_cancellation_unconfirmed%'
              OR lower(COALESCE(t.error,'')) LIKE '%runtime outcome is uncertain%'
              OR lower(COALESCE(t.error,'')) LIKE '%provider outcome could not be confirmed%'
              OR lower(COALESCE(t.error,'')) LIKE '%cancellation could not be confirmed%'
              OR COALESCE(t.dispatch_state,'unknown') IN ('dispatching','in_flight')
              OR (
                t.status IN ('running','interrupted')
                AND COALESCE(t.dispatch_state,'unknown')='unknown'
              )
            )
            AND COALESCE((
              SELECT r.decision
              FROM house_provider_recovery_reviews r
              WHERE r.turn_id=t.id AND r.request_id IS NULL
              ORDER BY r.created_at DESC,r.rowid DESC
              LIMIT 1
            ),'') <> 'confirmed_provider_idle'
        )
      AS unresolved_count
    `).get({':resident_id':residentId});
    return Number(row?.unresolved_count||0);
  }

  /**
   * Count provider attempts that still quarantine one provider/model lane.
   * A live attempt on a running House turn is already covered by ordinary
   * scheduler admission. An uncertain attempt, or an attempt left dispatching/
   * running after its House turn became terminal, remains a lane-level hold
   * until the latest owner review confirms that exact request is idle.
   */
  countUnresolvedProviderModelAttempts({provider_id,model_id}={}) {
    for(const [field,value] of Object.entries({provider_id,model_id})){
      if(typeof value!=='string'||!value.trim()||value.length>512) {
        throw new TypeError(`Provider lane filter ${field} must be non-empty text of at most 512 characters`);
      }
    }
    const row=this.db.prepare(`
      SELECT COUNT(*) AS unresolved_count
      FROM house_provider_attempts p
      WHERE p.provider_id=:provider_id
        AND p.model_id=:model_id
        AND (
          p.status='uncertain'
          OR (
            p.status IN ('dispatching','running')
            AND NOT EXISTS (
              SELECT 1 FROM conversation_turns t
              WHERE t.id=p.turn_id AND t.status='running'
            )
          )
        )
        AND COALESCE((
          SELECT r.decision
          FROM house_provider_recovery_reviews r
          WHERE r.request_id=p.request_id
          ORDER BY r.created_at DESC,r.rowid DESC
          LIMIT 1
        ),'') <> 'confirmed_provider_idle'
    `).get({':provider_id':provider_id,':model_id':model_id});
    return Number(row?.unresolved_count||0);
  }

  listProviderRecoveryReviews({resident_id=null,turn_id=null,request_id=undefined}={}) {
    const conditions=[];const params={};
    for(const [field,value] of Object.entries({resident_id,turn_id})){
      if(value===null||value===undefined)continue;
      conditions.push(`${field} = :${field}`);params[`:${field}`]=value;
    }
    if(request_id!==undefined){
      if(request_id===null)conditions.push('request_id IS NULL');
      else{conditions.push('request_id=:request_id');params[':request_id']=request_id;}
    }
    return this.db.prepare(`SELECT * FROM house_provider_recovery_reviews ${conditions.length?`WHERE ${conditions.join(' AND ')}`:''} ORDER BY created_at ASC,rowid ASC`).all(params);
  }

  recordProviderRecoveryReview(input={}) {
    if(!input.resident_id||!input.turn_id||!['confirmed_provider_idle','unable_to_determine','deferred'].includes(input.decision))throw new TypeError('A resident, turn, and supported provider recovery decision are required');
    if(typeof input.evidence_note!=='string'||!input.evidence_note.trim()||input.evidence_note.length>4000)throw new TypeError('Provider recovery requires an evidence note of at most 4000 characters');
    if(input.external_reference!==null&&input.external_reference!==undefined&&(typeof input.external_reference!=='string'||input.external_reference.length>1000))throw new TypeError('Provider recovery external reference must be at most 1000 characters');
    const turn=this.getConversationTurn(input.turn_id);
    if(!turn||turn.resident_id!==input.resident_id)throw new Error('Provider recovery turn does not belong to the resident');
    if(input.request_id!==null&&input.request_id!==undefined){
      const attempt=this.getProviderAttempt(input.request_id);
      if(!attempt||attempt.turn_id!==input.turn_id||attempt.resident_id!==input.resident_id)throw new Error('Provider recovery attempt does not belong to the turn');
    }
    this.db.prepare(`
      INSERT INTO house_provider_recovery_reviews(id,resident_id,turn_id,request_id,decision,evidence_note,external_reference)
      VALUES(:id,:resident_id,:turn_id,:request_id,:decision,:evidence_note,:external_reference)
    `).run({
      ':id':createId(),':resident_id':input.resident_id,':turn_id':input.turn_id,':request_id':input.request_id??null,
      ':decision':input.decision,':evidence_note':input.evidence_note.trim(),':external_reference':input.external_reference??null,
    });
    return this.listProviderRecoveryReviews({turn_id:input.turn_id,request_id:input.request_id??null}).at(-1);
  }

  listResidentConversationTurns(residentId,{statuses=null,limit=500,offset=0}={}) {
    if(typeof residentId!=='string'||!residentId.trim())throw new TypeError('Resident ID is required');
    const conditions=['resident_id=:resident_id'];const params={':resident_id':residentId};
    if(Array.isArray(statuses)&&statuses.length){
      const allowed=statuses.filter(status=>['pending','running','completed','failed','interrupted','cancelled'].includes(status));
      if(allowed.length)conditions.push(`status IN (${allowed.map((status,index)=>{params[`:status_${index}`]=status;return `:${'status_'+index}`;}).join(', ')})`);
    }
    const boundedLimit=Number.isInteger(limit)?Math.max(1,Math.min(limit,1000)):500;
    const boundedOffset=Number.isInteger(offset)?Math.max(0,offset):0;
    return this.db.prepare(`SELECT * FROM conversation_turns WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC,rowid DESC LIMIT :limit OFFSET :offset`)
      .all({...params,':limit':boundedLimit,':offset':boundedOffset});
  }

  interruptConversationTurnForRecovery(id,reason) {
    this.db.prepare(`
      UPDATE conversation_turns SET status='interrupted',
        error=CASE WHEN error IS NULL OR error='' THEN :reason ELSE error END,
        finished_at=COALESCE(finished_at,strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),updated_at=CURRENT_TIMESTAMP
      WHERE id=:id AND status='running'
    `).run({':id':id,':reason':String(reason||'House execution ended; provider outcome remains under review').slice(0,1000)});
    return this.getConversationTurn(id);
  }

  resolveLegacyProviderTurnsIdle({ resident_id, turn_ids, evidence_note } = {}) {
    if (typeof resident_id !== 'string' || !resident_id.trim()) {
      throw new TypeError('A resident ID is required for legacy provider recovery');
    }
    if (!Array.isArray(turn_ids) || turn_ids.length < 1 || turn_ids.length > 200 ||
        turn_ids.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(turn_ids).size !== turn_ids.length) {
      throw new TypeError('Legacy provider recovery requires 1 to 200 unique turn IDs');
    }
    if (typeof evidence_note !== 'string' || !evidence_note.trim() || evidence_note.length > 4000) {
      throw new TypeError('Legacy provider recovery requires an evidence note of at most 4000 characters');
    }

    const resolved = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const turnId of turn_ids) {
        const turn = this.getConversationTurn(turnId);
        if (!turn || turn.resident_id !== resident_id ||
            !['running', 'interrupted'].includes(turn.status) ||
            (turn.dispatch_state || 'unknown') !== 'unknown' ||
            !/backend cancellation could not be confirmed|provider outcome remains uncertain|inference_cancellation_unconfirmed|runtime outcome is uncertain|provider outcome could not be confirmed|cancellation could not be confirmed/i.test(String(turn.error || ''))) {
          throw new Error(`Turn ${turnId} is not an eligible legacy interrupted provider outcome`);
        }
        const attempts = this.listProviderAttempts({ turn_id: turnId, limit: 1 });
        if (attempts.length) {
          throw new Error(`Turn ${turnId} has a provider attempt journal and cannot be included in legacy bulk recovery`);
        }
        const latestReview = this.listProviderRecoveryReviews({ turn_id: turnId, request_id: null }).at(-1) || null;
        if (latestReview?.decision === 'confirmed_provider_idle') {
          throw new Error(`Turn ${turnId} has already been reconciled`);
        }
      }

      const insertReview = this.db.prepare(`
        INSERT INTO house_provider_recovery_reviews
          (id,resident_id,turn_id,request_id,decision,evidence_note,external_reference)
        VALUES (:id,:resident_id,:turn_id,NULL,'confirmed_provider_idle',:evidence_note,NULL)
      `);
      const resolveTurn = this.db.prepare(`
        UPDATE conversation_turns SET status='interrupted',
          error=CASE WHEN error IS NULL OR error='' THEN :reason ELSE error || ' (owner confirmed provider idle)' END,
          dispatch_state='settled',finished_at=COALESCE(finished_at,strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),updated_at=CURRENT_TIMESTAMP
        WHERE id=:id AND status IN ('running','interrupted') AND dispatch_state='unknown'
      `);
      for (const turnId of turn_ids) {
        insertReview.run({
          ':id': createId(),
          ':resident_id': resident_id,
          ':turn_id': turnId,
          ':evidence_note': evidence_note.trim(),
        });
        const update = resolveTurn.run({
          ':reason': evidence_note.trim().slice(0, 1000),
          ':id': turnId,
        });
        if (Number(update.changes) !== 1) {
          throw new Error(`Turn ${turnId} changed while legacy recovery was being recorded`);
        }
        resolved.push(turnId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return resolved.map(turnId => ({
      turn: this.getConversationTurn(turnId),
      review: this.listProviderRecoveryReviews({ turn_id: turnId, request_id: null }).at(-1) || null,
    }));
  }

  resolveConversationTurnProviderIdle(id,evidenceNote) {
    this.db.prepare(`
      UPDATE conversation_turns SET status='interrupted',
        error=CASE WHEN error IS NULL OR error='' THEN :reason ELSE error || ' (owner confirmed provider idle)' END,
        dispatch_state='settled',finished_at=COALESCE(finished_at,strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),updated_at=CURRENT_TIMESTAMP
      WHERE id=:id AND status IN ('running','interrupted')
    `).run({':id':id,':reason':String(evidenceNote||'Provider idle confirmed by owner').slice(0,1000)});
    return this.getConversationTurn(id);
  }

  getInferenceInvocation(requestId) {
    return this.db.prepare('SELECT * FROM inference_invocations WHERE request_id = :request_id')
      .get({ ':request_id': requestId }) || null;
  }

  listInferenceInvocations({ resident_id = null, turn_id = null, provider_id = null, model_id = null, limit = 100, offset = 0 } = {}) {
    const conditions = [];
    const params = {};
    for (const [field, value] of Object.entries({ resident_id, turn_id, provider_id, model_id })) {
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Inference invocation filter ${field} must be a non-empty string`);
      conditions.push(`${field} = :${field}`);
      params[`:${field}`] = value;
    }
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 1000)) : 100;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, offset) : 0;
    return this.db.prepare(`
      SELECT * FROM inference_invocations
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY started_at DESC, rowid DESC LIMIT :limit OFFSET :offset
    `).all({ ...params, ':limit': boundedLimit, ':offset': boundedOffset });
  }

  getInferenceUsageSummary({ resident_id = null, provider_id = null, model_id = null } = {}) {
    const conditions = [];
    const params = {};
    for (const [field, value] of Object.entries({ resident_id, provider_id, model_id })) {
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Inference summary filter ${field} must be a non-empty string`);
      conditions.push(`${field} = :${field}`);
      params[`:${field}`] = value;
    }
    const row = this.db.prepare(`
      SELECT COUNT(*) AS invocation_count,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
        SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_count,
        SUM(CASE WHEN status = 'not_dispatched' THEN 1 ELSE 0 END) AS not_dispatched_count,
        SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
        SUM(total_tokens) AS total_tokens, SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(cache_write_tokens) AS cache_write_tokens, SUM(reasoning_tokens) AS reasoning_tokens,
        AVG(provider_duration_ms) AS average_provider_duration_ms,
        AVG(time_to_first_content_ms) AS average_time_to_first_content_ms,
        AVG(wall_duration_ms) AS average_wall_duration_ms
      FROM inference_invocations ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    `).get(params);
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value ?? 0]));
  }

  // ==================== Durable Conversation Turns ====================

  getConversationTurn(id) {
    const row = this.db.prepare(`
      SELECT turn.*, ${conversationTurnStreamChunkProjection('turn')}
      FROM conversation_turns turn
      WHERE turn.id = :id
    `).get({ ':id': id });
    return mapConversationTurnRow(row);
  }

  listConversationTurns(conversation_id, { limit = 100, offset = 0 } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 1000)) : 100;
    const boundedOffset = Number.isInteger(offset) ? Math.max(0, offset) : 0;
    return this.db.prepare(`
      SELECT turn.*, ${conversationTurnStreamChunkProjection('turn')}
      FROM conversation_turns turn
      WHERE turn.conversation_id = :conversation_id
      ORDER BY turn.created_at DESC, turn.rowid DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':conversation_id': conversation_id,
      ':limit': boundedLimit,
      ':offset': boundedOffset,
    }).map(mapConversationTurnRow);
  }

  listActiveConversationTurns(conversation_id, options = {}) {
    const afterSequence = Number.isSafeInteger(options.after_message_sequence) && options.after_message_sequence >= 0
      ? options.after_message_sequence : null;
    return this.db.prepare(`
      SELECT turn.id, turn.resident_id, turn.conversation_id, turn.user_message_id,
             turn.assistant_message_id, turn.status, turn.error, turn.created_at,
             turn.started_at, turn.finished_at, turn.stream_content, turn.stream_sequence,
             ${conversationTurnStreamChunkProjection('turn')}
      FROM conversation_turns turn
      WHERE turn.conversation_id = :conversation_id AND turn.status IN ('pending', 'running')
        AND (:after_sequence IS NULL OR EXISTS (
          SELECT 1 FROM conversation_messages message
          JOIN house_conversation_message_sequences history ON history.message_id = message.id
          WHERE message.id = turn.user_message_id
            AND message.conversation_id = turn.conversation_id
            AND history.sequence > :after_sequence
        ))
      ORDER BY turn.created_at ASC, turn.rowid ASC
    `).all({ ':conversation_id': conversation_id, ':after_sequence': afterSequence }).map(mapConversationTurnRow);
  }

  listActiveConversationTurnsForResident(residentId) {
    return this.db.prepare(`
      SELECT id, resident_id, conversation_id, user_message_id, status, error
      FROM conversation_turns
      WHERE resident_id = :resident_id AND status IN ('pending', 'running')
      ORDER BY created_at ASC, rowid ASC
    `).all({ ':resident_id': residentId });
  }

  listAllActiveConversationTurns() {
    return this.db.prepare(`
      SELECT id, resident_id, conversation_id, user_message_id, status, error
      FROM conversation_turns
      WHERE status IN ('pending', 'running')
      ORDER BY created_at ASC, rowid ASC
    `).all();
  }

  getConversationTurnByIdempotencyKey(residentId, key) {
    const row = this.db.prepare(`
      SELECT turn.*, ${conversationTurnStreamChunkProjection('turn')}
      FROM conversation_turns turn
      WHERE turn.resident_id = :resident_id AND turn.idempotency_key = :key
    `).get({ ':resident_id': residentId, ':key': key });
    return mapConversationTurnRow(row);
  }

  /**
   * Persist the user message and its turn record in one SQLite transaction.
   * Repeated idempotency keys return the original turn and never create a
   * second user message. Reusing a key for different content is rejected.
   */
  createConversationTurn({ resident_id, conversation_id, idempotency_key, user_message, attachments = [] }) {
    if (!resident_id || !conversation_id || !idempotency_key || !user_message?.id) {
      throw new TypeError('A resident, conversation, idempotency key, and user message ID are required');
    }
    const conversation = this.getConversation(conversation_id);
    if (!conversation || !this.isConversationParticipant(conversation_id, 'resident', resident_id)) {
      throw new Error('Conversation is not shared with the specified resident');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getConversationTurnByIdempotencyKey(resident_id, idempotency_key);
      if (existing) {
        const originalMessage = this.getConversationMessage(existing.user_message_id);
        const existingAttachments = this.db.prepare(`
          SELECT mime_type, byte_size, data
          FROM conversation_message_attachments
          WHERE message_id = :message_id
          ORDER BY created_at ASC, rowid ASC
        `).all({ ':message_id': existing.user_message_id });
        const incomingAttachments = Array.isArray(attachments) ? attachments : [];
        const sameAttachments = existingAttachments.length === incomingAttachments.length &&
          existingAttachments.every((stored, index) => {
            const incoming = incomingAttachments[index];
            if (!incoming || stored.mime_type !== incoming.mime_type ||
                stored.byte_size !== incoming.data?.length) return false;
            return Buffer.compare(Buffer.from(stored.data), Buffer.from(incoming.data)) === 0;
          });
        if (
          existing.conversation_id !== conversation_id ||
          !originalMessage ||
          originalMessage.content !== user_message.content ||
          !sameAttachments
        ) {
          throw new Error('Idempotency key was already used for a different conversation turn or attachment set');
        }
        this.db.exec('COMMIT');
        return { created: false, turn: existing, user_message: originalMessage };
      }
      const currentConversation = this.db.prepare(
        'SELECT archived_at FROM conversations WHERE id = :conversation_id'
      ).get({ ':conversation_id': conversation_id });
      if (!currentConversation || currentConversation.archived_at) {
        throw new Error('Archived conversations are read-only');
      }

      this.db.prepare(`
        INSERT INTO conversation_messages
          (id, conversation_id, role, content, metadata, created_at)
        VALUES (:id, :conversation_id, 'user', :content, :metadata, CURRENT_TIMESTAMP)
      `).run({
        ':id': user_message.id,
        ':conversation_id': conversation_id,
        ':content': user_message.content,
        ':metadata': user_message.metadata
          ? (typeof user_message.metadata === 'string' ? user_message.metadata : JSON.stringify(user_message.metadata))
          : null,
      });

      if (attachments.length) {
        const insertAttachment = this.db.prepare(`
          INSERT INTO conversation_message_attachments
            (id, message_id, mime_type, byte_size, data)
          VALUES (:id, :message_id, :mime_type, :byte_size, :data)
        `);
        for (const attachment of attachments) {
          insertAttachment.run({
            ':id': attachment.id || createId(),
            ':message_id': user_message.id,
            ':mime_type': attachment.mime_type,
            ':byte_size': attachment.data.length,
            ':data': attachment.data,
          });
        }
      }

      this.db.prepare(`
        INSERT INTO conversation_turns
           (id, resident_id, conversation_id, user_message_id, idempotency_key, status, created_at)
         VALUES (:id, :resident_id, :conversation_id, :user_message_id, :idempotency_key, 'pending',
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      `).run({
        ':id': user_message.id,
        ':resident_id': resident_id,
        ':conversation_id': conversation_id,
        ':user_message_id': user_message.id,
        ':idempotency_key': idempotency_key,
      });

      this.db.prepare('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = :id')
        .run({ ':id': conversation_id });

      // Human-authored room messages create metadata-only attention candidates
      // atomically with the durable turn. Resident-authored messages are
      // excluded to prevent resident-to-resident ping-pong and fan-out.
      let messageMetadata = user_message.metadata;
      if (typeof messageMetadata === 'string') {
        try { messageMetadata = JSON.parse(messageMetadata); } catch { messageMetadata = null; }
      }
      const messageSenderKind = messageMetadata?.sender?.kind || null;
      const roomConversation = this.db.prepare(
        'SELECT room_id, kind FROM conversations WHERE id = :conversation_id'
      ).get({ ':conversation_id': conversation_id });
      if (roomConversation?.room_id && roomConversation.kind === 'chat' &&
          messageSenderKind !== 'resident') {
        const messageSequence = Number(this.db.prepare(`
          SELECT sequence FROM house_conversation_message_sequences WHERE message_id = :message_id
        `).get({ ':message_id': user_message.id })?.sequence || 0);
        if (messageSequence > 0) {
          const follows = this.db.prepare(`
            SELECT id, resident_id, after_sequence
            FROM house_room_conversation_follows
            WHERE conversation_id = :conversation_id AND unfollowed_at IS NULL
          `).all({ ':conversation_id': conversation_id });
          const upsertAttention = this.db.prepare(`
            INSERT INTO house_room_conversation_attention
              (follow_id, latest_message_id, latest_message_sequence,
                generation, queued_generation, message_count)
            VALUES (:follow_id, :message_id, :message_sequence, 1, 0, 1)
            ON CONFLICT(follow_id) DO UPDATE SET
              latest_message_id = excluded.latest_message_id,
              latest_message_sequence = excluded.latest_message_sequence,
              generation = house_room_conversation_attention.generation + 1,
              message_count = house_room_conversation_attention.message_count + 1,
              updated_at = CURRENT_TIMESTAMP
          `);
          for (const follow of follows) {
            if (messageSequence <= Number(follow.after_sequence || 0) ||
                !this.isResidentAuthorizedForConversation(follow.resident_id, conversation_id)) continue;
            upsertAttention.run({
              ':follow_id': follow.id, ':message_id': user_message.id,
              ':message_sequence': messageSequence,
            });
          }
        }
      }
      this.db.exec('COMMIT');
      return {
        created: true,
        turn: this.getConversationTurn(user_message.id),
        user_message: this.getConversationMessage(user_message.id),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  startConversationTurn(id) {
    const result = this.db.prepare(`
      UPDATE conversation_turns
      SET status = 'running', started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          updated_at = CURRENT_TIMESTAMP, error = NULL,
          -- Running includes time spent waiting for House admission. Keep the
          -- turn marked as not dispatched until it enters the runtime adapter.
          dispatch_state = 'not_dispatched', last_inference_request_id = NULL
      WHERE id = :id AND status = 'pending'
    `).run({ ':id': id });
    return { started: Number(result.changes) === 1, turn: this.getConversationTurn(id) };
  }

  markConversationTurnRuntimeStarting(id) {
    const result = this.db.prepare(`
      UPDATE conversation_turns
      SET dispatch_state = 'unknown', updated_at = CURRENT_TIMESTAMP
      WHERE id = :id AND status = 'running' AND dispatch_state = 'not_dispatched'
    `).run({ ':id': id });
    return {
      marked: Number(result.changes) === 1,
      turn: this.getConversationTurn(id),
    };
  }

  /** Append one event to the globally ordered House event journal. */
  #appendHouseEvent(event, eventScope) {
    const payload = JSON.stringify(event);
    const inserted = this.db.prepare(`
      INSERT INTO house_runtime_events
        (event_id, turn_id, resident_id, event_scope, conversation_id, event_type, payload)
      VALUES (:event_id, :turn_id, :resident_id, :event_scope, :conversation_id, :event_type, :payload)
      ON CONFLICT(event_id) DO NOTHING
      RETURNING cursor, payload
    `).get({
      ':event_id': event.event_id,
      ':turn_id': event.turn_id ?? null,
      ':resident_id': event.resident_id ?? null,
      ':event_scope': eventScope,
      ':conversation_id': event.conversation_id ?? null,
      ':event_type': event.type,
      ':payload': payload,
    });
    // The common path is one INSERT. Only an idempotent retry needs a lookup
    // to prove that the existing event ID still names the exact same payload.
    const persisted = inserted || this.db.prepare(
      'SELECT cursor, payload FROM house_runtime_events WHERE event_id = :event_id'
    ).get({ ':event_id': event.event_id });
    if (!persisted || persisted.payload !== payload) {
      throw new Error(`Conflicting House event identity: ${event.event_id}`);
    }
    const cursor = Number(persisted.cursor);
    // Retention is deliberately batched; at most 255 rows may sit beyond
    // the 100,000-event replay window between pruning passes.
    if (inserted && cursor > 100_000 && cursor % 256 === 0) {
      this.db.prepare('DELETE FROM house_runtime_events WHERE cursor <= :cutoff')
        .run({ ':cutoff': cursor - 100_000 });
    }
    return cursor;
  }

  appendHouseRuntimeEvent(event) {
    if (!event || typeof event.event_id !== 'string' || typeof event.type !== 'string' ||
        typeof event.resident_id !== 'string' ||
        (event.scope && !['runtime', 'owner'].includes(event.scope))) {
      throw new TypeError('A normalized House runtime event is required');
    }
    return this.#appendHouseEvent(event, 'runtime');
  }

  appendHouseSocialEvent(event) {
    const actor = event?.data?.actor;
    const target = event?.data?.target;
    if (!event || event.scope !== 'social' || typeof event.event_id !== 'string' ||
        typeof event.type !== 'string' || !event.type.startsWith('social.') ||
        event.turn_id !== null || event.resident_id !== null ||
        !actor || !['user', 'resident'].includes(actor.kind) || typeof actor.id !== 'string' ||
        !target || !['user', 'resident'].includes(target.kind) || typeof target.id !== 'string') {
      throw new TypeError('A normalized House Social domain event is required');
    }
    return this.#appendHouseEvent(event, 'social');
  }

  listHouseRuntimeEventsAfter(cursor = 0, limit = 1000) {
    const after = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 5000)) : 1000;
    return this.db.prepare(`
      SELECT cursor, payload FROM house_runtime_events
      WHERE cursor > :cursor ORDER BY cursor ASC LIMIT :limit
    `).all({ ':cursor': after, ':limit': boundedLimit }).map(row => ({
      ...JSON.parse(row.payload), stream_cursor: Number(row.cursor),
    }));
  }

  listHouseIssueRuntimeEventsAfter(cursor = 0, limit = 5000) {
    const after = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 5000)) : 5000;
    return this.db.prepare(`
      SELECT cursor, payload FROM house_runtime_events
      WHERE event_scope = 'runtime'
        AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
        AND cursor > :cursor
        AND json_extract(payload, '$.scope') = 'owner'
        AND json_extract(payload, '$.source.kind') = 'house'
        AND json_extract(payload, '$.source.component') = 'issue_manager'
      ORDER BY cursor ASC
      LIMIT :limit
    `).all({ ':cursor': after, ':limit': boundedLimit }).map(row => ({
      ...JSON.parse(row.payload),
      stream_cursor: Number(row.cursor),
    }));
  }

  getHouseRuntimeEventBounds() {
    const row = this.db.prepare('SELECT MIN(cursor) AS oldest_cursor, MAX(cursor) AS latest_cursor FROM house_runtime_events').get();
    return { oldest_cursor: row.oldest_cursor === null ? null : Number(row.oldest_cursor),
      latest_cursor: row.latest_cursor === null ? 0 : Number(row.latest_cursor) };
  }

  #mapRoleStewardDecision(row) {
    if (!row) return null;
    return {
      id: row.id,
      role_id: row.role_id,
      issue_id: row.issue_id,
      issue_source: row.issue_source || null,
      issue_subsystem: row.issue_subsystem || null,
      issue_title: row.issue_title || null,
      issue_revision: Number(row.issue_revision),
      source_event_ids: JSON.parse(row.source_event_ids_json),
      decision: row.decision,
      rationale: row.rationale,
      authority_basis: row.authority_basis,
      planned_action: row.planned_action,
      review_checkpoint_cursor: Number(row.review_checkpoint_cursor),
      review_checkpoint_revision: Number(row.review_checkpoint_revision),
      verification_status: row.current_verification_status || row.verification_status,
      verification_summary: row.current_verification_status
        ? row.current_verification_summary
        : (row.verification_summary || null),
      verification_event_ids: row.current_verification_event_id
        ? [row.current_verification_event_id]
        : JSON.parse(row.verification_event_ids_json),
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_by_resident_id: row.created_by_resident_id || null,
      created_at: row.created_at,
    };
  }

  getRoleStewardDecisionByInvocation(roleId, turnId, callId) {
    if (![roleId, turnId, callId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT d.*,
        (SELECT v.status FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_status,
        (SELECT v.summary FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_summary,
        (SELECT v.event_id FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_event_id
      FROM house_role_steward_decisions d
      WHERE d.role_id = :role_id
        AND d.originating_turn_id = :turn_id
        AND d.originating_call_id = :call_id
    `).get({ ':role_id': roleId, ':turn_id': turnId, ':call_id': callId });
    return this.#mapRoleStewardDecision(row);
  }

  listRoleStewardDecisions(roleId, { limit = 20, offset = 0, issueId = null } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000 ||
        (issueId !== null && (typeof issueId !== 'string' || !issueId.trim()))) {
      throw new TypeError('Steward decision pagination or issue filter is invalid');
    }
    const rows = this.db.prepare(`
      SELECT d.*,
        (SELECT v.status FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_status,
        (SELECT v.summary FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_summary,
        (SELECT v.event_id FROM house_role_steward_decision_verifications v
          WHERE v.decision_id = d.id ORDER BY v.event_cursor DESC, v.id DESC LIMIT 1)
          AS current_verification_event_id
      FROM house_role_steward_decisions d
      WHERE d.role_id = :role_id
        AND (:issue_id IS NULL OR d.issue_id = :issue_id)
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':role_id': roleId,
      ':issue_id': issueId,
      ':limit': limit,
      ':offset': offset,
    });
    return rows.map(row => this.#mapRoleStewardDecision(row));
  }


  #mapRoleStewardImprovementProposal(row, { includeEvents = true } = {}) {
    if (!row) return null;
    const retrospectiveIds = JSON.parse(row.retrospective_ids_json);
    const result = {
      id: row.id,
      role_id: row.role_id,
      role_slug: row.role_slug || null,
      role_name: row.role_name || null,
      title: row.title,
      category: row.category,
      problem_statement: row.problem_statement,
      proposed_change: row.proposed_change,
      expected_benefit: row.expected_benefit,
      risk_assessment: row.risk_assessment,
      validation_plan: row.validation_plan,
      rollback_plan: row.rollback_plan,
      retrospective_ids: retrospectiveIds,
      status: row.status,
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_by_resident_id: row.created_by_resident_id,
      created_at: row.created_at,
      reviewed_by_owner_id: row.reviewed_by_owner_id || null,
      reviewed_at: row.reviewed_at || null,
      review_note: row.review_note || null,
      version: Number(row.version || 1),
      retrospectives: retrospectiveIds.map(id =>
        this.#mapRoleStewardRetrospective(this.db.prepare(
          'SELECT * FROM house_role_steward_retrospectives WHERE id = :id AND role_id = :role_id',
        ).get({ ':id': id, ':role_id': row.role_id }))
      ).filter(Boolean),
    };
    if (includeEvents) {
      result.events = this.db.prepare(`
        SELECT id, actor_kind, actor_id, event_type, details_json, created_at
        FROM house_role_steward_improvement_events
        WHERE proposal_id = :proposal_id
        ORDER BY created_at ASC, id ASC
      `).all({ ':proposal_id': row.id }).map(event => ({
        id: event.id,
        actor_kind: event.actor_kind,
        actor_id: event.actor_id,
        event_type: event.event_type,
        details: JSON.parse(event.details_json),
        created_at: event.created_at,
      }));
    }
    return result;
  }

  getRoleStewardImprovementProposal(proposalId) {
    if (typeof proposalId !== 'string' || !proposalId.trim()) return null;
    const row = this.db.prepare(`
      SELECT proposal.*, role.slug AS role_slug, role.name AS role_name
      FROM house_role_steward_improvement_proposals proposal
      JOIN house_roles role ON role.id = proposal.role_id
      WHERE proposal.id = :id
    `).get({ ':id': proposalId });
    return this.#mapRoleStewardImprovementProposal(row);
  }

  getRoleStewardImprovementProposalByInvocation(roleId, turnId, callId) {
    if (![roleId, turnId, callId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT proposal.*, role.slug AS role_slug, role.name AS role_name
      FROM house_role_steward_improvement_proposals proposal
      JOIN house_roles role ON role.id = proposal.role_id
      WHERE proposal.role_id = :role_id
        AND proposal.originating_turn_id = :turn_id
        AND proposal.originating_call_id = :call_id
    `).get({ ':role_id': roleId, ':turn_id': turnId, ':call_id': callId });
    return this.#mapRoleStewardImprovementProposal(row);
  }

  listRoleStewardImprovementProposals(roleId, {
    status = 'all', limit = 50, offset = 0,
  } = {}) {
    if (!this.getRole(roleId)) return null;
    const allowedStatuses = new Set([
      'pending_owner_review', 'accepted_for_planning', 'deferred', 'rejected',
    ]);
    if ((status !== 'all' && !allowedStatuses.has(status)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Steward improvement proposal query is invalid');
    }
    const rows = this.db.prepare(`
      SELECT proposal.*, role.slug AS role_slug, role.name AS role_name
      FROM house_role_steward_improvement_proposals proposal
      JOIN house_roles role ON role.id = proposal.role_id
      WHERE proposal.role_id = :role_id AND (:status = 'all' OR proposal.status = :status)
      ORDER BY
        CASE proposal.status WHEN 'pending_owner_review' THEN 0 ELSE 1 END,
        proposal.created_at DESC, proposal.id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':role_id': roleId, ':status': status, ':limit': limit, ':offset': offset,
    });
    return rows.map(row => this.#mapRoleStewardImprovementProposal(row));
  }

  listHouseStewardImprovementProposals({
    status = 'pending_owner_review', limit = 50, offset = 0,
  } = {}) {
    const allowedStatuses = new Set([
      'pending_owner_review', 'accepted_for_planning', 'deferred', 'rejected',
    ]);
    if ((status !== 'all' && !allowedStatuses.has(status)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('House Steward improvement proposal query is invalid');
    }
    const rows = this.db.prepare(`
      SELECT proposal.*, role.slug AS role_slug, role.name AS role_name
      FROM house_role_steward_improvement_proposals proposal
      JOIN house_roles role ON role.id = proposal.role_id
      WHERE (:status = 'all' OR proposal.status = :status)
      ORDER BY
        CASE proposal.status WHEN 'pending_owner_review' THEN 0 ELSE 1 END,
        proposal.created_at DESC, proposal.id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':status': status, ':limit': limit, ':offset': offset });
    return rows.map(row => this.#mapRoleStewardImprovementProposal(row));
  }

  countHouseStewardImprovementProposals({ status = 'pending_owner_review' } = {}) {
    const allowedStatuses = new Set([
      'pending_owner_review', 'accepted_for_planning', 'deferred', 'rejected',
    ]);
    if (status !== 'all' && !allowedStatuses.has(status)) {
      throw new TypeError('House Steward improvement proposal status is invalid');
    }
    return Number(this.db.prepare(`
      SELECT COUNT(*) AS count FROM house_role_steward_improvement_proposals
      WHERE (:status = 'all' OR status = :status)
    `).get({ ':status': status }).count);
  }

  listPendingRoleStewardImprovementProposals({ limit = 100, offset = 0 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Pending Steward improvement proposal pagination is invalid');
    }
    return this.db.prepare(`
      SELECT * FROM house_role_steward_improvement_proposals
      WHERE status = 'pending_owner_review'
      ORDER BY created_at ASC, id ASC
      LIMIT :limit OFFSET :offset
    `).all({ ':limit': limit, ':offset': offset })
      .map(row => this.#mapRoleStewardImprovementProposal(row));
  }

  recordRoleStewardImprovementProposal(roleId, residentId, input = {}) {
    const textFields = [
      ['title', 160], ['problem_statement', 1600], ['proposed_change', 2400],
      ['expected_benefit', 1200], ['risk_assessment', 1600],
      ['validation_plan', 1600], ['rollback_plan', 1200],
    ];
    const values = {};
    for (const [field, max] of textFields) {
      const value = typeof input[field] === 'string' ? input[field].trim() : '';
      if (!value || value.length > max) {
        throw Object.assign(new TypeError(`Improvement proposal ${field} must contain 1 to ${max} characters`), {
          code: 'INVALID_STEWARD_IMPROVEMENT_PROPOSAL',
        });
      }
      values[field] = value;
    }
    const category = input.category;
    const allowedCategories = new Set([
      'reliability', 'observability', 'documentation', 'workflow', 'product', 'other',
    ]);
    const retrospectiveIds = input.retrospective_ids;
    const turnId = input.turn_id;
    const callId = input.call_id;
    if (!allowedCategories.has(category) ||
        !Array.isArray(retrospectiveIds) || retrospectiveIds.length < 1 ||
        retrospectiveIds.length > 5 ||
        retrospectiveIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(retrospectiveIds).size !== retrospectiveIds.length ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('Improvement proposal requires an allowed category, 1–5 exact retrospective IDs, and turn/call provenance'), {
        code: 'INVALID_STEWARD_IMPROVEMENT_PROPOSAL',
      });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (role.current_assignment?.resident_id !== residentId ||
          this.getResident(residentId)?.status !== 'active' ||
          this.isResidentCapabilityEnabled(residentId, 'house_steward') !== true) {
        throw Object.assign(new Error('Only the active, explicitly authorized Steward may propose an improvement'), {
          code: 'STEWARD_HOLDER_REQUIRED',
        });
      }
      const existing = this.getRoleStewardImprovementProposalByInvocation(roleId, turnId, callId);
      if (existing) {
        const same = existing.created_by_resident_id === residentId &&
          existing.title === values.title && existing.category === category &&
          existing.problem_statement === values.problem_statement &&
          existing.proposed_change === values.proposed_change &&
          existing.expected_benefit === values.expected_benefit &&
          existing.risk_assessment === values.risk_assessment &&
          existing.validation_plan === values.validation_plan &&
          existing.rollback_plan === values.rollback_plan &&
          JSON.stringify(existing.retrospective_ids) === JSON.stringify(retrospectiveIds);
        if (!same) throw Object.assign(new Error('This Steward turn/call identity already submitted a different improvement proposal'), {
          code: 'STEWARD_IMPROVEMENT_IDEMPOTENCY_CONFLICT',
        });
        this.db.exec('COMMIT');
        return { ...existing, duplicate: true };
      }
      const retrospectives = retrospectiveIds.map(id => this.db.prepare(`
        SELECT id, role_id FROM house_role_steward_retrospectives
        WHERE id = :id AND role_id = :role_id
      `).get({ ':id': id, ':role_id': roleId }));
      if (retrospectives.some(item => !item)) {
        throw Object.assign(new Error('Every cited retrospective must belong to this exact Steward role'), {
          code: 'STEWARD_IMPROVEMENT_EVIDENCE_INVALID',
        });
      }
      const pendingCount = this.db.prepare(`
        SELECT COUNT(*) AS count FROM house_role_steward_improvement_proposals
        WHERE role_id = :role_id AND status = 'pending_owner_review'
      `).get({ ':role_id': roleId }).count;
      if (pendingCount >= 25) {
        throw Object.assign(new Error('The Steward already has 25 proposals awaiting owner review'), {
          code: 'STEWARD_IMPROVEMENT_QUEUE_FULL',
        });
      }
      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_steward_improvement_proposals (
          id, role_id, title, category, problem_statement, proposed_change,
          expected_benefit, risk_assessment, validation_plan, rollback_plan,
          retrospective_ids_json, status, originating_turn_id, originating_call_id,
          created_by_resident_id, created_at
        ) VALUES (
          :id, :role_id, :title, :category, :problem_statement, :proposed_change,
          :expected_benefit, :risk_assessment, :validation_plan, :rollback_plan,
          :retrospective_ids_json, 'pending_owner_review', :turn_id, :call_id,
          :resident_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id, ':role_id': roleId, ...Object.fromEntries(
          Object.entries(values).map(([key, value]) => [`:${key}`, value])
        ),
        ':category': category,
        ':retrospective_ids_json': JSON.stringify(retrospectiveIds),
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
      });
      this.db.prepare(`
        INSERT INTO house_role_steward_improvement_events
          (id, proposal_id, actor_kind, actor_id, event_type, details_json)
        VALUES (:id, :proposal_id, 'resident', :actor_id, 'submitted', :details)
      `).run({
        ':id': createId(),
        ':proposal_id': id,
        ':actor_id': residentId,
        ':details': JSON.stringify({
          retrospective_ids: retrospectiveIds,
          category,
          title: values.title,
        }),
      });
      const saved = this.getRoleStewardImprovementProposal(id);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  reviewRoleStewardImprovementProposal(proposalId, ownerId, decision, note = '') {
    if (typeof proposalId !== 'string' || !proposalId.trim() ||
        typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 200 ||
        !['accept_for_planning', 'defer', 'reject'].includes(decision) ||
        typeof note !== 'string' || note.trim().length > 1200) {
      throw Object.assign(new TypeError('A valid owner review decision and bounded note are required'), {
        code: 'INVALID_STEWARD_IMPROVEMENT_REVIEW',
      });
    }
    const status = decision === 'accept_for_planning' ? 'accepted_for_planning'
      : decision === 'defer' ? 'deferred' : 'rejected';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const proposal = this.getRoleStewardImprovementProposal(proposalId);
      if (!proposal) throw Object.assign(new Error('Steward improvement proposal not found'), {
        code: 'STEWARD_IMPROVEMENT_NOT_FOUND',
      });
      if (proposal.status !== 'pending_owner_review') {
        if (proposal.reviewed_by_owner_id === ownerId &&
            proposal.status === status && (proposal.review_note || '') === note.trim()) {
          this.db.exec('COMMIT');
          return { ...proposal, duplicate: true };
        }
        throw Object.assign(new Error('This proposal has already received an owner decision'), {
          code: 'STEWARD_IMPROVEMENT_ALREADY_REVIEWED',
        });
      }
      const now = new Date().toISOString();
      const changed = this.db.prepare(`
        UPDATE house_role_steward_improvement_proposals
        SET status = :status, reviewed_by_owner_id = :owner_id,
            reviewed_at = :reviewed_at, review_note = :note, version = version + 1
        WHERE id = :id AND status = 'pending_owner_review' AND version = :version
      `).run({
        ':status': status,
        ':owner_id': ownerId,
        ':reviewed_at': now,
        ':note': note.trim() || null,
        ':id': proposalId,
        ':version': proposal.version,
      });
      if (Number(changed.changes) !== 1) {
        throw Object.assign(new Error('Proposal changed during review; reload before deciding'), {
          code: 'STEWARD_IMPROVEMENT_REVIEW_CONFLICT',
        });
      }
      this.db.prepare(`
        INSERT INTO house_role_steward_improvement_events
          (id, proposal_id, actor_kind, actor_id, event_type, details_json, created_at)
        VALUES (:id, :proposal_id, 'owner', :actor_id, :event_type, :details, :created_at)
      `).run({
        ':id': createId(),
        ':proposal_id': proposalId,
        ':actor_id': ownerId,
        ':event_type': status,
        ':details': JSON.stringify({ decision, status, note: note.trim() || null }),
        ':created_at': now,
      });
      const saved = this.getRoleStewardImprovementProposal(proposalId);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #mapRoleStewardRetrospective(row) {
    if (!row) return null;
    return {
      id: row.id,
      role_id: row.role_id,
      decision_id: row.decision_id,
      verification_id: row.verification_id,
      issue_id: row.issue_id,
      outcome: row.outcome,
      summary: row.summary,
      lesson: row.lesson,
      follow_up: row.follow_up,
      supporting_event_ids: JSON.parse(row.supporting_event_ids_json),
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_by_resident_id: row.created_by_resident_id || null,
      created_at: row.created_at,
    };
  }

  getRoleStewardRetrospectiveByVerification(roleId, verificationId) {
    if (typeof roleId !== 'string' || !roleId.trim() ||
        typeof verificationId !== 'string' || !verificationId.trim()) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_retrospectives
      WHERE role_id = :role_id AND verification_id = :verification_id
    `).get({ ':role_id': roleId, ':verification_id': verificationId });
    return this.#mapRoleStewardRetrospective(row);
  }

  getRoleStewardRetrospectiveByInvocation(roleId, turnId, callId) {
    if (![roleId, turnId, callId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_retrospectives
      WHERE role_id = :role_id
        AND originating_turn_id = :turn_id
        AND originating_call_id = :call_id
    `).get({ ':role_id': roleId, ':turn_id': turnId, ':call_id': callId });
    return this.#mapRoleStewardRetrospective(row);
  }

  listRoleStewardRetrospectives(roleId, { limit = 20, offset = 0, decisionId = null } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000 ||
        (decisionId !== null && (typeof decisionId !== 'string' || !decisionId.trim()))) {
      throw new TypeError('Steward retrospective pagination or decision filter is invalid');
    }
    const rows = this.db.prepare(`
      SELECT * FROM house_role_steward_retrospectives
      WHERE role_id = :role_id
        AND (:decision_id IS NULL OR decision_id = :decision_id)
      ORDER BY created_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':role_id': roleId,
      ':decision_id': decisionId,
      ':limit': limit,
      ':offset': offset,
    });
    return rows.map(row => this.#mapRoleStewardRetrospective(row));
  }

  listRoleStewardDecisionPrecedents(roleId, {
    source, subsystem, excludeIssueId = null, limit = 3,
  } = {}) {
    if (!this.getRole(roleId)) return null;
    if (typeof source !== 'string' || !source.trim() || source.length > 120 ||
        typeof subsystem !== 'string' || !subsystem.trim() || subsystem.length > 120 ||
        (excludeIssueId !== null &&
          (typeof excludeIssueId !== 'string' || !excludeIssueId.trim())) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
      throw new TypeError('Steward precedent lookup requires exact bounded source and subsystem values');
    }
    const rows = this.db.prepare(`
      SELECT
        d.id AS decision_id,
        d.issue_id,
        d.issue_source,
        d.issue_subsystem,
        d.issue_title,
        d.issue_revision,
        d.decision,
        d.rationale,
        d.planned_action,
        v.id AS verification_id,
        v.status AS outcome,
        v.summary AS verification_summary,
        v.event_id AS verification_event_id,
        v.event_cursor AS verification_event_cursor,
        r.id AS retrospective_id,
        r.summary AS retrospective_summary,
        r.lesson,
        r.follow_up,
        r.supporting_event_ids_json,
        r.created_at AS retrospective_created_at
      FROM house_role_steward_decisions d
      JOIN house_role_steward_decision_verifications v
        ON v.id = (
          SELECT latest.id
          FROM house_role_steward_decision_verifications latest
          WHERE latest.decision_id = d.id
          ORDER BY latest.event_cursor DESC, latest.id DESC
          LIMIT 1
        )
      JOIN house_role_steward_retrospectives r
        ON r.verification_id = v.id AND r.role_id = d.role_id
      WHERE d.role_id = :role_id
        AND d.issue_source = :source
        AND d.issue_subsystem = :subsystem
        AND (:exclude_issue_id IS NULL OR d.issue_id <> :exclude_issue_id)
        AND v.status IN ('verified','failed','inconclusive')
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT :limit
    `).all({
      ':role_id': roleId,
      ':source': source.trim(),
      ':subsystem': subsystem.trim(),
      ':exclude_issue_id': excludeIssueId,
      ':limit': limit,
    });
    return rows.map(row => ({
      decision_id: row.decision_id,
      issue_id: row.issue_id,
      issue_source: row.issue_source,
      issue_subsystem: row.issue_subsystem,
      issue_title: row.issue_title || null,
      issue_revision: Number(row.issue_revision),
      decision: row.decision,
      rationale: row.rationale,
      planned_action: row.planned_action,
      verification_id: row.verification_id,
      outcome: row.outcome,
      verification_summary: row.verification_summary,
      verification_event_id: row.verification_event_id,
      verification_event_cursor: Number(row.verification_event_cursor),
      retrospective_id: row.retrospective_id,
      retrospective_summary: row.retrospective_summary,
      lesson: row.lesson,
      follow_up: row.follow_up,
      supporting_event_ids: JSON.parse(row.supporting_event_ids_json),
      retrospective_created_at: row.retrospective_created_at,
      match_basis: 'same_source_and_subsystem',
    }));
  }

  listRoleStewardRetrospectiveCandidates(roleId, { limit = 100 } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError('Steward retrospective candidate limit is invalid');
    }
    const checkpoint = this.getRoleReviewCheckpoint(roleId);
    if (!checkpoint || checkpoint.reviewed_through_cursor < 1) return [];
    return this.db.prepare(`
      SELECT
        d.id AS decision_id,
        d.role_id,
        d.issue_id,
        d.issue_source,
        d.issue_subsystem,
        d.issue_title,
        v.id AS verification_id,
        v.status AS outcome,
        v.event_id AS verification_event_id,
        v.event_cursor AS verification_event_cursor
      FROM house_role_steward_decisions d
      JOIN house_role_steward_decision_verifications v
        ON v.id = (
          SELECT latest.id
          FROM house_role_steward_decision_verifications latest
          WHERE latest.decision_id = d.id
          ORDER BY latest.event_cursor DESC, latest.id DESC
          LIMIT 1
        )
      LEFT JOIN house_role_steward_retrospectives r
        ON r.verification_id = v.id
      WHERE d.role_id = :role_id
        AND v.status IN ('verified','failed','inconclusive')
        AND v.event_cursor <= :reviewed_through_cursor
        AND r.id IS NULL
      ORDER BY v.event_cursor ASC, v.id ASC
      LIMIT :limit
    `).all({
      ':role_id': roleId,
      ':reviewed_through_cursor': checkpoint.reviewed_through_cursor,
      ':limit': limit,
    }).map(row => ({
      decision_id: row.decision_id,
      role_id: row.role_id,
      issue_id: row.issue_id,
      issue_source: row.issue_source || null,
      issue_subsystem: row.issue_subsystem || null,
      issue_title: row.issue_title || null,
      verification_id: row.verification_id,
      outcome: row.outcome,
      verification_event_id: row.verification_event_id,
      verification_event_cursor: Number(row.verification_event_cursor),
    }));
  }

  recordRoleStewardRetrospective(roleId, residentId, input = {}) {
    const decisionId = input.decision_id;
    const verificationId = input.verification_id;
    const outcome = input.outcome;
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    const lesson = typeof input.lesson === 'string' ? input.lesson.trim() : '';
    const followUp = typeof input.follow_up === 'string' ? input.follow_up.trim() : '';
    const supportingEventIds = input.supporting_event_ids;
    const turnId = input.turn_id;
    const callId = input.call_id;
    if (typeof roleId !== 'string' || !roleId.trim() ||
        typeof residentId !== 'string' || !residentId.trim() ||
        typeof decisionId !== 'string' || !decisionId.trim() ||
        typeof verificationId !== 'string' || !verificationId.trim() ||
        !['verified','failed','inconclusive'].includes(outcome) ||
        !summary || summary.length > 1600 ||
        !lesson || lesson.length > 2400 ||
        !followUp || followUp.length > 1200 ||
        !Array.isArray(supportingEventIds) || supportingEventIds.length < 1 ||
        supportingEventIds.length > 10 ||
        supportingEventIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(supportingEventIds).size !== supportingEventIds.length ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('A bounded Steward retrospective with exact verification and turn/call provenance is required'), {
        code: 'INVALID_STEWARD_RETROSPECTIVE',
      });
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (role.current_assignment?.resident_id !== residentId ||
          this.getResident(residentId)?.status !== 'active' ||
          this.isResidentCapabilityEnabled(residentId, 'house_steward') !== true) {
        throw Object.assign(new Error('Only the active, explicitly authorized Steward may record a retrospective'), {
          code: 'STEWARD_HOLDER_REQUIRED',
        });
      }

      const prior = this.getRoleStewardRetrospectiveByInvocation(roleId, turnId, callId);
      if (prior) {
        const same = prior.created_by_resident_id === residentId &&
          prior.decision_id === decisionId &&
          prior.verification_id === verificationId &&
          prior.outcome === outcome &&
          prior.summary === summary &&
          prior.lesson === lesson &&
          prior.follow_up === followUp &&
          JSON.stringify(prior.supporting_event_ids) === JSON.stringify(supportingEventIds);
        if (!same) {
          throw Object.assign(new Error('This Steward turn/call identity already records a different retrospective'), {
            code: 'STEWARD_RETROSPECTIVE_IDEMPOTENCY_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return { ...prior, duplicate: true };
      }

      const decision = this.db.prepare(`
        SELECT * FROM house_role_steward_decisions
        WHERE id = :decision_id AND role_id = :role_id
      `).get({ ':decision_id': decisionId, ':role_id': roleId });
      const verification = this.db.prepare(`
        SELECT * FROM house_role_steward_decision_verifications
        WHERE id = :verification_id AND decision_id = :decision_id AND role_id = :role_id
      `).get({
        ':verification_id': verificationId,
        ':decision_id': decisionId,
        ':role_id': roleId,
      });
      if (!decision || !verification ||
          !['verified','failed','inconclusive'].includes(verification.status) ||
          verification.status !== outcome) {
        throw Object.assign(new Error('Retrospective must reference this Steward role\'s exact completed canonical verification'), {
          code: 'STEWARD_RETROSPECTIVE_VERIFICATION_REQUIRED',
        });
      }
      const latest = this.db.prepare(`
        SELECT id FROM house_role_steward_decision_verifications
        WHERE decision_id = :decision_id
        ORDER BY event_cursor DESC, id DESC LIMIT 1
      `).get({ ':decision_id': decisionId });
      if (latest?.id !== verificationId) {
        throw Object.assign(new Error('A newer canonical verification exists; review it before writing a retrospective'), {
          code: 'STEWARD_RETROSPECTIVE_VERIFICATION_STALE',
        });
      }
      const checkpoint = this.getRoleReviewCheckpoint(roleId);
      if (!checkpoint || checkpoint.reviewed_through_cursor < Number(verification.event_cursor)) {
        throw Object.assign(new Error('The Steward must review through the verification event before recording a retrospective'), {
          code: 'STEWARD_RETROSPECTIVE_REVIEW_REQUIRED',
        });
      }
      const validEvidence = new Set([
        ...JSON.parse(decision.source_event_ids_json),
        verification.event_id,
      ]);
      if (!supportingEventIds.includes(verification.event_id) ||
          supportingEventIds.some(id => !validEvidence.has(id))) {
        throw Object.assign(new Error('Retrospective evidence must cite the exact verification event and only the decision\'s reviewed canonical issue events'), {
          code: 'STEWARD_RETROSPECTIVE_EVIDENCE_INVALID',
        });
      }
      const existing = this.getRoleStewardRetrospectiveByVerification(roleId, verificationId);
      if (existing) {
        throw Object.assign(new Error('This exact verification already has an immutable Steward retrospective'), {
          code: 'STEWARD_RETROSPECTIVE_EXISTS',
        });
      }

      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_steward_retrospectives (
          id, role_id, decision_id, verification_id, issue_id, outcome,
          summary, lesson, follow_up, supporting_event_ids_json,
          originating_turn_id, originating_call_id, created_by_resident_id, created_at
        ) VALUES (
          :id, :role_id, :decision_id, :verification_id, :issue_id, :outcome,
          :summary, :lesson, :follow_up, :supporting_event_ids_json,
          :turn_id, :call_id, :resident_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':role_id': roleId,
        ':decision_id': decisionId,
        ':verification_id': verificationId,
        ':issue_id': decision.issue_id,
        ':outcome': outcome,
        ':summary': summary,
        ':lesson': lesson,
        ':follow_up': followUp,
        ':supporting_event_ids_json': JSON.stringify(supportingEventIds),
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
      });
      const saved = this.getRoleStewardRetrospectiveByVerification(roleId, verificationId);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #mapRoleStewardDoctorConsultation(row) {
    if (!row) return null;
    return {
      id: row.id,
      steward_role_id: row.steward_role_id,
      doctor_role_id: row.doctor_role_id,
      decision_id: row.decision_id,
      issue_id: row.issue_id,
      issue_revision: Number(row.issue_revision),
      question: row.question,
      source_event_ids: JSON.parse(row.source_event_ids_json),
      case_packet: JSON.parse(row.case_packet_json),
      case_packet_sha256: row.case_packet_sha256,
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_by_resident_id: row.created_by_resident_id || null,
      created_at: row.created_at,
      response: this.getRoleDoctorConsultationResponse(row.id, row.doctor_role_id),
    };
  }

  #mapRoleDoctorConsultationResponse(row) {
    if (!row) return null;
    return {
      id: row.id,
      consultation_id: row.consultation_id,
      doctor_role_id: row.doctor_role_id,
      responded_by_resident_id: row.responded_by_resident_id || null,
      response_type: row.response_type,
      assessment: row.assessment,
      recommendation: row.recommendation || null,
      confidence: row.confidence,
      evidence_event_ids: JSON.parse(row.evidence_event_ids_json),
      risk_notes: JSON.parse(row.risk_notes_json),
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_at: row.created_at,
    };
  }

  getRoleStewardDoctorConsultationByInvocation(stewardRoleId, turnId, callId) {
    if (![stewardRoleId, turnId, callId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_doctor_consultations
      WHERE steward_role_id = :role_id
        AND originating_turn_id = :turn_id
        AND originating_call_id = :call_id
    `).get({ ':role_id': stewardRoleId, ':turn_id': turnId, ':call_id': callId });
    return this.#mapRoleStewardDoctorConsultation(row);
  }

  getRoleStewardDoctorConsultationByDecision(stewardRoleId, decisionId) {
    if (typeof stewardRoleId !== 'string' || !stewardRoleId.trim() ||
        typeof decisionId !== 'string' || !decisionId.trim()) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_doctor_consultations
      WHERE steward_role_id = :role_id AND decision_id = :decision_id
    `).get({ ':role_id': stewardRoleId, ':decision_id': decisionId });
    return this.#mapRoleStewardDoctorConsultation(row);
  }

  getRoleStewardDoctorConsultation(consultationId, stewardRoleId) {
    if (typeof consultationId !== 'string' || !consultationId.trim() ||
        typeof stewardRoleId !== 'string' || !stewardRoleId.trim()) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_doctor_consultations
      WHERE id = :id AND steward_role_id = :role_id
    `).get({ ':id': consultationId, ':role_id': stewardRoleId });
    return this.#mapRoleStewardDoctorConsultation(row);
  }

  getRoleDoctorConsultation(consultationId, doctorRoleId) {
    if (typeof consultationId !== 'string' || !consultationId.trim() ||
        typeof doctorRoleId !== 'string' || !doctorRoleId.trim()) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_doctor_consultations
      WHERE id = :id AND doctor_role_id = :role_id
    `).get({ ':id': consultationId, ':role_id': doctorRoleId });
    return this.#mapRoleStewardDoctorConsultation(row);
  }

  listRoleStewardDoctorConsultations(stewardRoleId, { limit = 20, offset = 0 } = {}) {
    if (!this.getRole(stewardRoleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Steward Doctor consultation pagination is invalid');
    }
    const rows = this.db.prepare(`
      SELECT * FROM house_role_steward_doctor_consultations
      WHERE steward_role_id = :role_id
      ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset
    `).all({ ':role_id': stewardRoleId, ':limit': limit, ':offset': offset });
    return rows.map(row => this.#mapRoleStewardDoctorConsultation(row));
  }

  listRoleDoctorConsultations(doctorRoleId, { limit = 20, offset = 0, status = 'pending' } = {}) {
    if (!this.getRole(doctorRoleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000 ||
        !['pending', 'answered', 'all'].includes(status)) {
      throw new TypeError('Doctor consultation pagination or status is invalid');
    }
    const rows = this.db.prepare(`
      SELECT c.*
      FROM house_role_steward_doctor_consultations c
      LEFT JOIN house_role_doctor_consultation_responses r ON r.consultation_id = c.id
      WHERE c.doctor_role_id = :role_id
        AND (:status = 'all' OR
          (:status = 'pending' AND r.id IS NULL) OR
          (:status = 'answered' AND r.id IS NOT NULL))
      ORDER BY c.created_at DESC, c.id DESC LIMIT :limit OFFSET :offset
    `).all({ ':role_id': doctorRoleId, ':status': status, ':limit': limit, ':offset': offset });
    return rows.map(row => this.#mapRoleStewardDoctorConsultation(row));
  }

  getRoleDoctorConsultationResponse(consultationId, doctorRoleId) {
    if (typeof consultationId !== 'string' || !consultationId.trim() ||
        typeof doctorRoleId !== 'string' || !doctorRoleId.trim()) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_doctor_consultation_responses
      WHERE consultation_id = :consultation_id AND doctor_role_id = :doctor_role_id
    `).get({ ':consultation_id': consultationId, ':doctor_role_id': doctorRoleId });
    return this.#mapRoleDoctorConsultationResponse(row);
  }

  recordRoleStewardDoctorConsultation(stewardRoleId, residentId, input = {}) {
    const decisionId = input.decision_id;
    const doctorRoleId = input.doctor_role_id;
    const question = typeof input.question === 'string' ? input.question.trim() : '';
    const turnId = input.turn_id;
    const callId = input.call_id;
    if (typeof stewardRoleId !== 'string' || !stewardRoleId.trim() ||
        typeof residentId !== 'string' || !residentId.trim() ||
        typeof decisionId !== 'string' || !decisionId.trim() ||
        typeof doctorRoleId !== 'string' || !doctorRoleId.trim() ||
        !question || question.length > 1200 ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('A bounded Doctor consultation request with exact Steward turn/call provenance is required'), {
        code: 'INVALID_STEWARD_DOCTOR_CONSULTATION',
      });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stewardRole = this.getRole(stewardRoleId);
      if (!stewardRole || stewardRole.status !== 'active' ||
          !['steward', 'house-steward'].includes(stewardRole.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (stewardRole.current_assignment?.resident_id !== residentId ||
          this.getResident(residentId)?.status !== 'active') {
        throw Object.assign(new Error('Only the active Steward holder may request Doctor consultation'), {
          code: 'STEWARD_HOLDER_REQUIRED',
        });
      }
      const doctorRole = this.getRole(doctorRoleId);
      const doctorResidentId = doctorRole?.current_assignment?.resident_id;
      if (!doctorRole || doctorRole.status !== 'active' ||
          !['doctor', 'house-doctor'].includes(doctorRole.slug) ||
          !doctorResidentId || doctorResidentId === residentId ||
          this.getResident(doctorResidentId)?.status !== 'active' ||
          this.isResidentCapabilityEnabled(doctorResidentId, 'house_doctor') !== true) {
        throw Object.assign(new Error('An active, separately appointed Doctor with the explicit house_doctor grant is required'), {
          code: 'DOCTOR_HOLDER_REQUIRED',
        });
      }

      const prior = this.getRoleStewardDoctorConsultationByInvocation(stewardRoleId, turnId, callId);
      if (prior) {
        if (prior.created_by_resident_id !== residentId ||
            prior.decision_id !== decisionId ||
            prior.doctor_role_id !== doctorRoleId ||
            prior.question !== question) {
          throw Object.assign(new Error('This Steward turn/call identity already records a different Doctor consultation'), {
            code: 'STEWARD_DOCTOR_CONSULTATION_IDEMPOTENCY_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return { ...prior, duplicate: true };
      }

      const decisionRow = this.db.prepare(`
        SELECT * FROM house_role_steward_decisions
        WHERE id = :id AND role_id = :role_id
      `).get({ ':id': decisionId, ':role_id': stewardRoleId });
      if (!decisionRow || decisionRow.decision !== 'request_doctor_review') {
        throw Object.assign(new Error('Doctor consultation must reference this Steward role\'s exact request_doctor_review decision'), {
          code: 'STEWARD_DOCTOR_DECISION_REQUIRED',
        });
      }
      const existingForDecision = this.db.prepare(`
        SELECT id FROM house_role_steward_doctor_consultations
        WHERE decision_id = :decision_id
      `).get({ ':decision_id': decisionId });
      if (existingForDecision) {
        throw Object.assign(new Error('This Steward decision already has a Doctor consultation; record a new decision for another review'), {
          code: 'STEWARD_DOCTOR_CONSULTATION_EXISTS',
        });
      }

      const sourceEventIds = JSON.parse(decisionRow.source_event_ids_json);
      const sourceRows = this.db.prepare(`
        SELECT cursor, event_id, event_scope, event_type, payload
        FROM house_runtime_events
        WHERE event_id IN (${sourceEventIds.map(() => '?').join(',')})
        ORDER BY cursor ASC
      `).all(...sourceEventIds);
      if (sourceRows.length !== sourceEventIds.length) {
        throw Object.assign(new Error('The canonical evidence for this Doctor consultation is no longer available'), {
          code: 'STEWARD_DOCTOR_EVIDENCE_MISSING',
        });
      }
      const sourceEvents = sourceRows.map(row => ({
        cursor: Number(row.cursor),
        event_id: row.event_id,
        event_scope: row.event_scope,
        event_type: row.event_type,
        payload: JSON.parse(row.payload),
      }));
      const validEvents = sourceEvents.every(event =>
        event.event_scope === 'runtime' &&
        ['house.issue.opened', 'house.issue.updated', 'house.issue.resolved'].includes(event.event_type) &&
        event.payload?.type === event.event_type &&
        event.payload?.event_id === event.event_id &&
        event.payload?.data?.issue?.issue_id === decisionRow.issue_id &&
        Number.isSafeInteger(Number(event.payload?.data?.issue?.revision))
      );
      const latestIssueRow = this.db.prepare(`
        SELECT cursor, event_id, payload FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
        ORDER BY cursor DESC LIMIT 1
      `).get({ ':issue_id': decisionRow.issue_id });
      const latestIssue = latestIssueRow ? JSON.parse(latestIssueRow.payload) : null;
      if (!validEvents || !latestIssueRow ||
          !sourceEventIds.includes(latestIssueRow.event_id) ||
          Number(latestIssue?.data?.issue?.revision) !== Number(decisionRow.issue_revision)) {
        throw Object.assign(new Error('Doctor consultation requires the exact current canonical issue revision cited by the reviewed Steward decision'), {
          code: 'STEWARD_DOCTOR_EVIDENCE_STALE',
        });
      }

      const boundedText = (value, max) => typeof value === 'string' && value.trim()
        ? value.trim().slice(0, max) : null;
      const projectIssue = issue => ({
        issue_id: issue.issue_id,
        revision: Number(issue.revision),
        title: boundedText(issue.title, 240),
        summary: boundedText(issue.summary, 1200),
        status: boundedText(issue.status, 80),
        observed_status: boundedText(issue.observed_status, 80),
        severity: boundedText(issue.severity, 40),
        owner_action_required: issue.owner_action_required === true,
        owner_action: boundedText(issue.owner_action, 700),
        first_seen_at: boundedText(issue.first_seen_at, 80),
        last_seen_at: boundedText(issue.last_seen_at, 80),
        last_updated_at: boundedText(issue.last_updated_at, 80),
      });
      const precedentRecords = decisionRow.issue_source && decisionRow.issue_subsystem
        ? (this.listRoleStewardDecisionPrecedents(stewardRoleId, {
            source: decisionRow.issue_source,
            subsystem: decisionRow.issue_subsystem,
            excludeIssueId: decisionRow.issue_id,
            limit: 3,
          }) || [])
        : [];
      const packet = {
        schema_version: 1,
        scope: 'house_operational_issue',
        privacy_boundary: 'This packet contains bounded House operational issue metadata, the linked Steward decision, and at most three same-source-and-subsystem institutional precedents. It excludes resident conversations, messages, memories, prompts, personal files, attachments, Social content, raw logs, and stack traces.',
        question,
        issue: projectIssue(latestIssue.data.issue),
        decision: {
          decision: decisionRow.decision,
          rationale: boundedText(decisionRow.rationale, 2000),
          authority_basis: boundedText(decisionRow.authority_basis, 1000),
          planned_action: boundedText(decisionRow.planned_action, 1200),
        },
        evidence: sourceEvents.map(event => ({
          event_id: event.event_id,
          event_type: event.event_type,
          occurred_at: boundedText(event.payload.timestamp, 80),
          issue: projectIssue(event.payload.data.issue),
        })),
        precedents: precedentRecords.map(precedent => ({
          match_basis: precedent.match_basis,
          issue_id: precedent.issue_id,
          issue_title: (precedent.issue_title || 'Untitled prior issue').slice(0, 240),
          issue_revision: precedent.issue_revision,
          decision: precedent.decision,
          rationale: (precedent.rationale || '').slice(0, 1200),
          planned_action: (precedent.planned_action || '').slice(0, 700),
          outcome: precedent.outcome,
          verification_summary: (precedent.verification_summary || '').slice(0, 700),
          verification_event_id: precedent.verification_event_id,
          retrospective_summary: (precedent.retrospective_summary || '').slice(0, 700),
          lesson: (precedent.lesson || '').slice(0, 900),
          follow_up: (precedent.follow_up || '').slice(0, 500),
          supporting_event_ids: precedent.supporting_event_ids.slice(0, 10),
        })),
      };
      const packetJson = JSON.stringify(packet);
      if (packetJson.length > 20000) {
        throw Object.assign(new Error('The bounded Doctor consultation packet exceeds its storage limit'), {
          code: 'STEWARD_DOCTOR_PACKET_TOO_LARGE',
        });
      }
      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_steward_doctor_consultations (
          id, steward_role_id, doctor_role_id, decision_id, issue_id, issue_revision,
          question, source_event_ids_json, case_packet_json, case_packet_sha256,
          originating_turn_id, originating_call_id, created_by_resident_id, created_at
        ) VALUES (
          :id, :steward_role_id, :doctor_role_id, :decision_id, :issue_id, :issue_revision,
          :question, :source_event_ids_json, :case_packet_json, :case_packet_sha256,
          :turn_id, :call_id, :resident_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':steward_role_id': stewardRoleId,
        ':doctor_role_id': doctorRoleId,
        ':decision_id': decisionId,
        ':issue_id': decisionRow.issue_id,
        ':issue_revision': Number(decisionRow.issue_revision),
        ':question': question,
        ':source_event_ids_json': JSON.stringify(sourceEventIds),
        ':case_packet_json': packetJson,
        ':case_packet_sha256': createHash('sha256').update(packetJson).digest('hex'),
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
      });
      const saved = this.getRoleStewardDoctorConsultationByInvocation(stewardRoleId, turnId, callId);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordRoleDoctorConsultationResponse(doctorRoleId, residentId, input = {}) {
    const consultationId = input.consultation_id;
    const responseType = input.response_type;
    const assessment = typeof input.assessment === 'string' ? input.assessment.trim() : '';
    const recommendation = typeof input.recommendation === 'string' ? input.recommendation.trim() : '';
    const confidence = input.confidence;
    const evidenceEventIds = input.evidence_event_ids ?? [];
    const riskNotes = input.risk_notes ?? [];
    const turnId = input.turn_id;
    const callId = input.call_id;
    const allowedTypes = new Set(['recommendation', 'challenge', 'needs_more_evidence', 'declined']);
    if (typeof doctorRoleId !== 'string' || !doctorRoleId.trim() ||
        typeof residentId !== 'string' || !residentId.trim() ||
        typeof consultationId !== 'string' || !consultationId.trim() ||
        !allowedTypes.has(responseType) ||
        !assessment || assessment.length > 2000 ||
        recommendation.length > 2000 ||
        !['low', 'medium', 'high', 'unknown'].includes(confidence) ||
        !Array.isArray(evidenceEventIds) || evidenceEventIds.length > 8 ||
        evidenceEventIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(evidenceEventIds).size !== evidenceEventIds.length ||
        !Array.isArray(riskNotes) || riskNotes.length > 8 ||
        riskNotes.some(note => typeof note !== 'string' || !note.trim() || note.length > 500) ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('A bounded Doctor consultation response with exact turn/call provenance is required'), {
        code: 'INVALID_DOCTOR_CONSULTATION_RESPONSE',
      });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const doctorRole = this.getRole(doctorRoleId);
      if (!doctorRole || doctorRole.status !== 'active' ||
          !['doctor', 'house-doctor'].includes(doctorRole.slug) ||
          doctorRole.current_assignment?.resident_id !== residentId ||
          this.getResident(residentId)?.status !== 'active' ||
          this.isResidentCapabilityEnabled(residentId, 'house_doctor') !== true) {
        throw Object.assign(new Error('Only the active, explicitly authorized Doctor role holder may respond'), {
          code: 'DOCTOR_HOLDER_REQUIRED',
        });
      }
      const priorByInvocation = this.db.prepare(`
        SELECT * FROM house_role_doctor_consultation_responses
        WHERE doctor_role_id = :role_id
          AND originating_turn_id = :turn_id
          AND originating_call_id = :call_id
      `).get({ ':role_id': doctorRoleId, ':turn_id': turnId, ':call_id': callId });
      if (priorByInvocation) {
        const prior = this.#mapRoleDoctorConsultationResponse(priorByInvocation);
        const same = prior.consultation_id === consultationId &&
          prior.responded_by_resident_id === residentId &&
          prior.response_type === responseType &&
          prior.assessment === assessment &&
          prior.recommendation === (recommendation || null) &&
          prior.confidence === confidence &&
          JSON.stringify(prior.evidence_event_ids) === JSON.stringify(evidenceEventIds) &&
          JSON.stringify(prior.risk_notes) === JSON.stringify(riskNotes);
        if (!same) {
          throw Object.assign(new Error('This Doctor turn/call identity already records a different consultation response'), {
            code: 'DOCTOR_CONSULTATION_RESPONSE_IDEMPOTENCY_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return { ...prior, duplicate: true };
      }
      const consultationRow = this.db.prepare(`
        SELECT * FROM house_role_steward_doctor_consultations
        WHERE id = :id AND doctor_role_id = :role_id
      `).get({ ':id': consultationId, ':role_id': doctorRoleId });
      if (!consultationRow) {
        throw Object.assign(new Error('Doctor consultation not found for this role'), {
          code: 'DOCTOR_CONSULTATION_NOT_FOUND',
        });
      }
      const packet = JSON.parse(consultationRow.case_packet_json);
      const allowedEvidence = new Set([
        ...(Array.isArray(packet.evidence) ? packet.evidence : [])
          .map(event => event?.event_id).filter(id => typeof id === 'string'),
        ...(Array.isArray(packet.precedents) ? packet.precedents : [])
          .map(precedent => precedent?.verification_event_id)
          .filter(id => typeof id === 'string'),
      ]);
      if (evidenceEventIds.some(id => !allowedEvidence.has(id))) {
        throw Object.assign(new Error('Doctor response may cite only evidence included in this exact consultation packet'), {
          code: 'DOCTOR_CONSULTATION_EVIDENCE_INVALID',
        });
      }
      const priorResponse = this.db.prepare(`
        SELECT id FROM house_role_doctor_consultation_responses
        WHERE consultation_id = :consultation_id
      `).get({ ':consultation_id': consultationId });
      if (priorResponse) {
        throw Object.assign(new Error('This consultation already has its one immutable Doctor response'), {
          code: 'DOCTOR_CONSULTATION_ALREADY_ANSWERED',
        });
      }
      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_doctor_consultation_responses (
          id, consultation_id, doctor_role_id, responded_by_resident_id,
          response_type, assessment, recommendation, confidence,
          evidence_event_ids_json, risk_notes_json, originating_turn_id,
          originating_call_id, created_at
        ) VALUES (
          :id, :consultation_id, :doctor_role_id, :resident_id,
          :response_type, :assessment, :recommendation, :confidence,
          :evidence_event_ids_json, :risk_notes_json, :turn_id,
          :call_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':consultation_id': consultationId,
        ':doctor_role_id': doctorRoleId,
        ':resident_id': residentId,
        ':response_type': responseType,
        ':assessment': assessment,
        ':recommendation': recommendation || null,
        ':confidence': confidence,
        ':evidence_event_ids_json': JSON.stringify(evidenceEventIds),
        ':risk_notes_json': JSON.stringify(riskNotes),
        ':turn_id': turnId,
        ':call_id': callId,
      });
      const saved = this.getRoleDoctorConsultationResponse(consultationId, doctorRoleId);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordRoleStewardDecision(roleId, residentId, input = {}) {
    const issueId = typeof input.issue_id === 'string' ? input.issue_id.trim() : '';
    const issueRevision = input.issue_revision;
    const decision = input.decision;
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
    const authorityBasis = typeof input.authority_basis === 'string' ? input.authority_basis.trim() : '';
    const plannedAction = typeof input.planned_action === 'string' ? input.planned_action.trim() : '';
    const sourceEventIds = input.source_event_ids;
    const turnId = input.turn_id;
    const callId = input.call_id;
    const allowedDecisions = new Set([
      'continue_investigation', 'maintain_safe_hold',
      'request_doctor_review', 'no_action',
    ]);
    if (typeof roleId !== 'string' || !roleId.trim() ||
        typeof residentId !== 'string' || !residentId.trim() ||
        !issueId || issueId.length > 240 ||
        !Number.isSafeInteger(issueRevision) || issueRevision < 1 ||
        !allowedDecisions.has(decision) ||
        !rationale || rationale.length > 2000 ||
        !authorityBasis || authorityBasis.length > 1000 ||
        !plannedAction || plannedAction.length > 1200 ||
        !Array.isArray(sourceEventIds) || sourceEventIds.length < 1 ||
        sourceEventIds.length > 8 ||
        sourceEventIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(sourceEventIds).size !== sourceEventIds.length ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('A complete, bounded Steward decision with exact House turn/call provenance is required'), {
        code: 'INVALID_STEWARD_DECISION',
      });
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (role.current_assignment?.resident_id !== residentId) {
        throw Object.assign(new Error('Only the current Steward may record a role decision'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }
      const resident = this.getResident(residentId);
      if (!resident || resident.status !== 'active') {
        throw Object.assign(new Error('An active Steward resident is required'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }

      // A response-lost retry of the exact committed turn/call is a no-op,
      // even if the issue has since advanced or its old source events expired.
      const existing = this.getRoleStewardDecisionByInvocation(roleId, turnId, callId);
      if (existing) {
        const sameSources = existing.source_event_ids.length === sourceEventIds.length &&
          existing.source_event_ids.every(id => sourceEventIds.includes(id));
        const samePayload =
          existing.created_by_resident_id === residentId &&
          existing.issue_id === issueId &&
          existing.issue_revision === issueRevision &&
          sameSources &&
          existing.decision === decision &&
          existing.rationale === rationale &&
          existing.authority_basis === authorityBasis &&
          existing.planned_action === plannedAction;
        if (!samePayload) {
          throw Object.assign(new Error('This Steward turn/call identity already records a different decision'), {
            code: 'STEWARD_DECISION_IDEMPOTENCY_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return { ...existing, duplicate: true };
      }

      const checkpoint = this.getRoleReviewCheckpoint(roleId);
      if (checkpoint.reviewed_through_cursor < 1 || checkpoint.revision < 1) {
        throw Object.assign(new Error('The issue must be reviewed before the Steward can record a decision'), {
          code: 'STEWARD_REVIEW_REQUIRED',
        });
      }

      const sourceRows = this.db.prepare(`
        SELECT cursor, event_id, event_scope, event_type, payload
        FROM house_runtime_events
        WHERE event_id IN (${sourceEventIds.map(() => '?').join(',')})
        ORDER BY cursor ASC
      `).all(...sourceEventIds);
      if (sourceRows.length !== sourceEventIds.length) {
        throw Object.assign(new Error('One or more cited canonical issue events are no longer available'), {
          code: 'STEWARD_DECISION_EVIDENCE_MISSING',
        });
      }
      const sourceEvents = sourceRows.map(row => ({
        cursor: Number(row.cursor),
        event_id: row.event_id,
        event_scope: row.event_scope,
        event_type: row.event_type,
        payload: JSON.parse(row.payload),
      }));
      if (sourceEvents.some(event =>
        event.event_scope !== 'runtime' ||
        !['house.issue.opened', 'house.issue.updated', 'house.issue.resolved'].includes(event.event_type) ||
        event.payload?.type !== event.event_type ||
        event.payload?.event_id !== event.event_id ||
        event.payload?.data?.issue?.issue_id !== issueId ||
        !Number.isSafeInteger(Number(event.payload?.data?.issue?.revision)) ||
        event.cursor > checkpoint.reviewed_through_cursor
      )) {
        throw Object.assign(new Error('Decision evidence must cite only reviewed canonical transitions for this issue'), {
          code: 'STEWARD_DECISION_EVIDENCE_INVALID',
        });
      }

      const latestIssueRow = this.db.prepare(`
        SELECT cursor, event_id, payload
        FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
        ORDER BY cursor DESC
        LIMIT 1
      `).get({ ':issue_id': issueId });
      const latestIssueEvent = latestIssueRow ? JSON.parse(latestIssueRow.payload) : null;
      const sourceIdsInJournalOrder = sourceEvents.map(event => event.event_id);
      if (!latestIssueRow ||
          Number(latestIssueRow.cursor) > checkpoint.reviewed_through_cursor ||
          !sourceIdsInJournalOrder.includes(latestIssueRow.event_id) ||
          Number(latestIssueEvent?.data?.issue?.revision) !== issueRevision) {
        throw Object.assign(new Error('The current issue transition has not been reviewed; refresh the briefing before recording a decision'), {
          code: 'STEWARD_REVIEW_REQUIRED',
        });
      }

      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_steward_decisions (
          id, role_id, issue_id, issue_source, issue_subsystem, issue_title,
          issue_revision, source_event_ids_json, decision, rationale,
          authority_basis, planned_action, review_checkpoint_cursor,
          review_checkpoint_revision, verification_status,
          originating_turn_id, originating_call_id, created_by_resident_id, created_at
        ) VALUES (
          :id, :role_id, :issue_id, :issue_source, :issue_subsystem, :issue_title,
          :issue_revision, :source_event_ids_json, :decision, :rationale,
          :authority_basis, :planned_action, :review_checkpoint_cursor,
          :review_checkpoint_revision, 'not_started',
          :turn_id, :call_id, :resident_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':role_id': roleId,
        ':issue_id': issueId,
        ':issue_source': typeof latestIssueEvent?.data?.issue?.source === 'string'
          ? latestIssueEvent.data.issue.source.trim().slice(0, 120) || null : null,
        ':issue_subsystem': typeof latestIssueEvent?.data?.issue?.subsystem === 'string'
          ? latestIssueEvent.data.issue.subsystem.trim().slice(0, 120) || null : null,
        ':issue_title': typeof latestIssueEvent?.data?.issue?.title === 'string'
          ? latestIssueEvent.data.issue.title.trim().slice(0, 240) || null : null,
        ':issue_revision': issueRevision,
        ':source_event_ids_json': JSON.stringify(sourceIdsInJournalOrder),
        ':decision': decision,
        ':rationale': rationale,
        ':authority_basis': authorityBasis,
        ':planned_action': plannedAction,
        ':review_checkpoint_cursor': checkpoint.reviewed_through_cursor,
        ':review_checkpoint_revision': checkpoint.revision,
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
      });
      const saved = this.getRoleStewardDecisionByInvocation(roleId, turnId, callId);
      this.db.exec('COMMIT');
      return { ...saved, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getLatestHouseIssueTransition(issueId) {
    if (typeof issueId !== 'string' || !issueId.trim()) return null;
    const row = this.db.prepare(`
      SELECT cursor, event_id, event_type, payload
      FROM house_runtime_events
      WHERE event_scope = 'runtime'
        AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
        AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
      ORDER BY cursor DESC
      LIMIT 1
    `).get({ ':issue_id': issueId });
    if (!row) return null;
    let event;
    try {
      event = JSON.parse(row.payload);
    } catch {
      return null;
    }
    if (event?.event_id !== row.event_id || event?.type !== row.event_type ||
        event?.data?.issue?.issue_id !== issueId) return null;
    const revision = Number(event.data.issue.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return null;
    return {
      cursor: Number(row.cursor),
      event_id: row.event_id,
      event_type: row.event_type,
      issue_revision: revision,
      occurred_at: event.timestamp || null,
    };
  }

  recordRoleStewardDecisionVerificationFromIssueEvent(eventId) {
    if (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 200) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const eventRow = this.db.prepare(`
        SELECT cursor, event_id, event_scope, event_type, payload
        FROM house_runtime_events WHERE event_id = :event_id
      `).get({ ':event_id': eventId });
      if (!eventRow || eventRow.event_scope !== 'runtime' ||
          !['house.issue.opened', 'house.issue.updated', 'house.issue.resolved'].includes(eventRow.event_type)) {
        this.db.exec('COMMIT');
        return [];
      }
      let event;
      try { event = JSON.parse(eventRow.payload); } catch {
        this.db.exec('COMMIT');
        return [];
      }
      const issue = event?.data?.issue;
      const cursor = Number(eventRow.cursor);
      const revision = Number(issue?.revision);
      const issueId = issue?.issue_id;
      if (event?.event_id !== eventRow.event_id || event?.type !== eventRow.event_type ||
          typeof issueId !== 'string' || !issueId.trim() ||
          !Number.isSafeInteger(cursor) || cursor < 1 ||
          !Number.isSafeInteger(revision) || revision < 1) {
        this.db.exec('COMMIT');
        return [];
      }
      const latestEvent = this.db.prepare(`
        SELECT cursor, event_id FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
        ORDER BY cursor DESC LIMIT 1
      `).get({ ':issue_id': issueId });
      if (!latestEvent || latestEvent.event_id !== eventId || Number(latestEvent.cursor) !== cursor) {
        this.db.exec('COMMIT');
        return [];
      }
      const decisions = this.db.prepare(`
        SELECT * FROM house_role_steward_decisions
        WHERE issue_id = :issue_id AND review_checkpoint_cursor < :cursor
          AND issue_revision < :revision
        ORDER BY created_at ASC, id ASC
      `).all({ ':issue_id': issueId, ':cursor': cursor, ':revision': revision });
      const appended = [];
      for (const decision of decisions) {
        const priorResolution = this.db.prepare(`
          SELECT event_id, payload FROM house_runtime_events
          WHERE event_scope = 'runtime' AND event_type = 'house.issue.resolved'
            AND cursor > :after_cursor AND cursor < :before_cursor
            AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
          ORDER BY cursor DESC LIMIT 1
        `).get({
          ':after_cursor': Number(decision.review_checkpoint_cursor),
          ':before_cursor': cursor,
          ':issue_id': issueId,
        });
        let hadHealthyResolution = false;
        if (priorResolution) {
          try {
            const prior = JSON.parse(priorResolution.payload);
            hadHealthyResolution = prior?.event_id === priorResolution.event_id &&
              prior?.type === 'house.issue.resolved' &&
              prior?.data?.issue?.issue_id === issueId &&
              prior?.data?.issue?.status === 'resolved' &&
              prior?.data?.issue?.observed_status === 'healthy';
          } catch { hadHealthyResolution = false; }
        }
        let status;
        let summary;
        if (eventRow.event_type === 'house.issue.resolved' &&
            issue.status === 'resolved' && issue.observed_status === 'healthy') {
          status = 'verified';
          summary = 'House recorded a durable healthy resolution for the linked issue after this Steward decision. This verifies the issue outcome, not execution of the planned action.';
        } else if (issue.observed_status === 'unknown' || issue.last_observed_status === 'unknown') {
          status = 'inconclusive';
          summary = 'The latest canonical assessment is unknown, so House cannot currently confirm the linked issue outcome.';
        } else if (hadHealthyResolution) {
          status = 'failed';
          summary = 'The linked issue became active again after a healthy resolution recorded after this decision; the earlier outcome is no longer current.';
        } else {
          status = 'pending';
          summary = 'A later canonical issue assessment exists, but House has not yet recorded a healthy resolution.';
        }
        const latestVerification = this.db.prepare(`
          SELECT status FROM house_role_steward_decision_verifications
          WHERE decision_id = :decision_id
          ORDER BY event_cursor DESC, id DESC LIMIT 1
        `).get({ ':decision_id': decision.id });
        if (latestVerification?.status === status) continue;
        const verificationId = createId();
        this.db.prepare(`
          INSERT INTO house_role_steward_decision_verifications (
            id, decision_id, role_id, issue_id, status, summary, event_id,
            event_cursor, issue_revision, issue_status, observed_status, created_at
          ) VALUES (
            :id, :decision_id, :role_id, :issue_id, :status, :summary, :event_id,
            :event_cursor, :issue_revision, :issue_status, :observed_status, CURRENT_TIMESTAMP
          )
        `).run({
          ':id': verificationId,
          ':decision_id': decision.id,
          ':role_id': decision.role_id,
          ':issue_id': issueId,
          ':status': status,
          ':summary': summary,
          ':event_id': eventId,
          ':event_cursor': cursor,
          ':issue_revision': revision,
          ':issue_status': String(issue.status || 'unknown').slice(0, 80),
          ':observed_status': (issue.last_observed_status === 'unknown'
            ? 'unknown' : issue.observed_status)?.slice(0, 80) || null,
        });
        appended.push({
          id: verificationId, decision_id: decision.id, status, summary,
          event_id: eventId, event_cursor: cursor, issue_revision: revision,
        });
      }
      this.db.exec('COMMIT');
      return appended;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listRoleStewardDecisionVerifications(decisionId, { limit = 20 } = {}) {
    if (typeof decisionId !== 'string' || !decisionId.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Steward verification history query is invalid');
    }
    const rows = this.db.prepare(`
      SELECT id, decision_id, role_id, issue_id, status, summary, event_id,
        event_cursor, issue_revision, issue_status, observed_status, created_at
      FROM house_role_steward_decision_verifications
      WHERE decision_id = :decision_id
      ORDER BY event_cursor DESC, id DESC LIMIT :limit
    `).all({ ':decision_id': decisionId, ':limit': limit });
    return rows.map(row => ({ ...row, event_cursor: Number(row.event_cursor),
      issue_revision: Number(row.issue_revision) }));
  }

  #mapRoleStewardFollowThrough(row) {
    if (!row) return null;
    const execution = this.getHouseMaintenanceRunBySource(row.source);
    return {
      id: row.id,
      role_id: row.role_id,
      decision_id: row.decision_id,
      issue_id: row.issue_id,
      issue_revision: Number(row.issue_revision),
      runbook_id: row.runbook_id,
      source: row.source,
      originating_turn_id: row.originating_turn_id,
      originating_call_id: row.originating_call_id,
      created_by_resident_id: row.created_by_resident_id || null,
      created_at: row.created_at,
      execution,
    };
  }

  recordRoleStewardFollowThroughMaintenanceEvent(eventId) {
    if (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 200) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const eventRow = this.db.prepare(`
        SELECT cursor, event_id, event_scope, event_type, payload
        FROM house_runtime_events WHERE event_id = :event_id
      `).get({ ':event_id': eventId });
      if (!eventRow || eventRow.event_scope !== 'runtime' ||
          ![
            'maintenance.runbook.started',
            'maintenance.runbook.completed',
            'maintenance.runbook.failed',
          ].includes(eventRow.event_type)) {
        this.db.exec('COMMIT');
        return [];
      }
      let event;
      try { event = JSON.parse(eventRow.payload); } catch {
        this.db.exec('COMMIT');
        return [];
      }
      const source = event?.data?.source;
      const runId = event?.turn_id;
      const cursor = Number(eventRow.cursor);
      if (event?.event_id !== eventRow.event_id ||
          event?.type !== eventRow.event_type ||
          event?.data?.runbook_id !== 'prune_expired_disposable_space_scratch' ||
          typeof source !== 'string' || !/^steward-[a-f0-9]{32}$/.test(source) ||
          typeof runId !== 'string' || !runId.trim() ||
          !Number.isSafeInteger(cursor) || cursor < 1) {
        this.db.exec('COMMIT');
        return [];
      }

      const receipt = this.db.prepare(`
        SELECT id, runbook_id FROM house_role_steward_follow_through
        WHERE source = :source
      `).get({ ':source': source });
      if (!receipt || receipt.runbook_id !== 'prune_expired_disposable_space_scratch') {
        this.db.exec('COMMIT');
        return [];
      }

      const existing = this.db.prepare(`
        SELECT * FROM house_role_steward_follow_through_events
        WHERE event_id = :event_id
      `).get({ ':event_id': eventId });
      if (existing) {
        const sameEvent = existing.follow_through_id === receipt.id &&
          existing.event_type === eventRow.event_type &&
          existing.run_id === runId &&
          Number(existing.event_cursor) === cursor;
        if (!sameEvent) {
          throw Object.assign(new Error('A canonical maintenance event ID is already linked to a different follow-through receipt'), {
            code: 'STEWARD_FOLLOW_THROUGH_EVENT_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return [{ id: existing.id, duplicate: true }];
      }

      const started = this.db.prepare(`
        SELECT event_id, event_cursor, run_id
        FROM house_role_steward_follow_through_events
        WHERE follow_through_id = :follow_through_id
          AND event_type = 'maintenance.runbook.started'
        ORDER BY event_cursor ASC LIMIT 1
      `).get({ ':follow_through_id': receipt.id });
      if (eventRow.event_type === 'maintenance.runbook.started') {
        if (started) {
          throw Object.assign(new Error('A Steward follow-through receipt cannot start more than one runbook invocation'), {
            code: 'STEWARD_FOLLOW_THROUGH_RUN_CONFLICT',
          });
        }
      } else if (!started || started.run_id !== runId ||
          cursor <= Number(started.event_cursor)) {
        throw Object.assign(new Error('A terminal maintenance event must follow the exact durable start event'), {
          code: 'STEWARD_FOLLOW_THROUGH_START_REQUIRED',
        });
      }

      const status = eventRow.event_type === 'maintenance.runbook.started'
        ? 'running'
        : (typeof event.data.status === 'string' && event.data.status.trim()
          ? event.data.status.trim().slice(0, 80) : 'unknown');
      const id = createId();
      this.db.prepare(`
        INSERT INTO house_role_steward_follow_through_events (
          id, follow_through_id, event_id, event_cursor, event_type, run_id,
          status, deleted_count, bytes_reclaimed, review_required_count,
          skipped_count, failed_count, occurred_at, created_at
        ) VALUES (
          :id, :follow_through_id, :event_id, :event_cursor, :event_type, :run_id,
          :status, :deleted_count, :bytes_reclaimed, :review_required_count,
          :skipped_count, :failed_count, :occurred_at, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':follow_through_id': receipt.id,
        ':event_id': eventId,
        ':event_cursor': cursor,
        ':event_type': eventRow.event_type,
        ':run_id': runId,
        ':status': status,
        ':deleted_count': Math.max(0, Number(event.data.deleted_count) || 0),
        ':bytes_reclaimed': Math.max(0, Number(event.data.bytes_reclaimed) || 0),
        ':review_required_count': Math.max(0, Number(event.data.review_required_count) || 0),
        ':skipped_count': Math.max(0, Number(event.data.skipped_count) || 0),
        ':failed_count': Math.max(0, Number(event.data.failed_count) || 0),
        ':occurred_at': typeof event.timestamp === 'string' ? event.timestamp.slice(0, 60) : null,
      });
      this.db.exec('COMMIT');
      return [{ id, duplicate: false }];
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getHouseMaintenanceRunBySource(source) {
    if (typeof source !== 'string' || !/^steward-[a-f0-9]{32}$/.test(source)) return null;
    const receipt = this.db.prepare(`
      SELECT id FROM house_role_steward_follow_through
      WHERE source = :source
    `).get({ ':source': source });
    if (!receipt) return null;

    let rows = this.db.prepare(`
      SELECT id, event_id, event_cursor, event_type, run_id, status,
        deleted_count, bytes_reclaimed, review_required_count, skipped_count,
        failed_count, occurred_at
      FROM house_role_steward_follow_through_events
      WHERE follow_through_id = :follow_through_id
      ORDER BY event_cursor ASC, id ASC
    `).all({ ':follow_through_id': receipt.id });

    let started = rows.find(row => row.event_type === 'maintenance.runbook.started') || null;
    if (!started) {
      // A durable journal start whose projection failed is still not replay-safe.
      // MaintenanceRunbooks persists this receipt before mutating scratch files.
      const journalStart = this.db.prepare(`
        SELECT cursor, event_id, payload
        FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type = 'maintenance.runbook.started'
          AND json_extract(payload, '$.data.source') = :source
        ORDER BY cursor ASC LIMIT 1
      `).get({ ':source': source });
      if (!journalStart) return { state: 'not_started', source };
      let event;
      try { event = JSON.parse(journalStart.payload); } catch { event = null; }
      return {
        state: 'outcome_unknown',
        source,
        run_id: event?.turn_id || null,
        started_event_id: journalStart.event_id,
        started_cursor: Number(journalStart.cursor),
        started_at: event?.timestamp || null,
      };
    }

    let terminals = rows.filter(row =>
      ['maintenance.runbook.completed', 'maintenance.runbook.failed'].includes(row.event_type) &&
      row.run_id === started.run_id &&
      Number(row.event_cursor) > Number(started.event_cursor)
    );
    // If the event was committed but the small outcome projection could not
    // be written, try to rebuild it while the canonical event is still retained.
    if (!terminals.length) {
      const journalTerminal = this.db.prepare(`
        SELECT event_id, payload FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('maintenance.runbook.completed', 'maintenance.runbook.failed')
          AND json_extract(payload, '$.data.source') = :source
        ORDER BY cursor DESC LIMIT 1
      `).get({ ':source': source });
      if (journalTerminal) {
        try {
          const event = JSON.parse(journalTerminal.payload);
          if (event?.turn_id === started.run_id) {
            this.recordRoleStewardFollowThroughMaintenanceEvent(journalTerminal.event_id);
            rows = this.db.prepare(`
              SELECT id, event_id, event_cursor, event_type, run_id, status,
                deleted_count, bytes_reclaimed, review_required_count, skipped_count,
                failed_count, occurred_at
              FROM house_role_steward_follow_through_events
              WHERE follow_through_id = :follow_through_id
              ORDER BY event_cursor ASC, id ASC
            `).all({ ':follow_through_id': receipt.id });
            terminals = rows.filter(row =>
              ['maintenance.runbook.completed', 'maintenance.runbook.failed'].includes(row.event_type) &&
              row.run_id === started.run_id &&
              Number(row.event_cursor) > Number(started.event_cursor)
            );
          }
        } catch {
          // A missing or malformed terminal receipt remains unknown and is never replayed.
        }
      }
    }
    const terminal = terminals.at(-1) || null;
    return {
      state: terminal ? 'settled' : 'outcome_unknown',
      source,
      run_id: started.run_id,
      started_event_id: started.event_id,
      started_cursor: Number(started.event_cursor),
      started_at: started.occurred_at || null,
      ...(terminal ? {
        event_id: terminal.event_id,
        cursor: Number(terminal.event_cursor),
        type: terminal.event_type,
        status: terminal.status,
        completed_at: terminal.occurred_at || null,
        deleted_count: Number(terminal.deleted_count) || 0,
        bytes_reclaimed: Number(terminal.bytes_reclaimed) || 0,
        review_required_count: Number(terminal.review_required_count) || 0,
        skipped_count: Number(terminal.skipped_count) || 0,
        failed_count: Number(terminal.failed_count) || 0,
      } : {}),
    };
  }

  getRoleStewardFollowThroughByInvocation(roleId, turnId, callId) {
    if (![roleId, turnId, callId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_follow_through
      WHERE role_id = :role_id
        AND originating_turn_id = :turn_id
        AND originating_call_id = :call_id
    `).get({ ':role_id': roleId, ':turn_id': turnId, ':call_id': callId });
    return this.#mapRoleStewardFollowThrough(row);
  }

  getRoleStewardFollowThroughByDecision(roleId, decisionId) {
    if (![roleId, decisionId].every(value =>
      typeof value === 'string' && value.trim()
    )) return null;
    const row = this.db.prepare(`
      SELECT * FROM house_role_steward_follow_through
      WHERE role_id = :role_id AND decision_id = :decision_id
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get({ ':role_id': roleId, ':decision_id': decisionId });
    return this.#mapRoleStewardFollowThrough(row);
  }

  listRoleStewardFollowThrough(roleId, { limit = 20 } = {}) {
    if (!this.getRole(roleId)) return null;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Steward follow-through history limit is invalid');
    }
    const rows = this.db.prepare(`
      SELECT * FROM house_role_steward_follow_through
      WHERE role_id = :role_id
      ORDER BY created_at DESC, id DESC
      LIMIT :limit
    `).all({ ':role_id': roleId, ':limit': limit });
    return rows.map(row => this.#mapRoleStewardFollowThrough(row));
  }

  recordRoleStewardFollowThrough(roleId, residentId, input = {}) {
    const decisionId = input.decision_id;
    const runbookId = input.runbook_id;
    const turnId = input.turn_id;
    const callId = input.call_id;
    if (typeof roleId !== 'string' || !roleId.trim() ||
        typeof residentId !== 'string' || !residentId.trim() ||
        typeof decisionId !== 'string' || !decisionId.trim() ||
        runbookId !== 'prune_expired_disposable_space_scratch' ||
        typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200 ||
        typeof callId !== 'string' || !callId.trim() || callId.length > 200) {
      throw Object.assign(new TypeError('A bounded follow-through request for the exact Steward decision and allowlisted runbook is required'), {
        code: 'INVALID_STEWARD_FOLLOW_THROUGH',
      });
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (role.current_assignment?.resident_id !== residentId) {
        throw Object.assign(new Error('Only the current Steward may request role follow-through'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }
      const resident = this.getResident(residentId);
      if (!resident || resident.status !== 'active') {
        throw Object.assign(new Error('An active Steward resident is required'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }

      const existingRow = this.db.prepare(`
        SELECT * FROM house_role_steward_follow_through
        WHERE role_id = :role_id
          AND originating_turn_id = :turn_id
          AND originating_call_id = :call_id
      `).get({ ':role_id': roleId, ':turn_id': turnId, ':call_id': callId });
      if (existingRow) {
        const existing = this.#mapRoleStewardFollowThrough(existingRow);
        if (existing.decision_id !== decisionId || existing.runbook_id !== runbookId) {
          throw Object.assign(new Error('This Steward turn/call identity already requested different follow-through'), {
            code: 'STEWARD_FOLLOW_THROUGH_IDEMPOTENCY_CONFLICT',
          });
        }
        this.db.exec('COMMIT');
        return { ...existing, duplicate: true };
      }

      const decisionRow = this.db.prepare(`
        SELECT * FROM house_role_steward_decisions
        WHERE id = :decision_id AND role_id = :role_id
      `).get({ ':decision_id': decisionId, ':role_id': roleId });
      const decision = this.#mapRoleStewardDecision(decisionRow);
      if (!decision ||
          !['continue_investigation', 'maintain_safe_hold'].includes(decision.decision)) {
        throw Object.assign(new Error('Follow-through requires an existing Steward decision that continues investigation or maintains a safe hold'), {
          code: 'STEWARD_FOLLOW_THROUGH_DECISION_REQUIRED',
        });
      }

      const latestRow = this.db.prepare(`
        SELECT cursor, event_id, event_type, payload
        FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND json_extract(payload, '$.data.issue.issue_id') = :issue_id
        ORDER BY cursor DESC LIMIT 1
      `).get({ ':issue_id': decision.issue_id });
      let latestEvent = null;
      try { latestEvent = latestRow ? JSON.parse(latestRow.payload) : null; } catch {}
      const issue = latestEvent?.data?.issue;
      const latestCursor = Number(latestRow?.cursor);
      const validIssueEvidence = latestRow &&
        latestEvent?.event_id === latestRow.event_id &&
        latestEvent?.type === latestRow.event_type &&
        latestEvent?.type !== 'house.issue.resolved' &&
        Number.isSafeInteger(latestCursor) &&
        latestCursor <= decision.review_checkpoint_cursor &&
        latestEvent?.event_id === latestRow.event_id &&
        decision.source_event_ids.includes(latestRow.event_id) &&
        Number(issue?.revision) === decision.issue_revision &&
        issue?.issue_id === decision.issue_id &&
        issue?.source === 'host_health' &&
        issue?.subsystem === 'storage' &&
        issue?.status !== 'resolved' &&
        issue?.observed_status === 'degraded' &&
        issue?.last_observed_status !== 'unknown' &&
        issue?.journal_state === 'durable' &&
        issue?.evidence?.filesystem?.status === 'degraded' &&
        issue?.evidence?.database_integrity?.status === 'healthy';
      if (!validIssueEvidence) {
        throw Object.assign(new Error('The exact reviewed storage issue is no longer eligible for this allowlisted maintenance action'), {
          code: 'STEWARD_FOLLOW_THROUGH_PRECONDITION_FAILED',
        });
      }

      const id = createId();
      const source = `steward-${id.replaceAll('-', '')}`;
      if (!/^steward-[a-f0-9]{32}$/.test(source)) {
        throw new Error('Could not create a stable Steward runbook correlation identity');
      }
      this.db.prepare(`
        INSERT INTO house_role_steward_follow_through (
          id, role_id, decision_id, issue_id, issue_revision,
          runbook_id, source, originating_turn_id, originating_call_id,
          created_by_resident_id, created_at
        ) VALUES (
          :id, :role_id, :decision_id, :issue_id, :issue_revision,
          :runbook_id, :source, :turn_id, :call_id, :resident_id, CURRENT_TIMESTAMP
        )
      `).run({
        ':id': id,
        ':role_id': roleId,
        ':decision_id': decisionId,
        ':issue_id': decision.issue_id,
        ':issue_revision': decision.issue_revision,
        ':runbook_id': runbookId,
        ':source': source,
        ':turn_id': turnId,
        ':call_id': callId,
        ':resident_id': residentId,
      });
      const saved = this.db.prepare(`
        SELECT * FROM house_role_steward_follow_through WHERE id = :id
      `).get({ ':id': id });
      const receipt = this.#mapRoleStewardFollowThrough(saved);
      this.db.exec('COMMIT');
      return { ...receipt, duplicate: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #mapHouseOwnerSummon(row) {
    if (!row) return null;
    return {
      id: row.id,
      issue_id: row.issue_id,
      episode_started_at: row.episode_started_at,
      issue_revision: Number(row.issue_revision),
      source_event_id: row.source_event_id,
      source_event_cursor: Number(row.source_event_cursor),
      subsystem: row.subsystem,
      title: row.title,
      severity: row.severity,
      decision_needed: row.decision_needed,
      owner_reason: row.owner_reason,
      safe_state: row.safe_state,
      status: row.status,
      acknowledged_by_user_id: row.acknowledged_by_user_id || null,
      acknowledged_at: row.acknowledged_at || null,
      resolved_by_user_id: row.resolved_by_user_id || null,
      resolved_at: row.resolved_at || null,
      resolution_note: row.resolution_note || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  #recordHouseOwnerSummonEvent(summonId, {
    eventType, actorKind = 'house', actorId = null, sourceEventId = null,
    eventData = {}, createdAt = null,
  } = {}) {
    const eventId = createId();
    this.db.prepare(`
      INSERT OR IGNORE INTO house_owner_summon_events
        (id, summon_id, event_id, source_event_id, event_type, actor_kind, actor_id,
         event_data_json, created_at)
      VALUES (:id, :summon_id, :event_id, :source_event_id, :event_type, :actor_kind,
        :actor_id, :event_data_json, COALESCE(:created_at, CURRENT_TIMESTAMP))
    `).run({
      ':id': createId(),
      ':summon_id': summonId,
      ':event_id': eventId,
      ':source_event_id': sourceEventId,
      ':event_type': eventType,
      ':actor_kind': actorKind,
      ':actor_id': actorId,
      ':event_data_json': JSON.stringify(eventData),
      ':created_at': createdAt,
    });
    return eventId;
  }

  getHouseOwnerSummon(summonId) {
    if (typeof summonId !== 'string' || !summonId.trim()) return null;
    return this.#mapHouseOwnerSummon(this.db.prepare(
      'SELECT * FROM house_owner_summons WHERE id = :id',
    ).get({ ':id': summonId }));
  }

  listHouseOwnerSummons({ status = 'open', limit = 50, offset = 0 } = {}) {
    if (!['open', 'acknowledged', 'resolved', 'withdrawn', 'all'].includes(status) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      throw new TypeError('Owner summon status or pagination is invalid');
    }
    const rows = this.db.prepare(`
      SELECT * FROM house_owner_summons
      WHERE (:status = 'all' OR status = :status)
      ORDER BY
        CASE status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END,
        CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
        updated_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({ ':status': status, ':limit': limit, ':offset': offset });
    const total = this.db.prepare(`
      SELECT COUNT(*) AS count FROM house_owner_summons
      WHERE (:status = 'all' OR status = :status)
    `).get({ ':status': status }).count;
    const counts = this.db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status = 'acknowledged' THEN 1 ELSE 0 END) AS acknowledged_count,
        SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count,
        SUM(CASE WHEN status = 'withdrawn' THEN 1 ELSE 0 END) AS withdrawn_count
      FROM house_owner_summons
    `).get();
    return {
      summons: rows.map(row => this.#mapHouseOwnerSummon(row)),
      total: Number(total) || 0,
      counts: {
        open: Number(counts.open_count) || 0,
        acknowledged: Number(counts.acknowledged_count) || 0,
        resolved: Number(counts.resolved_count) || 0,
        withdrawn: Number(counts.withdrawn_count) || 0,
      },
    };
  }

  listHouseOwnerSummonEvents(summonId, { limit = 50 } = {}) {
    if (typeof summonId !== 'string' || !summonId.trim() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError('Owner summon event query is invalid');
    }
    return this.db.prepare(`
      SELECT event_id, source_event_id, event_type, actor_kind, actor_id,
        event_data_json, created_at
      FROM house_owner_summon_events
      WHERE summon_id = :summon_id
      ORDER BY created_at DESC, id DESC LIMIT :limit
    `).all({ ':summon_id': summonId, ':limit': limit }).map(row => ({
      event_id: row.event_id,
      source_event_id: row.source_event_id || null,
      event_type: row.event_type,
      actor_kind: row.actor_kind,
      actor_id: row.actor_id || null,
      event_data: JSON.parse(row.event_data_json),
      created_at: row.created_at,
    }));
  }

  /**
   * Reconcile one canonical House issue-journal event into the owner inbox.
   * Only explicit owner_action_required issue revisions create a summons.
   * Replay is cursor-aware, so old events cannot roll back owner acknowledgments.
   */
  syncHouseOwnerSummonFromIssueEvent(eventId) {
    if (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 200) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const eventRow = this.db.prepare(`
        SELECT cursor, event_id, event_scope, event_type, payload
        FROM house_runtime_events WHERE event_id = :event_id
      `).get({ ':event_id': eventId });
      if (!eventRow || eventRow.event_scope !== 'runtime' ||
          !['house.issue.opened', 'house.issue.updated', 'house.issue.resolved'].includes(eventRow.event_type)) {
        this.db.exec('COMMIT');
        return null;
      }
      let event;
      try { event = JSON.parse(eventRow.payload); } catch {
        this.db.exec('COMMIT');
        return null;
      }
      const issue = event?.data?.issue;
      const cursor = Number(eventRow.cursor);
      const revision = Number(issue?.revision);
      const issueId = issue?.issue_id;
      const episodeStartedAt = typeof issue?.first_seen_at === 'string' && issue.first_seen_at.trim()
        ? issue.first_seen_at : (event.occurred_at || event.timestamp || null);
      if (event?.event_id !== eventId || event?.type !== eventRow.event_type ||
          event?.scope !== 'owner' || event?.resident_id !== 'house' ||
          event?.source?.kind !== 'house' || event?.source?.component !== 'issue_manager' ||
          typeof issueId !== 'string' || !issueId.trim() || issueId.length > 240 ||
          typeof episodeStartedAt !== 'string' || !episodeStartedAt.trim() || episodeStartedAt.length > 60 ||
          !Number.isSafeInteger(cursor) || cursor < 1 ||
          !Number.isSafeInteger(revision) || revision < 1) {
        this.db.exec('COMMIT');
        return null;
      }

      const existing = this.db.prepare(`
        SELECT * FROM house_owner_summons
        WHERE issue_id = :issue_id AND episode_started_at = :episode_started_at
      `).get({ ':issue_id': issueId, ':episode_started_at': episodeStartedAt });
      if (existing && cursor <= Number(existing.source_event_cursor)) {
        const current = this.#mapHouseOwnerSummon(existing);
        this.db.exec('COMMIT');
        return current;
      }

      const needsOwner = eventRow.event_type !== 'house.issue.resolved' &&
        issue.status !== 'resolved' &&
        issue.owner_action_required === true &&
        issue.status === 'owner_action_required' &&
        typeof issue.owner_action === 'string' && issue.owner_action.trim().length > 0;
      const occurredAt = typeof event.occurred_at === 'string' ? event.occurred_at
        : typeof event.timestamp === 'string' ? event.timestamp : null;
      let summonId = existing?.id || null;
      let eventType = null;

      if (needsOwner) {
        const action = issue.owner_action.trim().slice(0, 1000);
        const title = (typeof issue.title === 'string' && issue.title.trim()
          ? issue.title.trim() : 'House requires owner intervention').slice(0, 200);
        const severity = ['critical', 'high', 'warning'].includes(issue.severity)
          ? issue.severity : 'warning';
        const subsystem = (typeof issue.subsystem === 'string' && issue.subsystem.trim()
          ? issue.subsystem.trim() : 'house').slice(0, 40);
        const ownerReasons = {
          memory: 'Uncorrectable memory hardware faults require physical diagnostics or replacement; House cannot repair host memory.',
          storage: 'The remaining choice can affect durable data or the physical storage layer; House will not perform destructive repair or expand host resources without owner direction.',
          gpu: 'Cooling, power, and hardware controls are outside House’s granted operating authority.',
          inference: 'The next step may involve an external provider, credentials, or an uncertain side effect; House will not retry or change external access without owner direction.',
          house: 'This crosses House’s current authority boundary and requires human judgment or physical/external intervention.',
        };
        const ownerReason = ownerReasons[subsystem] || ownerReasons.house;
        const safeStates = {
          memory: 'House continues its resource-safety policy and protects essential work; it will not attempt physical memory repair.',
          storage: 'House preserves the database, WAL, and durable data; it will not attempt destructive repair or unapproved deletion.',
          gpu: 'House may defer optional GPU work; it will not change fan, clock, or power controls.',
          inference: 'House retains provider outcome safeguards and will not replay an uncertain request.',
          house: 'House maintains the current safety holds and will not bypass approval, capability, or external-control boundaries.',
        };
        const safeState = safeStates[subsystem] || safeStates.house;

        if (!existing) {
          summonId = createId();
          this.db.prepare(`
            INSERT INTO house_owner_summons
              (id, issue_id, episode_started_at, issue_revision, source_event_id,
               source_event_cursor, subsystem, title, severity, decision_needed,
               owner_reason, safe_state, status, created_at, updated_at)
            VALUES (:id, :issue_id, :episode_started_at, :issue_revision, :source_event_id,
              :source_event_cursor, :subsystem, :title, :severity, :decision_needed,
              :owner_reason, :safe_state, 'open', COALESCE(:created_at, CURRENT_TIMESTAMP),
              COALESCE(:created_at, CURRENT_TIMESTAMP))
          `).run({
            ':id': summonId, ':issue_id': issueId, ':episode_started_at': episodeStartedAt,
            ':issue_revision': revision, ':source_event_id': eventId,
            ':source_event_cursor': cursor, ':subsystem': subsystem, ':title': title,
            ':severity': severity, ':decision_needed': action, ':owner_reason': ownerReason,
            ':safe_state': safeState, ':created_at': occurredAt,
          });
          eventType = 'created';
        } else {
          const reopening = ['resolved', 'withdrawn'].includes(existing.status);
          this.db.prepare(`
            UPDATE house_owner_summons
            SET issue_revision = :issue_revision,
                source_event_id = :source_event_id,
                source_event_cursor = :source_event_cursor,
                subsystem = :subsystem,
                title = :title,
                severity = :severity,
                decision_needed = :decision_needed,
                owner_reason = :owner_reason,
                safe_state = :safe_state,
                status = CASE WHEN :reopening = 1 THEN 'open' ELSE status END,
                acknowledged_by_user_id = CASE WHEN :reopening = 1 THEN NULL ELSE acknowledged_by_user_id END,
                acknowledged_at = CASE WHEN :reopening = 1 THEN NULL ELSE acknowledged_at END,
                resolved_by_user_id = CASE WHEN :reopening = 1 THEN NULL ELSE resolved_by_user_id END,
                resolved_at = CASE WHEN :reopening = 1 THEN NULL ELSE resolved_at END,
                resolution_note = CASE WHEN :reopening = 1 THEN NULL ELSE resolution_note END,
                updated_at = COALESCE(:updated_at, CURRENT_TIMESTAMP)
            WHERE id = :id
          `).run({
            ':id': summonId, ':issue_revision': revision, ':source_event_id': eventId,
            ':source_event_cursor': cursor, ':subsystem': subsystem, ':title': title,
            ':severity': severity, ':decision_needed': action, ':owner_reason': ownerReason,
            ':safe_state': safeState, ':reopening': reopening ? 1 : 0,
            ':updated_at': occurredAt,
          });
          eventType = reopening ? 'reopened' : 'updated';
        }
      } else if (existing) {
        const issueResolved = issue.status === 'resolved' || eventRow.event_type === 'house.issue.resolved';
        const nextStatus = issueResolved ? 'resolved'
          : ['open', 'acknowledged'].includes(existing.status) ? 'withdrawn' : existing.status;
        this.db.prepare(`
          UPDATE house_owner_summons
          SET issue_revision = :issue_revision,
              source_event_id = :source_event_id,
              source_event_cursor = :source_event_cursor,
              status = :status,
              updated_at = COALESCE(:updated_at, CURRENT_TIMESTAMP)
          WHERE id = :id
        `).run({
          ':id': existing.id, ':issue_revision': revision, ':source_event_id': eventId,
          ':source_event_cursor': cursor, ':status': nextStatus, ':updated_at': occurredAt,
        });
        summonId = existing.id;
        eventType = nextStatus !== existing.status ? nextStatus : null;
      }

      if (summonId && eventType) {
        this.#recordHouseOwnerSummonEvent(summonId, {
          eventType,
          sourceEventId: eventId,
          eventData: {
            issue_id: issueId,
            issue_revision: revision,
            issue_status: issue.status || null,
            owner_action_required: needsOwner,
          },
          createdAt: occurredAt,
        });
      }
      const saved = summonId ? this.getHouseOwnerSummon(summonId) : null;
      this.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  acknowledgeHouseOwnerSummon(summonId, userId) {
    if (typeof summonId !== 'string' || !summonId.trim() ||
        typeof userId !== 'string' || !userId.trim()) {
      throw new TypeError('An owner summon and authenticated owner identity are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT * FROM house_owner_summons WHERE id = :id',
      ).get({ ':id': summonId });
      if (!row) {
        this.db.exec('COMMIT');
        return { updated: false, summon: null };
      }
      if (row.status !== 'open') {
        this.db.exec('COMMIT');
        return { updated: false, summon: this.#mapHouseOwnerSummon(row) };
      }
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE house_owner_summons
        SET status = 'acknowledged', acknowledged_by_user_id = :user_id,
            acknowledged_at = :now, updated_at = :now
        WHERE id = :id AND status = 'open'
      `).run({ ':id': summonId, ':user_id': userId, ':now': now });
      this.#recordHouseOwnerSummonEvent(summonId, {
        eventType: 'acknowledged', actorKind: 'owner', actorId: userId,
        eventData: { status: 'acknowledged' }, createdAt: now,
      });
      const saved = this.getHouseOwnerSummon(summonId);
      this.db.exec('COMMIT');
      return { updated: true, summon: saved };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveHouseOwnerSummon(summonId, userId, resolutionNote) {
    if (typeof summonId !== 'string' || !summonId.trim() ||
        typeof userId !== 'string' || !userId.trim() ||
        typeof resolutionNote !== 'string' || !resolutionNote.trim() || resolutionNote.length > 1000) {
      throw new TypeError('A summon, authenticated owner identity, and resolution note of at most 1000 characters are required');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        'SELECT * FROM house_owner_summons WHERE id = :id',
      ).get({ ':id': summonId });
      if (!row) {
        this.db.exec('COMMIT');
        return { updated: false, summon: null };
      }
      if (!['open', 'acknowledged'].includes(row.status)) {
        this.db.exec('COMMIT');
        return { updated: false, summon: this.#mapHouseOwnerSummon(row) };
      }
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE house_owner_summons
        SET status = 'resolved', resolved_by_user_id = :user_id,
            resolved_at = :now, resolution_note = :note, updated_at = :now
        WHERE id = :id AND status IN ('open','acknowledged')
      `).run({ ':id': summonId, ':user_id': userId, ':now': now, ':note': resolutionNote.trim() });
      this.#recordHouseOwnerSummonEvent(summonId, {
        eventType: 'resolved', actorKind: 'owner', actorId: userId,
        eventData: { resolution_note: resolutionNote.trim() }, createdAt: now,
      });
      const saved = this.getHouseOwnerSummon(summonId);
      this.db.exec('COMMIT');
      return { updated: true, summon: saved };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getRoleReviewCheckpoint(roleId) {
    if (typeof roleId !== 'string' || !roleId.trim()) return null;
    const row = this.db.prepare(
      'SELECT role_id, reviewed_through_cursor, reviewed_through_event_id, scan_through_cursor, revision, updated_by_resident_id, datetime(updated_at) AS updated_at FROM house_role_review_checkpoints WHERE role_id = :role_id',
    ).get({ ':role_id': roleId });
    return row ? {
      ...row,
      reviewed_through_cursor: Number(row.reviewed_through_cursor),
      scan_through_cursor: Number(row.scan_through_cursor),
      revision: Number(row.revision),
    } : {
      role_id: roleId,
      reviewed_through_cursor: 0,
      reviewed_through_event_id: null,
      scan_through_cursor: 0,
      revision: 0,
      updated_by_resident_id: null,
      updated_at: null,
    };
  }

  advanceRoleReviewScanCursor(roleId, cursor) {
    if (typeof roleId !== 'string' || !roleId.trim() ||
        !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new TypeError('A valid Steward role and scan-through cursor are required');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }

      const current = this.getRoleReviewCheckpoint(roleId);
      const priorCursor = Math.max(
        current.reviewed_through_cursor,
        current.scan_through_cursor,
      );
      if (cursor <= priorCursor) {
        this.db.exec('COMMIT');
        return { ...current, advanced: false, already_current: true };
      }

      const bounds = this.getHouseRuntimeEventBounds();
      if (cursor > bounds.latest_cursor) {
        throw Object.assign(new Error('The Steward scan cursor cannot advance beyond the canonical event journal'), {
          code: 'STEWARD_SCAN_CURSOR_INVALID',
        });
      }
      if (bounds.oldest_cursor !== null && priorCursor < bounds.oldest_cursor - 1) {
        throw Object.assign(new Error('The canonical event journal no longer contains the complete unscanned range'), {
          code: 'STEWARD_SCAN_CURSOR_HISTORY_GAP',
        });
      }
      const throughEvent = this.db.prepare(
        'SELECT 1 AS present FROM house_runtime_events WHERE cursor = :cursor',
      ).get({ ':cursor': cursor });
      if (!throughEvent) {
        throw Object.assign(new Error('The Steward scan cursor must reference a retained canonical journal event'), {
          code: 'STEWARD_SCAN_CURSOR_EVENT_MISMATCH',
        });
      }

      const unreviewedIssue = this.db.prepare(`
        SELECT event_id FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND cursor > :after_cursor AND cursor <= :through_cursor
          AND json_extract(payload, '$.scope') = 'owner'
          AND json_extract(payload, '$.source.kind') = 'house'
          AND json_extract(payload, '$.source.component') = 'issue_manager'
        LIMIT 1
      `).get({ ':after_cursor': priorCursor, ':through_cursor': cursor });
      if (unreviewedIssue) {
        throw Object.assign(new Error('The Steward scan cursor cannot pass an unqueued canonical issue transition'), {
          code: 'STEWARD_SCAN_CURSOR_UNREVIEWED_ISSUE',
        });
      }

      this.db.prepare(`
        INSERT INTO house_role_review_checkpoints (role_id, scan_through_cursor)
        VALUES (:role_id, :cursor)
        ON CONFLICT(role_id) DO UPDATE SET
          scan_through_cursor = MAX(
            house_role_review_checkpoints.scan_through_cursor,
            house_role_review_checkpoints.reviewed_through_cursor,
            excluded.scan_through_cursor
          ),
          updated_at = CURRENT_TIMESTAMP
      `).run({ ':role_id': roleId, ':cursor': cursor });

      const next = this.getRoleReviewCheckpoint(roleId);
      this.db.exec('COMMIT');
      return { ...next, advanced: true, already_current: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  advanceRoleReviewCheckpoint(roleId, reviewerResidentId, input = {}) {
    const cursor = input.reviewed_through_cursor;
    const eventId = input.reviewed_through_event_id ?? null;
    const expectedRevision = input.expected_revision;
    const reviewedEventIds = input.reviewed_event_ids;
    if (typeof roleId !== 'string' || !roleId.trim() ||
        typeof reviewerResidentId !== 'string' || !reviewerResidentId.trim()) {
      throw new TypeError('A role and reviewer resident are required');
    }
    if (!Number.isSafeInteger(cursor) || cursor < 0 ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !Array.isArray(reviewedEventIds) || reviewedEventIds.length > 5000 ||
        reviewedEventIds.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(reviewedEventIds).size !== reviewedEventIds.length ||
        (cursor === 0 ? eventId !== null : typeof eventId !== 'string' || !eventId.trim())) {
      throw new TypeError('A valid reviewed-through cursor, event identity, and expected revision are required');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const role = this.getRole(roleId);
      if (!role || role.status !== 'active' ||
          !['steward', 'house-steward'].includes(role.slug)) {
        throw Object.assign(new Error('An active Steward role is required'), { code: 'STEWARD_ROLE_REQUIRED' });
      }
      if (role.current_assignment?.resident_id !== reviewerResidentId) {
        throw Object.assign(new Error('Only the current Steward may advance its review checkpoint'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }
      const reviewer = this.getResident(reviewerResidentId);
      if (!reviewer || reviewer.status !== 'active') {
        throw Object.assign(new Error('An active Steward resident is required'), { code: 'STEWARD_HOLDER_REQUIRED' });
      }

      const current = this.getRoleReviewCheckpoint(roleId);
      if (cursor === current.reviewed_through_cursor &&
          eventId === current.reviewed_through_event_id) {
        this.db.exec('COMMIT');
        return { ...current, advanced: false, already_current: true };
      }
      if (expectedRevision !== current.revision) {
        throw Object.assign(new Error('The Steward review checkpoint changed; reload before advancing'), { code: 'REVIEW_CHECKPOINT_CONFLICT' });
      }
      const reviewStartCursor = Math.max(
        current.reviewed_through_cursor,
        current.scan_through_cursor,
      );
      if (cursor <= reviewStartCursor) {
        throw Object.assign(new Error('A Steward review checkpoint must advance beyond the already-scanned journal range'), { code: 'REVIEW_CHECKPOINT_REGRESSION' });
      }
      const event = this.db.prepare(
        'SELECT event_id FROM house_runtime_events WHERE cursor = :cursor',
      ).get({ ':cursor': cursor });
      if (!event || event.event_id !== eventId) {
        throw Object.assign(new Error('The reviewed-through event does not match the canonical House journal'), { code: 'REVIEW_CHECKPOINT_EVENT_MISMATCH' });
      }
      const bounds = this.getHouseRuntimeEventBounds();
      if (bounds.oldest_cursor !== null && reviewStartCursor < bounds.oldest_cursor - 1) {
        throw Object.assign(new Error('The canonical event journal no longer contains the complete unreviewed range'), { code: 'REVIEW_CHECKPOINT_HISTORY_GAP' });
      }
      const requiredReviewEvents = this.db.prepare(`
        SELECT event_id FROM house_runtime_events
        WHERE event_scope = 'runtime'
          AND event_type IN ('house.issue.opened', 'house.issue.updated', 'house.issue.resolved')
          AND cursor > :after_cursor AND cursor <= :through_cursor
          AND json_extract(payload, '$.scope') = 'owner'
          AND json_extract(payload, '$.source.kind') = 'house'
          AND json_extract(payload, '$.source.component') = 'issue_manager'
        ORDER BY cursor ASC
      `).all({
        ':after_cursor': reviewStartCursor,
        ':through_cursor': cursor,
      }).map(row => row.event_id);
      const suppliedReviewEvents = [...reviewedEventIds].sort();
      if (requiredReviewEvents.length !== suppliedReviewEvents.length ||
          requiredReviewEvents.some((id, index) => id !== suppliedReviewEvents[index])) {
        throw Object.assign(new Error('Every canonical House issue transition in the review range must be accounted for before advancing'), { code: 'REVIEW_CHECKPOINT_INCOMPLETE' });
      }

      const checkpointExists = this.db.prepare(
        'SELECT 1 AS present FROM house_role_review_checkpoints WHERE role_id = :role_id',
      ).get({ ':role_id': roleId });
      if (!checkpointExists) {
        this.db.prepare(`
          INSERT INTO house_role_review_checkpoints
            (role_id, reviewed_through_cursor, reviewed_through_event_id, scan_through_cursor, revision, updated_by_resident_id)
          VALUES (:role_id, :cursor, :event_id, :cursor, 1, :reviewer_id)
        `).run({
          ':role_id': roleId, ':cursor': cursor, ':event_id': eventId, ':reviewer_id': reviewerResidentId,
        });
      } else {
        // A system scan may already have created a row at revision zero.
        // Advance that row rather than attempting a duplicate first insert.
        const updated = this.db.prepare(`
          UPDATE house_role_review_checkpoints
          SET reviewed_through_cursor = :cursor,
              reviewed_through_event_id = :event_id,
              scan_through_cursor = MAX(scan_through_cursor, :cursor),
              revision = revision + 1,
              updated_by_resident_id = :reviewer_id,
              updated_at = CURRENT_TIMESTAMP
          WHERE role_id = :role_id AND revision = :expected_revision
        `).run({
          ':role_id': roleId, ':cursor': cursor, ':event_id': eventId,
          ':reviewer_id': reviewerResidentId, ':expected_revision': expectedRevision,
        });
        if (Number(updated.changes) !== 1) {
          throw Object.assign(new Error('The Steward review checkpoint changed; reload before advancing'), { code: 'REVIEW_CHECKPOINT_CONFLICT' });
        }
      }
      const next = this.getRoleReviewCheckpoint(roleId);
      this.db.exec('COMMIT');
      return { ...next, advanced: true, already_current: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listResidentSnapshotEventsNeedingReview(limit = 5000) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 5000)) : 5000;
    return this.db.prepare(`
      WITH latest_terminal_events AS (
        SELECT event.cursor, event.payload, event.resident_id,
          ROW_NUMBER() OVER (PARTITION BY event.resident_id ORDER BY event.cursor DESC) AS resident_event_rank
        FROM house_runtime_events event
        LEFT JOIN house_resident_snapshot_state state ON state.resident_id = event.resident_id
        WHERE event.event_scope = 'runtime'
          AND event.event_type IN ('turn.completed','turn.failed','turn.cancelled','turn.uncertain')
          AND event.cursor > COALESCE(state.last_evaluated_event_cursor, 0)
      )
      SELECT cursor, payload FROM latest_terminal_events
      WHERE resident_event_rank = 1
      ORDER BY cursor ASC
      LIMIT ?
    `).all(boundedLimit).map(row => ({
      ...JSON.parse(row.payload),
      stream_cursor: Number(row.cursor),
    }));
  }

  getHouseRuntimeEventsByIds(eventIds, residentId) {
    if (!Array.isArray(eventIds) || !eventIds.length ||
        typeof residentId !== 'string' || !residentId.trim()) return [];
    const ids = [...new Set(eventIds.filter(id => typeof id === 'string' && id.trim()))].slice(-256);
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return this.db.prepare(
      'SELECT cursor, payload FROM house_runtime_events WHERE resident_id = ? AND event_id IN (' + placeholders + ') ORDER BY cursor ASC',
    ).all(residentId, ...ids).map(row => ({
      ...JSON.parse(row.payload),
      stream_cursor: Number(row.cursor),
    }));
  }

  getResidentSnapshotState(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim()) return null;
    const row = this.db.prepare(
      'SELECT * FROM house_resident_snapshot_state WHERE resident_id = ?',
    ).get(residentId);
    return row ? { ...row, last_evaluated_event_cursor: Number(row.last_evaluated_event_cursor) } : null;
  }

  advanceResidentSnapshotEvaluationCursor(residentId, cursor) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        !Number.isSafeInteger(cursor) || cursor < 0) return false;
    this.db.prepare(`
      INSERT INTO house_resident_snapshot_state
        (resident_id, last_evaluated_event_cursor, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(resident_id) DO UPDATE SET
        last_evaluated_event_cursor = MAX(last_evaluated_event_cursor, excluded.last_evaluated_event_cursor),
        updated_at = CURRENT_TIMESTAMP
    `).run(residentId, cursor);
    return true;
  }

  getWorkRunForTurn(residentId, turnId) {
    if (typeof residentId !== 'string' || !residentId ||
        typeof turnId !== 'string' || !turnId) return null;
    return mapWorkRun(this.db.prepare(
      'SELECT * FROM house_work_runs WHERE resident_id = ? AND last_turn_id = ? ORDER BY updated_at DESC LIMIT 1',
    ).get(residentId, turnId));
  }

  queueResidentSnapshotRequest(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        typeof input.resident_id !== 'string' || !input.resident_id.trim() ||
        !['decision','discovery','phase_complete','objective_change','blocker','work_slice_complete','interruption','yield','manual','recovery'].includes(input.trigger_type) ||
        typeof input.trigger_event_id !== 'string' || !input.trigger_event_id.trim() ||
        !Number.isSafeInteger(input.source_event_cursor) || input.source_event_cursor < 0) {
      throw new TypeError('A resident-scoped semantic snapshot request with a valid trigger event is required');
    }
    const residentId = input.resident_id.trim();
    const event = this.db.prepare(
      'SELECT cursor, resident_id FROM house_runtime_events WHERE event_id = ?',
    ).get(input.trigger_event_id);
    if (!event || event.resident_id !== residentId ||
        Number(event.cursor) > input.source_event_cursor) {
      throw new Error('A snapshot request must reference an existing resident-owned runtime event at or before its cursor');
    }
    const eventIds = [...new Set([
      ...(Array.isArray(input.source_event_ids) ? input.source_event_ids : []),
      input.trigger_event_id,
    ].filter(id => typeof id === 'string' && id.trim()))].slice(-256);
    const refs = normalizeResidentSnapshotSourceRefs(input.source_refs || {});
    validateResidentSnapshotReferenceOwnership(this.db, residentId, refs);
    const now = new Date().toISOString();
    const availableAt = typeof input.available_at === 'string' && Number.isFinite(Date.parse(input.available_at))
      ? input.available_at : now;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.getResidentSnapshotState(residentId);
      const existing = this.db.prepare(
        'SELECT * FROM house_resident_snapshot_requests WHERE resident_id = ?',
      ).get(residentId);
      if (!existing && state && input.source_event_cursor <= Number(state.last_evaluated_event_cursor)) {
        this.db.exec('COMMIT');
        return { queued: false, reason: 'already_evaluated', request: null };
      }
      const previousIds = existing ? JSON.parse(existing.source_event_ids) : [];
      if (existing && previousIds.includes(input.trigger_event_id)) {
        this.db.exec('COMMIT');
        return { queued: false, reason: 'duplicate_event', request: mapResidentSnapshotRequest(existing) };
      }
      const previousRefs = existing
        ? filterResidentSnapshotReferenceOwnership(this.db, residentId, JSON.parse(existing.source_refs))
        : {};
      const mergedRefs = {};
      for (const field of ['memory_ids','conversation_ids','message_ids','turn_ids','work_run_ids','checkpoint_ids','goal_ids','task_ids','project_ids']) {
        mergedRefs[field] = [...new Set([...(previousRefs[field] || []), ...(refs[field] || [])])].slice(-256);
      }
      const normalizedRefs = normalizeResidentSnapshotSourceRefs(mergedRefs);
      validateResidentSnapshotReferenceOwnership(this.db, residentId, normalizedRefs);
      const mergedIds = [...new Set([...previousIds, ...eventIds])].slice(-256);
      if (existing) {
        const status = existing.status === 'running' ? 'running' : 'pending';
        const rowUpdate = this.db.prepare(`
          UPDATE house_resident_snapshot_requests
          SET trigger_type = :trigger_type,
              trigger_event_id = :trigger_event_id,
              source_event_cursor = MAX(source_event_cursor, :cursor),
              source_event_ids = :event_ids,
              source_refs = :source_refs,
              trigger_source_refs = :trigger_source_refs,
              generation = generation + 1,
              status = :status,
              attempt_count = CASE WHEN :status = 'pending' THEN 0 ELSE attempt_count END,
              available_at = :available_at,
              last_error = NULL,
              updated_at = :updated_at
          WHERE resident_id = :resident_id
        `).run({
          ':trigger_type': input.trigger_type,
          ':trigger_event_id': input.trigger_event_id,
          ':cursor': input.source_event_cursor,
          ':event_ids': JSON.stringify(mergedIds),
          ':source_refs': JSON.stringify(normalizedRefs),
          ':trigger_source_refs': JSON.stringify(refs),
          ':status': status,
          ':available_at': availableAt,
          ':updated_at': now,
          ':resident_id': residentId,
        });
        const row = this.db.prepare(
          'SELECT * FROM house_resident_snapshot_requests WHERE resident_id = ?',
        ).get(residentId);
        this.db.exec('COMMIT');
        return { queued: Number(rowUpdate.changes) === 1, reason: 'coalesced', request: mapResidentSnapshotRequest(row) };
      }
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO house_resident_snapshot_requests (
          id, resident_id, trigger_type, trigger_event_id, source_event_cursor,
          source_event_ids, source_refs, trigger_source_refs, status, generation, attempt_count,
          available_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, 0, ?, ?, ?)
      `).run(
        id, residentId, input.trigger_type, input.trigger_event_id,
        input.source_event_cursor, JSON.stringify(eventIds), JSON.stringify(normalizedRefs),
        JSON.stringify(refs), availableAt, now, now,
      );
      const row = this.db.prepare(
        'SELECT * FROM house_resident_snapshot_requests WHERE resident_id = ?',
      ).get(residentId);
      this.db.exec('COMMIT');
      return { queued: true, reason: 'created', request: mapResidentSnapshotRequest(row) };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  listResidentSnapshotRequests({ limit = 100, status = 'pending' } = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 1000)) : 100;
    const statuses = ['pending','running','failed'];
    const selectedStatus = statuses.includes(status) ? status : 'pending';
    return this.db.prepare(
      'SELECT * FROM house_resident_snapshot_requests WHERE status = ? ORDER BY available_at ASC, created_at ASC LIMIT ?',
    ).all(selectedStatus, boundedLimit).map(mapResidentSnapshotRequest);
  }

  getResidentSnapshotRequest(requestId) {
    if (typeof requestId !== 'string' || !requestId.trim()) return null;
    return mapResidentSnapshotRequest(this.db.prepare(
      'SELECT * FROM house_resident_snapshot_requests WHERE id = ?',
    ).get(requestId));
  }

  getNextResidentSnapshotRequest() {
    const row = this.db.prepare(
      'SELECT * FROM house_resident_snapshot_requests WHERE status = ? ORDER BY available_at ASC, created_at ASC LIMIT 1',
    ).get('pending');
    return mapResidentSnapshotRequest(row);
  }

  claimNextResidentSnapshotRequest(now = new Date().toISOString()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(
        "SELECT * FROM house_resident_snapshot_requests WHERE status = 'pending' AND available_at <= ? ORDER BY available_at ASC, created_at ASC LIMIT 1",
      ).get(now);
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      const leaseToken = randomUUID();
      this.db.prepare(`
        UPDATE house_resident_snapshot_requests
        SET status = 'running', lease_token = ?, attempt_count = attempt_count + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(leaseToken, row.id);
      const claimed = this.db.prepare(
        'SELECT * FROM house_resident_snapshot_requests WHERE id = ?',
      ).get(row.id);
      this.db.exec('COMMIT');
      return mapResidentSnapshotRequest(claimed);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  recoverRunningResidentSnapshotRequests(now = new Date().toISOString()) {
    const result = this.db.prepare(`
      UPDATE house_resident_snapshot_requests
      SET status = 'pending', lease_token = NULL, available_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE status = 'running'
    `).run(now);
    return Number(result.changes);
  }

  wakeResidentSnapshotRequest(residentId, now = new Date().toISOString()) {
    if (typeof residentId !== 'string' || !residentId.trim()) return false;
    const result = this.db.prepare(`
      UPDATE house_resident_snapshot_requests
      SET status = 'pending', attempt_count = 0, available_at = ?,
          lease_token = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE resident_id = ? AND status IN ('pending','failed')
    `).run(now, residentId);
    return Number(result.changes) === 1;
  }

  settleResidentSnapshotRequest({
    request_id, lease_token, generation, outcome = 'completed',
    retry_at = null, error = null, snapshot_id = null,
  } = {}) {
    if (typeof request_id !== 'string' || typeof lease_token !== 'string' ||
        !Number.isSafeInteger(generation) || generation < 1) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare(
        'SELECT * FROM house_resident_snapshot_requests WHERE id = ? AND lease_token = ? AND status = ?',
      ).get(request_id, lease_token, 'running');
      if (!current) {
        this.db.exec('COMMIT');
        return false;
      }
      const now = new Date().toISOString();
      if (Number(current.generation) !== generation) {
        this.db.prepare(`
          UPDATE house_resident_snapshot_requests
          SET status = 'pending', lease_token = NULL, attempt_count = 0,
              available_at = ?, updated_at = ?, last_error = NULL
          WHERE id = ?
        `).run(retry_at || now, now, request_id);
        this.db.exec('COMMIT');
        return true;
      }
      const completed = ['completed','skipped'].includes(outcome);
      if (completed) {
        this.db.prepare(`
          INSERT INTO house_resident_snapshot_state
            (resident_id, last_evaluated_event_cursor, last_snapshot_id, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(resident_id) DO UPDATE SET
            last_evaluated_event_cursor = MAX(last_evaluated_event_cursor, excluded.last_evaluated_event_cursor),
            last_snapshot_id = COALESCE(excluded.last_snapshot_id, last_snapshot_id),
            updated_at = excluded.updated_at
        `).run(current.resident_id, current.source_event_cursor, snapshot_id, now);
        this.db.prepare('DELETE FROM house_resident_snapshot_requests WHERE id = ? AND lease_token = ?')
          .run(request_id, lease_token);
        this.db.exec('COMMIT');
        return true;
      }
      if (outcome === 'yielded' || outcome === 'uncertain') {
        this.db.prepare(`
          UPDATE house_resident_snapshot_requests
          SET status = 'pending', lease_token = NULL, attempt_count = 0,
              available_at = ?, last_error = ?, updated_at = ?
          WHERE id = ?
        `).run(retry_at || now, typeof error === 'string' ? error.slice(0, 2000) : null, now, request_id);
        this.db.exec('COMMIT');
        return true;
      }
      const exhausted = Number(current.attempt_count) >= 5 || outcome === 'failed';
      this.db.prepare(`
        UPDATE house_resident_snapshot_requests
        SET status = ?, lease_token = NULL,
            available_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(
        exhausted ? 'failed' : 'pending',
        retry_at || now,
        typeof error === 'string' ? error.slice(0, 2000) : 'Snapshot generation did not complete',
        now, request_id,
      );
      this.db.exec('COMMIT');
      return true;
    } catch (cause) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw cause;
    }
  }

  /**
   * Persist one semantic continuity snapshot.
   *
   * Snapshots are append-only and reference canonical House records. They are
   * not work checkpoints and never contain live execution/session state.
   */
  createResidentSnapshot(input) {
    const snapshot = normalizeResidentSnapshotInput(input);
    if (!this.getResident(snapshot.resident_id)) {
      throw new Error('The resident for this continuity snapshot does not exist');
    }

    const hashMaterial = {
      resident_id: snapshot.resident_id,
      snapshot_version: snapshot.snapshot_version,
      trigger_type: snapshot.trigger_type,
      trigger_event_id: snapshot.trigger_event_id,
      source_event_cursor: snapshot.source_event_cursor,
      source_event_ids: snapshot.source_event_ids,
      source_refs: snapshot.source_refs,
      payload: snapshot.payload,
    };
    const contentHash = createHash('sha256')
      .update(canonicalResidentSnapshotJson(hashMaterial))
      .digest('hex');
    const createdAt = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingContent = this.db.prepare(
        'SELECT * FROM house_resident_snapshots WHERE resident_id = ? AND content_hash = ? LIMIT 1',
      ).get(snapshot.resident_id, contentHash);
      if (existingContent) {
        this.db.exec('COMMIT');
        return { snapshot: mapResidentSnapshot(existingContent), created: false };
      }

      const eventBounds = this.getHouseRuntimeEventBounds();
      if (snapshot.source_event_cursor > eventBounds.latest_cursor) {
        throw new Error('A continuity snapshot cannot claim a cursor ahead of the House event journal');
      }

      validateResidentSnapshotReferenceOwnership(this.db, snapshot.resident_id, snapshot.source_refs);

      if (snapshot.source_event_ids.length > 0) {
        const placeholders = snapshot.source_event_ids.map(() => '?').join(', ');
        const events = this.db.prepare(
          'SELECT event_id, resident_id, cursor FROM house_runtime_events ' +
          'WHERE event_id IN (' + placeholders + ')',
        ).all(...snapshot.source_event_ids);
        if (events.length !== snapshot.source_event_ids.length) {
          throw new Error('Every source event referenced by a continuity snapshot must exist in the House event journal');
        }
        for (const event of events) {
          if (event.resident_id !== snapshot.resident_id) {
            throw new Error('A continuity snapshot cannot reference another resident’s runtime event');
          }
          if (Number(event.cursor) > snapshot.source_event_cursor) {
            throw new Error('The continuity snapshot event cursor is behind one of its source events');
          }
        }
      }

      const latest = this.db.prepare(
        'SELECT source_event_cursor FROM house_resident_snapshots ' +
        'WHERE resident_id = ? ORDER BY source_event_cursor DESC, created_at DESC, id DESC LIMIT 1',
      ).get(snapshot.resident_id);
      if (latest && snapshot.source_event_cursor < Number(latest.source_event_cursor)) {
        throw new Error('A resident continuity snapshot cannot move its source event cursor backwards');
      }

      if (snapshot.trigger_event_id) {
        const priorTrigger = this.db.prepare(
          'SELECT * FROM house_resident_snapshots WHERE resident_id = ? AND trigger_event_id = ? LIMIT 1',
        ).get(snapshot.resident_id, snapshot.trigger_event_id);
        if (priorTrigger) {
          throw new Error('This trigger event has already produced a different continuity snapshot');
        }
      }

      const id = randomUUID();
      const pinnedAt = snapshot.trigger_type === 'manual' ? createdAt : null;
      this.db.prepare(`
        INSERT INTO house_resident_snapshots (
          id, resident_id, snapshot_version, trigger_type, trigger_event_id,
          source_event_cursor, source_event_ids, source_refs, snapshot_payload,
          content_hash, created_at, pinned_at
        ) VALUES (
          :id, :resident_id, :snapshot_version, :trigger_type, :trigger_event_id,
          :source_event_cursor, :source_event_ids, :source_refs, :snapshot_payload,
          :content_hash, :created_at, :pinned_at
        )
      `).run({
        ':id': id,
        ':resident_id': snapshot.resident_id,
        ':snapshot_version': snapshot.snapshot_version,
        ':trigger_type': snapshot.trigger_type,
        ':trigger_event_id': snapshot.trigger_event_id,
        ':source_event_cursor': snapshot.source_event_cursor,
        ':source_event_ids': JSON.stringify(snapshot.source_event_ids),
        ':source_refs': JSON.stringify(snapshot.source_refs),
        ':snapshot_payload': JSON.stringify(snapshot.payload),
        ':content_hash': contentHash,
        ':created_at': createdAt,
        ':pinned_at': pinnedAt,
      });
      // Keep a bounded automatic history while preserving every manually
      // created/pinned snapshot. Explicitly pinned records are outside the cap.
      this.db.prepare(`
        DELETE FROM house_resident_snapshots
        WHERE resident_id = ? AND pinned_at IS NULL
          AND id NOT IN (
            SELECT id FROM house_resident_snapshots
            WHERE resident_id = ? AND pinned_at IS NULL
            ORDER BY source_event_cursor DESC, created_at DESC, id DESC
            LIMIT 20
          )
      `).run(snapshot.resident_id, snapshot.resident_id);
      const row = this.db.prepare(
        'SELECT * FROM house_resident_snapshots WHERE id = ?',
      ).get(id);
      this.db.exec('COMMIT');
      return { snapshot: mapResidentSnapshot(row), created: true };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getResidentSnapshot(snapshotId) {
    if (typeof snapshotId !== 'string' || !snapshotId.trim()) return null;
    return mapResidentSnapshot(this.db.prepare(
      'SELECT * FROM house_resident_snapshots WHERE id = ?',
    ).get(snapshotId));
  }

  getLatestResidentSnapshot(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim()) return null;
    const row = this.db.prepare(
      'SELECT * FROM house_resident_snapshots WHERE resident_id = ? ' +
      'ORDER BY source_event_cursor DESC, created_at DESC, id DESC LIMIT 1',
    ).get(residentId);
    return mapResidentSnapshot(row);
  }

  listResidentSnapshots(residentId, { limit = 20 } = {}) {
    if (typeof residentId !== 'string' || !residentId.trim()) return [];
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 20;
    return this.db.prepare(
      'SELECT * FROM house_resident_snapshots WHERE resident_id = ? ' +
      'ORDER BY source_event_cursor DESC, created_at DESC, id DESC LIMIT ?',
    ).all(residentId, boundedLimit).map(mapResidentSnapshot);
  }

  setResidentSnapshotPinned(snapshotId, pinned = true) {
    if (typeof snapshotId !== 'string' || !snapshotId.trim() || typeof pinned !== 'boolean') {
      throw new TypeError('A snapshot ID and boolean pinned state are required');
    }
    const result = this.db.prepare(
      'UPDATE house_resident_snapshots SET pinned_at = ? WHERE id = ?',
    ).run(pinned ? new Date().toISOString() : null, snapshotId);
    if (Number(result.changes) !== 1) return null;
    const snapshot = this.getResidentSnapshot(snapshotId);
    this.pruneResidentSnapshots(snapshot.resident_id);
    return this.getResidentSnapshot(snapshotId);
  }

  pruneResidentSnapshots(residentId, keepAutomatic = 20) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        !Number.isInteger(keepAutomatic) || keepAutomatic < 1 || keepAutomatic > 100) {
      throw new TypeError('Snapshot retention requires a resident ID and a limit from 1 to 100');
    }
    return this.db.prepare(`
      DELETE FROM house_resident_snapshots
      WHERE resident_id = ? AND pinned_at IS NULL
        AND id NOT IN (
          SELECT id FROM house_resident_snapshots
          WHERE resident_id = ? AND pinned_at IS NULL
          ORDER BY source_event_cursor DESC, created_at DESC, id DESC
          LIMIT ?
        )
    `).run(residentId, residentId, keepAutomatic).changes;
  }

  filterResidentSnapshotReferences(residentId, sourceRefs = {}) {
    if (typeof residentId !== 'string' || !residentId.trim()) return {};
    const normalized = normalizeResidentSnapshotSourceRefs(sourceRefs);
    return filterResidentSnapshotReferenceOwnership(this.db, residentId, normalized);
  }

  getApplicableResidentSnapshot(residentId, scope = {}) {
    if (typeof residentId !== 'string' || !residentId.trim() ||
        !scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
    const candidates = [
      ['work_run_id', 'work_run_ids'],
      ['conversation_id', 'conversation_ids'],
      ['checkpoint_id', 'checkpoint_ids'],
      ['task_id', 'task_ids'],
      ['goal_id', 'goal_ids'],
    ].filter(([field]) => typeof scope[field] === 'string' && scope[field].trim());
    if (!candidates.length) return null;
    for (const snapshot of this.listResidentSnapshots(residentId, { limit: 100 })) {
      // References are point-in-time pointers: re-check current ownership and
      // existence before a snapshot is allowed into a runtime context.
      const validRefs = filterResidentSnapshotReferenceOwnership(
        this.db, residentId, snapshot.source_refs,
      );
      // A snapshot may contain a summary of several supporting records. If
      // any source was deleted or no longer belongs to this resident, reject
      // the whole snapshot rather than retaining content derived from it.
      const allSourceRefsStillValid = Object.entries(snapshot.source_refs).every(([field, ids]) =>
        Array.isArray(ids) && ids.length === (validRefs[field] || []).length,
      );
      if (!allSourceRefsStillValid) continue;
      const matchedScope = candidates.find(([scopeField, refField]) =>
        validRefs[refField]?.includes(scope[scopeField]),
      );
      if (!matchedScope) continue;
      return {
        ...snapshot,
        source_refs: validRefs,
        matched_scope: matchedScope[0],
        matched_scope_id: scope[matchedScope[0]],
      };
    }
    return null;
  }


  /**
   * Append one normalized assistant delta to the durable turn checkpoint.
   * Event sequence numbers make retries idempotent; writes are accepted only
   * while the House turn is still running.
   */
  appendConversationTurnStreamDelta(id, sequence, content) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('A House turn ID is required for stream persistence');
    }
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new TypeError('A positive runtime event sequence is required');
    }
    if (typeof content !== 'string' || content.length === 0) return false;

    // Each accepted delta is independently durable, but no longer concatenated
    // into an ever-growing TEXT value on the main turn row.
    const inserted = this.db.prepare(`
      INSERT INTO conversation_turn_stream_chunks (turn_id, sequence, content)
      SELECT :id, :sequence, :content
      WHERE EXISTS (
        SELECT 1 FROM conversation_turns
        WHERE id = :id AND status = 'running'
      )
        AND :sequence > COALESCE((
          SELECT MAX(sequence) FROM conversation_turn_stream_chunks WHERE turn_id = :id
        ), 0)
        AND :sequence > COALESCE((
          SELECT stream_sequence FROM conversation_turns WHERE id = :id
        ), 0)
      ON CONFLICT(turn_id, sequence) DO NOTHING
      RETURNING sequence
    `).get({ ':id': id, ':sequence': sequence, ':content': content });
    return Boolean(inserted);
  }

  /**
   * Return terminal turns with preserved partial output and no canonical
   * assistant message. These remain visible after a failure or server restart.
   */
  listConversationPartialTurns(conversation_id, limit = 10, options = {}) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 50)) : 10;
    const afterSequence = Number.isSafeInteger(options.after_message_sequence) && options.after_message_sequence >= 0
      ? options.after_message_sequence : null;
    return this.db.prepare(`
      SELECT turn.id, turn.resident_id, turn.conversation_id, turn.user_message_id,
             turn.assistant_message_id, turn.status, turn.error, turn.created_at,
             turn.started_at, turn.finished_at, turn.stream_content, turn.stream_sequence,
             turn.updated_at, ${conversationTurnStreamChunkProjection('turn')}
      FROM conversation_turns turn
      WHERE turn.conversation_id = :conversation_id
        AND turn.status NOT IN ('pending', 'running', 'completed')
        AND turn.assistant_message_id IS NULL
        AND (:after_sequence IS NULL OR EXISTS (
          SELECT 1 FROM conversation_messages message
          JOIN house_conversation_message_sequences history ON history.message_id = message.id
          WHERE message.id = turn.user_message_id
            AND message.conversation_id = turn.conversation_id
            AND history.sequence > :after_sequence
        ))
        AND (
          length(turn.stream_content) > 0 OR EXISTS (
            SELECT 1 FROM conversation_turn_stream_chunks chunk
            WHERE chunk.turn_id = turn.id
          )
        )
      ORDER BY turn.updated_at DESC, turn.created_at DESC, turn.rowid DESC
      LIMIT :limit
    `).all({ ':conversation_id': conversation_id, ':limit': boundedLimit, ':after_sequence': afterSequence })
      .map(mapConversationTurnRow);
  }

  completeConversationTurn(id, assistant_message) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.getConversationTurn(id);
      if (!turn || turn.status !== 'running') {
        throw new Error('Only a running conversation turn can be completed');
      }
      this.db.prepare(`
        INSERT INTO conversation_messages
          (id, conversation_id, role, content, metadata, created_at)
        VALUES (:id, :conversation_id, 'assistant', :content, :metadata, CURRENT_TIMESTAMP)
      `).run({
        ':id': assistant_message.id,
        ':conversation_id': turn.conversation_id,
        ':content': assistant_message.content,
        ':metadata': assistant_message.metadata
          ? (typeof assistant_message.metadata === 'string' ? assistant_message.metadata : JSON.stringify(assistant_message.metadata))
          : null,
      });
      this.db.prepare(`
        UPDATE conversation_turns
        SET status = 'completed', assistant_message_id = :assistant_message_id,
            stream_content = '', stream_sequence = 0,
            error = NULL, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = CURRENT_TIMESTAMP
        WHERE id = :id AND status = 'running'
      `).run({ ':assistant_message_id': assistant_message.id, ':id': id });
      // The canonical assistant message is committed in this transaction;
      // only then can the temporary recovery chunks be released.
      this.db.prepare('DELETE FROM conversation_turn_stream_chunks WHERE turn_id = :id')
        .run({ ':id': id });
      this.db.exec('COMMIT');
      return {
        turn: this.getConversationTurn(id),
        assistant_message: this.getConversationMessage(assistant_message.id),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #markResidentProviderOutcomeUncertain(residentId, reason, holdReason = 'provider_outcome_uncertain') {
    if (typeof residentId !== 'string' || !residentId) return;
    const key = `resident_autonomy:${residentId}`;
    const row = this.db.prepare(
      'SELECT value FROM house_settings WHERE key = :key'
    ).get({ ':key': key });
    let settings = {};
    try { settings = row ? JSON.parse(row.value) : {}; } catch { settings = {}; }

    const previous = settings.lifecycle && typeof settings.lifecycle === 'object'
      ? settings.lifecycle : {};
    const now = new Date().toISOString();
    settings.lifecycle = {
      ...previous,
      mode: 'asleep',
      phase: 'asleep',
      reason: holdReason,
      last_session_slices: previous.session_slices || 0,
      last_session_started_at: previous.session_started_at || null,
      last_session_ended_at: now,
      last_session_id: previous.session_id || null,
      session_id: null,
      session_slices: 0,
      session_started_at: null,
      rest_until: null,
      rest_kind: null,
      rest_source_turn_id: null,
      current_action: null,
      current_intention_id: null,
    };
    settings.next_wake_at = null;
    settings.last_status = 'blocked_uncertain';
    settings.last_error = String(reason || 'Provider outcome is uncertain');

    this.db.prepare(`
      INSERT INTO house_settings (key, value, updated_at)
      VALUES (:key, :value, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = CURRENT_TIMESTAMP
    `).run({ ':key': key, ':value': JSON.stringify(settings) });
  }

  markConversationTurnUncertain(id, error) {
    const reason = String(error || 'Runtime outcome is uncertain; backend cancellation was not confirmed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.getConversationTurn(id);
      if (!turn || turn.status !== 'running') {
        this.db.exec('COMMIT');
        return turn;
      }

      // House has stopped consuming this stream and cannot dispatch more
      // capabilities, but the provider may still be generating. Keep this
      // House turn running as a durable no-resend barrier until cancellation
      // is confirmed or startup recovery reconciles the interrupted turn.
      this.db.prepare(`
        UPDATE conversation_turn_tool_calls
        SET status = 'not_executed', awaiting_approval = 0,
            error = COALESCE(error, 'House runtime ended before capability execution began'),
            finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
            updated_at = CURRENT_TIMESTAMP
        WHERE turn_id = :turn_id AND status = 'requested'
      `).run({ ':turn_id': id });
      this.db.prepare(`
        UPDATE conversation_turn_tool_calls
        SET status = 'uncertain',
            error = COALESCE(error, 'House runtime ended while capability execution outcome was unknown'),
            finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
            updated_at = CURRENT_TIMESTAMP
        WHERE turn_id = :turn_id AND status = 'executing'
      `).run({ ':turn_id': id });

      const updated = this.db.prepare(`
        UPDATE conversation_turns
        SET error = COALESCE(error, :error), updated_at = CURRENT_TIMESTAMP
        WHERE id = :id AND status = 'running'
      `).run({ ':id': id, ':error': reason });

      if (Number(updated.changes) === 1) {
        // Match startup reconciliation: interrupt only checkpoints carrying
        // exact provenance for this turn. Conversation membership alone is
        // insufficient because unrelated work can share the same conversation.
        this.db.prepare(`
          UPDATE house_work_checkpoints
          SET status = 'interrupted', updated_at = CURRENT_TIMESTAMP
          WHERE status = 'active'
            AND resident_id = :resident_id
            AND (
              source_turn_id = :turn_id
              OR active_attempt_key = :attempt_key
              OR associated_attempt_key = :attempt_key
              OR EXISTS (
                SELECT 1
                FROM json_each(COALESCE(house_work_checkpoints.source_event_ids, '[]')) source
                WHERE source.value = :turn_id
              )
            )
        `).run({
          ':resident_id': turn.resident_id,
          ':turn_id': turn.id,
          ':attempt_key': turn.idempotency_key,
        });
        this.#markResidentProviderOutcomeUncertain(turn.resident_id, reason);
      }

      this.db.exec('COMMIT');
      return this.getConversationTurn(id);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  failConversationTurn(id, error) {
    this.db.prepare(`
      UPDATE conversation_turns
      SET status = 'failed', error = :error,
          finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = CURRENT_TIMESTAMP
      WHERE id = :id AND status IN ('pending','running')
    `).run({ ':id': id, ':error': String(error || 'Resident runtime failed') });
    return this.getConversationTurn(id);
  }

  cancelConversationTurn(id, reason = 'Cancelled by House owner') {
    this.db.prepare(`
      UPDATE conversation_turns
      SET status = 'cancelled', error = :error,
          finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = CURRENT_TIMESTAMP
      WHERE id = :id AND status IN ('pending', 'running')
    `).run({ ':id': id, ':error': String(reason || 'Cancelled by House owner') });
    return this.getConversationTurn(id);
  }

  recoverInterruptedConversationTurns() {
    // Turn state, tool uncertainty, and checkpoint interruption commit as one
    // unit. DatabaseStorage exposes the SQLite connection's exec/prepare API,
    // so use the same explicit transaction pattern as the other atomic writes.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Pending and admission-queued turns have not entered the runtime.
      // A running turn is provider-uncertain only after its durable runtime
      // boundary (unknown/dispatching/in-flight) or an unresolved attempt.
      this.db.prepare(`
        UPDATE house_provider_attempts SET status='uncertain',
          error_code=COALESCE(error_code,'house_restart_unresolved'),
          finished_at=COALESCE(finished_at,CURRENT_TIMESTAMP),
          wall_duration_ms=COALESCE(wall_duration_ms,MAX(0,(julianday('now')-julianday(started_at))*86400000))
        WHERE status IN ('dispatching','running')
          AND turn_id IN (SELECT id FROM conversation_turns WHERE status='running')
      `).run();
      const uncertainResidents=this.db.prepare(`
        SELECT DISTINCT t.resident_id FROM conversation_turns t
        WHERE t.status='running'
          AND (t.dispatch_state IN ('unknown','dispatching','in_flight')
            OR EXISTS(SELECT 1 FROM house_provider_attempts p WHERE p.turn_id=t.id AND p.status='uncertain'))
      `).all().map(row=>row.resident_id).filter(Boolean);

      // Requests that never crossed the durable execution boundary are known
      // not to have run. An executing call may have produced an external effect;
      // preserve that uncertainty and never automatically replay it.
      this.db.prepare(`
        UPDATE conversation_turn_tool_calls
        SET status = 'not_executed', awaiting_approval = 0,
            error = COALESCE(error, 'Server restarted before capability execution began'),
            finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE status = 'requested'
          AND turn_id IN (SELECT id FROM conversation_turns WHERE status IN ('pending','running'))
      `).run();
      this.db.prepare(`
        UPDATE conversation_turn_tool_calls
        SET status = 'uncertain',
            error = COALESCE(error, 'Server restarted while capability execution outcome was unknown'),
            finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE status = 'executing'
          AND turn_id IN (SELECT id FROM conversation_turns WHERE status IN ('pending','running'))
      `).run();
      // Interrupt only checkpoints with exact provenance for one of the
      // turns being recovered. Conversation membership alone is insufficient:
      // a conversation can contain several unrelated pieces of resident work.
      // source_event_ids remains an exact-ID fallback for older snapshots.
      this.db.prepare(`
        UPDATE house_work_checkpoints
        SET status = 'interrupted', updated_at = CURRENT_TIMESTAMP
        WHERE status = 'active'
          AND (
            source_turn_id IN (
              SELECT t.id
              FROM conversation_turns t
              WHERE t.resident_id = house_work_checkpoints.resident_id
                AND t.status IN ('pending','running')
            )
            OR EXISTS (
              SELECT 1
              FROM conversation_turns t
              WHERE t.resident_id = house_work_checkpoints.resident_id
                AND t.status IN ('pending','running')
                AND (
                  t.idempotency_key = house_work_checkpoints.active_attempt_key
                  OR t.idempotency_key = house_work_checkpoints.associated_attempt_key
                )
            )
            OR EXISTS (
              SELECT 1
              FROM json_each(COALESCE(house_work_checkpoints.source_event_ids, '[]')) source
              JOIN conversation_turns t ON t.id = source.value
              WHERE t.resident_id = house_work_checkpoints.resident_id
                AND t.status IN ('pending','running')
            )
          )
      `).run();
      const result = this.db.prepare(`
        UPDATE conversation_turns
        SET status='interrupted',
            error=CASE WHEN status='pending'
              THEN COALESCE(error,'Server restarted before provider dispatch; turn was not dispatched')
              WHEN error IS NULL OR error=''
              THEN 'Server restarted before the turn reached a terminal state'
              ELSE error || ' (server restarted before runtime outcome was reconciled)' END,
            dispatch_state=CASE WHEN status='pending' THEN 'not_dispatched' ELSE dispatch_state END,
            finished_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),updated_at=CURRENT_TIMESTAMP
        WHERE status IN ('pending','running')
      `).run();
      const unresolvedCapabilityCalls=this.db.prepare(`
        SELECT t.resident_id, t.status AS turn_status,
               c.capability, c.arguments, c.result, c.status, c.awaiting_approval
        FROM conversation_turns t
        JOIN conversation_turn_tool_calls c ON c.turn_id=t.id
        WHERE t.status='interrupted'
          AND c.status IN ('executing','uncertain','failed')
          AND NOT EXISTS(
            SELECT 1 FROM conversation_turn_tool_call_reviews r
            WHERE r.turn_id=c.turn_id AND r.call_id=c.call_id
              AND r.rowid=(SELECT MAX(r2.rowid) FROM conversation_turn_tool_call_reviews r2
                WHERE r2.turn_id=c.turn_id AND r2.call_id=c.call_id)
              AND r.decision IN ('confirmed_applied','confirmed_not_applied')
          )
      `).all();
      // Only operations that could have changed House state create a resident-wide
      // recovery hold. Read-only calls and approvals that never crossed the
      // execution boundary are not interrupted side effects.
      const capabilityUncertainResidents=[...new Set(unresolvedCapabilityCalls
        .filter(row => requiresCapabilityOutcomeReview({
          capability: row.capability,
          arguments: row.arguments,
          result: row.result,
          status: row.status,
          awaiting_approval: Number(row.awaiting_approval) === 1,
        }, row.turn_status))
        .map(row => row.resident_id).filter(Boolean))];
      for(const residentId of uncertainResidents){
        this.#markResidentProviderOutcomeUncertain(
          residentId,'House restarted while a provider request was unresolved; backend completion could not be confirmed',
          'provider_outcome_uncertain',
        );
      }
      for(const residentId of capabilityUncertainResidents){
        if(uncertainResidents.includes(residentId))continue;
        this.#markResidentProviderOutcomeUncertain(
          residentId,'An interrupted capability may have produced an external side effect and requires owner evidence',
          'capability_outcome_uncertain',
        );
      }
      this.db.exec('COMMIT');
      return Number(result.changes);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // ==================== Native Conversation Tool Journal ====================

  getConversationTurnToolCall(turnId, callId) {
    const row = this.db.prepare(
      'SELECT * FROM conversation_turn_tool_calls WHERE turn_id = :turn_id AND call_id = :call_id'
    ).get({ ':turn_id': turnId, ':call_id': callId });
    if (!row) return null;
    return { ...row, arguments: JSON.parse(row.arguments), result: row.result ? JSON.parse(row.result) : null };
  }

  listConversationTurnToolCalls(turnId) {
    return this.db.prepare(
      'SELECT * FROM conversation_turn_tool_calls WHERE turn_id = :turn_id ORDER BY created_at ASC, rowid ASC'
    ).all({ ':turn_id': turnId }).map(row => ({
      ...row, arguments: JSON.parse(row.arguments), result: row.result ? JSON.parse(row.result) : null,
    }));
  }

  listConversationTurnToolCallReviews(turnId, callId) {
    return this.db.prepare(`
      SELECT id, turn_id, call_id, decision, evidence_note, external_reference,
             reviewed_by, created_at
      FROM conversation_turn_tool_call_reviews
      WHERE turn_id = :turn_id AND call_id = :call_id
      ORDER BY created_at ASC, rowid ASC
    `).all({ ':turn_id': turnId, ':call_id': callId });
  }

  recordConversationTurnToolCallReview({
    turn_id, call_id, decision, evidence_note, external_reference = null,
  }) {
    const allowedDecisions = new Set([
      'confirmed_applied', 'confirmed_not_applied',
      'unable_to_determine', 'deferred',
    ]);
    if (!turn_id || !call_id || !allowedDecisions.has(decision)) {
      throw new TypeError('A turn, call ID, and supported owner reconciliation decision are required');
    }
    if (typeof evidence_note !== 'string' || !evidence_note.trim() || evidence_note.length > 4000) {
      throw new TypeError('Owner reconciliation requires a non-empty evidence note of at most 4000 characters');
    }
    if (external_reference !== null &&
        (typeof external_reference !== 'string' || external_reference.length > 1000)) {
      throw new TypeError('External reference must be a string of at most 1000 characters');
    }
    const call = this.getConversationTurnToolCall(turn_id, call_id);
    if (!call) throw new Error('Native tool journal call not found');
    this.db.prepare(`
      INSERT INTO conversation_turn_tool_call_reviews
        (id, turn_id, call_id, decision, evidence_note, external_reference, reviewed_by)
      VALUES (:id, :turn_id, :call_id, :decision, :evidence_note, :external_reference, 'owner')
    `).run({
      ':id': createId(),
      ':turn_id': turn_id,
      ':call_id': call_id,
      ':decision': decision,
      ':evidence_note': evidence_note.trim(),
      ':external_reference': external_reference,
    });
    return this.listConversationTurnToolCallReviews(turn_id, call_id).at(-1);
  }

  recordConversationTurnToolCall({ turn_id, call_id, capability, arguments: callArguments = {}, status, result = null, error = null }) {
    if (!turn_id || !call_id || !capability || !status) {
      throw new TypeError('A turn, call ID, capability, and journal status are required');
    }
    const serializedArguments = JSON.stringify(callArguments);
    if (serializedArguments.length > 16384) {
      throw new Error('Native tool journal arguments exceed the 16KB limit');
    }
    // Capability results are returned to the resident in full, but the durable
    // audit journal has a deliberately bounded payload. Preserve ordinary
    // results verbatim and store an explicitly marked preview for oversized
    // results so a large read/search response cannot strand an already-run
    // capability in the executing state.
    const serializedResult = result === null ? null : serializeToolJournalResult(result);

    if (status === 'requested') {
      const turn = this.getConversationTurn(turn_id);
      if (!turn || turn.status !== 'running') throw new Error('Tool call requires a running House turn');
      this.db.prepare(`
        INSERT INTO conversation_turn_tool_calls
          (id, turn_id, call_id, capability, arguments, status)
        VALUES (:id, :turn_id, :call_id, :capability, :arguments, 'requested')
      `).run({
        ':id': createId(), ':turn_id': turn_id, ':call_id': call_id,
        ':capability': capability, ':arguments': serializedArguments,
      });
    } else {
      if (status === 'awaiting_approval') {
        const updated = this.db.prepare(`
          UPDATE conversation_turn_tool_calls
          SET awaiting_approval = 1, updated_at = CURRENT_TIMESTAMP
          WHERE turn_id = :turn_id AND call_id = :call_id AND status = 'requested'
        `).run({ ':turn_id': turn_id, ':call_id': call_id });
        if (Number(updated.changes) !== 1) {
          throw new Error(`Invalid native tool journal transition to awaiting_approval for call ${call_id}`);
        }
        return this.getConversationTurnToolCall(turn_id, call_id);
      }

      // markConversationTurnUncertain() provisionally closes calls when provider
      // cancellation cannot be confirmed. The same live runtime may still be
      // unwinding its capability executor and can report a definitive outcome.
      // Accept only those exact interruption markers here; restart-recovered
      // uncertainty and ordinary terminal outcomes remain immutable.
      const currentCall = this.getConversationTurnToolCall(turn_id, call_id);
      if (!currentCall) throw new Error('Native tool journal call not found');
      const liveInterruptionNotExecuted =
        currentCall.status === 'not_executed' &&
        currentCall.error === 'House runtime ended before capability execution began' &&
        status === 'not_executed';
      const liveInterruptionExecuting =
        currentCall.status === 'uncertain' &&
        currentCall.error === 'House runtime ended while capability execution outcome was unknown' &&
        ['succeeded', 'failed', 'not_executed', 'uncertain'].includes(status);
      if (liveInterruptionNotExecuted || liveInterruptionExecuting) {
        const updated = this.db.prepare(`
          UPDATE conversation_turn_tool_calls
          SET status = :status,
              awaiting_approval = 0,
              error = CASE
                WHEN :status = 'succeeded' THEN NULL
                WHEN :error IS NOT NULL THEN :error
                ELSE error
              END,
              result = CASE WHEN :result IS NOT NULL THEN :result ELSE result END,
              finished_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE turn_id = :turn_id AND call_id = :call_id
            AND status = :current_status AND error = :interruption_error
        `).run({
          ':turn_id': turn_id,
          ':call_id': call_id,
          ':status': status,
          ':error': error === null ? null : String(error),
          ':result': ['failed', 'succeeded', 'not_executed'].includes(status) ? serializedResult : null,
          ':current_status': currentCall.status,
          ':interruption_error': currentCall.error,
        });
        if (Number(updated.changes) !== 1) {
          throw new Error(`Native tool journal changed while settling interrupted call ${call_id}`);
        }
        return this.getConversationTurnToolCall(turn_id, call_id);
      }

      const transitions = {
        executing: { from: 'requested', set: "status = 'executing', awaiting_approval = 0, started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP" },
        succeeded: { from: 'executing', set: "status = 'succeeded', result = :result, finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP" },
        failed: { from: 'executing', where: "status IN (:from, 'requested')", set: "status = 'failed', awaiting_approval = 0, error = :error, result = :result, finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP" },
        // Admission can be journaled as executing before the final revocation/cancellation check.
        // If that check proves the operation never began, preserve the explicit not_executed outcome.
        not_executed: { from: 'requested', where: "status IN (:from, 'executing')", set: "status = 'not_executed', awaiting_approval = 0, error = :error, result = :result, finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP" },
        uncertain: { from: 'executing', set: "status = 'uncertain', error = :error, finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP" },
      };
      const transition = transitions[status];
      if (!transition) throw new TypeError(`Unsupported native tool journal status: ${status}`);
      const params = { ':turn_id': turn_id, ':call_id': call_id, ':from': transition.from };
      if (['failed', 'not_executed', 'uncertain'].includes(status)) {
        params[':error'] = error === null ? null : String(error);
      }
      if (['failed', 'succeeded', 'not_executed'].includes(status)) params[':result'] = serializedResult;
      const updated = this.db.prepare(`
        UPDATE conversation_turn_tool_calls
        SET ${transition.set}
        WHERE turn_id = :turn_id AND call_id = :call_id AND ${transition.where || 'status = :from'}
      `).run(params);
      if (Number(updated.changes) !== 1) {
        throw new Error(`Invalid native tool journal transition to ${status} for call ${call_id}`);
      }
    }
    return this.getConversationTurnToolCall(turn_id, call_id);
  }

  // ==================== Shared Directory Access ====================

  listSharedDirectories() {
    const rows = this.db.prepare(
      'SELECT id, name, canonical_path, active, source, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_shared_directories ORDER BY created_at ASC, name COLLATE NOCASE ASC'
    ).all();
    const grants = this.db.prepare(
      'SELECT directory_id, resident_id, permission, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_directory_resident_grants WHERE directory_id = :directory_id ORDER BY resident_id'
    );
    return rows.map(row => ({
      ...row,
      active: row.active === 1,
      grants: grants.all({ ':directory_id': row.id }),
    }));
  }

  getSharedDirectory(directoryId) {
    if (typeof directoryId !== 'string' || !directoryId.trim()) return null;
    const row = this.db.prepare(
      'SELECT id, name, canonical_path, active, source, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_shared_directories WHERE id = :id'
    ).get({ ':id': directoryId });
    if (!row) return null;
    const grants = this.db.prepare(
      'SELECT directory_id, resident_id, permission, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_directory_resident_grants WHERE directory_id = :directory_id ORDER BY resident_id'
    ).all({ ':directory_id': row.id });
    return { ...row, active: row.active === 1, grants };
  }

  createSharedDirectory({ id = createId(), name, canonical_path, source = 'owner' } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      throw new Error('Directory name must contain 1 to 80 characters');
    }
    if (typeof canonical_path !== 'string' || !canonical_path.trim()) {
      throw new Error('A canonical directory path is required');
    }
    if (!['owner', 'legacy_workspace'].includes(source)) {
      throw new Error('Unsupported shared directory source');
    }
    this.db.prepare(
      'INSERT INTO house_shared_directories (id, name, canonical_path, active, source, created_at, updated_at) VALUES (:id, :name, :canonical_path, 1, :source, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)'
    ).run({
      ':id': id,
      ':name': name.trim(),
      ':canonical_path': canonical_path,
      ':source': source,
    });
    return this.getSharedDirectory(id);
  }

  updateSharedDirectory(directoryId, updates = {}) {
    const existing = this.getSharedDirectory(directoryId);
    if (!existing) return null;
    const fields = [];
    const params = { ':id': directoryId };
    if (updates.name !== undefined) {
      if (typeof updates.name !== 'string' || !updates.name.trim() || updates.name.trim().length > 80) {
        throw new Error('Directory name must contain 1 to 80 characters');
      }
      fields.push('name = :name');
      params[':name'] = updates.name.trim();
    }
    if (updates.active !== undefined) {
      if (typeof updates.active !== 'boolean') throw new Error('Directory active state must be a boolean');
      fields.push('active = :active');
      params[':active'] = updates.active ? 1 : 0;
    }
    if (!fields.length) return existing;
    fields.push('updated_at = CURRENT_TIMESTAMP');
    this.db.prepare(
      'UPDATE house_shared_directories SET ' + fields.join(', ') + ' WHERE id = :id'
    ).run(params);
    return this.getSharedDirectory(directoryId);
  }

  deleteSharedDirectory(directoryId) {
    if (!this.getSharedDirectory(directoryId)) return false;
    return Number(this.db.prepare(
      'DELETE FROM house_shared_directories WHERE id = :id'
    ).run({ ':id': directoryId }).changes) === 1;
  }

  setSharedDirectoryGrant(directoryId, residentId, permission) {
    if (!this.getSharedDirectory(directoryId)) throw new Error('Shared directory not found');
    if (!this.getResident(residentId)) throw new Error('Resident not found');
    if (permission === null) {
      this.db.prepare(
        'DELETE FROM house_directory_resident_grants WHERE directory_id = :directory_id AND resident_id = :resident_id'
      ).run({ ':directory_id': directoryId, ':resident_id': residentId });
      return null;
    }
    if (!['read', 'read_write'].includes(permission)) {
      throw new Error('Directory permission must be read or read_write');
    }
    this.db.prepare(
      'INSERT INTO house_directory_resident_grants (directory_id, resident_id, permission, created_at, updated_at) VALUES (:directory_id, :resident_id, :permission, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT(directory_id, resident_id) DO UPDATE SET permission = excluded.permission, updated_at = CURRENT_TIMESTAMP'
    ).run({
      ':directory_id': directoryId,
      ':resident_id': residentId,
      ':permission': permission,
    });
    return this.db.prepare(
      'SELECT directory_id, resident_id, permission, datetime(created_at) AS created_at, datetime(updated_at) AS updated_at FROM house_directory_resident_grants WHERE directory_id = :directory_id AND resident_id = :resident_id'
    ).get({ ':directory_id': directoryId, ':resident_id': residentId }) || null;
  }

  getResidentSharedDirectory(directoryId, residentId) {
    if (typeof directoryId !== 'string' || !directoryId.trim() ||
        typeof residentId !== 'string' || !residentId.trim()) return null;
    const row = this.db.prepare(
      'SELECT d.id, d.name, d.canonical_path, d.source, d.active, g.permission FROM house_shared_directories d JOIN house_directory_resident_grants g ON g.directory_id = d.id WHERE d.id = :directory_id AND g.resident_id = :resident_id AND d.active = 1'
    ).get({ ':directory_id': directoryId, ':resident_id': residentId });
    return row ? { ...row, active: row.active === 1 } : null;
  }

  listResidentSharedDirectories(residentId) {
    if (typeof residentId !== 'string' || !residentId.trim()) return [];
    return this.db.prepare(
      'SELECT d.id, d.name, d.canonical_path, d.source, g.permission FROM house_shared_directories d JOIN house_directory_resident_grants g ON g.directory_id = d.id WHERE g.resident_id = :resident_id AND d.active = 1 ORDER BY d.name COLLATE NOCASE ASC, d.id ASC'
    ).all({ ':resident_id': residentId });
  }

  // ==================== Resident Capability Controls ====================

  listResidentCapabilityControls(residentId) {
    return this.db.prepare(`
      SELECT capability, enabled, datetime(updated_at) AS updated_at
      FROM resident_capability_controls WHERE resident_id = :resident_id
      ORDER BY capability
    `).all({ ':resident_id': residentId }).map(row => ({ ...row, enabled: row.enabled === 1 }));
  }

  isResidentCapabilityEnabled(residentId, capability) {
    if (!isResidentCapability(capability)) return false;
    const row = this.db.prepare(`
      SELECT enabled FROM resident_capability_controls
      WHERE resident_id = :resident_id AND capability = :capability
    `).get({ ':resident_id': residentId, ':capability': capability });
    return row ? row.enabled === 1 : !RESIDENT_CAPABILITIES_REQUIRING_EXPLICIT_GRANT.includes(capability);
  }

  setResidentCapabilityEnabled(residentId, capability, enabled) {
    if (!isResidentCapability(capability)) throw new Error('Unknown resident capability');
    if (typeof enabled !== 'boolean') throw new Error('Capability enabled must be a boolean');
    this.db.prepare(`
      INSERT INTO resident_capability_controls (resident_id, capability, enabled, updated_at)
      VALUES (:resident_id, :capability, :enabled, CURRENT_TIMESTAMP)
      ON CONFLICT(resident_id, capability) DO UPDATE SET
        enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP
    `).run({
      ':resident_id': residentId, ':capability': capability, ':enabled': enabled ? 1 : 0,
    });
    return { resident_id: residentId, capability, enabled: this.isResidentCapabilityEnabled(residentId, capability) };
  }

  // ==================== House Agency Domain ====================

  #assertResidentReferences(residentId, references = {}) {
    for (const [field, getter, label] of [
      ['goal_id', id => this.getGoal(id), 'Goal'],
      ['task_id', id => this.getTask(id), 'Task'],
      ['conversation_id', id => this.getConversation(id), 'Conversation'],
    ]) {
      const id = references[field];
      if (id === undefined || id === null || id === '') continue;
      const record = getter(id);
      if (!record || record.resident_id !== residentId) {
        throw new Error(`${label} must belong to the same resident`);
      }
    }
  }

  createGoal(input) {
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_goals
        (id, resident_id, title, description, status, priority, rationale, review_at)
      VALUES (:id, :resident_id, :title, :description, :status, :priority, :rationale, :review_at)
    `).run({
      ':id': id,
      ':resident_id': input.resident_id,
      ':title': input.title,
      ':description': input.description || '',
      ':status': input.status || 'active',
      ':priority': input.priority ?? 3,
      ':rationale': input.rationale || null,
      ':review_at': input.review_at || null,
    });
    return this.getGoal(id);
  }

  getGoal(id) {
    return this.db.prepare('SELECT * FROM house_goals WHERE id = :id').get({ ':id': id }) || null;
  }

  listGoals(residentId, options = {}) {
    const { status, limit = 100, offset = 0 } = options;
    return this.db.prepare(`
      SELECT * FROM house_goals
      WHERE resident_id = :resident_id AND (:status IS NULL OR status = :status)
      ORDER BY priority ASC, created_at DESC LIMIT :limit OFFSET :offset
    `).all({ ':resident_id': residentId, ':status': status || null, ':limit': limit, ':offset': offset });
  }

  updateGoal(id, updates = {}) {
    const existing = this.getGoal(id);
    if (!existing) return null;
    const allowed = ['title', 'description', 'status', 'priority', 'rationale', 'review_at'];
    const fields = [];
    const params = { ':id': id };
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        fields.push(`${key} = :${key}`);
        params[`:${key}`] = updates[key];
      }
    }
    if (fields.length) {
      fields.push('updated_at = CURRENT_TIMESTAMP');
      this.db.prepare(`UPDATE house_goals SET ${fields.join(', ')} WHERE id = :id`).run(params);
    }
    return this.getGoal(id);
  }

  createTask(input) {
    if (!this.getResident(input.resident_id)) throw new Error('Task owner resident does not exist');
    if (input.goal_id) {
      const goal = this.getGoal(input.goal_id);
      if (!goal || goal.resident_id !== input.resident_id) {
        throw new Error('Task goal must belong to the same resident');
      }
    }
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_tasks
        (id, resident_id, goal_id, title, description, status, priority, due_at, next_action, provenance)
      VALUES (:id, :resident_id, :goal_id, :title, :description, :status, :priority, :due_at, :next_action, :provenance)
    `).run({
      ':id': id,
      ':resident_id': input.resident_id,
      ':goal_id': input.goal_id || null,
      ':title': input.title,
      ':description': input.description || '',
      ':status': input.status || 'pending',
      ':priority': input.priority ?? 3,
      ':due_at': input.due_at || null,
      ':next_action': input.next_action || null,
      ':provenance': JSON.stringify(input.provenance || {}),
    });
    return this.getTask(id);
  }

  getTask(id) {
    const row = this.db.prepare('SELECT * FROM house_tasks WHERE id = :id').get({ ':id': id });
    return row ? { ...row, provenance: JSON.parse(row.provenance) } : null;
  }

  listTasks(residentId, options = {}) {
    const { goal_id, status, limit = 100, offset = 0 } = options;
    return this.db.prepare(`
      SELECT * FROM house_tasks
      WHERE resident_id = :resident_id
        AND (:goal_id IS NULL OR goal_id = :goal_id)
        AND (:status IS NULL OR status = :status)
      ORDER BY priority ASC, created_at DESC LIMIT :limit OFFSET :offset
    `).all({
      ':resident_id': residentId, ':goal_id': goal_id || null,
      ':status': status || null, ':limit': limit, ':offset': offset,
    }).map(row => ({ ...row, provenance: JSON.parse(row.provenance) }));
  }

  updateTask(id, updates = {}) {
    const existing = this.getTask(id);
    if (!existing) return null;
    if (updates.goal_id) {
      const goal = this.getGoal(updates.goal_id);
      if (!goal || goal.resident_id !== existing.resident_id) {
        throw new Error('Task goal must belong to the same resident');
      }
    }
    const allowed = ['goal_id', 'title', 'description', 'status', 'priority', 'due_at', 'next_action', 'provenance'];
    const fields = [];
    const params = { ':id': id };
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        fields.push(`${key} = :${key}`);
        params[`:${key}`] = key === 'provenance' ? JSON.stringify(updates[key] || {}) : updates[key];
      }
    }
    if (fields.length) {
      fields.push('updated_at = CURRENT_TIMESTAMP');
      this.db.prepare(`UPDATE house_tasks SET ${fields.join(', ')} WHERE id = :id`).run(params);
    }
    return this.getTask(id);
  }

  createProject(input) {
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_projects (id, owner_resident_id, title, description, status, shared_context)
      VALUES (:id, :owner, :title, :description, :status, :context)
    `).run({
      ':id': id, ':owner': input.owner_resident_id, ':title': input.title,
      ':description': input.description || '', ':status': input.status || 'active',
      ':context': JSON.stringify(input.shared_context || {}),
    });
    this.db.prepare(`
      INSERT INTO house_project_members (project_id, resident_id, role)
      VALUES (:project_id, :resident_id, 'owner')
    `).run({ ':project_id': id, ':resident_id': input.owner_resident_id });
    return this.getProject(id);
  }

  getProject(id) {
    const row = this.db.prepare('SELECT * FROM house_projects WHERE id = :id').get({ ':id': id });
    if (!row) return null;
    return {
      ...row,
      shared_context: JSON.parse(row.shared_context),
      members: this.db.prepare('SELECT resident_id, role, joined_at FROM house_project_members WHERE project_id = :id')
        .all({ ':id': id }),
    };
  }

  listProjects(residentId) {
    return this.db.prepare(`
      SELECT p.* FROM house_projects p
      JOIN house_project_members m ON m.project_id = p.id
      WHERE m.resident_id = :resident_id ORDER BY p.created_at DESC
    `).all({ ':resident_id': residentId }).map(row => this.getProject(row.id));
  }

  addAgencyActivity(input) {
    if (!this.getResident(input.resident_id)) throw new Error('Activity owner resident does not exist');
    this.#assertResidentReferences(input.resident_id, input);
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_agency_activity
        (id, resident_id, goal_id, task_id, activity_type, status, summary, details)
      VALUES (:id, :resident_id, :goal_id, :task_id, :type, :status, :summary, :details)
    `).run({
      ':id': id, ':resident_id': input.resident_id, ':goal_id': input.goal_id || null,
      ':task_id': input.task_id || null, ':type': input.activity_type,
      ':status': input.status || 'recorded', ':summary': input.summary,
      ':details': JSON.stringify(input.details || {}),
    });
    return this.getAgencyActivity(id);
  }

  getAgencyActivity(id) {
    const row = this.db.prepare('SELECT * FROM house_agency_activity WHERE id = :id').get({ ':id': id });
    return row ? { ...row, details: JSON.parse(row.details) } : null;
  }

  listAgencyActivity(residentId, options = {}) {
    const { limit = 100, offset = 0 } = options;
    const params = { ':resident_id': residentId, ':limit': limit, ':offset': offset };
    let cursorClause = '';
    const hasCursor = typeof options.after_occurred_at === 'string' &&
      Number.isFinite(Date.parse(options.after_occurred_at));
    if (hasCursor) {
      params[':after_occurred_at'] = options.after_occurred_at;
      if (typeof options.after_event_id === 'string' && options.after_event_id.startsWith('message:')) {
        // Conversation messages sort before other same-second experience events.
        cursorClause = " AND (datetime(created_at) > datetime(:after_occurred_at) OR " +
          "datetime(created_at) = datetime(:after_occurred_at))";
      } else if (typeof options.after_event_id === 'string' && options.after_event_id) {
        params[':after_event_id'] = options.after_event_id;
        cursorClause = " AND (datetime(created_at) > datetime(:after_occurred_at) OR " +
          "(datetime(created_at) = datetime(:after_occurred_at) AND ('activity:' || id) > :after_event_id))";
      } else {
        cursorClause = ' AND datetime(created_at) > datetime(:after_occurred_at)';
      }
    }
    const lifecycleClause = options.excludeDreamingLifecycle === true
      ? " AND CASE WHEN json_valid(details) THEN COALESCE(json_extract(details, '$.source'), '') ELSE '' END != 'house-dreaming'"
      : '';
    // This exact failure shape is a scheduler admission refusal, not a
    // resident experience. Apply it in SQL before LIMIT/OFFSET so a burst
    // cannot occupy the entire bounded reflection window.
    const autonomyCycleFailureNoiseClause = options.excludeAutonomyCycleFailureNoise === true
      ? " AND NOT (activity_type = 'decision' AND status = 'failed' " +
        "AND summary = 'Resident autonomy cycle did not complete' " +
        "AND CASE WHEN json_valid(details) THEN (" +
        "COALESCE(json_extract(details, '$.source'), '') = 'house-resident-work-cycle' " +
        "AND COALESCE(json_extract(details, '$.status'), '') = 'failed' " +
        "AND COALESCE(json_extract(details, '$.error'), '') LIKE " +
        "'This resident has an interrupted provider or capability operation whose outcome is%') " +
        "ELSE 0 END)"
      : '';
    const order = hasCursor ? " ORDER BY created_at ASC, ('activity:' || id) ASC" : ' ORDER BY created_at DESC';
    return this.db.prepare(
      'SELECT * FROM house_agency_activity WHERE resident_id = :resident_id' +
      cursorClause + lifecycleClause + autonomyCycleFailureNoiseClause + order +
      ' LIMIT :limit OFFSET :offset'
    ).all(params).map(row => ({ ...row, details: JSON.parse(row.details) }));
  }

  createWorkRun(input) {
    const residentId = input?.resident_id;
    if (!residentId || !this.getResident(residentId)) {
      throw new Error('Work run owner resident does not exist');
    }
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
    if (!title || title.length > 240) throw new TypeError('Work run title must contain 1 to 240 characters');
    if (!objective || objective.length > 6000) throw new TypeError('Work run objective must contain 1 to 6000 characters');
    const maxDurationMs = input.max_duration_ms;
    const sliceTimeoutMs = input.slice_timeout_ms ?? 30 * 60 * 1000;
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 3600000 || maxDurationMs > 86400000) {
      throw new TypeError('Work run duration must be between 1 and 24 hours');
    }
    if (!Number.isSafeInteger(sliceTimeoutMs) || sliceTimeoutMs < 1000 || sliceTimeoutMs > 30 * 60 * 1000) {
      throw new TypeError('Work run slice timeout must be between 1000 and 1800000 milliseconds');
    }
    if (input.conversation_id) {
      const conversation = this.getConversation(input.conversation_id);
      if (!conversation || conversation.resident_id !== residentId) {
        throw new Error('Work run conversation does not belong to the resident');
      }
    }
    if (input.source_turn_id) {
      const turn = this.getConversationTurn(input.source_turn_id);
      if (!turn || turn.resident_id !== residentId) {
        throw new Error('Work run source turn does not belong to the resident');
      }
    }
    const now = new Date().toISOString();
    const deadline = typeof input.deadline_at === 'string' && Number.isFinite(Date.parse(input.deadline_at))
      ? input.deadline_at : new Date(Date.now() + maxDurationMs).toISOString();
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_work_runs
        (id, resident_id, conversation_id, source_turn_id, title, objective, status,
         max_duration_ms, slice_timeout_ms, deadline_at, next_action)
      VALUES (:id, :resident_id, :conversation_id, :source_turn_id, :title, :objective, 'queued',
              :max_duration_ms, :slice_timeout_ms, :deadline_at, :next_action)
    `).run({
      ':id': id,
      ':resident_id': residentId,
      ':conversation_id': input.conversation_id || null,
      ':source_turn_id': input.source_turn_id || null,
      ':title': title,
      ':objective': objective,
      ':max_duration_ms': maxDurationMs,
      ':slice_timeout_ms': sliceTimeoutMs,
      ':deadline_at': deadline,
      ':next_action': typeof input.next_action === 'string' ? input.next_action.slice(0, 1000) : null,
    });
    return this.getWorkRun(id);
  }

  getWorkRun(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    return mapWorkRun(this.db.prepare('SELECT * FROM house_work_runs WHERE id = :id').get({ ':id': id }) || null);
  }

  getActiveWorkRunForResident(residentId) {
    return mapWorkRun(this.db.prepare(`
      SELECT * FROM house_work_runs
      WHERE resident_id = :resident_id AND status IN ('queued','running','paused','blocked_uncertain')
      ORDER BY created_at ASC LIMIT 1
    `).get({ ':resident_id': residentId }) || null);
  }

  listWorkRuns(residentId, options = {}) {
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(options.limit, 200)) : 50;
    const offset = Number.isInteger(options.offset) ? Math.max(0, options.offset) : 0;
    return this.db.prepare(`
      SELECT * FROM house_work_runs
      WHERE resident_id = :resident_id
        AND (:include_archived = 1 OR archived_at IS NULL)
      ORDER BY created_at DESC, id DESC
      LIMIT :limit OFFSET :offset
    `).all({
      ':resident_id': residentId,
      ':limit': limit,
      ':offset': offset,
      ':include_archived': Number(options.include_archived === true),
    }).map(mapWorkRun);
  }

  listWorkRunRecoveryReviews({ resident_id = null, run_id = null } = {}) {
    const conditions = [];
    const params = {};
    for (const [field, value] of Object.entries({ resident_id, run_id })) {
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`Work-run recovery filter ${field} is invalid`);
      }
      conditions.push(`${field} = :${field}`);
      params[`:${field}`] = value;
    }
    return this.db.prepare(`
      SELECT * FROM house_work_run_recovery_reviews
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY created_at ASC, rowid ASC
    `).all(params);
  }

  recordWorkRunRecoveryReview(input = {}) {
    if (!input.resident_id || !input.run_id ||
        !['confirmed_provider_idle', 'unable_to_determine', 'deferred'].includes(input.decision)) {
      throw new TypeError('A resident, work run, and supported recovery decision are required');
    }
    if (typeof input.evidence_note !== 'string' ||
        !input.evidence_note.trim() || input.evidence_note.length > 4000) {
      throw new TypeError('Work-run recovery requires an evidence note of at most 4000 characters');
    }
    if (input.external_reference !== null && input.external_reference !== undefined &&
        (typeof input.external_reference !== 'string' || input.external_reference.length > 1000)) {
      throw new TypeError('Work-run recovery external reference must be at most 1000 characters');
    }
    const run = this.getWorkRun(input.run_id);
    if (!run || run.resident_id !== input.resident_id) {
      throw new Error('Work-run recovery record does not belong to the resident');
    }
    this.db.prepare(`
      INSERT INTO house_work_run_recovery_reviews
        (id, resident_id, run_id, decision, evidence_note, external_reference)
      VALUES (:id, :resident_id, :run_id, :decision, :evidence_note, :external_reference)
    `).run({
      ':id': createId(),
      ':resident_id': input.resident_id,
      ':run_id': input.run_id,
      ':decision': input.decision,
      ':evidence_note': input.evidence_note.trim(),
      ':external_reference': input.external_reference ?? null,
    });
    return this.listWorkRunRecoveryReviews({
      resident_id: input.resident_id, run_id: input.run_id,
    }).at(-1);
  }

  createWorkRunInterjection(input = {}) {
    const run = this.getWorkRun(input.run_id);
    if (!run || run.resident_id !== input.resident_id) {
      throw new Error('Work run does not belong to the requested resident');
    }
    if (!['queued', 'running', 'paused'].includes(run.status)) {
      throw new Error(`Cannot interject into a work run in ${run.status} state`);
    }
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!content || content.length > 2000) {
      throw new TypeError('Interjection must contain 1 to 2000 characters');
    }
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_work_run_interjections (id, run_id, resident_id, content)
      VALUES (:id, :run_id, :resident_id, :content)
    `).run({ ':id': id, ':run_id': run.id, ':resident_id': run.resident_id, ':content': content });
    return this.db.prepare('SELECT * FROM house_work_run_interjections WHERE id = :id').get({ ':id': id });
  }

  listWorkRunInterjections(runId, options = {}) {
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(options.limit, 100)) : 50;
    const offset = Number.isInteger(options.offset) ? Math.max(0, options.offset) : 0;
    return this.db.prepare(`
      SELECT id, run_id, resident_id, content, status, delivered_turn_id,
             created_at, delivered_at
      FROM house_work_run_interjections
      WHERE run_id = :run_id
      ORDER BY created_at ASC, id ASC
      LIMIT :limit OFFSET :offset
    `).all({ ':run_id': runId, ':limit': limit, ':offset': offset });
  }

  listPendingWorkRunInterjections(runId) {
    return this.db.prepare(`
      SELECT id, run_id, resident_id, content, status, created_at
      FROM house_work_run_interjections
      WHERE run_id = :run_id AND status = 'pending'
      ORDER BY created_at ASC, id ASC
    `).all({ ':run_id': runId });
  }

  markWorkRunInterjectionsDelivered(runId, interjectionIds, turnId) {
    const run = this.getWorkRun(runId);
    const turn = this.getConversationTurn(turnId);
    if (!run || !turn || turn.resident_id !== run.resident_id) {
      throw new Error('Interjection delivery turn does not belong to the work-run resident');
    }
    const ids = [...new Set(Array.isArray(interjectionIds) ? interjectionIds.filter(id => typeof id === 'string') : [])];
    if (!ids.length) return 0;
    const update = this.db.prepare(`
      UPDATE house_work_run_interjections
      SET status = 'delivered', delivered_turn_id = :turn_id, delivered_at = CURRENT_TIMESTAMP
      WHERE id = :id AND run_id = :run_id AND resident_id = :resident_id AND status = 'pending'
    `);
    let changed = 0;
    for (const id of ids) {
      changed += Number(update.run({
        ':id': id, ':run_id': runId, ':resident_id': run.resident_id, ':turn_id': turnId,
      }).changes || 0);
    }
    return changed;
  }

  archiveWorkRun(id, archivedBy = 'owner') {
    const existing = this.getWorkRun(id);
    if (!existing) return null;
    if (!['owner', 'resident'].includes(archivedBy)) {
      throw new TypeError('Work run archive actor must be owner or resident');
    }
    if (!['completed', 'failed', 'cancelled', 'expired'].includes(existing.status)) {
      throw new Error(`A work run in ${existing.status} state cannot be cleared; finish or cancel it first.`);
    }
    this.db.prepare(`
      UPDATE house_work_runs
      SET archived_at = COALESCE(archived_at, CURRENT_TIMESTAMP),
          archived_by = COALESCE(archived_by, :archived_by),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = :id
    `).run({ ':id': id, ':archived_by': archivedBy });
    return this.getWorkRun(id);
  }

  updateWorkRun(id, updates = {}) {
    const existing = this.getWorkRun(id);
    if (!existing) return null;
    const allowed = [
      'status', 'started_at', 'completed_slices', 'next_action',
      'last_turn_id', 'last_checkpoint_id', 'error', 'deadline_at',
      'recovery_requires_owner_attestation',
    ];
    const terminal = new Set(['completed', 'failed', 'cancelled', 'expired']);
    if (updates.status !== undefined &&
        !['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'expired', 'blocked_uncertain'].includes(updates.status)) {
      throw new TypeError('Unsupported work run status');
    }
    if (updates.completed_slices !== undefined &&
        (!Number.isSafeInteger(updates.completed_slices) || updates.completed_slices < 0)) {
      throw new TypeError('Work run completed_slices must be a non-negative integer');
    }
    if (updates.recovery_requires_owner_attestation !== undefined &&
        typeof updates.recovery_requires_owner_attestation !== 'boolean') {
      throw new TypeError('Work run recovery_requires_owner_attestation must be a boolean');
    }
    if (updates.last_turn_id) {
      const turn = this.getConversationTurn(updates.last_turn_id);
      if (!turn || turn.resident_id !== existing.resident_id) throw new Error('Work run turn belongs to another resident');
    }
    if (updates.last_checkpoint_id) {
      const checkpoint = this.getWorkCheckpoint(updates.last_checkpoint_id);
      if (!checkpoint || checkpoint.resident_id !== existing.resident_id) throw new Error('Work run checkpoint belongs to another resident');
    }
    const fields = [];
    const params = { ':id': id };
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        fields.push(`${key} = :${key}`);
        params[`:${key}`] = key === 'recovery_requires_owner_attestation'
          ? Number(updates[key] === true) : updates[key];
      }
    }
    if (updates.status && terminal.has(updates.status)) {
      fields.push('finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)');
    } else if (updates.status) {
      // A nonterminal transition reopens the run; its previous terminal
      // timestamp must not continue to describe the current lifecycle.
      fields.push('finished_at = NULL');
    }
    if (fields.length) {
      fields.push('updated_at = CURRENT_TIMESTAMP');
      this.db.prepare(`UPDATE house_work_runs SET ${fields.join(', ')} WHERE id = :id`).run(params);
    }
    return this.getWorkRun(id);
  }

  createWorkCheckpoint(input) {
    if (!this.getResident(input.resident_id)) throw new Error('Checkpoint owner resident does not exist');
    this.#assertResidentReferences(input.resident_id, input);
    for (const field of ['work_item_id', 'session_id', 'source_turn_id', 'associated_attempt_key']) {
      if (input[field] !== undefined && input[field] !== null &&
          (typeof input[field] !== 'string' || !input[field].trim())) {
        throw new TypeError(`Checkpoint ${field} must be a non-empty string when provided`);
      }
    }
    if (input.associated_attempt_key && !input.work_item_id) {
      throw new Error('Checkpoint attempt association requires a work item');
    }
    if (input.work_run_id) {
      const run = this.getWorkRun(input.work_run_id);
      if (!run || run.resident_id !== input.resident_id) throw new Error('Checkpoint work run does not belong to this resident');
    }
    const id = input.id || createId();
    const encodeList = value => JSON.stringify(Array.isArray(value) ? value : []);
    this.db.prepare(`
      INSERT INTO house_work_checkpoints
        (id, resident_id, goal_id, task_id, conversation_id, intent,
         completed_steps, findings, unresolved_questions, next_action, status,
         work_item_id, active_attempt_key, session_id, attempt_number, checkpoint_version, source_event_ids, work_run_id,
         origin, created_by, source_turn_id, associated_attempt_key)
      VALUES (:id, :resident_id, :goal_id, :task_id, :conversation_id, :intent,
              :completed_steps, :findings, :unresolved_questions, :next_action, :status,
              :work_item_id, :active_attempt_key, :session_id, :attempt_number, :checkpoint_version, :source_event_ids, :work_run_id,
              :origin, :created_by, :source_turn_id, :associated_attempt_key)
    `).run({
      ':id': id, ':resident_id': input.resident_id, ':goal_id': input.goal_id || null,
      ':task_id': input.task_id || null, ':conversation_id': input.conversation_id || null,
      ':intent': input.intent, ':completed_steps': encodeList(input.completed_steps),
      ':findings': encodeList(input.findings), ':unresolved_questions': encodeList(input.unresolved_questions),
      ':next_action': input.next_action || null, ':status': input.status || 'active',
      ':work_item_id': input.work_item_id || null,
      ':active_attempt_key': input.active_attempt_key || null,
      ':session_id': input.session_id || null,
      ':attempt_number': Number.isInteger(input.attempt_number) ? input.attempt_number : null,
      ':checkpoint_version': Number.isInteger(input.checkpoint_version) ? input.checkpoint_version : 1,
      ':source_event_ids': encodeList(input.source_event_ids),
      ':work_run_id': input.work_run_id || null,
      ':origin': input.origin || (input.work_item_id ? 'house_work_stack' : 'resident_tool'),
      ':created_by': input.created_by || (input.work_item_id ? 'house' : 'resident'),
      ':source_turn_id': input.source_turn_id || null,
      ':associated_attempt_key': input.associated_attempt_key || input.active_attempt_key || null,
    });
    return this.getWorkCheckpoint(id);
  }

  getWorkCheckpoint(id) {
    const row = this.db.prepare('SELECT * FROM house_work_checkpoints WHERE id = :id').get({ ':id': id });
    if (!row) return null;
    return {
      ...row,
      completed_steps: JSON.parse(row.completed_steps),
      findings: JSON.parse(row.findings),
      unresolved_questions: JSON.parse(row.unresolved_questions),
      source_event_ids: JSON.parse(row.source_event_ids || '[]'),
    };
  }

  getWorkCheckpointByAttempt(residentId, workItemId, activeAttemptKey) {
    if (!residentId || !workItemId || !activeAttemptKey) return null;
    const row = this.db.prepare(`
      SELECT id FROM house_work_checkpoints
      WHERE resident_id = :resident_id AND work_item_id = :work_item_id
        AND active_attempt_key = :active_attempt_key
      LIMIT 1
    `).get({
      ':resident_id': residentId,
      ':work_item_id': workItemId,
      ':active_attempt_key': activeAttemptKey,
    });
    return row ? this.getWorkCheckpoint(row.id) : null;
  }

  getLatestWorkCheckpointForWorkItem(residentId, workItemId) {
    if (!residentId || !workItemId) return null;
    const row = this.db.prepare(`
      SELECT id FROM house_work_checkpoints
      WHERE resident_id = :resident_id AND work_item_id = :work_item_id
      ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 1
    `).get({ ':resident_id': residentId, ':work_item_id': workItemId });
    return row ? this.getWorkCheckpoint(row.id) : null;
  }

  markWorkCheckpointRecovered(residentId, checkpointId, continuationWorkItemId) {
    for (const [label, value] of [
      ['resident ID', residentId],
      ['checkpoint ID', checkpointId],
      ['continuation work item ID', continuationWorkItemId],
    ]) {
      if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError('A non-empty ' + label + ' is required');
      }
    }
    const existing = this.getWorkCheckpoint(checkpointId);
    if (!existing || existing.resident_id !== residentId) return null;
    if (existing.recovery_continuation_id &&
        existing.recovery_continuation_id !== continuationWorkItemId) {
      throw new Error('This checkpoint is already linked to a different recovery continuation');
    }
    if (!existing.recovery_continuation_id && existing.status !== 'interrupted') return null;

    // One interrupted attempt can have a House-generated checkpoint plus
    // resident-authored snapshots. A single continuation supersedes all of
    // those snapshots for this exact work-item/attempt, not just the selected
    // row. Preserve any older marker rather than rewriting its audit history.
    const attemptKey = existing.associated_attempt_key || existing.active_attempt_key || null;
    const sourceTurnId = existing.source_turn_id || null;
    const relatedAttempt = existing.work_item_id && (attemptKey || sourceTurnId);
    this.db.prepare(`
      UPDATE house_work_checkpoints
      SET status = 'interrupted',
          recovery_continuation_id = :continuation_id,
          recovered_at = COALESCE(recovered_at, CURRENT_TIMESTAMP),
          updated_at = CURRENT_TIMESTAMP
      WHERE resident_id = :resident_id
        AND status IN ('active', 'interrupted')
        AND recovery_continuation_id IS NULL
        AND (
          id = :checkpoint_id
          OR (
            :related_attempt = 1
            AND work_item_id = :work_item_id
            AND (
              (:attempt_key IS NOT NULL AND (
                active_attempt_key = :attempt_key
                OR associated_attempt_key = :attempt_key
              ))
              OR (:source_turn_id IS NOT NULL AND (
                source_turn_id = :source_turn_id
                OR EXISTS (
                  SELECT 1
                  FROM json_each(COALESCE(house_work_checkpoints.source_event_ids, '[]')) source
                  WHERE source.value = :source_turn_id
                )
              ))
            )
          )
        )
    `).run({
      ':checkpoint_id': checkpointId,
      ':resident_id': residentId,
      ':continuation_id': continuationWorkItemId,
      ':related_attempt': relatedAttempt ? 1 : 0,
      ':work_item_id': existing.work_item_id || null,
      ':attempt_key': attemptKey,
      ':source_turn_id': sourceTurnId,
    });
    const updated = this.getWorkCheckpoint(checkpointId);
    if (updated?.recovery_continuation_id !== continuationWorkItemId) {
      throw new Error('The interrupted checkpoint could not be linked to its recovery continuation');
    }
    return updated;
  }

  listWorkCheckpoints(residentId, options = {}) {
    const {
      status, limit = 100, offset = 0,
      exclude_recovered = false, exclude_work_runs = false,
    } = options;
    const params = {
      ':resident_id': residentId,
      ':status': status || null,
      ':exclude_recovered': exclude_recovered ? 1 : 0,
      ':exclude_work_runs': exclude_work_runs ? 1 : 0,
      ':limit': limit,
      ':offset': offset,
    };
    let cursorClause = '';
    const hasCursor = typeof options.after_occurred_at === 'string' &&
      Number.isFinite(Date.parse(options.after_occurred_at));
    if (hasCursor) {
      params[':after_occurred_at'] = options.after_occurred_at;
      if (typeof options.after_event_id === 'string' && options.after_event_id.startsWith('message:')) {
        // Conversation messages sort before other same-second experience events.
        cursorClause = " AND (datetime(COALESCE(updated_at, created_at)) > datetime(:after_occurred_at) OR " +
          "datetime(COALESCE(updated_at, created_at)) = datetime(:after_occurred_at))";
      } else if (typeof options.after_event_id === 'string' && options.after_event_id) {
        params[':after_event_id'] = options.after_event_id;
        cursorClause = " AND (datetime(COALESCE(updated_at, created_at)) > datetime(:after_occurred_at) OR " +
          "(datetime(COALESCE(updated_at, created_at)) = datetime(:after_occurred_at) AND ('checkpoint:' || id) > :after_event_id))";
      } else {
        cursorClause = ' AND datetime(COALESCE(updated_at, created_at)) > datetime(:after_occurred_at)';
      }
    }
    const order = hasCursor
      ? " ORDER BY updated_at ASC, ('checkpoint:' || id) ASC"
      : ' ORDER BY updated_at DESC, rowid DESC';
    return this.db.prepare(
      'SELECT id FROM house_work_checkpoints WHERE resident_id = :resident_id ' +
      'AND (:status IS NULL OR status = :status) ' +
      'AND (:exclude_recovered = 0 OR recovery_continuation_id IS NULL) ' +
      'AND (:exclude_work_runs = 0 OR work_run_id IS NULL)' + cursorClause + order +
      ' LIMIT :limit OFFSET :offset'
    ).all(params).map(row => this.getWorkCheckpoint(row.id));
  }

  updateWorkCheckpoint(id, updates = {}) {
    const existing = this.getWorkCheckpoint(id);
    if (!existing) return null;
    this.#assertResidentReferences(existing.resident_id, updates);
    if (updates.work_run_id) {
      const run = this.getWorkRun(updates.work_run_id);
      if (!run || run.resident_id !== existing.resident_id) throw new Error('Checkpoint work run does not belong to this resident');
    }
    const allowed = ['goal_id', 'task_id', 'conversation_id', 'intent', 'completed_steps',
      'findings', 'unresolved_questions', 'next_action', 'status', 'work_item_id',
      'active_attempt_key', 'session_id', 'attempt_number', 'checkpoint_version', 'source_event_ids', 'work_run_id',
      'origin', 'created_by', 'source_turn_id', 'associated_attempt_key',
      'recovery_continuation_id', 'recovered_at'];
    const fields = [];
    const params = { ':id': id };
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        fields.push(`${key} = :${key}`);
        params[`:${key}`] = ['completed_steps', 'findings', 'unresolved_questions', 'source_event_ids'].includes(key)
          ? JSON.stringify(Array.isArray(updates[key]) ? updates[key] : [])
          : updates[key];
      }
    }
    if (fields.length) {
      fields.push('updated_at = CURRENT_TIMESTAMP');
      this.db.prepare(`UPDATE house_work_checkpoints SET ${fields.join(', ')} WHERE id = :id`).run(params);
    }
    return this.getWorkCheckpoint(id);
  }

  getConversationTurnToolCallEffectReceipt(turnId, callId) {
    if (typeof turnId !== 'string' || !turnId ||
        typeof callId !== 'string' || !callId) return null;
    const row = this.db.prepare(`
      SELECT turn_id, call_id, resident_id, capability, effect_type,
             target_id, effect_json, created_at
      FROM house_capability_effect_receipts
      WHERE turn_id = :turn_id AND call_id = :call_id
    `).get({ ':turn_id': turnId, ':call_id': callId });
    return row ? { ...row, effect: JSON.parse(row.effect_json) } : null;
  }

  getMemoryLinkToolCallEffectReceipt(turnId, callId) {
    if (typeof turnId !== 'string' || !turnId ||
        typeof callId !== 'string' || !callId) return null;
    const row = this.db.prepare(`
      SELECT turn_id, call_id, resident_id, capability, link_id, effect_json, created_at
      FROM house_memory_link_effect_receipts
      WHERE turn_id = :turn_id AND call_id = :call_id
    `).get({ ':turn_id': turnId, ':call_id': callId });
    return row ? { ...row, effect: JSON.parse(row.effect_json) } : null;
  }

  /**
   * Apply a resident checkpoint update and persist its exact effect receipt in
   * the same SQLite transaction. A committed update can therefore always be
   * distinguished from a call that stopped before the checkpoint changed.
   */
  updateWorkCheckpointWithEffectReceipt({
    turn_id, call_id, resident_id, checkpoint_id, updates = {},
  } = {}) {
    for (const [value, label] of [
      [turn_id, 'turn ID'], [call_id, 'call ID'], [resident_id, 'resident ID'],
      [checkpoint_id, 'checkpoint ID'],
    ]) {
      if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`A non-empty ${label} is required for a checkpoint effect receipt`);
      }
    }
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new TypeError('Checkpoint updates must be an object');
    }

    const priorReceipt = this.getConversationTurnToolCallEffectReceipt(turn_id, call_id);
    if (priorReceipt) {
      const sameUpdates = JSON.stringify(priorReceipt.effect?.requested_updates || {}) ===
        JSON.stringify(updates);
      if (priorReceipt.resident_id !== resident_id ||
          priorReceipt.capability !== 'house_update_checkpoint' ||
          priorReceipt.target_id !== checkpoint_id || !sameUpdates) {
        throw new Error('This native tool call already has a different durable effect receipt');
      }
      const current = this.getWorkCheckpoint(checkpoint_id);
      if (!current || current.resident_id !== resident_id) {
        throw new Error('The checkpoint effect receipt target is no longer available to this resident');
      }
      return { checkpoint: current, receipt: priorReceipt, duplicate: true };
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const turn = this.getConversationTurn(turn_id);
      if (!turn || turn.resident_id !== resident_id) {
        throw new Error('Checkpoint effect receipt turn does not belong to this resident');
      }
      const call = this.getConversationTurnToolCall(turn_id, call_id);
      if (!call || call.capability !== 'house_update_checkpoint' ||
          call.status !== 'executing' ||
          call.arguments?.checkpoint_id !== checkpoint_id) {
        throw new Error('Checkpoint effect receipt does not match an executing journaled update call');
      }
      const allowed = new Set([
        'intent', 'completed_steps', 'findings', 'unresolved_questions', 'next_action', 'status',
      ]);
      for (const [key, value] of Object.entries(updates)) {
        if (!allowed.has(key) ||
            !Object.hasOwn(call.arguments || {}, key) ||
            JSON.stringify(call.arguments[key]) !== JSON.stringify(value)) {
          throw new Error('Checkpoint effect receipt updates do not match the exact journaled call arguments');
        }
      }
      const existing = this.getWorkCheckpoint(checkpoint_id);
      if (!existing || existing.resident_id !== resident_id) {
        throw new Error('Checkpoint effect receipt target does not belong to this resident');
      }

      const checkpoint = this.updateWorkCheckpoint(checkpoint_id, updates);
      if (!checkpoint) throw new Error('Checkpoint update did not return a durable record');
      const effect = {
        version: 1,
        checkpoint_id,
        requested_updates: { ...updates },
        applied_values: Object.fromEntries(Object.keys(updates).map(key => [key, checkpoint[key]])),
      };
      this.db.prepare(`
        INSERT INTO house_capability_effect_receipts
          (turn_id, call_id, resident_id, capability, effect_type, target_id, effect_json)
        VALUES
          (:turn_id, :call_id, :resident_id, 'house_update_checkpoint',
           'checkpoint_update', :target_id, :effect_json)
      `).run({
        ':turn_id': turn_id,
        ':call_id': call_id,
        ':resident_id': resident_id,
        ':target_id': checkpoint_id,
        ':effect_json': JSON.stringify(effect),
      });
      this.db.exec('COMMIT');
      return {
        checkpoint,
        receipt: this.getConversationTurnToolCallEffectReceipt(turn_id, call_id),
        duplicate: false,
      };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // ==================== House Relationships and Shared Conversations ====================

  createRelationship(input) {
    const [resident_a_id, resident_b_id] = [input.resident_id, input.other_resident_id].sort();
    if (!resident_a_id || !resident_b_id || resident_a_id === resident_b_id) {
      throw new Error('A relationship requires two different residents');
    }
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_relationships
        (id, resident_a_id, resident_b_id, relationship_type, status, context)
      VALUES (:id, :a, :b, :type, :status, :context)
    `).run({
      ':id': id, ':a': resident_a_id, ':b': resident_b_id,
      ':type': input.relationship_type || 'acquaintance',
      ':status': input.status || 'active',
      ':context': JSON.stringify(input.context || {}),
    });
    return this.getRelationship(id);
  }

  getRelationship(id) {
    const row = this.db.prepare('SELECT * FROM house_relationships WHERE id = :id').get({ ':id': id });
    return row ? { ...row, context: JSON.parse(row.context) } : null;
  }

  listRelationships(residentId) {
    return this.db.prepare(`
      SELECT * FROM house_relationships
      WHERE resident_a_id = :id OR resident_b_id = :id
      ORDER BY updated_at DESC
    `).all({ ':id': residentId }).map(row => ({
      ...row,
      context: JSON.parse(row.context),
      other_resident_id: row.resident_a_id === residentId ? row.resident_b_id : row.resident_a_id,
    }));
  }

  createSharedConversation(input) {
    const id = input.id || createId();
    const members = [...new Set([input.created_by_resident_id, ...(input.member_resident_ids || [])])];
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`
        INSERT INTO house_shared_conversations (id, title, created_by_resident_id)
        VALUES (:id, :title, :owner)
      `).run({ ':id': id, ':title': input.title, ':owner': input.created_by_resident_id });
      const insertMember = this.db.prepare(`
        INSERT INTO house_shared_conversation_members (conversation_id, resident_id, role)
        VALUES (:conversation_id, :resident_id, :role)
      `);
      for (const residentId of members) {
        insertMember.run({
          ':conversation_id': id, ':resident_id': residentId,
          ':role': residentId === input.created_by_resident_id ? 'owner' : 'member',
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getSharedConversation(id);
  }

  getSharedConversation(id) {
    const row = this.db.prepare('SELECT * FROM house_shared_conversations WHERE id = :id').get({ ':id': id });
    if (!row) return null;
    return {
      ...row,
      members: this.db.prepare(`
        SELECT resident_id, role, joined_at FROM house_shared_conversation_members
        WHERE conversation_id = :id ORDER BY joined_at
      `).all({ ':id': id }),
    };
  }

  isSharedConversationMember(conversationId, residentId) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM house_shared_conversation_members
      WHERE conversation_id = :conversation_id AND resident_id = :resident_id
    `).get({ ':conversation_id': conversationId, ':resident_id': residentId }));
  }

  removeSharedConversationMember(conversationId, ownerResidentId, memberResidentId) {
    if (ownerResidentId === memberResidentId) return false;
    const conversation = this.db.prepare(`
      SELECT created_by_resident_id, status FROM house_shared_conversations
      WHERE id = :id
    `).get({ ':id': conversationId });
    if (!conversation || conversation.created_by_resident_id !== ownerResidentId || conversation.status !== 'active') {
      return false;
    }
    const result = this.db.prepare(`
      DELETE FROM house_shared_conversation_members
      WHERE conversation_id = :conversation_id
        AND resident_id = :member_resident_id
        AND role = 'member'
    `).run({
      ':conversation_id': conversationId,
      ':member_resident_id': memberResidentId,
    });
    return result.changes > 0;
  }

  archiveSharedConversation(conversationId, ownerResidentId) {
    const result = this.db.prepare(`
      UPDATE house_shared_conversations
      SET status = 'archived', updated_at = CURRENT_TIMESTAMP
      WHERE id = :id AND created_by_resident_id = :owner
        AND status = 'active'
    `).run({ ':id': conversationId, ':owner': ownerResidentId });
    return result.changes ? this.getSharedConversation(conversationId) : null;
  }

  listSharedConversations(residentId) {
    return this.db.prepare(`
      SELECT c.id FROM house_shared_conversations c
      JOIN house_shared_conversation_members m ON m.conversation_id = c.id
      WHERE m.resident_id = :resident_id ORDER BY c.updated_at DESC
    `).all({ ':resident_id': residentId }).map(row => this.getSharedConversation(row.id));
  }

  addSharedMessage(input) {
    if (!this.isSharedConversationMember(input.conversation_id, input.sender_resident_id)) {
      throw new Error('Sender is not a member of this shared conversation');
    }
    const conversation = this.db.prepare(
      'SELECT status FROM house_shared_conversations WHERE id = :id'
    ).get({ ':id': input.conversation_id });
    if (!conversation || conversation.status !== 'active') {
      throw new Error('Shared conversation is not active');
    }
    const id = input.id || createId();
    this.db.prepare(`
      INSERT INTO house_shared_messages
        (id, conversation_id, sender_resident_id, content, metadata)
      VALUES (:id, :conversation_id, :sender, :content, :metadata)
    `).run({
      ':id': id, ':conversation_id': input.conversation_id,
      ':sender': input.sender_resident_id, ':content': input.content,
      ':metadata': JSON.stringify(input.metadata || {}),
    });
    this.db.prepare('UPDATE house_shared_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': input.conversation_id });
    return this.getSharedMessage(id);
  }

  getSharedMessage(id) {
    const row = this.db.prepare('SELECT * FROM house_shared_messages WHERE id = :id').get({ ':id': id });
    return row ? { ...row, metadata: JSON.parse(row.metadata) } : null;
  }

  listSharedMessages(conversationId, residentId, options = {}) {
    if (!this.isSharedConversationMember(conversationId, residentId)) return null;
    const { limit = 50, offset = 0 } = options;
    return this.db.prepare(`
      SELECT * FROM house_shared_messages WHERE conversation_id = :conversation_id
      ORDER BY created_at ASC LIMIT :limit OFFSET :offset
    `).all({ ':conversation_id': conversationId, ':limit': limit, ':offset': offset })
      .map(row => ({ ...row, metadata: JSON.parse(row.metadata) }));
  }

  // ==================== Shutdown State Management ====================

  /**
   * Set shutdown lock for a resident (prevents shutdown while busy)
   * @param {string} id - Resident ID
   * @param {boolean} locked - Whether to lock shutdown
   * @returns {Object} Updated resident
   */
  setShutdownLock(id, locked) {
    const existing = this.getResident(id);
    if (!existing) return null;

    this.db.prepare('UPDATE residents SET shutdown_lock = :locked, updated_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': id, ':locked': locked ? 1 : 0 });

    return this.getResident(id);
  }

  /**
   * Mark resident as shutdown ready
   * @param {string} id - Resident ID
   * @returns {Object} Updated resident
   */
  markShutdownReady(id) {
    const existing = this.getResident(id);
    if (!existing) return null;

    this.db.prepare(
      `UPDATE residents 
       SET shutdown_ready = 1, 
           shutdown_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP 
       WHERE id = :id`
    ).run({ ':id': id });

    return this.getResident(id);
  }

  /**
   * Check if all active residents are shutdown ready
   * @returns {Object} Shutdown readiness status
   */
  allShutdownReady() {
    const rows = this.db.prepare(
      `SELECT id, name, shutdown_lock, shutdown_ready, shutdown_at
       FROM residents 
       WHERE status = 'active' AND shutdown_lock = 0`
    ).all();

    const readyCount = rows.filter(r => r.shutdown_ready === 1).length;
    const totalCount = rows.length;
    const allReady = totalCount > 0 && readyCount === totalCount;

    return {
      all_ready: allReady,
      ready_count: readyCount,
      total_count: totalCount,
      residents: rows,
    };
  }

  /**
   * Mark all active residents as shutdown ready
   * @returns {Object} Count of residents marked
   */
  markAllShutdownReady() {
    const result = this.db.prepare(
      `UPDATE residents 
       SET shutdown_ready = 1, 
           shutdown_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP 
       WHERE status = 'active'`
    ).run();

    return {
      marked: result.changes,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Record shutdown state transitions
   * @param {string} step - Shutdown step name
   */
  recordShutdownStep(step) {
    const timestamp = new Date().toISOString();
    this.db.prepare(
      `INSERT OR REPLACE INTO shutdown_state (id, ${step}_at)
       VALUES ('main', :timestamp)`
    ).run({ ':timestamp': timestamp });
  }

  /**
   * Get shutdown state
   * @returns {Object} Current shutdown state
   */
  getShutdownState() {
    const row = this.db.prepare('SELECT * FROM shutdown_state WHERE id = :id')
      .get({ ':id': 'main' });
    return row || null;
  }

  /**
   * Update last heartbeat for a resident (detects hung residents)
   * @param {string} id - Resident ID
   * @returns {Object} Updated resident
   */
  updateHeartbeat(id) {
    const existing = this.getResident(id);
    if (!existing) return null;

    this.db.prepare('UPDATE residents SET last_heartbeat = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': id });

    return this.getResident(id);
  }

  /**
   * Get residents with stale heartbeats (potential crashes)
   * @param {number} maxAgeSeconds - Maximum age of heartbeat in seconds
   * @returns {Object[]} Stale residents
   */
  getStaleResidents(maxAgeSeconds = 300) {
    const rows = this.db.prepare(
      `SELECT id, name, last_heartbeat, crash_recovery
       FROM residents 
       WHERE status = 'active' 
         AND last_heartbeat IS NOT NULL 
         AND datetime(last_heartbeat) < datetime('now', '-${maxAgeSeconds} seconds')`
    ).all();

    return rows;
  }

  /**
   * Mark resident for crash recovery
   * @param {string} id - Resident ID
   * @param {boolean} needsRecovery - Whether to mark for recovery
   * @returns {Object} Updated resident
   */
  setCrashRecovery(id, needsRecovery) {
    const existing = this.getResident(id);
    if (!existing) return null;

    this.db.prepare('UPDATE residents SET crash_recovery = :needs, updated_at = CURRENT_TIMESTAMP WHERE id = :id')
      .run({ ':id': id, ':needs': needsRecovery ? 1 : 0 });

    return this.getResident(id);
  }

  /**
   * Get residents needing crash recovery
   * @returns {Object[]} Residents needing recovery
   */
  getCrashRecoveryList() {
    const rows = this.db.prepare(
      `SELECT id, name, state, crash_recovery, last_heartbeat
       FROM residents 
       WHERE crash_recovery = 1 AND status = 'active'`
    ).all();

    return rows.map(r => ({
      ...r,
      state: typeof r.state === 'string' ? JSON.parse(r.state) : r.state,
    }));
  }
}
