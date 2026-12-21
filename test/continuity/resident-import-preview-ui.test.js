import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../../index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../../src/ui/client.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../../src/server.js', import.meta.url), 'utf8');

test('Resident Manager exposes an owner-side database file picker and preview', () => {
  for (const id of [
    'residentImportFileInput',
    'residentImportChooseFileBtn',
    'residentImportClearBtn',
    'residentImportStatus',
    'residentImportPreview',
  ]) assert.ok(html.includes('id="' + id + '"'), 'missing import preview control ' + id);
  assert.match(html, /Import from database file/);
  assert.match(html, /portable .house.zip package/);
  assert.match(html, /Export selected/);
  for (const id of ['residentExportSelectionList', 'residentExportSelectAllBtn', 'residentExportSelectNoneBtn', 'residentExportButton', 'residentExportStatus']) {
    assert.ok(html.includes('id="' + id + '"'), 'missing portable export control ' + id);
  }
  assert.match(client, /resident-export\/package/);
  assert.match(client, /house-residents-export[.]house[.]zip/);
  assert.match(html, /Preview only/);
});

test('database preview streams the selected file and renders duplicate and relationship choices', () => {
  assert.match(client, /application\/octet-stream/);
  assert.match(client, /resident-import\/scan/);
  assert.match(client, /resident-import\/package\/scan/);
  assert.match(client, /resident-import\/package\/import/);
  assert.match(client, /isPortableResidentPackageFile/);
  assert.match(client, /Select all/);
  assert.match(client, /Select none/);
  assert.match(client, /Import alongside with a new name/);
  assert.match(client, /Import as a separate resident with a new ID/);
  assert.match(client, /Relationship mapping/);
  assert.match(client, /Use source resident \(include in this import batch\)/);
  assert.match(client, /Map to existing/);
  assert.match(client, /importButton\.disabled = residentImportBusy \|\| !compatible \|\| !actionable/);
  assert.match(client, /commitResidentImport\(\)/);
  assert.match(client, /resident-import\/import/);
  assert.match(client, /X-House-Import-Plan/);
  assert.match(client, /Imported residents will be deactivated/);
});

test('raw database scan and import uploads bypass JSON body buffering and are owner-only', () => {
  assert.match(server, /pathname === '\/api\/v1\/resident-import\/scan' && method === 'POST'/);
  assert.match(server, /pathname === '\/api\/v1\/resident-export\/package' && method === 'POST'/);
  assert.match(server, /pathname === '\/api\/v1\/resident-import\/import' && method === 'POST'/);
  assert.match(server, /x-house-import-plan/);
  assert.match(server, /base64url/);
  assert.match(server, /req\.housePrincipal\?\.kind !== 'owner'/);
  assert.match(server, /receiveResidentDatabaseUpload\(req\)/);
  assert.match(server, /createWriteStream\(filePath, \{ flags: 'wx', mode: 0o600 \}\)/);
  assert.match(server, /residentImportMaxUploadBytes/);
});
