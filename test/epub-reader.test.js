import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractEpubCover, extractEpubMetadata, extractEpubPublication, extractEpubText, sliceEpubText } from '../src/library/epub-reader.js';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { createUserApiKey } from '../src/security/user-api-key.js';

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
    const source = Buffer.from(entry.data ?? '', 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 0 ? source : deflateRawSync(source);
    const crc = crc32(source);
    const flags = entry.flags ?? 0x0800;
    const declaredSize = entry.declaredSize ?? source.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declaredSize, 22);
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
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.externalAttributes ?? ((0o100644 << 16) >>> 0), 38);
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

function sampleEpub({ chapterOne, chapterTwo, packageDocument, container, extraEntries = [] } = {}) {
  const first = chapterOne || '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Hidden title</title></head><body><h1>Orbit &amp; Stars</h1><p>Hello &#x1F680; world &mdash; safe.</p><script>stealTheKeys()</script><form><p>Submit credentials</p></form><svg><text>hidden vector</text></svg><p hidden="hidden">hidden paragraph</p><p>End of chapter.</p></body></html>';
  const second = chapterTwo || '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><h2>Second chapter</h2><p>More words.</p></body></html>';
  const opf = packageDocument || '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>';
  const containerXml = container || '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
  return makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: containerXml },
    { name: 'OEBPS/package.opf', data: opf },
    { name: 'OEBPS/Text/one.xhtml', data: first },
    { name: 'OEBPS/Text/two.xhtml', data: second },
    ...extraEntries,
  ]);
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

function samplePng(red = 0, width = 1, height = 1) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = Buffer.from([0, red, 0, 0, 255]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(row)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('EPUB metadata extraction reads bounded OPF fields and identifies their package provenance', () => {
  const opf = '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0"><metadata><dc:title>  The Orbit &amp; Stars  </dc:title><dc:creator>R. Example</dc:creator><dc:language>en-US</dc:language><dc:identifier>urn:isbn:1234567890</dc:identifier><dc:description>A carefully catalogued voyage.</dc:description><meta property="belongs-to-collection" id="series">The Far Orbit Cycle</meta><meta property="collection-type" refines="#series">series</meta></metadata><manifest><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>';
  assert.deepEqual(extractEpubMetadata(sampleEpub({ packageDocument: opf })), {
    title: 'The Orbit & Stars',
    creator: 'R. Example',
    language: 'en-US',
    description: 'A carefully catalogued voyage.',
    series: 'The Far Orbit Cycle',
    identifiers: ['urn:isbn:1234567890'],
    package_path: 'OEBPS/package.opf',
  });
});

test('EPUB reader follows package spine order and emits only safe plain text', () => {
  const text = extractEpubText(sampleEpub());
  assert.match(text, /Orbit & Stars/);
  assert.match(text, /Hello 🚀 world — safe\./);
  assert.match(text, /Second chapter/);
  assert.ok(text.indexOf('Second chapter') > text.indexOf('Orbit & Stars'));
  for (const forbidden of ['Hidden title', 'stealTheKeys', 'Submit credentials', 'hidden vector', 'hidden paragraph']) {
    assert.ok(!text.includes(forbidden), 'unsafe or non-body content leaked: ' + forbidden);
  }
});

test('EPUB reader exposes spine-ordered chapter titles and Unicode-safe offsets', () => {
  const publication = extractEpubPublication(sampleEpub());
  assert.deepEqual(publication.chapters.map(chapter => chapter.title), [
    'Orbit & Stars',
    'Second chapter',
  ]);
  const first = publication.chapters[0];
  const second = publication.chapters[1];
  assert.equal(
    sliceEpubText(publication.text, first.start_offset, first.end_offset - first.start_offset).text,
    'Orbit & Stars\n\nHello 🚀 world — safe.\n\nEnd of chapter.',
  );
  assert.equal(second.start_offset, first.end_offset + 2);
  assert.equal(
    sliceEpubText(publication.text, second.start_offset, second.end_offset - second.start_offset).text,
    'Second chapter\n\nMore words.',
  );
  assert.equal(publication.total_characters, [...publication.text].length);
  assert.equal(publication.chapters[0].index, 1);
  assert.equal(publication.chapters[1].index, 2);
});

test('EPUB reader ignores linear=no spine entries and rejects external or escaping references', () => {
  const opf = '<package version="3.0"><manifest><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two" linear="no"/></spine></package>';
  const text = extractEpubText(sampleEpub({ packageDocument: opf }));
  assert.ok(!text.includes('Second chapter'));
  const unsafe = '<package version="3.0"><manifest><item id="one" href="../../../../outside.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>';
  assert.throws(() => extractEpubText(sampleEpub({ packageDocument: unsafe })), /resource path escapes/i);
  const remote = '<package version="3.0"><manifest><item id="one" href="https://example.invalid/chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>';
  assert.throws(() => extractEpubText(sampleEpub({ packageDocument: remote })), /unsafe package resource path/i);
});

test('EPUB reader accepts only a bare HTML5 doctype in XHTML content documents', () => {
  const html = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><h1>Safe doctype chapter</h1><p>Readable text.</p></body></html>';
  const publication = extractEpubPublication(sampleEpub({ chapterOne: html }));
  assert.equal(publication.chapters[0].title, 'Safe doctype chapter');
  assert.match(publication.text, /Readable text\./);

  const externalDtd = sampleEpub({
    chapterOne: '<!DOCTYPE html SYSTEM "https://example.invalid/xhtml.dtd"><html><body>Unsafe external DTD</body></html>',
  });
  assert.throws(() => extractEpubText(externalDtd), /document types and custom entities/i);

  const customEntity = sampleEpub({
    chapterOne: '<!DOCTYPE html [<!ENTITY chapter "expanded text">]><html><body>&chapter;</body></html>',
  });
  assert.throws(() => extractEpubText(customEntity), /document types and custom entities/i);

  const packageDoctype = sampleEpub({
    packageDocument: '<!DOCTYPE package><package version="3.0"><manifest/><spine/></package>',
  });
  assert.throws(() => extractEpubText(packageDoctype), /document types and custom entities/i);
});

test('EPUB reader rejects DTDs, malformed XML, bad mimetype ordering, and archive traversal', () => {
  const dtd = sampleEpub({
    chapterOne: '<!DOCTYPE html [<!ENTITY x SYSTEM "file:///etc/passwd">]><html><body>&x;</body></html>',
  });
  assert.throws(() => extractEpubText(dtd), /document types and custom entities/i);
  const malformedEntity = sampleEpub({ chapterOne: '<html><body>One & Two</body></html>' });
  assert.throws(() => extractEpubText(malformedEntity), /malformed entity reference/i);
  const malformed = sampleEpub({ chapterOne: '<html><body><p>unclosed</body></html>' });
  assert.throws(() => extractEpubText(malformed), /not properly nested|incomplete/i);
  const badMimetype = makeZip([
    { name: 'META-INF/container.xml', data: '<container/>' },
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
  ]);
  assert.throws(() => extractEpubText(badMimetype), /must begin with the uncompressed mimetype/i);
  const traversal = makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: '../escape.txt', data: 'outside' },
  ]);
  assert.throws(() => extractEpubText(traversal), /unsafe path/i);
});

