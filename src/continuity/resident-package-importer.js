import sqlite from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DATABASE_MIGRATIONS } from '../storage/schema.js';
import { readResidentExportPackage } from './resident-export-package.js';
import { importResidentsFromHouseDatabaseFile } from './resident-database-importer.js';
import { RESIDENT_STATE_EXPORT_COLLECTIONS } from './resident-state-contract.js';

export class ResidentPackageImportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'ResidentPackageImportError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ResidentPackageImportError(code, message);
}

function createStagingDatabase(filePath, manifest, assets) {
  const db = new sqlite.DatabaseSync(filePath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const migration of DATABASE_MIGRATIONS) db.exec(migration.up);
    db.prepare('DELETE FROM schema_version').run();
    const sourceVersion = manifest.source?.schema_version;
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(sourceVersion);

    const residents = manifest.collections.identity.residents;
    if (!Array.isArray(residents) || residents.length !== manifest.residents.length) {
      fail('PACKAGE_RESIDENT_SET_MISMATCH', 'The package resident inventory does not match its identity records.');
    }
    const residentIds = new Set(residents.map(row => row.id));
    if (residentIds.size !== residents.length ||
        manifest.residents.some(item => !residentIds.has(item.id))) {
      fail('PACKAGE_RESIDENT_SET_MISMATCH', 'The package contains duplicate or inconsistent resident identities.');
    }

    for (const [group, tables] of Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS)) {
      for (const table of tables) {
        const rows = manifest.collections[group][table];
        if (!rows.length) continue;
        const columns = Object.keys(rows[0]).filter(column =>
          !(table === 'conversation_message_attachments' && column === 'sha256'),
        );
        if (table === 'conversation_message_attachments' && !columns.includes('data')) columns.push('data');
        if (rows.some(row => Object.keys(row).some(key =>
          key !== 'sha256' || table !== 'conversation_message_attachments'
            ? !columns.includes(key)
            : false,
        ))) {
          fail('INVALID_PACKAGE_ROWS', 'A package table contains inconsistent record fields.');
        }
        const allowedColumns = new Set(db.prepare('PRAGMA table_info("' + table + '")').all().map(column => column.name));
        if (columns.some(column => !allowedColumns.has(column))) {
          fail('INVALID_PACKAGE_ROWS', 'A package record contains an unknown field in ' + table + '.');
        }
        const insert = db.prepare('INSERT INTO "' + table + '" (' +
          columns.map(column => '"' + column.replaceAll('"', '""') + '"').join(',') +
          ') VALUES (' + columns.map(() => '?').join(',') + ')');
        for (const row of rows) {
          const values = columns.map(column => {
            if (table === 'conversation_message_attachments' && column === 'data') {
              const asset = assets.get(row.sha256);
              if (!asset || asset.length !== row.byte_size) {
                fail('PACKAGE_ATTACHMENT_MISSING', 'An attachment asset is missing or has an invalid size.');
              }
              return asset;
            }
            return row[column] ?? null;
          });
          insert.run(...values);
        }
      }
    }
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) {
      fail('PACKAGE_REFERENCE_INTEGRITY_FAILED', 'The package contains records with unresolved references.');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  db.close();
}

/**
 * Run a callback against a fully materialized, validated package source database.
 * The temporary database and directory are removed before this function settles.
 */
export async function withResidentPackageSourceDatabase(packageBytes, callback) {
  if (typeof callback !== 'function') {
    throw new TypeError('A package source database callback is required');
  }

  let packageData;
  try {
    packageData = readResidentExportPackage(packageBytes);
  } catch (error) {
    throw new ResidentPackageImportError(
      error?.code || 'INVALID_RESIDENT_PACKAGE',
      error?.message || 'The resident package could not be validated.',
      { cause: error },
    );
  }

  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'house-resident-package-'));
  const sourcePath = path.join(tempDirectory, 'resident-package.sqlite');
  try {
    try {
      createStagingDatabase(sourcePath, packageData.manifest, packageData.assets);
    } catch (error) {
      if (error instanceof ResidentPackageImportError) throw error;
      throw new ResidentPackageImportError(
        error?.code || 'PACKAGE_STAGING_FAILED',
        error?.message || 'The resident package could not be staged.',
        { cause: error },
      );
    }
    return await callback(sourcePath, packageData);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Import a validated portable resident package through the existing all-or-nothing
 * database importer. The temporary source database is isolated and always removed.
 */
export async function importResidentsFromPortablePackage(packageBytes, destinationDb, plan) {
  return withResidentPackageSourceDatabase(packageBytes, async (sourcePath, packageData) => {
    try {
      const result = await importResidentsFromHouseDatabaseFile(sourcePath, destinationDb, plan);
      return {
        ...result,
        source_package_sha256: packageData.package_sha256,
        source_schema_version: packageData.manifest.source?.schema_version || null,
      };
    } catch (error) {
      if (error instanceof ResidentPackageImportError) throw error;
      throw new ResidentPackageImportError(
        error?.code || 'RESIDENT_PACKAGE_IMPORT_FAILED',
        error?.message || 'The resident package could not be imported.',
        { cause: error },
      );
    }
  });
}
