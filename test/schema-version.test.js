import test from "node:test";
import assert from "node:assert/strict";
import sqlite from "node:sqlite";
import { SCHEMA_VERSION, DATABASE_MIGRATIONS, INITIAL_DATA } from "../src/storage/schema.js";

test("House schema version tracks the final migration and initial fallback marker", () => {
  assert.equal(DATABASE_MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
  assert.equal(INITIAL_DATA.find(item => item.table === "schema_version")?.data?.version, '1.58.0',
    'fresh databases start at the last pre-bootstrap version so the final migration runs');
});

test("schema 1.76 stores human-owned Library progress and bookmarks", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.76.0");
  assert.ok(migration, "human Library state migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_library_user_reading_progress/);
  assert.match(migration.up, /FOREIGN KEY \(user_id\) REFERENCES house_users\(id\) ON DELETE CASCADE/);
  assert.match(migration.up, /CREATE TABLE house_library_user_bookmarks/);
  assert.match(migration.up, /UNIQUE\(user_id, item_id, position, label\)/);
  assert.doesNotMatch(migration.up, /resident_id/);
});

test("schema 1.65 stores owner-supplied Library source, scan history, and catalog metadata", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.65.0");
  assert.ok(migration, "Library catalog migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_library_sources/);
  assert.match(migration.up, /CREATE TABLE house_library_scans/);
  assert.match(migration.up, /CREATE TABLE house_library_items/);
  assert.match(migration.up, /UNIQUE\(source_root, source_relative_path\)/);
  assert.match(migration.up, /format IN \('epub','txt','mobi'\)/);
  assert.doesNotMatch(migration.up, /pdf/i);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(migration.up);
    db.prepare("INSERT INTO house_library_sources (id, root_path, configured_by_id) VALUES ('primary', '/books', 'owner')").run();
    db.prepare("INSERT INTO house_library_scans (id, source_root, status, started_at, completed_at, item_count) VALUES ('scan-1', '/books', 'completed', 'start', 'end', 1)").run();
    db.prepare(`
      INSERT INTO house_library_items (
        id, source_root, source_relative_path, source_fingerprint, format,
        size_bytes, source_modified_at, title, last_seen_scan_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("book-1", "/books", "Shelf/Book.epub", "a".repeat(64), "epub", 12, "modified", "Book", "scan-1");
    assert.throws(
      () => db.prepare(`
        INSERT INTO house_library_items (
          id, source_root, source_relative_path, source_fingerprint, format,
          size_bytes, source_modified_at, title
        ) VALUES ('book-2', '/books', 'Shelf/Book.epub', ?, 'epub', 12, 'modified', 'Duplicate')
      `).run("b".repeat(64)),
      /UNIQUE constraint failed/i,
    );
    assert.throws(
      () => db.prepare(`
        INSERT INTO house_library_items (
          id, source_root, source_relative_path, source_fingerprint, format,
          size_bytes, source_modified_at, title
        ) VALUES ('pdf-1', '/books', 'Book.pdf', ?, 'pdf', 12, 'modified', 'PDF')
      `).run("c".repeat(64)),
      /CHECK constraint failed/i,
    );
    db.exec(migration.down);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'house_library_items'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});


test("schema 1.66 adds curated shelf assignments and immutable metadata audit events", () => {
  const catalogMigration = DATABASE_MIGRATIONS.find(item => item?.version === "1.65.0");
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.66.0");
  assert.ok(catalogMigration);
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /ALTER TABLE house_library_items ADD COLUMN curated_shelf/);
  assert.match(migration.up, /CREATE TABLE house_library_metadata_events/);
  assert.match(migration.up, /metadata_updated','shelf_curated/);
  assert.match(migration.up, /house_library_metadata_events_no_update/);
  assert.match(migration.up, /house_library_metadata_events_no_delete/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(catalogMigration.up);
    db.exec(migration.up);
    db.prepare("INSERT INTO house_library_scans (id, source_root, status, started_at, completed_at, item_count) VALUES ('scan-1', '/books', 'completed', 'start', 'end', 1)").run();
    db.prepare(`
      INSERT INTO house_library_items (
        id, source_root, source_relative_path, source_fingerprint, format,
        size_bytes, source_modified_at, title, last_seen_scan_id, curated_shelf
      ) VALUES ('book-1', '/books', 'Shelf/Book.epub', ?, 'epub', 12, 'modified', 'Book', 'scan-1', 'Favourites')
    `).run("a".repeat(64));
    db.prepare(`
      INSERT INTO house_library_metadata_events (
        id, item_id, source_root, event_type, actor_kind, actor_id, event_data_json
      ) VALUES ('event-1', 'book-1', '/books', 'shelf_curated', 'resident', 'librarian', '{"curated_shelf":"Favourites"}')
    `).run();
    assert.throws(
      () => db.prepare("UPDATE house_library_metadata_events SET actor_id = 'changed' WHERE id = 'event-1'").run(),
      /immutable/i,
    );
    assert.throws(
      () => db.prepare("DELETE FROM house_library_metadata_events WHERE id = 'event-1'").run(),
      /immutable/i,
    );
    assert.equal(db.prepare("SELECT curated_shelf FROM house_library_items WHERE id = 'book-1'").get().curated_shelf, 'Favourites');
  } finally {
    db.close();
  }
});

test("schema 1.67 stores resident-private reading positions and bookmarks", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.67.0");
  assert.ok(migration, "Reading Room state migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_library_reading_progress/);
  assert.match(migration.up, /CREATE TABLE house_library_bookmarks/);
  assert.match(migration.up, /FOREIGN KEY \(resident_id\) REFERENCES residents\(id\) ON DELETE CASCADE/);
  assert.match(migration.up, /UNIQUE\(resident_id, item_id, position, label\)/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("CREATE TABLE residents (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE house_library_items (id TEXT PRIMARY KEY)");
    db.exec(migration.up);
    db.prepare("INSERT INTO residents (id) VALUES ('reader-one'), ('reader-two')").run();
    db.prepare("INSERT INTO house_library_items (id) VALUES ('book-one')").run();
    db.prepare("INSERT INTO house_library_reading_progress (resident_id, item_id, position) VALUES (?, ?, ?)")
      .run("reader-one", "book-one", 42);
    db.prepare("INSERT INTO house_library_bookmarks (id, resident_id, item_id, position, label) VALUES (?, ?, ?, ?, ?)")
      .run("bookmark-one", "reader-one", "book-one", 42, "Private note");

    assert.equal(
      db.prepare("SELECT position FROM house_library_reading_progress WHERE resident_id = 'reader-one'").get().position,
      42,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM house_library_reading_progress WHERE resident_id = 'reader-two'").get().count,
      0,
    );
    assert.throws(
      () => db.prepare("INSERT INTO house_library_bookmarks (id, resident_id, item_id, position, label) VALUES (?, ?, ?, ?, ?)")
        .run("bookmark-duplicate", "reader-one", "book-one", 42, "Private note"),
      /UNIQUE constraint failed/i,
    );
    db.prepare("DELETE FROM residents WHERE id = 'reader-one'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM house_library_reading_progress").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM house_library_bookmarks").get().count, 0);
    db.exec(migration.down);
  } finally {
    db.close();
  }
});

test("schema 1.68 preserves room membership history and permits audited role changes", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.68.0");
  assert.ok(migration, "room membership role-event migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /member_role_changed/);
  assert.match(migration.up, /house_room_membership_events_legacy/);
  assert.match(migration.down, /Keep the expanded event set/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("CREATE TABLE rooms (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE house_room_invitations (id TEXT PRIMARY KEY)");
    db.exec(`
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
      INSERT INTO rooms (id) VALUES ('room-one');
      INSERT INTO house_room_membership_events (
        id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id, details
      ) VALUES (
        'event-before', 'room-one', 'member_removed', 'user', 'owner-one',
        'user', 'member-one', '{"reason":"test"}'
      );
    `);

    db.exec(migration.up);
    const preserved = db.prepare("SELECT * FROM house_room_membership_events WHERE id = 'event-before'").get();
    assert.equal(preserved.event_type, "member_removed");
    assert.equal(preserved.details, '{"reason":"test"}');

    db.prepare(`
      INSERT INTO house_room_membership_events (
        id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id, details
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run("event-role", "room-one", "member_role_changed", "user", "owner-one",
      "user", "member-one", '{"previous_role":"member","role":"admin"}');
    assert.equal(
      db.prepare("SELECT event_type FROM house_room_membership_events WHERE id = 'event-role'").get().event_type,
      "member_role_changed",
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_membership_events (
        id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id
      ) VALUES ('event-invalid', 'room-one', 'unrecognized_event', 'user', 'owner-one', 'user', 'member-one')
    `).run(), /CHECK constraint failed/i);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(row => row.name));
    assert.ok(indexes.has("idx_house_room_membership_events_room"));
    assert.ok(indexes.has("idx_house_room_membership_events_subject"));

    db.exec(migration.down);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM house_room_membership_events").get().count,
      2,
      "downgrade keeps role-change audit receipts",
    );
  } finally {
    db.close();
  }
});

test("migration registry contains no sparse entries", () => {
  assert.equal(
    Object.keys(DATABASE_MIGRATIONS).length,
    DATABASE_MIGRATIONS.length,
    "migration registry must not contain missing array indices",
  );
  assert.ok(
    Array.from(DATABASE_MIGRATIONS).every(migration => migration && typeof migration.version === "string"),
    "every migration entry must be a versioned migration object",
  );
});

test("schema 1.64 stores deduplicated owner summons and append-only lifecycle events", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.64.0");
  assert.ok(migration, "owner summons migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /CREATE TABLE house_owner_summons/);
  assert.match(migration.up, /UNIQUE\(issue_id, episode_started_at\)/);
  assert.match(migration.up, /source_event_cursor INTEGER NOT NULL/);
  assert.match(migration.up, /CREATE TABLE house_owner_summon_events/);
  assert.match(migration.up, /house_owner_summon_events_no_update/);
  assert.match(migration.up, /house_owner_summon_events_no_delete/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(migration.up);
    db.prepare(`
      INSERT INTO house_owner_summons (
        id, issue_id, episode_started_at, issue_revision, source_event_id,
        source_event_cursor, subsystem, title, severity, decision_needed,
        owner_reason, safe_state
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "summon-1", "health:storage", "2026-12-25T10:00:00.000Z", 1,
      "issue-event-1", 4, "storage", "Storage requires intervention",
      "high", "Add storage capacity", "Outside authority boundary",
      "Database and durable data remain protected",
    );
    db.prepare(`
      INSERT INTO house_owner_summon_events (
        id, summon_id, event_id, source_event_id, event_type, actor_kind, event_data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("event-row-1", "summon-1", "summon-event-1", "issue-event-1", "created", "house", "{}");
    assert.throws(
      () => db.prepare("UPDATE house_owner_summon_events SET event_type = 'updated' WHERE id = 'event-row-1'").run(),
      /append-only/i,
    );
    assert.throws(
      () => db.prepare("DELETE FROM house_owner_summon_events WHERE id = 'event-row-1'").run(),
      /append-only/i,
    );
    assert.throws(
      () => db.prepare(`
        INSERT INTO house_owner_summons (
          id, issue_id, episode_started_at, issue_revision, source_event_id,
          source_event_cursor, subsystem, title, severity, decision_needed,
          owner_reason, safe_state
        ) VALUES ('summon-2', 'health:storage', '2026-12-25T10:00:00.000Z', 1,
          'issue-event-2', 5, 'storage', 'Duplicate episode', 'high',
          'Do something', 'Reason', 'Safe state')
      `).run(),
      /UNIQUE constraint failed/i,
    );
    db.exec(migration.down);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'house_owner_summons'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});

test("human account timezone fields are additive and default to device-following mode", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.44.0");
  assert.ok(migration, "timezone preference migration exists");
  assert.equal(migration.transactional, true, "the column changes and migration version are committed atomically");
  assert.match(migration.up, /ALTER TABLE house_users ADD COLUMN time_zone TEXT/);
  assert.match(migration.up, /time_zone_mode TEXT NOT NULL DEFAULT 'auto'/);
  assert.match(migration.up, /CHECK\(time_zone_mode IN \('auto','manual'\)\)/);
});


test("resident import receipts are created by an atomic 1.45 migration", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.45.0");
  assert.ok(migration, "resident import receipt migration exists");
  assert.equal(migration.transactional, true, "receipt tables and schema version are committed atomically");
  assert.match(migration.up, /CREATE TABLE house_resident_import_receipts/);
  assert.match(migration.up, /CREATE TABLE house_resident_import_id_mappings/);
  assert.match(migration.up, /UNIQUE\(receipt_id, entity_table, source_id\)/);
  assert.match(migration.up, /FOREIGN KEY \(destination_resident_id\) REFERENCES residents\(id\) ON DELETE CASCADE/);
  assert.match(migration.down, /DROP TABLE IF EXISTS house_resident_import_id_mappings/);
  assert.match(migration.down, /DROP TABLE IF EXISTS house_resident_import_receipts/);
});


test("room-primary migration backfills one stable chat stream per room", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.54.0");
  assert.ok(migration, "room primary-conversation migration exists");
  assert.equal(migration.transactional, true);
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        room_id TEXT,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO conversations (id, room_id, kind, created_at) VALUES
        ('room-a-newer', 'room-a', 'chat', '2026-12-02 00:00:00'),
        ('room-a-first', 'room-a', 'chat', '2026-12-01 00:00:00'),
        ('room-a-autonomy', 'room-a', 'autonomy', '2026-11-30 00:00:00'),
        ('room-b-only', 'room-b', 'chat', '2026-12-01 00:00:00'),
        ('unscoped-chat', NULL, 'chat', '2026-12-01 00:00:00');
    `);
    db.exec(migration.up);
    const primaries = db.prepare(
      "SELECT id FROM conversations WHERE is_primary = 1 ORDER BY id"
    ).all().map(row => row.id);
    assert.deepEqual(primaries, ["room-a-first", "room-b-only"]);
    assert.throws(() => db.prepare(`
      INSERT INTO conversations (id, room_id, kind, created_at, is_primary)
      VALUES ('room-a-duplicate', 'room-a', 'chat', '2026-12-03 00:00:00', 1)
    `).run(), /UNIQUE constraint failed/i);
    db.exec(migration.down);
    assert.equal(
      db.prepare("PRAGMA table_info(conversations)").all().some(column => column.name === "is_primary"),
      false,
    );
  } finally {
    db.close();
  }
});


test("room conversation lifecycle migration adds titles, archive state, and attributed events", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.55.0");
  assert.ok(migration, "room conversation lifecycle migration exists");
  assert.equal(migration.transactional, true);
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        room_id TEXT,
        summary TEXT,
        kind TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO rooms (id) VALUES ('room-a');
      INSERT INTO conversations (id, resident_id, room_id, summary, kind, is_primary)
        VALUES ('conversation-a', 'resident-a', 'room-a', 'Context summary', 'chat', 1);
    `);
    db.exec(migration.up);
    const columns = new Set(db.prepare("PRAGMA table_info(conversations)").all().map(row => row.name));
    for (const column of ["title", "archived_at", "archived_by_kind", "archived_by_id"]) {
      assert.ok(columns.has(column), "missing conversation lifecycle column " + column);
    }
    db.prepare(`
      INSERT INTO house_room_conversation_events
        (id, room_id, conversation_id, event_type, actor_kind, actor_id, previous_title, title)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run("event-a", "room-a", "conversation-a", "renamed", "user", "user-a", null, "Main room chat");
    assert.deepEqual(
      { ...db.prepare("SELECT event_type, actor_kind, actor_id, title FROM house_room_conversation_events WHERE id = ?").get("event-a") },
      { event_type: "renamed", actor_kind: "user", actor_id: "user-a", title: "Main room chat" },
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_conversation_events
        (id, room_id, conversation_id, event_type, actor_kind, actor_id)
      VALUES ('invalid-event', 'room-a', 'conversation-a', 'deleted', 'user', 'user-a')
    `).run(), /CHECK constraint failed/i);
    db.exec(migration.down);
    const rolledBackColumns = new Set(db.prepare("PRAGMA table_info(conversations)").all().map(row => row.name));
    for (const column of ["title", "archived_at", "archived_by_kind", "archived_by_id"]) {
      assert.equal(rolledBackColumns.has(column), false, "rollback retained " + column);
    }
  } finally {
    db.close();
  }
});


test("resident room conversation invitation migration adds consent identity and audit events", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.56.0");
  assert.ok(migration, "resident room conversation invitation migration exists");
  assert.equal(migration.transactional, true);
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        resident_id TEXT NOT NULL,
        room_id TEXT,
        kind TEXT NOT NULL
      );
      CREATE TABLE house_conversation_participants (
        conversation_id TEXT NOT NULL,
        participant_kind TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        joined_at TEXT,
        invited_by_user_id TEXT,
        PRIMARY KEY (conversation_id, participant_kind, participant_id)
      );
      INSERT INTO rooms (id) VALUES ('room-a');
      INSERT INTO conversations (id, resident_id, room_id, kind)
        VALUES ('conversation-a', 'resident-host', 'room-a', 'chat');
      INSERT INTO house_conversation_participants
        (conversation_id, participant_kind, participant_id, role, status)
        VALUES ('conversation-a', 'resident', 'resident-invitee', 'member', 'pending');
    `);
    db.exec(migration.up);
    const columns = new Set(db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name));
    assert.ok(columns.has("invitation_id"));
    db.prepare(`
      UPDATE house_conversation_participants SET invitation_id = ?
      WHERE conversation_id = ? AND participant_kind = 'resident' AND participant_id = ?
    `).run("invitation-a", "conversation-a", "resident-invitee");
    assert.throws(() => db.prepare(`
      INSERT INTO house_conversation_participants
        (conversation_id, participant_kind, participant_id, role, status, invitation_id)
      VALUES ('conversation-a', 'resident', 'another-resident', 'member', 'pending', 'invitation-a')
    `).run(), /UNIQUE constraint failed/i);
    db.prepare(`
      INSERT INTO house_room_conversation_participant_events
        (id, room_id, conversation_id, invitation_id, event_type,
          actor_kind, actor_id, subject_kind, subject_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "invitation-event-a", "room-a", "conversation-a", "invitation-a",
      "invitation_created", "user", "user-a", "resident", "resident-invitee",
    );
    assert.deepEqual(
      { ...db.prepare("SELECT event_type, actor_kind, actor_id, subject_id FROM house_room_conversation_participant_events WHERE id = ?").get("invitation-event-a") },
      { event_type: "invitation_created", actor_kind: "user", actor_id: "user-a", subject_id: "resident-invitee" },
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_conversation_participant_events
        (id, room_id, conversation_id, invitation_id, event_type, actor_kind, actor_id, subject_kind, subject_id)
      VALUES ('invalid-event', 'room-a', 'conversation-a', 'invitation-a', 'invitation_cancelled', 'user', 'user-a', 'resident', 'resident-invitee')
    `).run(), /CHECK constraint failed/i);
    db.exec(migration.down);
    const rolledBackColumns = new Set(db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name));
    assert.equal(rolledBackColumns.has("invitation_id"), false);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'house_room_conversation_participant_events'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});


