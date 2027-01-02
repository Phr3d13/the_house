import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';
import { createOwnerParticipantPrincipal, createUserPrincipal } from '../src/security/authorization.js';
import { MAX_LIBRARY_SCAN_ENTRIES, MAX_LIBRARY_SCAN_ITEMS } from '../src/library/limits.js';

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
  assert.equal(scan.body.data.summary.epub_metadata_unavailable, 1);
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
  assert.equal(Object.hasOwn(forbidden.body, 'data'), false);

  // A complete rescan updates changed fingerprints and marks removed entries
  // missing without deleting their catalog identity/history.
  const priorItems = new Map(catalog.body.data.items.map(item => [item.source_relative_path, item]));
  await writeFile(join(shelf, 'A Quiet Orbit.epub'), 'updated epub source bytes');
  await rm(join(shelf, 'Field Notes.txt'));

  // Match Calibre's author/book directory layout and sidecar files. A newly
  // copied book must be discovered and inserted by a later scan.
  const addedBookDirectory = join(root, 'Additional Author', 'Additional Book');
  await mkdir(addedBookDirectory, { recursive: true });
  await writeFile(join(addedBookDirectory, 'Additional Book.epub'), 'additional epub source bytes');
  await writeFile(join(addedBookDirectory, 'metadata.opf'), '<package/>');
  await writeFile(join(addedBookDirectory, 'cover.jpg'), 'cover bytes');

  const second = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(second.status, 200);
  const after = await request(baseUrl, 'library');
  const epub = after.body.data.items.find(item =>
    item.source_relative_path === 'Science Fiction/A Quiet Orbit.epub');
  const missingText = after.body.data.items.find(item =>
    item.source_relative_path === 'Science Fiction/Field Notes.txt');
  assert.notEqual(epub.source_fingerprint, priorItems.get('Science Fiction/A Quiet Orbit.epub').source_fingerprint);
  assert.equal(epub.id, priorItems.get('Science Fiction/A Quiet Orbit.epub').id);
  assert.equal(missingText.availability, 'missing');
  assert.equal(missingText.id, priorItems.get('Science Fiction/Field Notes.txt').id);
  const addedBook = after.body.data.items.find(item =>
    item.source_relative_path === 'Additional Author/Additional Book/Additional Book.epub');
  assert.ok(addedBook);
  assert.equal(addedBook.availability, 'present');
  assert.equal(second.body.data.summary.epub, 2);
  assert.equal(after.body.data.summary.present, 3);
  assert.equal(after.body.data.summary.missing, 1);
});

