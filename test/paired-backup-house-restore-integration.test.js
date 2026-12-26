import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createPairedBackup,
  verifyPairedBackup,
  restorePairedBackup,
} from '../src/storage/paired-backups.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

function createBackupRestoreTestRuntime() {
  const sessions = new Set();
  return {
    contractVersion: 1,
    adapterId: 'paired-backup-restore-test',
    runtimeId: 'paired-backup-restore-test-runtime',
    isInitialized: false,
    async initialize() { this.isInitialized = true; },
    async provisionResident(resident) {
      sessions.add(resident.id);
      return { association: {} };
    },
    async restoreResident(residentId) {
      sessions.add(residentId);
      return { association: {} };
    },
    async executeTurn() {
      throw new Error('The paired backup restore test must not execute resident inference');
    },
    async deleteResident(residentId) { sessions.delete(residentId); },
    async cancelResidentTurn() {
      return { cancelled: false, reason: 'No inference is dispatched by this test adapter' };
    },
    async stop() {
      sessions.clear();
      this.isInitialized = false;
    },
  };
}

async function startIsolatedHouse(dataDir) {
  const server = new HouseServer({
    dataDir,
    ownerApiKey: TEST_OWNER_API_KEY,\n    runtimeFactory: async () => createBackupRestoreTestRuntime(),
  });
  server.port = 0;

  // Keep this an isolated storage/restore integration test. The real House
  // server, runtime adapter contract, migrations, schedulers, and maintenance
  // startup still run, but the host probe does not inspect the CI machine.
  if (server.hostHealthMonitor) {
    server.hostHealthMonitor.start = async () => ({ status: 'healthy' });
    server.hostHealthMonitor.stop = async () => {};
  }

  try {
    await server.start();
    return server;
  } catch (error) {
    await server.stop().catch(() => {});
    throw error;
  }
}

test('a paired backup restores a real House data directory and starts with resident Spaces intact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'house-backup-restore-drill-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const originalDataDir = path.join(root, 'original-data');
  const original = await startIsolatedHouse(originalDataDir);
  try {
    const residentId = randomUUID();
    const resident = original.storage.createResident({
      id: residentId,
      name: 'Backup Restore Resident',
      system_prompt: 'A resident created for the isolated paired-backup integration test.',
      state: {},
    });

    const personalDocument = await original.residentSpaces.create({
      scope: 'personal',
      residentId,
      kind: 'document',
      title: 'Private recovery notes',
      content: 'The resident-private document survived the paired backup and restore.',
      tags: ['backup', 'private'],
    });
    const sharedDocument = await original.residentSpaces.create({
      scope: 'house',
      residentId,
      kind: 'document',
      title: 'House recovery procedure',
      content: 'The shared House Space document survived the paired backup and restore.',
      tags: ['backup', 'house'],
    });
    const disposableScratch = await original.residentSpaces.create({
      scope: 'personal',
      residentId,
      kind: 'scratch',
      title: 'Temporary recovery scratch',
      content: 'This expiring scratch item is outside Git but still belongs in the paired Spaces backup.',
      disposable: true,
      ttl_hours: 12,
    });
    const socialInstanceUuid = original.storage.getDatabase().prepare(
      "SELECT instance_uuid FROM house_social_instance WHERE id = 'primary'",
    ).get()?.instance_uuid;
    assert.ok(socialInstanceUuid, 'the original House has a durable instance identity');

    await original.stop();
    assert.equal(original.storage.db, null, 'the source House has released its database lease');

    const backup = await createPairedBackup({
      databasePath: path.join(originalDataDir, 'house.db'),
      spacesPath: path.join(originalDataDir, 'spaces'),
      backupRoot: path.join(root, 'backups'),
      reason: 'integration-test',
    });
    const verified = await verifyPairedBackup(backup.backup_path, { verifyGit: true });
    assert.equal(verified.valid, true);
    assert.equal(verified.git_repository_count, 2, 'both Personal Space and House Space Git repositories are present');

    const restoredDataDir = path.join(root, 'restored-data');
    const restore = await restorePairedBackup({
      backupPath: backup.backup_path,
      targetDataDir: restoredDataDir,
    });
    assert.equal(restore.restored, true);

    // Start a fresh HouseServer from the restored directory. This exercises
    // the actual current schema, normal startup migrations/reconciliation, and
    // lease acquisition rather than only opening the copied SQLite file.
    const restored = await startIsolatedHouse(restoredDataDir);
    try {
      const restoredResident = restored.storage.getResident(residentId);
      assert.equal(restoredResident?.id, resident.id);
      assert.equal(restoredResident?.name, resident.name);
      assert.equal(
        restored.storage.getDatabase().prepare(
          "SELECT instance_uuid FROM house_social_instance WHERE id = 'primary'",
        ).get()?.instance_uuid,
        socialInstanceUuid,
        'the restored House retains its original instance identity',
      );
      assert.ok(restored.storage.getInstanceLease(), 'the restored House acquired its own live database lease');

      const restoredPersonal = await restored.residentSpaces.read({
        scope: 'personal',
        residentId,
        item_id: personalDocument.id,
      });
      assert.equal(restoredPersonal?.content, personalDocument.content);
      assert.equal(restoredPersonal?.revision, personalDocument.revision);

      const restoredShared = await restored.residentSpaces.read({
        scope: 'house',
        residentId,
        item_id: sharedDocument.id,
      });
      assert.equal(restoredShared?.content, sharedDocument.content);
      assert.equal(restoredShared?.created_by_resident_id, residentId);

      const restoredScratch = await restored.residentSpaces.read({
        scope: 'personal',
        residentId,
        item_id: disposableScratch.id,
      });
      assert.equal(restoredScratch?.content, disposableScratch.content);
      assert.equal(restoredScratch?.disposable, true);

      const personalHistory = await restored.residentSpaces.history({
        scope: 'personal',
        residentId,
        item_id: personalDocument.id,
      });
      const houseHistory = await restored.residentSpaces.history({
        scope: 'house',
        residentId,
        item_id: sharedDocument.id,
      });
      assert.ok(personalHistory.history.length >= 1, 'Personal Space Git history remains readable');
      assert.ok(houseHistory.history.length >= 1, 'House Space Git history remains readable');
    } finally {
      await restored.stop();
    }
  } finally {
    await original.stop();
  }
});
