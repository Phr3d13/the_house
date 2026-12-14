import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

test('House supports native HTTPS when both TLS files are configured', () => {
  assert.match(server, /import\s*\{\s*createServer as createHttpsServer\s*\}\s*from 'node:https'/);
  assert.match(server, /HOUSE_TLS_KEY_FILE/);
  assert.match(server, /HOUSE_TLS_CERT_FILE/);
  assert.match(server, /Boolean\(this\.tlsKeyFile\) !== Boolean\(this\.tlsCertFile\)/);
  assert.match(server, /!isLoopbackBindHost\(this\.host\) && !this\.tlsEnabled && !this\.allowInsecureRemote/);
  assert.match(server, /createHttpsServer\(\{ key, cert \}, requestHandler\)/);
});

test('House retains loopback-only defaults when no TLS listener is configured', () => {
  assert.match(server, /process\.env\.HOUSE_HOST \|\| '127\.0\.0\.1'/);
  assert.match(server, /this\.tlsEnabled = Boolean\(this\.tlsKeyFile && this\.tlsCertFile\)/);
  assert.match(server, /createServer\(requestHandler\)/);
});
