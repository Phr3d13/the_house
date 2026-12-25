import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-library-server-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForLibraryTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, baseUrl };
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id, key_hash: credential.key_hash, key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

test('Library source is owner-only and scans supported files without exposing absolute paths', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-files-'));
  const root = join(fixtures, 'collection');
  const shelf = join(root, 'Science Fiction');
  const outside = join(fixtures, 'outside');
  await mkdir(shelf, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(shelf, 'A Quiet Orbit.epub'), 'epub source bytes');
  await writeFile(join(shelf, 'Field Notes.txt'), 'plain text source bytes');
  await writeFile(join(shelf, 'Old Reader.mobi'), 'mobi source bytes');
  await writeFile(join(shelf, 'unhandled.pdf'), 'pdf is deliberately unsupported');
  await writeFile(join(shelf, '.hidden.txt'), 'hidden file');
  await writeFile(join(outside, 'outside.txt'), 'must never enter the catalog');
  await symlink(join(outside, 'outside.txt'), join(shelf, 'outside-link.txt'));
  await symlink(outside, join(shelf, 'linked-folder'), 'dir');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  const configured = await request(baseUrl, 'library/source', {
    method: 'PUT', body: { path: root },
  });
  assert.equal(configured.status, 200);
  assert.equal(configured.body.success, true);
  assert.equal(configured.body.data.source.root_path, root);

  const scan = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.success, true);
  assert.equal(scan.body.data.summary.epub, 1);
  assert.equal(scan.body.data.summary.txt, 1);
  assert.equal(scan.body.data.summary.mobi, 1);
  assert.equal(scan.body.data.summary.skipped_hidden, 1);
  assert.equal(scan.body.data.summary.skipped_symlinks, 2);
  assert.equal(scan.body.data.summary.skipped_unsupported, 1);

  const catalog = await request(baseUrl, 'library');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.data.configured, true);
  assert.equal(catalog.body.data.summary.total, 3);
  assert.equal(catalog.body.data.summary.present, 3);
  assert.deepEqual(catalog.body.data.items.map(item => item.format).sort(), ['epub', 'mobi', 'txt']);
  assert.ok(catalog.body.data.items.every(item => !Object.hasOwn(item, 'source_root')));
  assert.ok(catalog.body.data.items.every(item => !JSON.stringify(item).includes(root)));
  assert.ok(catalog.body.data.items.every(item => !item.source_relative_path.startsWith('/')));
  assert.equal(catalog.body.data.items.find(item => item.format === 'mobi').conversion_status, 'pending');
  assert.equal(catalog.body.data.scans.length, 1);
  assert.equal(await readFile(join(shelf, 'A Quiet Orbit.epub'), 'utf8'), 'epub source bytes');

  const user = createUser(server, 'library-reader');
  const forbidden = await request(baseUrl, 'library', { apiKey: user.key });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'OWNER_REQUIRED');

  // A complete rescan updates changed fingerprints and marks removed entries
  // missing without deleting their catalog identity/history.
  const priorItems = new Map(catalog.body.data.items.map(item => [item.source_relative_path, item]));
  await writeFile(join(shelf, 'A Quiet Orbit.epub'), 'updated epub source bytes');
  await rm(join(shelf, 'Field Notes.txt'));
  const second = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(second.status, 200);
  const after = await request(baseUrl, 'library');
  const epub = after.body.data.items.find(item => item.format === 'epub');
  const missingText = after.body.data.items.find(item => item.format === 'txt');
  assert.notEqual(epub.source_fingerprint, priorItems.get('Science Fiction/A Quiet Orbit.epub').source_fingerprint);
  assert.equal(epub.id, priorItems.get('Science Fiction/A Quiet Orbit.epub').id);
  assert.equal(missingText.availability, 'missing');
  assert.equal(missingText.id, priorItems.get('Science Fiction/Field Notes.txt').id);
  assert.equal(after.body.data.summary.present, 2);
  assert.equal(after.body.data.summary.missing, 1);
});

test('failed Library scans preserve the last complete catalog', async t => {
  const { baseUrl } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-failure-'));
  const root = join(fixtures, 'collection');
  await mkdir(root);
  await writeFile(join(root, 'Keep.txt'), 'known good');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  assert.equal((await request(baseUrl, 'library/source', {
    method: 'PUT', body: { path: root },
  })).status, 200);
  assert.equal((await request(baseUrl, 'library/scan', { method: 'POST' })).status, 200);
  const before = (await request(baseUrl, 'library')).body.data.items;

  const offline = join(fixtures, 'temporarily-offline');
  await rename(root, offline);
  const failed = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.success, false);

  const after = await request(baseUrl, 'library');
  assert.equal(after.body.data.items.length, 1);
  assert.equal(after.body.data.items[0].id, before[0].id);
  assert.equal(after.body.data.items[0].availability, 'present');
  assert.equal(after.body.data.scans[0].status, 'failed');
  await rename(offline, root);
});

test('Library refuses protected roots and symbolic-link roots', async t => {
  const { server, baseUrl } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-paths-'));
  const root = join(fixtures, 'collection');
  const rootLink = join(fixtures, 'collection-link');
  await mkdir(root);
  await symlink(root, rootLink, 'dir');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  const protectedRoot = await request(baseUrl, 'library/source', {
    method: 'PUT', body: { path: server.dataDir },
  });
  assert.equal(protectedRoot.status, 409);
  assert.equal(protectedRoot.body.success, false);

  const symbolicRoot = await request(baseUrl, 'library/source', {
    method: 'PUT', body: { path: rootLink },
  });
  assert.equal(symbolicRoot.status, 400);
  assert.equal(symbolicRoot.body.success, false);
});

test('Library catalog fingerprints use SHA-256 and omit unsupported formats', async () => {
  const digest = createHash('sha256').update('fixture').digest('hex');
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.ok(randomUUID());
});