test('EPUB reader rejects inconsistent local headers and corrupted entry payloads', () => {
  const badLocalHeader = Buffer.from(sampleEpub());
  badLocalHeader.writeUInt32LE(1, 14);
  assert.throws(
    () => extractEpubText(badLocalHeader),
    /local ZIP sizes or checksum do not match/i,
  );

  const badPayload = Buffer.from(sampleEpub());
  badPayload[38] ^= 0x01; // First stored entry's mimetype payload.
  assert.throws(() => extractEpubText(badPayload), /size or checksum is invalid/i);
});

test('EPUB reader enforces entry size and filesystem-object restrictions', () => {
  const oversized = makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: '<container/>', declaredSize: 32 * 1024 * 1024 + 1 },
  ]);
  assert.throws(() => extractEpubText(oversized), /32 MiB safety limit/i);
  const symlink = makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'link', data: 'target', externalAttributes: ((0o120777 << 16) >>> 0) },
  ]);
  assert.throws(() => extractEpubText(symlink), /symbolic link or special filesystem entry/i);
  const encrypted = makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: '<container/>', flags: 0x0801 },
  ]);
  assert.throws(() => extractEpubText(encrypted), /encrypted or unsupported ZIP flags/i);
});

test('EPUB chunks use Unicode code-point offsets', () => {
  assert.deepEqual(sliceEpubText('A🚀B', 1, 1), {
    text: '🚀', next_offset: 2, total_characters: 3,
  });
  assert.throws(() => sliceEpubText('A', 2, 1), RangeError);
});

