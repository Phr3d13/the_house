/**
 * Paired House backups.
 * A recoverable backup always includes house.db and the complete spaces tree.
 * Manual operations are offline-only; migration snapshots use the owned DB
 * connection before runtime/resident activity begins.
 */
import sqlite from 'node:sqlite';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const FORMAT = 'the-house-paired-backup';
const VERSION = 1;
const MANIFEST = 'backup-manifest.json';

function reject(message) { throw new Error(message); }

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') ||
      value.startsWith('/') || value.startsWith('\\') ||
      value.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) {
    reject('Backup manifest contains an unsafe relative path');
  }
  return value;
}

async function digestFile(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function inventoryTree(root) {
  const directories = [];
  const files = [];
  const visit = async (directory, prefix = '') => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = safeRelativePath(prefix ? prefix + '/' + entry.name : entry.name);
      const absolute = path.join(directory, entry.name);
      const info = await fs.lstat(absolute);
      if (info.isSymbolicLink()) reject('Spaces backup refuses symbolic links (' + relative + ')');
      if (info.isDirectory()) {
        directories.push(relative);
        await visit(absolute, relative);
      } else if (info.isFile()) {
        files.push({ path: relative, ...(await digestFile(absolute)) });
      } else {
        reject('Spaces backup refuses non-regular filesystem entries (' + relative + ')');
      }
    }
  };
  const info = await fs.lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) reject('Spaces path must be a real directory');
  await visit(root);
  directories.sort();
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { directories, files };
}

function tableExists(db, table) {
  return Boolean(db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table));
}

function schemaVersions(db) {
  if (!tableExists(db, 'schema_version')) return [];
  return db.prepare('SELECT version FROM schema_version ORDER BY version').all()
    .map(row => row.version).filter(value => typeof value === 'string');
}

function validateDatabase(db, allowLeaseOwner = false) {
  // Check ownership before running integrity scans so an active House instance
  // is rejected immediately rather than competing for a long SQLite read.
  if (tableExists(db, 'house_instance_lease')) {
    const lease = db.prepare("SELECT pid FROM house_instance_lease WHERE id = 'primary'").get();
    if (lease && !allowLeaseOwner) {
      reject('House database lease is present (PID ' + lease.pid + '); stop House gracefully first');
    }
  }
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
    reject('SQLite integrity_check failed');
  }
  const foreignKeys = db.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeys.length) reject('SQLite foreign_key_check found ' + foreignKeys.length + ' violation(s)');
  return schemaVersions(db);
}

function cleanBackupLease(file) {
  const db = new sqlite.Database(file);
  try {
    if (tableExists(db, 'house_instance_lease')) {
      db.prepare("DELETE FROM house_instance_lease WHERE id = 'primary'").run();
    }
    db.exec('PRAGMA wal_checkpoint(FULL)');
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
}

async function removeSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await fs.rm(file + suffix, { force: true });
  }
}

async function privatePermissions(root) {
  if (process.platform === 'win32') return;
  await fs.chmod(root, 0o700);
  const walk = async directory => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await fs.chmod(file, 0o700);
        await walk(file);
      } else {
        await fs.chmod(file, 0o600);
      }
    }
  };
  await walk(root);
}

async function fsckRepositories(spacesPath) {
  const repositories = [];
  const visit = async directory => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const dotGit = entries.find(entry => entry.name === '.git');
    if (dotGit) {
      const info = await fs.lstat(path.join(directory, '.git'));
      if (info.isSymbolicLink() || !info.isDirectory()) reject('Spaces Git metadata must be a real .git directory');
      repositories.push(directory);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if ((await fs.lstat(child)).isSymbolicLink()) reject('Spaces Git tree contains a symbolic link');
      await visit(child);
    }
  };
  await visit(spacesPath);
  for (const repository of repositories) {
    await execFile('git', ['-C', repository, 'fsck', '--full', '--no-reflogs'], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
      },
    });
  }
  return repositories;
}

function backupName(reason) {
  const label = typeof reason === 'string' && /^[a-z0-9-]{1,40}$/i.test(reason)
    ? reason.toLowerCase() : 'manual';
  return label + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
}