test("schema 1.57 stores resident conversation follow decisions and coalesced attention", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.57.0");
  assert.ok(migration, "resident conversation follow migration exists");
  assert.equal(migration.transactional, true);
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE residents (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversation_messages (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE house_conversation_participants (
        conversation_id TEXT NOT NULL,
        participant_kind TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        joined_at TEXT,
        PRIMARY KEY(conversation_id, participant_kind, participant_id)
      );
      INSERT INTO residents (id) VALUES ('resident-a');
      INSERT INTO conversations (id) VALUES ('conversation-a');
      INSERT INTO conversation_messages (id) VALUES ('message-a');
    `);
    db.exec(migration.up);
    const participantColumns = new Set(
      db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name),
    );
    assert.ok(participantColumns.has("joined_after_sequence"));
    db.prepare(`
      INSERT INTO house_room_conversation_follows
        (id, resident_id, conversation_id, after_sequence)
      VALUES (?, ?, ?, ?)
    `).run("follow-a", "resident-a", "conversation-a", 0);
    db.prepare(`
      INSERT INTO house_room_conversation_attention
        (follow_id, latest_message_id, latest_message_sequence, generation, queued_generation, message_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run("follow-a", "message-a", 1, 2, 1, 1);
    assert.equal(
      db.prepare("SELECT generation - queued_generation AS pending FROM house_room_conversation_attention WHERE follow_id = ?")
        .get("follow-a").pending,
      1,
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_conversation_follows (id, resident_id, conversation_id)
      VALUES ('follow-duplicate', 'resident-a', 'conversation-a')
    `).run(), /UNIQUE constraint failed/i);
    db.exec(migration.down);
    const rolledBackColumns = new Set(
      db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name),
    );
    assert.equal(rolledBackColumns.has("joined_after_sequence"), false);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='house_room_conversation_follows'").get(),
      undefined,
    );
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='house_room_conversation_attention'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});


test("schema 1.69 adds room details changes to the durable room journal without losing receipts", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.69.0");
  assert.ok(migration);
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /room_details_updated/);
  assert.match(migration.up, /ALTER TABLE house_room_membership_events/);
  assert.match(migration.up, /FROM house_room_membership_events_legacy/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE house_room_invitations (id TEXT PRIMARY KEY NOT NULL);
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
      CREATE INDEX idx_house_room_membership_events_room
        ON house_room_membership_events(room_id, created_at, id);
      CREATE INDEX idx_house_room_membership_events_subject
        ON house_room_membership_events(subject_kind, subject_id, created_at);
      INSERT INTO rooms (id) VALUES ('room-a');
      INSERT INTO house_room_membership_events
        (id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id, details)
      VALUES ('existing-event', 'room-a', 'member_role_changed', 'user', 'owner-a', 'user', 'member-a',
        '{"previous_role":"member","role":"admin"}');
    `);

    db.exec(migration.up);
    const preserved = db.prepare(
      "SELECT event_type, details FROM house_room_membership_events WHERE id = 'existing-event'",
    ).get();
    assert.equal(preserved.event_type, "member_role_changed");
    assert.deepEqual(JSON.parse(preserved.details), { previous_role: "member", role: "admin" });

    db.prepare(`
      INSERT INTO house_room_membership_events
        (id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "details-event", "room-a", "room_details_updated", "user", "owner-a", "user", "owner-a",
      JSON.stringify({ previous_name: "Old", name: "New" }),
    );
    assert.equal(
      db.prepare("SELECT event_type FROM house_room_membership_events WHERE id = 'details-event'").get().event_type,
      "room_details_updated",
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_membership_events
        (id, room_id, event_type, actor_kind, actor_id, subject_kind, subject_id)
      VALUES ('invalid-event', 'room-a', 'unrecognized', 'user', 'owner-a', 'user', 'owner-a')
    `).run(), /CHECK constraint failed/i);
  } finally {
    db.close();
  }
});