test('Library scan bounds accommodate large Calibre collections while retaining hard caps', async t => {
  const { server } = await startIsolatedServer(t);
  assert.equal(server.libraryService.maxEntries, MAX_LIBRARY_SCAN_ENTRIES);
  assert.ok(MAX_LIBRARY_SCAN_ENTRIES >= 500_000);
  assert.ok(MAX_LIBRARY_SCAN_ITEMS >= 250_000);

  const scanRecord = {
    source_root: '/tmp/library-capacity-test',
    status: 'completed',
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    summary: {},
  };

  // A batch above the former 50,000-item ceiling now reaches item validation
  // instead of being rejected by the scan-record length guard.
  assert.throws(
    () => server.storage.recordLibraryScan({
      ...scanRecord,
      id: 'library-over-legacy-item-limit',
      items: new Array(50_001).fill(null),
    }),
    /Library catalog item is invalid/,
  );

  // The larger catalog publication limit remains explicitly bounded.
  assert.throws(
    () => server.storage.recordLibraryScan({
      ...scanRecord,
      id: 'library-over-current-item-limit',
      items: new Array(MAX_LIBRARY_SCAN_ITEMS + 1),
    }),
    /Library scan record is invalid/,
  );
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
  assert.ok(after.body.data.scans.some(scan => scan.status === 'failed'));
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

test('Librarian catalogue curation changes only House metadata and keeps an immutable audit trail', async t => {
  const { server } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-curation-'));
  const root = join(fixtures, 'collection');
  const sourceShelf = join(root, 'Unsorted');
  await mkdir(sourceShelf, { recursive: true });
  await writeFile(join(sourceShelf, 'Untitled One.epub'), 'identical source payload');
  await writeFile(join(sourceShelf, 'Untitled Copy.epub'), 'identical source payload');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  const scanned = await server.libraryService.scan();
  assert.equal(scanned.summary.epub, 2);
  server.storage.recordLibraryScan({
    id: 'failed-scan-with-host-path',
    source_root: root,
    status: 'failed',
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    items: [],
    summary: {},
    error: root + '/unreadable.epub: permission denied',
  });
  const overview = server.libraryService.getLibrarianOverview();
  assert.equal(overview.summary.present, 2);
  assert.deepEqual(overview.shelves, [{ name: 'Unsorted', present_count: 2 }]);
  assert.ok(!Object.hasOwn(overview, 'source'));
  assert.ok(!JSON.stringify(overview).includes(root));
  assert.ok(overview.recent_scans.every(scan => !Object.hasOwn(scan, 'error')));

  const initial = server.storage.listLibraryItems(root, { limit: 10 });
  assert.equal(initial.length, 2);
  const target = initial[0];
  const duplicates = server.libraryService.findDuplicates();
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].item_count, 2);

  const edited = server.libraryService.updateMetadata({
    itemId: target.id,
    updates: {
      title: 'A Curated Title',
      creator: 'A. Writer',
      language: 'en',
      identifiers: ['ISBN:9780000000000'],
    },
    actorId: 'resident-librarian',
  });
  assert.equal(edited.title, 'A Curated Title');
  assert.equal(edited.creator, 'A. Writer');
  assert.equal(edited.metadata_origin, 'owner');
  assert.equal(edited.metadata_provenance.actor_kind, 'resident');
  assert.equal(edited.metadata_provenance.actor_id, 'resident-librarian');
  assert.deepEqual(edited.identifiers, ['ISBN:9780000000000']);

  const shelved = server.libraryService.curateShelf({
    itemId: target.id,
    shelf: 'Recommended Reads',
    actorId: 'resident-librarian',
  });
  assert.equal(shelved.curated_shelf, 'Recommended Reads');
  const shelfPage = server.storage.listLibraryShelves(root);
  assert.deepEqual(shelfPage.shelves, [
    { name: 'Recommended Reads', present_count: 1 },
    { name: 'Unsorted', present_count: 1 },
  ]);
  assert.equal(shelfPage.total, 2);
  assert.equal(shelfPage.has_more, false);
  const search = server.libraryService.searchCatalog({ query: 'curated title' });
  assert.equal(search.total, 1);
  assert.equal(search.items[0].id, target.id);
  assert.deepEqual(search.items[0].identifiers, ['ISBN:9780000000000']);
  assert.equal(Object.hasOwn(search.items[0], 'metadata_provenance'), false,
    'full field-level provenance remains on exact-item inspect, not repeated in search pages');
  const inspected = server.libraryService.inspectCatalogItem(target.id);
  assert.equal(inspected.metadata_history.length, 2);
  assert.deepEqual(
    inspected.metadata_history.map(item => item.event_type).sort(),
    ['metadata_updated', 'shelf_curated'],
  );

  assert.equal(await readFile(join(sourceShelf, 'Untitled One.epub'), 'utf8'), 'identical source payload');
  assert.equal(await readFile(join(sourceShelf, 'Untitled Copy.epub'), 'utf8'), 'identical source payload');
  const eventId = inspected.metadata_history[0].id;
  assert.throws(
    () => server.storage.db.prepare(
      'UPDATE house_library_metadata_events SET actor_id = ? WHERE id = ?',
    ).run('tampered', eventId),
    /immutable/i,
  );
  assert.throws(
    () => server.storage.db.prepare(
      'DELETE FROM house_library_metadata_events WHERE id = ?',
    ).run(eventId),
    /immutable/i,
  );
});