test('LibraryService reads verified EPUB text without changing the source file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-epub-service-'));
  const collectionDirectory = await mkdtemp(join(tmpdir(), 'house-epub-collection-'));
  const server = new HouseServer({ dataDir: directory });
  server.port = 0;
  server.initialize = async function initializeForEpubTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const libraryRoot = join(collectionDirectory, 'books');
  const shelf = join(libraryRoot, 'Science Fiction');
  await mkdir(shelf, { recursive: true });
  const epubPath = join(shelf, 'Quiet Orbit.epub');
  const packageDocument = '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0"><metadata><dc:title>Quiet Orbit: A Test Voyage</dc:title><dc:creator>J. Example</dc:creator><dc:language>en</dc:language><dc:identifier>urn:test:quiet-orbit</dc:identifier><dc:description>A small test publication.</dc:description><meta property="belongs-to-collection">Orbit Cycle</meta></metadata><manifest><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>';
  let original = sampleEpub({ packageDocument });
  await writeFile(epubPath, original);
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
    await rm(collectionDirectory, { recursive: true, force: true });
  });
  await server.libraryService.configureSource({ path: libraryRoot });
  const scan = await server.libraryService.scan();
  assert.equal(scan.summary.epub, 1);
  const item = server.storage.listLibraryItems(libraryRoot, { limit: 10 })[0];
  assert.equal(item.title, 'Quiet Orbit: A Test Voyage');
  assert.equal(item.creator, 'J. Example');
  assert.equal(item.language, 'en');
  assert.equal(item.series, 'Orbit Cycle');
  assert.equal(item.description, 'A small test publication.');
  assert.deepEqual(item.identifiers, ['urn:test:quiet-orbit']);
  assert.equal(item.metadata_origin, 'embedded');
  assert.deepEqual(item.metadata_provenance, {
    source: 'epub_opf',
    package_path: 'OEBPS/package.opf',
    extracted_fields: ['title', 'creator', 'language', 'description', 'series', 'identifiers'],
  });
  const replacementPackageDocument = '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0"><metadata><dc:title>Quiet Orbit: Revised Edition</dc:title><dc:creator>K. Example</dc:creator><dc:language>en-GB</dc:language><dc:identifier>urn:test:quiet-orbit:revised</dc:identifier><dc:description>A revised test publication.</dc:description><meta property="belongs-to-collection">Orbit Cycle Revised</meta></metadata><manifest><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>';
  original = sampleEpub({ packageDocument: replacementPackageDocument });
  await writeFile(epubPath, original);
  await server.libraryService.scan();
  const refreshedItem = server.storage.getLibraryItem(libraryRoot, item.id);
  assert.equal(refreshedItem.title, 'Quiet Orbit: Revised Edition');
  assert.equal(refreshedItem.creator, 'K. Example');
  assert.equal(refreshedItem.language, 'en-GB');
  assert.equal(refreshedItem.series, 'Orbit Cycle Revised');
  assert.equal(refreshedItem.metadata_origin, 'embedded');
  server.storage.updateLibraryItemMetadata({
    source_root: libraryRoot,
    item_id: item.id,
    updates: { title: 'Owner corrected title' },
    actor_kind: 'owner',
    actor_id: 'house-owner',
  });
  await server.libraryService.scan();
  assert.equal(server.storage.getLibraryItem(libraryRoot, item.id).title, 'Owner corrected title');
  const result = await server.libraryService.readTextItem({ itemId: item.id, limit: 8 });
  assert.equal(result.item.format, 'epub');
  assert.equal(result.text, 'Orbit & ');
  assert.equal(result.next_offset, 8);
  assert.equal(result.content_trust, 'untrusted_library_text');
  const chapters = await server.libraryService.listEpubChapters({ itemId: item.id });
  assert.deepEqual(chapters.chapters.map(chapter => chapter.title), ['Orbit & Stars', 'Second chapter']);
  assert.equal(chapters.chapters[0].start_offset, 0);
  assert.equal(chapters.content_trust, 'untrusted_library_text');
  assert.deepEqual(await readFile(epubPath), original);
  await writeFile(epubPath, Buffer.concat([original, Buffer.from('changed')]));
  await assert.rejects(
    server.libraryService.readTextItem({ itemId: item.id }),
    error => error.code === 'LIBRARY_SOURCE_CHANGED',
  );
  await assert.rejects(
    server.libraryService.listEpubChapters({ itemId: item.id }),
    error => error.code === 'LIBRARY_SOURCE_CHANGED',
  );
});