/**
 * Create an atomic paired backup. When sourceDb is omitted, House must be
 * stopped and the database lease must be absent. sourceDb is reserved for the
 * startup migration boundary, before resident/runtime activity is admitted.
 */
export async function createPairedBackup({
  databasePath,
  spacesPath,
  backupRoot,
  sourceDb = null,
  allowLeaseOwner = false,
  reason = 'manual',
} = {}) {
  if (typeof databasePath !== 'string' || !databasePath.trim() || databasePath === ':memory:') {
    throw new TypeError('A persistent House database path is required');
  }
  const database = path.resolve(databasePath);
  const spaces = path.resolve(spacesPath || path.join(path.dirname(database), 'spaces'));
  const destinationRoot = path.resolve(backupRoot || path.join(path.dirname(database), 'backups'));
  if (destinationRoot === spaces || destinationRoot.startsWith(spaces + path.sep)) {
    reject('Backup destination must not be inside the Spaces source tree');
  }
  const info = await fs.stat(database);
  if (!info.isFile()) reject('House database path is not a regular file');

  let openedDb = null;
  const db = sourceDb || (openedDb = new sqlite.Database(database));
  let staging = null;
  try {
    const versions = validateDatabase(db, allowLeaseOwner);
    if (!sourceDb && tableExists(db, 'house_instance_lease') &&
        db.prepare("SELECT 1 FROM house_instance_lease WHERE id = 'primary'").get()) {
      reject('House database lease is unresolved; start and gracefully stop House to reconcile it');
    }
    await fs.mkdir(destinationRoot, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await fs.chmod(destinationRoot, 0o700);
    staging = path.join(destinationRoot, '.partial-' + randomUUID());
    await fs.mkdir(staging, { mode: 0o700 });

    const targetDb = path.join(staging, 'house.db');
    await sqlite.backup(db, targetDb);
    cleanBackupLease(targetDb);
    await removeSidecars(targetDb);
    if (process.platform !== 'win32') await fs.chmod(targetDb, 0o600);

    const targetSpaces = path.join(staging, 'spaces');
    await fs.mkdir(targetSpaces, { mode: 0o700 });
    const sourceSpaces = await fs.lstat(spaces).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (sourceSpaces) {
      if (sourceSpaces.isSymbolicLink() || !sourceSpaces.isDirectory()) reject('Spaces source must be a real directory');
      await inventoryTree(spaces);
      await fs.rm(targetSpaces, { recursive: true, force: true });
      await fs.cp(spaces, targetSpaces, {
        recursive: true, preserveTimestamps: true, dereference: false, errorOnExist: true,
      });
    }
    await privatePermissions(targetSpaces);

    const databaseDigest = await digestFile(targetDb);
    const spacesInventory = await inventoryTree(targetSpaces);
    const manifest = {
      format: FORMAT,
      format_version: VERSION,
      reason: typeof reason === 'string' ? reason : 'manual',
      created_at: new Date().toISOString(),
      schema_versions: versions,
      database: { file: 'house.db', ...databaseDigest },
      spaces: {
        directory: 'spaces',
        directories: spacesInventory.directories,
        files: spacesInventory.files,
      },
    };
    await fs.writeFile(path.join(staging, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', {
      encoding: 'utf8', mode: 0o600, flag: 'wx',
    });
    await verifyPairedBackup(staging, { verifyGit: true });

    const destination = path.join(destinationRoot, backupName(reason));
    await fs.rename(staging, destination);
    staging = null;
    return {
      backup_path: destination,
      created_at: manifest.created_at,
      reason: manifest.reason,
      database_bytes: databaseDigest.bytes,
      spaces_file_count: spacesInventory.files.length,
      schema_versions: versions,
    };
  } catch (error) {
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    openedDb?.close();
  }
}

export async function verifyPairedBackup(backupPath, { verifyGit = true } = {}) {
  if (typeof backupPath !== 'string' || !backupPath.trim()) throw new TypeError('A backup directory is required');
  const root = path.resolve(backupPath);
  let manifest;
  try { manifest = JSON.parse(await fs.readFile(path.join(root, MANIFEST), 'utf8')); }
  catch { reject('Backup manifest is missing or invalid JSON'); }
  if (manifest?.format !== FORMAT || manifest?.format_version !== VERSION ||
      manifest?.database?.file !== 'house.db' || manifest?.spaces?.directory !== 'spaces' ||
      !Array.isArray(manifest.schema_versions) ||
      !Array.isArray(manifest.spaces.directories) || !Array.isArray(manifest.spaces.files)) {
    reject('Backup manifest format or required fields are not supported');
  }

  const dbFile = path.join(root, 'house.db');
  const dbInfo = await fs.lstat(dbFile);
  if (dbInfo.isSymbolicLink() || !dbInfo.isFile()) reject('Backup database is not a regular file');
  const dbDigest = await digestFile(dbFile);
  if (dbDigest.bytes !== manifest.database.bytes || dbDigest.sha256 !== manifest.database.sha256) {
    reject('Backup database checksum does not match its manifest');
  }

  const spacesPath = path.join(root, 'spaces');
  const inventory = await inventoryTree(spacesPath);
  const expectedDirectories = manifest.spaces.directories.map(safeRelativePath).sort();
  const expectedFiles = manifest.spaces.files.map(file => ({
    path: safeRelativePath(file.path), bytes: file.bytes, sha256: file.sha256,
  })).sort((a, b) => a.path.localeCompare(b.path));
  if (JSON.stringify(inventory.directories) !== JSON.stringify(expectedDirectories) ||
      JSON.stringify(inventory.files) !== JSON.stringify(expectedFiles)) {
    reject('Spaces files or checksums do not match the backup manifest');
  }

  const db = new sqlite.Database(dbFile);
  let versions;
  try {
    versions = validateDatabase(db, false);
    if (JSON.stringify(versions) !== JSON.stringify(manifest.schema_versions)) {
      reject('Backup database schema version does not match its manifest');
    }
  } finally {
    db.close();
  }
  const repositories = verifyGit ? await fsckRepositories(spacesPath) : [];
  return {
    valid: true,
    backup_path: root,
    created_at: manifest.created_at,
    reason: manifest.reason,
    database_bytes: dbDigest.bytes,
    spaces_file_count: inventory.files.length,
    git_repository_count: repositories.length,
    schema_versions: versions,
  };
}

/**
 * Restore only into a new data directory. Existing House data is never
 * overwritten; install the restored directory through the normal House config.
 */
export async function restorePairedBackup({ backupPath, targetDataDir } = {}) {
  if (typeof targetDataDir !== 'string' || !targetDataDir.trim()) {
    throw new TypeError('A new target data directory is required');
  }
  const verified = await verifyPairedBackup(backupPath, { verifyGit: true });
  const backup = path.resolve(backupPath);
  const target = path.resolve(targetDataDir);
  if (target === backup || target.startsWith(backup + path.sep) || backup.startsWith(target + path.sep)) {
    reject('Restore target must be separate from the backup directory');
  }
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  try {
    await fs.lstat(target);
    reject('Restore target already exists; House restore never overwrites an existing data directory');
  } catch (error) {
    if (error.message?.startsWith('Restore target already exists')) throw error;
    if (error.code !== 'ENOENT') throw error;
  }

  const staging = path.join(parent, '.house-restore-' + randomUUID());
  try {
    await fs.mkdir(staging, { mode: 0o700 });
    await fs.copyFile(path.join(backup, 'house.db'), path.join(staging, 'house.db'));
    await fs.cp(path.join(backup, 'spaces'), path.join(staging, 'spaces'), {
      recursive: true, preserveTimestamps: true, dereference: false, errorOnExist: true,
    });
    await privatePermissions(staging);
    const restoredDb = new sqlite.Database(path.join(staging, 'house.db'));
    try { validateDatabase(restoredDb, false); }
    finally { restoredDb.close(); }
    await fs.rename(staging, target);
    return {
      restored: true,
      target_data_dir: target,
      source_backup: backup,
      created_at: verified.created_at,
      schema_versions: verified.schema_versions,
    };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