test('Reading Room supports bounded TXT reading and resident-private progress and bookmarks', async t => {
  const { server } = await startIsolatedServer(t);
  const progressColumns = server.storage.db.prepare(
    'PRAGMA table_info(house_library_reading_progress)',
  ).all().map(column => column.name);
  for (const column of ['status', 'source_fingerprint', 'reached_end_at', 'completed_at']) {
    assert.ok(progressColumns.includes(column), `Reader lifecycle migration must add ${column}`);
  }
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-reader-'));
  const root = join(fixtures, 'collection');
  const shelf = join(root, 'Astronomy');
  const sourceText = 'A quiet orbit 🚀 begins. The stars remain distant.';
  await mkdir(shelf, { recursive: true });
  const sourcePath = join(shelf, 'Quiet Orbit.txt');
  await writeFile(sourcePath, sourceText, 'utf8');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  const scan = await server.libraryService.scan();
  assert.equal(scan.summary.txt, 1);
  const item = server.storage.listLibraryItems(root, { limit: 10 })[0];
  assert.deepEqual(
    server.storage.findLibraryItemsByTitleTerms(root, { terms: ['quiet', 'orbit'] })
      .map(candidate => candidate.id),
    [item.id],
  );

  const overview = server.libraryService.getReaderOverview({ limit: 10 });
  assert.equal(overview.summary.present, 1);
  assert.equal(overview.items.length, 1);
  assert.equal(overview.items[0].shelf, 'Astronomy');
  assert.ok(!Object.hasOwn(overview.items[0], 'source_relative_path'));
  assert.ok(!JSON.stringify(overview).includes(root));

  const first = await server.libraryService.readTextItem({ itemId: item.id, limit: 5 });
  assert.equal(first.text, Array.from(sourceText).slice(0, 5).join(''));
  assert.equal(first.offset, 0);
  assert.equal(first.next_offset, 5);
  assert.equal(first.done, false);
  assert.equal(first.content_trust, 'untrusted_library_text');
  const second = await server.libraryService.readTextItem({
    itemId: item.id, offset: first.next_offset, limit: 10,
  });
  assert.equal(second.text, Array.from(sourceText).slice(5, 15).join(''));

  const readerOne = server.storage.createResident({
    id: 'library-reader-private-one',
    name: 'Reader One',
    system_prompt: 'Test resident',
    state: {},
  });
  const readerTwo = server.storage.createResident({
    id: 'library-reader-private-two',
    name: 'Reader Two',
    system_prompt: 'Test resident',
    state: {},
  });

  server.libraryService.saveReaderProgress(readerOne.id, item.id, first.next_offset);
  assert.equal(server.libraryService.getReaderProgress(readerOne.id, item.id).position, 5);
  const earlyCompletion = server.libraryService.markReaderCompleted(readerTwo.id, item.id);
  assert.equal(earlyCompletion.status, 'completed');
  assert.equal(earlyCompletion.position, 0);
  assert.equal(earlyCompletion.reached_end_at, null);
  assert.ok(earlyCompletion.completed_at);
  const completedReaderReachesEnd = await server.libraryService.readTextItem({
    itemId: item.id, residentId: readerTwo.id, offset: 0, limit: 100,
  });
  assert.equal(completedReaderReachesEnd.reading_progress.status, 'completed');
  assert.ok(server.libraryService.getReaderProgress(readerTwo.id, item.id).reached_end_at);

  let readEffectsStarted = 0;
  const automaticRead = await server.libraryService.readTextItem({
    itemId: item.id, residentId: readerOne.id, offset: first.next_offset, limit: 10,
    onProgressPersist: () => { readEffectsStarted += 1; },
  });
  assert.equal(readEffectsStarted, 1);
  assert.equal(automaticRead.reading_progress.position, 15);
  assert.equal(automaticRead.reading_progress.status, 'in_progress');
  const finalRead = await server.libraryService.readTextItem({
    itemId: item.id, residentId: readerOne.id,
    offset: automaticRead.next_offset, limit: 100,
  });
  assert.equal(finalRead.done, true);
  assert.equal(finalRead.reading_progress.position, Array.from(sourceText).length);
  assert.equal(finalRead.reading_progress.status, 'reached_end');
  const completed = server.libraryService.markReaderCompleted(readerOne.id, item.id);
  assert.equal(completed.status, 'completed');
  assert.ok(completed.completed_at);

  // Simulate a Library scan updating the source identity for this stable item.
  server.storage.db.prepare(
    'UPDATE house_library_items SET source_fingerprint = ? WHERE id = ?',
  ).run('f'.repeat(64), item.id);
  const changedEditionProgress = server.libraryService.getReaderProgress(readerOne.id, item.id);
  assert.equal(changedEditionProgress.source_changed, true);
  assert.equal(changedEditionProgress.position, 0);
  assert.equal(changedEditionProgress.status, 'in_progress');
  assert.equal(changedEditionProgress.completed_at, null);
  const otherResidentEditionProgress = server.libraryService.getReaderProgress(readerTwo.id, item.id);
  assert.equal(otherResidentEditionProgress.source_changed, true);
  assert.equal(otherResidentEditionProgress.position, 0);
  assert.equal(otherResidentEditionProgress.status, 'in_progress');

  const bookmark = server.libraryService.saveReaderBookmark(
    readerOne.id, item.id, 5, 'First launch',
  );
  assert.equal(bookmark.label, 'First launch');
  assert.equal(server.libraryService.listReaderBookmarks(readerTwo.id).length, 0);
  assert.equal(server.libraryService.deleteReaderBookmark(readerTwo.id, bookmark.id).deleted, false);
  assert.equal(server.libraryService.listReaderBookmarks(readerOne.id)[0].id, bookmark.id);

  const librarianOverview = server.libraryService.getLibrarianOverview();
  assert.ok(!JSON.stringify(librarianOverview).includes('First launch'));
  assert.ok(!JSON.stringify(librarianOverview).includes(readerOne.id));

  await writeFile(sourcePath, sourceText + ' changed after scan', 'utf8');
  let failedReadEffectStarted = false;
  await assert.rejects(
    server.libraryService.readTextItem({
      itemId: item.id,
      residentId: readerOne.id,
      onProgressPersist: () => { failedReadEffectStarted = true; },
    }),
    error => error.code === 'LIBRARY_SOURCE_CHANGED' &&
      /scan the Library again/i.test(error.message) &&
      !error.message.includes(root),
  );
  assert.equal(failedReadEffectStarted, false,
    'a failed file read must not be classified as a started progress mutation');

  const previousRoot = root;
  const replacementRoot = join(fixtures, 'replacement-collection');
  await mkdir(replacementRoot);
  await writeFile(join(replacementRoot, 'New Shelf.txt'), 'new catalog');
  await server.libraryService.configureSource({ path: replacementRoot });
  await server.libraryService.scan();
  assert.equal(server.libraryService.getReaderProgress(readerOne.id, item.id), null);
  assert.equal(server.libraryService.listReaderProgress(readerOne.id).length, 0);
  assert.equal(server.libraryService.listReaderBookmarks(readerOne.id).length, 0);
  assert.throws(
    () => server.libraryService.saveReaderProgress(readerOne.id, item.id, 8),
    error => error.code === 'LIBRARY_ITEM_NOT_FOUND',
  );
  assert.ok(previousRoot !== replacementRoot);
});