test("schema 1.58 records resident-originated discussion creation and invitation actors", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.58.0");
  assert.ok(migration, "resident-initiated discussion migration exists");
  assert.equal(migration.transactional, true);
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE residents (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE rooms (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversation_turns (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE conversation_messages (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE house_conversation_participants (
        conversation_id TEXT NOT NULL,
        participant_kind TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        joined_at TEXT,
        PRIMARY KEY(conversation_id, participant_kind, participant_id)
      );
      INSERT INTO residents (id) VALUES ('resident-a');
      INSERT INTO rooms (id) VALUES ('room-a');
      INSERT INTO conversations (id) VALUES ('discussion-a'), ('autonomy-a');
      INSERT INTO conversation_turns (id) VALUES ('turn-a');
      INSERT INTO conversation_messages (id) VALUES ('message-a');
    `);
    db.exec(migration.up);
    const participantColumns = new Set(
      db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name),
    );
    assert.ok(participantColumns.has("invited_by_resident_id"));
    db.prepare(`
      INSERT INTO house_room_conversation_origins
        (conversation_id, room_id, creator_resident_id, originating_turn_id,
          originating_call_id, source_conversation_id, source_message_id,
          trigger_type, invitation_ids_json, payload_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "discussion-a", "room-a", "resident-a", "turn-a", "call-a",
      "autonomy-a", "message-a", "autonomy_opportunity", "[]", "a".repeat(64),
    );
    assert.equal(
      db.prepare("SELECT trigger_type FROM house_room_conversation_origins WHERE conversation_id = ?")
        .get("discussion-a").trigger_type,
      "autonomy_opportunity",
    );
    assert.throws(() => db.prepare(`
      INSERT INTO house_room_conversation_origins
        (conversation_id, room_id, creator_resident_id, originating_turn_id,
          originating_call_id, source_conversation_id, source_message_id,
          trigger_type, invitation_ids_json, payload_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "autonomy-a", "room-a", "resident-a", "turn-a", "call-a",
      "autonomy-a", "message-a", "autonomy_opportunity", "[]", "b".repeat(64),
    ), /UNIQUE constraint failed/i);
    db.exec(migration.down);
    const rolledBackColumns = new Set(
      db.prepare("PRAGMA table_info(house_conversation_participants)").all().map(row => row.name),
    );
    assert.equal(rolledBackColumns.has("invited_by_resident_id"), false);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='house_room_conversation_origins'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
});

test("schema 1.73 creates one protected non-loginable owner participant identity", () => {
  const migration = DATABASE_MIGRATIONS.find(item => item?.version === "1.73.0");
  assert.ok(migration, "linked owner participant identity migration exists");
  assert.equal(migration.transactional, true);
  assert.match(migration.up, /INSERT INTO house_users[\s\S]*ON CONFLICT\(id\) DO NOTHING/);
  assert.match(migration.up, /'house-owner'/);
  assert.match(migration.up, /CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_api_key/);
  assert.match(migration.up, /CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_api_key_update/);
  assert.match(migration.up, /CREATE TRIGGER IF NOT EXISTS house_owner_participant_no_resident_grant/);
  assert.match(migration.down, /reserved participant row and its database guards are retained/);

  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE house_users (
        id TEXT PRIMARY KEY NOT NULL,
        login_name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        time_zone TEXT,
        time_zone_mode TEXT NOT NULL DEFAULT 'auto',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE house_user_api_keys (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        label TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL
      );
      CREATE TABLE house_user_resident_access (
        user_id TEXT NOT NULL,
        resident_id TEXT NOT NULL,
        granted_by TEXT NOT NULL DEFAULT 'owner',
        PRIMARY KEY (user_id, resident_id)
      );
      INSERT INTO house_users (id, login_name, display_name) VALUES ('human-1', 'ordinary-human', 'Ordinary Human');
    `);
    db.exec(migration.up);

    const linked = db.prepare("SELECT id, login_name, display_name, status FROM house_users WHERE id = 'house-owner'").get();
    assert.deepEqual({ ...linked }, {
      id: 'house-owner',
      login_name: '!house-owner-participant',
      display_name: 'House Owner',
      status: 'active',
    });
    assert.ok(db.prepare("SELECT id FROM house_users WHERE id = 'human-1'").get());
    assert.doesNotThrow(() => db.exec(migration.up), 'the owner participant migration can be safely replayed');
    db.prepare(`
      INSERT INTO house_user_api_keys (id, user_id, label, key_hash, key_prefix)
      VALUES ('ordinary-key', 'human-1', 'Ordinary', ?, 'house_user_test')
    `).run('a'.repeat(64));
    assert.throws(() => db.prepare(`
      INSERT INTO house_user_api_keys (id, user_id, label, key_hash, key_prefix)
      VALUES ('key-1', 'house-owner', 'Not allowed', ?, 'house_user_test')
    `).run('b'.repeat(64)), /owner participant cannot have a user API key/i);
    assert.throws(() => db.prepare(`
      UPDATE house_user_api_keys SET user_id = 'house-owner' WHERE id = 'ordinary-key'
    `).run(), /owner participant cannot have a user API key/i);
    assert.throws(() => db.prepare(`
      INSERT INTO house_user_resident_access (user_id, resident_id, granted_by)
      VALUES ('house-owner', 'resident-1', 'owner')
    `).run(), /owner participant cannot receive resident-home grants/i);
    assert.throws(() => db.prepare("UPDATE house_users SET status = 'disabled' WHERE id = 'house-owner'").run(),
      /linked owner participant identity is protected/i);
    assert.throws(() => db.prepare("DELETE FROM house_users WHERE id = 'house-owner'").run(),
      /linked owner participant identity is retained/i);

    db.exec(migration.down);
    assert.ok(db.prepare("SELECT id FROM house_users WHERE id = 'house-owner'").get(),
      "rollback keeps the principal because durable Social and room history may reference it");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name = 'house_owner_participant_no_api_key'").get().count, 1);
  } finally {
    db.close();
  }
});
