import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createOwnerPrincipal, createOwnerParticipantPrincipal, createResidentPrincipal } from '../src/security/authorization.js';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const localRecords = [];
  const centralRecords = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const source = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 0 ? source : deflateRawSync(source);
    const crc = crc32(source);
    const flags = 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(source.length, 22);
    local.writeUInt16LE(name.length, 26);
    localRecords.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(source.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralRecords.push(central, name);
    localOffset += local.length + name.length + compressed.length;
  }
  const localBytes = Buffer.concat(localRecords);
  const centralBytes = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, end]);
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const body = Buffer.concat([name, data]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), data.length + 8);
  return chunk;
}

function samplePng(red = 25) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.from([0, red, 0, 0, 255]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sampleEpub() {
  const packageDocument = '<package version="3.0"><metadata/><manifest>' +
    '<item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/>' +
    '<item id="chapter" href="Text/chapter.xhtml" media-type="application/xhtml+xml"/>' +
    '</manifest><spine><itemref idref="chapter"/></spine></package>';
  return makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' },
    { name: 'OEBPS/package.opf', data: packageDocument },
    { name: 'OEBPS/Text/chapter.xhtml', data: '<html><body><h1>The Quiet Orbit</h1><p>Stars and silence.</p></body></html>' },
    { name: 'OEBPS/Images/cover.png', data: samplePng() },
  ]);
}

async function startServer(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'house-reading-room-http-'));
  const server = new HouseServer({ dataDir, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForReadingRoomTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { server, baseUrl, dataDir };
}

function createUser(server, loginName) {
  const user = server.storage.createHouseUser({ login_name: loginName, display_name: loginName });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: user.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
  });
  return { user, key: credential.key };
}

function createResident(server, id, name) {
  const resident = server.storage.createResident({
    id, name, system_prompt: 'Test reader resident', state: {},
  });
  return resident;
}

