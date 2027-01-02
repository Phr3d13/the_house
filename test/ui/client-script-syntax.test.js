import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const clientModulePaths = [
  fileURLToPath(new URL("../../src/ui/client.js", import.meta.url)),
  fileURLToPath(new URL("../../src/ui/owner-admin-pages.js", import.meta.url)),
  fileURLToPath(new URL("../../src/ui/library-reader.js", import.meta.url)),
];

test('browser client and owner-admin modules parse before the UI attempts startup', () => {
  for (const modulePath of clientModulePaths) {
    const result = spawnSync(process.execPath, ['--check', modulePath], {
      encoding: 'utf8',
    });

    const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    assert.equal(result.error, undefined, diagnostic || result.error?.message);
    assert.equal(result.status, 0, diagnostic || (modulePath + ' failed its syntax check.'));
  }
});

test('legacy composer distinguishes a durable room post from a missing resident runtime', () => {
  const clientPath = fileURLToPath(new URL("../../src/ui/client.js", import.meta.url));
  const source = readFileSync(clientPath, 'utf8');
  assert.match(source, /turnStatus === "stored" && turn\.message/);
  assert.match(source, /Your message was posted to the room/);
  assert.match(source, /Residents who follow this conversation may choose to respond through autonomy/);
  assert.match(source, /Your message was stored, but no resident turn was started/);
  assert.doesNotMatch(source, /turnStatus === "stored"\)\s*\{\s*showSystemMessage\(turn\.error \|\| "Your message is saved in The House\. The resident runtime is not currently available\."/);
});


test('Reading Room shelf filters expose bounded pagination instead of assuming all shelves fit at once', () => {
  const libraryReaderPath = fileURLToPath(new URL("../../src/ui/library-reader.js", import.meta.url));
  const source = readFileSync(libraryReaderPath, 'utf8');
  assert.match(source, /Load more shelves/);
  assert.match(source, /shelf_limit=100&shelf_offset=0/);
  assert.match(source, /shelf_limit=100&shelf_offset=\"?\s*\+\s*shelfOffset/);
  assert.match(source, /shelfHasMore = Boolean\(data\?\.shelf_has_more\)/);
});
