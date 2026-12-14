import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

test('House supports native HTTPS when explicitly enabled with both TLS file paths', () => {
  assert.match(server, /import\\s*\\{\\s*createServer as createHttpsServer\\s*\\}\\s*from 'node:https'/);
  assert.match(server, /HOUSE_TLS_KEY_FILE/);
  assert.match(server, /HOUSE_TLS_CERT_FILE/);
  assert.match(server, /this\\.tlsEnabled = process\\.env\\.HOUSE_TLS_ENABLED === 'true'/);
  assert.match(server, /this\\.tlsEnabled && \\(!this\\.tlsKeyFile \\|\\| !this\\.tlsCertFile\\)/);
  assert.match(server, /!isLoopbackBindHost\\(this\\.host\\) && !this\\.tlsEnabled && !this\\.allowInsecureRemote/);
  assert.match(server, /createHttpsServer\\(\\{ key, cert \\}, requestHandler\\)/);
});

test('House reads listener host and port from persisted startup configuration', () => {
  assert.match(server, /process\\.env\\.HOUSE_HOST \\|\\| '127\\.0\\.0\\.1'/);
  assert.match(server, /this\\.port = options\\.port \\?\\? Number\\(process\\.env\\.HOUSE_PORT \\|\\| 8000\\)/);
  assert.match(server, /this\\.tlsEnabled = process\\.env\\.HOUSE_TLS_ENABLED === 'true'/);
  assert.match(server, /createServer\\(requestHandler\\)/);
});