test('human Reading Room progress and bookmarks belong to the House user, not the resident access grant', async t => {
  const { server } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-human-reader-'));
  const root = join(fixtures, 'collection');
  await mkdir(root);
  const text = 'A human reader keeps their own place.';
  await writeFile(join(root, 'Human Reading.txt'), text, 'utf8');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  await server.libraryService.scan();
  const item = server.storage.listLibraryItems(root, { limit: 10 })[0];
  const resident = server.storage.createResident({
    id: 'library-access-resident',
    name: 'Library Access Resident',
    system_prompt: 'Test resident',
    state: {},
  });
  server.storage.setResidentCapabilityEnabled(resident.id, 'house_library_reader', true);

  const readerOne = createUser(server, 'human-reader-one');
  const readerTwo = createUser(server, 'human-reader-two');
  server.storage.grantHouseUserResidentAccess(readerOne.user.id, resident.id);
  server.storage.grantHouseUserResidentAccess(readerTwo.user.id, resident.id);
  const principalOne = createUserPrincipal(readerOne.user.id);
  const principalTwo = createUserPrincipal(readerTwo.user.id);

  const initial = await server.api.getLibraryReadingRoomProgress(
    resident.id, principalOne, { item_id: item.id },
  );
  assert.equal(initial.success, true);
  assert.equal(initial.data, null);

  const saved = await server.api.saveLibraryReadingRoomProgress(
    resident.id, { item_id: item.id, position: 12 }, principalOne,
  );
  assert.equal(saved.success, true);
  assert.equal(saved.data.user_id, readerOne.user.id);
  assert.equal(saved.data.position, 12);

  const isolated = await server.api.getLibraryReadingRoomProgress(
    resident.id, principalTwo, { item_id: item.id },
  );
  assert.equal(isolated.success, true);
  assert.equal(isolated.data, null);
  assert.equal(server.libraryService.getReaderProgress(resident.id, item.id), null);

  const bookmark = await server.api.saveLibraryReadingRoomBookmark(
    resident.id, item.id,
    { position: 12, label: 'My place' },
    principalOne,
  );
  assert.equal(bookmark.success, true);
  assert.equal(bookmark.data.user_id, undefined);
  assert.equal(bookmark.data.position, 12);
  const readerOneBookmarks = await server.api.getLibraryReadingRoomBookmarks(
    resident.id, principalOne, { item_id: item.id },
  );
  assert.equal(readerOneBookmarks.success, true);
  assert.equal(readerOneBookmarks.data.length, 1);
  const readerTwoBookmarks = await server.api.getLibraryReadingRoomBookmarks(
    resident.id, principalTwo, { item_id: item.id },
  );
  assert.equal(readerTwoBookmarks.success, true);
  assert.equal(readerTwoBookmarks.data.length, 0);

  const removed = await server.api.deleteLibraryReadingRoomBookmark(
    resident.id, bookmark.data.id, principalTwo,
  );
  assert.equal(removed.success, true);
  assert.equal(removed.data.deleted, false);

  // The linked owner participant is the same human user identity for reading
  // state, even while its API principal remains distinct from owner admin.
  const ownerParticipant = createOwnerParticipantPrincipal();
  const ownerBookmark = await server.api.saveLibraryReadingRoomBookmark(
    resident.id, item.id,
    { position: 20, label: 'Owner participant place' },
    ownerParticipant,
  );
  assert.equal(ownerBookmark.success, true);
  const ownerProgress = await server.api.saveLibraryReadingRoomProgress(
    resident.id, { item_id: item.id, position: 21 }, ownerParticipant,
  );
  assert.equal(ownerProgress.success, true);
  assert.equal(ownerProgress.data.user_id, 'house-owner');
  assert.equal(
    server.libraryService.getUserReaderProgress('house-owner', item.id).position,
    21,
  );
});


