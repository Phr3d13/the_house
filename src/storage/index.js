/**
 * Database Storage Layer
 * SQLite database with resident identity persistence using Node 26 built-in node:sqlite
 */

import sqlite from 'node:sqlite';
import path from 'path';
import fs from 'fs/promises';
import { SCHEMA_VERSION, DATABASE_MIGRATIONS, INITIAL_DATA } from './schema.js';

export class DatabaseStorage {
  /**
   * @param {string} databasePath - Path to SQLite database file
   */
  constructor(databasePath = './data/house.db') {
    this.databasePath = databasePath;
    this.db = null;
    this.initialized = false;
  }

  /**
   * Initialize the database connection and run migrations
   */
  async initialize() {
    // Ensure data directory exists
    const dataDir = path.dirname(this.databasePath);

    try {
      await fs.access(dataDir);
    } catch {
      await fs.mkdir(dataDir, { recursive: true });
    }

    // Connect to database
    this.db = new sqlite.Database(this.databasePath);

    // Ensure schema_version table exists (for initial setup or empty DB)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version TEXT PRIMARY KEY,
        applied_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Run migrations
    await this.#runMigrations();

    // Insert initial data if schema is new
    const existingVersion = this.db.prepare('SELECT version FROM schema_version LIMIT 1').get();
    if (!existingVersion || !existingVersion.version) {
      this.#insertInitialData();
    }

    this.initialized = true;
  }

  /**
   * Close the database connection
   */
  async close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Run database migrations
   */
  async #runMigrations() {
    // Check current version
    const currentVersionRow = this.db.prepare(
      'SELECT version FROM schema_version ORDER BY applied_at DESC LIMIT 1'
    ).get();

    const currentVersion = currentVersionRow && currentVersionRow.version
      ? currentVersionRow.version
      : null;

    const migrations = DATABASE_MIGRATIONS.filter(
      (m) => !currentVersion || this.#compareVersions(m.version, currentVersion) > 0
    );

    for (const migration of migrations) {
      this.db.exec(migration.up);

      // Update version tracking
      this.db.prepare(
        'INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (:version, CURRENT_TIMESTAMP)'
      ).run({ ':version': migration.version });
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

    const created = this.getResident(id);
    console.log('Storage createResident - returned state type:', typeof created.state, 'value:', created.state);
    return created;
  }

  /**
   * Retrieve a resident by ID
   * @param {string} id - Resident ID
   * @returns {Object|null} Resident or null if not found
   */
  getResident(id) {
    console.log('Storage getResident - id:', id);
    const row = this.db.prepare(
      `SELECT id, name, system_prompt, state, status, status_reason, status_updated_at,
               datetime(created_at) as created_at, datetime(updated_at) as updated_at
       FROM residents WHERE id = :id`
    ).get({ ':id': id });

    console.log('Storage getResident - row:', row ? JSON.stringify(row) : 'null');
    console.log('Storage getResident - row.state:', JSON.stringify(row?.state));

    if (!row) return null;

    if (typeof row.state === 'string') {
      let parsedState;
      try {
        parsedState = JSON.parse(row.state);
        console.log('Storage getResident - parsedState after parse:', JSON.stringify(parsedState));
        console.log('Storage getResident - parsedState type:', typeof parsedState);
      } catch (e) {
        console.log('Storage getResident - JSON.parse error:', e.message);
        parsedState = row.state;
      }
      return {
        ...row,
        state: parsedState,
      };
    }
    
    // state is already an object
    return row;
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
               datetime(created_at) as created_at, datetime(updated_at) as updated_at
       FROM residents ${status ? 'WHERE status = :status' : ''}
       ORDER BY created_at DESC
       LIMIT :limit OFFSET :offset`
    ).all(params);

    return {
      data: rows.map((row) => ({
        ...row,
        state: JSON.parse(row.state),
      })),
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

    const { name, system_prompt, state, status, status_reason } = updates;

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

    fields.push('updated_at = CURRENT_TIMESTAMP');

    this.db.prepare(`UPDATE residents SET ${fields.join(', ')} WHERE id = :id`).run(params);

    return this.getResident(id);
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
   * @returns {boolean} True if deleted, false if not found
   */
  deleteResident(id) {
    const existing = this.getResident(id);
    if (!existing) return false;

    this.db.prepare('DELETE FROM residents WHERE id = :id').run({ ':id': id });
    return true;
  }

  // ==================== Room Operations ====================

  /**
   * Create a new room
   * @param {Object} room - Room data
   * @param {string} room.name - Room name
   * @param {string} room.type - Room type
   * @param {string} room.description - Room description (optional)
   * @returns {Object} Created room
   */
  createRoom(room) {
    const { id, name, type, description } = room;

    this.db.prepare(
      `INSERT INTO rooms (id, name, type, description, created_at, updated_at)
       VALUES (:id, :name, :type, :description, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    ).run({
      ':id': id,
      ':name': name,
      ':type': type,
      ':description': description || null,
    });

    return this.getRoom(id);
  }