test('EPUB cover extraction supports EPUB 3 and EPUB 2 declarations but rejects active and remote assets', () => {
  const png = samplePng(30);
  const epub3 = sampleEpub({
    packageDocument: '<package version="3.0"><metadata/><manifest><item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>',
    extraEntries: [{ name: 'OEBPS/Images/cover.png', data: png }],
  });
  const cover = extractEpubCover(epub3);
  assert.deepEqual(cover, {
    mime_type: 'image/png',
    extension: 'png',
    width: 1,
    height: 1,
    bytes: png,
  });

  const epub2 = sampleEpub({
    packageDocument: '<package version="2.0"><metadata><meta name="cover" content="legacy-cover"/></metadata><manifest><item id="legacy-cover" href="Images/legacy.png" media-type="image/png"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>',
    extraEntries: [{ name: 'OEBPS/Images/legacy.png', data: png }],
  });
  assert.equal(extractEpubCover(epub2).bytes.equals(png), true);

  const svg = sampleEpub({
    packageDocument: '<package version="3.0"><metadata/><manifest><item id="cover" href="Images/cover.svg" media-type="image/svg+xml" properties="cover-image"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>',
    extraEntries: [{ name: 'OEBPS/Images/cover.svg', data: '<svg xmlns="http://www.w3.org/2000/svg"><script>unsafe()</script></svg>' }],
  });
  assert.equal(extractEpubCover(svg), null);

  const remote = sampleEpub({
    packageDocument: '<package version="3.0"><metadata/><manifest><item id="cover" href="https://example.invalid/cover.png" media-type="image/png" properties="cover-image"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>',
  });
  assert.throws(() => extractEpubCover(remote), /unsafe package resource path/i);
});

test('EPUB cover extraction bounds image dimensions and decompressed image size', () => {
  const oversizedDimensions = sampleEpub({
    packageDocument: '<package version="3.0"><metadata/><manifest><item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/></manifest><spine><itemref idref="one"/></spine></package>',
    extraEntries: [{ name: 'OEBPS/Images/cover.png', data: samplePng(0, 20_000, 2) }],
  });
  assert.throws(() => extractEpubCover(oversizedDimensions), /dimensions exceed/i);

  const tooLarge = sampleEpub({
    packageDocument: '<package version="3.0"><metadata/><manifest><item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/></manifest><spine><itemref idref="one"/></spine></package>',
    extraEntries: [{ name: 'OEBPS/Images/cover.png', data: Buffer.alloc(8 * 1024 * 1024 + 1) }],
  });
  assert.throws(() => extractEpubCover(tooLarge), /specific reader size limit/i);
});

