import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DATABASE_MIGRATIONS } from '../../src/storage/schema.js';
import { buildResidentExportPackage } from '../../src/continuity/resident-export-package.js';
import { importResidentsFromPortablePackage } from '../../src/continuity/resident-package-importer.js';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_FORMAT,
  RESIDENT_STATE_FORMAT_VERSION,
} from '../../src/continuity/resident-state-contract.js';

function createPayload() {
  const collections = Object.fromEntries(Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS)
    .map(([group, tables]) => [group, Object.fromEntries(tables.map(table => [table, []]))]));
  collections.identity.residents.push({
    id: 'portable-resident-a',
    name: 'Portable Jarvis',
    system_prompt: 'Be thoughtful and careful.',
    state: JSON.stringify({ personality: 'curious', api_key: 'must not survive' }),
    created_at: '2026-12-01T00:00:00.000Z',
  });
  return {
    manifest: {
      format: RESIDENT_STATE_FORMAT,
      format_version: RESIDENT_STATE_FORMAT_VERSION,
      artifact_kind: 'resident_export',
      artifact_id: 'portable-artifact-a',
      created_at: '2026-12-20T00:00:00.000Z',
      source: { house_instance_id: null, schema_version: '1.47.0' },
      residents: [{ id: 'portable-resident-a', name: 'Portable Jarvis', created_at: '2026-12-01T00:00:00.000Z' }],
      collections,
      assets: [],
      record_counts: { residents: 1 },
    },
    assets: {},
  };
}

function createDatabase() {
  const db = new sqlite.DatabaseSync(':memory:');
  for (const migration of DATABASE_MIGRATIONS) db.exec(migration.up);
  return db;
}

test('imports a validated portable resident package through the transactional importer', async () => {
  const destination = createDatabase();
  try {
    const packageBytes = buildResidentExportPackage(createPayload()).package_bytes;
    const result = await importResidentsFromPortablePackage(packageBytes, destination, {
      selected_residents: [{
        source_resident_id: 'portable-resident-a',
        action: 'import',
        name: 'Portable Jarvis',
      }],
    });
    assert.equal(result.imported.length, 1);
    assert.equal(result.source_schema_version, '1.47.0');
    assert.match(result.source_package_sha256, /^[a-f0-9]{64}$/);
    const resident = destination.prepare(
      'SELECT id, name, status, state, runtime_info FROM residents WHERE id = ?',
    ).get('portable-resident-a');
    assert.equal(resident.name, 'Portable Jarvis');
    assert.equal(resident.status, 'deactivated');
    assert.equal(resident.runtime_info, null);
    assert.deepEqual(JSON.parse(resident.state), { personality: 'curious' });
  } finally {
    destination.close();
  }
});

test('rejects a corrupt portable package before destination writes', async () => {
  const destination = createDatabase();
  try {
    const packageBytes = Buffer.from(buildResidentExportPackage(createPayload()).package_bytes);
    packageBytes[40] ^= 0xff;
    await assert.rejects(
      importResidentsFromPortablePackage(packageBytes, destination, {
        selected_residents: [{
          source_resident_id: 'portable-resident-a',
          action: 'import',
          name: 'Portable Jarvis',
        }],
      }),
      error => error.code !== undefined,
    );
    assert.equal(Number(destination.prepare('SELECT COUNT(*) AS total FROM residents').get().total), 0);
  } finally {
    destination.close();
  }
});