  /**
   * Retrieve a room by ID
   * @param {string} id - Room ID
   * @returns {Object|null} Room or null if not found
   */
  getRoom(id) {
    const row = this.db.prepare(
      `SELECT id, name, description, type, strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as created_at,
               strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) as updated_at
       FROM rooms WHERE id = :id`
    ).get({ ':id': id });

    return row || null;
  }

  /**
   * List all rooms
   * @param {string} type - Filter by room type (optional)
   * @returns {Object[]} Rooms
   */
  listRooms(type = null) {
    const params = type ? { ':type': type } : {};
    const whereClause = type ? 'WHERE type = :type' : '';

    return this.db.prepare(
      `SELECT id, name, description, type, strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as created_at,
               strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) as updated_at
       FROM rooms ${whereClause}
       ORDER BY created_at DESC`
    ).all(params);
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
      `SELECT id, resident_id, type, content, metadata, datetime(created_at) as created_at
       FROM memories WHERE id = :id`
    ).get({ ':id': id });

    if (!row) return null;

    return {
      ...row,
      metadata: JSON.parse(row.metadata),
    };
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
    const { type, limit = 50, offset = 0 } = options;

    const params = {
      ':resident_id': resident_id,
      ':limit': limit,
      ':offset': offset,
    };
    if (type) {
      params[':type'] = type;
    }

    const whereClause = type ? 'WHERE resident_id = :resident_id AND type = :type' : 'WHERE resident_id = :resident_id';

    const rows = this.db.prepare(
      `SELECT id, resident_id, type, content, metadata, datetime(created_at) as created_at
       FROM memories
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT :limit OFFSET :offset`
    ).all(params);

    return rows.map((row) => ({
      ...row,
      metadata: JSON.parse(row.metadata),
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
    const { id, resident_id, room_id, summary } = conversation;

    this.db.prepare(
      `INSERT INTO conversations (id, resident_id, room_id, summary, created_at)
       VALUES (:id, :resident_id, :room_id, :summary, CURRENT_TIMESTAMP)`
    ).run({
      ':id': id,
      ':resident_id': resident_id,
      ':room_id': room_id || null,
      ':summary': summary || null,
    });

    return this.getConversation(id);
  }

  /**
   * Retrieve a conversation by ID
   * @param {string} id - Conversation ID
   * @returns {Object|null} Conversation or null if not found
   */
  getConversation(id) {
    const row = this.db.prepare(
      `SELECT id, resident_id, room_id, summary, datetime(created_at) as created_at
       FROM conversations WHERE id = :id`
    ).get({ ':id': id });

    return row || null;
  }

  /**
   * List conversations for a resident
   * @param {string} resident_id - Resident ID
   * @returns {Object[]} Conversations
   */
  listConversations(resident_id) {
    return this.db.prepare(
      `SELECT id, resident_id, room_id, summary, datetime(created_at) as created_at
       FROM conversations WHERE resident_id = :resident_id
       ORDER BY created_at DESC`
    ).all({ ':resident_id': resident_id });
  }
}
