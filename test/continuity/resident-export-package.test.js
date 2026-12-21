import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildResidentExportPackage,
  readResidentExportPackage,
  ResidentExportPackageError,
} from '../../src/continuity/resident-export-package.js';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_FORMAT,
  RESIDENT_STATE_FORMAT_VERSION,
} from '../../src/continuity/resident-state-contract.js';

function payload() {
  const collections = Object.fromEntries(Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS)
    .map(([group, tables]) => [group, Object.fromEntries(tables.map(table => [table, []]))]));
  const asset = Buffer.from('portable attachment');
  const digest = createHash('sha256').update(asset).digest('hex');
  collections.identity.residents.push({ id: 'resident-a', name: 'Jarvis', system_prompt: 'Be helpful', state: '{}', created_at: '2026-01-01' });
  collections.conversations.conversation_message_attachments.push({
    id: 'attachment-a', message_id: 'message-a', mime_type: 'text/plain',
    byte_size: asset.length, sha256: digest, created_at: '2026-01-01',
  });
  return {
    manifest: {
      format: RESIDENT_STATE_FORMAT,
      format_version: RESIDENT_STATE_FORMAT_VERSION,
      artifact_kind: 'resident_export',
      artifact_id: 'artifact-a',
      created_at: '2026-12-20T00:00:00.000Z',
      source: { house_instance_id: 'source-a', schema_version: '1.47.0' },
      residents: [{ id: 'resident-a', name: 'Jarvis', created_at: '2026-01-01' }],
      collections,
      assets: [{ sha256: digest, byte_size: asset.length }],
      record_counts: {},
    },
    assets: { [digest]: asset },
  };
}

test('builds and verifies a portable resident ZIP package with content-addressed assets', () => {
  const input = payload();
  const packed = buildResidentExportPackage(input);
  assert.ok(Buffer.isBuffer(packed.package_bytes));
  assert.equal(packed.byte_size, packed.package_bytes.length);
  assert.match(packed.package_sha256, /^[a-f0-9]{64}$/);

  const restored = readResidentExportPackage(packed.package_bytes);
  assert.deepEqual(restored.manifest, input.manifest);
  const digest = input.manifest.assets[0].sha256;
  assert.deepEqual(restored.assets.get(digest), input.assets[digest]);
  assert.equal(restored.package_sha256, packed.package_sha256);
});

test('rejects payload assets that do not match the manifest', () => {
  const input = payload();
  const digest = input.manifest.assets[0].sha256;
  input.assets[digest] = Buffer.from('tampered');
  assert.throws(() => buildResidentExportPackage(input), error =>
    error instanceof ResidentExportPackageError && error.code === 'ASSET_INTEGRITY_FAILED');
});

test('rejects corrupted ZIP package data', () => {
  const packed = buildResidentExportPackage(payload());
  const corrupted = Buffer.from(packed.package_bytes);
  corrupted[40] ^= 0xff;
  assert.throws(() => readResidentExportPackage(corrupted), ResidentExportPackageError);
});

test('rejects manifests with unexpected collection tables', () => {
  const input = payload();
  input.manifest.collections.identity.extra_table = [];
  assert.throws(() => buildResidentExportPackage(input), error =>
    error instanceof ResidentExportPackageError && error.code === 'INVALID_COLLECTIONS');
});
