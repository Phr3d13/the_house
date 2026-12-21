import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseStorage } from '../../src/storage/index.js';
import { exportResidentsFromHouseDatabaseFile } from '../../src/continuity/resident-exporter.js';
import { buildResidentExportPackage } from '../../src/continuity/resident-export-package.js';
import { readResidentExportPackage } from '../../src/continuity/resident-export-package.js';
import { HouseServer, TEST_OWNER_API_KEY } from '../helpers/server.js';

async function startIsolatedServer(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-package-api-'));
  const server = new HouseServer({
    dataDir: directory,
    ownerApiKey: TEST_OWNER_API_KEY,
    ...options,
  });
  server.port = 0;
  server.initialize = async function initializeForResidentPackageApiTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => {
    server.runtime = null;
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

async function createResidentPackage(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-resident-package-source-'));
  const databasePath = join(directory, 'source-house.db');
  const storage = new DatabaseStorage(databasePath);
  await storage.initialize();
  storage.createResident({
    id: 'portable-resident-a',
    name: 'Portable Jarvis',
    system_prompt: 'Think carefully and preserve useful context.',
    state: {
      personality: 'curious',
      runtime_id: 'source-runtime-must-not-transfer',
    },
  });
  await storage.close();
  t.after(() => rm(directory, { recursive: true, force: true }));

  const exported = await exportResidentsFromHouseDatabaseFile(databasePath, ['portable-resident-a']);
  const packageResult = buildResidentExportPackage(exported);
  return {
    packageBytes: packageResult.package_bytes,
    packageSha256: packageResult.package_sha256,
  };
}

function packageImportHeaders(plan, extra = {}) {
  return {
    'X-API-Key': TEST_OWNER_API_KEY,
    'Content-Type': 'application/zip',
    'X-House-Import-Plan': Buffer.from(JSON.stringify(plan), 'utf8').toString('base64url'),
    ...extra,
  };
}

const importPlan = {
  selected_residents: [{
    source_resident_id: 'portable-resident-a',
    action: 'import',
    name: 'Portable Jarvis',
  }],
};

test('portable resident package routes are owner-only and validate binary package uploads', async t => {
  const { baseUrl } = await startIsolatedServer(t);
  const unauthorized = await fetch(baseUrl + '/api/v1/resident-import/package/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: Buffer.from('not-authorized'),
  });
  assert.equal(unauthorized.status, 401);

  const wrongContentType = await fetch(baseUrl + '/api/v1/resident-import/package/scan', {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(wrongContentType.status, 415);

  const missingPlan = await fetch(baseUrl + '/api/v1/resident-import/package/import', {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/zip' },
    body: Buffer.from('not a package'),
  });
  assert.equal(missingPlan.status, 400);
});

test('portable package scan returns the existing destination-aware preview without importing residents', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'destination-jarvis',
    name: 'Portable Jarvis',
    system_prompt: 'Destination identity remains unchanged.',
    state: {},
  });
  const { packageBytes, packageSha256 } = await createResidentPackage(t);
  const response = await fetch(baseUrl + '/api/v1/resident-import/package/scan', {
    method: 'POST',
    headers: {
      'X-API-Key': TEST_OWNER_API_KEY,
      'Content-Type': 'application/zip',
      'X-House-Upload-Name': 'portable-residents.house.zip',
    },
    body: packageBytes,
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.source_file_name, 'portable-residents.house.zip');
  assert.equal(result.data.source_package_sha256, packageSha256);
  assert.equal(result.data.source_schema_version, '1.47.0');
  assert.equal(result.data.source_artifact_id.length > 0, true);
  assert.equal(result.data.import_compatibility.supported, true);
  assert.equal(result.data.resident_count, 1);
  assert.equal(result.data.residents[0].conflicts.same_name_matches[0].id, 'destination-jarvis');
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 1);
});

test('portable package import delegates to the transactional importer and keeps imported residents deactivated', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const { packageBytes, packageSha256 } = await createResidentPackage(t);
  const response = await fetch(baseUrl + '/api/v1/resident-import/package/import', {
    method: 'POST',
    headers: packageImportHeaders(importPlan),
    body: packageBytes,
  });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.imported.length, 1);
  assert.equal(result.data.source_package_sha256, packageSha256);
  assert.equal(result.data.source_schema_version, '1.47.0');

  const residentId = result.data.identity_map['portable-resident-a'];
  assert.ok(residentId);
  const resident = server.storage.getResident(residentId);
  assert.equal(resident.name, 'Portable Jarvis');
  assert.equal(resident.status, 'deactivated');
  assert.deepEqual(resident.state, { personality: 'curious' });
  assert.equal(server.storage.getDatabase().prepare(
    'SELECT runtime_info FROM residents WHERE id = ?',
  ).get(residentId).runtime_info, null);
});

test('corrupt portable package is rejected before destination writes', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const { packageBytes } = await createResidentPackage(t);
  const corruptPackage = Buffer.from(packageBytes);
  corruptPackage[40] ^= 0xff;
  const response = await fetch(baseUrl + '/api/v1/resident-import/package/import', {
    method: 'POST',
    headers: packageImportHeaders(importPlan),
    body: corruptPackage,
  });
  assert.equal(response.status, 422);
  const result = await response.json();
  assert.equal(result.success, false);
  assert.ok(result.code);
  assert.equal(server.storage.listResidents({ page: 1, perPage: 200 }).data.length, 0);
});


test('portable resident export is owner-only and returns a redacted ZIP attachment', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  server.storage.createResident({
    id: 'export-resident-a',
    name: 'Export Jarvis',
    system_prompt: 'Preserve the important context.',
    state: {
      personality: 'curious',
      runtime_id: 'must-not-export',
      api_key: 'must-not-export',
    },
  });

  const endpoint = baseUrl + '/api/v1/resident-export/package';
  const unauthorized = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resident_ids: ['export-resident-a'] }),
  });
  assert.equal(unauthorized.status, 401);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ resident_ids: ['export-resident-a'] }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /application\\/zip/i);
  assert.match(response.headers.get('content-disposition') || '', /house-residents-export[.]house[.]zip/);
  const packageBytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.headers.get('content-length'), String(packageBytes.length));
  const packageData = readResidentExportPackage(packageBytes);
  assert.equal(packageData.package_sha256, response.headers.get('x-house-package-sha256'));
  assert.deepEqual(packageData.manifest.residents.map(item => item.id), ['export-resident-a']);
  const resident = packageData.manifest.collections.identity.residents[0];
  assert.deepEqual(JSON.parse(resident.state), { personality: 'curious' });
});
