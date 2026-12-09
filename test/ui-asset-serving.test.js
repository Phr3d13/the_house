import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
const clientSource = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');

test('server serves HTML and browser modules from the installed source tree, not the writable data directory', () => {
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, '\.\.', 'index\.html'\)/);
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, 'ui\/client\.js'\)/);
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, 'ui\/model-catalog\.js'\)/);
  assert.doesNotMatch(serverSource, /readFile\(resolve\(this\.dataDir, '\.\.', '(?:index\.html|src\/ui\/client\.js)'\)/);
});

test('conversation selection reports fetch, parse, and render timings without logging conversation content', () => {
  assert.match(clientSource, /\[House UI timing\] Resident selection/);
  assert.match(clientSource, /\[House UI timing\] Conversation history/);
  for (const field of ['discoveryFetchMs', 'discoveryParseMs', 'historyFetchMs', 'historyParseMs', 'historyRenderMs', 'selectionToHistoryReadyMs']) {
    assert.ok(clientSource.includes(field), `expected timing field ${field}`);
  }
  assert.doesNotMatch(clientSource, /console\.(?:info|log)\([^\n]*(?:message\.content|messages\.map)/);
});
