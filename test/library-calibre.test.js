import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-library-calibre-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForCalibreLibraryTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return server;
}

function createCalibreDatabase(root, {
  libraryUuid = 'calibre-library-uuid',
  bookId = 1,
  bookUuid = 'calibre-book-uuid',
  title = 'Calibre Book',
  bookPath = 'Writer/Original Title (1)',
  formats = ['EPUB', 'TXT'],
  formatName = 'book',
} = {}) {
  const database = new sqlite.DatabaseSync(join(root, 'metadata.db'));
  database.exec(\`
    CREATE TABLE library_id (id INTEGER PRIMARY KEY, uuid TEXT NOT NULL);
    CREATE TABLE books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      path TEXT NOT NULL,
      uuid TEXT
    );
    CREATE TABLE data (
      id INTEGER PRIMARY KEY,
      book INTEGER NOT NULL,
      format TEXT NOT NULL,
      uncompressed_size INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      UNIQUE(book, format)
    );
    CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE books_authors_link (
      id INTEGER PRIMARY KEY, book INTEGER NOT NULL, author INTEGER NOT NULL
    );
    CREATE TABLE series (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE books_series_link (
      id INTEGER PRIMARY KEY, book INTEGER NOT NULL, series INTEGER NOT NULL
    );
    CREATE TABLE identifiers (
      id INTEGER PRIMARY KEY, book INTEGER NOT NULL, type TEXT NOT NULL, val TEXT NOT NULL
    );
  \`);
  database.prepare('INSERT INTO library_id (uuid) VALUES (?)').run(libraryUuid);
  database.prepare('INSERT INTO books (id, title, path, uuid) VALUES (?, ?, ?, ?)')
    .run(bookId, title, bookPath, bookUuid);
  const insertFormat = database.prepare(
    'INSERT INTO data (book, format, uncompressed_size, name) VALUES (?, ?, ?, ?)',
  );
  for (const format of formats) insertFormat.run(bookId, format, 100, formatName);
  database.prepare('INSERT INTO authors (id, name) VALUES (1, ?)').run('Calibre Author');
  database.prepare('INSERT INTO books_authors_link (book, author) VALUES (?, 1)').run(bookId);
  database.prepare('INSERT INTO series (id, name) VALUES (1, ?)').run('Calibre Series');
  database.prepare('INSERT INTO books_series_link (book, series) VALUES (?, 1)').run(bookId);
  database.prepare('INSERT INTO identifiers (book, type, val) VALUES (?, ?, ?)')
    .run(bookId, 'isbn', '9780000000000');
  database.close();
}

test('Calibre UUIDs preserve House item IDs across folder moves and supply catalogue metadata', async t => {
  const server = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-calibre-library-files-'));
  const root = join(fixtures, 'collection');
  const originalDirectory = join(root, 'Writer', 'Original Title (1)');
  await mkdir(originalDirectory, { recursive: true });
  await writeFile(join(originalDirectory, 'book.epub'), 'epub source bytes');
  await writeFile(join(originalDirectory, 'book.txt'), 'plain text source bytes');
  createCalibreDatabase(root);
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  // Establish the pre-existing House-only catalog first. Calibre metadata is
  // introduced afterwards, as it will be for an already-indexed collection.
  await server.libraryService.scan();
  const before = server.storage.listLibraryItems(root, { limit: 10 });
  assert.equal(before.length, 2);
  const epubBefore = before.find(item => item.format === 'epub');
  const txtBefore = before.find(item => item.format === 'txt');

  // House-owned metadata must survive Calibre identity adoption and later moves.
  server.storage.updateLibraryItemMetadata({
    source_root: root,
    item_id: epubBefore.id,
    updates: { title: 'House-curated title' },
    actor_kind: 'owner',
    actor_id: 'owner',
  });

  createCalibreDatabase(root);
  const importScan = await server.libraryService.scan();
  assert.equal(importScan.summary.calibre_catalog.books, 1);
  assert.equal(importScan.summary.calibre_catalog.format_records, 2);
  assert.equal(importScan.summary.calibre_catalog.matched_files, 2);

  const afterImport = server.storage.listLibraryItems(root, { limit: 10 });
  const importedEpub = afterImport.find(item => item.format === 'epub');
  const importedTxt = afterImport.find(item => item.format === 'txt');
  assert.equal(importedEpub.id, epubBefore.id);
  assert.equal(importedTxt.id, txtBefore.id);
  assert.equal(importedEpub.title, 'House-curated title');
  assert.equal(importedEpub.metadata_provenance.calibre.library_uuid, 'calibre-library-uuid');
  assert.equal(importedEpub.metadata_provenance.calibre.book_uuid, 'calibre-book-uuid');
  assert.equal(importedTxt.title, 'Calibre Book');
  assert.equal(importedTxt.creator, 'Calibre Author');
  assert.equal(importedTxt.series, 'Calibre Series');
  assert.deepEqual(importedTxt.identifiers, ['isbn:9780000000000']);

  const changedDirectory = join(root, 'Writer', 'Renamed Title (1)');
  await rename(originalDirectory, changedDirectory);
  const calibreDatabase = new sqlite.DatabaseSync(join(root, 'metadata.db'));
  calibreDatabase.prepare('UPDATE books SET title = ?, path = ? WHERE id = ?')
    .run('Calibre Book Renamed', 'Writer/Renamed Title (1)', 1);
  calibreDatabase.close();

  const databaseSnapshot = await readFile(join(root, 'metadata.db'));
  const secondScan = await server.libraryService.scan();
  assert.equal(secondScan.summary.calibre_catalog.matched_files, 2);
  assert.deepEqual(await readFile(join(root, 'metadata.db')), databaseSnapshot,
    'House must never write to Calibre metadata.db');

  const after = server.storage.listLibraryItems(root, { limit: 10 });
  const epubAfter = after.find(item => item.format === 'epub');
  const txtAfter = after.find(item => item.format === 'txt');
  assert.equal(epubAfter.id, epubBefore.id);
  assert.equal(txtAfter.id, txtBefore.id);
  assert.equal(epubAfter.source_relative_path, 'Writer/Renamed Title (1)/book.epub');
  assert.equal(txtAfter.source_relative_path, 'Writer/Renamed Title (1)/book.txt');
  assert.equal(epubAfter.availability, 'present');
  assert.equal(txtAfter.availability, 'present');
  assert.equal(epubAfter.title, 'House-curated title',
    'House-owned metadata remains authoritative after a Calibre refresh');
  assert.equal(txtAfter.title, 'Calibre Book Renamed');
  assert.equal(txtAfter.creator, 'Calibre Author');
  assert.equal(txtAfter.metadata_provenance.calibre.book_uuid, 'calibre-book-uuid');
});

test('an unreadable metadata.db fails the scan without reconciling the prior catalog', async t => {
  const server = await startIsolatedServer(t);
  const fixtures = await mkdtemp(join(tmpdir(), 'house-calibre-invalid-db-'));
  const root = join(fixtures, 'collection');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'Keep.txt'), 'known good source');
  t.after(async () => { await rm(fixtures, { recursive: true, force: true }); });

  await server.libraryService.configureSource({ path: root });
  await server.libraryService.scan();
  const before = server.storage.listLibraryItems(root, { limit: 10 })[0];

  await writeFile(join(root, 'metadata.db'), 'not a SQLite database');
  await assert.rejects(server.libraryService.scan(), /Calibre metadata database/);

  const after = server.storage.listLibraryItems(root, { limit: 10 })[0];
  assert.equal(after.id, before.id);
  assert.equal(after.availability, 'present');
  assert.ok(server.storage.listLibraryScans(root, { limit: 5 }).some(scan => scan.status === 'failed'));
});
