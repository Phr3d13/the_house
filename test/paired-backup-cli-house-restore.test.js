import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

const execFile = promisify(execFileCallback);
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKUP_CLI = path.join(REPOSITORY_ROOT, 'scripts', 'house-backup.js');

function createBackupCliTestRuntime() {
  const sessions = new Set();
  return {
    contractVersion: 1,
    adapterId: 'paired-backup-cli-test',
    runtimeId: 'paired-backup-cli-test-runtime',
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
      throw new Error('The backup CLI integration test must not execute resident inference');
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
    ownerApiKey: TEST_OWNER_API_KEY,
    runtimeFactory: async () => createBackupCliTestRuntime(),
  });
  server.port = 0;

  // This is a data lifecycle test, not a host-resource monitor test.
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

async function runBackupCli(...args) {
  const result = await execFile(process.execPath, [BACKUP_CLI, ...args], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('House backup CLI did not return JSON. stderr: ' + result.stderr);
  }
}

test('documented backup CLI backs up, verifies, restores, and restarts a real House data directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'house-backup-cli-restore-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const originalDataDir = path.join(root, 'original-data');
  const original = await startIsolatedHouse(originalDataDir);
  let restored = null;
  try {
    const residentId = randomUUID();
    const resident = original.storage.createResident({
      id: residentId,
      name: 'Backup CLI Restore Resident',
      system_prompt: 'A resident created for the backup CLI end-to-end test.',
      state: {},
    });

    const personalDocument = await original.residentSpaces.create({
      scope: 'personal',
      residentId,
      kind: 'document',
      title: 'Personal recovery notes',
      content: 'This resident-private document must survive the documented backup CLI.',
      tags: ['backup', 'cli', 'personal'],
    });
    const houseDocument = await original.residentSpaces.create({
      scope: 'house',
      residentId,
      kind: 'document',
      title: 'House recovery procedure',
      content: 'This shared House Space document must survive the documented backup CLI.',
      tags: ['backup', 'cli', 'house'],
    });
    const scratch = await original.residentSpaces.create({
      scope: 'personal',
      residentId,
      kind: 'scratch',
      title: 'Temporary recovery scratch',
      content: 'Ephemeral Space content is also part of the paired backup.',
      disposable: true,
      ttl_hours: 12,
    });

    const originalInstanceUuid = original.storage.getDatabase().prepare(
      "SELECT instance_uuid FROM house_social_instance WHERE id = 'primary'",
    ).get()?.instance_uuid;
    assert.ok(originalInstanceUuid);

    await original.stop();
    assert.equal(original.storage.db, null, 'the source House released its database lease');

    // Exercise the exact operator command and default backup-root behavior.
    const backup = await runBackupCli('backup', '--data-dir', originalDataDir);
    assert.equal(typeof backup.backup_path, 'string');
    assert.ok(backup.backup_path.startsWith(path.join(originalDataDir, 'backups')));
    assert.equal(backup.reason, 'manual');

    const verified = await runBackupCli('verify', backup.backup_path);
    assert.equal(verified.valid, true);
    assert.equal(verified.git_repository_count, 2);

    const restoredDataDir = path.join(root, 'restored-data');
    const restoreResult = await runBackupCli(
      'restore', backup.backup_path, '--target-data-dir', restoredDataDir,
    );
    assert.equal(restoreResult.restored, true);
    assert.equal(restoreResult.target_data_dir, restoredDataDir);

    // Starting House from the CLI-created restore is the final recovery proof:
    // it reacquires the lease and reads the copied database and Spaces tree.
    restored = await startIsolatedHouse(restoredDataDir);
    const restoredResident = restored.storage.getResident(residentId);
    assert.equal(restoredResident?.id, resident.id);
    assert.equal(restoredResident?.name, resident.name);
    assert.equal(
      restored.storage.getDatabase().prepare(
        "SELECT instance_uuid FROM house_social_instance WHERE id = 'primary'",
      ).get()?.instance_uuid,
      originalInstanceUuid,
    );
    assert.ok(restored.storage.getInstanceLease(), 'the restored House acquired a fresh live lease');

    const restoredPersonal = await restored.residentSpaces.read({
      scope: 'personal', residentId, item_id: personalDocument.id,
    });
    assert.equal(restoredPersonal?.content, personalDocument.content);
    const restoredHouse = await restored.residentSpaces.read({
      scope: 'house', residentId, item_id: houseDocument.id,
    });
    assert.equal(restoredHouse?.content, houseDocument.content);
    const restoredScratch = await restored.residentSpaces.read({
      scope: 'personal', residentId, item_id: scratch.id,
    });
    assert.equal(restoredScratch?.content, scratch.content);
    assert.equal(restoredScratch?.disposable, true);

    const personalHistory = await restored.residentSpaces.history({
      scope: 'personal', residentId, item_id: personalDocument.id,
    });
    const houseHistory = await restored.residentSpaces.history({
      scope: 'house', residentId, item_id: houseDocument.id,
    });
    assert.ok(personalHistory.history.length >= 1);
    assert.ok(houseHistory.history.length >= 1);

    // The documented restore command must remain non-destructive.
    await assert.rejects(
      runBackupCli('restore', backup.backup_path, '--target-data-dir', restoredDataDir),
      /already exists/i,
    );
  } finally {
    if (restored) await restored.stop();
    await original.stop();
  }
});
