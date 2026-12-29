import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { deflateRawSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer, TEST_OWNER_API_KEY } from './helpers/server.js';
import { MobiConverter } from '../src/library/mobi-converter.js';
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
    const source = Buffer.from(entry.data, 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 0 ? source : deflateRawSync(source);
    const crc = crc32(source);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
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
    central.writeUInt16LE(0x0800, 8);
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

function sampleEpub() {
  return makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    {
      name: 'META-INF/container.xml',
      data: '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      name: 'OEBPS/package.opf',
      data: '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="chapter" href="Text/chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
    },
    {
      name: 'OEBPS/Text/chapter.xhtml',
      data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Converted voyage</h1><p>Calibre output is read as safe plain text.</p></body></html>',
    },
  ]);
}

async function startIsolatedServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-library-mobi-'));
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
  return { server, baseUrl, directory };
}

async function request(baseUrl, path, { method = 'GET', body, apiKey = TEST_OWNER_API_KEY } = {}) {
  const response = await fetch(baseUrl + '/api/v1/' + path, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function fakeCalibreSpawn(epubBytes, calls) {
  return (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    queueMicrotask(async () => {
      if (args.length === 1 && args[0] === '--version') {
        child.stdout.emit('data', Buffer.from('ebook-convert (calibre 8.2.1)\n'));
        child.emit('close', 0, null);
        return;
      }
      await readFile(args[0]);
      await writeFile(args[1], epubBytes);
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('owner can explicitly convert MOBI to a validated cached EPUB and read it', async t => {
  const { server, baseUrl, directory } = await startIsolatedServer(t);
  const sourceDirectory = await mkdtemp(join(tmpdir(), 'house-library-mobi-source-'));
  t.after(async () => { await rm(sourceDirectory, { recursive: true, force: true }); });
  const sourceRoot = join(sourceDirectory, 'books');
  await mkdir(sourceRoot);
  const sourcePath = join(sourceRoot, 'Old voyage.mobi');
  const sourceBytes = Buffer.from('test-only MOBI input; the fake converter reads only its staged copy');
  await writeFile(sourcePath, sourceBytes);

  await request(baseUrl, 'library/source', { method: 'PUT', body: { path: sourceRoot } });
  const scan = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(scan.status, 200);
  const catalog = await request(baseUrl, 'library');
  const item = catalog.body.data.items.find(candidate => candidate.format === 'mobi');
  assert.ok(item);

  const calls = [];
  server.libraryService.converter = new MobiConverter({
    cacheDirectory: join(directory, 'library-cache', 'converted'),
    executable: 'fake-ebook-convert',
    spawn: fakeCalibreSpawn(sampleEpub(), calls),
  });

  const reader = server.storage.createHouseUser({
    login_name: 'mobi-reader',
    display_name: 'MOBI Reader',
  });
  const userCredential = createUserApiKey();
  server.storage.createHouseUserApiKey({
    user_id: reader.id,
    key_hash: userCredential.key_hash,
    key_prefix: userCredential.key_prefix,
  });
  const denied = await request(baseUrl, 'library/items/' + encodeURIComponent(item.id) + '/convert', {
    method: 'POST',
    body: {},
    apiKey: userCredential.key,
  });
  assert.equal(denied.status, 403);

  const availability = await request(baseUrl, 'library');
  assert.equal(availability.body.data.converter.available, true);
  assert.equal(availability.body.data.converter.version, 'ebook-convert (calibre 8.2.1)');

  const converted = await request(baseUrl, 'library/items/' + encodeURIComponent(item.id) + '/convert', {
    method: 'POST',
    body: {},
  });
  assert.equal(converted.status, 200);
  assert.equal(converted.body.success, true);
  assert.equal(converted.body.data.item.conversion_status, 'ready');
  assert.equal(converted.body.data.item.readable_format, 'epub');
  assert.equal(converted.body.data.conversion.cached, false);

  const readerCatalogue = server.libraryService.getReaderOverview({ limit: 10 });
  const convertedProjection = readerCatalogue.items.find(candidate => candidate.id === item.id);
  assert.equal(convertedProjection.conversion_status, 'ready');
  assert.equal(convertedProjection.readable_format, 'epub');

  const contents = await server.libraryService.readTextItem({ itemId: item.id, limit: 500 });
  assert.match(contents.text, /Converted voyage/);
  assert.match(contents.text, /safe plain text/);
  assert.equal(contents.item.format, 'mobi');
  assert.equal(contents.item.readable_format, 'epub');

  const chapters = await server.libraryService.listEpubChapters({ itemId: item.id });
  assert.equal(chapters.chapters.length, 1);
  assert.equal(chapters.chapters[0].title, 'Converted voyage');
  assert.deepEqual(await readFile(sourcePath), sourceBytes);

  const again = await request(baseUrl, 'library/items/' + encodeURIComponent(item.id) + '/convert', {
    method: 'POST',
    body: {},
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.conversion.cached, true);
  assert.equal(calls.filter(call => call.args.length === 2).length, 1);
  assert.ok(calls.every(call => call.options.shell === false));
  assert.ok(calls.every(call => !call.args.some(argument => argument === sourcePath)));

  await writeFile(sourcePath, Buffer.concat([sourceBytes, Buffer.from(' changed')]));
  await assert.rejects(
    server.libraryService.readTextItem({ itemId: item.id }),
    error => error.code === 'LIBRARY_SOURCE_CHANGED' &&
      /scan the Library again/i.test(error.message),
  );
  const rescanned = await request(baseUrl, 'library/scan', { method: 'POST' });
  assert.equal(rescanned.status, 200);
  const afterChange = await request(baseUrl, 'library');
  assert.equal(
    afterChange.body.data.items.find(candidate => candidate.id === item.id).conversion_status,
    'pending',
  );
});

test('MobiConverter reports an unavailable optional Calibre executable cleanly', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'house-library-no-calibre-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const converter = new MobiConverter({
    cacheDirectory: join(directory, 'converted'),
    executable: 'missing-ebook-convert',
    spawn() { throw new Error('not installed'); },
  });
  const status = await converter.getStatus();
  assert.equal(status.available, false);
  assert.equal(status.version, null);
  assert.ok(Number.isFinite(Date.parse(status.checked_at)));
});