test('Reading Room and Librarian shelf lists are independently paginated', async t => {
  const { server } = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-library-shelf-pages-'));
  const root = join(fixtures, 'collection');
  await mkdir(root, { recursive: true });
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  for (let index = 0; index < 75; index += 1) {
    const shelf = join(root, 'Shelf ' + String(index).padStart(3, '0'));
    await mkdir(shelf, { recursive: true });
    await writeFile(join(shelf, 'Book.txt'), 'A small book. ' + index, 'utf8');
  }

  await server.libraryService.configureSource({ path: root });
  await server.libraryService.scan();

  const first = server.libraryService.getReaderOverview({
    limit: 5, offset: 0, shelfLimit: 10, shelfOffset: 0,
  });
  assert.equal(first.items.length, 5, 'the catalogue page size remains independent');
  assert.equal(first.shelves.length, 10, 'only the requested shelf page is returned');
  assert.equal(first.shelf_total, 75);
  assert.equal(first.shelf_limit, 10);
  assert.equal(first.shelf_offset, 0);
  assert.equal(first.shelf_has_more, true);

  const last = server.libraryService.getReaderOverview({
    limit: 5, offset: 0, shelfLimit: 10, shelfOffset: 70,
  });
  assert.equal(last.shelves.length, 5);
  assert.equal(last.shelf_total, 75);
  assert.equal(last.shelf_has_more, false);

  const librarian = server.libraryService.getLibrarianOverview({
    shelfLimit: 7, shelfOffset: 7,
  });
  assert.equal(librarian.shelves.length, 7);
  assert.equal(librarian.shelf_total, 75);
  assert.equal(librarian.shelf_offset, 7);
  assert.equal(librarian.shelf_has_more, true);
});
