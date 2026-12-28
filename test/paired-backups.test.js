import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createPairedBackup,
  verifyPairedBackup,
  restorePairedBackup,
} from '../src/storage/paired-backups.js';

const execFile = promisify(execFileCallback);

async function fixture(t, { lease = false, withGit = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'house-paired-backup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const spacesPath = path.join(dataDir, 'spaces');
  const backupRoot = path.join(dataDir, 'backups');
  await fs.mkdir(spacesPath, { recursive: true, mode: 0o700 });

  const databasePath = path.join(dataDir, 'house.db');
  const db = new sqlite.Database(databasePath);
  db.exec([
    'CREATE TABLE schema_version (version TEXT PRIMARY KEY NOT NULL);',
    "INSERT INTO schema_version (version) VALUES ('1.60.0');",
    'CREATE TABLE residents (id TEXT PRIMARY KEY NOT NULL);',
    "INSERT INTO residents (id) VALUES ('resident-alpha');",
    'CREATE TABLE house_instance_lease (id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL, pid INTEGER NOT NULL);',
  ].join('\n'));
  if (lease) {
    db.prepare("INSERT INTO house_instance_lease (id, owner_id, pid) VALUES ('primary', 'active-test-lease', 12345)").run();
  }
  db.close();

  if (withGit) {
    const repository = path.join(spacesPath, 'git', 'personal', 'resident-alpha');
    await fs.mkdir(path.join(repository, 'items'), { recursive: true, mode: 0o700 });
    await execFile('git', ['init', '--quiet', '--initial-branch=main', repository]);
    await execFile('git', ['-C', repository, 'config', 'user.name', 'House test']);
    await execFile('git', ['-C', repository, 'config', 'user.email', 'test@house.local']);
    await fs.writeFile(path.join(repository, 'items', 'item.json'), '{"id":"item-1","content":"first"}\n');
    await execFile('git', ['-C', repository, 'add', '--', 'items/item.json']);
    await execFile('git', ['-C', repository, 'commit', '--quiet', '-m', 'Create test item']);
  }

  await fs.mkdir(path.join(spacesPath, 'ephemeral', 'resident-alpha'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(spacesPath, 'ephemeral', 'resident-alpha', 'scratch.json'), '{"text":"temporary"}\n');
  return { root, dataDir, databasePath, spacesPath, backupRoot };
}

test('paired House backup contains the full Spaces tree and verifies SQLite and Git', async t => {
  const paths = await fixture(t);
  const result = await createPairedBackup({
    databasePath: paths.databasePath,
    spacesPath: paths.spacesPath,
    backupRoot: paths.backupRoot,
  });
  const verified = await verifyPairedBackup(result.backup_path);
  assert.equal(verified.valid, true);
  assert.equal(verified.git_repository_count, 1);
  assert.ok(verified.spaces_file_count >= 4);
  assert.deepEqual(verified.schema_versions, ['1.60.0']);
  assert.equal(
    await fs.readFile(path.join(result.backup_path, 'spaces', 'ephemeral', 'resident-alpha', 'scratch.json'), 'utf8'),
    '{"text":"temporary"}\n',
  );
});

test('paired backups normalize runtime TRUNCATE journaling to portable DELETE mode', async t => {
  const paths = await fixture(t, { withGit: false });
  const sourceDb = new sqlite.Database(paths.databasePath);
  try {
    const mode = sourceDb.prepare('PRAGMA journal_mode = TRUNCATE').get().journal_mode;
    assert.equal(mode, 'truncate');
  } finally {
    sourceDb.close();
  }

  const backup = await createPairedBackup({
    databasePath: paths.databasePath,
    spacesPath: paths.spacesPath,
    backupRoot: paths.backupRoot,
  });
  const backupDb = new sqlite.Database(path.join(backup.backup_path, 'house.db'));
  try {
    assert.equal(
      backupDb.prepare('PRAGMA journal_mode').get().journal_mode,
      'delete',
      'backup copies are normalized to the canonical DELETE journal mode',
    );
  } finally {
    backupDb.close();
  }
});

test('manual paired backup refuses an active or unresolved House instance lease', async t => {
  const paths = await fixture(t, { lease: true });
  await assert.rejects(
    createPairedBackup({
      databasePath: paths.databasePath,
      spacesPath: paths.spacesPath,
      backupRoot: paths.backupRoot,
    }),
    /database lease is present.*stop House gracefully/i,
  );
  await assert.rejects(fs.access(paths.backupRoot), { code: 'ENOENT' });
});

test('pre-migration backup accepts its owned live connection but clears that lease in the backup', async t => {
  const paths = await fixture(t, { lease: true, withGit: false });
  const sourceDb = new sqlite.Database(paths.databasePath);
  try {
    const result = await createPairedBackup({
      databasePath: paths.databasePath,
      spacesPath: paths.spacesPath,
      backupRoot: paths.backupRoot,
      sourceDb,
      allowLeaseOwner: true,
      reason: 'pre-migration',
    });
    const verified = await verifyPairedBackup(result.backup_path);
    assert.equal(verified.valid, true);
    const backupDb = new sqlite.Database(path.join(result.backup_path, 'house.db'));
    try {
      assert.equal(backupDb.prepare("SELECT 1 FROM house_instance_lease WHERE id = 'primary'").get(), undefined);
    } finally {
      backupDb.close();
    }
    assert.ok(sourceDb.prepare("SELECT 1 FROM house_instance_lease WHERE id = 'primary'").get());
  } finally {
    sourceDb.close();
  }
});

test('paired backup verification detects modified Spaces content', async t => {
  const paths = await fixture(t, { withGit: false });
  const result = await createPairedBackup({
    databasePath: paths.databasePath,
    spacesPath: paths.spacesPath,
    backupRoot: paths.backupRoot,
  });
  await fs.writeFile(
    path.join(result.backup_path, 'spaces', 'ephemeral', 'resident-alpha', 'scratch.json'),
    '{"text":"tampered"}\n',
  );
  await assert.rejects(
    verifyPairedBackup(result.backup_path),
    /Spaces files or checksums do not match/i,
  );
});

test('restore installs the verified database and complete Spaces tree into a new data directory', async t => {
  const paths = await fixture(t);
  const backup = await createPairedBackup({
    databasePath: paths.databasePath,
    spacesPath: paths.spacesPath,
    backupRoot: paths.backupRoot,
  });
  const targetDataDir = path.join(paths.root, 'restored-data');
  const result = await restorePairedBackup({ backupPath: backup.backup_path, targetDataDir });
  assert.equal(result.restored, true);
  assert.equal(
    await fs.readFile(path.join(targetDataDir, 'spaces', 'ephemeral', 'resident-alpha', 'scratch.json'), 'utf8'),
    '{"text":"temporary"}\n',
  );
  const restoredDb = new sqlite.Database(path.join(targetDataDir, 'house.db'));
  try {
    assert.equal(restoredDb.prepare('SELECT version FROM schema_version').get().version, '1.60.0');
    assert.equal(restoredDb.prepare("SELECT 1 FROM house_instance_lease WHERE id = 'primary'").get(), undefined);
    assert.equal(restoredDb.prepare('SELECT id FROM residents').get().id, 'resident-alpha');
  } finally {
    restoredDb.close();
  }
  await assert.rejects(
    restorePairedBackup({ backupPath: backup.backup_path, targetDataDir }),
    /already exists/i,
  );
});

test('Spaces backup rejects symbolic links rather than following paths outside the data directory', async t => {
  const paths = await fixture(t, { withGit: false });
  const outside = path.join(paths.root, 'outside.txt');
  await fs.writeFile(outside, 'outside');
  await fs.symlink(outside, path.join(paths.spacesPath, 'outside-link'));
  await assert.rejects(
    createPairedBackup({
      databasePath: paths.databasePath,
      spacesPath: paths.spacesPath,
      backupRoot: paths.backupRoot,
    }),
    /symbolic links/i,
  );
});