async function request(baseUrl, path, { method = 'GET', key, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['X-API-Key'] = key;
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test('resident Reading Room HTTP API enforces both user grants and explicit reader capability', async t => {
  const { server, baseUrl } = await startServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-reading-room-source-'));
  const root = join(fixtures, 'collection');
  await mkdir(root, { recursive: true });
  const txtPath = join(root, 'Quiet Orbit.txt');
  const epubPath = join(root, 'A Voyage.epub');
  const txt = 'A quiet orbit 🚀 begins. The stars remain distant.';
  await writeFile(txtPath, txt, 'utf8');
  await writeFile(epubPath, sampleEpub());
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  const scan = await server.libraryService.scan();
  assert.equal(scan.summary.txt, 1);
  assert.equal(scan.summary.epub, 1);
  const items = server.storage.listLibraryItems(root, { limit: 10 });
  const txtItem = items.find(item => item.format === 'txt');
  const epubItem = items.find(item => item.format === 'epub');

  const residentOne = createResident(server, '00000000-0000-4000-8000-000000000091', 'Reader One');
  const residentTwo = createResident(server, '00000000-0000-4000-8000-000000000092', 'Reader Two');
  const permittedUser = createUser(server, 'reading-room-permitted');
  const capabilityOnlyUser = createUser(server, 'reading-room-capability-only');
  const noCapabilityUser = createUser(server, 'reading-room-no-capability');

  server.storage.grantHouseUserResidentAccess(permittedUser.user.id, residentOne.id);
  server.storage.grantHouseUserResidentAccess(noCapabilityUser.user.id, residentOne.id);
  server.storage.setResidentCapabilityEnabled(residentOne.id, 'house_library_reader', true);
  server.storage.setResidentCapabilityEnabled(residentTwo.id, 'house_library_reader', true);

  const rootPath = `residents/${residentOne.id}/reading-room`;
  assert.equal((await request(baseUrl, rootPath)).status, 401);
  const ownerCanBrowseAsParticipant = await request(baseUrl, rootPath, { key: TEST_OWNER_API_KEY });
  assert.equal(ownerCanBrowseAsParticipant.status, 200);
  assert.equal(ownerCanBrowseAsParticipant.body.success, true);
  assert.equal(ownerCanBrowseAsParticipant.body.data.summary.present, 2);
  assert.ok(ownerCanBrowseAsParticipant.body.data.items.some(item => item.id === txtItem.id));
  assert.ok(!JSON.stringify(ownerCanBrowseAsParticipant.body).includes(root));

  const ownerParticipantLibraries = await request(
    baseUrl, 'participant/reading-room/residents', { key: TEST_OWNER_API_KEY },
  );
  assert.equal(ownerParticipantLibraries.status, 200);
  assert.deepEqual(
    ownerParticipantLibraries.body.data.map(item => item.id).sort(),
    [residentOne.id, residentTwo.id].sort(),
  );
  assert.ok(!JSON.stringify(ownerParticipantLibraries.body).includes('PRIVATE_'));

  // The Admin principal and residents remain excluded; only the linked human
  // participant gets the Reader-only catalog/text surface.
  const ownerDenied = await server.api.getLibraryReadingRoom(residentOne.id, createOwnerPrincipal());
  assert.equal(ownerDenied.success, false);
  assert.equal(ownerDenied.code, 'LIBRARY_READER_USER_REQUIRED');
  const ownerParticipant = createOwnerParticipantPrincipal();
  const ownerParticipantCatalog = await server.api.getLibraryReadingRoom(residentOne.id, ownerParticipant);
  assert.equal(ownerParticipantCatalog.success, true);
  const residentDenied = await server.api.getLibraryReadingRoom(
    residentOne.id, createResidentPrincipal(residentOne.id),
  );
  assert.equal(residentDenied.success, false);
  assert.equal(residentDenied.code, 'LIBRARY_READER_USER_REQUIRED');

  const ownerParticipantProgress = await server.api.getLibraryReadingRoomProgress(residentOne.id, ownerParticipant);
  assert.equal(ownerParticipantProgress.success, true);
  assert.deepEqual(ownerParticipantProgress.data, []);
  const ownerParticipantProgressWrite = await server.api.saveLibraryReadingRoomProgress(
    residentOne.id, { item_id: txtItem.id, position: 99 }, ownerParticipant,
  );
  assert.equal(ownerParticipantProgressWrite.success, true);
  assert.equal(ownerParticipantProgressWrite.data.user_id, 'house-owner');
  assert.equal(ownerParticipantProgressWrite.data.position, 99);
  const ownerParticipantBookmarks = await server.api.getLibraryReadingRoomBookmarks(residentOne.id, ownerParticipant);
  assert.equal(ownerParticipantBookmarks.success, true);
  assert.deepEqual(ownerParticipantBookmarks.data, []);
  const ownerParticipantBookmarkWrite = await server.api.saveLibraryReadingRoomBookmark(
    residentOne.id, txtItem.id, { position: 99, label: 'Owner participant place' }, ownerParticipant,
  );
  assert.equal(ownerParticipantBookmarkWrite.success, true);
  const ownerParticipantBookmarksAfterSave = await server.api.getLibraryReadingRoomBookmarks(
    residentOne.id, ownerParticipant, { item_id: txtItem.id },
  );
  assert.equal(ownerParticipantBookmarksAfterSave.success, true);
  assert.equal(ownerParticipantBookmarksAfterSave.data.length, 1);
  assert.equal(ownerParticipantBookmarksAfterSave.data[0].position, 99);
  const ownerParticipantBookmarkDelete = await server.api.deleteLibraryReadingRoomBookmark(
    residentOne.id, 'not-a-bookmark', ownerParticipant,
  );
  assert.equal(ownerParticipantBookmarkDelete.success, true);
  assert.equal(ownerParticipantBookmarkDelete.data.deleted, false);

  const missingResidentGrant = await request(
    baseUrl, `residents/${residentTwo.id}/reading-room`, { key: capabilityOnlyUser.key },
  );
  assert.equal(missingResidentGrant.status, 403);
  assert.equal(missingResidentGrant.body.code, 'RESIDENT_ACCESS_REQUIRED');

  server.storage.setResidentCapabilityEnabled(residentOne.id, 'house_library_reader', false);
  const missingCapability = await request(baseUrl, rootPath, { key: noCapabilityUser.key });
  assert.equal(missingCapability.status, 403);
  assert.equal(missingCapability.body.code, 'LIBRARY_READER_CAPABILITY_REQUIRED');
  const ownerMissingCapability = await request(baseUrl, rootPath, { key: TEST_OWNER_API_KEY });
  assert.equal(ownerMissingCapability.status, 403);
  assert.equal(ownerMissingCapability.body.code, 'LIBRARY_READER_CAPABILITY_REQUIRED');
  const librariesAfterRevocation = await request(
    baseUrl, 'participant/reading-room/residents', { key: TEST_OWNER_API_KEY },
  );
  assert.deepEqual(librariesAfterRevocation.body.data.map(item => item.id), [residentTwo.id]);
  server.storage.setResidentCapabilityEnabled(residentOne.id, 'house_library_reader', true);

  const catalogue = await request(baseUrl, rootPath, { key: permittedUser.key });
  assert.equal(catalogue.status, 200);
  assert.equal(catalogue.body.success, true);
  assert.equal(catalogue.body.data.summary.present, 2);
  assert.ok(catalogue.body.data.items.some(item => item.id === txtItem.id));
  assert.ok(catalogue.body.data.items.every(item => !Object.hasOwn(item, 'source_relative_path')));
  assert.ok(!JSON.stringify(catalogue.body).includes(root));

  const search = await request(baseUrl, rootPath + '/search?q=Quiet', { key: permittedUser.key });
  assert.equal(search.status, 200);
  assert.equal(search.body.data.total, 1);
  assert.equal(search.body.data.items[0].id, txtItem.id);

  const textChunk = await request(
    baseUrl, `${rootPath}/items/${txtItem.id}/content?offset=0&limit=5`, { key: permittedUser.key },
  );
  assert.equal(textChunk.status, 200);
  assert.equal(textChunk.body.data.text, [...txt].slice(0, 5).join(''));
  assert.equal(textChunk.body.data.next_offset, 5);
  assert.equal(textChunk.body.data.content_trust, 'untrusted_library_text');

  const chapters = await request(
    baseUrl, `${rootPath}/items/${epubItem.id}/chapters`, { key: permittedUser.key },
  );
  assert.equal(chapters.status, 200);
  assert.deepEqual(chapters.body.data.chapters.map(chapter => chapter.title), ['The Quiet Orbit']);

  const coverResponse = await fetch(
    baseUrl + '/api/v1/' + rootPath + `/items/${epubItem.id}/cover`,
    { headers: { 'X-API-Key': permittedUser.key } },
  );
  assert.equal(coverResponse.status, 200);
  assert.equal(coverResponse.headers.get('content-type'), 'image/png');
  assert.equal(coverResponse.headers.get('x-content-type-options'), 'nosniff');
  const coverEtag = coverResponse.headers.get('etag');
  assert.ok(coverEtag);
  const coverBytes = Buffer.from(await coverResponse.arrayBuffer());
  assert.deepEqual(coverBytes, samplePng());
  const conditionalCover = await fetch(
    baseUrl + '/api/v1/' + rootPath + `/items/${epubItem.id}/cover`,
    { headers: { 'X-API-Key': permittedUser.key, 'If-None-Match': coverEtag } },
  );
  assert.equal(conditionalCover.status, 304);
  assert.equal((await conditionalCover.arrayBuffer()).byteLength, 0);

  const progressWrite = await request(baseUrl, rootPath + '/progress', {
    method: 'PUT',
    key: permittedUser.key,
    body: { item_id: txtItem.id, position: 13 },
  });
  assert.equal(progressWrite.status, 200);
  assert.equal(progressWrite.body.data.position, 13);
  const progressRead = await request(
    baseUrl, rootPath + `/progress?item_id=${encodeURIComponent(txtItem.id)}`, { key: permittedUser.key },
  );
  assert.equal(progressRead.status, 200);
  assert.equal(progressRead.body.data.position, 13);

  const bookmarkWrite = await request(
    baseUrl, `${rootPath}/items/${txtItem.id}/bookmarks`, {
      method: 'POST',
      key: permittedUser.key,
      body: { position: 13, label: 'First launch' },
    },
  );
  assert.equal(bookmarkWrite.status, 200);
  const bookmarkId = bookmarkWrite.body.data.id;

  // The linked owner participant reads and saves state under house-owner,
  // without seeing or deleting another human's progress or bookmarks.
  for (const route of [
    { path: rootPath + '/search?q=Quiet' },
    { path: rootPath + '/items/' + txtItem.id + '/content?offset=0&limit=5' },
    { path: rootPath + '/items/' + epubItem.id + '/chapters' },
  ]) {
    const allowed = await request(baseUrl, route.path, { key: TEST_OWNER_API_KEY });
    assert.equal(allowed.status, 200, route.path);
  }
  const participantCover = await fetch(
    baseUrl + '/api/v1/' + rootPath + '/items/' + epubItem.id + '/cover',
    { headers: { 'X-API-Key': TEST_OWNER_API_KEY } },
  );
  assert.equal(participantCover.status, 200);
  assert.equal(participantCover.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await participantCover.arrayBuffer()), samplePng());

  const participantProgress = await request(baseUrl, rootPath + '/progress', { key: TEST_OWNER_API_KEY });
  assert.equal(participantProgress.status, 200);
  assert.equal(participantProgress.body.data.length, 1);
  assert.equal(participantProgress.body.data[0].position, 99);
  const participantItemProgress = await request(
    baseUrl, rootPath + '/progress?item_id=' + encodeURIComponent(txtItem.id), { key: TEST_OWNER_API_KEY },
  );
  assert.equal(participantItemProgress.status, 200);
  assert.equal(participantItemProgress.body.data.user_id, 'house-owner');
  assert.equal(participantItemProgress.body.data.position, 99);
  const participantProgressWrite = await request(baseUrl, rootPath + '/progress', {
    method: 'PUT', key: TEST_OWNER_API_KEY, body: { item_id: txtItem.id, position: 99 },
  });
  assert.equal(participantProgressWrite.status, 200);
  assert.equal(participantProgressWrite.body.data.user_id, 'house-owner');
  assert.equal(participantProgressWrite.body.data.position, 99);

  const participantBookmarks = await request(baseUrl, rootPath + '/bookmarks', { key: TEST_OWNER_API_KEY });
  assert.equal(participantBookmarks.status, 200);
  assert.equal(participantBookmarks.body.data.length, 1);
  assert.equal(participantBookmarks.body.data[0].position, 99);
  assert.equal(participantBookmarks.body.data[0].label, 'Owner participant place');
  const participantBookmarkWrite = await request(
    baseUrl, rootPath + '/items/' + txtItem.id + '/bookmarks', {
      method: 'POST', key: TEST_OWNER_API_KEY, body: { position: 99, label: 'Owner participant place' },
    },
  );
  assert.equal(participantBookmarkWrite.status, 200);
  const participantBookmarksAfterSave = await request(
    baseUrl, rootPath + '/bookmarks?item_id=' + encodeURIComponent(txtItem.id), { key: TEST_OWNER_API_KEY },
  );
  assert.equal(participantBookmarksAfterSave.status, 200);
  assert.equal(participantBookmarksAfterSave.body.data.length, 1);
  assert.equal(participantBookmarksAfterSave.body.data[0].position, 99);

  const cannotDeleteUserBookmark = await request(baseUrl, rootPath + '/bookmarks/' + bookmarkId, {
    method: 'DELETE', key: TEST_OWNER_API_KEY,
  });
  assert.equal(cannotDeleteUserBookmark.status, 200);
  assert.equal(cannotDeleteUserBookmark.body.data.deleted, false);
  const bookmarkList = await request(baseUrl, rootPath + '/bookmarks', { key: permittedUser.key });
  assert.equal(bookmarkList.status, 200);
  assert.equal(bookmarkList.body.data.length, 1);
  assert.equal(bookmarkList.body.data[0].label, 'First launch');

  // A different resident's granted user sees only that resident's empty state.
  server.storage.grantHouseUserResidentAccess(capabilityOnlyUser.user.id, residentTwo.id);
  const otherProgress = await request(
    baseUrl, `residents/${residentTwo.id}/reading-room/progress`, { key: capabilityOnlyUser.key },
  );
  assert.equal(otherProgress.status, 200);
  assert.deepEqual(otherProgress.body.data, []);
  const otherBookmarks = await request(
    baseUrl, `residents/${residentTwo.id}/reading-room/bookmarks`, { key: capabilityOnlyUser.key },
  );
  assert.equal(otherBookmarks.status, 200);
  assert.deepEqual(otherBookmarks.body.data, []);

  const deleteBookmark = await request(
    baseUrl, `${rootPath}/bookmarks/${bookmarkId}`, { method: 'DELETE', key: permittedUser.key },
  );
  assert.equal(deleteBookmark.status, 200);
  assert.equal(deleteBookmark.body.data.deleted, true);

  // Current grants are rechecked for every request, not cached in the session.
  server.storage.setResidentCapabilityEnabled(residentOne.id, 'house_library_reader', false);
  const revokedCapability = await request(baseUrl, rootPath, { key: permittedUser.key });
  assert.equal(revokedCapability.status, 403);
  assert.equal(revokedCapability.body.code, 'LIBRARY_READER_CAPABILITY_REQUIRED');
  server.storage.setResidentCapabilityEnabled(residentOne.id, 'house_library_reader', true);
  server.storage.revokeHouseUserResidentAccess(permittedUser.user.id, residentOne.id);
  const revokedUserGrant = await request(baseUrl, rootPath, { key: permittedUser.key });
  assert.equal(revokedUserGrant.status, 403);
  assert.equal(revokedUserGrant.body.code, 'RESIDENT_ACCESS_REQUIRED');
});


test('Reading Room HTTP API paginates shelf pages independently from book pages', async t => {
  const { server, baseUrl } = await startServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-reading-room-shelf-pages-'));
  const root = join(fixtures, 'collection');
  await mkdir(root, { recursive: true });
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  for (let index = 0; index < 5; index += 1) {
    const shelf = join(root, 'Shelf ' + String(index).padStart(2, '0'));
    await mkdir(shelf, { recursive: true });
    await writeFile(join(shelf, 'Book.txt'), 'A small book. ' + index, 'utf8');
  }

  await server.libraryService.configureSource({ path: root });
  await server.libraryService.scan();
  const resident = createResident(server, '00000000-0000-4000-8000-000000000093', 'Shelf Reader');
  const user = createUser(server, 'reading-room-shelf-pages');
  server.storage.grantHouseUserResidentAccess(user.user.id, resident.id);
  server.storage.setResidentCapabilityEnabled(resident.id, 'house_library_reader', true);

  const path = 'residents/' + resident.id + '/reading-room';
  const firstPage = await request(
    baseUrl, path + '?limit=1&offset=0&shelf_limit=2&shelf_offset=0', { key: user.key },
  );
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.data.items.length, 1);
  assert.equal(firstPage.body.data.shelves.length, 2);
  assert.equal(firstPage.body.data.shelf_total, 5);
  assert.equal(firstPage.body.data.shelf_offset, 0);
  assert.equal(firstPage.body.data.shelf_has_more, true);

  const nextShelfPage = await request(
    baseUrl, path + '?limit=1&offset=0&shelf_limit=2&shelf_offset=2', { key: user.key },
  );
  assert.equal(nextShelfPage.status, 200);
  assert.equal(nextShelfPage.body.data.items.length, 1, 'book pagination remains independent');
  assert.equal(nextShelfPage.body.data.shelves.length, 2);
  assert.equal(nextShelfPage.body.data.shelf_offset, 2);
  assert.equal(nextShelfPage.body.data.shelf_has_more, true);

  const finalShelfPage = await request(
    baseUrl, path + '?limit=1&offset=0&shelf_limit=2&shelf_offset=4', { key: user.key },
  );
  assert.equal(finalShelfPage.status, 200);
  assert.equal(finalShelfPage.body.data.shelves.length, 1);
  assert.equal(finalShelfPage.body.data.shelf_has_more, false);
});
