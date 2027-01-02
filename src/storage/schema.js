/**
 * SQLite Schema for House Core
 * Defines the database structure for resident identity and persistence
 */

export const SCHEMA_VERSION = '1.77.0';

export const DATABASE_MIGRATIONS = [
  {
    version: '1.0.0',
    up: `
      -- Create residents table
      CREATE TABLE IF NOT EXISTS residents (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        state TEXT NOT NULL CHECK(json_valid(state)),
        status TEXT DEFAULT 'active' CHECK(status IN ('active', 'deactivated')),
        status_reason TEXT,
        status_updated_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      -- Create rooms table
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        type TEXT NOT NULL CHECK(type IN ('private', 'shared', 'commons', 'library')),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      -- Create room_members table
      CREATE TABLE IF NOT EXISTS room_members (
        room_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        role TEXT DEFAULT 'member' CHECK(role IN ('member', 'admin')),
        joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (room_id, resident_id),
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );

      -- Create memories table
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('fact', 'preference', 'goal', 'task', 'working_note', 'conversation_entry')),
        content TEXT NOT NULL,
        metadata TEXT NOT NULL CHECK(json_valid(metadata)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );

      -- Create conversations table
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        room_id TEXT,
        summary TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE SET NULL
      );

      -- Create conversation_messages table
      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool')),
        content TEXT NOT NULL,
        metadata TEXT CHECK(json_valid(metadata)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      -- Create indexes for performance
      CREATE INDEX IF NOT EXISTS idx_memories_resident_id ON memories(resident_id);
      CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
      CREATE INDEX IF NOT EXISTS idx_conversations_resident_id ON conversations(resident_id);
      CREATE INDEX IF NOT EXISTS idx_room_members_resident_id ON room_members(resident_id);
      CREATE INDEX IF NOT EXISTS idx_room_members_room_id ON room_members(room_id);

      -- Create version tracking table
      CREATE TABLE IF NOT EXISTS schema_version (
        version TEXT PRIMARY KEY,
        applied_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `,
    down: `
      DROP TABLE IF EXISTS conversation_messages;
      DROP TABLE IF EXISTS conversations;
      DROP TABLE IF EXISTS memories;
      DROP TABLE IF EXISTS room_members;
      DROP TABLE IF EXISTS rooms;
      DROP TABLE IF EXISTS residents;
      DROP TABLE IF EXISTS schema_version;
    `,
  },
  {
    version: '1.1.0',
    up: `
      -- Add crash resilience fields to residents table
      -- Note: SQLite ALTER TABLE doesn't support IF NOT EXISTS for columns
      -- We add the columns unconditionally (safe in migrations since they only run once per version)
      -- shutdown_lock: When set, system should NOT shut down (residents are busy)
      ALTER TABLE residents ADD COLUMN shutdown_lock INTEGER DEFAULT 0;
      
      -- shutdown_ready: When true, resident has finished work and is safe to shutdown
      ALTER TABLE residents ADD COLUMN shutdown_ready INTEGER DEFAULT 0;
      
      -- shutdown_at: When shutdown was initiated
      ALTER TABLE residents ADD COLUMN shutdown_at TEXT;
      
      -- last_heartbeat: For detecting hung residents
      ALTER TABLE residents ADD COLUMN last_heartbeat TEXT;
      
      -- crash_recovery: Marks if resident needs recovery on startup
      ALTER TABLE residents ADD COLUMN crash_recovery INTEGER DEFAULT 0;
      
      -- Create shutdown_state table for system-wide shutdown coordination
      CREATE TABLE IF NOT EXISTS shutdown_state (
        id TEXT PRIMARY KEY DEFAULT 'main',
        shutdown_initiated_at TEXT,
        all_residents_ready_at TEXT,
        storage_closed_at TEXT,
        fully_shutdown_at TEXT
      );
      
      -- Insert initial shutdown state if not exists
      INSERT OR IGNORE INTO shutdown_state (id) VALUES ('main');
    `,
    down: `
      -- SQLite does not support dropping columns
      -- We skip downgrade for v1.1.0
    `,
  },
  {
    version: '1.2.0',
    up: `
      -- Add runtime_info column to residents table for House runtime session metadata
      ALTER TABLE residents ADD COLUMN runtime_info TEXT CHECK(json_valid(runtime_info));
      
      -- Add server_instance table for cross-process server tracking
      CREATE TABLE IF NOT EXISTS server_instance (
        id TEXT PRIMARY KEY DEFAULT 'main',
        pid INTEGER,
        started_at TEXT DEFAULT CURRENT_TIMESTAMP,
        last_heartbeat TEXT DEFAULT CURRENT_TIMESTAMP
      );
      
      -- Insert initial server instance if not exists
      INSERT OR IGNORE INTO server_instance (id) VALUES ('main');
    `,
    down: `
      -- SQLite does not support dropping columns
      -- We skip downgrade for v1.2.0
    `,
  },
  {
    version: '1.3.0',
    up: `
      CREATE TABLE IF NOT EXISTS house_goals (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','cancelled')),
        priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
        rationale TEXT,
        review_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_house_goals_resident_status ON house_goals(resident_id, status);

      CREATE TABLE IF NOT EXISTS house_tasks (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','blocked','completed','cancelled')),
        priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
        due_at TEXT,
        next_action TEXT,
        provenance TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(provenance)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_house_tasks_resident_status ON house_tasks(resident_id, status);
      CREATE INDEX IF NOT EXISTS idx_house_tasks_goal ON house_tasks(goal_id);

      CREATE TABLE IF NOT EXISTS house_projects (
        id TEXT PRIMARY KEY NOT NULL,
        owner_resident_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','archived')),
        shared_context TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(shared_context)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (owner_resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS house_project_members (
        project_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
        joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (project_id, resident_id),
        FOREIGN KEY (project_id) REFERENCES house_projects(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS house_agency_activity (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        activity_type TEXT NOT NULL CHECK(activity_type IN ('decision','checkpoint','tool_invocation','tool_result','note')),
        status TEXT NOT NULL DEFAULT 'recorded',
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
        FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_house_activity_resident_created ON house_agency_activity(resident_id, created_at);

      CREATE TABLE IF NOT EXISTS house_work_checkpoints (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        conversation_id TEXT,
        intent TEXT NOT NULL,
        completed_steps TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(completed_steps)),
        findings TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(findings)),
        unresolved_questions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(unresolved_questions)),
        next_action TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','interrupted','completed','abandoned')),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
        FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_house_checkpoints_resident_status ON house_work_checkpoints(resident_id, status);

      CREATE TABLE IF NOT EXISTS house_relationships (
        id TEXT PRIMARY KEY NOT NULL,
        resident_a_id TEXT NOT NULL,
        resident_b_id TEXT NOT NULL,
        relationship_type TEXT NOT NULL DEFAULT 'acquaintance',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','ended')),
        context TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(context)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        CHECK(resident_a_id < resident_b_id),
        UNIQUE(resident_a_id, resident_b_id),
        FOREIGN KEY (resident_a_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_b_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_house_relationships_a ON house_relationships(resident_a_id);
      CREATE INDEX IF NOT EXISTS idx_house_relationships_b ON house_relationships(resident_b_id);

      CREATE TABLE IF NOT EXISTS house_shared_conversations (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        created_by_resident_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS house_shared_conversation_members (
        conversation_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
        joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (conversation_id, resident_id),
        FOREIGN KEY (conversation_id) REFERENCES house_shared_conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS house_shared_messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL,
        sender_resident_id TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conversation_id) REFERENCES house_shared_conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (sender_resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_house_shared_messages_conversation ON house_shared_messages(conversation_id, created_at);


    `,
    down: `
      DROP TABLE IF EXISTS house_shared_messages;
      DROP TABLE IF EXISTS house_shared_conversation_members;
      DROP TABLE IF EXISTS house_shared_conversations;
      DROP TABLE IF EXISTS house_relationships;
      DROP TABLE IF EXISTS house_work_checkpoints;
      DROP TABLE IF EXISTS house_agency_activity;
      DROP TABLE IF EXISTS house_project_members;
      DROP TABLE IF EXISTS house_projects;
      DROP TABLE IF EXISTS house_tasks;
      DROP TABLE IF EXISTS house_goals;
    `,
  },

  {
    version: '1.4.0',
    up: `
      CREATE TABLE IF NOT EXISTS conversation_turns (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','running','completed','failed','interrupted')),
        error TEXT,
        assistant_message_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(resident_id, idempotency_key),
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (user_message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE,
        FOREIGN KEY (assistant_message_id) REFERENCES conversation_messages(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_resident_status
        ON conversation_turns(resident_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_conversation
        ON conversation_turns(conversation_id, created_at);
    `,
    down: `
      DROP TABLE IF EXISTS conversation_turns;
    `,
  },
  {
    version: '1.5.0',
    up: `
      -- A single local House server owns a database at a time. The owner
      -- identity is tied to host, boot, PID, and Linux process start ticks.
      CREATE TABLE IF NOT EXISTS house_instance_lease (
        id TEXT PRIMARY KEY NOT NULL DEFAULT 'primary' CHECK(id = 'primary'),
        owner_id TEXT NOT NULL,
        hostname TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        process_start_ticks TEXT NOT NULL,
        acquired_at TEXT NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS house_instance_lease;
    `,
  },
  {
    version: '1.6.0',
    up: `
      CREATE TABLE IF NOT EXISTS resident_capability_controls (
        resident_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (resident_id, capability),
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_resident_capability_controls_resident
        ON resident_capability_controls(resident_id);
    `,
    down: `
      DROP TABLE IF EXISTS resident_capability_controls;
    `,
  },
  {
    version: '1.7.0',
    up: `
      -- Owner-cancelled turns are a distinct terminal House outcome.
      CREATE TABLE conversation_turns_new (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','running','completed','failed','interrupted','cancelled')),
        error TEXT,
        assistant_message_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(resident_id, idempotency_key),
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (user_message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE,
        FOREIGN KEY (assistant_message_id) REFERENCES conversation_messages(id) ON DELETE SET NULL
      );
      INSERT INTO conversation_turns_new
        (id, resident_id, conversation_id, user_message_id, idempotency_key,
         status, error, assistant_message_id, created_at, started_at, finished_at, updated_at)
      SELECT id, resident_id, conversation_id, user_message_id, idempotency_key,
             status, error, assistant_message_id, created_at, started_at, finished_at, updated_at
      FROM conversation_turns;
      DROP TABLE conversation_turns;
      ALTER TABLE conversation_turns_new RENAME TO conversation_turns;
      CREATE INDEX idx_conversation_turns_resident_status
        ON conversation_turns(resident_id, status, created_at);
      CREATE INDEX idx_conversation_turns_conversation
        ON conversation_turns(conversation_id, created_at);
    `,
    down: `
      UPDATE conversation_turns SET status = 'failed',
        error = COALESCE(error, 'Cancelled turn converted during schema downgrade')
        WHERE status = 'cancelled';
      CREATE TABLE conversation_turns_old (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','running','completed','failed','interrupted')),
        error TEXT,
        assistant_message_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(resident_id, idempotency_key),
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (user_message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE,
        FOREIGN KEY (assistant_message_id) REFERENCES conversation_messages(id) ON DELETE SET NULL
      );
      INSERT INTO conversation_turns_old
        (id, resident_id, conversation_id, user_message_id, idempotency_key,
         status, error, assistant_message_id, created_at, started_at, finished_at, updated_at)
      SELECT id, resident_id, conversation_id, user_message_id, idempotency_key,
             status, error, assistant_message_id, created_at, started_at, finished_at, updated_at
      FROM conversation_turns;
      DROP TABLE conversation_turns;
      ALTER TABLE conversation_turns_old RENAME TO conversation_turns;
      CREATE INDEX idx_conversation_turns_resident_status
        ON conversation_turns(resident_id, status, created_at);
      CREATE INDEX idx_conversation_turns_conversation
        ON conversation_turns(conversation_id, created_at);
    `,
  },

  {
    version: '1.8.0',
    up: `
      -- Journal native capability calls before execution. An interrupted
      -- executing row is uncertain and must never be automatically replayed.
      CREATE TABLE conversation_turn_tool_calls (
        id TEXT PRIMARY KEY NOT NULL,
        turn_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        arguments TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(arguments)),
        status TEXT NOT NULL CHECK(status IN ('requested','executing','succeeded','failed','not_executed','uncertain')),
        result TEXT CHECK(result IS NULL OR json_valid(result)),
        error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(turn_id, call_id),
        FOREIGN KEY (turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_conversation_turn_tool_calls_turn
        ON conversation_turn_tool_calls(turn_id, created_at);
      CREATE INDEX idx_conversation_turn_tool_calls_status
        ON conversation_turn_tool_calls(status, updated_at);
    `,
    down: `
      DROP TABLE IF EXISTS conversation_turn_tool_calls;
    `,
  },
  {
    version: '1.9.0',
    up: `
      -- Owner reconciliation is an append-only assertion, not a journal-state
      -- transition and never an instruction to replay a capability.
      CREATE TABLE conversation_turn_tool_call_reviews (
        id TEXT PRIMARY KEY NOT NULL,
        turn_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN (
          'confirmed_applied', 'confirmed_not_applied',
          'unable_to_determine', 'deferred'
        )),
        evidence_note TEXT NOT NULL CHECK(length(trim(evidence_note)) BETWEEN 1 AND 4000),
        external_reference TEXT CHECK(external_reference IS NULL OR length(external_reference) <= 1000),
        reviewed_by TEXT NOT NULL DEFAULT 'owner' CHECK(reviewed_by = 'owner'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (turn_id, call_id)
          REFERENCES conversation_turn_tool_calls(turn_id, call_id) ON DELETE CASCADE
      );
      CREATE INDEX idx_tool_call_reviews_turn_call
        ON conversation_turn_tool_call_reviews(turn_id, call_id, created_at);
    `,
    down: `
      DROP TABLE IF EXISTS conversation_turn_tool_call_reviews;
    `,
  },
  {
    version: '1.10.0',
    up: `
      -- Internal autonomy turns have their own durable House conversation.
      -- They are excluded from normal resident chat listings by default.
      ALTER TABLE conversations
        ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'
        CHECK(kind IN ('chat', 'autonomy'));
      CREATE INDEX idx_conversations_resident_kind_created
        ON conversations(resident_id, kind, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_conversations_resident_kind_created;
    `,
  },
  {
    version: '1.11.0',
    up: `
      -- Preserve the requested/executing execution boundary while exposing
      -- whether a diagnostic invocation is currently waiting for owner approval.
      ALTER TABLE conversation_turn_tool_calls
        ADD COLUMN awaiting_approval INTEGER NOT NULL DEFAULT 0
        CHECK(awaiting_approval IN (0, 1));
    `,
    down: `
      -- SQLite cannot drop this column on all supported builds; down migration
      -- is intentionally a no-op. Forward migrations remain authoritative.
    `,
  },
  {
    version: '1.22.0',
    up: `
      -- Persist assistant output as it streams so a browser refresh or server
      -- reconnect can restore the exact text already generated for a turn.
      ALTER TABLE conversation_turns
        ADD COLUMN stream_content TEXT NOT NULL DEFAULT '';
      ALTER TABLE conversation_turns
        ADD COLUMN stream_sequence INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_conversation_turns_partial_stream
        ON conversation_turns(conversation_id, status, updated_at);
    `,
    down: `
      -- SQLite column removal is not portable across supported builds.
      DROP INDEX IF EXISTS idx_conversation_turns_partial_stream;
    `,
  },

  {
    version: '1.13.0',
    up: `
      -- Model residency requests are first-class agency activity. Rebuild the
      -- constrained table so existing activity history is preserved.
      CREATE TABLE house_agency_activity_new (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        activity_type TEXT NOT NULL CHECK(activity_type IN (
          'decision','checkpoint','tool_invocation','tool_result','note',
          'model_residency_request'
        )),
        status TEXT NOT NULL DEFAULT 'recorded',
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
        FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL
      );
      INSERT INTO house_agency_activity_new
        (id, resident_id, goal_id, task_id, activity_type, status, summary, details, created_at)
      SELECT id, resident_id, goal_id, task_id, activity_type, status, summary, details, created_at
      FROM house_agency_activity;
      DROP TABLE house_agency_activity;
      ALTER TABLE house_agency_activity_new RENAME TO house_agency_activity;
      CREATE INDEX idx_house_activity_resident_created
        ON house_agency_activity(resident_id, created_at);
    `,
    down: `
      -- Keep the expanded activity history intact; SQLite cannot remove one
      -- CHECK enum value without another destructive table rebuild.
    `,
  },
  {
    version: '1.14.0',
    up: `
      -- Original user image attachments are durable conversation records.
      -- Keep bytes in SQLite so backups, moves, and restarts preserve context.
      CREATE TABLE conversation_message_attachments (
        id TEXT PRIMARY KEY NOT NULL,
        message_id TEXT NOT NULL,
        mime_type TEXT NOT NULL CHECK(mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
        byte_size INTEGER NOT NULL CHECK(byte_size > 0 AND byte_size <= 6291456),
        data BLOB NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_conversation_attachments_message
        ON conversation_message_attachments(message_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_conversation_attachments_message;
      DROP TABLE IF EXISTS conversation_message_attachments;
    `,
  },

  {
    version: '1.15.0',
    up: `
      -- Resident-initiated model handoffs are durable agency activity too.
      -- Rebuild the constrained table while preserving all existing activity.
      CREATE TABLE house_agency_activity_new (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        activity_type TEXT NOT NULL CHECK(activity_type IN (
          'decision','checkpoint','tool_invocation','tool_result','note',
          'model_residency_request','model_handoff_request'
        )),
        status TEXT NOT NULL DEFAULT 'recorded',
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
        FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL
      );
      INSERT INTO house_agency_activity_new
        (id, resident_id, goal_id, task_id, activity_type, status, summary, details, created_at)
      SELECT id, resident_id, goal_id, task_id, activity_type, status, summary, details, created_at
      FROM house_agency_activity;
      DROP TABLE house_agency_activity;
      ALTER TABLE house_agency_activity_new RENAME TO house_agency_activity;
      CREATE INDEX idx_house_activity_resident_created
        ON house_agency_activity(resident_id, created_at);
    `,
    down: `
      -- Preserve handoff history; removing the activity type requires a
      -- destructive table rebuild and is intentionally unsupported.
    `,
  },

  {
    version: '1.16.0',
    up: `
      -- Link durable work checkpoints to the exact House work item attempt and
      -- bounded autonomy session that produced them. Existing resident-created
      -- checkpoints remain valid and retain NULL provenance.
      ALTER TABLE house_work_checkpoints ADD COLUMN work_item_id TEXT;
      ALTER TABLE house_work_checkpoints ADD COLUMN active_attempt_key TEXT;
      ALTER TABLE house_work_checkpoints ADD COLUMN session_id TEXT;
      ALTER TABLE house_work_checkpoints ADD COLUMN attempt_number INTEGER;
      ALTER TABLE house_work_checkpoints ADD COLUMN checkpoint_version INTEGER NOT NULL DEFAULT 1
        CHECK(checkpoint_version >= 1);
      ALTER TABLE house_work_checkpoints ADD COLUMN source_event_ids TEXT NOT NULL DEFAULT '[]'
        CHECK(json_valid(source_event_ids));
      CREATE UNIQUE INDEX idx_house_checkpoint_work_attempt
        ON house_work_checkpoints(resident_id, work_item_id, active_attempt_key)
        WHERE work_item_id IS NOT NULL AND active_attempt_key IS NOT NULL;
      CREATE INDEX idx_house_checkpoint_work_item
        ON house_work_checkpoints(resident_id, work_item_id, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_checkpoint_work_item;
      DROP INDEX IF EXISTS idx_house_checkpoint_work_attempt;
      -- SQLite column removal is not portable across supported builds.
    `,
  },

  {
    version: '1.17.0',
    up: `
      -- First-class owner-approved long-running work runs. A run owns a
      -- bounded multi-slice objective independently of resident autonomy.
      CREATE TABLE house_work_runs (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT,
        source_turn_id TEXT,
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 240),
        objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 6000),
        status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN (
          'queued','running','paused','completed','failed','cancelled','expired','blocked_uncertain'
        )),
        max_duration_ms INTEGER NOT NULL CHECK(max_duration_ms BETWEEN 3600000 AND 86400000),
        slice_timeout_ms INTEGER NOT NULL CHECK(slice_timeout_ms BETWEEN 1000 AND 600000),
        started_at TEXT,
        deadline_at TEXT NOT NULL,
        completed_slices INTEGER NOT NULL DEFAULT 0 CHECK(completed_slices >= 0),
        next_action TEXT,
        last_turn_id TEXT,
        last_checkpoint_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
        FOREIGN KEY (last_checkpoint_id) REFERENCES house_work_checkpoints(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_house_work_runs_resident_status
        ON house_work_runs(resident_id, status, created_at);
      CREATE INDEX idx_house_work_runs_deadline
        ON house_work_runs(status, deadline_at);

      ALTER TABLE house_work_checkpoints ADD COLUMN work_run_id TEXT
        REFERENCES house_work_runs(id) ON DELETE SET NULL;
      CREATE INDEX idx_house_checkpoint_work_run
        ON house_work_checkpoints(resident_id, work_run_id, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_checkpoint_work_run;
      DROP INDEX IF EXISTS idx_house_work_runs_deadline;
      DROP INDEX IF EXISTS idx_house_work_runs_resident_status;
      -- Checkpoint column removal is intentionally unsupported across builds.
      DROP TABLE IF EXISTS house_work_runs;
    `,
  },

  {
    version: '1.18.0',
    up: `
      -- A resident may own only one unfinished long-running objective. Paused
      -- and uncertain runs also reserve this slot until explicitly resolved.
      CREATE UNIQUE INDEX idx_house_work_runs_one_active_per_resident
        ON house_work_runs(resident_id)
        WHERE status IN ('queued', 'running', 'paused', 'blocked_uncertain');
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_work_runs_one_active_per_resident;
    `,
  },
  {
    version: '1.19.0',
    requiresForeignKeysOff: true,
    up: `
      -- Give every bounded long-running work slice a 30-minute ceiling.
      -- Rebuild the parent table so existing checkpoint references remain intact.
      CREATE TABLE house_work_runs_new (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT,
        source_turn_id TEXT,
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 240),
        objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 6000),
        status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN (
          'queued','running','paused','completed','failed','cancelled','expired','blocked_uncertain'
        )),
        max_duration_ms INTEGER NOT NULL CHECK(max_duration_ms BETWEEN 3600000 AND 86400000),
        slice_timeout_ms INTEGER NOT NULL CHECK(slice_timeout_ms BETWEEN 1000 AND 1800000),
        started_at TEXT,
        deadline_at TEXT NOT NULL,
        completed_slices INTEGER NOT NULL DEFAULT 0 CHECK(completed_slices >= 0),
        next_action TEXT,
        last_turn_id TEXT,
        last_checkpoint_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
        FOREIGN KEY (last_checkpoint_id) REFERENCES house_work_checkpoints(id) ON DELETE SET NULL
      );
      INSERT INTO house_work_runs_new (
        id, resident_id, conversation_id, source_turn_id, title, objective, status,
        max_duration_ms, slice_timeout_ms, started_at, deadline_at, completed_slices,
        next_action, last_turn_id, last_checkpoint_id, error, created_at, updated_at, finished_at
      )
      SELECT
        id, resident_id, conversation_id, source_turn_id, title, objective, status,
        max_duration_ms, slice_timeout_ms, started_at, deadline_at, completed_slices,
        next_action, last_turn_id, last_checkpoint_id, error, created_at, updated_at, finished_at
      FROM house_work_runs;
      DROP TABLE house_work_runs;
      ALTER TABLE house_work_runs_new RENAME TO house_work_runs;

      CREATE INDEX idx_house_work_runs_resident_status
        ON house_work_runs(resident_id, status, created_at);
      CREATE INDEX idx_house_work_runs_deadline
        ON house_work_runs(status, deadline_at);
      CREATE UNIQUE INDEX idx_house_work_runs_one_active_per_resident
        ON house_work_runs(resident_id)
        WHERE status IN ('queued', 'running', 'paused', 'blocked_uncertain');

      -- Upgrade only the previous default. Preserve explicitly shorter budgets.
      UPDATE house_work_runs
      SET slice_timeout_ms = 1800000
      WHERE status IN ('queued', 'running', 'paused')
        AND slice_timeout_ms = 600000;
    `,
    down: `
      -- Downgrade is intentionally unsupported because older builds cannot
      -- represent the new slice budget without truncating persisted work.
    `,
  },
  {
    version: '1.20.0',
    up: `
      -- Owner interjections are durable notes delivered at the next work-run slice boundary.
      CREATE TABLE house_work_run_interjections (
        id TEXT PRIMARY KEY NOT NULL,
        run_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        content TEXT NOT NULL CHECK(length(trim(content)) BETWEEN 1 AND 2000),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'delivered')),
        delivered_turn_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        delivered_at TEXT,
        FOREIGN KEY (run_id) REFERENCES house_work_runs(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_work_run_interjections_pending
        ON house_work_run_interjections(run_id, status, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_work_run_interjections_pending;
      DROP TABLE IF EXISTS house_work_run_interjections;
    `,
  },
  {
    version: '1.21.0',
    up: `
      -- Make checkpoint authorship and exact source-turn provenance explicit.
      -- Resident-authored checkpoints may be associated with an active work
      -- attempt without colliding with the House-owned attempt checkpoint.
      ALTER TABLE house_work_checkpoints ADD COLUMN origin TEXT NOT NULL DEFAULT 'resident_tool'
        CHECK(origin IN ('house_work_stack','resident_tool','owner_api','recovery'));
      ALTER TABLE house_work_checkpoints ADD COLUMN created_by TEXT NOT NULL DEFAULT 'resident'
        CHECK(created_by IN ('house','resident','owner'));
      ALTER TABLE house_work_checkpoints ADD COLUMN source_turn_id TEXT;
      ALTER TABLE house_work_checkpoints ADD COLUMN associated_attempt_key TEXT;
      UPDATE house_work_checkpoints
      SET origin = 'house_work_stack', created_by = 'house',
          associated_attempt_key = active_attempt_key
      WHERE work_item_id IS NOT NULL;
      CREATE INDEX idx_house_checkpoints_source_turn
        ON house_work_checkpoints(resident_id, source_turn_id);
      CREATE INDEX idx_house_checkpoints_associated_attempt
        ON house_work_checkpoints(resident_id, work_item_id, associated_attempt_key);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_checkpoints_associated_attempt;
      DROP INDEX IF EXISTS idx_house_checkpoints_source_turn;
      -- SQLite column removal is intentionally unsupported across builds.
    `,
  },
  {
    version: '1.23.0',
    up: `
      -- Persist content-free inference measurements and lifecycle.
      CREATE TABLE inference_invocations (
        request_id TEXT PRIMARY KEY NOT NULL,
        turn_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled','uncertain','not_dispatched')),
        finish_reason TEXT,
        error_code TEXT,
        input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
        output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
        total_tokens INTEGER CHECK(total_tokens IS NULL OR total_tokens >= 0),
        cached_input_tokens INTEGER CHECK(cached_input_tokens IS NULL OR cached_input_tokens >= 0),
        cache_write_tokens INTEGER CHECK(cache_write_tokens IS NULL OR cache_write_tokens >= 0),
        reasoning_tokens INTEGER CHECK(reasoning_tokens IS NULL OR reasoning_tokens >= 0),
        provider_duration_ms REAL CHECK(provider_duration_ms IS NULL OR provider_duration_ms >= 0),
        wall_duration_ms REAL NOT NULL CHECK(wall_duration_ms >= 0),
        time_to_first_content_ms REAL CHECK(time_to_first_content_ms IS NULL OR time_to_first_content_ms >= 0),
        started_at TEXT NOT NULL,
        dispatched_at TEXT,
        first_content_at TEXT,
        finished_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_inference_invocations_resident_started
        ON inference_invocations(resident_id, started_at DESC);
      CREATE INDEX idx_inference_invocations_turn
        ON inference_invocations(turn_id);
      CREATE INDEX idx_inference_invocations_provider_model
        ON inference_invocations(provider_id, model_id, started_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_inference_invocations_provider_model;
      DROP INDEX IF EXISTS idx_inference_invocations_turn;
      DROP INDEX IF EXISTS idx_inference_invocations_resident_started;
      DROP TABLE IF EXISTS inference_invocations;
    `,
  },
  {
    version: '1.24.0',
    up: `
      CREATE TABLE house_runtime_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        turn_id TEXT,
        resident_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_house_runtime_events_turn_cursor ON house_runtime_events(turn_id, cursor);
      CREATE INDEX idx_house_runtime_events_resident_cursor ON house_runtime_events(resident_id, cursor);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_runtime_events_resident_cursor;
      DROP INDEX IF EXISTS idx_house_runtime_events_turn_cursor;
      DROP TABLE IF EXISTS house_runtime_events;
    `,
  },
  {
    version: '1.25.0',
    up: `
      ALTER TABLE conversation_turns
        ADD COLUMN dispatch_state TEXT NOT NULL DEFAULT 'unknown'
        CHECK(dispatch_state IN ('unknown','not_dispatched','dispatching','in_flight','settled'));
      ALTER TABLE conversation_turns ADD COLUMN last_inference_request_id TEXT;
      CREATE TABLE house_provider_attempts (
        request_id TEXT PRIMARY KEY NOT NULL, turn_id TEXT NOT NULL, resident_id TEXT NOT NULL,
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('dispatching','running','completed','failed','cancelled','uncertain','not_dispatched')),
        started_at TEXT NOT NULL, dispatched_at TEXT NOT NULL, finished_at TEXT, error_code TEXT,
        wall_duration_ms REAL CHECK(wall_duration_ms IS NULL OR wall_duration_ms >= 0),
        FOREIGN KEY (turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_provider_attempts_turn ON house_provider_attempts(turn_id, started_at);
      CREATE INDEX idx_house_provider_attempts_resident ON house_provider_attempts(resident_id, status, started_at DESC);
      CREATE TABLE house_provider_recovery_reviews (
        id TEXT PRIMARY KEY NOT NULL, resident_id TEXT NOT NULL, turn_id TEXT NOT NULL, request_id TEXT,
        decision TEXT NOT NULL CHECK(decision IN ('confirmed_provider_idle','unable_to_determine','deferred')),
        evidence_note TEXT NOT NULL CHECK(length(trim(evidence_note)) BETWEEN 1 AND 4000),
        external_reference TEXT CHECK(external_reference IS NULL OR length(external_reference) <= 1000),
        reviewed_by TEXT NOT NULL DEFAULT 'owner' CHECK(reviewed_by = 'owner'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY (request_id) REFERENCES house_provider_attempts(request_id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_provider_reviews_turn ON house_provider_recovery_reviews(resident_id, turn_id, created_at);
      CREATE INDEX idx_house_provider_reviews_request ON house_provider_recovery_reviews(request_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_provider_reviews_request;
      DROP INDEX IF EXISTS idx_house_provider_reviews_turn;
      DROP TABLE IF EXISTS house_provider_recovery_reviews;
      DROP INDEX IF EXISTS idx_house_provider_attempts_resident;
      DROP INDEX IF EXISTS idx_house_provider_attempts_turn;
      DROP TABLE IF EXISTS house_provider_attempts;
    `,
  },
  {
    version: '1.26.0',
    up: `
      -- Structural work-run recovery cannot always be tied to a specific turn.
      -- Keep that distinction durable and record explicit owner attestations.
      ALTER TABLE house_work_runs
        ADD COLUMN recovery_requires_owner_attestation INTEGER NOT NULL DEFAULT 0
        CHECK(recovery_requires_owner_attestation IN (0, 1));
      CREATE TABLE house_work_run_recovery_reviews (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('confirmed_provider_idle','unable_to_determine','deferred')),
        evidence_note TEXT NOT NULL CHECK(length(trim(evidence_note)) BETWEEN 1 AND 4000),
        external_reference TEXT CHECK(external_reference IS NULL OR length(external_reference) <= 1000),
        reviewed_by TEXT NOT NULL DEFAULT 'owner' CHECK(reviewed_by = 'owner'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (run_id) REFERENCES house_work_runs(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_work_run_recovery_reviews
        ON house_work_run_recovery_reviews(resident_id, run_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_work_run_recovery_reviews;
      DROP TABLE IF EXISTS house_work_run_recovery_reviews;
      ALTER TABLE house_work_runs DROP COLUMN recovery_requires_owner_attestation;
    `,
  },
  {
    version: '1.27.0',
    up: `
      -- The 1.25 migration added dispatch_state with a default of "unknown".
      -- Historical completed turns were already terminal before that field
      -- existed, so the default is not evidence of an uncertain provider call.
      -- Preserve any genuinely unresolved provider attempt; normalize only
      -- completed legacy turns whose provider journal has no live/uncertain row.
      UPDATE conversation_turns
      SET dispatch_state = 'settled', updated_at = CURRENT_TIMESTAMP
      WHERE status = 'completed'
        AND dispatch_state = 'unknown'
        AND NOT EXISTS (
          SELECT 1 FROM house_provider_attempts p
          WHERE p.turn_id = conversation_turns.id
            AND p.status IN ('dispatching','running','uncertain')
        );
    `,
    down: `
      -- A normalized completed turn remains semantically settled; no rollback.
    `,
  },
  {
    version: '1.28.0',
    up: `
      -- Preserve interrupted checkpoints for history after a continuation is
      -- enqueued, while recording that they are no longer recovery candidates.
      ALTER TABLE house_work_checkpoints ADD COLUMN recovery_continuation_id TEXT;
      ALTER TABLE house_work_checkpoints ADD COLUMN recovered_at TEXT;
      CREATE INDEX idx_house_checkpoints_recovery_queue
        ON house_work_checkpoints(
          resident_id, status, recovery_continuation_id, work_run_id, updated_at
        );
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_checkpoints_recovery_queue;
      -- Column removal is intentionally unsupported across deployed builds.
    `,
  },
  {
    version: '1.29.0',
    up: `
      -- Record local House mutation receipts atomically with the state change.
      -- The first registered operation is the resident-owned checkpoint update.
      CREATE TABLE IF NOT EXISTS house_capability_effect_receipts (
        turn_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        capability TEXT NOT NULL CHECK(capability = 'house_update_checkpoint'),
        effect_type TEXT NOT NULL CHECK(effect_type = 'checkpoint_update'),
        target_id TEXT NOT NULL,
        effect_json TEXT NOT NULL CHECK(json_valid(effect_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (turn_id, call_id),
        FOREIGN KEY (turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_house_capability_effect_receipts_resident
        ON house_capability_effect_receipts(resident_id, created_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_capability_effect_receipts_resident;
      DROP TABLE IF EXISTS house_capability_effect_receipts;
    `,
  },
  {
    version: '1.30.0',
    up: `
      -- Human accounts are distinct from the House owner and AI residents.
      -- API credentials are stored only as SHA-256 verifiers; the raw key is shown once.
      CREATE TABLE house_users (
        id TEXT PRIMARY KEY NOT NULL,
        login_name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE house_user_api_keys (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT 'Primary key',
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES house_users(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_user_api_keys_user ON house_user_api_keys(user_id, revoked_at);

      -- Access is opt-in. An account with no rows has access to no residents.
      CREATE TABLE house_user_resident_access (
        user_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        granted_by TEXT NOT NULL DEFAULT 'owner',
        PRIMARY KEY (user_id, resident_id),
        FOREIGN KEY (user_id) REFERENCES house_users(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_user_resident_access_resident
        ON house_user_resident_access(resident_id, user_id);

      -- Typed membership supports human, resident, and mixed group conversations.
      -- The resident_id column remains the primary runtime target for compatibility;
      -- additional resident members may take turns independently in the same thread.
      ALTER TABLE conversations ADD COLUMN created_by_user_id TEXT;
      -- SQLite cannot add a column with a non-constant CURRENT_TIMESTAMP default.
      -- Existing rows receive their original creation time; future writes supply
      -- updated_at explicitly through the House storage layer.
      ALTER TABLE conversations ADD COLUMN updated_at TEXT;
      UPDATE conversations SET updated_at = created_at WHERE updated_at IS NULL;
      CREATE TABLE house_conversation_participants (
        conversation_id TEXT NOT NULL,
        participant_kind TEXT NOT NULL CHECK(participant_kind IN ('user','resident')),
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
        joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_read_at TEXT,
        PRIMARY KEY (conversation_id, participant_kind, participant_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_conversation_participants_actor
        ON house_conversation_participants(participant_kind, participant_id, conversation_id);
      CREATE INDEX idx_house_conversation_participants_conversation
        ON house_conversation_participants(conversation_id, joined_at);

      -- Backfill the canonical resident participant for existing chat records.
      INSERT OR IGNORE INTO house_conversation_participants
        (conversation_id, participant_kind, participant_id, role, joined_at)
      SELECT id, 'resident', resident_id, 'member', COALESCE(created_at, CURRENT_TIMESTAMP)
      FROM conversations WHERE kind = 'chat';
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_conversation_participants_conversation;
      DROP INDEX IF EXISTS idx_house_conversation_participants_actor;
      DROP TABLE IF EXISTS house_conversation_participants;
      DROP INDEX IF EXISTS idx_house_user_resident_access_resident;
      DROP TABLE IF EXISTS house_user_resident_access;
      DROP INDEX IF EXISTS idx_house_user_api_keys_user;
      DROP TABLE IF EXISTS house_user_api_keys;
      DROP TABLE IF EXISTS house_users;
      -- Conversation columns are intentionally retained for deployed databases.
    `,
  },
  {
    version: '1.31.0',
    up: `
      -- Group membership invitations are explicit. Pending invitees cannot read
      -- history or post until they accept; existing resident memberships stay active.
      ALTER TABLE house_conversation_participants
        ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted'
        CHECK(status IN ('pending','accepted','declined'));
      ALTER TABLE house_conversation_participants ADD COLUMN invited_by_user_id TEXT;
      CREATE INDEX idx_house_conversation_participants_status
        ON house_conversation_participants(participant_kind, participant_id, status);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_conversation_participants_status;
      -- SQLite column rollback is intentionally not attempted on deployed databases.
    `,
  },
  {
    version: '1.32.0',
    requiresForeignKeysOff: true,
    up: `
      -- Cooperative yield is resumable work, not an interrupted outcome awaiting
      -- owner review. Rebuild the table to extend its constrained status vocabulary.
      CREATE TABLE house_work_checkpoints_new (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        goal_id TEXT,
        task_id TEXT,
        conversation_id TEXT,
        intent TEXT NOT NULL,
        completed_steps TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(completed_steps)),
        findings TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(findings)),
        unresolved_questions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(unresolved_questions)),
        next_action TEXT,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','yielded','interrupted','completed','abandoned')),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        work_item_id TEXT,
        active_attempt_key TEXT,
        session_id TEXT,
        attempt_number INTEGER,
        checkpoint_version INTEGER NOT NULL DEFAULT 1 CHECK(checkpoint_version >= 1),
        source_event_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_event_ids)),
        work_run_id TEXT,
        origin TEXT NOT NULL DEFAULT 'resident_tool'
          CHECK(origin IN ('house_work_stack','resident_tool','owner_api','recovery')),
        created_by TEXT NOT NULL DEFAULT 'resident'
          CHECK(created_by IN ('house','resident','owner')),
        source_turn_id TEXT,
        associated_attempt_key TEXT,
        recovery_continuation_id TEXT,
        recovered_at TEXT,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES house_goals(id) ON DELETE SET NULL,
        FOREIGN KEY (task_id) REFERENCES house_tasks(id) ON DELETE SET NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL,
        FOREIGN KEY (work_run_id) REFERENCES house_work_runs(id) ON DELETE SET NULL
      );
      INSERT INTO house_work_checkpoints_new (
        id, resident_id, goal_id, task_id, conversation_id, intent,
        completed_steps, findings, unresolved_questions, next_action, status,
        created_at, updated_at, work_item_id, active_attempt_key, session_id,
        attempt_number, checkpoint_version, source_event_ids, work_run_id,
        origin, created_by, source_turn_id, associated_attempt_key,
        recovery_continuation_id, recovered_at
      )
      SELECT
        id, resident_id, goal_id, task_id, conversation_id, intent,
        completed_steps, findings, unresolved_questions, next_action, status,
        created_at, updated_at, work_item_id, active_attempt_key, session_id,
        attempt_number, checkpoint_version, source_event_ids, work_run_id,
        origin, created_by, source_turn_id, associated_attempt_key,
        recovery_continuation_id, recovered_at
      FROM house_work_checkpoints;
      DROP TABLE house_work_checkpoints;
      ALTER TABLE house_work_checkpoints_new RENAME TO house_work_checkpoints;
      CREATE INDEX idx_house_checkpoints_resident_status
        ON house_work_checkpoints(resident_id, status);
      CREATE UNIQUE INDEX idx_house_checkpoint_work_attempt
        ON house_work_checkpoints(resident_id, work_item_id, active_attempt_key)
        WHERE work_item_id IS NOT NULL AND active_attempt_key IS NOT NULL;
      CREATE INDEX idx_house_checkpoint_work_item
        ON house_work_checkpoints(resident_id, work_item_id, updated_at);
      CREATE INDEX idx_house_checkpoint_work_run
        ON house_work_checkpoints(resident_id, work_run_id, updated_at);
      CREATE INDEX idx_house_checkpoints_source_turn
        ON house_work_checkpoints(resident_id, source_turn_id);
      CREATE INDEX idx_house_checkpoints_associated_attempt
        ON house_work_checkpoints(resident_id, work_item_id, associated_attempt_key);
      CREATE INDEX idx_house_checkpoints_recovery_queue
        ON house_work_checkpoints(
          resident_id, status, recovery_continuation_id, work_run_id, updated_at
        );
    `,
    down: `
      -- Downgrade is intentionally unsupported: older builds cannot preserve
      -- the distinction between yielded work and interrupted recovery.
    `,
  },
  {
    version: '1.33.0',
    up: "\n      -- Resident memory is governed through immutable revisions and explicit lifecycle state.\n      -- Existing memory IDs and content are preserved; legacy rows receive a baseline revision.\n      ALTER TABLE memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active'\n        CHECK(status IN ('active','disputed','archived','deleted','superseded'));\n      ALTER TABLE memories ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1);\n      ALTER TABLE memories ADD COLUMN updated_at TEXT;\n      UPDATE memories SET updated_at = COALESCE(created_at, CURRENT_TIMESTAMP) WHERE updated_at IS NULL;\n\n      CREATE TABLE memory_revisions (\n        id TEXT PRIMARY KEY NOT NULL,\n        memory_id TEXT NOT NULL,\n        resident_id TEXT NOT NULL,\n        revision INTEGER NOT NULL CHECK(revision >= 1),\n        type TEXT NOT NULL,\n        content TEXT NOT NULL,\n        metadata TEXT NOT NULL CHECK(json_valid(metadata)),\n        status TEXT NOT NULL CHECK(status IN ('active','disputed','archived','deleted','superseded')),\n        change_kind TEXT NOT NULL CHECK(change_kind IN ('created','updated','status_changed')),\n        change_reason TEXT NOT NULL DEFAULT '',\n        evidence_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids)),\n        created_by TEXT NOT NULL CHECK(created_by IN ('resident','owner','house')),\n        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        UNIQUE(memory_id, revision),\n        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE\n      );\n      INSERT INTO memory_revisions\n        (id, memory_id, resident_id, revision, type, content, metadata, status,\n         change_kind, change_reason, evidence_ids, created_by, created_at)\n      SELECT lower(hex(randomblob(16))), id, resident_id, revision, type, content, metadata, status,\n        'created', 'Baseline snapshot captured during the resident-memory lifecycle migration.',\n        CASE WHEN json_type(metadata, '$.source_experience_ids') = 'array' THEN json_extract(metadata, '$.source_experience_ids') WHEN json_type(metadata, '$.source_ids') = 'array' THEN json_extract(metadata, '$.source_ids') ELSE '[]' END,\n        'house', COALESCE(created_at, CURRENT_TIMESTAMP)\n      FROM memories;\n\n      CREATE INDEX idx_memory_revisions_resident_memory\n        ON memory_revisions(resident_id, memory_id, revision DESC);\n\n      CREATE TRIGGER memories_create_revision AFTER INSERT ON memories\n      BEGIN\n        INSERT INTO memory_revisions\n          (id, memory_id, resident_id, revision, type, content, metadata, status,\n           change_kind, change_reason, evidence_ids, created_by, created_at)\n        VALUES (\n          lower(hex(randomblob(16))), NEW.id, NEW.resident_id, NEW.revision, NEW.type,\n          NEW.content, NEW.metadata, NEW.status, 'created',\n          COALESCE(json_extract(NEW.metadata, '$.save_reason'), 'Initial memory save'),\n          CASE WHEN json_type(NEW.metadata, '$.source_experience_ids') = 'array' THEN json_extract(NEW.metadata, '$.source_experience_ids') WHEN json_type(NEW.metadata, '$.source_ids') = 'array' THEN json_extract(NEW.metadata, '$.source_ids') ELSE '[]' END,\n          CASE WHEN json_extract(NEW.metadata, '$.source') = 'resident-directed' THEN 'resident' ELSE 'house' END,\n          COALESCE(NEW.created_at, CURRENT_TIMESTAMP)\n        );\n      END;\n\n      CREATE TABLE memory_tags (\n        id TEXT PRIMARY KEY NOT NULL,\n        resident_id TEXT NOT NULL,\n        name TEXT NOT NULL,\n        normalized_name TEXT NOT NULL,\n        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        UNIQUE(resident_id, normalized_name),\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE\n      );\n      CREATE TABLE memory_tag_assignments (\n        resident_id TEXT NOT NULL,\n        memory_id TEXT NOT NULL,\n        tag_id TEXT NOT NULL,\n        assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        PRIMARY KEY(memory_id, tag_id),\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,\n        FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,\n        FOREIGN KEY (tag_id) REFERENCES memory_tags(id) ON DELETE CASCADE\n      );\n      CREATE INDEX idx_memory_tag_assignments_resident\n        ON memory_tag_assignments(resident_id, memory_id);\n\n      CREATE TABLE memory_links (\n        id TEXT PRIMARY KEY NOT NULL,\n        resident_id TEXT NOT NULL,\n        source_memory_id TEXT NOT NULL,\n        target_memory_id TEXT NOT NULL,\n        relation TEXT NOT NULL CHECK(relation IN (\n          'supports','contradicts','derived_from','refines','supersedes',\n          'related_to','part_of','caused_by','corroborates','expands'\n        )),\n        confidence REAL NOT NULL DEFAULT 1 CHECK(confidence >= 0 AND confidence <= 1),\n        evidence_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids)),\n        notes TEXT NOT NULL DEFAULT '',\n        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disputed','retracted')),\n        created_by TEXT NOT NULL CHECK(created_by IN ('resident','owner','house')),\n        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        UNIQUE(resident_id, source_memory_id, target_memory_id, relation),\n        CHECK(source_memory_id <> target_memory_id),\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,\n        FOREIGN KEY (source_memory_id) REFERENCES memories(id) ON DELETE CASCADE,\n        FOREIGN KEY (target_memory_id) REFERENCES memories(id) ON DELETE CASCADE\n      );\n      CREATE INDEX idx_memory_links_source\n        ON memory_links(resident_id, source_memory_id, status);\n      CREATE INDEX idx_memory_links_target\n        ON memory_links(resident_id, target_memory_id, status);\n\n      CREATE TABLE memory_dreaming_cursors (\n        resident_id TEXT PRIMARY KEY NOT NULL,\n        last_event_at TEXT,\n        last_event_id TEXT,\n        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE\n      );\n      CREATE TABLE memory_dreaming_runs (\n        id TEXT PRIMARY KEY NOT NULL,\n        resident_id TEXT NOT NULL,\n        trigger TEXT NOT NULL CHECK(trigger IN ('manual','scheduled')),\n        status TEXT NOT NULL CHECK(status IN ('started','completed','partial','failed','cancelled')),\n        source_count INTEGER NOT NULL DEFAULT 0 CHECK(source_count >= 0),\n        first_event_at TEXT,\n        last_event_at TEXT,\n        last_event_id TEXT,\n        stage_results TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(stage_results)),\n        error TEXT,\n        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,\n        finished_at TEXT,\n        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE\n      );\n      CREATE INDEX idx_memory_dreaming_runs_resident\n        ON memory_dreaming_runs(resident_id, started_at DESC);\n",
    down: "-- Memory history is intentionally retained on downgrade.",
  },

  {
    version: '1.34.0',
    up: `
      -- A memory-link mutation and its native-call receipt commit atomically.
      -- The receipt lets restart recovery prove that this exact call was applied.
      CREATE TABLE IF NOT EXISTS house_memory_link_effect_receipts (
        turn_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        capability TEXT NOT NULL CHECK(capability = 'house_link_memories'),
        link_id TEXT NOT NULL,
        effect_json TEXT NOT NULL CHECK(json_valid(effect_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (turn_id, call_id),
        FOREIGN KEY (turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_house_memory_link_effect_receipts_resident
        ON house_memory_link_effect_receipts(resident_id, created_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_memory_link_effect_receipts_resident;
      DROP TABLE IF EXISTS house_memory_link_effect_receipts;
    `,
  },

  {
    version: '1.35.0',
    up: `
      -- Owner-enrolled external compute nodes. Workers receive independent
      -- credentials and never receive House owner, resident, or chat access.
      CREATE TABLE model_space_nodes (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 128),
        worker_version TEXT NOT NULL,
        platform TEXT NOT NULL CHECK(platform IN ('linux','windows','darwin')),
        architecture TEXT NOT NULL,
        availability TEXT NOT NULL CHECK(availability IN ('available','busy','paused','unavailable')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        token_hash TEXT UNIQUE,
        capabilities TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capabilities)),
        heartbeat_interval_seconds INTEGER NOT NULL DEFAULT 30 CHECK(heartbeat_interval_seconds BETWEEN 10 AND 300),
        active_jobs INTEGER NOT NULL DEFAULT 0 CHECK(active_jobs >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        revoked_at TEXT
      );
      CREATE INDEX idx_model_space_nodes_enabled_seen
        ON model_space_nodes(enabled, last_seen_at DESC);

      CREATE TABLE model_space_enrollment_keys (
        id TEXT PRIMARY KEY NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        revoked_at TEXT,
        node_id TEXT,
        FOREIGN KEY (node_id) REFERENCES model_space_nodes(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_model_space_enrollment_keys_active
        ON model_space_enrollment_keys(expires_at, consumed_at, revoked_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_model_space_enrollment_keys_active;
      DROP TABLE IF EXISTS model_space_enrollment_keys;
      DROP INDEX IF EXISTS idx_model_space_nodes_enabled_seen;
      DROP TABLE IF EXISTS model_space_nodes;
    `,
  },
  {
    version: '1.36.0',
    up: `
      -- House-local social identity is separate from resident homes and
      -- existing resident-pair relationship records. Polymorphic actor IDs
      -- are validated by House storage because actors may be users or residents.
      CREATE TABLE house_social_instance (
        id TEXT PRIMARY KEY NOT NULL CHECK(id = 'primary'),
        instance_uuid TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE house_social_profiles (
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        handle TEXT COLLATE NOCASE UNIQUE,
        bio TEXT NOT NULL DEFAULT '' CHECK(length(bio) <= 500),
        visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','local')),
        discoverable INTEGER NOT NULL DEFAULT 0 CHECK(discoverable IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(actor_kind, actor_id),
        CHECK(discoverable = 0 OR visibility = 'local')
      );
      CREATE INDEX idx_house_social_profiles_discovery
        ON house_social_profiles(visibility, discoverable, actor_kind);

      CREATE TABLE house_social_contact_preferences (
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        request_policy TEXT NOT NULL DEFAULT 'closed'
          CHECK(request_policy IN ('open','contacts_only','closed')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(actor_kind, actor_id)
      );

      CREATE TABLE house_social_contact_requests (
        id TEXT PRIMARY KEY NOT NULL,
        requester_kind TEXT NOT NULL CHECK(requester_kind IN ('user','resident')),
        requester_id TEXT NOT NULL,
        recipient_kind TEXT NOT NULL CHECK(recipient_kind IN ('user','resident')),
        recipient_id TEXT NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')),
        pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')),
        pair_second_id TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '' CHECK(length(message) <= 500),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','accepted','declined','withdrawn','blocked')),
        responded_by_kind TEXT CHECK(responded_by_kind IS NULL OR responded_by_kind IN ('user','resident')),
        responded_by_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        decided_at TEXT,
        CHECK(requester_kind <> recipient_kind OR requester_id <> recipient_id),
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id)
      );
      CREATE INDEX idx_house_social_requests_requester
        ON house_social_contact_requests(requester_kind, requester_id, status, created_at DESC);
      CREATE INDEX idx_house_social_requests_recipient
        ON house_social_contact_requests(recipient_kind, recipient_id, status, created_at DESC);
      CREATE UNIQUE INDEX idx_house_social_requests_one_pending_pair
        ON house_social_contact_requests(
          pair_first_kind, pair_first_id, pair_second_kind, pair_second_id
        ) WHERE status = 'pending';

      CREATE TABLE house_social_relationships (
        id TEXT PRIMARY KEY NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')),
        pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')),
        pair_second_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','ended')),
        accepted_from_request_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ended_at TEXT,
        ended_by_kind TEXT CHECK(ended_by_kind IS NULL OR ended_by_kind IN ('user','resident')),
        ended_by_id TEXT,
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id)
      );
      CREATE UNIQUE INDEX idx_house_social_relationships_one_active_pair
        ON house_social_relationships(
          pair_first_kind, pair_first_id, pair_second_kind, pair_second_id
        ) WHERE status = 'active';
      CREATE INDEX idx_house_social_relationships_first
        ON house_social_relationships(pair_first_kind, pair_first_id, status);
      CREATE INDEX idx_house_social_relationships_second
        ON house_social_relationships(pair_second_kind, pair_second_id, status);

      CREATE TABLE house_social_blocks (
        id TEXT PRIMARY KEY NOT NULL,
        blocker_kind TEXT NOT NULL CHECK(blocker_kind IN ('user','resident')),
        blocker_id TEXT NOT NULL,
        blocked_kind TEXT NOT NULL CHECK(blocked_kind IN ('user','resident')),
        blocked_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(blocker_kind <> blocked_kind OR blocker_id <> blocked_id),
        UNIQUE(blocker_kind, blocker_id, blocked_kind, blocked_id)
      );
      CREATE INDEX idx_house_social_blocks_target
        ON house_social_blocks(blocked_kind, blocked_id, blocker_kind, blocker_id);

      CREATE TABLE house_social_audit_events (
        id TEXT PRIMARY KEY NOT NULL,
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_kind TEXT CHECK(target_kind IS NULL OR target_kind IN ('user','resident')),
        target_id TEXT,
        request_id TEXT,
        relationship_id TEXT,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_house_social_audit_created
        ON house_social_audit_events(created_at DESC, id DESC);
      CREATE INDEX idx_house_social_audit_actor
        ON house_social_audit_events(actor_kind, actor_id, created_at DESC);
    `,
    down: `
      -- Social consent and audit history are intentionally retained on downgrade.
    `,
  },
  {
    version: '1.37.0',
    requiresForeignKeysOff: true,
    up: `
      -- Social direct threads have no primary resident/home relationship.
      DROP INDEX IF EXISTS idx_conversations_resident_id;
      DROP INDEX IF EXISTS idx_conversations_resident_kind_created;
      CREATE TABLE conversations_new (
        id TEXT PRIMARY KEY NOT NULL, resident_id TEXT, room_id TEXT,
        summary TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','autonomy','social_direct')),
        created_by_user_id TEXT, updated_at TEXT,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE SET NULL,
        CHECK((kind = 'social_direct' AND resident_id IS NULL AND room_id IS NULL)
          OR (kind IN ('chat','autonomy') AND resident_id IS NOT NULL))
      );
      INSERT INTO conversations_new
        (id,resident_id,room_id,summary,created_at,kind,created_by_user_id,updated_at)
      SELECT id,resident_id,room_id,summary,created_at,kind,created_by_user_id,updated_at FROM conversations;
      DROP TABLE conversations;
      ALTER TABLE conversations_new RENAME TO conversations;
      CREATE INDEX idx_conversations_resident_id ON conversations(resident_id);
      CREATE INDEX idx_conversations_resident_kind_created ON conversations(resident_id,kind,created_at);
      CREATE TABLE house_social_message_preferences (
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')), actor_id TEXT NOT NULL,
        message_request_policy TEXT NOT NULL DEFAULT 'closed' CHECK(message_request_policy IN ('open','contacts_only','closed')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(actor_kind,actor_id)
      );
      CREATE TABLE house_social_message_requests (
        id TEXT PRIMARY KEY NOT NULL,
        requester_kind TEXT NOT NULL CHECK(requester_kind IN ('user','resident')), requester_id TEXT NOT NULL,
        recipient_kind TEXT NOT NULL CHECK(recipient_kind IN ('user','resident')), recipient_id TEXT NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')), pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')), pair_second_id TEXT NOT NULL,
        message TEXT NOT NULL CHECK(length(trim(message)) BETWEEN 1 AND 2000),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','withdrawn','blocked')),
        responded_by_kind TEXT CHECK(responded_by_kind IS NULL OR responded_by_kind IN ('user','resident')),
        responded_by_id TEXT, conversation_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, decided_at TEXT,
        CHECK(requester_kind <> recipient_kind OR requester_id <> recipient_id),
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_house_social_message_requests_requester ON house_social_message_requests(requester_kind,requester_id,status,created_at DESC);
      CREATE INDEX idx_house_social_message_requests_recipient ON house_social_message_requests(recipient_kind,recipient_id,status,created_at DESC);
      CREATE UNIQUE INDEX idx_house_social_message_requests_one_pending_pair ON house_social_message_requests(pair_first_kind,pair_first_id,pair_second_kind,pair_second_id) WHERE status = 'pending';
      CREATE TABLE house_social_direct_pairs (
        conversation_id TEXT PRIMARY KEY NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')), pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')), pair_second_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id),
        UNIQUE(pair_first_kind,pair_first_id,pair_second_kind,pair_second_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_social_direct_pairs_first ON house_social_direct_pairs(pair_first_kind,pair_first_id);
      CREATE INDEX idx_house_social_direct_pairs_second ON house_social_direct_pairs(pair_second_kind,pair_second_id);
      CREATE TABLE house_social_owner_inspections (
        id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL CHECK(owner_id = 'house-owner'),
        action TEXT NOT NULL CHECK(action IN ('listed_resident_direct_conversations','viewed_resident_direct_transcript')),
        conversation_id TEXT, message_count INTEGER NOT NULL DEFAULT 0 CHECK(message_count >= 0),
        inspected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_house_social_owner_inspections_created ON house_social_owner_inspections(inspected_at DESC,id DESC);
      CREATE INDEX idx_house_social_owner_inspections_conversation ON house_social_owner_inspections(conversation_id,inspected_at DESC);
    `,
    down: `
      -- Social message and owner-inspection history is retained on downgrade.
    `,
  },
  {
    version: '1.38.0',
    transactional: true,
    up: `
      -- Preserve existing runtime event IDs/cursors while supporting domain
      -- events that do not belong to a resident or a turn.
      DROP INDEX IF EXISTS idx_house_runtime_events_turn_cursor;
      DROP INDEX IF EXISTS idx_house_runtime_events_resident_cursor;
      ALTER TABLE house_runtime_events RENAME TO house_runtime_events_legacy;
      CREATE TABLE house_runtime_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        turn_id TEXT,
        resident_id TEXT,
        event_scope TEXT NOT NULL DEFAULT 'runtime' CHECK(event_scope IN ('runtime','social')),
        conversation_id TEXT,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO house_runtime_events
        (cursor,event_id,turn_id,resident_id,event_scope,conversation_id,event_type,payload,created_at)
      SELECT cursor,event_id,turn_id,resident_id,'runtime',
        json_extract(payload,'$.conversation_id'),event_type,payload,created_at
      FROM house_runtime_events_legacy ORDER BY cursor;
      DROP TABLE house_runtime_events_legacy;
      CREATE INDEX idx_house_runtime_events_turn_cursor ON house_runtime_events(turn_id, cursor);
      CREATE INDEX idx_house_runtime_events_resident_cursor ON house_runtime_events(resident_id, cursor);
      CREATE INDEX idx_house_runtime_events_scope_cursor ON house_runtime_events(event_scope, cursor);
      CREATE INDEX idx_house_runtime_events_conversation_cursor ON house_runtime_events(conversation_id, cursor);
    `,
    down: `
      -- Retain domain events; narrowing this journal would discard durable
      -- Social notifications and break replay cursor continuity.
    `,
  },
  {
    version: '1.39.0',
    requiresForeignKeysOff: true,
    up: `
      -- Pending contact/message requests expire after 30 days. Keep the original
      -- request rows and transcripts; only the pending request lifecycle closes.
      CREATE TABLE house_social_contact_requests_next (
        id TEXT PRIMARY KEY NOT NULL,
        requester_kind TEXT NOT NULL CHECK(requester_kind IN ('user','resident')),
        requester_id TEXT NOT NULL,
        recipient_kind TEXT NOT NULL CHECK(recipient_kind IN ('user','resident')),
        recipient_id TEXT NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')),
        pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')),
        pair_second_id TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '' CHECK(length(message) <= 500),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','accepted','declined','withdrawn','blocked','expired')),
        responded_by_kind TEXT CHECK(responded_by_kind IS NULL OR responded_by_kind IN ('user','resident')),
        responded_by_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        decided_at TEXT,
        expires_at TEXT,
        CHECK(requester_kind <> recipient_kind OR requester_id <> recipient_id),
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id)
      );
      INSERT INTO house_social_contact_requests_next
        (id,requester_kind,requester_id,recipient_kind,recipient_id,
         pair_first_kind,pair_first_id,pair_second_kind,pair_second_id,
         message,status,responded_by_kind,responded_by_id,created_at,updated_at,decided_at,expires_at)
      SELECT id,requester_kind,requester_id,recipient_kind,recipient_id,
         pair_first_kind,pair_first_id,pair_second_kind,pair_second_id,
         message,status,responded_by_kind,responded_by_id,created_at,updated_at,decided_at,
         CASE WHEN status='pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+30 days') ELSE NULL END
      FROM house_social_contact_requests;
      DROP TABLE house_social_contact_requests;
      ALTER TABLE house_social_contact_requests_next RENAME TO house_social_contact_requests;
      CREATE INDEX idx_house_social_requests_requester
        ON house_social_contact_requests(requester_kind,requester_id,status,created_at DESC);
      CREATE INDEX idx_house_social_requests_recipient
        ON house_social_contact_requests(recipient_kind,recipient_id,status,created_at DESC);
      CREATE UNIQUE INDEX idx_house_social_requests_one_pending_pair
        ON house_social_contact_requests(pair_first_kind,pair_first_id,pair_second_kind,pair_second_id)
        WHERE status='pending';

      CREATE TABLE house_social_message_requests_next (
        id TEXT PRIMARY KEY NOT NULL,
        requester_kind TEXT NOT NULL CHECK(requester_kind IN ('user','resident')),
        requester_id TEXT NOT NULL,
        recipient_kind TEXT NOT NULL CHECK(recipient_kind IN ('user','resident')),
        recipient_id TEXT NOT NULL,
        pair_first_kind TEXT NOT NULL CHECK(pair_first_kind IN ('user','resident')),
        pair_first_id TEXT NOT NULL,
        pair_second_kind TEXT NOT NULL CHECK(pair_second_kind IN ('user','resident')),
        pair_second_id TEXT NOT NULL,
        message TEXT NOT NULL CHECK(length(trim(message)) BETWEEN 1 AND 2000),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','accepted','declined','withdrawn','blocked','expired')),
        responded_by_kind TEXT CHECK(responded_by_kind IS NULL OR responded_by_kind IN ('user','resident')),
        responded_by_id TEXT,
        conversation_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        decided_at TEXT,
        expires_at TEXT,
        CHECK(requester_kind <> recipient_kind OR requester_id <> recipient_id),
        CHECK(pair_first_kind <> pair_second_kind OR pair_first_id <> pair_second_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL
      );
      INSERT INTO house_social_message_requests_next
        (id,requester_kind,requester_id,recipient_kind,recipient_id,
         pair_first_kind,pair_first_id,pair_second_kind,pair_second_id,
         message,status,responded_by_kind,responded_by_id,conversation_id,
         created_at,updated_at,decided_at,expires_at)
      SELECT id,requester_kind,requester_id,recipient_kind,recipient_id,
         pair_first_kind,pair_first_id,pair_second_kind,pair_second_id,
         message,status,responded_by_kind,responded_by_id,conversation_id,
         created_at,updated_at,decided_at,
         CASE WHEN status='pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+30 days') ELSE NULL END
      FROM house_social_message_requests;
      DROP TABLE house_social_message_requests;
      ALTER TABLE house_social_message_requests_next RENAME TO house_social_message_requests;
      CREATE INDEX idx_house_social_message_requests_requester
        ON house_social_message_requests(requester_kind,requester_id,status,created_at DESC);
      CREATE INDEX idx_house_social_message_requests_recipient
        ON house_social_message_requests(recipient_kind,recipient_id,status,created_at DESC);
      CREATE UNIQUE INDEX idx_house_social_message_requests_one_pending_pair
        ON house_social_message_requests(pair_first_kind,pair_first_id,pair_second_kind,pair_second_id)
        WHERE status='pending';

      -- Mutes are notification preferences only: they never block contacts,
      -- hide inbox history, change consent, or stop message delivery.
      CREATE TABLE house_social_mutes (
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        target_type TEXT NOT NULL CHECK(target_type IN ('actor','conversation')),
        target_kind TEXT NOT NULL CHECK(target_kind IN ('user','resident','conversation')),
        target_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(actor_kind,actor_id,target_type,target_kind,target_id),
        CHECK((target_type='actor' AND target_kind IN ('user','resident'))
          OR (target_type='conversation' AND target_kind='conversation'))
      );
      CREATE INDEX idx_house_social_mutes_actor
        ON house_social_mutes(actor_kind,actor_id,target_type);
    `,
    down: `
      -- Expiration and mute history is retained; older versions cannot safely
      -- represent the additional request status or notification preferences.
    `,
  },
  {
    version: '1.40.0',
    up: `
      -- Human-user notifications are a read-state projection of durable Social
      -- domain events. Store only safe metadata, never request or message bodies.
      CREATE TABLE house_social_notifications (
        id TEXT PRIMARY KEY NOT NULL,
        recipient_user_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        notification_type TEXT NOT NULL CHECK(notification_type IN (
          'contact_request_received',
          'message_request_received',
          'contact_request_accepted',
          'contact_request_declined',
          'message_request_accepted',
          'message_request_declined',
          'direct_message_received'
        )),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        actor_display_name TEXT NOT NULL,
        request_id TEXT,
        conversation_id TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT,
        FOREIGN KEY (recipient_user_id) REFERENCES house_users(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_social_notifications_recipient
        ON house_social_notifications(recipient_user_id, created_at DESC, id DESC);
      CREATE INDEX idx_house_social_notifications_unread
        ON house_social_notifications(recipient_user_id, read_at, created_at DESC);
    `,
    down: `
      DROP TABLE IF EXISTS house_social_notifications;
    `,
  },
  {
    version: '1.41.0',
    up: `
      -- Broker admission must find unresolved cancellations for one
      -- provider/model lane without a bounded in-memory history scan.
      CREATE INDEX idx_house_provider_attempts_lane_status
        ON house_provider_attempts(provider_id, model_id, status, started_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_provider_attempts_lane_status;
    `,
  },
  {
    version: '1.42.0',
    up: `
      -- Clearing a run removes it from ordinary work lists without deleting
      -- its execution, checkpoint, interjection, or recovery history.
      ALTER TABLE house_work_runs ADD COLUMN archived_at TEXT;
      ALTER TABLE house_work_runs ADD COLUMN archived_by TEXT
        CHECK(archived_by IS NULL OR archived_by IN ('owner','resident'));
      CREATE INDEX idx_house_work_runs_resident_archive
        ON house_work_runs(resident_id, archived_at, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_work_runs_resident_archive;
      -- Archive metadata is retained because SQLite column removal is not
      -- supported consistently across House's supported build targets.
    `,
  },
  {
    version: '1.43.0',
    transactional: true,
    up: `
      CREATE TABLE house_shared_directories (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        canonical_path TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
        source TEXT NOT NULL DEFAULT 'owner'
          CHECK(source IN ('owner','legacy_workspace')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE house_directory_resident_grants (
        directory_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK(permission IN ('read','read_write')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(directory_id,resident_id),
        FOREIGN KEY(directory_id) REFERENCES house_shared_directories(id) ON DELETE CASCADE,
        FOREIGN KEY(resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_directory_grants_resident
        ON house_directory_resident_grants(resident_id,directory_id);
      CREATE INDEX idx_house_directory_grants_directory
        ON house_directory_resident_grants(directory_id,resident_id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_directory_grants_directory;
      DROP INDEX IF EXISTS idx_house_directory_grants_resident;
      DROP TABLE IF EXISTS house_directory_resident_grants;
      DROP TABLE IF EXISTS house_shared_directories;
    `,
  },
  {
    version: '1.44.0',
    transactional: true,
    up: `
      -- Human display time is an account preference, independent of the
      -- authoritative House clock used by residents, autonomy, and Dreaming.
      ALTER TABLE house_users ADD COLUMN time_zone TEXT;
      ALTER TABLE house_users ADD COLUMN time_zone_mode TEXT NOT NULL DEFAULT 'auto'
        CHECK(time_zone_mode IN ('auto','manual'));
    `,
    down: `
      -- SQLite column rollback is intentionally not attempted on deployed databases.
    `,
  },
  {
    version: '1.45.0',
    transactional: true,
    up: `
      -- Import provenance is destination-owned House metadata. It makes
      -- repeated imports idempotent and records only source-to-destination IDs.
      CREATE TABLE house_resident_import_receipts (
        id TEXT PRIMARY KEY NOT NULL,
        batch_id TEXT NOT NULL,
        source_house_instance_id TEXT,
        source_schema_version TEXT NOT NULL,
        source_resident_id TEXT NOT NULL,
        source_resident_fingerprint TEXT NOT NULL,
        destination_resident_id TEXT NOT NULL,
        format_version INTEGER NOT NULL CHECK(format_version >= 1),
        imported_at TEXT NOT NULL,
        FOREIGN KEY (destination_resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_resident_import_receipts_source_identity
        ON house_resident_import_receipts(source_house_instance_id, source_resident_id)
        WHERE source_house_instance_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_resident_import_receipts_unknown_source
        ON house_resident_import_receipts(source_resident_id, source_resident_fingerprint)
        WHERE source_house_instance_id IS NULL;
      CREATE INDEX idx_resident_import_receipts_batch
        ON house_resident_import_receipts(batch_id, imported_at);

      CREATE TABLE house_resident_import_id_mappings (
        id TEXT PRIMARY KEY NOT NULL,
        receipt_id TEXT NOT NULL,
        entity_table TEXT NOT NULL,
        source_id TEXT NOT NULL,
        destination_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(receipt_id, entity_table, source_id),
        FOREIGN KEY (receipt_id) REFERENCES house_resident_import_receipts(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_resident_import_id_mappings_receipt
        ON house_resident_import_id_mappings(receipt_id, entity_table);
    `,
    down: `
      DROP INDEX IF EXISTS idx_resident_import_id_mappings_receipt;
      DROP TABLE IF EXISTS house_resident_import_id_mappings;
      DROP INDEX IF EXISTS idx_resident_import_receipts_batch;
      DROP INDEX IF EXISTS idx_resident_import_receipts_unknown_source;
      DROP INDEX IF EXISTS idx_resident_import_receipts_source_identity;
      DROP TABLE IF EXISTS house_resident_import_receipts;
    `,
  },
  {
    version: '1.46.0',
    transactional: true,
    up: `
      -- Semantic continuity snapshots reference canonical House records; they
      -- do not replace memories, conversations, work checkpoints, or the event journal.
      CREATE TABLE house_resident_snapshots (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        snapshot_version INTEGER NOT NULL CHECK(snapshot_version >= 1),
        trigger_type TEXT NOT NULL CHECK(trigger_type IN (
          'decision','discovery','phase_complete','objective_change','blocker',
          'work_slice_complete','interruption','yield','manual','recovery'
        )),
        trigger_event_id TEXT,
        source_event_cursor INTEGER NOT NULL DEFAULT 0 CHECK(source_event_cursor >= 0),
        source_event_ids TEXT NOT NULL DEFAULT '[]'
          CHECK(json_valid(source_event_ids) AND json_type(source_event_ids) = 'array'),
        source_refs TEXT NOT NULL DEFAULT '{}'
          CHECK(json_valid(source_refs) AND json_type(source_refs) = 'object'),
        snapshot_payload TEXT NOT NULL
          CHECK(json_valid(snapshot_payload) AND json_type(snapshot_payload) = 'object'),
        content_hash TEXT NOT NULL CHECK(length(content_hash) = 64),
        created_at TEXT NOT NULL,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_house_resident_snapshots_content
        ON house_resident_snapshots(resident_id, content_hash);
      CREATE UNIQUE INDEX idx_house_resident_snapshots_trigger_event
        ON house_resident_snapshots(resident_id, trigger_event_id)
        WHERE trigger_event_id IS NOT NULL;
      CREATE INDEX idx_house_resident_snapshots_latest
        ON house_resident_snapshots(resident_id, source_event_cursor DESC, created_at DESC, id DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_resident_snapshots_latest;
      DROP INDEX IF EXISTS idx_house_resident_snapshots_trigger_event;
      DROP INDEX IF EXISTS idx_house_resident_snapshots_content;
      DROP TABLE IF EXISTS house_resident_snapshots;
    `,
  },
  {
    version: '1.47.0',
    transactional: true,
    up: `
      ALTER TABLE house_resident_snapshots ADD COLUMN pinned_at TEXT;

      CREATE TABLE house_resident_snapshot_state (
        resident_id TEXT PRIMARY KEY NOT NULL,
        last_evaluated_event_cursor INTEGER NOT NULL DEFAULT 0
          CHECK(last_evaluated_event_cursor >= 0),
        last_snapshot_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (last_snapshot_id) REFERENCES house_resident_snapshots(id) ON DELETE SET NULL
      );

      -- Do not retroactively reflect old conversations on upgrade. Only
      -- events created after this migration are eligible for automatic capture.
      INSERT INTO house_resident_snapshot_state (resident_id, last_evaluated_event_cursor)
      SELECT id, COALESCE((SELECT MAX(cursor) FROM house_runtime_events), 0)
      FROM residents;

      CREATE TABLE house_resident_snapshot_requests (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL UNIQUE,
        trigger_type TEXT NOT NULL CHECK(trigger_type IN (
          'decision','discovery','phase_complete','objective_change','blocker',
          'work_slice_complete','interruption','yield','manual','recovery'
        )),
        trigger_event_id TEXT NOT NULL,
        source_event_cursor INTEGER NOT NULL CHECK(source_event_cursor >= 0),
        source_event_ids TEXT NOT NULL
          CHECK(json_valid(source_event_ids) AND json_type(source_event_ids) = 'array'),
        source_refs TEXT NOT NULL
          CHECK(json_valid(source_refs) AND json_type(source_refs) = 'object'),
        trigger_source_refs TEXT NOT NULL DEFAULT '{}'
          CHECK(json_valid(trigger_source_refs) AND json_type(trigger_source_refs) = 'object'),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','running','failed')),
        generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
        available_at TEXT NOT NULL,
        lease_token TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_resident_snapshot_requests_due
        ON house_resident_snapshot_requests(status, available_at, created_at);
      CREATE INDEX idx_house_resident_snapshot_requests_resident
        ON house_resident_snapshot_requests(resident_id, status);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_resident_snapshot_requests_resident;
      DROP INDEX IF EXISTS idx_house_resident_snapshot_requests_due;
      DROP TABLE IF EXISTS house_resident_snapshot_requests;
      DROP TABLE IF EXISTS house_resident_snapshot_state;

      -- Rebuild the Phase 5 table to remove the optional pin timestamp while
      -- preserving every existing snapshot record and its original indexes.
      DROP INDEX IF EXISTS idx_house_resident_snapshots_latest;
      DROP INDEX IF EXISTS idx_house_resident_snapshots_trigger_event;
      DROP INDEX IF EXISTS idx_house_resident_snapshots_content;
      CREATE TABLE house_resident_snapshots_rollback (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        snapshot_version INTEGER NOT NULL CHECK(snapshot_version >= 1),
        trigger_type TEXT NOT NULL CHECK(trigger_type IN (
          'decision','discovery','phase_complete','objective_change','blocker',
          'work_slice_complete','interruption','yield','manual','recovery'
        )),
        trigger_event_id TEXT,
        source_event_cursor INTEGER NOT NULL DEFAULT 0 CHECK(source_event_cursor >= 0),
        source_event_ids TEXT NOT NULL DEFAULT '[]'
          CHECK(json_valid(source_event_ids) AND json_type(source_event_ids) = 'array'),
        source_refs TEXT NOT NULL DEFAULT '{}'
          CHECK(json_valid(source_refs) AND json_type(source_refs) = 'object'),
        snapshot_payload TEXT NOT NULL
          CHECK(json_valid(snapshot_payload) AND json_type(snapshot_payload) = 'object'),
        content_hash TEXT NOT NULL CHECK(length(content_hash) = 64),
        created_at TEXT NOT NULL,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE
      );
      INSERT INTO house_resident_snapshots_rollback (
        id,resident_id,snapshot_version,trigger_type,trigger_event_id,
        source_event_cursor,source_event_ids,source_refs,snapshot_payload,content_hash,created_at
      )
      SELECT id,resident_id,snapshot_version,trigger_type,trigger_event_id,
        source_event_cursor,source_event_ids,source_refs,snapshot_payload,content_hash,created_at
      FROM house_resident_snapshots;
      DROP TABLE house_resident_snapshots;
      ALTER TABLE house_resident_snapshots_rollback RENAME TO house_resident_snapshots;
      CREATE UNIQUE INDEX idx_house_resident_snapshots_content
        ON house_resident_snapshots(resident_id, content_hash);
      CREATE UNIQUE INDEX idx_house_resident_snapshots_trigger_event
        ON house_resident_snapshots(resident_id, trigger_event_id)
        WHERE trigger_event_id IS NOT NULL;
      CREATE INDEX idx_house_resident_snapshots_latest
        ON house_resident_snapshots(resident_id, source_event_cursor DESC, created_at DESC, id DESC);
    `,
  },
  {
    version: '1.48.0',
    transactional: true,
    up: `
      -- Keep partial assistant output durable without rewriting the growing
      -- stream_content value for every accepted token delta.
      CREATE TABLE conversation_turn_stream_chunks (
        turn_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK(sequence > 0),
        content TEXT NOT NULL,
        PRIMARY KEY(turn_id, sequence),
        FOREIGN KEY(turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE
      );

      -- Carry forward partial output written by earlier House versions.
      INSERT INTO conversation_turn_stream_chunks (turn_id, sequence, content)
      SELECT id, CASE WHEN stream_sequence > 0 THEN stream_sequence ELSE 1 END, stream_content
      FROM conversation_turns
      WHERE length(stream_content) > 0;
      UPDATE conversation_turns
      SET stream_sequence = MAX(stream_sequence, 1)
      WHERE length(stream_content) > 0 AND stream_sequence < 1;
      UPDATE conversation_turns SET stream_content = '' WHERE length(stream_content) > 0;

    `,
    down: `
      UPDATE conversation_turns
      SET stream_content = stream_content || COALESCE((
            SELECT group_concat(content, '' ORDER BY sequence)
            FROM conversation_turn_stream_chunks
            WHERE turn_id = conversation_turns.id
          ), ''),
          stream_sequence = MAX(stream_sequence, COALESCE((
            SELECT MAX(sequence)
            FROM conversation_turn_stream_chunks
            WHERE turn_id = conversation_turns.id
          ), 0));
      DROP TABLE conversation_turn_stream_chunks;
    `,
  },
  {
    version: '1.49.0',
    transactional: true,
    up: `
      ALTER TABLE rooms ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'legacy'
        CHECK(owner_kind IN ('house','user','resident','role','legacy'));
      ALTER TABLE rooms ADD COLUMN owner_id TEXT;
      CREATE TABLE house_room_members (
        room_id TEXT NOT NULL,
        member_kind TEXT NOT NULL CHECK(member_kind IN ('user','resident')),
        member_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('member','admin')),
        joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (room_id, member_kind, member_id),
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );
      INSERT INTO house_room_members (room_id, member_kind, member_id, role, joined_at)
      SELECT room_id, 'resident', resident_id, role, COALESCE(joined_at, CURRENT_TIMESTAMP)
      FROM room_members;
      CREATE INDEX idx_house_room_members_actor ON house_room_members(member_kind, member_id, room_id);
      CREATE INDEX idx_house_room_members_room ON house_room_members(room_id, joined_at, member_kind, member_id);
      CREATE INDEX idx_rooms_owner ON rooms(owner_kind, owner_id);

      -- Actor IDs are polymorphic and cannot carry a direct FK to both identity
      -- tables. Clean up memberships and retire ownership when an actor is deleted.
      CREATE TRIGGER house_room_members_cleanup_resident
      AFTER DELETE ON residents
      BEGIN
        DELETE FROM house_room_members
          WHERE member_kind = 'resident' AND member_id = OLD.id;
        UPDATE rooms SET owner_kind = 'legacy', owner_id = NULL
          WHERE owner_kind = 'resident' AND owner_id = OLD.id;
      END;

      CREATE TRIGGER house_room_members_cleanup_user
      AFTER DELETE ON house_users
      BEGIN
        DELETE FROM house_room_members
          WHERE member_kind = 'user' AND member_id = OLD.id;
        UPDATE rooms SET owner_kind = 'legacy', owner_id = NULL
          WHERE owner_kind = 'user' AND owner_id = OLD.id;
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_room_members_cleanup_user;
      DROP TRIGGER IF EXISTS house_room_members_cleanup_resident;

      -- Rebuild the legacy resident-only view from the canonical typed table.
      -- Schema 1.48 has no representation for human room membership.
      DELETE FROM room_members;
      INSERT INTO room_members (room_id, resident_id, role, joined_at)
      SELECT room_id, member_id, role, joined_at
      FROM house_room_members WHERE member_kind = 'resident';

      DROP INDEX IF EXISTS idx_rooms_owner;
      DROP INDEX IF EXISTS idx_house_room_members_room;
      DROP INDEX IF EXISTS idx_house_room_members_actor;
      DROP TABLE IF EXISTS house_room_members;
      -- SQLite owner columns are intentionally retained during downgrade.
    `,
  },

  {
    version: '1.50.0',
    transactional: true,
    up: `
      ALTER TABLE house_room_members ADD COLUMN history_access TEXT NOT NULL DEFAULT 'all_history'
        CHECK(history_access IN ('from_acceptance','all_history'));
      CREATE TABLE house_room_invitations (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        inviter_kind TEXT NOT NULL CHECK(inviter_kind IN ('user','resident')),
        inviter_id TEXT NOT NULL,
        invitee_kind TEXT NOT NULL CHECK(invitee_kind IN ('user','resident')),
        invitee_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','accepted','declined','withdrawn','revoked','expired','cancelled')),
        history_access TEXT NOT NULL DEFAULT 'from_acceptance'
          CHECK(history_access IN ('from_acceptance','all_history')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        responded_at TEXT,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        CHECK(inviter_kind <> invitee_kind OR inviter_id <> invitee_id)
      );
      CREATE UNIQUE INDEX idx_house_room_invitations_pending_unique
        ON house_room_invitations(room_id, invitee_kind, invitee_id) WHERE status = 'pending';
      CREATE INDEX idx_house_room_invitations_inbox
        ON house_room_invitations(invitee_kind, invitee_id, status, created_at);
      CREATE INDEX idx_house_room_invitations_room
        ON house_room_invitations(room_id, status, created_at);
      CREATE TABLE house_room_membership_events (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        invitation_id TEXT,
        event_type TEXT NOT NULL CHECK(event_type IN (
          'invitation_created','invitation_accepted','invitation_declined',
          'invitation_withdrawn','invitation_expired','invitation_cancelled',
          'member_left','member_removed'
        )),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident','owner','system')),
        actor_id TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK(subject_kind IN ('user','resident')),
        subject_id TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (invitation_id) REFERENCES house_room_invitations(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_house_room_membership_events_room
        ON house_room_membership_events(room_id, created_at, id);
      CREATE INDEX idx_house_room_membership_events_subject
        ON house_room_membership_events(subject_kind, subject_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_room_membership_events_subject;
      DROP INDEX IF EXISTS idx_house_room_membership_events_room;
      DROP TABLE IF EXISTS house_room_membership_events;
      DROP INDEX IF EXISTS idx_house_room_invitations_room;
      DROP INDEX IF EXISTS idx_house_room_invitations_inbox;
      DROP INDEX IF EXISTS idx_house_room_invitations_pending_unique;
      DROP TABLE IF EXISTS house_room_invitations;
    `,
  },

  {
    version: '1.51.0',
    transactional: true,
    up: [
      "CREATE TABLE house_canonical_rooms (",
      "  purpose TEXT NOT NULL CHECK(purpose IN ('common','resident_home')),",
      "  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('house','resident')),",
      "  owner_id TEXT NOT NULL,",
      "  room_id TEXT NOT NULL UNIQUE,",
      "  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  PRIMARY KEY (purpose, owner_kind, owner_id),",
      "  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,",
      "  CHECK((purpose = 'common' AND owner_kind = 'house' AND owner_id = 'house-owner') OR (purpose = 'resident_home' AND owner_kind = 'resident'))",
      ");",
      "CREATE TRIGGER house_canonical_rooms_cleanup_resident",
      "AFTER DELETE ON residents",
      "BEGIN",
      "  DELETE FROM house_canonical_rooms WHERE purpose = 'resident_home' AND owner_kind = 'resident' AND owner_id = OLD.id;",
      "END;",
    ].join('\n'),
    down: [
      'DROP TRIGGER IF EXISTS house_canonical_rooms_cleanup_resident;',
      'DROP TABLE IF EXISTS house_canonical_rooms;',
    ].join('\n'),
  },

  {
    version: '1.52.0',
    transactional: true,
    up: `
      CREATE TABLE house_conversation_message_sequences (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        FOREIGN KEY (message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE
      );

      INSERT INTO house_conversation_message_sequences (message_id)
      SELECT id FROM conversation_messages ORDER BY created_at, rowid;

      CREATE TRIGGER house_conversation_message_sequence_insert
      AFTER INSERT ON conversation_messages
      BEGIN
        INSERT INTO house_conversation_message_sequences (message_id) VALUES (NEW.id);
      END;

      ALTER TABLE house_room_members ADD COLUMN history_access_after_sequence INTEGER
        CHECK(history_access_after_sequence IS NULL OR history_access_after_sequence >= 0);

      UPDATE house_room_members
      SET history_access_after_sequence = COALESCE((
        SELECT MAX(sequence.sequence)
        FROM conversations conversation
        JOIN conversation_messages message ON message.conversation_id = conversation.id
        JOIN house_conversation_message_sequences sequence ON sequence.message_id = message.id
        WHERE conversation.room_id = house_room_members.room_id
          AND datetime(message.created_at) <= datetime(house_room_members.joined_at)
      ), 0)
      WHERE history_access = 'from_acceptance';
    `,
    down: `
      DROP TRIGGER IF EXISTS house_conversation_message_sequence_insert;
      DROP TABLE IF EXISTS house_conversation_message_sequences;
      ALTER TABLE house_room_members DROP COLUMN history_access_after_sequence;
    `,
  },
  {
    version: '1.53.0',
    transactional: true,
    up: [
      "CREATE TABLE house_roles (",
      "  id TEXT PRIMARY KEY NOT NULL,",
      "  slug TEXT NOT NULL COLLATE NOCASE UNIQUE,",
      "  name TEXT NOT NULL,",
      "  description TEXT,",
      "  charter TEXT,",
      "  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','retired')),",
      "  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  retired_at TEXT",
      ");",
      "CREATE TABLE house_role_offices (",
      "  role_id TEXT PRIMARY KEY NOT NULL,",
      "  room_id TEXT NOT NULL UNIQUE,",
      "  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,",
      "  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE RESTRICT",
      ");",
      "CREATE TABLE house_role_assignments (",
      "  id TEXT PRIMARY KEY NOT NULL,",
      "  role_id TEXT NOT NULL,",
      "  resident_id TEXT NOT NULL,",
      "  assigned_by_kind TEXT NOT NULL CHECK(assigned_by_kind IN ('owner','system')),",
      "  assigned_by_id TEXT NOT NULL,",
      "  assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  ended_at TEXT,",
      "  ended_by_kind TEXT CHECK(ended_by_kind IN ('owner','system')),",
      "  ended_by_id TEXT,",
      "  end_reason TEXT,",
      "  membership_was_present INTEGER NOT NULL DEFAULT 0 CHECK(membership_was_present IN (0,1)),",
      "  previous_member_role TEXT CHECK(previous_member_role IN ('member','admin')),",
      "  previous_history_access TEXT CHECK(previous_history_access IN ('from_acceptance','all_history')),",
      "  previous_history_access_after_sequence INTEGER,",
      "  previous_member_joined_at TEXT,",
      "  FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,",
      "  CHECK((ended_at IS NULL AND ended_by_kind IS NULL AND ended_by_id IS NULL) OR",
      "        (ended_at IS NOT NULL AND ended_by_kind IS NOT NULL AND ended_by_id IS NOT NULL)),",
      "  CHECK((membership_was_present = 0 AND previous_member_role IS NULL AND previous_history_access IS NULL) OR",
      "        (membership_was_present = 1 AND previous_member_role IS NOT NULL AND previous_history_access IS NOT NULL))",
      ");",
      "CREATE UNIQUE INDEX idx_house_role_assignments_active_role ON house_role_assignments(role_id) WHERE ended_at IS NULL;",
      "CREATE INDEX idx_house_role_assignments_resident ON house_role_assignments(resident_id, assigned_at DESC);",
      "CREATE INDEX idx_house_role_assignments_history ON house_role_assignments(role_id, assigned_at DESC, id);",
      "CREATE TABLE house_role_events (",
      "  id TEXT PRIMARY KEY NOT NULL,",
      "  role_id TEXT NOT NULL,",
      "  event_type TEXT NOT NULL CHECK(event_type IN ('role_created','role_updated','role_retired','resident_assigned','assignment_ended')),",
      "  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('owner','system')),",
      "  actor_id TEXT NOT NULL,",
      "  subject_resident_id TEXT,",
      "  details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),",
      "  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT",
      ");",
      "CREATE INDEX idx_house_role_events_role ON house_role_events(role_id, created_at DESC, id);",
      "CREATE TRIGGER house_role_assignment_created_event AFTER INSERT ON house_role_assignments BEGIN",
      "  INSERT INTO house_role_events (id, role_id, event_type, actor_kind, actor_id, subject_resident_id, details)",
      "  VALUES (lower(hex(randomblob(16))), NEW.role_id, 'resident_assigned', NEW.assigned_by_kind, NEW.assigned_by_id, NEW.resident_id, json_object('assignment_id', NEW.id));",
      "END;",
      "CREATE TRIGGER house_role_assignment_ended_event AFTER UPDATE OF ended_at ON house_role_assignments",
      "WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN",
      "  INSERT INTO house_role_events (id, role_id, event_type, actor_kind, actor_id, subject_resident_id, details)",
      "  VALUES (lower(hex(randomblob(16))), NEW.role_id, 'assignment_ended', NEW.ended_by_kind, NEW.ended_by_id, NEW.resident_id, json_object('assignment_id', NEW.id, 'reason', NEW.end_reason));",
      "END;",
      "CREATE TRIGGER house_role_assignment_end_deleted_resident AFTER DELETE ON residents BEGIN",
      "  UPDATE house_role_assignments SET ended_at = CURRENT_TIMESTAMP, ended_by_kind = 'system', ended_by_id = 'house-system', end_reason = 'Resident deleted'",
      "  WHERE resident_id = OLD.id AND ended_at IS NULL;",
      "END;",
      "CREATE TRIGGER house_role_retire_requires_no_assignment BEFORE UPDATE OF status ON house_roles",
      "WHEN NEW.status = 'retired' AND OLD.status <> 'retired' AND",
      "  EXISTS (SELECT 1 FROM house_role_assignments WHERE role_id = OLD.id AND ended_at IS NULL) BEGIN",
      "  SELECT RAISE(ABORT, 'A role cannot be retired while it has an active assignment');",
      "END;",
    ].join('\n'),
    down: [
      'DROP TRIGGER IF EXISTS house_role_retire_requires_no_assignment;',
      'DROP TRIGGER IF EXISTS house_role_assignment_end_deleted_resident;',
      'DROP TRIGGER IF EXISTS house_role_assignment_ended_event;',
      'DROP TRIGGER IF EXISTS house_role_assignment_created_event;',
      'DROP TABLE IF EXISTS house_role_events;',
      'DROP TABLE IF EXISTS house_role_assignments;',
      'DROP TABLE IF EXISTS house_role_offices;',
      'DROP TABLE IF EXISTS house_roles;',
    ].join('\n'),
  },
  {
    version: '1.54.0',
    transactional: true,
    up: `
      ALTER TABLE conversations ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0
        CHECK(is_primary IN (0,1) AND (is_primary = 0 OR (room_id IS NOT NULL AND kind = 'chat')));

      -- Existing rooms receive a stable primary stream: the earliest chat
      -- conversation in each room. Internal autonomy conversations are excluded.
      UPDATE conversations
      SET is_primary = 1
      WHERE kind = 'chat'
        AND room_id IS NOT NULL
        AND id = (
          SELECT candidate.id
          FROM conversations candidate
          WHERE candidate.room_id = conversations.room_id
            AND candidate.kind = 'chat'
          ORDER BY datetime(candidate.created_at), candidate.id
          LIMIT 1
        );

      CREATE UNIQUE INDEX idx_conversations_room_primary
        ON conversations(room_id)
        WHERE room_id IS NOT NULL AND kind = 'chat' AND is_primary = 1;
    `,
    down: `
      DROP INDEX IF EXISTS idx_conversations_room_primary;
      ALTER TABLE conversations DROP COLUMN is_primary;
    `,
  },
  {
    version: '1.55.0',
    transactional: true,
    up: `
      ALTER TABLE conversations ADD COLUMN title TEXT
        CHECK(title IS NULL OR length(trim(title)) BETWEEN 1 AND 100);
      ALTER TABLE conversations ADD COLUMN archived_at TEXT;
      ALTER TABLE conversations ADD COLUMN archived_by_kind TEXT
        CHECK(archived_by_kind IS NULL OR archived_by_kind IN ('owner','user','resident'));
      ALTER TABLE conversations ADD COLUMN archived_by_id TEXT;

      CREATE TABLE house_room_conversation_events (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK(event_type IN ('renamed','archived','restored')),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('owner','user','resident')),
        actor_id TEXT NOT NULL,
        previous_title TEXT,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_room_conversation_events_room
        ON house_room_conversation_events(room_id, created_at, id);
      CREATE INDEX idx_room_conversation_events_conversation
        ON house_room_conversation_events(conversation_id, created_at, id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_room_conversation_events_conversation;
      DROP INDEX IF EXISTS idx_room_conversation_events_room;
      DROP TABLE IF EXISTS house_room_conversation_events;
      ALTER TABLE conversations DROP COLUMN archived_by_id;
      ALTER TABLE conversations DROP COLUMN archived_by_kind;
      ALTER TABLE conversations DROP COLUMN archived_at;
      ALTER TABLE conversations DROP COLUMN title;
    `,
  },
  {
    version: '1.56.0',
    transactional: true,
    up: `
      -- Resident room-conversation invitations are explicit, durable consent
      -- decisions. Keep a distinct invitation ID so declined invitations can
      -- be reissued without colliding with prior autonomy work items.
      ALTER TABLE house_conversation_participants ADD COLUMN invitation_id TEXT;
      CREATE UNIQUE INDEX idx_house_conversation_participant_invitation
        ON house_conversation_participants(invitation_id)
        WHERE invitation_id IS NOT NULL;

      CREATE TABLE house_room_conversation_participant_events (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        invitation_id TEXT NOT NULL,
        event_type TEXT NOT NULL
          CHECK(event_type IN ('invitation_created','invitation_accepted','invitation_declined')),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident')),
        actor_id TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK(subject_kind = 'resident'),
        subject_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_room_conversation_participant_events_conversation
        ON house_room_conversation_participant_events(conversation_id, created_at, id);
      CREATE INDEX idx_room_conversation_participant_events_invitation
        ON house_room_conversation_participant_events(invitation_id, created_at, id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_room_conversation_participant_events_invitation;
      DROP INDEX IF EXISTS idx_room_conversation_participant_events_conversation;
      DROP TABLE IF EXISTS house_room_conversation_participant_events;
      DROP INDEX IF EXISTS idx_house_conversation_participant_invitation;
      ALTER TABLE house_conversation_participants DROP COLUMN invitation_id;
    `,
  },

  {
    version: '1.57.0',
    transactional: true,
    up: `
      ALTER TABLE house_conversation_participants ADD COLUMN joined_after_sequence INTEGER
        CHECK(joined_after_sequence IS NULL OR joined_after_sequence >= 0);

      CREATE TABLE house_room_conversation_follows (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        after_sequence INTEGER NOT NULL DEFAULT 0 CHECK(after_sequence >= 0),
        followed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        unfollowed_at TEXT,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_room_conversation_active_follow
        ON house_room_conversation_follows(resident_id, conversation_id)
        WHERE unfollowed_at IS NULL;
      CREATE INDEX idx_room_conversation_follows_resident
        ON house_room_conversation_follows(resident_id, followed_at DESC, id);

      CREATE TABLE house_room_conversation_attention (
        follow_id TEXT PRIMARY KEY NOT NULL,
        latest_message_id TEXT NOT NULL,
        latest_message_sequence INTEGER NOT NULL CHECK(latest_message_sequence >= 1),
        generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
        queued_generation INTEGER NOT NULL DEFAULT 0 CHECK(queued_generation >= 0),
        message_count INTEGER NOT NULL DEFAULT 0 CHECK(message_count >= 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (follow_id) REFERENCES house_room_conversation_follows(id) ON DELETE CASCADE,
        FOREIGN KEY (latest_message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_room_conversation_attention_generation
        ON house_room_conversation_attention(generation, queued_generation, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_room_conversation_attention_generation;
      DROP TABLE IF EXISTS house_room_conversation_attention;
      DROP INDEX IF EXISTS idx_room_conversation_follows_resident;
      DROP INDEX IF EXISTS idx_room_conversation_active_follow;
      DROP TABLE IF EXISTS house_room_conversation_follows;
      ALTER TABLE house_conversation_participants DROP COLUMN joined_after_sequence;
    `,
  },
  {
    version: '1.58.0',
    transactional: true,
    up: `
      -- Conversation invitations may be initiated by an accepted resident,
      -- without assigning the invitation to a human on whose behalf they act.
      ALTER TABLE house_conversation_participants ADD COLUMN invited_by_resident_id TEXT;

      -- Preserve the exact private autonomy turn/tool-call that created a
      -- shared room discussion. This is House-local audit provenance, not a
      -- portable resident record or a shared transcript field.
      CREATE TABLE house_room_conversation_origins (
        conversation_id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        creator_resident_id TEXT NOT NULL,
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        source_conversation_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        source_work_item_id TEXT,
        source_work_item_type TEXT,
        trigger_type TEXT NOT NULL CHECK(trigger_type = 'autonomy_opportunity'),
        invitation_ids_json TEXT NOT NULL CHECK(json_valid(invitation_ids_json)),
        payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (creator_resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (originating_turn_id) REFERENCES conversation_turns(id) ON DELETE CASCADE,
        FOREIGN KEY (source_conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (source_message_id) REFERENCES conversation_messages(id) ON DELETE CASCADE,
        UNIQUE(originating_turn_id, originating_call_id)
      );
      CREATE INDEX idx_room_conversation_origins_creator
        ON house_room_conversation_origins(creator_resident_id, created_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_room_conversation_origins_creator;
      DROP TABLE IF EXISTS house_room_conversation_origins;
      ALTER TABLE house_conversation_participants DROP COLUMN invited_by_resident_id;
    `,
  },

  {
    version: '1.59.0',
    transactional: true,
    up: `
      -- The Steward's review position belongs to the continuing role, not
      -- its current holder. The cursor references the canonical House event
      -- journal; no parallel incident/event ledger is introduced.
      CREATE TABLE house_role_review_checkpoints (
        role_id TEXT PRIMARY KEY NOT NULL,
        reviewed_through_cursor INTEGER NOT NULL DEFAULT 0 CHECK(reviewed_through_cursor >= 0),
        reviewed_through_event_id TEXT,
        revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
        updated_by_resident_id TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(
          (reviewed_through_cursor = 0 AND reviewed_through_event_id IS NULL) OR
          (reviewed_through_cursor > 0 AND reviewed_through_event_id IS NOT NULL)
        ),
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE CASCADE,
        FOREIGN KEY (updated_by_resident_id) REFERENCES residents(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_role_review_checkpoint_updated
        ON house_role_review_checkpoints(updated_at DESC, role_id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_role_review_checkpoint_updated;
      DROP TABLE IF EXISTS house_role_review_checkpoints;
    `,
  },
  {
    version: '1.60.0',
    transactional: true,
    up: `
      -- Institutional Steward decisions are role-owned audit records. They
      -- reference the canonical issue journal and the reviewed-through state;
      -- they do not duplicate incident state or grant operational authority.
      CREATE TABLE house_role_steward_decisions (
        id TEXT PRIMARY KEY NOT NULL,
        role_id TEXT NOT NULL,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        issue_revision INTEGER NOT NULL CHECK(issue_revision >= 1),
        source_event_ids_json TEXT NOT NULL
          CHECK(json_valid(source_event_ids_json) AND
            json_type(source_event_ids_json) = 'array' AND
            json_array_length(source_event_ids_json) BETWEEN 1 AND 8),
        decision TEXT NOT NULL CHECK(decision IN (
          'continue_investigation',
          'maintain_safe_hold',
          'request_doctor_review',
          'no_action'
        )),
        rationale TEXT NOT NULL CHECK(length(trim(rationale)) BETWEEN 1 AND 2000),
        authority_basis TEXT NOT NULL CHECK(length(trim(authority_basis)) BETWEEN 1 AND 1000),
        planned_action TEXT NOT NULL CHECK(length(trim(planned_action)) BETWEEN 1 AND 1200),
        review_checkpoint_cursor INTEGER NOT NULL CHECK(review_checkpoint_cursor >= 1),
        review_checkpoint_revision INTEGER NOT NULL CHECK(review_checkpoint_revision >= 1),
        verification_status TEXT NOT NULL DEFAULT 'not_started'
          CHECK(verification_status IN ('not_started','pending','verified','failed','inconclusive')),
        verification_summary TEXT,
        verification_event_ids_json TEXT NOT NULL DEFAULT '[]'
          CHECK(json_valid(verification_event_ids_json) AND
            json_type(verification_event_ids_json) = 'array' AND
            json_array_length(verification_event_ids_json) <= 8),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_by_resident_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE SET NULL,
        UNIQUE(role_id, originating_turn_id, originating_call_id)
      );
      CREATE INDEX idx_role_steward_decisions_recent
        ON house_role_steward_decisions(role_id, created_at DESC, id DESC);
      CREATE INDEX idx_role_steward_decisions_issue
        ON house_role_steward_decisions(role_id, issue_id, issue_revision DESC, created_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_role_steward_decisions_issue;
      DROP INDEX IF EXISTS idx_role_steward_decisions_recent;
      DROP TABLE IF EXISTS house_role_steward_decisions;
    `,
  },
  {
    version: '1.61.0',
    transactional: true,
    up: `
      -- Verification is an append-only projection of later canonical House issue
      -- transitions. It never records a resident-authored verification claim.
      CREATE TABLE house_role_steward_decision_verifications (
        id TEXT PRIMARY KEY NOT NULL,
        decision_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        status TEXT NOT NULL CHECK(status IN ('pending','verified','failed','inconclusive')),
        summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 1000),
        event_id TEXT NOT NULL,
        event_cursor INTEGER NOT NULL CHECK(event_cursor >= 1),
        issue_revision INTEGER NOT NULL CHECK(issue_revision >= 1),
        issue_status TEXT NOT NULL CHECK(length(trim(issue_status)) BETWEEN 1 AND 80),
        observed_status TEXT CHECK(observed_status IS NULL OR length(observed_status) <= 80),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (decision_id) REFERENCES house_role_steward_decisions(id) ON DELETE RESTRICT,
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        UNIQUE(decision_id, event_id)
      );
      CREATE INDEX idx_role_steward_verifications_recent
        ON house_role_steward_decision_verifications(decision_id, event_cursor DESC);
      CREATE INDEX idx_role_steward_verifications_role
        ON house_role_steward_decision_verifications(role_id, created_at DESC);
      CREATE TRIGGER house_role_steward_verifications_no_update
      BEFORE UPDATE ON house_role_steward_decision_verifications
      BEGIN
        SELECT RAISE(ABORT, 'Steward verification records are append-only');
      END;
      CREATE TRIGGER house_role_steward_verifications_no_delete
      BEFORE DELETE ON house_role_steward_decision_verifications
      BEGIN
        SELECT RAISE(ABORT, 'Steward verification records are append-only');
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_role_steward_verifications_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_verifications_no_update;
      DROP INDEX IF EXISTS idx_role_steward_verifications_role;
      DROP INDEX IF EXISTS idx_role_steward_verifications_recent;
      DROP TABLE IF EXISTS house_role_steward_decision_verifications;
    `,
  },
  {
    version: '1.62.0',
    transactional: true,
    up: `
      -- A Steward follow-through receipt can request only the one explicitly
      -- non-owner-approved House maintenance runbook. Execution outcomes are
      -- reconciled from the canonical maintenance.runbook.* event pair.
      CREATE TABLE house_role_steward_follow_through (
        id TEXT PRIMARY KEY NOT NULL,
        role_id TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        issue_revision INTEGER NOT NULL CHECK(issue_revision >= 1),
        runbook_id TEXT NOT NULL CHECK(runbook_id = 'prune_expired_disposable_space_scratch'),
        source TEXT NOT NULL UNIQUE CHECK(length(source) = 40),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_by_resident_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (decision_id) REFERENCES house_role_steward_decisions(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE SET NULL,
        UNIQUE(role_id, originating_turn_id, originating_call_id),
        UNIQUE(decision_id, runbook_id)
      );
      CREATE INDEX idx_role_steward_follow_through_recent
        ON house_role_steward_follow_through(role_id, created_at DESC, id DESC);
      CREATE TRIGGER house_role_steward_follow_through_no_update
      BEFORE UPDATE ON house_role_steward_follow_through
      BEGIN
        SELECT RAISE(ABORT, 'Steward follow-through receipts are immutable');
      END;
      CREATE TRIGGER house_role_steward_follow_through_no_delete
      BEFORE DELETE ON house_role_steward_follow_through
      BEGIN
        SELECT RAISE(ABORT, 'Steward follow-through receipts are immutable');
      END;
      -- This small durable projection preserves runbook start/terminal receipts
      -- beyond the bounded retention window of the general runtime event journal.
      CREATE TABLE house_role_steward_follow_through_events (
        id TEXT PRIMARY KEY NOT NULL,
        follow_through_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        event_cursor INTEGER NOT NULL CHECK(event_cursor >= 1),
        event_type TEXT NOT NULL CHECK(event_type IN (
          'maintenance.runbook.started',
          'maintenance.runbook.completed',
          'maintenance.runbook.failed'
        )),
        run_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(length(trim(status)) BETWEEN 1 AND 80),
        deleted_count INTEGER NOT NULL DEFAULT 0 CHECK(deleted_count >= 0),
        bytes_reclaimed INTEGER NOT NULL DEFAULT 0 CHECK(bytes_reclaimed >= 0),
        review_required_count INTEGER NOT NULL DEFAULT 0 CHECK(review_required_count >= 0),
        skipped_count INTEGER NOT NULL DEFAULT 0 CHECK(skipped_count >= 0),
        failed_count INTEGER NOT NULL DEFAULT 0 CHECK(failed_count >= 0),
        occurred_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (follow_through_id) REFERENCES house_role_steward_follow_through(id) ON DELETE RESTRICT,
        UNIQUE(follow_through_id, event_id)
      );
      CREATE INDEX idx_role_steward_follow_through_events_recent
        ON house_role_steward_follow_through_events(follow_through_id, event_cursor DESC);
      CREATE TRIGGER house_role_steward_follow_through_events_no_update
      BEFORE UPDATE ON house_role_steward_follow_through_events
      BEGIN
        SELECT RAISE(ABORT, 'Steward follow-through event receipts are immutable');
      END;
      CREATE TRIGGER house_role_steward_follow_through_events_no_delete
      BEFORE DELETE ON house_role_steward_follow_through_events
      BEGIN
        SELECT RAISE(ABORT, 'Steward follow-through event receipts are immutable');
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_role_steward_follow_through_events_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_follow_through_events_no_update;
      DROP INDEX IF EXISTS idx_role_steward_follow_through_events_recent;
      DROP TABLE IF EXISTS house_role_steward_follow_through_events;
      DROP TRIGGER IF EXISTS house_role_steward_follow_through_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_follow_through_no_update;
      DROP INDEX IF EXISTS idx_role_steward_follow_through_recent;
      DROP TABLE IF EXISTS house_role_steward_follow_through;
    `,
  },

  {
    version: '1.63.0',
    transactional: true,
    up: `
      -- Doctor consultations are role-to-role operational case packets. The
      -- packet is a bounded projection of canonical issue evidence and one
      -- previously recorded Steward decision; it is not a resident data export.
      CREATE UNIQUE INDEX idx_role_steward_decisions_id_role
        ON house_role_steward_decisions(id, role_id);
      CREATE TABLE house_role_steward_doctor_consultations (
        id TEXT PRIMARY KEY NOT NULL,
        steward_role_id TEXT NOT NULL,
        doctor_role_id TEXT NOT NULL,
        decision_id TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        issue_revision INTEGER NOT NULL CHECK(issue_revision >= 1),
        question TEXT NOT NULL CHECK(length(trim(question)) BETWEEN 1 AND 1200),
        source_event_ids_json TEXT NOT NULL
          CHECK(json_valid(source_event_ids_json) AND json_type(source_event_ids_json) = 'array'),
        case_packet_json TEXT NOT NULL
          CHECK(json_valid(case_packet_json) AND json_type(case_packet_json) = 'object'
            AND length(case_packet_json) <= 20000),
        case_packet_sha256 TEXT NOT NULL CHECK(length(case_packet_sha256) = 64),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_by_resident_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (steward_role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (doctor_role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (decision_id, steward_role_id)
          REFERENCES house_role_steward_decisions(id, role_id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE RESTRICT,
        UNIQUE(id, doctor_role_id),
        UNIQUE(steward_role_id, originating_turn_id, originating_call_id)
      );
      CREATE INDEX idx_role_steward_doctor_consultations_recent
        ON house_role_steward_doctor_consultations(steward_role_id, created_at DESC, id DESC);
      CREATE INDEX idx_role_doctor_consultations_recent
        ON house_role_steward_doctor_consultations(doctor_role_id, created_at DESC, id DESC);
      CREATE TRIGGER house_role_steward_doctor_consultations_no_update
      BEFORE UPDATE ON house_role_steward_doctor_consultations
      BEGIN
        SELECT RAISE(ABORT, 'Steward Doctor consultation packets are immutable');
      END;
      CREATE TRIGGER house_role_steward_doctor_consultations_no_delete
      BEFORE DELETE ON house_role_steward_doctor_consultations
      BEGIN
        SELECT RAISE(ABORT, 'Steward Doctor consultation packets are immutable');
      END;

      -- A Doctor may submit one immutable, independently authored response to
      -- each exact packet. Further advice requires a new Steward decision and
      -- consultation, preserving provenance instead of overwriting history.
      CREATE TABLE house_role_doctor_consultation_responses (
        id TEXT PRIMARY KEY NOT NULL,
        consultation_id TEXT NOT NULL UNIQUE,
        doctor_role_id TEXT NOT NULL,
        responded_by_resident_id TEXT,
        response_type TEXT NOT NULL CHECK(response_type IN (
          'recommendation', 'challenge', 'needs_more_evidence', 'declined'
        )),
        assessment TEXT NOT NULL CHECK(length(trim(assessment)) BETWEEN 1 AND 2000),
        recommendation TEXT CHECK(recommendation IS NULL OR length(recommendation) <= 2000),
        confidence TEXT NOT NULL CHECK(confidence IN ('low', 'medium', 'high', 'unknown')),
        evidence_event_ids_json TEXT NOT NULL
          CHECK(json_valid(evidence_event_ids_json) AND json_type(evidence_event_ids_json) = 'array'),
        risk_notes_json TEXT NOT NULL
          CHECK(json_valid(risk_notes_json) AND json_type(risk_notes_json) = 'array'),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (consultation_id, doctor_role_id)
          REFERENCES house_role_steward_doctor_consultations(id, doctor_role_id) ON DELETE RESTRICT,
        FOREIGN KEY (doctor_role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (responded_by_resident_id) REFERENCES residents(id) ON DELETE RESTRICT,
        UNIQUE(doctor_role_id, originating_turn_id, originating_call_id)
      );
      CREATE INDEX idx_role_doctor_consultation_responses_recent
        ON house_role_doctor_consultation_responses(doctor_role_id, created_at DESC, id DESC);
      CREATE TRIGGER house_role_doctor_consultation_responses_no_update
      BEFORE UPDATE ON house_role_doctor_consultation_responses
      BEGIN
        SELECT RAISE(ABORT, 'Doctor consultation responses are immutable');
      END;
      CREATE TRIGGER house_role_doctor_consultation_responses_no_delete
      BEFORE DELETE ON house_role_doctor_consultation_responses
      BEGIN
        SELECT RAISE(ABORT, 'Doctor consultation responses are immutable');
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_role_doctor_consultation_responses_no_delete;
      DROP TRIGGER IF EXISTS house_role_doctor_consultation_responses_no_update;
      DROP INDEX IF EXISTS idx_role_doctor_consultation_responses_recent;
      DROP TABLE IF EXISTS house_role_doctor_consultation_responses;
      DROP TRIGGER IF EXISTS house_role_steward_doctor_consultations_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_doctor_consultations_no_update;
      DROP INDEX IF EXISTS idx_role_doctor_consultations_recent;
      DROP INDEX IF EXISTS idx_role_steward_doctor_consultations_recent;
      DROP TABLE IF EXISTS house_role_steward_doctor_consultations;
      DROP INDEX IF EXISTS idx_role_steward_decisions_id_role;
    `,
  },
  {
    version: '1.64.0',
    transactional: true,
    up: `
      -- Owner summons are durable requests for human intent or intervention,
      -- not a notification mirror of every operational issue. One current
      -- request exists per issue episode; later issue revisions update that
      -- request without creating a notification storm.
      CREATE TABLE house_owner_summons (
        id TEXT PRIMARY KEY NOT NULL,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        episode_started_at TEXT NOT NULL,
        issue_revision INTEGER NOT NULL CHECK(issue_revision >= 1),
        source_event_id TEXT NOT NULL,
        source_event_cursor INTEGER NOT NULL CHECK(source_event_cursor >= 1),
        subsystem TEXT NOT NULL CHECK(length(trim(subsystem)) BETWEEN 1 AND 40),
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
        severity TEXT NOT NULL CHECK(severity IN ('critical','high','warning')),
        decision_needed TEXT NOT NULL CHECK(length(trim(decision_needed)) BETWEEN 1 AND 1000),
        owner_reason TEXT NOT NULL CHECK(length(trim(owner_reason)) BETWEEN 1 AND 1000),
        safe_state TEXT NOT NULL CHECK(length(trim(safe_state)) BETWEEN 1 AND 1000),
        status TEXT NOT NULL DEFAULT 'open'
          CHECK(status IN ('open','acknowledged','resolved','withdrawn')),
        acknowledged_by_user_id TEXT,
        acknowledged_at TEXT,
        resolved_by_user_id TEXT,
        resolved_at TEXT,
        resolution_note TEXT CHECK(resolution_note IS NULL OR length(resolution_note) <= 1000),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(issue_id, episode_started_at)
      );
      CREATE INDEX idx_house_owner_summons_status_recent
        ON house_owner_summons(status, severity, updated_at DESC, id DESC);
      CREATE INDEX idx_house_owner_summons_issue
        ON house_owner_summons(issue_id, episode_started_at DESC);

      -- Every change to an owner request is attributable and append-only.
      -- The payload contains only the bounded decision summary, not raw logs
      -- or resident-private records.
      CREATE TABLE house_owner_summon_events (
        id TEXT PRIMARY KEY NOT NULL,
        summon_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        source_event_id TEXT UNIQUE,
        event_type TEXT NOT NULL CHECK(event_type IN (
          'created','updated','acknowledged','resolved','withdrawn','reopened'
        )),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('house','owner')),
        actor_id TEXT,
        event_data_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(event_data_json)
          AND json_type(event_data_json) = 'object' AND length(event_data_json) <= 4000),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (summon_id) REFERENCES house_owner_summons(id) ON DELETE RESTRICT
      );
      CREATE INDEX idx_house_owner_summon_events_recent
        ON house_owner_summon_events(summon_id, created_at DESC, id DESC);
      CREATE TRIGGER house_owner_summon_events_no_update
      BEFORE UPDATE ON house_owner_summon_events
      BEGIN
        SELECT RAISE(ABORT, 'Owner summon events are append-only');
      END;
      CREATE TRIGGER house_owner_summon_events_no_delete
      BEFORE DELETE ON house_owner_summon_events
      BEGIN
        SELECT RAISE(ABORT, 'Owner summon events are append-only');
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_owner_summon_events_no_delete;
      DROP TRIGGER IF EXISTS house_owner_summon_events_no_update;
      DROP INDEX IF EXISTS idx_house_owner_summon_events_recent;
      DROP TABLE IF EXISTS house_owner_summon_events;
      DROP INDEX IF EXISTS idx_house_owner_summons_issue;
      DROP INDEX IF EXISTS idx_house_owner_summons_status_recent;
      DROP TABLE IF EXISTS house_owner_summons;
    `,
  },
  {
    version: '1.65.0',
    transactional: true,
    up: `
      -- The owner-supplied Library is a read-only view over one existing
      -- host folder. Catalog records describe sources; no source file is
      -- copied, moved, renamed, rewritten, or deleted by this schema.
      CREATE TABLE house_library_sources (
        id TEXT PRIMARY KEY NOT NULL CHECK(id = 'primary'),
        root_path TEXT NOT NULL UNIQUE CHECK(length(trim(root_path)) BETWEEN 1 AND 4096),
        configured_by_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE house_library_scans (
        id TEXT PRIMARY KEY NOT NULL,
        source_root TEXT NOT NULL CHECK(length(trim(source_root)) BETWEEN 1 AND 4096),
        status TEXT NOT NULL CHECK(status IN ('completed','failed')),
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        item_count INTEGER NOT NULL DEFAULT 0 CHECK(item_count >= 0),
        summary_json TEXT NOT NULL DEFAULT '{}' CHECK(
          json_valid(summary_json) AND json_type(summary_json) = 'object'
          AND length(summary_json) <= 8000
        ),
        error TEXT CHECK(error IS NULL OR length(error) <= 1000),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX idx_house_library_scans_root_recent
        ON house_library_scans(source_root, created_at DESC, id DESC);

      CREATE TABLE house_library_items (
        id TEXT PRIMARY KEY NOT NULL,
        source_root TEXT NOT NULL CHECK(length(trim(source_root)) BETWEEN 1 AND 4096),
        source_relative_path TEXT NOT NULL CHECK(
          length(trim(source_relative_path)) BETWEEN 1 AND 1024
        ),
        source_fingerprint TEXT NOT NULL CHECK(length(source_fingerprint) = 64),
        format TEXT NOT NULL CHECK(format IN ('epub','txt','mobi')),
        size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
        source_modified_at TEXT NOT NULL,
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 500),
        creator TEXT CHECK(creator IS NULL OR length(creator) <= 500),
        language TEXT CHECK(language IS NULL OR length(language) <= 64),
        series TEXT CHECK(series IS NULL OR length(series) <= 500),
        description TEXT CHECK(description IS NULL OR length(description) <= 12000),
        identifiers_json TEXT NOT NULL DEFAULT '[]' CHECK(
          json_valid(identifiers_json) AND json_type(identifiers_json) = 'array'
        ),
        metadata_origin TEXT NOT NULL DEFAULT 'filename'
          CHECK(metadata_origin IN ('filename','embedded','owner')),
        metadata_provenance_json TEXT NOT NULL DEFAULT '{}' CHECK(
          json_valid(metadata_provenance_json) AND json_type(metadata_provenance_json) = 'object'
        ),
        availability TEXT NOT NULL DEFAULT 'present'
          CHECK(availability IN ('present','missing')),
        conversion_status TEXT NOT NULL DEFAULT 'not_required'
          CHECK(conversion_status IN ('not_required','pending','ready','failed')),
        cover_cache_key TEXT,
        last_seen_scan_id TEXT,
        first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (last_seen_scan_id) REFERENCES house_library_scans(id) ON DELETE RESTRICT,
        UNIQUE(source_root, source_relative_path)
      );
      CREATE INDEX idx_house_library_items_root_availability
        ON house_library_items(source_root, availability, title COLLATE NOCASE);
      CREATE INDEX idx_house_library_items_fingerprint
        ON house_library_items(source_root, source_fingerprint);
      CREATE INDEX idx_house_library_items_shelf_path
        ON house_library_items(source_root, source_relative_path);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_library_items_shelf_path;
      DROP INDEX IF EXISTS idx_house_library_items_fingerprint;
      DROP INDEX IF EXISTS idx_house_library_items_root_availability;
      DROP TABLE IF EXISTS house_library_items;
      DROP INDEX IF EXISTS idx_house_library_scans_root_recent;
      DROP TABLE IF EXISTS house_library_scans;
      DROP TABLE IF EXISTS house_library_sources;
    `,
  },
  {
    version: '1.66.0',
    transactional: true,
    up: `
      -- House-owned metadata curation is separate from the source directory.
      -- Librarian operations may update this catalog only; source files remain
      -- read-only and all metadata changes keep an immutable audit receipt.
      ALTER TABLE house_library_items ADD COLUMN curated_shelf TEXT
        CHECK(curated_shelf IS NULL OR length(trim(curated_shelf)) BETWEEN 1 AND 250);

      CREATE TABLE house_library_metadata_events (
        id TEXT PRIMARY KEY NOT NULL,
        item_id TEXT NOT NULL,
        source_root TEXT NOT NULL CHECK(length(trim(source_root)) BETWEEN 1 AND 4096),
        event_type TEXT NOT NULL CHECK(event_type IN ('metadata_updated','shelf_curated')),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('owner','resident')),
        actor_id TEXT NOT NULL CHECK(length(trim(actor_id)) BETWEEN 1 AND 200),
        event_data_json TEXT NOT NULL CHECK(
          json_valid(event_data_json) AND json_type(event_data_json) = 'object'
          AND length(event_data_json) <= 16000
        ),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_id) REFERENCES house_library_items(id) ON DELETE RESTRICT
      );
      CREATE INDEX idx_house_library_metadata_events_item_recent
        ON house_library_metadata_events(item_id, created_at DESC, id DESC);
      CREATE TRIGGER house_library_metadata_events_no_update
        BEFORE UPDATE ON house_library_metadata_events
        BEGIN SELECT RAISE(ABORT, 'House Library metadata history is immutable'); END;
      CREATE TRIGGER house_library_metadata_events_no_delete
        BEFORE DELETE ON house_library_metadata_events
        BEGIN SELECT RAISE(ABORT, 'House Library metadata history is immutable'); END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_library_metadata_events_no_delete;
      DROP TRIGGER IF EXISTS house_library_metadata_events_no_update;
      DROP INDEX IF EXISTS idx_house_library_metadata_events_item_recent;
      DROP TABLE IF EXISTS house_library_metadata_events;
      -- SQLite cannot remove an added column on all supported SQLite builds;
      -- retaining curated_shelf after rollback is safe and backward compatible.
    `,
  },

  {
    version: '1.67.0',
    transactional: true,
    up: `
      -- Reading state is private to its resident. The Librarian has no API
      -- to inspect these tables; deleting a resident cascades their records.
      CREATE TABLE house_library_reading_progress (
        resident_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 1000000000),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(resident_id, item_id),
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (item_id) REFERENCES house_library_items(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_library_reading_progress_resident_recent
        ON house_library_reading_progress(resident_id, updated_at DESC, item_id);

      CREATE TABLE house_library_bookmarks (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 1000000000),
        label TEXT NOT NULL DEFAULT '' CHECK(length(label) <= 250),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resident_id) REFERENCES residents(id) ON DELETE CASCADE,
        FOREIGN KEY (item_id) REFERENCES house_library_items(id) ON DELETE CASCADE,
        UNIQUE(resident_id, item_id, position, label)
      );
      CREATE INDEX idx_house_library_bookmarks_resident_item
        ON house_library_bookmarks(resident_id, item_id, created_at, id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_library_bookmarks_resident_item;
      DROP TABLE IF EXISTS house_library_bookmarks;
      DROP INDEX IF EXISTS idx_house_library_reading_progress_resident_recent;
      DROP TABLE IF EXISTS house_library_reading_progress;
    `,
  },
  {
    version: '1.68.0',
    transactional: true,
    up: `
      -- Room administrator changes are first-class, immutable membership
      -- events. Rebuild the journal to extend its event-type constraint while
      -- preserving every existing invitation and membership receipt.
      ALTER TABLE house_room_membership_events
        RENAME TO house_room_membership_events_legacy;

      CREATE TABLE house_room_membership_events (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        invitation_id TEXT,
        event_type TEXT NOT NULL CHECK(event_type IN (
          'invitation_created','invitation_accepted','invitation_declined',
          'invitation_withdrawn','invitation_expired','invitation_cancelled',
          'member_left','member_removed','member_role_changed'
        )),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident','owner','system')),
        actor_id TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK(subject_kind IN ('user','resident')),
        subject_id TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (invitation_id) REFERENCES house_room_invitations(id) ON DELETE SET NULL
      );

      INSERT INTO house_room_membership_events
        (id, room_id, invitation_id, event_type, actor_kind, actor_id,
         subject_kind, subject_id, details, created_at)
      SELECT id, room_id, invitation_id, event_type, actor_kind, actor_id,
        subject_kind, subject_id, details, created_at
      FROM house_room_membership_events_legacy;

      DROP TABLE house_room_membership_events_legacy;

      CREATE INDEX idx_house_room_membership_events_room
        ON house_room_membership_events(room_id, created_at, id);
      CREATE INDEX idx_house_room_membership_events_subject
        ON house_room_membership_events(subject_kind, subject_id, created_at);
    `,
    down: `
      -- Keep the expanded event set on downgrade: removing role-change
      -- receipts would erase authorization history.
    `,
  },
  {
    version: '1.69.0',
    transactional: true,
    up: `
      -- Space metadata changes are recorded alongside invitation and membership
      -- events. Rebuild the journal constraint without discarding prior receipts.
      ALTER TABLE house_room_membership_events
        RENAME TO house_room_membership_events_legacy;

      CREATE TABLE house_room_membership_events (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT NOT NULL,
        invitation_id TEXT,
        event_type TEXT NOT NULL CHECK(event_type IN (
          'invitation_created','invitation_accepted','invitation_declined',
          'invitation_withdrawn','invitation_expired','invitation_cancelled',
          'member_left','member_removed','member_role_changed','room_details_updated'
        )),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('user','resident','owner','system')),
        actor_id TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK(subject_kind IN ('user','resident')),
        subject_id TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        FOREIGN KEY (invitation_id) REFERENCES house_room_invitations(id) ON DELETE SET NULL
      );

      INSERT INTO house_room_membership_events
        (id, room_id, invitation_id, event_type, actor_kind, actor_id,
         subject_kind, subject_id, details, created_at)
      SELECT id, room_id, invitation_id, event_type, actor_kind, actor_id,
        subject_kind, subject_id, details, created_at
      FROM house_room_membership_events_legacy;

      DROP TABLE house_room_membership_events_legacy;

      CREATE INDEX idx_house_room_membership_events_room
        ON house_room_membership_events(room_id, created_at, id);
      CREATE INDEX idx_house_room_membership_events_subject
        ON house_room_membership_events(subject_kind, subject_id, created_at);
    `,
    down: `
      -- Retain room-details events on downgrade rather than discard audit history.
    `,
  },

  {
    version: '1.70.0',
    transactional: true,
    up: `
      -- Resident-to-resident delegation is a separate durable task contract,
      -- not an implicit extension of room or Social conversation membership.
      CREATE TABLE house_resident_delegations (
        id TEXT PRIMARY KEY NOT NULL,
        requester_resident_id TEXT NOT NULL,
        recipient_resident_id TEXT NOT NULL,
        objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 4000),
        expected_deliverable TEXT NOT NULL CHECK(length(trim(expected_deliverable)) BETWEEN 1 AND 1500),
        request_context TEXT NOT NULL DEFAULT '' CHECK(length(request_context) <= 8000),
        status TEXT NOT NULL CHECK(status IN (
          'requested','accepted','needs_clarification','in_progress',
          'declined','returned','cancelled'
        )),
        outcome TEXT CHECK(outcome IS NULL OR outcome IN ('completed','failed')),
        progress_text TEXT CHECK(progress_text IS NULL OR length(progress_text) <= 2500),
        clarification_text TEXT CHECK(clarification_text IS NULL OR length(clarification_text) <= 4000),
        result_text TEXT CHECK(result_text IS NULL OR length(result_text) <= 8000),
        result_references_json TEXT NOT NULL DEFAULT '[]' CHECK(
          json_valid(result_references_json) AND json_type(result_references_json) = 'array'
          AND length(result_references_json) <= 8000
        ),
        originating_conversation_id TEXT NOT NULL,
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        accepted_at TEXT,
        returned_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(requester_resident_id <> recipient_resident_id),
        CHECK(
          (status = 'returned' AND outcome IS NOT NULL AND returned_at IS NOT NULL)
          OR (status <> 'returned' AND outcome IS NULL AND returned_at IS NULL)
        ),
        FOREIGN KEY (requester_resident_id) REFERENCES residents(id) ON DELETE RESTRICT,
        FOREIGN KEY (recipient_resident_id) REFERENCES residents(id) ON DELETE RESTRICT,
        FOREIGN KEY (originating_conversation_id) REFERENCES conversations(id) ON DELETE RESTRICT,
        UNIQUE(requester_resident_id, originating_turn_id, originating_call_id)
      );

      CREATE INDEX idx_house_resident_delegations_requester_recent
        ON house_resident_delegations(requester_resident_id, updated_at DESC, id DESC);
      CREATE INDEX idx_house_resident_delegations_recipient_recent
        ON house_resident_delegations(recipient_resident_id, updated_at DESC, id DESC);
      CREATE INDEX idx_house_resident_delegations_status_recent
        ON house_resident_delegations(status, updated_at DESC, id DESC);

      CREATE TABLE house_resident_delegation_events (
        id TEXT PRIMARY KEY NOT NULL,
        delegation_id TEXT NOT NULL,
        actor_resident_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK(event_type IN (
          'requested','accepted','declined','clarification_requested',
          'clarification_provided','progress_updated','result_returned','cancelled',
          'work_item_queued','checkpoint_saved'
        )),
        details_json TEXT NOT NULL CHECK(
          json_valid(details_json) AND json_type(details_json) = 'object'
          AND length(details_json) <= 18000
        ),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (delegation_id) REFERENCES house_resident_delegations(id) ON DELETE RESTRICT,
        FOREIGN KEY (actor_resident_id) REFERENCES residents(id) ON DELETE RESTRICT
      );
      CREATE INDEX idx_house_resident_delegation_events_recent
        ON house_resident_delegation_events(delegation_id, created_at, id);
      CREATE TRIGGER house_resident_delegation_events_no_update
        BEFORE UPDATE ON house_resident_delegation_events
        BEGIN SELECT RAISE(ABORT, 'Resident delegation history is immutable'); END;
      CREATE TRIGGER house_resident_delegation_events_no_delete
        BEFORE DELETE ON house_resident_delegation_events
        BEGIN SELECT RAISE(ABORT, 'Resident delegation history is immutable'); END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_resident_delegation_events_no_delete;
      DROP TRIGGER IF EXISTS house_resident_delegation_events_no_update;
      DROP INDEX IF EXISTS idx_house_resident_delegation_events_recent;
      DROP TABLE IF EXISTS house_resident_delegation_events;
      DROP INDEX IF EXISTS idx_house_resident_delegations_status_recent;
      DROP INDEX IF EXISTS idx_house_resident_delegations_recipient_recent;
      DROP INDEX IF EXISTS idx_house_resident_delegations_requester_recent;
      DROP TABLE IF EXISTS house_resident_delegations;
    `,
  },

  {
    version: '1.71.0',
    transactional: true,
    up: `
      -- Preserve the canonical issue taxonomy on each institutional decision so
      -- historical precedent remains classifiable after event-journal retention.
      ALTER TABLE house_role_steward_decisions ADD COLUMN issue_source TEXT;
      ALTER TABLE house_role_steward_decisions ADD COLUMN issue_subsystem TEXT;
      ALTER TABLE house_role_steward_decisions ADD COLUMN issue_title TEXT;

      UPDATE house_role_steward_decisions
      SET
        issue_source = (
          SELECT json_extract(e.payload, '$.data.issue.source')
          FROM house_runtime_events e
          WHERE e.event_id IN (
            SELECT value FROM json_each(house_role_steward_decisions.source_event_ids_json)
          )
          ORDER BY e.cursor DESC LIMIT 1
        ),
        issue_subsystem = (
          SELECT json_extract(e.payload, '$.data.issue.subsystem')
          FROM house_runtime_events e
          WHERE e.event_id IN (
            SELECT value FROM json_each(house_role_steward_decisions.source_event_ids_json)
          )
          ORDER BY e.cursor DESC LIMIT 1
        ),
        issue_title = (
          SELECT json_extract(e.payload, '$.data.issue.title')
          FROM house_runtime_events e
          WHERE e.event_id IN (
            SELECT value FROM json_each(house_role_steward_decisions.source_event_ids_json)
          )
          ORDER BY e.cursor DESC LIMIT 1
        );

      CREATE INDEX idx_role_steward_decisions_precedent
        ON house_role_steward_decisions(role_id, issue_source, issue_subsystem, issue_id, created_at DESC);

      -- A retrospective is a role-owned learning record attached to one exact
      -- canonical verification. It cannot be authored before that verification
      -- has been included in the Steward's reviewed-through checkpoint.
      CREATE TABLE house_role_steward_retrospectives (
        id TEXT PRIMARY KEY NOT NULL,
        role_id TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        verification_id TEXT NOT NULL UNIQUE,
        issue_id TEXT NOT NULL CHECK(length(trim(issue_id)) BETWEEN 1 AND 240),
        outcome TEXT NOT NULL CHECK(outcome IN ('verified','failed','inconclusive')),
        summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 1600),
        lesson TEXT NOT NULL CHECK(length(trim(lesson)) BETWEEN 1 AND 2400),
        follow_up TEXT NOT NULL CHECK(length(trim(follow_up)) BETWEEN 1 AND 1200),
        supporting_event_ids_json TEXT NOT NULL CHECK(
          json_valid(supporting_event_ids_json) AND
          json_type(supporting_event_ids_json) = 'array' AND
          json_array_length(supporting_event_ids_json) BETWEEN 1 AND 10
        ),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_by_resident_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (decision_id) REFERENCES house_role_steward_decisions(id) ON DELETE RESTRICT,
        FOREIGN KEY (verification_id) REFERENCES house_role_steward_decision_verifications(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE SET NULL,
        UNIQUE(role_id, originating_turn_id, originating_call_id)
      );
      CREATE INDEX idx_role_steward_retrospectives_recent
        ON house_role_steward_retrospectives(role_id, created_at DESC, id DESC);
      CREATE INDEX idx_role_steward_retrospectives_issue
        ON house_role_steward_retrospectives(role_id, issue_id, created_at DESC);
      CREATE TRIGGER house_role_steward_retrospectives_no_update
      BEFORE UPDATE ON house_role_steward_retrospectives
      BEGIN
        SELECT RAISE(ABORT, 'Steward retrospectives are immutable');
      END;
      CREATE TRIGGER house_role_steward_retrospectives_no_delete
      BEFORE DELETE ON house_role_steward_retrospectives
      BEGIN
        SELECT RAISE(ABORT, 'Steward retrospectives are immutable');
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_role_steward_retrospectives_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_retrospectives_no_update;
      DROP INDEX IF EXISTS idx_role_steward_retrospectives_issue;
      DROP INDEX IF EXISTS idx_role_steward_retrospectives_recent;
      DROP TABLE IF EXISTS house_role_steward_retrospectives;
      DROP INDEX IF EXISTS idx_role_steward_decisions_precedent;
      ALTER TABLE house_role_steward_decisions DROP COLUMN issue_title;
      ALTER TABLE house_role_steward_decisions DROP COLUMN issue_subsystem;
      ALTER TABLE house_role_steward_decisions DROP COLUMN issue_source;
    `,
  },

  {
    version: '1.72.0',
    transactional: true,
    up: `
      -- Steward improvement proposals are requests for owner consideration,
      -- never executable instructions or delegated operational authority.
      CREATE TABLE house_role_steward_improvement_proposals (
        id TEXT PRIMARY KEY NOT NULL,
        role_id TEXT NOT NULL,
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 160),
        category TEXT NOT NULL CHECK(category IN (
          'reliability','observability','documentation','workflow','product','other'
        )),
        problem_statement TEXT NOT NULL CHECK(length(trim(problem_statement)) BETWEEN 1 AND 1600),
        proposed_change TEXT NOT NULL CHECK(length(trim(proposed_change)) BETWEEN 1 AND 2400),
        expected_benefit TEXT NOT NULL CHECK(length(trim(expected_benefit)) BETWEEN 1 AND 1200),
        risk_assessment TEXT NOT NULL CHECK(length(trim(risk_assessment)) BETWEEN 1 AND 1600),
        validation_plan TEXT NOT NULL CHECK(length(trim(validation_plan)) BETWEEN 1 AND 1600),
        rollback_plan TEXT NOT NULL CHECK(length(trim(rollback_plan)) BETWEEN 1 AND 1200),
        retrospective_ids_json TEXT NOT NULL CHECK(
          json_valid(retrospective_ids_json) AND json_type(retrospective_ids_json) = 'array'
          AND json_array_length(retrospective_ids_json) BETWEEN 1 AND 5
        ),
        status TEXT NOT NULL DEFAULT 'pending_owner_review' CHECK(status IN (
          'pending_owner_review','accepted_for_planning','deferred','rejected'
        )),
        originating_turn_id TEXT NOT NULL,
        originating_call_id TEXT NOT NULL,
        created_by_resident_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        reviewed_by_owner_id TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        FOREIGN KEY (role_id) REFERENCES house_roles(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_resident_id) REFERENCES residents(id) ON DELETE RESTRICT,
        UNIQUE(role_id, originating_turn_id, originating_call_id),
        CHECK(
          (status = 'pending_owner_review' AND reviewed_by_owner_id IS NULL AND reviewed_at IS NULL)
          OR
          (status <> 'pending_owner_review' AND reviewed_by_owner_id IS NOT NULL AND reviewed_at IS NOT NULL)
        )
      );
      CREATE INDEX idx_role_steward_improvements_status
        ON house_role_steward_improvement_proposals(role_id, status, created_at DESC);
      CREATE INDEX idx_role_steward_improvements_recent
        ON house_role_steward_improvement_proposals(created_at DESC, id DESC);

      CREATE TABLE house_role_steward_improvement_events (
        id TEXT PRIMARY KEY NOT NULL,
        proposal_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL CHECK(actor_kind IN ('resident','owner')),
        actor_id TEXT NOT NULL CHECK(length(trim(actor_id)) BETWEEN 1 AND 200),
        event_type TEXT NOT NULL CHECK(event_type IN (
          'submitted','accepted_for_planning','deferred','rejected'
        )),
        details_json TEXT NOT NULL CHECK(
          json_valid(details_json) AND json_type(details_json) = 'object'
          AND length(details_json) <= 8000
        ),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (proposal_id) REFERENCES house_role_steward_improvement_proposals(id) ON DELETE RESTRICT
      );
      CREATE INDEX idx_role_steward_improvement_events_recent
        ON house_role_steward_improvement_events(proposal_id, created_at, id);
      CREATE TRIGGER house_role_steward_improvement_events_no_update
        BEFORE UPDATE ON house_role_steward_improvement_events
        BEGIN SELECT RAISE(ABORT, 'Steward improvement review history is immutable'); END;
      CREATE TRIGGER house_role_steward_improvement_events_no_delete
        BEFORE DELETE ON house_role_steward_improvement_events
        BEGIN SELECT RAISE(ABORT, 'Steward improvement review history is immutable'); END;
      CREATE TRIGGER house_role_steward_improvement_proposals_content_immutable
        BEFORE UPDATE OF
          role_id, title, category, problem_statement, proposed_change,
          expected_benefit, risk_assessment, validation_plan, rollback_plan,
          retrospective_ids_json, originating_turn_id, originating_call_id,
          created_by_resident_id, created_at
        ON house_role_steward_improvement_proposals
        BEGIN SELECT RAISE(ABORT, 'Steward improvement proposals are immutable'); END;
      CREATE TRIGGER house_role_steward_improvement_proposals_no_delete
        BEFORE DELETE ON house_role_steward_improvement_proposals
        BEGIN SELECT RAISE(ABORT, 'Steward improvement proposals are retained as institutional history'); END;
    `,
    down: `
      DROP TRIGGER IF EXISTS house_role_steward_improvement_proposals_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_improvement_proposals_content_immutable;
      DROP TRIGGER IF EXISTS house_role_steward_improvement_events_no_delete;
      DROP TRIGGER IF EXISTS house_role_steward_improvement_events_no_update;
      DROP INDEX IF EXISTS idx_role_steward_improvement_events_recent;
      DROP TABLE IF EXISTS house_role_steward_improvement_events;
      DROP INDEX IF EXISTS idx_role_steward_improvements_recent;
      DROP INDEX IF EXISTS idx_role_steward_improvements_status;
      DROP TABLE IF EXISTS house_role_steward_improvement_proposals;
    `,
  },
  {
    version: '1.73.0',
    transactional: true,
    up: `
      -- The House owner has a linked human participant identity for Social and
      -- room membership. It is a reserved, non-loginable row in the existing
      -- human actor namespace; it has no API key, user session, or resident grant.
      -- This migration is deliberately idempotent: older migration tests and
      -- recovery tooling may replay it after rewinding later schema markers.
      INSERT INTO house_users
        (id, login_name, display_name, status)
      VALUES
        ('house-owner', '!house-owner-participant', 'House Owner', 'active')
      ON CONFLICT(id) DO NOTHING;

      CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_api_key
        BEFORE INSERT ON house_user_api_keys
        WHEN NEW.user_id = 'house-owner'
        BEGIN SELECT RAISE(ABORT, 'The owner participant cannot have a user API key'); END;
      CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_api_key_update
        BEFORE UPDATE ON house_user_api_keys
        WHEN NEW.user_id = 'house-owner'
        BEGIN SELECT RAISE(ABORT, 'The owner participant cannot have a user API key'); END;
      CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_resident_grant
        BEFORE INSERT ON house_user_resident_access
        WHEN NEW.user_id = 'house-owner'
        BEGIN SELECT RAISE(ABORT, 'The owner participant cannot receive resident-home grants'); END;
      CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_resident_grant_update
        BEFORE UPDATE ON house_user_resident_access
        WHEN NEW.user_id = 'house-owner'
        BEGIN SELECT RAISE(ABORT, 'The owner participant cannot receive resident-home grants'); END;
      CREATE TRIGGER IF NOT EXISTS house_owner_participant_identity_guard
        BEFORE UPDATE OF id, login_name, status ON house_users
        WHEN OLD.id = 'house-owner' AND (
          NEW.id <> 'house-owner' OR
          NEW.login_name <> '!house-owner-participant' OR
          NEW.status <> 'active'
        )
        BEGIN SELECT RAISE(ABORT, 'The linked owner participant identity is protected'); END;
      CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_delete
        BEFORE DELETE ON house_users
        WHEN OLD.id = 'house-owner'
        BEGIN SELECT RAISE(ABORT, 'The linked owner participant identity is retained'); END;
    `,
    down: `
      -- The reserved participant row and its database guards are retained.
      -- A rollback must not leave durable room/Social history without its actor.
    `,
  },
  {
    version: '1.74.0',
    transactional: true,
    up: `
      -- Older human conversation invitations did not receive invitation IDs.
      -- Backfill them so every outstanding invitation has the same stable
      -- identity and reissue behavior as resident conversation invitations.
      UPDATE house_conversation_participants
      SET invitation_id = lower(hex(randomblob(16)))
      WHERE participant_kind = 'user' AND status = 'pending'
        AND invitation_id IS NULL
        AND EXISTS (
          SELECT 1 FROM conversations
          WHERE conversations.id = house_conversation_participants.conversation_id
            AND conversations.kind = 'chat'
        );
    `,
    down: `
      -- Stable invitation IDs are durable identity receipts and are retained
      -- when rolling back code that no longer reads them.
    `,
  },

  {
    version: '1.75.0',
    transactional: true,
    up: `
      -- The Steward's system catch-up scan is distinct from the resident's
      -- reviewed-through checkpoint. A scan cursor may advance only across
      -- journal ranges that contain no canonical House issue transitions.
      ALTER TABLE house_role_review_checkpoints
        ADD COLUMN scan_through_cursor INTEGER NOT NULL DEFAULT 0
        CHECK(scan_through_cursor >= 0);
      UPDATE house_role_review_checkpoints
      SET scan_through_cursor = reviewed_through_cursor;

      -- Keep Steward catch-up from walking unrelated turn, conversation, and
      -- lifecycle records on every scheduler sweep.
      CREATE INDEX idx_house_runtime_events_issue_cursor
        ON house_runtime_events(cursor)
        WHERE event_scope = 'runtime'
          AND event_type IN (
            'house.issue.opened', 'house.issue.updated', 'house.issue.resolved'
          );
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_runtime_events_issue_cursor;
      ALTER TABLE house_role_review_checkpoints DROP COLUMN scan_through_cursor;
    `,
  },
  {
    version: '1.76.0',
    transactional: true,
    up: `
      -- Human Reading Room state belongs to the authenticated House user,
      -- including the linked owner-participant identity. It is deliberately
      -- separate from resident-private reading state and cascades with the
      -- human account, not with whichever resident granted Library access.
      CREATE TABLE house_library_user_reading_progress (
        user_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 1000000000),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(user_id, item_id),
        FOREIGN KEY (user_id) REFERENCES house_users(id) ON DELETE CASCADE,
        FOREIGN KEY (item_id) REFERENCES house_library_items(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_house_library_user_reading_progress_recent
        ON house_library_user_reading_progress(user_id, updated_at DESC, item_id);

      CREATE TABLE house_library_user_bookmarks (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 1000000000),
        label TEXT NOT NULL DEFAULT '' CHECK(length(label) <= 250),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES house_users(id) ON DELETE CASCADE,
        FOREIGN KEY (item_id) REFERENCES house_library_items(id) ON DELETE CASCADE,
        UNIQUE(user_id, item_id, position, label)
      );
      CREATE INDEX idx_house_library_user_bookmarks_item_recent
        ON house_library_user_bookmarks(user_id, item_id, created_at, id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_house_library_user_bookmarks_item_recent;
      DROP TABLE IF EXISTS house_library_user_bookmarks;
      DROP INDEX IF EXISTS idx_house_library_user_reading_progress_recent;
      DROP TABLE IF EXISTS house_library_user_reading_progress;
    `,
  },
  {
    version: '1.77.0',
    transactional: true,
    up: `
      -- Resident Reader lifecycle is separate from human Reading Room state.
      -- EOF is objective; semantic completion is an explicit resident decision.
      ALTER TABLE house_library_reading_progress
        ADD COLUMN status TEXT NOT NULL DEFAULT 'in_progress'
        CHECK(status IN ('in_progress', 'reached_end', 'completed'));
      ALTER TABLE house_library_reading_progress
        ADD COLUMN source_fingerprint TEXT;
      ALTER TABLE house_library_reading_progress
        ADD COLUMN reached_end_at TEXT;
      ALTER TABLE house_library_reading_progress
        ADD COLUMN completed_at TEXT;
    `,
    down: `
      ALTER TABLE house_library_reading_progress DROP COLUMN completed_at;
      ALTER TABLE house_library_reading_progress DROP COLUMN reached_end_at;
      ALTER TABLE house_library_reading_progress DROP COLUMN source_fingerprint;
      ALTER TABLE house_library_reading_progress DROP COLUMN status;
    `,
  },
];

export const INITIAL_DATA = [
  {
    table: 'schema_version',
    data: {
      version: '1.58.0',
    },
  },



];
