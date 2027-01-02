import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, mkdir, readdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import sqlite from 'node:sqlite';
import { DatabaseStorage } from '../src/storage/index.js';
import { verifyPairedBackup } from '../src/storage/paired-backups.js';
import { DATABASE_MIGRATIONS } from '../src/storage/schema.js';

async function createStorage(t) {
  const dir = await mkdtemp(join(tmpdir(), 'house-instance-lease-'));
  const storage = new DatabaseStorage(join(dir, 'house.db'));
  t.after(async () => {
    if (storage.db) await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return storage;
}

test('a live House process exclusively owns its database until close', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const lease = first.getInstanceLease();
  assert.equal(lease.hostname, hostname());
  assert.ok(lease.machine_id);
  assert.equal(lease.pid, process.pid);
  assert.ok(lease.owner_id);

  const second = new DatabaseStorage(first.databasePath);
  await assert.rejects(
    second.initialize(),
    /already owned by live process/
  );
  assert.equal(second.db, null);
  assert.equal(first.getInstanceLease().owner_id, lease.owner_id);

  await first.close();
  await second.initialize();
  assert.equal(second.getInstanceLease().pid, process.pid);
  await second.close();
});

test('House configures SQLite to use RAM while retaining full synchronous durability', async t => {
  const storage = await createStorage(t);
  await storage.initialize();
  const database = storage.getDatabase();
  const pragma = sql => database.prepare(sql).get();

  assert.equal(pragma('PRAGMA journal_mode').journal_mode, 'truncate');
  assert.equal(pragma('PRAGMA synchronous').synchronous, 2, 'FULL synchronous durability remains enabled');
  assert.equal(pragma('PRAGMA temp_store').temp_store, 2, 'temporary tables and indexes stay in memory');
  assert.equal(pragma('PRAGMA cache_size').cache_size, -256 * 1024, 'page cache has a 256 MiB upper bound');
  const mmapSize = pragma('PRAGMA mmap_size').mmap_size;
  assert.ok(mmapSize > 0 && mmapSize <= 1024 * 1024 * 1024, 'memory mapping is enabled up to the configured 1 GiB cap');
});

test('a dead process lease can be reclaimed without allowing the old owner to release the new lease', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const oldOwner = first.getInstanceLease().owner_id;

  // Model a process that no longer exists. The owner ID is deliberately kept
  // to verify that release is compare-and-delete, not a blind row deletion.
  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET pid = 2147483647, process_start_ticks = '1' WHERE id = 'primary'"
  ).run();

  const second = new DatabaseStorage(first.databasePath);
  await second.initialize();
  const newLease = second.getInstanceLease();
  assert.notEqual(newLease.owner_id, oldOwner);

  assert.equal(await first.releaseInstanceLease(), false);
  assert.equal(second.getInstanceLease().owner_id, newLease.owner_id);
  await second.close();
  await first.close();
});

test('a database recorded as owned by another machine fails closed', async (t) => {
  const first = await createStorage(t);
  await first.initialize();
  const originalMachineId = first.getInstanceLease().machine_id;
  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET machine_id = 'different-machine-identity' WHERE id = 'primary'"
  ).run();

  const second = new DatabaseStorage(first.databasePath);
  await assert.rejects(second.initialize(), /different machine/);
  assert.equal(second.db, null);

  first.getDatabase().prepare(
    "UPDATE house_instance_lease SET machine_id = :machine_id WHERE id = 'primary'"
  ).run({ ':machine_id': originalMachineId });
  await first.close();
});


test('storage does not reconcile unfinished turns until House runtime recovery is authorized', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'house-turn-recovery-'));
  const databasePath = join(dir, 'house.db');
  const first = new DatabaseStorage(databasePath);
  const second = new DatabaseStorage(databasePath);
  t.after(async () => {
    if (first.db) await first.close();
    if (second.db) await second.close();
    await rm(dir, { recursive: true, force: true });
  });

  await first.initialize();
  first.createResident({ id: 'lease-recovery-resident', name: 'Recovery Test', system_prompt: 'Test', state: {} });
  first.createConversation({ id: 'lease-recovery-conversation', resident_id: 'lease-recovery-resident' });
  const pending = first.createConversationTurn({
    resident_id: 'lease-recovery-resident',
    conversation_id: 'lease-recovery-conversation',
    idempotency_key: 'lease-recovery-pending',
    user_message: { id: 'lease-recovery-pending-message', content: 'Pending before shutdown' },
  });
  const running = first.createConversationTurn({
    resident_id: 'lease-recovery-resident',
    conversation_id: 'lease-recovery-conversation',
    idempotency_key: 'lease-recovery-running',
    user_message: { id: 'lease-recovery-running-message', content: 'Running before shutdown' },
  });
  first.startConversationTurn(running.turn.id);

  await assert.rejects(second.initialize(), /already owned by live process/);
  assert.equal(first.getConversationTurn(pending.turn.id).status, 'pending');
  assert.equal(first.getConversationTurn(running.turn.id).status, 'running');

  await first.close();
  await second.initialize();
  assert.equal(second.getConversationTurn(pending.turn.id).status, 'pending');
  assert.equal(second.getConversationTurn(running.turn.id).status, 'running');
  // Storage owns persistence and the DB lease, not runtime liveness. The
  // HouseServer invokes this only after its runtime adapter initializes.
  assert.equal(second.recoverInterruptedConversationTurns(), 2);
  assert.equal(second.getConversationTurn(pending.turn.id).status, 'interrupted');
  assert.equal(second.getConversationTurn(running.turn.id).status, 'interrupted');
});

test('House SQLite database is created with owner-only permissions on POSIX', async t => {
  if (process.platform === 'win32') {
    t.skip('Windows uses inherited filesystem ACLs rather than POSIX mode bits');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'house-db-permissions-'));
  const databasePath = join(directory, 'house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const file = await stat(databasePath);
  assert.equal(file.mode & 0o777, 0o600);
});