test('Library cover endpoint extracts, privately caches, and invalidates source-bound covers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-library-cover-server-'));
  const collectionDirectory = await mkdtemp(join(tmpdir(), 'house-library-cover-source-'));
  const server = new HouseServer({ dataDir: directory, ownerApiKey: TEST_OWNER_API_KEY });
  server.port = 0;
  server.initialize = async function initializeForCoverTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const baseUrl = 'http://127.0.0.1:' + server.server.address().port;
  const root = join(collectionDirectory, 'books');
  await mkdir(root, { recursive: true });
  const epubPath = join(root, 'Covered voyage.epub');
  const packageDocument = '<package version="3.0"><metadata/><manifest><item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>';
  let original = sampleEpub({
    packageDocument,
    extraEntries: [{ name: 'OEBPS/Images/cover.png', data: samplePng(10) }],
  });
  await writeFile(epubPath, original);
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
    await rm(collectionDirectory, { recursive: true, force: true });
  });

  await server.libraryService.configureSource({ path: root });
  await server.libraryService.scan();
  const item = server.storage.listLibraryItems(root, { limit: 10 })[0];
  assert.equal(item.cover_cache_key, null);

  // A scan or source switch cannot race a cover read against another source
  // fingerprint; both operations are rejected until the image read settles.
  const inFlightCover = server.libraryService.readCoverItem({ itemId: item.id });
  await assert.rejects(
    server.libraryService.scan(),
    error => error.code === 'LIBRARY_COVER_READ_IN_PROGRESS',
  );
  await assert.rejects(
    server.libraryService.configureSource({ path: root }),
    error => error.code === 'LIBRARY_COVER_READ_IN_PROGRESS',
  );
  const extractedCover = await inFlightCover;
  assert.equal(extractedCover.mime_type, 'image/png');

  const unauthorisedUser = server.storage.createHouseUser({
    login_name: 'cover-reader',
    display_name: 'Cover Reader',
  });
  const credential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: unauthorisedUser.id,
    key_hash: credential.key_hash,
    key_prefix: credential.key_prefix,
  });
  const denied = await fetch(baseUrl + '/api/v1/library/items/' + encodeURIComponent(item.id) + '/cover', {
    headers: { 'X-API-Key': credential.key },
  });
  assert.equal(denied.status, 403);

  const coverResponse = await fetch(baseUrl + '/api/v1/library/items/' + encodeURIComponent(item.id) + '/cover', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(coverResponse.status, 200);
  assert.equal(coverResponse.headers.get('content-type'), 'image/png');
  assert.equal(coverResponse.headers.get('x-content-type-options'), 'nosniff');
  const etag = coverResponse.headers.get('etag');
  assert.ok(etag);
  const png = Buffer.from(await coverResponse.arrayBuffer());
  assert.deepEqual(png, samplePng(10));

  const cachedItem = server.storage.getLibraryItem(root, item.id);
  assert.match(cachedItem.cover_cache_key, /^[a-f0-9]{64}\.[a-f0-9]{64}\.png$/);
  const cacheDirectory = join(directory, 'library-cache', 'covers');
  const directoryStat = await lstat(cacheDirectory);
  assert.equal(directoryStat.mode & 0o777, 0o700);
  const cachedPath = join(cacheDirectory, cachedItem.cover_cache_key);
  const cacheFileStat = await lstat(cachedPath);
  assert.equal(cacheFileStat.mode & 0o777, 0o600);
  assert.deepEqual(await readFile(cachedPath), png);

  // A damaged cache entry must be detected by its digest and rebuilt from
  // the fingerprint-verified source, never served as image bytes.
  await writeFile(cachedPath, Buffer.from('corrupt cache data'));
  const recovered = await fetch(baseUrl + '/api/v1/library/items/' + encodeURIComponent(item.id) + '/cover', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY },
  });
  assert.equal(recovered.status, 200);
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), png);
  assert.deepEqual(await readFile(cachedPath), png);

  const unchanged = await fetch(baseUrl + '/api/v1/library/items/' + encodeURIComponent(item.id) + '/cover', {
    headers: { 'X-API-Key': TEST_OWNER_API_KEY, 'If-None-Match': etag },
  });
  assert.equal(unchanged.status, 304);
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0);

  const catalog = server.libraryService.getOverview({ limit: 10 });
  assert.equal(catalog.items[0].cover_available, true);
  assert.equal(Object.hasOwn(catalog.items[0], 'cover_cache_key'), false);

  original = sampleEpub({
    packageDocument,
    extraEntries: [{ name: 'OEBPS/Images/cover.png', data: samplePng(90) }],
  });
  await writeFile(epubPath, original);
  await server.libraryService.scan();
  const refreshed = server.storage.getLibraryItem(root, item.id);
  assert.equal(refreshed.cover_cache_key, null);
  await assert.rejects(lstat(cachedPath), error => error.code === 'ENOENT');
});


test('Library returns the safe EPUB validation reason instead of hiding it behind a generic read error', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-invalid-epub-server-'));
  const collectionDirectory = await mkdtemp(join(tmpdir(), 'house-invalid-epub-source-'));
  const server = new HouseServer({ dataDir: directory });
  server.port = 0;
  server.initialize = async function initializeForInvalidEpubTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };
  await server.start();
  const root = join(collectionDirectory, 'books');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'Invalid publication.epub'), Buffer.from('not a ZIP archive'));
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
    await rm(collectionDirectory, { recursive: true, force: true });
  });

  await server.libraryService.configureSource({ path: root });
  const scan = await server.libraryService.scan();
  assert.equal(scan.summary.epub, 1);
  const item = server.storage.listLibraryItems(root, { limit: 10 })[0];

  await assert.rejects(
    server.libraryService.readTextItem({ itemId: item.id }),
    error => error.code === 'LIBRARY_EPUB_INVALID' &&
      /empty or exceeds the 64 MiB reader limit/i.test(error.message) &&
      !error.message.includes(root),
  );
  await assert.rejects(
    server.libraryService.listEpubChapters({ itemId: item.id }),
    error => error.code === 'LIBRARY_EPUB_INVALID' &&
      /empty or exceeds the 64 MiB reader limit/i.test(error.message) &&
      !error.message.includes(root),
  );
});
