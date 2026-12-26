#!/usr/bin/env node
import path from 'node:path';
import { resolve } from 'node:path';
import {
  createPairedBackup,
  verifyPairedBackup,
  restorePairedBackup,
} from '../src/storage/paired-backups.js';

function option(args, name, fallback = null) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(name + ' requires a path/value');
  return value;
}

function usage() {
  return [
    'House paired backup utility',
    '',
    '  node scripts/house-backup.js backup [--data-dir ./data]',
    '  node scripts/house-backup.js verify <backup-directory>',
    '  node scripts/house-backup.js restore <backup-directory> --target-data-dir <new-directory>',
    '',
    'Manual backup requires House to be gracefully stopped.',
    'Restore creates a new data directory and never overwrites existing House data.',
  ].join('\n');
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'backup') {
    const dataDir = resolve(option(args, '--data-dir', './data'));
    const result = await createPairedBackup({
      databasePath: path.join(dataDir, 'house.db'),
      spacesPath: path.join(dataDir, 'spaces'),
      backupRoot: path.join(dataDir, 'backups'),
      reason: 'manual',
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (command === 'verify') {
    const backupPath = args.find(value => !value.startsWith('--'));
    if (!backupPath) throw new Error(usage());
    const result = await verifyPairedBackup(resolve(backupPath), { verifyGit: true });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (command === 'restore') {
    const backupPath = args.find(value => !value.startsWith('--'));
    const targetDataDir = option(args, '--target-data-dir');
    if (!backupPath || !targetDataDir) throw new Error(usage());
    const result = await restorePairedBackup({
      backupPath: resolve(backupPath),
      targetDataDir: resolve(targetDataDir),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  throw new Error(usage());
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write('House backup failed: ' + (error?.message || String(error)) + '\n');
  process.exitCode = 1;
});