test('pending House migrations require a verified paired database and Spaces backup first', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-pre-migration-backup-'));
  const databasePath = join(dir, 'house.db');
  const first = new DatabaseStorage(databasePath);
  t.after(async () => {
    if (first.db) await first.close();
    await rm(dir, { recursive: true, force: true });
  });

  await first.initialize();
  assert.ok(first.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.72.0'"
  ).get());
  assert.ok(first.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.73.0'"
  ).get());

  // Model an installation one migration behind without changing earlier
  // schema/data. The next initialize must snapshot this exact pre-migration
  // state and all Spaces files before applying the linked owner and invitation-ID migrations.
  const residentReaderLifecycleMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.77.0');
  first.getDatabase().exec(residentReaderLifecycleMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.77.0'").run();
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.76.0');
  first.getDatabase().exec(humanLibraryStateMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.76.0'").run();
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.75.0');
  first.getDatabase().exec(stewardIssueScanMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.75.0'").run();
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.74.0'").run();
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.73.0');
  first.getDatabase().exec(ownerParticipantMigration.down);
  first.getDatabase().exec(
    "DELETE FROM schema_version WHERE version = '1.73.0'"
  );
  await first.close();

  const spacesPath = join(dir, 'spaces');
  await mkdir(join(spacesPath, 'ephemeral', 'resident-alpha'), { recursive: true });
  await writeFile(
    join(spacesPath, 'ephemeral', 'resident-alpha', 'before-migration.json'),
    '{"saved":"before schema change"}\n',
  );

  const second = new DatabaseStorage(databasePath);
  t.after(async () => {
    if (second.db) await second.close();
  });
  await second.initialize();
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.70.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.72.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.73.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.74.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.75.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.76.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_house_room_membership_events_subject'"
  ).get());
  await second.close();

  const backups = (await readdir(join(dir, 'backups'))).filter(name => name.startsWith('pre-migration-'));
  assert.equal(backups.length, 1);
  const backupPath = join(dir, 'backups', backups[0]);
  const verified = await verifyPairedBackup(backupPath);
  assert.equal(verified.valid, true);
  assert.ok(verified.schema_versions.includes('1.72.0'));
  assert.equal(verified.schema_versions.includes('1.73.0'), false);
  assert.equal(verified.schema_versions.includes('1.74.0'), false);
  assert.equal(verified.schema_versions.includes('1.75.0'), false);
  assert.equal(verified.schema_versions.includes('1.76.0'), false);
  assert.equal(
    await readFile(
      join(backupPath, 'spaces', 'ephemeral', 'resident-alpha', 'before-migration.json'),
      'utf8',
    ),
    '{"saved":"before schema change"}\n',
  );
});

test('a failed paired backup blocks a pending migration and releases the startup lease', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'house-pre-migration-backup-fail-'));
  const databasePath = join(dir, 'house.db');
  const first = new DatabaseStorage(databasePath);
  t.after(async () => {
    if (first.db) await first.close();
    await rm(dir, { recursive: true, force: true });
  });

  await first.initialize();
  const residentReaderLifecycleMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.77.0');
  first.getDatabase().exec(residentReaderLifecycleMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.77.0'").run();
  const humanLibraryStateMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.76.0');
  first.getDatabase().exec(humanLibraryStateMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.76.0'").run();
  const stewardIssueScanMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.75.0');
  first.getDatabase().exec(stewardIssueScanMigration.down);
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.75.0'").run();
  first.getDatabase().prepare("DELETE FROM schema_version WHERE version = '1.74.0'").run();
  const ownerParticipantMigration = DATABASE_MIGRATIONS.find(migration => migration.version === '1.73.0');
  first.getDatabase().exec(ownerParticipantMigration.down);
  first.getDatabase().exec(
    "DELETE FROM schema_version WHERE version = '1.73.0'"
  );
  await first.close();

  const spacesPath = join(dir, 'spaces');
  await mkdir(spacesPath, { recursive: true });
  const outsidePath = join(dir, 'outside.txt');
  await writeFile(outsidePath, 'not part of Spaces');
  await symlink(outsidePath, join(spacesPath, 'outside-link'));

  const second = new DatabaseStorage(databasePath);
  t.after(async () => { if (second.db) await second.close(); });
  await assert.rejects(second.initialize(), error => {
    assert.match(error.message, /migration stopped.*paired database \+ Spaces backup/i);
    assert.match(error.cause?.message || '', /symbolic links/i);
    return true;
  });
  assert.equal(second.db, null);

  // A failed preflight must not apply the migration or strand the owner lease.
  const inspection = new sqlite.Database(databasePath);
  try {
    assert.ok(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.68.0'"
    ).get());
    assert.ok(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.71.0'"
    ).get());
    assert.ok(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.72.0'"
    ).get());
    assert.equal(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.73.0'"
    ).get(), undefined);
    assert.equal(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.74.0'"
    ).get(), undefined);
    assert.equal(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.75.0'"
    ).get(), undefined);
    assert.equal(inspection.prepare(
      "SELECT 1 FROM schema_version WHERE version = '1.76.0'"
    ).get(), undefined);
    assert.equal(inspection.prepare(
      "SELECT 1 FROM house_instance_lease WHERE id = 'primary'"
    ).get(), undefined);
  } finally {
    inspection.close();
  }

  await rm(join(spacesPath, 'outside-link'));
  await second.initialize();
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.70.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.72.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.73.0'"
  ).get());
  assert.ok(second.getDatabase().prepare(
    "SELECT 1 FROM schema_version WHERE version = '1.76.0'"
  ).get());
  await second.close();
});

